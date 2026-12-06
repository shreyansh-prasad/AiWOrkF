// Shared Reverse Handoff UI & Transcript Helpers for Claude Web & Gemini Neon
(function (root) {
  function normalizeTranscriptTurns(rawTurns) {
    if (!Array.isArray(rawTurns)) return [];
    const cleaned = [];
    for (const item of rawTurns) {
      if (!item) continue;
      const role = item.role === 'user' ? 'user' : 'assistant';
      const text = String(item.text || '')
        .replace(/[\u200B-\u200D\uFEFF\uE000-\uF8FF]/g, '')
        .trim();
      if (!text) continue;
      cleaned.push({ role, text });
    }
    return cleaned;
  }

  function sortDomItemsInOrder(items) {
    return [...items].sort((a, b) => {
      if (!a.node || !b.node || a.node === b.node) return 0;
      if (typeof a.node.compareDocumentPosition === 'function') {
        const pos = a.node.compareDocumentPosition(b.node);
        if (pos & 4) return -1; // b follows a
        if (pos & 2) return 1;  // b precedes a
      }
      return 0;
    });
  }

  function buildOrderedTranscript(combinedItems) {
    const filtered = (Array.isArray(combinedItems) ? combinedItems : [])
      .filter(item => item && String(item.text || '').trim().length > 0);
    const sorted = sortDomItemsInOrder(filtered);
    const transcript = [];
    const seen = new Set();
    for (const item of sorted) {
      if (item.node && seen.has(item.node)) continue;
      if (item.node) seen.add(item.node);
      transcript.push({ role: item.role === 'user' ? 'user' : 'assistant', text: String(item.text).trim() });
    }
    return transcript;
  }

  function isSavedChatUrl(provider, url) {
    const u = String(url || '').trim();
    if (!u || /incognito/i.test(u)) return false;
    if (provider === 'gemini') {
      return /gemini\.google\.com(?:\/u\/\d+)?\/app\/[a-zA-Z0-9_-]{4,}/i.test(u);
    }
    return /claude\.ai\/chat\/[a-zA-Z0-9_-]{4,}/i.test(u);
  }

  function buildHandoffPayload({ provider, chatUrl, transcript, isNewProject, projectName, targetWorkspace, title }) {
    const cleanTurns = normalizeTranscriptTurns(transcript);
    if (cleanTurns.length === 0) {
      throw new Error('Cannot hand off an empty conversation. Start chatting first.');
    }
    const cleanName = String(projectName || '').trim();
    if (isNewProject && !cleanName) {
      throw new Error('Enter a project name for the new folder.');
    }
    if (!isNewProject && !String(targetWorkspace || '').trim()) {
      throw new Error('Select a target ongoing project folder.');
    }
    return {
      provider: String(provider || 'claude').toLowerCase() === 'gemini' ? 'gemini' : 'claude',
      chatUrl: String(chatUrl || ''),
      transcript: cleanTurns,
      isNewProject: Boolean(isNewProject),
      projectName: cleanName || undefined,
      targetWorkspace: String(targetWorkspace || '').trim() || undefined,
      title: title || cleanTurns[0].text.slice(0, 80)
    };
  }

  function sendRuntimeMsg(msg) {
    return new Promise((resolve) => {
      try {
        chrome.runtime.sendMessage(msg, (res) => {
          void (chrome.runtime && chrome.runtime.lastError);
          resolve(res || {});
        });
      } catch (err) {
        resolve({ ok: false, error: err.message });
      }
    });
  }

  let activeModal = null;

  function showToast(text, isError = false) {
    if (!document || !document.body || typeof document.body.appendChild !== 'function') return;
    const old = document.getElementById('ag-handoff-toast');
    if (old) old.remove();
    const el = document.createElement('div');
    el.id = 'ag-handoff-toast';
    el.textContent = text;
    Object.assign(el.style, {
      position: 'fixed',
      bottom: '72px',
      right: '20px',
      zIndex: '2147483647',
      background: isError ? '#991b1b' : '#065f46',
      color: '#f8fafc',
      padding: '10px 14px',
      borderRadius: '8px',
      fontSize: '12px',
      fontWeight: '600',
      fontFamily: 'system-ui, -apple-system, sans-serif',
      boxShadow: '0 8px 20px rgba(0,0,0,0.35)'
    });
    document.body.appendChild(el);
    setTimeout(() => { try { el.remove(); } catch {} }, 4500);
  }

  async function openReverseHandoffModal(provider, extractTranscriptFn) {
    if (!document || !document.body || typeof document.body.appendChild !== 'function') return;
    if (activeModal) { activeModal.remove(); activeModal = null; }

    const extracted = extractTranscriptFn ? extractTranscriptFn() : { chatUrl: window.location.href, transcript: [] };
    const turns = normalizeTranscriptTurns(extracted.transcript);
    const saved = isSavedChatUrl(provider, extracted.chatUrl);

    const projectsRes = await sendRuntimeMsg({ type: 'FETCH_PROJECTS_LIST' });
    const projects = Array.isArray(projectsRes.projects) ? projectsRes.projects : [];
    const projectsRoot = projectsRes.projectsRoot || 'C:\\Projects';

    const overlay = document.createElement('div');
    overlay.id = 'ag-handoff-modal';
    Object.assign(overlay.style, {
      position: 'fixed',
      inset: '0',
      zIndex: '2147483647',
      background: 'rgba(15, 23, 42, 0.6)',
      display: 'flex',
      alignItems: 'center',
      justifyContent: 'center',
      fontFamily: 'system-ui, -apple-system, sans-serif'
    });

    const card = document.createElement('div');
    Object.assign(card.style, {
      width: '390px',
      background: '#0f172a',
      color: '#f8fafc',
      border: '1px solid #334155',
      borderRadius: '12px',
      padding: '16px',
      boxShadow: '0 16px 40px rgba(0,0,0,0.5)'
    });

    const heading = document.createElement('div');
    heading.textContent = 'Send Conversation to Antigravity';
    Object.assign(heading.style, { fontSize: '15px', fontWeight: '700', marginBottom: '6px' });
    card.appendChild(heading);

    const statusLine = document.createElement('div');
    statusLine.textContent = `${turns.length} message(s) captured • ` +
      (saved ? 'Saved URL (same-chat Q&A resume)' : 'Incognito/Temp (will auto-seed persistent thread)');
    Object.assign(statusLine.style, { fontSize: '11px', color: saved ? '#34d399' : '#fbbf24', marginBottom: '12px' });
    card.appendChild(statusLine);

    const modeRow = document.createElement('div');
    Object.assign(modeRow.style, { display: 'flex', gap: '8px', marginBottom: '12px' });

    let isNewProject = projects.length === 0;
    const btnOngoing = document.createElement('button');
    const btnNew = document.createElement('button');
    btnOngoing.textContent = 'Ongoing Project';
    btnNew.textContent = 'Brand New Project';

    const ongoingBox = document.createElement('div');
    const newBox = document.createElement('div');

    const syncModeUi = () => {
      const activeStyle = { flex: '1', padding: '7px', borderRadius: '6px', border: '1px solid #6366f1', background: '#4f46e5', color: '#fff', fontSize: '12px', fontWeight: '600', cursor: 'pointer' };
      const idleStyle = { flex: '1', padding: '7px', borderRadius: '6px', border: '1px solid #334155', background: '#1e293b', color: '#cbd5e1', fontSize: '12px', fontWeight: '600', cursor: 'pointer' };
      Object.assign(btnOngoing.style, isNewProject ? idleStyle : activeStyle);
      Object.assign(btnNew.style, isNewProject ? activeStyle : idleStyle);
      ongoingBox.style.display = isNewProject ? 'none' : 'block';
      newBox.style.display = isNewProject ? 'block' : 'none';
    };

    btnOngoing.onclick = () => { isNewProject = false; syncModeUi(); };
    btnNew.onclick = () => { isNewProject = true; syncModeUi(); };
    modeRow.appendChild(btnOngoing);
    modeRow.appendChild(btnNew);
    card.appendChild(modeRow);

    const select = document.createElement('select');
    Object.assign(select.style, { width: '100%', padding: '8px', background: '#1e293b', color: '#f8fafc', border: '1px solid #475569', borderRadius: '6px', fontSize: '12px', marginBottom: '10px' });
    for (const p of projects) {
      const opt = document.createElement('option');
      opt.value = p.repositoryPath;
      opt.textContent = `${p.name} (${p.repositoryPath})`;
      select.appendChild(opt);
    }
    ongoingBox.appendChild(select);
    card.appendChild(ongoingBox);

    const slugInput = document.createElement('input');
    slugInput.placeholder = 'Project name (e.g. invoice-tracker)';
    Object.assign(slugInput.style, { width: '100%', boxSizing: 'border-box', padding: '8px', background: '#1e293b', color: '#f8fafc', border: '1px solid #475569', borderRadius: '6px', fontSize: '12px', marginBottom: '6px' });
    const pathPreview = document.createElement('div');
    pathPreview.textContent = `Target folder: ${projectsRoot}\\<project-slug>`;
    Object.assign(pathPreview.style, { fontSize: '11px', color: '#94a3b8', marginBottom: '10px' });
    slugInput.oninput = () => {
      const slug = slugInput.value.trim().toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '') || '<project-slug>';
      pathPreview.textContent = `Target folder: ${projectsRoot}\\${slug} (Starter Files auto-scaffolded)`;
    };
    newBox.appendChild(slugInput);
    newBox.appendChild(pathPreview);
    card.appendChild(newBox);

    syncModeUi();

    const errText = document.createElement('div');
    Object.assign(errText.style, { color: '#f87171', fontSize: '11px', marginBottom: '8px', display: 'none' });
    card.appendChild(errText);

    const actions = document.createElement('div');
    Object.assign(actions.style, { display: 'flex', justifyContent: 'flex-end', gap: '8px' });
    const cancelBtn = document.createElement('button');
    cancelBtn.textContent = 'Cancel';
    Object.assign(cancelBtn.style, { padding: '7px 12px', borderRadius: '6px', border: '1px solid #334155', background: 'transparent', color: '#cbd5e1', fontSize: '12px', cursor: 'pointer' });
    cancelBtn.onclick = () => { overlay.remove(); activeModal = null; };

    const sendBtn = document.createElement('button');
    sendBtn.textContent = 'Confirm & Send';
    Object.assign(sendBtn.style, { padding: '7px 14px', borderRadius: '6px', border: 'none', background: '#10b981', color: '#062c1e', fontSize: '12px', fontWeight: '700', cursor: 'pointer' });
    sendBtn.onclick = async () => {
      errText.style.display = 'none';
      try {
        const selectedOpt = select.options[select.selectedIndex];
        const chosenWorkspace = isNewProject ? '' : select.value;
        const chosenName = isNewProject
          ? slugInput.value.trim()
          : (selectedOpt ? selectedOpt.textContent.split(' (')[0] : '');

        const payload = buildHandoffPayload({
          provider,
          chatUrl: extracted.chatUrl,
          transcript: turns,
          isNewProject,
          projectName: chosenName,
          targetWorkspace: chosenWorkspace
        });

        sendBtn.disabled = true;
        sendBtn.textContent = 'Sending...';
        const resp = await sendRuntimeMsg({ type: 'SUBMIT_REVERSE_HANDOFF', payload });
        if (!resp || !resp.ok) {
          throw new Error(resp?.error || 'Daemon offline on 127.0.0.1:4100');
        }

        try {
          if (navigator && navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
            await navigator.clipboard.writeText(resp.triggerPrompt);
          }
        } catch {}

        overlay.remove();
        activeModal = null;
        showToast(`Sent ${resp.handoffId}! Trigger copied (Ctrl+V in Antigravity)`);
      } catch (err) {
        sendBtn.disabled = false;
        sendBtn.textContent = 'Confirm & Send';
        errText.textContent = err.message;
        errText.style.display = 'block';
      }
    };

    actions.appendChild(cancelBtn);
    actions.appendChild(sendBtn);
    card.appendChild(actions);
    overlay.appendChild(card);
    overlay.onclick = (e) => { if (e.target === overlay) { overlay.remove(); activeModal = null; } };
    document.body.appendChild(overlay);
    activeModal = overlay;
  }

  let _mountInFlight = false;
  let _pillCheckTimer = null;

  function findPillEl() {
    return (typeof document !== 'undefined' && typeof document.getElementById === 'function')
      ? document.getElementById('ag-send-handoff-pill')
      : null;
  }

  async function mountReverseHandoffWidget({ provider, extractTranscriptFn }) {
    if (!document || !document.body || typeof document.body.appendChild !== 'function') return;
    if (findPillEl() || _mountInFlight) return;

    _mountInFlight = true;
    try {
      const tabCheck = await sendRuntimeMsg({ type: 'CHECK_IS_WORKER_TAB' });
      if (tabCheck && tabCheck.isWorkerTab) return; // Never clutter automation worker tabs
      if (!document.body || findPillEl()) return;

    const btn = document.createElement('button');
    btn.id = 'ag-send-handoff-pill';
    btn.textContent = 'Send to Antigravity';
    Object.assign(btn.style, {
      position: 'fixed',
      bottom: '22px',
      right: '20px',
      zIndex: '2147483646',
      background: '#4f46e5',
      color: '#ffffff',
      border: '1px solid #818cf8',
      borderRadius: '20px',
      padding: '8px 14px',
      fontSize: '12px',
      fontWeight: '600',
      fontFamily: 'system-ui, -apple-system, sans-serif',
      cursor: 'pointer',
      boxShadow: '0 4px 14px rgba(15, 23, 42, 0.35)'
    });
    btn.onclick = () => openReverseHandoffModal(provider, extractTranscriptFn);
    document.body.appendChild(btn);
    } finally {
      _mountInFlight = false;
    }
  }

  function ensureReverseHandoffWidgetMounted({ provider, extractTranscriptFn }) {
    const resolvedFn = typeof extractTranscriptFn === 'function'
      ? extractTranscriptFn
      : (() => ({
          provider,
          chatUrl: (typeof window !== 'undefined' && window.location && window.location.href) || '',
          isTemporary: true,
          transcript: []
        }));

    root.__agHandoffMountOpts = { provider, extractTranscriptFn: resolvedFn };

    const tryMount = () => {
      if (typeof document === 'undefined' || !document.body || typeof document.body.appendChild !== 'function') return;
      if (!findPillEl()) {
        void mountReverseHandoffWidget(root.__agHandoffMountOpts);
      }
    };

    tryMount();
    if (typeof document !== 'undefined' && !document.body && typeof document.addEventListener === 'function') {
      document.addEventListener('DOMContentLoaded', tryMount, { once: true });
    }

    if (typeof MutationObserver === 'function' && typeof document !== 'undefined' && document.body && typeof document.body.appendChild === 'function' && !root.__agHandoffObserver) {
      let debounce = null;
      const schedule = () => {
        if (debounce) return;
        debounce = setTimeout(() => {
          debounce = null;
          tryMount();
        }, 15);
      };
      try {
        const obs = new MutationObserver(() => {
          if (typeof document !== 'undefined' && document.body && !findPillEl()) {
            schedule();
          }
        });
        obs.observe(document.body, { childList: true });
        root.__agHandoffObserver = obs;
      } catch {}
    }

    if (typeof window !== 'undefined' && typeof window.addEventListener === 'function' && !root.__agHandoffNavBound) {
      root.__agHandoffNavBound = true;
      try { window.addEventListener('popstate', tryMount); } catch {}
    }

    if (!_pillCheckTimer && typeof setInterval === 'function') {
      _pillCheckTimer = setInterval(tryMount, 3000);
    }
  }

  root.__agHandoffUI = {
    normalizeTranscriptTurns,
    sortDomItemsInOrder,
    buildOrderedTranscript,
    isSavedChatUrl,
    buildHandoffPayload,
    openReverseHandoffModal,
    mountReverseHandoffWidget,
    ensureReverseHandoffWidgetMounted
  };
})(typeof globalThis !== 'undefined' ? globalThis : this);
