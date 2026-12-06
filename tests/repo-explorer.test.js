import test from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {
  listRepoFiles,
  formatRepoTree,
  readRepoFile,
  outlineRepoFile,
  searchRepoText,
  packFullRepoForBudget
} from '../src/core/repo-explorer.js';
import { extractSymbolSlice } from '../src/core/context-packer.js';

test('Slice 1: Read-Only Repository Explorer & Balanced Symbol Extraction', async (t) => {
  const tmpRepo = fs.mkdtempSync(path.join(os.tmpdir(), 'bk-explorer-'));
  fs.mkdirSync(path.join(tmpRepo, 'src', 'nested'), { recursive: true });
  fs.mkdirSync(path.join(tmpRepo, 'scripts'), { recursive: true });
  fs.mkdirSync(path.join(tmpRepo, 'node_modules', 'pkg'), { recursive: true });

  const longLines = Array.from({ length: 120 }, (_, i) => `const line_${i + 1} = ${i + 1};`).join('\n');
  fs.writeFileSync(path.join(tmpRepo, 'src', 'long.js'), longLines, 'utf-8');
  fs.writeFileSync(
    path.join(tmpRepo, 'src', 'nested', 'worker.js'),
    [
      'export const runArrowTask = async (input) => {',
      '  if (input) {',
      '    return { ok: true, input };',
      '  }',
      '  return { ok: false };',
      '};',
      '',
      'export class Engine {',
      '  process(x) {',
      '    if (x > 0) {',
      '      return x * 2;',
      '    }',
      '    return 0;',
      '  }',
      '}'
    ].join('\n'),
    'utf-8'
  );
  fs.writeFileSync(path.join(tmpRepo, 'scripts', 'run.ps1'), 'Write-Output "deploy-marker-xyz"\n', 'utf-8');
  fs.writeFileSync(path.join(tmpRepo, '.env.example'), 'PORT=4100\n', 'utf-8');
  fs.writeFileSync(path.join(tmpRepo, '.env'), 'SECRET_KEY=real_live_secret\n', 'utf-8');
  fs.writeFileSync(path.join(tmpRepo, 'cert.pem'), 'PRIVATE', 'utf-8');
  fs.writeFileSync(path.join(tmpRepo, 'node_modules', 'pkg', 'index.js'), 'const noisy = true;', 'utf-8');
  fs.writeFileSync(path.join(tmpRepo, 'logo.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01]));

  t.after(() => {
    fs.rmSync(tmpRepo, { recursive: true, force: true });
  });

  await t.test('1. listRepoFiles & formatRepoTree discover all code/script/example files and exclude secrets/noise', () => {
    const entries = listRepoFiles(tmpRepo);
    const paths = entries.map(e => e.path);
    assert.ok(paths.includes('src/long.js'));
    assert.ok(paths.includes('src/nested/worker.js'));
    assert.ok(paths.includes('scripts/run.ps1'));
    assert.ok(paths.includes('.env.example'));
    assert.ok(!paths.includes('.env'));
    assert.ok(!paths.includes('cert.pem'));
    assert.ok(!paths.includes('logo.png'));
    assert.ok(!paths.some(p => p.startsWith('node_modules/')));

    const treeText = formatRepoTree(tmpRepo);
    assert.ok(treeText.includes('src/long.js (120L'));
  });

  await t.test('2. readRepoFile supports exact line ranges with line numbers & blocks traversal/secrets', () => {
    const slice = readRepoFile(tmpRepo, 'src/long.js', { startLine: 50, endLine: 55 });
    assert.strictEqual(slice.ok, true);
    assert.strictEqual(slice.startLine, 50);
    assert.strictEqual(slice.endLine, 55);
    assert.strictEqual(slice.totalLines, 120);
    assert.ok(slice.content.includes('50: const line_50 = 50;'));
    assert.ok(slice.content.includes('55: const line_55 = 55;'));
    assert.ok(!slice.content.includes('56: const line_56'));
    assert.ok(slice.continuationHint.includes('start=56'));

    assert.strictEqual(readRepoFile(tmpRepo, '../outside.js').ok, false);
    assert.strictEqual(readRepoFile(tmpRepo, '.env').ok, false);
    assert.strictEqual(readRepoFile(tmpRepo, 'logo.png').ok, false);
  });

  await t.test('3. outlineRepoFile & balanced extractSymbolSlice work on arrows and nested braces', () => {
    const outline = outlineRepoFile(tmpRepo, 'src/nested/worker.js');
    assert.strictEqual(outline.ok, true);
    assert.ok(outline.symbols.some(s => s.signature.includes('runArrowTask')));
    assert.ok(outline.symbols.some(s => s.signature.includes('class Engine')));

    const workerSrc = fs.readFileSync(path.join(tmpRepo, 'src', 'nested', 'worker.js'), 'utf-8');
    const arrowSlice = extractSymbolSlice(workerSrc, 'runArrowTask');
    assert.ok(arrowSlice);
    assert.ok(arrowSlice.includes('return { ok: false };'));

    const methodSlice = extractSymbolSlice(workerSrc, 'process');
    assert.ok(methodSlice);
    assert.ok(methodSlice.includes('return 0;'));
  });

  await t.test('4. searchRepoText scans any text extension cleanly without rg & supports glob + contextLines', () => {
    const hits = searchRepoText(tmpRepo, 'deploy-marker-xyz', { contextLines: 1 });
    assert.strictEqual(hits.ok, true);
    assert.strictEqual(hits.matches.length, 1);
    assert.strictEqual(hits.matches[0].file, 'scripts/run.ps1');

    const globHits = searchRepoText(tmpRepo, 'return', { glob: 'src/nested/*.js' });
    assert.strictEqual(globHits.ok, true);
    assert.ok(globHits.matches.length >= 2);
    assert.ok(globHits.matches.every(m => m.file.startsWith('src/nested/')));
  });

  await t.test('5. packFullRepoForBudget packs readable files within byte ceiling', () => {
    const packed = packFullRepoForBudget(tmpRepo, { maxBytes: 50000 });
    assert.ok(packed.files.length >= 4);
    assert.ok(!packed.bundle.includes('real_live_secret'));
    assert.ok(packed.bundle.includes('scripts/run.ps1'));
  });
});
