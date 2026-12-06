---
name: prompt-engineering
description: >-
  Research-backed prompt and context engineering playbook for delegating tasks to peer LLMs
  (Claude, Gemini Neon, subagents) inside AI Brain (bk). Enforces TaskSpec translation,
  anti-verbatim guards, and model-aware Claude XML vs Gemini Neon Markdown formatting.
---

# Prompt & Context Engineering Playbook (`bk`)

## 1. Golden Law: Zero Verbatim User-Prompt Forwarding
Never forward raw conversational user input (`"fix that"`, `"you sometimes..."`, `@[Quote]`, typos) directly into `ask.js`, `consultDual`, `run_task`, or MCP consultations. Always compile a `TaskSpec` via `compilePeerPrompt()` in [`src/core/prompt-compiler.js`](file:///C:/Projects/bk/src/core/prompt-compiler.js) first:
1. **Resolve Deixis:** Replace `"this/that/it/before"` with verified repo file paths, symbols, or consultation IDs (or ask the user via clarification gate if ambiguous — never guess).
2. **Shift Voice:** Convert second-person IDE complaints into crisp third-person/imperative task specs addressed to the peer model.
3. **Preserve Fidelity:** Keep every number, identifier, path, and negation intact. Place exact user phrases only inside `<user_quote>` / quoted evidence spans.
4. **Strip Noise:** Drop politeness fluff, personas, and CoT clichés (`"think step by step"`).

## 2. Empirical Model Contracts
- **Claude Sonnet 5.5 (`provider: 'claude'`):**
  - Pure XML hierarchy (`<consultation>`, `<context>`, `<files>`, `<evidence>`, `<task>`, `<output_contract>`, `<constraints>`).
  - Put `<files>`/`<context>` BEFORE `<task>` (*Lost in the Middle*, Liu 2023; Anthropic long-context studies).
  - Frame constraints positively with a 1-sentence *"why"* rationale; avoid uppercase `MUST` / `NEVER` / `CRITICAL`.
- **Gemini Neon (`provider: 'gemini'`):**
  - Single format ONLY: pure Markdown (`# Context`, `# Reference Files`, `# Task`, `# Deliverable`, `# Constraints`) — do not mix XML tags and Markdown headings.
  - Data first -> `"Based on the context above:"` anchor -> concise `# Task` & `# Deliverable` -> negative/formatting/length `# Constraints` **LAST**.
  - Omit `"think step by step"` and roleplay personas (*Wharton Prompting Science 1 & 2*, 2025; *Google Gemini Thinking Guide*).
  - Supply explicit halting predicates and bounded scope so reasoning doesn't trigger overthinking loops or runaway edits; verify cross-format invariant parity when translating the same `TaskSpec` across Claude XML and Gemini Markdown.

## 4. Chat Lifecycle Policy (`SAME` vs `NEW` vs `EPHEMERAL`)
- **EPHEMERAL (default for stateless `analysis` & `consultDual`):** Omit `--session` so one-off questions use Temporary (Gemini) / Incognito (Claude) chat with zero sidebar flood.
- **SAME:** Always pass a stable `--session=<topic_slug>` (or `--resume=<id>`) for follow-up steps of the same task (`< 12 turns`, `< 30 min` idle).
- **NEW (grouped persistent):** Start fresh via `--new` / new `--session` or `--mode=edit|propose` when shifting topic, changing mode, or hitting turn/idle Context Rot limits.

## 3. Automated Compiler Gates (`src/core/prompt-compiler.js`)
Always route peer prompts through `compilePeerPrompt()` + `lintPeerPrompt()`:
- Blocks contiguous `>= 8`-token conversational overlap with `rawUserUtterance` outside whitelisted paths/code spans.
- Blocks IDE-directed complaints / unresolved deictics (`"you are not"`, `"do this"`, `"fix that too"`).
- Enforces model-specific syntax hygiene (no `"think step by step"` on reasoning models, no mixed delimiters on Gemini, no shouting `MUST`/`NEVER` on Claude).
