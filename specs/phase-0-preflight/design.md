# Phase 0 Preflight — Verification Design

## Test Suite Overview (Tests A–G)

| Test | Target | Success Criterion | Fallback If Blocked |
|---|---|---|---|
| **ENV** | Windows, Node, Git, `rg`, Antigravity IDE, Obsidian | Exact versions and config paths captured read-only | Mark missing tools to install |
| **Test A** | Antigravity IDE + Local MCP (`stdio`) | Native IDE agent discovers and executes dummy `hello_world` tool | Test Streamable HTTP local MCP |
| **Test B** | Antigravity Standalone IDE Hooks | Log output confirms which hook events fire (`SessionStart`, `PreInvocation`, `Stop`) | Proceed without hooks (MCP-only) |
| **Test C** | Obsidian Local Vault R/W | Node.js writes/updates UTF-8 `.md` file and Obsidian displays update cleanly | Plain Markdown + external viewer |
| **Test D** | SQLite on Windows | Transaction, query, and unique-constraint duplicate rejection work cleanly | Switch driver (`better-sqlite3` ↔ `node:sqlite`) |
| **Test E** | Miyo Local Retrieval (`127.0.0.1:8742`) | Verify installation, `/v0/health`, `/v0/search`, index refresh | **SQLite FTS5** + Markdown search |
| **Test F** | Claude Web Free Connector | User verifies `Settings/Customize -> Connectors -> Add custom connector` | Claude Desktop local MCP or Antigravity-first without remote Claude |
| **Test G** | Public Tunnel (Tailscale Funnel vs Cloudflare) | Restricted dummy MCP reachable over HTTPS with auth and revocable cleanly | Compare Cloudflare Named Tunnel or Claude Desktop local `stdio` |

## Readiness Classification Standard
- `PASS`: Directly tested with observed output on this Windows machine.
- `DOCUMENTED`: Official docs confirm, local test incomplete.
- `PENDING USER ACTION`: Requires user account/UI step.
- `BLOCKED`: Confirmed technical/policy obstacle.
- `NOT REQUIRED`: Excluded from MVP.
