// Multi-Account Pool & Failover Rotation Tests
import { unlinkSync, existsSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { initDatabase, closeDatabase, transaction, getDatabase } from '../src/storage/db.js';
import { createConsultation, claimConsultation, listPendingConsultations } from '../src/core/state-machines.js';
import { executeRemoteTool } from '../src/mcp/rbac-filter.js';
import { AccountPool } from '../src/core/account-pool.js';

const TEST_DB = 'test_account_pool.db';
const TEST_STATE = join(process.cwd(), 'test_claude_accounts.json');
const TEST_PROFILES = join(process.cwd(), 'test_chrome_profiles');

function assert(condition, message) {
  if (!condition) throw new Error(`Assertion failed: ${message}`);
}

function cleanup() {
  closeDatabase();
  for (const f of [TEST_DB, `${TEST_DB}-shm`, `${TEST_DB}-wal`, TEST_STATE, `${TEST_STATE}.tmp`]) {
    if (existsSync(f)) unlinkSync(f);
  }
  if (existsSync(TEST_PROFILES)) {
    rmSync(TEST_PROFILES, { recursive: true, force: true });
  }
}

console.log('🧪 Running Multi-Account Pool & Failover Tests...\n');

let pool;

// Test 1: Register multiple isolated accounts
console.log('Test 1: Register multiple accounts with isolated Chrome profiles & unique ports');
try {
  cleanup();
  pool = new AccountPool({ stateFile: TEST_STATE, profilesRoot: TEST_PROFILES });

  const a1 = pool.addAccount('claude-1', 'one@gmail.com');
  const a2 = pool.addAccount('claude-2', 'two@gmail.com');
  const a3 = pool.addAccount('claude-3', 'three@gmail.com');

  assert(a1.status === 'ACTIVE', 'First account should start ACTIVE');
  assert(a2.status === 'AVAILABLE', 'Second account should start AVAILABLE');
  assert(a1.debugPort === 9222, 'First account port should be 9222');
  assert(a2.debugPort === 9223, 'Second account port should be 9223');
  assert(a3.debugPort === 9224, 'Third account port should be 9224');
  assert(existsSync(a1.profileDir) && existsSync(a2.profileDir), 'Isolated profile dirs should exist');

  console.log('✅ PASS: Accounts registered with unique ports & isolated profiles\n');
} catch (err) {
  console.error('❌ FAIL:', err.message, '\n');
  cleanup();
  process.exit(1);
}

// Test 2: Duplicate ID rejection
console.log('Test 2: Duplicate account ID rejection');
try {
  let threw = false;
  try {
    pool.addAccount('claude-1');
  } catch {
    threw = true;
  }
  assert(threw, 'Should reject duplicate account ID');
  console.log('✅ PASS: Duplicate account rejected\n');
} catch (err) {
  console.error('❌ FAIL:', err.message, '\n');
  cleanup();
  process.exit(1);
}

// Test 3: Rotate account & auto-release stuck consultation in SQLite
console.log('Test 3: Account rotation releases stuck CLAIMED_BY_CLAUDE consultation');
let consultId;
try {
  const db = initDatabase(TEST_DB);
  transaction(() => {
    db.prepare(`INSERT INTO projects (id, name) VALUES ('proj_rot', 'Rotation Test')`).run();
    db.prepare(`INSERT INTO tasks (id, project_id, title, status) VALUES ('task_rot', 'proj_rot', 'Test Failover', 'OPEN')`).run();
  });

  const c = createConsultation({
    taskId: 'task_rot',
    title: 'Failover Architecture Question',
    question: 'Test question for failover',
    contextSnapshot: 'Context data'
  });
  consultId = c.id;

  // Simulate Account 1 claiming it, then hitting rate limit before replying
  const claimed = claimConsultation(consultId, 'claude-1', 600);
  assert(claimed.status === 'CLAIMED_BY_CLAUDE', 'Should be claimed by claude-1');
  assert(listPendingConsultations().length === 0, 'Should not appear in pending while claimed');

  // Rotate from claude-1 -> claude-2
  const rotation = pool.rotate({ cooldownMs: 5 * 3600_000, dbPath: TEST_DB });
  assert(rotation.previous.id === 'claude-1', 'Previous should be claude-1');
  assert(rotation.previous.status === 'EXHAUSTED', 'claude-1 should be EXHAUSTED');
  assert(rotation.current.id === 'claude-2', 'Current should be claude-2');
  assert(rotation.current.status === 'ACTIVE', 'claude-2 should be ACTIVE');
  assert(rotation.releasedConsultations.includes(consultId), 'Should release stuck consultation');

  const pendingAfter = listPendingConsultations();
  assert(pendingAfter.length === 1 && pendingAfter[0].id === consultId, 'Consultation should be back in READY_FOR_CLAUDE');

  console.log('✅ PASS: Failover rotation released stuck consultation and activated claude-2\n');
} catch (err) {
  console.error('❌ FAIL:', err.message, '\n');
  cleanup();
  process.exit(1);
}

// Test 4: Failover account claims & completes via Remote MCP tool (including force takeover)
console.log('Test 4: Second account claims via remote MCP & force takeover works');
try {
  // Account 2 claims it
  const ctxRes = await executeRemoteTool('brain.get_consultation_context', {
    consultationId: consultId,
    accountAlias: 'claude-2'
  });
  assert(ctxRes.content[0].text.includes('Claimed By: claude-2'), 'Should record claude-2 as claimant');

  // Simulate Account 2 stalling and Account 3 doing a force takeover
  const forceRes = await executeRemoteTool('brain.get_consultation_context', {
    consultationId: consultId,
    accountAlias: 'claude-3',
    force: true
  });
  assert(forceRes.content[0].text.includes('Claimed By: claude-3'), 'Force takeover should transfer lease to claude-3');

  // Account 3 submits response
  const submitRes = await executeRemoteTool('brain.submit_consultation_response', {
    consultationId: consultId,
    response: 'Failover answer from claude-3'
  });
  assert(submitRes.content[0].text.includes('response submitted successfully'), 'Response should succeed');

  const row = getDatabase().prepare('SELECT status, claimed_by, response_text FROM consultations WHERE id = ?').get(consultId);
  assert(row.status === 'READY_FOR_ANTIGRAVITY', 'Status should transition to READY_FOR_ANTIGRAVITY');
  assert(row.claimed_by === 'claude-3', 'Claimed by should reflect failover account claude-3');

  console.log('✅ PASS: Failover takeover and response submission succeeded\n');
} catch (err) {
  console.error('❌ FAIL:', err.message, '\n');
  cleanup();
  process.exit(1);
}

// Test 5: Exhausting all accounts reports soonest recovery time
console.log('Test 5: All accounts exhausted reports soonest recovery account');
try {
  // Currently claude-1 is EXHAUSTED, claude-2 is ACTIVE, claude-3 is AVAILABLE
  const r2 = pool.rotate({ cooldownMs: 60_000, releaseDb: false }); // claude-2 -> claude-3
  assert(r2.current.id === 'claude-3', 'Should rotate to claude-3');

  const r3 = pool.rotate({ cooldownMs: 120_000, releaseDb: false }); // claude-3 -> none left
  assert(r3.allExhausted === true, 'Should report allExhausted = true');
  assert(r3.nextRecoveryAccount === 'claude-2', 'Soonest recovery should be claude-2 (1m cooldown)');
  assert(r3.nextRecoveryAt > Date.now(), 'Recovery timestamp should be in the future');

  console.log('✅ PASS: All-exhausted state handled cleanly with recovery estimate\n');
} catch (err) {
  console.error('❌ FAIL:', err.message, '\n');
  cleanup();
  process.exit(1);
}

// Test 6: Cooldown expiration auto-recovers accounts
console.log('Test 6: Automatic cooldown expiration recovery');
try {
  // Simulate time passing beyond claude-2's 60s cooldown
  const futureNow = Date.now() + 90_000;
  const recovered = pool.refreshCooldowns(futureNow);
  assert(recovered === true, 'Should detect expired cooldown');

  const a2 = pool.state.accounts.find(a => a.id === 'claude-2');
  assert(a2.status === 'AVAILABLE' && a2.cooldownUntil === null, 'claude-2 should auto-recover to AVAILABLE');

  console.log('✅ PASS: Expired cooldowns auto-recover to AVAILABLE\n');
} catch (err) {
  console.error('❌ FAIL:', err.message, '\n');
  cleanup();
  process.exit(1);
}

// Test 7: Disk persistence across restarts
console.log('Test 7: State persistence across pool restarts');
try {
  const reloaded = new AccountPool({ stateFile: TEST_STATE, profilesRoot: TEST_PROFILES });
  const status = reloaded.getStatus();
  assert(status.total === 3, 'Reloaded pool should preserve all 3 accounts');
  assert(status.accounts.find(a => a.id === 'claude-2').status === 'AVAILABLE', 'Persisted status should match');

  console.log('✅ PASS: Pool state persists reliably across restarts\n');
} catch (err) {
  console.error('❌ FAIL:', err.message, '\n');
  cleanup();
  process.exit(1);
}

cleanup();

console.log('═══════════════════════════════════════');
console.log('✅ ALL ACCOUNT POOL TESTS PASSED (7/7)');
console.log('═══════════════════════════════════════\n');
