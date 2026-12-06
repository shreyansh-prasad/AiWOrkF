# Image & Visual Context Protocol

## 1. Purpose & Overview
This file and `.context/images/` serve as the permanent repository home for all visual context: UI mockups, architectural diagrams, wireframes, flowcharts, and browser bridge screenshots.

## 2. Ephemeral Brain Images vs. Permanent Repo Context
- **Ephemeral Brain Images:** Uploads in Antigravity chat are cached in `<appDataDir>/brain/<conversation-id>/.user_uploaded/`. These are session-ephemeral.
- **Permanent Repo Storage:** All 18 user-provided architectural, UI, and browser automation assets are copied into `.context/images/` and fully indexed below to prevent any AI agent from hallucinating visual layouts or system designs.

## 3. Visual Assets Index
| Image File | Description | Source / Origin | Status | Linked Spec / Task |
|---|---|---|---|---|
| `.context/images/media_1794471187168_eed0dd2e.png` | High-level system architecture and Antigravity-to-Claude control loop | User Upload | [VERIFIED] | `specs/system-spec.md` |
| `.context/images/media_1794578518150_7139c099.jpg` | Obsidian vault canonical storage and task intake wireframe | User Upload | [VERIFIED] | `ARCHITECTURE.md` |
| `.context/images/media_1794578533657_dbe2989f.png` | Store-and-forward SQLite queue & lease claim state machine | User Upload | [VERIFIED] | `src/core/state-machines.js` |
| `.context/images/media_1794578833569_d8c95674.png` | Antigravity IDE Primary Agent loop & terminal execution pipeline | User Upload | [VERIFIED] | `AGENTS.md` |
| `.context/images/media_1794581672324_ac5b0dd9.png` | Remote MCP Streamable HTTP protocol handshake & Tailscale routing | User Upload | [VERIFIED] | `src/mcp/remote-server.js` |
| `.context/images/media_1795267077091_d05eb26a.png` | Chrome Extension Everyday profile architecture & worker tab management | User Upload | [VERIFIED] | `extension/background.js` |
| `.context/images/media_1795267415742_35d110ca.png` | Consultation response delivery format & `<result>` XML tag parser | User Upload | [VERIFIED] | `src/core/edit-validator.js` |
| `.context/images/media_1795272475079_3ce986fa.png` | Claude.ai web interface, ProseMirror editor DOM & Send button state | User Upload | [VERIFIED] | `extension/content.js` |
| `.context/images/media_1795272489297_ec9ad3a0.png` | Gemini web interface, Quill prompt editor DOM & Neon 1M model picker | User Upload | [VERIFIED] | `extension/gemini-content.js` |
| `.context/images/media_1795272502151_5b0c46a7.png` | Cognitive effort tier selector & 12-factor rubric UI | User Upload | [VERIFIED] | `src/core/effort-router.js` |
| `.context/images/media_1795273717298_d7506082.png` | AI Brain Bridge Chrome Extension status popup & connected WebSocket hub | User Upload | [VERIFIED] | `extension/popup.html` |
| `.context/images/media_1795273765278_d12be83b.png` | Dual provider lane monitoring dashboard (Claude Sonnet 5.5 + Gemini Neon) | User Upload | [VERIFIED] | `src/cli/status.js` |
| `.context/images/media_1795273781990_a39413a7.png` | Claude.ai Radix context menu & `[Antigravity]` custom folder grouping | User Upload | [VERIFIED] | `extension/content.js` |
| `.context/images/media_1795275178810_b965f1ce.png` | Ephemeral chat cleanup trigger & zero-trace sidebar hygiene | User Upload | [VERIFIED] | `src/storage/threads.js` |
| `.context/images/media_1795329963752_fdfb4db0.jpg` | Complete store-and-forward SQLite lifecycle & lease token fencing | User Upload | [VERIFIED] | `tests/e2e-store-and-forward.test.js` |
| `.context/images/media_1795430137110_62a191d4.png` | Interactive clarification parser, auto-resolution hops & user park | User Upload | [VERIFIED] | `src/core/clarification.js` |
| `.context/images/media_1795434121434_2fea7d94.png` | Consultation latency timeline, streaming watcher & quiet period check | User Upload | [VERIFIED] | `src/mcp/remote-server.js` |
| `.context/images/media_1795435353187_580f47b9.png` | Gemini Neon Thinking output flush & "Answer now" button fallback | User Upload | [VERIFIED] | `extension/gemini-content.js` |

## 4. Usage Rules for AI Agents
- **When to Use:** Read this index and inspect target images in `.context/images/` whenever designing or updating browser automation DOM selectors, UI components, state machines, or workflow diagrams.
- **Zero Hallucination:** Every image is empirically backed by real UI / architecture captures from the live system.
