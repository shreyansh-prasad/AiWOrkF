import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { initDatabase, closeDatabase, getDatabase } from '../../src/storage/db.js';
import { decideChatLifecycle, recordThreadTurn } from '../../src/storage/threads.js';

test('LOCK-003: Role-aware SAME-chat continuity reuses author threads and isolates verifier/dead threads', (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bk-lock003-'));
  const dbPath = path.join(tmpDir, 'lock003.db');
  initDatabase(dbPath);
  t.after(() => {
    closeDatabase();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  const ws = 'C:/Projects/bk-lock003';
  const rec = recordThreadTurn('claude:lock003', null, 'https://claude.ai/chat/lock-thread-1', {
    provider: 'claude',
    model: 'claude-sonnet-5.5',
    workspace: ws,
    role: 'author',
    mode: 'analysis',
    tokensEst: 4000
  });
  assert.ok(rec && rec.chat_url);

  const reuse = decideChatLifecycle({
    provider: 'claude',
    model: 'claude-sonnet-5.5',
    workspace: ws,
    role: 'author',
    sessionKey: 'lock003'
  });
  assert.strictEqual(reuse.action, 'SAME', 'LOCK-003: Healthy same-workspace author follow-up must reuse SAME chat');

  const verifyIso = decideChatLifecycle({
    provider: 'claude',
    model: 'claude-sonnet-5.5',
    workspace: ws,
    role: 'verifier',
    sessionKey: 'lock003'
  });
  assert.strictEqual(verifyIso.action, 'NEW', 'LOCK-003: Verifier must never inherit author thread');
  assert.strictEqual(verifyIso.reason, 'role_independence');

  getDatabase().prepare("UPDATE chat_threads SET state = 'dead' WHERE id = ?").run('claude:lock003');
  const deadReset = decideChatLifecycle({
    provider: 'claude',
    model: 'claude-sonnet-5.5',
    workspace: ws,
    role: 'author',
    sessionKey: 'lock003'
  });
  assert.strictEqual(deadReset.action, 'NEW', 'LOCK-003: Dead thread must never be reused');
});
