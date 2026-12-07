# ADR 0013: Sweet-Spot Policy for Persistent vs. Ephemeral (Claude Incognito / Gemini Temporary) Chats

**Status:** Accepted  
**Date:** 2026-12-07  
**Consulted:** Claude Sonnet 5.5 + Gemini Neon (dual live consultation)

## Context

Always using persistent chats floods Claude sidebar History / `"Antigravity"` group and Gemini History with smoke probes, stateless one-off lookups, blind reviews, and parallel race branches—creating retrieval noise, sidebar bloat, and false Workspace Thread Reuse collisions. Conversely, always using Incognito/Temporary chats destroys multi-turn continuity, prevents Antigravity group tracking (`LOCK-001`), blocks cross-session resumption (`--resume`), and makes complex repository debugging non-auditable.

Additionally, provider "Incognito" / "Temporary" modes do not train models, but remain unlisted server-side for retention windows (~30–60 days). True secrets or sensitive inputs therefore require a **fail-closed guarantee** that never falls back to a history-saved chat if Incognito/Temporary toggle fails in the DOM.

## Decision

Introduce a deterministic first-match priority classifier `classifyEphemeralPolicy()` (`P0..P10`) in `src/storage/threads.js` executed at the top of `decideChatLifecycle()`:

| Priority | Rule Condition | Mode | Reason Code | Behavior |
|---|---|---|---|---|
| **P0** | Explicit `resumeConsultationId` or `chatUrl` | Persistent | `explicit_resume` | Resumes existing persistent chat (unless parent was un-reopenable ephemeral -> `auto_seed_after_ephemeral`) |
| **P1a** | Conflicting `ephemeral=true` and `persist=true` (or `sensitive` + `persist`) | Error (`400`) | `LIFECYCLE_CONFLICT` | Rejects ambiguous request loudly |
| **P1b** | `sensitive=true` or `.env` / secret-bearing paths / sensitive tokens | **Ephemeral (Fail-Closed)** | `sensitive_guard` | Forces Incognito/Temporary; browser extension aborts permanently if Incognito/Temporary toggle cannot be verified |
| **P2** | Explicit `ephemeral` (`true`/`false`) | Explicit | `explicit_ephemeral` / `explicit_persist` | Honors caller override |
| **P3** | Explicit `persist=true` | Persistent | `explicit_persist` | Saves in Claude Antigravity group / Gemini History |
| **P4** | Smoke probe (`isSmokePrompt`) without explicit session/task ID | **Ephemeral** | `smoke_check` | Auto-cleans up tab after reply |
| **P5** | Parallel race (`parallel: true`) or hypothesis fan-out (`parallelHypotheses: true`) | **Ephemeral** | `fanout_branch` | Prevents speculative branches from polluting history |
| **P6** | `role === 'verifier'` or `mode === 'review'` | Split | `gated_verifier` / `adhoc_blind_review` | Persistent isolated thread when `sessionKey`/`taskId` is bound (`LOCK-003` `role_independence`); Ephemeral for ad-hoc blind reviews |
| **P7** | `mode === 'edit'` or `mode === 'propose'` | **Persistent** | `continuity_mode` | Keeps multi-turn repair and patch continuity |
| **P8** | `sessionKey` / `taskId` / `threadId`, active workspace thread (`!forceNewChat`), or concrete code grounding (`files`, `filesTouched > 0`, `fullRepo`, `includeTree`, code path regex) | **Persistent** | `workspace_grounded` | Workspace `repoRoot` path alone does NOT trigger persistence |
| **P9** | Everything else (general explanations, syntax Q&A, stateless one-offs) | **Ephemeral** | `stateless_oneoff` | Zero sidebar/history bloat; `threadId: null` so active workspace threads are never retired or overwritten |

### Key Safeguards
1. **Zero Workspace Thread Pollution:** When `policy.ephemeral === true`, `decideChatLifecycle()` returns `threadId: null` before inspecting/retiring `chat_threads`, and `persistSuccessMetadata()` skips `recordThreadTurn()`.
2. **Orchestrator Default Pass-Through:** `runTask`, `consultDual`, and `runInteractiveDialogue` pass `ephemeral: undefined` unless explicitly overridden, forward `sensitive`, `parallel`, `files`, and skip `resumeConsultationId` (auto-seeding `[Prior response]` into a fresh persistent chat) if Turn 1 ran ephemerally.
3. **Extension Fail-Closed & Cleanup Ack:** `extension/content.js` and `extension/gemini-content.js` abort with `errorClass: 'permanent'` on `sensitive` tasks if Incognito / Temporary chat cannot be activated; `extension/background.js` runs `CLEANUP_EPHEMERAL` only after `/api/respond` confirms `success !== false`.

## Revisit Criteria

Revisit this threshold mapping only if Chrome / Claude / Gemini eliminate Incognito / Temporary toggles or expose API-level retention controls.
