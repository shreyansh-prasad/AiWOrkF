import test from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import vm from 'node:vm';
import path from 'node:path';

test('Slice 3: Multi-Provider Extension Manifest & Background Dispatcher', async (t) => {
  await t.test('manifest.json authorizes gemini.google.com and registers gemini-content.js', () => {
    const manifest = JSON.parse(fs.readFileSync(path.resolve('extension/manifest.json'), 'utf8'));
    assert.ok(manifest.host_permissions.includes('https://gemini.google.com/*'), 'Missing gemini.google.com host permission');
    const geminiEntry = manifest.content_scripts.find(cs => Array.isArray(cs.matches) && cs.matches.includes('https://gemini.google.com/*'));
    assert.ok(geminiEntry, 'Missing gemini.google.com content_scripts entry');
    assert.ok(geminiEntry.js.includes('gemini-content.js'));
  });

  await t.test('background.js routes gemini consultations to gemini.google.com tab & fails fast on modelNotFound', async () => {
    const bgCode = fs.readFileSync(path.resolve('extension/background.js'), 'utf8');
    const fetchCalls = [];
    const sentMessages = [];
    const createdTabs = [];
    const alarmsCreated = [];

    const chromeMock = {
      action: { setBadgeText() {}, setBadgeBackgroundColor() {} },
      storage: {
        local: { get(_k, cb) { cb && cb({ autoEnabled: true, userModelPreference: 'auto' }); }, set() {} },
        onChanged: { addListener() {} }
      },
      alarms: {
        create(name) { alarmsCreated.push(name); },
        onAlarm: { addListener() {} }
      },
      runtime: {
        onConnect: { addListener() {} },
        onStartup: { addListener() {} },
        onInstalled: { addListener() {} },
        onMessage: { addListener() {} },
        lastError: null
      },
      tabs: {
        onUpdated: { addListener(fn) { setTimeout(() => fn(501, { status: 'complete' }), 5); }, removeListener() {} },
        async query(q) {
          if (q.url && q.url.includes('gemini.google.com')) return [{ id: 777, url: 'https://gemini.google.com/app', discarded: false }];
          return [{ id: 111, url: 'https://claude.ai/new', discarded: false }];
        },
        async update(id, props) { return { id, ...props }; },
        async create(props) { createdTabs.push(props); return { id: 888, ...props }; },
        async reload() {},
        sendMessage(tabId, msg, cb) {
          sentMessages.push({ tabId, msg });
          if (msg.type === 'PING') {
            return cb ? cb({ alive: true }) : Promise.resolve({ alive: true });
          }
          if (msg.type === 'EXECUTE_CONSULTATION') {
            const failRes = { modelNotFound: true, error: 'ModelNotFound: "Neon" not in Gemini picker' };
            return cb ? cb(failRes) : Promise.resolve(failRes);
          }
          return cb ? cb({}) : Promise.resolve({});
        }
      },
      scripting: { async executeScript() { return [{ result: true }]; } }
    };

    const context = vm.createContext({
      chrome: chromeMock,
      console: { log() {}, warn() {}, error() {} },
      fetch: async (url, opts) => {
        fetchCalls.push({ url, opts });
        if (url.endsWith('/api/claim')) return { ok: true, json: async () => ({ success: true }) };
        return { ok: true, json: async () => ({ success: true }) };
      },
      WebSocket: class FakeWS { constructor() { this.readyState = 3; } close() {} },
      setInterval: () => 1,
      clearInterval: () => {},
      setTimeout,
      clearTimeout,
      Map,
      Set,
      JSON,
      Date,
      Promise
    });

    vm.runInContext(bgCode, context);
    assert.strictEqual(typeof context.handleConsultation, 'function');

    await context.handleConsultation({
      id: 'consult_gem_test_1',
      title: 'Test Gemini',
      question: 'hi',
      provider: 'gemini',
      modelPreference: 'Neon',
      reasoningEffort: 'neon',
      forceNewChat: true
    });

    const execMsg = sentMessages.find(m => m.msg.type === 'EXECUTE_CONSULTATION');
    assert.ok(execMsg, 'Should dispatch EXECUTE_CONSULTATION');
    assert.strictEqual(execMsg.tabId, 777, 'Should route gemini provider to Gemini tab 777');

    const failPost = fetchCalls.find(f => f.url.endsWith('/api/fail'));
    assert.ok(failPost, 'Should call /api/fail immediately on modelNotFound without silent fallback');
    assert.ok(failPost.opts.body.includes('ModelNotFound'));
  });

  await t.test('Parallel per-provider lanes execute Gemini & Claude concurrently, forward leaseToken, and enforce local cooldown', async () => {
    const bgCode = fs.readFileSync(path.resolve('extension/background.js'), 'utf8');
    const fetchCalls = [];
    const dispatchOrder = [];
    let releaseGemini;
    const geminiHold = new Promise(r => { releaseGemini = r; });

    const chromeMock = {
      action: { setBadgeText() {}, setBadgeBackgroundColor() {} },
      storage: {
        local: { get(_k, cb) { cb && cb({ autoEnabled: true, userModelPreference: 'auto' }); }, set() {} },
        onChanged: { addListener() {} }
      },
      alarms: { create() {}, onAlarm: { addListener() {} } },
      runtime: {
        onConnect: { addListener() {} },
        onStartup: { addListener() {} },
        onInstalled: { addListener() {} },
        onMessage: { addListener() {} },
        lastError: null
      },
      tabs: {
        onUpdated: { addListener(fn) { setTimeout(() => fn(501, { status: 'complete' }), 5); }, removeListener() {} },
        async query(q) {
          if (q.url && q.url.includes('gemini.google.com')) return [{ id: 777, url: 'https://gemini.google.com/app', discarded: false }];
          return [{ id: 111, url: 'https://claude.ai/new', discarded: false }];
        },
        async update(id, props) { return { id, ...props }; },
        async create(props) { return { id: 888, ...props }; },
        async reload() {},
        sendMessage(tabId, msg, cb) {
          if (msg.type === 'PING') return cb ? cb({ alive: true }) : Promise.resolve({ alive: true });
          if (msg.type === 'CHECK_STATUS') return cb ? cb({ ok: true }) : Promise.resolve({ ok: true });
          if (msg.type === 'EXECUTE_CONSULTATION') {
            if (tabId === 777) {
              dispatchOrder.push('gemini:start');
              geminiHold.then(() => {
                dispatchOrder.push('gemini:end');
                cb && cb({ success: true, responseText: 'Gemini done', chatUrl: 'https://gemini.google.com/app/g1' });
              });
              return;
            }
            dispatchOrder.push('claude:start');
            dispatchOrder.push('claude:end');
            return cb && cb({ success: true, responseText: 'Claude done', chatUrl: 'https://claude.ai/chat/c1' });
          }
        }
      },
      scripting: { async executeScript() { return [{ result: true }]; } }
    };

    const context = vm.createContext({
      chrome: chromeMock,
      console: { log() {}, warn() {}, error() {} },
      fetch: async (url, opts) => {
        fetchCalls.push({ url, opts });
        if (url.endsWith('/api/claim')) return { ok: true, json: async () => ({ success: true, leaseToken: 42 }) };
        return { ok: true, json: async () => ({ success: true }) };
      },
      WebSocket: class FakeWS { constructor() { this.readyState = 3; } close() {} },
      setInterval: () => 1,
      clearInterval: () => {},
      setTimeout,
      clearTimeout,
      Map,
      Set,
      JSON,
      Date,
      Promise
    });

    vm.runInContext(bgCode, context);
    assert.ok(context.lanes && context.lanes.claude && context.lanes.gemini, 'Must expose per-provider lanes instead of global lock');

    // Start Gemini first (holds open), then start Claude immediately
    const gemPromise = context.handleConsultation({ id: 'c_gem_1', provider: 'gemini', title: 'Gem', question: 'Q1' });
    await new Promise(r => setTimeout(r, 15));
    await context.handleConsultation({ id: 'c_cla_1', provider: 'claude', title: 'Cla', question: 'Q2' });

    // Claude must finish BEFORE Gemini releases!
    assert.deepStrictEqual(dispatchOrder, ['gemini:start', 'claude:start', 'claude:end']);
    releaseGemini();
    await gemPromise;
    assert.deepStrictEqual(dispatchOrder, ['gemini:start', 'claude:start', 'claude:end', 'gemini:end']);

    const respondPosts = fetchCalls.filter(f => f.url.endsWith('/api/respond'));
    assert.strictEqual(respondPosts.length, 2);
    assert.strictEqual(JSON.parse(respondPosts[0].opts.body).leaseToken, 42, 'Must forward leaseToken on /api/respond');

    // Verify lane rate-limit sets local cooldownUntil
    context.markLaneCooldown('claude', 60000);
    assert.strictEqual(context.isLaneReady('claude'), false);
    assert.strictEqual(context.isLaneReady('gemini'), true);
  });

  await t.test('Account rotation reloads claude.ai/new cleanly and retries once under same lease', async () => {
    const bgCode = fs.readFileSync(path.resolve('extension/background.js'), 'utf8');
    let attempt = 0;
    const updatedUrls = [];
    const responses = [];

    const chromeMock = {
      action: { setBadgeText() {}, setBadgeBackgroundColor() {} },
      storage: { local: { get(_k, cb) { cb && cb({ autoEnabled: true, userModelPreference: 'auto' }); }, set() {} }, onChanged: { addListener() {} } },
      alarms: { create() {}, onAlarm: { addListener() {} } },
      runtime: { onConnect: { addListener() {} }, onStartup: { addListener() {} }, onInstalled: { addListener() {} }, onMessage: { addListener() {} }, lastError: null },
      tabs: {
        onUpdated: { addListener(fn) { setTimeout(() => fn(111, { status: 'complete' }), 5); }, removeListener() {} },
        async query() { return [{ id: 111, url: 'https://claude.ai/new', discarded: false }]; },
        async update(id, props) { updatedUrls.push(props.url); return { id, ...props }; },
        async create(props) { return { id: 888, ...props }; },
        async reload() {},
        sendMessage(tabId, msg, cb) {
          if (msg.type === 'PING') return cb ? cb({ alive: true }) : Promise.resolve({ alive: true });
          if (msg.type === 'CHECK_STATUS') return cb ? cb({ ok: true }) : Promise.resolve({ ok: true });
          if (msg.type === 'EXECUTE_CONSULTATION') {
            attempt++;
            if (attempt === 1) return cb && cb({ rotated: true, label: 'Backup-Acc' });
            return cb && cb({ success: true, responseText: 'Recovered on Backup-Acc', chatUrl: 'https://claude.ai/chat/b2' });
          }
        }
      },
      scripting: { async executeScript() { return [{ result: true }]; } }
    };

    const context = vm.createContext({
      chrome: chromeMock, console: { log() {}, warn() {}, error() {} },
      fetch: async (url, opts) => {
        if (url.endsWith('/api/respond')) responses.push(JSON.parse(opts.body));
        if (url.endsWith('/api/claim')) return { ok: true, json: async () => ({ success: true, leaseToken: 7 }) };
        return { ok: true, json: async () => ({ success: true }) };
      },
      WebSocket: class FakeWS { constructor() { this.readyState = 3; } close() {} },
      setInterval: () => 1, clearInterval: () => {}, setTimeout, clearTimeout, Map, Set, JSON, Date, Promise
    });

    vm.runInContext(bgCode, context);
    await context.handleConsultation({ id: 'c_rot_1', provider: 'claude', title: 'Rot', question: 'Q' });
    assert.strictEqual(attempt, 2);
    assert.ok(updatedUrls.includes('https://claude.ai/new'));
    assert.strictEqual(responses[0].responseText, 'Recovered on Backup-Acc');
    assert.strictEqual(responses[0].leaseToken, 7);
  });

  await t.test('Worker isolation creates unfocused AI Brain window and never hijacks user personal tabs', async () => {
    const bgCode = fs.readFileSync(path.resolve('extension/background.js'), 'utf8');
    const createdWindows = [];
    const updatedWindows = [];
    const createdTabs = [];
    const sentExecutions = [];
    const personalClaudeTab = { id: 10, windowId: 1, url: 'https://claude.ai/chat/my-personal-work', active: true, discarded: false };
    const personalGeminiTab = { id: 20, windowId: 1, url: 'https://gemini.google.com/app/my-personal-chat', active: true, discarded: false };
    const allTabs = new Map([[10, personalClaudeTab], [20, personalGeminiTab]]);

    const chromeMock = {
      action: { setBadgeText() {}, setBadgeBackgroundColor() {} },
      storage: {
        local: { get(_k, cb) { cb && cb({ autoEnabled: true, userModelPreference: 'auto', isolateTabs: true, pauseWhenUserActive: true }); }, set() {} },
        onChanged: { addListener() {} }
      },
      alarms: { create() {}, onAlarm: { addListener() {} } },
      runtime: { onConnect: { addListener() {} }, onStartup: { addListener() {} }, onInstalled: { addListener() {} }, onMessage: { addListener() {} }, lastError: null },
      windows: {
        onRemoved: { addListener() {} },
        async get(id) { return id === 900 ? { id: 900 } : null; },
        async update(id, props) { updatedWindows.push({ id, props }); return { id, ...props }; },
        async create(opts) {
          createdWindows.push(opts);
          const tab = { id: 501, windowId: 900, url: opts.url, active: true, discarded: false };
          allTabs.set(501, tab);
          return { id: 900, tabs: [tab] };
        }
      },
      tabs: {
        onRemoved: { addListener() {} },
        onUpdated: { addListener(fn) { setTimeout(() => fn(501, { status: 'complete' }), 5); setTimeout(() => fn(502, { status: 'complete' }), 5); }, removeListener() {} },
        async get(id) { return allTabs.get(id) || null; },
        async query(q) {
          const list = Array.from(allTabs.values());
          if (q.windowId != null) return list.filter(t => t.windowId === q.windowId);
          if (q.url && q.url.includes('gemini')) return list.filter(t => t.url.includes('gemini'));
          if (q.url && q.url.includes('claude')) return list.filter(t => t.url.includes('claude'));
          return list;
        },
        async update(id, props) { const t = allTabs.get(id); if (t) Object.assign(t, props); return t; },
        async create(props) {
          createdTabs.push(props);
          const tab = { id: 502, windowId: props.windowId || 900, url: props.url, active: !!props.active, discarded: false };
          allTabs.set(502, tab);
          return tab;
        },
        async reload() {},
        sendMessage(tabId, msg, cb) {
          if (msg.type === 'PING') return cb && cb({ alive: true });
          if (msg.type === 'GET_USER_ACTIVITY') return cb && cb({ ok: true, isGenerating: false, lastUserInputAt: 0 });
          if (msg.type === 'EXECUTE_CONSULTATION') {
            sentExecutions.push(tabId);
            return cb && cb({ success: true, responseText: 'Isolated ok', chatUrl: 'https://claude.ai/chat/w1' });
          }
          cb && cb({ ok: true });
        }
      },
      scripting: { async executeScript() { return [{ result: true }]; } }
    };

    const context = vm.createContext({
      chrome: chromeMock, console: { log() {}, warn() {}, error() {} },
      fetch: async (url) => {
        if (url.endsWith('/api/claim')) return { ok: true, json: async () => ({ success: true, leaseToken: 9 }) };
        return { ok: true, json: async () => ({ success: true }) };
      },
      WebSocket: class FakeWS { constructor() { this.readyState = 3; } close() {} },
      setInterval: () => 1, clearInterval: () => {}, setTimeout, clearTimeout, Map, Set, JSON, Date, Promise
    });

    vm.runInContext(bgCode, context);
    await context.handleConsultation({ id: 'c_iso_1', provider: 'claude', title: 'Claude Iso', question: 'Q' });
    await context.handleConsultation({ id: 'c_iso_2', provider: 'gemini', title: 'Gemini Iso', question: 'Q' });
    await context.handleConsultation({ id: 'c_iso_3', provider: 'claude', title: 'Claude Reuse', question: 'Q2' });

    assert.strictEqual(createdWindows.length, 1, 'Should open exactly 1 dedicated AI Brain worker window');
    assert.strictEqual(createdWindows[0].focused, false, 'Worker window must open unfocused so user is not interrupted');
    assert.ok(updatedWindows.some(w => w.id === 900 && w.props.state === 'minimized'), 'New worker window must immediately minimize to stay out of user view');
    assert.strictEqual(updatedWindows.some(w => w.props.focused === true || w.props.drawAttention === true), false, 'Must NEVER focus or flash worker window automatically');
    assert.strictEqual(createdTabs.length, 1, 'Second provider joins existing worker window in a background tab');
    assert.strictEqual(createdTabs[0].active, false, 'Background worker tab must not steal tab focus');
    assert.deepStrictEqual(sentExecutions, [501, 502, 501], 'Must route ONLY to dedicated worker tabs 501/502, never user tabs 10/20');
    assert.strictEqual(personalClaudeTab.url, 'https://claude.ai/chat/my-personal-work', 'User personal Claude tab URL must remain untouched');
    assert.strictEqual(personalGeminiTab.url, 'https://gemini.google.com/app/my-personal-chat', 'User personal Gemini tab URL must remain untouched');
  });

  await t.test('pollProviderLane yields without claiming when user is actively chatting in a personal tab', async () => {
    const bgCode = fs.readFileSync(path.resolve('extension/background.js'), 'utf8');
    let claimed = false;
    const badgeTexts = [];

    const chromeMock = {
      action: { setBadgeText({ text }) { badgeTexts.push(text); }, setBadgeBackgroundColor() {} },
      storage: {
        local: { get(_k, cb) { cb && cb({ autoEnabled: true, userModelPreference: 'auto', isolateTabs: true, pauseWhenUserActive: true }); }, set() {} },
        onChanged: { addListener() {} }
      },
      alarms: { create() {}, onAlarm: { addListener() {} } },
      runtime: { onConnect: { addListener() {} }, onStartup: { addListener() {} }, onInstalled: { addListener() {} }, onMessage: { addListener() {} }, lastError: null },
      windows: { onRemoved: { addListener() {} }, async create(opts) { return { id: 900, tabs: [{ id: 501, ...opts }] }; } },
      tabs: {
        onRemoved: { addListener() {} },
        onUpdated: { addListener() {}, removeListener() {} },
        async query() { return [{ id: 10, windowId: 1, url: 'https://claude.ai/chat/user-work', active: true }]; },
        sendMessage(tabId, msg, cb) {
          if (msg.type === 'GET_USER_ACTIVITY') {
            return cb && cb({ ok: true, isGenerating: true, lastUserInputAt: Date.now() });
          }
          cb && cb({ ok: true });
        }
      },
      scripting: { async executeScript() { return [{ result: true }]; } }
    };

    const context = vm.createContext({
      chrome: chromeMock, console: { log() {}, warn() {}, error() {} },
      fetch: async (url) => {
        if (url.includes('/api/pending')) return { ok: true, json: async () => ({ pending: true, consultation: { id: 'c_hold_1', provider: 'claude', title: 'Hold', question: 'Q' } }) };
        if (url.endsWith('/api/claim')) { claimed = true; return { ok: true, json: async () => ({ success: true }) }; }
        return { ok: true, json: async () => ({ success: true }) };
      },
      WebSocket: class FakeWS { constructor() { this.readyState = 3; } close() {} },
      setInterval: () => 1, clearInterval: () => {}, setTimeout, clearTimeout, Map, Set, JSON, Date, Promise
    });

    vm.runInContext(bgCode, context);
    await context.pollProviderLane('claude');
    assert.strictEqual(claimed, false, 'Must NOT claim consultation while user personal Claude tab is generating');
    assert.ok(badgeTexts.includes('USER'), 'Should indicate USER yield state on extension badge');
  });

  await t.test('browser_send_failed resets broken worker tab and ACTIVATE_WORKER_TAB only activates owned worker tabs', async () => {
    const bgCode = fs.readFileSync(path.resolve('extension/background.js'), 'utf8');
    let nextTabId = 601;
    const removedTabs = [];
    const updatedTabs = [];
    const winUpdates = [];
    const cdpCommands = [];
    const scriptInjections = [];
    let onMessageHandler = null;
    const updatedListeners = [];
    let gemAttempt = 0;

    const chromeMock = {
      action: { setBadgeText() {}, setBadgeBackgroundColor() {} },
      storage: {
        local: { get(_k, cb) { cb && cb({ autoEnabled: true, userModelPreference: 'auto', isolateTabs: true, pauseWhenUserActive: true }); }, set() {} },
        onChanged: { addListener() {} }
      },
      alarms: { create() {}, onAlarm: { addListener() {} } },
      runtime: {
        onConnect: { addListener() {} },
        onStartup: { addListener() {} },
        onInstalled: { addListener() {} },
        onMessage: { addListener(fn) { onMessageHandler = fn; } },
        lastError: null
      },
      windows: {
        onRemoved: { addListener() {} },
        async get(id) { return { id, state: 'minimized' }; },
        async update(id, props) { winUpdates.push({ id, props }); return { id, ...props }; },
        async create(opts) {
          const tab = { id: nextTabId++, windowId: 910, url: opts.url, discarded: false };
          setTimeout(() => updatedListeners.forEach((fn) => fn(tab.id, { status: 'complete' })), 5);
          return { id: 910, tabs: [tab] };
        }
      },
      tabs: {
        onRemoved: { addListener() {} },
        onUpdated: {
          addListener(fn) { updatedListeners.push(fn); },
          removeListener(fn) { const i = updatedListeners.indexOf(fn); if (i >= 0) updatedListeners.splice(i, 1); }
        },
        async get(id) { return { id, windowId: 910, url: 'https://gemini.google.com/app', discarded: false }; },
        async query() { return []; },
        async create(opts) {
          const tab = { id: nextTabId++, windowId: opts.windowId || 910, url: opts.url, discarded: false };
          setTimeout(() => updatedListeners.forEach((fn) => fn(tab.id, { status: 'complete' })), 5);
          return tab;
        },
        async update(id, props) { updatedTabs.push({ id, props }); return { id, ...props }; },
        async remove(id) { removedTabs.push(id); },
        async reload() {},
        sendMessage(tabId, msg, cb) {
          if (msg.type === 'PING') return cb && cb({ alive: true });
          if (msg.type === 'EXECUTE_CONSULTATION') {
            gemAttempt++;
            if (gemAttempt === 1) {
              return cb && cb({ error: 'browser_send_failed: Gemini prompt remained in editor' });
            }
            return cb && cb({ success: true, responseText: 'PONG' });
          }
          cb && cb({ ok: true });
        }
      },
      scripting: {
        async executeScript(injection) {
          scriptInjections.push(injection);
          return [{ result: { ok: true } }];
        }
      },
      debugger: {
        async attach() {},
        async detach() {},
        async sendCommand(_target, method, params) {
          cdpCommands.push({ method, params });
          return {};
        }
      }
    };

    const context = vm.createContext({
      chrome: chromeMock, console: { log() {}, warn() {}, error() {} },
      fetch: async () => ({ ok: true, json: async () => ({ success: true }) }),
      WebSocket: class FakeWS { constructor() { this.readyState = 3; } close() {} },
      setInterval: () => 1, clearInterval: () => {}, setTimeout, clearTimeout, Map, Set, JSON, Date, Promise
    });

    vm.runInContext(bgCode, context);

    // 1. First consultation fails with browser_send_failed -> should clear workerTabIds.gemini and remove tab 601
    await context.handleConsultation({ id: 'c_gem_bad', provider: 'gemini', title: 'Bad', question: 'Q1' });
    assert.strictEqual(context.workerTabIds.gemini, null, 'Failed browser_send_failed must clear stale workerTabIds.gemini');
    assert.ok(removedTabs.includes(601), 'Must close broken Gemini worker tab 601 inside workerWindowId');

    // 2. Second consultation should allocate fresh tab 602
    await context.handleConsultation({ id: 'c_gem_good', provider: 'gemini', title: 'Good', question: 'Q2' });
    assert.strictEqual(context.workerTabIds.gemini, 602, 'Retry consultation must open a clean replacement worker tab');

    // 3. ACTIVATE_WORKER_TAB only activates owned worker tab 602, ignoring non-worker tab 999
    assert.strictEqual(typeof onMessageHandler, 'function');
    const nonWorkerResp = await new Promise((resolve) => {
      onMessageHandler({ type: 'ACTIVATE_WORKER_TAB' }, { tab: { id: 999, windowId: 1 } }, resolve);
    });
    assert.strictEqual(nonWorkerResp.ok, false, 'Must refuse activating non-worker tabs');
    assert.strictEqual(updatedTabs.some((u) => u.id === 999), false);

    const nonWinResp = await new Promise((resolve) => {
      onMessageHandler({ type: 'ACTIVATE_WORKER_TAB' }, { tab: { id: 602, windowId: 1 } }, resolve);
    });
    assert.strictEqual(nonWinResp.ok, false, 'Must refuse switching tabs outside dedicated workerWindowId');

    winUpdates.length = 0;
    const workerResp = await new Promise((resolve) => {
      onMessageHandler({ type: 'ACTIVATE_WORKER_TAB' }, { tab: { id: 602, windowId: 910 } }, resolve);
    });
    assert.strictEqual(workerResp.ok, true, 'Must switch active tab inside dedicated worker window 910');
    assert.strictEqual(workerResp.winFocused, false, 'ACTIVATE_WORKER_TAB must never focus OS window');
    assert.strictEqual(workerResp.backgroundOnly, true);
    assert.strictEqual(winUpdates.length, 0, 'ACTIVATE_WORKER_TAB must never call chrome.windows.update');
    assert.ok(updatedTabs.some((u) => u.id === 602 && u.props.active === true));

    // Verify CDP trusted click runs with focus emulation in background WITHOUT Page.bringToFront
    const cdpRes = await context.sendTrustedInputViaDebugger(602, { x: 100, y: 200, clickOnly: true });
    assert.strictEqual(cdpRes.ok, true);
    assert.ok(cdpCommands.some(c => c.method === 'Emulation.setFocusEmulationEnabled' && c.params.enabled === true));
    assert.strictEqual(cdpCommands.some(c => c.method === 'Page.bringToFront'), false, 'CDP fallback must NEVER call Page.bringToFront');

    // 4. Verify EXECUTE_MAIN_WORLD_ATTACH click_send filters hidden buttons & scrolls into view
    onMessageHandler({ type: 'EXECUTE_MAIN_WORLD_ATTACH', mode: 'click_send' }, { tab: { id: 602 } }, () => {});
    await new Promise((r) => setTimeout(r, 20));
    const clickSendInj = scriptInjections.find((i) => Array.isArray(i.args) && i.args[2] === 'click_send');
    assert.ok(clickSendInj && typeof clickSendInj.func === 'function', 'Should schedule click_send script injection');

    let scrolled = false;
    let clickedHidden = false;
    let clickedVisible = 0;
    const hiddenBtn = {
      disabled: false,
      getAttribute: (k) => (k === 'aria-hidden' ? 'true' : null),
      getBoundingClientRect: () => ({ left: 0, top: 0, width: 0, height: 0 }),
      scrollIntoView() {},
      focus() {},
      click() { clickedHidden = true; },
      contains: () => false
    };
    const visibleBtn = {
      disabled: false,
      getAttribute: () => null,
      getBoundingClientRect: () => ({ left: 100, top: 200, width: 40, height: 40 }),
      scrollIntoView() { scrolled = true; },
      focus() {},
      click() { clickedVisible++; },
      contains: (el) => el === iconChild
    };
    const iconChild = {
      dispatchEvent() {}
    };
    try {
      context.DataTransfer = class {};
      context.window = { getComputedStyle: () => ({ display: 'inline-flex', visibility: 'visible', opacity: '1' }) };
      context.PointerEvent = class { constructor(t, o) { this.type = t; Object.assign(this, o); } };
      context.MouseEvent = class { constructor(t, o) { this.type = t; Object.assign(this, o); } };
      context.document = {
        querySelectorAll: () => [hiddenBtn, visibleBtn],
        querySelector: () => hiddenBtn,
        elementFromPoint: () => iconChild
      };
      const clickRes = clickSendInj.func('', '', 'click_send');
      assert.strictEqual(clickRes.ok, true, `click_send failed: ${JSON.stringify(clickRes)}`);
      assert.strictEqual(clickedHidden, false, 'Must NOT click hidden first button');
      assert.strictEqual(scrolled, true, 'Must scroll visible Send button into view before clicking');
      assert.strictEqual(clickedVisible, 1, 'Must click visible Send button once');
    } finally {
      delete context.document;
      delete context.window;
      delete context.PointerEvent;
      delete context.MouseEvent;
      delete context.DataTransfer;
    }
  });

  await t.test('Claude ephemeral consultations route directly to /new?incognito=true and persistent consultations exit incognito cleanly', async () => {
    const bgCode = fs.readFileSync(path.resolve('extension/background.js'), 'utf8');
    const createdUrls = [];
    const updatedUrls = [];
    const sentMessages = [];
    let currentClaudeUrl = 'https://claude.ai/new';

    const chromeMock = {
      action: { setBadgeText() {}, setBadgeBackgroundColor() {} },
      storage: {
        local: { get(_k, cb) { cb && cb({ autoEnabled: true, userModelPreference: 'auto', isolateTabs: false }); }, set() {} },
        onChanged: { addListener() {} }
      },
      alarms: { create() {}, onAlarm: { addListener() {} } },
      runtime: { onConnect: { addListener() {} }, onStartup: { addListener() {} }, onInstalled: { addListener() {} }, onMessage: { addListener() {} }, lastError: null },
      tabs: {
        onUpdated: { addListener(fn) { setTimeout(() => fn(501, { status: 'complete' }), 5); }, removeListener() {} },
        async query(q) {
          if (q.url && q.url.includes('claude.ai')) return [{ id: 501, url: currentClaudeUrl, discarded: false }];
          return [];
        },
        async update(id, props) {
          if (props.url) {
            currentClaudeUrl = props.url;
            updatedUrls.push(props.url);
          }
          return { id, url: currentClaudeUrl };
        },
        async create(props) { createdUrls.push(props.url); return { id: 502, ...props }; },
        async reload() {},
        sendMessage(tabId, msg, cb) {
          sentMessages.push({ tabId, msg });
          if (msg.type === 'PING') return cb ? cb({ alive: true }) : Promise.resolve({ alive: true });
          if (msg.type === 'EXECUTE_CONSULTATION') {
            const res = { success: true, responseText: 'OK', chatUrl: currentClaudeUrl };
            return cb ? cb(res) : Promise.resolve(res);
          }
          if (msg.type === 'CLEANUP_EPHEMERAL') {
            const res = { ok: true, deleted: true };
            return cb ? cb(res) : Promise.resolve(res);
          }
          return cb ? cb({}) : Promise.resolve({});
        }
      },
      scripting: { async executeScript() { return [{ result: true }]; } }
    };

    const context = vm.createContext({
      chrome: chromeMock,
      console: { log() {}, warn() {}, error() {} },
      fetch: async () => ({ ok: true, json: async () => ({ success: true }) }),
      WebSocket: class FakeWS { constructor() { this.readyState = 3; } close() {} },
      setInterval: () => 1,
      clearInterval: () => {},
      setTimeout,
      clearTimeout,
      Map,
      Set,
      JSON,
      Date,
      Promise
    });

    vm.runInContext(bgCode, context);

    // Ephemeral one-off -> opens /new?incognito=true directly
    await context.handleConsultation({
      id: 'c_claude_ephem',
      provider: 'claude',
      title: 'One-off',
      question: 'Check quick fact',
      ephemeral: true,
      forceNewChat: true
    });
    assert.ok(
      updatedUrls.includes('https://claude.ai/new?incognito=true') || createdUrls.includes('https://claude.ai/new?incognito=true'),
      `Expected navigation to https://claude.ai/new?incognito=true, saw updates=${JSON.stringify(updatedUrls)} creates=${JSON.stringify(createdUrls)}`
    );

    // Subsequent persistent chat -> leaves ?incognito=true back to https://claude.ai/new
    updatedUrls.length = 0;
    currentClaudeUrl = 'https://claude.ai/new?incognito=true';
    await context.handleConsultation({
      id: 'c_claude_persist',
      provider: 'claude',
      title: 'Repo Work',
      question: 'Inspect src/core',
      ephemeral: false,
      forceNewChat: true
    });
    assert.ok(
      updatedUrls.includes('https://claude.ai/new'),
      `Expected leaving incognito back to https://claude.ai/new, saw updates=${JSON.stringify(updatedUrls)}`
    );

    // Discarded worker tab on old /chat/ must reload AND transition to /new?incognito=true for ephemeral prompt
    updatedUrls.length = 0;
    let reloaded = false;
    chromeMock.tabs.query = async (q) => (q.url && q.url.includes('claude.ai'))
      ? [{ id: 501, url: 'https://claude.ai/chat/stale-discarded', discarded: true }]
      : [];
    chromeMock.tabs.reload = async () => { reloaded = true; };
    chromeMock.tabs.get = async (id) => ({ id, url: updatedUrls.at(-1) || 'https://claude.ai/chat/stale-discarded', discarded: false, status: 'complete' });
    await context.handleConsultation({
      id: 'c_claude_discarded_ephem',
      provider: 'claude',
      title: 'Discarded Ephemeral',
      question: 'Quick question',
      ephemeral: true,
      forceNewChat: true
    });
    assert.strictEqual(reloaded, true, 'Discarded worker tab must reload');
    assert.ok(updatedUrls.includes('https://claude.ai/new?incognito=true'), 'Discarded worker tab must still route to /new?incognito=true');
  });
});
