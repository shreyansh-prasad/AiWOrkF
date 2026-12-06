import test from 'node:test';
import assert from 'node:assert';
import { routeEffort, routeNeonEffort, selectEscalationStep } from '../src/core/effort-router.js';

test('Cognitive Effort Routers (Claude Sonnet 5.5 & Gemini Neon)', async (t) => {
  await t.test('Claude routeEffort still behaves consistently', () => {
    assert.strictEqual(routeEffort({ text: 'Quick check', filesTouched: 1, hasOracle: true }), 'Low');
    assert.strictEqual(routeEffort({ text: 'Fix race condition lock leak', filesTouched: 2 }), 'Extra');
  });

  await t.test('Gemini routeNeonEffort selects Low for small deterministic prompts', () => {
    assert.strictEqual(
      routeNeonEffort({ text: 'Reply with hi', filesTouched: 0, estimatedTokens: 20, hasOracle: true }),
      'Low'
    );
    assert.strictEqual(
      routeNeonEffort({ text: 'Explain helper in file.js', filesTouched: 1, estimatedTokens: 4000, hasOracle: true }),
      'Low'
    );
  });

  await t.test('Gemini routeNeonEffort selects Medium for bounded edits & multi-file tracing (2-9 files or 30K-150K tokens)', () => {
    assert.strictEqual(
      routeNeonEffort({ text: 'Update greet() in target.js', filesTouched: 1, estimatedTokens: 1500, mode: 'edit' }),
      'Medium'
    );
    assert.strictEqual(
      routeNeonEffort({ text: 'Trace imports across 4 modules', filesTouched: 4, estimatedTokens: 25000, mode: 'analysis' }),
      'Medium'
    );
    assert.strictEqual(
      routeNeonEffort({ text: 'Summarize docs', filesTouched: 1, estimatedTokens: 45000, mode: 'analysis' }),
      'Medium'
    );
  });

  await t.test('Gemini routeNeonEffort selects High for >=150K tokens, 10+ files, critical races/security, ambiguity, or failures', () => {
    assert.strictEqual(
      routeNeonEffort({ text: 'Analyze entire repo', filesTouched: 5, estimatedTokens: 200000 }),
      'High'
    );
    assert.strictEqual(
      routeNeonEffort({ text: 'Rename symbol across codebase', filesTouched: 12, estimatedTokens: 40000, mode: 'edit' }),
      'High'
    );
    assert.strictEqual(
      routeNeonEffort({ text: 'Fix race condition in SQLite transaction lease', filesTouched: 2, estimatedTokens: 5000 }),
      'High'
    );
    assert.strictEqual(
      routeNeonEffort({ text: 'Unclear requirement refactor', filesTouched: 2, ambiguous: true, mode: 'edit' }),
      'High'
    );
    assert.strictEqual(
      routeNeonEffort({ text: 'Retry failed edit', filesTouched: 1, mode: 'edit', priorFailures: 1 }),
      'High'
    );
  });

  await t.test('selectEscalationStep steps Kiro -> Antigravity -> Claude -> Gemini on stagnation or tight quota', () => {
    // 1. Different errors without quota exhaustion -> do not escalate
    const noStag = selectEscalationStep({
      currentTier: 'kiro-4.5',
      failureHash: 'h2',
      prevFailureHash: 'h1',
      consecutiveFailures: 1
    });
    assert.strictEqual(noStag.escalate, false);
    assert.strictEqual(noStag.nextTier, 'kiro-4.5');

    // 2. Identical failure hash -> step up one rung
    const step1 = selectEscalationStep({
      currentTier: 'kiro-4.5',
      failureHash: 'h_same',
      prevFailureHash: 'h_same'
    });
    assert.strictEqual(step1.escalate, true);
    assert.strictEqual(step1.nextTier, 'antigravity');

    const step2 = selectEscalationStep({
      currentTier: 'antigravity',
      consecutiveFailures: 2
    });
    assert.strictEqual(step2.escalate, true);
    assert.strictEqual(step2.nextTier, 'claude');

    // 3. Skip EXHAUSTED Claude lane and jump directly to healthy Gemini Neon
    const skipExhausted = selectEscalationStep({
      currentTier: 'antigravity',
      consecutiveFailures: 2,
      quotaLanes: {
        claude: { quota: { zone: 'EXHAUSTED' } },
        gemini: { quota: { zone: 'HEALTHY', neonAvailable: true } }
      }
    });
    assert.strictEqual(skipExhausted.escalate, true);
    assert.strictEqual(skipExhausted.nextTier, 'gemini');

    // 4. Kiro daily credit cap exceeded triggers immediate step up even before stagnation
    const kiroBudgetStep = selectEscalationStep({
      currentTier: 'kiro-4.5',
      kiroBudget: { todayCredits: 5.1 },
      maxDailyKiroCredits: 5.0
    });
    assert.strictEqual(kiroBudgetStep.escalate, true);
    assert.strictEqual(kiroBudgetStep.nextTier, 'antigravity');
  });
});
