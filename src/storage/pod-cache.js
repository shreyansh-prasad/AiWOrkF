import crypto from 'node:crypto';
import { getDatabase, transaction } from './db.js';

// Volatile context keys that change per-request and must NOT affect the cache key
export const VOLATILE_CONTEXT_KEYS = new Set([
  'threadId', 'chatUrl', 'forceNewChat', 'continueChat', 'ephemeral',
  'rawPrompt', 'turnIndex', 'idempotencyKey', 'requestId', 'timestamp',
  'startTime', 'hop', 'autoResolved', 'coalesce'
]);

/**
 * Computes deterministic SHA-256 cache key for task pod, stripping volatile
 * per-request continuity flags so cache hits succeed across chat turns.
 * @param {string} question - Prompt / question text
 * @param {Object|string} context - Context object or string
 * @returns {string} 64-character hex hash
 */
export function computePodCacheKey(question, context = {}) {
  const normQuestion = (question || '').trim();
  let snap = context;
  if (typeof snap === 'string') {
    try { snap = JSON.parse(snap); } catch { snap = String(context || '').trim(); }
  }

  let normContext = '';
  if (typeof snap === 'object' && snap !== null) {
    const keys = Object.keys(snap).filter(k => !VOLATILE_CONTEXT_KEYS.has(k)).sort();
    const sortedObj = {};
    for (const k of keys) sortedObj[k] = snap[k];
    normContext = JSON.stringify(sortedObj);
  } else {
    normContext = String(snap || '').trim();
  }

  return crypto
    .createHash('sha256')
    .update(`${normQuestion}::${normContext}`)
    .digest('hex');
}

/**
 * Alias for computePodCacheKey for semantic clarity.
 */
export function computeStableCacheKey(question, contextSnapshot = {}) {
  return computePodCacheKey(question, contextSnapshot);
}

/**
 * Retrieves valid cached pod result
 * @param {string} cacheKey - SHA-256 hash
 * @returns {Object|null} Cached result or null
 */
export function getPodCache(cacheKey) {
  const db = getDatabase();
  const now = Math.floor(Date.now() / 1000);

  const row = db.prepare(`
    SELECT cache_key, response_text, metadata, hit_count, created_at, expires_at
    FROM pod_cache
    WHERE cache_key = ? AND expires_at > ?
  `).get(cacheKey, now);

  if (!row) return null;

  // Increment hit count asynchronously
  try {
    db.prepare('UPDATE pod_cache SET hit_count = hit_count + 1 WHERE cache_key = ?').run(cacheKey);
  } catch {}

  let parsedMeta = null;
  if (row.metadata) {
    try {
      parsedMeta = JSON.parse(row.metadata);
    } catch {}
  }

  return {
    cacheKey: row.cache_key,
    responseText: row.response_text,
    metadata: parsedMeta,
    hitCount: row.hit_count + 1,
    createdAt: row.created_at,
    expiresAt: row.expires_at
  };
}

/**
 * Caches pod response
 * @param {string} cacheKey - SHA-256 hash
 * @param {string} responseText - Model response text
 * @param {Object} metadata - Metadata
 * @param {number} ttlSeconds - Time-to-live in seconds (default 7 days)
 * @returns {boolean} Success
 */
export function setPodCache(cacheKey, responseText, metadata = {}, ttlSeconds = 604800) {
  const db = getDatabase();
  const now = Math.floor(Date.now() / 1000);
  const expiresAt = now + ttlSeconds;
  const metaStr = JSON.stringify(metadata || {});

  return transaction(() => {
    db.prepare(`
      INSERT INTO pod_cache (cache_key, response_text, metadata, hit_count, created_at, expires_at)
      VALUES (?, ?, ?, 0, ?, ?)
      ON CONFLICT(cache_key) DO UPDATE SET
        response_text = excluded.response_text,
        metadata = excluded.metadata,
        expires_at = excluded.expires_at
    `).run(cacheKey, responseText, metaStr, now, expiresAt);
    return true;
  });
}

/**
 * Purges expired cache entries
 * @returns {number} Deleted count
 */
export function cleanupPodCache() {
  const db = getDatabase();
  const now = Math.floor(Date.now() / 1000);
  const res = db.prepare('DELETE FROM pod_cache WHERE expires_at <= ?').run(now);
  return res.changes;
}
