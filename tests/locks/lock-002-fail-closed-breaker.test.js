import test from 'node:test';
import assert from 'node:assert/strict';
import { classifyProviderErrorText, FailureCircuitBreaker } from '../../src/core/circuit-breaker.js';

test('LOCK-002: Fail-closed provider error classification and FailureCircuitBreaker cooldown invariants', () => {
  const err1 = classifyProviderErrorText('I encountered an error doing what you asked.');
  assert.strictEqual(err1.isError, true);
  assert.strictEqual(err1.errorClass, 'transient');

  const err2 = classifyProviderErrorText("I'm having a hard time fulfilling your request.");
  assert.strictEqual(err2.isError, true);

  const prose = classifyProviderErrorText([
    'Architectural Analysis:',
    '1. When Gemini UI renders "I encountered an error doing what you asked.", the classifier rejects it fail-closed.',
    '2. Normal technical explanations over multiple paragraphs must not trigger false positives.'
  ].join('\n\n'));
  assert.strictEqual(prose.isError, false, 'LOCK-002: Legitimate multi-paragraph technical prose must not be blocked');

  let now = 1000;
  const breaker = new FailureCircuitBreaker({ nowFn: () => now, maxRequestFailures: 2, providerFailureThreshold: 3 });
  breaker.recordFailure({ provider: 'gemini', requestHash: 'sig-lock-002', errorClass: 'transient' });
  breaker.recordFailure({ provider: 'gemini', requestHash: 'sig-lock-002', errorClass: 'transient' });
  const gate = breaker.checkAllowed({ provider: 'gemini', requestHash: 'sig-lock-002' });
  assert.strictEqual(gate.allowed, false, 'LOCK-002: Duplicate transient failures must open circuit');
  assert.strictEqual(gate.errorClass, 'circuit_open');
});
