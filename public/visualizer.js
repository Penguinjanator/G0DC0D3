/* G0DM0D3 Live Sidecar Visualizer Dock (extracted from model-picker.js) */
/* ── Live Sidecar Visualizer Dock (✦ Visualize) ─────────────────────────────── */
window.G0DVisualizer = (function initG0DVisualizer() {
  let isOpen = false;
  let isExpanded = false;
  let activeTaskId = null;
  let mountedTaskId = null;
  let generating = false;
  let genSeq = 0;
  let genAbort = null;
  let lastMountedUrl = '';
  let lastMountedAt = 0;
  let telemetryTimer = null;
  let pollInterval = null;
  let versionNonce = 0;

  const dockEl = () => $('#visualizer-dock');
  const btnEl = () => $('#visualizer-toggle-btn');

  function ensureShell() {
    const dock = dockEl();
    if (!dock || dock.dataset.vizInit) return dock;
    dock.dataset.vizInit = '1';
    dock.innerHTML = `
      <header class="viz-header">
        <div class="viz-title-wrap">
          <span class="viz-sigil" aria-hidden="true">◈</span>
          <div class="viz-title-copy">
            <h2 class="viz-title">LIVE VISUALIZER</h2>
            <p class="viz-subtitle" id="viz-subtitle">Isolated sidecar telemetry dashboard</p>
          </div>
        </div>
        <div class="viz-actions">
          <span class="viz-status-chip" id="viz-status-chip">Ready</span>
          <button type="button" class="button button-secondary viz-regen-btn" id="viz-regen-btn" title="Adapt and regenerate bespoke visualizer for the current task phase">↻ Adapt</button>
          <button type="button" class="icon-button" id="viz-expand-btn" title="Expand or restore visualizer" aria-label="Expand visualizer" aria-pressed="false">⤢</button>
          <button type="button" class="icon-button" id="viz-close-btn" title="Close visualizer" aria-label="Close visualizer">×</button>
        </div>
      </header>
      <div class="viz-live-strip" id="viz-live-strip" aria-live="polite">
        <span class="viz-metric-pill"><span class="viz-metric-label">State</span><strong id="viz-m-state">—</strong></span>
        <span class="viz-metric-pill"><span class="viz-metric-label">Ops</span><strong id="viz-m-ops">0</strong></span>
        <span class="viz-metric-pill"><span class="viz-metric-label">Files</span><strong id="viz-m-files">0</strong></span>
        <span class="viz-metric-pill viz-metric-last"><span class="viz-metric-label">Latest</span><strong id="viz-m-last">Idle</strong></span>
      </div>
      <div class="viz-stage" id="viz-stage">
        <div class="viz-empty" id="viz-empty">
          <p class="viz-empty-title">Live Agent Visualizer</p>
          <p class="viz-empty-copy">Generates an isolated, live-updating HTML/SVG dashboard tailored to what your agent is doing — without polluting the agent’s context.</p>
          <button type="button" class="button button-primary" id="viz-empty-start">◈ Generate Visualizer</button>
        </div>
        <iframe id="viz-iframe" class="viz-iframe hidden" title="Live agent visualizer" sandbox="allow-scripts" referrerpolicy="no-referrer"></iframe>
      </div>
      <div class="viz-presets" id="viz-presets" role="group" aria-label="Quick visualizer layouts">
        <button type="button" class="viz-preset-chip" data-viz-preset="Show a clean vertical execution timeline with live status indicators and tool durations">Timeline</button>
        <button type="button" class="viz-preset-chip" data-viz-preset="Show touched files, edit frequency, and a dependency/module map">Files &amp; Map</button>
        <button type="button" class="viz-preset-chip" data-viz-preset="Show tool call latency breakdown, pass/fail bars, and throughput telemetry">Latency</button>
        <button type="button" class="viz-preset-chip" data-viz-preset="Show an interactive system architecture diagram reflecting the current task">Architecture</button>
      </div>
      <form class="viz-refine-bar" id="viz-refine-form">
        <input type="text" class="input viz-refine-input" id="viz-refine-input" placeholder="Refine visual (e.g. “show dependency graph + pass/fail bars”)" aria-label="Refine live visualizer">
        <button type="submit" class="button button-secondary" id="viz-refine-submit">Refine</button>
      </form>
    `;

    $('#viz-close-btn')?.addEventListener('click', () => close());
    $('#viz-expand-btn')?.addEventListener('click', () => {
      isExpanded = !isExpanded;
      dock.classList.toggle('is-expanded', isExpanded);
      const eb = $('#viz-expand-btn');
      if (eb) {
        eb.setAttribute('aria-pressed', String(isExpanded));
        eb.textContent = isExpanded ? '⤡' : '⤢';
        eb.title = isExpanded ? 'Restore visualizer panel' : 'Expand visualizer';
        eb.setAttribute('aria-label', isExpanded ? 'Restore visualizer panel' : 'Expand visualizer');
      }
    });
    $('#viz-regen-btn')?.addEventListener('click', () => {
      const tid = activeTaskId || selectedId;
      if (tid) generate(tid, '');
    });
    $('#viz-empty-start')?.addEventListener('click', () => {
      const tid = activeTaskId || selectedId;
      if (tid) generate(tid, '');
      else toast('Start or select a task first to visualize it.');
    });
    $('#viz-refine-form')?.addEventListener('submit', (e) => {
      e.preventDefault();
      const input = $('#viz-refine-input');
      const instr = input?.value?.trim() || '';
      const tid = activeTaskId || selectedId;
      if (!tid) { toast('Select a task first.'); return; }
      generate(tid, instr, input);
    });
    $('#viz-presets')?.addEventListener('click', (e) => {
      const chip = e.target.closest('[data-viz-preset]');
      if (!chip || generating) return;
      const tid = activeTaskId || selectedId;
      if (!tid) { toast('Select a task first.'); return; }
      generate(tid, chip.dataset.vizPreset || '');
    });
    $('#viz-iframe')?.addEventListener('load', () => {
      const iframe = $('#viz-iframe');
      if (iframe?.contentWindow) {
        const activeTheme = document.documentElement.dataset.theme === 'light' ? 'light' : 'dark';
        try { iframe.contentWindow.postMessage({ type: 'g0d:viz', theme: activeTheme }, '*'); } catch {}
      }
      pushTelemetryNow();
    });
    return dock;
  }

  function setStatus(label, busy = false, isError = false) {
    const chip = $('#viz-status-chip');
    if (chip) {
      chip.textContent = label;
      chip.classList.toggle('is-busy', busy);
      chip.classList.toggle('is-error', isError);
    }
    const regen = $('#viz-regen-btn');
    if (regen) regen.disabled = busy;
    const refBtn = $('#viz-refine-submit');
    if (refBtn) refBtn.disabled = busy;
    const refInput = $('#viz-refine-input');
    if (refInput) refInput.disabled = busy;
    $$('#viz-presets .viz-preset-chip').forEach(ch => { ch.disabled = busy; });
    const emptyBtn = $('#viz-empty-start');
    if (emptyBtn) {
      emptyBtn.disabled = busy;
      emptyBtn.textContent = busy ? 'Forging Visualizer…' : '◈ Generate Visualizer';
    }
  }

  function syncButton() {
    const btn = btnEl();
    if (!btn) return;
    btn.classList.toggle('is-open', isOpen);
    btn.setAttribute('aria-pressed', String(isOpen));
  }

  function resetStage() {
    mountedTaskId = null;
    lastMountedUrl = '';
    lastMountedAt = 0;
    const iframe = $('#viz-iframe');
    if (iframe) {
      iframe.classList.add('hidden');
      iframe.removeAttribute('srcdoc');
      iframe.src = 'about:blank';
    }
    $('#viz-empty')?.classList.remove('hidden');
    const sub = $('#viz-subtitle');
    if (sub) sub.textContent = 'Isolated sidecar telemetry dashboard';
  }

  function mountIframe(taskId, vizUrl = null) {
    const iframe = $('#viz-iframe');
    const empty = $('#viz-empty');
    if (!iframe) return;
    versionNonce += 1;
    const base = vizUrl || `/api/tasks/${encodeURIComponent(taskId)}/visualizer`;
    const sep = base.includes('?') ? '&' : '?';
    mountedTaskId = taskId;
    lastMountedUrl = base;
    lastMountedAt = Date.now();
    iframe.removeAttribute('srcdoc');
    iframe.src = `${base}${sep}v=${versionNonce}`;
    iframe.classList.remove('hidden');
    empty?.classList.add('hidden');
  }

  function renderTelemetryStrip(payload) {
    if (!payload || typeof payload !== 'object') return;
    const ops = Object.values(payload.toolCounts || {}).reduce((a, b) => a + Number(b || 0), 0);
    const filesCount = Array.isArray(payload.touchedFiles) ? payload.touchedFiles.length : (Array.isArray(payload.files) ? payload.files.length : 0);
    const recent = Array.isArray(payload.recentEvents) ? payload.recentEvents : [];
    const lastTool = [...recent].reverse().find(ev => ev?.tool);
    const stateText = payload.task?.status || 'active';
    const setEl = (sel, text) => { const el = $(sel); if (el && el.textContent !== text) el.textContent = text; };
    setEl('#viz-m-state', stateText);
    setEl('#viz-m-ops', String(ops));
    setEl('#viz-m-files', String(filesCount));
    setEl('#viz-m-last', lastTool ? `${lastTool.tool}${lastTool.durationMs != null ? ` (${lastTool.durationMs}ms)` : ''}` : (recent.at(-1)?.type || 'Idle'));
    const sub = $('#viz-subtitle');
    if (sub && payload?.task) {
      sub.textContent = `${stateText} · ${ops} ops${payload.metrics ? ' · live metrics' : ''}`;
    }
  }

  async function pushTelemetryNow() {
    if (!isOpen || !activeTaskId) return;
    const tid = activeTaskId;
    try {
      const payload = await api(`/api/tasks/${encodeURIComponent(tid)}/visualizer-telemetry`);
      if (!isOpen || activeTaskId !== tid) return;
      renderTelemetryStrip(payload);
      const iframeNow = $('#viz-iframe');
      if (mountedTaskId === tid && payload && typeof payload === 'object' && iframeNow && !iframeNow.classList.contains('hidden') && iframeNow.contentWindow) {
        const { visualizerUrl: _omitTokenUrl, ...safePayload } = payload;
        const activeTheme = document.documentElement.dataset.theme === 'light' ? 'light' : 'dark';
        iframeNow.contentWindow.postMessage({ ...safePayload, theme: activeTheme, type: 'g0d:viz' }, '*');
      }
    } catch {}
  }

  function scheduleTelemetryPush() {
    if (!isOpen || !activeTaskId) return;
    if (telemetryTimer) return;
    telemetryTimer = setTimeout(() => {
      telemetryTimer = null;
      pushTelemetryNow();
    }, 350);
  }

  async function generate(taskId, instruction = '', refineInputEl = null) {
    if (!taskId) return;
    activeTaskId = taskId;
    if (!isOpen) await open(taskId, { autoGenerate: false });
    if (mountedTaskId && mountedTaskId !== taskId) resetStage();
    genAbort?.abort();
    const ac = new AbortController();
    genAbort = ac;
    const seq = ++genSeq;
    generating = true;
    const savedInstr = instruction;
    if (refineInputEl && savedInstr) refineInputEl.value = '';
    setStatus(instruction ? 'Refining…' : 'Forging…', true, false);
    try {
      const res = await api(`/api/tasks/${encodeURIComponent(taskId)}/visualize`, {
        method: 'POST',
        body: JSON.stringify({ instruction }),
        signal: ac.signal,
      });
      if (seq !== genSeq || !isOpen || activeTaskId !== taskId) return;
      mountIframe(taskId, res?.url || null);
      setStatus(res?.generatedBy && res.generatedBy !== 'deterministic_fallback' ? 'Live · AI' : 'Live', false, false);
    } catch (err) {
      if (err?.name === 'AbortError' || seq !== genSeq) return;
      if (refineInputEl && savedInstr && !refineInputEl.value) refineInputEl.value = savedInstr;
      if (isOpen && activeTaskId === taskId) {
        setStatus('Error', false, true);
        toast(err.message || 'Could not generate visualizer.');
      }
    } finally {
      if (seq === genSeq) {
        generating = false;
        if (genAbort === ac) genAbort = null;
        const regen = $('#viz-regen-btn');
        if (regen) regen.disabled = false;
        const refBtn = $('#viz-refine-submit');
        if (refBtn) refBtn.disabled = false;
        const refInput = $('#viz-refine-input');
        if (refInput) refInput.disabled = false;
        $$('#viz-presets .viz-preset-chip').forEach(ch => { ch.disabled = false; });
        const emptyBtn = $('#viz-empty-start');
        if (emptyBtn) { emptyBtn.disabled = false; emptyBtn.textContent = '◈ Generate Visualizer'; }
      }
    }
  }

  async function open(taskId, { autoGenerate = true, instruction = '' } = {}) {
    const tid = taskId || selectedId;
    if (!tid) {
      toast('Start or select a task to visualize what the agent is doing.');
      return;
    }
    ensureShell();
    closeAllRightDocks({ except: 'visualizer' });

    if (mountedTaskId !== tid) {
      genAbort?.abort();
      genAbort = null;
      genSeq += 1;
      generating = false;
      resetStage();
      setStatus('Ready', false, false);
    }

    activeTaskId = tid;
    isOpen = true;
    dockEl()?.classList.remove('hidden');
    document.body.classList.add('visualizer-open');
    syncButton();

    if (pollInterval) clearInterval(pollInterval);
    pollInterval = setInterval(() => {
      if (isOpen && activeTaskId && selectedData?.task?.id === activeTaskId && ACTIVE.has(selectedData.task.status)) {
        pushTelemetryNow();
      }
    }, 3500);

    if (instruction) {
      await generate(tid, instruction);
      return;
    }

    // Check if a visualizer already exists for this task; if so mount via capability-tokenized URL
    const openGenSeq = genSeq;
    try {
      const tel = await api(`/api/tasks/${encodeURIComponent(tid)}/visualizer-telemetry`);
      if (!isOpen || activeTaskId !== tid) return;
      renderTelemetryStrip(tel);
      if (openGenSeq !== genSeq || generating) return;
      if (tel?.visualizerUrl) {
        mountIframe(tid, tel.visualizerUrl);
        setStatus('Live', false, false);
        return;
      }
    } catch {}

    if (!isOpen || activeTaskId !== tid || openGenSeq !== genSeq || generating) return;
    if (autoGenerate) {
      await generate(tid, '');
    } else {
      resetStage();
      setStatus('Ready', false, false);
    }
  }

  function close() {
    genAbort?.abort();
    genAbort = null;
    genSeq += 1;
    generating = false;
    isOpen = false;
    isExpanded = false;
    activeTaskId = null;
    resetStage();
    const dock = dockEl();
    if (dock) {
      dock.classList.add('hidden');
      dock.classList.remove('is-expanded');
    }
    const eb = $('#viz-expand-btn');
    if (eb) {
      eb.setAttribute('aria-pressed', 'false');
      eb.textContent = '⤢';
      eb.title = 'Expand visualizer';
      eb.setAttribute('aria-label', 'Expand visualizer');
    }
    document.body.classList.remove('visualizer-open');
    if (pollInterval) { clearInterval(pollInterval); pollInterval = null; }
    if (telemetryTimer) { clearTimeout(telemetryTimer); telemetryTimer = null; }
    syncButton();
  }

  function toggle(taskId) {
    if (isOpen && (!taskId || taskId === activeTaskId)) close();
    else open(taskId || selectedId, { autoGenerate: true });
  }

  function onReadyEvent(taskId, delta) {
    if (isOpen && activeTaskId === taskId && !generating) {
      const nextUrl = delta?.url || `/api/tasks/${encodeURIComponent(taskId)}/visualizer`;
      if (mountedTaskId === taskId && lastMountedUrl === nextUrl && Date.now() - lastMountedAt < 2500) {
        scheduleTelemetryPush();
        return;
      }
      mountIframe(taskId, delta?.url || null);
      setStatus('Live', false, false);
    }
  }

  function onTaskChanged(taskId) {
    if (!isOpen) return;
    if (!taskId) { close(); return; }
    if (taskId !== activeTaskId) {
      open(taskId, { autoGenerate: false });
    }
  }

  $('#visualizer-toggle-btn')?.addEventListener('click', () => toggle(selectedId));
  document.addEventListener('click', (event) => {
    const trigger = event.target.closest('[data-open-visualizer]');
    if (!trigger) return;
    event.preventDefault();
    open(selectedId, { autoGenerate: true });
  });
  window.addEventListener('pagehide', close);

  return { open, close, toggle, generate, scheduleTelemetryPush, onReadyEvent, onTaskChanged, isOpen: () => isOpen };
})();
