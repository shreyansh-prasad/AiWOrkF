---
name: phase-0-preflight
description: Run read-only environment inspection and isolated Phase 0 proof-of-concept tests (Antigravity MCP, hooks, Obsidian, SQLite, Miyo/FTS5, tunnel) before freezing the AI Brain stack.
---

# Phase 0 Preflight Skill

1. Read `docs/UNKNOWNS.md` and `specs/phase-0-preflight/tasks.md` first.
2. Run **read-only** environment checks before proposing installs or file modifications.
3. Place all PoC test code inside an isolated `preflight/` folder; never expose real Obsidian vaults, SQLite databases, `.env`, or credentials.
4. Record raw observed outputs and assign exact evidence labels (`PASS`, `DOCUMENTED`, `PENDING USER ACTION`, `BLOCKED`, `NOT REQUIRED`).
5. Never skip Miyo fallback testing (`SQLite FTS5`) or claim hooks are mandatory.
6. Update `docs/UNKNOWNS.md` and `.agent-state/HANDOFF.md` with observed results immediately after each test.
