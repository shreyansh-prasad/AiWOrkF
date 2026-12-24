import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import crypto from 'node:crypto';
import { exec } from 'node:child_process';
import { promisify } from 'node:util';
import { ensureDaemon, resolveCliProvider } from '../cli/supervisor.js';
import { compileContext, formatContext, estimateTokens } from './context-compiler.js';
import { compileMasterEnvelope, compilePeerPrompt, compileRepairPrompt, injectInteractiveBridgeHint, lintPeerPrompt } from './prompt-compiler.js';
import { parseModelResult, validateAndApplyEdits, commitEditsToDisk } from './edit-validator.js';
import { packFullRepoForBudget } from './repo-explorer.js';
import { routeEffort, routeNeonEffort, selectEscalationStep } from './effort-router.js';
import { selectQuotaAwarePlan } from './quota-router.js';
import { initDatabase } from '../storage/db.js';
import {
  recordExperience,
  recordFailureEpisode,
  retrieveRelevantEpisodes,
  lookupBySignature,
  linkFixedByForRun
} from '../storage/fts.js';
import { errorLine, failureSignature, projectOf, scrub } from '../storage/failure-text.js';
import {
  resolveProjectScope,
  assertProjectRoutingGuard,
  readProjectIdentity,
  getActiveLineageHead,
  rotateProjectChatHead,
  bindProjectChatHead,
  buildSuccessorSeedBrief,
  detectRepoDecisionDrift,
  logRoutingAudit
} from '../storage/project-lineage.js';
import {
  analyzePeerResponse,
  buildReactiveFollowUpPrompt,
  formatProviderHealthAlert,
  stitchContinuedResponse
} from './dialogue.js';

function sanitizeEpisodeText(raw) {
  return String(raw || '')
    .replace(/[\r\n]+/g, ' ')
    .replace(/<\/?[a-zA-Z_][^>]*>/g, ' ')
    .replace(/(^|\s)#+\s+/g, '$1')
    .replace(/\b(MUST|NEVER|CRITICAL|ALWAYS|DO NOT EVER)\b/g, m => m.toLowerCase())
    .replace(/\b(let'?s\s+think\s+step[- ]by[- ]step|think\s+step[- ]by[- ]step|show\s+your\s+work\s+step[- ]by[- ]step)\b/gi, 'review carefully')
    .replace(/\s+/g, ' ')
    .trim();
}

function appendEpisodicLessons(prompt, episodes) {
  if (!Array.isArray(episodes) || episodes.length === 0) return prompt;
  const lines = episodes.slice(0, 3).map(ep => {
    const scope = Array.isArray(ep.files) && ep.files.length > 0
      ? sanitizeEpisodeText(ep.files.join(', ')).slice(0, 80)
      : 'general';
    const adviceText = ep.fixedBy
      ? `fixed by ${ep.fixedBy}`
      : (ep.avoidPattern || ep.rootCause || ep.errorSignature || '');
    const advice = sanitizeEpisodeText(scrub(adviceText)).slice(0, 180);
    return advice ? `- [${scope}] ${advice}` : '';
  }).filter(Boolean);
  if (lines.length === 0) return prompt;

  const isXml = /<(?:context|files|task|consultation|evidence)\b/i.test(prompt);
  if (isXml) {
    const block = `<past_failure_lessons>\n${lines.join('\n')}\n</past_failure_lessons>`;
    const closingIdx = prompt.lastIndexOf('</consultation>');
    if (closingIdx !== -1) {
      return `${prompt.slice(0, closingIdx).trimEnd()}\n\n${block}\n\n</consultation>`;
    }
    return `${prompt}\n\n${block}`;
  }

  const isMarkdown = /^#{1,3}\s+\S/m.test(prompt);
  const block = isMarkdown
    ? `## Past Failure Lessons\n${lines.join('\n')}`
    : `Past Failure Lessons:\n${lines.join('\n')}`;
  return `${prompt}\n\n${block}`;
}

function safeRecordFailure({ shouldRecord, repoRoot, projectId, gitRemote, touchedFiles, action, stepError, reason, runId, attempt = 0 }) {
  if (!shouldRecord) return;
  try {
    const extracted = errorLine(stepError, { alwaysFallback: true }) || String(stepError || '').split('\n')[0].trim().slice(0, 200);
    if (!extracted) return;
    const sig = failureSignature('verify', action || 'edit', extracted);
    recordExperience({
      projectId: projectId || null,
      gitRemote: gitRemote || null,
      workspace: repoRoot,
      files: [...touchedFiles],
      action: action || `verify:${[...touchedFiles].slice(0, 2).join(',')}`,
      outcome: 'failure',
      score: 0,
      errorSignature: extracted,
      rootCause: scrub(reason || extracted).slice(0, 240),
      avoidPattern: `Avoid repeating ${extracted.slice(0, 140)}`,
      signature: sig.key,
      source: 'verifier',
      callKey: runId ? `${runId}:f${attempt}` : null,
      runId: runId || null
    });
  } catch {}
}

function safeRecordSuccess({ shouldRecord, repoRoot, projectId, gitRemote, touchedFiles, task, action, fixedBy, codeChanged, runId }) {
  if (!shouldRecord) return;
  try {
    if (projectId && runId && codeChanged) {
      linkFixedByForRun({
        projectId,
        runId,
        fixedBy: fixedBy || action || `Updated ${[...touchedFiles].slice(0, 3).join(', ')}`,
        codeChanged: true
      });
    }
    recordExperience({
      projectId: projectId || null,
      gitRemote: gitRemote || null,
      workspace: repoRoot,
      files: [...touchedFiles],
      task: scrub(task || '').slice(0, 180),
      action: scrub(action || task || '').slice(0, 200),
      outcome: 'success',
      score: 1.0,
      fixedBy: fixedBy || null,
      source: 'verifier',
      callKey: runId ? `${runId}:ok` : null,
      runId: runId || null
    });
  } catch {}
}

const execAsync = promisify(exec);

function hashFailure(gateResult) {
  const raw = `${gateResult.exitCode ?? 1}\n${String(gateResult.stderr || '').trim()}\n${String(gateResult.stdout || '').trim().slice(0, 1500)}`;
  return crypto.createHash('sha256').update(raw).digest('hex');
}

async function runShellVerify(command, cwd, timeoutMs = 60000) {
  const start = Date.now();
  try {
    const { stdout, stderr } = await execAsync(command, { cwd, timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024 });
    return { exitCode: 0, stdout: stdout || '', stderr: stderr || '', durationMs: Date.now() - start };
  } catch (err) {
    return {
      exitCode: typeof err.code === 'number' ? err.code : 1,
      stdout: err.stdout || '',
      stderr: err.stderr || err.message || 'Verification failed',
      durationMs: Date.now() - start
    };
  }
}

export async function askDaemonHttp(payload, { daemonPort = Number(process.env.AI_BRAIN_PORT || 4100), timeoutMs = 240000 } = {}) {
  return new Promise((resolve, reject) => {
    const postData = JSON.stringify(payload);
    const req = http.request(`http://127.0.0.1:${daemonPort}/api/ask`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(postData)
      },
      timeout: timeoutMs
    }, (res) => {
      let body = '';
      res.on('data', chunk => { body += chunk; });
      res.on('end', () => {
        try {
          const data = JSON.parse(body || '{}');
          if (res.statusCode === 200 && data.success) resolve(data);
          else {
            const err = new Error(data.error || `HTTP ${res.statusCode}`);
            if (data.errorClass) err.errorClass = data.errorClass;
            if (data.transientError !== undefined) err.transientError = Boolean(data.transientError);
            if (data.chatUrl) err.chatUrl = data.chatUrl;
            if (data.consultationId) err.consultationId = data.consultationId;
            reject(err);
          }
        } catch (err) {
          reject(err);
        }
      });
    });
    req.on('error', reject);
    req.on('timeout', () => {
      req.destroy(new Error('Daemon /api/ask request timed out'));
    });
    req.write(postData);
    req.end();
  });
}

function buildExplicitFileEntries(repoRoot, filePaths = [], maxBytes = 32000) {
  const out = [];
  let used = 0;
  for (const rel of (filePaths || [])) {
    try {
      const abs = path.resolve(repoRoot, rel);
      if (!fs.existsSync(abs)) continue;
      const content = fs.readFileSync(abs, 'utf-8').slice(0, 8000);
      if (used + content.length > maxBytes && out.length > 0) break;
      out.push({ path: rel, content });
      used += content.length;
    } catch {}
  }
  return out;
}

function buildEditedFileSnippets(repoRoot, filePaths = [], maxBytes = 8192) {
  const parts = [];
  let used = 0;
  for (const rel of filePaths) {
    try {
      const abs = path.resolve(repoRoot, rel);
      if (!fs.existsSync(abs)) continue;
      const content = fs.readFileSync(abs, 'utf-8');
      const chunk = `--- ${rel} ---\n${content.slice(0, 3500)}`;
      if (used + chunk.length > maxBytes && parts.length > 0) break;
      parts.push(chunk);
      used += chunk.length;
    } catch {}
  }
  return parts.join('\n\n');
}

const SKIP_COPY_DIRS = new Set(['.git', 'node_modules', '.agent-state', 'logs', '.worktrees']);

function copyRepoSnapshot(srcDir, dstDir, state = { files: 0, bytes: 0 }) {
  if (!fs.existsSync(srcDir)) return;
  for (const entry of fs.readdirSync(srcDir, { withFileTypes: true })) {
    if (state.files >= 250 || state.bytes >= 4 * 1024 * 1024) break;
    if (entry.isDirectory()) {
      if (SKIP_COPY_DIRS.has(entry.name)) continue;
      const nextDst = path.join(dstDir, entry.name);
      fs.mkdirSync(nextDst, { recursive: true });
      copyRepoSnapshot(path.join(srcDir, entry.name), nextDst, state);
    } else if (entry.isFile()) {
      if (/\.db(?:-wal|-shm)?$/i.test(entry.name)) continue;
      const srcPath = path.join(srcDir, entry.name);
      const size = fs.statSync(srcPath).size;
      if (size > 512 * 1024 || state.bytes + size > 4 * 1024 * 1024) continue;
      fs.mkdirSync(dstDir, { recursive: true });
      fs.copyFileSync(srcPath, path.join(dstDir, entry.name));
      state.files++;
      state.bytes += size;
    }
  }
}

function isLaneHealthy(provider, quotaStates) {
  if (!quotaStates || !quotaStates[provider]) return true;
  const lane = quotaStates[provider];
  const zone = String(lane.quota?.zone || lane.zone || '').toUpperCase();
  const state = String(lane.state || '').toUpperCase();
  return zone !== 'EXHAUSTED' && state !== 'EXHAUSTED';
}

function computeEditChurn(parsed, validation) {
  const modifiedCount = validation?.modifiedFiles?.size || 0;
  const createdCount = parsed?.creates?.length || 0;
  let charDelta = 0;
  for (const e of parsed?.edits || []) {
    charDelta += String(e.old || '').length + String(e.new || '').length;
  }
  for (const c of parsed?.creates || []) {
    charDelta += String(c.content || '').length;
  }
  return (modifiedCount + createdCount) * 100000 + charDelta;
}

/**
 * Explores up to 2 distinct repair/implementation hypotheses concurrently in isolated temp workspace copies,
 * verifies each candidate, commits only the smallest-diff passing winner to `repoRoot`, and cleans all temp dirs.
 */
export async function runParallelHypotheses(options = {}) {
  const {
    question,
    goal = '',
    files = [],
    hypotheses = null,
    verifyCommand = '',
    apply = true,
    noAutoStart = false,
    repoRoot = process.cwd(),
    daemonPort = Number(process.env.AI_BRAIN_PORT || 4100),
    ensureDaemonFn = ensureDaemon,
    askFn = null,
    dispatchFn = null,
    gateRunnerFn = null,
    maxHypotheses = 2
  } = options;

  const effectiveGoal = (goal || question || '').trim();
  if (!effectiveGoal) throw new Error('question or goal is required for runParallelHypotheses');

  const activeQuotaStates = options.quotaStates || options.quotaLanes || (!askFn && !dispatchFn ? await fetchLiveQuotaStates(daemonPort) : null);
  const healthyProviders = ['claude', 'gemini'].filter(p => isLaneHealthy(p, activeQuotaStates));
  if (healthyProviders.length === 0) {
    return {
      ok: false,
      verified: false,
      status: 'HYPOTHESES_FAILED',
      hypothesisSearchUsed: true,
      hypothesesTested: 0,
      error: 'All provider quota lanes are EXHAUSTED',
      candidates: []
    };
  }

  await ensureDaemonFn({ port: daemonPort, timeoutMs: 8000, autoSpawn: !noAutoStart });
  const dispatch = dispatchFn || askFn || ((payload) => askDaemonHttp(payload, { daemonPort }));

  const cap = Math.max(1, Math.min(2, Number(maxHypotheses) || 2));
  const specs = Array.isArray(hypotheses) && hypotheses.length > 0
    ? hypotheses.slice(0, cap).map((h, idx) => ({
        index: idx,
        label: typeof h === 'string' ? `Hypothesis ${idx + 1}` : (h.label || `Hypothesis ${idx + 1}`),
        instruction: typeof h === 'string' ? h : (h.prompt || effectiveGoal),
        provider: (typeof h === 'object' && h.provider && isLaneHealthy(h.provider, activeQuotaStates))
          ? h.provider
          : healthyProviders[idx % healthyProviders.length]
      }))
    : healthyProviders.slice(0, cap).length >= 2
      ? [
          {
            index: 0,
            label: 'Minimal Surgical Patch',
            instruction: `${effectiveGoal}\n\nHypothesis A: Return a minimal surgical <edit>/<create> fix modifying as few lines as possible.`,
            provider: healthyProviders[0]
          },
          {
            index: 1,
            label: 'Alternative Root-Cause Fix',
            instruction: `${effectiveGoal}\n\nHypothesis B: Solve the root cause using an alternative clean implementation returning complete <edit>/<create> XML.`,
            provider: healthyProviders[1]
          }
        ]
      : Array.from({ length: cap }, (_, idx) => ({
          index: idx,
          label: idx === 0 ? 'Minimal Surgical Patch' : 'Alternative Root-Cause Fix',
          instruction: idx === 0
            ? `${effectiveGoal}\n\nHypothesis A: Return a minimal surgical <edit>/<create> fix modifying as few lines as possible.`
            : `${effectiveGoal}\n\nHypothesis B: Solve the root cause using an alternative clean implementation returning complete <edit>/<create> XML.`,
          provider: healthyProviders[0]
        }));

  const settled = await Promise.allSettled(specs.map(async (spec) => {
    const isoDir = fs.mkdtempSync(path.join(os.tmpdir(), `bk-hypo-${spec.index}-`));
    try {
      copyRepoSnapshot(repoRoot, isoDir);
      const outcome = await dispatch({
        question: spec.instruction,
        provider: spec.provider,
        mode: 'edit',
        parallelHypotheses: true,
        sensitive: Boolean(options.sensitive),
        persist: Boolean(options.persist),
        ephemeral: options.ephemeral !== undefined ? options.ephemeral : undefined,
        forceNewChat: true,
        noBridge: true,
        includeTree: false,
        repoRoot,
        files,
        filesTouched: files.length || 1,
        modelPreference: spec.provider === 'gemini' ? 'Neon' : undefined
      });
      if (!outcome || !outcome.success) {
        return { ok: false, provider: spec.provider, label: spec.label, error: outcome?.error || 'Dispatch failed' };
      }

      const parsed = parseModelResult(outcome.responseText || '');
      if (parsed.edits.length === 0 && parsed.creates.length === 0) {
        return { ok: false, provider: spec.provider, label: spec.label, error: 'No edits returned' };
      }
      const validation = validateAndApplyEdits(parsed.edits, (rel) => fs.readFileSync(path.resolve(isoDir, rel), 'utf-8'));
      if (!validation.valid) {
        return { ok: false, provider: spec.provider, label: spec.label, error: validation.error };
      }
      commitEditsToDisk(validation.modifiedFiles, parsed.creates, isoDir);

      let gate = { exitCode: 0, stdout: 'APPLIED', stderr: '' };
      if (gateRunnerFn) {
        gate = await gateRunnerFn({ repoRoot: isoDir, attempt: spec.index, modified: [...validation.modifiedFiles.keys()] });
      } else if (verifyCommand) {
        gate = await runShellVerify(verifyCommand, isoDir);
      }

      return {
        ok: gate.exitCode === 0,
        verified: gate.exitCode === 0,
        provider: spec.provider,
        label: spec.label,
        churnScore: computeEditChurn(parsed, validation),
        validation,
        creates: parsed.creates,
        modifiedFiles: [...validation.modifiedFiles.keys()],
        createdFiles: parsed.creates.map(c => c.path),
        verifyOutput: gate.stdout || (gate.exitCode === 0 ? 'PASS' : ''),
        error: gate.exitCode !== 0 ? (gate.stderr || gate.stdout || `Exit ${gate.exitCode}`) : null,
        consultationId: outcome.consultationId,
        chatUrl: outcome.chatUrl || null,
        responseText: outcome.responseText || ''
      };
    } finally {
      try { fs.rmSync(isoDir, { recursive: true, force: true }); } catch {}
    }
  }));

  const candidates = settled.map((s, idx) => s.status === 'fulfilled'
    ? s.value
    : { ok: false, label: specs[idx]?.label, provider: specs[idx]?.provider, error: s.reason?.message || String(s.reason) });

  const winners = candidates
    .filter(c => c && c.ok)
    .sort((a, b) => (a.churnScore ?? Number.MAX_SAFE_INTEGER) - (b.churnScore ?? Number.MAX_SAFE_INTEGER));

  const winner = winners[0] || null;
  if (!winner) {
    return {
      ok: false,
      verified: false,
      status: 'HYPOTHESES_FAILED',
      hypothesisSearchUsed: true,
      hypothesesTested: specs.length,
      error: candidates.map(c => c.error).filter(Boolean).join(' | ') || 'No hypothesis passed verification',
      candidates: candidates.map(({ provider, label, ok, error }) => ({ provider, label, ok, error }))
    };
  }

  if (apply) {
    commitEditsToDisk(winner.validation.modifiedFiles, winner.creates, repoRoot);
  }

  return {
    ok: true,
    verified: true,
    status: 'DONE',
    provider: winner.provider,
    hypothesisSearchUsed: true,
    winningHypothesis: winner.label,
    hypothesesTested: specs.length,
    filesModified: winner.modifiedFiles,
    createdFiles: winner.createdFiles,
    verifyOutput: winner.verifyOutput,
    consultationId: winner.consultationId,
    chatUrl: winner.chatUrl || null,
    responseText: winner.responseText
  };
}

/**
 * Queries Claude Sonnet 5.5 and Gemini Neon concurrently and compares answers.
 */
export async function consultDual(options = {}) {
  const {
    question,
    goal = '',
    deliverable = '',
    constraints = [],
    rawUserPrompt = '',
    allowVerbatim = false,
    mode = 'analysis',
    files = [],
    fullRepo = false,
    forceNewChat = false,
    sessionKey = null,
    persist = false,
    ephemeral,
    maxAutoHops = 5,
    noBridge = false,
    noAutoStart = false,
    repoRoot = process.cwd(),
    daemonPort = Number(process.env.AI_BRAIN_PORT || 4100),
    ensureDaemonFn = ensureDaemon,
    askFn = null
  } = options;

  const g = String(goal || '').trim();
  const q = String(question || '').trim();
  const targetGoal = (g && q && g !== q) ? `Goal: ${g}\n\n${q}` : (q || g);
  if (!targetGoal) throw new Error('question or goal is required for consultDual');
  if (rawUserPrompt) {
    const lint = lintPeerPrompt(targetGoal, { provider: 'claude', rawUserUtterance: rawUserPrompt, allowVerbatim });
    if (!lint.ok) {
      const err = new Error(`Blocked raw verbatim prompt in consultDual: ${lint.issues.map(i => i.message).join(' | ')}`);
      err.code = 'PROMPT_LINT_FAILED';
      err.issues = lint.issues;
      throw err;
    }
  }
  await ensureDaemonFn({ port: daemonPort, timeoutMs: 8000, autoSpawn: !noAutoStart });
  const dispatch = askFn || ((payload) => askDaemonHttp(payload, { daemonPort }));
  const shouldApply = options.apply !== false;
  const activeQuotaStates = options.quotaStates || options.quotaLanes || (!askFn ? await fetchLiveQuotaStates(daemonPort) : null);

  if (options.parallelHypotheses === true && mode === 'edit' && shouldApply) {
    return await runParallelHypotheses({
      ...options,
      question: targetGoal,
      quotaStates: activeQuotaStates,
      dispatchFn: dispatch,
      ensureDaemonFn: async () => ({ running: true })
    });
  }

  const isDual = options.dual ?? options.dualMode ?? true;
  const providers = (options.provider && !isDual)
    ? [options.provider]
    : (!isDual
        ? [resolveCliProvider(options.provider || null, { question: targetGoal, fileCount: files.length, mode }).provider]
        : (options.provider ? [options.provider] : ['claude', 'gemini']));
  const settled = await Promise.allSettled(providers.map(async (prov) => {
    const compiledFiles = fullRepo
      ? packFullRepoForBudget(repoRoot, { maxBytes: prov === 'gemini' ? 140000 : 32000 }).files.map(f => ({ path: f.path, content: f.content || '' }))
      : (Array.isArray(files) && files.length > 0
          ? buildExplicitFileEntries(repoRoot, files, prov === 'gemini' ? 64000 : 32000)
          : []);
    let promptText = compilePeerPrompt({
      id: `dual_${prov}_${Date.now().toString(36)}`,
      provider: prov,
      mode,
      rawUserUtterance: rawUserPrompt,
      goal: targetGoal,
      context: fullRepo ? `Packed repository snapshot (${compiledFiles.length} prioritized files).` : '',
      files: compiledFiles,
      constraints,
      deliverable,
      allowVerbatim: allowVerbatim || !rawUserPrompt
    });
    if (!noBridge && compiledFiles.length === 0) {
      promptText = injectInteractiveBridgeHint(promptText, { turnIndex: 1, noBridge, provider: prov });
    }
    const effectiveRole = options.role || (mode === 'review' ? 'verifier' : 'author');
    const provEstTokens = estimateTokens(promptText);
    const provBaselineEffort = options.effort
      ? String(options.effort).toLowerCase()
      : (prov === 'gemini'
          ? routeNeonEffort({
              text: targetGoal,
              filesTouched: files.length || compiledFiles.length || 1,
              estimatedTokens: provEstTokens,
              mode,
              hasOracle: options.hasOracle !== undefined ? Boolean(options.hasOracle) : true
            }).toLowerCase()
          : routeEffort({
              text: targetGoal,
              filesTouched: files.length || compiledFiles.length || 1,
              hasOracle: mode === 'edit'
            }).toLowerCase());
    const provQuotaPlan = (!options.forceEffort && activeQuotaStates && (activeQuotaStates.claude?.quota || activeQuotaStates.gemini?.quota))
      ? selectQuotaAwarePlan({
          provider: prov,
          idealEffort: provBaselineEffort,
          estimatedTokens: provEstTokens,
          claudeQuota: activeQuotaStates.claude?.quota || null,
          geminiQuota: activeQuotaStates.gemini?.quota || null,
          allowProviderFailover: false
        })
      : null;
    const provResolvedEffort = (provQuotaPlan && !options.forceEffort) ? provQuotaPlan.effort : provBaselineEffort;
    const firstTurn = await dispatch({
      question: promptText,
      provider: prov,
      mode,
      role: effectiveRole,
      rawUserPrompt: rawUserPrompt || undefined,
      allowVerbatim,
      forceNewChat: Boolean(forceNewChat),
      sessionKey: sessionKey || undefined,
      workspaceRoot: repoRoot || undefined,
      files,
      filesTouched: files.length,
      parallel: Boolean(options.parallel),
      sensitive: Boolean(options.sensitive),
      persist,
      ephemeral: ephemeral !== undefined ? ephemeral : undefined,
      maxAutoHops,
      noBridge: true,
      includeTree: Boolean(options.includeTree) && !fullRepo,
      repoRoot,
      filesTouched: files.length,
      effort: provResolvedEffort,
      forceEffort: Boolean(options.forceEffort),
      modelPreference: prov === 'gemini' ? (provQuotaPlan?.modelPreference || 'Neon') : undefined
    });

    let combinedText = firstTurn?.responseText || '';
    let latestTurn = firstTurn;
    let turnsUsed = 1;
    let analysis = analyzePeerResponse({
      provider: prov,
      responseText: combinedText,
      goal: targetGoal,
      deliverable,
      mode,
      chatUrl: latestTurn?.chatUrl || null
    });

    const maxReactiveTurns = Math.max(1, Math.min(4, Number(options.maxReactiveTurns ?? 2)));
    while (
      options.dynamicPrompting !== false &&
      options.autoFollowUp !== false &&
      latestTurn?.consultationId &&
      analysis.outcomeClass === 'INCOMPLETE_OR_SHALLOW' &&
      turnsUsed < maxReactiveTurns
    ) {
      const followUp = buildReactiveFollowUpPrompt({
        provider: prov,
        previousResponse: latestTurn.responseText || combinedText,
        analysis,
        goal: targetGoal,
        deliverable
      });
      const canResumeSame = !latestTurn?.ephemeral && Boolean(latestTurn?.consultationId);
      const nextQuestion = canResumeSame
        ? followUp
        : `${followUp}\n\n[Prior response]:\n${String(latestTurn.responseText || combinedText).slice(0, 2000)}`;
      const nextTurn = await dispatch({
        question: nextQuestion,
        provider: prov,
        mode,
        role: effectiveRole,
        forceNewChat: canResumeSame ? false : true,
        resumeConsultationId: canResumeSame ? latestTurn.consultationId : undefined,
        sessionKey: sessionKey || undefined,
        workspaceRoot: repoRoot || undefined,
        files,
        filesTouched: files.length,
        parallel: Boolean(options.parallel),
        sensitive: Boolean(options.sensitive),
        persist,
        ephemeral: ephemeral !== undefined ? ephemeral : undefined,
        maxAutoHops,
        noBridge: true,
        includeTree: false,
        repoRoot,
        filesTouched: files.length,
        effort: provResolvedEffort,
        forceEffort: Boolean(options.forceEffort),
        modelPreference: prov === 'gemini' ? (provQuotaPlan?.modelPreference || 'Neon') : undefined
      });
      if (!nextTurn || nextTurn.success === false) break;
      turnsUsed++;
      latestTurn = nextTurn;
      const piece = (nextTurn.responseText || '').trim();
      combinedText = stitchContinuedResponse(combinedText, piece);
      analysis = analyzePeerResponse({
        provider: prov,
        responseText: combinedText,
        goal: targetGoal,
        deliverable,
        mode,
        chatUrl: latestTurn?.chatUrl || firstTurn?.chatUrl || null
      });
    }

    return {
      ...latestTurn,
      responseText: combinedText,
      turnsUsed,
      analysis
    };
  }));

  const formatEntry = (prov, r) => {
    if (r && r.status === 'fulfilled') {
      const val = r.value || {};
      const entryAnalysis = val.analysis || analyzePeerResponse({
        provider: prov,
        responseText: val.responseText || '',
        goal: targetGoal,
        deliverable,
        mode,
        chatUrl: val.chatUrl || null
      });
      if (entryAnalysis.outcomeClass === 'UNAVAILABLE_OR_ERROR') {
        return {
          ok: false,
          status: 'FAILED',
          errorClass: entryAnalysis.health.errorClass,
          error: val.error || entryAnalysis.health.alert,
          consultationId: val.consultationId || null,
          chatUrl: val.chatUrl || null,
          responseText: val.responseText || '',
          turnsUsed: val.turnsUsed || 1,
          analysis: entryAnalysis,
          health: entryAnalysis.health
        };
      }
      return {
        ok: true,
        status: val.status || 'DONE',
        responseText: val.responseText || '',
        consultationId: val.consultationId || null,
        chatUrl: val.chatUrl || null,
        needsClarification: Boolean(val.needsClarification || entryAnalysis.outcomeClass === 'NEEDS_CLARIFICATION'),
        questionsForAntigravity: entryAnalysis.questionsForAntigravity || [],
        turnsUsed: val.turnsUsed || 1,
        analysis: entryAnalysis,
        health: entryAnalysis.health
      };
    }

    if (!r) {
      return { ok: false, error: 'skipped_not_selected', health: null };
    }
    const errMsg = r.reason?.message || String(r.reason);
    const errHealth = formatProviderHealthAlert({
      provider: prov,
      ok: false,
      errorClass: r.reason?.errorClass || null,
      error: errMsg,
      chatUrl: r.reason?.chatUrl || null
    });
    return {
      ok: false,
      status: 'FAILED',
      errorClass: errHealth.errorClass,
      error: errMsg,
      chatUrl: r.reason?.chatUrl || null,
      health: errHealth
    };
  };

  const claude = providers.includes('claude') ? formatEntry('claude', settled[providers.indexOf('claude')]) : { ok: false, error: 'skipped_not_selected', health: null };
  const gemini = providers.includes('gemini') ? formatEntry('gemini', settled[providers.indexOf('gemini')]) : { ok: false, error: 'skipped_not_selected', health: null };
  const alerts = [claude.health?.alert, gemini.health?.alert].filter(Boolean);
  return {
    ok: claude.ok || gemini.ok,
    claude,
    gemini,
    providersQueried: providers,
    providerHealth: { claude: claude.health, gemini: gemini.health },
    alerts
  };
}

async function fetchLiveQuotaStates(daemonPort) {
  try {
    const res = await fetch(`http://127.0.0.1:${daemonPort}/api/quota`, {
      signal: AbortSignal.timeout(300)
    });
    if (!res.ok) return null;
    const data = await res.json();
    return data?.lanes || null;
  } catch {
    return null;
  }
}

/**
 * Full end-to-end automated pipeline:
 * Route -> Compile Context -> Consult -> Validate & Apply Edits -> Verify Gate -> Stagnation-Guarded Auto-Repair.
 */
export async function runTask(options = {}) {
  const {
    question,
    goal = '',
    deliverable = '',
    constraints = [],
    rawUserPrompt = '',
    allowVerbatim = false,
    provider: explicitProvider = null,
    mode = 'analysis',
    files = [],
    fullRepo = false,
    apply = mode === 'edit',
    repair = false,
    maxRepairs = 3,
    verifyCommand = '',
    forceNewChat = false,
    resumeConsultationId = null,
    sessionKey = null,
    taskId = null,
    persist = false,
    ephemeral,
    maxAutoHops = 5,
    noBridge = false,
    noAutoStart = false,
    effort: explicitEffort = null,
    repoRoot = process.cwd(),
    daemonPort = Number(process.env.AI_BRAIN_PORT || 4100),
    ensureDaemonFn = ensureDaemon,
    askFn = null,
    gateRunnerFn = null
  } = options;

  const effectiveGoal = (goal || question || '').trim();
  if (!effectiveGoal) throw new Error('question or goal is required');

  const routed = resolveCliProvider(explicitProvider === 'auto' ? null : explicitProvider, {
    question: effectiveGoal,
    fileCount: files.length,
    estimatedTokens: estimateTokens(effectiveGoal),
    mode
  });
  let currentProvider = routed.provider;

  const computeClaudeBaseline = () => {
    if (routed.advice?.effort && routed.advice.effort !== 'neon') {
      return routed.advice.effort;
    }
    return routeEffort({
      text: effectiveGoal,
      filesTouched: files.length || 1,
      hasOracle: mode === 'edit'
    }).toLowerCase();
  };

  const activeQuotaStates = options.quotaStates || options.quotaLanes || (!askFn ? await fetchLiveQuotaStates(daemonPort) : null);
  let quotaPlan = null;
  if (!resumeConsultationId && !options.forceEffort && activeQuotaStates && (activeQuotaStates.claude?.quota || activeQuotaStates.gemini?.quota)) {
    const baselineEffort = explicitEffort
      ? String(explicitEffort).toLowerCase()
      : (currentProvider === 'gemini'
          ? routeNeonEffort({ text: effectiveGoal, filesTouched: files.length, estimatedTokens: estimateTokens(effectiveGoal), mode, hasOracle: options.hasOracle !== undefined ? Boolean(options.hasOracle) : true }).toLowerCase()
          : computeClaudeBaseline());
    quotaPlan = selectQuotaAwarePlan({
      provider: currentProvider,
      idealEffort: baselineEffort,
      estimatedTokens: estimateTokens(effectiveGoal),
      isCriticalFloor: Boolean(routed.advice?.isCriticalFloor),
      claudeQuota: activeQuotaStates.claude?.quota || null,
      geminiQuota: activeQuotaStates.gemini?.quota || null,
      allowProviderFailover: options.allowProviderFailover !== undefined
        ? Boolean(options.allowProviderFailover)
        : (!explicitProvider || explicitProvider === 'auto')
    });
    currentProvider = quotaPlan.provider;
  }

  if (!resumeConsultationId && rawUserPrompt) {
    const lint = lintPeerPrompt(effectiveGoal, {
      provider: currentProvider,
      rawUserUtterance: rawUserPrompt,
      allowVerbatim
    });
    if (!lint.ok) {
      const err = new Error(`Blocked raw verbatim user prompt in runTask: ${lint.issues.map(i => i.message).join(' | ')}`);
      err.code = 'PROMPT_LINT_FAILED';
      err.issues = lint.issues;
      throw err;
    }
  }

  const effectiveRole = options.role || (mode === 'review' ? 'verifier' : 'author');
  let lineageState = null;
  let successorBriefXml = '';
  if (options.enforceProjectRouting !== false) {
    const scopeRes = resolveProjectScope({
      scope: options.scope || null,
      ephemeral: ephemeral !== undefined ? ephemeral : null,
      workspaceRoot: repoRoot,
      projectName: options.projectName || null,
      projectId: options.projectId || null,
      question: effectiveGoal,
      contextItems: options.contextItems || []
    });

    if (scopeRes.scope === 'abstain') {
      logRoutingAudit({
        projectId: scopeRes.workspaceProjectId || null,
        scope: 'abstain',
        provider: currentProvider,
        action: 'block',
        reason: scopeRes.reason
      });
      return {
        ok: false,
        blocked: true,
        verified: false,
        status: 'ROUTING_ABSTAINED',
        reason: scopeRes.reason,
        error: `Routing abstained (${scopeRes.reason}): refusing to guess target chat.`
      };
    }

    if (scopeRes.scope === 'project') {
      let activeHead = null;
      try {
        activeHead = getActiveLineageHead(scopeRes.projectId, currentProvider, effectiveRole);
      } catch {}

      try {
        assertProjectRoutingGuard({
          scope: 'project',
          projectId: scopeRes.projectId,
          provider: currentProvider,
          role: effectiveRole,
          thread: options.thread || activeHead || null,
          contextItems: options.contextItems || [],
          accountAlias: options.accountAlias || null,
          expectedAccountAlias: options.expectedAccountAlias || null,
          requireActiveHead: true,
          allowPendingSeed: true
        });
      } catch (guardErr) {
        logRoutingAudit({
          projectId: scopeRes.projectId,
          scope: 'project',
          provider: currentProvider,
          threadId: (options.thread || activeHead)?.id || null,
          lineageId: (options.thread || activeHead)?.lineage_id || null,
          action: 'guard_block',
          reason: guardErr.reason || guardErr.message
        });
        return {
          ok: false,
          blocked: true,
          verified: false,
          status: 'ROUTING_BLOCKED',
          reason: guardErr.reason || 'guard_block',
          error: guardErr.message
        };
      }

      let rotated = false;
      let parentThreadId = activeHead?.parent_thread_id || null;
      let rotationReason = null;
      let targetHead = activeHead;

      const needsRotation = Boolean(
        activeHead && (
          options.headExhausted === true ||
          activeHead.state === 'exhausted' ||
          activeHead.state === 'dead'
        )
      );
      if (needsRotation) {
        const brief = buildSuccessorSeedBrief({
          projectId: scopeRes.projectId,
          priorTranscript: options.priorTranscript || [],
          priorText: options.priorText || '',
          title: scopeRes.projectName || 'Project Continuation'
        });
        successorBriefXml = brief.xml;
        rotationReason = options.rotationReason || (activeHead.state === 'dead' ? 'head_dead' : 'head_exhausted');
        parentThreadId = activeHead.id;
        targetHead = rotateProjectChatHead({
          projectId: scopeRes.projectId,
          provider: currentProvider,
          role: effectiveRole,
          reason: rotationReason,
          accountAlias: options.accountAlias || null,
          handoffSha256: brief.sha256,
          workspaceRoot: repoRoot
        });
        rotated = true;
      }

      lineageState = {
        projectId: scopeRes.projectId,
        scope: 'project',
        lineageId: targetHead?.lineage_id || null,
        parentThreadId,
        threadId: targetHead?.id || null,
        chatUrl: targetHead?.chat_url || null,
        rotated,
        rotationReason,
        drift: options.driftChecks
          ? detectRepoDecisionDrift({ projectId: scopeRes.projectId, workspaceRoot: repoRoot, checks: options.driftChecks })
          : undefined
      };
    } else if (scopeRes.scope === 'generic') {
      lineageState = {
        projectId: null,
        scope: 'generic',
        lineageId: null,
        parentThreadId: null,
        threadId: null,
        chatUrl: null,
        rotated: false,
        rotationReason: scopeRes.reason
      };
    }
  }

  let compiledPrompt = effectiveGoal;
  if (!resumeConsultationId && fullRepo) {
    const repoBundle = packFullRepoForBudget(repoRoot, { maxBytes: currentProvider === 'gemini' ? 140000 : 32000 });
    // Lost-in-the-middle & Gemini guidance: place heavy repository data FIRST before the task objective
    const rawRepoPrompt = currentProvider === 'gemini'
      ? `# Reference Files (${repoBundle.files.length})\n${repoBundle.bundle}\n\n---\n\n# Task\nBased on the repository files above, ${effectiveGoal}`
      : `<full_repository files="${repoBundle.files.length}">\n${repoBundle.bundle}\n</full_repository>\n\nTask: ${effectiveGoal}`;
    compiledPrompt = injectInteractiveBridgeHint(rawRepoPrompt, { turnIndex: 1, noBridge, provider: currentProvider });
  } else if (!resumeConsultationId && (files.length > 0 || mode === 'edit' || mode === 'propose')) {
    try { initDatabase(); } catch {}
    const ctx = await compileContext({
      question: effectiveGoal,
      repositoryPath: repoRoot,
      filePaths: files,
      provider: currentProvider
    });
    compiledPrompt = (currentProvider === 'gemini' && mode !== 'edit')
      ? compilePeerPrompt({
          id: `cli_${Date.now().toString(36)}`,
          provider: 'gemini',
          mode,
          rawUserUtterance: rawUserPrompt,
          goal: effectiveGoal,
          context: formatContext(ctx, { includeFiles: false, includePackDirective: false }),
          files: ctx.codeFiles,
          constraints,
          deliverable,
          allowVerbatim: allowVerbatim || !rawUserPrompt
        })
      : compileMasterEnvelope({
          id: `cli_${Date.now().toString(36)}`,
          mode: (mode === 'edit' || mode === 'propose') ? mode : 'analysis',
          context: formatContext(ctx, { includeFiles: false }) || `Provider: ${currentProvider.toUpperCase()}`,
          files: ctx.codeFiles,
          goal: effectiveGoal,
          doneWhen: deliverable
        });
  } else if (!resumeConsultationId && (goal || deliverable || (Array.isArray(constraints) && constraints.length > 0))) {
    compiledPrompt = compilePeerPrompt({
      id: `cli_${Date.now().toString(36)}`,
      provider: currentProvider,
      mode,
      rawUserUtterance: rawUserPrompt,
      goal: effectiveGoal,
      constraints,
      deliverable,
      allowVerbatim: allowVerbatim || !rawUserPrompt
    });
  }

  if (!resumeConsultationId && options.useEpisodicMemory !== false) {
    const readIdent = repoRoot ? readProjectIdentity(repoRoot) : null;
    const epProjectId = lineageState?.projectId || readIdent?.projectId || null;
    const epGitRemote = repoRoot ? projectOf(repoRoot) : null;
    const shownIds = options.shownEpisodeIds instanceof Set ? options.shownEpisodeIds : null;
    const sigHits = options.errorSignatureHint
      ? lookupBySignature({ projectId: epProjectId, gitRemote: epGitRemote, workspace: repoRoot, signature: options.errorSignatureHint, limit: 2 })
      : [];
    const bm25Hits = retrieveRelevantEpisodes({
      query: effectiveGoal,
      files,
      projectId: epProjectId,
      gitRemote: epGitRemote,
      workspace: repoRoot,
      limit: 3
    });
    const merged = [];
    const seen = new Set();
    for (const ep of [...sigHits, ...bm25Hits]) {
      if (seen.has(ep.id) || (shownIds && shownIds.has(ep.id))) continue;
      seen.add(ep.id);
      merged.push(ep);
      if (shownIds) shownIds.add(ep.id);
      if (merged.length >= 3) break;
    }
    if (merged.length > 0) {
      compiledPrompt = appendEpisodicLessons(compiledPrompt, merged);
    }
  }

  if (successorBriefXml) {
    compiledPrompt = `${successorBriefXml}\n\n---\n\n${compiledPrompt}`;
  }

  const estimatedTokens = estimateTokens(compiledPrompt);
  const resolvedEffort = (quotaPlan && !options.forceEffort)
    ? quotaPlan.effort
    : (explicitEffort
        ? String(explicitEffort).toLowerCase()
        : (currentProvider === 'gemini'
            ? routeNeonEffort({ text: effectiveGoal, filesTouched: files.length, estimatedTokens, mode, hasOracle: options.hasOracle !== undefined ? Boolean(options.hasOracle) : true }).toLowerCase()
            : computeClaudeBaseline()));
  const resolvedModelPref = options.modelPreference || quotaPlan?.modelPreference || (currentProvider === 'gemini' ? 'Neon' : undefined);
  const shouldForceNewChat = Boolean(forceNewChat || quotaPlan?.recommendNewChat);

  await ensureDaemonFn({ port: daemonPort, timeoutMs: 8000, autoSpawn: !noAutoStart });
  const dispatch = askFn || ((payload) => askDaemonHttp(payload, { daemonPort }));

  if (options.parallelHypotheses === true && mode === 'edit' && apply) {
    return await runParallelHypotheses({
      ...options,
      question: effectiveGoal,
      quotaStates: activeQuotaStates,
      dispatchFn: dispatch,
      ensureDaemonFn: async () => ({ running: true })
    });
  }

  let outcome;
  if (options.parallel && !resumeConsultationId) {
    // Parallel Fast-Path: Query both Claude and Gemini concurrently; first valid outcome wins
    const parallelProviders = ['claude', 'gemini'];
    const requests = parallelProviders.map(async (p) => {
      const pEffort = explicitEffort || (p === 'gemini'
        ? routeNeonEffort({ text: effectiveGoal, filesTouched: files.length, estimatedTokens, mode, hasOracle: options.hasOracle !== undefined ? Boolean(options.hasOracle) : true }).toLowerCase()
        : computeClaudeBaseline());
      const res = await dispatch({
        question: compiledPrompt,
        provider: p,
        mode,
        rawUserPrompt: rawUserPrompt || undefined,
        allowVerbatim,
        forceNewChat: Boolean(forceNewChat),
        sessionKey: sessionKey || undefined,
        taskId: taskId || undefined,
        parallel: true,
        sensitive: Boolean(options.sensitive),
        persist,
        ephemeral: ephemeral !== undefined ? ephemeral : undefined,
        maxAutoHops,
        noBridge,
        includeTree: Boolean(options.includeTree) && !fullRepo,
        repoRoot,
        files,
        filesTouched: files.length,
        estimatedTokens,
        effort: pEffort,
        modelPreference: p === 'gemini' ? 'Neon' : undefined
      });
      if (!res || !res.success) throw new Error(res?.error || 'Provider execution failed');
      return res;
    });

    try {
      outcome = await Promise.any(requests);
      currentProvider = outcome.provider || currentProvider;
    } catch {
      // Fallback: If parallel race failed, run single standard dispatch
      outcome = await dispatch({
        question: compiledPrompt,
        provider: currentProvider,
        mode,
        rawUserPrompt: rawUserPrompt || undefined,
        allowVerbatim,
        forceNewChat: shouldForceNewChat,
        sessionKey: sessionKey || undefined,
        taskId: taskId || undefined,
        sensitive: Boolean(options.sensitive),
        persist,
        ephemeral: ephemeral !== undefined ? ephemeral : undefined,
        maxAutoHops,
        noBridge,
        includeTree: Boolean(options.includeTree) && !fullRepo,
        repoRoot,
        files,
        filesTouched: files.length,
        estimatedTokens,
        effort: resolvedEffort,
        forceEffort: Boolean(options.forceEffort),
        modelPreference: resolvedModelPref
      });
    }
  } else {
    const useLineageForceNew = lineageState?.scope === 'project' && lineageState.rotated;
    const isExplicitGeneric = String(options.scope || '').toLowerCase() === 'generic';
    const baseDispatchPayload = {
      question: compiledPrompt,
      provider: resumeConsultationId && (!explicitProvider || explicitProvider === 'auto') ? undefined : currentProvider,
      mode,
      role: effectiveRole,
      projectId: lineageState?.projectId || undefined,
      lineageId: lineageState?.lineageId || undefined,
      scope: lineageState?.scope || options.scope || undefined,
      threadId: lineageState?.threadId || undefined,
      chatUrl: (!useLineageForceNew && lineageState?.chatUrl) ? lineageState.chatUrl : undefined,
      rawUserPrompt: rawUserPrompt || undefined,
      allowVerbatim,
      forceNewChat: resumeConsultationId ? false : Boolean(shouldForceNewChat || useLineageForceNew),
      resumeConsultationId,
      sessionKey: sessionKey || undefined,
      taskId: taskId || undefined,
      sensitive: Boolean(options.sensitive),
      persist: lineageState?.scope === 'project' ? true : persist,
      ephemeral: isExplicitGeneric ? true : (ephemeral !== undefined ? ephemeral : undefined),
      maxAutoHops,
      noBridge,
      includeTree: Boolean(options.includeTree) && !fullRepo,
      repoRoot,
      files,
      filesTouched: files.length,
      estimatedTokens,
      effort: resolvedEffort,
      forceEffort: Boolean(options.forceEffort),
      modelPreference: resolvedModelPref
    };
    try {
      outcome = await dispatch(baseDispatchPayload);
    } catch (dispErr) {
      const canAutoRotate = Boolean(
        lineageState?.scope === 'project' &&
        !lineageState.rotated &&
        lineageState.threadId &&
        /\b(exhausted|quota|rate_limit|unreachable|limit reached)\b/i.test(`${dispErr?.errorClass || ''} ${dispErr?.message || ''}`)
      );
      if (!canAutoRotate) throw dispErr;
      const brief = buildSuccessorSeedBrief({
        projectId: lineageState.projectId,
        priorTranscript: options.priorTranscript || [],
        priorText: options.priorText || '',
        title: options.projectName || 'Project Continuation'
      });
      const prevId = lineageState.threadId;
      const rotatedHead = rotateProjectChatHead({
        projectId: lineageState.projectId,
        provider: currentProvider,
        role: effectiveRole,
        reason: 'dispatch_exhausted',
        accountAlias: options.accountAlias || null,
        handoffSha256: brief.sha256,
        workspaceRoot: repoRoot
      });
      lineageState = {
        ...lineageState,
        rotated: true,
        parentThreadId: prevId,
        threadId: rotatedHead.id,
        lineageId: rotatedHead.lineage_id,
        chatUrl: null,
        rotationReason: 'dispatch_exhausted'
      };
      outcome = await dispatch({
        ...baseDispatchPayload,
        question: `${brief.xml}\n\n---\n\n${compiledPrompt}`,
        threadId: rotatedHead.id,
        lineageId: rotatedHead.lineage_id,
        chatUrl: undefined,
        forceNewChat: true,
        resumeConsultationId: null
      });
    }
  }

  if (lineageState?.scope === 'project' && outcome?.chatUrl) {
    try {
      const bound = bindProjectChatHead({
        projectId: lineageState.projectId,
        provider: outcome.provider || currentProvider,
        role: effectiveRole,
        workspaceRoot: repoRoot,
        chatUrl: outcome.chatUrl,
        threadId: lineageState.threadId || null,
        lineageId: lineageState.lineageId || null,
        accountAlias: options.accountAlias || null,
        rotationReason: lineageState.rotationReason || 'dispatch_bind',
        mode
      });
      lineageState = {
        ...lineageState,
        threadId: bound.id,
        lineageId: bound.lineage_id,
        chatUrl: bound.chat_url
      };
    } catch {}
  }

  if (outcome.needsClarification) {
    const clarifyHealth = formatProviderHealthAlert({
      provider: outcome.provider || currentProvider,
      ok: true,
      status: outcome.status,
      chatUrl: outcome.chatUrl || null
    });
    return {
      ok: true,
      verified: false,
      status: outcome.status,
      needsClarification: true,
      proposal: outcome.proposal || '',
      userQuestions: outcome.userQuestions || [],
      consultationId: outcome.consultationId,
      chatUrl: outcome.chatUrl || null,
      provider: outcome.provider || currentProvider,
      routed,
      quotaPlan,
      effort: resolvedEffort,
      responseText: outcome.responseText || '',
      health: clarifyHealth,
      alerts: clarifyHealth.alert ? [clarifyHealth.alert] : []
    };
  }

  if (mode !== 'edit' || !apply) {
    let combinedText = outcome.responseText || '';
    let latestOutcome = outcome;
    let turnsUsed = 1;
    let analysis = analyzePeerResponse({
      provider: outcome.provider || currentProvider,
      responseText: combinedText,
      goal: effectiveGoal,
      deliverable,
      mode,
      chatUrl: outcome.chatUrl || null
    });

    const maxReactiveTurns = Math.max(1, Math.min(4, Number(options.maxReactiveTurns ?? 2)));
    while (
      options.dynamicPrompting !== false &&
      options.autoFollowUp !== false &&
      latestOutcome?.consultationId &&
      analysis.outcomeClass === 'INCOMPLETE_OR_SHALLOW' &&
      turnsUsed < maxReactiveTurns
    ) {
      const followUp = buildReactiveFollowUpPrompt({
        provider: latestOutcome.provider || currentProvider,
        previousResponse: latestOutcome.responseText || combinedText,
        analysis,
        goal: effectiveGoal,
        deliverable
      });
      const canResumeSame = !latestOutcome?.ephemeral && Boolean(latestOutcome?.consultationId);
      const nextFollowUp = canResumeSame
        ? followUp
        : `${followUp}\n\n[Prior response]:\n${String(latestOutcome.responseText || combinedText).slice(0, 2000)}`;
      const nextOutcome = await dispatch({
        question: nextFollowUp,
        provider: latestOutcome.provider || currentProvider,
        mode,
        forceNewChat: canResumeSame ? false : true,
        resumeConsultationId: canResumeSame ? latestOutcome.consultationId : undefined,
        sessionKey: sessionKey || undefined,
        taskId: taskId || undefined,
        sensitive: Boolean(options.sensitive),
        persist,
        ephemeral: ephemeral !== undefined ? ephemeral : undefined,
        maxAutoHops,
        noBridge: true,
        includeTree: false,
        repoRoot,
        files,
        filesTouched: files.length,
        modelPreference: (latestOutcome.provider || currentProvider) === 'gemini' ? 'Neon' : undefined
      });
      if (!nextOutcome || nextOutcome.success === false) break;
      turnsUsed++;
      latestOutcome = nextOutcome;
      const piece = (nextOutcome.responseText || '').trim();
      combinedText = stitchContinuedResponse(combinedText, piece);
      analysis = analyzePeerResponse({
        provider: latestOutcome.provider || currentProvider,
        responseText: combinedText,
        goal: effectiveGoal,
        deliverable,
        mode,
        chatUrl: latestOutcome.chatUrl || outcome.chatUrl || null
      });
    }

    const alerts = analysis.health?.alert ? [analysis.health.alert] : [];
    const failedOutcome = analysis.outcomeClass === 'UNAVAILABLE_OR_ERROR';
    return {
      ok: !failedOutcome,
      verified: false,
      status: failedOutcome ? 'FAILED' : (latestOutcome.status || 'DONE'),
      error: failedOutcome ? (analysis.health?.alert || 'Provider failed to produce usable output') : undefined,
      errorClass: failedOutcome ? analysis.health?.errorClass : undefined,
      needsClarification: analysis.outcomeClass === 'NEEDS_CLARIFICATION',
      userQuestions: analysis.questionsForAntigravity || [],
      consultationId: latestOutcome.consultationId,
      chatUrl: latestOutcome.chatUrl || null,
      provider: latestOutcome.provider || currentProvider,
      routed,
      quotaPlan,
      effort: resolvedEffort,
      turnsUsed,
      analysis,
      health: analysis.health,
      alerts,
      lineage: lineageState || undefined,
      responseText: combinedText
    };
  }

  const safeMaxRepairs = Math.max(0, Math.min(3, Number(maxRepairs ?? 3)));
  const runId = options.runId || `run_${Date.now().toString(36)}_${crypto.randomBytes(3).toString('hex')}`;
  const epIdent = repoRoot ? readProjectIdentity(repoRoot) : null;
  const epProjectId = lineageState?.projectId || epIdent?.projectId || null;
  const epGitRemote = repoRoot ? projectOf(repoRoot) : null;
  const shouldRecordEpisodes = Boolean(options.recordEpisodes ?? !askFn);
  let repairsUsed = 0;
  let prevErrorHash = null;
  let escalatedTo = null;
  const triedProviders = new Set([currentProvider]);
  const touchedFiles = new Set(files);
  let lastModified = [];
  let lastCreated = [];

  while (true) {
    const answerText = outcome.responseText || '';
    const parsed = parseModelResult(answerText);
    let stepError = null;
    let errorHash = null;

    if (parsed.edits.length === 0 && parsed.creates.length === 0) {
      stepError = 'No <edit> or <create> blocks returned in output.';
    } else {
      const validation = validateAndApplyEdits(parsed.edits, (rel) => fs.readFileSync(path.resolve(repoRoot, rel), 'utf-8'));
      if (!validation.valid) {
        stepError = `Edit validation rejected: ${validation.error}`;
      } else {
        commitEditsToDisk(validation.modifiedFiles, parsed.creates, repoRoot);
        lastModified = [...validation.modifiedFiles.keys()];
        lastCreated = parsed.creates.map(c => c.path);
        for (const p of [...lastModified, ...lastCreated]) touchedFiles.add(p);

        if (!verifyCommand) {
          return {
            ok: true,
            verified: true,
            status: outcome.status || 'DONE',
            provider: currentProvider,
            repaired: repairsUsed > 0,
            repairsUsed,
            escalatedTo,
            filesModified: lastModified,
            createdFiles: lastCreated,
            consultationId: outcome.consultationId,
            chatUrl: outcome.chatUrl || null,
            routed,
            quotaPlan,
            effort: resolvedEffort,
            responseText: answerText
          };
        }

        const gate = gateRunnerFn
          ? await gateRunnerFn({ repoRoot, attempt: repairsUsed, modified: lastModified })
          : await runShellVerify(verifyCommand, repoRoot);

        if (gate.exitCode === 0) {
          const codeChanged = lastModified.length > 0 || lastCreated.length > 0;
          safeRecordSuccess({
            shouldRecord: shouldRecordEpisodes,
            repoRoot,
            projectId: epProjectId,
            gitRemote: epGitRemote,
            touchedFiles,
            task: effectiveGoal,
            action: effectiveGoal,
            fixedBy: codeChanged ? `Edited ${[...lastModified, ...lastCreated].join(', ')} (${verifyCommand})` : null,
            codeChanged,
            runId
          });
          return {
            ok: true,
            verified: true,
            status: 'DONE',
            provider: currentProvider,
            repaired: repairsUsed > 0,
            repairsUsed,
            escalatedTo,
            filesModified: lastModified,
            createdFiles: lastCreated,
            verifyOutput: gate.stdout || 'PASS',
            consultationId: outcome.consultationId,
            chatUrl: outcome.chatUrl || null,
            routed,
            quotaPlan,
            effort: resolvedEffort,
            responseText: answerText
          };
        }

        errorHash = hashFailure(gate);
        stepError = `Verification command "${verifyCommand}" exited ${gate.exitCode}:\n${gate.stderr || gate.stdout || '(no output)'}`;
        if (repairsUsed < safeMaxRepairs && repair) {
          safeRecordFailure({
            shouldRecord: shouldRecordEpisodes,
            repoRoot,
            projectId: epProjectId,
            gitRemote: epGitRemote,
            touchedFiles,
            action: verifyCommand,
            stepError,
            reason: 'REPAIR_ATTEMPT_FAILED',
            runId,
            attempt: repairsUsed
          });
        }
      }
    }

    if (!repair || repairsUsed >= safeMaxRepairs) {
      safeRecordFailure({
        shouldRecord: shouldRecordEpisodes,
        repoRoot,
        projectId: epProjectId,
        gitRemote: epGitRemote,
        touchedFiles,
        action: verifyCommand || effectiveGoal,
        stepError,
        reason: 'VERIFY_FAILED',
        runId,
        attempt: repairsUsed
      });
      return {
        ok: false,
        verified: false,
        status: 'VERIFY_FAILED',
        provider: currentProvider,
        repaired: repairsUsed > 0,
        repairsUsed,
        escalatedTo,
        filesModified: lastModified,
        createdFiles: lastCreated,
        error: stepError,
        consultationId: outcome.consultationId,
        chatUrl: outcome.chatUrl || null,
        quotaPlan,
        responseText: answerText
      };
    }

    const effectiveHash = errorHash || crypto.createHash('sha256').update(stepError).digest('hex');
    const stagnated = prevErrorHash !== null && prevErrorHash === effectiveHash;
    const escalation = selectEscalationStep({
      currentTier: currentProvider,
      failureHash: effectiveHash,
      prevFailureHash: prevErrorHash,
      quotaLanes: activeQuotaStates,
      allowPeerFallback: true
    });
    prevErrorHash = effectiveHash;

    let sameThread = true;
    if (stagnated) {
      if (escalation.escalate && !triedProviders.has(escalation.nextTier)) {
        currentProvider = escalation.nextTier;
        escalatedTo = escalation.nextTier;
        triedProviders.add(currentProvider);
        sameThread = false;
      } else {
        if (options.hypothesisSearchOnStagnation !== false && !options._inHypothesisFallback && apply) {
          const hypo = await runParallelHypotheses({
            question: effectiveGoal,
            files: [...touchedFiles],
            verifyCommand,
            apply,
            noAutoStart: true,
            repoRoot,
            daemonPort,
            quotaStates: activeQuotaStates,
            dispatchFn: dispatch,
            ensureDaemonFn: async () => ({ running: true }),
            gateRunnerFn
          });
          if (hypo.ok) {
            return {
              ...hypo,
              repaired: true,
              repairsUsed,
              escalatedTo: hypo.provider,
              routed,
              quotaPlan
            };
          }
        }
        safeRecordFailure({
          shouldRecord: shouldRecordEpisodes,
          repoRoot,
          projectId: epProjectId,
          gitRemote: epGitRemote,
          touchedFiles,
          action: verifyCommand || effectiveGoal,
          stepError,
          reason: escalation.reason || 'REPAIR_STAGNATED',
          runId,
          attempt: repairsUsed
        });
        return {
          ok: false,
          verified: false,
          status: 'REPAIR_STAGNATED',
          provider: currentProvider,
          repairsUsed,
          escalatedTo,
          error: stepError,
          consultationId: outcome.consultationId,
          chatUrl: outcome.chatUrl || null,
          quotaPlan,
          responseText: answerText
        };
      }
    }

    const snippets = buildEditedFileSnippets(repoRoot, [...touchedFiles]);
    const repairText = compileRepairPrompt({ error: stepError, fileStateSnippet: snippets });
    const escalatedPrompt = sameThread
      ? repairText
      : `Task: ${effectiveGoal}\n\nPrevious attempt on alternate provider stagnated with the following error. Return complete <edit>/<create> XML fixes.\n\n${repairText}`;

    repairsUsed++;
    outcome = await dispatch({
      question: escalatedPrompt,
      provider: currentProvider,
      mode: 'edit',
      forceNewChat: !sameThread,
      resumeConsultationId: sameThread ? outcome.consultationId : null,
      maxAutoHops,
      noBridge: true,
      includeTree: false,
      repoRoot,
      filesTouched: touchedFiles.size,
      modelPreference: currentProvider === 'gemini' ? 'Neon' : undefined
    });
  }
}
