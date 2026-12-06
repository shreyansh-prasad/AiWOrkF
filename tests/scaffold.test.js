import test from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { scaffoldRepository, verifyRepository, distillBrainArtifacts, LEAK_DENYLIST, ESSENTIAL_STRUCTURE } from '../src/cli/scaffold.js';

test('Repository Scaffolding, Governance Verifier & Brain Distillation Engine', async (t) => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'scaffold-test-'));

  t.after(() => {
    try {
      fs.rmSync(tempDir, { recursive: true, force: true });
    } catch {}
  });

  await t.test('1. Fresh scaffold creates all essential directories and files', () => {
    const res = scaffoldRepository({ targetDir: tempDir });
    assert.strictEqual(res.success, true);
    assert.ok(res.createdFiles.length >= 10, 'Must create essential files');

    // Verify key files exist on disk
    assert.ok(fs.existsSync(path.join(tempDir, 'AGENTS.md')));
    assert.ok(fs.existsSync(path.join(tempDir, 'ARCHITECTURE.md')));
    assert.ok(fs.existsSync(path.join(tempDir, 'BOUNDARIES.md')));
    assert.ok(fs.existsSync(path.join(tempDir, 'GOALS.md')));
    assert.ok(fs.existsSync(path.join(tempDir, 'CLAUDE.md')));
    assert.ok(fs.existsSync(path.join(tempDir, 'GEMINI.md')));
    assert.ok(fs.existsSync(path.join(tempDir, '.agent-state', 'HANDOFF.md')));
    assert.ok(fs.existsSync(path.join(tempDir, '.agent-state', 'PROGRESS.md')));
    assert.ok(fs.existsSync(path.join(tempDir, 'specs', 'system-spec.md')));
    assert.ok(fs.existsSync(path.join(tempDir, 'specs', 'design.md')));
    assert.ok(fs.existsSync(path.join(tempDir, 'specs', 'tasks.md')));
    assert.ok(fs.existsSync(path.join(tempDir, 'docs', 'decisions', 'INDEX.md')));
    assert.ok(fs.existsSync(path.join(tempDir, 'docs', 'UNKNOWNS.md')));
    assert.ok(fs.existsSync(path.join(tempDir, 'docs', 'GOTCHAS.md')));
    assert.ok(fs.existsSync(path.join(tempDir, '.cursor', 'rules', 'core.mdc')));
    assert.ok(fs.existsSync(path.join(tempDir, '.windsurf', 'rules', 'core.md')));
    assert.ok(fs.existsSync(path.join(tempDir, '.agents', 'skills', 'repo-bootstrap', 'SKILL.md')));
    assert.ok(fs.existsSync(path.join(tempDir, '.agents', 'skills', 'gravitas', 'SKILL.md')));
    assert.ok(fs.existsSync(path.join(tempDir, '.context', 'image-context.md')));
    assert.ok(fs.existsSync(path.join(tempDir, '.context', 'build-context.md')));
  });

  await t.test('2. Shims are byte-exact pointers', () => {
    const claudeContent = fs.readFileSync(path.join(tempDir, 'CLAUDE.md'), 'utf-8').trim();
    assert.strictEqual(claudeContent, '@AGENTS.md');

    const geminiContent = fs.readFileSync(path.join(tempDir, 'GEMINI.md'), 'utf-8').trim();
    assert.strictEqual(geminiContent, '@./AGENTS.md');
  });

  await t.test('3. .gitignore contains complete leak denylist', () => {
    const gitignoreContent = fs.readFileSync(path.join(tempDir, '.gitignore'), 'utf-8');
    for (const pat of LEAK_DENYLIST) {
      assert.ok(gitignoreContent.includes(pat), `Leak denylist missing pattern: ${pat}`);
    }
  });

  await t.test('4. Idempotency: Second run produces 0 newly created files and preserves user edits', () => {
    // Custom user edit in AGENTS.md
    const agentsPath = path.join(tempDir, 'AGENTS.md');
    fs.appendFileSync(agentsPath, '\n<!-- Custom user invariant -->\n');

    const res2 = scaffoldRepository({ targetDir: tempDir });
    assert.strictEqual(res2.createdFiles.length, 0, 'No files should be overwritten');
    assert.ok(res2.skippedFiles.length >= 10, 'Existing files should be skipped');

    // Confirm user edit was preserved
    const after = fs.readFileSync(agentsPath, 'utf-8');
    assert.ok(after.includes('<!-- Custom user invariant -->'));
  });

  await t.test('5. verifyRepository validates compliant repo and detects missing files', () => {
    const check1 = verifyRepository({ targetDir: tempDir });
    assert.strictEqual(check1.valid, true);
    assert.strictEqual(check1.missingFiles.length, 0);

    // Remove one required file and verify failure detection
    const tasksPath = path.join(tempDir, 'specs', 'tasks.md');
    fs.unlinkSync(tasksPath);

    const check2 = verifyRepository({ targetDir: tempDir });
    assert.strictEqual(check2.valid, false);
    assert.ok(check2.missingFiles.includes('specs/tasks.md'));

    // Re-scaffold restores the missing file
    scaffoldRepository({ targetDir: tempDir });
    assert.ok(fs.existsSync(tasksPath));
  });

  await t.test('6. distillBrainArtifacts extracts allowlisted plans and ignores private transcripts/logs', () => {
    const mockBrainDir = path.join(tempDir, 'mock-brain');
    fs.mkdirSync(mockBrainDir, { recursive: true });

    // Allowlisted artifacts
    fs.writeFileSync(path.join(mockBrainDir, 'task.md'), '# Live Tasks\n- [x] Tested');
    fs.writeFileSync(path.join(mockBrainDir, 'implementation_plan.md'), '# Architectural Plan\nKey decision details');
    fs.writeFileSync(path.join(mockBrainDir, 'walkthrough.md'), '# Summary Walkthrough');

    // Private files that must NOT be distilled
    fs.writeFileSync(path.join(mockBrainDir, 'transcript.jsonl'), '{"raw":"private chat log"}');
    fs.writeFileSync(path.join(mockBrainDir, 'execution.log'), 'sensitive raw terminal log');

    const res = distillBrainArtifacts({ repoDir: tempDir, brainDir: mockBrainDir });
    assert.strictEqual(res.success, true);
    assert.strictEqual(res.distilled.length, 3);

    // Verify task.md distilled into specs/tasks.md
    const tasks = fs.readFileSync(path.join(tempDir, 'specs', 'tasks.md'), 'utf-8');
    assert.ok(tasks.includes('# Live Tasks'));

    // Verify implementation_plan.md distilled into specs/design.md
    const design = fs.readFileSync(path.join(tempDir, 'specs', 'design.md'), 'utf-8');
    assert.ok(design.includes('# Architectural Plan'));

    // Verify private files were never copied
    assert.strictEqual(fs.existsSync(path.join(tempDir, 'specs', 'transcript.jsonl')), false);
    assert.strictEqual(fs.existsSync(path.join(tempDir, 'specs', 'execution.log')), false);
  });

  await t.test('7. scaffoldRepository initializes .locks/registry.json and verifyRepository enforces active lock hashes', () => {
    assert.ok(fs.existsSync(path.join(tempDir, '.locks', 'registry.json')), 'Must scaffold .locks/registry.json');
    const cleanCheck = verifyRepository({ targetDir: tempDir });
    assert.strictEqual(cleanCheck.valid, true);

    const fakeTest = path.join(tempDir, 'tests', 'locks', 'fake.test.js');
    fs.mkdirSync(path.dirname(fakeTest), { recursive: true });
    fs.writeFileSync(fakeTest, 'assert.ok(true);\n', 'utf8');
    fs.writeFileSync(path.join(tempDir, '.locks', 'registry.json'), JSON.stringify({
      version: 1,
      maxLocks: 20,
      locks: [{
        id: 'LOCK-TEST',
        kind: 'invariant',
        statement: 'Fake lock',
        contractTest: { path: 'tests/locks/fake.test.js', sha256: '0000deadbeef' },
        status: 'active'
      }]
    }), 'utf8');

    const failedCheck = verifyRepository({ targetDir: tempDir });
    assert.strictEqual(failedCheck.valid, false);
    assert.ok(failedCheck.lockFailures.some(f => f.includes('hash_mismatch')));
  });
});
