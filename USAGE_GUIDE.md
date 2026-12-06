# AI Brain Usage Guide

Complete guide for using the AI Brain system with Antigravity IDE and Claude Web Free.

## Quick Start

### 1. Start the Brain Daemon

```powershell
# Generate authentication token (first time only)
npm run setup-token

# Set token hash (copy from setup-token output)
$env:MCP_TOKEN_HASH="<your-hash>"

# Start daemon
npm start
```

The daemon runs:
- **Remote MCP Server** on `http://127.0.0.1:4100` (for Claude Web Free)
- **Reconciler** every 30 seconds (syncs reports to Obsidian)
- **Cleanup** every 5 minutes (expired leases and idempotency keys)

### 2. Check Status

```powershell
npm run status
```

### 3. View Logs

```powershell
npm run logs
```

### 4. Stop Daemon

```powershell
npm stop
```

---

## Antigravity IDE Setup

### Configure Local MCP

Create or edit `~/.gemini/config/mcp_config.json`:

```json
{
  "mcpServers": {
    "ai-brain": {
      "command": "node",
      "args": ["C:\\Projects\\bk\\src\\mcp\\antigravity-server.js"],
      "type": "stdio"
    }
  }
}
```

Restart Antigravity IDE for changes to take effect.

### Available Tools (Antigravity)

1. **brain.create_claude_consultation** - Request Claude's expert analysis
2. **brain.get_consultation_status** - Check consultation status
3. **brain.get_consultation_response** - Retrieve Claude's response
4. **brain.list_tasks** - List tasks by status
5. **brain.claim_task** - Claim a task for execution
6. **brain.submit_execution_report** - Report execution results
7. **brain.search_memory** - Search Obsidian knowledge base
8. **brain.fetch_note_section** - Get specific note content

---

## Claude Web Free Setup

### 1. Expose via Cloudflare Tunnel (Zero-Account Quick Tunnel)

`cloudflared.exe` is already downloaded in `C:\Projects\bk\cloudflared.exe`. You do **not** need an account or domain.

Run this in a separate PowerShell window:
```powershell
cd C:\Projects\bk
.\cloudflared.exe tunnel --url http://127.0.0.1:4100
```

Cloudflare will print an instant public HTTPS URL:
`https://<random-name>.trycloudflare.com`

### 2. Configure Claude Connector

1. Go to `claude.ai` → Settings → Connectors
2. Click **"Add custom connector"**
3. Fill in:
   - **Name:** `AI Brain`
   - **MCP server URL:** `https://<random-name>.trycloudflare.com?token=<your-token-from-setup-token>`
4. Click **Continue**!

### Available Tools (Claude)

Claude has **restricted access** (consultation workflow only):

1. **brain.list_pending_consultations** - See consultations awaiting review
2. **brain.get_consultation_context** - Get full context and claim consultation
3. **brain.submit_consultation_response** - Submit analysis and recommendations
4. **brain.search_memory** - Search Obsidian (read-only)

---

## Complete Workflow Example

### Step 1: Antigravity Creates Consultation

```javascript
// In Antigravity IDE chat:
Use the AI Brain tool to create a Claude consultation:

Title: "Database Schema Design Review"
Question: "We need to design a schema for multi-tenant SaaS. Should we use row-level tenant isolation or separate schemas per tenant? Performance and security considerations?"
Task ID: task_abc123
```

**Result:** Consultation created with ID `consult_xyz789`, status `READY_FOR_CLAUDE`.

### Step 2: Claude Reviews Consultation

```
// In Claude Web Free chat:
Use AI Brain to list pending consultations
```

**Output:**
```
Found 1 pending consultation(s):

1. **consult_xyz789** — Database Schema Design Review
   Question: We need to design a schema for multi-tenant SaaS...
```

```
// Get full context:
Use AI Brain to get context for consultation consult_xyz789
```

**Output:** Full context including task details, relevant code snippets, and memory search results.

### Step 3: Claude Submits Response

```
Use AI Brain to submit response for consult_xyz789 with my detailed analysis:

# Multi-Tenant Database Schema Recommendation

## Recommended Approach: Row-Level Isolation with tenant_id

### Rationale
1. **Simplicity**: Single schema, easier migrations and backups
2. **Cost**: Lower operational overhead vs per-tenant schemas
3. **Scale**: Proven pattern for 10K+ tenants
4. **Performance**: Proper indexing on tenant_id is sufficient

### Security Implementation
- Row-Level Security (RLS) policies in PostgreSQL
- Application-level tenant context validation
- Audit logging per tenant

### Performance Considerations
- Index ALL queries with tenant_id as first column
- Partition large tables by tenant_id range
- Monitor query plans for tenant filtering

### Migration Path
Start with row-level, migrate high-volume tenants to dedicated schemas later if needed.

Confidence: high
References: ["AWS Multi-Tenant Best Practices", "PostgreSQL RLS Documentation"]
```

**Result:** Response submitted, status → `READY_FOR_ANTIGRAVITY`.

### Step 4: Antigravity Retrieves Response

```javascript
// In Antigravity:
Use AI Brain to get consultation response for consult_xyz789
```

**Output:** Claude's full analysis displayed.

### Step 5: Antigravity Implements

```javascript
// Implement the recommendation
// Run tests

// Submit execution report:
Use AI Brain to submit execution report:

Task ID: task_abc123
Consultation ID: consult_xyz789
Command: "npm run test:db"
Output: "All tests passed: 12/12 ✓"
Exit Code: 0
Files Changed: ["src/models/tenant.ts", "migrations/001_add_rls.sql"]
```

### Step 6: Automatic Obsidian Sync

Reconciler automatically syncs the execution report to:
```
C:\Users\Lenovo\OneDrive\문서\Obsidian Vault\INBOX\PENDING_MEMORY_UPDATES\
2026-11-12-execution-database-schema-design.md
```

**Review and approve** the staged note in Obsidian, then move to permanent location.

---

## Common Tasks

### Search Memory

```javascript
// Antigravity or Claude:
Use AI Brain to search memory for "authentication patterns"
```

### List All Open Tasks

```javascript
// Antigravity only:
Use AI Brain to list tasks with status OPEN
```

### Check Reconciler Stats

```powershell
# In PowerShell:
npm run logs | Select-String "Reconciling"
```

---

## Troubleshooting

### Daemon Won't Start

**Check if already running:**
```powershell
npm run status
```

**Check logs:**
```powershell
npm run logs
```

**Force clean restart:**
```powershell
npm stop
# Wait 5 seconds
npm start
```

### Claude Can't Connect

1. **Verify tunnel is running:**
   ```powershell
   # In separate terminal:
   cloudflared tunnel run ai-brain-mcp
   ```

2. **Test local server:**
   ```powershell
   curl http://127.0.0.1:4100
   # Should return 401 Unauthorized (auth required)
   ```

3. **Check token matches:**
   - Token in Claude connector
   - Hash in `$env:MCP_TOKEN_HASH`

### Antigravity Tools Not Showing

1. **Check MCP config path:**
   ```powershell
   cat ~/.gemini/config/mcp_config.json
   ```

2. **Restart Antigravity IDE** after config changes

3. **Check server path is correct** in config

### Reports Not Syncing to Obsidian

1. **Check reconciler is running:**
   ```powershell
   npm run logs | Select-String "Reconciler"
   ```

2. **Check unsynced reports:**
   ```sql
   # In SQLite:
   SELECT COUNT(*) FROM execution_reports WHERE synced_to_obsidian = 0;
   ```

3. **Force reconciliation:**
   ```powershell
   npm stop
   npm start  # Reconciler runs immediately on start
   ```

---

## Testing

### Run All Tests

```powershell
npm run test:all
```

Expected: 38/38 tests pass

### Individual Test Suites

```powershell
npm run test:storage    # 10 tests - Database & FTS5
npm run test:mcp-local  # 8 tests - Local MCP server
npm run test:remote     # 10 tests - Remote MCP & RBAC
npm run test:e2e        # 10 tests - Complete workflow
```

---

## Security Checklist

- [ ] `MCP_TOKEN_HASH` set and matches token
- [ ] Token stored securely (password manager)
- [ ] Cloudflare Tunnel configured (HTTPS only)
- [ ] No token or hash committed to Git
- [ ] RBAC verified (blocked tools rejected)
- [ ] Rate limiting tested (60 req/min)
- [ ] Obsidian staging folder permissions correct

---

## Performance Tips

1. **Index Obsidian notes regularly:**
   - Notes are indexed on first search
   - Large vaults may take time on first run

2. **Monitor reconciler frequency:**
   - Default: 30 seconds
   - Adjust in `src/core/reconciler.js` if needed

3. **Clean up old reports:**
   - Reconciler syncs reports once
   - Archive old reports from SQLite if database grows large

4. **Lease duration tuning:**
   - Default: 1 hour per consultation claim
   - Adjust in `src/core/state-machines.js` if needed

---

## Support

- **Documentation:** See all `.md` files in project root
- **Logs:** `npm run logs`
- **Test Coverage:** `npm run test:all`
- **Architecture:** See `ARCHITECTURE.md`
