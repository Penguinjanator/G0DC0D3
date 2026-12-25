(() => {
  'use strict';
  const esc = value => String(value ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  let host = null;
  let preset = null;
  let presets = [];
  let savedSetups = {};
  let providers = [];
  let assignments = {};
  let positions = {};
  let mode = 'guided';
  let crewSetup = null;
  let crewGeneration = 0;
  let openingCrewProject = false;
  let specialistCount = 2;
  let loadError = '';
  let loading = false;
  let generation = 0;
  let resizeObserver = null;

  function selectPreset(id) {
    if (preset) savedSetups[preset.id] = { assignments, positions };
    preset = presets.find(p => p.id === id) || presets[0];
    if (!preset) return;
    const saved = savedSetups[preset.id];
    assignments = saved?.assignments || {};
    positions = saved?.positions || Object.fromEntries(preset.slots.map(s => [s.id, s.position]));
  }

  function setMode(value) {
    mode = value;
    const pad = host.closest('.conclave-standby-bar');
    pad.classList.toggle('clp-guided', mode !== 'custom');
    pad.classList.toggle('clp-crew', mode === 'crew');
    crewSetup = null;
    crewGeneration++;
    render();
    if (mode === 'crew') void loadCrew();
  }

  async function loadCrew() {
    const taskId = window.G0DApp?.getSelectedId?.();
    const seq = ++crewGeneration;
    let setup;
    try {
      setup = taskId ? await api('/api/tasks/' + encodeURIComponent(taskId) + '/crew/options')
        : { reason: 'Open a project task with checks to build and review changes.' };
    } catch (err) { setup = { reason: err.message }; }
    if (seq !== crewGeneration || mode !== 'crew' || taskId !== window.G0DApp?.getSelectedId?.()) return;
    crewSetup = { ...setup, taskId, models: distinctModels(setup.models) };
    render();
  }

  // Filter the catalog, never the assignments. A pinned route remains selectable
  // even when the owner searches for another worker's model.
  function distinctModels(list) {
    const models = Array.isArray(list) ? list : [];
    const counts = new Map();
    for (const p of models) counts.set(p.label, (counts.get(p.label) || 0) + 1);
    return models.map(p => counts.get(p.label) > 1 ? { ...p, label: p.label + ' · ' + p.id } : p);
  }

  function modelFilter(models) {
    if (models.length < 8) return '';
    return `<div class="cwf-filter"><input type="search" data-model-filter aria-label="Filter models for all roles" autocomplete="off" spellcheck="false" placeholder="Find a model or provider…"><output role="status">${models.length} models</output></div>`;
  }

  function optionText(p) {
    const name = p.label || p.id;
    const short = name.length > 23 ? name.slice(0, 7) + '…' + name.slice(-11) : name;
    return p.source ? short + ' · ' + p.source : short;
  }

  function filterModels() {
    const filter = host.querySelector('[data-model-filter]');
    const terms = filter?.value.trim().toLowerCase().split(/\s+/).filter(Boolean) || [];
    const models = mode === 'crew' ? crewSetup?.models : providers;
    if (!models) return;
    const matches = models.filter(p => terms.every(t => [p.label, p.id, p.source].join(' ').toLowerCase().includes(t)));
    if (filter) filter.nextElementSibling.textContent = matches.length ? `${matches.length} of ${models.length}` : 'No matches';
    for (const select of host.querySelectorAll('[data-workflow-model], [data-crew-model]')) {
      const slot = select.dataset.workflowModel;
      const fallback = mode === 'crew' ? (select.dataset.crewModel === 'challenger' ? models[1] || models[0] : models[0])?.id : assignments[slot];
      const value = select.options.length ? select.value : fallback || '';
      const current = models.find(p => p.id === value);
      const options = mode === 'crew' ? [] : [new Option('Auto · chat route', '')];
      if (value && !current) options.push(new Option('Unavailable · choose another', value));
      for (const p of current && !matches.includes(current) ? [current, ...matches] : matches) {
        const option = new Option(optionText(p), p.id);
        option.title = [p.label, p.source].filter(Boolean).join(' · ');
        options.push(option);
      }
      select.replaceChildren(...options);
      select.value = value;
      showModel(select);
    }
  }

  function showModel(select) {
    const opt = select.selectedOptions[0];
    const text = opt?.title || opt?.text || '';
    select.title = text;
    const note = select.closest('label').querySelector('.cwf-pinned');
    note.textContent = text;
    note.hidden = !select.value || text === opt?.text;
  }

  function crewPanel() {
    if (!crewSetup) return '<p class="cwf-status" role="status">Checking project…</p>';
    const { reason, title, maxCalls } = crewSetup;
    const task = window.G0DApp?.getSelectedData?.()?.task;
    const parallel = task?.id === crewSetup.taskId && task?.codeWorkspace?.id && window.openChatCode
      ? '<div class="cwf-alternatives"><span>Ask up to four models for patches in parallel. Review them before choosing one.</span><button type="button" class="button button-quiet" data-crew-compare>Compare patches</button></div>' : '';
    const refresh = '<button type="button" class="button button-quiet" data-crew-refresh>Refresh</button>';
    if (reason) {
      let action = refresh;
      if (!crewSetup.taskId) {
        action = '<button type="button" class="button button-primary" data-crew-project>Choose project and set checks</button>';
      } else if (task && (!task.checks?.length || task.checksContractVersion !== task.contractVersion || (!task.execution?.enabled && !task.checks.every(c => VerificationUI.isFile(c.command))))) {
        action = '<button type="button" class="button button-secondary" data-crew-checks>Configure checks</button> ' + refresh;
      }
      return `<div class="cwf-boundary" role="status">${esc(reason)} ${action}</div>${parallel}`;
    }
    const select = (role, name) => `<label class="cwf-role"><strong>${name}</strong>
      <select data-crew-model="${role}" aria-label="Model for ${name}"></select><small class="cwf-pinned" hidden></small></label>`;
    return `${modelFilter(crewSetup.models)}<div class="cwf-team cwf-crew">
      <strong>${esc(title)}</strong>
      <p class="cwf-status">Uses the current task instructions, checks and permissions. Each role works in a separate copy.</p>
      ${select('solver', 'Builder')}
      ${select('challenger', 'Reviewer')}
      <div class="cwf-role"><strong>Verifier</strong><span>Independent task checks</span></div>
      <p class="cwf-boundary">Up to ${maxCalls} calls and 10 minutes. Models stay pinned. Review the verified changes before applying them.</p>
      <div class="cwf-footer"><button type="button" class="button button-primary" data-crew-launch>Start coding crew</button>${refresh}</div>${parallel}
    </div>`;
  }

  function drawEdges() {
    const graph = host?.querySelector('.cwf-graph');
    const svg = graph?.querySelector('svg');
    if (!svg || !preset) return;
    const box = graph.getBoundingClientRect();
    if (!box.width || !box.height) return;
    svg.setAttribute('viewBox', `0 0 ${box.width} ${box.height}`);
    svg.querySelectorAll(':scope > path').forEach(p => p.remove());
    for (const [from, to] of preset.edges) {
      const a = graph.querySelector(`[data-workflow-slot="${from}"]`).getBoundingClientRect();
      const b = graph.querySelector(`[data-workflow-slot="${to}"]`).getBoundingClientRect();
      const ax = a.x + a.width / 2 - box.x, ay = a.y + a.height / 2 - box.y;
      const bx = b.x + b.width / 2 - box.x, by = b.y + b.height / 2 - box.y;
      const dx = bx - ax, dy = by - ay;
      const trim = r => Math.min((r.width / 2 + 6) / (Math.abs(dx) || .001), (r.height / 2 + 6) / (Math.abs(dy) || .001));
      const start = trim(a), end = trim(b);
      const line = document.createElementNS('http://www.w3.org/2000/svg', 'path');
      const paired = preset.edges.some(([a, b]) => a === to && b === from);
      const length = Math.hypot(dx, dy) || 1;
      const curve = paired ? `Q ${(ax + bx) / 2 - dy / length * 28} ${(ay + by) / 2 + dx / length * 28}` : 'L';
      line.setAttribute('d', `M ${ax + dx * start} ${ay + dy * start} ${curve} ${bx - dx * end} ${by - dy * end}`);
      line.setAttribute('marker-end', 'url(#cwf-arrow)');
      svg.append(line);
    }
  }

  const isTeam = () => preset?.id === 'lead-team';
  const activeSlots = () => isTeam() ? preset.slots.slice(0, specialistCount + 1) : preset.slots;

  function modelSelect(slot) {
    return `<select data-workflow-model="${esc(slot.id)}" aria-label="Model for ${esc(slot.name)}"></select><small class="cwf-pinned" hidden></small>`;
  }

  function teamSetup() {
    const [lead, ...workers] = activeSlots();
    const row = slot => `<label class="cwf-role" data-workflow-slot="${esc(slot.id)}">
      <strong>${esc(slot.name)}</strong>${modelSelect(slot)}</label>`;
    return `<section class="cwf-team" aria-label="Lead and specialists">
      ${row(lead)}
      <div class="cwf-team-toolbar">
        <div role="group" aria-label="Number of specialists"><span>Specialists</span>
        ${preset.slots.slice(1).map((_, i) => `<button type="button" data-team-size="${i + 1}" aria-pressed="${i + 1 === specialistCount}">${i + 1}</button>`).join('')}</div>
        ${workers.length > 1 ? '<button type="button" data-team-match title="Copy the first specialist’s model to every specialist">Copy specialist 1</button>' : ''}
      </div>
      <div class="cwf-branches">${workers.map(row).join('')}</div>
      <output class="cwf-route" aria-live="polite"></output>
    </section>`;
  }

  function updateRoute() {
    const output = host.querySelector('.cwf-route');
    if (!output) return;
    const model = id => id ? providers.find(p => p.id === id)?.label || 'Unavailable' : 'Auto';
    const [lead, ...workers] = activeSlots().map(s => assignments[s.id] || '');
    const routes = new Map();
    for (const id of workers) routes.set(id, (routes.get(id) || 0) + 1);
    const group = [...routes].map(([id, n]) => model(id) + (n > 1 ? ` ×${n}` : '')).join(' + ');
    output.textContent = `${model(lead)} → ${group} → ${model(lead)} · ${workers.length + 2} passes`;
  }

  function renderGraph() {
    const graph = host?.querySelector('.cwf-graph');
    if (!graph || !preset) return;
    graph.innerHTML = `<svg class="cwf-edges" aria-hidden="true"><defs><marker id="cwf-arrow" markerWidth="7" markerHeight="7" refX="6" refY="3.5" orient="auto"><path d="M0 0 L7 3.5 L0 7 Z"/></marker></defs></svg>` + Array.from({ length: 9 }, (_, position) => {
      const slot = preset.slots.find(s => positions[s.id] === position);
      if (!slot) return `<div class="cwf-cell cwf-empty" data-workflow-position="${position}" aria-hidden="true"></div>`;
      return `<div class="cwf-cell cwf-slot-${preset.slots.indexOf(slot)}" data-workflow-position="${position}"><article class="cwf-card" data-workflow-slot="${esc(slot.id)}">
        <div class="cwf-card-top"><span class="cwf-stage">${esc(slot.stageLabel)}</span><button type="button" class="cwf-handle" data-workflow-move="${esc(slot.id)}" aria-label="Move ${esc(slot.name)} card; use arrow keys" title="Drag to move; arrow keys also work">⠿</button></div>
        <strong>${esc(slot.sigil)} ${esc(slot.name)}</strong><p>${esc(slot.description)}</p>
        <label class="cwf-model-label">Model${modelSelect(slot)}</label>
      </article></div>`;
    }).join('');
    filterModels();
    requestAnimationFrame(drawEdges);
  }

  function needsConnection() {
    return mode === 'guided' && !!preset && !loadError && !providers.length;
  }

  function render() {
    if (!host) return;
    const launch = document.getElementById('conclave-launch-btn');
    if (launch instanceof HTMLButtonElement && !launch.disabled) launch.textContent = needsConnection() ? 'Connect model' : 'Launch Conclave';
    for (const button of host.querySelectorAll('[data-workflow-mode]')) {
      button.setAttribute('aria-pressed', String(button.dataset.workflowMode === mode));
    }
    const body = host.querySelector('[data-workflow-body]');
    if (mode === 'crew') { body.innerHTML = crewPanel(); filterModels(); return; }
    if (mode === 'custom') { body.replaceChildren(); return; }
    if (!preset || loadError) {
      body.innerHTML = `<p class="cwf-status" role="status">${esc(loadError || 'Loading workflow…')}</p>${loadError ? '<button type="button" class="button button-quiet" data-workflow-refresh>Retry</button>' : ''}`;
      return;
    }
    body.innerHTML = `<div class="cwf-presets" role="group" aria-label="Workflow preset">${presets.map(p => `<button type="button" data-workflow-preset="${esc(p.id)}" aria-pressed="${p.id === preset.id}"><strong>${esc(p.name)}</strong><span>${esc(p.cost)}</span></button>`).join('')}</div>
      ${modelFilter(providers)}
      ${isTeam() ? `<p class="cwf-order">${esc(preset.order)}</p>${teamSetup()}` : `
      <div class="cwf-heading"><div><h4>${esc(preset.name)}</h4><p>${esc(preset.description)}</p><p>${esc(preset.useCase)}</p></div><button type="button" class="button button-quiet" data-workflow-reset>Reset layout</button></div>`}
      <div class="cwf-capabilities" aria-label="Workflow capabilities">${Object.entries({ inspect: ['Inspect files', 'No file inspection'], web: ['Browse web', 'No web browsing'], edit: ['Edit files', 'No file edits'], execute: ['Run checks', 'No test execution'] }).map(([key, labels]) => `<span class="cwf-badge ${preset.capabilities?.[key] ? 'cwf-enabled' : ''}">${labels[preset.capabilities?.[key] ? 0 : 1]}</span>`).join('')}</div>
      ${isTeam() ? '' : `<p class="cwf-order">${esc(preset.order)}</p>
      <div class="cwf-graph" aria-label="Fixed workflow with movable role cards"></div>
      <p class="cwf-layout-hint">Drag handles or use arrow keys to arrange cards. Stage order stays fixed.</p>`}
      <p class="cwf-boundary">Read only. Your chat permissions and budget apply. Auto uses the chat route. Chosen models stay pinned. Local routes run one at a time.${preset.policy.maxRevisions ? ' The writer returns for one revision.' : ''}</p>
      <div class="cwf-footer"><span class="cwf-status" role="status">${providers.length ? `${providers.length} connected model${providers.length === 1 ? '' : 's'} available` : 'Connect a model in Settings → Models to launch.'}</span><button type="button" class="button button-quiet" data-workflow-refresh>Refresh models</button></div>`;
    if (isTeam()) { filterModels(); updateRoute(); }
    else renderGraph();
  }

  async function refresh() {
    const seq = ++generation;
    loading = true;
    loadError = '';
    try {
      const res = await fetch('/api/conclave/workflows');
      const json = await res.json();
      if (seq !== generation) return;
      if (!res.ok || !json.workflows?.length) throw new Error('Could not load workflows. Retry when connected.');
      presets = json.workflows;
      selectPreset(preset?.id || 'lead-team');
      providers = distinctModels(json.providers);
    } catch (err) {
      if (seq !== generation) return;
      loadError = err.message || 'Could not load workflows.';
    } finally {
      if (seq === generation) {
        loading = false;
        if (mode === 'guided') render();
      }
    }
  }

  function move(id, target) {
    if (!preset || !Number.isInteger(target) || target < 0 || target > 8 || !(id in positions)) return;
    const other = preset.slots.find(s => positions[s.id] === target);
    if (other) positions[other.id] = positions[id];
    positions[id] = target;
    renderGraph();
    host.querySelector(`[data-workflow-move="${id}"]`)?.focus();
  }

  function mount(element) {
    if (!element || element === host) return;
    resizeObserver?.disconnect();
    host = element;
    // Keep the tabs mounted so async model refreshes preserve focus and clicks in progress.
    const tabs = { guided: 'Guided', crew: 'Coding crew', custom: 'Custom team' };
    host.innerHTML = `<div class="cwf-tabs" role="group" aria-label="Conclave setup">${Object.entries(tabs).map(([id, name]) =>
      `<button type="button" data-workflow-mode="${id}">${name}</button>`).join('')}</div><div data-workflow-body></div>`;
    resizeObserver = new ResizeObserver(drawEdges);
    resizeObserver.observe(host);
    host.addEventListener('click', e => {
      const modeButton = e.target.closest('[data-workflow-mode]');
      if (modeButton) { setMode(modeButton.dataset.workflowMode); host.querySelector('[data-workflow-mode][aria-pressed="true"]')?.focus(); }
      if (e.target.closest('[data-crew-compare]')) {
        const task = window.G0DApp?.getSelectedData?.()?.task;
        if (task?.codeWorkspace?.id && task.id === crewSetup?.taskId) void window.openChatCode(task);
      }
      if (e.target.closest('[data-crew-refresh]')) setMode('crew');
      const choice = e.target.closest('[data-workflow-preset]');
      if (choice) { selectPreset(choice.dataset.workflowPreset); render(); host.querySelector(`[data-workflow-preset="${preset.id}"]`)?.focus(); }
      const size = e.target.closest('[data-team-size]');
      if (size && isTeam()) {
        specialistCount = Number(size.dataset.teamSize);
        render();
        host.querySelector(`[data-team-size="${specialistCount}"]`)?.focus();
      }
      if (e.target.closest('[data-team-match]') && isTeam()) {
        const [, first, ...others] = activeSlots();
        for (const slot of others) assignments[slot.id] = assignments[first.id] || '';
        render();
        host.querySelector('[data-team-match]')?.focus();
      }
      if (e.target.closest('[data-crew-project]')) {
        const brief = document.getElementById('conclave-mission-input');
        openCreate(undefined, { source: 'project', projectChat: true, objective: brief instanceof HTMLTextAreaElement ? brief.value : undefined });
        openingCrewProject = true;
        document.getElementById('create-dialog').addEventListener('close', () => {
          if (!window.G0DApp?.getSelectedId?.()) openingCrewProject = false;
        }, { once: true });
      }
      if (e.target.closest('[data-crew-checks]')) {
        document.getElementById('settings-dialog').addEventListener('close', () => {
          if (mode === 'crew') void loadCrew();
        }, { once: true });
        void openSettings('tools', { scrollTo: '#checks-form' });
      }
      if (e.target.closest('[data-workflow-refresh]')) void refresh();
      if (e.target.closest('[data-workflow-reset]') && preset) {
        positions = Object.fromEntries(preset.slots.map(s => [s.id, s.position]));
        renderGraph();
      }
    });
    host.addEventListener('input', e => {
      if (e.target.matches('[data-model-filter]')) filterModels();
    });
    host.addEventListener('change', e => {
      if (e.target.matches('[data-workflow-model], [data-crew-model]')) showModel(e.target);
      const select = e.target.closest('[data-workflow-model]');
      if (select) {
        assignments[select.dataset.workflowModel] = select.value;
        updateRoute();
      }
    });
    host.addEventListener('keydown', e => {
      const handle = e.target.closest('[data-workflow-move]');
      if (!handle) return;
      const delta = { ArrowLeft: -1, ArrowRight: 1, ArrowUp: -3, ArrowDown: 3 }[e.key];
      if (!delta) return;
      e.preventDefault();
      const id = handle.dataset.workflowMove;
      move(id, positions[id] + delta);
    });
    host.addEventListener('pointerdown', e => {
      const handle = e.target.closest('[data-workflow-move]');
      if (!handle || e.button !== 0) return;
      handle.setPointerCapture(e.pointerId);
      handle.classList.add('cwf-dragging');
      const finish = event => {
        handle.classList.remove('cwf-dragging');
        handle.removeEventListener('pointerup', finish);
        handle.removeEventListener('pointercancel', finish);
        if (event.type === 'pointercancel') return;
        const cell = document.elementFromPoint(event.clientX, event.clientY)?.closest('[data-workflow-position]');
        if (cell instanceof HTMLElement && host.contains(cell)) move(handle.dataset.workflowMove, Number(cell.dataset.workflowPosition));
      };
      handle.addEventListener('pointerup', finish);
      handle.addEventListener('pointercancel', finish);
    });
    setMode('guided');
    void refresh();
  }

  window.G0DConclaveWorkflows = {
    mount,
    needsConnection,
    refresh,
    reuseTeam(specialists) {
      if (!host || !presets.some(p => p.id === 'lead-team')) return false;
      selectPreset('lead-team');
      specialistCount = specialists.length - 1;
      assignments = Object.fromEntries(specialists.map(s => [s.slug, s.modelHint || '']));
      setMode('guided');
      void refresh();
      return true;
    },
    getCrew(taskId) {
      if (mode !== 'crew') return null;
      if (!taskId || crewSetup?.taskId !== taskId || !crewSetup.contract || crewSetup.reason) throw new Error('Refresh the coding crew for this project.');
      const assignments = Object.fromEntries([...host.querySelectorAll('[data-crew-model]')].map(s => [s.dataset.crewModel, s.value]));
      return { assignments, contract: crewSetup.contract, maxCalls: crewSetup.maxCalls };
    },
    getInput() {
      if (mode === 'crew') throw new Error('Use Start coding crew to run the project checks.');
      if (mode === 'custom') return null;
      if (loading || !preset || loadError) throw new Error(loadError || 'Wait for the workflow to load.');
      if (!providers.length) throw new Error('Connect a model in Settings → Models first.');
      const workflowAssignments = Object.fromEntries(activeSlots().filter(s => assignments[s.id]).map(s => [s.id, assignments[s.id]]));
      if (Object.values(workflowAssignments).some(id => !providers.some(p => p.id === id))) throw new Error('A selected model is unavailable. Choose another model or Auto.');
      return { workflowId: preset.id, workflowAssignments, ...(isTeam() ? { specialistCount } : {}) };
    },
    reset() {
      generation += 1;
      assignments = {};
      positions = {};
      savedSetups = {};
      specialistCount = 2;
      presets = [];
      providers = [];
      preset = null;
      if (host) { setMode(openingCrewProject ? 'crew' : 'guided'); void refresh(); }
      openingCrewProject = false;
    },
  };
})();
