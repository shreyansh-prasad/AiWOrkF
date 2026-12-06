# AI Brain — Unified Local-First Intelligence System

**Status:** ✅ Production Ready | **Test Coverage:** 48/48 (100%) | **Cost:** $0/month

Connects **Google Antigravity IDE** (Primary Agent) and **Claude Web Free** (Reasoning Consultant) via MCP, Obsidian, and SQLite for seamless store-and-forward task delegation.

## Quick Start

```powershell
# 1. Generate authentication token
npm run setup-token

# 2. Set token hash
$env:MCP_TOKEN_HASH="<your-hash>"

# 3. Start daemon
npm start

# 4. Check status
npm run status
```

See [`USAGE_GUIDE.md`](./USAGE_GUIDE.md) for complete setup.

## Architecture

```
Antigravity IDE (Primary Agent)
    ↓ Local MCP (stdio)
Local Brain Daemon (SQLite + Obsidian + FTS5)
    ↓ Remote MCP (HTTPS via Cloudflare Tunnel)
Claude Web Free (Reasoning Consultant)
```

- **Local Storage:** SQLite with WAL mode, FTS5 search, atomic transactions
- **Memory:** Obsidian Markdown with human-approval gate
- **Security:** RBAC filter, token auth, rate limiting, secret redaction
- **Zero Cost:** No paid APIs or subscriptions required

## Features

✅ **Store-and-Forward Consultations** — Antigravity requests, Claude answers asynchronously  
✅ **Context Compilation** — 11-step pipeline with memory search + code intelligence  
✅ **Strict RBAC** — Remote access limited to consultation workflow only  
✅ **Crash Recovery** — WAL mode ensures data integrity after dirty shutdown  
✅ **Obsidian Sync** — Execution reports automatically staged for review  
✅ **Idempotency Protection** — Prevents duplicate operations  
✅ **Lease Management** — Automatic cleanup of expired claims  

## Test Coverage

**Phase 1:** Storage Engine — 10/10 ✓  
**Phase 2:** Local MCP Server — 8/8 ✓  
**Phase 3:** Remote MCP Bridge — 10/10 ✓  
**Phase 4:** Store-and-Forward — 10/10 ✓  
**Phase 5:** Hardening & Recovery — 10/10 ✓  

**Total: 48/48 tests passing (100%)**

Run full suite:
```powershell
npm run test:all
```

## Documentation

- **[USAGE_GUIDE.md](./USAGE_GUIDE.md)** — Complete user guide
- **[REMOTE_MCP_SETUP.md](./REMOTE_MCP_SETUP.md)** — Claude Web Free configuration
- **[ARCHITECTURE.md](./ARCHITECTURE.md)** — System design and decisions
- **[.agent-state/HANDOFF.md](./.agent-state/HANDOFF.md)** — Deployment checklist
- **[docs/decisions/](./docs/decisions/)** — ADRs 0001-0008

## Project Structure

```
src/
├── storage/        # SQLite + FTS5 + Obsidian integration
├── core/           # State machines, Context Compiler, Code Intel
├── mcp/            # Local (stdio) + Remote (HTTP) MCP servers
└── cli/            # Unified daemon CLI

tests/              # 48 integration tests (100% passing)
docs/               # ADRs, unknowns, gotchas
specs/              # System spec + phase specs
.agent-state/       # Handoff docs + progress tracking
```

## Security Model

**Local MCP (Antigravity):** Full access to 8 tools  
**Remote MCP (Claude):** Restricted to 4 consultation tools only

**Blocked Remotely:**
- ❌ Task management (`claim_task`, `list_tasks`)
- ❌ Execution reports (`submit_execution_report`)
- ❌ Filesystem access (`fetch_note_section`)
- ❌ Shell execution, database writes, code modification

**Authentication:** SHA-256 hashed Bearer tokens  
**Rate Limiting:** 60 requests/minute  
**Transport:** HTTPS only (via Cloudflare Tunnel)

## Development

Built with strict anti-hallucination discipline:
- Evidence-first verification (never claim "working" without terminal proof)
- Append-only ADRs (never rewrite past decisions)
- Staged memory ingestion (human approval gate for Obsidian)
- Ponytail discipline (minimal diff, YAGNI, lazy senior dev mode)

See [`AGENTS.md`](./AGENTS.md) for agent operating rules.

## License

MIT

---

**Status:** All 5 implementation phases complete and verified ✅  
**Next:** Deploy to production (see deployment checklist in HANDOFF.md)
