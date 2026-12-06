import test from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { initDatabase, closeDatabase } from '../src/storage/db.js';
import { setProviderQuota, getProviderLaneStates } from '../src/core/state-machines.js';
import {
  normalizeClaudeQuota,
  normalizeGeminiQuota,
  classifyQuotaZone,
  selectQuotaAwarePlan
} from '../src/core/quota-router.js';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bk-quota-test-'));
const TEST_DB = path.join(tmpDir, 'quota.db');

test('Slice 1: Quota-Aware Adaptive Effort & Provider Arbitrage Algorithm', async (t) => {
  initDatabase(TEST_DB);

  t.after(() => {
    closeDatabase();
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
  });

  await t.test('1. normalizeClaudeQuota calculates remaining headroom, expired resets & reset-proximity dampener', () => {
    const now = 1796000000000;
    // Healthy 30% used -> 70% remaining
    const q1 = normalizeClaudeQuota({
      sessionPct: 30,
      weeklyPct: 20,
      sessionResetMs: now + 3 * 3600_000,
      weeklyResetMs: now + 4 * 86400_000
    }, now);
    assert.strictEqual(q1.remainingPct, 70);
    assert.strictEqual(q1.zone, 'HEALTHY');

    // Weekly bottleneck overrides low 5h usage (85% weekly used -> 15% left -> SCARCE)
    const q2 = normalizeClaudeQuota({
      sessionPct: 10,
      weeklyPct: 85,
      sessionResetMs: now + 3600_000,
      weeklyResetMs: now + 2 * 86400_000
    }, now);
    assert.strictEqual(q2.remainingPct, 15);
    assert.strictEqual(q2.zone, 'SCARCE');

    // Already expired 5h window treated as 0% session used
    const qExpired = normalizeClaudeQuota({
      sessionPct: 98,
      weeklyPct: 15,
      sessionResetMs: now - 1000
    }, now);
    assert.strictEqual(qExpired.remainingPct, 85);
    assert.strictEqual(qExpired.zone, 'HEALTHY');

    // Reset-proximity dampener: 90% session used with reset in 8 mins & healthy weekly (30%) avoids panic throttle
    const qSoonReset = normalizeClaudeQuota({
      sessionPct: 90,
      weeklyPct: 30,
      sessionResetMs: now + 8 * 60_000
    }, now);
    assert.ok(qSoonReset.remainingPct >= 50, 'Expiring 5h quota about to reset should not trigger critical starvation');
  });

  await t.test('2. normalizeGeminiQuota parses remaining prompts, percentages & Neon lock signals', () => {
    const gHealthy = normalizeGeminiQuota({ remainingPct: 65, neonAvailable: true });
    assert.strictEqual(gHealthy.remainingPct, 65);
    assert.strictEqual(gHealthy.zone, 'HEALTHY');

    const gScarce = normalizeGeminiQuota({ remainingPrompts: 3, neonAvailable: true });
    assert.strictEqual(gScarce.zone, 'SCARCE');

    const gLocked = normalizeGeminiQuota({ neonAvailable: false, rateLimited: false });
    assert.strictEqual(gLocked.remainingPct, 0);
    assert.strictEqual(gLocked.zone, 'EXHAUSTED');
  });

  await t.test('3. selectQuotaAwarePlan steps down Claude & Neon effort cleanly across all 5 quota zones', () => {
    // HEALTHY (>40% left) -> preserves Extra
    const healthy = selectQuotaAwarePlan({
      provider: 'claude',
      idealEffort: 'extra',
      isCriticalFloor: true,
      claudeQuota: { remainingPct: 75 }
    });
    assert.strictEqual(healthy.provider, 'claude');
    assert.strictEqual(healthy.effort, 'extra');
    assert.strictEqual(healthy.adjusted, false);

    // CONSERVE (21-40% left) -> steps Extra -> High (preserving critical floor >= High)
    const conserve = selectQuotaAwarePlan({
      provider: 'claude',
      idealEffort: 'extra',
      isCriticalFloor: true,
      claudeQuota: { remainingPct: 30 }
    });
    assert.strictEqual(conserve.effort, 'high');
    assert.strictEqual(conserve.adjusted, true);

    // CONSERVE on non-critical High -> Medium
    const conserveNonCrit = selectQuotaAwarePlan({
      provider: 'claude',
      idealEffort: 'high',
      isCriticalFloor: false,
      claudeQuota: { remainingPct: 30 }
    });
    assert.strictEqual(conserveNonCrit.effort, 'medium');

    // SCARCE (9-20% left) with NO healthy alternate -> clamps non-critical to low, critical to medium
    const scarceCrit = selectQuotaAwarePlan({
      provider: 'claude',
      idealEffort: 'extra',
      isCriticalFloor: true,
      claudeQuota: { remainingPct: 12 },
      geminiQuota: { remainingPct: 10 }
    });
    assert.strictEqual(scarceCrit.effort, 'medium');

    // CRITICAL (1-8% left) -> forces minimum 'low'
    const critical = selectQuotaAwarePlan({
      provider: 'claude',
      idealEffort: 'extra',
      isCriticalFloor: true,
      claudeQuota: { remainingPct: 5 },
      geminiQuota: { remainingPct: 4 }
    });
    assert.strictEqual(critical.effort, 'low');
    assert.strictEqual(critical.zone, 'CRITICAL');
  });

  await t.test('4. SCARCE/CRITICAL triggers ClaudeSwitch account rotation OR cross-provider failover cleanly', () => {
    // Claude SCARCE (10% left), but ClaudeSwitch has an alternate account with 85% remaining!
    const withAltAccount = selectQuotaAwarePlan({
      provider: 'claude',
      idealEffort: 'high',
      claudeQuota: {
        remainingPct: 10,
        accounts: [
          { label: 'Main', sessionPct: 90, weeklyPct: 10, isCurrent: true },
          { label: 'Backup', sessionPct: 15, weeklyPct: 10, isCurrent: false }
        ]
      },
      geminiQuota: { remainingPct: 80 }
    });
    assert.strictEqual(withAltAccount.recommendAccountRotation, true);
    assert.strictEqual(withAltAccount.preferredAlternateLabel, 'Backup');

    // ALL Claude accounts SCARCE (8% left) & Gemini HEALTHY (85% left) -> arbitrage failover to Gemini Neon!
    const failoverToGemini = selectQuotaAwarePlan({
      provider: 'claude',
      idealEffort: 'high',
      estimatedTokens: 6000,
      claudeQuota: {
        remainingPct: 8,
        accounts: [{ label: 'Main', sessionPct: 92, isCurrent: true }]
      },
      geminiQuota: { remainingPct: 85, neonAvailable: true }
    });
    assert.strictEqual(failoverToGemini.provider, 'gemini');
    assert.strictEqual(failoverToGemini.failoverTriggered, true);
    assert.strictEqual(failoverToGemini.modelPreference, 'Neon');

    // Gemini CRITICAL (4% left) + Neon locked -> switches to Claude (if small prompt & Claude >= 35%) OR downgrades to Fast
    const failoverToClaude = selectQuotaAwarePlan({
      provider: 'gemini',
      idealEffort: 'high',
      estimatedTokens: 5000,
      geminiQuota: { remainingPct: 4, neonAvailable: true },
      claudeQuota: { remainingPct: 75 }
    });
    assert.strictEqual(failoverToClaude.provider, 'claude');
    assert.strictEqual(failoverToClaude.failoverTriggered, true);

    const largePromptFallbackFast = selectQuotaAwarePlan({
      provider: 'gemini',
      idealEffort: 'high',
      estimatedTokens: 180000, // Too large for Claude free tier
      geminiQuota: { remainingPct: 3, neonAvailable: false },
      claudeQuota: { remainingPct: 80 }
    });
    assert.strictEqual(largePromptFallbackFast.provider, 'gemini');
    assert.strictEqual(largePromptFallbackFast.modelPreference, 'Fast');
    assert.strictEqual(largePromptFallbackFast.effort, 'low');
  });

  await t.test('5. 200K chat context bloat & SQLite setProviderQuota persistence work accurately', () => {
    // High context tokens (>=150K) in CONSERVE zone triggers recommendNewChat + tighter cap
    const bloatedChat = selectQuotaAwarePlan({
      provider: 'claude',
      idealEffort: 'high',
      claudeQuota: { remainingPct: 35, chatTotalTokens: 165000 }
    });
    assert.strictEqual(bloatedChat.recommendNewChat, true);
    assert.strictEqual(bloatedChat.effort, 'low');

    // SQLite provider_lanes persistence round-trip
    setProviderQuota('claude', {
      sessionPct: 78,
      weeklyPct: 40,
      remainingPct: 22,
      chatTotalTokens: 42000,
      accounts: [{ label: 'Work', sessionPct: 78, weeklyPct: 40, isCurrent: true }]
    });
    const states = getProviderLaneStates();
    assert.ok(states.claude.quota);
    assert.strictEqual(states.claude.quota.remainingPct, 22);
    assert.strictEqual(states.claude.quota.sessionPct, 78);
    assert.strictEqual(classifyQuotaZone(states.claude.quota.remainingPct), 'CONSERVE');
  });
});
