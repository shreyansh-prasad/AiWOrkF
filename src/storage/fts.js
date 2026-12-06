// FTS5 Full-Text Search Engine for Tasks and Obsidian Notes
import { getDatabase } from './db.js';

/**
 * Search tasks using FTS5 with BM25 ranking
 * @param {string} query - Search query
 * @param {number} limit - Max results (default: 10)
 * @returns {Array} Ranked task results with snippets
 */
export function searchTasks(query, limit = 10) {
  const db = getDatabase();
  
  // FTS5 match query with BM25 ranking
  const stmt = db.prepare(`
    SELECT 
      t.id,
      t.title,
      t.description,
      t.status,
      t.priority,
      snippet(tasks_fts, 0, '<mark>', '</mark>', '...', 32) AS title_snippet,
      snippet(tasks_fts, 1, '<mark>', '</mark>', '...', 64) AS description_snippet,
      bm25(tasks_fts) AS rank
    FROM tasks_fts
    INNER JOIN tasks t ON tasks_fts.rowid = t.rowid
    WHERE tasks_fts MATCH ?
    ORDER BY rank
    LIMIT ?
  `);

  return stmt.all(query, limit);
}

/**
 * Index Obsidian note content into FTS5
 * @param {string} notePath - Relative path to note
 * @param {string} heading - Section heading (or empty for file-level)
 * @param {string} content - Text content to index
 */
export function indexNote(notePath, heading, content) {
  const db = getDatabase();
  
  const stmt = db.prepare(`
    INSERT INTO notes_fts (note_path, heading, content)
    VALUES (?, ?, ?)
  `);

  stmt.run(notePath, heading, content);
}

/**
 * Search Obsidian notes using FTS5 with BM25 ranking
 * @param {string} query - Search query
 * @param {number} limit - Max results (default: 10)
 * @returns {Array} Ranked note results with snippets
 */
export function searchNotes(query, limit = 10) {
  const db = getDatabase();
  
  const stmt = db.prepare(`
    SELECT 
      note_path,
      heading,
      snippet(notes_fts, 0, '<mark>', '</mark>', '...', 128) AS content_snippet,
      bm25(notes_fts) AS rank
    FROM notes_fts
    WHERE notes_fts MATCH ?
    ORDER BY rank
    LIMIT ?
  `);

  return stmt.all(query, limit);
}

/**
 * Rebuild note index (useful for vault-wide reindexing)
 */
export function clearNoteIndex() {
  const db = getDatabase();
  db.exec('DELETE FROM notes_fts;');
}

/**
 * Get index statistics
 * @returns {Object} FTS5 index stats
 */
export function getIndexStats() {
  const db = getDatabase();
  
  const taskCount = db.prepare('SELECT COUNT(*) as count FROM tasks_fts').get();
  const noteCount = db.prepare('SELECT COUNT(*) as count FROM notes_fts').get();

  return {
    indexedTasks: taskCount.count,
    indexedNotes: noteCount.count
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
    for (const f of files) rawParts.push(String(f || ''));
  }
  if (query) rawParts.push(String(query));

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

/**
 * Record a concrete failure episode so future prompts touching similar files or errors can avoid repeating it.
 */
export function recordFailureEpisode({
  workspace = '',
  files = [],
  errorSignature = '',
  rootCause = '',
  avoidPattern = ''
} = {}) {
  const sig = String(errorSignature || '').trim();
  const cause = String(rootCause || '').trim();
  const avoid = String(avoidPattern || '').trim();
  if (!sig && !cause && !avoid) return null;

  let db;
  try {
    db = getDatabase();
  } catch {
    return null;
  }

  const fileList = Array.isArray(files)
    ? files.map(f => String(f || '').trim()).filter(Boolean)
    : [];
  const filesText = fileList.join(' ');
  const existing = db.prepare(`
    SELECT id FROM error_episodes
    WHERE files_text = ? AND error_signature = ?
    ORDER BY id DESC
    LIMIT 1
  `).get(filesText, sig);

  if (existing) {
    db.prepare(`
      UPDATE error_episodes
      SET workspace = ?, files_json = ?, root_cause = ?, avoid_pattern = ?, created_at = unixepoch()
      WHERE id = ?
    `).run(String(workspace || ''), JSON.stringify(fileList), cause, avoid, existing.id);

    return {
      id: existing.id,
      workspace: String(workspace || ''),
      files: fileList,
      errorSignature: sig,
      rootCause: cause,
      avoidPattern: avoid,
      deduplicated: true
    };
  }

  const res = db.prepare(`
    INSERT INTO error_episodes (workspace, files_json, files_text, error_signature, root_cause, avoid_pattern)
    VALUES (?, ?, ?, ?, ?, ?)
  `).run(String(workspace || ''), JSON.stringify(fileList), filesText, sig, cause, avoid);

  return {
    id: Number(res.lastInsertRowid),
    workspace: String(workspace || ''),
    files: fileList,
    errorSignature: sig,
    rootCause: cause,
    avoidPattern: avoid
  };
}

/**
 * Retrieve top-N BM25-ranked failure episodes relevant to a task query and file list.
 */
export function retrieveRelevantEpisodes({ query = '', files = [], limit = 3 } = {}) {
  const ftsQuery = buildSafeFtsQuery(query, files);
  if (!ftsQuery) return [];

  let db;
  try {
    db = getDatabase();
  } catch {
    return [];
  }

  const safeLimit = Math.max(1, Math.min(10, Number(limit) || 3));
  try {
    const rows = db.prepare(`
      SELECT
        e.id,
        e.workspace,
        e.files_json,
        e.error_signature,
        e.root_cause,
        e.avoid_pattern,
        e.created_at,
        bm25(episodes_fts, 2.0, 1.5, 1.0, 1.5) AS rank
      FROM episodes_fts
      INNER JOIN error_episodes e ON episodes_fts.rowid = e.id
      WHERE episodes_fts MATCH ?
      ORDER BY rank ASC, e.id DESC
      LIMIT ?
    `).all(ftsQuery, safeLimit * 4);

    const seenKeys = new Set();
    const unique = [];
    for (const row of rows) {
      const dedupKey = `${String(row.error_signature || '').trim().toLowerCase()}|${String(row.avoid_pattern || '').trim().toLowerCase()}`;
      if (seenKeys.has(dedupKey)) continue;
      seenKeys.add(dedupKey);
      let parsedFiles = [];
      try {
        const arr = JSON.parse(row.files_json || '[]');
        if (Array.isArray(arr)) parsedFiles = arr;
      } catch {}
      unique.push({
        id: row.id,
        workspace: row.workspace,
        files: parsedFiles,
        errorSignature: row.error_signature,
        rootCause: row.root_cause,
        avoidPattern: row.avoid_pattern,
        createdAt: row.created_at,
        rank: row.rank
      });
      if (unique.length >= safeLimit) break;
    }
    return unique;
  } catch {
    return [];
  }
}

export default {
  searchTasks,
  indexNote,
  searchNotes,
  clearNoteIndex,
  getIndexStats,
  recordFailureEpisode,
  retrieveRelevantEpisodes
};
