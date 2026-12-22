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
    removeAttribute: (k) => { delete attrs[k]; },
    hasAttribute: (k) => k in attrs,
    addEventListener: (t, fn) => {
      if (!listeners.has(t)) listeners.set(t, []);
      listeners.get(t).push(fn);
    },
    removeEventListener: (t, fn) => {
      if (!listeners.has(t)) return;
      listeners.set(t, listeners.get(t).filter(f => f !== fn));
    },
    get nextElementSibling() {
      if (!node.parentElement || !Array.isArray(node.parentElement.children)) return null;
      const idx = node.parentElement.children.indexOf(node);
      return idx >= 0 && idx + 1 < node.parentElement.children.length ? node.parentElement.children[idx + 1] : null;
    },
    contains: (other) => {
      let cur = other;
      while (cur) {
        if (cur === node) return true;
        cur = cur.parentElement;
      }
      return false;
    },
    matches: (sel) => matchesSimpleSelector(node, sel),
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
    appendChild: (ch) => {
      if (ch.parentElement && Array.isArray(ch.parentElement.children)) {
        ch.parentElement.children = ch.parentElement.children.filter(x => x !== ch);
      }
      ch.parentElement = node;
      ch.parentNode = node;
      node.children.push(ch);
      return ch;
    },
    insertBefore: (ch) => { ch.parentElement = node; ch.parentNode = node; node.children.unshift(ch); return ch; },
    removeChild: (ch) => {
      node.children = node.children.filter(x => x !== ch);
      if (ch.parentElement === node) {
        ch.parentElement = null;
        ch.parentNode = null;
      }
    },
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
    if (sel === '[data-incognito]' && el.hasAttribute('data-incognito')) return true;
    if (sel === '[data-list-menu]' && el.hasAttribute('data-list-menu')) return true;
    if (sel === '[data-testid="sidebar"]' && el.getAttribute('data-testid') === 'sidebar') return true;
    if (sel === '[data-testid="chat-title-menu"]' && el.getAttribute('data-testid') === 'chat-title-menu') return true;
    if (sel === '[data-action="title"]' && el.getAttribute('data-action') === 'title') return true;
    if (sel === '[data-group-label]' && el.hasAttribute('data-group-label')) return true;
    if (sel === '[data-group-name]' && el.hasAttribute('data-group-name')) return true;
    if (sel === '[data-section-name]' && el.hasAttribute('data-section-name')) return true;
    if (sel === '[role="menuitemradio"]' && el.getAttribute('role') === 'menuitemradio') return true;
    if (sel === '[role="option"]' && el.getAttribute('role') === 'option') return true;
    if (sel === 'section' && el.tagName === 'SECTION') return true;
    if (sel === '[data-testid="user-message"]' && el.getAttribute('data-testid') === 'user-message') return true;
    if (sel === '[data-testid="chat-column"]' && el.getAttribute('data-testid') === 'chat-column') return true;
    if (sel === '[data-testid="primary-pane"]' && el.getAttribute('data-testid') === 'primary-pane') return true;
    if (sel === '[role="menu"]' && el.getAttribute('role') === 'menu') return true;
    if (sel === '[role="menuitem"]' && el.getAttribute('role') === 'menuitem') return true;
    if (sel === '[role="dialog"]' && el.getAttribute('role') === 'dialog') return true;
    if (sel === '[role="alertdialog"]' && el.getAttribute('role') === 'alertdialog') return true;
    if (sel.startsWith('input') && el.tagName === 'INPUT') {
      if (sel === 'input[type="submit"]') return el.getAttribute('type') === 'submit';
      return true;
    }
    if (sel.includes('aria-label^="More options"') && (el.getAttribute('aria-label') || '').toLowerCase().startsWith('more options')) return true;
    if (sel.includes('aria-label*="More options"') && (el.getAttribute('aria-label') || '').toLowerCase().includes('more options')) return true;
    if (sel.includes('aria-label="Use incognito"') && (el.getAttribute('aria-label') || '').toLowerCase() === 'use incognito') return true;
    if (sel.includes('aria-label*="incognito"') && (el.getAttribute('aria-label') || '').toLowerCase().includes('incognito')) return true;
    if (sel.includes('data-testid="chat-title-menu"') && el.getAttribute('data-testid') === 'chat-title-menu') return true;
    if (sel.includes('font-claude-response') && String(el.className).includes('font-claude-response')) return true;
    if (sel.includes('data-testid="assistant-message"') && el.getAttribute('data-testid') === 'assistant-message') return true;
    if (sel.includes('data-test-render-count') && el.hasAttribute('data-test-render-count')) return true;
    if (sel.includes('button[aria-label*="Copy"') && el.tagName === 'BUTTON' && /copy/i.test(el.getAttribute('aria-label') || '')) return true;
    const hrefExactMatch = sel.match(/a\[href="([^"]+)"\]/);
    if (hrefExactMatch) {
      if (el.tagName === 'A' && String(el.href) === hrefExactMatch[1]) return true;
      continue;
    }
    const hrefMatch = sel.match(/a\[href\*="([^"]+)"\]/);
    if (hrefMatch) {
      if (el.tagName === 'A' && String(el.href).includes(hrefMatch[1])) return true;
      continue;
    }
    if (sel === 'h1' && el.tagName === 'H1') return true;
    if (sel === 'h2' && el.tagName === 'H2') return true;
    if (sel === 'h3' && el.tagName === 'H3') return true;
    if (sel === 'h4' && el.tagName === 'H4') return true;
    if (sel === 'summary' && el.tagName === 'SUMMARY') return true;
    if (sel === 'aside' && el.tagName === 'ASIDE') return true;
    if (sel === '[role="navigation"]' && el.getAttribute('role') === 'navigation') return true;
    if (sel === '[role="button"]' && el.getAttribute('role') === 'button') return true;
    if (sel === '[aria-expanded]' && el.hasAttribute('aria-expanded')) return true;
    if (sel === '[data-group-name]' && el.hasAttribute('data-group-name')) return true;
    if (sel === 'div[role="button"]' && el.tagName === 'DIV' && el.getAttribute('role') === 'button') return true;
    if (sel.includes('data-cds-icon-only') && el.tagName === 'BUTTON' && el.hasAttribute('data-cds-icon-only')) return true;
    if (sel.includes('data-cds-ghost') && el.tagName === 'BUTTON' && el.hasAttribute('data-cds-ghost')) return true;
    if (sel.includes('aria-haspopup="menu"') && el.tagName === 'BUTTON' && el.getAttribute('aria-haspopup') === 'menu') return true;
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

function loadContentVm(rootDoc, opts = {}) {
  const code = fs.readFileSync(path.resolve('extension/content.js'), 'utf-8');
  const storageData = Object.assign({}, opts.storageInitial || {});
  const urlPath = opts.urlPath || '/chat/abcd-1234';
  const windowListeners = new Map();
  const ctx = vm.createContext({
    window: {
      location: { href: `https://claude.ai${urlPath}${opts.urlSearch || ''}`, pathname: urlPath, origin: 'https://claude.ai', search: opts.urlSearch || '' },
      addEventListener(type, fn) {
        if (!windowListeners.has(type)) windowListeners.set(type, []);
        windowListeners.get(type).push(fn);
      },
      removeEventListener(type, fn) {
        if (!windowListeners.has(type)) return;
        windowListeners.set(type, windowListeners.get(type).filter(f => f !== fn));
      },
      getComputedStyle: (el) => el.style || {},
      postMessage() {}
    },
    document: rootDoc,
    chrome: {
      runtime: {
        connect: () => ({ onDisconnect: { addListener() {} } }),
        onMessage: { addListener() {} },
        sendMessage(msg, cb) {
          if (opts.onSendMessage) return opts.onSendMessage(msg, cb, windowListeners);
          cb && cb({ ok: true });
        }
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
    fetch: opts.fetch,
    crypto: opts.crypto || globalThis.crypto,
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

  await t.test('5. isChatInFolder handles <h3 class="_lvj0ey">Antigravity</h3> + sibling <ul> without false break, and rejects sibling groups', () => {
    const antiHeaderSpan = makeDomNode({ tagName: 'SPAN', innerText: 'Antigravity' });
    const antiHeading = makeDomNode({ tagName: 'H3', className: '_lvj0ey', children: [antiHeaderSpan] });
    const groupedLink = makeDomNode({ tagName: 'A', href: '/chat/grouped-111', innerText: 'Grouped Chat' });
    const groupedLi = makeDomNode({ tagName: 'LI', children: [groupedLink] });
    const groupedUl = makeDomNode({ tagName: 'UL', children: [groupedLi] });
    const antiSection = makeDomNode({ tagName: 'DIV', children: [antiHeading, groupedUl] });

    const otherHeading = makeDomNode({ tagName: 'H3', innerText: 'Recents' });
    const ungroupedLink = makeDomNode({ tagName: 'A', href: '/chat/ungrouped-222', innerText: 'Ungrouped Chat' });
    const ungroupedLi = makeDomNode({ tagName: 'LI', children: [ungroupedLink] });
    const ungroupedUl = makeDomNode({ tagName: 'UL', children: [ungroupedLi] });
    const recentsSection = makeDomNode({ tagName: 'DIV', children: [otherHeading, ungroupedUl] });

    const navEl = makeDomNode({ tagName: 'NAV', children: [antiSection, recentsSection] });
    const bodyEl = makeDomNode({ tagName: 'BODY', children: [navEl] });
    const doc = {
      body: bodyEl,
      head: makeDomNode({ tagName: 'HEAD' }),
      getElementById: (id) => bodyEl.querySelector(`#${id}`),
      querySelector: (s) => bodyEl.querySelector(s),
      querySelectorAll: (s) => bodyEl.querySelectorAll(s),
      createElement: (tag) => makeDomNode({ tagName: tag.toUpperCase() }),
      dispatchEvent() {},
      addEventListener() {}
    };

    const { ctx } = loadContentVm(doc, { urlPath: '/chat/grouped-111' });
    const hdr = ctx.findGroupHeader('Antigravity');
    assert.ok(hdr, 'Must find Antigravity header');
    assert.strictEqual(ctx.isChatInFolder(hdr, '/chat/grouped-111'), true, 'Must recognize chat in sibling <ul> under Antigravity <h3>');
    assert.strictEqual(ctx.isChatInFolder(hdr, '/chat/ungrouped-222'), false, 'Must NOT claim chat under sibling Recents <h3> is inside Antigravity');
  });

  await t.test('6. ensureChatInAntigravityGroup expands collapsed sidebar/folder, finds opacity:0 hover button, and suspends quarantine during CDP clickOnly fallback', async () => {
    let sidebarOpen = false;
    let folderExpanded = false;
    let cdpClicks = 0;
    let quarantineWasSuspendedDuringCdp = false;

    const antiSubItem = makeDomNode({
      tagName: 'DIV',
      attrs: { role: 'menuitem' },
      innerText: 'Antigravity',
      onClick: () => {
        groupUl.appendChild(chatRow);
        submenuEl.style.display = 'none';
        mainMenuEl.style.display = 'none';
      }
    });
    const submenuEl = makeDomNode({
      tagName: 'DIV',
      id: 'sub-move',
      attrs: { role: 'menu', 'data-state': 'open' },
      children: [antiSubItem]
    });
    const moveToGroupItem = makeDomNode({
      tagName: 'DIV',
      attrs: { role: 'menuitem', 'aria-controls': 'sub-move' },
      innerText: 'Move to group'
    });
    const origMoveDispatch = moveToGroupItem.dispatchEvent.bind(moveToGroupItem);
    moveToGroupItem.dispatchEvent = (ev) => {
      if (ev && (ev.type === 'pointermove' || ev.type === 'mouseenter' || (ev.type === 'keydown' && ev.key === 'ArrowRight'))) {
        if (!submenuEl.parentElement) bodyEl.appendChild(submenuEl);
      }
      return origMoveDispatch(ev);
    };
    const mainMenuEl = makeDomNode({
      tagName: 'DIV',
      attrs: { role: 'menu', 'data-state': 'open' },
      children: [moveToGroupItem]
    });

    // Hover-only dots button (opacity: '0') that ignores synthetic pointerClick and only opens on CDP click!
    const dotsBtn = makeDomNode({
      tagName: 'BUTTON',
      attrs: { type: 'button', 'data-cds-icon-only': '', 'data-cds-ghost': '' }
    });
    dotsBtn.style.opacity = '0';
    dotsBtn.dispatchEvent = () => true;
    dotsBtn.click = () => {};

    const chatLink = makeDomNode({ tagName: 'A', href: '/chat/hover-333', innerText: 'Hover Chat' });
    const chatRow = makeDomNode({ tagName: 'LI', children: [makeDomNode({ tagName: 'DIV', children: [chatLink] }), makeDomNode({ tagName: 'DIV', children: [dotsBtn] })] });
    const recentsSection = makeDomNode({ tagName: 'DIV', children: [chatRow] });

    const groupHeaderSpan = makeDomNode({ tagName: 'SPAN', innerText: 'Antigravity' });
    const groupHeaderBtn = makeDomNode({
      tagName: 'BUTTON',
      attrs: { 'aria-expanded': 'false' },
      children: [groupHeaderSpan],
      onClick: () => {
        folderExpanded = true;
        groupHeaderBtn.setAttribute('aria-expanded', 'true');
      }
    });
    const groupUl = makeDomNode({ tagName: 'UL', children: [] });
    const groupWrap = makeDomNode({ tagName: 'DIV', children: [makeDomNode({ tagName: 'H3', children: [groupHeaderBtn] }), groupUl] });

    const navEl = makeDomNode({ tagName: 'NAV', children: [] });
    navEl.getBoundingClientRect = () => (sidebarOpen ? { left: 0, top: 0, width: 260, height: 600 } : { left: 0, top: 0, width: 48, height: 600 });

    const sidebarToggleBtn = makeDomNode({
      tagName: 'BUTTON',
      attrs: { 'aria-label': 'Open sidebar', 'aria-expanded': 'false' },
      onClick: () => {
        sidebarOpen = true;
        sidebarToggleBtn.setAttribute('aria-expanded', 'true');
        navEl.appendChild(groupWrap);
        navEl.appendChild(recentsSection);
      }
    });

    const bodyEl = makeDomNode({ tagName: 'BODY', children: [sidebarToggleBtn, navEl] });
    const doc = {
      body: bodyEl,
      head: makeDomNode({ tagName: 'HEAD' }),
      getElementById: (id) => bodyEl.querySelector(`#${id}`),
      querySelector: (s) => bodyEl.querySelector(s),
      querySelectorAll: (s) => bodyEl.querySelectorAll(s),
      createElement: (tag) => makeDomNode({ tagName: tag.toUpperCase() }),
      dispatchEvent() {},
      addEventListener() {}
    };

    const { ctx, storageData } = loadContentVm(doc, {
      urlPath: '/chat/hover-333',
      onSendMessage: (msg, cb, winListeners) => {
        if (msg && msg.type === 'EXECUTE_CDP_SEND' && msg.clickOnly) {
          cdpClicks++;
          quarantineWasSuspendedDuringCdp = (winListeners.get('mousedown') || []).length === 0;
          if (!mainMenuEl.parentElement) bodyEl.appendChild(mainMenuEl);
          return cb && cb({ ok: true });
        }
        cb && cb({ ok: true });
      }
    });

    const res = await ctx.ensureChatInAntigravityGroup('Antigravity');
    assert.strictEqual(sidebarOpen, true, 'Must expand collapsed sidebar');
    assert.strictEqual(folderExpanded, true, 'Must expand collapsed Antigravity folder');
    assert.ok(cdpClicks >= 1, 'Must invoke CDP clickOnly fallback on hover-only dots button');
    assert.strictEqual(quarantineWasSuspendedDuringCdp, true, 'Must suspend swallowTrustedMouse quarantine during CDP click');
    assert.strictEqual(res.success, true);
    assert.strictEqual(res.verifiedInFolder, true);
    const tracked = (storageData.bkTrackedClaudeChats || []).find(c => c.path === '/chat/hover-333');
    assert.strictEqual(tracked?.grouped, true, 'Must persist grouped: true after verification');
  });

  await t.test('7. appendUngroupedTrackedBkChats skips grouped:true entries so historical backfill never stalls on old chats', async () => {
    const openedMenusFor = [];
    const makeRow = (hrefPath, title, openMenuOnClick) => {
      const link = makeDomNode({ tagName: 'A', href: hrefPath, innerText: title });
      const row = makeDomNode({ tagName: 'LI' });
      const dotsBtn = makeDomNode({
        tagName: 'BUTTON',
        attrs: { type: 'button', 'data-cds-icon-only': '' },
        onClick: () => {
          openedMenusFor.push(hrefPath);
          if (openMenuOnClick) {
            currentRowToMove = row;
            if (!mainMenuEl.parentElement) bodyEl.appendChild(mainMenuEl);
          }
        }
      });
      row.appendChild(makeDomNode({ tagName: 'DIV', children: [link] }));
      row.appendChild(makeDomNode({ tagName: 'DIV', children: [dotsBtn] }));
      return row;
    };

    let currentRowToMove = null;
    const antiSubItem = makeDomNode({
      tagName: 'DIV',
      attrs: { role: 'menuitem' },
      innerText: 'Antigravity',
      onClick: () => {
        if (currentRowToMove) groupUl.appendChild(currentRowToMove);
        if (submenuEl.parentElement) submenuEl.parentElement.removeChild(submenuEl);
        if (mainMenuEl.parentElement) mainMenuEl.parentElement.removeChild(mainMenuEl);
      }
    });
    const submenuEl = makeDomNode({ tagName: 'DIV', id: 'sub-7', attrs: { role: 'menu', 'data-state': 'open' }, children: [antiSubItem] });
    const moveToGroupItem = makeDomNode({ tagName: 'DIV', attrs: { role: 'menuitem', 'aria-controls': 'sub-7' }, innerText: 'Move to group' });
    const origMoveDispatch = moveToGroupItem.dispatchEvent.bind(moveToGroupItem);
    moveToGroupItem.dispatchEvent = (ev) => {
      if (ev && (ev.type === 'pointermove' || ev.type === 'mouseenter' || (ev.type === 'keydown' && ev.key === 'ArrowRight'))) {
        if (!submenuEl.parentElement) bodyEl.appendChild(submenuEl);
      }
      return origMoveDispatch(ev);
    };
    const mainMenuEl = makeDomNode({ tagName: 'DIV', attrs: { role: 'menu', 'data-state': 'open' }, children: [moveToGroupItem] });

    const alreadyGroupedRow = makeRow('/chat/already-1', 'Already Grouped', true);
    const primaryRow = makeRow('/chat/primary-2', 'Primary Row', true);
    const ungroupedBacklogRow = makeRow('/chat/backlog-3', 'Backlog Row', true);

    const groupUl = makeDomNode({ tagName: 'UL', children: [] });
    const groupWrap = makeDomNode({ tagName: 'DIV', children: [makeDomNode({ tagName: 'H3', children: [makeDomNode({ tagName: 'SPAN', innerText: 'Antigravity' })] }), groupUl] });
    const recentsWrap = makeDomNode({ tagName: 'DIV', children: [alreadyGroupedRow, primaryRow, ungroupedBacklogRow] });
    const navEl = makeDomNode({ tagName: 'NAV', children: [groupWrap, recentsWrap] });
    const bodyEl = makeDomNode({ tagName: 'BODY', children: [navEl] });
    const doc = {
      body: bodyEl,
      head: makeDomNode({ tagName: 'HEAD' }),
      getElementById: (id) => bodyEl.querySelector(`#${id}`),
      querySelector: (s) => bodyEl.querySelector(s),
      querySelectorAll: (s) => bodyEl.querySelectorAll(s),
      createElement: (tag) => makeDomNode({ tagName: tag.toUpperCase() }),
      dispatchEvent() {},
      addEventListener() {}
    };

    const { ctx, storageData } = loadContentVm(doc, {
      urlPath: '/chat/primary-2',
      storageInitial: {
        bkTrackedClaudeChats: [
          { id: 'already-1', path: '/chat/already-1', grouped: true, addedAt: 10 },
          { id: 'backlog-3', path: '/chat/backlog-3', grouped: false, addedAt: 20 }
        ]
      }
    });

    const res = await ctx.ensureChatInAntigravityGroup('Antigravity');
    assert.strictEqual(res.success, true);
    assert.strictEqual(openedMenusFor.includes('/chat/already-1'), false, 'Must skip entries marked grouped: true');
    assert.strictEqual(openedMenusFor.includes('/chat/primary-2'), true, 'Must move current chat');
    assert.strictEqual(openedMenusFor.includes('/chat/backlog-3'), true, 'Must move genuinely ungrouped tracked chat');
    assert.strictEqual(res.appendedCount, 1);
    const backlogEntry = (storageData.bkTrackedClaudeChats || []).find(c => c.path === '/chat/backlog-3');
    assert.strictEqual(backlogEntry?.grouped, true, 'Must update appended chat to grouped: true');
  });

  await t.test('8. ensureSidebarGroupedByCustom closes its Group by / Sort by popup and ignores stray non-chat menus', async () => {
    let filterGroupByClicked = 0;
    let footerKingClicked = 0;
    let chatMenuOpened = 0;
    let movedToAntigravity = false;

    const filterGroupByItem = makeDomNode({
      tagName: 'DIV',
      attrs: { role: 'menuitem', 'aria-haspopup': 'menu' },
      innerText: 'Group by\nCustom groups',
      onClick: () => { filterGroupByClicked++; }
    });
    const filterSortByItem = makeDomNode({
      tagName: 'DIV',
      attrs: { role: 'menuitem', 'aria-haspopup': 'menu' },
      innerText: 'Sort by\nLast activity'
    });
    const filterMenu = makeDomNode({
      tagName: 'DIV',
      attrs: { role: 'menu', 'data-state': 'open' },
      children: [filterGroupByItem, filterSortByItem]
    });

    const filterBtn = makeDomNode({
      tagName: 'BUTTON',
      attrs: { type: 'button', 'aria-label': 'Sort and group chats' },
      onClick: () => {
        if (!filterMenu.parentElement) bodyEl.appendChild(filterMenu);
      }
    });
    const origFilterDispatch = filterBtn.dispatchEvent.bind(filterBtn);
    filterBtn.dispatchEvent = (ev) => {
      if (ev && ev.type === 'click' && !filterMenu.parentElement) bodyEl.appendChild(filterMenu);
      return origFilterDispatch(ev);
    };

    const footerProfileBtn = makeDomNode({
      tagName: 'DIV',
      attrs: { role: 'button' },
      innerText: 'K\nKing\nFree',
      onClick: () => { footerKingClicked++; }
    });

    const antiSubItem = makeDomNode({
      tagName: 'DIV',
      attrs: { role: 'menuitem' },
      innerText: 'Antigravity',
      onClick: () => {
        movedToAntigravity = true;
        groupUl.appendChild(chatRow);
        if (submenuEl.parentElement) submenuEl.parentElement.removeChild(submenuEl);
        if (chatMenuEl.parentElement) chatMenuEl.parentElement.removeChild(chatMenuEl);
      }
    });
    const submenuEl = makeDomNode({ tagName: 'DIV', id: 'sub-8', attrs: { role: 'menu', 'data-state': 'open' }, children: [antiSubItem] });
    const moveToGroupItem = makeDomNode({ tagName: 'DIV', attrs: { role: 'menuitem', 'aria-controls': 'sub-8' }, innerText: 'Move to group' });
    const origMoveDispatch = moveToGroupItem.dispatchEvent.bind(moveToGroupItem);
    moveToGroupItem.dispatchEvent = (ev) => {
      if (ev && (ev.type === 'pointermove' || ev.type === 'mouseenter' || (ev.type === 'keydown' && ev.key === 'ArrowRight'))) {
        if (!submenuEl.parentElement) bodyEl.appendChild(submenuEl);
      }
      return origMoveDispatch(ev);
    };
    const chatMenuEl = makeDomNode({ tagName: 'DIV', attrs: { role: 'menu', 'data-state': 'open' }, children: [moveToGroupItem] });

    const starBtn = makeDomNode({ tagName: 'BUTTON', attrs: { type: 'button', 'aria-label': 'Star chat' } });
    const dotsBtn = makeDomNode({
      tagName: 'BUTTON',
      attrs: { type: 'button', 'data-cds-icon-only': '', 'aria-label': 'More options' },
      onClick: () => {
        // Radix blocks opening another menu while filterMenu is still open!
        if (filterMenu.parentElement) return;
        chatMenuOpened++;
        if (!chatMenuEl.parentElement) bodyEl.appendChild(chatMenuEl);
      }
    });
    const chatLink = makeDomNode({ tagName: 'A', href: '/chat/king-acct-1', innerText: 'King Chat' });
    const chatRow = makeDomNode({ tagName: 'LI', children: [makeDomNode({ tagName: 'DIV', children: [chatLink] }), makeDomNode({ tagName: 'DIV', children: [starBtn, dotsBtn] })] });
    const groupUl = makeDomNode({ tagName: 'UL', children: [] });
    const groupHeaderSpan = makeDomNode({ tagName: 'SPAN', innerText: 'Antigravity' });
    // Initially Antigravity header is NOT visible in sidebar DOM (reproducing missing/scrolled group triggers filter check)
    let showHeader = false;
    const recentsWrap = makeDomNode({ tagName: 'DIV', children: [chatRow] });
    const navEl = makeDomNode({ tagName: 'NAV', children: [filterBtn, recentsWrap] });
    const asideFooter = makeDomNode({ tagName: 'ASIDE', children: [footerProfileBtn] });
    const bodyEl = makeDomNode({ tagName: 'BODY', children: [navEl, asideFooter] });

    const origOnClick = antiSubItem.click.bind(antiSubItem);
    antiSubItem.click = () => {
      if (!showHeader) {
        showHeader = true;
        navEl.insertBefore(makeDomNode({ tagName: 'DIV', children: [makeDomNode({ tagName: 'H3', children: [groupHeaderSpan] }), groupUl] }));
      }
      return origOnClick();
    };

    const doc = {
      body: bodyEl,
      head: makeDomNode({ tagName: 'HEAD' }),
      getElementById: (id) => bodyEl.querySelector(`#${id}`),
      querySelector: (s) => bodyEl.querySelector(s),
      querySelectorAll: (s) => bodyEl.querySelectorAll(s),
      createElement: (tag) => makeDomNode({ tagName: tag.toUpperCase() }),
      dispatchEvent(ev) {
        if (ev && ev.type === 'keydown' && ev.key === 'Escape') {
          for (const m of [filterMenu, submenuEl, chatMenuEl]) {
            if (m.parentElement) m.parentElement.removeChild(m);
          }
        }
      },
      addEventListener() {}
    };

    const { ctx } = loadContentVm(doc, { urlPath: '/chat/king-acct-1' });
    const res = await ctx.ensureChatInAntigravityGroup('Antigravity');

    assert.strictEqual(filterGroupByClicked, 0, 'Must NOT click parent "Group by Custom groups" submenu trigger when Custom is already active');
    assert.strictEqual(footerKingClicked, 0, 'Must NEVER interact with sidebar footer account button');
    assert.strictEqual(chatMenuOpened >= 1, true, 'Must dismiss filter menu cleanly so row menu opens');
    assert.strictEqual(movedToAntigravity, true);
    assert.strictEqual(res.success, true);
    assert.strictEqual(res.verifiedInFolder, true);
  });

  await t.test('9. Grouping supports Claude "Move to section" -> "New section" -> "Antigravity" UI variant cleanly', async () => {
    let clickedAddToProject = false;
    let modalSubmitted = false;

    const inputEl = makeDomNode({ tagName: 'INPUT', attrs: { type: 'text', placeholder: 'Section name' } });
    inputEl.value = '';
    const createBtn = makeDomNode({
      tagName: 'BUTTON',
      attrs: { type: 'submit' },
      innerText: 'Create section',
      onClick: () => {
        modalSubmitted = true;
        if (dialogEl.parentElement) dialogEl.parentElement.removeChild(dialogEl);
        if (!sectionWrap.parentElement) navEl.insertBefore(sectionWrap);
        sectionUl.appendChild(chatRow);
      }
    });
    const dialogEl = makeDomNode({
      tagName: 'DIV',
      attrs: { role: 'dialog' },
      innerText: 'New section',
      children: [inputEl, createBtn]
    });

    const newSectionSubItem = makeDomNode({
      tagName: 'DIV',
      attrs: { role: 'menuitem' },
      innerText: 'New section',
      onClick: () => {
        if (submenuEl.parentElement) submenuEl.parentElement.removeChild(submenuEl);
        if (chatMenuEl.parentElement) chatMenuEl.parentElement.removeChild(chatMenuEl);
        if (!dialogEl.parentElement) bodyEl.appendChild(dialogEl);
      }
    });
    const submenuEl = makeDomNode({ tagName: 'DIV', id: 'sub-sec', attrs: { role: 'menu', 'data-state': 'open' }, children: [newSectionSubItem] });
    const addProjectItem = makeDomNode({ tagName: 'DIV', attrs: { role: 'menuitem' }, innerText: 'Add to project', onClick: () => { clickedAddToProject = true; } });
    const moveToSectionItem = makeDomNode({ tagName: 'DIV', attrs: { role: 'menuitem', 'aria-controls': 'sub-sec' }, innerText: 'Move to section' });
    const origMoveDispatch = moveToSectionItem.dispatchEvent.bind(moveToSectionItem);
    moveToSectionItem.dispatchEvent = (ev) => {
      if (ev && (ev.type === 'pointermove' || ev.type === 'mouseenter' || (ev.type === 'keydown' && ev.key === 'ArrowRight'))) {
        if (!submenuEl.parentElement) bodyEl.appendChild(submenuEl);
      }
      return origMoveDispatch(ev);
    };
    const chatMenuEl = makeDomNode({
      tagName: 'DIV',
      attrs: { role: 'menu', 'data-state': 'open' },
      children: [
        makeDomNode({ tagName: 'DIV', attrs: { role: 'menuitem' }, innerText: 'Pin' }),
        addProjectItem,
        moveToSectionItem
      ]
    });

    const dotsBtn = makeDomNode({
      tagName: 'BUTTON',
      attrs: { type: 'button', 'aria-label': 'More options' },
      onClick: () => { if (!chatMenuEl.parentElement) bodyEl.appendChild(chatMenuEl); }
    });
    const chatRow = makeDomNode({ tagName: 'LI', children: [makeDomNode({ tagName: 'DIV', children: [makeDomNode({ tagName: 'A', href: '/chat/sec-99', innerText: 'Section Test' })] }), makeDomNode({ tagName: 'DIV', children: [dotsBtn] })] });
    const sectionUl = makeDomNode({ tagName: 'UL', children: [] });
    const sectionWrap = makeDomNode({ tagName: 'DIV', children: [makeDomNode({ tagName: 'H3', children: [makeDomNode({ tagName: 'SPAN', innerText: 'Antigravity' })] }), sectionUl] });
    const navEl = makeDomNode({ tagName: 'NAV', children: [makeDomNode({ tagName: 'DIV', children: [chatRow] })] });
    const bodyEl = makeDomNode({ tagName: 'BODY', children: [navEl] });
    const doc = {
      body: bodyEl,
      head: makeDomNode({ tagName: 'HEAD' }),
      getElementById: (id) => bodyEl.querySelector(`#${id}`),
      querySelector: (s) => bodyEl.querySelector(s),
      querySelectorAll: (s) => bodyEl.querySelectorAll(s),
      createElement: (tag) => makeDomNode({ tagName: tag.toUpperCase() }),
      dispatchEvent() {},
      addEventListener() {}
    };

    const { ctx } = loadContentVm(doc, { urlPath: '/chat/sec-99' });
    const res = await ctx.ensureChatInAntigravityGroup('Antigravity');
    assert.strictEqual(clickedAddToProject, false, 'Must NEVER click Add to project');
    assert.strictEqual(modalSubmitted, true, 'Must fill and submit New section modal');
    assert.strictEqual(inputEl.value, 'Antigravity');
    assert.strictEqual(res.success, true);
  });

  await t.test('10. Prefer [data-testid="new-custom-group"] menuitem over colliding "New section" menuitemradio & verify data-group-label sections', async () => {
    let radioNewSectionClicked = false;
    let createActionClicked = false;

    const existingNewSectionRadio = makeDomNode({
      tagName: 'DIV',
      attrs: { role: 'menuitemradio', 'aria-checked': 'false' },
      innerText: 'New section',
      onClick: () => { radioNewSectionClicked = true; }
    });
    const inputEl = makeDomNode({ tagName: 'INPUT', attrs: { type: 'text', placeholder: 'Section name' } });
    inputEl.value = '';
    const createBtn = makeDomNode({
      tagName: 'BUTTON',
      attrs: { type: 'submit' },
      innerText: 'Create',
      onClick: () => {
        if (dialogEl.parentElement) dialogEl.parentElement.removeChild(dialogEl);
        if (!antigravitySection.parentElement) navEl.insertBefore(antigravitySection);
        antigravitySection.appendChild(chatRow);
      }
    });
    const dialogEl = makeDomNode({
      tagName: 'DIV',
      attrs: { role: 'dialog' },
      innerText: 'New section',
      children: [inputEl, createBtn]
    });
    const realCreateAction = makeDomNode({
      tagName: 'DIV',
      attrs: { role: 'menuitem', 'data-testid': 'new-custom-group' },
      innerText: 'New section',
      onClick: () => {
        createActionClicked = true;
        if (submenuEl.parentElement) submenuEl.parentElement.removeChild(submenuEl);
        if (chatMenuEl.parentElement) chatMenuEl.parentElement.removeChild(chatMenuEl);
        if (!dialogEl.parentElement) bodyEl.appendChild(dialogEl);
      }
    });
    const submenuEl = makeDomNode({
      tagName: 'DIV',
      id: 'sub-sec-collision',
      attrs: { role: 'menu', 'data-state': 'open' },
      children: [existingNewSectionRadio, realCreateAction]
    });
    const moveToSectionItem = makeDomNode({ tagName: 'DIV', attrs: { role: 'menuitem', 'aria-controls': 'sub-sec-collision' }, innerText: 'Move to section' });
    const origMoveDispatch = moveToSectionItem.dispatchEvent.bind(moveToSectionItem);
    moveToSectionItem.dispatchEvent = (ev) => {
      if (ev && (ev.type === 'pointermove' || ev.type === 'mouseenter' || (ev.type === 'keydown' && ev.key === 'ArrowRight'))) {
        if (!submenuEl.parentElement) bodyEl.appendChild(submenuEl);
      }
      return origMoveDispatch(ev);
    };
    const chatMenuEl = makeDomNode({ tagName: 'DIV', attrs: { role: 'menu', 'data-state': 'open' }, children: [moveToSectionItem] });
    const dotsBtn = makeDomNode({ tagName: 'BUTTON', attrs: { type: 'button', 'aria-label': 'More options' }, onClick: () => { if (!chatMenuEl.parentElement) bodyEl.appendChild(chatMenuEl); } });
    const chatRow = makeDomNode({ tagName: 'LI', children: [makeDomNode({ tagName: 'DIV', children: [makeDomNode({ tagName: 'A', href: '/chat/base-ui-sec-1', innerText: 'Collision Chat' })] }), makeDomNode({ tagName: 'DIV', children: [dotsBtn] })] });

    const collidingNavSection = makeDomNode({
      tagName: 'SECTION',
      attrs: { 'data-section': 'custom-cg-old', 'data-group-label': 'New section' },
      children: [makeDomNode({ tagName: 'SPAN', innerText: 'New section' })]
    });
    const antigravitySection = makeDomNode({
      tagName: 'SECTION',
      attrs: { 'data-section': 'custom-cg-anti', 'data-group-label': 'Antigravity' },
      children: [makeDomNode({ tagName: 'SPAN', innerText: 'Antigravity' })]
    });
    const navEl = makeDomNode({ tagName: 'NAV', children: [collidingNavSection, makeDomNode({ tagName: 'DIV', children: [chatRow] })] });
    const bodyEl = makeDomNode({ tagName: 'BODY', children: [navEl] });
    const doc = {
      body: bodyEl,
      head: makeDomNode({ tagName: 'HEAD' }),
      getElementById: (id) => bodyEl.querySelector(`#${id}`),
      querySelector: (s) => bodyEl.querySelector(s),
      querySelectorAll: (s) => bodyEl.querySelectorAll(s),
      createElement: (tag) => makeDomNode({ tagName: tag.toUpperCase() }),
      dispatchEvent() {},
      addEventListener() {}
    };

    const { ctx } = loadContentVm(doc, { urlPath: '/chat/base-ui-sec-1' });
    const res = await ctx.ensureChatInAntigravityGroup('Antigravity');
    assert.strictEqual(radioNewSectionClicked, false, 'Must NEVER click existing menuitemradio named "New section"');
    assert.strictEqual(createActionClicked, true, 'Must click [data-testid="new-custom-group"] menuitem');
    assert.strictEqual(res.success, true);

    const detectedHdr = ctx.findGroupHeader('Antigravity');
    assert.ok(detectedHdr, 'findGroupHeader must detect section[data-group-label="Antigravity"]');
    assert.strictEqual(ctx.isChatInFolder(detectedHdr, '/chat/base-ui-sec-1'), true, 'isChatInFolder must confirm chat inside [data-group-label] section');
  });

  await t.test('11. Live user_settings (ccd/dframe-store) API creates missing Antigravity group, forces custom mode, retries 412, and only moves this account BK chats', async () => {
    const curId = 'aaaa1111-2222-3333-4444-555566667777';
    const backlogId = 'bbbb1111-2222-3333-4444-555566667777';
    const otherAcctId = 'cccc9999-8888-7777-6666-555544443333';
    let serverChecksum = 'sha256:sum1';
    let failFirstPut = true;
    let putCount = 0;
    const putHeaders = [];
    let dframeStore = {
      state: {
        groupByByMode: { cowork: 'none' },
        sortByByMode: {},
        customGroups: [{ id: 'cg-manual-1', name: 'Work', mode: 'cowork' }],
        customGroupAssignments: { 'chat:user-manual-1': 'cg-manual-1' },
        customGroupOrder: { 'cg-manual-1': ['chat:user-manual-1'] }
      },
      version: 1,
      updatedAt: 1000
    };

    const bodyEl = makeDomNode({ tagName: 'BODY', children: [makeDomNode({ tagName: 'NAV' })] });
    const doc = {
      cookie: 'lastActiveOrg=org-acct-2',
      body: bodyEl,
      head: makeDomNode({ tagName: 'HEAD' }),
      getElementById: (id) => bodyEl.querySelector(`#${id}`),
      querySelector: (s) => bodyEl.querySelector(s),
      querySelectorAll: (s) => bodyEl.querySelectorAll(s),
      createElement: (tag) => makeDomNode({ tagName: tag.toUpperCase() }),
      dispatchEvent() {},
      addEventListener() {}
    };

    const mockFetch = async (url, init = {}) => {
      const u = String(url);
      if (u.includes('/api/organizations/org-acct-2/chat_conversations_v2')) {
        return {
          ok: true,
          status: 200,
          json: async () => ([{ uuid: curId }, { uuid: backlogId }, { uuid: 'user-manual-1' }])
        };
      }
      if (u.endsWith('/api/organizations')) {
        return { ok: true, status: 200, json: async () => ([{ uuid: 'org-acct-2', capabilities: ['chat'] }]) };
      }
      if (u.includes('/api/claude_code/organizations/org-acct-2/user_settings')) {
        if ((init.method || 'GET').toUpperCase() === 'PUT') {
          putCount++;
          putHeaders.push(init.headers || {});
          if (failFirstPut) {
            failFirstPut = false;
            serverChecksum = 'sha256:sum2';
            return { ok: false, status: 412, json: async () => ({ error: 'precondition_failed' }) };
          }
          const reqBody = JSON.parse(init.body);
          dframeStore = JSON.parse(reqBody.entries['ccd/dframe-store']);
          serverChecksum = 'sha256:sum3';
          return { ok: true, status: 200, json: async () => ({ checksum: serverChecksum }) };
        }
        return {
          ok: true,
          status: 200,
          json: async () => ({
            checksum: serverChecksum,
            content: { entries: { 'ccd/dframe-store': JSON.stringify(dframeStore) } }
          })
        };
      }
      return { ok: false, status: 404, json: async () => ({}) };
    };

    const { ctx, storageData } = loadContentVm(doc, {
      urlPath: `/chat/${curId}`,
      fetch: mockFetch,
      storageInitial: {
        bkTrackedClaudeChats: [
          { id: curId, path: `/chat/${curId}`, grouped: false, addedAt: 30 },
          { id: backlogId, path: `/chat/${backlogId}`, grouped: false, addedAt: 20 },
          { id: otherAcctId, path: `/chat/${otherAcctId}`, grouped: false, addedAt: 10 }
        ]
      }
    });

    const res = await ctx.ensureChatInAntigravityGroup('Antigravity');
    assert.strictEqual(res.success, true, 'user_settings path must succeed even when sidebar DOM has Recents/no Antigravity');
    assert.strictEqual(putCount, 2, 'Must retry 412 checksum conflict cleanly with refreshed sha256 checksum');
    assert.strictEqual(putHeaders[0]['if-match'], 'sha256:sum1');
    assert.strictEqual(putHeaders[1]['if-match'], 'sha256:sum2');
    assert.strictEqual(dframeStore.state.groupByByMode.cowork, 'custom', 'Must switch sidebar mode to custom groups');

    const agGroup = dframeStore.state.customGroups.find(g => g.name === 'Antigravity');
    assert.ok(agGroup && agGroup.id.startsWith('cg-'), 'Must create Antigravity cg-<uuid> group automatically');
    assert.strictEqual(dframeStore.state.customGroupAssignments[`chat:${curId}`], agGroup.id);
    assert.strictEqual(dframeStore.state.customGroupAssignments[`chat:${backlogId}`], agGroup.id);
    assert.strictEqual(dframeStore.state.customGroupAssignments[`chat:${otherAcctId}`], undefined, 'Must not inject another account chat IDs into this org');
    assert.strictEqual(dframeStore.state.customGroupAssignments['chat:user-manual-1'], 'cg-manual-1', 'Must preserve user manual group/chats');
    assert.strictEqual((storageData.bkTrackedClaudeChats || []).find(c => c.id === curId)?.grouped, true);
  });

  await t.test('12. Reliable Incognito: clicks Use incognito SPA link from /chat/ via .click() (bypassing .cs-rail overlap), verifies [data-incognito], never lies on failure, and exits cleanly', async () => {
    let curPath = '/chat/old-chat-1';
    let curSearch = '';
    const mainWrap = makeDomNode({ tagName: 'DIV' });
    const useIncognitoLink = makeDomNode({
      tagName: 'A',
      attrs: { role: 'button', 'aria-label': 'Use incognito', href: '/new?incognito=true' },
      onClick: () => {
        curPath = '/new';
        curSearch = '?incognito=true';
        ctx.window.location.pathname = curPath;
        ctx.window.location.search = curSearch;
        ctx.window.location.href = `https://claude.ai${curPath}${curSearch}`;
        mainWrap.setAttribute('data-incognito', '');
        if (sidebarEl.parentElement) sidebarEl.parentElement.removeChild(sidebarEl);
        if (useIncognitoLink.parentElement) useIncognitoLink.parentElement.removeChild(useIncognitoLink);
        bodyEl.appendChild(exitIncognitoBtn);
      }
    });
    const newChatNavLink = makeDomNode({
      tagName: 'A',
      href: '/new',
      onClick: () => {
        curPath = '/new';
        curSearch = '';
        ctx.window.location.pathname = '/new';
        ctx.window.location.href = 'https://claude.ai/new';
        if (!useIncognitoLink.parentElement) bodyEl.appendChild(useIncognitoLink);
      }
    });
    const exitIncognitoBtn = makeDomNode({
      tagName: 'BUTTON',
      innerText: 'Exit incognito',
      onClick: () => {
        curPath = '/new';
        curSearch = '';
        ctx.window.location.pathname = '/new';
        ctx.window.location.search = '';
        ctx.window.location.href = 'https://claude.ai/new';
        mainWrap.removeAttribute('data-incognito');
        if (exitIncognitoBtn.parentElement) exitIncognitoBtn.parentElement.removeChild(exitIncognitoBtn);
        if (!sidebarEl.parentElement) bodyEl.appendChild(sidebarEl);
      }
    });
    const sidebarEl = makeDomNode({ tagName: 'DIV', attrs: { 'data-testid': 'sidebar' }, children: [newChatNavLink] });
    const bodyEl = makeDomNode({ tagName: 'BODY', children: [sidebarEl, mainWrap] });
    const doc = {
      body: bodyEl,
      head: makeDomNode({ tagName: 'HEAD' }),
      getElementById: (id) => bodyEl.querySelector(`#${id}`),
      querySelector: (s) => bodyEl.querySelector(s),
      querySelectorAll: (s) => bodyEl.querySelectorAll(s),
      createElement: (tag) => makeDomNode({ tagName: tag.toUpperCase() }),
      dispatchEvent() {},
      addEventListener() {}
    };

    const { ctx } = loadContentVm(doc, { urlPath: curPath });
    const entered = await ctx.enableClaudeIncognitoIfNeeded();
    assert.strictEqual(entered, true, 'Must navigate from /chat/ to /new and click Use incognito to activate [data-incognito]');
    assert.strictEqual(Boolean(doc.querySelector('[data-incognito]')), true, 'Must verify [data-incognito] is active');

    const exited = await ctx.disableClaudeIncognitoIfNeeded();
    assert.strictEqual(exited, true, 'Must click Exit incognito button and restore sidebar');
    assert.strictEqual(Boolean(doc.querySelector('[data-incognito]')), false);

    // Must return false honestly if Use incognito click fails to mount [data-incognito]
    const brokenIncogLink = makeDomNode({ tagName: 'A', attrs: { role: 'button', 'aria-label': 'Use incognito', href: '/new?incognito=true' } });
    const brokenBody = makeDomNode({ tagName: 'BODY', children: [brokenIncogLink] });
    const brokenDoc = {
      body: brokenBody,
      head: makeDomNode({ tagName: 'HEAD' }),
      getElementById: () => null,
      querySelector: (s) => brokenBody.querySelector(s),
      querySelectorAll: (s) => brokenBody.querySelectorAll(s),
      createElement: (tag) => makeDomNode({ tagName: tag.toUpperCase() }),
      dispatchEvent() {},
      addEventListener() {}
    };
    const { ctx: brokenCtx } = loadContentVm(brokenDoc, { urlPath: '/new' });
    const brokenRes = await brokenCtx.enableClaudeIncognitoIfNeeded();
    assert.strictEqual(brokenRes, false, 'Must NEVER return true when [data-incognito] failed to activate');
  });

  await t.test('13. CLEANUP_EPHEMERAL tries fixed header chat-title-menu Delete, and groups leaked non-sensitive chat into Antigravity if deletion fails', async () => {
    const leakedId = 'dddd1111-2222-3333-4444-555566667777';
    let putBody = null;
    let listenerFn = null;

    const headerTitleMenuBtn = makeDomNode({
      tagName: 'BUTTON',
      attrs: { 'data-testid': 'chat-title-menu', 'data-action': 'title', 'aria-label': 'More options for Leaked Ephemeral' }
      // Intentionally does NOT open a delete menu to force deletion failure fallback
    });
    const headerEl = makeDomNode({ tagName: 'HEADER', children: [headerTitleMenuBtn] });
    const navEl = makeDomNode({ tagName: 'NAV' });
    const bodyEl = makeDomNode({ tagName: 'BODY', children: [navEl, headerEl] });
    const doc = {
      cookie: 'lastActiveOrg=org-leak-1',
      body: bodyEl,
      head: makeDomNode({ tagName: 'HEAD' }),
      getElementById: () => null,
      querySelector: (s) => bodyEl.querySelector(s),
      querySelectorAll: (s) => bodyEl.querySelectorAll(s),
      createElement: (tag) => makeDomNode({ tagName: tag.toUpperCase() }),
      dispatchEvent() {},
      addEventListener() {}
    };

    const code = fs.readFileSync(path.resolve('extension/content.js'), 'utf-8');
    const ctx = vm.createContext({
      window: {
        location: { href: `https://claude.ai/chat/${leakedId}`, pathname: `/chat/${leakedId}`, origin: 'https://claude.ai', search: '' },
        addEventListener() {}, removeEventListener() {}, getComputedStyle: (el) => el.style || {}, postMessage() {}
      },
      document: doc,
      fetch: async (url, init = {}) => {
        if (String(url).includes('/api/claude_code/organizations/org-leak-1/user_settings')) {
          if ((init.method || 'GET').toUpperCase() === 'PUT') {
            putBody = JSON.parse(init.body);
            return { ok: true, status: 200, json: async () => ({ checksum: 'sha256:after' }) };
          }
          return {
            ok: true, status: 200,
            json: async () => ({ checksum: 'sha256:before', content: { entries: { 'ccd/dframe-store': JSON.stringify({ state: { groupByByMode: { cowork: 'none' }, customGroups: [], customGroupAssignments: {}, customGroupOrder: {} }, version: 1, updatedAt: 1 }) } } })
          };
        }
        return { ok: true, status: 200, json: async () => ([{ uuid: 'org-leak-1', capabilities: ['chat'] }]) };
      },
      chrome: {
        runtime: {
          connect: () => ({ onDisconnect: { addListener() {} } }),
          onMessage: { addListener(fn) { listenerFn = fn; } },
          sendMessage(_m, cb) { cb && cb({ ok: true }); }
        },
        storage: { local: { get(_k, cb) { cb && cb({}); }, set(_v, cb) { cb && cb(); } } }
      },
      MutationObserver: class { observe() {} disconnect() {} },
      MouseEvent: class { constructor(t, o = {}) { this.type = t; Object.assign(this, o); } },
      PointerEvent: class { constructor(t, o = {}) { this.type = t; Object.assign(this, o); } },
      KeyboardEvent: class { constructor(t, o = {}) { this.type = t; Object.assign(this, o); } },
      InputEvent: class { constructor(t, o = {}) { this.type = t; Object.assign(this, o); } },
      FocusEvent: class { constructor(t, o = {}) { this.type = t; Object.assign(this, o); } },
      console: { log() {}, warn() {}, error() {} },
      setTimeout, clearTimeout, setInterval: () => 1, clearInterval: () => {},
      Map, Set, JSON, Date, Promise, RegExp, globalThis: {}
    });
    ctx.globalThis = ctx;
    vm.runInContext(code, ctx);

    assert.strictEqual(typeof listenerFn, 'function');
    const resp = await new Promise((resolve) => {
      listenerFn({ type: 'CLEANUP_EPHEMERAL', chatUrl: `https://claude.ai/chat/${leakedId}`, fallbackGroup: true }, {}, resolve);
    });
    assert.strictEqual(resp.deleted, false, 'Must report honest deleted: false');
    assert.strictEqual(resp.grouped, true, 'Must auto-group un-deleted non-sensitive chat into Antigravity before leaving');
    assert.ok(putBody, 'Must persist Antigravity group assignment when leaked ephemeral chat could not be deleted');
  });

  await t.test('14. Live Base-UI sidebar DOM without data-testid creates Antigravity via New group… ellipsis modal cleanly when fetch is absent', async () => {
    let clickedAddProject = false;
    let modalSubmitted = false;
    const targetPath = '/chat/bui-live-1';

    const inputEl = makeDomNode({ tagName: 'INPUT', attrs: { placeholder: 'Group name', 'aria-label': 'Group name' } });
    inputEl.value = '';
    const createBtn = makeDomNode({
      tagName: 'BUTTON',
      attrs: { type: 'submit' },
      innerText: 'Create group',
      onClick: () => {
        if (!inputEl.value) return;
        modalSubmitted = true;
        if (dialogEl.parentElement) dialogEl.parentElement.removeChild(dialogEl);
        if (!agSection.parentElement) navEl.insertBefore(agSection);
        agUl.appendChild(chatRow);
      }
    });
    const dialogEl = makeDomNode({
      tagName: 'DIV',
      attrs: { role: 'dialog', 'aria-label': 'New group' },
      children: [makeDomNode({ tagName: 'H2', innerText: 'New group' }), inputEl, createBtn]
    });
    const newGroupMenuItem = makeDomNode({
      tagName: 'DIV',
      attrs: { role: 'menuitem' },
      innerText: 'New group…',
      onClick: () => {
        if (subMenu.parentElement) subMenu.parentElement.removeChild(subMenu);
        if (rowMenu.parentElement) rowMenu.parentElement.removeChild(rowMenu);
        if (!dialogEl.parentElement) bodyEl.appendChild(dialogEl);
      }
    });
    const subMenu = makeDomNode({ tagName: 'DIV', id: 'sub-bui', attrs: { role: 'menu', 'aria-label': 'Move to group', 'data-state': 'open' }, children: [newGroupMenuItem] });
    const moveOpt = makeDomNode({ tagName: 'DIV', attrs: { role: 'menuitem', 'aria-controls': 'sub-bui' }, innerText: 'Move to group' });
    const origMoveDispatch = moveOpt.dispatchEvent.bind(moveOpt);
    moveOpt.dispatchEvent = (ev) => {
      if (ev && (ev.type === 'pointermove' || ev.type === 'mouseenter' || (ev.type === 'keydown' && ev.key === 'ArrowRight'))) {
        if (!subMenu.parentElement) bodyEl.appendChild(subMenu);
      }
      return origMoveDispatch(ev);
    };
    const rowMenu = makeDomNode({
      tagName: 'DIV',
      attrs: { role: 'menu', 'aria-label': 'More options for Base UI Chat', 'data-state': 'open' },
      children: [
        makeDomNode({ tagName: 'DIV', attrs: { role: 'menuitem' }, innerText: 'Add to project', onClick: () => { clickedAddProject = true; } }),
        moveOpt
      ]
    });
    const dotsBtn = makeDomNode({
      tagName: 'BUTTON',
      attrs: { 'aria-label': 'More options for Base UI Chat', 'aria-haspopup': 'menu', 'aria-expanded': 'false' },
      onClick: () => { if (!rowMenu.parentElement) bodyEl.appendChild(rowMenu); }
    });
    const chatRow = makeDomNode({
      tagName: 'LI',
      className: 'sb-row',
      children: [makeDomNode({ tagName: 'A', href: targetPath, innerText: 'Base UI Chat' }), dotsBtn]
    });
    const agUl = makeDomNode({ tagName: 'UL', children: [] });
    const agSection = makeDomNode({ tagName: 'SECTION', attrs: { 'data-group-label': 'Antigravity' }, children: [agUl] });
    const ungroupedSection = makeDomNode({ tagName: 'SECTION', attrs: { 'data-group-label': 'Ungrouped' }, children: [makeDomNode({ tagName: 'UL', children: [chatRow] })] });
    const navEl = makeDomNode({ tagName: 'NAV', children: [ungroupedSection] });
    const bodyEl = makeDomNode({ tagName: 'BODY', children: [navEl] });
    const doc = {
      body: bodyEl,
      head: makeDomNode({ tagName: 'HEAD' }),
      getElementById: (id) => bodyEl.querySelector(`#${id}`),
      querySelector: (s) => bodyEl.querySelector(s),
      querySelectorAll: (s) => bodyEl.querySelectorAll(s),
      createElement: (tag) => makeDomNode({ tagName: tag.toUpperCase() }),
      dispatchEvent() {},
      addEventListener() {}
    };

    const { ctx, code } = loadContentVm(doc, { urlPath: targetPath });
    assert.ok(code.includes('alreadyFreshIncognito'), 'executeConsultation must preserve pre-opened /new?incognito=true when forceNewChat=true');
    const res = await ctx.ensureChatInAntigravityGroup('Antigravity');
    assert.strictEqual(clickedAddProject, false);
    assert.strictEqual(modalSubmitted, true);
    assert.strictEqual(inputEl.value, 'Antigravity');
    assert.strictEqual(res.success, true);
  });
});
