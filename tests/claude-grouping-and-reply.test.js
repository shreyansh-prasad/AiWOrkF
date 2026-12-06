import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import path from 'node:path';

function makeDomNode({
  tagName = 'DIV',
  id = '',
  className = '',
  attrs = {},
  innerText = '',
  textContent = '',
  href = '',
  visible = true,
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
        if (matchesSimpleSelector(cur, sel)) return cur;
        cur = cur.parentElement;
      }
      return null;
    },
    querySelector: (sel) => node.querySelectorAll(sel)[0] || null,
    querySelectorAll: (sel) => {
      const out = [];
      const visit = (cur) => {
        for (const ch of cur.children || []) {
          if (matchesSimpleSelector(ch, sel)) out.push(ch);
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

function matchesSimpleSelector(el, selectorList) {
  if (!el || !selectorList) return false;
  for (const raw of String(selectorList).split(',')) {
    const sel = raw.trim();
    if (!sel) continue;
    if (sel.startsWith('#') && el.id === sel.slice(1)) return true;
    if (sel.startsWith('.') && el.classList?.contains(sel.slice(1).split('[')[0])) return true;
    if (sel === '[data-is-streaming]' && el.hasAttribute('data-is-streaming')) return true;
    if (sel === '[data-testid="user-message"]' && el.getAttribute('data-testid') === 'user-message') return true;
    if (sel === '[data-testid="chat-column"]' && el.getAttribute('data-testid') === 'chat-column') return true;
    if (sel === '[data-testid="primary-pane"]' && el.getAttribute('data-testid') === 'primary-pane') return true;
    if (sel === '[role="menu"]' && el.getAttribute('role') === 'menu') return true;
    if (sel === '[role="menuitem"]' && el.getAttribute('role') === 'menuitem') return true;
    if (sel.includes('aria-label^="More options"') && (el.getAttribute('aria-label') || '').toLowerCase().startsWith('more options')) return true;
    if (sel.includes('aria-label*="More options"') && (el.getAttribute('aria-label') || '').toLowerCase().includes('more options')) return true;
    if (sel.includes('font-claude-response') && String(el.className).includes('font-claude-response')) return true;
    if (sel.includes('data-testid="assistant-message"') && el.getAttribute('data-testid') === 'assistant-message') return true;
    if (sel.includes('data-test-render-count') && el.hasAttribute('data-test-render-count')) return true;
    if (sel.includes('button[aria-label*="Copy"') && el.tagName === 'BUTTON' && /copy/i.test(el.getAttribute('aria-label') || '')) return true;
    if (sel.includes('a[href*="/chat/') && el.tagName === 'A' && String(el.href).includes('/chat/')) return true;
    if (sel === 'main#chat-column' && el.tagName === 'MAIN' && el.id === 'chat-column') return true;
    if (sel === 'main' && el.tagName === 'MAIN') return true;
    if (sel === '[role="main"]' && el.getAttribute('role') === 'main') return true;
    if (sel === 'button' && el.tagName === 'BUTTON') return true;
    if (sel === 'nav' && el.tagName === 'NAV') return true;
    if (sel === 'span' && el.tagName === 'SPAN') return true;
    if (sel === 'div' && el.tagName === 'DIV') return true;
    if (sel === 'ul' && el.tagName === 'UL') return true;
    if (sel === 'a' && el.tagName === 'A') return true;
    if (sel === 'li' && el.tagName === 'LI') return true;
  }
  return false;
}

function loadContentVm(rootDoc) {
  const code = fs.readFileSync(path.resolve('extension/content.js'), 'utf-8');
  const storageData = {};
  const ctx = vm.createContext({
    window: {
      location: { href: 'https://claude.ai/chat/abcd-1234', pathname: '/chat/abcd-1234', origin: 'https://claude.ai', search: '' },
      addEventListener() {},
      removeEventListener() {},
      postMessage() {}
    },
    document: rootDoc,
    chrome: {
      runtime: {
        connect: () => ({ onDisconnect: { addListener() {} } }),
        onMessage: { addListener() {} },
        sendMessage(_msg, cb) { cb && cb({ ok: true }); }
      },
      storage: {
        local: {
          get(keys, cb) {
            const out = {};
            for (const k of (Array.isArray(keys) ? keys : [keys])) {
              if (k in storageData) out[k] = storageData[k];
            }
            cb && cb(out);
          },
          set(obj, cb) {
            Object.assign(storageData, obj);
            cb && cb();
          }
        }
      }
    },
    MutationObserver: class { observe() {} disconnect() {} },
    MouseEvent: class { constructor(type, opts = {}) { this.type = type; Object.assign(this, opts); } },
    PointerEvent: class { constructor(type, opts = {}) { this.type = type; Object.assign(this, opts); } },
    KeyboardEvent: class { constructor(type, opts = {}) { this.type = type; Object.assign(this, opts); } },
    InputEvent: class { constructor(type, opts = {}) { this.type = type; Object.assign(this, opts); } },
    FocusEvent: class { constructor(type, opts = {}) { this.type = type; Object.assign(this, opts); } },
    console: { log() {}, warn() {}, error() {} },
    setTimeout,
    clearTimeout,
    setInterval: () => 1,
    clearInterval: () => {},
    Map, Set, JSON, Date, Promise, RegExp, globalThis: {}
  });
  ctx.globalThis = ctx;
  vm.runInContext(code, ctx);
  return { ctx, storageData, code };
}

test('Slice B: Claude Reply Selectors, Header Options, Smoke Cleanup & Antigravity Grouping', async (t) => {
  await t.test('1. getAssistantMessages detects modern Claude reply containers when legacy classes are absent', () => {
    const userMsg = makeDomNode({ tagName: 'DIV', attrs: { 'data-testid': 'user-message' }, innerText: 'Reply with CLAUDE_OK and nothing else.' });
    const copyBtn = makeDomNode({ tagName: 'BUTTON', attrs: { 'aria-label': 'Copy response' }, innerText: '' });
    const replyBody = makeDomNode({
      tagName: 'DIV',
      className: 'font-claude-response',
      innerText: 'CLAUDE_OK'
    });
    const assistantTurn = makeDomNode({
      tagName: 'DIV',
      attrs: { 'data-test-render-count': '2' },
      children: [replyBody, copyBtn],
      innerText: 'CLAUDE_OK'
    });
    const chatCol = makeDomNode({
      tagName: 'MAIN',
      id: 'chat-column',
      children: [userMsg, assistantTurn]
    });
    const body = makeDomNode({ tagName: 'BODY', children: [chatCol] });
    const doc = {
      body,
      head: makeDomNode({ tagName: 'HEAD' }),
      getElementById: (id) => body.querySelector(`#${id}`),
      querySelector: (s) => body.querySelector(s),
      querySelectorAll: (s) => body.querySelectorAll(s),
      createElement: (tag) => makeDomNode({ tagName: tag.toUpperCase() }),
      dispatchEvent() {},
      addEventListener() {}
    };

    const { ctx } = loadContentVm(doc);
    const msgs = ctx.getAssistantMessages();
    assert.ok(msgs.length >= 1, 'Must detect modern Claude assistant response (msgs > 0 instead of 0/0 stall)');
    assert.ok(msgs[0].innerText.includes('CLAUDE_OK'));
  });

  await t.test('2. Real analysis chats are NOT skipped as ephemeral; smoke checks like CLAUDE_OK are flagged & deleted via header menu', () => {
    const contentCode = fs.readFileSync(path.resolve('extension/content.js'), 'utf-8');
    const bgCode = fs.readFileSync(path.resolve('extension/background.js'), 'utf-8');
    const doc = {
      body: makeDomNode({ tagName: 'BODY' }),
      head: makeDomNode({ tagName: 'HEAD' }),
      getElementById: () => null,
      querySelector: () => null,
      querySelectorAll: () => [],
      createElement: (tag) => makeDomNode({ tagName: tag.toUpperCase() }),
      dispatchEvent() {},
      addEventListener() {}
    };
    const { ctx } = loadContentVm(doc);

    assert.strictEqual(typeof ctx.isSmokeTestConsultation, 'function', 'Must export isSmokeTestConsultation');
    assert.strictEqual(ctx.isSmokeTestConsultation({ title: 'Reply with CLAUDE_OK and nothing else.', mode: 'analysis' }), true);
    assert.strictEqual(ctx.isSmokeTestConsultation({ title: 'Fix auth race condition', question: 'Inspect src/core/state.js', mode: 'analysis' }), false);

    // Real analysis query defaults to non-ephemeral grouping instead of skipping
    assert.strictEqual(typeof ctx.shouldGroupClaudeChat, 'function', 'Must export shouldGroupClaudeChat');
    assert.strictEqual(ctx.shouldGroupClaudeChat({ mode: 'analysis', title: 'Fix auth race' }), true);
    assert.strictEqual(ctx.shouldGroupClaudeChat({ mode: 'analysis', title: 'Reply with CLAUDE_OK', ephemeral: true }), false);

    // Ensure background cleans up failed/timed-out ephemeral smoke chats too (not only result.success!)
    assert.ok(bgCode.includes('CLEANUP_EPHEMERAL') && bgCode.includes('isSmokeTestConsultation'), 'background.js should handle smoke test cleanup');
    assert.strictEqual(contentCode.includes('renderClaudeAntigravityDrawer'), false, 'content.js must NOT inject fake #ag-antigravity-group drawer');
    assert.strictEqual(contentCode.includes('syncClaudeAntigravityHideCss'), false, 'content.js must NOT inject CSS hiding sidebar chats');
    assert.strictEqual(contentCode.includes('assignClaudeProjectViaApi'), false, 'content.js must NOT hijack chats into Claude Projects API');
  });

  await t.test('3. Claude sidebar grouping removes stale fake drawer/CSS and uses pure "Move to group" -> "Antigravity" (never "Add to project")', async () => {
    let addToProjectClicked = false;
    let moveToGroupTriggered = false;
    let movedToAntigravity = false;

    const antigravitySubItem = makeDomNode({
      tagName: 'DIV',
      attrs: { role: 'menuitem' },
      innerText: 'Antigravity',
      onClick: () => {
        movedToAntigravity = true;
        // Move row under Antigravity folder container cleanly
        groupList.appendChild(chatRow);
        submenuEl.style.display = 'none';
        mainMenuEl.style.display = 'none';
      }
    });
    const newGroupSubItem = makeDomNode({
      tagName: 'DIV',
      attrs: { role: 'menuitem' },
      innerText: 'New group…'
    });
    const submenuEl = makeDomNode({
      tagName: 'DIV',
      id: 'move-group-sub',
      attrs: { role: 'menu', 'data-state': 'open' },
      children: [newGroupSubItem, antigravitySubItem]
    });

    const addToProjectItem = makeDomNode({
      tagName: 'DIV',
      attrs: { role: 'menuitem' },
      innerText: 'Add to project',
      onClick: () => { addToProjectClicked = true; }
    });
    const moveToGroupItem = makeDomNode({
      tagName: 'DIV',
      attrs: { role: 'menuitem', 'aria-controls': 'move-group-sub' },
      innerText: 'Move to group',
      onClick: () => {
        moveToGroupTriggered = true;
        if (!submenuEl.parentElement) bodyEl.appendChild(submenuEl);
      }
    });
    // Support Radix pointermove / focus submenu trigger
    const origMoveDispatch = moveToGroupItem.dispatchEvent.bind(moveToGroupItem);
    moveToGroupItem.dispatchEvent = (ev) => {
      if (ev && (ev.type === 'pointermove' || ev.type === 'pointerenter' || ev.type === 'mouseenter' || (ev.type === 'keydown' && ev.key === 'ArrowRight'))) {
        moveToGroupTriggered = true;
        if (!submenuEl.parentElement) bodyEl.appendChild(submenuEl);
      }
      return origMoveDispatch(ev);
    };

    const mainMenuEl = makeDomNode({
      tagName: 'DIV',
      attrs: { role: 'menu', 'data-state': 'open' },
      children: [addToProjectItem, moveToGroupItem]
    });

    // Real Claude DOM puts button with data-cds-icon-only (no aria-haspopup) as sibling of nested title wrapper inside row
    const dotsBtn = makeDomNode({
      tagName: 'BUTTON',
      attrs: { type: 'button', 'data-cds': 'Button', 'data-cds-icon-only': '', 'data-cds-ghost': '' },
      onClick: () => {
        if (!mainMenuEl.parentElement) bodyEl.appendChild(mainMenuEl);
      }
    });
    const chatLink = makeDomNode({ tagName: 'A', href: '/chat/abcd-1234', innerText: 'Architecture Audit' });
    const titleWrap = makeDomNode({ tagName: 'DIV', children: [chatLink] });
    const actionsWrap = makeDomNode({ tagName: 'DIV', children: [dotsBtn] });
    const chatRow = makeDomNode({ tagName: 'LI', children: [titleWrap, actionsWrap] });

    const groupHeader = makeDomNode({ tagName: 'SPAN', className: 'min-w-0', innerText: 'Antigravity' });
    const groupList = makeDomNode({ tagName: 'UL', children: [] });
    const groupContainer = makeDomNode({ tagName: 'DIV', className: 'folder', children: [groupHeader, groupList] });
    const ungroupedSection = makeDomNode({ tagName: 'DIV', children: [chatRow] });
    const staleDrawer = makeDomNode({ tagName: 'DIV', id: 'ag-antigravity-group' });
    const staleCss = makeDomNode({ tagName: 'STYLE', id: 'ag-claude-hide-grouped-css' });

    const navEl = makeDomNode({ tagName: 'NAV', children: [staleDrawer, groupContainer, ungroupedSection] });
    const headEl = makeDomNode({ tagName: 'HEAD', children: [staleCss] });
    const bodyEl = makeDomNode({ tagName: 'BODY', children: [navEl] });
    const doc = {
      body: bodyEl,
      head: headEl,
      getElementById: (id) => (headEl.children.concat(bodyEl.querySelectorAll(`#${id}`))).find(x => x.id === id) || null,
      querySelector: (s) => headEl.querySelector(s) || bodyEl.querySelector(s),
      querySelectorAll: (s) => headEl.querySelectorAll(s).concat(bodyEl.querySelectorAll(s)),
      createElement: (tag) => makeDomNode({ tagName: tag.toUpperCase() }),
      dispatchEvent() {},
      addEventListener() {}
    };

    const { ctx } = loadContentVm(doc, { urlPath: '/chat/abcd-1234' });
    assert.strictEqual(bodyEl.querySelector('#ag-antigravity-group'), null, 'Stale #ag-antigravity-group drawer must be removed on boot');
    assert.strictEqual(headEl.querySelector('#ag-claude-hide-grouped-css'), null, 'Stale CSS hide rule must be removed on boot');

    const res = await ctx.ensureChatInAntigravityGroup('Antigravity');
    assert.strictEqual(addToProjectClicked, false, 'Must NEVER click "Add to project"');
    assert.strictEqual(moveToGroupTriggered, true, 'Must trigger "Move to group" submenu');
    assert.strictEqual(movedToAntigravity, true, 'Must click "Antigravity" inside Move to group submenu');
    assert.strictEqual(res.success, true);
    assert.strictEqual(res.method, 'existing_group_clicked');
  });

  await t.test('4. getAssistantMessages matches plain <main> turns and waitForClaudeResponse falls back to conversation API on sseDone', async () => {
    const userBlock = makeDomNode({ tagName: 'DIV', attrs: { 'data-testid': 'user-message' }, innerText: 'Ping?' });
    const copyBtn = makeDomNode({ tagName: 'BUTTON', attrs: { 'aria-label': 'Copy response' }, innerText: '' });
    const textWrap = makeDomNode({ tagName: 'DIV', className: 'whitespace-normal', innerText: 'API_AND_MAIN_OK' });
    const assistantBlock = makeDomNode({ tagName: 'DIV', children: [textWrap, copyBtn], innerText: 'API_AND_MAIN_OK' });
    const mainEl = makeDomNode({ tagName: 'MAIN', children: [userBlock, assistantBlock] });
    const body = makeDomNode({ tagName: 'BODY', children: [mainEl] });
    const doc = {
      body,
      head: makeDomNode({ tagName: 'HEAD' }),
      getElementById: (id) => body.querySelector(`#${id}`),
      querySelector: (s) => body.querySelector(s),
      querySelectorAll: (s) => body.querySelectorAll(s),
      createElement: (tag) => makeDomNode({ tagName: tag.toUpperCase() }),
      dispatchEvent() {},
      addEventListener() {}
    };

    const { ctx } = loadContentVm(doc);
    const msgs = ctx.getAssistantMessages();
    assert.ok(msgs.length >= 1, 'Must find assistant block inside plain <main> without legacy classes or #chat-column');
    assert.ok(msgs[0].innerText.includes('API_AND_MAIN_OK'));

    // Test SSE completion API fallback when DOM remains empty
    const emptyBody = makeDomNode({ tagName: 'BODY', children: [] });
    const emptyDoc = {
      body: emptyBody,
      head: makeDomNode({ tagName: 'HEAD' }),
      getElementById: () => null,
      querySelector: () => null,
      querySelectorAll: () => [],
      createElement: (tag) => makeDomNode({ tagName: tag.toUpperCase() }),
      dispatchEvent() {},
      addEventListener() {}
    };
    const msgHandlers = [];
    const code = fs.readFileSync(path.resolve('extension/content.js'), 'utf-8');
    const ctx2 = vm.createContext({
      window: {
        location: { href: 'https://claude.ai/chat/11112222-3333-4444-5555-666677778888', pathname: '/chat/11112222-3333-4444-5555-666677778888', origin: 'https://claude.ai', search: '' },
        addEventListener(ev, fn) { if (ev === 'message') msgHandlers.push(fn); },
        removeEventListener() {},
        postMessage() {}
      },
      document: emptyDoc,
      fetch: async (url) => {
        if (String(url).includes('/api/organizations/org-1/chat_conversations/11112222-3333-4444-5555-666677778888')) {
          return {
            ok: true,
            json: async () => ({
              chat_messages: [
                { sender: 'human', text: 'Question' },
                { sender: 'assistant', text: 'CLAUDE_API_FALLBACK_REPLY' }
              ]
            })
          };
        }
        return { ok: true, json: async () => ([{ uuid: 'org-1', capabilities: ['chat'] }]) };
      },
      chrome: {
        runtime: { connect: () => ({ onDisconnect: { addListener() {} } }), onMessage: { addListener() {} }, sendMessage(_m, cb) { cb && cb({ ok: true }); } },
        storage: { local: { get(_k, cb) { cb && cb({}); }, set(_v, cb) { cb && cb(); } } }
      },
      MutationObserver: class { observe() {} disconnect() {} },
      MouseEvent: class {}, PointerEvent: class {}, KeyboardEvent: class {}, InputEvent: class {}, FocusEvent: class {},
      console: { log() {}, warn() {}, error() {} },
      setTimeout, clearTimeout, setInterval: () => 1, clearInterval: () => {},
      Map, Set, JSON, Date, Promise, RegExp, globalThis: {}
    });
    ctx2.globalThis = ctx2;
    vm.runInContext(code, ctx2);

    const waitPromise = ctx2.waitForClaudeResponse(0, 1500, 0);
    setTimeout(() => {
      for (const h of msgHandlers) {
        h({ source: ctx2.window, data: { source: 'cc-fetch-interceptor', type: 'cc:stream_done', payload: { orgId: 'org-1', totalTokens: 500 } } });
      }
    }, 30);
    const res = await waitPromise;
    assert.strictEqual(res && res.success, true, 'Must resolve cleanly via conversation API when sseDone fires and DOM has 0 matched nodes');
    assert.strictEqual(res.responseText, 'CLAUDE_API_FALLBACK_REPLY');
  });
});
