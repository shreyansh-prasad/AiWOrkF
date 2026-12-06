# ADR 0009: Self-Healing Everyday Chrome, ClaudeSwitch Failover & Live Obsidian FTS5 Lifecycle

**Date:** 2026-11-27
**Status:** Accepted

## Context
Manual orchestration across `ask.js`, Antigravity stdio MCP, Chrome Web UIs (`claude.ai`, `gemini.google.com`), `ClaudeSwitch`, and the Obsidian Vault previously suffered from:
1. Cold-start / unconfigured daemon friction and SQLite claim races across multiple agents.
2. Sequential extension polling locking out Gemini Neon while Claude was streaming (and infinite polling from overly broad SVG selectors).
3. Account limit exhaustion interrupting unattended workflows, alongside Chrome background tab throttling and Gemini >150KB attachment drops.
4. Stale `notes_fts` indices and undistilled consultation insights in Obsidian.

## Decisions
1. **Everyday Chrome Only (`A1`):** All automation preserves the user's primary Chrome profile and open personal tabs. We never `taskkill` Chrome or launch isolated `--user-data-dir` instances.
2. **Zero-Touch Boot & Fenced State Machine (`A3`):** `supervisor.js` provides atomic `wx` boot locking, detached breakaway daemon spawning, `doctor --fix` hygiene, and Windows Task Scheduler logon startup (`boot:install`). `consultations` carry monotonic `lease_token`, `provider`, `attempt_count`, and `not_before` cooldown backoff so stale workers receive HTTP `409` on late writes.
3. **Parallel Per-Provider Lanes & ClaudeSwitch Auto-Failover (`A4`):** `extension/background.js` runs independent `claude` and `gemini` lanes with `1500ms` `CHECK_STATUS` heartbeats. `extension/content.js` consumes `ClaudeSwitch` SSE (`cc:stream_done`, `cc:message_limit`) and requests cookie-stripped account rotation via same-origin `window.postMessage` (`origin === 'https://claude.ai'`). `ClaudeSwitch` swaps cookies locally without ever exposing cookie values.
4. **Gemini Neon Task-First `<=150KB` Bundle (`A2`):** `packFullRepoForBudget` defaults to `<=140KB` with an up-front `# Repository Index`. `extension/gemini-content.js` splits inline `<task>` instructions from `context_bundle.md` (`<=150KB`), injects via single `DataTransfer` paste, and guards completion against premature `<model-thoughts>` or short partial tokens (`"NEED"`).
5. **Closed-Loop Orchestrator & Live Obsidian FTS5 (`A5`):** `orchestrator.js` runs auto-routing, parallel `consultDual`, greedy partial `<need>` batching, SQL `?` immunity, edit validation, and stagnation-guarded auto-repair (`<=3` attempts with alternate-provider escalation). `VaultIndexer` watches `.md` notes with SHA-256 hash checks and `EBUSY` backoff to keep `notes_fts` fresh within `<2s`, while `Reconciler` distills completed consultations into `INBOX/PENDING_MEMORY_UPDATES/` and `memory_updates`.

## Consequences
- Zero-touch startup for CLI (`ask.js`) and Antigravity stdio MCP (`antigravity-server.js`) with zero `stdout` log pollution.
- Automatic quota continuity across ClaudeSwitch accounts with deterministic backoff and fallback.
- Continuous, incremental Obsidian FTS5 search synchronization across edits without daemon crashes on OneDrive file locks.
