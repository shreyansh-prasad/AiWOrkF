# Phase 0 Preflight & Requirements Freeze — Specification

## Goal
Empirically verify all unconfirmed environment facts, platform integrations, and account capabilities **before** freezing the stack or writing Brain production code.

## Non-Negotiable Rules
1. Run all tests in an isolated directory (`preflight/`) without altering production projects, accounts, or existing IDE settings permanently.
2. Ask user confirmation before installing global packages or exposing any public network endpoint.
3. Classify every result strictly as `PASS`, `DOCUMENTED`, `PENDING USER ACTION`, `BLOCKED`, or `NOT REQUIRED`. Never claim an integration works without observed output.

## Exit Criteria
- Windows/Node/Git/Antigravity environment inventory recorded.
- Tests A–G completed or explicitly resolved with documented fallbacks.
- `docs/UNKNOWNS.md` updated with frozen decisions (`SQLite driver`, `MCP SDK`, `tunnel`, `retrieval provider`).
- Readiness Gate signed off before Phase 1 coding starts.
