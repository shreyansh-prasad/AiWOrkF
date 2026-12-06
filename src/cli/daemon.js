#!/usr/bin/env node
// Unified Daemon CLI - Launch Local + Remote MCP Servers + Reconciler
import { spawn } from 'node:child_process';
import { writeFileSync, readFileSync, existsSync, unlinkSync, openSync, closeSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

const PID_FILE = join(__dirname, '..', '..', '.daemon.pid');
const LOG_FILE = join(__dirname, '..', '..', 'daemon.log');

/**
 * Daemon manager for AI Brain services
 */
class DaemonManager {
  constructor() {
    this.processes = [];
  }

  /**
   * Check if daemon is already running
   */
  isRunning() {
    if (!existsSync(PID_FILE)) {
      return false;
    }

    try {
      const pid = parseInt(readFileSync(PID_FILE, 'utf-8').trim(), 10);
      
      // Check if process exists (Windows)
      try {
        process.kill(pid, 0); // Signal 0 checks existence without killing
        return true;
      } catch (err) {
        // EPERM means process exists but we lack permission to signal it
        if (err.code === 'EPERM') {
          return true;
        }
        // Process doesn't exist (ESRCH), clean up stale PID file
        try { unlinkSync(PID_FILE); } catch {}
        return false;
      }
    } catch {
      return false;
    }
  }

  /**
   * Start all daemon services
   */
  async start() {
    if (this.isRunning()) {
      console.log('❌ Daemon is already running');
      console.log(`   PID: ${readFileSync(PID_FILE, 'utf-8').trim()}`);
      console.log('   Use "npm run stop" to stop it first');
      return;
    }

    console.log('🧠 Starting AI Brain Daemon...\n');

    // Start daemon process in background with direct file descriptors so CLI exits cleanly
    const outFd = openSync(LOG_FILE, 'a');
    const errFd = openSync(LOG_FILE, 'a');
    const daemonProcess = spawn(process.execPath, [
      join(__dirname, 'daemon-worker.js')
    ], {
      detached: true,
      windowsHide: true,
      stdio: ['ignore', outFd, errFd],
      env: { ...process.env }
    });
    closeSync(outFd);
    closeSync(errFd);

    // Save PID
    writeFileSync(PID_FILE, daemonProcess.pid.toString());

    // Detach so it continues running
    daemonProcess.unref();

    // Wait a bit to check if it started successfully
    await new Promise(resolve => setTimeout(resolve, 2000));

    if (this.isRunning()) {
      console.log('✅ AI Brain Daemon started successfully\n');
      console.log('Services running:');
      console.log('   • Local MCP Server (stdio) - for Antigravity IDE');
      console.log('   • Remote MCP Server (HTTP) - http://127.0.0.1:4100');
      console.log('   • Reconciler Worker - syncing to Obsidian\n');
      console.log(`PID: ${daemonProcess.pid}`);
      console.log(`Logs: ${LOG_FILE}\n`);
      console.log('Use "npm run status" to check status');
      console.log('Use "npm run stop" to stop daemon');
    } else {
      console.log('❌ Failed to start daemon');
      console.log(`Check logs: ${LOG_FILE}`);
      process.exit(1);
    }
  }

  /**
   * Stop daemon services
   */
  stop() {
    if (!this.isRunning()) {
      console.log('⚠️  Daemon is not running');
      return;
    }

    try {
      const pid = parseInt(readFileSync(PID_FILE, 'utf-8').trim(), 10);
      console.log(`🛑 Stopping AI Brain Daemon (PID: ${pid})...`);

      // Send SIGTERM (graceful shutdown)
      process.kill(pid, 'SIGTERM');

      // Wait a bit
      setTimeout(() => {
        try {
          // Check if still running
          process.kill(pid, 0);
          // Still running, force kill
          console.log('   Force killing...');
          process.kill(pid, 'SIGKILL');
        } catch {
          // Process already stopped
        }

        // Clean up PID file
        if (existsSync(PID_FILE)) {
          unlinkSync(PID_FILE);
        }

        console.log('✅ Daemon stopped');
      }, 2000);
    } catch (error) {
      console.error('❌ Failed to stop daemon:', error.message);
      
      // Clean up stale PID file
      if (existsSync(PID_FILE)) {
        unlinkSync(PID_FILE);
      }
    }
  }

  /**
   * Show daemon status
   */
  async status() {
    const port = Number(process.env.AI_BRAIN_PORT || 4100);
    console.log('🧠 AI Brain Daemon Status\n');

    if (this.isRunning()) {
      const pid = readFileSync(PID_FILE, 'utf-8').trim();
      console.log('Status: ✅ Running');
      console.log(`PID: ${pid}`);
      console.log(`Logs: ${LOG_FILE}\n`);

      console.log('Services:');
      console.log('   • Local MCP Server (stdio) - Active');
      console.log(`   • Remote MCP Server (HTTP) - http://127.0.0.1:${port}`);
      console.log('   • Reconciler Worker - Active\n');

      console.log('To view logs:');
      console.log(`   Get-Content ${LOG_FILE} -Tail 20 -Wait`);
      return;
    }

    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 1500);
      const res = await fetch(`http://127.0.0.1:${port}/health`, { signal: controller.signal });
      clearTimeout(timer);
      if (res.ok) {
        const health = await res.json().catch(() => ({}));
        console.log('Status: ✅ Running (HTTP health check)');
        if (health.pid) console.log(`PID: ${health.pid}`);
        if (health.uptime !== undefined) console.log(`Uptime: ${health.uptime}s`);
        console.log(`Endpoint: http://127.0.0.1:${port}/health`);
        console.log(`Logs: ${LOG_FILE}\n`);
        console.log('Services:');
        console.log(`   • Remote MCP Server (HTTP) - http://127.0.0.1:${port}`);
        return;
      }
    } catch {
      // Daemon HTTP endpoint not reachable
    }

    console.log('Status: ❌ Not running\n');
    console.log('Start with: npm run start');
  }

  /**
   * View recent logs
   */
  logs(lines = 50) {
    if (!existsSync(LOG_FILE)) {
      console.log('No logs available');
      return;
    }

    console.log(`📋 Last ${lines} log lines:\n`);
    
    const content = readFileSync(LOG_FILE, 'utf-8');
    const logLines = content.split('\n');
    const recentLines = logLines.slice(-lines);
    
    recentLines.forEach(line => {
      if (line.trim()) console.log(line);
    });
  }
}

// CLI entry point
const command = process.argv[2] || 'help';
const manager = new DaemonManager();

switch (command) {
  case 'start':
    manager.start();
    break;

  case 'stop':
    manager.stop();
    break;

  case 'status':
    manager.status();
    break;

  case 'restart':
    manager.stop();
    setTimeout(() => manager.start(), 3000);
    break;

  case 'logs':
    const lines = parseInt(process.argv[3], 10) || 50;
    manager.logs(lines);
    break;

  case 'help':
  default:
    console.log('🧠 AI Brain Daemon CLI\n');
    console.log('Usage: node src/cli/daemon.js <command>\n');
    console.log('Commands:');
    console.log('   start    - Start daemon services');
    console.log('   stop     - Stop daemon services');
    console.log('   restart  - Restart daemon services');
    console.log('   status   - Show daemon status');
    console.log('   logs [n] - Show last n log lines (default: 50)\n');
    console.log('NPM shortcuts:');
    console.log('   npm run start  - Start daemon');
    console.log('   npm run stop   - Stop daemon');
    console.log('   npm run status - Show status');
    break;
}
