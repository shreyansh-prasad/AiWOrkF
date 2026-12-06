// Senior Software Engineering Rigor: Evidence Ledger, Gate Enforcement & Invariant Registry
import { createHash } from 'node:crypto';

export class SelfGradingError extends Error {
  constructor(message = 'Author session cannot verify its own work. Separation of duties violation.') {
    super(message);
    this.name = 'SelfGradingError';
  }
}

export class AspirationalInvariantError extends Error {
  constructor(message = 'Critical and high-severity invariants must have executable checks (not aspirational).') {
    super(message);
    this.name = 'AspirationalInvariantError';
  }
}

export class MissingGateError extends Error {
  constructor(message) {
    super(message);
    this.name = 'MissingGateError';
  }
}

/**
 * Computes deterministic SHA-256 hash of text/binary output
 * @param {string|Buffer} content
 * @returns {string} Hex SHA-256 hash
 */
export function computeOutputHash(content) {
  return createHash('sha256').update(content || '').digest('hex');
}

/**
 * Records cryptographic evidence of command execution at a pinned commit
 * @param {Object} db - SQLite database instance
 * @param {Object} entry - Evidence payload
 * @returns {Object} Inserted evidence record
 */
export function recordEvidence(db, entry) {
  const {
    taskId = null,
    sliceId = null,
    kind,
    commitSha,
    command,
    exitCode,
    output = '',
    artifactPath = null
  } = entry;

  const outputHash = computeOutputHash(output);
  const now = Math.floor(Date.now() / 1000);

  const stmt = db.prepare(`
    INSERT INTO evidence_ledger (
      task_id, slice_id, kind, commit_sha, command, exit_code, output_hash, artifact_path, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  const info = stmt.run(
    taskId,
    sliceId,
    kind,
    commitSha,
    command,
    exitCode,
    outputHash,
    artifactPath,
    now
  );

  return {
    id: info.lastInsertRowid,
    task_id: taskId,
    slice_id: sliceId,
    kind,
    commit_sha: commitSha,
    command,
    exit_code: exitCode,
    output_hash: outputHash,
    artifact_path: artifactPath,
    created_at: now
  };
}

/**
 * Verifies that valid cryptographic evidence exists at a pinned commit SHA
 * @param {Object} db - SQLite database instance
 * @param {Object} criteria - Search criteria { taskId, kind, commitSha }
 * @returns {Object|null} Verified evidence record or null
 */
export function verifyEvidence(db, criteria) {
  const { taskId, kind, commitSha } = criteria;

  const stmt = db.prepare(`
    SELECT * FROM evidence_ledger
    WHERE task_id = ? AND kind = ? AND commit_sha = ?
    ORDER BY created_at DESC
    LIMIT 1
  `);

  return stmt.get(taskId, kind, commitSha) || null;
}

/**
 * Enforces separation of duties across both sessions and model/agent tiers.
 */
export function assertDistinctAuthorVerifier({
  authorSessionId = null,
  verifierSessionId = null,
  authorModel = null,
  verifierModel = null
} = {}) {
  const normAuthorSess = authorSessionId ? String(authorSessionId).trim() : '';
  const normVerifierSess = verifierSessionId ? String(verifierSessionId).trim() : '';
  if (normAuthorSess && normVerifierSess && normAuthorSess === normVerifierSess) {
    throw new SelfGradingError(`Author session "${normAuthorSess}" cannot verify its own work. Verifier must be distinct.`);
  }
  const normAuthor = authorModel ? String(authorModel).trim().toLowerCase() : '';
  const normVerifier = verifierModel ? String(verifierModel).trim().toLowerCase() : '';
  if (normAuthor && normVerifier && normAuthor === normVerifier) {
    throw new SelfGradingError(`Author model "${authorModel}" cannot verify its own work across sessions. Verifier model tier must be distinct.`);
  }
}

/**
 * Records a machine-checked gate run (enforcing separation of author vs verifier)
 * @param {Object} db - SQLite database instance
 * @param {Object} gateEntry - Gate execution details
 * @returns {Object} Inserted gate record
 */
export function recordGateRun(db, gateEntry) {
  const {
    sliceId,
    gateId,
    commitSha,
    authorSessionId = null,
    verifierSessionId,
    authorModel = null,
    verifierModel = null,
    command,
    exitCode,
    output = '',
    passed = 1
  } = gateEntry;

  if (!verifierSessionId || !String(verifierSessionId).trim()) {
    throw new SelfGradingError('Verifier session ID is required for gate verification.');
  }

  assertDistinctAuthorVerifier({ authorSessionId, verifierSessionId, authorModel, verifierModel });

  const outputHash = computeOutputHash(output);
  const now = Math.floor(Date.now() / 1000);

  const stmt = db.prepare(`
    INSERT INTO gate_runs (
      slice_id, gate_id, commit_sha, author_session_id, verifier_session_id,
      author_model, verifier_model, command, exit_code, output_hash, passed, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  const info = stmt.run(
    sliceId,
    gateId,
    commitSha,
    authorSessionId,
    verifierSessionId,
    authorModel,
    verifierModel,
    command,
    exitCode,
    outputHash,
    passed ? 1 : 0,
    now
  );

  return {
    id: info.lastInsertRowid,
    slice_id: sliceId,
    gate_id: gateId,
    commit_sha: commitSha,
    verifier_session_id: verifierSessionId,
    author_model: authorModel,
    verifier_model: verifierModel,
    passed: passed ? 1 : 0,
    output_hash: outputHash
  };
}

/**
 * Asserts that all required gates have passed for a slice
 * @param {Object} db - SQLite database instance
 * @param {string} sliceId - Slice identifier
 * @param {Array<string>} requiredGates - List of gate IDs (e.g. ['G01', 'G03'])
 * @returns {Object} { allPassed: true, gates: Array }
 */
export function assertGatesPassed(db, sliceId, requiredGates = []) {
  if (!Array.isArray(requiredGates) || requiredGates.length === 0) {
    return { allPassed: true, gates: [] };
  }

  const stmt = db.prepare(`
    SELECT gate_id, passed, commit_sha, output_hash, created_at
    FROM gate_runs
    WHERE slice_id = ?
    ORDER BY created_at DESC
  `);

  const runs = stmt.all(sliceId);
  const latestByGate = new Map();
  for (const r of runs) {
    if (!latestByGate.has(r.gate_id)) {
      latestByGate.set(r.gate_id, r);
    }
  }

  const missingOrFailed = [];
  for (const gate of requiredGates) {
    const record = latestByGate.get(gate);
    if (!record) {
      missingOrFailed.push(`Missing required gate: ${gate}`);
    } else if (record.passed !== 1) {
      missingOrFailed.push(`Gate ${gate} failed (exit code non-zero)`);
    }
  }

  if (missingOrFailed.length > 0) {
    throw new MissingGateError(`Slice ${sliceId} failed gate requirements: ${missingOrFailed.join(', ')}`);
  }

  return {
    allPassed: true,
    gates: Array.from(latestByGate.values())
  };
}

/**
 * Registers a system invariant
 * @param {Object} db - SQLite database instance
 * @param {Object} inv - Invariant specification
 * @returns {Object} Inserted invariant
 */
export function registerInvariant(db, inv) {
  const { id, statement, scope, severity, checkKind, checkRef = null } = inv;

  // Non-negotiable: Critical and High invariants must have an executable check
  if ((severity === 'critical' || severity === 'high') && checkKind === 'aspirational') {
    throw new AspirationalInvariantError(`Critical invariant "${id}" must have an executable check, not "aspirational".`);
  }

  const now = Math.floor(Date.now() / 1000);
  const stmt = db.prepare(`
    INSERT INTO invariants (id, statement, scope, severity, check_kind, check_ref, status, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, 'active', ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      statement = excluded.statement,
      scope = excluded.scope,
      severity = excluded.severity,
      check_kind = excluded.check_kind,
      check_ref = excluded.check_ref,
      updated_at = excluded.updated_at
  `);

  stmt.run(id, statement, scope, severity, checkKind, checkRef, now, now);

  return {
    id,
    statement,
    scope,
    severity,
    check_kind: checkKind,
    check_ref: checkRef,
    status: 'active'
  };
}

/**
 * Retrieves an invariant by ID
 * @param {Object} db - SQLite database instance
 * @param {string} id - Invariant ID
 * @returns {Object|null}
 */
export function getInvariant(db, id) {
  return db.prepare('SELECT * FROM invariants WHERE id = ?').get(id) || null;
}

export default {
  recordEvidence,
  verifyEvidence,
  assertDistinctAuthorVerifier,
  recordGateRun,
  assertGatesPassed,
  registerInvariant,
  getInvariant,
  computeOutputHash,
  SelfGradingError,
  AspirationalInvariantError,
  MissingGateError
};
