import test from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import { initDatabase, getDatabase } from '../src/storage/db.js';
import { computePodCacheKey, getPodCache, setPodCache, cleanupPodCache } from '../src/storage/pod-cache.js';
import { compileMasterEnvelope, compileRepairPrompt, hashFileContent } from '../src/core/prompt-compiler.js';
import { parseModelResult, countOccurrences, validateAndApplyEdits } from '../src/core/edit-validator.js';
import { packContextFiles, extractSymbolSlice, computeSha256 } from '../src/core/context-packer.js';

initDatabase();

test('Pure Reasoning Token Optimization Architecture', async (t) => {
  // ==========================================
  // SUITE 1: Pod Idempotency Cache
  // ==========================================
  await t.test('Pod Cache: Deterministic key computation', () => {
    const key1 = computePodCacheKey('test question', { b: 2, a: 1 });
    const key2 = computePodCacheKey('test question', { a: 1, b: 2 });
    assert.strictEqual(key1, key2);
    assert.strictEqual(key1.length, 64);
  });

  await t.test('Pod Cache: Set and retrieve with hit counter', () => {
    const testKey = `test_cache_key_${Date.now()}`;
    const response = 'Cached reasoning result for token savings';
    setPodCache(testKey, response, { engine: 'claude-sonnet-5.5' }, 3600);

    const hit1 = getPodCache(testKey);
    assert.ok(hit1);
    assert.strictEqual(hit1.responseText, response);
    assert.strictEqual(hit1.metadata.engine, 'claude-sonnet-5.5');

    const hit2 = getPodCache(testKey);
    assert.ok(hit2);
    assert.strictEqual(hit2.hitCount, 2);
  });

  await t.test('Pod Cache: Cleanup expired items', () => {
    const expiredKey = `expired_${Date.now()}`;
    setPodCache(expiredKey, 'old response', {}, -10); // Expired 10s ago

    const miss = getPodCache(expiredKey);
    assert.strictEqual(miss, null);

    const cleaned = cleanupPodCache();
    assert.ok(cleaned >= 1);
  });

  // ==========================================
  // SUITE 2: Master Prompt Envelope Compiler
  // ==========================================
  await t.test('Prompt Compiler: Canonical Envelope Structure', () => {
    const prompt = compileMasterEnvelope({
      id: 'task_demo',
      mode: 'edit',
      context: 'Node.js 24 + SQLite WAL',
      files: [{ path: 'src/index.js', content: 'console.log("hello");' }],
      evidence: 'npm test output: 0 failures',
      goal: 'Optimize token packing',
      why: 'Prevent waste',
      doneWhen: 'Tests pass',
      oracleCommand: 'npm test'
    });

    assert.ok(prompt.includes('<consultation id="task_demo" mode="edit">'));
    assert.ok(prompt.includes('<context>'));
    assert.ok(prompt.includes('<files>'));
    assert.ok(prompt.includes('<file path="src/index.js" sha256="'));
    assert.ok(prompt.includes('<evidence>'));
    assert.ok(prompt.includes('<task>'));
    assert.ok(prompt.includes('<output_contract>'));
    assert.ok(prompt.includes('````xml'));

    // Ordering verification: files must precede task, output_contract must be last
    const filesPos = prompt.indexOf('<files>');
    const taskPos = prompt.indexOf('<task>');
    const contractPos = prompt.indexOf('<output_contract>');
    assert.ok(filesPos < taskPos, 'files must precede task');
    assert.ok(taskPos < contractPos, 'task must precede output_contract');
  });

  await t.test('Prompt Compiler: Repair turn compilation', () => {
    const repair = compileRepairPrompt({
      error: 'edit 1: <old> matched 0 times',
      fileStateSnippet: 'const current = true;'
    });
    assert.ok(repair.includes('Validator failed: edit 1: <old> matched 0 times'));
    assert.ok(repair.includes('const current = true;'));
    assert.ok(repair.includes('Reply with a complete corrected <result> block'));
  });

  // ==========================================
  // SUITE 3: Substring Delimiter Edit Validator
  // ==========================================
  await t.test('Edit Validator: Parse XML-style <old>/<new> deliverables', () => {
    const sampleOutput = `
Some introductory text from Claude
\`\`\`\`xml
<result>
  <status>DONE</status>
  <summary>Applied optimal caching</summary>
  <edit file="src/math.js">
    <old>return a + b;</old>
    <new>return (a + b) * 1;</new>
  </edit>
  <create file="src/util.js">
    <content>export const noop = () => {};</content>
  </create>
  <risks>
    - [Certain] Fast execution
  </risks>
</result>
\`\`\`\`
Extra trailing text
`;

    const parsed = parseModelResult(sampleOutput);
    assert.strictEqual(parsed.status, 'DONE');
    assert.strictEqual(parsed.summary, 'Applied optimal caching');
    assert.strictEqual(parsed.edits.length, 1);
    assert.strictEqual(parsed.edits[0].file, 'src/math.js');
    assert.strictEqual(parsed.edits[0].old, 'return a + b;');
    assert.strictEqual(parsed.edits[0].new, 'return (a + b) * 1;');
    assert.strictEqual(parsed.creates.length, 1);
    assert.strictEqual(parsed.creates[0].file, 'src/util.js');
    assert.strictEqual(parsed.creates[0].content, 'export const noop = () => {};');
  });

  await t.test('Edit Validator: Parse SEARCH / REPLACE block format', () => {
    const sampleSearchReplace = `
<result>
  <status>DONE</status>
  <summary>Updated function</summary>
  <edit file="src/service.js">
<<<<<<< SEARCH
function greet() {
  return 'hi';
}
=======
function greet() {
  return 'hello world';
}
>>>>>>> REPLACE
  </edit>
</result>
`;
    const parsed = parseModelResult(sampleSearchReplace);
    assert.strictEqual(parsed.edits.length, 1);
    assert.ok(parsed.edits[0].old.includes("return 'hi';"));
    assert.ok(parsed.edits[0].new.includes("return 'hello world';"));
  });

  await t.test('Edit Validator: String count helper', () => {
    const source = 'abc 123 abc 456 abc';
    assert.strictEqual(countOccurrences(source, 'abc'), 3);
    assert.strictEqual(countOccurrences(source, '123'), 1);
    assert.strictEqual(countOccurrences(source, 'xyz'), 0);
  });

  await t.test('Edit Validator: Successful in-memory edit application', () => {
    const files = {
      'app.js': 'const x = 1;\nconst y = 2;\nconsole.log(x + y);'
    };
    const edits = [
      { file: 'app.js', old: 'const y = 2;', new: 'const y = 20;' },
      { file: 'app.js', old: 'const x = 1;', new: 'const x = 10;' }
    ];

    const result = validateAndApplyEdits(edits, (f) => files[f]);
    assert.strictEqual(result.valid, true);
    const updated = result.modifiedFiles.get('app.js');
    assert.strictEqual(updated, 'const x = 10;\nconst y = 20;\nconsole.log(x + y);');
  });

  await t.test('Edit Validator: Rejection on 0 matches (drift / typo)', () => {
    const files = { 'app.js': 'const a = 100;' };
    const edits = [{ file: 'app.js', old: 'const a = 999;', new: 'const a = 5;' }];
    const result = validateAndApplyEdits(edits, (f) => files[f]);
    assert.strictEqual(result.valid, false);
    assert.ok(result.error.includes('<old> matched 0 times'));
  });

  await t.test('Edit Validator: Rejection on ambiguous multi-match', () => {
    const files = { 'app.js': 'return null;\nfunction test() {}\nreturn null;' };
    const edits = [{ file: 'app.js', old: 'return null;', new: 'return false;' }];
    const result = validateAndApplyEdits(edits, (f) => files[f]);
    assert.strictEqual(result.valid, false);
    assert.ok(result.error.includes('<old> matched 2 times'));
  });

  // ==========================================
  // SUITE 4: Context Knapsack Packer
  // ==========================================
  await t.test('Context Packer: Budget ceilings & SHA-256', () => {
    const tmpDir = path.resolve(process.cwd(), 'tests_tmp_knapsack');
    fs.mkdirSync(tmpDir, { recursive: true });

    const fileA = path.join(tmpDir, 'a.txt');
    const fileB = path.join(tmpDir, 'b.txt');
    fs.writeFileSync(fileA, 'A'.repeat(500), 'utf-8');
    fs.writeFileSync(fileB, 'B'.repeat(500), 'utf-8');

    const packed = packContextFiles([fileA, fileB], { maxFiles: 2, maxBytes: 1500, rootDir: tmpDir });
    assert.strictEqual(packed.length, 2);
    assert.ok(packed[0].sha256.length === 64);
    assert.strictEqual(packed[0].byteSize, 500);

    // Budget cut-off test
    const smallPacked = packContextFiles([fileA, fileB], { maxFiles: 2, maxBytes: 600, rootDir: tmpDir });
    assert.strictEqual(smallPacked.length, 1); // 2nd file doesn't fit

    // Cleanup
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  await t.test('Context Packer: Extract function slice', () => {
    const code = `
export function add(a, b) {
  return a + b;
}

export function subtract(a, b) {
  return a - b;
}
`;
    const slice = extractSymbolSlice(code, 'subtract');
    assert.ok(slice);
    assert.ok(slice.includes('function subtract(a, b)'));
    assert.ok(slice.includes('return a - b;'));
    assert.ok(!slice.includes('function add'));
  });
});
