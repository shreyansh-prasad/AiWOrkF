// Remote MCP Server Tests: Auth, RBAC, and HTTP Transport
import { unlinkSync, existsSync } from 'node:fs';
import { initDatabase, closeDatabase, transaction, getDatabase } from '../src/storage/db.js';
import RemoteMCPServer from '../src/mcp/remote-server.js';
import { generateToken, hashToken } from '../src/mcp/auth.js';
import { isToolAllowed } from '../src/mcp/rbac-filter.js';

const TEST_DB = 'test_remote_mcp.db';
const TEST_PORT = 4101; // Use different port to avoid conflicts

function assert(condition, message) {
  if (!condition) {
    throw new Error(`Assertion failed: ${message}`);
  }
}

function cleanup() {
  closeDatabase();
  [TEST_DB, `${TEST_DB}-shm`, `${TEST_DB}-wal`].forEach(file => {
    if (existsSync(file)) unlinkSync(file);
  });
}

/**
 * Send HTTP request to MCP server
 */
async function sendHTTPRequest(url, body, token = null) {
  const headers = {
    'Content-Type': 'application/json'
  };

  if (token) {
    headers['Authorization'] = `Bearer ${token}`;
  }

  const response = await fetch(url, {
    method: 'POST',
    headers,
    body: JSON.stringify(body)
  });

  const data = await response.json();
  return { status: response.status, data };
}

console.log('🧪 Running Remote MCP Server Tests...\n');

// Test 1: RBAC Tool Filtering
console.log('Test 1: RBAC allowlist enforcement');
try {
  // Allowed tools
  assert(isToolAllowed('brain.list_pending_consultations'), 'Should allow list_pending_consultations');
  assert(isToolAllowed('brain.get_consultation_context'), 'Should allow get_consultation_context');
  assert(isToolAllowed('brain.submit_consultation_response'), 'Should allow submit_consultation_response');
  assert(isToolAllowed('brain.search_memory'), 'Should allow search_memory');

  // Blocked tools
  assert(!isToolAllowed('brain.claim_task'), 'Should block claim_task');
  assert(!isToolAllowed('brain.submit_execution_report'), 'Should block submit_execution_report');
  assert(!isToolAllowed('brain.fetch_note_section'), 'Should block fetch_note_section');
  assert(!isToolAllowed('brain.list_tasks'), 'Should block list_tasks');

  console.log('✅ PASS: RBAC filtering correct\n');
} catch (error) {
  console.error('❌ FAIL:', error.message, '\n');
  cleanup();
  process.exit(1);
}

// Test 2: Token Generation and Hashing
console.log('Test 2: Token generation and authentication');
try {
  const token = generateToken();
  assert(token.length === 64, 'Token should be 64 hex characters');

  const hash1 = hashToken(token);
  const hash2 = hashToken(token);
  assert(hash1 === hash2, 'Same token should produce same hash');

  const differentToken = generateToken();
  const hash3 = hashToken(differentToken);
  assert(hash1 !== hash3, 'Different tokens should produce different hashes');

  console.log('✅ PASS: Token generation working\n');
} catch (error) {
  console.error('❌ FAIL:', error.message, '\n');
  cleanup();
  process.exit(1);
}

// Test 3: Start Server Without Auth
console.log('Test 3: Server startup without authentication');
let server;
try {
  cleanup();
  initDatabase(TEST_DB);

  server = new RemoteMCPServer({ port: TEST_PORT, host: '127.0.0.1' });
  await server.start();

  console.log('✅ PASS: Server started successfully\n');
} catch (error) {
  console.error('❌ FAIL:', error.message, '\n');
  if (server) await server.stop();
  cleanup();
  process.exit(1);
}

// Test 4: Initialize Request
console.log('Test 4: MCP initialize handshake');
try {
  const { status, data } = await sendHTTPRequest(`http://127.0.0.1:${TEST_PORT}`, {
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: {}
  });

  assert(status === 200, 'Should return 200 OK');
  assert(data.result.serverInfo.name === 'ai-brain-remote', 'Should return server info');
  assert(data.result.capabilities.tools !== undefined, 'Should have tools capability');

  console.log('✅ PASS: Initialize handshake working\n');
} catch (error) {
  console.error('❌ FAIL:', error.message, '\n');
  await server.stop();
  cleanup();
  process.exit(1);
}

// Test 5: Tools List (Only Allowed Tools)
console.log('Test 5: Tools list returns only allowed tools');
try {
  const { status, data } = await sendHTTPRequest(`http://127.0.0.1:${TEST_PORT}`, {
    jsonrpc: '2.0',
    id: 2,
    method: 'tools/list',
    params: {}
  });

  assert(status === 200, 'Should return 200 OK');
  const tools = data.result.tools;
  assert(Array.isArray(tools), 'Tools should be array');
  assert(tools.length === 8, 'Should have exactly 8 allowed tools');

  const toolNames = tools.map(t => t.name);
  assert(toolNames.includes('brain.list_pending_consultations'), 'Should include list_pending_consultations');
  assert(toolNames.includes('brain.repo_tree'), 'Should include repo_tree');
  assert(toolNames.includes('brain.repo_read_file'), 'Should include repo_read_file');
  assert(!toolNames.includes('brain.claim_task'), 'Should NOT include claim_task');
  assert(!toolNames.includes('brain.submit_execution_report'), 'Should NOT include submit_execution_report');

  console.log('✅ PASS: Tool filtering working correctly\n');
} catch (error) {
  console.error('❌ FAIL:', error.message, '\n');
  await server.stop();
  cleanup();
  process.exit(1);
}

// Test 6: Setup Test Data
console.log('Test 6: Setup test consultation');
try {
  const db = getDatabase();
  
  transaction(() => {
    db.prepare(`
      INSERT INTO projects (id, name, description)
      VALUES ('proj_remote_001', 'Remote Test Project', 'Remote MCP test')
    `).run();
    
    db.prepare(`
      INSERT INTO consultations (id, task_id, title, question, context_snapshot, status, created_at, updated_at)
      VALUES ('consult_remote_001', NULL, 'Test Consultation', 'How should we approach this?', 'Context snapshot here', 'READY_FOR_CLAUDE', unixepoch(), unixepoch())
    `).run();
  });

  console.log('✅ PASS: Test data created\n');
} catch (error) {
  console.error('❌ FAIL:', error.message, '\n');
  await server.stop();
  cleanup();
  process.exit(1);
}

// Test 7: List Pending Consultations
console.log('Test 7: List pending consultations via remote MCP');
try {
  const { status, data } = await sendHTTPRequest(`http://127.0.0.1:${TEST_PORT}`, {
    jsonrpc: '2.0',
    id: 3,
    method: 'tools/call',
    params: {
      name: 'brain.list_pending_consultations',
      arguments: { limit: 10 }
    }
  });

  assert(status === 200, 'Should return 200 OK');
  assert(data.result.content[0].type === 'text', 'Should return text content');
  assert(data.result.content[0].text.includes('consult_remote_001'), 'Should include test consultation');

  console.log('✅ PASS: List pending consultations working\n');
} catch (error) {
  console.error('❌ FAIL:', error.message, '\n');
  await server.stop();
  cleanup();
  process.exit(1);
}

// Test 8: Get Consultation Context
console.log('Test 8: Get consultation context and claim');
try {
  const { status, data } = await sendHTTPRequest(`http://127.0.0.1:${TEST_PORT}`, {
    jsonrpc: '2.0',
    id: 4,
    method: 'tools/call',
    params: {
      name: 'brain.get_consultation_context',
      arguments: { consultationId: 'consult_remote_001' }
    }
  });

  assert(status === 200, 'Should return 200 OK');
  assert(data.result.content[0].text.includes('Test Consultation'), 'Should include consultation title');
  assert(data.result.content[0].text.includes('Context snapshot here'), 'Should include context');

  // Verify consultation was claimed
  const db = getDatabase();
  const consultation = db.prepare('SELECT * FROM consultations WHERE id = ?').get('consult_remote_001');
  assert(consultation.status === 'CLAIMED_BY_CLAUDE', 'Should be claimed');

  console.log('✅ PASS: Get consultation context working\n');
} catch (error) {
  console.error('❌ FAIL:', error.message, '\n');
  await server.stop();
  cleanup();
  process.exit(1);
}

// Test 9: Submit Consultation Response
console.log('Test 9: Submit consultation response');
try {
  const { status, data } = await sendHTTPRequest(`http://127.0.0.1:${TEST_PORT}`, {
    jsonrpc: '2.0',
    id: 5,
    method: 'tools/call',
    params: {
      name: 'brain.submit_consultation_response',
      arguments: {
        consultationId: 'consult_remote_001',
        response: 'Here is my detailed analysis and recommendation...',
        confidence: 'high',
        references: ['Source A', 'Source B']
      }
    }
  });

  assert(status === 200, 'Should return 200 OK');
  assert(data.result.content[0].text.includes('successfully'), 'Should confirm submission');

  // Verify response was saved
  const db = getDatabase();
  const consultation = db.prepare('SELECT * FROM consultations WHERE id = ?').get('consult_remote_001');
  assert(consultation.status === 'READY_FOR_ANTIGRAVITY', 'Should be ready for Antigravity');
  assert(consultation.response_text.includes('detailed analysis'), 'Should save response text');

  console.log('✅ PASS: Submit consultation response working\n');
} catch (error) {
  console.error('❌ FAIL:', error.message, '\n');
  await server.stop();
  cleanup();
  process.exit(1);
}

// Test 10: Blocked Tool Rejection
console.log('Test 10: Attempt to call blocked tool');
try {
  const { status, data } = await sendHTTPRequest(`http://127.0.0.1:${TEST_PORT}`, {
    jsonrpc: '2.0',
    id: 6,
    method: 'tools/call',
    params: {
      name: 'brain.claim_task',
      arguments: { taskId: 'task_001', agentName: 'attacker' }
    }
  });

  assert(status === 200, 'Should return 200 (with error in body)');
  assert(data.error !== undefined, 'Should return error');
  assert(data.error.message.includes('not available for remote access'), 'Should reject blocked tool');

  console.log('✅ PASS: Blocked tool rejection working\n');
} catch (error) {
  console.error('❌ FAIL:', error.message, '\n');
  await server.stop();
  cleanup();
  process.exit(1);
}

// Stop server and cleanup
await server.stop();
cleanup();

console.log('═══════════════════════════════════════');
console.log('✅ ALL REMOTE MCP TESTS PASSED (10/10)');
console.log('═══════════════════════════════════════\n');
