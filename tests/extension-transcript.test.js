import test from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import vm from 'node:vm';
import path from 'node:path';

function makeMockNode({ roleType, text, orderIndex, isInsideThinking = false }) {
  return {
    innerText: text,
    nodeType: 1,
    _orderIndex: orderIndex,
    closest: (sel) => {
      if (isInsideThinking && String(sel).includes('thought')) return {};
      if (roleType === 'user' && (String(sel).includes('user-message') || String(sel).includes('user-query'))) return {};
      return null;
    },
    querySelectorAll: () => [],
    compareDocumentPosition: (other) => {
      if (other._orderIndex > orderIndex) return 4; // DOCUMENT_POSITION_FOLLOWING
      if (other._orderIndex < orderIndex) return 2; // DOCUMENT_POSITION_PRECEDING
      return 0;
    }
  };
}

test('Slice 3: Chrome Extension Reverse Handoff UI & Transcript Extractors', async (t) => {
  await t.test('1. extension/handoff-ui.js normalizes turns and builds validated payloads', () => {
    const uiPath = path.resolve('extension/handoff-ui.js');
    assert.ok(fs.existsSync(uiPath), 'extension/handoff-ui.js must exist');
    const code = fs.readFileSync(uiPath, 'utf-8');
    const ctx = vm.createContext({
      window: { location: { href: 'https://claude.ai/new?incognito', pathname: '/new' } },
      document: null,
      navigator: {},
      chrome: { runtime: { sendMessage() {} } },
      globalThis: {},
      console: { log() {}, warn() {}, error() {} },
      setTimeout,
      clearTimeout
    });
    ctx.globalThis = ctx;
    vm.runInContext(code, ctx);

    const api = ctx.__agHandoffUI;
    assert.ok(api, 'Must expose __agHandoffUI');

    const cleaned = api.normalizeTranscriptTurns([
      { role: 'user', text: '  Hello\u200B  ' },
      { role: 'assistant', text: '   ' },
      { role: 'assistant', text: 'Hi there!\uFEFF' }
    ]);
    assert.strictEqual(cleaned.length, 2);
    assert.strictEqual(cleaned[0].text, 'Hello');
    assert.strictEqual(cleaned[1].text, 'Hi there!');

    const payload = api.buildHandoffPayload({
      provider: 'claude',
      chatUrl: 'https://claude.ai/chat/1234-5678',
      transcript: cleaned,
      isNewProject: true,
      projectName: 'My Cool App'
    });
    assert.strictEqual(payload.provider, 'claude');
    assert.strictEqual(payload.isNewProject, true);
    assert.strictEqual(payload.projectName, 'My Cool App');
    assert.strictEqual(payload.transcript.length, 2);
  });

  await t.test('2. extractClaudeConversationTranscript orders interleaved user & assistant DOM nodes accurately', () => {
    const u1 = makeMockNode({ roleType: 'user', text: 'User turn 1', orderIndex: 1 });
    const a1 = makeMockNode({ roleType: 'assistant', text: 'Claude turn 1', orderIndex: 2 });
    const u2 = makeMockNode({ roleType: 'user', text: 'User turn 2', orderIndex: 3 });
    const a2 = makeMockNode({ roleType: 'assistant', text: 'Claude turn 2', orderIndex: 4 });

    const uiCode = fs.readFileSync(path.resolve('extension/handoff-ui.js'), 'utf-8');
    const code = fs.readFileSync(path.resolve('extension/content.js'), 'utf-8');
    const ctx = vm.createContext({
      window: { location: { href: 'https://claude.ai/chat/abcd-ef12', pathname: '/chat/abcd-ef12', search: '' }, addEventListener() {} },
      document: {
        body: {},
        querySelector: () => null,
        querySelectorAll: (sel) => {
          if (String(sel).includes('user-message')) return [u1, u2];
          if (String(sel).includes('font-claude-message')) return [a1, a2];
          return [];
        },
        createElement: () => ({ style: {} }),
        head: { appendChild() {} },
        addEventListener() {}
      },
      chrome: { runtime: { connect: () => ({ onDisconnect: { addListener() {} } }), onMessage: { addListener() {} }, sendMessage() {} }, storage: { local: { get(_k, cb) { cb && cb({}); }, set() {} } } },
      MutationObserver: class { observe() {} disconnect() {} },
      console: { log() {}, warn() {}, error() {} },
      setTimeout,
      clearTimeout,
      setInterval: () => 1,
      clearInterval: () => {},
      globalThis: {}
    });
    ctx.globalThis = ctx;
    vm.runInContext(uiCode, ctx);
    vm.runInContext(code, ctx);

    assert.strictEqual(typeof ctx.extractClaudeConversationTranscript, 'function');
    const res = ctx.extractClaudeConversationTranscript();
    assert.strictEqual(res.chatUrl, 'https://claude.ai/chat/abcd-ef12');
    assert.strictEqual(res.transcript.length, 4);
    assert.deepStrictEqual(JSON.parse(JSON.stringify(res.transcript.map(t => `${t.role}:${t.text}`))), [
      'user:User turn 1',
      'assistant:Claude turn 1',
      'user:User turn 2',
      'assistant:Claude turn 2'
    ]);
  });

  await t.test('3. extractGeminiConversationTranscript orders interleaved user queries & Neon responses cleanly', () => {
    const q1 = makeMockNode({ roleType: 'user', text: 'You said Gemini user Q1\n\nGemini user Q1', orderIndex: 10 });
    const r1 = makeMockNode({ roleType: 'assistant', text: 'Gemini answer 1', orderIndex: 20 });

    const uiCode = fs.readFileSync(path.resolve('extension/handoff-ui.js'), 'utf-8');
    const code = fs.readFileSync(path.resolve('extension/gemini-content.js'), 'utf-8');
    const ctx = vm.createContext({
      window: { location: { href: 'https://gemini.google.com/app/xyz9876', pathname: '/app/xyz9876' }, addEventListener() {} },
      document: {
        body: {},
        querySelector: () => null,
        querySelectorAll: (sel) => {
          if (String(sel).includes('user-query')) return [q1];
          if (String(sel) === 'model-response') return [r1];
          return [];
        },
        createElement: () => ({ style: {} }),
        head: { appendChild() {} }
      },
      chrome: { runtime: { connect: () => ({ onDisconnect: { addListener() {} } }), onMessage: { addListener() {} }, sendMessage() {} }, storage: { local: { get(_k, cb) { cb && cb({}); }, set() {} } } },
      MutationObserver: class { observe() {} disconnect() {} },
      console: { log() {}, warn() {}, error() {} },
      setTimeout,
      clearTimeout,
      setInterval: () => 1,
      clearInterval: () => {},
      Blob,
      TextEncoder,
      Buffer,
      globalThis: {}
    });
    ctx.globalThis = ctx;
    vm.runInContext(uiCode, ctx);
    vm.runInContext(code, ctx);

    assert.strictEqual(typeof ctx.extractGeminiConversationTranscript, 'function');
    const res = ctx.extractGeminiConversationTranscript();
    assert.strictEqual(res.chatUrl, 'https://gemini.google.com/app/xyz9876');
    assert.strictEqual(res.transcript.length, 2);
    assert.deepStrictEqual(JSON.parse(JSON.stringify(res.transcript.map(t => `${t.role}:${t.text}`))), [
      'user:Gemini user Q1',
      'assistant:Gemini answer 1'
    ]);
  });

  await t.test('4. manifest.json injects handoff-ui.js and popup.html/background.js wire handoff controls', () => {
    const manifest = JSON.parse(fs.readFileSync(path.resolve('extension/manifest.json'), 'utf-8'));
    for (const cs of manifest.content_scripts) {
      assert.ok(cs.js.includes('handoff-ui.js'), 'Every content script must load handoff-ui.js first');
      assert.strictEqual(cs.js[0], 'handoff-ui.js');
    }

    const bg = fs.readFileSync(path.resolve('extension/background.js'), 'utf-8');
    assert.ok(bg.includes('CHECK_IS_WORKER_TAB'));
    assert.ok(bg.includes('FETCH_PROJECTS_LIST'));
    assert.ok(bg.includes('SUBMIT_REVERSE_HANDOFF'));

    const popupHtml = fs.readFileSync(path.resolve('extension/popup.html'), 'utf-8');
    assert.ok(popupHtml.includes('sendHandoffBtn'));
  });

  await t.test('5. handoff-ui.js deduplicates concurrent async mounts and re-mounts pill after SPA DOM wipes', async () => {
    const uiCode = fs.readFileSync(path.resolve('extension/handoff-ui.js'), 'utf-8');

    function makeTreeNode(tagName = 'DIV') {
      const node = {
        tagName,
        id: '',
        textContent: '',
        style: {},
        children: [],
        parentNode: null,
        onclick: null,
        appendChild(ch) {
          ch.parentNode = node;
          node.children.push(ch);
          return ch;
        },
        removeChild(ch) {
          node.children = node.children.filter(c => c !== ch);
          ch.parentNode = null;
          return ch;
        }
      };
      return node;
    }

    const body = makeTreeNode('BODY');
    const pendingCallbacks = [];
    const observers = [];
    const findById = (rootNode, id) => {
      for (const ch of rootNode.children || []) {
        if (ch.id === id) return ch;
        const nested = findById(ch, id);
        if (nested) return nested;
      }
      return null;
    };

    const ctx = vm.createContext({
      window: { location: { href: 'https://claude.ai/chat/1234', pathname: '/chat/1234' }, addEventListener() {} },
      document: {
        body,
        getElementById: (id) => findById(body, id),
        createElement: (tag) => makeTreeNode(tag.toUpperCase()),
        querySelector: () => null,
        querySelectorAll: () => [],
        addEventListener() {}
      },
      chrome: {
        runtime: {
          sendMessage(msg, cb) {
            if (msg?.type === 'CHECK_IS_WORKER_TAB') pendingCallbacks.push(cb);
            else if (cb) cb({ ok: true });
          }
        }
      },
      MutationObserver: class {
        constructor(cb) { this.cb = cb; observers.push(this); }
        observe() {}
        disconnect() {}
      },
      console: { log() {}, warn() {}, error() {} },
      setTimeout,
      clearTimeout,
      setInterval: () => 1,
      clearInterval: () => {},
      Promise,
      globalThis: {}
    });
    ctx.globalThis = ctx;
    vm.runInContext(uiCode, ctx);

    const ui = ctx.globalThis.__agHandoffUI;
    assert.strictEqual(typeof ui.ensureReverseHandoffWidgetMounted, 'function', 'Must export ensureReverseHandoffWidgetMounted');

    // Race two mounts before CHECK_IS_WORKER_TAB resolves -> must still render only 1 pill
    const p1 = ui.mountReverseHandoffWidget({ provider: 'claude', extractTranscriptFn: () => ({ transcript: [] }) });
    const p2 = ui.mountReverseHandoffWidget({ provider: 'claude', extractTranscriptFn: () => ({ transcript: [] }) });
    for (const cb of pendingCallbacks.splice(0)) cb({ ok: true, isWorkerTab: false });
    await Promise.all([p1, p2]);
    assert.strictEqual(body.children.filter(c => c.id === 'ag-send-handoff-pill').length, 1, 'Must never append duplicate pills on concurrent calls');

    // Start SPA persistence observer, wipe pill from body (simulating React/Angular re-render), trigger observer
    ui.ensureReverseHandoffWidgetMounted({ provider: 'claude', extractTranscriptFn: () => ({ transcript: [] }) });
    assert.ok(observers.length >= 1, 'ensureReverseHandoffWidgetMounted must attach a MutationObserver');

    const pill = findById(body, 'ag-send-handoff-pill');
    body.removeChild(pill);
    assert.strictEqual(findById(body, 'ag-send-handoff-pill'), null);

    observers[0].cb([]);
    await new Promise(r => setTimeout(r, 40));
    for (const cb of pendingCallbacks.splice(0)) cb({ ok: true, isWorkerTab: false });
    await new Promise(r => setTimeout(r, 20));
    assert.ok(findById(body, 'ag-send-handoff-pill'), 'MutationObserver must re-mount pill after SPA DOM wipe');
  });

  await t.test('6. content.js and gemini-content.js handle MOUNT_HANDOFF_PILL and wire ensureReverseHandoffWidgetMounted', async () => {
    const uiCode = fs.readFileSync(path.resolve('extension/handoff-ui.js'), 'utf-8');
    const claudeCode = fs.readFileSync(path.resolve('extension/content.js'), 'utf-8');
    const geminiCode = fs.readFileSync(path.resolve('extension/gemini-content.js'), 'utf-8');

    assert.ok(claudeCode.includes('ensureReverseHandoffWidgetMounted'), 'content.js must use ensureReverseHandoffWidgetMounted');
    assert.ok(geminiCode.includes('ensureReverseHandoffWidgetMounted'), 'gemini-content.js must use ensureReverseHandoffWidgetMounted');

    for (const [label, url, pathname, scriptCode] of [
      ['claude', 'https://claude.ai/chat/1111', '/chat/1111', claudeCode],
      ['gemini', 'https://gemini.google.com/app/2222', '/app/2222', geminiCode]
    ]) {
      const listeners = [];
      const ctx = vm.createContext({
        window: { location: { href: url, pathname, origin: new URL(url).origin, search: '' }, addEventListener() {}, removeEventListener() {} },
        document: {
          body: { appendChild() {}, children: [] },
          head: { appendChild() {}, children: [] },
          getElementById: () => null,
          querySelector: () => null,
          querySelectorAll: () => [],
          createElement: () => ({ style: {}, setAttribute() {}, addEventListener() {} }),
          addEventListener() {}
        },
        chrome: {
          runtime: {
            connect: () => ({ onDisconnect: { addListener() {} } }),
            onMessage: { addListener(fn) { listeners.push(fn); } },
            sendMessage(_msg, cb) { cb && cb({ ok: true, isWorkerTab: false }); }
          },
          storage: { local: { get(_k, cb) { cb && cb({}); }, set(_v, cb) { cb && cb(); } } }
        },
        MutationObserver: class { observe() {} disconnect() {} },
        MouseEvent: class {}, PointerEvent: class {}, KeyboardEvent: class {}, InputEvent: class {}, FocusEvent: class {},
        console: { log() {}, warn() {}, error() {} },
        setTimeout, clearTimeout, setInterval: () => 1, clearInterval: () => {},
        Blob, TextEncoder, Buffer, Promise, Map, Set, JSON, Date, RegExp, globalThis: {}
      });
      ctx.globalThis = ctx;
      vm.runInContext(uiCode, ctx);
      let mountCalls = 0;
      const origEnsure = ctx.globalThis.__agHandoffUI.ensureReverseHandoffWidgetMounted;
      ctx.globalThis.__agHandoffUI.ensureReverseHandoffWidgetMounted = (opts) => {
        mountCalls += 1;
        return origEnsure ? origEnsure(opts) : undefined;
      };
      vm.runInContext(scriptCode, ctx);

      const beforeCount = mountCalls;
      let reply = null;
      for (const fn of listeners) {
        fn({ type: 'MOUNT_HANDOFF_PILL' }, {}, (r) => { reply = r; });
      }
      assert.strictEqual(reply && reply.ok, true, `${label} must respond { ok: true } to MOUNT_HANDOFF_PILL`);
      assert.ok(mountCalls > beforeCount, `${label} MOUNT_HANDOFF_PILL must trigger widget mount`);
    }
  });

  await t.test('7. background.js restricts CHECK_IS_WORKER_TAB to active isolated worker window and reinjects open tabs on startup/install', async (t2) => {
    const bgCode = fs.readFileSync(path.resolve('extension/background.js'), 'utf-8');
    const trackedTimers = new Set();
    t2.after(() => {
      for (const id of trackedTimers) clearTimeout(id);
      trackedTimers.clear();
    });

    async function runBgScenario({ storageSeed, openTabs = [] }) {
      const msgListeners = [];
      const installedListeners = [];
      const startupListeners = [];
      const injectedCalls = [];

      const chromeMock = {
        runtime: {
          lastError: null,
          onMessage: { addListener(fn) { msgListeners.push(fn); } },
          onInstalled: { addListener(fn) { installedListeners.push(fn); } },
          onStartup: { addListener(fn) { startupListeners.push(fn); } },
          onConnect: { addListener() {} },
          reload() {}
        },
        storage: {
          local: {
            get(_k, cb) { cb && cb(storageSeed); },
            set(_v, cb) { cb && cb(); }
          },
          onChanged: { addListener() {} }
        },
        alarms: {
          create() {},
          onAlarm: { addListener() {} }
        },
        action: { setBadgeText() {}, setBadgeBackgroundColor() {} },
        tabs: {
          query(queryInfo, cb) {
            const matches = openTabs.filter(t => {
              const urls = Array.isArray(queryInfo?.url) ? queryInfo.url : [queryInfo?.url].filter(Boolean);
              if (urls.length === 0) return true;
              return urls.some(u => (u.includes('claude.ai') && t.url.includes('claude.ai')) || (u.includes('gemini.google.com') && t.url.includes('gemini.google.com')));
            });
            if (cb) cb(matches);
            return Promise.resolve(matches);
          },
          sendMessage(_tabId, _msg, cb) {
            chromeMock.runtime.lastError = { message: 'Receiving end does not exist' };
            cb && cb(undefined);
            chromeMock.runtime.lastError = null;
          },
          reload(_id, cb) { cb && cb(); },
          onRemoved: { addListener() {} }
        },
        windows: { onRemoved: { addListener() {} } },
        scripting: {
          async executeScript(opts) {
            injectedCalls.push(opts);
            return [];
          }
        }
      };

      const ctx = vm.createContext({
        chrome: chromeMock,
        fetch: async () => ({ ok: false, json: async () => ({}) }),
        WebSocket: class { close() {} },
        URL,
        console: { log() {}, warn() {}, error() {} },
        setTimeout: (fn, ms, ...a) => {
          const id = setTimeout(() => { trackedTimers.delete(id); fn(...a); }, ms);
          trackedTimers.add(id);
          return id;
        },
        clearTimeout: (id) => { trackedTimers.delete(id); clearTimeout(id); },
        setInterval: () => 1,
        clearInterval: () => {},
        Promise, Map, Set, JSON, Date, RegExp, globalThis: {}
      });
      ctx.globalThis = ctx;
      vm.runInContext(bgCode, ctx);

      return { msgListeners, installedListeners, startupListeners, injectedCalls };
    }

    // Personal window (windowId=1) must NOT be suppressed even if tabId matches stale workerTabIds
    const s1 = await runBgScenario({
      storageSeed: { isolateTabs: true, workerWindowId: 999, workerTabIds: { claude: 101, gemini: 202 } },
      openTabs: [
        { id: 11, url: 'https://claude.ai/chat/abc', windowId: 1, discarded: false },
        { id: 22, url: 'https://gemini.google.com/app', windowId: 1, discarded: false }
      ]
    });

    const askWorker = (listeners, sender) => new Promise(resolve => {
      for (const fn of listeners) fn({ type: 'CHECK_IS_WORKER_TAB' }, sender, resolve);
    });

    const personalWinResp = await askWorker(s1.msgListeners, { tab: { id: 101, windowId: 1 } });
    assert.strictEqual(personalWinResp.isWorkerTab, false, 'Personal window tab must NEVER be misclassified as worker tab');

    const isolatedWinResp = await askWorker(s1.msgListeners, { tab: { id: 101, windowId: 999 } });
    assert.strictEqual(isolatedWinResp.isWorkerTab, true, 'Isolated worker window tab SHOULD suppress reverse-handoff pill');

    const sNoWin = await runBgScenario({
      storageSeed: { isolateTabs: true, workerWindowId: null, workerTabIds: { claude: 101 } }
    });
    const noWinResp = await askWorker(sNoWin.msgListeners, { tab: { id: 101, windowId: 1 } });
    assert.strictEqual(noWinResp.isWorkerTab, false, 'When workerWindowId is null, tab must not be misclassified as worker tab');

    // Trigger onInstalled and confirm open Claude & Gemini tabs are re-injected
    for (const fn of s1.installedListeners) fn({ reason: 'update' });
    await new Promise(r => setTimeout(r, 60));

    const claudeHandoffInject = s1.injectedCalls.some(c => c.target?.tabId === 11 && Array.isArray(c.files) && c.files.includes('handoff-ui.js'));
    const geminiHandoffInject = s1.injectedCalls.some(c => c.target?.tabId === 22 && Array.isArray(c.files) && c.files.includes('handoff-ui.js'));
    assert.ok(claudeHandoffInject, 'onInstalled must re-inject handoff-ui.js into already-open Claude tabs');
    assert.ok(geminiHandoffInject, 'onInstalled must re-inject handoff-ui.js into already-open Gemini tabs');

    // Verify SUBMIT_REVERSE_HANDOFF propagates real server error & localhost fallback
    let fetchMode = 'http_error';
    const ctxHandoff = vm.createContext({
      chrome: {
        runtime: {
          lastError: null,
          onMessage: { addListener(fn) { handoffListeners.push(fn); } },
          onInstalled: { addListener() {} },
          onStartup: { addListener() {} },
          onConnect: { addListener() {} },
          reload() {}
        },
        storage: { local: { get(_k, cb) { cb && cb({}); }, set(_v, cb) { cb && cb(); } }, onChanged: { addListener() {} } },
        alarms: { create() {}, onAlarm: { addListener() {} } },
        action: { setBadgeText() {}, setBadgeBackgroundColor() {} },
        tabs: { query(_q, cb) { cb && cb([]); return Promise.resolve([]); }, onRemoved: { addListener() {} } },
        windows: { onRemoved: { addListener() {} } }
      },
      fetch: async (url) => {
        if (fetchMode === 'http_error') {
          return { ok: false, status: 400, text: async () => JSON.stringify({ ok: false, error: 'Target workspace missing' }) };
        }
        if (String(url).includes('127.0.0.1')) {
          throw new Error('Failed to fetch');
        }
        return { ok: true, status: 200, text: async () => JSON.stringify({ ok: true, handoffId: 'handoff_fb_1' }) };
      },
      AbortController,
      WebSocket: class { close() {} },
      URL,
      console: { log() {}, warn() {}, error() {} },
      setTimeout: (fn, ms, ...a) => {
        const id = setTimeout(() => { trackedTimers.delete(id); fn(...a); }, ms);
        trackedTimers.add(id);
        return id;
      },
      clearTimeout: (id) => { trackedTimers.delete(id); clearTimeout(id); },
      setInterval: () => 1,
      clearInterval: () => {},
      Promise, Map, Set, JSON, Date, RegExp, globalThis: {}
    });
    const handoffListeners = [];
    ctxHandoff.globalThis = ctxHandoff;
    vm.runInContext(bgCode, ctxHandoff);

    const submitHandoff = () => new Promise(resolve => {
      for (const fn of handoffListeners) fn({ type: 'SUBMIT_REVERSE_HANDOFF', payload: { projectName: 'Gsoc' } }, {}, resolve);
    });
    const errRes = await submitHandoff();
    assert.strictEqual(errRes.ok, false);
    assert.strictEqual(errRes.error, 'Target workspace missing', 'Must surface real daemon HTTP error instead of Empty daemon response');

    fetchMode = 'localhost_fallback';
    const fbRes = await submitHandoff();
    assert.strictEqual(fbRes.ok, true);
    assert.strictEqual(fbRes.handoffId, 'handoff_fb_1', 'Must retry http://localhost:4100 if 127.0.0.1 fails');
  });
});
