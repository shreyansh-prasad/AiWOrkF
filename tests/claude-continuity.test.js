import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { initDatabase, closeDatabase } from '../src/storage/db.js';
import { RemoteMCPServer } from '../src/mcp/remote-server.js';
import {
  normalizeClaudeConversation,
  buildGeminiContinuityPrompt,
  buildClaudeResumePayload,
  compileClaudeConversationFast,
  mergePrecompiledWithDelta
} from '../src/core/claude-continuity.js';

test('Claude Continuity Compiler preserves minute details compactly without raw fluff', async (t) => {
  await t.test('1. normalizeClaudeConversation strips invisible UI glyphs, preserves turns, deduplicates/latest artifacts, and tracks binary filenames', () => {
    const data = normalizeClaudeConversation({
      chatUrl: 'https://claude.ai/chat/1111-2222',
      title: 'Auth Refactor',
      turns: [
        { role: 'user', text: 'Use port\u200B 4199 and JWT TTL 15m.' },
        { role: 'assistant', text: 'Draft 1 ready\uE003' }
      ],
      artifacts: [
        { id: 'art-1', title: 'server.js', type: 'application/vnd.ant.code', content: 'const PORT = 4100;' },
        { id: 'art-1', title: 'server.js', type: 'application/vnd.ant.code', content: 'const PORT = 4199; // final' }
      ],
      attachmentHints: ['architecture.pdf', 'screenshot.png'],
      pendingPrompt: 'Also add rate limiting on /login'
    });

    assert.strictEqual(data.turns.length, 2);
    assert.strictEqual(data.turns[0].text, 'Use port 4199 and JWT TTL 15m.');
    assert.strictEqual(data.turns[1].text, 'Draft 1 ready');
    assert.strictEqual(data.artifacts.length, 1, 'Should keep latest version of same artifact id/title');
    assert.ok(data.artifacts[0].content.includes('PORT = 4199'));
    assert.deepStrictEqual(data.attachmentHints, ['architecture.pdf', 'screenshot.png']);
    assert.strictEqual(data.pendingPrompt, 'Also add rate limiting on /login');
  });

  await t.test('2. buildGeminiContinuityPrompt builds clean zero-injection prompt instructing lossless compression', () => {
    const prompt = buildGeminiContinuityPrompt({
      chatUrl: 'https://claude.ai/chat/1111-2222',
      title: 'Auth Refactor',
      turns: [
        { role: 'user', text: 'Set retry limit to 3 and never use Redis.' },
        { role: 'assistant', text: 'Understood, using in-memory LRU with cap 5000.' }
      ],
      artifacts: [
        { id: 'art-1', title: 'limiter.js', content: 'export const MAX_RETRIES = 3;' }
      ],
      attachmentHints: ['spec.pdf'],
      pendingPrompt: 'Wire limiter.js into POST /api/login'
    });

    assert.ok(!prompt.includes('# Constraints'), 'Must avoid meta-instruction headers that trip Gemini filters');
    assert.ok(!/[\u200B-\u200D\uFEFF]/.test(prompt), 'Must never include zero-width spaces');
    assert.ok(prompt.includes('Set retry limit to 3 and never use Redis.'));
    assert.ok(prompt.includes('limiter.js'));
    assert.ok(prompt.includes('MAX_RETRIES = 3'));
    assert.ok(prompt.includes('spec.pdf'));
    assert.ok(prompt.includes('Wire limiter.js into POST /api/login'));
  });

  await t.test('3. buildClaudeResumePayload injects inline when compact and uses .md attachment + concise prompt when large', () => {
    const small = buildClaudeResumePayload({
      compiledSummary: '## Conversation Context Brief\n- Port: 4199\n- No Redis',
      pendingPrompt: 'Finish POST /api/login',
      attachmentHints: ['diagram.png']
    });
    assert.strictEqual(small.useAttachment, false);
    assert.ok(small.inlineMessage.includes('Port: 4199'));
    assert.ok(small.inlineMessage.includes('diagram.png'));
    assert.ok(small.inlineMessage.includes('Finish POST /api/login'));

    const hugeBrief = `## Conversation Context Brief\n${'x = 42;\n'.repeat(1200)}`;
    const large = buildClaudeResumePayload({
      compiledSummary: hugeBrief,
      pendingPrompt: 'Continue from step 4'
    });
    assert.strictEqual(large.useAttachment, true);
    assert.ok(large.attachmentText.includes('## Conversation Context Brief'));
    assert.strictEqual(large.attachmentFilename, 'claude-context-brief.md');
    assert.ok(large.inlineMessage.length < 1500, 'Inline message must stay compact when attaching large context file');
    assert.ok(large.inlineMessage.includes('Continue from step 4'));
  });

  await t.test('4. POST /api/claude-continue compresses via Gemini compiler and rejects invalid error banners', async () => {
    const dbPath = `test_claude_cont_${Date.now()}.db`;
    closeDatabase();
    initDatabase(dbPath);
    let mode = 'good';
    let capturedPrompt = '';
    const srv = new RemoteMCPServer({
      port: 4161,
      compileContinuityWithGemini: async ({ prompt }) => {
        capturedPrompt = prompt;
        if (mode === 'bad') {
          return { success: true, responseText: 'Sorry, something went wrong. Please try your request again.' };
        }
        return {
          success: true,
          responseText: '## Conversation Context Brief\n- Port: 4199\n- Pending: Wire /login rate limiter'
        };
      }
    });
    await srv.start();
    try {
      const okRes = await fetch('http://127.0.0.1:4161/api/claude-continue', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          chatUrl: 'https://claude.ai/chat/abc-123',
          title: 'Login Fix',
          turns: [{ role: 'user', text: 'Use port 4199' }],
          pendingPrompt: 'Wire /login rate limiter'
        })
      });
      assert.strictEqual(okRes.status, 200);
      const okJson = await okRes.json();
      assert.strictEqual(okJson.ok, true);
      assert.ok(capturedPrompt.includes('Use port 4199'));
      assert.ok(okJson.inlineMessage.includes('Port: 4199'));
      assert.ok(okJson.inlineMessage.includes('Wire /login rate limiter'));

      mode = 'bad';
      const badRes = await fetch('http://127.0.0.1:4161/api/claude-continue', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          chatUrl: 'https://claude.ai/chat/abc-456',
          turns: [{ role: 'user', text: 'Use port 4199' }]
        })
      });
      assert.strictEqual(badRes.status, 502);
      const badJson = await badRes.json();
      assert.strictEqual(badJson.ok, false);
    } finally {
      await srv.stop();
      closeDatabase();
      for (const sfx of ['', '-wal', '-shm']) {
        if (fs.existsSync(`${dbPath}${sfx}`)) {
          try { fs.unlinkSync(`${dbPath}${sfx}`); } catch {}
        }
      }
    }
  });

  await t.test('5. extension/content.js extracts full API conversation + artifacts + pending prompt and auto-resumes backup tab', async (subT) => {
    const code = fs.readFileSync(new URL('../extension/content.js', import.meta.url), 'utf8');
    const trackedIntervals = [];
    const trackedTimeouts = [];
    subT.after(() => {
      for (const id of trackedIntervals) clearInterval(id);
      for (const id of trackedTimeouts) clearTimeout(id);
    });
    const makeEl = (tagName = 'DIV') => {
      const attrs = {};
      const children = [];
      const el = {
        tagName,
        id: '',
        style: {},
        attrs,
        children,
        disabled: false,
        innerText: '',
        textContent: '',
        setAttribute(k, v) { attrs[k] = String(v); if (k === 'id') el.id = String(v); },
        getAttribute(k) { return attrs[k] ?? null; },
        appendChild(c) { children.push(c); c.parentElement = el; return c; },
        remove() { if (el.parentElement) el.parentElement.children = el.parentElement.children.filter(x => x !== el); },
        querySelector() { return null; },
        querySelectorAll() { return []; },
        closest() { return null; },
        focus() {},
        getBoundingClientRect() { return { width: 100, height: 30, left: 0, top: 0 }; },
        dispatchEvent(ev) { if (ev?.type === 'click' && typeof el.click === 'function') el.click(); }
      };
      return el;
    };

    let sendClicked = false;
    let editorFocused = false;
    let clickSendBridgeCalls = 0;
    let inlinePasteBridgeCalls = 0;
    let precompileCalls = 0;
    let attachedFile = null;
    let stagedResume = null;
    const editorEl = makeEl('DIV');
    editorEl.setAttribute('contenteditable', 'true');
    editorEl.focus = () => { editorFocused = true; };
    const sendBtn = makeEl('BUTTON');
    sendBtn.setAttribute('aria-label', 'Send message');
    sendBtn.click = () => { sendClicked = true; editorEl.innerText = ''; };

    const bodyEl = makeEl('BODY');
    bodyEl.querySelector = (sel) => {
      if (sel.includes('ProseMirror') || sel.includes('contenteditable') || sel.includes('textarea')) return editorEl;
      if (sel.includes('Send')) return sendBtn;
      return null;
    };
    const doc = {
      readyState: 'complete',
      title: 'Token Recovery - Claude',
      body: bodyEl,
      head: makeEl('HEAD'),
      getElementById: (id) => bodyEl.children.find(c => c.id === id) || null,
      querySelector: (sel) => bodyEl.querySelector(sel),
      querySelectorAll: () => [],
      createElement: (t) => makeEl(t.toUpperCase()),
      execCommand: () => false,
      addEventListener() {},
      dispatchEvent() {}
    };

    let postedNav = '';
    const winListeners = [];
    const winObj = {
      location: { href: 'https://claude.ai/chat/aaaa1111-bbbb-cccc-dddd-eeee22223333', origin: 'https://claude.ai', pathname: '/chat/aaaa1111-bbbb-cccc-dddd-eeee22223333' },
      addEventListener(type, fn) { winListeners.push({ type, fn }); },
      postMessage() {},
      getComputedStyle: () => ({ display: 'block', visibility: 'visible', opacity: '1' })
    };
    const ctx = vm.createContext({
      window: winObj,
      document: doc,
      Element: class {},
      FocusEvent: class { constructor(t, o = {}) { this.type = t; Object.assign(this, o); } },
      InputEvent: class { constructor(t, o = {}) { this.type = t; Object.assign(this, o); } },
      KeyboardEvent: class { constructor(t, o = {}) { this.type = t; Object.assign(this, o); } },
      MouseEvent: class { constructor(t, o = {}) { this.type = t; Object.assign(this, o); } },
      PointerEvent: class { constructor(t, o = {}) { this.type = t; Object.assign(this, o); } },
      Event: class { constructor(t, o = {}) { this.type = t; Object.assign(this, o); } },
      MutationObserver: class { observe() {} disconnect() {} },
      fetch: async (url) => {
        if (String(url).includes('/api/organizations/org-1/chat_conversations/')) {
          return {
            ok: true,
            json: async () => ({
              name: 'Token Recovery',
              current_leaf_message_uuid: 'm3',
              chat_messages: [
                { uuid: 'm1', sender: 'human', text: 'Use port 4199', files: [{ file_name: 'design.png' }] },
                {
                  uuid: 'm2',
                  parent_message_uuid: 'm1',
                  sender: 'assistant',
                  content: [
                    { type: 'text', text: 'Created config.' },
                    { type: 'tool_use', name: 'artifacts', input: { id: 'cfg', title: 'cfg.js', type: 'application/vnd.ant.code', content: 'export const P = 4199;' } }
                  ]
                },
                { uuid: 'm3', parent_message_uuid: 'm2', sender: 'human', text: 'Why did turn 3 hit limit?' }
              ]
            })
          };
        }
        return { ok: true, json: async () => [{ uuid: 'org-1', capabilities: ['chat'] }] };
      },
      chrome: {
        runtime: {
          connect: () => ({ onDisconnect: { addListener() {} } }),
          onMessage: { addListener() {} },
          sendMessage: (msg, cb) => {
            if (msg.type === 'PRECOMPILE_PERSONAL_CLAUDE') {
              precompileCalls++;
              return cb && cb({ ok: true });
            }
            if (msg.type === 'CHECK_IS_WORKER_TAB') return cb({ ok: true, isWorkerTab: false });
            if (msg.type === 'CONSUME_PERSONAL_CLAUDE_RESUME') {
              if (msg.clearOnly) {
                stagedResume = null;
                return cb({ ok: true });
              }
              if (msg.peek) return cb({ ok: true, resume: stagedResume });
              const r = stagedResume;
              stagedResume = null;
              return cb({ ok: true, resume: r });
            }
            if (msg.type === 'EXECUTE_MAIN_WORLD_ATTACH' && msg.mode === 'file') {
              attachedFile = msg.filename;
              return cb({ ok: true });
            }
            if (msg.type === 'EXECUTE_MAIN_WORLD_ATTACH' && msg.mode === 'inline_paste') {
              inlinePasteBridgeCalls++;
              return cb({ ok: true });
            }
            if (msg.type === 'EXECUTE_MAIN_WORLD_ATTACH' && msg.mode === 'click_send') {
              clickSendBridgeCalls++;
              return cb({ ok: true });
            }
            cb && cb({ ok: true });
          }
        },
        storage: { local: { get(_k, cb) { cb && cb({}); }, set(_v, cb) { cb && cb(); } } }
      },
      console: { log() {}, warn() {}, error() {} },
      setTimeout: (fn, ms) => {
        const id = setTimeout(fn, ms);
        trackedTimeouts.push(id);
        return id;
      },
      clearTimeout,
      setInterval: (fn, ms) => {
        const id = setInterval(fn, ms);
        trackedIntervals.push(id);
        return id;
      },
      clearInterval,
      globalThis: {}
    });
    ctx.globalThis = ctx;
    vm.runInContext(code, ctx);

    const extracted = await ctx.extractClaudeConversationData();
    assert.strictEqual(extracted.title, 'Token Recovery');
    assert.strictEqual(extracted.turns.length, 2, 'Tail unanswered user prompt moves into pendingPrompt');
    assert.strictEqual(extracted.pendingPrompt, 'Why did turn 3 hit limit?');
    assert.strictEqual(extracted.artifacts.length, 1);
    assert.ok(extracted.artifacts[0].content.includes('4199'));
    assert.deepStrictEqual(Array.from(extracted.attachmentHints), ['design.png']);

    stagedResume = {
      inlineMessage: '## Brief\nPort 4199',
      attachmentText: '## Huge File\n...',
      attachmentFilename: 'claude-context-brief.md',
      useAttachment: true,
      autoSend: false,
      switchedTo: 'backup-acct'
    };
    const applied = await ctx.checkAndApplyPersonalClaudeResume();
    assert.strictEqual(applied, true);
    assert.strictEqual(attachedFile, 'claude-context-brief.md');
    assert.ok(inlinePasteBridgeCalls >= 1, 'Must paste context via MAIN-world ProseMirror handler');
    assert.strictEqual(stagedResume, null, 'Must clear staged resume only after confirming editor text');
    assert.strictEqual(editorFocused, true, 'Must focus chat input so user can press Enter directly');
    assert.strictEqual(sendClicked, false, 'Must NOT press Enter/Send automatically when shifting context');
    assert.strictEqual(clickSendBridgeCalls, 0, 'Must NOT dispatch click_send bridge automatically');

    const msgHandler = winListeners.find(l => l.type === 'message')?.fn;
    if (msgHandler) msgHandler({ source: winObj, data: { source: 'cc-fetch-interceptor', type: 'cc:stream_done', payload: {} } });
    assert.strictEqual(precompileCalls, 0, 'Must NEVER trigger Gemini precompile automatically without user clicking');
    void postedNav;
  });

  await t.test('6. extension/handoff-ui.js renders Continue in Next Account pill and auto-shows limit banner on personal chat', async (subT6) => {
    const uiCode = fs.readFileSync(new URL('../extension/handoff-ui.js', import.meta.url), 'utf8');
    const uiTimeouts = [];
    subT6.after(() => {
      for (const id of uiTimeouts) clearTimeout(id);
    });
    const nodesById = new Map();
    const makeNode = (tagName = 'DIV') => {
      const attrs = new Map();
      const n = {
        tagName,
        id: '',
        style: {},
        children: [],
        textContent: '',
        setAttribute(k, v) { attrs.set(k, String(v)); },
        getAttribute(k) { return attrs.has(k) ? attrs.get(k) : null; },
        appendChild(c) {
          n.children.push(c);
          c.parentElement = n;
          if (c.id) nodesById.set(c.id, c);
          return c;
        },
        remove() {
          if (n.id) nodesById.delete(n.id);
          if (n.parentElement) n.parentElement.children = n.parentElement.children.filter(x => x !== n);
        }
      };
      return n;
    };
    const htmlEl = makeNode('HTML');
    const headEl = makeNode('HEAD');
    const bodyEl = makeNode('BODY');
    bodyEl.parentElement = htmlEl;
    const brandLink = {
      textContent: 'Claude',
      getAttribute: () => 'Claude',
      getBoundingClientRect: () => ({ top: 16, left: 18, right: 86, width: 68, height: 24 })
    };
    const doc = {
      documentElement: htmlEl,
      head: headEl,
      body: bodyEl,
      querySelectorAll: (sel) => (sel.includes('a[href="/"]') ? [brandLink] : []),
      createElement: (t) => {
        const el = makeNode(t.toUpperCase());
        let _id = '';
        Object.defineProperty(el, 'id', {
          get: () => _id,
          set: (v) => { _id = v; if (v) nodesById.set(v, el); }
        });
        return el;
      },
      getElementById: (id) => nodesById.get(id) || null
    };
    // Seed a stale pill from an older extension version + transparent body over light html surface
    const staleOldPill = doc.createElement('button');
    staleOldPill.id = 'ag-send-handoff-pill';
    bodyEl.appendChild(staleOldPill);

    let contClicked = false;
    const ctx = vm.createContext({
      document: doc,
      window: {
        location: { href: 'https://claude.ai/chat/pers-123' },
        addEventListener() {},
        getComputedStyle: (el) => ({
          backgroundColor: el === htmlEl ? 'rgb(250, 249, 245)' : 'rgba(0, 0, 0, 0)'
        })
      },
      chrome: {
        runtime: {
          sendMessage(msg, cb) {
            if (msg.type === 'CHECK_IS_WORKER_TAB') return cb({ ok: true, isWorkerTab: false });
            cb({});
          }
        }
      },
      setTimeout: (fn, ms) => {
        const id = setTimeout(fn, ms);
        uiTimeouts.push(id);
        return id;
      },
      clearTimeout, setInterval: () => 1, clearInterval: () => {},
      globalThis: {}
    });
    ctx.globalThis = ctx;
    vm.runInContext(uiCode, ctx);

    ctx.__agHandoffUI.ensureReverseHandoffWidgetMounted({
      provider: 'claude',
      extractTranscriptFn: () => ({ chatUrl: 'https://claude.ai/chat/pers-123', transcript: [] }),
      onContinueInNextAccount: async () => { contClicked = true; return { ok: true }; },
      detectLimitFn: () => ({ rateLimited: true, message: 'hit your limit' })
    });
    await new Promise(r => setTimeout(r, 25));

    const sendPill = doc.getElementById('ag-send-handoff-pill');
    const contPill = doc.getElementById('ag-continue-account-pill');
    const island = doc.getElementById('ag-dynamic-island');
    const styleEl = doc.getElementById('ag-liquid-glass-css');
    assert.ok(sendPill && sendPill !== staleOldPill, 'Upgrades stale pre-reload pill cleanly');
    assert.ok(contPill, 'Mounts Continue in Next Account circle');
    assert.strictEqual(island?.style?.left, '96px', 'Must position dock to the right of top-left Claude wordmark');
    assert.strictEqual(contPill.getAttribute('data-theme'), 'light', 'Must ignore transparent body rgba(0,0,0,0) and detect light surface');
    assert.ok(styleEl && !/backdrop-filter\s*:\s*blur/i.test(styleEl.textContent), 'Optical Liquid Glass must not use CSS blur');
    assert.ok(!styleEl.textContent.includes('#10b981') && !styleEl.textContent.includes('16, 185, 129'), 'Buttons must stay simple monochrome black without green accent');

    ctx.__agHandoffUI.ensureReverseHandoffWidgetMounted({
      provider: 'claude',
      extractTranscriptFn: () => ({ chatUrl: 'https://claude.ai/chat/pers-123', transcript: [] }),
      onContinueInNextAccount: async () => { contClicked = true; return { ok: true }; },
      detectLimitFn: () => ({ rateLimited: true, message: 'hit your limit' })
    });
    const bannerBtn = doc.getElementById('ag-limit-banner-btn');
    assert.ok(bannerBtn, 'Shows limit banner automatically when limit error detected on personal chat');
    await bannerBtn.onclick();
    assert.strictEqual(contClicked, true);
  });

  await t.test('7. compileClaudeConversationFast, mergePrecompiledWithDelta, and /api/claude-precompile -> instant /api/claude-continue finish in <100ms', async () => {
    const conv = {
      chatUrl: 'https://claude.ai/chat/fast-777',
      title: 'Fast Failover',
      turns: [
        { role: 'user', text: 'Hey Claude, hope you are doing great! Use port 4321 and PostgreSQL.' },
        { role: 'assistant', text: 'Sure thing! Happy to help! Configured port 4321 with PostgreSQL.' },
        { role: 'user', text: 'Also set maxRetries=4 and never use MySQL.' },
        { role: 'assistant', text: 'Done: maxRetries=4, PostgreSQL only.' },
        { role: 'user', text: 'What about TLS?' },
        { role: 'assistant', text: 'Enabled TLS 1.3 via /etc/certs/app.pem.' }
      ],
      artifacts: [{ id: 'db', title: 'db.js', content: 'export const PORT = 4321;' }],
      pendingPrompt: 'Wire /healthz endpoint'
    };

    const t0 = Date.now();
    const fastSummary = compileClaudeConversationFast(conv);
    const fastMs = Date.now() - t0;
    assert.ok(fastMs < 100, `Fast compactor must finish locally in <100ms (got ${fastMs}ms)`);
    assert.ok(fastSummary.includes('4321') && fastSummary.includes('maxRetries=4') && fastSummary.includes('db.js'));

    const merged = mergePrecompiledWithDelta({
      cachedEntry: {
        compiledSummary: '## Conversation Context Brief\n- Port 4321, PostgreSQL',
        throughTurnCount: 4
      },
      conversation: conv
    });
    assert.ok(merged.includes('Port 4321, PostgreSQL'));
    assert.ok(merged.includes('TLS 1.3') && merged.includes('/etc/certs/app.pem'), 'Delta merge must include new turns since precompile');

    const dbPath = `test_claude_fast_${Date.now()}.db`;
    closeDatabase();
    initDatabase(dbPath);
    let geminiCalls = 0;
    const srv = new RemoteMCPServer({
      port: 4162,
      compileContinuityWithGemini: async () => {
        geminiCalls++;
        return {
          success: true,
          responseText: '## Conversation Context Brief\n- Port: 4321\n- DB: PostgreSQL\n- maxRetries: 4'
        };
      }
    });
    await srv.start();
    try {
      const preRes = await fetch('http://127.0.0.1:4162/api/claude-precompile', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...conv, turns: conv.turns.slice(0, 4) })
      });
      assert.strictEqual(preRes.status, 200);
      assert.strictEqual(geminiCalls, 1);

      const tInstantStart = Date.now();
      const instRes = await fetch('http://127.0.0.1:4162/api/claude-continue', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...conv, instant: true })
      });
      const instMs = Date.now() - tInstantStart;
      assert.strictEqual(instRes.status, 200);
      const instJson = await instRes.json();
      assert.strictEqual(instJson.ok, true);
      assert.strictEqual(instJson.source, 'cache+delta');
      assert.strictEqual(geminiCalls, 1, 'Instant mode must NOT block waiting for Gemini again');
      assert.ok(instMs < 500, `Instant endpoint must return immediately (got ${instMs}ms)`);
      assert.ok(instJson.inlineMessage.includes('TLS 1.3'));
      assert.ok(instJson.inlineMessage.includes('Wire /healthz endpoint'));
    } finally {
      await srv.stop();
      closeDatabase();
      for (const sfx of ['', '-wal', '-shm']) {
        if (fs.existsSync(`${dbPath}${sfx}`)) {
          try { fs.unlinkSync(`${dbPath}${sfx}`); } catch {}
        }
      }
    }
  });

  await t.test('8. triggerPersonalClaudeAccountContinuation refuses unverified same-account switch, recovers timeout via SUMMARY, and warns on /new if orgId matches', async (subT8) => {
    const code = fs.readFileSync(new URL('../extension/content.js', import.meta.url), 'utf8');
    const trackedIntervals = [];
    const trackedTimeouts = [];
    subT8.after(() => {
      for (const id of trackedIntervals) clearInterval(id);
      for (const id of trackedTimeouts) clearTimeout(id);
    });

    const createHarness = ({ postMessageImpl, initialCookie = 'lastActiveOrg=org-a', url = 'https://claude.ai/chat/aaaa1111-bbbb-cccc-dddd-eeee22229999' }) => {
      let stagedResume = null;
      let navigatedTo = null;
      let clipboardText = '';
      let toastShown = null;
      const winListeners = [];
      const editorEl = {
        tagName: 'DIV',
        innerText: '',
        textContent: '',
        style: {},
        focus() {},
        setAttribute() {},
        getAttribute: () => null,
        querySelector: () => null,
        querySelectorAll: () => [],
        closest: () => null,
        getBoundingClientRect: () => ({ width: 100, height: 30, left: 0, top: 0 })
      };
      const winObj = {
        location: {
          href: url,
          origin: 'https://claude.ai',
          pathname: new URL(url).pathname,
          replace(nextUrl) { navigatedTo = nextUrl; }
        },
        addEventListener(type, fn) { winListeners.push({ type, fn }); },
        postMessage(msg, origin) { postMessageImpl(msg, origin, winObj, winListeners); },
        getComputedStyle: () => ({ display: 'block', visibility: 'visible', opacity: '1' })
      };
      const doc = {
        readyState: 'complete',
        title: 'Switch Test - Claude',
        cookie: initialCookie,
        body: {
          innerText: '',
          querySelector: (sel) => sel.includes('contenteditable') || sel.includes('ProseMirror') ? editorEl : null,
          querySelectorAll: () => [],
          appendChild() {}
        },
        querySelector: (sel) => sel.includes('contenteditable') || sel.includes('ProseMirror') ? editorEl : null,
        querySelectorAll: () => [],
        createElement: () => ({ style: {}, setAttribute() {}, getAttribute: () => null, appendChild() {}, remove() {} }),
        getElementById: () => null,
        execCommand: () => false,
        addEventListener() {},
        dispatchEvent() {}
      };
      const ctx = vm.createContext({
        window: winObj,
        document: doc,
        navigator: { clipboard: { async writeText(txt) { clipboardText = txt; } } },
        Element: class {},
        FocusEvent: class { constructor(t, o = {}) { this.type = t; Object.assign(this, o); } },
        InputEvent: class { constructor(t, o = {}) { this.type = t; Object.assign(this, o); } },
        KeyboardEvent: class { constructor(t, o = {}) { this.type = t; Object.assign(this, o); } },
        MouseEvent: class { constructor(t, o = {}) { this.type = t; Object.assign(this, o); } },
        PointerEvent: class { constructor(t, o = {}) { this.type = t; Object.assign(this, o); } },
        Event: class { constructor(t, o = {}) { this.type = t; Object.assign(this, o); } },
        MutationObserver: class { observe() {} disconnect() {} },
        fetch: async (u) => {
          if (String(u).includes('/chat_conversations/')) {
            return {
              ok: true,
              json: async () => ({
                name: 'Switch Test',
                chat_messages: [
                  { uuid: 'm1', sender: 'human', text: 'Remember token port 4199' },
                  { uuid: 'm2', sender: 'assistant', text: 'Got it: 4199' }
                ]
              })
            };
          }
          return { ok: true, json: async () => [{ uuid: 'org-a', capabilities: ['chat'] }] };
        },
        chrome: {
          runtime: {
            connect: () => ({ onDisconnect: { addListener() {} } }),
            onMessage: { addListener() {} },
            sendMessage(msg, cb) {
              if (msg.type === 'CHECK_IS_WORKER_TAB') return cb({ ok: true, isWorkerTab: false });
              if (msg.type === 'START_CLAUDE_ACCOUNT_CONTINUATION') {
                return cb({ ok: true, inlineMessage: '## Brief\nPort 4199', resumePrompt: '## Brief\nPort 4199', source: 'instant_local' });
              }
              if (msg.type === 'STAGE_PERSONAL_CLAUDE_RESUME') {
                stagedResume = { ...msg.resume };
                return cb({ ok: true });
              }
              if (msg.type === 'CONSUME_PERSONAL_CLAUDE_RESUME') {
                if (msg.clearOnly) { stagedResume = null; return cb({ ok: true }); }
                if (msg.peek) return cb({ ok: true, resume: stagedResume });
                const r = stagedResume; stagedResume = null;
                return cb({ ok: true, resume: r });
              }
              if (msg.type === 'EXECUTE_MAIN_WORLD_ATTACH') {
                if (msg.mode === 'inline_paste') editorEl.innerText = msg.text;
                return cb({ ok: true });
              }
              cb({ ok: true });
            }
          },
          storage: { local: { get(_k, cb) { cb && cb({}); }, set(_v, cb) { cb && cb(); } } }
        },
        console: { log() {}, warn() {}, error() {} },
        setTimeout: (fn, ms) => { const id = setTimeout(fn, ms); trackedTimeouts.push(id); return id; },
        clearTimeout,
        setInterval: (fn, ms) => { const id = setInterval(fn, ms); trackedIntervals.push(id); return id; },
        clearInterval,
        globalThis: {}
      });
      ctx.globalThis = ctx;
      ctx.__agHandoffUI = {
        ensureReverseHandoffWidgetMounted() {},
        buildOrderedTranscript: (items) => items.map(({ role, text }) => ({ role, text })),
        showToast(msg, isErr) { toastShown = { msg, isErr: Boolean(isErr) }; }
      };
      vm.runInContext(code, ctx);
      return {
        ctx,
        getState: () => ({ stagedResume, navigatedTo, clipboardText, toastShown }),
        setStaged: (r) => { stagedResume = r; }
      };
    };

    // Case A: ClaudeSwitch lies with switched:true while fingerprint did NOT change -> MUST refuse navigation & copy brief!
    const hSameFp = createHarness({
      postMessageImpl(msg, _origin, winObj, winListeners) {
        if (msg?.type !== 'CS_BRAIN_REQUEST') return;
        const listener = winListeners.find(l => l.type === 'message')?.fn;
        setImmediate(() => listener({
          source: winObj,
          origin: 'https://claude.ai',
          data: {
            source: 'claudeswitch',
            type: 'CS_BRAIN_RESPONSE',
            requestId: msg.requestId,
            payload: { ok: true, switched: true, label: 'Main', beforeFingerprint: 'aaaa1111', afterFingerprint: 'aaaa1111' }
          }
        }));
      }
    });
    const resSameFp = await hSameFp.ctx.triggerPersonalClaudeAccountContinuation();
    assert.strictEqual(resSameFp.ok, false, 'Must reject unverified same-fingerprint rotation');
    assert.strictEqual(hSameFp.getState().navigatedTo, null, 'Must NOT navigate away when account did not change');
    assert.strictEqual(hSameFp.getState().stagedResume, null, 'Must clear staged resume on failed switch so reload does not redirect');
    assert.ok(hSameFp.getState().clipboardText.includes('4199'), 'Must copy brief fallback to clipboard');

    // Case B: Verified switch with different fingerprint stages beforeOrgId/fingerprints and navigates cleanly
    const seenActions = [];
    const hGood = createHarness({
      postMessageImpl(msg, _origin, winObj, winListeners) {
        if (msg?.type !== 'CS_BRAIN_REQUEST') return;
        seenActions.push(msg.action);
        const listener = winListeners.find(l => l.type === 'message')?.fn;
        setImmediate(() => listener({
          source: winObj,
          origin: 'https://claude.ai',
          data: {
            source: 'claudeswitch',
            type: 'CS_BRAIN_RESPONSE',
            requestId: msg.requestId,
            payload: {
              ok: true,
              switched: true,
              label: 'Durden',
              beforeFingerprint: 'aaaa1111',
              afterFingerprint: 'bbbb2222',
              beforeOrgId: 'org-a',
              afterOrgId: 'org-b'
            }
          }
        }));
      }
    });
    const resGood = await hGood.ctx.triggerPersonalClaudeAccountContinuation();
    assert.strictEqual(resGood.ok, true);
    assert.strictEqual(resGood.switchedTo, 'Durden');
    assert.strictEqual(hGood.getState().navigatedTo, 'https://claude.ai/new');
    assert.strictEqual(hGood.getState().stagedResume.beforeOrgId, 'org-a');
    assert.strictEqual(hGood.getState().stagedResume.afterFingerprint, 'bbbb2222');
    assert.deepStrictEqual(seenActions, ['ROTATE']);

    // Case C: On /new, if orgId matches beforeOrgId, context is STILL pasted AND user receives a warning toast
    const hWarn = createHarness({
      url: 'https://claude.ai/new',
      initialCookie: 'lastActiveOrg=org-a',
      postMessageImpl() {}
    });
    await new Promise(r => setImmediate(r)); // Let initial load-time resume check settle
    hWarn.setStaged({
      inlineMessage: '## Brief\nPort 4199',
      beforeOrgId: 'org-a',
      switchedTo: 'Durden',
      autoSend: false
    });
    const applied = await hWarn.ctx.checkAndApplyPersonalClaudeResume();
    assert.strictEqual(applied, true, 'Must still paste context so user never loses work');
    assert.strictEqual(hWarn.getState().toastShown?.isErr, true, 'Must warn when /new landed back on the same orgId');
    assert.ok(/same account/i.test(hWarn.getState().toastShown?.msg || ''));

    // Case D: If ROTATE times out, recover via single SUMMARY check (never start a second blind ROTATE)
    const timeoutActions = [];
    let lastRotateReqId = '';
    const hTimeout = createHarness({
      postMessageImpl(msg, _origin, winObj, winListeners) {
        if (msg?.type !== 'CS_BRAIN_REQUEST') return;
        timeoutActions.push(msg.action);
        if (msg.action === 'ROTATE') {
          lastRotateReqId = msg.requestId;
          return; // Simulate slow SW / lost reply triggering timeout
        }
        if (msg.action === 'SUMMARY') {
          const listener = winListeners.find(l => l.type === 'message')?.fn;
          setImmediate(() => listener({
            source: winObj,
            origin: 'https://claude.ai',
            data: {
              source: 'claudeswitch',
              type: 'CS_BRAIN_RESPONSE',
              requestId: msg.requestId,
              payload: {
                ok: true,
                lastRotation: {
                  requestId: lastRotateReqId,
                  ok: true,
                  switched: true,
                  label: 'tkd',
                  beforeFingerprint: 'aaaa1111',
                  afterFingerprint: 'cccc3333',
                  beforeOrgId: 'org-a',
                  afterOrgId: 'org-c'
                }
              }
            }
          }));
        }
      }
    });
    // Override setTimeout only for the 12000ms rotation wait so the test runs in milliseconds
    hTimeout.ctx.setTimeout = (fn, ms) => {
      const id = setTimeout(fn, ms >= 10000 ? 15 : ms);
      trackedTimeouts.push(id);
      return id;
    };
    const resRecovered = await hTimeout.ctx.triggerPersonalClaudeAccountContinuation();
    assert.strictEqual(resRecovered.ok, true, 'Must recover verified late rotation via SUMMARY');
    assert.strictEqual(resRecovered.switchedTo, 'tkd');
    assert.deepStrictEqual(timeoutActions, ['ROTATE', 'SUMMARY'], 'Must NEVER fire a second ROTATE on timeout');
  });

  await t.test('9. Personal continuation prefers inline paste over flaky file upload, detects failed uploads & React wipes, and never fakes Context ready', async (subT9) => {
    const code = fs.readFileSync(new URL('../extension/content.js', import.meta.url), 'utf8');
    const bgCode = fs.readFileSync(new URL('../extension/background.js', import.meta.url), 'utf8');
    const trackedIntervals = [];
    const trackedTimeouts = [];
    subT9.after(() => {
      for (const id of trackedIntervals) clearInterval(id);
      for (const id of trackedTimeouts) clearTimeout(id);
    });

    // Check background.js hardening directly
    assert.ok(!bgCode.includes("fileInput.dispatchEvent(new Event('input', { bubbles: true }));"), 'Must NOT double-fire input after change on file upload');
    assert.ok(bgCode.includes("method: 'inline_fragment_unverified'") || bgCode.includes('pmViewDesc'), 'Must use ProseMirror view API or mark raw DOM fragment unverified');

    const makeHarness = ({ url, apiResp, attachBehavior, bodyText = '', hasPastedChip = false }) => {
      let stagedResume = null;
      let clipboardText = '';
      let toastShown = null;
      let pasteCalls = 0;
      let fileCalls = 0;
      const editorEl = {
        tagName: 'DIV',
        innerText: '',
        textContent: '',
        style: {},
        focus() {},
        setAttribute() {},
        getAttribute: () => null,
        querySelector: () => null,
        querySelectorAll: () => [],
        closest: () => ({
          querySelector: (sel) => (hasPastedChip && /attachment|thumbnail|pasted|remove/i.test(sel) ? { textContent: 'PASTED' } : null),
          querySelectorAll: () => (hasPastedChip ? [{ textContent: 'PASTED', getAttribute: () => 'PASTED' }] : [])
        }),
        getBoundingClientRect: () => ({ width: 100, height: 30, left: 0, top: 0 })
      };
      const doc = {
        readyState: 'complete',
        title: 'Upload Test - Claude',
        cookie: 'lastActiveOrg=org-b',
        body: {
          innerText: bodyText,
          querySelector: (sel) => (sel.includes('ProseMirror') || sel.includes('contenteditable') ? editorEl : null),
          querySelectorAll: () => [],
          appendChild() {}
        },
        querySelector: (sel) => (sel.includes('ProseMirror') || sel.includes('contenteditable') ? editorEl : null),
        querySelectorAll: () => [],
        createElement: () => ({ style: {}, setAttribute() {}, getAttribute: () => null, appendChild() {}, remove() {} }),
        getElementById: () => null,
        execCommand: () => false,
        addEventListener() {},
        dispatchEvent() {}
      };
      const winListeners = [];
      const winObj = {
        location: {
          href: url,
          origin: 'https://claude.ai',
          pathname: new URL(url).pathname,
          replace() {}
        },
        addEventListener(type, fn) { winListeners.push({ type, fn }); },
        postMessage(msg) {
          if (msg?.type === 'CS_BRAIN_REQUEST') {
            const listener = winListeners.find(l => l.type === 'message')?.fn;
            setImmediate(() => listener({
              source: winObj,
              origin: 'https://claude.ai',
              data: {
                source: 'claudeswitch',
                type: 'CS_BRAIN_RESPONSE',
                requestId: msg.requestId,
                payload: { ok: true, switched: true, label: 'Main', beforeFingerprint: '1111aaaa', afterFingerprint: '2222bbbb', beforeOrgId: 'org-a', afterOrgId: 'org-b' }
              }
            }));
          }
        },
        getComputedStyle: () => ({ display: 'block', visibility: 'visible', opacity: '1' })
      };
      const ctx = vm.createContext({
        window: winObj,
        document: doc,
        navigator: { clipboard: { async writeText(txt) { clipboardText = txt; } } },
        Element: class {},
        FocusEvent: class { constructor(t, o = {}) { this.type = t; Object.assign(this, o); } },
        InputEvent: class { constructor(t, o = {}) { this.type = t; Object.assign(this, o); } },
        KeyboardEvent: class { constructor(t, o = {}) { this.type = t; Object.assign(this, o); } },
        MouseEvent: class { constructor(t, o = {}) { this.type = t; Object.assign(this, o); } },
        PointerEvent: class { constructor(t, o = {}) { this.type = t; Object.assign(this, o); } },
        Event: class { constructor(t, o = {}) { this.type = t; Object.assign(this, o); } },
        MutationObserver: class { observe() {} disconnect() {} },
        fetch: async (u) => {
          if (String(u).includes('/chat_conversations/')) {
            return {
              ok: true,
              json: async () => ({
                name: 'Large Brief',
                chat_messages: [
                  { uuid: 'm1', sender: 'human', text: 'Keep all details ' + 'x'.repeat(200) },
                  { uuid: 'm2', sender: 'assistant', text: 'Detailed state ' + 'y'.repeat(200) }
                ]
              })
            };
          }
          return { ok: true, json: async () => [{ uuid: 'org-b', capabilities: ['chat'] }] };
        },
        chrome: {
          runtime: {
            connect: () => ({ onDisconnect: { addListener() {} } }),
            onMessage: { addListener() {} },
            sendMessage(msg, cb) {
              if (msg.type === 'CHECK_IS_WORKER_TAB') return cb({ ok: true, isWorkerTab: false });
              if (msg.type === 'START_CLAUDE_ACCOUNT_CONTINUATION') return cb(apiResp);
              if (msg.type === 'STAGE_PERSONAL_CLAUDE_RESUME') { stagedResume = { ...msg.resume }; return cb({ ok: true }); }
              if (msg.type === 'CONSUME_PERSONAL_CLAUDE_RESUME') {
                if (msg.clearOnly) { stagedResume = null; return cb({ ok: true }); }
                if (msg.peek) return cb({ ok: true, resume: stagedResume });
                const r = stagedResume; stagedResume = null; return cb({ ok: true, resume: r });
              }
              if (msg.type === 'EXECUTE_MAIN_WORLD_ATTACH') {
                if (msg.mode === 'file') fileCalls++;
                if (msg.mode === 'inline_paste') pasteCalls++;
                return cb(attachBehavior(msg, editorEl, doc, pasteCalls, fileCalls));
              }
              cb({ ok: true });
            }
          },
          storage: { local: { get(_k, cb) { cb && cb({}); }, set(_v, cb) { cb && cb(); } } }
        },
        console: { log() {}, warn() {}, error() {} },
        setTimeout: (fn, ms) => { const id = setTimeout(fn, Math.min(ms, 20)); trackedTimeouts.push(id); return id; },
        clearTimeout,
        setInterval: (fn, ms) => { const id = setInterval(fn, ms); trackedIntervals.push(id); return id; },
        clearInterval,
        globalThis: {}
      });
      ctx.globalThis = ctx;
      ctx.__agHandoffUI = {
        ensureReverseHandoffWidgetMounted() {},
        buildOrderedTranscript: (items) => items.map(({ role, text }) => ({ role, text })),
        showToast(msg, isErr) { toastShown = { msg, isErr: Boolean(isErr) }; }
      };
      vm.runInContext(code, ctx);
      return {
        ctx,
        setStaged: (r) => { stagedResume = r; },
        getState: () => ({ stagedResume, clipboardText, toastShown, pasteCalls, fileCalls, editorText: editorEl.innerText })
      };
    };

    // Case A: 10KB resumePrompt with useAttachment:true must be staged inline (useAttachment:false) with resumePrompt saved
    const bigBrief = '## Conversation Context Brief\n' + 'PORT=4199 detail line.\n'.repeat(400);
    const hStage = makeHarness({
      url: 'https://claude.ai/chat/aaaa1111-bbbb-cccc-dddd-eeee22228888',
      apiResp: {
        ok: true,
        useAttachment: true,
        inlineMessage: 'Read attached claude-context-brief.md',
        attachmentText: bigBrief,
        attachmentFilename: 'claude-context-brief.md',
        resumePrompt: bigBrief
      },
      attachBehavior: () => ({ ok: true })
    });
    const stageRes = await hStage.ctx.triggerPersonalClaudeAccountContinuation();
    assert.strictEqual(stageRes.ok, true);
    assert.strictEqual(hStage.getState().stagedResume.useAttachment, false, 'Must prefer inline paste over flaky file upload for <=100K briefs');
    assert.strictEqual(hStage.getState().stagedResume.inlineMessage, bigBrief, 'Must stage full brief inline');
    assert.strictEqual(hStage.getState().stagedResume.resumePrompt, bigBrief, 'Must preserve resumePrompt for clipboard/fallback');

    // Case B: Legacy useAttachment:true whose upload fails ("One or more file uploads have failed") falls back to pasting full brief inline
    const hUploadFail = makeHarness({
      url: 'https://claude.ai/new',
      apiResp: {},
      attachBehavior: (msg, ed, d) => {
        if (msg.mode === 'file') {
          d.body.innerText = 'One or more file uploads have failed. Try again.';
          return { ok: true, method: 'file_input' };
        }
        ed.innerText = msg.text;
        return { ok: true, method: 'inline_paste', edLen: msg.text.length };
      }
    });
    await new Promise(r => setImmediate(r));
    hUploadFail.setStaged({
      useAttachment: true,
      inlineMessage: 'Read attached file',
      attachmentText: 'FULL BRIEF PORT 4199',
      resumePrompt: 'FULL BRIEF PORT 4199',
      switchedTo: 'Main',
      autoSend: false
    });
    const recovered = await hUploadFail.ctx.checkAndApplyPersonalClaudeResume();
    assert.strictEqual(recovered, true);
    assert.ok(hUploadFail.getState().editorText.includes('FULL BRIEF PORT 4199'), 'Must fall back to pasting full brief when upload fails');

    // Case C: If React wipes the editor empty after initial inject, MUST retry and MUST NOT clear staged resume or show fake "Context ready"
    const hWipe = makeHarness({
      url: 'https://claude.ai/new',
      apiResp: {},
      attachBehavior: (msg, ed) => {
        ed.innerText = msg.text;
        setTimeout(() => { ed.innerText = ''; }, 5); // Simulate React/TipTap hydration wipe
        return { ok: true, method: 'inline_fragment_unverified', edLen: msg.text.length };
      }
    });
    await new Promise(r => setImmediate(r));
    hWipe.setStaged({
      useAttachment: false,
      inlineMessage: 'Brief that gets wiped',
      resumePrompt: 'Brief that gets wiped',
      switchedTo: 'Main',
      autoSend: false
    });
    const wipedOk = await hWipe.ctx.checkAndApplyPersonalClaudeResume();
    assert.strictEqual(wipedOk, false, 'Must NOT report success if editor was wiped empty');
    assert.ok(hWipe.getState().pasteCalls >= 2, 'Must retry paste when editor is wiped');
    assert.ok(hWipe.getState().stagedResume, 'Must keep staged resume so refresh can retry');
    assert.strictEqual(hWipe.getState().toastShown?.isErr, true, 'Must show error toast instead of fake Context ready');
    assert.ok(hWipe.getState().clipboardText.includes('Brief that gets wiped'), 'Must copy brief to clipboard on failure');

    // Case D: Late React hydration wipe (after initial paste appears fine) MUST be caught and auto-repasted
    let lateWipeFired = false;
    const hLateWipe = makeHarness({
      url: 'https://claude.ai/new',
      apiResp: {},
      attachBehavior: (msg, ed) => {
        ed.innerText = msg.text;
        if (!lateWipeFired) {
          lateWipeFired = true;
          setTimeout(() => { ed.innerText = ''; }, 15); // Fires after initial paste check, during watch window
        }
        return { ok: true, method: 'inline_paste', edLen: msg.text.length };
      }
    });
    await new Promise(r => setImmediate(r));
    hLateWipe.setStaged({
      useAttachment: false,
      inlineMessage: 'Brief surviving late wipe',
      resumePrompt: 'Brief surviving late wipe',
      switchedTo: 'Main',
      autoSend: false
    });
    const lateOk = await hLateWipe.ctx.checkAndApplyPersonalClaudeResume();
    assert.strictEqual(lateOk, true, 'Must recover from late React wipe automatically');
    assert.ok(hLateWipe.getState().pasteCalls >= 2, 'Must re-paste after late wipe');
    assert.ok(hLateWipe.getState().editorText.includes('Brief surviving late wipe'), 'Editor must hold context after late-wipe recovery');
    assert.strictEqual(hLateWipe.getState().stagedResume, null, 'Must clear staged resume once text survives full watch window');
  });

  await t.test('10. STRESS: feature-load error triggers 1 safe reload keeping brief, respects user typing, and handles 50KB briefs + 20 wipe cycles', async (subT10) => {
    const code = fs.readFileSync(new URL('../extension/content.js', import.meta.url), 'utf8');
    const trackedIntervals = [];
    const trackedTimeouts = [];
    subT10.after(() => {
      for (const id of trackedIntervals) clearInterval(id);
      for (const id of trackedTimeouts) clearTimeout(id);
    });

    const createStressEnv = ({ bodyText = '', onPaste, onReload } = {}) => {
      let stagedResume = null;
      let reloadCalls = 0;
      let pasteCalls = 0;
      let toastShown = null;
      let clipboardText = '';
      const docListeners = new Map();
      const editorEl = {
        tagName: 'DIV',
        innerText: '',
        textContent: '',
        style: {},
        focus() {},
        setAttribute() {},
        getAttribute: () => null,
        querySelector: () => null,
        querySelectorAll: () => [],
        closest: () => ({ querySelector: () => null, querySelectorAll: () => [] }),
        getBoundingClientRect: () => ({ width: 100, height: 30, left: 0, top: 0 })
      };
      const doc = {
        readyState: 'complete',
        title: 'Stress - Claude',
        cookie: 'lastActiveOrg=org-b',
        body: {
          innerText: bodyText,
          querySelector: (sel) => (sel.includes('ProseMirror') || sel.includes('contenteditable') ? editorEl : null),
          querySelectorAll: () => [],
          appendChild() {}
        },
        querySelector: (sel) => (sel.includes('ProseMirror') || sel.includes('contenteditable') ? editorEl : null),
        querySelectorAll: () => [],
        createElement: () => ({ style: {}, setAttribute() {}, getAttribute: () => null, appendChild() {}, remove() {} }),
        getElementById: () => null,
        execCommand: () => false,
        addEventListener(type, fn) {
          if (!docListeners.has(type)) docListeners.set(type, []);
          docListeners.get(type).push(fn);
        },
        removeEventListener(type, fn) {
          const arr = docListeners.get(type) || [];
          docListeners.set(type, arr.filter(x => x !== fn));
        },
        dispatchEvent() {}
      };
      const winObj = {
        location: {
          href: 'https://claude.ai/new',
          origin: 'https://claude.ai',
          pathname: '/new',
          replace() {},
          reload() { reloadCalls++; onReload?.(reloadCalls, stagedResume); }
        },
        addEventListener() {},
        postMessage() {},
        getComputedStyle: () => ({ display: 'block', visibility: 'visible', opacity: '1' })
      };
      const ctx = vm.createContext({
        window: winObj,
        document: doc,
        navigator: { clipboard: { async writeText(t) { clipboardText = t; } } },
        Element: class {},
        FocusEvent: class { constructor(t, o = {}) { this.type = t; Object.assign(this, o); } },
        InputEvent: class { constructor(t, o = {}) { this.type = t; Object.assign(this, o); } },
        KeyboardEvent: class { constructor(t, o = {}) { this.type = t; Object.assign(this, o); } },
        MouseEvent: class { constructor(t, o = {}) { this.type = t; Object.assign(this, o); } },
        PointerEvent: class { constructor(t, o = {}) { this.type = t; Object.assign(this, o); } },
        Event: class { constructor(t, o = {}) { this.type = t; Object.assign(this, o); } },
        MutationObserver: class { observe() {} disconnect() {} },
        fetch: async () => ({ ok: true, json: async () => [{ uuid: 'org-b', capabilities: ['chat'] }] }),
        chrome: {
          runtime: {
            connect: () => ({ onDisconnect: { addListener() {} } }),
            onMessage: { addListener() {} },
            sendMessage(msg, cb) {
              if (msg.type === 'CHECK_IS_WORKER_TAB') return cb({ ok: true, isWorkerTab: false });
              if (msg.type === 'STAGE_PERSONAL_CLAUDE_RESUME') { stagedResume = { ...msg.resume }; return cb({ ok: true }); }
              if (msg.type === 'CONSUME_PERSONAL_CLAUDE_RESUME') {
                if (msg.clearOnly) { stagedResume = null; return cb({ ok: true }); }
                if (msg.peek) return cb({ ok: true, resume: stagedResume });
                const r = stagedResume; stagedResume = null; return cb({ ok: true, resume: r });
              }
              if (msg.type === 'EXECUTE_MAIN_WORLD_ATTACH' && msg.mode === 'inline_paste') {
                pasteCalls++;
                if (onPaste) return cb(onPaste(msg, editorEl, doc, pasteCalls));
                editorEl.innerText = msg.text;
                return cb({ ok: true, method: 'inline_paste', edLen: msg.text.length });
              }
              cb({ ok: true });
            }
          },
          storage: { local: { get(_k, cb) { cb && cb({}); }, set(_v, cb) { cb && cb(); } } }
        },
        console: { log() {}, warn() {}, error() {} },
        setTimeout: (fn, ms) => { const id = setTimeout(fn, Math.min(ms, 8)); trackedTimeouts.push(id); return id; },
        clearTimeout,
        setInterval: (fn, ms) => { const id = setInterval(fn, ms); trackedIntervals.push(id); return id; },
        clearInterval,
        globalThis: {}
      });
      ctx.globalThis = ctx;
      ctx.__agHandoffUI = {
        ensureReverseHandoffWidgetMounted() {},
        buildOrderedTranscript: (items) => items.map(({ role, text }) => ({ role, text })),
        showToast(msg, isErr) { toastShown = { msg, isErr: Boolean(isErr) }; }
      };
      vm.runInContext(code, ctx);
      return {
        ctx,
        editorEl,
        docListeners,
        setStaged: (r) => { stagedResume = r; },
        getState: () => ({ stagedResume, reloadCalls, pasteCalls, toastShown, clipboardText, editorText: editorEl.innerText })
      };
    };

    // Stress A: "Couldn’t load some features. Reload the page to continue." triggers EXACTLY 1 reload while keeping brief
    const envReload = createStressEnv({ bodyText: 'Couldn’t load some features. Reload the page to continue.' });
    await new Promise(r => setImmediate(r));
    envReload.setStaged({ inlineMessage: 'Keep me across reload', resumePrompt: 'Keep me across reload', switchedTo: 'Main', autoSend: false });
    const r1 = await envReload.ctx.checkAndApplyPersonalClaudeResume();
    assert.strictEqual(r1, false);
    assert.strictEqual(envReload.getState().reloadCalls, 1, 'Must trigger 1 clean reload on feature-load error');
    assert.strictEqual(envReload.getState().stagedResume?.reloadAttempted, true, 'Must stamp reloadAttempted to prevent loops');
    assert.strictEqual(envReload.getState().stagedResume?.inlineMessage, 'Keep me across reload', 'Must keep brief across reload');

    // Second run with reloadAttempted:true MUST NOT reload again (no loop!)
    const r2 = await envReload.ctx.checkAndApplyPersonalClaudeResume();
    assert.strictEqual(envReload.getState().reloadCalls, 1, 'Must NEVER infinite-loop reloading');
    assert.strictEqual(r2, true);
    assert.strictEqual(envReload.getState().toastShown?.isErr, true, 'Must warn if feature-load error persisted after reload');

    // Stress B: User types/sends mid-watch -> watch stops immediately without overwriting user text
    const envUser = createStressEnv({
      onPaste: (msg, ed, _d, n) => {
        if (n === 1) {
          ed.innerText = msg.text;
          setTimeout(() => {
            ed.innerText = ''; // Sent!
            for (const fn of envUser.docListeners.get('keydown') || []) fn({ isTrusted: true });
          }, 2);
        }
        return { ok: true, method: 'inline_paste', edLen: msg.text.length };
      }
    });
    await new Promise(r => setImmediate(r));
    envUser.setStaged({ inlineMessage: 'User sends immediately', switchedTo: 'Main', autoSend: false });
    const ru = await envUser.ctx.checkAndApplyPersonalClaudeResume();
    assert.strictEqual(ru, true);
    assert.strictEqual(envUser.getState().pasteCalls, 1, 'Must NOT re-paste once user interacts');

    // Stress C: 20 rapid wipe-and-recover cycles including a 50KB brief with quotes, code blocks, unicode, and zero-width glyphs
    const huge50k = '## Conversation Context Brief\n' + '```js\nconst port = 4199; // "café" — \u200Bkeep\n```\n'.repeat(850);
    for (let i = 0; i < 20; i++) {
      let wiped = false;
      const wipeOn = (i % 3) + 1;
      const envCycle = createStressEnv({
        onPaste: (msg, ed, _d, n) => {
          ed.innerText = msg.text;
          if (!wiped && n === 1) {
            wiped = true;
            setTimeout(() => { ed.innerText = ''; }, wipeOn * 2);
          }
          return { ok: true, method: 'inline_paste', edLen: msg.text.length };
        }
      });
      await new Promise(r => setImmediate(r));
      const payload = i === 0 ? huge50k : `Cycle ${i} brief with port=4199 and unicode café`;
      envCycle.setStaged({ inlineMessage: payload, resumePrompt: payload, switchedTo: 'Main', autoSend: false });
      const ok = await envCycle.ctx.checkAndApplyPersonalClaudeResume();
      assert.strictEqual(ok, true, `Cycle ${i} must recover from wipe`);
      assert.ok(envCycle.getState().editorText.includes('4199'), `Cycle ${i} must preserve full context`);
      assert.strictEqual(envCycle.getState().stagedResume, null, `Cycle ${i} must clear staged brief after survival`);
    }
  });

  await t.test('11. Reproduces live /api/traces bug: preventDefault synthetic paste + permanent form attachment button MUST NOT fake survived=true len=0', async (subT11) => {
    const code = fs.readFileSync(new URL('../extension/content.js', import.meta.url), 'utf8');
    const bgCode = fs.readFileSync(new URL('../extension/background.js', import.meta.url), 'utf8');
    const trackedIntervals = [];
    const trackedTimeouts = [];
    subT11.after(() => {
      for (const id of trackedIntervals) clearInterval(id);
      for (const id of trackedTimeouts) clearTimeout(id);
    });

    // background.js must never trust !notCanceled (preventDefault) as pasted=true when edLen is still 0
    assert.ok(!bgCode.includes("method: 'inline_paste_handled'") && !bgCode.includes("'inline_paste_handled'"), 'background.js must NOT stop at preventDefault when editor text stayed 0');

    // Simulate live Claude /new form that already has a permanent attachment button inside <form>
    let stagedResume = null;
    let clipboardText = '';
    let toastShown = null;
    let fallbackInjectCount = 0;
    const permAttachmentBtn = { tagName: 'BUTTON', getAttribute: (k) => (k === 'data-testid' ? 'composer-attachment-button' : null) };
    const editorEl = {
      tagName: 'DIV',
      innerText: '',
      textContent: '',
      style: {},
      focus() {},
      setAttribute() {},
      getAttribute: () => null,
      replaceChildren(node) { this.textContent = node?.textContent || ''; this.innerText = this.textContent; fallbackInjectCount++; },
      querySelector: () => null,
      querySelectorAll: () => [],
      closest: () => ({
        querySelector: (sel) => (sel.includes('attachment') ? permAttachmentBtn : null),
        querySelectorAll: (sel) => (sel.includes('attachment') ? [permAttachmentBtn] : [])
      }),
      getBoundingClientRect: () => ({ width: 100, height: 30, left: 0, top: 0 }),
      dispatchEvent() { return false; } // Simulate Claude calling preventDefault() and leaving editor empty!
    };
    const doc = {
      readyState: 'complete',
      title: 'New chat - Claude',
      cookie: 'lastActiveOrg=org-b',
      body: {
        innerText: '',
        querySelector: (sel) => (sel.includes('ProseMirror') || sel.includes('contenteditable') ? editorEl : null),
        querySelectorAll: () => [],
        appendChild() {}
      },
      querySelector: (sel) => (sel.includes('ProseMirror') || sel.includes('contenteditable') ? editorEl : null),
      querySelectorAll: () => [],
      createElement: () => ({ style: {}, textContent: '', setAttribute() {}, getAttribute: () => null, appendChild() {}, remove() {} }),
      getElementById: () => null,
      execCommand: () => false,
      addEventListener() {},
      removeEventListener() {},
      dispatchEvent() {}
    };
    const winObj = {
      location: { href: 'https://claude.ai/new', origin: 'https://claude.ai', pathname: '/new', replace() {}, reload() {} },
      addEventListener() {},
      postMessage() {},
      getComputedStyle: () => ({ display: 'block', visibility: 'visible', opacity: '1' })
    };
    const ctx = vm.createContext({
      window: winObj,
      document: doc,
      navigator: { clipboard: { async writeText(t) { clipboardText = t; } } },
      Element: class {},
      FocusEvent: class { constructor(t, o = {}) { this.type = t; Object.assign(this, o); } },
      InputEvent: class { constructor(t, o = {}) { this.type = t; Object.assign(this, o); } },
      KeyboardEvent: class { constructor(t, o = {}) { this.type = t; Object.assign(this, o); } },
      MouseEvent: class { constructor(t, o = {}) { this.type = t; Object.assign(this, o); } },
      PointerEvent: class { constructor(t, o = {}) { this.type = t; Object.assign(this, o); } },
      Event: class { constructor(t, o = {}) { this.type = t; Object.assign(this, o); } },
      MutationObserver: class { observe() {} disconnect() {} },
      fetch: async () => ({ ok: true, json: async () => [{ uuid: 'org-b', capabilities: ['chat'] }] }),
      chrome: {
        runtime: {
          connect: () => ({ onDisconnect: { addListener() {} } }),
          onMessage: { addListener() {} },
          sendMessage(msg, cb) {
            if (msg.type === 'CHECK_IS_WORKER_TAB') return cb({ ok: true, isWorkerTab: false });
            if (msg.type === 'CONSUME_PERSONAL_CLAUDE_RESUME') {
              if (msg.clearOnly) { stagedResume = null; return cb({ ok: true }); }
              if (msg.peek) return cb({ ok: true, resume: stagedResume });
              const r = stagedResume; stagedResume = null; return cb({ ok: true, resume: r });
            }
            if (msg.type === 'EXECUTE_MAIN_WORLD_ATTACH' && msg.mode === 'inline_paste') {
              // Reproduce the exact old broken reply: ok:true, method:inline_paste_handled, edLen:0
              return cb({ ok: true, method: 'inline_paste_handled', edLen: 0 });
            }
            cb({ ok: true });
          }
        },
        storage: { local: { get(_k, cb) { cb && cb({}); }, set(_v, cb) { cb && cb(); } } }
      },
      console: { log() {}, warn() {}, error() {} },
      setTimeout: (fn, ms) => { const id = setTimeout(fn, Math.min(ms, 8)); trackedTimeouts.push(id); return id; },
      clearTimeout,
      setInterval: (fn, ms) => { const id = setInterval(fn, ms); trackedIntervals.push(id); return id; },
      clearInterval,
      globalThis: {}
    });
    ctx.globalThis = ctx;
    ctx.__agHandoffUI = {
      ensureReverseHandoffWidgetMounted() {},
      buildOrderedTranscript: (items) => items.map(({ role, text }) => ({ role, text })),
      showToast(msg, isErr) { toastShown = { msg, isErr: Boolean(isErr) }; }
    };
    vm.runInContext(code, ctx);
    await new Promise(r => setImmediate(r));
    stagedResume = {
      useAttachment: false,
      inlineMessage: 'REAL CONTEXT BRIEF PORT 4199 DO NOT DROP',
      resumePrompt: 'REAL CONTEXT BRIEF PORT 4199 DO NOT DROP',
      switchedTo: 'Jee',
      autoSend: false
    };
    const ok = await ctx.checkAndApplyPersonalClaudeResume();
    assert.strictEqual(ok, true);
    assert.ok(fallbackInjectCount >= 1, 'Must NOT skip fallback when editor text is still 0');
    assert.ok(editorEl.innerText.includes('REAL CONTEXT BRIEF PORT 4199'), 'Editor MUST actually contain the brief — never len=0');
    assert.strictEqual(stagedResume, null);
    assert.strictEqual(toastShown?.isErr, false);
    void clipboardText;
  });

  await t.test('12. Steps 1-4: full-base artifact patches, keep-by-default compactor, ledger conflicts, Hybrid XML v2, and <5ms anti-loss audit', async () => {
    const mod = await import('../src/core/claude-continuity.js');
    assert.strictEqual(typeof mod.extractCriticalLiterals, 'function', 'Must export extractCriticalLiterals');
    assert.strictEqual(typeof mod.auditHandoffFidelity, 'function', 'Must export auditHandoffFidelity');
    assert.strictEqual(typeof mod.collapseRepeatedLogLines, 'function', 'Must export collapseRepeatedLogLines');

    // Step 1: Partial patch MUST NOT overwrite full base artifact
    const normArt = normalizeClaudeConversation({
      title: 'Patch Safety',
      turns: [{ role: 'user', text: 'Update server port cleanly.' }],
      artifacts: [
        {
          id: 'srv',
          title: 'server.js',
          type: 'application/vnd.ant.code',
          content: 'import http from "node:http";\nconst PORT = 4199;\nconst server = http.createServer((req, res) => res.end("ok"));\nserver.listen(PORT);\nexport default server;'
        },
        {
          id: 'srv',
          title: 'server.js',
          type: 'application/vnd.ant.code',
          content: 'const PORT = 4200;\n// rest unchanged'
        }
      ]
    });
    assert.ok(normArt.artifacts[0].content.includes('http.createServer'), 'Full base file must be preserved');
    assert.ok(Array.isArray(normArt.artifacts[0].patches) && normArt.artifacts[0].patches.length === 1, 'Partial snippet must be stored as a patch');
    assert.ok(normArt.artifacts[0].patches[0].includes('4200'), 'Patch must keep new line');
    assert.strictEqual(normArt.artifacts[0].rev, 2);

    // Log collapsing keeps error lines untouched and compresses repeats
    const noisyLog = [
      'INFO heartbeat ok',
      'INFO heartbeat ok',
      'INFO heartbeat ok',
      'INFO heartbeat ok',
      'ERR_CONNECTION_REFUSED localhost:5432',
      'INFO retry done'
    ].join('\n');
    const collapsed = mod.collapseRepeatedLogLines(noisyLog);
    assert.ok(collapsed.includes('[x4]'), 'Repeated identical log lines must collapse with count');
    assert.ok(collapsed.includes('ERR_CONNECTION_REFUSED localhost:5432'), 'Error lines must remain untouched');

    // Steps 2-4: Long chat with subtle constraint, Hinglish pin, "do option 2", rejection, supersession, and conflict
    const longConv = {
      chatUrl: 'https://claude.ai/chat/long-v2-test',
      title: 'Payments API v2',
      turns: [
        { role: 'user', text: 'hi' },
        { role: 'user', text: 'Build payments service with timeout <= 25ms, API_PORT=8080, and never use Redis.' },
        { role: 'assistant', text: 'Option 1: Fastify with plugin hooks\nOption 2: Native node:http router with zero deps\nAlso check db=sqlite for local dev.' },
        { role: 'user', text: 'do option 2' },
        { role: 'user', text: 'sirf Postgres use karo, MySQL mat lagana.' },
        { role: 'assistant', text: 'Using db=sqlite initially. Encountered ERR_POOL_TIMEOUT on 127.0.0.1:5432 in v1.4.2.' },
        { role: 'user', text: 'Actually switch db=postgres instead of sqlite, and keep retries under 3.' },
        { role: 'assistant', text: 'Updated src/pay/router.ts for API_PORT=9090.' },
        { role: 'user', text: 'Wait, is webhook signing verified?' },
        { role: 'assistant', text: 'Yes, HMAC-SHA256 checked on raw body.' },
        { role: 'user', text: 'ok' },
        { role: 'assistant', text: 'Ready to wire Stripe test keys next.' }
      ],
      artifacts: [
        { id: 'r1', title: 'src/pay/router.ts', content: 'export const API_PORT = 8080;\nexport function handle() { return true; }\nexport const VERSION = "1.4.2";' },
        { id: 'r1', title: 'src/pay/router.ts', content: 'export const API_PORT = 9090;\n// existing code unchanged' }
      ],
      pendingPrompt: 'Wire POST /webhooks/stripe with raw body verification'
    };

    const tStart = Date.now();
    const xmlBrief = compileClaudeConversationFast(longConv);
    const compileMs = Date.now() - tStart;
    assert.ok(compileMs < 50, `Local v2 compile must stay ultra-fast (got ${compileMs}ms)`);

    // Hybrid XML envelope & section ordering (pins/pending/rules at the end)
    assert.ok(xmlBrief.startsWith('<handoff v="2">'), 'Must start with <handoff v="2">');
    assert.ok(xmlBrief.includes('</handoff>'), 'Must close </handoff>');
    assert.ok(xmlBrief.includes('<artifacts>') && xmlBrief.includes('<ledger>') && xmlBrief.includes('<recent>') && xmlBrief.includes('<pins>') && xmlBrief.includes('<pending>') && xmlBrief.includes('<rules>'));
    assert.ok(xmlBrief.indexOf('<artifacts>') < xmlBrief.indexOf('<pins>'), 'Bulk artifacts must come before <pins>');
    assert.ok(xmlBrief.indexOf('<pins>') < xmlBrief.indexOf('<pending>'), '<pins> must sit right before <pending>');
    assert.ok(xmlBrief.indexOf('<pending>') < xmlBrief.indexOf('<rules>'), '<rules> must sit at the end');

    // Keep-by-default & pins & Hinglish & referential option 2
    assert.ok(xmlBrief.includes('Native node:http router'), 'Referential "do option 2" must keep assistant option 2');
    assert.ok(xmlBrief.includes('sirf Postgres use karo, MySQL mat lagana'), 'Hinglish constraint must be preserved in <pins>');
    assert.ok(xmlBrief.includes('never use Redis'), 'Negation constraint must be pinned');
    assert.ok(xmlBrief.includes('Wire POST /webhooks/stripe'), 'Pending prompt must be verbatim in <pending>');
    assert.ok(xmlBrief.includes('export function handle()'), 'Base artifact code must survive partial patch');
    assert.ok(xmlBrief.includes('// existing code unchanged'), 'Partial patch must also be attached');
    assert.ok(/rejected/i.test(xmlBrief) && xmlBrief.includes('Redis'), 'Rejected idea must appear in ledger');
    assert.ok(/supersed|CONFLICT/i.test(xmlBrief), 'Slot change/conflict must be flagged explicitly');
    assert.ok(xmlBrief.includes('ERR_POOL_TIMEOUT'), 'Error literal must survive');
    assert.ok(xmlBrief.includes('127.0.0.1:5432'), 'Host:port literal must survive');
    assert.ok(xmlBrief.includes('25ms'), 'Number+unit literal must survive');
    assert.ok(xmlBrief.includes('v1.4.2') || xmlBrief.includes('1.4.2'), 'Semver literal must survive');

    // Step 3: Anti-loss verifier runs in <5ms and reports 100% literal coverage
    const audit = mod.auditHandoffFidelity({ raw: longConv, handoffText: xmlBrief });
    assert.ok(audit.durationMs < 25, `Audit should be fast (got ${audit.durationMs}ms)`);
    assert.strictEqual(audit.ok, true, `Audit must pass cleanly: ${JSON.stringify(audit)}`);
    assert.deepStrictEqual(audit.missingLiterals, [], 'Zero critical literals may be dropped');
    assert.strictEqual(audit.invalidQuotes.length, 0);
    assert.strictEqual(audit.supersessionErrors.length, 0);
    assert.strictEqual(audit.pendingAnchored, true);

    // Step 4: Gemini prompt stays filter-safe and asks for <handoff v="2">
    const gPrompt = buildGeminiContinuityPrompt(longConv);
    assert.ok(!gPrompt.includes('# Constraints'));
    assert.ok(!/[\u200B-\u200D\uFEFF]/.test(gPrompt));
    assert.ok(gPrompt.includes('<handoff v="2">'));

    // Never summarize a summary: delta merge preserves existing XML ledger
    const deltaMerged = mergePrecompiledWithDelta({
      cachedEntry: { compiledSummary: xmlBrief, throughTurnCount: 10 },
      conversation: longConv
    });
    assert.ok(deltaMerged.includes('<ledger>') && deltaMerged.includes('Redis'), 'Delta merge must preserve prior ledger');
    assert.ok(deltaMerged.includes('<delta') && deltaMerged.includes('Stripe test keys'), 'Delta merge must append new turns');

    // API endpoint exposes audit metadata cleanly
    const dbPath = `test_claude_audit_${Date.now()}.db`;
    closeDatabase();
    initDatabase(dbPath);
    const srv = new RemoteMCPServer({ port: 4163 });
    await srv.start();
    try {
      const res = await fetch('http://127.0.0.1:4163/api/claude-continue', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...longConv, instant: true })
      });
      assert.strictEqual(res.status, 200);
      const json = await res.json();
      assert.strictEqual(json.ok, true);
      assert.ok(json.audit && json.audit.ok === true, 'Endpoint must return audit.ok=true');
      assert.deepStrictEqual(json.audit.missingLiterals, []);
    } finally {
      await srv.stop();
      closeDatabase();
      for (const sfx of ['', '-wal', '-shm']) {
        if (fs.existsSync(`${dbPath}${sfx}`)) {
          try { fs.unlinkSync(`${dbPath}${sfx}`); } catch {}
        }
      }
    }
  });
});
