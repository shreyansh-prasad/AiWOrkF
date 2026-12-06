import test from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { extractClarificationRequest, resolveCodeQuestions } from '../src/core/clarification.js';
import { runTask, consultDual } from '../src/core/orchestrator.js';
import AntigravityMCPServer from '../src/mcp/antigravity-server.js';

test('Slice 5: Unified Orchestrator, Clarification Batching & Automated Repair Loop', async (t) => {
  const tmpRepo = fs.mkdtempSync(path.join(os.tmpdir(), 'bk-orch-'));
  fs.mkdirSync(path.join(tmpRepo, 'src'), { recursive: true });
  for (let i = 1; i <= 19; i++) {
    fs.writeFileSync(path.join(tmpRepo, 'src', `mod_${i}.js`), `export const v${i} = ${i};\n`, 'utf-8');
  }
  fs.writeFileSync(path.join(tmpRepo, 'src', 'math.js'), 'export function add(a, b) {\n  return 0;\n}\n', 'utf-8');

  t.after(() => {
    fs.rmSync(tmpRepo, { recursive: true, force: true });
  });

  await t.test('1. Greedy partial batching handles 19 file <need> items on Claude without parking on budget overflow', () => {
    const needs19 = Array.from({ length: 19 }, (_, i) => ({
      type: 'file',
      path: `src/mod_${i + 1}.js`,
      query: '',
      text: `Read mod_${i + 1}.js`
    }));

    const batch1 = resolveCodeQuestions(needs19, { repoRoot: tmpRepo, provider: 'claude' });
    assert.strictEqual(batch1.resolved.length, 8, 'Claude batch 1 must resolve maxItems=8');
    assert.strictEqual(batch1.unresolved.length, 0, 'Budget overflow must NOT be marked as hard unresolved');
    assert.ok(Array.isArray(batch1.deferred) && batch1.deferred.length === 11, 'Remaining 11 files must be deferred');
    assert.ok(batch1.formattedContext.includes('deferred="11"'));

    const batch2 = resolveCodeQuestions(batch1.deferred, { repoRoot: tmpRepo, provider: 'claude' });
    assert.strictEqual(batch2.resolved.length, 8);
    assert.strictEqual(batch2.deferred.length, 3);

    const batch3 = resolveCodeQuestions(batch2.deferred, { repoRoot: tmpRepo, provider: 'claude' });
    assert.strictEqual(batch3.resolved.length, 3);
    assert.strictEqual(batch3.deferred.length, 0);
  });

  await t.test('2. Clarification parser ignores SQL parameterized placeholders (WHERE id = ?)', () => {
    const sqlProse = 'Before I proceed with optimizing db.js, look at SELECT name FROM users WHERE id = ?\nAll indices look healthy.';
    const req = extractClarificationRequest(sqlProse);
    assert.strictEqual(req.needsClarification, false, 'SQL WHERE id = ? must not be misclassified as a clarifying question');

    const realQ = 'Before I proceed with db.js, should we keep WAL mode enabled?';
    const reqReal = extractClarificationRequest(realQ);
    assert.strictEqual(reqReal.needsClarification, true);
  });

  await t.test('3. consultDual runs Claude and Gemini Neon in parallel and survives partial failure', async () => {
    const startOrder = [];
    const res = await consultDual({
      question: 'Review architecture',
      repoRoot: tmpRepo,
      ensureDaemonFn: async () => ({ running: true }),
      askFn: async (payload) => {
        startOrder.push(payload.provider);
        await new Promise(r => setTimeout(r, 40));
        if (payload.provider === 'claude') {
          return { success: true, status: 'DONE', provider: 'claude', responseText: 'Claude suggests modular router.', consultationId: 'c1' };
        }
        throw new Error('Gemini temporarily in cooldown');
      }
    });

    assert.strictEqual(startOrder.length, 2);
    assert.strictEqual(res.claude.ok, true);
    assert.ok(res.claude.responseText.includes('modular router'));
    assert.strictEqual(res.gemini.ok, false);
    assert.ok(res.gemini.error.includes('cooldown'));
  });

  await t.test('3b. consultDual with dual: false queries only single provider', async () => {
    const singleOrder = [];
    const res = await consultDual({
      question: 'Review single architecture',
      dual: false,
      provider: 'claude',
      repoRoot: tmpRepo,
      ensureDaemonFn: async () => ({ running: true }),
      askFn: async (payload) => {
        singleOrder.push(payload.provider);
        return { success: true, status: 'DONE', provider: 'claude', responseText: 'Single response', consultationId: 'c_single' };
      }
    });

    assert.strictEqual(singleOrder.length, 1);
    assert.strictEqual(singleOrder[0], 'claude');
    assert.strictEqual(res.claude.ok, true);
    assert.strictEqual(res.gemini.ok, false);
    assert.strictEqual(res.gemini.error, 'skipped_not_selected');
  });

  await t.test('3c. runTask with parallel: true races providers and accepts fastest', async () => {
    const parallelCalls = [];
    const res = await runTask({
      question: 'Fast architecture audit',
      parallel: true,
      mode: 'analysis',
      repoRoot: tmpRepo,
      ensureDaemonFn: async () => ({ running: true }),
      askFn: async (payload) => {
        parallelCalls.push(payload.provider);
        // Simulate Gemini replying slightly faster than Claude
        const delay = payload.provider === 'gemini' ? 20 : 80;
        await new Promise(r => setTimeout(r, delay));
        return {
          success: true,
          status: 'DONE',
          provider: payload.provider,
          consultationId: `c_${payload.provider}`,
          responseText: `Analysis from ${payload.provider}`
        };
      }
    });

    assert.strictEqual(parallelCalls.length, 2, 'Must fire both providers concurrently');
    assert.strictEqual(res.ok, true);
    assert.strictEqual(res.provider, 'gemini', 'Fastest provider (Gemini) must win the race');
    assert.ok(res.responseText.includes('from gemini'));
  });

  await t.test('4. runTask executes edit -> verify -> stagnation escalation -> pass without crashing', async () => {
    const seenProviders = [];
    let diskWrites = 0;

    const result = await runTask({
      question: 'Fix add(a, b) in src/math.js',
      provider: 'claude',
      mode: 'edit',
      apply: true,
      repair: true,
      maxRepairs: 3,
      verifyCommand: 'node -e "check"',
      repoRoot: tmpRepo,
      ensureDaemonFn: async () => ({ running: true }),
      askFn: async (payload) => {
        seenProviders.push(payload.provider);
        if (seenProviders.length === 1) {
          return {
            success: true,
            status: 'DONE',
            consultationId: 'c_edit_1',
            provider: payload.provider,
            responseText: `\`\`\`\`xml
<result>
  <status>DONE</status>
  <summary>Initial edit</summary>
  <edits>
    <edit file="src/math.js">
      <old>export function add(a, b) {\n  return 0;\n}</old>
      <new>export function add(a, b) {\n  return a - b;\n}</new>
    </edit>
  </edits>
</result>
\`\`\`\``
          };
        }
        if (seenProviders.length === 2) {
          // Same bug keeps repeating to trigger hash stagnation -> escalate on next attempt
          return {
            success: true,
            status: 'DONE',
            consultationId: 'c_repair_1',
            provider: payload.provider,
            responseText: `\`\`\`\`xml
<result>
  <status>DONE</status>
  <summary>Retry edit</summary>
  <edits>
    <edit file="src/math.js">
      <old>export function add(a, b) {\n  return a - b;\n}</old>
      <new>export function add(a, b) {\n  return a - b + 0;\n}</new>
    </edit>
  </edits>
</result>
\`\`\`\``
          };
        }
        // Escalated provider fixes it cleanly
        return {
          success: true,
          status: 'DONE',
          consultationId: 'c_repair_2',
          provider: payload.provider,
          responseText: `\`\`\`\`xml
<result>
  <status>DONE</status>
  <summary>Fixed add function</summary>
  <edits>
    <edit file="src/math.js">
      <old>export function add(a, b) {\n  return a - b + 0;\n}</old>
      <new>export function add(a, b) {\n  return a + b;\n}</new>
    </edit>
  </edits>
</result>
\`\`\`\``
        };
      },
      gateRunnerFn: () => {
        diskWrites++;
        const current = fs.readFileSync(path.join(tmpRepo, 'src', 'math.js'), 'utf-8');
        if (current.includes('return a + b;')) {
          return { exitCode: 0, stdout: 'PASS', stderr: '', durationMs: 12 };
        }
        return { exitCode: 1, stdout: '', stderr: 'AssertionError: expected 5 got -1', durationMs: 15 };
      }
    });

    assert.strictEqual(result.verified, true, 'Loop must pass after stagnation escalation');
    assert.strictEqual(result.repaired, true);
    assert.strictEqual(result.escalatedTo, 'gemini');
    assert.ok(seenProviders.includes('claude') && seenProviders.includes('gemini'));
    assert.ok(fs.readFileSync(path.join(tmpRepo, 'src', 'math.js'), 'utf-8').includes('return a + b;'));
  });

  await t.test('5. AntigravityMCPServer exposes brain.run_task & brain.consult_dual without console.log calls', async () => {
    const mcp = new AntigravityMCPServer();
    const listed = await mcp.handleToolsList();
    const names = listed.tools.map(x => x.name);
    assert.ok(names.includes('brain.run_task'), 'Must expose brain.run_task');
    assert.ok(names.includes('brain.consult_dual'), 'Must expose brain.consult_dual');

    const src = fs.readFileSync(path.resolve('src/mcp/antigravity-server.js'), 'utf-8');
    assert.strictEqual(/console\.log\s*\(/.test(src), false, 'antigravity-server.js must not call console.log over stdio');
  });

  await t.test('6. runTask omits repo tree bloat unless requested and Claude getAssistantMessages ignores user prompts', async () => {
    let seenPayload = null;
    await runTask({
      question: 'Plain architecture question',
      provider: 'claude',
      mode: 'analysis',
      repoRoot: tmpRepo,
      ensureDaemonFn: async () => ({ running: true }),
      askFn: async (payload) => {
        seenPayload = payload;
        return { success: true, status: 'DONE', responseText: '<result><status>DONE</status><summary>OK</summary></result>', consultationId: 'c_plain' };
      }
    });
    assert.strictEqual(seenPayload.includeTree, false, 'Unrequested tasks must not attach full repo tree overhead');

    const contentSrc = fs.readFileSync(path.resolve('extension/content.js'), 'utf8');
    assert.ok(contentSrc.includes('font-user-message') && contentSrc.includes('isAssistantNode'), 'getAssistantMessages must filter out user message bubbles');
  });

  await t.test('7. runTask repair loop respects EXHAUSTED quota when escalating instead of blind flip', async () => {
    const seenProviders = [];
    const res = await runTask({
      question: 'Fix bug in src/math.js',
      provider: 'claude',
      mode: 'edit',
      apply: true,
      repair: true,
      verifyCommand: 'node -e "process.exit(1)"',
      repoRoot: tmpRepo,
      quotaLanes: {
        claude: { state: 'READY', quota: { zone: 'HEALTHY', remainingPct: 90 } },
        gemini: { state: 'COOLDOWN', quota: { zone: 'EXHAUSTED', remainingPct: 0, neonAvailable: false } }
      },
      ensureDaemonFn: async () => ({ running: true }),
      askFn: async (payload) => {
        seenProviders.push(payload.provider);
        return {
          success: true,
          status: 'DONE',
          consultationId: `c_q_${seenProviders.length}`,
          responseText: `\`\`\`xml
<result>
  <status>DONE</status>
  <summary>Try fix</summary>
  <edits><edit path="src/math.js"><old>return 0;</old><new>return 1;</new></edit></edits>
</result>
\`\`\``
        };
      },
      gateRunnerFn: () => ({ exitCode: 1, stdout: '', stderr: 'SAME_ERROR_HASH', durationMs: 5 })
    });

    assert.strictEqual(res.ok, false);
    assert.strictEqual(res.status, 'REPAIR_STAGNATED');
    assert.strictEqual(seenProviders.includes('gemini'), false, 'Must NOT escalate into EXHAUSTED Gemini lane');
    fs.writeFileSync(path.join(tmpRepo, 'src', 'math.js'), 'export function add(a, b) {\n  return 0;\n}\n', 'utf-8');
  });
});
