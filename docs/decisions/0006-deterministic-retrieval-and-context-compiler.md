# 0006 — Deterministic Retrieval First & Two-Stage Context Compiler

**Status:** Accepted `[DECIDED]`

## Context
Claude Free usage quotas are strict. Sending full histories wastes quota and degrades attention, yet adding local LLMs, Tree-sitter, and vector rerankers before measuring simple retrieval adds premature complexity on Windows.

## Decision
1. Implement a **two-stage Context Compiler** (`Search` metadata/snippets → selective heading-level `Fetch`) behind a replaceable **Retrieval Provider interface** (`Miyo` primary if verified in Phase 0; `SQLite FTS5` + Markdown/ripgrep fallback).
2. Configure dynamic token budgets per task type rather than hardcoding 1,800 tokens.
3. Use deterministic `git` + `ripgrep` + manifests for MVP code intelligence.
4. Defer Tree-sitter, RepoMap ranking, local embedding models (`Qwen3-Embedding`, `Nomic`), and rerankers until measured against a 30–50 question benchmark.

## Revisit If
Phase 5 benchmark results show keyword/FTS5 + Miyo missing critical context that embeddings/Tree-sitter measurably fix.
