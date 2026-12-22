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
    for (const [col, def] of additions) {
      if (!cols.has(col)) {
        db.exec(`ALTER TABLE chat_threads ADD COLUMN ${col} ${def}`);
      }
    }
    db.exec('UPDATE chat_threads SET thread_key = id WHERE thread_key IS NULL');
    db.exec(`UPDATE chat_threads SET scope_key = '' WHERE scope_key IS NULL AND workspace IS NOT NULL AND id LIKE '%:ws_%' AND status = 'ACTIVE'`);
    db.exec(`UPDATE chat_threads SET status = 'RETIRED', retired_reason = COALESCE(retired_reason, 'migration_dedup')
      WHERE status = 'ACTIVE' AND id NOT IN (
        SELECT a.id FROM chat_threads a
        WHERE a.status = 'ACTIVE'
          AND a.rowid = (
            SELECT b.rowid FROM chat_threads b
            WHERE b.thread_key = a.thread_key AND b.status = 'ACTIVE'
            ORDER BY b.updated_at DESC, b.rowid DESC LIMIT 1
          )
      )`);
    db.exec('CREATE INDEX IF NOT EXISTS idx_chat_threads_workspace ON chat_threads(workspace, provider, role)');
    db.exec('CREATE UNIQUE INDEX IF NOT EXISTS ux_chat_threads_active_key ON chat_threads(thread_key) WHERE status = \'ACTIVE\'');
    db.exec('CREATE INDEX IF NOT EXISTS ix_chat_threads_ws_lookup ON chat_threads(provider, workspace, role, status, scope_key, updated_at DESC)');
    db.exec("CREATE UNIQUE INDEX IF NOT EXISTS ux_chat_threads_lineage_head ON chat_threads(project_id, provider, COALESCE(role, 'author')) WHERE status = 'ACTIVE' AND project_id IS NOT NULL AND lineage_id IS NOT NULL");
    migratedDbs.add(db);
  } catch {
    // Allow retry on transient init
  }
}

export function normalizeWorkspacePath(ws) {
  if (!ws) return '';
  return String(ws).trim().replace(/[\\/]+/g, '/').replace(/\/+$/, '').toLowerCase();
}

export function deriveScopeKey(files = [], workspaceRoot = '') {
  const root = normalizeWorkspacePath(workspaceRoot);
  const counts = new Map();
  for (const item of Array.isArray(files) ? files : []) {
    const rawPath = typeof item === 'string' ? item : (item?.path || item?.file || '');
    if (!rawPath) continue;
    let p = String(rawPath).trim().replace(/[\\/]+/g, '/').toLowerCase();
    if (root && p.startsWith(`${root}/`)) {
      p = p.slice(root.length + 1);
    }
    p = p.replace(/^\.\//, '');
    if (!p) continue;
    const parts = p.split('/').filter(Boolean);
    const dirs = parts.slice(0, -1).slice(0, 2);
    const key = dirs.length > 0 ? dirs.join('/') : '_root';
    const sanitized = key.replace(/[^a-z0-9._/-]+/g, '~');
    counts.set(sanitized, (counts.get(sanitized) || 0) + 1);
  }
  if (counts.size === 0) return '';
  return [...counts.entries()].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1))[0][0];
}

export function deriveWorkspaceThreadId(provider, workspace, role = 'author', scopeKey = '') {
  const normProv = provider === 'gemini' ? 'gemini' : 'claude';
  const normWs = normalizeWorkspacePath(workspace);
  if (!normWs) return null;
  const normRole = String(role || 'author').toLowerCase();
  const hash = crypto.createHash('sha1').update(normWs).digest('hex').slice(0, 10);
  const base = `${normProv}:ws_${hash}_${normRole}`;
  const cleanScope = String(scopeKey || '').trim();
  return cleanScope ? `${base}:s:${cleanScope}` : base;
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
    WHERE (id = ? OR thread_key = ? OR task_id = ?) AND status = 'ACTIVE' AND COALESCE(state, 'healthy') = 'healthy'
    ORDER BY updated_at DESC LIMIT 1
  `).get(threadId, threadId, threadId) || null;
}

export function getActiveWorkspaceThread(provider, workspace, role = null, scopeKey = undefined) {
  const db = getDatabase();
  ensureChatThreadsSchema(db);
  const normProv = provider === 'gemini' ? 'gemini' : 'claude';
  const normWs = normalizeWorkspacePath(workspace);
  if (!normWs) return null;

  const clauses = [
    'provider = ?',
    'workspace = ?',
    "status = 'ACTIVE'",
    "COALESCE(state, 'healthy') = 'healthy'",
    'chat_url IS NOT NULL'
  ];
  const params = [normProv, normWs];
  if (role) {
    clauses.push("COALESCE(role, 'author') = ?");
    params.push(String(role).toLowerCase());
  }
  if (scopeKey === null) {
    // MRU lookup across workspace threads (prefers scoped/unscoped workspace threads without leaking explicit taskId rows)
    clauses.push('(scope_key IS NOT NULL OR task_id IS NULL)');
    return db.prepare(`
      SELECT * FROM chat_threads
      WHERE ${clauses.join(' AND ')}
      ORDER BY (scope_key IS NOT NULL) DESC, updated_at DESC LIMIT 1
    `).get(...params) || null;
  }
  if (scopeKey !== undefined) {
    clauses.push("COALESCE(scope_key, '') = ?");
    params.push(String(scopeKey));
  }

  return db.prepare(`
    SELECT * FROM chat_threads
    WHERE ${clauses.join(' AND ')}
    ORDER BY updated_at DESC LIMIT 1
  `).get(...params) || null;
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
  const tokensEst = opts.tokensEst !== undefined && opts.tokensEst !== null ? Number(opts.tokensEst) : null;
  const manifestJson = opts.manifestJson || null;
  const threadKey = opts.threadKey || String(threadId);
  const derivedScope = opts.scopeKey !== undefined
    ? opts.scopeKey
    : (workspace && (String(threadKey).includes(':ws_') || !taskId) ? '' : null);
  const maxActiveScopes = Math.max(1, Number(opts.maxActiveScopes || 4));

  return transaction(() => {
    const existing = db.prepare(`
      SELECT * FROM chat_threads
      WHERE (id = ? OR thread_key = ?) AND status = 'ACTIVE'
      ORDER BY updated_at DESC LIMIT 1
    `).get(threadId, threadKey);

    if (existing) {
      db.prepare(`
        UPDATE chat_threads 
        SET chat_url = COALESCE(?, chat_url),
            provider = COALESCE(?, provider),
            model = COALESCE(?, model),
            workspace = COALESCE(?, workspace),
            role = COALESCE(?, role),
            last_mode = COALESCE(?, last_mode),
            tokens_est = CASE WHEN ? IS NOT NULL THEN COALESCE(tokens_est, 0) + ? ELSE COALESCE(tokens_est, 0) END,
            manifest_json = COALESCE(?, manifest_json),
            scope_key = COALESCE(scope_key, ?),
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
        derivedScope,
        now,
        existing.id
      );
      return db.prepare('SELECT * FROM chat_threads WHERE id = ?').get(existing.id);
    }

    const genRow = db.prepare('SELECT COALESCE(MAX(generation), -1) + 1 AS g FROM chat_threads WHERE thread_key = ? OR id = ?').get(threadKey, threadKey);
    const generation = Number(genRow?.g || 0);
    const physicalId = generation === 0 ? String(threadId) : `${threadKey}:g${generation}`;

    db.prepare(`
      INSERT INTO chat_threads (id, task_id, provider, model, workspace, role, state, chat_url, manifest_json, last_mode, tokens_est, turn_count, status, thread_key, scope_key, generation, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, 'healthy', ?, ?, ?, ?, 1, 'ACTIVE', ?, ?, ?, ?, ?)
    `).run(
      physicalId,
      taskId || null,
      provider,
      model,
      workspace,
      role,
      chatUrl || null,
      manifestJson,
      lastMode,
      tokensEst ?? 0,
      threadKey,
      derivedScope,
      generation,
      now,
      now
    );

    if (workspace && derivedScope !== null && derivedScope !== undefined) {
      db.prepare(`
        UPDATE chat_threads
        SET status = 'RETIRED',
            state = 'retired',
            retired_reason = COALESCE(retired_reason, 'scope_lru'),
            updated_at = ?
        WHERE id IN (
          SELECT id FROM chat_threads
          WHERE provider = ? AND workspace = ? AND COALESCE(role, 'author') = ?
            AND status = 'ACTIVE' AND scope_key IS NOT NULL
          ORDER BY updated_at DESC, rowid DESC
          LIMIT -1 OFFSET ?
        )
      `).run(now, provider, workspace, role, maxActiveScopes);
    }

    return db.prepare('SELECT * FROM chat_threads WHERE id = ?').get(physicalId);
  });
}

/**
 * Mark a thread as completed, dead, or retired
 * @param {string} threadId - Thread ID
 * @param {Object} [opts] - Optional { state: 'retired'|'dead', errorClass, reason }
 */
export function retireThread(threadId, opts = {}) {
  const db = getDatabase();
  ensureChatThreadsSchema(db);
  const targetState = opts.state || 'retired';
  const errorClass = opts.errorClass || null;
  const reason = opts.reason || opts.retiredReason || null;
  db.prepare(`
    UPDATE chat_threads 
    SET status = 'RETIRED',
        state = ?,
        last_error_class = COALESCE(?, last_error_class),
        retired_reason = COALESCE(?, retired_reason),
        updated_at = unixepoch() 
    WHERE (id = ? OR thread_key = ? OR task_id = ? OR chat_url = ?) AND status = 'ACTIVE'
  `).run(targetState, errorClass, reason, threadId, threadId, threadId, threadId);
}

/**
 * Find the most recent active thread for a provider within a coalescing window
 * @param {string} provider - Provider ('claude' or 'gemini')
 * @param {number} coalesceWindowSec - Max age in seconds (default 600s = 10 min)
 * @param {number} nowSec - Current timestamp in seconds
 * @returns {Object|null}
 */
export function getRecentActiveThread(provider, coalesceWindowSec = 600, nowSec = Math.floor(Date.now() / 1000), { workspace = null, role = null } = {}) {
  const db = getDatabase();
  ensureChatThreadsSchema(db);
  const normProvider = provider === 'gemini' ? 'gemini' : 'claude';
  const normWs = normalizeWorkspacePath(workspace);
  const cutoff = nowSec - coalesceWindowSec;
  const clauses = [
    '(id LIKE ? OR id LIKE ? OR provider = ?)',
    "status = 'ACTIVE'",
    "COALESCE(state, 'healthy') = 'healthy'",
    'chat_url IS NOT NULL',
    'updated_at >= ?'
  ];
  const params = [`${normProvider}:%`, `%${normProvider}%`, normProvider, cutoff];
  if (normWs) {
    clauses.push('workspace = ?');
    params.push(normWs);
  }
  if (role) {
    clauses.push("COALESCE(role, 'author') = ?");
    params.push(String(role).toLowerCase());
  }
  return db.prepare(`
    SELECT * FROM chat_threads 
    WHERE ${clauses.join(' AND ')}
    ORDER BY updated_at DESC LIMIT 1
  `).get(...params) || null;
}

const SECRET_PATH_RE = /(?:^|[\\/])(?:\.env(?:\.[^\\/]+)?|id_rsa|id_ed25519|.*\.(?:pem|key|p12|pfx|kdbx)|secrets?\.(?:json|ya?ml|toml))$/i;
const SECRET_TEXT_RE = /\b(?:sk-[a-z0-9]{20,}|ghp_[a-z0-9]{30,}|AKIA[0-9A-Z]{16}|-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----)\b/i;
const CODE_PATH_RE = /(?:src|tests|extension|docs|scripts|tools)[\\/]|\b[a-z0-9_.-]+\.(?:mjs|cjs|ts|tsx|jsx|py|sql|go|rs|java)\b|(?!\b(?:node|next|nuxt|react|vue|angular|express|three|electron|backbone)\.js\b)\b[a-z0-9_.-]+\.js\b/i;

function isSmokePrompt(text = '') {
  return /^\s*(?:reply\s+with\s+)?(?:claude_ok|gemini_ok|ping|pong|smoke\s*test)\b/i.test(String(text || '').trim());
}

/**
 * Returns true if caller explicitly marks input sensitive or passes credential/key files or secret tokens.
 */
export function hasSensitiveInput({ sensitive = false, files = [], question = '', title = '' } = {}) {
  if (sensitive === true) return true;
  if (Array.isArray(files) && files.some(f => SECRET_PATH_RE.test(String((typeof f === 'string' ? f : f?.path) || '')))) return true;
  return SECRET_TEXT_RE.test(`${title}\n${question}`);
}

/**
 * Returns true when an analysis/docs/test prompt is concretely anchored in repository files or code paths.
 */
export function hasCodeGrounding({ files = [], filesTouched = 0, fullRepo = false, includeTree = false, question = '' } = {}) {
  const nFiles = Math.max(Number(filesTouched || 0), Array.isArray(files) ? files.length : 0);
  if (nFiles > 0 || fullRepo === true || includeTree === true) return true;
  return CODE_PATH_RE.test(String(question || ''));
}

/**
 * Pure deterministic classifier for Persistent (history-enabled) vs Ephemeral (Claude Incognito / Gemini Temporary Chat).
 * First matching rule wins (P0..P10). Workspace path alone does NOT count as continuity identity.
 */
export function classifyEphemeralPolicy({
  resumeConsultationId = null,
  chatUrl = null,
  ephemeral = null,
  persist = false,
  sensitive = false,
  mode = 'analysis',
  role = null,
  sessionKey = null,
  taskId = null,
  threadId = null,
  files = [],
  filesTouched = 0,
  fullRepo = false,
  includeTree = false,
  coalesce = false,
  title = '',
  question = '',
  parallel = false,
  parallelHypotheses = false,
  hasActiveThread = false,
  hasWorkspaceAuthor = false
} = {}) {
  const normMode = String(mode || 'analysis').toLowerCase();
  const normRole = String(role || (normMode === 'review' ? 'verifier' : 'author')).toLowerCase();
  const hasIdentity = Boolean(taskId || sessionKey || threadId);

  if (resumeConsultationId || chatUrl) {
    return { ephemeral: false, sensitive: false, reason: 'explicit_resume' };
  }
  if (ephemeral === true && persist === true) {
    throw new Error('Conflicting lifecycle flags: ephemeral=true and persist=true cannot both be set.');
  }
  if (hasSensitiveInput({ sensitive, files, question, title })) {
    if (persist === true || ephemeral === false) {
      throw new Error('Conflicting lifecycle flags: sensitive input cannot be forced into persistent history.');
    }
    return { ephemeral: true, sensitive: true, reason: 'sensitive_guard' };
  }
  if (ephemeral === true || ephemeral === false) {
    return { ephemeral, sensitive: false, reason: ephemeral ? 'explicit_ephemeral' : 'explicit_persist' };
  }
  if (persist === true) {
    return { ephemeral: false, sensitive: false, reason: 'explicit_persist' };
  }
  if (!hasIdentity && isSmokePrompt(`${title}\n${question}`)) {
    return { ephemeral: true, sensitive: false, reason: 'smoke_check' };
  }
  if (parallel === true || parallelHypotheses === true || Number(parallelHypotheses) > 1) {
    return { ephemeral: true, sensitive: false, reason: 'fanout_branch' };
  }
  if (normRole === 'verifier' || normMode === 'review') {
    return (hasIdentity || hasWorkspaceAuthor)
      ? { ephemeral: false, sensitive: false, reason: 'gated_verifier' }
      : { ephemeral: true, sensitive: false, reason: 'adhoc_blind_review' };
  }
  if (normMode === 'edit' || normMode === 'propose') {
    return { ephemeral: false, sensitive: false, reason: 'continuity_mode' };
  }
  if (hasIdentity || hasActiveThread || coalesce === true || hasCodeGrounding({ files, filesTouched, fullRepo, includeTree, question })) {
    return { ephemeral: false, sensitive: false, reason: 'workspace_grounded' };
  }
  return { ephemeral: true, sensitive: false, reason: 'stateless_oneoff' };
}

/**
 * Deterministically decides whether a consultation should open a NEW chat or reuse the SAME chat,
 * and whether it should run in Persistent History vs Ephemeral (Claude Incognito / Gemini Temporary Chat).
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
  scopeKey = null,
  files = [],
  filesTouched = 0,
  fullRepo = false,
  includeTree = false,
  parallel = false,
  parallelHypotheses = false,
  sensitive = false,
  title = '',
  question = '',
  previousMode = null,
  resetReason = null,
  ephemeral = null,
  persist = false,
  coalesce = false,
  idleTtlSec = 14400,
  maxTurns = 16,
  windowTokens = null,
  maxWindowFrac = 0.6,
  manifestDiff = null,
  coalesceWindowSec = 600,
  sprawlWindowSec = 1800,
  sprawlMaxNew = 3,
  nowSec = Math.floor(Date.now() / 1000)
} = {}) {
  const normProvider = provider === 'gemini' ? 'gemini' : 'claude';
  const normRole = String(role || (mode === 'review' ? 'verifier' : 'author')).toLowerCase();
  const normWs = normalizeWorkspacePath(workspaceRoot || workspace);
  const explicitId = threadId || sessionKey || null;
  const rawId = explicitId || taskId || null;
  let effectiveScope = normWs
    ? (scopeKey !== null && scopeKey !== undefined ? String(scopeKey) : deriveScopeKey(files, normWs))
    : '';
  let candidateId = explicitId
    ? (String(explicitId).includes(':') ? String(explicitId) : `${normProvider}:${explicitId}`)
    : (normWs
      ? deriveWorkspaceThreadId(normProvider, normWs, normRole, effectiveScope)
      : (taskId ? (String(taskId).includes(':') ? String(taskId) : `${normProvider}:${taskId}`) : null));

  let existingThread = null;
  if (explicitId) {
    try {
      existingThread = getActiveThread(candidateId);
    } catch {}
  } else if (normWs) {
    try {
      // Scoped calls match their module mini-chat; unscoped calls (0 files) reuse the MRU workspace chat.
      existingThread = getActiveWorkspaceThread(
        normProvider,
        normWs,
        normRole,
        effectiveScope !== '' ? effectiveScope : null
      );
      if (existingThread && effectiveScope === '' && existingThread.scope_key) {
        effectiveScope = String(existingThread.scope_key);
        candidateId = existingThread.thread_key || existingThread.id;
      }
    } catch {}
  } else if (candidateId) {
    try {
      existingThread = getActiveThread(candidateId);
    } catch {}
  }

  let hasWorkspaceAuthor = false;
  if (normRole === 'verifier' && normWs && !forceNewChat && !newChat) {
    try {
      const authorThread = getActiveWorkspaceThread(normProvider, normWs, 'author', null);
      hasWorkspaceAuthor = Boolean(authorThread?.chat_url);
    } catch {}
  }

  const policy = classifyEphemeralPolicy({
    resumeConsultationId,
    chatUrl,
    ephemeral,
    persist,
    sensitive,
    mode,
    role: normRole,
    sessionKey,
    taskId,
    threadId,
    files,
    filesTouched,
    fullRepo,
    includeTree,
    coalesce: Boolean(coalesce && !forceNewChat && !newChat),
    title,
    question,
    parallel,
    parallelHypotheses,
    hasActiveThread: Boolean(existingThread?.chat_url && !forceNewChat && !newChat),
    hasWorkspaceAuthor
  });

  if (policy.ephemeral) {
    return {
      action: 'NEW',
      forceNewChat: true,
      continueChat: false,
      ephemeral: true,
      sensitive: Boolean(policy.sensitive),
      threadId: null,
      threadKey: null,
      scopeKey: null,
      seedFrom: null,
      chatUrl: null,
      reason: policy.reason
    };
  }

  const effectiveEphemeral = false;
  const retireExisting = (reasonText, extra = {}) => {
    if (!existingThread) return;
    try { retireThread(existingThread.id, { ...extra, reason: reasonText }); } catch {}
  };
  const resolvedNewKey = (existingThread?.thread_key) || candidateId;

  if (forceNewChat === true || newChat === true) {
    retireExisting('explicit_new');
    return {
      action: 'NEW',
      forceNewChat: true,
      continueChat: false,
      ephemeral: effectiveEphemeral,
      threadId: resolvedNewKey,
      threadKey: resolvedNewKey,
      scopeKey: normWs ? effectiveScope : null,
      seedFrom: null,
      chatUrl: null,
      reason: 'explicit_new'
    };
  }

  if (normRole === 'verifier' && normWs) {
    let authorThread = null;
    try { authorThread = getActiveWorkspaceThread(normProvider, normWs, 'author', null); } catch {}
    if (authorThread && (!existingThread || existingThread.id === authorThread.id)) {
      const verifierKey = deriveWorkspaceThreadId(normProvider, normWs, 'verifier', effectiveScope);
      return {
        action: 'NEW',
        forceNewChat: true,
        continueChat: false,
        ephemeral: effectiveEphemeral,
        threadId: verifierKey,
        threadKey: verifierKey,
        scopeKey: effectiveScope,
        seedFrom: null,
        chatUrl: null,
        reason: 'role_independence'
      };
    }
  }
  if (existingThread && normRole === 'verifier' && existingThread.role === 'author') {
    const verifierKey = (normWs ? deriveWorkspaceThreadId(normProvider, normWs, 'verifier', effectiveScope) : null) || `${candidateId}:verifier`;
    return {
      action: 'NEW',
      forceNewChat: true,
      continueChat: false,
      ephemeral: effectiveEphemeral,
      threadId: verifierKey,
      threadKey: verifierKey,
      scopeKey: normWs ? effectiveScope : null,
      seedFrom: null,
      chatUrl: null,
      reason: 'role_independence'
    };
  }

  if (resumeConsultationId || chatUrl) {
    const activeKey = existingThread?.thread_key || existingThread?.id || candidateId || null;
    return {
      action: 'SAME',
      forceNewChat: false,
      continueChat: true,
      ephemeral: false,
      threadId: activeKey,
      threadKey: activeKey,
      scopeKey: existingThread?.scope_key ?? (normWs ? effectiveScope : null),
      seedFrom: null,
      chatUrl: chatUrl || existingThread?.chat_url || null,
      reason: 'explicit_resume'
    };
  }

  if (resetReason) {
    retireExisting(resetReason);
    return {
      action: 'NEW',
      forceNewChat: true,
      continueChat: false,
      ephemeral: effectiveEphemeral,
      threadId: resolvedNewKey,
      threadKey: resolvedNewKey,
      scopeKey: normWs ? effectiveScope : null,
      seedFrom: null,
      chatUrl: null,
      reason: resetReason
    };
  }

  const effectiveWindow = Number(windowTokens || (normProvider === 'gemini' ? 1000000 : 200000));
  const tokenLimit = effectiveWindow * Number(maxWindowFrac ?? 0.6);

  if (!existingThread || !existingThread.chat_url) {
    if (normWs && !explicitId && normRole !== 'verifier' && sprawlMaxNew > 0 && sprawlWindowSec > 0) {
      try {
        const db = getDatabase();
        ensureChatThreadsSchema(db);
        const recentCountRow = db.prepare(`
          SELECT COUNT(*) AS cnt FROM chat_threads
          WHERE provider = ? AND workspace = ? AND COALESCE(role, 'author') = ? AND created_at >= ?
        `).get(normProvider, normWs, normRole, nowSec - sprawlWindowSec);
        if (Number(recentCountRow?.cnt || 0) >= sprawlMaxNew) {
          const mruHealthy = getActiveWorkspaceThread(normProvider, normWs, normRole, null);
          if (
            mruHealthy
            && mruHealthy.chat_url
            && (mruHealthy.turn_count || 0) < maxTurns
            && (mruHealthy.tokens_est || 0) <= tokenLimit
            && (nowSec - (mruHealthy.updated_at || nowSec)) <= idleTtlSec
          ) {
            const mruKey = mruHealthy.thread_key || mruHealthy.id;
            return {
              action: 'SAME',
              forceNewChat: false,
              continueChat: true,
              ephemeral: false,
              threadId: mruKey,
              threadKey: mruKey,
              scopeKey: mruHealthy.scope_key ?? '',
              seedFrom: null,
              chatUrl: mruHealthy.chat_url,
              reason: 'sprawl_breaker'
            };
          }
        }
      } catch {}
    }

    if (coalesce && !forceNewChat && coalesceWindowSec > 0) {
      try {
        const recentThread = getRecentActiveThread(normProvider, coalesceWindowSec, nowSec, {
          workspace: normWs || null,
          role: normRole
        });
        if (recentThread && recentThread.chat_url && (recentThread.turn_count || 0) < maxTurns) {
          const recentKey = recentThread.thread_key || recentThread.id;
          return {
            action: 'SAME',
            forceNewChat: false,
            continueChat: true,
            ephemeral: false,
            threadId: recentKey,
            threadKey: recentKey,
            scopeKey: recentThread.scope_key ?? (normWs ? effectiveScope : null),
            seedFrom: null,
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
      threadKey: candidateId,
      scopeKey: normWs ? effectiveScope : null,
      seedFrom: null,
      chatUrl: null,
      reason: policy.reason || 'fresh_task'
    };
  }

  if ((existingThread.state && existingThread.state !== 'healthy') || (existingThread.consecutive_fail || 0) > 0) {
    retireExisting('unhealthy_thread', { state: existingThread.state || 'dead' });
    return {
      action: 'NEW',
      forceNewChat: true,
      continueChat: false,
      ephemeral: effectiveEphemeral,
      threadId: resolvedNewKey,
      threadKey: resolvedNewKey,
      scopeKey: normWs ? effectiveScope : null,
      seedFrom: null,
      chatUrl: null,
      reason: 'unhealthy_thread'
    };
  }

  if (previousMode && mode && previousMode !== mode) {
    retireExisting('mode_or_provider_shift');
    return {
      action: 'NEW',
      forceNewChat: true,
      continueChat: false,
      ephemeral: effectiveEphemeral,
      threadId: resolvedNewKey,
      threadKey: resolvedNewKey,
      scopeKey: normWs ? effectiveScope : null,
      seedFrom: null,
      chatUrl: null,
      reason: 'mode_or_provider_shift'
    };
  }

  if (model && existingThread.model && normalizeModelFamily(model) !== normalizeModelFamily(existingThread.model)) {
    retireExisting('model_changed');
    return {
      action: 'NEW',
      forceNewChat: true,
      continueChat: false,
      ephemeral: effectiveEphemeral,
      threadId: resolvedNewKey,
      threadKey: resolvedNewKey,
      scopeKey: normWs ? effectiveScope : null,
      seedFrom: null,
      chatUrl: null,
      reason: 'model_changed'
    };
  }

  if ((existingThread.turn_count || 0) >= maxTurns) {
    retireExisting('turn_limit_exceeded');
    return {
      action: 'NEW',
      forceNewChat: true,
      continueChat: false,
      ephemeral: effectiveEphemeral,
      threadId: resolvedNewKey,
      threadKey: resolvedNewKey,
      scopeKey: normWs ? effectiveScope : null,
      seedFrom: existingThread.id,
      chatUrl: null,
      reason: 'turn_limit_exceeded'
    };
  }

  if ((existingThread.tokens_est || 0) > tokenLimit) {
    retireExisting('context_rot');
    return {
      action: 'NEW',
      forceNewChat: true,
      continueChat: false,
      ephemeral: effectiveEphemeral,
      threadId: resolvedNewKey,
      threadKey: resolvedNewKey,
      scopeKey: normWs ? effectiveScope : null,
      seedFrom: existingThread.id,
      chatUrl: null,
      reason: 'context_rot'
    };
  }

  if (manifestDiff && manifestDiff.shouldRebase) {
    retireExisting('context_delta_rebase');
    return {
      action: 'NEW',
      forceNewChat: true,
      continueChat: false,
      ephemeral: effectiveEphemeral,
      threadId: resolvedNewKey,
      threadKey: resolvedNewKey,
      scopeKey: normWs ? effectiveScope : null,
      seedFrom: existingThread.id,
      chatUrl: null,
      reason: 'context_delta_rebase'
    };
  }

  if ((nowSec - (existingThread.updated_at || nowSec)) > idleTtlSec) {
    retireExisting('idle_ttl_exceeded');
    return {
      action: 'NEW',
      forceNewChat: true,
      continueChat: false,
      ephemeral: effectiveEphemeral,
      threadId: resolvedNewKey,
      threadKey: resolvedNewKey,
      scopeKey: normWs ? effectiveScope : null,
      seedFrom: existingThread.id,
      chatUrl: null,
      reason: 'idle_ttl_exceeded'
    };
  }

  const activeKey = existingThread.thread_key || existingThread.id;
  return {
    action: 'SAME',
    forceNewChat: false,
    continueChat: true,
    ephemeral: false,
    threadId: activeKey,
    threadKey: activeKey,
    scopeKey: existingThread.scope_key ?? (normWs ? effectiveScope : null),
    seedFrom: null,
    chatUrl: existingThread.chat_url,
    reason: normWs && !explicitId ? 'workspace_session_continuity' : 'session_affinity'
  };
}

export default {
  ensureChatThreadsSchema,
  normalizeWorkspacePath,
  deriveScopeKey,
  deriveWorkspaceThreadId,
  hasSensitiveInput,
  hasCodeGrounding,
  classifyEphemeralPolicy,
  getActiveThread,
  getActiveWorkspaceThread,
  getRecentActiveThread,
  recordThreadTurn,
  retireThread,
  decideChatLifecycle
};
