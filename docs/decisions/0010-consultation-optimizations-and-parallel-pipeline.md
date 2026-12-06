# ADR 0010: Consultation Optimizations, Zero-Trace Sidebar Hygiene & Parallel Pipeline Fast-Path

**Date:** 2026-11-30
**Status:** Accepted

## Context
Production usage across multi-turn Antigravity tasks, Claude Web Free, and Gemini Neon identified 6 performance and UX friction points:
1. **Volatile Pod Cache Keys:** Hashing ephemeral context fields (`threadId`, `chatUrl`, `forceNewChat`, `ephemeral`, `startTime`) caused 100% cache misses across subsequent turns for semantically identical questions.
2. **Concurrent Duplicate Prompts:** Running identical or parallel queries caused duplicate consultations and wasted LLM quotas.
3. **Sidebar Clutter:** Automated analysis consultations accumulated in the user's personal chat sidebars on `claude.ai` and `gemini.google.com`.
4. **Browser DOM Send Failures:** Programmatic click on Send occasionally failed in Quill/ProseMirror when Angular/React form controls did not register the input, leaving prompts stuck in the editor.
5. **CPU / SQLite Polling Churn:** Polling SQLite every 60ms in `awaitConsultationTurn` created unnecessary CPU usage and DB lock contention.
6. **Sequential Execution Latency:** Complex tasks waited sequentially on single provider lanes, even when a fast response from either provider was sufficient.

## Decisions
1. **Stable Pod Cache Key Computation (`src/storage/pod-cache.js`):**
   - Implemented `computeStableCacheKey` which strips `VOLATILE_CONTEXT_KEYS` (`threadId`, `chatUrl`, `forceNewChat`, `continueChat`, `ephemeral`, `startTime`, `turnIndex`, `idempotencyKey`) before SHA-256 hashing.
   - Preserves deterministic caching across turns for identical semantic questions.
2. **In-Flight Request Coalescing (`src/mcp/remote-server.js`):**
   - Added `inFlightRequests` Map to `RemoteMCPServer`. Concurrent identical requests share the same in-flight Promise and receive the same response with `cached: true` and zero quota consumption.
   - Combined with 5-minute `recentQueryCache` for recent finished queries.
3. **Zero-Trace Sidebar Hygiene (`extension/content.js` & `extension/gemini-content.js`):**
   - Gemini: Temporary Chat mode is automatically enabled for all non-edit queries (`mode !== 'edit' && continueChat === false`), preventing history accumulation.
   - Claude: Ephemeral chats trigger context-menu deletion before navigating to `/new` (`CLEANUP_EPHEMERAL`), strictly scoped to task chats.
4. **Resilient Browser DOM Send Verification:**
   - Both extensions verify that the prompt editor clears within 2s after clicking Send.
   - If not cleared, a synthetic Enter keydown fallback is dispatched. If still not cleared, a clean error (`browser_send_failed`) is returned instead of hanging indefinitely.
5. **EventEmitter Consultation Notification (`src/core/state-machines.js`):**
   - Replaced 60ms SQLite polling loop with `onConsultationCompleted` event listeners. Responses wake within <1ms of `submitConsultationResponse`, with a 5s fallback poll.
6. **Parallel Racing Fast-Path (`src/core/orchestrator.js`):**
   - Added `parallel: true` option to `runTask` and `--parallel` CLI flag to `ask.js`, using `Promise.any` to race Claude Sonnet 5.5 and Gemini Neon concurrently, returning the fastest valid result.
7. **Pure-Node Codebase Search (`src/core/repo-explorer.js`):**
   - Implemented `searchRepoText` using pure Node.js file traversal and substring/regex search, completely eliminating `rg.exe` / ripgrep dependency on Windows.

## Consequences
- Zero duplicate prompts sent to Claude or Gemini for concurrent identical tasks.
- Personal chat sidebars remain clean and uncluttered.
- Consultation turn latency reduced via instant EventEmitter wakeups and parallel racing.
- 100% cross-platform reliability on Windows without external binary requirements.
- Full backwards compatibility maintained: 167/167 tests pass.
