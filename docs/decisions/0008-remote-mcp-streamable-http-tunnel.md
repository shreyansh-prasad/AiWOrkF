# ADR 0008 — Remote MCP Transport: Streamable HTTP over HTTPS Tunnel

**Date:** 2026-11-12
**Status:** ACCEPTED
**Supersedes:** None

## Context

P0-TEST-F (Claude Web Free Connector UI inspection) confirmed:
- Claude Web Free accepts custom MCP connectors via a simple dialog with two fields: `Name` and `MCP server URL`.
- The example URL format is `https://mcp.example.com/mcp`.
- No OAuth 2.1 flow or header injection UI was present in the initial dialog.

## Decision

The Brain's remote MCP server **MUST** expose a **Streamable HTTP** endpoint over **HTTPS** (not `stdio` and not WebSocket). The public HTTPS URL is provided by a local-to-public tunnel:
- **Primary:** Cloudflare Tunnel (`cloudflared`) — zero port restrictions, stable subdomain, free tier.
- **Fallback:** Tailscale Funnel (restricted to ports 443/8443/10000, requires admin node config).

Authentication: Since no header injection UI was visible, the Brain will embed a secret token as a path segment or query parameter (e.g. `/mcp?token=<BRAIN_SECRET>`) validated server-side. If a next-screen auth header option appears on Continue, that is preferred.

## Consequences

- Phase 3 builds an HTTP/SSE Streamable MCP server in Node.js (not `stdio`-only).
- The tunnel client runs as a background process managed by the Brain daemon.
- The HTTPS URL registered in Claude's Connectors UI must be updated whenever the tunnel restarts with a new subdomain (use a named Cloudflare Tunnel with a fixed subdomain to avoid this).
