# PROGRESS.md — Project Milestones & Verification Ledger

**Project:** Unified Local-First AI Brain (Antigravity + Claude Sonnet 5.5 + Gemini Neon + Obsidian + SQLite)  
**Status:** All Core Slices (1–6), ADRs 0010–0012, 3-Tier Kiro Integration, Top-4 Upgrades & Reliability v2 Complete  
**Last Updated:** 2026-12-06  
**Test Baseline:** Verified via `npm test` + `node tests/mcp-local.test.js` + `node src/cli/scaffold.js --check`

---

## Milestone Status

| Milestone / Slice | Status | Tests | Key Deliverables |
|---|---|---|---|
| **Phase 0–5: Core MVP** | ✅ DONE | 48/48 | Storage, state machines, Context Compiler, local stdio MCP, remote HTTP MCP, E2E store-and-forward |
| **Slice 1: Zero-Touch Boot & Supervisor** | ✅ DONE | 7/7 | `wx` boot locking, log rotation, idempotent `mcp_config.json`, stray DB cleanup, fast fail, Windows startup `.vbs` |
| **Slice 2: Account Pool & Failover** | ✅ DONE | 7/7 | Multi-account pool, isolated Chrome profile routing, rotation on limit exhaustion, failover takeover |
| **Slice 3: MCP Clarification & Reply** | ✅ DONE | 3/3 | `brain.reply_consultation`, threadId/chatUrl binding, multi-hop clarification escalation |
| **Slice 4: Pure Reasoning Token Optimization** | ✅ DONE | 13/13 | Pod Cache zero-token replay, canonical prompt envelopes, `<edit>` validator, AST knapsack |
| **Slice 5: 12-Factor Reactive Advisor & Neon** | ✅ DONE | 10/10 | 12-factor rubric for Sonnet 5.5 (Low/Med/High/Extra) and Gemini Neon (1M context), effort routers |
| **Slice 6: Live Obsidian FTS5 & Reconciler** | ✅ DONE | 5/5 | Hash-checked incremental indexer, live `fs.watch`, OneDrive `EBUSY` recovery, consultation distillation |
| **Consultation Optimizations & Hygiene (ADR 0010)** | ✅ DONE | All Green | Stable Pod Cache keys (volatile-stripped), in-flight dedup Map, zero-trace sidebar hygiene (Temporary chat / delete), DOM send verification, EventEmitter wakeups, parallel `Promise.any` racing, pure-Node `searchRepoText` |
| **Reverse Handoff Pipeline (ADR 0011)** | ✅ DONE | 18/18 New Tests | 1-click Chrome capture (`handoff-ui.js`), `WRONG_WORKSPACE_MISMATCH` guard, lossless `.agent-state/handoffs/`, mandatory Pre-Q&A gate, Mode A Starter Pack hydration & Mode B 6-point cross-examination |
| **Quota-Aware Adaptive Routing (ADR 0012)** | ✅ DONE | 18/18 New Tests | `src/core/quota-router.js` 5-zone engine, SQLite `quota_json` persistence, `GET/POST /api/quota`, `brain.get_quota` MCP tool, `--quota`/`--force-effort` CLI flags, `remote-server.js` + `orchestrator.js` routing, live ClaudeSwitch SSE/`SUMMARY`/Service-Worker `/usage` & Gemini quota scrapers, preemptive rotation, `Neon -> Fast` downgrade, popup UI telemetry |
| **3-Tier Workflow Optimization & MCP Fixes** | ✅ DONE | Added unit/protocol + live checks | Pure JSON-RPC stdio fix (`antigravity-server.js`), `daemon.js status` HTTP `/health` fallback, `TaskPlan` tier-routing in `prompt-compiler.js`, extension `browser_send_failed` tab reset & `ACTIVATE_WORKER_TAB` hardening (live Chrome Gemini fresh + reused tab verified), `AGENTS.md` + global skills sync |
| **Top-4 Workflow Upgrades (Slices 1–4) & Stress Hardening** | ✅ DONE | Core + `7/7` stress suite | Cross-agent author ≠ verifier gate (`evidence-ledger.js`, `gate-runner.js`), boot lease reconcile + EventEmitter hooks (`state-machines.js`, `daemon-worker.js`), quota-aware `selectEscalationStep` ladder (`effort-router.js`, `orchestrator.js`), deduplicated FTS5 `error_episodes` + `episodes_fts` (`schema.sql`, `fts.js`, `orchestrator.js`), explicit-path DB isolation (`db.js`), non-blocking `daemon.js start`, `tests/workflow-upgrades-stress.test.js` |
| **Slice 5 & Sidebar/History Fixes** | ✅ DONE | Verified in unit + VM suites | Bounded Top-2 `runParallelHypotheses` (`orchestrator.js`), modern Claude `getAssistantMessages()`, pure sidebar `"Move to group"` -> `Antigravity` + `CLAUDE_OK` smoke cleanup (`content.js`, `background.js`), Gemini Neon default saved History (`threads.js`, `gemini-content.js`) + `observedModel` proof |
| **Reverse Handoff Pill Persistence Fix** | ✅ DONE | `7/7` in `tests/extension-transcript.test.js` | `ensureReverseHandoffWidgetMounted` SPA re-mounter (`handoff-ui.js`), `MOUNT_HANDOFF_PILL` handler (`content.js`, `gemini-content.js`), isolated-window `CHECK_IS_WORKER_TAB` & `reinjectOpenTabs()` on reload (`background.js`) |
| **Phase 0 Extension Unblock & 6-Skill Merge** | ✅ DONE | `26/26` extension + `30/30` route eval | `GeminiNeon` picker normalization, `ACTIVATE_WORKER_TAB` un-minimize, Claude `<main>` + `sseDone` API fallback; `311 -> 6` master skills in `config/skills/` |
| **Reliability v2: Continuity, Breaker & Native Grouping** | ✅ DONE | `15/15` grouping/v2 + full suite | `consultDual` + manifest delta diff (`context-compiler.js`), role-aware `chat_threads` (`db.js`, `threads.js`), 3-layer `FailureCircuitBreaker` & fail-closed banner/`pod_cache` guard (`circuit-breaker.js`, `state-machines.js`, `remote-server.js`), per-session mutex + `onBeforeNotify`, broken Gemini chat deletion (`gemini-content.js`), pure native Claude sidebar `"Move to group"` -> `"Antigravity"` (plus `"New group…"` create & append + `"Group by Custom"`, zero fake drawer/Projects API) & `MAIN`-world send recovery (`content.js`, `background.js`) |
| **Anti-Overwrite Lock Registry & Hook Guard** | ✅ DONE | `tests/lock-guard.test.js` + `tests/locks/*.test.js` | Initialized Git baseline (`main` + `locks-baseline`), created `.locks/registry.json` (`LOCK-001`..`LOCK-003`) + hash-pinned `tests/locks/`, implemented `src/cli/lock.js` & `src/cli/lock-hook.js` (`SessionStart`, `PreInvocation`, `PreToolUse` `force_ask`/`deny`, `Stop`), wired `scaffold.js`, `gate-runner.js`, `.agents/hooks.json`, and global `~/.gemini/config/hooks.json` |

**Run `cd C:\Projects\bk; npm test` after final edits for live suite totals.**

---

## Active Workstreams
- **Completed:** All 6 first-principles improvements from Claude & Gemini reviews fully implemented and verified.
- **Completed:** All agent-context and governance documents (`AGENTS.md`, `ARCHITECTURE.md`, `BOUNDARIES.md`, `GEMINI.md`, `CLAUDE.md`, `.github/`, `.context/`, `docs/`, `specs/`) synchronized to match live system reality.
- **Runtime:** Daemon running on `127.0.0.1:4100` (PID in `.daemon.pid`). Dual provider lanes ready in Everyday Chrome extension.
