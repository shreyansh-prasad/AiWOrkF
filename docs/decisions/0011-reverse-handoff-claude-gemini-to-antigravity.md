# ADR 0011: Reverse Handoff Pipeline (Claude Web / Gemini Neon First → Antigravity)

**Date:** 2026-11-30
**Status:** Accepted

## Context
Previously, Antigravity IDE was always the entry point (Forward Mode: Antigravity → Claude / Gemini Neon → Antigravity). Users often begin deep architectural brainstorming directly in Chrome inside Claude Web or Gemini Neon and then want to hand that entire conversation off to Antigravity for execution — without risking:
1. Context merging into the wrong project or directory on disk.
2. Losing turns when starting inside Incognito / Temporary chats.
3. Unsupervised follow-up Q&A rounds running without user consent.

## Decisions
1. **1-Click Browser Capture + Project Popover (`extension/handoff-ui.js`, `content.js`, `gemini-content.js`):**
   - Personal Claude/Gemini tabs render a floating `"Send to Antigravity"` pill (plus Popup button fallback) via shared `extension/handoff-ui.js`.
   - Clicking opens a Project Binding modal populated from `GET /api/projects` (SQLite `projects` + `C:\Projects\*`), switching explicitly between **Ongoing Project** (exact directory) and **Brand New Project** (slug → creates folder & scaffolds Starter Files).
2. **Two-Layer Lossless Persistence & Hard Workspace Guardrail (`src/core/reverse-handoff.js`):**
   - `POST /api/handoff` records 100% of verbatim conversation turns into SQLite `inbound_handoffs` AND writes an isolated artifact `<targetWorkspace>/.agent-state/handoffs/<handoffId>.md`.
   - `assertWorkspaceMatch` enforces normalized Windows path equality across `brain.claim_handoff`, `brain.run_handoff_qa`, and `brain.hydrate_starter_files`, immediately rejecting wrong-folder execution with `WRONG_WORKSPACE_MISMATCH`.
3. **Mandatory Pre-Q&A Confirmation Gate & Two Modes (`src/mcp/antigravity-server.js`):**
   - `brain.claim_handoff` returns the planned Q&A focus and requires Antigravity to ask the user first before calling `brain.run_handoff_qa`. `brain.run_handoff_qa` hard-fails (`USER_APPROVAL_REQUIRED`) unless `userApproved === true`.
   - **Mode A (Brand New Project):** Resumes exact `chatUrl` (or auto-seeds a persistent thread if source was Incognito/Temporary) to clarify remaining requirements and generate project-tailored **Starter Files** via `brain.hydrate_starter_files`.
   - **Mode B (Ongoing Existing Project):** Injects live repo state (`buildLiveRepoSnapshot`) back into the same thread and cross-examines the proposal (*why this approach, why better than existing implementation, why change, migration/integration plan*).

## Consequences
- Zero-loss reverse entry workflow starting in Chrome (`claude.ai` or `gemini.google.com`) and landing safely in Antigravity IDE.
- Impossible to cross-contaminate or merge context into an unintended workspace folder.
- Existing forward consultation paths remain 100% unchanged and tested.
