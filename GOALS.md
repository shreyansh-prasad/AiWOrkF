# GOALS.md — Project Goals & Milestone Deliverables

**Project:** Unified Local-First AI Brain (`ai-brain` / `bk`)  
**Core Goal:** Build a rock-solid, zero-spend, local-first control plane connecting **Google Antigravity Standalone IDE** (Primary Agent) with **Claude Web Free (Sonnet 5.5)** and **Gemini Web Free (Neon 1M Context)** (Delegated Reasoning Specialists) via an automated, zero-trace Chrome Extension bridge, SQLite operational state, and Obsidian canonical memory.

---

## 1. High-Level Project Goals

1. **Dual-Model Autonomous Synergy:**
   - Antigravity IDE handles task intake, terminal execution, TDD, debugging, and git commits.
   - Claude Sonnet 5.5 handles surgical root-cause analysis, first-principles architecture, and security reviews.
   - Gemini Neon handles huge context ingestion (>150K tokens, full repo pack), multi-file dependency tracing, and broad refactoring plans.

2. **Zero-Spend, Everyday Profile Integration:**
   - Utilize existing Web Free tiers without paid API keys.
   - Run automation inside an isolated worker window in the user's primary Everyday Chrome profile, completely preserving personal tabs and browsing safety.

3. **Zero-Trace Sidebar & Context Hygiene:**
   - Zero chat clutter in personal Claude or Gemini sidebars (automatic Temporary Chat in Gemini; automatic task chat deletion in Claude).
   - In-flight request coalescing and stable Pod Cache keys to eliminate duplicate queries and avoid quota waste.

4. **Multi-Agent Governance Grounding (Starter Files):**
   - Provide an unambiguous, self-bootstrapping bundle of **starter files** so any LLM (Antigravity, Claude, Gemini, Cursor, Copilot) immediately understands the whole system without hallucinating or starting from an arbitrary codebase location.

---

## 2. Active Milestone Status

| Milestone | Objective | Status | Verification |
|---|---|---|---|
| **Phase 0–5: Core MVP** | SQLite schema, stdio MCP, remote HTTP MCP, E2E store-and-forward | ✅ Complete | 48/48 tests |
| **Slice 1: Zero-Touch Boot** | `wx` lock, log rotation, Windows startup `.vbs` | ✅ Complete | 7/7 tests |
| **Slice 2: Account Pool & Failover** | Multi-account pool, ClaudeSwitch rotation on limits | ✅ Complete | 7/7 tests |
| **Slice 3: Clarification Tools** | `brain.reply_consultation`, thread binding, multi-hop repo triage | ✅ Complete | 3/3 tests |
| **Slice 4: Token Optimization** | Pod Cache zero-token replay, canonical envelopes, `<edit>` validator | ✅ Complete | 13/13 tests |
| **Slice 5: 12-Factor Reactive Advisor** | Sonnet 5.5 effort tiers & Gemini Neon routing | ✅ Complete | 10/10 tests |
| **Slice 6: Live Obsidian FTS5** | Live `fs.watch` note indexing, OneDrive lock recovery, reconciler | ✅ Complete | 5/5 tests |
| **Optimization & Parallel Pipeline** | Stable Pod Cache keys, in-flight dedup, zero-trace hygiene, EventEmitter, parallel racing | ✅ Complete | 167/167 tests |
| **Reverse Handoff Pipeline (ADR 0011)** | Claude/Neon-first capture pill, `WRONG_WORKSPACE_MISMATCH`, Pre-Q&A gate, Mode A/B | ✅ Complete | 18/18 tests |
| **Quota-Aware Adaptive Routing (ADR 0012)** | 5-zone headroom policy, `GET/POST /api/quota`, `brain.get_quota`, `--quota`/`--force-effort`, ClaudeSwitch rotation & Gemini `Neon -> Fast` | ✅ Complete | 203/203 tests |

---

## 3. Reference Links
- High-level control flow & system map: [`ARCHITECTURE.md`](file:///C:/Projects/bk/ARCHITECTURE.md)
- Non-goals & security limits: [`BOUNDARIES.md`](file:///C:/Projects/bk/BOUNDARIES.md)
- Root operating rules & file governance: [`AGENTS.md`](file:///C:/Projects/bk/AGENTS.md)
- Detailed task breakdown: [`specs/tasks.md`](file:///C:/Projects/bk/specs/tasks.md)
- Detailed system specification: [`specs/system-spec.md`](file:///C:/Projects/bk/specs/system-spec.md)
- Active session state & immediate next actions: [`.agent-state/HANDOFF.md`](file:///C:/Projects/bk/.agent-state/HANDOFF.md)
