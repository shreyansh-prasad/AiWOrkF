// Storage Layer Integration Tests
import { unlinkSync, existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve, join } from 'node:path';
import { initDatabase, getDatabase, closeDatabase, transaction, generateId, cleanupExpired, CANONICAL_DB_PATH } from '../src/storage/db.js';
import { searchTasks, indexNote, searchNotes, clearNoteIndex, getIndexStats, recordFailureEpisode, retrieveRelevantEpisodes } from '../src/storage/fts.js';
import { parseFrontmatter, serializeFrontmatter, extractHeadings } from '../src/storage/vault.js';

const TEST_DB = 'test_storage.db';

// Test utilities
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

// Test Suite
console.log('🧪 Running Storage Layer Tests...\n');

// Test 1: Database Initialization
console.log('Test 1: Database initialization with WAL mode');
try {
  cleanup();
  const db = initDatabase(TEST_DB);
  
  // Verify WAL mode
  const journalMode = db.prepare('PRAGMA journal_mode').get();
  assert(journalMode.journal_mode === 'wal', 'WAL mode should be enabled');
  
  // Verify foreign keys
  const foreignKeys = db.prepare('PRAGMA foreign_keys').get();
  assert(foreignKeys.foreign_keys === 1, 'Foreign keys should be enabled');
  
  console.log('✅ PASS: Database initialized with WAL mode and foreign keys\n');
} catch (error) {
  console.error('❌ FAIL:', error.message, '\n');
  cleanup();
  process.exit(1);
}

// Test 2: Schema Tables Created
console.log('Test 2: Schema tables existence');
try {
  const db = getDatabase();
  const tables = db.prepare(`
    SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'
  `).all();
  
  const tableNames = tables.map(t => t.name);
  const requiredTables = ['projects', 'tasks', 'consultations', 'task_attempts', 'execution_reports', 'memory_updates', 'idempotency_keys'];
  
  requiredTables.forEach(tableName => {
    assert(tableNames.includes(tableName), `Table ${tableName} should exist`);
  });
  
  console.log(`✅ PASS: All ${requiredTables.length} required tables exist\n`);
} catch (error) {
  console.error('❌ FAIL:', error.message, '\n');
  cleanup();
  process.exit(1);
}

// Test 3: CRUD Operations with Transactions
console.log('Test 3: CRUD operations with atomic transactions');
try {
  const db = getDatabase();
  
  const projectId = generateId('project');
  const taskId = generateId('task');
  
  transaction(() => {
    // Insert project
    db.prepare(`
      INSERT INTO projects (id, name, description) 
      VALUES (?, ?, ?)
    `).run(projectId, 'Test Project', 'Integration test project');
    
    // Insert task
    db.prepare(`
      INSERT INTO tasks (id, project_id, title, description, priority) 
      VALUES (?, ?, ?, ?, ?)
    `).run(taskId, projectId, 'Test Task', 'Test task description', 100);
  });
  
  // Verify insert
  const task = db.prepare('SELECT * FROM tasks WHERE id = ?').get(taskId);
  assert(task !== undefined, 'Task should be inserted');
  assert(task.title === 'Test Task', 'Task title should match');
  assert(task.priority === 100, 'Task priority should match');
  
  // Update
  transaction(() => {
    db.prepare('UPDATE tasks SET status = ? WHERE id = ?').run('IN_PROGRESS', taskId);
  });
  
  const updatedTask = db.prepare('SELECT status FROM tasks WHERE id = ?').get(taskId);
  assert(updatedTask.status === 'IN_PROGRESS', 'Task status should be updated');
  
  console.log('✅ PASS: CRUD operations work correctly\n');
} catch (error) {
  console.error('❌ FAIL:', error.message, '\n');
  cleanup();
  process.exit(1);
}

// Test 4: Foreign Key Constraints
console.log('Test 4: Foreign key constraint enforcement');
try {
  const db = getDatabase();
  
  let foreignKeyViolation = false;
  try {
    // Try to insert task with non-existent project
    db.prepare(`
      INSERT INTO tasks (id, project_id, title) 
      VALUES (?, ?, ?)
    `).run(generateId('task'), 'nonexistent_project', 'Orphan Task');
  } catch (error) {
    foreignKeyViolation = error.message.includes('FOREIGN KEY');
  }
  
  assert(foreignKeyViolation, 'Foreign key violation should be caught');
  console.log('✅ PASS: Foreign key constraints enforced\n');
} catch (error) {
  console.error('❌ FAIL:', error.message, '\n');
  cleanup();
  process.exit(1);
}

// Test 5: Idempotency Key Protection
console.log('Test 5: Idempotency key duplicate rejection');
try {
  const db = getDatabase();
  const idempotencyKey = 'test_operation_12345';
  const operationId = generateId('op');
  
  // First insert
  db.prepare(`
    INSERT INTO idempotency_keys (key, operation_type, result_id, expires_at) 
    VALUES (?, ?, ?, ?)
  `).run(idempotencyKey, 'test', operationId, Math.floor(Date.now() / 1000) + 3600);
  
  // Duplicate insert should fail
  let duplicateRejected = false;
  try {
    db.prepare(`
      INSERT INTO idempotency_keys (key, operation_type, result_id, expires_at) 
      VALUES (?, ?, ?, ?)
    `).run(idempotencyKey, 'test', generateId('op'), Math.floor(Date.now() / 1000) + 3600);
  } catch (error) {
    duplicateRejected = error.message.includes('UNIQUE');
  }
  
  assert(duplicateRejected, 'Duplicate idempotency key should be rejected');
  console.log('✅ PASS: Idempotency keys prevent duplicates\n');
} catch (error) {
  console.error('❌ FAIL:', error.message, '\n');
  cleanup();
  process.exit(1);
}

// Test 6: FTS5 Task Search
console.log('Test 6: FTS5 full-text search on tasks');
try {
  const db = getDatabase();
  
  // Insert searchable tasks
  const projectId = db.prepare('SELECT id FROM projects LIMIT 1').get().id;
  
  transaction(() => {
    db.prepare(`
      INSERT INTO tasks (id, project_id, title, description) 
      VALUES (?, ?, ?, ?)
    `).run(generateId('task'), projectId, 'Implement authentication', 'Add OAuth2 login flow');
    
    db.prepare(`
      INSERT INTO tasks (id, project_id, title, description) 
      VALUES (?, ?, ?, ?)
    `).run(generateId('task'), projectId, 'Fix database bug', 'Connection pool exhaustion issue');
  });
  
  // Search for "authentication"
  const authResults = searchTasks('authentication', 5);
  assert(authResults.length > 0, 'Should find authentication task');
  assert(authResults[0].title.includes('authentication'), 'Result should match query');
  
  // Search for "database"
  const dbResults = searchTasks('database', 5);
  assert(dbResults.length > 0, 'Should find database task');
  
  console.log('✅ PASS: FTS5 search returns ranked results\n');
} catch (error) {
  console.error('❌ FAIL:', error.message, '\n');
  cleanup();
  process.exit(1);
}

// Test 7: FTS5 Note Indexing and Search
console.log('Test 7: FTS5 Obsidian note indexing and search');
try {
  clearNoteIndex();
  
  // Index sample notes
  indexNote('BRAIN/SYSTEM/architecture.md', 'Overview', 'The system uses a microservices architecture with event-driven communication');
  indexNote('BRAIN/PROJECTS/ai-brain.md', 'Technical Stack', 'Built with Node.js, SQLite, and Obsidian for knowledge management');
  
  // Search for "microservices"
  const microResults = searchNotes('microservices', 5);
  assert(microResults.length > 0, 'Should find microservices note');
  assert(microResults[0].note_path.includes('architecture'), 'Should return correct note');
  
  // Search for "SQLite"
  const sqliteResults = searchNotes('SQLite', 5);
  assert(sqliteResults.length > 0, 'Should find SQLite note');
  
  // Check index stats
  const stats = getIndexStats();
  assert(stats.indexedNotes === 2, 'Should have indexed 2 notes');
  
  console.log('✅ PASS: Note indexing and search working\n');
} catch (error) {
  console.error('❌ FAIL:', error.message, '\n');
  cleanup();
  process.exit(1);
}

// Test 8: Lease Expiration Cleanup
console.log('Test 8: Expired lease cleanup');
try {
  const db = getDatabase();
  const projectId = db.prepare('SELECT id FROM projects LIMIT 1').get().id;
  
  // Insert task with expired lease (1 second ago)
  const expiredTaskId = generateId('task');
  const pastTime = Math.floor(Date.now() / 1000) - 1;
  
  transaction(() => {
    db.prepare(`
      INSERT INTO tasks (id, project_id, title, status, claimed_by, claimed_at, lease_expires_at) 
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(expiredTaskId, projectId, 'Expired Task', 'CLAIMED', 'agent1', pastTime, pastTime);
  });
  
  // Run cleanup
  const cleanupResult = cleanupExpired();
  assert(cleanupResult.expiredTaskLeases >= 1, 'Should clean up expired task lease');
  
  // Verify task is back to OPEN
  const cleanedTask = db.prepare('SELECT status, claimed_by FROM tasks WHERE id = ?').get(expiredTaskId);
  assert(cleanedTask.status === 'OPEN', 'Task should be released to OPEN');
  assert(cleanedTask.claimed_by === null, 'Task should have no claimer');
  
  console.log('✅ PASS: Expired lease cleanup working\n');
} catch (error) {
  console.error('❌ FAIL:', error.message, '\n');
  cleanup();
  process.exit(1);
}

// Test 9: YAML Frontmatter Parsing
console.log('Test 9: YAML frontmatter parsing and serialization');
try {
  const markdown = `---
title: Test Note
tags: test, integration
created: 2024-01-01
---
# Heading

Body content here.`;

  const parsed = parseFrontmatter(markdown);
  assert(parsed.frontmatter.title === 'Test Note', 'Should parse title');
  assert(parsed.frontmatter.tags === 'test, integration', 'Should parse tags');
  assert(parsed.body.includes('# Heading'), 'Should extract body');
  
  // Serialize back
  const serialized = serializeFrontmatter(parsed.frontmatter, parsed.body);
  assert(serialized.includes('title: Test Note'), 'Should serialize title');
  assert(serialized.includes('---'), 'Should include frontmatter delimiters');
  
  console.log('✅ PASS: YAML frontmatter parsing works\n');
} catch (error) {
  console.error('❌ FAIL:', error.message, '\n');
  cleanup();
  process.exit(1);
}

// Test 10: Markdown Heading Extraction
console.log('Test 10: Markdown heading extraction');
try {
  const markdown = `# Main Title

Introduction text.

## Section 1

Section 1 content.

### Subsection 1.1

Subsection content.

## Section 2

Section 2 content.`;

  const headings = extractHeadings(markdown);
  assert(headings.length === 4, 'Should extract 4 headings');
  assert(headings[0].level === 1, 'First heading should be level 1');
  assert(headings[0].text === 'Main Title', 'First heading text should match');
  assert(headings[1].level === 2, 'Second heading should be level 2');
  assert(headings[1].content.includes('Section 1 content'), 'Should capture section content');
  
  console.log('✅ PASS: Heading extraction works correctly\n');
} catch (error) {
  console.error('❌ FAIL:', error.message, '\n');
  cleanup();
  process.exit(1);
}

// Test 11: FTS5 Episodic Failure Memory
console.log('Test 11: FTS5 Episodic Failure Memory (record & BM25 top-3 retrieval)');
try {
  recordFailureEpisode({
    workspace: 'C:/Projects/bk',
    files: ['src/core/orchestrator.js'],
    errorSignature: 'Edit validation rejected: old block not found',
    rootCause: 'Model reused stale old block after prior edit mutated file',
    avoidPattern: 'Inspect latest disk snippet before emitting follow-up edit block'
  });
  recordFailureEpisode({
    workspace: 'C:/Projects/bk',
    files: ['src/core/orchestrator.js', 'src/core/quota-router.js'],
    errorSignature: 'Provider lane EXHAUSTED during escalation',
    rootCause: 'Blinded fallback sent repair into EXHAUSTED quota lane',
    avoidPattern: 'Check quota zone before switching repair provider lane'
  });
  recordFailureEpisode({
    workspace: 'C:/Projects/bk',
    files: ['src/core/orchestrator.js'],
    errorSignature: 'REPAIR_STAGNATED identical hash twice',
    rootCause: 'Same AssertionError hash repeated across two consecutive attempts',
    avoidPattern: 'Change root strategy instead of repeating same assertion patch'
  });
  recordFailureEpisode({
    workspace: 'C:/Projects/bk',
    files: ['extension/content.js'],
    errorSignature: 'DOM observer timeout waiting for sidebar button',
    rootCause: 'Selector changed after Claude web layout deploy',
    avoidPattern: 'Use role aria-label selector fallback for web DOM hooks'
  });

  // Query containing quotes, colons, slashes, brackets must never crash FTS5 MATCH
  const hits = retrieveRelevantEpisodes({
    query: 'Fix edit failure in "src/core/orchestrator.js" [stale: old-block]',
    files: ['src/core/orchestrator.js'],
    workspace: 'C:/Projects/bk',
    limit: 3
  });

  assert(Array.isArray(hits), 'Should return an array');
  assert(hits.length === 3, `Expected top 3 episodes, got ${hits.length}`);
  assert(hits.every(h => h.files.includes('src/core/orchestrator.js')), 'Top 3 should prioritize orchestrator.js episodes');
  assert(hits.some(h => h.avoidPattern.includes('Inspect latest disk snippet')), 'Should surface avoidPattern text');

  const emptyHits = retrieveRelevantEpisodes({ query: '   ', files: [], limit: 3 });
  assert(Array.isArray(emptyHits) && emptyHits.length === 0, 'Empty query should return [] safely');

  console.log('✅ PASS: FTS5 Episodic Failure Memory stores, ranks, and sanitizes safely\n');
} catch (error) {
  console.error('❌ FAIL:', error.message, '\n');
  cleanup();
  process.exit(1);
}

// Test 12: Canonical DB path ignores unrelated process.cwd() when dbPath omitted
console.log('Test 12: Canonical DB resolution stays anchored away from unrelated cwd');
try {
  closeDatabase();
  const prevCwd = process.cwd();
  const prevEnvDb = process.env.AI_BRAIN_DB_PATH;
  const altDir = mkdtempSync(join(tmpdir(), 'bk-alt-cwd-'));
  const overrideDb = join(altDir, 'override_canonical.db');
  try {
    assert(CANONICAL_DB_PATH === resolve(prevCwd, 'operational_state.db'), `Expected canonical DB inside repo root, got ${CANONICAL_DB_PATH}`);
    process.chdir(altDir);
    process.env.AI_BRAIN_DB_PATH = overrideDb;
    initDatabase();
    assert(existsSync(overrideDb), 'No-arg initDatabase should honor AI_BRAIN_DB_PATH override cleanly');
    assert(!existsSync(join(altDir, 'operational_state.db')), 'No-arg initDatabase must NEVER create operational_state.db inside arbitrary workspace cwd');
    closeDatabase();
  } finally {
    process.chdir(prevCwd);
    if (prevEnvDb === undefined) delete process.env.AI_BRAIN_DB_PATH;
    else process.env.AI_BRAIN_DB_PATH = prevEnvDb;
    rmSync(altDir, { recursive: true, force: true });
  }
  console.log('✅ PASS: Canonical DB path stays independent of workspace cwd\n');
} catch (error) {
  console.error('❌ FAIL:', error.message, '\n');
  cleanup();
  process.exit(1);
}

// Cleanup
cleanup();

console.log('═══════════════════════════════════════');
console.log('✅ ALL STORAGE TESTS PASSED (12/12)');
console.log('═══════════════════════════════════════\n');
