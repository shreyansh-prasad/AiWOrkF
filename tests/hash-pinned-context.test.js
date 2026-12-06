// Unit tests for Hash-Pinned Context Integrity (Anti-Staleness & Anti-Hallucination)
import test from 'node:test';
import assert from 'node:assert';
import { 
  compileContext, 
  formatContext, 
  computePackHash, 
  validateResponsePackHash 
} from '../src/core/context-compiler.js';

test('Hash-Pinned Context Integrity Protocol', async (t) => {
  await t.test('1. Context compiler attaches deterministic packHash', async () => {
    const context = await compileContext({
      question: 'How to implement senior engineering gates?',
      filePaths: []
    });

    assert.ok(context.packHash, 'Context must have a packHash');
    assert.match(context.packHash, /^pack_[a-f0-9]{12,}$/, 'packHash must be hex-encoded string');

    // Deterministic: same input produces same hash
    const hash1 = computePackHash(context);
    const hash2 = computePackHash(context);
    assert.strictEqual(hash1, hash2, 'Hash must be strictly deterministic');
  });

  await t.test('2. formatContext embeds pack_hash in prompt envelope', async () => {
    const context = await compileContext({
      question: 'Verify invariants on database pool',
      filePaths: []
    });

    const formatted = formatContext(context);
    assert.ok(formatted.includes(`pack_hash="${context.packHash}"`), 'Formatted prompt must embed pack_hash');
    assert.ok(formatted.includes('CRITICAL: Echo pack_hash'), 'Must instruct Claude to echo pack_hash');
  });

  await t.test('3. validateResponsePackHash accepts matching hash', () => {
    const packHash = 'pack_a1b2c3d4e5f6';
    const validClaudeResponse = `\`\`\`\`xml
<result pack_hash="${packHash}">
  <status>DONE</status>
  <summary>Architecture verified cleanly.</summary>
</result>
\`\`\`\``;

    const validation = validateResponsePackHash(validClaudeResponse, packHash);
    assert.strictEqual(validation.valid, true);
    assert.strictEqual(validation.echoedHash, packHash);
  });

  await t.test('4. validateResponsePackHash rejects mismatched or missing hash', () => {
    const expectedHash = 'pack_a1b2c3d4e5f6';
    
    // Mismatched hash (stale context)
    const staleResponse = `\`\`\`\`xml
<result pack_hash="pack_deadbeef9999">
  <status>DONE</status>
  <summary>Outdated design.</summary>
</result>
\`\`\`\``;

    const staleResult = validateResponsePackHash(staleResponse, expectedHash);
    assert.strictEqual(staleResult.valid, false);
    assert.strictEqual(staleResult.reason, 'stale_context_hash_mismatch');

    // Missing hash entirely
    const missingResponse = `\`\`\`\`xml
<result>
  <status>DONE</status>
  <summary>No pack hash.</summary>
</result>
\`\`\`\``;

    const missingResult = validateResponsePackHash(missingResponse, expectedHash);
    assert.strictEqual(missingResult.valid, false);
    assert.strictEqual(missingResult.reason, 'missing_pack_hash');
  });
});
