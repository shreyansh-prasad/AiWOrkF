import test from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import vm from 'node:vm';
import path from 'node:path';
import { initDatabase, closeDatabase } from '../src/storage/db.js';
import { getActiveThread, getActiveWorkspaceThread, recordThreadTurn, retireThread, decideChatLifecycle, classifyEphemeralPolicy } from '../src/storage/threads.js';
import { RemoteMCPServer } from '../src/mcp/remote-server.js';
import { runTask, consultDual } from '../src/core/orchestrator.js';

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

  await t.test('1. Sweet-spot classification: stateless one-offs use Ephemeral/Incognito while grounded tasks persist', () => {
    const decision = decideChatLifecycle({
      provider: 'claude',
      mode: 'analysis'
    });
    assert.strictEqual(decision.action, 'NEW');
    assert.strictEqual(decision.forceNewChat, true);
    assert.strictEqual(decision.continueChat, false);
    assert.strictEqual(decision.ephemeral, true, 'Stateless analysis without files/identity defaults to ephemeral Incognito/Temporary');
    assert.strictEqual(decision.threadId, null);
    assert.strictEqual(decision.reason, 'stateless_oneoff');

    // Passing workspaceRoot alone (default repoRoot) must NOT bypass stateless_oneoff
    const cwdOnly = decideChatLifecycle({
      provider: 'gemini',
      mode: 'analysis',
      workspaceRoot: process.cwd(),
      question: 'Explain the CAP theorem concisely.'
    });
    assert.strictEqual(cwdOnly.ephemeral, true);
    assert.strictEqual(cwdOnly.reason, 'stateless_oneoff');

    // Grounded codebase analysis persists in History / Antigravity group
    const grounded = decideChatLifecycle({
      provider: 'claude',
      mode: 'analysis',
      workspaceRoot: process.cwd(),
      files: ['src/storage/threads.js'],
      question: 'Audit chat lifecycle logic'
    });
    assert.strictEqual(grounded.ephemeral, false);
    assert.strictEqual(grounded.reason, 'workspace_grounded');

    const smokeDecision = decideChatLifecycle({
      provider: 'claude',
      mode: 'analysis',
      question: 'Reply with CLAUDE_OK and nothing else.'
    });
    assert.strictEqual(smokeDecision.ephemeral, true, 'Smoke tests default to ephemeral auto-cleanup');
    assert.strictEqual(smokeDecision.reason, 'smoke_check');

    const explicitEphemeral = decideChatLifecycle({
      provider: 'gemini',
      mode: 'edit',
      ephemeral: true
    });
    assert.strictEqual(explicitEphemeral.ephemeral, true, 'Explicit ephemeral=true still enables Temporary Chat');
    assert.strictEqual(explicitEphemeral.reason, 'explicit_ephemeral');

    const explicitPersist = decideChatLifecycle({
      provider: 'gemini',
      mode: 'analysis',
      persist: true,
      question: 'Save this brainstorming chat to history.'
    });
    assert.strictEqual(explicitPersist.ephemeral, false);
    assert.strictEqual(explicitPersist.reason, 'explicit_persist');

    const persistentEdit = decideChatLifecycle({
      provider: 'claude',
      mode: 'edit'
    });
    assert.strictEqual(persistentEdit.ephemeral, false, 'Edit mode must remain persistent for resume/apply');
    assert.strictEqual(persistentEdit.reason, 'continuity_mode');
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
      while (count < 4 && !controller.signal.aborted) {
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
      // Call 3: standalone stateless one-off (no sessionKey, no files, no persist) -> NEW ephemeral Temporary chat!
      const res3 = await fetch(`http://127.0.0.1:${TEST_PORT}/api/ask`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ question: 'Standalone unrelated task B', provider: 'gemini', noBridge: true })
      });
      const json3 = await res3.json();

      // Call 4: codebase/file-grounded analysis (files attached) -> NEW persistent History chat!
      const res4 = await fetch(`http://127.0.0.1:${TEST_PORT}/api/ask`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ question: 'Inspect auth boundary in src/mcp/auth.js', provider: 'gemini', files: ['src/mcp/auth.js'], noBridge: true })
      });
      const json4 = await res4.json();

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
      assert.strictEqual(dispatched[2].ephemeral, true, 'Stateless one-off Gemini query uses Temporary Chat via sweet-spot policy');
      assert.strictEqual(json3.ephemeral, true);
      assert.strictEqual(json3.lifecycleReason, 'stateless_oneoff');

      assert.strictEqual(dispatched[3].forceNewChat, true);
      assert.strictEqual(dispatched[3].ephemeral, false, 'File-grounded Gemini analysis saves in History so user can revisit it');
      assert.strictEqual(json4.ephemeral, false);
      assert.strictEqual(json4.lifecycleReason, 'workspace_grounded');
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

  await t.test('6. Sweet-spot policy guards sensitive inputs, fanout races, verifier isolation, non-pollution, auto-seed resume, and extension fail-closed checks', async () => {
    // P0: Sensitive override + conflict checks
    const sens = classifyEphemeralPolicy({ sensitive: true, mode: 'edit', files: ['src/auth.js'] });
    assert.strictEqual(sens.ephemeral, true);
    assert.strictEqual(sens.sensitive, true);
    assert.strictEqual(sens.reason, 'sensitive_guard');

    const envSens = classifyEphemeralPolicy({ files: ['.env.production'], question: 'Check settings' });
    assert.strictEqual(envSens.ephemeral, true);
    assert.strictEqual(envSens.sensitive, true);
    assert.strictEqual(envSens.reason, 'sensitive_guard');

    assert.throws(() => classifyEphemeralPolicy({ ephemeral: true, persist: true }), /Conflicting lifecycle flags/);
    assert.throws(() => classifyEphemeralPolicy({ sensitive: true, persist: true }), /Conflicting lifecycle flags/);

    // P2 & P3: Fanout & Verifier vs Gated Verifier
    assert.deepStrictEqual(
      classifyEphemeralPolicy({ parallel: true, files: ['src/a.js'] }),
      { ephemeral: true, sensitive: false, reason: 'fanout_branch' }
    );
    assert.deepStrictEqual(
      classifyEphemeralPolicy({ parallelHypotheses: true, mode: 'edit' }),
      { ephemeral: true, sensitive: false, reason: 'fanout_branch' }
    );
    assert.deepStrictEqual(
      classifyEphemeralPolicy({ role: 'verifier', mode: 'review', files: ['src/a.js'] }),
      { ephemeral: true, sensitive: false, reason: 'adhoc_blind_review' }
    );
    assert.deepStrictEqual(
      classifyEphemeralPolicy({ role: 'verifier', mode: 'review', sessionKey: 'gate_1', files: ['src/a.js'] }),
      { ephemeral: false, sensitive: false, reason: 'gated_verifier' }
    );

    // Non-pollution: ephemeral / sensitive calls inside a workspace must NEVER retire or overwrite active workspace thread
    const wsPath = path.resolve('C:/Projects/bk');
    const authorId = `claude:ws_test_${Date.now()}`;
    recordThreadTurn(authorId, 'task_ws', 'https://claude.ai/chat/active-author-uuid', {
      provider: 'claude',
      workspace: wsPath,
      role: 'author',
      mode: 'edit'
    });
    const oneOffInsideWs = decideChatLifecycle({
      provider: 'claude',
      mode: 'analysis',
      workspaceRoot: wsPath,
      forceNewChat: true,
      question: 'Explain event sourcing vs CQRS'
    });
    assert.strictEqual(oneOffInsideWs.ephemeral, true);
    assert.strictEqual(oneOffInsideWs.threadId, null);
    assert.strictEqual(oneOffInsideWs.reason, 'stateless_oneoff');
    const stillActive = getActiveWorkspaceThread('claude', wsPath, 'author');
    assert.ok(stillActive && stillActive.chat_url === 'https://claude.ai/chat/active-author-uuid', 'Active author thread must remain untouched after stateless one-off');

    // Orchestrator passthrough: omits forced ephemeral=false & propagates files in consultDual
    const capturedCalls = [];
    await runTask({
      question: 'Explain event sourcing cleanly',
      provider: 'gemini',
      noBridge: true,
      noAutoStart: true,
      dynamicPrompting: false,
      ensureDaemonFn: async () => ({ running: true }),
      askFn: async (payload) => {
        capturedCalls.push(payload);
        return { success: true, provider: 'gemini', consultationId: 'c_orch_1', responseText: 'Clear concise explanation of event sourcing.' };
      }
    });
    assert.strictEqual(capturedCalls[0].ephemeral, undefined, 'runTask must let server sweet-spot classify when ephemeral is unset');

    const dualCalls = [];
    await consultDual({
      question: 'Review package scripts',
      provider: 'claude',
      dual: false,
      files: ['package.json'],
      noBridge: true,
      noAutoStart: true,
      dynamicPrompting: false,
      ensureDaemonFn: async () => ({ running: true }),
      askFn: async (payload) => {
        dualCalls.push(payload);
        return { success: true, provider: 'claude', consultationId: 'c_dual_1', responseText: 'Scripts reviewed cleanly.' };
      }
    });
    assert.strictEqual(dualCalls[0].ephemeral, undefined);
    assert.deepStrictEqual(dualCalls[0].files, ['package.json']);
    assert.strictEqual(dualCalls[0].filesTouched, 1);
    assert.ok(dualCalls[0].question.includes('"private": true') || dualCalls[0].question.includes('package.json'), 'consultDual should attach explicit file contents when files[] is passed');

    // HTTP 400 on lifecycle conflict + auto_seed_after_ephemeral on /api/ask
    const conflictPort = 4149;
    const srv = new RemoteMCPServer({ port: conflictPort });
    await srv.start();
    try {
      const badRes = await fetch(`http://127.0.0.1:${conflictPort}/api/ask`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ question: 'Conflict test', provider: 'claude', ephemeral: true, persist: true })
      });
      assert.strictEqual(badRes.status, 400);
      const badJson = await badRes.json();
      assert.strictEqual(badJson.code, 'LIFECYCLE_CONFLICT');

      // Seed an ephemeral consultation in SQLite and verify --resume upgrades cleanly to fresh persistent auto-seed
      const controller = new AbortController();
      const dispatched = [];
      const worker = (async () => {
        while (!controller.signal.aborted) {
          try {
            const p = await fetch(`http://127.0.0.1:${conflictPort}/api/pending`, { signal: controller.signal });
            const d = await p.json();
            if (d.pending && d.consultation) {
              const item = d.consultation;
              dispatched.push(item);
              await fetch(`http://127.0.0.1:${conflictPort}/api/claim`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ consultationId: item.id, agentName: 'policy_worker_6' })
              });
              await fetch(`http://127.0.0.1:${conflictPort}/api/respond`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                  consultationId: item.id,
                  responseText: `Answer for ${item.id}: ephemeral summary point A.`,
                  metadata: { provider: item.provider, chatUrl: item.ephemeral ? null : 'https://gemini.google.com/app/persistent_seed_1' }
                })
              });
            }
          } catch {}
          await new Promise(r => setTimeout(r, 40));
        }
      })();

      try {
        const ephRes = await fetch(`http://127.0.0.1:${conflictPort}/api/ask`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ question: 'One-off ephemeral starter', provider: 'gemini', noBridge: true })
        });
        const ephJson = await ephRes.json();
        assert.strictEqual(ephJson.ephemeral, true);

        const resumedRes = await fetch(`http://127.0.0.1:${conflictPort}/api/ask`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ question: 'Now turn this into persistent implementation notes', provider: 'gemini', resumeConsultationId: ephJson.consultationId, noBridge: true })
        });
        const resumedJson = await resumedRes.json();
        assert.strictEqual(resumedJson.ephemeral, false);
        assert.strictEqual(resumedJson.lifecycleReason, 'auto_seed_after_ephemeral');
        assert.strictEqual(dispatched[1].forceNewChat, true);
        assert.strictEqual(dispatched[1].continueChat, false);
        assert.strictEqual(dispatched[1].ephemeral, false);
        assert.ok(dispatched[1].question.includes('Prior response summary:') && dispatched[1].question.includes('ephemeral summary point A'), 'Resuming an un-reopenable ephemeral turn must auto-seed prior summary into fresh persistent chat');
      } finally {
        controller.abort();
        await worker;
      }
    } finally {
      await srv.stop();
    }

    // Extension fail-closed sensitive enforcement when Temporary chat button is absent
    const gemCode = fs.readFileSync(path.resolve('extension/gemini-content.js'), 'utf-8');
    const gemCtx = vm.createContext({
      window: { location: { href: 'https://gemini.google.com/app', pathname: '/app' }, addEventListener() {} },
      document: {
        body: { innerText: '' },
        querySelector: () => null,
        querySelectorAll: () => [],
        createElement: () => ({ style: {} }),
        head: { appendChild() {} }
      },
      chrome: {
        runtime: { connect: () => ({ onDisconnect: { addListener() {} } }), onMessage: { addListener() {} }, sendMessage() {} },
        storage: { local: { get: (_k, cb) => cb && cb({}), set() {} } }
      },
      MutationObserver: class { observe() {} disconnect() {} },
      console: { log() {}, warn() {}, error() {} },
      setTimeout, clearTimeout, setInterval: () => 1, clearInterval: () => {},
      globalThis: {}
    });
    gemCtx.globalThis = gemCtx;
    vm.runInContext(gemCode, gemCtx);
    const abortGem = await gemCtx.executeGeminiConsultation({
      id: 'c_sens_gem',
      question: 'Audit secret key handling',
      ephemeral: true,
      sensitive: true
    });
    assert.strictEqual(abortGem.success, false);
    assert.strictEqual(abortGem.errorClass, 'permanent');
    assert.match(abortGem.error, /sensitive_temporary_chat_unavailable/);
  });
});
