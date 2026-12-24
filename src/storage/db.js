// Database Connection Manager using Node.js built-in node:sqlite
import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join, resolve } from 'node:path';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
export const CANONICAL_DB_PATH = resolve(__dirname, '..', '..', 'operational_state.db');

let dbInstance = null;
let dbInstancePath = null;

/**
 * Initialize SQLite database with WAL mode and production settings
 * @param {string|null} [dbPath] - Optional explicit path to SQLite database file
 * @returns {DatabaseSync} Configured database instance
 */
export function initDatabase(dbPath = null) {
  const hasExplicitPath = dbPath !== null && dbPath !== undefined;
  const isMemoryDb = hasExplicitPath && String(dbPath).trim() === ':memory:';
  const resolvedTarget = isMemoryDb
    ? ':memory:'
    : (hasExplicitPath
      ? resolve(String(dbPath))
      : (process.env.AI_BRAIN_DB_PATH ? resolve(process.env.AI_BRAIN_DB_PATH) : CANONICAL_DB_PATH));

  if (dbInstance) {
    if (!hasExplicitPath || (!isMemoryDb && dbInstancePath === resolvedTarget)) {
      return dbInstance;
    }
    closeDatabase();
  }

  // Open database with WAL journal mode for better concurrency
  const db = new DatabaseSync(resolvedTarget);

  // Configure production settings (busy_timeout first so WAL lock contention waits safely)
  db.exec('PRAGMA busy_timeout = 5000;');
  if (!isMemoryDb) {
    db.exec('PRAGMA journal_mode = WAL;');
  }
  db.exec('PRAGMA foreign_keys = ON;');
  db.exec('PRAGMA synchronous = NORMAL;'); // Balance between safety and speed
  db.exec('PRAGMA cache_size = -20000;'); // 20MB in-memory page cache
  db.exec('PRAGMA temp_store = MEMORY;'); // Temporary tables and indices in RAM

  // Run schema migrations
  const schemaSQL = readFileSync(join(__dirname, 'schema.sql'), 'utf-8');
  db.exec(schemaSQL);

  // Idempotent additive migrations for pre-existing operational_state.db files
  const existingCols = new Set(db.prepare('PRAGMA table_info(consultations)').all().map(c => c.name));
  if (!existingCols.has('provider')) {
    db.exec("ALTER TABLE consultations ADD COLUMN provider TEXT NOT NULL DEFAULT 'claude';");
  }
  if (!existingCols.has('lease_token')) {
    db.exec('ALTER TABLE consultations ADD COLUMN lease_token INTEGER NOT NULL DEFAULT 0;');
  }
  if (!existingCols.has('attempt_count')) {
    db.exec('ALTER TABLE consultations ADD COLUMN attempt_count INTEGER NOT NULL DEFAULT 0;');
  }
  if (!existingCols.has('not_before')) {
    db.exec('ALTER TABLE consultations ADD COLUMN not_before INTEGER NOT NULL DEFAULT 0;');
  }
  db.exec('CREATE INDEX IF NOT EXISTS idx_consultations_dispatch ON consultations(status, provider, not_before);');

  const laneCols = new Set(db.prepare('PRAGMA table_info(provider_lanes)').all().map(c => c.name));
  if (!laneCols.has('quota_json')) {
    db.exec('ALTER TABLE provider_lanes ADD COLUMN quota_json TEXT;');
  }

  const gateCols = new Set(db.prepare('PRAGMA table_info(gate_runs)').all().map(c => c.name));
  if (!gateCols.has('author_model')) {
    db.exec('ALTER TABLE gate_runs ADD COLUMN author_model TEXT;');
  }
  if (!gateCols.has('verifier_model')) {
    db.exec('ALTER TABLE gate_runs ADD COLUMN verifier_model TEXT;');
  }

  const threadCols = new Set(db.prepare('PRAGMA table_info(chat_threads)').all().map(c => c.name));
  const threadAdditions = [
    ['provider', "TEXT DEFAULT 'claude'"],
    ['model', 'TEXT'],
    ['workspace', 'TEXT'],
    ['role', "TEXT DEFAULT 'author'"],
    ['state', "TEXT DEFAULT 'healthy'"],
    ['manifest_json', 'TEXT'],
    ['last_mode', 'TEXT'],
    ['last_error_class', 'TEXT'],
    ['tokens_est', 'INTEGER DEFAULT 0'],
    ['consecutive_fail', 'INTEGER DEFAULT 0'],
    ['thread_key', 'TEXT'],
    ['scope_key', 'TEXT'],
    ['generation', 'INTEGER NOT NULL DEFAULT 0'],
    ['retired_reason', 'TEXT'],
    ['project_id', 'TEXT'],
    ['lineage_id', 'TEXT'],
    ['parent_thread_id', 'TEXT'],
    ['account_alias', 'TEXT'],
    ['handoff_sha256', 'TEXT'],
    ['rotation_reason', 'TEXT']
  ];
  for (const [col, def] of threadAdditions) {
    if (!threadCols.has(col)) {
      db.exec(`ALTER TABLE chat_threads ADD COLUMN ${col} ${def};`);
    }
  }
  db.exec('UPDATE chat_threads SET thread_key = id WHERE thread_key IS NULL;');
  db.exec(`UPDATE chat_threads SET status = 'RETIRED', retired_reason = COALESCE(retired_reason, 'migration_dedup')
    WHERE status = 'ACTIVE' AND id NOT IN (
      SELECT a.id FROM chat_threads a
      WHERE a.status = 'ACTIVE'
        AND a.rowid = (
          SELECT b.rowid FROM chat_threads b
          WHERE b.thread_key = a.thread_key AND b.status = 'ACTIVE'
          ORDER BY b.updated_at DESC, b.rowid DESC LIMIT 1
        )
    );`);
  db.exec('CREATE INDEX IF NOT EXISTS idx_chat_threads_workspace ON chat_threads(workspace, provider, role);');
  db.exec('CREATE UNIQUE INDEX IF NOT EXISTS ux_chat_threads_active_key ON chat_threads(thread_key) WHERE status = \'ACTIVE\';');
  db.exec('CREATE INDEX IF NOT EXISTS ix_chat_threads_ws_lookup ON chat_threads(provider, workspace, role, status, scope_key, updated_at DESC);');
  db.exec("CREATE UNIQUE INDEX IF NOT EXISTS ux_chat_threads_lineage_head ON chat_threads(project_id, provider, COALESCE(role, 'author')) WHERE status = 'ACTIVE' AND project_id IS NOT NULL AND lineage_id IS NOT NULL;");

  // Order-safe Mimir experience/failure memory migration (ALTER TABLE -> rebuild FTS5 -> indexes)
  const epCols = new Set(db.prepare('PRAGMA table_info(error_episodes)').all().map(c => c.name));
  const epAdditions = [
    ['project_id', 'TEXT'],
    ['git_remote', 'TEXT'],
    ['outcome', "TEXT NOT NULL DEFAULT 'failure'"],
    ['score', 'REAL NOT NULL DEFAULT 0.0'],
    ['action', "TEXT NOT NULL DEFAULT ''"],
    ['fixed_by', 'TEXT'],
    ['signature', 'TEXT'],
    ['source', "TEXT NOT NULL DEFAULT 'runtime'"],
    ['call_key', 'TEXT'],
    ['run_id', 'TEXT'],
    ['superseded_by', 'INTEGER'],
    ['repeat_count', 'INTEGER NOT NULL DEFAULT 1']
  ];
  for (const [col, def] of epAdditions) {
    if (!epCols.has(col)) {
      db.exec(`ALTER TABLE error_episodes ADD COLUMN ${col} ${def};`);
    }
  }
  const ftsCols = new Set(db.prepare('PRAGMA table_info(episodes_fts)').all().map(c => c.name));
  if (!ftsCols.has('action') || !ftsCols.has('fixed_by')) {
    db.exec('BEGIN IMMEDIATE;');
    try {
      db.exec(`
        DROP TRIGGER IF EXISTS episodes_ai;
        DROP TRIGGER IF EXISTS episodes_ad;
        DROP TRIGGER IF EXISTS episodes_au;
        DROP TABLE IF EXISTS episodes_fts;
        CREATE VIRTUAL TABLE episodes_fts USING fts5(
          files_text, error_signature, root_cause, avoid_pattern, action, fixed_by,
          content='error_episodes', content_rowid='id', tokenize='porter unicode61'
        );
        CREATE TRIGGER episodes_ai AFTER INSERT ON error_episodes BEGIN
          INSERT INTO episodes_fts(rowid, files_text, error_signature, root_cause, avoid_pattern, action, fixed_by)
          VALUES (new.id, new.files_text, new.error_signature, new.root_cause, new.avoid_pattern, COALESCE(new.action, ''), COALESCE(new.fixed_by, ''));
        END;
        CREATE TRIGGER episodes_ad AFTER DELETE ON error_episodes BEGIN
          INSERT INTO episodes_fts(episodes_fts, rowid, files_text, error_signature, root_cause, avoid_pattern, action, fixed_by)
          VALUES ('delete', old.id, old.files_text, old.error_signature, old.root_cause, old.avoid_pattern, COALESCE(old.action, ''), COALESCE(old.fixed_by, ''));
        END;
        CREATE TRIGGER episodes_au AFTER UPDATE ON error_episodes BEGIN
          INSERT INTO episodes_fts(episodes_fts, rowid, files_text, error_signature, root_cause, avoid_pattern, action, fixed_by)
          VALUES ('delete', old.id, old.files_text, old.error_signature, old.root_cause, old.avoid_pattern, COALESCE(old.action, ''), COALESCE(old.fixed_by, ''));
          INSERT INTO episodes_fts(rowid, files_text, error_signature, root_cause, avoid_pattern, action, fixed_by)
          VALUES (new.id, new.files_text, new.error_signature, new.root_cause, new.avoid_pattern, COALESCE(new.action, ''), COALESCE(new.fixed_by, ''));
        END;
        INSERT INTO episodes_fts(episodes_fts) VALUES('rebuild');
      `);
      db.exec('COMMIT;');
    } catch (err) {
      try { db.exec('ROLLBACK;'); } catch {}
      throw err;
    }
  }
  db.exec('CREATE INDEX IF NOT EXISTS idx_error_episodes_project ON error_episodes(project_id, outcome, created_at DESC);');
  db.exec('CREATE INDEX IF NOT EXISTS idx_error_episodes_remote ON error_episodes(git_remote, outcome, created_at DESC);');
  db.exec('CREATE INDEX IF NOT EXISTS idx_error_episodes_sig ON error_episodes(project_id, signature);');
  db.exec('CREATE INDEX IF NOT EXISTS idx_error_episodes_run ON error_episodes(project_id, run_id);');
  db.exec('CREATE UNIQUE INDEX IF NOT EXISTS ux_error_episodes_call_key ON error_episodes(call_key) WHERE call_key IS NOT NULL;');

  dbInstance = db;
  dbInstancePath = resolvedTarget;
  return db;
}

/**
 * Get current database instance
 * @returns {DatabaseSync} Active database connection
 */
export function getDatabase() {
  if (!dbInstance) {
    throw new Error('Database not initialized. Call initDatabase() first.');
  }
  return dbInstance;
}

/**
 * Close database connection
 */
export function closeDatabase() {
  if (dbInstance) {
    dbInstance.close();
    dbInstance = null;
    dbInstancePath = null;
  }
}

/**
 * Execute a transaction with automatic rollback on error
 * @param {Function} callback - Transaction logic
 * @returns {*} Result from callback
 */
export function transaction(callback) {
  const db = getDatabase();
  db.exec('BEGIN IMMEDIATE;');
  try {
    const result = callback(db);
    db.exec('COMMIT;');
    return result;
  } catch (error) {
    db.exec('ROLLBACK;');
    throw error;
  }
}

/**
 * Generate a unique ID with timestamp prefix for sortability
 * @param {string} prefix - ID prefix (e.g., 'task', 'consult')
 * @returns {string} Unique ID
 */
export function generateId(prefix = 'id') {
  const timestamp = Date.now().toString(36);
  const random = Math.random().toString(36).substring(2, 10);
  return `${prefix}_${timestamp}_${random}`;
}

/**
 * Clean up expired idempotency keys and leases
 * @returns {Object} Cleanup statistics
 */
export function cleanupExpired() {
  const db = getDatabase();
  const now = Math.floor(Date.now() / 1000);

  return transaction(() => {
    // Clean expired idempotency keys
    const idempotencyStmt = db.prepare('DELETE FROM idempotency_keys WHERE expires_at < ?');
    const idempotencyResult = idempotencyStmt.run(now);

    // Release expired task leases
    const taskLeaseStmt = db.prepare(`
      UPDATE tasks 
      SET status = 'OPEN', claimed_by = NULL, claimed_at = NULL, lease_expires_at = NULL, updated_at = unixepoch()
      WHERE status = 'CLAIMED' AND lease_expires_at < ?
    `);
    const taskLeaseResult = taskLeaseStmt.run(now);

    // Release expired consultation leases
    const consultLeaseStmt = db.prepare(`
      UPDATE consultations 
      SET status = 'READY_FOR_CLAUDE', claimed_by = NULL, claimed_at = NULL, lease_expires_at = NULL, updated_at = unixepoch()
      WHERE status = 'CLAIMED_BY_CLAUDE' AND lease_expires_at < ?
    `);
    const consultLeaseResult = consultLeaseStmt.run(now);

    return {
      expiredKeys: idempotencyResult.changes,
      expiredTaskLeases: taskLeaseResult.changes,
      expiredConsultationLeases: consultLeaseResult.changes
    };
  });
}

export default {
  initDatabase,
  getDatabase,
  closeDatabase,
  transaction,
  generateId,
  cleanupExpired
};
