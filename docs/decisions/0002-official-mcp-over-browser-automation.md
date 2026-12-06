# 0002 — Official Custom Remote MCP Over Browser Automation

**Status:** Accepted `[DECIDED]` (pending Phase 0 connector verification on user account)

## Context
The user wants to leverage Claude Web Free (`claude.ai`) without paying for an Anthropic API key or Claude Pro. Initially, headless browser automation (`puppeteer-extra-plugin-stealth`) was explored.

## Decision
Use Claude's **official custom remote MCP connector** exposed over an authenticated HTTPS endpoint (Tailscale Funnel or Cloudflare Tunnel candidate), with **Claude Desktop local MCP** noted as a zero-tunnel alternative if preferred. Browser automation, cookie/session extraction, and CAPTCHA bypassing are permanently rejected.

## Rationale & Rejected Alternatives
- **Puppeteer/Playwright DOM scraping:** Rejected both for Terms of Service violations (account ban risk) and technical fragility—`claude.ai` is a dynamic React SPA where selectors break frequently, sessions/CF cookies expire, and CAPTCHAs interrupt unattended runs (assessed as high maintenance / low reliability).
- **Paid Anthropic API / OpenRouter:** Rejected per strict zero-mandatory-spend requirement.

## Revisit If
Phase 0 Test F proves the user's Free account blocks custom remote MCP connectors (or write tools). Fallback: build Brain + Antigravity first (with native models / Claude Desktop local check) rather than reintroducing browser scraping.
