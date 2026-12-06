// Automated Machine-Checked Gate Runner
// Executes verification gates and writes immutable records to SQLite

import { exec } from 'node:child_process';
import { promisify } from 'node:util';
import { assertDistinctAuthorVerifier, recordGateRun, recordEvidence } from './evidence-ledger.js';
import { verifyLocks } from '../cli/lock.js';

const execAsync = promisify(exec);

/**
 * Executes a single gate command, captures output, and records immutable gate record
 * @param {Object} db - SQLite database instance
 * @param {Object} params
 * @param {string} params.sliceId - Slice ID
 * @param {string} params.gateId - Gate identifier (G01..G12)
 * @param {string} params.commitSha - Pinned commit SHA
 * @param {string} params.verifierSessionId - Verifier identifier (cannot equal author)
 * @param {string} params.command - Command to execute
 * @param {string} [params.cwd] - Working directory
 * @param {number} [params.timeoutMs=60000] - Execution timeout
 * @returns {Promise<Object>} Execution result
 */
export async function executeGate(db, params) {
  const {
    sliceId,
    gateId,
    commitSha,
    authorSessionId = null,
    verifierSessionId,
    authorModel = null,
    verifierModel = null,
    command,
    cwd = process.cwd(),
    timeoutMs = 60000
  } = params;

  assertDistinctAuthorVerifier({ authorSessionId, verifierSessionId, authorModel, verifierModel });

  let stdout = '';
  let stderr = '';
  let exitCode = 0;
  let passed = true;

  try {
    const res = await execAsync(command, {
      cwd,
      timeout: timeoutMs,
      maxBuffer: 5 * 1024 * 1024 // 5MB buffer
    });
    stdout = res.stdout || '';
    stderr = res.stderr || '';
    exitCode = 0;
    passed = true;
  } catch (err) {
    stdout = err.stdout || '';
    stderr = err.stderr || err.message || '';
    exitCode = typeof err.code === 'number' ? err.code : 1;
    passed = false;
  }

  const combinedOutput = `${stdout}\n${stderr}`.trim();

  // Record in SQLite gate_runs table
  const gateRecord = recordGateRun(db, {
    sliceId,
    gateId,
    commitSha,
    authorSessionId,
    verifierSessionId,
    authorModel,
    verifierModel,
    command,
    exitCode,
    output: combinedOutput,
    passed: passed ? 1 : 0
  });

  return {
    gateId,
    sliceId,
    passed,
    exitCode,
    outputHash: gateRecord.output_hash,
    stdout,
    stderr
  };
}

/**
 * Runs a full suite of gates for a slice and updates slice state in SQLite
 * @param {Object} db - SQLite database instance
 * @param {Object} params
 * @param {string} params.sliceId - Target slice
 * @param {string} params.commitSha - Pinned commit SHA
 * @param {string} params.verifierSessionId - Verifier identifier
 * @param {Array<Object>} params.gates - [{ gateId, command }]
 * @param {boolean} [params.stopOnFirstFailure=false]
 * @returns {Promise<Object>} Suite results
 */
export async function runGateSuite(db, params) {
  const {
    sliceId,
    commitSha,
    authorSessionId = null,
    verifierSessionId,
    authorModel = null,
    verifierModel = null,
    gates = [],
    stopOnFirstFailure = false
  } = params;

  const results = [];
  let allPassed = true;

  for (const gate of gates) {
    const res = await executeGate(db, {
      sliceId,
      gateId: gate.gateId,
      commitSha,
      authorSessionId,
      verifierSessionId,
      authorModel,
      verifierModel,
      command: gate.command
    });

    results.push(res);

    if (!res.passed) {
      allPassed = false;
      if (stopOnFirstFailure) break;
    }
  }

  let lockGateResult = null;
  if (params.verifyLocks === true) {
    const lockRes = verifyLocks({ targetDir: params.cwd || process.cwd(), runContractTests: true });
    lockGateResult = {
      gateId: 'LOCK-GUARD',
      sliceId,
      passed: lockRes.valid,
      exitCode: lockRes.valid ? 0 : 1,
      failures: lockRes.failures
    };
    results.push(lockGateResult);
    if (!lockRes.valid) allPassed = false;
  }

  // Update slice state
  const newState = allPassed ? 'gated' : 'failed';
  const now = Math.floor(Date.now() / 1000);

  db.prepare(`
    UPDATE slices
    SET state = ?, updated_at = ?
    WHERE id = ?
  `).run(newState, now, sliceId);

  return {
    sliceId,
    allPassed,
    newState,
    results,
    lockGateResult
  };
}

export function verifyLockGate(targetDir = process.cwd(), options = {}) {
  return verifyLocks({ targetDir, runContractTests: options.runContractTests !== false });
}

export default {
  executeGate,
  runGateSuite,
  verifyLockGate
};
