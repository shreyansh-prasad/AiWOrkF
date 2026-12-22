import test from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import vm from 'node:vm';
import path from 'node:path';

test('Slice 3: ClaudeSwitch Auto-Failover & Deterministic SSE Completion', async (t) => {
  await t.test('1. ClaudeSwitch defines cookie-stripped BRAIN_ACCOUNT_SUMMARY and BRAIN_ROTATE_ACCOUNT messages with origin guard', () => {
    const msgSrc = fs.readFileSync('C:\\Projects\\claudeswitch\\src\\types\\messages.ts', 'utf8');
    const bgSrc = fs.readFileSync('C:\\Projects\\claudeswitch\\src\\background\\background.ts', 'utf8');
    const contentSrc = fs.readFileSync('C:\\Projects\\claudeswitch\\src\\content\\index.ts', 'utf8');

    assert.ok(msgSrc.includes('BRAIN_ACCOUNT_SUMMARY'), 'messages.ts must declare BRAIN_ACCOUNT_SUMMARY');
    assert.ok(msgSrc.includes('BRAIN_ROTATE_ACCOUNT'), 'messages.ts must declare BRAIN_ROTATE_ACCOUNT');
    assert.ok(bgSrc.includes('BRAIN_ROTATE_ACCOUNT') && bgSrc.includes('swapCookies'), 'background.ts must implement BRAIN_ROTATE_ACCOUNT using swapCookies');
    assert.ok(bgSrc.includes('rotateAccountWithVerification') && bgSrc.includes('shouldAcceptCookieRefresh'), 'background.ts must guard REFRESH_COOKIES and verify rotations');
    assert.ok(bgSrc.includes('cs_brain_exhausted') && bgSrc.includes('enqueueRotation'), 'background.ts must persist exhausted accounts and serialize rotations');
    assert.ok(contentSrc.includes('CS_BRAIN_REQUEST') && contentSrc.includes("origin === 'https://claude.ai'"), 'content/index.ts must enforce https://claude.ai origin check');
    assert.ok(contentSrc.includes('requestId'), 'content/index.ts must forward requestId for timeout reconciliation');
  });

  await t.test('2. extension/content.js removes button:has(svg rect) infinite-loop trap and detects SSE + length errors', () => {
    const contentCode = fs.readFileSync(path.resolve('extension/content.js'), 'utf8');
    assert.strictEqual(contentCode.includes('button:has(svg rect)'), false, 'button:has(svg rect) must be completely removed');

    const listeners = [];
    const postedMsgs = [];
    const context = vm.createContext({
      window: {
        location: { href: 'https://claude.ai/chat/123', pathname: '/chat/123', origin: 'https://claude.ai' },
        addEventListener(type, fn) { listeners.push({ type, fn }); },
        postMessage(msg, targetOrigin) { postedMsgs.push({ msg, targetOrigin }); }
      },
      document: {
        body: { innerText: 'Message is too long for free plan' },
        querySelector() { return null; },
        querySelectorAll() { return []; },
        addEventListener() {},
        dispatchEvent() {}
      },
      chrome: {
        runtime: {
          connect() { return { onDisconnect: { addListener() {} } }; },
          onMessage: { addListener() {} },
          sendMessage() {}
        }
      },
      console: { log() {}, warn() {}, error() {} },
      MutationObserver: class { observe() {} disconnect() {} },
      setTimeout,
      clearTimeout,
      setInterval: () => 1,
      clearInterval: () => {},
      Map, Set, JSON, Date, Promise, RegExp
    });

    vm.runInContext(contentCode, context);
    assert.strictEqual(typeof context.detectClaudeRateOrLengthError, 'function', 'Must export detectClaudeRateOrLengthError');
    const err = context.detectClaudeRateOrLengthError();
    assert.ok(err && err.tooLong, 'Should detect message-too-long UI banner');
    assert.strictEqual(typeof context.requestClaudeSwitchRotation, 'function', 'Must export requestClaudeSwitchRotation');
  });

  await t.test('3. requestClaudeSwitchRotation round-trips CS_BRAIN_REQUEST/RESPONSE cleanly', async () => {
    const contentCode = fs.readFileSync(path.resolve('extension/content.js'), 'utf8');
    const listeners = [];
    const postedMsgs = [];
    const winObj = {
      location: { href: 'https://claude.ai/chat/123', pathname: '/chat/123', origin: 'https://claude.ai' },
      addEventListener(type, fn) { listeners.push({ type, fn }); },
      postMessage(msg, targetOrigin) {
        postedMsgs.push({ msg, targetOrigin });
        if (msg?.type === 'CS_BRAIN_REQUEST') {
          const msgListener = listeners.find(l => l.type === 'message')?.fn;
          setImmediate(() => msgListener({
            source: winObj,
            origin: 'https://claude.ai',
            data: { source: 'claudeswitch', type: 'CS_BRAIN_RESPONSE', requestId: msg.requestId, payload: { ok: true, switched: true, label: 'BackupPro' } }
          }));
        }
      }
    };
    const context = vm.createContext({
      window: winObj,
      document: {
        body: { innerText: '' },
        querySelector() { return null; },
        querySelectorAll() { return []; },
        addEventListener() {},
        dispatchEvent() {}
      },
      chrome: {
        runtime: {
          connect() { return { onDisconnect: { addListener() {} } }; },
          onMessage: { addListener() {} },
          sendMessage() {}
        }
      },
      console: { log() {}, warn() {}, error() {} },
      MutationObserver: class { observe() {} disconnect() {} },
      setTimeout, clearTimeout, setInterval: () => 1, clearInterval: () => {},
      Map, Set, JSON, Date, Promise, RegExp
    });
    vm.runInContext(contentCode, context);
    const res = await context.requestClaudeSwitchRotation('free_limit', 1000);
    assert.strictEqual(res.switched, true);
    assert.strictEqual(res.label, 'BackupPro');
    assert.strictEqual(postedMsgs[0].targetOrigin, 'https://claude.ai');
  });

  await t.test('4. cc:message_limit telemetry (within_limit) does not falsely trigger exhaustion while exceeded does', () => {
    const contentCode = fs.readFileSync(path.resolve('extension/content.js'), 'utf8');
    const listeners = [];
    const winObj = {
      location: { href: 'https://claude.ai/chat/123', pathname: '/chat/123', origin: 'https://claude.ai' },
      addEventListener(type, fn) { listeners.push({ type, fn }); },
      postMessage() {}
    };
    const context = vm.createContext({
      window: winObj,
      document: {
        body: { innerText: '' },
        querySelector() { return null; },
        querySelectorAll() { return []; },
        addEventListener() {},
        dispatchEvent() {}
      },
      chrome: {
        runtime: {
          connect() { return { onDisconnect: { addListener() {} } }; },
          onMessage: { addListener() {} },
          sendMessage() {}
        }
      },
      console: { log() {}, warn() {}, error() {} },
      MutationObserver: class { observe() {} disconnect() {} },
      setTimeout, clearTimeout, setInterval: () => 1, clearInterval: () => {},
      Map, Set, JSON, Date, Promise, RegExp
    });
    vm.runInContext(contentCode, context);
    const msgHandler = listeners.find(l => l.type === 'message').fn;

    msgHandler({
      source: winObj,
      data: {
        source: 'cc-fetch-interceptor',
        type: 'cc:message_limit',
        payload: { type: 'message_limit', message_limit: { status: 'within_limit', windows: { '5h': { utilization: 0.04 } } } }
      }
    });
    assert.strictEqual(context.detectClaudeRateOrLengthError(), null, 'Normal within_limit telemetry must NOT trigger limit rotation');

    msgHandler({
      source: winObj,
      data: {
        source: 'cc-fetch-interceptor',
        type: 'cc:message_limit',
        payload: { type: 'message_limit', message_limit: { status: 'exceeded', windows: { '5h': { utilization: 1 } } } }
      }
    });
    const err = context.detectClaudeRateOrLengthError();
    assert.ok(err && err.rateLimited === true, 'Actual exceeded message_limit MUST trigger rateLimited=true');
  });
});
