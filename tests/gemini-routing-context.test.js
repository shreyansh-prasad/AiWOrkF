import test from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import { unlinkSync, existsSync } from 'node:fs';
import { compileContext, TARGET_TOKEN_BUDGET, GEMINI_TOKEN_BUDGET } from '../src/core/context-compiler.js';
import { RemoteMCPServer } from '../src/mcp/remote-server.js';
import { initDatabase, closeDatabase, getDatabase } from '../src/storage/db.js';
import { createConsultation } from '../src/core/state-machines.js';
import { parseModelResult, validateAndApplyEdits, commitEditsToDisk } from '../src/core/edit-validator.js';

const TEST_DB = 'test_gemini_routing_ctx.db';
const TEST_PORT = 4119;

test('Gemini 1M-Context Compiler, Provider Thread Isolation & Coding Pipeline', async (t) => {
  const tmpDir = path.resolve(process.cwd(), 'tests_tmp_gemini_ctx');
  if (fs.existsSync(tmpDir)) fs.rmSync(tmpDir, { recursive: true, force: true });
  fs.mkdirSync(tmpDir, { recursive: true });

  // Build 6 sample files totaling ~24KB (~6000 tokens): exceeds Claude's 1800 budget, easily fits Gemini 1M
  const files = [];
  for (let i = 1; i <= 6; i++) {
    const fname = `mod_${i}.js`;
    const body = `// Module ${i}\n` + `export function fn${i}() { return "${'x'.repeat(3500)}"; }\n`;
    fs.writeFileSync(path.join(tmpDir, fname), body);
    files.push(fname);
  }

  await t.test('1. Provider budget scaling keeps Claude at 1800 tokens and unlocks large multi-file packing for Gemini', async () => {
    [TEST_DB, `${TEST_DB}-shm`, `${TEST_DB}-wal`].forEach(f => { if (existsSync(f)) try { unlinkSync(f); } catch {} });
    initDatabase(TEST_DB);
    assert.strictEqual(TARGET_TOKEN_BUDGET, 1800);
    assert.ok(GEMINI_TOKEN_BUDGET >= 500000, 'Gemini token budget should support 1M-class workloads');

    const claudeCtx = await compileContext({
      question: 'Trace fn1 through fn6',
      repositoryPath: tmpDir,
      filePaths: files,
      provider: 'claude'
    });
    assert.ok(claudeCtx.codeFiles.length <= 4, 'Claude still enforces strict max 4 files');
    assert.ok(claudeCtx.totalTokens <= TARGET_TOKEN_BUDGET + 50, 'Claude respects small budget');

    const geminiCtx = await compileContext({
      question: 'Trace fn1 through fn6',
      repositoryPath: tmpDir,
      filePaths: files,
      provider: 'gemini'
    });
    assert.strictEqual(geminiCtx.codeFiles.length, 6, 'Gemini Neon packs all 6 files without 4-file cap');
    assert.ok(geminiCtx.codeFiles.every(f => !f.truncated), 'Gemini Neon avoids truncating files inside 1M budget');
    assert.ok(geminiCtx.totalTokens > TARGET_TOKEN_BUDGET);
    closeDatabase();
  });

  await t.test('2. RemoteMCPServer propagates provider & isolates Gemini vs Claude thread URLs', async () => {
    let server;
    try {
      [TEST_DB, `${TEST_DB}-shm`, `${TEST_DB}-wal`].forEach(f => { if (existsSync(f)) try { unlinkSync(f); } catch {} });
      initDatabase(TEST_DB);
      server = new RemoteMCPServer({ port: TEST_PORT });
      await server.start();

      // Create Claude consult with shared threadId 'shared_t1'
      const c1 = createConsultation({
        taskId: null,
        title: 'Claude Task',
        question: 'Inspect design',
        contextSnapshot: JSON.stringify({ provider: 'claude', threadId: 'shared_t1', forceNewChat: true })
      });
      const p1 = await (await fetch(`http://127.0.0.1:${TEST_PORT}/api/pending`)).json();
      assert.strictEqual(p1.consultation.provider, 'claude');
      assert.strictEqual(p1.consultation.threadId, 'claude:shared_t1');

      await fetch(`http://127.0.0.1:${TEST_PORT}/api/claim`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ consultationId: c1.id })
      });
      await fetch(`http://127.0.0.1:${TEST_PORT}/api/respond`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          consultationId: c1.id,
          responseText: 'Claude answer',
          metadata: { threadId: p1.consultation.threadId, chatUrl: 'https://claude.ai/chat/claude-uuid-1' }
        })
      });

      // Now create Gemini Neon consult with the SAME base threadId 'shared_t1'
      const c2 = createConsultation({
        taskId: null,
        title: 'Gemini Task',
        question: 'Code module',
        contextSnapshot: JSON.stringify({ provider: 'gemini', modelPreference: 'Neon', threadId: 'shared_t1', continueChat: true })
      });
      const p2 = await (await fetch(`http://127.0.0.1:${TEST_PORT}/api/pending`)).json();
      assert.strictEqual(p2.consultation.id, c2.id);
      assert.strictEqual(p2.consultation.provider, 'gemini');
      assert.strictEqual(p2.consultation.modelPreference, 'Neon');
      assert.strictEqual(p2.consultation.threadId, 'gemini:shared_t1');
      // Critical check: Must NOT inherit Claude's chatUrl!
      assert.strictEqual(p2.consultation.chatUrl, null);
    } finally {
      if (server) await server.stop();
      closeDatabase();
      [TEST_DB, `${TEST_DB}-shm`, `${TEST_DB}-wal`].forEach(f => { if (existsSync(f)) try { unlinkSync(f); } catch {} });
    }
  });

  await t.test('3. Gemini XML coding deliverable validates & applies cleanly via edit-validator', () => {
    const rawXml = '````xml\n<result>\n<status>DONE</status>\n<summary>Updated return value</summary>\n<edit file="mod_1.js"><old>// Module 1</old><new>// Module 1 Updated by Neon</new></edit>\n</result>\n````';
    const parsed = parseModelResult(rawXml);
    const res = validateAndApplyEdits(parsed.edits, (rel) => fs.readFileSync(path.join(tmpDir, rel), 'utf-8'));
    assert.strictEqual(res.valid, true);
    commitEditsToDisk(res.modifiedFiles, parsed.creates, tmpDir);
    assert.ok(fs.readFileSync(path.join(tmpDir, 'mod_1.js'), 'utf-8').startsWith('// Module 1 Updated by Neon'));
  });

  if (fs.existsSync(tmpDir)) {
    try { fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); } catch {}
  }
});
