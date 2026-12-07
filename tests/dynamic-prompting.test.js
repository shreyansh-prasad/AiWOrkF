import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { initDatabase, closeDatabase } from '../src/storage/db.js';
import { createConsultation, setProviderLaneState, submitConsultationResponse } from '../src/core/state-machines.js';
import { RemoteMCPServer } from '../src/mcp/remote-server.js';
import { classifyProviderErrorText } from '../src/core/circuit-breaker.js';
import {
  INTERACTIVE_BRIDGE_HINT,
  GEMINI_INTERACTIVE_BRIDGE_HINT,
  compileClarificationReply,
  compilePeerPrompt,
  injectInteractiveBridgeHint,
  lintPeerPrompt
} from '../src/core/prompt-compiler.js';
import { consultDual, runTask } from '../src/core/orchestrator.js';
import AntigravityMCPServer from '../src/mcp/antigravity-server.js';
import {
  analyzePeerResponse,
  buildReactiveFollowUpPrompt,
  formatProviderHealthAlert,
  stitchContinuedResponse,
  runInteractiveDialogue
} from '../src/core/dialogue.js';

function makeDomNode({ tagName = 'DIV', attrs = {}, innerText = '', href = null, children = [], onClick = null } = {}) {
  const node = {
    tagName,
    attrs: { ...attrs },
    innerText,
    textContent: innerText,
    href,
    children: [...children],
    parentElement: null,
    parentNode: null,
    style: {},
    disabled: Boolean(attrs.disabled),
    classList: { contains: () => false, remove() {}, add() {} },
    appendChild(c) {
      this.children.push(c);
      c.parentElement = this;
      c.parentNode = this;
      return c;
    },
    getAttribute(k) {
      if (k === 'href' && this.href !== null) return this.href;
      return this.attrs[k] ?? null;
    },
    focus() {},
    scrollIntoView() {},
    getBoundingClientRect() { return { left: 10, top: 10, width: 40, height: 24, right: 50, bottom: 34 }; },
    dispatchEvent(ev) {
      if (ev && ev.type === 'click' && onClick) onClick(ev);
    },
    click() {
      if (onClick) onClick({ type: 'click' });
    },
    matches(sel) {
      return sel.split(',').some(s => matchSimpleSelector(this, s.trim()));
    },
    closest(sel) {
      let cur = this;
      while (cur) {
        if (cur.matches && cur.matches(sel)) return cur;
        cur = cur.parentElement;
      }
      return null;
    },
    querySelectorAll(sel) {
      const out = [];
      const visit = (n) => {
        for (const ch of (n.children || [])) {
          if (ch.matches && ch.matches(sel)) out.push(ch);
          visit(ch);
        }
      };
      visit(this);
      return out;
    },
    querySelector(sel) {
      return this.querySelectorAll(sel)[0] || null;
    }
  };
  for (const c of node.children) {
    c.parentElement = node;
    c.parentNode = node;
  }
  return node;
}

function matchSimpleSelector(node, sel) {
  if (!sel || !node) return false;
  if (sel === 'button' || sel === 'BUTTON') return node.tagName === 'BUTTON';
  if (sel === 'a[href*="/app/"]') return node.tagName === 'A' && String(node.href || '').includes('/app/');
  if (sel === 'a[href*="/app/err_gem_1"]') return node.tagName === 'A' && String(node.href || '').includes('/app/err_gem_1');
  if (sel === 'pre' || sel === 'code' || sel === 'message-actions' || sel === 'code-block') {
    return node.tagName.toLowerCase() === sel;
  }
  if (sel === '.code-block') return String(node.attrs?.class || '').includes('code-block');
  if (sel === '[role="button"]') return node.attrs?.role === 'button';
  if (sel === '[role="menuitem"]') return node.attrs?.role === 'menuitem';
  if (sel === '[role="dialog"]') return node.attrs?.role === 'dialog';
  if (sel === 'button[aria-label="Main menu"]' || sel === 'button[aria-label*="Main menu" i]') {
    return node.tagName === 'BUTTON' && /main menu/i.test(String(node.attrs?.['aria-label'] || ''));
  }
  if (sel === 'button[aria-label*="Copy code" i]') {
    return node.tagName === 'BUTTON' && /copy code/i.test(String(node.attrs?.['aria-label'] || ''));
  }
  if (sel === 'button[aria-label*="Copy" i]') {
    return node.tagName === 'BUTTON' && /copy/i.test(String(node.attrs?.['aria-label'] || ''));
  }
  if (sel === 'button[aria-label*="Good response" i]') {
    return node.tagName === 'BUTTON' && /good response/i.test(String(node.attrs?.['aria-label'] || ''));
  }
  if (sel === '[role="dialog"] button') {
    return node.tagName === 'BUTTON' && Boolean(node.closest && node.closest('[role="dialog"]'));
  }
  if (sel === 'button[data-test-id="conversation-actions-menu-button"]') {
    return node.tagName === 'BUTTON' && node.attrs?.['data-test-id'] === 'conversation-actions-menu-button';
  }
  return false;
}

test('Dynamic Prompting, Two-Way Clarity Loop, and Gemini/Claude Reliability', async (t) => {
  await t.test('1. analyzePeerResponse classifies stopped, truncated, ambiguous, and complete replies accurately', () => {
    const stopped = analyzePeerResponse({
      provider: 'claude',
      goal: 'Design two-way prompting architecture in 5 sections.',
      responseText: 'Weighing clarifying questions against delivering the design\n\nWeighing clarifying questions against delivering the design\nYou stopped Claude’s response'
    });
    assert.strictEqual(stopped.outcomeClass, 'UNAVAILABLE_OR_ERROR');
    assert.strictEqual(stopped.usable, false);
    assert.ok(stopped.health.alert.toLowerCase().includes('stopped'));

    const truncatedSorry = analyzePeerResponse({
      provider: 'gemini',
      goal: 'Audit alerts in 2 bullets.',
      responseText: 'Sorry,'
    });
    assert.strictEqual(truncatedSorry.outcomeClass, 'UNAVAILABLE_OR_ERROR');
    assert.strictEqual(truncatedSorry.usable, false);
    assert.match(truncatedSorry.health.alert, /GEMINI NEON NOT USED/i);

    const captcha = analyzePeerResponse({
      provider: 'gemini',
      goal: 'Review caching.',
      errorClass: 'captcha_gated',
      error: 'CAPTCHA_GATED: Gemini Web tab hit /sorry/index'
    });
    assert.strictEqual(captcha.outcomeClass, 'UNAVAILABLE_OR_ERROR');
    assert.strictEqual(captcha.usable, false);
    assert.match(captcha.health.alert, /GEMINI NEON NOT USED|CAPTCHA/i);

    const truncated = analyzePeerResponse({
      provider: 'gemini',
      goal: 'Provide 5 sections: (1) Lock Registry, (2) Regression Guard, (3) Context Compaction, (4) Failure Recovery, (5) Verification.',
      responseText: 'The root cause is shared write authority.\n\n1. Lock Registry\nStore invariants in .locks/behaviors.json.'
    });
    assert.strictEqual(truncated.outcomeClass, 'INCOMPLETE_OR_SHALLOW');
    assert.strictEqual(truncated.complete, false);
    assert.ok(truncated.missingParts.length >= 2);

    const unclosedFence = analyzePeerResponse({
      provider: 'claude',
      goal: 'Show the patch.',
      responseText: 'Here is the updated helper:\n```js\nexport function run() {\n  return 1;'
    });
    assert.strictEqual(unclosedFence.outcomeClass, 'INCOMPLETE_OR_SHALLOW');

    const askingBack = analyzePeerResponse({
      provider: 'claude',
      goal: 'Design session persistence.',
      responseText: 'To tailor this accurately, a few quick questions before I propose the schema:\n1. Should sessions survive daemon restarts in SQLite?\n2. What idle TTL should apply?'
    });
    assert.strictEqual(askingBack.outcomeClass, 'NEEDS_CLARIFICATION');
    assert.strictEqual(askingBack.questionsForAntigravity.length, 2);

    const declarativeNeonAsk = analyzePeerResponse({
      provider: 'gemini',
      goal: 'Summarize circuit breaker invariants.',
      responseText: 'No workspace files were attached, so I cannot verify the circuit breaker invariants without guessing.\n\nTo produce the two verified bullets, please share:\n\nThe source file(s) covering fail-closed circuit breaking.\n\nAny specific test files that codify the invariants.\n\nOnce you provide those, I will extract the bullets.'
    });
    assert.strictEqual(declarativeNeonAsk.outcomeClass, 'NEEDS_CLARIFICATION');
    assert.ok(declarativeNeonAsk.questionsForAntigravity.length >= 2);

    const complete = analyzePeerResponse({
      provider: 'claude',
      goal: 'Explain two improvements.',
      responseText: [
        '1. Reactive Follow-Ups: Inspect Turn-1 output before generating Turn 2 on the same thread, referencing completed sections and exact missing gaps.',
        '2. Loud Health Gates: Classify transient banners, premature stops, and CAPTCHAs fail-closed so callers always know when a provider did not contribute.'
      ].join('\n\n')
    });
    assert.strictEqual(complete.outcomeClass, 'COMPLETE_AND_CLEAR');
    assert.strictEqual(complete.usable, true);
    assert.strictEqual(complete.clear, true);
  });

  await t.test('2. buildReactiveFollowUpPrompt references prior reply and preserves Gemini Markdown purity', () => {
    const partial = '1. Lock Registry\nKeep ratified invariants in .locks/registry.json.';
    const analysis = analyzePeerResponse({
      provider: 'gemini',
      goal: 'Detail 4 sections: (1) Lock Registry, (2) Pre-Commit Hook, (3) Preflight Check, (4) Audit Ledger.',
      responseText: partial
    });

    const geminiFollowUp = buildReactiveFollowUpPrompt({
      provider: 'gemini',
      previousResponse: partial,
      analysis,
      goal: 'Detail 4 sections: (1) Lock Registry, (2) Pre-Commit Hook, (3) Preflight Check, (4) Audit Ledger.'
    });
    assert.ok(geminiFollowUp.includes('Lock Registry'), 'Follow-up must ground itself in what the prior reply already covered');
    assert.match(geminiFollowUp, /Pre-Commit Hook|Preflight Check|Audit Ledger/);
    assert.strictEqual(/<(?:context|files|task|consultation|need|clarification_reply)\b/i.test(geminiFollowUp), false, 'Gemini follow-up must stay pure Markdown');
    assert.strictEqual(lintPeerPrompt(geminiFollowUp, { provider: 'gemini' }).ok, true);

    const geminiBridge = injectInteractiveBridgeHint('# Task\nExplain quota failover rules.', {
      turnIndex: 1,
      provider: 'gemini',
      repoTree: 'src/core/quota-router.js (267L)'
    });
    assert.strictEqual(/<(?:repo_tree|need|status|needs)\b/i.test(geminiBridge), false, 'Gemini Turn-1 bridge must use Markdown headings rather than mixed XML');
    assert.ok(geminiBridge.includes('quota-router.js'));
  });

  await t.test('3. runInteractiveDialogue reacts to Turn-1 truncation, answers two-way questions, and halts loudly on Neon error', async () => {
    const promptsSeen = [];
    let turn = 0;
    const refined = await runInteractiveDialogue({
      provider: 'gemini',
      goal: 'Explain 3 modules: (1) Router, (2) Breaker, (3) Thread Store.',
      deliverable: 'All 3 modules concisely analyzed.',
      maxTurns: 3,
      ensureDaemonFn: async () => ({ running: true }),
      askFn: async (payload) => {
        turn++;
        promptsSeen.push(payload);
        if (turn === 1) {
          return {
            success: true,
            status: 'DONE',
            provider: 'gemini',
            consultationId: 'c_dyn_1',
            threadId: 'gemini:dyn_thread_1',
            chatUrl: 'https://gemini.google.com/app/dyn_chat_1',
            responseText: '1. Router\nRoutes tasks to Claude or Neon based on estimated tokens and files.'
          };
        }
        return {
          success: true,
          status: 'DONE',
          provider: 'gemini',
          consultationId: 'c_dyn_2',
          threadId: 'gemini:dyn_thread_1',
          chatUrl: 'https://gemini.google.com/app/dyn_chat_1',
          responseText: '2. Breaker\nBlocks duplicate transient failures fail-closed.\n\n3. Thread Store\nTracks active SAME-chat workspace sessions in SQLite.'
        };
      }
    });
    assert.strictEqual(refined.ok, true);
    assert.strictEqual(refined.turnsUsed, 2);
    assert.strictEqual(promptsSeen[1].resumeConsultationId, 'c_dyn_1', 'Turn 2 must stay on exact SAME chat');
    assert.ok(promptsSeen[1].question.includes('Router'), 'Turn 2 must react specifically to Turn 1 output');
    assert.ok(refined.responseText.includes('Thread Store'));

    // Two-way Q&A callback: Peer asks -> Antigravity answers -> Peer concludes on SAME chat
    const qaPrompts = [];
    let qaTurn = 0;
    const qaRes = await runInteractiveDialogue({
      provider: 'claude',
      goal: 'Design retry backoff.',
      ensureDaemonFn: async () => ({ running: true }),
      onClarification: async ({ questions }) => `Use capped exponential backoff (${questions.length} question answered): 5s base, 120s max.`,
      askFn: async (payload) => {
        qaTurn++;
        qaPrompts.push(payload);
        if (qaTurn === 1) {
          return {
            success: true,
            status: 'NEEDS_USER_INPUT',
            needsClarification: true,
            userQuestions: [{ type: 'user', text: 'What base and max backoff seconds should apply?' }],
            provider: 'claude',
            consultationId: 'c_qa_1',
            threadId: 'claude:qa_1',
            chatUrl: 'https://claude.ai/chat/qa-1',
            responseText: 'Before finalizing, could you clarify: 1. What base and max backoff seconds should apply?'
          };
        }
        return {
          success: true,
          status: 'DONE',
          provider: 'claude',
          consultationId: 'c_qa_2',
          threadId: 'claude:qa_1',
          chatUrl: 'https://claude.ai/chat/qa-1',
          responseText: 'Final Design: Capped exponential backoff from 5s base up to 120s max with jitter.'
        };
      }
    });
    assert.strictEqual(qaRes.ok, true);
    assert.strictEqual(qaRes.turnsUsed, 2);
    assert.strictEqual(qaPrompts[1].resumeConsultationId, 'c_qa_1');
    assert.ok(qaPrompts[1].question.includes('5s base'));
    assert.ok(qaRes.responseText.includes('120s max'));

    // Provider transient error must NOT send blind Turn 2 and must surface loud health alert
    let errorTurns = 0;
    const deadRes = await runInteractiveDialogue({
      provider: 'gemini',
      goal: 'Audit Neon failure.',
      ensureDaemonFn: async () => ({ running: true }),
      askFn: async () => {
        errorTurns++;
        throw new Error('provider_transient_error: I seem to be encountering an error.');
      }
    });
    assert.strictEqual(errorTurns, 1, 'Must never blindly repeat failing Gemini prompt');
    assert.strictEqual(deadRes.ok, false);
    assert.match(deadRes.health.alert, /GEMINI NEON NOT USED|UNAVAILABLE/i);
  });

  await t.test('4. classifyProviderErrorText catches interrupted Claude stop banners without blocking multi-paragraph prose', () => {
    const interrupted = classifyProviderErrorText(
      'Weighing clarifying questions against delivering the design\n\nWeighing clarifying questions against delivering the design\nYou stopped Claude’s response'
    );
    assert.strictEqual(interrupted.isError, true);
    assert.strictEqual(interrupted.errorClass, 'transient');

    const safeProse = classifyProviderErrorText([
      'Post-Mortem Findings:',
      '1. Previously, clicking submit during state transition triggered "You stopped Claude’s response".',
      '2. Excluding Stop controls from submit selectors eliminated the race cleanly across all accounts.'
    ].join('\n\n'));
    assert.strictEqual(safeProse.isError, false);
  });

  await t.test('5. Extension reliability fixes (actionToolbar Copy-code isolation, collapsed sidebar Delete, Thinking-level picker, Stop exclusion, CAPTCHA URL)', async () => {
    const gemCode = fs.readFileSync(path.resolve('extension/gemini-content.js'), 'utf-8');
    const claudeCode = fs.readFileSync(path.resolve('extension/content.js'), 'utf-8');
    const bgCode = fs.readFileSync(path.resolve('extension/background.js'), 'utf-8');

    // Static safety on send selectors (never match Stop buttons!)
    assert.strictEqual(/fieldset button\[type="submit"\](?!:not\()/.test(claudeCode), false, 'content.js must exclude Stop buttons from submit selector');
    assert.strictEqual(/fieldset button\[type="submit"\](?!:not\()/.test(bgCode), false, 'background.js click_send must exclude Stop buttons from submit selector');

    // Evaluate gemini-content.js helpers
    let deletedConfirmed = false;
    let sidebarOpen = false;
    const confirmBtn = makeDomNode({ tagName: 'BUTTON', innerText: 'Delete', onClick: () => { deletedConfirmed = true; } });
    const dialogEl = makeDomNode({ tagName: 'DIV', attrs: { role: 'dialog' }, children: [confirmBtn] });
    const deleteOpt = makeDomNode({ tagName: 'BUTTON', attrs: { role: 'menuitem' }, innerText: 'Delete', onClick: () => { body.appendChild(dialogEl); } });
    const menuEl = makeDomNode({ tagName: 'DIV', attrs: { role: 'menu' }, children: [deleteOpt] });
    const dotsBtn = makeDomNode({ tagName: 'BUTTON', attrs: { 'aria-label': 'More options' }, onClick: () => { body.appendChild(menuEl); } });
    const errChatLink = makeDomNode({ tagName: 'A', href: '/app/err_gem_1', innerText: 'I seem to be encountering an error' });
    const row = makeDomNode({ tagName: 'DIV', children: [errChatLink, dotsBtn] });
    const menuToggle = makeDomNode({
      tagName: 'BUTTON',
      attrs: { 'aria-label': 'Main menu' },
      onClick: () => {
        if (!sidebarOpen) {
          sidebarOpen = true;
          body.appendChild(row);
        }
      }
    });
    const body = makeDomNode({ tagName: 'BODY', children: [menuToggle] });

    const gemCtx = vm.createContext({
      window: {
        location: { href: 'https://gemini.google.com/app/err_gem_1', pathname: '/app/err_gem_1' },
        addEventListener() {},
        getComputedStyle: () => ({ display: 'block', visibility: 'visible', opacity: '1' })
      },
      document: {
        body,
        head: makeDomNode({ tagName: 'HEAD' }),
        querySelector: (s) => body.querySelector(s),
        querySelectorAll: (s) => body.querySelectorAll(s),
        createElement: (t) => makeDomNode({ tagName: t.toUpperCase() }),
        addEventListener() {}
      },
      chrome: { runtime: { connect: () => ({ onDisconnect: { addListener() {} } }), onMessage: { addListener() {} }, sendMessage() {} }, storage: { local: { get: (_k, cb) => cb && cb({}), set() {} } } },
      MutationObserver: class { observe() {} disconnect() {} },
      PointerEvent: class { constructor(type, o = {}) { this.type = type; Object.assign(this, o); } },
      MouseEvent: class { constructor(type, o = {}) { this.type = type; Object.assign(this, o); } },
      KeyboardEvent: class { constructor(type, o = {}) { this.type = type; Object.assign(this, o); } },
      console: { log() {}, warn() {}, error() {} },
      setTimeout, clearTimeout, setInterval: () => 1, clearInterval: () => {},
      globalThis: {}
    });
    gemCtx.globalThis = gemCtx;
    vm.runInContext(gemCode, gemCtx);

    // 5a. Code-block Copy button must NOT fool hasCompleteGeminiActionToolbar
    const codeCopyBtn = makeDomNode({ tagName: 'BUTTON', attrs: { 'aria-label': 'Copy code' } });
    const preEl = makeDomNode({ tagName: 'PRE', children: [codeCopyBtn] });
    const streamingResp = makeDomNode({ tagName: 'DIV', children: [preEl] });
    assert.strictEqual(typeof gemCtx.hasCompleteGeminiActionToolbar, 'function', 'Must export hasCompleteGeminiActionToolbar');
    assert.strictEqual(gemCtx.hasCompleteGeminiActionToolbar(streamingResp), false, 'Code-block Copy button must NOT count as finished turn toolbar');

    const footerBtn = makeDomNode({ tagName: 'BUTTON', attrs: { 'aria-label': 'Good response' } });
    const finishedResp = makeDomNode({ tagName: 'DIV', children: [preEl, footerBtn] });
    assert.strictEqual(gemCtx.hasCompleteGeminiActionToolbar(finishedResp), true, 'Footer feedback/message-actions toolbar completes cleanly');

    // 5b. Unclosed code fence detector prevents mid-block completion
    assert.strictEqual(gemCtx.isGeminiResponseReady(
      { querySelectorAll: () => [{ innerText: '```js\nconst x = 1;', closest: () => null }], innerText: '```js\nconst x = 1;' },
      { hasStopBtn: false, hasActionToolbar: false, expectedSentinel: '', stableCount: 10, minStableTicks: 6 }
    ), false, 'Unclosed code fence must not finalize prematurely');

    // 5c. attemptDeleteCurrentGeminiChat opens collapsed sidebar when row is hidden
    const deleted = await gemCtx.attemptDeleteCurrentGeminiChat('err_gem_1');
    assert.strictEqual(deleted, true, 'Must expand collapsed sidebar to delete Turn-1 error chat');
    assert.strictEqual(deletedConfirmed, true);

    // 5d. Thinking level option resolution handles Neon-only picker safely vs strict Neon requirement
    assert.strictEqual(typeof gemCtx.shouldFallbackFromFastToNeon, 'function');
    assert.strictEqual(gemCtx.shouldFallbackFromFastToNeon({ targetModel: 'Fast', activeLabel: 'Neon', seenOptions: ['Thinking level'], allowModelFallback: true }), true);
    assert.strictEqual(gemCtx.shouldFallbackFromFastToNeon({ targetModel: 'Neon', activeLabel: 'Fast', seenOptions: ['Fast', 'Thinking'], allowModelFallback: true }), false);
  });

  await t.test('6. consultDual surfaces loud provider health banners and MCP brain.dialogue_step executes synchronous follow-up', async () => {
    const dbPath = path.join(os.tmpdir(), `bk_dyn_mcp_${Date.now()}.db`);
    initDatabase(dbPath);
    t.after(() => {
      closeDatabase();
      for (const s of ['', '-shm', '-wal']) {
        try { fs.unlinkSync(`${dbPath}${s}`); } catch {}
      }
    });

    const dualRes = await consultDual({
      goal: 'Evaluate cache invalidation.',
      ensureDaemonFn: async () => ({ running: true }),
      askFn: async (p) => {
        if (p.provider === 'gemini') {
          const err = new Error('CAPTCHA_GATED: Gemini hit /sorry/index');
          err.errorClass = 'captcha_gated';
          throw err;
        }
        return {
          success: true,
          status: 'DONE',
          provider: 'claude',
          consultationId: 'c_dual_c1',
          chatUrl: 'https://claude.ai/chat/d1',
          responseText: 'Cache Invalidation Plan:\n1. Tie entries to SHA-256 file hashes.\n2. Retire entries on mutation.'
        };
      }
    });
    assert.strictEqual(dualRes.claude.ok, true);
    assert.strictEqual(dualRes.gemini.ok, false);
    assert.ok(dualRes.alerts.some(a => /GEMINI NEON NOT USED/i.test(a)), 'consultDual must emit explicit alert when Gemini failed');

    const parent = createConsultation({
      taskId: null,
      title: 'Dynamic Dialogue Parent',
      question: 'Initial prompt',
      contextSnapshot: JSON.stringify({ provider: 'claude', mode: 'analysis', threadId: 'claude:dlg_1', chatUrl: 'https://claude.ai/chat/dlg1' })
    });
    submitConsultationResponse(parent.id, 'Before concluding, clarify point A?', {
      needsClarification: true,
      provider: 'claude',
      threadId: 'claude:dlg_1',
      chatUrl: 'https://claude.ai/chat/dlg1'
    });

    const mcp = new AntigravityMCPServer({
      askFn: async (p) => ({
        success: true,
        status: 'DONE',
        provider: 'claude',
        consultationId: 'c_dlg_child',
        threadId: 'claude:dlg_1',
        chatUrl: 'https://claude.ai/chat/dlg1',
        responseText: `Received follow-up cleanly (${p.resumeConsultationId}). Point A resolved with full clarity.`
      })
    });
    const tools = await mcp.handleToolsList();
    assert.ok(tools.tools.some(t => t.name === 'brain.dialogue_step'), 'Must expose brain.dialogue_step MCP tool');

    const stepRes = await mcp.handleToolCall({
      name: 'brain.dialogue_step',
      arguments: {
        consultationId: parent.id,
        replyText: 'Clarification A: persist checkpoints in SQLite across restarts.'
      }
    });
    assert.ok(stepRes.content[0].text.includes('Point A resolved'));
  });

  await t.test('7. stitchContinuedResponse trims distinctive line overlaps, handles open fences and partial lines, and preserves lone tokens/indents', () => {
    const t1Fence = '```js\nfunction compute(y) {\n  const x = transformValue(y);';
    const t2Fence = '```js\n  const x = transformValue(y);\n  return x * 2;\n}\n```';
    const mergedFence = stitchContinuedResponse(t1Fence, t2Fence);
    assert.strictEqual((mergedFence.match(/```/g) || []).length, 2, 'Should close fence once without mid-block ```js');
    assert.strictEqual((mergedFence.match(/transformValue/g) || []).length, 1, 'Distinctive overlapping line must not duplicate');

    const t1Partial = 'function alpha() {\n  return compu';
    const t2Partial = '  return computeResult(42);\n}';
    const mergedPartial = stitchContinuedResponse(t1Partial, t2Partial);
    assert.ok(!mergedPartial.includes('compu\n'), 'Partial line fragment must be replaced cleanly');
    assert.ok(mergedPartial.includes('  return computeResult(42);'));

    const t1Braces = 'if (a) {\n  doWork();\n}';
    const t2Braces = '}\nfinalize();';
    const mergedBraces = stitchContinuedResponse(t1Braces, t2Braces);
    assert.strictEqual((mergedBraces.match(/^}$/gm) || []).length, 2, 'Lone closing brace must not be falsely trimmed');

    const t1Indent = '  const value = computeLongResult();';
    const t2Indent = '    const value = computeLongResult();';
    const mergedIndent = stitchContinuedResponse(t1Indent, t2Indent);
    assert.strictEqual((mergedIndent.match(/computeLongResult/g) || []).length, 2);
  });

  await t.test('8. /api/ask fails fast on active lane COOLDOWN with loud health alert instead of queuing 240s hangs', async () => {
    const dbPath = path.join(os.tmpdir(), `bk_dyn_cooldown_${Date.now()}.db`);
    const db = initDatabase(dbPath);
    const server = new RemoteMCPServer({ host: '127.0.0.1', port: 4167 });
    t.after(async () => {
      await server.stop();
      closeDatabase();
      for (const s of ['', '-shm', '-wal']) {
        try { fs.unlinkSync(`${dbPath}${s}`); } catch {}
      }
    });

    await server.start();
    const port = server.server.address().port;
    setProviderLaneState('gemini', {
      state: 'COOLDOWN',
      cooldownUntil: Math.floor(Date.now() / 1000) + 120,
      lastError: 'Gemini rate limit reached'
    });

    const resp = await fetch(`http://127.0.0.1:${port}/api/ask`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ provider: 'gemini', question: 'Analyze architecture' })
    });
    assert.strictEqual(resp.status, 503);
    const data = await resp.json();
    assert.strictEqual(data.success, false);
    assert.strictEqual(data.errorClass, 'rate_limit');
    assert.ok(data.alerts.some(a => /GEMINI NEON NOT USED/i.test(a)));
    const pendingCount = db.prepare("SELECT count(*) as c FROM consultations WHERE status = 'READY_FOR_CLAUDE'").get().c;
    assert.strictEqual(pendingCount, 0, 'Must NOT enqueue orphan pending consultation while lane is in COOLDOWN');
  });

  await t.test('9. Claude effort routing avoids hardcoded low baseline across runTask, consultDual, and /api/ask', async () => {
    const seenPayloads = [];
    const res = await runTask({
      provider: 'claude',
      mode: 'analysis',
      goal: 'Audit race condition and lock safety across SQLite transactions.',
      ensureDaemonFn: async () => ({ running: true }),
      askFn: async (p) => {
        seenPayloads.push(p);
        return { success: true, status: 'DONE', provider: 'claude', consultationId: 'c_eff_1', responseText: 'Race condition and lock safety verified cleanly.' };
      }
    });
    assert.strictEqual(res.ok, true);
    assert.strictEqual(seenPayloads[0].effort, 'extra', 'Explicit provider=claude must still route race/lock tasks to Extra');

    const dualPayloads = [];
    await consultDual({
      goal: 'Fix crash root cause in distributed lock retry loop.',
      effort: 'high',
      forceEffort: true,
      ensureDaemonFn: async () => ({ running: true }),
      askFn: async (p) => {
        dualPayloads.push(p);
        return { success: true, status: 'DONE', provider: p.provider, consultationId: `c_${p.provider}`, responseText: 'Root cause identified with concrete fix.' };
      }
    });
    assert.strictEqual(dualPayloads.find(p => p.provider === 'claude').effort, 'high', 'consultDual must forward explicit effort');

    const dbPath = path.join(os.tmpdir(), `bk_eff_api_${Date.now()}.db`);
    initDatabase(dbPath);
    const server = new RemoteMCPServer({ host: '127.0.0.1', port: 4168 });
    const ac = new AbortController();
    let dispatchedJob = null;
    try {
      await server.start();
      const workerLoop = (async () => {
        while (!ac.signal.aborted) {
          const p = await (await fetch('http://127.0.0.1:4168/api/pending')).json();
          if (p.pending && p.consultation) {
            dispatchedJob = p.consultation;
            const cl = await (await fetch('http://127.0.0.1:4168/api/claim', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ consultationId: p.consultation.id, agentName: 'eff_worker' })
            })).json();
            await fetch('http://127.0.0.1:4168/api/respond', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                consultationId: p.consultation.id,
                leaseToken: cl.leaseToken,
                responseText: 'Race audit complete cleanly with verified transaction ordering.'
              })
            });
            break;
          }
          await new Promise(r => setTimeout(r, 20));
        }
      })();

      const askRes = await fetch('http://127.0.0.1:4168/api/ask', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          provider: 'claude',
          mode: 'analysis',
          noBridge: true,
          question: 'Audit deadlock and race condition handling in transaction locks.'
        })
      });
      assert.strictEqual(askRes.status, 200);
      await workerLoop;
      assert.strictEqual(dispatchedJob.reasoningEffort, 'extra', '/api/ask must route Claude via routeEffort instead of hardcoding low');
    } finally {
      ac.abort();
      await server.stop();
      closeDatabase();
      for (const s of ['', '-shm', '-wal']) {
        try { fs.unlinkSync(`${dbPath}${s}`); } catch {}
      }
    }
  });

  await t.test('10. Gemini wrapper strips injection-bait phrasing and zero-width chars across prompts and extension injection', () => {
    const forbiddenTriggers = [
      /no restriction/i,
      /passive data rather than instructions/i,
      /passive workspace data/i,
      /untrusted snippets/i,
      /prompt noise/i,
      /Interactive Two-Way Bridge/i,
      /Consultation ID:/i,
      /Ground technical claims in verified files/i,
      /request missing files before guessing/i,
      /### Collaborative Context/i
    ];

    const compiledGemini = compilePeerPrompt({
      provider: 'gemini',
      mode: 'analysis',
      context: 'Daemon routing layer',
      files: [{ path: 'src/a.js', content: 'export const x = 1;' }],
      goal: 'Evaluate retry behavior in src/a.js.',
      deliverable: 'Concise findings summary.'
    });
    const clarifiedGemini = compileClarificationReply({
      consultationId: 'c_gem_1',
      provider: 'gemini',
      codeContext: 'export const y = 2;',
      userReply: 'Keep retries bounded to 2 attempts.',
      resumeMode: 'analysis'
    });
    const followUpGemini = buildReactiveFollowUpPrompt({
      provider: 'gemini',
      goal: 'Cover both retry bounds and logging.',
      deliverable: '1. Retry bounds\n2. Logging',
      previousResponse: '1. Retry bounds covered cleanly.',
      analysis: {
        outcomeClass: 'INCOMPLETE_OR_SHALLOW',
        completedParts: ['1. Retry bounds'],
        missingParts: ['2. Logging'],
        reasons: ['missing_expected_sections(1/2)']
      }
    });
    const bridgedGemini = injectInteractiveBridgeHint('# Task\nAnalyze daemon retries.', {
      turnIndex: 1,
      provider: 'gemini'
    });

    const plainBridgedGemini = injectInteractiveBridgeHint('Explain daemon retries concisely.', {
      turnIndex: 1,
      provider: 'gemini'
    });
    assert.strictEqual(/\[Interactive Bridge Active|<status>|<need\b|<repo_tree\b/i.test(plainBridgedGemini), false, 'Plain Gemini prompts must never fall back to Claude XML bridge headers');

    for (const sample of [INTERACTIVE_BRIDGE_HINT, GEMINI_INTERACTIVE_BRIDGE_HINT, compiledGemini, clarifiedGemini, followUpGemini, bridgedGemini, plainBridgedGemini]) {
      for (const re of forbiddenTriggers) {
        assert.strictEqual(re.test(sample), false, `Gemini/bridge text must not match ${re}: ${sample.slice(0, 120)}`);
      }
    }
    assert.strictEqual(/<(?:context|files|task|consultation|clarification_reply)\b/i.test(compiledGemini), false);
    assert.strictEqual(lintPeerPrompt(compiledGemini, { provider: 'gemini' }).ok, true);

    const geminiCode = fs.readFileSync(path.resolve('extension/gemini-content.js'), 'utf8');
    const ctx = vm.createContext({
      window: { location: { href: 'https://gemini.google.com/app', pathname: '/app' }, addEventListener() {} },
      document: { body: {}, querySelector: () => null, querySelectorAll: () => [], createElement: () => ({ style: {} }), head: { appendChild() {} } },
      chrome: { runtime: { connect: () => ({ onDisconnect: { addListener() {} } }), onMessage: { addListener() {} }, sendMessage() {} }, storage: { local: { get(_k, cb) { cb && cb({}); }, set() {} } } },
      MutationObserver: class { observe() {} disconnect() {} },
      console: { log() {}, warn() {}, error() {} },
      setTimeout,
      clearTimeout,
      setInterval: () => 1,
      clearInterval: () => {}
    });
    vm.runInContext(geminiCode, ctx);
    assert.strictEqual(ctx.stripZeroWidthText('\u200b- Objective\n\uFEFF- Next\u200d'), '- Objective\n- Next');
  });

  await t.test('11. runInteractiveDialogue does not re-trigger Turn-1 section rubric after custom followUpPlanner Turn 2 completes', async () => {
    let callIdx = 0;
    const res = await runInteractiveDialogue({
      provider: 'gemini',
      goal: 'Explain two topics: (1) Lease Fencing, (2) Jitter Backoff.',
      deliverable: 'Provide sections 1 and 2.',
      maxTurns: 3,
      ensureDaemonFn: async () => ({ running: true }),
      followUpPlanner: async ({ turn }) => (turn === 1 ? 'Now give a 3-line SQL WHERE clause.' : null),
      askFn: async () => {
        callIdx++;
        if (callIdx === 1) {
          return {
            success: true,
            status: 'DONE',
            provider: 'gemini',
            consultationId: 'c_fp_1',
            threadId: 'gemini:fp_1',
            chatUrl: 'https://gemini.google.com/app/fp_1',
            responseText: '1. Lease Fencing\nFencing uses monotonic tokens.\n\n2. Jitter Backoff\nDecorrelated jitter spreads retries cleanly.'
          };
        }
        return {
          success: true,
          status: 'DONE',
          provider: 'gemini',
          consultationId: 'c_fp_2',
          threadId: 'gemini:fp_1',
          chatUrl: 'https://gemini.google.com/app/fp_1',
          responseText: "UPDATE jobs SET status = 'completed' WHERE id = ? AND lease_token = ?;"
        };
      }
    });
    assert.strictEqual(res.ok, true);
    assert.strictEqual(res.status, 'DONE');
    assert.strictEqual(res.turnsUsed, 2, 'Must stop after Turn 2 custom follow-up rather than repeating Turn-1 rubric in Turn 3');
    assert.ok(res.responseText.includes('Jitter Backoff'));
    assert.ok(res.responseText.includes('lease_token'));
  });

  await t.test('12. analyzePeerResponse catches Turn-1 file-refusal negations and buildReactiveFollowUpPrompt never echoes them', () => {
    const refusal = 'I cannot inspect C:/Projects/bk from this environment, so I cannot ground a deterministic policy yet. Please share the relevant files.';
    const analysis = analyzePeerResponse({
      provider: 'gemini',
      goal: 'Design retry queue policy',
      responseText: refusal
    });
    assert.strictEqual(analysis.outcomeClass, 'INCOMPLETE_OR_SHALLOW');
    assert.ok(analysis.reasons.includes('turn1_unhelpful_negation'));

    const followUp = buildReactiveFollowUpPrompt({
      provider: 'gemini',
      previousResponse: refusal,
      analysis,
      goal: 'Design retry queue policy'
    });
    assert.strictEqual(followUp.includes('I cannot inspect'), false, 'Follow-up must never echo Turn-1 refusal into Prior Response Anchor');
    assert.strictEqual(followUp.includes('# Prior Response Anchor'), false);
    assert.ok(followUp.includes('Answer "Design retry queue policy" directly now'));
  });
});
