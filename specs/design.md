# Feature Technical Design — BK Reliability v2 Architecture

**Status:** Implemented & Verified

## 1. Architecture & Component Interfaces

1. **Orchestrator & Context Manifest Delta (`src/core/orchestrator.js`, `src/core/context-compiler.js`)**
   - `consultDual`: combines distinct `goal` + `question`, passes workspace/role affinity (`workspaceRoot`, `role`, `forceNewChat: false`), and wires `apply` + `fetchLiveQuotaStates` into `runParallelHypotheses`.
   - `buildFileManifestSnapshot`, `computeFileManifestDiff`, `formatDeltaContextUpdate`: hashes `{ path: sha256 }` on Turn 1, computes changed/deleted deltas on Turn 2+, skips `<repo_tree>` and unchanged files, and triggers `shouldRebase: true` (`context_delta_rebase`) above 40% payload delta.

2. **Role-Aware Thread Continuity (`src/storage/schema.sql`, `src/storage/db.js`, `src/storage/threads.js`)**
   - `chat_threads` tracks `provider`, `model`, `workspace`, `role`, `state`, `manifest_json`, `last_mode`, `last_error_class`, `tokens_est`, and `consecutive_fail` (migrated additively in `initDatabase()`).
   - `decideChatLifecycle()` enforces role independence (`verifier` never reuses `author`'s live thread -> `role_independence`), unhealthy retirement (`unhealthy_thread`), turn cap (`12`), context rot (`>60%` window), delta rebase (`>40%`), model family change, and idle TTL (`14400s` default for bound/workspace threads).

3. **Fail-Closed Error Detection, Three-Layer Breaker & Mutex (`src/core/circuit-breaker.js`, `src/core/state-machines.js`, `src/mcp/remote-server.js`)**
   - `classifyProviderErrorText()` rejects standalone provider error banners (`"I encountered an error doing what you asked."`, `"I seem to be encountering an error."`, `"Sorry, something went wrong."`, `"I'm having a hard time fulfilling your request."`) across extension wait loops, `/api/respond`, `/api/ask`, and `pod_cache` reads/writes without false-positives on multi-paragraph technical text.
   - `FailureCircuitBreaker`: Layer 1 blocks repeated identical/topic failing requests after 2 transient failures (`circuit_open`); Layer 2 retires dead `chat_threads` URLs (`state = 'dead'`) and cleans up broken Turn-1 UI chats (`attemptDeleteCurrentGeminiChat`); Layer 3 opens provider `COOLDOWN` (`120s` doubling to `30m` cap, `HALF_OPEN` probe) after 3 consecutive transient failures within 10 minutes.
   - `RemoteMCPServer.acquireSessionLock(lockKey, 120000)` + `submitConsultationResponse(..., { onBeforeNotify })` guarantees Turn 1's `chat_url` commits to `chat_threads` before Turn 2 acquires the lock.

4. **Claude Native Sidebar Grouping & Browser Send Recovery (`extension/content.js`, `extension/gemini-content.js`, `extension/background.js`)**
   - `ensureChatInAntigravityGroup()` operates exclusively on Claude's native **Sidebar Custom Groups** (`"Antigravity ⌄"` / `"Ungrouped ⌄"`) via row `···` (`findRowForChatLink` -> `findDotsBtnInRow` -> `pointerType: 'mouse'` Radix trigger) -> `"Move to group"` -> `"Antigravity"` (`existing_group_clicked`), with `"New group…"` (`"Group name"` + `"Create group"`) -> `ensureSidebarGroupedByCustom()` (`≡` -> `"Group by Custom"`) -> append current + ungrouped BK-tracked chats (`bkTrackedClaudeChats`) when missing, plus `cleanupLegacyFakeAntigravityDrawer()` removing any stale `#ag-antigravity-group` / CSS hiding / Projects API hijack.
   - Both providers escalate to `ACTIVATE_WORKER_TAB` + `EXECUTE_MAIN_WORLD_ATTACH` (`inline_paste` + `click_send`) when unfocused DOM submission stalls; Claude effort switching falls back `max -> extra -> high` when `"Max"` is absent.

## 2. Error Handling & Edge Cases
- Transient backend errors return HTTP `502` (`provider_transient_error`) or `503` (`circuit_open`) and never enter `pod_cache` or `recentQueryCache`.
- Local UI send glitches (`browser_send_failed`) reset the broken worker tab without tripping the provider-wide circuit breaker.
- Broken Turn-1 chats trigger non-blocking UI deletion without touching active multi-turn threads or personal user tabs.
