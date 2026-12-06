# ARCHITECTURE.md — AI Brain System Map & Invariants

## 1. High-Level Control Flow `[IMPLEMENTED & VERIFIED]`
**Antigravity Standalone IDE is the Primary Agent.** Claude Web Free (Sonnet 5.5) and Gemini Web Free (Neon 1M) are delegated reasoning consultants connected via a local store-and-forward daemon and Chrome Extension bridge.

```mermaid
flowchart TD
    User["User (Windows Desktop)"] -->|"1. Gives coding task"| AG["Antigravity Standalone IDE<br/>(Primary Agent)"]
    AG -->|"2. Local MCP (stdio):<br/>create consultation / fetch context"| Brain["Local Brain Daemon<br/>(127.0.0.1:4100 HTTP + WS)"]
    Brain -->|"Reads/Proposes"| Obs["Obsidian Vault<br/>(Canonical Markdown)"]
    Brain -->|"Reads/Writes"| DB["SQLite data/brain.db<br/>(Tasks, Consultations, Pod Cache)"]
    Brain -->|"Search Adapter"| Ret["SQLite FTS5 Watcher<br/>(notes_fts)"]
    Brain -->|"Pure-Node Search"| Repo["Target Code Repositories<br/>(searchRepoText)"]
    Brain -->|"WebSocket Hub / REST API"| Bridge["AI Brain Bridge Chrome Extension<br/>(Manifest V3 Everyday Profile)"]
    Bridge -->|"Worker Window Lane A"| Claude["Claude Web Free<br/>(Sonnet 5.5 Low/Med/High/Extra)"]
    Bridge -->|"Worker Window Lane B"| Gemini["Gemini Web Free<br/>(Neon 1M Context / Thought Flushed)"]
    Claude -->|"Structured <result> Answer"| Bridge
    Gemini -->|"Structured <result> Answer"| Bridge
    Bridge -->|"POST /api/respond"| Brain
    Brain -->|"onConsultationCompleted (EventEmitter)"| AG
    AG -->|"Evaluates, codes, tests,<br/>submits evidence report"| Brain
```

## 2. Production Module Map

| Module | Location | Responsibility |
|---|---|---|
| `remote-server` | `src/mcp/remote-server.js` | Streamable HTTP MCP server, REST API (`/api/ask`, `/api/quota`, `/api/claim`, `/api/respond`, `/api/handoff`), WebSocket hub, 5-min `recentQueryCache`, `inFlightRequests` Map, and EventEmitter-driven `awaitConsultationTurn`. |
| `antigravity-server` | `src/mcp/antigravity-server.js` | Local `stdio` MCP server exposing forward (`brain.run_task`, `brain.consult_dual`, `brain.reply_consultation`, `brain.dialogue_step`, `brain.get_quota`) and reverse handoff tools (`brain.list_handoffs`, `brain.claim_handoff`, `brain.run_handoff_qa`, `brain.hydrate_starter_files`). |
| `dialogue` | `src/core/dialogue.js` | Response-reactive dynamic prompting (`analyzePeerResponse`, `buildReactiveFollowUpPrompt`, line-overlap `stitchContinuedResponse`, `runInteractiveDialogue`) and explicit `[ALERT]` provider health reporting. |
| `reverse-handoff` | `src/core/reverse-handoff.js` | Project discovery (`C:\Projects\*`), lossless `inbound_handoffs` persistence, Mode A/B Q&A prompt compiler, and `WRONG_WORKSPACE_MISMATCH` hard guardrail. |
| `quota-router` | `src/core/quota-router.js` | 5-zone quota engine (`HEALTHY`/`CONSERVE`/`SCARCE`/`CRITICAL`/`EXHAUSTED`), reset-proximity dampener, 200K bloat guard, preemptive ClaudeSwitch rotation, Gemini `Neon -> Fast` downgrade, and cross-provider arbitrage. |
| `state-machines` | `src/core/state-machines.js` | Atomic task & consultation lifecycle (`READY_FOR_CLAUDE` → `CLAIMED` → `READY_FOR_ANTIGRAVITY`), monotonic lease tokens, provider lane tracking (`READY`, `BUSY`, `COOLDOWN`), and `onConsultationCompleted` EventEmitter. |
| `pod-cache` | `src/storage/pod-cache.js` | Zero-token replay store with volatile-stripped SHA-256 stable cache keys (`computeStableCacheKey`), 7-day TTL, and automatic hit tracking. |
| `threads` | `src/storage/threads.js` | Chat continuity and lifecycle decider (`decideChatLifecycle`), `chat_threads` affinity, 10-minute chat coalescing window (`getRecentActiveThread`), and auto-retire on turn caps. |
| `orchestrator` | `src/core/orchestrator.js` | Multi-turn task execution with bounded reactive continuations, `consultDual` provider routing with loud health alerts, and parallel racing fast-path (`runTask` with `parallel: true` via `Promise.any`). |
| `clarification` | `src/core/clarification.js` | Automatic extraction of `<needs>` and prose questions, autonomous repo triage (`resolveCodeQuestions`), multi-hop auto-resolution budget (up to 5 hops), and park on user questions. |
| `repo-explorer` | `src/core/repo-explorer.js` | Pure-Node codebase scanner (`searchRepoText`, `readRepoFile`, `outlineRepoFile`, `formatRepoTree`) with zero external binary dependencies. |
| `effort-router` | `src/core/effort-router.js` | 12-factor reactive advisor for Claude Sonnet 5.5 tiers and Gemini Neon cognitive effort routing. |
| `fts` & `vault` | `src/storage/fts.js`, `vault.js` | Obsidian vault indexer, live `fs.watch` auto-indexing to SQLite FTS5 (`notes_fts`), and transient OneDrive lock recovery. |
| `chrome-extension` | `extension/` | Everyday Chrome profile extension: isolated worker window, dual provider lanes (`content.js` for Claude, `gemini-content.js` for Gemini), personal-tab `"Send to Antigravity"` capture modal (`handoff-ui.js`), zero-trace sidebar hygiene, and DOM send verification. |

## 4. Reverse Handoff Flow (Claude / Gemini Neon First → Antigravity) `[IMPLEMENTED & VERIFIED]`
```mermaid
flowchart LR
    Web["Personal Claude / Gemini Tab"] -->|"1. Click Send to Antigravity\n(Pick Ongoing vs New Project)"| Ext["handoff-ui.js + background.js"]
    Ext -->|"2. POST /api/handoff"| Brain["Local Daemon :4100\nSQLite inbound_handoffs + .agent-state/handoffs/"]
    Brain -->|"If New Project"| Scaf["scaffold.js creates Starter Files"]
    AG["Antigravity IDE"] -->|"3. brain.claim_handoff\n(Enforces WRONG_WORKSPACE_MISMATCH)"| Brain
    AG -->|"4. Mandatory Pre-Q&A Gate\nAsk User First"| User["User Approves Q&A"]
    User -->|"5. brain.run_handoff_qa\n(Same chatUrl OR auto-seeded persistent thread)"| Mode{"New or Ongoing?"}
    Mode -->|"Mode A: New Project"| NewQA["Clarify specs + hydrate Starter Files"]
    Mode -->|"Mode B: Ongoing Project"| OldQA["Feed live repo state + 6-point interrogation\n('Why better than existing? How to integrate?')"]
```

## 3. Consultation Performance & Hygiene Invariants
1. **Zero-Trace Sidebar Hygiene:**
   - Gemini chats default to Temporary Chat mode (`mode !== 'edit'`).
   - Claude ephemeral chats trigger context-menu deletion before navigating to `/new`.
2. **In-Flight Request Coalescing:**
   - Simultaneous identical questions share a single in-flight Promise (`inFlightRequests`) to prevent duplicate model prompts and quota consumption.
3. **Stable Pod Cache Keys:**
   - Cache keys ignore volatile continuity flags (`threadId`, `chatUrl`, `forceNewChat`, `continueChat`, `ephemeral`, `startTime`).
4. **Event-Driven Wakeup:**
   - In-process EventEmitter replaces SQLite polling loops during consultation waits, waking within <1ms of response delivery.
5. **Parallel Racing Fast-Path:**
   - When low latency is required, `parallel: true` races Claude Sonnet 5.5 and Gemini Neon concurrently via `Promise.any`.
