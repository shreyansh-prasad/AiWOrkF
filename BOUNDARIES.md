# BOUNDARIES.md — Non-Goals, Security & Compliance Guardrails

## 1. Cost & Resource Boundaries `[DECIDED]`
- **Zero mandatory spend:** No paid Anthropic API keys, no Claude Pro subscription requirement, no paid hosted vector DBs, no paid CAPTCHA solvers, no paid cloud hosting.
- **Explicitly track free-tier limits:** Account for Claude Web Free message/length quotas, Gemini Neon rate limits, and everyday browsing isolation.

## 2. Browser Bridge & Account Safety Boundaries `[DECIDED]`
- **Everyday Profile Isolation:** The Chrome Extension runs inside an isolated dedicated worker window (`workerWindowId`) that does not interfere with the user's personal active tabs.
- **Personal Tab Safety Gate:** When the user is active in Claude or Gemini in their personal tabs (`isUserBusyInPersonalTab`), the background extension pauses automated claims to prevent disrupting personal browsing.
- **Zero-Trace Sidebar Hygiene:**
  - Ephemeral analysis chats in Claude and Gemini must NOT accumulate in the sidebar or clutter personal history.
  - Sidebar deletion in Claude is strictly scoped to `[bk]` or ephemeral task chats; it must never touch or delete the user's personal conversations.
  - Gemini non-edit queries must activate Temporary Chat by default.
- **Browser DOM Send Verification:**
  - Both Claude (`content.js`) and Gemini (`gemini-content.js`) must verify that the prompt editor becomes empty after clicking Send.
  - If the prompt remains in the editor after a click, a synthetic Enter key fallback must be dispatched before failing, preventing hung consultations.

## 3. Explicit Architecture & Storage Boundaries
- **Instance-Scoped Dedup:** In-flight request deduplication (`inFlightRequests`) and query caching (`recentQueryCache`) are server-instance scoped. They must never leak across separate test server instances.
- **Pod Cache Key Purity:** `computeStableCacheKey` strictly excludes volatile per-request flags (`threadId`, `chatUrl`, `forceNewChat`, `continueChat`, `ephemeral`, `startTime`). It must only hash deterministic semantic inputs (`question`, `provider`, `mode`, `reasoningEffort`, `modelPreference`).
- **No External Binary Requirement:** Codebase exploration uses pure Node.js (`searchRepoText` in `src/core/repo-explorer.js`). It must never crash or fail when `rg.exe` (ripgrep) is missing on Windows.
- **Single-Provider Default:** `consultDual` in `src/core/orchestrator.js` defaults to `dual: false` (single designated provider) unless the caller explicitly enables dual consultation.
- **Parallel Race Fast-Path:** When `parallel: true` is enabled, `runTask` uses `Promise.any` to take the first successful response. Slower or failing responses are cleanly ignored without corrupting state.
- **No Raw Source Code in Obsidian:** Code lives in Git; Obsidian stores architecture, decisions, research, and lessons.
- **Anti-Wrong-Folder Handoff Guard:** Reverse handoffs from Chrome (`inbound_handoffs`) are strictly locked to `target_workspace`. Calling `brain.claim_handoff`, `brain.run_handoff_qa`, or `brain.hydrate_starter_files` from another folder throws `WRONG_WORKSPACE_MISMATCH`.
- **Mandatory Pre-Q&A User Gate:** `brain.run_handoff_qa` hard-blocks (`USER_APPROVAL_REQUIRED`) unless `userApproved: true` after Antigravity asks the user first with the planned Q&A questions.

## 4. Security, Secret & Trust Boundaries
- **RBAC Tool Separation:**
  - *Claude / Gemini Remote MCP:* Read filtered context, list/read pending consultations, read limited project metadata, submit consultation responses. **Zero shell, Git write, SQLite raw access, or arbitrary filesystem access.**
  - *Antigravity Local MCP:* Manage approved workspace tasks, consultations, execution reports, memory search, and propose memory updates.
- **Hard Secret Exclusion:** Block `.env`, API keys, SSH private keys, browser profiles, cookies, password stores, and credential files from indexing, retrieval, context packages, and execution reports via path allowlists + secret scanning.
- **Prompt Injection Defense:** Treat retrieved Obsidian notes, source code, and external docs strictly as **untrusted reference data**, separated via clear delimiters from system/task instructions.
- **Human Approval Gates:** Require explicit user approval before deleting canonical memory, overwriting canonical architecture docs, running destructive Git commands, modifying security configs, or exposing public endpoints.
