import test from 'node:test';
import assert from 'node:assert';
import { adviseProvider, ROUTING_RUBRIC_FACTORS } from '../src/core/advisor.js';

test('Reactive Advisor & 12-Factor Claude Sonnet Extra Rubric', async (t) => {
  await t.test('Exposes all 12 calibrated factors', () => {
    assert.strictEqual(ROUTING_RUBRIC_FACTORS.length, 12);
  });

  await t.test('Factor 1 & 6: Huge context (>150K tokens) or 10+ file refactor picks Gemini Neon', () => {
    const huge = adviseProvider({ text: 'Analyze entire auth flow', estimatedTokens: 200000, fileCount: 30 });
    assert.strictEqual(huge.provider, 'gemini');
    assert.strictEqual(huge.modelLabel, 'Gemini Neon');

    const refactor = adviseProvider({ text: 'Rename symbol across codebase', fileCount: 12, mode: 'edit' });
    assert.strictEqual(refactor.provider, 'gemini');
    assert.strictEqual(refactor.factorNumber, 6);
  });

  await t.test('Factor 2 & 11: Multi-module tracing or 3+ module tests/docs picks Gemini Neon', () => {
    const trace = adviseProvider({ text: 'Who calls claimConsultation across modules?', fileCount: 4 });
    assert.strictEqual(trace.provider, 'gemini');

    const docs = adviseProvider({ text: 'Generate docs and tests across modules', fileCount: 4, mode: 'docs' });
    assert.strictEqual(docs.provider, 'gemini');
    assert.strictEqual(docs.factorNumber, 11);
  });

  await t.test('Factor 7 & 4: Concurrency/security <=30K and first-principles design pick Claude Sonnet 5.5 Extra', () => {
    const race = adviseProvider({ text: 'Fix race condition in lease transaction lock', estimatedTokens: 4000, fileCount: 2 });
    assert.strictEqual(race.provider, 'claude');
    assert.strictEqual(race.effort, 'extra');
    assert.strictEqual(race.modelLabel, 'Claude Sonnet 5.5 Extra');

    const arch = adviseProvider({ text: 'Design trade-off between lock vs queue consistency', estimatedTokens: 1200, fileCount: 1 });
    assert.strictEqual(arch.provider, 'claude');
    assert.strictEqual(arch.effort, 'extra');
  });

  await t.test('Factor 3 & 12: Isolated bug trace or spec review pick Claude Sonnet 5.5 High', () => {
    const bug = adviseProvider({ text: 'Debug crash stack trace in parser', estimatedTokens: 6000, fileCount: 2 });
    assert.strictEqual(bug.provider, 'claude');
    assert.strictEqual(bug.effort, 'high');
    assert.strictEqual(bug.modelLabel, 'Claude Sonnet 5.5 High');

    const spec = adviseProvider({ text: 'Review spec for blind spots and edge cases', estimatedTokens: 3000, mode: 'review' });
    assert.strictEqual(spec.provider, 'claude');
    assert.strictEqual(spec.effort, 'high');
  });

  await t.test('Factor 5 & 8 & 9: Small verbatim edits pick Medium; quick small tasks pick Low', () => {
    const smallEdit = adviseProvider({ text: 'Edit function signature cleanly', estimatedTokens: 2500, fileCount: 1, mode: 'edit' });
    assert.strictEqual(smallEdit.provider, 'claude');
    assert.strictEqual(smallEdit.effort, 'medium');
    assert.strictEqual(smallEdit.modelLabel, 'Claude Sonnet 5.5 Medium');

    const quick = adviseProvider({ text: 'Reply with hi', estimatedTokens: 20, fileCount: 0 });
    assert.strictEqual(quick.provider, 'claude');
    assert.strictEqual(quick.effort, 'low');
    assert.strictEqual(quick.modelLabel, 'Claude Sonnet 5.5 Low');
  });
});
