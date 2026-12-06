import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import path from 'node:path';
import os from 'node:os';
import { initDatabase, closeDatabase, getDatabase } from '../src/storage/db.js';
import { getActiveThread, recordThreadTurn, retireThread, decideChatLifecycle } from '../src/storage/threads.js';
import { consultDual } from '../src/core/orchestrator.js';
import { RemoteMCPServer, clearRecentQueryCache } from '../src/mcp/remote-server.js';

const TEST_DB = `test_reliability_v2_${Date.now()}.db`;
const TEST_PORT = 4147;

function cleanupDb() {
  closeDatabase();
  for (const suffix of ['', '-shm', '-wal']) {
    const f = `${TEST_DB}${suffix}`;
    if (fs.existsSync(f)) {
      try { fs.unlinkSync(f); } catch {}
    }
  }
}

function makeDomNode({
  tagName = 'DIV',
  id = '',
  className = '',
  attrs = {},
  innerText = '',
  textContent = '',
  href = '',
  value = '',
  visible = true,
  disabled = false,
  children = [],
  parent = null,
  onClick = null
} = {}) {
  const listeners = new Map();
  const node = {
    tagName,
    id,
    className,
    href,
    value,
    disabled,
    innerText: innerText || textContent,
    textContent: textContent || innerText,
    style: {},
    children,
    parentElement: parent,
    parentNode: parent,
    offsetWidth: visible ? 100 : 0,
    offsetHeight: visible ? 24 : 0,
    classList: {
      contains: (c) => String(node.className).split(/\s+/).includes(c),
      add: (c) => { node.className = `${node.className} ${c}`.trim(); }
    },
    getClientRects: () => (visible ? [{ left: 10, top: 10, width: 100, height: 24 }] : []),
    getBoundingClientRect: () => ({ left: 10, top: 10, right: 110, bottom: 34, width: 100, height: 24 }),
    getAttribute: (k) => (k === 'id' ? node.id : (k === 'href' ? node.href : (attrs[k] ?? null))),
    setAttribute: (k, v) => { attrs[k] = String(v); if (k === 'id') node.id = String(v); },
    hasAttribute: (k) => k in attrs,
    addEventListener: (t, fn) => {
      if (!listeners.has(t)) listeners.set(t, []);
      listeners.get(t).push(fn);
    },
    removeEventListener: () => {},
    dispatchEvent: (ev) => {
      if (ev?.type === 'click' && onClick) onClick(node);
      for (const fn of listeners.get(ev?.type) || []) fn(ev);
      return true;
    },
    focus: () => {},
    scrollIntoView: () => {},
    click: () => {
      if (onClick) onClick(node);
      for (const fn of listeners.get('click') || []) fn({ type: 'click', target: node });
    },
    appendChild: (ch) => { ch.parentElement = node; ch.parentNode = node; node.children.push(ch); return ch; },
    insertBefore: (ch) => { ch.parentElement = node; ch.parentNode = node; node.children.unshift(ch); return ch; },
    removeChild: (ch) => { node.children = node.children.filter(x => x !== ch); },
    closest: (sel) => {
      let cur = node;
      while (cur) {
        if (matchesSimple(cur, sel)) return cur;
        cur = cur.parentElement;
      }
      return null;
    },
    querySelector: (sel) => node.querySelectorAll(sel)[0] || null,
    querySelectorAll: (sel) => {
      const out = [];
      const visit = (cur) => {
        for (const ch of cur.children || []) {
          if (matchesSimple(ch, sel)) out.push(ch);
          visit(ch);
        }
      };
      visit(node);
      return out;
    }
  };
  for (const ch of children) {
    ch.parentElement = node;
    ch.parentNode = node;
  }
  return node;
}

function matchesSimple(el, selectorList) {
  if (!el || !selectorList) return false;
  for (const raw of String(selectorList).split(',')) {
    const sel = raw.trim();
    if (!sel) continue;
    if (sel.startsWith('#') && el.id === sel.slice(1)) return true;
    if (sel.startsWith('.') && el.classList?.contains(sel.slice(1).split('[')[0])) return true;
    if (sel === '[role="menu"]' && el.getAttribute('role') === 'menu') return true;
    if (sel === '[role="menuitem"]' && el.getAttribute('role') === 'menuitem') return true;
    if (sel === '[role="menuitemradio"]' && el.getAttribute('role') === 'menuitemradio') return true;
    if (sel === '[role="dialog"]' && el.getAttribute('role') === 'dialog') return true;
    if (sel === '[role="alertdialog"]' && el.getAttribute('role') === 'alertdialog') return true;
    if (sel === '[role="option"]' && el.getAttribute('role') === 'option') return true;
    if (sel === '[data-radix-collection-item]' && el.hasAttribute('data-radix-collection-item')) return true;
    if (sel === '[data-testid="user-message"]' && el.getAttribute('data-testid') === 'user-message') return true;
    if (sel.includes('aria-label*="More options"') && (el.getAttribute('aria-label') || '').toLowerCase().includes('more options')) return true;
    if (sel.includes('aria-label^="More options"') && (el.getAttribute('aria-label') || '').toLowerCase().startsWith('more options')) return true;
    if (sel === 'button' && el.tagName === 'BUTTON') return true;
    if (sel === 'nav' && el.tagName === 'NAV') return true;
    if (sel === 'span' && el.tagName === 'SPAN') return true;
    if (sel === 'div' && el.tagName === 'DIV') return true;
    if (sel === 'ul' && el.tagName === 'UL') return true;
    if (sel === '[role="navigation"]' && el.getAttribute('role') === 'navigation') return true;
    if (sel === 'a' && el.tagName === 'A') return true;
    if (sel === 'input' && el.tagName === 'INPUT') return true;
    if (sel.includes('a[href*="/app/') && el.tagName === 'A' && String(el.href).includes('/app/')) return true;
    if (sel.includes('a[href*="/chat/') && el.tagName === 'A') {
      const m = sel.match(/\/chat\/([^"'\]]+)/);
      return m ? String(el.href).includes(`/chat/${m[1]}`) : String(el.href).includes('/chat/');
    }
  }
  return false;
}

test('Reliability v2: Orchestrator, Role-Aware Continuity, Fail-Closed Breaker & Claude Project Grouping', async (t) => {
  cleanupDb();
  initDatabase(TEST_DB);
  const tmpRepo = fs.mkdtempSync(path.join(os.tmpdir(), 'bk-rel-v2-'));
  fs.mkdirSync(path.join(tmpRepo, 'src'), { recursive: true });
  fs.writeFileSync(path.join(tmpRepo, 'src', 'index.js'), 'export const x = 1;\n', 'utf8');

  t.after(() => {
    cleanupDb();
    fs.rmSync(tmpRepo, { recursive: true, force: true });
  });

  await t.test('Pillar A1: consultDual combines goal + question without ReferenceErrors and propagates workspace continuity', async () => {
    const prompts = [];
    const payloads = [];
    const fakeAsk = async (p) => {
      payloads.push(p);
      prompts.push(p.question);
      return { success: true, status: 'DONE', responseText: 'OK', consultationId: `c_${p.provider}` };
    };

    // Both goal and distinct question
    await consultDual({
      goal: 'Make BK reliable',
      question: 'Why did Gemini fail 28 times?',
      repoRoot: tmpRepo,
      ensureDaemonFn: async () => ({ running: true }),
      askFn: fakeAsk
    });

    assert.strictEqual(prompts.length, 2);
    for (const pr of prompts) {
      assert.ok(pr.includes('Make BK reliable'), 'Must retain goal in prompt');
      assert.ok(pr.includes('Why did Gemini fail 28 times?'), 'Must never drop question when goal is also set');
    }

    // Without explicit forceNewChat, consultDual with workspace context should NOT force fresh NEW chat blindly
    assert.strictEqual(payloads[0].forceNewChat, false, 'consultDual must allow project session continuity when forceNewChat is not requested');
    assert.ok(payloads[0].workspaceRoot || payloads[0].sessionKey, 'consultDual must pass workspaceRoot or derived sessionKey for SAME-chat reuse');

    // parallelHypotheses inside consultDual must NOT throw ReferenceError
    const phRes = await consultDual({
      question: 'Test parallel hypotheses in consultDual',
      mode: 'edit',
      parallelHypotheses: true,
      apply: false,
      repoRoot: tmpRepo,
      ensureDaemonFn: async () => ({ running: true }),
      askFn: fakeAsk
    });
    assert.ok(phRes && (phRes.claude || phRes.gemini || phRes.winner), 'consultDual parallelHypotheses path must not throw ReferenceError');
  });

  await t.test('Pillar A2: Context Manifest diff sends lean delta on Turn 2+ and triggers rebase over 40% change', async () => {
    const mod = await import('../src/core/context-compiler.js');
    assert.strictEqual(typeof mod.computeFileManifestDiff, 'function', 'context-compiler must export computeFileManifestDiff');

    const baseFiles = [
      { path: 'a.js', content: 'a'.repeat(1000) },
      { path: 'b.js', content: 'b'.repeat(1000) },
      { path: 'c.js', content: 'c'.repeat(1000) }
    ];
    const snap1 = mod.buildFileManifestSnapshot(baseFiles);
    assert.strictEqual(Object.keys(snap1.files).length, 3);

    // Small delta: 1 file small edit (~10% change < 40%)
    const smallDiff = mod.computeFileManifestDiff(snap1, [
      { path: 'a.js', content: 'a'.repeat(900) + 'X'.repeat(100) },
      { path: 'b.js', content: 'b'.repeat(1000) },
      { path: 'c.js', content: 'c'.repeat(1000) }
    ]);
    assert.strictEqual(smallDiff.shouldRebase, false, 'Small change (<40%) must continue SAME thread');
    assert.strictEqual(smallDiff.changedFiles.length, 1);
    assert.strictEqual(smallDiff.changedFiles[0].path, 'a.js');
    assert.strictEqual(smallDiff.unchangedPaths.length, 2);

    // Large delta: 2 files replaced + 1 deleted (>40%)
    const bigDiff = mod.computeFileManifestDiff(snap1, [
      { path: 'a.js', content: 'NEW_A'.repeat(400) },
      { path: 'b.js', content: 'NEW_B'.repeat(400) }
    ]);
    assert.strictEqual(bigDiff.shouldRebase, true, 'Large delta (>40%) must trigger NEW chat rebase');
    assert.strictEqual(bigDiff.deletedPaths.length, 1);
    assert.strictEqual(bigDiff.deletedPaths[0], 'c.js');
  });

  await t.test('Pillar B: Role-aware SAME/NEW decisions, dead thread retirement & workspace continuity', () => {
    const ws = 'C:\\Projects\\bk_test_ws';
    const baseThreadId = `claude:ws_test_${Date.now()}`;
    recordThreadTurn(baseThreadId, 'task_ws_1', 'https://claude.ai/chat/ws-111', {
      workspace: ws,
      role: 'author',
      model: 'sonnet-4.5',
      tokensEst: 2000,
      manifestJson: JSON.stringify({ files: { 'a.js': 'h1' }, totalBytes: 1000 })
    });

    // Author follow-up on same workspace + role -> SAME!
    const followUp = decideChatLifecycle({
      provider: 'claude',
      mode: 'analysis',
      role: 'author',
      workspaceRoot: ws
    });
    assert.strictEqual(followUp.action, 'SAME');
    assert.strictEqual(followUp.forceNewChat, false);
    assert.strictEqual(followUp.continueChat, true);
    assert.strictEqual(followUp.chatUrl, 'https://claude.ai/chat/ws-111');

    // Verifier after author on same workspace -> MUST enforce role_independence (NEW)!
    const verify = decideChatLifecycle({
      provider: 'claude',
      mode: 'review',
      role: 'verifier',
      workspaceRoot: ws
    });
    assert.strictEqual(verify.action, 'NEW');
    assert.strictEqual(verify.forceNewChat, true);
    assert.strictEqual(verify.reason, 'role_independence');

    // Context rot > 60% of window -> NEW
    const rotThread = `gemini:rot_${Date.now()}`;
    recordThreadTurn(rotThread, 'task_rot', 'https://gemini.google.com/app/rot1', {
      role: 'author',
      tokensEst: 650000
    });
    const rotDecision = decideChatLifecycle({
      provider: 'gemini',
      sessionKey: rotThread.replace('gemini:', ''),
      windowTokens: 1000000,
      maxWindowFrac: 0.6
    });
    assert.strictEqual(rotDecision.action, 'NEW');
    assert.strictEqual(rotDecision.reason, 'context_rot');

    // Retire dead thread -> never reused
    retireThread(baseThreadId, { state: 'dead', errorClass: 'transient' });
    const afterDead = decideChatLifecycle({
      provider: 'claude',
      mode: 'analysis',
      role: 'author',
      workspaceRoot: ws
    });
    assert.strictEqual(afterDead.action, 'NEW');
  });

  await t.test('Pillar C1: Fail-closed transient error classifier catches bare banners without rejecting real code/prose quotes', () => {
    const code = fs.readFileSync(path.resolve('extension/gemini-content.js'), 'utf8');
    const ctx = vm.createContext({
      window: { location: { href: 'https://gemini.google.com/app', pathname: '/app' }, addEventListener() {} },
      document: { body: { innerText: '' }, querySelector: () => null, querySelectorAll: () => [], createElement: () => ({ style: {} }), head: { appendChild() {} } },
      chrome: { runtime: { connect: () => ({ onDisconnect: { addListener() {} } }), onMessage: { addListener() {} }, sendMessage() {} }, storage: { local: { get(_k, cb) { cb && cb({}); }, set() {} } } },
      MutationObserver: class { observe() {} disconnect() {} },
      console: { log() {}, warn() {}, error() {} },
      setTimeout, clearTimeout, setInterval: () => 1, clearInterval: () => {},
      globalThis: {}
    });
    ctx.globalThis = ctx;
    vm.runInContext(code, ctx);

    assert.strictEqual(typeof ctx.classifyGeminiErrorText, 'function', 'Must export classifyGeminiErrorText');
    for (const banner of [
      'I encountered an error doing what you asked.',
      'I seem to be encountering an error.',
      'Sorry, something went wrong.',
      "I'm having a hard time fulfilling your request."
    ]) {
      const r = ctx.classifyGeminiErrorText(banner);
      assert.strictEqual(r.isError, true, `Must classify "${banner}" as transient error`);
      assert.strictEqual(r.errorClass, 'transient');
      assert.strictEqual(r.retryable, true);
    }

    // Legitimate technical analysis discussing that exact error phrase must NOT be rejected!
    const validDiscussion = `Here is the root cause analysis of your bug:\n\n1. Gemini displayed "I encountered an error doing what you asked." and "Sorry, something went wrong." inside its response container.\n2. To fix this, filter bare error banners while keeping genuine multi-line code reviews intact.\n\n<result><status>DONE</status></result>`;
    const legit = ctx.classifyGeminiErrorText(validDiscussion);
    assert.strictEqual(legit.isError, false, 'Must NOT false-positive on legitimate multi-paragraph review mentioning error phrases');
  });

  await t.test('Pillar C2: Three-layer circuit breaker blocks 28-chat spam, rejects error banners on /api/respond, and serializes session turns', async () => {
    clearRecentQueryCache();
    const server = new RemoteMCPServer({ port: TEST_PORT });
    await server.start();

    const dispatched = [];
    const controller = new AbortController();

    const worker = (async () => {
      while (!controller.signal.aborted) {
        try {
          const pRes = await fetch(`http://127.0.0.1:${TEST_PORT}/api/pending`, { signal: controller.signal });
          const pData = await pRes.json();
          if (!pData.pending || !pData.consultation) {
            await new Promise(r => setTimeout(r, 20));
            continue;
          }
          const job = pData.consultation;
          dispatched.push(job);
          await fetch(`http://127.0.0.1:${TEST_PORT}/api/claim`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ consultationId: job.id, agentName: 'breaker_worker' })
          });
          await fetch(`http://127.0.0.1:${TEST_PORT}/api/respond`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              consultationId: job.id,
              responseText: 'I encountered an error doing what you asked.',
              metadata: {
                provider: 'gemini',
                threadId: job.threadId,
                chatUrl: `https://gemini.google.com/app/broken_${dispatched.length}`
              }
            })
          });
        } catch {
          if (controller.signal.aborted) break;
        }
      }
    })();

    try {
      // Attempt 1 & Attempt 2 fail with transient banner
      const r1 = await (await fetch(`http://127.0.0.1:${TEST_PORT}/api/ask`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ question: 'Consolidate all skills into 6 tiers', provider: 'gemini', noBridge: true, workspaceRoot: tmpRepo })
      })).json();
      assert.strictEqual(r1.success, false, 'Error banner must NEVER resolve with success: true');
      assert.strictEqual(r1.errorClass, 'provider_transient_error');

      const r2 = await (await fetch(`http://127.0.0.1:${TEST_PORT}/api/ask`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ question: 'Consolidate all skills into 6 tiers', provider: 'gemini', noBridge: true, workspaceRoot: tmpRepo })
      })).json();
      assert.strictEqual(r2.success, false);

      // Attempt 3: Request circuit breaker MUST block immediately without dispatching a 3rd Gemini chat!
      const beforeDispatched = dispatched.length;
      const r3 = await (await fetch(`http://127.0.0.1:${TEST_PORT}/api/ask`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ question: 'Consolidate all skills into 6 tiers', provider: 'gemini', noBridge: true, workspaceRoot: tmpRepo })
      })).json();
      assert.strictEqual(r3.success, false);
      assert.strictEqual(r3.errorClass, 'circuit_open', '3rd identical failing call must trip circuit breaker without hitting browser');
      assert.strictEqual(dispatched.length, beforeDispatched, 'Circuit breaker must create ZERO new consultations');

      // Dead chat must NOT stay ACTIVE in chat_threads!
      const deadRow = getDatabase().prepare("SELECT state, status FROM chat_threads WHERE chat_url LIKE '%broken_%'").get();
      assert.ok(!deadRow || deadRow.status !== 'ACTIVE', 'Broken chat URL must never remain ACTIVE');

      // Poisoned pod_cache must never serve error banners!
      const { setPodCache } = await import('../src/storage/pod-cache.js');
      const { createConsultation, failConsultation } = await import('../src/core/state-machines.js');
      const { computeStableCacheKey } = await import('../src/storage/pod-cache.js');
      const poisonQ = 'Unique poison cache guard question 12345';
      const poisonSnap = JSON.stringify({ provider: 'gemini', mode: 'analysis' });
      setPodCache(computeStableCacheKey(poisonQ, poisonSnap), 'I seem to be encountering an error.', { provider: 'gemini' });
      const createdAfterPoison = createConsultation({ title: 'Poison Test', question: poisonQ, contextSnapshot: poisonSnap });
      assert.strictEqual(createdAfterPoison.status, 'READY_FOR_CLAUDE', 'Must purge & bypass poisoned error banner in pod_cache');
      failConsultation(createdAfterPoison.id, 'test_cleanup');
    } finally {
      controller.abort();
      await worker.catch(() => {});
      await server.stop();
    }
  });

  await t.test('Pillar C2b: Clock-injected FailureCircuitBreaker exponential backoff & concurrent SAME-session serialization', async () => {
    const { FailureCircuitBreaker } = await import('../src/core/circuit-breaker.js');
    let fakeNow = 1000000;
    const breaker = new FailureCircuitBreaker({
      nowFn: () => fakeNow,
      providerFailureThreshold: 3,
      baseCooldownMs: 120000,
      maxCooldownMs: 1800000
    });

    // 3 consecutive transient failures trip OPEN with 120s cooldown
    breaker.recordFailure({ provider: 'gemini', requestHash: 'h1', topicHash: 't1' });
    breaker.recordFailure({ provider: 'gemini', requestHash: 'h2', topicHash: 't2' });
    const s3 = breaker.recordFailure({ provider: 'gemini', requestHash: 'h3', topicHash: 't3' });
    assert.strictEqual(s3.state, 'OPEN');
    assert.strictEqual(s3.openUntil, fakeNow + 120000);

    // Fails over cleanly when healthy alternate exists
    const chkOpen = breaker.checkAllowed({ provider: 'gemini', requestHash: 'h4', topicHash: 't4' });
    assert.strictEqual(chkOpen.allowed, false);
    assert.strictEqual(chkOpen.failoverProvider, 'claude');

    // Cooldown elapses -> HALF_OPEN allows 1 probe, failed probe doubles cooldown to 240s
    fakeNow += 120001;
    const chkProbe = breaker.checkAllowed({ provider: 'gemini', requestHash: 'h4', topicHash: 't4' });
    assert.strictEqual(chkProbe.allowed, true);
    assert.strictEqual(chkProbe.providerState, 'HALF_OPEN');

    const sReopen = breaker.recordFailure({ provider: 'gemini', requestHash: 'h4', topicHash: 't4' });
    assert.strictEqual(sReopen.state, 'OPEN');
    assert.strictEqual(sReopen.openUntil, fakeNow + 240000);

    // Second cooldown elapses -> probe succeeds -> CLOSED
    fakeNow += 240001;
    breaker.checkAllowed({ provider: 'gemini', requestHash: 'h5', topicHash: 't5' });
    const sClosed = breaker.recordSuccess({ provider: 'gemini', requestHash: 'h5', topicHash: 't5' });
    assert.strictEqual(sClosed.state, 'CLOSED');
  });

  await t.test('Pillar C2c: Concurrent SAME-session /api/ask calls serialize via mutex so Call 2 reuses Call 1 chatUrl', async () => {
    clearRecentQueryCache();
    const server = new RemoteMCPServer({ port: TEST_PORT + 1 });
    await server.start();
    const dispatched = [];
    const controller = new AbortController();

    const worker = (async () => {
      while (!controller.signal.aborted) {
        try {
          const pRes = await fetch(`http://127.0.0.1:${TEST_PORT + 1}/api/pending`, { signal: controller.signal });
          const pData = await pRes.json();
          if (!pData.pending || !pData.consultation) {
            await new Promise(r => setTimeout(r, 15));
            continue;
          }
          const job = pData.consultation;
          dispatched.push(job);
          await fetch(`http://127.0.0.1:${TEST_PORT + 1}/api/claim`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ consultationId: job.id, agentName: 'mutex_worker' })
          });
          await new Promise(r => setTimeout(r, 40));
          await fetch(`http://127.0.0.1:${TEST_PORT + 1}/api/respond`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              consultationId: job.id,
              responseText: `Answer ${dispatched.length}`,
              metadata: {
                provider: 'claude',
                threadId: job.threadId,
                chatUrl: job.chatUrl || 'https://claude.ai/chat/mutex-123'
              }
            })
          });
        } catch {
          if (controller.signal.aborted) break;
        }
      }
    })();

    try {
      const p1 = fetch(`http://127.0.0.1:${TEST_PORT + 1}/api/ask`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ question: 'Turn 1 on shared mutex session', provider: 'claude', sessionKey: 'mutex_sess_1', noBridge: true })
      }).then(r => r.json());
      const p2 = fetch(`http://127.0.0.1:${TEST_PORT + 1}/api/ask`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ question: 'Turn 2 on shared mutex session', provider: 'claude', sessionKey: 'mutex_sess_1', noBridge: true })
      }).then(r => r.json());

      const [res1, res2] = await Promise.all([p1, p2]);
      assert.strictEqual(res1.success, true);
      assert.strictEqual(res2.success, true);
      assert.strictEqual(dispatched[0].forceNewChat, true);
      assert.strictEqual(dispatched[1].forceNewChat, false, 'Queued Call 2 must wait on lock and reuse Call 1 chat');
      assert.strictEqual(dispatched[1].continueChat, true);
      assert.strictEqual(dispatched[1].chatUrl, 'https://claude.ai/chat/mutex-123');
    } finally {
      controller.abort();
      await worker.catch(() => {});
      await server.stop();
    }
  });

  await t.test('Pillar C3: Gemini delete broken chat action confirms modal and removes bk-owned dead chat', async () => {
    const gemCodeCheck = fs.readFileSync(path.resolve('extension/gemini-content.js'), 'utf8');
    const execSlice = gemCodeCheck.slice(
      gemCodeCheck.indexOf('async function executeGeminiConsultation'),
      gemCodeCheck.indexOf('function parseGeminiChatId')
    );
    assert.strictEqual(/[^.]\bpromptText\b(?!\s*:)/.test(execSlice), false, 'executeGeminiConsultation must never reference undeclared promptText');
    let deletedConfirmed = false;
    const confirmBtn = makeDomNode({ tagName: 'BUTTON', innerText: 'Delete', onClick: () => { deletedConfirmed = true; } });
    const dialogEl = makeDomNode({ tagName: 'DIV', attrs: { role: 'dialog' }, children: [confirmBtn] });
    const deleteMenuOpt = makeDomNode({
      tagName: 'BUTTON',
      attrs: { role: 'menuitem' },
      innerText: 'Delete',
      onClick: () => { body.appendChild(dialogEl); }
    });
    const menuContainer = makeDomNode({ tagName: 'DIV', attrs: { role: 'menu' }, children: [deleteMenuOpt] });
    const dotsBtn = makeDomNode({
      tagName: 'BUTTON',
      attrs: { 'aria-label': 'More options for Skills Audit' },
      onClick: () => { body.appendChild(menuContainer); }
    });
    const chatLink = makeDomNode({ tagName: 'A', href: '/app/dead_gem_99', innerText: 'Skills Audit' });
    const row = makeDomNode({ tagName: 'DIV', children: [chatLink, dotsBtn] });
    const body = makeDomNode({ tagName: 'BODY', children: [row] });

    const code = fs.readFileSync(path.resolve('extension/gemini-content.js'), 'utf8');
    const ctx = vm.createContext({
      window: { location: { href: 'https://gemini.google.com/app/dead_gem_99', pathname: '/app/dead_gem_99' }, addEventListener() {} },
      document: {
        body,
        head: makeDomNode({ tagName: 'HEAD' }),
        querySelector: (s) => body.querySelector(s),
        querySelectorAll: (s) => body.querySelectorAll(s),
        createElement: (t) => makeDomNode({ tagName: t.toUpperCase() }),
        addEventListener() {}
      },
      chrome: { runtime: { connect: () => ({ onDisconnect: { addListener() {} } }), onMessage: { addListener() {} }, sendMessage() {} }, storage: { local: { get(_k, cb) { cb && cb({}); }, set() {} } } },
      MutationObserver: class { observe() {} disconnect() {} },
      PointerEvent: class { constructor(type, o = {}) { this.type = type; Object.assign(this, o); } },
      MouseEvent: class { constructor(type, o = {}) { this.type = type; Object.assign(this, o); } },
      console: { log() {}, warn() {}, error() {} },
      setTimeout, clearTimeout, setInterval: () => 1, clearInterval: () => {},
      globalThis: {}
    });
    ctx.globalThis = ctx;
    vm.runInContext(code, ctx);

    assert.strictEqual(typeof ctx.attemptDeleteCurrentGeminiChat, 'function', 'Must export attemptDeleteCurrentGeminiChat');
    const deleted = await ctx.attemptDeleteCurrentGeminiChat('dead_gem_99');
    assert.strictEqual(deleted, true);
    assert.strictEqual(deletedConfirmed, true);
  });

  await t.test('Pillar D: Claude pure sidebar "Move to group" -> "Antigravity" + create-group & append chats + Max->Extra fallback', async () => {
    const code = fs.readFileSync(path.resolve('extension/content.js'), 'utf8');
    assert.strictEqual(code.includes('button:has(svg rect)'), false, 'content.js must never contain invalid button:has(svg rect)');
    assert.strictEqual(code.includes('assignClaudeProjectViaApi'), false, 'content.js must NOT contain Projects API hijack');
    assert.strictEqual(code.includes('renderClaudeAntigravityDrawer'), false, 'content.js must NOT inject fake #ag-antigravity-group drawer');
    assert.strictEqual(code.includes('syncClaudeAntigravityHideCss'), false, 'content.js must NOT hide sidebar chats with CSS');

    const emptyBody = makeDomNode({ tagName: 'BODY', children: [makeDomNode({ tagName: 'NAV', children: [] })] });
    const makeCtx = (domBody = emptyBody, initialStorage = {}) => {
      const storage = { ...initialStorage };
      const ctx = vm.createContext({
        window: {
          location: { href: 'https://claude.ai/chat/c111-2222', pathname: '/chat/c111-2222', origin: 'https://claude.ai', search: '' },
          HTMLInputElement: class {},
          addEventListener() {}, removeEventListener() {}, postMessage() {},
          getComputedStyle: () => ({ display: 'block', visibility: 'visible', opacity: '1' })
        },
        document: {
          readyState: 'complete',
          body: domBody,
          head: makeDomNode({ tagName: 'HEAD' }),
          getElementById: (id) => domBody.querySelector(`#${id}`),
          querySelector: (s) => domBody.querySelector(s),
          querySelectorAll: (s) => domBody.querySelectorAll(s),
          createElement: (t) => makeDomNode({ tagName: t.toUpperCase() }),
          execCommand: () => false,
          dispatchEvent() {},
          addEventListener() {}
        },
        fetch: async () => ({ ok: false, status: 404, json: async () => ({}) }),
        chrome: {
          runtime: { connect: () => ({ onDisconnect: { addListener() {} } }), onMessage: { addListener() {} }, sendMessage(_m, cb) { cb && cb({ ok: true }); } },
          storage: {
            local: {
              get(keys, cb) {
                const out = {};
                if (keys === null || keys === undefined) {
                  Object.assign(out, storage);
                } else {
                  for (const k of (Array.isArray(keys) ? keys : [keys])) {
                    if (k in storage) out[k] = storage[k];
                  }
                }
                cb && cb(out);
              },
              set(obj, cb) { Object.assign(storage, obj); cb && cb(); },
              remove(keys, cb) {
                for (const k of (Array.isArray(keys) ? keys : [keys])) delete storage[k];
                cb && cb();
              }
            }
          }
        },
        MutationObserver: class { observe() {} disconnect() {} },
        MouseEvent: class { constructor(type, o = {}) { this.type = type; Object.assign(this, o); } },
        PointerEvent: class { constructor(type, o = {}) { this.type = type; Object.assign(this, o); } },
        KeyboardEvent: class { constructor(type, o = {}) { this.type = type; Object.assign(this, o); } },
        InputEvent: class { constructor(type, o = {}) { this.type = type; Object.assign(this, o); } },
        FocusEvent: class { constructor(type, o = {}) { this.type = type; Object.assign(this, o); } },
        DragEvent: class { constructor(type, o = {}) { this.type = type; Object.assign(this, o); } },
        DataTransfer: class { constructor() { this.d = {}; } setData(k, v) { this.d[k] = v; } },
        console: { log() {}, warn() {}, error() {} },
        setTimeout, clearTimeout, setInterval: () => 1, clearInterval: () => {},
        Map, Set, JSON, Date, Promise, RegExp, Object, Array, globalThis: {}
      });
      ctx.globalThis = ctx;
      vm.runInContext(code, ctx);
      return ctx;
    };

    // 1. Fail closed instead of clicking #chat-header "Add to project" when sidebar Move to group isn't available
    let addToProjectClicked = false;
    const addToProjectItem = makeDomNode({
      tagName: 'DIV',
      attrs: { role: 'menuitem' },
      innerText: 'Add to project',
      onClick: () => { addToProjectClicked = true; }
    });
    const headerBtn = makeDomNode({
      tagName: 'BUTTON',
      attrs: { 'aria-label': 'More options' },
      onClick: () => { headerOnlyBody.appendChild(addToProjectItem); }
    });
    const headerOnlyBody = makeDomNode({
      tagName: 'BODY',
      children: [makeDomNode({ tagName: 'NAV' }), headerBtn]
    });
    const headerOnlyCtx = makeCtx(headerOnlyBody);
    const headerOnlyRes = await headerOnlyCtx.ensureChatInAntigravityGroup('Antigravity');
    assert.strictEqual(addToProjectClicked, false, 'Must NEVER click "Add to project" in #chat-header');
    assert.strictEqual(headerOnlyRes.success, false, 'Must return structured failure when "Move to group" does not exist');

    // 2. When "Antigravity" group does NOT exist yet:
    //    row -> Move to group -> New group… -> dialog ("Group name" + "Create group") -> Group by Custom -> append ALL tracked BK chats (not unrelated personal chats)
    let createdGroupName = '';
    let customGroupingSelected = false;
    const movedPaths = [];
    let antigravityGroupNode = null;
    let groupListNode = null;
    let currentRowTarget = null;
    let modalOpen = false;
    let activeMenu = null;
    let activeSubmenu = null;

    const closePopupMenus = () => {
      if (activeMenu?.parentElement) activeMenu.parentElement.removeChild(activeMenu);
      if (activeSubmenu?.parentElement) activeSubmenu.parentElement.removeChild(activeSubmenu);
      activeMenu = null;
      activeSubmenu = null;
    };

    const customBody = makeDomNode({ tagName: 'BODY' });
    const navEl = makeDomNode({ tagName: 'NAV' });
    customBody.appendChild(navEl);

    const makeChatRow = (chatPath, title) => {
      const link = makeDomNode({ tagName: 'A', href: chatPath, innerText: title });
      const btn = makeDomNode({
        tagName: 'BUTTON',
        attrs: { type: 'button', 'data-cds': 'Button', 'data-cds-icon-only': '' },
        onClick: () => {
          closePopupMenus();
          currentRowTarget = row;
          const items = [];
          const moveItem = makeDomNode({
            tagName: 'DIV',
            attrs: { role: 'menuitem', 'aria-controls': 'sub-group-menu' },
            innerText: 'Move to group'
          });
          const openSub = () => {
            if (activeSubmenu?.parentElement) activeSubmenu.parentElement.removeChild(activeSubmenu);
            const subChildren = [];
            if (createdGroupName) {
              subChildren.push(makeDomNode({
                tagName: 'DIV',
                attrs: { role: 'menuitem' },
                innerText: createdGroupName,
                onClick: () => {
                  movedPaths.push(chatPath);
                  if (groupListNode && currentRowTarget) groupListNode.appendChild(currentRowTarget);
                  closePopupMenus();
                }
              }));
            }
            subChildren.push(makeDomNode({
              tagName: 'DIV',
              attrs: { role: 'menuitem' },
              innerText: 'New group…',
              onClick: () => {
                closePopupMenus();
                if (modalOpen) return;
                modalOpen = true;
                const nameInput = makeDomNode({ tagName: 'INPUT', attrs: { placeholder: 'Group name' } });
                nameInput.value = '';
                nameInput.select = () => {};
                const createBtn = makeDomNode({
                  tagName: 'BUTTON',
                  innerText: 'Create group',
                  onClick: () => {
                    if (createBtn.disabled) return;
                    createdGroupName = nameInput.value.trim();
                    modalOpen = false;
                    if (dialog.parentElement) dialog.parentElement.removeChild(dialog);
                  }
                });
                createBtn.disabled = true;
                const origInputDispatch = nameInput.dispatchEvent.bind(nameInput);
                nameInput.dispatchEvent = (ev) => {
                  const r = origInputDispatch(ev);
                  if (ev?.type === 'input' || ev?.type === 'change') {
                    createBtn.disabled = !String(nameInput.value || '').trim();
                  }
                  return r;
                };
                const dialog = makeDomNode({
                  tagName: 'DIV',
                  attrs: { role: 'dialog' },
                  innerText: 'New group',
                  children: [nameInput, createBtn]
                });
                customBody.appendChild(dialog);
              }
            }));
            activeSubmenu = makeDomNode({
              tagName: 'DIV',
              id: 'sub-group-menu',
              attrs: { role: 'menu', 'data-state': 'open' },
              children: subChildren
            });
            customBody.appendChild(activeSubmenu);
          };
          const origMoveDispatch = moveItem.dispatchEvent.bind(moveItem);
          moveItem.dispatchEvent = (ev) => {
            if (ev && (ev.type === 'pointermove' || ev.type === 'pointerenter' || ev.type === 'mouseenter' || (ev.type === 'keydown' && ev.key === 'ArrowRight'))) {
              openSub();
            }
            return origMoveDispatch(ev);
          };
          moveItem.onClick = openSub;
          items.push(moveItem);
          activeMenu = makeDomNode({
            tagName: 'DIV',
            attrs: { role: 'menu', 'data-state': 'open' },
            children: items
          });
          customBody.appendChild(activeMenu);
        }
      });
      const row = makeDomNode({ tagName: 'LI', children: [makeDomNode({ tagName: 'DIV', children: [link] }), btn] });
      return row;
    };

    const filterBtn = makeDomNode({
      tagName: 'BUTTON',
      attrs: { 'aria-label': 'Group and sort' },
      innerText: '≡',
      onClick: () => {
        const customOpt = makeDomNode({
          tagName: 'DIV',
          attrs: { role: 'menuitem' },
          innerText: 'Group by Custom',
          onClick: () => {
            customGroupingSelected = true;
            if (createdGroupName && !antigravityGroupNode) {
              groupListNode = makeDomNode({ tagName: 'UL', children: [] });
              antigravityGroupNode = makeDomNode({
                tagName: 'DIV',
                className: 'folder',
                children: [makeDomNode({ tagName: 'SPAN', innerText: createdGroupName }), groupListNode]
              });
              navEl.appendChild(antigravityGroupNode);
            }
            if (filterMenu.parentElement) filterMenu.parentElement.removeChild(filterMenu);
          }
        });
        const filterMenu = makeDomNode({ tagName: 'DIV', attrs: { role: 'menu' }, children: [customOpt] });
        customBody.appendChild(filterMenu);
      }
    });

    const rowCurrent = makeChatRow('/chat/c111-2222', 'BK Audit Current');
    const rowEarlierBk = makeChatRow('/chat/c111-0001', 'BK Audit Earlier');
    const rowPersonal = makeChatRow('/chat/user-9999', 'Personal grocery list');
    navEl.appendChild(filterBtn);
    navEl.appendChild(rowCurrent);
    navEl.appendChild(rowEarlierBk);
    navEl.appendChild(rowPersonal);

    // Seed storage with tracked BK chat ID c111-0001 (user-9999 is personal and NOT tracked)
    const createCtx = makeCtx(customBody, {
      bkTrackedClaudeChats: [
        { id: 'c111-0001', path: '/chat/c111-0001' },
        { id: 'c111-2222', path: '/chat/c111-2222' }
      ]
    });
    const createRes = await createCtx.ensureChatInAntigravityGroup('Antigravity');
    assert.strictEqual(createdGroupName, 'Antigravity', 'Must create group named "Antigravity" via New group modal');
    assert.strictEqual(customGroupingSelected, true, 'Must switch sidebar to "Group by Custom"');
    assert.strictEqual(createRes.success, true);
    assert.ok(movedPaths.includes('/chat/c111-2222'), 'Must append current chat into newly created Antigravity group');
    assert.ok(movedPaths.includes('/chat/c111-0001'), 'Must also append ungrouped tracked BK chats into Antigravity group');
    assert.strictEqual(movedPaths.includes('/chat/user-9999'), false, 'Must NEVER move unrelated personal chats');

    // 3. Checked submenu item (aria-checked="true") must NOT double-click/toggle membership
    let checkedToggled = false;
    const checkedAntigravity = makeDomNode({
      tagName: 'DIV',
      attrs: { role: 'menuitemradio', 'aria-checked': 'true', 'data-state': 'checked' },
      innerText: 'Antigravity',
      onClick: () => { checkedToggled = true; }
    });
    const checkedSub = makeDomNode({ tagName: 'DIV', id: 'checked-sub', attrs: { role: 'menu', 'data-state': 'open' }, children: [checkedAntigravity] });
    const checkedMove = makeDomNode({
      tagName: 'DIV',
      attrs: { role: 'menuitem', 'aria-controls': 'checked-sub' },
      innerText: 'Move to group',
      onClick: () => { if (!checkedSub.parentElement) checkedBody.appendChild(checkedSub); }
    });
    const checkedMenu = makeDomNode({ tagName: 'DIV', attrs: { role: 'menu', 'data-state': 'open' }, children: [checkedMove] });
    const checkedDots = makeDomNode({ tagName: 'BUTTON', attrs: { 'data-cds-icon-only': '' }, onClick: () => { checkedBody.appendChild(checkedMenu); } });
    const checkedRow = makeDomNode({ tagName: 'LI', children: [makeDomNode({ tagName: 'A', href: '/chat/c111-2222', innerText: 'Checked' }), checkedDots] });
    const checkedBody = makeDomNode({ tagName: 'BODY', dispatchEvent() {}, children: [makeDomNode({ tagName: 'NAV', children: [checkedRow] })] });
    checkedBody.dispatchEvent = () => true;
    const checkedCtx = makeCtx(checkedBody);
    const checkedRes = await checkedCtx.ensureChatInAntigravityGroup('Antigravity');
    assert.strictEqual(checkedToggled, false, 'Must NEVER click already-checked Antigravity group item');
    assert.strictEqual(checkedRes.success, true);
    assert.strictEqual(checkedRes.alreadyInGroup, true);

    // 4. Test Max -> Extra graceful effort fallback when "Max" option isn't in DOM menu
    const extraOpt = makeDomNode({
      tagName: 'DIV',
      attrs: { role: 'menuitem' },
      innerText: 'Extra'
    });
    const effortRow = makeDomNode({
      tagName: 'DIV',
      attrs: { role: 'menuitem' },
      innerText: 'Effort',
      onClick: () => { effBody.appendChild(extraOpt); }
    });
    const modelBtn = makeDomNode({
      tagName: 'BUTTON',
      innerText: 'Sonnet 4.5',
      onClick: () => { effBody.appendChild(effortRow); }
    });
    extraOpt.onClick = () => { modelBtn.innerText = 'Sonnet 4.5 · Extra'; };
    const effBody = makeDomNode({ tagName: 'BODY', children: [modelBtn] });
    const effCtx = makeCtx(effBody);
    const effRes = await effCtx.switchClaudeEffortLevel('max');
    assert.strictEqual(effRes, true, 'Max effort must gracefully fall back to Extra when Max option is unavailable instead of failing');
  });
});
