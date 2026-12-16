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

  function sendRuntimeMsg(msg, timeoutMs = 0) {
    return new Promise((resolve) => {
      let settled = false;
      const done = (val) => {
        if (settled) return;
        settled = true;
        resolve(val || {});
      };
      const timer = timeoutMs > 0 && typeof setTimeout === 'function'
        ? setTimeout(() => done({ ok: false, timedOut: true }), timeoutMs)
        : null;
      try {
        chrome.runtime.sendMessage(msg, (res) => {
          void (chrome.runtime && chrome.runtime.lastError);
          if (timer && typeof clearTimeout === 'function') clearTimeout(timer);
          done(res);
        });
      } catch (err) {
        if (timer && typeof clearTimeout === 'function') clearTimeout(timer);
        done({ ok: false, error: err.message });
      }
    });
  }

  let activeModal = null;
  const AG_UI_VERSION = 'v5-brand-black';

  function ensureLiquidGlassStyles() {
    try {
      if (!document || typeof document.createElement !== 'function') return;
      const existing = document.getElementById && document.getElementById('ag-liquid-glass-css');
      if (existing) {
        const curCssVer = existing.__agUiVer ?? existing.getAttribute?.('data-ag-ui-ver');
        if (curCssVer === AG_UI_VERSION) return;
        existing.remove?.();
      }
      const host = document.head || document.documentElement;
      if (!host || typeof host.appendChild !== 'function') return;
      const style = document.createElement('style');
      style.id = 'ag-liquid-glass-css';
      style.__agUiVer = AG_UI_VERSION;
      style.setAttribute?.('data-ag-ui-ver', AG_UI_VERSION);
      style.textContent = `
        @keyframes ag-island-in {
          from { opacity: 0; transform: translateY(-4px) scale(0.94); }
          to { opacity: 1; transform: translateY(0) scale(1); }
        }
        @keyframes ag-spin {
          to { transform: rotate(360deg); }
        }
        body #ag-dynamic-island.ag-liquid-island,
        .ag-liquid-island {
          position: fixed;
          top: 14px;
          left: 108px;
          z-index: 2147483646;
          display: inline-flex;
          align-items: center;
          gap: 6px;
          padding: 0;
          margin: 0;
          background: transparent;
          border: none;
          box-shadow: none;
          backdrop-filter: none;
          -webkit-backdrop-filter: none;
          touch-action: none;
          pointer-events: auto;
          opacity: 1;
          visibility: visible;
          font-family: -apple-system, BlinkMacSystemFont, "SF Pro Text", "Segoe UI", system-ui, sans-serif;
          transition: top 180ms cubic-bezier(0.32, 0.72, 0, 1), left 180ms cubic-bezier(0.32, 0.72, 0, 1);
          animation: ag-island-in 220ms cubic-bezier(0.32, 0.72, 0, 1);
          box-sizing: border-box;
        }
        body #ag-dynamic-island button.ag-liquid-btn,
        body button#ag-send-handoff-pill.ag-liquid-btn,
        .ag-liquid-btn {
          appearance: none;
          -webkit-appearance: none;
          position: relative;
          display: inline-flex;
          align-items: center;
          justify-content: center;
          width: 28px;
          height: 28px;
          min-width: 28px;
          min-height: 28px;
          padding: 0;
          margin: 0;
          border-radius: 50%;
          font-family: -apple-system, BlinkMacSystemFont, "SF Pro Text", "Segoe UI", system-ui, sans-serif;
          font-size: 12px;
          font-weight: 600;
          letter-spacing: -0.01em;
          line-height: 1;
          white-space: nowrap;
          cursor: pointer;
          opacity: 1;
          visibility: visible;
          background-color: rgba(15, 15, 17, 0.9);
          background-image:
            radial-gradient(64% 48% at 30% 18%, rgba(255, 255, 255, 0.28) 0%, rgba(255, 255, 255, 0.06) 44%, transparent 72%),
            radial-gradient(50% 40% at 72% 86%, rgba(255, 255, 255, 0.1) 0%, transparent 65%),
            linear-gradient(155deg, rgba(42, 42, 46, 0.92) 0%, rgba(16, 16, 18, 0.95) 54%, rgba(6, 6, 8, 0.97) 100%);
          backdrop-filter: none;
          -webkit-backdrop-filter: none;
          border: 1px solid rgba(255, 255, 255, 0.18);
          box-shadow:
            inset 0 1px 0.5px rgba(255, 255, 255, 0.3),
            inset 0 -1px 1px rgba(0, 0, 0, 0.45),
            0 2px 8px -2px rgba(0, 0, 0, 0.34),
            0 1px 2px rgba(0, 0, 0, 0.22);
          color: rgba(255, 255, 255, 0.94);
          transition: transform 160ms cubic-bezier(0.32, 0.72, 0, 1), border-color 180ms ease, box-shadow 180ms ease, opacity 180ms ease;
        }
        body #ag-dynamic-island button.ag-liquid-btn svg,
        body button#ag-send-handoff-pill.ag-liquid-btn svg,
        .ag-liquid-btn svg {
          width: 13px;
          height: 13px;
          display: block;
          flex-shrink: 0;
          stroke: currentColor;
          fill: none;
          opacity: 1;
          visibility: visible;
          pointer-events: none;
        }
        body #ag-dynamic-island[data-busy="true"] #ag-continue-account-pill::after {
          content: "";
          position: absolute;
          inset: -3px;
          border-radius: 50%;
          border: 1.5px solid rgba(255, 255, 255, 0.2);
          border-top-color: #ffffff;
          animation: ag-spin 650ms linear infinite;
          pointer-events: none;
        }
        body button.ag-liquid-btn.ag-liquid-btn--full,
        .ag-liquid-btn--full {
          width: 100%;
          height: 34px;
          padding: 0 14px;
          border-radius: 9999px;
          gap: 7px;
        }
        body #ag-dynamic-island button.ag-liquid-btn:hover:not(:disabled),
        body button#ag-send-handoff-pill.ag-liquid-btn:hover:not(:disabled),
        .ag-liquid-btn:hover:not(:disabled) {
          transform: translateY(-0.5px) scale(1.07);
          border-color: rgba(255, 255, 255, 0.32);
          box-shadow:
            inset 0 1px 0.5px rgba(255, 255, 255, 0.4),
            inset 0 -1px 1px rgba(0, 0, 0, 0.5),
            0 5px 14px -3px rgba(0, 0, 0, 0.42),
            0 1px 3px rgba(0, 0, 0, 0.26);
        }
        .ag-liquid-btn:active:not(:disabled) {
          transform: scale(0.93);
        }
        .ag-liquid-btn:focus-visible {
          outline: 2px solid rgba(24, 24, 27, 0.75);
          outline-offset: 2px;
        }
        .ag-liquid-btn:disabled {
          opacity: 0.7;
          cursor: progress;
        }
        body #ag-dynamic-island button.ag-liquid-btn[data-theme="light"],
        body button#ag-send-handoff-pill.ag-liquid-btn[data-theme="light"],
        .ag-liquid-btn[data-theme="light"] {
          background-color: rgba(18, 18, 20, 0.9);
          background-image:
            radial-gradient(64% 48% at 30% 18%, rgba(255, 255, 255, 0.26) 0%, rgba(255, 255, 255, 0.06) 44%, transparent 72%),
            radial-gradient(50% 40% at 72% 86%, rgba(255, 255, 255, 0.08) 0%, transparent 65%),
            linear-gradient(155deg, rgba(44, 44, 48, 0.92) 0%, rgba(16, 16, 18, 0.95) 54%, rgba(6, 6, 8, 0.97) 100%);
          color: rgba(255, 255, 255, 0.95);
          border: 1px solid rgba(0, 0, 0, 0.24);
          box-shadow:
            inset 0 1px 0.5px rgba(255, 255, 255, 0.28),
            inset 0 -1px 1px rgba(0, 0, 0, 0.42),
            0 2px 8px -2px rgba(0, 0, 0, 0.24),
            0 1px 2px rgba(0, 0, 0, 0.16);
        }
        body #ag-dynamic-island button.ag-liquid-btn[data-theme="light"]:hover:not(:disabled),
        body button#ag-send-handoff-pill.ag-liquid-btn[data-theme="light"]:hover:not(:disabled),
        .ag-liquid-btn[data-theme="light"]:hover:not(:disabled) {
          border-color: rgba(0, 0, 0, 0.42);
        }
        .ag-liquid-standalone {
          position: fixed;
          top: 14px;
          left: 108px;
          z-index: 2147483646;
          touch-action: none;
        }
        .ag-liquid-banner {
          position: fixed;
          top: 52px;
          left: 16px;
          z-index: 2147483647;
          width: 304px;
          background:
            radial-gradient(85% 45% at 18% 0%, rgba(255, 255, 255, 0.14) 0%, transparent 60%),
            linear-gradient(160deg, rgba(20, 20, 23, 0.96) 0%, rgba(10, 10, 12, 0.98) 100%);
          backdrop-filter: none;
          -webkit-backdrop-filter: none;
          color: #f8fafc;
          border: 1px solid rgba(255, 255, 255, 0.18);
          border-radius: 18px;
          padding: 13px 15px;
          font-family: -apple-system, BlinkMacSystemFont, "SF Pro Text", "Segoe UI", system-ui, sans-serif;
          box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.24), 0 16px 36px -10px rgba(0, 0, 0, 0.46);
          animation: ag-island-in 220ms cubic-bezier(0.32, 0.72, 0, 1);
          box-sizing: border-box;
        }
        .ag-liquid-toast {
          position: fixed;
          top: 52px;
          left: 16px;
          z-index: 2147483647;
          background:
            radial-gradient(80% 50% at 20% 0%, rgba(255, 255, 255, 0.16) 0%, transparent 62%),
            linear-gradient(155deg, rgba(20, 20, 23, 0.96) 0%, rgba(10, 10, 12, 0.98) 100%);
          backdrop-filter: none;
          -webkit-backdrop-filter: none;
          color: #f8fafc;
          border: 1px solid rgba(255, 255, 255, 0.2);
          box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.28), 0 12px 28px rgba(0, 0, 0, 0.36);
          padding: 9px 14px;
          border-radius: 9999px;
          font-size: 12px;
          font-weight: 600;
          font-family: -apple-system, BlinkMacSystemFont, "SF Pro Text", "Segoe UI", system-ui, sans-serif;
          animation: ag-island-in 200ms cubic-bezier(0.32, 0.72, 0, 1);
        }
        @media (prefers-reduced-motion: reduce) {
          .ag-liquid-island, .ag-liquid-btn, .ag-liquid-banner, .ag-liquid-toast {
            transition: none !important;
            animation: none !important;
          }
        }
      `;
      host.appendChild(style);
    } catch {}
  }

  function makeSvgIcon(kind) {
    try {
      if (!document || typeof document.createElementNS !== 'function') return null;
      const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
      svg.setAttribute('width', '13');
      svg.setAttribute('height', '13');
      svg.setAttribute('viewBox', '0 0 24 24');
      svg.setAttribute('fill', 'none');
      svg.setAttribute('stroke', 'currentColor');
      svg.setAttribute('stroke-width', '2');
      svg.setAttribute('stroke-linecap', 'round');
      svg.setAttribute('stroke-linejoin', 'round');
      svg.setAttribute('aria-hidden', 'true');
      const d = kind === 'switch'
        ? ['M16 3h5v5', 'M21 3l-7 7', 'M8 21H3v-5', 'M3 21l7-7']
        : ['M22 2L11 13', 'M22 2l-7 20-4-9-9-4 20-7z'];
      for (const pathData of d) {
        const p = document.createElementNS('http://www.w3.org/2000/svg', 'path');
        p.setAttribute('d', pathData);
        svg.appendChild(p);
      }
      return svg;
    } catch {
      return null;
    }
  }

  function setIconOnlyButton(btn, iconKind, tooltipText) {
    if (!btn) return;
    btn.title = tooltipText;
    btn.setAttribute?.('aria-label', tooltipText);
    const svg = makeSvgIcon(iconKind);
    if (svg && typeof btn.appendChild === 'function') {
      btn.textContent = '';
      btn.appendChild(svg);
    } else if (!btn.children || btn.children.length === 0) {
      btn.textContent = '';
    }
  }

  function setButtonLabel(btn, iconKind, labelText) {
    if (!btn) return;
    const labelSpan = btn.querySelector?.('.ag-btn-label');
    if (labelSpan) {
      labelSpan.textContent = labelText;
      return;
    }
    const svg = makeSvgIcon(iconKind);
    if (svg && typeof btn.appendChild === 'function' && typeof document.createElement === 'function') {
      const span = document.createElement('span');
      span.className = 'ag-btn-label';
      span.textContent = labelText;
      btn.textContent = '';
      btn.appendChild(svg);
      btn.appendChild(span);
      return;
    }
    btn.textContent = labelText;
  }

  function showToast(text, isError = false) {
    if (!document || !document.body || typeof document.body.appendChild !== 'function') return;
    ensureLiquidGlassStyles();
    const old = document.getElementById('ag-handoff-toast');
    if (old) old.remove();
    const el = document.createElement('div');
    el.id = 'ag-handoff-toast';
    el.className = 'ag-liquid-toast';
    el.textContent = text;
    Object.assign(el.style, {
      position: 'fixed',
      top: '52px',
      left: '16px',
      zIndex: '2147483647',
      background: isError ? 'rgba(127, 29, 29, 0.94)' : 'rgba(16, 16, 19, 0.94)',
      border: isError ? '1px solid rgba(248, 113, 113, 0.5)' : '1px solid rgba(255, 255, 255, 0.2)',
      color: '#f8fafc',
      padding: '9px 14px',
      borderRadius: '9999px',
      fontSize: '12px',
      fontWeight: '600',
      fontFamily: '-apple-system, BlinkMacSystemFont, "SF Pro Text", "Segoe UI", system-ui, sans-serif'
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
    Object.assign(errText.style, { color: '#f87171', fontSize: '11px', marginBottom: '8px', display: projectsRes && projectsRes.ok === false && projectsRes.error ? 'block' : 'none' });
    if (projectsRes && projectsRes.ok === false && projectsRes.error) {
      errText.textContent = projectsRes.error;
    }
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
        showToast(`Saved ${resp.handoffId} to ${resp.targetWorkspace || resp.projectName}! Trigger copied (Ctrl+V in Antigravity)`);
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
  let _continuationBusy = false;
  const _dismissedLimitUrls = new Set();

  function findPillEl() {
    return (typeof document !== 'undefined' && typeof document.getElementById === 'function')
      ? document.getElementById('ag-send-handoff-pill')
      : null;
  }

  function findLimitBannerEl() {
    return (typeof document !== 'undefined' && typeof document.getElementById === 'function')
      ? document.getElementById('ag-limit-banner')
      : null;
  }

  async function runContinueHandler(btnEl, opts) {
    if (_continuationBusy || typeof opts?.onContinueInNextAccount !== 'function') return;
    _continuationBusy = true;
    const origText = btnEl ? btnEl.textContent : '';
    const island = document.getElementById('ag-dynamic-island');
    if (island) island.setAttribute('data-busy', 'true');
    const updateLabel = (txt) => {
      try {
        const pill = document.getElementById('ag-continue-account-pill');
        const bannerBtn = document.getElementById('ag-limit-banner-btn');
        if (pill) {
          pill.title = txt;
          pill.setAttribute?.('aria-label', txt);
          pill.disabled = true;
        }
        if (bannerBtn) { setButtonLabel(bannerBtn, 'switch', txt); bannerBtn.disabled = true; }
      } catch {}
    };
    try {
      updateLabel('Starting...');
      const res = await opts.onContinueInNextAccount((statusMsg) => {
        if (statusMsg) updateLabel(statusMsg);
      });
      if (!res || !res.ok) {
        const msg = res?.copiedFallback
          ? `${res.error} Compressed brief copied to clipboard.`
          : (res?.error || 'Could not continue chat in next account.');
        showToast(msg, true);
      }
    } catch (err) {
      showToast(err?.message || 'Account continuation failed.', true);
    } finally {
      _continuationBusy = false;
      if (island) island.setAttribute('data-busy', 'false');
      try {
        const pill = document.getElementById('ag-continue-account-pill');
        const bannerBtn = document.getElementById('ag-limit-banner-btn');
        if (pill) {
          pill.title = 'Continue in Next Account';
          pill.setAttribute?.('aria-label', 'Continue in Next Account');
          pill.disabled = false;
        }
        if (bannerBtn) { setButtonLabel(bannerBtn, 'switch', 'Continue in Next Account'); bannerBtn.disabled = false; }
        if (btnEl && btnEl !== pill && btnEl !== bannerBtn && origText) {
          btnEl.textContent = origText;
          btnEl.disabled = false;
        }
      } catch {}
    }
  }

  function maybeShowLimitBanner(opts) {
    if (!document || !document.body || typeof opts?.detectLimitFn !== 'function') return;
    if (typeof opts?.onContinueInNextAccount !== 'function') return;
    if (!findPillEl()) return; // Only show on personal non-worker tabs where dock mounted

    const curUrl = (typeof window !== 'undefined' && window.location && window.location.href) || '';
    if (!/\/chat\//i.test(curUrl) || _dismissedLimitUrls.has(curUrl)) {
      const stale = findLimitBannerEl();
      if (stale && _dismissedLimitUrls.has(curUrl)) stale.remove();
      return;
    }

    const errState = opts.detectLimitFn();
    if (!errState || (!errState.rateLimited && !errState.tooLong)) return;
    if (findLimitBannerEl()) return;

    ensureLiquidGlassStyles();
    const banner = document.createElement('div');
    banner.id = 'ag-limit-banner';
    banner.className = 'ag-liquid-banner';
    Object.assign(banner.style, {
      position: 'fixed',
      top: '52px',
      left: '16px',
      zIndex: '2147483647',
      width: '304px',
      background: 'linear-gradient(160deg, rgba(255, 255, 255, 0.12) 0%, rgba(16, 16, 19, 0.96) 50%, rgba(10, 10, 12, 0.98) 100%)',
      color: '#f8fafc',
      border: '1px solid rgba(255, 255, 255, 0.22)',
      borderRadius: '18px',
      padding: '13px 15px',
      fontFamily: '-apple-system, BlinkMacSystemFont, "SF Pro Text", "Segoe UI", system-ui, sans-serif'
    });

    const topRow = document.createElement('div');
    Object.assign(topRow.style, { display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '6px' });
    const titleEl = document.createElement('div');
    titleEl.textContent = errState.tooLong ? 'Chat length limit reached' : 'Claude limit reached';
    Object.assign(titleEl.style, { fontSize: '13px', fontWeight: '700', color: '#fbbf24' });
    const closeBtn = document.createElement('button');
    closeBtn.textContent = '×';
    closeBtn.setAttribute('aria-label', 'Dismiss');
    Object.assign(closeBtn.style, { background: 'transparent', border: 'none', color: '#94a3b8', fontSize: '16px', lineHeight: '1', cursor: 'pointer', padding: '0 2px' });
    closeBtn.onclick = () => {
      _dismissedLimitUrls.add(curUrl);
      banner.remove();
    };
    topRow.appendChild(titleEl);
    topRow.appendChild(closeBtn);

    const descEl = document.createElement('div');
    descEl.textContent = 'Switch cleanly to your next Claude account without losing any details.';
    Object.assign(descEl.style, { fontSize: '11.5px', color: '#cbd5e1', lineHeight: '1.42', marginBottom: '10px' });

    const goBtn = document.createElement('button');
    goBtn.id = 'ag-limit-banner-btn';
    goBtn.className = 'ag-liquid-btn ag-liquid-btn--full';
    Object.assign(goBtn.style, { width: '100%', justifyContent: 'center' });
    setButtonLabel(goBtn, 'switch', 'Continue in Next Account');
    goBtn.onclick = () => { void runContinueHandler(goBtn, opts); };

    banner.appendChild(topRow);
    banner.appendChild(descEl);
    banner.appendChild(goBtn);
    document.body.appendChild(banner);
  }

  function detectSurfaceTheme() {
    try {
      const parseOpaqueBg = (bgStr) => {
        const m = String(bgStr || '').match(/rgba?\(\s*([\d.]+)\s*[,\s]\s*([\d.]+)\s*[,\s]\s*([\d.]+)(?:\s*[,/]\s*([\d.]+))?\s*\)/i);
        if (!m) return null;
        const alpha = m[4] !== undefined ? Number(m[4]) : 1;
        if (!Number.isFinite(alpha) || alpha <= 0.08) return null;
        const lum = (0.2126 * Number(m[1]) + 0.7152 * Number(m[2]) + 0.0722 * Number(m[3])) / 255;
        return lum > 0.52 ? 'light' : 'dark';
      };

      const checkChain = (startEl) => {
        let cur = startEl;
        let steps = 0;
        while (cur && steps < 10) {
          if (typeof window !== 'undefined' && typeof window.getComputedStyle === 'function') {
            const bg = window.getComputedStyle(cur)?.backgroundColor;
            const parsed = parseOpaqueBg(bg);
            if (parsed) return parsed;
          }
          cur = cur.parentElement;
          steps++;
        }
        return null;
      };

      if (typeof document !== 'undefined') {
        const hitEl = typeof document.elementFromPoint === 'function' ? document.elementFromPoint(48, 28) : null;
        const fromHit = checkChain(hitEl);
        if (fromHit) return fromHit;

        for (const sel of ['nav', 'aside', 'main']) {
          const el = typeof document.querySelector === 'function' ? document.querySelector(sel) : null;
          const found = checkChain(el);
          if (found) return found;
        }
        const fromBody = checkChain(document.body);
        if (fromBody) return fromBody;
        const fromDoc = checkChain(document.documentElement);
        if (fromDoc) return fromDoc;

        const attrStr = `${document.documentElement?.className || ''} ${document.documentElement?.getAttribute?.('data-theme') || ''} ${document.documentElement?.getAttribute?.('data-mode') || ''} ${document.body?.className || ''}`;
        if (/\blight\b/i.test(attrStr)) return 'light';
        if (/\bdark\b/i.test(attrStr)) return 'dark';
      }
      if (typeof window !== 'undefined' && typeof window.matchMedia === 'function') {
        return window.matchMedia('(prefers-color-scheme: light)').matches ? 'light' : 'dark';
      }
      return 'dark';
    } catch {
      return 'dark';
    }
  }

  function computeTopLeftBrandPosition(provider, dockWidth = 62, dockHeight = 28) {
    const fallback = { top: 14, left: provider === 'gemini' ? 168 : 108 };
    try {
      if (typeof document === 'undefined' || typeof document.querySelectorAll !== 'function') return fallback;
      const isVisibleRect = (r) => Boolean(r && r.width > 0 && r.height > 0 && r.top >= 0 && r.top <= 76 && r.left >= 0 && r.left <= 300);

      let brandRect = null;
      let toggleRect = null;
      let collapsedTopLeftRect = null;
      const brandSelectors = provider === 'gemini'
        ? 'header a, nav a, [data-testid*="logo" i], a[aria-label*="Gemini" i]'
        : 'nav a, aside a, header a, nav span, aside span, a[href="/"], a[href="/new"], a[aria-label*="Claude" i]';

      for (const el of document.querySelectorAll(brandSelectors)) {
        if (!el || typeof el.getBoundingClientRect !== 'function') continue;
        if (el.id && String(el.id).startsWith('ag-')) continue;
        const r = el.getBoundingClientRect();
        if (!isVisibleRect(r) || r.width < 22 || r.width > 175 || r.left > 170) continue;
        const txt = String(el.textContent || el.getAttribute?.('aria-label') || '').trim();
        if (provider === 'claude') {
          if (/^claude$/i.test(txt) || (/\bclaude\b/i.test(txt) && txt.length <= 24)) {
            brandRect = r;
            if (/^claude$/i.test(txt)) break;
          }
        } else if (/\bgemini\b/i.test(txt)) {
          brandRect = r;
          break;
        }
      }

      if (brandRect) {
        const brandMidY = brandRect.top + brandRect.height / 2;
        for (const btn of document.querySelectorAll('nav button, aside button, header button')) {
          if (!btn || typeof btn.getBoundingClientRect !== 'function') continue;
          if (btn.id && String(btn.id).startsWith('ag-')) continue;
          const r = btn.getBoundingClientRect();
          if (!isVisibleRect(r) || r.width > 56 || r.left <= brandRect.right || r.left > 290) continue;
          if (Math.abs((r.top + r.height / 2) - brandMidY) <= 22) {
            if (!toggleRect || r.left < toggleRect.left) toggleRect = r;
          }
        }
        let left = Math.round(brandRect.right + 10);
        if (toggleRect && left + dockWidth > toggleRect.left - 6) {
          left = Math.max(Math.round(brandRect.right + 4), Math.round(toggleRect.left - dockWidth - 6));
        }
        const top = Math.max(8, Math.round(brandRect.top + (brandRect.height - dockHeight) / 2));
        return { top, left };
      }

      for (const btn of document.querySelectorAll('nav button, aside button, header button, nav a, aside a')) {
        if (!btn || typeof btn.getBoundingClientRect !== 'function') continue;
        if (btn.id && String(btn.id).startsWith('ag-')) continue;
        const r = btn.getBoundingClientRect();
        if (isVisibleRect(r) && r.left <= 68 && r.top <= 56 && r.width <= 54) {
          collapsedTopLeftRect = r;
          break;
        }
      }
      if (collapsedTopLeftRect) {
        return {
          top: Math.max(8, Math.round(collapsedTopLeftRect.top + (collapsedTopLeftRect.height - dockHeight) / 2)),
          left: Math.round(collapsedTopLeftRect.right + 10)
        };
      }
      return fallback;
    } catch {
      return fallback;
    }
  }

  function applyAutoBrandDockPosition(el, provider, isDual = true) {
    try {
      if (!el?.style || el.__agManuallyDragged) return;
      if (typeof localStorage !== 'undefined' && localStorage.getItem('ag_glass_dock_top_left_pos')) return;
      const pos = computeTopLeftBrandPosition(provider, isDual ? 62 : 28, 28);
      el.style.top = `${pos.top}px`;
      el.style.left = `${pos.left}px`;
      el.style.bottom = 'auto';
      el.style.right = 'auto';
    } catch {}
  }

  async function mountReverseHandoffWidget({ provider, extractTranscriptFn, onContinueInNextAccount, detectLimitFn }) {
    if (!document || !document.body || typeof document.body.appendChild !== 'function') return;
    if (findPillEl() || _mountInFlight) return;

    _mountInFlight = true;
    try {
      const tabCheck = await sendRuntimeMsg({ type: 'CHECK_IS_WORKER_TAB' }, 800);
      if (tabCheck && tabCheck.isWorkerTab) return; // Never clutter automation worker tabs
      if (!document.body || findPillEl()) return;

      ensureLiquidGlassStyles();
      const staleIsland = document.getElementById('ag-dynamic-island');
      if (staleIsland && typeof staleIsland.remove === 'function') staleIsland.remove();

      const hasDualActions = typeof onContinueInNextAccount === 'function';
      const island = hasDualActions ? document.createElement('div') : null;
      const canUseIsland = Boolean(island && typeof island.appendChild === 'function');

      const btn = document.createElement('button');
      btn.id = 'ag-send-handoff-pill';

      const theme = detectSurfaceTheme();

      const applySavedDockPosition = (el) => {
        try {
          if (typeof localStorage === 'undefined' || !el?.style) return false;
          const raw = localStorage.getItem('ag_glass_dock_top_left_pos');
          if (!raw) return false;
          const pos = JSON.parse(raw);
          const maxLeft = Math.max(8, (window.innerWidth || 1200) - 80);
          const maxTop = Math.max(8, (window.innerHeight || 800) - 40);
          if (Number.isFinite(pos?.top) && Number.isFinite(pos?.left)) {
            el.style.top = `${Math.min(maxTop, Math.max(8, pos.top))}px`;
            el.style.left = `${Math.min(maxLeft, Math.max(8, pos.left))}px`;
            el.style.bottom = 'auto';
            el.style.right = 'auto';
            return true;
          }
          return false;
        } catch {
          return false;
        }
      };

      const makeDockDraggable = (el) => {
        try {
          if (!el || typeof el.addEventListener !== 'function') return;
          let dragState = null;
          let suppressNextClick = false;
          el.addEventListener('pointerdown', (ev) => {
            if (ev.button !== 0) return;
            const rect = el.getBoundingClientRect ? el.getBoundingClientRect() : null;
            if (!rect) return;
            dragState = {
              startX: ev.clientX,
              startY: ev.clientY,
              origTop: rect.top,
              origLeft: rect.left,
              moved: false
            };
          });
          window.addEventListener('pointermove', (ev) => {
            if (!dragState) return;
            const dx = ev.clientX - dragState.startX;
            const dy = ev.clientY - dragState.startY;
            if (!dragState.moved && Math.hypot(dx, dy) < 6) return;
            dragState.moved = true;
            suppressNextClick = true;
            el.style.transition = 'none';
            const maxTop = Math.max(8, (window.innerHeight || 800) - 40);
            const maxLeft = Math.max(8, (window.innerWidth || 1200) - 80);
            const nextTop = Math.min(maxTop, Math.max(8, dragState.origTop + dy));
            const nextLeft = Math.min(maxLeft, Math.max(8, dragState.origLeft + dx));
            el.style.top = `${Math.round(nextTop)}px`;
            el.style.left = `${Math.round(nextLeft)}px`;
            el.style.bottom = 'auto';
            el.style.right = 'auto';
          });
          window.addEventListener('pointerup', () => {
            if (!dragState) return;
            const wasMoved = dragState.moved;
            dragState = null;
            el.style.transition = '';
            if (wasMoved) {
              el.__agManuallyDragged = true;
              try {
                localStorage.setItem('ag_glass_dock_top_left_pos', JSON.stringify({
                  top: parseFloat(el.style.top) || 14,
                  left: parseFloat(el.style.left) || 108
                }));
              } catch {}
              setTimeout(() => { suppressNextClick = false; }, 60);
            }
          });
          el.addEventListener('click', (ev) => {
            if (suppressNextClick) {
              ev.preventDefault?.();
              ev.stopPropagation?.();
            }
          }, true);
        } catch {}
      };

      if (canUseIsland) {
        island.id = 'ag-dynamic-island';
        island.className = 'ag-liquid-island';
        island.__agUiVer = AG_UI_VERSION;
        island.setAttribute?.('data-busy', 'false');
        island.setAttribute?.('data-ag-ui-ver', AG_UI_VERSION);
        Object.assign(island.style, {
          position: 'fixed',
          top: '14px',
          left: '108px',
          zIndex: '2147483646',
          display: 'inline-flex',
          alignItems: 'center',
          gap: '6px',
          padding: '0',
          background: 'transparent',
          border: 'none',
          boxShadow: 'none',
          opacity: '1',
          visibility: 'visible'
        });
        if (!applySavedDockPosition(island)) {
          applyAutoBrandDockPosition(island, provider, true);
        }
        makeDockDraggable(island);

        const contBtn = document.createElement('button');
        contBtn.id = 'ag-continue-account-pill';
        contBtn.className = 'ag-liquid-btn';
        contBtn.__agUiVer = AG_UI_VERSION;
        contBtn.setAttribute?.('data-theme', theme);
        contBtn.setAttribute?.('data-ag-ui-ver', AG_UI_VERSION);
        setIconOnlyButton(contBtn, 'switch', 'Continue in Next Account');
        contBtn.onclick = () => { void runContinueHandler(contBtn, { onContinueInNextAccount, detectLimitFn }); };
        island.appendChild(contBtn);

        btn.className = 'ag-liquid-btn';
        btn.__agUiVer = AG_UI_VERSION;
        btn.setAttribute?.('data-theme', theme);
        btn.setAttribute?.('data-ag-ui-ver', AG_UI_VERSION);
        setIconOnlyButton(btn, 'send', 'Send to Antigravity');
        btn.onclick = () => openReverseHandoffModal(provider, extractTranscriptFn);
        island.appendChild(btn);
        document.body.appendChild(island);
        return;
      }

      btn.className = 'ag-liquid-btn ag-liquid-standalone';
      btn.__agUiVer = AG_UI_VERSION;
      btn.setAttribute?.('data-theme', theme);
      btn.setAttribute?.('data-ag-ui-ver', AG_UI_VERSION);
      Object.assign(btn.style, {
        position: 'fixed',
        top: '14px',
        left: '108px',
        zIndex: '2147483646'
      });
      if (!applySavedDockPosition(btn)) {
        applyAutoBrandDockPosition(btn, provider, false);
      }
      makeDockDraggable(btn);
      setIconOnlyButton(btn, 'send', 'Send to Antigravity');
      btn.onclick = () => openReverseHandoffModal(provider, extractTranscriptFn);
      document.body.appendChild(btn);
    } finally {
      _mountInFlight = false;
    }
  }

  function ensureReverseHandoffWidgetMounted({ provider, extractTranscriptFn, onContinueInNextAccount, detectLimitFn }) {
    const resolvedFn = typeof extractTranscriptFn === 'function'
      ? extractTranscriptFn
      : (() => ({
          provider,
          chatUrl: (typeof window !== 'undefined' && window.location && window.location.href) || '',
          isTemporary: true,
          transcript: []
        }));

    root.__agHandoffMountOpts = {
      provider,
      extractTranscriptFn: resolvedFn,
      onContinueInNextAccount,
      detectLimitFn
    };

    const tryMount = () => {
      if (typeof document === 'undefined' || !document.body || typeof document.body.appendChild !== 'function') return;
      const existingPill = findPillEl();
      const existingVer = existingPill?.__agUiVer ?? existingPill?.getAttribute?.('data-ag-ui-ver');
      const needsUpgrade = existingPill && (
        existingVer !== AG_UI_VERSION ||
        (typeof root.__agHandoffMountOpts?.onContinueInNextAccount === 'function' && !document.getElementById('ag-continue-account-pill'))
      );
      if (needsUpgrade) {
        try { document.getElementById('ag-dynamic-island')?.remove?.(); } catch {}
        try { existingPill.remove?.(); } catch {}
      }
      if (!findPillEl()) {
        void mountReverseHandoffWidget(root.__agHandoffMountOpts);
      } else {
        const islandEl = document.getElementById('ag-dynamic-island');
        const activeDock = islandEl || existingPill;
        if (activeDock) applyAutoBrandDockPosition(activeDock, root.__agHandoffMountOpts.provider, Boolean(islandEl));
        const curTheme = detectSurfaceTheme();
        try {
          document.getElementById('ag-continue-account-pill')?.setAttribute?.('data-theme', curTheme);
          document.getElementById('ag-send-handoff-pill')?.setAttribute?.('data-theme', curTheme);
        } catch {}
        maybeShowLimitBanner(root.__agHandoffMountOpts);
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
      try { window.addEventListener('resize', tryMount); } catch {}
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
    ensureReverseHandoffWidgetMounted,
    showToast
  };
})(typeof globalThis !== 'undefined' ? globalThis : this);
