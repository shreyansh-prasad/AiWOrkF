// Tests for Chrome Extension REST API Bridge
import assert from 'node:assert';
import { unlinkSync, existsSync } from 'node:fs';
import { RemoteMCPServer, recentQueryCache, computeQueryHash, clearRecentQueryCache } from '../src/mcp/remote-server.js';
import { initDatabase, getDatabase, closeDatabase, transaction } from '../src/storage/db.js';
import { createConsultation } from '../src/core/state-machines.js';

console.log('🧪 Running Extension API Bridge Tests...\n');

const TEST_DB = 'test_api_bridge.db';
const TEST_PORT = 4102;
let server;

function cleanup() {
  closeDatabase();
  [TEST_DB, `${TEST_DB}-shm`, `${TEST_DB}-wal`].forEach(file => {
    if (existsSync(file)) {
      try { unlinkSync(file); } catch {}
    }
  });
}

async function runTests() {
  try {
    cleanup();
    initDatabase(TEST_DB);
    const db = getDatabase();
    const now = Math.floor(Date.now() / 1000);

    // Setup test data
    transaction(() => {
      db.prepare(`
        INSERT OR IGNORE INTO projects (id, name, description, repository_path, created_at, updated_at)
        VALUES ('proj_api_test', 'API Test Project', 'Testing extension endpoints', 'C:/Projects/bk', ?, ?)
      `).run(now, now);

      db.prepare(`
        INSERT OR IGNORE INTO tasks (id, project_id, title, description, priority, status, created_at, updated_at)
        VALUES ('task_api_test', 'proj_api_test', 'Test API Task', 'Testing API flow', 100, 'OPEN', ?, ?)
      `).run(now, now);
    });

    const consultation = createConsultation({
      taskId: 'task_api_test',
      title: 'Extension Auto-Bridge Verification',
      question: 'Verify that the Chrome Extension REST API works automatically',
      contextSnapshot: JSON.stringify({ source: 'test' })
    });

    // Start server
    server = new RemoteMCPServer({ port: TEST_PORT });
    await server.start();

    // Test 1: GET /api/status
    console.log('Test 1: GET /api/status');
    const statusRes = await fetch(`http://127.0.0.1:${TEST_PORT}/api/status`);
    assert.strictEqual(statusRes.status, 200);
    const statusData = await statusRes.json();
    assert.strictEqual(statusData.status, 'ok');
    assert.ok(statusData.pendingCount >= 1, 'Should have at least 1 pending consultation');
    console.log('✅ PASS: /api/status working\n');

    // Test 2: GET /api/pending
    console.log('Test 2: GET /api/pending');
    const pendingRes = await fetch(`http://127.0.0.1:${TEST_PORT}/api/pending`);
    assert.strictEqual(pendingRes.status, 200);
    const pendingData = await pendingRes.json();
    assert.strictEqual(pendingData.pending, true);
    assert.ok(pendingData.consultation.id, 'Should have consultation id');
    console.log(`✅ PASS: /api/pending returned consultation ${pendingData.consultation.id}\n`);

    // Test 3: POST /api/claim
    console.log('Test 3: POST /api/claim');
    const targetId = pendingData.consultation.id;
    const claimRes = await fetch(`http://127.0.0.1:${TEST_PORT}/api/claim`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ consultationId: targetId, agentName: 'chrome_ext_test' })
    });
    assert.strictEqual(claimRes.status, 200);
    const claimData = await claimRes.json();
    assert.strictEqual(claimData.success, true);
    assert.strictEqual(claimData.consultation.status, 'CLAIMED_BY_CLAUDE');
    console.log('✅ PASS: /api/claim claimed consultation\n');

    // Test 4: POST /api/respond
    console.log('Test 4: POST /api/respond');
    const respondRes = await fetch(`http://127.0.0.1:${TEST_PORT}/api/respond`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        consultationId: targetId,
        responseText: '## Architecture Solution\nThis response was submitted automatically by the Chrome Extension bridge.',
        metadata: { engine: 'claude-sonnet-5.5-web' }
      })
    });
    assert.strictEqual(respondRes.status, 200);
    const respondData = await respondRes.json();
    assert.strictEqual(respondData.success, true);
    assert.strictEqual(respondData.consultation.status, 'READY_FOR_ANTIGRAVITY');
    assert.ok(respondData.consultation.response_text.includes('Chrome Extension bridge'));
    console.log('✅ PASS: /api/respond updated status to READY_FOR_ANTIGRAVITY\n');

    // Test 5: POST /api/fail
    console.log('Test 5: POST /api/fail');
    const consult2 = createConsultation({
      taskId: 'task_api_test',
      title: 'Failed Task Test',
      question: 'Test failure handling',
      contextSnapshot: JSON.stringify({ source: 'test' })
    });
    const failRes = await fetch(`http://127.0.0.1:${TEST_PORT}/api/fail`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ consultationId: consult2.id, reason: 'Test circuit breaker' })
    });
    assert.strictEqual(failRes.status, 200);
    const failData = await failRes.json();
    assert.strictEqual(failData.success, true);
    const checkDb = db.prepare('SELECT status FROM consultations WHERE id = ?').get(consult2.id);
    assert.strictEqual(checkDb.status, 'REJECTED');
    console.log('✅ PASS: /api/fail correctly marks consultation REJECTED\n');

    // Test 6: Query Deduplication Cache on /api/ask
    console.log('Test 6: Query Deduplication Cache on /api/ask');
    clearRecentQueryCache();
    const testQ = 'What is the speed of light?';
    const qHash = computeQueryHash(testQ, 'claude', 'analysis');
    recentQueryCache.set(qHash, {
      response: {
        success: true,
        status: 'DONE',
        provider: 'claude',
        responseText: '299,792,458 m/s'
      },
      timestamp: Date.now()
    });

    const askRes = await fetch(`http://127.0.0.1:${TEST_PORT}/api/ask`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ question: testQ, provider: 'claude', mode: 'analysis' })
    });
    assert.strictEqual(askRes.status, 200);
    const askData = await askRes.json();
    assert.strictEqual(askData.success, true);
    assert.strictEqual(askData.cached, true);
    assert.strictEqual(askData.responseText, '299,792,458 m/s');
    console.log('✅ PASS: /api/ask returns cached response for duplicate query without re-prompting\n');

    console.log('═══════════════════════════════════════');
    console.log('✅ ALL EXTENSION API TESTS PASSED (6/6)');
    console.log('═══════════════════════════════════════');
  } finally {
    if (server) await server.stop();
    cleanup();
  }
}

runTests().catch(err => {
  console.error('❌ Test failed:', err);
  process.exit(1);
});
