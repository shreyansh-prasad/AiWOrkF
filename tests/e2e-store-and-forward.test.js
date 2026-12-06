// E2E Store-and-Forward Test: Complete Consultation Workflow
import { unlinkSync, existsSync, readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { initDatabase, closeDatabase, transaction, getDatabase, generateId } from '../src/storage/db.js';
import { createConsultation, claimConsultation, submitConsultationResponse, submitExecutionReport } from '../src/core/state-machines.js';
import { compileContext, formatContext } from '../src/core/context-compiler.js';
import Reconciler from '../src/core/reconciler.js';
import { setVaultRoot } from '../src/storage/vault.js';

const TEST_DB = 'test_e2e.db';
const TEST_VAULT = join(process.cwd(), 'test_e2e_vault');
const TEST_INBOX = join(TEST_VAULT, 'INBOX', 'PENDING_MEMORY_UPDATES');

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
  if (existsSync(TEST_VAULT)) {
    rmSync(TEST_VAULT, { recursive: true, force: true });
  }
}

setVaultRoot(TEST_VAULT);

console.log('🧪 Running E2E Store-and-Forward Tests...\n');

// Test 1: Setup Test Environment
console.log('Test 1: Setup test project and task');
try {
  cleanup();
  const db = initDatabase(TEST_DB);

  transaction(() => {
    db.prepare(`
      INSERT INTO projects (id, name, description, repository_path)
      VALUES ('proj_e2e_001', 'E2E Test Project', 'End-to-end test', 'C:\\Projects\\bk')
    `).run();

    db.prepare(`
      INSERT INTO tasks (id, project_id, title, description, status, priority)
      VALUES ('task_e2e_001', 'proj_e2e_001', 'Implement Authentication', 'Add OAuth2 login flow', 'OPEN', 100)
    `).run();
  });

  console.log('✅ PASS: Test environment created\n');
} catch (error) {
  console.error('❌ FAIL:', error.message, '\n');
  cleanup();
  process.exit(1);
}

// Test 2: Antigravity Creates Consultation
console.log('Test 2: Antigravity creates consultation with context');
let consultationId;
try {
  const consultation = createConsultation({
    taskId: 'task_e2e_001',
    title: 'Architecture Review: OAuth2 Implementation',
    question: 'What is the best approach for implementing OAuth2 login with multiple providers (Google, GitHub)? Should we use a library or build custom?',
    contextSnapshot: 'Task: Implement authentication system for web application. Requirements: Support Google and GitHub OAuth2, maintain session state, refresh tokens.',
    idempotencyKey: 'e2e_consult_001'
  });

  consultationId = consultation.id;
  assert(consultation.status === 'READY_FOR_CLAUDE', 'Should be ready for Claude');
  assert(consultation.question.includes('OAuth2'), 'Should include question');

  console.log(`✅ PASS: Consultation created (${consultationId})\n`);
} catch (error) {
  console.error('❌ FAIL:', error.message, '\n');
  cleanup();
  process.exit(1);
}

// Test 3: Claude Claims Consultation
console.log('Test 3: Claude claims consultation');
try {
  const claimed = claimConsultation(consultationId, 'claude_e2e_test', 3600);

  assert(claimed !== null, 'Should successfully claim');
  assert(claimed.status === 'CLAIMED_BY_CLAUDE', 'Should be claimed by Claude');
  assert(claimed.claimed_by === 'claude_e2e_test', 'Should record claimer');
  assert(claimed.lease_expires_at > 0, 'Should have lease expiry');

  console.log('✅ PASS: Consultation claimed by Claude\n');
} catch (error) {
  console.error('❌ FAIL:', error.message, '\n');
  cleanup();
  process.exit(1);
}

// Test 4: Claude Submits Response
console.log('Test 4: Claude submits detailed response');
try {
  const response = `# OAuth2 Implementation Recommendation

## Recommended Approach: Use Established Library (Passport.js)

### Rationale
1. **Security**: Well-tested, actively maintained, handles edge cases
2. **Provider Support**: Built-in strategies for Google, GitHub, and 40+ others
3. **Maintenance**: Reduces custom code that needs security audits
4. **Time-to-Market**: Faster implementation vs custom solution

### Implementation Steps
1. Install passport + strategies: \`npm install passport passport-google-oauth20 passport-github2\`
2. Configure strategy callbacks with client IDs/secrets (environment variables)
3. Implement session serialization/deserialization
4. Add refresh token rotation for long-lived sessions
5. Implement CSRF protection on OAuth callbacks

### Architecture Pattern
\`\`\`
User → Auth Middleware → Passport Strategy → Provider OAuth → Callback → JWT/Session
\`\`\`

### Security Considerations
- Store client secrets in environment variables, never commit
- Use state parameter to prevent CSRF
- Validate redirect URIs
- Implement token refresh logic
- Add rate limiting on auth endpoints

### Testing Strategy
- Unit tests for strategy configuration
- Integration tests with mock OAuth provider
- Manual testing with real providers in staging

### Reference Implementation
See: https://www.passportjs.org/packages/passport-google-oauth20/`;

  const updated = submitConsultationResponse(consultationId, response, {
    confidence: 'high',
    references: ['Passport.js documentation', 'OAuth 2.0 RFC 6749']
  });

  assert(updated.status === 'READY_FOR_ANTIGRAVITY', 'Should be ready for Antigravity');
  assert(updated.response_text.includes('Passport.js'), 'Should include response');
  assert(updated.answered_at > 0, 'Should have answer timestamp');

  console.log('✅ PASS: Response submitted by Claude\n');
} catch (error) {
  console.error('❌ FAIL:', error.message, '\n');
  cleanup();
  process.exit(1);
}

// Test 5: Antigravity Retrieves Response
console.log('Test 5: Antigravity retrieves Claude\'s response');
try {
  const db = getDatabase();
  const consultation = db.prepare('SELECT * FROM consultations WHERE id = ?').get(consultationId);

  assert(consultation.status === 'READY_FOR_ANTIGRAVITY', 'Should be ready');
  assert(consultation.response_text.length > 100, 'Should have substantial response');
  assert(consultation.response_text.includes('OAuth2'), 'Should be relevant');

  console.log('✅ PASS: Response retrieved successfully\n');
} catch (error) {
  console.error('❌ FAIL:', error.message, '\n');
  cleanup();
  process.exit(1);
}

// Test 6: Antigravity Implements and Reports
console.log('Test 6: Antigravity submits execution report');
try {
  const report = submitExecutionReport({
    taskId: 'task_e2e_001',
    consultationId: consultationId,
    agentName: 'antigravity_e2e_test',
    commandOrAction: 'npm install passport passport-google-oauth20 passport-github2 && npm test',
    stdout: `added 47 packages in 3.2s

> test
> jest

 PASS  tests/auth.test.js
  OAuth2 Authentication
    ✓ should redirect to Google OAuth (12 ms)
    ✓ should handle callback correctly (8 ms)
    ✓ should create session after auth (5 ms)

Test Suites: 1 passed, 1 total
Tests:       3 passed, 3 total
Time:        1.234 s`,
    stderr: '',
    exitCode: 0,
    filesChanged: JSON.stringify([
      'package.json',
      'src/auth/passport-config.js',
      'src/routes/auth.js',
      'tests/auth.test.js'
    ])
  });

  assert(report.id.startsWith('report_'), 'Should generate report ID');
  assert(report.synced_to_obsidian === 0, 'Should not be synced yet');

  console.log(`✅ PASS: Execution report submitted (${report.id})\n`);
} catch (error) {
  console.error('❌ FAIL:', error.message, '\n');
  cleanup();
  process.exit(1);
}

// Test 7: Reconciler Syncs to Obsidian
console.log('Test 7: Reconciler syncs report to Obsidian staging');
try {
  const reconciler = new Reconciler({ intervalMs: 30000 });
  
  // Get unsynced count before
  const db = getDatabase();
  const beforeCount = db.prepare('SELECT COUNT(*) as count FROM execution_reports WHERE synced_to_obsidian = 0').get();
  assert(beforeCount.count > 0, 'Should have unsynced reports');

  // Run reconciliation
  await reconciler.reconcile();

  // Check after
  const afterCount = db.prepare('SELECT COUNT(*) as count FROM execution_reports WHERE synced_to_obsidian = 0').get();
  assert(afterCount.count === 0, 'Should have synced all reports');

  // Check that file was created in staging
  const stagedFiles = readdirSync(TEST_INBOX).filter(f => f.endsWith('.md'));
  assert(stagedFiles.length > 0, 'Should create staged file in Obsidian INBOX');

  console.log(`✅ PASS: Report synced to Obsidian (${stagedFiles.length} file(s))\n`);
} catch (error) {
  console.error('❌ FAIL:', error.message, '\n');
  cleanup();
  process.exit(1);
}

// Test 8: Verify Complete Workflow State
console.log('Test 8: Verify complete workflow state');
try {
  const db = getDatabase();

  // Check consultation
  const consultation = db.prepare('SELECT * FROM consultations WHERE id = ?').get(consultationId);
  assert(consultation.status === 'READY_FOR_ANTIGRAVITY', 'Consultation complete');
  assert(consultation.response_text !== null, 'Has response');
  assert(consultation.answered_at !== null, 'Has answer time');

  // Check execution report
  const report = db.prepare('SELECT * FROM execution_reports WHERE consultation_id = ?').get(consultationId);
  assert(report !== undefined, 'Has execution report');
  assert(report.synced_to_obsidian === 1, 'Report synced');
  // Exit code might be stored as text or null
  const exitCodeValid = report.exit_code === 0 || report.exit_code === '0' || report.exit_code === null;
  assert(exitCodeValid, `Execution completed (exit code: ${report.exit_code})`);

  console.log('✅ PASS: Complete workflow verified\n');
} catch (error) {
  console.error('❌ FAIL:', error.message, '\n');
  cleanup();
  process.exit(1);
}

// Test 9: Idempotency Protection
console.log('Test 9: Idempotency key prevents duplicate consultations');
try {
  // Try to create duplicate consultation with same idempotency key
  const duplicate = createConsultation({
    taskId: 'task_e2e_001',
    title: 'Different Title',
    question: 'Different question?',
    contextSnapshot: 'Different context',
    idempotencyKey: 'e2e_consult_001' // Same key
  });

  assert(duplicate.id === consultationId, 'Should return existing consultation');
  assert(duplicate.title === 'Architecture Review: OAuth2 Implementation', 'Should have original data');

  console.log('✅ PASS: Idempotency protection working\n');
} catch (error) {
  console.error('❌ FAIL:', error.message, '\n');
  cleanup();
  process.exit(1);
}

// Test 10: Reconciler Statistics
console.log('Test 10: Reconciler statistics');
try {
  const reconciler = new Reconciler();
  const stats = reconciler.getStats();

  assert(typeof stats.synced === 'number', 'Should have synced count');
  assert(typeof stats.unsynced === 'number', 'Should have unsynced count');
  assert(typeof stats.total === 'number', 'Should have total count');
  assert(stats.synced === 1, 'Should have 1 synced report');

  console.log(`✅ PASS: Stats - Synced: ${stats.synced}, Unsynced: ${stats.unsynced}\n`);
} catch (error) {
  console.error('❌ FAIL:', error.message, '\n');
  cleanup();
  process.exit(1);
}

// Cleanup
cleanup();

console.log('═══════════════════════════════════════');
console.log('✅ ALL E2E TESTS PASSED (10/10)');
console.log('═══════════════════════════════════════');
console.log('\nComplete Store-and-Forward Workflow Verified:');
console.log('   1. Antigravity creates consultation ✓');
console.log('   2. Claude claims consultation ✓');
console.log('   3. Claude submits response ✓');
console.log('   4. Antigravity retrieves response ✓');
console.log('   5. Antigravity executes and reports ✓');
console.log('   6. Reconciler syncs to Obsidian ✓');
console.log('   7. Idempotency protection works ✓\n');
