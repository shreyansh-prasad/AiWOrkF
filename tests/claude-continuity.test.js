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
});
