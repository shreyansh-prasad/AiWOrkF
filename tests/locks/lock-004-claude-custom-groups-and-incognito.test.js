import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import path from 'node:path';

test('LOCK-004: Claude uses native user_settings (ccd/dframe-store) for missing Antigravity groups and verified [data-incognito] SPA/URL transitions', async () => {
  const code = fs.readFileSync(path.resolve('extension/content.js'), 'utf8');
  const bgCode = fs.readFileSync(path.resolve('extension/background.js'), 'utf8');

  assert.ok(code.includes('syncClaudeCustomGroupsViaUserSettings'), 'LOCK-004: Must include native user_settings custom group sync');
  assert.ok(code.includes('/api/claude_code/organizations/'), 'LOCK-004: Must persist groups via user_settings endpoint');
  assert.ok(code.includes('[data-incognito]'), 'LOCK-004: Must strictly verify [data-incognito] rather than returning true blindly');
  assert.ok(bgCode.includes('https://claude.ai/new?incognito=true'), 'LOCK-004: Background must use /new?incognito=true (not /incognito 404)');
  assert.strictEqual(code.includes('assignClaudeProjectViaApi'), false, 'LOCK-004: Must never reintroduce Claude Projects API');
  assert.strictEqual(code.includes('renderClaudeAntigravityDrawer'), false, 'LOCK-004: Must never reintroduce fake drawer');

  let savedStore = null;
  let putIfMatch = null;
  const chatId = 'deadbeef-1111-2222-3333-444455556666';
  const emptyDoc = {
    cookie: 'lastActiveOrg=org-lock-4',
    body: { querySelector: () => null, querySelectorAll: () => [] },
    head: { querySelectorAll: () => [] },
    getElementById: () => null,
    querySelector: () => null,
    querySelectorAll: () => [],
    createElement: () => ({ style: {} }),
    dispatchEvent() {},
    addEventListener() {}
  };

  const ctx = vm.createContext({
    window: {
      location: { href: `https://claude.ai/chat/${chatId}`, pathname: `/chat/${chatId}`, origin: 'https://claude.ai', search: '' },
      addEventListener() {}, removeEventListener() {}, postMessage() {}, dispatchEvent() {}
    },
    document: emptyDoc,
    fetch: async (url, init = {}) => {
      const u = String(url);
      if (u.endsWith('/api/organizations')) return { ok: true, json: async () => ([{ uuid: 'org-lock-4', capabilities: ['chat'] }]) };
      if (u.includes('/chat_conversations_v2')) return { ok: true, json: async () => ([{ uuid: chatId }]) };
      if (u.includes('/user_settings')) {
        if ((init.method || 'GET').toUpperCase() === 'PUT') {
          putIfMatch = init.headers?.['if-match'] || null;
          savedStore = JSON.parse(JSON.parse(init.body).entries['ccd/dframe-store']);
          return { ok: true, json: async () => ({ checksum: 'sha256:new' }) };
        }
        return {
          ok: true,
          json: async () => ({
            checksum: 'sha256:initial',
            content: { entries: { 'ccd/dframe-store': JSON.stringify({ state: { groupByByMode: { cowork: 'none' }, customGroups: [], customGroupAssignments: {}, customGroupOrder: {} }, version: 1, updatedAt: 1 }) } }
          })
        };
      }
      return { ok: false, json: async () => ({}) };
    },
    chrome: {
      runtime: { connect: () => ({ onDisconnect: { addListener() {} } }), onMessage: { addListener() {} }, sendMessage(_m, cb) { cb && cb({ ok: true }); } },
      storage: { local: { get(_k, cb) { cb && cb({}); }, set(_v, cb) { cb && cb(); }, remove(_k, cb) { cb && cb(); } } }
    },
    MutationObserver: class { observe() {} disconnect() {} },
    MouseEvent: class {}, PointerEvent: class {}, KeyboardEvent: class {}, InputEvent: class {}, FocusEvent: class {},
    console: { log() {}, warn() {}, error() {} },
    setTimeout, clearTimeout, setInterval: () => 1, clearInterval: () => {},
    crypto: globalThis.crypto,
    Map, Set, JSON, Date, Promise, RegExp, Object, Array, globalThis: {}
  });
  ctx.globalThis = ctx;
  vm.runInContext(code, ctx);

  const res = await ctx.ensureChatInAntigravityGroup('Antigravity');
  assert.strictEqual(res.success, true);
  assert.strictEqual(putIfMatch, 'sha256:initial');
  assert.strictEqual(savedStore.state.groupByByMode.cowork, 'custom');
  const ag = savedStore.state.customGroups.find(g => g.name === 'Antigravity');
  assert.ok(ag && ag.id.startsWith('cg-'));
  assert.strictEqual(savedStore.state.customGroupAssignments[`chat:${chatId}`], ag.id);
});
