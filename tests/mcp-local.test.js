// Local MCP Server Integration Tests (In-Process)
import { unlinkSync, existsSync } from 'node:fs';
import { initDatabase, closeDatabase, transaction, getDatabase } from '../src/storage/db.js';
import AntigravityMCPServer from '../src/mcp/antigravity-server.js';

const TEST_DB = 'test_mcp.db';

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

console.log('🧪 Running Local MCP Server Tests...\n');

// Test 1: Server Initialization
console.log('Test 1: MCP server initialization');
let mcpServer;

try {
  cleanup();
  initDatabase(TEST_DB);
  
  mcpServer = new AntigravityMCPServer();
  const initResult = await mcpServer.initialize(1);

  assert(initResult.serverInfo.name === 'ai-brain', 'Server name should match');
  assert(initResult.capabilities.tools, 'Server should have tools capability');

  console.log('✅ PASS: MCP server initialized\n');
} catch (error) {
  console.error('❌ FAIL:', error.message, '\n');
  cleanup();
  process.exit(1);
}

// Test 2: Tools List
console.log('Test 2: List available tools');
try {
  const toolsResult = await mcpServer.handleToolsList();

  const tools = toolsResult.tools;
  assert(Array.isArray(tools), 'Tools should be an array');
  assert(tools.length >= 8, 'Should have at least 8 tools');
  
  const toolNames = tools.map(t => t.name);
  assert(toolNames.includes('brain.create_claude_consultation'), 'Should have consultation tool');
  assert(toolNames.includes('brain.search_memory'), 'Should have search tool');

  console.log('✅ PASS: Listed ' + tools.length + ' tools\n');
} catch (error) {
  console.error('❌ FAIL:', error.message, '\n');
  cleanup();
  process.exit(1);
}

// Test 3: Create Test Project and Task
console.log('Test 3: Setup test data');
try {
  const db = getDatabase();
  
  transaction(() => {
    db.prepare(`
      INSERT INTO projects (id, name, description)
      VALUES ('proj_test_001', 'Test Project', 'MCP test project')
    `).run();
    
    db.prepare(`
      INSERT INTO tasks (id, project_id, title, description, status, priority)
      VALUES ('task_test_001', 'proj_test_001', 'Test Task', 'Integration test task', 'OPEN', 100)
    `).run();
  });

  console.log('✅ PASS: Test data created\n');
} catch (error) {
  console.error('❌ FAIL:', error.message, '\n');
  cleanup();
  process.exit(1);
}

// Test 4: List Tasks Tool
console.log('Test 4: List tasks via MCP');
try {
  const listResult = await mcpServer.handleToolCall({
    name: 'brain.list_tasks',
    arguments: { status: 'OPEN', limit: 10 }
  });

  assert(listResult.content[0].type === 'text', 'Response should be text');
  assert(listResult.content[0].text.includes('task_test_001'), 'Should include test task');

  console.log('✅ PASS: List tasks working\n');
} catch (error) {
  console.error('❌ FAIL:', error.message, '\n');
  cleanup();
  process.exit(1);
}

// Test 5: Create Consultation Tool
console.log('Test 5: Create consultation');
try {
  const consultResult = await mcpServer.handleToolCall({
    name: 'brain.create_claude_consultation',
    arguments: {
      taskId: 'task_test_001',
      title: 'Test Consultation',
      question: 'How should we implement authentication?',
      idempotencyKey: 'test_consult_001'
    }
  });

  assert(consultResult.content[0].text.includes('Consultation created'), 'Should confirm creation');
  assert(consultResult.content[0].text.includes('consult_'), 'Should include consultation ID');

  console.log('✅ PASS: Consultation created\n');
} catch (error) {
  console.error('❌ FAIL:', error.message, '\n');
  cleanup();
  process.exit(1);
}

// Test 6: Search Memory Tool
console.log('Test 6: Search memory (FTS5)');
try {
  // Index a test note first
  const { indexNote } = await import('../src/storage/fts.js');
  indexNote('test/note.md', 'Introduction', 'This is a test note about authentication and security best practices.');

  const searchResult = await mcpServer.handleToolCall({
    name: 'brain.search_memory',
    arguments: { query: 'authentication', limit: 5 }
  });

  assert(searchResult.content[0].text.includes('result'), 'Should return search results');

  console.log('✅ PASS: Memory search working\n');
} catch (error) {
  console.error('❌ FAIL:', error.message, '\n');
  cleanup();
  process.exit(1);
}

// Test 7: Claim Task Tool
console.log('Test 7: Claim task');
try {
  const claimResult = await mcpServer.handleToolCall({
    name: 'brain.claim_task',
    arguments: { taskId: 'task_test_001', agentName: 'antigravity_test' }
  });

  assert(claimResult.content[0].text.includes('Task claimed'), 'Should confirm claim');
  assert(claimResult.content[0].text.includes('Test Task'), 'Should include task title');

  console.log('✅ PASS: Task claiming working\n');
} catch (error) {
  console.error('❌ FAIL:', error.message, '\n');
  cleanup();
  process.exit(1);
}

// Test 8: Submit Execution Report Tool
console.log('Test 8: Submit execution report');
try {
  const reportResult = await mcpServer.handleToolCall({
    name: 'brain.submit_execution_report',
    arguments: {
      taskId: 'task_test_001',
      agentName: 'antigravity_test',
      commandOrAction: 'npm test',
      stdout: 'All tests passed',
      stderr: '',
      exitCode: 0,
      filesChanged: '[]'
    }
  });

  assert(reportResult.content[0].text.includes('Execution report submitted'), 'Should confirm submission');
  assert(reportResult.content[0].text.includes('report_'), 'Should include report ID');

  console.log('✅ PASS: Execution report submission working\n');
} catch (error) {
  console.error('❌ FAIL:', error.message, '\n');
  cleanup();
  process.exit(1);
}

// Cleanup
cleanup();

console.log('═══════════════════════════════════════');
console.log('✅ ALL MCP LOCAL TESTS PASSED (8/8)');
console.log('═══════════════════════════════════════\n');
