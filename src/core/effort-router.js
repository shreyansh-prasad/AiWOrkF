// Canonical Sonnet 5.5 Cognitive Effort Router
// Decided via Claude Consultation (consult_mwqomi19_8jaeopsg) on 2026-11-21

const DEFAULT_FLOOR_EXTRA = /\b(race(\s+condition)?|concurrency|deadlock|locks?|leases?|distributed|oauth|auth|authentication|authorization|crypto|cryptography|payments?|migrations?|schema\s+change)\b|delete.*prod/i;

/**
 * Routes a task to its optimal reasoning effort level:
 * - Low (1x): One step, no design choices, correctness checkable at a glance.
 * - Medium (2-3x): Default baseline. Well-specified work, single file, clear criteria.
 * - High (5x): Multiple interacting components, non-obvious root cause.
 * - Extra (10x): Subtle failure modes, concurrency, security, irreversible decisions.
 * - Max (20x+): Error cost vastly exceeds token cost, lock-free consensus, or Extra failed.
 *
 * Fully project-agnostic: accepts optional customRules to override or extend
 * defaults for any domain or project.
 *
 * @param {Object} task
 * @param {string} task.text - Title + Question + Code Context
 * @param {number} [task.filesTouched=1] - Estimated number of files modified
 * @param {boolean} [task.ambiguous=false] - Whether specifications are unclear
 * @param {boolean} [task.irreversible=false] - Whether action is hard to reverse (DB drops, migrations)
 * @param {boolean} [task.hasOracle=true] - Whether tests/compilers can instantly verify correctness
 * @param {number} [task.priorFailures=0] - Number of previous failed attempts on this task
 * @param {Object} [customRules] - Optional project-level override rules
 * @param {RegExp} [customRules.riskFloorRegex] - Additional or replacement high-risk regex
 * @param {number} [customRules.defaultScore] - Override default baseline score
 * @returns {'Low' | 'Medium' | 'High' | 'Extra' | 'Max'}
 */
export function routeEffort(task, customRules = null) {
  const LEVELS = ['Low', 'Medium', 'High', 'Extra', 'Max'];
  let score = customRules?.defaultScore !== undefined ? customRules.defaultScore : 1; // Default: Medium (Level 1)

  const filesTouched = task.filesTouched || 1;
  if (filesTouched >= 5) score += 2;
  else if (filesTouched >= 2) score += 1;

  if (task.ambiguous) score += 1;
  if (task.irreversible) score += 1;
  if (task.hasOracle) score -= 1; // Fast compiler/test verification available

  // Trivial single-step check
  if (filesTouched <= 1 && !task.ambiguous && task.hasOracle) {
    score = Math.min(score, 1);
  }

  // Enforce risk floor for sensitive domains
  const floorRegex = customRules?.riskFloorRegex || DEFAULT_FLOOR_EXTRA;
  if (task.text && floorRegex.test(task.text)) {
    score = Math.max(score, 3); // Extra floor (Level 3)
  }

  // Escalate on evidence: failing tests or prior attempt failed
  if (task.priorFailures) {
    score += Math.min(task.priorFailures, 2);
  }

  return LEVELS[Math.max(0, Math.min(score, 4))];
}

/**
 * Routes a Gemini Neon task to its optimal thinking level:
 * - Low: Small deterministic tasks (<30K tokens, <=1 file, oracle available)
 * - Medium: Bounded edits or multi-module tracing (2-9 files or 30K-150K tokens)
 * - High: Large 1M-class workloads (>=150K tokens or 10+ files), races/security, ambiguity, or retry
 *
 * @param {Object} task
 * @returns {'Low' | 'Medium' | 'High'}
 */
export function routeNeonEffort(task = {}, customRules = null) {
  const LEVELS = ['Low', 'Medium', 'High'];
  const filesTouched = task.filesTouched !== undefined ? task.filesTouched : 1;
  const tokens = task.estimatedTokens || 0;
  const mode = (task.mode || 'analysis').toLowerCase();

  let score = 0;

  if (tokens >= 150000 || filesTouched >= 10) score += 2;
  else if (tokens >= 30000 || filesTouched >= 2) score += 1;

  if (mode === 'edit') score += 1;
  if (task.ambiguous) score += 1;
  if (task.irreversible) score += 2;
  if (task.hasOracle === false) score += 1;
  if (task.priorFailures) score += Math.min(task.priorFailures, 2);

  const floorRegex = customRules?.riskFloorRegex || DEFAULT_FLOOR_EXTRA;
  if (task.text && floorRegex.test(task.text)) {
    score = Math.max(score, 2);
  }

  return LEVELS[Math.max(0, Math.min(score, 2))];
}

const ESCALATION_LADDER = ['kiro-4.5', 'antigravity', 'claude', 'gemini'];

function normalizeTierName(tier) {
  const raw = String(tier || 'kiro-4.5').trim().toLowerCase();
  if (raw === 'kiro' || raw === 'kiro-4.5') return 'kiro-4.5';
  if (raw === 'agy' || raw === 'antigravity') return 'antigravity';
  if (raw.startsWith('claude')) return 'claude';
  if (raw.startsWith('gemini')) return 'gemini';
  return ESCALATION_LADDER.includes(raw) ? raw : 'claude';
}

function isLaneHealthyForEscalation(tier, quotaLanes) {
  if (!quotaLanes) return true;
  const lane = quotaLanes[tier];
  if (!lane) return true;
  const zone = String(lane.quota?.zone || lane.zone || '').toUpperCase();
  const state = String(lane.state || '').toUpperCase();
  return zone !== 'EXHAUSTED' && state !== 'EXHAUSTED';
}

/**
 * Selects the next escalation rung (kiro-4.5 -> antigravity -> claude -> gemini)
 * on stagnation, consecutive failure threshold, or daily credit exhaustion while
 * skipping EXHAUSTED quota lanes.
 */
export function selectEscalationStep(options = {}) {
  const {
    failureHash = null,
    prevFailureHash = null,
    consecutiveFailures = 0,
    quotaLanes = null,
    kiroBudget = null,
    maxDailyKiroCredits = 5.0,
    allowPeerFallback = false
  } = options;

  const tier = normalizeTierName(options.currentTier);
  const hashStagnated = Boolean(failureHash && prevFailureHash && failureHash === prevFailureHash);
  const failureStagnated = Number(consecutiveFailures) >= 2;
  const kiroCapHit =
    tier === 'kiro-4.5' &&
    kiroBudget != null &&
    Number(kiroBudget.todayCredits ?? 0) >= Number(maxDailyKiroCredits);
  const currentExhausted = !isLaneHealthyForEscalation(tier, quotaLanes);

  if (!hashStagnated && !failureStagnated && !kiroCapHit && !currentExhausted) {
    return { escalate: false, nextTier: tier, reason: 'no_stagnation' };
  }

  const idx = ESCALATION_LADDER.indexOf(tier);
  for (let i = idx + 1; i < ESCALATION_LADDER.length; i++) {
    const candidate = ESCALATION_LADDER[i];
    if (isLaneHealthyForEscalation(candidate, quotaLanes)) {
      const reason = kiroCapHit
        ? 'kiro_credit_cap'
        : (currentExhausted ? 'lane_exhausted' : 'stagnated_step_up');
      return { escalate: true, nextTier: candidate, reason };
    }
  }

  if (allowPeerFallback && tier === 'gemini' && isLaneHealthyForEscalation('claude', quotaLanes)) {
    return { escalate: true, nextTier: 'claude', reason: 'peer_fallback' };
  }

  return { escalate: false, nextTier: tier, reason: 'all_higher_tiers_exhausted' };
}

export default { routeEffort, routeNeonEffort, selectEscalationStep };
