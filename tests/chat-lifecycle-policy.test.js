import test from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import vm from 'node:vm';
import path from 'node:path';
import { initDatabase, closeDatabase, getDatabase } from '../src/storage/db.js';
import { getActiveThread, getActiveWorkspaceThread, recordThreadTurn, retireThread, decideChatLifecycle, classifyEphemeralPolicy, deriveScopeKey, deriveWorkspaceThreadId } from '../src/storage/threads.js';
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

  await t.test('7. Scoped mini-chats, generational rotation, 4-scope LRU cap, sprawl breaker, orchestrator reuse, and background in-place retries (T1..T10)', async () => {
    const db = getDatabase();
    const ws = path.resolve('C:/Projects/bk_scope_test');

    // T1: deriveScopeKey normalization across OS separators & file depths
    assert.strictEqual(deriveScopeKey(['src/core/orchestrator.js', 'src/core/effort-router.js'], ws), 'src/core');
    assert.strictEqual(deriveScopeKey([`${ws}\\extension\\gemini-content.js`], ws), 'extension');
    assert.strictEqual(deriveScopeKey(['README.md'], ws), '_root');
    assert.strictEqual(deriveScopeKey([], ws), '');

    // T2 & T3: Same module scope reuses SAME thread across differing taskIds; different module opens scoped mini-chat
    const d1 = decideChatLifecycle({
      provider: 'gemini',
      mode: 'analysis',
      workspaceRoot: ws,
      taskId: 't-101',
      files: ['src/core/orchestrator.js']
    });
    assert.strictEqual(d1.action, 'NEW');
    assert.strictEqual(d1.scopeKey, 'src/core');
    assert.ok(d1.threadKey.endsWith(':s:src/core'));

    recordThreadTurn(d1.threadId, 't-101', 'https://gemini.google.com/app/scope_core_1', {
      provider: 'gemini',
      workspace: ws,
      role: 'author',
      mode: 'analysis',
      scopeKey: d1.scopeKey,
      tokensEst: 2000
    });

    const d2 = decideChatLifecycle({
      provider: 'gemini',
      mode: 'analysis',
      workspaceRoot: ws,
      taskId: 't-102',
      files: ['src/core/effort-router.js']
    });
    assert.strictEqual(d2.action, 'SAME');
    assert.strictEqual(d2.threadId, d1.threadId);
    assert.strictEqual(d2.chatUrl, 'https://gemini.google.com/app/scope_core_1');

    // 0-file workspace follow-up falls back to MRU active workspace chat
    const d2Mru = decideChatLifecycle({
      provider: 'gemini',
      mode: 'analysis',
      workspaceRoot: ws,
      taskId: 't-103'
    });
    assert.strictEqual(d2Mru.action, 'SAME');
    assert.strictEqual(d2Mru.threadId, d1.threadId);

    // Distinct module opens a clean scoped mini-chat
    const d3 = decideChatLifecycle({
      provider: 'gemini',
      mode: 'analysis',
      workspaceRoot: ws,
      taskId: 't-104',
      files: ['extension/gemini-content.js']
    });
    assert.strictEqual(d3.action, 'NEW');
    assert.strictEqual(d3.scopeKey, 'extension');
    assert.notStrictEqual(d3.threadKey, d1.threadKey);
    recordThreadTurn(d3.threadId, 't-104', 'https://gemini.google.com/app/scope_ext_1', {
      provider: 'gemini',
      workspace: ws,
      role: 'author',
      mode: 'analysis',
      scopeKey: d3.scopeKey,
      tokensEst: 1500
    });

    // T4: tokens_est accumulates instead of overwriting on subsequent turns
    const rowAfterTurn2 = recordThreadTurn(d1.threadId, 't-105', 'https://gemini.google.com/app/scope_core_1', {
      provider: 'gemini',
      workspace: ws,
      role: 'author',
      mode: 'analysis',
      scopeKey: d1.scopeKey,
      tokensEst: 3500
    });
    assert.strictEqual(rowAfterTurn2.tokens_est, 5500, 'tokens_est must accumulate across turns (2000 + 3500)');
    assert.strictEqual(rowAfterTurn2.turn_count, 2);

    // T5: Generational rotation (:g1) after turn_limit_exceeded keeps retired row intact and reuses threadKey
    const rotated = decideChatLifecycle({
      provider: 'gemini',
      mode: 'analysis',
      workspaceRoot: ws,
      files: ['src/core/orchestrator.js'],
      maxTurns: 2
    });
    assert.strictEqual(rotated.action, 'NEW');
    assert.strictEqual(rotated.reason, 'turn_limit_exceeded');
    assert.strictEqual(rotated.threadKey, d1.threadKey);
    assert.strictEqual(rotated.seedFrom, rowAfterTurn2.id);

    const gen1Row = recordThreadTurn(rotated.threadId, 't-106', 'https://gemini.google.com/app/scope_core_g1', {
      provider: 'gemini',
      workspace: ws,
      role: 'author',
      mode: 'analysis',
      scopeKey: rotated.scopeKey,
      threadKey: rotated.threadKey,
      tokensEst: 900
    });
    assert.strictEqual(gen1Row.generation, 1);
    assert.strictEqual(gen1Row.id, `${d1.threadKey}:g1`);
    assert.strictEqual(gen1Row.status, 'ACTIVE');

    const dGen1Followup = decideChatLifecycle({
      provider: 'gemini',
      mode: 'analysis',
      workspaceRoot: ws,
      files: ['src/core/orchestrator.js']
    });
    assert.strictEqual(dGen1Followup.action, 'SAME');
    assert.strictEqual(dGen1Followup.chatUrl, 'https://gemini.google.com/app/scope_core_g1');

    // T6 & T7: 4-scope LRU cap + sprawl_breaker in a clean isolated workspace
    const lruWs = path.resolve('C:/Projects/bk_lru_test');
    const scopes = ['src/a', 'src/b', 'src/c', 'src/d', 'src/e'];
    for (let i = 0; i < scopes.length; i++) {
      const k = deriveWorkspaceThreadId('claude', lruWs, 'author', scopes[i]);
      recordThreadTurn(k, `lru-${i}`, `https://claude.ai/chat/lru-${i}`, {
        provider: 'claude',
        workspace: lruWs,
        role: 'author',
        mode: 'edit',
        scopeKey: scopes[i],
        tokensEst: 500,
        maxActiveScopes: 4
      });
      // Stagger updated_at deterministically so src/a is unequivocally oldest
      db.prepare('UPDATE chat_threads SET updated_at = ? WHERE thread_key = ?').run(1000 + i, k);
    }
    const activeLruRows = db.prepare(`
      SELECT scope_key, status FROM chat_threads
      WHERE provider = 'claude' AND workspace = ? AND status = 'ACTIVE'
    `).all(lruWs.replace(/\\/g, '/').toLowerCase());
    assert.strictEqual(activeLruRows.length, 4, '4-scope LRU cap must keep at most 4 ACTIVE module scopes');
    const retiredA = db.prepare(`SELECT status, retired_reason FROM chat_threads WHERE thread_key = ?`).get(
      deriveWorkspaceThreadId('claude', lruWs, 'author', 'src/a')
    );
    assert.strictEqual(retiredA.status, 'RETIRED');
    assert.strictEqual(retiredA.retired_reason, 'scope_lru');

    // T7: sprawl_breaker prevents opening a 4th chat within 30 minutes when healthy MRU workspace thread exists
    const sprawlWs = path.resolve('C:/Projects/bk_sprawl_test');
    const nowSec = Math.floor(Date.now() / 1000);
    for (const s of ['mod/one', 'mod/two', 'mod/three']) {
      const tk = deriveWorkspaceThreadId('claude', sprawlWs, 'author', s);
      recordThreadTurn(tk, `sp-${s}`, `https://claude.ai/chat/${s.replace('/', '_')}`, {
        provider: 'claude',
        workspace: sprawlWs,
        role: 'author',
        mode: 'analysis',
        scopeKey: s,
        tokensEst: 400
      });
    }
    const breakerHit = decideChatLifecycle({
      provider: 'claude',
      mode: 'analysis',
      workspaceRoot: sprawlWs,
      files: ['mod/four/file.js'],
      nowSec
    });
    assert.strictEqual(breakerHit.action, 'SAME');
    assert.strictEqual(breakerHit.reason, 'sprawl_breaker');

    // T8: Verifier role independence still spawns separate verifier thread and bypasses sprawl_breaker
    const verifierDecision = decideChatLifecycle({
      provider: 'claude',
      mode: 'review',
      role: 'verifier',
      workspaceRoot: sprawlWs,
      nowSec
    });
    assert.strictEqual(verifierDecision.action, 'NEW');
    assert.strictEqual(verifierDecision.reason, 'role_independence');
    assert.ok(verifierDecision.threadKey.includes('_verifier'));

    // T9: runTask without --session= must NOT set forceNewChat=true, and 5 calls on same module reuse 1 chat end-to-end
    const mockPayloads = [];
    for (let i = 0; i < 2; i++) {
      await runTask({
        question: `Trace module step ${i + 1} cleanly`,
        provider: 'gemini',
        repoRoot: ws,
        files: ['src/core/orchestrator.js'],
        noBridge: true,
        noAutoStart: true,
        dynamicPrompting: false,
        ensureDaemonFn: async () => ({ running: true }),
        askFn: async (payload) => {
          mockPayloads.push(payload);
          return { success: true, provider: 'gemini', consultationId: `c_rt_${i}`, responseText: `Trace step ${i + 1} complete.` };
        }
      });
    }
    assert.strictEqual(mockPayloads[0].forceNewChat, false, 'runTask omitting sessionKey must not force NEW chat unconditionally');
    assert.strictEqual(mockPayloads[1].forceNewChat, false);

    // T10: RemoteMCPServer /api/ask reuses 1 scoped chat across 5 calls, rotates & seeds on cap (excluding refusals), and sets retries=0 for smoke/fanout
    const reusePort = 4159;
    const srv2 = new RemoteMCPServer({ port: reusePort });
    await srv2.start();
    const ctrl2 = new AbortController();
    const jobs2 = [];
    const e2eWs = path.resolve('C:/Projects/bk_e2e_reuse');
    const worker2 = (async () => {
      while (!ctrl2.signal.aborted) {
        try {
          const p = await fetch(`http://127.0.0.1:${reusePort}/api/pending`, { signal: ctrl2.signal });
          const d = await p.json();
          if (d.pending && d.consultation) {
            const job = d.consultation;
            jobs2.push(job);
            await fetch(`http://127.0.0.1:${reusePort}/api/claim`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ consultationId: job.id, agentName: 'policy_worker_7' })
            });
            const isRefusalTest = String(job.question || '').includes('TRIGGER_REFUSAL_SEED_GUARD');
            await fetch(`http://127.0.0.1:${reusePort}/api/respond`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                consultationId: job.id,
                responseText: isRefusalTest
                  ? 'I cannot inspect those files because none were attached.'
                  : `Verified finding #${jobs2.length} in orchestrator.`,
                metadata: {
                  provider: job.provider,
                  threadId: job.threadId,
                  threadKey: job.threadKey,
                  observedEffort: 'low',
                  effortAppliedInUi: true,
                  chatUrl: job.chatUrl || `https://gemini.google.com/app/e2e_${job.id}`
                }
              })
            });
          }
        } catch {}
        await new Promise(r => setTimeout(r, 20));
      }
    })();

    try {
      const urlsSeen = [];
      for (let i = 0; i < 5; i++) {
        const r = await fetch(`http://127.0.0.1:${reusePort}/api/ask`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            question: `Inspect orchestrator detail #${i + 1}`,
            provider: 'gemini',
            mode: 'analysis',
            repoRoot: e2eWs,
            files: ['src/core/orchestrator.js'],
            noBridge: true
          })
        });
        const j = await r.json();
        urlsSeen.push(j.chatUrl);
        assert.strictEqual(j.observedEffort, 'low');
        assert.strictEqual(j.effortAppliedInUi, true);
        assert.strictEqual(j.reasoningEffort, 'low', 'Single-file Gemini analysis must default to low effort, not medium');
      }
      assert.strictEqual(new Set(urlsSeen).size, 1, '5 consecutive scoped calls without sessionKey must reuse exactly 1 chat');
      assert.strictEqual(jobs2[0].forceNewChat, true);
      for (let i = 1; i < 5; i++) {
        assert.strictEqual(jobs2[i].forceNewChat, false);
        assert.strictEqual(jobs2[i].continueChat, true);
      }

      // Healthy rotation (maxThreadTurns: 5 reached!) seeds prior non-refusal summary into next generation
      const rRot = await fetch(`http://127.0.0.1:${reusePort}/api/ask`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          question: 'Turn 6 after cap triggers rotation and seed',
          provider: 'gemini',
          mode: 'analysis',
          repoRoot: e2eWs,
          files: ['src/core/orchestrator.js'],
          maxThreadTurns: 5
        })
      });
      const jRot = await rRot.json();
      assert.strictEqual(jRot.lifecycleReason, 'turn_limit_exceeded');
      assert.ok(jobs2[5].question.includes('# Prior Generation Context'), 'Healthy generational rotation must inject compact handoff anchor');
      assert.ok(jobs2[5].question.includes('Verified finding #5'));

      // Refusal turn must NOT be seeded into the next generation
      await fetch(`http://127.0.0.1:${reusePort}/api/ask`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          question: 'TRIGGER_REFUSAL_SEED_GUARD inspect docs/guide.md',
          provider: 'gemini',
          mode: 'analysis',
          repoRoot: e2eWs,
          files: ['docs/guide.md'],
          noBridge: true
        })
      });
      await fetch(`http://127.0.0.1:${reusePort}/api/ask`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          question: 'Rotate after refusal without injecting poisoned refusal seed',
          provider: 'gemini',
          mode: 'analysis',
          repoRoot: e2eWs,
          files: ['docs/guide.md'],
          maxThreadTurns: 1
        })
      });
      assert.ok(!jobs2[7].question.includes('# Prior Generation Context'), 'Turn-1 refusal response must NOT be seeded as Prior Generation Context');

      // Smoke probe + fanout branch get retries: 0 in snapshot, and background.js honors in-place retry & retries===0
      await fetch(`http://127.0.0.1:${reusePort}/api/ask`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ question: 'Reply with GEMINI_OK and nothing else.', provider: 'gemini', noBridge: true })
      });
      assert.strictEqual(jobs2[8].retries, 0, 'Smoke checks must set retries: 0');

      const bgCode = fs.readFileSync(path.resolve('extension/background.js'), 'utf-8');
      assert.ok(bgCode.includes("const allowedRetries = noRetry ? 0 : (wasHydration ? 1 : (provider === 'gemini' ? 3 : 1));"), 'background.js must enforce 0 for noRetry, 1 for hydration/Claude, and up to 3 retries (4 attempts) for Gemini transient errors');
      assert.ok(bgCode.includes('retryInPlace: canRetryInPlace && !isContinue'), 'background.js must prefer in-place retry when chatUrl survived');
    } finally {
      ctrl2.abort();
      await worker2;
      await srv2.stop();
    }
  });
});
