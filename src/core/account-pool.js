// Multi-Account Pool Manager for Claude Web Free Rotation & Failover
import { existsSync, mkdirSync, readFileSync, writeFileSync, renameSync, unlinkSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { getDatabase, initDatabase } from '../storage/db.js';
import { releaseConsultation } from './state-machines.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = join(__dirname, '..', '..');

const DEFAULT_STATE_FILE = join(PROJECT_ROOT, '.claude-accounts.json');
const DEFAULT_PROFILES_ROOT = join(PROJECT_ROOT, '.chrome-profiles');
const DEFAULT_COOLDOWN_MS = 5 * 60 * 60 * 1000; // 5 hours (Claude Free rolling window)
const BASE_DEBUG_PORT = 9222;

export class AccountPool {
  constructor(options = {}) {
    this.stateFile = options.stateFile || DEFAULT_STATE_FILE;
    this.profilesRoot = options.profilesRoot || DEFAULT_PROFILES_ROOT;
    this.state = this.load();
  }

  /**
   * Load pool state from disk (auto-initializes if missing)
   */
  load() {
    if (!existsSync(this.stateFile)) {
      return { version: 1, activeAccountId: null, accounts: [] };
    }
    try {
      const raw = readFileSync(this.stateFile, 'utf-8');
      const parsed = JSON.parse(raw);
      return {
        version: parsed.version || 1,
        activeAccountId: parsed.activeAccountId || null,
        accounts: Array.isArray(parsed.accounts) ? parsed.accounts : []
      };
    } catch {
      return { version: 1, activeAccountId: null, accounts: [] };
    }
  }

  /**
   * Atomic write to disk with retry loop for Windows file locking resilience
   */
  save() {
    const dir = dirname(this.stateFile);
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
    const content = JSON.stringify(this.state, null, 2);
    const tmpFile = `${this.stateFile}.tmp.${Date.now()}.${Math.random().toString(36).slice(2, 6)}`;
    writeFileSync(tmpFile, content, 'utf-8');
    
    // Windows file-locking retry loop
    for (let attempt = 0; attempt < 5; attempt++) {
      try {
        renameSync(tmpFile, this.stateFile);
        return;
      } catch (err) {
        if (attempt === 4) {
          // Fallback direct write on persistent Windows handle locks
          try {
            writeFileSync(this.stateFile, content, 'utf-8');
            try { unlinkSync(tmpFile); } catch {}
            return;
          } catch (writeErr) {
            throw err;
          }
        }
        // Brief sync pause before retry
        const start = Date.now();
        while (Date.now() - start < 20) {}
      }
    }
  }

  /**
   * Auto-recover any EXHAUSTED accounts whose cooldown has expired
   */
  refreshCooldowns(now = Date.now()) {
    let changed = false;
    for (const acc of this.state.accounts) {
      if (acc.status === 'EXHAUSTED' && acc.cooldownUntil && acc.cooldownUntil <= now) {
        acc.status = 'AVAILABLE';
        acc.cooldownUntil = null;
        changed = true;
      }
    }
    if (changed) this.save();
    return changed;
  }

  /**
   * Allocate next unused Chrome remote debugging port
   */
  nextDebugPort() {
    const used = new Set(this.state.accounts.map(a => a.debugPort));
    let port = BASE_DEBUG_PORT;
    while (used.has(port)) port++;
    return port;
  }

  /**
   * Register a new Claude Free account with an isolated Chrome profile
   */
  addAccount(id, email = '') {
    const cleanId = id.trim().toLowerCase().replace(/[^a-z0-9_-]/g, '-');
    if (!cleanId) throw new Error('Account ID must contain alphanumeric characters');

    if (this.state.accounts.some(a => a.id === cleanId)) {
      throw new Error(`Account '${cleanId}' already exists`);
    }

    const profileDir = join(this.profilesRoot, cleanId);
    if (!existsSync(profileDir)) {
      mkdirSync(profileDir, { recursive: true });
    }

    const account = {
      id: cleanId,
      email: email || '',
      profileDir,
      debugPort: this.nextDebugPort(),
      status: this.state.accounts.length === 0 ? 'ACTIVE' : 'AVAILABLE',
      cooldownUntil: null,
      usageCount: 0,
      lastUsedAt: null,
      createdAt: new Date().toISOString()
    };

    this.state.accounts.push(account);
    if (!this.state.activeAccountId) {
      this.state.activeAccountId = cleanId;
    }
    this.save();
    return account;
  }

  /**
   * Remove an account from the pool (does not delete Chrome profile directory for safety)
   */
  removeAccount(id) {
    const idx = this.state.accounts.findIndex(a => a.id === id);
    if (idx === -1) throw new Error(`Account '${id}' not found`);

    const [removed] = this.state.accounts.splice(idx, 1);
    if (this.state.activeAccountId === id) {
      this.state.activeAccountId = null;
      const next = this.selectNextAvailable();
      if (next) {
        next.status = 'ACTIVE';
        this.state.activeAccountId = next.id;
      }
    }
    this.save();
    return removed;
  }

  /**
   * Get account by ID
   */
  getAccount(id) {
    this.refreshCooldowns();
    return this.state.accounts.find(a => a.id === id) || null;
  }

  /**
   * Get currently active account (or promote an available one)
   */
  getActiveAccount() {
    this.refreshCooldowns();
    if (this.state.activeAccountId) {
      const active = this.state.accounts.find(a => a.id === this.state.activeAccountId);
      if (active && active.status !== 'EXHAUSTED') {
        return active;
      }
    }
    const next = this.selectNextAvailable();
    if (next) {
      this.setActive(next.id);
      return next;
    }
    return null;
  }

  /**
   * Explicitly set an account as ACTIVE
   */
  setActive(id) {
    this.refreshCooldowns();
    const target = this.state.accounts.find(a => a.id === id);
    if (!target) throw new Error(`Account '${id}' not found`);

    for (const acc of this.state.accounts) {
      if (acc.status === 'ACTIVE' && acc.id !== id) {
        acc.status = 'AVAILABLE';
      }
    }

    target.status = 'ACTIVE';
    target.cooldownUntil = null;
    target.lastUsedAt = new Date().toISOString();
    target.usageCount = (target.usageCount || 0) + 1;
    this.state.activeAccountId = target.id;
    this.save();
    return target;
  }

  /**
   * Pick the best next AVAILABLE account (LRU: rested longest)
   */
  selectNextAvailable(excludeId = null) {
    this.refreshCooldowns();
    const candidates = this.state.accounts
      .filter(a => a.status === 'AVAILABLE' && a.id !== excludeId)
      .sort((a, b) => {
        if (!a.lastUsedAt && !b.lastUsedAt) return 0;
        if (!a.lastUsedAt) return -1;
        if (!b.lastUsedAt) return 1;
        return new Date(a.lastUsedAt).getTime() - new Date(b.lastUsedAt).getTime();
      });
    return candidates[0] || null;
  }

  /**
   * Mark an account as EXHAUSTED (rate-limited) with cooldown window
   */
  markExhausted(id, cooldownMs = DEFAULT_COOLDOWN_MS) {
    const acc = this.state.accounts.find(a => a.id === id);
    if (!acc) throw new Error(`Account '${id}' not found`);

    acc.status = 'EXHAUSTED';
    acc.cooldownUntil = Date.now() + cooldownMs;
    if (this.state.activeAccountId === id) {
      this.state.activeAccountId = null;
    }
    this.save();
    return acc;
  }

  /**
   * Manually reset cooldown for one account or all accounts
   */
  resetAccount(id = null) {
    for (const acc of this.state.accounts) {
      if (!id || acc.id === id) {
        if (acc.status === 'EXHAUSTED') {
          acc.status = 'AVAILABLE';
          acc.cooldownUntil = null;
        }
      }
    }
    this.save();
  }

  /**
   * Release any consultations stuck in CLAIMED_BY_CLAUDE back to READY_FOR_CLAUDE
   * so the failover account can pick them up immediately.
   */
  releaseStuckConsultations(dbPath = null) {
    try {
      let db;
      try {
        db = getDatabase();
      } catch {
        db = initDatabase(dbPath || undefined);
      }

      const stuck = db.prepare(`
        SELECT id FROM consultations WHERE status = 'CLAIMED_BY_CLAUDE'
      `).all();

      const releasedIds = [];
      for (const row of stuck) {
        releaseConsultation(row.id, 'account_rotation_failover');
        releasedIds.push(row.id);
      }
      return releasedIds;
    } catch {
      return [];
    }
  }

  /**
   * Full Atomic Failover Rotation:
   * 1. Mark current active account EXHAUSTED (default 5h cooldown)
   * 2. Release any CLAIMED_BY_CLAUDE consultations in SQLite
   * 3. Promote next AVAILABLE account to ACTIVE
   */
  rotate(options = {}) {
    const cooldownMs = options.cooldownMs || DEFAULT_COOLDOWN_MS;
    const releaseDb = options.releaseDb !== false;

    this.refreshCooldowns();

    const previousId = options.fromAccountId || this.state.activeAccountId;
    let previous = null;

    if (previousId) {
      previous = this.markExhausted(previousId, cooldownMs);
    }

    const releasedConsultations = releaseDb ? this.releaseStuckConsultations(options.dbPath) : [];

    const next = this.selectNextAvailable(previousId);
    let current = null;
    if (next) {
      current = this.setActive(next.id);
    }

    // If all accounts exhausted, compute soonest recovery time
    let nextRecoveryAt = null;
    let nextRecoveryAccount = null;
    if (!current && this.state.accounts.length > 0) {
      const sorted = [...this.state.accounts]
        .filter(a => a.cooldownUntil)
        .sort((a, b) => a.cooldownUntil - b.cooldownUntil);
      if (sorted[0]) {
        nextRecoveryAt = sorted[0].cooldownUntil;
        nextRecoveryAccount = sorted[0].id;
      }
    }

    return {
      previous,
      current,
      releasedConsultations,
      allExhausted: !current,
      nextRecoveryAccount,
      nextRecoveryAt
    };
  }

  /**
   * Get full pool status summary
   */
  getStatus() {
    this.refreshCooldowns();
    const now = Date.now();
    return {
      activeAccountId: this.state.activeAccountId,
      total: this.state.accounts.length,
      available: this.state.accounts.filter(a => a.status === 'AVAILABLE' || a.status === 'ACTIVE').length,
      exhausted: this.state.accounts.filter(a => a.status === 'EXHAUSTED').length,
      accounts: this.state.accounts.map(a => ({
        ...a,
        remainingCooldownMinutes: a.cooldownUntil && a.cooldownUntil > now
          ? Math.ceil((a.cooldownUntil - now) / 60000)
          : 0
      }))
    };
  }
}

export default AccountPool;
