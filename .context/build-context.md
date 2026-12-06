# Build & Runtime Context

## 1. Purpose
Documents verified build commands, environment requirements, compilation pipelines, port bindings, daemon management, and testing configurations for `ai-brain` (`bk`).

## 2. Verified Runtime Matrix
| Component | Runtime / Engine | Dev / Run Command | Test Command | Verified Port | Status |
|---|---|---|---|---|---|
| Brain Daemon | Node.js (>=24.0.0, ESM) | `npm start` / `node src/cli/daemon.js start` | `npm test` | 4100 (HTTP + WS) | Running (PID in `.daemon.pid`) |
| Local Antigravity MCP | Node.js `stdio` | `node src/mcp/antigravity-server.js` | `tests/slice3-mcp-clarification.test.js` | N/A (`stdio`) | Active |
| Remote Streamable MCP | Node.js HTTP/SSE + WS | `node src/mcp/remote-server.js` | `tests/api-bridge.test.js` | 4100 / dynamic test | Active |
| Chrome Extension Bridge | Manifest V3 (Vanilla JS) | Loaded unpacked from `extension/` | `tests/e2e-store-and-forward.test.js` | Connects to 4100 | Dual Lane (Claude + Gemini) |
| SQLite Operational DB | SQLite3 (Node 24 `node:sqlite`) | Automatic via `src/storage/db.js` | `tests/storage.test.js` | N/A (local file) | `data/brain.db` |
| Obsidian FTS5 Vault Watcher | Node.js `fs.watch` + SQLite FTS5 | `node src/storage/fts.js` | `tests/slice6-obsidian-fts5.test.js` | N/A (file watch) | Auto-indexed |

## 3. Key CLI Commands
```powershell
# Run all tests (167+ tests across unit, integration, and e2e)
npm test

# Check daemon health & provider lane status
npm run status

# Start / stop the background daemon
npm run start
npm run stop

# Ask single-turn or multi-turn consultation
node src/cli/ask.js "Explain concurrency architecture" --provider=gemini
node src/cli/ask.js "Audit security boundary" --provider=claude --effort=high
node src/cli/ask.js "Fast task" --parallel  # Race Claude and Gemini, take fastest response

# Scaffold check governance integrity
node src/cli/scaffold.js --check
```

## 4. Build & Environment Invariants
1. **ESM-First:** The repository uses Node.js native ES modules (`"type": "module"` in `package.json`). All imports must use explicit `.js` extensions.
2. **Pure-Node Search:** Codebase search uses `searchRepoText` in `src/core/repo-explorer.js` (pure Node.js directory scan and regex/substring search). No external `rg` or `grep` binaries are required on Windows.
3. **No Mystery Dependencies:** Only production dependencies `ws` (WebSocket hub) and dev dependencies `jest` are used. Standard library `node:crypto`, `node:http`, `node:fs`, `node:path`, and Node 24 native `node:sqlite` power the entire core.
4. **Daemon Port 4100:** Default daemon port is 4100. Test suites dynamically allocate unique ephemeral ports (e.g. 4102, 4139) to prevent port conflicts during test runs.
