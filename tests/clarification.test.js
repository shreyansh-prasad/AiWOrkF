import test from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { initDatabase, closeDatabase } from '../src/storage/db.js';
import { createConsultation, submitConsultationResponse } from '../src/core/state-machines.js';
import { computePodCacheKey, getPodCache } from '../src/storage/pod-cache.js';
import { parseModelResult } from '../src/core/edit-validator.js';
import { extractClarificationRequest, resolveCodeQuestions } from '../src/core/clarification.js';

const TEST_DB = `test_clarification_${Date.now()}.db`;

function cleanupDb() {
  closeDatabase();
  for (const suffix of ['', '-shm', '-wal']) {
    const file = `${TEST_DB}${suffix}`;
    if (fs.existsSync(file)) {
      try { fs.unlinkSync(file); } catch {}
    }
  }
}

test('Slice 1: Clarification Parser, Safe Repo Triage & Pod-Cache Guard', async (t) => {
  const tmpRepo = fs.mkdtempSync(path.join(os.tmpdir(), 'bk-clarify-'));
  fs.mkdirSync(path.join(tmpRepo, 'src'), { recursive: true });
  fs.writeFileSync(
    path.join(tmpRepo, 'src', 'sample.js'),
    'export function greetUser(name) {\n  return `Hello, ${name}`;\n}\n',
    'utf-8'
  );
  fs.writeFileSync(path.join(tmpRepo, '.env'), 'API_SECRET=super_secret_value_123456\n', 'utf-8');
  fs.writeFileSync(path.join(tmpRepo, 'cert.pem'), '-----BEGIN PRIVATE KEY-----\nabc\n-----END PRIVATE KEY-----\n', 'utf-8');

  cleanupDb();
  initDatabase(TEST_DB);

  t.after(() => {
    cleanupDb();
    fs.rmSync(tmpRepo, { recursive: true, force: true });
  });

  await t.test('1. parseModelResult preserves <proposal> and structured <needs>', () => {
    const raw = `
\`\`\`\`xml
<result>
  <status>NEED</status>
  <summary>Need file context and user choice before editing</summary>
  <proposal>Use a two-tier clarification loop capped at 2 repo hops.</proposal>
  <needs>
    <need type="file" path="src/sample.js">Read sample.js</need>
    <need type="user">Should auto-resolve default to 2 hops or 0?</need>
  </needs>
</result>
\`\`\`\``;
    const parsed = parseModelResult(raw);
    assert.strictEqual(parsed.status, 'NEED');
    assert.strictEqual(parsed.proposal, 'Use a two-tier clarification loop capped at 2 repo hops.');
    assert.strictEqual(parsed.needItems.length, 2);
    assert.deepStrictEqual(parsed.needItems[0], {
      type: 'file',
      path: 'src/sample.js',
      query: '',
      text: 'Read sample.js'
    });
    assert.strictEqual(parsed.needItems[1].type, 'user');
    assert.ok(parsed.needItems[1].text.includes('Should auto-resolve'));
  });

  await t.test('2. extractClarificationRequest separates CODE vs USER questions and handles prose questions', () => {
    const tagged = `
<result>
  <status>NEED</status>
  <summary>Need missing function</summary>
  <needs>
    <need type="symbol" query="greetUser">Locate greetUser definition</need>
    <need type="user">Do you want errors localized?</need>
  </needs>
</result>`;
    const req1 = extractClarificationRequest(tagged);
    assert.strictEqual(req1.needsClarification, true);
    assert.strictEqual(req1.kind, 'MIXED');
    assert.strictEqual(req1.codeQuestions.length, 1);
    assert.strictEqual(req1.userQuestions.length, 1);

    const proseAsk = 'Before I proceed with editing the router, could you clarify which thinking level (Low or Medium) you prefer?';
    const req2 = extractClarificationRequest(proseAsk);
    assert.strictEqual(req2.needsClarification, true);
    assert.strictEqual(req2.kind, 'USER');
    assert.strictEqual(req2.userQuestions.length, 1);

    const codeTernaryReply = '```js\nconst x = ready ? 1 : 0;\n```\nCompleted analysis cleanly.';
    const req3 = extractClarificationRequest(codeTernaryReply);
    assert.strictEqual(req3.needsClarification, false);
  });

  await t.test('3. resolveCodeQuestions resolves safe files/symbols and blocks traversal/secrets', () => {
    const result = resolveCodeQuestions([
      { type: 'file', path: 'src/sample.js', query: '', text: 'Read sample.js' },
      { type: 'symbol', path: '', query: 'greetUser', text: 'Find greetUser' },
      { type: 'file', path: '../outside.txt', query: '', text: 'Traversal attempt' },
      { type: 'file', path: '.env', query: '', text: 'Env secret read attempt' },
      { type: 'file', path: 'cert.pem', query: '', text: 'Key read attempt' },
      { type: 'file', path: 'src/does-not-exist.js', query: '', text: 'Missing file' }
    ], { repoRoot: tmpRepo });

    assert.strictEqual(result.resolved.length, 2);
    assert.ok(result.resolved[0].content.includes('greetUser'));
    assert.ok(result.resolved[1].content.includes('Hello, ${name}'));

    assert.strictEqual(result.unresolved.length, 4);
    assert.ok(result.formattedContext.includes('<clarification_context>'));
    assert.ok(!result.formattedContext.includes('super_secret_value_123456'));
  });

  await t.test('4. submitConsultationResponse skips pod_cache for NEED / CANNOT and caches DONE', () => {
    const cNeed = createConsultation({
      taskId: null,
      title: 'Need test',
      question: 'Clarify cache test question',
      contextSnapshot: '{}'
    });
    const needResp = '<result><status>NEED</status><summary>Missing detail</summary><needs><need type="user">Which mode?</need></needs></result>';
    submitConsultationResponse(cNeed.id, needResp, { needsClarification: true });
    const needKey = computePodCacheKey('Clarify cache test question', '{}');
    assert.strictEqual(getPodCache(needKey), null, 'NEED response must never populate pod_cache');

    const cDone = createConsultation({
      taskId: null,
      title: 'Done test',
      question: 'Completed cache test question',
      contextSnapshot: '{}'
    });
    const doneResp = '<result><status>DONE</status><summary>All done</summary></result>';
    submitConsultationResponse(cDone.id, doneResp, {});
    const doneKey = computePodCacheKey('Completed cache test question', '{}');
    assert.ok(getPodCache(doneKey), 'DONE response should populate pod_cache');
  });

  await t.test('5. extractClarificationRequest catches natural unrestricted prose asks without triggering on closing courtesy', () => {
    const multiBulletProse = 'I need a few details before writing code:\n1. What port should the server listen on?\n2. Sync or async replies?';
    const r1 = extractClarificationRequest(multiBulletProse);
    assert.strictEqual(r1.needsClarification, true);
    assert.strictEqual(r1.kind, 'USER');
    assert.strictEqual(r1.userQuestions.length, 2);

    const directTellMe = 'To give you the best answer, could you tell me if Redis is enabled?';
    const r2 = extractClarificationRequest(directTellMe);
    assert.strictEqual(r2.needsClarification, true);
    assert.strictEqual(r2.userQuestions.length, 1);

    const closingCourtesy = 'All unit tests pass cleanly now. Let me know if you have any other questions?';
    const r3 = extractClarificationRequest(closingCourtesy);
    assert.strictEqual(r3.needsClarification, false);
  });
});
