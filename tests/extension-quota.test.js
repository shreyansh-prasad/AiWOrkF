import test from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import vm from 'node:vm';
import path from 'node:path';

function createContentSandbox(extra = {}) {
  const code = fs.readFileSync(path.resolve('extension/content.js'), 'utf-8');
  const sentMessages = [];
  const ctx = vm.createContext({
    window: {
      location: { href: 'https://claude.ai/chat/1111-2222', pathname: '/chat/1111-2222', origin: 'https://claude.ai', search: '' },
      addEventListener() {},
      postMessage() {},
      ...extra.window
    },
    document: {
      body: { innerText: extra.bodyText || '' },
      cookie: extra.cookie || '',
      querySelector: extra.querySelector || (() => null),
      querySelectorAll: extra.querySelectorAll || (() => []),
      createElement: () => ({ style: {} }),
      head: { appendChild() {} },
      addEventListener() {}
    },
    chrome: {
      runtime: {
        connect: () => ({ onDisconnect: { addListener() {} } }),
        onMessage: { addListener() {} },
        sendMessage(msg, cb) { sentMessages.push(msg); cb && cb({ ok: true }); }
      },
      storage: { local: { get(_k, cb) { cb && cb({}); }, set() {} } }
    },
    MutationObserver: class { observe() {} disconnect() {} },
    console: { log() {}, warn() {}, error() {} },
    setTimeout,
    clearTimeout,
    setInterval: () => 1,
    clearInterval: () => {},
    Blob,
    TextEncoder,
    Buffer,
    URL,
    fetch: extra.fetch,
    globalThis: {}
  });
  ctx.globalThis = ctx;
  vm.runInContext(code, ctx);
  return { ctx, sentMessages, code };
}

function createGeminiSandbox(extra = {}) {
  const code = fs.readFileSync(path.resolve('extension/gemini-content.js'), 'utf-8');
  const sentMessages = [];
  const ctx = vm.createContext({
    window: { location: { href: 'https://gemini.google.com/app', pathname: '/app' }, addEventListener() {} },
    document: {
      body: { innerText: extra.bodyText || '' },
      querySelector: extra.querySelector || (() => null),
      querySelectorAll: extra.querySelectorAll || (() => []),
      createElement: () => ({ style: {} }),
      head: { appendChild() {} }
    },
    chrome: {
      runtime: {
        connect: () => ({ onDisconnect: { addListener() {} } }),
        onMessage: { addListener() {} },
        sendMessage(msg, cb) { sentMessages.push(msg); cb && cb({ ok: true }); }
      },
      storage: { local: { get(_k, cb) { cb && cb({}); }, set() {} } }
    },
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
  vm.runInContext(code, ctx);
  return { ctx, sentMessages, code };
}

test('Slice 3: Extension Quota Telemetry Collectors, Account Rotation & Popup Display', async (t) => {
  await t.test('1. content.js buildClaudeQuotaPayload merges ClaudeSwitch summary with live SSE usage', () => {
    const { ctx } = createContentSandbox();
    assert.strictEqual(typeof ctx.buildClaudeQuotaPayload, 'function', 'content.js must define buildClaudeQuotaPayload');

    const payload = ctx.buildClaudeQuotaPayload(
      {
        ok: true,
        activeAccountLabel: 'Main',
        accounts: [
          { id: 'org1', label: 'Main', sessionPct: null, weeklyPct: 40, isCurrent: true },
          { id: 'org2', label: 'Backup', sessionPct: 12, weeklyPct: 18, isCurrent: false }
        ]
      },
      {
        five_hour: { utilization: 0.87, resets_at: '2026-12-01T05:00:00Z' },
        seven_day: { utilization: 0.42, resets_at: '2026-12-05T00:00:00Z' }
      },
      24500
    );

    assert.strictEqual(payload.sessionPct, 87);
    assert.strictEqual(payload.weeklyPct, 42);
    assert.strictEqual(payload.chatTotalTokens, 24500);
    assert.strictEqual(payload.accounts.length, 2);
    assert.strictEqual(payload.accounts[0].sessionPct, 87, 'Must backfill null active sessionPct from live SSE utilization');
  });

  await t.test('2. content.js triggers preemptive ClaudeSwitch rotation when recommendAccountRotation is flagged', async () => {
    const { ctx } = createContentSandbox();
    assert.strictEqual(typeof ctx.maybeRotateAccountBeforeConsultation, 'function', 'content.js must define maybeRotateAccountBeforeConsultation');

    let rotatedReason = null;
    ctx.requestClaudeSwitchRotation = async (reason) => {
      rotatedReason = reason;
      return { ok: true, switched: true, label: 'Backup' };
    };

    const res = await ctx.maybeRotateAccountBeforeConsultation({
      id: 'c_rot_1',
      recommendAccountRotation: true,
      quotaZone: 'CRITICAL'
    });
    assert.strictEqual(rotatedReason, 'preemptive_low_quota');
    assert.strictEqual(res.switched, true);
    assert.strictEqual(res.label, 'Backup');
  });

  await t.test('3. gemini-content.js matches Fast/Flash downgrade target & scrapes remaining prompts + Neon lock', () => {
    const { ctx } = createGeminiSandbox({
      bodyText: 'You have 2 Neon prompts left today before reset. Gemini may make mistakes.'
    });

    assert.strictEqual(ctx.isExactNeonLabel('Fast', 'Fast'), true);
    assert.strictEqual(ctx.isExactNeonLabel('Gemini Flash', 'Fast'), true);
    assert.strictEqual(ctx.isExactNeonLabel('Gemini Flash'), false, 'Default Neon matcher still rejects Flash');

    assert.strictEqual(typeof ctx.extractGeminiQuotaTelemetry, 'function', 'gemini-content.js must define extractGeminiQuotaTelemetry');
    const q1 = ctx.extractGeminiQuotaTelemetry();
    assert.strictEqual(q1.remainingPrompts, 2);
    assert.strictEqual(q1.rateLimited, false);
    assert.strictEqual(q1.neonAvailable, true);

    const { ctx: lockedCtx } = createGeminiSandbox({
      bodyText: "You've reached your limit of messages on Neon until 5:30 PM."
    });
    const q2 = lockedCtx.extractGeminiQuotaTelemetry();
    assert.strictEqual(q2.rateLimited, true);
    assert.strictEqual(q2.neonAvailable, false);
    assert.strictEqual(q2.remainingPct, 0);
  });

  await t.test('4. background.js & popup render live quota percentages', () => {
    const bgCode = fs.readFileSync(path.resolve('extension/background.js'), 'utf-8');
    assert.ok(bgCode.includes('REPORT_PROVIDER_QUOTA'), 'background.js must handle REPORT_PROVIDER_QUOTA');
    assert.ok(bgCode.includes('/api/quota'), 'background.js must POST quota to /api/quota');

    const popupHtml = fs.readFileSync(path.resolve('extension/popup.html'), 'utf-8');
    const popupJs = fs.readFileSync(path.resolve('extension/popup.js'), 'utf-8');
    assert.ok(popupHtml.includes('claudeQuotaStatus') || popupJs.includes('quota'), 'popup must display provider quota');
    assert.ok(popupJs.includes('quota.remainingPct'), 'popup.js must render remainingPct alongside lane status');
  });

  await t.test('5. content.js resolves orgId via /api/organizations fallback when lastActiveOrg cookie is absent', async () => {
    const fetchCalls = [];
    const { ctx } = createContentSandbox({
      cookie: '',
      fetch: async (url) => {
        fetchCalls.push(url);
        if (url.endsWith('/api/organizations')) {
          return { ok: true, json: async () => [{ uuid: 'org-fallback-99' }] };
        }
        if (url.endsWith('/api/organizations/org-fallback-99/usage')) {
          return { ok: true, json: async () => ({ five_hour: { utilization: 0.64 }, seven_day: { utilization: 0.22 } }) };
        }
        return { ok: false };
      }
    });
    assert.strictEqual(typeof ctx.fetchClaudeOrgUsageFallback, 'function');
    const usage = await ctx.fetchClaudeOrgUsageFallback();
    assert.ok(fetchCalls.includes('https://claude.ai/api/organizations'));
    assert.ok(fetchCalls.includes('https://claude.ai/api/organizations/org-fallback-99/usage'));
    assert.strictEqual(usage.five_hour.utilization, 0.64);
  });

  await t.test('6. background.js syncClaudeQuotaDirectlyFromWorker pushes live /usage even with 0 open Claude tabs', async () => {
    const bgCode = fs.readFileSync(path.resolve('extension/background.js'), 'utf-8');
    const posted = [];
    const bgCtx = vm.createContext({
      console: { log() {}, warn() {}, error() {} },
      setTimeout,
      clearTimeout,
      setInterval: () => 1,
      clearInterval: () => {},
      chrome: {
        tabs: { onRemoved: { addListener() {} }, query: async () => [] },
        windows: { onRemoved: { addListener() {} } },
        storage: { local: { get(_k, cb) { cb && cb({}); }, set() {} }, onChanged: { addListener() {} } },
        alarms: { create() {}, onAlarm: { addListener() {} } },
        runtime: { onConnect: { addListener() {} }, onStartup: { addListener() {} }, onInstalled: { addListener() {} }, onMessage: { addListener() {} } },
        action: { setBadgeText() {}, setBadgeBackgroundColor() {} }
      },
      fetch: async (url, opts) => {
        if (String(url).endsWith('/api/organizations')) {
          return { ok: true, json: async () => [{ uuid: 'sw-org-1' }] };
        }
        if (String(url).includes('/usage')) {
          return {
            ok: true,
            json: async () => ({
              five_hour: { utilization: 0.72, resets_at: '2026-12-01T18:00:00Z' },
              seven_day: { utilization: 0.31, resets_at: '2026-12-06T00:00:00Z' }
            })
          };
        }
        if (String(url).endsWith('/api/quota') && opts?.method === 'POST') {
          posted.push(JSON.parse(opts.body));
          return { ok: true, json: async () => ({ ok: true }) };
        }
        return { ok: false };
      },
      WebSocket: class { constructor() { this.readyState = 3; } },
      URL
    });
    vm.runInContext(bgCode, bgCtx);

    assert.strictEqual(typeof bgCtx.syncClaudeQuotaDirectlyFromWorker, 'function', 'background.js must expose syncClaudeQuotaDirectlyFromWorker');
    const res = await bgCtx.syncClaudeQuotaDirectlyFromWorker();
    assert.strictEqual(res.sessionPct, 72);
    assert.strictEqual(res.weeklyPct, 31);
    assert.strictEqual(posted.length, 1);
    assert.strictEqual(posted[0].provider, 'claude');
    assert.strictEqual(posted[0].quota.source, 'sw_direct');

    // Unused 5h/7d buckets on valid /usage 200 OK response mean 0% used (not unknown)
    const emptyBuckets = [];
    bgCtx.fetch = async (url, opts) => {
      if (String(url).endsWith('/api/organizations')) {
        return { ok: true, json: async () => [{ uuid: 'api-org', capabilities: ['api'] }, { uuid: 'chat-org', capabilities: ['chat'] }] };
      }
      if (String(url).includes('/chat-org/usage')) {
        return { ok: true, json: async () => ({ five_hour: null, seven_day: null }) };
      }
      if (String(url).endsWith('/api/quota') && opts?.method === 'POST') {
        emptyBuckets.push(JSON.parse(opts.body));
        return { ok: true, json: async () => ({ ok: true }) };
      }
      return { ok: false };
    };
    const resNull = await bgCtx.syncClaudeQuotaDirectlyFromWorker();
    assert.strictEqual(resNull.sessionPct, 0);
    assert.strictEqual(resNull.weeklyPct, 0);

    const contentCode = fs.readFileSync(path.resolve('extension/content.js'), 'utf-8');
    const geminiCode = fs.readFileSync(path.resolve('extension/gemini-content.js'), 'utf-8');
    assert.ok(contentCode.includes("'COLLECT_QUOTA'"), 'content.js must handle COLLECT_QUOTA');
    assert.ok(geminiCode.includes("'COLLECT_QUOTA'"), 'gemini-content.js must handle COLLECT_QUOTA');
  });
});
