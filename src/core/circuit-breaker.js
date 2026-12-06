import crypto from 'node:crypto';

export const TRANSIENT_PROVIDER_ERROR_PATTERNS = [
  /^i\s+(?:seem\s+to\s+be\s+|appear\s+to\s+be\s+)?(?:encountered|encountering|experiencing)\s+(?:an\s+)?error(?:\b|\s|\.)/i,
  /^sorry,?\s+something went wrong\.?/i,
  /^i(?:'|’)m having (?:a hard time|trouble|difficulty)\s+fulfilling\b/i,
  /^there was an error generating (?:a |this )?response\.?$/i,
  /^couldn(?:'|’)t generate a response\.?$/i,
  /^something went wrong\.?\s*(?:please try again(?: later)?\.?|try again\.?)?$/i,
  /^an error occurred while (?:generating|processing)(?: your request)?\.?$/i,
  /^unable to generate (?:a |this )?response\.?\s*(?:please try again\.?)?$/i,
  /^request failed due to (?:a )?temporary (?:server )?error\.?$/i
];

export const INTERRUPTED_RESPONSE_PATTERNS = [
  /\byou stopped (?:claude|this|the|gemini)(?:'|’)s? response\.?\s*$/i,
  /^response (?:was )?stopped(?: prematurely)?\.?$/i,
  /^(?:sorry[,!.]*|error[,!.]*|oops[,!.]*)$/i
];

export const RATE_LIMIT_PROVIDER_PATTERNS = [
  /reached your (?:message |usage |daily )?limit/i,
  /too many requests/i,
  /out of (?:messages|credits)/i,
  /usage limit reached/i
];

/**
 * Classifies provider response text or DOM error nodes fail-closed.
 * Prevents short UI error banners from being accepted as DONE while preserving
 * legitimate technical analyses that quote those phrases in context.
 */
export function classifyProviderErrorText(text, opts = {}) {
  const raw = String(text || '').trim();
  const { isErrorDomNode = false, expectedSentinel = '' } = opts || {};

  if (!raw) {
    return { isError: true, errorClass: 'transient', retryable: true, reason: 'empty_response' };
  }

  const lower = raw.toLowerCase();
  for (const rl of RATE_LIMIT_PROVIDER_PATTERNS) {
    if (rl.test(lower) && raw.length < 320 && !/<result\b/i.test(raw)) {
      return { isError: true, errorClass: 'rate_limit', retryable: true, reason: 'provider_rate_limit' };
    }
  }

  if (isErrorDomNode) {
    return { isError: true, errorClass: 'transient', retryable: true, reason: 'provider_transient_error' };
  }

  // Strip optional trailing retry/toolbar noise without masking multi-paragraph answers
  const cleanedLines = raw
    .split(/\r?\n/)
    .map(l => l.trim())
    .filter(l => l.length > 0 && !/^(try again|retry|regenerate)$/i.test(l));
  const singleText = cleanedLines.join(' ').trim();

  // Never reject real structured answers or multi-sentence prose that quotes error strings
  const hasStructuredResult = /<result\b[\s\S]*<\/result>/i.test(raw);
  const hasExpectedSentinel = expectedSentinel && raw.endsWith(expectedSentinel);
  if ((hasStructuredResult || hasExpectedSentinel) && singleText.length > 260) {
    return { isError: false, errorClass: null, retryable: false, reason: null };
  }

  if (singleText.length <= 240 && cleanedLines.length <= 3) {
    for (const pat of TRANSIENT_PROVIDER_ERROR_PATTERNS) {
      if (pat.test(singleText)) {
        return {
          isError: true,
          errorClass: 'transient',
          retryable: true,
          reason: 'provider_transient_error'
        };
      }
    }
  }

  if (singleText.length <= 320 && cleanedLines.length <= 4 && !hasStructuredResult) {
    for (const pat of INTERRUPTED_RESPONSE_PATTERNS) {
      if (pat.test(singleText)) {
        return {
          isError: true,
          errorClass: 'transient',
          retryable: true,
          reason: 'response_stopped_prematurely'
        };
      }
    }
  }

  return { isError: false, errorClass: null, retryable: false, reason: null };
}

export function computeRequestSignature({ provider = 'claude', sessionKey = '', prompt = '', mode = 'analysis' } = {}) {
  const normProv = String(provider || 'claude').toLowerCase();
  const normMode = String(mode || 'analysis').toLowerCase();
  const normPrompt = String(prompt || '').trim().replace(/\s+/g, ' ');
  const firstMeaningful = normPrompt.slice(0, 600);
  const requestHash = crypto
    .createHash('sha256')
    .update(`${normProv}::${normMode}::${sessionKey || ''}::${normPrompt}`)
    .digest('hex');
  const topicHash = crypto
    .createHash('sha256')
    .update(`${normProv}::${normMode}::${firstMeaningful}`)
    .digest('hex');
  return { requestHash, topicHash };
}

/**
 * Three-layer Circuit Breaker (Request Guard + Thread Health + Provider Exponential Cooldown)
 * Clock-injectable (`nowFn`) for zero-sleep unit verification.
 */
export class FailureCircuitBreaker {
  constructor(options = {}) {
    this.nowFn = typeof options.nowFn === 'function' ? options.nowFn : () => Date.now();
    this.requestWindowMs = Number(options.requestWindowMs ?? 10 * 60 * 1000);
    this.maxRequestFailures = Number(options.maxRequestFailures ?? 2);
    this.providerFailureThreshold = Number(options.providerFailureThreshold ?? 3);
    this.baseCooldownMs = Number(options.baseCooldownMs ?? 120 * 1000);
    this.maxCooldownMs = Number(options.maxCooldownMs ?? 30 * 60 * 1000);

    // requestHash -> { count, firstAt, lastAt, errorClass }
    this.requestFailures = new Map();
    // provider -> { state: 'CLOSED'|'OPEN'|'HALF_OPEN', failures: number[], openUntil, openTrips, probeInFlight, lastErrorClass }
    this.providers = new Map();
  }

  _getProviderEntry(provider) {
    const p = String(provider || 'claude').toLowerCase() === 'gemini' ? 'gemini' : 'claude';
    if (!this.providers.has(p)) {
      this.providers.set(p, {
        provider: p,
        state: 'CLOSED',
        failures: [],
        openUntil: 0,
        openTrips: 0,
        probeInFlight: false,
        lastErrorClass: null
      });
    }
    return this.providers.get(p);
  }

  _pruneWindow(timestamps, now) {
    const cutoff = now - this.requestWindowMs;
    return timestamps.filter(ts => ts >= cutoff);
  }

  getProviderState(provider) {
    const now = this.nowFn();
    const entry = this._getProviderEntry(provider);
    if (entry.state === 'OPEN' && now >= entry.openUntil) {
      entry.state = 'HALF_OPEN';
      entry.probeInFlight = false;
    }
    return {
      provider: entry.provider,
      state: entry.state,
      openUntil: entry.openUntil,
      openTrips: entry.openTrips,
      recentFailures: this._pruneWindow(entry.failures, now).length,
      lastErrorClass: entry.lastErrorClass
    };
  }

  checkAllowed({ provider = 'claude', requestHash = null, topicHash = null } = {}) {
    const now = this.nowFn();
    const entry = this._getProviderEntry(provider);
    const otherProvider = entry.provider === 'gemini' ? 'claude' : 'gemini';
    const otherState = this.getProviderState(otherProvider);

    // Layer 1: Identical / repeated failing query hash guard
    for (const key of [requestHash, topicHash].filter(Boolean)) {
      const rec = this.requestFailures.get(key);
      if (rec) {
        if (now - rec.firstAt > this.requestWindowMs) {
          this.requestFailures.delete(key);
        } else if (rec.count >= this.maxRequestFailures) {
          return {
            allowed: false,
            errorClass: 'circuit_open',
            reason: `request_repeat_blocked (${rec.count} recent transient failures)`,
            retryAfterMs: Math.max(1000, this.requestWindowMs - (now - rec.firstAt)),
            failoverProvider: otherState.state !== 'OPEN' ? otherProvider : null,
            providerState: entry.state
          };
        }
      }
    }

    // Layer 3: Provider circuit breaker (CLOSED -> OPEN -> HALF_OPEN)
    if (entry.state === 'OPEN') {
      if (now < entry.openUntil) {
        const bothOpen = otherState.state === 'OPEN';
        return {
          allowed: false,
          errorClass: bothOpen ? 'all_providers_down' : 'circuit_open',
          reason: `provider_${entry.provider}_breaker_open`,
          retryAfterMs: Math.max(1000, entry.openUntil - now),
          failoverProvider: !bothOpen ? otherProvider : null,
          providerState: 'OPEN'
        };
      }
      entry.state = 'HALF_OPEN';
      entry.probeInFlight = false;
    }

    if (entry.state === 'HALF_OPEN') {
      if (entry.probeInFlight) {
        return {
          allowed: false,
          errorClass: 'circuit_open',
          reason: `provider_${entry.provider}_half_open_probe_busy`,
          retryAfterMs: 5000,
          failoverProvider: otherState.state !== 'OPEN' ? otherProvider : null,
          providerState: 'HALF_OPEN'
        };
      }
      entry.probeInFlight = true;
    }

    return { allowed: true, providerState: entry.state, errorClass: null, reason: null };
  }

  recordFailure({ provider = 'claude', requestHash = null, topicHash = null, errorClass = 'transient' } = {}) {
    const now = this.nowFn();
    const entry = this._getProviderEntry(provider);

    for (const key of [requestHash, topicHash].filter(Boolean)) {
      const prev = this.requestFailures.get(key);
      if (!prev || (now - prev.firstAt > this.requestWindowMs)) {
        this.requestFailures.set(key, { count: 1, firstAt: now, lastAt: now, errorClass });
      } else {
        prev.count += 1;
        prev.lastAt = now;
        prev.errorClass = errorClass;
      }
    }

    entry.failures = this._pruneWindow(entry.failures, now);
    entry.failures.push(now);
    entry.lastErrorClass = errorClass;

    if (entry.state === 'HALF_OPEN') {
      entry.probeInFlight = false;
      entry.openTrips += 1;
      const cooldown = Math.min(this.maxCooldownMs, this.baseCooldownMs * Math.pow(2, Math.max(0, entry.openTrips - 1)));
      entry.state = 'OPEN';
      entry.openUntil = now + cooldown;
    } else if (entry.failures.length >= this.providerFailureThreshold) {
      entry.openTrips += 1;
      const cooldown = Math.min(this.maxCooldownMs, this.baseCooldownMs * Math.pow(2, Math.max(0, entry.openTrips - 1)));
      entry.state = 'OPEN';
      entry.openUntil = now + cooldown;
    }

    return this.getProviderState(entry.provider);
  }

  recordSuccess({ provider = 'claude', requestHash = null, topicHash = null } = {}) {
    const entry = this._getProviderEntry(provider);
    entry.state = 'CLOSED';
    entry.failures = [];
    entry.openUntil = 0;
    entry.openTrips = 0;
    entry.probeInFlight = false;
    entry.lastErrorClass = null;

    if (requestHash) this.requestFailures.delete(requestHash);
    if (topicHash) this.requestFailures.delete(topicHash);

    return this.getProviderState(entry.provider);
  }
}

export default {
  TRANSIENT_PROVIDER_ERROR_PATTERNS,
  RATE_LIMIT_PROVIDER_PATTERNS,
  classifyProviderErrorText,
  computeRequestSignature,
  FailureCircuitBreaker
};
