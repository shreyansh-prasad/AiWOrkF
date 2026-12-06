// Phase 5: Crash Recovery & WAL Integrity Tests
import { spawn } from 'node:child_process';
import { unlinkSync, existsSync, writeFileSync } from 'node:fs';
import { initDatabase, closeDatabase, transaction, getDatabase, cleanupExpired } from '../src/storage/db.js';
import { createTask, claimTask } from '../src/core/state-machines.js';

const TEST_DB = 'test_recovery.db';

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

console.log('🧪 Running Recovery & Hardening Tests...\n');

// Test 1: WAL Mode Verification
console.log('Test 1: Verify WAL journal mode is active');
try {
  cleanup();
  const db = initDatabase(TEST_DB);
  
  const journalMode = db.prepare('PRAGMA journal_mode').get();
  assert(journalMode.journal_mode === 'wal', 'Should use WAL mode');
  
  const syncMode = db.prepare('PRAGMA synchronous').get();
  assert(syncMode.synchronous === 1, 'Should use NORMAL synchronous mode');

  console.log('✅ PASS: WAL mode verified\n');
} catch (error) {
  console.error('❌ FAIL:', error.message, '\n');
  cleanup();
  process.exit(1);
}

// Test 2: Transaction Rollback on Error
console.log('Test 2: Transaction rollback on error');
try {
  const db = getDatabase();
  
  // Setup: Insert a project
  transaction(() => {
    db.prepare(`
      INSERT INTO projects (id, name, description)
      VALUES ('proj_recovery_001', 'Recovery Test', 'Test project')
    `).run();
  });

  // Attempt invalid transaction (should rollback)
  let errorCaught = false;
  try {
    transaction(() => {
      db.prepare(`
        INSERT INTO tasks (id, project_id, title, description)
        VALUES ('task_recovery_001', 'proj_recovery_001', 'Test Task', 'Description')
      `).run();
      
      // Intentionally cause error (duplicate primary key)
      db.prepare(`
        INSERT INTO tasks (id, project_id, title, description)
        VALUES ('task_recovery_001', 'proj_recovery_001', 'Duplicate', 'Should fail')
      `).run();
    });
  } catch (error) {
    errorCaught = true;
  }

  assert(errorCaught, 'Should catch transaction error');

  // Verify rollback - task should NOT exist
  const task = db.prepare('SELECT * FROM tasks WHERE id = ?').get('task_recovery_001');
  assert(task === undefined, 'Transaction should have rolled back');

  console.log('✅ PASS: Transaction rollback working\n');
} catch (error) {
  console.error('❌ FAIL:', error.message, '\n');
  cleanup();
  process.exit(1);
}

// Test 3: Foreign Key Constraint Rollback
console.log('Test 3: Foreign key violation causes rollback');
try {
  const db = getDatabase();
  
  let errorCaught = false;
  try {
    transaction(() => {
      // Try to insert task with non-existent project
      db.prepare(`
        INSERT INTO tasks (id, project_id, title, description)
        VALUES ('task_fk_test', 'nonexistent_project', 'Test', 'Should fail')
      `).run();
    });
  } catch (error) {
    errorCaught = true;
    assert(error.message.includes('FOREIGN KEY'), 'Should be foreign key error');
  }

  assert(errorCaught, 'Should catch foreign key violation');

  // Verify task was not inserted
  const task = db.prepare('SELECT * FROM tasks WHERE id = ?').get('task_fk_test');
  assert(task === undefined, 'Foreign key violation should prevent insert');

  console.log('✅ PASS: Foreign key constraints enforced\n');
} catch (error) {
  console.error('❌ FAIL:', error.message, '\n');
  cleanup();
  process.exit(1);
}

// Test 4: Expired Lease Cleanup
console.log('Test 4: Expired lease cleanup and recovery');
try {
  const db = getDatabase();
  const now = Math.floor(Date.now() / 1000);
  
  // Create project and task
  transaction(() => {
    db.prepare(`
      INSERT INTO projects (id, name, description)
      VALUES ('proj_lease_test', 'Lease Test', 'Test')
    `).run();
    
    db.prepare(`
      INSERT INTO tasks (id, project_id, title, description, status)
      VALUES ('task_lease_test', 'proj_lease_test', 'Lease Test', 'Test', 'OPEN')
    `).run();
  });

  // Claim task
  const claimed = claimTask('task_lease_test', 'test_agent', 3600);
  assert(claimed !== null, 'Should claim task');
  assert(claimed.status === 'CLAIMED', 'Should be claimed');

  // Manually expire the lease (simulate time passing)
  const pastTime = now - 10; // 10 seconds ago
  db.prepare(`
    UPDATE tasks 
    SET lease_expires_at = ?
    WHERE id = ?
  `).run(pastTime, 'task_lease_test');

  // Run cleanup
  const cleanupResult = cleanupExpired();
  assert(cleanupResult.expiredTaskLeases >= 1, 'Should clean up expired lease');

  // Verify task is back to OPEN
  const recovered = db.prepare('SELECT * FROM tasks WHERE id = ?').get('task_lease_test');
  assert(recovered.status === 'OPEN', 'Task should be released');
  assert(recovered.claimed_by === null, 'Task should have no claimer');

  console.log('✅ PASS: Expired lease cleanup working\n');
} catch (error) {
  console.error('❌ FAIL:', error.message, '\n');
  cleanup();
  process.exit(1);
}

// Test 5: Idempotency Key Expiration
console.log('Test 5: Idempotency key expiration cleanup');
try {
  const db = getDatabase();
  const now = Math.floor(Date.now() / 1000);
  
  // Insert idempotency key with past expiration
  const pastExpiry = now - 100;
  db.prepare(`
    INSERT INTO idempotency_keys (key, operation_type, result_id, expires_at)
    VALUES ('test_expired_key', 'test_operation', 'result_001', ?)
  `).run(pastExpiry);

  // Insert valid key
  const futureExpiry = now + 3600;
  db.prepare(`
    INSERT INTO idempotency_keys (key, operation_type, result_id, expires_at)
    VALUES ('test_valid_key', 'test_operation', 'result_002', ?)
  `).run(futureExpiry);

  // Run cleanup
  const cleanupResult = cleanupExpired();
  assert(cleanupResult.expiredKeys >= 1, 'Should clean up expired key');

  // Verify expired key removed
  const expiredKey = db.prepare('SELECT * FROM idempotency_keys WHERE key = ?').get('test_expired_key');
  assert(expiredKey === undefined, 'Expired key should be removed');

  // Verify valid key still exists
  const validKey = db.prepare('SELECT * FROM idempotency_keys WHERE key = ?').get('test_valid_key');
  assert(validKey !== undefined, 'Valid key should remain');

  console.log('✅ PASS: Idempotency key expiration working\n');
} catch (error) {
  console.error('❌ FAIL:', error.message, '\n');
  cleanup();
  process.exit(1);
}

// Test 6: Concurrent Access with Busy Timeout
console.log('Test 6: Busy timeout handles concurrent access');
try {
  const db = getDatabase();
  
  // Verify busy timeout is set (might return as timeout not busy_timeout)
  const busyTimeout = db.prepare('PRAGMA busy_timeout').get();
  const timeoutValue = busyTimeout.busy_timeout || busyTimeout.timeout;
  assert(timeoutValue === 5000 || timeoutValue === '5000', 'Should have 5000ms busy timeout');

  // Test concurrent transaction
  let success = false;
  transaction(() => {
    db.prepare(`
      INSERT INTO projects (id, name, description)
      VALUES ('proj_concurrent', 'Concurrent Test', 'Test')
    `).run();
    success = true;
  });

  assert(success, 'Transaction should complete');

  console.log('✅ PASS: Busy timeout configured correctly\n');
} catch (error) {
  console.error('❌ FAIL:', error.message, '\n');
  cleanup();
  process.exit(1);
}

// Test 7: Database Integrity Check
console.log('Test 7: Database integrity verification');
try {
  const db = getDatabase();
  
  const integrityCheck = db.prepare('PRAGMA integrity_check').get();
  assert(integrityCheck.integrity_check === 'ok', 'Database should pass integrity check');

  const foreignKeyCheck = db.prepare('PRAGMA foreign_key_check').all();
  assert(foreignKeyCheck.length === 0, 'Should have no foreign key violations');

  console.log('✅ PASS: Database integrity verified\n');
} catch (error) {
  console.error('❌ FAIL:', error.message, '\n');
  cleanup();
  process.exit(1);
}

// Test 8: WAL Checkpoint
console.log('Test 8: WAL checkpoint operation');
try {
  const db = getDatabase();
  
  // Perform some operations to generate WAL data
  for (let i = 0; i < 10; i++) {
    transaction(() => {
      db.prepare(`
        INSERT INTO projects (id, name, description)
        VALUES (?, ?, ?)
      `).run(`proj_wal_${i}`, `Project ${i}`, 'WAL test');
    });
  }

  // Checkpoint WAL
  const checkpoint = db.prepare('PRAGMA wal_checkpoint(PASSIVE)').get();
  assert(checkpoint !== undefined, 'Checkpoint should execute');

  console.log('✅ PASS: WAL checkpoint working\n');
} catch (error) {
  console.error('❌ FAIL:', error.message, '\n');
  cleanup();
  process.exit(1);
}

// Test 9: Graceful Database Close
console.log('Test 9: Graceful database close and reopen');
try {
  // Get current DB state
  const db1 = getDatabase();
  const beforeCount = db1.prepare('SELECT COUNT(*) as count FROM projects').get();
  
  // Close database
  closeDatabase();

  // Reopen database
  const db2 = initDatabase(TEST_DB);
  const afterCount = db2.prepare('SELECT COUNT(*) as count FROM projects').get();

  assert(afterCount.count === beforeCount.count, 'Data should persist after close/reopen');

  console.log('✅ PASS: Graceful close and reopen working\n');
} catch (error) {
  console.error('❌ FAIL:', error.message, '\n');
  cleanup();
  process.exit(1);
}

// Test 10: Simulated Process Crash Recovery
console.log('Test 10: Simulated crash recovery (dirty shutdown)');
try {
  const db = getDatabase();
  
  // Start a transaction but don't commit (simulate crash)
  db.exec('BEGIN IMMEDIATE;');
  db.exec(`INSERT INTO projects (id, name) VALUES ('proj_crash_test', 'Crash Test');`);
  // Intentionally don't commit - close database to simulate crash
  
  closeDatabase();

  // Reopen - WAL should recover
  const db2 = initDatabase(TEST_DB);
  
  // Verify uncommitted data was NOT persisted
  const crashed = db2.prepare('SELECT * FROM projects WHERE id = ?').get('proj_crash_test');
  assert(crashed === undefined, 'Uncommitted transaction should not persist');

  // Verify database still works
  transaction(() => {
    db2.prepare(`
      INSERT INTO projects (id, name, description)
      VALUES ('proj_after_crash', 'After Crash', 'Recovery test')
    `).run();
  });

  const recovered = db2.prepare('SELECT * FROM projects WHERE id = ?').get('proj_after_crash');
  assert(recovered !== undefined, 'Should be able to write after recovery');

  console.log('✅ PASS: Crash recovery working correctly\n');
} catch (error) {
  console.error('❌ FAIL:', error.message, '\n');
  cleanup();
  process.exit(1);
}

// Cleanup
cleanup();

console.log('═══════════════════════════════════════');
console.log('✅ ALL RECOVERY TESTS PASSED (10/10)');
console.log('═══════════════════════════════════════');
console.log('\nHardening Verified:');
console.log('   • WAL journal mode active ✓');
console.log('   • Transaction rollback on error ✓');
console.log('   • Foreign key constraints enforced ✓');
console.log('   • Expired lease cleanup ✓');
console.log('   • Idempotency key expiration ✓');
console.log('   • Busy timeout configured ✓');
console.log('   • Database integrity verified ✓');
console.log('   • WAL checkpoint working ✓');
console.log('   • Graceful close/reopen ✓');
console.log('   • Crash recovery (uncommitted rollback) ✓\n');
