# ADR 0012: Quota-Aware Adaptive Effort, Rotation & Provider Arbitrage

**Status:** Accepted
**Date:** 2026-12-01

## Context
Both **Claude Web Free** (5-hour session + 7-day weekly rolling buckets, tracked live by `C:\Projects\claudeswitch` via SSE `cc:message_limit`, `/api/organizations/{orgId}/usage`, `BRAIN_ACCOUNT_SUMMARY`, and 200K chat token counter) and **Gemini Web** (daily/periodic Neon prompt limits + UI banners/locks) deplete unevenly during autonomous sessions. Fixed effort tiers (`Extra` on Claude, `High` Neon on Gemini) waste remaining tokens right before exhaustion and fail mid-consultation when context bloat (>150K tokens) compounds per-turn burn.

## Decision
Introduce a deterministic **Quota-Aware Adaptive Routing Engine** (`src/core/quota-router.js`) backed by persistent SQLite telemetry (`provider_lanes.quota_json`):

1. **Five-Zone Remaining Headroom Classification:**
   - `HEALTHY (>40%)`: Use baseline ideal effort (`Extra`/`High`/`Medium`/`Low`).
   - `CONSERVE (21–40%)`: Step down 1 tier (protecting critical/irreversible tasks via `isCriticalFloor`).
   - `SCARCE (9–20%)`: Clamp Claude to `Low` (`Medium` if `isCriticalFloor`); clamp Neon to `Low`; flag preemptive rotation or cross-provider arbitrage.
   - `CRITICAL (1–8%)`: Force `Low` on all providers; downgrade Gemini `Neon -> Fast (Flash)` when enabled; rotate ClaudeSwitch accounts or fail over `claude <-> gemini`.
   - `EXHAUSTED (0%)`: Hard block exhausted primary lane and rotate/fail over immediately.
2. **Reset-Proximity Dampener & Context Bloat Guard:**
   - Halve 5-hour session pressure when `sessionResetMs` is within 15 minutes and weekly pressure `<80%`.
   - Clamp effort and force fresh chats when `chatTotalTokens >= 150000` in non-healthy zones.
3. **Live Extension Collection & Preemptive Rotation:**
   - `extension/content.js` merges ClaudeSwitch `BRAIN_ACCOUNT_SUMMARY`, live `cc:message_limit` SSE payloads, `/api/organizations/{orgId}/usage` fallback, and active chat token estimates, posting via `REPORT_PROVIDER_QUOTA` (`POST /api/quota`), and invokes `requestClaudeSwitchRotation('preemptive_low_quota')` ahead of hard 429s when healthy alternates exist.
   - `extension/gemini-content.js` scrapes visible remaining prompt banners, percentage warnings, and Neon disabled/locked state, supporting `Fast` (`Flash`) downgrade matching cleanly alongside strict `Neon` matching.

## Consequences
- `GET /api/quota` and `POST /api/quota` expose live quota state across the daemon, popup (`extension/popup.html`), `remote-server.js` (`/api/ask`), and `orchestrator.js` (`runTask`).
- Explicit manual callers can bypass quota step-down with `forceEffort: true`.
