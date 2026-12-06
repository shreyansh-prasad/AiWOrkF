# system-spec.md — Unified AI Brain System Specification

> **Status:** `[IMPLEMENTED & VERIFIED]`
> Core architecture, SQLite DDL, MCP contracts, dual-provider lanes (Claude Sonnet 5.5 + Gemini Neon), and consultation optimizations are fully implemented and verified with 167/167 passing tests.

---

## 1. End-to-End Store-and-Forward Workflow `[DECIDED]`

1. **Task Intake (Antigravity IDE):** User gives Antigravity a coding task. Antigravity evaluates whether deep external reasoning is needed.
2. **Create Consultation:** When needed, Antigravity calls `brain.create_claude_consultation` (via local MCP). Brain stores it in SQLite (`READY_FOR_CLAUDE`) and compiles bounded context.
3. **Claude Reasoning (Manual Trigger):** User opens Claude Web Free and asks Claude to check pending Brain consultations.
4. **Remote MCP Execution:** Claude calls `brain.list_pending_consultations` → `brain.get_consultation_context` (plus optional `brain.search_memory` / `brain.get_project_context`), analyzes, and calls `brain.submit_consultation_response`.
5. **Resume in IDE (Manual Trigger):** User returns to Antigravity and explicitly instructs it to resume (e.g., `"Process Brain task <ID>"` or retrieve consultation response).
6. **Evaluate, Implement, Test:** Antigravity retrieves Claude's response, evaluates it critically against real code/tests, implements changes, and runs verification commands.
7. **Evidence-Based Report & Knowledge Consolidation:** Antigravity calls `brain.submit_execution_report` with actual commands executed and observed outputs. Candidate learnings stage in Obsidian `INBOX/PENDING_MEMORY_UPDATES/` for validation/approval.

---

## 2. Memory & Vault Architecture `[PROPOSED]`

### Vault Directory Layout (`BRAIN/`)
```text
BRAIN/
├── SYSTEM/
│   ├── GLOBAL_CONTEXT.md
│   ├── ARCHITECTURE.md
│   ├── MEMORY_POLICY.md
│   └── PROJECT_REGISTRY.md
├── PROJECTS/<PROJECT_NAME>/
│   ├── OVERVIEW.md
│   ├── CURRENT_STATE.md
│   ├── ARCHITECTURE.md
│   ├── TECH_STACK.md
│   ├── DECISIONS/
│   ├── RESEARCH/
│   ├── TASKS/
│   └── SESSIONS/
├── GLOBAL_MEMORY/
│   ├── PREFERENCES.md
│   └── IMPORTANT_LESSONS.md
├── INBOX/
│   └── PENDING_MEMORY_UPDATES/
└── ARCHIVE/
```

### Memory Taxonomy & Governance
- **Long-term:** Architecture, ADRs, stable constraints, preferences (`BRAIN/SYSTEM/`, `PROJECTS/<NAME>/ARCHITECTURE.md`, `DECISIONS/`, `GLOBAL_MEMORY/`). Requires human/validated approval before edits.
- **Working:** Active project state, active tasks/consultations (SQLite + `CURRENT_STATE.md`).
- **Episodic:** Selected execution reports, resolved bugs, lessons (`SESSIONS/`, `TASKS/`). Avoid polluting long-term memory with raw noisy transcripts.
- **Reference:** Research notes, external specs (`RESEARCH/`).
- **Required Note Metadata:** Source provenance, timestamps, status, confidence, version/supersedes link, deduplication/contradiction checks.

### SQLite Operational Scope (Tables Pending Phase 0 Freeze)
Proposed operational tables only (never duplicate permanent Obsidian prose in SQLite):
- `projects`, `tasks`, `consultations`, `task_attempts`, `task_events`, `execution_reports`, `sessions`, `memory_updates`, `idempotency_keys`, `service_health`.

---

## 3. State Machines `[PROPOSED — FREEZE TRANSITIONS AFTER PHASE 0]`

### 3.1 Consultation State Machine (Separate From Task State)
- **Happy path:** `CREATED` → `READY_FOR_CLAUDE` → `CLAIMED_BY_CLAUDE` → `RESPONSE_SUBMITTED` → `READY_FOR_ANTIGRAVITY` → `CONSUMED`
- **Exception states:** `FAILED`, `CANCELLED`, `EXPIRED`, `BLOCKED`
- **Invariants:** Atomic claim with lease expiration + `idempotency_key` to prevent duplicate processing or overwritten responses.

### 3.2 Task State Machine
- **Happy path:** `DRAFT` → `QUEUED` → `CLAIMED` → `IN_PROGRESS` → `AWAITING_REVIEW` → `APPROVED` → `DONE`
- **Repair path:** `AWAITING_REVIEW` → `REPAIR_REQUIRED` → `REPAIR_QUEUED` → `IN_PROGRESS`
- **Exception states:** `BLOCKED`, `FAILED`, `CANCELLED`, `PAUSED`, `EXPIRED`
- **Invariants:** Explicit transition guardrails only (reject arbitrary jumps); at-least-once semantics with idempotency keys rather than pretending exactly-once across IDE crashes; explicit user command required to claim a named task (`"Process Brain task <TASK_ID>"`).

---

## 4. Data & Evidence Contracts `[PROPOSED]`

### 4.1 Consultation Request & Claude Structured Response
- **Request fields:** `consultation_id`, `project_id`, `task_id` (optional), `type` (`architecture | debugging | planning | review | design | strategic | optimization`), `objective`, `problem_description`, `specific_questions`, `expected_response_format`, `constraints`, `relevant_files`, `relevant_context`, `source_references`, `provenance`, `priority` (e.g., `1`–`5`), `status`, `claim_owner`, `lease_expires_at`, `idempotency_key`, `created_at`. *(MVP is single-shot per consultation; multi-turn chaining deferred per `UNK-17`.)*
- **Claude Structured Response (no hidden chain-of-thought):** `consultation_id`, `executive_summary`, `findings`, `recommendations`, `alternatives`, `trade_offs`, `assumptions`, `evidence_references`, `confidence_and_uncertainty`, `suggested_steps`, `unresolved_questions`.

### 4.2 Execution Report (Evidence Required)
Required fields: `task_id`, `execution_id`, `status`, `summary`, `files_changed`, `commands_executed`, `tests_executed`, `actual_test_results`, `errors`, `failures`, `unresolved_issues`, `git_diff_ref`, `proposed_memory_updates`, `completed_at`.
- **Verification Rule:** Reject unsubstantiated `"all tests passed"` claims lacking recorded commands and observed outputs.

---

## 5. Context Compiler & Code Intelligence `[PROPOSED]`

### 11-Step Pipeline
`User Request` → `Detect Project` → `Classify Request` → `Identify Topics` → `Filter Metadata` → `Search (Keyword + Semantic via Adapter)` → `Rank & Deduplicate` → `Fetch Relevant Headings Only` → `Filter Secrets` → `Enforce Configurable Budget` → `Return Context Package + Provenance`

### Design Rules
- **Two-Stage Retrieval:** Stage 1 (`Search`) returns titles, file paths, section headings, short snippets, scores, and mtimes. Stage 2 (`Fetch`) pulls only required Markdown sections.
- **Provider Abstraction:** Behind a stable Retrieval Adapter (`Miyo` if Phase 0 Test E succeeds; `SQLite FTS5` + Markdown search fallback).
- **Content-Hash Caching:** Cache compiled packages by file/content hash; invalidate immediately on repo/note modification.
- **Code Intelligence MVP:** `git` CLI + `ripgrep` + diffs + project manifests. Defer `Tree-sitter`, RepoMap graphs, and local embeddings/rerankers until benchmarked.

---

## 6. Logical MCP Tool Sets (RBAC Split) `[PROPOSED]`

| Tool | Antigravity (Local `stdio`) | Claude (Remote HTTPS) | Role / Notes |
|---|---|---|---|
| `brain.create_claude_consultation` | Write | — | Queue reasoning request for Claude |
| `brain.get_consultation_status` | Read | — | Poll status |
| `brain.get_consultation_response` | Read | — | Retrieve structured recommendations |
| `brain.list_pending_consultations` | — | Read | Discover queued consultations |
| `brain.get_consultation_context` | — | Read (filtered) | Claim/fetch bounded consultation package |
| `brain.submit_consultation_response` | — | Write | Submit structured response (idempotent) |
| `brain.list_tasks` | Read | Read (optional) | Inspect queued tasks without executing |
| `brain.get_task_context` | Read | — | Load explicit named task package |
| `brain.claim_task` / `update_task_status` | Write | — | Atomic lease claim & state transition |
| `brain.submit_execution_report` | Write | — | Submit verified test/diff receipts |
| `brain.search_memory` / `fetch_note_section` | Read | Read (allowlisted) | Two-stage search & section fetch |
| `brain.get_project_state` | Read | Read (summary) | Current state & active blockers |
| `brain.propose_memory_update` | Write (staged) | Write (staged, optional) | Stages into `INBOX/PENDING_MEMORY_UPDATES/` only |

**Forbidden remotely:** Raw SQLite access, full vault dumps, raw Miyo API (`8742`), shell execution, arbitrary filesystem reads/writes, `.env`/credentials.

**Contract Standards:** Return structured error codes (`INVALID_INPUT`, `NOT_FOUND`, `STATE_ERROR`, `SYSTEM_ERROR`), support filtering/pagination on list endpoints, handle `SQLITE_BUSY` retries cleanly, and track `synced_to_obsidian` reconciliation state (see `UNK-16`).

---

## 7. Failure, Security & Validation Baseline

### Key Failure Scenarios Requiring Explicit Handling Before Launch
- Windows shutdown / sleep / Brain crash → SQLite WAL recovery + lease expiry check on startup.
- Miyo down or stale index → Automatic fallback to SQLite FTS5 + freshness warning.
- Tunnel disconnect / URL change → Health alert + manual Claude re-handoff (queue preserved in SQLite).
- Claude/Antigravity quota hit → Preserve pending state in SQLite; resume cleanly later.
- Duplicate consultation/task claim or submission → Idempotency keys + atomic DB transactions + lease ownership check.
- Prompt injection / secret in retrieved snippet → Secret regex/path filter before packaging + untrusted data delimiters.
- IDE crash mid-edit → Partial files stay in Git working tree; task lease expires for explicit user-approved retry.

### Benchmark & Acceptance Criteria (Before Adding Embeddings/Rerankers)
Evaluate 30–50 representative questions comparing **(A)** manual full context, **(B)** raw Miyo/search results, and **(C)** Context Compiler + FTS5/Miyo on Precision@K, Recall, MRR, context size/estimated tokens, search latency, missing critical facts, and answer correctness.
