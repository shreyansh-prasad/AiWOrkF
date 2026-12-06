import test from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { initDatabase, closeDatabase } from '../src/storage/db.js';
import { RemoteMCPServer } from '../src/mcp/remote-server.js';
import AntigravityMCPServer from '../src/mcp/antigravity-server.js';

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'bk-reverse-mcp-'));
const TEST_DB = path.join(tmpRoot, 'test_reverse_mcp.db');
const mockProjectsRoot = path.join(tmpRoot, 'Projects');
const TEST_PORT = 4147;

test('Slice 2: Daemon HTTP Endpoints & Antigravity MCP Reverse Handoff Tools', async (t) => {
  fs.mkdirSync(mockProjectsRoot, { recursive: true });
  const existingBeta = path.join(mockProjectsRoot, 'beta-service');
  fs.mkdirSync(existingBeta, { recursive: true });
  fs.writeFileSync(path.join(existingBeta, 'ARCHITECTURE.md'), '# Beta Service\nEvent-sourced worker.');

  closeDatabase();
  initDatabase(TEST_DB);

  const server = new RemoteMCPServer({ port: TEST_PORT, projectsRoot: mockProjectsRoot });
  await server.start();

  const dispatchedPayloads = [];
  const fakeAskFn = async (payload) => {
    dispatchedPayloads.push(payload);
    return {
      success: true,
      status: 'DONE',
      provider: payload.provider,
      consultationId: 'consult_mock_qa_1',
      threadId: payload.threadId || `${payload.provider}:mock`,
      chatUrl: payload.chatUrl || 'https://claude.ai/chat/seeded-persist-99',
      responseText: '<result><status>DONE</status><summary>Starter specs ready</summary></result>'
    };
  };

  const mcp = new AntigravityMCPServer({ askFn: fakeAskFn });
  mcp.db = initDatabase(TEST_DB);

  t.after(async () => {
    await server.stop();
    closeDatabase();
    try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch {}
  });

  await t.test('1. GET /api/projects & POST /api/handoff create isolated handoffs cleanly', async () => {
    const pRes = await fetch(`http://127.0.0.1:${TEST_PORT}/api/projects`);
    assert.strictEqual(pRes.status, 200);
    const pData = await pRes.json();
    assert.ok(pData.projects.some(p => p.name === 'beta-service'));

    const hRes = await fetch(`http://127.0.0.1:${TEST_PORT}/api/handoff`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        provider: 'claude',
        chatUrl: 'https://claude.ai/chat/aaaa1111-bbbb-cccc',
        isNewProject: false,
        projectName: 'beta-service',
        targetWorkspace: existingBeta,
        projectsRoot: mockProjectsRoot,
        transcript: [
          { role: 'user', text: 'Switch beta-service queue to Redis Streams.' },
          { role: 'assistant', text: 'Redis Streams XADD/XREADGROUP fits consumer groups best.' }
        ]
      })
    });
    assert.strictEqual(hRes.status, 200);
    const hData = await hRes.json();
    assert.strictEqual(hData.ok, true);
    assert.ok(hData.handoffId.startsWith('handoff_'));

    const listRes = await fetch(`http://127.0.0.1:${TEST_PORT}/api/handoffs?workspace=${encodeURIComponent(existingBeta)}`);
    const listData = await listRes.json();
    assert.strictEqual(listData.handoffs.length, 1);
  });

  await t.test('2. tools/list exposes all 4 reverse handoff tools', async () => {
    const listed = await mcp.handleToolsList();
    const names = listed.tools.map(tool => tool.name);
    assert.ok(names.includes('brain.list_handoffs'));
    assert.ok(names.includes('brain.claim_handoff'));
    assert.ok(names.includes('brain.run_handoff_qa'));
    assert.ok(names.includes('brain.hydrate_starter_files'));
  });

  await t.test('3. brain.claim_handoff blocks wrong folder (WRONG_WORKSPACE_MISMATCH) & surfaces Q&A plan for right folder', async () => {
    const listRes = await fetch(`http://127.0.0.1:${TEST_PORT}/api/handoffs`);
    const { handoffs } = await listRes.json();
    const hId = handoffs[0].id;

    await assert.rejects(
      () => mcp.handleToolCall({
        name: 'brain.claim_handoff',
        arguments: { handoffId: hId, workspaceRoot: path.join(mockProjectsRoot, 'wrong-repo') }
      }),
      (err) => String(err.message).includes('WRONG_WORKSPACE_MISMATCH')
    );

    const okClaim = await mcp.handleToolCall({
      name: 'brain.claim_handoff',
      arguments: { handoffId: hId, workspaceRoot: existingBeta }
    });
    const text = okClaim.content[0].text;
    assert.ok(text.includes('ONGOING_PROJECT'));
    assert.ok(text.includes('Why is this strictly better') || text.includes('strictly better'));
    assert.ok(text.includes('userApproved'));
  });

  await t.test('4. brain.run_handoff_qa enforces mandatory Pre-Q&A human confirmation gate and resumes chat cleanly', async () => {
    const listRes = await fetch(`http://127.0.0.1:${TEST_PORT}/api/handoffs`);
    const { handoffs } = await listRes.json();
    const hId = handoffs[0].id;

    // Must block when userApproved is missing or false
    await assert.rejects(
      () => mcp.handleToolCall({
        name: 'brain.run_handoff_qa',
        arguments: { handoffId: hId, workspaceRoot: existingBeta, userApproved: false }
      }),
      (err) => String(err.message).includes('USER_APPROVAL_REQUIRED')
    );

    // Must proceed and reuse exact persistent chatUrl when userApproved === true
    const qaRes = await mcp.handleToolCall({
      name: 'brain.run_handoff_qa',
      arguments: { handoffId: hId, workspaceRoot: existingBeta, userApproved: true }
    });
    assert.strictEqual(dispatchedPayloads.length, 1);
    assert.strictEqual(dispatchedPayloads[0].chatUrl, 'https://claude.ai/chat/aaaa1111-bbbb-cccc');
    assert.strictEqual(dispatchedPayloads[0].ephemeral, false);
    assert.strictEqual(dispatchedPayloads[0].persist, true);
    assert.ok(dispatchedPayloads[0].question.includes('Event-sourced worker'));
    assert.ok(qaRes.content[0].text.includes('Starter specs ready'));
  });

  await t.test('5. Brand New Project auto-seeds Incognito chat & hydrates Starter Files safely', async () => {
    const hRes = await fetch(`http://127.0.0.1:${TEST_PORT}/api/handoff`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        provider: 'gemini',
        chatUrl: 'https://gemini.google.com/app',
        isNewProject: true,
        projectName: 'gamma-cli',
        projectsRoot: mockProjectsRoot,
        transcript: [
          { role: 'user', text: 'Build gamma-cli image optimizer.' },
          { role: 'assistant', text: 'Use sharp + WebP pipeline.' }
        ]
      })
    });
    const hData = await hRes.json();

    await mcp.handleToolCall({
      name: 'brain.run_handoff_qa',
      arguments: { handoffId: hData.handoffId, workspaceRoot: hData.targetWorkspace, userApproved: true }
    });
    const lastDispatch = dispatchedPayloads[dispatchedPayloads.length - 1];
    assert.strictEqual(lastDispatch.ephemeral, false, 'Ephemeral source auto-seeds persistent thread');
    assert.strictEqual(lastDispatch.persist, true);
    assert.ok(lastDispatch.question.includes('gamma-cli image optimizer'), 'Embeds verbatim seed turns');

    const hydrateRes = await mcp.handleToolCall({
      name: 'brain.hydrate_starter_files',
      arguments: {
        handoffId: hData.handoffId,
        workspaceRoot: hData.targetWorkspace,
        starterFilesMap: { 'GOALS.md': '# Gamma CLI\nFast WebP batching.' }
      }
    });
    assert.ok(hydrateRes.content[0].text.includes('GOALS.md'));
    assert.strictEqual(fs.readFileSync(path.join(hData.targetWorkspace, 'GOALS.md'), 'utf-8'), '# Gamma CLI\nFast WebP batching.');
  });
});
