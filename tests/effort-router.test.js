import test from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { routeEffort, routeNeonEffort, selectEscalationStep } from '../src/core/effort-router.js';
import { runTask } from '../src/core/orchestrator.js';

test('Cognitive Effort Routers (Claude Sonnet 5.5 & Gemini Neon)', async (t) => {
  await t.test('Claude routeEffort still behaves consistently', () => {
    assert.strictEqual(routeEffort({ text: 'Quick check', filesTouched: 1, hasOracle: true }), 'Low');
    assert.strictEqual(routeEffort({ text: 'Fix race condition lock leak', filesTouched: 2 }), 'Extra');
  });

  await t.test('Gemini routeNeonEffort selects Low for small deterministic prompts', () => {
    assert.strictEqual(
      routeNeonEffort({ text: 'Reply with hi', filesTouched: 0, estimatedTokens: 20, hasOracle: true }),
      'Low'
    );
    assert.strictEqual(
      routeNeonEffort({ text: 'Explain helper in file.js', filesTouched: 1, estimatedTokens: 4000, hasOracle: true }),
      'Low'
    );
  });

  await t.test('Gemini routeNeonEffort selects Medium for bounded edits & multi-file tracing (2-9 files or 30K-150K tokens)', () => {
    assert.strictEqual(
      routeNeonEffort({ text: 'Update greet() in target.js', filesTouched: 1, estimatedTokens: 1500, mode: 'edit' }),
      'Medium'
    );
    assert.strictEqual(
      routeNeonEffort({ text: 'Trace imports across 4 modules', filesTouched: 4, estimatedTokens: 25000, mode: 'analysis' }),
      'Medium'
    );
    assert.strictEqual(
      routeNeonEffort({ text: 'Summarize docs', filesTouched: 1, estimatedTokens: 45000, mode: 'analysis' }),
      'Medium'
    );
  });

  await t.test('Gemini routeNeonEffort selects High for >=150K tokens, 10+ files, critical races/security, ambiguity, or failures', () => {
    assert.strictEqual(
      routeNeonEffort({ text: 'Analyze entire repo', filesTouched: 5, estimatedTokens: 200000 }),
      'High'
    );
    assert.strictEqual(
      routeNeonEffort({ text: 'Rename symbol across codebase', filesTouched: 12, estimatedTokens: 40000, mode: 'edit' }),
      'High'
    );
    assert.strictEqual(
      routeNeonEffort({ text: 'Fix race condition in SQLite transaction lease', filesTouched: 2, estimatedTokens: 5000 }),
      'High'
    );
    assert.strictEqual(
      routeNeonEffort({ text: 'Unclear requirement refactor', filesTouched: 2, ambiguous: true, mode: 'edit' }),
      'High'
    );
    assert.strictEqual(
      routeNeonEffort({ text: 'Retry failed edit', filesTouched: 1, mode: 'edit', priorFailures: 1 }),
      'High'
    );
  });

  await t.test('selectEscalationStep steps Kiro -> Antigravity -> Claude -> Gemini on stagnation or tight quota', () => {
    // 1. Different errors without quota exhaustion -> do not escalate
    const noStag = selectEscalationStep({
      currentTier: 'kiro-4.5',
      failureHash: 'h2',
      prevFailureHash: 'h1',
      consecutiveFailures: 1
    });
    assert.strictEqual(noStag.escalate, false);
    assert.strictEqual(noStag.nextTier, 'kiro-4.5');

    // 2. Identical failure hash -> step up one rung
    const step1 = selectEscalationStep({
      currentTier: 'kiro-4.5',
      failureHash: 'h_same',
      prevFailureHash: 'h_same'
    });
    assert.strictEqual(step1.escalate, true);
    assert.strictEqual(step1.nextTier, 'antigravity');

    const step2 = selectEscalationStep({
      currentTier: 'antigravity',
      consecutiveFailures: 2
    });
    assert.strictEqual(step2.escalate, true);
    assert.strictEqual(step2.nextTier, 'claude');

    // 3. Skip EXHAUSTED Claude lane and jump directly to healthy Gemini Neon
    const skipExhausted = selectEscalationStep({
      currentTier: 'antigravity',
      consecutiveFailures: 2,
      quotaLanes: {
        claude: { quota: { zone: 'EXHAUSTED' } },
        gemini: { quota: { zone: 'HEALTHY', neonAvailable: true } }
      }
    });
    assert.strictEqual(skipExhausted.escalate, true);
    assert.strictEqual(skipExhausted.nextTier, 'gemini');

    // 4. Kiro daily credit cap exceeded triggers immediate step up even before stagnation
    const kiroBudgetStep = selectEscalationStep({
      currentTier: 'kiro-4.5',
      kiroBudget: { todayCredits: 5.1 },
      maxDailyKiroCredits: 5.0
    });
    assert.strictEqual(kiroBudgetStep.escalate, true);
    assert.strictEqual(kiroBudgetStep.nextTier, 'antigravity');
  });

  await t.test('runTask routes small 1-file Neon analysis tasks to low effort (not medium)', async () => {
    const dispatches = [];
    await runTask({
      question: 'Summarize what this helper does',
      provider: 'gemini',
      mode: 'analysis',
      files: ['package.json'],
      noBridge: true,
      noAutoStart: true,
      dynamicPrompting: false,
      quotaStates: { gemini: { quota: { zone: 'HEALTHY', neonAvailable: true, remainingPct: 90 } } },
      ensureDaemonFn: async () => ({ running: true }),
      askFn: async (payload) => {
        dispatches.push(payload);
        return { success: true, provider: 'gemini', consultationId: 'c_eff_low', responseText: 'Concise helper summary.' };
      }
    });
    assert.strictEqual(dispatches[0].effort, 'low', 'Single-file Neon analysis must route to low, not medium');
  });

  await t.test('gemini-content.js selectNeonThinkingLevel single-clicks submenu without double-toggle and extracts hidden-tab text', async () => {
    const code = fs.readFileSync(path.resolve('extension/gemini-content.js'), 'utf-8');
    let menuOpen = false;
    let submenuOpen = false;
    let selectedLevel = 'medium';
    let pickerClicks = 0;

    const mkVisibleEl = ({ tagName = 'BUTTON', role = 'menuitem', txt = '', aria = '', listeners = {}, getAttr = null } = {}) => ({
      tagName,
      offsetWidth: 80,
      offsetHeight: 28,
      getBoundingClientRect: () => ({ left: 10, top: 10, width: 80, height: 28 }),
      getClientRects: () => [{ left: 10, top: 10, width: 80, height: 28 }],
      get innerText() { return txt; },
      getAttribute: (k) => {
        if (getAttr) {
          const v = getAttr(k);
          if (v !== undefined) return v;
        }
        if (k === 'role') return role;
        if (k === 'aria-label') return aria;
        return null;
      },
      closest: () => null,
      dispatchEvent: (ev) => {
        if (ev && ev.type === 'click' && listeners.click) listeners.click();
        return true;
      },
      click: () => {
        if (listeners.click) listeners.click();
      }
    });

    const picker = mkVisibleEl({
      tagName: 'BUTTON',
      role: 'button',
      txt: 'GeminiNeon',
      aria: 'Model picker',
      listeners: {
        click: () => {
          pickerClicks++;
          menuOpen = !menuOpen;
          if (!menuOpen) submenuOpen = false;
        }
      },
      getAttr: (k) => (k === 'aria-expanded' ? String(menuOpen) : undefined)
    });

    const thinkingTrigger = mkVisibleEl({
      role: 'menuitem',
      txt: 'Thinking level\nMedium',
      listeners: {
        click: () => {
          submenuOpen = !submenuOpen;
        }
      }
    });

    const levelItems = ['Low', 'Medium', 'High'].map((lvl) => mkVisibleEl({
      role: 'menuitemradio',
      txt: lvl,
      listeners: {
        click: () => {
          selectedLevel = lvl.toLowerCase();
          submenuOpen = false;
          menuOpen = false;
        }
      },
      getAttr: (k) => (k === 'aria-checked' ? String(selectedLevel === lvl.toLowerCase()) : undefined)
    }));

    const ctx = vm.createContext({
      window: {
        location: { href: 'https://gemini.google.com/app', pathname: '/app' },
        getComputedStyle: () => ({ display: 'block', visibility: 'visible', opacity: '1' }),
        addEventListener() {}
      },
      document: {
        visibilityState: 'hidden',
        body: { innerText: '' },
        querySelector: () => null,
        querySelectorAll: (sel) => {
          const s = String(sel || '');
          if (s.includes('.cdk-overlay-container')) {
            if (!menuOpen) return [];
            return submenuOpen ? [thinkingTrigger, ...levelItems] : [thinkingTrigger];
          }
          return [];
        },
        createElement: () => ({ style: {} }),
        head: { appendChild() {} },
        dispatchEvent() {}
      },
      chrome: {
        runtime: {
          connect: () => ({ onDisconnect: { addListener() {} } }),
          onMessage: { addListener() {} },
          sendMessage: (_m, cb) => cb && cb({ ok: true })
        },
        storage: { local: { get: (_k, cb) => cb && cb({}), set() {} } }
      },
      MouseEvent: class { constructor(type) { this.type = type; } },
      PointerEvent: class { constructor(type) { this.type = type; } },
      KeyboardEvent: class { constructor(type) { this.type = type; } },
      MutationObserver: class { observe() {} disconnect() {} },
      console: { log() {}, warn() {}, error() {} },
      setTimeout, clearTimeout, setInterval: () => 1, clearInterval: () => {},
      globalThis: {}
    });
    ctx.globalThis = ctx;
    vm.runInContext(code, ctx);

    const res = await ctx.selectNeonThinkingLevel('high', picker);
    assert.strictEqual(res.appliedInUi, true, 'Must apply Neon thinking level in UI via single click');
    assert.strictEqual(res.level, 'high');
    assert.strictEqual(selectedLevel, 'high');
    assert.strictEqual(pickerClicks, 1, 'Must click picker ONCE and not double-toggle menu closed');

    // Hidden-tab textContent fallback when innerText returns ""
    const occludedMd = {
      innerText: '',
      textContent: 'Verified architectural finding from Neon.',
      querySelectorAll: () => [],
      cloneNode: () => ({
        querySelectorAll: () => [],
        innerText: '',
        textContent: 'Verified architectural finding from Neon.'
      })
    };
    const occludedResp = {
      innerText: '',
      querySelector: (sel) => (String(sel).includes('.markdown') ? occludedMd : null),
      querySelectorAll: (sel) => (String(sel).includes('.markdown') ? [occludedMd] : [])
    };
    assert.strictEqual(ctx.extractGeminiAnswerText(occludedResp), 'Verified architectural finding from Neon.');
  });
});
