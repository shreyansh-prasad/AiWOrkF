import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import path from 'node:path';

test('LOCK-001: Claude uses native sidebar "Move to group" -> "Antigravity" (never Projects API or fake hidden drawer)', async () => {
  const code = fs.readFileSync(path.resolve('extension/content.js'), 'utf8');
  assert.strictEqual(code.includes('assignClaudeProjectViaApi'), false, 'LOCK-001: Must never reintroduce Claude Projects API');
  assert.strictEqual(code.includes('renderClaudeAntigravityDrawer'), false, 'LOCK-001: Must never reintroduce injected top fake drawer');
  assert.strictEqual(code.includes('syncClaudeAntigravityHideCss'), false, 'LOCK-001: Must never reintroduce sidebar hiding CSS');
  assert.ok(code.includes('ensureChatInAntigravityGroup') && code.includes('findRowForChatLink'), 'LOCK-001: Native grouping helpers must exist');

  let clickedProject = false;
  let clickedAntigravity = false;
  const makeEl = (tagName, opts = {}) => {
    const attrs = { ...(opts.attrs || {}) };
    const node = {
      tagName,
      id: opts.id || '',
      className: opts.className || '',
      href: opts.href || '',
      innerText: opts.innerText || '',
      textContent: opts.innerText || '',
      style: {},
      children: opts.children || [],
      parentElement: null,
      parentNode: null,
      offsetWidth: 100,
      offsetHeight: 24,
      classList: { contains: (c) => String(node.className).split(/\s+/).includes(c) },
      getClientRects: () => [{ left: 10, top: 10, width: 100, height: 24 }],
      getBoundingClientRect: () => ({ left: 10, top: 10, right: 110, bottom: 34, width: 100, height: 24 }),
      getAttribute: (k) => (k === 'id' ? node.id : (k === 'href' ? node.href : (attrs[k] ?? null))),
      setAttribute: (k, v) => { attrs[k] = String(v); },
      hasAttribute: (k) => k in attrs,
      addEventListener() {},
      removeEventListener() {},
      focus() {},
      scrollIntoView() {},
      dispatchEvent(ev) {
        if (ev?.type === 'click' && opts.onClick) opts.onClick();
        if (opts.onDispatch) opts.onDispatch(ev);
        return true;
      },
      click() { if (opts.onClick) opts.onClick(); },
      appendChild(ch) { ch.parentElement = node; ch.parentNode = node; node.children.push(ch); return ch; },
      removeChild(ch) { node.children = node.children.filter(x => x !== ch); },
      closest(sel) {
        let cur = node;
        while (cur) {
          for (const raw of sel.split(',')) {
            const s = raw.trim();
            if (s === 'li' && cur.tagName === 'LI') return cur;
            if (s === 'nav' && cur.tagName === 'NAV') return cur;
            if (s === 'body' && cur.tagName === 'BODY') return cur;
            if (s === '[role="menu"]' && cur.getAttribute('role') === 'menu') return cur;
            if (s === '[role="menuitem"]' && cur.getAttribute('role') === 'menuitem') return cur;
          }
          cur = cur.parentElement;
        }
        return null;
      },
      querySelector(s) { return node.querySelectorAll(s)[0] || null; },
      querySelectorAll(s) {
        const out = [];
        const visit = (c) => {
          for (const ch of c.children || []) {
            for (const raw of s.split(',')) {
              const t = raw.trim();
              if ((t.startsWith('#') && ch.id === t.slice(1)) ||
                  (t === 'button' && ch.tagName === 'BUTTON') ||
                  (t === 'nav' && ch.tagName === 'NAV') ||
                  (t === '[role="menu"]' && ch.getAttribute('role') === 'menu') ||
                  (t === '[role="menuitem"]' && ch.getAttribute('role') === 'menuitem') ||
                  (t.includes('a[href*') && ch.tagName === 'A' && ch.href.includes('/chat/'))) {
                out.push(ch);
                break;
              }
            }
            visit(ch);
          }
        };
        visit(node);
        return out;
      }
    };
    for (const ch of node.children) { ch.parentElement = node; ch.parentNode = node; }
    return node;
  };

  const body = makeEl('BODY');
  const agItem = makeEl('DIV', { attrs: { role: 'menuitem' }, innerText: 'Antigravity', onClick: () => { clickedAntigravity = true; } });
  const sub = makeEl('DIV', { id: 'sub-ag', attrs: { role: 'menu', 'data-state': 'open' }, children: [agItem] });
  const projItem = makeEl('DIV', { attrs: { role: 'menuitem' }, innerText: 'Add to project', onClick: () => { clickedProject = true; } });
  const moveItem = makeEl('DIV', {
    attrs: { role: 'menuitem', 'aria-controls': 'sub-ag' },
    innerText: 'Move to group',
    onClick: () => { if (!sub.parentElement) body.appendChild(sub); },
    onDispatch: (ev) => { if (ev?.type === 'pointermove' && !sub.parentElement) body.appendChild(sub); }
  });
  const menu = makeEl('DIV', { attrs: { role: 'menu', 'data-state': 'open' }, children: [projItem, moveItem] });
  const dots = makeEl('BUTTON', { attrs: { 'data-cds-icon-only': '' }, onClick: () => body.appendChild(menu) });
  const row = makeEl('LI', { children: [makeEl('DIV', { children: [makeEl('A', { href: '/chat/lock-001', innerText: 'Test' })] }), dots] });
  body.appendChild(makeEl('NAV', { children: [row] }));

  const ctx = vm.createContext({
    window: { location: { href: 'https://claude.ai/chat/lock-001', pathname: '/chat/lock-001', origin: 'https://claude.ai', search: '' }, addEventListener() {}, removeEventListener() {}, postMessage() {} },
    document: { readyState: 'complete', body, head: makeEl('HEAD'), getElementById: (id) => body.querySelector(`#${id}`), querySelector: (s) => body.querySelector(s), querySelectorAll: (s) => body.querySelectorAll(s), createElement: (t) => makeEl(t.toUpperCase()), dispatchEvent() {}, addEventListener() {} },
    chrome: { runtime: { connect: () => ({ onDisconnect: { addListener() {} } }), onMessage: { addListener() {} }, sendMessage(_m, cb) { cb && cb({ ok: true }); } }, storage: { local: { get(_k, cb) { cb && cb({}); }, set(_v, cb) { cb && cb(); }, remove(_k, cb) { cb && cb(); } } } },
    MutationObserver: class { observe() {} disconnect() {} },
    MouseEvent: class { constructor(t, o = {}) { this.type = t; Object.assign(this, o); } },
    PointerEvent: class { constructor(t, o = {}) { this.type = t; Object.assign(this, o); } },
    KeyboardEvent: class { constructor(t, o = {}) { this.type = t; Object.assign(this, o); } },
    InputEvent: class { constructor(t, o = {}) { this.type = t; Object.assign(this, o); } },
    FocusEvent: class { constructor(t, o = {}) { this.type = t; Object.assign(this, o); } },
    console: { log() {}, warn() {}, error() {} },
    setTimeout, clearTimeout, setInterval: () => 1, clearInterval: () => {},
    Map, Set, JSON, Date, Promise, RegExp, Object, Array, globalThis: {}
  });
  ctx.globalThis = ctx;
  vm.runInContext(code, ctx);

  const res = await ctx.ensureChatInAntigravityGroup('Antigravity');
  assert.strictEqual(clickedProject, false, 'LOCK-001: Must never click Add to project');
  assert.strictEqual(clickedAntigravity, true, 'LOCK-001: Must click Antigravity inside Move to group');
  assert.strictEqual(res.success, true);
  assert.strictEqual(res.method, 'existing_group_clicked');
});
