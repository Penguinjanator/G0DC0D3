'use strict';

(function initG0DLoops() {
  const esc = (s) => String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');

  const req = (url, opts = {}) => {
    if (typeof window.api === 'function') return window.api(url, opts);
    return fetch(url, {
      credentials: 'same-origin',
      headers: { 'content-type': 'application/json', ...(opts.headers || {}) },
      ...opts,
    }).then(async (r) => {
      const data = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(data.error || `HTTP ${r.status}`);
      return data;
    });
  };

  let isOpen = false;
  let activeTab = 'autopilot';
  let overview = null;
  let hardwareInfo = null;
  let hardwareLoading = false;
  let pullingModel = '';
  let startingStack = '';
  let connectingModel = '';
  let loadingGgufPath = '';
  let ggufQuery = '';
  let ggufExpanded = false;
  let dreamLaunchError = '';
  let setupHighlight = false;
  let customLocalUrlDraft = '';
  let hwAutoScanTimer = null;
  let pollTimer = null;

  // Dream composer state
  let selectedPresetId = 'improve_app';
  let localOnly = false;
  let selectedLocalProviderId = '';
  let selectedCloudProviderId = '';
  let dreamGodmode = true;
  let dreamUltraPlinian = false;
  let pace = 'quiet';
  let maxCycles = 12;
  let maxHoursDraft = '6';
  let maxBudgetDraft = '1';
  let goalDraft = '';
  let creatingDream = false;
  let expandedReportId = null;
  const busyActions = new Set();
  let launchTaskId = null;
  let launchMinutes = '30';
  let launchGoal = '';
  let launchDriver = 'default';
  let launchProvider = '';
  let launchMaxTurns = '40';
  let launchError = '';
  let launching = false;
  let steering = null;
  let steeringDraft = '';
  // Keep the existing editors (and their event handlers/drafts) alive across
  // tab changes. Each editor has one DOM owner, never a cloned settings form.
  const editorStorage = document.createElement('div');
  editorStorage.hidden = true;
  document.body.append(editorStorage);
  const scheduleEditor = document.getElementById('loops-schedule-editor');
  const northStarEditor = document.getElementById('northstar-runs-anchor');
  if (scheduleEditor) editorStorage.append(scheduleEditor);
  if (northStarEditor) editorStorage.append(northStarEditor);
  async function runLocked(key, fn) {
    if (busyActions.has(key)) return;
    busyActions.add(key);
    try {
      return await fn();
    } finally {
      busyActions.delete(key);
    }
  }

  // Twin state
  let twinSummaryDraft = null;
  let twinDirectivesDraft = null;
  let twinSuggestions = null;
  let twinBusy = false;

  function rootEl() {
    return document.getElementById('loops-view');
  }

  function syncSidebarNavState() {
    const btn = document.getElementById('loops-sidebar-btn');
    if (btn) btn.classList.toggle('is-active', isOpen);
  }

  function updateSidebarBadge(data) {
    const badge = document.getElementById('loops-edge-badge');
    const btn = document.getElementById('loops-sidebar-btn');
    if (!badge) return;
    const activeCount = Number(data?.activeCount || 0);
    const unreadReports = Number(data?.unreadReports || 0);
    const schedEnabled = Number(data?.schedulesSummary?.enabled || 0);
    if (activeCount > 0) {
      badge.textContent = String(activeCount);
      badge.className = 'loops-nav-badge is-running';
      if (btn) btn.title = `Loops · ${activeCount} running now`;
    } else if (unreadReports > 0) {
      badge.textContent = '☾';
      badge.className = 'loops-nav-badge is-report';
      if (btn) btn.title = `Loops · ${unreadReports} unread Morning Dream Report${unreadReports > 1 ? 's' : ''}`;
    } else if (schedEnabled > 0) {
      badge.textContent = String(schedEnabled);
      badge.className = 'loops-nav-badge';
      if (btn) btn.title = `Loops · ${schedEnabled} scheduled`;
    } else {
      badge.textContent = '';
      badge.className = 'loops-nav-badge hidden';
      if (btn) btn.title = 'Loops — continue, explore, schedule, improve (/loops)';
    }
  }

  let lastHardwareSig = '';
  let hardwareSeq = 0;

  function isUserEditingLoops() {
    const view = rootEl();
    const active = document.activeElement;
    if (!view || !active || !view.contains(active)) return false;
    return active.tagName === 'TEXTAREA'
      || active.tagName === 'SELECT'
      || (active.tagName === 'INPUT' && !['checkbox', 'radio', 'button', 'submit'].includes(active.type));
  }

  function syncHardwareAutoScan() {
    const needsAutoScan = isOpen && activeTab === 'dreams' && localOnly && !(hardwareInfo?.readyLocalProviders?.length > 0);
    if (needsAutoScan && !hwAutoScanTimer) {
      hwAutoScanTimer = setInterval(() => {
        if (!isOpen || activeTab !== 'dreams' || !localOnly || document.hidden) return;
        if (hardwareInfo?.readyLocalProviders?.length > 0) {
          clearInterval(hwAutoScanTimer);
          hwAutoScanTimer = null;
          return;
        }
        void loadHardware(true, '', true);
      }, 4000);
    } else if (!needsAutoScan && hwAutoScanTimer) {
      clearInterval(hwAutoScanTimer);
      hwAutoScanTimer = null;
    }
  }

  async function loadHardware(force = false, customUrl = '', silent = false) {
    if (silent && hardwareLoading) return;
    if (hardwareInfo && !force) { syncHardwareAutoScan(); return; }
    const seq = ++hardwareSeq;
    hardwareLoading = true;
    if (!silent) render();
    try {
      const urlInputFocused = document.activeElement?.id === 'loops-custom-local-url';
      const queryUrl = silent && urlInputFocused
        ? ''
        : String(customUrl || customLocalUrlDraft || '').trim();
      const params = new URLSearchParams();
      if (queryUrl) params.set('baseUrl', queryUrl);
      if (force && !silent) params.set('refresh', '1');
      const query = params.toString();
      const qs = query ? `?${query}` : '';
      const nextHw = await req(`/api/dreams/hardware${qs}`);
      if (seq !== hardwareSeq) return;
      hardwareInfo = nextHw;
      const readyList = hardwareInfo?.readyLocalProviders || [];
      if (!readyList.some(p => p.id === selectedLocalProviderId)) {
        const readyTop = hardwareInfo?.topPick?.providerId;
        const firstReady = readyList[0]?.id;
        selectedLocalProviderId = readyTop || firstReady || '';
      }
      syncHardwareAutoScan();
      const nextSig = JSON.stringify(hardwareInfo);
      if (silent && (nextSig === lastHardwareSig || isUserEditingLoops())) {
        return;
      }
      lastHardwareSig = nextSig;
      render();
    } catch (err) {
      if (seq !== hardwareSeq) return;
      if (!silent) {
        window.toast?.(err.message || 'Could not probe local hardware.');
        render();
      }
    } finally {
      if (seq === hardwareSeq) {
        hardwareLoading = false;
        if (!silent) render();
      }
    }
  }

  let lastOverviewSig = '';
  let refreshSeq = 0;
  async function refresh({ fromPoll = false } = {}) {
    const seq = ++refreshSeq;
    try {
      const nextOverview = await req('/api/loops/overview');
      if (seq !== refreshSeq) return;
      const nextSig = JSON.stringify(nextOverview);
      overview = nextOverview;
      updateSidebarBadge(overview);
      if (isOpen) {
        if (fromPoll && nextSig === lastOverviewSig) return;
        // Never wipe user typing or steal keyboard focus during background 5s poll
        const view = rootEl();
        const active = document.activeElement;
        const isTextInput = active && (active.tagName === 'TEXTAREA' || active.tagName === 'SELECT' || (active.tagName === 'INPUT' && !['checkbox', 'radio', 'button', 'submit'].includes(active.type)));
        const userEditing = Boolean(fromPoll && view && isTextInput && view.contains(active));
        if (!userEditing) {
          lastOverviewSig = nextSig;
          render();
        }
      } else {
        lastOverviewSig = nextSig;
      }
    } catch {
      // Quietly retry on next poll
    }
  }

  function startPolling() {
    stopPolling();
    pollTimer = setInterval(() => {
      if (isOpen && !document.hidden) void refresh({ fromPoll: true });
    }, 5000);
  }

  function stopPolling() {
    if (pollTimer) {
      clearInterval(pollTimer);
      pollTimer = null;
    }
  }

  function open(tabOrOpts = '') {
    const rawTab = typeof tabOrOpts === 'object' && tabOrOpts !== null ? tabOrOpts.tab : tabOrOpts;
    const normalized = rawTab === 'twin' ? 'autopilot' : (rawTab || 'autopilot');
    if (normalized && ['dreams', 'schedules', 'northstar', 'autopilot'].includes(normalized)) {
      activeTab = normalized;
    }
    if (!isOpen) launchTaskId = window.G0DApp?.getSelectedId?.() || 'new';
    window.G0DApp?.preserveChatSelection?.();
    isOpen = true;
    document.body.classList.add('is-loops-view');
    document.body.classList.remove('is-home-view');
    const view = rootEl();
    if (view) view.classList.remove('hidden');
    document.getElementById('welcome')?.classList.add('hidden');
    document.getElementById('task-workspace')?.classList.add('hidden');
    document.getElementById('initial-loading')?.classList.add('hidden');
    syncSidebarNavState();
    render();
    if (rawTab === 'twin') {
      const profile = document.getElementById('loops-twin-profile');
      if (profile) profile.open = true;
    }
    refreshEditor();
    void refresh();
    if (localOnly) void loadHardware();
    startPolling();
  }

  function refreshEditor() {
    if (activeTab === 'schedules') window.G0DSchedules?.refresh?.().catch(e => window.toast?.(e.message));
    if (activeTab === 'northstar') window.G0DNorthStar?.refresh?.().catch(e => window.toast?.(e.message));
  }

  function renderSupervision(selected) {
    const app = window.G0DApp;
    const config = app?.getState();
    const defaults = !selected && app?.getNewChatDefaults();
    const current = app?.getSelectedData()?.task;
    const task = selected && current?.id === selected.id ? current : selected;
    const cap = (task || defaults)?.policy?.maxCalls;
    const useTwin = launchDriver === 'default' ? overview?.autopilotSettings?.defaultUseTwin : launchDriver === 'twin';
    const clean = config?.privacy?.settings?.ephemeralSession || (task || defaults)?.contextMode === 'clean';
    const driver = useTwin && clean ? 'Goal prompter · memory off' : useTwin ? 'Overseer Twin' : 'Goal prompter';
    const id = task ? task.providerId : launchProvider || app?.getNewChatProviders()?.[0];
    const monitoring = config?.overwatch?.settings?.mode;
    const advisor = config?.advisor?.settings?.mode;
    return `<details class="run-disclosure" id="loops-supervision">
      <summary>Driver · ${esc(driver)} · Review · ${esc(supervisionLabel())}</summary>
      ${runFields([
        ['Model', providerById(id)?.label || id || 'Choose a model'],
        cap && ['Call budget', Math.max(0, cap - (task?.calls || 0)) + ' of ' + cap + ' left'],
        ['Overwatch', monitoring || 'Unavailable'],
        ['Advisor', advisor || 'Unavailable'],
        ['Routing', config?.privacy?.settings?.localOnly ? 'Local Only' : config?.privacy?.settings?.privateOnly ? 'Private' : config?.privacy?.settings?.strictZdr ? 'Strict ZDR' : 'Standard'],
      ])}
      <p class="loops-hw-sub">The driver sends follow-ups. The reviewer checks results across chats. Starting a loop grants no extra permissions.</p>
      <button type="button" class="button button-secondary" id="loops-review-settings" data-loops-action="review-settings">Review settings</button>
    </details>`;
  }

  function renderLauncher() {
    const tasks = (window.G0DApp?.getState?.()?.tasks || []).filter(t => !t.crewMember && t.status !== 'cancelled');
    const selected = tasks.find(t => t.id === launchTaskId);
    if (!selected) launchTaskId = 'new';
    const models = orderedCloudProviders();
    const needsModel = !selected && !models.length && !window.G0DApp?.getNewChatProviders?.()?.length;
    const running = overview?.autopilots?.find(a => a.taskId === launchTaskId)?.autopilot?.active || selected?.autopilot?.active;
    return `<section class="loops-card loops-launcher">
      <label class="loops-field"><span>Chat</span><select id="loops-launch-task">
        ${launchTaskId !== 'new' && !selected ? `<option value="${esc(launchTaskId)}" selected>Selected chat</option>` : ''}
        ${tasks.map(t => `<option value="${esc(t.id)}" ${t.id === launchTaskId ? 'selected' : ''}>${esc(t.title || t.objective || t.id)}</option>`).join('')}
        <option value="new" ${launchTaskId === 'new' ? 'selected' : ''}>New chat with a goal…</option>
      </select></label>
      <label class="loops-field"><span>${launchTaskId === 'new' ? 'Goal' : 'Goal / stop milestone (optional)'}</span><textarea id="loops-launch-goal" rows="2" maxlength="1500" placeholder="What should the agent accomplish?">${esc(launchGoal)}</textarea></label>
      ${launchError ? `<p role="alert" id="loops-launch-error" class="loops-error-banner">${esc(launchError)}</p>` : ''}
      <label class="loops-field"><span>Driver</span><select id="loops-launch-driver">
        ${[['default', 'Use my Autopilot default'], ['agent', 'Goal prompter'], ['twin', '◈ Overseer Twin']].map(([v,l]) => `<option value="${v}" ${launchDriver === v ? 'selected' : ''}>${l}</option>`).join('')}
      </select></label>
      ${launchTaskId === 'new' ? `<label class="loops-field"><span>Model</span><select id="loops-launch-provider"><option value="">Auto / default model</option>${models.map(p => `<option value="${esc(p.id)}" ${launchProvider === p.id ? 'selected' : ''}>${esc(p.label || p.id)}</option>`).join('')}</select></label>` : ''}
      ${renderSupervision(selected)}
      ${needsModel ? '<div class="loops-controls-row"><button type="button" class="button button-primary" data-loops-action="open-models-settings">Connect model</button><span class="loops-hw-sub">Connect a model to start Autopilot.</span></div>' :
      `<div class="loops-controls-row"><div class="loops-seg" role="group" aria-label="Start Autopilot for a duration">
        ${[5, 15, 30, 60].map(m => `<button type="button" class="loops-seg-btn" data-loops-start-minutes="${m}" ${launching || running ? 'disabled' : ''}>${m === 60 ? '1h' : `${m}m`}</button>`).join('')}
      </div><span class="loops-hw-sub">${running ? 'Already running — use the controls below.' : 'Click a duration to start.'}</span></div>`}
      <details id="loops-launch-advanced" class="loops-disclosure"><summary>Custom duration &amp; turn cap</summary>
        <div class="loops-controls-row"><label class="loops-inline-num"><span>Minutes</span><input id="loops-launch-minutes" type="number" min="1" max="1440" value="${esc(launchMinutes)}"></label>
        <label class="loops-inline-num"><span>Max turns</span><input id="loops-launch-turns" type="number" min="1" max="200" value="${esc(launchMaxTurns)}"></label>
        <button type="button" class="button button-primary" data-loops-action="start-custom" ${needsModel || launching || running ? 'disabled' : ''}>Start custom window</button></div>
        <p class="loops-hw-sub">Time and turn limits apply alongside the chat’s existing call budget. For a dollar budget, use Explore a goal (Dream).</p>
      </details>
      <details id="loops-twin-profile" class="loops-disclosure"><summary>◈ Overseer Twin profile</summary>${renderTwinTab()}</details>
    </section>`;
  }

  async function startAutopilot(minutes, custom = false) {
    if (launching) return;
    const durationMinutes = Number(minutes);
    const maxTurns = custom ? Number(launchMaxTurns) : Math.min(120, Math.max(12, Math.round(durationMinutes / 3)));
    launchError = '';
    if (!Number.isInteger(durationMinutes) || durationMinutes < 1 || durationMinutes > 1440 || !Number.isInteger(maxTurns) || maxTurns < 1 || maxTurns > 200) {
      launchError = 'Choose 1–1440 minutes and 1–200 turns.'; render(); return;
    }
    if (launchTaskId === 'new' && !launchGoal.trim()) {
      launchError = 'Enter a goal for the new chat.';
      render();
      document.getElementById('loops-launch-goal')?.focus();
      return;
    }
    let taskId = launchTaskId;
    const goal = launchGoal.trim(), driver = launchDriver, provider = launchProvider;
    const useTwin = driver === 'default' ? overview?.autopilotSettings?.defaultUseTwin : driver === 'twin';
    let started = false;
    launching = true;
    render();
    try {
      if (taskId === 'new') {
        const providerIds = provider ? [provider] : window.G0DApp?.getNewChatProviders?.() || [orderedCloudProviders()[0]?.id].filter(Boolean);
        if (!providerIds.length) throw new Error('Connect a model before starting a new chat.');
        const created = await req('/api/conversations', { method: 'POST', body: JSON.stringify({ ...window.G0DApp?.getNewChatDefaults?.(), objective: goal, providerIds }) });
        taskId = created.task.id;
        if (launchTaskId === 'new') launchTaskId = taskId;
        await window.G0DApp?.refresh?.();
      }
      const result = await req(`/api/tasks/${encodeURIComponent(taskId)}/autopilot`, { method: 'POST', body: JSON.stringify({
        durationMinutes, maxTurns, ...(goal ? { milestone: goal } : {}),
        // An existing run can carry its own override. Honor the displayed
        // default when starting a fresh window on that same conversation.
        ...(useTwin !== undefined ? { useTwin } : {}),
      }) });
      if (result.task?.status === 'queued') await req(`/api/tasks/${encodeURIComponent(taskId)}/run`, { method: 'POST', body: '{}' });
      started = true;
      if (launchTaskId === taskId) launchGoal = '';
      window.toast?.(`Autopilot started for ${durationMinutes}m.`);
      await window.G0DApp?.refresh?.();
      await refresh();
    } catch (e) { launchError = e.message || 'Could not start Autopilot.'; }
    finally {
      launching = false; render();
      if (started && isOpen && activeTab === 'autopilot' && launchTaskId === taskId) {
        const row = rootEl()?.querySelector(`[data-loop-run="${CSS.escape(`autopilot:${taskId}`)}"]`);
        row?.scrollIntoView({ block: 'nearest' });
        row?.querySelector('button')?.focus({ preventScroll: true });
      }
    }
  }

  function loopStatus(run) {
    if (run.kind === 'autopilot' && run.status === 'stopped_user' && run.reason === 'Stopped from Loops') return 'Stopped by you';
    return String(run.status).replaceAll('_', ' ');
  }

  function renderRuns() {
    const runs = overview?.runs || [];
    return `<section class="loops-list-section" aria-label="All loop runs"><div class="loops-section-head"><h3>Runs</h3><span class="loops-hw-sub">All workflows, one place</span></div>
      ${!runs.length ? '<p class="loops-empty">Your loops and their results will appear here.</p>' : `<div class="loops-items">${runs.map(r => `<article class="loops-item ${r.active ? 'is-running' : ''}" data-loop-run="${esc(r.kind)}:${esc(r.id)}">
        <div class="loops-item-head"><div><strong>${esc(r.title)}</strong><p class="loops-item-meta">${esc(r.driver)} · ${esc(loopStatus(r))}${r.active && r.expiresAt ? ` · ${esc(window.G0DAutopilot?.formatRemaining?.(r.expiresAt) || '')} left` : ''}</p></div>
          <div class="loops-item-actions">${r.actions.map(a => `<button type="button" class="button button-quiet loops-mini-btn" data-loop-control="${a}" data-loop-kind="${esc(r.kind)}" data-loop-id="${esc(r.id)}">${a === 'resume' && r.kind === 'schedule' ? 'Enable schedule' : a[0].toUpperCase() + a.slice(1)}</button>`).join('')}
          ${r.taskId ? `<button type="button" class="button button-quiet loops-mini-btn" data-loops-open-task="${esc(r.taskId)}">Open chat ↗</button>` : ''}
          ${r.kind === 'autopilot' ? `<button type="button" class="button button-quiet loops-mini-btn" data-loops-ap-config="${esc(r.id)}">Configure</button>` : ''}</div></div>
        ${r.detail && r.detail !== 'armed' ? `<p class="loops-item-meta">${esc(r.detail)}</p>` : ''}<p class="loops-item-meta">${esc(r.progress)}${r.budget ? ` · ${esc(r.budget)}` : ''}</p>
        ${r.reason && !['Paused from Loops', 'Stopped from Loops'].includes(r.reason) ? `<p class="loops-hw-sub">${esc(r.reason)}</p>` : ''}
        ${steering?.id === r.id && steering.kind === r.kind ? `<form id="loops-steer-form"><label class="loops-field"><span>Direction for the next step</span><textarea id="loops-steer-note" maxlength="1000" required>${esc(steeringDraft)}</textarea></label><button type="submit" class="button button-primary loops-mini-btn">Send direction</button></form>` : ''}
      </article>`).join('')}</div>`}</section>`;
  }

  function close({ silent = false } = {}) {
    if (!isOpen) return;
    isOpen = false;
    document.body.classList.remove('is-loops-view');
    const view = rootEl();
    if (view) view.classList.add('hidden');
    syncSidebarNavState();
    stopPolling();
    if (hwAutoScanTimer) { clearInterval(hwAutoScanTimer); hwAutoScanTimer = null; }
    if (!silent) {
      if (typeof window.returnToWorkspaceFromLoops === 'function') {
        window.returnToWorkspaceFromLoops();
      } else {
        document.getElementById('welcome')?.classList.remove('hidden');
      }
    }
  }

  function formatLocalModelDisplay(raw) {
    const s = String(raw || '').trim();
    if (!s) return '';
    const hfMatch = s.match(/models--([^/]+)--([^/]+)(?:\/snapshots\/[^/]+)?$/);
    if (hfMatch) return `${hfMatch[1]}/${hfMatch[2]}`;
    if (s.startsWith('/') || /^[A-Za-z]:\\/.test(s)) {
      const parts = s.split(/[\\/]+/).filter(Boolean);
      return parts[parts.length - 1] || s;
    }
    return s;
  }

  function formatReadyProviderLabel(p) {
    const label = String(p?.label || '').trim();
    const model = formatLocalModelDisplay(p?.model || p?.id || '');
    if (!label) return model || p?.id || 'Local model';
    if (!model || label.toLowerCase().includes(model.toLowerCase())) return label;
    return `${label} (${model})`;
  }

  function renderLocalHardwareCard() {
    if (!localOnly) return '';
    if (hardwareLoading && !hardwareInfo) {
      return `
        <div class="loops-hw-card">
          <div class="loops-hw-head">
            <strong>Probing local GPU &amp; memory…</strong>
            <span class="loops-pill">Local Only · $0</span>
          </div>
        </div>
      `;
    }
    const hw = hardwareInfo?.hardware;
    const recs = hardwareInfo?.recommendations || [];
    const readyProviders = hardwareInfo?.readyLocalProviders || [];
    const stacks = hardwareInfo?.runningStacks || [];
    const installedStacks = hardwareInfo?.installedStacks || {};
    const discoveredModels = hardwareInfo?.discoveredModels || [];
    const topPick = hardwareInfo?.topPick || recs[0] || null;
    const hasRunningStack = stacks.length > 0;
    const hasReadyModel = readyProviders.length > 0;

    const lmStudioRunning = stacks.some(s => s.id === 'lmstudio');
    const ollamaRunning = stacks.some(s => s.id === 'ollama');
    const engine = hardwareInfo?.localEngine || null;
    const ggufModels = engine?.ggufModels || [];
    const directEngineLimitGb = engine?.limits?.maxModelSizeGb;
    if (ggufModels.length <= 6) { ggufQuery = ''; ggufExpanded = false; }
    const engineRepairHtml = engine?.managed && engine.enabled !== false ? `
      <div class="loops-direct-gpu">
        <div class="loops-setup-head">
          <div>
            <strong>${engine.externalOverride ? 'Externally configured llama-server' : 'Managed llama-server'}</strong>
            <p class="loops-hw-sub">${esc(engine.error || (engine.externalOverride ? 'The configured executable takes precedence. The managed installation is unchanged.' : 'Repair reinstalls the Homebrew formula and records a new executable fingerprint. A running model must be unloaded first.'))}</p>
          </div>
          <button type="button" class="button button-quiet loops-mini-btn" data-loops-action="open-models-settings">Connect another local provider</button>
          ${engine.canAutoInstallEngine ? `<button type="button" class="button button-secondary loops-mini-btn" data-loops-action="repair-local-engine" ${engine.running || engine.state === 'installing' || engine.state === 'starting' || loadingGgufPath || busyActions.has('repair-local-engine') ? 'disabled' : ''}>Repair Engine (Homebrew)</button>` : ''}
        </div>
      </div>
    ` : '';

    const renderDiscoveredPicker = (models, buttonVariant = 'button-secondary') => {
      if (!models.length) return '';
      const loadedModels = models.filter(m => m.loaded).slice(0, 3);
      const quickButtons = loadedModels.length > 0 ? `
        <div class="loops-step-actions">
          ${loadedModels.map(m => `
            <button type="button" class="button ${buttonVariant} loops-mini-btn" data-loops-connect-model="${esc(m.model)}" data-loops-connect-url="${esc(m.baseUrl)}" data-loops-connect-stack="${esc(m.stackId)}" data-loops-connect-name="${esc(m.stackName)}" title="${esc(m.model)}" ${connectingModel ? 'disabled' : ''}>
              ${connectingModel === m.model ? 'Connecting…' : `Connect ${esc(formatLocalModelDisplay(m.model))} · Loaded`}
            </button>
          `).join('')}
        </div>
      ` : '';
      const selectRow = `
        <div class="loops-custom-url-row">
          <select id="loops-discovered-select" class="loops-custom-url-input" aria-label="Discovered local server models">
            ${models.map((m, idx) => `<option value="${idx}">${esc(formatLocalModelDisplay(m.model))}${m.loaded ? ' · Loaded' : ''} (${esc(m.stackName)})</option>`).join('')}
          </select>
          <button type="button" class="button ${buttonVariant} loops-mini-btn" data-loops-action="connect-discovered-select" ${connectingModel ? 'disabled' : ''}>${connectingModel ? 'Connecting…' : 'Connect'}</button>
        </div>
      `;
      return `${quickButtons}${selectRow}`;
    };

    const customEndpointScannerHtml = `
      <div class="loops-custom-url-row">
        <input type="text" id="loops-custom-local-url" class="loops-custom-url-input" placeholder="Scan any local or LAN URL (e.g. 127.0.0.1:8080, :8081 MLX, :8000 vLLM)" value="${esc(customLocalUrlDraft)}" aria-label="Custom local or OpenAI-compatible server URL">
        <button type="button" class="button button-secondary loops-mini-btn" data-loops-action="scan-custom-url">Scan URL</button>
      </div>
    `;

    const directGpuSectionHtml = engine?.enabled === false ? `
      <div class="loops-drawer-section">
        <div class="loops-drawer-head">
          <div>
            <strong>Direct Local GPU (GGUF)</strong>
            <p class="loops-hw-sub">Disabled — built-in GGUF scanning and loading are off.</p>
          </div>
          <button type="button" class="button button-quiet loops-mini-btn" data-loops-action="toggle-local-engine">Enable</button>
        </div>
      </div>
    ` : (ggufModels.length > 0 || engine?.running || engine?.ggufScanPartial) ? `
      <div class="loops-drawer-section">
        <div class="loops-drawer-head">
          <div>
            <strong>Direct Local GPU (GGUF)</strong>
            <p class="loops-hw-sub">${ggufModels.length} GGUF file${ggufModels.length === 1 ? '' : 's'} found · ${esc(directEngineLimitGb ?? 'bounded')} GB limit</p>
          </div>
          <div class="loops-step-actions">
            ${engine?.running ? '<button type="button" class="button button-quiet loops-mini-btn" data-loops-action="stop-local-engine">Unload GPU</button>' : ''}
            <button type="button" class="button button-quiet loops-mini-btn" data-loops-action="toggle-local-engine">Disable</button>
          </div>
        </div>
        ${engine?.ggufScanPartial ? '<p class="loops-hw-sub" role="status">Partial scan. Check folder access or move models into a smaller, shallower folder and rescan.</p>' : ''}
        ${ggufModels.length > 6 ? `
          <div class="loops-custom-url-row">
            <input type="search" id="loops-gguf-search" class="loops-custom-url-input" value="${esc(ggufQuery)}" placeholder="Find a GGUF model" aria-label="Search local GGUF models" aria-controls="loops-gguf-list">
            <button id="loops-gguf-toggle" type="button" class="button button-quiet loops-mini-btn" aria-controls="loops-gguf-list" aria-expanded="${ggufExpanded}">${ggufExpanded ? 'Show fewer' : 'Show all'}</button>
          </div>` : ''}
        <div class="loops-gguf-list" id="loops-gguf-list">${renderGgufRows(engine, loadingGgufPath, esc, ggufQuery, ggufExpanded)}</div>
      </div>
    ` : '';

    const recsGridHtml = `
      <div class="loops-rec-grid">
        ${recs.map((m) => `
          <div class="loops-rec-item ${m.topPick ? 'is-top-pick' : ''}">
            <div class="loops-rec-top">
              <strong class="loops-rec-name">${window.G0DModelIcons ? window.G0DModelIcons.svg(m.ollamaTag || m.id || m.label, { size: 14 }) : ''}<span>${esc(m.label)}</span></strong>
              <span class="loops-rec-size">${esc(m.sizeGb)} GB</span>
            </div>
            <div class="loops-rec-badges">
              ${m.topPick ? '<span class="loops-pill is-gold">★ Top Pick</span>' : ''}
              ${m.ready ? `<span class="loops-pill is-ok">Ready${m.installedStack ? ` · ${esc(m.installedStack)}` : ''}</span>` : ''}
            </div>
            <p class="loops-rec-why">${esc(m.why)}</p>
            <div class="loops-rec-foot">
              ${m.ready && m.providerId
                ? `<button type="button" class="button button-quiet loops-mini-btn" data-loops-select-provider="${esc(m.providerId)}">${selectedLocalProviderId === m.providerId ? '✓ Selected' : 'Use Model'}</button>`
                : m.canApprovePull
                  ? `<button type="button" class="button button-primary loops-mini-btn" data-loops-approve-pull="${esc(m.ollamaTag)}" ${pullingModel ? 'disabled' : ''}>${pullingModel === m.ollamaTag ? 'Pulling via Ollama…' : `Approve &amp; Load (${esc(m.sizeGb)} GB)`}</button>`
                  : `<div class="loops-rec-cmd-row"><code class="loops-rec-cmd">${esc(m.launchHint)}</code><button type="button" class="button button-quiet loops-mini-btn" data-loops-copy="ollama pull ${esc(m.ollamaTag)}">Copy</button></div>`
              }
            </div>
          </div>
        `).join('')}
      </div>
    `;

    const guidedSetupHtml = !hasReadyModel ? `
      <div class="loops-setup-guide ${setupHighlight ? 'is-highlighted' : ''}" id="loops-local-setup">
        <div class="loops-setup-head">
          <div>
            <strong>Connect a local model</strong>
            <p class="loops-hw-sub">Auto-detects Ollama, LM Studio, MLX, llama.cpp, vLLM, SGLang, Jan, or any OpenAI-compatible URL.</p>
          </div>
          <button type="button" class="button button-quiet loops-mini-btn" data-loops-action="switch-hybrid">Use Hybrid Cloud</button>
        </div>
        <ol class="loops-setup-steps">
          <li class="loops-setup-step ${hasRunningStack ? 'is-done' : 'is-active'}">
            <span class="loops-step-num" aria-hidden="true">${hasRunningStack ? '✓' : '1'}</span>
            <div class="loops-step-body">
              <div class="loops-step-title">
                <strong>${hasRunningStack ? `Local server detected (${stacks.map(s => esc(s.name)).join(', ')})` : 'Start any local server or scan a URL'}</strong>
              </div>
              ${!hasRunningStack ? `
                <p class="loops-step-desc">
                  Run <strong>MLX</strong>, <strong>llama.cpp</strong>, <strong>vLLM</strong>, <strong>Ollama</strong>, or <strong>LM Studio</strong> — or scan a custom URL below.
                </p>
                <div class="loops-step-actions">
                  ${installedStacks.lmStudioInstalled
                    ? `<button type="button" class="button button-primary loops-mini-btn" data-loops-start-stack="lmstudio" ${startingStack ? 'disabled' : ''}>${startingStack === 'lmstudio' ? 'Starting LM Studio…' : (installedStacks.lmsCliInstalled ? '▶ Start LM Studio Server' : 'Open LM Studio')}</button>`
                    : ''}
                  ${installedStacks.ollamaInstalled
                    ? `<button type="button" class="button ${installedStacks.lmStudioInstalled ? 'button-secondary' : 'button-primary'} loops-mini-btn" data-loops-start-stack="ollama" ${startingStack ? 'disabled' : ''}>${startingStack === 'ollama' ? 'Starting Ollama…' : '▶ Start Ollama'}</button>`
                    : ''}
                  <button type="button" class="button button-quiet loops-mini-btn" data-loops-action="refresh-hw">Rescan</button>
                  <button type="button" class="button button-quiet loops-mini-btn" data-loops-action="open-local-settings">Settings…</button>
                </div>
                ${customEndpointScannerHtml}
              ` : ''}
            </div>
          </li>
          <li class="loops-setup-step ${hasRunningStack ? 'is-active' : 'is-pending'}">
            <span class="loops-step-num" aria-hidden="true">2</span>
            <div class="loops-step-body">
              <div class="loops-step-title">
                <strong>${discoveredModels.length > 0 ? 'Pick a discovered model' : 'Load or point to a model'}</strong>
              </div>
              ${discoveredModels.length > 0 ? `
                <p class="loops-step-desc">Found ${discoveredModels.length} model${discoveredModels.length === 1 ? '' : 's'} on your local server${stacks.length > 1 ? 's' : ''}:</p>
                ${renderDiscoveredPicker(discoveredModels, 'button-primary')}
              ` : lmStudioRunning && !ollamaRunning ? `
                <p class="loops-step-desc">LM Studio’s server is running on port <code>1234</code>, but no model is loaded yet.</p>
                <div class="loops-step-actions">
                  <button type="button" class="button button-secondary loops-mini-btn" data-loops-action="refresh-hw">Check Loaded Models</button>
                  <button type="button" class="button button-quiet loops-mini-btn" data-loops-action="open-local-settings">Settings…</button>
                </div>
              ` : hasRunningStack && topPick?.canApprovePull ? `
                <p class="loops-step-desc">Pull a recommended model via Ollama:</p>
                <div class="loops-step-actions">
                  <button type="button" class="button button-primary loops-mini-btn" data-loops-approve-pull="${esc(topPick.ollamaTag)}" ${pullingModel ? 'disabled' : ''}>
                    ${pullingModel === topPick.ollamaTag ? `Pulling ${esc(topPick.label)}…` : `Approve &amp; Load ${esc(topPick.label)} (${esc(topPick.sizeGb)} GB)`}
                  </button>
                </div>
              ` : `
                <p class="loops-step-desc">Once any local server is running, its models appear here — or configure an endpoint in Settings.</p>
                <div class="loops-step-actions">
                  <button type="button" class="button button-quiet loops-mini-btn" data-loops-action="open-local-settings">Open Local Models in Settings</button>
                </div>
              `}
            </div>
          </li>
        </ol>
      </div>
    ` : '';

    const moreHintParts = [];
    if (discoveredModels.length > 0) moreHintParts.push(`${discoveredModels.length} on server`);
    if (ggufModels.length > 0) moreHintParts.push(`${ggufModels.length} GGUF`);
    moreHintParts.push('Custom URL');
    const moreSummaryHint = moreHintParts.join(' · ');

    return `
      <div class="loops-hw-card">
        <div class="loops-hw-head">
          <div>
            <strong>${esc(hw?.gpuName || 'Local Hardware')}</strong>
            <p class="loops-hw-sub">
              ${hw ? `${esc(hw.totalRamGb)} GB RAM · ~${esc(hw.usableMemoryGb)} GB budget${hw.freeDiskGb != null ? ` · ${esc(hw.freeDiskGb)} GB free` : ''}${hw.supportsCaffeinate ? ' · Anti-Sleep' : ''}` : 'Local compute only — $0 cloud spend.'}
            </p>
          </div>
          <div class="loops-hw-badges">
            ${hasReadyModel ? '<span class="loops-pill is-ok">✓ Local Ready</span>' : '<span class="loops-pill is-accent">$0 Local Only</span>'}
            <button type="button" class="button button-quiet loops-mini-btn" data-loops-action="refresh-hw">Rescan</button>
          </div>
        </div>

        ${engineRepairHtml}
        ${hasReadyModel ? `
          <label class="loops-field">
            <span>Active Local Model</span>
            <select id="loops-local-provider-select">
              ${readyProviders.map(p => `<option value="${esc(p.id)}" ${p.id === selectedLocalProviderId ? 'selected' : ''}>${esc(formatReadyProviderLabel(p))}</option>`).join('')}
            </select>
          </label>

          <details class="loops-more-models">
            <summary>
              <span>Add or switch local model</span>
              <span class="loops-hw-sub">${esc(moreSummaryHint)}</span>
            </summary>
            <div class="loops-more-body">
              ${discoveredModels.length > 0 ? `
                <div class="loops-drawer-section">
                  <div class="loops-drawer-head">
                    <div>
                      <strong>Running Local Server${stacks.length > 1 ? 's' : ''}</strong>
                      <p class="loops-hw-sub">${discoveredModels.length} additional model${discoveredModels.length === 1 ? '' : 's'} available on ${stacks.map(s => esc(s.name)).join(', ') || 'local endpoints'}</p>
                    </div>
                  </div>
                  ${renderDiscoveredPicker(discoveredModels, 'button-secondary')}
                </div>
              ` : ''}
              ${directGpuSectionHtml}
              <div class="loops-drawer-section">
                <div class="loops-drawer-head">
                  <div>
                    <strong>Scan Custom Endpoint</strong>
                    <p class="loops-hw-sub">Point to any local or LAN OpenAI-compatible server (MLX, llama.cpp, vLLM, SGLang, Ollama, LM Studio).</p>
                  </div>
                </div>
                ${customEndpointScannerHtml}
              </div>
              <details class="loops-rec-disclosure">
                <summary>Suggested models for your hardware</summary>
                ${recsGridHtml}
              </details>
            </div>
          </details>
        ` : `
          ${directGpuSectionHtml}
          ${guidedSetupHtml}
          ${recsGridHtml}
        `}
      </div>
    `;
  }

  function orderedCloudProviders() {
    if (typeof window.getOrderedChatModels === 'function') {
      return window.getOrderedChatModels({ includeCatalog: false });
    }
    const raw = typeof liveProviders === 'function' ? liveProviders() : (typeof state !== 'undefined' && Array.isArray(state?.providers) ? state.providers : []);
    return raw.filter(p => p && p.kind !== 'scripted' && p.available !== false);
  }

  function renderCloudModelRow() {
    if (localOnly) return '';
    const live = orderedCloudProviders();
    if (selectedCloudProviderId && !live.some(p => p.id === selectedCloudProviderId)) {
      selectedCloudProviderId = '';
    }
    const defaultTop = live[0];
    const autoLabel = defaultTop
      ? `Default (${defaultTop.label || defaultTop.id})`
      : 'Default model';
    return `
      <label class="loops-field">
        <span>Dreamer Model</span>
        <select id="loops-cloud-provider-select">
          <option value="" ${!selectedCloudProviderId ? 'selected' : ''}>${esc(autoLabel)}</option>
          ${live.map(p => `<option value="${esc(p.id)}" ${p.id === selectedCloudProviderId ? 'selected' : ''}>${esc(p.label || p.id)}</option>`).join('')}
        </select>
      </label>
    `;
  }

  function renderDreamsTab() {
    const presets = overview?.presets || [];
    const dreams = overview?.dreams || [];
    const activePreset = presets.find(p => p.id === selectedPresetId) || presets[0];

    return `
      <section class="loops-card loops-dream-launcher">
        <div class="loops-card-head">
          <div>
            <h3>☾ Explore a goal</h3>
            <p>Dream runs explore in fresh cycles, with a time limit, spending limit, and a report of what they found.</p>
          </div>
          <label class="loops-toggle-pill ${localOnly ? 'is-on' : ''}">
            <input type="checkbox" id="loops-local-only" ${localOnly ? 'checked' : ''}>
            <span>Local Only ($0)</span>
          </label>
        </div>

        <div class="loops-preset-row" role="group" aria-label="Dream presets">
          ${presets.map(p => `
            <button type="button" class="loops-preset-btn ${p.id === selectedPresetId ? 'is-selected' : ''}" data-loops-preset="${esc(p.id)}" aria-pressed="${p.id === selectedPresetId ? 'true' : 'false'}" title="${esc(p.description || '')}">
              <span aria-hidden="true">${esc(p.icon)}</span>
              <span>${esc(p.label)}</span>
            </button>
          `).join('')}
        </div>
        ${activePreset?.description ? `<p class="loops-preset-desc">${esc(activePreset.description)}</p>` : ''}

        <label class="loops-field">
          <span>What should GODMODƎ chase while you sleep?</span>
          <textarea id="loops-dream-goal" rows="2" placeholder="${esc(activePreset?.defaultGoal || 'Describe the hill to climb, bug class to hunt, or research direction…')}">${esc(goalDraft)}</textarea>
        </label>

        ${renderLocalHardwareCard()}
        ${renderCloudModelRow()}

        ${dreamLaunchError ? `
          <div class="loops-error-banner" role="alert">
            <span>${esc(dreamLaunchError)}</span>
            <div class="loops-step-actions">
              ${localOnly
                ? '<button type="button" class="button button-secondary loops-mini-btn" data-loops-action="switch-hybrid">Use Hybrid Cloud</button>'
                : '<button type="button" class="button button-primary loops-mini-btn" data-loops-action="open-models-settings">Connect a Model</button><button type="button" class="button button-secondary loops-mini-btn" data-loops-action="enable-local-only">Set up Local Only ($0)</button>'}
              <button type="button" class="button button-quiet loops-mini-btn" data-loops-action="dismiss-dream-error">Dismiss</button>
            </div>
          </div>
        ` : ''}

        <div class="loops-controls-row">
          <div class="loops-control-group">
            <span class="loops-control-label">Pace</span>
            <div class="loops-seg" role="group" aria-label="Dream pace">
              <button type="button" class="loops-seg-btn ${pace === 'quiet' ? 'is-active' : ''}" data-loops-pace="quiet" aria-pressed="${pace === 'quiet' ? 'true' : 'false'}">Quiet</button>
              <button type="button" class="loops-seg-btn ${pace === 'full_send' ? 'is-active' : ''}" data-loops-pace="full_send" aria-pressed="${pace === 'full_send' ? 'true' : 'false'}">Full Send</button>
            </div>
          </div>
          <div class="loops-control-group">
            <span class="loops-control-label">Cycles</span>
            <div class="loops-seg" role="group" aria-label="Max cycles">
              ${[6, 12, 24].map(n => `<button type="button" class="loops-seg-btn ${maxCycles === n ? 'is-active' : ''}" data-loops-cycles="${n}" aria-pressed="${maxCycles === n ? 'true' : 'false'}">${n}</button>`).join('')}
            </div>
          </div>
          <label class="loops-inline-num">
            <span class="loops-control-label">Max hrs</span>
            <input type="number" id="loops-dream-hours" min="0.25" max="24" step="0.5" value="${esc(maxHoursDraft)}" aria-label="Max Dream hours">
          </label>
          ${!localOnly ? `<label class="loops-inline-num"><span class="loops-control-label">Max USD</span><input type="number" id="loops-dream-budget" min="0.1" max="50" step="0.5" value="${esc(maxBudgetDraft)}" aria-label="Max Dream budget in USD"></label>` : ''}
          <label class="loops-toggle-pill ${dreamGodmode ? 'is-on' : ''}" title="Adaptive recovery &amp; automatic model failover if a cycle hits rate limits, errors, or refusals">
            <input type="checkbox" id="loops-dream-godmode" ${dreamGodmode ? 'checked' : ''}>
            <span class="wordmark" role="img" aria-label="GodMode">GODMODƎ</span>
          </label>
          ${!localOnly ? `<label class="loops-toggle-pill ${dreamUltraPlinian ? 'is-on' : ''}" title="Let Smart Router pick a model for each cycle">
            <input type="checkbox" id="loops-dream-ultraplinian" ${dreamUltraPlinian ? 'checked' : ''}>
            <span>Smart Router</span>
          </label>` : ''}
          <button type="button" class="button button-primary loops-start-btn" id="loops-start-dream-btn" ${creatingDream ? 'disabled' : ''}>
            ${creatingDream ? 'Starting…' : '☾ Start Dreaming'}
          </button>
        </div>
      </section>

      <details id="loops-dream-reports" class="loops-list-section loops-disclosure">
        <summary>Dream reports &amp; history (${dreams.length})${overview?.unreadReports ? ` · ${overview.unreadReports} unread` : ''}</summary>
        <div class="loops-section-head">
          <h4>Dreams (${dreams.length})</h4>
          ${overview?.dreamSummary?.caffeinateActive ? '<span class="loops-pill is-ok">◉ Anti-sleep active</span>' : ''}
        </div>
        ${dreams.length === 0 ? `
          <div class="loops-empty">No Dreams yet. Pick a preset above and click <strong>☾ Start Dreaming</strong> before bed.</div>
        ` : `
          <div class="loops-items">
            ${dreams.map(d => `
              <article class="loops-item ${d.status === 'running' ? 'is-running' : ''}">
                <div class="loops-item-head">
                  <div>
                    <div class="loops-item-title-row">
                      <strong>${esc(d.title)}</strong>
                      <span class="loops-pill is-status-${esc(d.status)}">${esc(d.status)}</span>
                      <span class="loops-pill">${d.localOnly ? '$0 Local' : 'Hybrid'}</span>
                      <span class="loops-pill">${d.pace === 'full_send' ? 'Full Send' : 'Quiet'}</span>
                      ${d.godmode === false ? '<span class="loops-pill">Single Model</span>' : ''}
                      ${d.ultraplinian ? '<span class="loops-pill is-accent">Smart Router</span>' : ''}
                      ${d.unreadReport ? '<span class="loops-pill is-gold">☾ Morning Report</span>' : ''}
                    </div>
                    <p class="loops-item-meta">Cycle ${esc(d.currentCycle)} / ${esc(d.maxCycles)} · Effort: ${esc(d.effort)}${d.pauseReason ? ` · ${esc(d.pauseReason)}` : ''}</p>
                  </div>
                  <div class="loops-item-actions">
                    ${d.status === 'running'
                      ? `<button type="button" class="button button-quiet loops-mini-btn" data-dream-pause="${esc(d.id)}">Pause</button>`
                      : (d.status !== 'completed'
                        ? `<button type="button" class="button button-quiet loops-mini-btn" data-dream-resume="${esc(d.id)}">Resume</button>`
                        : '')
                    }
                    ${d.morningReport ? `<button type="button" class="button button-quiet loops-mini-btn" data-dream-report="${esc(d.id)}">${expandedReportId === d.id ? 'Hide Report' : 'Morning Report'}</button>` : ''}
                    ${d.lastTaskId ? `<button type="button" class="button button-quiet loops-mini-btn" data-loops-open-task="${esc(d.lastTaskId)}">Open Thread</button>` : ''}
                    <button type="button" class="button button-quiet loops-mini-btn" data-dream-delete="${esc(d.id)}">Delete</button>
                  </div>
                </div>
                ${expandedReportId === d.id && d.morningReport ? `
                  <pre class="loops-report-pre">${esc(d.morningReport)}</pre>
                ` : ''}
              </article>
            `).join('')}
          </div>
        `}
      </details>
    `;
  }

  function renderSchedulesTab() {
    return '<section class="loops-workflow-editor"><h3>Run on a schedule</h3><p class="loops-hw-sub">Recurring tasks or a one-time run. Schedules run while the app is open.</p><div id="loops-schedule-mount"></div></section>';
  }

  function renderNorthStarTab() {
    return '<section class="loops-workflow-editor"><h3>Improve a measurable result</h3><p class="loops-hw-sub">North Star keeps improvements that pass your evaluator and rolls back the rest. Checkpoints and experiment history stay with each run.</p><div id="loops-northstar-mount"></div></section>';
  }

  function renderTwinTab() {
    const twin = overview?.twin || { profile: {} };
    const profile = twin.profile || {};
    const directivesText = (profile.styleDirectives || []).join('\n');
    return `
      <section class="loops-card">
        <div class="loops-card-head">
          <div>
            <h3>◈ Overseer Twin (Prompting Persona)</h3>
            <p>100% local voice &amp; engineering-standards profile learned from your chat history. Powers <strong>Conversation Autopilot</strong> whenever Twin prompting is enabled, and previews in-voice next prompts below.</p>
          </div>
          <span class="loops-pill ${window.G0DAutopilot?.hasReadyTwinProfile?.(twin) ? 'is-ok' : ''}">${window.G0DAutopilot?.hasReadyTwinProfile?.(twin) ? 'persona ready' : 'not synthesized'}</span>
        </div>

        <div class="loops-controls-row">
          <button type="button" class="button loops-outline-btn loops-mini-btn" data-loops-action="twin-synthesize" ${twinBusy ? 'disabled' : ''}>
            ${twinBusy ? 'Analyzing…' : '✦ Synthesize My Style'}
          </button>
          <span class="loops-pill">Samples: ${esc(profile.sampleCount || 0)}</span>
          <span class="loops-pill">Effort: ${esc(profile.preferredEffort || 'medium')}</span>
          ${(profile.favoriteCommands || []).map(c => `<span class="loops-pill">${esc(c)}</span>`).join('')}
        </div>

        <label class="loops-field">
          <span>Synthesized Persona Summary (editable)</span>
          <textarea id="loops-twin-summary" rows="2">${esc(twinSummaryDraft ?? profile.personaSummary ?? '')}</textarea>
        </label>

        <label class="loops-field">
          <span>Style Directives (one per line)</span>
          <textarea id="loops-twin-directives" rows="4">${esc(twinDirectivesDraft ?? directivesText)}</textarea>
        </label>

        <div class="loops-controls-row">
          <button type="button" class="button button-primary loops-mini-btn" data-loops-action="twin-save">Save Profile</button>
          <button type="button" class="button button-quiet loops-mini-btn" data-loops-action="twin-suggest">Preview Next-Prompt Suggestions</button>
        </div>

        ${twinSuggestions ? `
          <div class="loops-twin-suggestions">
            <strong>In-voice next prompts for "${esc(twinSuggestions.taskTitle)}":</strong>
            ${(twinSuggestions.suggestions || []).map((s, idx) => `
              <div class="loops-twin-sug-item">
                <div>
                  <span class="loops-pill">${esc(s.label)}</span>
                  <p>${esc(s.prompt)}</p>
                </div>
                <button type="button" class="button button-quiet loops-mini-btn" data-twin-copy="${idx}">Copy</button>
              </div>
            `).join('')}
          </div>
        ` : ''}
      </section>
    `;
  }

  function render() {
    const view = rootEl();
    if (!view || !isOpen) return;

    const activeCount = Number(overview?.activeCount || 0);
    const hasScheduled = overview?.schedules?.some(j => j.enabled);

    // Preserve active textarea draft, scrollTop, open disclosures, and focused control across re-renders
    const existingGoal = document.getElementById('loops-dream-goal');
    if (existingGoal) goalDraft = existingGoal.value;
    const prevViewScroll = view.scrollTop || 0;
    const prevBodyScroll = view.querySelector('.loops-body')?.scrollTop || 0;
    const prevReportScroll = view.querySelector('.loops-report-pre')?.scrollTop || 0;
    const prevMoreModelsOpen = Boolean(view.querySelector('.loops-more-models')?.open);
    const prevRecsOpen = Boolean(view.querySelector('.loops-rec-disclosure')?.open);
    let restoreFocusSelector = '';
    const activeEl = document.activeElement;
    if (activeEl && view.contains(activeEl)) {
      if (activeEl.id) restoreFocusSelector = `#${CSS.escape(activeEl.id)}`;
      else if (activeEl.dataset?.loopControl) restoreFocusSelector = `[data-loop-kind="${CSS.escape(activeEl.dataset.loopKind)}"][data-loop-id="${CSS.escape(activeEl.dataset.loopId)}"]`;
      else if (activeEl.dataset?.loopsTab) restoreFocusSelector = `[data-loops-tab="${CSS.escape(activeEl.dataset.loopsTab)}"]`;
      else if (activeEl.dataset?.loopsPreset) restoreFocusSelector = `[data-loops-preset="${CSS.escape(activeEl.dataset.loopsPreset)}"]`;
      else if (activeEl.dataset?.loopsPace) restoreFocusSelector = `[data-loops-pace="${CSS.escape(activeEl.dataset.loopsPace)}"]`;
      else if (activeEl.dataset?.loopsCycles) restoreFocusSelector = `[data-loops-cycles="${CSS.escape(activeEl.dataset.loopsCycles)}"]`;
      else if (activeEl.dataset?.dreamPause) restoreFocusSelector = `[data-dream-pause="${CSS.escape(activeEl.dataset.dreamPause)}"], [data-dream-resume="${CSS.escape(activeEl.dataset.dreamPause)}"]`;
      else if (activeEl.dataset?.dreamResume) restoreFocusSelector = `[data-dream-resume="${CSS.escape(activeEl.dataset.dreamResume)}"], [data-dream-pause="${CSS.escape(activeEl.dataset.dreamResume)}"]`;
      else if (activeEl.dataset?.dreamReport) restoreFocusSelector = `[data-dream-report="${CSS.escape(activeEl.dataset.dreamReport)}"]`;
    }

    const openDisclosures = [...view.querySelectorAll('details[id][open]')].map(el => el.id);
    if (scheduleEditor) editorStorage.append(scheduleEditor);
    if (northStarEditor) editorStorage.append(northStarEditor);
    view.innerHTML = `
      <div class="loops-shell">
        <header class="loops-header">
          <div>
            <h2>∞ Loops</h2>
            <p class="loops-sub">${activeCount > 0 ? `${activeCount} active right now` : 'Give your agent time, a goal, and a clear stopping point.'}</p>
          </div>
          <div class="loops-header-actions">
            ${activeCount > 0 || hasScheduled ? '<button type="button" class="button button-quiet loops-kill-btn" data-loops-action="pause-all">Pause all loops</button>' : ''}
            <button type="button" class="button button-quiet" data-loops-action="close-loops">← Back to Chat</button>
          </div>
        </header>

        <nav class="loops-tabs" role="tablist" aria-label="Loop workflow">
          ${[['autopilot', '∞ Continue working'], ['dreams', '☾ Explore a goal'], ['schedules', 'Run on a schedule'], ['northstar', '★ Improve a metric']].map(([id,label]) => `<button type="button" role="tab" id="loops-tab-${id}" aria-controls="loops-tabpanel" aria-selected="${activeTab === id}" tabindex="${activeTab === id ? '0' : '-1'}" class="loops-tab ${activeTab === id ? 'is-active' : ''}" data-loops-tab="${id}">${label}</button>`).join('')}
        </nav>

        <div class="loops-body" id="loops-tabpanel" role="tabpanel" aria-labelledby="loops-tab-${esc(activeTab)}">
          ${activeTab === 'dreams' ? renderDreamsTab() : ''}
          ${activeTab === 'schedules' ? renderSchedulesTab() : ''}
          ${activeTab === 'northstar' ? renderNorthStarTab() : ''}
          ${activeTab === 'autopilot' ? renderLauncher() : ''}
        </div>
        ${renderRuns()}
      </div>
    `;
    if (activeTab === 'schedules' && scheduleEditor) view.querySelector('#loops-schedule-mount')?.append(scheduleEditor);
    if (activeTab === 'northstar' && northStarEditor) view.querySelector('#loops-northstar-mount')?.append(northStarEditor);
    if (launching) view.querySelectorAll('.loops-launcher input, .loops-launcher select, .loops-launcher textarea').forEach(el => { el.disabled = true; });
    for (const id of openDisclosures) { const el = document.getElementById(id); if (el) el.open = true; }
    if (prevViewScroll > 0) view.scrollTop = prevViewScroll;
    const newBody = view.querySelector('.loops-body');
    if (newBody && prevBodyScroll > 0) newBody.scrollTop = prevBodyScroll;
    const newReport = view.querySelector('.loops-report-pre');
    if (newReport && prevReportScroll > 0) newReport.scrollTop = prevReportScroll;
    if (prevMoreModelsOpen) {
      const moreEl = view.querySelector('.loops-more-models');
      if (moreEl) moreEl.open = true;
    }
    if (prevRecsOpen) {
      const recEl = view.querySelector('.loops-rec-disclosure');
      if (recEl) recEl.open = true;
    }
    if (restoreFocusSelector) {
      view.querySelector(restoreFocusSelector)?.focus({ preventScroll: true });
    }
  }

  document.addEventListener('keydown', (event) => {
    const view = rootEl();
    if (!view || !isOpen || !view.contains(event.target)) return;
    const tab = event.target.closest?.('.loops-tab[role="tab"]');
    if (!tab) return;
    const tabs = [...view.querySelectorAll('.loops-tab[role="tab"]')];
    const idx = tabs.indexOf(tab);
    if (idx < 0) return;
    let nextIdx = -1;
    if (event.key === 'ArrowRight') nextIdx = (idx + 1) % tabs.length;
    else if (event.key === 'ArrowLeft') nextIdx = (idx - 1 + tabs.length) % tabs.length;
    else if (event.key === 'Home') nextIdx = 0;
    else if (event.key === 'End') nextIdx = tabs.length - 1;
    if (nextIdx >= 0) {
      event.preventDefault();
      const nextTab = tabs[nextIdx];
      launchError = '';
      activeTab = nextTab.dataset.loopsTab || activeTab;
      syncHardwareAutoScan();
      render();
      refreshEditor();
      view.querySelector(`[data-loops-tab="${CSS.escape(activeTab)}"]`)?.focus();
    }
  });

  document.addEventListener('change', (event) => {
    const view = rootEl();
    if (!view || !view.contains(event.target)) return;
    if (event.target.id === 'loops-launch-task') {
      launchTaskId = event.target.value;
      launchGoal = ''; launchError = ''; render();
    } else if (event.target.id === 'loops-launch-driver') {
      launchDriver = event.target.value; render();
    } else if (event.target.id === 'loops-launch-provider') {
      launchProvider = event.target.value; render();
    } else if (event.target.id === 'loops-local-only') {
      localOnly = Boolean(event.target.checked);
      dreamLaunchError = '';
      setupHighlight = false;
      render();
      if (localOnly) void loadHardware();
      else syncHardwareAutoScan();
    } else if (event.target.id === 'loops-local-provider-select') {
      selectedLocalProviderId = event.target.value;
      dreamLaunchError = '';
    } else if (event.target.id === 'loops-cloud-provider-select') {
      selectedCloudProviderId = event.target.value;
      dreamLaunchError = '';
    } else if (event.target.id === 'loops-dream-godmode') {
      dreamGodmode = Boolean(event.target.checked);
      render();
    } else if (event.target.id === 'loops-dream-ultraplinian') {
      dreamUltraPlinian = Boolean(event.target.checked);
      render();
    }
  });

  document.addEventListener('input', (event) => {
    if (event.target?.id === 'loops-launch-goal') {
      launchGoal = event.target.value;
      if (launchGoal.trim() && launchError) {
        launchError = '';
        document.getElementById('loops-launch-error')?.remove();
      }
    } else if (event.target?.id === 'loops-launch-minutes') {
      launchMinutes = event.target.value;
    } else if (event.target?.id === 'loops-launch-turns') {
      launchMaxTurns = event.target.value;
    } else if (event.target?.id === 'loops-steer-note') {
      steeringDraft = event.target.value;
    } else if (event.target?.id === 'loops-dream-goal') {
      goalDraft = event.target.value;
    } else if (event.target?.id === 'loops-dream-hours') {
      maxHoursDraft = event.target.value;
    } else if (event.target?.id === 'loops-dream-budget') {
      maxBudgetDraft = event.target.value;
    } else if (event.target?.id === 'loops-gguf-search') {
      ggufQuery = event.target.value;
      const list = document.getElementById('loops-gguf-list');
      if (list) list.innerHTML = renderGgufRows(hardwareInfo?.localEngine, loadingGgufPath, esc, ggufQuery, ggufExpanded);
    } else if (event.target?.id === 'loops-custom-local-url') {
      customLocalUrlDraft = event.target.value;
    } else if (event.target?.id === 'loops-twin-summary') {
      twinSummaryDraft = event.target.value;
    } else if (event.target?.id === 'loops-twin-directives') {
      twinDirectivesDraft = event.target.value;
    }
  });

  async function sendControl(kind, id, action, body = {}) {
    await runLocked(`control:${kind}:${id}`, async () => {
      try {
        await req(`/api/loops/${kind}/${encodeURIComponent(id)}/${action}`, { method: 'POST', body: JSON.stringify(body) });
        if (action === 'steer') { steering = null; steeringDraft = ''; }
        if (action === 'pause') window.toast?.('Loop paused.');
        if (action === 'stop') window.toast?.('Loop stopped.');
        await window.G0DApp?.refresh?.();
        await refresh();
        refreshEditor();
      } catch (e) { window.toast?.(e.message || 'Could not update loop.'); }
    });
  }

  document.addEventListener('submit', async event => {
    if (event.target?.id !== 'loops-steer-form' || !steering) return;
    event.preventDefault();
    await sendControl(steering.kind, steering.id, 'steer', { note: steeringDraft });
  });

  document.addEventListener('click', async (event) => {
    const view = rootEl();
    if (!view || !view.contains(event.target)) return;

    const quickStart = event.target.closest('[data-loops-start-minutes]');
    if (quickStart) { await startAutopilot(quickStart.dataset.loopsStartMinutes); return; }
    if (event.target.closest('[data-loops-action="start-custom"]')) { await startAutopilot(launchMinutes, true); return; }
    const control = event.target.closest('[data-loop-control]');
    if (control) {
      const { loopKind: kind, loopId: id, loopControl: action } = control.dataset;
      if (action === 'steer') {
        steering = { kind, id }; steeringDraft = ''; render();
        document.getElementById('loops-steer-note')?.focus();
      } else await sendControl(kind, id, action);
      return;
    }

    const tabBtn = event.target.closest('[data-loops-tab]');
    if (tabBtn) {
      launchError = '';
      activeTab = tabBtn.dataset.loopsTab;
      syncHardwareAutoScan();
      render();
      refreshEditor();
      return;
    }

    const presetBtn = event.target.closest('[data-loops-preset]');
    if (presetBtn) {
      selectedPresetId = presetBtn.dataset.loopsPreset;
      render();
      return;
    }

    const paceBtn = event.target.closest('[data-loops-pace]');
    if (paceBtn) {
      pace = paceBtn.dataset.loopsPace;
      render();
      return;
    }

    const cyclesBtn = event.target.closest('[data-loops-cycles]');
    if (cyclesBtn) {
      maxCycles = Number(cyclesBtn.dataset.loopsCycles) || 12;
      render();
      return;
    }

    const selProvBtn = event.target.closest('[data-loops-select-provider]');
    if (selProvBtn) {
      selectedLocalProviderId = selProvBtn.dataset.loopsSelectProvider;
      render();
      return;
    }

    const pullBtn = event.target.closest('[data-loops-approve-pull]');
    if (pullBtn) {
      if (pullingModel) return;
      const model = pullBtn.dataset.loopsApprovePull;
      pullingModel = model;
      render();
      try {
        const res = await req('/api/dreams/local/approve-load', {
          method: 'POST',
          body: JSON.stringify({ model, approved: true }),
        });
        if (res?.provider?.id) selectedLocalProviderId = res.provider.id;
        window.toast?.(`Loaded ${model} locally — ready for $0 overnight dreaming.`);
        await loadHardware(true);
      } catch (err) {
        window.toast?.(err.message || `Could not pull ${model}.`);
      } finally {
        pullingModel = '';
        render();
      }
      return;
    }

    const copyBtn = event.target.closest('[data-loops-copy]');
    if (copyBtn) {
      const cmd = copyBtn.dataset.loopsCopy || '';
      if (cmd && navigator.clipboard?.writeText) {
        navigator.clipboard.writeText(cmd).then(
          () => window.toast?.(`Copied: ${cmd}`),
          () => window.toast?.(cmd)
        );
      } else if (cmd) {
        window.toast?.(cmd);
      }
      return;
    }

    const startStackBtn = event.target.closest('[data-loops-start-stack]');
    if (startStackBtn) {
      if (startingStack) return;
      const stack = startStackBtn.dataset.loopsStartStack;
      startingStack = stack;
      dreamLaunchError = '';
      render();
      try {
        const res = await req('/api/dreams/local/start-stack', {
          method: 'POST',
          body: JSON.stringify({ stack }),
        });
        if (res?.recommendation) {
          hardwareInfo = res.recommendation;
          lastHardwareSig = JSON.stringify(hardwareInfo);
          const readyList = hardwareInfo?.readyLocalProviders || [];
          if (!readyList.some(p => p.id === selectedLocalProviderId)) {
            selectedLocalProviderId = readyList[0]?.id || '';
          }
          syncHardwareAutoScan();
        }
        if (stack === 'ollama') {
          window.toast?.(res?.reachable ? 'Ollama is running! Pick or connect a model below.' : 'Launched Ollama — click Rescan in a few seconds.');
        } else {
          window.toast?.('Opened LM Studio — enable its Local Server, then click Rescan.');
        }
      } catch (err) {
        dreamLaunchError = err.message || `Could not start ${stack}.`;
        window.toast?.(dreamLaunchError);
      } finally {
        startingStack = '';
        render();
      }
      return;
    }

    const connectDiscoveredModel = async ({ model, baseUrl, stackId, stackName }) => {
      if (connectingModel || !model) return;
      connectingModel = model;
      dreamLaunchError = '';
      render();
      try {
        const res = await req('/api/dreams/local/connect-model', {
          method: 'POST',
          body: JSON.stringify({ model, baseUrl, stackId, stackName }),
        });
        const newId = res?.registered?.[0] || res?.provider?.id || '';
        if (newId) selectedLocalProviderId = newId;
        setupHighlight = false;
        window.toast?.(`Connected ${model} — ready for $0 Local-Only Dreaming!`);
        await loadHardware(true, customLocalUrlDraft);
      } catch (err) {
        dreamLaunchError = err.message || `Could not connect ${model}.`;
        window.toast?.(dreamLaunchError);
      } finally {
        connectingModel = '';
        render();
      }
    };

    const normalizeCustomScanUrl = (raw) => {
      const s = String(raw || '').trim();
      if (!s) return '';
      if (/^:\d{2,5}(\/.*)?$/.test(s)) return `http://127.0.0.1${s}`;
      if (/^\d{2,5}$/.test(s)) return `http://127.0.0.1:${s}/v1`;
      if (!/^https?:\/\//i.test(s)) return `http://${s}`;
      return s;
    };

    const connectBtn = event.target.closest('[data-loops-connect-model]');
    if (connectBtn) {
      await connectDiscoveredModel({
        model: connectBtn.dataset.loopsConnectModel,
        baseUrl: connectBtn.dataset.loopsConnectUrl,
        stackId: connectBtn.dataset.loopsConnectStack,
        stackName: connectBtn.dataset.loopsConnectName,
      });
      return;
    }

    if (event.target.closest('#loops-gguf-toggle')) {
      ggufExpanded = !ggufExpanded;
      render();
      return;
    }

    const loadGgufBtn = event.target.closest('[data-loops-load-gguf]');
    if (loadGgufBtn) {
      if (loadingGgufPath) return;
      const modelPath = loadGgufBtn.dataset.loopsLoadGguf;
      loadingGgufPath = modelPath;
      dreamLaunchError = '';
      render();
      try {
        window.toast?.('Loading GGUF model directly onto your local GPU…');
        const res = await req('/api/local-engine/start', {
          method: 'POST',
          body: JSON.stringify({ modelPath }),
        });
        if (res?.providerId) selectedLocalProviderId = res.providerId;
        setupHighlight = false;
        window.toast?.(`⚡ Loaded ${res?.engine?.activeModel?.name || 'model'} on local GPU — ready to Dream!`);
        await loadHardware(true);
      } catch (err) {
        dreamLaunchError = err.message || 'Could not load local GGUF model on GPU.';
        window.toast?.(dreamLaunchError);
      } finally {
        loadingGgufPath = '';
        render();
      }
      return;
    }

    const actionBtn = event.target.closest('[data-loops-action]');
    if (actionBtn) {
      const act = actionBtn.dataset.loopsAction;
      if (act === 'review-settings') {
        await window.openSettings('models', { subtab: 'overseer' });
        return;
      }
      if (act === 'repair-local-engine') {
        await runLocked('repair-local-engine', async () => {
          render();
          try {
            await req('/api/local-engine/install', { method: 'POST', body: '{}' });
            dreamLaunchError = '';
            window.toast?.('Managed llama-server verified.');
            await loadHardware(true);
          } catch (err) {
            dreamLaunchError = err.message || 'Could not repair managed llama-server.';
            window.toast?.(dreamLaunchError);
            await loadHardware(true);
          }
        });
        render();
        return;
      }
      if (act === 'stop-local-engine') {
        await runLocked('stop-local-engine', async () => {
          try {
            await req('/api/local-engine/stop', { method: 'POST', body: '{}' });
            window.toast?.('Unloaded local GPU engine.');
            await loadHardware(true);
          } catch (err) {
            window.toast?.(err.message || 'Could not unload local GPU engine.');
          }
        });
        return;
      }
      if (act === 'switch-hybrid') {
        localOnly = false;
        dreamLaunchError = '';
        setupHighlight = false;
        syncHardwareAutoScan();
        render();
        return;
      }
      if (act === 'enable-local-only') {
        localOnly = true;
        dreamLaunchError = '';
        setupHighlight = true;
        render();
        void loadHardware(true);
        return;
      }
      if (act === 'dismiss-dream-error') {
        dreamLaunchError = '';
        render();
        return;
      }
      if (act === 'open-local-settings' || act === 'open-models-settings') {
        window.openSettings?.('models', { subtab: 'connections' });
        return;
      }
      if (act === 'connect-discovered-select') {
        const sel = document.getElementById('loops-discovered-select');
        const idx = Number(sel?.value);
        const picked = Number.isInteger(idx) ? (hardwareInfo?.discoveredModels || [])[idx] : null;
        if (picked) {
          await connectDiscoveredModel(picked);
        }
        return;
      }
      if (act === 'scan-custom-url') {
        const input = document.getElementById('loops-custom-local-url');
        customLocalUrlDraft = normalizeCustomScanUrl(input?.value || customLocalUrlDraft);
        await loadHardware(true, customLocalUrlDraft);
        const found = hardwareInfo?.discoveredModels?.length || 0;
        const ready = hardwareInfo?.readyLocalProviders?.length || 0;
        window.toast?.(
          found > 0
            ? `Found ${found} model${found === 1 ? '' : 's'} — click Connect below!`
            : ready > 0
              ? 'Server scanned — your model is already in Active Local Model above.'
              : 'No reachable server at that URL yet. Make sure the local server is running.'
        );
        return;
      }
    }

    if (event.target.closest('#loops-start-dream-btn')) {
      if (creatingDream) return;
      const presets = overview?.presets || [];
      const activePreset = presets.find(p => p.id === selectedPresetId) || presets[0];
      const goal = (document.getElementById('loops-dream-goal')?.value || goalDraft || activePreset?.defaultGoal || '').trim();
      if (!goal) {
        window.toast?.('Enter a goal for your Dream loop.');
        return;
      }
      creatingDream = true;
      dreamLaunchError = '';
      render();
      try {
        if (localOnly) {
          if (!hardwareInfo) await loadHardware(true);
          const readyCount = hardwareInfo?.readyLocalProviders?.length || 0;
          if (readyCount === 0) {
            setupHighlight = true;
            dreamLaunchError = 'Finish setting up a local model above to run a $0 Local-Only Dream — or switch to Hybrid Cloud.';
            document.getElementById('loops-local-setup')?.scrollIntoView({ behavior: 'smooth', block: 'center' });
            window.toast?.('Follow the quick Local-Only setup steps above to connect a local model.');
            return;
          }
        }
        const maxHours = Math.max(0.25, Math.min(24, Number(document.getElementById('loops-dream-hours')?.value || maxHoursDraft) || 6));
        const maxBudgetUsd = localOnly ? 0 : Math.max(0.1, Math.min(50, Number(document.getElementById('loops-dream-budget')?.value || maxBudgetDraft) || 1.0));
        const effectiveCloudProviderId = selectedCloudProviderId || orderedCloudProviders()[0]?.id || '';
        await req('/api/dreams', {
          method: 'POST',
          body: JSON.stringify({
            presetId: selectedPresetId,
            goal,
            localOnly,
            providerId: localOnly ? selectedLocalProviderId : effectiveCloudProviderId,
            godmode: dreamGodmode,
            ultraplinian: !localOnly && dreamUltraPlinian,
            pace,
            maxCycles,
            maxHours,
            maxBudgetUsd,
            autoStart: true,
          }),
        });
        goalDraft = '';
        setupHighlight = false;
        window.toast?.(localOnly ? '☾ Local-Only Dream started ($0).' : '☾ Dream Loop started.');
        await refresh();
      } catch (err) {
        dreamLaunchError = err.message || 'Could not start Dream.';
        if (localOnly) {
          setupHighlight = true;
          void loadHardware(true);
        }
        window.toast?.(dreamLaunchError);
      } finally {
        creatingDream = false;
        render();
      }
      return;
    }

    const pauseDreamId = event.target.closest('[data-dream-pause]')?.dataset.dreamPause;
    if (pauseDreamId) {
      await runLocked(`dream:${pauseDreamId}`, async () => {
        await req(`/api/dreams/${encodeURIComponent(pauseDreamId)}/pause`, { method: 'POST', body: '{}' }).catch(e => window.toast?.(e.message));
        await refresh();
      });
      return;
    }

    const resumeDreamId = event.target.closest('[data-dream-resume]')?.dataset.dreamResume;
    if (resumeDreamId) {
      await runLocked(`dream:${resumeDreamId}`, async () => {
        await req(`/api/dreams/${encodeURIComponent(resumeDreamId)}/resume`, { method: 'POST', body: '{}' }).catch(e => window.toast?.(e.message));
        await refresh();
      });
      return;
    }

    const reportDreamId = event.target.closest('[data-dream-report]')?.dataset.dreamReport;
    if (reportDreamId) {
      expandedReportId = expandedReportId === reportDreamId ? null : reportDreamId;
      render();
      await runLocked(`report:${reportDreamId}`, async () => {
        await req(`/api/dreams/${encodeURIComponent(reportDreamId)}/read-report`, { method: 'POST', body: '{}' }).catch(() => {});
        await refresh();
      });
      return;
    }

    const delDreamId = event.target.closest('[data-dream-delete]')?.dataset.dreamDelete;
    if (delDreamId) {
      await runLocked(`dream:${delDreamId}`, async () => {
        const dreamList = Array.isArray(overview?.dreams) ? overview.dreams : (overview?.dreams?.items || []);
        const targetDream = dreamList.find(d => d.id === delDreamId);
        const ok = typeof window.confirmAction === 'function'
          ? await window.confirmAction({ title: 'Delete Dream?', message: `Permanently delete "${targetDream?.title || 'this Dream'}" and its Morning Report?`, confirmLabel: 'Delete', danger: true })
          : window.confirm(`Permanently delete "${targetDream?.title || 'this Dream'}" and its Morning Report?`);
        if (!ok) return;
        try {
          await req(`/api/dreams/${encodeURIComponent(delDreamId)}`, { method: 'DELETE', body: '{}' });
          if (expandedReportId === delDreamId) expandedReportId = null;
          window.toast?.('Dream deleted.');
          await refresh();
        } catch (e) {
          window.toast?.(e?.message || 'Could not delete Dream.');
        }
      });
      return;
    }

    const openTaskId = event.target.closest('[data-loops-open-task]')?.dataset.loopsOpenTask;
    if (openTaskId) {
      close({ silent: true });
      window.openTaskFromLoops?.(openTaskId);
      return;
    }

    const apConfigTaskId = event.target.closest('[data-loops-ap-config]')?.dataset.loopsApConfig;
    if (apConfigTaskId) {
      window.G0DAutopilot?.open?.(apConfigTaskId);
      return;
    }

    const twinCopyIdx = event.target.closest('[data-twin-copy]')?.dataset.twinCopy;
    if (twinCopyIdx !== undefined) {
      const text = twinSuggestions?.suggestions?.[Number(twinCopyIdx)]?.prompt || '';
      if (text && navigator.clipboard) {
        try {
          await navigator.clipboard.writeText(text);
          window.toast?.('Copied Twin prompt suggestion.');
        } catch {
          window.toast?.('Could not access clipboard.');
        }
      }
      return;
    }

    const action = event.target.closest('[data-loops-action]')?.dataset.loopsAction;
    if (action === 'close-loops') {
      close();
    } else if (action === 'pause-all') {
      await runLocked('pause-all', async () => {
        try {
          const result = await req('/api/loops/pause-all', { method: 'POST', body: '{}' });
          window.toast?.(result.errors?.length ? `Some loops could not pause: ${result.errors.map(e => e.message).join('; ')}` : 'Paused loops and disabled future scheduled runs.');
          refreshEditor();
          await window.G0DApp?.refresh?.();
          await refresh();
        } catch (e) {
          window.toast?.(e?.message || 'Could not pause active Loops.');
        }
      });
    } else if (action === 'refresh-hw') {
      await loadHardware(true, customLocalUrlDraft);
    } else if (action === 'toggle-local-engine') {
      await runLocked('toggle-local-engine', async () => {
        try {
          const enabled = hardwareInfo?.localEngine?.enabled === false;
          await req('/api/local-engine/settings', { method: 'PATCH', body: JSON.stringify({ enabled }) });
          window.toast?.(enabled ? 'Direct local model loading enabled.' : 'Direct local model loading disabled and model unloaded.');
          await loadHardware(true);
        } catch (err) {
          window.toast?.(err.message || 'Could not change direct local model loading.');
        }
      });

    } else if (action === 'twin-synthesize') {
      if (twinBusy) return;
      twinBusy = true;
      render();
      try {
        const res = await req('/api/twin/synthesize', { method: 'POST', body: '{}' });
        if (res?.twin) window.G0DAutopilot?.syncTwinState?.(res.twin);
        twinSummaryDraft = null; twinDirectivesDraft = null;
        window.toast?.('Synthesized your local prompting style.');
        await refresh();
      } catch (err) {
        window.toast?.(err.message || 'Could not synthesize style.');
      } finally {
        twinBusy = false;
        render();
      }
    } else if (action === 'twin-save') {
      await runLocked('twin-save', async () => {
        const summary = document.getElementById('loops-twin-summary')?.value || '';
        const directives = (document.getElementById('loops-twin-directives')?.value || '')
          .split(/\r?\n/)
          .map(s => s.trim())
          .filter(Boolean);
        try {
          const res = await req('/api/twin', {
            method: 'PATCH',
            body: JSON.stringify({
              profile: { personaSummary: summary, styleDirectives: directives },
            }),
          });
          if (res?.twin) window.G0DAutopilot?.syncTwinState?.(res.twin);
          twinSummaryDraft = null; twinDirectivesDraft = null;
          window.toast?.('Saved Overseer Twin profile.');
          await refresh();
        } catch (err) {
          window.toast?.(err?.message || 'Could not save Overseer Twin profile.');
        }
      });
    } else if (action === 'twin-suggest') {
      await runLocked('twin-suggest', async () => {
        try {
          twinSuggestions = await req('/api/twin/suggest', { method: 'POST', body: JSON.stringify({}) });
          render();
        } catch (err) {
          window.toast?.(err.message || 'Could not generate suggestions.');
        }
      });
    }
  });

  window.G0DLoops = {
    open,
    close,
    refresh,
    updateSidebarBadge,
    isOpen: () => isOpen,
  };
})();
