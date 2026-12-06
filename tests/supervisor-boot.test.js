import test from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {
  acquireBootLock,
  releaseBootLock,
  mergeMcpConfigFile,
  cleanupStrayTestDbs,
  ensureDaemon,
  resolveCliProvider,
  installWindowsBootTask,
  uninstallWindowsBootTask
} from '../src/cli/supervisor.js';
import { appendRotatingLog } from '../src/cli/daemon-worker.js';

test('Slice 1: Zero-Touch Boot Supervisor, MCP Registration & Hygiene', async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bk-slice1-'));

  t.after(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  await t.test('1. Atomic wx boot lock grants ownership to only one concurrent caller', () => {
    const lockPath = path.join(tmpDir, '.daemon.lock');
    const first = acquireBootLock(lockPath, { pid: process.pid, staleMs: 30000 });
    assert.strictEqual(first.acquired, true);

    const second = acquireBootLock(lockPath, { pid: process.pid + 1, staleMs: 30000 });
    assert.strictEqual(second.acquired, false);

    releaseBootLock(lockPath, first.token);
    assert.strictEqual(fs.existsSync(lockPath), false);

    const third = acquireBootLock(lockPath, { pid: process.pid, staleMs: 30000 });
    assert.strictEqual(third.acquired, true);
    releaseBootLock(lockPath, third.token);
  });

  await t.test('2. Log rotation caps file size and rotates .1 / .2 archives safely', () => {
    const logPath = path.join(tmpDir, 'daemon.log');
    for (let i = 0; i < 20; i++) {
      appendRotatingLog(logPath, `entry-${i}-${'x'.repeat(80)}\n`, { maxBytes: 400, maxFiles: 2 });
    }
    assert.ok(fs.existsSync(logPath), 'Main log should exist');
    assert.ok(fs.existsSync(`${logPath}.1`), 'Rotated archive .1 should exist');
    assert.ok(!fs.existsSync(`${logPath}.3`), 'Archives beyond maxFiles=2 must be pruned');
    assert.ok(fs.statSync(logPath).size <= 550, 'Current log stays bounded near maxBytes');
  });

  await t.test('3. Idempotent mcp_config.json merge preserves existing entries and creates backup', () => {
    const cfgPath = path.join(tmpDir, 'mcp_config.json');
    fs.writeFileSync(cfgPath, JSON.stringify({
      mcpServers: {
        context: { command: 'node', args: ['other.js'] },
        rea: { command: 'cmd.exe', args: ['/c', 'rea'] }
      }
    }, null, 2));

    const first = mergeMcpConfigFile(cfgPath, 'C:\\Projects\\bk\\src\\mcp\\antigravity-server.js');
    assert.strictEqual(first.changed, true);
    assert.ok(first.backupPath && fs.existsSync(first.backupPath), 'Backup .bak must be created');

    const parsed = JSON.parse(fs.readFileSync(cfgPath, 'utf-8'));
    assert.ok(parsed.mcpServers.context, 'Existing context server preserved');
    assert.ok(parsed.mcpServers.rea, 'Existing rea server preserved');
    assert.strictEqual(parsed.mcpServers['ai-brain'].type, 'stdio');
    assert.strictEqual(parsed.mcpServers['ai-brain'].command, 'node');

    const second = mergeMcpConfigFile(cfgPath, 'C:\\Projects\\bk\\src\\mcp\\antigravity-server.js');
    assert.strictEqual(second.changed, false, 'Re-running merge is idempotent');
  });

  await t.test('4. Stray root test DB cleanup removes test_*.db* but preserves operational_state.db', () => {
    const rootDir = path.join(tmpDir, 'repo');
    fs.mkdirSync(rootDir, { recursive: true });
    fs.writeFileSync(path.join(rootDir, 'operational_state.db'), 'prod');
    fs.writeFileSync(path.join(rootDir, 'test_codebase_access_123.db'), 'stale');
    fs.writeFileSync(path.join(rootDir, 'test_codebase_access_123.db-wal'), 'stale');
    fs.writeFileSync(path.join(rootDir, 'test_codebase_access_123.db-shm'), 'stale');

    const removed = cleanupStrayTestDbs(rootDir);
    assert.strictEqual(removed.length, 3);
    assert.ok(fs.existsSync(path.join(rootDir, 'operational_state.db')), 'Production DB untouched');
    assert.ok(!fs.existsSync(path.join(rootDir, 'test_codebase_access_123.db')));
  });

  await t.test('5. ensureDaemon fails fast (<= 2.5s) instead of hanging when autoSpawn=false', async () => {
    const start = Date.now();
    await assert.rejects(
      () => ensureDaemon({ port: 49991, timeoutMs: 800, autoSpawn: false }),
      /Daemon not running|unreachable|fail-fast/i
    );
    const elapsed = Date.now() - start;
    assert.ok(elapsed < 2500, `Expected fail-fast < 2500ms, took ${elapsed}ms`);
  });

  await t.test('6. resolveCliProvider honors adviseProvider when no explicit provider is given', () => {
    const autoGemini = resolveCliProvider(null, {
      question: 'Trace dependency graph across src/core modules',
      fileCount: 12,
      mode: 'analysis'
    });
    assert.strictEqual(autoGemini.provider, 'gemini');
    assert.strictEqual(autoGemini.autoSelected, true);

    const explicitClaude = resolveCliProvider('claude', {
      question: 'Trace dependency graph across src/core modules',
      fileCount: 12,
      mode: 'analysis'
    });
    assert.strictEqual(explicitClaude.provider, 'claude');
    assert.strictEqual(explicitClaude.autoSelected, false);
  });

  await t.test('7. installWindowsBootTask falls back to user Startup .vbs when schtasks is unavailable', () => {
    const startupDir = path.join(tmpDir, 'Startup');
    const res = installWindowsBootTask({ taskName: 'TestAIBrainDaemon', startupDir, skipSchtasks: true });
    assert.strictEqual(res.installed, true);
    assert.strictEqual(res.method, 'startup_vbs');
    assert.ok(fs.existsSync(res.path));
    const scriptText = fs.readFileSync(res.path, 'utf-8');
    assert.ok(scriptText.includes('WScript.Shell') && scriptText.includes('ensure'));

    const rem = uninstallWindowsBootTask({ taskName: 'TestAIBrainDaemon', startupDir });
    assert.strictEqual(rem.removed, true);
    assert.ok(!fs.existsSync(res.path));
  });
});
