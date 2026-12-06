// Antigravity Reactive Advisor backed by Claude Sonnet 5.5 Extra's 12-Factor Rubric

export const ROUTING_RUBRIC_FACTORS = [
  { number: 1, name: 'Huge multi-file ingestion', winner: 'gemini', modelLabel: 'Gemini Neon', effort: 'neon', rule: 'Input > 150K tokens or >= 25 files' },
  { number: 2, name: 'Whole-repo architecture & dependency tracing', winner: 'gemini', modelLabel: 'Gemini Neon', effort: 'neon', rule: 'Span >= 3 modules or dependency trace' },
  { number: 3, name: 'Surgical single-file bug root-causing', winner: 'claude', modelLabel: 'Claude Sonnet 5.5 High', effort: 'high', rule: '<= 5 files & <= 30K tokens + repro/trace' },
  { number: 4, name: 'First-principles design & trade-offs', winner: 'claude', modelLabel: 'Claude Sonnet 5.5 Extra', effort: 'extra', rule: 'Architectural trade-off < 5K tokens' },
  { number: 5, name: 'Verbatim <old>/<new> patch accuracy', winner: 'claude', modelLabel: 'Claude Sonnet 5.5 Medium', effort: 'medium', rule: 'Bounded edit fitting Claude window' },
  { number: 6, name: 'Refactor across 10+ files', winner: 'gemini', modelLabel: 'Gemini Neon', effort: 'neon', rule: '>= 10 files changed or repo-wide rename' },
  { number: 7, name: 'Concurrency, races, distributed & security audits', winner: 'claude', modelLabel: 'Claude Sonnet 5.5 Extra', effort: 'extra', rule: 'Critical-path <= 30K tokens' },
  { number: 8, name: 'Strict XML/JSON schema adherence', winner: 'claude', modelLabel: 'Claude Sonnet 5.5 Medium', effort: 'medium', rule: 'Machine-parsed small output' },
  { number: 9, name: 'Low latency & fast turnaround', winner: 'claude', modelLabel: 'Claude Sonnet 5.5 Low', effort: 'low', rule: 'Small task < 20K tokens' },
  { number: 10, name: 'Free-tier quota headroom & exploratory loops', winner: 'gemini', modelLabel: 'Gemini Neon', effort: 'neon', rule: 'Exploratory/iterative discovery' },
  { number: 11, name: 'Docs, boilerplate & multi-module tests', winner: 'gemini', modelLabel: 'Gemini Neon', effort: 'neon', rule: 'Tests/docs spanning >= 3 modules' },
  { number: 12, name: 'Adversarial spec review (/grill-me)', winner: 'claude', modelLabel: 'Claude Sonnet 5.5 High', effort: 'high', rule: 'Spec critique <= 20K tokens' }
];

const FACTOR_BY_NUMBER = new Map(ROUTING_RUBRIC_FACTORS.map(f => [f.number, f]));

const CRITICAL_SECURITY_RACE_RE = /\b(race(\s+condition)?|concurrency|deadlock|locks?|leases?|distributed|toctou|security|auth|oauth|crypto|migration)\b/i;
const DESIGN_TRADEOFF_RE = /\b(architect(ure|ural)?|trade[-\s]?off|design|consistency|protocol|vs\.?|queue\s+vs\s+lock)\b/i;
const BUG_DEBUG_RE = /\b(bug|crash|debug|root[-\s]?cause|stack\s*trace|repro|failing|error|exception|fix)\b/i;
const SPEC_REVIEW_RE = /\b(spec|grill|blind[-\s]?spot|adversarial|edge\s*case|review\s+requirements)\b/i;
const TRACE_ARCH_RE = /\b(who\s+calls|dependency|dependencies|across\s+modules|whole\s+repo|codebase\s+map|imports)\b/i;
const REFACTOR_RE = /\b(refactor|rename\s+across|across\s+codebase)\b/i;
const EXPLORE_RE = /\b(explore|exploratory|brainstorm|iterate)\b/i;

function selectMatchedFactor({ text = '', estimatedTokens = 0, fileCount = 0, mode = 'analysis' }) {
  // Large context / cross-repo capabilities unambiguously favor Gemini Neon (1M window)
  if (estimatedTokens > 150000 || fileCount >= 25) return 1;
  if (fileCount >= 10 || (REFACTOR_RE.test(text) && fileCount >= 3)) return 6;
  if ((mode === 'docs' || mode === 'test') && fileCount >= 3) return 11;
  if (fileCount >= 3 || (TRACE_ARCH_RE.test(text) && estimatedTokens >= 0)) {
    if (fileCount >= 3 || TRACE_ARCH_RE.test(text)) return 2;
  }

  // Bounded critical reasoning & surgical edits favor Claude Sonnet 5.5 tiers
  if (estimatedTokens <= 30000 && CRITICAL_SECURITY_RACE_RE.test(text)) return 7;
  if (estimatedTokens <= 20000 && (mode === 'review' || SPEC_REVIEW_RE.test(text))) return 12;
  if (estimatedTokens <= 5000 && DESIGN_TRADEOFF_RE.test(text)) return 4;
  if (estimatedTokens <= 30000 && BUG_DEBUG_RE.test(text)) return 3;
  if (mode === 'edit' && estimatedTokens <= 30000) return 5;
  if (EXPLORE_RE.test(text)) return 10;
  return 9;
}

/**
 * Computes which AI provider/tier should handle a task per Claude Extra's 12-factor rubric.
 */
export function adviseProvider(input = {}) {
  const factorNum = selectMatchedFactor(input);
  const factor = FACTOR_BY_NUMBER.get(factorNum);

  return {
    provider: factor.winner,
    modelLabel: factor.modelLabel,
    effort: factor.effort,
    factorNumber: factor.number,
    factorName: factor.name,
    reason: factor.rule,
    advisoryNote: `Reactive Advisor: Recommend ${factor.modelLabel} (Factor #${factor.number}: ${factor.name} — ${factor.rule}).`
  };
}

export default { adviseProvider, ROUTING_RUBRIC_FACTORS };
