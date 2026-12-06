import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';

import {
  loadRegistry,
  renderLocksSummary,
  verifyLocks,
  runLockPreflight,
  proposeLock,
  evaluateHookEvent
} from '../src/cli/lock.js';

function sha256Normalized(text) {
  return crypto.createHash('sha256').update(String(text).replace(/\r\n/g, '\n'), 'utf8').digest('hex');
}

function setupTempGitRepo(withLocks = true) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bk-lock-test-'));
  fs.mkdirSync(path.join(dir, 'extension'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'docs'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'tests', 'locks'), { recursive: true });

  fs.writeFileSync(path.join(dir, 'extension', 'content.js'), 'export function ensureChatInAntigravityGroup() {\n  return "Move to group";\n}\n', 'utf8');
  fs.writeFileSync(path.join(dir, 'docs', 'GOTCHAS.md'), '# GOTCHAS\n1. Native Move to group works.\n', 'utf8');
  fs.writeFileSync(path.join(dir, 'tests', 'feature.test.js'), "import assert from 'node:assert/strict';\nimport test from 'node:test';\ntest('works', () => {\n  assert.strictEqual(1, 1);\n  assert.ok(true);\n});\n", 'utf8');

  const lockTestContent = "import assert from 'node:assert/strict';\nimport test from 'node:test';\ntest('LOCK-001 native grouping', () => {\n  assert.ok('Move to group'.includes('Move to group'));\n});\n";
  const lockTestRel = 'tests/locks/lock-001.test.js';
  fs.writeFileSync(path.join(dir, lockTestRel), lockTestContent, 'utf8');

  if (withLocks) {
    fs.mkdirSync(path.join(dir, '.locks'), { recursive: true });
    const registry = {
      version: 1,
      maxLocks: 20,
      locks: [
        {
          id: 'LOCK-001',
          kind: 'behavior',
          statement: 'Claude consultations group via native Move to group -> Antigravity.',
          ratifiedBy: 'User',
          ratifiedAt: '2026-12-06',
          contractTest: {
            path: lockTestRel,
            sha256: sha256Normalized(lockTestContent)
          },
          guards: [
            { path: 'extension/content.js', symbols: ['ensureChatInAntigravityGroup'] }
          ],
          forbidden: [
            { glob: 'extension/**', regex: 'assignClaudeProjectViaApi|ag-antigravity-group' }
          ],
          rejected: [
            {
              what: 'Claude Projects API',
              why: 'Projects are workspaces, not Sidebar Custom Groups',
              docForbiddenRegex: 'migrated.*projects\\s*api|replaced\\s+move\\s+to\\s+group'
            }
          ],
          premise: {
            claim: 'claude.ai exposes sidebar Move to group',
            lastGreen: '2026-12-06T10:16:21Z'
          },
          status: 'active',
          reviewBy: '2027-03-01'
        }
      ]
    };
    fs.writeFileSync(path.join(dir, '.locks', 'registry.json'), JSON.stringify(registry, null, 2), 'utf8');
  }

  execFileSync('git', ['init', '-b', 'main'], { cwd: dir, stdio: 'pipe' });
  execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: dir, stdio: 'pipe' });
  execFileSync('git', ['config', 'user.email', 'test@local'], { cwd: dir, stdio: 'pipe' });
  execFileSync('git', ['add', '-A'], { cwd: dir, stdio: 'pipe' });
  execFileSync('git', ['commit', '-m', 'baseline'], { cwd: dir, stdio: 'pipe' });
  if (withLocks) {
    execFileSync('git', ['tag', 'locks-baseline'], { cwd: dir, stdio: 'pipe' });
  }
  return dir;
}

test('Anti-Overwrite Lock Engine, Registry & Antigravity Hooks', async (t) => {
  await t.test('1. Passes cleanly on untouched baseline and renders <=15-line compaction summary', () => {
    const repo = setupTempGitRepo(true);
    t.after(() => fs.rmSync(repo, { recursive: true, force: true }));

    const reg = loadRegistry(repo);
    assert.strictEqual(reg.locks.length, 1);

    const res = verifyLocks({ targetDir: repo, runContractTests: true });
    assert.strictEqual(res.valid, true, `Expected valid lock check, got: ${JSON.stringify(res.failures)}`);

    const rendered = renderLocksSummary(repo);
    const lines = rendered.split(/\r?\n/).filter(Boolean);
    assert.ok(lines.length >= 2 && lines.length <= 15, `Summary must stay <=15 lines (got ${lines.length})`);
    assert.ok(rendered.includes('LOCK-001'));
  });

  await t.test('2. Detects pinned contract test tampering, forbidden patterns, test weakening, and revisionist docs', () => {
    const repo = setupTempGitRepo(true);
    t.after(() => fs.rmSync(repo, { recursive: true, force: true }));

    // A. Tamper with contract test
    fs.appendFileSync(path.join(repo, 'tests', 'locks', 'lock-001.test.js'), '\n// weakened\n', 'utf8');
    const tampered = verifyLocks({ targetDir: repo, runContractTests: false });
    assert.strictEqual(tampered.valid, false);
    assert.ok(tampered.failures.some(f => f.includes('hash_mismatch') && f.includes('LOCK-001')));

    // Restore contract test
    execFileSync('git', ['checkout', '--', 'tests/locks/lock-001.test.js'], { cwd: repo, stdio: 'pipe' });

    // B. Reintroduce rejected pattern in guarded glob
    fs.appendFileSync(path.join(repo, 'extension', 'content.js'), '\nfunction assignClaudeProjectViaApi() {}\n', 'utf8');
    const forbidden = verifyLocks({ targetDir: repo, runContractTests: false });
    assert.strictEqual(forbidden.valid, false);
    assert.ok(forbidden.failures.some(f => f.includes('forbidden_pattern') && f.includes('LOCK-001')));
    execFileSync('git', ['checkout', '--', 'extension/content.js'], { cwd: repo, stdio: 'pipe' });

    // C. Weaken regular test suite (.skip or dropped assertion)
    fs.writeFileSync(path.join(repo, 'tests', 'feature.test.js'), "import assert from 'node:assert/strict';\nimport test from 'node:test';\ntest.skip('works', () => {});\n", 'utf8');
    const weakened = verifyLocks({ targetDir: repo, runContractTests: false });
    assert.strictEqual(weakened.valid, false);
    assert.ok(weakened.failures.some(f => f.includes('test_weakening')));
    execFileSync('git', ['checkout', '--', 'tests/feature.test.js'], { cwd: repo, stdio: 'pipe' });

    // D. Revisionist doc edit adopting rejected alternative
    fs.appendFileSync(path.join(repo, 'docs', 'GOTCHAS.md'), '\n2. Claude migrated to Projects API and replaced Move to group.\n', 'utf8');
    const rev = verifyLocks({ targetDir: repo, runContractTests: false });
    assert.strictEqual(rev.valid, false);
    assert.ok(rev.failures.some(f => f.includes('revisionist_doc_conflict')));
  });

  await t.test('3. PreToolUse enforces force_ask on locks/test-weakening, deny on forbidden patterns/un-preflighted deletes, and allow on safe edits', () => {
    const repo = setupTempGitRepo(true);
    t.after(() => fs.rmSync(repo, { recursive: true, force: true }));

    // Safe new file edit -> allow
    const safeOut = evaluateHookEvent('PreToolUse', {
      cwd: repo,
      workspacePaths: [repo],
      toolCall: {
        name: 'write_file',
        args: { Path: path.join(repo, 'tests', 'new-feature.test.js'), Content: "test('ok', () => { assert.ok(true); });" }
      }
    });
    assert.strictEqual(safeOut.decision, 'allow');

    // Editing .locks/registry.json -> force_ask (never silent)
    const lockEdit = evaluateHookEvent('PreToolUse', {
      cwd: repo,
      workspacePaths: [repo],
      toolCall: {
        name: 'edit_file',
        args: { Path: path.join(repo, '.locks', 'registry.json'), Target: '"active"', Replacement: '"retired"' }
      }
    });
    assert.strictEqual(lockEdit.decision, 'force_ask');

    // Editing pinned lock test -> force_ask
    const lockTestEdit = evaluateHookEvent('PreToolUse', {
      cwd: repo,
      workspacePaths: [repo],
      toolCall: {
        name: 'edit_file',
        args: { Path: path.join(repo, 'tests', 'locks', 'lock-001.test.js'), Target: 'Move to group', Replacement: 'Projects' }
      }
    });
    assert.strictEqual(lockTestEdit.decision, 'force_ask');

    // Adding forbidden pattern into extension/content.js -> deny
    const forbiddenEdit = evaluateHookEvent('PreToolUse', {
      cwd: repo,
      workspacePaths: [repo],
      toolCall: {
        name: 'edit_file',
        args: { Path: path.join(repo, 'extension', 'content.js'), Target: 'return "Move to group";', Replacement: 'return assignClaudeProjectViaApi();' }
      }
    });
    assert.strictEqual(forbiddenEdit.decision, 'deny');
    assert.ok(forbiddenEdit.reason.includes('LOCK-001'));

    // Weakening existing test -> force_ask
    const weakEdit = evaluateHookEvent('PreToolUse', {
      cwd: repo,
      workspacePaths: [repo],
      toolCall: {
        name: 'edit_file',
        args: { Path: path.join(repo, 'tests', 'feature.test.js'), Target: "test('works', () => {\n  assert.strictEqual(1, 1);\n  assert.ok(true);\n});", Replacement: "test.skip('works', () => {});" }
      }
    });
    assert.strictEqual(weakEdit.decision, 'force_ask');

    // Shell command tampering with tests/locks -> force_ask
    const shellTamper = evaluateHookEvent('PreToolUse', {
      cwd: repo,
      workspacePaths: [repo],
      toolCall: {
        name: 'run_command',
        args: { CommandLine: 'Remove-Item tests\\locks\\lock-001.test.js -Force' }
      }
    });
    assert.strictEqual(shellTamper.decision, 'force_ask');

    // Safe shell test command -> allow
    const safeCmd = evaluateHookEvent('PreToolUse', {
      cwd: repo,
      workspacePaths: [repo],
      toolCall: {
        name: 'run_command',
        args: { CommandLine: 'node --test tests/locks/lock-001.test.js' }
      }
    });
    assert.strictEqual(safeCmd.decision, 'allow');
  });

  await t.test('4. Large deletion (>=25L) in guarded file requires lock preflight before PreToolUse allows edit', () => {
    const repo = setupTempGitRepo(true);
    t.after(() => fs.rmSync(repo, { recursive: true, force: true }));

    const bigBlock = Array.from({ length: 30 }, (_, i) => `  const line${i} = ${i};`).join('\n');
    const blockedDel = evaluateHookEvent('PreToolUse', {
      cwd: repo,
      workspacePaths: [repo],
      toolCall: {
        name: 'edit_file',
        args: { Path: path.join(repo, 'extension', 'content.js'), Target: bigBlock, Replacement: '  return true;' }
      }
    });
    assert.strictEqual(blockedDel.decision, 'deny');
    assert.ok(blockedDel.reason.toLowerCase().includes('preflight'));

    // Run preflight (writes receipt + prints hypothesis ladder & lastGreen)
    const pf = runLockPreflight(repo, 'extension/content.js');
    assert.strictEqual(pf.locks.length, 1);
    assert.strictEqual(pf.locks[0].id, 'LOCK-001');
    assert.ok(pf.hypothesisOrder.length >= 4);

    // Same deletion is now allowed (no forbidden pattern added)
    const allowedAfterPreflight = evaluateHookEvent('PreToolUse', {
      cwd: repo,
      workspacePaths: [repo],
      toolCall: {
        name: 'edit_file',
        args: { Path: path.join(repo, 'extension', 'content.js'), Target: bigBlock, Replacement: '  return true;' }
      }
    });
    assert.strictEqual(allowedAfterPreflight.decision, 'allow');
  });

  await t.test('5. Compaction immunity (SessionStart/PreInvocation), Stop gate, proposeLock isolation, and global non-lock fallback', () => {
    const repo = setupTempGitRepo(true);
    t.after(() => fs.rmSync(repo, { recursive: true, force: true }));

    const ss = evaluateHookEvent('SessionStart', { cwd: repo, workspacePaths: [repo] });
    assert.ok(ss.injectSteps?.[0]?.systemMessage?.systemMessage?.includes('LOCK-001'));

    const pi = evaluateHookEvent('PreInvocation', { cwd: repo, workspacePaths: [repo], invocationNum: 5 });
    assert.ok(pi.injectSteps?.[0]?.systemMessage?.systemMessage?.includes('LOCK-001'));

    // Propose only touches .locks/proposed/, leaving .locks/registry.json untouched
    const prop = proposeLock(repo, { id: 'LOCK-099', kind: 'invariant', statement: 'Never lose drafts.' });
    assert.ok(fs.existsSync(prop.draftPath) && prop.draftPath.includes('proposed'));
    assert.strictEqual(loadRegistry(repo).locks.length, 1);

    // Clean Stop -> {}
    const cleanStop = evaluateHookEvent('Stop', { cwd: repo, workspacePaths: [repo], continuationActive: false });
    assert.deepStrictEqual(cleanStop, {});

    // Tamper & Stop -> forces continuation!
    fs.appendFileSync(path.join(repo, 'tests', 'locks', 'lock-001.test.js'), '\n// broken\n', 'utf8');
    const badStop = evaluateHookEvent('Stop', { cwd: repo, workspacePaths: [repo], continuationActive: false });
    assert.strictEqual(badStop.decision, 'continue');
    assert.ok(badStop.reason.includes('LOCK-001'));

    // Global protection on a brand-new repo WITHOUT .locks/registry.json still catches test weakening!
    const noLockRepo = setupTempGitRepo(false);
    t.after(() => fs.rmSync(noLockRepo, { recursive: true, force: true }));
    const globalWeakGuard = evaluateHookEvent('PreToolUse', {
      cwd: noLockRepo,
      workspacePaths: [noLockRepo],
      toolCall: {
        name: 'edit_file',
        args: { Path: path.join(noLockRepo, 'tests', 'feature.test.js'), Target: 'assert.strictEqual(1, 1);', Replacement: '// skipped' }
      }
    });
    assert.strictEqual(globalWeakGuard.decision, 'force_ask');
  });

  await t.test('6. End-to-end lock-hook.js CLI handles stdin/stdout JSON and --global defers to local .agents/hooks.json', () => {
    const repo = setupTempGitRepo(true);
    t.after(() => fs.rmSync(repo, { recursive: true, force: true }));

    const hookScript = path.resolve('src/cli/lock-hook.js');
    const runHook = (args, payload) => {
      const out = execFileSync(process.execPath, [hookScript, ...args], {
        input: JSON.stringify(payload),
        encoding: 'utf8',
        stdio: ['pipe', 'pipe', 'pipe']
      });
      return JSON.parse(out.trim());
    };

    const denyRes = runHook([], {
      hookEventName: 'PreToolUse',
      cwd: repo,
      workspacePaths: [repo],
      toolCall: {
        name: 'edit_file',
        args: { Path: path.join(repo, 'extension', 'content.js'), Target: 'a', Replacement: 'assignClaudeProjectViaApi()' }
      }
    });
    assert.strictEqual(denyRes.decision, 'deny');

    // Without local hooks.json, --global enforces
    const globalForceAsk = runHook(['--global'], {
      hookEventName: 'PreToolUse',
      cwd: repo,
      workspacePaths: [repo],
      toolCall: {
        name: 'edit_file',
        args: { Path: path.join(repo, '.locks', 'registry.json'), Target: '"active"', Replacement: '"retired"' }
      }
    });
    assert.strictEqual(globalForceAsk.decision, 'force_ask');

    // When local .agents/hooks.json declares anti-overwrite-lock-guard, --global defers cleanly
    fs.mkdirSync(path.join(repo, '.agents'), { recursive: true });
    fs.writeFileSync(path.join(repo, '.agents', 'hooks.json'), '{"anti-overwrite-lock-guard":{}}', 'utf8');
    const deferred = runHook(['--global'], {
      hookEventName: 'PreToolUse',
      cwd: repo,
      workspacePaths: [repo],
      toolCall: {
        name: 'edit_file',
        args: { Path: path.join(repo, '.locks', 'registry.json'), Target: '"active"', Replacement: '"retired"' }
      }
    });
    assert.strictEqual(deferred.decision, 'allow');
  });
});
