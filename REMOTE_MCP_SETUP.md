# Remote MCP Server Setup Guide

This guide walks through setting up the Remote MCP server for Claude Web Free access.

## Architecture Overview

```
Claude Web Free (Browser)
    ↓ HTTPS (via Cloudflare Tunnel)
Local Remote MCP Server (127.0.0.1:4100)
    ↓ Strict RBAC Filter
SQLite Database + Obsidian Vault
```

## Security Model

**RBAC Restrictions:**

- ✅ **Allowed:** `list_pending_consultations`, `get_consultation_context`, `submit_consultation_response`, `search_memory` (read-only)
- ❌ **Blocked:** `claim_task`, `submit_execution_report`, `fetch_note_section`, `list_tasks`, all shell/filesystem/DB access

**Authentication:**

- Bearer token authentication (SHA-256 hashed)
- Rate limiting: 60 requests per minute per client
- CORS enabled for Claude Web access

## Setup Steps

### 1. Generate Authentication Token

```powershell
npm run setup-token
```

**Save the output securely:**

- Token (64 hex chars) → Configure in Claude Web Free Connector
- Hash → Set as `MCP_TOKEN_HASH` environment variable

### 2. Start Local Server

**With authentication (recommended):**

```powershell
$env:MCP_TOKEN_HASH="<hash-from-setup-token>"
npm run start:remote
```

**Without authentication (local testing only):**

```powershell
npm run start:remote
```

Server will listen on `http://127.0.0.1:4100`.

### 3. Expose Server to Internet (Automated ngrok Tunnel)

Run the automated tunnel command:

```powershell
npm run tunnel
```

---

### 4. Configure Claude Web Free Connector

1. Go to `claude.ai` → Click your profile → **Settings** → **Connectors**
2. Click **"Add custom connector"**
3. In the dialog:
   - **Name:** `AI Brain`
   - **MCP server URL:** Paste your tunnel URL (e.g. `https://roping-rival-supper.ngrok-free.dev`)
4. Click **Continue**
5. On the **Authentication** page:
   - Select **No sign-in**
6. On the **Request headers** page:
   - **Leave empty** (no custom headers required)
7. Click **Add**!

### 5. Test Connection

In Claude Web Free chat:

```
Use the AI Brain connector to list pending consultations
```

Claude should be able to call `brain.list_pending_consultations` and see any consultations created by Antigravity.

## Usage Workflow

### From Antigravity (Primary Agent):

1. **Create consultation:**
   ```javascript
   brain.create_claude_consultation({
     title: "Architecture Review",
     question: "How should we structure the authentication layer?",
     taskId: "task_123",
   });
   ```

### From Claude Web Free (Consultant):

2. **List pending:**

   ```
   Use AI Brain to list pending consultations
   ```

3. **Get context:**

   ```
   Use AI Brain to get context for consultation consult_xyz_123
   ```

4. **Submit response:**
   ```
   Use AI Brain to submit response for consult_xyz_123 with my analysis: [detailed response]
   ```

### Back in Antigravity:

5. **Retrieve response:**

   ```javascript
   brain.get_consultation_response({ consultationId: "consult_xyz_123" });
   ```

6. **Implement and report:**
   ```javascript
   brain.submit_execution_report({
     consultationId: "consult_xyz_123",
     commandOrAction: "npm test",
     stdout: "All tests passed",
     exitCode: 0,
   });
   ```

## Troubleshooting

**Server won't start:**

- Check if port 4100 is already in use
- Verify `MCP_TOKEN_HASH` is set correctly

**Claude can't connect:**

- Verify Cloudflare Tunnel is running
- Check tunnel URL is correct
- Test server locally: `curl http://127.0.0.1:4100` (should reject without auth)

**Authentication failures:**

- Verify token matches the hash used to start server
- Check token is included in Authorization header or URL

**Tools not appearing in Claude:**

- Verify connector is enabled in Claude settings
- Check server logs for connection attempts
- Test with `tools/list` request manually

## Security Best Practices

1. **Never expose without authentication:**
   - Always set `MCP_TOKEN_HASH` in production
   - Never run public server without token

2. **Use HTTPS only:**
   - Always use Cloudflare Tunnel or similar
   - Never expose HTTP port directly to internet

3. **Rotate tokens regularly:**
   - Regenerate token if compromised
   - Use `npm run setup-token` to create new token

4. **Monitor logs:**
   - Check for suspicious requests
   - Watch for rate limit violations

5. **Limit blast radius:**
   - RBAC ensures only consultation workflow is exposed
   - No filesystem, shell, or database access available remotely

## Testing

**Run integration tests:**

```powershell
npm run test:remote
```

Tests verify:

- ✅ RBAC filtering (10/10 tests pass)
- ✅ Token authentication
- ✅ HTTP/SSE transport
- ✅ Blocked tool rejection
- ✅ Consultation workflow

## Files Reference

- **Server:** `src/mcp/remote-server.js`
- **RBAC Filter:** `src/mcp/rbac-filter.js`
- **Auth:** `src/mcp/auth.js`
- **Tests:** `tests/remote-mcp.test.js`
