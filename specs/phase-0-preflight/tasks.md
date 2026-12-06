# Phase 0 Preflight — Executable Task Checklist

## Track 1: Read-Only Environment & Account Checks
- [x] **P0-ENV-1:** `[VERIFIED]` Windows 11 Build 26200 AMD64, PS 5.1.26100, Node v24.13.0, npm 11.13.0, Git 2.52.0. `rg` not in PATH.
- [x] **P0-ENV-2:** `[VERIFIED]` MCP config at `C:\Users\Lenovo\.gemini\config\mcp_config.json`. Hooks documented in `agy-customizations`.
- [x] **P0-TEST-F:** `[VERIFIED]` Claude Web Free custom connector confirmed: `Name` + `MCP server URL` (HTTPS). Transport = Streamable HTTP. Auth via URL token. See ADR 0008.

## Track 2: Isolated Local PoCs (`preflight/` only)
- [x] **P0-TEST-A:** `[VERIFIED]` MCP stdio handshake, `tools/list`, `tools/call` passed in `preflight/mcp-spike/`.
- [x] **P0-TEST-B:** `[DOCUMENTED]` Hooks supported via `hooks.json` in Antigravity IDE.
- [x] **P0-TEST-C:** `[VERIFIED]` UTF-8 Markdown creation + append in `preflight/vault-spike/test_vault.cjs` passed.
- [x] **P0-TEST-D:** `[VERIFIED]` `node:sqlite` WAL + FTS5 + idempotency key rejection passed in `preflight/sqlite-spike/test_sqlite.cjs`.
- [x] **P0-TEST-E:** `[VERIFIED]` Miyo absent (probe failed). SQLite FTS5 locked as primary search engine.

## Track 3: Tunnel & Stack Freeze
- [ ] **P0-TEST-G:** With user approval, install `cloudflared`, expose an isolated auth-gated dummy MCP server via Cloudflare Tunnel, verify Anthropic/Claude reachability and clean teardown.
- [ ] **P0-FREEZE:** Pin all versions, finalize SQLite DDL, MCP contracts, lease/retry values, and security checklist in `specs/system-spec.md` before writing Phase 1 code.

## Phase 0 Verdict
**All local preflight checks passed.** Stack is locked. Remaining: tunnel live-test (P0-TEST-G) + stack freeze doc (P0-FREEZE) → then Phase 1 build begins.
