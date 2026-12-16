import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import path from 'node:path';
import { RemoteMCPServer } from '../src/mcp/remote-server.js';
import { initDatabase, closeDatabase } from '../src/storage/db.js';

test('Draft-Only Gemini Prompt Injection (No New Chat, No Submit)', async (t) => {
  await t.test('1. background.js targets personal open Gemini tab without opening, navigating, or focusing', async () => {
    const bgCode = fs.readFileSync(path.resolve('extension/background.js'), 'utf8');
    const createdTabs = [];
    const updatedTabs = [];
    const windowUpdates = [];
    const sentMessages = [];

    const tabsList = [
      { id: 901, windowId: 800, url: 'https://gemini.google.com/app', active: false, discarded: false }, // worker tab
      { id: 101, windowId: 10, url: 'https://gemini.google.com/app/abc123', active: true, discarded: false, title: 'My Open Chat' },
      { id: 102, windowId: 20, url: 'https://gemini.google.com/app', active: false, discarded: false, title: 'Blank Personal' }
    ];

    const chromeMock = {
      action: { setBadgeText() {}, setBadgeBackgroundColor() {} },
      storage: {
        local: {
          get(_k, cb) {
            cb && cb({ autoEnabled: true, workerWindowId: 800, workerTabIds: { claude: null, gemini: 901 } });
          },
          set() {}
        },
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
      windows: {
        onRemoved: { addListener() {} },
        async getLastFocused() { return { id: 10 }; },
        async update(id, props) { windowUpdates.push({ id, props }); return { id, ...props }; }
      },
      tabs: {
        onRemoved: { addListener() {} },
        onUpdated: { addListener() {}, removeListener() {} },
        async query() { return tabsList; },
        async create(opts) { createdTabs.push(opts); return { id: 999, ...opts }; },
        async update(id, props) { updatedTabs.push({ id, props }); return { id, ...props }; },
        sendMessage(tabId, msg, cb) {
          sentMessages.push({ tabId, msg });
          if (msg.type === 'PING') return cb && cb({ alive: true });
          if (msg.type === 'INJECT_DRAFT') {
            return cb && cb({ ok: true, injectedChars: msg.text.length, url: 'https://gemini.google.com/app/abc123', sent: false });
          }
          cb && cb({ ok: true });
        }
      },
      scripting: { async executeScript() { return [{ result: true }]; } }
    };

    const ctx = vm.createContext({
      chrome: chromeMock,
      console: { log() {}, warn() {}, error() {} },
      fetch: async () => ({ ok: true, json: async () => ({ success: true }) }),
      WebSocket: class FakeWS { constructor() { this.readyState = 3; } close() {} },
      setInterval: () => 1, clearInterval: () => {}, setTimeout, clearTimeout,
      Map, Set, JSON, Date, Promise
    });
    vm.runInContext(bgCode, ctx);
    await new Promise(r => setTimeout(r, 20));

    const res = await ctx.injectDraftIntoPersonalTab({ provider: 'gemini', text: 'Design rules\nLine 2' });
    assert.strictEqual(res.ok, true);
    assert.strictEqual(res.sent, false);
    assert.strictEqual(res.tabId, 101, 'Must prefer user active personal conversation tab over worker tab 901');
    assert.strictEqual(createdTabs.length, 0, 'Must NEVER create a new tab');
    assert.strictEqual(updatedTabs.length, 0, 'Must NEVER navigate or switch tabs');
    assert.strictEqual(windowUpdates.length, 0, 'Must NEVER focus windows');
    assert.strictEqual(sentMessages.some(m => m.msg.type === 'EXECUTE_CONSULTATION'), false);
  });

  await t.test('2. background.js refuses cleanly with no_personal_open_tab when only worker tab exists', async () => {
    const bgCode = fs.readFileSync(path.resolve('extension/background.js'), 'utf8');
    const createdTabs = [];
    const chromeMock = {
      action: { setBadgeText() {}, setBadgeBackgroundColor() {} },
      storage: {
        local: {
          get(_k, cb) { cb && cb({ autoEnabled: true, workerWindowId: 800, workerTabIds: { gemini: 901 } }); },
          set() {}
        },
        onChanged: { addListener() {} }
      },
      alarms: { create() {}, onAlarm: { addListener() {} } },
      runtime: { onConnect: { addListener() {} }, onStartup: { addListener() {} }, onInstalled: { addListener() {} }, onMessage: { addListener() {} }, lastError: null },
      windows: { onRemoved: { addListener() {} }, async getLastFocused() { return { id: 800 }; } },
      tabs: {
        onRemoved: { addListener() {} },
        onUpdated: { addListener() {}, removeListener() {} },
        async query() { return [{ id: 901, windowId: 800, url: 'https://gemini.google.com/app', active: true, discarded: false }]; },
        async create(opts) { createdTabs.push(opts); return { id: 999, ...opts }; }
      }
    };
    const ctx = vm.createContext({
      chrome: chromeMock, console: { log() {}, warn() {}, error() {} },
      fetch: async () => ({ ok: true, json: async () => ({}) }),
      WebSocket: class { constructor() { this.readyState = 3; } close() {} },
      setInterval: () => 1, clearInterval: () => {}, setTimeout, clearTimeout, Map, Set, JSON, Date, Promise
    });
    vm.runInContext(bgCode, ctx);
    await new Promise(r => setTimeout(r, 20));

    const res = await ctx.injectDraftIntoPersonalTab({ provider: 'gemini', text: 'Hello' });
    assert.strictEqual(res.ok, false);
    assert.strictEqual(res.error, 'no_personal_open_tab');
    assert.strictEqual(res.sent, false);
    assert.strictEqual(createdTabs.length, 0);
  });

  await t.test('3. gemini-content.js INJECT_DRAFT populates .ql-editor without Enter or Send click', async () => {
    const code = fs.readFileSync(path.resolve('extension/gemini-content.js'), 'utf8');
    let listener = null;
    const dispatchedKeyboards = [];
    let sendClicked = false;

    const children = [];
    const editor = {
      tagName: 'DIV',
      classList: { remove() {}, contains: () => false },
      firstChild: null,
      children,
      appendChild(el) {
        children.push(el);
        this.firstChild = children[0] || null;
        this.innerText = children.map(p => (p._parts || []).map(c => c._text || '').join('')).join('\n');
      },
      removeChild(el) {
        const i = children.indexOf(el);
        if (i >= 0) children.splice(i, 1);
        this.firstChild = children[0] || null;
      },
      focus() {},
      dispatchEvent(ev) {
        if (ev?.key) dispatchedKeyboards.push(ev.key);
      },
      innerText: '',
      getBoundingClientRect: () => ({ left: 10, top: 10, width: 400, height: 80 })
    };

    const makeEl = (tag) => ({
      tagName: tag.toUpperCase(),
      _parts: [],
      style: {},
      appendChild(c) { this._parts.push(c); return c; }
    });

    const ctx = vm.createContext({
      window: {
        location: { href: 'https://gemini.google.com/app/testchat', pathname: '/app/testchat' },
        addEventListener() {},
        getComputedStyle: () => ({ display: 'block', visibility: 'visible', opacity: '1' }),
        getSelection: () => ({ removeAllRanges() {}, addRange() {} })
      },
      document: {
        body: {},
        head: { appendChild() {} },
        querySelector: (s) => (s.includes('editor') || s.includes('ql-editor') ? editor : null),
        querySelectorAll: (s) => {
          if (s.includes('ql-editor')) return [editor];
          if (s.includes('Send')) return [{ click() { sendClicked = true; } }];
          return [];
        },
        createElement: (t) => makeEl(t),
        createTextNode: (txt) => ({ _text: txt }),
        createDocumentFragment: () => {
          const frag = { _parts: [], appendChild(c) { frag._parts.push(c); } };
          return {
            _parts: frag._parts,
            appendChild: frag.appendChild
          };
        },
        createRange: () => ({ selectNodeContents() {}, collapse() {} }),
        execCommand: () => false,
        addEventListener() {}
      },
      chrome: {
        runtime: {
          connect: () => ({ onDisconnect: { addListener() {} } }),
          onMessage: { addListener(fn) { listener = fn; } },
          sendMessage(_m, cb) { cb && cb({ ok: true }); }
        },
        storage: { local: { get(_k, cb) { cb && cb({}); }, set() {} } }
      },
      MutationObserver: class { observe() {} disconnect() {} },
      InputEvent: class { constructor(t, o) { this.type = t; Object.assign(this, o); } },
      Event: class { constructor(t, o) { this.type = t; Object.assign(this, o); } },
      console: { log() {}, warn() {}, error() {} },
      setTimeout, clearTimeout, setInterval: () => 1, clearInterval: () => {},
      Blob, TextEncoder, Buffer, Promise
    });

    // Ensure appendChild accepts frag seamlessly
    const origAppend = editor.appendChild.bind(editor);
    editor.appendChild = (node) => {
      if (node && Array.isArray(node._parts)) {
        for (const p of node._parts) origAppend(p);
      } else {
        origAppend(node);
      }
    };

    vm.runInContext(code, ctx);
    assert.strictEqual(typeof listener, 'function');

    const promptText = 'First line\n\nSecond line CTA';
    const res = await new Promise((resolve) => {
      listener({ type: 'INJECT_DRAFT', text: promptText }, {}, resolve);
    });

    assert.strictEqual(res.ok, true);
    assert.strictEqual(res.sent, false);
    assert.ok(editor.innerText.includes('First line') && editor.innerText.includes('Second line CTA'));
    assert.strictEqual(sendClicked, false, 'Must NEVER click Send');
    assert.strictEqual(dispatchedKeyboards.includes('Enter'), false, 'Must NEVER dispatch Enter');
  });

  await t.test('4. remote-server.js POST /api/inject-draft returns 503 offline and 200 when draft-result resolves', async () => {
    const dbPath = 'test_draft_inject.db';
    for (const f of [dbPath, `${dbPath}-shm`, `${dbPath}-wal`]) {
      if (fs.existsSync(f)) try { fs.unlinkSync(f); } catch {}
    }
    initDatabase(dbPath);
    const server = new RemoteMCPServer({ port: 4149 });
    try {
      await server.start();

      // 503 when no WS client connected
      const offRes = await fetch('http://127.0.0.1:4149/api/inject-draft', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ provider: 'gemini', text: 'Draft prompt' })
      });
      assert.strictEqual(offRes.status, 503);

      // Fake connected WS client capturing broadcast requestId
      const broadcasts = [];
      server.wsHub.clients.add({ id: 'mock-1', socket: { destroyed: false } });
      const origBroadcast = server.wsHub.broadcast.bind(server.wsHub);
      server.wsHub.broadcast = (msg) => {
        broadcasts.push(msg);
        if (msg && msg.type === 'inject_draft') {
          setTimeout(() => {
            void fetch('http://127.0.0.1:4149/api/draft-result', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                requestId: msg.requestId,
                ok: true,
                sent: false,
                tabId: 101,
                url: 'https://gemini.google.com/app/abc123',
                injectedChars: msg.text.length
              })
            });
          }, 25);
        } else {
          origBroadcast(msg);
        }
      };

      const okRes = await fetch('http://127.0.0.1:4149/api/inject-draft', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ provider: 'gemini', text: 'Design system rulebook', timeoutMs: 2000 })
      });
      assert.strictEqual(okRes.status, 200);
      const data = await okRes.json();
      assert.strictEqual(data.ok, true);
      assert.strictEqual(data.sent, false);
      assert.strictEqual(data.tabId, 101);
      assert.strictEqual(broadcasts[0].type, 'inject_draft');
    } finally {
      server.wsHub.clients.clear();
      await server.stop();
      closeDatabase();
      for (const f of [dbPath, `${dbPath}-shm`, `${dbPath}-wal`]) {
        if (fs.existsSync(f)) try { fs.unlinkSync(f); } catch {}
      }
    }
  });
});
