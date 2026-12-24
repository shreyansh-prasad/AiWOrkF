// FTS5 Full-Text Search & Mimir Experience Memory Engine (Tasks, Obsidian Notes, Failure/Success Episodes)
// Beta-posterior and ranking formulas adapted from AshNicolus/mimir (MIT License, Copyright (c) AshNicolus).
import { getDatabase, transaction } from './db.js';
import { scrub, failureSignature } from './failure-text.js';

const migratedEpisodeDbs = new WeakSet();
const VALID_OUTCOMES = new Set(['success', 'failure', 'partial']);
const VERIFIER_SOURCES = new Set(['verifier', 'runtime']);
const INTERNAL_DISPLAY_KEYS = new Set(['session_id', 'agent', 'distiller', 'call_key']);

function normalizeWsKey(ws) {
  if (!ws) return '';
  return String(ws).trim().replace(/[\\/]+/g, '/').replace(/\/+$/, '').toLowerCase();
}

export function ensureErrorEpisodesSchema(db) {
  if (!db || migratedEpisodeDbs.has(db)) return;
  try {
    const epCols = new Set(db.prepare('PRAGMA table_info(error_episodes)').all().map(c => c.name));
    const additions = [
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
    for (const [col, def] of additions) {
      if (!epCols.has(col)) {
        db.exec(`ALTER TABLE error_episodes ADD COLUMN ${col} ${def}`);
      }
    }
    const ftsCols = new Set(db.prepare('PRAGMA table_info(episodes_fts)').all().map(c => c.name));
    if (!ftsCols.has('action') || !ftsCols.has('fixed_by')) {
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
    }
    db.exec('CREATE INDEX IF NOT EXISTS idx_error_episodes_project ON error_episodes(project_id, outcome, created_at DESC)');
    db.exec('CREATE INDEX IF NOT EXISTS idx_error_episodes_remote ON error_episodes(git_remote, outcome, created_at DESC)');
    db.exec('CREATE INDEX IF NOT EXISTS idx_error_episodes_sig ON error_episodes(project_id, signature)');
    db.exec('CREATE INDEX IF NOT EXISTS idx_error_episodes_run ON error_episodes(project_id, run_id)');
    db.exec('CREATE UNIQUE INDEX IF NOT EXISTS ux_error_episodes_call_key ON error_episodes(call_key) WHERE call_key IS NOT NULL');
    migratedEpisodeDbs.add(db);
  } catch {
    // Allow retry on transient init
  }
}

/**
 * Search tasks using FTS5 with BM25 ranking
 */
export function searchTasks(query, limit = 10) {
  const db = getDatabase();
  return db.prepare(`
    SELECT
      t.id, t.title, t.description, t.status, t.priority,
      snippet(tasks_fts, 0, '<mark>', '</mark>', '...', 32) AS title_snippet,
      snippet(tasks_fts, 1, '<mark>', '</mark>', '...', 64) AS description_snippet,
      bm25(tasks_fts) AS rank
    FROM tasks_fts
    INNER JOIN tasks t ON tasks_fts.rowid = t.rowid
    WHERE tasks_fts MATCH ?
    ORDER BY rank
    LIMIT ?
  `).all(query, limit);
}

export function indexNote(notePath, heading, content) {
  const db = getDatabase();
  db.prepare('INSERT INTO notes_fts (note_path, heading, content) VALUES (?, ?, ?)').run(notePath, heading, content);
}

export function searchNotes(query, limit = 10) {
  const db = getDatabase();
  return db.prepare(`
    SELECT
      note_path, heading,
      snippet(notes_fts, 0, '<mark>', '</mark>', '...', 128) AS content_snippet,
      bm25(notes_fts) AS rank
    FROM notes_fts
    WHERE notes_fts MATCH ?
    ORDER BY rank
    LIMIT ?
  `).all(query, limit);
}

export function clearNoteIndex() {
  getDatabase().exec('DELETE FROM notes_fts;');
}

export function getIndexStats() {
  const db = getDatabase();
  return {
    indexedTasks: db.prepare('SELECT COUNT(*) as count FROM tasks_fts').get().count,
    indexedNotes: db.prepare('SELECT COUNT(*) as count FROM notes_fts').get().count
  };
}

const EPISODE_STOP_TOKENS = new Set([
  'src', 'lib', 'dist', 'test', 'tests', 'spec', 'app', 'core', 'utils',
  'js', 'mjs', 'cjs', 'ts', 'tsx', 'jsx', 'py', 'sql', 'json', 'md', 'txt',
  'fix', 'bug', 'add', 'update', 'check', 'the', 'and', 'for', 'with', 'from',
  'into', 'this', 'that', 'file', 'files', 'error', 'failed', 'issue', 'not',
  'in', 'on', 'to', 'of', 'is', 'as', 'or', 'near'
]);

function buildSafeFtsQuery(query = '', files = []) {
  const rawParts = [];
  if (Array.isArray(files)) {
    for (const f of files) {
      if (f !== null && f !== undefined) rawParts.push(String(f));
    }
  }
  if (query !== null && query !== undefined && String(query).trim()) {
    rawParts.push(String(query));
  }

  const seen = new Set();
  const tokens = [];
  for (const part of rawParts) {
    const matches = part.toLowerCase().match(/[\p{L}\p{N}_]+/gu) || [];
    for (const tok of matches) {
      if (tok.length < 2 || EPISODE_STOP_TOKENS.has(tok) || seen.has(tok)) continue;
      seen.add(tok);
      tokens.push(`"${tok}"`);
      if (tokens.length >= 12) break;
    }
    if (tokens.length >= 12) break;
  }
  return tokens.join(' OR ');
}

function lgamma(z) {
  // Lanczos approximation for log-Gamma(z), accurate to ~1e-13 for z > 0
  const p = [
    676.5203681218851, -1259.1392167224028, 771.32342877765313,
    -176.61502916214059, 12.507343278686905, -0.13857109526572012,
    9.9843695780195716e-6, 1.5056327351493116e-7
  ];
  if (z < 0.5) return Math.log(Math.PI / Math.sin(Math.PI * z)) - lgamma(1 - z);
  let x = 0.99999999999980993;
  const zm = z - 1;
  for (let i = 0; i < p.length; i++) x += p[i] / (zm + i + 1);
  const t = zm + p.length - 0.5;
  return 0.5 * Math.log(2 * Math.PI) + (zm + 0.5) * Math.log(t) - t + Math.log(x);
}

function betaCf(a, b, x) {
  const tiny = 1e-30;
  let c = 1.0;
  let d = 1.0 - (a + b) * x / (a + 1.0);
  d = 1.0 / (Math.abs(d) < tiny ? tiny : d);
  let f = d;
  for (let m = 1; m < 200; m++) {
    const m2 = 2 * m;
    for (const aa of [
      m * (b - m) * x / ((a + m2 - 1.0) * (a + m2)),
      -(a + m) * (a + b + m) * x / ((a + m2) * (a + m2 + 1.0))
    ]) {
      d = 1.0 + aa * d;
      d = 1.0 / (Math.abs(d) < tiny ? tiny : d);
      c = 1.0 + aa / c;
      if (Math.abs(c) < tiny) c = tiny;
      f *= d * c;
    }
    if (Math.abs(d * c - 1.0) < 1e-12) break;
  }
  return f;
}

function incompleteBeta(a, b, x) {
  if (x <= 0) return 0;
  if (x >= 1) return 1;
  const front = Math.exp(lgamma(a + b) - lgamma(a) - lgamma(b) + a * Math.log(x) + b * Math.log1p(-x));
  if (x < (a + 1.0) / (a + b + 2.0)) return front * betaCf(a, b, x) / a;
  return 1.0 - front * betaCf(b, a, 1.0 - x) / b;
}

/**
 * One-sided lower credible bound of Beta(prior + successes, prior + failures) using Jeffreys prior (0.5).
 * Returns 0 when successes <= 0 (zero-win gate).
 */
export function betaLowerBound(successes = 0, failures = 0, prior = 0.5, tail = 0.05) {
  if (successes <= 0) return 0;
  const a = prior + successes;
  const b = prior + Math.max(0, failures);
  let lo = 0;
  let hi = 1;
  for (let i = 0; i < 100; i++) {
    const mid = (lo + hi) / 2;
    if (incompleteBeta(a, b, mid) < tail) lo = mid;
    else hi = mid;
  }
  return (lo + hi) / 2;
}

export function timeDecay(ageDays = 0, halfLifeDays = 30) {
  if (!halfLifeDays || halfLifeDays <= 0) return 1;
  return 2 ** (-Math.max(0, ageDays) / halfLifeDays);
}

function rowToEpisode(row) {
  let parsedFiles = [];
  try {
    const arr = JSON.parse(row.files_json || '[]');
    if (Array.isArray(arr)) parsedFiles = arr;
  } catch {}
  return {
    id: row.id,
    projectId: row.project_id || null,
    gitRemote: row.git_remote || null,
    workspace: row.workspace || '',
    files: parsedFiles,
    outcome: row.outcome || 'failure',
    score: Number(row.score ?? 0),
    action: row.action || '',
    errorSignature: row.error_signature || '',
    rootCause: row.root_cause || '',
    avoidPattern: row.avoid_pattern || '',
    fixedBy: row.fixed_by || null,
    signature: row.signature || null,
    source: row.source || 'runtime',
    callKey: row.call_key || null,
    runId: row.run_id || null,
    supersededBy: row.superseded_by ?? null,
    repeatCount: Number(row.repeat_count || 1),
    createdAt: row.created_at,
    rank: row.rank ?? 0
  };
}

function buildScopeFilter({ projectId = null, gitRemote = null, workspace = null, allowUnscoped = false } = {}) {
  const cleanProj = projectId ? String(projectId).trim() : '';
  const cleanRemote = gitRemote ? String(gitRemote).trim().toLowerCase() : '';
  const cleanWs = workspace ? normalizeWsKey(workspace) : '';

  if (cleanProj) {
    if (cleanRemote) {
      return { sql: '(e.project_id = ? OR (e.project_id IS NULL AND LOWER(e.git_remote) = ?))', params: [cleanProj, cleanRemote] };
    }
    return { sql: 'e.project_id = ?', params: [cleanProj] };
  }
  if (cleanRemote) {
    return { sql: 'LOWER(e.git_remote) = ?', params: [cleanRemote] };
  }
  if (cleanWs) {
    return { sql: "REPLACE(RTRIM(LOWER(e.workspace), '/\\'), '\\', '/') = ?", params: [cleanWs] };
  }
  if (allowUnscoped) {
    return { sql: '1=1', params: [] };
  }
  return null; // Fail closed: never leak across projects when scope is omitted
}

/**
 * Single write chokepoint for Mimir experiences (failures, successes, partials).
 * Scrubs all stored text before WAL/FTS indexing.
 * Upserts via ON CONFLICT(call_key) DO UPDATE (never INSERT OR REPLACE) so FTS5 stays exact.
 */
export function recordExperience({
  projectId = null,
  gitRemote = null,
  workspace = '',
  files = [],
  task = '',
  action = '',
  outcome = 'failure',
  score = null,
  errorSignature = '',
  rootCause = '',
  avoidPattern = '',
  fixedBy = null,
  signature = null,
  source = 'runtime',
  callKey = null,
  runId = null,
  createdAt = null
} = {}) {
  const normOutcome = String(outcome || 'failure').toLowerCase();
  if (!VALID_OUTCOMES.has(normOutcome)) {
    throw new Error(`Invalid experience outcome: ${outcome}`);
  }
  const cleanSig = scrub(errorSignature || task || '').trim().slice(0, 240);
  const cleanCause = scrub(rootCause || '').trim().slice(0, 320);
  const cleanAvoid = scrub(avoidPattern || '').trim().slice(0, 320);
  const cleanAction = scrub(action || '').trim().slice(0, 320);
  const cleanFixedBy = fixedBy ? scrub(fixedBy).trim().slice(0, 320) : null;
  if (!cleanSig && !cleanCause && !cleanAvoid && !cleanAction) return null;

  let db;
  try {
    db = getDatabase();
  } catch {
    return null;
  }
  ensureErrorEpisodesSchema(db);

  const fileList = Array.isArray(files)
    ? files.map(f => String(f || '').trim()).filter(Boolean)
    : [];
  const filesText = fileList.join(' ');
  const effScore = score !== null && score !== undefined
    ? Math.max(0, Math.min(1, Number(score)))
    : (normOutcome === 'success' ? 1.0 : (normOutcome === 'partial' ? 0.5 : 0.0));
  const effSignature = signature
    ? String(signature).trim()
    : (normOutcome === 'failure' && (cleanAction || cleanSig)
      ? failureSignature('Bash', cleanAction, cleanSig).key
      : null);
  const effCallKey = callKey ? String(callKey).trim() : null;
  const ts = createdAt ? Math.floor(Number(createdAt)) : Math.floor(Date.now() / 1000);
  const normWs = workspace ? String(workspace).trim() : '';
  const normRemote = gitRemote ? String(gitRemote).trim().toLowerCase() : null;

  if (effCallKey) {
    db.prepare(`
      INSERT INTO error_episodes (
        workspace, files_json, files_text, error_signature, root_cause, avoid_pattern,
        project_id, git_remote, outcome, score, action, fixed_by, signature,
        source, call_key, run_id, repeat_count, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?)
      ON CONFLICT(call_key) WHERE call_key IS NOT NULL DO UPDATE SET
        workspace = excluded.workspace,
        files_json = excluded.files_json,
        files_text = excluded.files_text,
        error_signature = excluded.error_signature,
        root_cause = excluded.root_cause,
        avoid_pattern = excluded.avoid_pattern,
        project_id = excluded.project_id,
        git_remote = excluded.git_remote,
        outcome = excluded.outcome,
        score = excluded.score,
        action = excluded.action,
        fixed_by = COALESCE(excluded.fixed_by, error_episodes.fixed_by),
        signature = excluded.signature,
        source = excluded.source,
        run_id = COALESCE(excluded.run_id, error_episodes.run_id),
        created_at = excluded.created_at
    `).run(
      normWs, JSON.stringify(fileList), filesText, cleanSig || cleanAction, cleanCause, cleanAvoid,
      projectId || null, normRemote, normOutcome, effScore, cleanAction, cleanFixedBy, effSignature,
      String(source || 'runtime'), effCallKey, runId || null, ts
    );
    const saved = db.prepare('SELECT * FROM error_episodes WHERE call_key = ?').get(effCallKey);
    return rowToEpisode(saved);
  }

  const res = db.prepare(`
    INSERT INTO error_episodes (
      workspace, files_json, files_text, error_signature, root_cause, avoid_pattern,
      project_id, git_remote, outcome, score, action, fixed_by, signature,
      source, call_key, run_id, repeat_count, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, 1, ?)
  `).run(
    normWs, JSON.stringify(fileList), filesText, cleanSig || cleanAction, cleanCause, cleanAvoid,
    projectId || null, normRemote, normOutcome, effScore, cleanAction, cleanFixedBy, effSignature,
    String(source || 'runtime'), runId || null, ts
  );
  const saved = db.prepare('SELECT * FROM error_episodes WHERE id = ?').get(Number(res.lastInsertRowid));
  return rowToEpisode(saved);
}

/**
 * Backwards-compatible failure recorder. Deduplicates identical legacy rows while incrementing repeat_count.
 */
export function recordFailureEpisode({
  workspace = '',
  projectId = null,
  gitRemote = null,
  files = [],
  action = '',
  errorSignature = '',
  rootCause = '',
  avoidPattern = '',
  signature = null,
  source = 'runtime',
  callKey = null,
  runId = null
} = {}) {
  const sig = scrub(errorSignature || '').trim();
  const cause = scrub(rootCause || '').trim();
  const avoid = scrub(avoidPattern || '').trim();
  if (!sig && !cause && !avoid) return null;

  if (callKey) {
    return recordExperience({
      workspace, projectId, gitRemote, files, action,
      outcome: 'failure', score: 0, errorSignature: sig,
      rootCause: cause, avoidPattern: avoid, signature, source, callKey, runId
    });
  }

  let db;
  try {
    db = getDatabase();
  } catch {
    return null;
  }
  ensureErrorEpisodesSchema(db);

  const fileList = Array.isArray(files) ? files.map(f => String(f || '').trim()).filter(Boolean) : [];
  const filesText = fileList.join(' ');
  const normWs = normalizeWsKey(workspace);
  const existing = projectId
    ? db.prepare(`
        SELECT id FROM error_episodes
        WHERE files_text = ? AND error_signature = ? AND outcome = 'failure'
          AND project_id = ?
        ORDER BY id DESC LIMIT 1
      `).get(filesText, sig, projectId)
    : db.prepare(`
        SELECT id FROM error_episodes
        WHERE files_text = ? AND error_signature = ? AND outcome = 'failure'
          AND project_id IS NULL
          AND REPLACE(RTRIM(LOWER(workspace), '/\\'), '\\', '/') = ?
        ORDER BY id DESC LIMIT 1
      `).get(filesText, sig, normWs);

  if (existing) {
    db.prepare(`
      UPDATE error_episodes
      SET workspace = ?, files_json = ?, root_cause = ?, avoid_pattern = ?,
          git_remote = COALESCE(?, git_remote),
          action = CASE WHEN ? <> '' THEN ? ELSE action END,
          signature = COALESCE(?, signature),
          run_id = COALESCE(?, run_id),
          repeat_count = repeat_count + 1,
          created_at = unixepoch()
      WHERE id = ?
    `).run(
      String(workspace || ''), JSON.stringify(fileList), cause, avoid,
      gitRemote ? String(gitRemote).toLowerCase() : null,
      scrub(action || ''), scrub(action || ''),
      signature || null, runId || null, existing.id
    );
    const updated = db.prepare('SELECT * FROM error_episodes WHERE id = ?').get(existing.id);
    return { ...rowToEpisode(updated), deduplicated: true };
  }

  return recordExperience({
    workspace, projectId, gitRemote, files, action,
    outcome: 'failure', score: 0, errorSignature: sig,
    rootCause: cause, avoidPattern: avoid, signature, source, runId
  });
}

/**
 * Exact (project_id, signature) lookup — run before fuzzy BM25 search.
 */
export function lookupBySignature({ projectId = null, gitRemote = null, workspace = null, signature = '', limit = 3, includeSuperseded = false } = {}) {
  const cleanSig = String(signature || '').trim();
  if (!cleanSig) return [];
  const scope = buildScopeFilter({ projectId, gitRemote, workspace });
  if (!scope) return [];

  let db;
  try { db = getDatabase(); } catch { return []; }
  ensureErrorEpisodesSchema(db);

  const clauses = [scope.sql, 'e.signature = ?'];
  const params = [...scope.params, cleanSig];
  if (!includeSuperseded) clauses.push('e.superseded_by IS NULL');
  params.push(Math.max(1, Math.min(10, Number(limit) || 3)));

  return db.prepare(`
    SELECT e.* FROM error_episodes e
    WHERE ${clauses.join(' AND ')}
    ORDER BY (e.fixed_by IS NOT NULL) DESC, e.created_at DESC, e.id DESC
    LIMIT ?
  `).all(...params).map(rowToEpisode);
}

/**
 * Retrieve project-scoped BM25-ranked episodes. Fails closed (returns []) if no projectId/gitRemote/workspace given.
 */
export function retrieveRelevantEpisodes({
  query = '',
  files = [],
  projectId = null,
  gitRemote = null,
  workspace = null,
  outcome = null,
  limit = 3,
  halfLifeDays = null,
  includeSuperseded = false,
  allowUnscoped = false
} = {}) {
  const scope = buildScopeFilter({ projectId, gitRemote, workspace, allowUnscoped });
  if (!scope) return [];

  const ftsQuery = buildSafeFtsQuery(query, files);
  if (!ftsQuery) return [];

  let db;
  try { db = getDatabase(); } catch { return []; }
  ensureErrorEpisodesSchema(db);

  const safeLimit = Math.max(1, Math.min(10, Number(limit) || 3));
  const clauses = ['episodes_fts MATCH ?', scope.sql];
  const params = [ftsQuery, ...scope.params];
  if (!includeSuperseded) clauses.push('e.superseded_by IS NULL');
  if (outcome && VALID_OUTCOMES.has(String(outcome).toLowerCase())) {
    clauses.push('e.outcome = ?');
    params.push(String(outcome).toLowerCase());
  }
  params.push(safeLimit * 6);

  try {
    const rows = db.prepare(`
      SELECT e.*, bm25(episodes_fts, 2.0, 1.5, 1.0, 1.5, 1.2, 1.2) AS rank
      FROM episodes_fts
      INNER JOIN error_episodes e ON episodes_fts.rowid = e.id
      WHERE ${clauses.join(' AND ')}
      ORDER BY rank ASC, e.id DESC
      LIMIT ?
    `).all(...params);

    const nowSec = Math.floor(Date.now() / 1000);
    const ranked = rows.map(row => {
      const bm25Pos = Math.max(0, -Number(row.rank || 0));
      const baseScore = bm25Pos / (1 + bm25Pos);
      const ageDays = (nowSec - Number(row.created_at || nowSec)) / 86400;
      const effScore = (halfLifeDays && halfLifeDays > 0) ? baseScore * timeDecay(ageDays, halfLifeDays) : baseScore;
      return { ep: rowToEpisode(row), effScore };
    });
    if (halfLifeDays && halfLifeDays > 0) {
      ranked.sort((a, b) => b.effScore - a.effScore);
    }

    const seenKeys = new Set();
    const unique = [];
    for (const { ep } of ranked) {
      const dedupKey = `${ep.errorSignature.trim().toLowerCase()}|${ep.avoidPattern.trim().toLowerCase()}|${ep.action.trim().toLowerCase()}`;
      if (seenKeys.has(dedupKey)) continue;
      seenKeys.add(dedupKey);
      unique.push(ep);
      if (unique.length >= safeLimit) break;
    }
    return unique;
  } catch {
    return [];
  }
}

/**
 * Links fixed_by onto the latest unfixed failure within the same (project_id, run_id) ONLY when code actually changed.
 */
export function linkFixedByForRun({ projectId = null, runId = null, fixedBy = '', codeChanged = false } = {}) {
  if (!projectId || !runId || !codeChanged) return 0;
  const cleanFix = scrub(fixedBy || '').trim().slice(0, 320);
  if (!cleanFix) return 0;

  let db;
  try { db = getDatabase(); } catch { return 0; }
  ensureErrorEpisodesSchema(db);

  const target = db.prepare(`
    SELECT id FROM error_episodes
    WHERE project_id = ? AND run_id = ? AND outcome = 'failure' AND fixed_by IS NULL
    ORDER BY id DESC LIMIT 1
  `).get(projectId, runId);
  if (!target) return 0;
  const res = db.prepare('UPDATE error_episodes SET fixed_by = ? WHERE id = ?').run(cleanFix, target.id);
  return Number(res.changes || 0);
}

/**
 * Marks oldId as superseded by newId with strict self- and cycle-protection.
 */
export function supersedeEpisode(oldId, newId) {
  const fromId = Number(oldId);
  const toId = Number(newId);
  if (!Number.isInteger(fromId) || !Number.isInteger(toId)) {
    throw new Error('Supersede IDs must be valid integers');
  }
  if (fromId === toId) {
    throw new Error('An episode cannot supersede itself');
  }
  const db = getDatabase();
  ensureErrorEpisodesSchema(db);

  return transaction(() => {
    const oldRow = db.prepare('SELECT id FROM error_episodes WHERE id = ?').get(fromId);
    const newRow = db.prepare('SELECT id, superseded_by FROM error_episodes WHERE id = ?').get(toId);
    if (!oldRow || !newRow) return false;

    // Walk forward from newId to prevent cycles (newId -> ... -> oldId)
    let cursor = newRow.superseded_by;
    const visited = new Set([toId]);
    while (cursor !== null && cursor !== undefined) {
      if (Number(cursor) === fromId || visited.has(Number(cursor))) {
        throw new Error(`Supersede cycle detected between ${fromId} and ${toId}`);
      }
      visited.add(Number(cursor));
      const next = db.prepare('SELECT superseded_by FROM error_episodes WHERE id = ?').get(Number(cursor));
      cursor = next ? next.superseded_by : null;
    }

    const res = db.prepare('UPDATE error_episodes SET superseded_by = ? WHERE id = ?').run(toId, fromId);
    return Number(res.changes || 0) > 0;
  });
}

/**
 * Recommends the best verifier-backed action for a task inside one project.
 * Enforces zero-win gate, Jeffreys Beta lower bound, optional half-life decay (raw counts preserved),
 * and strictly ignores backfill/MCP self-reported rows (0 Beta weight).
 */
export function recommendAction({
  projectId = null,
  gitRemote = null,
  workspace = null,
  task = '',
  halfLifeDays = 30,
  includeSuperseded = false
} = {}) {
  const scope = buildScopeFilter({ projectId, gitRemote, workspace });
  if (!scope) return null;
  const ftsQuery = buildSafeFtsQuery(task, []);
  if (!ftsQuery) return null;

  let db;
  try { db = getDatabase(); } catch { return null; }
  ensureErrorEpisodesSchema(db);

  const clauses = [
    'episodes_fts MATCH ?',
    scope.sql,
    "e.source IN ('verifier', 'runtime')",
    "TRIM(COALESCE(e.action, '')) <> ''"
  ];
  const params = [ftsQuery, ...scope.params];
  if (!includeSuperseded) clauses.push('e.superseded_by IS NULL');

  let rows = [];
  try {
    rows = db.prepare(`
      SELECT e.*, bm25(episodes_fts, 2.0, 1.5, 1.0, 1.5, 1.2, 1.2) AS rank
      FROM episodes_fts
      INNER JOIN error_episodes e ON episodes_fts.rowid = e.id
      WHERE ${clauses.join(' AND ')}
      LIMIT 200
    `).all(...params);
  } catch {
    return null;
  }
  if (rows.length === 0) return null;

  const nowSec = Math.floor(Date.now() / 1000);
  const groups = new Map();
  for (const r of rows) {
    const rawAction = String(r.action || '').trim();
    const normKey = rawAction.toLowerCase().replace(/\s+/g, ' ');
    if (!normKey) continue;
    const g = groups.get(normKey) || {
      action: rawAction,
      success: 0,
      failure: 0,
      partial: 0,
      weightedTotal: 0,
      total: 0,
      ids: []
    };
    const weightCount = Math.max(1, Number(r.repeat_count || 1));
    if (r.outcome === 'success') g.success += weightCount;
    else if (r.outcome === 'partial') g.partial += weightCount;
    else g.failure += weightCount;
    g.total += weightCount;

    const ageDays = (nowSec - Number(r.created_at || nowSec)) / 86400;
    const decay = (halfLifeDays && halfLifeDays > 0) ? timeDecay(ageDays, halfLifeDays) : 1;
    // Do not squash single-row BM25 to near zero; apply mild floor so recency dominates cleanly
    const bm25Pos = Math.max(0.05, -Number(r.rank || 0));
    const relevance = bm25Pos / (1 + bm25Pos);
    g.weightedTotal += relevance * decay * weightCount;
    g.ids.push(r.id);
    groups.set(normKey, g);
  }

  let best = null;
  let bestConfidence = 0;
  let bestRank = -1;
  for (const g of groups.values()) {
    const effSucc = g.success + 0.5 * g.partial;
    const effFail = g.failure + 0.5 * g.partial;
    if (effSucc <= 0) continue; // zero-win gate
    const confidence = betaLowerBound(effSucc, effFail);
    const rankScore = confidence * (g.weightedTotal / Math.max(1, g.total));
    if (rankScore > bestRank) {
      bestRank = rankScore;
      bestConfidence = confidence;
      best = g;
    }
  }
  if (!best) return null;
  return {
    recommendedAction: scrub(best.action),
    confidence: Math.round(bestConfidence * 10000) / 10000,
    successCount: best.success,
    failureCount: best.failure,
    partialCount: best.partial,
    basedOn: best.total,
    supportingIds: best.ids.slice(0, 20)
  };
}

/**
 * Formats experiences into terse 1-line MCP output (<=200 chars/field, scrubbed, hides empty fields).
 */
export function formatAttemptsForMcp(episodes = []) {
  if (!Array.isArray(episodes) || episodes.length === 0) {
    return 'No matching past attempts.';
  }
  const fit = (s, max = 200) => {
    const clean = scrub(String(s || '')).replace(/\s+/g, ' ').trim();
    return clean.length <= max ? clean : `${clean.slice(0, max - 3)}...`;
  };
  return episodes.map(ep => {
    const dateStr = ep.createdAt
      ? new Date(Number(ep.createdAt) * 1000).toISOString().slice(0, 10)
      : '';
    const tag = ep.source && !VERIFIER_SOURCES.has(ep.source) ? ` [${ep.source}/unverified]` : '';
    const head = `${ep.outcome || 'failure'}${dateStr ? ` ${dateStr}` : ''}${tag}: ${fit(ep.action || ep.avoidPattern || ep.errorSignature, 160)}`;
    const parts = [head];
    if (ep.errorSignature && ep.errorSignature !== ep.action) parts.push(`err: ${fit(ep.errorSignature, 140)}`);
    if (ep.fixedBy) parts.push(`fixed by: ${fit(ep.fixedBy, 140)}`);
    else if (ep.avoidPattern && !head.includes(ep.avoidPattern.slice(0, 30))) parts.push(`avoid: ${fit(ep.avoidPattern, 120)}`);
    if (ep.repeatCount > 1) parts.push(`x${ep.repeatCount}`);
    return parts.join(' | ').replace(new RegExp(`\\b(${[...INTERNAL_DISPLAY_KEYS].join('|')})=[^|\\s]+`, 'gi'), '').trim();
  }).join('\n');
}

export default {
  ensureErrorEpisodesSchema,
  searchTasks,
  indexNote,
  searchNotes,
  clearNoteIndex,
  getIndexStats,
  betaLowerBound,
  timeDecay,
  recordExperience,
  recordFailureEpisode,
  lookupBySignature,
  retrieveRelevantEpisodes,
  linkFixedByForRun,
  supersedeEpisode,
  recommendAction,
  formatAttemptsForMcp
};
