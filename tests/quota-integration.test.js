import test from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { initDatabase, closeDatabase } from '../src/storage/db.js';
import { RemoteMCPServer } from '../src/mcp/remote-server.js';
import { runTask } from '../src/core/orchestrator.js';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bk-quota-int-'));
const TEST_DB = path.join(tmpDir, 'quota_int.db');
const TEST_PORT = 4148;

test('Slice 2: Daemon /api/quota & Orchestrator Quota-Aware Dispatch Integration', async (t) => {
  closeDatabase();
  initDatabase(TEST_DB);

  const server = new RemoteMCPServer({ port: TEST_PORT });
  await server.start();

  t.after(async () => {
    await server.stop();
    closeDatabase();
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
  });

  await t.test('1. POST /api/quota & GET /api/quota persist live ClaudeSwitch and Gemini telemetry', async () => {
    const postRes = await fetch(`http://127.0.0.1:${TEST_PORT}/api/quota`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        provider: 'claude',
        quota: {
          sessionPct: 85,
          weeklyPct: 40,
          chatTotalTokens: 12000,
          accounts: [
            { label: 'Main', sessionPct: 85, weeklyPct: 40, isCurrent: true },
            { label: 'Backup', sessionPct: 10, weeklyPct: 15, isCurrent: false }
          ]
        }
      })
    });
    assert.strictEqual(postRes.status, 200);
    const postData = await postRes.json();
    assert.strictEqual(postData.ok, true);
    assert.strictEqual(postData.zone, 'SCARCE');
    assert.strictEqual(postData.remainingPct, 15);

    const getRes = await fetch(`http://127.0.0.1:${TEST_PORT}/api/quota`);
    assert.strictEqual(getRes.status, 200);
    const getData = await getRes.json();
    assert.strictEqual(getData.lanes.claude.quota.sessionPct, 85);
    assert.strictEqual(getData.lanes.claude.quota.zone, 'SCARCE');
  });

  await t.test('2. /api/ask steps down effort & flags recommendAccountRotation when Claude quota is CRITICAL', async () => {
    // Update Claude to CRITICAL (95% used -> 5% left) with healthy Backup account
    await fetch(`http://127.0.0.1:${TEST_PORT}/api/quota`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        provider: 'claude',
        quota: {
          sessionPct: 95,
          weeklyPct: 20,
          accounts: [
            { label: 'Main', sessionPct: 95, weeklyPct: 20, isCurrent: true },
            { label: 'Backup', sessionPct: 5, weeklyPct: 10, isCurrent: false }
          ]
        }
      })
    });

    const controller = new AbortController();
    const dispatched = [];
    const worker = (async () => {
      while (!controller.signal.aborted) {
        const pRes = await fetch(`http://127.0.0.1:${TEST_PORT}/api/pending`);
        const pData = await pRes.json();
        if (pData.pending && pData.consultation) {
          dispatched.push(pData.consultation);
          const cRes = await fetch(`http://127.0.0.1:${TEST_PORT}/api/claim`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ consultationId: pData.consultation.id, agentName: 'test' })
          });
          const cData = await cRes.json();
          await fetch(`http://127.0.0.1:${TEST_PORT}/api/respond`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              consultationId: pData.consultation.id,
              leaseToken: cData.leaseToken,
              responseText: '<result><status>DONE</status><summary>OK</summary></result>'
            })
          });
          break;
        }
        await new Promise(r => setTimeout(r, 25));
      }
    })();

    const askRes = await fetch(`http://127.0.0.1:${TEST_PORT}/api/ask`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        question: 'Fix race condition in auth module',
        provider: 'claude',
        effort: 'extra',
        mode: 'analysis',
        noBridge: true
      })
    });
    controller.abort();
    await worker;

    assert.strictEqual(askRes.status, 200);
    const data = await askRes.json();
    assert.strictEqual(data.success, true);
    assert.strictEqual(data.quotaAdjusted, true);
    assert.strictEqual(data.quotaZone, 'CRITICAL');
    assert.strictEqual(dispatched[0].reasoningEffort, 'low', 'Critical quota must downgrade Extra -> Low');
    assert.strictEqual(dispatched[0].recommendAccountRotation, true, 'Healthy alternate account triggers preemptive rotation flag');
  });

  await t.test('3. runTask switches auto provider & throttles effort based on live quota', async () => {
    const dispatches = [];
    const res = await runTask({
      question: 'Fix race condition bug in auth',
      mode: 'analysis',
      noAutoStart: true,
      noBridge: true,
      ensureDaemonFn: async () => ({ running: true }),
      quotaStates: {
        claude: { quota: { sessionPct: 95, weeklyPct: 50, accounts: [{ label: 'Only', sessionPct: 95, isCurrent: true }] } },
        gemini: { quota: { remainingPct: 90, neonAvailable: true } }
      },
      askFn: async (payload) => {
        dispatches.push(payload);
        return { success: true, status: 'DONE', provider: payload.provider, responseText: 'OK' };
      }
    });

    assert.strictEqual(res.ok, true);
    assert.strictEqual(dispatches[0].provider, 'gemini', 'Auto mode arbitrages from drained Claude (5%) -> healthy Gemini (90%)');
    assert.strictEqual(res.quotaPlan.failoverTriggered, true);
  });

  await t.test('4. AntigravityMCPServer exposes brain.get_quota & run_task quotaPlan telemetry', async () => {
    const { default: AntigravityMCPServer } = await import('../src/mcp/antigravity-server.js');
    const mcp = new AntigravityMCPServer();
    const list = await mcp.handleToolsList();
    const getQuotaTool = list.tools.find(tool => tool.name === 'brain.get_quota');
    const runTaskTool = list.tools.find(tool => tool.name === 'brain.run_task');
    assert.ok(getQuotaTool, 'Must expose brain.get_quota MCP tool');
    assert.ok(runTaskTool?.inputSchema?.properties?.forceEffort, 'brain.run_task schema must expose forceEffort');

    const res = await mcp.handleToolCall({ name: 'brain.get_quota', arguments: {} });
    const txt = res.content?.[0]?.text || '';
    assert.ok(txt.includes('CRITICAL') || txt.includes('Claude'), 'brain.get_quota must report live Claude quota zone');
    assert.ok(txt.includes('Backup'), 'brain.get_quota must report best alternate account headroom');
  });
});
