import test from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { RemoteMCPServer } from '../src/mcp/remote-server.js';
import { initDatabase, closeDatabase } from '../src/storage/db.js';
import { parseModelResult } from '../src/core/edit-validator.js';
import { resolveCodeQuestions } from '../src/core/clarification.js';
import { injectInteractiveBridgeHint } from '../src/core/prompt-compiler.js';

const TEST_DB = `test_codebase_access_${Date.now()}.db`;
const TEST_PORT = 4129;

function cleanupDb() {
  closeDatabase();
  for (const suffix of ['', '-shm', '-wal']) {
    const file = `${TEST_DB}${suffix}`;
    if (fs.existsSync(file)) {
      try { fs.unlinkSync(file); } catch {}
    }
  }
}

async function runWorker(port, handler, expectedTurns, signal) {
  const dispatched = [];
  let handled = 0;

  while (handled < expectedTurns && !signal.aborted) {
    const pendingRes = await fetch(`http://127.0.0.1:${port}/api/pending`);
    const pending = await pendingRes.json();
    if (!pending.pending || !pending.consultation) {
      await new Promise(r => setTimeout(r, 25));
      continue;
    }

    const job = pending.consultation;
    dispatched.push(job);

    await fetch(`http://127.0.0.1:${port}/api/claim`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ consultationId: job.id, agentName: 'codebase_loop_worker' })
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

test('Slice 2: Turn-1 Repo Map & Provider-Scaled Multi-Hop Exploration', async (t) => {
  const tmpRepo = fs.mkdtempSync(path.join(os.tmpdir(), 'bk-cb-loop-'));
  const bigBody = Array.from({ length: 700 }, (_, i) => `export const item_${i + 1} = "${'a'.repeat(40)}";`).join('\n');
  fs.writeFileSync(path.join(tmpRepo, 'big.js'), bigBody, 'utf-8'); // ~40KB (>16KB, <100KB)

  cleanupDb();
  initDatabase(TEST_DB);
  const server = new RemoteMCPServer({ port: TEST_PORT });
  await server.start();

  t.after(async () => {
    await server.stop();
    cleanupDb();
    fs.rmSync(tmpRepo, { recursive: true, force: true });
  });

  await t.test('1. parseModelResult captures line range, dir, glob attrs & injectInteractiveBridgeHint includes Turn-1 repoTree', () => {
    const parsed = parseModelResult(`
<result>
  <status>NEED</status>
  <needs>
    <need type="file" path="extension/content.js" start="450" end="520">Read editor logic</need>
    <need type="search" query="pack" glob="src/*.js">Search helpers</need>
  </needs>
</result>`);
    assert.strictEqual(parsed.needItems[0].startLine, 450);
    assert.strictEqual(parsed.needItems[0].endLine, 520);
    assert.strictEqual(parsed.needItems[1].glob, 'src/*.js');

    const prompt = injectInteractiveBridgeHint('Explain architecture', {
      turnIndex: 1,
      repoTree: 'src/index.js (10L, 0.3KB)'
    });
    assert.ok(prompt.includes('<repo_tree>'));
    assert.ok(prompt.includes('src/index.js (10L, 0.3KB)'));

    const turn2 = injectInteractiveBridgeHint('Next turn', { turnIndex: 2, repoTree: 'src/index.js' });
    assert.strictEqual(turn2, 'Next turn');
  });

  await t.test('2. resolveCodeQuestions scales budget by provider (Gemini 250KB un-truncated vs Claude paged)', () => {
    const geminiRes = resolveCodeQuestions(
      [{ type: 'file', path: 'big.js', query: '', text: 'Read full big.js' }],
      { repoRoot: tmpRepo, provider: 'gemini' }
    );
    assert.strictEqual(geminiRes.resolved.length, 1);
    assert.ok(geminiRes.resolved[0].content.includes('700: export const item_700'), 'Gemini Neon reads full 40KB file without truncation');

    const claudeRes = resolveCodeQuestions(
      [{ type: 'file', path: 'big.js', query: '', text: 'Read big.js' }],
      { repoRoot: tmpRepo, provider: 'claude' }
    );
    assert.strictEqual(claudeRes.resolved.length, 1);
    assert.ok(!claudeRes.resolved[0].content.includes('700: export const item_700'), 'Claude caps single-hop file safely at 16KB');
  });

  await t.test('3. /api/ask supports 3+ multi-hop tree -> outline -> search -> line-range file exploration', async () => {
    const controller = new AbortController();
    const workerPromise = runWorker(TEST_PORT, (job, idx) => {
      const chatUrl = 'https://gemini.google.com/app/deep-explore-1';
      if (idx === 0) {
        return {
          responseText: `<result><status>NEED</status><needs><need type="outline" path="src/core/repo-explorer.js"/></needs></result>`,
          metadata: { provider: 'gemini', threadId: job.threadId, chatUrl }
        };
      }
      if (idx === 1) {
        return {
          responseText: `<result><status>NEED</status><needs><need type="search" query="packFullRepoForBudget" glob="src/core/*.js"/></needs></result>`,
          metadata: { provider: 'gemini', threadId: job.threadId, chatUrl }
        };
      }
      if (idx === 2) {
        return {
          responseText: `<result><status>NEED</status><needs><need type="file" path="src/core/repo-explorer.js" start="1" end="25"/></needs></result>`,
          metadata: { provider: 'gemini', threadId: job.threadId, chatUrl }
        };
      }
      return {
        responseText: `<result><status>DONE</status><summary>Explored outline, search, and lines 1-25 cleanly.</summary></result>`,
        metadata: { provider: 'gemini', threadId: job.threadId, chatUrl }
      };
    }, 4, controller.signal);

    const askData = await (async () => {
      try {
        const askRes = await fetch(`http://127.0.0.1:${TEST_PORT}/api/ask`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            question: 'Inspect repo-explorer.js deeply',
            provider: 'gemini',
            forceNewChat: true
          })
        });
        assert.strictEqual(askRes.status, 200);
        return await askRes.json();
      } finally {
        controller.abort();
      }
    })();
    const dispatched = await workerPromise;
    assert.strictEqual(askData.status, 'DONE');
    assert.strictEqual(askData.autoResolved.length, 3);
    assert.ok(dispatched[0].question.includes('# Repo Tree'));
    assert.strictEqual(dispatched[0].question.includes('<repo_tree>'), false, 'Gemini Turn-1 repo map must use Markdown # Repo Tree rather than XML <repo_tree>');
    assert.ok(dispatched[0].question.includes('src/core/repo-explorer.js'));
    assert.ok(dispatched[1].question.includes('outlineRepoFile'));
    assert.ok(dispatched[2].question.includes('packFullRepoForBudget'));
    assert.ok(dispatched[3].question.includes('1: import fs from'));
  });
});
