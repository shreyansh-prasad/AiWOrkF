import test from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import vm from 'node:vm';
import path from 'node:path';
import { initDatabase, closeDatabase } from '../src/storage/db.js';
import { getActiveThread, recordThreadTurn, retireThread, decideChatLifecycle } from '../src/storage/threads.js';
import { RemoteMCPServer } from '../src/mcp/remote-server.js';

const TEST_DB = `test_chat_lifecycle_${Date.now()}.db`;
const TEST_PORT = 4139;

function cleanupDb() {
  closeDatabase();
  for (const suffix of ['', '-shm', '-wal']) {
    const file = `${TEST_DB}${suffix}`;
    if (fs.existsSync(file)) {
      try { fs.unlinkSync(file); } catch {}
    }
  }
}

test('Automatic NEW vs SAME Chat Lifecycle Policy', async (t) => {
  cleanupDb();
  initDatabase(TEST_DB);

  t.after(() => {
    cleanupDb();
  });

  await t.test('1. Standalone fresh ask defaults to NEW persistent/grouped chat unless smoke-test or explicit ephemeral', () => {
    const decision = decideChatLifecycle({
      provider: 'claude',
      mode: 'analysis'
    });
    assert.strictEqual(decision.action, 'NEW');
    assert.strictEqual(decision.forceNewChat, true);
    assert.strictEqual(decision.continueChat, false);
    assert.strictEqual(decision.ephemeral, false, 'Real analysis chats default to non-ephemeral so Claude groups into Antigravity & Gemini saves to History');
    assert.strictEqual(decision.reason, 'fresh_task');

    const smokeDecision = decideChatLifecycle({
      provider: 'claude',
      mode: 'analysis',
      question: 'Reply with CLAUDE_OK and nothing else.'
    });
    assert.strictEqual(smokeDecision.ephemeral, true, 'Smoke tests default to ephemeral auto-cleanup');

    const explicitEphemeral = decideChatLifecycle({
      provider: 'gemini',
      mode: 'analysis',
      ephemeral: true
    });
    assert.strictEqual(explicitEphemeral.ephemeral, true, 'Explicit ephemeral=true still enables Temporary Chat');

    const persistentEdit = decideChatLifecycle({
      provider: 'claude',
      mode: 'edit'
    });
    assert.strictEqual(persistentEdit.ephemeral, false, 'Edit mode must remain persistent for resume/apply');
  });

  await t.test('2. Bound sessionKey reuses SAME chat while fresh, and resets to NEW on TTL, turn cap, or mode/error shift', () => {
    const key = 'session_feature_x';
    const fullThreadId = `claude:${key}`;
    recordThreadTurn(fullThreadId, key, 'https://claude.ai/chat/uuid-same-1');

    const same = decideChatLifecycle({
      provider: 'claude',
      mode: 'analysis',
      sessionKey: key,
      previousMode: 'analysis'
    });
    assert.strictEqual(same.action, 'SAME');
    assert.strictEqual(same.continueChat, true);
    assert.strictEqual(same.forceNewChat, false);
    assert.strictEqual(same.chatUrl, 'https://claude.ai/chat/uuid-same-1');

    // Mode shift forces NEW chat
    const modeShift = decideChatLifecycle({
      provider: 'claude',
      mode: 'propose',
      previousMode: 'edit',
      sessionKey: key
    });
    assert.strictEqual(modeShift.action, 'NEW');
    assert.strictEqual(modeShift.forceNewChat, true);
    assert.strictEqual(modeShift.reason, 'mode_or_provider_shift');

    // Fresh active thread hitting turn limit (>= 12 turns resets)
    const turnKey = 'session_turn_cap';
    const turnThreadId = `claude:${turnKey}`;
    for (let i = 0; i < 12; i++) recordThreadTurn(turnThreadId, turnKey, 'https://claude.ai/chat/uuid-same-2');
    const saturated = decideChatLifecycle({
      provider: 'claude',
      mode: 'analysis',
      sessionKey: turnKey,
      maxTurns: 12
    });
    assert.strictEqual(saturated.action, 'NEW');
    assert.strictEqual(saturated.reason, 'turn_limit_exceeded');
    assert.strictEqual(getActiveThread(turnThreadId), null, 'Saturated thread must be retired cleanly');

    // Idle TTL (>1800s) forces NEW chat
    const ttlThread = 'gemini:session_ttl_test';
    recordThreadTurn(ttlThread, 'session_ttl_test', 'https://gemini.google.com/app/old123');
    const futureNow = Math.floor(Date.now() / 1000) + 1900;
    const expired = decideChatLifecycle({
      provider: 'gemini',
      mode: 'analysis',
      sessionKey: 'session_ttl_test',
      idleTtlSec: 1800,
      nowSec: futureNow
    });
    assert.strictEqual(expired.action, 'NEW');
    assert.strictEqual(expired.reason, 'idle_ttl_exceeded');
    assert.strictEqual(getActiveThread(ttlThread), null, 'Expired idle thread must be retired');
    retireThread(fullThreadId);
  });

  await t.test('3. /api/ask uses NEW chat for unrelated omits and SAME chat for bound sessionKey follow-ups', async () => {
    const server = new RemoteMCPServer({ port: TEST_PORT });
    await server.start();
    const dispatched = [];
    const controller = new AbortController();

    const worker = (async () => {
      let count = 0;
      while (count < 3 && !controller.signal.aborted) {
        const pRes = await fetch(`http://127.0.0.1:${TEST_PORT}/api/pending`);
        const pData = await pRes.json();
        if (!pData.pending || !pData.consultation) {
          await new Promise(r => setTimeout(r, 25));
          continue;
        }
        const job = pData.consultation;
        dispatched.push(job);
        await fetch(`http://127.0.0.1:${TEST_PORT}/api/claim`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ consultationId: job.id, agentName: 'policy_worker' })
        });
        await fetch(`http://127.0.0.1:${TEST_PORT}/api/respond`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            consultationId: job.id,
            responseText: `<result><status>DONE</status><summary>Reply ${count + 1}</summary></result>`,
            metadata: {
              provider: 'gemini',
              threadId: job.threadId,
              chatUrl: `https://gemini.google.com/app/thread_${job.threadId}`
            }
          })
        });
        count++;
      }
    })();

    try {
      // Call 1: no forceNewChat, no sessionKey -> MUST default to NEW chat (not hijack open tab!)
      await fetch(`http://127.0.0.1:${TEST_PORT}/api/ask`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ question: 'Unrelated task A', provider: 'gemini', sessionKey: 'sess_alpha', noBridge: true })
      });
      // Call 2: same sessionKey='sess_alpha' -> MUST reuse SAME chat URL!
      await fetch(`http://127.0.0.1:${TEST_PORT}/api/ask`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ question: 'Follow-up on task A', provider: 'gemini', sessionKey: 'sess_alpha', noBridge: true })
      });
      // Call 3: standalone no sessionKey & no forceNewChat -> MUST start NEW chat!
      await fetch(`http://127.0.0.1:${TEST_PORT}/api/ask`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ question: 'Standalone unrelated task B', provider: 'gemini', noBridge: true })
      });

      await worker;
      assert.strictEqual(dispatched[0].forceNewChat, true);
      assert.strictEqual(dispatched[0].continueChat, false);
      assert.strictEqual(dispatched[0].ephemeral, false, 'Bound sessionKey must remain persistent & resumable');

      assert.strictEqual(dispatched[1].forceNewChat, false);
      assert.strictEqual(dispatched[1].continueChat, true);
      assert.strictEqual(dispatched[1].ephemeral, false);
      assert.strictEqual(dispatched[1].chatUrl, 'https://gemini.google.com/app/thread_gemini:sess_alpha');

      assert.strictEqual(dispatched[2].forceNewChat, true, 'Standalone fresh task without --new must start NEW chat');
      assert.strictEqual(dispatched[2].continueChat, false);
      assert.strictEqual(dispatched[2].ephemeral, false, 'Standalone Gemini task saves in History by default so user can see Neon chats');
    } finally {
      controller.abort();
      await server.stop();
    }
  });

  await t.test('4. gemini-content.js disables Temporary chat for normal Neon queries and records observedModel', async () => {
    const code = fs.readFileSync(path.resolve('extension/gemini-content.js'), 'utf-8');
    let toggledTemporaryOff = false;
    const tempBtn = {
      tagName: 'BUTTON',
      offsetWidth: 40,
      offsetHeight: 24,
      getBoundingClientRect: () => ({ left: 0, top: 0, width: 40, height: 24 }),
      getClientRects: () => [{ left: 0, top: 0, width: 40, height: 24 }],
      getAttribute: (k) => (k === 'aria-label' ? 'Temporary chat' : (k === 'aria-pressed' ? 'true' : null)),
      classList: { contains: () => false },
      click: () => { toggledTemporaryOff = true; }
    };

    const ctx = vm.createContext({
      window: {
        location: { href: 'https://gemini.google.com/app', pathname: '/app' },
        getComputedStyle: () => ({ display: 'block', visibility: 'visible', opacity: '1' }),
        addEventListener() {}
      },
      document: {
        body: { innerText: '' },
        querySelector: () => null,
        querySelectorAll: (sel) => (String(sel).includes('Temporary chat') ? [tempBtn] : []),
        createElement: () => ({ style: {} }),
        head: { appendChild() {} }
      },
      chrome: {
        runtime: {
          connect: () => ({ onDisconnect: { addListener() {} } }),
          onMessage: { addListener() {} },
          sendMessage: (_m, cb) => cb && cb({ ok: true })
        },
        storage: { local: { get: (_k, cb) => cb && cb({}), set() {} } }
      },
      MutationObserver: class { observe() {} disconnect() {} },
      console: { log() {}, warn() {}, error() {} },
      setTimeout, clearTimeout, setInterval: () => 1, clearInterval: () => {},
      globalThis: {}
    });
    ctx.globalThis = ctx;
    vm.runInContext(code, ctx);

    await ctx.enableGeminiTemporaryChatIfNeeded({ mode: 'analysis' });
    assert.strictEqual(toggledTemporaryOff, true, 'Must turn OFF Temporary chat for default Neon analysis so it saves in Gemini History');

    toggledTemporaryOff = false;
    let enabledTempOnExplicit = false;
    tempBtn.getAttribute = (k) => (k === 'aria-label' ? 'Temporary chat' : (k === 'aria-pressed' ? 'false' : null));
    tempBtn.click = () => { enabledTempOnExplicit = true; };
    await ctx.enableGeminiTemporaryChatIfNeeded({ mode: 'analysis', ephemeral: true });
    assert.strictEqual(enabledTempOnExplicit, true, 'Must still enable Temporary chat when explicit ephemeral: true');

    const bgCode = fs.readFileSync(path.resolve('extension/background.js'), 'utf-8');
    assert.ok(code.includes('observedModel') && bgCode.includes('observedModel'), 'Gemini execution and metadata must record observedModel proof');
  });

  await t.test('5. isExactNeonLabel matches spaceless GeminiNeon and GeminiFast picker labels', () => {
    const code = fs.readFileSync(path.resolve('extension/gemini-content.js'), 'utf-8');
    const ctx = vm.createContext({
      window: { location: { href: 'https://gemini.google.com/app', pathname: '/app' }, addEventListener() {} },
      document: { body: { innerText: '' }, querySelector: () => null, querySelectorAll: () => [], createElement: () => ({ style: {} }), head: { appendChild() {} } },
      chrome: { runtime: { connect: () => ({ onDisconnect: { addListener() {} } }), onMessage: { addListener() {} }, sendMessage() {} }, storage: { local: { get: (_k, cb) => cb && cb({}), set() {} } } },
      MutationObserver: class { observe() {} disconnect() {} },
      console: { log() {}, warn() {}, error() {} },
      setTimeout, clearTimeout, setInterval: () => 1, clearInterval: () => {},
      globalThis: {}
    });
    ctx.globalThis = ctx;
    vm.runInContext(code, ctx);

    assert.strictEqual(ctx.isExactNeonLabel('GeminiNeon', 'Neon'), true);
    assert.strictEqual(ctx.isExactNeonLabel('GeminiNeon\nThinking level', 'Neon'), true);
    assert.strictEqual(ctx.isExactNeonLabel('GeminiFast', 'Fast'), true);
    assert.strictEqual(ctx.isExactNeonLabel('GeminiThinking', 'Neon'), false);
  });
});
