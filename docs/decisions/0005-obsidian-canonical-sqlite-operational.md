# 0005 — Three-Layer Memory: Obsidian Canonical, SQLite Operational, Miyo/FTS5 Derived

**Status:** Accepted `[DECIDED]`

## Context
Using only chat history causes amnesia and context bloat; duplicating all notes inside SQLite or syncing source code into Obsidian causes stale contradictions.

## Decision
Separate storage by authority:
1. **Obsidian Markdown (`BRAIN/`):** Canonical permanent knowledge (architecture, decisions, research, preferences, lessons). Agents cannot silently overwrite canonical architecture—changes stage in `INBOX/PENDING_MEMORY_UPDATES/` for approval.
2. **SQLite:** Operational state only (projects, tasks, consultations, execution attempts, reports, event logs, idempotency keys, memory update proposals).
3. **Miyo / SQLite FTS5:** Disposable, rebuildable derived search index.
4. **Git Repo:** Sole source of truth for source code and diffs.

## Rejected Alternatives
- **Logseq / Trilium / Custom Vector-Only Store:** Either lacked straightforward plain-Markdown portability or added unnecessary infrastructure beyond single-developer maintainability.
