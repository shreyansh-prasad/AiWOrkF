# ADR 0014: Scoped Mini-Chats, Retry Deduplication & Neon Effort Toggling

**Status:** Accepted  
**Date:** 2026-12-10  
**Consulted:** Claude Sonnet 5.5 (`High`) + Gemini Neon (`Temporary Chat`)

## Context

Three compounding issues caused excessive chat creation and unreliable Neon execution:

1. **Uncontrolled Chat Sprawl:** `src/core/orchestrator.js` forced `forceNewChat: (!sessionKey && !taskId)` unconditionally when callers omitted `--session=`. Furthermore, `src/storage/threads.js` reused the same physical primary key `id` in `chat_threads` after `retireThread()`, overwrote `tokens_est` with single-turn sizes instead of accumulating cumulative context, and lacked per-module scoping or a burst sprawl circuit breaker. Combined with up to 2 full-page `/app` retries in `extension/background.js`, simple consultations spawned 6–8 redundant chats in sidebar History.
2. **Neon Effort Under/Over-Routing & Broken UI Toggle:** `orchestrator.js` and `remote-server.js` passed `hasOracle: (mode === 'edit')` into `routeNeonEffort()`, adding `+1` score on every `analysis` task and bumping simple single-file `Low` prompts to `Medium`. In `extension/gemini-content.js`, `selectNeonThinkingLevel()` dispatched `pointerClick(activePicker)` followed immediately by `activePicker.click()`, toggling Angular Material's overlay open and closed in 1ms so `items` was always empty.
3. **Hidden-Tab Text Extraction Drop:** Background/occluded Chrome tabs returned `""` from `.innerText` while Neon streamed thousands of characters into `.textContent` inside `.markdown` containers.

## Decision

1. **Three-Way Chat Lifecycle Balance:**
   - **Single Persistent Chat (`SAME`):** Default within a workspace + module scope (`deriveScopeKey(files, workspaceRoot)` -> e.g., `src/core`, `extension`, `_root`), and for `0`-file workspace follow-ups via MRU fallback (`getActiveWorkspaceThread(..., null)`), up to `maxTurns = 16` and `<= 60%` window tokens (cumulative `tokens_est`).
   - **Scoped Mini-Chats (`4`-Scope LRU + Generation Rotation + Sprawl Breaker):** Distinct module directories receive isolated persistent mini-chats (`:s:<scopeKey>`) capped at **4 ACTIVE scopes** (`retired_reason = 'scope_lru'`). Rotations increment logical generations (`:g0`, `:g1`, ...) via partial unique index `ux_chat_threads_active_key`, optionally prepending a compact `# Prior Generation Context` anchor (excluding refusal/error turns). If `>= 3` new threads are created in 30 minutes for `(provider, workspace, role='author')`, `sprawl_breaker` coalesces onto the MRU healthy thread.
   - **Ephemeral Chats (`Incognito / Temporary`):** Stateless one-offs, smoke checks, parallel fan-outs, ad-hoc blind reviews, and fail-closed `sensitive` prompts bypass `chat_threads` entirely (`threadId: null`).
2. **In-Place Retries & Probe Discipline:**
   - Smoke probes (`smoke_check`) and parallel fan-out branches set `retries: 0`.
   - Transient failures cap retries at `1` and retry **in-place** (`continueChat: true, retryInPlace: true`) whenever a non-ephemeral `chatUrl` exists and wasn't deleted by `attemptDeleteCurrentGeminiChat()`.
3. **Neon Effort Routing, Single-Click Picker & Hidden-Tab Extraction:**
   - `routeNeonEffort()` callers default `hasOracle: true` so simple single-file `analysis` tasks route to `Low`.
   - `selectNeonThinkingLevel()` uses a single `pointerClick`, waits for overlay visibility, falls back sequentially (`.click()`, then CDP click) only when needed, handles `"Thinking level"` submenus (`Low`/`Medium`/`High`), and surfaces `observedEffort` + `effortAppliedInUi`.
   - `extractGeminiAnswerText()` falls back to sanitized `.textContent` (`extractNodeTextFallback`) when `.innerText` is empty on occluded tabs, and `ACTIVATE_WORKER_TAB` / `sendRuntimeMessageSafe` guards `document.visibilityState === 'hidden'` with explicit timeouts.

## Revisit Criteria

Revisit if Gemini or Claude expose API-native thread scoping or change Angular Material overlay semantics in `bard-mode-switcher`.
