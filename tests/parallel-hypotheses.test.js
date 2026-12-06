import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runParallelHypotheses, runTask } from '../src/core/orchestrator.js';
import AntigravityMCPServer from '../src/mcp/antigravity-server.js';

test('Slice 5: Bounded Parallel Hypothesis Search', async (t) => {
  await t.test('1. runParallelHypotheses runs <=2 isolated candidates, picks smallest passing diff, and cleans temp dirs', async () => {
    const tmpRepo = fs.mkdtempSync(path.join(os.tmpdir(), 'bk-hypo-win-'));
    fs.mkdirSync(path.join(tmpRepo, 'src'), { recursive: true });
    fs.writeFileSync(path.join(tmpRepo, 'src', 'calc.js'), 'export function mul(a, b) {\n  return 0;\n}\n', 'utf-8');
    try {
      const seenProviders = [];
      const res = await runParallelHypotheses({
        goal: 'Fix mul(a, b) in src/calc.js',
        mode: 'edit',
        files: ['src/calc.js'],
        repoRoot: tmpRepo,
        maxHypotheses: 4, // must cap strictly at 2!
        verifyCommand: 'node -e "import(\'./src/calc.js\').then(m => process.exit(m.mul(3,4) === 12 ? 0 : 1))"',
        ensureDaemonFn: async () => ({ running: true }),
        askFn: async (p) => {
          seenProviders.push(p.provider);
          if (p.provider === 'claude') {
            // Valid passing fix with larger churn (+comment)
            return {
              success: true,
              status: 'DONE',
              consultationId: 'c_hypo_1',
              responseText: '```xml\n<result><status>DONE</status><summary>Verbose fix</summary><edits><edit file="src/calc.js"><old>export function mul(a, b) {\n  return 0;\n}</old><new>// verbose comment explaining multiplication\nexport function mul(a, b) {\n  const result = a * b;\n  return result;\n}</new></edit></edits></result>\n```'
            };
          }
          // Gemini passing fix with smaller diff churn
          return {
            success: true,
            status: 'DONE',
            consultationId: 'c_hypo_2',
            responseText: '```xml\n<result><status>DONE</status><summary>Minimal fix</summary><edits><edit file="src/calc.js"><old>  return 0;</old><new>  return a * b;</new></edit></edits></result>\n```'
          };
        }
      });

      assert.strictEqual(res.ok, true);
      assert.strictEqual(res.verified, true);
      assert.strictEqual(res.hypothesesTested, 2, 'Hard cap must prevent >2 parallel hypotheses');
      assert.strictEqual(seenProviders.length, 2);
      assert.strictEqual(res.provider, 'gemini', 'Must select smallest-diff passing hypothesis');
      const finalDisk = fs.readFileSync(path.join(tmpRepo, 'src', 'calc.js'), 'utf-8');
      assert.ok(finalDisk.includes('return a * b;'));
      assert.strictEqual(finalDisk.includes('verbose comment'), false);
    } finally {
      fs.rmSync(tmpRepo, { recursive: true, force: true });
    }
  });

  await t.test('2. runParallelHypotheses respects EXHAUSTED quota lanes and never mutates repo when all fail', async () => {
    const tmpRepo = fs.mkdtempSync(path.join(os.tmpdir(), 'bk-hypo-fail-'));
    fs.mkdirSync(path.join(tmpRepo, 'src'), { recursive: true });
    fs.writeFileSync(path.join(tmpRepo, 'src', 'calc.js'), 'export function mul(a, b) {\n  return 0;\n}\n', 'utf-8');
    try {
      const seenProviders = [];
      const res = await runParallelHypotheses({
        goal: 'Fix mul(a, b) in src/calc.js',
        mode: 'edit',
        files: ['src/calc.js'],
        repoRoot: tmpRepo,
        quotaLanes: {
          claude: { state: 'READY', quota: { zone: 'HEALTHY', remainingPct: 90 } },
          gemini: { state: 'COOLDOWN', quota: { zone: 'EXHAUSTED', remainingPct: 0, neonAvailable: false } }
        },
        ensureDaemonFn: async () => ({ running: true }),
        askFn: async (p) => {
          seenProviders.push(p.provider);
          return {
            success: true,
            status: 'DONE',
            consultationId: `c_f_${seenProviders.length}`,
            responseText: '```xml\n<result><status>DONE</status><summary>Wrong</summary><edits><edit file="src/calc.js"><old>  return 0;</old><new>  return -999;</new></edit></edits></result>\n```'
          };
        },
        gateRunnerFn: ({ repoRoot }) => {
          const txt = fs.readFileSync(path.join(repoRoot, 'src', 'calc.js'), 'utf-8');
          return txt.includes('a * b') ? { exitCode: 0, stdout: 'OK', stderr: '' } : { exitCode: 1, stdout: '', stderr: 'WRONG' };
        }
      });

      assert.strictEqual(res.ok, false);
      assert.strictEqual(seenProviders.includes('gemini'), false, 'Must NEVER send hypothesis to EXHAUSTED Gemini lane');
      assert.strictEqual(
        fs.readFileSync(path.join(tmpRepo, 'src', 'calc.js'), 'utf-8'),
        'export function mul(a, b) {\n  return 0;\n}\n',
        'Original repoRoot must stay untouched when no hypothesis passes'
      );
    } finally {
      fs.rmSync(tmpRepo, { recursive: true, force: true });
    }
  });

  await t.test('3. runTask({ parallelHypotheses: true }) & MCP schema expose parallel hypothesis search', async () => {
    const tmpRepo = fs.mkdtempSync(path.join(os.tmpdir(), 'bk-hypo-task-'));
    fs.mkdirSync(path.join(tmpRepo, 'src'), { recursive: true });
    fs.writeFileSync(path.join(tmpRepo, 'src', 'sum.js'), 'export const sum = (a, b) => 0;\n', 'utf-8');
    try {
      const res = await runTask({
        goal: 'Fix sum in src/sum.js',
        mode: 'edit',
        files: ['src/sum.js'],
        parallelHypotheses: true,
        repoRoot: tmpRepo,
        ensureDaemonFn: async () => ({ running: true }),
        askFn: async (p) => ({
          success: true,
          status: 'DONE',
          consultationId: `c_t_${p.provider}`,
          responseText: p.provider === 'claude'
            ? '```xml\n<result><status>DONE</status><summary>OK</summary><edits><edit file="src/sum.js"><old>=> 0;</old><new>=> a + b;</new></edit></edits></result>\n```'
            : '```xml\n<result><status>DONE</status><summary>Bad</summary><edits><edit file="src/sum.js"><old>=> 0;</old><new>=> a - b;</new></edit></edits></result>\n```'
        }),
        gateRunnerFn: ({ repoRoot }) => {
          const txt = fs.readFileSync(path.join(repoRoot, 'src', 'sum.js'), 'utf-8');
          return txt.includes('a + b') ? { exitCode: 0, stdout: 'PASS', stderr: '' } : { exitCode: 1, stdout: '', stderr: 'FAIL' };
        }
      });

      assert.strictEqual(res.ok, true);
      assert.strictEqual(res.hypothesisSearchUsed, true);
      assert.ok(fs.readFileSync(path.join(tmpRepo, 'src', 'sum.js'), 'utf-8').includes('=> a + b;'));

      const mcp = new AntigravityMCPServer();
      const tools = (await mcp.handleToolsList()).tools;
      const runTaskTool = tools.find(x => x.name === 'brain.run_task');
      assert.ok(runTaskTool.inputSchema.properties.parallelHypotheses);
    } finally {
      fs.rmSync(tmpRepo, { recursive: true, force: true });
    }
  });
});
