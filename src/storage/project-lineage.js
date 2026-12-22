// Project-to-Chat Lineage, Fail-Closed Routing, Decision Ledger & Drift Detection
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { getDatabase, transaction, generateId } from './db.js';
import { normalizeWorkspacePath } from './threads.js';
import { compileClaudeConversationFast } from '../core/claude-continuity.js';

const migratedLineageDbs = new WeakSet();
const VALID_DECISION_STATUSES = new Set(['proposed', 'accepted', 'rejected', 'superseded']);
const RECALL_QUESTION_RE = /\b(remember|earlier|previous chat|last chat|what did we decide|last decision|canonical chat|why did we|project history|handoff)\b/i;
const DECISION_LINE_RE = /(?:^|\n)\s*(?:[-*]\s*)?(?:decision|agreed|confirmed|constraint|we will|must|use)\s*[:\-]?\s*([^\n]{8,240})/gi;

export function computeHandoffSha256(content = '') {
  return crypto.createHash('sha256').update(String(content || ''), 'utf-8').digest('hex');
}

/**
 * Idempotently applies additive lineage columns, head uniqueness index,
 * project_decisions ledger, and routing_audit table.
 */
export function ensureProjectLineageSchema(db) {
  if (!db || migratedLineageDbs.has(db)) return;
  try {
    const cols = new Set(db.prepare('PRAGMA table_info(chat_threads)').all().map(c => c.name));
    const additions = [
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
    db.exec(`
      CREATE UNIQUE INDEX IF NOT EXISTS ux_chat_threads_lineage_head
      ON chat_threads(project_id, provider, COALESCE(role, 'author'))
      WHERE status = 'ACTIVE' AND project_id IS NOT NULL AND lineage_id IS NOT NULL;
    `);
    db.exec(`
      CREATE TABLE IF NOT EXISTS project_decisions (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL,
        slot TEXT,
        text TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'proposed' CHECK(status IN ('proposed', 'accepted', 'rejected', 'superseded')),
        source_handoff_id TEXT,
        source_thread_id TEXT,
        source_quote TEXT,
        supersedes_id TEXT,
        created_at INTEGER NOT NULL DEFAULT (unixepoch()),
        updated_at INTEGER NOT NULL DEFAULT (unixepoch())
      );
      CREATE INDEX IF NOT EXISTS idx_project_decisions_proj ON project_decisions(project_id, status, created_at DESC);
    `);
    db.exec(`
      CREATE TABLE IF NOT EXISTS routing_audit (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        project_id TEXT,
        scope TEXT NOT NULL,
        provider TEXT,
        thread_id TEXT,
        lineage_id TEXT,
        action TEXT NOT NULL,
        reason TEXT,
        created_at INTEGER NOT NULL DEFAULT (unixepoch())
      );
      CREATE INDEX IF NOT EXISTS idx_routing_audit_proj ON routing_audit(project_id, created_at DESC);
    `);
    migratedLineageDbs.add(db);
  } catch {
    // Allow retry on transient init error
  }
}

function getIdentityFilePath(workspaceRoot) {
  return path.join(path.resolve(workspaceRoot), '.agent-state', 'project.json');
}

/**
 * Read-only lookup of a workspace's stable project identity.
 * Checks <workspace>/.agent-state/project.json first, then SQLite projects by normalized path.
 */
export function readProjectIdentity(workspaceRoot) {
  if (!workspaceRoot) return null;
  const resolved = path.resolve(workspaceRoot);
  const identPath = getIdentityFilePath(resolved);
  if (fs.existsSync(identPath)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(identPath, 'utf-8'));
      if (parsed && parsed.projectId) {
        return {
          projectId: String(parsed.projectId),
          name: String(parsed.name || path.basename(resolved)),
          workspaceRoot: resolved,
          source: 'project_json'
        };
      }
    } catch {}
  }

  try {
    const db = getDatabase();
    const normWs = normalizeWorkspacePath(resolved);
    const rows = db.prepare('SELECT id, name, repository_path FROM projects WHERE repository_path IS NOT NULL').all();
    const hit = rows.find(r => normalizeWorkspacePath(r.repository_path) === normWs);
    if (hit) {
      return {
        projectId: hit.id,
        name: hit.name,
        workspaceRoot: resolved,
        source: 'sqlite_path'
      };
    }
  } catch {}
  return null;
}

/**
 * Ensures <workspace>/.agent-state/project.json holds a permanent project UUID
 * and registers/refreshes its row in SQLite projects (surviving folder renames/moves).
 */
export function ensureProjectIdentity(workspaceRoot, { projectName = '', db: explicitDb = null } = {}) {
  if (!workspaceRoot) {
    throw new Error('workspaceRoot is required for ensureProjectIdentity');
  }
  const resolved = path.resolve(workspaceRoot);
  const identPath = getIdentityFilePath(resolved);
  const now = Math.floor(Date.now() / 1000);
  const db = explicitDb || getDatabase();
  ensureProjectLineageSchema(db);

  let identity = null;
  if (fs.existsSync(identPath)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(identPath, 'utf-8'));
      if (parsed && parsed.projectId) {
        identity = {
          projectId: String(parsed.projectId),
          name: String(parsed.name || projectName || path.basename(resolved)),
          createdAt: Number(parsed.createdAt || now)
        };
      }
    } catch {}
  }

  if (!identity) {
    const normWs = normalizeWorkspacePath(resolved);
    const rows = db.prepare('SELECT id, name, repository_path FROM projects WHERE repository_path IS NOT NULL').all();
    const hit = rows.find(r => normalizeWorkspacePath(r.repository_path) === normWs);
    identity = hit
      ? { projectId: hit.id, name: projectName || hit.name || path.basename(resolved), createdAt: now }
      : { projectId: generateId('proj'), name: projectName || path.basename(resolved), createdAt: now };

    fs.mkdirSync(path.dirname(identPath), { recursive: true });
    fs.writeFileSync(
      identPath,
      JSON.stringify({ projectId: identity.projectId, name: identity.name, createdAt: identity.createdAt, updatedAt: now }, null, 2) + '\n',
      'utf-8'
    );
  }

  // Upsert in SQLite projects by projectId so renames/moves update repository_path cleanly
  const existing = db.prepare('SELECT id FROM projects WHERE id = ?').get(identity.projectId);
  if (existing) {
    db.prepare('UPDATE projects SET name = ?, repository_path = ?, updated_at = ? WHERE id = ?')
      .run(identity.name, resolved, now, identity.projectId);
  } else {
    db.prepare('INSERT INTO projects (id, name, description, repository_path, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run(identity.projectId, identity.name, `Project at ${resolved}`, resolved, identity.createdAt, now);
  }

  return {
    projectId: identity.projectId,
    name: identity.name,
    workspaceRoot: resolved,
    identityFilePath: identPath
  };
}

/**
 * Returns the single active canonical chat head for (projectId, provider, role).
 */
export function getActiveLineageHead(projectId, provider = 'claude', role = 'author') {
  if (!projectId) return null;
  const db = getDatabase();
  ensureProjectLineageSchema(db);
  const normProv = String(provider || 'claude').toLowerCase() === 'gemini' ? 'gemini' : 'claude';
  const normRole = String(role || 'author').toLowerCase();
  return db.prepare(`
    SELECT * FROM chat_threads
    WHERE project_id = ?
      AND provider = ?
      AND COALESCE(role, 'author') = ?
      AND status = 'ACTIVE'
      AND lineage_id IS NOT NULL
    ORDER BY updated_at DESC, rowid DESC
    LIMIT 1
  `).get(projectId, normProv, normRole) || null;
}

/**
 * Returns ordered lineage chain for a project (oldest ancestor -> active head).
 */
export function getLineageChain(projectId, provider = null, role = null) {
  if (!projectId) return [];
  const db = getDatabase();
  ensureProjectLineageSchema(db);
  const clauses = ['project_id = ?', 'lineage_id IS NOT NULL'];
  const params = [projectId];
  if (provider) {
    clauses.push('provider = ?');
    params.push(String(provider).toLowerCase() === 'gemini' ? 'gemini' : 'claude');
  }
  if (role) {
    clauses.push("COALESCE(role, 'author') = ?");
    params.push(String(role).toLowerCase());
  }
  return db.prepare(`
    SELECT * FROM chat_threads
    WHERE ${clauses.join(' AND ')}
    ORDER BY generation ASC, created_at ASC, rowid ASC
  `).all(...params);
}

export function logRoutingAudit({ projectId = null, scope, provider = null, threadId = null, lineageId = null, action, reason = '' } = {}) {
  try {
    const db = getDatabase();
    ensureProjectLineageSchema(db);
    db.prepare(`
      INSERT INTO routing_audit (project_id, scope, provider, thread_id, lineage_id, action, reason, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run(projectId || null, String(scope || 'unknown'), provider || null, threadId || null, lineageId || null, String(action || 'route'), String(reason || ''), Math.floor(Date.now() / 1000));
  } catch {}
}

/**
 * Atomically binds a chat URL as the single active lineage head for (projectId, provider, role).
 * Retires any prior active lineage head and links parent_thread_id.
 */
export function bindProjectChatHead({
  projectId,
  provider = 'claude',
  role = 'author',
  workspaceRoot = null,
  chatUrl,
  threadId = null,
  taskId = null,
  accountAlias = null,
  handoffSha256 = null,
  rotationReason = 'initial_bind',
  model = null,
  mode = null,
  lineageId = null
} = {}) {
  if (!projectId) throw new Error('projectId is required for bindProjectChatHead');
  if (!chatUrl) throw new Error('chatUrl is required for bindProjectChatHead');
  const db = getDatabase();
  ensureProjectLineageSchema(db);
  const normProv = String(provider || 'claude').toLowerCase() === 'gemini' ? 'gemini' : 'claude';
  const normRole = String(role || 'author').toLowerCase();
  const normWs = workspaceRoot ? normalizeWorkspacePath(workspaceRoot) : null;
  const now = Math.floor(Date.now() / 1000);

  return transaction(() => {
    const currentHead = db.prepare(`
      SELECT * FROM chat_threads
      WHERE project_id = ? AND provider = ? AND COALESCE(role, 'author') = ?
        AND status = 'ACTIVE' AND lineage_id IS NOT NULL
      ORDER BY updated_at DESC, rowid DESC LIMIT 1
    `).get(projectId, normProv, normRole);

    if (currentHead && currentHead.state === 'pending_seed' && !currentHead.chat_url && (!threadId || currentHead.id === threadId)) {
      db.prepare(`
        UPDATE chat_threads
        SET chat_url = ?,
            workspace = COALESCE(?, workspace),
            account_alias = COALESCE(?, account_alias),
            handoff_sha256 = COALESCE(?, handoff_sha256),
            model = COALESCE(?, model),
            last_mode = COALESCE(?, last_mode),
            state = 'healthy',
            consecutive_fail = 0,
            turn_count = CASE WHEN turn_count > 0 THEN turn_count ELSE 1 END,
            updated_at = ?
        WHERE id = ?
      `).run(chatUrl, normWs, accountAlias, handoffSha256, model, mode, now, currentHead.id);
      return db.prepare('SELECT * FROM chat_threads WHERE id = ?').get(currentHead.id);
    }

    if (currentHead && currentHead.chat_url === chatUrl && (!threadId || currentHead.id === threadId)) {
      db.prepare(`
        UPDATE chat_threads
        SET workspace = COALESCE(?, workspace),
            account_alias = COALESCE(?, account_alias),
            handoff_sha256 = COALESCE(?, handoff_sha256),
            model = COALESCE(?, model),
            last_mode = COALESCE(?, last_mode),
            state = 'healthy',
            consecutive_fail = 0,
            turn_count = turn_count + 1,
            updated_at = ?
        WHERE id = ?
      `).run(normWs, accountAlias, handoffSha256, model, mode, now, currentHead.id);
      return db.prepare('SELECT * FROM chat_threads WHERE id = ?').get(currentHead.id);
    }

    const effectiveLineageId = lineageId || currentHead?.lineage_id || generateId('lin');
    const parentThreadId = currentHead ? currentHead.id : null;
    const nextGen = currentHead ? Number(currentHead.generation || 0) + 1 : 0;

    if (currentHead) {
      db.prepare(`
        UPDATE chat_threads
        SET status = 'RETIRED',
            state = 'retired',
            retired_reason = ?,
            updated_at = ?
        WHERE id = ?
      `).run(rotationReason || 'replaced_by_new_head', now, currentHead.id);
    }

    const targetId = threadId || `${normProv}:lin_${effectiveLineageId}_g${nextGen}`;
    const existingById = db.prepare('SELECT * FROM chat_threads WHERE id = ?').get(targetId);

    if (existingById) {
      db.prepare(`
        UPDATE chat_threads
        SET task_id = COALESCE(?, task_id),
            provider = ?,
            model = COALESCE(?, model),
            workspace = COALESCE(?, workspace),
            role = ?,
            state = 'healthy',
            chat_url = ?,
            last_mode = COALESCE(?, last_mode),
            status = 'ACTIVE',
            thread_key = COALESCE(thread_key, id),
            project_id = ?,
            lineage_id = ?,
            parent_thread_id = COALESCE(?, parent_thread_id),
            account_alias = COALESCE(?, account_alias),
            handoff_sha256 = COALESCE(?, handoff_sha256),
            rotation_reason = ?,
            generation = ?,
            consecutive_fail = 0,
            retired_reason = NULL,
            updated_at = ?
        WHERE id = ?
      `).run(
        taskId || null,
        normProv,
        model,
        normWs,
        normRole,
        chatUrl,
        mode,
        projectId,
        effectiveLineageId,
        parentThreadId,
        accountAlias,
        handoffSha256,
        rotationReason,
        nextGen,
        now,
        targetId
      );
      return db.prepare('SELECT * FROM chat_threads WHERE id = ?').get(targetId);
    }

    db.prepare(`
      INSERT INTO chat_threads (
        id, task_id, provider, model, workspace, role, state, chat_url,
        last_mode, tokens_est, consecutive_fail, turn_count, status,
        thread_key, scope_key, generation, project_id, lineage_id,
        parent_thread_id, account_alias, handoff_sha256, rotation_reason,
        created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, 'healthy', ?, ?, 0, 0, 1, 'ACTIVE', ?, '', ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      targetId,
      taskId || null,
      normProv,
      model,
      normWs,
      normRole,
      chatUrl,
      mode,
      targetId,
      nextGen,
      projectId,
      effectiveLineageId,
      parentThreadId,
      accountAlias,
      handoffSha256,
      rotationReason,
      now,
      now
    );

    return db.prepare('SELECT * FROM chat_threads WHERE id = ?').get(targetId);
  });
}

/**
 * Atomically retires the active head and creates a linked successor chat node.
 * If newChatUrl is not yet known, the successor enters state='pending_seed' with chat_url=NULL.
 */
export function rotateProjectChatHead({
  projectId,
  provider = 'claude',
  role = 'author',
  newChatUrl = null,
  reason = 'exhausted',
  accountAlias = null,
  handoffSha256 = null,
  workspaceRoot = null,
  model = null,
  mode = null
} = {}) {
  if (!projectId) throw new Error('projectId is required for rotateProjectChatHead');
  const db = getDatabase();
  ensureProjectLineageSchema(db);
  const normProv = String(provider || 'claude').toLowerCase() === 'gemini' ? 'gemini' : 'claude';
  const normRole = String(role || 'author').toLowerCase();
  const normWs = workspaceRoot ? normalizeWorkspacePath(workspaceRoot) : null;
  const now = Math.floor(Date.now() / 1000);

  return transaction(() => {
    const oldHead = db.prepare(`
      SELECT * FROM chat_threads
      WHERE project_id = ? AND provider = ? AND COALESCE(role, 'author') = ?
        AND status = 'ACTIVE' AND lineage_id IS NOT NULL
      ORDER BY updated_at DESC, rowid DESC LIMIT 1
    `).get(projectId, normProv, normRole);

    const lineageId = oldHead?.lineage_id || generateId('lin');
    const parentThreadId = oldHead ? oldHead.id : null;
    const nextGen = oldHead ? Number(oldHead.generation || 0) + 1 : 0;
    const resolvedWs = normWs || oldHead?.workspace || null;

    if (oldHead) {
      db.prepare(`
        UPDATE chat_threads
        SET status = 'RETIRED',
            state = 'retired',
            retired_reason = ?,
            updated_at = ?
        WHERE id = ?
      `).run(reason || 'rotated', now, oldHead.id);
    }

    const newId = `${normProv}:lin_${lineageId}_g${nextGen}_${generateId('s').slice(-6)}`;
    const state = newChatUrl ? 'healthy' : 'pending_seed';

    db.prepare(`
      INSERT INTO chat_threads (
        id, task_id, provider, model, workspace, role, state, chat_url,
        last_mode, tokens_est, consecutive_fail, turn_count, status,
        thread_key, scope_key, generation, project_id, lineage_id,
        parent_thread_id, account_alias, handoff_sha256, rotation_reason,
        created_at, updated_at
      ) VALUES (?, NULL, ?, ?, ?, ?, ?, ?, ?, 0, 0, 0, 'ACTIVE', ?, '', ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      newId,
      normProv,
      model || oldHead?.model || null,
      resolvedWs,
      normRole,
      state,
      newChatUrl || null,
      mode || oldHead?.last_mode || null,
      newId,
      nextGen,
      projectId,
      lineageId,
      parentThreadId,
      accountAlias || oldHead?.account_alias || null,
      handoffSha256 || null,
      reason || 'rotated',
      now,
      now
    );

    const created = db.prepare('SELECT * FROM chat_threads WHERE id = ?').get(newId);
    logRoutingAudit({
      projectId,
      scope: 'project',
      provider: normProv,
      threadId: newId,
      lineageId,
      action: 'rotate_head',
      reason
    });
    return created;
  });
}

/**
 * Safely repairs legacy handoff:* rows whose workspace/project_id are NULL,
 * ONLY when inbound_handoffs unambiguously proves both project_id and target_workspace.
 */
export function backfillHandoffThreads({ db: explicitDb = null } = {}) {
  const db = explicitDb || getDatabase();
  ensureProjectLineageSchema(db);
  const candidates = db.prepare(`
    SELECT * FROM chat_threads
    WHERE id LIKE '%:handoff:%' AND (workspace IS NULL OR project_id IS NULL OR lineage_id IS NULL)
  `).all();

  let repaired = 0;
  let skipped = 0;

  for (const row of candidates) {
    const handoffId = row.task_id || String(row.id).split(':handoff:')[1] || '';
    if (!handoffId) { skipped++; continue; }
    const ho = db.prepare('SELECT * FROM inbound_handoffs WHERE id = ?').get(handoffId);
    if (!ho || !ho.project_id || !ho.target_workspace || !ho.chat_url) {
      skipped++;
      continue;
    }

    const normProv = ho.provider === 'gemini' ? 'gemini' : 'claude';
    const normWs = normalizeWorkspacePath(ho.target_workspace);
    const activeHead = db.prepare(`
      SELECT id, lineage_id FROM chat_threads
      WHERE project_id = ? AND provider = ? AND COALESCE(role, 'author') = 'author'
        AND status = 'ACTIVE' AND lineage_id IS NOT NULL
      LIMIT 1
    `).get(ho.project_id, normProv);

    const now = Math.floor(Date.now() / 1000);
    if (activeHead && activeHead.id !== row.id) {
      // Keep the existing active head intact; link the legacy row as retired history
      db.prepare(`
        UPDATE chat_threads
        SET workspace = COALESCE(workspace, ?),
            provider = COALESCE(provider, ?),
            role = COALESCE(role, 'author'),
            project_id = ?,
            lineage_id = ?,
            status = 'RETIRED',
            state = 'retired',
            retired_reason = COALESCE(retired_reason, 'backfill_superseded'),
            updated_at = ?
        WHERE id = ?
      `).run(normWs, normProv, ho.project_id, activeHead.lineage_id, now, row.id);
    } else {
      db.prepare(`
        UPDATE chat_threads
        SET workspace = ?,
            provider = ?,
            role = 'author',
            project_id = ?,
            lineage_id = COALESCE(lineage_id, ?),
            rotation_reason = COALESCE(rotation_reason, 'backfill_from_handoff'),
            updated_at = ?
        WHERE id = ?
      `).run(normWs, normProv, ho.project_id, generateId('lin'), now, row.id);
    }
    repaired++;
  }

  return { repaired, skipped, scanned: candidates.length };
}

function hasForeignProjectRef(contextItems = [], expectedProjectId = null) {
  if (!Array.isArray(contextItems)) return false;
  for (const item of contextItems) {
    if (!item || typeof item !== 'object') continue;
    const itemProj = item.projectId || item.project_id || null;
    if (!itemProj) continue;
    if (!expectedProjectId || itemProj !== expectedProjectId) {
      return itemProj;
    }
  }
  return false;
}

function lookupProjectByName(name) {
  if (!name) return null;
  try {
    const db = getDatabase();
    const target = String(name).trim().toLowerCase();
    const rows = db.prepare('SELECT id, name, repository_path FROM projects').all();
    return rows.find(r => String(r.name || '').trim().toLowerCase() === target) || null;
  } catch {
    return null;
  }
}

/**
 * Deterministic fail-closed scope router (never uses an LLM to guess project vs generic).
 */
export function resolveProjectScope({
  scope = null,
  ephemeral = null,
  workspaceRoot = null,
  projectName = null,
  projectId = null,
  question = '',
  contextItems = []
} = {}) {
  const explicitScope = scope ? String(scope).toLowerCase() : null;
  const wsIdentity = workspaceRoot ? readProjectIdentity(workspaceRoot) : null;
  const namedProject = projectName ? lookupProjectByName(projectName) : null;

  // 1) Explicit generic / ephemeral must contain zero project references
  if (explicitScope === 'generic' || ephemeral === true) {
    if (projectId || hasForeignProjectRef(contextItems, null) || (projectName && namedProject)) {
      return {
        scope: 'abstain',
        blocked: true,
        ephemeral: true,
        projectId: null,
        reason: 'generic_with_project_context'
      };
    }
    return {
      scope: 'generic',
      blocked: false,
      ephemeral: true,
      projectId: null,
      workspaceRoot: workspaceRoot ? path.resolve(workspaceRoot) : null,
      reason: 'explicit_generic'
    };
  }

  // 2) Detect mismatch between requested projectId/projectName and workspace identity
  if (wsIdentity) {
    if (projectId && projectId !== wsIdentity.projectId) {
      return {
        scope: 'abstain',
        blocked: true,
        ephemeral: false,
        projectId: null,
        workspaceProjectId: wsIdentity.projectId,
        requestedProject: projectId,
        reason: 'project_workspace_mismatch'
      };
    }
    if (projectName) {
      const wsNameNorm = String(wsIdentity.name || '').trim().toLowerCase();
      const reqNameNorm = String(projectName).trim().toLowerCase();
      const nameMatchesId = namedProject && namedProject.id === wsIdentity.projectId;
      if (reqNameNorm !== wsNameNorm && !nameMatchesId) {
        return {
          scope: 'abstain',
          blocked: true,
          ephemeral: false,
          projectId: null,
          workspaceProjectId: wsIdentity.projectId,
          requestedProject: projectName,
          reason: 'project_workspace_mismatch'
        };
      }
    }
    return {
      scope: 'project',
      blocked: false,
      ephemeral: false,
      projectId: wsIdentity.projectId,
      projectName: wsIdentity.name,
      workspaceRoot: wsIdentity.workspaceRoot,
      reason: 'workspace_project_default'
    };
  }

  // 3) Explicit project scope or projectId without workspace identity
  if (explicitScope === 'project' || projectId) {
    const resolvedId = projectId || namedProject?.id || null;
    if (!resolvedId) {
      return {
        scope: 'abstain',
        blocked: true,
        ephemeral: false,
        projectId: null,
        reason: 'missing_project_identity'
      };
    }
    return {
      scope: 'project',
      blocked: false,
      ephemeral: false,
      projectId: resolvedId,
      projectName: namedProject?.name || projectName || null,
      workspaceRoot: workspaceRoot ? path.resolve(workspaceRoot) : (namedProject?.repository_path || null),
      reason: 'explicit_project'
    };
  }

  // 4) Recall/history questions without a project workspace abstain rather than guessing another chat
  if (RECALL_QUESTION_RE.test(String(question || ''))) {
    return {
      scope: 'abstain',
      blocked: true,
      ephemeral: false,
      projectId: null,
      reason: 'recall_without_project'
    };
  }

  return {
    scope: 'generic',
    blocked: false,
    ephemeral: true,
    projectId: null,
    workspaceRoot: workspaceRoot ? path.resolve(workspaceRoot) : null,
    reason: 'no_project_workspace'
  };
}

function makeRoutingError(reason, message) {
  const err = new Error(`${reason}: ${message}`);
  err.code = 'PROJECT_ROUTING_BLOCKED';
  err.reason = reason;
  return err;
}

/**
 * Hard pre-dispatch guardrail preventing cross-project leakage, retired-thread reuse,
 * generic/project mixing, and mismatched account dispatches.
 */
export function assertProjectRoutingGuard({
  scope,
  projectId = null,
  provider = 'claude',
  role = 'author',
  thread = null,
  contextItems = [],
  accountAlias = null,
  expectedAccountAlias = null,
  requireActiveHead = true,
  allowPendingSeed = false
} = {}) {
  const normScope = String(scope || '').toLowerCase();
  if (normScope === 'abstain') {
    throw makeRoutingError('routing_abstained', 'Scope resolution abstained; refusing to guess target chat.');
  }

  if (normScope === 'generic') {
    if (projectId || hasForeignProjectRef(contextItems, null)) {
      throw makeRoutingError('generic_with_project_context', 'Generic/ephemeral calls cannot include projectId or project context.');
    }
    return true;
  }

  if (normScope !== 'project') {
    throw makeRoutingError('invalid_scope', `Unsupported routing scope "${scope}".`);
  }
  if (!projectId) {
    throw makeRoutingError('missing_project_id', 'Project-scoped calls require a resolved projectId.');
  }

  const foreignItem = hasForeignProjectRef(contextItems, projectId);
  if (foreignItem) {
    throw makeRoutingError('foreign_context_item', `Context item belongs to project "${foreignItem}", expected "${projectId}".`);
  }

  const normProv = String(provider || 'claude').toLowerCase() === 'gemini' ? 'gemini' : 'claude';
  const normRole = String(role || 'author').toLowerCase();

  if (thread) {
    if (thread.project_id && thread.project_id !== projectId) {
      throw makeRoutingError('cross_project_thread', `Thread ${thread.id} belongs to project "${thread.project_id}", not "${projectId}".`);
    }
    if (thread.status !== 'ACTIVE') {
      throw makeRoutingError('retired_thread', `Thread ${thread.id} is ${thread.status} and cannot receive new prompts.`);
    }
    if (thread.provider && thread.provider !== normProv) {
      throw makeRoutingError('provider_mismatch', `Thread ${thread.id} uses provider "${thread.provider}", expected "${normProv}".`);
    }
    if (!thread.chat_url && !(allowPendingSeed && thread.state === 'pending_seed')) {
      throw makeRoutingError('missing_chat_url', `Thread ${thread.id} has no live chat_url.`);
    }
    if (requireActiveHead) {
      const head = getActiveLineageHead(projectId, normProv, normRole);
      if (head && head.id !== thread.id) {
        throw makeRoutingError('stale_thread_head', `Thread ${thread.id} is not the active lineage head (${head.id}).`);
      }
    }
  }

  if (expectedAccountAlias && accountAlias && expectedAccountAlias !== accountAlias) {
    throw makeRoutingError('account_mismatch', `Active account "${accountAlias}" does not match expected "${expectedAccountAlias}".`);
  }

  return true;
}

/**
 * Records a decision in project_decisions. Supersedes prior decision cleanly without deleting history.
 */
export function recordProjectDecision({
  projectId,
  text,
  slot = null,
  status = 'proposed',
  sourceHandoffId = null,
  sourceThreadId = null,
  sourceQuote = null,
  supersedesId = null
} = {}) {
  if (!projectId) throw new Error('projectId is required');
  const cleanText = String(text || '').trim();
  if (!cleanText) throw new Error('decision text is required');
  const normStatus = String(status || 'proposed').toLowerCase();
  if (!VALID_DECISION_STATUSES.has(normStatus)) {
    throw new Error(`Invalid decision status: ${status}`);
  }

  const db = getDatabase();
  ensureProjectLineageSchema(db);
  const now = Math.floor(Date.now() / 1000);
  const id = generateId('dec');

  return transaction(() => {
    if (supersedesId) {
      const prev = db.prepare('SELECT id, project_id FROM project_decisions WHERE id = ?').get(supersedesId);
      if (!prev || prev.project_id !== projectId) {
        throw new Error(`Cannot supersede unknown or cross-project decision "${supersedesId}".`);
      }
      db.prepare("UPDATE project_decisions SET status = 'superseded', updated_at = ? WHERE id = ?").run(now, supersedesId);
    }

    db.prepare(`
      INSERT INTO project_decisions (
        id, project_id, slot, text, status, source_handoff_id,
        source_thread_id, source_quote, supersedes_id, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(id, projectId, slot || null, cleanText, normStatus, sourceHandoffId || null, sourceThreadId || null, sourceQuote || null, supersedesId || null, now, now);

    return db.prepare('SELECT * FROM project_decisions WHERE id = ?').get(id);
  });
}

export function getProjectDecisions(projectId, { status = null, activeOnly = false } = {}) {
  if (!projectId) return [];
  const db = getDatabase();
  ensureProjectLineageSchema(db);
  const clauses = ['project_id = ?'];
  const params = [projectId];
  if (status) {
    clauses.push('status = ?');
    params.push(String(status).toLowerCase());
  } else if (activeOnly) {
    clauses.push("status IN ('accepted', 'proposed')");
  }
  return db.prepare(`
    SELECT * FROM project_decisions
    WHERE ${clauses.join(' AND ')}
    ORDER BY created_at ASC, rowid ASC
  `).all(...params);
}

/**
 * Extracts passive candidate decisions from an imported transcript and stages them as 'proposed'.
 */
export function stageProposedDecisionsFromTranscript({ projectId, handoffId = null, threadId = null, transcript = [] } = {}) {
  if (!projectId || !Array.isArray(transcript) || transcript.length === 0) return [];
  const staged = [];
  const seen = new Set();
  for (const turn of transcript) {
    const body = String(turn?.text || '');
    DECISION_LINE_RE.lastIndex = 0;
    let m;
    while ((m = DECISION_LINE_RE.exec(body)) !== null) {
      const text = String(m[1] || '').replace(/[.;,\s]+$/, '').trim();
      const key = text.toLowerCase();
      if (text.length < 8 || seen.has(key)) continue;
      seen.add(key);
      staged.push(recordProjectDecision({
        projectId,
        text,
        status: 'proposed',
        sourceHandoffId: handoffId,
        sourceThreadId: threadId,
        sourceQuote: m[0].trim().slice(0, 240)
      }));
      if (staged.length >= 12) return staged;
    }
  }
  return staged;
}

/**
 * Answers project recall questions strictly from recorded project_decisions.
 * Never fabricates missing history: returns "not recorded" when no entry matches.
 */
export function answerProjectRecall(projectId, query = '') {
  const decisions = getProjectDecisions(projectId, { activeOnly: true });
  const tokens = String(query || '')
    .toLowerCase()
    .split(/[^a-z0-9_]+/)
    .filter(t => t.length >= 3);

  const matched = tokens.length === 0
    ? decisions
    : decisions.filter(d => {
        const hay = `${d.slot || ''} ${d.text || ''} ${d.source_quote || ''}`.toLowerCase();
        return tokens.some(tok => hay.includes(tok));
      });

  if (matched.length === 0) {
    return { found: false, message: 'not recorded', decisions: [], citationIds: [] };
  }

  // Prefer accepted over proposed when ranking citations
  matched.sort((a, b) => (a.status === 'accepted' ? 0 : 1) - (b.status === 'accepted' ? 0 : 1));
  return {
    found: true,
    decisions: matched,
    citationIds: matched.map(d => d.id),
    statusLabel: matched.some(d => d.status === 'accepted') ? 'accepted' : 'proposed_unverified'
  };
}

/**
 * Detects drift between local repo files and accepted project decisions.
 * Local repo wins for current code state; accepted decisions remain intent owner.
 */
export function detectRepoDecisionDrift({ projectId, workspaceRoot, checks = [] } = {}) {
  if (!projectId || !workspaceRoot || !Array.isArray(checks) || checks.length === 0) {
    return { hasDrift: false, conflicts: [] };
  }
  const resolvedRoot = path.resolve(workspaceRoot);
  const decisions = getProjectDecisions(projectId, { status: 'accepted' });
  const byId = new Map(decisions.map(d => [d.id, d]));
  const conflicts = [];

  for (const check of checks) {
    if (!check || !check.filePath || !check.decisionId) continue;
    const dec = byId.get(check.decisionId);
    if (!dec) continue; // Only active accepted decisions trigger drift alerts
    const absPath = path.resolve(resolvedRoot, check.filePath);
    const relPath = path.relative(resolvedRoot, absPath);
    if (!relPath || relPath.startsWith('..') || path.isAbsolute(relPath)) continue;

    if (!fs.existsSync(absPath)) {
      conflicts.push({
        decisionId: dec.id,
        decisionText: dec.text,
        threadId: dec.source_thread_id || null,
        filePath: check.filePath,
        repoState: 'file_missing',
        winner: 'local_repo_for_code_state',
        intentOwner: 'accepted_decision',
        actionRequired: 'ask_user_before_updating_handoff'
      });
      continue;
    }

    const content = fs.readFileSync(absPath, 'utf-8');
    const regex = check.pattern instanceof RegExp
      ? check.pattern
      : new RegExp(String(check.pattern || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
    const matches = regex.test(content);
    const drifted = check.negate ? matches : !matches;
    if (drifted) {
      conflicts.push({
        decisionId: dec.id,
        decisionText: dec.text,
        threadId: dec.source_thread_id || null,
        filePath: check.filePath,
        repoState: content.trim().slice(0, 180),
        winner: 'local_repo_for_code_state',
        intentOwner: 'accepted_decision',
        actionRequired: 'ask_user_before_updating_handoff'
      });
    }
  }

  return { hasDrift: conflicts.length > 0, conflicts };
}

/**
 * Builds a lossless XML v2 continuation brief for a linked successor chat,
 * reusing compileClaudeConversationFast and including active accepted decisions.
 */
export function buildSuccessorSeedBrief({ projectId, priorTranscript = [], priorText = '', title = 'Project Continuation' } = {}) {
  const accepted = projectId ? getProjectDecisions(projectId, { status: 'accepted' }) : [];
  const turns = Array.isArray(priorTranscript) && priorTranscript.length > 0
    ? priorTranscript.map(t => ({ role: t.role === 'user' ? 'user' : 'assistant', text: String(t.text || '') }))
    : (priorText ? [{ role: 'assistant', text: String(priorText) }] : []);

  if (accepted.length > 0) {
    const ledgerLines = accepted.map(d => `Decision [${d.id}]${d.slot ? ` (${d.slot})` : ''}: ${d.text}`).join('\n');
    turns.unshift({ role: 'user', text: `Accepted project decisions to preserve:\n${ledgerLines}` });
  }

  const compiled = compileClaudeConversationFast({ title, turns });
  const xml = compiled.text || compiled.handoff || String(compiled);
  return {
    xml,
    sha256: computeHandoffSha256(xml),
    acceptedDecisionIds: accepted.map(d => d.id)
  };
}

export default {
  ensureProjectLineageSchema,
  computeHandoffSha256,
  readProjectIdentity,
  ensureProjectIdentity,
  getActiveLineageHead,
  getLineageChain,
  bindProjectChatHead,
  rotateProjectChatHead,
  backfillHandoffThreads,
  resolveProjectScope,
  assertProjectRoutingGuard,
  recordProjectDecision,
  getProjectDecisions,
  stageProposedDecisionsFromTranscript,
  answerProjectRecall,
  detectRepoDecisionDrift,
  buildSuccessorSeedBrief,
  logRoutingAudit
};
