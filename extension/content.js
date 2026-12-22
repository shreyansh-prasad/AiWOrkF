// AI Brain — Autonomous Claude Bridge Content Script
// Injected into https://claude.ai/*
console.log('[AI Brain Bridge] Content script active on Claude.ai');

// Long-lived wake port: keeps MV3 Service Worker awake while Claude tab is open
(function keepServiceWorkerAwake() {
  try {
    const port = chrome.runtime.connect({ name: 'claude_wake_port' });
    port.onDisconnect.addListener(() => {
      setTimeout(keepServiceWorkerAwake, 1000);
    });
  } catch {}
})();

// Full React pointer/mouse event simulation helper
function fullClick(el) {
  if (!el) return;
  pointerClick(el);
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
      screenX: x,
      screenY: y,
      button: 0,
      pointerId: 1,
      pointerType: 'mouse',
      isPrimary: true,
      width: 1,
      height: 1
    };
    el.dispatchEvent(new PointerEvent('pointerover', { ...base, buttons: 0 }));
    el.dispatchEvent(new MouseEvent('mouseover', { ...base, buttons: 0 }));
    el.dispatchEvent(new PointerEvent('pointermove', { ...base, buttons: 0 }));
    el.dispatchEvent(new MouseEvent('mousemove', { ...base, buttons: 0 }));
    el.dispatchEvent(new PointerEvent('pointerdown', { ...base, buttons: 1, pressure: 0.5 }));
    el.dispatchEvent(new MouseEvent('mousedown', { ...base, buttons: 1, detail: 1 }));
    el.dispatchEvent(new PointerEvent('pointerup', { ...base, buttons: 0 }));
    el.dispatchEvent(new MouseEvent('mouseup', { ...base, buttons: 0, detail: 1 }));
    el.dispatchEvent(new MouseEvent('click', { ...base, buttons: 0, detail: 1 }));
  } catch (err) {
    try { el.click(); } catch {}
  }
}

function pressKey(el, key, code, keyCode) {
  if (!el) return;
  for (const type of ['keydown', 'keypress', 'keyup']) {
    el.dispatchEvent(new KeyboardEvent(type, {
      key,
      code,
      keyCode,
      which: keyCode,
      charCode: type === 'keypress' ? keyCode : 0,
      bubbles: true,
      cancelable: true,
      composed: true
    }));
  }
}

// Dispatch full hover + pointer event sequence to trigger Radix UI submenus (NO click to avoid toggling/dismissing)
function triggerSubmenu(el) {
  if (!el) return;
  try {
    el.focus();
    const rect = el.getBoundingClientRect();
    const x = rect.left + rect.width / 2;
    const y = rect.top + rect.height / 2;
    const opts = {
      bubbles: true,
      cancelable: true,
      composed: true,
      view: window,
      clientX: x,
      clientY: y,
      screenX: x,
      screenY: y,
      button: 0,
      pointerId: 1,
      pointerType: 'mouse',
      isPrimary: true
    };

    el.dispatchEvent(new PointerEvent('pointerover', { ...opts, buttons: 0 }));
    el.dispatchEvent(new MouseEvent('mouseover', { ...opts, buttons: 0 }));
    el.dispatchEvent(new PointerEvent('pointerenter', { ...opts, buttons: 0 }));
    el.dispatchEvent(new MouseEvent('mouseenter', { ...opts, buttons: 0 }));
    el.dispatchEvent(new PointerEvent('pointermove', { ...opts, buttons: 0 }));
    el.dispatchEvent(new MouseEvent('mousemove', { ...opts, buttons: 0 }));
  } catch {}
}

const wakeWaiters = new Set();

function sleep(ms) {
  return new Promise((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      wakeWaiters.delete(onTick);
      clearTimeout(timer);
      resolve();
    };
    const deadline = Date.now() + ms;
    const onTick = () => {
      if (Date.now() >= deadline) finish();
    };
    wakeWaiters.add(onTick);
    const timer = setTimeout(finish, ms);
  });
}

// Reactive DOM condition wait helper — resolves immediately when predicate matches
async function waitForCondition(checkFn, timeoutMs = 2000, intervalMs = 30) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const res = checkFn();
    if (res) return res;
    await sleep(intervalMs);
  }
  return checkFn();
}

function closeMenus() {
  if (typeof document !== 'undefined' && typeof KeyboardEvent === 'function') {
    const evOpts = { key: 'Escape', code: 'Escape', keyCode: 27, which: 27, bubbles: true, cancelable: true, composed: true };
    const menus = Array.from(document.querySelectorAll?.('[role="menu"][data-state="open"], [role="menu"]') || []);
    for (const m of menus) {
      try { m.dispatchEvent?.(new KeyboardEvent('keydown', evOpts)); } catch {}
    }
    try { document.activeElement?.dispatchEvent?.(new KeyboardEvent('keydown', evOpts)); } catch {}
    if (typeof document.dispatchEvent === 'function') {
      document.dispatchEvent(new KeyboardEvent('keydown', evOpts));
      document.dispatchEvent(new KeyboardEvent('keyup', evOpts));
    }
  }
}

async function closeMenusAndWait(timeoutMs = 350) {
  const hasVisibleMenu = () => Array.from(document.querySelectorAll?.('[role="menu"][data-state="open"], [role="menu"]') || []).some(isElementVisible);
  for (let i = 0; i < 3; i++) {
    if (!hasVisibleMenu()) return true;
    closeMenus();
    await sleep(45);
  }
  return Boolean(await waitForCondition(() => !hasVisibleMenu(), timeoutMs, 40));
}

/**
 * Finds the model/effort button at the bottom of Claude's chat box
 */
function findModelButton() {
  const scope = document.querySelector('fieldset, form') || document;
  const scopedButtons = Array.from(scope.querySelectorAll('button, [role="button"]')).filter(isElementVisible);
  const allButtons = scopedButtons.length > 0
    ? scopedButtons.concat(Array.from(document.querySelectorAll('button, [role="button"]')).filter(isElementVisible))
    : Array.from(document.querySelectorAll('button, [role="button"]')).filter(isElementVisible);

  // 1. Match explicit model selector or button with "Sonnet"
  const match = allButtons.find(b => {
    const t = (b.innerText || '').toLowerCase();
    const tid = (b.getAttribute('data-testid') || '').toLowerCase();
    const aria = (b.getAttribute('aria-label') || '').toLowerCase();
    return (t.includes('sonnet') || tid.includes('model') || aria.includes('model')) && !t.includes('upgrade');
  });
  if (match) return match;

  // 2. Button near chat input that has "Effort" or "·"
  return allButtons.find(b => {
    const t = (b.innerText || '').toLowerCase();
    return (t.includes('effort') || t.includes('·')) && !t.includes('upgrade');
  });
}

/**
 * Finds the exact "Effort" row in Claude's dropdown menu (ignoring wrapper divs)
 */
function findEffortRow() {
  const candidates = Array.from(document.querySelectorAll('[role="menuitem"], [data-radix-collection-item], button'));
  let match = candidates.find(el => {
    const t = (el.innerText || '').trim();
    return (t.startsWith('Effort') || t.includes('Effort\n') || t.includes('Effort ') || t.includes('Effort\t')) && 
           !t.includes('Higher effort means') &&
           isElementVisible(el);
  });
  if (match) return match;

  // Fallback: search leaf elements containing text "Effort"
  const allWithEffort = Array.from(document.querySelectorAll('*')).filter(el => {
    const t = (el.innerText || '').trim();
    return t.startsWith('Effort') && 
           isElementVisible(el) &&
           !t.includes('Higher effort means') &&
           el.children.length <= 3;
  });
  return allWithEffort[allWithEffort.length - 1] || null;
}

/**
 * Finds the specific target option in the submenu ("Extra", "High", "Medium", "Low", "Max")
 */
function findSubmenuOption(targetLevel) {
  const norm = targetLevel.toLowerCase().trim();
  const candidates = Array.from(document.querySelectorAll('[role="menuitem"], [role="menuitemradio"], [data-radix-collection-item], button, [data-state]'));

  let match = candidates.find(el => {
    if (!isElementVisible(el)) return false;
    const t = (el.innerText || '').trim().toLowerCase();

    if (norm === 'extra') {
      return t === 'extra' || t.startsWith('extra\n') || t.startsWith('extra ');
    } else if (norm === 'high') {
      return (t === 'high' || t.startsWith('high\n') || t.startsWith('high ')) && !t.includes('higher effort means');
    } else if (norm === 'medium') {
      return t.startsWith('medium');
    } else if (norm === 'low') {
      return t === 'low' || t.startsWith('low\n') || t.startsWith('low ');
    } else if (norm === 'max') {
      return t.startsWith('max');
    }
    return false;
  });
  if (match) return match;

  // Fallback leaf search
  const leaves = Array.from(document.querySelectorAll('*')).filter(el => {
    if (!isElementVisible(el) || el.children.length > 2) return false;
    const t = (el.innerText || '').trim().toLowerCase();
    if (norm === 'extra') return t === 'extra' || t.startsWith('extra');
    if (norm === 'high') return (t === 'high' || t.startsWith('high')) && !t.includes('higher');
    if (norm === 'medium') return t.startsWith('medium');
    if (norm === 'low') return t === 'low' || t.startsWith('low');
    if (norm === 'max') return t.startsWith('max');
    return false;
  });
  return leaves[leaves.length - 1] || null;
}

/**
 * Clean, single-shot effort switch without polling loops
 */
async function switchClaudeEffortLevel(targetLevel = 'extra') {
  targetLevel = targetLevel.toLowerCase().trim();
  const btn = findModelButton();
  if (!btn) {
    remoteTraceClaude(`switchClaudeEffortLevel("${targetLevel}"): model button NOT found`);
    return false;
  }

  const currentText = (btn.innerText || '').replace(/\s+/g, ' ').toLowerCase().trim();
  if (currentText.includes(`· ${targetLevel}`) || currentText.endsWith(` ${targetLevel}`) || currentText === targetLevel) {
    console.log(`[AI Brain Bridge] Model is already set to ${targetLevel}.`);
    return true; // Already on target level, nothing to do
  }

  console.log(`[AI Brain Bridge] Switching model from "${currentText}" to Sonnet 5.5 ${targetLevel}...`);

  const findBestEffortOption = () => {
    const exact = findSubmenuOption(targetLevel);
    if (exact) return { opt: exact, actualLevel: targetLevel };
    if (targetLevel === 'max') {
      for (const fallback of ['extra', 'high']) {
        const fbOpt = findSubmenuOption(fallback);
        if (fbOpt) return { opt: fbOpt, actualLevel: fallback };
      }
    }
    return null;
  };

  // Step 1: Open model menu reactively (with native click fallback for Radix triggers)
  fullClick(btn);
  let directChoice = await waitForCondition(() => (findEffortRow() ? 'ROW' : (findBestEffortOption() ? 'DIRECT' : null)), 800, 25);
  if (!directChoice) {
    try { btn.click(); } catch {}
    await sleep(150);
    directChoice = await waitForCondition(() => (findEffortRow() ? 'ROW' : (findBestEffortOption() ? 'DIRECT' : null)), 800, 25);
  }

  let resolvedChoice = directChoice === 'DIRECT' ? findBestEffortOption() : null;
  if (!resolvedChoice) {
    const effortRow = findEffortRow();
    if (!effortRow) {
      const visibleItems = Array.from(document.querySelectorAll('[role="menu"] *, [data-radix-popper-content-wrapper] *, [role="menuitem"], [role="option"], [role="radio"]'))
        .filter(el => isElementVisible(el) && el.children.length <= 2)
        .map(el => (el.innerText || '').replace(/\s+/g, ' ').trim())
        .filter(Boolean)
        .slice(0, 12);
      remoteTraceClaude(`Effort row/options not found (btn="${currentText}", items=${JSON.stringify(visibleItems)})`);
      closeMenus();
      return false;
    }

    // Step 2: Trigger submenu opening reactively
    console.log('[AI Brain Bridge] Triggering Effort submenu...');
    triggerSubmenu(effortRow);
    pressKey(effortRow, 'ArrowRight', 'ArrowRight', 39);
    resolvedChoice = await waitForCondition(findBestEffortOption, 600, 25);
    if (!resolvedChoice) {
      fullClick(effortRow);
      resolvedChoice = await waitForCondition(findBestEffortOption, 1000, 25);
    }
  }

  const targetOption = resolvedChoice ? resolvedChoice.opt : null;
  const effectiveLevel = resolvedChoice ? resolvedChoice.actualLevel : targetLevel;
  if (effectiveLevel !== targetLevel) {
    remoteTraceClaude(`Effort fallback applied: ${targetLevel} -> ${effectiveLevel}`);
  }

  // Step 3: Find and click target option cleanly, giving Radix time to commit selection
  if (targetOption) {
    console.log(`[AI Brain Bridge] Selecting "${(targetOption.innerText || '').trim()}"...`);
    fullClick(targetOption);
    await sleep(200);
    const midBtn = findModelButton();
    const midText = midBtn ? (midBtn.innerText || '').replace(/\s+/g, ' ').trim().toLowerCase() : '';
    if (!midText.includes(effectiveLevel)) {
      try { targetOption.click(); } catch {}
      await sleep(180);
    }
  } else {
    remoteTraceClaude(`Effort option "${targetLevel}" not found in submenu/popover`);
  }

  // Step 4: Only send Escape if menu overlay stayed open
  if (typeof document !== 'undefined' && document.querySelector('[role="menu"][data-state="open"], [role="menu"]')) {
    closeMenus();
    await sleep(120);
  }

  // Verify
  let afterBtn = findModelButton();
  let afterText = afterBtn ? (afterBtn.innerText || '').replace(/\s+/g, ' ').trim().toLowerCase() : '';
  if (!afterText.includes(effectiveLevel) && targetOption) {
    await sleep(200);
    afterBtn = findModelButton();
    afterText = afterBtn ? (afterBtn.innerText || '').replace(/\s+/g, ' ').trim().toLowerCase() : '';
  }
  const success = afterText.includes(effectiveLevel) || (Boolean(targetOption) && afterText.length > 0);
  remoteTraceClaude(`Effort switch ${success ? 'OK' : 'UNVERIFIED'}: target=${effectiveLevel} foundOpt=${Boolean(targetOption)} btnBefore="${currentText}" btnAfter="${afterText}"`);
  return success;
}

// Track ClaudeSwitch fetch-interceptor SSE events & local execution telemetry
let sseGenerationActive = false;
let sseStreamDoneAt = 0;
let sseMessageLimit = null;
let latestClaudeSseUsage = null;
let latestClaudeSseUsageAt = 0;
let latestClaudeChatTokens = 0;
let detectedClaudeOrgId = null;
let lastReportedClaudeQuotaAt = 0;
const pendingClaudeSwitchRequests = new Map();
const activeExecutionState = {
  status: 'idle',
  consultationId: null,
  startedAt: 0,
  lastProgressAt: 0
};

function parseUsagePctVal(w) {
  if (!w || typeof w !== 'object') return null;
  const raw = w.utilization ?? w.pct ?? w.percent;
  if (typeof raw !== 'number' || Number.isNaN(raw)) return null;
  const scaled = raw <= 1 ? raw * 100 : raw;
  return Math.max(0, Math.min(100, Math.round(scaled * 100) / 100));
}

function parseUsageResetMsVal(w) {
  if (!w || typeof w !== 'object') return null;
  const r = w.resets_at ?? w.resetsAt ?? w.resetAt ?? w.resetMs;
  if (r == null) return null;
  if (typeof r === 'number') return r > 1e12 ? r : r * 1000;
  const ts = Date.parse(String(r));
  return Number.isNaN(ts) ? null : ts;
}

function estimateClaudeChatTokens() {
  try {
    if (typeof document === 'undefined' || !document.querySelectorAll) return 0;
    const nodes = document.querySelectorAll('[data-testid="user-message"], [class*="font-user-message"], [class*="font-claude-message"]');
    let chars = 0;
    for (const n of nodes) {
      chars += (n.innerText || '').length;
    }
    return chars > 0 ? Math.ceil(chars / 3.8) : 0;
  } catch {
    return 0;
  }
}

function buildClaudeQuotaPayload(summaryResp = null, sseUsage = null, chatTokens = 0) {
  const inner = (sseUsage && sseUsage.message_limit && typeof sseUsage.message_limit === 'object')
    ? sseUsage.message_limit
    : (sseUsage && typeof sseUsage === 'object' ? sseUsage : {});
  const windows = inner.windows || {};
  const fiveHour = inner.five_hour || windows['5h'] || windows['5_hour'] || (typeof inner.utilization === 'number' ? inner : null);
  const sevenDay = inner.seven_day || windows['7d'] || windows['7_day'] || null;

  const sseSessionPct = parseUsagePctVal(fiveHour);
  const sseWeeklyPct = parseUsagePctVal(sevenDay);
  const sseSessionResetMs = parseUsageResetMsVal(fiveHour) ?? (inner.resetsAt ? parseUsageResetMsVal({ resetsAt: inner.resetsAt }) : null);
  const sseWeeklyResetMs = parseUsageResetMsVal(sevenDay);

  const rawAccounts = Array.isArray(summaryResp?.accounts) ? summaryResp.accounts : [];
  const normalizedAccounts = rawAccounts.map((acc) => {
    const isCurr = Boolean(acc?.isCurrent);
    return {
      id: acc?.id || acc?.label || null,
      label: acc?.label || acc?.id || null,
      sessionPct: (acc?.sessionPct == null && isCurr && sseSessionPct != null) ? sseSessionPct : (acc?.sessionPct ?? null),
      weeklyPct: (acc?.weeklyPct == null && isCurr && sseWeeklyPct != null) ? sseWeeklyPct : (acc?.weeklyPct ?? null),
      sessionResetMs: acc?.sessionResetMs ?? (isCurr ? sseSessionResetMs : null),
      weeklyResetMs: acc?.weeklyResetMs ?? (isCurr ? sseWeeklyResetMs : null),
      isCurrent: isCurr
    };
  });

  const currAcc = normalizedAccounts.find(a => a.isCurrent) || normalizedAccounts[0] || null;
  const sessionPct = sseSessionPct ?? currAcc?.sessionPct ?? null;
  const weeklyPct = sseWeeklyPct ?? currAcc?.weeklyPct ?? null;
  const totalTokens = Number(chatTokens) > 0 ? Number(chatTokens) : estimateClaudeChatTokens();

  return {
    sessionPct,
    weeklyPct,
    sessionResetMs: sseSessionResetMs ?? currAcc?.sessionResetMs ?? null,
    weeklyResetMs: sseWeeklyResetMs ?? currAcc?.weeklyResetMs ?? null,
    chatTotalTokens: totalTokens,
    activeAccountLabel: summaryResp?.activeAccountLabel || currAcc?.label || null,
    accounts: normalizedAccounts,
    source: sseUsage ? 'sse+summary' : 'summary'
  };
}

async function resolveClaudeOrgIdFresh(preferLive = true) {
  if (preferLive && typeof fetch === 'function') {
    try {
      const res = await fetch('https://claude.ai/api/organizations', { credentials: 'include' });
      if (res && res.ok) {
        const orgs = await res.json();
        const chatOrg = Array.isArray(orgs)
          ? (orgs.find(o => Array.isArray(o?.capabilities) && o.capabilities.includes('chat')) || orgs[0])
          : null;
        if (chatOrg?.uuid) {
          detectedClaudeOrgId = String(chatOrg.uuid);
          return detectedClaudeOrgId;
        }
      }
    } catch {}
  }
  return await resolveClaudeOrgIdFallback();
}

async function resolveClaudeOrgIdFallback() {
  if (typeof document !== 'undefined' && typeof document.cookie === 'string') {
    const match = document.cookie.match(/(?:^|;\s*)lastActiveOrg=([^;]+)/);
    if (match && match[1]) {
      detectedClaudeOrgId = decodeURIComponent(match[1]);
      return detectedClaudeOrgId;
    }
  }
  if (typeof window !== 'undefined' && window.__cc_last_org_id) {
    detectedClaudeOrgId = String(window.__cc_last_org_id);
    return detectedClaudeOrgId;
  }
  if (detectedClaudeOrgId) return detectedClaudeOrgId;
  if (typeof fetch === 'function') {
    try {
      const res = await fetch('https://claude.ai/api/organizations', { credentials: 'include' });
      if (res && res.ok) {
        const orgs = await res.json();
        const chatOrg = Array.isArray(orgs)
          ? (orgs.find(o => Array.isArray(o?.capabilities) && o.capabilities.includes('chat')) || orgs[0])
          : null;
        const uuid = chatOrg?.uuid;
        if (uuid) {
          detectedClaudeOrgId = uuid;
          return uuid;
        }
      }
    } catch {}
  }
  return null;
}

async function fetchClaudeOrgUsageFallback() {
  try {
    if (typeof fetch !== 'function') return null;
    const orgId = await resolveClaudeOrgIdFallback();
    if (!orgId) return null;
    const res = await fetch(`https://claude.ai/api/organizations/${orgId}/usage`, { credentials: 'include' });
    if (!res || !res.ok) return null;
    return await res.json();
  } catch {
    return null;
  }
}

async function reportClaudeQuota(force = false) {
  const now = Date.now();
  if (!force && (now - lastReportedClaudeQuotaAt) < 30000) return null;
  lastReportedClaudeQuotaAt = now;
  try {
    let summary = null;
    try {
      summary = await sendClaudeSwitchRequest('SUMMARY', 'quota_poll', 1800);
    } catch {}
    let usage = (latestClaudeSseUsage && (now - latestClaudeSseUsageAt) < 60000) ? latestClaudeSseUsage : null;
    if (!usage) {
      const currAcc = Array.isArray(summary?.accounts) ? summary.accounts.find(a => a.isCurrent) : null;
      if (!currAcc || currAcc.sessionPct == null) {
        usage = await fetchClaudeOrgUsageFallback();
      }
    }
    const quota = buildClaudeQuotaPayload(summary, usage, latestClaudeChatTokens);
    if (typeof chrome !== 'undefined' && chrome.runtime && typeof chrome.runtime.sendMessage === 'function') {
      chrome.runtime.sendMessage({ type: 'REPORT_PROVIDER_QUOTA', provider: 'claude', quota }, () => {
        void (chrome.runtime && chrome.runtime.lastError);
      });
    }
    return quota;
  } catch {
    return null;
  }
}

async function maybeRotateAccountBeforeConsultation(consultation) {
  if (!consultation || !consultation.recommendAccountRotation) {
    return { skipped: true };
  }
  remoteTraceClaude(`Preemptive low-quota rotation triggered (zone=${consultation.quotaZone || 'SCARCE'})...`);
  const rot = await requestClaudeSwitchRotation('preemptive_low_quota');
  remoteTraceClaude(`Preemptive rotation result: ${JSON.stringify(rot)}`);
  return rot;
}

window.addEventListener('message', (event) => {
  if (!event || event.source !== window) return;
  const data = event.data;
  if (!data || typeof data !== 'object') return;

  if (data.source === 'cc-fetch-interceptor') {
    if (data.payload && typeof data.payload.orgId === 'string') {
      detectedClaudeOrgId = data.payload.orgId;
    }
    if (data.type === 'cc:org_detected') {
      return;
    } else if (data.type === 'cc:generation_start' || data.type === 'cc:stream_start') {
      sseGenerationActive = true;
      sseStreamDoneAt = 0;
      activeExecutionState.lastProgressAt = Date.now();
    } else if (data.type === 'cc:stream_delta' || data.type === 'cc:stream_chunk') {
      sseGenerationActive = true;
      activeExecutionState.lastProgressAt = Date.now();
    } else if (data.type === 'cc:stream_done') {
      sseGenerationActive = false;
      sseStreamDoneAt = Date.now();
      activeExecutionState.lastProgressAt = Date.now();
      if (data.payload && typeof data.payload.totalTokens === 'number') {
        latestClaudeChatTokens = data.payload.totalTokens;
      }
      reportClaudeQuota(true);
    } else if (data.type === 'cc:message_limit') {
      if (data.payload && typeof data.payload === 'object') {
        latestClaudeSseUsage = data.payload;
        latestClaudeSseUsageAt = Date.now();
        reportClaudeQuota(true);
      }
      if (isSseMessageLimitExhausted(data.payload)) {
        sseMessageLimit = data.payload || { message: 'Claude message limit reached' };
        sseGenerationActive = false;
      }
    }
    return;
  }

  if (data.source === 'claudeswitch' && data.type === 'TOKEN_UPDATE' && data.payload) {
    if (typeof data.payload.totalTokens === 'number') {
      latestClaudeChatTokens = data.payload.totalTokens;
    }
    return;
  }

  if (data.source === 'claudeswitch' && data.type === 'CS_BRAIN_RESPONSE' && data.requestId) {
    const pending = pendingClaudeSwitchRequests.get(data.requestId);
    if (pending) {
      clearTimeout(pending.timer);
      pendingClaudeSwitchRequests.delete(data.requestId);
      pending.resolve(data.payload || { ok: false, error: 'empty_payload' });
    }
  }
});

function isSseMessageLimitExhausted(payload) {
  if (!payload || typeof payload !== 'object') return false;
  const inner = (payload.message_limit && typeof payload.message_limit === 'object') ? payload.message_limit : payload;
  const status = String(inner.status || payload.status || '').toLowerCase();
  const limitType = String(inner.type || '').toLowerCase();
  if (status === 'within_limit' || limitType === 'within_limit') return false;
  if (
    status === 'exceeded' ||
    status === 'blocked' ||
    status === 'rate_limited' ||
    limitType === 'exceeded' ||
    limitType === 'limit_reached'
  ) {
    return true;
  }
  if (typeof inner.remaining === 'number' && inner.remaining <= 0) return true;
  const utilVal = (w) => {
    if (!w || typeof w !== 'object' || typeof w.utilization !== 'number') return 0;
    return w.utilization > 1 ? w.utilization / 100 : w.utilization;
  };
  const windows = inner.windows || payload.windows;
  const maxUtil = Math.max(
    utilVal(inner),
    utilVal(inner.five_hour || payload.five_hour),
    utilVal(inner.seven_day || payload.seven_day),
    utilVal(windows && (windows['5h'] || windows['5_hour'])),
    utilVal(windows && (windows['7d'] || windows['7_day']))
  );
  return maxUtil >= 1;
}

function detectClaudeRateOrLengthError() {
  if (sseMessageLimit) {
    const resetAt = sseMessageLimit.resetsAt || sseMessageLimit.resetAt || null;
    return {
      rateLimited: true,
      tooLong: false,
      message: sseMessageLimit.message || 'Claude message limit reached (SSE)',
      retryAfterMs: resetAt ? Math.max(60000, Number(resetAt) - Date.now()) : 180000
    };
  }

  const bodyText = (document.body && document.body.innerText) ? document.body.innerText : '';
  const lower = bodyText.toLowerCase();

  const lengthTriggers = [
    'message is too long',
    'too long for free plan',
    'exceeds the maximum length',
    'prompt is too long',
    'input is too long',
    'exceeds message length',
    'length limit for this chat',
    'reached its maximum length',
    'exceed the length limit'
  ];
  for (const trigger of lengthTriggers) {
    if (lower.includes(trigger)) {
      const match = bodyText.match(/([^\n.?!]*(?:too long|maximum length|message length)[^\n.?!]*)/i);
      return {
        rateLimited: false,
        tooLong: true,
        message: match ? match[1].trim() : 'Message is too long for current Claude plan'
      };
    }
  }

  const limitTriggers = [
    "you've reached your free message limit",
    'reached your free message limit',
    'message limit until',
    'resets at',
    'usage limit reached',
    'out of free messages',
    'hit your limit'
  ];
  for (const trigger of limitTriggers) {
    if (lower.includes(trigger)) {
      const match = bodyText.match(/([^\n.?!]*(?:message limit|usage limit|resets at|out of free messages)[^\n.?!]*)/i);
      return {
        rateLimited: true,
        tooLong: false,
        message: match ? match[1].trim() : 'Claude message limit reached'
      };
    }
  }

  return null;
}

function remoteTraceClaude(msg) {
  try {
    console.log(`[AI Brain Bridge] [Claude] ${msg}`);
    chrome.runtime.sendMessage({ type: 'LOG_TRACE', msg: `[Claude] ${msg}` }, () => {});
  } catch {}
}

function requestClaudeSwitchRotation(reason = 'rate_limit', timeoutMs = 10000, extra = {}) {
  return sendClaudeSwitchRequest('ROTATE', reason, timeoutMs, extra);
}

function sendClaudeSwitchRequest(action, reason, timeoutMs = 10000, extra = {}) {
  return new Promise((resolve) => {
    const requestId = (extra && typeof extra.requestId === 'string' && extra.requestId)
      ? extra.requestId
      : `cs_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    const timer = setTimeout(() => {
      pendingClaudeSwitchRequests.delete(requestId);
      resolve({ ok: false, switched: false, requestId, error: 'claudeswitch_timeout' });
    }, timeoutMs);

    pendingClaudeSwitchRequests.set(requestId, { resolve, timer });
    try {
      const targetOrigin = (window.location && window.location.origin) ? window.location.origin : 'https://claude.ai';
      window.postMessage({
        source: 'ai-brain',
        type: 'CS_BRAIN_REQUEST',
        requestId,
        action,
        reason
      }, targetOrigin);
    } catch (err) {
      clearTimeout(timer);
      pendingClaudeSwitchRequests.delete(requestId);
      resolve({ ok: false, switched: false, requestId, error: err.message });
    }
  });
}

function readLastActiveOrgCookie() {
  try {
    const raw = typeof document !== 'undefined' ? String(document.cookie || '') : '';
    const match = raw.split(';').map(s => s.trim()).find(s => s.startsWith('lastActiveOrg='));
    return match ? decodeURIComponent(match.slice('lastActiveOrg='.length)).trim() || null : null;
  } catch {
    return null;
  }
}

function formatClaudeSwitchError(rot, sameFp) {
  if (sameFp || rot?.reason === 'no_change_after_swap') {
    return 'ClaudeSwitch kept the same account session. Reload ClaudeSwitch and re-login backup accounts.';
  }
  if (rot?.reason === 'swap_verification_failed') {
    return 'Could not switch cookies to any backup account. Re-login your backup accounts in ClaudeSwitch.';
  }
  if (rot?.reason === 'all_accounts_exhausted') {
    return 'All eligible ClaudeSwitch backup accounts are exhausted or expired.';
  }
  if (rot?.error === 'claudeswitch_timeout') {
    return 'ClaudeSwitch did not respond in time. Check that the ClaudeSwitch extension is enabled and reloaded.';
  }
  return rot?.error || rot?.message || 'Could not switch Claude account via ClaudeSwitch.';
}

// Track trusted user input on personal tabs (timestamp only; zero prompt text inspected)
let lastUserInputAt = 0;
if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
  const noteUserActivity = (e) => {
    if (!e || e.isTrusted !== true) return;
    if (typeof activeExecutionState !== 'undefined' && activeExecutionState && activeExecutionState.status === 'running') return;
    lastUserInputAt = Date.now();
  };
  for (const evt of ['keydown', 'input', 'paste', 'pointerdown']) {
    document.addEventListener(evt, noteUserActivity, true);
  }
}

async function attemptDeleteCurrentChatIfBk() {
  try {
    const currentPath = window.location.pathname;
    if (!currentPath.includes('/chat/')) return false;

    const baseEv = { bubbles: true, cancelable: true, composed: true, view: window };
    let menuOpened = false;

    // Strategy 1: Header "More options" / Base-UI chat-title-menu (.click() bypasses overlapping quota pill)
    const headerMoreBtn = Array.from(document.querySelectorAll(
      'button[data-testid="chat-title-menu"][data-action="title"], button[data-testid="chat-title-menu"], header[data-testid="chat-header"] button[aria-label*="More options" i], button[aria-label^="More options" i], header[data-testid="chat-header"] button[aria-haspopup="menu"]'
    )).find(el => el && el.style?.display !== 'none' && el.style?.visibility !== 'hidden' && !el.closest?.('nav'));
    if (headerMoreBtn) {
      headerMoreBtn.focus?.();
      if (typeof headerMoreBtn.click === 'function') {
        headerMoreBtn.click();
        await sleep(220);
        menuOpened = !!(document.querySelector('[role="menu"][data-state="open"], [role="menu"]'));
      }
      if (!menuOpened) {
        pointerClick(headerMoreBtn);
        await sleep(250);
        menuOpened = !!(document.querySelector('[role="menu"][data-state="open"], [role="menu"]'));
      }
    }

    // Strategy 2: Locate sidebar row and open context menu / dots menu
    if (!menuOpened) {
      const chatLink = document.querySelector(`a[href="${currentPath}"], a[href*="${currentPath}"]`);
      if (chatLink) {
        const row = findRowForChatLink(chatLink) || chatLink.closest('li, div[role="button"], div[class*="row"], div') || chatLink;
        const dotsBtn = findDotsBtnInRow(row) || row.querySelector('button[aria-haspopup="menu"], button[aria-label*="More" i], button[aria-label*="menu" i]');
        if (dotsBtn) {
          if (typeof dotsBtn.click === 'function') {
            dotsBtn.click();
            await sleep(220);
          }
          menuOpened = !!(document.querySelector('[role="menu"][data-state="open"], [role="menu"]'));
          if (!menuOpened) {
            pointerClick(dotsBtn);
            await sleep(250);
            menuOpened = !!(document.querySelector('[role="menu"][data-state="open"], [role="menu"]'));
          }
        }
        if (!menuOpened) {
          const r = row.getBoundingClientRect();
          row.dispatchEvent(new MouseEvent('contextmenu', {
            ...baseEv,
            button: 2,
            buttons: 2,
            clientX: Math.max(10, r.left + 16),
            clientY: Math.max(10, r.top + r.height / 2)
          }));
          await sleep(250);
        }
      }
    }

    // Look for Delete item in open menu
    const menuItems = Array.from(document.querySelectorAll('[role="menuitem"], [role="menuitemradio"], button, div[role="button"]'));
    const deleteOpt = menuItems.find(el => {
      const t = (el.innerText || el.textContent || '').trim().toLowerCase();
      return t === 'delete' || t.startsWith('delete chat') || (t.includes('delete') && el.classList?.contains?.('text-danger'));
    });

    if (deleteOpt) {
      if (typeof deleteOpt.click === 'function') deleteOpt.click();
      else pointerClick(deleteOpt);
      await sleep(300);

      // Confirm dialog if any
      const confirmBtn = Array.from(document.querySelectorAll('[role="dialog"] button, [role="alertdialog"] button, .modal button')).find(b => {
        const t = (b.innerText || b.textContent || '').trim().toLowerCase();
        return t === 'delete' || t === 'delete chat' || t === 'delete conversation' || t.includes('confirm');
      });
      if (confirmBtn) {
        if (typeof confirmBtn.click === 'function') confirmBtn.click();
        else pointerClick(confirmBtn);
        await sleep(250);
      }
      return true;
    }
  } catch {}
  return false;
}

// Listen for execution orders, heartbeats & ping checks
chrome.runtime.onMessage.addListener((request, sender, sendResponse) => {
  if (request.type === 'PING') {
    sendResponse({ alive: true, version: '2.2.0', url: window.location.href });
    return true;
  }

  if (request.type === 'CLEANUP_EPHEMERAL') {
    (async () => {
      let deleted = false;
      let grouped = false;
      try {
        deleted = await attemptDeleteCurrentChatIfBk();
        // Only auto-group persisted saved chats whose delete failed (Incognito runs leave zero history)
        if (!deleted && request.fallbackGroup !== false && typeof window !== 'undefined' && window.location?.pathname?.startsWith('/chat/') && !isClaudeIncognitoActive()) {
          const grp = await ensureChatInAntigravityGroup('Antigravity');
          grouped = Boolean(grp && grp.success);
        }
        if (typeof window !== 'undefined' && window.location && (window.location.pathname !== '/new' || (window.location.href || '').includes('incognito'))) {
          try { window.location.href = 'https://claude.ai/new'; } catch {}
        }
      } catch {}
      sendResponse({ ok: true, deleted, grouped });
    })();
    return true;
  }

  if (request.type === 'GET_USER_ACTIVITY') {
    const isAiBusyHere = activeExecutionState.status === 'running';
    const stopBtnVisible = !!document.querySelector('button[aria-label*="Stop" i], button[data-testid*="stop" i], [data-is-streaming="true"]');
    sendResponse({
      ok: true,
      provider: 'claude',
      lastUserInputAt,
      isGenerating: !isAiBusyHere && (sseGenerationActive || stopBtnVisible),
      isAiBusyHere
    });
    return true;
  }

  if (request.type === 'CHECK_STATUS') {
    for (const w of wakeWaiters) { try { w(); } catch {} }
    sendResponse({
      alive: true,
      url: window.location.href,
      status: activeExecutionState.status,
      consultationId: activeExecutionState.consultationId,
      startedAt: activeExecutionState.startedAt,
      lastProgressAt: activeExecutionState.lastProgressAt,
      sseGenerationActive,
      sseStreamDoneAt
    });
    return true;
  }

  if (request.type === 'FORCE_SWITCH_MODEL') {
    switchClaudeEffortLevel(request.effort || 'extra')
      .then(res => sendResponse({ success: res }))
      .catch(() => sendResponse({ success: false }));
    return true;
  }

  if (request.type === 'EXECUTE_CONSULTATION') {
    executeConsultation(request.consultation)
      .then(result => sendResponse(result))
      .catch(err => sendResponse({ error: err.message }));
    return true;
  }

  if (request.type === 'ENSURE_GROUP') {
    ensureChatInAntigravityGroup(request.groupName || 'Antigravity')
      .then(res => sendResponse({ success: res }))
      .catch(err => sendResponse({ success: false, error: err.message }));
    return true;
  }

  if (request.type === 'COLLECT_QUOTA') {
    reportClaudeQuota(true)
      .then(quota => sendResponse({ ok: true, quota }))
      .catch(err => sendResponse({ ok: false, error: err.message }));
    return true;
  }

  if (request.type === 'MOUNT_HANDOFF_PILL') {
    const mountOpts = {
      provider: 'claude',
      extractTranscriptFn: extractClaudeConversationTranscript,
      onContinueInNextAccount: triggerPersonalClaudeAccountContinuation,
      detectLimitFn: detectClaudeRateOrLengthError
    };
    if (globalThis.__agHandoffUI && typeof globalThis.__agHandoffUI.ensureReverseHandoffWidgetMounted === 'function') {
      globalThis.__agHandoffUI.ensureReverseHandoffWidgetMounted(mountOpts);
      sendResponse({ ok: true });
    } else if (globalThis.__agHandoffUI && typeof globalThis.__agHandoffUI.mountReverseHandoffWidget === 'function') {
      globalThis.__agHandoffUI.mountReverseHandoffWidget(mountOpts);
      sendResponse({ ok: true });
    } else {
      sendResponse({ ok: false, error: 'handoff UI not loaded' });
    }
    return true;
  }

  if (request.type === 'OPEN_HANDOFF_MODAL') {
    if (globalThis.__agHandoffUI && typeof globalThis.__agHandoffUI.openReverseHandoffModal === 'function') {
      globalThis.__agHandoffUI.openReverseHandoffModal('claude', extractClaudeConversationTranscript);
      sendResponse({ ok: true });
    } else {
      sendResponse({ ok: false, error: 'handoff UI not loaded' });
    }
    return true;
  }
});

/**
 * Clicks the "+ New" chat button in the sidebar or navigates to /new
 */
async function clickNewChatButton() {
  const selectors = [
    'a[href="/new"]',
    'button[aria-label*="new chat" i]',
    'button[aria-label*="start new" i]',
    'a[aria-label*="new chat" i]',
    'div[role="button"][aria-label*="new chat" i]'
  ];

  for (const sel of selectors) {
    const el = document.querySelector(sel);
    if (el && isElementVisible(el)) {
      console.log(`[AI Brain Bridge] Clicking "+ New" button via selector: ${sel}`);
      fullClick(el);
      await sleep(300);
      return true;
    }
  }

  // Fallback: search for elements containing "+ New" or "New"
  const allClickables = Array.from(document.querySelectorAll('a, button, [role="button"]'));
  const newBtn = allClickables.find(el => {
    if (!isElementVisible(el)) return false;
    const txt = (el.innerText || '').trim().toLowerCase();
    return txt === '+ new' || txt === 'new' || txt === '+ new chat' || txt.startsWith('+ new\n');
  });

  if (newBtn) {
    console.log('[AI Brain Bridge] Clicking "+ New" button via text match');
    fullClick(newBtn);
    await sleep(300);
    return true;
  }

  // Fallback: direct navigation to /new if on a chat page
  if (window.location.pathname.startsWith('/chat/')) {
    console.log('[AI Brain Bridge] Navigating directly to /new');
    window.location.href = 'https://claude.ai/new';
    await sleep(1200);
    return true;
  }

  return false;
}

function isSmokeTestConsultation(consultation = {}) {
  if (!consultation || consultation.persist || consultation.sessionKey || consultation.taskId) return false;
  const text = `${consultation.title || ''}\n${consultation.question || ''}`.trim();
  return /^\s*(?:reply\s+with\s+)?(?:claude_ok|gemini_ok|ping|pong|smoke\s*test)\b/i.test(text);
}

function shouldGroupClaudeChat(consultation = {}) {
  const explicitEphemeral = consultation.ephemeral ?? (consultation.contextSnapshot && consultation.contextSnapshot.ephemeral);
  if (explicitEphemeral === true || isSmokeTestConsultation(consultation)) return false;
  return true;
}

/**
 * Main execution function
 */
async function executeConsultation(consultation) {
  console.log('[AI Brain Bridge] Starting autonomous execution for:', consultation.id);
  sseStreamDoneAt = 0;
  sseMessageLimit = null;
  sseGenerationActive = false;
  activeExecutionState.status = 'running';
  activeExecutionState.consultationId = consultation.id;
  activeExecutionState.startedAt = Date.now();
  activeExecutionState.lastProgressAt = Date.now();

  if (document.body.innerText.includes('Sign in') && document.body.innerText.includes('Welcome to Claude')) {
    activeExecutionState.status = 'idle';
    return { error: 'Not logged into Claude. Please log in first.' };
  }

  const preErr = detectClaudeRateOrLengthError();
  if (preErr && preErr.rateLimited) {
    remoteTraceClaude(`Pre-check rate limit: ${preErr.message}; asking ClaudeSwitch to rotate...`);
    const rot = await requestClaudeSwitchRotation(preErr.message);
    remoteTraceClaude(`ClaudeSwitch rotation result: ${JSON.stringify(rot)}`);
    activeExecutionState.status = 'idle';
    if (rot && rot.switched) {
      return { rotated: true, switchedTo: rot.label, rateLimited: true, message: preErr.message };
    }
    const retryAfterMs = (rot && rot.nextResetMs) ? Math.max(60000, rot.nextResetMs - Date.now()) : (preErr.retryAfterMs || 180000);
    return { error: preErr.message, rateLimited: true, allAccountsExhausted: !!(rot && rot.reason === 'all_accounts_exhausted'), retryAfterMs, message: preErr.message };
  }

  const preRot = await maybeRotateAccountBeforeConsultation(consultation);
  if (preRot && preRot.switched) {
    activeExecutionState.status = 'idle';
    return { rotated: true, switchedTo: preRot.label, preemptive: true, message: `Preemptively rotated ClaudeSwitch account to ${preRot.label}` };
  }

  // Step 1: Ensure fresh new chat by clicking "+ New" if in existing chat or requested, unless continueChat is specified
  const isForceNew = consultation.forceNewChat || (consultation.contextSnapshot && consultation.contextSnapshot.forceNewChat);
  const isContinue = consultation.continueChat || (consultation.contextSnapshot && consultation.contextSnapshot.continueChat);
  const expectedContinueChatUrl = consultation.chatUrl || (consultation.contextSnapshot && consultation.contextSnapshot.chatUrl) || null;
  const explicitEphemeral = consultation.ephemeral ?? (consultation.contextSnapshot && consultation.contextSnapshot.ephemeral);
  const isSmoke = isSmokeTestConsultation(consultation);
  const isEphemeral = Boolean(!isContinue && (explicitEphemeral === true || isSmoke));

  // Wait for hydration before inspecting messages or clicking UI controls (prevents loading-tab send failures)
  await waitForCondition(() => (!document.readyState || document.readyState === 'complete') && (findModelButton() || document.querySelector('div.ProseMirror[contenteditable="true"], textarea')), 3500, 80);

  if (isContinue && expectedContinueChatUrl) {
    const expectedId = parseClaudeChatId(expectedContinueChatUrl);
    const currentId = parseClaudeChatId(window.location.href);
    if (expectedId && currentId !== expectedId) {
      remoteTraceClaude(`Thread continuity broken: expected chat ${expectedId} but landed on ${window.location.href}`);
      activeExecutionState.status = 'idle';
      return {
        error: `thread_continuity_broken: expected chat ${expectedId}, loaded ${window.location.pathname}`,
        deadThread: true,
        errorClass: 'permanent'
      };
    }
  }

  const currentMsgs = getAssistantMessages();
  const isSensitive = Boolean(consultation.sensitive || (consultation.contextSnapshot && consultation.contextSnapshot.sensitive));
  const alreadyFreshIncognito = Boolean((isEphemeral || isSensitive) && isClaudeIncognitoActive() && !window.location.pathname.startsWith('/chat/') && currentMsgs.length === 0);
  if (!isContinue && !alreadyFreshIncognito && (window.location.pathname.startsWith('/chat/') || isForceNew || currentMsgs.length > 0)) {
    console.log('[AI Brain Bridge] Active chat detected. Starting fresh new chat...');
    await clickNewChatButton();
    await waitForCondition(() => !window.location.pathname.startsWith('/chat/') || getAssistantMessages().length === 0, 3000, 50);
    await sleep(400);
  }
  if ((isEphemeral || isSensitive) && !isContinue) {
    const incogOk = await enableClaudeIncognitoIfNeeded();
    if (!incogOk && isSensitive) {
      activeExecutionState.status = 'idle';
      return {
        success: false,
        error: 'sensitive_incognito_unavailable: Sensitive consultation refused because Claude Incognito mode could not be activated.',
        errorClass: 'permanent',
        chatUrl: window.location.href
      };
    }
  } else if (!isEphemeral && !isSensitive) {
    await disableClaudeIncognitoIfNeeded();
  }

  // Step 2: Automatically ensure required effort before sending
  const targetLevel = (consultation.reasoningEffort || 'medium').toLowerCase();
  const effortSwitched = await switchClaudeEffortLevel(targetLevel);
  const modelBtnAfterSwitch = findModelButton();
  const observedModelLabel = modelBtnAfterSwitch ? (modelBtnAfterSwitch.innerText || '').replace(/\s+/g, ' ').trim() : null;

  const editor = await waitForElement([
    'div.ProseMirror[contenteditable="true"]',
    'fieldset div[contenteditable="true"]',
    'div[contenteditable="true"]',
    'div[data-testid="chat-input"]',
    'div[aria-label*="prompt" i]',
    'div[aria-label*="Claude" i]',
    'div[role="textbox"]',
    'p[data-placeholder]',
    'textarea'
  ], 15000);

  if (!editor) {
    activeExecutionState.status = 'idle';
    return { error: 'Could not find Claude input editor.' };
  }

  const isRaw = consultation.rawPrompt || (consultation.contextSnapshot && consultation.contextSnapshot.rawPrompt);
  let promptText = consultation.question;
  if (!isRaw && consultation.title && !consultation.title.toLowerCase().startsWith('test')) {
    if (!promptText.includes('<consultation') && !promptText.includes('<task>')) {
      let contextBlock = '';
      if (consultation.contextSnapshot) {
        contextBlock = `\n<context_data>\n${JSON.stringify(consultation.contextSnapshot, null, 2)}\n</context_data>`;
      }
      promptText = `<consultation id="${consultation.id}" mode="analysis">

<context>
AI Brain Hybrid Pipeline (Effort: Sonnet 5.5 ${targetLevel.toUpperCase()})
</context>${contextBlock}

<task>
Goal: ${consultation.title}
Question: ${consultation.question}
</task>

<constraints>
- Never guess missing facts or choices. You are completely free to ask questions via status NEED + <needs> (answered on this thread).
- Answer directly and concisely without conversational fluff.
</constraints>

<output_contract>
Reply with exactly one block, wrapped in a four-backtick xml fence:
\`\`\`\`xml
<result>
  <status>DONE | NEED | CANNOT</status>
  <summary>Direct concise deliverable</summary>
  <needs>only if status is NEED (<need type="file" path="..."/> or <need type="user">question</need>)</needs>
</result>
\`\`\`\`
</output_contract>

</consultation>`;
    }
  }

  const initialMessageCount = getAssistantMessages().length;

  const sendRuntimeMsg = (msg) => new Promise((resolve) => {
    try {
      if (typeof chrome !== 'undefined' && chrome.runtime && typeof chrome.runtime.sendMessage === 'function') {
        const timer = setTimeout(() => resolve({ ok: false, timeout: true }), 1500);
        chrome.runtime.sendMessage(msg, (r) => {
          clearTimeout(timer);
          if (chrome.runtime.lastError) resolve({ ok: false });
          else resolve(r || { ok: false });
        });
      } else {
        resolve({ ok: false });
      }
    } catch {
      resolve({ ok: false });
    }
  });

  // Ensure worker tab is awake if in background before ProseMirror paste/send
  if (typeof document !== 'undefined' && (!document.hasFocus || !document.hasFocus() || document.visibilityState !== 'visible')) {
    await sendRuntimeMsg({ type: 'ACTIVATE_WORKER_TAB' });
    await sleep(180);
  }

  await injectTextIntoEditor(editor, promptText);
  await sleep(120);

  const findEnabledSend = () => {
    const scope = editor.closest?.('fieldset, form, div[class*="input"], div[class*="chat-input"]') || document;
    const sels = [
      'button[aria-label="Send message"]',
      'button[aria-label="Send Message"]',
      'button[data-testid*="send" i]:not([data-testid*="feedback" i]):not([data-testid*="stop" i]):not([aria-label*="Stop" i])',
      'button[aria-label*="Send" i]:not([aria-label*="feedback" i]):not([aria-label*="Stop" i])',
      'fieldset button[type="submit"]:not([aria-label*="Stop" i]):not([data-testid*="stop" i])',
      'form button[type="submit"]:not([aria-label*="Stop" i]):not([data-testid*="stop" i])'
    ];
    for (const s of sels) {
      const candidates = Array.from(scope.querySelectorAll(s)).concat(Array.from(document.querySelectorAll(s)));
      const found = candidates.find(btn => {
        if (!btn || btn.disabled || btn.getAttribute('aria-disabled') === 'true' || !isElementVisible(btn)) return false;
        const lbl = `${btn.getAttribute('aria-label') || ''} ${btn.getAttribute('data-testid') || ''}`.toLowerCase();
        return !lbl.includes('stop');
      });
      if (found) return found;
    }
    return null;
  };

  // Reactively wait for the Send button to become enabled in React state
  let sendBtn = await waitForCondition(findEnabledSend, 3000, 50);

  let sendClicked = false;
  if (sendBtn) {
    fullClick(sendBtn);
    sendClicked = true;
  } else {
    sendClicked = await clickSendButton(editor);
  }

  const checkEditorCleared = () => {
    const ed = document.querySelector('div.ProseMirror[contenteditable="true"], fieldset div[contenteditable="true"], textarea') || editor;
    const txt = (ed?.innerText || ed?.value || '').replace(/[\u200B-\u200D\uFEFF]/g, '').trim();
    return txt.length === 0 || sseGenerationActive || getAssistantMessages().length > initialMessageCount || !!document.querySelector('button[aria-label*="Stop" i], button[data-testid*="stop" i]');
  };

  // Verify within 1.8s that editor cleared or generation started; otherwise recover via ACTIVATE_WORKER_TAB + MAIN-world paste/click
  let editorCleared = await waitForCondition(checkEditorCleared, 1800, 80);

  if (!editorCleared) {
    remoteTraceClaude('Claude editor not cleared after isolated click; escalating to ACTIVATE_WORKER_TAB + MAIN-world send...');
    await sendRuntimeMsg({ type: 'ACTIVATE_WORKER_TAB' });
    await sleep(220);

    // Re-check after waking tab so React transitioning Send -> Stop never gets Stop-clicked!
    editorCleared = checkEditorCleared();
    if (!editorCleared) {
      const mainClick = await sendRuntimeMsg({ type: 'EXECUTE_MAIN_WORLD_ATTACH', text: '', mode: 'click_send' });
      editorCleared = await waitForCondition(checkEditorCleared, 1200, 80);

      if (!editorCleared) {
        const mainPaste = await sendRuntimeMsg({ type: 'EXECUTE_MAIN_WORLD_ATTACH', text: promptText, mode: 'inline_paste' });
        await sleep(250);
        const mainClick2 = checkEditorCleared()
          ? { ok: true, skippedAlreadyCleared: true }
          : await sendRuntimeMsg({ type: 'EXECUTE_MAIN_WORLD_ATTACH', text: '', mode: 'click_send' });
        editorCleared = await waitForCondition(checkEditorCleared, 1500, 80);
        if (!editorCleared) {
          editor.focus();
          editor.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true, cancelable: true }));
          editor.dispatchEvent(new KeyboardEvent('keyup', { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true, cancelable: true }));
          editorCleared = await waitForCondition(checkEditorCleared, 1000, 80);
        }
        if (!editorCleared) {
          const sendBtnEl = document.querySelector('button[aria-label="Send Message"], button[aria-label="Send message"], button[data-testid*="send" i]:not([data-testid*="stop" i]), button[aria-label*="Send" i]:not([aria-label*="Stop" i])');
          const br = sendBtnEl?.getBoundingClientRect?.() || { left: 0, top: 0, width: 0, height: 0 };
          const er = editor?.getBoundingClientRect?.() || { left: 0, top: 0, width: 0, height: 0 };
          await sendRuntimeMsg({
            type: 'EXECUTE_CDP_SEND',
            x: br.width > 0 ? br.left + br.width / 2 : 0,
            y: br.height > 0 ? br.top + br.height / 2 : 0,
            editorX: er.width > 0 ? er.left + er.width / 2 : 0,
            editorY: er.height > 0 ? er.top + er.height / 2 : 0
          });
          editorCleared = await waitForCondition(checkEditorCleared, 1200, 80);
        }
        if (!editorCleared) {
          const curEd = document.querySelector('div.ProseMirror[contenteditable="true"], fieldset div[contenteditable="true"], textarea') || editor;
          remoteTraceClaude(`Claude send fail diag: edLen=${(curEd?.innerText || curEd?.value || '').length} hasFocus=${document.hasFocus?.()} vis=${document.visibilityState} mainClick1=${JSON.stringify(mainClick)} mainPaste=${JSON.stringify(mainPaste)} mainClick2=${JSON.stringify(mainClick2)}`);
          activeExecutionState.status = 'idle';
          return { error: 'browser_send_failed: Claude prompt remained in editor after Send click' };
        }
      }
    }
  }

  const timeoutMs = (targetLevel === 'high' || targetLevel === 'extra' || targetLevel === 'max') ? 240000 : 90000;
  const baselineStreamDoneAt = sseStreamDoneAt;
  const result = await waitForClaudeResponse(initialMessageCount, timeoutMs, baselineStreamDoneAt);
  activeExecutionState.status = 'idle';

  if (result && (result.rateLimited || result.tooLong)) {
    remoteTraceClaude(`Limit/length detected (${result.message}); asking ClaudeSwitch to rotate...`);
    const rot = await requestClaudeSwitchRotation(result.message);
    remoteTraceClaude(`ClaudeSwitch rotation result: ${JSON.stringify(rot)}`);
    if (rot && rot.switched) {
      return { rotated: true, switchedTo: rot.label, rateLimited: true, message: result.message };
    }
    const retryAfterMs = (rot && rot.nextResetMs) ? Math.max(60000, rot.nextResetMs - Date.now()) : (result.retryAfterMs || 180000);
    return {
      error: result.message,
      rateLimited: !!result.rateLimited,
      tooLong: !!result.tooLong,
      allAccountsExhausted: !!(rot && rot.reason === 'all_accounts_exhausted'),
      retryAfterMs,
      message: result.message
    };
  }

  // Non-blocking, decoupled grouping: track BK chat ID and assign to native "Antigravity" custom group/section
  if (result && result.success && !isEphemeral && !isClaudeIncognitoActive()) {
    try {
      await waitForCondition(() => window.location.pathname.startsWith('/chat/'), 3000, 100);
      await trackBkClaudeChat(result.chatUrl || window.location.href);
      const grp = await Promise.race([
        ensureChatInAntigravityGroup('Antigravity'),
        sleep(12000).then(() => ({ success: false, groupPending: true, reason: 'group_timeout' }))
      ]);
      remoteTraceClaude(`[Group] Result: ${JSON.stringify({ success: grp?.success, method: grp?.method, alreadyInGroup: grp?.alreadyInGroup, verifiedInFolder: grp?.verifiedInFolder, verifiedOnServer: grp?.verifiedOnServer, appendedCount: grp?.appendedCount, reason: grp?.reason })}`);
      result.groupResult = grp;
    } catch (e) {
      console.warn('[AI Brain Bridge] Group sync warning:', e.message);
      result.groupResult = { success: false, groupPending: true, reason: e.message };
    }
  }

  if (result && result.success && !result.observedModel && observedModelLabel) {
    result.observedModel = observedModelLabel;
  }
  if (result && result.success) {
    result.effortSwitched = Boolean(effortSwitched);
  }

  return result;
}

function isClaudeIncognitoActive() {
  try {
    if (typeof document !== 'undefined' && document.querySelector?.('[data-incognito]')) return true;
    const href = (typeof window !== 'undefined' && window.location && window.location.href) || '';
    const search = (typeof window !== 'undefined' && window.location && window.location.search) || '';
    const pathname = (typeof window !== 'undefined' && window.location && window.location.pathname) || '';
    return /[?&]incognito(?:=|$)/i.test(search) || /[?&]incognito(?:=|$)/i.test(href) || pathname.includes('/incognito');
  } catch {
    return false;
  }
}

function findClaudeIncognitoToggleLink() {
  const candidates = Array.from(document.querySelectorAll(
    'a[aria-label="Use incognito"], a[href*="incognito=true"], button[aria-label*="incognito" i], [data-testid*="incognito" i], a[href*="/incognito"], a, button'
  ));
  return candidates.find(el => {
    if (!el || el.style?.display === 'none' || el.style?.visibility === 'hidden' || el.getAttribute?.('aria-hidden') === 'true') return false;
    const aria = (el.getAttribute?.('aria-label') || '').toLowerCase();
    const tid = (el.getAttribute?.('data-testid') || '').toLowerCase();
    const href = (el.getAttribute?.('href') || '').toLowerCase();
    const txt = (el.innerText || el.textContent || '').trim().toLowerCase();
    if (txt.includes('exit incognito')) return false;
    return aria.includes('incognito') || tid.includes('incognito') || href.includes('incognito=true') || href.includes('/incognito') || txt === 'incognito' || txt === 'use incognito';
  }) || null;
}

async function enableClaudeIncognitoIfNeeded() {
  try {
    if (isClaudeIncognitoActive()) {
      await waitForCondition(() => Boolean(document.querySelector?.('[data-incognito]')), 600, 40);
      return isClaudeIncognitoActive();
    }

    let btn = findClaudeIncognitoToggleLink();
    // On /chat/... pages, the Use incognito toggle does not render until returning to /new
    if (!btn && typeof window !== 'undefined' && window.location?.pathname && !window.location.pathname.startsWith('/new')) {
      const newChatLink = Array.from(document.querySelectorAll('a[href="/new"], button[aria-label*="new chat" i]'))
        .find(el => el && el.style?.display !== 'none' && el.style?.visibility !== 'hidden');
      if (newChatLink) {
        if (typeof newChatLink.click === 'function') newChatLink.click();
        else fullClick(newChatLink);
        btn = await waitForCondition(() => findClaudeIncognitoToggleLink(), 2000, 50);
      }
    }

    if (!btn) return false;
    if (btn.getAttribute?.('aria-pressed') === 'true') {
      return isClaudeIncognitoActive();
    }

    // Programmatic .click() triggers native React/Next SPA navigation even when .cs-rail visually covers top-right
    if (typeof btn.click === 'function') {
      btn.click();
    } else {
      fullClick(btn);
    }

    const activated = Boolean(await waitForCondition(() => isClaudeIncognitoActive(), 2200, 50));
    if (activated) {
      remoteTraceClaude('Activated Claude Incognito chat (ephemeral one-off)');
    } else {
      remoteTraceClaude('Claude Incognito toggle did not activate [data-incognito]');
    }
    return activated;
  } catch {
    return false;
  }
}

async function disableClaudeIncognitoIfNeeded() {
  try {
    if (!isClaudeIncognitoActive()) return false;

    const exitBtn = Array.from(document.querySelectorAll(
      'button, a[href="/new"], button[aria-label*="incognito" i], [data-testid*="incognito" i]'
    )).find(el => {
      if (!el || el.style?.display === 'none' || el.style?.visibility === 'hidden' || el.getAttribute?.('aria-hidden') === 'true') return false;
      const aria = (el.getAttribute?.('aria-label') || '').toLowerCase();
      const txt = (el.innerText || el.textContent || '').trim().toLowerCase();
      return txt.includes('exit incognito') || (el.getAttribute?.('aria-pressed') === 'true' && aria.includes('incognito'));
    });

    if (exitBtn) {
      if (typeof exitBtn.click === 'function') exitBtn.click();
      else fullClick(exitBtn);
      const exited = Boolean(await waitForCondition(() => !isClaudeIncognitoActive(), 2200, 50));
      if (exited) {
        remoteTraceClaude('Disabled Claude Incognito mode for persistent project chat');
        return true;
      }
    }

    const newLink = document.querySelector?.('a[href="/new"]');
    if (newLink && typeof newLink.click === 'function') {
      newLink.click();
      const exited = Boolean(await waitForCondition(() => !isClaudeIncognitoActive(), 1600, 50));
      if (exited) return true;
    }

    if (typeof window !== 'undefined' && window.location && isClaudeIncognitoActive()) {
      window.location.href = 'https://claude.ai/new';
      await sleep(1200);
      return true;
    }
    return false;
  } catch {
    return false;
  }
}

const BK_CLAUDE_TRACKED_CHATS_KEY = 'bkTrackedClaudeChats';

function parseClaudeChatId(url = '') {
  const m = String(url || '').match(/\/chat\/([a-zA-Z0-9_-]{4,})/);
  return m ? m[1] : null;
}

function cleanupLegacyFakeAntigravityDrawer() {
  try {
    if (typeof document !== 'undefined') {
      const staleDrawer = document.getElementById('ag-antigravity-group') || document.querySelector?.('#ag-antigravity-group');
      if (staleDrawer && staleDrawer.parentNode) staleDrawer.parentNode.removeChild(staleDrawer);
      const staleStyle = document.getElementById('ag-claude-hide-grouped-css') || document.querySelector?.('#ag-claude-hide-grouped-css');
      if (staleStyle && staleStyle.parentNode) staleStyle.parentNode.removeChild(staleStyle);
    }
  } catch {}
  try {
    if (typeof chrome !== 'undefined' && chrome.storage?.local?.remove) {
      chrome.storage.local.remove(['claudeAntigravityGroup', 'claudeAntigravityProjectUuid']);
    }
  } catch {}
}

function loadTrackedBkClaudeChats() {
  return new Promise((resolve) => {
    try {
      chrome.storage.local.get([BK_CLAUDE_TRACKED_CHATS_KEY], (res) => {
        const list = res && Array.isArray(res[BK_CLAUDE_TRACKED_CHATS_KEY]) ? res[BK_CLAUDE_TRACKED_CHATS_KEY] : [];
        resolve(list);
      });
    } catch {
      resolve([]);
    }
  });
}

async function trackBkClaudeChat(explicitUrl = '', orgId = null) {
  const id = parseClaudeChatId(explicitUrl || (typeof window !== 'undefined' ? window.location.href : ''));
  if (!id) return false;
  const list = await loadTrackedBkClaudeChats();
  const prev = list.find(c => c && c.id === id);
  const resolvedOrg = orgId || prev?.orgId || detectedClaudeOrgId || null;
  const next = [{
    id,
    path: `/chat/${id}`,
    orgId: resolvedOrg,
    addedAt: prev?.addedAt || Date.now(),
    grouped: Boolean(prev?.grouped)
  }, ...list.filter(c => c && c.id !== id)].slice(0, 200);
  await new Promise((resolve) => {
    try { chrome.storage.local.set({ [BK_CLAUDE_TRACKED_CHATS_KEY]: next }, resolve); } catch { resolve(); }
  });
  return true;
}

async function markBkClaudeChatGrouped(chatPathOrUrl = '', grouped = true, orgId = null) {
  const id = parseClaudeChatId(chatPathOrUrl);
  if (!id) return false;
  const list = await loadTrackedBkClaudeChats();
  const idx = list.findIndex(c => c && c.id === id);
  const resolvedOrg = orgId || (idx >= 0 ? list[idx]?.orgId : null) || detectedClaudeOrgId || null;
  const next = idx >= 0
    ? list.map((c, i) => (i === idx ? { ...c, orgId: c.orgId || resolvedOrg, grouped: Boolean(grouped), groupedAt: Date.now() } : c))
    : [{ id, path: `/chat/${id}`, orgId: resolvedOrg, addedAt: Date.now(), grouped: Boolean(grouped), groupedAt: Date.now() }, ...list].slice(0, 200);
  await new Promise((resolve) => {
    try { chrome.storage.local.set({ [BK_CLAUDE_TRACKED_CHATS_KEY]: next }, resolve); } catch { resolve(); }
  });
  return true;
}

function makeCustomGroupUuid() {
  try {
    if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
      return `cg-${crypto.randomUUID()}`;
    }
  } catch {}
  return `cg-${'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (ch) => {
    const r = Math.floor(Math.random() * 16);
    const v = ch === 'x' ? r : ((r & 0x3) | 0x8);
    return v.toString(16);
  })}`;
}

cleanupLegacyFakeAntigravityDrawer();

async function injectTextIntoEditor(editor, text) {
  editor.focus();
  await sleep(60);

  // Select existing prose text without wiping attached file/chip elements outside text nodes
  if ((editor.innerText || '').trim().length > 0) {
    try { document.execCommand('selectAll', false, null); } catch {}
  }

  let injected = false;
  try {
    if (typeof DataTransfer !== 'undefined' && typeof ClipboardEvent !== 'undefined') {
      const dt = new DataTransfer();
      dt.setData('text/plain', text);
      const pasteEvent = new ClipboardEvent('paste', {
        bubbles: true,
        cancelable: true,
        clipboardData: dt
      });
      editor.dispatchEvent(pasteEvent);
      await sleep(50);
      if ((editor.innerText || '').trim().length >= Math.min(text.length, 16)) {
        injected = true;
      }
    }
  } catch {}

  if (!injected) {
    try {
      injected = document.execCommand('insertText', false, text) && Boolean((editor.innerText || '').trim());
    } catch {}
  }

  if (!injected || !(editor.innerText || '').trim()) {
    const p = document.createElement('p');
    p.textContent = text;
    if (editor.replaceChildren) editor.replaceChildren(p);
    else editor.textContent = text;
    editor.dispatchEvent(new Event('input', { bubbles: true }));
    editor.dispatchEvent(new Event('change', { bubbles: true }));
    if (typeof InputEvent !== 'undefined') {
      editor.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: text }));
    }
  }
}

async function clickSendButton(editor) {
  const container = editor.closest('fieldset, form, div[class*="input"], div[class*="chat-input"]') || document;
  const selectors = [
    'button[aria-label="Send Message"]',
    'button[aria-label="Send message"]',
    'button[data-testid*="send" i]:not([data-testid*="feedback" i]):not([data-testid*="stop" i]):not([aria-label*="Stop" i])',
    'button[aria-label*="Send" i]:not([aria-label*="feedback" i]):not([aria-label*="Stop" i])',
    'fieldset button[type="submit"]:not([aria-label*="Stop" i]):not([data-testid*="stop" i])',
    'form button[type="submit"]:not([aria-label*="Stop" i]):not([data-testid*="stop" i])'
  ];

  for (const sel of selectors) {
    const btn = container.querySelector(sel) || document.querySelector(sel);
    const lbl = `${btn?.getAttribute?.('aria-label') || ''} ${btn?.getAttribute?.('data-testid') || ''}`.toLowerCase();
    if (btn && !btn.disabled && btn.getAttribute('aria-disabled') !== 'true' && !lbl.includes('stop') && isElementVisible(btn)) {
      fullClick(btn);
      return true;
    }
  }

  editor.focus();
  editor.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true }));
  editor.dispatchEvent(new KeyboardEvent('keyup', { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true }));
  return true;
}

function cleanAssistantText(el) {
  if (!el) return '';
  const mdEls = Array.from(el.querySelectorAll('div.standard-markdown, div.font-claude-message, div[class*="markdown"]'));
  const topLevelMd = mdEls.filter(m => !mdEls.some(other => other !== m && other.contains(m)));
  let text = '';
  if (topLevelMd.length > 0) {
    const nonThinking = topLevelMd.filter(m => {
      if (m.closest('[data-testid*="thinking" i], [class*="thinking" i], details')) return false;
      const t = (m.innerText || '').trim();
      if (/^(Searched the web|Pausing to |Thought for )/i.test(t) && topLevelMd.length > 1) return false;
      return true;
    });
    const chosen = nonThinking.length > 0 ? nonThinking : [topLevelMd[topLevelMd.length - 1]];
    text = chosen.map(m => m.innerText || '').join('\n\n');
  } else {
    text = el.innerText || '';
  }
  return text.replace(/[\uE000-\uF8FF]/g, '').replace(/\n\s*(just now|\d+[smhd] ago)\s*$/i, '').trim();
}

async function fetchLatestClaudeReplyFromApi() {
  try {
    if (typeof fetch !== 'function') return '';
    const href = (typeof window !== 'undefined' && window.location && window.location.href) || '';
    const m = href.match(/\/chat\/([0-9a-f-]+)/i);
    if (!m) return '';
    const convId = m[1];
    let orgId = detectedClaudeOrgId;
    if (!orgId) {
      const orgRes = await fetch('/api/organizations', { credentials: 'include' });
      if (!orgRes || !orgRes.ok) return '';
      const orgs = await orgRes.json();
      if (!Array.isArray(orgs) || orgs.length === 0) return '';
      const chatOrg = orgs.find(o => Array.isArray(o?.capabilities) && o.capabilities.includes('chat')) || orgs[0];
      orgId = chatOrg?.uuid;
      if (orgId) detectedClaudeOrgId = orgId;
    }
    if (!orgId) return '';
    const convRes = await fetch(
      `/api/organizations/${orgId}/chat_conversations/${convId}?tree=True&rendering_mode=messages&render_all_tools=true`,
      { credentials: 'include' }
    );
    if (!convRes || !convRes.ok) return '';
    const conv = await convRes.json();
    const msgs = Array.isArray(conv?.chat_messages) ? conv.chat_messages : [];
    for (let i = msgs.length - 1; i >= 0; i--) {
      const entry = msgs[i];
      if (!entry || entry.sender !== 'assistant') continue;
      if (typeof entry.text === 'string' && entry.text.trim()) return entry.text.trim();
      if (Array.isArray(entry.content)) {
        const parts = entry.content.filter(c => c && c.type === 'text' && typeof c.text === 'string').map(c => c.text.trim()).filter(Boolean);
        if (parts.length > 0) return parts.join('\n\n');
      }
    }
    return '';
  } catch {
    return '';
  }
}

async function waitForClaudeResponse(initialCount, timeoutMs, baselineStreamDoneAt = 0) {
  let lastActiveTime = Date.now();
  let startTime = Date.now();
  let lastText = '';
  let stableCount = 0;
  let hasStartedStreaming = false;
  let diagLogged = false;
  let apiFallbackTriedAt = 0;
  const isHeavyReasoning = timeoutMs > 120000;

  while (Date.now() - lastActiveTime < timeoutMs) {
    await sleep(100);

    const limitOrLength = detectClaudeRateOrLengthError();
    if (limitOrLength) {
      return {
        rateLimited: limitOrLength.rateLimited,
        tooLong: limitOrLength.tooLong,
        message: limitOrLength.message,
        retryAfterMs: limitOrLength.retryAfterMs
      };
    }

    const stopBtn = document.querySelector('button[aria-label*="Stop" i], button[data-testid*="stop" i], [data-is-streaming="true"]');
    if (stopBtn || sseGenerationActive) {
      hasStartedStreaming = true;
      lastActiveTime = Date.now();
      activeExecutionState.lastProgressAt = lastActiveTime;
    }

    const messages = getAssistantMessages();
    if (messages.length > initialCount) {
      const latestMsg = messages[messages.length - 1];
      const currentText = cleanAssistantText(latestMsg);

      if (currentText.length > 0) {
        hasStartedStreaming = true;
      }

      const isStillThinking = currentText.includes('\nrunning\n') || 
                              currentText.endsWith('running') || 
                              /\d+s\s+running/i.test(currentText) ||
                              /^(Searching|Searched the web)\b/i.test(currentText);

      if (isStillThinking || (currentText.length > lastText.length)) {
        lastActiveTime = Date.now(); // Actively thinking or streaming
        activeExecutionState.lastProgressAt = lastActiveTime;
      }

      const sseFinished = sseStreamDoneAt > baselineStreamDoneAt;
      const hasSendButton = !!document.querySelector(
        'button[aria-label*="Send" i]:not([disabled]), button[data-testid*="send" i]:not([data-testid*="stop" i]):not([disabled])'
      );

      if (hasStartedStreaming && !stopBtn && !sseGenerationActive && !isStillThinking) {
        if (currentText === lastText && currentText.length > 0) {
          stableCount++;
          const completionThreshold = sseFinished ? 1 : (isHeavyReasoning ? 5 : (hasSendButton ? 1 : 2));
          if (stableCount >= completionThreshold) {
            if (currentText.length <= 360 && /\byou stopped (?:claude|this|the)(?:'|’)s? response\.?\s*$/i.test(currentText)) {
              return {
                success: false,
                transientError: true,
                errorClass: 'provider_transient_error',
                error: 'response_stopped_prematurely: Claude generation stopped before completing response',
                responseText: currentText,
                chatUrl: window.location.href
              };
            }
            return {
              success: true,
              responseText: currentText,
              chatUrl: window.location.href
            };
          }
        } else {
          stableCount = 0;
          lastText = currentText;
        }
      } else {
        lastText = currentText;
      }
    }
    if (!diagLogged && Date.now() - startTime >= 12000) {
      diagLogged = true;
      const bodyTail = (document.body?.innerText || '').replace(/\s+/g, ' ').slice(-180);
      remoteTraceClaude(`Wait diag@12s: msgs=${messages.length}/${initialCount} started=${hasStartedStreaming} stop=${!!stopBtn} sseActive=${sseGenerationActive} sseDone=${sseStreamDoneAt > baselineStreamDoneAt} lastLen=${lastText.length} url=${window.location.href} tail=${JSON.stringify(bodyTail)}`);
    }

    const bodyDoneHint = !stopBtn && initialCount === 0 && messages.length === 0 && Date.now() - startTime >= 10000 && /\/chat\/[0-9a-f-]+/i.test(window.location.href || '');
    const sseFinishedNoDom = sseStreamDoneAt > baselineStreamDoneAt && !stopBtn && !sseGenerationActive && (messages.length <= initialCount || !lastText);
    if ((sseFinishedNoDom || bodyDoneHint) && Date.now() - apiFallbackTriedAt >= 3000) {
      apiFallbackTriedAt = Date.now();
      const apiText = await fetchLatestClaudeReplyFromApi();
      if (apiText) {
        remoteTraceClaude(`Wait resolved via conv API (${apiText.length} chars)`);
        return {
          success: true,
          responseText: apiText,
          chatUrl: window.location.href
        };
      }
    }
  }

  const messages = getAssistantMessages();
  if (messages.length > initialCount) {
    const text = cleanAssistantText(messages[messages.length - 1]);
    const isThinking = text.includes('\nrunning\n') || text.endsWith('running') || /\d+s\s+running/i.test(text);
    if (text.length > 0 && !isThinking) {
      return { 
        success: true, 
        responseText: text,
        chatUrl: window.location.href 
      };
    }
  }

  const finalTail = (document.body?.innerText || '').replace(/\s+/g, ' ').slice(-220);
  remoteTraceClaude(`Claude wait timeout diag: msgs=${messages.length}/${initialCount} started=${hasStartedStreaming} lastLen=${lastText.length} url=${window.location.href} tail=${JSON.stringify(finalTail)}`);
  return { error: 'Timeout waiting for Claude response' };
}

function getAssistantMessages() {
  const selectors = [
    '.font-claude-message',
    '.font-claude-response',
    '[class*="font-claude-response"]',
    '[data-is-streaming]',
    'div[data-message-author-role="assistant"]',
    '[data-testid="assistant-message"]',
    'div.standard-markdown'
  ];

  const isAssistantNode = (el) => {
    if (!el || !el.closest) return true;
    return !el.closest('[data-testid="user-message"], [class*="font-user-message"], form, fieldset, nav, header');
  };

  for (const sel of selectors) {
    const elements = Array.from(document.querySelectorAll(sel)).filter(isAssistantNode);
    if (elements.length > 0) return elements;
  }

  // Fallback for updated Claude DOM: non-user rendered turns or blocks with assistant action controls inside chat column / main
  const container = document.querySelector('main#chat-column, [data-testid="chat-column"], [data-testid="primary-pane"], main, [role="main"]') || document.body;
  if (container && typeof container.querySelectorAll === 'function') {
    const turns = Array.from(container.querySelectorAll('[data-test-render-count]')).filter(el => {
      if (!isAssistantNode(el)) return false;
      if (el.querySelector && el.querySelector('[data-testid="user-message"], [class*="font-user-message"]')) return false;
      const txt = (el.innerText || '').trim();
      return txt.length > 0;
    });
    if (turns.length > 0) return turns;

    const actionBtns = Array.from(container.querySelectorAll('button[aria-label*="Copy" i], button[aria-label*="Retry" i]'));
    const fallbackBlocks = [];
    for (const btn of actionBtns) {
      let cur = btn.parentElement;
      while (cur && cur !== container && cur.parentElement !== container) {
        cur = cur.parentElement;
      }
      if (cur && isAssistantNode(cur) && !fallbackBlocks.includes(cur)) {
        fallbackBlocks.push(cur);
      }
    }
    if (fallbackBlocks.length > 0) return fallbackBlocks;
  }

  return Array.from(document.querySelectorAll('div[data-message-author-role="assistant"]')).filter(isAssistantNode);
}

function checkRateLimit() {
  const err = detectClaudeRateOrLengthError();
  return err ? err.message : null;
}

function waitForElement(selectors, timeoutMs = 5000, pollMs = 250) {
  const findMatch = () => {
    for (const sel of selectors) {
      const el = document.querySelector(sel);
      if (el) return el;
    }
    return null;
  };
  const immediate = findMatch();
  if (immediate) return Promise.resolve(immediate);
  return new Promise((resolve) => {
    const start = Date.now();
    const interval = setInterval(() => {
      const el = findMatch();
      if (el) {
        clearInterval(interval);
        resolve(el);
        return;
      }
      if (Date.now() - start > timeoutMs) {
        clearInterval(interval);
        resolve(null);
      }
    }, Math.max(25, Number(pollMs) || 250));
  });
}

function escapeHtml(str) {
  return str.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

/**
 * Simulates HTML5 Drag and Drop between two elements with complete data payloads
 */
function simulateDragAndDrop(sourceEl, targetEl, url, path) {
  try {
    const dataTransfer = new DataTransfer();
    dataTransfer.effectAllowed = 'move';
    dataTransfer.dropEffect = 'move';

    const id = (path || '').split('/').pop() || '';
    dataTransfer.setData('text/plain', path || url || '');
    dataTransfer.setData('text/uri-list', url || '');
    try {
      dataTransfer.setData('application/json', JSON.stringify({ id, url, path }));
    } catch {}

    const sourceEvents = ['dragstart'];
    for (const type of sourceEvents) {
      sourceEl.dispatchEvent(new DragEvent(type, { bubbles: true, cancelable: true, dataTransfer }));
    }

    const targetEvents = ['dragenter', 'dragover', 'drop'];
    for (const type of targetEvents) {
      targetEl.dispatchEvent(new DragEvent(type, { bubbles: true, cancelable: true, dataTransfer }));
    }

    sourceEl.dispatchEvent(new DragEvent('dragend', { bubbles: true, cancelable: true, dataTransfer }));
    return true;
  } catch (e) {
    return false;
  }
}

function isElementVisible(el) {
  if (!el) return false;
  try {
    if (el.style && (el.style.display === 'none' || el.style.visibility === 'hidden' || el.style.opacity === '0')) return false;
    const rect = el.getBoundingClientRect();
    if (rect.width === 0 && rect.height === 0) return false;
    const style = window.getComputedStyle(el);
    return style.display !== 'none' && style.visibility !== 'hidden' && style.opacity !== '0';
  } catch {
    return !!(el.offsetWidth || el.offsetHeight || (el.getClientRects && el.getClientRects().length));
  }
}

function normalizeGroupName(s) {
  return (s || '').toLowerCase().replace(/[^a-z0-9]/g, '');
}

function isAntiGravityGroup(txt) {
  const norm = normalizeGroupName(txt);
  return norm === 'antigravity' || norm === 'antigravitygroup';
}

/**
 * Finds the group / folder header element inside the Claude sidebar (never chat links or menus)
 */
function findGroupHeader(groupName = 'Antigravity') {
  const normTarget = normalizeGroupName(groupName);
  const scope = document.querySelector('nav, aside, [role="navigation"]') || document;

  // 1. Direct check on [data-group-label], [data-group-name], or [data-section-name]
  const dataGroupEls = Array.from(scope.querySelectorAll('[data-group-label], [data-group-name], [data-section-name]')).filter(el => {
    if (!isElementVisible(el)) return false;
    if (el.closest?.('a[href*="/chat/"], [role="menu"], [role="dialog"], main')) return false;
    const txt = normalizeGroupName(el.getAttribute('data-group-label') || el.getAttribute('data-group-name') || el.getAttribute('data-section-name') || el.innerText || '');
    return txt === normTarget || txt.startsWith(normTarget);
  });
  if (dataGroupEls.length > 0) return dataGroupEls[0];

  // 2. Scan for sidebar section header labels (typically SPAN.min-w-0 or header toggle)
  const candidates = Array.from(scope.querySelectorAll('span, button, h2, h3, div, summary')).filter(el => {
    if (!isElementVisible(el)) return false;
    if (el.closest?.('a[href*="/chat/"], [role="menu"], [role="dialog"], main')) return false;
    const rawTxt = (el.innerText || el.textContent || '').trim();
    if (!rawTxt || rawTxt.length > 35) return false;
    const clean = normalizeGroupName(rawTxt);
    if (!clean.includes(normTarget) || clean.includes('aibrain')) return false;
    if (el.querySelector?.('a[href*="/chat/"]')) return false;

    const testId = el.getAttribute?.('data-testid') || '';
    if (testId.includes('recents') || testId.includes('sidebar') || el.tagName === 'NAV') return false;

    return clean === normTarget || clean.startsWith(normTarget);
  });

  candidates.sort((a, b) => (a.innerText || a.textContent || '').length - (b.innerText || b.textContent || '').length);
  return candidates[0] || null;
}

/**
 * Ensures the sidebar grouping filter is set to "Group by Custom"
 */
async function ensureSidebarGroupedByCustom(forceCheck = false) {
  try {
    const existingHeader = findGroupHeader('Antigravity');
    if (existingHeader && !forceCheck) return true;

    const navScope = document.querySelector('nav, aside, [role="navigation"]');
    const navButtons = navScope
      ? Array.from(navScope.querySelectorAll('button[data-list-menu], button, [role="button"]'))
      : [];
    const globalFilterBtns = Array.from(document.querySelectorAll('button[data-list-menu], button[aria-label="Group and sort"], button[aria-label="Filter and group recents"], button[aria-label*="sort" i], button[aria-label*="group" i], button[aria-label*="filter" i]'));
    const filterBtn = [...globalFilterBtns, ...navButtons].find(b => {
      if (!isElementVisible(b) || b.closest?.('main, form, fieldset, a[href*="/chat/"]')) return false;
      if (b.hasAttribute?.('data-list-menu')) return true;
      const t = (b.innerText || b.textContent || '').trim();
      const label = (b.getAttribute?.('aria-label') || '').toLowerCase();
      if (/upgrade|account|profile|new chat|sidebar|more options/i.test(label)) return false;
      return t === '☰' || t === '≡' || label.includes('group') || label.includes('sort') || label.includes('filter');
    });

    if (!filterBtn) return false;

    try {
      await closeMenusAndWait(200);
      pointerClick(filterBtn);
      await sleep(220);

      const getMenuEls = () => Array.from(document.querySelectorAll(
        '[role="menuitem"], [role="menuitemradio"], [role="option"], [data-radix-collection-item]'
      )).filter(el => isElementVisible(el) && !el.closest?.('nav, main, aside') && Boolean(el.closest?.('[role="menu"], [data-radix-popper-content-wrapper]')));

      let items = getMenuEls();
      if (items.length === 0 && typeof filterBtn.click === 'function') {
        filterBtn.click();
        await sleep(220);
        items = getMenuEls();
      }

      // Only treat multi-line / aria-haspopup "Group by" items as parent submenu triggers (flat "Group by Custom" is a leaf option).
      const groupByParent = items.find(el => {
        const t = (el.innerText || el.textContent || '').trim().toLowerCase();
        if (t === 'group by custom') return false;
        return t === 'group by' || t.includes('group by\n')
          || (t.startsWith('group by') && (el.hasAttribute?.('aria-controls') || el.hasAttribute?.('aria-haspopup')));
      });

      if (groupByParent) {
        const parentTxt = (groupByParent.innerText || groupByParent.textContent || '').trim().toLowerCase();
        if (parentTxt.includes('custom')) {
          return true;
        }
        groupByParent.focus?.();
        triggerSubmenu(groupByParent);
        pressKey(groupByParent, 'ArrowRight', 'ArrowRight', 39);
        await sleep(140);
        pointerClick(groupByParent);
        await sleep(200);
        items = getMenuEls();
      }

      const customLeaf = items.find(el => {
        const t = (el.innerText || el.textContent || '').trim().toLowerCase();
        if ((t.startsWith('group by') && t !== 'group by custom') || t.startsWith('sort by')) return false;
        return t === 'custom groups' || t === 'custom sections' || t === 'custom' || t === 'group by custom' || t.includes('custom group') || t.includes('custom section');
      });

      if (customLeaf) {
        const alreadyChecked = customLeaf.getAttribute?.('aria-checked') === 'true'
          || customLeaf.getAttribute?.('data-state') === 'checked'
          || customLeaf.getAttribute?.('aria-selected') === 'true';
        if (!alreadyChecked) {
          pointerClick(customLeaf);
          if (customLeaf.parentElement && typeof customLeaf.click === 'function') {
            await sleep(60);
            if (isElementVisible(customLeaf)) customLeaf.click();
          }
          await sleep(250);
        }
        return true;
      }
    } finally {
      await closeMenusAndWait(350);
    }
  } catch {}
  return false;
}

function hasSiblingGroupHeading(container, headerEl, targetGroupName = 'Antigravity') {
  if (!container || !container.querySelectorAll) return false;
  const normTarget = normalizeGroupName(targetGroupName);
  const headings = Array.from(container.querySelectorAll('h1, h2, h3, h4, summary, [role="heading"], button[aria-expanded], [data-group-label], [data-group-name], [data-section-name]'));
  for (const h of headings) {
    if (!h || h === headerEl || h.contains?.(headerEl) || headerEl.contains?.(h)) continue;
    if (h.closest?.('a[href*="/chat/"]') && !h.hasAttribute?.('data-group-label') && !h.hasAttribute?.('data-group-name') && !h.hasAttribute?.('data-section-name')) continue;
    const raw = (h.getAttribute?.('data-group-label') || h.getAttribute?.('data-group-name') || h.getAttribute?.('data-section-name') || h.innerText || h.textContent || '').replace(/\s+/g, ' ').trim();
    if (!raw || raw.length > 40) continue;
    const norm = normalizeGroupName(raw);
    if (norm && norm !== normTarget && !isAntiGravityGroup(raw)) {
      return true;
    }
  }
  return false;
}

/**
 * Checks if a chat URL is actually located inside a specific folder's DOM hierarchy (never across Ungrouped siblings)
 */
function isChatInFolder(headerEl, currentPath) {
  if (!headerEl || !currentPath) return false;

  if (headerEl.hasAttribute?.('data-group-label') || headerEl.hasAttribute?.('data-group') || headerEl.hasAttribute?.('data-folder')) {
    return !!headerEl.querySelector?.(`a[href*="${currentPath}"]`);
  }

  const isBoundary = (el) => !el || el.tagName === 'NAV' || el.tagName === 'ASIDE' || el === document.body
    || Boolean(el.getAttribute?.('data-testid')?.includes('recents'));

  let container = headerEl.parentElement;
  let depth = 0;
  while (container && !isBoundary(container) && depth < 6) {
    if (hasSiblingGroupHeading(container, headerEl)) {
      break;
    }
    const ulCount = container.querySelectorAll ? container.querySelectorAll('ul').length : 0;
    if (ulCount > 1) {
      break;
    }
    const isFolderWrap = container.classList?.contains('folder') || container.classList?.contains('group') ||
                         container.getAttribute?.('data-folder') || container.getAttribute?.('data-group');
    if (isFolderWrap) {
      return !!container.querySelector(`a[href*="${currentPath}"]`);
    }
    if (container.querySelector(`a[href*="${currentPath}"]`)) {
      return true;
    }
    container = container.parentElement;
    depth++;
  }

  let anchor = headerEl.closest?.('button, h1, h2, h3, h4, div, li, summary') || headerEl;
  for (let i = 0; i < 3 && anchor && !isBoundary(anchor); i++) {
    // Once an anchor already contains a chat list/link (its own folder body), its sibling belongs to the next section.
    if (anchor.querySelector?.('ul, a[href*="/chat/"]')) {
      break;
    }
    const sibling = anchor.nextElementSibling;
    if (sibling && !isBoundary(sibling) && !hasSiblingGroupHeading(sibling, headerEl)) {
      const ariaCtrl = anchor.getAttribute?.('aria-controls');
      if (ariaCtrl && sibling.id && sibling.id !== ariaCtrl) {
        anchor = anchor.parentElement;
        continue;
      }
      const sibHead = (sibling.matches?.('h1, h2, h3, h4, [role="heading"], [data-group-name]')
        ? (sibling.innerText || sibling.textContent || '').trim()
        : '');
      if (!sibHead && sibling.querySelector?.(`a[href*="${currentPath}"]`)) {
        return true;
      }
    }
    anchor = anchor.parentElement;
  }

  return false;
}

let activeGroupModalPromise = null;

/**
 * Automates the "New group" popup dialog:
 * Locates input, types groupName with React _valueTracker bypass, waits for button enablement, and submits.
 */
async function fillAndSubmitNewGroupModal(groupName = 'Antigravity') {
  if (activeGroupModalPromise) {
    return await activeGroupModalPromise;
  }

  activeGroupModalPromise = (async () => {
    console.log(`[AI Brain Bridge] fillAndSubmitNewGroupModal: Auto-filling group name "${groupName}"...`);
    let dialog = null;
    let nameInput = null;

    const findGroupDialog = () => Array.from(document.querySelectorAll('[role="dialog"], [role="alertdialog"], div[class*="modal"], div[class*="popover"]')).find(el => {
      if (!isElementVisible(el)) return false;
      const aria = (el.getAttribute?.('aria-label') || '').toLowerCase();
      const t = `${aria} ${(el.innerText || el.textContent || '').toLowerCase()}`;
      if (t.includes('new project') || t.includes('create project') || t.includes('delete chat')) return false;
      if (t.includes('new group') || t.includes('create group') || t.includes('new section') || t.includes('create section') || t.includes('add section') || t.includes('section name') || t.includes('group name')) return true;
      const inp = el.querySelector('input:not([type="file"]):not([type="hidden"]):not([type="checkbox"]):not([type="radio"])');
      return !!(inp && (/group|section|name/i.test(`${inp.getAttribute?.('placeholder') || ''} ${inp.getAttribute?.('aria-label') || ''}`) || t.includes('group') || t.includes('section')));
    });

    const isUsableNameInput = (i) => {
      if (!i || !isElementVisible(i)) return false;
      const tp = (i.getAttribute?.('type') || i.type || 'text').toLowerCase();
      if (['file', 'hidden', 'checkbox', 'radio', 'search'].includes(tp)) return false;
      const hint = `${i.getAttribute?.('placeholder') || ''} ${i.getAttribute?.('aria-label') || ''}`.toLowerCase();
      if (/search|filter|find/.test(hint)) return false;
      return true;
    };

    const modalDeadline = Date.now() + 2600;
    while (true) {
      dialog = findGroupDialog();

      if (document.activeElement && document.activeElement.tagName === 'INPUT' && isUsableNameInput(document.activeElement)) {
        if (!document.activeElement.closest?.('nav') || globalThis.__agCreatingClaudeGroup) {
          nameInput = document.activeElement;
        }
      }

      if (dialog && !nameInput) {
        nameInput = Array.from(dialog.querySelectorAll('input')).find(isUsableNameInput) || null;
      }

      if (!nameInput && globalThis.__agCreatingClaudeGroup) {
        const navScope = document.querySelector('nav, aside, [role="navigation"]');
        if (navScope) {
          nameInput = Array.from(navScope.querySelectorAll('input')).find(isUsableNameInput) || null;
        }
      }

      if (nameInput || Date.now() >= modalDeadline) break;
      await sleep(80);
    }

    if (!nameInput) {
      try {
        const visDialogs = Array.from(document.querySelectorAll('[role="dialog"], [role="alertdialog"], div[class*="modal"], [data-radix-popper-content-wrapper], [role="menu"]')).filter(isElementVisible).map(d => (d.innerText || d.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 60));
        const visInputs = Array.from(document.querySelectorAll('input, textarea, [contenteditable="true"]')).filter(isElementVisible).map(i => `${i.tagName}:${i.type || ''}:${i.getAttribute?.('placeholder') || ''}`).slice(0, 4);
        const ae = document.activeElement;
        remoteTraceClaude(`[Group] NO INPUT dlgs=${JSON.stringify(visDialogs)} inps=${JSON.stringify(visInputs)} act=${ae?.tagName || 'none'}`);
      } catch {}
      console.warn('[AI Brain Bridge] Could not find input in New Group modal');
      return false;
    }

    if (nameInput.value !== groupName) {
      nameInput.focus?.();
      try {
        nameInput.dispatchEvent(new FocusEvent('focus', { bubbles: true, composed: true }));
        nameInput.dispatchEvent(new FocusEvent('focusin', { bubbles: true, composed: true }));
      } catch {}
      try { nameInput.select?.(); } catch {}
      await sleep(40);

      const prev = nameInput.value || '';
      const proto = typeof window !== 'undefined' && window.HTMLInputElement?.prototype;
      const nativeSetter = proto ? Object.getOwnPropertyDescriptor(proto, 'value')?.set : null;
      if (nativeSetter) {
        nativeSetter.call(nameInput, groupName);
      } else {
        nameInput.value = groupName;
      }
      try { nameInput.setAttribute?.('value', groupName); } catch {}

      if (nameInput._valueTracker) {
        nameInput._valueTracker.setValue(prev);
      }

      try { nameInput.dispatchEvent(new InputEvent('beforeinput', { bubbles: true, cancelable: true, composed: true, inputType: 'insertText', data: groupName })); } catch {}
      try { nameInput.dispatchEvent(new InputEvent('input', { bubbles: true, composed: true, inputType: 'insertText', data: groupName })); } catch {}
      try { nameInput.dispatchEvent(new Event('input', { bubbles: true, composed: true })); } catch {}
      try { nameInput.dispatchEvent(new Event('change', { bubbles: true, composed: true })); } catch {}

      if (nameInput.value !== groupName) {
        try {
          nameInput.select?.();
          document.execCommand?.('selectAll', false, null);
          document.execCommand?.('insertText', false, groupName);
        } catch {}
      }
    }

    console.log(`[AI Brain Bridge] Group input ready with value: "${nameInput.value}"`);
    await sleep(80);

    const isCreateBtn = (b) => {
      if (!isElementVisible(b)) return false;
      const t = (b.textContent || b.innerText || b.getAttribute?.('aria-label') || '').replace(/\s+/g, ' ').trim().toLowerCase();
      return (t.includes('create group') || t.includes('create section') || t === 'create' || t === 'save' || t === 'add' || t === 'done' || t === 'confirm') && !t.includes('cancel');
    };

    let createBtn = null;
    const btnDeadline = Date.now() + 1800;
    while (true) {
      const scope = findGroupDialog() || dialog || nameInput.closest?.('form, div') || document;
      createBtn = Array.from(scope.querySelectorAll('button, [role="button"], input[type="submit"]')).find(isCreateBtn);
      if ((createBtn && !createBtn.disabled && createBtn.getAttribute?.('aria-disabled') !== 'true') || Date.now() >= btnDeadline) {
        break;
      }
      await sleep(50);
    }

    const isDialogDismissed = () => (dialog ? !findGroupDialog() : !isElementVisible(nameInput));

    const rungs = [
      ['pointerClick', () => createBtn && pointerClick(createBtn)],
      ['native click', () => createBtn && typeof createBtn.click === 'function' && createBtn.click()],
      ['input Enter key', () => pressKey(nameInput, 'Enter', 'Enter', 13)],
      ['form requestSubmit', () => {
        const form = createBtn?.closest?.('form') || nameInput?.closest?.('form');
        if (form?.requestSubmit) form.requestSubmit(createBtn && createBtn.type === 'submit' ? createBtn : undefined);
      }]
    ];

    let createdOk = false;
    for (const [label, runRung] of rungs) {
      if (isDialogDismissed()) { createdOk = true; break; }
      try {
        console.log(`[AI Brain Bridge] Submitting New Group dialog via ${label}...`);
        runRung();
      } catch {}
      await sleep(220);
      if (isDialogDismissed()) {
        createdOk = true;
        break;
      }
    }

    console.log(`[AI Brain Bridge] New Group modal completion status: ${createdOk ? 'DISMISSED/CREATED' : 'PENDING'}`);
    return createdOk;
  })();

  try {
    return await activeGroupModalPromise;
  } finally {
    activeGroupModalPromise = null;
  }
}

// Auto-handle ONLY the Claude "New group" modal when BK initiated group creation (never unrelated Project modals)
let isAutoHandlingModal = false;
async function checkAndHandleGroupModal() {
  if (isAutoHandlingModal || activeGroupModalPromise || !globalThis.__agCreatingClaudeGroup) return;
  const dialog = Array.from(document.querySelectorAll('[role="dialog"], [role="alertdialog"], div[class*="modal"]')).find(el => {
    if (!isElementVisible(el)) return false;
    const t = (el.innerText || el.textContent || '').toLowerCase();
    return (t.includes('new group') || t.includes('new section') || t.includes('create section')) && !t.includes('project');
  });

  if (!dialog) return;

  const input = Array.from(dialog.querySelectorAll('input')).find(i => !['file', 'hidden', 'checkbox', 'radio'].includes((i.getAttribute?.('type') || i.type || '').toLowerCase())) || null;
  if (input) {
    isAutoHandlingModal = true;
    try {
      await fillAndSubmitNewGroupModal('Antigravity');
    } catch (e) {
      console.error('[AI Brain Bridge] Error handling group modal:', e);
    } finally {
      setTimeout(() => { isAutoHandlingModal = false; }, 600);
    }
  }
}

try {
  if (typeof MutationObserver === 'function' && document.body) {
    const groupModalObserver = new MutationObserver(() => { checkAndHandleGroupModal(); });
    groupModalObserver.observe(document.body, { childList: true, subtree: true });
    setInterval(checkAndHandleGroupModal, 300);
  }
} catch {}

function findSidebarChatLink(targetPath) {
  const navScope = document.querySelector('nav, aside, [role="navigation"]');
  const link = (navScope && (navScope.querySelector(`a[href="${targetPath}"], a[href*="${targetPath}"]`)))
    || document.querySelector(`a[href="${targetPath}"], a[href*="${targetPath}"]`);
  return link || null;
}

function findRowForChatLink(chatLink) {
  if (!chatLink) return null;
  const li = chatLink.closest?.('li');
  if (li && li.querySelectorAll?.('a[href*="/chat/"]').length === 1) {
    return li;
  }
  let cur = chatLink.parentElement;
  let best = li || chatLink.parentElement || chatLink;
  while (cur && cur.tagName !== 'NAV' && cur.tagName !== 'UL' && cur.tagName !== 'BODY') {
    const linkCount = cur.querySelectorAll ? cur.querySelectorAll('a[href*="/chat/"]').length : 0;
    if (linkCount > 1) break;
    if (cur.querySelector && cur.querySelector('button')) {
      best = cur;
      break;
    }
    best = cur;
    cur = cur.parentElement;
  }
  return best;
}

function findDotsBtnInRow(row) {
  if (!row || !row.querySelectorAll) return null;
  const btns = Array.from(row.querySelectorAll('button, [role="button"]'));
  const hasBox = (b) => {
    if (!b || b.style?.display === 'none' || b.style?.visibility === 'hidden') return false;
    try {
      const r = b.getBoundingClientRect();
      return r.width > 0 && r.height > 0;
    } catch {
      return isElementVisible(b);
    }
  };
  const isNonMenuRowAction = (b) => /star|unstar|favorite|pin|unpin|select|check|edit|rename/i.test(b.getAttribute?.('aria-label') || '');
  return btns.find(b => !b.querySelector?.('a') && !isNonMenuRowAction(b) && /^more options\b/i.test(b.getAttribute?.('aria-label') || ''))
    || btns.find(b => !b.querySelector?.('a') && !isNonMenuRowAction(b) && (b.hasAttribute?.('aria-haspopup') || /more|menu|option|action/i.test(b.getAttribute?.('aria-label') || '')))
    || btns.find(b => !isNonMenuRowAction(b) && (b.hasAttribute?.('data-cds-icon-only') || b.getAttribute?.('data-cds') === 'Button'))
    || btns.find(b => !b.querySelector?.('a') && !isNonMenuRowAction(b) && isElementVisible(b))
    || btns.find(b => !b.querySelector?.('a') && !isNonMenuRowAction(b) && hasBox(b))
    || btns.find(b => !b.querySelector?.('a'))
    || null;
}

async function fetchClaudeAccountChatIdSet(orgId) {
  if (!orgId || typeof fetch !== 'function') return null;
  try {
    const res = await fetch(`https://claude.ai/api/organizations/${orgId}/chat_conversations_v2?limit=50&offset=0&archived=false`, {
      credentials: 'include'
    });
    if (!res || !res.ok) return null;
    const data = await res.json();
    const list = Array.isArray(data) ? data : (Array.isArray(data?.results) ? data.results : (Array.isArray(data?.chats) ? data.chats : null));
    if (!Array.isArray(list)) return null;
    const ids = new Set();
    for (const item of list) {
      if (item && item.uuid) ids.add(String(item.uuid));
    }
    return ids;
  } catch {
    return null;
  }
}

/**
 * Persists Claude Sidebar Custom Group ("Antigravity") + "Group by: Custom groups" directly via
 * Claude's native user_settings (ccd/dframe-store) API with sha256 if-match concurrency control.
 */
async function syncClaudeCustomGroupsViaUserSettings(groupName = 'Antigravity', options = {}) {
  if (typeof fetch !== 'function') return null;
  const orgId = await resolveClaudeOrgIdFresh(true);
  const currentId = parseClaudeChatId(typeof window !== 'undefined' ? (window.location?.pathname || '') : '');
  if (!orgId || !currentId) return null;

  const accountChatIds = await fetchClaudeAccountChatIdSet(orgId);
  const tracked = await loadTrackedBkClaudeChats();
  const extraIds = Array.isArray(options.additionalChatPaths)
    ? options.additionalChatPaths.map(p => parseClaudeChatId(p)).filter(Boolean)
    : [];

  const candidateIds = [currentId];
  const seen = new Set(candidateIds);
  for (const id of extraIds) {
    if (!seen.has(id) && (!accountChatIds || accountChatIds.has(id))) {
      seen.add(id);
      candidateIds.push(id);
    }
  }
  for (const c of tracked) {
    if (!c || !c.id || seen.has(c.id)) continue;
    if (c.grouped && !options.reverifyGrouped) continue;
    const belongsHere = accountChatIds ? accountChatIds.has(c.id) : Boolean(c.orgId && c.orgId === orgId);
    if (belongsHere) {
      seen.add(c.id);
      candidateIds.push(c.id);
    }
  }

  const endpoint = `https://claude.ai/api/claude_code/organizations/${orgId}/user_settings`;
  const normTarget = normalizeGroupName(groupName);

  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const getRes = await fetch(endpoint, { credentials: 'include' });
      if (!getRes || !getRes.ok) return null;
      const getJson = await getRes.json();
      const checksum = getJson?.checksum ? String(getJson.checksum) : '';
      const entries = (getJson?.content && typeof getJson.content.entries === 'object' && getJson.content.entries)
        || (typeof getJson?.entries === 'object' && getJson.entries)
        || {};

      let store = { state: {}, version: 1, updatedAt: Date.now() };
      if (typeof entries['ccd/dframe-store'] === 'string' && entries['ccd/dframe-store'].trim()) {
        try {
          const parsed = JSON.parse(entries['ccd/dframe-store']);
          if (parsed && typeof parsed === 'object') store = parsed;
        } catch {}
      }
      const state = (store.state && typeof store.state === 'object') ? { ...store.state } : {};
      const customGroups = Array.isArray(state.customGroups) ? state.customGroups.map(g => ({ ...g })) : [];
      const customGroupAssignments = (state.customGroupAssignments && typeof state.customGroupAssignments === 'object')
        ? { ...state.customGroupAssignments }
        : {};
      const customGroupOrder = (state.customGroupOrder && typeof state.customGroupOrder === 'object')
        ? { ...state.customGroupOrder }
        : {};

      let agGroup = customGroups.find(g => g && normalizeGroupName(g.name) === normTarget);
      let createdGroup = false;
      if (!agGroup) {
        agGroup = { id: makeCustomGroupUuid(), name: groupName, mode: 'cowork' };
        customGroups.push(agGroup);
        createdGroup = true;
      }

      const prevGroupBy = (state.groupByByMode && typeof state.groupByByMode === 'object') ? { ...state.groupByByMode } : {};
      const alreadyCustomMode = prevGroupBy.cowork === 'custom';
      const nextGroupBy = { ...prevGroupBy, cowork: 'custom' };

      const curOrder = Array.isArray(customGroupOrder[agGroup.id]) ? [...customGroupOrder[agGroup.id]] : [];
      let changedAssignments = false;
      for (const cid of candidateIds) {
        const key = `chat:${cid}`;
        if (customGroupAssignments[key] !== agGroup.id) {
          customGroupAssignments[key] = agGroup.id;
          changedAssignments = true;
        }
        if (!curOrder.includes(key)) {
          curOrder.unshift(key);
          changedAssignments = true;
        }
      }

      if (!createdGroup && alreadyCustomMode && !changedAssignments) {
        for (const cid of candidateIds) {
          await markBkClaudeChatGrouped(`/chat/${cid}`, true, orgId);
        }
        return {
          success: true,
          alreadyInGroup: true,
          verifiedOnServer: true,
          method: 'user_settings_already_assigned',
          groupName,
          groupId: agGroup.id,
          appendedCount: Math.max(0, candidateIds.length - 1)
        };
      }

      customGroupOrder[agGroup.id] = curOrder;
      const nextStore = {
        ...store,
        state: {
          ...state,
          groupByByMode: nextGroupBy,
          customGroups,
          customGroupAssignments,
          customGroupOrder
        },
        version: store.version || 1,
        updatedAt: Date.now()
      };

      const headers = { 'Content-Type': 'application/json' };
      if (checksum) headers['if-match'] = checksum;

      const putRes = await fetch(endpoint, {
        method: 'PUT',
        credentials: 'include',
        headers,
        body: JSON.stringify({
          entries: {
            'ccd/dframe-store': JSON.stringify(nextStore)
          }
        })
      });

      if (putRes && (putRes.status === 409 || putRes.status === 412)) {
        continue;
      }
      if (!putRes || !putRes.ok) {
        return null;
      }

      for (const cid of candidateIds) {
        await markBkClaudeChatGrouped(`/chat/${cid}`, true, orgId);
      }
      return {
        success: true,
        verifiedOnServer: true,
        createdGroup,
        method: createdGroup ? 'user_settings_created_and_assigned' : 'user_settings_assigned',
        groupName,
        groupId: agGroup.id,
        appendedCount: Math.max(0, candidateIds.length - 1)
      };
    } catch {
      return null;
    }
  }
  return null;
}

/**
 * Ensures the current chat (and when creating the group fresh, all ungrouped tracked BK chats)
 * is grouped inside Claude's native sidebar "Antigravity" group using pure "Move to group".
 * NEVER uses Claude Projects API or "Add to project".
 */
async function ensureChatInAntigravityGroup(groupName = 'Antigravity', options = {}) {
  const trace = [];
  const log = (msg, data = null) => {
    console.log(`[AI Brain Bridge] [Group] ${msg}`, data || '');
    remoteTraceClaude(`[Group] ${msg}${data ? ' ' + JSON.stringify(data) : ''}`);
    trace.push({ msg, data: data ? JSON.parse(JSON.stringify(data)) : null, ts: Date.now() });
  };

  cleanupLegacyFakeAntigravityDrawer();
  log(`Starting group assignment check for: "${groupName}"`);
  const currentPath = window.location.pathname;
  log(`Current pathname: ${currentPath}`);

  if (!currentPath.startsWith('/chat/')) {
    log('Not on a chat URL. Aborting.');
    return { success: false, reason: 'not_chat_url', trace };
  }

  let createdFreshGroup = false;
  const startDeadline = Date.now() + 18000;

  const isChatRowActionMenu = (menuEl) => {
    if (!menuEl || !isElementVisible(menuEl)) return false;
    const raw = (menuEl.innerText || menuEl.textContent || '').toLowerCase();
    if (!raw.trim()) return false;
    if (/group by|sort by|log out|upgrade plan|get apps/i.test(raw)) return false;
    return /move to group|move to section|rename|delete|star|pin|favorite|add to project|select|archive|mark as unread/i.test(raw);
  };

  const findVisibleMenu = () => {
    const menus = Array.from(document.querySelectorAll('[role="menu"][data-state="open"], [role="menu"]')).filter(isElementVisible);
    const chatMenu = menus.find(isChatRowActionMenu);
    if (chatMenu) return chatMenu;
    const item = Array.from(document.querySelectorAll('[role="menuitem"], [role="menuitemradio"], [data-radix-collection-item]')).find(el => {
      if (!isElementVisible(el)) return false;
      const t = (el.innerText || el.textContent || '').toLowerCase();
      return /move to group|move to section|rename|delete|star|pin|favorite|add to project|select|archive|mark as unread/i.test(t) && !/group by|sort by/.test(t);
    });
    return item ? (item.closest?.('[role="menu"]') || item.parentElement || item) : null;
  };

  async function ensureSidebarExpanded() {
    if (findSidebarChatLink(currentPath) || findGroupHeader(groupName)) return true;
    const navEl = document.querySelector('nav, aside, [role="navigation"]');
    const navRect = navEl?.getBoundingClientRect ? navEl.getBoundingClientRect() : null;
    if (navEl && navRect && navRect.width >= 120 && navEl.querySelector?.('a[href*="/chat/"]')) {
      return true;
    }
    const toggleBtn = Array.from(document.querySelectorAll('button, [role="button"]')).find(el => {
      if (!isElementVisible(el) || el.closest?.('main, form, fieldset')) return false;
      const aria = `${el.getAttribute?.('aria-label') || ''} ${el.getAttribute?.('data-testid') || ''}`.toLowerCase();
      if (!/sidebar|navigation|drawer|panel/.test(aria)) return false;
      return el.getAttribute?.('aria-expanded') !== 'true';
    });
    if (toggleBtn) {
      log('Sidebar appears collapsed; opening sidebar...');
      pointerClick(toggleBtn);
      await sleep(200);
      if (!findSidebarChatLink(currentPath) && typeof toggleBtn.click === 'function') {
        toggleBtn.click();
      }
      await waitForCondition(() => Boolean(findSidebarChatLink(currentPath) || document.querySelector('nav a[href*="/chat/"]')), 900, 100);
      return true;
    }
    return false;
  }

  async function expandGroupFolderIfCollapsed(headerEl) {
    if (!headerEl) return;
    const toggle = headerEl.closest?.('button, [aria-expanded], summary') || headerEl;
    if (toggle?.getAttribute?.('aria-expanded') === 'false') {
      log(`Group header "${groupName}" is collapsed; expanding...`);
      pointerClick(toggle);
      await sleep(220);
      if (toggle.getAttribute?.('aria-expanded') === 'false' && typeof toggle.click === 'function') {
        toggle.click();
        await sleep(200);
      }
    }
  }

  async function performMoveToGroup(targetPath, attemptCount = 1) {
    log(`performMoveToGroup attempt ${attemptCount} for ${targetPath}`);
    const quarantineEvents = ['pointermove', 'pointerdown', 'pointerup', 'mousedown', 'mouseup'];
    const swallowTrustedMouse = (e) => { if (e && e.isTrusted) e.stopImmediatePropagation(); };
    let quarantineActive = false;
    const enableQuarantine = () => {
      if (quarantineActive) return;
      quarantineEvents.forEach(t => window.addEventListener(t, swallowTrustedMouse, true));
      quarantineActive = true;
    };
    const disableQuarantine = () => {
      if (!quarantineActive) return;
      quarantineEvents.forEach(t => window.removeEventListener(t, swallowTrustedMouse, true));
      quarantineActive = false;
    };

    const sendCdpClick = async (el) => {
      if (!el || typeof chrome === 'undefined' || !chrome.runtime?.sendMessage) return { ok: false };
      const r = el.getBoundingClientRect ? el.getBoundingClientRect() : null;
      if (!r || r.width <= 0 || r.height <= 0) return { ok: false };
      disableQuarantine();
      try {
        return await new Promise((resolve) => {
          let settled = false;
          const timer = setTimeout(() => { if (!settled) { settled = true; resolve({ ok: false, timedOut: true }); } }, 2000);
          try {
            chrome.runtime.sendMessage({
              type: 'EXECUTE_CDP_SEND',
              clickOnly: true,
              x: r.left + r.width / 2,
              y: r.top + r.height / 2
            }, (resp) => {
              if (!settled) {
                settled = true;
                clearTimeout(timer);
                resolve(resp || { ok: false });
              }
            });
          } catch {
            if (!settled) { settled = true; clearTimeout(timer); resolve({ ok: false }); }
          }
        });
      } finally {
        enableQuarantine();
      }
    };

    try {
      await closeMenusAndWait(350);
      enableQuarantine();
      const baseEv = { bubbles: true, cancelable: true, composed: true, view: window };

      const waitBudgetMs = targetPath === currentPath ? 1800 : 500;
      const chatLink = await waitForCondition(() => findSidebarChatLink(targetPath), waitBudgetMs, 150);
      if (!chatLink) {
        log(`Sidebar link not found for ${targetPath}`);
        return { success: false, reason: 'sidebar_chat_link_not_found' };
      }

      chatLink.scrollIntoView?.({ block: 'nearest', behavior: 'instant' });
      const row = findRowForChatLink(chatLink);
      log('Found sidebar row', { tag: row?.tagName, text: (chatLink.innerText || chatLink.textContent || '').trim().slice(0, 40) });

      row?.dispatchEvent?.(new MouseEvent('mouseover', { bubbles: true }));
      row?.dispatchEvent?.(new MouseEvent('mouseenter', { bubbles: true }));
      row?.dispatchEvent?.(new PointerEvent('pointerover', { ...baseEv, pointerId: 1, pointerType: 'mouse', isPrimary: true }));
      await sleep(100);

      const dotsBtn = findDotsBtnInRow(row);
      let openMenu = null;

      if (dotsBtn) {
        log('Found sidebar row menu button, activating...');
        pointerClick(dotsBtn);
        openMenu = await waitForCondition(findVisibleMenu, 450, 50);
        if (!openMenu) {
          await closeMenusAndWait(180);
          await sendCdpClick(dotsBtn);
          openMenu = await waitForCondition(findVisibleMenu, 450, 50);
        }
        if (!openMenu && typeof dotsBtn.click === 'function') {
          await closeMenusAndWait(180);
          dotsBtn.click();
          openMenu = await waitForCondition(findVisibleMenu, 350, 50);
        }
        if (!openMenu) {
          pressKey(dotsBtn, 'Enter', 'Enter', 13);
          openMenu = await waitForCondition(findVisibleMenu, 350, 50);
        }
      }

      if (!openMenu && row) {
        await closeMenusAndWait(180);
        const r = row.getBoundingClientRect ? row.getBoundingClientRect() : { left: 10, top: 10, height: 24 };
        row.dispatchEvent(new MouseEvent('contextmenu', {
          ...baseEv,
          button: 2,
          buttons: 2,
          clientX: Math.max(10, r.left + 16),
          clientY: Math.max(10, r.top + r.height / 2)
        }));
        openMenu = await waitForCondition(findVisibleMenu, 350, 50);
      }

      // Strictly match ONLY "Move to group" inside the opened menu (NEVER scan unrelated sidebar/footer buttons or click "Add to project")
      const itemScope = openMenu && typeof openMenu.querySelectorAll === 'function' ? openMenu : document;
      const menuItems = Array.from(itemScope.querySelectorAll('[role="menuitem"], [role="menuitemradio"], [data-radix-collection-item], button, div[role="button"]')).filter(el => {
        if (!isElementVisible(el) || el.closest?.('nav') || el.closest?.('main')) return false;
        return true;
      });

      const moveOpt = menuItems.find(el => {
        const t = (el.innerText || el.textContent || '').trim().toLowerCase();
        return (t.includes('move to group') || t.includes('move to section')) && !t.includes('project');
      });

      if (!moveOpt) {
        log('Could not find "Move to group/section" menu item (refusing Add to project fallback)', { seen: menuItems.map(m => (m.innerText || '').trim().slice(0, 30)).slice(0, 10) });
        closeMenus();
        return { success: false, reason: 'move_to_group_not_found' };
      }

      log(`Found group/section trigger: "${(moveOpt.innerText || moveOpt.textContent || '').trim()}". Triggering submenu...`);
      moveOpt.focus?.();
      triggerSubmenu(moveOpt);
      pressKey(moveOpt, 'ArrowRight', 'ArrowRight', 39);
      await sleep(100);

      let antigravityItem = null;
      let newGroupItem = null;
      const controlsId = moveOpt.getAttribute?.('aria-controls');

      for (let w = 0; w < 10; w++) {
        let externalItems = [];
        if (controlsId) {
          const subMenuEl = document.getElementById(controlsId);
          if (subMenuEl && isElementVisible(subMenuEl)) {
            externalItems = Array.from(subMenuEl.querySelectorAll('[role="menuitem"], [role="menuitemradio"], [role="option"], [data-radix-collection-item], button, div[role="button"]'));
          }
        }
        if (externalItems.length === 0) {
          const parentMenu = moveOpt.closest?.('[role="menu"]');
          externalItems = Array.from(document.querySelectorAll('[data-radix-popper-content-wrapper] [role="menuitem"], [role="menu"] [role="menuitem"], [role="menuitem"], [role="menuitemradio"], [role="option"], [data-radix-collection-item]')).filter(el => {
            if (el === moveOpt || !isElementVisible(el) || el.closest?.('nav') || el.closest?.('main')) return false;
            const elMenu = el.closest?.('[role="menu"]');
            if (parentMenu && elMenu && elMenu === parentMenu) return false;
            const t = (el.innerText || el.textContent || '').trim().toLowerCase();
            return !['pin', 'star', 'favorite', 'rename', 'mark as unread', 'archive', 'add to project', 'move to project', 'move to group', 'move to section', 'delete', 'more options'].some(p => t.startsWith(p));
          });
        }

        antigravityItem = externalItems.find(el => {
          const txt = el.innerText || el.textContent || '';
          if (/new\s+(?:group|section)|create\s+(?:group|section)/i.test(txt)) return false;
          return isAntiGravityGroup(txt) || (groupName !== 'Antigravity' && txt.trim().toLowerCase() === groupName.toLowerCase());
        });
        // Pick the actual action item (data-testid="new-custom-group" or menuitem without aria-checked) rather than an existing section literally named "New section"
        newGroupItem = externalItems.find(el => el.getAttribute?.('data-testid') === 'new-custom-group')
          || externalItems.find(el => {
            const role = (el.getAttribute?.('role') || '').toLowerCase();
            if (role === 'menuitemradio' || el.hasAttribute?.('aria-checked')) return false;
            return /new\s+(?:group|section)|create\s+(?:group|section)/i.test(el.innerText || el.textContent || '');
          })
          || externalItems.find(el => {
            const role = (el.getAttribute?.('role') || '').toLowerCase();
            if (role === 'menuitemradio') return false;
            return /new\s+(?:group|section)|create\s+(?:group|section)/i.test(el.innerText || el.textContent || '');
          });

        if (antigravityItem || newGroupItem) break;

        if (w === 1) {
          pointerClick(moveOpt);
          if (typeof moveOpt.click === 'function') moveOpt.click();
        } else if (w === 3) {
          await sendCdpClick(moveOpt);
        }
        await sleep(90);
      }

      if (antigravityItem) {
        const clickTarget = antigravityItem.closest?.('[role="menuitem"], [role="menuitemradio"], [role="option"], [role="button"], button') || antigravityItem;
        const alreadyChecked = clickTarget.getAttribute?.('aria-checked') === 'true'
          || clickTarget.getAttribute?.('data-state') === 'checked'
          || clickTarget.getAttribute?.('aria-selected') === 'true'
          || antigravityItem.getAttribute?.('aria-checked') === 'true'
          || !!(clickTarget.querySelector?.('[data-state="checked"], input:checked'));
        if (alreadyChecked) {
          log(`"${groupName}" is already checked in submenu; keeping membership.`);
          closeMenus();
          await ensureSidebarGroupedByCustom();
          await markBkClaudeChatGrouped(targetPath, true);
          return { success: true, alreadyInGroup: true, method: 'submenu_already_checked', groupName };
        }

        log(`Activating existing "${groupName}" item...`);
        const isStillOpenMenuItem = (el) => {
          if (!el || !isElementVisible(el)) return false;
          let cur = el;
          let attached = false;
          while (cur) {
            if (cur === document.body || cur.tagName === 'BODY') { attached = true; break; }
            cur = cur.parentElement;
          }
          if (!attached) return false;
          const m = el.closest?.('[role="menu"]');
          if (m && m.getAttribute?.('data-state') === 'closed') return false;
          return true;
        };
        pointerClick(clickTarget);
        await sleep(220);
        if (isStillOpenMenuItem(clickTarget)) {
          await sendCdpClick(clickTarget);
          await sleep(180);
          if (isStillOpenMenuItem(clickTarget)) {
            if (typeof clickTarget.click === 'function') clickTarget.click();
            await sleep(150);
          }
          if (isStillOpenMenuItem(clickTarget)) {
            pressKey(clickTarget, 'Enter', 'Enter', 13);
          }
        }
        await sleep(250);
        await ensureSidebarGroupedByCustom();
        const verifiedInFolder = Boolean(await waitForCondition(() => {
          const hdrCheck = findGroupHeader(groupName);
          return hdrCheck && isChatInFolder(hdrCheck, targetPath);
        }, 900, 120));
        log(`Post-click sidebar folder verification: ${verifiedInFolder}`);
        if (verifiedInFolder) {
          await markBkClaudeChatGrouped(targetPath, true);
        }
        return { success: true, method: 'existing_group_clicked', verifiedInFolder, groupName };
      }

      if (newGroupItem) {
        log(`Group "${groupName}" missing; clicking "${(newGroupItem.innerText || newGroupItem.textContent || '').trim()}" to create it...`);
        const targetBtn = newGroupItem.closest?.('[role="menuitem"], [role="menuitemradio"], [role="option"], [role="button"], button') || newGroupItem;
        globalThis.__agCreatingClaudeGroup = true;
        let createdOk = false;
        try {
          const hasSectionOrGroupPrompt = () => (
            Array.from(document.querySelectorAll('[role="dialog"], [role="alertdialog"]')).some(isElementVisible)
            || Boolean(document.activeElement && document.activeElement.tagName === 'INPUT' && isElementVisible(document.activeElement))
            || Array.from(document.querySelectorAll('nav input, aside input')).some(el => isElementVisible(el) && el.type !== 'search')
          );
          pointerClick(targetBtn);
          await sleep(160);
          let hasDialogYet = hasSectionOrGroupPrompt();
          if (!hasDialogYet) {
            await sendCdpClick(targetBtn);
            await sleep(160);
            hasDialogYet = hasSectionOrGroupPrompt();
          }
          if (!hasDialogYet && typeof targetBtn.click === 'function') {
            targetBtn.click();
            await sleep(160);
          }
          createdOk = await fillAndSubmitNewGroupModal(groupName);
        } finally {
          globalThis.__agCreatingClaudeGroup = false;
        }

        createdFreshGroup = createdOk || createdFreshGroup;
        await ensureSidebarGroupedByCustom(true);
        await sleep(300);

        const hdrAfterCreate = findGroupHeader(groupName);
        const alreadyMovedAfterCreate = hdrAfterCreate && isChatInFolder(hdrAfterCreate, targetPath);
        if (alreadyMovedAfterCreate) {
          await markBkClaudeChatGrouped(targetPath, true);
        } else if (createdOk && attemptCount === 1) {
          const appendRes = await performMoveToGroup(targetPath, 2);
          return {
            success: !!(appendRes && appendRes.success),
            method: appendRes?.success ? 'new_group_created_and_appended' : 'new_group_created',
            appendResult: appendRes,
            groupName
          };
        }

        return { success: createdOk, method: alreadyMovedAfterCreate ? 'new_group_created_and_appended' : 'new_group_created', groupName };
      }

      closeMenus();
      return { success: false, reason: 'submenu_options_exhausted' };
    } finally {
      disableQuarantine();
    }
  }

  async function appendUngroupedTrackedBkChats(primaryPath, maxToAppend = 3) {
    let appendedCount = 0;
    try {
      const tracked = await loadTrackedBkClaudeChats();
      const extraPaths = Array.isArray(options.additionalChatPaths)
        ? options.additionalChatPaths.map(p => (p.startsWith('/chat/') ? p : `/chat/${parseClaudeChatId(p) || p}`))
        : [];
      const candidates = [];
      for (const p of extraPaths) {
        if (p) candidates.push({ path: p, grouped: false });
      }
      for (const c of tracked) {
        const p = c?.path || (c?.id ? `/chat/${c.id}` : null);
        if (p) candidates.push({ path: p, grouped: Boolean(c.grouped) });
      }
      const seen = new Set();
      const hdr = findGroupHeader(groupName);

      for (const item of candidates) {
        const p = item.path;
        if (!p || p === primaryPath || seen.has(p)) continue;
        seen.add(p);
        if (item.grouped && !options.reverifyGrouped) continue;
        if (appendedCount >= maxToAppend || Date.now() >= startDeadline) break;
        const link = findSidebarChatLink(p);
        if (!link) continue;
        if (hdr && isChatInFolder(hdr, p)) {
          await markBkClaudeChatGrouped(p, true);
          continue;
        }
        await sleep(160);
        const mv = await performMoveToGroup(p, 2);
        if (mv && mv.success) appendedCount++;
      }
    } catch {}
    return appendedCount;
  }

  await ensureSidebarExpanded();

  // Check if chat is ALREADY inside the Antigravity group folder in DOM
  let headerEl = findGroupHeader(groupName);
  await expandGroupFolderIfCollapsed(headerEl);
  log('findGroupHeader result:', headerEl ? {
    tag: headerEl.tagName,
    className: headerEl.className,
    text: (headerEl.innerText || headerEl.textContent || '').slice(0, 50)
  } : 'NULL');

  if (headerEl && isChatInFolder(headerEl, currentPath)) {
    log(`Chat ${currentPath} is already inside group "${groupName}".`);
    await markBkClaudeChatGrouped(currentPath, true);
    let appendedCount = 0;
    let appendedViaApi = false;
    if (typeof fetch === 'function') {
      const apiBackfill = await syncClaudeCustomGroupsViaUserSettings(groupName, options);
      if (apiBackfill && apiBackfill.success) {
        appendedCount = apiBackfill.appendedCount || 0;
        appendedViaApi = true;
      }
    }
    if (!appendedViaApi) {
      appendedCount = await appendUngroupedTrackedBkChats(currentPath, options.appendAllTracked ? 8 : 3);
    }
    return { success: true, alreadyInGroup: true, appendedCount, trace };
  }

  // Fast server-authoritative path when "Antigravity" section does not exist yet or sidebar is unsorted/Recents
  if (!headerEl && typeof fetch === 'function') {
    const apiRes = await syncClaudeCustomGroupsViaUserSettings(groupName, options);
    if (apiRes && apiRes.success) {
      log(`Synced "${groupName}" via Claude user_settings API (${apiRes.method}).`, { groupId: apiRes.groupId, appendedCount: apiRes.appendedCount });
      if (typeof Event === 'function') {
        try { window.dispatchEvent?.(new Event('focus')); } catch {}
      }
      return { ...apiRes, trace };
    }
  }

  if (!headerEl) {
    await ensureSidebarGroupedByCustom();
    headerEl = findGroupHeader(groupName);
    await expandGroupFolderIfCollapsed(headerEl);
  }

  const result = await performMoveToGroup(currentPath, 1);
  if (result.success) {
    let appendedCount = 0;
    if (Date.now() < startDeadline) {
      let appendedViaApi = false;
      if (typeof fetch === 'function') {
        const trackedList = await loadTrackedBkClaudeChats();
        const hasPendingWork = !result.verifiedInFolder || trackedList.some(c => c && !c.grouped && c.path !== currentPath);
        if (hasPendingWork) {
          const apiBackfill = await syncClaudeCustomGroupsViaUserSettings(groupName, options);
          if (apiBackfill && apiBackfill.success) {
            appendedCount = apiBackfill.appendedCount || 0;
            appendedViaApi = true;
          }
        } else {
          appendedViaApi = true;
        }
      }
      if (!appendedViaApi) {
        const maxExtra = (createdFreshGroup || options.appendAllTracked) ? 6 : 3;
        appendedCount = await appendUngroupedTrackedBkChats(currentPath, maxExtra);
      }
    }
    return { ...result, appendedCount, trace };
  }

  if (typeof fetch === 'function') {
    const apiFallback = await syncClaudeCustomGroupsViaUserSettings(groupName, options);
    if (apiFallback && apiFallback.success) {
      log(`UI move failed (${result.reason}); recovered cleanly via user_settings API.`, { groupId: apiFallback.groupId, appendedCount: apiFallback.appendedCount });
      return { ...apiFallback, trace };
    }
  }

  // Drag-and-Drop fallback ONLY if sidebar "Antigravity" header is visible
  headerEl = findGroupHeader(groupName);
  const chatLink = findSidebarChatLink(currentPath);
  if (chatLink && headerEl) {
    const row = findRowForChatLink(chatLink) || chatLink;
    const target = headerEl.closest?.('div[class*="folder"], div[class*="group"], li') || headerEl;
    simulateDragAndDrop(row, target, window.location.href, currentPath);
    simulateDragAndDrop(chatLink, target, window.location.href, currentPath);
    await sleep(350);

    if (isChatInFolder(headerEl, currentPath)) {
      log(`Drag-and-drop succeeded! Chat confirmed inside "${groupName}".`);
      await markBkClaudeChatGrouped(currentPath, true);
      const appendedCount = await appendUngroupedTrackedBkChats(currentPath, 3);
      return { success: true, method: 'drag_and_drop', appendedCount, trace };
    }
  }

  log('Sidebar grouping failed cleanly without Project API or header fallbacks.');
  return { success: false, groupPending: true, reason: result.reason || 'strategies_exhausted', trace };
}

function extractClaudeConversationTranscript() {
  const userNodes = Array.from(document.querySelectorAll('[data-testid="user-message"], [class*="font-user-message"]'))
    .filter(el => !el.closest || !el.closest('form, fieldset, nav'));
  const assistantNodes = getAssistantMessages();

  const combined = [
    ...userNodes.map(node => ({ role: 'user', node, text: (node.innerText || '').trim() })),
    ...assistantNodes.map(node => ({ role: 'assistant', node, text: (node.innerText || '').trim() }))
  ];
  const transcript = globalThis.__agHandoffUI
    ? globalThis.__agHandoffUI.buildOrderedTranscript(combined)
    : combined.map(({ role, text }) => ({ role, text })).filter(t => t.text.length > 0);

  return {
    provider: 'claude',
    chatUrl: (window.location && window.location.href) || '',
    isIncognito: /incognito/i.test((window.location && window.location.href) || ''),
    transcript
  };
}

function getPersonalClaudeComposerText() {
  try {
    const ed = document.querySelector('div.ProseMirror[contenteditable="true"], fieldset div[contenteditable="true"], div[role="textbox"][contenteditable="true"], textarea');
    if (!ed) return '';
    return String(ed.innerText || ed.value || '').replace(/[\u200B-\u200D\uFEFF]/g, '').trim();
  } catch {
    return '';
  }
}

async function fetchClaudeConversationFullData() {
  try {
    if (typeof fetch !== 'function') return null;
    const href = (typeof window !== 'undefined' && window.location && window.location.href) || '';
    const m = href.match(/\/chat\/([0-9a-f-]+)/i);
    if (!m) return null;
    const convId = m[1];
    let orgId = detectedClaudeOrgId;
    if (!orgId) {
      const orgRes = await fetch('/api/organizations', { credentials: 'include' });
      if (!orgRes || !orgRes.ok) return null;
      const orgs = await orgRes.json();
      if (!Array.isArray(orgs) || orgs.length === 0) return null;
      const chatOrg = orgs.find(o => Array.isArray(o?.capabilities) && o.capabilities.includes('chat')) || orgs[0];
      orgId = chatOrg?.uuid;
      if (orgId) detectedClaudeOrgId = orgId;
    }
    if (!orgId) return null;

    const convRes = await fetch(
      `/api/organizations/${orgId}/chat_conversations/${convId}?tree=True&rendering_mode=messages&render_all_tools=true`,
      { credentials: 'include' }
    );
    if (!convRes || !convRes.ok) return null;
    const conv = await convRes.json();
    const rawMsgs = Array.isArray(conv?.chat_messages) ? conv.chat_messages : [];
    if (rawMsgs.length === 0) return null;

    // Follow active conversation branch from current_leaf_message_uuid if tree metadata is present
    let orderedMsgs = rawMsgs;
    if (conv?.current_leaf_message_uuid) {
      const byId = new Map(rawMsgs.filter(x => x && x.uuid).map(x => [x.uuid, x]));
      if (byId.has(conv.current_leaf_message_uuid)) {
        const branch = [];
        const seen = new Set();
        let cur = byId.get(conv.current_leaf_message_uuid);
        while (cur && !seen.has(cur.uuid)) {
          seen.add(cur.uuid);
          branch.push(cur);
          cur = cur.parent_message_uuid ? byId.get(cur.parent_message_uuid) : null;
        }
        if (branch.length > 0) orderedMsgs = branch.reverse();
      }
    }

    const turns = [];
    const artifacts = [];
    const attachmentHints = [];

    for (const msg of orderedMsgs) {
      if (!msg) continue;
      const role = msg.sender === 'human' ? 'user' : 'assistant';

      for (const f of [...(msg.files || []), ...(msg.attachments || [])]) {
        const fname = String(f?.file_name || f?.name || f?.title || '').trim();
        if (fname && !attachmentHints.includes(fname)) attachmentHints.push(fname);
      }

      let msgText = '';
      if (Array.isArray(msg.content) && msg.content.length > 0) {
        const textParts = [];
        for (const block of msg.content) {
          if (!block) continue;
          if (block.type === 'text' && typeof block.text === 'string' && block.text.trim()) {
            textParts.push(block.text.trim());
          } else if (block.type === 'tool_use' && /artifact/i.test(String(block.name || ''))) {
            const inp = block.input || {};
            const artContent = inp.content || (inp.new_str ? `Update (${inp.command || 'patch'}):\n${inp.new_str}` : '');
            if (artContent) {
              artifacts.push({
                id: String(inp.id || inp.identifier || ''),
                title: String(inp.title || inp.id || 'Artifact'),
                type: String(inp.type || inp.language || ''),
                content: String(artContent)
              });
            }
          }
        }
        msgText = textParts.join('\n\n');
      }
      if (!msgText && typeof msg.text === 'string') {
        msgText = msg.text.trim();
      }
      if (msgText) {
        turns.push({ role, text: msgText });
      }
    }

    return {
      title: String(conv?.name || '').trim(),
      chatUrl: href,
      turns,
      artifacts,
      attachmentHints
    };
  } catch {
    return null;
  }
}

let latestClaudeSnapshot = null;
let lastPrecompileSignature = '';
let precompileDebounceTimer = null;

function schedulePersonalClaudePrecompile(delayMs = 2200) {
  if (typeof window === 'undefined' || !window.location || !/\/chat\/[0-9a-f-]+/i.test(window.location.href || '')) return;
  if (typeof chrome === 'undefined' || !chrome.runtime?.sendMessage) return;
  if (precompileDebounceTimer) clearTimeout(precompileDebounceTimer);
  precompileDebounceTimer = setTimeout(async () => {
    precompileDebounceTimer = null;
    try {
      const tabCheck = await new Promise((resolve) => {
        try {
          chrome.runtime.sendMessage({ type: 'CHECK_IS_WORKER_TAB' }, (r) => {
            void chrome.runtime.lastError;
            resolve(r || {});
          });
        } catch { resolve({}); }
      });
      if (tabCheck?.isWorkerTab) return;
      if (document.querySelector('button[aria-label*="Stop" i], button[data-testid*="stop" i]')) return;

      const convData = await extractClaudeConversationData({ refreshCache: true });
      if (!convData || (convData.turns.length < 2 && convData.artifacts.length === 0)) return;
      const sig = `${convData.chatUrl}::${convData.turns.length}::${convData.artifacts.length}`;
      if (sig === lastPrecompileSignature) return;
      lastPrecompileSignature = sig;
      chrome.runtime.sendMessage({ type: 'PRECOMPILE_PERSONAL_CLAUDE', conversation: convData }, () => {
        void chrome.runtime.lastError;
      });
    } catch {}
  }, delayMs);
}

function buildLocalEmergencyResumePayload(convData) {
  const recent = (convData.turns || []).slice(-6);
  const body = [];
  if (convData.title) body.push(`Session: ${convData.title}`);
  if (recent.length > 0) {
    body.push('Context:', ...recent.map((t, i) => `[T${i + 1} ${t.role === 'user' ? 'User' : 'Claude'}] ${t.text}`));
  }
  for (const a of convData.artifacts || []) {
    body.push(`--- ${a.title} ---\n${a.content}`);
  }
  const summary = body.join('\n\n');
  const tail = convData.pendingPrompt
    ? `Continue seamlessly and answer this pending request:\n\n${convData.pendingPrompt}`
    : 'Confirm in 1 short line that you are caught up and ready.';
  const full = `${summary}\n\n${tail}`.trim();
  const useAttach = full.length > 6000;
  return {
    ok: true,
    useAttachment: useAttach,
    attachmentText: useAttach ? summary : '',
    attachmentFilename: 'claude-context-brief.md',
    inlineMessage: useAttach ? `Read the attached claude-context-brief.md first.\n\n${tail}` : full,
    resumePrompt: full
  };
}

async function extractClaudeConversationData(opts = {}) {
  const draft = getPersonalClaudeComposerText();
  const href = (typeof window !== 'undefined' && window.location && window.location.href) || '';
  const domMsgsCount = typeof getAssistantMessages === 'function' ? getAssistantMessages().length : 0;

  // Reuse warm snapshot immediately (<1ms) when URL & DOM count match on instant click
  if (!opts.refreshCache && latestClaudeSnapshot && latestClaudeSnapshot.chatUrl === href && latestClaudeSnapshot.domMsgsCount === domMsgsCount && latestClaudeSnapshot.turns.length > 0) {
    const baseTurns = [...latestClaudeSnapshot.turns];
    let pendingPrompt = draft;
    if (latestClaudeSnapshot.rawTailUser) {
      pendingPrompt = !pendingPrompt ? latestClaudeSnapshot.rawTailUser : (pendingPrompt === latestClaudeSnapshot.rawTailUser ? pendingPrompt : `${latestClaudeSnapshot.rawTailUser}\n\n${pendingPrompt}`);
    }
    return { ...latestClaudeSnapshot.payload, turns: baseTurns, pendingPrompt };
  }

  const apiPromise = fetchClaudeConversationFullData();
  const apiData = opts.fastTimeoutMs
    ? await Promise.race([apiPromise, sleep(opts.fastTimeoutMs).then(() => null)])
    : await apiPromise;
  const domFallback = (!apiData || !apiData.turns || apiData.turns.length === 0)
    ? extractClaudeConversationTranscript()
    : null;

  const baseTurns = (apiData && apiData.turns && apiData.turns.length > 0)
    ? [...apiData.turns]
    : [...(domFallback?.transcript || [])];

  let pendingPrompt = draft;
  let rawTailUser = '';
  if (baseTurns.length > 0 && baseTurns[baseTurns.length - 1].role === 'user') {
    rawTailUser = baseTurns[baseTurns.length - 1].text;
    baseTurns.pop();
    if (!pendingPrompt) {
      pendingPrompt = rawTailUser;
    } else if (pendingPrompt !== rawTailUser) {
      pendingPrompt = `${rawTailUser}\n\n${pendingPrompt}`;
    }
  }

  const payload = {
    provider: 'claude',
    title: apiData?.title || (typeof document !== 'undefined' ? document.title.replace(/\s*[-|]\s*Claude$/i, '').trim() : ''),
    chatUrl: apiData?.chatUrl || domFallback?.chatUrl || href,
    turns: baseTurns,
    artifacts: apiData?.artifacts || [],
    attachmentHints: apiData?.attachmentHints || [],
    pendingPrompt
  };
  latestClaudeSnapshot = { chatUrl: href, domMsgsCount, rawTailUser, turns: [...baseTurns], payload };
  return payload;
}

async function triggerPersonalClaudeAccountContinuation(onProgress) {
  const sendBg = (msg) => new Promise((resolve) => {
    try {
      chrome.runtime.sendMessage(msg, (resp) => {
        void (chrome.runtime && chrome.runtime.lastError);
        resolve(resp || {});
      });
    } catch (err) {
      resolve({ ok: false, error: err.message });
    }
  });

  const t0 = Date.now();
  onProgress?.('Preparing context...');
  const convData = await extractClaudeConversationData({ fastTimeoutMs: 1000 });
  const extractMs = Date.now() - t0;
  remoteTraceClaude(`Account continuation extract (${extractMs}ms): turns=${convData.turns?.length || 0}, artifacts=${convData.artifacts?.length || 0}, pending=${Boolean(convData.pendingPrompt)}`);
  if ((!convData.turns || convData.turns.length === 0) && !convData.pendingPrompt && (!convData.artifacts || convData.artifacts.length === 0)) {
    return { ok: false, error: 'Nothing to carry over yet. Start chatting in Claude first.' };
  }

  const beforeOrgId = readLastActiveOrgCookie() || detectedClaudeOrgId || null;
  const rotRequestId = `pc_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;

  // Run brief compression and account rotation in parallel for much faster switching
  onProgress?.('Switching account...');
  const tPar = Date.now();
  const compPromise = sendBg({
    type: 'START_CLAUDE_ACCOUNT_CONTINUATION',
    instant: true,
    conversation: convData
  }).then((res) => (!res || !res.ok || !res.inlineMessage) ? buildLocalEmergencyResumePayload(convData) : res);

  const rotPromise = requestClaudeSwitchRotation('personal_chat_exhausted', 12000, { requestId: rotRequestId })
    .then(async (r) => {
      if (r?.error === 'claudeswitch_timeout') {
        const summary = await sendClaudeSwitchRequest('SUMMARY', 'verify_after_timeout', 5000);
        if (summary?.lastRotation && summary.lastRotation.requestId === rotRequestId) {
          return summary.lastRotation;
        }
      }
      return r;
    });

  const [compRes, rot] = await Promise.all([compPromise, rotPromise]);
  const parMs = Date.now() - tPar;

  const fullText = compRes.resumePrompt || compRes.inlineMessage;
  const preferInline = Boolean(fullText && fullText.length <= 100000);
  const baseResume = {
    inlineMessage: preferInline ? fullText : compRes.inlineMessage,
    resumePrompt: fullText,
    attachmentText: compRes.attachmentText || '',
    attachmentFilename: compRes.attachmentFilename || 'claude-context-brief.md',
    useAttachment: preferInline ? false : Boolean(compRes.useAttachment),
    autoSend: false,
    switchedTo: '',
    sourceUrl: convData.chatUrl || ''
  };

  const sameFingerprint = Boolean(
    rot?.beforeFingerprint &&
    rot?.afterFingerprint &&
    rot.beforeFingerprint === rot.afterFingerprint
  );
  remoteTraceClaude(`ClaudeSwitch personal rotation (${parMs}ms): ${JSON.stringify({
    requestId: rotRequestId,
    ok: rot?.ok,
    switched: rot?.switched,
    label: rot?.label,
    beforeFp: rot?.beforeFingerprint,
    afterFp: rot?.afterFingerprint,
    beforeOrgId: rot?.beforeOrgId || beforeOrgId,
    afterOrgId: rot?.afterOrgId,
    reason: rot?.reason,
    error: rot?.error,
    attempts: rot?.attempts
  })}`);
  if (!rot || !rot.ok || !rot.switched || sameFingerprint) {
    await sendBg({ type: 'CONSUME_PERSONAL_CLAUDE_RESUME', clearOnly: true });
    try {
      if (navigator?.clipboard?.writeText && compRes.resumePrompt) {
        await navigator.clipboard.writeText(compRes.resumePrompt);
      }
    } catch {}
    return {
      ok: false,
      copiedFallback: Boolean(compRes.resumePrompt),
      error: formatClaudeSwitchError(rot, sameFingerprint)
    };
  }

  const switchedLabel = String(rot.label || rot.switchedTo || '').trim();
  onProgress?.('Opening new chat...');
  await sendBg({
    type: 'STAGE_PERSONAL_CLAUDE_RESUME',
    resume: {
      ...baseResume,
      switchedTo: switchedLabel,
      beforeOrgId: rot.beforeOrgId || beforeOrgId,
      beforeFingerprint: rot.beforeFingerprint || null,
      afterFingerprint: rot.afterFingerprint || null
    }
  });

  if (typeof window !== 'undefined' && window.location) {
    if (typeof window.location.replace === 'function') {
      window.location.replace('https://claude.ai/new');
    } else {
      window.location.href = 'https://claude.ai/new';
    }
  }
  return { ok: true, switchedTo: switchedLabel, source: compRes.source || 'local', stats: compRes.stats || null };
}

let _personalResumeInFlight = false;

async function checkAndApplyPersonalClaudeResume() {
  if (_personalResumeInFlight) return false;
  _personalResumeInFlight = true;
  try {
    if (typeof chrome === 'undefined' || !chrome.runtime?.sendMessage) return false;
    const sendBg = (msg) => new Promise((resolve) => {
      try {
        chrome.runtime.sendMessage(msg, (r) => {
          void chrome.runtime.lastError;
          resolve(r || {});
        });
      } catch { resolve({}); }
    });

    const [tabCheck, consumed] = await Promise.all([
      sendBg({ type: 'CHECK_IS_WORKER_TAB' }),
      sendBg({ type: 'CONSUME_PERSONAL_CLAUDE_RESUME', peek: true })
    ]);
    if (tabCheck?.isWorkerTab) return false;
    const resume = consumed?.resume;
    if (!resume || !resume.inlineMessage) return false;

    if (resume.sourceUrl && typeof window !== 'undefined' && window.location && window.location.href === resume.sourceUrl && !/\/new(?:$|\?)/i.test(window.location.href)) {
      remoteTraceClaude('Still on source chat URL after switch; navigating to claude.ai/new to stage context...');
      window.location.replace('https://claude.ai/new');
      return false;
    }

    const editorSelectors = [
      'div.ProseMirror[contenteditable="true"]',
      'fieldset div[contenteditable="true"]',
      'div[contenteditable="true"]',
      'div[role="textbox"]',
      'textarea'
    ];
    const initialEd = await waitForElement(editorSelectors, 15000, 40);
    if (!initialEd) {
      remoteTraceClaude('Personal resume failed: chat editor not found after 15s');
      globalThis.__agHandoffUI?.showToast?.('Backup account opened, but chat box did not load in time.', true);
      return false;
    }

    // Minimal settle so ProseMirror accepts paste immediately, then silent self-healing guard
    await sleep(80);
    const findLiveEditor = () => document.querySelector(editorSelectors.join(', ')) || initialEd;
    let editor = findLiveEditor();

    const hasUploadFailure = () => /one or more file uploads have failed|file upload.*failed|upload failed/i.test(String(document.body?.innerText || ''));
    const hasFeatureLoadError = () => /couldn['’]t load some features|reload the page to continue/i.test(String(document.body?.innerText || ''));
    const countComposerChips = (ed) => {
      try {
        const scope = ed?.closest?.('fieldset, form');
        if (!scope || typeof scope.querySelectorAll !== 'function') return 0;
        return Array.from(scope.querySelectorAll('[data-testid*="file-thumbnail" i], [data-testid*="pasted" i]'))
          .filter((el) => {
            const tag = String(el?.tagName || '').toUpperCase();
            return tag !== 'BUTTON' && el?.getAttribute?.('role') !== 'button';
          }).length;
      } catch {
        return 0;
      }
    };
    const baselineChipCount = countComposerChips(editor);

    const reloadOnceForFeatureError = async () => {
      if (resume.reloadAttempted === true) return false;
      await sendBg({
        type: 'STAGE_PERSONAL_CLAUDE_RESUME',
        resume: { ...resume, reloadAttempted: true }
      });
      remoteTraceClaude('Feature-load error on /new after switch; reloading once while preserving brief');
      if (typeof window !== 'undefined' && window.location && typeof window.location.reload === 'function') {
        window.location.reload();
      }
      return true;
    };

    if (hasFeatureLoadError() && await reloadOnceForFeatureError()) {
      return false;
    }

    let textToPaste = resume.inlineMessage;
    let uploadFellBackInline = false;
    if (resume.useAttachment && resume.attachmentText) {
      const attachRes = await sendBg({
        type: 'EXECUTE_MAIN_WORLD_ATTACH',
        mode: 'file',
        preferFileInput: true,
        text: resume.attachmentText,
        filename: resume.attachmentFilename || 'claude-context-brief.md'
      });
      remoteTraceClaude(`Personal resume attach result: ${JSON.stringify(attachRes)}`);
      await sleep(700);
      if (!attachRes?.ok || hasUploadFailure()) {
        uploadFellBackInline = true;
        textToPaste = resume.resumePrompt || resume.attachmentText || resume.inlineMessage;
        remoteTraceClaude('Personal resume upload failed; falling back to inline paste of full brief');
      }
    }

    const readEdLen = (ed) => String(ed?.innerText || ed?.value || ed?.textContent || '').replace(/[\u200B-\u200D\uFEFF]/g, '').trim().length;
    const minExpectedLen = Math.min(12, String(textToPaste || '').trim().length);
    const hasContextInComposer = (ed) => (readEdLen(ed) >= minExpectedLen) || (!hasUploadFailure() && countComposerChips(ed) > baselineChipCount);
    const injectOnce = async () => {
      editor = findLiveEditor();
      const mainRes = await sendBg({
        type: 'EXECUTE_MAIN_WORLD_ATTACH',
        mode: 'inline_paste',
        text: textToPaste
      });
      const liveAfterMain = findLiveEditor();
      const afterMainLen = readEdLen(liveAfterMain);
      if (!mainRes?.ok || (afterMainLen < minExpectedLen && countComposerChips(liveAfterMain) <= baselineChipCount)) {
        await injectTextIntoEditor(liveAfterMain, textToPaste);
      }
      return mainRes;
    };

    let userInteracted = false;
    const onUserAct = (ev) => { if (ev && ev.isTrusted === true) userInteracted = true; };
    try {
      if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
        document.addEventListener('keydown', onUserAct, true);
        document.addEventListener('input', onUserAct, true);
      }
    } catch {}

    let firstMainRes = null;
    let survived = false;
    let finalLen = 0;
    let repasteCount = 0;
    let toastAnnounced = false;
    const maxAttempts = 4;
    const watchChecks = 5; // 1.0s silent guard (200ms steps) with instant reset on any wipe

    const announceToastOnce = () => {
      if (toastAnnounced) return;
      toastAnnounced = true;
      if (typeof editor.focus === 'function') {
        try { editor.focus(); } catch {}
      }
      if (hasFeatureLoadError() && resume.reloadAttempted === true) {
        globalThis.__agHandoffUI?.showToast?.(
          'Claude reported a feature-load error — context pasted here. Reload once more if needed.',
          true
        );
      } else if (uploadFellBackInline) {
        globalThis.__agHandoffUI?.showToast?.(
          `Upload failed, so full context was pasted into ${resume.switchedTo || 'backup account'} — press Enter to send.`
        );
      } else {
        globalThis.__agHandoffUI?.showToast?.(
          `Context ready in ${resume.switchedTo || 'backup account'} — press Enter to send.`
        );
      }
    };

    const syncOrgMatchesOld = () => {
      if (!resume.beforeOrgId) return false;
      const cur = readLastActiveOrgCookie();
      return Boolean(!cur || cur === resume.beforeOrgId);
    };

    try {
      // Initial paste immediately for instant perceived speed
      firstMainRes = await injectOnce();
      repasteCount = 1;
      editor = findLiveEditor();
      finalLen = readEdLen(editor);
      if (hasContextInComposer(editor) && !syncOrgMatchesOld() && !hasFeatureLoadError()) {
        survived = true;
        announceToastOnce();
      }

      for (let check = 1; check <= watchChecks; check++) {
        await sleep(200);
        if (userInteracted) {
          survived = true;
          break;
        }
        const curHref = (typeof window !== 'undefined' && window.location && window.location.href) || '';
        if (curHref && !/\/new(?:$|\?)/i.test(curHref)) {
          survived = true;
          break;
        }
        if (hasFeatureLoadError() && !userInteracted && await reloadOnceForFeatureError()) {
          return false;
        }

        editor = findLiveEditor();
        finalLen = readEdLen(editor);
        if (hasContextInComposer(editor)) {
          survived = true;
          if (!syncOrgMatchesOld()) announceToastOnce();
          continue;
        }

        // Composer was wiped empty! Auto-repaste and give a fresh stability window
        survived = false;
        if (repasteCount < maxAttempts) {
          repasteCount++;
          remoteTraceClaude(`Personal resume wiped on check ${check} (len=${finalLen}); repaste #${repasteCount}`);
          await injectOnce();
          check = Math.min(check, 2); // Ensure at least 3 fresh checks after repaste
        } else {
          break;
        }
      }

      if (!userInteracted) {
        editor = findLiveEditor();
        finalLen = readEdLen(editor);
        survived = hasContextInComposer(editor);
      }
    } finally {
      try {
        if (typeof document !== 'undefined' && typeof document.removeEventListener === 'function') {
          document.removeEventListener('keydown', onUserAct, true);
          document.removeEventListener('input', onUserAct, true);
        }
      } catch {}
    }

    remoteTraceClaude(`Personal resume staged survived=${survived} len=${finalLen} chips=${countComposerChips(editor)}/${baselineChipCount} pastes=${repasteCount} uploadFallback=${uploadFellBackInline} (main=${JSON.stringify(firstMainRes)})`);
    if (!survived) {
      try {
        if (navigator?.clipboard?.writeText && (resume.resumePrompt || textToPaste)) {
          await navigator.clipboard.writeText(resume.resumePrompt || textToPaste);
        }
      } catch {}
      globalThis.__agHandoffUI?.showToast?.(
        'Could not paste context into Claude — brief copied to clipboard. Press Ctrl+V.',
        true
      );
      return false;
    }

    await sendBg({ type: 'CONSUME_PERSONAL_CLAUDE_RESUME', clearOnly: true });
    if (typeof editor.focus === 'function') {
      try { editor.focus(); } catch {}
    }

    if (hasFeatureLoadError() && resume.reloadAttempted === true) {
      globalThis.__agHandoffUI?.showToast?.(
        'Claude reported a feature-load error — context pasted here. Reload once more if needed.',
        true
      );
      return true;
    }

    let landedSameAccount = false;
    if (resume.beforeOrgId) {
      let currentOrgId = readLastActiveOrgCookie();
      if (!currentOrgId && typeof fetch === 'function') {
        try {
          const orgRes = await Promise.race([
            fetch('/api/organizations', { credentials: 'include' }),
            sleep(500).then(() => null)
          ]);
          if (orgRes && orgRes.ok) {
            const orgs = await orgRes.json();
            const chatOrg = Array.isArray(orgs)
              ? (orgs.find(o => Array.isArray(o?.capabilities) && o.capabilities.includes('chat')) || orgs[0])
              : null;
            currentOrgId = chatOrg?.uuid || null;
          }
        } catch {}
      }
      if (currentOrgId && currentOrgId === resume.beforeOrgId) {
        landedSameAccount = true;
        remoteTraceClaude(`Personal resume warning: /new stayed on same orgId=${currentOrgId}`);
      }
    }

    if (resume.autoSend === true && !landedSameAccount) {
      await clickSendButton(editor);
      await sleep(60);

      const remainingTxt = (editor.innerText || editor.value || '').replace(/[\u200B-\u200D\uFEFF]/g, '').trim();
      if (remainingTxt.length > 0 && !document.querySelector('button[aria-label*="Stop" i], button[data-testid*="stop" i]')) {
        await sendBg({ type: 'EXECUTE_MAIN_WORLD_ATTACH', mode: 'click_send' });
      }

      globalThis.__agHandoffUI?.showToast?.(
        `Resumed cleanly in ${resume.switchedTo || 'backup account'}!`
      );
    } else if (landedSameAccount) {
      globalThis.__agHandoffUI?.showToast?.(
        'Warning: Claude stayed on the same account — context pasted here. Please check ClaudeSwitch logins.',
        true
      );
    } else if (uploadFellBackInline) {
      if (!toastAnnounced) {
        globalThis.__agHandoffUI?.showToast?.(
          `Upload failed, so full context was pasted into ${resume.switchedTo || 'backup account'} — press Enter to send.`
        );
      }
    } else if (!toastAnnounced) {
      globalThis.__agHandoffUI?.showToast?.(
        `Context ready in ${resume.switchedTo || 'backup account'} — press Enter to send.`
      );
    }
    return true;
  } catch (err) {
    remoteTraceClaude(`Personal resume error: ${err?.message || err}`);
    return false;
  } finally {
    _personalResumeInFlight = false;
  }
}

if (typeof document !== 'undefined' && globalThis.__agHandoffUI) {
  const continuityOpts = {
    provider: 'claude',
    extractTranscriptFn: extractClaudeConversationTranscript,
    onContinueInNextAccount: triggerPersonalClaudeAccountContinuation,
    detectLimitFn: detectClaudeRateOrLengthError
  };
  if (typeof globalThis.__agHandoffUI.ensureReverseHandoffWidgetMounted === 'function') {
    globalThis.__agHandoffUI.ensureReverseHandoffWidgetMounted(continuityOpts);
  } else if (document.body && typeof document.body.appendChild === 'function') {
    setTimeout(() => {
      globalThis.__agHandoffUI.mountReverseHandoffWidget(continuityOpts);
    }, 800);
  }
  void checkAndApplyPersonalClaudeResume();
  if (typeof setTimeout === 'function' && typeof window !== 'undefined' && /\/new(?:$|\?)/i.test(window.location?.href || '')) {
    setTimeout(() => { void checkAndApplyPersonalClaudeResume(); }, 1800);
  }
}

if (typeof document !== 'undefined' && typeof chrome !== 'undefined' && chrome.runtime && typeof chrome.runtime.sendMessage === 'function') {
  setTimeout(() => reportClaudeQuota(true), 2500);
  setInterval(() => reportClaudeQuota(false), 45000);
}
