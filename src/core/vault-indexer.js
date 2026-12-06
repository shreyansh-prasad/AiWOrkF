import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { getDatabase } from '../storage/db.js';
import { VAULT_ROOT } from '../storage/vault.js';
import { indexNote } from '../storage/fts.js';

const SKIP_DIRS = new Set(['.obsidian', '.git', 'node_modules', '.gemini']);

/**
 * Splits markdown into { heading, content } sections for granular FTS5 hits.
 */
export function splitMarkdownSections(markdown) {
  const lines = String(markdown || '').split(/\r?\n/);
  const sections = [];
  let currentHeading = 'Overview';
  let buffer = [];

  for (const line of lines) {
    const match = line.match(/^#{1,4}\s+(.+)$/);
    if (match) {
      if (buffer.length > 0) {
        const body = buffer.join('\n').trim();
        if (body) sections.push({ heading: currentHeading, content: body });
      }
      currentHeading = match[1].trim();
      buffer = [line];
    } else {
      buffer.push(line);
    }
  }
  const tail = buffer.join('\n').trim();
  if (tail) sections.push({ heading: currentHeading, content: tail });
  if (sections.length === 0 && String(markdown || '').trim()) {
    sections.push({ heading: 'Overview', content: String(markdown).trim() });
  }
  return sections;
}

function walkMarkdownFiles(rootDir) {
  const results = [];
  if (!rootDir || !fs.existsSync(rootDir)) return results;

  const visit = (dir) => {
    let entries = [];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      if (SKIP_DIRS.has(ent.name)) continue;
      const fullPath = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        visit(fullPath);
      } else if (ent.isFile() && ent.name.toLowerCase().endsWith('.md')) {
        results.push(fullPath);
      }
    }
  };
  visit(rootDir);
  return results;
}

/**
 * Hash-checked incremental Obsidian -> SQLite FTS5 (`notes_fts`) synchronizer & live watcher.
 */
export class VaultIndexer {
  constructor(options = {}) {
    this.vaultRoot = options.vaultRoot || VAULT_ROOT;
    this.db = options.db || null;
    this.debounceMs = options.debounceMs ?? 250;
    this.retryDelayMs = options.retryDelayMs ?? 40;
    this.readFileSyncFn = options.readFileSyncFn || ((p) => fs.readFileSync(p, 'utf-8'));
    this.watcher = null;
    this.debounceTimer = null;
    this.pendingPaths = new Set();
    this.isSyncing = false;
  }

  getDb() {
    return this.db || getDatabase();
  }

  async readWithRetry(filePath, maxAttempts = 3) {
    let lastErr = null;
    for (let i = 0; i < maxAttempts; i++) {
      try {
        return this.readFileSyncFn(filePath);
      } catch (err) {
        lastErr = err;
        if (err && (err.code === 'EBUSY' || err.code === 'EPERM' || err.code === 'EACCES') && i < maxAttempts - 1) {
          await new Promise(r => setTimeout(r, this.retryDelayMs * (i + 1)));
          continue;
        }
        throw err;
      }
    }
    throw lastErr;
  }

  async syncFile(absPath) {
    const db = this.getDb();
    const relPath = path.relative(this.vaultRoot, absPath).replace(/\\/g, '/');
    if (!relPath || relPath.startsWith('..') || !relPath.toLowerCase().endsWith('.md')) {
      return { status: 'ignored', relPath };
    }

    if (!fs.existsSync(absPath)) {
      db.prepare('DELETE FROM notes_fts WHERE note_path = ?').run(relPath);
      db.prepare('DELETE FROM vault_file_hashes WHERE path = ?').run(relPath);
      return { status: 'removed', relPath };
    }

    let content;
    try {
      content = await this.readWithRetry(absPath);
    } catch {
      return { status: 'skipped_locked', relPath };
    }

    const sha256 = crypto.createHash('sha256').update(content).digest('hex');
    const existing = db.prepare('SELECT sha256 FROM vault_file_hashes WHERE path = ?').get(relPath);
    if (existing && existing.sha256 === sha256) {
      return { status: 'skipped', relPath };
    }

    const sections = splitMarkdownSections(content);
    db.exec('BEGIN IMMEDIATE;');
    try {
      db.prepare('DELETE FROM notes_fts WHERE note_path = ?').run(relPath);
      for (const sec of sections) {
        indexNote(relPath, sec.heading, sec.content);
      }
      db.prepare(`
        INSERT OR REPLACE INTO vault_file_hashes (path, sha256, updated_at)
        VALUES (?, ?, unixepoch())
      `).run(relPath, sha256);
      db.exec('COMMIT;');
    } catch (err) {
      db.exec('ROLLBACK;');
      throw err;
    }

    return { status: 'indexed', relPath, sections: sections.length };
  }

  async syncOnce() {
    if (!this.vaultRoot || !fs.existsSync(this.vaultRoot)) {
      return { indexed: 0, skipped: 0, removed: 0 };
    }
    const db = this.getDb();
    const absFiles = walkMarkdownFiles(this.vaultRoot);
    const seenRel = new Set();

    let indexed = 0;
    let skipped = 0;
    let removed = 0;

    for (const absPath of absFiles) {
      const rel = path.relative(this.vaultRoot, absPath).replace(/\\/g, '/');
      seenRel.add(rel);
      const outcome = await this.syncFile(absPath);
      if (outcome.status === 'indexed') indexed++;
      else if (outcome.status === 'skipped') skipped++;
    }

    // Prune notes deleted from vault directory
    const trackedRows = db.prepare('SELECT path FROM vault_file_hashes').all();
    for (const row of trackedRows) {
      if (!seenRel.has(row.path)) {
        db.prepare('DELETE FROM notes_fts WHERE note_path = ?').run(row.path);
        db.prepare('DELETE FROM vault_file_hashes WHERE path = ?').run(row.path);
        removed++;
      }
    }

    return { indexed, skipped, removed };
  }

  async flushPending() {
    if (this.isSyncing || this.pendingPaths.size === 0) return;
    this.isSyncing = true;
    const batch = Array.from(this.pendingPaths);
    this.pendingPaths.clear();
    try {
      for (const absPath of batch) {
        await this.syncFile(absPath);
      }
    } finally {
      this.isSyncing = false;
      if (this.pendingPaths.size > 0) {
        this.scheduleFlush();
      }
    }
  }

  scheduleFlush() {
    if (this.debounceTimer) clearTimeout(this.debounceTimer);
    this.debounceTimer = setTimeout(() => {
      this.debounceTimer = null;
      this.flushPending().catch(() => {});
    }, this.debounceMs);
    if (this.debounceTimer.unref) this.debounceTimer.unref();
  }

  startWatcher() {
    if (this.watcher || !this.vaultRoot || !fs.existsSync(this.vaultRoot)) return false;
    try {
      this.watcher = fs.watch(this.vaultRoot, { recursive: true }, (_eventType, filename) => {
        if (!filename) return;
        const rel = String(filename).replace(/\\/g, '/');
        if (!rel.toLowerCase().endsWith('.md')) return;
        if (rel.split('/').some(p => SKIP_DIRS.has(p))) return;
        this.pendingPaths.add(path.resolve(this.vaultRoot, rel));
        this.scheduleFlush();
      });
      if (this.watcher.unref) this.watcher.unref();
      this.watcher.on('error', () => {});
      return true;
    } catch {
      return false;
    }
  }

  stopWatcher() {
    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer);
      this.debounceTimer = null;
    }
    this.pendingPaths.clear();
    if (this.watcher) {
      try { this.watcher.close(); } catch {}
      this.watcher = null;
    }
  }
}

export default VaultIndexer;
