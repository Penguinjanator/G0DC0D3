/* G0DC0D3 Workspace Docks, Command Palette & Live SSE Streaming Controller (split from app.js) */
'use strict';

// Announce splitter size changes to AT via the ARIA slider pattern. Bounds
// come from the callers; clamp keeps aria-valuenow inside [min,max].
function setSplitterValue(el, px, min, max) {
  if (!el) return;
  const clamped = Math.round(Math.max(min, Math.min(max, Number(px) || 0)));
  el.setAttribute('aria-valuemin', String(min));
  el.setAttribute('aria-valuemax', String(max));
  el.setAttribute('aria-valuenow', String(clamped));
  el.setAttribute('aria-valuetext', `${clamped} pixels`);
}

function initPanelSplitters() {
  // 1) Left sidebar splitter (works in normal mode & split-screen artifact mode)
  const sidebarSplitter = $('#sidebar-splitter');
  if (sidebarSplitter && !sidebarSplitter.dataset.splitterWired) {
    sidebarSplitter.dataset.splitterWired = '1';
    const isSplitDockOpen = () => ['artifact-open', 'conclave-open', 'browser-open', 'visualizer-open'].some(c => document.body.classList.contains(c));
    const applySidebar = (px, splitMode = isSplitDockOpen()) => {
      const minW = splitMode ? 140 : 170;
      const inspOpen = !splitMode && document.body.classList.contains('inspector-open');
      const inspW = inspOpen ? (parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--inspector-width')) || 340) : 0;
      const maxByCenter = Math.max(minW, window.innerWidth - inspW - 360);
      const maxW = Math.min(maxByCenter, splitMode ? Math.min(360, Math.round(window.innerWidth * 0.32)) : Math.min(480, Math.round(window.innerWidth * 0.45)));
      const defW = splitMode ? 184 : 250;
      const clamped = Math.round(Math.max(minW, Math.min(maxW, Number(px) || defW)));
      setSplitterValue(sidebarSplitter, clamped, minW, maxW);
      const cssVar = splitMode ? '--sidebar-split-width' : '--sidebar-width';
      const key = splitMode ? 'g0dc0d3.sidebarSplitWidth' : 'g0dc0d3.sidebarWidth';
      document.documentElement.style.setProperty(cssVar, `${clamped}px`);
      try { localStorage.setItem(key, String(clamped)); } catch {}
    };
    try {
      const saved = parseFloat(localStorage.getItem('g0dc0d3.sidebarWidth') || '');
      if (Number.isFinite(saved)) applySidebar(saved, false);
      else setSplitterValue(sidebarSplitter, 250, 170, 480);
      const savedSplit = parseFloat(localStorage.getItem('g0dc0d3.sidebarSplitWidth') || '');
      if (Number.isFinite(savedSplit)) applySidebar(savedSplit, true);
    } catch {}
    let dragging = false, pointerId = null;
    sidebarSplitter.addEventListener('pointerdown', event => {
      if (event.button !== 0) return;
      dragging = true; pointerId = event.pointerId;
      sidebarSplitter.classList.add('is-dragging');
      document.body.classList.add('is-resizing-panel');
      try { sidebarSplitter.setPointerCapture(event.pointerId); } catch {}
      applySidebar(event.clientX);
      event.preventDefault();
    });
    sidebarSplitter.addEventListener('pointermove', event => {
      if (!dragging || event.pointerId !== pointerId) return;
      applySidebar(event.clientX);
    });
    const end = event => {
      if (!dragging || (event && event.pointerId !== pointerId)) return;
      dragging = false; pointerId = null;
      sidebarSplitter.classList.remove('is-dragging');
      document.body.classList.remove('is-resizing-panel');
    };
    sidebarSplitter.addEventListener('pointerup', end);
    sidebarSplitter.addEventListener('pointercancel', end);
    sidebarSplitter.addEventListener('dblclick', () => applySidebar(isSplitDockOpen() ? 184 : 250));
    sidebarSplitter.addEventListener('keydown', event => {
      const splitMode = isSplitDockOpen();
      const cssVar = splitMode ? '--sidebar-split-width' : '--sidebar-width';
      const cur = parseFloat(getComputedStyle(document.documentElement).getPropertyValue(cssVar)) || (splitMode ? 184 : 250);
      if (event.key === 'ArrowRight') { event.preventDefault(); applySidebar(cur + 16, splitMode); }
      else if (event.key === 'ArrowLeft') { event.preventDefault(); applySidebar(cur - 16, splitMode); }
      else if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); applySidebar(splitMode ? 184 : 250, splitMode); }
    });
  }

  // 2) Right Task Details inspector splitter
  const inspectorSplitter = $('#inspector-splitter');
  if (inspectorSplitter && !inspectorSplitter.dataset.splitterWired) {
    inspectorSplitter.dataset.splitterWired = '1';
    const applyInspector = px => {
      const sidebarOpen = !document.body.classList.contains('sidebar-collapsed') && !narrowLayout.matches;
      const sideW = sidebarOpen ? (parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--sidebar-width')) || 250) : 0;
      const maxByCenter = Math.max(240, window.innerWidth - sideW - 360);
      const maxW = Math.min(maxByCenter, 580, Math.round(window.innerWidth * 0.5));
      const clamped = Math.round(Math.max(240, Math.min(maxW, Number(px) || 340)));
      document.documentElement.style.setProperty('--inspector-width', `${clamped}px`);
      try { localStorage.setItem('g0dc0d3.inspectorWidth', String(clamped)); } catch {}
    };
    try {
      const saved = parseFloat(localStorage.getItem('g0dc0d3.inspectorWidth') || '');
      if (Number.isFinite(saved)) applyInspector(saved);
    } catch {}
    let dragging = false, pointerId = null;
    inspectorSplitter.addEventListener('pointerdown', event => {
      if (event.button !== 0) return;
      dragging = true; pointerId = event.pointerId;
      inspectorSplitter.classList.add('is-dragging');
      document.body.classList.add('is-resizing-panel');
      try { inspectorSplitter.setPointerCapture(event.pointerId); } catch {}
      applyInspector(window.innerWidth - event.clientX);
      event.preventDefault();
    });
    inspectorSplitter.addEventListener('pointermove', event => {
      if (!dragging || event.pointerId !== pointerId) return;
      applyInspector(window.innerWidth - event.clientX);
    });
    const end = event => {
      if (!dragging || (event && event.pointerId !== pointerId)) return;
      dragging = false; pointerId = null;
      inspectorSplitter.classList.remove('is-dragging');
      document.body.classList.remove('is-resizing-panel');
    };
    inspectorSplitter.addEventListener('pointerup', end);
    inspectorSplitter.addEventListener('pointercancel', end);
    inspectorSplitter.addEventListener('dblclick', () => applyInspector(340));
    inspectorSplitter.addEventListener('keydown', event => {
      const cur = parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--inspector-width')) || 340;
      if (event.key === 'ArrowLeft') { event.preventDefault(); applyInspector(cur + 16); }
      else if (event.key === 'ArrowRight') { event.preventDefault(); applyInspector(cur - 16); }
      else if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); applyInspector(340); }
    });
  }

  // 3) Composer vertical resize handle
  const composerSplitter = $('#composer-splitter');
  wireVerticalResize(composerSplitter, {
    storageKey: 'g0dc0d3.composerHeight',
    cssVar: '--composer-height',
    defaultPx: 96,
    minPx: 44,
    maxPx: 420,
    fromBottom: true,
    valueAnnouncer: px => setSplitterValue(composerSplitter, px, 44, 420),
    onApply: px => applyComposerHeight(px),
  });

  // 4) Adaptive auto-compact observers for composer & task workspace (RAF-deferred to prevent ResizeObserver loop warnings)
  let adaptiveRaf = 0;
  const scheduleAdaptive = () => {
    if (adaptiveRaf) return;
    adaptiveRaf = requestAnimationFrame(() => { adaptiveRaf = 0; syncAdaptiveCompactUI(); });
  };
  if (typeof ResizeObserver === 'function') {
    const adaptiveRO = new ResizeObserver(scheduleAdaptive);
    if ($('#composer-shell')) adaptiveRO.observe($('#composer-shell'));
    if ($('#task-workspace')) adaptiveRO.observe($('#task-workspace'));
  }
  window.addEventListener('resize', scheduleAdaptive);
  syncAdaptiveCompactUI();
}
initPanelSplitters();

function initArtifactSplitter() {
  const splitter = $('#artifact-splitter');
  if (!splitter || artifactDockState.splitterWired) return;
  artifactDockState.splitterWired = true;
  try {
    const saved = parseFloat(localStorage.getItem('g0dc0d3.artifactWidth') || '');
    if (Number.isFinite(saved)) applyArtifactWidth(saved);
  } catch {}
  let dragging = false;
  let activePointerId = null;
  const updateFromClientX = clientX => {
    const shell = $('.app-shell');
    const rect = shell ? shell.getBoundingClientRect() : { left: 0, width: window.innerWidth };
    const sidebarEl = $('#sidebar');
    const sidebarW = (document.body.classList.contains('sidebar-collapsed') || rect.width <= 980) ? 0 : (sidebarEl ? Math.round(sidebarEl.getBoundingClientRect().width) : 184);
    const maxRight = Math.max(340, rect.width - sidebarW - 320 - 8);
    const rightWidth = Math.max(340, Math.min(maxRight, rect.left + rect.width - clientX));
    const pct = (rightWidth / Math.max(340, rect.width)) * 100;
    applyArtifactWidth(pct);
  };
  splitter.addEventListener('pointerdown', event => {
    if (event.button !== 0) return;
    dragging = true;
    activePointerId = event.pointerId;
    document.body.classList.add('is-resizing-artifact');
    try { splitter.setPointerCapture(event.pointerId); } catch {}
    updateFromClientX(event.clientX);
    event.preventDefault();
  });
  splitter.addEventListener('pointermove', event => {
    if (!dragging || event.pointerId !== activePointerId) return;
    updateFromClientX(event.clientX);
  });
  const endDrag = event => {
    if (!dragging || (event && event.pointerId !== activePointerId)) return;
    dragging = false;
    activePointerId = null;
    document.body.classList.remove('is-resizing-artifact');
  };
  splitter.addEventListener('pointerup', endDrag);
  splitter.addEventListener('pointercancel', endDrag);
  splitter.addEventListener('dblclick', () => applyArtifactWidth(52));
  splitter.addEventListener('keydown', event => {
    const current = parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--artifact-width')) || 52;
    if (event.key === 'ArrowLeft') { event.preventDefault(); applyArtifactWidth(current + 4); }
    else if (event.key === 'ArrowRight') { event.preventDefault(); applyArtifactWidth(current - 4); }
    else if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); applyArtifactWidth(52); }
  });
}

// Keep the iframe, preview tabs and inspect state intact while reviewing the diff.
function setReviewPreviewHidden(hidden) {
  setVisible('#artifact-dock', !hidden);
  if (hidden) window.G0DPreviewTabs?.previewHover(false);
  setVisible('#artifact-splitter', !hidden);
  document.body.classList.toggle('artifact-open', !hidden);
  if (selectedData?.task) renderTaskMetaStrip(selectedData.task);
}

function closeArtifactDock({ recordDismiss = true } = {}) {
  artifactOpenSeq += 1;
  window.G0DPreviewTabs?.previewHover(false);
  window.G0DPreviewTabs?.reset();
  if (recordDismiss && artifactDockState.key) artifactDismissedKeys.add(artifactDockState.key);
  if (artifactDockState.onMessage) window.removeEventListener('message', artifactDockState.onMessage);
  if (artifactDockState.onKey) window.removeEventListener('keydown', artifactDockState.onKey);
  artifactDockState.onMessage = null;
  artifactDockState.onKey = null;
  artifactDockState.open = false;
  artifactDockState.liveDraft = false;
  artifactDockState.draftPinned = true;
  artifactDockState.manualOverrideForKey = null;
  artifactDockState.fullscreen = false;
  artifactDockState.inspectMode = false;
  artifactDockState.session = null;
  window.codingPane?.sync();
  artifactDockState.logs = [];
  const dock = $('#artifact-dock');
  const splitter = $('#artifact-splitter');
  if (dock) {
    dock.classList.remove('is-fullscreen');
    dock.classList.add('hidden');
    dock.textContent = '';
  }
  if (splitter) splitter.classList.add('hidden');
  document.body.classList.remove('artifact-open', 'is-resizing-artifact');
  if (selectedData?.task) renderTaskMetaStrip(selectedData.task);
}
window.closeArtifactDock = closeArtifactDock;

function renderArtifactCodePane(dock) {
  const codePane = dock.querySelector('.artifact-code-view');
  if (!codePane) return;
  const session = artifactDockState.session;
  let filesMap = artifactDockState.files;
  if (!filesMap && artifactDockState.taskId && Array.isArray(selectedData?.files)) {
    const map = {};
    for (const f of selectedData.files) {
      if (/\.(?:html?|svg|md|markdown|css|m?js|json)$/i.test(f.path) && typeof f.content === 'string') {
        map[f.path] = f.content;
      }
    }
    const entryName = session?.entry;
    if (!entryName || Object.hasOwn(map, entryName)) filesMap = map;
  }
  const entries = filesMap ? Object.entries(filesMap) : [];
  if (!entries.length && session?.kind === 'workspace' && session?.url) {
    const activeToken = session.token;
    codePane.innerHTML = '<p class="field-help">Loading source…</p>';
    fetch(`${session.url}?raw=1`).then(r => {
      if (!r.ok) throw new Error('Source unavailable');
      return r.text();
    }).then(text => {
      if (!artifactDockState.open || artifactDockState.session?.token !== activeToken) return;
      const fname = session.entry || artifactDockState.title || 'artifact';
      codePane.innerHTML = `
        <div class="artifact-code-file">
          <div class="artifact-code-file-head">
            <span class="artifact-code-file-label">${escapeHTML(fname)}</span>
            <button type="button" class="button button-quiet" data-copy-text="${escapeHTML(text)}">Copy</button>
          </div>
          <pre><code>${escapeHTML(text)}</code></pre>
        </div>`;
    }).catch(() => {
      if (!artifactDockState.open || artifactDockState.session?.token !== activeToken) return;
      codePane.innerHTML = '<p class="field-help">Source code is available in the Files tab.</p>';
    });
    return;
  }
  if (!entries.length) {
    codePane.innerHTML = '<p class="field-help">Source code is available in the Files tab.</p>';
    return;
  }
  codePane.innerHTML = entries.map(([fname, content]) => `
    <div class="artifact-code-file">
      <div class="artifact-code-file-head">
        <span class="artifact-code-file-label">${escapeHTML(fname)}</span>
        <button type="button" class="button button-quiet" data-copy-text="${escapeHTML(content)}">Copy</button>
      </div>
      <pre><code>${escapeHTML(content)}</code></pre>
    </div>`).join('');
}

function normalizeLocalPreviewUrl(rawUrl) {
  let parsed;
  try { parsed = new URL(String(rawUrl || '').trim()); } catch { return null; }
  if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password) return null;
  const host = parsed.hostname.toLowerCase();
  if (!['127.0.0.1', 'localhost', '0.0.0.0', '[::1]', '::1'].includes(host)) return null;
  // Cookies ignore ports. Never open a task's server on the app's own hostname,
  // or that server receives the app session cookie.
  const app = new URL(location.origin);
  if (!parsed.port || parsed.port === app.port) return null;
  parsed.hostname = app.hostname === 'localhost' ? '127.0.0.1' : 'localhost';
  return parsed;
}

// Modified clicks and the context menu bypass the sidebar, so make their target safe too.
for (const type of ['click', 'auxclick', 'contextmenu']) {
  document.addEventListener(type, event => {
    const anchor = event.target.closest?.('a[href]');
    const safe = anchor && normalizeLocalPreviewUrl(anchor.href);
    if (safe && anchor.href !== safe.href) anchor.href = safe.href;
  }, true);
}

function openLocalUrlPreview(rawUrl, title = '') {
  const parsed = normalizeLocalPreviewUrl(rawUrl);
  if (!parsed) return;
  ++artifactOpenSeq;
  const href = parsed.href;
  const label = title || `:${parsed.port}${parsed.pathname && parsed.pathname !== '/' ? parsed.pathname : ''}`;
  initArtifactSplitter();
  window.closeChatCode?.();
  if (window.G0DBrowserLive?.isOpen?.()) window.G0DBrowserLive.close();
  if (window.G0DConclave?.isOpen?.()) window.G0DConclave.close();
  if (window.G0DVisualizer?.isOpen?.()) window.G0DVisualizer.close();
  if (typeof setInspector === 'function') setInspector(false);
  if (window.innerWidth <= 1220 && !document.body.classList.contains('sidebar-collapsed')) setSidebar(false);
  if (artifactDockState.onMessage) window.removeEventListener('message', artifactDockState.onMessage);
  if (artifactDockState.onKey) window.removeEventListener('keydown', artifactDockState.onKey);

  artifactDockState.open = true;
  artifactDockState.liveDraft = false;
  artifactDockState.key = `local-url:${href}`;
  artifactDockState.manualOverrideForKey = '__manual__';
  artifactDockState.taskId = selectedId || null;
  artifactDockState.session = { url: href, entry: label, mediaKind: 'html' };
  artifactDockState.title = label;
  artifactDockState.files = null;
  artifactDockState.logs = [];
  artifactDockState.viewMode = 'preview';
  artifactDockState.consoleOpen = false;
  artifactDockState.fullscreen = false;
  artifactDockState.inspectMode = false;
  artifactDismissedKeys.delete(artifactDockState.key);

  const dock = $('#artifact-dock');
  const splitter = $('#artifact-splitter');
  if (!dock) return;
  dock.classList.remove('hidden', 'is-fullscreen');
  splitter?.classList.remove('hidden');
  document.body.classList.add('artifact-open');
  if (currentTab !== 'timeline') chooseTab('timeline');
  codingPane.sync();

  const preview = $('#local-preview-template').content.cloneNode(true);
  const titleEl = preview.querySelector('.artifact-title');
  titleEl.title = href;
  titleEl.textContent = label;
  preview.querySelector('[data-preview-link]').href = href;
  const frameEl = preview.querySelector('iframe');
  frameEl.title = 'Local preview of ' + label;
  frameEl.src = href;
  dock.replaceChildren(preview);

  dock.querySelector('[data-local-preview-reload]')?.addEventListener('click', () => {
    const frame = dock.querySelector('.artifact-iframe');
    if (!frame) return;
    frame.src = 'about:blank';
    setTimeout(() => { if (frame.isConnected) frame.src = href; }, 16);
  });
  dock.querySelector('[data-local-preview-full]')?.addEventListener('click', () => {
    artifactDockState.fullscreen = !artifactDockState.fullscreen;
    dock.classList.toggle('is-fullscreen', artifactDockState.fullscreen);
  });
  dock.querySelector('[data-local-preview-close]')?.addEventListener('click', () => closeArtifactDock({ recordDismiss: true }));
  const onKey = (event) => {
    if (event.key === 'Escape' && artifactDockState.open && !dock.classList.contains('hidden') && !document.querySelector('dialog[open]') && (Date.now() - lastDialogCloseAt > 120)) {
      if (artifactDockState.fullscreen) {
        artifactDockState.fullscreen = false;
        dock.classList.remove('is-fullscreen');
      } else {
        closeArtifactDock({ recordDismiss: true });
      }
    }
  };
  artifactDockState.onKey = onKey;
  window.addEventListener('keydown', onKey);
}

async function openLivePreview({ taskId, entry, html, files, title, artifactKey, auto = false } = {}) {
  const openSeq = ++artifactOpenSeq;
  const requestedTaskId = taskId || selectedId || null;
  try {
    initArtifactSplitter();
    const payload = taskId
      ? { taskId, ...(entry ? { entry } : {}) }
      : (files && Object.keys(files).length > 1)
        ? { files, entry: entry || 'index.html', name: title || entry || 'index.html' }
        : { html: html || (files ? files[entry || Object.keys(files)[0]] : ''), name: title || entry || 'preview.html' };
    const session = await api('/api/preview/session', { method: 'POST', body: JSON.stringify(payload) });
    if (openSeq !== artifactOpenSeq) return;
    if (requestedTaskId && selectedId !== requestedTaskId) return;

    window.closeChatCode?.();
    if (window.G0DBrowserLive?.isOpen?.()) window.G0DBrowserLive.close();
    if (window.G0DConclave?.isOpen?.()) window.G0DConclave.close();
    if (window.G0DVisualizer?.isOpen?.()) window.G0DVisualizer.close();
    if (typeof setInspector === 'function') setInspector(false);
    if (window.innerWidth <= 1220 && !document.body.classList.contains('sidebar-collapsed')) setSidebar(false);
    if (artifactDockState.onMessage) window.removeEventListener('message', artifactDockState.onMessage);
    if (artifactDockState.onKey) window.removeEventListener('keydown', artifactDockState.onKey);

    const fileEntries = files || (html ? { [title || session.entry || 'preview.html']: html } : null);
    const fileCount = fileEntries ? Object.keys(fileEntries).length : 0;
    artifactDockState.open = true;
    artifactDockState.liveDraft = false;
    artifactDockState.key = artifactKey || `${taskId || 'snippet'}:${session.entry}`;
    artifactDockState.manualOverrideForKey = auto ? null : (lastDetectedArtifact?.artifactKey || '__manual__');
    artifactDockState.taskId = requestedTaskId;
    artifactDockState.session = session;
    artifactDockState.title = title || session.entry || 'Live Preview';
    artifactDockState.files = fileEntries;
    artifactDockState.logs = [];
    artifactDockState.viewMode = 'preview';
    artifactDockState.consoleOpen = false;
    artifactDockState.fullscreen = false;
    artifactDockState.inspectMode = false;
    if (!auto) artifactDismissedKeys.delete(artifactDockState.key);
    window.G0DPreviewTabs?.remember({ taskId, entry, html, files, title, artifactKey, auto }, session);

    const dock = $('#artifact-dock');
    const splitter = $('#artifact-splitter');
    if (!dock) return;
    dock.classList.remove('hidden', 'is-fullscreen');
    splitter?.classList.remove('hidden');
    document.body.classList.add('artifact-open');
    if (auto && currentTab !== 'timeline') setReviewPreviewHidden(true);
    else if (!auto && currentTab !== 'timeline') chooseTab('timeline');

    const label = artifactDockState.title;
    codingPane.sync();
    const mediaKind = session.mediaKind || 'html';
    const isPdf = mediaKind === 'pdf';
    const isImage = mediaKind === 'image';
    const isDocument = !isPdf && !isImage;
    const iframeTag = isPdf
      ? `<iframe class="artifact-iframe artifact-pdf-frame" title="PDF preview of ${escapeHTML(label)}" src="${escapeHTML(session.url)}"></iframe>`
      : `<iframe class="artifact-iframe" sandbox="allow-scripts allow-pointer-lock allow-forms" title="Live preview of ${escapeHTML(label)}" src="${escapeHTML(session.url)}"></iframe>`;
    dock.innerHTML = `
      ${G0DPreviewTabs.toolbar({ label, entry: session.entry, fileCount, isDocument, viewport: artifactDockState.viewport })}
      <div class="artifact-stage vp-${isDocument ? escapeHTML(artifactDockState.viewport) : 'desktop'}">
        ${iframeTag}
      </div>
      <div class="artifact-code-view hidden" role="region" aria-label="Artifact source code"></div>
      <div class="panel-splitter-h artifact-console-splitter hidden" role="separator" aria-orientation="horizontal" aria-label="Resize preview console" title="Drag to resize console · Double-click to reset" tabindex="0"></div>
      <div class="artifact-console hidden" role="log" aria-label="Preview console">
        <p class="field-help live-console-empty">No console errors or warnings.</p>
      </div>`;

    window.G0DPreviewTabs?.mount(dock);
    const stage = dock.querySelector('.artifact-stage');
    const iframe = dock.querySelector('.artifact-iframe');
    const codePane = dock.querySelector('.artifact-code-view');
    const consoleSplitter = dock.querySelector('.artifact-console-splitter');
    const consolePane = dock.querySelector('.artifact-console');
    wireVerticalResize(consoleSplitter, {
      storageKey: 'g0dc0d3.consoleHeight',
      cssVar: '--artifact-console-height',
      defaultPx: 150,
      minPx: 72,
      maxPx: 400,
      fromBottom: true,
      anchorEl: dock,
    });
    const inspectBtn = dock.querySelector('[data-preview-inspect]');
    const consoleBtn = dock.querySelector('[data-preview-console]');
    const fullscreenBtn = dock.querySelector('[data-preview-fullscreen]');
    const countEl = dock.querySelector('.live-console-count');

    const setInspectMode = (next, notifyFrame = true) => {
      artifactDockState.inspectMode = Boolean(next);
      if (inspectBtn) {
        inspectBtn.classList.toggle('is-inspecting', artifactDockState.inspectMode);
        inspectBtn.setAttribute('aria-pressed', String(artifactDockState.inspectMode));
        G0DPreviewTabs.setTool(inspectBtn, artifactDockState.inspectMode ? 'Stop inspecting' : 'Inspect');
      }
      if (notifyFrame) {
        try { iframe?.contentWindow?.postMessage({ type: 'g0d-preview-inspect-mode', token: session.token, enabled: artifactDockState.inspectMode }, '*'); } catch {}
      }
    };
    iframe?.addEventListener('load', () => {
      if (artifactDockState.open && artifactDockState.session === session && artifactDockState.inspectMode) {
        try { iframe.contentWindow?.postMessage({ type: 'g0d-preview-inspect-mode', token: session.token, enabled: true }, '*'); } catch {}
      }
    });

    const renderConsole = () => {
      if (countEl) countEl.textContent = String(artifactDockState.logs.length);
      consoleBtn?.classList.toggle('has-errors', artifactDockState.logs.some(l => l.level === 'error'));
      if (!consolePane) return;
      consolePane.innerHTML = artifactDockState.logs.length
        ? artifactDockState.logs.map(l => `<div class="live-console-row level-${escapeHTML(l.level)}"><span class="live-console-lvl">${escapeHTML(l.level.toUpperCase())}</span><code>${escapeHTML(l.message)}</code></div>`).join('')
        : '<p class="field-help live-console-empty">No console errors or warnings.</p>';
    };

    const setFullscreen = next => {
      artifactDockState.fullscreen = Boolean(next);
      dock.classList.toggle('is-fullscreen', artifactDockState.fullscreen);
      if (fullscreenBtn) {
        fullscreenBtn.setAttribute('aria-pressed', String(artifactDockState.fullscreen));
        G0DPreviewTabs.setTool(fullscreenBtn, next ? 'Exit fullscreen' : 'Fullscreen', next ? 'shrink' : 'expand');
      }
    };

    const onMessage = event => {
      const data = event.data;
      if (!data || data.token !== session.token) return;
      if (event.source && iframe?.contentWindow && event.source !== iframe.contentWindow) return;
      if (data.type === 'g0d-preview-console') {
        artifactDockState.logs.push({ level: data.level === 'warn' ? 'warn' : 'error', message: String(data.message || '') });
        if (artifactDockState.logs.length > 50) artifactDockState.logs.shift();
        renderConsole();
        return;
      }
      if (data.type === 'g0d-preview-escape') {
        if (artifactDockState.inspectMode) setInspectMode(false, true);
        else if (artifactDockState.fullscreen) setFullscreen(false);
        return;
      }
      if (data.type === 'g0d-preview-inspect-cancel') {
        setInspectMode(false, false);
        return;
      }
      if (data.type === 'g0d-preview-picked' && data.element) {
        setInspectMode(false, false);
        const el = data.element;
        const sel = String(el.selector || el.tag || 'element').slice(0, 140);
        const dims = el.rect ? `${el.rect.w}×${el.rect.h}px` : '';
        const txt = el.text ? `"${String(el.text).slice(0, 60)}"` : '';
        const stParts = [];
        if (el.styles?.fontSize) stParts.push(`font ${el.styles.fontSize}`);
        if (el.styles?.color) stParts.push(`color ${el.styles.color}`);
        if (el.styles?.background && el.styles.background !== 'rgba(0, 0, 0, 0)' && el.styles.background !== 'transparent') stParts.push(`bg ${el.styles.background}`);
        const detail = [txt, dims, stParts.join(', ')].filter(Boolean).join(' · ');
        const snippet = `Element \`${sel}\`${detail ? ` (${detail})` : ''} in ${session.entry || label}:\n`;
        const input = $('#composer-input');
        if (input) {
          window.G0DDictation?.flushAndStop?.();
          const cur = input.value;
          input.value = cur ? `${cur.replace(/\s+$/, '')}\n${snippet}` : snippet;
          input.focus();
          input.selectionStart = input.selectionEnd = input.value.length;
          resizeComposer();
          captureComposerDraft();
          renderComposer();
        }
        toast(`Picked ${sel} — describe your edit.`);
      }
    };
    const onKey = event => {
      if (event.key === 'Escape' && artifactDockState.open && !dock.classList.contains('hidden') && !document.querySelector('dialog[open]') && (Date.now() - lastDialogCloseAt > 120)) {
        if (artifactDockState.inspectMode) {
          event.preventDefault();
          setInspectMode(false, true);
        } else if (artifactDockState.fullscreen) {
          event.preventDefault();
          setFullscreen(false);
        }
      }
    };
    artifactDockState.onMessage = onMessage;
    artifactDockState.onKey = onKey;
    window.addEventListener('message', onMessage);
    window.addEventListener('keydown', onKey);

    dock.onclick = event => {
      if (event.target.closest('[data-preview-close]')) { closeArtifactDock({ recordDismiss: true }); return; }
      const zoom = event.target.closest('[data-preview-zoom]');
      if (zoom) { G0DPreviewTabs.zoomPreview(dock, Number(zoom.dataset.previewZoom)); return; }
      if (event.target.closest('.preview-options button')) G0DPreviewTabs.closeMenu(true);
      const qaBtn = event.target.closest('[data-preview-qa]');
      if (qaBtn) {
        const tId = artifactDockState.taskId || selectedId;
        if (!tId || !session?.url) { toast('Open a task preview to run Auto-QA.'); return; }
        qaBtn.disabled = true;
        qaBtn.textContent = 'Running Auto-QA…';
        api(`/api/tasks/${encodeURIComponent(tId)}/browser/qa-preview`, {
          method: 'POST',
          body: JSON.stringify({ url: session.url }),
        }).then(report => {
          if (openSeq !== artifactOpenSeq || !artifactDockState.open || artifactDockState.session !== session) return;
          const checks = Array.isArray(report.checks) ? report.checks : [];
          for (const c of checks) {
            artifactDockState.logs.push({
              level: c.passed ? 'info' : 'error',
              message: `${c.passed ? '✓' : '✗'} [Auto-QA] ${c.label}: ${c.detail}`,
            });
          }
          if (artifactDockState.logs.length > 60) artifactDockState.logs = artifactDockState.logs.slice(-60);
          artifactDockState.consoleOpen = true;
          consolePane?.classList.remove('hidden');
          consoleSplitter?.classList.remove('hidden');
          consoleBtn?.setAttribute('aria-expanded', 'true');
          renderConsole();
          const failed = checks.filter(c => !c.passed);
          if (failed.length) {
            const summary = `Auto-QA found ${failed.length} issue${failed.length === 1 ? '' : 's'} in ${session.entry || label} (${report.score}%):\n${failed.map(f => `- ${f.label}: ${f.detail}`).join('\n')}\nPlease fix these issues cleanly.`;
            const input = $('#composer-input');
            if (selectedId === tId && input && !input.value.trim()) {
              input.value = summary;
              input.dispatchEvent(new Event('input', { bubbles: true }));
            }
            toast(`✦ Auto-QA ${report.score}% — ${failed.length} issue${failed.length === 1 ? '' : 's'} logged & staged in composer.`);
          } else {
            toast(`✦ Auto-QA 100% PASSED (${checks.length}/${checks.length} checks clean on Desktop & Mobile)!`);
          }
        }).catch(err => {
          if (openSeq !== artifactOpenSeq || !artifactDockState.open || artifactDockState.session !== session) return;
          toast(err?.message || 'Auto-QA failed.');
        }).finally(() => {
          qaBtn.disabled = false;
          qaBtn.textContent = 'Run Auto-QA';
        });
        return;
      }
      const modeBtn = event.target.closest('[data-artifact-mode]');
      if (modeBtn) {
        artifactDockState.viewMode = modeBtn.dataset.artifactMode;
        const isCode = artifactDockState.viewMode === 'code';
        if (isCode && artifactDockState.inspectMode) setInspectMode(false, true);
        stage.classList.toggle('hidden', isCode);
        codePane.classList.toggle('hidden', !isCode);
        if (isCode) renderArtifactCodePane(dock);
        dock.querySelectorAll('[data-artifact-mode]').forEach(b => {
          const active = b.dataset.artifactMode === artifactDockState.viewMode;
          b.classList.toggle('active', active);
          b.setAttribute('aria-pressed', String(active));
        });
        return;
      }
      const vpBtn = event.target.closest('[data-preview-vp]');
      if (vpBtn) {
        artifactDockState.viewport = vpBtn.dataset.previewVp;
        G0DPreviewTabs.setTool(dock.querySelector('.preview-picker summary'), 'Viewport · ' + G0DPreviewTabs.devices[artifactDockState.viewport], artifactDockState.viewport);
        stage.className = `artifact-stage vp-${artifactDockState.viewport}${artifactDockState.viewMode === 'code' ? ' hidden' : ''}`;
        dock.querySelectorAll('[data-preview-vp]').forEach(b => {
          const active = b.dataset.previewVp === artifactDockState.viewport;
          b.classList.toggle('active', active);
          b.setAttribute('aria-pressed', String(active));
        });
        return;
      }
      if (event.target.closest('[data-preview-inspect]')) {
        if (artifactDockState.viewMode === 'code') {
          artifactDockState.viewMode = 'preview';
          stage.classList.remove('hidden');
          codePane.classList.add('hidden');
          dock.querySelectorAll('[data-artifact-mode]').forEach(b => {
            const active = b.dataset.artifactMode === 'preview';
            b.classList.toggle('active', active);
            b.setAttribute('aria-pressed', String(active));
          });
        }
        setInspectMode(!artifactDockState.inspectMode, true);
        if (artifactDockState.inspectMode) toast('Click any element in the preview to inspect it (Esc to cancel).');
        return;
      }
      if (event.target.closest('[data-preview-reload]')) {
        setInspectMode(false, false);
        artifactDockState.logs.length = 0;
        renderConsole();
        iframe.src = `${session.url}?t=${Date.now()}`;
        iframe.addEventListener('load', () => { try { iframe.focus(); } catch {} }, { once: true });
        return;
      }
      const exportBtn = event.target.closest('[data-preview-export]');
      if (exportBtn) {
        const format = exportBtn.dataset.previewExport === 'png' ? 'png' : 'pdf';
        if (!session?.token) { toast('No active preview session to export.'); return; }
        const exportTitle = label;
        const origLabel = exportBtn.textContent;
        exportBtn.disabled = true;
        exportBtn.textContent = 'Exporting ' + format.toUpperCase() + '…';
        fetch('/api/preview/export', {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-g0d-request': '1' },
          body: JSON.stringify({ token: session.token, format, fullPage: true }),
        }).then(async resp => {
          if (!resp.ok) {
            let msg = `Export failed (${resp.status})`;
            try { const errJson = await resp.json(); if (errJson?.error) msg = typeof errJson.error === 'string' ? errJson.error : (errJson.error.message || msg); } catch {}
            throw new Error(msg);
          }
          const blob = await resp.blob();
          const safeStem = String(exportTitle || 'artifact').replace(/\.[a-z0-9]+$/i, '').replace(/[^a-zA-Z0-9._-]+/g, '-').replace(/^-|-$/g, '').slice(0, 60) || 'artifact';
          const outName = `${safeStem}.${format}`;
          const dlUrl = URL.createObjectURL(blob);
          const a = document.createElement('a');
          a.href = dlUrl;
          a.download = outName;
          document.body.appendChild(a);
          a.click();
          a.remove();
          setTimeout(() => URL.revokeObjectURL(dlUrl), 1500);
          toast(`Exported ${outName}`);
        }).catch(err => {
          toast(err?.message || `Failed to export ${format.toUpperCase()}.`);
        }).finally(() => {
          exportBtn.disabled = false;
          exportBtn.textContent = origLabel;
        });
        return;
      }
      if (event.target.closest('[data-preview-download]')) {
        downloadCurrentArtifact();
        return;
      }
      if (event.target.closest('[data-preview-console]')) {
        artifactDockState.consoleOpen = !artifactDockState.consoleOpen;
        consolePane.classList.toggle('hidden', !artifactDockState.consoleOpen);
        consoleSplitter?.classList.toggle('hidden', !artifactDockState.consoleOpen);
        consoleBtn?.setAttribute('aria-expanded', String(artifactDockState.consoleOpen));
        return;
      }
      if (event.target.closest('[data-preview-fullscreen]')) {
        setFullscreen(!artifactDockState.fullscreen);
      }
    };

    if (selectedData?.task) renderTaskMetaStrip(selectedData.task);
  } catch (err) {
    if (!auto) toast(err.message || 'Live preview failed.');
  }
}

function downloadCurrentArtifact() {
  const session = artifactDockState.session;
  const mediaKind = session?.mediaKind || 'html';
  const rawBase = String(artifactDockState.title || 'artifact').replace(/[^a-zA-Z0-9._-]+/g, '-').replace(/^-|-$/g, '').slice(0, 60) || 'artifact';
  const entryExt = (String(session?.entry || '').match(/\.[a-z0-9]{1,10}$/i) || [''])[0];
  const safeBase = entryExt && !rawBase.toLowerCase().endsWith(entryExt.toLowerCase()) ? `${rawBase}${entryExt}` : rawBase;
  if ((mediaKind === 'pdf' || mediaKind === 'image') && session?.url) {
    const a = document.createElement('a');
    a.href = mediaKind === 'image' ? `${session.url}?raw=1&download=1` : `${session.url}?download=1`;
    a.download = safeBase;
    document.body.appendChild(a);
    a.click();
    a.remove();
    toast(`Saved ${safeBase}`);
    return;
  }
  let filesMap = artifactDockState.files;
  // A bundle from a reply belongs together. A project has many files that this page never uses.
  const fromProject = !filesMap;
  if (!filesMap && artifactDockState.taskId && Array.isArray(selectedData?.files)) {
    filesMap = {};
    for (const f of selectedData.files) {
      if (/\.(?:html?|svg|md|markdown|css|m?js)$/i.test(f.path) && typeof f.content === 'string') filesMap[f.path] = f.content;
    }
  }
  const entryName = session?.entry;
  if (session?.kind === 'workspace' && session?.url && (!filesMap || (entryName && !Object.hasOwn(filesMap, entryName)))) {
    const a = document.createElement('a');
    a.href = `${session.url}?raw=1&download=1`;
    a.download = safeBase;
    document.body.appendChild(a);
    a.click();
    a.remove();
    toast(`Saved ${safeBase}`);
    return;
  }
  const entries = filesMap ? Object.entries(filesMap) : [];
  const exactEntry = entryName ? entries.find(([k]) => k === entryName) : null;
  const mdEntry = mediaKind === 'markdown' ? (exactEntry || entries.find(([k]) => /\.(?:md|markdown)$/i.test(k))) : null;
  const svgEntry = exactEntry && /\.svg$/i.test(exactEntry[0]) ? exactEntry : entries.find(([k]) => /\.svg$/i.test(k));
  const htmlEntry = exactEntry && /\.html?$/i.test(exactEntry[0]) ? exactEntry : entries.find(([k]) => /\.html?$/i.test(k));
  let filename = `${safeBase}.html`;
  let mime = 'text/html;charset=utf-8';
  let output = '';

  if (mdEntry) {
    output = mdEntry[1];
    mime = 'text/markdown;charset=utf-8';
    filename = /\.(?:md|markdown)$/i.test(safeBase) ? safeBase : `${safeBase}.md`;
  } else if (htmlEntry) {
    output = htmlEntry[1];
    // Inline sibling CSS & classic JS files for a self-contained single-file download
    for (const [fname, content] of entries) {
      if (fname === htmlEntry[0]) continue;
      const folder = htmlEntry[0].includes('/') ? htmlEntry[0].slice(0, htmlEntry[0].lastIndexOf('/') + 1) : '';
      const escF = (folder && fname.startsWith(folder) ? fname.slice(folder.length) : fname).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      if (/\.css$/i.test(fname)) {
        const linkRe = new RegExp(`<link\\b[^>]*href=["'](?:\\.\\/)?${escF}(?:[?#][^"']*)?["'][^>]*>`, 'i');
        const safeCss = content.replace(/<\/style(?=\s|>|\/)/gi, '<\\/style');
        if (linkRe.test(output)) output = output.replace(linkRe, () => `<style>\n${safeCss}\n</style>`);
        else if (!fromProject) output = /<\/head>/i.test(output) ? output.replace(/<\/head>/i, () => `<style>\n${safeCss}\n</style>\n</head>`) : `<style>\n${safeCss}\n</style>\n${output}`;
      } else if (/\.m?js$/i.test(fname) && !/\b(?:import|export)\s+/.test(content)) {
        const scriptRe = new RegExp(`<script\\b[^>]*src=["'](?:\\.\\/)?${escF}(?:[?#][^"']*)?["'][^>]*>\\s*<\\/script>`, 'i');
        const safeJs = content.replace(/<\/script(?=\s|>|\/)/gi, '<\\/script');
        if (scriptRe.test(output)) output = output.replace(scriptRe, () => `<script>\n${safeJs}\n</script>`);
        else if (!fromProject) output = /<\/body>/i.test(output) ? output.replace(/<\/body>/i, () => `<script>\n${safeJs}\n</script>\n</body>`) : `${output}\n<script>\n${safeJs}\n</script>`;
      }
    }
    filename = /\.html?$/i.test(safeBase) ? safeBase : `${safeBase}.html`;
  } else if (svgEntry) {
    output = svgEntry[1];
    mime = 'image/svg+xml;charset=utf-8';
    filename = /\.svg$/i.test(safeBase) ? safeBase : `${safeBase}.svg`;
  } else {
    toast('Nothing downloadable in this preview.');
    return;
  }

  const blob = new Blob([output], { type: mime });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
  toast(`Saved ${filename}`);
}

function detectTaskArtifact(data) {
  const task = data?.task;
  if (!task) return null;
  const events = Array.isArray(data.events) ? data.events : [];
  const files = Array.isArray(data.files) ? data.files : [];
  const diff = Array.isArray(data.diff) ? data.diff : [];

  // Priority 1: workspace HTML/SVG files written or modified during this task
  const changedPaths = new Set(diff.map(d => d.path));
  const wsHtmlEntry = previewEntryForWorkspace(files);
  const wsHasGeneratedHtml = wsHtmlEntry && (changedPaths.has(wsHtmlEntry) || diff.some(d => /\.(?:html?|svg|css|m?js)$/i.test(d.path)) || task.workspaceKind === 'conversation');
  if (wsHasGeneratedHtml) {
    const fileSig = files.filter(f => /\.(?:html?|svg|css|m?js)$/i.test(f.path)).map(f => `${f.path}:${quickHashString(f.content)}`).join('|');
    return {
      taskId: task.id,
      artifactKey: `ws:${task.id}:${wsHtmlEntry}:${quickHashString(fileSig)}`,
      entry: wsHtmlEntry,
      title: wsHtmlEntry,
      source: 'workspace',
    };
  }

  // Priority 2: latest assistant message containing a renderable HTML/CSS/JS bundle or SVG graphic
  for (let i = events.length - 1; i >= 0; i--) {
    const ev = events[i];
    if (ev.type !== 'model.response' || ev.data?.superseded) continue;
    const text = ev.data?.response?.text ?? ev.data?.text ?? ev.data?.response?.message ?? '';
    if (!text || (!text.includes('```') && !/<(?:svg|!doctype\s+html|html)\b/i.test(text))) continue;
    const bundle = extractArtifactBundle(text);
    if (bundle) {
      const sig = quickHashString(JSON.stringify(bundle.files || bundle.html));
      return {
        taskId: task.id,
        artifactKey: `chat:${task.id}:${ev.seq ?? i}:${sig}`,
        title: bundle.title,
        entry: bundle.entry,
        files: bundle.files,
        html: bundle.html,
        source: 'chat',
      };
    }
  }
  return null;
}

function detectAgentBrowserView(data) {
  const task = data?.task;
  const events = Array.isArray(data?.events) ? data.events : [];
  if (!task || !events.length) return null;
  for (let i = events.length - 1; i >= 0; i--) {
    const ev = events[i];
    if (ev.type !== 'tool.completed') continue;
    const name = ev.data?.name;
    if (name === 'browser.close' && ev.data?.result?.ok) return null;
    if (['browser.open', 'browser.act', 'browser.screenshot', 'browser.snapshot'].includes(name) && ev.data?.result?.ok && ev.data.result.screenshotUrl) {
      const r = ev.data.result;
      return {
        source: 'agent-browser',
        taskId: task.id,
        url: r.url || '',
        title: r.title || r.url || 'Contained Browser',
        screenshotUrl: r.screenshotUrl,
        viewport: r.viewport || null,
        elementCount: Array.isArray(r.elements) ? r.elements.length : null,
        consoleErrors: Array.isArray(r.consoleErrors) ? r.consoleErrors : [],
        artifactKey: `browser:${task.id}:${r.screenshotUrl}`,
      };
    }
  }
  return null;
}

function openAgentBrowserDock(view) {
  if (window.G0DBrowserLive?.open) {
    window.G0DBrowserLive.open(view?.taskId || selectedId || undefined);
    return;
  }
  const dock = $('#artifact-dock');
  const splitter = $('#artifact-splitter');
  if (!dock || !view) return;
  artifactOpenSeq += 1;
  window.closeChatCode?.();
  if (window.G0DBrowserLive?.isOpen?.()) window.G0DBrowserLive.close();
  if (window.G0DConclave?.isOpen?.()) window.G0DConclave.close();
  if (window.G0DVisualizer?.isOpen?.()) window.G0DVisualizer.close();
  setInspector(false);
  initArtifactSplitter();
  if (artifactDockState.onMessage) window.removeEventListener('message', artifactDockState.onMessage);
  if (artifactDockState.onKey) window.removeEventListener('keydown', artifactDockState.onKey);
  artifactDockState.onMessage = null;
  artifactDockState.open = true;
  artifactDockState.key = view.artifactKey;
  artifactDockState.title = view.title || 'Contained Browser';
  artifactDockState.files = null;
  artifactDockState.taskId = view.taskId;
  dock.classList.remove('hidden');
  splitter?.classList.remove('hidden');
  document.body.classList.add('artifact-open');
  const errCount = view.consoleErrors?.length || 0;
  const metaBits = [
    view.viewport?.width && view.viewport?.height ? `${view.viewport.width}×${view.viewport.height}` : '',
    Number.isFinite(view.elementCount) ? `${view.elementCount} refs` : '',
    errCount ? `${errCount} ${errCount === 1 ? 'issue' : 'issues'}` : '',
  ].filter(Boolean).join(' · ');
  dock.innerHTML = `
    <header class="artifact-toolbar">
      <div class="artifact-title-group">
        <span class="live-browser-dot" aria-hidden="true"></span>
        <span class="agent-browser-badge">Agent Browser</span>
        <code title="${escapeHTML(view.url)}">${escapeHTML(view.url || view.title)}</code>
        ${metaBits ? `<span class="agent-browser-meta">${escapeHTML(metaBits)}</span>` : ''}
      </div>
      <div class="live-browser-actions">
        ${view.url ? `<button type="button" class="button button-quiet live-browser-btn" data-browser-copy-url title="Copy current URL">Copy URL</button>` : ''}
        <button type="button" class="button button-quiet live-browser-btn" data-browser-refresh title="Refresh live screenshot">↻</button>
        <button type="button" class="button button-quiet live-browser-btn" data-preview-fullscreen aria-pressed="${artifactDockState.fullscreen ? 'true' : 'false'}" title="Toggle fullscreen (Esc exits)">${artifactDockState.fullscreen ? '✕ Exit full' : '⛶ Fullscreen'}</button>
        <button type="button" class="icon-button" data-preview-close aria-label="Close agent browser">×</button>
      </div>
    </header>
    <div class="agent-browser-stage">
      <img class="agent-browser-shot" src="${escapeHTML(view.screenshotUrl)}" alt="Contained agent browser view of ${escapeHTML(view.url || view.title)}">
    </div>
    ${errCount ? `<div class="artifact-console" role="log" aria-label="Browser console">${view.consoleErrors.map(l => `<div class="live-console-row level-${escapeHTML(l.level || 'error')}"><span class="live-console-lvl">${escapeHTML(String(l.level || 'error').toUpperCase())}</span><code>${escapeHTML(l.message || '')}</code></div>`).join('')}</div>` : ''}`;
  const setFullscreen = next => {
    artifactDockState.fullscreen = Boolean(next);
    dock.classList.toggle('is-fullscreen', artifactDockState.fullscreen);
    const fsBtn = dock.querySelector('[data-preview-fullscreen]');
    if (fsBtn) {
      fsBtn.setAttribute('aria-pressed', String(artifactDockState.fullscreen));
      fsBtn.textContent = artifactDockState.fullscreen ? '✕ Exit full' : '⛶ Fullscreen';
    }
  };
  const onKey = event => {
    if (event.key === 'Escape' && artifactDockState.open && artifactDockState.fullscreen && !document.querySelector('dialog[open]') && (Date.now() - lastDialogCloseAt > 120)) {
      event.preventDefault();
      setFullscreen(false);
    }
  };
  artifactDockState.onKey = onKey;
  window.addEventListener('keydown', onKey);
  dock.onclick = event => {
    if (event.target.closest('[data-preview-close]')) { closeArtifactDock({ recordDismiss: true }); return; }
    if (event.target.closest('[data-browser-copy-url]') && view.url) {
      navigator.clipboard?.writeText(view.url).then(() => toast('Copied browser URL.')).catch(() => {});
      return;
    }
    if (event.target.closest('[data-browser-refresh]')) {
      const img = dock.querySelector('.agent-browser-shot');
      const sep = view.screenshotUrl.includes('?') ? '&' : '?';
      if (img) img.src = `${view.screenshotUrl}${sep}t=${Date.now()}`;
      return;
    }
    if (event.target.closest('[data-preview-fullscreen]')) setFullscreen(!artifactDockState.fullscreen);
  };
  if (selectedData?.task) renderTaskMetaStrip(selectedData.task);
}

function syncArtifactDockForTask(data, taskChanged) {
  const task = data?.task;
  if (!task) return;
  const browserView = detectAgentBrowserView(data);
  if (browserView) {
    lastDetectedArtifact = browserView;
    renderTaskMetaStrip(task);
    // When G0DBrowserLive is loaded, avoid opening the legacy static screenshot dock on top of Live Browser Mirror!
    if (window.G0DBrowserLive) return;
    if (artifactDockState.open && artifactDockState.key === browserView.artifactKey) return;
    if (artifactDismissedKeys.has(browserView.artifactKey)) return;
    openAgentBrowserDock(browserView);
    return;
  }
  if (artifactDockState.open && String(artifactDockState.key || '').startsWith('browser:')) {
    closeArtifactDock({ recordDismiss: false });
  }
  const artifact = detectTaskArtifact(data);
  lastDetectedArtifact = artifact;
  renderTaskMetaStrip(task);
  if (taskChanged && artifactDockState.open && artifactDockState.taskId && artifactDockState.taskId !== task.id) {
    closeArtifactDock({ recordDismiss: false });
  }
  if (!artifact) {
    if (taskChanged && artifactDockState.open) closeArtifactDock({ recordDismiss: false });
    return;
  }
  if (ACTIVE.has(task.status) || task.draining) return;
  if (artifactDockState.open && artifactDockState.key === artifact.artifactKey) return;
  if (artifactDockState.open && artifactDockState.taskId === task.id && (String(artifactDockState.key || '').startsWith('ui-open:') || String(artifactDockState.key || '').startsWith('local-url:'))) return;
  if (artifactDockState.open && artifactDockState.manualOverrideForKey === artifact.artifactKey) return;
  if (artifactDismissedKeys.has(artifact.artifactKey)) return;
  if (!qolPrefs.autoOpenPreview) return;
  // Inline Mermaid renders right in the timeline (with ▶ Dock on demand), and narrow viewports stay spacious.
  if (artifact.entry === 'diagram.svg' || window.innerWidth < 1280) return;
  if (window.G0DVisualizer?.isOpen?.() || window.G0DConclave?.isOpen?.() || window.G0DBrowserLive?.isOpen?.()) return;
  if (artifact.source === 'workspace') {
    openLivePreview({ taskId: task.id, entry: artifact.entry, title: artifact.title, artifactKey: artifact.artifactKey, auto: true });
  } else {
    openLivePreview({ html: artifact.html, files: artifact.files, entry: artifact.entry, title: artifact.title, artifactKey: artifact.artifactKey, auto: true });
  }
}

let splitPaneFile = null;
const sourceViewFiles = new Set();
let fileJumpTarget = null;
const loadingOmittedFiles = new Set();
function ensureOmittedFileLoaded(file) {
  if (!file || !file.omitted || file.content !== null || !selectedId) return;
  const taskId = selectedId;
  const key = `${taskId}:${file.path}`;
  if (loadingOmittedFiles.has(key)) return;
  loadingOmittedFiles.add(key);
  api(`/api/tasks/${encodeURIComponent(taskId)}/file?path=${encodeURIComponent(file.path)}`)
    .then(res => {
      if (selectedId !== taskId) return;
      const live = selectedData?.files?.find(f => f.path === file.path);
      if (live) {
        live.content = res.content ?? null;
        live.omitted = false;
        live.binary = Boolean(res.binary || res.content === null);
      }
      renderFilePreview();
    })
    .catch(error => {
      if (selectedId !== taskId) return;
      const live = selectedData?.files?.find(f => f.path === file.path);
      if (live) live.loadFailed = error.code === 'READ_LIMIT' ? 'Over the 16 MiB preview limit.' : 'Could not load the file.';
      renderFilePreview();
    })
    .finally(() => loadingOmittedFiles.delete(key));
}
// Keep the original source for copying. The rendered code can contain line
// numbers, a formatted document, or blocks whose layout is deferred offscreen.
function bindFileCopy(button, source) {
  button.onclick = async () => {
    try {
      await navigator.clipboard.writeText(source);
      toast('File copied.');
    } catch {
      toast('Clipboard unavailable. Open Source and select the text to copy.');
    }
  };
}

function renderFileSource(pane, name, text, targetLine) {
  const pre = document.createElement('pre');
  pane.replaceChildren(pre);
  const lines = text.length <= 65536 ? text.split('\n', 1501) : null;
  if (lines && lines.length <= 1500) {
    const ext = name.includes('.') ? name.split('.').pop().toLowerCase() : '';
    const highlighted = splitHighlightedLines(highlightCode(text, ext));
    pre.innerHTML = lines.map((_, i) => {
      const n = i + 1;
      return '<span class="code-line' + (n === targetLine ? ' is-target-line' : '') + '" data-file-line="' + n +
        '"><span class="line-number" aria-hidden="true">' + n + '</span><span class="line-content">' +
        (highlighted[i] || ' ') + '</span></span>';
    }).join('');
    return lines.length;
  }

  // One text node per block instead of several DOM nodes per line. Keep
  // native selection and find, and give a requested line its own anchor.
  const fragment = document.createDocumentFragment();
  // Bound layout work even for minified bundles with a single huge line.
  let start = 0, offset = 0, line = 1, first = 1;
  while (true) {
    const end = text.indexOf('\n', start);
    const last = end === -1;
    const next = last ? text.length : end;
    if (last || line - first === 127 || line === targetLine || line + 1 === targetLine || next - offset >= 16384) {
      let pos = offset;
      do {
        let stop = Math.min(pos + 16384, next);
        if (stop < next && /[\uD800-\uDBFF]/.test(text[stop - 1])) stop--;
        const block = document.createElement('span');
        block.className = 'source-block' + (first === targetLine ? ' is-target-line' : '');
        if (pos === offset) block.dataset.fileLine = String(first);
        const estimated = Math.max(pos === offset ? line - first + 1 : 1, Math.ceil((stop - pos) / 90));
        block.style.setProperty('--source-lines', String(estimated));
        block.textContent = text.slice(pos, stop) || ' ';
        fragment.append(block);
        pos = stop;
      } while (pos < next);
      offset = next + 1;
      first = line + 1;
    }
    if (last) break;
    start = next + 1;
    line++;
  }
  pre.append(fragment);
  return line;
}

function renderFilePreview() {
  if (!$('#file-preview')) return;
  const selPath = fileSelections.get(selectedId);
  let file = selectedData?.files?.find(f => f.path === selPath);
  if (!file && typeof selPath === 'string' && (selPath.startsWith('@extra/') || selPath.startsWith('@artifacts/')) && selectedData) {
    selectedData.files = Array.isArray(selectedData.files) ? selectedData.files : [];
    file = { path: selPath, content: null, omitted: true };
    selectedData.files.push(file);
  }
  if (!file) return;
  const targetLine = (fileJumpTarget && fileJumpTarget.path === file.path) ? fileJumpTarget.line : null;
  const renderUnavailableBody = (f) => {
    if (f.omitted) {
      if (f.loadFailed) {
        return `<div class="panel-empty"><div><h3>File preview unavailable</h3><p>${Number.isFinite(f.bytes) ? `${f.bytes.toLocaleString()} bytes` : 'Large file'} · ${escapeHTML(f.loadFailed)}</p></div></div>`;
      }
      ensureOmittedFileLoaded(f);
      return `<div class="panel-empty"><div><h3>Loading file…</h3><p>${Number.isFinite(f.bytes) ? `${f.bytes.toLocaleString()} bytes` : 'Text file'} · fetching preview on demand.</p></div></div>`;
    }
    return `<div class="panel-empty"><div><h3>Binary file</h3><p>${Number.isFinite(f.bytes) ? `${f.bytes.toLocaleString()} bytes` : 'Binary content'} · text preview unavailable.</p></div></div>`;
  };
  const splitFile = splitPaneFile && selectedData.files.find(f => f.path === splitPaneFile && f.path !== file.path);
  const preview = $('#file-preview');
  const renderPane = (container, f, right = false) => {
    const name = escapeHTML(f.path);
    const close = right ? '<button type="button" class="button button-quiet" data-close-split>Close</button>' : '';
    const header = `<header class="file-preview-header"><code title="${name}">${name}</code>`;
    if (f.content === null) {
      container.innerHTML = header + close + '</header>' + renderUnavailableBody(f);
      return;
    }
    const source = typeof f.content === 'string' ? f.content : pretty(f.content);
    const jump = right ? null : targetLine;
    const key = `${selectedId}:${f.path}`;
    const entry = !splitFile && previewEntryForWorkspace(selectedData.files, f.path);
    const edit = !splitFile && selectedData.task.workspaceMode === 'copy' && !selectedData.task.planMode;
    container.innerHTML = header +
      (edit ? `<button type="button" class="button button-quiet" data-copy-edit="${name}">Edit</button>` : '') +
      (entry ? `<button type="button" class="button button-primary file-live-preview-btn" data-workspace-preview="${escapeHTML(entry)}" title="Launch interactive live preview">▶ Live Preview</button>` : '') +
      (!splitFile ? `<button type="button" class="button button-quiet" data-editor-line="${jump || 1}">${codingPane.editorLabel()}</button>` : '') +
      `<button type="button" class="button button-quiet" data-mention-file="${name}" title="Mention @${name} in chat">@ Mention</button>
       <button type="button" class="button button-quiet" data-copy-file>Copy file</button>` +
      (close || '<button type="button" class="button button-quiet" data-split-view title="Open another file in split view">Split</button>') +
      '</header><div class="file-code" tabindex="0" role="region" aria-label="File contents"></div><footer class="file-preview-footer"></footer>';
    bindFileCopy(container.querySelector('[data-copy-file]'), source);
    const pane = container.querySelector('.file-code');
    const footer = container.querySelector('.file-preview-footer');
    if (!splitFile && richDocument(f.path) && !/\.html?$/i.test(f.path)) {
      const sourceMode = sourceViewFiles.has(key) || Boolean(jump);
      const toggle = document.createElement('button');
      toggle.type = 'button'; toggle.className = 'button button-quiet';
      toggle.textContent = sourceMode ? 'Preview' : 'Source';
      toggle.onclick = () => { if (sourceMode) sourceViewFiles.delete(key); else sourceViewFiles.add(key); fileJumpTarget = null; renderFilePreview(); };
      container.querySelector('.file-preview-header').append(toggle);
      if (!sourceMode) {
        pane.classList.add('document-preview');
        renderDocumentPreview(pane, f.path, source);
        footer.hidden = true;
        return;
      }
    }
    const count = renderFileSource(pane, f.path, source, jump);
    footer.textContent = `${count.toLocaleString()} ${count === 1 ? 'line' : 'lines'} · Read only`;
  };
  if (splitFile) {
    const editor = document.createElement('div');
    editor.className = 'split-pane-editor';
    preview.replaceChildren(editor);
    for (const item of [file, splitFile]) {
      const pane = document.createElement('div');
      pane.id = item === file ? 'pane-left' : 'pane-right';
      pane.className = 'editor-pane';
      editor.append(pane);
      renderPane(pane, item, item === splitFile);
    }
  } else {
    splitPaneFile = null;
    renderPane(preview, file);
  }
  if (file.content === null) return;
  if (targetLine) {
    fileJumpTarget = null;
    requestAnimationFrame(() => {
      const lineEl = $(`#file-preview [data-file-line="${targetLine}"]`);
      lineEl?.scrollIntoView({ block: 'center', behavior: 'smooth' });
    });
  }
}

/* ── Terminal emulator ──────────────────────────────────────── */
const ANSI_COLORS = ['#282828','#cc241d','#98971a','#d79921','#458588','#b16286','#689d6a','#a89984',
  '#928374','#fb4934','#b8bb26','#fabd2f','#83a598','#d3869b','#8ec07c','#ebdbb2'];
function ansiToHtml(text) {
  let fg = null, bold = false, result = '';
  const parts = String(text).split(/(\x1b\[[0-9;]*m)/g);
  for (const part of parts) {
    if (part.startsWith('\x1b[')) {
      const codes = part.slice(2, -1).split(';').map(Number);
      for (const code of codes) {
        if (code === 0) { fg = null; bold = false; }
        else if (code === 1) bold = true;
        else if (code >= 30 && code <= 37) fg = code - 30;
        else if (code >= 90 && code <= 97) fg = code - 82;
        else if (code === 39) fg = null;
      }
    } else {
      const escaped = escapeHTML(part);
      if (fg !== null) {
        const idx = Math.max(0, Math.min(15, fg + (bold && fg < 8 ? 8 : 0)));
        result += `<span class="ansi-fg-${idx}">${escaped}</span>`;
      } else if (bold) {
        result += `<strong>${escaped}</strong>`;
      } else {
        result += escaped;
      }
    }
  }
  return result;
}


function fuzzyScore(query, text) {
  if (!query) return 1;
  const hay = String(text || '').toLowerCase();
  const tokens = String(query).trim().toLowerCase().split(/\s+/).filter(Boolean);
  if (!tokens.length) return 1;
  let total = 0;
  for (const tok of tokens) {
    const idx = hay.indexOf(tok);
    if (idx >= 0) {
      const boundary = idx === 0 || /[\s/_.:-]/.test(hay[idx - 1]);
      total += 120 - Math.min(idx, 50) + (idx === 0 ? 40 : boundary ? 20 : 0);
      continue;
    }
    if (tok.length <= 2) return 0;
    let qi = 0, score = 0, streak = 0, maxStreak = 0, firstIdx = -1, lastIdx = -1, boundaries = 0;
    for (let hi = 0; hi < hay.length && qi < tok.length; hi++) {
      if (hay[hi] === tok[qi]) {
        if (firstIdx < 0) firstIdx = hi;
        lastIdx = hi;
        qi++;
        streak++;
        if (streak > maxStreak) maxStreak = streak;
        const isBound = hi === 0 || /[\s/_.:-]/.test(hay[hi - 1]);
        if (isBound) boundaries++;
        score += 4 + streak * 3 + (isBound ? 10 : 0);
      } else {
        streak = 0;
      }
    }
    if (qi !== tok.length) return 0;
    const span = lastIdx - firstIdx + 1;
    // Reject scattered noise matches (e.g., "worktree" matching isolated letters across "Theme: Alabaster ...")
    if (span > tok.length * 3 && boundaries < Math.min(3, tok.length) && maxStreak < Math.min(3, tok.length)) return 0;
    total += Math.max(1, score - Math.max(0, span - tok.length) * 2);
  }
  return total;
}

let messageMatches = [], searchTimer, searchGeneration = 0;
function findMessages(query) {
  clearTimeout(searchTimer);
  const version = ++searchGeneration;
  messageMatches = [];
  if (query.trim().length < 2) return;
  searchTimer = setTimeout(async () => {
    try {
      const data = await api('/api/search-messages', {method:'POST',body:JSON.stringify({query})});
      if (version !== searchGeneration || !$('#command-palette-dialog').open) return;
      messageMatches = data.hits;
      renderCommands();
    } catch { /* Local title and command matches remain available. */ }
  }, 180);
}
async function openSearchHit({id,seq}) {
  await selectTask(id);
  if (selectedId !== id) return;
  const target = document.querySelector('[data-fork-from-seq="' + seq + '"],[data-message="history-user-' + seq + '"]');
  if (target) {
    autoFollowPinned = false;
    (target.closest('article') || target).scrollIntoView({block:'center'});
    return;
  }
  // Older messages may be outside the rendered window. Recheck visibility on the server.
  const data = await api('/api/search-messages',{method:'POST',body:JSON.stringify({id,seq})});
  if (selectedId === id && data.text) {
    $('#message-match pre').textContent = data.text;
    $('#message-match').showModal();
  }
}
function openCommands() {
  findMessages('');
  commandReturnFocus = document.activeElement;
  dismissDrawers();
  const input = $('#palette-input');
  const dialog = $('#command-palette-dialog');
  if (!input || !dialog) return;
  input.value = '';
  commandIndex = 0;
  renderCommands();
  if (!dialog.open) dialog.showModal();
  input.focus();
}

function renderCommands() {
  const input = $('#palette-input');
  if (!input) return;
  const query = input.value.trim().toLowerCase();
  const task = selectedData?.task?.id === selectedId ? selectedData.task : null;
  const idle = task && !ACTIVE.has(task.status) && !task.draining && task.status !== 'cancelled' && !isCrewBusy(task);
  const actions = [
    { kind: 'action', title: 'New chat / task', detail: 'Start a fresh conversation', keywords: 'new chat conversation thread', run: newConversation },
    { kind: 'action', title: 'Attach folder / repository…', aliases: ['folder', 'add project', 'attach repository', 'attach folder'], detail: 'Unlock coding tools, diffs, files & worktrees in this chat (⌘⇧G)', keywords: 'folder repo project attach godcode workspace /godcode', run: () => toggleProjectPopover() },
    { kind: 'action', title: 'Open Git Worktrees', detail: 'Compare multi-model patches on isolated branches', keywords: 'worktree git branch diff race godcode', run: () => { $('#open-worktrees')?.click(); } },
    { kind: 'action', title: 'Explore a finished change', aliases: ['example diff', 'finished change'], detail: 'Offline patch review demo', keywords: 'example diff demo patch review', run: openFinishedChange },
    { kind: 'action', title: 'Open project', detail: 'Work in a local source copy', keywords: 'import folder workspace', run: () => openCreate(undefined, { source: 'project' }) },
    { kind: 'action', title: 'Prompt commands', detail: 'Create and edit ! shortcuts', keywords: 'prompts bang shortcuts', run: () => openSettings('prompts') },
    { kind: 'action', title: 'Scheduled Jobs & Crons', detail: 'Create, run, or pause recurring & timed automations (/schedules)', keywords: 'cron schedule recurring timer automation jobs launchd /cron /schedules', run: () => openSettings('schedules') },
    { kind: 'action', title: 'North Star AutoResearch (Hill-Climb)', detail: 'Launch multi-hour/multi-day git-atomic autonomous optimization (/northstar)', keywords: 'northstar autoresearch hill climb optimize overnight marathon /northstar /climb', run: () => window.G0DNorthStar?.openLauncher ? window.G0DNorthStar.openLauncher() : openSettings('schedules') },
    { kind: 'action', title: 'Sounds & Notifications Settings', detail: 'Configure optional chimes, sound packs, volume & OS notifications (/alerts)', keywords: 'sound chime audio notification alert banner bell volume dock /alerts /sounds /notifications', run: () => openSettings('notifications') },
    { kind: 'action', title: window.G0DAlerts?.get?.().muted ? 'Unmute Sounds & Notifications' : 'Mute Sounds & Notifications', detail: window.G0DAlerts?.get?.().muted ? 'Resume optional chimes and desktop alerts (/mute)' : 'Silence all chimes and desktop notifications — Do Not Disturb (/mute)', keywords: 'mute unmute silence quiet dnd do not disturb sound alert notification /mute', run: () => { if (!window.G0DAlerts) return; const next = !window.G0DAlerts.get().muted; window.G0DAlerts.update({ muted: next }); toast(next ? 'Sounds & notifications muted.' : 'Sounds & notifications unmuted.'); } },
    ...(task ? [
      { kind: 'action', title: pinnedTaskIds.has(task.id) ? 'Unpin conversation' : 'Pin conversation', detail: pinnedTaskIds.has(task.id) ? 'Remove from Pinned group at top of sidebar' : 'Float this conversation to the top of your sidebar', keywords: 'pin unpin star favorite top sidebar', run: () => togglePinTask(task.id) },
      { kind: 'action', title: 'Rename conversation', detail: 'Edit the current conversation title', keywords: 'rename title name /rename', run: () => startInlineRename(task, $('#selected-title')) },
      { kind: 'action', title: 'Auto-title conversation (/retitle)', detail: 'Generate a fresh, witty title from this chat', keywords: 'retitle auto title name sparkle flair /retitle', run: () => retitleTaskAction(task) },
      { kind: 'action', title: 'Fork current task', detail: 'Branch into a new conversation', keywords: 'branch clone duplicate /fork', run: () => forkTaskAction(task) },
      { kind: 'action', title: 'Delete conversation', detail: 'Permanently delete this chat and workspace', keywords: 'delete remove purge trash', run: () => purgeTaskAction(task) },
      { kind: 'action', title: task.planMode ? 'Switch to Build Mode' : 'Toggle Plan Mode', detail: task.planMode ? 'Allow edits and commands' : 'Read-only planning mode (⌘⇧P)', keywords: 'plan build mode /plan /build', run: () => togglePlanMode(task) },
      ...(idle ? [
        ...(task.workspaceMode === 'live_rw' ? [] : [{ kind: 'action', title: 'Rewind checkpoint', detail: 'Undo the latest git checkpoint (/undo)', keywords: 'undo restore revert git', run: () => rewindTaskAction(task, 1) }]),
        { kind: 'action', title: 'Compact context', detail: 'Summarize into fresh eyes (/compact)', keywords: 'summarize memory compress', run: () => compactTaskAction(task) },
      ] : []),
      { kind: 'action', title: 'Copy Markdown transcript', detail: 'Copy conversation as Markdown (/export)', keywords: 'export copy markdown share', run: () => copyTranscriptAction(task) },
      { kind: 'action', title: task.autopilot?.active ? 'Configure / Stop Autopilot' : 'Conversation Autopilot (/autopilot)', detail: 'Self-prompt for 1h–12h or until milestone (with Overseer Twin)', keywords: 'autopilot loop twin self prompt overnight /autopilot', run: () => openAutopilotDialog(task.id) },
      { kind: 'action', title: 'Model route', detail: 'Preferred model and fallbacks', keywords: 'model picker route', run: () => $('#composer-model')?.click() },
      { kind: 'action', title: 'Task details', detail: 'Checks, checkpoints, and usage', keywords: 'inspector evidence', run: () => setInspector(true, true) },
      ...['timeline', 'changes', 'files', 'checks', 'commands', 'activity'].map(tab => ({
        kind: 'action',
        title: tab === 'timeline' ? 'Conversation' : tab === 'commands' ? 'Terminal · Commands' : humanize(tab),
        detail: 'Switch task view',
        keywords: `tab view ${tab}`,
        run: () => { chooseTab(tab); $(`[data-tab="${tab}"]`)?.focus(); }
      })),
    ] : [
      { kind: 'action', title: 'Toggle Plan Mode', detail: draftPlanMode ? 'Start next chat in Build Mode' : 'Start next chat in read-only Plan Mode', keywords: 'plan build /plan /build', run: () => togglePlanMode(null) },
    ]),
    { kind: 'action', title: 'Forge Task Megaprompt (/forge)', detail: 'Synthesize a model-calibrated Megaprompt & acceptance rubric in the composer', keywords: 'forge megaprompt metaprompt metacognition ultra /forge', run: () => { const c = $('#composer-input'); if (c) { c.value = c.value.trim() ? `/forge ${c.value.trim()}` : '/forge '; c.focus(); } } },
    { kind: 'action', title: 'Open The Conclave (Multi-Agent Stage)', aliases: ['conclave', 'multi-agent', 'multi agent'], detail: 'Visualize parallel subagents, Diff Races, and Conclave councils (/conclave)', keywords: 'conclave swarm multi agent subagent crew arena council stage /conclave /swarm', run: () => window.G0DConclave?.open() },
    { kind: 'action', title: 'Open Harnesses', aliases: ['harness', 'harnesses'], detail: 'Connected apps · Message Codex, Claude Code or Antigravity · /harness', keywords: 'connected apps harnesses cli codex claude antigravity', run: () => window.G0DConclave?.open({ lens: 'apps', fromSidebar: true }) },
    { kind: 'action', title: 'Forge Conclave Agent (Stats Builder)', detail: 'Build a custom specialist with live benchmark radar stats from any API or CLI harness', keywords: 'conclave agent builder stats radar roster codex claude hermes grok antigravity', run: () => { window.G0DConclave?.open({ lens: 'roster' }); window.G0DConclave?.openBuilder(null); } },
    { kind: 'action', title: 'Open Live Browser Mirror (/browser)', detail: 'Watch your agent navigate, click, and test apps live or pop out a real Chromium window', keywords: 'browser live watch screencast window headless non-headless chrome /browser', run: () => window.G0DBrowserLive?.open() },
    { kind: 'action', title: 'Toggle Visible Browser Window', detail: 'Switch the contained agent browser between headless mirror and a real visible Chromium window', keywords: 'browser window visible non-headless popout chrome watch', run: () => { window.G0DBrowserLive?.open(); window.G0DBrowserLive?.toggleWindowMode(); } },
    { kind: 'action', title: 'Open Live Sidecar Visualizer (/visualize)', detail: 'Generate an isolated interactive HTML/SVG dashboard tracking what the agent is doing live', keywords: 'visualize visualizer dashboard chart graph watch monitor /visualize', run: () => window.G0DVisualizer?.open(selectedId, { autoGenerate: true }) },
    { kind: 'action', title: 'Open Models & Subscriptions', detail: 'CLI logins, API keys, and local models', keywords: 'claude codex gemini copilot ollama key provider /model', run: () => openSettings('models', { subtab: 'connections' }) },
    { kind: 'action', title: 'Configure HyperTuner (AutoTemp)', detail: 'Toggle Off / Passive / Active adaptive temperature & sampling profiles', keywords: 'hypertuner autotemp temperature sampling bayes top_p min_p', run: () => openSettings('hypertuner') },
    { kind: 'action', title: 'System Prompts & Tool Schemas', detail: 'Inspect and edit every system prompt & JSON tool schema (/system)', keywords: 'system prompt tool schema transparency edit override /system /schemas', run: () => openSettings('system', { subtab: 'prompts' }) },
    { kind: 'action', title: 'Prefills & Message Shaping', detail: 'Experiment with system/user conditioning and assistant/reasoning prefills (/prefill)', keywords: 'prefill shaping conditioning think reasoning steering lab /prefill /inject', run: () => openSettings('system', { subtab: 'lab' }) },
    { kind: 'action', title: 'Open Overseer Quick Controls', detail: 'Toggle Overseer auto-recovery & soft-refusal judge', keywords: 'overseer judge refusal unblock recovery', run: () => toggleOverseerPopover(true) },
    { kind: 'action', title: 'Overseer Overwatch Security Sweep (/overwatch)', detail: 'Configure Off / Scheduled Daily / Active Monitor security sweeps', keywords: 'overwatch security sweep malware injection monitor audit overseer /overwatch', run: () => openSettings('overwatch') },
    { kind: 'action', title: 'Run Overwatch Security Sweep Now (/sweep)', detail: 'Audit agent traces, memories, workspaces, hooks & LaunchAgents right now', keywords: 'overwatch security sweep scan malware injection audit now /sweep', run: () => runOverwatchSweepAction({ openSettingsAfter: true }) },
    { kind: 'action', title: 'Overseer Advisor · Improvement Suggestions (/advise)', detail: 'Review or enable proactive prompt, /skill, Memory 3.0 & framework upgrade proposals', keywords: 'advisor advise interject suggest improve prompt skill memory framework overseer /advise', run: () => openSettings('advisor') },
    { kind: 'action', title: 'Choose Theme…', detail: 'Switch between 11 dark & light workspace themes (/theme)', keywords: 'theme skin appearance dark light color /theme', run: () => window.G0DThemes?.togglePopover?.(true) },
    { kind: 'action', title: 'Hardened Security Mode (Red Team / Bounty)', detail: 'Strict ZDR + secret scrubbing + Ask Shell gate + Ephemeral Session', keywords: 'hardened security red team bounty opsec zdr privacy', run: () => { openSettings('privacy'); } },
    { kind: 'action', title: 'Open Privacy & ZDR Shield', aliases: ['airgap', 'local only', 'local-only', 'air gap'], detail: 'Zero telemetry, Hardened/Lockdown, Target Scope, Clear Session & Shred All Data (/privacy)', keywords: 'privacy zdr zero telemetry airgap lockdown local only audit clear shred wipe burn scope /privacy /zdr', run: () => openSettings('privacy') },
    { kind: 'action', title: 'Open Memory & Skills', detail: 'Cross-session memory and reusable /skills', keywords: 'remember memory skills slash commands /memory /skill', run: () => openSettings('memory') },
    { kind: 'action', title: 'Import workspace', detail: 'Bring over chats and skills from another app (/migrate)', keywords: 'import migrate chat history claude codex antigravity gemini pi chatgpt jsonl export /import /migrate', run: () => openSettings('import') },
    { kind: 'action', title: 'Open Permission Gate', detail: 'Review, Balanced, Autonomous, shell commands, and checks', keywords: 'permissions approval ask shell auto-edit autonomous guardrails tools', run: () => openSettings('tools') },
    { kind: 'action', title: 'Keyboard Shortcuts', detail: 'View all keyboard hotkeys and slash commands (?)', keywords: 'shortcuts hotkeys keys help ?', run: () => { dismissDrawers(); if (!$('#shortcuts-dialog')?.open) $('#shortcuts-dialog')?.showModal(); } },
    { kind: 'action', title: 'Replay Quick Tour', detail: 'Walk through GODMODƎ highlights', keywords: 'tour onboarding walkthrough guide', run: () => { window.SetupUI?.openTour?.(); } },
    { kind: 'action', title: 'Check for Updates', detail: 'Check GitHub Releases for a newer G0DM0D3 version (zero telemetry)', keywords: 'update upgrade version release latest check', run: () => { window.checkForUpdates?.({ openSettings: false, announce: true, openOnUpdate: true }); } },
    { kind: 'action', title: 'Settings (⌘,)', detail: 'General preferences and adaptive recovery', keywords: 'preferences theme font recovery settings', run: () => openSettings('general') },
  ];
  const themeActions = window.G0DThemes ? window.G0DThemes.list().map(t => ({
    kind: 'action',
    title: `Theme: ${t.name}`,
    detail: t.desc,
    keywords: `theme skin appearance color ${t.id} ${t.name} ${t.badge} /theme`,
    run: () => window.G0DThemes.apply(t.id, { persist: true, notify: true })
  })) : [];
  const skills = (state.skills || []).map(skill => {
    const cmd = skill.command || `/${skill.name}`;
    return {
      kind: 'skill',
      title: cmd,
      detail: `${skill.scope === 'project' ? 'Project skill' : 'Global skill'}${skill.description ? ` · ${skill.description}` : ''}`,
      keywords: `${skill.name} ${skill.description || ''} ${skill.source || ''} skill slash`,
      run: () => {
        const composer = $('#composer-input');
        if (composer) {
          window.G0DDictation?.flushAndStop?.();
          composer.value = `${cmd} `;
          composer.focus();
          resizeComposer();
          captureComposerDraft();
          renderComposer();
          toast(`Loaded ${cmd} — add arguments or press Enter to send.`);
        }
      },
    };
  });
  const tasks = state.tasks.map(item => ({
    kind: 'task',
    title: item.title || 'Untitled task',
    detail: `${projectLabel(item) ? `${projectLabel(item)} · ` : ''}${item.pendingApproval ? 'Approval required' : taskStatusLabel(item)}`,
    keywords: `${item.objective || ''} ${item.id} task thread`,
    run: () => selectTask(item.id).then(() => $('#main-content').focus({ preventScroll: true })),
  }));
  const all = [...actions, ...themeActions, ...skills, ...tasks];
  if (query) {
    commandItems = all
      .map(item => ({ item, score: item.aliases?.includes(query) ? Infinity : Math.max(fuzzyScore(query, item.title) * 1.3, fuzzyScore(query, `${item.title} ${item.detail} ${item.keywords || ''}`)) }))
      .filter(entry => entry.score > 0)
      .sort((a, b) => b.score - a.score)
      .slice(0, 30)
      .map(entry => entry.item);
  } else {
    commandItems = [...tasks.slice(0, 6), ...actions.slice(0, 18), ...skills.slice(0, 6)].slice(0, 30);
  }
  commandIndex = Math.max(0, Math.min(commandIndex, commandItems.length - 1));
  if (query) {
    const hits = messageMatches.flatMap(hit => {
      const chat = state.tasks.find(t => t.id === hit.id && t.contextMode !== 'clean');
      return chat ? [{kind:'message',title:chat.title || 'Conversation',detail:hit.excerpt,run:()=>openSearchHit(hit)}] : [];
    });
    commandItems.splice(Math.min(commandItems.length, 4), 0, ...hits);
  }
  const kindLabelMap = { message:'MESSAGE', action: 'ACTION', skill: 'SKILL', task: 'TASK' };
  $('#command-results').innerHTML = commandItems.length
    ? commandItems.map((item, index) => `<button type="button" role="option" id="command-option-${index}" class="command-result ${index === commandIndex ? 'active' : ''}" data-command-index="${index}" aria-selected="${index === commandIndex}" tabindex="-1"><span class="palette-kind palette-kind-${escapeHTML(item.kind || 'action')}">${escapeHTML(kindLabelMap[item.kind] || 'ACTION')}</span><span class="palette-title">${escapeHTML(item.title)}</span><small>${escapeHTML(item.detail)}</small></button>`).join('')
    : '<p class="command-empty">No matching actions, skills, or conversations.</p>';
  if (commandItems.length) input.setAttribute('aria-activedescendant', `command-option-${commandIndex}`);
  else input.removeAttribute('aria-activedescendant');
}

function runCommand(index) {
  const command = commandItems[index];
  if (!command) return;
  commandReturnFocus = null;
  $('#command-palette-dialog')?.close();
  if (narrowLayout.matches) { setSidebar(false); setInspector(false); }
  command.run();
}

function renderEvidence(task) {
  if (['answered', 'imported'].includes(task.completionKind)) { $('#evidence').innerHTML = `<p class="evidence-note">${escapeHTML(task.completionKind === 'imported' ? 'Imported conversation history. No code verification was performed.' : task.outcome?.kind === 'declined' ? 'Request declined. No code verification was performed.' : 'Reply received. No code verification was performed.')}</p>`; return; }
  const verification = task.verification;
  const provider = providerById(task.providerId);
  const observedKinds = taskProviders(task).map((id) => providerById(id)?.kind).filter(Boolean);
  const scriptedOnly = observedKinds.length && observedKinds.every((kind) => kind === 'scripted');
  const evidenceLabel = scriptedOnly ? 'Scripted test · fixture results.' : provider?.kind === 'scripted' ? 'Scripted model · see Activity for history.' : 'Checks cover this snapshot.';
  if (!verification) {
    $('#evidence').innerHTML = `<div class="verification-banner"><span class="verification-symbol" aria-hidden="true">◎</span><div><strong>Not checked</strong></div></div><p class="evidence-note">${escapeHTML(evidenceLabel)}</p>`;
    return;
  }
  const stale = verification.status === 'pass' && !checksCurrent(task);
  const status = stale ? 'unknown' : verification.status ?? 'unknown';
  const title = stale ? 'Files changed since checks ran' : status === 'pass' ? 'Checks passed' : status === 'fail' ? 'Checks failed' : 'Checks incomplete';
  const symbol = status === 'pass' ? '✓' : status === 'fail' ? '×' : '◌';
  const checks = Array.isArray(verification.checks) ? verification.checks : [];
  const renderCheck = (check) => `<div class="evidence-check"><span class="check-icon ${escapeHTML(check.status)}" aria-label="${escapeHTML(check.status)}">${check.status === 'pass' ? '✓' : check.status === 'fail' ? '×' : '?'}</span><div><strong>${escapeHTML(check.name)}</strong>${check.detail ? `<p>${escapeHTML(typeof check.detail === 'string' ? check.detail : pretty(check.detail))}</p>` : ''}</div></div>`;
  const passedChecks = checks.filter((check) => check.status === 'pass');
  const attentionChecks = checks.filter((check) => check.status !== 'pass');
  const passedOpen = Boolean($('#passed-checks')?.open);
  $('#evidence').innerHTML = `<div class="verification-banner ${escapeHTML(status)}"><span class="verification-symbol" aria-hidden="true">${symbol}</span><div><strong>${title}</strong><p>${checks.length} recorded ${checks.length === 1 ? 'check' : 'checks'}${verification.durationMs != null ? ` · ${duration(verification.durationMs)}` : ''}</p></div></div>${attentionChecks.length ? `<div class="evidence-check-list attention-checks">${attentionChecks.map(renderCheck).join('')}</div>` : ''}${passedChecks.length ? `<details id="passed-checks" class="passed-checks" ${passedOpen ? 'open' : ''}><summary><span>✓ ${passedChecks.length} passed ${passedChecks.length === 1 ? 'check' : 'checks'}</span><span class="details-caret" aria-hidden="true">⌄</span></summary><div class="evidence-check-list">${passedChecks.map(renderCheck).join('')}</div></details>` : ''}${verification.snapshotHash ? `<div class="snapshot-label">CHECKED SNAPSHOT<code title="${escapeHTML(verification.snapshotHash)}">${escapeHTML(verification.snapshotHash.slice(0, 20))}…</code></div>` : ''}<p class="evidence-note">${escapeHTML(evidenceLabel)}</p>`;
}

function renderPolicy(task) { renderRecoveryControl(task); }

function syncPreferredSelect(selector, ids, preferred, disabled = false) {
  const select = $(selector);
  const options = ids.map(id => `<option value="${escapeHTML(id)}">${escapeHTML(providerById(id)?.label || id)}</option>`).join('');
  if (select.innerHTML !== options) select.innerHTML = options;
  select.value = ids.includes(preferred) ? preferred : ids[0] || '';
  select.disabled = disabled || !ids.length;
  return select.value;
}

function orderedProviders(ids, preferred) {
  return ids.includes(preferred) ? [preferred, ...ids.filter(id => id !== preferred)] : ids;
}

function renderRouting(task) {
  const changed = routeTaskId !== task.id;
  if (changed) { routeTaskId = task.id; routeDirty = false; setText('#route-feedback', ''); }
  if ($('#settings-dialog')?.open && !settingsTaskId) return;
  const answered = task.workspaceKind === 'conversation' && ['answered', 'imported'].includes(task.completionKind);
  const blocked = (TERMINAL.has(task.status) && !answered) || task.draining || isCrewBusy(task);
  const routeBase = Array.isArray(task.pendingProviders) && task.pendingProviders.length ? task.pendingProviders : taskProviders(task);
  const current = routeDirty && !changed ? new Set($$('#route-options input:checked').map(input => input.value)) : new Set(routeBase);
  const providers = state.providers.filter(provider => task.fixtureId || provider.kind !== 'scripted');
  const eligible = providers.filter(provider => provider.available !== false).map(provider=>provider.id);
  const requested = routeDirty && !changed ? $('#route-preferred').value : routeBase[0];
  const preferred = catalogId(requested) || eligible.includes(requested) ? requested : eligible[0] || '';
  $('#route-preferred').value = preferred;
  setVisible('#route-fallback-group', !catalogId(preferred));
  const choices = eligible.map(id => `<label class="model-choice"><input type="radio" name="route-primary" value="${escapeHTML(id)}" ${id === preferred ? 'checked' : ''} ${blocked || routeBusy ? 'disabled' : ''}><span>${escapeHTML(providerById(id)?.label || id)}</span></label>`).join('');
  if (settingsListContents.get($('#route-primary-options')) !== choices) {
    $('#route-primary-options').innerHTML = choices; settingsListContents.set($('#route-primary-options'),choices);
  }
  if (preferred) current.add(preferred);
  const markup = providers.map(provider => `<label class="route-option"><input name="route-provider" type="checkbox" value="${escapeHTML(provider.id)}" ${current.has(provider.id) ? 'checked' : ''} ${blocked || catalogId(preferred) || provider.id === preferred || provider.available === false || routeBusy ? 'disabled' : ''}><span>${escapeHTML(provider.label)}<small>${provider.id === preferred ? 'Preferred · ' : ''}${escapeHTML(kindLabel(provider.kind))}${provider.available === false ? ' · unavailable' : ''}</small></span></label>`).join('') || '<p class="field-help">No compatible providers are configured.</p>';
  if (settingsListContents.get($('#route-options')) !== markup) {
    $('#route-options').innerHTML = markup; settingsListContents.set($('#route-options'),markup);
  }
  const activeRoute = orderedProviders(taskProviders(task), task.providerId || preferred);
  const nextRoute = Array.isArray(task.pendingProviders) && task.pendingProviders.length ? task.pendingProviders : null;
  setText('#model-current', nextRoute
    ? `${formatRouteSummary(nextRoute, 'Next message route')} · Running: ${providerById(task.providerId)?.label || task.providerId || 'Model'}`
    : formatRouteSummary(activeRoute.length ? activeRoute : [task.providerId || preferred], 'Active route'));
  setText('#route-help', isCrewBusy(task) ? 'Finish or dismiss the crew to change models.' : task.draining ? 'Wait for the request to stop.' : ACTIVE.has(task.status) ? 'Response in progress — changes apply automatically to your next message.' : answered ? 'Your next message uses this route.' : TERMINAL.has(task.status) ? 'This task is closed. Send a follow-up to continue.' : 'Your task, files and spent budget stay intact.');
  $('#save-route').disabled = blocked || routeBusy || !preferred;
}

const CHAPTER_HEADING = '.message-body > .message-markdown > :is(h3,h4,h5,h6)';

function renderSelected(data, force = false, opts = {}) {
  const task = data?.task;
  if (!task || task.id !== selectedId) return;
  const previous = selectedData?.task;
  if (previous?.id === task.id && (Number(task.version) < Number(previous.version) || (Number(task.version) === Number(previous.version) && Number(task.eventSeq) < Number(previous.eventSeq)))) return;
  if (previous?.id === task.id) {
    const enteredRecovery = task.status === 'recovering' && previous.status !== 'recovering';
    const bumpedRecovery = Number(task.recoveries || 0) > Number(previous.recoveries || 0);
    if (enteredRecovery || bumpedRecovery) triggerGodmodeSurge();
    if (!previous.pendingQuestion && task.pendingQuestion && task.status !== 'cancelled') {
      window.G0DAlerts?.notifyEvent('approval', { title: 'Question to answer', taskId: task.id, dedupeKey: 'question:' + task.id + ':' + task.version });
    } else if (!previous.pendingApproval && task.pendingApproval && task.status !== 'cancelled') {
      const tool = task.pendingApproval?.tool ? ` (${task.pendingApproval.tool})` : '';
      window.G0DAlerts?.notifyEvent('approval', {
        title: `Approval required${tool}`,
        body: task.title || 'Conversation',
        taskId: task.id,
        dedupeKey: `approval:${task.id}:${task.pendingApproval?.id || task.eventSeq || ''}`,
      });
    } else if (ACTIVE.has(previous.status) && (task.status === 'completed' || needsOwnerReview(task))) {
      window.G0DAlerts?.notifyEvent('completed', {
        title: task.outcome?.label === 'Not finished' ? 'Not finished' : needsOwnerReview(task) && hasManualReviewSurface(task) ? 'Ready for review' : 'Task finished',
        body: task.title || 'Conversation',
        taskId: task.id,
        dedupeKey: `completed:${task.id}:${task.version ?? ''}`,
      });
    } else if (ACTIVE.has(previous.status) && ['failed', 'blocked', 'paused', 'paused_budget', 'waiting_input'].includes(task.status)) {
      const label = task.status === 'paused_budget' ? 'Task paused (budget limit)' : task.status === 'waiting_input' ? 'Task waiting for input' : task.status === 'paused' ? 'Task paused' : task.status === 'blocked' ? 'Task blocked' : 'Task failed';
      window.G0DAlerts?.notifyEvent('error', {
        title: label,
        body: task.title || 'Conversation',
        taskId: task.id,
        dedupeKey: `error:${task.id}:${task.status}:${task.version ?? ''}`,
      });
    }
  }
  selectedData = data;
  syncWorkspaceContext(task);
  const project = projectLabel(task);
  if (project) projectLabels.set(task.id, project);
  const hasProjectContext = Boolean(task.codeWorkspace?.repository || project);
  setText('#workspace-context', task.codeWorkspace?.repository || project || (task.workspaceKind === 'conversation' ? 'Conversation' : 'Local workspace'));
  setText('#workspace-subcontext', task.title || 'Conversation');
  $('.header-context')?.classList.toggle('is-plain-chat', !hasProjectContext);
  renderComposer();
  setVisible('#initial-loading', false);
  setVisible('#welcome', false);
  setVisible('#welcome-links', false);
  setVisible('#task-workspace', true);
  document.body.classList.remove('is-home-view');
  manageStream(task);
  window.G0DBrowserLive?.syncTask(task);
  const signature = JSON.stringify([
    task.id, task.version, task.eventSeq, task.epoch, task.status, task.updatedAt,
    task.planMode, task.effort, task.providerId, task.title, task.completionKind, data.snapshotHash,
    Boolean(data.crewBusy), data.crew?.status || '',
    (data.files || []).length, (data.diff || []).length, (data.sourceApplications || []).length,
    task.pendingApproval?.id || null, task.blocker?.code || null, task.blocker?.message || null,
    (task.todos || []).map(t => `${t.id}:${t.status}:${t.text}`).join('|'),
    Boolean(task.draining),
    (task.pendingMessages || []).length,
    (task.deferredMessages || []).length,
    Boolean(state.privacy?.settings?.localOnly),
    Boolean(state.privacy?.settings?.privateOnly),
    Boolean(state.privacy?.settings?.ephemeralSession),
  ]);
  if (!force && signature === detailSignature) return;
  window.G0DConclave?.syncTask(task);
  window.G0DVisualizer?.onTaskChanged?.(task?.id);
  if (window.G0DVisualizer?.isOpen?.()) window.G0DVisualizer.scheduleTelemetryPush?.();
  const oldTaskId = $('#selected-id').dataset.fullId;
  const taskChanged = oldTaskId !== task.id;
  if (taskChanged) {
    const report = $('#copy-omissions');
    if (report) {
      const missing = task.importManifest?.omitted || [];
      report.open = false;
      report.classList.toggle('hidden', !missing.length);
      report.querySelector('summary').textContent = missing.length.toLocaleString() + ' files or folders were not copied · See which';
      const list = report.querySelector('pre');
      list.textContent = '';
      report.ontoggle = () => {
        if (report.open) list.textContent = missing.map(f => f.path + ' · ' + f.reason).join('\n');
      };
      report.querySelector('button').onclick = () => openProjectLocationsDialog(task);
    }
    $('#chapters-dialog')?.close();
    codingPane.reset();
  }
  if (taskChanged && !artifactDockState.open && !document.body.classList.contains('inspector-open') && !window.G0DConclave?.isOpen?.() && !window.G0DBrowserLive?.isOpen?.() && !window.G0DVisualizer?.isOpen?.()) {
    window.restoreChatCode?.(task);
  }
  const scroller = $('#task-content');
  const nearBottom = scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < 95;
  const oldScroll = scroller.scrollTop;
  // Always capture the first visible timeline node before DOM reconciliation so
  // sliding-window evictions, node swaps, or upward scroll transitions never snap to top.
  let scrollAnchorNode = null;
  let scrollAnchorOffset = 0;
  if (!taskChanged && !opts.scrollToBottom && currentTab === 'timeline') {
    const scrollerTop = scroller.getBoundingClientRect().top;
    for (const container of [$('#timeline-history'), $('#timeline-live-rail')]) {
      if (!container || !container.children.length) continue;
      for (const child of container.children) {
        const r = child.getBoundingClientRect();
        if (r.bottom > scrollerTop + 8) {
          scrollAnchorNode = child;
          scrollAnchorOffset = r.top - scrollerTop;
          break;
        }
      }
      if (scrollAnchorNode) break;
    }
  }
  detailSignature = signature;
  const provider = providerById(task.providerId);
  setText('#selected-id', task.id.slice(0, 12));
  $('#selected-id').dataset.fullId = task.id;
  if (!$('#selected-title .inline-rename-input')) setText('#selected-title', task.title || 'Untitled task');
  setText('#selected-objective', task.objective);
  const hasDecision = task.pendingApproval || task.pendingQuestion || needsOwnerReview(task);
  const statusHtml = hasDecision || (task.outcome && task.outcome.kind !== 'answered') ? `<span class="status-badge">${escapeHTML(taskStatusLabel(task))}</span>` : task.status === 'completed' ? '' : statusBadge(task.status);
  const planBadge = task.planMode ? '<span class="plan-mode-badge" title="Read-only Plan Mode">Plan</span>' : '';
  const tierName = String(provider?.tier || 'standard').toLowerCase();
  const tierBadge = provider?.tier ? `<span class="meta-chip tier-chip tier-${escapeHTML(tierName)}" title="Provider tier">${escapeHTML(provider.tier)}</span>` : '';
  $('#selected-status').innerHTML = `${statusHtml}${planBadge}`;
  renderTaskMetaStrip(task);
  const wsModeBadge = task.workspaceMode === 'live_ro'
    ? '<span class="meta-chip neutral">Live folder · read-only</span>'
    : task.workspaceMode === 'live_rw'
      ? '<span class="meta-chip">Live folder · editable</span>'
      : task.sourcePath ? '<span class="meta-chip neutral">Project copy · owner review</span>' : '';
  const extraDirsCount = Array.isArray(task.extraDirectories) ? task.extraDirectories.length : 0;
  const extraDirsBadge = extraDirsCount ? `<span class="meta-chip neutral">+${extraDirsCount} extra ${extraDirsCount === 1 ? 'dir' : 'dirs'}</span>` : '';
  $('#task-meta').innerHTML = `${provider ? `<span class="meta-chip">${escapeHTML(provider.label)}</span><span class="meta-chip ${escapeHTML(provider.kind)}">${escapeHTML(kindLabel(provider.kind))}</span>${tierBadge}` : `<span class="meta-chip neutral">${escapeHTML(task.providerId ?? 'No provider selected')}</span>`}${task.planMode ? '<span class="meta-chip">Plan Mode</span>' : ''}${task.fixtureId ? `<span class="meta-chip neutral">${escapeHTML(task.fixtureId)}</span>` : wsModeBadge}${extraDirsBadge}${task.scenario ? `<span class="meta-chip neutral">Scenario: ${escapeHTML(task.scenario)}</span>` : ''}`;
  renderControls(task);
  renderCrew();
  const events = Array.isArray(data.events) ? data.events : [];
  const usageSummary = computeTaskUsageSummary(task, events);
  const usageTitle = `Observed prompt + completion tokens: ${usageSummary.totalIn.toLocaleString()} in · ${usageSummary.totalOut.toLocaleString()} out`;
  const usageHtml = usageSummary.totalTokens > 0
    ? `<span title="${escapeHTML(usageTitle)}"><strong>${escapeHTML(usageSummary.totalTokens.toLocaleString())}</strong> tokens</span>${usageSummary.costLabel ? `<span title="Estimated API spend from catalog pricing"><strong>${escapeHTML(usageSummary.costLabel)}</strong> est.</span>` : ''}`
    : '';
  const tierCounter = provider?.tier ? `<span title="Active provider tier"><strong>${escapeHTML(provider.tier)}</strong> tier</span>` : '';
  const modeCounter = `<span title="Execution mode"><strong>${escapeHTML(task.planMode ? 'Plan' : 'Build')}</strong> mode</span>`;
  $('#task-counters').innerHTML = `<span title="Model requests used / call limit"><strong>${escapeHTML(task.calls ?? 0)} / ${escapeHTML(task.policy?.maxCalls ?? '—')}</strong> calls</span><span title="Recovery attempts used / limit"><strong>${escapeHTML(task.recoveries ?? 0)} / ${escapeHTML(task.policy?.maxAttempts ?? '—')}</strong> recoveries</span>${tierCounter}${modeCounter}${usageHtml}`;
  renderSovereigntySummary(task, events);
  renderBranchLineage(task);
  const files = Array.isArray(data.files) ? data.files : [];
  const diff = Array.isArray(data.diff) ? data.diff : [];
  const eventCount = data.eventCount ?? events.length;
  const cmdCount = events.filter(e => e.type === 'tool.completed' && e.data?.name === 'process.run').length;
  setText('#event-count', eventCount);
  setText('#file-count', files.length);
  setText('#diff-count', diff.length);
  setText('#command-count', cmdCount);
  setText('#feed-label', ACTIVE.has(task.status) ? 'Working' : '');
  const showRepoTabs = task.workspaceKind !== 'conversation' || Boolean(task.codeWorkspace) || diff.length > 0 || files.length > 0 || cmdCount > 0;
  for (const tabName of ['changes', 'files', 'checks', 'commands']) {
    const tabBtn = $(`.workspace-tab[data-tab="${tabName}"]`);
    if (tabBtn) tabBtn.classList.toggle('hidden', !showRepoTabs);
  }
  if (!showRepoTabs && ['changes', 'files', 'checks', 'commands'].includes(currentTab)) chooseTab('timeline');
  const progress = $('#task-progress');
  if (progress) progress.classList.toggle('hidden', !ACTIVE.has(task.status));
  renderTimeline(events, eventCount, task);
  setVisible('#open-chapters', $('#timeline-history > .message-user ~ .message-user') ||
    $$('#timeline-history > .message-assistant ' + CHAPTER_HEADING).length > 1);
  if (currentTab === 'activity') { dirtyTabs.activity = false; renderActivity(events, eventCount); }
  else dirtyTabs.activity = true;
  if (currentTab === 'changes') { dirtyTabs.changes = false; renderChanges(diff); }
  else dirtyTabs.changes = true;
  if (currentTab === 'files') { dirtyTabs.files = false; renderFiles(files); }
  else dirtyTabs.files = true;
  renderEvidence(task);
  loadCheckpoints(task);
  renderPolicy(task);
  renderRouting(task);
  if (typeof renderTaskSettings === 'function') renderTaskSettings(task);
  const shortWorkspace = task.workspace ? task.workspace.split(/[\\/]/).pop() || task.workspace : '';
  setText('#workspace-path', shortWorkspace);
  $('#workspace-path').title = task.workspace ?? '';
  if (typeof renderBoundarySummary === 'function') renderBoundarySummary(task);
  if (typeof syncSecurityPostureChrome === 'function') syncSecurityPostureChrome();
  setVisible('#workspace-expired', Boolean(data.workspaceExpired));
  renderTasks();
  const recentUpward = (Date.now() - lastUpwardScrollAt) < 450;
  if (opts.scrollToBottom) {
    autoFollowPinned = true;
    scroller.scrollTop = scroller.scrollHeight;
  } else if (taskChanged) {
    restoreTaskScroll(task.id, scroller);
  } else if (currentTab === 'timeline' && autoFollowPinned && nearBottom && !recentUpward) {
    scroller.scrollTop = scroller.scrollHeight;
  } else if (scrollAnchorNode && scrollAnchorNode.isConnected) {
    const nextOffset = scrollAnchorNode.getBoundingClientRect().top - scroller.getBoundingClientRect().top;
    const delta = nextOffset - scrollAnchorOffset;
    if (Math.abs(delta) > 1) scroller.scrollTop += delta;
  } else if (oldScroll > 0 && Math.abs(scroller.scrollTop - oldScroll) > 1) {
    // renderSelected() runs synchronously after reading oldScroll, so any scrollTop drop
    // here is browser layout clamping — restore it even when user was actively scrolling.
    scroller.scrollTop = Math.min(oldScroll, Math.max(0, scroller.scrollHeight - scroller.clientHeight));
  }
  updateLatestButton();
  syncArtifactDockForTask(data, taskChanged);
  codingPane.sync();
}

function findTrailingUnclosedFence(text) {
  const source = String(text);
  if (!source.includes('```') && !source.includes('~~~')) return null;
  const lines = source.split(/\r\n?|\n/);
  const breaks = [...source.matchAll(/\r\n?|\n/g)];
  let offset = 0;
  for (let i = 0; i < lines.length;) {
    const fence = messageFenceAt(lines, i);
    if (fence && !fence.closed) return { index: offset, len: lines[i].length + (breaks[i]?.[0].length || 0), lang: fence.language || 'code' };
    const next = fence ? fence.next : i + 1;
    for (; i < next; i++) offset += lines[i].length + (breaks[i]?.[0].length || 0);
  }
  return null;
}

function renderStreamTextMarkup(text) {
  // Keep huge streaming fenced code blocks (like 40KB HTML artifacts) inside a bounded live card
  // instead of flooding the entire chat viewport with raw HTML while streaming.
  const openFence = findTrailingUnclosedFence(text);
  if (openFence && text.length - openFence.index > 1200) {
    const before = text.slice(0, openFence.index).trim();
    const lang = openFence.lang.toUpperCase();
    const codeBody = text.slice(openFence.index + openFence.len);
    const tail = codeBody.length > 4000 ? '…\n' + codeBody.slice(-4000) : codeBody;
    return `<div class="message-body">${before ? `<div class="stream-md-prose">${formatMessageBody(before, true, { cache: false })}</div>` : ''}<div class="stream-code-card"><div class="stream-code-head"><span>${escapeHTML(lang)}</span><span class="stream-code-meta">streaming · ${escapeHTML(codeBody.length.toLocaleString())} chars</span></div><pre class="stream-code-body">${escapeHTML(tail)}<span class="stream-cursor" aria-hidden="true"></span></pre></div></div>`;
  }
  return `<div class="message-body"><div class="stream-md-body">${formatMessageBody(text, true, { cache: false })}<span class="stream-cursor" aria-hidden="true"></span></div></div>`;
}

let lastThinkingHeadline = '';
let lastThinkingHeadlineAt = 0;
let lastThinkingScope = '';

function extractLiveThinkingHeadline(rawThinking) {
  const s = String(rawThinking || '').trim();
  if (s.length < 80) return '';
  const tail = s.slice(-1800);
  // 1. Prefer the latest bold heading (**Analyzing X** / **Step 2: ...**)
  const bolds = [...tail.matchAll(/\*\*([^*\n]{6,72})\*\*/g)];
  if (bolds.length) {
    const clean = bolds[bolds.length - 1][1].replace(/[:.;,\s]+$/, '').trim();
    if (clean.length >= 5) return clean.length > 56 ? clean.slice(0, 55).trimEnd() + '…' : clean;
  }
  // 2. Next prefer the latest markdown heading or numbered step line
  const lines = tail.split('\n').map(l => l.trim()).filter(l => l.length >= 6 && !l.startsWith('```') && !l.startsWith('{') && !l.startsWith('<'));
  for (let i = lines.length - 1; i >= Math.max(0, lines.length - 14); i--) {
    const m = lines[i].match(/^(?:#{1,4}\s+|(?:Step\s+\d+[:.-]\s*|\d+[.)]\s+))(.{6,72})$/i);
    if (m) {
      const clean = m[1].replace(/[*`]+/g, '').replace(/[:.;,\s]+$/, '').trim();
      if (clean.length >= 6) return clean.length > 56 ? clean.slice(0, 55).trimEnd() + '…' : clean;
    }
  }
  // 3. Fallback: latest complete prose clause (strip filler openers)
  const sentences = tail.replace(/```[\s\S]*?```/g, ' ').replace(/\s+/g, ' ').split(/(?<=[.!?])\s+/).filter(Boolean);
  for (let i = sentences.length - 1; i >= Math.max(0, sentences.length - 5); i--) {
    const cleaned = sentences[i]
      .replace(/^(?:Okay|Alright|Wait|Hmm|Now|So|Actually|Let'?s see|Let me|I should|I need to|First|Next|Then)[,:\s]+/i, '')
      .replace(/[*`]+/g, '')
      .trim();
    if (cleaned.length >= 12) {
      return cleaned.length > 56 ? cleaned.slice(0, 55).trimEnd() + '…' : cleaned;
    }
  }
  return '';
}

function liveThinkingHeadlineThrottled(rawThinking, isActivelyThinking) {
  const scope = JSON.stringify([streamTaskId, streamContractVersion, streamThinkingSegments]);
  if (!isActivelyThinking || lastThinkingScope !== scope) {
    lastThinkingScope = scope;
    lastThinkingHeadline = '';
  }
  if (!isActivelyThinking) return '';
  const now = Date.now();
  if (lastThinkingHeadline && now - lastThinkingHeadlineAt < 2800) return lastThinkingHeadline;
  const marker = `── Pass ${streamThinkingSegments} ──`;
  const start = streamThinkingSegments > 1 ? rawThinking.lastIndexOf(marker) : -1;
  const next = extractLiveThinkingHeadline(start < 0 ? rawThinking : rawThinking.slice(start + marker.length));
  if (next && next !== lastThinkingHeadline) {
    lastThinkingHeadline = next;
    lastThinkingHeadlineAt = now;
  }
  return lastThinkingHeadline;
}

function formatLiveThinkingMeta(thinkingText, isActivelyThinking, isOpen) {
  const len = String(thinkingText || '').length;
  const size = len >= 1000 ? `${(len / 1000).toFixed(1)}k chars` : `${len} chars`;
  if (isActivelyThinking && isOpen) return `${size} · live`;
  return size;
}

function formatStreamVelocity() {
  if (!streamText) return '';
  const started = streamTextStartedAt || streamTurnStartedAt || Date.now();
  const elapsedSec = Math.max(0.1, (Date.now() - started) / 1000);
  if (streamText.length < 16 || elapsedSec < 0.35) return 'Streaming…';
  const estTokens = Math.max(1, Math.round(streamText.length / 4));
  const rate = Math.max(1, Math.round(estTokens / elapsedSec));
  return `Streaming · ~${rate} tok/s · ${elapsedSec.toFixed(1)}s`;
}

function triggerGodmodeSurge() {
  if (document.documentElement.dataset.themeMotion === 'paused') return;
  document.body.classList.remove('godmode-surge');
  void document.body.offsetWidth;
  document.body.classList.add('godmode-surge');
  clearTimeout(godmodeSurgeTimer);
  godmodeSurgeTimer = setTimeout(() => {
    document.body.classList.remove('godmode-surge');
  }, 980);
}

function syncEnginePresence(task = selectedData?.task || null) {
  let phase = 'idle';
  let activity = 0;
  const swarmLive = Boolean($('#conclave-toggle-btn')?.classList.contains('is-active-swarm'));
  if (task?.pendingApproval && task.status !== 'cancelled') {
    phase = 'approval';
    activity = 0.25;
  } else if (task?.status === 'recovering') {
    phase = 'recovering';
    activity = 0.95;
  } else if (swarmLive) {
    phase = 'swarm';
    activity = 0.85;
  } else if (task && ACTIVE.has(task.status)) {
    if (streamToolName) {
      phase = 'tool';
      activity = 0.68;
    } else if (streamText) {
      phase = 'streaming';
      activity = 0.74;
    } else {
      phase = 'thinking';
      activity = 0.48;
    }
  }
  if (document.body.dataset.enginePhase !== phase) {
    document.body.dataset.enginePhase = phase;
  }
  window.G0DThemes?.setActivityLevel?.(activity);
}

let streamThinkingTall = false;
let streamThinkingPinned = true;
let streamThinkingStartedAt = 0;
let streamThinkingEndedAt = 0;
let streamThinkingAutoCollapsed = false;
let streamDraftTool = null;

function formatDraftSizeMeta(draft, statusText = 'Writing') {
  const chars = Number(draft?.chars || 0);
  const preview = typeof draft?.preview === 'string' ? draft.preview : '';
  const lines = preview ? preview.split('\n').length : 0;
  const size = chars >= 1000 ? `${(chars / 1000).toFixed(1)}k chars` : (chars > 0 ? `${chars} chars` : '');
  const lineStr = lines > 1 ? `${lines} lines` : '';
  return [statusText, size, lineStr].filter(Boolean).join(' · ');
}

function openLiveDraftDock(draft) {
  const d = draft || streamDraftTool;
  if (!d?.name) return;
  initArtifactSplitter();
  window.closeChatCode?.();
  if (window.G0DBrowserLive?.isOpen?.()) window.G0DBrowserLive.close();
  if (window.G0DConclave?.isOpen?.()) window.G0DConclave.close();
  if (window.G0DVisualizer?.isOpen?.()) window.G0DVisualizer.close();
  if (typeof setInspector === 'function') setInspector(false);
  if (window.innerWidth <= 1220 && !document.body.classList.contains('sidebar-collapsed')) setSidebar(false);
  if (artifactDockState.onMessage) window.removeEventListener('message', artifactDockState.onMessage);
  if (artifactDockState.onKey) window.removeEventListener('keydown', artifactDockState.onKey);
  artifactDockState.onMessage = null;
  artifactDockState.onKey = null;

  const dock = $('#artifact-dock');
  const splitter = $('#artifact-splitter');
  if (!dock) return;
  const label = d.target || d.name;
  artifactDockState.open = true;
  artifactDockState.liveDraft = true;
  artifactDockState.draftPinned = true;
  artifactDockState.key = `live-draft:${label}`;
  artifactDockState.taskId = selectedId || null;
  artifactDockState.session = null;
  artifactDockState.title = label;
  artifactDockState.fullscreen = false;
  artifactDockState.inspectMode = false;
  dock.classList.remove('hidden', 'is-fullscreen');
  splitter?.classList.remove('hidden');
  document.body.classList.add('artifact-open');

  dock.innerHTML = `
    <header class="artifact-toolbar">
      <div class="artifact-title-group" title="${escapeHTML(label)}">
        <span class="live-browser-dot" aria-hidden="true"></span>
        <code class="artifact-draft-title">${escapeHTML(label)}</code>
        <span class="meta-chip neutral artifact-draft-meta">${escapeHTML(formatDraftSizeMeta(d))}</span>
      </div>
      <div class="artifact-toolbar-actions">
        <button type="button" class="button button-quiet artifact-draft-follow hidden" data-draft-follow="1" title="Scroll back to live tail">↓ Live</button>
        <button type="button" class="button button-quiet" data-draft-copy="1" title="Copy current draft">Copy</button>
        <button type="button" class="button button-quiet" data-draft-close="1" aria-label="Close live file view" title="Close">✕</button>
      </div>
    </header>
    <div class="artifact-code-view is-live-draft">
      <pre class="artifact-draft-pre" tabindex="0" role="region" aria-label="Live streaming file draft"><code class="artifact-draft-code"></code></pre>
    </div>`;

  const pre = dock.querySelector('.artifact-draft-pre');
  const code = dock.querySelector('.artifact-draft-code');
  const followBtn = dock.querySelector('[data-draft-follow]');
  if (code) code.textContent = d.preview || 'Waiting for file content…';
  if (pre) {
    pre.scrollTop = pre.scrollHeight;
    pre.addEventListener('scroll', () => {
      const dist = pre.scrollHeight - pre.scrollTop - pre.clientHeight;
      artifactDockState.draftPinned = dist < 32;
      if (followBtn) followBtn.classList.toggle('hidden', artifactDockState.draftPinned);
    }, { passive: true });
  }
  followBtn?.addEventListener('click', () => {
    artifactDockState.draftPinned = true;
    if (pre) pre.scrollTop = pre.scrollHeight;
    followBtn.classList.add('hidden');
  });
  dock.querySelector('[data-draft-copy]')?.addEventListener('click', async ev => {
    const button = ev.currentTarget;
    const text = dock.querySelector('.artifact-draft-code')?.textContent || '';
    try {
      await navigator.clipboard.writeText(text);
      button.textContent = 'Copied';
      setTimeout(() => { button.textContent = 'Copy'; }, 1200);
    } catch { toast('Could not copy the draft.'); }
  });
  dock.querySelector('[data-draft-close]')?.addEventListener('click', () => closeArtifactDock({ recordDismiss: false }));
  const onKey = ev => { if (ev.key === 'Escape' && artifactDockState.open && artifactDockState.liveDraft) closeArtifactDock({ recordDismiss: false }); };
  artifactDockState.onKey = onKey;
  window.addEventListener('keydown', onKey);
}
window.openLiveDraftDock = openLiveDraftDock;

function updateLiveDraftDock(draft, statusText = 'Writing') {
  if (!artifactDockState.open || !artifactDockState.liveDraft) return;
  const dock = $('#artifact-dock');
  if (!dock) return;
  const d = draft || streamDraftTool || artifactDockState.lastDraft;
  if (d) artifactDockState.lastDraft = d;
  const titleEl = dock.querySelector('.artifact-draft-title');
  const metaEl = dock.querySelector('.artifact-draft-meta');
  const dotEl = dock.querySelector('.live-browser-dot');
  const pre = dock.querySelector('.artifact-draft-pre');
  const code = dock.querySelector('.artifact-draft-code');
  if (d?.target && titleEl && titleEl.textContent !== d.target) titleEl.textContent = d.target;
  if (metaEl && d) metaEl.textContent = formatDraftSizeMeta(d, statusText);
  if (dotEl) dotEl.classList.toggle('is-idle', statusText === 'Saved' || statusText === 'Failed');
  if (code && d && typeof d.preview === 'string' && d.preview.length) {
    if (code.textContent !== d.preview) {
      code.textContent = d.preview;
      if (pre && artifactDockState.draftPinned) pre.scrollTop = pre.scrollHeight;
    }
  }
}

document.addEventListener('click', event => {
  const trigger = event.target?.closest?.('[data-watch-draft="1"]');
  if (!trigger) return;
  if (event.target.closest('.live-rail-head-right, button')) return;
  if (streamDraftTool?.name) openLiveDraftDock(streamDraftTool);
});

function formatDraftToolPhase(draft) {
  if (!draft?.name) return '';
  const verbMap = {
    'repo.write': 'Writing',
    'repo.patch': 'Editing',
    'repo.read': 'Reading',
    'process.run': 'Preparing command',
    'web.search': 'Preparing search',
    'web.fetch': 'Fetching URL',
    'artifact.render': 'Preparing render',
  };
  const verb = verbMap[draft.name] || `Preparing ${draft.name}`;
  const tgt = draft.target ? ` ${draft.target.split('/').slice(-2).join('/')}` : '';
  const chars = Number(draft.chars || 0);
  const size = chars >= 1000 ? ` · ${(chars / 1000).toFixed(1)}k chars` : (chars >= 80 ? ` · ${chars} chars` : '');
  return `${verb}${tgt}${size}`;
}

function formatLiveThinkingLabel(isActivelyThinking) {
  if (isActivelyThinking) return 'Thinking';
  if (streamThinkingStartedAt && streamThinkingEndedAt >= streamThinkingStartedAt) {
    const secs = Math.round((streamThinkingEndedAt - streamThinkingStartedAt) / 1000);
    if (secs >= 60) return `Thought for ${Math.floor(secs / 60)}m ${secs % 60}s`;
    if (secs >= 1) return `Thought for ${secs}s`;
  }
  return 'Thought';
}

function buildLiveReasoningHtml(openDetails = null) {
  if (!streamThinking) return '';
  const liveKey = `thinking-live-${streamTaskId || 'active'}${streamContractVersion > 1 ? `-${streamContractVersion}` : ''}`;
  const isOpen = openDetails ? openDetails.has(liveKey) : streamThinkingExpanded;
  const isActivelyThinking = Boolean(streamThinking && streamThinkingActive && !streamText);
  const tallCls = streamThinkingTall ? ' is-tall' : '';
  const followCls = (isActivelyThinking && isOpen && !streamThinkingPinned) ? '' : ' hidden';
  const segSuffix = streamThinkingSegments > 1 ? ` · ${streamThinkingSegments} passes` : '';
  const thinkSecs = (!isActivelyThinking && typeof streamThinkingStartedAt === 'number' && streamThinkingStartedAt && typeof streamThinkingEndedAt === 'number' && streamThinkingEndedAt >= streamThinkingStartedAt)
    ? Math.round((streamThinkingEndedAt - streamThinkingStartedAt) / 1000)
    : 0;
  const label = isActivelyThinking
    ? 'Thinking'
    : (thinkSecs >= 60 ? `Thought for ${Math.floor(thinkSecs / 60)}m ${thinkSecs % 60}s` : (thinkSecs >= 1 ? `Thought for ${thinkSecs}s` : 'Thought'));
  const liveHeadline = !isOpen && !streamText && typeof liveThinkingHeadlineThrottled === 'function' ? liveThinkingHeadlineThrottled(streamThinking, true) : '';
  return `<details class="thinking-block thinking-live thinking-embedded${isActivelyThinking ? ' is-streaming' : ''}${tallCls}" data-disclosure="${escapeHTML(liveKey)}" ${isOpen ? 'open' : ''}><summary class="thinking-summary"><span class="thinking-icon" aria-hidden="true">◇</span><span class="thinking-label">${escapeHTML(label)}</span>${isActivelyThinking ? '<span class="thinking-dots" aria-hidden="true"><span></span><span></span><span></span></span>' : ''}<span class="thinking-meta">${escapeHTML(formatLiveThinkingMeta(streamThinking, isActivelyThinking, isOpen) + segSuffix)}</span><span class="thinking-live-headline${liveHeadline ? '' : ' hidden'}">${escapeHTML(liveHeadline)}</span>${isActivelyThinking && !isOpen ? '<span class="thinking-hover-hint">· click to view</span>' : ''}<button type="button" class="thinking-follow-btn${followCls}" data-thinking-follow title="Scroll back to live thinking tokens">↓ Live</button><button type="button" class="thinking-expand-btn" data-expand-thinking aria-pressed="${streamThinkingTall ? 'true' : 'false'}" title="${streamThinkingTall ? 'Restore thinking box height' : 'Expand thinking box height'}" aria-label="${streamThinkingTall ? 'Restore thinking box height' : 'Expand thinking box height'}">${streamThinkingTall ? '⤡' : '⤢'}</button></summary><pre class="thinking-body stream-thinking-body" tabindex="0" role="region" aria-label="Live model reasoning">${escapeHTML(streamThinking)}</pre></details>`;
}

function buildStreamPreviewHtml(openDetails = null, { includeThinking = false } = {}) {
  const thinkingPart = includeThinking ? buildLiveReasoningHtml(openDetails) : '';
  const textPart = streamText ? renderStreamTextMarkup(streamText) : '';
  if (!thinkingPart && !textPart) return '';
  const paceLabel = streamText && !streamDraftTool ? formatStreamVelocity() : '';
  const footPart = paceLabel
    ? `<div class="stream-live-foot"><span class="stream-live-dot" aria-hidden="true"></span><span class="stream-live-rate">${escapeHTML(paceLabel)}</span></div>`
    : '';
  return `<div class="stream-preview"><div class="message message-assistant"><div class="message-main">${thinkingPart}${textPart}${footPart}</div></div></div>`;
}

function wireLiveThinkingScroll(container) {
  const pre = $('.stream-thinking-body', container);
  if (!pre || pre.dataset.scrollWired === '1') return;
  pre.dataset.scrollWired = '1';
  pre.addEventListener('scroll', () => {
    const dist = pre.scrollHeight - pre.scrollTop - pre.clientHeight;
    streamThinkingPinned = dist < 28;
    const followBtn = pre.closest('.thinking-live')?.querySelector('[data-thinking-follow]');
    if (followBtn) followBtn.classList.toggle('hidden', streamThinkingPinned || !Boolean(streamThinking && streamThinkingActive && !streamText));
  }, { passive: true });
  const details = pre.closest('.thinking-live');
  if (details && details.dataset.toggleHydrateWired !== '1') {
    details.dataset.toggleHydrateWired = '1';
    details.addEventListener('toggle', () => {
      if (details.open && streamThinking && pre.textContent !== streamThinking) {
        pre.textContent = streamThinking;
        if (streamThinkingPinned) pre.scrollTop = pre.scrollHeight;
      }
    });
  }
}

let streamFlushRaf = 0;
function scheduleStreamFlush() {
  if (streamFlushRaf) return;
  streamFlushRaf = requestAnimationFrame(() => {
    streamFlushRaf = 0;
    updateLiveStreamSlot();
  });
}

// Tool starts can arrive before the next timeline snapshot. Move only the
// rendered prose, never the live reasoning drawer, cursor, or tool arguments.
// The normal history reconciliation replaces this unkeyed node on refresh.
function handOffToolProgress(taskId, callId) {
  if (taskId !== selectedId || taskId !== selectedData?.task?.id) return;
  const prose = $('#stream-slot .stream-md-body > .message-markdown');
  const history = $('#timeline-history');
  if (!prose || !history) return;
  const latest = selectedData.events?.findLast(e => e.type === 'model.response');
  if (callId && latest?.data?.response?.calls?.some(call => call.id === callId)) return;
  const aside = document.createElement('div');
  aside.className = 'agent-aside agent-aside-body';
  aside.append(prose);
  history.append(aside);
}

function updateStreamingMarkdown(host, text) {
  const html = formatMessageBody(text, true, { cache: false });
  const template = document.createElement('template');
  template.innerHTML = html + '<span class="stream-cursor" aria-hidden="true"></span>';
  const current = host.firstElementChild;
  const next = template.content.firstElementChild;
  if (text.length < 8000 || !current?.classList.contains('message-markdown') ||
      !next?.classList.contains('message-markdown') || !current.firstChild?.isEqualNode(next.firstChild)) {
    host.replaceChildren(template.content);
    return;
  }
  // Keep unchanged blocks mounted so a growing answer doesn't relayout every paragraph.
  let i = 1;
  while (current.childNodes[i]?.isEqualNode(next.childNodes.item(i))) i++;
  while (current.childNodes.length > i) current.lastChild.remove();
  while (next.childNodes[i]) current.append(next.childNodes[i]);
}

let streamMdLastRenderAt = 0;
let streamMdTrailTimer = null;
function updateLiveStreamSlot() {
  const slot = $('#stream-slot');
  const reasonHost = $('#live-rail-reasoning');
  if (!slot && !reasonHost) return;
  const scroller = $('#task-content');
  const prevScrollHeight = scroller ? scroller.scrollHeight : 0;
  const distBefore = scroller ? (prevScrollHeight - scroller.scrollTop - scroller.clientHeight) : 0;
  const shouldFollow = Boolean(scroller && autoFollowPinned && distBefore < 95 && (Date.now() - lastUpwardScrollAt) >= 450);
  const embedReasoning = Boolean(reasonHost);

  // 1) Update unified integrated reasoning drawer inside .live-work-rail (#live-rail-reasoning)
  if (embedReasoning) {
    if (!streamThinking) {
      if (reasonHost.innerHTML) reasonHost.textContent = '';
    } else {
      const existingPre = $('.stream-thinking-body', reasonHost);
      const isActivelyThinking = Boolean(streamThinking && streamThinkingActive && !streamText);
      const segSuffix = streamThinkingSegments > 1 ? ` · ${streamThinkingSegments} passes` : '';
      if (!existingPre) {
        reasonHost.innerHTML = buildLiveReasoningHtml();
        const nextDetails = $('.thinking-block.thinking-live', reasonHost);
        if (nextDetails) nextDetails.open = streamThinkingExpanded;
        wireLiveThinkingScroll(reasonHost);
        const nextPre = $('.stream-thinking-body', reasonHost);
        if (nextPre && streamThinkingExpanded) nextPre.scrollTop = nextPre.scrollHeight;
      } else {
        wireLiveThinkingScroll(reasonHost);
        const liveDetails = $('.thinking-block.thinking-live', reasonHost);
        const isOpen = Boolean(liveDetails?.open);
        const savedScrollTop = existingPre.scrollTop;
        const distBeforeThink = existingPre.scrollHeight - savedScrollTop - existingPre.clientHeight;
        const nearInnerThink = !isOpen || (streamThinkingPinned && distBeforeThink < 48);
        if (isOpen) {
          if (existingPre.textContent !== streamThinking) existingPre.textContent = streamThinking;
          if (nearInnerThink) existingPre.scrollTop = existingPre.scrollHeight;
          else existingPre.scrollTop = savedScrollTop;
        }
        if (liveDetails) {
          liveDetails.classList.toggle('is-streaming', isActivelyThinking);
          const lblEl = $('.thinking-label', liveDetails);
          const nextLbl = formatLiveThinkingLabel(isActivelyThinking);
          if (lblEl && lblEl.textContent !== nextLbl) lblEl.textContent = nextLbl;
          const dotsEl = $('.thinking-dots', liveDetails);
          if (isActivelyThinking && !dotsEl && lblEl) {
            const dots = document.createElement('span');
            dots.className = 'thinking-dots';
            dots.setAttribute('aria-hidden', 'true');
            dots.innerHTML = '<span></span><span></span><span></span>';
            lblEl.insertAdjacentElement('afterend', dots);
          } else if (!isActivelyThinking && dotsEl) {
            dotsEl.remove();
          }
          const metaEl = $('.thinking-meta', liveDetails);
          const nextMeta = formatLiveThinkingMeta(streamThinking, isActivelyThinking, isOpen) + segSuffix;
          if (metaEl && metaEl.textContent !== nextMeta) metaEl.textContent = nextMeta;
          const headlineEl = $('.thinking-live-headline', liveDetails);
          if (headlineEl) {
            const hl = !isOpen && !streamText ? liveThinkingHeadlineThrottled(streamThinking, true) : '';
            if (headlineEl.textContent !== hl) headlineEl.textContent = hl;
            headlineEl.classList.toggle('hidden', !hl);

          }
          const followBtn = $('[data-thinking-follow]', liveDetails);
          if (followBtn) followBtn.classList.toggle('hidden', !isActivelyThinking || !isOpen || streamThinkingPinned);
        }
      }
    }
  }

  // Update the first chunk as well as later chunks. Never replace a tool or approval label.
  if (reasonHost && !streamToolName && !streamDraftTool) {
    const phase = $('#live-rail-core .activity-phase-text');
    if (phase && (phase.textContent === 'Thinking' || phase.textContent.startsWith('Thinking · '))) {
      const headline = $('.thinking-live-headline:not(.hidden)', reasonHost)?.textContent;
      const label = streamText ? 'Responding' : (streamThinkingActive && headline ? `Thinking · ${headline}` : 'Thinking');
      if (phase.textContent !== label) phase.textContent = label;
    }
  }

  // 2) Update streaming prose slot (#stream-slot)
  if (slot) {
    const showThinkingInSlot = !embedReasoning && Boolean(streamThinking);
    if (!streamText && !showThinkingInSlot) {
      if (slot.innerHTML) slot.textContent = '';
    } else {
      const existingThinking = $('.stream-thinking-body', slot);
      const existingCode = $('.stream-code-body', slot);
      const existingMd = $('.stream-md-body', slot);
      const openFenceCheck = findTrailingUnclosedFence(streamText);
      const wantsCodeCard = Boolean(streamText && openFenceCheck && (streamText.length - openFenceCheck.index > 1200));
      const needsStructure = (showThinkingInSlot !== Boolean(existingThinking))
        || (Boolean(streamText) !== Boolean(existingMd || existingCode))
        || (wantsCodeCard !== Boolean(existingCode));
      if (needsStructure) {
        const liveDetails = $('.thinking-block.thinking-live', slot);
        const prevThinkPre = $('.stream-thinking-body', slot);
        const prevThinkScroll = prevThinkPre ? prevThinkPre.scrollTop : null;
        const prevThinkHeight = prevThinkPre ? prevThinkPre.style.height : '';
        const keepOpen = liveDetails ? liveDetails.open : streamThinkingExpanded;
        streamThinkingExpanded = keepOpen;
        slot.innerHTML = buildStreamPreviewHtml(null, { includeThinking: showThinkingInSlot });
        streamMdLastRenderAt = Date.now();
        if (showThinkingInSlot) {
          const nextDetails = $('.thinking-block.thinking-live', slot);
          if (nextDetails) nextDetails.open = keepOpen;
          wireLiveThinkingScroll(slot);
          const nextThinkPre = $('.stream-thinking-body', slot);
          if (nextThinkPre) {
            if (prevThinkHeight) nextThinkPre.style.height = prevThinkHeight;
            if (keepOpen) {
              if (!streamThinkingPinned && prevThinkScroll !== null) nextThinkPre.scrollTop = prevThinkScroll;
              else nextThinkPre.scrollTop = nextThinkPre.scrollHeight;
            }
          }
        }
      } else {
        if (existingThinking && showThinkingInSlot) {
          wireLiveThinkingScroll(slot);
          const liveDetails = $('.thinking-block.thinking-live', slot);
          const isActivelyThinking = Boolean(streamThinking && streamThinkingActive && !streamText);
          const isOpen = Boolean(liveDetails?.open);
          const savedScrollTop = existingThinking.scrollTop;
          const distBeforeThink = existingThinking.scrollHeight - savedScrollTop - existingThinking.clientHeight;
          const nearInnerThink = !isOpen || (streamThinkingPinned && distBeforeThink < 48);
          if (isOpen) {
            if (existingThinking.textContent !== streamThinking) existingThinking.textContent = streamThinking;
            if (nearInnerThink) existingThinking.scrollTop = existingThinking.scrollHeight;
            else existingThinking.scrollTop = savedScrollTop;
          }
          if (liveDetails) {
            liveDetails.classList.toggle('is-streaming', isActivelyThinking);
            const metaEl = $('.thinking-meta', liveDetails);
            const nextMeta = formatLiveThinkingMeta(streamThinking, isActivelyThinking, isOpen);
            if (metaEl && metaEl.textContent !== nextMeta) metaEl.textContent = nextMeta;
            const headlineEl = $('.thinking-live-headline', liveDetails);
            if (headlineEl) {
              const hl = isActivelyThinking && !isOpen ? liveThinkingHeadlineThrottled(streamThinking, isActivelyThinking) : '';
              if (headlineEl.textContent !== hl) headlineEl.textContent = hl;
              headlineEl.classList.toggle('hidden', !hl);
            }
            const followBtn = $('[data-thinking-follow]', liveDetails);
            if (followBtn) followBtn.classList.toggle('hidden', !isActivelyThinking || !isOpen || streamThinkingPinned);
          }
        }
        if (existingCode) {
          const codeBody = openFenceCheck ? streamText.slice(openFenceCheck.index + openFenceCheck.len) : streamText;
          const tail = codeBody.length > 4000 ? '…\n' + codeBody.slice(-4000) : codeBody;
          const metaEl = $('.stream-code-meta', slot);
          if (metaEl) metaEl.textContent = `streaming · ${codeBody.length.toLocaleString()} chars`;
          const nearInnerCode = existingCode.scrollHeight - existingCode.scrollTop - existingCode.clientHeight < 60;
          existingCode.textContent = tail;
          const span = document.createElement('span');
          span.className = 'stream-cursor';
          span.setAttribute('aria-hidden', 'true');
          existingCode.appendChild(span);
          if (nearInnerCode) existingCode.scrollTop = existingCode.scrollHeight;
        } else if (existingMd) {
          const now = Date.now();
          const mdThrottleMs = streamText.length > 24000 ? 500 : streamText.length > 8000 ? 250 : 75;
          if (now - streamMdLastRenderAt >= mdThrottleMs || streamText.length < 240) {
            clearTimeout(streamMdTrailTimer);
            streamMdTrailTimer = null;
            streamMdLastRenderAt = now;
            updateStreamingMarkdown(existingMd, streamText);
          } else if (!streamMdTrailTimer) {
            streamMdTrailTimer = setTimeout(() => { streamMdTrailTimer = null; scheduleStreamFlush(); }, mdThrottleMs + 10);
          }
        }
        // Keep the text node stable between Markdown paints, even on fast token streams.
        const rate = $('.stream-live-rate', slot)?.firstChild;
        if (rate && streamText) {
          const label = formatStreamVelocity();
          if (rate.nodeValue !== label) rate.nodeValue = label;
        }
      }
    }
  }
  if (!streamText && !streamThinking) { updateLatestButton(); return; }
  if (scroller && shouldFollow && scroller.scrollHeight > prevScrollHeight) {
    scroller.scrollTop = scroller.scrollHeight;
  }
  updateLatestButton();
}

function syncLiveElapsedTimer(active) {
  if (active && !liveElapsedTimer) {
    liveElapsedTimer = setInterval(() => {
      const el = $('.live-work-elapsed[data-turn-started]');
      if (!el) return;
      const started = Number(el.dataset.turnStarted || 0);
      if (!started) return;
      el.textContent = liveClockLabel(started, Number(el.dataset.retryAt));
    }, 1000);
  } else if (!active && liveElapsedTimer) {
    clearInterval(liveElapsedTimer);
    liveElapsedTimer = null;
  }
}

let streamBackoffMs = 0;
let streamRetryUntil = 0;
let streamLastTaskId = null;

function manageStream(task) {
  const isActive = Boolean(task && ACTIVE.has(task.status));
  const shouldStream = Boolean(task && (isActive || window.G0DBrowserLive?.isOpen?.()));
  if (task && streamTaskId === task.id) syncStreamConversation(task.contractVersion || 1);
  if (!isActive && (streamText || streamThinking || streamToolName)) {
    streamText = '';
    streamThinking = '';
    streamThinkingSegments = 0;
    streamThinkingActive = false;
    streamToolName = '';
    streamToolArgs = null;
    streamTextStartedAt = 0;
    streamThinkingStartedAt = 0;
    streamThinkingEndedAt = 0;
    streamThinkingAutoCollapsed = false;
    streamThinkingPinned = true;
    streamThinkingTall = false;
    const reasonHost = $('#live-rail-reasoning');
    if (reasonHost) reasonHost.textContent = '';
    const slot = $('#stream-slot');
    if (slot) slot.textContent = '';
  }
  syncEnginePresence(task);
  if (shouldStream && !streamPlace && streamTaskId !== task.id) {
    syncLiveElapsedTimer(isActive);
    if (streamPlaceAsked) return;
    streamPlaceAsked = true;
    takeStreamPlace(release => {
      streamPlaceAsked = false;
      if (!release) return; // The next refresh asks again.
      streamPlace = release;
      const now = selectedData?.task;
      if (now) manageStream(now); else disconnectStream();
    });
    if (!streamPlace) return;
  }
  if (shouldStream && streamTaskId !== task.id) {
    if (streamLastTaskId === task.id && Date.now() < streamRetryUntil) {
      syncLiveElapsedTimer(isActive);
      return;
    }
    if (streamLastTaskId !== task.id) { streamBackoffMs = 0; streamRetryUntil = 0; streamLastTaskId = task.id; }
    disconnectStream({ keepPlace: true });
    streamTaskId = task.id;
    streamContractVersion = task.contractVersion || 1;
    streamText = '';
    streamThinking = '';
    streamThinkingSegments = 0;
    streamThinkingActive = false;
    streamThinkingExpanded = Boolean(qolPrefs.expandThinking);
    streamThinkingPinned = true;
    streamThinkingTall = false;
    streamThinkingStartedAt = 0;
    streamThinkingEndedAt = 0;
    streamThinkingAutoCollapsed = false;
    streamTurnStartedAt = Date.now();
    streamTextStartedAt = 0;
    syncLiveElapsedTimer(isActive);
    syncEnginePresence(task);
    try {
      const source = new EventSource(`/api/tasks/${encodeURIComponent(task.id)}/stream`);
      streamSource = source;
      let hadStreamError = false;
      source.onopen = () => {
        if (streamSource !== source || streamTaskId !== task.id) return;
        streamBackoffMs = 0;
        streamRetryUntil = 0;
        if (!hadStreamError) return;
        hadStreamError = false;
        streamText = '';
        streamThinking = '';
        streamThinkingActive = false;
        streamThinkingSegments = 0;
        streamToolName = '';
        streamToolArgs = null;
        streamTextStartedAt = 0;
        streamThinkingPinned = true;
        streamThinkingTall = false;
        updateLiveStreamSlot();
        syncEnginePresence(selectedData?.task || task);
        refresh();
        if (window.G0DBrowserLive?.isOpen?.()) window.G0DBrowserLive.resync?.(task.id);
        if (window.G0DConclave?.isOpen?.()) window.G0DConclave.loadSnapshot?.(task.id);
      };
      source.onmessage = (event) => {
        if (streamSource !== source || streamTaskId !== task.id) return;
        try {
          const delta = JSON.parse(event.data);
          if (delta.type === 'turn_start') {
            // Keep tool/retry passes together, but never carry an old reply's reasoning into a user follow-up.
            syncStreamConversation(delta.contractVersion);
            streamText = '';
            streamThinkingActive = false;
            streamToolName = '';
            streamToolArgs = null;
            streamDraftTool = null;
            streamTextStartedAt = 0;
            updateLiveStreamSlot();
            syncEnginePresence(selectedData?.task || task);
          } else if (delta.type === 'thinking' && delta.text) {
            if (!streamThinkingActive) {
              streamThinkingSegments += 1;
              if (!streamThinkingStartedAt) streamThinkingStartedAt = Date.now();
              streamThinkingEndedAt = 0;
              streamThinkingAutoCollapsed = false;
              if (streamThinking.trim()) {
                streamThinking += `\n\n── Pass ${streamThinkingSegments} ──\n`;
              }
              streamThinkingActive = true;
            }
            streamThinking += delta.text;
            if (streamThinking.length > 131072) {
              streamThinking = '…[earlier reasoning trimmed]…\n' + streamThinking.slice(-262144);
            }
            streamToolName = '';
            streamToolArgs = null;
            streamDraftTool = null;
            const liveHead = $('#live-rail-core > .live-work-head');
            if (liveHead && liveHead.dataset.phase !== 'thinking') liveHead.dataset.phase = 'thinking';
            scheduleStreamFlush();
            syncEnginePresence(selectedData?.task || task);
          } else if (delta.type === 'ui.open') {
            const openInFilesTab = () => {
              fileSelections.set(task.id, delta.path);
              if (Number.isInteger(delta.line) && delta.line > 0) {
                fileJumpTarget = { path: delta.path, line: delta.line };
              } else {
                fileJumpTarget = null;
              }
              const wasDirty = dirtyTabs.files;
              chooseTab('files');
              if (!wasDirty) {
                if (typeof renderFiles === 'function' && selectedData) renderFiles(selectedData.files || []);
                renderFileTree();
                renderFilePreview();
              }
              if (typeof refresh === 'function') {
                void refresh().then(() => {
                  if (selectedId !== task.id) return;
                  fileSelections.set(task.id, delta.path);
                  if (typeof renderFiles === 'function' && selectedData) renderFiles(selectedData.files || []);
                  renderFileTree();
                  renderFilePreview();
                }).catch(() => {});
              }
            };
            if (delta.target === 'file' && delta.path) {
              if (/^(?:@artifacts\/|@extra\/)/.test(delta.path) && /\.(?:html?|svg|md|markdown|pdf|png|jpe?g|gif|webp)$/i.test(delta.path)) {
                openLivePreview({ taskId: task.id, entry: delta.path, title: delta.title || delta.path, artifactKey: `ui-open:${delta.path}` });
              } else {
                openInFilesTab();
              }
            } else if (delta.target === 'viewer' && delta.path) {
              if (/\.(?:html?|svg|md|markdown|pdf|png|jpe?g|gif|webp)$/i.test(delta.path)) {
                openLivePreview({ taskId: task.id, entry: delta.path, title: delta.title || delta.path, artifactKey: `ui-open:${delta.path}` });
              } else {
                openInFilesTab();
              }
            } else if (delta.target === 'link' && delta.url && /^https?:\/\//i.test(delta.url)) {
              try { window.open(delta.url, '_blank', 'noopener,noreferrer'); } catch {}
            }
          } else if (delta.type === 'text' && delta.text) {
            if (!streamText) {
              streamTextStartedAt = Date.now();
              if (streamThinkingStartedAt && !streamThinkingEndedAt) streamThinkingEndedAt = streamTextStartedAt;
              if (streamThinking && !qolPrefs.expandThinking && !streamThinkingAutoCollapsed) {
                streamThinkingAutoCollapsed = true;
                streamThinkingExpanded = false;
                const liveDetails = $('#live-rail-reasoning .thinking-block.thinking-live');
                if (liveDetails) liveDetails.open = false;
              }
            }
            streamThinkingActive = false;
            streamText += delta.text;
            streamToolName = '';
            streamToolArgs = null;
            streamDraftTool = null;
            const liveHead = $('#live-rail-core > .live-work-head');
            if (liveHead && liveHead.dataset.phase !== 'responding') liveHead.dataset.phase = 'responding';
            scheduleStreamFlush();
            syncEnginePresence(selectedData?.task || task);
          } else if (delta.type === 'tool.drafting' && delta.name) {
            if (streamThinkingStartedAt && !streamThinkingEndedAt) streamThinkingEndedAt = Date.now();
            streamThinkingActive = false;
            streamDraftTool = { name: delta.name, chars: Number(delta.chars || 0), target: String(delta.target || ''), preview: String(delta.preview || '') };
            scheduleStreamFlush();
            const liveHead = $('#live-rail-core > .live-work-head');
            if (liveHead) {
              if (liveHead.dataset.phase !== 'tool') liveHead.dataset.phase = 'tool';
              liveHead.dataset.watchDraft = '1';
              liveHead.title = 'Click to watch file being written in side view';
            }
            const phaseEl = $('.activity-phase-text') || $('.activity-label');
            const label = formatDraftToolPhase(streamDraftTool);
            if (phaseEl && label && phaseEl.textContent !== label) phaseEl.textContent = label;
            const actLabel = liveHead?.querySelector('.activity-label');
            if (actLabel && !actLabel.querySelector('.draft-watch-hint')) {
              const hint = document.createElement('span');
              hint.className = 'draft-watch-hint';
              hint.textContent = '· click to watch';
              actLabel.appendChild(hint);
            }
            updateLiveDraftDock(streamDraftTool, 'Writing');
            const streamFoot = $('#stream-slot .stream-live-foot');
            if (streamFoot) streamFoot.classList.add('hidden');
          } else if (delta.type === 'tool.start') {
            if (artifactDockState.open && artifactDockState.liveDraft && streamDraftTool) {
              updateLiveDraftDock(streamDraftTool, 'Saving…');
            }
            if (streamThinkingStartedAt && !streamThinkingEndedAt) streamThinkingEndedAt = Date.now();
            if (streamText) handOffToolProgress(task.id, delta.callId);
            streamToolName = delta.name || '';
            streamToolArgs = delta.args && typeof delta.args === 'object' ? delta.args : null;
            streamDraftTool = null;
            streamText = '';
            streamThinkingActive = false;
            streamTextStartedAt = 0;
            $('#panel-commands')?.querySelectorAll('.terminal-live-block').forEach(el => el.remove());
            updateLiveStreamSlot();
            syncEnginePresence(selectedData?.task || task);
            const liveHead = $('#live-rail-core > .live-work-head');
            if (liveHead) {
              liveHead.dataset.phase = 'tool';
              delete liveHead.dataset.watchDraft;
              liveHead.removeAttribute('title');
              liveHead.querySelector('.draft-watch-hint')?.remove();
            }
            const phaseEl = $('.activity-phase-text') || $('.activity-label');
            if (phaseEl) phaseEl.textContent = toolPhaseLabel(delta.name, delta.args).replace(/…$/, '');
          } else if (delta.type === 'command.chunk' && delta.text) {
            const panel = $('#agent-output');
            if (panel && selectedId === task.id) {
              let live = panel.querySelector('.terminal-live-block');
              if (live && live.dataset.taskId && live.dataset.taskId !== task.id) {
                live.remove();
                live = null;
              }
              if (!live) {
                const emu = panel.querySelector('.terminal-emulator') || (() => { panel.innerHTML = '<div class="terminal-emulator" role="log" aria-label="Terminal output"></div>'; return panel.querySelector('.terminal-emulator'); })();
                live = document.createElement('div');
                live.className = 'terminal-block terminal-live-block';
                live.dataset.taskId = task.id;
                live.dataset.command = delta.command || '';
                panel.querySelectorAll('.terminal-block.is-running').forEach(el => { if ($('.terminal-cmd', el)?.textContent === delta.command) el.remove(); });
                live.innerHTML = `<div class="terminal-prompt"><span class="terminal-ps1">$</span><span class="terminal-cmd">${escapeHTML(delta.command || 'command')}</span><span class="terminal-exit">running…</span></div><pre class="terminal-output"></pre>`;
                emu.append(live);
              }
              const pre = live.querySelector('.terminal-output');
              if (pre) {
                const nextText = ((delta.replay ? '' : pre.textContent) + delta.text).slice(-32768);
                pre.textContent = nextText;
                pre.scrollTop = pre.scrollHeight;
              }
            }
          } else if (delta.type === 'visualizer.ready') {
            window.G0DVisualizer?.onReadyEvent(task.id, delta);
          } else if (delta.type === 'tool.completed') {
            if (artifactDockState.open && artifactDockState.liveDraft) {
              updateLiveDraftDock(artifactDockState.lastDraft, delta.ok === false ? 'Failed' : 'Saved');
            }
            streamToolName = '';
            streamToolArgs = null;
            $('#panel-commands')?.querySelectorAll('.terminal-live-block').forEach(el => el.remove());
            syncEnginePresence(selectedData?.task || task);
            window.G0DVisualizer?.scheduleTelemetryPush(task.id);
            const phaseEl = $('.activity-phase-text') || $('.activity-label');
            if (phaseEl) phaseEl.textContent = 'Thinking';
            if (delta.ok && ['repo.write', 'repo.patch', 'repo.delete', 'repo.move', 'repo.copy', 'git.commit', 'task.todo', 'task.focus', 'task.schedule', 'task.schedule.cancel', 'workflow.run'].includes(delta.name)) {
              setTimeout(refresh, 350);
            }
          } else if (delta.type === 'permission.screening') {
            const phaseEl = $('.activity-phase-text') || $('.activity-label');
            if (phaseEl) phaseEl.textContent = `Overseer screening ${delta.tool || 'action'}…`;
          } else if (delta.type === 'permission.auto_approved') {
            const phaseEl = $('.activity-phase-text') || $('.activity-label');
            if (phaseEl) phaseEl.textContent = `Running ${delta.tool || 'action'}…`;
          } else if (delta.type === 'permission.requested' || delta.type === 'todos.updated' || delta.type === 'task.todo' || delta.type === 'question.requested' || delta.type === 'question.answered' || delta.type === 'timer.fired' || delta.type === 'workflow.completed') {
            if ((delta.type === 'task.todo' || delta.type === 'todos.updated') && Array.isArray(delta.items) && selectedData?.task?.id === task.id) {
              selectedData.task.todos = delta.items;
              renderTodoStrip(selectedData.task);
            }
            window.G0DConclave?.ingestStreamEvent(delta);
            setTimeout(refresh, 150);
          } else if (delta.type === 'browser.frame' || delta.type === 'browser.activity' || delta.type === 'browser.status' || delta.type === 'browser.closed') {
            window.G0DBrowserLive?.ingestStreamEvent(delta);
          } else if (delta.type === 'subagent.started' || delta.type === 'subagent.progress' || delta.type === 'subagent.completed' || delta.type === 'conclave.update' || delta.type === 'conclave.steered' || delta.type === 'race.dispatched' || delta.type === 'race.result' || delta.type === 'race.completed' || delta.type === 'race.crowned') {
            window.G0DConclave?.ingestStreamEvent(delta);
            if (delta.type === 'race.completed') {
              const winnerId = delta.scorecard?.winnerId || delta.winner || '';
              const winnerLabel = winnerId ? (providerById(winnerId)?.label || winnerId) : '';
              window.G0DAlerts?.notifyEvent('conclave', {
                title: 'Conclave race finished',
                body: winnerLabel ? `Winner: ${winnerLabel}` : (selectedData?.task?.title || 'Multi-agent comparison finished'),
                taskId: task.id,
                dedupeKey: `conclave:race:${task.id}:${delta.raceId || delta.id || winnerId}`,
              });
            } else if (delta.type === 'subagent.completed') {
              const w = delta.worker || delta;
              const label = w.role || w.modelLabel || w.name || selectedData?.task?.title || 'Subagent reported results';
              const wKey = w.workerId || w.callId || w.agentId || w.id || label;
              window.G0DAlerts?.notifyEvent('conclave', {
                title: 'Conclave agent finished',
                body: label,
                taskId: task.id,
                dedupeKey: `conclave:sub:${task.id}:${wKey}`,
              });
            }
            if (delta.type === 'subagent.completed' || delta.type === 'race.completed') setTimeout(refresh, 250);
          }
        } catch {}
      };
      source.onerror = () => {
        if (streamSource !== source) return;
        if (source.readyState === EventSource.CLOSED) {
          streamBackoffMs = Math.min(15000, Math.max(1500, (streamBackoffMs || 750) * 2));
          streamRetryUntil = Date.now() + streamBackoffMs;
          const retryDelay = streamBackoffMs + 60;
          disconnectStream();
          setTimeout(() => {
            if (!streamSource && selectedData?.task && (ACTIVE.has(selectedData.task.status) || window.G0DBrowserLive?.isOpen?.())) {
              manageStream(selectedData.task);
            }
          }, retryDelay);
        } else hadStreamError = true;
      };
    } catch { disconnectStream(); }
  } else if (!shouldStream) {
    disconnectStream();
  } else {
    syncLiveElapsedTimer(isActive);
  }
}
function disconnectStream({ keepPlace = false } = {}) {
  if (!keepPlace && streamPlace) { streamPlace(); streamPlace = null; }
  if (streamSource) { try { streamSource.close(); } catch {} streamSource = null; }
  if (typeof streamFlushRaf !== 'undefined' && streamFlushRaf) { cancelAnimationFrame(streamFlushRaf); streamFlushRaf = 0; }
  if (typeof streamMdTrailTimer !== 'undefined' && streamMdTrailTimer) { clearTimeout(streamMdTrailTimer); streamMdTrailTimer = null; }
  streamTaskId = null;
  streamContractVersion = 0;
  streamText = '';
  streamThinking = '';
  streamThinkingActive = false;
  if (typeof streamThinkingSegments !== 'undefined') streamThinkingSegments = 0;
  streamThinkingExpanded = false;
  streamThinkingTall = false;
  streamThinkingPinned = true;
  streamToolName = '';
  streamToolArgs = null;
  streamDraftTool = null;
  streamTurnStartedAt = 0;
  streamTextStartedAt = 0;
  streamThinkingStartedAt = 0;
  streamThinkingEndedAt = 0;
  streamThinkingAutoCollapsed = false;
  syncLiveElapsedTimer(false);
  const slot = $('#stream-slot');
  if (slot) slot.textContent = '';
  const reasonHost = $('#live-rail-reasoning');
  if (reasonHost) reasonHost.textContent = '';
  $('#panel-commands')?.querySelectorAll('.terminal-live-block').forEach(el => el.remove());
  syncEnginePresence(null);
}
window.syncActiveTaskStream = () => manageStream(selectedData?.task || null);

function renderEmpty() {
  $('#chapters-dialog')?.close();
  if (window.G0DLoops?.isOpen?.()) return;
  const wasWelcomeVisible = !$('#welcome')?.classList.contains('hidden');
  document.body.classList.add('is-home-view');
  setVisible('#initial-loading', false);
  setVisible('#welcome', true);
  setVisible('#welcome-links', false);
  setVisible('#task-workspace', false);
  setVisible('#workspace-expired', false);
  const hasProviders = liveProviders().length > 0;
  setVisible('#welcome-setup', !hasProviders);
  setVisible('#composer-suggestions', false);
  const emptySig = JSON.stringify([hasProviders, pendingProject?.path || '', pendingProject?.name || '']);
  if (wasWelcomeVisible && $('#welcome')?.dataset.emptySig === emptySig) {
    syncEnginePresence(null);
    return;
  }
  if ($('#welcome')) $('#welcome').dataset.emptySig = emptySig;
  renderPolicy(null);
  $('#evidence').innerHTML = '<div class="inspector-empty"><span aria-hidden="true">◎</span><p>Select a task.</p></div>';
  loadCheckpoints(null);
  setText('#workspace-context', pendingProject?.name || 'GODMODƎ');
  setText('#workspace-subcontext', pendingProject?.path ? 'Project workspace' : 'New chat');
  $('.header-context')?.classList.toggle('is-plain-chat', !pendingProject?.path);
  syncWorkspaceContext(null);
  setText('#workspace-path', 'Select a task.');
  $('#workspace-path').removeAttribute('title');
  if (typeof renderBoundarySummary === 'function') renderBoundarySummary(null);
  if (typeof syncSecurityPostureChrome === 'function') syncSecurityPostureChrome();
  syncEnginePresence(null);
}

async function selectTask(id, { carryDraft = false } = {}) {
  const moveDraft = carryDraft && !selectedId && composerScope === 'welcome';
  if (typeof closeAllPopovers === 'function') closeAllPopovers();
  rememberTaskScroll();
  window.G0DLoops?.close?.({ silent: true });
  window.G0DSplit?.close?.();
  if (id !== selectedId) {
    window.closeChatCode?.({ remember: true });
    lastDetectedArtifact = null;
    splitPaneFile = null;
    diffCommentTarget = null;
    fileJumpTarget = null;
    closeArtifactDock({ recordDismiss: false });
    window.G0DVisualizer?.onTaskChanged?.(id);
    composerAutocompleteState.hide?.();
    if (!moveDraft && typeof switchComposerAttachments === 'function') switchComposerAttachments(selectedId || 'welcome', id);
  }
  window.G0DDictation?.flushAndStop?.();
  if (moveDraft) {
    composerScope = id;
    saveComposerDraft('welcome', '');
  }
  captureComposerDraft();
  disconnectStream();
  welcomeRequested = false;
  selectedId = id;
  draftShellNetwork = false;
  selectedData = null;
  detailSignature = '';
  checkpointsData = [];
  checkpointsCacheKey = '';
  checkpointsRequestSeq += 1;
  const version = ++selectionVersion;
  try { localStorage.setItem('g0dc0d3.selectedTask', id); } catch { /* Optional preference. */ }
  routeDirty = false;
  commitFormOpen = false;
  chooseTab('timeline', { rememberScroll: false });
  renderComposer();
  loadSkills(id);
  if (narrowLayout.matches) setSidebar(false);
  syncTaskSelection();
  setVisible('#welcome', false);
  setVisible('#welcome-links', false);
  setVisible('#task-workspace', false);
  setVisible('#initial-loading', true);
  setVisible('#workspace-expired', false);
  renderPolicy(null);
  setText('#recovery-empty', 'Loading the selected task…');
  $('#evidence').innerHTML = '<div class="inspector-empty"><span aria-hidden="true">◎</span><p>Loading the selected task’s evidence…</p></div>';
  try {
    const data = await api(`/api/tasks/${encodeURIComponent(id)}`);
    if (version !== selectionVersion) return;
    renderSelected(data, true);
    setVisible('#global-error', false);
  } catch (error) {
    if (version !== selectionVersion) return;
    setVisible('#initial-loading', false);
    errorIn('#global-error', error);
  }
}

let lastStateEtag = '';
let lastStateUrl = '';

async function refresh() {
  if (refreshing) {
    refreshQueued = true;
    return;
  }
  refreshing = true;
  refreshQueued = false;
  let reschedule = false;
  try {
    const versionAtStart = selectionVersion;
    const stateUrl = selectedModelSort ? `/api/state?sort=${encodeURIComponent(selectedModelSort)}` : '/api/state';
    const stateHeaders = { 'Content-Type': 'application/json', 'X-G0D-Request': '1' };
    if (lastStateEtag && lastStateUrl === stateUrl) stateHeaders['If-None-Match'] = lastStateEtag;
    const stateRes = await fetch(stateUrl, { headers: stateHeaders, cache: 'no-store' });
    const stateNotModified = stateRes.status === 304;
    let data = null;
    if (!stateNotModified) {
      const stateType = stateRes.headers.get('content-type') ?? '';
      data = stateType.includes('json') ? await stateRes.json() : { error: await stateRes.text() };
      if (!stateRes.ok) {
        const detail = typeof data.error === 'string' ? data.error : data.error?.message ?? data.message ?? `Request failed (${stateRes.status}).`;
        throw Object.assign(new Error(detail), { code: data.code ?? data.error?.code, status: stateRes.status });
      }
      lastStateEtag = stateRes.headers.get('etag') || '';
      lastStateUrl = stateUrl;
    }
    if (versionAtStart !== selectionVersion) {
      reschedule = true;
      return;
    }
    if (!stateNotModified && data) {
      Object.assign(state, data);
      if (typeof renderBoundarySummary === 'function') renderBoundarySummary(selectedData?.task?.id === selectedId ? selectedData.task : null);
      if (data.modelBrands && typeof data.modelBrands === 'object') {
        window.__G0D_MODEL_BRANDS = data.modelBrands;
      }
      if (data.overseer) overseerData = data.overseer;
      if (data.overwatch) overwatchData = data.overwatch;
      if (data.advisor) advisorData = data.advisor;
      syncSecurityPostureChrome(state.privacy);
      renderOverseerEdge();
      if ($('#settings-dialog')?.open && typeof renderOverseerSection === 'function') renderOverseerSection();
      if (typeof loadPromptLibrary === 'function' && data.promptCommandRevision !== promptRevision) {
        await loadPromptLibrary(data.promptCommandRevision);
        if (versionAtStart !== selectionVersion) { reschedule = true; return; }
      }
      state.tasks = Array.isArray(data.tasks) ? data.tasks : [];
      state.providers = Array.isArray(data.providers) ? data.providers : [];
      state.fixtures = Array.isArray(data.fixtures) ? data.fixtures : [];
      window.G0DNativeApps?.observeTasks(state.tasks, data.harnessActivity);
      window.G0DAlerts?.observeTasks(state.tasks);
      window.G0DAlerts?.observeSchedulesSummary(state.schedulesSummary);
      window.G0DNotifications?.observeTasks(state.tasks);
      window.G0DNotifications?.render();
      const mode = state.privacy?.settings;
      const catalogKey = [state.veniceConnectionId, mode?.privateOnly, mode?.strictZdr, mode?.localOnly].join('|');
      if (state.veniceConnectionId && veniceCatalogConnection !== catalogKey) {
        veniceCatalogConnection = catalogKey;
        await loadVeniceCatalog(!mode?.localOnly);
        if (versionAtStart !== selectionVersion) { reschedule = true; return; }
      } else if (!state.veniceConnectionId) {
        veniceCatalogConnection = null;
        veniceCatalog = { connected: false, models: [], warning: '' };
      }
      if (state.openrouterConnectionId && openrouterCatalogConnection !== state.openrouterConnectionId) {
        openrouterCatalogConnection = state.openrouterConnectionId;
        void loadOpenRouterCatalog();
      } else if (!state.openrouterConnectionId) {
        openrouterCatalogConnection = null;
        openrouterCatalog = { connected: false, models: [], registered: [], warning: '' };
      }
      // Clear a stale saved preferredProvider on initial connect so the user isn't blocked from chatting if a prior provider is disconnected.
      if (!hasConnected && preferredProvider) {
        const liveNow = liveProviders();
        const staleVenice = catalogId(preferredProvider) && !state.veniceConnectionId;
        const staleDirect = !catalogId(preferredProvider) && liveNow.length > 0 && !liveNow.some(p => p.id === preferredProvider);
        if (staleVenice || staleDirect) {
          preferredProvider = null;
          try { localStorage.removeItem('g0dc0d3.preferredProvider'); } catch {}
        }
      }
      if (selectedId && !state.tasks.some(task => task.id === selectedId)) {
        newConversation();
      }
      hasConnected = true;
      renderConnection(true);
      updateHeaderServicesBadge();
      if (!servicesLoadedOnce && !servicesBusy) loadServices();
      setVisible('#global-error', false);
      renderTasks();
      if (selectedData?.task) renderBranchLineage(selectedData.task);
      renderFixtures();
    } else {
      hasConnected = true;
      renderConnection(true);
      setVisible('#global-error', false);
    }
    if (!selectedId && state.tasks.length && !welcomeRequested && !messageBusyTasks.has('welcome')) {
      await selectTask(state.tasks[0].id);
    } else if (selectedId) {
      const id = selectedId;
      const version = selectionVersion;
      const curTask = selectedData?.task?.id === id ? selectedData.task : null;
      const qs = curTask && !wholeRefresh
        ? `?sinceVersion=${encodeURIComponent(curTask.version ?? 0)}&sinceEventSeq=${encodeURIComponent(curTask.eventSeq ?? 0)}&sinceEpoch=${encodeURIComponent(curTask.epoch ?? 0)}&sinceCrew=${encodeURIComponent(`${selectedData.crewBusy ? 1 : 0}:${selectedData.crew?.status || ''}:${(selectedData.sourceApplications || []).length}:${curTask.draining ? 1 : 0}:${(curTask.pendingMessages || []).length}:${(curTask.deferredMessages || []).length}:${curTask.sourceBusy ? 1 : 0}`)}`
        : '';
      const resp = await fetch(`/api/tasks/${encodeURIComponent(id)}${qs}`, {
        headers: { 'Content-Type': 'application/json', 'X-G0D-Request': '1' },
        cache: 'no-store',
      });
      if (!qs) wholeRefresh = false;
      if (resp.status !== 304) {
        const type = resp.headers.get('content-type') ?? '';
        const detail = type.includes('json') ? await resp.json() : { error: await resp.text() };
        if (!resp.ok) throw Object.assign(new Error(typeof detail.error === 'string' ? detail.error : detail.error?.message ?? detail.message ?? `Request failed (${resp.status}).`), { status: resp.status });
        if (id === selectedId && version === selectionVersion) renderSelected(detail);
      } else if (id === selectedId && version === selectionVersion && selectedData?.task?.id === id) {
        if (typeof renderBoundarySummary === 'function') renderBoundarySummary(selectedData.task);
        // Re-attach SSE stream even on 304 Not Modified while a long LLM turn is actively streaming.
        if (ACTIVE.has(selectedData.task.status) && !streamSource) manageStream(selectedData.task);
      }
    } else renderEmpty();
    if ($('#benchmark-dialog').open) renderBenchmark(state.benchmark);
    if ($('#about-dialog').open) renderAbout();
    if (data?.setup) window.SetupUI?.maybeOpen(data.setup);
  } catch (error) {
    renderConnection(false);
    if (!hasConnected) {
      setVisible('#initial-loading', false);
      renderEmpty();
    }
    errorIn('#global-error', new Error(`Cannot reach the local runtime. ${error.message} Retrying automatically.`));
  } finally {
    refreshing = false;
    if (reschedule || refreshQueued) {
      refreshQueued = false;
      setTimeout(refresh, 150);
    }
    if (typeof wakeRefresh === 'function') wakeRefresh();
  }
}

function updateFixtureHelp() {
  const fixture = state.fixtures.find((item) => item.id === $('#create-fixture').value);
  $('#create-fixture').title = fixture?.title ?? '';
  setText('#create-fixture-help', fixture?.description ?? '');
  if (createSource === 'fixture') { $('#create-task-title').placeholder = fixture?.title ?? 'Use the fixture name'; $('#create-objective').value = fixture?.objective ?? ''; }
  updateCreateAvailability();
}

function updateCreateAvailability() {
  const providers = $$('#create-providers input:checked');
  const ready = createSource === 'fixture' ? Boolean($('#create-fixture').value) : Boolean($('#create-source-path').value.trim() && $('#create-objective').value.trim());
  setText('#create-footer-note', $('#create-form').dataset.projectChat === 'true' ? 'Review your crew before starting. No model will run yet.' : createSource === 'fixture' ? (providers.length ? '' : 'Select a model to continue.') : 'Running sends source context to selected models.');
  $('#create-submit').disabled = createBusy || importPreviewBusy || !providers.length || !ready;
}

function renderCreateProviders() {
  const providers = state.providers.filter((provider) => createSource !== 'project' || provider.kind !== 'scripted');
  const available = providers.filter((provider) => provider.available !== false);
  const scripted = available.filter((provider) => provider.kind === 'scripted');
  const defaults = new Set((scripted.length ? scripted.slice(0, 2) : available.slice(0, 1)).map((provider) => provider.id));
  const selected = createProviderSelections.get(createSource) ?? defaults;
  const preferred = syncPreferredSelect('#create-preferred', available.map(provider => provider.id), createPreferredSelections.get(createSource) || [...selected][0]);
  if (preferred) selected.add(preferred);
  createPreferredSelections.set(createSource, preferred);
  createProviderSelections.set(createSource, selected);
  $('#create-providers').innerHTML = providers.map((provider) => `<label class="provider-option" title="${escapeHTML(provider.id)}"><input type="checkbox" name="provider" value="${escapeHTML(provider.id)}" ${selected.has(provider.id) && provider.available !== false ? 'checked' : ''} ${provider.available === false || provider.id === preferred ? 'disabled' : ''}><span><span class="provider-option-name">${escapeHTML(provider.label)}</span>${provider.available === false ? '<span class="provider-option-status">Not configured</span>' : ''}</span><span class="meta-chip ${escapeHTML(provider.kind)}">${escapeHTML(kindLabel(provider.kind))}</span></label>`).join('') || `<p class="field-help">${createSource === 'project' ? 'No live model configured. Settings → Models has setup instructions.' : 'No models available.'}</p>`;
  updateCreateAvailability();
}

function setCreateSource(mode) {
  if (!['fixture', 'project'].includes(mode)) return;
  if (createSource === 'project') createProjectObjective = $('#create-objective').value;
  createSource = mode;
  importPreviewVersion += 1;
  importPreviewBusy = false;
  $('#preview-import').disabled = false;
  setText('#preview-import', 'Preview copy');
  $$('.source-option').forEach((button) => { const active = button.dataset.createSource === mode; button.classList.toggle('active', active); button.setAttribute('aria-pressed', String(active)); });
  setVisible('#create-fixture-fields', mode === 'fixture');
  setVisible('#create-project-fields', mode === 'project');
  $('#create-fixture').required = mode === 'fixture';
  $('#create-source-path').required = mode === 'project';
  $('#create-objective').readOnly = mode === 'fixture';
  $('#create-objective').required = mode === 'project';
  $('#create-objective').value = mode === 'fixture' ? state.fixtures.find((item) => item.id === $('#create-fixture').value)?.objective ?? '' : createProjectObjective;
  $('#create-objective').placeholder = mode === 'fixture' ? '' : 'What should we build or fix?';
  $('#create-instructions').open = mode === 'project';
  $('#create-task-title').placeholder = mode === 'fixture' ? state.fixtures.find((item) => item.id === $('#create-fixture').value)?.title ?? 'Use the fixture name' : 'Use the project directory name';
  setText('#create-objective-kind', mode === 'fixture' ? 'preset' : 'required');
  setText('#create-intro', mode === 'fixture' ? 'Uses an example copy.' : 'Your project stays unchanged.');
  setText('#create-objective-help', mode === 'fixture' ? 'Checks verify completion.' : 'Review changes before applying.');
  setVisible('#create-execution-fields', mode === 'project');
  $('#create-execution').disabled = !state.executionAvailable;
  if (!state.executionAvailable) $('#create-execution').checked = false;
  $('#create-network').disabled = !$('#create-execution').checked;
  if (!$('#create-execution').checked) $('#create-network').checked = false;
  $('#create-scenario').disabled = mode === 'project';
  setVisible('#create-error', false);
  renderCreateProviders();
}

function syncCreateWorkspaceModeUI() {
  const mode = $('#create-workspace-mode')?.value || 'copy';
  setVisible('#create-live-confirm-box', mode === 'live_rw');
  const undoHelp = importPreview?.undoBehaviors?.[mode]
    || (mode === 'live_rw'
      ? 'Edits write directly to the selected live folder. Review Git status or back up important files before confirming.'
      : '');
  setText('#create-live-undo-help', undoHelp);
}

async function previewImport({ silentError = false } = {}) {
  const sourcePath = $('#create-source-path').value.trim();
  if (!sourcePath) { if (!silentError) errorIn('#create-error', new Error('Enter an absolute project directory.')); return null; }
  const workspaceMode = $('#create-workspace-mode')?.value || 'copy';
  const version = ++importPreviewVersion;
  importPreview = null;
  importPreviewBusy = true;
  VerificationUI.sync('create', 'project');
  $('#preview-import').disabled = true;
  setText('#preview-import', 'Scanning…');
  setVisible('#create-error', false);
  $('#import-preview').textContent = '';
  updateCreateAvailability();
  try {
    const preview = await api('/api/workspaces/preview', { method: 'POST', body: JSON.stringify({ sourcePath, workspaceMode }) });
    if (version !== importPreviewVersion || createSource !== 'project') return null;
    importPreview = { ...preview, sourceInput: sourcePath };
    syncCreateWorkspaceModeUI();
    const files = preview.files ?? [];
    const omitted = preview.omitted ?? [];
    VerificationUI.sync('create', 'project', preview.suggestedChecks);
    const modeNote = preview.undoBehaviors?.[workspaceMode] || preview.copyPolicy || '';
    $('#import-preview').innerHTML = `<div class="import-summary"><strong>${files.length} ${files.length === 1 ? 'file' : 'files'} scanned${preview.hasGit ? ' · Git repo' : ' · No Git'}</strong><span>${(Number(preview.totalBytes ?? 0) / 1024).toFixed(1)} KiB · ${omitted.length} omitted</span><p>${escapeHTML(modeNote)}</p></div><details class="import-file-list"><summary>Included files (${files.length})</summary><ul>${files.map((file) => `<li><code>${escapeHTML(file.path)}</code><span>${escapeHTML(file.bytes ?? '')} B</span></li>`).join('')}</ul></details>${omitted.length ? `<details class="import-file-list"><summary>Omitted paths (${omitted.length})</summary><ul>${omitted.map((file) => `<li><code>${escapeHTML(file.path)}</code><span>${escapeHTML(file.reason)}</span></li>`).join('')}</ul></details>` : ''}`;
    return importPreview;
  } catch (error) {
    if (version === importPreviewVersion && !silentError) errorIn('#create-error', error);
    return null;
  }
  finally { if (version === importPreviewVersion) { importPreviewBusy = false; $('#preview-import').disabled = false; setText('#preview-import', importPreview ? 'Re-scan' : 'Preview'); updateCreateAvailability(); } }
}
$('#create-workspace-mode')?.addEventListener('change', () => {
  syncCreateWorkspaceModeUI();
  if ($('#create-source-path')?.value.trim()) void previewImport({ silentError: true });
});
window.G0DPreviewCreateImport = () => previewImport();

function openCreate(fixtureId, options = {}) {
  window.G0DDictation?.flushAndStop?.();
  captureComposerDraft();
  $('#create-form').reset();
  VerificationUI.sync('create', 'project', [], true);
  $('#create-form').dataset.projectChat = String(options.projectChat === true);
  setText('#create-submit', options.projectChat ? 'Prepare project' : 'Create task ↗');
  let createPrefs = {};
  try { createPrefs = JSON.parse(localStorage.getItem('g0dc0d3.defaults') || '{}'); $('#create-persona').value = createPrefs.persona || 'plinian'; } catch {}
  if ($('#create-execution')) $('#create-execution').checked = Boolean(state.executionAvailable && createPrefs.executionEnabled === true);
  if ($('#create-network')) $('#create-network').checked = false;
  $('#create-mode').value = RecoveryUI.policy(null).mode;
  $('#create-return').value = RecoveryUI.policy(null).returnToPrimary ? 'yes' : 'no';
  createSource = 'fixture';
  createProjectObjective = options.objective ?? composerDrafts.get(selectedId || 'welcome') ?? '';
  createComposerOrigin = options.composerOrigin ?? null;
  createProviderSelections = new Map(createComposerOrigin ? composerProviderDrafts.get(createComposerOrigin) ?? [] : []);
  createPreferredSelections = new Map([...createProviderSelections].map(([key,ids])=>[key,[...ids][0]]));
  importPreview = null;
  $('#import-preview').textContent = '';
  setVisible('#create-error', false);
  $('#create-fixture').innerHTML = state.fixtures.map((fixture) => `<option value="${escapeHTML(fixture.id)}">${escapeHTML(fixture.title)}</option>`).join('');
  if (fixtureId) $('#create-fixture').value = fixtureId;
  $('#create-scenario').innerHTML = '<option value="">Normal run (default)</option>' + (state.scenarios ?? []).filter((scenario) => scenario !== 'normal').map((scenario) => `<option value="${escapeHTML(scenario)}">${escapeHTML(humanize(scenario))}</option>`).join('');
  setCreateSource(options.source ?? 'fixture');
  if (typeof syncCreateWorkspaceModeUI === 'function') syncCreateWorkspaceModeUI();
  renderCreateRecentProjects();
  const initialPath = (options.sourcePath ?? (options.source === 'project' ? pendingProject?.path : '') ?? '').trim();
  if (createSource === 'project' && initialPath) {
    $('#create-source-path').value = initialPath;
    void previewImport({ silentError: true });
  }
  updateFixtureHelp();
  dismissDrawers();
  if (!$('#create-dialog').open) $('#create-dialog').showModal();
  if (createSource === 'project' && createProjectObjective && !initialPath) $('#create-source-path').focus();
}

async function createTask(event) {
  event.preventDefault();
  if (createBusy) return;
  const providerIds = orderedProviders($$('#create-providers input:checked').map(input => input.value), $('#create-preferred').value);
  if (!providerIds.length) { errorIn('#create-error', new Error('Select at least one available provider.')); return; }
  const workflow = $('#create-workflow')?.value;
  const request = { providerIds, persona: $('#create-persona').value, policy: { ...RecoveryUI.policy(null), mode: $('#create-mode').value, returnToPrimary: $('#create-return').value === 'yes' } };
  if ($('#create-form').dataset.projectChat === 'true') {
    request.projectChat = true;
    request.autoRun = false;
  }
  if (workflow) request.workflow = workflow;
  if (createSource === 'project') {
    const sourceInput = $('#create-source-path').value.trim();
    if (!importPreview || importPreview.sourceInput !== sourceInput) {
      const scanned = await previewImport();
      if (!scanned) return;
    }
    request.sourcePath = importPreview.sourcePath;
    request.workspaceMode = $('#create-workspace-mode')?.value || 'copy';
    if (request.workspaceMode === 'copy') request.previewHash = importPreview.snapshotHash;
    if (request.workspaceMode === 'live_rw') {
      if (!$('#create-live-edit-confirm')?.checked) {
        errorIn('#create-error', new Error('Confirm direct live-folder editing before starting this session.'));
        return;
      }
      request.liveEditConfirmed = true;
    }
    request.execution = { enabled: $('#create-execution').checked, network: $('#create-network').checked, timeoutMs: 120000 };
    request.checks = VerificationUI.checks($('#create-checks'));
  } else request.fixtureId = $('#create-fixture').value;
  const title = $('#create-task-title').value.trim();
  const objective = $('#create-objective').value.trim();
  const scenario = $('#create-scenario').value.trim();
  if (title) request.title = title;
  if (objective) request.objective = objective;
  if (scenario && createSource === 'fixture') request.scenario = scenario;
  createBusy = true;
  renderComposer();
  $('#create-submit').disabled = true;
  setText('#create-submit', 'Creating…');
  setVisible('#create-error', false);
  try {
    const { task } = await api('/api/tasks', { method: 'POST', body: JSON.stringify(request) });
    if (createSource === 'project' && request.sourcePath) {
      recordRecentProject(request.sourcePath, 'copy');
      setPendingProject(request.sourcePath, 'copy');
    }
    if (createComposerOrigin && createSource === 'project') {
      saveComposerDraft(createComposerOrigin, '');
      composerErrors.delete(createComposerOrigin);
      if (composerScope === createComposerOrigin) { $('#composer-input').value = ''; resizeComposer(); }
    }
    createComposerOrigin = null;
    $('#create-dialog').close();
    state.tasks.unshift(task);
    await selectTask(task.id);
    toast(request.projectChat ? 'Project ready. Review your crew to start.' : 'Task created.');
    await refresh();
  } catch (error) { errorIn('#create-error', error); }
  finally { createBusy = false; updateCreateAvailability(); renderComposer(); setText('#create-submit', request.projectChat ? 'Prepare project' : 'Create task ↗'); }
}

async function taskAction(action, payload = {}) {
  const taskId = selectedId;
  if (!taskId || actionBusy || isCrewBusy()) return;
  if (action === 'cancel') {
    const ok = await confirmModal({
      title: 'Cancel conversation permanently?',
      message: 'Cancelling stops this task permanently and disables further messages. Use Stop / Pause if you want to continue later.',
      confirmLabel: 'Cancel permanently',
      danger: true,
    });
    if (!ok || actionBusy || selectedId !== taskId || isCrewBusy()) return;
  }
  actionBusy = true;
  if (selectedData?.task) renderControls(selectedData.task);
  try {
    const extending = action === 'resume-budget';
    const previousLimit = Number(selectedData?.task?.policy?.maxCalls || 0);
    const endpointAction = extending ? 'resume' : action;
    const body = extending ? { increaseBudget: true }
      : action === 'accept' ? { expectedSnapshotHash: selectedData?.snapshotHash } : payload;
    const { task } = await api(`/api/tasks/${encodeURIComponent(taskId)}/${endpointAction}`, { method: 'POST', body: JSON.stringify(body) });
    if (selectedData && selectedId === taskId && task) renderSelected({ ...selectedData, task }, true);
    await refresh();
    if (extending) {
      const added = Number(task?.policy?.maxCalls) - previousLimit;
      toast(added > 0 ? `Added ${added} calls and resumed.` : 'Resumed.');
    }
    if (action === 'accept') toast(task?.sourcePath && task.workspaceMode === 'copy'
      ? 'Accepted. This step did not apply files or run checks.'
      : 'Owner acceptance recorded. Check outcomes remain unchanged.');
  } catch (error) {
    errorIn('#global-error', error);
    toast(error.message);
    if (['accept', 'run-checks'].includes(action) && selectedId === taskId) await selectTask(taskId);
  } finally { actionBusy = false; if (selectedData?.task) renderControls(selectedData.task); }
}


async function saveRoute(event, catalogRoute) {
  event.preventDefault();
  if (!selectedId || routeTaskId !== selectedId || routeBusy || isCrewBusy()) return;
  const taskId = selectedId;
  const preferred = $('#route-preferred').value;
  const existingRoute = taskProviders(selectedData.task);
  const primaryChanged = preferred !== existingRoute[0];
  const providerIds = catalogId(preferred)
    ? (catalogRoute || (existingRoute[0] === preferred ? existingRoute.filter(catalogId) : [preferred]))
    : primaryChanged ? [preferred] : orderedProviders([...new Set([...$$('#route-options input:checked').map(input => input.value), preferred])].filter(Boolean), preferred);
  if (!providerIds.length) { setText('#route-feedback', 'Select at least one configured provider.'); $('#route-feedback').classList.add('error'); return; }
  const focus = document.activeElement?.closest('#route-form input');
  const focusKey = focus ? {name:focus.name,value:focus.value} : null;
  routeBusy = true;
  renderRouting(selectedData.task);
  $('#save-route').disabled = true;
  setText('#route-feedback', 'Saving route…');
  $('#route-feedback').classList.remove('error');
  try {
    const { task } = await api(`/api/tasks/${encodeURIComponent(taskId)}/providers`, { method: 'PATCH', body: JSON.stringify({ providerIds }) });
    if (selectedId !== taskId) return;
    routeDirty = false;
    if (task && selectedData) renderSelected({ ...selectedData, task }, true);
    setText('#route-feedback', task?.pendingProviders?.length ? 'Queued for your next message.' : ['answered', 'imported'].includes(task?.completionKind) ? 'Saved for your next message.' : 'Saved.');
    await refresh();
  } catch (error) { if (selectedId === taskId) { routeDirty=false; setText('#route-feedback', error.message); $('#route-feedback').classList.add('error'); } }
  finally { routeBusy = false; if (selectedData?.task) renderRouting(selectedData.task); if (focusKey && selectedId === taskId && $('#settings-dialog').open && settingsPane === 'models' && document.activeElement === document.body) $$('#route-form input').find(input=>input.name===focusKey.name && input.value===focusKey.value)?.focus({preventScroll:true}); }
}

function benchmarkParts(value) {
  if (!value) return { status: 'idle', report: null };
  if (value.report) return { status: value.status ?? 'completed', report: value.report, progress: value.progress, error: value.error };
  if (value.summary || value.cases) return { status: value.finishedAt ? 'completed' : value.status ?? 'completed', report: value };
  return { status: value.status ?? 'idle', report: null, progress: value.progress, error: value.error };
}

function renderBenchmark(value, force = false) {
  const signature = JSON.stringify(value);
  if (!force && signature === benchmarkSignature) return;
  benchmarkSignature = signature;
  const { status, report, progress, error } = benchmarkParts(value);
  const running = ['running', 'starting', 'queued'].includes(status);
  $('#benchmark-run').disabled = running;
  $('#benchmark-run').innerHTML = running ? '<span class="spinner"></span> Running…' : `${report ? 'Run again' : 'Run benchmark'} <span aria-hidden="true">↗</span>`;
  let html = '<div class="bench-label">SCRIPTED FAULT INJECTION · NOT A MODEL BENCHMARK</div>';
  if (running) html += `<div class="bench-running"><span class="spinner"></span><span>Executing the fault suite${progress ? ` · ${escapeHTML(typeof progress === 'string' ? progress : pretty(progress))}` : '…'}</span></div>`;
  if (error) html += `<div class="inline-error">${escapeHTML(typeof error === 'string' ? error : pretty(error))}</div>`;
  if (report) {
    const summary = report.summary ?? {};
    html += `<div class="benchmark-stats"><div class="benchmark-stat"><strong>${escapeHTML(summary.total ?? report.cases?.length ?? '—')}</strong><span>CASES RECORDED</span></div><div class="benchmark-stat pass"><strong>${escapeHTML(summary.passed ?? '—')}</strong><span>PASSED</span></div><div class="benchmark-stat fail"><strong>${escapeHTML(summary.failed ?? '—')}</strong><span>FAILED</span></div></div><div class="benchmark-meta">${running ? 'Most recent report · ' : ''}${report.finishedAt ? `Recorded ${escapeHTML(new Date(report.finishedAt).toLocaleString())} · ` : ''}${duration(report.durationMs)}${report.evidenceKind ? ` · ${escapeHTML(report.evidenceKind)}` : ''}</div>`;
    html += (report.cases ?? []).map((test) => `<details class="benchmark-case"><summary><span class="check-icon ${test.passed ? 'pass' : 'fail'}" aria-label="${test.passed ? 'passed' : 'failed'}">${test.passed ? '✓' : '×'}</span><span class="benchmark-case-name">${escapeHTML(test.title ?? test.id)}</span><span class="benchmark-case-category">${escapeHTML(test.category ?? '')}</span><span class="activity-time">${duration(test.durationMs)}</span></summary><pre tabindex="0" role="region" aria-label="Benchmark case evidence">${escapeHTML(pretty(test.evidence ?? test))}</pre></details>`).join('');
  } else if (!running) html += '<div class="panel-empty"><span class="panel-empty-icon" aria-hidden="true">◈</span><div><h3>No benchmark results yet.</h3><p>Run the suite to record real fault-injection outcomes.<br>Results appear here when the runtime returns them.</p></div></div>';
  $('#benchmark-content').innerHTML = html;
}

let saveSkillTargetTask = null;

async function submitSaveTaskSkill(task, { name, description = '', mode = '', instructions = '' }) {
  if (!task?.id || stripActionBusy) return false;
  const cleanName = String(name || '').trim().toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 48);
  if (!cleanName) throw new Error('Enter a valid slash skill name (lowercase letters, digits, - or _).');
  stripActionBusy = true;
  renderTaskMetaStrip(task);
  try {
    const res = await api(`/api/tasks/${encodeURIComponent(task.id)}/save-skill`, {
      method: 'POST',
      body: JSON.stringify({
        name: cleanName,
        description: String(description || '').trim(),
        mode: mode || null,
        instructions: String(instructions || '').trim(),
      }),
    });
    await loadSkills(task.id);
    await refresh();
    toast(`✦ Saved reusable skill ${res.skill?.command || `/${cleanName}`} — type it in any chat!`);
    return true;
  } finally {
    stripActionBusy = false;
    if (selectedData?.task) renderTaskMetaStrip(selectedData.task);
  }
}

async function saveTaskAsSkillAction(task, explicitName = '', prefill = null) {
  if (!task?.id || stripActionBusy) return;
  const defaultSlug = String(explicitName || prefill?.name || task.title || task.objective || 'saved-workflow')
    .toLowerCase()
    .replace(/^✦\s*conclave\s*:\s*/i, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 36) || 'saved-workflow';
  if (explicitName && explicitName.trim()) {
    try {
      await submitSaveTaskSkill(task, {
        name: explicitName.trim(),
        description: prefill?.description || '',
        mode: prefill?.mode || '',
        instructions: prefill?.instructions || '',
      });
    } catch (err) {
      toast(err?.message || 'Could not save skill.');
    }
    return;
  }
  const dlg = $('#save-skill-dialog');
  if (!dlg) return;
  saveSkillTargetTask = task;
  const slugEl = $('#save-skill-slug');
  const descEl = $('#save-skill-desc');
  const modeEl = $('#save-skill-mode');
  const instEl = $('#save-skill-instructions');
  const errEl = $('#save-skill-error');
  if (slugEl) slugEl.value = defaultSlug;
  if (descEl) descEl.value = String(prefill?.description || task.title || task.objective || '').replace(/\s+/g, ' ').trim().slice(0, 180);
  if (modeEl) modeEl.value = prefill?.mode || '';
  if (instEl) instEl.value = String(prefill?.instructions || '').trim().slice(0, 6000);
  if (errEl) { errEl.textContent = ''; errEl.classList.add('hidden'); }
  dismissDrawers();
  if (!dlg.open) dlg.showModal();
  slugEl?.focus();
  slugEl?.select();
}

$('#save-skill-form')?.addEventListener('submit', async (event) => {
  event.preventDefault();
  const task = saveSkillTargetTask || selectedData?.task;
  const errEl = $('#save-skill-error');
  const submitBtn = $('#save-skill-submit');
  if (!task) return;
  if (errEl) { errEl.textContent = ''; errEl.classList.add('hidden'); }
  const rawSlug = ($('#save-skill-slug')?.value || '').trim();
  if (!/^[a-z0-9][a-z0-9_-]{0,47}$/.test(rawSlug)) {
    const msg = 'Use lowercase letters, numbers, hyphens, or underscores (e.g. security-audit).';
    if (errEl) { errEl.textContent = msg; errEl.classList.remove('hidden'); }
    else toast(msg);
    $('#save-skill-slug')?.focus();
    return;
  }
  if (submitBtn) { submitBtn.disabled = true; submitBtn.textContent = 'Saving…'; }
  try {
    await submitSaveTaskSkill(task, {
      name: rawSlug,
      description: $('#save-skill-desc')?.value || '',
      mode: $('#save-skill-mode')?.value || '',
      instructions: $('#save-skill-instructions')?.value || '',
    });
    $('#save-skill-dialog')?.close();
    saveSkillTargetTask = null;
  } catch (err) {
    if (errEl) {
      errEl.textContent = err?.message || 'Could not save skill.';
      errEl.classList.remove('hidden');
    } else {
      toast(err?.message || 'Could not save skill.');
    }
  } finally {
    if (submitBtn) { submitBtn.disabled = false; submitBtn.textContent = 'Save /skill'; }
  }
});

async function openBenchmark() {
  dismissDrawers();
  setVisible('#benchmark-error', false);
  renderBenchmark(state.benchmark, true);
  if (!$('#benchmark-dialog').open) $('#benchmark-dialog').showModal();
  void refreshLiveBench(true);
  try { state.benchmark = await api('/api/bench'); renderBenchmark(state.benchmark, true); }
  catch (error) { errorIn('#benchmark-error', error); }
}

let liveBenchTimer = 0;
function renderLiveBench(view, fillModels = false) {
  const select = $('#live-bench-model'), running = view.status === 'running', report = view.report, summary = report?.summary;
  if (fillModels) {
    const models = liveProviders().filter(provider => provider.kind === 'http' && provider.capabilities?.tools !== false);
    const chosen = select.value || report?.providerId || state.veniceConnectionId;
    select.replaceChildren(...models.map(provider => new Option(provider.label || provider.id, provider.id, false, provider.id === chosen)));
    if (!models.length) select.replaceChildren(new Option('Connect a model with an API key first', ''));
  }
  for (const id of ['model', 'limit', 'cost']) $('#live-bench-' + id).disabled = running;
  $('#live-bench-start').disabled = running || !select.value;
  setText('#live-bench-start', running ? 'Running…' : 'Start');
  $('#live-bench-stop').hidden = !running;
  $('#live-bench-continue').hidden = !view.canContinue;
  $('#live-bench-copy').hidden = !summary || running;
  const parts = [];
  if (view.error) parts.push(view.error);
  if (running) parts.push(!report ? 'Downloading the exercises…' : report.status === 'checking' ? 'Checking the grader. Nothing is charged yet…' : `Exercise ${Math.min(report.results.length + 1, summary.planned)} of ${summary.planned}: ${report.current}`);
  else if (report?.stoppedBecause) parts.push(report.stoppedBecause);
  if (summary?.graded) parts.push(`Passed first try: ${summary.passedFirstTry} of ${summary.graded} (${summary.firstTryPercent}%). Within two tries: ${summary.passedWithinTwo} (${summary.withinTwoPercent}%).`);
  if (summary) parts.push(`About $${summary.costUsd.toFixed(2)} spent${summary.errors ? `, ${summary.errors} not graded` : ''}.`);
  setText('#live-bench-status', parts.join(' '));
  $('#live-bench-results').replaceChildren(...(report?.results || []).map(row => {
    const item = document.createElement('li'), name = document.createElement('span'), result = document.createElement('span');
    name.textContent = row.id;
    result.textContent = row.error ? `Not graded: ${row.error}` : row.passedAt === 1 ? 'Passed' : row.passedAt === 2 ? 'Passed on second try' : 'Failed';
    result.className = row.error ? '' : row.passedAt ? 'is-pass' : 'is-fail';
    item.append(name, result);
    return item;
  }));
}
async function refreshLiveBench(fillModels = false) {
  clearTimeout(liveBenchTimer);
  try {
    const view = await api('/api/bench/live');
    renderLiveBench(view, fillModels);
    if (view.status === 'running' && $('#benchmark-dialog').open) liveBenchTimer = setTimeout(refreshLiveBench, 2000);
  } catch (error) { setText('#live-bench-status', error.message); }
}
async function startLiveBench(resume = false) {
  $('#live-bench-start').disabled = true;
  $('#live-bench-continue').hidden = true;
  try {
    await api('/api/bench/live', { method: 'POST', body: JSON.stringify({ resume, providerId: $('#live-bench-model').value, limit: Number($('#live-bench-limit').value), maxCostUsd: Number($('#live-bench-cost').value) }) });
    await refreshLiveBench();
  } catch (error) { await refreshLiveBench(); setText('#live-bench-status', error.message); }
}

async function runBenchmark() {
  $('#benchmark-run').disabled = true;
  setVisible('#benchmark-error', false);
  try {
    await api('/api/bench', { method: 'POST', body: '{}' });
    state.benchmark = { status: 'running', report: benchmarkParts(state.benchmark).report };
    renderBenchmark(state.benchmark, true);
    await refresh();
  } catch (error) { errorIn('#benchmark-error', error); $('#benchmark-run').disabled = false; }
}

function renderAbout() {
  const el = $('#about-content');
  if (!el) return;
  const capabilities = Array.isArray(state.capabilities) ? state.capabilities : [];
  const limitations = Array.isArray(state.limitations) ? state.limitations : [];
  const list = (items) => items.map((item) => `<li>${escapeHTML(typeof item === 'string' ? item : pretty(item))}</li>`).join('');
  const nextHtml = `<p class="modal-intro">Version ${escapeHTML(state.version ?? 'unknown')} · Local-first research software</p><section class="about-section"><h3>License &amp; legal notice</h3><ul><li><strong>License:</strong> Dual-licensed under GNU AGPL-3.0 (open source) or Commercial license. Bundles Highlight.js (BSD-3-Clause) and GodMode Display / JetBrains Mono (SIL OFL 1.1).</li><li><strong>No Warranty &amp; User Responsibility:</strong> Experimental research software provided &ldquo;AS IS&rdquo; with no warranty or author liability. You are solely responsible for complying with applicable local laws and the Terms of Service of any third-party AI providers, CLI subscriptions, or websites you access.</li><li><strong>Trademarks:</strong> Third-party names and identifying marks (Anthropic, Claude, OpenAI, ChatGPT, Codex, Google, Gemini, Gemma, xAI, Grok, Meta, Llama, DeepSeek, Alibaba, Qwen, Mistral, Zhipu/Z.ai, GLM, Moonshot, Kimi, MiniMax, NVIDIA, Cohere, Perplexity, GitHub, Copilot, OpenRouter, Venice, Nous, Ollama, Apple) belong to their respective owners and are used solely for nominative model identification; this independent project is not affiliated with or endorsed by them.</li></ul></section><section class="about-section"><h3>Capabilities</h3>${capabilities.length ? `<ul>${list(capabilities)}</ul>` : '<p class="small-copy muted">The runtime has not returned a capability list.</p>'}</section><section class="about-section"><h3>Limitations</h3>${limitations.length ? `<ul>${list(limitations)}</ul>` : '<p class="small-copy muted">The runtime has not returned a limitation list. This is an early build; do not infer production guarantees.</p>'}</section><section class="about-section"><h3>Evidence labels</h3><ul><li>Scripted providers produce deterministic responses for testing the controller.</li><li>Live providers send requests to the configured model service. Availability is reported by the server.</li><li>Benchmark passes report scripted fault checks, not universal recovery or live coding quality.</li></ul></section>`;
  if (el.dataset.lastHtml === nextHtml) return;
  el.dataset.lastHtml = nextHtml;
  el.innerHTML = nextHtml;
}

