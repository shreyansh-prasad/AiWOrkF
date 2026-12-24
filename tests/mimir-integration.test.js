import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { DatabaseSync } from 'node:sqlite';
import { initDatabase, closeDatabase, getDatabase } from '../src/storage/db.js';
import {
  scrub,
  errorLine,
  isRealToolError,
  failureSignature,
  normalizeGitRemote,
  projectOf,
  isFixAfter
} from '../src/storage/failure-text.js';
import {
  recordExperience,
  recordFailureEpisode,
  retrieveRelevantEpisodes,
  lookupBySignature,
  betaLowerBound,
  recommendAction,
  supersedeEpisode,
  linkFixedByForRun,
  formatAttemptsForMcp
} from '../src/storage/fts.js';
import {
  backfillFromConsultations,
  backfillFromClaudeCodeLogs
} from '../src/storage/experience-backfill.js';
import { ensureProjectIdentity } from '../src/storage/project-lineage.js';
import { runTask } from '../src/core/orchestrator.js';
import AntigravityMCPServer from '../src/mcp/antigravity-server.js';

function withTempDb(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bk-mimir-'));
  const dbPath = path.join(dir, 'test.db');
  initDatabase(dbPath);
  t.after(() => {
    closeDatabase();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return { dir, dbPath };
}

test('failure-text: scrub masks JSON keys, cookies, query tokens, bare JWTs, and key prefixes', () => {
  const raw = [
    'Authorization: Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjMifQ.abcdef1234567890',
    '{"apiKey":"super-secret-value","nested":{"api_key":"nested-secret"}}',
    'escaped \\"token\\":\\"esc-tok-123\\"',
    'https://user:myPass123@example.com/api?token=qtok999&api_key=qk888&ok=1',
    'Cookie: __Secure-1PSID=veryLongCookieValue12345; sessionKey=sk-ant-sid01-abcdef1234567890123456',
    'bare jwt eyJhbGciOiJSUzI1NiJ9.eyJpc3MiOiJ0ZXN0In0.sigValueXYZ123',
    'ghp_123456789012345678901234567890 AKIA1234567890ABCDEF AIza12345678901234567890123456789012345'
  ].join('\n');
  const out = scrub(raw);
  for (const leak of [
    'super-secret-value',
    'nested-secret',
    'esc-tok-123',
    'myPass123',
    'qtok999',
    'qk888',
    'veryLongCookieValue12345',
    'sk-ant-sid01-abcdef1234567890123456',
    'sigValueXYZ123',
    'ghp_123456789012345678901234567890',
    'AKIA1234567890ABCDEF',
    'AIza12345678901234567890123456789012345'
  ]) {
    assert.ok(!out.includes(leak), `Secret leaked: ${leak}\nGot: ${out}`);
  }
  assert.ok(out.includes('ok=1'), 'Non-secret query param should stay readable');
});

test('failure-text: errorLine catches Windows/TS/npm/TAP errors and never drops verifier failures', () => {
  assert.match(errorLine("'rg' is not recognized as an internal or external command"), /not recognized/i);
  assert.match(errorLine('foo : CommandNotFoundException\nExit code 1'), /CommandNotFoundException/);
  assert.match(errorLine('src/a.ts(10,5): error TS2322: Type string is not assignable to number.'), /TS2322/);
  assert.match(errorLine('npm ERR! code ENOENT\nnpm ERR! syscall open'), /npm ERR!/);
  assert.match(errorLine('TAP version 13\nnot ok 2 - auth fails'), /not ok 2/);
  assert.match(errorLine('Traceback (most recent call last):\n  File "a.py", line 1\nKeyError: "x"'), /KeyError/);
  assert.strictEqual(errorLine('plain final line without keywords\nExit code 1', { alwaysFallback: true }), 'plain final line without keywords');
  assert.strictEqual(isRealToolError('Exit code 1'), false);
  assert.strictEqual(isRealToolError('Error: File has not been read yet'), false);
  assert.strictEqual(isRealToolError('fatal: not a git repository'), true);
});

test('failure-text: signature masks Windows paths/UUIDs/hex while preserving HTTP & TS/errno codes', () => {
  const s1 = failureSignature('Bash', 'cd C:\\Projects\\bk && node test.js --id=1', 'ENOENT C:\\Users\\Alice\\a.js 550e8400-e29b-41d4-a716-446655440000 deadbeef1234 HTTP 404');
  const s2 = failureSignature('Bash', 'node test.js --id=2', 'ENOENT C:/Users/Bob/b.js 11111111-2222-3333-4444-555555555555 cafebabe5678 HTTP 404');
  assert.strictEqual(s1.head, 'Bash node test.js');
  assert.strictEqual(s1.key, s2.key);
  assert.ok(s1.key.includes('404') && s1.key.includes('enoent'));

  const s429 = failureSignature('Bash', 'node test.js', 'HTTP 429 rate limited');
  const s500 = failureSignature('Bash', 'node test.js', 'HTTP 500 server error');
  assert.notStrictEqual(s429.key, s500.key);

  const sTs1 = failureSignature('Bash', 'tsc', 'error TS2322 bad type');
  const sTs2 = failureSignature('Bash', 'tsc', 'error TS2345 bad arg');
  assert.notStrictEqual(sTs1.key, sTs2.key);
});

test('failure-text: normalizeGitRemote, projectOf, and isFixAfter work across SSH/HTTPS/worktrees', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bk-git-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  assert.strictEqual(normalizeGitRemote('git@github.com:Org/Repo.git'), 'github.com/org/repo');
  assert.strictEqual(normalizeGitRemote('https://user:secret@github.com/Org/Repo.git'), 'github.com/org/repo');
  assert.strictEqual(normalizeGitRemote('C:\\local\\repo'), null);

  fs.mkdirSync(path.join(dir, '.git'), { recursive: true });
  fs.writeFileSync(path.join(dir, '.git', 'config'), '[remote "origin"]\n\turl = https://tok:abc@github.com/MyOrg/MyRepo.git\n', 'utf-8');
  assert.strictEqual(projectOf(dir), 'github.com/myorg/myrepo');

  assert.strictEqual(isFixAfter('Bash: node src/missing.js --flag', 'Error: Cannot find module missing.js', 'Bash: node src/real.js --flag', true), true);
  assert.strictEqual(isFixAfter('Bash: cat a.txt', 'ENOENT a.txt', 'Bash: ls -la', true), false);
  assert.strictEqual(isFixAfter('Bash: node src/missing.js', 'Cannot find module missing.js', 'Bash: node src/real.js', false), false);
});

test('fts: order-safe migration upgrades legacy error_episodes and rebuilds FTS5 triggers cleanly', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bk-mig-'));
  const dbPath = path.join(dir, 'legacy.db');
  t.after(() => {
    closeDatabase();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  // Create a pre-Mimir legacy schema with one existing row
  const legacy = new DatabaseSync(dbPath);
  legacy.exec(`
    CREATE TABLE error_episodes (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      workspace TEXT NOT NULL DEFAULT '',
      files_json TEXT NOT NULL DEFAULT '[]',
      files_text TEXT NOT NULL DEFAULT '',
      error_signature TEXT NOT NULL,
      root_cause TEXT NOT NULL,
      avoid_pattern TEXT NOT NULL,
      created_at INTEGER NOT NULL DEFAULT (unixepoch())
    );
    CREATE VIRTUAL TABLE episodes_fts USING fts5(files_text, error_signature, root_cause, avoid_pattern, content='error_episodes', content_rowid='id', tokenize='porter unicode61');
    INSERT INTO error_episodes (workspace, files_json, files_text, error_signature, root_cause, avoid_pattern)
    VALUES ('C:/projA', '["a.js"]', 'a.js', 'OLD_ERR', 'old cause', 'old avoid');
  `);
  legacy.close();

  initDatabase(dbPath);
  const db = getDatabase();
  const cols = new Set(db.prepare('PRAGMA table_info(error_episodes)').all().map(c => c.name));
  for (const c of ['project_id', 'git_remote', 'outcome', 'score', 'action', 'fixed_by', 'signature', 'source', 'call_key', 'run_id', 'superseded_by', 'repeat_count']) {
    assert.ok(cols.has(c), `Missing migrated column: ${c}`);
  }
  const ftsCols = new Set(db.prepare('PRAGMA table_info(episodes_fts)').all().map(c => c.name));
  assert.ok(ftsCols.has('action') && ftsCols.has('fixed_by'));

  const found = retrieveRelevantEpisodes({ query: 'OLD_ERR', workspace: 'C:/projA', limit: 3 });
  assert.strictEqual(found.length, 1);
  assert.strictEqual(found[0].errorSignature, 'OLD_ERR');
});

test('fts: fail-closed project isolation, call_key upsert without stale FTS, exact signature lookup, and fixed_by', (t) => {
  withTempDb(t);

  const fA = recordExperience({
    projectId: 'proj_A',
    gitRemote: 'github.com/org/a',
    workspace: 'C:/projA',
    files: ['src/auth.js'],
    action: 'npm test',
    outcome: 'failure',
    errorSignature: 'ERR_TOKEN_EXPIRED',
    rootCause: 'JWT expired',
    avoidPattern: 'Refresh token early',
    source: 'verifier',
    callKey: 'run1:a1',
    runId: 'run1'
  });
  // Upsert same call_key with updated action — must leave 1 row and zero stale FTS hit for 'oldword'
  const fAUp = recordExperience({
    projectId: 'proj_A',
    gitRemote: 'github.com/org/a',
    workspace: 'C:/projA',
    files: ['src/auth.js'],
    action: 'node --test auth',
    outcome: 'failure',
    errorSignature: 'ERR_TOKEN_EXPIRED',
    rootCause: 'JWT expired updated',
    avoidPattern: 'Refresh token 60s early',
    source: 'verifier',
    callKey: 'run1:a1',
    runId: 'run1'
  });
  assert.strictEqual(fA.id, fAUp.id);

  // Project B failure must never appear in Project A
  recordExperience({
    projectId: 'proj_B',
    gitRemote: 'github.com/org/b',
    workspace: 'C:/projB',
    files: ['src/auth.js'],
    action: 'pytest auth',
    outcome: 'failure',
    errorSignature: 'ERR_TOKEN_EXPIRED',
    rootCause: 'Project B secret issue',
    avoidPattern: 'Project B only lesson',
    source: 'verifier',
    callKey: 'runB:1',
    runId: 'runB'
  });

  // Fail closed when no projectId/gitRemote/workspace given
  assert.deepStrictEqual(retrieveRelevantEpisodes({ query: 'auth token', limit: 5 }), []);

  const hitsA = retrieveRelevantEpisodes({ projectId: 'proj_A', query: 'ERR_TOKEN_EXPIRED', limit: 5 });
  assert.strictEqual(hitsA.length, 1);
  assert.strictEqual(hitsA[0].projectId, 'proj_A');
  assert.ok(!hitsA.some(h => h.avoidPattern.includes('Project B')));

  const stale = retrieveRelevantEpisodes({ projectId: 'proj_A', query: 'npm', limit: 5 });
  assert.strictEqual(stale.length, 0, 'Updated call_key must not leave stale FTS token "npm"');

  // Exact signature lookup hits before BM25
  const bySig = lookupBySignature({ projectId: 'proj_A', signature: fAUp.signature });
  assert.strictEqual(bySig.length, 1);
  assert.strictEqual(bySig[0].id, fAUp.id);

  // Link fixed_by only within same run_id and when code changed
  assert.strictEqual(linkFixedByForRun({ projectId: 'proj_A', runId: 'other_run', fixedBy: 'bad fix', codeChanged: true }), 0);
  assert.strictEqual(linkFixedByForRun({ projectId: 'proj_A', runId: 'run1', fixedBy: 'flaky', codeChanged: false }), 0);
  assert.strictEqual(linkFixedByForRun({ projectId: 'proj_A', runId: 'run1', fixedBy: 'Add 60s skew buffer', codeChanged: true }), 1);

  const afterFix = retrieveRelevantEpisodes({ projectId: 'proj_A', query: 'skew buffer', limit: 5 });
  assert.strictEqual(afterFix.length, 1);
  assert.strictEqual(afterFix[0].fixedBy, 'Add 60s skew buffer');

  // Cycle guard on superseded_by
  assert.throws(() => supersedeEpisode(fAUp.id, fAUp.id), /itself/);
  const fA2 = recordExperience({
    projectId: 'proj_A',
    action: 'new approach',
    outcome: 'success',
    score: 1,
    source: 'verifier',
    callKey: 'run2:s1',
    runId: 'run2'
  });
  assert.strictEqual(supersedeEpisode(fAUp.id, fA2.id), true);
  assert.throws(() => supersedeEpisode(fA2.id, fAUp.id), /cycle/i);
  assert.strictEqual(retrieveRelevantEpisodes({ projectId: 'proj_A', query: 'ERR_TOKEN_EXPIRED', limit: 5 }).length, 0);
  assert.strictEqual(retrieveRelevantEpisodes({ projectId: 'proj_A', query: 'ERR_TOKEN_EXPIRED', limit: 5, includeSuperseded: true }).length, 1);
});

test('fts: Beta lower bound, zero-win gate, verifier-only weighting, decay, and terse MCP formatting', (t) => {
  withTempDb(t);

  assert.strictEqual(betaLowerBound(0, 5), 0);
  const c1 = betaLowerBound(1, 0);
  const c3 = betaLowerBound(3, 0);
  const c9 = betaLowerBound(9, 1);
  assert.ok(c1 > 0.15 && c1 < 0.35, `Expected ~0.23, got ${c1}`);
  assert.ok(c3 > 0.45 && c3 < 0.65, `Expected ~0.56, got ${c3}`);
  assert.ok(c9 > c1, '9/10 must beat lucky 1/1');

  const now = Math.floor(Date.now() / 1000);
  const old = now - 90 * 86400;

  // Backfill & MCP rows carry 0 Beta weight (even with 10 wins!)
  for (let i = 0; i < 10; i++) {
    recordExperience({
      projectId: 'proj_R',
      task: 'login latency slow',
      action: 'unverified backfill hack',
      outcome: 'success',
      source: 'backfill',
      callKey: `bf:${i}`
    });
    recordExperience({
      projectId: 'proj_R',
      task: 'login latency slow',
      action: 'unverified mcp claim',
      outcome: 'success',
      source: 'mcp',
      callKey: `mcp:${i}`
    });
  }
  // Failure-only action never recommended
  recordExperience({
    projectId: 'proj_R',
    task: 'login latency slow',
    action: 'bump pool size',
    outcome: 'failure',
    source: 'verifier',
    callKey: 'v:fail1'
  });
  assert.strictEqual(recommendAction({ projectId: 'proj_R', task: 'login latency slow' }), null);

  // Add 3 stale successes (90 days ago) vs 3 fresh successes (now)
  for (let i = 0; i < 3; i++) {
    recordExperience({
      projectId: 'proj_R',
      task: 'login latency slow',
      action: 'stale cache fix',
      outcome: 'success',
      source: 'verifier',
      createdAt: old,
      callKey: `v:stale:${i}`
    });
    recordExperience({
      projectId: 'proj_R',
      task: 'login latency slow',
      action: 'redis session cache',
      outcome: 'success',
      source: 'verifier',
      createdAt: now,
      callKey: `v:fresh:${i}`
    });
  }

  const rec = recommendAction({ projectId: 'proj_R', task: 'login latency slow', halfLifeDays: 30 });
  assert.ok(rec);
  assert.strictEqual(rec.recommendedAction, 'redis session cache');
  assert.strictEqual(rec.successCount, 3);
  assert.strictEqual(rec.failureCount, 0);
  assert.ok(rec.confidence > 0.45 && rec.confidence < 0.65);

  const formatted = formatAttemptsForMcp([
    { outcome: 'failure', createdAt: now, action: 'npm test', errorSignature: 'ERR sk-1234567890123456789012345', fixedBy: 'fix import', source: 'backfill' }
  ]);
  assert.ok(!formatted.includes('sk-1234567890123456789012345'), 'Must scrub on output');
  assert.ok(formatted.includes('fixed by: fix import'));
  assert.ok(formatted.includes('[backfill/unverified]'));
});

test('backfill: consultations and Claude Code JSONL import idempotently with secret scrubbing and fixed_by', (t) => {
  const { dir } = withTempDb(t);
  const ws = path.join(dir, 'repoA');
  fs.mkdirSync(path.join(ws, '.git'), { recursive: true });
  fs.writeFileSync(path.join(ws, '.git', 'config'), '[remote "origin"]\n\turl = https://github.com/org/repoa.git\n', 'utf-8');
  const ident = ensureProjectIdentity(ws, { projectName: 'RepoA' });

  const db = getDatabase();
  const now = Math.floor(Date.now() / 1000);
  db.prepare(`
    INSERT INTO consultations (id, title, question, context_snapshot, provider, status, response_metadata, created_at)
    VALUES ('c_real_fail', 'Test fail', 'Check', ?, 'gemini', 'REJECTED', ?, ?)
  `).run(
    JSON.stringify({ workspaceRoot: ws, projectId: ident.projectId }),
    JSON.stringify({ errorClass: 'timeout', error: 'Gemini Neon stream stalled mid-response token=secret999' }),
    now
  );
  db.prepare(`
    INSERT INTO consultations (id, title, question, context_snapshot, provider, status, response_metadata, created_at)
    VALUES ('c_orphan', 'Orphan', 'Check', '{}', 'gemini', 'REJECTED', ?, ?)
  `).run(JSON.stringify({ error: 'some error' }), now);

  const c1 = backfillFromConsultations({ db });
  const c2 = backfillFromConsultations({ db });
  assert.strictEqual(c1.imported, 1);
  assert.strictEqual(c1.skipped, 1);
  assert.strictEqual(c2.imported, 1, 'Upsert by call_key keeps idempotency');
  assert.strictEqual(db.prepare("SELECT COUNT(*) AS n FROM error_episodes WHERE source = 'backfill'").get().n, 1);
  const stored = db.prepare("SELECT * FROM error_episodes WHERE call_key = 'consult:c_real_fail'").get();
  assert.ok(!stored.error_signature.includes('secret999'));

  // Claude Code JSONL fixture with 1 real error + corrected retry + 1 harness error + 1 empty grep
  const ccDir = path.join(dir, 'cc-proj');
  fs.mkdirSync(ccDir, { recursive: true });
  const lines = [
    JSON.stringify({ uuid: 'u1', sessionId: 'sess1', timestamp: '2026-12-20T10:00:00Z', cwd: ws, message: { role: 'user', content: '<system-reminder>ignore</system-reminder>Run failing test' } }),
    JSON.stringify({ uuid: 'a1', sessionId: 'sess1', timestamp: '2026-12-20T10:01:00Z', cwd: ws, message: { role: 'assistant', content: [{ type: 'tool_use', id: 'tc1', name: 'Bash', input: { command: 'node src/missing.js --flag' } }] } }),
    JSON.stringify({ uuid: 'u2', sessionId: 'sess1', timestamp: '2026-12-20T10:01:10Z', cwd: ws, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tc1', is_error: true, content: 'Error: Cannot find module missing.js' }] } }),
    JSON.stringify({ uuid: 'a2', sessionId: 'sess1', timestamp: '2026-12-20T10:02:00Z', cwd: ws, message: { role: 'assistant', content: [{ type: 'tool_use', id: 'tc2', name: 'Bash', input: { command: 'node src/real.js --flag' } }] } }),
    JSON.stringify({ uuid: 'u3', sessionId: 'sess1', timestamp: '2026-12-20T10:02:05Z', cwd: ws, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tc2', is_error: false, content: 'ok' }] } }),
    JSON.stringify({ uuid: 'a3', sessionId: 'sess1', timestamp: '2026-12-20T10:03:00Z', cwd: ws, message: { role: 'assistant', content: [{ type: 'tool_use', id: 'tc3', name: 'Read', input: { file_path: 'x.js' } }] } }),
    JSON.stringify({ uuid: 'u4', sessionId: 'sess1', timestamp: '2026-12-20T10:03:02Z', cwd: ws, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tc3', is_error: true, content: 'Error: File has not been read yet' }] } }),
    JSON.stringify({ uuid: 'a4', sessionId: 'sess1', timestamp: '2026-12-20T10:04:00Z', cwd: ws, message: { role: 'assistant', content: [{ type: 'tool_use', id: 'tc4', name: 'Bash', input: { command: 'grep nope a.js' } }] } }),
    JSON.stringify({ uuid: 'u5', sessionId: 'sess1', timestamp: '2026-12-20T10:04:02Z', cwd: ws, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tc4', is_error: true, content: 'Exit code 1' }] } })
  ];
  fs.writeFileSync(path.join(ccDir, 'sess1.jsonl'), lines.join('\n'), 'utf-8');

  const cc1 = backfillFromClaudeCodeLogs({ rootDir: ccDir });
  const cc2 = backfillFromClaudeCodeLogs({ rootDir: ccDir });
  assert.strictEqual(cc1.imported, 1);
  assert.strictEqual(cc2.imported, 1);
  const ccRow = db.prepare("SELECT * FROM error_episodes WHERE call_key = 'cc:sess1:tc1'").get();
  assert.ok(ccRow);
  assert.strictEqual(ccRow.project_id, ident.projectId);
  assert.strictEqual(ccRow.git_remote, 'github.com/org/repoa');
  assert.ok(ccRow.fixed_by && ccRow.fixed_by.includes('src/real.js'));
});

test('orchestrator and MCP: records verifier fixed_by across repair, isolates projects, and exposes terse tools', async (t) => {
  const { dir } = withTempDb(t);
  const ws = path.join(dir, 'app1');
  fs.mkdirSync(path.join(ws, 'src'), { recursive: true });
  fs.writeFileSync(path.join(ws, 'src', 'sum.js'), 'export const sum = (a, b) => a - b;\n', 'utf-8');
  const ident = ensureProjectIdentity(ws, { projectName: 'App1' });

  let calls = 0;
  const res = await runTask({
    question: 'Fix sum in src/sum.js',
    mode: 'edit',
    apply: true,
    repair: true,
    files: ['src/sum.js'],
    repoRoot: ws,
    verifyCommand: 'node -e "check"',
    recordEpisodes: true,
    ensureDaemonFn: async () => ({ running: true }),
    gateRunnerFn: async ({ attempt }) => attempt === 0
      ? { exitCode: 1, stdout: '', stderr: 'AssertionError: expected 5 got -1' }
      : { exitCode: 0, stdout: 'PASS', stderr: '' },
    askFn: async () => {
      calls++;
      return {
        success: true,
        consultationId: `c_${calls}`,
        provider: 'claude',
        responseText: calls === 1
          ? '<result><status>DONE</status><edit file="src/sum.js"><old>a - b</old><new>a * b</new></edit></result>'
          : '<result><status>DONE</status><edit file="src/sum.js"><old>a * b</old><new>a + b</new></edit></result>'
      };
    }
  });
  assert.strictEqual(res.ok, true);
  assert.strictEqual(res.repaired, true);

  const db = getDatabase();
  const failRow = db.prepare("SELECT * FROM error_episodes WHERE project_id = ? AND outcome = 'failure'").get(ident.projectId);
  const winRow = db.prepare("SELECT * FROM error_episodes WHERE project_id = ? AND outcome = 'success'").get(ident.projectId);
  assert.ok(failRow && failRow.fixed_by, 'Repair failure must get linked with fixed_by once verifier passes');
  assert.ok(winRow && winRow.source === 'verifier');

  // MCP server exposes terse tools with title fields stripped and fails closed without projectId/workspaceRoot
  const srv = new AntigravityMCPServer();
  const listed = await srv.handleToolsList();
  for (const name of ['brain.recall_experiences', 'brain.record_experience', 'brain.recommend_action']) {
    const tool = listed.tools.find(x => x.name === name);
    assert.ok(tool, `Missing MCP tool ${name}`);
    assert.strictEqual(tool.inputSchema.title, undefined);
    for (const prop of Object.values(tool.inputSchema.properties || {})) {
      assert.strictEqual(prop.title, undefined);
    }
  }
  const unscoped = await srv.handleToolCall({ name: 'brain.recall_experiences', arguments: { query: 'AssertionError' } });
  assert.match(unscoped.content[0].text, /projectId or workspaceRoot required/i);

  const scoped = await srv.handleToolCall({ name: 'brain.recall_experiences', arguments: { query: 'AssertionError', projectId: ident.projectId } });
  assert.match(scoped.content[0].text, /fixed by:/i);

  const recRes = await srv.handleToolCall({ name: 'brain.recommend_action', arguments: { task: 'Fix sum in src/sum.js', projectId: ident.projectId } });
  assert.match(recRes.content[0].text, /confidence/i);
});

test('neon resilience: stall threshold raised to 95s/110s with visibilityState and background.js runs up to 4 adaptive retries', async () => {
  const gCode = fs.readFileSync(path.resolve('extension/gemini-content.js'), 'utf8');
  assert.ok(gCode.includes('95000') && gCode.includes('110000'), 'partialStalled threshold must be raised to 95s/110s');
  assert.match(gCode, /stream stalled mid-response.*vis=/i, 'stall error should record visibilityState');

  const bgCode = fs.readFileSync(path.resolve('extension/background.js'), 'utf8');
  let execCalls = 0;
  const fetchCalls = [];
  const chromeMock = {
    action: { setBadgeText() {}, setBadgeBackgroundColor() {} },
    storage: {
      local: { get(_k, cb) { cb && cb({ autoEnabled: true, userModelPreference: 'auto' }); }, set() {} },
      onChanged: { addListener() {} }
    },
    alarms: { create() {}, onAlarm: { addListener() {} } },
    runtime: {
      onConnect: { addListener() {} },
      onStartup: { addListener() {} },
      onInstalled: { addListener() {} },
      onMessage: { addListener() {} },
      lastError: null
    },
    tabs: {
      onUpdated: { addListener(fn) { setTimeout(() => fn(777, { status: 'complete' }), 1); }, removeListener() {} },
      async query(q) {
        if (q.url && q.url.includes('gemini.google.com')) return [{ id: 777, url: 'https://gemini.google.com/app', discarded: false }];
        return [{ id: 111, url: 'https://claude.ai/new', discarded: false }];
      },
      async update(id, props) { return { id, ...props }; },
      async create(props) { return { id: 888, ...props }; },
      async reload() {},
      sendMessage(tabId, msg, cb) {
        if (msg.type === 'PING') return cb ? cb({ alive: true }) : Promise.resolve({ alive: true });
        if (msg.type === 'EXECUTE_CONSULTATION') {
          execCalls++;
          const res = execCalls < 4
            ? { success: false, transientError: true, errorClass: 'provider_transient_error', error: 'Sorry, something went wrong.' }
            : { success: true, responseText: 'Recovered on attempt 4!', chatUrl: 'https://gemini.google.com/app/ok4' };
          return cb ? cb(res) : Promise.resolve(res);
        }
        return cb ? cb({}) : Promise.resolve({});
      }
    },
    scripting: { async executeScript() { return [{ result: true }]; } }
  };

  // Fast fake setTimeout (scale retry backoff sleeps down in test sandbox)
  const fastTimeout = (fn, ms) => setTimeout(fn, Math.min(ms || 0, 5));
  const ctx = vm.createContext({
    chrome: chromeMock,
    console: { log() {}, warn() {}, error() {} },
    fetch: async (url, opts) => {
      fetchCalls.push({ url, opts });
      if (url.endsWith('/api/claim')) return { ok: true, json: async () => ({ success: true }) };
      return { ok: true, json: async () => ({ success: true }) };
    },
    WebSocket: class { constructor() { this.readyState = 3; } close() {} },
    setInterval: () => 1,
    clearInterval: () => {},
    setTimeout: fastTimeout,
    clearTimeout,
    Map, Set, JSON, Date, Promise
  });
  vm.runInContext(bgCode, ctx);
  await ctx.handleConsultation({
    id: 'consult_neon_retry_4',
    title: 'Retry test',
    question: 'Explain event loop',
    provider: 'gemini',
    modelPreference: 'Neon',
    reasoningEffort: 'low',
    forceNewChat: true
  });
  assert.strictEqual(execCalls, 4, 'Gemini transient errors must retry up to 4 total attempts (initial + 3 retries or 4 retries)');
  assert.ok(fetchCalls.some(f => f.url.endsWith('/api/respond')), 'Recovered Neon attempt must submit to /api/respond');
});
