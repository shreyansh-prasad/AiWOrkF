import test from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { atomicWriteFile, verifyFileHash, cleanupTempArtifacts } from '../src/core/file-sync.js';

test('File Management & Integrity Engine', async (t) => {
  const tmpDir = path.resolve(process.cwd(), 'tests_tmp_filesync');
  if (fs.existsSync(tmpDir)) fs.rmSync(tmpDir, { recursive: true, force: true });
  fs.mkdirSync(tmpDir, { recursive: true });

  await t.test('Test 1: Atomic write file creates file and parent directories', () => {
    const targetFile = path.join(tmpDir, 'sub', 'nested', 'target.txt');
    const content = 'Atomic write payload for zero-corruption file operations';
    const result = atomicWriteFile(targetFile, content);

    assert.strictEqual(result.success, true);
    assert.strictEqual(fs.existsSync(targetFile), true);
    assert.strictEqual(fs.readFileSync(targetFile, 'utf-8'), content);
    assert.strictEqual(result.sha256, crypto.createHash('sha256').update(content).digest('hex'));
  });

  await t.test('Test 2: Verify file hash matches expected and detects drift', () => {
    const targetFile = path.join(tmpDir, 'drift_check.txt');
    const content = 'Original canonical content';
    atomicWriteFile(targetFile, content);

    const validHash = crypto.createHash('sha256').update(content).digest('hex');
    const check1 = verifyFileHash(targetFile, validHash);
    assert.strictEqual(check1.match, true);
    assert.strictEqual(check1.actualHash, validHash);

    // External modification (drift)
    fs.writeFileSync(targetFile, 'Tampered external content', 'utf-8');
    const check2 = verifyFileHash(targetFile, validHash);
    assert.strictEqual(check2.match, false);
    assert.notStrictEqual(check2.actualHash, validHash);
  });

  await t.test('Test 3: Cleanup temporary artifacts older than maxAgeMs', () => {
    const staleTmp = path.join(tmpDir, 'stale_file.tmp');
    const freshTmp = path.join(tmpDir, 'fresh_file.tmp');
    fs.writeFileSync(staleTmp, 'stale', 'utf-8');
    fs.writeFileSync(freshTmp, 'fresh', 'utf-8');

    // Manually age the stale file
    const pastTime = (Date.now() - 10000) / 1000;
    fs.utimesSync(staleTmp, pastTime, pastTime);

    const cleaned = cleanupTempArtifacts(tmpDir, 5000); // older than 5s
    assert.strictEqual(cleaned, 1);
    assert.strictEqual(fs.existsSync(staleTmp), false);
    assert.strictEqual(fs.existsSync(freshTmp), true);
  });

  // Cleanup
  if (fs.existsSync(tmpDir)) fs.rmSync(tmpDir, { recursive: true, force: true });
});
