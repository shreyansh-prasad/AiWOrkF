#!/usr/bin/env node
// Deterministic Anti-Overwrite Lock Registry, Diff Guard & Antigravity Hook Engine
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export const DEFAULT_MAX_LOCKS = 20;
const PREFLIGHT_TTL_MS = 30 * 60 * 1000;
const LARGE_DELETE_LINE_THRESHOLD = 25;
const TEST_FILE_RE = /(?:^|\/)(?:tests?\/.*\.(?:test|spec)\.[cm]?[jt]s|.*(?:\.test|\.spec)\.[cm]?[jt]s|test_.*\.py|.*_test\.(?:go|py))$/i;
const TEST_WEAKEN_ADD_RE = /\.(?:skip|only|todo)\s*\(|\bxit\s*\(|\bxtest\s*\(|\bxdescribe\s*\(/;
const ASSERTION_OR_TEST_RE = /\b(?:assert\.\w+|assert\s*\(|expect\s*\(|it\s*\(|test\s*\(|t\.test\s*\(|def\s+test_|#\[test\])/g;
const DOC_GUARD_FILE_RE = /^(?:docs\/|specs\/|AGENTS\.md$|ARCHITECTURE\.md$)/i;

export function toPosixRel(targetPath, repoRoot) {
  if (!targetPath) return '';
  const raw = String(targetPath).trim();
  const abs = path.isAbsolute(raw) ? path.resolve(raw) : path.resolve(repoRoot, raw);
  const root = path.resolve(repoRoot);
  const rel = path.relative(root, abs);
  return rel.replace(/\\/g, '/');
}

export function sha256Normalized(text) {
  return crypto.createHash('sha256').update(String(text || '').replace(/\r\n/g, '\n'), 'utf8').digest('hex');
}

export function matchesGlob(relPath, globPattern) {
  if (!relPath || !globPattern) return false;
  const norm = String(relPath).replace(/\\/g, '/').replace(/^\.\//, '');
  const pat = String(globPattern).replace(/\\/g, '/').replace(/^\.\//, '');
  if (norm === pat) return true;

  let regexStr = '^';
  for (let i = 0; i < pat.length; i++) {
    const ch = pat[i];
    if (ch === '*') {
      if (pat[i + 1] === '*') {
        if (pat[i + 2] === '/') {
          regexStr += '(?:.+/)?';
          i += 2;
        } else {
          regexStr += '.*';
          i += 1;
        }
      } else {
        regexStr += '[^/]*';
      }
    } else if (ch === '?') {
      regexStr += '[^/]';
    } else if ('\\^$.|+()[]{}'.includes(ch)) {
      regexStr += '\\' + ch;
    } else {
      regexStr += ch;
    }
  }
  regexStr += '$';
  return new RegExp(regexStr, 'i').test(norm);
}

export function loadRegistry(repoRoot = process.cwd()) {
  const regPath = path.join(path.resolve(repoRoot), '.locks', 'registry.json');
  if (!fs.existsSync(regPath)) {
    return { version: 1, maxLocks: DEFAULT_MAX_LOCKS, locks: [], exists: false, path: regPath };
  }
  const raw = fs.readFileSync(regPath, 'utf8');
  const parsed = JSON.parse(raw || '{}');
  const locks = Array.isArray(parsed.locks) ? parsed.locks : [];
  const maxLocks = Number.isFinite(Number(parsed.maxLocks)) ? Number(parsed.maxLocks) : DEFAULT_MAX_LOCKS;
  return { version: parsed.version || 1, maxLocks, locks, exists: true, path: regPath };
}

export function renderLocksSummary(repoRoot = process.cwd(), maxLines = 15) {
  const reg = loadRegistry(repoRoot);
  const active = reg.locks.filter(l => l && l.status === 'active');
  if (active.length === 0) return '';

  const lines = ['<!-- LOCKS:BEGIN (Auto-generated; do not rewrite past ratified locks) -->'];
  for (const lock of active) {
    if (lines.length >= maxLines - 1) break;
    const stmt = String(lock.statement || '').replace(/\s+/g, ' ').trim();
    const shortStmt = stmt.length > 105 ? `${stmt.slice(0, 102)}...` : stmt;
    const guardList = (lock.guards || []).map(g => g.path).filter(Boolean).slice(0, 2).join(', ');
    lines.push(`- ${lock.id} [${lock.kind || 'behavior'}] (${guardList || 'repo'}): ${shortStmt}`);
  }
  if (active.length > maxLines - 2) {
    lines.push(`- (+${active.length - (maxLines - 2)} more in .locks/registry.json)`);
  }
  lines.push('<!-- LOCKS:END -->');
  return lines.slice(0, maxLines).join('\n');
}

function runGit(repoRoot, args) {
  return execFileSync('git', args, { cwd: repoRoot, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
}

function parseUnifiedDiffByFile(diffText) {
  const byFile = new Map();
  let curFile = null;
  for (const line of String(diffText || '').split(/\r?\n/)) {
    if (line.startsWith('diff --git ')) {
      const m = line.match(/^diff --git a\/.+ b\/(.+)$/);
      curFile = m ? m[1].trim() : null;
      if (curFile && !byFile.has(curFile)) byFile.set(curFile, { added: [], removed: [] });
      continue;
    }
    if (!curFile) continue;
    if (line.startsWith('+++ ') || line.startsWith('--- ') || line.startsWith('@@')) continue;
    if (line.startsWith('+')) byFile.get(curFile).added.push(line.slice(1));
    else if (line.startsWith('-')) byFile.get(curFile).removed.push(line.slice(1));
  }
  return byFile;
}

function collectGitWorkspaceChanges(repoRoot) {
  const gitDir = path.join(repoRoot, '.git');
  if (!fs.existsSync(gitDir)) {
    return { hasGit: false, changedFiles: [], byFile: new Map() };
  }

  let hasHead = true;
  try {
    runGit(repoRoot, ['rev-parse', '--verify', 'HEAD']);
  } catch {
    hasHead = false;
  }

  const diffText = hasHead ? runGit(repoRoot, ['diff', '-U0', 'HEAD']) : runGit(repoRoot, ['diff', '--cached', '-U0']);
  const byFile = parseUnifiedDiffByFile(diffText);

  const untrackedOut = runGit(repoRoot, ['ls-files', '--others', '--exclude-standard']);
  for (const relRaw of untrackedOut.split(/\r?\n/)) {
    const rel = relRaw.trim().replace(/\\/g, '/');
    if (!rel) continue;
    const abs = path.join(repoRoot, rel);
    try {
      const stat = fs.statSync(abs);
      if (stat.isFile() && stat.size <= 512 * 1024 && !byFile.has(rel)) {
        const content = fs.readFileSync(abs, 'utf8');
        byFile.set(rel, { added: content.split(/\r?\n/), removed: [], isUntracked: true });
      }
    } catch {}
  }

  return { hasGit: true, changedFiles: Array.from(byFile.keys()), byFile };
}

function countPatternMatches(text, regex) {
  const m = String(text || '').match(new RegExp(regex.source, regex.flags));
  return m ? m.length : 0;
}

function checkTestDiffWeakening(relPath, addedText, removedText) {
  if (!TEST_FILE_RE.test(relPath)) return null;
  const codeLevelSkipRe = /(?:^|\r?\n)\s*(?:(?:it|test|describe|t\.test)\.(?:skip|only|todo)\s*\(|(?:xit|xtest|xdescribe)\s*\()/;
  if (codeLevelSkipRe.test(addedText)) {
    return `test_weakening: added .skip/.only/.todo/xit in ${relPath}`;
  }
  const removedAssertions = countPatternMatches(removedText, ASSERTION_OR_TEST_RE);
  const addedAssertions = countPatternMatches(addedText, ASSERTION_OR_TEST_RE);
  if (removedAssertions > 0 && removedAssertions > addedAssertions) {
    return `test_weakening: removed ${removedAssertions - addedAssertions} assertion/test block(s) in ${relPath}`;
  }
  return null;
}

function getActiveRejectedDocPatterns(locks) {
  const out = [];
  for (const lock of locks) {
    if (lock.status !== 'active') continue;
    for (const rej of lock.rejected || []) {
      if (rej && rej.docForbiddenRegex) {
        out.push({ lockId: lock.id, what: rej.what, regex: new RegExp(rej.docForbiddenRegex, 'i') });
      }
    }
  }
  return out;
}

export function verifyLocks(options = {}) {
  const repoRoot = path.resolve(options.targetDir || process.cwd());
  const runContractTests = options.runContractTests !== false;
  const runAllContracts = Boolean(options.runAllContracts);
  const gitRef = options.gitRef || 'locks-baseline';

  const reg = loadRegistry(repoRoot);
  if (!reg.exists) {
    return { valid: true, skipped: true, reason: 'no_locks_registry', failures: [], warnings: [], checkedLocks: 0 };
  }

  const failures = [];
  const warnings = [];
  const active = reg.locks.filter(l => l && l.status === 'active');

  if (active.length > reg.maxLocks) {
    failures.push(`lock_cap_exceeded: ${active.length} active locks exceed maxLocks=${reg.maxLocks}`);
  }

  const changes = options.byFile
    ? { hasGit: false, changedFiles: Array.from(options.byFile.keys()), byFile: options.byFile }
    : collectGitWorkspaceChanges(repoRoot);

  let baselineRefExists = false;
  if (changes.hasGit) {
    try {
      runGit(repoRoot, ['rev-parse', '--verify', gitRef]);
      baselineRefExists = true;
    } catch {}
  }

  const docPatterns = getActiveRejectedDocPatterns(active);

  // 1. Diff-level scans: forbidden regexes, test-weakening linter, anti-revisionist docs
  for (const [relPath, hunks] of changes.byFile.entries()) {
    const addedText = (hunks.added || []).join('\n');
    const removedText = (hunks.removed || []).join('\n');

    for (const lock of active) {
      if (!hunks.isUntracked && lock.contractTest?.path && relPath === lock.contractTest.path.replace(/\\/g, '/')) {
        failures.push(`contract_test_modified: ${lock.id} (${relPath}) cannot be altered without human override`);
      }
      for (const forb of lock.forbidden || []) {
        if (!forb?.regex) continue;
        if (!forb.glob || matchesGlob(relPath, forb.glob)) {
          const re = new RegExp(forb.regex, forb.flags || 'i');
          if (re.test(addedText)) {
            failures.push(`forbidden_pattern: ${lock.id} blocked rejected pattern /${forb.regex}/ in ${relPath}`);
          }
        }
      }
    }

    const weakReason = checkTestDiffWeakening(relPath, addedText, removedText);
    if (weakReason) failures.push(weakReason);

    if (DOC_GUARD_FILE_RE.test(relPath) && addedText) {
      for (const dp of docPatterns) {
        if (dp.regex.test(addedText)) {
          failures.push(`revisionist_doc_conflict: ${dp.lockId} docs cannot adopt rejected "${dp.what}" in ${relPath}`);
        }
      }
    }
  }

  // 2. Contract test hash integrity & optional execution
  for (const lock of active) {
    if (lock.contractTest?.path) {
      const testRel = lock.contractTest.path.replace(/\\/g, '/');
      const testAbs = path.join(repoRoot, testRel);
      if (!fs.existsSync(testAbs)) {
        failures.push(`contract_test_missing: ${lock.id} (${testRel})`);
        continue;
      }

      if (lock.contractTest.sha256) {
        const curHash = sha256Normalized(fs.readFileSync(testAbs, 'utf8'));
        if (curHash !== lock.contractTest.sha256) {
          failures.push(`hash_mismatch: ${lock.id} (${testRel}) working tree hash differs from pinned sha256`);
        }
        if (baselineRefExists) {
          try {
            const baseText = runGit(repoRoot, ['show', `${gitRef}:${testRel}`]);
            const baseHash = sha256Normalized(baseText);
            if (baseHash !== lock.contractTest.sha256) {
              failures.push(`baseline_hash_mismatch: ${lock.id} (${testRel}) differs from ${gitRef}`);
            }
          } catch {
            // Lock added after initial baseline tag; check HEAD if tracked
          }
        }
      }

      const guardTouched = (lock.guards || []).some(g => g?.path && changes.changedFiles.includes(g.path.replace(/\\/g, '/')));
      if (runContractTests && (runAllContracts || guardTouched)) {
        try {
          execFileSync(process.execPath, ['--test', testAbs], { cwd: repoRoot, stdio: 'pipe', timeout: 15000 });
        } catch (err) {
          failures.push(`contract_test_failed: ${lock.id} (${testRel}) exited ${err?.status || 1}`);
        }
      }
    }
  }

  const dedupedFailures = Array.from(new Set(failures));
  return {
    valid: dedupedFailures.length === 0,
    failures: dedupedFailures,
    warnings,
    checkedLocks: active.length
  };
}

function getPreflightAckPath(repoRoot) {
  return path.join(path.resolve(repoRoot), '.locks', '.preflight-ack');
}

function readPreflightAcks(repoRoot) {
  const ackPath = getPreflightAckPath(repoRoot);
  if (!fs.existsSync(ackPath)) return {};
  try {
    return JSON.parse(fs.readFileSync(ackPath, 'utf8') || '{}');
  } catch {
    return {};
  }
}

function hasValidPreflightAck(repoRoot, relPath, lockIds) {
  const acks = readPreflightAcks(repoRoot);
  const now = Date.now();
  const norm = relPath.replace(/\\/g, '/');
  if (acks[norm] && Number(acks[norm].expiresAt) > now) return true;
  for (const id of lockIds) {
    if (acks[id] && Number(acks[id].expiresAt) > now) return true;
  }
  return false;
}

export function runLockPreflight(repoRoot = process.cwd(), targetOrLockId = '') {
  const root = path.resolve(repoRoot);
  const reg = loadRegistry(root);
  const normTarget = targetOrLockId ? toPosixRel(targetOrLockId, root) : '';
  const active = reg.locks.filter(l => l && l.status === 'active');

  const matched = normTarget
    ? active.filter(l =>
        l.id.toLowerCase() === targetOrLockId.toLowerCase() ||
        (l.guards || []).some(g => g?.path && (g.path.replace(/\\/g, '/') === normTarget || matchesGlob(normTarget, g.path)))
      )
    : active;

  const locksToInspect = matched.length > 0 ? matched : active;
  const gitHistory = [];
  if (fs.existsSync(path.join(root, '.git'))) {
    const queryPath = (normTarget && fs.existsSync(path.join(root, normTarget))) ? normTarget : (locksToInspect[0]?.guards?.[0]?.path || '');
    if (queryPath) {
      try {
        const logOut = runGit(root, ['log', '-n', '5', '--oneline', '--', queryPath]);
        gitHistory.push(...logOut.trim().split(/\r?\n/).filter(Boolean));
      } catch {}
    }
  }

  const hypothesisOrder = [
    '1. Selector or attribute drift on target node',
    '2. Hover/pointer/timing race or unmounted portal',
    '3. Stale container or CSS/DOM hiding interference',
    '4. Locale / account / A-B UI variant difference',
    '5. Platform removal (LAST resort; requires DOM dump / screenshot + human supersede)'
  ];

  // Record short-lived ack so guarded refactor can proceed once diagnosed
  const ackDir = path.join(root, '.locks');
  if (fs.existsSync(ackDir) || locksToInspect.length > 0) {
    fs.mkdirSync(ackDir, { recursive: true });
    const acks = readPreflightAcks(root);
    const expiresAt = Date.now() + PREFLIGHT_TTL_MS;
    if (normTarget) acks[normTarget] = { ts: Date.now(), expiresAt };
    for (const l of locksToInspect) {
      acks[l.id] = { ts: Date.now(), expiresAt };
      for (const g of l.guards || []) {
        if (g?.path) acks[g.path.replace(/\\/g, '/')] = { ts: Date.now(), expiresAt };
      }
    }
    fs.writeFileSync(getPreflightAckPath(root), JSON.stringify(acks, null, 2), 'utf8');
  }

  return {
    target: normTarget || '(all)',
    locks: locksToInspect.map(l => ({
      id: l.id,
      kind: l.kind,
      statement: l.statement,
      lastGreen: l.premise?.lastGreen || null,
      claim: l.premise?.claim || null,
      rejected: l.rejected || []
    })),
    gitHistory,
    hypothesisOrder,
    receiptPath: getPreflightAckPath(root)
  };
}

export function proposeLock(repoRoot = process.cwd(), proposal = {}) {
  const root = path.resolve(repoRoot);
  const id = String(proposal.id || `LOCK-PROP-${Date.now()}`).replace(/[^a-zA-Z0-9_-]/g, '');
  const propDir = path.join(root, '.locks', 'proposed');
  fs.mkdirSync(propDir, { recursive: true });
  const draftPath = path.join(propDir, `${id}.json`);
  const payload = {
    ...proposal,
    id,
    status: 'proposed',
    proposedAt: new Date().toISOString()
  };
  fs.writeFileSync(draftPath, JSON.stringify(payload, null, 2) + '\n', 'utf8');
  return { success: true, draftPath, id };
}

export function ratifyContractHash(repoRoot = process.cwd(), lockId, options = {}) {
  if (!options.allowNonTtyForTest && !process.stdin?.isTTY) {
    throw new Error('Human TTY required to ratify/update lock hashes.');
  }
  const root = path.resolve(repoRoot);
  const reg = loadRegistry(root);
  const lock = reg.locks.find(l => l.id === lockId);
  if (!lock) throw new Error(`Lock not found: ${lockId}`);
  if (!lock.contractTest?.path) throw new Error(`Lock ${lockId} has no contractTest.path`);

  const absTest = path.join(root, lock.contractTest.path);
  const nextSha = sha256Normalized(fs.readFileSync(absTest, 'utf8'));
  lock.contractTest.sha256 = nextSha;
  lock.ratifiedAt = new Date().toISOString().slice(0, 10);
  fs.writeFileSync(reg.path, JSON.stringify({ version: reg.version, maxLocks: reg.maxLocks, locks: reg.locks }, null, 2) + '\n', 'utf8');
  fs.appendFileSync(path.join(root, '.locks', 'audit.log'), `${new Date().toISOString()} RATIFY ${lockId} sha256=${nextSha}\n`, 'utf8');
  return { success: true, id: lockId, sha256: nextSha };
}

function extractMutationDetails(toolName, args = {}) {
  const targetFile = args.Path || args.TargetFile || args.file_path || args.AbsolutePath || args.path || '';
  const addedChunks = [];
  const removedChunks = [];

  if (Array.isArray(args.Edits)) {
    for (const e of args.Edits) {
      if (e?.Replacement !== undefined) addedChunks.push(String(e.Replacement));
      if (e?.Target !== undefined) removedChunks.push(String(e.Target));
    }
  }
  if (Array.isArray(args.ReplacementChunks)) {
    for (const c of args.ReplacementChunks) {
      if (c?.ReplacementContent !== undefined) addedChunks.push(String(c.ReplacementContent));
      if (c?.TargetContent !== undefined) removedChunks.push(String(c.TargetContent));
    }
  }
  if (args.Replacement !== undefined) addedChunks.push(String(args.Replacement));
  if (args.ReplacementContent !== undefined) addedChunks.push(String(args.ReplacementContent));
  if (args.Target !== undefined) removedChunks.push(String(args.Target));
  if (args.TargetContent !== undefined) removedChunks.push(String(args.TargetContent));

  const fullContent = args.Content ?? args.CodeContent ?? null;
  return {
    toolName: String(toolName || '').toLowerCase(),
    targetFile: String(targetFile || ''),
    addedText: fullContent !== null ? String(fullContent) : addedChunks.join('\n'),
    removedText: removedChunks.join('\n'),
    isFullWrite: fullContent !== null
  };
}

function checkShellCommandSafety(cmdLine, repoRoot, activeLocks) {
  const cmd = String(cmdLine || '').trim();
  if (!cmd) return { decision: 'allow' };

  const writeOrDeleteOp = /(?:remove-item|del\s|erase\s|\brm\b|\bmv\b|move-item|rename-item|set-content|add-content|out-file|clear-content|\btee\b|sed\s+-i|truncate\b|git\s+checkout\s+--|git\s+reset\s+--hard|git\s+tag\s+-d|git\s+update-ref|>{1,2}\s*[^\s&|]+)/i;
  if (!writeOrDeleteOp.test(cmd)) return { decision: 'allow' };

  if (/(?:\.locks[/\\]registry\.json|tests[/\\]locks[/\\]|locks-baseline)/i.test(cmd)) {
    return {
      decision: 'force_ask',
      reason: 'Shell command modifies or deletes protected lock registry, pinned lock tests, or baseline ref.'
    };
  }

  if (/(?:^|[\s"'/\\])tests[/\\]/i.test(cmd)) {
    return {
      decision: 'force_ask',
      reason: 'Shell command mutates existing test directory via shell; confirm intentional test change.'
    };
  }

  for (const lock of activeLocks) {
    for (const forb of lock.forbidden || []) {
      if (forb?.regex && new RegExp(forb.regex, 'i').test(cmd)) {
        return { decision: 'deny', reason: `Blocked by ${lock.id}: command contains rejected pattern /${forb.regex}/.` };
      }
    }
  }

  return { decision: 'allow' };
}

export function evaluateHookEvent(hookEventName, payload = {}) {
  const repoRoot = path.resolve(payload.cwd || payload.workspacePaths?.[0] || process.cwd());
  const reg = loadRegistry(repoRoot);
  const activeLocks = reg.locks.filter(l => l && l.status === 'active');

  if (hookEventName === 'SessionStart') {
    const msgs = [];
    if (!fs.existsSync(path.join(repoRoot, '.git'))) {
      msgs.push('[Lock Guard] Warning: workspace has no .git repository; initialize Git baseline before major edits.');
    }
    const summary = renderLocksSummary(repoRoot, 14);
    if (summary) msgs.push(summary);
    if (msgs.length === 0) return {};
    return { injectSteps: [{ systemMessage: { systemMessage: msgs.join('\n') } }] };
  }

  if (hookEventName === 'PreInvocation') {
    const summary = renderLocksSummary(repoRoot, 14);
    if (!summary) return {};
    return { injectSteps: [{ systemMessage: { systemMessage: summary } }] };
  }

  if (hookEventName === 'Stop') {
    if (payload.continuationActive || !reg.exists) return {};
    const check = verifyLocks({ targetDir: repoRoot, runContractTests: true });
    if (!check.valid) {
      return {
        decision: 'continue',
        reason: `Locked invariant check failed (${check.failures.join('; ')}). Repair or obtain human lock supersede before stopping.`
      };
    }
    return {};
  }

  if (hookEventName === 'PreToolUse') {
    const toolName = payload.toolCall?.name || payload.tool_name || '';
    const args = payload.toolCall?.args || payload.tool_input || {};
    const lowerTool = String(toolName).toLowerCase();

    if (lowerTool === 'run_command' || lowerTool === 'bash') {
      return checkShellCommandSafety(args.CommandLine || args.command || '', repoRoot, activeLocks);
    }

    const writeTools = new Set(['edit_file', 'write_file', 'replace_file_content', 'multi_replace_file_content', 'write_to_file', 'edit', 'write']);
    if (!writeTools.has(lowerTool)) {
      return { decision: 'allow' };
    }

    const details = extractMutationDetails(toolName, args);
    const relPath = toPosixRel(details.targetFile, repoRoot);
    if (!relPath) return { decision: 'allow' };

    // Always allow agent-only draft proposals & preflight acks
    if (relPath.startsWith('.locks/proposed/') || relPath === '.locks/.preflight-ack') {
      return { decision: 'allow' };
    }

    // 1. Editing .locks/registry.json or tests/locks/** -> un-skippable force_ask
    if (relPath === '.locks/registry.json' || relPath.startsWith('tests/locks/')) {
      return {
        decision: 'force_ask',
        reason: `Protected lock asset (${relPath}): human approval required to alter ratified locks or pinned contract tests.`
      };
    }

    // 2. Active lock forbidden patterns & anti-revisionist doc guard -> deny
    for (const lock of activeLocks) {
      for (const forb of lock.forbidden || []) {
        if (!forb?.regex) continue;
        if (!forb.glob || matchesGlob(relPath, forb.glob)) {
          const re = new RegExp(forb.regex, forb.flags || 'i');
          if (re.test(details.addedText)) {
            return {
              decision: 'deny',
              reason: `Blocked by ${lock.id} (${lock.kind}): forbidden/rejected pattern /${forb.regex}/ in ${relPath}. Run "node src/cli/lock.js preflight ${relPath}" or ask user to supersede.`
            };
          }
        }
      }
      if (DOC_GUARD_FILE_RE.test(relPath)) {
        for (const rej of lock.rejected || []) {
          if (rej?.docForbiddenRegex && new RegExp(rej.docForbiddenRegex, 'i').test(details.addedText)) {
            return {
              decision: 'deny',
              reason: `Anti-revisionist doc guard (${lock.id}): cannot mark rejected "${rej.what}" as active in ${relPath}.`
            };
          }
        }
      }
    }

    // 3. Test-weakening guard across ANY repo (even without .locks/registry.json!)
    if (TEST_FILE_RE.test(relPath)) {
      const absTarget = path.join(repoRoot, relPath);
      const existsOnDisk = fs.existsSync(absTarget);

      if (details.isFullWrite) {
        if (existsOnDisk) {
          const prevText = fs.readFileSync(absTarget, 'utf8');
          if (TEST_WEAKEN_ADD_RE.test(details.addedText) && !TEST_WEAKEN_ADD_RE.test(prevText)) {
            return { decision: 'force_ask', reason: `Test-weakening detected (.skip/.only/.todo) overwriting ${relPath}. Confirm intended test change.` };
          }
          if (countPatternMatches(details.addedText, ASSERTION_OR_TEST_RE) < countPatternMatches(prevText, ASSERTION_OR_TEST_RE)) {
            return { decision: 'force_ask', reason: `Test-weakening detected (fewer assertions/tests when overwriting ${relPath}). Confirm intended test change.` };
          }
        }
      } else {
        const weakReason = checkTestDiffWeakening(relPath, details.addedText, details.removedText);
        if (weakReason) {
          return { decision: 'force_ask', reason: `Test-weakening detected (${weakReason}). Confirm intended test change.` };
        }
      }
    }

    // 4. Large net deletion (>=25 lines) in guarded file requires recent lock preflight
    const guardingLocks = activeLocks.filter(l => (l.guards || []).some(g => g?.path && (g.path.replace(/\\/g, '/') === relPath || matchesGlob(relPath, g.path))));
    if (guardingLocks.length > 0 && !details.isFullWrite) {
      const removedLines = details.removedText ? details.removedText.split(/\r?\n/).length : 0;
      const addedLines = details.addedText ? details.addedText.split(/\r?\n/).length : 0;
      if (removedLines - addedLines >= LARGE_DELETE_LINE_THRESHOLD) {
        const ackOk = hasValidPreflightAck(repoRoot, relPath, guardingLocks.map(l => l.id));
        if (!ackOk) {
          return {
            decision: 'deny',
            reason: `Large deletion (${removedLines - addedLines} net lines) on guarded file ${relPath} (${guardingLocks.map(l => l.id).join(', ')}) requires preflight first. Run: node src/cli/lock.js preflight ${relPath}`
          };
        }
      }
    }

    return { decision: 'allow' };
  }

  return {};
}

// CLI Entrypoint
if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(__filename)) {
  const args = process.argv.slice(2);
  const cmd = args[0] || 'status';
  const repoArg = args.find(a => a.startsWith('--repo='));
  const repoRoot = path.resolve(repoArg ? repoArg.slice('--repo='.length) : process.cwd());

  if (cmd === 'status' || cmd === 'render') {
    const out = renderLocksSummary(repoRoot) || '(no active locks)';
    console.log(out);
    process.exit(0);
  }

  if (cmd === 'verify') {
    const all = args.includes('--all');
    const res = verifyLocks({ targetDir: repoRoot, runContractTests: true, runAllContracts: all });
    if (res.skipped) {
      console.log('No .locks/registry.json present; lock verify skipped.');
      process.exit(0);
    }
    if (res.valid) {
      console.log(`✅ Lock verify passed (${res.checkedLocks} active lock(s) verified).`);
      process.exit(0);
    }
    console.error('❌ Lock verify failed:');
    for (const f of res.failures) console.error(`  • ${f}`);
    process.exit(1);
  }

  if (cmd === 'preflight') {
    const target = args[1] && !args[1].startsWith('--') ? args[1] : '';
    const pf = runLockPreflight(repoRoot, target);
    console.log(JSON.stringify(pf, null, 2));
    process.exit(0);
  }

  if (cmd === 'ratify') {
    const id = args[1];
    if (!id) {
      console.error('Usage: node src/cli/lock.js ratify <LOCK-ID>');
      process.exit(1);
    }
    const r = ratifyContractHash(repoRoot, id);
    console.log(`✅ Ratified ${r.id} sha256=${r.sha256}`);
    process.exit(0);
  }

  console.error(`Unknown subcommand: ${cmd}. Supported: status, render, verify, preflight, ratify`);
  process.exit(1);
}
