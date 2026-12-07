# AI Brain (`ai-brain` / `AiWOrkF`)

Local Node.js/SQLite orchestration daemon + Manifest V3 Chrome extension that connects **Google Antigravity IDE** (primary coding agent) with **Claude Web Free (Sonnet 5.5)** and **Gemini Web Free (Neon 1M)** over local `stdio` MCP, HTTP/WebSocket bridge, Obsidian FTS5 memory, and anti-overwrite behavioral locks.

---

## 1. Problems Solved

| Problem | Mechanism Implemented | Module / ADR |
|---|---|---|
| Moving context between IDE and Web AI chats is manual, lossy, and token-heavy | Store-and-forward consultations + 11-step deterministic Context Compiler & AST knapsack | [context-compiler.js](src/core/context-compiler.js), [context-packer.js](src/core/context-packer.js), [ADR 0003](docs/decisions/0003-manual-store-and-forward-handoff.md) |
| Chats started in Claude/Gemini web UIs have no clean path back into an IDE workspace | Reverse Handoff pill (`"Send to Antigravity"`) + workspace mismatch guard + Mode A/B Q&A | [reverse-handoff.js](src/core/reverse-handoff.js), [handoff-ui.js](extension/handoff-ui.js), [ADR 0011](docs/decisions/0011-reverse-handoff-claude-gemini-to-antigravity.md) |
| Rate limits, transient UI error banners, and retries spawn dozens of broken duplicate chats | 3-layer `FailureCircuitBreaker` + fail-closed error classifier + `pod_cache` filter + 5-zone quota arbitrage & account rotation | [circuit-breaker.js](src/core/circuit-breaker.js), [quota-router.js](src/core/quota-router.js), [account-pool.js](src/core/account-pool.js), [ADR 0012](docs/decisions/0012-quota-aware-adaptive-routing.md) |
| Re-prompting identical or multi-turn queries wastes quota and loses workspace context | Stable Pod Cache keys (`computeStableCacheKey`), in-flight coalescing, manifest delta diff (>40% rebase), and role-aware `SAME`-chat continuity | [pod-cache.js](src/storage/pod-cache.js), [threads.js](src/storage/threads.js), [ADR 0010](docs/decisions/0010-consultation-optimizations-and-parallel-pipeline.md) |
| Coding agents silently overwrite past user-ratified behaviors or weaken regression tests after context compaction | `.locks/registry.json`, SHA-256 pinned `tests/locks/`, test-weakening linter, `lock preflight`, and Antigravity `PreToolUse` / `Stop` hooks | [lock.js](src/cli/lock.js), [lock-hook.js](src/cli/lock-hook.js), [.agents/hooks.json](.agents/hooks.json) |
| Author models self-grade their own edits | Cross-agent verification gate (`author !== verifier`) + SQLite evidence ledger | [gate-runner.js](src/core/gate-runner.js), [evidence-ledger.js](src/core/evidence-ledger.js) |
| Repeating failures and project decisions vanish across sessions | SQLite FTS5 episodic failure memory (`error_episodes`) + live `fs.watch` Obsidian vault indexer | [fts.js](src/storage/fts.js), [reconciler.js](src/core/reconciler.js), [ADR 0005](docs/decisions/0005-obsidian-canonical-sqlite-operational.md) |
| Blind follow-ups, truncated/stopped replies, and silent Gemini errors waste runs and clutter history | Response-reactive Dynamic Prompting Engine (`analyzePeerResponse` + `buildReactiveFollowUpPrompt` + `runInteractiveDialogue`), boundary overlap stitching, explicit `[ALERT]` health gates, and Stop-control collision prevention | [dialogue.js](src/core/dialogue.js), [prompt-compiler.js](src/core/prompt-compiler.js), [gemini-content.js](extension/gemini-content.js), [content.js](extension/content.js) |

---

## 2. Capabilities & Features

- **Dual-Provider Consultation, Dynamic Prompting & Orchestration:**
  - Single-provider, `consultDual`, `--interactive` (`runInteractiveDialogue`), and `parallel: true` (`Promise.any`) racing across Claude Sonnet 5.5 (`low`/`medium`/`high`/`extra`) and Gemini Neon (`1M` context) via [orchestrator.js](src/core/orchestrator.js), [dialogue.js](src/core/dialogue.js), and [advisor.js](src/core/advisor.js).
  - Response-reactive two-way dialogue: encourages peers to ask clarifying questions back on the exact `SAME` chat thread (`brain.dialogue_step` / `--resume`), classifies replies (`COMPLETE_AND_CLEAR` | `NEEDS_CLARIFICATION` | `INCOMPLETE_OR_SHALLOW` | `UNAVAILABLE_OR_ERROR`), stitches boundary overlaps without duplicating indented lines or re-opened fences, and surfaces explicit `[ALERT] GEMINI NEON NOT USED` / `[ALERT] CLAUDE NOT USED` health warnings on CAPTCHA, quota, transient, or premature-stop failures.
  - Automatic clarification extraction (`<needs>`) with up to 5-hop pure-Node codebase triage ([clarification.js](src/core/clarification.js), [repo-explorer.js](src/core/repo-explorer.js)).
  - Bounded parallel hypothesis search (`runParallelHypotheses`) and difficulty/quota-aware escalation ladder (`effort-router.js`).
- **Role-Aware Continuity, Sweet-Spot Privacy & Delta Context:**
  - `chat_threads` persists `provider`, `model`, `workspace`, `role`, `state`, and `manifest_json` ([threads.js](src/storage/threads.js)), while `classifyEphemeralPolicy` ([ADR 0013](docs/decisions/0013-sweet-spot-ephemeral-chat-policy.md)) automatically routes stateless one-offs, fan-out races, ad-hoc blind reviews, and fail-closed `--sensitive` prompts to **Claude Incognito / Gemini Temporary Chat**, and keeps codebase/file-grounded work, `edit`/`propose`, and `sessionKey` threads in persistent History / `"Antigravity"` group.
  - Reuses healthy `author` chats (`SAME`) within 4h/12 turns/60% window, isolates `verifier` sessions (`role_independence`), and sends file-hash diffs instead of re-sending full trees (`buildFileManifestSnapshot` / `computeFileManifestDiff`).
- **Fail-Closed Circuit Breaker & Quota Arbitrage:**
  - Rejects bare provider error banners (`"I encountered an error doing what you asked."`, `"Sorry, something went wrong."`, `"I'm having a hard time fulfilling your request."`) across Chrome content scripts, `/api/respond`, `/api/ask`, and `pod_cache`.
  - Per-session mutex (`acquireSessionLock`) + synchronous `onBeforeNotify` DB persistence prevents concurrent Turn-1 race duplicates.
  - Live quota telemetry from ClaudeSwitch (`cc:message_limit`, `BRAIN_ACCOUNT_SUMMARY`, `/usage`) and Gemini DOM drives 5-zone effort step-down, preemptive rotation, and `Neon -> Fast` fallback.
- **Everyday Chrome Extension Bridge (`extension/`):**
  - Isolated worker window inside your Everyday Chrome profile ([background.js](extension/background.js)); `MAIN`-world ProseMirror/Quill send escalation (`ACTIVATE_WORKER_TAB`, `EXECUTE_MAIN_WORLD_ATTACH`); automatic Turn-1 broken chat cleanup.
  - Native Claude sidebar custom grouping via `Move to group` -> `Antigravity` (including `New group…` creation + `Group by Custom` + tracked BK chat appending in [content.js](extension/content.js)).
  - Personal-tab `"Send to Antigravity"` reverse-handoff UI ([handoff-ui.js](extension/handoff-ui.js)) and popup telemetry ([popup.html](extension/popup.html)).
- **Anti-Overwrite Lock Registry & Antigravity Hooks:**
  - Human-ratified [.locks/registry.json](.locks/registry.json) (`LOCK-001`..`LOCK-003`) + hash-pinned contract tests in `tests/locks/` + Git baseline (`locks-baseline` + `.git/hooks/pre-commit`).
  - `PreToolUse` emits `"force_ask"` before locks or test assertions can be weakened and `"deny"` on rejected patterns or un-preflighted `>=25`-line guarded deletions; `SessionStart` / `PreInvocation` inject a `<=15`-line lock reminder; `Stop` blocks completion on lock failure.
- **Interfaces & Security:**
  - Local `stdio` MCP server (`src/mcp/antigravity-server.js`) and Remote Streamable HTTP + WebSocket hub on `127.0.0.1:4100` (`src/mcp/remote-server.js`) with optional SHA-256 Bearer auth, RBAC filtering (`rbac-filter.js`), and Cloudflare Tunnel wrapper (`src/cli/tunnel.js`).

---

## 3. Architecture

```mermaid
flowchart TD
    User["User (Windows Desktop)"] -->|"Task / Prompt"| AG["Antigravity IDE (Primary Agent)"]
    AG <-->|"stdio MCP + PreToolUse/Stop Hooks"| LocalMCP["antigravity-server.js + lock.js"]
    LocalMCP <-->|"SQLite WAL + FTS5 + .locks/"| Brain["Local Brain Daemon (127.0.0.1:4100 HTTP + WS)"]
    Brain <-->|"Staged Markdown + fs.watch"| Obs["Obsidian Vault (Canonical Memory)"]
    Brain <-->|"WebSocket + REST API"| Ext["Chrome Extension Bridge (extension/)"]
    Ext -->|"Lane A (Sonnet 5.5 + Native Sidebar Group)"| Claude["Claude Web Free"]
    Ext -->|"Lane B (Neon 1M + Banner Guard)"| Gemini["Gemini Web Free"]
```

**End-to-end flow:** `ask.js` (or `brain.run_task`) compiles workspace context/manifest deltas and checks `pod_cache` + `FailureCircuitBreaker` -> `remote-server.js` acquires session lock and pushes the task over WebSocket to `extension/background.js` -> the content script dispatches into Claude or Gemini, captures the verified reply (and groups persistent Claude chats into `Antigravity`), posts to `/api/respond` (`onBeforeNotify` DB commit -> EventEmitter wakeup) -> Antigravity edits code, runs `lock verify` / verification gates, and records evidence.

---

## 4. Quick Start

### Prerequisites
- **Node.js `>= 24.0.0`** (uses native `node:sqlite` and `--test` runner)
- **Google Chrome** (load unpacked `extension/` via `chrome://extensions` with Developer Mode enabled)
- **OS:** Windows-oriented launchers (`.bat`, `.ps1`, Windows startup `.vbs`), with core Node.js modules running cross-platform

### Setup & Run
```powershell
# 1. Install dependencies
npm install

# 2. (Optional) Generate Bearer token hash for remote MCP
npm run setup-token

# 3. Start background daemon (HTTP + WebSocket on 127.0.0.1:4100)
npm start

# 4. Launch isolated worker browser window & check status
cmd /c launch-ai-brain-browser.bat
npm run status

# 5. Run a consultation
node src/cli/ask.js "Audit auth boundary in src/mcp/auth.js" --provider=claude --effort=high
node src/cli/ask.js "Trace cross-module dependencies" --provider=gemini --effort=neon
node src/cli/ask.js "Compare architecture approaches" --dual
node src/cli/ask.js "Design session recovery" --interactive --max-turns=3 --provider=claude
```

### Verification & Lock Commands
```powershell
# Verify repo governance + lock hashes
npm run verify:governance
npm run locks:verify

# Run preflight before >=25-line edits on guarded files
npm run locks:preflight extension/content.js

# Run full sandboxed test suite
node --test --test-concurrency=1 tests/*.test.js tests/locks/*.test.js

# Run cross-repo ClaudeSwitch failover suite (requires sibling C:\Projects\claudeswitch)
node --test tests/claudeswitch-failover.test.js
```

---

## 5. Limitations

- **Web DOM Coupling:** Browser automation relies on Claude and Gemini web selectors (`extension/content.js`, `extension/gemini-content.js`), so upstream UI changes can require selector updates or hit provider anti-bot checks (`/sorry/index`).
- **Consumer Web UI Automation Trade-Off:** Automating consumer web chats carries platform-ToS/rate-limit risk; [ADR 0002](docs/decisions/0002-official-mcp-over-browser-automation.md) favors official MCP connectors where supported while the extension bridges missing local capabilities.
- **Windows-First Tooling:** Browser launchers (`launch-ai-brain-browser.bat`, `launch-chrome-debug.bat`), `tunnel.js`, and boot startup scripts target Windows.
- **Store-and-Forward Scope:** Multi-turn orchestration is intentionally human/agent-triggered store-and-forward ([ADR 0003](docs/decisions/0003-manual-store-and-forward-handoff.md)), not an un-gated autonomous loop.

---

## 6. Repository Map & Documentation

```text
src/core/         # Orchestrator, dialogue engine, state machines, circuit breaker, quota/effort routers, context compiler, gate runner
src/cli/          # daemon, daemon-worker, supervisor, ask, lock, lock-hook, scaffold, accounts, tunnel
src/mcp/          # antigravity-server (stdio), remote-server (HTTP/WS), auth, rbac-filter, ws-hub
src/storage/      # schema.sql, db.js (node:sqlite), threads.js, pod-cache.js, fts.js, vault.js
extension/        # Manifest V3 Chrome bridge (background, content, gemini-content, handoff-ui, popup)
tests/            # Unit/integration/stress suites + tests/locks/ pinned lock contracts
.locks/           # Human-ratified behavioral lock registry (registry.json)
docs/decisions/   # Append-only ADRs (0001–0012)
```

- [ARCHITECTURE.md](ARCHITECTURE.md) — Control flow diagrams & module map
- [USAGE_GUIDE.md](USAGE_GUIDE.md) & [REMOTE_MCP_SETUP.md](REMOTE_MCP_SETUP.md) — End-to-end setup & remote connector guide
- [AGENTS.md](AGENTS.md), [BOUNDARIES.md](BOUNDARIES.md), [GLOSSARY.md](GLOSSARY.md) — Operating invariants & domain terms
- [docs/GOTCHAS.md](docs/GOTCHAS.md) & [docs/UNKNOWNS.md](docs/UNKNOWNS.md) — Verified platform traps & risk register
