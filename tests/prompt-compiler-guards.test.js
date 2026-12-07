import test from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { initDatabase, closeDatabase } from '../src/storage/db.js';
import { recordFailureEpisode } from '../src/storage/fts.js';
import { RemoteMCPServer } from '../src/mcp/remote-server.js';
import { compileMasterEnvelope, compilePeerPrompt, lintPeerPrompt, maxContiguousWordOverlap } from '../src/core/prompt-compiler.js';
import { consultDual, runTask } from '../src/core/orchestrator.js';

test('Prompt Engineering Guards & Model-Aware Peer Compiler', async (t) => {
  await t.test('1. Blocks verbatim user-prompt forwarding (>=8 token overlap) and IDE voice/deixis', () => {
    const rawUser = 'you are not well versed in giving ai prompts and sometimes you paste exactly the same prompt i gave you so fix that too';
    const verbatimAttempt = compilePeerPrompt({
      provider: 'claude',
      goal: 'Audit prompt formatting',
      allowVerbatim: true
    });
    assert.ok(verbatimAttempt.includes('<task>'));

    assert.throws(() => {
      compilePeerPrompt({
        provider: 'claude',
        rawUserUtterance: rawUser,
        goal: 'you are not well versed in giving ai prompts and sometimes you paste exactly the same prompt'
      });
    }, /PROMPT_LINT_FAILED|raw verbatim|IDE-directed/i);

    const lintDeixis = lintPeerPrompt('@[Quote] do this for me now and fix that too', { provider: 'gemini' });
    assert.strictEqual(lintDeixis.ok, false);
    assert.ok(lintDeixis.issues.some(i => i.code === 'unresolved_voice_or_deixis'));

    const cleanSpec = compilePeerPrompt({
      provider: 'claude',
      rawUserUtterance: rawUser,
      context: 'Orchestrator in src/core/prompt-compiler.js compiles consultations for Claude and Gemini Neon.',
      goal: 'Enforce non-verbatim TaskSpec compilation before dispatching any peer LLM prompt.',
      why: 'Raw conversational phrasing introduces ambiguity and wastes tokens.',
      deliverable: 'Lint checks rejecting >=8-token overlap and unresolved deixis.'
    });
    assert.ok(cleanSpec.includes('<task>'));
    assert.strictEqual(maxContiguousWordOverlap(cleanSpec, rawUser) < 8, true);
  });

  await t.test('2. Preserves whitelisted paths and <user_quote> evidence without false positives', () => {
    const rawUser = 'update extension/gemini-content.js to fix the timeout in waitForGeminiResponse';
    const compiled = compilePeerPrompt({
      provider: 'gemini',
      rawUserUtterance: rawUser,
      context: 'Quoted request fragment: <user_quote>update extension/gemini-content.js to fix the timeout in waitForGeminiResponse</user_quote>',
      goal: 'Stabilize response readiness detection in `extension/gemini-content.js` inside `waitForGeminiResponse`.',
      deliverable: 'Unified diff plus passing node tests.'
    });
    assert.ok(compiled.includes('# Task'));
    assert.ok(compiled.includes('# Constraints'));
  });

  await t.test('3. Enforces model-specific syntax: Claude pure XML vs Gemini pure Markdown data-first & constraints-last', () => {
    const claudePrompt = compilePeerPrompt({
      provider: 'claude',
      context: 'SQLite WAL state machine',
      files: [{ path: 'src/core/state.js', content: 'export const x = 1;' }],
      goal: 'Audit lease transitions in src/core/state.js.',
      deliverable: 'Risk summary table'
    });
    assert.ok(claudePrompt.includes('<files>') && claudePrompt.includes('<task>'));
    assert.ok(claudePrompt.indexOf('<files>') < claudePrompt.indexOf('<task>'));

    const geminiPrompt = compilePeerPrompt({
      provider: 'gemini',
      context: 'Gemini Neon reasoning module',
      files: [{ path: 'src/core/advisor.js', content: 'export const f = 1;' }],
      goal: 'Trace cross-module dependencies across advisor and router.',
      deliverable: 'Concise dependency summary'
    });
    assert.strictEqual(/<(?:context|files|task|consultation)\b/i.test(geminiPrompt), false, 'Gemini prompt must not mix top-level XML tags');
    assert.ok(geminiPrompt.includes('# Context'));
    assert.ok(geminiPrompt.includes('# Reference Files'));
    assert.ok(geminiPrompt.includes('Based on the context above'));
    assert.ok(geminiPrompt.indexOf('# Reference Files') < geminiPrompt.indexOf('# Task'));
    assert.ok(geminiPrompt.indexOf('# Task') < geminiPrompt.indexOf('# Deliverable'));
    assert.ok(geminiPrompt.indexOf('# Deliverable') < geminiPrompt.indexOf('# Constraints'));

    assert.strictEqual(lintPeerPrompt('Think step by step carefully.', { provider: 'gemini' }).ok, false);
    assert.strictEqual(lintPeerPrompt('You MUST ALWAYS do X and NEVER do Y.', { provider: 'claude' }).ok, false);
  });

  await t.test('4. consultDual compiles distinct Claude XML and Gemini Markdown prompts and blocks verbatim rawUserPrompt', async () => {
    const tmpRepo = fs.mkdtempSync(path.join(os.tmpdir(), 'bk-pe-dual-'));
    fs.mkdirSync(path.join(tmpRepo, 'src'), { recursive: true });
    fs.writeFileSync(path.join(tmpRepo, 'src', 'a.js'), 'export const a = 1;\n', 'utf-8');
    t.after(() => fs.rmSync(tmpRepo, { recursive: true, force: true }));

    const payloads = {};
    const dualRes = await consultDual({
      goal: 'Evaluate cache eviction invariants in src/a.js.',
      deliverable: 'List top 3 edge cases.',
      rawUserPrompt: 'please look at my code and tell me why cache breaks like before',
      repoRoot: tmpRepo,
      ensureDaemonFn: async () => ({ running: true }),
      askFn: async (p) => {
        payloads[p.provider] = p.question;
        return { success: true, status: 'DONE', provider: p.provider, responseText: 'OK' };
      }
    });

    assert.strictEqual(dualRes.ok, true);
    assert.ok(payloads.claude.includes('<consultation'), 'Claude lane receives XML format');
    assert.ok(payloads.gemini.includes('# Task') && !payloads.gemini.includes('<consultation'), 'Gemini lane receives pure Markdown');

    await assert.rejects(() => consultDual({
      question: 'please look at my code and tell me why cache breaks like before every time',
      rawUserPrompt: 'please look at my code and tell me why cache breaks like before every time',
      repoRoot: tmpRepo,
      ensureDaemonFn: async () => ({ running: true }),
      askFn: async () => ({ success: true })
    }), /Blocked raw verbatim/i);
  });

  await t.test('5. runTask places fullRepo before Task and /api/ask rejects raw verbatim rawUserPrompt', async () => {
    const tmpRepo = fs.mkdtempSync(path.join(os.tmpdir(), 'bk-pe-api-'));
    fs.mkdirSync(path.join(tmpRepo, 'src'), { recursive: true });
    fs.writeFileSync(path.join(tmpRepo, 'src', 'index.js'), 'export const idx = 1;\n', 'utf-8');

    let seenFullRepoPrompt = '';
    await runTask({
      question: 'Summarize module boundaries.',
      provider: 'gemini',
      fullRepo: true,
      noBridge: true,
      repoRoot: tmpRepo,
      ensureDaemonFn: async () => ({ running: true }),
      askFn: async (p) => {
        seenFullRepoPrompt = p.question;
        return { success: true, status: 'DONE', responseText: 'Summary ready' };
      }
    });
    assert.ok(
      seenFullRepoPrompt.indexOf('# Reference Files') < seenFullRepoPrompt.indexOf('# Task'),
      'Heavy repository context must precede Task (Lost in the Middle mitigation)'
    );
    assert.strictEqual(/<full_repository\b/i.test(seenFullRepoPrompt), false, 'Gemini fullRepo prompt must use Markdown rather than XML <full_repository>');

    const dbPath = path.join(tmpRepo, 'test_api.db');
    initDatabase(dbPath);
    const server = new RemoteMCPServer({ host: '127.0.0.1', port: 4147 });
    try {
      await server.start();
      const port = server.server.address().port;
      const raw = 'you are pasting the exact same prompt that the user wrote earlier into every model';
      const resp = await fetch(`http://127.0.0.1:${port}/api/ask`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ question: raw, rawUserPrompt: raw, provider: 'gemini' })
      });
      assert.strictEqual(resp.status, 400);
      const json = await resp.json();
      assert.strictEqual(json.code, 'PROMPT_LINT_FAILED');
    } finally {
      await server.stop();
      closeDatabase();
      try { fs.rmSync(tmpRepo, { recursive: true, force: true }); } catch {}
    }
  });

  await t.test('6. propose mode includes compact TaskPlan tier-routing fields without breaking Gemini Markdown purity', () => {
    const masterPropose = compileMasterEnvelope({
      id: 'c_prop_1',
      mode: 'propose',
      context: 'Auth service refactor context.',
      goal: 'Split authentication refactor into executable slices.'
    });
    assert.match(masterPropose, /TaskPlan/);
    assert.match(masterPropose, /"antigravity"\s*\|\s*"kiro"/);
    assert.match(masterPropose, /verifyCommand/);

    const claudePropose = compilePeerPrompt({
      provider: 'claude',
      mode: 'propose',
      goal: 'Propose bounded implementation slices.'
    });
    assert.match(claudePropose, /TaskPlan/);
    assert.match(claudePropose, /"antigravity"\s*\|\s*"kiro"/);

    const geminiPropose = compilePeerPrompt({
      provider: 'gemini',
      mode: 'propose',
      goal: 'Propose bounded implementation slices.'
    });
    assert.match(geminiPropose, /TaskPlan/);
    assert.match(geminiPropose, /verifyCommand/);
    assert.strictEqual(/<(?:context|files|task|consultation|need)\b/i.test(geminiPropose), false);
  });

  await t.test('7. runTask auto-injects top-3 matching episodic failure lessons without breaking Gemini lintPeerPrompt', async () => {
    const tmpRepo = fs.mkdtempSync(path.join(os.tmpdir(), 'bk-pe-ep-'));
    fs.mkdirSync(path.join(tmpRepo, 'src'), { recursive: true });
    fs.writeFileSync(path.join(tmpRepo, 'src', 'quota.js'), 'export const q = 1;\n', 'utf-8');
    fs.writeFileSync(path.join(tmpRepo, 'src', 'other.js'), 'export const o = 1;\n', 'utf-8');

    const dbPath = path.join(tmpRepo, 'episodes.db');
    initDatabase(dbPath);
    try {
      for (let i = 1; i <= 4; i++) {
        recordFailureEpisode({
          workspace: tmpRepo,
          files: ['src/quota.js'],
          errorSignature: `Quota zone check failed case ${i}`,
          rootCause: `Missed EXHAUSTED check variant ${i}`,
          avoidPattern: `Avoid quota fallback bug #${i} in quota.js`
        });
      }
      recordFailureEpisode({
        workspace: tmpRepo,
        files: ['src/unrelated.js'],
        errorSignature: 'CSS layout issue',
        rootCause: 'Margin collapse',
        avoidPattern: 'Unrelated styling pitfall should not match quota'
      });

      let claudePromptSeen = '';
      await runTask({
        goal: 'Fix EXHAUSTED zone fallback in src/quota.js.',
        deliverable: 'Summary of safe zone check.',
        provider: 'claude',
        mode: 'edit',
        apply: false,
        files: ['src/quota.js'],
        repoRoot: tmpRepo,
        ensureDaemonFn: async () => ({ running: true }),
        askFn: async (p) => {
          claudePromptSeen = p.question;
          return { success: true, status: 'DONE', responseText: 'Done' };
        }
      });

      const claudeMatches = claudePromptSeen.match(/Avoid quota fallback bug #\d+/g) || [];
      assert.strictEqual(claudeMatches.length, 3, `Expected top 3 XML lessons, got ${claudeMatches.length}`);
      assert.ok(claudePromptSeen.includes('<past_failure_lessons>'));
      assert.strictEqual(claudePromptSeen.includes('Unrelated styling pitfall'), false);
      assert.strictEqual(lintPeerPrompt(claudePromptSeen, { provider: 'claude' }).ok, true);

      let geminiPromptSeen = '';
      await runTask({
        goal: 'Fix EXHAUSTED zone fallback in quota.js.',
        deliverable: 'Summary of safe zone check.',
        provider: 'gemini',
        mode: 'analysis',
        repoRoot: tmpRepo,
        ensureDaemonFn: async () => ({ running: true }),
        askFn: async (p) => {
          geminiPromptSeen = p.question;
          return { success: true, status: 'DONE', responseText: 'Done' };
        }
      });

      const lessonMatches = geminiPromptSeen.match(/Avoid quota fallback bug #\d+/g) || [];
      assert.strictEqual(lessonMatches.length, 3, `Expected top 3 Markdown lessons, got ${lessonMatches.length}`);
      assert.ok(geminiPromptSeen.includes('## Past Failure Lessons'));
      assert.strictEqual(geminiPromptSeen.includes('Unrelated styling pitfall'), false);
      assert.strictEqual(lintPeerPrompt(geminiPromptSeen, { provider: 'gemini' }).ok, true);

      // Unrelated query with no matching episodes injects nothing
      let unrelatedPrompt = '';
      await runTask({
        goal: 'Summarize constants in src/other.js.',
        deliverable: 'Short summary.',
        provider: 'gemini',
        mode: 'analysis',
        files: ['src/other.js'],
        repoRoot: tmpRepo,
        ensureDaemonFn: async () => ({ running: true }),
        askFn: async (p) => {
          unrelatedPrompt = p.question;
          return { success: true, status: 'DONE', responseText: 'Done' };
        }
      });
      assert.strictEqual(unrelatedPrompt.includes('Avoid quota fallback'), false);
      assert.strictEqual(/<consultation\b/i.test(unrelatedPrompt), false, 'Gemini analysis with files must use pure Markdown rather than XML <consultation>');
      assert.strictEqual(unrelatedPrompt.includes('CRITICAL: Echo pack_hash'), false, 'Gemini analysis prompt must not inject <result> pack_hash directives');
    } finally {
      closeDatabase();
      try { fs.rmSync(tmpRepo, { recursive: true, force: true }); } catch {}
    }
  });
});
