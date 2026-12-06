// Unit tests for Automated Gate Runner Engine
import test from 'node:test';
import assert from 'node:assert';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync, unlinkSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

test('Automated Gate Runner Engine', async (t) => {
  const TEST_DB = join(__dirname, 'test_gate_runner.db');
  if (existsSync(TEST_DB)) { try { unlinkSync(TEST_DB); } catch {} }

  const db = new DatabaseSync(TEST_DB);
  db.exec('PRAGMA foreign_keys = ON;');
  const schemaSQL = readFileSync(join(__dirname, '../src/storage/schema.sql'), 'utf-8');
  db.exec(schemaSQL);

  // Seed sample task and slice
  db.prepare("INSERT INTO projects (id, name) VALUES ('proj_gate', 'Gate Test Project')").run();
  db.prepare("INSERT INTO tasks (id, project_id, title) VALUES ('TSK-GATE-1', 'proj_gate', 'Gate Task')").run();
  db.prepare("INSERT INTO slices (id, task_id, title, path_allowlist) VALUES ('SLC-GATE-1', 'TSK-GATE-1', 'Slice 1', '[\"src/**\"]')").run();

  const { executeGate, runGateSuite } = await import('../src/core/gate-runner.js');

  await t.test('1. executeGate runs passing command, records gate and evidence', async () => {
    const result = await executeGate(db, {
      sliceId: 'SLC-GATE-1',
      gateId: 'G01',
      commitSha: 'commit_abc123',
      verifierSessionId: 'verifier_engine_1',
      command: 'node -e "console.log(\'Build OK\')"'
    });

    assert.strictEqual(result.passed, true);
    assert.strictEqual(result.exitCode, 0);
    assert.ok(result.outputHash, 'Must have output hash');

    // Verify row in gate_runs
    const runRow = db.prepare('SELECT * FROM gate_runs WHERE slice_id = ? AND gate_id = ?').get('SLC-GATE-1', 'G01');
    assert.ok(runRow, 'Gate run row must exist');
    assert.strictEqual(runRow.passed, 1);
  });

  await t.test('2. executeGate handles failing command without crashing engine', async () => {
    const result = await executeGate(db, {
      sliceId: 'SLC-GATE-1',
      gateId: 'G03',
      commitSha: 'commit_abc123',
      verifierSessionId: 'verifier_engine_1',
      command: 'node -e "console.error(\'Test failed\'); process.exit(1)"'
    });

    assert.strictEqual(result.passed, false);
    assert.strictEqual(result.exitCode, 1);

    // Verify row in gate_runs marked failed
    const runRow = db.prepare('SELECT * FROM gate_runs WHERE slice_id = ? AND gate_id = ?').get('SLC-GATE-1', 'G03');
    assert.ok(runRow);
    assert.strictEqual(runRow.passed, 0);
  });

  await t.test('3. runGateSuite evaluates multi-gate suite and updates slice state', async () => {
    // Fresh slice
    db.prepare("INSERT INTO slices (id, task_id, title, path_allowlist) VALUES ('SLC-GATE-2', 'TSK-GATE-1', 'Slice 2', '[\"src/**\"]')").run();

    const suiteResult = await runGateSuite(db, {
      sliceId: 'SLC-GATE-2',
      commitSha: 'commit_def456',
      verifierSessionId: 'verifier_engine_1',
      gates: [
        { gateId: 'G01', command: 'node -e "console.log(\'G01 PASS\')"' },
        { gateId: 'G02', command: 'node -e "console.log(\'G02 PASS\')"' }
      ]
    });

    assert.strictEqual(suiteResult.allPassed, true);
    assert.strictEqual(suiteResult.results.length, 2);

    // Check slice state updated to 'gated'
    const slice = db.prepare('SELECT state FROM slices WHERE id = ?').get('SLC-GATE-2');
    assert.strictEqual(slice.state, 'gated');
  });

  await t.test('4. executeGate forwards authorModel/verifierModel and blocks same-model self-grading', async () => {
    await assert.rejects(() => executeGate(db, {
      sliceId: 'SLC-GATE-1',
      gateId: 'G05',
      commitSha: 'commit_abc123',
      authorSessionId: 's_kiro_1',
      verifierSessionId: 's_kiro_2',
      authorModel: 'claude-sonnet-4.5',
      verifierModel: 'claude-sonnet-4.5',
      command: 'node -e "console.log(1)"'
    }), /SelfGradingError|Author model/i);

    const ok = await executeGate(db, {
      sliceId: 'SLC-GATE-1',
      gateId: 'G05',
      commitSha: 'commit_abc123',
      authorSessionId: 's_kiro_1',
      verifierSessionId: 's_ag_1',
      authorModel: 'claude-sonnet-4.5',
      verifierModel: 'antigravity',
      command: 'node -e "console.log(\'CROSS_OK\')"'
    });
    assert.strictEqual(ok.passed, true);
    const row = db.prepare('SELECT author_model, verifier_model FROM gate_runs WHERE slice_id = ? AND gate_id = ?').get('SLC-GATE-1', 'G05');
    assert.strictEqual(row.author_model, 'claude-sonnet-4.5');
    assert.strictEqual(row.verifier_model, 'antigravity');
  });

  db.close();
  if (existsSync(TEST_DB)) { try { unlinkSync(TEST_DB); } catch {} }
});
