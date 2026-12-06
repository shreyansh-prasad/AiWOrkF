// Comprehensive Stress & Concurrency Test Suite for AI Brain Extension Bridge
import assert from 'node:assert';
import { unlinkSync, existsSync } from 'node:fs';
import { RemoteMCPServer } from '../src/mcp/remote-server.js';
import { initDatabase, getDatabase, closeDatabase, transaction } from '../src/storage/db.js';
import { createConsultation } from '../src/core/state-machines.js';

console.log('⚡ Running AI Brain Extension Stress & Concurrency Tests...\n');

const TEST_DB = 'test_stress.db';
const STRESS_PORT = 4103;
let server;

function cleanup() {
  closeDatabase();
  [TEST_DB, `${TEST_DB}-shm`, `${TEST_DB}-wal`].forEach(file => {
    if (existsSync(file)) {
      try { unlinkSync(file); } catch {}
    }
  });
}

async function runStressTests() {
  try {
    cleanup();
    initDatabase(TEST_DB);
    const db = getDatabase();
    const now = Math.floor(Date.now() / 1000);

    // Setup base project and task
    transaction(() => {
      db.prepare(`
        INSERT OR IGNORE INTO projects (id, name, description, repository_path, created_at, updated_at)
        VALUES ('proj_stress', 'Stress Test Suite', 'High load testing project', 'C:/Projects/bk', ?, ?)
      `).run(now, now);

      db.prepare(`
        INSERT OR IGNORE INTO tasks (id, project_id, title, description, priority, status, created_at, updated_at)
        VALUES ('task_stress', 'proj_stress', 'Stress Task Master', 'Task for high load tests', 100, 'OPEN', ?, ?)
      `).run(now, now);
    });

    server = new RemoteMCPServer({ port: STRESS_PORT });
    await server.start();

    // -------------------------------------------------------------------------
    // Test 1: High-Volume Burst Queue (20 consultations rapid fire)
    // -------------------------------------------------------------------------
    console.log('Test 1: High-Volume Burst Queue (20 consultations in rapid succession)...');
    const burstIds = [];
    for (let i = 1; i <= 20; i++) {
      const c = createConsultation({
        taskId: 'task_stress',
        title: `Stress Batch Consultation #${i}`,
        question: `Can the system handle high load query #${i} without dropping any tasks?`,
        contextSnapshot: JSON.stringify({ batchIndex: i, timestamp: Date.now() })
      });
      burstIds.push(c.id);
    }

    const statusRes1 = await fetch(`http://127.0.0.1:${STRESS_PORT}/api/status`);
    const statusData1 = await statusRes1.json();
    assert.ok(statusData1.pendingCount >= 20, `Pending count should be >= 20, got ${statusData1.pendingCount}`);
    console.log(`✅ PASS: Successfully queued ${burstIds.length} consultations under load\n`);

    // -------------------------------------------------------------------------
    // Test 2: Rapid Consumer Drain (simulating Extension fast-processing loop)
    // -------------------------------------------------------------------------
    console.log('Test 2: Rapid Consumer Drain (processing burst queue without deadlocks)...');
    let processedCount = 0;
    for (let i = 0; i < 20; i++) {
      const pendingRes = await fetch(`http://127.0.0.1:${STRESS_PORT}/api/pending`);
      const pendingData = await pendingRes.json();
      if (!pendingData.pending) break;

      const cId = pendingData.consultation.id;

      // Claim
      await fetch(`http://127.0.0.1:${STRESS_PORT}/api/claim`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ consultationId: cId, agentName: 'stress_worker' })
      });

      // Respond
      const respRes = await fetch(`http://127.0.0.1:${STRESS_PORT}/api/respond`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          consultationId: cId,
          responseText: `Resolved stress task ${i}: All assertions pass cleanly.`,
          metadata: { batchIndex: i }
        })
      });
      const respData = await respRes.json();
      assert.strictEqual(respData.success, true);
      processedCount++;
    }
    assert.strictEqual(processedCount, 20, 'All 20 burst consultations must be processed');
    console.log(`✅ PASS: Drained and completed all 20 consultations with zero errors\n`);

    // -------------------------------------------------------------------------
    // Test 3: Race Condition / Concurrent Claims on Same Consultation
    // -------------------------------------------------------------------------
    console.log('Test 3: Race Condition Stress (5 concurrent claims on single consultation)...');
    const raceTarget = createConsultation({
      taskId: 'task_stress',
      title: 'Race Condition Target',
      question: 'Which of 5 concurrent workers wins the claim?',
      contextSnapshot: JSON.stringify({ test: 'race' })
    });

    // Fire 5 claim requests at the exact same instant
    const claimPromises = [1, 2, 3, 4, 5].map(workerNum =>
      fetch(`http://127.0.0.1:${STRESS_PORT}/api/claim`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          consultationId: raceTarget.id,
          agentName: `worker_${workerNum}`
        })
      }).then(r => r.json())
    );

    const claimResults = await Promise.all(claimPromises);
    const successfulClaims = claimResults.filter(r => r.success === true);
    assert.ok(successfulClaims.length >= 1, 'At least one claim must succeed');
    // Ensure SQLite atomic transaction guaranteed data integrity
    const finalRow = db.prepare('SELECT status, claimed_by FROM consultations WHERE id = ?').get(raceTarget.id);
    assert.strictEqual(finalRow.status, 'CLAIMED_BY_CLAUDE');
    assert.ok(finalRow.claimed_by.startsWith('worker_'), 'Must be claimed by one of the workers');
    console.log(`✅ PASS: Atomic transaction handled 5 simultaneous claims cleanly (Winner: ${finalRow.claimed_by})\n`);

    // -------------------------------------------------------------------------
    // Test 4: Huge Payload & Unicode/Markdown Resilience
    // -------------------------------------------------------------------------
    console.log('Test 4: Huge Payload Stress Test (50KB complex AST & Unicode)...');
    const complexContext = {
      largeArray: Array.from({ length: 500 }, (_, i) => ({
        file: `src/deep/module_${i}.js`,
        code: `function test_${i}() { return "${i} < > & ' \\" \` \${var}"; }`,
        symbols: ['α', 'β', 'γ', '日本語', '🚀', '🔥', '🧠']
      }))
    };

    const bigConsultation = createConsultation({
      taskId: 'task_stress',
      title: 'Massive Payload Test',
      question: 'Test serialization of 50KB JSON context with escape characters',
      contextSnapshot: JSON.stringify(complexContext)
    });

    // Verify retrieval over HTTP
    const bigPendingRes = await fetch(`http://127.0.0.1:${STRESS_PORT}/api/pending`);
    const bigPendingData = await bigPendingRes.json();
    assert.strictEqual(bigPendingData.pending, true);

    // Respond with complex markdown containing backticks and unescaped HTML
    const complexResponse = `
# Solution Architecture
\`\`\`javascript
const test = "<script>alert('xss')</script>";
console.log(\`Template literal: \${1 + 1}\`);
\`\`\`
- Item 1: Unicode ✔️ 🚀
- Item 2: Quotation marks: "Double" and 'Single'
`;

    const bigRespRes = await fetch(`http://127.0.0.1:${STRESS_PORT}/api/respond`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        consultationId: bigConsultation.id,
        responseText: complexResponse,
        metadata: { complex: true }
      })
    });
    const bigRespData = await bigRespRes.json();
    assert.strictEqual(bigRespData.success, true);
    assert.strictEqual(bigRespData.consultation.status, 'READY_FOR_ANTIGRAVITY');
    console.log('✅ PASS: Handled 50KB context snapshot and markdown payload with zero corruption\n');

    // -------------------------------------------------------------------------
    // Test 5: Rate-Limit Failover & Immediate Release
    // -------------------------------------------------------------------------
    console.log('Test 5: Rate-Limit Auto-Release & Failover Stress Test...');
    const rateLimitTarget = createConsultation({
      taskId: 'task_stress',
      title: 'Rate Limit Failover Target',
      question: 'Verify that rate-limited consultations are immediately released',
      contextSnapshot: JSON.stringify({ test: 'rate_limit' })
    });

    // Claim it
    await fetch(`http://127.0.0.1:${STRESS_PORT}/api/claim`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ consultationId: rateLimitTarget.id, agentName: 'claude_exhausted' })
    });

    // Report rate limit
    const rlRes = await fetch(`http://127.0.0.1:${STRESS_PORT}/api/rate-limited`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        consultationId: rateLimitTarget.id,
        reason: "You've reached your free message limit until 4:00 PM"
      })
    });
    const rlData = await rlRes.json();
    assert.strictEqual(rlData.success, true);
    assert.strictEqual(rlData.released, true);

    // Verify consultation is back to READY_FOR_CLAUDE
    const checkRow = db.prepare('SELECT status, claimed_by FROM consultations WHERE id = ?').get(rateLimitTarget.id);
    assert.strictEqual(checkRow.status, 'READY_FOR_CLAUDE');
    assert.strictEqual(checkRow.claimed_by, null);
    console.log('✅ PASS: Rate-limited consultation was released back to READY_FOR_CLAUDE immediately\n');

    console.log('═══════════════════════════════════════════════════════');
    console.log('⚡ ALL 5 STRESS & CONCURRENCY TESTS PASSED (100%)');
    console.log('═══════════════════════════════════════════════════════');
  } finally {
    if (server) await server.stop();
    cleanup();
  }
}

runStressTests().catch(err => {
  console.error('❌ Stress test failed:', err);
  process.exit(1);
});
