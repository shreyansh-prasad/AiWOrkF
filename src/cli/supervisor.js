#!/usr/bin/env node
// Detached Boot Supervisor, Lock Guard, MCP Installer & Diagnostics
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { spawn, execFileSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { adviseProvider } from '../core/advisor.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const DEFAULT_ROOT = path.resolve(__dirname, '..', '..');
const DEFAULT_MCP_CONFIG = path.join(os.homedir(), '.gemini', 'config', 'mcp_config.json');

function isPidAlive(pid) {
  if (!pid || typeof pid !== 'number') return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err && err.code === 'EPERM';
  }
}

/**
 * Atomic wx lockfile acquisition with stale/dead-PID recovery
 */
export function acquireBootLock(lockPath, options = {}) {
  const pid = options.pid || process.pid;
  const staleMs = options.staleMs || 30000;
  const token = crypto.randomBytes(8).toString('hex');
  const dir = path.dirname(lockPath);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });

  const tryCreate = () => {
    const fd = fs.openSync(lockPath, 'wx');
    try {
      fs.writeFileSync(fd, JSON.stringify({ pid, token, createdAt: Date.now() }), 'utf-8');
    } finally {
      fs.closeSync(fd);
    }
    return { acquired: true, token, lockPath };
  };

  try {
    return tryCreate();
  } catch (err) {
    if (err.code !== 'EEXIST') throw err;
    try {
      const existing = JSON.parse(fs.readFileSync(lockPath, 'utf-8'));
      const age = Date.now() - (existing.createdAt || 0);
      const alive = existing.pid === pid || isPidAlive(existing.pid);
      if (age > staleMs || !alive) {
        fs.unlinkSync(lockPath);
        return tryCreate();
      }
    } catch {
      try {
        const stat = fs.statSync(lockPath);
        if (Date.now() - stat.mtimeMs > staleMs) {
          fs.unlinkSync(lockPath);
          return tryCreate();
        }
      } catch {}
    }
    return { acquired: false, token: null, lockPath };
  }
}

export function releaseBootLock(lockPath, token) {
  if (!lockPath || !fs.existsSync(lockPath)) return false;
  try {
    if (token) {
      const raw = JSON.parse(fs.readFileSync(lockPath, 'utf-8'));
      if (raw.token !== token) return false;
    }
    fs.unlinkSync(lockPath);
    return true;
  } catch {
    return false;
  }
}

/**
 * Idempotently merges ai-brain stdio server into Antigravity mcp_config.json with backup
 */
export function mergeMcpConfigFile(configPath = DEFAULT_MCP_CONFIG, serverPath = path.join(DEFAULT_ROOT, 'src', 'mcp', 'antigravity-server.js')) {
  const resolvedServer = path.resolve(serverPath);
  let current = { mcpServers: {} };
  let backupPath = null;

  if (fs.existsSync(configPath)) {
    const raw = fs.readFileSync(configPath, 'utf-8');
    try {
      current = JSON.parse(raw || '{}');
    } catch (err) {
      throw new Error(`Invalid JSON in ${configPath}: ${err.message}`);
    }
    if (!current.mcpServers || typeof current.mcpServers !== 'object') {
      current.mcpServers = {};
    }
    const existing = current.mcpServers['ai-brain'];
    if (
      existing &&
      existing.command === 'node' &&
      Array.isArray(existing.args) &&
      existing.args[0] === resolvedServer &&
      existing.type === 'stdio'
    ) {
      return { changed: false, configPath, backupPath: null };
    }
    backupPath = `${configPath}.bak.${Date.now()}`;
    fs.writeFileSync(backupPath, raw, 'utf-8');
  } else {
    fs.mkdirSync(path.dirname(configPath), { recursive: true });
  }

  current.mcpServers['ai-brain'] = {
    command: 'node',
    args: [resolvedServer],
    type: 'stdio'
  };

  fs.writeFileSync(configPath, JSON.stringify(current, null, 2) + '\n', 'utf-8');
  return { changed: true, configPath, backupPath };
}

/**
 * Removes leftover test_*.db* artifacts in project root without touching operational_state.db
 */
export function cleanupStrayTestDbs(rootDir = DEFAULT_ROOT) {
  if (!fs.existsSync(rootDir)) return [];
  const removed = [];
  for (const name of fs.readdirSync(rootDir)) {
    if (/^test_.*\.(db|db-wal|db-shm)$/i.test(name)) {
      const full = path.join(rootDir, name);
      try {
        fs.unlinkSync(full);
        removed.push(name);
      } catch {}
    }
  }
  return removed;
}

/**
 * Resolves CLI/MCP provider honoring explicit override or adviseProvider()
 */
export function resolveCliProvider(explicitProvider, { question = '', fileCount = 0, estimatedTokens = 0, mode = 'analysis' } = {}) {
  const norm = explicitProvider ? String(explicitProvider).trim().toLowerCase() : '';
  if (norm === 'claude' || norm === 'gemini') {
    return { provider: norm, autoSelected: false, advice: null };
  }
  const advice = adviseProvider({ text: question, fileCount, estimatedTokens, mode });
  return {
    provider: advice.provider === 'gemini' ? 'gemini' : 'claude',
    autoSelected: true,
    advice
  };
}

export async function probeDaemon({ host = '127.0.0.1', port = 4100, timeoutMs = 1000 } = {}) {
  for (const route of ['/api/healthz', '/api/status']) {
    try {
      const res = await fetch(`http://${host}:${port}${route}`, {
        signal: AbortSignal.timeout(timeoutMs)
      });
      if (res.ok) {
        const data = await res.json().catch(() => ({}));
        return { alive: true, route, data };
      }
    } catch {}
  }
  return { alive: false, route: null, data: null };
}

/**
 * Ensures daemon worker is reachable on localhost or spawns detached breakaway instance; fails fast if disabled/unreachable
 */
export async function ensureDaemon({
  host = '127.0.0.1',
  port = 4100,
  timeoutMs = 8000,
  autoSpawn = true,
  projectRoot = DEFAULT_ROOT
} = {}) {
  const probeTimeout = Math.min(800, Math.max(250, Math.floor(timeoutMs / 3)));
  const first = await probeDaemon({ host, port, timeoutMs: probeTimeout });
  if (first.alive) {
    return { ok: true, alreadyRunning: true, health: first.data };
  }

  if (!autoSpawn) {
    throw new Error(`Daemon not running / unreachable on http://${host}:${port} (fail-fast)`);
  }

  const lockPath = path.join(projectRoot, '.daemon.lock');
  const lock = acquireBootLock(lockPath, { staleMs: 20000 });
  const deadline = Date.now() + timeoutMs;

  try {
    if (lock.acquired) {
      const workerScript = path.join(projectRoot, 'src', 'cli', 'daemon-worker.js');
      const child = spawn(process.execPath, [workerScript], {
        cwd: projectRoot,
        detached: true,
        windowsHide: true,
        stdio: 'ignore',
        env: { ...process.env, AI_BRAIN_PORT: String(port) }
      });
      child.unref();
    }

    while (Date.now() < deadline) {
      await new Promise(r => setTimeout(r, 150));
      const check = await probeDaemon({ host, port, timeoutMs: 800 });
      if (check.alive) {
        return { ok: true, spawned: lock.acquired, health: check.data };
      }
    }
    throw new Error(`Daemon failed to become healthy on http://${host}:${port} within ${timeoutMs}ms`);
  } finally {
    if (lock.acquired) releaseBootLock(lockPath, lock.token);
  }
}

export function getWindowsStartupScriptPath(taskName = 'AIBrainDaemon', startupDir = null) {
  const baseDir = startupDir || (
    process.env.APPDATA
      ? path.join(process.env.APPDATA, 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'Startup')
      : path.join(os.homedir(), 'AppData', 'Roaming', 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'Startup')
  );
  return path.join(baseDir, `${taskName}.vbs`);
}

export function installWindowsBootTask({
  taskName = 'AIBrainDaemon',
  projectRoot = DEFAULT_ROOT,
  startupDir = null,
  skipSchtasks = false
} = {}) {
  const supervisorScript = path.join(projectRoot, 'src', 'cli', 'supervisor.js');
  const command = `"${process.execPath}" "${supervisorScript}" ensure`;

  if (!skipSchtasks) {
    try {
      execFileSync('schtasks', ['/Create', '/TN', taskName, '/TR', command, '/SC', 'ONLOGON', '/RL', 'LIMITED', '/F'], {
        encoding: 'utf-8',
        stdio: 'pipe',
        windowsHide: true
      });
      return { installed: true, method: 'schtasks', taskName, command };
    } catch {
      // Non-admin Windows accounts lack ONLOGON Task Scheduler permission; fall back to user Startup folder
    }
  }

  const vbsPath = getWindowsStartupScriptPath(taskName, startupDir);
  fs.mkdirSync(path.dirname(vbsPath), { recursive: true });
  const escapedNode = process.execPath.replace(/"/g, '""');
  const escapedScript = supervisorScript.replace(/"/g, '""');
  const vbsContent = `' Auto-generated by AI Brain supervisor\r\nCreateObject("WScript.Shell").Run """${escapedNode}"" ""${escapedScript}"" ensure", 0, False\r\n`;
  fs.writeFileSync(vbsPath, vbsContent, 'utf-8');
  return { installed: true, method: 'startup_vbs', taskName, path: vbsPath, command };
}

export function uninstallWindowsBootTask({ taskName = 'AIBrainDaemon', startupDir = null } = {}) {
  let removed = false;
  try {
    execFileSync('schtasks', ['/Delete', '/TN', taskName, '/F'], {
      encoding: 'utf-8',
      stdio: 'pipe',
      windowsHide: true
    });
    removed = true;
  } catch {}

  const vbsPath = getWindowsStartupScriptPath(taskName, startupDir);
  if (fs.existsSync(vbsPath)) {
    fs.unlinkSync(vbsPath);
    removed = true;
  }
  return { removed, taskName, path: vbsPath };
}

async function runCli() {
  const args = process.argv.slice(2);
  const cmd = args[0] || 'doctor';
  const fix = args.includes('--fix');

  switch (cmd) {
    case 'ensure': {
      const res = await ensureDaemon({ autoSpawn: true, timeoutMs: 10000 });
      process.stderr.write(`${JSON.stringify(res)}\n`);
      break;
    }
    case 'up': {
      const cleaned = cleanupStrayTestDbs(DEFAULT_ROOT);
      const mcp = mergeMcpConfigFile(DEFAULT_MCP_CONFIG);
      const daemon = await ensureDaemon({ autoSpawn: true, timeoutMs: 10000 });
      process.stderr.write(`AI Brain UP | Daemon: ${daemon.alreadyRunning ? 'online' : 'spawned'} | MCP merged: ${mcp.changed} | Stray DBs cleaned: ${cleaned.length}\n`);
      break;
    }
    case 'install-mcp': {
      const res = mergeMcpConfigFile(DEFAULT_MCP_CONFIG);
      process.stderr.write(`${JSON.stringify(res, null, 2)}\n`);
      break;
    }
    case 'clean-dbs': {
      const removed = cleanupStrayTestDbs(DEFAULT_ROOT);
      process.stderr.write(`Removed ${removed.length} stray test DB file(s)\n`);
      break;
    }
    case 'install-boot': {
      const res = installWindowsBootTask();
      process.stderr.write(`Installed Windows logon task: ${res.taskName}\n`);
      break;
    }
    case 'uninstall-boot': {
      const res = uninstallWindowsBootTask();
      process.stderr.write(`Removed Windows logon task: ${res.taskName}\n`);
      break;
    }
    case 'doctor': {
      if (fix) {
        cleanupStrayTestDbs(DEFAULT_ROOT);
        mergeMcpConfigFile(DEFAULT_MCP_CONFIG);
      }
      const probe = await probeDaemon({ timeoutMs: 1500 });
      let hasMcp = false;
      try {
        const cfg = JSON.parse(fs.readFileSync(DEFAULT_MCP_CONFIG, 'utf-8'));
        hasMcp = Boolean(cfg?.mcpServers?.['ai-brain']);
      } catch {}
      const stray = fs.readdirSync(DEFAULT_ROOT).filter(n => /^test_.*\.(db|db-wal|db-shm)$/i.test(n));
      const report = {
        nodeVersion: process.version,
        daemonOnline: probe.alive,
        daemonHealth: probe.data,
        mcpConfigured: hasMcp,
        mcpConfigPath: DEFAULT_MCP_CONFIG,
        strayTestDbs: stray.length
      };
      process.stderr.write(`${JSON.stringify(report, null, 2)}\n`);
      break;
    }
    default:
      process.stderr.write('Usage: node src/cli/supervisor.js <up|ensure|doctor|install-mcp|install-boot|uninstall-boot|clean-dbs> [--fix]\n');
      process.exit(1);
  }
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isMain) {
  runCli().catch((err) => {
    process.stderr.write(`Supervisor error: ${err.message}\n`);
    process.exit(1);
  });
}
