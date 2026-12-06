# 0004 — One Shared Brain Core With Two RBAC-Scoped MCP Interfaces

**Status:** Accepted `[DECIDED]` (implementation stack Node.js/TypeScript `[PROPOSED]` pending Phase 0)

## Context
Claude Web connects remotely over public HTTPS while Antigravity IDE connects locally on Windows (`stdio` preferred). Exposing identical permissions to both or running separate backends creates split-brain state and security risk.

## Decision
Build **one local Brain backend** sharing one SQLite database, one Obsidian vault, and one Context Compiler, fronted by two thin RBAC-scoped MCP adapters:
1. **Antigravity Local Adapter (`stdio`):** task claiming, execution context, consultation creation/retrieval, execution report submission, memory proposals.
2. **Claude Remote Adapter (Authenticated Streamable HTTP):** read/list pending consultations, read filtered memory/project context, submit consultation responses. Zero shell, Git write, raw SQLite, or arbitrary filesystem access.

## Revisit If
Antigravity standalone IDE requires Streamable HTTP locally instead of `stdio` (verify in Phase 0 Test A).
