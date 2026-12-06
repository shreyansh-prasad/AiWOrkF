// Popup UI controller
const BRAIN_API_BASE = 'http://127.0.0.1:4100';

document.addEventListener('DOMContentLoaded', async () => {
  const connBadge = document.getElementById('connBadge');
  const autoToggle = document.getElementById('autoToggle');
  const isolateToggle = document.getElementById('isolateToggle');
  const userPriorityToggle = document.getElementById('userPriorityToggle');
  const pendingCount = document.getElementById('pendingCount');
  const totalCompleted = document.getElementById('totalCompleted');
  const lastTime = document.getElementById('lastTime');
  const pollBtn = document.getElementById('pollBtn');
  const openWorkerBtn = document.getElementById('openWorkerBtn');
  const openClaudeBtn = document.getElementById('openClaudeBtn');
  const sendHandoffBtn = document.getElementById('sendHandoffBtn');
  const modelSelect = document.getElementById('modelSelect');

  // Load stored settings
  chrome.storage.local.get(['autoEnabled', 'stats', 'userModelPreference', 'isolateTabs', 'pauseWhenUserActive'], (result) => {
    if (result && result.autoEnabled !== undefined) {
      autoToggle.checked = result.autoEnabled;
    }
    if (isolateToggle && result && result.isolateTabs !== undefined) {
      isolateToggle.checked = !!result.isolateTabs;
    }
    if (userPriorityToggle && result && result.pauseWhenUserActive !== undefined) {
      userPriorityToggle.checked = !!result.pauseWhenUserActive;
    }
    if (result && result.userModelPreference) {
      modelSelect.value = result.userModelPreference;
    } else {
      modelSelect.value = 'auto';
      chrome.storage.local.set({ userModelPreference: 'auto' });
    }
    if (result && result.stats) {
      totalCompleted.innerText = result.stats.totalCompleted || 0;
      lastTime.innerText = result.stats.lastAt || 'None';
    }
  });

  // Save model selection and apply strictly to AI Brain's owned Claude worker tab (never personal user tabs)
  modelSelect.addEventListener('change', () => {
    const val = modelSelect.value;
    chrome.storage.local.set({ userModelPreference: val });

    chrome.runtime.sendMessage({ type: 'GET_WORKER_STATE' }, (state) => {
      const workerClaudeTabId = state?.workerTabIds?.claude;
      if (workerClaudeTabId != null) {
        chrome.tabs.sendMessage(workerClaudeTabId, {
          type: 'FORCE_SWITCH_MODEL',
          effort: val
        }, () => { void chrome.runtime.lastError; });
      }
    });
  });

  const claudeLaneStatus = document.getElementById('claudeLaneStatus');
  const geminiLaneStatus = document.getElementById('geminiLaneStatus');
  const claudeQuotaStatus = document.getElementById('claudeQuotaStatus');
  const geminiQuotaStatus = document.getElementById('geminiQuotaStatus');

  function formatLane(lane) {
    if (!lane) return 'READY';
    if (lane.state === 'COOLDOWN' && lane.cooldownUntil) {
      const rem = Math.max(1, Math.ceil((lane.cooldownUntil - Math.floor(Date.now() / 1000)) / 60));
      return `COOLDOWN (${rem}m)`;
    }
    return lane.state || 'READY';
  }

  function formatQuota(quota) {
    if (!quota || quota.remainingPct == null) return '—';
    return `${Math.round(quota.remainingPct)}% (${quota.zone || 'OK'})`;
  }

  // Check connection to AI Brain daemon
  async function refreshStatus() {
    try {
      const res = await fetch(`${BRAIN_API_BASE}/api/healthz`);
      if (res.ok) {
        const data = await res.json();
        connBadge.className = 'badge connected';
        connBadge.innerText = '● Connected';
        pendingCount.innerText = data.pendingCount || 0;
        if (claudeLaneStatus) claudeLaneStatus.innerText = formatLane(data.lanes?.claude);
        if (geminiLaneStatus) geminiLaneStatus.innerText = formatLane(data.lanes?.gemini);
        if (claudeQuotaStatus) claudeQuotaStatus.innerText = formatQuota(data.lanes?.claude?.quota);
        if (geminiQuotaStatus) geminiQuotaStatus.innerText = formatQuota(data.lanes?.gemini?.quota);
      } else {
        connBadge.className = 'badge disconnected';
        connBadge.innerText = '● Offline';
      }
    } catch {
      connBadge.className = 'badge disconnected';
      connBadge.innerText = '● Offline';
    }
  }

  await refreshStatus();

  // Auto toggle switch
  autoToggle.addEventListener('change', () => {
    chrome.runtime.sendMessage({
      type: 'TOGGLE_AUTO',
      enabled: autoToggle.checked
    });
  });

  if (isolateToggle) {
    isolateToggle.addEventListener('change', () => {
      chrome.runtime.sendMessage({
        type: 'TOGGLE_ISOLATE_TABS',
        enabled: isolateToggle.checked
      });
    });
  }

  if (userPriorityToggle) {
    userPriorityToggle.addEventListener('change', () => {
      chrome.runtime.sendMessage({
        type: 'TOGGLE_USER_PRIORITY',
        enabled: userPriorityToggle.checked
      });
    });
  }

  if (openWorkerBtn) {
    openWorkerBtn.addEventListener('click', () => {
      chrome.runtime.sendMessage({ type: 'FOCUS_WORKER_WINDOW' });
    });
  }

  // Manual trigger button
  pollBtn.addEventListener('click', async () => {
    pollBtn.innerText = 'Checking...';
    chrome.runtime.sendMessage({ type: 'TRIGGER_POLL' }, async () => {
      await refreshStatus();
      pollBtn.innerText = 'Trigger Queue Check';
    });
  });

  // Open Claude tab button
  openClaudeBtn.addEventListener('click', () => {
    chrome.tabs.create({ url: 'https://claude.ai/new' });
  });

  if (sendHandoffBtn) {
    sendHandoffBtn.addEventListener('click', () => {
      chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => {
        const active = tabs && tabs[0];
        if (!active || !active.id || !/claude\.ai|gemini\.google\.com/i.test(active.url || '')) {
          sendHandoffBtn.innerText = 'Open Claude or Gemini tab first';
          setTimeout(() => { sendHandoffBtn.innerText = 'Send Active Chat to Antigravity'; }, 2000);
          return;
        }
        chrome.tabs.sendMessage(active.id, { type: 'OPEN_HANDOFF_MODAL' }, () => {
          void chrome.runtime.lastError;
          window.close();
        });
      });
    });
  }
});
