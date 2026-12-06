import test from 'node:test';
import assert from 'node:assert';
import { initDatabase, getDatabase } from '../src/storage/db.js';
import { getActiveThread, getRecentActiveThread, recordThreadTurn, retireThread, decideChatLifecycle } from '../src/storage/threads.js';

initDatabase();
const db = getDatabase();
const testThreadId = `test_thread_${Date.now()}`;

test('Thread Affinity & Chat Continuity Storage', async (t) => {
  await t.test('Test 1: Create new thread on turn 1', () => {
    const thread = recordThreadTurn(testThreadId, 'task_1', 'https://claude.ai/chat/uuid-111');
    assert.strictEqual(thread.id, testThreadId);
    assert.strictEqual(thread.task_id, 'task_1');
    assert.strictEqual(thread.chat_url, 'https://claude.ai/chat/uuid-111');
    assert.strictEqual(thread.turn_count, 1);
    assert.strictEqual(thread.status, 'ACTIVE');
  });

  await t.test('Test 2: Retrieve active thread', () => {
    const thread = getActiveThread(testThreadId);
    assert.ok(thread);
    assert.strictEqual(thread.chat_url, 'https://claude.ai/chat/uuid-111');
  });

  await t.test('Test 3: Increment turns on same thread', () => {
    const updated = recordThreadTurn(testThreadId, 'task_1', 'https://claude.ai/chat/uuid-111');
    assert.strictEqual(updated.turn_count, 2);
  });

  await t.test('Test 4: Retire thread', () => {
    retireThread(testThreadId);
    const thread = getActiveThread(testThreadId);
    assert.strictEqual(thread, null);
  });

  await t.test('Test 5: Chat coalescing reuses recent active thread on same provider', () => {
    const coalesceId = `claude:coalesce_${Date.now()}`;
    recordThreadTurn(coalesceId, 'task_coalesce', 'https://claude.ai/chat/uuid-coalesce');

    const result = decideChatLifecycle({
      provider: 'claude',
      coalesce: true,
      forceNewChat: false,
      coalesceWindowSec: 600
    });

    assert.strictEqual(result.action, 'SAME');
    assert.strictEqual(result.continueChat, true);
    assert.strictEqual(result.forceNewChat, false);
    assert.strictEqual(result.chatUrl, 'https://claude.ai/chat/uuid-coalesce');
    assert.strictEqual(result.reason, 'coalesced_recent_chat');

    retireThread(coalesceId);
  });

  await t.test('Test 6: Chat coalescing honors forceNewChat override', () => {
    const coalesceId = `gemini:coalesce_${Date.now()}`;
    recordThreadTurn(coalesceId, 'task_coalesce_gemini', 'https://gemini.google.com/app/uuid-gemini');

    const result = decideChatLifecycle({
      provider: 'gemini',
      forceNewChat: true,
      coalesceWindowSec: 600
    });

    assert.strictEqual(result.action, 'NEW');
    assert.strictEqual(result.continueChat, false);
    assert.strictEqual(result.forceNewChat, true);

    retireThread(coalesceId);
  });
});
