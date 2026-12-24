// AI Brain — Autonomous Gemini Web (Neon) Content Script
// Injected into https: //gemini.google.com/*
console.log('[AI Brain Bridge] Gemini Content Script active');

// Keep MV3 Service Worker awake while Gemini tab is open
(function keepServiceWorkerAwake() {
  try {
    const port = chrome.runtime.connect({ name: 'claude_wake_port' });
    port.onDisconnect.addListener(() => setTimeout(keepServiceWorkerAwake, 1000));
  } catch {}
})();

var LARGE_PAYLOAD_THRESHOLD_BYTES = 50 * 1024; // 50KB threshold for DataTransfer attachment

// Centralized selector map (ARIA/role/semantic custom tags first for UI stability)
var GEMINI_SELECTORS = {
  editor: [
    'rich-textarea .ql-editor',
    '.ql-editor[contenteditable="true"]',
    'rich-textarea div[contenteditable="true"]',
    'div[contenteditable="true"][role="textbox"]',
    'textarea[aria-label*="prompt" i]'
  ],
  sendButton: [
    'button[aria-label="Send message"]',
    'button[data-test-id="send-button"]',
    'button.send-button',
    'button[aria-label*="Send" i]:not([aria-label*="feedback" i])',
    'button[mattooltip*="Send" i]'
  ],
  stopButton: [
    'button[aria-label*="Stop response" i]',
    'button[aria-label*="Stop generating" i]',
    'button[aria-label="Stop" i]',
    'button[data-test-id="stop-button"]',
    'button[mattooltip*="Stop response" i]',
    'button[mattooltip*="Stop generating" i]'
  ],
  modelPickerButton: [
    'button[data-test-id="bard-mode-menu-button"]',
    'bard-mode-switcher button',
    'button[aria-label*="Open mode picker" i]',
    'button[aria-label*="Switch model" i]',
    'button[aria-label*="model" i]',
    '.logo-pill-btn'
  ],
  modelOptions: [
    '.cdk-overlay-container [role="menuitem"]',
    '.cdk-overlay-container [role="menuitemradio"]',
    '.cdk-overlay-container [role="option"]',
    '.cdk-overlay-pane button',
    '.cdk-overlay-pane [role="button"]',
    '[role="menu"] [role="menuitemradio"]',
    '[role="menuitemradio"]',
    '[role="menuitem"]',
    '[role="option"]'
  ],
  responses: [
    'model-response',
    '.model-response-container',
    '[data-test-id="model-response"]',
    '.response-container'
  ],
  responseMarkdown: [
    'message-content .markdown',
    '.markdown-main-panel',
    'message-content',
    '.model-response-text',
    'div[class*="markdown"]'
  ],
  thinkingContainers: 'thinking-overlay, model-thoughts, [data-test-id*="thought" i], .thoughts-container, .thinking-panel',
  actionToolbar: 'message-actions, button[data-test-id="copy-button"], button[aria-label*="Good response" i], button[aria-label*="Bad response" i]',
  uploadSpinner: '[role="progressbar"], mat-progress-spinner, mat-spinner, .loading-spinner',
  attachmentChip: '[data-test-id*="file" i], .file-chip, .attachment-chip, [aria-label*="brain-context" i], [aria-label*="context_bundle" i]',
  sidebarRoot: 'mat-sidenav, side-navigation-content, nav, bard-sidenav',
  virtualList: 'cdk-virtual-scroll-viewport, infinite-scroller'
};

// Pure helpers (directly unit-tested)
function chooseGeminiPayloadMode(text) {
  const bytes = new TextEncoder().encode(text || '').length;
  return bytes >= LARGE_PAYLOAD_THRESHOLD_BYTES ? 'attachment' : 'inline';
}

function isExactNeonLabel(rawText, targetModel = 'Neon') {
  if (!rawText || typeof rawText !== 'string') return false;
  const lines = rawText
    .split(/\r?\n/)
    .map(s => s.replace(/[\uE000-\uF8FF]/g, '').replace(/\s+/g, ' ').trim())
    .filter(Boolean);
  if (lines.length === 0) return false;
  const firstLine = lines[0].toLowerCase();
  const compactFirst = firstLine.replace(/\s+/g, '');
  const combinedTwo = lines.length >= 2 ? `${lines[0]} ${lines[1]}`.toLowerCase() : firstLine;
  const target = targetModel.toLowerCase();
  const normalizedAll = lines.join(' ').toLowerCase();
  const modePickerMatch = normalizedAll.match(/^open\s+mode\s+picker,\s*currently\s+(.+)$/);
  const effectiveLabel = modePickerMatch ? modePickerMatch[1].trim() : '';
  if (firstLine === target || (target === 'neon' && (
    firstLine === 'gemini neon' ||
    combinedTwo === 'gemini neon' ||
    compactFirst === 'geminineon' ||
    effectiveLabel === 'neon' ||
    effectiveLabel === 'gemini neon' ||
    /^(?:selected\s+)?deeper\s+analysis\s+(?:gemini\s+)?neon$/.test(normalizedAll)
  ))) {
    return true;
  }
  if (target === 'fast' && (
    ['gemini fast', 'flash', 'gemini flash', '2.5 flash', 'gemini 2.5 flash'].includes(firstLine) ||
    ['gemini fast', 'gemini flash'].includes(combinedTwo) ||
    ['geminifast', 'geminiflash'].includes(compactFirst) ||
    ['fast', 'gemini fast', 'flash', 'gemini flash'].includes(effectiveLabel)
  )) {
    return true;
  }
  return false;
}

function isGeminiUiPlaceholderOnly(text) {
  const s = String(text || '').replace(/[\uE000-\uF8FF]/g, '').replace(/\s+/g, ' ').trim();
  return !s || /^(?:gemini\s+said|show\s+thinking|hide\s+thinking|answer\s+now|skip\s+thinking|thinking\.{0,3}|sources|copy|just\s+now)$/i.test(s);
}

function extractNodeTextFallback(node) {
  if (!node) return '';
  if (typeof node.cloneNode !== 'function') return String(node.textContent || '').trim();
  try {
    const clone = node.cloneNode(true);
    for (const dead of Array.from(clone.querySelectorAll(`${GEMINI_SELECTORS.thinkingContainers}, style, script, noscript, svg, button, [role="button"], message-actions`))) {
      dead.remove();
    }
    if (typeof clone.querySelectorAll === 'function') {
      for (const br of Array.from(clone.querySelectorAll('br'))) {
        br.replaceWith('\n');
      }
      for (const blk of Array.from(clone.querySelectorAll('p, li, h1, h2, h3, h4, h5, h6, pre, tr, blockquote'))) {
        blk.append('\n');
      }
    }
    return String(clone.textContent || '')
      .replace(/\n{3,}/g, '\n\n')
      .trim();
  } catch {
    return String(node.textContent || '').trim();
  }
}

function extractGeminiAnswerText(responseEl) {
  if (!responseEl) return '';
  const rawNodes = Array.from(responseEl.querySelectorAll(GEMINI_SELECTORS.responseMarkdown.join(', ')));
  const topNodes = rawNodes.filter(n => {
    if (n.closest && n.closest(GEMINI_SELECTORS.thinkingContainers)) return false;
    return !rawNodes.some(other => other !== n && other.contains && other.contains(n));
  });

  let text = '';
  if (topNodes.length > 0) {
    text = topNodes.map(n => {
      const inner = String(n.innerText || '').trim();
      const fb = extractNodeTextFallback(n);
      const isHidden = typeof document !== 'undefined' && document.visibilityState === 'hidden';
      if (!inner || (fb && fb.length > inner.length + 12 && (isHidden || fb.length >= inner.length * 2))) {
        return fb || inner;
      }
      return inner;
    }).filter(Boolean).join('\n\n').trim();
  } else {
    let hasThinkingOnly = false;
    let thoughtNodes = [];
    try {
      thoughtNodes = Array.from(responseEl.querySelectorAll(GEMINI_SELECTORS.thinkingContainers) || []);
      if (thoughtNodes.length > 0) hasThinkingOnly = true;
    } catch {}
    if (hasThinkingOnly && typeof responseEl.cloneNode === 'function') {
      try {
        const clone = responseEl.cloneNode(true);
        for (const el of Array.from(clone.querySelectorAll(`${GEMINI_SELECTORS.thinkingContainers}, message-actions, button, [role="button"]`))) {
          el.remove();
        }
        const remainder = (clone.innerText || extractNodeTextFallback(clone) || '')
          .replace(/^\s*(Gemini said|Answer now|Show thinking|Hide thinking)\s*$/gim, '')
          .trim();
        if (remainder.length > 0) {
          text = remainder;
        } else {
          return '';
        }
      } catch {
        return '';
      }
    } else if (hasThinkingOnly) {
      return '';
    } else {
      text = responseEl.innerText || '';
    }
  }

  const cleaned = text
    .replace(/[\uE000-\uF8FF]/g, '')
    .replace(/^\s*Gemini said\s*(?:\n+|$)/i, '')
    .replace(/\n\s*(Show thinking|Hide thinking|Sources|Copy|just now)\s*$/gi, '')
    .trim();
  return isGeminiUiPlaceholderOnly(cleaned) ? '' : cleaned;
}

var geminiWakeWaiters = new Set();

function sleep(ms) {
  return new Promise((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      geminiWakeWaiters.delete(onTick);
      clearTimeout(timer);
      resolve();
    };
    const deadline = Date.now() + ms;
    const onTick = () => {
      if (Date.now() >= deadline) finish();
    };
    geminiWakeWaiters.add(onTick);
    const timer = setTimeout(finish, ms);
  });
}

function isElementVisible(el) {
  if (!el) return false;
  try {
    const style = window.getComputedStyle(el);
    if (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0') return false;
    const rect = el.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0;
  } catch {
    return false;
  }
}

function queryFirstVisible(selectors, root = document) {
  for (const sel of selectors) {
    const els = Array.from(root.querySelectorAll(sel));
    const vis = els.find(isElementVisible);
    if (vis) return vis;
  }
  return null;
}

function pointerClick(el) {
  if (!el) return;
  try {
    el.focus();
    const r = el.getBoundingClientRect();
    const x = r.left + r.width / 2;
    const y = r.top + r.height / 2;
    const base = {
      bubbles: true,
      cancelable: true,
      composed: true,
      view: window,
      clientX: x,
      clientY: y,
      button: 0,
      pointerId: 1,
      pointerType: 'mouse',
      isPrimary: true
    };
    el.dispatchEvent(new PointerEvent('pointerover', { ...base, buttons: 0 }));
    el.dispatchEvent(new MouseEvent('mouseover', { ...base, buttons: 0 }));
    el.dispatchEvent(new PointerEvent('pointerdown', { ...base, buttons: 1 }));
    el.dispatchEvent(new MouseEvent('mousedown', { ...base, buttons: 1 }));
    el.dispatchEvent(new PointerEvent('pointerup', { ...base, buttons: 0 }));
    el.dispatchEvent(new MouseEvent('mouseup', { ...base, buttons: 0 }));
    el.dispatchEvent(new MouseEvent('click', { ...base, buttons: 0 }));
  } catch {
    try { el.click(); } catch {}
  }
}

function findGeminiModelPicker() {
  const direct = queryFirstVisible(GEMINI_SELECTORS.modelPickerButton);
  if (direct) return direct;

  // Heuristic fallback: visible button containing common model names or switcher attributes
  return Array.from(document.querySelectorAll('button, [role="button"]')).find(b => {
    if (!isElementVisible(b)) return false;
    const t = (b.innerText || '').trim().toLowerCase();
    const label = (b.getAttribute('aria-label') || '').toLowerCase();
    return label.includes('model') || label.includes('mode') || /^(?:gemini\s*)?(neon|fast|thinking|pro|flash)\b/i.test(t);
  }) || null;
}

function hasCompleteGeminiActionToolbar(responseEl) {
  if (!responseEl || typeof responseEl.querySelectorAll !== 'function') return false;
  if (responseEl.querySelector && responseEl.querySelector('message-actions, button[aria-label*="Good response" i], button[aria-label*="Bad response" i]')) {
    return true;
  }
  const copyButtons = Array.from(responseEl.querySelectorAll('button[data-test-id="copy-button"], button[aria-label*="Copy" i]') || []);
  return copyButtons.some((btn) => {
    const aria = (btn.getAttribute?.('aria-label') || '').toLowerCase();
    if (aria.includes('copy code')) return false;
    if (btn.closest && btn.closest('pre, code, code-block, .code-block')) return false;
    return true;
  });
}

function shouldFallbackFromFastToNeon({ targetModel = 'Neon', activeLabel = '', seenOptions = [], allowModelFallback = true } = {}) {
  if (String(targetModel || '').toLowerCase() !== 'fast') return false;
  if (!allowModelFallback) return false;
  if (!isExactNeonLabel(activeLabel, 'Neon')) return false;
  const opts = Array.isArray(seenOptions) ? seenOptions.map(s => String(s || '').toLowerCase()) : [];
  const hasThinkingOnly = opts.length === 0 || opts.every(o => o.includes('thinking') || o === 'low' || o === 'medium' || o === 'high');
  return hasThinkingOnly;
}

function classifyGeminiPageGate() {
  try {
    const href = (typeof window !== 'undefined' && window.location && window.location.href) ? window.location.href : '';
    const lowerUrl = href.toLowerCase();
    if (lowerUrl.includes('google.com/sorry') || lowerUrl.includes('/sorry/index') || lowerUrl.includes('recaptcha')) {
      return {
        gated: true,
        errorClass: 'captcha_gated',
        deadThread: true,
        error: `CAPTCHA_GATED: Gemini Web hit Google verification (${href}). Solve manually in Chrome.`
      };
    }
    if (lowerUrl.includes('accounts.google.com') || lowerUrl.includes('consent.google.com')) {
      return {
        gated: true,
        errorClass: 'auth_required',
        deadThread: true,
        error: `AUTH_REQUIRED: Gemini Web requires Google sign-in (${href}).`
      };
    }
    if (typeof document !== 'undefined' && document.body) {
      const signInBtn = Array.from(document.querySelectorAll('a, button')).find(el => {
        if (!isElementVisible(el)) return false;
        return /^sign in$/i.test((el.innerText || '').trim());
      });
      if (signInBtn && !queryFirstVisible(GEMINI_SELECTORS.editor)) {
        return {
          gated: true,
          errorClass: 'auth_required',
          deadThread: true,
          error: 'AUTH_REQUIRED: Gemini Web is signed out (Sign in button active).'
        };
      }
    }
  } catch {}
  return { gated: false };
}

async function selectGeminiModel(targetModel = 'Neon', opts = {}) {
  const allowModelFallback = opts.allowModelFallback !== false;
  console.log(`[AI Brain Bridge] [Gemini] Checking model picker for strict "${targetModel}"...`);
  let pickerBtn = null;
  const deadline = Date.now() + 20000;
  while (Date.now() < deadline) {
    pickerBtn = findGeminiModelPicker();
    if (pickerBtn) break;
    await sleep(250);
  }

  if (!pickerBtn) {
    const visBtns = Array.from(document.querySelectorAll('button, [role="button"]'))
      .filter(isElementVisible)
      .slice(0, 8)
      .map(b => (b.getAttribute('aria-label') || b.innerText || '').replace(/\s+/g, ' ').trim().slice(0, 40));
    remoteTrace(`Model picker missing (readyState=${document.readyState}, visBtns=${JSON.stringify(visBtns)})`);
    return { success: false, modelNotFound: true, error: `ModelNotFound: Gemini model picker button not found (required: "${targetModel}")` };
  }

  const initialLabel = (pickerBtn.innerText || pickerBtn.getAttribute('aria-label') || '').replace(/\s+/g, ' ').trim();
  remoteTrace(`Picker button text: "${initialLabel}"`);

  const matchesElementModel = (el, model) => {
    if (!el) return false;
    return (
      isExactNeonLabel(el.innerText || '', model) ||
      isExactNeonLabel(el.getAttribute('aria-label') || '', model)
    );
  };

  if (matchesElementModel(pickerBtn, targetModel)) {
    console.log(`[AI Brain Bridge] [Gemini] "${targetModel}" is already active.`);
    return { success: true, alreadyActive: true };
  }

  // Brief settle on cold page hydration before opening menu
  await sleep(350);

  const findOption = () => {
    for (const sel of GEMINI_SELECTORS.modelOptions) {
      const items = Array.from(document.querySelectorAll(sel));
      const match = items.find(el => isElementVisible(el) && matchesElementModel(el, targetModel));
      if (match) return match;
    }
    return null;
  };

  const listVisibleMenuLabels = () => {
    const labels = [];
    for (const sel of GEMINI_SELECTORS.modelOptions) {
      for (const el of document.querySelectorAll(sel)) {
        if (!isElementVisible(el)) continue;
        const txt = (el.innerText || el.getAttribute('aria-label') || '').replace(/\s+/g, ' ').trim();
        if (txt && !labels.includes(txt)) labels.push(txt);
      }
    }
    return labels;
  };

  const openAndWaitOption = async (waitMs = 2500) => {
    pointerClick(pickerBtn);
    let hit = findOption();
    if (hit) return hit;
    return await new Promise((resolve) => {
      let done = false;
      const obs = new MutationObserver(() => {
        const found = findOption();
        if (found && !done) {
          done = true;
          obs.disconnect();
          resolve(found);
        }
      });
      obs.observe(document.body, { childList: true, subtree: true });
      setTimeout(() => {
        if (!done) {
          done = true;
          obs.disconnect();
          resolve(findOption());
        }
      }, waitMs);
    });
  };

  let targetOpt = await openAndWaitOption(2500);
  if (!targetOpt && listVisibleMenuLabels().length === 0) {
    // Native click fallback if Angular overlay didn't open on synthetic pointer events
    try { pickerBtn.click(); } catch {}
    await sleep(600);
    targetOpt = findOption();
  }

  if (!targetOpt) {
    const seenOptions = listVisibleMenuLabels();
    remoteTrace(`Picker menu options seen: ${JSON.stringify(seenOptions)}`);
    try { document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', keyCode: 27, bubbles: true })); } catch {}
    if (shouldFallbackFromFastToNeon({ targetModel, activeLabel: initialLabel, seenOptions, allowModelFallback })) {
      remoteTrace(`Downgraded "Fast" unavailable in Neon-only menu (${JSON.stringify(seenOptions)}); keeping active Neon at Low thinking.`);
      return { success: true, alreadyActive: true, usedFallbackModel: 'Neon', seenOptions };
    }
    return { success: false, modelNotFound: true, error: `ModelNotFound: "${targetModel}" option not found in Gemini picker (picker="${initialLabel}", options=${JSON.stringify(seenOptions)})` };
  }

  pointerClick(targetOpt);
  try { targetOpt.click(); } catch {}
  await sleep(300);

  // Re-verify picker label switched cleanly to targetModel
  const afterBtn = findGeminiModelPicker();
  const afterText = afterBtn ? (afterBtn.innerText || afterBtn.getAttribute('aria-label') || '') : '';
  if (!matchesElementModel(afterBtn, targetModel)) {
    return {
      success: false,
      modelNotFound: true,
      error: `ModelNotFound: Selected "${targetModel}" but active label reads "${afterText.trim() || 'unknown'}"`
    };
  }

  console.log(`[AI Brain Bridge] [Gemini] Strictly verified active model: "${targetModel}".`);
  return { success: true };
}

function isEditorContentComplete(expected, actual) {
  const normExpected = (expected || '').replace(/\s+/g, '');
  const normActual = (actual || '').replace(/\s+/g, '');
  if (!normExpected) return true;
  if (normActual.length < normExpected.length * 0.85) return false;
  const tail = normExpected.slice(-24);
  return normActual.includes(tail);
}

function populateQuillParagraphs(editor, text) {
  while (editor.firstChild) editor.removeChild(editor.firstChild);
  const frag = typeof document.createDocumentFragment === 'function' ? document.createDocumentFragment() : null;
  const target = frag || editor;
  const lines = (text || '').split(/\r?\n/);
  for (const line of lines) {
    const p = document.createElement('p');
    if (line.length > 0) {
      p.appendChild(document.createTextNode(line));
    } else {
      p.appendChild(document.createElement('br'));
    }
    target.appendChild(p);
  }
  if (frag) editor.appendChild(frag);
  if (editor.classList) editor.classList.remove('ql-blank');
  editor.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: String(text || '').slice(-32) }));
  editor.dispatchEvent(new Event('change', { bubbles: true }));
}

function splitGeminiTaskAndBundle(promptText, maxBundleBytes = 150 * 1024) {
  const raw = String(promptText || '');
  const encoder = new TextEncoder();

  // Extract inline Task / Goal first while moving heavy XML/Markdown reference blocks into context_bundle.md
  const heavyBlocks = [];
  let strippedTask = raw.replace(/<(context_data|files|full_repository|clarification_context|repo_tree)>[\s\S]*?<\/\1>/gi, (match) => {
    heavyBlocks.push(match);
    return '';
  });
  strippedTask = strippedTask.replace(/^(?:# Reference Files[^\n]*\n|# Repo Tree\n```text[\s\S]*?```)[\s\S]*?(?=\n---\n|\n# Task\b|$)/gim, (match) => {
    if (match.trim().length > 2000) {
      heavyBlocks.push(match.trim());
      return '';
    }
    return match;
  }).replace(/^\s*---\s*/gm, '').trim();

  let inlinePrompt = strippedTask || 'Execute all instructions from the attached context_bundle.md file.';
  if (heavyBlocks.length > 0 || encoder.encode(raw).length >= LARGE_PAYLOAD_THRESHOLD_BYTES) {
    if (!inlinePrompt.includes('context_bundle.md')) {
      inlinePrompt = `${inlinePrompt}\n\nContext attached in context_bundle.md — read and execute the Task above.`;
    }
  }
  if (encoder.encode(inlinePrompt).length > 16 * 1024) {
    inlinePrompt = inlinePrompt.slice(0, 12000) + '\n\n[Full details attached in context_bundle.md]';
  }

  let attachmentText = heavyBlocks.length > 0 ? heavyBlocks.join('\n\n') : raw;
  const maxContentBytes = Math.max(4096, maxBundleBytes - 128);
  if (encoder.encode(attachmentText).length > maxContentBytes) {
    // Binary/byte-safe slice preserving valid UTF-8 characters on newline boundary
    let lo = 0;
    let hi = attachmentText.length;
    while (lo < hi) {
      const mid = Math.ceil((lo + hi) / 2);
      if (encoder.encode(attachmentText.slice(0, mid)).length <= maxContentBytes) lo = mid;
      else hi = mid - 1;
    }
    const cut = attachmentText.lastIndexOf('\n', lo);
    attachmentText = attachmentText.slice(0, cut > 512 ? cut : lo) + '\n\n[Trimmed to <=150KB Gemini ceiling]';
  }

  return {
    inlinePrompt,
    attachmentName: 'context_bundle.md',
    attachmentText
  };
}

function isGeminiResponseReady(responseEl, opts = {}) {
  const {
    hasStopBtn = false,
    hasActionToolbar = false,
    expectedSentinel = '',
    stableCount = 0,
    minStableTicks = 6
  } = opts;

  if (!responseEl || hasStopBtn) return false;
  const text = extractGeminiAnswerText(responseEl);
  if (!text) return false;

  const trimmed = text.trim();
  const hasClosingResult = /<\/result>/i.test(trimmed);
  const hasOpeningResult = /<result\b/i.test(trimmed);

  if (trimmed.length <= 24 && /[,:\-—]$/.test(trimmed) && !hasClosingResult) {
    return false;
  }

  // Reject incomplete short tokens (e.g. "NEED" len=4 emitted before streaming stabilizes)
  // while allowing settled plain short answers when no XML sentinel is expected.
  if (trimmed.length <= 16 && !hasClosingResult && !hasActionToolbar) {
    if (expectedSentinel || /^(NEED|DONE|CANNOT)$/i.test(trimmed) || stableCount < minStableTicks) {
      return false;
    }
  }

  // If XML result started, never complete until </result> arrives
  if (hasOpeningResult && !hasClosingResult) {
    return false;
  }

  // If Markdown code fence started, never prematurely finalize mid-code-block unless footer toolbar confirms completion
  const fenceMatches = trimmed.match(/```/g) || [];
  if (fenceMatches.length % 2 === 1 && !hasActionToolbar) {
    return false;
  }

  if (expectedSentinel) {
    const endsWithSentinel = trimmed.endsWith(expectedSentinel);
    if (endsWithSentinel && (hasActionToolbar || hasClosingResult || stableCount >= minStableTicks)) {
      return true;
    }
    return hasClosingResult && hasActionToolbar && stableCount >= Math.max(3, minStableTicks);
  }

  if (hasActionToolbar && stableCount >= 2) return true;
  return stableCount >= minStableTicks;
}

function stripZeroWidthText(s) {
  return String(s || '').replace(/[\u200B-\u200D\uFEFF]/g, '');
}

function cleanEditorZeroWidthNodes(editor) {
  try {
    if (!editor || typeof document === 'undefined' || typeof document.createTreeWalker !== 'function' || typeof NodeFilter === 'undefined') return;
    const walker = document.createTreeWalker(editor, NodeFilter.SHOW_TEXT);
    let node;
    while ((node = walker.nextNode())) {
      const v = node.nodeValue || '';
      if (/[\u200B-\u200D\uFEFF]/.test(v) && v.replace(/[\u200B-\u200D\uFEFF]/g, '').length > 0) {
        node.nodeValue = v.replace(/[\u200B-\u200D\uFEFF]/g, '');
      }
    }
  } catch {}
}

async function setEditorInlineText(editor, text) {
  const cleanRaw = stripZeroWidthText(text);
  editor.focus();
  const selectAndDelete = () => {
    try {
      const sel = window.getSelection();
      const range = document.createRange();
      range.selectNodeContents(editor);
      sel.removeAllRanges();
      sel.addRange(range);
      document.execCommand('delete', false, null);
    } catch {}
  };

  // 1. Prefer MAIN-world paste / fragment population with hard timeout so background/large inputs never wedge IPC
  selectAndDelete();
  if (typeof chrome !== 'undefined' && chrome.runtime && typeof chrome.runtime.sendMessage === 'function') {
    const mainRes = await sendRuntimeMessageSafe(
      { type: 'EXECUTE_MAIN_WORLD_ATTACH', text: cleanRaw, mode: 'inline_paste' },
      5000
    );
    await sleep(120);
    cleanEditorZeroWidthNodes(editor);
    if (mainRes && mainRes.ok && isEditorContentComplete(cleanRaw, editor.innerText)) {
      remoteTrace(`Inline inject via ${mainRes.method || 'main'} (len=${cleanRaw.length})`);
      return true;
    }
  }

  // 2. Single-shot synchronous execCommand('insertText') fallback only for short prompts (<= 2KB)
  if (cleanRaw.length <= 2000) {
    selectAndDelete();
    try {
      document.execCommand('insertText', false, cleanRaw);
      cleanEditorZeroWidthNodes(editor);
      editor.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: cleanRaw.slice(-32) }));
      editor.dispatchEvent(new Event('change', { bubbles: true }));
      await sleep(80);
      if (isEditorContentComplete(cleanRaw, editor.innerText)) {
        remoteTrace(`Inline inject via execCommand (len=${cleanRaw.length})`);
        return true;
      }
    } catch {}
  }

  // 3. Fast batched DocumentFragment paragraph construction + native 1-char dirty nudge
  populateQuillParagraphs(editor, cleanRaw);
  cleanEditorZeroWidthNodes(editor);
  try {
    const sel = window.getSelection();
    const r = document.createRange();
    r.selectNodeContents(editor);
    r.collapse(false);
    sel.removeAllRanges();
    sel.addRange(r);
    document.execCommand('insertText', false, ' ');
    document.execCommand('delete', false, null);
  } catch {}
  cleanEditorZeroWidthNodes(editor);
  await sleep(100);
  return isEditorContentComplete(cleanRaw, editor.innerText);
}

async function attachLargePayload(editor, promptText) {
  const { inlinePrompt, attachmentName, attachmentText } = splitGeminiTaskAndBundle(promptText, 150 * 1024);
  await setEditorInlineText(editor, inlinePrompt);
  await sleep(100);

  const hasAttachmentIndicator = () => {
    try {
      return Array.from(document.querySelectorAll(GEMINI_SELECTORS.attachmentChip)).some(isElementVisible);
    } catch {
      return false;
    }
  };

  // 1. Prefer MAIN-world attachment via background scripting helper (bypasses isolated-world event filter)
  const mainResult = await sendRuntimeMessageSafe(
    { type: 'EXECUTE_MAIN_WORLD_ATTACH', text: attachmentText, filename: attachmentName },
    8000
  );

  await sleep(400);

  // 2. Isolated-world fallback if needed
  if (!mainResult.ok && !hasAttachmentIndicator()) {
    try {
      const dt = new DataTransfer();
      dt.items.add(new File([attachmentText], attachmentName, { type: 'text/markdown' }));
      editor.focus();
      editor.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
      await sleep(250);

      if (!hasAttachmentIndicator()) {
        editor.dispatchEvent(new DragEvent('drop', { dataTransfer: dt, bubbles: true, cancelable: true }));
        await sleep(250);
      }

      if (!hasAttachmentIndicator()) {
        const fileInput = document.querySelector('input[type="file"]');
        if (fileInput) {
          fileInput.files = dt.files;
          fileInput.dispatchEvent(new Event('change', { bubbles: true }));
        }
      }
    } catch (e) {
      console.warn('[AI Brain Bridge] [Gemini] Isolated attachment warning:', e.message);
    }
  }

  // Wait for upload progress spinner to vanish & Send button to enable (max 15s)
  const start = Date.now();
  while (Date.now() - start < 15000) {
    const spinner = document.querySelector(GEMINI_SELECTORS.uploadSpinner);
    const sendBtn = queryFirstVisible(GEMINI_SELECTORS.sendButton);
    const sendReady = sendBtn && !sendBtn.disabled && sendBtn.getAttribute('aria-disabled') !== 'true';
    if ((!spinner || !isElementVisible(spinner)) && sendReady) {
      break;
    }
    await sleep(150);
  }
}

async function injectGeminiPayload(editor, promptText) {
  const mode = chooseGeminiPayloadMode(promptText);
  if (mode === 'attachment') {
    console.log(`[AI Brain Bridge] [Gemini] Large context (${promptText.length} chars >= 50KB): keeping Task inline & attaching context_bundle.md <=150KB...`);
    await attachLargePayload(editor, promptText);
    return true;
  } else {
    console.log(`[AI Brain Bridge] [Gemini] Inline prompt (${promptText.length} chars < 50KB)...`);
    const ok = await setEditorInlineText(editor, promptText);
    if (!ok) {
      throw new Error('Gemini editor truncated prompt before Send');
    }
    return true;
  }
}

function getGeminiResponses() {
  for (const sel of GEMINI_SELECTORS.responses) {
    const els = Array.from(document.querySelectorAll(sel));
    if (els.length > 0) return els;
  }
  return [];
}

let lastReportedGeminiQuotaAt = 0;

function extractGeminiQuotaTelemetry() {
  const txt = (typeof document !== 'undefined' && document.body && document.body.innerText)
    ? String(document.body.innerText)
    : '';
  const lower = txt.toLowerCase();

  let rateLimited = false;
  if (
    lower.includes('reached your limit') ||
    lower.includes('limit of messages') ||
    lower.includes('usage limit') ||
    lower.includes('out of messages') ||
    lower.includes('neon limit reached')
  ) {
    rateLimited = true;
  }

  let neonAvailable = !rateLimited;
  try {
    if (typeof document !== 'undefined' && document.querySelectorAll) {
      const options = document.querySelectorAll(GEMINI_SELECTORS.modelOptions.join(', '));
      for (const el of options) {
        const label = ((el.innerText || '') + ' ' + (el.getAttribute && el.getAttribute('aria-label') || '')).toLowerCase();
        if (label.includes('neon')) {
          const isDisabled = Boolean(el.disabled)
            || (el.getAttribute && el.getAttribute('aria-disabled') === 'true')
            || label.includes('limit reached')
            || label.includes('unavailable');
          if (isDisabled) neonAvailable = false;
        }
      }
    }
  } catch {}

  let remainingPrompts = null;
  const promptMatch = txt.match(/(?:you have|only)?\s*(\d+)\s+(?:(?:neon|pro|thinking)\s+)?(?:message|prompt|turn|use)s?\s+(?:left|remaining)/i);
  if (promptMatch) {
    remainingPrompts = Math.max(0, Number(promptMatch[1]));
    if (remainingPrompts === 0) {
      rateLimited = true;
      neonAvailable = false;
    }
  }

  let remainingPct = null;
  if (rateLimited || !neonAvailable) {
    remainingPct = 0;
  } else {
    const pctLeftMatch = txt.match(/(\d{1,3})%\s+(?:quota\s+)?(?:remaining|left)/i);
    const pctUsedMatch = txt.match(/(\d{1,3})%\s+of\s+(?:your\s+)?(?:daily\s+)?(?:quota|limit)\s+used/i);
    if (pctLeftMatch) {
      remainingPct = Math.max(0, Math.min(100, Number(pctLeftMatch[1])));
    } else if (pctUsedMatch) {
      remainingPct = Math.max(0, Math.min(100, 100 - Number(pctUsedMatch[1])));
    }
  }

  return {
    remainingPct,
    remainingPrompts,
    neonAvailable,
    rateLimited,
    updatedAt: Math.floor(Date.now() / 1000)
  };
}

function reportGeminiQuota(force = false) {
  const now = Date.now();
  if (!force && (now - lastReportedGeminiQuotaAt) < 45000) return null;
  lastReportedGeminiQuotaAt = now;
  const quota = extractGeminiQuotaTelemetry();
  try {
    if (typeof chrome !== 'undefined' && chrome.runtime && typeof chrome.runtime.sendMessage === 'function') {
      chrome.runtime.sendMessage({ type: 'REPORT_PROVIDER_QUOTA', provider: 'gemini', quota }, () => {
        void (chrome.runtime && chrome.runtime.lastError);
      });
    }
  } catch {}
  return quota;
}

function checkGeminiRateLimit() {
  const txt = (document.body.innerText || '').toLowerCase();
  if (txt.includes('reached your limit') || txt.includes('limit of messages') || txt.includes('usage limit')) {
    reportGeminiQuota(true);
    return 'Gemini rate limit reached';
  }
  return null;
}

const GEMINI_TRANSIENT_ERROR_PATTERNS = [
  /^i\s+(?:seem\s+to\s+be\s+|appear\s+to\s+be\s+)?(?:encountered|encountering|experiencing)\s+(?:an\s+)?error(?:\b|\s|\.)/i,
  /^sorry,?\s+something went wrong\.?/i,
  /^i(?:'|’)m having (?:a hard time|trouble|difficulty)\s+fulfilling\b/i,
  /^there was an error generating (?:a |this )?response\.?$/i,
  /^couldn(?:'|’)t generate a response\.?$/i,
  /^something went wrong\.?\s*(?:please try again(?: later)?\.?|try again\.?)?$/i,
  /^an error occurred while (?:generating|processing)(?: your request)?\.?$/i,
  /^unable to generate (?:a |this )?response\.?\s*(?:please try again\.?)?$/i
];

function classifyGeminiErrorText(text, opts = {}) {
  const raw = String(text || '').trim();
  const { isErrorDomNode = false, expectedSentinel = '' } = opts || {};
  if (!raw) {
    return { isError: true, errorClass: 'transient', retryable: true, reason: 'empty_response' };
  }
  const lower = raw.toLowerCase();
  if ((lower.includes('reached your limit') || lower.includes('limit of messages') || lower.includes('usage limit')) && raw.length < 320 && !/<result\b/i.test(raw)) {
    return { isError: true, errorClass: 'rate_limit', retryable: true, reason: 'provider_rate_limit' };
  }
  if (isErrorDomNode) {
    return { isError: true, errorClass: 'transient', retryable: true, reason: 'provider_transient_error' };
  }
  const cleanedLines = raw
    .split(/\r?\n/)
    .map(l => l.trim())
    .filter(l => l.length > 0 && !/^(try again|retry|regenerate)$/i.test(l));
  const singleText = cleanedLines.join(' ').trim();

  const hasStructuredResult = /<result\b[\s\S]*<\/result>/i.test(raw);
  const hasExpectedSentinel = expectedSentinel && raw.endsWith(expectedSentinel);
  if ((hasStructuredResult || hasExpectedSentinel) && singleText.length > 260) {
    return { isError: false, errorClass: null, retryable: false, reason: null };
  }

  if (singleText.length <= 240 && cleanedLines.length <= 3) {
    if (singleText.length <= 24 && /^(?:sorry[,!.]*|error[,!.]*|oops[,!.]*)$/i.test(singleText)) {
      return { isError: true, errorClass: 'transient', retryable: true, reason: 'provider_transient_error' };
    }
    for (const pat of GEMINI_TRANSIENT_ERROR_PATTERNS) {
      if (pat.test(singleText)) {
        return { isError: true, errorClass: 'transient', retryable: true, reason: 'provider_transient_error' };
      }
    }
  }
  return { isError: false, errorClass: null, retryable: false, reason: null };
}

async function waitForGeminiResponse(initialCount, timeoutMs = 240000, expectedSentinel = '', effort = 'medium', baseline = {}) {
  const baselineLastEl = baseline?.baselineLastEl || null;
  const baselineLastText = String(baseline?.baselineLastText || '');
  const startTime = Date.now();
  let lastTextChangeAt = Date.now();
  let lastText = '';
  let observedTarget = null;
  let observedChatUrl = /\/app\/[a-zA-Z0-9_-]{4,}/.test(window.location.href) ? window.location.href : '';
  let hasStarted = false;
  let stableCount = 0;
  let diagStep = 0;
  let idleNoTextSince = 0;
  let answerNowClicked = false;
  const thinkBudgetMs = effort === 'low' ? 25000 : (effort === 'medium' ? 95000 : 195000);
  const findAnswerNowBtn = () => Array.from(document.querySelectorAll('button, [role="button"]')).find(b => {
    if (!isElementVisible(b)) return false;
    const lbl = (b.innerText || b.getAttribute('aria-label') || '').replace(/[\uE000-\uF8FF]/g, '').replace(/\s+/g, ' ').trim();
    return lbl.length <= 32 && /\b(?:answer\s+now|skip\s+thinking)\b/i.test(lbl);
  }) || null;

  const observer = new MutationObserver(() => {});

  try {
    while (Date.now() - startTime < timeoutMs) {
      await sleep(250);

      if (/\/app\/[a-zA-Z0-9_-]{4,}/.test(window.location.href)) {
        observedChatUrl = window.location.href;
      }

      const rateLimit = checkGeminiRateLimit();
      if (rateLimit) {
        return { rateLimited: true, message: rateLimit };
      }

      const stopBtn = queryFirstVisible(GEMINI_SELECTORS.stopButton);
      const sendBtn = queryFirstVisible(GEMINI_SELECTORS.sendButton);
      if (stopBtn) {
        hasStarted = true;
        stableCount = 0;
        activeGeminiExecutionState.lastProgressAt = Date.now();
      }

      let latestHasToolbar = false;
      const responses = getGeminiResponses();
      const tailCandidate = responses.length > 0 ? responses[responses.length - 1] : null;
      const tailTextNow = tailCandidate ? extractGeminiAnswerText(tailCandidate) : '';
      const hasUpdatedTail = Boolean(
        responses.length > initialCount ||
        (initialCount > 0 && tailCandidate && (
          tailCandidate !== baselineLastEl ||
          (tailTextNow.length > 0 && tailTextNow !== baselineLastText)
        ))
      );
      if (hasUpdatedTail && tailCandidate) {
        const latest = tailCandidate;
        if (observedTarget !== latest) {
          observedTarget = latest;
          observer.disconnect();
          try { observer.observe(latest, { childList: true, subtree: true, characterData: true }); } catch {}
        }

        const currentText = tailTextNow;
        if (currentText.length > 0) hasStarted = true;
        if (currentText !== lastText) {
          lastText = currentText;
          lastTextChangeAt = Date.now();
          stableCount = 0;
          activeGeminiExecutionState.lastProgressAt = lastTextChangeAt;
        } else if (currentText.length > 0 && !stopBtn) {
          stableCount++;
        }

        const hasToolbar = hasCompleteGeminiActionToolbar(latest);
        latestHasToolbar = hasToolbar;
        // On Gemini, the Send button disappears while Stop is active; absent sendBtn does NOT mean idle.
        const isIdleSendPresent = !!(sendBtn && !sendBtn.disabled && sendBtn.getAttribute('aria-disabled') !== 'true');
        const quietMs = Date.now() - lastTextChangeAt;
        const requiredQuietMs = hasToolbar ? 2200 : (isIdleSendPresent ? 9000 : 22000);
        const minTicks = hasToolbar ? 4 : 16;

        if (
          hasStarted &&
          !stopBtn &&
          currentText.length > 0 &&
          quietMs >= requiredQuietMs &&
          isGeminiResponseReady(latest, {
            hasStopBtn: !!stopBtn,
            hasActionToolbar: hasToolbar,
            expectedSentinel,
            stableCount,
            minStableTicks: minTicks
          })
        ) {
          const isErrDom = Boolean(latest.matches && latest.matches('[data-test-id*="error" i], .error, .error-message'));
          let errClass = classifyGeminiErrorText(currentText, { expectedSentinel, isErrorDomNode: isErrDom });
          if (!errClass.isError && currentText.length <= 80) {
            const rawContainer = String(latest.innerText || '').trim();
            if (rawContainer && rawContainer.length <= 260) {
              const containerErr = classifyGeminiErrorText(rawContainer, { expectedSentinel, isErrorDomNode: isErrDom });
              if (containerErr.isError) errClass = containerErr;
            }
          }
          if (errClass.isError) {
            remoteTrace(`Fail-closed Gemini transient error detected (${errClass.reason}): ${currentText.slice(0, 120)}`);
            return {
              success: false,
              transientError: true,
              errorClass: errClass.errorClass === 'rate_limit' ? 'rate_limit' : 'provider_transient_error',
              error: `${errClass.reason}: ${currentText.slice(0, 140)}`,
              responseText: currentText,
              chatUrl: observedChatUrl || window.location.href
            };
          }
          remoteTrace(`Wait completing: hasToolbar=${hasToolbar} sendPresent=${Boolean(sendBtn)} quietMs=${quietMs} stable=${stableCount} len=${currentText.length}`);
          return {
            success: true,
            responseText: currentText,
            chatUrl: observedChatUrl || window.location.href
          };
        }
      }
      const elapsedMs = Date.now() - startTime;
      const diagCheckpoints = [12000, 35000, 70000, 110000, 165000, 215000];
      if (diagStep < diagCheckpoints.length && elapsedMs >= diagCheckpoints[diagStep]) {
        const tagMs = Math.round(elapsedMs / 1000);
        diagStep++;
        const latestEl = hasUpdatedTail ? tailCandidate : null;
        const rawPreview = latestEl ? String(latestEl.innerText || '').replace(/\s+/g, ' ').trim().slice(0, 220) : '';
        const mdNodes = latestEl ? Array.from(latestEl.querySelectorAll(GEMINI_SELECTORS.responseMarkdown.join(', '))) : [];
        const mdCount = mdNodes.length;
        const mdTxts = mdNodes.slice(0, 4).map(n => `${(n.innerText || '').trim().length}/${(n.textContent || '').trim().length}`).join(',');
        const thoughtCount = latestEl ? latestEl.querySelectorAll(GEMINI_SELECTORS.thinkingContainers).length : 0;
        const ansBtn = findAnswerNowBtn();
        const bodyTail = (document.body && document.body.innerText ? document.body.innerText : '').replace(/\s+/g, ' ').slice(-180);
        const respLens = responses.slice(hasUpdatedTail && responses.length <= initialCount ? Math.max(0, responses.length - 1) : initialCount).map(r => extractGeminiAnswerText(r).length).join(',');
        remoteTrace(`Wait diag@${tagMs}s: vis=${document.visibilityState} resp=${responses.length}/${initialCount} upd=${hasUpdatedTail} respLens=[${respLens}] hasStarted=${hasStarted} stop=${Boolean(stopBtn)} send=${Boolean(sendBtn)} md=${mdCount}[${mdTxts}] thought=${thoughtCount} ansNow=${Boolean(ansBtn)} lastLen=${lastText.length} raw=${JSON.stringify(rawPreview)} tail=${JSON.stringify(bodyTail)}`);
      }
      const isDictateVisible = Boolean(queryFirstVisible(['button[aria-label*="Dictate" i]', 'button[aria-label*="Microphone" i]']));
      const isSendEnabled = Boolean(sendBtn && !sendBtn.disabled && sendBtn.getAttribute('aria-disabled') !== 'true');
      const isThinkingVisible = Boolean(queryFirstVisible(['thinking-overlay', 'model-thoughts', '[data-test-id*="thought" i]', '.thoughts-container', '.thinking-panel', 'mat-progress-spinner', 'mat-spinner', '[role="progressbar"]']));
      const isComposerIdle = Boolean(isSendEnabled || (isDictateVisible && !isThinkingVisible && elapsedMs >= 65000));
      if (!stopBtn && !findAnswerNowBtn() && !isThinkingVisible && hasStarted && lastText.length === 0) {
        if (!idleNoTextSince) idleNoTextSince = Date.now();
        const idleThresholdMs = isSendEnabled ? 15000 : (isComposerIdle ? 25000 : 45000);
        if (elapsedMs >= 20000 && Date.now() - idleNoTextSince >= idleThresholdMs) {
          idleNoTextSince = Date.now();
          const latestIdle = responses.length > initialCount ? responses[responses.length - 1] : null;
          const idleRaw = String((latestIdle && latestIdle.innerText) || '').replace(/[\uE000-\uF8FF]/g, '').replace(/\s+/g, ' ').trim();
          const contentEl = latestIdle ? (latestIdle.querySelector('.response-container-content, message-content, model-thoughts') || latestIdle) : null;
          const idleHtml = String((contentEl && contentEl.innerHTML) || '').replace(/\s+/g, ' ');
          const bodyTailNow = (document.body && document.body.innerText ? document.body.innerText : '').replace(/\s+/g, ' ').slice(-240);
          const alertText = Array.from(document.querySelectorAll('[role="alert"], [data-test-id*="error" i], .error-message, .snackbar'))
            .filter(isElementVisible)
            .map(el => (el.innerText || '').replace(/\s+/g, ' ').trim())
            .filter(Boolean)
            .join(' | ');
          remoteTrace(`Gemini idle@${Math.round(elapsedMs / 1000)}s vis=${document.visibilityState} send=${Boolean(sendBtn)} dictate=${isDictateVisible} raw=${JSON.stringify(idleRaw.slice(0, 120))} alert=${JSON.stringify(alertText.slice(0, 120))}`);
          remoteTrace(`Gemini idleBodyTail: ${bodyTailNow}`);
          remoteTrace(`Gemini idleContentHTML: ${idleHtml.slice(0, 360)}`);
          const errCandidate = alertText || (!isGeminiUiPlaceholderOnly(idleRaw) ? idleRaw : '');
          if (errCandidate) {
            const bodyErr = classifyGeminiErrorText(errCandidate, { expectedSentinel });
            if (bodyErr.isError && bodyErr.reason !== 'empty_response') {
              return {
                success: false,
                transientError: true,
                errorClass: bodyErr.errorClass === 'rate_limit' ? 'rate_limit' : 'provider_transient_error',
                error: `${bodyErr.reason}: ${errCandidate.slice(0, 140)}`,
                responseText: errCandidate,
                chatUrl: observedChatUrl || window.location.href
              };
            }
          }
          if (idleRaw.length > 0 && !isGeminiUiPlaceholderOnly(idleRaw) && hasCompleteGeminiActionToolbar(latestIdle)) {
            const stripped = idleRaw.replace(/^Gemini said\s*/i, '').trim();
            if (stripped && !isGeminiUiPlaceholderOnly(stripped)) {
              return { success: true, responseText: stripped, chatUrl: observedChatUrl || window.location.href };
            }
          }
          if (isComposerIdle) {
            return {
              success: false,
              transientError: true,
              errorClass: 'provider_transient_error',
              error: `empty_response: Gemini returned idle composer (${idleRaw || 'no text'})`,
              responseText: idleRaw,
              chatUrl: observedChatUrl || window.location.href
            };
          }
        }
      } else {
        idleNoTextSince = 0;
      }
      if (!answerNowClicked && lastText.length === 0 && stopBtn && elapsedMs >= thinkBudgetMs) {
        const answerNowBtn = findAnswerNowBtn();
        if (answerNowBtn) {
          answerNowClicked = true;
          remoteTrace(`Thinking budget (${thinkBudgetMs}ms, effort=${effort}) reached; clicking "Answer now" to flush output.`);
          try { pointerClick(answerNowBtn); answerNowBtn.click(); } catch {}
        }
      }
      const partialStalled = lastText.length > 0 && !latestHasToolbar && (Date.now() - lastTextChangeAt) >= 95000 && elapsedMs >= 110000;
      const fullThinkStalled = elapsedMs >= thinkBudgetMs + 60000 && (Date.now() - lastTextChangeAt) >= 95000 && lastText.length < 200;
      if (stopBtn && !findAnswerNowBtn() && hasStarted && (partialStalled || fullThinkStalled)) {
        const visState = (typeof document !== 'undefined' && document.visibilityState) ? document.visibilityState : 'unknown';
        remoteTrace(`Gemini Neon stream stalled (${Math.round(elapsedMs / 1000)}s elapsed, vis=${visState}, ${(Date.now() - lastTextChangeAt)}ms since progress, lastLen=${lastText.length}); failing cleanly.`);
        return {
          success: false,
          transientError: true,
          errorClass: 'timeout',
          error: `Gemini Neon stream stalled mid-response (${Math.round(elapsedMs / 1000)}s, vis=${visState})`,
          responseText: lastText,
          initialCount,
          chatUrl: observedChatUrl || window.location.href
        };
      }
    }

    const finalStopBtn = queryFirstVisible(GEMINI_SELECTORS.stopButton);
    const finalResponses = getGeminiResponses();
    if (finalResponses.length > initialCount) {
      const latestFinal = finalResponses[finalResponses.length - 1];
      const txt = extractGeminiAnswerText(latestFinal);
      const finalToolbar = hasCompleteGeminiActionToolbar(latestFinal);
      if (txt.length > 4) {
        const errClass = classifyGeminiErrorText(txt, { expectedSentinel });
        if (errClass.isError) {
          return {
            success: false,
            transientError: true,
            errorClass: 'provider_transient_error',
            error: `${errClass.reason}: ${txt.slice(0, 140)}`,
            responseText: txt,
            chatUrl: observedChatUrl || window.location.href
          };
        }
        if (!finalStopBtn && (finalToolbar || txt.length >= 160)) {
          return { success: true, responseText: txt, chatUrl: observedChatUrl || window.location.href };
        }
        return {
          success: false,
          transientError: true,
          errorClass: 'timeout',
          error: `Timeout waiting for Gemini Neon response (incomplete stream len=${txt.length}, stop=${Boolean(finalStopBtn)}, toolbar=${finalToolbar})`,
          responseText: txt,
          chatUrl: observedChatUrl || window.location.href
        };
      }
    }
    return { error: 'Timeout waiting for Gemini Neon response' };
  } finally {
    observer.disconnect();
  }
}

async function sendRuntimeMessageSafe(msg, timeoutMs = 1500) {
  if (typeof chrome === 'undefined' || !chrome.runtime || typeof chrome.runtime.sendMessage !== 'function') {
    return { ok: false, unavailable: true };
  }
  return await new Promise((resolve) => {
    let settled = false;
    const finish = (val) => {
      if (settled) return;
      settled = true;
      resolve(val);
    };
    const timer = setTimeout(() => finish({ ok: false, timedOut: true }), timeoutMs);
    try {
      chrome.runtime.sendMessage(msg, (resp) => {
        clearTimeout(timer);
        if (chrome.runtime && chrome.runtime.lastError) {
          finish({ ok: false, lastErr: chrome.runtime.lastError.message });
        } else {
          finish(resp || { ok: false });
        }
      });
    } catch (e) {
      clearTimeout(timer);
      finish({ ok: false, error: e?.message });
    }
  });
}

async function clickGeminiSend(editor, initialCount = 0) {
  const cleanEditorText = () => (editor.innerText || '').replace(/[\u200B-\u200D\uFEFF]/g, '').trim();
  const initialEditorLen = cleanEditorText().length;
  const isSubmitted = () => {
    const edTxt = cleanEditorText();
    return (initialEditorLen > 0 && edTxt.length === 0) || !!queryFirstVisible(GEMINI_SELECTORS.stopButton) || getGeminiResponses().length > initialCount;
  };
  const composerScope = (editor.closest && editor.closest('input-container, .input-area, .input-box-container, .text-input-field, form, fieldset')) || document;
  const findSendBtn = () => {
    const scoped = queryFirstVisible(GEMINI_SELECTORS.sendButton, composerScope);
    if (scoped) return scoped;
    return queryFirstVisible(GEMINI_SELECTORS.sendButton, document);
  };

  let lastBtn = null;
  let lastDisabled = true;
  let clickAttempts = 0;
  if (typeof document !== 'undefined' && document.visibilityState === 'hidden') {
    await sendRuntimeMessageSafe({ type: 'ACTIVATE_WORKER_TAB' }, 1500);
    await sleep(250);
  }
  cleanEditorZeroWidthNodes(editor);
  for (let i = 0; i < 15; i++) {
    const btn = findSendBtn();
    lastBtn = btn;
    const isDisabled = !btn || btn.disabled || btn.getAttribute('aria-disabled') === 'true' || (btn.classList && btn.classList.contains('disabled'));
    lastDisabled = isDisabled;
    if (!isDisabled) {
      clickAttempts++;
      let submittedVia = null;
      const hitTarget = btn.querySelector('.mat-mdc-button-touch-target, mat-icon') || btn;
      try {
        btn.focus();
        pointerClick(hitTarget);
        btn.click();
      } catch {
        pointerClick(btn);
      }
      await sleep(350);
      if (isSubmitted()) submittedVia = 'isolated_click';
      let mainClickRes = null;
      if (!submittedVia) {
        // Fallback to MAIN-world pointer + native click in case Angular/Zone ignored isolated-world click
        mainClickRes = await sendRuntimeMessageSafe({ type: 'EXECUTE_MAIN_WORLD_ATTACH', text: '', mode: 'click_send' }, 2000);
        await sleep(350);
        if (isSubmitted()) submittedVia = 'main_click';
      }
      let mainEnterRes = null;
      if (!submittedVia) {
        // Fallback to MAIN-world Enter on editor inside the loop before giving up
        mainEnterRes = await sendRuntimeMessageSafe({ type: 'EXECUTE_MAIN_WORLD_ATTACH', text: '', mode: 'main_enter' }, 2000);
        await sleep(350);
        if (isSubmitted()) submittedVia = 'main_enter';
      }
      let cdpSendRes = null;
      if (!submittedVia && typeof chrome !== 'undefined' && chrome.runtime && typeof chrome.runtime.sendMessage === 'function') {
        // Fallback to CDP trusted input + focus emulation when background/occluded tabs block synthetic events
        try { btn.scrollIntoView({ block: 'center', inline: 'center' }); } catch {}
        const br = btn.getBoundingClientRect();
        const er = editor.getBoundingClientRect ? editor.getBoundingClientRect() : { left: 0, top: 0, width: 0, height: 0 };
        cdpSendRes = await sendRuntimeMessageSafe({
          type: 'EXECUTE_CDP_SEND',
          x: br.width > 0 ? br.left + br.width / 2 : 0,
          y: br.height > 0 ? br.top + br.height / 2 : 0,
          editorX: er.width > 0 ? er.left + er.width / 2 : 0,
          editorY: er.height > 0 ? er.top + er.height / 2 : 0
        }, 2500);
        await sleep(350);
        if (isSubmitted() || (cdpSendRes && cdpSendRes.ok)) submittedVia = cdpSendRes?.method || 'cdp_trusted';
      }
      if (submittedVia) {
        remoteTrace(`clickGeminiSend submitted via ${submittedVia} (initLen=${initialEditorLen} nowLen=${cleanEditorText().length} stop=${!!queryFirstVisible(GEMINI_SELECTORS.stopButton)} resp=${getGeminiResponses().length})`);
        return true;
      }
      if (clickAttempts === 1) {
        remoteTrace(`clickGeminiSend attempt #1 failed: mainClick=${JSON.stringify(mainClickRes)} mainEnter=${JSON.stringify(mainEnterRes)} cdp=${JSON.stringify(cdpSendRes)} vis=${document.visibilityState} focus=${document.hasFocus()} href=${window.location.href}`);
      }
      if (clickAttempts >= 3) {
        break;
      }
    } else if (i === 2 && (editor.innerText || '').trim().length > 0) {
      // Nudge Angular FormControl dirty state cleanly if Send button stayed disabled
      try {
        editor.focus();
        document.execCommand('insertText', false, ' ');
        editor.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: ' ' }));
      } catch {}
    }
    await sleep(100);
  }

  remoteTrace(`clickGeminiSend fallback Enter: btn=${lastBtn ? (lastBtn.getAttribute('aria-label') || lastBtn.className || lastBtn.tagName) : 'none'} disabled=${lastDisabled} edLen=${(editor.innerText || '').length}`);
  try {
    const dialogs = Array.from(document.querySelectorAll('[role="dialog"], [role="alertdialog"], .cdk-overlay-pane')).filter(isElementVisible).map(d => (d.innerText || '').replace(/\s+/g, ' ').trim().slice(0, 80));
    let topHit = 'none';
    if (lastBtn) {
      const r = lastBtn.getBoundingClientRect();
      const elAt = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
      topHit = elAt ? `${elAt.tagName}.${String(elAt.className || '').slice(0, 40)}[aria=${elAt.getAttribute && elAt.getAttribute('aria-label')}]` : 'null';
    }
    const allSends = Array.from(document.querySelectorAll(GEMINI_SELECTORS.sendButton.join(', '))).filter(isElementVisible).length;
    const composerBtns = Array.from((composerScope || document).querySelectorAll('button')).filter(isElementVisible).map(b => `${b.getAttribute('aria-label') || b.innerText?.trim() || b.className.slice(0,25)}:${b.disabled}`).slice(0, 10);
    const bodyText = (document.body && document.body.innerText ? document.body.innerText : '').replace(/\s+/g, ' ').trim().slice(0, 240);
    const btnHtml = lastBtn ? String(lastBtn.outerHTML || '').replace(/\s+/g, ' ').slice(0, 500) : 'none';
    remoteTrace(`Send diag: sendCount=${allSends} topHit=${topHit} composerBtns=${JSON.stringify(composerBtns)} dialogs=${JSON.stringify(dialogs)} body=${JSON.stringify(bodyText)} btn=${btnHtml}`);
  } catch {}

  // Fallback Enter key submission
  editor.focus();
  editor.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true, cancelable: true }));
  editor.dispatchEvent(new KeyboardEvent('keypress', { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true, cancelable: true }));
  editor.dispatchEvent(new KeyboardEvent('keyup', { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true, cancelable: true }));
  await sleep(450);
  return isSubmitted();
}

async function recoverAndRetryGeminiSend(editor, initialCount, opts = {}) {
  const sendRuntimeMsg = opts.sendRuntimeMessage || ((msg) => sendRuntimeMessageSafe(msg, 1200));
  const waitFn = opts.sleepFn || sleep;
  const retrySendFn = opts.clickSendFn || clickGeminiSend;

  const act = await sendRuntimeMsg({ type: 'ACTIVATE_WORKER_TAB' });
  remoteTrace(`Gemini send recovery: ACTIVATE_WORKER_TAB ok=${!!(act && act.ok)}`);
  await waitFn(act && act.ok ? 250 : 100);

  try {
    const rawEdText = stripZeroWidthText(editor.innerText || '').trim();
    if (opts.promptText && typeof sendRuntimeMsg === 'function') {
      await sendRuntimeMsg({ type: 'EXECUTE_MAIN_WORLD_ATTACH', text: stripZeroWidthText(opts.promptText), mode: 'inline_paste' });
      await waitFn(180);
    } else if (rawEdText && typeof sendRuntimeMsg === 'function') {
      await sendRuntimeMsg({ type: 'EXECUTE_MAIN_WORLD_ATTACH', text: rawEdText, mode: 'inline_paste' });
      await waitFn(150);
    }
    editor.focus && editor.focus();
    const EventCtor = typeof InputEvent === 'function' ? InputEvent : (typeof Event === 'function' ? Event : null);
    if (editor.dispatchEvent) {
      const inputEv = EventCtor
        ? new EventCtor('input', { bubbles: true, cancelable: true, inputType: 'insertText', data: ' ' })
        : { type: 'input', bubbles: true, cancelable: true, inputType: 'insertText', data: ' ' };
      const changeEv = typeof Event === 'function'
        ? new Event('change', { bubbles: true })
        : { type: 'change', bubbles: true };
      editor.dispatchEvent(inputEv);
      editor.dispatchEvent(changeEv);
    }
  } catch {}

  await waitFn(200);
  return await retrySendFn(editor, initialCount);
}

async function enableGeminiTemporaryChatIfNeeded(consultation) {
  const isContinue = !!(consultation.continueChat || (consultation.contextSnapshot && consultation.contextSnapshot.continueChat));
  const explicitEphemeral = consultation.ephemeral ?? (consultation.contextSnapshot && consultation.contextSnapshot.ephemeral);
  const isSensitive = Boolean(consultation.sensitive || (consultation.contextSnapshot && consultation.contextSnapshot.sensitive));
  // Save Gemini Neon chats in normal Gemini History unless ephemeral or sensitive is enabled
  const shouldBeTemporary = !isContinue && (explicitEphemeral === true || isSensitive);

  const tempBtn = Array.from(document.querySelectorAll(
    'button[aria-label*="Temporary chat" i], a[aria-label*="Temporary chat" i], [data-test-id*="temporary-chat" i], button[mattooltip*="Temporary chat" i]'
  )).find(isElementVisible);

  if (!shouldBeTemporary) {
    if (tempBtn) {
      const pressed = tempBtn.getAttribute('aria-pressed') === 'true'
        || (tempBtn.classList && (tempBtn.classList.contains('active') || tempBtn.classList.contains('selected')));
      if (pressed) {
        try { tempBtn.click(); } catch { pointerClick(tempBtn); }
        await sleep(350);
        remoteTrace('Disabled Gemini Temporary chat for persistent project session');
      }
    }
    return false;
  }

  if (!tempBtn) {
    try {
      const hints = Array.from(document.querySelectorAll('button, a, [role="button"]'))
        .filter(isElementVisible)
        .map(el => ({
          tag: el.tagName,
          aria: el.getAttribute('aria-label') || '',
          tip: el.getAttribute('mattooltip') || '',
          tid: el.getAttribute('data-test-id') || '',
          txt: (el.innerText || '').replace(/\s+/g, ' ').trim().slice(0, 32)
        }))
        .filter(x => /temp|incog|ephem|new chat|menu|side/i.test(`${x.aria} ${x.tip} ${x.tid} ${x.txt}`))
        .slice(0, 12);
      remoteTrace(`Temporary chat button not visible; candidates=${JSON.stringify(hints)}`);
    } catch {}
    return false;
  }

  const pressed = tempBtn.getAttribute('aria-pressed') === 'true'
    || (tempBtn.classList && (tempBtn.classList.contains('active') || tempBtn.classList.contains('selected')));
  if (pressed) {
    remoteTrace('Gemini Temporary chat already active');
    return true;
  }

  try { tempBtn.click(); } catch { pointerClick(tempBtn); }
  await sleep(350);
  remoteTrace('Activated Gemini Temporary chat (ephemeral one-off)');
  return true;
}

async function startFreshGeminiChatIfNeeded(consultation) {
  const isContinue = !!(consultation.continueChat || (consultation.contextSnapshot && consultation.contextSnapshot.continueChat));
  const tempResult = await enableGeminiTemporaryChatIfNeeded(consultation);
  const isHomeUrl = /gemini\.google\.com(?:\/u\/\d+)?\/app\/?(?:\?.*)?$/i.test(window.location.href);
  if (!isContinue && (!isHomeUrl || getGeminiResponses().length > 0)) {
    const newChatBtn = Array.from(document.querySelectorAll('button[aria-label*="New chat" i], button[data-test-id="new-chat-button"], a[href="/app"]')).find(isElementVisible);
    if (newChatBtn) {
      pointerClick(newChatBtn);
      const start = Date.now();
      while (Date.now() - start < 3500) {
        if (getGeminiResponses().length === 0 && queryFirstVisible(GEMINI_SELECTORS.editor)) {
          break;
        }
        await sleep(100);
      }
      await sleep(250);
    }
    return isContinue ? tempResult : await enableGeminiTemporaryChatIfNeeded(consultation);
  }
  return tempResult;
}

function remoteTrace(msg) {
  try {
    console.log(`[AI Brain Bridge] [Gemini] ${msg}`);
    chrome.runtime.sendMessage({ type: 'LOG_TRACE', msg: `[Gemini] ${msg}` }, () => { void chrome.runtime.lastError; });
  } catch {}
}

async function selectNeonThinkingLevel(level = 'medium', pickerBtn = null) {
  const norm = String(level || 'medium').toLowerCase();
  if (!['low', 'medium', 'high'].includes(norm)) return { skipped: true };
  remoteTrace(`Checking Neon thinking level UI control for "${norm.toUpperCase()}"...`);

  // 1. Check for standalone secondary effort toggle button inside composer footer
  const effortBtn = Array.from(document.querySelectorAll('button, [role="button"]')).find(b => {
    if (!isElementVisible(b) || b === pickerBtn) return false;
    const label = (b.getAttribute('aria-label') || '').toLowerCase();
    const txt = (b.innerText || '').trim().toLowerCase();
    if (label.includes('show thinking') || label.includes('hide thinking') || txt.includes('show thinking')) return false;
    const inComposer = !!b.closest('bard-mode-switcher, rich-textarea, form, .input-area, .input-buttons-wrapper, .toolbox-drawer-container');
    if (!inComposer) return false;
    if (label.includes('thinking level') || label.includes('reasoning effort') || label.includes('effort')) return true;
    return /^(low|medium|high)$/i.test(txt);
  });

  if (effortBtn) {
    const currentTxt = (effortBtn.innerText || effortBtn.getAttribute('aria-label') || '').toLowerCase();
    if (new RegExp(`\\b${norm}\\b`, 'i').test(currentTxt)) {
      return { appliedInUi: true, level: norm, alreadyActive: true };
    }
    pointerClick(effortBtn);
    await sleep(250);
    const opt = Array.from(document.querySelectorAll(GEMINI_SELECTORS.modelOptions.join(', '))).find(el => {
      if (!isElementVisible(el)) return false;
      const first = (el.innerText || el.getAttribute('aria-label') || '').split(/\r?\n/)[0].trim().toLowerCase();
      return first === norm;
    });
    if (opt) {
      pointerClick(opt);
      await sleep(220);
      if (isElementVisible(opt)) {
        try { opt.click(); } catch {}
        await sleep(200);
      }
      remoteTrace(`Switched UI Neon thinking level to "${norm.toUpperCase()}".`);
      return { appliedInUi: true, level: norm };
    }
    try { document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', keyCode: 27, bubbles: true })); } catch {}
  }

  // 2. Open the main Neon model/mode picker menu and inspect for inline or submenu thinking level controls
  const activePicker = pickerBtn || findGeminiModelPicker();
  if (!activePicker) {
    remoteTrace(`No Neon picker/effort UI toggle visible; effort="${norm}" recorded.`);
    return { appliedInUi: false, level: norm };
  }

  const getOverlayItems = () => {
    const sels = [
      '.cdk-overlay-container [role="menuitem"]',
      '.cdk-overlay-container [role="menuitemradio"]',
      '.cdk-overlay-container [role="option"]',
      '.cdk-overlay-container button',
      '.cdk-overlay-container [role="button"]',
      'bard-mode-switcher [role="menuitem"]',
      'bard-mode-switcher [role="option"]',
      '[role="menu"] [role="menuitem"]',
      '[role="menu"] [role="menuitemradio"]',
      '[role="listbox"] [role="option"]'
    ].join(', ');
    return Array.from(document.querySelectorAll(sels)).filter(isElementVisible);
  };

  const describeItems = (els) => els.slice(0, 14).map(el => ({
    tag: el.tagName,
    role: el.getAttribute('role') || '',
    aria: (el.getAttribute('aria-label') || '').slice(0, 40),
    checked: el.getAttribute('aria-checked') || el.getAttribute('aria-selected') || '',
    txt: (el.innerText || '').replace(/\s+/g, ' ').trim().slice(0, 48)
  }));

  try {
    const pickerRect = activePicker.getBoundingClientRect ? activePicker.getBoundingClientRect() : null;
    remoteTrace(`Neon picker target: html=${String(activePicker.outerHTML || '').replace(/\s+/g, ' ').slice(0, 220)} rect=${JSON.stringify(pickerRect)}`);
    const cdpClickEl = async (el) => {
      if (!el) return null;
      const r = el.getBoundingClientRect ? el.getBoundingClientRect() : { left: 0, top: 0, width: 0, height: 0 };
      if (!r || r.width <= 0 || r.height <= 0) return null;
      return await sendRuntimeMessageSafe({
        type: 'EXECUTE_CDP_SEND',
        clickOnly: true,
        x: r.left + r.width / 2,
        y: r.top + r.height / 2
      }, 1500);
    };

    const clickMenuOnce = async (el, settleMs = 350, beforeCount = 0) => {
      if (!el) return [];
      pointerClick(el);
      await sleep(settleMs);
      let found = getOverlayItems();
      if (found.length > beforeCount) return found;
      if (el.getAttribute && el.getAttribute('aria-expanded') !== 'true') {
        try { el.click(); } catch {}
        await sleep(settleMs);
        found = getOverlayItems();
        if (found.length > beforeCount) return found;
      }
      await cdpClickEl(el);
      await sleep(settleMs);
      return getOverlayItems();
    };

    let items = getOverlayItems();
    if (items.length > 0 && activePicker.getAttribute && activePicker.getAttribute('aria-expanded') !== 'true') {
      // Dismiss any unrelated stale overlay (e.g., Skills/Tools drawer) before opening the model picker
      try { document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', keyCode: 27, bubbles: true })); } catch {}
      await sleep(160);
      items = [];
    }
    if (items.length === 0) {
      items = await clickMenuOnce(activePicker, 350, 0);
    }
    if (items.length === 0) {
      const rawOvText = (document.querySelector('.cdk-overlay-container')?.innerText || '').replace(/\s+/g, ' ').trim().slice(0, 200);
      const swHtml = (activePicker.closest?.('bard-mode-switcher, .input-area')?.innerHTML || '').replace(/\s+/g, ' ').slice(0, 320);
      remoteTrace(`Neon picker overlay empty: expanded=${activePicker.getAttribute('aria-expanded')} overlayText=${JSON.stringify(rawOvText)} sw=${JSON.stringify(swHtml)}`);
    }
    remoteTrace(`Neon picker overlay items=${JSON.stringify(describeItems(items))}`);

    const findLevelItem = (list) => list.find(el => {
      const t = (el.innerText || el.getAttribute('aria-label') || '').replace(/[\uE000-\uF8FF]/g, '').trim().toLowerCase();
      const first = t.split(/\r?\n/)[0].trim();
      return first === norm || new RegExp(`^${norm}\\b`).test(first);
    });

    let matchedLevel = findLevelItem(items);
    if (!matchedLevel) {
      const levelTrigger = items.find(el => {
        const t = (el.innerText || el.getAttribute('aria-label') || '').replace(/\s+/g, ' ').trim().toLowerCase();
        return /thinking\s*level|reasoning\s*level|thinking\s*budget/i.test(t);
      });
      if (levelTrigger) {
        remoteTrace(`Opening Neon thinking-level trigger: "${(levelTrigger.innerText || '').replace(/\s+/g, ' ').trim()}"`);
        try { levelTrigger.dispatchEvent(new MouseEvent('mouseenter', { bubbles: true })); } catch {}
        pointerClick(levelTrigger);
        await sleep(350);
        let subItems = getOverlayItems();
        if (!findLevelItem(subItems) && subItems.length <= items.length) {
          try { levelTrigger.click(); } catch {}
          await sleep(250);
          subItems = getOverlayItems();
        }
        if (!findLevelItem(subItems) && subItems.length <= items.length) {
          await cdpClickEl(levelTrigger);
          await sleep(250);
          subItems = getOverlayItems();
        }
        remoteTrace(`Neon thinking submenu items=${JSON.stringify(describeItems(subItems))}`);
        matchedLevel = findLevelItem(subItems);
      }
    }

    if (matchedLevel) {
      const alreadyChecked = matchedLevel.getAttribute('aria-checked') === 'true'
        || matchedLevel.getAttribute('aria-selected') === 'true';
      if (!alreadyChecked) {
        pointerClick(matchedLevel);
        await sleep(250);
        if (isElementVisible(matchedLevel)) {
          try { matchedLevel.click(); } catch {}
          await sleep(200);
        }
        if (isElementVisible(matchedLevel)) {
          await cdpClickEl(matchedLevel);
          await sleep(200);
        }
      }
      remoteTrace(`Switched UI Neon thinking level inside picker to "${norm.toUpperCase()}".`);
      return { appliedInUi: true, level: norm };
    }
  } catch (e) {
    remoteTrace(`Neon picker thinking-level probe error: ${e?.message || e}`);
  } finally {
    try { document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', keyCode: 27, bubbles: true })); } catch {}
    await sleep(120);
  }

  remoteTrace(`No Low/Medium/High UI toggle matched inside Neon picker; effort="${norm}" recorded.`);
  return { appliedInUi: false, level: norm };
}

var activeGeminiConsultId = null;
var activeGeminiExecutionState = {
  status: 'idle',
  consultationId: null,
  startedAt: 0,
  lastProgressAt: 0
};
async function executeGeminiConsultation(consultation) {
  if (activeGeminiConsultId === consultation.id) {
    remoteTrace(`Duplicate dispatch ignored for active ${consultation.id}`);
    return { error: 'Duplicate dispatch ignored' };
  }
  activeGeminiConsultId = consultation.id;
  activeGeminiExecutionState.status = 'running';
  activeGeminiExecutionState.consultationId = consultation.id;
  activeGeminiExecutionState.startedAt = Date.now();
  activeGeminiExecutionState.lastProgressAt = Date.now();
  try {
    remoteTrace(`Starting execution: ${consultation.id}`);
    const gate = classifyGeminiPageGate();
    if (gate.gated) {
      remoteTrace(`Pre-flight gate halted execution: ${gate.error}`);
      return {
        success: false,
        error: gate.error,
        errorClass: gate.errorClass,
        deadThread: true,
        chatUrl: window.location.href
      };
    }
    if (typeof document !== 'undefined' && document.visibilityState === 'hidden') {
      await sendRuntimeMessageSafe({ type: 'ACTIVATE_WORKER_TAB' }, 1500);
      await sleep(250);
    }
    const tempActive = await startFreshGeminiChatIfNeeded(consultation);

    const targetModel = consultation.modelPreference || 'Neon';
    const isContinue = !!(consultation.continueChat || (consultation.contextSnapshot && consultation.contextSnapshot.continueChat));
    const explicitEphemeral = consultation.ephemeral ?? (consultation.contextSnapshot && consultation.contextSnapshot.ephemeral);
    const isSensitive = Boolean(consultation.sensitive || (consultation.contextSnapshot && consultation.contextSnapshot.sensitive));
    if ((explicitEphemeral === true || isSensitive) && !isContinue && !tempActive && isSensitive) {
      remoteTrace('Sensitive consultation aborted (fail-closed): Gemini Temporary chat unavailable');
      return {
        success: false,
        error: 'sensitive_temporary_chat_unavailable: Sensitive consultation refused because Gemini Temporary Chat could not be activated.',
        errorClass: 'permanent',
        chatUrl: window.location.href
      };
    }
    const modelCheck = await selectGeminiModel(targetModel, { allowModelFallback: targetModel !== 'Neon' });
    remoteTrace(`Model check result: ${JSON.stringify(modelCheck)}`);
    if (!modelCheck.success) {
      return modelCheck; // Propagate strict ModelNotFound loudly
    }

    const targetLevel = modelCheck.usedFallbackModel === 'Neon' && targetModel === 'Fast'
      ? 'low'
      : (consultation.thinkingLevel || consultation.reasoningEffort || 'medium');
    const effortResult = await selectNeonThinkingLevel(targetLevel, findGeminiModelPicker());

    let editor = null;
    for (let i = 0; i < 40; i++) {
      editor = queryFirstVisible(GEMINI_SELECTORS.editor);
      if (editor) break;
      await sleep(150);
    }
    if (!editor) {
      remoteTrace('Editor NOT found');
      return { error: 'Could not find Gemini prompt editor (.ql-editor)' };
    }

    const existingResponses = getGeminiResponses();
    const initialCount = existingResponses.length;
    const baselineLastEl = initialCount > 0 ? existingResponses[initialCount - 1] : null;
    const baselineLastText = baselineLastEl ? extractGeminiAnswerText(baselineLastEl) : '';
    if ((isContinue || consultation.retryInPlace) && (consultation.retryAfterStall || consultation.retryInPlace) && typeof consultation.expectedPriorCount === 'number' && initialCount > consultation.expectedPriorCount) {
      const reloadedResponses = getGeminiResponses();
      const latestReloaded = reloadedResponses[reloadedResponses.length - 1];
      const reloadedTxt = extractGeminiAnswerText(latestReloaded);
      const minLen = consultation.retryAfterStall ? 160 : 20;
      if (hasCompleteGeminiActionToolbar(latestReloaded) && reloadedTxt.length >= minLen && !classifyGeminiErrorText(reloadedTxt).isError) {
        remoteTrace(`Recovered already-completed response after reload (len=${reloadedTxt.length}, resp=${initialCount}/${consultation.expectedPriorCount})`);
        return {
          success: true,
          responseText: reloadedTxt,
          chatUrl: window.location.href,
          observedModel: modelCheck.selected || modelCheck.usedFallbackModel || targetModel,
          observedEffort: effortResult?.level || targetLevel,
          effortAppliedInUi: Boolean(effortResult?.appliedInUi)
        };
      }
    }
    if (typeof document !== 'undefined' && document.visibilityState === 'hidden') {
      const actRes = await sendRuntimeMessageSafe({ type: 'ACTIVATE_WORKER_TAB' }, 1500);
      await sleep(300);
      remoteTrace(`Pre-inject activate: vis=${document.visibilityState} focus=${typeof document.hasFocus === 'function' ? document.hasFocus() : null} act=${JSON.stringify(actRes)}`);
    }
    const existingUserQueries = document.querySelectorAll('user-query, [data-test-id="user-query"], .query-text, .user-query-container').length;
    const promptToInject = (consultation.retryInPlace && existingUserQueries > 0)
      ? 'Please answer the message above directly.'
      : (consultation.question || '');
    remoteTrace(`Editor ready. Initial responses=${initialCount}. Injecting payload...`);
    await injectGeminiPayload(editor, promptToInject);
    await sleep(750);

    remoteTrace('Clicking Send button...');
    let sentOk = await clickGeminiSend(editor, initialCount);
    if (!sentOk) {
      // B3 verification: retry with synthetic Enter keydown and 1.5s verification
      remoteTrace('Send not confirmed; performing secondary Enter keydown fallback...');
      editor.focus();
      editor.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true, cancelable: true }));
      editor.dispatchEvent(new KeyboardEvent('keyup', { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true, cancelable: true }));
      await sleep(1500);
      const edTxt = (editor.innerText || '').replace(/[\u200B-\u200D\uFEFF]/g, '').trim();
      sentOk = edTxt.length === 0 || !!queryFirstVisible(GEMINI_SELECTORS.stopButton) || getGeminiResponses().length > initialCount;
    }
    if (!sentOk) {
      const qTxt = consultation.question || '';
      await recoverAndRetryGeminiSend(editor, initialCount, {
        promptText: chooseGeminiPayloadMode(qTxt) === 'inline' ? qTxt : ''
      });
      await sleep(1200);
      const retryEdTxt = (editor.innerText || '').replace(/[\u200B-\u200D\uFEFF]/g, '').trim();
      sentOk = retryEdTxt.length === 0 || !!queryFirstVisible(GEMINI_SELECTORS.stopButton) || getGeminiResponses().length > initialCount;
    }
    if (!sentOk) {
      remoteTrace('ERROR: Gemini prompt did not submit (editor remained non-empty)');
      return { error: 'browser_send_failed: Gemini prompt remained in editor after clicking Send (Angular form did not register input)' };
    }
    remoteTrace('Submitted! Waiting for response stream...');
    const expectedSentinel = consultation.endSentinel || (consultation.contextSnapshot && consultation.contextSnapshot.endSentinel) || '';
    const result = await waitForGeminiResponse(initialCount, 240000, expectedSentinel, targetLevel, { baselineLastEl, baselineLastText });
    remoteTrace(`Wait finished: success=${!!(result && result.success)} len=${(result && result.responseText && result.responseText.length) || 0} err=${result && result.error}`);

    if (result && result.success) {
      result.chatUrl = result.chatUrl || window.location.href;
      const pickerBtn = typeof findGeminiModelPicker === 'function' ? findGeminiModelPicker() : null;
      result.observedModel = modelCheck.selected || modelCheck.usedFallbackModel || (pickerBtn && (pickerBtn.innerText || pickerBtn.getAttribute('aria-label') || '').trim()) || targetModel;
      result.observedEffort = effortResult?.level || targetLevel;
      result.effortAppliedInUi = Boolean(effortResult?.appliedInUi);
    } else if (result && result.transientError && !isContinue) {
      // Wait briefly for Gemini sidebar/URL persistence and delete Turn-1 error chat immediately
      await sleep(600);
      const errUrl = result.chatUrl || (typeof window !== 'undefined' && window.location ? window.location.href : '');
      const errId = parseGeminiChatId(errUrl);
      if (errId) {
        result.cleanedDeadChat = await attemptDeleteCurrentGeminiChat(errId);
        remoteTrace(`Turn-1 failed Gemini chat cleanup (${errId}): ${result.cleanedDeadChat}`);
      }
      if (!result.cleanedDeadChat && errUrl) {
        result.chatUrl = errUrl;
      }
    }

    return result;
  } finally {
    if (activeGeminiConsultId === consultation.id) activeGeminiConsultId = null;
    activeGeminiExecutionState.status = 'idle';
  }
}

function parseGeminiChatId(url) {
  if (!url || typeof url !== 'string') return null;
  const match = url.match(/\/app\/([a-zA-Z0-9_-]{4,})/);
  return match ? match[1] : null;
}

async function attemptDeleteCurrentGeminiChat(explicitChatId = null) {
  try {
    const targetId = explicitChatId || parseGeminiChatId(window.location && window.location.href);
    if (!targetId) return false;

    const clickNode = (el) => {
      if (!el) return;
      try { if (typeof el.click === 'function') { el.click(); return; } } catch {}
      try { if (typeof pointerClick === 'function') pointerClick(el); } catch {}
    };

    let links = Array.from(document.querySelectorAll('a[href*="/app/"]'));
    let matchLink = links.find(a => String(a.getAttribute?.('href') || a.href || '').includes(targetId));
    if (!matchLink) {
      const menuToggle = Array.from(document.querySelectorAll(
        'button[aria-label*="Main menu" i], button[data-test-id*="side-nav-menu" i], button[aria-label*="Expand menu" i]'
      )).find(el => (typeof isElementVisible === 'function' ? isElementVisible(el) : true));
      if (menuToggle) {
        clickNode(menuToggle);
        for (let i = 0; i < 6 && !matchLink; i++) {
          await sleep(150);
          links = Array.from(document.querySelectorAll('a[href*="/app/"]'));
          matchLink = links.find(a => String(a.getAttribute?.('href') || a.href || '').includes(targetId));
        }
      }
    }
    let dotsBtn = null;
    if (matchLink) {
      const row = matchLink.closest?.('li, [role="listitem"], .conversation, div') || matchLink.parentElement;
      if (row) {
        try { row.dispatchEvent(new MouseEvent('mouseenter', { bubbles: true })); } catch {}
        try { row.dispatchEvent(new MouseEvent('mouseover', { bubbles: true })); } catch {}
        try { matchLink.dispatchEvent(new MouseEvent('mouseenter', { bubbles: true })); } catch {}
        await sleep(120);
        dotsBtn = Array.from(row.querySelectorAll('button, [role="button"]')).find(b => {
          const lbl = `${b.getAttribute?.('aria-label') || ''} ${b.getAttribute?.('data-test-id') || ''} ${b.innerText || ''}`.toLowerCase();
          return b !== matchLink && (/more|option|menu|action/.test(lbl) || b.getAttribute?.('aria-haspopup') === 'menu' || lbl.trim() === '⋮' || lbl.trim() === '...');
        }) || row.querySelector('button');
      }
    }
    if (!dotsBtn) {
      dotsBtn = Array.from(document.querySelectorAll(
        'button[data-test-id="conversation-actions-menu-button"], button[aria-label*="More options" i], button[aria-label*="Conversation" i]'
      )).find(el => (typeof isElementVisible === 'function' ? isElementVisible(el) : true));
    }
    if (!dotsBtn) return false;

    clickNode(dotsBtn);
    let deleteOpt = null;
    for (let i = 0; i < 5 && !deleteOpt; i++) {
      await sleep(140);
      const menuItems = Array.from(document.querySelectorAll('.cdk-overlay-container [role="menuitem"], .cdk-overlay-container [role="menuitemradio"], .cdk-overlay-container button, [role="menuitem"], [role="menuitemradio"], button, div[role="button"]'));
      deleteOpt = menuItems.find(el => {
        const t = (el.innerText || el.getAttribute?.('aria-label') || '').trim().toLowerCase();
        return t === 'delete' || t === 'delete chat' || t.startsWith('delete ');
      });
    }
    if (!deleteOpt) return false;

    clickNode(deleteOpt);
    let confirmBtn = null;
    for (let i = 0; i < 5 && !confirmBtn; i++) {
      await sleep(140);
      confirmBtn = Array.from(document.querySelectorAll(
        '[role="dialog"] button, [role="alertdialog"] button, [data-test-id="confirm-button"], button'
      )).find(b => {
        const t = (b.innerText || '').trim().toLowerCase();
        return b !== deleteOpt && (t === 'delete' || t === 'confirm' || t === 'delete chat');
      });
    }
    if (confirmBtn) {
      clickNode(confirmBtn);
      await sleep(250);
    }
    return true;
  } catch {
    return false;
  }
}

if (!globalThis.__agGeminiBooted) {
  globalThis.__agGeminiBooted = true;
  let lastGeminiUserInputAt = 0;
  if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
    const noteGeminiUserActivity = (e) => {
      if (!e || e.isTrusted !== true) return;
      if (activeGeminiExecutionState && activeGeminiExecutionState.status === 'running') return;
      lastGeminiUserInputAt = Date.now();
    };
    for (const evt of ['keydown', 'input', 'paste', 'pointerdown']) {
      document.addEventListener(evt, noteGeminiUserActivity, true);
    }
  }

  chrome.runtime.onMessage.addListener((request, sender, sendResponse) => {
    if (request.type === 'PING') {
      sendResponse({ alive: true, provider: 'gemini', url: window.location.href });
      return true;
    }

    if (request.type === 'CLEANUP_EPHEMERAL') {
      (async () => {
        const targetId = request.chatId || parseGeminiChatId(request.chatUrl || window.location.href);
        if (targetId) {
          await attemptDeleteCurrentGeminiChat(targetId);
        }
        const newChatBtn = Array.from(document.querySelectorAll('a[href="/app"], button[aria-label*="New chat" i], button[data-test-id="new-chat-button"]')).find(isElementVisible);
        if (newChatBtn) {
          try { newChatBtn.click(); } catch { pointerClick(newChatBtn); }
        } else if (!window.location.pathname.endsWith('/app')) {
          window.location.href = 'https://gemini.google.com/app';
        }
      })();
      sendResponse({ ok: true });
      return true;
    }

    if (request.type === 'GET_USER_ACTIVITY') {
      const isAiBusyHere = activeGeminiExecutionState.status === 'running';
      const stopBtnVisible = !!queryFirstVisible(GEMINI_SELECTORS.stopButton);
      sendResponse({
        ok: true,
        provider: 'gemini',
        lastUserInputAt: lastGeminiUserInputAt,
        isGenerating: !isAiBusyHere && stopBtnVisible,
        isAiBusyHere
      });
      return true;
    }

    if (request.type === 'CHECK_STATUS') {
      for (const w of geminiWakeWaiters) { try { w(); } catch {} }
      sendResponse({
        alive: true,
        provider: 'gemini',
        url: window.location.href,
        status: activeGeminiExecutionState.status,
        consultationId: activeGeminiExecutionState.consultationId,
        startedAt: activeGeminiExecutionState.startedAt,
        lastProgressAt: activeGeminiExecutionState.lastProgressAt
      });
      return true;
    }

    if (request.type === 'EXECUTE_CONSULTATION') {
      executeGeminiConsultation(request.consultation)
        .then(res => sendResponse(res))
        .catch(err => sendResponse({ error: err.message }));
      return true;
    }

    if (request.type === 'INJECT_DRAFT') {
      (async () => {
        const rawText = String(request.text || '');
        if (!rawText) return { ok: false, error: 'empty_text', sent: false };
        let editor = null;
        for (let i = 0; i < 20; i++) {
          editor = queryFirstVisible(GEMINI_SELECTORS.editor)
            || document.querySelector(GEMINI_SELECTORS.editor.join(', '));
          if (editor) break;
          await sleep(150);
        }
        if (!editor) {
          return { ok: false, error: 'gemini_editor_not_found', url: window.location.href, sent: false };
        }
        let ok = false;
        if (editor.tagName === 'TEXTAREA' || editor.tagName === 'INPUT') {
          editor.focus?.();
          editor.value = rawText;
          editor.dispatchEvent(new Event('input', { bubbles: true }));
          editor.dispatchEvent(new Event('change', { bubbles: true }));
          ok = isEditorContentComplete(rawText, editor.value);
        } else {
          ok = await setEditorInlineText(editor, rawText);
        }
        const actual = String(editor.innerText || editor.textContent || editor.value || '');
        remoteTrace(`Draft injected without submit (ok=${ok}, len=${actual.length}, url=${window.location.href})`);
        return {
          ok,
          injectedChars: actual.length,
          url: window.location.href,
          sent: false
        };
      })()
        .then(res => sendResponse(res))
        .catch(err => sendResponse({ ok: false, error: err?.message || String(err), sent: false }));
      return true;
    }

    if (request.type === 'COLLECT_QUOTA') {
      sendResponse({ ok: true, quota: reportGeminiQuota(true) });
      return true;
    }

    if (request.type === 'MOUNT_HANDOFF_PILL') {
      if (globalThis.__agHandoffUI && typeof globalThis.__agHandoffUI.ensureReverseHandoffWidgetMounted === 'function') {
        globalThis.__agHandoffUI.ensureReverseHandoffWidgetMounted({
          provider: 'gemini',
          extractTranscriptFn: extractGeminiConversationTranscript
        });
        sendResponse({ ok: true });
      } else if (globalThis.__agHandoffUI && typeof globalThis.__agHandoffUI.mountReverseHandoffWidget === 'function') {
        globalThis.__agHandoffUI.mountReverseHandoffWidget({
          provider: 'gemini',
          extractTranscriptFn: extractGeminiConversationTranscript
        });
        sendResponse({ ok: true });
      } else {
        sendResponse({ ok: false, error: 'handoff UI not loaded' });
      }
      return true;
    }

    if (request.type === 'OPEN_HANDOFF_MODAL') {
      if (globalThis.__agHandoffUI && typeof globalThis.__agHandoffUI.openReverseHandoffModal === 'function') {
        globalThis.__agHandoffUI.openReverseHandoffModal('gemini', extractGeminiConversationTranscript);
        sendResponse({ ok: true });
      } else {
        sendResponse({ ok: false, error: 'handoff UI not loaded' });
      }
      return true;
    }
  });
}

function extractGeminiUserQueryText(node) {
  if (!node) return '';
  let raw = '';
  if (typeof node.cloneNode === 'function') {
    try {
      const clone = node.cloneNode(true);
      if (typeof clone.querySelectorAll === 'function') {
        for (const hidden of Array.from(clone.querySelectorAll('.cdk-visually-hidden, [aria-hidden="true"], button, [role="button"]'))) {
          hidden.remove();
        }
      }
      raw = String(clone.innerText || clone.textContent || '');
    } catch {
      raw = String(node.innerText || node.textContent || '');
    }
  } else {
    raw = String(node.innerText || node.textContent || '');
  }
  const lines = raw.replace(/[\uE000-\uF8FF]/g, '').split(/\r?\n/);
  if (lines.length >= 2 && /^you\s+said\b/i.test(lines[0].trim())) {
    lines.shift();
  } else if (lines.length > 0) {
    lines[0] = lines[0].replace(/^you\s+said\s+/i, '');
  }
  return lines.join('\n').trim();
}

function extractGeminiConversationTranscript() {
  const rawUsers = Array.from(document.querySelectorAll('user-query, [data-test-id="user-query"], .query-text, .user-query-container'));
  const userNodes = rawUsers.filter(n => !rawUsers.some(other => other !== n && other.contains && other.contains(n)));
  const assistantNodes = getGeminiResponses();

  const combined = [
    ...userNodes.map(node => ({ role: 'user', node, text: extractGeminiUserQueryText(node) })),
    ...assistantNodes.map(node => ({ role: 'assistant', node, text: extractGeminiAnswerText(node) }))
  ];
  const transcript = globalThis.__agHandoffUI
    ? globalThis.__agHandoffUI.buildOrderedTranscript(combined)
    : combined.map(({ role, text }) => ({ role, text })).filter(t => t.text.length > 0);

  return {
    provider: 'gemini',
    chatUrl: (window.location && window.location.href) || '',
    isTemporary: !parseGeminiChatId((window.location && window.location.href) || ''),
    transcript
  };
}

if (typeof document !== 'undefined' && globalThis.__agHandoffUI) {
  if (typeof globalThis.__agHandoffUI.ensureReverseHandoffWidgetMounted === 'function') {
    globalThis.__agHandoffUI.ensureReverseHandoffWidgetMounted({
      provider: 'gemini',
      extractTranscriptFn: extractGeminiConversationTranscript
    });
  } else if (document.body && typeof document.body.appendChild === 'function') {
    setTimeout(() => {
      globalThis.__agHandoffUI.mountReverseHandoffWidget({
        provider: 'gemini',
        extractTranscriptFn: extractGeminiConversationTranscript
      });
    }, 800);
  }
}

if (typeof document !== 'undefined' && typeof chrome !== 'undefined' && chrome.runtime && typeof chrome.runtime.sendMessage === 'function') {
  setTimeout(() => reportGeminiQuota(true), 2500);
  setInterval(() => reportGeminiQuota(false), 45000);
}
