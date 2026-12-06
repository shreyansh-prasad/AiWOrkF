# UNKNOWNS.md — Open Questions, Uncertainty Register & Verification Ledger

## 1. Verified Core Architecture Parameters

| ID | Item | Current Status | Empirical Evidence & Resolution |
|---|---|---|---|
| **UNK-01** | **Claude Web Free Remote MCP Capabilities** | `[VERIFIED]` | Streamable HTTP transport verified via `src/mcp/remote-server.js` and Chrome extension WebSocket bridge. |
| **UNK-02** | **Antigravity Standalone IDE MCP Config & Transport** | `[VERIFIED]` | MCP config at `C:\Users\Lenovo\.gemini\config\mcp_config.json`. Stdio transport and JSON-RPC 2.0 verified in `src/mcp/antigravity-server.js`. |
| **UNK-03** | **Antigravity Standalone IDE Hooks** | `[DOCUMENTED]` | Supported via `hooks.json` (`SessionStart`, etc.). Optional layer; core operation relies on MCP. |
| **UNK-04** | **Miyo Search Engine** | `[VERIFIED / INACTIVE]` | SQLite FTS5 locked as canonical primary search engine per ADR 0004 & Slice 6 (`notes_fts`). |
| **UNK-05** | **Public Tunnel** | `[VERIFIED]` | Local 127.0.0.1:4100 WebSocket bridge to everyday Chrome profile avoids need for public tunnel during local desktop workflow. |
| **UNK-06** | **Windows Missing Ripgrep (rg)** | `[VERIFIED]` | Resolved with pure-Node `searchRepoText` in `src/core/repo-explorer.js`. Zero external binary dependencies. |
| **UNK-07** | **SQLite Native on Windows** | `[VERIFIED]` | Node 24 native `node:sqlite` verified with WAL mode, atomic transactions, and FTS5 indexing. |
| **UNK-09** | **Remote Auth & Token Validation** | `[VERIFIED]` | Implemented in `src/mcp/auth.js` with constant-time SHA-256 token verification and rate limiting. |
| **UNK-10** | **Lease TTL & Fencing** | `[VERIFIED]` | Default 3600s lease, monotonic `lease_token` fencing, and atomic recovery verified in `src/core/state-machines.js`. |
| **UNK-11** | **Context Compiler Token Budget** | `[VERIFIED]` | Enforces strict 1,800-token budget ceiling with adaptive rebalancing in `src/core/context-packer.js`. |
| **UNK-15** | **Windows Auto-Boot Daemon** | `[VERIFIED]` | Implemented via `installWindowsBootTask` in `src/core/boot-supervisor.js` with fallback to user Startup `.vbs`. |
| **UNK-16** | **Obsidian Distillation & Startup Sync** | `[VERIFIED]` | `reconcileCompletedConsultations` distills into `memory_updates` table and `INBOX/PENDING_MEMORY_UPDATES/`. |

## 2. Active Monitored Risks
| ID | Risk | Impact | Mitigation Strategy |
|---|---|---|---|
| **UNK-17** | **Web DOM Class / Selector Shifts** | Browser extension send/read failure if Claude.ai or Gemini UI updates DOM. | Resilient selector arrays (`GEMINI_SELECTORS`, `CLAUDE_SELECTORS`), synthetic Enter keydown fallbacks, and DOM clear verification (`browser_send_failed` detection). |
| **UNK-18** | **Cloud Provider Rate Limits** | Temporary 429 quota exhaustion on Claude Web Free or Gemini Web Free. | Dual-provider failover, `routeNeonEffort` / `routeEffort` tier scaling, 5-minute query deduplication cache, and Pod Cache zero-token replays. |
