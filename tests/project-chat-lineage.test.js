import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { initDatabase, closeDatabase, getDatabase } from '../src/storage/db.js';
import { recordThreadTurn } from '../src/storage/threads.js';
import { createInboundHandoff } from '../src/core/reverse-handoff.js';
import { runTask } from '../src/core/orchestrator.js';
import {
  ensureProjectIdentity,
  readProjectIdentity,
  bindProjectChatHead,
  rotateProjectChatHead,
  getActiveLineageHead,
  getLineageChain,
  backfillHandoffThreads,
  resolveProjectScope,
  assertProjectRoutingGuard,
  recordProjectDecision,
  getProjectDecisions,
  answerProjectRecall,
  detectRepoDecisionDrift,
  buildSuccessorSeedBrief
} from '../src/storage/project-lineage.js';

function makeTempEnv(t) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bk-lineage-'));
  const dbPath = path.join(tmpDir, 'state.db');
  const wsDir = path.join(tmpDir, 'my-proj');
  fs.mkdirSync(wsDir, { recursive: true });
  initDatabase(dbPath);
  t.after(() => {
    closeDatabase();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });
  return { tmpDir, dbPath, wsDir };
}

test('ensureProjectIdentity mints stable UUID surviving folder rename', (t) => {
  const { tmpDir, wsDir } = makeTempEnv(t);
  const first = ensureProjectIdentity(wsDir, { projectName: 'Alpha' });
  assert.ok(first.projectId && first.projectId.startsWith('proj_'));
  assert.ok(fs.existsSync(path.join(wsDir, '.agent-state', 'project.json')));

  // Simulate moving/renaming the project folder
  const renamedDir = path.join(tmpDir, 'alpha-renamed');
  fs.renameSync(wsDir, renamedDir);

  const afterRename = ensureProjectIdentity(renamedDir, { projectName: 'Alpha' });
  assert.strictEqual(afterRename.projectId, first.projectId);
  const ro = readProjectIdentity(renamedDir);
  assert.strictEqual(ro.projectId, first.projectId);
});

test('reverse-handoff binds imported chatUrl with workspace, role, provider, project_id, lineage_id, and sha256', (t) => {
  const { wsDir } = makeTempEnv(t);
  const res = createInboundHandoff({
    provider: 'claude',
    chatUrl: 'https://claude.ai/chat/11111111-2222-3333-4444-555555555555',
    transcript: [
      { role: 'user', text: 'Let us use SQLite WAL mode for project storage.' },
      { role: 'assistant', text: 'Agreed. Decision: use SQLite WAL mode and keep API responses under 200ms.' }
    ],
    isNewProject: false,
    projectName: 'MyProj',
    targetWorkspace: wsDir
  });

  assert.strictEqual(res.ok, true);
  assert.ok(res.projectId);
  assert.ok(res.handoffSha256 && res.handoffSha256.length === 64);

  const head = getActiveLineageHead(res.projectId, 'claude', 'author');
  assert.ok(head, 'imported Claude chat must become the active lineage head');
  assert.strictEqual(head.chat_url, 'https://claude.ai/chat/11111111-2222-3333-4444-555555555555');
  assert.ok(head.workspace && head.workspace.length > 0, 'workspace must not be NULL');
  assert.strictEqual(head.provider, 'claude');
  assert.strictEqual(head.role, 'author');
  assert.strictEqual(head.project_id, res.projectId);
  assert.ok(head.lineage_id);
  assert.strictEqual(head.handoff_sha256, res.handoffSha256);

  // Imported decisions land as proposed (passive data, not auto-accepted)
  const decisions = getProjectDecisions(res.projectId);
  assert.ok(decisions.length >= 1, 'at least one proposed decision should be staged from transcript');
  assert.ok(decisions.every(d => d.status === 'proposed'));
});

test('backfillHandoffThreads repairs legacy workspace=NULL handoff rows only when unambiguously proven', (t) => {
  const { wsDir } = makeTempEnv(t);
  const db = getDatabase();
  const ident = ensureProjectIdentity(wsDir, { projectName: 'LegacyProj' });
  const now = Math.floor(Date.now() / 1000);
  const url = 'https://claude.ai/chat/aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';

  // Insert legacy inbound_handoff + legacy thread row with workspace=NULL
  db.prepare(`
    INSERT INTO inbound_handoffs (id, project_id, project_name, target_workspace, is_new_project, provider, chat_url, is_ephemeral_source, title, transcript_json, summary, status, created_at, updated_at)
    VALUES ('handoff_legacy_1', ?, 'LegacyProj', ?, 0, 'claude', ?, 0, 'Legacy', '[]', 'Legacy sum', 'READY_FOR_ANTIGRAVITY', ?, ?)
  `).run(ident.projectId, wsDir, url, now, now);

  recordThreadTurn('claude:handoff:handoff_legacy_1', 'handoff_legacy_1', url);

  // Also insert an unprovable orphan row (no matching inbound_handoffs record)
  recordThreadTurn('claude:handoff:handoff_orphan_999', 'handoff_orphan_999', 'https://claude.ai/chat/99999999-9999-9999-9999-999999999999');

  const stats = backfillHandoffThreads();
  assert.strictEqual(stats.repaired, 1);
  assert.strictEqual(stats.skipped, 1);

  const repairedHead = getActiveLineageHead(ident.projectId, 'claude', 'author');
  assert.ok(repairedHead);
  assert.strictEqual(repairedHead.chat_url, url);

  const orphan = db.prepare('SELECT workspace, project_id FROM chat_threads WHERE id = ?').get('claude:handoff:handoff_orphan_999');
  assert.strictEqual(orphan.workspace, null);
  assert.strictEqual(orphan.project_id, null);
});

test('single active head enforced and rotateProjectChatHead links successor atomically', (t) => {
  const { wsDir } = makeTempEnv(t);
  const { projectId } = ensureProjectIdentity(wsDir, { projectName: 'ChainProj' });

  const h1 = bindProjectChatHead({
    projectId,
    provider: 'claude',
    role: 'author',
    workspaceRoot: wsDir,
    chatUrl: 'https://claude.ai/chat/head-1',
    accountAlias: 'main',
    handoffSha256: 'abc123'
  });
  assert.strictEqual(h1.status, 'ACTIVE');

  const h2 = rotateProjectChatHead({
    projectId,
    provider: 'claude',
    role: 'author',
    newChatUrl: 'https://claude.ai/chat/head-2',
    reason: 'account_exhausted',
    accountAlias: 'backup',
    handoffSha256: 'def456',
    workspaceRoot: wsDir
  });
  assert.strictEqual(h2.status, 'ACTIVE');
  assert.strictEqual(h2.parent_thread_id, h1.id);
  assert.strictEqual(h2.lineage_id, h1.lineage_id);
  assert.strictEqual(h2.rotation_reason, 'account_exhausted');
  assert.strictEqual(h2.account_alias, 'backup');

  const db = getDatabase();
  const activeCount = db.prepare(`
    SELECT COUNT(*) AS cnt FROM chat_threads
    WHERE project_id = ? AND provider = 'claude' AND COALESCE(role,'author') = 'author'
      AND status = 'ACTIVE' AND lineage_id IS NOT NULL
  `).get(projectId).cnt;
  assert.strictEqual(Number(activeCount), 1);

  const oldRow = db.prepare('SELECT status, retired_reason FROM chat_threads WHERE id = ?').get(h1.id);
  assert.strictEqual(oldRow.status, 'RETIRED');
  assert.strictEqual(oldRow.retired_reason, 'account_exhausted');

  const chain = getLineageChain(projectId, 'claude', 'author');
  assert.strictEqual(chain.length, 2);
  assert.strictEqual(chain[0].id, h1.id);
  assert.strictEqual(chain[1].id, h2.id);
});

test('resolveProjectScope and assertProjectRoutingGuard fail closed', (t) => {
  const { tmpDir, wsDir } = makeTempEnv(t);
  const otherWs = path.join(tmpDir, 'other-proj');
  fs.mkdirSync(otherWs, { recursive: true });
  const projA = ensureProjectIdentity(wsDir, { projectName: 'ProjectA' });
  const projB = ensureProjectIdentity(otherWs, { projectName: 'ProjectB' });

  // Inside project defaults to canonical project scope
  const s1 = resolveProjectScope({ workspaceRoot: wsDir, question: 'How does auth work?' });
  assert.strictEqual(s1.scope, 'project');
  assert.strictEqual(s1.projectId, projA.projectId);
  assert.strictEqual(s1.ephemeral, false);

  // Explicit generic with zero project context succeeds as ephemeral
  const s2 = resolveProjectScope({ scope: 'generic', workspaceRoot: wsDir, question: 'Explain TCP three-way handshake' });
  assert.strictEqual(s2.scope, 'generic');
  assert.strictEqual(s2.ephemeral, true);
  assert.strictEqual(s2.projectId, null);

  // Explicit generic WITH projectId or project context is blocked (abstain)
  const s3 = resolveProjectScope({ scope: 'generic', projectId: projA.projectId, question: 'Generic?' });
  assert.strictEqual(s3.scope, 'abstain');
  assert.strictEqual(s3.blocked, true);

  const s4 = resolveProjectScope({
    scope: 'generic',
    contextItems: [{ projectId: projA.projectId, text: 'secret' }],
    question: 'Explain'
  });
  assert.strictEqual(s4.scope, 'abstain');
  assert.strictEqual(s4.blocked, true);

  // Mismatched projectName vs workspace abstains
  const s5 = resolveProjectScope({ workspaceRoot: wsDir, projectName: 'ProjectB', question: 'Check route' });
  assert.strictEqual(s5.scope, 'abstain');
  assert.strictEqual(s5.reason, 'project_workspace_mismatch');

  // Recall question with no workspace abstains
  const s6 = resolveProjectScope({ workspaceRoot: null, question: 'What did we decide in the previous chat?' });
  assert.strictEqual(s6.scope, 'abstain');
  assert.strictEqual(s6.reason, 'recall_without_project');

  // Guard rejects retired thread, cross-project thread, foreign context item, and account mismatch
  const headA1 = bindProjectChatHead({
    projectId: projA.projectId,
    provider: 'claude',
    role: 'author',
    workspaceRoot: wsDir,
    chatUrl: 'https://claude.ai/chat/a-1',
    accountAlias: 'main'
  });
  const headA2 = rotateProjectChatHead({
    projectId: projA.projectId,
    provider: 'claude',
    role: 'author',
    newChatUrl: 'https://claude.ai/chat/a-2',
    reason: 'full',
    workspaceRoot: wsDir,
    accountAlias: 'main'
  });
  const retiredA1 = getDatabase().prepare('SELECT * FROM chat_threads WHERE id = ?').get(headA1.id);

  assert.throws(() => assertProjectRoutingGuard({
    scope: 'project',
    projectId: projA.projectId,
    provider: 'claude',
    role: 'author',
    thread: retiredA1
  }), /retired_thread/);

  assert.throws(() => assertProjectRoutingGuard({
    scope: 'project',
    projectId: projB.projectId,
    provider: 'claude',
    role: 'author',
    thread: headA2
  }), /cross_project_thread/);

  assert.throws(() => assertProjectRoutingGuard({
    scope: 'project',
    projectId: projA.projectId,
    provider: 'claude',
    role: 'author',
    thread: headA2,
    contextItems: [{ project_id: projB.projectId, text: 'leak' }]
  }), /foreign_context_item/);

  assert.throws(() => assertProjectRoutingGuard({
    scope: 'project',
    projectId: projA.projectId,
    provider: 'claude',
    role: 'author',
    thread: headA2,
    accountAlias: 'backup',
    expectedAccountAlias: 'main'
  }), /account_mismatch/);

  assert.throws(() => assertProjectRoutingGuard({
    scope: 'generic',
    projectId: projA.projectId
  }), /generic_with_project_context/);

  // Valid active head passes cleanly
  assert.strictEqual(assertProjectRoutingGuard({
    scope: 'project',
    projectId: projA.projectId,
    provider: 'claude',
    role: 'author',
    thread: headA2
  }), true);
});

test('project_decisions enforces supersession history, grounded recall, and repo-wins drift detection', (t) => {
  const { wsDir } = makeTempEnv(t);
  const { projectId } = ensureProjectIdentity(wsDir, { projectName: 'DriftProj' });

  const d1 = recordProjectDecision({
    projectId,
    slot: 'db_engine',
    text: 'Use MySQL for operational storage',
    status: 'accepted',
    sourceThreadId: 'claude:t1',
    sourceQuote: 'We will use MySQL'
  });
  const d2 = recordProjectDecision({
    projectId,
    slot: 'db_engine',
    text: 'Use SQLite WAL mode for operational storage',
    status: 'accepted',
    supersedesId: d1.id,
    sourceThreadId: 'claude:t2',
    sourceQuote: 'Switch to SQLite WAL mode'
  });

  const all = getProjectDecisions(projectId);
  assert.strictEqual(all.length, 2);
  assert.strictEqual(all.find(d => d.id === d1.id).status, 'superseded');
  assert.strictEqual(all.find(d => d.id === d2.id).supersedes_id, d1.id);

  const hit = answerProjectRecall(projectId, 'SQLite');
  assert.strictEqual(hit.found, true);
  assert.ok(hit.citationIds.includes(d2.id));

  const miss = answerProjectRecall(projectId, 'Kubernetes ingress controller');
  assert.strictEqual(miss.found, false);
  assert.strictEqual(miss.message, 'not recorded');

  // Repo file contradicts accepted decision d2 -> repo wins for code state, drift flagged
  fs.writeFileSync(path.join(wsDir, 'db.js'), 'export const engine = "postgres";\n', 'utf-8');
  const drift = detectRepoDecisionDrift({
    projectId,
    workspaceRoot: wsDir,
    checks: [{ filePath: 'db.js', pattern: 'sqlite', decisionId: d2.id }]
  });
  assert.strictEqual(drift.hasDrift, true);
  assert.strictEqual(drift.conflicts.length, 1);
  assert.strictEqual(drift.conflicts[0].decisionId, d2.id);
  assert.strictEqual(drift.conflicts[0].filePath, 'db.js');
  assert.strictEqual(drift.conflicts[0].winner, 'local_repo_for_code_state');
  assert.strictEqual(drift.conflicts[0].actionRequired, 'ask_user_before_updating_handoff');
});

test('runTask abstains on scope mismatch and auto-continues exhausted canonical head with XML v2 brief', async (t) => {
  const { wsDir } = makeTempEnv(t);
  const { projectId } = ensureProjectIdentity(wsDir, { projectName: 'RouteProj' });
  const head1 = bindProjectChatHead({
    projectId,
    provider: 'claude',
    role: 'author',
    workspaceRoot: wsDir,
    chatUrl: 'https://claude.ai/chat/origin-head',
    accountAlias: 'main'
  });

  // 1) Mismatched projectName fails closed without calling dispatch
  let called = 0;
  const blocked = await runTask({
    question: 'Check login handler',
    repoRoot: wsDir,
    projectName: 'TotallyOtherProject',
    provider: 'claude',
    mode: 'analysis',
    ensureDaemonFn: async () => ({ running: true }),
    askFn: async () => { called++; return { success: true, responseText: 'should not run' }; }
  });
  assert.strictEqual(blocked.ok, false);
  assert.strictEqual(blocked.blocked, true);
  assert.strictEqual(blocked.status, 'ROUTING_ABSTAINED');
  assert.strictEqual(called, 0);

  // 2) Record an accepted decision so successor brief carries it
  recordProjectDecision({
    projectId,
    slot: 'auth',
    text: 'Keep session cookie SameSite=Lax',
    status: 'accepted',
    sourceThreadId: head1.id
  });
  const brief = buildSuccessorSeedBrief({
    projectId,
    priorTranscript: [
      { role: 'user', text: 'Keep session cookie SameSite=Lax for login.' },
      { role: 'assistant', text: 'Confirmed. Keeping SameSite=Lax and HttpOnly enabled.' }
    ]
  });
  assert.ok(brief.xml.includes('<handoff v="2">'));
  assert.ok(brief.xml.includes('SameSite=Lax'));

  // 3) Exhausted canonical head triggers auto-continuation into linked successor chat
  let dispatchPayload = null;
  const res = await runTask({
    question: 'Continue implementing auth checks',
    repoRoot: wsDir,
    provider: 'claude',
    mode: 'analysis',
    headExhausted: true,
    ensureDaemonFn: async () => ({ running: true }),
    askFn: async (payload) => {
      dispatchPayload = payload;
      return {
        success: true,
        status: 'DONE',
        provider: 'claude',
        consultationId: 'consult_succ_1',
        chatUrl: 'https://claude.ai/chat/successor-head',
        responseText: 'Continuing auth checks with SameSite=Lax verified.'
      };
    }
  });

  assert.strictEqual(res.ok, true);
  assert.strictEqual(res.lineage.rotated, true);
  assert.strictEqual(res.lineage.parentThreadId, head1.id);
  assert.strictEqual(res.lineage.chatUrl, 'https://claude.ai/chat/successor-head');
  assert.ok(dispatchPayload.question.includes('<handoff v="2">'));

  const newHead = getActiveLineageHead(projectId, 'claude', 'author');
  assert.strictEqual(newHead.chat_url, 'https://claude.ai/chat/successor-head');
  assert.strictEqual(newHead.parent_thread_id, head1.id);
});
