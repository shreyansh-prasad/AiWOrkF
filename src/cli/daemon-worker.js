#!/usr/bin/env node
// Daemon Worker - Single-Writer Background Core (Remote MCP + WS + Reconciler + Cleanup)
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { initDatabase, cleanupExpired } from '../storage/db.js';
import { reconcileBootState } from '../core/state-machines.js';
import RemoteMCPServer from '../mcp/remote-server.js';
import Reconciler from '../core/reconciler.js';
import VaultIndexer from '../core/vault-indexer.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const DEFAULT_LOG_PATH = path.resolve(__dirname, '..', '..', 'daemon.log');

/**
 * Appends line to logPath with deterministic byte-cap archive rotation (.1 .. .maxFiles)
 */
export function appendRotatingLog(logPath, text, options = {}) {
  const maxBytes = options.maxBytes || 5 * 1024 * 1024;
  const maxFiles = options.maxFiles || 3;
  try {
    const dir = path.dirname(logPath);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });

    let size = 0;
    try { size = fs.statSync(logPath).size; } catch {}

    if (size + Buffer.byteLength(text, 'utf-8') > maxBytes && size > 0) {
      for (let i = maxFiles; i >= 1; i--) {
        const src = i === 1 ? logPath : `${logPath}.${i - 1}`;
        const dst = `${logPath}.${i}`;
        if (i === maxFiles && fs.existsSync(dst)) {
          try { fs.unlinkSync(dst); } catch {}
        }
        if (fs.existsSync(src)) {
          try {
            if (fs.existsSync(dst)) fs.unlinkSync(dst);
            fs.renameSync(src, dst);
          } catch {}
        }
      }
    }
    fs.appendFileSync(logPath, text, 'utf-8');
  } catch {}
}

function attachRotatingFileLogger(logPath = DEFAULT_LOG_PATH) {
  const formatLine = (level, args) => {
    const msg = args.map(a => (typeof a === 'string' ? a : JSON.stringify(a))).join(' ');
    return `[${new Date().toISOString()}] [${level}] ${msg}\n`;
  };
  const origLog = console.log.bind(console);
  const origWarn = console.warn.bind(console);
  const origErr = console.error.bind(console);

  console.log = (...args) => {
    appendRotatingLog(logPath, formatLine('INFO', args));
    if (process.stdout.isTTY || process.env.AI_BRAIN_CONSOLE === '1') origLog(...args);
  };
  console.warn = (...args) => {
    appendRotatingLog(logPath, formatLine('WARN', args));
    origWarn(...args);
  };
  console.error = (...args) => {
    appendRotatingLog(logPath, formatLine('ERROR', args));
    origErr(...args);
  };
}

export class DaemonWorker {
  constructor(options = {}) {
    this.port = Number(options.port || process.env.AI_BRAIN_PORT || 4100);
    this.host = options.host || '127.0.0.1';
    this.remoteMCPServer = null;
    this.reconciler = null;
    this.vaultIndexer = null;
    this.cleanupIntervalId = null;
  }

  async start() {
    attachRotatingFileLogger();
    console.log('AI Brain Daemon Worker Starting');

    try {
      initDatabase();
      const bootRec = reconcileBootState();
      if (bootRec.expiredKeys > 0 || bootRec.expiredTaskLeases > 0 || bootRec.expiredConsultationLeases > 0) {
        console.log(`Boot recovery: cleared ${bootRec.expiredKeys} keys, ${bootRec.expiredTaskLeases} task leases, ${bootRec.expiredConsultationLeases} consult leases`);
      }

      const tokenHash = process.env.MCP_TOKEN_HASH;
      if (!tokenHash) {
        console.warn('No MCP_TOKEN_HASH set; local-only auth disabled mode active');
      }

      this.remoteMCPServer = new RemoteMCPServer({
        port: this.port,
        host: this.host,
        tokenHash
      });
      await this.remoteMCPServer.start();

      this.vaultIndexer = new VaultIndexer();
      this.vaultIndexer.syncOnce().catch(err => console.error('Initial VaultIndexer error:', err.message));
      this.vaultIndexer.startWatcher();

      this.reconciler = new Reconciler({ intervalMs: 30000, vaultIndexer: this.vaultIndexer });
      this.reconciler.start();

      this.cleanupIntervalId = setInterval(() => {
        try {
          const result = cleanupExpired();
          if (result.expiredKeys > 0 || result.expiredTaskLeases > 0 || result.expiredConsultationLeases > 0) {
            console.log(`Cleanup: ${result.expiredKeys} keys, ${result.expiredTaskLeases} task leases, ${result.expiredConsultationLeases} consult leases`);
          }
        } catch (error) {
          console.error('Cleanup error:', error.message);
        }
      }, 300000);
      if (this.cleanupIntervalId.unref) this.cleanupIntervalId.unref();

      console.log(`AI Brain Daemon Worker Running on http://${this.host}:${this.port}`);
    } catch (error) {
      console.error('Failed to start daemon worker:', error);
      process.exit(1);
    }
  }

  async stop() {
    console.log('Shutting down daemon worker...');
    if (this.cleanupIntervalId) clearInterval(this.cleanupIntervalId);
    if (this.vaultIndexer) this.vaultIndexer.stopWatcher();
    if (this.reconciler) this.reconciler.stop();
    if (this.remoteMCPServer) await this.remoteMCPServer.stop();
    console.log('Daemon worker stopped');
    process.exit(0);
  }
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isMain) {
  const worker = new DaemonWorker();
  process.on('SIGTERM', () => worker.stop());
  process.on('SIGINT', () => worker.stop());
  worker.start().catch(error => {
    console.error('Fatal error:', error);
    process.exit(1);
  });
}

export default DaemonWorker;
