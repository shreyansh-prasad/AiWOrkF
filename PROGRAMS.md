# PROGRAMS.md — Cross-Program & System Registry

All external programs, runtimes, and interfaces in this ecosystem, their responsibilities, and verification status.

| Program / Component | Role in System | Interface / Protocol | Verification Status & Known Paths |
|---|---|---|---|
| **Google Antigravity IDE (Standalone)** | Primary coding agent; edits code, runs tests, initiates consultations | Native local MCP (`stdio` preferred); optional IDE hooks | `[DOCUMENTED]` Candidate paths seen in local inspection: `~/.gemini/config/mcp_config.json`, `.agents/mcp_config.json`, `~/.gemini/config/hooks.json`, `~/.gemini/antigravity/brain/<id>/.system_generated/logs/overview.txt` (JSONL). Must verify standalone IDE behavior in Phase 0. |
| **Claude Web (Free Plan)** | Delegated reasoning, planning & code-review specialist | 1 Official Custom Remote MCP Connector (HTTPS / Streamable HTTP) | `[PENDING USER ACTION]` User observed custom connector option in UI; exact write-tool, custom-header/auth, and usage limits require Phase 0 verification. |
| **Local Brain Service** | Core orchestration, Context Compiler, RBAC MCP gateway, SQLite + Vault manager | Local MCP (`stdio`) + Remote MCP (HTTPS via tunnel) | `[UNDECIDED / NOT BUILT]` Node.js + TypeScript preferred; runtime versions and exact SDK/SQLite libs pending Phase 0 freeze. |
| **Obsidian (Desktop / Markdown Files)** | Human-auditable canonical permanent memory (`BRAIN/` vault) | Direct local filesystem Markdown read/write | `[PROPOSED]` Vault must work as plain portable `.md` files even when Obsidian app is closed. |
| **Miyo (Obsidian Copilot Local API)** | Candidate local hybrid search provider (semantic + BM25) | Local loopback HTTP (candidate: `http://127.0.0.1:8742`, `GET /v0/health`, `POST /v0/search`) | `[ASSUMPTION / UNVERIFIED]` Must verify installation, version, Windows behavior, and API in Phase 0. Replaced cleanly by **SQLite FTS5** fallback if unavailable/unsuitable. |
| **Tailscale Funnel / Cloudflare Tunnel** | Exposes *only* the authenticated remote Brain MCP endpoint over HTTPS | Public HTTPS forwarding to local MCP gateway port | `[DOCUMENTED]` Tailscale Funnel free plan allows ports `443`, `8443`, `10000` with MagicDNS and unspecified bandwidth caps. Compare against Cloudflare Named Tunnel in Phase 0. |
| **Git + ripgrep** | Authoritative code history, diffs, fast keyword/symbol lookup | Local CLI invocation from Brain `code-intelligence` module | `[PROPOSED]` Check installed Windows versions in Phase 0. |
| **Windows Desktop OS** | Host runtime for Brain, Antigravity IDE, Obsidian, tunnel | Local filesystem, Task Scheduler / startup management | `[VERIFIED]` Target OS. Must handle Windows path normalization, file locking, Defender/Firewall, and sleep/wake recovery. |

## Cross-Program Isolation Rules
- **Never expose internal programs directly over the internet:** Raw SQLite DB, Obsidian filesystem, Miyo `127.0.0.1:8742`, Antigravity `.brain/` files, and local shell must **never** be exposed via Tailscale Funnel or Cloudflare Tunnel.
- **No Antigravity CLI substitution:** Standalone Antigravity IDE capabilities must be verified directly; do not assume CLI configs or hooks behave identically.
- **Temporary native Claude option:** Antigravity docs previously listed Claude Sonnet 4.6 / Opus 4.6 on Free tier until Nov 18, 2026 (`[DOCUMENTED]`). Keep this strictly optional—never depend on it.
