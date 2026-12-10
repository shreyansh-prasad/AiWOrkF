import crypto from 'node:crypto';
import { classifyProviderErrorText } from './circuit-breaker.js';
import { extractClarificationRequest } from './clarification.js';
import { compileClarificationReply, compilePeerPrompt, lintPeerPrompt } from './prompt-compiler.js';

const UNAVAILABLE_CLASSES = new Set([
  'captcha_gated',
  'auth_required',
  'circuit_open',
  'rate_limit',
  'provider_transient_error',
  'transient',
  'model_not_found'
]);

const CODE_FENCE_RE = /```/g;

function normalizeProvider(provider) {
  return String(provider || 'claude').toLowerCase() === 'gemini' ? 'gemini' : 'claude';
}

function providerDisplayName(provider) {
  return normalizeProvider(provider) === 'gemini' ? 'GEMINI NEON' : 'CLAUDE';
}

/**
 * Formats an explicit, high-visibility health status & alert message whenever a provider fails or degrades.
 */
export function formatProviderHealthAlert({
  provider = 'claude',
  ok = true,
  status = 'DONE',
  errorClass = null,
  error = '',
  outcomeClass = '',
  chatUrl = null,
  attemptCount = 1
} = {}) {
  const normProv = normalizeProvider(provider);
  const label = providerDisplayName(normProv);
  const cleanErrClass = String(errorClass || '').toLowerCase();
  const cleanErr = String(error || '').trim();

  if (ok && outcomeClass !== 'UNAVAILABLE_OR_ERROR' && outcomeClass !== 'INCOMPLETE_OR_SHALLOW') {
    return {
      provider: normProv,
      ok: true,
      usable: true,
      status: status || 'DONE',
      errorClass: null,
      chatUrl: chatUrl || null,
      alert: null
    };
  }

  if (outcomeClass === 'INCOMPLETE_OR_SHALLOW') {
    return {
      provider: normProv,
      ok: Boolean(ok),
      usable: true,
      status: 'INCOMPLETE_RESPONSE',
      errorClass: 'incomplete_response',
      chatUrl: chatUrl || null,
      alert: `[WARNING] ${label} returned an incomplete or shallow response (${cleanErr || 'partial sections only'}).`
    };
  }

  let alert;
  if (cleanErrClass === 'captcha_gated' || /captcha_gated|sorry\/index/i.test(cleanErr)) {
    alert = `[ALERT] ${label} NOT USED (CAPTCHA_GATED): Browser hit verification gate; manual solve required in Chrome (${cleanErr || 'captcha'}).`;
  } else if (cleanErrClass === 'auth_required' || /auth_required|login|sign in/i.test(cleanErr)) {
    alert = `[ALERT] ${label} NOT USED (AUTH_REQUIRED): Provider session is signed out; manual login required (${cleanErr || 'sign-in'}).`;
  } else if (cleanErrClass === 'circuit_open' || /circuit breaker open/i.test(cleanErr)) {
    alert = `[ALERT] ${label} NOT USED (CIRCUIT_OPEN): Cooling down after repeated failures (${cleanErr || 'circuit open'}).`;
  } else if (/response_stopped_prematurely|you stopped/i.test(cleanErr)) {
    alert = `[ALERT] ${label} NOT USED (RESPONSE_STOPPED): Generation stopped prematurely before completing the answer.`;
  } else {
    alert = `[ALERT] ${label} NOT USED (${(cleanErrClass || 'UNAVAILABLE').toUpperCase()}): ${cleanErr || 'Provider failed to produce a usable response'} (attempts=${attemptCount}).`;
  }

  return {
    provider: normProv,
    ok: false,
    usable: false,
    status: 'UNAVAILABLE',
    errorClass: cleanErrClass || 'provider_transient_error',
    chatUrl: chatUrl || null,
    alert
  };
}

/**
 * Extracts explicit numbered items or named subsections requested in goal/deliverable (e.g. "(1) A, (2) B, (3) C").
 */
export function isTurn1NegationResponse(text = '') {
  const clean = String(text || '').trim();
  if (!clean || clean.length > 1400) return false;
  if (/```[\s\S]*```/.test(clean) && clean.length > 500) return false;
  return /^(?:I cannot inspect|No (?:workspace |repository |source |relevant )?files\b|No files,\s*code\b|I do not have access to)/i.test(clean)
    || (/\b(?:cannot inspect|not attached|no (?:workspace |repository |source )?files (?:or|were) attached)\b/i.test(clean.slice(0, 320))
      && /\b(?:please share|share the following|paste the file)\b/i.test(clean));
}

export function extractExpectedDeliverableParts(goal = '', deliverable = '') {
  const combined = `${goal || ''}\n${deliverable || ''}`;
  const items = [];

  const parenMatches = [...combined.matchAll(/\((\d+)\)\s*([^,.;\n()]{2,60})/g)];
  for (const m of parenMatches) {
    items.push({ index: Number(m[1]), label: m[2].trim().replace(/:\s*$/, '') });
  }

  if (items.length >= 2) {
    return items;
  }

  const countMatch = combined.match(/\b(\d+)\s+(?:concise\s+)?(?:sections?|points?|parts?|items?|steps?|modules?|pillars?)\b/i)
    || combined.match(/\b(?:sections?|points?)\s+1\s*(?:-|to|through)\s*(\d+)\b/i);
  if (countMatch) {
    const count = Math.min(12, Math.max(0, Number(countMatch[1])));
    if (count >= 3) {
      return Array.from({ length: count }, (_, idx) => ({ index: idx + 1, label: `Part ${idx + 1}` }));
    }
  }
  return [];
}

/**
 * Finds which top-level numbered points / section headings are present in a peer response.
 */
function extractDeliveredSectionHeaders(responseText = '') {
  const withoutFences = String(responseText || '').replace(/```[\s\S]*?```/g, '');
  const delivered = [];
  const lines = withoutFences.split(/\r?\n/);

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;
    const m = line.match(/^(?:#{1,4}\s*)?(?:\*\*)?(?:Section\s+|Point\s+|Part\s+)?(\d+)[.):]\s*(?:\*\*)?(.{2,80})$/i);
    if (m) {
      const idx = Number(m[1]);
      const title = m[2].replace(/\*\*$/g, '').trim();
      if (!delivered.some(d => d.index === idx)) {
        delivered.push({ index: idx, title });
      }
    }
  }
  return delivered;
}

function hasUnclosedStructures(text = '') {
  const raw = String(text || '');
  const fenceMatches = raw.match(CODE_FENCE_RE) || [];
  if (fenceMatches.length % 2 === 1) return { unclosed: true, reason: 'unclosed_code_fence' };

  const openRes = (raw.match(/<result\b/gi) || []).length;
  const closeRes = (raw.match(/<\/result>/gi) || []).length;
  if (openRes > closeRes) return { unclosed: true, reason: 'unclosed_result_block' };

  if (/(?:[:,\u2014])\s*$/.test(raw.trim()) && raw.trim().length > 80) {
    return { unclosed: true, reason: 'trailing_colon_or_comma' };
  }
  if (/^#{1,4}\s+[^\n]{2,80}$/.test(raw.trim().split(/\r?\n/).pop() || '')) {
    return { unclosed: true, reason: 'trailing_empty_heading' };
  }
  return { unclosed: false, reason: null };
}

/**
 * Classifies a peer AI response or error into a deterministic dialogue action state.
 */
export function analyzePeerResponse({
  responseText = '',
  goal = '',
  deliverable = '',
  mode = 'analysis',
  provider = 'claude',
  error = null,
  errorClass = null,
  chatUrl = null
} = {}) {
  const normProv = normalizeProvider(provider);
  const rawText = String(responseText || '').trim();
  const normErrClass = String(errorClass || '').toLowerCase();

  if (error || UNAVAILABLE_CLASSES.has(normErrClass)) {
    const inferredErrClass = normErrClass
      || (/captcha_gated|sorry\/index/i.test(String(error || '')) ? 'captcha_gated'
        : (/auth_required|login|sign in/i.test(String(error || '')) ? 'auth_required'
          : 'provider_transient_error'));
    const health = formatProviderHealthAlert({
      provider: normProv,
      ok: false,
      errorClass: inferredErrClass,
      error: error || rawText,
      outcomeClass: 'UNAVAILABLE_OR_ERROR',
      chatUrl
    });
    return {
      outcomeClass: 'UNAVAILABLE_OR_ERROR',
      usable: false,
      clear: false,
      complete: false,
      truncated: false,
      needsClarification: false,
      clarificationKind: 'NONE',
      questionsForAntigravity: [],
      codeQuestions: [],
      completedParts: [],
      missingParts: [],
      reasons: [inferredErrClass],
      health
    };
  }

  const classifiedErr = classifyProviderErrorText(rawText);
  if (classifiedErr.isError) {
    const effectiveErrClass = classifiedErr.reason === 'response_stopped_prematurely'
      ? 'response_stopped_prematurely'
      : (classifiedErr.errorClass || 'provider_transient_error');
    const health = formatProviderHealthAlert({
      provider: normProv,
      ok: false,
      errorClass: effectiveErrClass,
      error: `${classifiedErr.reason}: ${rawText.slice(0, 140)}`,
      outcomeClass: 'UNAVAILABLE_OR_ERROR',
      chatUrl
    });
    return {
      outcomeClass: 'UNAVAILABLE_OR_ERROR',
      usable: false,
      clear: false,
      complete: false,
      truncated: false,
      needsClarification: false,
      clarificationKind: 'NONE',
      questionsForAntigravity: [],
      codeQuestions: [],
      completedParts: [],
      missingParts: [],
      reasons: [classifiedErr.reason || 'provider_transient_error'],
      health
    };
  }

  const clarification = extractClarificationRequest(rawText);
  if (clarification.needsClarification) {
    const isCodeOnly = clarification.kind === 'CODE' && clarification.userQuestions.length === 0;
    const questions = [
      ...(clarification.userQuestions || []),
      ...(isCodeOnly ? [] : (clarification.codeQuestions || []))
    ];
    return {
      outcomeClass: isCodeOnly ? 'NEEDS_CODE_CONTEXT' : 'NEEDS_CLARIFICATION',
      usable: true,
      clear: false,
      complete: false,
      truncated: false,
      needsClarification: true,
      clarificationKind: clarification.kind,
      proposal: clarification.proposal || '',
      questionsForAntigravity: questions,
      codeQuestions: clarification.codeQuestions || [],
      completedParts: [],
      missingParts: [],
      reasons: [isCodeOnly ? 'code_lookup_requested' : 'clarification_requested'],
      health: formatProviderHealthAlert({ provider: normProv, ok: true, status: clarification.kind, chatUrl })
    };
  }

  const reasons = [];
  const structCheck = hasUnclosedStructures(rawText);
  if (structCheck.unclosed) {
    reasons.push(structCheck.reason);
  }

  const expectedParts = extractExpectedDeliverableParts(goal, deliverable);
  const deliveredHeaders = extractDeliveredSectionHeaders(rawText);
  const lowerResponse = rawText.toLowerCase();
  const missingParts = [];

  if (expectedParts.length >= 2) {
    for (const exp of expectedParts) {
      const hasIdx = deliveredHeaders.some(d => d.index === exp.index);
      const labelToken = exp.label.replace(/^Part\s+\d+$/i, '').trim().toLowerCase();
      const hasLabelText = labelToken.length >= 4 && lowerResponse.includes(labelToken);
      if (!hasIdx && !hasLabelText) {
        missingParts.push(`${exp.index}. ${exp.label}`);
      }
    }
    if (missingParts.length > 0 && (deliveredHeaders.length <= 1 || missingParts.length >= Math.ceil(expectedParts.length / 2))) {
      reasons.push(`missing_expected_sections(${missingParts.length}/${expectedParts.length})`);
    }
  }

  if (mode !== 'edit' && isTurn1NegationResponse(rawText)) {
    reasons.push('turn1_unhelpful_negation');
  } else if (mode !== 'edit' && rawText.length < 90 && (String(goal || '').length > 80 || expectedParts.length >= 2 || /[,:\-—]$/.test(rawText))) {
    reasons.push('too_short_for_requested_deliverable');
  }

  if (reasons.length > 0) {
    const truncated = structCheck.unclosed || missingParts.length > 0;
    const summaryReason = reasons.join(', ');
    return {
      outcomeClass: 'INCOMPLETE_OR_SHALLOW',
      usable: true,
      clear: false,
      complete: false,
      truncated,
      needsClarification: false,
      clarificationKind: 'NONE',
      questionsForAntigravity: [],
      codeQuestions: [],
      completedParts: deliveredHeaders.map(d => `${d.index}. ${d.title}`),
      missingParts,
      reasons,
      health: formatProviderHealthAlert({
        provider: normProv,
        ok: true,
        outcomeClass: 'INCOMPLETE_OR_SHALLOW',
        error: summaryReason,
        chatUrl
      })
    };
  }

  return {
    outcomeClass: 'COMPLETE_AND_CLEAR',
    usable: true,
    clear: true,
    complete: true,
    truncated: false,
    needsClarification: false,
    clarificationKind: 'NONE',
    questionsForAntigravity: [],
    codeQuestions: [],
    completedParts: deliveredHeaders.map(d => `${d.index}. ${d.title}`),
    missingParts: [],
    reasons: [],
    health: formatProviderHealthAlert({ provider: normProv, ok: true, status: 'DONE', chatUrl })
  };
}

/**
 * Generates a response-grounded Turn-N follow-up prompt strictly from the previous reply and identified gaps.
 */
export function buildReactiveFollowUpPrompt({
  provider = 'claude',
  previousResponse = '',
  analysis = null,
  goal = '',
  deliverable = '',
  guidance = ''
} = {}) {
  const normProv = normalizeProvider(provider);
  const evalResult = analysis || analyzePeerResponse({ provider: normProv, responseText: previousResponse, goal, deliverable });
  const prevClean = String(previousResponse || '').trim();
  const prevWasNegation = Boolean(evalResult.reasons?.includes('turn1_unhelpful_negation') || isTurn1NegationResponse(prevClean));
  const coveredLabel = prevWasNegation
    ? ''
    : (evalResult.completedParts?.length > 0
        ? evalResult.completedParts.join('; ')
        : prevClean.split(/\r?\n/).find(Boolean)?.slice(0, 140) || 'the initial opening section');

  const gapLines = [];
  if (prevWasNegation) {
    gapLines.push(`Answer "${goal}" directly now using the description already provided; state brief assumptions if specific source files aren't pasted, and list optional files to inspect at the end.`);
  }
  if (evalResult.missingParts?.length > 0) {
    gapLines.push(`Cover the remaining missing items in full: ${evalResult.missingParts.join('; ')}.`);
  }
  if (evalResult.reasons?.includes('unclosed_code_fence') || evalResult.reasons?.includes('trailing_colon_or_comma') || evalResult.reasons?.includes('trailing_empty_heading')) {
    const tailAnchor = prevClean.slice(-120).replace(/\s+/g, ' ');
    gapLines.push(`Complete the cut-off ending cleanly from "...${tailAnchor}" with closed code/XML fences.`);
  }
  if (evalResult.reasons?.includes('too_short_for_requested_deliverable') && evalResult.missingParts?.length === 0) {
    gapLines.push(`Expand concretely on "${deliverable || goal}" with verifiable specifics, failure modes, and assumptions.`);
  }
  if (guidance && String(guidance).trim()) {
    gapLines.push(String(guidance).trim());
  }
  if (gapLines.length === 0) {
    gapLines.push('Provide concrete details, trade-offs, and any clarifying questions needed to reach full clarity.');
  }

  if (normProv === 'gemini') {
    const parts = [];
    if (coveredLabel) {
      parts.push(`# Prior Response Anchor\nAlready covered in the previous reply: ${coveredLabel}`);
    }
    parts.push(
      `# Targeted Follow-Up\n${coveredLabel ? 'Continue in this same chat without repeating already-completed sections:\n' : 'Continue in this same chat:\n'}${gapLines.map((line, idx) => `${idx + 1}. ${line}`).join('\n')}`
    );
    parts.push(
      'Answer directly and completely without repeating earlier disclaimers. Only pause to ask a question if missing details make an answer impossible.'
    );
    return parts.join('\n\n');
  }

  return [
    `<follow_up provider="claude" same_thread="true">`,
    `<prior_anchor>${coveredLabel}</prior_anchor>`,
    `<next_request>`,
    ...gapLines.map(line => `- ${line}`),
    `</next_request>`,
    `<constraints>Do not repeat already-completed sections. If any workspace detail or trade-off remains ambiguous, ask clarifying questions back before concluding.</constraints>`,
    `</follow_up>`
  ].join('\n');
}

export function stitchContinuedResponse(prevText = '', nextText = '') {
  const prev = String(prevText || '').replace(/\r/g, '').replace(/^\n+|\n+$/g, '');
  const next = String(nextText || '').replace(/\r/g, '').replace(/^\n+|\n+$/g, '');
  if (!prev.trim()) return next.trim();
  if (!next.trim()) return prev.trim();
  if (next.trim().length >= prev.trim().length * 1.15 && next.includes(prev.trim().slice(0, 48))) {
    return next.trim();
  }

  const normWs = (s) => s.replace(/[ \t]+$/gm, '');
  const a = normWs(prev).split('\n');
  let b = normWs(next).split('\n');

  // If Turn 1 left an odd triple-backtick fence open and Turn 2 re-opened it on line 0, strip duplicate fence
  const prevFences = (normWs(prev).match(/^```/gm) || []).length;
  if (b.length > 0 && /^```\w*$/.test(b[0]) && prevFences % 2 === 1) {
    b.shift();
  }
  if (b.length === 0) return a.join('\n');

  // Drop partial truncated final line in Turn 1 when Turn 2 strictly extends that exact line
  const lastA = a[a.length - 1] || '';
  if (lastA.trim() && b[0].startsWith(lastA) && b[0].length > lastA.length) {
    a.pop();
  }

  // Trim longest exact 1..6 line boundary overlap only when distinctive (>= 12 non-whitespace chars)
  let trimmedOverlap = false;
  for (let k = Math.min(6, a.length, b.length); k > 0; k--) {
    const tail = a.slice(-k);
    const matches = tail.every((line, idx) => line === b[idx]);
    const nonWsLen = tail.reduce((acc, line) => acc + line.trim().length, 0);
    if (matches && nonWsLen >= 12) {
      b = b.slice(k);
      trimmedOverlap = true;
      break;
    }
  }

  if (b.length === 0) return a.join('\n');
  if (trimmedOverlap) return [...a, ...b].join('\n');
  return `${a.join('\n')}\n\n${b.join('\n')}`;
}

/**
 * Drives a true response-reactive multi-turn two-way dialogue on the exact SAME chat thread.
 */
export async function runInteractiveDialogue(options = {}) {
  const {
    question = '',
    goal = '',
    deliverable = '',
    constraints = [],
    rawUserPrompt = '',
    allowVerbatim = false,
    provider = 'claude',
    mode = 'analysis',
    files = [],
    maxTurns = 3,
    autoFollowUp = true,
    onClarification = null,
    followUpPlanner = null,
    forceNewChat = false,
    resumeConsultationId = null,
    sessionKey = null,
    persist = false,
    ephemeral,
    effort = null,
    forceEffort = false,
    repoRoot = process.cwd(),
    daemonPort = Number(process.env.AI_BRAIN_PORT || 4100),
    ensureDaemonFn = async () => ({ running: true }),
    askFn = null
  } = options;

  const normProv = normalizeProvider(provider);
  const safeMaxTurns = Math.max(1, Math.min(6, Number(maxTurns) || 3));
  const effectiveGoal = String(goal || question || '').trim();
  if (!effectiveGoal) throw new Error('question or goal is required for runInteractiveDialogue');

  await ensureDaemonFn({ port: daemonPort, timeoutMs: 8000, autoSpawn: !options.noAutoStart });
  if (!askFn) {
    throw new Error('runInteractiveDialogue requires an askFn dispatch function');
  }

  let currentPrompt = question && !goal && !deliverable && constraints.length === 0
    ? question
    : compilePeerPrompt({
        id: `dlg_${Date.now().toString(36)}`,
        provider: normProv,
        mode,
        rawUserUtterance: rawUserPrompt,
        goal: effectiveGoal,
        constraints,
        deliverable,
        allowVerbatim: allowVerbatim || !rawUserPrompt
      });

  const lint = lintPeerPrompt(currentPrompt, {
    provider: normProv,
    rawUserUtterance: rawUserPrompt,
    allowVerbatim: allowVerbatim || !rawUserPrompt
  });
  if (!lint.ok) {
    const err = new Error(`Prompt compiler lint failed: ${lint.issues.map(i => i.message).join(' | ')}`);
    err.code = 'PROMPT_LINT_FAILED';
    err.issues = lint.issues;
    throw err;
  }

  const turns = [];
  const seenFollowUpHashes = new Set();
  let lastConsultationId = resumeConsultationId || null;
  let lastWasEphemeral = false;
  let lastThreadId = null;
  let lastChatUrl = null;
  let combinedResponseText = '';
  let lastTurnWasCustomFollowUp = false;
  let lastCombinedAnalysis = null;

  for (let turnIdx = 1; turnIdx <= safeMaxTurns; turnIdx++) {
    let outcome;
    try {
      const canResumeSame = turnIdx === 1
        ? Boolean(resumeConsultationId)
        : (!lastWasEphemeral && Boolean(lastConsultationId));
      const dispatchedPrompt = (turnIdx > 1 && lastWasEphemeral && combinedResponseText)
        ? `${currentPrompt}\n\n[Prior response]:\n${combinedResponseText.slice(0, 2000)}`
        : currentPrompt;
      outcome = await askFn({
        question: dispatchedPrompt,
        provider: normProv,
        mode,
        rawUserPrompt: rawUserPrompt || undefined,
        allowVerbatim,
        forceNewChat: turnIdx === 1 ? Boolean(forceNewChat && !resumeConsultationId) : !canResumeSame,
        resumeConsultationId: turnIdx === 1 ? resumeConsultationId : (canResumeSame ? lastConsultationId : undefined),
        sessionKey: sessionKey || undefined,
        sensitive: Boolean(options.sensitive),
        persist,
        ephemeral,
        repoRoot,
        files,
        filesTouched: files.length,
        effort: effort ? String(effort).toLowerCase() : undefined,
        forceEffort: Boolean(forceEffort),
        modelPreference: normProv === 'gemini' ? 'Neon' : undefined
      });
    } catch (err) {
      const errAnalysis = analyzePeerResponse({
        provider: normProv,
        goal: effectiveGoal,
        deliverable,
        mode,
        error: err?.message || String(err),
        errorClass: err?.errorClass || null,
        chatUrl: lastChatUrl
      });
      turns.push({ turn: turnIdx, prompt: currentPrompt, error: err?.message || String(err), analysis: errAnalysis });
      return {
        ok: false,
        status: 'FAILED',
        provider: normProv,
        turnsUsed: turns.length,
        turns,
        consultationId: lastConsultationId,
        threadId: lastThreadId,
        chatUrl: lastChatUrl,
        error: err?.message || String(err),
        errorClass: errAnalysis.health.errorClass,
        health: errAnalysis.health,
        alerts: errAnalysis.health.alert ? [errAnalysis.health.alert] : []
      };
    }

    lastConsultationId = outcome?.consultationId || lastConsultationId;
    lastWasEphemeral = Boolean(outcome?.ephemeral);
    lastThreadId = outcome?.threadId || lastThreadId;
    lastChatUrl = outcome?.chatUrl || lastChatUrl;

    const replyText = outcome?.responseText || '';
    const analysis = analyzePeerResponse({
      provider: normProv,
      responseText: replyText,
      goal: effectiveGoal,
      deliverable,
      mode,
      error: outcome && outcome.success === false ? (outcome.error || 'Provider failed') : null,
      errorClass: outcome?.errorClass || null,
      chatUrl: lastChatUrl
    });

    // Honor explicit PARK status from askFn / remote-server even if prose lacked extra cues
    if (outcome?.needsClarification && analysis.outcomeClass !== 'UNAVAILABLE_OR_ERROR') {
      analysis.outcomeClass = 'NEEDS_CLARIFICATION';
      analysis.needsClarification = true;
      analysis.clear = false;
      if (Array.isArray(outcome.userQuestions) && outcome.userQuestions.length > 0 && analysis.questionsForAntigravity.length === 0) {
        analysis.questionsForAntigravity = outcome.userQuestions;
      }
    }

    turns.push({
      turn: turnIdx,
      prompt: currentPrompt,
      consultationId: lastConsultationId,
      responseText: replyText,
      analysis
    });

    if (analysis.outcomeClass === 'UNAVAILABLE_OR_ERROR') {
      return {
        ok: false,
        status: 'FAILED',
        provider: normProv,
        turnsUsed: turns.length,
        turns,
        consultationId: lastConsultationId,
        threadId: lastThreadId,
        chatUrl: lastChatUrl,
        error: outcome?.error || analysis.health.alert,
        errorClass: analysis.health.errorClass,
        health: analysis.health,
        alerts: analysis.health.alert ? [analysis.health.alert] : []
      };
    }

    combinedResponseText = stitchContinuedResponse(combinedResponseText, replyText);
    const combinedAnalysis = turnIdx > 1
      ? analyzePeerResponse({
          provider: normProv,
          responseText: combinedResponseText,
          goal: effectiveGoal,
          deliverable,
          mode,
          chatUrl: lastChatUrl
        })
      : analysis;
    lastCombinedAnalysis = combinedAnalysis;

    if (analysis.outcomeClass === 'NEEDS_CLARIFICATION') {
      if (typeof onClarification === 'function' && turnIdx < safeMaxTurns) {
        const answerText = await onClarification({
          turn: turnIdx,
          provider: normProv,
          responseText: replyText,
          proposal: analysis.proposal || outcome?.proposal || '',
          questions: analysis.questionsForAntigravity,
          consultationId: lastConsultationId,
          chatUrl: lastChatUrl
        });
        if (answerText && String(answerText).trim()) {
          lastTurnWasCustomFollowUp = false;
          currentPrompt = compileClarificationReply({
            consultationId: lastConsultationId,
            userReply: String(answerText).trim(),
            resumeMode: mode,
            provider: normProv
          });
          continue;
        }
      }

      return {
        ok: true,
        status: outcome?.status || 'NEEDS_USER_INPUT',
        needsClarification: true,
        proposal: analysis.proposal || outcome?.proposal || '',
        userQuestions: analysis.questionsForAntigravity,
        provider: normProv,
        turnsUsed: turns.length,
        turns,
        consultationId: lastConsultationId,
        threadId: lastThreadId,
        chatUrl: lastChatUrl,
        responseText: replyText,
        combinedResponseText,
        health: analysis.health,
        alerts: []
      };
    }

    const hasStructuralTruncation = Array.isArray(analysis.reasons) && analysis.reasons.some(r => r.startsWith('unclosed_'));
    if (
      analysis.outcomeClass === 'INCOMPLETE_OR_SHALLOW' &&
      combinedAnalysis.outcomeClass === 'INCOMPLETE_OR_SHALLOW' &&
      (!lastTurnWasCustomFollowUp || hasStructuralTruncation) &&
      autoFollowUp &&
      turnIdx < safeMaxTurns
    ) {
      lastTurnWasCustomFollowUp = false;
      const nextFollowUp = buildReactiveFollowUpPrompt({
        provider: normProv,
        previousResponse: replyText,
        analysis: combinedAnalysis,
        goal: effectiveGoal,
        deliverable
      });
      const sig = crypto.createHash('sha256').update(nextFollowUp).digest('hex');
      if (seenFollowUpHashes.has(sig)) break;
      seenFollowUpHashes.add(sig);
      currentPrompt = nextFollowUp;
      continue;
    }

    if (typeof followUpPlanner === 'function' && turnIdx < safeMaxTurns) {
      const planned = await followUpPlanner({
        turn: turnIdx,
        provider: normProv,
        responseText: replyText,
        combinedResponseText,
        analysis,
        turns,
        goal: effectiveGoal,
        consultationId: lastConsultationId,
        chatUrl: lastChatUrl
      });
      const nextText = typeof planned === 'string'
        ? planned.trim()
        : (planned && planned.done === false && planned.nextPrompt ? String(planned.nextPrompt).trim() : '');
      if (nextText) {
        const sig = crypto.createHash('sha256').update(nextText).digest('hex');
        if (!seenFollowUpHashes.has(sig)) {
          seenFollowUpHashes.add(sig);
          lastTurnWasCustomFollowUp = true;
          currentPrompt = nextText;
          continue;
        }
      }
    }

    break;
  }

  const finalTurn = turns[turns.length - 1];
  const finalAnalysis = lastCombinedAnalysis || finalTurn?.analysis;
  const alerts = [];
  if (finalAnalysis?.health?.alert) alerts.push(finalAnalysis.health.alert);

  return {
    ok: true,
    status: finalAnalysis?.outcomeClass === 'INCOMPLETE_OR_SHALLOW' && !lastTurnWasCustomFollowUp ? 'INCOMPLETE_RESPONSE' : 'DONE',
    needsClarification: false,
    provider: normProv,
    turnsUsed: turns.length,
    turns,
    consultationId: lastConsultationId,
    threadId: lastThreadId,
    chatUrl: lastChatUrl,
    responseText: combinedResponseText || finalTurn?.responseText || '',
    lastResponseText: finalTurn?.responseText || '',
    analysis: finalAnalysis,
    health: finalAnalysis?.health || formatProviderHealthAlert({ provider: normProv, ok: true, chatUrl: lastChatUrl }),
    alerts
  };
}

export default {
  formatProviderHealthAlert,
  extractExpectedDeliverableParts,
  analyzePeerResponse,
  buildReactiveFollowUpPrompt,
  stitchContinuedResponse,
  runInteractiveDialogue
};
