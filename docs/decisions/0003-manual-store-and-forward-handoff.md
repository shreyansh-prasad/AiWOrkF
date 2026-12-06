# 0003 — Manual Store-and-Forward Handoff (No Unsupported IDE Wake-Up)

**Status:** Accepted `[DECIDED]`

## Context
Neither Claude Web Free nor Antigravity Standalone IDE documents a supported mechanism for an external background service to automatically wake an idle IDE conversation or push prompts into an authenticated web session.

## Decision
Use an explicit **store-and-forward** queue in SQLite. Antigravity queues a consultation; the user manually triggers Claude to review/respond; the user manually returns to Antigravity and explicitly names the task/consultation (`"Process Brain task <ID>"`).

## Consequences
- No silent queue draining or background auto-execution when an IDE window opens.
- Honest scope boundary: semi-automated state & context handoff, manual turn switch.

## Revisit If
Antigravity releases an officially documented, ToS-compliant event trigger to resume IDE sessions safely.
