// AI Brain — Autonomous Dual-Provider Bridge Background Service Worker
const BRAIN_API_BASE = 'http://127.0.0.1:4100';
var lanes = {
  claude: { busy: false, cooldownUntil: 0, activeConsultId: null },
  gemini: { busy: false, cooldownUntil: 0, activeConsultId: null }
};
let pollingInterval = null;
let autoEnabled = true;
let userModelPreference = 'auto';
let isolateTabs = true;
let pauseWhenUserActive = true;
let workerWindowId = null;
var workerTabIds = { claude: null, gemini: null };
const attemptCounts = new Map();

function saveWorkerState() {
  try {
    chrome.storage.local.set({ workerWindowId, workerTabIds, isolateTabs, pauseWhenUserActive });
  } catch {}
}

if (chrome.tabs && chrome.tabs.onRemoved && typeof chrome.tabs.onRemoved.addListener === 'function') {
  chrome.tabs.onRemoved.addListener((tabId) => {
    let dirty = false;
    for (const p of ['claude', 'gemini']) {
      if (workerTabIds[p] === tabId) {
        workerTabIds[p] = null;
        dirty = true;
      }
    }
    if (dirty) saveWorkerState();
  });
}

if (chrome.windows && chrome.windows.onRemoved && typeof chrome.windows.onRemoved.addListener === 'function') {
  chrome.windows.onRemoved.addListener((winId) => {
    if (workerWindowId === winId) {
      workerWindowId = null;
      workerTabIds = { claude: null, gemini: null };
      saveWorkerState();
    }
  });
}

function normalizeProvider(p) {
  return String(p || 'claude').toLowerCase() === 'gemini' ? 'gemini' : 'claude';
}

function classifyTabAuthOrCaptchaUrl(rawUrl = '') {
  const u = String(rawUrl || '').toLowerCase();
  if (!u) return null;
  if (u.includes('google.com/sorry') || u.includes('/sorry/index') || u.includes('recaptcha') || u.includes('arkoselabs') || u.includes('challenges.cloudflare.com')) {
    return {
      errorClass: 'captcha_gated',
      deadThread: true,
      error: `CAPTCHA_GATED: Provider tab hit verification gate (${rawUrl}). Solve it manually in Chrome; BK will not auto-bypass.`
    };
  }
  if (u.includes('accounts.google.com') || u.includes('claude.ai/login') || u.includes('consent.google.com')) {
    return {
      errorClass: 'auth_required',
      deadThread: true,
      error: `AUTH_REQUIRED: Provider tab redirected to sign-in/consent (${rawUrl}). Sign in manually in Chrome.`
    };
  }
  return null;
}

function isSmokeTestConsultation(consultation = {}) {
  if (!consultation || consultation.persist || consultation.sessionKey || consultation.taskId) return false;
  const text = `${consultation.title || ''}\n${consultation.question || ''}`.trim();
  return /^\s*(?:reply\s+with\s+)?(?:claude_ok|gemini_ok|ping|pong|smoke\s*test)\b/i.test(text);
}

function isLaneReady(provider) {
  const norm = normalizeProvider(provider);
  const lane = lanes[norm];
  if (!lane || lane.busy) return false;
  if (lane.cooldownUntil && Date.now() < lane.cooldownUntil) return false;
  if (lane.cooldownUntil && Date.now() >= lane.cooldownUntil) {
    lane.cooldownUntil = 0;
  }
  return true;
}

function markLaneCooldown(provider, durationMs = 60000) {
  const norm = normalizeProvider(provider);
  const lane = lanes[norm];
  if (lane) {
    lane.cooldownUntil = Date.now() + Math.max(5000, Number(durationMs) || 60000);
  }
  updateGlobalBadge();
}

function anyLaneBusy() {
  return lanes.claude.busy || lanes.gemini.busy;
}

function updateGlobalBadge() {
  if (!autoEnabled) {
    updateBadge('OFF', '#6b7280');
    return;
  }
  if (anyLaneBusy()) {
    updateBadge('BUSY', '#f59e0b');
    return;
  }
  updateModelBadge(userModelPreference);
}

console.log('[AI Brain Bridge] Background service worker initialized.');

function remoteBgTrace(msg) {
  try {
    console.log(`[AI Brain Bridge] ${msg}`);
    fetch(`${BRAIN_API_BASE}/api/log`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ msg: `[BG] ${msg}` })
    }).catch(() => {});
  } catch {}
}

function sendTabMessageSafe(tabId, msg, timeoutMs = 2000) {
  return new Promise((resolve) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (!settled) { settled = true; resolve(null); }
    }, timeoutMs);
    try {
      chrome.tabs.sendMessage(tabId, msg, (res) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (chrome.runtime.lastError) return resolve(null);
        resolve(res || null);
      });
    } catch {
      if (!settled) { settled = true; clearTimeout(timer); resolve(null); }
    }
  });
}

// Safe HTTP helper: NEVER throws uncaught errors
async function safeFetchJson(url, options = {}) {
  try {
    const res = await fetch(url, options);
    if (!res || !res.ok) return null;
    return await res.json();
  } catch (err) {
    return null;
  }
}

async function fetchDaemonJson(apiPath, options = {}, timeoutMs = 15000) {
  const bases = [BRAIN_API_BASE, 'http://localhost:4100'];
  let lastNetworkErr = null;
  for (const base of bases) {
    const ctrl = typeof AbortController === 'function' ? new AbortController() : null;
    const timer = ctrl && typeof setTimeout === 'function' ? setTimeout(() => ctrl.abort(), timeoutMs) : null;
    try {
      const res = await fetch(`${base}${apiPath}`, { ...options, ...(ctrl ? { signal: ctrl.signal } : {}) });
      if (timer) clearTimeout(timer);
      if (!res) continue;
      let parsed = null;
      let rawText = '';
      if (typeof res.text === 'function') {
        rawText = await res.text();
        try { parsed = rawText ? JSON.parse(rawText) : null; } catch {}
      } else if (typeof res.json === 'function') {
        try { parsed = await res.json(); } catch {}
      }
      if (!res.ok) {
        return {
          ok: false,
          status: res.status,
          error: (parsed && (parsed.error || parsed.message)) || rawText.slice(0, 200) || `Daemon HTTP ${res.status}`
        };
      }
      return parsed || { ok: false, error: 'Daemon returned empty JSON body' };
    } catch (err) {
      if (timer) clearTimeout(timer);
      lastNetworkErr = err;
    }
  }
  const msg = lastNetworkErr?.name === 'AbortError'
    ? 'Daemon request timed out on port 4100'
    : `Daemon unreachable on port 4100 (${lastNetworkErr?.message || 'network error'})`;
  return { ok: false, error: msg };
}

async function sendTrustedInputViaDebugger(tabId, opts = {}) {
  if (!chrome.debugger || typeof chrome.debugger.attach !== 'function') {
    return { ok: false, error: 'debugger_api_unavailable' };
  }
  const target = { tabId };
  const cmd = (method, params = {}) => chrome.debugger.sendCommand(target, method, params);
  let attachedByUs = false;
  try {
    try {
      await chrome.debugger.attach(target, '1.3');
      attachedByUs = true;
    } catch (attachErr) {
      if (!/already attached/i.test(String(attachErr?.message || ''))) {
        return { ok: false, error: `debugger_attach_failed: ${attachErr?.message || attachErr}` };
      }
    }
    await cmd('Emulation.setFocusEmulationEnabled', { enabled: true }).catch(() => {});
    await new Promise(r => setTimeout(r, 80));

    const x = Number(opts.x);
    const y = Number(opts.y);
    if (Number.isFinite(x) && Number.isFinite(y) && x > 0 && y > 0) {
      await cmd('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y, button: 'none', clickCount: 0 });
      await cmd('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', buttons: 1, clickCount: 1 });
      await cmd('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', buttons: 0, clickCount: 1 });
      await new Promise(r => setTimeout(r, opts.clickOnly ? 320 : 420));
    }

    if (opts.clickOnly) {
      return { ok: true, method: 'cdp_click_only' };
    }

    const checkCleared = async () => {
      if (!chrome.scripting?.executeScript) return false;
      try {
        const res = await chrome.scripting.executeScript({
          target,
          world: 'MAIN',
          func: () => {
            const stopVisible = Array.from(document.querySelectorAll('button[aria-label*="Stop" i], button[data-testid*="stop" i], button[data-test-id*="stop" i], [data-is-streaming="true"]'))
              .some(el => {
                const st = window.getComputedStyle(el);
                const r = el.getBoundingClientRect();
                return st.display !== 'none' && st.visibility !== 'hidden' && r.width > 0 && r.height > 0;
              });
            if (stopVisible) return true;
            const ed = document.querySelector('div.ProseMirror[contenteditable="true"], rich-textarea .ql-editor, .ql-editor[contenteditable="true"], [contenteditable="true"][role="textbox"], div[contenteditable="true"]');
            const txt = (ed?.innerText || ed?.value || '').replace(/[\u200B-\u200D\uFEFF]/g, '').trim();
            return txt.length === 0;
          }
        });
        return Boolean(res?.[0]?.result);
      } catch {
        return false;
      }
    };

    if (await checkCleared()) {
      return { ok: true, method: 'cdp_mouse_click' };
    }

    const ex = Number(opts.editorX);
    const ey = Number(opts.editorY);
    if (Number.isFinite(ex) && Number.isFinite(ey) && ex > 0 && ey > 0) {
      await cmd('Input.dispatchMouseEvent', { type: 'mouseMoved', x: ex, y: ey, button: 'none', clickCount: 0 });
      await cmd('Input.dispatchMouseEvent', { type: 'mousePressed', x: ex, y: ey, button: 'left', buttons: 1, clickCount: 1 });
      await cmd('Input.dispatchMouseEvent', { type: 'mouseReleased', x: ex, y: ey, button: 'left', buttons: 0, clickCount: 1 });
      await new Promise(r => setTimeout(r, 80));
    }
    await cmd('Input.dispatchKeyEvent', {
      type: 'rawKeyDown',
      key: 'Enter',
      code: 'Enter',
      windowsVirtualKeyCode: 13,
      nativeVirtualKeyCode: 13
    });
    await cmd('Input.dispatchKeyEvent', {
      type: 'char',
      text: '\r',
      unmodifiedText: '\r',
      key: 'Enter',
      code: 'Enter',
      windowsVirtualKeyCode: 13,
      nativeVirtualKeyCode: 13
    });
    await cmd('Input.dispatchKeyEvent', {
      type: 'keyUp',
      key: 'Enter',
      code: 'Enter',
      windowsVirtualKeyCode: 13,
      nativeVirtualKeyCode: 13
    });
    await new Promise(r => setTimeout(r, 420));
    const clearedAfterKey = await checkCleared();
    return { ok: clearedAfterKey, method: clearedAfterKey ? 'cdp_enter_key' : 'cdp_unsubmitted' };
  } catch (err) {
    return { ok: false, error: err?.message || String(err) };
  } finally {
    try { await cmd('Emulation.setFocusEmulationEnabled', { enabled: false }); } catch {}
    if (attachedByUs) {
      try { await chrome.debugger.detach(target); } catch {}
    }
  }
}

// Update model badge text on extension icon
function updateModelBadge(pref) {
  const badgeMap = {
    'auto': { text: 'AUTO', color: '#10b981' },
    'extra': { text: 'EXT', color: '#10b981' },
    'high': { text: 'HI', color: '#06b6d4' },
    'medium': { text: 'MED', color: '#3b82f6' },
    'low': { text: 'LOW', color: '#f59e0b' },
    'max': { text: 'MAX', color: '#ef4444' }
  };
  const b = badgeMap[pref] || badgeMap['auto'];
  updateBadge(b.text, b.color);
}

// Update extension icon badge
function updateBadge(text, color = '#10b981') {
  try {
    chrome.action.setBadgeText({ text });
    chrome.action.setBadgeBackgroundColor({ color });
  } catch {}
}

// Initialize state from storage
chrome.storage.local.get(
  ['autoEnabled', 'stats', 'userModelPreference', 'isolateTabs', 'pauseWhenUserActive', 'workerWindowId', 'workerTabIds'],
  (result) => {
    if (!result) return;
    if (result.autoEnabled !== undefined) {
      autoEnabled = result.autoEnabled;
    }
    if (result.isolateTabs !== undefined) {
      isolateTabs = !!result.isolateTabs;
    }
    if (result.pauseWhenUserActive !== undefined) {
      pauseWhenUserActive = !!result.pauseWhenUserActive;
    }
    if (result.workerWindowId != null) {
      workerWindowId = result.workerWindowId;
    }
    if (result.workerTabIds && typeof result.workerTabIds === 'object') {
      workerTabIds = {
        claude: result.workerTabIds.claude || null,
        gemini: result.workerTabIds.gemini || null
      };
    }
    if (result.userModelPreference) {
      userModelPreference = result.userModelPreference;
    } else {
      userModelPreference = 'auto';
      chrome.storage.local.set({ userModelPreference: 'auto' });
    }
    updateModelBadge(userModelPreference);
  }
);

// React to user model preference changes
chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'local' && changes.userModelPreference) {
    userModelPreference = changes.userModelPreference.newValue;
    updateModelBadge(userModelPreference);
  }
});

// Alarm for reliable background wakeups (every 6s)
chrome.alarms.create('checkBrainPoll', { periodInMinutes: 0.1 });
chrome.alarms.create('checkHotReload', { periodInMinutes: 0.05 }); // Hot reload check (every 3s)
chrome.alarms.create('checkQuotaSync', { periodInMinutes: 1 });

function parseSwUsagePct(w) {
  if (!w || typeof w !== 'object') return null;
  const raw = w.utilization ?? w.pct ?? w.percent;
  if (typeof raw !== 'number' || Number.isNaN(raw)) return null;
  const scaled = raw <= 1 ? raw * 100 : raw;
  return Math.max(0, Math.min(100, Math.round(scaled * 100) / 100));
}

function parseSwResetMs(w) {
  if (!w || typeof w !== 'object') return null;
  const r = w.resets_at ?? w.resetsAt ?? w.resetAt ?? w.resetMs;
  if (r == null) return null;
  if (typeof r === 'number') return r > 1e12 ? r : r * 1000;
  const ts = Date.parse(String(r));
  return Number.isNaN(ts) ? null : ts;
}

async function syncClaudeQuotaDirectlyFromWorker() {
  try {
    const orgRes = await fetch('https://claude.ai/api/organizations', { credentials: 'include' });
    if (!orgRes || !orgRes.ok) return null;
    const orgs = await orgRes.json();
    if (!Array.isArray(orgs) || orgs.length === 0) return null;

    const sortedOrgs = [...orgs].sort((a, b) => {
      const aChat = Array.isArray(a?.capabilities) && a.capabilities.includes('chat') ? 0 : 1;
      const bChat = Array.isArray(b?.capabilities) && b.capabilities.includes('chat') ? 0 : 1;
      return aChat - bChat;
    });

    for (const org of sortedOrgs) {
      if (!org || !org.uuid) continue;
      const usageRes = await fetch(`https://claude.ai/api/organizations/${org.uuid}/usage`, { credentials: 'include' });
      if (!usageRes || !usageRes.ok) continue;
      const usage = await usageRes.json();
      const fiveHour = usage?.five_hour || usage?.windows?.['5h'] || usage?.windows?.['5_hour'] || null;
      const sevenDay = usage?.seven_day || usage?.windows?.['7d'] || usage?.windows?.['7_day'] || null;
      const hasBuckets = Boolean(usage && typeof usage === 'object' && ('five_hour' in usage || 'seven_day' in usage || 'windows' in usage));

      const sessionPct = parseSwUsagePct(fiveHour) ?? (hasBuckets && fiveHour === null ? 0 : null);
      const weeklyPct = parseSwUsagePct(sevenDay) ?? (hasBuckets && sevenDay === null ? 0 : null);

      const quota = {
        sessionPct,
        weeklyPct,
        sessionResetMs: parseSwResetMs(fiveHour),
        weeklyResetMs: parseSwResetMs(sevenDay),
        source: 'sw_direct',
        ...(sessionPct == null && weeklyPct == null ? { debugKeys: Object.keys(usage || {}) } : {})
      };
      await fetch(`${BRAIN_API_BASE}/api/quota`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ provider: 'claude', quota })
      }).catch(() => {});
      return quota;
    }
    return null;
  } catch {
    return null;
  }
}

async function syncLiveQuotaTelemetry() {
  let claudeTabReported = false;
  for (const norm of ['claude', 'gemini']) {
    try {
      const cfg = PROVIDER_CONFIG[norm];
      if (!cfg) continue;
      const tabs = await withTimeout(chrome.tabs.query({ url: cfg.urlMatch }), 2500, 'tabs.query(quota)').catch(() => []);
      const ownedId = workerTabIds[norm];
      let reported = false;
      for (const t of (tabs || [])) {
        if (!t || t.id == null || t.discarded) continue;
        const resp = await sendTabMessageSafe(t.id, { type: 'COLLECT_QUOTA' }, 1800);
        if (resp && resp.ok && resp.quota) {
          reported = true;
          if (norm === 'claude') claudeTabReported = true;
          break;
        }
      }
      if (!reported && ownedId != null) {
        const ownedAlive = await sendTabMessageSafe(ownedId, { type: 'PING' }, 800);
        if (!ownedAlive || !ownedAlive.alive) {
          chrome.tabs.reload(ownedId, () => { void (chrome.runtime && chrome.runtime.lastError); });
        }
      }
    } catch {}
  }
  if (!claudeTabReported) {
    await syncClaudeQuotaDirectlyFromWorker();
  }
}

chrome.alarms.onAlarm.addListener(async (alarm) => {
  if (alarm.name === 'checkBrainPoll') {
    connectWebSocket();
    pollBrain();
  } else if (alarm.name === 'checkHotReload') {
    const res = await safeFetchJson(`${BRAIN_API_BASE}/api/reload-check`);
    if (res && res.reload) {
      console.log('[AI Brain Bridge] Hot reload triggered by server! Reloading extension...');
      chrome.runtime.reload();
    }
  } else if (alarm.name === 'checkQuotaSync') {
    void syncLiveQuotaTelemetry();
  }
});

// Wake lock port listener from content.js (keeps SW awake while Claude tab is open)
chrome.runtime.onConnect.addListener((port) => {
  if (port.name === 'claude_wake_port') {
    connectWebSocket();
  }
});
let _reinjectInProgress = false;

async function reinjectOpenTabs() {
  if (_reinjectInProgress) return;
  _reinjectInProgress = true;
  try {
    for (const [provider, cfg] of Object.entries(PROVIDER_CONFIG)) {
      let tabs = [];
      try {
        tabs = await chrome.tabs.query({ url: cfg.urlMatch });
      } catch {
        tabs = [];
      }
      for (const tab of (tabs || [])) {
        if (!tab || tab.id == null || tab.discarded || tab.incognito) continue;

        const pingRes = await sendTabMessageSafe(tab.id, { type: 'MOUNT_HANDOFF_PILL' }, 900);
        if (pingRes && pingRes.ok) continue;

        // Tab was open before extension reload; re-inject idempotent handoff UI + script without discarding user input
        if (chrome.scripting && typeof chrome.scripting.executeScript === 'function') {
          try {
            await chrome.scripting.executeScript({ target: { tabId: tab.id }, files: ['handoff-ui.js'] });
          } catch {}
          let scriptInjected = false;
          try {
            await chrome.scripting.executeScript({ target: { tabId: tab.id }, files: [cfg.scriptFile] });
            scriptInjected = true;
          } catch {}
          if (!scriptInjected) {
            try {
              await chrome.scripting.executeScript({
                target: { tabId: tab.id },
                func: (prov) => {
                  const ui = globalThis.__agHandoffUI;
                  if (ui && typeof ui.ensureReverseHandoffWidgetMounted === 'function') {
                    const fn = prov === 'claude'
                      ? globalThis.extractClaudeConversationTranscript
                      : globalThis.extractGeminiConversationTranscript;
                    ui.ensureReverseHandoffWidgetMounted({ provider: prov, extractTranscriptFn: fn });
                  }
                },
                args: [provider]
              });
            } catch {}
          }
        }
      }
    }
  } finally {
    _reinjectInProgress = false;
  }
}

chrome.runtime.onStartup.addListener(() => {
  connectWebSocket();
  void syncLiveQuotaTelemetry();
  void reinjectOpenTabs();
});
chrome.runtime.onInstalled.addListener(() => {
  connectWebSocket();
  void syncLiveQuotaTelemetry();
  void reinjectOpenTabs();
});
if (typeof setTimeout === 'function' && typeof chrome !== 'undefined' && chrome.tabs && typeof chrome.tabs.query === 'function') {
  setTimeout(() => { void reinjectOpenTabs(); }, 1200);
}

// =========================================================================
// Real-Time WebSocket Push Channel (Sub-Millisecond Transit & Keep-Alive)
// =========================================================================
let ws = null;
let wsReconnectTimeout = null;

function connectWebSocket() {
  if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) {
    return;
  }

  try {
    ws = new WebSocket('ws://127.0.0.1:4100/ws');

    ws.onopen = () => {
      console.log('[AI Brain Bridge] WebSocket push channel active on ws://127.0.0.1:4100/ws');
      updateModelBadge(userModelPreference);
      void syncLiveQuotaTelemetry();
    };

    ws.onmessage = async (event) => {
      try {
        const msg = JSON.parse(event.data);

        // Heartbeat ping: replying with pong resets Chrome 116+ SW 30s idle timer!
        if (msg.type === 'ping') {
          if (ws && ws.readyState === WebSocket.OPEN) {
            ws.send(JSON.stringify({ type: 'pong' }));
          }
          return;
        }

        // Instant push: new consultation received from Antigravity in <1ms!
        if (msg.type === 'job' && msg.consultation) {
          const jobProvider = normalizeProvider(msg.consultation.provider);
          console.log(`[AI Brain Bridge] Instant WebSocket push received [${jobProvider}]: ${msg.consultation.id} (${msg.consultation.title})`);
          if (ws && ws.readyState === WebSocket.OPEN) {
            ws.send(JSON.stringify({ type: 'ack', id: msg.consultation.id }));
          }
          if (autoEnabled && isLaneReady(jobProvider)) {
            const userBusy = await isUserBusyInPersonalTab(jobProvider);
            if (userBusy.busy) {
              remoteBgTrace(`[${jobProvider}] Yielding push ${msg.consultation.id}: user active in personal tab (${userBusy.reason})`);
              updateBadge('USER', '#64748b');
            } else {
              void handleConsultation(msg.consultation);
            }
          }
        }

        // Draft-only injection into an already-open personal provider tab (never creates a new chat or submits)
        if (msg.type === 'inject_draft' && msg.requestId) {
          void (async () => {
            const res = await injectDraftIntoPersonalTab({
              provider: msg.provider || 'gemini',
              text: String(msg.text || '')
            }).catch((err) => ({ ok: false, error: err?.message || String(err), sent: false }));
            const reply = { type: 'draft_result', requestId: msg.requestId, sent: false, ...res };
            if (ws && ws.readyState === WebSocket.OPEN) {
              try { ws.send(JSON.stringify(reply)); } catch {}
            }
            fetch(`${BRAIN_API_BASE}/api/draft-result`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify(reply)
            }).catch(() => {});
          })();
        }
      } catch (err) {
        console.warn('[AI Brain Bridge] WS message parse error:', err);
      }
    };

    ws.onclose = () => {
      ws = null;
      if (!wsReconnectTimeout) {
        wsReconnectTimeout = setTimeout(() => {
          wsReconnectTimeout = null;
          connectWebSocket();
        }, 1000);
      }
    };

    ws.onerror = () => {
      try { ws.close(); } catch {}
    };
  } catch (e) {
    console.warn('[AI Brain Bridge] WebSocket connection attempt error:', e);
  }
}
connectWebSocket();

// Backoff fallback polling loop (1000ms; WebSocket push already dispatches in <1ms)
function startPolling() {
  if (pollingInterval) clearInterval(pollingInterval);
  pollingInterval = setInterval(pollBrain, 1000);
}
startPolling();

// Check whether user is currently typing or generating in ANY personal (non-worker) tab for this provider
async function isUserBusyInPersonalTab(provider, idleGraceMs = 25000) {
  if (!pauseWhenUserActive) return { busy: false };
  const cfg = PROVIDER_CONFIG[normalizeProvider(provider)];
  if (!cfg) return { busy: false };

  let tabs = [];
  try {
    tabs = await withTimeout(chrome.tabs.query({ url: cfg.urlMatch }), 2500, 'tabs.query(user)') || [];
  } catch {
    return { busy: false };
  }

  const ownedId = workerTabIds[normalizeProvider(provider)];
  for (const t of tabs) {
    if (!t || t.id == null) continue;
    if (t.id === ownedId) continue;
    if (workerWindowId != null && t.windowId === workerWindowId) continue;
    const act = await sendTabMessageSafe(t.id, { type: 'GET_USER_ACTIVITY' }, 350);
    if (!act || act.isAiBusyHere) continue;
    if (act.isGenerating) {
      return { busy: true, reason: 'personal_tab_generating', tabId: t.id };
    }
    if (act.lastUserInputAt > 0 && (Date.now() - act.lastUserInputAt) < idleGraceMs) {
      return { busy: true, reason: 'personal_tab_typing', tabId: t.id };
    }
  }
  return { busy: false };
}

// Check AI Brain independently per ready provider lane (allows true parallel execution)
async function pollProviderLane(provider) {
  if (!autoEnabled || !isLaneReady(provider)) return;
  const data = await safeFetchJson(`${BRAIN_API_BASE}/api/pending?provider=${provider}`);
  if (!data || !data.pending || !data.consultation) return;
  const userBusy = await isUserBusyInPersonalTab(provider);
  if (userBusy.busy) {
    updateBadge('USER', '#64748b');
    return;
  }
  await handleConsultation(data.consultation);
}

async function pollBrain() {
  if (!autoEnabled) return;
  const jobs = [];
  if (isLaneReady('claude')) jobs.push(pollProviderLane('claude'));
  if (isLaneReady('gemini')) jobs.push(pollProviderLane('gemini'));
  if (jobs.length > 0) await Promise.all(jobs);
}

const PROVIDER_CONFIG = {
  claude: {
    urlMatch: '*://claude.ai/*',
    newUrl: 'https://claude.ai/new',
    incognitoUrl: 'https://claude.ai/new?incognito=true',
    baseUrl: 'https://claude.ai/',
    scriptFile: 'content.js',
    agentName: 'claude_chrome_extension',
    isNewUrl: (url) => !!url && (/\/new(?:\?|$)/i.test(url) || url.includes('/incognito')),
    isIncognitoUrl: (url) => !!url && /[?&]incognito(?:=|$)/i.test(url)
  },
  gemini: {
    urlMatch: '*://gemini.google.com/*',
    newUrl: 'https://gemini.google.com/app',
    baseUrl: 'https://gemini.google.com/app',
    scriptFile: 'gemini-content.js',
    agentName: 'gemini_chrome_extension',
    isNewUrl: (url) => !!url && /gemini\.google\.com(?:\/u\/\d+)?\/app\/?(?:\?.*)?$/i.test(url)
  }
};

// Handle an incoming consultation independently on its provider lane (Claude or Gemini Neon)
async function handleConsultation(consultation) {
  const provider = normalizeProvider(consultation.provider);
  const lane = lanes[provider];
  if (lane.busy) return;
  lane.busy = true;
  lane.activeConsultId = consultation.id;
  updateGlobalBadge();
  const cfg = PROVIDER_CONFIG[provider];
  console.log(`[AI Brain Bridge] Processing [${provider}] consultation: ${consultation.id} (${consultation.title})`);

  try {
    const claimRes = await safeFetchJson(`${BRAIN_API_BASE}/api/claim`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        consultationId: consultation.id,
        agentName: cfg.agentName
      })
    });

    if (!claimRes || !claimRes.success) {
      return;
    }

    const leaseToken = claimRes.leaseToken ?? claimRes.consultation?.lease_token ?? null;
    consultation.leaseToken = leaseToken;

    const isContinue = !!(consultation.continueChat || (consultation.contextSnapshot && consultation.contextSnapshot.continueChat));
    const isEphemeralConsult = Boolean(
      consultation.ephemeral
      || (consultation.contextSnapshot && consultation.contextSnapshot.ephemeral)
      || isSmokeTestConsultation(consultation)
    );
    const isSensitiveConsult = Boolean(
      consultation.sensitive
      || (consultation.contextSnapshot && consultation.contextSnapshot.sensitive)
    );
    const wantIncognito = Boolean(!isContinue && (isEphemeralConsult || isSensitiveConsult) && cfg.incognitoUrl);
    const targetChatUrl = consultation.chatUrl || (consultation.contextSnapshot && consultation.contextSnapshot.chatUrl) || null;
    remoteBgTrace(`[${provider}] Claimed ${consultation.id} (lease=${leaseToken}, continue=${isContinue}, incognito=${wantIncognito})`);

    const providerTab = await getOrOpenProviderTab(provider, !isContinue, targetChatUrl, wantIncognito);
    if (!providerTab || !providerTab.id) {
      remoteBgTrace(`[${provider}] No provider tab found or created`);
      updateBadge('WAIT', '#f59e0b');
      return;
    }
    remoteBgTrace(`[${provider}] Using tab ${providerTab.id} (${providerTab.url || 'loading'})`);

    const gateCheck = classifyTabAuthOrCaptchaUrl(providerTab.url || providerTab.pendingUrl || '');
    if (gateCheck) {
      remoteBgTrace(`[${provider}] Pre-flight gate detected: ${gateCheck.errorClass} (${providerTab.url})`);
      markLaneCooldown(provider, 120000);
      await safeFetchJson(`${BRAIN_API_BASE}/api/fail`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          consultationId: consultation.id,
          provider,
          reason: gateCheck.error,
          errorClass: gateCheck.errorClass,
          transientError: false,
          deadThread: true,
          chatUrl: providerTab.url || null
        })
      });
      return;
    }

    // Ping tab with 2s timeout to check if content script is active; if not, reload tab cleanly
    let pingRes = await sendTabMessageSafe(providerTab.id, { type: 'PING' }, 2000);
    let pingOk = !!(pingRes && pingRes.alive);

    if (!pingOk) {
      remoteBgTrace(`[${provider}] Content script not responding in tab ${providerTab.id}. Reloading tab...`);
      await chrome.tabs.reload(providerTab.id);
      await waitForTabComplete(providerTab.id);
      for (let p = 0; p < 15; p++) {
        const rePing = await sendTabMessageSafe(providerTab.id, { type: 'PING' }, 1500);
        if (rePing && rePing.alive) {
          pingOk = true;
          break;
        }
        await new Promise(r => setTimeout(r, 250));
      }
      remoteBgTrace(`[${provider}] Post-reload ping=${pingOk}`);
    }

    let effort;
    if (provider === 'gemini') {
      const rawEff = (consultation.thinkingLevel || consultation.reasoningEffort || 'medium').toLowerCase();
      effort = ['low', 'medium', 'high'].includes(rawEff) ? rawEff : 'medium';
      consultation.provider = 'gemini';
      consultation.reasoningEffort = effort;
      consultation.thinkingLevel = effort;
      consultation.modelPreference = consultation.modelPreference || 'Neon';
    } else {
      effort = ((userModelPreference && userModelPreference !== 'auto')
        ? userModelPreference
        : (consultation.reasoningEffort || 'low')).toLowerCase();
      consultation.provider = 'claude';
      consultation.reasoningEffort = effort;
      consultation.modelPreference = `Sonnet 5.5 ${effort.charAt(0).toUpperCase() + effort.slice(1)}`;
    }

    if (provider === 'gemini') {
      const lastActivityAt = Math.max(lane.lastDispatchAt || 0, lane.lastCompletedAt || 0);
      if (lastActivityAt > 0) {
        const gapSinceLastGemini = Date.now() - lastActivityAt;
        if (gapSinceLastGemini >= 0 && gapSinceLastGemini < 7500) {
          const paceWait = Math.min(7500, 7500 - gapSinceLastGemini);
          remoteBgTrace(`[gemini] Pacing ${paceWait}ms before dispatch to avoid burst rate limits`);
          await new Promise(r => setTimeout(r, paceWait));
        }
      }
      lane.lastDispatchAt = Date.now();
    }

    remoteBgTrace(`[${provider}] Dispatching to tab ${providerTab.id} (Model=${consultation.modelPreference}, Effort=${effort})`);
    let result = await dispatchToProviderTab(providerTab.id, consultation, cfg.scriptFile);
    if (provider === 'gemini' && !(result && /browser_send_failed|no_send_button/i.test(result.error || '')) && !(result && result.modelNotFound)) {
      lane.lastCompletedAt = Date.now();
    }
    remoteBgTrace(`[${provider}] Dispatch finished for ${consultation.id}: success=${!!(result && result.success)} error=${(result && result.error) || 'none'}`);

    // Recover cleanly from server-side transient errors & Gemini picker hydration misses.
    // Gemini: up to 3 retries (4 total attempts) with 5s->10s->20s->30s backoff, bounded by 320s overall deadline (inside 600s lease).
    // Fails fast (0 retries) on captcha_gated, auth_required, rate_limit, or invalid model options.
    const dispatchStartMs = Date.now();
    let serverRetries = 0;
    const isHydrationMiss = (res) => Boolean(
      provider === 'gemini' &&
      res &&
      res.modelNotFound &&
      /picker button not found/i.test(res.error || '')
    );
    const isRetryableTransient = (res) => Boolean(
      res &&
      !res.rotated &&
      !res.rateLimited &&
      res.errorClass !== 'captcha_gated' &&
      res.errorClass !== 'auth_required' &&
      !/browser_send_failed|no_send_button|safety timeout/i.test(res.error || '') &&
      (
        (res.transientError && !res.modelNotFound) ||
        isHydrationMiss(res)
      )
    );
    const noRetry = isSmokeTestConsultation(consultation)
      || consultation.retries === 0
      || (consultation.contextSnapshot && consultation.contextSnapshot.retries === 0);
    while (isRetryableTransient(result)) {
      const wasHydration = isHydrationMiss(result);
      const wasStall = /stream stalled/i.test(result.error || '');
      const allowedRetries = noRetry ? 0 : (wasHydration ? 1 : (provider === 'gemini' ? 3 : 1));
      if (serverRetries >= allowedRetries || (Date.now() - dispatchStartMs) > 320000) break;
      serverRetries++;
      const attemptId = `${consultation.id}:a${serverRetries}`;
      const existingUrl = result.chatUrl || targetChatUrl;
      const canRetryInPlace = Boolean(
        !wasHydration &&
        existingUrl &&
        !result.cleanedDeadChat &&
        (isContinue || (!isEphemeralConsult && !cfg.isNewUrl(existingUrl)))
      );
      const retryUrl = canRetryInPlace ? existingUrl : ((wantIncognito && cfg.incognitoUrl) ? cfg.incognitoUrl : cfg.newUrl);
      const backoffTable = [5000, 10000, 20000, 30000];
      const retryWaitMs = wasHydration ? 2500 : backoffTable[Math.min(serverRetries - 1, backoffTable.length - 1)];
      const stage = (wasStall || canRetryInPlace) ? 'after_submit' : 'before_submit';
      remoteBgTrace(`[${provider}] attempt=${serverRetries} stage=${stage} errClass=${result.errorClass || (wasHydration ? 'picker_hydration' : 'transient')} (${result.error}); waiting ${retryWaitMs}ms (inPlace=${canRetryInPlace}, ${retryUrl})`);
      await new Promise(r => setTimeout(r, retryWaitMs));
      if (providerTab.id != null && chrome.tabs && typeof chrome.tabs.update === 'function') {
        await chrome.tabs.update(providerTab.id, { url: retryUrl }).catch(() => {});
        await waitForTabComplete(providerTab.id);
        for (let p = 0; p < 15; p++) {
          const rePing = await sendTabMessageSafe(providerTab.id, { type: 'PING' }, 1500);
          if (rePing && rePing.alive) break;
          await new Promise(r => setTimeout(r, 250));
        }
      }
      if (provider === 'gemini') lane.lastDispatchAt = Date.now();
      result = await dispatchToProviderTab(
        providerTab.id,
        {
          ...consultation,
          attemptId,
          forceNewChat: !canRetryInPlace,
          continueChat: canRetryInPlace,
          retryInPlace: canRetryInPlace && !isContinue,
          chatUrl: canRetryInPlace ? retryUrl : undefined,
          retryAfterStall: wasStall,
          expectedPriorCount: typeof result.initialCount === 'number' ? result.initialCount : undefined
        },
        cfg.scriptFile
      );
      if (provider === 'gemini' && !(result && /browser_send_failed|no_send_button/i.test(result.error || '')) && !(result && result.modelNotFound)) {
        lane.lastCompletedAt = Date.now();
      }
      remoteBgTrace(`[${provider}] attempt=${serverRetries} finished for ${consultation.id}: success=${!!(result && result.success)} error=${(result && result.error) || 'none'}`);
    }

    let rotationCount = 0;
    const visitedLabels = new Set();
    while (result && result.rotated && rotationCount < 4) {
      if (provider === 'claude') {
        const userBusy = await isUserBusyInPersonalTab('claude', 45000);
        if (userBusy.busy) {
          remoteBgTrace(`[claude] Holding cookie rotation so personal Claude session stays undisturbed (${userBusy.reason})`);
          result = {
            error: `Yielded cookie rotation while personal Claude tab is active (${userBusy.reason})`,
            rateLimited: true,
            retryAfterMs: 30000,
            message: result.message || 'Yielded to active personal Claude session'
          };
          break;
        }
      }
      const nextLabel = String(result.switchedTo || result.label || '').trim();
      if (nextLabel && visitedLabels.has(nextLabel)) {
        result = {
          error: result.message || 'All Claude accounts exhausted (cycle detected)',
          rateLimited: true,
          allAccountsExhausted: true,
          retryAfterMs: 300000,
          message: result.message || 'All Claude accounts exhausted'
        };
        break;
      }
      if (nextLabel) visitedLabels.add(nextLabel);
      rotationCount++;
      const rotateUrl = (wantIncognito && cfg.incognitoUrl) ? cfg.incognitoUrl : cfg.newUrl;
      console.log(`[AI Brain Bridge] [${provider}] rotated account ("${nextLabel || 'backup'}") [#${rotationCount}]. Reloading ${rotateUrl} and retrying...`);
      await chrome.tabs.update(providerTab.id, { url: rotateUrl });
      await waitForTabComplete(providerTab.id);
      for (let p = 0; p < 15; p++) {
        try {
          const rePing = await chrome.tabs.sendMessage(providerTab.id, { type: 'PING' });
          if (rePing && rePing.alive) break;
        } catch {}
        await new Promise(r => setTimeout(r, 250));
      }
      result = await dispatchToProviderTab(providerTab.id, { ...consultation, forceNewChat: true, continueChat: false, recommendAccountRotation: false }, cfg.scriptFile);
    }

    if (result && result.success && result.responseText) {
      attemptCounts.delete(consultation.id);
      lane.cooldownUntil = 0;
      console.log(`[AI Brain Bridge] [${provider}] responded! Submitting to AI Brain...`);
      const respondRes = await safeFetchJson(`${BRAIN_API_BASE}/api/respond`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          consultationId: consultation.id,
          leaseToken,
          responseText: result.responseText,
          metadata: {
            provider,
            engine: provider === 'gemini' ? `gemini-${String(consultation.modelPreference || 'neon').toLowerCase()}-${effort}` : `claude-sonnet-5.5-${effort}`,
            observedModel: result.observedModel || null,
            observedEffort: result.observedEffort || effort || null,
            effortAppliedInUi: result.effortAppliedInUi !== undefined ? Boolean(result.effortAppliedInUi) : undefined,
            chatUrl: result.chatUrl || providerTab.url || null,
            threadId: consultation.threadId || null,
            threadKey: (consultation.contextSnapshot && consultation.contextSnapshot.threadKey) || consultation.threadKey || null,
            completedAt: new Date().toISOString(),
            groupAssignment: result.groupResult || null
          }
        })
      });

      chrome.storage.local.get(['stats'], (res) => {
        const stats = (res && res.stats) || { totalCompleted: 0, lastId: null };
        stats.totalCompleted += 1;
        stats.lastId = consultation.id;
        stats.lastAt = new Date().toLocaleTimeString();
        chrome.storage.local.set({ stats });
      });

      const shouldCleanupEphemeral = Boolean(consultation.ephemeral === true || isSmokeTestConsultation(consultation));
      const fallbackGroup = Boolean(shouldCleanupEphemeral && !isSensitiveConsult && result?.chatUrl && /\/chat\//.test(result.chatUrl));
      if (shouldCleanupEphemeral && respondRes && respondRes.success !== false && !respondRes.deferCleanup) {
        remoteBgTrace(`[${provider}] Cleaning up ephemeral chat tab ${providerTab.id}`);
        await sendTabMessageSafe(providerTab.id, {
          type: 'CLEANUP_EPHEMERAL',
          chatUrl: result.chatUrl,
          fallbackGroup
        }, 8000).catch(() => {});
      }

      if (!anyLaneBusy()) {
        updateBadge('OK', '#10b981');
        setTimeout(updateGlobalBadge, 5000);
      }
    } else if (result && result.modelNotFound) {
      console.error(`[AI Brain Bridge] Strict model selection failed: ${result.error}`);
      attemptCounts.delete(consultation.id);
      updateBadge('NEON?', '#ef4444');
      await safeFetchJson(`${BRAIN_API_BASE}/api/fail`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          consultationId: consultation.id,
          provider,
          reason: result.error || 'ModelNotFound: "Neon" not selectable in Gemini',
          errorClass: 'model_not_found',
          deadThread: !consultation.continueChat
        })
      });
    } else if (result && result.rateLimited) {
      const retryAfterMs = result.retryAfterMs || 60000;
      console.log(`[AI Brain Bridge] [${provider}] rate limit reached: ${result.message} (allExhausted=${!!result.allAccountsExhausted})`);
      markLaneCooldown(provider, retryAfterMs);
      if (result.allAccountsExhausted) {
        attemptCounts.delete(consultation.id);
        await safeFetchJson(`${BRAIN_API_BASE}/api/fail`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            consultationId: consultation.id,
            provider,
            reason: `all_accounts_exhausted: ${result.message || 'All Claude accounts hit limit'}`
          })
        });
      } else {
        await safeFetchJson(`${BRAIN_API_BASE}/api/rate-limited`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            consultationId: consultation.id,
            provider,
            retryAfterMs,
            reason: result.message || 'Free tier message limit reached'
          })
        });
      }
      updateBadge('RATE', '#ef4444');
    } else {
      const errorMsg = (result && result.error) || 'Execution paused';
      const isTransient = Boolean(result && result.transientError);
      const isGate = result?.errorClass === 'captcha_gated' || result?.errorClass === 'auth_required';
      const isDeadThread = Boolean(result && (result.deadThread || isGate));
      const errClass = (result && result.errorClass) || (isTransient ? 'provider_transient_error' : 'execution_failed');
      if (isGate) {
        markLaneCooldown(provider, 120000);
      }
      const attempts = (attemptCounts.get(consultation.id) || 0) + 1;
      attemptCounts.set(consultation.id, attempts);

      // Fail once cleanly instead of spamming duplicate browser chats on UI submission errors
      console.warn(`[AI Brain Bridge] Consultation ${consultation.id} failed (${errorMsg}). Halting duplicate retries.`);
      attemptCounts.delete(consultation.id);
      if (/browser_send_failed|no_send_button/i.test(errorMsg)) {
        lane.lastDispatchAt = 0;
        lane.lastCompletedAt = 0;
        const failedTabId = providerTab && providerTab.id;
        if (workerTabIds[provider] === failedTabId || workerTabIds[provider] != null) {
          workerTabIds[provider] = null;
          saveWorkerState();
        }
        if (isolateTabs && workerWindowId != null && failedTabId != null && providerTab.windowId === workerWindowId && chrome.tabs && typeof chrome.tabs.remove === 'function') {
          await chrome.tabs.remove(failedTabId).catch(() => {});
        }
      }
      updateBadge(isGate ? 'GATE' : 'ERR', '#ef4444');
      await safeFetchJson(`${BRAIN_API_BASE}/api/fail`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          consultationId: consultation.id,
          provider,
          reason: errorMsg,
          errorClass: errClass,
          transientError: isTransient,
          deadThread: isDeadThread,
          chatUrl: (result && result.chatUrl) || null
        })
      });
      const shouldCleanupDeadTurn1 = isTransient && !consultation.continueChat && !(result && result.cleanedDeadChat);
      if (!isGate && (shouldCleanupDeadTurn1 || consultation.ephemeral === true || isSmokeTestConsultation(consultation))) {
        await sendTabMessageSafe(providerTab.id, {
          type: 'CLEANUP_EPHEMERAL',
          cleanupFailed: shouldCleanupDeadTurn1,
          chatUrl: (result && result.chatUrl) || null
        }, 5000).catch(() => {});
      }
      setTimeout(updateGlobalBadge, 5000);
    }
  } catch (err) {
    remoteBgTrace(`[${provider}] handleConsultation caught error: ${err && err.message}`);
    markLaneCooldown(provider, 5000);
    updateBadge('ERR', '#ef4444');
    await safeFetchJson(`${BRAIN_API_BASE}/api/fail`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        consultationId: consultation.id,
        provider,
        reason: (err && err.message) || 'Background tab error'
      })
    });
    setTimeout(updateGlobalBadge, 5000);
  } finally {
    lane.busy = false;
    lane.activeConsultId = null;
    updateGlobalBadge();
  }
}

async function withTimeout(promise, ms, label) {
  let timer;
  try {
    return await Promise.race([
      Promise.resolve(promise),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(`${label} timed out (${ms}ms)`)), ms);
      })
    ]);
  } finally {
    clearTimeout(timer);
  }
}

async function getOrOpenProviderTab(provider = 'claude', forceNew = true, targetChatUrl = null, wantIncognito = false) {
  const norm = normalizeProvider(provider);
  const cfg = PROVIDER_CONFIG[norm] || PROVIDER_CONFIG.claude;
  const desiredNewUrl = (wantIncognito && cfg.incognitoUrl) ? cfg.incognitoUrl : cfg.newUrl;
  const canIsolateWindow = isolateTabs && chrome.windows && typeof chrome.windows.create === 'function';

  // Helper: sync a resolved worker tab to its requested URL cleanly
  const syncTabNavigation = async (tab) => {
    if (!tab || tab.id == null) return tab;
    const needsIncognitoToggle = Boolean(
      forceNew && cfg.isIncognitoUrl && (
        (wantIncognito && !cfg.isIncognitoUrl(tab.url))
        || (!wantIncognito && cfg.isIncognitoUrl(tab.url))
      )
    );
    if (tab.discarded) {
      remoteBgTrace(`[${norm}] Reloading discarded worker tab ${tab.id}`);
      await withTimeout(chrome.tabs.reload(tab.id), 5000, 'tabs.reload');
      await waitForTabComplete(tab.id);
      tab = await withTimeout(chrome.tabs.get ? chrome.tabs.get(tab.id) : Promise.resolve(tab), 3000, 'tabs.get').catch(() => tab);
    }
    const postReloadToggle = Boolean(
      forceNew && cfg.isIncognitoUrl && (
        (wantIncognito && !cfg.isIncognitoUrl(tab.url))
        || (!wantIncognito && cfg.isIncognitoUrl(tab.url))
      )
    );
    if (targetChatUrl && tab.url !== targetChatUrl && !tab.url.startsWith(targetChatUrl)) {
      remoteBgTrace(`[${norm}] Navigating worker tab ${tab.id} to thread URL: ${targetChatUrl}`);
      await withTimeout(chrome.tabs.update(tab.id, { url: targetChatUrl }), 5000, 'tabs.update(thread)');
      await waitForTabComplete(tab.id);
    } else if (forceNew && (!cfg.isNewUrl(tab.url) || needsIncognitoToggle || postReloadToggle)) {
      remoteBgTrace(`[${norm}] Navigating worker tab ${tab.id} from ${tab.url} to ${wantIncognito ? 'incognito' : 'fresh'} chat: ${desiredNewUrl}`);
      await withTimeout(chrome.tabs.update(tab.id, { url: desiredNewUrl }), 5000, 'tabs.update(new)');
      await waitForTabComplete(tab.id);
      return await withTimeout(chrome.tabs.get ? chrome.tabs.get(tab.id) : Promise.resolve(tab), 3000, 'tabs.get').catch(() => tab);
    }
    return tab;
  };

  if (canIsolateWindow) {
    // STRICT OWNERSHIP: Never touch any tab/window that the user opened for personal work.
    if (workerWindowId != null && typeof chrome.windows.get === 'function') {
      const winAlive = await withTimeout(chrome.windows.get(workerWindowId), 2000, 'windows.get').catch(() => null);
      if (!winAlive) {
        workerWindowId = null;
        workerTabIds = { claude: null, gemini: null };
        saveWorkerState();
      }
    }

    const ownedTabId = workerTabIds[norm];
    if (ownedTabId != null) {
      let ownedTab = null;
      if (typeof chrome.tabs.get === 'function') {
        ownedTab = await withTimeout(chrome.tabs.get(ownedTabId), 2500, 'tabs.get(worker)').catch(() => null);
      } else {
        const all = await withTimeout(chrome.tabs.query({ url: cfg.urlMatch }), 3000, 'tabs.query(owned)').catch(() => []);
        ownedTab = (all || []).find(t => t.id === ownedTabId) || null;
      }
      if (ownedTab && (workerWindowId == null || ownedTab.windowId === workerWindowId)) {
        remoteBgTrace(`[${norm}] Reusing dedicated worker tab ${ownedTab.id} (window=${ownedTab.windowId})`);
        return await syncTabNavigation(ownedTab);
      }
      workerTabIds[norm] = null;
      saveWorkerState();
    }

    const url = targetChatUrl || (forceNew ? desiredNewUrl : cfg.baseUrl);
    if (workerWindowId != null) {
      remoteBgTrace(`[${norm}] Opening background worker tab in AI Brain window ${workerWindowId}: ${url}`);
      const tab = await withTimeout(
        chrome.tabs.create({ windowId: workerWindowId, url, active: false }),
        5000,
        'tabs.create(worker_win)'
      );
      if (tab && tab.id != null) {
        workerTabIds[norm] = tab.id;
        saveWorkerState();
        await waitForTabComplete(tab.id);
      }
      return tab;
    }

    remoteBgTrace(`[${norm}] Creating dedicated background AI Brain worker window: ${url}`);
    const createdWin = await withTimeout(
      chrome.windows.create({ url, type: 'normal', focused: false }),
      8000,
      'windows.create(worker)'
    );
    workerWindowId = (createdWin && createdWin.id != null) ? createdWin.id : null;
    if (workerWindowId != null && chrome.windows && typeof chrome.windows.update === 'function') {
      await withTimeout(
        chrome.windows.update(workerWindowId, { state: 'minimized' }),
        2500,
        'windows.update(minimize)'
      ).catch(() => {});
    }
    let newTab = (createdWin && Array.isArray(createdWin.tabs) && createdWin.tabs[0]) ? createdWin.tabs[0] : null;
    if (!newTab && workerWindowId != null) {
      const winTabs = await withTimeout(chrome.tabs.query({ windowId: workerWindowId }), 3000, 'tabs.query(workerWin)').catch(() => []);
      newTab = (winTabs || [])[0] || null;
    }
    if (newTab && newTab.id != null) {
      workerTabIds[norm] = newTab.id;
      saveWorkerState();
      await waitForTabComplete(newTab.id);
    }
    return newTab;
  }

  // Fallback path (test environments without chrome.windows or user disabled isolateTabs): prefer owned/inactive tab
  remoteBgTrace(`[${norm}] Querying tabs (${cfg.urlMatch})...`);
  const tabs = await withTimeout(chrome.tabs.query({ url: cfg.urlMatch }), 5000, 'tabs.query');
  remoteBgTrace(`[${norm}] Found ${tabs ? tabs.length : 0} tab(s)`);
  if (tabs && tabs.length > 0) {
    const ownedId = workerTabIds[norm];
    const tab = (ownedId != null ? tabs.find(t => t.id === ownedId) : null)
      || tabs.find(t => !t.discarded && !t.active)
      || tabs.find(t => !t.discarded)
      || tabs[0];
    if (tab && tab.id != null) workerTabIds[norm] = tab.id;
    return await syncTabNavigation(tab);
  }

  const url = targetChatUrl || (forceNew ? cfg.newUrl : cfg.baseUrl);
  remoteBgTrace(`[${norm}] Creating background tab: ${url}`);
  const newTab = await withTimeout(chrome.tabs.create({ url, active: false }), 5000, 'tabs.create');
  if (newTab && newTab.id != null) {
    workerTabIds[norm] = newTab.id;
    await waitForTabComplete(newTab.id);
  }
  return newTab;
}

/**
 * Injects draft prompt text into a user-opened personal provider tab WITHOUT opening a new chat,
 * navigating away, stealing window focus, or submitting/pressing Enter.
 */
async function injectDraftIntoPersonalTab({ provider = 'gemini', text = '' } = {}) {
  const norm = normalizeProvider(provider);
  const cfg = PROVIDER_CONFIG[norm] || PROVIDER_CONFIG.gemini;
  if (!text) return { ok: false, error: 'empty_text', sent: false };
  if (!chrome.tabs || typeof chrome.tabs.query !== 'function') {
    return { ok: false, error: 'tabs_api_unavailable', sent: false };
  }

  let tabs = [];
  try {
    tabs = await withTimeout(chrome.tabs.query({ url: cfg.urlMatch }), 4000, 'tabs.query(draft)') || [];
  } catch (e) {
    return { ok: false, error: e?.message || 'tabs_query_failed', sent: false };
  }

  const ownedId = workerTabIds[norm];
  const candidates = tabs.filter(t => (
    t &&
    t.id != null &&
    !t.discarded &&
    !t.incognito &&
    t.id !== ownedId &&
    (workerWindowId == null || t.windowId !== workerWindowId)
  ));

  if (candidates.length === 0) {
    return {
      ok: false,
      error: 'no_personal_open_tab',
      reason: `No open personal ${norm} tab found (refusing to open a new chat).`,
      sent: false
    };
  }

  let focusedWinId = null;
  if (chrome.windows && typeof chrome.windows.getLastFocused === 'function') {
    try {
      const fw = await withTimeout(chrome.windows.getLastFocused({ populate: false }), 1500, 'windows.getLastFocused');
      if (fw && fw.id != null && fw.id !== workerWindowId) focusedWinId = fw.id;
    } catch {}
  }

  const scoreTab = (t) => {
    let score = 0;
    if (focusedWinId != null && t.windowId === focusedWinId) score += 1000;
    if (t.active) score += 400;
    if (t.url && !cfg.isNewUrl(t.url)) score += 200; // Prefer an opened conversation (/app/<id>)
    return score;
  };
  candidates.sort((a, b) => (scoreTab(b) - scoreTab(a)) || ((b.lastAccessed || 0) - (a.lastAccessed || 0)) || (b.id - a.id));
  const targetTab = candidates[0];

  let ping = await sendTabMessageSafe(targetTab.id, { type: 'PING' }, 700);
  if (!ping || !ping.alive) {
    if (chrome.scripting && typeof chrome.scripting.executeScript === 'function') {
      try {
        await chrome.scripting.executeScript({ target: { tabId: targetTab.id }, files: ['handoff-ui.js'] });
      } catch {}
      try {
        await chrome.scripting.executeScript({ target: { tabId: targetTab.id }, files: [cfg.scriptFile] });
      } catch {}
      ping = await sendTabMessageSafe(targetTab.id, { type: 'PING' }, 1200);
    }
  }

  if (!ping || !ping.alive) {
    return { ok: false, error: 'tab_content_script_unreachable', tabId: targetTab.id, url: targetTab.url || '', sent: false };
  }

  const resp = await sendTabMessageSafe(targetTab.id, { type: 'INJECT_DRAFT', text }, 6000);
  return {
    ok: Boolean(resp && resp.ok),
    sent: false,
    tabId: targetTab.id,
    url: (resp && resp.url) || targetTab.url || '',
    title: targetTab.title || '',
    injectedChars: resp?.injectedChars || 0,
    error: (resp && !resp.ok && (resp.error || 'inject_failed')) || undefined
  };
}

function waitForTabComplete(tabId, timeoutMs = 15000) {
  return new Promise((resolve) => {
    if (!chrome.tabs || !chrome.tabs.onUpdated) {
      setTimeout(resolve, 50);
      return;
    }
    let resolved = false;
    const finish = () => {
      if (resolved) return;
      resolved = true;
      chrome.tabs.onUpdated.removeListener(listener);
      clearInterval(pollTimer);
      clearTimeout(timeoutTimer);
      setTimeout(resolve, 200);
    };
    const listener = (id, changeInfo) => {
      if (id === tabId && changeInfo.status === 'complete') finish();
    };
    chrome.tabs.onUpdated.addListener(listener);
    const pollTimer = setInterval(() => {
      if (chrome.tabs && typeof chrome.tabs.get === 'function') {
        chrome.tabs.get(tabId, (t) => {
          void (chrome.runtime && chrome.runtime.lastError);
          if (t && t.status === 'complete') finish();
        });
      }
    }, 350);
    const timeoutTimer = setTimeout(finish, timeoutMs);
  });
}

async function ensureContentScriptInjected(tabId, scriptFile = 'content.js') {
  try {
    const isAlive = await new Promise((resolve) => {
      chrome.tabs.sendMessage(tabId, { type: 'PING' }, (res) => {
        const err = chrome.runtime.lastError;
        if (err || !res || !res.alive) {
          resolve(false);
        } else {
          resolve(true);
        }
      });
    });

    if (isAlive) return true;

    await chrome.scripting.executeScript({
      target: { tabId },
      files: [scriptFile]
    });
    await new Promise(r => setTimeout(r, 200));
    return true;
  } catch {
    return false;
  }
}

async function dispatchToProviderTab(tabId, consultation, scriptFile = 'content.js', retries = 3) {
  await ensureContentScriptInjected(tabId, scriptFile);

  // Service-worker IPC pulse every 500ms wakes background Chrome tabs (defeating 60s DOM timer throttling)
  const heartbeatId = setInterval(() => {
    try {
      chrome.tabs.sendMessage(tabId, { type: 'CHECK_STATUS', consultationId: consultation.id }, () => {
        void chrome.runtime.lastError;
      });
    } catch {}
  }, 500);

  return new Promise((resolve) => {
    let resolved = false;
    const finish = (payload) => {
      if (resolved) return;
      resolved = true;
      clearTimeout(safetyTimer);
      clearInterval(heartbeatId);
      resolve(payload);
    };
    const safetyTimer = setTimeout(() => {
      finish({ error: 'dispatchToProviderTab safety timeout (240s)' });
    }, 240000);

    async function trySend(attempt) {
      try {
        chrome.tabs.sendMessage(tabId, { type: 'EXECUTE_CONSULTATION', consultation }, async (response) => {
          if (resolved) return;
          const err = chrome.runtime.lastError;
          if (err) {
            const errMsg = err.message || 'Connection error';
            let tabGate = null;
            if (chrome.tabs && typeof chrome.tabs.get === 'function') {
              try {
                const liveTab = await withTimeout(chrome.tabs.get(tabId), 1500, 'tabs.get(gate)');
                tabGate = classifyTabAuthOrCaptchaUrl(liveTab?.url || liveTab?.pendingUrl || '');
              } catch {}
            }
            if (tabGate) {
              finish({
                error: tabGate.error,
                errorClass: tabGate.errorClass,
                deadThread: true,
                chatUrl: null
              });
              return;
            }
            if (attempt < retries) {
              await ensureContentScriptInjected(tabId, scriptFile);
              setTimeout(() => trySend(attempt + 1), 800);
            } else {
              finish({ error: errMsg });
            }
          } else {
            finish(response || { error: 'No response from content script' });
          }
        });
      } catch (e) {
        finish({ error: e.message });
      }
    }
    trySend(1);
  });
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg.type === 'TOGGLE_AUTO') {
    autoEnabled = msg.enabled;
    chrome.storage.local.set({ autoEnabled });
    updateGlobalBadge();
    sendResponse({ success: true, autoEnabled });
  } else if (msg.type === 'TOGGLE_ISOLATE_TABS') {
    isolateTabs = !!msg.enabled;
    saveWorkerState();
    sendResponse({ success: true, isolateTabs });
  } else if (msg.type === 'TOGGLE_USER_PRIORITY') {
    pauseWhenUserActive = !!msg.enabled;
    saveWorkerState();
    sendResponse({ success: true, pauseWhenUserActive });
  } else if (msg.type === 'GET_WORKER_STATE') {
    sendResponse({ success: true, isolateTabs, pauseWhenUserActive, workerWindowId, workerTabIds });
  } else if (msg.type === 'CHECK_IS_WORKER_TAB') {
    const tabId = sender?.tab?.id;
    const isTrackedWorker = tabId != null && Object.values(workerTabIds).includes(tabId);
    const inWorkerWindow = Boolean(isolateTabs && workerWindowId != null && sender?.tab?.windowId === workerWindowId);
    const isWorkerTab = Boolean(isTrackedWorker && inWorkerWindow);
    sendResponse({ ok: true, isWorkerTab });
  } else if (msg.type === 'FETCH_PROJECTS_LIST') {
    fetchDaemonJson('/api/projects')
      .then(res => sendResponse(res?.ok ? res : { ok: false, projects: [], error: res?.error || 'Could not load projects' }))
      .catch(err => sendResponse({ ok: false, projects: [], error: err.message }));
    return true;
  } else if (msg.type === 'SUBMIT_REVERSE_HANDOFF') {
    fetchDaemonJson('/api/handoff', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(msg.payload || {})
    })
      .then(res => sendResponse(res || { ok: false, error: 'Daemon unreachable on port 4100' }))
      .catch(err => sendResponse({ ok: false, error: err.message }));
    return true;
  } else if (msg.type === 'PRECOMPILE_PERSONAL_CLAUDE') {
    (async () => {
      try {
        const ctrl = new AbortController();
        const timer = setTimeout(() => ctrl.abort(), 180000);
        await fetch(`${BRAIN_API_BASE}/api/claude-precompile`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(msg.conversation || {}),
          signal: ctrl.signal
        }).finally(() => clearTimeout(timer));
        sendResponse({ ok: true });
      } catch {
        sendResponse({ ok: false });
      }
    })();
    return true;
  } else if (msg.type === 'START_CLAUDE_ACCOUNT_CONTINUATION') {
    (async () => {
      try {
        const isInstant = msg.instant !== false;
        const ctrl = new AbortController();
        const timer = setTimeout(() => ctrl.abort(), isInstant ? 700 : 180000);
        const res = await fetch(`${BRAIN_API_BASE}/api/claude-continue`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ ...(msg.conversation || {}), instant: isInstant }),
          signal: ctrl.signal
        }).finally(() => clearTimeout(timer));
        const parsed = await res.json().catch(() => null);
        if (!res.ok || !parsed?.ok) {
          sendResponse({ ok: false, error: parsed?.error || `HTTP ${res.status}` });
          return;
        }
        sendResponse(parsed);
      } catch (err) {
        sendResponse({ ok: false, error: err?.name === 'AbortError' ? 'Timed out preparing brief' : (err?.message || 'Daemon offline on 127.0.0.1:4100') });
      }
    })();
    return true;
  } else if (msg.type === 'STAGE_PERSONAL_CLAUDE_RESUME' && sender?.tab?.id != null) {
    const tabKey = String(sender.tab.id);
    chrome.storage.local.get(['personalClaudeResumes'], (stored) => {
      const map = (stored && stored.personalClaudeResumes && typeof stored.personalClaudeResumes === 'object')
        ? stored.personalClaudeResumes
        : {};
      map[tabKey] = { ...(msg.resume || {}), createdAt: Date.now() };
      chrome.storage.local.set({ personalClaudeResumes: map }, () => {
        sendResponse({ ok: true });
      });
    });
    return true;
  } else if (msg.type === 'CONSUME_PERSONAL_CLAUDE_RESUME' && sender?.tab?.id != null) {
    const tabKey = String(sender.tab.id);
    chrome.storage.local.get(['personalClaudeResumes'], (stored) => {
      const map = (stored && stored.personalClaudeResumes && typeof stored.personalClaudeResumes === 'object')
        ? { ...stored.personalClaudeResumes }
        : {};
      const entry = map[tabKey] || null;
      const fresh = entry && (Date.now() - Number(entry.createdAt || 0) <= 180000) ? entry : null;
      if (msg.peek === true && fresh) {
        sendResponse({ ok: true, resume: fresh });
        return;
      }
      if (msg.clearOnly === true) {
        if (Object.prototype.hasOwnProperty.call(map, tabKey)) {
          delete map[tabKey];
          chrome.storage.local.set({ personalClaudeResumes: map }, () => sendResponse({ ok: true }));
        } else {
          sendResponse({ ok: true });
        }
        return;
      }
      delete map[tabKey];
      chrome.storage.local.set({ personalClaudeResumes: map }, () => {
        sendResponse({ ok: true, resume: fresh });
      });
    });
    return true;
  } else if (msg.type === 'FOCUS_WORKER_WINDOW') {
    if (workerWindowId != null && chrome.windows?.update) {
      chrome.windows.update(workerWindowId, { focused: true }, () => {
        if (chrome.runtime.lastError) {
          chrome.tabs.create({ url: 'https://claude.ai/new' });
        }
      });
    } else {
      getOrOpenProviderTab('claude', true, null).then(() => {
        if (workerWindowId != null && chrome.windows?.update) {
          chrome.windows.update(workerWindowId, { focused: true }, () => { void chrome.runtime.lastError; });
        }
      });
    }
    sendResponse({ success: true });
  } else if (msg.type === 'TRIGGER_POLL') {
    pollBrain().then(() => sendResponse({ success: true }));
    return true;
  } else if (msg.type === 'LOG_TRACE' && msg.msg) {
    fetch(`${BRAIN_API_BASE}/api/log`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ msg: msg.msg })
    })
      .then(() => sendResponse({ ok: true }))
      .catch(() => sendResponse({ ok: false }));
    return true;
  } else if (msg.type === 'ACTIVATE_WORKER_TAB') {
    const tabId = sender?.tab?.id;
    const isOwned = tabId != null && (workerTabIds.gemini === tabId || workerTabIds.claude === tabId);
    const winId = sender?.tab?.windowId;
    const inWorkerWin = workerWindowId != null && winId === workerWindowId;
    if (!isOwned || !inWorkerWin || !chrome.tabs || typeof chrome.tabs.update !== 'function') {
      sendResponse({ ok: false, reason: !isOwned ? 'not_worker_tab' : 'not_in_worker_window' });
      return false;
    }
    (async () => {
      // Switch active tab only inside the isolated background worker window; NEVER raise, un-minimize, or focus any OS window.
      if (sender?.tab?.active !== true) {
        await chrome.tabs.update(tabId, { active: true });
      }
      let winState = 'unknown';
      if (chrome.windows?.get) {
        try {
          const win = await chrome.windows.get(winId);
          winState = win?.state || 'normal';
        } catch {}
      }
      sendResponse({ ok: true, tabId, winId, winState, winFocused: false, backgroundOnly: true });
    })().catch((err) => sendResponse({ ok: false, error: err && err.message }));
    return true;
  } else if (msg.type === 'REPORT_PROVIDER_QUOTA' && msg.provider && msg.quota) {
    fetch(`${BRAIN_API_BASE}/api/quota`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ provider: msg.provider, quota: msg.quota })
    })
      .then(() => sendResponse({ ok: true }))
      .catch(() => sendResponse({ ok: false }));
    return true;
  } else if (msg.type === 'EXECUTE_CDP_SEND' && sender?.tab?.id) {
    sendTrustedInputViaDebugger(sender.tab.id, {
      x: msg.x,
      y: msg.y,
      editorX: msg.editorX,
      editorY: msg.editorY,
      clickOnly: Boolean(msg.clickOnly)
    })
      .then((res) => sendResponse(res))
      .catch((err) => sendResponse({ ok: false, error: err?.message || String(err) }));
    return true;
  } else if (msg.type === 'EXECUTE_MAIN_WORLD_ATTACH' && sender?.tab?.id) {
    // Runs in page MAIN world so Angular/Quill trusts synthetic ClipboardEvent / file upload
    chrome.scripting.executeScript({
      target: { tabId: sender.tab.id },
      world: 'MAIN',
      args: [msg.text, msg.filename || 'brain-context.txt', msg.mode || 'file', Boolean(msg.preferFileInput)],
      func: (payloadText, fileName, pasteMode, preferFileInput) => {
        try {
          const dt = new DataTransfer();
          const ed = document.querySelector('div.ProseMirror[contenteditable="true"], rich-textarea .ql-editor, .ql-editor[contenteditable="true"], [contenteditable="true"][role="textbox"], div[contenteditable="true"]');
          const fireEnter = () => {
            if (!ed) return false;
            ed.focus();
            const ev = { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true, cancelable: true, composed: true };
            ed.dispatchEvent(new KeyboardEvent('keydown', ev));
            ed.dispatchEvent(new KeyboardEvent('keypress', ev));
            ed.dispatchEvent(new KeyboardEvent('keyup', ev));
            return true;
          };
          if (pasteMode === 'main_enter') {
            return fireEnter() ? { ok: true, method: 'main_enter' } : { ok: false, error: 'no_editor' };
          }
          if (pasteMode === 'click_send') {
            const isBtnVisible = (el) => {
              if (!el || el.getAttribute('aria-hidden') === 'true') return false;
              const style = window.getComputedStyle(el);
              if (style.display === 'none' || style.visibility === 'hidden' || Number(style.opacity) === 0) return false;
              const rect = el.getBoundingClientRect();
              return rect.width > 0 && rect.height > 0;
            };
            const stopEls = Array.from(document.querySelectorAll('button[aria-label*="Stop" i], button[data-testid*="stop" i], button[data-test-id*="stop" i], [data-is-streaming="true"]'));
            const activeStop = stopEls.find((el) => {
              if (!isBtnVisible(el)) return false;
              if (el.getAttribute('data-is-streaming') === 'true') return true;
              const lbl = `${el.getAttribute('aria-label') || ''} ${el.getAttribute('data-testid') || ''} ${el.getAttribute('data-test-id') || ''}`.toLowerCase();
              return lbl.includes('stop');
            });
            if (activeStop) {
              return { ok: true, skippedAlreadyStreaming: true };
            }
            const sendSelector = [
              'button[aria-label="Send message"]',
              'button[aria-label="Send Message"]',
              'button[data-test-id="send-button"]',
              'button.send-button',
              'button[data-testid*="send" i]:not([data-testid*="feedback" i]):not([data-testid*="stop" i]):not([aria-label*="Stop" i])',
              'button[aria-label*="Send" i]:not([aria-label*="feedback" i]):not([aria-label*="Stop" i])',
              'fieldset button[type="submit"]:not([aria-label*="Stop" i]):not([data-testid*="stop" i]):not([data-test-id*="stop" i])',
              'form button[type="submit"]:not([aria-label*="Stop" i]):not([data-testid*="stop" i]):not([data-test-id*="stop" i])'
            ].join(', ');
            const candidates = Array.from(document.querySelectorAll(sendSelector)).filter(isBtnVisible);
            const btn = candidates.find((el) => {
              if (el.disabled || el.getAttribute('aria-disabled') === 'true') return false;
              const lbl = `${el.getAttribute('aria-label') || ''} ${el.getAttribute('data-testid') || ''} ${el.getAttribute('data-test-id') || ''}`.toLowerCase();
              return !lbl.includes('stop');
            }) || null;
            if (btn) {
              try { btn.scrollIntoView({ block: 'center', inline: 'center' }); } catch {}
              const r = btn.getBoundingClientRect();
              const cx = r.left + r.width / 2;
              const cy = r.top + r.height / 2;
              const hit = document.elementFromPoint(cx, cy);
              const target = (hit && (hit === btn || btn.contains(hit))) ? hit : btn;
              const pOpts = { bubbles: true, cancelable: true, composed: true, view: window, clientX: cx, clientY: cy, button: 0, pointerId: 1, pointerType: 'mouse', isPrimary: true };
              btn.focus();
              target.dispatchEvent(new PointerEvent('pointerdown', { ...pOpts, buttons: 1 }));
              target.dispatchEvent(new MouseEvent('mousedown', { ...pOpts, buttons: 1 }));
              target.dispatchEvent(new PointerEvent('pointerup', { ...pOpts, buttons: 0 }));
              target.dispatchEvent(new MouseEvent('mouseup', { ...pOpts, buttons: 0 }));
              if (target !== btn) {
                target.dispatchEvent(new MouseEvent('click', { ...pOpts, buttons: 0 }));
              }
              btn.click();
              return { ok: true, method: 'main_click_send', candidateCount: candidates.length, vis: document.visibilityState, focus: typeof document.hasFocus === 'function' ? document.hasFocus() : null };
            }
            if (fireEnter()) return { ok: true, method: 'main_enter', candidateCount: candidates.length, vis: document.visibilityState, focus: typeof document.hasFocus === 'function' ? document.hasFocus() : null };
            return { ok: false, error: 'no_send_button', candidateCount: candidates.length };
          }
          if (pasteMode === 'inline_paste') {
            const cleanPayload = String(payloadText || '').replace(/[\u200B-\u200D\uFEFF]/g, '');
            if (ed) {
              ed.focus();
              try {
                const sel = window.getSelection();
                const range = document.createRange();
                range.selectNodeContents(ed);
                sel.removeAllRanges();
                sel.addRange(range);
              } catch {}

              let pasted = false;
              let method = 'inline_paste';
              try {
                dt.setData('text/plain', cleanPayload);
                const pasteEv = new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true });
                ed.dispatchEvent(pasteEv);
                const afterPasteLen = (ed.innerText || '').replace(/[\u200B-\u200D\uFEFF]/g, '').trim().length;
                if (afterPasteLen >= Math.min(cleanPayload.length, 16)) {
                  pasted = true;
                  method = 'inline_paste';
                }
              } catch {}

              if (!pasted) {
                try {
                  const sel = window.getSelection();
                  const range = document.createRange();
                  range.selectNodeContents(ed);
                  sel.removeAllRanges();
                  sel.addRange(range);
                  document.execCommand('insertText', false, cleanPayload);
                  const afterExecLen = (ed.innerText || '').replace(/[\u200B-\u200D\uFEFF]/g, '').trim().length;
                  if (afterExecLen >= Math.min(cleanPayload.length, 16)) {
                    pasted = true;
                    method = 'inline_exec';
                  }
                } catch {}
              }

              if (!pasted) {
                try {
                  const pmView = ed.pmViewDesc?.view || ed.closest?.('.ProseMirror')?.pmViewDesc?.view || null;
                  if (pmView && pmView.state && pmView.state.tr && typeof pmView.dispatch === 'function') {
                    pmView.dispatch(pmView.state.tr.insertText(cleanPayload, 0, pmView.state.doc.content.size));
                    pasted = true;
                    method = 'inline_pm_view';
                  }
                } catch {}
              }

              if (!pasted) {
                method = 'inline_fragment_unverified';
                while (ed.firstChild) ed.removeChild(ed.firstChild);
                const frag = document.createDocumentFragment();
                const lines = cleanPayload.split(/\r?\n/);
                for (const line of lines) {
                  const p = document.createElement('p');
                  if (line.length > 0) p.appendChild(document.createTextNode(line));
                  else p.appendChild(document.createElement('br'));
                  frag.appendChild(p);
                }
                ed.appendChild(frag);
                if (ed.classList) ed.classList.remove('ql-blank');
                try {
                  const sel = window.getSelection();
                  const r = document.createRange();
                  r.selectNodeContents(ed);
                  r.collapse(false);
                  sel.removeAllRanges();
                  sel.addRange(r);
                  document.execCommand('insertText', false, ' ');
                  document.execCommand('delete', false, null);
                } catch {}
              }

              try {
                const walker = document.createTreeWalker(ed, NodeFilter.SHOW_TEXT);
                let tn;
                while ((tn = walker.nextNode())) {
                  const v = tn.nodeValue || '';
                  if (/[\u200B-\u200D\uFEFF]/.test(v) && v.replace(/[\u200B-\u200D\uFEFF]/g, '').length > 0) {
                    tn.nodeValue = v.replace(/[\u200B-\u200D\uFEFF]/g, '');
                  }
                }
              } catch {}
              ed.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertFromPaste', data: cleanPayload.slice(-32) }));
              ed.dispatchEvent(new Event('change', { bubbles: true }));
              const finalEdLen = (ed.innerText || '').replace(/[\u200B-\u200D\uFEFF]/g, '').trim().length;
              return {
                ok: finalEdLen > 0,
                method,
                edLen: finalEdLen
              };
            }
            return { ok: false, error: 'no_editor' };
          }
          dt.items.add(new File([payloadText], fileName, { type: 'text/plain' }));
          const fileInputs = Array.from(document.querySelectorAll('input[type="file"]:not([disabled])'));
          const fileInput = fileInputs.find((inp) => {
            const acc = String(inp.getAttribute('accept') || '').toLowerCase();
            return !acc || acc.includes('.md') || acc.includes('.txt') || acc.includes('text/') || acc.includes('*/*');
          }) || fileInputs[0] || null;
          if (preferFileInput && fileInput) {
            fileInput.files = dt.files;
            fileInput.dispatchEvent(new Event('change', { bubbles: true }));
            return { ok: true, method: 'file_input' };
          }
          if (ed) {
            ed.focus();
            ed.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
            return { ok: true, method: 'paste' };
          }
          if (fileInput) {
            fileInput.files = dt.files;
            fileInput.dispatchEvent(new Event('change', { bubbles: true }));
            return { ok: true, method: 'file_input' };
          }
          return { ok: false, error: 'no_target_element' };
        } catch (err) {
          return { ok: false, error: err.message };
        }
      }
    }).then((results) => {
      sendResponse((results && results[0] && results[0].result) || { ok: false });
    }).catch((err) => {
      sendResponse({ ok: false, error: err.message });
    });
    return true;
  }
});
