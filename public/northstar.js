'use strict';

(function initG0DNorthStar() {
  const esc = (s) => String(s ?? '')
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');

  let runs = [];
  let templates = [];
  let selectedRunId = null;
  let selectedExps = [];
  let pollTimer = null;
  let formExpanded = false;
  let pendingGoalPrefill = null;
  let createSubmitting = false;
  let createFeedback = '';
  let lastTemplatesKey = '';
  let lastLiveRenderSig = '';
  const diffByRun = new Map();

  function captureSteerDraft(liveRegion) {
    if (!liveRegion) return null;
    const steerEl = liveRegion.querySelector('#ns-steer-input');
    if (!steerEl) return null;
    const active = document.activeElement;
    return {
      value: steerEl.value,
      focused: active === steerEl,
      start: typeof steerEl.selectionStart === 'number' ? steerEl.selectionStart : null,
      end: typeof steerEl.selectionEnd === 'number' ? steerEl.selectionEnd : null,
    };
  }

  function restoreSteerDraft(liveRegion, snap) {
    if (!liveRegion || !snap) return;
    const steerEl = liveRegion.querySelector('#ns-steer-input');
    if (!steerEl) return;
    if (snap.value && steerEl.value !== snap.value) steerEl.value = snap.value;
    if (snap.focused) {
      steerEl.focus({ preventScroll: true });
      if (snap.start !== null && typeof steerEl.setSelectionRange === 'function') {
        try { steerEl.setSelectionRange(snap.start, snap.end ?? snap.start); } catch {}
      }
    }
  }

  function ensureShell(anchor) {
    if (anchor.querySelector('#northstar-card')) return;
    anchor.innerHTML = `
      <section class="settings-card ns-card" id="northstar-card">
        <div class="settings-card-head">
          <div>
            <h4>★ North Star</h4>
            <p>Define a goal and an evaluator. Each experiment starts fresh; verified improvements are kept and other changes are rolled back.</p>
          </div>
          <button type="button" class="button button-primary hidden" id="ns-toggle-new">+ New North Star</button>
        </div>
        <div id="ns-live-region"></div>
        <form id="ns-create-form" class="ns-create-form" autocomplete="off">
          <div class="clp-templates" id="ns-templates-row"></div>
          <div class="ns-step-grid">
            <label class="field-label">1. North Star Goal
              <textarea id="ns-goal" rows="2" placeholder="e.g. Minimize p50 benchmark latency in src/parser.mjs while keeping npm test green…" required></textarea>
            </label>
            <div class="two-fields">
              <label class="field-label">Repository Path
                <input type="text" id="ns-repo" placeholder="/path/to/your/repo" required>
              </label>
              <label class="field-label">2. Eval Command
                <input type="text" id="ns-eval-cmd" placeholder="e.g. npm run bench or python3 train.py" required>
              </label>
            </div>
            <div class="three-fields">
              <label class="field-label">Metric Regex / JSON Key
                <input type="text" id="ns-metric-pattern" placeholder="score:\\s*([0-9.]+)" value="(?:score|ms|val_bpb|loss)[:=\\s]+([0-9.]+)">
              </label>
              <label class="field-label">Direction
                <select id="ns-direction"><option value="minimize">Minimize (lower is better)</option><option value="maximize">Maximize (higher is better)</option></select>
              </label>
              <label class="field-label">3. Budget (Hours · Iters)
                <div class="ns-budget-pair"><input type="number" id="ns-hours" min="0.25" max="168" step="any" value="8" aria-label="Max hours"><input type="number" id="ns-iters" min="1" max="5000" value="50" aria-label="Max iterations"></div>
              </label>
            </div>
            <details class="settings-disclosure">
              <summary>Advanced: Guardrail tests, editable file allowlist, beams &amp; keep-awake</summary>
              <div class="two-fields">
                <label class="field-label">Guardrail Command (must exit 0)
                  <input type="text" id="ns-guardrail" placeholder="e.g. npm test">
                </label>
                <label class="field-label">Target Score (optional early stop)
                  <input type="number" id="ns-target" step="any" placeholder="e.g. 0.85">
                </label>
              </div>
              <div class="two-fields">
                <label class="field-label">Editable Files Allowlist (optional)
                  <input type="text" id="ns-allowlist" placeholder="e.g. src/parser.mjs, train.py">
                </label>
                <label class="field-label">Evolutionary Beam Width (1–3)
                  <select id="ns-beam"><option value="1">1 · Greedy Champion</option><option value="2">2 · Dual Beam</option><option value="3">3 · Top-3 Islands</option></select>
                </label>
              </div>
              <div class="setting-row"><label for="ns-sandbox-eval">Run eval &amp; guardrails in OS sandbox (<code>Seatbelt</code> / <code>bwrap</code> / <code>AppContainer</code>)<small>Recommended. Isolates agent-edited code from host files, SSH/cloud keys, and network. Private and Local Only always enforce isolation. Uncheck only for native GPU training.</small></label><input type="checkbox" role="switch" class="toggle" id="ns-sandbox-eval" checked></div>
              <div class="setting-row"><label for="ns-eval-network">Allow network during eval<small>Keep off for deterministic offline benchmarks; blocked in Private and Local Only modes.</small></label><input type="checkbox" role="switch" class="toggle" id="ns-eval-network"></div>
              <div class="setting-row"><label for="ns-keep-awake">Keep machine awake while running<small>Prevents OS idle sleep (macOS <code>caffeinate -i</code> / Windows <code>SetThreadExecutionState</code>) during overnight or multi-day runs.</small></label><input type="checkbox" role="switch" class="toggle" id="ns-keep-awake" checked></div>
            </details>
            <div class="ns-form-actions">
              <button type="submit" class="button button-primary" id="ns-launch-btn">★ Launch North Star Run →</button>
              <span class="field-help" id="ns-form-feedback" role="status"></span>
            </div>
          </div>
        </form>
      </section>
    `;
  }

  async function req(url, opts = {}) {
    const res = await fetch(url, {
      ...opts,
      headers: {
        'content-type': 'application/json',
        'x-g0d-request': '1',
        ...(opts.headers || {}),
      },
    });
    const json = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(json.error || `Request failed (${res.status})`);
    return json;
  }

  function renderSparkline(run) {
    const pts = (run?.scoreHistory || []).filter(p => Number.isFinite(Number(p.bestScore)));
    if (pts.length < 2) return '<span class="ns-spark-empty">Awaiting baseline &amp; first iteration…</span>';
    const vals = pts.map(p => Number(p.bestScore));
    const min = Math.min(...vals);
    const max = Math.max(...vals);
    const span = max - min || 1;
    const w = 260, h = 54, pad = 6;
    const coords = pts.map((p, idx) => {
      const x = pad + (idx / Math.max(1, pts.length - 1)) * (w - pad * 2);
      const norm = (Number(p.bestScore) - min) / span;
      const y = h - pad - norm * (h - pad * 2);
      return { x: x.toFixed(1), y: y.toFixed(1), kept: p.status === 'kept' };
    });
    const poly = coords.map(c => `${c.x},${c.y}`).join(' ');
    const dots = coords.filter(c => c.kept).map(c => `<circle cx="${c.x}" cy="${c.y}" r="3" class="ns-spark-win"></circle>`).join('');
    return `<svg class="ns-sparkline" viewBox="0 0 ${w} ${h}" role="img" aria-label="Score progression sparkline"><polyline points="${poly}" fill="none" class="ns-spark-line"></polyline>${dots}</svg>`;
  }

  function fmtElapsed(ms) {
    const s = Math.max(0, Math.round(Number(ms || 0) / 1000));
    if (s < 60) return `${s}s`;
    const m = Math.floor(s / 60);
    if (m < 60) return `${m}m ${s % 60}s`;
    return `${Math.floor(m / 60)}h ${m % 60}m`;
  }

  let refreshSeq = 0;

  async function refresh() {
    const seq = ++refreshSeq;
    try {
      const data = await req('/api/northstar');
      if (seq !== refreshSeq) return;
      runs = Array.isArray(data.runs) ? data.runs : [];
      templates = Array.isArray(data.templates) ? data.templates : [];
      const appState = window.G0DApp?.getState?.() || (typeof state !== 'undefined' ? state : null);
      if (appState) appState.northStarSummary = data.summary || null;
      if (typeof window.updateSettingsNavBadges === 'function') window.updateSettingsNavBadges();
      else if (typeof updateSettingsNavBadges === 'function') updateSettingsNavBadges();
      if (!selectedRunId && runs.length) selectedRunId = runs[0].id;
      if (selectedRunId && !runs.some(r => r.id === selectedRunId)) selectedRunId = runs[0]?.id || null;
      const targetId = selectedRunId;
      if (targetId) {
        const detail = await req(`/api/northstar/${encodeURIComponent(targetId)}`).catch(() => null);
        if (seq !== refreshSeq || targetId !== selectedRunId) return;
        selectedExps = Array.isArray(detail?.experiments) ? detail.experiments : [];
      } else {
        selectedExps = [];
      }
      render();
      const anyRunning = runs.some(r => r.status === 'running');
      const settingsOpen = Boolean(document.getElementById('settings-dialog')?.open || window.G0DLoops?.isOpen?.());
      if (anyRunning && settingsOpen && !pollTimer) {
        pollTimer = setInterval(() => {
          if (!document.getElementById('settings-dialog')?.open && !window.G0DLoops?.isOpen?.()) {
            clearInterval(pollTimer);
            pollTimer = null;
            return;
          }
          if (document.hidden) return;
          refresh().catch(() => {});
        }, 3500);
      } else if ((!anyRunning || !settingsOpen) && pollTimer) {
        clearInterval(pollTimer);
        pollTimer = null;
      }
    } catch {}
  }

  function render() {
    const anchor = document.getElementById('northstar-runs-anchor');
    if (!anchor) return;
    ensureShell(anchor);
    const liveRegion = document.getElementById('ns-live-region');
    const toggleBtn = document.getElementById('ns-toggle-new');
    const createForm = document.getElementById('ns-create-form');
    const tplRow = document.getElementById('ns-templates-row');
    const launchBtn = document.getElementById('ns-launch-btn');
    const feedbackEl = document.getElementById('ns-form-feedback');

    if (toggleBtn) {
      toggleBtn.classList.toggle('hidden', !runs.length);
      toggleBtn.textContent = formExpanded ? 'Hide Launcher' : '+ New North Star';
    }
    if (createForm) {
      createForm.classList.toggle('hidden', !(formExpanded || !runs.length));
    }
    if (launchBtn) launchBtn.disabled = createSubmitting;
    if (feedbackEl && feedbackEl.textContent !== createFeedback) feedbackEl.textContent = createFeedback;
    const tplKey = templates.map(t => t.id).join(',');
    if (tplRow && tplKey !== lastTemplatesKey) {
      lastTemplatesKey = tplKey;
      tplRow.innerHTML = templates.map(t => `<button type="button" class="clp-tpl-chip" data-ns-template="${esc(t.id)}" title="${esc(t.description)}"><span>${esc(t.icon)}</span>${esc(t.label)}</button>`).join('');
    }
    if (pendingGoalPrefill !== null) {
      const goalEl = document.getElementById('ns-goal');
      if (goalEl) goalEl.value = pendingGoalPrefill;
      pendingGoalPrefill = null;
    }

    const steerSnap = captureSteerDraft(liveRegion);
    const activeRun = runs.find(r => r.id === selectedRunId) || runs[0] || null;
    const savedDiff = activeRun ? diffByRun.get(activeRun.id) : null;
    const runsListHtml = runs.length
      ? `<div class="ns-runs-strip">${runs.map(r => `<button type="button" class="ns-run-pill${activeRun?.id === r.id ? ' active' : ''} status-${esc(r.status)}" data-ns-select="${esc(r.id)}"><strong>${esc(r.name)}</strong><small>${esc(r.status)} · ${esc(r.iterations)}/${esc(r.maxIterations)}${r.bestScore !== null && r.bestScore !== undefined ? ` · ${esc(r.bestScore)}` : ''}</small></button>`).join('')}</div>`
      : '';

    const activeCardHtml = activeRun ? `
      <div class="ns-mission-control">
        <div class="ns-mc-head">
          <div>
            <h4>★ ${esc(activeRun.name)}</h4>
            <p class="field-help">${esc(activeRun.direction)} · <code>${esc(activeRun.evalCommand)}</code> · ${esc(activeRun.repoPath)}</p>
          </div>
          <span class="meta-chip">${activeRun.sandboxEval !== false ? '◈ SANDBOXED' : '⚠ HOST EVAL'} · ${esc(activeRun.status.toUpperCase())}</span>
        </div>
        <div class="ns-mc-metrics">
          <div class="ns-metric-box"><span>Baseline</span><strong>${esc(activeRun.baselineScore ?? '—')}</strong></div>
          <div class="ns-metric-box is-best"><span>Champion</span><strong>${esc(activeRun.bestScore ?? '—')}</strong></div>
          <div class="ns-metric-box"><span>Kept / Iter</span><strong>${esc(activeRun.keptCount)} / ${esc(activeRun.iterations)}</strong></div>
          <div class="ns-metric-box"><span>Elapsed</span><strong>${esc(fmtElapsed(activeRun.elapsedMs))}</strong></div>
        </div>
        <div class="ns-spark-wrap">${renderSparkline(activeRun)}</div>
        ${activeRun.pauseReason ? `<p class="field-help">${esc(activeRun.pauseReason)}</p>` : ''}
        <div class="ns-mc-actions">
          ${activeRun.status === 'running'
            ? `<button type="button" class="button button-secondary" data-ns-action="pause" data-ns-id="${esc(activeRun.id)}">Pause / Stop</button>`
            : activeRun.status !== 'completed'
              ? `<button type="button" class="button button-primary" data-ns-action="start" data-ns-id="${esc(activeRun.id)}">${activeRun.iterations > 0 ? 'Resume Run →' : 'Start Run →'}</button>`
              : ''}
          <button type="button" class="button button-secondary" data-ns-action="diff" data-ns-id="${esc(activeRun.id)}">Inspect Champion Diff</button>
          <button type="button" class="button button-secondary" data-ns-action="apply" data-ns-id="${esc(activeRun.id)}" ${(activeRun.status === 'running' || activeRun.status === 'failed' || !(Number(activeRun.keptCount || 0) > 0)) ? 'disabled' : ''}>Apply to Repo</button>
          <button type="button" class="button button-quiet" data-ns-action="delete" data-ns-id="${esc(activeRun.id)}">Delete</button>
        </div>
        <form class="ns-steer-form" id="ns-steer-form" data-ns-id="${esc(activeRun.id)}" autocomplete="off">
          <input type="text" id="ns-steer-input" placeholder="${['running', 'paused', 'queued'].includes(activeRun.status) ? 'Steer next iteration mid-flight (e.g. try batching or cache lookups)…' : 'Steering available while run is active or paused'}" aria-label="Steer next North Star iteration" maxlength="1000" ${['running', 'paused', 'queued'].includes(activeRun.status) ? '' : 'disabled'}>
          <button type="submit" class="button button-secondary" ${['running', 'paused', 'queued'].includes(activeRun.status) ? '' : 'disabled'}>Queue Steer</button>
        </form>
        <pre id="ns-diff-output" class="wire-pre${savedDiff ? '' : ' hidden'}" tabindex="0">${savedDiff ? esc(savedDiff) : ''}</pre>
        ${selectedExps.length ? `<div class="ns-exp-tape" aria-label="Experiment tape">${selectedExps.slice(-12).reverse().map(e => {
          const cleanHyp = String(e.hypothesis || '').replace(/\*\*|__|`/g, '').replace(/\s+/g, ' ').trim();
          const detailText = [cleanHyp, e.notes || e.error || e.output || ''].filter(Boolean).join('\n\n');
          return `<details class="ns-exp-row status-${esc(e.status)}"><summary class="ns-exp-summary"><span class="ns-exp-tag">${e.status === 'kept' ? '✓' : e.status === 'reverted' ? '✗' : '⚠'} #${esc(e.iteration)}</span><span class="ns-exp-hyp">${esc(cleanHyp)}</span><span class="ns-exp-score">${e.score !== null && e.score !== undefined ? esc(e.score) : esc(e.status)}</span></summary><pre class="ns-exp-detail" tabindex="0">${esc(detailText || 'No additional output recorded.')}</pre></details>`;
        }).join('')}</div>` : ''}
      </div>` : '';

    if (liveRegion) {
      const nextHtml = `${runsListHtml}${activeCardHtml}`;
      if (nextHtml !== lastLiveRenderSig) {
        const prevDiffScroll = liveRegion.querySelector('#ns-diff-output')?.scrollTop || 0;
        lastLiveRenderSig = nextHtml;
        liveRegion.innerHTML = nextHtml;
        restoreSteerDraft(liveRegion, steerSnap);
        const nextDiffEl = liveRegion.querySelector('#ns-diff-output');
        if (nextDiffEl && prevDiffScroll) nextDiffEl.scrollTop = prevDiffScroll;
      }
    }
  }

  document.addEventListener('click', async event => {
    const anchor = document.getElementById('northstar-runs-anchor');
    if (!anchor || !anchor.contains(event.target)) return;
    if (event.target.closest('#ns-toggle-new')) {
      formExpanded = !formExpanded;
      render();
      return;
    }
    const tplBtn = event.target.closest('[data-ns-template]');
    if (tplBtn) {
      const tpl = templates.find(t => t.id === tplBtn.dataset.nsTemplate);
      if (tpl) {
        const setVal = (id, v) => { const el = document.getElementById(id); if (el) el.value = v; };
        setVal('ns-goal', tpl.goal);
        setVal('ns-eval-cmd', tpl.evalCommand);
        setVal('ns-metric-pattern', tpl.metricPattern);
        setVal('ns-direction', tpl.direction);
        setVal('ns-guardrail', tpl.guardrailCommand || '');
        setVal('ns-hours', String(tpl.maxHours));
        setVal('ns-iters', String(tpl.maxIterations));
      }
      return;
    }
    const selBtn = event.target.closest('[data-ns-select]');
    if (selBtn) {
      selectedRunId = selBtn.dataset.nsSelect;
      await refresh();
      return;
    }
    const actBtn = event.target.closest('[data-ns-action]');
    if (actBtn) {
      if (actBtn.disabled) return;
      const action = actBtn.dataset.nsAction;
      const id = actBtn.dataset.nsId;
      actBtn.disabled = true;
      try {
        if (action === 'start') {
          await req(`/api/northstar/${encodeURIComponent(id)}/start`, { method: 'POST', body: '{}' });
          window.toast?.('★ North Star run started.');
        } else if (action === 'pause') {
          await req(`/api/northstar/${encodeURIComponent(id)}/pause`, { method: 'POST', body: '{}' });
          window.toast?.('North Star run paused cleanly.');
        } else if (action === 'diff') {
          const res = await req(`/api/northstar/${encodeURIComponent(id)}/diff`);
          const diffTxt = res.diff ? `${res.stat}\n\n${res.diff}` : 'Champion matches baseline (no diff yet).';
          if (runs.some(r => r.id === id)) diffByRun.set(id, diffTxt);
          if (selectedRunId === id) {
            const pre = document.getElementById('ns-diff-output');
            if (pre) {
              pre.textContent = diffTxt;
              pre.classList.remove('hidden');
            }
          }
          return;
        } else if (action === 'apply') {
          const res = await req(`/api/northstar/${encodeURIComponent(id)}/apply`, { method: 'POST', body: '{}' });
          window.toast?.(res.applied ? `✓ Applied champion patch (score ${res.bestScore}) to repo!` : (res.message || 'Nothing to apply.'));
        } else if (action === 'delete') {
          await req(`/api/northstar/${encodeURIComponent(id)}`, { method: 'DELETE' });
          diffByRun.delete(id);
          if (selectedRunId === id) selectedRunId = null;
          window.toast?.('Deleted North Star run.');
        }
        await refresh();
      } catch (err) {
        window.toast?.(err.message || 'North Star action failed.');
      } finally {
        if (actBtn.isConnected) actBtn.disabled = false;
      }
    }
  });

  document.addEventListener('submit', async event => {
    if (event.target?.id === 'ns-create-form') {
      event.preventDefault();
      if (createSubmitting) return;
      createSubmitting = true;
      createFeedback = 'Creating isolated git worktree & measuring baseline…';
      const syncSubmitUi = () => {
        const curBtn = document.getElementById('ns-launch-btn');
        const curFb = document.getElementById('ns-form-feedback');
        if (curBtn) curBtn.disabled = createSubmitting;
        if (curFb) curFb.textContent = createFeedback;
      };
      syncSubmitUi();
      try {
        const payload = {
          goal: document.getElementById('ns-goal')?.value || '',
          repoPath: document.getElementById('ns-repo')?.value || '',
          evalCommand: document.getElementById('ns-eval-cmd')?.value || '',
          metricMode: 'regex',
          metricPattern: document.getElementById('ns-metric-pattern')?.value || '',
          direction: document.getElementById('ns-direction')?.value || 'minimize',
          maxHours: Number(document.getElementById('ns-hours')?.value || 8),
          maxIterations: Number(document.getElementById('ns-iters')?.value || 50),
          guardrailCommand: document.getElementById('ns-guardrail')?.value || '',
          targetScore: document.getElementById('ns-target')?.value || null,
          editableFiles: document.getElementById('ns-allowlist')?.value || '',
          beamWidth: Number(document.getElementById('ns-beam')?.value || 1),
          sandboxEval: document.getElementById('ns-sandbox-eval') ? Boolean(document.getElementById('ns-sandbox-eval').checked) : true,
          allowEvalNetwork: Boolean(document.getElementById('ns-eval-network')?.checked),
          keepAwake: Boolean(document.getElementById('ns-keep-awake')?.checked),
          autoStart: true,
        };
        const res = await req('/api/northstar', { method: 'POST', body: JSON.stringify(payload) });
        selectedRunId = res.run?.id || null;
        formExpanded = false;
        pendingGoalPrefill = null;
        createFeedback = '';
        window.toast?.(`★ North Star "${res.run?.name}" launched in isolated worktree!`);
        await refresh();
      } catch (err) {
        createFeedback = err.message || 'Failed to launch run.';
        window.toast?.(err.message || 'Failed to launch North Star run.');
      } finally {
        createSubmitting = false;
        syncSubmitUi();
      }
      return;
    }
    if (event.target?.id === 'ns-steer-form') {
      event.preventDefault();
      const id = event.target.dataset.nsId;
      const input = document.getElementById('ns-steer-input');
      const note = (input?.value || '').trim();
      if (!id || !note) return;
      try {
        await req(`/api/northstar/${encodeURIComponent(id)}/steer`, { method: 'POST', body: JSON.stringify({ note }) });
        if (input) input.value = '';
        window.toast?.('★ Steering directive queued for the next iteration.');
        await refresh();
      } catch (err) {
        window.toast?.(err.message || 'Could not queue steering note.');
      }
    }
  });

  window.G0DNorthStar = {
    refresh,
    openLauncher(prefillGoal = '') {
      formExpanded = true;
      if (prefillGoal) pendingGoalPrefill = prefillGoal;
      if (window.G0DLoops) {
        window.G0DLoops.open('northstar');
        const activePath = window.G0DApp?.getSelectedData?.()?.task?.sourcePath || window.G0DApp?.getPendingProject?.()?.path || '';
        const repo = document.getElementById('ns-repo');
        if (repo && !repo.value) repo.value = activePath;
        void refresh().then(() => document.getElementById('ns-goal')?.focus());
        return;
      }
      if (typeof window.openSettings === 'function') {
        window.openSettings('schedules').then(() => {
          const anchor = document.getElementById('northstar-runs-anchor');
          if (anchor) ensureShell(anchor);
          const repoInput = document.getElementById('ns-repo');
          if (repoInput && !repoInput.value) {
            const activePath = window.G0DApp?.getSelectedData?.()?.task?.sourcePath
              || window.G0DApp?.getPendingProject?.()?.path
              || (typeof selectedData !== 'undefined' ? selectedData?.task?.sourcePath : '')
              || (typeof pendingProject !== 'undefined' ? pendingProject?.path : '')
              || '';
            if (activePath) repoInput.value = activePath;
          }
          document.getElementById('ns-goal')?.focus?.();
        }).catch(() => {});
      }
    },
  };
})();
