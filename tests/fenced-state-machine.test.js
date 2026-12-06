import test from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { initDatabase, closeDatabase, getDatabase } from '../src/storage/db.js';
import {
  createConsultation,
  claimConsultation,
  submitConsultationResponse,
  releaseConsultation,
  listPendingConsultations,
  setProviderLaneState,
  getProviderLaneStates,
  submitExecutionReport,
  onBrainEvent,
  reconcileBootState
} from '../src/core/state-machines.js';
import { RemoteMCPServer } from '../src/mcp/remote-server.js';

test('Slice 2a: Fenced SQLite State Machine & Rate-Limit Backoff', async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bk-slice2a-'));
  const dbPath = path.join(tmpDir, 'fenced.db');
  const PORT = 4131;

  t.after(() => {
    closeDatabase();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  await t.test('1. Monotonic lease_token prevents split-brain late overwrites', () => {
    closeDatabase();
    initDatabase(dbPath);

    const consult = createConsultation({
      taskId: null,
      title: 'Fencing Test',
      question: 'Verify lease fencing',
      skipCache: true,
      contextSnapshot: JSON.stringify({ provider: 'claude' })
    });

    const claim1 = claimConsultation(consult.id, 'lane_1', 60, false);
    assert.strictEqual(claim1.lease_token, 1);
    assert.strictEqual(claim1.attempt_count, 1);

    // Simulate failover force reclaim by lane_2
    const claim2 = claimConsultation(consult.id, 'lane_2', 60, true);
    assert.strictEqual(claim2.lease_token, 2);
    assert.strictEqual(claim2.attempt_count, 2);

    // Late response from lane_1 (stale token 1) must be rejected
    const staleSubmit = submitConsultationResponse(consult.id, 'Stale overwrite', { provider: 'claude' }, { leaseToken: 1 });
    assert.strictEqual(staleSubmit, null);

    const dbRow = getDatabase().prepare('SELECT status, response_text FROM consultations WHERE id = ?').get(consult.id);
    assert.strictEqual(dbRow.status, 'CLAIMED_BY_CLAUDE');
    assert.strictEqual(dbRow.response_text, null);

    // Fresh response from lane_2 (token 2) succeeds
    const validSubmit = submitConsultationResponse(consult.id, 'Fresh winner', { provider: 'claude' }, { leaseToken: 2 });
    assert.ok(validSubmit);
    assert.strictEqual(validSubmit.status, 'READY_FOR_ANTIGRAVITY');
    assert.strictEqual(validSubmit.response_text, 'Fresh winner');
  });

  await t.test('2. Backoff cooldown (not_before) prevents immediate 200ms re-claim and caps maxAttempts', () => {
    const c = createConsultation({
      taskId: null,
      title: 'Cooldown Cutoff',
      question: 'Test max retries',
      skipCache: true,
      contextSnapshot: JSON.stringify({ provider: 'gemini' })
    });

    // Attempt 1 -> rate-limited with 60s cooldown
    claimConsultation(c.id, 'gem_1', 60);
    const rel1 = releaseConsultation(c.id, 'rate_limited', { cooldownSeconds: 60, maxAttempts: 3 });
    assert.strictEqual(rel1.status, 'READY_FOR_CLAUDE');
    assert.ok(rel1.not_before > Math.floor(Date.now() / 1000));

    // Pending list at "now" must NOT return c while in cooldown!
    const pendingNow = listPendingConsultations(10, 'gemini', Math.floor(Date.now() / 1000));
    assert.strictEqual(pendingNow.some(p => p.id === c.id), false);

    // Future time past not_before exposes it again
    const futureNow = rel1.not_before + 5;
    const pendingLater = listPendingConsultations(10, 'gemini', futureNow);
    assert.strictEqual(pendingLater.some(p => p.id === c.id), true);

    // Force attempts 2 and 3 -> reaches maxAttempts=3 and terminates as REJECTED
    claimConsultation(c.id, 'gem_1', 60, true);
    releaseConsultation(c.id, 'rate_limited', { cooldownSeconds: 0, maxAttempts: 3 });
    claimConsultation(c.id, 'gem_1', 60, true);
    const rel3 = releaseConsultation(c.id, 'rate_limited', { cooldownSeconds: 0, maxAttempts: 3 });
    assert.strictEqual(rel3.status, 'REJECTED');
  });

  await t.test('3. RemoteMCPServer exposes /api/healthz, provider-filtered /api/pending, 409 stale lease, and COOLDOWN lane state', async () => {
    const server = new RemoteMCPServer({ port: PORT });
    await server.start();
    try {
      const cGem = createConsultation({
        taskId: null,
        title: 'Gem Job',
        question: 'Gem Q',
        skipCache: true,
        contextSnapshot: JSON.stringify({ provider: 'gemini' })
      });

      const claudePend = await (await fetch(`http://127.0.0.1:${PORT}/api/pending?provider=claude`)).json();
      assert.strictEqual(claudePend.pending, false, 'Claude lane must not pick up Gemini consultation when filtered');

      const gemPend = await (await fetch(`http://127.0.0.1:${PORT}/api/pending?provider=gemini`)).json();
      assert.strictEqual(gemPend.pending, true);
      assert.strictEqual(gemPend.consultation.id, cGem.id);

      const claimA = await (await fetch(`http://127.0.0.1:${PORT}/api/claim`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ consultationId: cGem.id, agentName: 'gem_lane' })
      })).json();
      assert.strictEqual(claimA.leaseToken, 1);

      // Simulate stale response with leaseToken 0 -> HTTP 409
      const staleRes = await fetch(`http://127.0.0.1:${PORT}/api/respond`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ consultationId: cGem.id, responseText: 'Bad late text', leaseToken: 999 })
      });
      assert.strictEqual(staleRes.status, 409);

      // Rate-limited route sets COOLDOWN lane + non-zero not_before backoff
      await fetch(`http://127.0.0.1:${PORT}/api/rate-limited`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ consultationId: cGem.id, provider: 'gemini', reason: 'quota', cooldownSeconds: 30 })
      });

      const health = await (await fetch(`http://127.0.0.1:${PORT}/api/healthz`)).json();
      assert.strictEqual(health.ok, true);
      assert.strictEqual(health.lanes.gemini.state, 'COOLDOWN');
      assert.ok(health.lanes.gemini.cooldownUntil > Math.floor(Date.now() / 1000));
    } finally {
      setProviderLaneState('gemini', { state: 'READY', cooldownUntil: null, lastError: null });
      await server.stop();
    }
  });

  await t.test('3. onBrainEvent emits execution_report & boot_reconciled while reconcileBootState clears expired leases', () => {
    const db = getDatabase();
    const events = [];
    const offReport = onBrainEvent('execution_report', (p) => events.push({ kind: 'report', p }));
    const offBoot = onBrainEvent('boot_reconciled', (p) => events.push({ kind: 'boot', p }));

    try {
      const consult = createConsultation({
        taskId: null,
        title: 'Expired Lease Boot Recovery',
        question: 'Recover on boot',
        skipCache: true,
        contextSnapshot: JSON.stringify({ provider: 'claude' })
      });
      claimConsultation(consult.id, 'lane_crashed', 60, false);
      db.prepare('UPDATE consultations SET lease_expires_at = ? WHERE id = ?')
        .run(Math.floor(Date.now() / 1000) - 30, consult.id);

      const rec = reconcileBootState();
      assert.ok(rec.expiredConsultationLeases >= 1, 'Boot reconciliation must recover expired leases');
      const row = db.prepare('SELECT status FROM consultations WHERE id = ?').get(consult.id);
      assert.strictEqual(row.status, 'READY_FOR_CLAUDE');

      submitExecutionReport({
        consultationId: consult.id,
        agentName: 'antigravity',
        commandOrAction: 'npm test',
        stdout: 'OK',
        exitCode: 0
      });
      assert.ok(events.some(e => e.kind === 'boot' && e.p.expiredConsultationLeases >= 1));
      assert.ok(events.some(e => e.kind === 'report' && e.p.agent_name === 'antigravity'));
    } finally {
      offReport();
      offBoot();
    }
  });
});
