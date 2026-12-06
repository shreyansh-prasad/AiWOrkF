// Quota-Aware Adaptive Effort & Model Arbitrage Engine
// Consumes ClaudeSwitch (session/weekly % + account pool + chat token load) and Gemini native usage signals.

const CLAUDE_LEVELS = ['low', 'medium', 'high', 'extra', 'max'];
const GEMINI_LEVELS = ['low', 'medium', 'high'];

const RESET_PROXIMITY_DAMPEN_MS = 15 * 60 * 1000;
const CLAUDE_CONTEXT_BLOAT_TOKENS = 150000;
const CLAUDE_MAX_SAFE_TOKENS = 30000;

function clampPct(n) {
  return Math.max(0, Math.min(100, Math.round(Number(n) * 100) / 100));
}

function effectiveWindowPct(pct, resetMs, nowMs) {
  if (pct == null || Number.isNaN(Number(pct))) return null;
  if (resetMs != null && Number(resetMs) > 0 && Number(resetMs) <= nowMs) return 0;
  return clampPct(pct);
}

/**
 * Maps remaining percentage (0..100 or null) to deterministic quota zone.
 */
export function classifyQuotaZone(remainingPct) {
  if (remainingPct == null || Number.isNaN(Number(remainingPct))) return 'HEALTHY';
  const r = Number(remainingPct);
  if (r <= 0) return 'EXHAUSTED';
  if (r <= 8) return 'CRITICAL';
  if (r <= 20) return 'SCARCE';
  if (r <= 40) return 'CONSERVE';
  return 'HEALTHY';
}

/**
 * Normalizes ClaudeSwitch usage + SSE limit payloads + multi-account headroom.
 */
export function normalizeClaudeQuota(raw = null, nowMs = Date.now()) {
  if (!raw || typeof raw !== 'object') {
    return {
      remainingPct: null,
      sessionPct: null,
      weeklyPct: null,
      chatTotalTokens: 0,
      zone: 'HEALTHY',
      bestAlternateLabel: null,
      bestAlternateRemainingPct: null,
      availableAlternates: 0
    };
  }

  let effSession = effectiveWindowPct(raw.sessionPct ?? raw.fiveHourPct, raw.sessionResetMs, nowMs);
  const effWeekly = effectiveWindowPct(raw.weeklyPct ?? raw.sevenDayPct, raw.weeklyResetMs, nowMs);

  let remainingPct = null;
  if (effSession !== null || effWeekly !== null) {
    let sPressure = effSession ?? 0;
    const wPressure = effWeekly ?? 0;

    // Dampen 5h pressure when bucket resets within 15m and weekly quota is healthy (<80%)
    if (
      raw.sessionResetMs != null &&
      Number(raw.sessionResetMs) > nowMs &&
      (Number(raw.sessionResetMs) - nowMs) <= RESET_PROXIMITY_DAMPEN_MS &&
      wPressure < 80
    ) {
      sPressure = sPressure * 0.5;
    }

    const usedPct = Math.max(sPressure, wPressure);
    remainingPct = clampPct(100 - usedPct);
  } else if (raw.remainingPct != null && !Number.isNaN(Number(raw.remainingPct))) {
    remainingPct = clampPct(raw.remainingPct);
  }

  let bestAlternateLabel = null;
  let bestAlternateRemainingPct = null;
  let availableAlternates = 0;

  if (Array.isArray(raw.accounts)) {
    for (const acc of raw.accounts) {
      if (!acc || acc.isCurrent) continue;
      const aSess = effectiveWindowPct(acc.sessionPct, acc.sessionResetMs, nowMs) ?? 0;
      const aWeek = effectiveWindowPct(acc.weeklyPct, acc.weeklyResetMs, nowMs) ?? 0;
      const rem = clampPct(100 - Math.max(aSess, aWeek));
      if (rem > 0) availableAlternates++;
      if (bestAlternateRemainingPct === null || rem > bestAlternateRemainingPct) {
        bestAlternateRemainingPct = rem;
        bestAlternateLabel = acc.label || acc.id || null;
      }
    }
  }

  return {
    remainingPct,
    sessionPct: effSession,
    weeklyPct: effWeekly,
    chatTotalTokens: Number(raw.chatTotalTokens ?? raw.totalTokens ?? 0) || 0,
    zone: classifyQuotaZone(remainingPct),
    bestAlternateLabel,
    bestAlternateRemainingPct,
    availableAlternates
  };
}

/**
 * Normalizes Gemini native UI telemetry (banners, prompt counters, Neon lock state).
 */
export function normalizeGeminiQuota(raw = null, nowMs = Date.now()) {
  if (!raw || typeof raw !== 'object') {
    return {
      remainingPct: null,
      remainingPrompts: null,
      neonAvailable: true,
      zone: 'HEALTHY'
    };
  }

  const neonAvailable = raw.neonAvailable !== false;
  let remainingPct = null;

  if (raw.rateLimited || (!neonAvailable && raw.remainingPct == null && raw.remainingPrompts == null)) {
    remainingPct = 0;
  } else if (raw.resetAtMs != null && Number(raw.resetAtMs) > 0 && Number(raw.resetAtMs) <= nowMs) {
    remainingPct = 100;
  } else if (raw.remainingPct != null && !Number.isNaN(Number(raw.remainingPct))) {
    remainingPct = clampPct(raw.remainingPct);
  } else if (raw.remainingPrompts != null && !Number.isNaN(Number(raw.remainingPrompts))) {
    const n = Math.max(0, Number(raw.remainingPrompts));
    if (n === 0) remainingPct = 0;
    else if (n <= 1) remainingPct = 4;
    else if (n <= 3) remainingPct = 15;
    else if (n <= 8) remainingPct = 30;
    else remainingPct = 70;
  }

  if (!neonAvailable && remainingPct !== null && remainingPct > 0) {
    remainingPct = 0;
  }

  return {
    remainingPct,
    remainingPrompts: raw.remainingPrompts != null ? Number(raw.remainingPrompts) : null,
    neonAvailable,
    zone: classifyQuotaZone(remainingPct)
  };
}

function stepEffortDown(levels, idealLevel, zone, isCriticalFloor, forceExtraClamp = false) {
  const norm = String(idealLevel || levels[0]).toLowerCase();
  const idx = Math.max(0, levels.indexOf(norm));
  const isClaude = levels.length === 5;

  if (zone === 'CRITICAL' || zone === 'EXHAUSTED') {
    return levels[0]; // 'low'
  }
  if (zone === 'SCARCE' || forceExtraClamp) {
    if (isClaude) {
      const cap = isCriticalFloor && !forceExtraClamp ? 1 /* medium */ : 0 /* low */;
      return levels[Math.min(idx, cap)];
    }
    return levels[0]; // Gemini Neon 'low'
  }
  if (zone === 'CONSERVE') {
    const floorIdx = isCriticalFloor ? (isClaude ? 2 /* high */ : 1 /* medium */) : 0;
    const stepped = Math.max(0, idx - 1);
    return levels[Math.max(Math.min(idx, floorIdx), Math.min(idx, stepped))];
  }
  return levels[idx];
}

/**
 * Selects optimal provider, model preference, and thinking/effort level given live quota headroom.
 */
export function selectQuotaAwarePlan({
  provider = 'claude',
  idealEffort = 'medium',
  estimatedTokens = 0,
  isCriticalFloor = false,
  claudeQuota = null,
  geminiQuota = null,
  allowProviderFailover = true,
  allowModelDowngrade = true,
  nowMs = Date.now()
} = {}) {
  const normProv = String(provider || 'claude').toLowerCase() === 'gemini' ? 'gemini' : 'claude';
  const cNorm = normalizeClaudeQuota(claudeQuota, nowMs);
  const gNorm = normalizeGeminiQuota(geminiQuota, nowMs);

  let chosenProvider = normProv;
  let activeQuota = normProv === 'claude' ? cNorm : gNorm;
  let otherQuota = normProv === 'claude' ? gNorm : cNorm;
  let failoverTriggered = false;
  let recommendAccountRotation = false;
  let modelPreference = normProv === 'gemini' ? 'Neon' : undefined;
  let reason = `Quota ${activeQuota.zone} (${activeQuota.remainingPct ?? 'unknown'}% left)`;

  const isLowHeadroom = ['SCARCE', 'CRITICAL', 'EXHAUSTED'].includes(activeQuota.zone);
  const claudeHasHealthyAlt = normProv === 'claude'
    && cNorm.bestAlternateRemainingPct != null
    && cNorm.bestAlternateRemainingPct >= 30;

  if (isLowHeadroom) {
    if (claudeHasHealthyAlt) {
      recommendAccountRotation = true;
      reason = `Claude account ${cNorm.zone} (${cNorm.remainingPct}% left); ClaudeSwitch alternate "${cNorm.bestAlternateLabel}" has ${cNorm.bestAlternateRemainingPct}% left`;
    } else if (allowProviderFailover) {
      const otherRem = otherQuota.remainingPct ?? 100;
      const canCrossToClaude = normProv === 'gemini'
        && (otherRem >= 35 || (cNorm.bestAlternateRemainingPct ?? 0) >= 35)
        && estimatedTokens <= CLAUDE_MAX_SAFE_TOKENS;
      const canCrossToGemini = normProv === 'claude'
        && gNorm.neonAvailable
        && otherRem >= 35;

      if (canCrossToGemini || canCrossToClaude) {
        chosenProvider = normProv === 'claude' ? 'gemini' : 'claude';
        activeQuota = chosenProvider === 'claude' ? cNorm : gNorm;
        failoverTriggered = true;
        modelPreference = chosenProvider === 'gemini' ? 'Neon' : undefined;
        reason = `Cross-provider arbitrage: switched ${normProv} (${normProv === 'claude' ? cNorm.remainingPct : gNorm.remainingPct}% left) -> ${chosenProvider} (${activeQuota.remainingPct ?? 'healthy'}% left)`;
      }
    }
  }

  // Re-evaluate effort against the chosen provider's zone & context bloat
  const levels = chosenProvider === 'gemini' ? GEMINI_LEVELS : CLAUDE_LEVELS;
  const startingEffort = failoverTriggered
    ? (chosenProvider === 'gemini' ? (estimatedTokens >= 30000 ? 'medium' : 'low') : 'medium')
    : idealEffort;

  const isContextBloated = chosenProvider === 'claude'
    && cNorm.chatTotalTokens >= CLAUDE_CONTEXT_BLOAT_TOKENS
    && ['CONSERVE', 'SCARCE', 'CRITICAL'].includes(cNorm.zone);

  const finalEffort = stepEffortDown(levels, startingEffort, activeQuota.zone, isCriticalFloor, isContextBloated);

  // If Gemini stays active in CRITICAL/EXHAUSTED (or Neon locked), step Neon model -> Fast (Flash)
  if (
    chosenProvider === 'gemini'
    && allowModelDowngrade
    && (!gNorm.neonAvailable || ['CRITICAL', 'EXHAUSTED'].includes(gNorm.zone))
  ) {
    modelPreference = 'Fast';
    reason = `Gemini Neon ${!gNorm.neonAvailable ? 'locked' : gNorm.zone} (${gNorm.remainingPct ?? 0}% left); downgraded to Fast at Low thinking`;
  }

  return {
    provider: chosenProvider,
    effort: finalEffort,
    modelPreference,
    zone: activeQuota.zone,
    remainingPct: activeQuota.remainingPct,
    adjusted: failoverTriggered || finalEffort !== String(idealEffort).toLowerCase() || (normProv === 'gemini' && modelPreference !== 'Neon'),
    failoverTriggered,
    recommendAccountRotation,
    preferredAlternateLabel: cNorm.bestAlternateLabel,
    recommendNewChat: isContextBloated,
    reason
  };
}

export default {
  classifyQuotaZone,
  normalizeClaudeQuota,
  normalizeGeminiQuota,
  selectQuotaAwarePlan
};
