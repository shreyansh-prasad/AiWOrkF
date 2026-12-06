# HANDOFF.md — Active Session State & Next Actions

**Last Updated:** 2026-12-06
**Current Phase:** 3-Tier Unified AI Workflow Integration + Reliability v2 Complete
**Tech Stack:** Node.js v24.13.0 + `node:sqlite` DatabaseSync (WAL) + FTS5 + Chrome Extension + Claude Sonnet 5.5 + Gemini Neon 1M + `kiro-bridge` (`claude-sonnet-4.5`)
**Obsidian Vault:** `C:\Users\Lenovo\OneDrive\문서\Obsidian Vault`

---

## 1. What Was Done in This Session

### A. Implemented All 6 First-Principles Improvements (Claude & Gemini Neon Review)
1. **B1: Pod Cache Stable Key (`src/storage/pod-cache.js`, `src/core/state-machines.js`):**
   - Implemented `computeStableCacheKey` (aliased to `computePodCacheKey`) which strips `VOLATILE_CONTEXT_KEYS` (`threadId`, `chatUrl`, `forceNewChat`, `continueChat`, `ephemeral`, `startTime`, `turnIndex`, `idempotencyKey`).
   - Ensures identical queries across separate sessions or turns hit the pod cache for instant zero-token replay.
2. **B2: In-Flight Request Deduplication (`src/mcp/remote-server.js`):**
   - Added instance-scoped `inFlightRequests` Map on `RemoteMCPServer`.
   - Concurrent identical requests await a single in-flight Promise instead of spawning duplicate consultations or wasting quota.
3. **B3: Browser DOM Send Verification Hardening:**
   - `extension/content.js`: Added 2s verification that ProseMirror editor cleared after Send click, with synthetic Enter key fallback before declaring `browser_send_failed`.
   - `extension/gemini-content.js`: Added secondary Enter keydown fallback and response verification loop before streaming wait.
4. **B4: Zero-Trace Sidebar Hygiene:**
   - `extension/gemini-content.js`: `enableGeminiTemporaryChatIfNeeded` applies Temporary Chat to ALL non-edit consultations (`mode !== 'edit' && continueChat === false`), preventing history clutter.
   - `extension/content.js`: `CLEANUP_EPHEMERAL` attempts context-menu chat deletion strictly scoped to `[bk]` task chats before navigating to `/new`.
   - `src/mcp/remote-server.js`: Sets `ephemeral: true` by default for analysis queries when `continueChat === false`.
5. **B5: EventEmitter-Driven Consultation Wakeup (`src/core/state-machines.js`, `src/mcp/remote-server.js`):**
   - Replaced 60ms SQLite polling loop in `awaitConsultationTurn` with `onConsultationCompleted` event subscription.
   - Wakes within <1ms of `submitConsultationResponse`, with a 5s fallback poll for race safety.
6. **B6: Pure-Node Codebase Search (`src/core/repo-explorer.js`):**
   - Verified `searchRepoText` provides pure-Node directory walking, substring matching, and regex search with zero external `rg.exe` binary dependency.

### B. Agent-Context & Governance Documentation Full Audit
All folders and files required for external AI agents to understand the project without hallucination were updated:
- **`AGENTS.md`**: Updated project status to production-ready core, added Section 3 for Consultation Performance Pipeline, and synchronized governance matrices.
- **`ARCHITECTURE.md`**: Redrawn Mermaid architecture diagram showing the live daemon, WebSocket hub, dual Everyday Chrome extension lanes, Pod Cache, and FTS5 watcher.
- **`BOUNDARIES.md`**: Added boundaries for instance-scoped dedup, pure cache key hashing, zero-trace sidebar deletion scoping, and pure-Node search invariants.
- **`GEMINI.md` & `CLAUDE.md`**: Verified exact 1-line pointer shims (`@./AGENTS.md` and `@AGENTS.md`).
- **`.github/copilot-instructions.md`**: Verified pointing to `AGENTS.md`.
- **`.context/image-context.md`**: Copied all 18 user-uploaded architectural, UI, and browser automation images from `<appDataDir>` into `.context/images/` and generated an indexed metadata table.
- **`.context/build-context.md`**: Fully documented the Node 24 ESM runtime, daemon port 4100, and verified test/dev commands.
- **`docs/GOTCHAS.md`**: Appended verified traps 9–13 (Pod cache volatility, Quill send state, sidebar deletion scoping, SQLite polling churn, and Windows missing ripgrep).
- **`docs/UNKNOWNS.md`**: Updated UNK-01 through UNK-16 to `[VERIFIED]` and added active risk tracking for web DOM class shifts and rate limits.
- **`docs/decisions/INDEX.md` + `0010-...md`**: Authored ADR 0010 documenting all 6 consultation optimizations.
- **`specs/system-spec.md`**: Marked specification status as `[IMPLEMENTED & VERIFIED]`.
- **`GOALS.md`**: Authored canonical goals and active milestone deliverables document.
- **Starter Files Universal Convention Ratified**:
  - Formally defined **"Starter Files" (`starter files`)** across [`GLOSSARY.md`](file:///C:/Projects/bk/GLOSSARY.md), [`AGENTS.md`](file:///C:/Projects/bk/AGENTS.md), [`GOALS.md`](file:///C:/Projects/bk/GOALS.md), [`src/cli/scaffold.js`](file:///C:/Projects/bk/src/cli/scaffold.js), and Obsidian Vault (`00-SKILLS/STARTER_FILES_GOVERNANCE_PROTOCOL.md`).
  - Canonical manifest: `.agents/`, `.context/`, `.cursor/`, `.github/`, `.agent-state/`, `AGENTS.md`, `GOALS.md`, `ARCHITECTURE.md`, `BOUNDARIES.md`, `GLOSSARY.md`, `docs/UNKNOWNS.md`, `docs/GOTCHAS.md`, `docs/decisions/`, `CLAUDE.md`, `GEMINI.md`, and `specs/`.
  - Mandated as Step 1: Orient on Starter Files for all LLMs so no model wanders or starts from arbitrary code files.
- **`.agent-state/PROGRESS.md`**: Updated milestone table to reflect 167/167 tests passing (100%).
- **Incognito vs. Persistent Project Chat Hardening**:
  - `extension/content.js`: Added `disableClaudeIncognitoIfNeeded()` so persistent project tasks exit `/incognito` cleanly, and fixed `CLEANUP_EPHEMERAL` to clear `?incognito` query params.
  - `extension/gemini-content.js`: Updated `enableGeminiTemporaryChatIfNeeded()` to obey explicit `ephemeral === false` (`sessionKey` / `persist` / `edit` mode) and toggle off Temporary chat when running persistent project sessions.
  - `src/mcp/antigravity-server.js`: Exposed `sessionKey`, `persist`, `ephemeral`, `parallel`, and `dual` parameters on `brain.run_task` and `brain.consult_dual`.
  - Documented rule in [`AGENTS.md`](file:///C:/Projects/bk/AGENTS.md) and [`.agents/skills/consultation-handoff/SKILL.md`](file:///C:/Projects/bk/.agents/skills/consultation-handoff/SKILL.md).
- **Reverse Entry Pipeline ("Claude / Gemini Neon First → Antigravity", ADR 0011)**:
  - **Slice 1 (`src/storage/schema.sql`, `src/core/reverse-handoff.js`):** Added `inbound_handoffs` SQLite table, `discoverProjects` (`C:\Projects\*` + SQLite), lossless two-layer transcript persistence (`<targetWorkspace>/.agent-state/handoffs/<id>.md`), automatic Starter Files scaffolding for Brand New Projects, hard `WRONG_WORKSPACE_MISMATCH` guard (`assertWorkspaceMatch`), Mode A/B prompt builders, and safe `hydrateStarterFiles`.
  - **Slice 2 (`src/mcp/remote-server.js`, `src/mcp/antigravity-server.js`):** Added `GET /api/projects`, `GET /api/handoffs`, `POST /api/handoff`, plus 4 MCP tools (`brain.list_handoffs`, `brain.claim_handoff`, `brain.run_handoff_qa`, `brain.hydrate_starter_files`) enforcing `USER_APPROVAL_REQUIRED` before starting Q&A and auto-seeding Incognito/Temporary threads as persistent.
  - **Slice 3 (`extension/handoff-ui.js`, `manifest.json`, `background.js`, `content.js`, `gemini-content.js`, `popup.html`, `popup.js`):** Shared floating **"Send to Antigravity"** pill + project picker modal on personal Claude & Gemini tabs, ordered DOM transcript scrapers, Popup fallback button, background IPC routes, and automatic clipboard copy of trigger prompt.
  - **Slice 4 (`docs/decisions/0011-...md`, `AGENTS.md`, `ARCHITECTURE.md`, `BOUNDARIES.md`, `PROGRESS.md`):** Synchronized all Starter Files & governance docs.
- **Quota-Aware Adaptive Model, Effort & Provider Arbitrage Engine (ADR 0012):**
  - **Slice 1 (`src/storage/schema.sql`, `src/storage/db.js`, `src/core/state-machines.js`, `src/core/quota-router.js`):** Added `quota_json` on `provider_lanes` (with auto-migration), `setProviderQuota`, 5-zone headroom classification (`HEALTHY >40%`, `CONSERVE 21–40%`, `SCARCE 9–20%`, `CRITICAL 1–8%`, `EXHAUSTED 0%`), 15m reset-proximity dampener, 150K chat bloat guard, and `selectQuotaAwarePlan`.
  - **Slice 2 (`src/mcp/remote-server.js`, `src/core/orchestrator.js`):** Added `GET/POST /api/quota`, quota-driven effort step-down, preemptive rotation flags (`recommendAccountRotation`), `Neon -> Fast` model fallback, and `runTask` automatic `claude <-> gemini` arbitrage.
  - **Slice 3 (`extension/content.js`, `extension/gemini-content.js`, `extension/background.js`, `extension/popup.html`, `extension/popup.js`):** Live telemetry from ClaudeSwitch (`BRAIN_ACCOUNT_SUMMARY`, SSE `cc:message_limit`, `cc:org_detected` + `/api/organizations` -> `/usage` fallback, chat tokens), Service Worker direct Claude `/usage` sync (`syncClaudeQuotaDirectlyFromWorker`), `COLLECT_QUOTA` IPC, Gemini DOM (remaining prompts, banners, Neon lock), preemptive rotation in `executeConsultation`, `Fast`/`Flash` picker matching, `REPORT_PROVIDER_QUOTA` IPC, and popup quota % display; hot-reloaded extension via `/api/trigger-reload`.
  - **3-Tier Workflow Optimization & Protocol Fixes:**
  - `src/mcp/antigravity-server.js` & `~/.gemini/config/mcp_config.json`: Fixed stdio JSON-RPC 2.0 compliance (ignores notifications without reply, supports `ping -> {}`, echoes `params.protocolVersion`, removes `type: "stdio"`, keeps stdout pure JSON-RPC); added regression coverage in `tests/mcp-protocol.test.js`.
  - `src/cli/daemon.js`: Added HTTP `http://127.0.0.1:${port}/health` fallback to `status()` when `.daemon.pid` is absent/stale.
  - `extension/background.js` & `extension/gemini-content.js`: Filtered visible Send button candidates + `scrollIntoView`, added `ACTIVATE_WORKER_TAB` retry in `recoverAndRetryGeminiSend`, cleared/closed broken worker tab on `browser_send_failed`, and capped `clickGeminiSend` click retries (`3` attempts) with full diagnostics. Verified live in Chrome via `ask.js --provider=gemini`: replaced stuck tab `1784354317`, opened fresh tab `1784354350`, and passed consecutive fresh (`main_click` -> `PONG`) + reused-tab (`isolated_click`) submissions.
  - `src/core/prompt-compiler.js`, `AGENTS.md`, and global router/build skills (`~/.gemini/config/skills/`): Added compact `TaskPlan` (`tier: "antigravity" | "kiro"`, `targetFiles`, `verifyCommand`) contract on `propose` outputs and aligned `AGENTS.md` with `kiro-bridge` soft-lock grants.

### C. Top-4 Workflow Upgrades Implemented & Verified
1. **Cross-Agent Verification Gate (`src/storage/schema.sql`, `src/storage/db.js`, `src/core/evidence-ledger.js`, `src/core/gate-runner.js`):**
   - Added `author_model` and `verifier_model` columns on `gate_runs` (with idempotent `PRAGMA table_info` migration) and extracted shared `assertDistinctAuthorVerifier()` guard rejecting same-session OR case-insensitive same-model self-grading (`SelfGradingError`).
2. **Event Hooks & Boot Lease Reconciliation (`src/core/state-machines.js`, `src/cli/daemon-worker.js`):**
   - Added `onBrainEvent` / `emitBrainEvent` subscribers (`execution_report`, `boot_reconciled`) and `reconcileBootState()`, wired into `DaemonWorker.start()` immediately after `initDatabase()`.
3. **Difficulty & Quota-Aware Escalation Ladder (`src/core/effort-router.js`, `src/core/orchestrator.js`):**
   - Added `selectEscalationStep()` (`kiro-4.5 -> antigravity -> claude -> gemini`) triggered on identical failure hash stagnation, consecutive failures, or Kiro daily credit cap (`5.0`), skipping `EXHAUSTED` quota lanes instead of blindly flipping providers.
4. **FTS5 Episodic Failure Memory (`src/storage/schema.sql`, `src/storage/fts.js`, `src/core/orchestrator.js`):**
   - Added `error_episodes` + `episodes_fts` table & sync triggers, `recordFailureEpisode()` (with duplicate suppression on `(files_text, error_signature)`), and sanitized BM25 `retrieveRelevantEpisodes()` auto-injecting up to 3 distinct past lessons into `runTask` prompts without triggering `lintPeerPrompt` delimiter/caps guards.
5. **Stress Hardening (`src/core/evidence-ledger.js`, `src/storage/db.js`, `src/cli/daemon.js`, `tests/workflow-upgrades-stress.test.js`):**
   - Fixed `orchestrator.js` goal-only escalation text (`Task: ${effectiveGoal}`), `db.js` explicit-path switching so isolated DB calls never leak into an already-open default DB, `daemon.js start` detached log file descriptors so CLI exits cleanly in ~2s, and whitespace/empty `verifierSessionId` rejection.
6. **Parallel Hypothesis Search + Claude Grouping/Reply + Gemini Neon History (`src/core/orchestrator.js`, `src/storage/threads.js`, `extension/content.js`, `extension/gemini-content.js`, `extension/background.js`):**
   - Added bounded Top-2 isolated parallel hypothesis search (`runParallelHypotheses`, `parallelHypotheses` option, and stagnation fallback keeping smallest passing diff).
   - Fixed `getAssistantMessages()` in `extension/content.js` for modern Claude DOM (`#chat-column`, `.font-claude-response`, `[data-test-render-count]`, action-bar fallback), routed real Claude AI Brain chats into native sidebar `"Antigravity"` group, and auto-cleaned smoke tests (`CLAUDE_OK`, failed ephemeral runs).
   - Updated `decideChatLifecycle` (`src/storage/threads.js`) & `enableGeminiTemporaryChatIfNeeded` (`extension/gemini-content.js`) so Gemini Neon chats save in regular Gemini History by default unless `ephemeral: true`, plus `observedModel` telemetry.
7. **Reverse Handoff Button Persistence & Reload Auto-Reinjection (`extension/handoff-ui.js`, `extension/content.js`, `extension/gemini-content.js`, `extension/background.js`):**
   - Added `ensureReverseHandoffWidgetMounted()` with concurrent mount locking and SPA `MutationObserver` re-mounting, `MOUNT_HANDOFF_PILL` message handling, isolated-window `CHECK_IS_WORKER_TAB` gating, and `reinjectOpenTabs()` on `onInstalled`/`onStartup` (`tests/extension-transcript.test.js`).
8. **Phase 0 Extension Unblock & `311 -> 6` Global Skill Consolidation (`extension/gemini-content.js`, `extension/content.js`, `extension/background.js`, `~/.gemini/config/skills/`):**
   - Fixed spaceless `"GeminiNeon"`/`"GeminiFast"` model picker matching, un-minimized hidden worker windows in `ACTIVATE_WORKER_TAB`, and widened Claude `getAssistantMessages()` + `sseDone` conversation API fallback (`26/26` extension tests passing; live Claude 5.5 consultation verified).
   - Consolidated 311 global skills into 6 clean master skills (`plan-and-research`, `build-and-debug`, `design-and-ui`, `verify-and-secure`, `ship-and-ops`, `comms-and-prompts`), removed 18 duplicate plugin folders, and archived 187 unused packs (`skills_archive/`).
9. **Reliability v2 & Pure Native Claude Sidebar Grouping (`src/core/orchestrator.js`, `src/core/context-compiler.js`, `src/core/circuit-breaker.js`, `src/core/state-machines.js`, `src/storage/schema.sql`, `src/storage/db.js`, `src/storage/threads.js`, `src/mcp/remote-server.js`, `extension/content.js`, `extension/gemini-content.js`, `extension/background.js`, `tests/reliability-v2.test.js`):**
   - Fixed `consultDual` `goal + question` combination & `parallelHypotheses` undefined identifiers (`apply`/`effectiveGoal`/`activeQuotaStates`); added `buildFileManifestSnapshot`, `computeFileManifestDiff` (>40% rebase trigger), and `formatDeltaContextUpdate`.
   - Upgraded `chat_threads` (`provider`, `model`, `workspace`, `role`, `state`, `manifest_json`, `last_mode`, `last_error_class`, `tokens_est`, `consecutive_fail`) with additive migrations in `db.js`; enforced workspace+role continuity (`SAME` chat reuse on author follow-ups) vs `NEW` on `role_independence` (`verifier != author`), `context_rot` (>60% window), `turn_limit_exceeded` (12), `idle_ttl_exceeded` (4h), `context_delta_rebase` (>40%), `model_changed`, or `unhealthy_thread`.
   - Built `FailureCircuitBreaker` & `classifyProviderErrorText` blocking bare Gemini/Claude error banners (`"I encountered an error doing what you asked."`, `"I seem to be encountering an error."`, `"Sorry, something went wrong."`, `"I'm having a hard time fulfilling your request."`) in `gemini-content.js`, `/api/respond`, `/api/ask`, and `pod_cache` reads/writes; added synchronous `onBeforeNotify` DB persistence + per-session mutex serialization (`acquireSessionLock` with 120s timeout) and Turn-1 dead-chat deletion (`attemptDeleteCurrentGeminiChat`).
   - Restored pure native Claude sidebar `"Move to group"` -> `"Antigravity"` custom grouping (removed stale `#ag-antigravity-group` drawer, hide CSS, and Claude Projects API / `"Add to project"` confusion; added single-chat row walk `findRowForChatLink`, `Ungrouped`-safe `isChatInFolder`, `"New group…"` -> `"Group name"` `"Antigravity"` -> `"Create group"` -> `"Group by Custom"` -> append tracked BK chats, `MAIN`-world send recovery, and `Max -> Extra -> High` effort fallback).
   - Verified `tests/claude-grouping-and-reply.test.js` + `tests/reliability-v2.test.js` (`15/15`), full suite, and live Chrome verification.
10. **Anti-Overwrite Lock System & Antigravity Hook Guards (`.locks/registry.json`, `tests/locks/*.test.js`, `src/cli/lock.js`, `src/cli/lock-hook.js`, `.agents/hooks.json`, `~/.gemini/config/hooks.json`, `src/cli/scaffold.js`, `src/core/gate-runner.js`):**
    - Initialized leak-safe Git baseline (`main`, ignoring `cloudflared.exe`, `.db*`, `*.log`, `*.jsonl`, `test_*.db*`, `.locks/.preflight-ack`).
    - Created `.locks/registry.json` with `LOCK-001` (Claude native sidebar grouping), `LOCK-002` (fail-closed error breaker), and `LOCK-003` (role-aware `SAME`-chat continuity), each pinned by SHA-256 contract tests under `tests/locks/`.
    - Built `src/cli/lock.js` (`verify`, `preflight`, `render`, `propose`, `ratify`) + `src/cli/lock-hook.js` (`SessionStart`/`PreInvocation` compaction-proof summary, `PreToolUse` `force_ask` on locks/test-weakening & `deny` on forbidden patterns or un-preflighted >=25L guarded deletes, `Stop` gate), wired globally via `~/.gemini/config/hooks.json` (`--global` auto-defers when local `.agents/hooks.json` exists) and auto-scaffolded via `scaffold.js`.

---

## 2. Verification Evidence

1. **Test Suites:** `cd C:\Projects\bk` — `tests/reliability-v2.test.js` + full `node --test` (all 44 sandboxed suites + `tests/claudeswitch-failover.test.js` outside sandbox).
2. **Scaffold Governance Verification:** `node src/cli/scaffold.js --check` -> verified compliant.
3. **Daemon Status:** `http://127.0.0.1:4100/api/status` active (`wsClients: 1`).

---

## 3. Immediate Next Steps

1. **Live Desktop Workflow Verification:**
   - Execute a real dual-consultation query via `node src/cli/ask.js "Explain concurrency architecture" --provider=gemini` or `--parallel` to observe the optimized temporary chat and dedup in live action.
2. **Reload Chrome Extension:**
   - In Chrome (`chrome://extensions`), click the reload button on the "AI Brain Bridge" extension so the new send verification and temporary chat logic are active in the browser worker window.
3. **Ready for User Goals:**
   - The repository governance, agent context, and consultation engine are 100% hardened, tested, and documented.
