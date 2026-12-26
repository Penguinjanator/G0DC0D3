'use strict';

(function initG0DBrowserLive() {
  let isOpenState = false;
  let isExpanded = false;
  let currentTaskId = null;
  let statusData = null;
  let browserSettings = { visibleWindow: false, liveMirror: true, autoOpenMirror: true };
  let settingsLoaded = false;
  let autoOpenedTaskIds = new Set();
  let recentActions = [];
  let consoleOpen = false;
  let modeBusy = false;
  let lastInteractionErrorAt = 0;
  let groundingOn = false;
  let groundingElements = [];
  let groundingViewport = { width: 1280, height: 800 };
  let lastDrawBox = null; // { ox, oy, drawW, drawH, vpW, vpH }

  // Live frame & reticle animation state
  let currentImg = null;
  let currentImgSeq = 0;
  let frameInFlight = false;
  let frameLoadGen = 0;
  let pendingFrameUrl = null;
  let pendingFrameSeq = 0;
  let reticle = null; // { x, y, action, label, bornAt, viewport }
  let rafId = null;
  let canvasResizeObserver = null;

  let lastConsoleHtml = null;
  let lastRibbonHtml = null;
  let copyFeedbackTimer = null;

  const esc = (s) => String(s ?? '')
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');

  function setTextIfChanged(el, nextText) {
    if (!el) return;
    const text = String(nextText ?? '');
    if (el.textContent !== text) el.textContent = text;
  }

  function copyUrl() {
    const url = statusData?.active && statusData?.url ? String(statusData.url) : '';
    if (!url) return;
    const markCopied = () => {
      const btn = document.getElementById('bl-copy-url');
      if (btn) {
        btn.classList.add('is-copied');
        btn.title = 'Copied URL';
        btn.setAttribute('aria-label', 'Copied URL');
        clearTimeout(copyFeedbackTimer);
        copyFeedbackTimer = setTimeout(() => {
          if (!btn.isConnected) return;
          btn.classList.remove('is-copied');
          btn.title = 'Copy URL';
          btn.setAttribute('aria-label', 'Copy URL');
        }, 1600);
      }
      if (typeof window.toast === 'function') window.toast('URL copied.');
    };
    const fallbackCopy = () => {
      const ta = document.createElement('textarea');
      ta.value = url;
      ta.setAttribute('readonly', '');
      ta.className = 'sr-only';
      document.body.appendChild(ta);
      ta.select();
      try {
        if (document.execCommand('copy')) markCopied();
      } catch {}
      ta.remove();
    };
    if (navigator.clipboard?.writeText) {
      navigator.clipboard.writeText(url).then(markCopied).catch(fallbackCopy);
    } else {
      fallbackCopy();
    }
  }

  const dockEl = () => document.getElementById('browser-dock');

  function motionReduced() {
    if (window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) return true;
    try { return Boolean(window.G0DQol?.get?.()?.pauseBackdrop); } catch { return false; }
  }

  function themePalette() {
    const cs = getComputedStyle(document.documentElement);
    const isLight = document.documentElement.dataset.theme === 'light';
    return {
      isLight,
      bg: cs.getPropertyValue('--surface').trim() || (isLight ? '#f4f2ee' : '#0f1012'),
      panel: cs.getPropertyValue('--panel').trim() || (isLight ? '#ffffff' : '#16171a'),
      line: cs.getPropertyValue('--line').trim() || (isLight ? 'rgba(20,24,31,0.12)' : 'rgba(255,255,255,0.1)'),
      text: cs.getPropertyValue('--text').trim() || (isLight ? '#18191b' : '#f4f4f6'),
      muted: cs.getPropertyValue('--text-muted').trim() || (isLight ? '#646873' : '#8d92a0'),
      violet: cs.getPropertyValue('--violet').trim() || (isLight ? '#6d28d9' : '#a78bfa'),
      sage: cs.getPropertyValue('--sage').trim() || (isLight ? '#15803d' : '#4ade80'),
      gold: '#fbbf24',
      coral: '#f87171',
    };
  }

  function ensureShell() {
    const dock = dockEl();
    if (!dock || dock.dataset.browserInit) return dock;
    dock.dataset.browserInit = '1';
    lastConsoleHtml = null;
    lastRibbonHtml = null;
    dock.innerHTML = `
      <div class="browser-dock-resizer" id="browser-dock-resizer" role="separator" aria-orientation="vertical" aria-label="Resize browser panel" title="Drag to resize · Double-click to reset" tabindex="0"></div>
      <header class="bl-header">
        <div class="bl-title-wrap">
          <span class="bl-live-dot" id="bl-live-dot" aria-hidden="true"></span>
          <div class="bl-title-copy">
            <div class="bl-title-row">
              <h2 class="bl-title">Browser</h2>
              <span class="bl-mode-chip hidden" id="bl-mode-chip">Standby</span>
            </div>
            <p class="bl-subtitle" id="bl-subtitle">Contained agent viewport</p>
          </div>
        </div>
        <div class="bl-header-actions">
          <button type="button" class="button button-secondary bl-action-btn bl-takeover-btn hidden" id="bl-takeover-toggle" title="Pause agent and click/type directly in this viewport (for logins, 2FA, or manual testing)"><svg class="bl-btn-ico" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M18 11V6a2 2 0 0 0-4 0v4"/><path d="M14 10V4a2 2 0 0 0-4 0v6"/><path d="M10 10.5V6a2 2 0 0 0-4 0v8"/><path d="M18 8a2 2 0 1 1 4 0v6a8 8 0 0 1-8 8h-2c-2.8 0-4.5-.9-5.9-2.4L3.3 16a2 2 0 0 1 2.8-2.8L8 15"/></svg><span>Take Over</span></button>
          <button type="button" class="button button-quiet bl-action-btn bl-mode-btn" id="bl-mode-toggle" title="Pop out into a separate Chromium window (or dock back into this panel)"><svg class="bl-btn-ico" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M15 3h6v6"/><path d="M10 14 21 3"/><path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"/></svg><span>Pop Out</span></button>
          <button type="button" class="icon-button bl-icon-btn" id="bl-expand" title="Expand or restore browser panel" aria-label="Expand browser panel" aria-pressed="false"><svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M15 3h6v6M9 21H3v-6M21 3l-7 7M3 21l7-7"/></svg></button>
          <button type="button" class="icon-button bl-icon-btn" id="bl-close" title="Close browser panel" aria-label="Close browser panel"><svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M18 6 6 18M6 6l12 12"/></svg></button>
        </div>
      </header>
      <div class="bl-url-bar">
        <svg class="bl-lock-icon" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="M3.6 9h16.8M3.6 15h16.8M12 3a14 14 0 0 1 0 18M12 3a14 14 0 0 0 0 18"/></svg>
        <code class="bl-url-text" id="bl-url-text">about:blank</code>
        <div class="bl-url-tools">
          <button type="button" class="button button-quiet bl-tool-btn bl-copy-url-btn hidden" id="bl-copy-url" title="Copy URL" aria-label="Copy URL"><svg class="bl-btn-ico bl-copy-ico" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="9" y="9" width="13" height="13" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg><svg class="bl-btn-ico bl-copied-ico" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20 6 9 17l-5-5"/></svg></button>
          <button type="button" class="button button-quiet bl-tool-btn bl-grounding-btn hidden" id="bl-grounding-toggle" aria-pressed="false" title="Toggle numbered element inspection boxes">Boxes</button>
          <button type="button" class="button button-quiet bl-tool-btn bl-console-btn hidden" id="bl-console-toggle" title="Toggle browser console &amp; network log">0 logs</button>
          <button type="button" class="button button-quiet bl-tool-btn bl-stop-btn hidden" id="bl-stop-session" title="Stop contained browser session">Stop</button>
        </div>
      </div>
      <div class="bl-takeover-banner hidden" id="bl-takeover-banner">
        <span><svg class="bl-btn-ico" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M18 11V6a2 2 0 0 0-4 0v4"/><path d="M14 10V4a2 2 0 0 0-4 0v6"/><path d="M10 10.5V6a2 2 0 0 0-4 0v8"/><path d="M18 8a2 2 0 1 1 4 0v6a8 8 0 0 1-8 8h-2c-2.8 0-4.5-.9-5.9-2.4L3.3 16a2 2 0 0 1 2.8-2.8L8 15"/></svg> <strong>You control this page.</strong> Click, type, paste or scroll. Agent browser actions are paused.</span>
        <button type="button" class="button button-primary" id="bl-resume-agent">▶ Resume Agent</button>
      </div>
      <div class="bl-window-banner hidden" id="bl-window-banner">
        <span>Visible Chromium window is open — click directly inside it for logins, 2FA, or 60fps interaction.</span>
        <button type="button" class="button button-quiet" id="bl-return-headless">Return to Headless</button>
      </div>
      <div class="bl-stage-wrap">
        <canvas id="browser-live-canvas" class="bl-canvas" aria-label="Live agent browser viewport"></canvas>
        <div class="bl-empty" id="bl-empty">
          <div class="bl-empty-icon" aria-hidden="true">◎</div>
          <strong>Browser preview</strong>
          <p>Ask the agent to open a page or test a local app. You’ll see it here.</p>
          <div class="bl-empty-actions">
            <button type="button" class="button button-secondary" id="bl-empty-mode-btn">Enable Visible Window by Default</button>
          </div>
        </div>
      </div>
      <div class="bl-console hidden" id="bl-console"></div>
      <footer class="bl-ribbon" id="bl-ribbon" aria-label="Recent browser actions">
        <span class="bl-ribbon-empty">Waiting for agent browser actions…</span>
      </footer>
    `;

    dock.addEventListener('click', (e) => {
      if (e.target.closest('#bl-close')) { close(); return; }
      if (e.target.closest('#bl-expand')) { toggleExpand(); return; }
      if (e.target.closest('#bl-copy-url')) { copyUrl(); return; }
      if (e.target.closest('#bl-mode-toggle')) { toggleWindowMode(); return; }
      if (e.target.closest('#bl-takeover-toggle')) { setTakeover(!statusData?.takeover); return; }
      if (e.target.closest('#bl-resume-agent')) { setTakeover(false); return; }
      if (e.target.closest('#bl-grounding-toggle')) { toggleGrounding(); return; }
      if (e.target.closest('#bl-return-headless')) { setWindowMode(false); return; }
      if (e.target.closest('#bl-empty-mode-btn')) { toggleDefaultVisibleWindow(); return; }
      if (e.target.closest('#bl-stop-session')) { stopSession(); return; }
      if (e.target.closest('#bl-console-toggle')) {
        consoleOpen = !consoleOpen;
        renderConsole();
      }
    });

    const resizerEl = dock.querySelector('#browser-dock-resizer');
    const BROWSER_WIDTH_KEY = 'g0dc0d3.browserDockWidth';
    const applyBrowserDockWidth = (px) => {
      if (px == null) {
        document.documentElement.style.removeProperty('--browser-dock-width');
        try { localStorage.removeItem(BROWSER_WIDTH_KEY); } catch {}
        return;
      }
      const maxW = Math.max(480, window.innerWidth - 360);
      const clamped = Math.round(Math.max(360, Math.min(maxW, px)));
      document.documentElement.style.setProperty('--browser-dock-width', `${clamped}px`);
      try { localStorage.setItem(BROWSER_WIDTH_KEY, String(clamped)); } catch {}
    };
    try {
      const savedW = Number(localStorage.getItem(BROWSER_WIDTH_KEY));
      if (Number.isFinite(savedW) && savedW >= 360) document.documentElement.style.setProperty('--browser-dock-width', `${savedW}px`);
    } catch {}
    if (resizerEl) {
      let dragging = false;
      resizerEl.addEventListener('pointerdown', (e) => {
        if (e.button !== 0) return;
        dragging = true;
        resizerEl.classList.add('is-dragging');
        resizerEl.setPointerCapture(e.pointerId);
        e.preventDefault();
      });
      resizerEl.addEventListener('pointermove', (e) => {
        if (!dragging) return;
        applyBrowserDockWidth(window.innerWidth - e.clientX);
      });
      const stopDrag = (e) => {
        if (!dragging) return;
        dragging = false;
        resizerEl.classList.remove('is-dragging');
        try { resizerEl.releasePointerCapture(e.pointerId); } catch {}
      };
      resizerEl.addEventListener('pointerup', stopDrag);
      resizerEl.addEventListener('pointercancel', stopDrag);
      resizerEl.addEventListener('dblclick', () => applyBrowserDockWidth(null));
      resizerEl.addEventListener('keydown', (e) => {
        const curW = dock.getBoundingClientRect().width || 560;
        if (e.key === 'ArrowLeft') { e.preventDefault(); applyBrowserDockWidth(curW + 32); }
        else if (e.key === 'ArrowRight') { e.preventDefault(); applyBrowserDockWidth(curW - 32); }
        else if (e.key === 'Enter') { e.preventDefault(); applyBrowserDockWidth(null); }
      });
    }

    const canvasEl = dock.querySelector('#browser-live-canvas');
    function viewportPoint(e) {
      if (!statusData?.active || !statusData.takeover || !lastDrawBox || !currentTaskId || takeoverBusy) return null;
      const rect = canvasEl.getBoundingClientRect();
      const { ox, oy, drawW, drawH, vpW, vpH } = lastDrawBox;
      const x = (e.clientX - rect.left - ox) / drawW;
      const y = (e.clientY - rect.top - oy) / drawH;
      if (x < 0 || x >= 1 || y < 0 || y >= 1) return null;
      return { x: Math.floor(x * vpW), y: Math.floor(y * vpH) };
    }
    canvasEl?.addEventListener('click', e => {
      const point = viewportPoint(e);
      if (!point) return;
      canvasEl.focus({ preventScroll: true });
      sendInteraction({ kind: 'click', ...point });
    });
    canvasEl?.addEventListener('wheel', e => {
      const point = viewportPoint(e);
      if (!point || !e.deltaY || e.ctrlKey || e.metaKey) return;
      e.preventDefault();
      const unit = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? lastDrawBox.vpH : 1;
      sendInteraction({ kind: 'scroll', ...point, deltaY: e.deltaY * unit });
    }, { passive: false });
    canvasEl?.addEventListener('paste', e => {
      if (!statusData?.takeover || document.activeElement !== canvasEl || takeoverBusy) return;
      const text = e.clipboardData?.getData('text/plain');
      if (!text) return;
      e.preventDefault();
      e.stopPropagation();
      if (text.length > 1000) return window.toast?.('Paste up to 1,000 characters at a time.');
      sendInteraction({ kind: 'type', text });
    });
    canvasEl?.setAttribute('tabindex', '0');
    canvasEl?.addEventListener('keydown', (e) => {
      if (!statusData?.active || !statusData?.takeover || !currentTaskId) return;
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      if (e.key === 'Tab' && e.shiftKey) return;
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        document.getElementById('bl-resume-agent')?.focus();
        return;
      }
      if (['Enter', 'Tab', 'Backspace', 'Delete', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Home', 'End', 'PageUp', 'PageDown'].includes(e.key)) {
        e.preventDefault();
        e.stopPropagation();
        sendInteraction({ kind: 'key', key: e.key });
      } else if (e.key.length === 1) {
        e.preventDefault();
        e.stopPropagation();
        sendInteraction({ kind: 'type', text: e.key });
      }
    });
    if (canvasEl && typeof ResizeObserver === 'function' && !canvasResizeObserver) {
      canvasResizeObserver = new ResizeObserver(() => {
        if (isOpenState) drawCanvas();
      });
      canvasResizeObserver.observe(canvasEl);
    }

    window.addEventListener('resize', () => {
      if (isOpenState) drawCanvas();
    });
    window.addEventListener('pagehide', () => {
      if (isOpenState && currentTaskId) {
        try {
          fetch(`/api/tasks/${encodeURIComponent(currentTaskId)}/browser/screencast`, {
            method: 'POST',
            keepalive: true,
            headers: { 'content-type': 'application/json', 'x-g0d-request': '1' },
            body: '{"active":false}',
          });
        } catch {}
      }
    });

    return dock;
  }

  function updateHeaderButton() {
    const btn = document.getElementById('browser-toggle-btn');
    if (!btn) return;
    const active = Boolean(statusData?.active);
    btn.classList.toggle('hidden', !active && !isOpenState);
    btn.classList.toggle('is-open', isOpenState);
    btn.classList.toggle('is-live', active);
    btn.setAttribute('aria-pressed', String(isOpenState));
    const tag = btn.querySelector('.browser-btn-tag');
    if (tag) {
      if (!active) {
        tag.textContent = '';
        tag.className = 'browser-btn-tag hidden';
      } else {
        tag.textContent = statusData?.visibleWindow ? 'WIN' : 'LIVE';
        tag.className = `browser-btn-tag ${statusData?.visibleWindow ? 'is-win' : 'is-live'}`;
      }
    }
  }

  function renderUI() {
    updateHeaderButton();
    if (!dockEl()?.dataset.browserInit) return;
    const active = Boolean(statusData?.active);
    const visibleWin = typeof statusData?.visibleWindow === 'boolean' ? statusData.visibleWindow : Boolean(browserSettings?.visibleWindow);

    const dot = document.getElementById('bl-live-dot');
    if (dot) dot.className = `bl-live-dot ${active ? (visibleWin ? 'is-win' : 'is-live') : ''}`;

    const chip = document.getElementById('bl-mode-chip');
    if (chip) {
      const showChip = !active || visibleWin;
      const nextChipText = !active ? (visibleWin ? 'Window' : 'Standby') : 'Window';
      const nextChipClass = `bl-mode-chip${showChip ? '' : ' hidden'}${active && visibleWin ? ' is-win' : ''}`;
      setTextIfChanged(chip, nextChipText);
      if (chip.className !== nextChipClass) chip.className = nextChipClass;
    }

    const sub = document.getElementById('bl-subtitle');
    if (sub) {
      setTextIfChanged(sub, active && statusData?.title
        ? statusData.title
        : visibleWin
          ? 'Separate browser window'
          : 'Isolated browser');
    }

    const urlEl = document.getElementById('bl-url-text');
    const nextUrl = active && statusData?.url ? statusData.url : 'about:blank';
    if (urlEl) {
      setTextIfChanged(urlEl, nextUrl);
      const nextTitle = active && statusData?.url ? statusData.url : '';
      if (urlEl.title !== nextTitle) urlEl.title = nextTitle;
    }
    const copyUrlBtn = document.getElementById('bl-copy-url');
    if (copyUrlBtn) copyUrlBtn.classList.toggle('hidden', !(active && statusData?.url));

    const modeBtn = document.getElementById('bl-mode-toggle');
    if (modeBtn) {
      modeBtn.disabled = modeBusy;
      // A frame may arrive between pointerdown and pointerup. Keep the hit target mounted.
      const mode = modeBusy ? 'switching' : visibleWin ? 'window' : 'dock';
      if (modeBtn.dataset.mode !== mode) {
        modeBtn.dataset.mode = mode;
        modeBtn.innerHTML = modeBusy
          ? '<span>Switching…</span>'
          : visibleWin
            ? '<svg class="bl-btn-ico" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="4" width="18" height="16" rx="2"/><path d="M14 4v16"/></svg><span>Dock</span>'
            : '<svg class="bl-btn-ico" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M15 3h6v6"/><path d="M10 14 21 3"/><path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"/></svg><span>Pop Out</span>';
      }
      modeBtn.title = visibleWin
        ? 'Dock this session back into the side panel (preserves page & cookies)'
        : 'Pop out into a separate Chromium window (preserves page & cookies)';
    }

    const emptyModeBtn = document.getElementById('bl-empty-mode-btn');
    if (emptyModeBtn) {
      emptyModeBtn.disabled = modeBusy;
      setTextIfChanged(emptyModeBtn, browserSettings?.visibleWindow
        ? 'Open in this panel by default'
        : 'Open in a separate window by default');
    }
    const returnHeadlessBtn = document.getElementById('bl-return-headless');
    if (returnHeadlessBtn) {
      returnHeadlessBtn.disabled = modeBusy;
      setTextIfChanged(returnHeadlessBtn, modeBusy ? 'Switching…' : 'Return to Headless');
    }

    const takeoverBtn = document.getElementById('bl-takeover-toggle');
    const takeoverBanner = document.getElementById('bl-takeover-banner');
    const isTakeover = Boolean(active && statusData?.takeover);
    if (takeoverBtn) {
      takeoverBtn.classList.toggle('hidden', !active);
      if (takeoverBtn.classList.contains('is-active') !== isTakeover) {
        takeoverBtn.classList.toggle('is-active', isTakeover);
        takeoverBtn.querySelector('span').textContent = isTakeover ? 'Resume Agent' : 'Take Over';
        takeoverBtn.title = isTakeover ? 'Return browser control to the agent' : 'Pause agent browser actions and interact with this page';
      }
      takeoverBtn.setAttribute('aria-pressed', String(isTakeover));
    }
    if (takeoverBanner) takeoverBanner.classList.toggle('hidden', !isTakeover);

    const groundBtn = document.getElementById('bl-grounding-toggle');
    if (groundBtn) {
      groundBtn.classList.toggle('hidden', !active);
      groundBtn.classList.toggle('active', groundingOn);
      groundBtn.setAttribute('aria-pressed', String(groundingOn));
    }

    const banner = document.getElementById('bl-window-banner');
    if (banner) banner.classList.toggle('hidden', !(active && visibleWin));

    const stopBtn = document.getElementById('bl-stop-session');
    if (stopBtn) stopBtn.classList.toggle('hidden', !active);

    const errs = statusData?.consoleErrors || [];
    const consBtn = document.getElementById('bl-console-toggle');
    if (consBtn) {
      consBtn.classList.toggle('hidden', !active);
      setTextIfChanged(consBtn, `${errs.length} log${errs.length === 1 ? '' : 's'}`);
      consBtn.classList.toggle('has-errors', errs.some(e => e.level === 'error' || e.level === 'network'));
    }

    const emptyEl = document.getElementById('bl-empty');
    const canvas = document.getElementById('browser-live-canvas');
    const showCanvas = active && Boolean(currentImg || statusData?.hasFrame);
    if (emptyEl) {
      emptyEl.classList.toggle('hidden', showCanvas);
      if (!showCanvas) {
        setTextIfChanged(emptyEl.querySelector('strong'), active ? 'Loading preview…' : 'Browser preview');
        emptyEl.querySelector('p').hidden = active;
      }
    }
    dockEl().querySelector('.bl-url-bar').classList.toggle('hidden', !active);
    if (canvas) canvas.classList.toggle('hidden', !showCanvas);

    renderConsole();
    renderRibbon();
    if (showCanvas) requestAnimationFrame(() => { if (isOpenState) drawCanvas(); });
  }

  function renderConsole() {
    const el = document.getElementById('bl-console');
    if (!el) return;
    const errs = statusData?.consoleErrors || [];
    const show = consoleOpen && Boolean(statusData?.active);
    el.classList.toggle('hidden', !show);
    if (!show) return;
    const nextHtml = errs.length
      ? errs.slice(-10).reverse().map(e => `<div class="bl-log-row level-${esc(e.level || 'info')}"><span class="bl-log-lvl">${esc(String(e.level || 'log').toUpperCase())}</span><code>${esc(e.message || '')}</code></div>`).join('')
      : '<div class="bl-log-empty">No console or network errors recorded.</div>';
    if (nextHtml !== lastConsoleHtml) {
      lastConsoleHtml = nextHtml;
      el.innerHTML = nextHtml;
    }
  }

  function renderRibbon() {
    const el = document.getElementById('bl-ribbon');
    if (!el) return;
    el.classList.toggle('hidden', !recentActions.length && !statusData?.active);
    const nextHtml = !recentActions.length
      ? '<span class="bl-ribbon-empty">Waiting for agent browser actions…</span>'
      : recentActions.slice(0, 4).map((a, idx) => {
        const coords = Number.isFinite(a.x) && Number.isFinite(a.y) ? ` (${a.x},${a.y})` : '';
        return `<span class="bl-act-chip ${idx === 0 ? 'is-latest' : ''}"><strong>${esc(String(a.action || 'act').toUpperCase())}</strong><span>${esc(String(a.label || '').slice(0, 28))}${esc(coords)}</span></span>`;
      }).join('');
    if (nextHtml !== lastRibbonHtml) {
      lastRibbonHtml = nextHtml;
      el.innerHTML = nextHtml;
    }
  }

  function fetchFrame(url, seq = 0, targetTaskId = currentTaskId) {
    if (!url || !isOpenState || !targetTaskId || targetTaskId !== currentTaskId) return;
    if (seq && seq <= currentImgSeq && currentImg) return;
    if (frameInFlight) {
      pendingFrameUrl = url;
      pendingFrameSeq = seq;
      return;
    }
    const gen = frameLoadGen;
    frameInFlight = true;
    const img = new Image();
    img.onload = () => {
      if (gen !== frameLoadGen) return;
      frameInFlight = false;
      if (targetTaskId !== currentTaskId || !isOpenState) {
        pendingFrameUrl = null;
        pendingFrameSeq = 0;
        return;
      }
      if (!seq || seq >= currentImgSeq) {
        currentImg = img;
        if (seq > currentImgSeq) currentImgSeq = seq;
      }
      const hadFrame = Boolean(statusData?.hasFrame);
      if (statusData) statusData.hasFrame = true;
      const canvas = document.getElementById('browser-live-canvas');
      if (!hadFrame || !canvas || canvas.classList.contains('hidden')) {
        renderUI();
      } else {
        requestAnimationFrame(() => { if (isOpenState) drawCanvas(); });
      }
      if (pendingFrameUrl && targetTaskId === currentTaskId) {
        const nextUrl = pendingFrameUrl;
        const nextSeq = pendingFrameSeq;
        pendingFrameUrl = null;
        pendingFrameSeq = 0;
        fetchFrame(nextUrl, nextSeq, targetTaskId);
      }
    };
    img.onerror = () => {
      if (gen !== frameLoadGen) return;
      frameInFlight = false;
      const nextUrl = pendingFrameUrl;
      const nextSeq = pendingFrameSeq;
      pendingFrameUrl = null;
      pendingFrameSeq = 0;
      if (nextUrl && nextUrl !== url && targetTaskId === currentTaskId && isOpenState) {
        fetchFrame(nextUrl, nextSeq, targetTaskId);
      }
    };
    img.src = url;
  }

  function drawCanvas() {
    const canvas = document.getElementById('browser-live-canvas');
    if (!canvas || canvas.classList.contains('hidden')) return;
    const rect = canvas.getBoundingClientRect();
    if (rect.width < 20 || rect.height < 20) return;
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    const w = Math.floor(rect.width);
    const h = Math.floor(rect.height);
    if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) {
      canvas.width = Math.round(w * dpr);
      canvas.height = Math.round(h * dpr);
    }
    const ctx = canvas.getContext('2d');
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    const pal = themePalette();
    ctx.fillStyle = pal.bg;
    ctx.fillRect(0, 0, w, h);

    if (!currentImg || !currentImg.naturalWidth || !currentImg.naturalHeight) {
      lastDrawBox = null;
      return;
    }

    // Aspect-fit frame inside viewport with subtle rounded frame shadow
    const pad = 10;
    const availW = Math.max(40, w - pad * 2);
    const availH = Math.max(40, h - pad * 2);
    const scale = Math.min(availW / currentImg.naturalWidth, availH / currentImg.naturalHeight);
    const drawW = currentImg.naturalWidth * scale;
    const drawH = currentImg.naturalHeight * scale;
    const ox = (w - drawW) / 2;
    const oy = (h - drawH) / 2;
    const vpWNow = statusData?.viewport?.width || currentImg.naturalWidth || 1280;
    const vpHNow = statusData?.viewport?.height || currentImg.naturalHeight || 800;
    lastDrawBox = { ox, oy, drawW, drawH, vpW: vpWNow, vpH: vpHNow };

    ctx.save();
    ctx.drawImage(currentImg, ox, oy, drawW, drawH);
    ctx.strokeStyle = pal.line;
    ctx.lineWidth = 1;
    ctx.strokeRect(ox + 0.5, oy + 0.5, drawW - 1, drawH - 1);

    // Visual Element Grounding numbered bounding boxes (Live Browser 2.0)
    if (groundingOn && groundingElements.length) {
      const gW = groundingViewport?.width || vpWNow;
      const gH = groundingViewport?.height || vpHNow;
      ctx.font = '700 9px ui-monospace, SFMono-Regular, monospace';
      for (const el of groundingElements) {
        const bx = ox + (el.x / gW) * drawW;
        const by = oy + (el.y / gH) * drawH;
        const bw = Math.max(4, (el.w / gW) * drawW);
        const bh = Math.max(4, (el.h / gH) * drawH);
        ctx.strokeStyle = pal.violet;
        ctx.lineWidth = 1.25;
        ctx.strokeRect(bx, by, bw, bh);
        const badge = `#${el.id}`;
        const tw = ctx.measureText(badge).width + 6;
        ctx.fillStyle = pal.violet;
        ctx.fillRect(bx, Math.max(oy, by - 13), tw, 13);
        ctx.fillStyle = '#ffffff';
        ctx.textAlign = 'left';
        ctx.textBaseline = 'middle';
        ctx.fillText(badge, bx + 3, Math.max(oy, by - 13) + 6.5);
      }
    }

    // Animated agent cursor + click-ripple reticle
    if (reticle && Number.isFinite(reticle.x) && Number.isFinite(reticle.y)) {
      const age = Date.now() - reticle.bornAt;
      if (age < 2600) {
        const vpW = reticle.viewport?.width || statusData?.viewport?.width || currentImg.naturalWidth || 1280;
        const vpH = reticle.viewport?.height || statusData?.viewport?.height || currentImg.naturalHeight || 800;
        const rx = ox + (reticle.x / vpW) * drawW;
        const ry = oy + (reticle.y / vpH) * drawH;
        const fade = Math.max(0, 1 - age / 2600);
        const rippleP = Math.min(1, age / 700);
        const accent = reticle.action === 'type' ? pal.gold : pal.violet;

        // Expanding ripple ring
        ctx.strokeStyle = accent;
        ctx.globalAlpha = fade * (1 - rippleP * 0.75);
        ctx.lineWidth = 2.2;
        ctx.beginPath();
        ctx.arc(rx, ry, 8 + rippleP * 26, 0, Math.PI * 2);
        ctx.stroke();

        // Inner target core
        ctx.globalAlpha = Math.min(1, fade * 1.4);
        ctx.fillStyle = accent;
        ctx.beginPath();
        ctx.arc(rx, ry, 5, 0, Math.PI * 2);
        ctx.fill();
        ctx.strokeStyle = '#ffffff';
        ctx.lineWidth = 1.5;
        ctx.stroke();

        // Action tag pill next to cursor
        const tag = `${String(reticle.action || 'ACT').toUpperCase()}${reticle.label ? ` · ${String(reticle.label).slice(0, 18)}` : ''}`;
        ctx.font = '700 10px ui-monospace, SFMono-Regular, monospace';
        const tw = ctx.measureText(tag).width + 14;
        const tx = Math.min(ox + drawW - tw - 6, Math.max(ox + 6, rx + 12));
        const ty = Math.max(oy + 6, ry - 26);
        ctx.fillStyle = 'rgba(14, 15, 19, 0.88)';
        ctx.strokeStyle = accent;
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.roundRect(tx, ty, tw, 20, 6);
        ctx.fill();
        ctx.stroke();
        ctx.fillStyle = '#ffffff';
        ctx.textAlign = 'left';
        ctx.textBaseline = 'middle';
        ctx.fillText(tag, tx + 7, ty + 10);
      } else {
        reticle = null;
      }
    }
    ctx.restore();
  }

  function startReticleLoop() {
    if (rafId !== null || motionReduced()) return;
    const step = () => {
      if (!isOpenState || !reticle || Date.now() - reticle.bornAt >= 2600) {
        rafId = null;
        if (isOpenState) drawCanvas();
        return;
      }
      if (!document.hidden) drawCanvas();
      rafId = requestAnimationFrame(step);
    };
    rafId = requestAnimationFrame(step);
  }

  async function setScreencast(taskId, active) {
    if (!taskId) return;
    try {
      await fetch(`/api/tasks/${encodeURIComponent(taskId)}/browser/screencast`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-g0d-request': '1' },
        body: JSON.stringify({ active: Boolean(active) }),
      });
    } catch {}
  }

  let statusSeq = 0;
  let takeoverBusy = false;
  let stopBusy = false;
  async function loadStatus(taskId = currentTaskId) {
    const seq = ++statusSeq;
    if (!taskId) {
      try {
        const sRes = await fetch('/api/browser/settings');
        if (sRes.ok) {
          const sJson = await sRes.json();
          if (sJson?.settings) { browserSettings = sJson.settings; settingsLoaded = true; }
        }
      } catch {}
      if (seq !== statusSeq || currentTaskId !== null) return null;
      statusData = null;
      renderUI();
      return null;
    }
    try {
      const res = await fetch(`/api/tasks/${encodeURIComponent(taskId)}/browser/status`);
      if (!res.ok) return null;
      const st = await res.json();
      if (seq !== statusSeq || taskId !== currentTaskId) return null;
      statusData = st;
      if (st.settings) { browserSettings = st.settings; settingsLoaded = true; }
      if (st.lastAction) pushAction(st.lastAction);
      renderUI();
      if (isOpenState && st.active && st.hasFrame && (!st.frameSeq || st.frameSeq !== currentImgSeq || !currentImg)) {
        fetchFrame(`/api/tasks/${encodeURIComponent(taskId)}/browser/frame?v=${st.frameSeq || Date.now()}`, st.frameSeq || 0, taskId);
      }
      return st;
    } catch {
      return null;
    }
  }

  function pushAction(act) {
    if (!act || !act.action) return;
    // Start and finish of one action share an id; the later report has the final title and URL.
    const known = recentActions.findIndex(a => act.id != null ? a.id === act.id : a.time === act.time && a.action === act.action && a.x === act.x && a.y === act.y);
    if (known >= 0) { recentActions[known] = act; return; }
    recentActions.unshift(act);
    if (recentActions.length > 8) recentActions.length = 8;
  }

  async function toggleDefaultVisibleWindow() {
    if (modeBusy) return;
    modeBusy = true;
    renderUI();
    try {
      const next = !browserSettings.visibleWindow;
      const res = await fetch('/api/browser/settings', {
        method: 'PATCH',
        headers: { 'content-type': 'application/json', 'x-g0d-request': '1' },
        body: JSON.stringify({ visibleWindow: next }),
      });
      const json = await res.json();
      if (!res.ok) throw new Error(json.error || 'Could not update browser settings.');
      if (json.settings) browserSettings = json.settings;
      if (typeof window.toast === 'function') {
        window.toast(next ? 'Visible Chromium window enabled for new browser sessions.' : 'Headless mirror restored as default.');
      }
      if (typeof window.loadBrowserSettings === 'function') window.loadBrowserSettings();
    } catch (err) {
      if (typeof window.toast === 'function') window.toast(err.message || 'Could not update browser mode.');
    } finally {
      modeBusy = false;
      renderUI();
    }
  }

  async function setWindowMode(visibleWindow, { persist = false } = {}) {
    if (modeBusy) return;
    const taskId = currentTaskId;
    if (!taskId) {
      modeBusy = true;
      renderUI();
      try {
        const res = await fetch('/api/browser/settings', {
          method: 'PATCH',
          headers: { 'content-type': 'application/json', 'x-g0d-request': '1' },
          body: JSON.stringify({ visibleWindow: Boolean(visibleWindow) }),
        });
        const json = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(json.error || 'Could not update browser mode.');
        if (json?.settings) browserSettings = json.settings;
        if (typeof window.loadBrowserSettings === 'function') window.loadBrowserSettings();
        if (typeof window.toast === 'function') {
          window.toast(visibleWindow ? 'Next browser session will open in a visible Chromium window.' : 'Browser sessions set to headless live mirror.');
        }
      } catch (err) {
        if (typeof window.toast === 'function') window.toast(err.message || 'Could not update browser mode.');
      } finally {
        modeBusy = false;
        renderUI();
      }
      return;
    }
    modeBusy = true;
    renderUI();
    try {
      const res = await fetch(`/api/tasks/${encodeURIComponent(taskId)}/browser/mode`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-g0d-request': '1' },
        body: JSON.stringify({ visibleWindow: Boolean(visibleWindow), persist }),
      });
      const json = await res.json();
      if (!res.ok) throw new Error(json.error || 'Could not switch browser mode.');
      if (taskId !== currentTaskId) return;
      statusData = json;
      if (json.settings) browserSettings = json.settings;
      frameLoadGen += 1;
      frameInFlight = false;
      pendingFrameUrl = null;
      pendingFrameSeq = 0;
      currentImgSeq = 0;
      if (!json.active) currentImg = null;
      if (isOpenState && json.active && json.hasFrame) {
        fetchFrame(`/api/tasks/${encodeURIComponent(taskId)}/browser/frame?v=${json.frameSeq || Date.now()}`, json.frameSeq || 0, taskId);
      }
      if (typeof window.toast === 'function') {
        window.toast(json.active
          ? (json.visibleWindow
            ? 'Popped out into a visible isolated Chromium window (session preserved).'
            : 'Returned to headless live mirror (session preserved).')
          : (json.visibleWindow
            ? 'This chat’s browser will open in a visible Chromium window.'
            : 'This chat’s browser will use the headless live mirror.'));
      }
    } catch (err) {
      if (typeof window.toast === 'function') window.toast(err.message || 'Mode switch failed.');
    } finally {
      modeBusy = false;
      renderUI();
    }
  }

  function toggleWindowMode() {
    const curVisible = typeof statusData?.visibleWindow === 'boolean' ? statusData.visibleWindow : Boolean(browserSettings?.visibleWindow);
    return setWindowMode(!curVisible);
  }

  async function setTakeover(active) {
    const taskId = currentTaskId;
    if (!taskId || takeoverBusy) return;
    takeoverBusy = true;
    const btn = document.getElementById('bl-takeover-toggle');
    const resume = document.getElementById('bl-resume-agent');
    if (btn) btn.disabled = true;
    if (resume) resume.disabled = true;
    try {
      if (!active) await inputDrain;
      if (taskId !== currentTaskId) return;
      const res = await fetch(`/api/tasks/${encodeURIComponent(taskId)}/browser/takeover`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-g0d-request': '1' },
        body: JSON.stringify({ active: Boolean(active) }),
      });
      const nextStatus = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(nextStatus.error || 'Could not toggle browser takeover.');
      if (taskId !== currentTaskId) return;
      statusSeq++; // Invalidate status reads started before the handoff.
      statusData = nextStatus;
      renderUI();
      if (active) {
        document.getElementById('browser-live-canvas')?.focus?.();
      } else {
        if (typeof window.toast === 'function') window.toast('Browser control returned to the agent.');
      }
    } catch (err) {
      if (typeof window.toast === 'function') window.toast(err?.message || 'Could not toggle browser takeover.');
    } finally {
      takeoverBusy = false;
      if (btn && btn.isConnected) btn.disabled = false;
      if (resume && resume.isConnected) resume.disabled = false;
    }
  }

  // Keep clicks and keystrokes ordered, coalescing adjacent typing and trackpad bursts.
  const inputs = [];
  let inputDrain = null;
  function sendInteraction(payload) {
    if (takeoverBusy || !statusData?.active || !statusData.takeover || !currentTaskId) return;
    const taskId = currentTaskId, takeoverId = statusData.takeoverId;
    const last = inputs.at(-1);
    if (last && last.taskId === taskId && last.takeoverId === takeoverId && last.kind === payload.kind) {
      if (last.kind === 'type' && last.text.length + payload.text.length <= 1000) {
        last.text += payload.text;
        return;
      }
      if (last.kind === 'scroll' && Math.sign(last.deltaY) === Math.sign(payload.deltaY)) {
        last.deltaY += payload.deltaY;
        return;
      }
    }
    inputs.push({ taskId, takeoverId, ...payload });
    inputDrain ??= drainInput();
  }

  async function drainInput() {
    try {
      while (inputs.length) {
        const { taskId, ...payload } = inputs.shift();
        if (taskId === currentTaskId && statusData?.takeover && payload.takeoverId === statusData.takeoverId)
          await postInteraction(taskId, payload);
      }
    } finally { inputDrain = null; }
  }

  async function postInteraction(taskId, payload) {
    try {
      const res = await fetch(`/api/tasks/${encodeURIComponent(taskId)}/browser/interact`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-g0d-request': '1' },
        body: JSON.stringify(payload),
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(typeof json.error === 'string' ? json.error : json.error?.message || 'Browser input failed.');
      if (taskId !== currentTaskId || !statusData?.takeover || statusData.takeoverId !== payload.takeoverId) return;
      const seq = Number(json.status?.frameSeq) || 0;
      fetchFrame(`/api/tasks/${encodeURIComponent(taskId)}/browser/frame?v=${seq || Date.now()}`, seq, taskId);
      if (groundingOn) void refreshGrounding();
    } catch (err) {
      if (taskId !== currentTaskId || payload.takeoverId !== statusData?.takeoverId) return;
      inputs.length = 0; // A failed click must not send queued text to the previous field.
      if (Date.now() - lastInteractionErrorAt > 2000) {
        lastInteractionErrorAt = Date.now();
        window.toast?.(err?.message || 'Browser input failed. Check the connection and try again.');
      }
    }
  }

  async function refreshGrounding() {
    const taskId = currentTaskId;
    if (!taskId || !groundingOn) return;
    try {
      const res = await fetch(`/api/tasks/${encodeURIComponent(taskId)}/browser/grounding`);
      if (!res.ok) return;
      const json = await res.json();
      if (taskId !== currentTaskId) return;
      groundingElements = Array.isArray(json.elements) ? json.elements : [];
      if (json.viewport) groundingViewport = json.viewport;
      drawCanvas();
    } catch {}
  }

  function toggleGrounding() {
    groundingOn = !groundingOn;
    if (groundingOn) void refreshGrounding();
    else { groundingElements = []; drawCanvas(); }
    renderUI();
  }

  async function stopSession() {
    const taskId = currentTaskId;
    if (!taskId || stopBusy) return;
    stopBusy = true;
    const btn = document.getElementById('bl-stop-btn');
    if (btn) btn.disabled = true;
    try {
      const res = await fetch(`/api/tasks/${encodeURIComponent(taskId)}/browser/close`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-g0d-request': '1' },
        body: '{}',
      });
      if (taskId !== currentTaskId) return;
      if (!res.ok) {
        const errJson = await res.json().catch(() => ({}));
        throw new Error(errJson.error || 'Could not close browser session.');
      }
      statusData = await res.json();
      frameLoadGen++;
      frameInFlight = false;
      pendingFrameUrl = null;
      pendingFrameSeq = 0;
      currentImg = null;
      currentImgSeq = 0;
      groundingElements = [];
      lastDrawBox = null;
      reticle = null;
      if (rafId !== null) { cancelAnimationFrame(rafId); rafId = null; }
      renderUI();
      if (typeof window.toast === 'function') window.toast('Contained browser session closed.');
    } catch (err) {
      if (typeof window.toast === 'function') window.toast(err?.message || 'Could not close browser session.');
    } finally {
      stopBusy = false;
      if (btn && btn.isConnected) btn.disabled = false;
    }
  }

  function toggleExpand() {
    isExpanded = !isExpanded;
    const dock = dockEl();
    dock?.classList.toggle('is-expanded', isExpanded);
    const btn = document.getElementById('bl-expand');
    if (btn) {
      btn.setAttribute('aria-pressed', String(isExpanded));
      btn.textContent = isExpanded ? '⤡' : '⤢';
      btn.title = isExpanded ? 'Restore browser panel (Esc)' : 'Expand browser mirror';
      btn.setAttribute('aria-label', isExpanded ? 'Restore browser panel' : 'Expand browser mirror');
    }
    requestAnimationFrame(() => drawCanvas());
  }

  function open() {
    const dock = ensureShell();
    if (!dock) return;
    // Keep right-hand split docks mutually exclusive without leaking stale classes
    if (typeof window.closeAllRightDocks === 'function') window.closeAllRightDocks({ except: 'browser' });
    else {
      window.closeArtifactDock?.({ recordDismiss: false });
      if (window.G0DConclave?.isOpen?.()) window.G0DConclave.close();
      window.closeChatCode?.();
    }
    isOpenState = true;
    dock.classList.remove('hidden');
    document.body.classList.add('browser-open');
    renderUI();
    if (currentTaskId) {
      setScreencast(currentTaskId, true);
      loadStatus(currentTaskId);
    }
    window.syncActiveTaskStream?.();
  }

  function close() {
    const prevTask = currentTaskId;
    isOpenState = false;
    isExpanded = false;
    frameLoadGen++;
    frameInFlight = false;
    pendingFrameUrl = null;
    pendingFrameSeq = 0;
    if (rafId !== null) { cancelAnimationFrame(rafId); rafId = null; }
    const dock = dockEl();
    if (dock) {
      dock.classList.add('hidden');
      dock.classList.remove('is-expanded');
    }
    const expBtn = document.getElementById('bl-expand');
    if (expBtn) {
      expBtn.setAttribute('aria-pressed', 'false');
      expBtn.textContent = '⤢';
      expBtn.title = 'Expand browser mirror';
      expBtn.setAttribute('aria-label', 'Expand browser mirror');
    }
    document.body.classList.remove('browser-open');
    if (prevTask) setScreencast(prevTask, false);
    updateHeaderButton();
    window.syncActiveTaskStream?.();
  }

  function toggle() {
    if (isOpenState) close();
    else open();
  }

  function syncTask(task) {
    const nextId = task?.id || null;
    const changed = nextId !== currentTaskId;
    if (changed) {
      if (currentTaskId && isOpenState) setScreencast(currentTaskId, false);
      inputs.length = 0;
      currentTaskId = nextId;
      frameLoadGen++;
      frameInFlight = false;
      statusData = null;
      currentImg = null;
      currentImgSeq = 0;
      pendingFrameUrl = null;
      pendingFrameSeq = 0;
      groundingOn = false;
      groundingElements = [];
      lastDrawBox = null;
      consoleOpen = false;
      recentActions = [];
      lastInteractionErrorAt = 0;
      reticle = null;
      if (rafId !== null) { cancelAnimationFrame(rafId); rafId = null; }
      renderUI();
      if (nextId && isOpenState) setScreencast(nextId, true);
    }
    if (changed || (nextId && statusData === null)) {
      loadStatus(nextId);
    } else {
      updateHeaderButton();
    }
  }

  function ingestStreamEvent(delta) {
    if (!delta || !currentTaskId) return;
    if (delta.taskId && delta.taskId !== currentTaskId) return;
    if (delta.type === 'browser.closed') {
      inputs.length = 0;
      statusSeq++;
      frameLoadGen++;
      frameInFlight = false;
      pendingFrameUrl = null;
      pendingFrameSeq = 0;
      statusData = { ...(statusData || {}), active: false, takeover: false, screencastActive: false, hasFrame: false };
      currentImg = null;
      currentImgSeq = 0;
      groundingElements = [];
      lastDrawBox = null;
      reticle = null;
      if (rafId !== null) { cancelAnimationFrame(rafId); rafId = null; }
      renderUI();
      return;
    }
    if (delta.type === 'browser.status' || delta.type === 'browser.activity' || delta.type === 'browser.frame') {
      if (typeof delta.takeover === 'boolean') statusSeq++;
      statusData = {
        ...(statusData || {}),
        takeoverId: typeof delta.takeover === 'boolean' ? delta.takeoverId : statusData?.takeoverId,
        active: delta.active !== false,
        headless: typeof delta.headless === 'boolean' ? delta.headless : (statusData?.headless ?? true),
        visibleWindow: typeof delta.headless === 'boolean' ? !delta.headless : (statusData?.visibleWindow ?? false),
        takeover: typeof delta.takeover === 'boolean' ? delta.takeover : (statusData?.takeover ?? false),
        consoleErrors: Array.isArray(delta.consoleErrors) ? delta.consoleErrors : (statusData?.consoleErrors || []),
        url: delta.url || statusData?.url || 'about:blank',
        title: delta.title ?? statusData?.title ?? '',
        viewport: delta.viewport || statusData?.viewport || { width: 1280, height: 800 },
        hasFrame: delta.type === 'browser.frame' ? true : (statusData?.hasFrame || false),
      };
      if (delta.type === 'browser.activity') {
        pushAction({ id: delta.actionId, action: delta.action, label: delta.label, x: delta.x, y: delta.y, url: delta.url, time: delta.time || Date.now() });
        if (Number.isFinite(delta.x) && Number.isFinite(delta.y)) {
          reticle = { x: delta.x, y: delta.y, action: delta.action, label: delta.label, viewport: delta.viewport || statusData.viewport, bornAt: Date.now() };
          if (isOpenState) startReticleLoop();
        }
        // Gently auto-open Live Browser mirror the first time an agent browses on this task
        // only when no other side dock (Artifact Viewer, Conclave, Visualizer, Inspector) is active.
        const otherDockOpen = Boolean(
          window.G0DConclave?.isOpen?.()
          || window.G0DVisualizer?.isOpen?.()
          || document.body.classList.contains('artifact-open')
          || document.body.classList.contains('inspector-open')
        );
        if (settingsLoaded && browserSettings.liveMirror && browserSettings.autoOpenMirror && !isOpenState && !otherDockOpen && !autoOpenedTaskIds.has(currentTaskId)) {
          autoOpenedTaskIds.add(currentTaskId);
          open();
        }
      }
      if (delta.type === 'browser.frame' && isOpenState && delta.frameUrl) {
        fetchFrame(delta.frameUrl, Number(delta.seq) || 0, currentTaskId);
      } else {
        renderUI();
      }
    }
  }

  window.G0DBrowserLive = {
    open,
    close,
    toggle,
    syncTask,
    ingestStreamEvent,
    loadStatus,
    setScreencast,
    resync(taskId = currentTaskId) {
      if (!taskId || !isOpenState) return;
      setScreencast(taskId, true);
      loadStatus(taskId);
    },
    setWindowMode,
    toggleWindowMode,
    setTakeover,
    toggleGrounding,
    stopSession,
    isOpen: () => isOpenState,
    getStatus: () => statusData,
  };
})();
