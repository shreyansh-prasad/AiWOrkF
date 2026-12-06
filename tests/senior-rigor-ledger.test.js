// Unit tests for Senior Engineering Rigor: Evidence Ledger, Machine Gates, and Scope Sentry
import test from 'node:test';
import assert from 'node:assert';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync, unlinkSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

test('Senior Engineering Rigor: Evidence Ledger, Gate Runner & Scope Sentry', async (t) => {
  const TEST_DB = join(__dirname, 'test_rigor.db');
  if (existsSync(TEST_DB)) unlinkSync(TEST_DB);

  const db = new DatabaseSync(TEST_DB);
  db.exec('PRAGMA foreign_keys = ON;');
  const schemaSQL = readFileSync(join(__dirname, '../src/storage/schema.sql'), 'utf-8');
  db.exec(schemaSQL);

  // Dynamically import modules to test
  const { 
    recordEvidence, 
    verifyEvidence, 
    recordGateRun, 
    assertGatesPassed,
    registerInvariant,
    getInvariant
  } = await import('../src/core/evidence-ledger.js');

  const { validateScope, ScopeViolationError, BlastRadiusExceededError } = await import('../src/core/scope-sentry.js');

  await t.test('1. Schema existence: slices, gate_runs, evidence_ledger, invariants', () => {
    const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map(r => r.name);
    assert.ok(tables.includes('slices'), 'slices table must exist');
    assert.ok(tables.includes('slice_edges'), 'slice_edges table must exist');
    assert.ok(tables.includes('gate_runs'), 'gate_runs table must exist');
    assert.ok(tables.includes('evidence_ledger'), 'evidence_ledger table must exist');
    assert.ok(tables.includes('invariants'), 'invariants table must exist');

    // Seed parent project, task, and slice to satisfy foreign keys
    db.prepare("INSERT INTO projects (id, name) VALUES ('proj_test', 'Test Project')").run();
    db.prepare("INSERT INTO tasks (id, project_id, title) VALUES ('TSK-001', 'proj_test', 'Senior Rigor Task')").run();
    db.prepare("INSERT INTO slices (id, task_id, title, path_allowlist) VALUES ('SLC-001', 'TSK-001', 'Slice 1', '[\"src/**\"]')").run();
  });

  await t.test('2. Evidence Ledger: Cryptographic proof of command execution', () => {
    const sampleOutput = 'PASS: 42 tests passed\nOK';
    const evidence = recordEvidence(db, {
      taskId: 'TSK-001',
      sliceId: 'SLC-001',
      kind: 'red_test_failing',
      commitSha: 'a1b2c3d4e5f6',
      command: 'npm test',
      exitCode: 1,
      output: 'FAIL: Expected true but got false',
      artifactPath: 'artifacts/reproducer.log'
    });

    assert.ok(evidence.id, 'Must generate evidence ID');
    assert.ok(evidence.output_hash, 'Must compute SHA-256 output hash');
    assert.strictEqual(evidence.exit_code, 1);
    assert.strictEqual(evidence.kind, 'red_test_failing');

    // Verify evidence retrieval
    const verified = verifyEvidence(db, {
      taskId: 'TSK-001',
      kind: 'red_test_failing',
      commitSha: 'a1b2c3d4e5f6'
    });
    assert.ok(verified, 'Must verify existing evidence');
    assert.strictEqual(verified.output_hash, evidence.output_hash);

    // Stale/wrong commit SHA verification fails
    const stale = verifyEvidence(db, {
      taskId: 'TSK-001',
      kind: 'red_test_failing',
      commitSha: 'deadbeef0000'
    });
    assert.strictEqual(stale, null, 'Must reject stale commit SHA evidence');
  });

  await t.test('3. Gate Runner: Rejects author self-grading & validates required gates', () => {
    // Rejection of author self-grading
    assert.throws(() => {
      recordGateRun(db, {
        sliceId: 'SLC-001',
        gateId: 'G01',
        commitSha: 'a1b2c3d',
        authorSessionId: 'sess_author_123',
        verifierSessionId: 'sess_author_123', // Self-grading!
        command: 'npm run build',
        exitCode: 0,
        output: 'Build succeeded',
        passed: 1
      });
    }, /SelfGradingError|author cannot verify/i);

    // Valid independent verifier records gate
    const gate1 = recordGateRun(db, {
      sliceId: 'SLC-001',
      gateId: 'G01',
      commitSha: 'a1b2c3d',
      authorSessionId: 'sess_author_123',
      verifierSessionId: 'sess_verifier_999',
      command: 'npm run build',
      exitCode: 0,
      output: 'Build succeeded',
      passed: 1
    });
    assert.strictEqual(gate1.passed, 1);

    const gate3 = recordGateRun(db, {
      sliceId: 'SLC-001',
      gateId: 'G03',
      commitSha: 'a1b2c3d',
      authorSessionId: 'sess_author_123',
      verifierSessionId: 'sess_verifier_999',
      command: 'npm test',
      exitCode: 0,
      output: 'Tests green',
      passed: 1
    });

    // All required gates present
    const gateCheck = assertGatesPassed(db, 'SLC-001', ['G01', 'G03']);
    assert.strictEqual(gateCheck.allPassed, true);

    // Missing gate throws
    assert.throws(() => {
      assertGatesPassed(db, 'SLC-001', ['G01', 'G03', 'G04']);
    }, /Missing required gate|G04/i);

    // Same model across different sessions must ALSO be rejected as self-grading
    assert.throws(() => {
      recordGateRun(db, {
        sliceId: 'SLC-001',
        gateId: 'G04',
        commitSha: 'a1b2c3d',
        authorSessionId: 'kiro_sess_1',
        verifierSessionId: 'kiro_sess_2',
        authorModel: 'claude-sonnet-4.5',
        verifierModel: 'Claude-Sonnet-4.5',
        command: 'npm test',
        exitCode: 0,
        output: 'Tests green',
        passed: 1
      });
    }, /SelfGradingError|Author model/i);

    // Distinct model tiers across author & verifier succeed and persist metadata
    const crossGate = recordGateRun(db, {
      sliceId: 'SLC-001',
      gateId: 'G04',
      commitSha: 'a1b2c3d',
      authorSessionId: 'kiro_sess_1',
      verifierSessionId: 'antigravity_sess_2',
      authorModel: 'claude-sonnet-4.5',
      verifierModel: 'antigravity',
      command: 'npm test',
      exitCode: 0,
      output: 'Verified',
      passed: 1
    });
    assert.strictEqual(crossGate.author_model, 'claude-sonnet-4.5');
    assert.strictEqual(crossGate.verifier_model, 'antigravity');
  });

  await t.test('4. Scope Sentry: Enforces path allowlist and blast-radius limits', () => {
    const allowlist = ['src/core/**/*.js', 'tests/*.test.js'];

    // Valid touched files
    const valid = validateScope({
      touchedFiles: ['src/core/evidence-ledger.js', 'tests/senior-rigor.test.js'],
      pathAllowlist: allowlist,
      maxFiles: 8,
      maxLoc: 300,
      changedLoc: 140
    });
    assert.strictEqual(valid.allowed, true);

    // Out-of-scope write throws ScopeViolationError
    assert.throws(() => {
      validateScope({
        touchedFiles: ['src/core/evidence-ledger.js', 'package.json'], // package.json not in allowlist
        pathAllowlist: allowlist,
        maxFiles: 8,
        maxLoc: 300,
        changedLoc: 50
      });
    }, ScopeViolationError);

    // Exceeding max files throws BlastRadiusExceededError
    assert.throws(() => {
      validateScope({
        touchedFiles: Array.from({ length: 9 }, (_, i) => `src/core/file${i}.js`),
        pathAllowlist: ['src/core/**/*.js'],
        maxFiles: 8,
        maxLoc: 300,
        changedLoc: 100
      });
    }, BlastRadiusExceededError);

    // Exceeding max LOC throws BlastRadiusExceededError
    assert.throws(() => {
      validateScope({
        touchedFiles: ['src/core/file1.js'],
        pathAllowlist: ['src/core/**/*.js'],
        maxFiles: 8,
        maxLoc: 300,
        changedLoc: 450 // Exceeds 300
      });
    }, BlastRadiusExceededError);
  });

  await t.test('5. Invariants: Register and enforce non-aspirational checks', () => {
    // Aspirational check for critical invariant throws
    assert.throws(() => {
      registerInvariant(db, {
        id: 'INV-001',
        statement: 'Account balances must never be negative',
        scope: 'billing',
        severity: 'critical',
        checkKind: 'aspirational', // Illegal for critical
        checkRef: null
      });
    }, /AspirationalInvariantError|Critical invariant must have executable check/i);

    // Valid invariant
    const inv = registerInvariant(db, {
      id: 'INV-001',
      statement: 'Account balances must never be negative',
      scope: 'billing',
      severity: 'critical',
      checkKind: 'test',
      checkRef: 'tests/billing.test.js#test-non-negative'
    });
    assert.strictEqual(inv.id, 'INV-001');

    const fetched = getInvariant(db, 'INV-001');
    assert.strictEqual(fetched.statement, 'Account balances must never be negative');
    assert.strictEqual(fetched.severity, 'critical');
  });

  db.close();
  if (existsSync(TEST_DB)) unlinkSync(TEST_DB);
});
