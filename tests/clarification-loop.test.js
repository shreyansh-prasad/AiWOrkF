import test from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import { RemoteMCPServer } from '../src/mcp/remote-server.js';
import { initDatabase, closeDatabase } from '../src/storage/db.js';
import { compileMasterEnvelope, compileClarificationReply, injectInteractiveBridgeHint } from '../src/core/prompt-compiler.js';

const TEST_DB = `test_clarification_loop_${Date.now()}.db`;
const TEST_PORT = 4127;

function cleanupDb() {
  closeDatabase();
  for (const suffix of ['', '-shm', '-wal']) {
    const file = `${TEST_DB}${suffix}`;
    if (fs.existsSync(file)) {
      try { fs.unlinkSync(file); } catch {}
    }
  }
}

async function runExtensionTurnLoop(port, handler, expectedTurns, signal) {
  const dispatched = [];
  let handled = 0;

  while (handled < expectedTurns && !signal.aborted) {
    const pendingRes = await fetch(`http://127.0.0.1:${port}/api/pending`);
    const pending = await pendingRes.json();
    if (!pending.pending || !pending.consultation) {
      await new Promise(r => setTimeout(r, 30));
      continue;
    }

    const job = pending.consultation;
    dispatched.push(job);

    await fetch(`http://127.0.0.1:${port}/api/claim`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ consultationId: job.id, agentName: 'test_ext_worker' })
    });

    const reply = await handler(job, handled);
    await fetch(`http://127.0.0.1:${port}/api/respond`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        consultationId: job.id,
        responseText: reply.responseText,
        metadata: reply.metadata || {}
      })
    });

    handled++;
  }

  return dispatched;
}

test('Slice 2: Prompt Contract, Auto-Hop Resolution & Same-Thread Resume', async (t) => {
  cleanupDb();
  initDatabase(TEST_DB);
  const server = new RemoteMCPServer({ port: TEST_PORT });
  await server.start();

  t.after(async () => {
    await server.stop();
    cleanupDb();
  });

  await t.test('1. compileMasterEnvelope supports propose mode and compileClarificationReply formats answers', () => {
    const proposePrompt = compileMasterEnvelope({
      id: 'prop_1',
      mode: 'propose',
      context: 'Node.js AI Brain',
      goal: 'Design interactive resume flow'
    });
    assert.ok(proposePrompt.includes('mode="propose"'));
    assert.ok(proposePrompt.includes('<proposal>'));
    assert.ok(proposePrompt.includes('<need type="file"'));
    assert.ok(proposePrompt.includes('<need type="user">'));

    const reply = compileClarificationReply({
      consultationId: 'consult_abc',
      codeContext: '<clarification_context><lookup type="file" ref="src/x.js">const a = 1;</lookup></clarification_context>',
      userReply: 'Proceed with option 2',
      resumeMode: 'edit'
    });
    assert.ok(reply.includes('consult_abc'));
    assert.ok(reply.includes('<clarification_context>'));
    assert.ok(reply.includes('<user_reply>'));
    assert.ok(reply.includes('Proceed with option 2'));
  });

  await t.test('2. /api/ask auto-resolves repo file <need> on same Gemini Neon thread and returns final DONE', async () => {
    const controller = new AbortController();
    const workerPromise = runExtensionTurnLoop(TEST_PORT, (job, turnIdx) => {
      if (turnIdx === 0) {
        return {
          responseText: `\`\`\`\`xml
<result>
  <status>NEED</status>
  <summary>Need package.json before answering</summary>
  <needs><need type="file" path="package.json">Check project name</need></needs>
</result>
\`\`\`\``,
          metadata: {
            provider: 'gemini',
            threadId: job.threadId,
            chatUrl: 'https://gemini.google.com/app/neon-thread-001'
          }
        };
      }
      return {
        responseText: `\`\`\`\`xml
<result>
  <status>DONE</status>
  <summary>Project is ai-brain.</summary>
  <risks>- [Certain] Read directly from package.json</risks>
</result>
\`\`\`\``,
        metadata: {
          provider: 'gemini',
          threadId: job.threadId,
          chatUrl: 'https://gemini.google.com/app/neon-thread-001'
        }
      };
    }, 2, controller.signal);

    const askRes = await fetch(`http://127.0.0.1:${TEST_PORT}/api/ask`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        question: 'What is the package name?',
        provider: 'gemini',
        forceNewChat: true,
        maxAutoHops: 2
      })
    });
    const askData = await askRes.json();
    const dispatched = await workerPromise;

    assert.strictEqual(askRes.status, 200);
    assert.strictEqual(askData.success, true);
    assert.strictEqual(askData.status, 'DONE');
    assert.strictEqual(askData.autoResolved.length, 1);
    assert.ok(askData.responseText.includes('Project is ai-brain.'));

    assert.strictEqual(dispatched.length, 2);
    assert.strictEqual(dispatched[1].continueChat, true);
    assert.strictEqual(dispatched[1].chatUrl, 'https://gemini.google.com/app/neon-thread-001');
    assert.ok(dispatched[1].question.includes('ai-brain'));
  });

  await t.test('3. /api/ask parks NEEDS_USER_INPUT without guessing and resumes exact Claude thread', async () => {
    const controller = new AbortController();
    const workerTurn1 = runExtensionTurnLoop(TEST_PORT, (job) => ({
      responseText: `\`\`\`\`xml
<result>
  <status>NEED</status>
  <summary>User choice needed</summary>
  <needs><need type="user">Should resume default to edit or analysis mode?</need></needs>
</result>
\`\`\`\``,
      metadata: {
        provider: 'claude',
        threadId: job.threadId,
        chatUrl: 'https://claude.ai/chat/claude-uuid-777'
      }
    }), 1, controller.signal);

    const parkRes = await fetch(`http://127.0.0.1:${TEST_PORT}/api/ask`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        question: 'Implement resume defaults',
        provider: 'claude',
        forceNewChat: true
      })
    });
    const parkData = await parkRes.json();
    await workerTurn1;

    assert.strictEqual(parkRes.status, 200);
    assert.strictEqual(parkData.success, true);
    assert.strictEqual(parkData.status, 'NEEDS_USER_INPUT');
    assert.strictEqual(parkData.needsClarification, true);
    assert.strictEqual(parkData.userQuestions.length, 1);
    assert.strictEqual(parkData.chatUrl, 'https://claude.ai/chat/claude-uuid-777');

    // Now resume with user's answer
    const workerTurn2 = runExtensionTurnLoop(TEST_PORT, (job) => ({
      responseText: `\`\`\`\`xml
<result>
  <status>DONE</status>
  <summary>Applied user choice: analysis mode default.</summary>
</result>
\`\`\`\``,
      metadata: {
        provider: 'claude',
        threadId: job.threadId,
        chatUrl: 'https://claude.ai/chat/claude-uuid-777'
      }
    }), 1, controller.signal);

    const resumeRes = await fetch(`http://127.0.0.1:${TEST_PORT}/api/ask`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        question: 'Default to analysis mode.',
        resumeConsultationId: parkData.consultationId
      })
    });
    const resumeData = await resumeRes.json();
    const dispatchedResume = await workerTurn2;

    assert.strictEqual(resumeRes.status, 200);
    assert.strictEqual(resumeData.status, 'DONE');
    assert.strictEqual(dispatchedResume[0].continueChat, true);
    assert.strictEqual(dispatchedResume[0].chatUrl, 'https://claude.ai/chat/claude-uuid-777');
    assert.ok(dispatchedResume[0].question.includes('Default to analysis mode.'));
  });

  await t.test('4. propose mode returns PROPOSAL_READY cleanly without failing', async () => {
    const controller = new AbortController();
    const workerProp = runExtensionTurnLoop(TEST_PORT, (job) => ({
      responseText: `\`\`\`\`xml
<result>
  <status>DONE</status>
  <summary>Proposed 2-step router</summary>
  <proposal>Option 1: Keep rule table declarative in effort-router.js</proposal>
</result>
\`\`\`\``,
      metadata: {
        provider: 'gemini',
        threadId: job.threadId,
        chatUrl: 'https://gemini.google.com/app/neon-prop-999'
      }
    }), 1, controller.signal);

    const propRes = await fetch(`http://127.0.0.1:${TEST_PORT}/api/ask`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        question: 'Give your idea for routing rules',
        provider: 'gemini',
        mode: 'propose',
        forceNewChat: true
      })
    });
    const propData = await propRes.json();
    await workerProp;

    assert.strictEqual(propRes.status, 200);
    assert.strictEqual(propData.status, 'PROPOSAL_READY');
    assert.strictEqual(propData.needsClarification, true);
    assert.ok(propData.proposal.includes('Option 1: Keep rule table declarative'));
  });

  await t.test('5. Turn-1 bridge preamble informs LLM of unrestricted Q&A and skips Turn 2+ or noBridge', () => {
    const t1 = injectInteractiveBridgeHint('Design cache architecture', { turnIndex: 1 });
    assert.ok(t1.includes('[Interactive Bridge Active:'));
    assert.ok(t1.includes('no restriction') || t1.includes('free to ask'));
    assert.ok(t1.includes('Design cache architecture'));

    const t2 = injectInteractiveBridgeHint('My follow-up answer', { turnIndex: 2 });
    assert.strictEqual(t2, 'My follow-up answer', 'Turn 2+ must not repeat Turn-1 preamble');

    const rawOptOut = injectInteractiveBridgeHint('hi', { turnIndex: 1, noBridge: true });
    assert.strictEqual(rawOptOut, 'hi', 'noBridge opt-out must preserve exact raw text');

    const envelope = compileMasterEnvelope({
      id: 'open_q_1',
      mode: 'edit',
      context: 'Node.js API',
      goal: 'Add rate limiter'
    });
    assert.ok(!envelope.includes('Use only information in this message.'));
    assert.ok(envelope.toLowerCase().includes('free to ask'));
  });

  await t.test('6. /api/ask sends Turn-1 bridge hint once and does not repeat on --resume Turn 2', async () => {
    const controller = new AbortController();
    const w1 = runExtensionTurnLoop(TEST_PORT, (job) => ({
      responseText: 'I need a few details:\n1. Redis or in-memory?',
      metadata: { provider: 'gemini', threadId: job.threadId, chatUrl: 'https://gemini.google.com/app/aware-1' }
    }), 1, controller.signal);

    const r1 = await fetch(`http://127.0.0.1:${TEST_PORT}/api/ask`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ question: 'Build caching layer', provider: 'gemini', forceNewChat: true })
    });
    const d1 = await r1.json();
    const dispatched1 = await w1;

    assert.ok(dispatched1[0].question.includes('Answer directly using the context provided.'));
    assert.strictEqual(dispatched1[0].question.includes('[Interactive Bridge Active:'), false, 'Gemini Turn-1 must use clean Markdown guidance rather than XML [Interactive Bridge Active:]');
    assert.strictEqual(d1.status, 'NEEDS_USER_INPUT');

    const w2 = runExtensionTurnLoop(TEST_PORT, (job) => ({
      responseText: '<result><status>DONE</status><summary>Using in-memory LRU.</summary></result>',
      metadata: { provider: 'gemini', threadId: job.threadId, chatUrl: 'https://gemini.google.com/app/aware-1' }
    }), 1, controller.signal);

    const r2 = await fetch(`http://127.0.0.1:${TEST_PORT}/api/ask`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ question: 'Use in-memory LRU.', resumeConsultationId: d1.consultationId })
    });
    const d2 = await r2.json();
    const dispatched2 = await w2;

    assert.strictEqual(d2.status, 'DONE');
    assert.ok(!dispatched2[0].question.includes('Answer directly using the context provided.'));
    assert.ok(!dispatched2[0].question.includes('[Interactive Bridge Active:'));
    assert.ok(dispatched2[0].question.includes('Use in-memory LRU.'));

    // Also check noBridge: true preserves exact raw question
    const w3 = runExtensionTurnLoop(TEST_PORT, () => ({
      responseText: 'hi',
      metadata: { provider: 'claude', chatUrl: 'https://claude.ai/chat/raw-1' }
    }), 1, controller.signal);

    await fetch(`http://127.0.0.1:${TEST_PORT}/api/ask`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ question: 'hi', provider: 'claude', forceNewChat: true, noBridge: true })
    });
    const dispatched3 = await w3;
    assert.strictEqual(dispatched3[0].question, 'hi');
  });
});
