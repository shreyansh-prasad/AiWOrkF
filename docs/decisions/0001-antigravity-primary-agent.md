# 0001 — Antigravity IDE as Primary Agent, Claude as Delegated Consultant

**Status:** Accepted `[DECIDED]` (supersedes earlier Claude-first orchestration drafts)

## Context
Earlier design drafts treated Claude Web as the entry point that created coding tasks for Antigravity IDE. That inverted real coding workflows because code, terminal tests, diffs, and execution context live inside the IDE.

## Decision
**Google Antigravity Standalone IDE** is the Primary Agent. **Claude Web Free** is an external delegated reasoning specialist consulted on demand via the Brain's consultation queue. Antigravity independently evaluates Claude's recommendations against local code and tests rather than executing blindly.

## Rejected Alternatives
- **Claude-first orchestrator:** Forces unnecessary context transfers for simple coding tasks and treats the IDE as a passive executor.
- **Antigravity CLI replacement:** Rejected because the user uses the standalone desktop IDE, whose hooks/MCP behavior differ from CLI.

## Revisit If
Antigravity IDE proves unable to reliably initiate local MCP consultations in Phase 0 testing.
