// State Machines for Tasks and Consultations with Atomic Lease Management
import { getDatabase, transaction, generateId, cleanupExpired } from '../storage/db.js';
import { computePodCacheKey, computeStableCacheKey, getPodCache, setPodCache } from '../storage/pod-cache.js';
import { parseModelResult } from './edit-validator.js';
import { classifyProviderErrorText } from './circuit-breaker.js';

const DEFAULT_LEASE_DURATION_SECONDS = 3600; // 1 hour

const brainEventListeners = new Map();
export function onBrainEvent(eventName, callback) {
  if (!brainEventListeners.has(eventName)) {
    brainEventListeners.set(eventName, new Set());
  }
  brainEventListeners.get(eventName).add(callback);
  return () => {
    const set = brainEventListeners.get(eventName);
    if (set) {
      set.delete(callback);
      if (set.size === 0) brainEventListeners.delete(eventName);
    }
  };
}

export function emitBrainEvent(eventName, payload) {
  const listeners = brainEventListeners.get(eventName);
  if (!listeners) return;
  for (const cb of [...listeners]) {
    try { cb(payload); } catch {}
  }
}

/**
 * Reconciles expired task/consultation leases and keys immediately on daemon boot.
 */
export function reconcileBootState() {
  const cleaned = cleanupExpired();
  emitBrainEvent('boot_reconciled', cleaned);
  return cleaned;
}

const consultationListeners = new Set();
export function onConsultationCreated(callback) {
  consultationListeners.add(callback);
  return () => consultationListeners.delete(callback);
}

const consultationCompletedListeners = new Map(); // consultationId → Set<callback>
export function onConsultationCompleted(consultationId, callback) {
  if (!consultationCompletedListeners.has(consultationId)) {
    consultationCompletedListeners.set(consultationId, new Set());
  }
  consultationCompletedListeners.get(consultationId).add(callback);
  return () => {
    const set = consultationCompletedListeners.get(consultationId);
    if (set) {
      set.delete(callback);
      if (set.size === 0) consultationCompletedListeners.delete(consultationId);
    }
  };
}

/**
 * Create a new task
 * @param {Object} params - Task parameters
 * @returns {Object} Created task
 */
export function createTask(params) {
  const { projectId, title, description, priority = 50, idempotencyKey } = params;
  const db = getDatabase();

  return transaction(() => {
    // Check idempotency
    if (idempotencyKey) {
      const existing = db.prepare('SELECT result_id FROM idempotency_keys WHERE key = ?').get(idempotencyKey);
      if (existing) {
        return db.prepare('SELECT * FROM tasks WHERE id = ?').get(existing.result_id);
      }
    }

    const taskId = generateId('task');
    const now = Math.floor(Date.now() / 1000);

    db.prepare(`
      INSERT INTO tasks (id, project_id, title, description, priority, status, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, 'OPEN', ?, ?)
    `).run(taskId, projectId, title, description, priority, now, now);

    // Store idempotency key if provided
    if (idempotencyKey) {
      db.prepare(`
        INSERT INTO idempotency_keys (key, operation_type, result_id, expires_at)
        VALUES (?, 'create_task', ?, ?)
      `).run(idempotencyKey, taskId, now + 86400); // 24h expiry
    }

    return db.prepare('SELECT * FROM tasks WHERE id = ?').get(taskId);
  });
}

/**
 * Claim a task with atomic lease acquisition
 * @param {string} taskId - Task ID to claim
 * @param {string} agentName - Agent identifier
 * @param {number} leaseDuration - Lease duration in seconds
 * @returns {Object|null} Claimed task or null if unavailable
 */
export function claimTask(taskId, agentName, leaseDuration = DEFAULT_LEASE_DURATION_SECONDS) {
  const db = getDatabase();
  const now = Math.floor(Date.now() / 1000);
  const leaseExpiry = now + leaseDuration;

  return transaction(() => {
    // Check if task is claimable
    const task = db.prepare(`
      SELECT * FROM tasks 
      WHERE id = ? AND status = 'OPEN'
    `).get(taskId);

    if (!task) return null;

    // Atomic claim
    db.prepare(`
      UPDATE tasks 
      SET status = 'CLAIMED', claimed_by = ?, claimed_at = ?, lease_expires_at = ?, updated_at = ?
      WHERE id = ? AND status = 'OPEN'
    `).run(agentName, now, leaseExpiry, now, taskId);

    // Record attempt
    const attemptId = generateId('attempt');
    db.prepare(`
      INSERT INTO task_attempts (id, task_id, agent_name, started_at)
      VALUES (?, ?, ?, ?)
    `).run(attemptId, taskId, agentName, now);

    return db.prepare('SELECT * FROM tasks WHERE id = ?').get(taskId);
  });
}

/**
 * Mark task as completed
 * @param {string} taskId - Task ID
 * @param {string} agentName - Agent that completed the task
 * @returns {Object} Updated task
 */
export function completeTask(taskId, agentName) {
  const db = getDatabase();
  const now = Math.floor(Date.now() / 1000);

  return transaction(() => {
    db.prepare(`
      UPDATE tasks 
      SET status = 'COMPLETED', completed_at = ?, updated_at = ?
      WHERE id = ?
    `).run(now, now, taskId);

    // Update attempt
    db.prepare(`
      UPDATE task_attempts 
      SET completed_at = ?, outcome = 'SUCCESS'
      WHERE task_id = ? AND agent_name = ? AND outcome IS NULL
    `).run(now, taskId, agentName);

    return db.prepare('SELECT * FROM tasks WHERE id = ?').get(taskId);
  });
}

/**
 * Create a Claude consultation request
 * @param {Object} params - Consultation parameters
 * @returns {Object} Created consultation
 */
export function createConsultation(params) {
  const { taskId, title, question, contextSnapshot, idempotencyKey, skipCache = false } = params;
  const db = getDatabase();

  return transaction(() => {
    // Check idempotency
    if (idempotencyKey) {
      const existing = db.prepare('SELECT result_id FROM idempotency_keys WHERE key = ?').get(idempotencyKey);
      if (existing) {
        return db.prepare('SELECT * FROM consultations WHERE id = ?').get(existing.result_id);
      }
    }

    const consultId = generateId('consult');
    const now = Math.floor(Date.now() / 1000);
    let parsedProvider = 'claude';
    try {
      const snap = typeof contextSnapshot === 'string' ? JSON.parse(contextSnapshot) : contextSnapshot;
      if (snap && String(snap.provider || '').toLowerCase() === 'gemini') parsedProvider = 'gemini';
    } catch {}

    // Check Pod Cache for instant zero-token replay (use stable key — excludes volatile flags)
    if (!skipCache) {
      try {
        const cacheKey = computeStableCacheKey(question, contextSnapshot);
        const cached = getPodCache(cacheKey);
        if (cached && cached.responseText && classifyProviderErrorText(cached.responseText).isError) {
          db.prepare('DELETE FROM pod_cache WHERE cache_key = ?').run(cacheKey);
        } else if (cached && cached.responseText) {
          const cachedMeta = JSON.stringify({
            ...(cached.metadata || {}),
            fromPodCache: true,
            hitCount: cached.hitCount
          });

          db.prepare(`
            INSERT INTO consultations (id, task_id, title, question, context_snapshot, provider, status, response_text, response_metadata, answered_at, created_at, updated_at)
            VALUES (?, ?, ?, ?, ?, ?, 'READY_FOR_ANTIGRAVITY', ?, ?, ?, ?, ?)
          `).run(consultId, taskId || null, title, question, contextSnapshot || null, parsedProvider, cached.responseText, cachedMeta, now, now, now);

          if (idempotencyKey) {
            db.prepare(`
              INSERT INTO idempotency_keys (key, operation_type, result_id, expires_at)
              VALUES (?, 'create_consultation', ?, ?)
            `).run(idempotencyKey, consultId, now + 86400);
          }

          return db.prepare('SELECT * FROM consultations WHERE id = ?').get(consultId);
        }
      } catch {}
    }

    db.prepare(`
      INSERT INTO consultations (id, task_id, title, question, context_snapshot, provider, status, lease_token, attempt_count, not_before, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, 'READY_FOR_CLAUDE', 0, 0, 0, ?, ?)
    `).run(consultId, taskId || null, title, question, contextSnapshot || null, parsedProvider, now, now);

    // Store idempotency key
    if (idempotencyKey) {
      db.prepare(`
        INSERT INTO idempotency_keys (key, operation_type, result_id, expires_at)
        VALUES (?, 'create_consultation', ?, ?)
      `).run(idempotencyKey, consultId, now + 86400);
    }

    const created = db.prepare('SELECT * FROM consultations WHERE id = ?').get(consultId);
    for (const listener of consultationListeners) {
      try { listener(created); } catch {}
    }
    return created;
  });
}

/**
 * Claim a consultation with monotonic lease_token fencing
 */
export function claimConsultation(consultationId, agentName, leaseDuration = DEFAULT_LEASE_DURATION_SECONDS, force = false) {
  const db = getDatabase();
  const now = Math.floor(Date.now() / 1000);
  const leaseExpiry = now + leaseDuration;

  return transaction(() => {
    const consultation = db.prepare(`
      SELECT * FROM consultations 
      WHERE id = ? AND (
        status = 'READY_FOR_CLAUDE' OR 
        (status = 'CLAIMED_BY_CLAUDE' AND (lease_expires_at <= ? OR ? = 1))
      )
    `).get(consultationId, now, force ? 1 : 0);

    if (!consultation) return null;

    db.prepare(`
      UPDATE consultations 
      SET status = 'CLAIMED_BY_CLAUDE',
          claimed_by = ?,
          claimed_at = ?,
          lease_expires_at = ?,
          lease_token = COALESCE(lease_token, 0) + 1,
          attempt_count = COALESCE(attempt_count, 0) + 1,
          not_before = 0,
          updated_at = ?
      WHERE id = ?
    `).run(agentName, now, leaseExpiry, now, consultationId);

    return db.prepare('SELECT * FROM consultations WHERE id = ?').get(consultationId);
  });
}

/**
 * Release a consultation back to READY_FOR_CLAUDE with optional cooldown backoff & maxAttempts cutoff
 */
export function releaseConsultation(consultationId, reason = 'failover', options = {}) {
  const db = getDatabase();
  const now = Math.floor(Date.now() / 1000);
  const cooldownSeconds = Math.max(0, Number(options.cooldownSeconds || 0));
  const maxAttempts = options.maxAttempts ? Number(options.maxAttempts) : null;

  return transaction(() => {
    const existing = db.prepare('SELECT * FROM consultations WHERE id = ?').get(consultationId);
    if (!existing) return null;

    if (maxAttempts && (existing.attempt_count || 0) >= maxAttempts) {
      db.prepare(`
        UPDATE consultations
        SET status = 'REJECTED', response_metadata = ?, updated_at = ?
        WHERE id = ?
      `).run(JSON.stringify({ error: `max_attempts_exceeded: ${reason}`, failedAt: now, attemptCount: existing.attempt_count }), now, consultationId);
      return db.prepare('SELECT * FROM consultations WHERE id = ?').get(consultationId);
    }

    const notBefore = cooldownSeconds > 0 ? now + cooldownSeconds : 0;
    db.prepare(`
      UPDATE consultations 
      SET status = 'READY_FOR_CLAUDE', claimed_by = NULL, lease_expires_at = NULL, not_before = ?, updated_at = ?
      WHERE id = ? AND (status = 'CLAIMED_BY_CLAUDE' OR status = 'READY_FOR_CLAUDE')
    `).run(notBefore, now, consultationId);

    return db.prepare('SELECT * FROM consultations WHERE id = ?').get(consultationId);
  });
}

/**
 * Mark a consultation as failed/rejected (prevents infinite retry loops)
 */
export function failConsultation(consultationId, reason = 'execution_failed', metadataExtra = {}) {
  const db = getDatabase();
  const now = Math.floor(Date.now() / 1000);

  const updated = transaction(() => {
    const payload = { error: reason, failedAt: now, ...(metadataExtra && typeof metadataExtra === 'object' ? metadataExtra : {}) };
    db.prepare(`
      UPDATE consultations 
      SET status = 'REJECTED', response_metadata = ?, updated_at = ?
      WHERE id = ?
    `).run(JSON.stringify(payload), now, consultationId);

    return db.prepare('SELECT * FROM consultations WHERE id = ?').get(consultationId);
  });

  if (updated) {
    try {
      const listeners = consultationCompletedListeners.get(consultationId);
      if (listeners && listeners.size > 0) {
        for (const cb of listeners) { try { cb(updated); } catch {} }
        consultationCompletedListeners.delete(consultationId);
      }
    } catch {}
  }

  return updated;
}

/**
 * Submit consultation response (fenced by leaseToken when supplied)
 */
export function submitConsultationResponse(consultationId, responseText, metadata = {}, options = {}) {
  const db = getDatabase();
  const now = Math.floor(Date.now() / 1000);
  const expectedToken = options.leaseToken !== undefined && options.leaseToken !== null
    ? Number(options.leaseToken)
    : (metadata?.leaseToken !== undefined && metadata?.leaseToken !== null ? Number(metadata.leaseToken) : null);

  const updated = transaction(() => {
    if (expectedToken !== null && !Number.isNaN(expectedToken)) {
      const info = db.prepare(`
        UPDATE consultations 
        SET response_text = ?, response_metadata = ?, status = 'READY_FOR_ANTIGRAVITY', answered_at = ?, updated_at = ?
        WHERE id = ? AND lease_token = ? AND status = 'CLAIMED_BY_CLAUDE'
      `).run(responseText, JSON.stringify(metadata), now, now, consultationId, expectedToken);
      if (info.changes === 0) return null;
    } else {
      db.prepare(`
        UPDATE consultations 
        SET response_text = ?, response_metadata = ?, status = 'READY_FOR_ANTIGRAVITY', answered_at = ?, updated_at = ?
        WHERE id = ? AND status != 'REJECTED'
      `).run(responseText, JSON.stringify(metadata), now, now, consultationId);
    }

    return db.prepare('SELECT * FROM consultations WHERE id = ?').get(consultationId);
  });

  if (!updated) return null;

  // Allow caller (/api/respond) to persist thread_turn / circuit state BEFORE waking waiters
  if (typeof options.onBeforeNotify === 'function') {
    try { options.onBeforeNotify(updated); } catch {}
  }

  // Notify in-process waiters (EventEmitter pattern — avoids SQLite poll in awaitConsultationTurn)
  try {
    const listeners = consultationCompletedListeners.get(consultationId);
    if (listeners && listeners.size > 0) {
      for (const cb of listeners) { try { cb(updated); } catch {} }
      consultationCompletedListeners.delete(consultationId);
    }
  } catch {}

  // Populate Pod Cache outside transaction for verified non-error DONE answers only
  try {
    const parsedStatus = parseModelResult(responseText)?.status;
    const isErrBanner = classifyProviderErrorText(responseText, { expectedSentinel: metadata?.expectedSentinel || '' }).isError;
    const shouldSkipCache = Boolean(metadata?.needsClarification || metadata?.skipCache || isErrBanner) || (parsedStatus && parsedStatus !== 'DONE');
    if (!shouldSkipCache && updated.question) {
      const cacheKey = computeStableCacheKey(updated.question, updated.context_snapshot);
      setPodCache(cacheKey, responseText, metadata);
    }
  } catch {}

  return updated;
}

/**
 * List pending consultations (respecting not_before cooldowns and optional provider filter)
 */
export function listPendingConsultations(limit = 10, provider = null, nowSec = Math.floor(Date.now() / 1000)) {
  const db = getDatabase();

  // Auto-recover stale/expired claims back to pending without blocking cooldown
  db.prepare(`
    UPDATE consultations 
    SET status = 'READY_FOR_CLAUDE', claimed_by = NULL, lease_expires_at = NULL, not_before = 0, updated_at = ?
    WHERE status = 'CLAIMED_BY_CLAUDE' AND lease_expires_at <= ?
  `).run(nowSec, nowSec);

  if (provider) {
    const normProv = String(provider).toLowerCase() === 'gemini' ? 'gemini' : 'claude';
    return db.prepare(`
      SELECT id, title, question, provider, attempt_count, not_before, created_at
      FROM consultations
      WHERE status = 'READY_FOR_CLAUDE' AND provider = ? AND COALESCE(not_before, 0) <= ?
      ORDER BY created_at ASC
      LIMIT ?
    `).all(normProv, nowSec, limit);
  }

  return db.prepare(`
    SELECT id, title, question, provider, attempt_count, not_before, created_at
    FROM consultations
    WHERE status = 'READY_FOR_CLAUDE' AND COALESCE(not_before, 0) <= ?
    ORDER BY created_at ASC
    LIMIT ?
  `).all(nowSec, limit);
}

/**
 * Updates durable provider lane state (READY, BUSY, COOLDOWN, NEEDS_HUMAN)
 */
export function setProviderLaneState(provider, { state = 'READY', cooldownUntil = null, lastError = null } = {}) {
  const db = getDatabase();
  const norm = String(provider || 'claude').toLowerCase() === 'gemini' ? 'gemini' : 'claude';
  const now = Math.floor(Date.now() / 1000);
  db.prepare(`
    INSERT INTO provider_lanes (provider, state, cooldown_until, last_error, updated_at)
    VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(provider) DO UPDATE SET
      state = excluded.state,
      cooldown_until = excluded.cooldown_until,
      last_error = excluded.last_error,
      updated_at = excluded.updated_at
  `).run(norm, state, cooldownUntil, lastError, now);
}

/**
 * Updates durable provider lane quota telemetry (ClaudeSwitch / Gemini native usage).
 */
export function setProviderQuota(provider, quota = {}) {
  const db = getDatabase();
  const norm = String(provider || 'claude').toLowerCase() === 'gemini' ? 'gemini' : 'claude';
  const now = Math.floor(Date.now() / 1000);
  const payload = JSON.stringify({ ...quota, updatedAtMs: quota?.updatedAtMs || Date.now() });
  db.prepare(`
    INSERT INTO provider_lanes (provider, state, quota_json, updated_at)
    VALUES (?, 'READY', ?, ?)
    ON CONFLICT(provider) DO UPDATE SET
      quota_json = excluded.quota_json,
      updated_at = excluded.updated_at
  `).run(norm, payload, now);
}

/**
 * Reads all provider lane states, auto-clearing expired COOLDOWNs
 */
export function getProviderLaneStates(nowSec = Math.floor(Date.now() / 1000)) {
  const db = getDatabase();
  db.prepare(`
    UPDATE provider_lanes SET state = 'READY', cooldown_until = NULL, updated_at = ?
    WHERE state = 'COOLDOWN' AND cooldown_until IS NOT NULL AND cooldown_until <= ?
  `).run(nowSec, nowSec);

  const rows = db.prepare('SELECT provider, state, cooldown_until, last_error, quota_json, updated_at FROM provider_lanes').all();
  const out = {
    claude: { state: 'READY', cooldownUntil: null, lastError: null, quota: null },
    gemini: { state: 'READY', cooldownUntil: null, lastError: null, quota: null }
  };
  for (const r of rows) {
    let parsedQuota = null;
    if (r.quota_json) {
      try { parsedQuota = JSON.parse(r.quota_json); } catch {}
    }
    out[r.provider] = {
      state: r.state,
      cooldownUntil: r.cooldown_until || null,
      lastError: r.last_error || null,
      quota: parsedQuota
    };
  }
  return out;
}

/**
 * Submit execution report
 * @param {Object} params - Report parameters
 * @returns {Object} Created report
 */
export function submitExecutionReport(params) {
  const { taskId, consultationId, agentName, commandOrAction, stdout, stderr, exitCode, filesChanged } = params;
  const db = getDatabase();

  const report = transaction(() => {
    const reportId = generateId('report');
    const now = Math.floor(Date.now() / 1000);

    db.prepare(`
      INSERT INTO execution_reports (id, task_id, consultation_id, agent_name, command_or_action, stdout_output, stderr_output, exit_code, files_changed, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(reportId, taskId || null, consultationId || null, agentName, commandOrAction, stdout || null, stderr || null, exitCode || null, filesChanged || null, now);

    return db.prepare('SELECT * FROM execution_reports WHERE id = ?').get(reportId);
  });

  emitBrainEvent('execution_report', report);
  return report;
}

export default {
  createTask,
  claimTask,
  completeTask,
  createConsultation,
  claimConsultation,
  submitConsultationResponse,
  listPendingConsultations,
  submitExecutionReport,
  onConsultationCompleted,
  onBrainEvent,
  emitBrainEvent,
  reconcileBootState
};
