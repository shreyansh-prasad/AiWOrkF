import test from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import { initDatabase, closeDatabase } from '../src/storage/db.js';
import { createConsultation, submitConsultationResponse } from '../src/core/state-machines.js';
import { recordThreadTurn } from '../src/storage/threads.js';
import AntigravityMCPServer from '../src/mcp/antigravity-server.js';

const TEST_DB = `test_mcp_clarification_${Date.now()}.db`;

function cleanupDb() {
  closeDatabase();
  for (const suffix of ['', '-shm', '-wal']) {
    const file = `${TEST_DB}${suffix}`;
    if (fs.existsSync(file)) {
      try { fs.unlinkSync(file); } catch {}
    }
  }
}

test('Slice 3: Local Antigravity MCP Clarification & Reply Tools', async (t) => {
  cleanupDb();
  const db = initDatabase(TEST_DB);
  const mcp = new AntigravityMCPServer();
  await mcp.initialize(1);

  t.after(() => {
    cleanupDb();
  });

  await t.test('1. tools/list exposes brain.reply_consultation', async () => {
    const listed = await mcp.handleToolsList();
    const names = listed.tools.map(tool => tool.name);
    assert.ok(names.includes('brain.reply_consultation'));
  });

  await t.test('2. get_consultation_response and validate_and_apply surface NEED / PROPOSAL cleanly', async () => {
    const consult = createConsultation({
      taskId: null,
      title: 'Clarification UI test',
      question: 'Add toggle',
      contextSnapshot: JSON.stringify({ provider: 'gemini', mode: 'propose', threadId: 'gemini:t_ui' })
    });
    recordThreadTurn('gemini:t_ui', null, 'https://gemini.google.com/app/ui-999');

    const parkedResponse = `\`\`\`\`xml
<result>
  <status>NEED</status>
  <summary>Need UX decision</summary>
  <proposal>Use clean inline toggle with keyboard shortcut.</proposal>
  <needs>
    <need type="user">Should Enter submit immediately or insert newline?</need>
  </needs>
</result>
\`\`\`\``;
    submitConsultationResponse(consult.id, parkedResponse, {
      needsClarification: true,
      clarificationKind: 'PROPOSAL',
      provider: 'gemini',
      threadId: 'gemini:t_ui',
      chatUrl: 'https://gemini.google.com/app/ui-999',
      proposal: 'Use clean inline toggle with keyboard shortcut.',
      userQuestions: [{ type: 'user', text: 'Should Enter submit immediately or insert newline?' }]
    });

    const resp = await mcp.handleToolCall({
      name: 'brain.get_consultation_response',
      arguments: { consultationId: consult.id }
    });
    const text = resp.content[0].text;
    assert.ok(text.includes('PROPOSAL_READY'));
    assert.ok(text.includes('https://gemini.google.com/app/ui-999'));
    assert.ok(text.includes('Use clean inline toggle'));
    assert.ok(text.includes('Should Enter submit immediately'));
    assert.ok(text.includes('brain.reply_consultation'));

    const applyAttempt = await mcp.handleToolCall({
      name: 'brain.validate_and_apply_consultation_edits',
      arguments: { consultationId: consult.id }
    });
    assert.ok(applyAttempt.content[0].text.includes('brain.reply_consultation'));
  });

  await t.test('3. brain.reply_consultation creates a linked follow-up on exact same threadId and chatUrl', async () => {
    const parent = createConsultation({
      taskId: null,
      title: 'Parent Q',
      question: 'Fix auth bug',
      contextSnapshot: JSON.stringify({ provider: 'claude', mode: 'edit', threadId: 'claude:t_auth' })
    });
    recordThreadTurn('claude:t_auth', null, 'https://claude.ai/chat/auth-321');
    submitConsultationResponse(
      parent.id,
      '<result><status>NEED</status><summary>Need decision</summary><needs><need type="user">JWT or cookie?</need></needs></result>',
      {
        needsClarification: true,
        provider: 'claude',
        mode: 'edit',
        threadId: 'claude:t_auth',
        chatUrl: 'https://claude.ai/chat/auth-321'
      }
    );

    const replyRes = await mcp.handleToolCall({
      name: 'brain.reply_consultation',
      arguments: {
        consultationId: parent.id,
        replyText: 'Use HTTP-only cookies.'
      }
    });
    const outText = replyRes.content[0].text;
    assert.ok(outText.includes('claude:t_auth'));
    assert.ok(outText.includes('https://claude.ai/chat/auth-321'));

    const idMatch = outText.match(/Follow-up queued:\s*(\S+)/);
    assert.ok(idMatch, 'Should return created child consultation ID');
    const childRow = db.prepare('SELECT * FROM consultations WHERE id = ?').get(idMatch[1]);
    assert.ok(childRow);
    const snap = JSON.parse(childRow.context_snapshot);
    assert.strictEqual(snap.threadId, 'claude:t_auth');
    assert.strictEqual(snap.chatUrl, 'https://claude.ai/chat/auth-321');
    assert.strictEqual(snap.continueChat, true);
    assert.strictEqual(snap.forceNewChat, false);
    assert.ok(childRow.question.includes('Use HTTP-only cookies.'));
  });
});
