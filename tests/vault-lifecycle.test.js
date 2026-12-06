import test from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { initDatabase, closeDatabase, getDatabase } from '../src/storage/db.js';
import { setVaultRoot, VAULT_ROOT } from '../src/storage/vault.js';
import { searchNotes } from '../src/storage/fts.js';
import { createConsultation, submitConsultationResponse } from '../src/core/state-machines.js';
import { VaultIndexer } from '../src/core/vault-indexer.js';
import { Reconciler } from '../src/core/reconciler.js';

const TEST_DB = `test_vault_lifecycle_${Date.now()}.db`;

function cleanupDb() {
  closeDatabase();
  for (const suffix of ['', '-shm', '-wal']) {
    const file = `${TEST_DB}${suffix}`;
    if (fs.existsSync(file)) {
      try { fs.unlinkSync(file); } catch {}
    }
  }
}

test('Slice 6: Live Obsidian FTS5 Watcher, Consultation Distillation & ADR', async (t) => {
  const prevVault = VAULT_ROOT;
  const tmpVault = fs.mkdtempSync(path.join(os.tmpdir(), 'bk-vault-'));
  setVaultRoot(tmpVault);
  cleanupDb();
  const db = initDatabase(TEST_DB);

  t.after(() => {
    setVaultRoot(prevVault);
    cleanupDb();
    fs.rmSync(tmpVault, { recursive: true, force: true });
  });

  await t.test('1. Hash-checked incremental indexer populates notes_fts and skips unchanged notes', async () => {
    fs.mkdirSync(path.join(tmpVault, '00_SYSTEM'), { recursive: true });
    fs.writeFileSync(
      path.join(tmpVault, '00_SYSTEM', 'architecture.md'),
      '# Auth Architecture\nUses monotonic fenced lease tokens across SQLite WAL.\n\n## Failover\nRotates ClaudeSwitch accounts before Gemini cooldown.\n',
      'utf-8'
    );

    const indexer = new VaultIndexer({ vaultRoot: tmpVault, db });
    const first = await indexer.syncOnce();
    assert.strictEqual(first.indexed, 1);
    assert.strictEqual(first.skipped, 0);

    const hits = searchNotes('monotonic', 5);
    assert.ok(hits.length >= 1, 'FTS5 searchNotes must find newly indexed note');
    assert.ok(hits.some(h => h.note_path.includes('architecture.md')));

    const second = await indexer.syncOnce();
    assert.strictEqual(second.indexed, 0, 'Unchanged file SHA-256 must skip re-indexing');
    assert.strictEqual(second.skipped, 1);

    // Modify file -> re-index picks up new term cleanly
    fs.writeFileSync(
      path.join(tmpVault, '00_SYSTEM', 'architecture.md'),
      '# Auth Architecture\nUpdated quantum_beacon_xyz token logic.\n',
      'utf-8'
    );
    const third = await indexer.syncOnce();
    assert.strictEqual(third.indexed, 1);
    const updatedHits = searchNotes('quantum_beacon_xyz', 5);
    assert.ok(updatedHits.length >= 1, 'FTS5 searchNotes must reflect edited content');
    assert.strictEqual(searchNotes('monotonic', 5).length, 0, 'Stale FTS5 tokens must be replaced on re-index');
  });

  await t.test('2. Live fs.watch auto-indexes vault writes within <2s without manual trigger', async () => {
    const indexer = new VaultIndexer({ vaultRoot: tmpVault, db, debounceMs: 80 });
    await indexer.syncOnce();
    indexer.startWatcher();

    try {
      fs.writeFileSync(
        path.join(tmpVault, '00_SYSTEM', 'live_watch_note.md'),
        '# Live Note\nContains unique_live_watcher_marker_7788.\n',
        'utf-8'
      );

      let found = [];
      const deadline = Date.now() + 2000;
      while (Date.now() < deadline) {
        found = searchNotes('unique_live_watcher_marker_7788', 5);
        if (found.length > 0) break;
        await new Promise(r => setTimeout(r, 60));
      }
      assert.ok(found.length > 0, 'Live watcher must index new markdown note into FTS5 under 2 seconds');
    } finally {
      indexer.stopWatcher();
    }
  });

  await t.test('3. Watcher survives transient OneDrive EBUSY/EPERM read failure cleanly', async () => {
    fs.writeFileSync(path.join(tmpVault, '00_SYSTEM', 'locked.md'), '# Locked\nInitial text\n', 'utf-8');
    let calls = 0;
    const flakyReader = (filePath) => {
      calls++;
      if (filePath.includes('locked.md') && calls === 1) {
        const err = new Error('EBUSY: resource busy');
        err.code = 'EBUSY';
        throw err;
      }
      return fs.readFileSync(filePath, 'utf-8');
    };
    const indexer = new VaultIndexer({ vaultRoot: tmpVault, db, readFileSyncFn: flakyReader, retryDelayMs: 5 });
    const res = await indexer.syncOnce();
    assert.ok(res.indexed >= 1, 'Transient EBUSY retry should succeed cleanly without crashing daemon');
  });

  await t.test('4. Reconciler distills completed consultations into INBOX/PENDING_MEMORY_UPDATES and memory_updates table', async () => {
    const consult = createConsultation({
      taskId: null,
      title: 'Distillation Architecture Pattern',
      question: 'Summarize lease fencing pattern',
      contextSnapshot: JSON.stringify({ provider: 'claude', threadId: 'claude:distill_1' })
    });
    submitConsultationResponse(
      consult.id,
      '````xml\n<result>\n  <status>DONE</status>\n  <summary>Monotonic lease_token prevents stale workers from overwriting newer consultation claims.</summary>\n</result>\n````',
      { provider: 'claude', threadId: 'claude:distill_1' }
    );

    const reconciler = new Reconciler();
    await reconciler.reconcile();

    const rows = db.prepare("SELECT * FROM memory_updates WHERE source_type = 'CONSULTATION' AND source_id = ?").all(consult.id);
    assert.strictEqual(rows.length, 1, 'Must record distilled consultation in memory_updates');
    const inboxDir = path.join(tmpVault, 'INBOX', 'PENDING_MEMORY_UPDATES');
    const files = fs.existsSync(inboxDir) ? fs.readdirSync(inboxDir) : [];
    assert.ok(files.some(f => f.endsWith('.md')), 'Must stage markdown distillation note in INBOX/PENDING_MEMORY_UPDATES');

    // Re-running reconcile must remain idempotent (never duplicate memory_updates)
    await reconciler.reconcile();
    const rowsAfter = db.prepare("SELECT * FROM memory_updates WHERE source_type = 'CONSULTATION' AND source_id = ?").all(consult.id);
    assert.strictEqual(rowsAfter.length, 1);
  });

  await t.test('5. ADR 0009 exists documenting everyday Chrome, ClaudeSwitch, Gemini bundle & FTS5 lifecycle', () => {
    const adrPath = path.resolve('docs/decisions/0009-self-healing-everyday-chrome-and-claudeswitch.md');
    assert.ok(fs.existsSync(adrPath), 'ADR 0009 must exist');
    const txt = fs.readFileSync(adrPath, 'utf-8');
    assert.ok(txt.includes('ClaudeSwitch') && txt.includes('Gemini Neon') && txt.includes('notes_fts'));
  });
});
