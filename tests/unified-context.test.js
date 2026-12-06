import test from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import { initDatabase } from '../src/storage/db.js';
import { compileContext, TARGET_TOKEN_BUDGET, estimateTokens } from '../src/core/context-compiler.js';

initDatabase();

test('Unified Context Knapsack Compiler', async (t) => {
  const tmpDir = path.resolve(process.cwd(), 'tests_tmp_context');
  if (fs.existsSync(tmpDir)) fs.rmSync(tmpDir, { recursive: true, force: true });
  fs.mkdirSync(tmpDir, { recursive: true });

  // Create sample code files
  const sampleFileA = path.join(tmpDir, 'service.js');
  fs.writeFileSync(sampleFileA, `
export function processOrder(order) {
  const tax = order.price * 0.1;
  return order.price + tax;
}

export function cancelOrder(id) {
  return { cancelled: true, id };
}
`);

  await t.test('Test 1: Compile context enforces strict 1800-token budget ceiling', async () => {
    const context = await compileContext({
      question: 'How does processOrder calculate tax?',
      repositoryPath: tmpDir,
      filePaths: ['service.js']
    });

    assert.ok(context.totalTokens <= TARGET_TOKEN_BUDGET, `Expected <= ${TARGET_TOKEN_BUDGET}, got ${context.totalTokens}`);
    assert.strictEqual(TARGET_TOKEN_BUDGET, 1800);
  });

  await t.test('Test 2: Code knapsack packs AST files with SHA-256 hashes', async () => {
    const context = await compileContext({
      question: 'processOrder implementation details',
      repositoryPath: tmpDir,
      filePaths: ['service.js']
    });

    assert.ok(context.codeFiles && context.codeFiles.length > 0);
    const fileEntry = context.codeFiles[0];
    assert.strictEqual(fileEntry.path, 'service.js');
    assert.strictEqual(fileEntry.sha256.length, 64);
    assert.ok(fileEntry.content.includes('function processOrder'));
  });

  await t.test('Test 3: Adaptive rebalancing expands memory budget when no code files requested', async () => {
    const codeContext = await compileContext({
      question: 'processOrder algorithm',
      repositoryPath: tmpDir,
      filePaths: ['service.js']
    });

    const memoryOnlyContext = await compileContext({
      question: 'System architecture and prompt guidelines',
      // No code files provided
    });

    assert.strictEqual(memoryOnlyContext.codeFiles.length, 0);
    assert.ok(memoryOnlyContext.budgets.memory >= codeContext.budgets.memory);
  });

  // Cleanup
  if (fs.existsSync(tmpDir)) fs.rmSync(tmpDir, { recursive: true, force: true });
});
