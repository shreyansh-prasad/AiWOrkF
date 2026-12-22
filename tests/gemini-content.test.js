import test from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import vm from 'node:vm';
import path from 'node:path';
import { packFullRepoForBudget } from '../src/core/repo-explorer.js';

test('Slice 4: Gemini Content Script Logic (Neon Matcher, Hybrid Payload, Text Extractor)', async (t) => {
  const scriptPath = path.resolve('extension/gemini-content.js');
  assert.ok(fs.existsSync(scriptPath), 'extension/gemini-content.js must exist');
  const code = fs.readFileSync(scriptPath, 'utf8');

  // Minimal DOM/Chrome sandbox to evaluate pure helpers inside gemini-content.js
  const context = vm.createContext({
    window: { location: { href: 'https://gemini.google.com/app', pathname: '/app' }, addEventListener() {} },
    document: { body: {}, querySelector: () => null, querySelectorAll: () => [], createElement: () => ({ style: {} }), head: { appendChild() {} } },
    chrome: { runtime: { connect: () => ({ onDisconnect: { addListener() {} } }), onMessage: { addListener() {} }, sendMessage() {} }, storage: { local: { get(_k, cb) { cb && cb({}); }, set() {} } } },
    MutationObserver: class { observe() {} disconnect() {} },
    console: { log() {}, warn() {}, error() {} },
    setTimeout,
    clearTimeout,
    setInterval: () => 1,
    clearInterval: () => {},
    Blob,
    TextEncoder,
    Buffer
  });
  vm.runInContext(code, context);

  await t.test('1. Hybrid payload strategy switches at 50KB threshold', () => {
    const small = 'Hello Neon';
    const large = 'x'.repeat(55 * 1024);
    assert.strictEqual(context.chooseGeminiPayloadMode(small), 'inline');
    assert.strictEqual(context.chooseGeminiPayloadMode(large), 'attachment');
  });

  await t.test('2. Strict "Neon" matcher accepts exact "Neon" first-line and rejects unrelated models', () => {
    assert.strictEqual(context.isExactNeonLabel('Neon'), true);
    assert.strictEqual(context.isExactNeonLabel('Gemini Neon'), true);
    assert.strictEqual(context.isExactNeonLabel('Gemini\nNeon'), true);
    assert.strictEqual(context.isExactNeonLabel('  neon  '), true);
    assert.strictEqual(context.isExactNeonLabel('Neon\n1M context & coding'), true);
    assert.strictEqual(context.isExactNeonLabel('Open mode picker, currently Neon'), true);
    assert.strictEqual(context.isExactNeonLabel('Selected Deeper analysis Neon'), true);
    assert.strictEqual(context.isExactNeonLabel('Deeper analysis\nNeon'), true);
    assert.strictEqual(context.isExactNeonLabel('Open mode picker, currently Auto'), false);
    assert.strictEqual(context.isExactNeonLabel('Auto Adapts to your needs'), false);
    assert.strictEqual(context.isExactNeonLabel('Everyday help Helium New'), false);
    assert.strictEqual(context.isExactNeonLabel('Code and complex work Carbon'), false);
    assert.strictEqual(context.isExactNeonLabel('Gemini Flash'), false);
    assert.strictEqual(context.isExactNeonLabel('Gemini\nFlash'), false);
    assert.strictEqual(context.isExactNeonLabel('Thinking'), false);
    assert.strictEqual(context.isExactNeonLabel('Neon Pro Legacy'), false);
    assert.ok(context.GEMINI_SELECTORS.modelOptions.includes('[role="menuitemradio"]'), 'Inline menuitemradio options must be queried outside cdk-overlay-container');
    assert.ok(context.GEMINI_SELECTORS.modelPickerButton.includes('button[aria-label*="Open mode picker" i]'), 'Open mode picker aria-label fallback must be present');
  });

  await t.test('3. Response extractor ignores thinking blocks & extracts clean final text', () => {
    const fakeThought = { innerText: 'Thinking process step 1...', closest: () => fakeThought };
    const fakeAnswer = { innerText: 'Antigravity Ready\n<result><status>DONE</status></result>', closest: () => null };
    const fakeResp = {
      querySelectorAll(sel) {
        if (sel.includes('markdown')) return [fakeThought, fakeAnswer];
        return [];
      },
      innerText: 'Thinking process...\nAntigravity Ready\n<result><status>DONE</status></result>'
    };
    const out = context.extractGeminiAnswerText(fakeResp);
    assert.ok(!out.includes('Thinking process'), 'Must exclude thinking blocks');
    assert.ok(out.includes('<result><status>DONE</status></result>'));
  });

  await t.test('4. Antigravity chat ID parsing and strict Trusted Types safety', () => {
    assert.strictEqual(/\.innerHTML\s*=/.test(code), false, 'gemini-content.js must remain 100% Trusted Types safe (no innerHTML assignment)');
    assert.strictEqual(context.parseGeminiChatId('https://gemini.google.com/app/abc123def'), 'abc123def');
    assert.strictEqual(context.parseGeminiChatId('https://gemini.google.com/app'), null);
  });

  await t.test('5. Multi-line truncation detector catches cut-off prompts and verifies complete payloads', () => {
    const full = '<consultation id="cli_1" mode="edit">\n<files>\ncode\n</files>\n</consultation>';
    assert.strictEqual(context.isEditorContentComplete(full, '<consultation id="cli_1" mode="edit">'), false);
    assert.strictEqual(context.isEditorContentComplete(full, full), true);
  });

  await t.test('6. Gemini grouping UI removed per user specification', () => {
    assert.strictEqual(code.includes('ag-gemini-group-host'), false, 'Gemini grouping host should be removed');
    assert.strictEqual(code.includes('geminiAntigravityGroup'), false, 'Gemini grouping storage key should be removed');
  });

  await t.test('7. Task-first <=150KB bundle splitter keeps inline Task separate from context_bundle.md', () => {
    assert.strictEqual(typeof context.splitGeminiTaskAndBundle, 'function', 'Must export splitGeminiTaskAndBundle');
    const hugeContext = '<context_data>\n' + 'const line = 1;\n'.repeat(16000) + '\n</context_data>\n<task>Fix bug X</task>';
    const parts = context.splitGeminiTaskAndBundle(hugeContext, 150 * 1024);
    assert.strictEqual(parts.attachmentName, 'context_bundle.md');
    assert.ok(Buffer.byteLength(parts.attachmentText, 'utf8') <= 150 * 1024, 'Attachment bundle must stay <= 150KB');
    assert.ok(parts.inlinePrompt.includes('Fix bug X'), 'Inline composer text must keep Task intact');
    assert.ok(parts.inlinePrompt.includes('context_bundle.md'), 'Inline prompt must reference attached context_bundle.md');
  });

  await t.test('8. Premature "NEED" len=4 and <model-thoughts> sentinel guard prevent early completion', () => {
    assert.strictEqual(typeof context.isGeminiResponseReady, 'function', 'Must export isGeminiResponseReady');
    const thoughtOnly = {
      querySelectorAll(sel) {
        if (sel.includes('markdown')) return [];
        return [];
      },
      innerText: 'Thinking... <<END c1>>\nNEED'
    };
    const ready = context.isGeminiResponseReady(thoughtOnly, {
      hasStopBtn: false,
      hasActionToolbar: false,
      expectedSentinel: '<<END c1>>',
      stableCount: 1,
      minStableTicks: 4
    });
    assert.strictEqual(ready, false, 'Must NOT complete on len=4 "NEED" or sentinel inside thinking text without toolbar/stability');

    const fullAnswer = {
      querySelectorAll(sel) {
        if (sel.includes('markdown')) return [{ innerText: '<result><status>DONE</status><summary>OK</summary></result>\n<<END c1>>', closest: () => null }];
        return [];
      },
      innerText: '<result><status>DONE</status><summary>OK</summary></result>\n<<END c1>>'
    };
    const readyDone = context.isGeminiResponseReady(fullAnswer, {
      hasStopBtn: false,
      hasActionToolbar: true,
      expectedSentinel: '<<END c1>>',
      stableCount: 2,
      minStableTicks: 4
    });
    assert.strictEqual(readyDone, true, 'Should complete once main markdown has closing result + sentinel + toolbar');
  });

  await t.test('9. packFullRepoForBudget defaults to <=150KB with repo index header and zero-gap packing', () => {
    const packed = packFullRepoForBudget(process.cwd());
    assert.ok(packed.usedBytes <= 150 * 1024, `Default bundle must be <= 150KB, got ${packed.usedBytes}`);
    assert.ok(packed.bundle.includes('# Repository Index'), 'Bundle must start with a Repository Index');
  });

  await t.test('10. Settled short plain replies complete without toolbar while premature "NEED" stays blocked', () => {
    const shortReply = {
      querySelectorAll(sel) {
        if (sel.includes('markdown')) return [{ innerText: 'GEMINI_LIVE_OK', closest: () => null }];
        return [];
      },
      innerText: 'GEMINI_LIVE_OK'
    };
    assert.strictEqual(
      context.isGeminiResponseReady(shortReply, {
        hasStopBtn: false,
        hasActionToolbar: false,
        expectedSentinel: '',
        stableCount: 1,
        minStableTicks: 6
      }),
      false,
      'Short reply must wait for stable ticks before settling'
    );
    assert.strictEqual(
      context.isGeminiResponseReady(shortReply, {
        hasStopBtn: false,
        hasActionToolbar: false,
        expectedSentinel: '',
        stableCount: 6,
        minStableTicks: 6
      }),
      true,
      'Settled short plain reply must complete without actionToolbar when no sentinel is expected'
    );

    const bareNeed = {
      querySelectorAll() { return []; },
      innerText: 'NEED'
    };
    assert.strictEqual(
      context.isGeminiResponseReady(bareNeed, {
        hasStopBtn: false,
        hasActionToolbar: false,
        expectedSentinel: '',
        stableCount: 8,
        minStableTicks: 6
      }),
      false,
      'Bare control keyword NEED must stay blocked without </result> or toolbar'
    );
  });

  await t.test('11. recoverAndRetryGeminiSend activates worker tab, fires Angular wake events, and retries send', async () => {
    assert.strictEqual(typeof context.recoverAndRetryGeminiSend, 'function', 'recoverAndRetryGeminiSend helper must exist');
    const dispatched = [];
    const runtimeMsgs = [];
    let focused = false;
    let retryArgs = null;
    const fakeEditor = {
      focus() { focused = true; },
      dispatchEvent(ev) { dispatched.push(ev.type); }
    };

    const ok = await context.recoverAndRetryGeminiSend(fakeEditor, 3, {
      sendRuntimeMessage: async (msg) => {
        runtimeMsgs.push(msg);
        return { ok: true };
      },
      sleepFn: async () => {},
      clickSendFn: async (ed, count) => {
        retryArgs = { ed, count };
        return true;
      }
    });

    assert.strictEqual(ok, true);
    assert.strictEqual(JSON.stringify(runtimeMsgs), JSON.stringify([{ type: 'ACTIVATE_WORKER_TAB' }]));
    assert.strictEqual(focused, true, 'Must re-focus editor during recovery');
    assert.ok(dispatched.includes('input'), 'Must fire input event to wake Angular FormControl');
    assert.strictEqual(retryArgs.ed, fakeEditor);
    assert.strictEqual(retryArgs.count, 3);
  });

  await t.test('12. Placeholder UI headers like "Gemini said" are ignored instead of completing prematurely', () => {
    assert.strictEqual(context.isGeminiUiPlaceholderOnly('Gemini said'), true);
    assert.strictEqual(context.isGeminiUiPlaceholderOnly('Answer now'), true);
    assert.strictEqual(context.isGeminiUiPlaceholderOnly('Real technical analysis'), false);
    const headerOnlyEl = {
      querySelectorAll() { return []; },
      innerText: 'Gemini said'
    };
    assert.strictEqual(context.extractGeminiAnswerText(headerOnlyEl), '');
  });

  await t.test('13. Occluded/minimized CSS reveal truncation falls back to full sanitized textContent', () => {
    context.document.visibilityState = 'hidden';
    const partialMd = {
      innerText: 'Calling',
      textContent: 'Calling window.focus() in a background tab steals focus from the user.',
      closest: () => null,
      cloneNode: () => ({
        querySelectorAll: () => [],
        textContent: 'Calling window.focus() in a background tab steals focus from the user.'
      })
    };
    const respEl = {
      querySelectorAll: (sel) => (String(sel).includes('markdown') ? [partialMd] : [])
    };
    assert.strictEqual(
      context.extractGeminiAnswerText(respEl),
      'Calling window.focus() in a background tab steals focus from the user.'
    );
    delete context.document.visibilityState;
  });
});
