// Chat Thread Affinity & Session Continuity Storage
import crypto from 'node:crypto';
import { getDatabase, transaction } from './db.js';

const migratedDbs = new WeakSet();

export function ensureChatThreadsSchema(db) {
  if (!db || migratedDbs.has(db)) return;
  try {
    const cols = new Set(db.prepare('PRAGMA table_info(chat_threads)').all().map(c => c.name));
    const additions = [
      ['provider', "TEXT DEFAULT 'claude'"],
      ['model', 'TEXT'],
      ['workspace', 'TEXT'],
      ['role', "TEXT DEFAULT 'author'"],
      ['state', "TEXT DEFAULT 'healthy'"],
      ['manifest_json', 'TEXT'],
      ['last_mode', 'TEXT'],
      ['last_error_class', 'TEXT'],
      ['tokens_est', 'INTEGER DEFAULT 0'],
      ['consecutive_fail', 'INTEGER DEFAULT 0']
    ];
    for (const [col, def] of additions) {
      if (!cols.has(col)) {
        db.exec(`ALTER TABLE chat_threads ADD COLUMN ${col} ${def}`);
      }
    }
    db.exec('CREATE INDEX IF NOT EXISTS idx_chat_threads_workspace ON chat_threads(workspace, provider, role)');
    migratedDbs.add(db);
  } catch {
    // Allow retry on transient init
  }
}

export function normalizeWorkspacePath(ws) {
  if (!ws) return '';
  return String(ws).trim().replace(/[\\/]+/g, '/').replace(/\/+$/, '').toLowerCase();
}

export function deriveWorkspaceThreadId(provider, workspace, role = 'author') {
  const normProv = provider === 'gemini' ? 'gemini' : 'claude';
  const normWs = normalizeWorkspacePath(workspace);
  if (!normWs) return null;
  const normRole = String(role || 'author').toLowerCase();
  const hash = crypto.createHash('sha1').update(normWs).digest('hex').slice(0, 10);
  return `${normProv}:ws_${hash}_${normRole}`;
}

function normalizeModelFamily(model) {
  const m = String(model || '').toLowerCase();
  if (!m) return '';
  if (m.includes('neon')) return 'neon';
  if (m.includes('fast') || m.includes('flash')) return 'fast';
  if (m.includes('opus')) return 'opus';
  if (m.includes('haiku')) return 'haiku';
  if (m.includes('sonnet')) return 'sonnet';
  return m;
}

/**
 * Get an active chat thread by thread ID or task ID
 * @param {string} threadId - Unique thread identifier
 * @returns {Object|null} Active thread record
 */
export function getActiveThread(threadId) {
  const db = getDatabase();
  ensureChatThreadsSchema(db);
  return db.prepare(`
    SELECT * FROM chat_threads 
    WHERE (id = ? OR task_id = ?) AND status = 'ACTIVE' AND COALESCE(state, 'healthy') = 'healthy'
    ORDER BY updated_at DESC LIMIT 1
  `).get(threadId, threadId) || null;
}

export function getActiveWorkspaceThread(provider, workspace, role = null) {
  const db = getDatabase();
  ensureChatThreadsSchema(db);
  const normProv = provider === 'gemini' ? 'gemini' : 'claude';
  const normWs = normalizeWorkspacePath(workspace);
  if (!normWs) return null;

  if (role) {
    return db.prepare(`
      SELECT * FROM chat_threads
      WHERE provider = ? AND workspace = ? AND COALESCE(role, 'author') = ?
        AND status = 'ACTIVE' AND COALESCE(state, 'healthy') = 'healthy'
        AND chat_url IS NOT NULL
      ORDER BY updated_at DESC LIMIT 1
    `).get(normProv, normWs, String(role).toLowerCase()) || null;
  }

  return db.prepare(`
    SELECT * FROM chat_threads
    WHERE provider = ? AND workspace = ?
      AND status = 'ACTIVE' AND COALESCE(state, 'healthy') = 'healthy'
      AND chat_url IS NOT NULL
    ORDER BY updated_at DESC LIMIT 1
  `).get(normProv, normWs) || null;
}

/**
 * Upsert / bind a chat URL to a thread
 * @param {string} threadId - Thread ID
 * @param {string} taskId - Associated task ID
 * @param {string} chatUrl - Chat URL (https://claude.ai/chat/<uuid>)
 * @param {Object} [opts] - Optional metadata (workspace, role, model, mode, tokensEst, manifestJson, provider)
 * @returns {Object} Updated thread record
 */
export function recordThreadTurn(threadId, taskId, chatUrl, opts = {}) {
  const db = getDatabase();
  ensureChatThreadsSchema(db);
  const now = Math.floor(Date.now() / 1000);
  const provider = opts.provider || (String(threadId).startsWith('gemini:') || String(chatUrl || '').includes('gemini.google.com') ? 'gemini' : 'claude');
  const workspace = opts.workspace ? normalizeWorkspacePath(opts.workspace) : null;
  const role = opts.role ? String(opts.role).toLowerCase() : 'author';
  const model = opts.model || null;
  const lastMode = opts.mode || null;
  const tokensEst = opts.tokensEst !== undefined ? Number(opts.tokensEst) : null;
  const manifestJson = opts.manifestJson || null;

  return transaction(() => {
    const existing = db.prepare('SELECT * FROM chat_threads WHERE id = ?').get(threadId);

    if (existing) {
      db.prepare(`
        UPDATE chat_threads 
        SET chat_url = COALESCE(?, chat_url),
            provider = COALESCE(?, provider),
            model = COALESCE(?, model),
            workspace = COALESCE(?, workspace),
            role = COALESCE(?, role),
            last_mode = COALESCE(?, last_mode),
            tokens_est = CASE WHEN ? IS NOT NULL THEN ? ELSE COALESCE(tokens_est, 0) END,
            manifest_json = COALESCE(?, manifest_json),
            state = 'healthy',
            consecutive_fail = 0,
            turn_count = turn_count + 1,
            updated_at = ?
        WHERE id = ?
      `).run(
        chatUrl || null,
        provider || null,
        model,
        workspace,
        opts.role ? role : null,
        lastMode,
        tokensEst,
        tokensEst,
        manifestJson,
        now,
        threadId
      );
    } else {
      db.prepare(`
        INSERT INTO chat_threads (id, task_id, provider, model, workspace, role, state, chat_url, manifest_json, last_mode, tokens_est, turn_count, status, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, 'healthy', ?, ?, ?, ?, 1, 'ACTIVE', ?, ?)
      `).run(
        threadId,
        taskId || null,
        provider,
        model,
        workspace,
        role,
        chatUrl || null,
        manifestJson,
        lastMode,
        tokensEst ?? 0,
        now,
        now
      );
    }

    return db.prepare('SELECT * FROM chat_threads WHERE id = ?').get(threadId);
  });
}

/**
 * Mark a thread as completed, dead, or retired
 * @param {string} threadId - Thread ID
 * @param {Object} [opts] - Optional { state: 'retired'|'dead', errorClass }
 */
export function retireThread(threadId, opts = {}) {
  const db = getDatabase();
  ensureChatThreadsSchema(db);
  const targetState = opts.state || 'retired';
  const errorClass = opts.errorClass || null;
  db.prepare(`
    UPDATE chat_threads 
    SET status = 'RETIRED',
        state = ?,
        last_error_class = COALESCE(?, last_error_class),
        updated_at = unixepoch() 
    WHERE id = ? OR task_id = ? OR chat_url = ?
  `).run(targetState, errorClass, threadId, threadId, threadId);
}

/**
 * Find the most recent active thread for a provider within a coalescing window
 * @param {string} provider - Provider ('claude' or 'gemini')
 * @param {number} coalesceWindowSec - Max age in seconds (default 600s = 10 min)
 * @param {number} nowSec - Current timestamp in seconds
 * @returns {Object|null}
 */
export function getRecentActiveThread(provider, coalesceWindowSec = 600, nowSec = Math.floor(Date.now() / 1000)) {
  const db = getDatabase();
  const normProvider = provider === 'gemini' ? 'gemini' : 'claude';
  const cutoff = nowSec - coalesceWindowSec;
  return db.prepare(`
    SELECT * FROM chat_threads 
    WHERE (id LIKE ? OR id LIKE ?) 
      AND status = 'ACTIVE' 
      AND chat_url IS NOT NULL 
      AND updated_at >= ?
    ORDER BY updated_at DESC LIMIT 1
  `).get(`${normProvider}:%`, `%${normProvider}%`, cutoff) || null;
}

function isSmokePrompt(text = '') {
  return /^\s*(?:reply\s+with\s+)?(?:claude_ok|gemini_ok|ping|pong|smoke\s*test)\b/i.test(String(text || '').trim());
}

/**
 * Deterministically decides whether a consultation should open a NEW chat or reuse the SAME chat.
 * Normal tasks save into regular Gemini History & Claude Antigravity group by default; only explicit
 * `ephemeral: true` or smoke checks route ephemeral.
 */
export function decideChatLifecycle({
  forceNewChat = false,
  newChat = false,
  resumeConsultationId = null,
  chatUrl = null,
  threadId = null,
  sessionKey = null,
  taskId = null,
  provider = 'claude',
  mode = 'analysis',
  role = null,
  model = null,
  workspaceRoot = null,
  workspace = null,
  title = '',
  question = '',
  previousMode = null,
  resetReason = null,
  ephemeral = null,
  persist = false,
  coalesce = false,
  idleTtlSec = 14400,
  maxTurns = 12,
  windowTokens = null,
  maxWindowFrac = 0.6,
  manifestDiff = null,
  coalesceWindowSec = 600,
  nowSec = Math.floor(Date.now() / 1000)
} = {}) {
  const normProvider = provider === 'gemini' ? 'gemini' : 'claude';
  const normRole = String(role || (mode === 'review' ? 'verifier' : 'author')).toLowerCase();
  const normWs = normalizeWorkspacePath(workspaceRoot || workspace);
  const rawId = threadId || sessionKey || taskId || null;
  const candidateId = rawId
    ? (String(rawId).includes(':') ? String(rawId) : `${normProvider}:${rawId}`)
    : (normWs ? deriveWorkspaceThreadId(normProvider, normWs, normRole) : null);
  const smokeCheck = !persist && !sessionKey && !taskId && isSmokePrompt(`${title}\n${question}`);
  const defaultEphemeral = !resumeConsultationId && !chatUrl && smokeCheck;
  const effectiveEphemeral = (ephemeral !== null && ephemeral !== undefined) ? !!ephemeral : defaultEphemeral;

  let existingThread = null;
  if (candidateId) {
    try {
      existingThread = getActiveThread(candidateId);
    } catch {}
  }
  if (!existingThread && normWs) {
    try {
      existingThread = getActiveWorkspaceThread(normProvider, normWs, normRole);
    } catch {}
  }

  if (forceNewChat === true || newChat === true) {
    if (existingThread) {
      try { retireThread(existingThread.id); } catch {}
    }
    return {
      action: 'NEW',
      forceNewChat: true,
      continueChat: false,
      ephemeral: effectiveEphemeral,
      threadId: candidateId,
      chatUrl: null,
      reason: 'explicit_new'
    };
  }

  if (normRole === 'verifier' && normWs) {
    let authorThread = null;
    try { authorThread = getActiveWorkspaceThread(normProvider, normWs, 'author'); } catch {}
    if (authorThread && (!existingThread || existingThread.id === authorThread.id)) {
      return {
        action: 'NEW',
        forceNewChat: true,
        continueChat: false,
        ephemeral: effectiveEphemeral,
        threadId: deriveWorkspaceThreadId(normProvider, normWs, 'verifier'),
        chatUrl: null,
        reason: 'role_independence'
      };
    }
  }
  if (existingThread && normRole === 'verifier' && existingThread.role === 'author') {
    return {
      action: 'NEW',
      forceNewChat: true,
      continueChat: false,
      ephemeral: effectiveEphemeral,
      threadId: deriveWorkspaceThreadId(normProvider, normWs, 'verifier') || `${candidateId}:verifier`,
      chatUrl: null,
      reason: 'role_independence'
    };
  }

  if (resumeConsultationId || chatUrl) {
    return {
      action: 'SAME',
      forceNewChat: false,
      continueChat: true,
      ephemeral: false,
      threadId: candidateId || existingThread?.id || null,
      chatUrl: chatUrl || existingThread?.chat_url || null,
      reason: 'explicit_resume'
    };
  }

  if (resetReason) {
    if (existingThread) {
      try { retireThread(existingThread.id); } catch {}
    }
    return {
      action: 'NEW',
      forceNewChat: true,
      continueChat: false,
      ephemeral: effectiveEphemeral,
      threadId: candidateId,
      chatUrl: null,
      reason: resetReason
    };
  }

  if (!existingThread || !existingThread.chat_url) {
    if (coalesce && !forceNewChat && coalesceWindowSec > 0) {
      try {
        const recentThread = getRecentActiveThread(normProvider, coalesceWindowSec, nowSec);
        if (recentThread && recentThread.chat_url && (recentThread.turn_count || 0) < maxTurns) {
          return {
            action: 'SAME',
            forceNewChat: false,
            continueChat: true,
            ephemeral: false,
            threadId: recentThread.id,
            chatUrl: recentThread.chat_url,
            reason: 'coalesced_recent_chat'
          };
        }
      } catch {}
    }

    return {
      action: 'NEW',
      forceNewChat: true,
      continueChat: false,
      ephemeral: effectiveEphemeral,
      threadId: candidateId,
      chatUrl: null,
      reason: 'fresh_task'
    };
  }

  if ((existingThread.state && existingThread.state !== 'healthy') || (existingThread.consecutive_fail || 0) > 0) {
    try { retireThread(existingThread.id, { state: existingThread.state || 'dead' }); } catch {}
    return {
      action: 'NEW',
      forceNewChat: true,
      continueChat: false,
      ephemeral: effectiveEphemeral,
      threadId: candidateId,
      chatUrl: null,
      reason: 'unhealthy_thread'
    };
  }

  if (previousMode && mode && previousMode !== mode) {
    try { retireThread(existingThread.id); } catch {}
    return {
      action: 'NEW',
      forceNewChat: true,
      continueChat: false,
      ephemeral: effectiveEphemeral,
      threadId: candidateId,
      chatUrl: null,
      reason: 'mode_or_provider_shift'
    };
  }

  if (model && existingThread.model && normalizeModelFamily(model) !== normalizeModelFamily(existingThread.model)) {
    try { retireThread(existingThread.id); } catch {}
    return {
      action: 'NEW',
      forceNewChat: true,
      continueChat: false,
      ephemeral: effectiveEphemeral,
      threadId: candidateId,
      chatUrl: null,
      reason: 'model_changed'
    };
  }

  if ((existingThread.turn_count || 0) >= maxTurns) {
    try { retireThread(existingThread.id); } catch {}
    return {
      action: 'NEW',
      forceNewChat: true,
      continueChat: false,
      ephemeral: effectiveEphemeral,
      threadId: candidateId,
      chatUrl: null,
      reason: 'turn_limit_exceeded'
    };
  }

  const effectiveWindow = Number(windowTokens || (normProvider === 'gemini' ? 1000000 : 200000));
  if ((existingThread.tokens_est || 0) > effectiveWindow * Number(maxWindowFrac ?? 0.6)) {
    try { retireThread(existingThread.id); } catch {}
    return {
      action: 'NEW',
      forceNewChat: true,
      continueChat: false,
      ephemeral: effectiveEphemeral,
      threadId: candidateId,
      chatUrl: null,
      reason: 'context_rot'
    };
  }

  if (manifestDiff && manifestDiff.shouldRebase) {
    try { retireThread(existingThread.id); } catch {}
    return {
      action: 'NEW',
      forceNewChat: true,
      continueChat: false,
      ephemeral: effectiveEphemeral,
      threadId: candidateId,
      chatUrl: null,
      reason: 'context_delta_rebase'
    };
  }

  if ((nowSec - (existingThread.updated_at || nowSec)) > idleTtlSec) {
    try { retireThread(existingThread.id); } catch {}
    return {
      action: 'NEW',
      forceNewChat: true,
      continueChat: false,
      ephemeral: effectiveEphemeral,
      threadId: candidateId,
      chatUrl: null,
      reason: 'idle_ttl_exceeded'
    };
  }

  return {
    action: 'SAME',
    forceNewChat: false,
    continueChat: true,
    ephemeral: false,
    threadId: existingThread.id,
    chatUrl: existingThread.chat_url,
    reason: normWs && !rawId ? 'workspace_session_continuity' : 'session_affinity'
  };
}

export default {
  ensureChatThreadsSchema,
  normalizeWorkspacePath,
  deriveWorkspaceThreadId,
  getActiveThread,
  getActiveWorkspaceThread,
  getRecentActiveThread,
  recordThreadTurn,
  retireThread,
  decideChatLifecycle
};
