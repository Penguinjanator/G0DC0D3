'use strict';

(function initG0DConclave() {
  const { ROLE_COLORS, CONCLAVE_MODES, LONG_FORM_TEMPLATES, DEFAULT_STARTER_AGENTS, STATUS_META, roleColorForTheme, hasActiveStageMotion, themePalette, motionReduced, buildDemoState, drawRadarChart, createStageDrawers } = window.__G0DConclaveStage;
  let launchMission = '';
  let launchMode = 'parallel'; // 'parallel' | 'critique' | 'debate'
  let launchManualTeam = false;
  let launchManualMode = false;
  let launchReasonLabel = '';
  let launchTeam = new Set(['explore', 'builder', 'reviewer']);
  let castPersonas = [];
  let castProviders = [];
  let castSource = '';
  let castBusy = false;
  let castSeq = 0;
  let castAbortController = null;
  let launchInFlight = false;
  let rosterSeq = 0;
  const pendingActions = new Set();
  const chamberNudgeDrafts = new Map();
  const chamberNoteDrafts = new Map();
  const chamberSocraticDrafts = new Map();
  const chamberDraftScope = () => (demoMode ? 'demo' : (currentTaskId || 'standby'));
  const chamberNoteDraftKey = (sectionId, scope = chamberDraftScope()) => `${scope}::${sectionId}`;
  let activeTemplateId = null;
  let forceShowLaunchpad = false;


  let isOpenState = false;
  let isExpanded = false;
  let activeLens = 'stage'; // 'stage' | 'cards' | 'timeline'
  let currentTaskId = null;
  let data = null;
  let selectedWorkerId = null;
  let hoveredWorkerId = null;
  let demoMode = false;
  let demoTimer = null;
  let rafId = null;
  let animPhase = 0;
  let lastFrameMs = 0;
  let autoOpenedTaskIds = new Set();
  let stageHitTargets = [];
  let timelineHitTargets = [];
  let fetchToken = 0;
  let rosterData = null;
  let selectedSquad = new Set();
  let builderOpen = false;
  let builderDraft = null;
  let builderStats = null;
  let builderBestEngine = null;
  let formationFormOpen = false;
  let replayPlaying = false;
  let replayProgress = 100; // 0..100
  let blindMode = false;
  let blindRevealedRaces = new Set();
  let leaderboardData = null;
  let crownedByRace = new Map();
  let chamberOpenNoteSec = null;
  let chamberDemoNotes = [];
  let chamberDemoResolved = new Map();
  let chamberDemoLocked = new Set();
  let chamberDemoAutonomy = 'balanced';
  let chamberPruneMode = false; // Physarum high-signal pruning toggle
  let chamberSocraticMode = 'parallel'; // 'parallel' (Diverge) | 'debate' (Challenge) | 'critique' (Converge)
  let quotaData = null;
  let quotaDrawerOpen = false;
  let quotaRefreshing = false;
  let quotaBusy = false;
  let quotaReqSeq = 0;
  const raceStateKey = (taskId, raceId) => `${taskId || ''}:${raceId || ''}`;
  const SIGILS = ['◈', '{}', '◇', '⌖', 'λ', 'Ω', 'Δ', '◎'];
  const EMOJI_SIGIL_MAP = { '⚡': 'Δ', '⛨': '⌖', '⚔': '◈', '⚒': '⌘', '☀': '◎', '⚖': '◇', '⚠': '!' };
  const cleanSigil = (s, fallback = '◈') => {
    const raw = String(s || '').trim();
    if (!raw) return fallback;
    if (EMOJI_SIGIL_MAP[raw]) return EMOJI_SIGIL_MAP[raw];
    if (/[\u{1F300}-\u{1FAFF}\u2600-\u27BF\uFE0F]/u.test(raw)) return fallback;
    return raw;
  };

  function rankTierForElo(elo = 1500) {
    const v = Number(elo) || 1500;
    if (v >= 1660) return { id: 'plinian', label: 'Plinian', sigil: '✦' };
    if (v >= 1580) return { id: 'solar', label: 'Solar', sigil: '◎' };
    if (v >= 1520) return { id: 'aether', label: 'Aether', sigil: '◈' };
    if (v >= 1450) return { id: 'obsidian', label: 'Obsidian', sigil: '◆' };
    return { id: 'iron', label: 'Iron', sigil: '◇' };
  }

  function playTactileCue(kind = 'completed') {
    try {
      const cfg = window.G0DAlerts?.get?.();
      if (cfg && cfg.soundsEnabled && !cfg.muted) {
        window.G0DAlerts.playSound(kind, { force: false });
      }
    } catch {}
  }

  function computeSquadSynergy(slugs) {
    const allAgents = rosterData?.agents?.length ? rosterData.agents : DEFAULT_STARTER_AGENTS;
    const picked = [...slugs].map(s => allAgents.find(a => a.slug === s)).filter(Boolean);
    if (!picked.length) return { ovr: 0, tier: rankTierForElo(1500), families: 0, specs: [], hint: 'Pick 1–4 specialists' };
    const specs = [...new Set(picked.map(a => String(a.primarySpecialty || 'general').replace(/_/g, ' ')))];
    const engines = new Set(picked.map(a => a.engineLabel || a.resolvedProviderId || a.slug));
    const rated = picked.every(agent => Number.isFinite(agent.stats?.overall));
    const avgOvr = rated ? Math.round(picked.reduce((sum, agent) => sum + agent.stats.overall, 0) / picked.length) : null;
    const estElo = 1380 + Math.round((avgOvr - 70) * 10);
    const diversityBonus = engines.size >= 3 ? '+3 Family Synergy' : engines.size === 2 ? '+2 Dual-Family' : 'Single Engine';
    return { ovr: avgOvr ?? 'N/A', tier: rated ? rankTierForElo(estElo) : { id: 'unknown', sigil: '◇', label: 'Unrated' }, families: engines.size, specs, diversityBonus };
  }

  const esc = (s) => String(s ?? '')
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');

  const scoreText = value => Number.isFinite(value) && value >= 0 && value <= 100 ? String(value) : 'N/A';
  function statsTier(stats) {
    if (scoreText(stats?.overall) === 'N/A') return '';
    const score = stats.overall;
    // Same bands as computeAgentStats in src/conclave-roster.mjs. A stale or
    // contradictory grade must not appear beside an updated numeric score.
    const expected = score >= 93 ? 'S+' : score >= 88 ? 'S' : score >= 82 ? 'A+' : score >= 75 ? 'A' : 'B';
    return stats.tier === expected ? expected : '';
  }

  const fmtTokens = (n) => {
    const v = Number(n || 0);
    if (!v) return '';
    return v >= 1000 ? `~${(v / 1000).toFixed(1)}k tok` : `~${v} tok`;
  };
  const fmtCost = (usd) => {
    const v = Number(usd || 0);
    if (!v) return 'Free';
    if (v < 0.001) return '<$0.001';
    return `$${v.toFixed(3)}`;
  };

  const fmtMs = (ms) => {
    const n = Number(ms || 0);
    if (!n || n < 0) return '0.0s';
    if (n < 1000) return `${Math.round(n)}ms`;
    if (n < 60000) return `${(n / 1000).toFixed(1)}s`;
    return `${Math.floor(n / 60000)}m ${Math.round((n % 60000) / 1000)}s`;
  };

  const shortModel = (label) => {
    if (!label) return 'Auto';
    return String(label).replace(/\s*·\s*(OpenRouter|Venice|Anthropic|OpenAI|Gemini|Nous).*$/i, '').slice(0, 24);
  };

  const EXPAND_SVG = '<svg width="14" height="14" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12.5 4h3.5v3.5M7.5 16H4v-3.5M16 4l-4.5 4.5M4 16l4.5-4.5"/></svg>';
  const RESTORE_SVG = '<svg width="14" height="14" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M15.5 8.5H12V5M4.5 11.5H8V15M12 8.5l4-4M8 11.5l-4 4"/></svg>';
  const CLOSE_SVG = '<svg width="14" height="14" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" aria-hidden="true"><path d="M5.5 5.5l9 9M14.5 5.5l-9 9"/></svg>';

  const roleColor = roleColorForTheme;
  const statusInfo = (status) => {
    const key = String(status || 'queued').toLowerCase();
    return Object.hasOwn(STATUS_META, key) ? STATUS_META[key] : STATUS_META.queued;
  };

  function dockEl() { return document.getElementById('conclave-dock'); }

  function ensureShell() {
    const dock = dockEl();
    if (!dock || dock.dataset.conclaveInit) return dock;
    dock.dataset.conclaveInit = '1';
    dock.innerHTML = `
      <div id="conclave-resize-handle" class="conclave-resize-handle" role="separator" aria-orientation="vertical" aria-label="Resize Conclave panel" title="Drag to resize · Double-click to reset" tabindex="0"></div>
      <header class="conclave-header">
        <div class="conclave-title-wrap">
          <span class="conclave-sigil" aria-hidden="true"><svg width="14" height="14" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><circle cx="10" cy="4.5" r="2.2"/><circle cx="4.8" cy="14.5" r="2.2"/><circle cx="15.2" cy="14.5" r="2.2"/><path d="M8.8 6.4 6 12.6M11.2 6.4 14 12.6M7 14.5h6"/></svg></span>
          <div class="conclave-title-copy">
            <h2 class="conclave-title">Conclave</h2>
            <p class="conclave-subtitle" id="conclave-subtitle"></p>
          </div>
        </div>
        <div class="conclave-header-controls">
          <button type="button" class="button button-quiet" id="conclave-race-btn" aria-controls="ultra-popover" aria-expanded="false" aria-haspopup="dialog" title="Open Smart Router to compare answers">Race</button>
          <button type="button" class="button button-quiet hidden" id="conclave-new-mission-btn" title="Configure and launch another Conclave mission">+ New</button>
          <button type="button" class="button button-quiet conclave-demo-toggle" id="conclave-demo-btn" title="Preview an interactive multi-agent constellation">Preview</button>
          <button type="button" class="icon-button conclave-expand-btn" id="conclave-expand" title="Expand or restore Conclave" aria-label="Expand Conclave" aria-pressed="false">${EXPAND_SVG}</button>
          <button type="button" class="icon-button" id="conclave-close" title="Close Conclave" aria-label="Close Conclave">${CLOSE_SVG}</button>
        </div>
      </header>
      <div class="conclave-nav-bar">
        <div class="conclave-lenses" role="tablist" aria-label="Conclave views">
          <button type="button" class="conclave-lens" role="tab" aria-selected="false" id="conclave-tab-chamber" aria-controls="conclave-view-chamber" tabindex="-1" data-conclave-lens="chamber">Chamber<span class="chamber-dec-badge hidden" id="conclave-chamber-badge"></span></button>
          <button type="button" class="conclave-lens active" role="tab" aria-selected="true" id="conclave-tab-stage" aria-controls="conclave-view-stage" tabindex="0" data-conclave-lens="stage">Stage</button>
          <button type="button" class="conclave-lens" role="tab" aria-selected="false" id="conclave-tab-apps" aria-controls="conclave-view-apps" tabindex="-1" data-conclave-lens="apps" title="Message Codex, Claude Code or Antigravity · /harness">Connected apps</button>
          <button type="button" class="conclave-lens" role="tab" aria-selected="false" id="conclave-tab-cards" aria-controls="conclave-view-cards" tabindex="-1" data-conclave-lens="cards">Cards</button>
          <button type="button" class="conclave-lens" role="tab" aria-selected="false" id="conclave-tab-timeline" aria-controls="conclave-view-timeline" tabindex="-1" data-conclave-lens="timeline">Timeline</button>
          <button type="button" class="conclave-lens" role="tab" aria-selected="false" id="conclave-tab-roster" aria-controls="conclave-view-roster" tabindex="-1" data-conclave-lens="roster">Roster</button>
          <button type="button" class="conclave-lens" role="tab" aria-selected="false" id="conclave-tab-ranks" aria-controls="conclave-view-ranks" tabindex="-1" data-conclave-lens="ranks">Ranks</button>
        </div>
      </div>
      <div class="conclave-fuel-bar" id="conclave-fuel-bar" aria-label="Weekly harness fuel and orchestration controls"></div>
      <section class="conclave-quota-drawer hidden" id="conclave-quota-drawer" aria-label="Weekly subscription pacing and harness orchestration settings"></section>
      <div class="conclave-telemetry-bar" id="conclave-telemetry-bar">
        <span class="conclave-mode-pill" id="conclave-mode-pill">Standby</span>
        <div class="conclave-stat"><span class="conclave-stat-label">Active</span><strong id="conclave-stat-active">0</strong></div>
        <div class="conclave-stat"><span class="conclave-stat-label">Done</span><strong id="conclave-stat-done">0</strong></div>
        <div class="conclave-stat"><span class="conclave-stat-label" id="conclave-calls-label">Calls</span><strong id="conclave-stat-calls">0</strong></div>
        <div class="conclave-stat"><span id="conclave-conflicts-label" class="conclave-stat-label">Overlaps</span><strong id="conclave-stat-conflicts">0</strong></div>
        <div class="conclave-stat hidden" id="conclave-stat-cost-wrap"><span class="conclave-stat-label">Cost</span><strong id="conclave-stat-cost">$0.000</strong></div>
      </div>
      <div class="conclave-replay-bar hidden" id="conclave-replay-bar" aria-label="Conclave Time-Travel Replay">
        <button type="button" class="button button-quiet conclave-replay-btn" id="conclave-replay-toggle">▶ Replay 4×</button>
        <input type="range" class="conclave-replay-scrub" id="conclave-replay-scrub" min="0" max="100" value="100" aria-label="Scrub replay timeline">
        <span class="conclave-replay-time" id="conclave-replay-time">LIVE</span>
      </div>
      <div class="conclave-approval-strip hidden" id="conclave-approval-strip" role="alert">
        <div class="conclave-approval-copy">
          <span class="conclave-approval-badge">Approval Needed</span>
          <code id="conclave-approval-tool"></code>
          <span id="conclave-approval-reason"></span>
        </div>
        <div class="conclave-approval-btns">
          <button type="button" class="button button-primary" data-conclave-approve="once">Allow once</button>
          <button type="button" class="button button-danger" data-conclave-approve="deny">Deny</button>
        </div>
      </div>
      <div class="conclave-stage-body">
        <section class="conclave-view conclave-chamber-view hidden" id="conclave-view-chamber" role="tabpanel" aria-labelledby="conclave-tab-chamber"></section>
        <section class="conclave-view conclave-stage-view" id="conclave-view-stage" role="tabpanel" aria-labelledby="conclave-tab-stage">
          <canvas id="conclave-canvas" class="conclave-canvas" role="img" aria-label="Worker constellation. Select workers using the buttons below."></canvas>
          <div class="conclave-standby-bar hidden" id="conclave-standby-bar">
            <div class="clp-head">
              <h3 class="clp-title">New Conclave</h3>
              <div class="clp-head-actions">
                <button type="button" class="button button-quiet clp-cast-btn" id="conclave-auto-cast" title="Generate bespoke specialist personas tailored to your mission">✦ Auto-Cast</button>
                <button type="button" class="button button-quiet clp-auto-btn" id="conclave-auto-pick" title="Match saved Roster specialists to your mission">Match Roster</button>
              </div>
            </div>
            <div class="conclave-plays-bar" id="conclave-plays-bar" aria-label="Cross-harness playbooks and mentions"></div>
            <textarea id="conclave-mission-input" class="clp-mission-input" rows="3" maxlength="4000" placeholder="What should your team tackle? (e.g. Audit our auth flow and write a refactor plan…)" aria-label="Conclave mission goal"></textarea>
            <div id="conclave-workflow-picker"></div>
            <div class="clp-cast-room hidden" id="conclave-cast-room" aria-live="polite"></div>
            <div class="clp-templates" id="conclave-templates" aria-label="Long-form task starters">
              ${LONG_FORM_TEMPLATES.map(t => `<button type="button" class="clp-tpl-chip" data-conclave-template="${esc(t.id)}" aria-pressed="false" title="${esc(t.prompt)}">${esc(t.label)}</button>`).join('')}
            </div>
            <div class="clp-row clp-roster-row" id="conclave-roster-row">
              <div class="clp-section-label"><span>Specialists</span><span class="clp-team-meta" id="conclave-team-meta">Auto-matched</span></div>
              <div class="clp-team-pills" id="conclave-team-pills" role="group" aria-label="Select specialists"></div>
              <div class="conclave-synergy-bar" id="conclave-synergy-bar" aria-live="polite"></div>
            </div>
            <div class="clp-row clp-custom-modes">
              <div class="clp-section-label"><span>Workflow</span></div>
              <div class="clp-mode-tabs" role="group" aria-label="Conclave workflow mode">
                ${CONCLAVE_MODES.map(m => `<button type="button" class="clp-mode-btn ${m.id === launchMode ? 'active' : ''}" data-conclave-mode="${esc(m.id)}" aria-pressed="${m.id === launchMode ? 'true' : 'false'}">${esc(m.label)}</button>`).join('')}
              </div>
              <p class="clp-mode-hint" id="conclave-mode-hint"></p>
            </div>
            <div class="clp-actions">
              <button type="button" class="button button-primary clp-launch-btn" id="conclave-launch-btn">Launch Conclave</button>
              <button type="button" class="button button-quiet clp-stage-btn" id="conclave-stage-to-composer" title="Load orchestrated brief into chat composer to review first">Edit in Chat</button>
              <div class="clp-links">
                <button type="button" class="button button-quiet" data-conclave-preset="roster">Roster</button>
                <button type="button" class="button button-quiet" data-conclave-preset="forge">Forge</button>
              </div>
            </div>
            <div class="conclave-standby-formations hidden" id="conclave-standby-formations"></div>
          </div>
          <div class="conclave-diff-actions hidden" id="conclave-diff-actions"></div>
          <div class="conclave-round-banner hidden" id="conclave-round-banner" aria-live="polite"></div>
          <div class="conclave-convergence-bar hidden" id="conclave-convergence-bar" aria-label="Multi-harness consensus and splits"></div>
          <div class="conclave-live-ticker hidden" id="conclave-live-ticker" aria-label="Workers: inspect and steer"></div>
          <div class="conclave-legend" id="conclave-legend">
            <span><i class="p-dot p-dot-violet"></i>Streaming</span>
            <span><i class="p-dot p-dot-amber"></i>Tool</span>
            <span><i class="p-dot p-dot-gold"></i>GODMODƎ</span>
            <span><i class="p-dot p-dot-sage"></i>Completed</span>
            <span class="conclave-legend-hint">Select a worker to inspect or steer</span>
          </div>
        </section>
        <section class="conclave-view conclave-apps-view hidden" id="conclave-view-apps" role="tabpanel" aria-labelledby="conclave-tab-apps"></section>
        <section class="conclave-view conclave-cards-view hidden" id="conclave-view-cards" role="tabpanel" aria-labelledby="conclave-tab-cards"></section>
        <section class="conclave-view conclave-timeline-view hidden" id="conclave-view-timeline" role="tabpanel" aria-labelledby="conclave-tab-timeline">
          <canvas id="conclave-timeline-canvas" class="conclave-timeline-canvas" role="img" aria-label="Parallel worker timeline. Select workers using the buttons below."></canvas>
          <div id="conclave-timeline-workers" class="conclave-timeline-workers" aria-label="Timeline workers: inspect and steer"></div>
          <div class="conclave-timeline-empty hidden" id="conclave-timeline-empty">No worker runs recorded yet. Launch a council or click <strong>Preview</strong> above.</div>
        </section>
        <section class="conclave-view conclave-roster-view hidden" id="conclave-view-roster" role="tabpanel" aria-labelledby="conclave-tab-roster"></section>
        <section class="conclave-view conclave-ranks-view hidden" id="conclave-view-ranks" role="tabpanel" aria-labelledby="conclave-tab-ranks"></section>
      </div>
      <section class="conclave-inspector hidden" id="conclave-inspector" aria-label="Worker inspector">
        <header class="conclave-inspector-head">
          <div class="conclave-inspector-title">
            <span class="conclave-role-chip" id="pi-role">explore</span>
            <strong id="pi-model">Model</strong>
            <span class="conclave-status-pill" id="pi-status">Streaming</span>
          </div>
          <div class="ct-actions">
            <button type="button" class="button button-secondary hidden" id="pi-control"></button>
            <button type="button" class="button button-secondary hidden" id="pi-delegate" aria-expanded="false" aria-controls="pi-handoff">Delegate</button>
            <button type="button" class="icon-button" id="pi-close" aria-label="Close worker inspector">${CLOSE_SVG}</button>
          </div>
        </header>
        <div class="conclave-inspector-meta" id="pi-meta"></div>
        <div class="conclave-inspector-files hidden" id="pi-files"></div>
        <div class="conclave-inspector-output" id="pi-output" tabindex="0" role="region" aria-label="Worker conversation"></div>
        <div class="ct-handoff hidden" id="pi-handoff">
          <label for="pi-recipient">Delegate to</label>
          <select id="pi-recipient"></select>
          <span id="pi-sharing"></span>
          <button type="button" id="pi-transfer" class="button button-primary hidden">Delegate &amp; resume</button>
        </div>
        <div id="pi-cost" class="cwf-status hidden"></div>
        <form class="conclave-steer-form" id="pi-steer-form" autocomplete="off">
          <input type="text" id="pi-steer-input" placeholder="Steer this worker or redirect its focus…" aria-label="Steer worker" maxlength="1000">
          <button type="submit" class="button button-primary">Steer</button>
          <button type="button" class="button button-secondary hidden" id="pi-retry">Retry</button>
        </form>
      </section>
    `;

    window.G0DWorkerThread.bind(dock, correctReport, async (worker, action, providerId) => {
      const taskId = currentTaskId;
      if (taskId !== window.G0DApp?.getSelectedId() || selectedWorkerId !== worker.workerId || demoMode) return;
      const { crewId, workerId, epoch } = worker;
      await crewAction(action, { crewId, workerId, epoch, providerId });
      if (currentTaskId === taskId) await loadSnapshot(taskId);
    });
    // Wire left-edge drag-to-resize handle for Conclave dock
    (() => {
      const handle = dock.querySelector('#conclave-resize-handle');
      if (!handle) return;
      const STORAGE_KEY = 'g0dc0d3.conclaveWidth';
      let redrawRaf = 0;
      // The separator is keyboard-operable, so expose its current width.
      if (typeof ResizeObserver === 'function') {
        new ResizeObserver(() => {
          const width = Math.round(dock.getBoundingClientRect().width);
          if (!width) return;
          handle.setAttribute('aria-valuemin', '340');
          handle.setAttribute('aria-valuemax', String(Math.max(width, window.innerWidth)));
          handle.setAttribute('aria-valuenow', String(width));
        }).observe(dock);
      }
      const scheduleRedraw = () => {
        if (redrawRaf) return;
        redrawRaf = requestAnimationFrame(() => {
          redrawRaf = 0;
          if (activeLens === 'stage') drawStage();
          if (activeLens === 'timeline') drawTimeline();
        });
      };
      const applyWidth = (px, persist = true) => {
        const shell = document.querySelector('.app-shell');
        const rect = shell ? shell.getBoundingClientRect() : { width: window.innerWidth };
        const sidebarEl = document.getElementById('sidebar');
        const sidebarW = (document.body.classList.contains('sidebar-collapsed') || rect.width <= 900)
          ? 0
          : (sidebarEl ? Math.round(sidebarEl.getBoundingClientRect().width) : 184);
        const maxW = Math.max(340, Math.round(rect.width - sidebarW - 280));
        const clamped = Math.max(340, Math.min(maxW, Math.round(px)));
        document.documentElement.style.setProperty('--conclave-width', `${clamped}px`);
        if (persist) {
          try { localStorage.setItem(STORAGE_KEY, String(clamped)); } catch {}
        }
        scheduleRedraw();
        return clamped;
      };
      const resetWidth = () => {
        document.documentElement.style.removeProperty('--conclave-width');
        try { localStorage.removeItem(STORAGE_KEY); } catch {}
        scheduleRedraw();
      };
      const syncSavedWidthToViewport = () => {
        if (isExpanded) return;
        try {
          const saved = parseFloat(localStorage.getItem(STORAGE_KEY) || '');
          if (Number.isFinite(saved) && saved >= 340) {
            applyWidth(saved, false);
          }
        } catch {}
      };
      syncSavedWidthToViewport();
      window.addEventListener('resize', syncSavedWidthToViewport);
      if (typeof MutationObserver === 'function') {
        const bodyObs = new MutationObserver(syncSavedWidthToViewport);
        bodyObs.observe(document.body, { attributes: true, attributeFilter: ['class'] });
      }
      let dragging = false;
      let pointerId = null;
      const updateFromClientX = (clientX) => {
        const shell = document.querySelector('.app-shell');
        const rect = shell ? shell.getBoundingClientRect() : { left: 0, width: window.innerWidth };
        applyWidth(rect.left + rect.width - clientX, true);
      };
      handle.addEventListener('pointerdown', (e) => {
        if (e.button !== 0 || isExpanded) return;
        e.preventDefault();
        dragging = true;
        pointerId = e.pointerId;
        document.body.classList.add('is-resizing-conclave');
        try { handle.setPointerCapture(pointerId); } catch {}
      });
      handle.addEventListener('pointermove', (e) => {
        if (!dragging || e.pointerId !== pointerId) return;
        updateFromClientX(e.clientX);
      });
      const finishDrag = (e) => {
        if (!dragging || (e && e.pointerId !== pointerId)) return;
        dragging = false;
        document.body.classList.remove('is-resizing-conclave');
        try { handle.releasePointerCapture(pointerId); } catch {}
        pointerId = null;
      };
      handle.addEventListener('pointerup', finishDrag);
      handle.addEventListener('pointercancel', finishDrag);
      handle.addEventListener('dblclick', (e) => {
        e.preventDefault();
        resetWidth();
      });
      handle.addEventListener('keydown', (e) => {
        if (isExpanded) return;
        const cur = Math.round(dock.getBoundingClientRect().width);
        if (e.key === 'ArrowLeft') { e.preventDefault(); applyWidth(cur + 32, true); }
        else if (e.key === 'ArrowRight') { e.preventDefault(); applyWidth(cur - 32, true); }
        else if (e.key === 'Home') { e.preventDefault(); resetWidth(); }
      });
    })();

    dock.addEventListener('change', (e) => {
      const modelSel = e.target.closest('[data-cast-model]');
      if (modelSel) {
        const slug = modelSel.dataset.castModel;
        const p = castPersonas.find(item => item.slug === slug);
        if (p) {
          const nextId = String(modelSel.value || '').trim();
          const picked = castProviders.find(pr => pr.id === nextId);
          p.providerId = nextId || null;
          p.modelLabel = picked?.label || nextId || p.baseRole;
        }
        return;
      }
    });

    dock.addEventListener('input', (e) => {
      const castEdit = e.target.closest('[data-cast-edit]');
      if (castEdit) {
        const slug = castEdit.dataset.castSlug;
        const field = castEdit.dataset.castEdit;
        const p = castPersonas.find(item => item.slug === slug);
        if (p && ['name', 'stance', 'veto'].includes(field)) {
          p[field] = String(castEdit.value || '').slice(0, field === 'name' ? 64 : 220);
        }
        return;
      }
      if (e.target.id === 'conclave-reserve-floor') {
        const val = Number(e.target.value);
        const out = document.getElementById('conclave-reserve-floor-val');
        if (out && Number.isFinite(val)) out.textContent = `${val}%`;
        return;
      }
      if (e.target.id === 'chamber-nudge-input') {
        const scope = chamberDraftScope();
        if (e.target.value) chamberNudgeDrafts.set(scope, e.target.value);
        else chamberNudgeDrafts.delete(scope);
        return;
      }
      if (e.target.id === 'chamber-socratic-input') {
        const scope = chamberDraftScope();
        if (e.target.value) chamberSocraticDrafts.set(scope, e.target.value);
        else chamberSocraticDrafts.delete(scope);
        return;
      }
      if (e.target.dataset?.chamberNoteInput) {
        const key = chamberNoteDraftKey(e.target.dataset.chamberNoteInput);
        if (e.target.value) chamberNoteDrafts.set(key, e.target.value);
        else chamberNoteDrafts.delete(key);
        return;
      }
    });

    dock.addEventListener('change', (e) => {
      if (e.target.id === 'conclave-reserve-floor') {
        const val = Math.max(0, Math.min(80, Math.round(Number(e.target.value) || 0)));
        void updateQuotaPolicy({ reserveFloorPct: val });
        return;
      }
      if (e.target.id === 'conclave-dialect-toggle') {
        void updateQuotaPolicy({ preferNativeDialect: Boolean(e.target.checked) });
        return;
      }
      const floorInput = e.target.closest?.('[data-conclave-harness-floor]');
      if (floorInput) {
        const hid = floorInput.dataset.conclaveHarnessFloor;
        const raw = String(floorInput.value ?? '').trim();
        if (hid) {
          if (raw === '') {
            void updateQuotaPolicy({ harnessFloors: { [hid]: null } });
          } else {
            const val = Math.max(0, Math.min(80, Math.round(Number(raw) || 0)));
            void updateQuotaPolicy({ harnessFloors: { [hid]: val } });
          }
        }
        return;
      }
    });

    dock.addEventListener('click', (e) => {
      const lensBtn = e.target.closest('[data-conclave-lens]');
      if (lensBtn) { setLens(lensBtn.dataset.conclaveLens); return; }
      if (e.target.closest('#conclave-pacing-btn') || e.target.closest('[data-conclave-quota-chip]')) {
        quotaDrawerOpen = !quotaDrawerOpen;
        renderFuelBar();
        renderQuotaDrawer();
        return;
      }
      if (e.target.closest('#conclave-quota-close')) {
        quotaDrawerOpen = false;
        renderFuelBar();
        renderQuotaDrawer();
        return;
      }
      if (e.target.closest('#conclave-quota-refresh')) {
        void loadQuotas(true);
        return;
      }
      if (e.target.closest('#conclave-orchestrator-toggle')) {
        const cur = quotaData?.policy?.orchestratorEnabled !== false;
        void updateQuotaPolicy({ orchestratorEnabled: !cur });
        return;
      }
      const paceChoice = e.target.closest('[data-conclave-pacing-mode]');
      if (paceChoice) {
        void updateQuotaPolicy({ mode: paceChoice.dataset.conclavePacingMode });
        return;
      }
      const playBtn = e.target.closest('[data-conclave-playbook]');
      if (playBtn) {
        applyPlaybook(playBtn.dataset.conclavePlaybook);
        return;
      }
      const mentionBtn = e.target.closest('[data-conclave-mention]');
      if (mentionBtn) {
        insertHarnessMention(mentionBtn.dataset.conclaveMention);
        return;
      }
      if (e.target.closest('#conclave-arbitrate-btn')) {
        stageArbitrationBrief();
        return;
      }
      if (e.target.closest('#conclave-close')) { close(); return; }
      if (e.target.closest('#conclave-expand')) { toggleExpand(); return; }
      if (e.target.closest('#pi-close')) { selectWorker(null); return; }
      const report = e.target.closest('[data-team-worker]');
      if (report) { selectWorker(report.dataset.teamWorker); return; }
      if (e.target.closest('[data-team-reuse]')) {
        const cs = data?.conclaveSession;
        if (cs?.workflowId === 'lead-team' && window.G0DConclaveWorkflows?.reuseTeam(cs.specialists)) {
          selectWorker(null);
          forceShowLaunchpad = true;
          renderAll();
          dock.querySelector('#conclave-mission-input')?.focus();
        }
        return;
      }
      if (e.target.closest('#pi-retry')) { void correctReport('retry'); return; }
      if (e.target.closest('[data-team-synthesize]')) { void correctReport('synthesize'); return; }
      const crewLaunch = e.target.closest('[data-crew-launch]');
      if (crewLaunch) { void startCodingCrew(crewLaunch); return; }
      if (e.target.closest('[data-stage-review]')) { if (currentTaskId === window.G0DApp?.getSelectedId()) void openCrewReview(); return; }
      const control = e.target.closest('[data-stage-crew]');
      if (control && currentTaskId === window.G0DApp?.getSelectedId()) { void crewAction(control.dataset.stageCrew); return; }
      if (e.target.closest('#conclave-demo-btn')) { forceShowLaunchpad = false; toggleDemo(); return; }
      if (e.target.closest('#chamber-preview-btn')) {
        forceShowLaunchpad = false;
        if (!demoMode) toggleDemo();
        setLens('chamber');
        return;
      }
      const autoBtn = e.target.closest('[data-chamber-autonomy]');
      if (autoBtn) {
        void setChamberAutonomy(autoBtn.dataset.chamberAutonomy);
        return;
      }
      const noteToggle = e.target.closest('[data-chamber-note-open]');
      if (noteToggle) {
        const sid = noteToggle.dataset.chamberNoteOpen;
        chamberOpenNoteSec = chamberOpenNoteSec === sid ? null : sid;
        renderChamber();
        if (chamberOpenNoteSec) {
          const safeSid = typeof CSS !== 'undefined' && CSS.escape ? CSS.escape(chamberOpenNoteSec) : chamberOpenNoteSec.replace(/["\\]/g, '\\$&');
          dock.querySelector(`[data-chamber-note-input="${safeSid}"]`)?.focus();
        }
        return;
      }
      if (e.target.closest('#chamber-resume-btn')) {
        void resumeGatedConclave();
        return;
      }
      const lockBtn = e.target.closest('[data-chamber-lock]');
      if (lockBtn) {
        void toggleChamberLock(lockBtn.dataset.chamberLock, lockBtn.dataset.chamberWorker || 'orchestrator');
        return;
      }
      const decBtn = e.target.closest('[data-chamber-decide]');
      if (decBtn) {
        void handleChamberDecision(decBtn);
        return;
      }
      const socModeBtn = e.target.closest('[data-chamber-socratic-mode]');
      if (socModeBtn) {
        chamberSocraticMode = socModeBtn.dataset.chamberSocraticMode || 'parallel';
        renderChamber();
        return;
      }
      const starterBtn = e.target.closest('[data-chamber-starter]');
      if (starterBtn) {
        const inp = dock.querySelector('#chamber-socratic-input');
        if (inp) {
          inp.value = starterBtn.dataset.chamberStarter || '';
          inp.focus();
        }
        return;
      }
      const ribNode = e.target.closest('[data-chamber-focus-sec]');
      if (ribNode) {
        const sid = ribNode.dataset.chamberFocusSec;
        const safeSid = typeof CSS !== 'undefined' && CSS.escape ? CSS.escape(sid) : String(sid || '').replace(/["\\]/g, '\\$&');
        const secEl = dock.querySelector(`[data-chamber-section="${safeSid}"]`);
        if (secEl) {
          secEl.scrollIntoView({ behavior: 'smooth', block: 'center' });
          secEl.classList.remove('is-flash');
          void secEl.offsetWidth;
          secEl.classList.add('is-flash');
        }
        return;
      }
      if (e.target.closest('#chamber-prune-toggle')) {
        chamberPruneMode = !chamberPruneMode;
        renderChamber();
        return;
      }
      if (e.target.closest('#chamber-reset-demo')) {
        chamberDemoNotes = [];
        chamberDemoResolved = new Map();
        chamberDemoLocked = new Set();
        chamberOpenNoteSec = null;
        renderChamber();
        updateChamberBadge();
        return;
      }
      if (e.target.closest('#conclave-new-mission-btn')) { forceShowLaunchpad = !forceShowLaunchpad; setLens('stage'); renderAll(); if (forceShowLaunchpad) document.getElementById('conclave-mission-input')?.focus(); return; }
      if (e.target.closest('#conclave-replay-toggle')) { toggleReplay(); return; }
      if (e.target.closest('[data-conclave-blind-toggle]')) {
        blindMode = !blindMode;
        if (data?.arena?.raceId) {
          const rKey = raceStateKey(currentTaskId, data.arena.raceId);
          if (blindMode) blindRevealedRaces.delete(rKey);
          else blindRevealedRaces.add(rKey);
        }
        renderCards();
        if (activeLens === 'stage') drawStage();
        return;
      }
      const crownBtn = e.target.closest('[data-conclave-crown]');
      if (crownBtn) {
        crownContender(crownBtn.dataset.conclaveCrown, crownBtn.dataset.conclaveRaceId || null);
        return;
      }
      if (e.target.closest('[data-conclave-copy-match]')) {
        copyMatchCard();
        return;
      }
      if (e.target.closest('#conclave-ranks-refresh')) {
        loadLeaderboard();
        return;
      }
      const preset = e.target.closest('[data-conclave-preset]');
      if (preset) { triggerPreset(preset.dataset.conclavePreset); return; }
      const tplBtn = e.target.closest('[data-conclave-template]');
      if (tplBtn) { applyLaunchTemplate(tplBtn.dataset.conclaveTemplate); return; }
      const teamChip = e.target.closest('[data-launch-agent]');
      if (teamChip) { toggleLaunchAgent(teamChip.dataset.launchAgent); return; }
      const modeBtn = e.target.closest('[data-conclave-mode]');
      if (modeBtn) { setLaunchMode(modeBtn.dataset.conclaveMode); return; }
      if (e.target.closest('#conclave-auto-cast') || e.target.closest('#conclave-recast-btn')) {
        void runAutoCastPersonas();
        return;
      }
      if (e.target.closest('#conclave-add-cast-btn')) {
        if (castPersonas.length < 4) {
          const idx = castPersonas.length + 1;
          const pr = castProviders.length ? castProviders[castPersonas.length % castProviders.length] : null;
          const slug = `custom-seat-${Date.now().toString(36).slice(-4)}`;
          castPersonas.push({
            slug,
            name: `Specialist ${idx}`,
            sigil: '◇',
            baseRole: 'reviewer',
            providerId: pr?.id || '',
            modelLabel: pr?.label || '',
            stance: '',
            veto: '',
          });
          renderCastRoom();
          renderLaunchpadControls();
          const newInput = document.querySelector(`.clp-cast-name-input[data-cast-slug="${CSS.escape(slug)}"]`);
          if (newInput) { newInput.focus(); newInput.select(); }
        }
        return;
      }
      if (e.target.closest('#conclave-clear-cast-btn')) {
        cancelInFlightCast();
        castPersonas = [];
        castSource = '';
        renderCastRoom();
        renderLaunchpadControls();
        return;
      }
      const removeCastBtn = e.target.closest('[data-cast-remove]');
      if (removeCastBtn) {
        const slug = removeCastBtn.dataset.castRemove;
        castPersonas = castPersonas.filter(p => p.slug !== slug);
        renderCastRoom();
        renderLaunchpadControls();
        return;
      }
      const saveCastBtn = e.target.closest('[data-cast-save]');
      if (saveCastBtn) {
        void promoteCastPersonaToRoster(saveCastBtn.dataset.castSave);
        return;
      }
      if (e.target.closest('#conclave-auto-pick')) {
        cancelInFlightCast();
        activeTemplateId = null;
        launchManualTeam = false;
        launchManualMode = false;
        castPersonas = [];
        castSource = '';
        renderCastRoom();
        applyAutoRecommendation(launchMission || document.getElementById('conclave-mission-input')?.value || '');
        if (typeof window.toast === 'function') window.toast('Auto-matched specialists to your mission.');
        return;
      }
      if (e.target.closest('#conclave-launch-btn')) { launchConclaveFromPad({ autoSend: true }); return; }
      if (e.target.closest('#conclave-stage-to-composer')) { launchConclaveFromPad({ autoSend: false }); return; }
      const formLaunch = e.target.closest('[data-formation-launch]');
      if (formLaunch) { deployFormation(formLaunch.dataset.formationLaunch); return; }
      const formDel = e.target.closest('[data-formation-delete]');
      if (formDel) { e.stopPropagation(); deleteFormation(formDel.dataset.formationDelete); return; }
      const review = e.target.closest('[data-diff-review]');
      if (review) { reviewPatch(review.dataset.diffWt, review.dataset.diffReview); return; }
      const cardBtn = e.target.closest('[data-conclave-select]');
      if (cardBtn) { selectWorker(cardBtn.dataset.conclaveSelect); return; }
      const tickerRow = e.target.closest('[data-ticker-select]');
      if (tickerRow) { selectWorker(tickerRow.dataset.tickerSelect); return; }
      const approveBtn = e.target.closest('[data-conclave-approve]');
      if (approveBtn) { resolveApprovalFromConclave(approveBtn.dataset.conclaveApprove); return; }
      if (e.target.closest('#roster-forge-new')) { openBuilder(null); return; }
      if (e.target.closest('#roster-deploy-squad')) { deploySelectedSquad(); return; }
      if (e.target.closest('#roster-save-formation-toggle')) { if (builderOpen && builderDraft) syncDraftTextFieldsFromDom(); formationFormOpen = !formationFormOpen; renderRosterView(); return; }
      if (e.target.closest('#rf-cancel')) { if (builderOpen && builderDraft) syncDraftTextFieldsFromDom(); formationFormOpen = false; renderRosterView(); return; }
      const harnessChip = e.target.closest('[data-roster-harness]');
      if (harnessChip) { openBuilderForHarness(harnessChip.dataset.rosterHarness); return; }
      const archBtn = e.target.closest('[data-pb-archetype]');
      if (archBtn) { applyArchetypeToDraft(archBtn.dataset.pbArchetype); return; }
      const sigilBtn = e.target.closest('[data-pb-sigil]');
      if (sigilBtn && builderDraft) { syncDraftTextFieldsFromDom(); builderDraft.sigil = sigilBtn.dataset.pbSigil; renderRosterView(); return; }
      if (e.target.closest('#pb-best-fit')) { applyBestFitEngine(); return; }
      if (e.target.closest('#pb-cancel')) { builderOpen = false; renderRosterView(); return; }
      if (e.target.closest('#pb-delete') && builderDraft?.slug) { deleteRosterAgent(builderDraft.slug); return; }
      const editAg = e.target.closest('[data-roster-edit]');
      if (editAg) { openBuilder(editAg.dataset.rosterEdit); return; }
      const sqBtn = e.target.closest('[data-roster-squad]');
      if (sqBtn) { toggleSquadMember(sqBtn.dataset.rosterSquad); return; }
      const spawnAg = e.target.closest('[data-roster-spawn]');
      if (spawnAg) { deploySingleAgent(spawnAg.dataset.rosterSpawn); return; }
    });

    dock.addEventListener('change', (e) => {
      if (!builderOpen || !builderDraft) return;
      if (e.target.id === 'pb-engine') {
        const val = e.target.value || '';
        if (val.startsWith('api::')) {
          builderDraft.engineType = 'api';
          builderDraft.providerId = val.slice(5);
          builderDraft.harnessId = null;
          builderDraft.harnessCommand = '';
        } else if (val.startsWith('harness::')) {
          builderDraft.engineType = 'harness';
          builderDraft.harnessId = val.slice(9);
          const h = (rosterData?.harnesses || []).find(x => x.id === builderDraft.harnessId);
          builderDraft.providerId = h?.providerId || null;
          builderDraft.harnessCommand = h?.command || '';
        } else if (val === 'custom_cli') {
          builderDraft.engineType = 'custom_cli';
          builderDraft.providerId = null;
          builderDraft.harnessId = null;
        } else {
          builderDraft.engineType = 'api';
          builderDraft.providerId = null;
          builderDraft.harnessId = null;
          builderDraft.harnessCommand = '';
        }
        const customWrap = document.getElementById('pb-custom-cmd-wrap');
        if (customWrap) customWrap.classList.toggle('hidden', builderDraft.engineType !== 'custom_cli');
        refreshBuilderStats();
        return;
      }
      if (e.target.id === 'pb-primary') { builderDraft.primarySpecialty = e.target.value; refreshBuilderStats(); return; }
      if (e.target.id === 'pb-secondary') { builderDraft.secondarySpecialty = e.target.value; refreshBuilderStats(); return; }
      if (e.target.id === 'pb-autonomy') { builderDraft.autonomy = e.target.value; return; }
      if (e.target.id === 'pb-effort') { builderDraft.effort = e.target.value; return; }
    });

    dock.addEventListener('input', (e) => {
      if (builderOpen && builderDraft) {
        if (e.target.id === 'pb-name') { builderDraft.name = e.target.value; return; }
        if (e.target.id === 'pb-custom-cmd') { builderDraft.harnessCommand = e.target.value; return; }
        if (e.target.id === 'pb-instructions') { builderDraft.instructions = e.target.value; return; }
      }
      if (e.target.id === 'conclave-mission-input') {
        launchMission = e.target.value;
        if (!launchMission.trim()) {
          activeTemplateId = null;
          launchManualTeam = false;
          launchManualMode = false;
          applyAutoRecommendation('');
          return;
        }
        if (activeTemplateId) {
          const tpl = LONG_FORM_TEMPLATES.find(t => t.id === activeTemplateId);
          if (!tpl || !launchMission.startsWith(tpl.prompt.trim())) {
            activeTemplateId = null;
          } else {
            return;
          }
        }
        if (!launchManualTeam) applyAutoRecommendation(launchMission);
        else renderLaunchpadControls();
        return;
      }
      if (e.target.id === 'conclave-replay-scrub') {
        replayPlaying = false;
        replayProgress = Math.max(0, Math.min(100, Number(e.target.value) || 0));
        updateReplayBar();
        renderLiveTicker();
        if (activeLens === 'stage') drawStage();
        if (activeLens === 'timeline') drawTimeline();
      }
    });

    dock.addEventListener('submit', (e) => {
      const noteForm = e.target.closest('[data-chamber-note-form]');
      if (noteForm) {
        e.preventDefault();
        void submitChamberMarginNote(noteForm);
        return;
      }
      if (e.target.id === 'chamber-nudge-form') {
        e.preventDefault();
        void submitChamberNudge(e.target);
        return;
      }
      if (e.target.id === 'chamber-socratic-form') {
        e.preventDefault();
        const inp = dock.querySelector('#chamber-socratic-input');
        const mission = String(inp?.value || '').trim();
        if (!mission) { inp?.focus(); return; }
        void launchConclaveFromPad({ chamberMission: mission });
        return;
      }
    });

    dock.addEventListener('keydown', (e) => {
      if (isOpenState && activeLens === 'chamber' && !e.repeat && !e.isComposing && !e.metaKey && !e.ctrlKey && !e.altKey) {
        const tag = (e.target?.tagName || '').toLowerCase();
        const modalOpen = Boolean(document.querySelector('dialog[open], [role="dialog"]:not(.hidden)'));
        if (!modalOpen && !e.target?.isContentEditable && tag !== 'input' && tag !== 'textarea' && tag !== 'select') {
          const num = Number(e.key);
          if (num >= 1 && num <= 3) {
            const firstPending = dock.querySelector('#conclave-view-chamber .chamber-dec-card:not(.is-resolved)');
            const btns = firstPending ? [...firstPending.querySelectorAll('[data-chamber-decide]')] : [];
            if (btns[num - 1] && !btns[num - 1].disabled) {
              e.preventDefault();
              btns[num - 1].click();
              return;
            }
          }
        }
      }
      if (e.key === 'Escape' && !e.isComposing) {
        if (chamberOpenNoteSec) {
          e.preventDefault();
          e.stopPropagation();
          const prevSec = chamberOpenNoteSec;
          chamberOpenNoteSec = null;
          renderChamber();
          dock.querySelector(`[data-chamber-note-open="${CSS.escape(prevSec)}"]`)?.focus();
          return;
        }
        if (formationFormOpen) {
          e.preventDefault();
          e.stopPropagation();
          formationFormOpen = false;
          renderRosterView();
          document.getElementById('roster-save-formation-toggle')?.focus();
          return;
        }
        if (forceShowLaunchpad) {
          e.preventDefault();
          e.stopPropagation();
          forceShowLaunchpad = false;
          renderAll();
          return;
        }
        if (builderOpen) {
          e.preventDefault();
          e.stopPropagation();
          builderOpen = false;
          renderRosterView();
          return;
        }
        if (selectedWorkerId) {
          e.preventDefault();
          e.stopPropagation();
          selectWorker(null);
          return;
        }
      }
      if (e.target.id === 'conclave-mission-input' && !e.isComposing && (e.metaKey || e.ctrlKey) && e.key === 'Enter') {
        e.preventDefault();
        launchConclaveFromPad({ autoSend: true });
      }
    });

    dock.addEventListener('submit', (e) => {
      if (e.target.id === 'pb-form') {
        e.preventDefault();
        saveBuilderAgent();
      } else if (e.target.id === 'rf-form') {
        e.preventDefault();
        saveFormationFromForm();
      }
    });

    dock.querySelector('#pi-steer-form')?.addEventListener('submit', async (e) => {
      e.preventDefault();
      const input = dock.querySelector('#pi-steer-input');
      const msg = (input?.value || '').trim();
      if (!msg || !selectedWorkerId) return;
      if (e.target.dataset.report === 'true') {
        const to = window.G0DWorkerThread.recipient();
        await correctReport(to ? 'delegate' : 'followup', msg, to);
        return;
      }
      if (demoMode) {
        const w = (data?.workers || []).find(x => x.workerId === selectedWorkerId);
        if (w) {
          w.streamTail = `${w.streamTail || ''}\n[Operator steer] ${msg}`.trim();
          w.summary = w.streamTail;
        }
        input.value = '';
        renderInspector();
        renderCards();
        if (typeof window.toast === 'function') window.toast(`Steered ${selectedWorkerId} (demo).`);
        return;
      }
      const workerId = selectedWorkerId;
      const taskId = currentTaskId;
      if (!taskId || !workerId || pendingActions.has('pi-steer')) return;
      const submitBtn = dock.querySelector('#pi-steer-form button[type="submit"]');
      pendingActions.add('pi-steer');
      if (submitBtn) submitBtn.disabled = true;
      try {
        const res = await fetch(`/api/tasks/${encodeURIComponent(taskId)}/conclave/steer`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-g0d-request': '1' },
          body: JSON.stringify({ workerId, message: msg }),
        });
        const json = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(json.error || 'Failed to steer worker.');
        if (taskId === currentTaskId && !demoMode) {
          if (workerId === selectedWorkerId && input.value.trim() === msg) input.value = '';
          await loadSnapshot(taskId);
        }
        const showingReceipt = json.target === 'crew_worker' && workerId === selectedWorkerId && taskId === currentTaskId
          && data?.workers.some(w => w.workerId === workerId && w.steerState);
        if (!showingReceipt && typeof window.toast === 'function') {
          window.toast(json.target === 'note'
            ? `Recorded note for ${workerId} (worker is no longer active).`
            : json.state === 'queued' ? 'Instruction queued for the worker’s next turn.' : 'Instruction sent.');
        }
      } catch (err) {
        if (typeof window.toast === 'function') window.toast(err.message || 'Steer failed.');
      } finally {
        pendingActions.delete('pi-steer');
        if (submitBtn) submitBtn.disabled = false;
      }
    });

    dock.querySelector('.conclave-lenses')?.addEventListener('keydown', event => {
      if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
      const tabs = [...dock.querySelectorAll('[data-conclave-lens]')];
      const current = tabs.indexOf(event.target);
      if (current < 0) return;
      event.preventDefault();
      const next = event.key === 'Home' ? 0 : event.key === 'End' ? tabs.length - 1 :
        (current + (event.key === 'ArrowRight' ? 1 : -1) + tabs.length) % tabs.length;
      setLens(tabs[next].dataset.conclaveLens);
      tabs[next].focus();
    });
    document.addEventListener('visibilitychange', () => {
      if (document.hidden) stopLoop(); else startLoop();
    });
    window.matchMedia?.('(prefers-reduced-motion: reduce)')?.addEventListener?.('change', () => {
      stopLoop();
      if (isOpenState && activeLens === 'stage') drawStage();
      startLoop();
    });

    const stageCanvas = dock.querySelector('#conclave-canvas');
    stageCanvas?.addEventListener('mousemove', (e) => {
      const rect = stageCanvas.getBoundingClientRect();
      const mx = e.clientX - rect.left;
      const my = e.clientY - rect.top;
      const hit = stageHitTargets.find(t => Math.hypot(mx - t.x, my - t.y) <= t.r + 6);
      const nextId = hit ? hit.workerId : null;
      if (nextId !== hoveredWorkerId) {
        hoveredWorkerId = nextId;
        stageCanvas.classList.toggle('is-pointer', Boolean(nextId));
        if (motionReduced()) drawStage();
      }
    });
    stageCanvas?.addEventListener('click', (e) => {
      const rect = stageCanvas.getBoundingClientRect();
      const mx = e.clientX - rect.left;
      const my = e.clientY - rect.top;
      const hit = stageHitTargets.find(t => Math.hypot(mx - t.x, my - t.y) <= t.r + 8);
      if (hit) {
        selectWorker(hit.workerId);
      }
    });

    const tlCanvas = dock.querySelector('#conclave-timeline-canvas');
    tlCanvas?.addEventListener('click', (e) => {
      const rect = tlCanvas.getBoundingClientRect();
      const mx = e.clientX - rect.left;
      const my = e.clientY - rect.top;
      const hit = timelineHitTargets.find(t => mx >= t.x && mx <= t.x + t.w && my >= t.y && my <= t.y + t.h);
      if (hit) selectWorker(hit.workerId);
    });

    window.addEventListener('resize', () => {
      if (!isOpenState) return;
      if (activeLens === 'stage') drawStage();
      if (activeLens === 'timeline') drawTimeline();
    });
    window.addEventListener('godmode:privacy-change', () => {
      if (isOpenState) void loadQuotas(false);
    });

    window.G0DConclaveWorkflows?.mount(document.getElementById('conclave-workflow-picker'));
    renderLaunchpadControls();
    return dock;
  }

  async function resolveApprovalFromConclave(decision) {
    if (!currentTaskId || !data?.pendingApproval) return;
    const approval = data.pendingApproval;
    const isFolderGrant = approval.kind === 'folder_grant';
    try {
      const res = await fetch(`/api/tasks/${encodeURIComponent(currentTaskId)}/approval`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-g0d-request': '1' },
        body: JSON.stringify({
          decision,
          approvalId: approval.id,
          argsHash: approval.argsHash,
          resume: true,
        }),
      });
      if (!res.ok) throw new Error('Approval action failed.');
      if (typeof window.toast === 'function') {
        const msg = decision === 'deny'
          ? (isFolderGrant ? 'Folder access denied — resuming.' : 'Denied — resuming with feedback.')
          : approval.kind === 'helper_access' ? 'Allowed for this chat.'
          : decision === 'allow_connection' ? 'Project access granted. Revoke it in Privacy.'
          : (isFolderGrant ? 'Folder access granted for this session — resuming.' : 'Allowed once — resuming.');
        window.toast(msg);
      }
      await loadSnapshot(currentTaskId);
      if (typeof window.refresh === 'function') window.refresh();
    } catch (err) {
      if (typeof window.toast === 'function') window.toast(err.message);
    }
  }

  function triggerPreset(preset) {
    if (preset === 'roster') {
      setLens('roster');
      return;
    }
    if (preset === 'forge') {
      setLens('roster');
      openBuilder(null);
      return;
    }
    const input = document.getElementById('composer-input');
    if (preset === 'research') {
      const prompt = 'Use parallel agent.spawn subagents (explore, reviewer, and uncensored) to simultaneously map the architecture, audit for bugs/security edge cases, and synthesize a concrete action plan.';
      if (input) {
        input.value = prompt;
        input.dispatchEvent(new Event('input', { bubbles: true }));
        input.focus();
      }
      if (typeof window.toast === 'function') window.toast('Parallel Research Squad prompt ready in composer — press Enter to launch.');
      return;
    }
    if (preset === 'crew') {
      const crewBtn = document.querySelector('#task-controls [data-crew-action="start"]');
      if (crewBtn && !crewBtn.disabled) {
        crewBtn.click();
        return;
      }
      if (input) {
        input.value = 'Coordinate a build-and-review pass: spawn an explore subagent to locate target files, implement the changes cleanly, then spawn a reviewer subagent to audit the diff before concluding.';
        input.dispatchEvent(new Event('input', { bubbles: true }));
        input.focus();
      }
      if (typeof window.toast === 'function') window.toast('Code & Review workflow loaded into composer (or attach checks to run an isolated Coding Crew).');
      return;
    }
    if (preset === 'arena') {
      if (typeof window.openSettings === 'function') window.openSettings('autonomy', { scrollTo: '#ultra-router-section' });
      else if (typeof window.toast === 'function') window.toast('Open Settings → Agent behavior to configure Head-to-Head Conclave.');
    }
  }

  function startDemo(initialTick = 1) {
    stopDemo();
    fetchToken += 1;
    demoMode = true;
    replayPlaying = false;
    replayProgress = 100;
    let tick = initialTick;
    data = buildDemoState(tick);
    if (!selectedWorkerId && data.workers[0]) selectedWorkerId = null;
    updateDemoButton();
    renderAll();
    if (!motionReduced()) {
      demoTimer = setInterval(() => {
        if (!demoMode || !isOpenState || replayPlaying) return;
        tick += 1;
        data = buildDemoState(tick);
        renderAll();
      }, 2800);
    }
  }

  function stopDemo() {
    demoMode = false;
    if (demoTimer) { clearInterval(demoTimer); demoTimer = null; }
    updateDemoButton();
  }

  function toggleDemo() {
    if (demoMode) {
      stopDemo();
      if (currentTaskId) loadSnapshot(currentTaskId);
      else { data = null; renderAll(); }
    } else {
      startDemo(1);
    }
  }

  function updateDemoButton() {
    const btn = document.getElementById('conclave-demo-btn');
    if (!btn) return;
    btn.textContent = demoMode ? 'Exit Demo' : 'Preview';
    btn.classList.toggle('is-active', demoMode);
  }

  function toggleExpand() {
    isExpanded = !isExpanded;
    const dock = dockEl();
    dock?.classList.toggle('is-expanded', isExpanded);
    const btn = document.getElementById('conclave-expand');
    if (btn) {
      btn.setAttribute('aria-pressed', String(isExpanded));
      btn.innerHTML = isExpanded ? RESTORE_SVG : EXPAND_SVG;
      btn.title = isExpanded ? 'Restore Conclave panel (Esc)' : 'Expand Conclave stage';
      btn.setAttribute('aria-label', isExpanded ? 'Restore Conclave panel' : 'Expand Conclave stage');
    }
    requestAnimationFrame(() => {
      if (activeLens === 'stage') drawStage();
      if (activeLens === 'timeline') drawTimeline();
    });
  }

  function setLens(lens) {
    activeLens = ['chamber', 'stage', 'apps', 'cards', 'timeline', 'roster', 'ranks'].includes(lens) ? lens : 'stage';
    const dock = dockEl();
    if (!dock) return;
    dock.querySelectorAll('[data-conclave-lens]').forEach(btn => {
      const on = btn.dataset.conclaveLens === activeLens;
      btn.classList.toggle('active', on);
      btn.setAttribute('aria-selected', String(on));
      btn.tabIndex = on ? 0 : -1;
    });
    dock.querySelector('#conclave-view-chamber')?.classList.toggle('hidden', activeLens !== 'chamber');
    dock.querySelector('#conclave-view-stage')?.classList.toggle('hidden', activeLens !== 'stage');
    dock.querySelector('#conclave-view-apps')?.classList.toggle('hidden', activeLens !== 'apps');
    dock.querySelector('#conclave-view-cards')?.classList.toggle('hidden', activeLens !== 'cards');
    dock.querySelector('#conclave-view-timeline')?.classList.toggle('hidden', activeLens !== 'timeline');
    dock.querySelector('#conclave-view-roster')?.classList.toggle('hidden', activeLens !== 'roster');
    dock.querySelector('#conclave-view-ranks')?.classList.toggle('hidden', activeLens !== 'ranks');
    if (activeLens === 'roster') loadRoster(true);
    if (activeLens === 'ranks') loadLeaderboard();
    renderAll();
  }

  function selectWorker(workerId) {
    const prevWorkerId = selectedWorkerId;
    const inspector = document.getElementById('conclave-inspector');
    const wasInInspector = Boolean(inspector && inspector.contains(document.activeElement));
    selectedWorkerId = workerId || null;
    const field = document.getElementById('pi-steer-input');
    if (field && prevWorkerId !== selectedWorkerId) field.value = '';
    renderInspector();
    renderLiveTicker();
    if (activeLens === 'stage') drawStage();
    if (activeLens === 'cards') renderCards();
    if (!selectedWorkerId && wasInInspector && prevWorkerId) {
      const dock = dockEl();
      const target = dock?.querySelector(`[data-team-worker="${CSS.escape(prevWorkerId)}"], [data-conclave-select="${CSS.escape(prevWorkerId)}"], [data-ticker-select="${CSS.escape(prevWorkerId)}"]`);
      target?.focus();
    }
  }

  // Stage follows the latest guided run. Cards and Timeline keep the whole chat.
  function stageSnapshot() {
    const cs = data?.conclaveSession;
    if (activeLens === 'stage' && data?.mode === 'crew' && !demoMode) {
      return { ...data, workers: data.workers.filter(w => w.kind === 'crew'), scopedCrew: true };
    }
    if (activeLens !== 'stage' || data?.mode !== 'swarm' || !cs?.workflowId || !cs.runId || demoMode) return data;
    const all = data.workers || [];
    if (!cs.active && all.findLast(w => w.kind !== 'crew')?.conclaveRunId !== cs.runId) return data;
    if (all.some(w => w.conclaveRunId !== cs.runId && statusInfo(w.status).active)) return data;
    const current = all.filter(w => w.conclaveRunId === cs.runId);
    if (cs.workflowId !== 'lead-team') return { ...data, workers: current, scopedRun: true };
    // Earlier attempts remain on Timeline. A failed follow-up keeps the good report on Stage.
    const workers = cs.specialists.map(s => {
      const report = cs.blackboard.find(e => e.role === s.slug);
      return current.findLast(w => w.role === s.slug && w.canPause && statusInfo(w.status).active)
        || current.find(w => w.workerId === report?.workerId) || current.findLast(w => w.role === s.slug);
    }).filter(Boolean);
    return { ...data, workers, scopedRun: true };
  }

  function canReplay(src = stageSnapshot()) {
    if (!src) return false;
    if (src.mode === 'arena' && src.arena?.status === 'completed') return true;
    if ((src.workers || []).length > 0 && (src.stats?.activeWorkers || 0) === 0) return true;
    return false;
  }

  function toggleReplay() {
    if (!canReplay()) return;
    if (replayPlaying) {
      replayPlaying = false;
    } else {
      if (replayProgress >= 99) replayProgress = 0;
      replayPlaying = true;
      startLoop();
    }
    updateReplayBar();
    if (activeLens === 'stage') drawStage();
    if (activeLens === 'timeline') drawTimeline();
  }

  function updateReplayBar() {
    const bar = document.getElementById('conclave-replay-bar');
    if (!bar) return;
    const show = canReplay() && (activeLens === 'stage' || activeLens === 'timeline');
    bar.classList.toggle('hidden', !show);
    if (!show) return;
    const btn = document.getElementById('conclave-replay-toggle');
    if (btn) {
      btn.textContent = replayPlaying ? '❚❚ Pause' : (replayProgress < 100 ? '▶ Resume 4×' : '▶ Replay 4×');
      btn.classList.toggle('is-active', replayPlaying);
    }
    const scrub = document.getElementById('conclave-replay-scrub');
    if (scrub) scrub.value = String(Math.round(replayProgress));
    const timeEl = document.getElementById('conclave-replay-time');
    if (timeEl) {
      if (replayProgress >= 100 && !replayPlaying) {
        timeEl.textContent = 'DONE · 4×';
      } else {
        const span = computeReplaySpanMs(stageSnapshot());
        timeEl.textContent = `${fmtMs((replayProgress / 100) * span)} / ${fmtMs(span)} · 4×`;
      }
    }
  }

  function resolveWorkerTimes(workers) {
    const parsedStarts = workers.map(wk => {
      const t = wk.startedAt ? Date.parse(wk.startedAt) : NaN;
      return Number.isFinite(t) ? t : null;
    });
    const validStarts = parsedStarts.filter(t => t !== null);
    const anchor = validStarts.length ? Math.min(...validStarts) : Date.now() - Math.max(1200, ...workers.map(w => Number(w.durationMs) || 1200));
    return workers.map((wk, idx) => {
      const dur = Math.max(400, Number(wk.durationMs) || 1200);
      const s = parsedStarts[idx] !== null ? parsedStarts[idx] : anchor;
      const parsedEnd = wk.endedAt ? Date.parse(wk.endedAt) : NaN;
      const e = Number.isFinite(parsedEnd) && parsedEnd >= s ? Math.max(s + 400, parsedEnd) : s + dur;
      return { wk, s, e };
    });
  }

  function computeReplaySpanMs(src) {
    if (!src) return 4000;
    if (src.mode === 'arena' && src.arena?.contenders?.length) {
      return Math.max(1500, ...src.arena.contenders.map(c => Number(c.durationMs) || 2000));
    }
    const ws = src.workers || [];
    if (!ws.length) return 4000;
    const times = resolveWorkerTimes(ws);
    const minT = Math.min(...times.map(t => t.s));
    const maxT = Math.max(...times.map(t => t.e), minT + 1000);
    return Math.max(1200, maxT - minT);
  }

  function getEffectiveData(data = stageSnapshot()) {
    if (!data || !canReplay(data) || (replayProgress >= 100 && !replayPlaying)) return data;
    const frac = Math.max(0, Math.min(1, replayProgress / 100));
    if (data.mode === 'arena' && data.arena) {
      const contenders = (data.arena.contenders || []).map((c) => {
        const maxD = Math.max(1000, ...(data.arena.contenders || []).map(x => x.durationMs || 2000));
        const ratio = Math.min(1, (frac * maxD * 1.12) / Math.max(600, c.durationMs || 2000));
        const revealed = frac >= 0.88;
        return {
          ...c,
          _replayProg: ratio,
          _replayGradeRevealed: revealed,
          status: ratio >= 1 ? c.status : 'streaming',
          isWinner: revealed ? c.isWinner : false,
        };
      });
      return {
        ...data,
        arena: {
          ...data.arena,
          contenders,
          winnerId: frac >= 0.88 ? data.arena.winnerId : null,
          note: frac >= 0.88 ? data.arena.note : (frac >= 0.65 ? 'Blind judge evaluating fidelity, completeness & clarity…' : 'Contenders drafting independently in parallel…'),
          judge: data.arena.judge ? { ...data.arena.judge, status: frac >= 0.88 ? 'completed' : frac >= 0.65 ? 'grading' : 'waiting' } : null,
        },
      };
    }
    const ws = data.workers || [];
    if (!ws.length) return data;
    const times = resolveWorkerTimes(ws);
    const minT = Math.min(...times.map(t => t.s));
    const maxT = Math.max(...times.map(t => t.e), minT + 1000);
    const cursorT = minT + frac * (maxT - minT);
    const projected = ws.map((wk, idx) => {
      const { s, e } = times[idx];
      if (cursorT < s) return { ...wk, status: 'queued', tool: '', isMvp: false, _replayFrac: 0 };
      if (cursorT >= e || frac >= 0.995) return { ...wk, _replayFrac: 1 };
      const localP = (cursorT - s) / Math.max(1, e - s);
      const status = localP < 0.2 ? 'thinking' : (localP < 0.65 && wk.tools?.length) ? 'tool' : 'streaming';
      const tool = status === 'tool' ? (wk.tools[Math.min(wk.tools.length - 1, Math.floor(localP * wk.tools.length))] || wk.tool || 'tool') : '';
      return { ...wk, status, tool, isMvp: false, _replayFrac: localP };
    });
    return { ...data, workers: projected, _replayCursorFrac: frac };
  }

  function shouldAnimate() {
    return isOpenState && !document.hidden && (replayPlaying ||
      (activeLens === 'stage' && !forceShowLaunchpad && !motionReduced() && hasActiveStageMotion(data)));
  }

  function startLoop() {
    if (rafId !== null || !shouldAnimate()) return;
    lastFrameMs = performance.now();
    const tick = (now) => {
      if (!shouldAnimate()) { rafId = null; return; }
      if (now - lastFrameMs < 1000 / 30) { rafId = requestAnimationFrame(tick); return; }
      if (document.hidden) {
        lastFrameMs = now;
        rafId = requestAnimationFrame(tick);
        return;
      }
      const dt = Math.min(0.05, Math.max(0, (now - lastFrameMs) / 1000));
      lastFrameMs = now;
      if (replayPlaying) {
        const spanSec = Math.max(1.2, computeReplaySpanMs(stageSnapshot()) / 1000);
        const speedPctPerSec = Math.max(18, Math.min(55, (400 / spanSec)));
        replayProgress = Math.min(100, replayProgress + dt * speedPctPerSec);
        if (replayProgress >= 100) replayPlaying = false;
        updateReplayBar();
        renderLiveTicker();
        if (activeLens === 'stage') drawStage();
        if (activeLens === 'timeline') drawTimeline();
      } else if (!motionReduced() && activeLens === 'stage') {
        animPhase = (animPhase + dt * 0.72) % 1000;
        drawStage();
      }
      rafId = requestAnimationFrame(tick);
    };
    rafId = requestAnimationFrame(tick);
  }

  function stopLoop() {
    if (rafId !== null) { cancelAnimationFrame(rafId); rafId = null; }
  }

  function open(options = {}) {
    const dock = ensureShell();
    if (!dock) return;
    // Hide all other right-hand docks cleanly so split-screen never collides
    if (typeof window.closeAllRightDocks === 'function') window.closeAllRightDocks({ except: 'conclave' });
    else {
      window.closeArtifactDock?.({ recordDismiss: false });
      if (window.G0DBrowserLive?.isOpen?.()) window.G0DBrowserLive.close();
      window.closeChatCode?.();
    }
    isOpenState = true;
    if (!options.launchpad) forceShowLaunchpad = false;
    dock.classList.remove('hidden');
    document.body.classList.add('conclave-open');
    if (options.lens) setLens(options.lens);
    void loadQuotas(false);
    if (options.demo) startDemo(options.demoTick ?? 1);
    else if (currentTaskId && !demoMode) {
      const taskId = currentTaskId;
      void loadSnapshot(taskId).then(() => {
        if (!options.workerId || taskId !== currentTaskId || !isOpenState || demoMode) return;
        if (!data?.workers?.some(w => w.workerId === options.workerId)) {
          window.toast?.('This worker is outside the recent activity window.');
          return;
        }
        if (!stageSnapshot().workers.some(w => w.workerId === options.workerId)) setLens('timeline');
        selectWorker(options.workerId);
        document.getElementById('pi-close')?.focus({ preventScroll: true });
      });
    } else renderAll();
    updateHeaderBadge();
    startLoop();
    if (options.focus) {
      const input = document.getElementById('conclave-mission-input');
      (input?.getClientRects().length ? input : document.getElementById('conclave-close'))?.focus({ preventScroll: true });
    }
  }

  function close() {
    const dock = dockEl();
    const wasInDock = Boolean(dock && dock.contains(document.activeElement));
    isOpenState = false;
    window.G0DNativeApps.hide();
    forceShowLaunchpad = false;
    replayPlaying = false;
    stopDemo();
    stopLoop();
    if (dock) {
      dock.classList.add('hidden');
      dock.classList.remove('is-expanded');
    }
    isExpanded = false;
    const expBtn = document.getElementById('conclave-expand');
    if (expBtn) {
      expBtn.setAttribute('aria-pressed', 'false');
      expBtn.innerHTML = EXPAND_SVG;
      expBtn.title = 'Expand Conclave stage';
      expBtn.setAttribute('aria-label', 'Expand Conclave stage');
    }
    document.body.classList.remove('conclave-open');
    updateHeaderBadge();
    if (wasInDock) {
      const sidebar = document.getElementById('conclave-sidebar-btn');
      (sidebar && sidebar.getClientRects().length && !sidebar.closest('[inert]') ? sidebar : document.getElementById('conclave-toggle-btn'))?.focus();
    }
  }

  async function toggle(options = {}) {
    const liveTask = options.focus && window.G0DNativeApps.liveTask(currentTaskId);
    if (liveTask && (!isOpenState || activeLens !== 'apps' || liveTask !== currentTaskId)) {
      if (liveTask !== currentTaskId) await selectTask(liveTask);
      if (liveTask === currentTaskId && liveTask === window.G0DApp.getSelectedId()) open({ ...options, lens: 'apps' });
    } else if (isOpenState) close();
    else open(options);
  }

  function updateHeaderBadge() {
    const btn = document.getElementById('conclave-toggle-btn');
    if (!btn) return;
    btn.classList.toggle('is-open', isOpenState);
    btn.setAttribute('aria-pressed', String(isOpenState));
    const badge = btn.querySelector('.conclave-btn-count');
    if (!badge) return;
    const chats = window.G0DNativeApps.active();
    const active = (data?.stats?.activeWorkers || 0) + chats;
    const nav = document.getElementById('conclave-sidebar-btn');
    nav?.setAttribute('aria-expanded', String(isOpenState));
    if (nav) {
      nav.title = chats ? `Conclave — ${chats} running in Connected apps` : 'Conclave — coordinate multiple agents';
      nav.setAttribute('aria-label', nav.title);
    }
    const count = document.getElementById('conclave-nav-count');
    if (count) {
      count.textContent = chats ? active + (isOpenState ? ' live' : ' running') : active ? String(active) : '';
      count.classList.toggle('hidden', !active);
    }
    const view = stageSnapshot();
    const total = view?.scopedRun || view?.scopedCrew ? view.workers.length : data?.stats?.totalWorkers || (data?.arena?.contenders?.length || 0);
    btn.classList.toggle('is-active-swarm', active > 0);
    if (active > 0) {
      badge.textContent = String(active);
      badge.className = 'conclave-btn-count is-live';
    } else if (total > 0) {
      badge.textContent = String(total);
      badge.className = 'conclave-btn-count';
    } else {
      badge.textContent = '';
      badge.className = 'conclave-btn-count hidden';
    }
    window.G0DApp?.syncEnginePresence?.();
  }

  function recommendTeam(rawMission = '') {
    const text = String(rawMission || '').toLowerCase();
    if (!text.trim()) {
      return { agents: ['explore', 'builder', 'reviewer'], mode: 'parallel', reason: 'Balanced default squad' };
    }
    const rules = [
      { re: /\b(ui|ux|design|css|layout|dashboard|landing page|theme|prototype|figma|components?|visual|frontend|accessibility|tokens?)\b/g, agents: ['designer', 'builder', 'reviewer'], mode: 'critique', reason: 'Design & UI build' },
      { re: /\b(financial|revenue|forecast|quant|quantitative|statistics?|statistical|metrics?|sql|datasets?|benchmarks?|algorithms?|math|proof|simulations?|unit economics|sensitivity)\b/g, agents: ['analyst', 'explore', 'strategist'], mode: 'critique', reason: 'Quantitative & analytical' },
      { re: /\b(gtm|go-to-market|marketing|launch|positioning|pitch|memo|blog|whitepaper|essay|documentation|copy|strategy|proposal|narrative|rollout)\b/g, agents: ['strategist', 'explore', 'designer'], mode: 'parallel', reason: 'Strategy & writing' },
      { re: /\b(outage|incident|postmortem|crash|memory leak|race condition|deadlock|stack traces?|debug|root cause|bugs?)\b/g, agents: ['explore', 'reviewer', 'analyst'], mode: 'parallel', reason: 'Incident & root-cause triage' },
      { re: /\b(migrat\w*|upgrade|re-architect|rewrite|cutover|zero-downtime|postgres|kubernetes|cloud|monolith|microservices|rollback)\b/g, agents: ['explore', 'builder', 'analyst'], mode: 'debate', reason: 'Migration & architecture' },
      { re: /\b(rfc|tradeoffs?|should we|decide|decision|pros and cons|debate|devil|red-team|adversarial|legal|compliance|verdict|open-source)\b/g, agents: ['explore', 'analyst', 'strategist'], mode: 'debate', reason: 'Multi-perspective decision' },
      { re: /\b(research|competitors?|market|landscape|literature|survey|synthesize|investigate|deep dive|report|teardown)\b/g, agents: ['explore', 'analyst', 'strategist'], mode: 'parallel', reason: 'Deep research & synthesis' },
      { re: /\b(audit|review|refactor|cleanup|security|hardening|tech debt|test coverage|regressions?)\b/g, agents: ['explore', 'reviewer', 'builder'], mode: 'parallel', reason: 'Audit & refactor' },
      { re: /\b(build|implement|feature|apis?|backend|endpoints?|full-stack|fullstack|app|service|cli|plugin|webhooks?)\b/g, agents: ['builder', 'designer', 'reviewer'], mode: 'critique', reason: 'End-to-end engineering' },
    ];
    let best = null;
    let bestScore = 0;
    for (const r of rules) {
      const matches = text.match(r.re);
      const score = matches ? new Set(matches).size : 0;
      if (score > bestScore) {
        bestScore = score;
        best = r;
      }
    }
    if (best) return { agents: best.agents, mode: best.mode, reason: best.reason };
    return { agents: ['explore', 'analyst', 'strategist'], mode: 'parallel', reason: 'General long-form synthesis' };
  }

  function recommendedAgents(rec) {
    const available = new Set((rosterData?.agents || []).map(a => a.slug));
    const filtered = available.size ? rec.agents.filter(s => available.has(s)) : rec.agents;
    return filtered.length ? filtered : ['explore', 'reviewer'];
  }

  function applyAutoRecommendation(text) {
    const rec = recommendTeam(text);
    launchTeam = new Set(recommendedAgents(rec));
    if (!launchManualMode) launchMode = rec.mode;
    launchReasonLabel = rec.reason;
    renderLaunchpadControls(rec.reason);
  }

  function applyLaunchTemplate(templateId) {
    const tpl = LONG_FORM_TEMPLATES.find(t => t.id === templateId);
    if (!tpl) return;
    activeTemplateId = tpl.id;
    launchManualTeam = false;
    launchManualMode = false;
    launchMode = tpl.mode;
    launchReasonLabel = tpl.label;
    const available = new Set((rosterData?.agents || []).map(a => a.slug));
    const picked = available.size ? tpl.agents.filter(s => available.has(s)) : tpl.agents;
    launchTeam = new Set(picked.length ? picked : tpl.agents);
    launchMission = tpl.prompt;
    const input = document.getElementById('conclave-mission-input');
    if (input) {
      input.value = tpl.prompt;
      input.focus();
      input.setSelectionRange(tpl.prompt.length, tpl.prompt.length);
    }
    renderLaunchpadControls(tpl.label);
  }

  function toggleLaunchAgent(slug) {
    if (!slug) return;
    launchManualTeam = true;
    launchReasonLabel = 'Custom squad';
    if (launchTeam.has(slug)) {
      if (launchTeam.size <= 1) {
        if (typeof window.toast === 'function') window.toast('Keep at least 1 specialist in the Conclave.');
        return;
      }
      launchTeam.delete(slug);
    } else {
      if (launchTeam.size >= 4) {
        if (typeof window.toast === 'function') window.toast('Up to 4 specialists per Conclave run.');
        return;
      }
      launchTeam.add(slug);
    }
    renderLaunchpadControls('Custom squad');
  }

  function setLaunchMode(mode) {
    if (!CONCLAVE_MODES.some(m => m.id === mode)) return;
    launchManualMode = true;
    launchMode = mode;
    if (mode === 'race' && castPersonas.length) {
      castPersonas = [];
      castSource = '';
      renderCastRoom();
    }
    renderLaunchpadControls();
  }

  function buildMissionPrompt(missionText, { slugs = null, personas = null, mode = null, formationName = null } = {}) {
    const cleanMission = String(missionText || '').trim();
    const rec = recommendTeam(cleanMission);
    const chosenMode = mode || rec.mode || 'parallel';
    const castList = Array.isArray(personas) && personas.length ? personas : [];
    const chosenSlugs = Array.isArray(slugs) && slugs.length ? slugs : rec.agents;
    const allAgents = rosterData?.agents?.length ? rosterData.agents : DEFAULT_STARTER_AGENTS;
    const resolved = castList.length
      ? castList.map(p => ({
          slug: p.baseRole || p.slug,
          name: String(p.name || '').trim() || p.baseRole || p.slug,
          primarySpecialty: p.lens || p.baseRole || 'general',
          resolvedProviderId: p.providerId || null,
          stance: p.stance || '',
          veto: p.veto || '',
        }))
      : chosenSlugs.map(slug => {
          const found = allAgents.find(a => a.slug === slug);
          return found || { slug, name: slug, primarySpecialty: 'general', resolvedProviderId: null, engineLabel: 'Auto' };
        });
    const rosterLines = resolved.map(a => {
      const extras = [a.stance ? `Stance: ${a.stance}` : '', a.veto ? `STOP if: ${a.veto}` : ''].filter(Boolean).join(' | ');
      return `- agent.spawn(role: "${a.slug}"${a.resolvedProviderId ? `, model: "${a.resolvedProviderId}"` : ''}) — ${a.name} (${String(a.primarySpecialty || 'general').replace(/_/g, ' ')})${extras ? ` [${extras}]` : ''}`;
    });
    const modeProtocol = chosenMode === 'critique'
      ? 'Workflow (Draft & Critique): Spawn the lead specialist(s) to draft/build the core solution while the reviewer/analyst specialists independently stress-test edge cases, assumptions, and quality. Resolve every valid critique before delivering the final output.'
      : chosenMode === 'debate'
        ? 'Workflow (Council Debate): Have each specialist independently argue a distinct perspective, competing option, or risk profile in parallel via agent.spawn. Explicitly compare tradeoffs, resolve disagreements, and deliver a unified, evidence-backed recommendation.'
        : 'Workflow (Parallel Squad): Dispatch all listed specialists concurrently via agent.spawn on non-overlapping slices of the mission, then synthesize their findings into one complete, actionable final deliverable.';
    const heading = formationName
      ? `Convene Conclave Formation "${formationName}" (${resolved.length} specialist${resolved.length === 1 ? '' : 's'})`
      : `Convene a Conclave (${resolved.length} specialist${resolved.length === 1 ? '' : 's'})`;
    return `${heading}:\n${rosterLines.join('\n')}\n\n${modeProtocol}\n\nMission:\n${cleanMission || '[Describe your goal here]'}`;
  }

  function cancelInFlightCast() {
    castSeq += 1;
    if (castAbortController) {
      try { castAbortController.abort(); } catch {}
      castAbortController = null;
    }
    castBusy = false;
  }

  async function startCodingCrew(button) {
    const taskId = currentTaskId;
    if (demoMode || !taskId || taskId !== window.G0DApp?.getSelectedId() || button.disabled) return;
    button.disabled = true;
    try {
      const setup = window.G0DConclaveWorkflows.getCrew(taskId);
      if (!setup || !await crewAction('start', setup) || currentTaskId !== taskId) return;
      forceShowLaunchpad = false;
      if (isExpanded) toggleExpand();
      await loadSnapshot(taskId);
    } catch (err) { window.toast?.(err.message); }
    finally { button.disabled = false; }
  }

  async function correctReport(action, message = '', targetWorkerId) {
    const taskId = currentTaskId;
    const cs = data?.conclaveSession;
    const liveControl = cs?.active && ['pause', 'resume'].includes(action);
    if (!taskId || !(cs?.canCorrect || liveControl) || demoMode || pendingActions.has('correct')) return;
    const workerId = action === 'synthesize' ? undefined : selectedWorkerId;
    pendingActions.add('correct');
    renderAll();
    try {
      await api(`/api/tasks/${encodeURIComponent(taskId)}/conclave/correct`, {
        method: 'POST', body: JSON.stringify({ action, message, workerId, targetWorkerId, runId: cs.runId, revision: cs.revision }),
      });
      if (taskId !== currentTaskId || demoMode) return;
      if (workerId && selectedWorkerId === workerId) {
        const input = document.getElementById('pi-steer-input');
        if (input.value.trim() === message) input.value = '';
        if (targetWorkerId && data?.conclaveSession?.runId === cs.runId) selectWorker(targetWorkerId);
      }
      replayProgress = 100;
      replayPlaying = false;
    } catch (err) { window.toast?.(err.message); }
    finally {
      pendingActions.delete('correct');
      if (taskId === currentTaskId && !demoMode) await loadSnapshot(taskId);
    }
  }

  async function launchConclaveFromPad({ autoSend = true, chamberMission = '' } = {}) {
    if (launchInFlight) return;
    if (!chamberMission && window.G0DConclaveWorkflows?.needsConnection?.()) {
      document.getElementById('settings-dialog').addEventListener('close', () => {
        void window.G0DConclaveWorkflows.refresh();
      }, { once: true });
      return window.openSettings('models', { subtab: 'connections' });
    }
    const input = document.getElementById('conclave-mission-input');
    const mission = chamberMission || (input?.value ?? launchMission ?? '').trim();
    if (!mission) {
      if (typeof window.toast === 'function') window.toast('Describe your mission first (or click any starter chip above).');
      input?.focus();
      return;
    }
    launchInFlight = true;
    const btn = document.getElementById('conclave-launch-btn');
    const socBtn = document.querySelector('#chamber-socratic-form button[type="submit"]');
    try {
      stopDemo();
      if (chamberMission) {
        // Chamber has its own objective. Only consume that draft on acceptance.
        const scope = chamberDraftScope();
        if (socBtn) socBtn.disabled = true;
        const agents = recommendedAgents(recommendTeam(mission));
        const launched = await window.launchNativeConclave({ mission, agents, mode: chamberSocraticMode });
        if (!launched) return;
        if (chamberSocraticDrafts.get(scope)?.trim() === mission) chamberSocraticDrafts.delete(scope);
        const field = document.getElementById('chamber-socratic-input');
        if (scope === chamberDraftScope() && field?.value.trim() === mission) field.value = '';
        if (isExpanded) toggleExpand();
        forceShowLaunchpad = false;
        renderAll();
        return;
      }
      const workflow = window.G0DConclaveWorkflows?.getInput();
      if (workflow) {
        if (!autoSend || typeof window.launchNativeConclave !== 'function') throw new Error('Launch the workflow here to preserve its fixed stages.');
        if (btn) { btn.disabled = true; btn.textContent = 'Convening…'; }
        const launched = await window.launchNativeConclave({ mission, ...workflow });
        if (!launched) return;
        if (isExpanded) toggleExpand();
        forceShowLaunchpad = false;
        if (input) input.value = '';
        launchMission = '';
        renderAll();
        return;
      }
      const slugs = [...launchTeam];
      const chosenMode = launchMode;
      playTactileCue('conclave');
      if (chosenMode === 'race') {
        if (autoSend && typeof window.launchBlindRace === 'function') {
          if (btn) { btn.disabled = true; btn.textContent = 'Launching…'; }
          if (socBtn) socBtn.disabled = true;
          const launched = await window.launchBlindRace(mission);
          if (!launched) return;
          if (isExpanded) toggleExpand();
          forceShowLaunchpad = false;
          activeTemplateId = null;
          if (input) input.value = '';
          launchMission = '';
          renderAll();
          if (typeof window.toast === 'function') window.toast('Blind Conclave Race launched.');
          return;
        }
        try {
          const res = await fetch('/api/router', {
            method: 'PATCH',
            headers: { 'content-type': 'application/json', 'x-g0d-request': '1' },
            body: JSON.stringify({ mode: 'auto_arena' }),
          });
          const rJson = await res.json().catch(() => null);
          const appState = window.G0DApp?.getState?.() || (typeof state !== 'undefined' ? state : null);
          if (appState) appState.router = rJson?.settings || { ...(appState.router || {}), mode: 'auto_arena' };
        } catch {}
        const composer = document.getElementById('composer-input');
        if (composer) {
          if (isExpanded) toggleExpand();
          forceShowLaunchpad = false;
          composer.value = mission;
          composer.dispatchEvent(new Event('input', { bubbles: true }));
          if (autoSend) {
            const form = document.getElementById('composer-form');
            if (form?.requestSubmit) form.requestSubmit();
          }
          if (input) input.value = '';
          launchMission = '';
          if (typeof window.toast === 'function') window.toast('Blind Race loaded into chat — press Enter to launch.');
          return;
        }
      }
      if (autoSend && typeof window.launchNativeConclave === 'function') {
        if (btn) { btn.disabled = true; btn.textContent = 'Convening…'; }
        if (socBtn) socBtn.disabled = true;
        const activeCast = castPersonas.length
          ? castPersonas.map(p => ({ ...p, name: String(p.name || '').trim() || p.baseRole || p.slug }))
          : [];
        const launched = await window.launchNativeConclave({
          mission,
          agents: activeCast.length ? activeCast.map(p => p.slug) : slugs,
          personas: activeCast,
          mode: chosenMode,
        });
        if (!launched) return;
        if (isExpanded) toggleExpand();
        forceShowLaunchpad = false;
        activeTemplateId = null;
        launchManualTeam = false;
        launchManualMode = false;
        launchReasonLabel = '';
        castPersonas = [];
        castSource = '';
        renderCastRoom();
        if (input) input.value = '';
        launchMission = '';
        renderAll();
        if (typeof window.toast === 'function') window.toast(`Conclave launched (${activeCast.length || slugs.length} specialists · ${chosenMode}).`);
        return;
      }
      const prompt = buildMissionPrompt(mission, { slugs, personas: castPersonas, mode: chosenMode });
      const activeCount = castPersonas.length || slugs.length;
      if (autoSend && typeof window.submitConclaveMission === 'function') {
        const sent = window.submitConclaveMission(prompt);
        if (!sent) return;
        if (isExpanded) toggleExpand();
        forceShowLaunchpad = false;
        activeTemplateId = null;
        launchManualTeam = false;
        launchManualMode = false;
        launchReasonLabel = '';
        castPersonas = [];
        castSource = '';
        renderCastRoom();
        if (input) input.value = '';
        launchMission = '';
        renderAll();
        if (typeof window.toast === 'function') window.toast(`Conclave launched (${activeCount} specialists · ${chosenMode}).`);
        return;
      }
      const composer = document.getElementById('composer-input');
      if (composer) {
        if (isExpanded) toggleExpand();
        composer.value = prompt;
        composer.dispatchEvent(new Event('input', { bubbles: true }));
        composer.focus();
        composer.setSelectionRange(prompt.length, prompt.length);
        if (autoSend) {
          const form = document.getElementById('composer-form');
          if (form?.requestSubmit) form.requestSubmit();
        } else if (typeof window.toast === 'function') {
          window.toast(`Loaded ${activeCount}-specialist brief into chat — review and press Enter.`);
        }
      }
    } catch (err) {
      if (typeof window.toast === 'function') window.toast(err.message || 'Could not launch Conclave.');
    } finally {
      launchInFlight = false;
      if (btn && !chamberMission) { btn.disabled = false; btn.textContent = 'Launch Conclave'; }
      if (socBtn) socBtn.disabled = false;
    }
  }

  async function runAutoCastPersonas() {
    const input = document.getElementById('conclave-mission-input');
    const mission = (input?.value ?? launchMission ?? '').trim();
    if (!mission) {
      if (typeof window.toast === 'function') window.toast('Describe your mission first so Conclave can cast bespoke specialists.');
      input?.focus();
      return;
    }
    if (castBusy) return;
    cancelInFlightCast();
    const mySeq = castSeq;
    const ac = new AbortController();
    castAbortController = ac;
    castBusy = true;
    const castBtn = document.getElementById('conclave-auto-cast');
    if (castBtn) { castBtn.disabled = true; castBtn.textContent = 'Casting…'; }
    renderCastRoom();
    try {
      const res = await fetch('/api/conclave/cast', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-g0d-request': '1' },
        signal: ac.signal,
        body: JSON.stringify({ mission, mode: launchMode, count: Math.max(3, Math.min(4, launchTeam.size || 3)) }),
      });
      const json = await res.json().catch(() => ({}));
      if (mySeq !== castSeq) return;
      if (!res.ok || !Array.isArray(json.personas) || !json.personas.length) {
        throw new Error(json.error || 'Could not cast personas.');
      }
      castPersonas = json.personas;
      castProviders = Array.isArray(json.availableProviders) ? json.availableProviders : [];
      castSource = json.source === 'llm' ? 'AI-Cast' : 'Domain-Cast';
      renderCastRoom();
      renderLaunchpadControls(castSource);
      if (typeof window.toast === 'function') window.toast(`Cast ${castPersonas.length} bespoke specialists (${castSource}).`);
    } catch (err) {
      if (err?.name === 'AbortError' || mySeq !== castSeq) return;
      if (typeof window.toast === 'function') window.toast(err.message || 'Auto-Cast failed.');
    } finally {
      if (castAbortController === ac) castAbortController = null;
      if (mySeq === castSeq) {
        castBusy = false;
        if (castBtn) { castBtn.disabled = false; castBtn.textContent = '✦ Auto-Cast'; }
        renderCastRoom();
      }
    }
  }

  async function promoteCastPersonaToRoster(slug) {
    const key = `promote:${slug}`;
    if (pendingActions.has(key)) return;
    const persona = castPersonas.find(p => p.slug === slug);
    if (!persona) return;
    const cleanName = String(persona.name || '').trim();
    if (!cleanName) {
      if (typeof window.toast === 'function') window.toast('Give this specialist a name before saving to Roster.');
      return;
    }
    const btn = document.querySelector(`[data-cast-save="${CSS.escape(slug)}"]`);
    pendingActions.add(key);
    if (btn) btn.disabled = true;
    try {
      const res = await fetch('/api/conclave/roster', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-g0d-request': '1' },
        body: JSON.stringify({
          slug: persona.slug,
          name: cleanName,
          sigil: cleanSigil(persona.sigil, '◈'),
          primarySpecialty: persona.primarySpecialty || 'swe_coding',
          providerId: persona.providerId || 'auto',
          instructions: [persona.stance, persona.lens ? `Craft lens: ${persona.lens}.` : '', persona.veto ? `Veto trigger: ${persona.veto}.` : ''].filter(Boolean).join(' '),
        }),
      });
      if (!res.ok) throw new Error('Failed to save specialist to Roster.');
      if (typeof window.toast === 'function') window.toast(`Saved "${cleanName}" to your Conclave Roster.`);
      void loadRoster(true);
    } catch (err) {
      if (typeof window.toast === 'function') window.toast(err.message || 'Save failed.');
    } finally {
      pendingActions.delete(key);
      if (btn && btn.isConnected) btn.disabled = false;
    }
  }

  function renderCastRoom() {
    const wrap = document.getElementById('conclave-cast-room');
    const rosterRow = document.getElementById('conclave-roster-row');
    if (!wrap) return;
    const active = castBusy || castPersonas.length > 0;
    if (rosterRow) rosterRow.classList.toggle('hidden', active);
    if (!active) {
      wrap.classList.add('hidden');
      wrap.textContent = '';
      return;
    }
    wrap.classList.remove('hidden');
    if (castBusy && !castPersonas.length) {
      wrap.innerHTML = `<div class="clp-cast-head"><span class="clp-cast-title">✦ Casting bespoke council…</span></div>`;
      return;
    }
    wrap.innerHTML = `
      <div class="clp-cast-head">
        <span class="clp-cast-title">✦ Casting Room · ${esc(castPersonas.length)} bespoke specialists <span class="clp-cast-src">${esc(castSource || 'Cast')}</span></span>
        <div class="clp-cast-actions">
          ${castPersonas.length < 4 ? `<button type="button" class="button button-quiet clp-cast-mini" id="conclave-add-cast-btn" ${castBusy ? 'disabled' : ''}>+ Add Seat</button>` : ''}
          <button type="button" class="button button-quiet clp-cast-mini" id="conclave-recast-btn" ${castBusy ? 'disabled' : ''}>Re-Cast</button>
          <button type="button" class="button button-quiet clp-cast-mini" id="conclave-clear-cast-btn">Use Roster</button>
        </div>
      </div>
      <div class="clp-cast-grid">
        ${castPersonas.map(p => `
          <article class="clp-cast-card">
            <div class="clp-cast-card-head">
              <span class="clp-cast-sigil" aria-hidden="true">${esc(cleanSigil(p.sigil, '◈'))}</span>
              <div class="clp-cast-ident">
                <input type="text" class="clp-cast-name-input" value="${esc(p.name)}" maxlength="64" data-cast-slug="${esc(p.slug)}" data-cast-edit="name" aria-label="Persona title" />
                ${castProviders.length > 1
                  ? `<select class="clp-cast-model-select" data-cast-model="${esc(p.slug)}" aria-label="Model for ${esc(p.name)}">${castProviders.map(pr => `<option value="${esc(pr.id)}" ${pr.id === p.providerId ? 'selected' : ''}>${esc(shortModel(pr.label))}</option>`).join('')}</select>`
                  : `<span class="clp-cast-model">${esc(p.modelLabel ? shortModel(p.modelLabel) : p.baseRole)}</span>`}
              </div>
              <div class="clp-cast-card-btns">
                <button type="button" class="clp-cast-icon" data-cast-save="${esc(p.slug)}" title="Save to permanent Roster">+ Roster</button>
                <button type="button" class="clp-cast-icon" data-cast-remove="${esc(p.slug)}" aria-label="Remove ${esc(p.name)}">×</button>
              </div>
            </div>
            <label class="clp-cast-field">
              <span class="clp-cast-field-lbl">Stance</span>
              <textarea rows="2" class="clp-cast-input" maxlength="220" placeholder="Deliberate perspective or bias…" data-cast-slug="${esc(p.slug)}" data-cast-edit="stance">${esc(p.stance || '')}</textarea>
            </label>
            <label class="clp-cast-field">
              <span class="clp-cast-field-lbl">STOP if</span>
              <textarea rows="2" class="clp-cast-input" maxlength="220" placeholder="Failure mode that triggers veto…" data-cast-slug="${esc(p.slug)}" data-cast-edit="veto">${esc(p.veto || '')}</textarea>
            </label>
          </article>
        `).join('')}
      </div>
    `;
  }

  function renderLaunchpadControls(reasonLabel = null) {
    if (reasonLabel !== null) launchReasonLabel = reasonLabel;
    const pillsWrap = document.getElementById('conclave-team-pills');
    const metaEl = document.getElementById('conclave-team-meta');
    const modeHintEl = document.getElementById('conclave-mode-hint');
    const agents = rosterData?.agents?.length ? rosterData.agents : DEFAULT_STARTER_AGENTS;
    if (pillsWrap) {
      const pillsHtml = agents.map(a => {
        const active = launchTeam.has(a.slug);
        return `<button type="button" class="clp-agent-pill ${active ? 'active' : ''}" data-launch-agent="${esc(a.slug)}" aria-pressed="${active ? 'true' : 'false'}" title="${esc(`${a.name}${a.engineLabel ? ` · ${a.engineLabel}` : ''}`)}"><span class="clp-agent-dot" aria-hidden="true"></span>${esc(a.name)}</button>`;
      }).join('');
      if (pillsWrap.dataset.lastHtml !== pillsHtml) {
        pillsWrap.dataset.lastHtml = pillsHtml;
        pillsWrap.innerHTML = pillsHtml;
      }
    }
    if (metaEl) {
      if (castPersonas.length) {
        metaEl.textContent = `${castPersonas.length} bespoke cast · ${castSource || 'Auto-Cast'}`;
      } else {
        const tag = launchReasonLabel || (launchManualTeam ? 'Custom' : 'Auto-matched');
        metaEl.textContent = `${launchTeam.size} selected · ${tag}`;
      }
    }
    const synergyEl = document.getElementById('conclave-synergy-bar');
    if (synergyEl) {
      if (launchMode === 'race') {
        const raceHtml = `<span class="conclave-synergy-line">Blind Race · 2–4 distinct model families · Tastemaker Judge</span>`;
        if (synergyEl.dataset.lastHtml !== raceHtml) { synergyEl.dataset.lastHtml = raceHtml; synergyEl.innerHTML = raceHtml; }
      } else {
        const syn = computeSquadSynergy(launchTeam);
        const parts = [syn.tier.label, syn.ovr !== 'N/A' ? `OVR ${syn.ovr}` : null, syn.diversityBonus].filter(Boolean);
        const synHtml = `<span class="conclave-synergy-line">${esc(parts.join(' · '))}</span>`;
        if (synergyEl.dataset.lastHtml !== synHtml) { synergyEl.dataset.lastHtml = synHtml; synergyEl.innerHTML = synHtml; }
      }
    }
    const modeObj = CONCLAVE_MODES.find(m => m.id === launchMode) || CONCLAVE_MODES[0];
    if (modeHintEl) modeHintEl.textContent = modeObj.hint;
    const dock = dockEl();
    dock?.querySelectorAll('[data-conclave-mode]').forEach(btn => {
      const on = btn.dataset.conclaveMode === launchMode;
      btn.classList.toggle('active', on);
      btn.setAttribute('aria-pressed', String(on));
    });
    dock?.querySelectorAll('[data-conclave-template]').forEach(btn => {
      const on = btn.dataset.conclaveTemplate === activeTemplateId;
      btn.classList.toggle('active', on);
      btn.setAttribute('aria-pressed', String(on));
    });
  }

  function renderStandbyFormations() {
    renderLaunchpadControls();
    const wrap = document.getElementById('conclave-standby-formations');
    if (!wrap) return;
    const formations = rosterData?.formations || [];
    wrap.classList.toggle('hidden', !formations.length);
    if (!formations.length) {
      wrap.dataset.lastHtml = '';
      return;
    }
    const html = `<span class="conclave-sf-label">Saved Presets</span>${formations.slice(0, 4).map(f => `<button type="button" class="conclave-formation-chip" data-formation-launch="${esc(f.id)}" title="${esc(`${f.name}: ${f.agents.join(', ')}`)}">${esc(cleanSigil(f.sigil, '◈'))} ${esc(f.name)} <small>${esc(f.agents.length)}</small></button>`).join('')}`;
    if (wrap.dataset.lastHtml !== html) {
      wrap.dataset.lastHtml = html;
      wrap.innerHTML = html;
    }
  }

  function renderLiveTicker() {
    const stageList = document.getElementById('conclave-live-ticker');
    const timelineList = document.getElementById('conclave-timeline-workers');
    stageList?.classList.toggle('hidden', activeLens !== 'stage' || forceShowLaunchpad);
    timelineList?.classList.toggle('hidden', activeLens !== 'timeline');
    const el = activeLens === 'timeline' ? timelineList : stageList;
    if (!el) return;
    const viewData = getEffectiveData();
    const workers = viewData?.workers || [];
    const show = ['stage', 'timeline'].includes(activeLens) && !forceShowLaunchpad && workers.length > 0;
    el.classList.toggle('hidden', !show);
    if (!show) {
      el.dataset.lastHtml = '';
      return;
    }
    const html = workers.map(wk => {
      const st = statusInfo(wk.status);
      const isSel = wk.workerId === selectedWorkerId;
      const actionBadge = wk.status === 'recovering'
        ? 'GODMODƎ surge'
        : wk.tool && st.active
          ? `⌁ ${wk.tool}${wk.target ? ` ${wk.target.split('/').pop()}` : ''}`
          : wk.isMvp
            ? '★ MVP'
            : st.label;
      const thought = String(wk.streamTail || wk.summary || wk.prompt || 'Waiting for an update…').replace(/\s+/g, ' ').slice(0, 88);
      return `<button type="button" class="plt-row tone-${st.tone} ${isSel ? 'is-selected' : ''}" data-ticker-select="${esc(wk.workerId)}" aria-pressed="${isSel}" title="Inspect ${esc(wk.displayName || wk.role)}">
        <i class="plt-dot ${st.active ? 'is-pulsing' : ''}"></i>
        <span class="plt-role">${esc(wk.displayName || wk.role)}</span>
        <span class="plt-phase">${esc(actionBadge)}</span>
        <span class="plt-thought">${esc(thought)}</span>
        <span class="plt-time">${fmtMs(wk.durationMs)}</span>
      </button>`;
    }).join('');
    if (el.dataset.lastHtml === html) return;
    const focusedId = el.contains(document.activeElement) ? document.activeElement?.dataset?.tickerSelect : null;
    el.dataset.lastHtml = html;
    el.innerHTML = html;
    if (focusedId) [...el.querySelectorAll('[data-ticker-select]')].find(button => button.dataset.tickerSelect === focusedId)?.focus({ preventScroll: true });
  }

  function reviewPatch(worktreeId, candidateId) {
    const task = window.G0DApp?.getSelectedData?.()?.task;
    if (demoMode || !task || task.id !== currentTaskId || data?.worktreeRace?.worktreeId !== worktreeId) return;
    void window.reviewChatPatch?.(task, worktreeId, candidateId);
  }

  function patchStatus(c) {
    if (c.syntax?.issue) return 'Syntax error';
    if (!c.syntax?.checked) return 'Git checked';
    return c.syntax.checked === c.syntax.total ? 'Syntax OK' : `Syntax ${c.syntax.checked}/${c.syntax.total}`;
  }

  function renderDiffActionsBar() {
    const bar = document.getElementById('conclave-diff-actions');
    if (!bar) return;
    const race = data?.worktreeRace;
    const show = Boolean(race?.candidates?.length) && activeLens === 'stage' && !forceShowLaunchpad;
    bar.classList.toggle('hidden', !show);
    if (!show) {
      bar.dataset.lastHtml = '';
      return;
    }
    const applied = race.appliedCandidateId;
    const html = `<div class="pda-head"><strong>Code Diff Race</strong><span>${esc(race.repository)} · ${esc(race.branch)}</span>${applied && race.lastCheck ? `<span class="conclave-status-pill tone-${race.lastCheck.ok ? 'sage' : 'coral'}">${race.lastCheck.ok ? 'Last branch check ✓' : 'Last branch check ✗'}</span>` : ''}</div><div class="pda-btns">${race.candidates.map(c => {
      const isApplied = applied === c.id;
      const canReview = c.status === 'ready' || isApplied;
      const action = isApplied ? 'Applied' : c.status === 'failed' ? 'Unavailable' : canReview ? 'Review' : 'Waiting for';
      const detail = canReview ? ' · ' + patchStatus(c) : '';
      return `<button type="button" class="button ${isApplied ? 'button-primary' : 'button-secondary'} pda-btn${c.syntax?.issue ? ' has-issue' : ''}" data-diff-wt="${esc(race.worktreeId)}" data-diff-review="${esc(c.id)}" title="${esc(c.label)}" ${canReview ? '' : 'disabled'}>${action} ${esc(c.slot)}${esc(detail)}</button>`;
    }).join('')}</div>`;
    if (bar.dataset.lastHtml === html) return;
    bar.dataset.lastHtml = html;
    bar.innerHTML = html;
  }

  function renderAll() {
    if (!dockEl()?.dataset.conclaveInit) return;
    const appsOpen = activeLens === 'apps' && isOpenState;
    dockEl().classList.toggle('native-apps-open', appsOpen);
    if (appsOpen) window.G0DNativeApps.show(document.getElementById('conclave-view-apps'), currentTaskId, demoMode);
    else window.G0DNativeApps.hide();
    const mode = data?.mode || 'standby';
    const modeLabels = { arena: 'Conclave Race', crew: 'Coding Crew', swarm: 'Constellation', diff_race: 'Diff Race', standby: 'Standby' };
    const view = stageSnapshot();
    if (selectedWorkerId && activeLens === 'stage' && view?.scopedRun &&
        !view.workers.some(w => w.workerId === selectedWorkerId) &&
        !data.workers.some(w => w.workerId === selectedWorkerId && w.conclaveRunId === data.conclaveSession.runId)) {
      selectedWorkerId = null;
    }
    const pill = document.getElementById('conclave-mode-pill');
    if (pill) {
      pill.textContent = demoMode ? `${modeLabels[mode] || 'Preview'} · Demo` : view?.scopedRun ? 'This run' : (modeLabels[mode] || 'Standby');
      pill.className = `conclave-mode-pill mode-${mode}`;
    }
    const sub = document.getElementById('conclave-subtitle');
    if (sub) {
      sub.textContent = (mode !== 'standby' && data?.title)
        ? `${data.title}${data.orchestrator?.modelLabel ? ` · ${shortModel(data.orchestrator.modelLabel)}` : ''}`
        : '';
    }
    const setT = (id, v) => { const el = document.getElementById(id); if (el) el.textContent = String(v); };
    setT('conclave-stat-active', data?.stats?.activeWorkers ?? 0);
    setT('conclave-stat-done', view?.scopedRun || view?.scopedCrew ? view.workers.filter(w => w.status === 'completed').length : data?.stats?.completedWorkers ?? 0);
    setT('conclave-calls-label', view?.scopedRun ? 'Chat calls' : 'Calls');
    setT('conclave-stat-calls', data?.stats?.totalCalls ?? 0);
    setT('conclave-conflicts-label', mode === 'diff_race' ? 'Shared files' : 'Overlaps');
    setT('conclave-stat-conflicts', mode === 'diff_race' ? data.worktreeRace?.sharedFiles ?? 0 : data?.fileConflicts?.length ?? 0);

    // Token / Cost telemetry pill
    const costWrap = document.getElementById('conclave-stat-cost-wrap');
    if (costWrap) {
      const toks = data?.stats?.totalTokens || 0;
      costWrap.classList.toggle('hidden', toks <= 0);
      if (toks > 0) {
        setT('conclave-stat-cost', fmtCost(data?.stats?.totalCostUsd));
        costWrap.title = `${fmtCost(data?.stats?.totalCostUsd)} estimated · ${fmtTokens(toks)}`;
      }
    }
    const legendEl = document.getElementById('conclave-legend');
    if (legendEl) legendEl.classList.toggle('hidden', mode === 'diff_race' || mode === 'standby' || forceShowLaunchpad);

    // Polish trim: only show Preview Swarm in Standby or while Demo is active
    const demoBtn = document.getElementById('conclave-demo-btn');
    if (demoBtn) demoBtn.classList.toggle('hidden', mode !== 'standby' && !demoMode);

    // Pending approval strip
    const apprStrip = document.getElementById('conclave-approval-strip');
    if (apprStrip) {
      const appr = data?.pendingApproval;
      apprStrip.classList.toggle('hidden', !appr);
      if (appr) {
        setT('conclave-approval-tool', appr.tool || 'tool');
        const connection = appr.kind === 'project_connection';
        const allow = apprStrip.querySelector('.conclave-approval-btns button:first-child');
        allow.dataset.conclaveApprove = connection ? 'allow_connection' : 'once';
        const helper = appr.kind === 'helper_access';
        const lasting = ['folder_grant', 'command_grant'].includes(appr.kind);
        allow.textContent = connection || helper || lasting ? 'Allow for this chat' : 'Allow once';
        setT('conclave-approval-reason', appr.transfer ? appr.target + ' · ' + appr.reason
          : connection || helper ? appr.reason : lasting ? (appr.kind === 'command_grant' ? `${appr.display || appr.target} · ` : '') + appr.reason : appr.display || appr.target || appr.reason || 'Confirmation required');
      }
    }

    const newMissionBtn = document.getElementById('conclave-new-mission-btn');
    if (newMissionBtn) {
      const showNewBtn = mode !== 'standby' && !demoMode;
      newMissionBtn.classList.toggle('hidden', !showNewBtn);
      newMissionBtn.textContent = forceShowLaunchpad ? '← Live Stage' : '+ New Mission';
      newMissionBtn.setAttribute('aria-pressed', String(forceShowLaunchpad));
    }

    const standbyBar = document.getElementById('conclave-standby-bar');
    if (standbyBar) {
      const showPad = mode === 'standby' || forceShowLaunchpad;
      standbyBar.classList.toggle('hidden', !showPad);
      if (showPad) {
        if (!rosterData) loadRoster(false).then(renderStandbyFormations);
        else renderStandbyFormations();
      }
    }
    if (data?.quotas && !quotaRefreshing) quotaData = data.quotas;
    renderFuelBar();
    renderQuotaDrawer();
    renderPlaysBar();
    renderConvergenceBar();

    const roundBanner = document.getElementById('conclave-round-banner');
    if (roundBanner) {
      const cs = data?.conclaveSession;
      const showRound = Boolean(cs && (!cs.workflowId || view?.scopedRun) && activeLens === 'stage' && !forceShowLaunchpad && !demoMode);
      const crew = mode === 'crew' && activeLens === 'stage' && !forceShowLaunchpad && !demoMode && data?.crew;
      roundBanner.classList.toggle('hidden', !showRound && !crew);
      if (crew) {
        const action = crew.status === 'ready' ? '<button type="button" class="button button-primary" data-stage-review>Review changes</button>'
          : crew.status === 'paused' ? '<button type="button" class="button button-secondary" data-stage-crew="resume">Resume</button>'
          : ['running', 'preparing', 'verifying'].includes(crew.status) ? '<button type="button" class="button button-secondary" data-stage-crew="pause">Pause</button>' : '';
        const html = `<strong>Isolated coding crew</strong><span>${esc(crew.status)} · ${crew.calls}/${crew.maxCalls} calls</span>${action}`;
        if (roundBanner.dataset.lastHtml !== html) { roundBanner.dataset.lastHtml = html; roundBanner.innerHTML = html; }
      } else if (showRound) {
        const notes = cs.blackboard || [];
        const team = cs.workflowId === 'lead-team';
        const reports = notes.filter(e => e.kind === 'report' && e.ok && !e.paused).length;
        const held = notes.filter(e => e.paused).length;
        const count = team ? `${reports}/${cs.specialists.length - 1} ${cs.specialists.length === 2 ? 'report' : 'reports'}` : `${notes.length} blackboard notes`;
        const roles = team ? cs.specialists.map(s => {
          const entry = notes.find(e => e.role === s.slug);
          const worker = view.workers.find(w => w.role === s.slug);
          const status = worker?.canPause ? 'Working' : entry?.paused ? 'Paused' : entry ? (entry.ok ? (s.slug === 'lead' ? 'Planned' : 'Reported') : 'Failed')
            : worker ? statusInfo(worker.status).label : cs.active || cs.pendingGate ? 'Pending' : 'No report';
          const model = worker?.modelLabel || entry?.modelLabel;
          const title = [s.displayName || s.name, model, status].filter(Boolean).join(' · ');
          const label = `<i aria-hidden="true">${status === 'Paused' ? 'Ⅱ' : status === 'Failed' ? '!' : entry?.ok && !worker?.canPause ? '✓' : '·'}</i> ${esc(s.displayName || s.name)}${model ? '<b>' + esc(model) + '</b>' : ''}`;
          return worker ? `<button type="button" data-team-worker="${esc(worker.workerId)}" title="${esc(title)}" aria-label="${esc(title)}" data-state="${status}" aria-pressed="false">${label}</button>` : `<span>${label}</span>`;
        }).join('') : '';
        const reuse = team && cs.canCorrect ? '<button type="button" class="button button-quiet" data-team-reuse>Reuse team</button>' : '';
        const synth = team && cs.canCorrect && !held && cs.needsSynthesis && reports
          ? `<button type="button" class="button button-primary" data-team-synthesize ${!cs.remainingCalls || pendingActions.has('correct') ? 'disabled' : ''}>Update lead answer · 1 call</button><span>${cs.remainingCalls} left</span>` : '';
        const html = `<span class="crb-badge">✦ ${esc(cs.modeLabel || cs.mode)}</span><strong class="crb-phase">${esc(held && !cs.active ? 'Select a paused specialist to resume' : cs.phase || `Round ${cs.round}/${cs.totalRounds}`)}</strong><span class="crb-count">${esc(count)}</span>${roles ? `<div class="crb-team">${roles}</div>` : ''}${synth}${reuse}`;
        if (roundBanner.dataset.lastHtml !== html) {
          const focused = roundBanner.contains(document.activeElement) && document.activeElement?.dataset?.teamWorker;
          roundBanner.dataset.lastHtml = html;
          roundBanner.innerHTML = html;
          if (focused) roundBanner.querySelector(`[data-team-worker="${CSS.escape(focused)}"]`)?.focus({ preventScroll: true });
        }
      }
    }

    updateReplayBar();
    renderDiffActionsBar();
    renderLiveTicker();
    updateHeaderBadge();
    renderInspector();
    if (activeLens === 'chamber') renderChamber();
    if (activeLens === 'stage') drawStage();
    if (activeLens === 'cards') renderCards();
    if (activeLens === 'timeline') drawTimeline();
    updateChamberBadge();
    if (shouldAnimate()) startLoop(); else stopLoop();
  }

  function effectiveChamber() {
    const base = data?.chamber || null;
    if (!base) return null;
    if (!demoMode) return base;
    const sections = (base.livingArtifact || []).map(s => {
      const extraNotes = chamberDemoNotes.filter(n => n.sectionId === s.id);
      const resolvedOverlap = s.id === 'demo-sec-2' && chamberDemoResolved.has('demo-dec-overlap');
      const isLocked = chamberDemoLocked.has(s.id);
      const sigs = (s.signals || []).filter(sig => !(resolvedOverlap && sig.kind === 'stop'));
      return {
        ...s,
        locked: isLocked,
        signals: sigs,
        status: (isLocked || resolvedOverlap) ? 'converged' : s.status,
        marginNotes: [...(s.marginNotes || []), ...extraNotes],
      };
    });
    const decisions = (base.decisions || []).map(d => {
      const res = chamberDemoResolved.get(d.id);
      return res ? { ...d, resolved: true, resolvedChoice: res } : d;
    });
    const convergedCount = sections.filter(s => s.status === 'converged').length;
    const pendingDecisions = decisions.filter(d => !d.resolved).length;
    const stopSignalCount = sections.reduce((sum, s) => sum + (s.signals || []).filter(sig => sig.kind === 'stop').length, 0);
    const tensionCount = sections.filter(s => s.status === 'tension').length + decisions.filter(d => !d.resolved && d.kind === 'tension').length;
    const streamingCount = sections.filter(s => s.status === 'streaming').length;
    const convergencePct = sections.length ? Math.round((convergedCount / sections.length) * 100) : 0;
    const quorumReached = sections.length > 0 && convergencePct >= 67 && pendingDecisions === 0 && stopSignalCount === 0;
    return {
      autonomy: chamberDemoAutonomy,
      livingArtifact: sections,
      marginNotes: [...(base.marginNotes || []), ...chamberDemoNotes],
      decisions,
      epistemic: { convergedCount, tensionCount, stopSignalCount, streamingCount, pendingDecisions, convergencePct, quorumReached },
    };
  }

  function updateChamberBadge() {
    const badge = document.getElementById('conclave-chamber-badge');
    if (!badge) return;
    const ch = effectiveChamber();
    const n = ch?.epistemic?.pendingDecisions || 0;
    badge.textContent = n > 0 ? String(n) : '';
    badge.classList.toggle('hidden', n <= 0);
  }

  async function resumeGatedConclave() {
    if (demoMode || !currentTaskId || pendingActions.has('chamber-resume')) return;
    const taskId = currentTaskId;
    const btn = document.getElementById('chamber-resume-btn');
    pendingActions.add('chamber-resume');
    if (btn) { btn.disabled = true; btn.textContent = 'Resuming…'; }
    try {
      const res = await fetch(`/api/tasks/${encodeURIComponent(taskId)}/resume`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-g0d-request': '1' },
        credentials: 'same-origin',
        body: JSON.stringify({}),
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(json.error || 'Could not resume council.');
      if (taskId === currentTaskId && !demoMode) {
        await loadSnapshot(taskId);
      }
      if (typeof window.toast === 'function') window.toast('Council resumed.');
    } catch (err) {
      if (typeof window.toast === 'function') window.toast(err.message || 'Resume failed.');
    } finally {
      pendingActions.delete('chamber-resume');
      if (btn && btn.isConnected) { btn.disabled = false; btn.textContent = 'Resume Council'; }
    }
  }

  async function setChamberAutonomy(level) {
    if (!['tight', 'balanced', 'sovereign'].includes(level)) return;
    if (demoMode || !currentTaskId) {
      chamberDemoAutonomy = level;
      renderChamber();
      if (typeof window.toast === 'function') window.toast(`Autonomy set to ${level}.`);
      return;
    }
    const taskId = currentTaskId;
    if (data?.chamber) data.chamber.autonomy = level;
    renderChamber();
    try {
      const res = await fetch(`/api/tasks/${encodeURIComponent(taskId)}/conclave/autonomy`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-g0d-request': '1' },
        credentials: 'same-origin',
        body: JSON.stringify({ level }),
      });
      const json = await res.json().catch(() => ({}));
      if (taskId !== currentTaskId || demoMode) return;
      if (res.ok && json.conclave) {
        data = json.conclave;
        renderChamber();
      }
      if (typeof window.toast === 'function') window.toast(`Conclave autonomy: ${level}.`);
    } catch {}
  }

  async function toggleChamberLock(sectionId, workerId) {
    if (!sectionId) return;
    if (demoMode || !currentTaskId) {
      if (chamberDemoLocked.has(sectionId)) chamberDemoLocked.delete(sectionId);
      else chamberDemoLocked.add(sectionId);
      const locked = chamberDemoLocked.has(sectionId);
      renderChamber();
      updateChamberBadge();
      if (typeof window.toast === 'function') window.toast(locked ? 'Section endorsed as ground truth.' : 'Endorsement removed.');
      return;
    }
    const key = `endorse:${sectionId}`;
    if (pendingActions.has(key)) return;
    const taskId = currentTaskId;
    const existingSec = (data?.chamber?.livingArtifact || []).find(s => s.id === sectionId);
    const nextEndorsed = !Boolean(existingSec?.locked);
    pendingActions.add(key);
    try {
      const res = await fetch(`/api/tasks/${encodeURIComponent(taskId)}/conclave/endorse`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-g0d-request': '1' },
        credentials: 'same-origin',
        body: JSON.stringify({ sectionId, workerId, endorsed: nextEndorsed }),
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(json.error || 'Failed to update endorsement.');
      if (taskId !== currentTaskId || demoMode) return;
      if (json.conclave) data = json.conclave;
      renderChamber();
      updateChamberBadge();
      if (typeof window.toast === 'function') window.toast(nextEndorsed ? 'Section endorsed as ground truth.' : 'Endorsement removed.');
    } catch (err) {
      if (typeof window.toast === 'function') window.toast(err.message || 'Endorsement update failed.');
    } finally {
      pendingActions.delete(key);
    }
  }

  async function submitChamberNudge(form) {
    const inp = form.querySelector('#chamber-nudge-input');
    const text = String(inp?.value || '').trim();
    if (!text) return;
    if (demoMode || !currentTaskId) {
      inp.value = '';
      chamberNudgeDrafts.delete(chamberDraftScope());
      const firstSec = effectiveChamber()?.livingArtifact?.[0]?.id || 'demo-sec-1';
      chamberDemoNotes.push({ id: `dn-${Date.now()}`, sectionId: firstSec, workerId: 'orchestrator', text: `Council nudge: ${text}`, createdAt: new Date().toISOString() });
      renderChamber();
      if (typeof window.toast === 'function') window.toast('Broadcast nudge to all specialists.');
      return;
    }
    if (pendingActions.has('chamber-nudge')) return;
    const taskId = currentTaskId;
    const submitBtn = form.querySelector('button[type="submit"]');
    pendingActions.add('chamber-nudge');
    if (submitBtn) submitBtn.disabled = true;
    try {
      const res = await fetch(`/api/tasks/${encodeURIComponent(taskId)}/conclave/steer`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-g0d-request': '1' },
        credentials: 'same-origin',
        body: JSON.stringify({ workerId: 'orchestrator', message: text }),
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(json.error || 'Could not dispatch council nudge.');
      chamberNudgeDrafts.delete(taskId);
      if (taskId !== currentTaskId || demoMode) return;
      if (inp && inp.isConnected) inp.value = '';
      if (json.conclave) data = json.conclave;
      renderChamber();
      if (typeof window.toast === 'function') window.toast('Council nudge dispatched.');
    } catch (err) {
      if (typeof window.toast === 'function') window.toast(err.message || 'Council nudge failed.');
    } finally {
      pendingActions.delete('chamber-nudge');
      if (submitBtn && submitBtn.isConnected) submitBtn.disabled = false;
    }
  }

  async function submitChamberMarginNote(form) {
    const sectionId = form.dataset.chamberNoteForm || '';
    const workerId = form.dataset.chamberNoteWorker || 'orchestrator';
    const inp = form.querySelector('input');
    const text = String(inp?.value || '').trim();
    if (!text) return;
    if (demoMode || !currentTaskId) {
      chamberDemoNotes.push({ id: `dn-${Date.now()}`, sectionId, workerId, text, createdAt: new Date().toISOString() });
      chamberNoteDrafts.delete(chamberNoteDraftKey(sectionId));
      if (inp) inp.value = '';
      chamberOpenNoteSec = null;
      renderChamber();
      if (typeof window.toast === 'function') window.toast(`Margin note sent to ${workerId.replace(/^demo-/, '')}.`);
      return;
    }
    const key = `margin:${sectionId}`;
    if (pendingActions.has(key)) return;
    const taskId = currentTaskId;
    const submitBtn = form.querySelector('button[type="submit"]');
    pendingActions.add(key);
    if (submitBtn) submitBtn.disabled = true;
    try {
      const res = await fetch(`/api/tasks/${encodeURIComponent(taskId)}/conclave/margin-note`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-g0d-request': '1' },
        credentials: 'same-origin',
        body: JSON.stringify({ sectionId, workerId, text }),
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(json.error || 'Could not send margin note.');
      chamberNoteDrafts.delete(chamberNoteDraftKey(sectionId, taskId));
      if (taskId !== currentTaskId || demoMode) return;
      if (inp && inp.isConnected) inp.value = '';
      if (json.conclave) data = json.conclave;
      chamberOpenNoteSec = null;
      renderChamber();
      if (typeof window.toast === 'function') window.toast('Margin note steered specialist mid-flight.');
    } catch (err) {
      if (typeof window.toast === 'function') window.toast(err.message || 'Margin note failed.');
    } finally {
      pendingActions.delete(key);
      if (submitBtn && submitBtn.isConnected) submitBtn.disabled = false;
    }
  }

  async function handleChamberDecision(btn) {
    const action = btn.dataset.chamberAction || 'decide';
    const decisionId = btn.dataset.chamberDecide || '';
    const choice = btn.dataset.chamberChoice || btn.textContent.trim();
    const targetWorkerId = btn.dataset.chamberWorker || 'orchestrator';
    if (action === 'approval') {
      await resolveApprovalFromConclave(btn.dataset.chamberValue || 'once');
      return;
    }
    if (action === 'crown') {
      await crownContender(btn.dataset.chamberProvider || '', btn.dataset.chamberRace || null);
      renderChamber();
      return;
    }
    if (action === 'review-patch') {
      reviewPatch(btn.dataset.chamberWt, btn.dataset.chamberCand);
      return;
    }
    if (demoMode || !currentTaskId) {
      chamberDemoResolved.set(decisionId, choice);
      renderChamber();
      updateChamberBadge();
      if (typeof window.toast === 'function') window.toast(`Decision locked: ${choice}`);
      return;
    }
    const key = `decide:${decisionId}`;
    if (pendingActions.has(key)) return;
    const taskId = currentTaskId;
    pendingActions.add(key);
    btn.disabled = true;
    try {
      const res = await fetch(`/api/tasks/${encodeURIComponent(taskId)}/conclave/decide`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-g0d-request': '1' },
        credentials: 'same-origin',
        body: JSON.stringify({ decisionId, choice, targetWorkerId }),
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(json.error || 'Could not dispatch decision.');
      if (taskId !== currentTaskId || demoMode) return;
      if (json.conclave) data = json.conclave;
      renderChamber();
      updateChamberBadge();
      if (typeof window.toast === 'function') window.toast('Decision dispatched to council.');
    } catch (err) {
      if (typeof window.toast === 'function') window.toast(err.message || 'Decision failed.');
    } finally {
      pendingActions.delete(key);
      if (btn && btn.isConnected) btn.disabled = false;
    }
  }

  function renderChamber() {
    const pane = document.getElementById('conclave-view-chamber');
    if (!pane) return;
    const scope = chamberDraftScope();
    const sameScope = pane.dataset.chamberScope === scope;
    if (sameScope) {
      const prevSoc = pane.querySelector('#chamber-socratic-input');
      if (prevSoc) {
        if (prevSoc.value) chamberSocraticDrafts.set(scope, prevSoc.value);
        else chamberSocraticDrafts.delete(scope);
      }
      const prevNudge = pane.querySelector('#chamber-nudge-input');
      if (prevNudge) {
        if (prevNudge.value) chamberNudgeDrafts.set(scope, prevNudge.value);
        else chamberNudgeDrafts.delete(scope);
      }
      pane.querySelectorAll('[data-chamber-note-input]').forEach(el => {
        const secId = el.dataset.chamberNoteInput;
        if (!secId) return;
        const k = chamberNoteDraftKey(secId, scope);
        if (el.value) chamberNoteDrafts.set(k, el.value);
        else chamberNoteDrafts.delete(k);
      });
    }
    const activeEl = document.activeElement;
    let restoreFocus = null;
    if (sameScope && activeEl && pane.contains(activeEl)) {
      const selStart = typeof activeEl.selectionStart === 'number' ? activeEl.selectionStart : null;
      const selEnd = typeof activeEl.selectionEnd === 'number' ? activeEl.selectionEnd : null;
      if (activeEl.id === 'chamber-socratic-input') restoreFocus = { sel: '#chamber-socratic-input', selStart, selEnd };
      else if (activeEl.id === 'chamber-nudge-input') restoreFocus = { sel: '#chamber-nudge-input', selStart, selEnd };
      else if (activeEl.dataset?.chamberNoteInput) restoreFocus = { sel: `[data-chamber-note-input="${CSS.escape(activeEl.dataset.chamberNoteInput)}"]`, selStart, selEnd };
    }
    pane.dataset.chamberScope = scope;
    const applyRestoreFocus = () => {
      if (!restoreFocus) return;
      const target = pane.querySelector(restoreFocus.sel);
      if (target) {
        target.focus({ preventScroll: true });
        if (restoreFocus.selStart !== null && typeof target.setSelectionRange === 'function') {
          try { target.setSelectionRange(restoreFocus.selStart, restoreFocus.selEnd ?? restoreFocus.selStart); } catch {}
        }
      }
    };
    const ch = effectiveChamber();
    const sections = ch?.livingArtifact || [];
    const decisions = ch?.decisions || [];
    const ep = ch?.epistemic || { convergedCount: 0, tensionCount: 0, streamingCount: 0, pendingDecisions: 0, convergencePct: 0 };
    const autonomy = (demoMode || !currentTaskId || !ch?.autonomy) ? chamberDemoAutonomy : ch.autonomy;
    const hasContent = sections.length > 0 || decisions.length > 0;

    const autonomyMeta = {
      tight: 'Checks in before major turns',
      balanced: 'Pauses only for conflicts or risky actions',
      sovereign: 'Runs end-to-end with reversible checkpoints',
    };
    const dialHtml = `<div class="chamber-dial" role="group" aria-label="Council autonomy level">
      ${['tight', 'balanced', 'sovereign'].map(lvl => `<button type="button" class="chamber-dial-btn${autonomy === lvl ? ' active' : ''}" data-chamber-autonomy="${lvl}" aria-pressed="${autonomy === lvl ? 'true' : 'false'}" title="${esc(autonomyMeta[lvl])}">${lvl[0].toUpperCase() + lvl.slice(1)}</button>`).join('')}
    </div>`;

    if (!hasContent) {
      const socModes = [
        { id: 'parallel', label: 'Diverge', hint: 'Specialists explore independent angles simultaneously' },
        { id: 'debate', label: 'Challenge', hint: 'Specialists critique and stress-test each other live' },
        { id: 'critique', label: 'Converge', hint: 'Build, audit, and synthesize into one ready brief' },
      ];
      const starters = [
        { label: 'Architecture stress-test', prompt: 'Design the optimal architecture for our current system and stress-test every failure mode.' },
        { label: 'Deep research brief', prompt: 'Investigate tradeoffs, gather concrete evidence, and synthesize an executive recommendation on: ' },
        { label: 'Security & edge-case audit', prompt: 'Audit our critical paths for subtle bugs, race conditions, and security edge cases.' },
      ];
      const activeHint = (socModes.find(m => m.id === chamberSocraticMode) || socModes[0]).hint;
      pane.innerHTML = `<div class="chamber-standby">
        <div class="chamber-standby-top">
          <div>
            <h3 class="chamber-standby-title">Convene a Council</h3>
            <p class="chamber-standby-sub">Multiple specialists co-author one living document — you steer in the margins and make only the key calls.</p>
          </div>
          <div class="chamber-dial-wrap">
            ${dialHtml}
            <span class="chamber-dial-caption">${esc(autonomyMeta[autonomy] || '')}</span>
          </div>
        </div>
        <form class="chamber-socratic-form" id="chamber-socratic-form">
          <textarea id="chamber-socratic-input" rows="3" maxlength="4000" placeholder="What should your council resolve together?" aria-label="Council objective">${esc(chamberSocraticDrafts.get(scope) || '')}</textarea>
          <div class="chamber-starters" role="group" aria-label="Starter prompts">
            ${starters.map(s => `<button type="button" class="chamber-starter-chip" data-chamber-starter="${esc(s.prompt)}">${esc(s.label)}</button>`).join('')}
          </div>
          <div class="chamber-socratic-bar">
            <div class="chamber-socratic-modes" role="group" aria-label="Council shape">
              ${socModes.map(m => `<button type="button" class="chamber-soc-btn${chamberSocraticMode === m.id ? ' active' : ''}" data-chamber-socratic-mode="${m.id}" aria-pressed="${chamberSocraticMode === m.id ? 'true' : 'false'}">${m.label}</button>`).join('')}
            </div>
            <div class="chamber-socratic-actions">
              <button type="button" class="button button-quiet" id="chamber-preview-btn">Preview</button>
              <button type="submit" class="button button-primary clp-launch-btn">Convene</button>
            </div>
          </div>
          <p class="chamber-socratic-hint">${esc(activeHint)}</p>
        </form>
      </div>`;
      applyRestoreFocus();
      return;
    }

    const workers = data?.workers || [];
    const presenceHtml = workers.slice(0, 5).map(w => {
      const live = ['thinking', 'streaming', 'tool', 'recovering'].includes(w.status);
      return `<span class="chamber-presence-pill${live ? ' is-live' : ''}"><span class="chamber-presence-dot" aria-hidden="true"></span>${esc(w.displayName || w.role || 'agent')}</span>`;
    }).join('');

    // Full-screen Ambient Council Ribbon: visual specialist nodes + live epistemic connection arcs
    const ribbonNodes = sections.slice(0, 4).map((sec, idx) => {
      const isLocked = Boolean(sec.locked || chamberDemoLocked.has(sec.id));
      const stateCls = isLocked ? 'is-locked' : `is-${esc(sec.status)}`;
      const stateWord = isLocked ? 'Endorsed' : (sec.status === 'streaming' ? 'Writing…' : (sec.status === 'tension' ? 'Needs call' : 'Aligned'));
      return `<button type="button" class="chamber-ribbon-node ${stateCls}" data-chamber-focus-sec="${esc(sec.id)}" title="Jump to ${esc(sec.heading)}">
        <span class="chamber-ribbon-ring" aria-hidden="true"><span class="chamber-ribbon-core"></span></span>
        <span class="chamber-ribbon-copy">
          <strong>${esc(sec.author)}</strong>
          <small>${esc(shortModel(sec.modelLabel))} · ${esc(stateWord)}</small>
        </span>
      </button>${idx < Math.min(sections.length, 4) - 1 ? `<span class="chamber-ribbon-arc${sec.status === 'tension' ? ' is-tension' : ''}" aria-hidden="true"></span>` : ''}`;
    }).join('');

    const artifactHtml = sections.map(sec => {
      const noteOpen = chamberOpenNoteSec === sec.id;
      const notesHtml = (sec.marginNotes || []).map(n => `<div class="chamber-margin-chip"><span class="chamber-margin-tag">Steer</span><span>${esc(n.text)}</span></div>`).join('');
      const bodyHtml = typeof window.formatMessageBody === 'function'
        ? window.formatMessageBody(sec.content || '', true)
        : `<p>${esc(sec.content || '')}</p>`;
      const isLocked = Boolean(sec.locked || chamberDemoLocked.has(sec.id));
      const isPruned = Boolean(chamberPruneMode && sec.highSignal === false && !isLocked);
      const sigs = Array.isArray(sec.signals) ? sec.signals : [];
      const signalsHtml = sigs.length
        ? `<div class="chamber-signal-row">${sigs.map(sg => {
            const lbl = sg.kind === 'stop' ? 'Stop signal' : (sg.kind === 'verified' ? 'Verified' : 'Needs proof');
            const cleanBody = String(sg.text || '').replace(/^(?:stop\s+signal|verified|needs\s+proof)\s*[:·-]\s*/i, '');
            return `<span class="chamber-sig-chip is-${esc(sg.kind)}" title="${esc(cleanBody)}"><strong>${esc(lbl)}</strong><span>${esc(cleanBody)}</span></span>`;
          }).join('')}</div>`
        : '';
      const statusLabel = isLocked ? 'Endorsed' : (sec.status === 'streaming' ? 'Writing live' : (sec.status === 'tension' ? 'Needs your call' : 'Aligned'));
      return `<article class="chamber-section is-${esc(sec.status)}${isLocked ? ' is-locked' : ''}${isPruned ? ' is-pruned' : ''}" data-chamber-section="${esc(sec.id)}">
        <header class="chamber-sec-head">
          <div class="chamber-sec-meta">
            <div class="chamber-sec-title-row"><span class="chamber-sec-dot" aria-hidden="true"></span><h4 class="chamber-sec-title">${esc(sec.heading)}</h4></div>
            <div class="chamber-sec-sub-row"><span class="chamber-sec-author">${esc(shortModel(sec.modelLabel))}</span><span class="chamber-ep-sep" aria-hidden="true">·</span><span class="chamber-sec-state">${esc(statusLabel)}</span></div>
          </div>
          <div class="chamber-sec-actions">
            <button type="button" class="chamber-lock-trigger${isLocked ? ' is-locked' : ''}" data-chamber-lock="${esc(sec.id)}" data-chamber-worker="${esc(sec.workerId || 'orchestrator')}" aria-pressed="${isLocked ? 'true' : 'false'}" title="${isLocked ? 'Remove endorsement' : 'Endorse this section as ground truth'}">${isLocked ? '✓ Endorsed' : '✓ Endorse'}</button>
            <button type="button" class="chamber-note-trigger" data-chamber-note-open="${esc(sec.id)}" aria-expanded="${noteOpen ? 'true' : 'false'}" title="Send a non-blocking steering note to ${esc(sec.author)}">+ Steer</button>
          </div>
        </header>
        ${signalsHtml}
        <div class="chamber-sec-body">${bodyHtml}</div>
        ${notesHtml ? `<div class="chamber-sec-notes">${notesHtml}</div>` : ''}
        ${noteOpen ? `<form class="chamber-note-form" data-chamber-note-form="${esc(sec.id)}" data-chamber-note-worker="${esc(sec.workerId || 'orchestrator')}">
          <input type="text" data-chamber-note-input="${esc(sec.id)}" value="${esc(chamberNoteDrafts.get(chamberNoteDraftKey(sec.id, scope)) || '')}" maxlength="600" placeholder="Guide ${esc(sec.author)} on this section… (Enter to send)" aria-label="Steering note for ${esc(sec.heading)}">
          <button type="submit" class="button button-primary chamber-note-send">Send</button>
        </form>` : ''}
      </article>`;
    }).join('');

    let firstPendingSeen = false;
    const queueHtml = decisions.length
      ? decisions.map(d => {
          const isFirstPending = !d.resolved && !firstPendingSeen;
          if (isFirstPending) firstPendingSeen = true;
          const kindLabel = d.kind === 'approval' ? 'Security Check' : (d.kind === 'tension' ? 'Disagreement' : 'Direction Call');
          const optsHtml = d.resolved
            ? `<div class="chamber-dec-resolved">✓ Decided · ${esc(d.resolvedChoice || 'Locked')}</div>`
            : `<div class="chamber-dec-opts">${(d.options || []).map((o, idx) => `<button type="button" class="button ${o.danger ? 'button-danger' : (o.primary ? 'button-primary' : 'button-quiet')} chamber-dec-btn" data-chamber-decide="${esc(d.id)}" data-chamber-action="${esc(o.action || 'decide')}" data-chamber-choice="${esc(o.choice || o.label)}" data-chamber-worker="${esc(o.targetWorkerId || 'orchestrator')}" data-chamber-value="${esc(o.value || '')}" data-chamber-provider="${esc(o.providerId || '')}" data-chamber-race="${esc(o.raceId || '')}" data-chamber-wt="${esc(o.worktreeId || '')}" data-chamber-cand="${esc(o.candidateId || '')}">${isFirstPending && idx < 3 ? `<kbd class="chamber-keycap">${idx + 1}</kbd>` : ''}<span>${esc(o.label)}</span></button>`).join('')}</div>`;
          return `<article class="chamber-dec-card is-${esc(d.kind)}${d.resolved ? ' is-resolved' : ''}${isFirstPending ? ' is-next' : ''}">
            <div class="chamber-dec-top"><span class="chamber-dec-kind">${esc(kindLabel)}</span>${isFirstPending ? '<span class="chamber-key-hint">Press 1 or 2</span>' : ''}</div>
            <h5 class="chamber-dec-title">${esc(d.title)}</h5>
            <p class="chamber-dec-detail">${esc(d.detail)}</p>
            ${optsHtml}
          </article>`;
        }).join('')
      : '<div class="chamber-queue-clear"><p>All clear</p><span>Your council is running autonomously. Only high-leverage calls appear here.</span></div>';

    const convPct = Number.isFinite(Number(ep.convergencePct)) ? Math.max(0, Math.min(100, Math.round(Number(ep.convergencePct)))) : 0;
    const pendingDecs = Number.isFinite(Number(ep.pendingDecisions)) ? Math.max(0, Math.round(Number(ep.pendingDecisions))) : 0;
    const allAligned = Boolean(ep.quorumReached || (pendingDecs === 0 && convPct >= 100));
    const convBucket = Math.min(100, Math.max(0, Math.round(convPct / 10) * 10));
    const statusSummary = allAligned ? 'Quorum reached · Ready' : `${convPct}% aligned`;
    const pendingGate = data?.conclaveSession?.pendingGate || null;
    const isGated = !demoMode && (Boolean(pendingGate) || data?.conclaveSession?.status === 'waiting_human');
    const gateBannerHtml = isGated
      ? `<div class="chamber-gate-banner" role="status">
          <div class="chamber-gate-copy">
            <span class="chamber-gate-pill">Council Paused</span>
            <span>${esc(pendingGate?.reason || 'Waiting for your review before advancing to the next round.')}</span>
          </div>
          <button type="button" class="button button-primary chamber-resume-btn" id="chamber-resume-btn">Resume Council</button>
        </div>`
      : '';
    pane.innerHTML = `<div class="chamber-shell${allAligned ? ' is-all-aligned' : ''}">
      <div class="chamber-topbar">
        <div class="chamber-epistemic">
          <span class="chamber-conv-pct">${esc(statusSummary)}</span>
          <span class="chamber-ep-sep" aria-hidden="true">·</span>
          <span>${pendingDecs} ${pendingDecs === 1 ? 'open call' : 'open calls'}</span>
          ${presenceHtml ? `<span class="chamber-ep-sep" aria-hidden="true">·</span><div class="chamber-presence">${presenceHtml}</div>` : ''}
        </div>
        <div class="chamber-topbar-right">
          ${demoMode && allAligned ? '<button type="button" class="button button-quiet chamber-reset-btn" id="chamber-reset-demo">Replay Demo</button>' : ''}
          ${dialHtml}
        </div>
        <div class="chamber-conv-track" aria-hidden="true"><div class="chamber-conv-fill pct-${convBucket}"></div></div>
      </div>
      ${gateBannerHtml}
      <div class="chamber-ribbon${allAligned ? ' is-quorum' : ''}" aria-label="Active council members">${ribbonNodes}</div>
      <div class="chamber-columns">
        <div class="chamber-artifact-col">
          <div class="chamber-col-head">
            <span class="chamber-col-label">Living Document</span>
            <div class="chamber-col-tools">
              <button type="button" class="chamber-prune-toggle${chamberPruneMode ? ' is-active' : ''}" id="chamber-prune-toggle" aria-pressed="${chamberPruneMode ? 'true' : 'false'}" title="Focus only on high-signal evidence & unresolved tensions (Physarum pruning)">${chamberPruneMode ? 'High-signal only' : 'All sections'}</button>
            </div>
          </div>
          <div class="chamber-artifact-list">${artifactHtml}</div>
        </div>
        <aside class="chamber-queue-col" aria-label="Your Calls">
          <div class="chamber-col-head"><span class="chamber-col-label">Your Calls${pendingDecs ? ` · ${pendingDecs}` : ''}</span><span class="chamber-col-sub">${autonomy === 'sovereign' ? 'Safe-to-try consent' : 'Interrupt-by-exception'}</span></div>
          <div class="chamber-queue-list">${queueHtml}</div>
        </aside>
      </div>
      <form class="chamber-nudge-bar" id="chamber-nudge-form" autocomplete="off">
        <input type="text" id="chamber-nudge-input" value="${esc(chamberNudgeDrafts.get(scope) || '')}" maxlength="1000" placeholder="Nudge the whole council mid-flight without pausing anyone…" aria-label="Nudge council mid-flight">
        <button type="submit" class="button button-primary chamber-nudge-btn">Nudge Council</button>
      </form>
    </div>`;
    applyRestoreFocus();
  }

  function renderCards() {
    const el = document.getElementById('conclave-view-cards');
    if (!el) return;
    const commitCards = (html) => {
      if (el.dataset.lastHtml === html) return;
      el.dataset.lastHtml = html;
      el.innerHTML = html;
    };
    if (data?.mode === 'arena' && data?.arena) {
      const arena = data.arena;
      const raceId = arena.raceId || '';
      const rKey = raceStateKey(currentTaskId, raceId);
      const hideNames = blindMode && !blindRevealedRaces.has(rKey);
      const crownedId = crownedByRace.get(rKey) || arena.crownedWinnerId || null;
      const effectiveWinner = crownedId || arena.winnerId || null;
      const hasFinished = (arena.contenders || []).some(c => c.status === 'completed' || c.grade);
      const toolbarHtml = `<div class="conclave-race-toolbar">
        <button type="button" class="button button-quiet" data-conclave-blind-toggle>${hideNames ? '◉ Reveal Models' : '◌ Blind Mode'}</button>
        ${hasFinished ? '<button type="button" class="button button-quiet conclave-match-card-btn" data-conclave-copy-match>⧉ Copy Match Card</button>' : ''}
      </div>`;
      commitCards(`${toolbarHtml}<div class="conclave-cards-grid">${(arena.contenders || []).map(c => {
        const isWinner = effectiveWinner ? c.providerId === effectiveWinner : Boolean(c.isWinner);
        const isCrowned = crownedId && c.providerId === crownedId;
        const displayName = hideNames ? `Contender ${c.slot}` : c.label;
        const canCrown = Boolean(!demoMode && currentTaskId && c.providerId && (c.status === 'completed' || c.grade));
        return `<article class="conclave-card ${isWinner ? 'is-winner' : ''}">
          <header class="conclave-card-head">
            <span class="conclave-role-chip">Contender ${esc(c.slot)}</span>
            <span class="conclave-status-pill tone-${isWinner ? 'gold' : c.status === 'completed' ? 'sage' : 'violet'}">${esc(isCrowned ? '♛ Crowned' : isWinner ? '♛ Winner' : c.status)}</span>
          </header>
          <strong class="conclave-card-model">${!hideNames && window.G0DModelIcons ? window.G0DModelIcons.svg({ id: c.providerId, label: c.label }, { size: 14 }) : ''}<span>${esc(displayName)}</span></strong>
          <p class="conclave-card-meta">${fmtMs(c.durationMs)}${c.grade ? ` · Score ${c.grade.total}/15 (F${c.grade.fidelity} C${c.grade.completeness} L${c.grade.clarity})` : ''}</p>
          ${c.grade?.reason ? `<p class="conclave-card-tail">${esc(c.grade.reason)}</p>` : ''}
          ${canCrown ? `<footer class="conclave-card-foot"><button type="button" class="button ${isCrowned ? 'button-primary' : 'button-secondary'} race-crown-btn" data-conclave-crown="${esc(c.providerId)}" data-conclave-race-id="${esc(raceId)}"${isCrowned ? ' disabled' : ''}>${isCrowned ? '♛ Crowned (+Elo)' : '♛ Crown Winner'}</button></footer>` : ''}
        </article>`;
      }).join('')}${arena.judge ? `
        <article class="conclave-card">
          <header class="conclave-card-head">
            <span class="conclave-role-chip">Tastemaker Judge</span>
            <span class="conclave-status-pill tone-amber">${esc(arena.judge.status)}</span>
          </header>
          <strong class="conclave-card-model">${!hideNames && window.G0DModelIcons ? window.G0DModelIcons.svg({ id: arena.judge.providerId, label: arena.judge.label }, { size: 14 }) : ''}<span>${esc(hideNames ? 'Blind Judge' : arena.judge.label)}</span></strong>
          <p class="conclave-card-tail">${esc(arena.note || 'Evaluates drafts blindly for fidelity, completeness, and clarity.')}</p>
        </article>` : ''}</div>`);
      return;
    }
    if (data?.mode === 'diff_race' && data?.worktreeRace?.candidates?.length) {
      const race = data.worktreeRace;
      const applied = race.appliedCandidateId;
      commitCards(`<div class="conclave-cards-grid">${race.candidates.map(c => {
        const isApplied = applied === c.id;
        const canReview = c.status === 'ready' || isApplied;
        return `<article class="conclave-card ${isApplied ? 'is-winner' : ''}">
          <header class="conclave-card-head">
            <span class="conclave-role-chip">Patch ${esc(c.slot)}</span>
            <span class="conclave-status-pill tone-${c.syntax?.issue || c.status === 'failed' ? 'coral' : isApplied ? 'gold' : 'violet'}">${esc((isApplied ? 'Applied · ' : '') + (canReview ? patchStatus(c) : c.status))}</span>
          </header>
          <strong class="conclave-card-model">${esc(c.label)}</strong>
          <p class="conclave-card-meta">+${c.additions} / -${c.deletions} lines · ${fmtMs(c.elapsedMs)}</p>
          ${c.error ? `<p class="conclave-card-tail">${esc(c.error)}</p>` : ''}
          ${c.files?.length ? `<div class="conclave-file-chips">${c.files.slice(0, 4).map(f => `<span class="conclave-file-chip">${esc(f.split('/').pop())}</span>`).join('')}</div>` : ''}
          <footer class="conclave-card-foot">
            <button type="button" class="button ${isApplied ? 'button-primary' : 'button-secondary'}" data-diff-wt="${esc(race.worktreeId)}" data-diff-review="${esc(c.id)}" ${canReview ? '' : 'disabled'}>${isApplied ? 'View applied patch' : 'Review patch'}</button>
          </footer>
        </article>`;
      }).join('')}</div>`);
      return;
    }
    const workers = data?.workers || [];
    if (!workers.length) {
      commitCards('<div class="conclave-empty-cards"><p>No active specialists yet. Convene a council from <strong>Chamber</strong> or <strong>Stage</strong>, or click <strong>Preview</strong>.</p></div>');
      return;
    }
    const conflictFiles = new Set((data?.fileConflicts || []).map(c => c.file));
    const bbEntries = data?.conclaveSession?.blackboard || [];
    const bbHtml = bbEntries.length ? `
      <section class="conclave-blackboard" aria-label="Shared Conclave Blackboard">
        <div class="conclave-bb-title"><strong>✦ Shared Blackboard</strong><span>${esc(data.conclaveSession.modeLabel || 'Conclave')} · ${bbEntries.length} ${bbEntries.length === 1 ? 'note' : 'notes'}</span></div>
        <div class="conclave-bb-list">${bbEntries.map(e => `
          <details class="conclave-bb-entry">
            <summary class="conclave-bb-head"><strong>R${esc(e.round)} · ${esc(cleanSigil(e.sigil, '✦'))} ${esc(e.agentName || e.role)}</strong><span class="conclave-bb-kind">${esc(e.kind || 'finding')} · ${esc(shortModel(e.modelLabel || 'Auto'))}</span></summary>
            <p class="conclave-bb-excerpt">${esc(String(e.excerpt || '').slice(0, 900))}</p>
          </details>`).join('')}</div>
      </section>` : '';
    commitCards(`<div class="conclave-cards-grid">${workers.map(w => {
      const st = statusInfo(w.status);
      const selected = w.workerId === selectedWorkerId;
      const files = (w.files || []).slice(0, 4);
      const snippet = w.streamTail || w.summary || w.prompt || 'Awaiting output…';
      const costBits = w.approxTokens ? ` · ${fmtTokens(w.approxTokens)} · ${fmtCost(w.estimatedCostUsd)}` : '';
      return `<article class="conclave-card ${selected ? 'is-selected' : ''} ${w.isMvp ? 'is-winner' : ''} tone-${st.tone}">
        <header class="conclave-card-head">
          <div class="conclave-card-badges">
            <span class="conclave-role-chip">${esc(w.displayName || w.role)}</span>
            ${w.dialect ? `<span class="conclave-dialect-chip" title="Compiled native prompt dialect">${esc(w.dialect)}</span>` : ''}
            ${w.isMvp ? '<span class="conclave-mvp-badge">★ MVP</span>' : ''}
          </div>
          <span class="conclave-status-pill tone-${st.tone}">${esc(w.tool && st.active ? w.tool : st.label)}</span>
        </header>
        <strong class="conclave-card-model">${window.G0DModelIcons ? window.G0DModelIcons.svg({ id: w.providerId, label: w.modelLabel }, { size: 14 }) : ''}<span>${esc(shortModel(w.modelLabel || w.providerId || 'Auto'))}</span></strong>
        <p class="conclave-card-meta">${esc(`${w.calls || 0} call${w.calls === 1 ? '' : 's'} · ${fmtMs(w.durationMs)}${costBits}`)}</p>
        <p class="conclave-card-tail">${esc(snippet.slice(0, 180))}</p>
        ${files.length ? `<div class="conclave-file-chips">${files.map(f => `<span class="conclave-file-chip ${conflictFiles.has(f) ? 'is-conflict' : ''}">${esc(f.split('/').pop())}</span>`).join('')}</div>` : ''}
        <footer class="conclave-card-foot">
          <button type="button" class="button button-secondary" data-conclave-select="${esc(w.workerId)}">${selected ? 'Inspecting' : 'Inspect & Steer'}</button>
        </footer>
      </article>`;
    }).join('')}</div>${bbHtml}`);
  }

  function renderInspector() {
    const panel = document.getElementById('conclave-inspector');
    if (!panel) return;
    let worker = (data?.workers || []).find(w => w.workerId === selectedWorkerId);
    if (worker && activeLens === 'stage' && worker.conclaveRunId && worker.conclaveRunId === data?.conclaveSession?.runId &&
        data.conclaveSession.workflowId === 'lead-team') {
      const latest = stageSnapshot().workers.find(w => w.role === worker.role && w.conclaveRunId === worker.conclaveRunId);
      if (latest && latest.workerId !== worker.workerId) {
        worker = latest;
        selectedWorkerId = latest.workerId;
      }
    }
    const focusThread = Boolean(worker && !forceShowLaunchpad && !demoMode && activeLens === 'stage' &&
      data?.conclaveSession?.workflowId === 'lead-team' && worker.conclaveRunId === data.conclaveSession.runId);
    dockEl().classList.toggle('ct-focus', focusThread);
    // Keep selection out of the banner HTML so a poll cannot replace a pressed button.
    const visible = worker && !forceShowLaunchpad && activeLens !== 'apps';
    dockEl().querySelectorAll('[data-team-worker]').forEach(btn => {
      const pressed = String(Boolean(visible && btn.dataset.teamWorker === worker.workerId));
      if (btn.getAttribute('aria-pressed') !== pressed) btn.setAttribute('aria-pressed', pressed);
    });
    if (!visible) {
      window.G0DWorkerThread.clear();
      panel.classList.add('hidden');
      return;
    }
    panel.classList.remove('hidden');
    const st = statusInfo(worker.status);
    const setT = (id, v) => {
      const el = document.getElementById(id);
      const next = String(v);
      if (el && el.textContent !== next) el.textContent = next;
    };
    const cs = data?.conclaveSession;
    const report = !demoMode && cs?.canCorrect && cs.blackboard.find(e => e.workerId === worker.workerId && e.kind === 'report');
    const form = document.getElementById('pi-steer-form');
    const input = document.getElementById('pi-steer-input');
    const submit = form.querySelector('[type="submit"]');
    const retry = document.getElementById('pi-retry');
    form.dataset.report = String(Boolean(report));
    const isTeam = !demoMode && cs?.workflowId === 'lead-team' && worker.conclaveRunId === cs.runId;
    const readOnly = worker.kind === 'crew' ? !worker.canSteer
      : isTeam ? report?.paused || (!report && !st.active) : worker.conclaveRunId && !st.active && !demoMode;
    form.classList.toggle('hidden', readOnly);
    const disabled = Boolean(report && (!cs.remainingCalls || pendingActions.has('correct')));
    input.disabled = disabled;
    input.placeholder = report ? 'Ask this specialist a follow-up…' : 'Steer this worker…';
    input.setAttribute('aria-label', report ? 'Specialist follow-up' : 'Steer worker');
    submit.textContent = report ? 'Ask' : 'Steer';
    submit.disabled = disabled || pendingActions.has('pi-steer');
    retry.classList.toggle('hidden', !report || report.ok || report.paused);
    retry.disabled = disabled;
    const receipt = { queued: 'Instruction queued for the next turn.', applied: 'Instruction added to worker context.', not_applied: 'Worker stopped before the instruction was applied.' }[worker.steerState];
    document.getElementById('pi-cost').classList.toggle('hidden', !report && !receipt);
    if (receipt) setT('pi-cost', receipt);
    if (report) setT('pi-cost', cs.remainingCalls
      ? `Up to ${Math.min(cs.remainingCalls, 8)} calls · ${cs.remainingCalls} left · Lead answer stays unchanged`
      : 'No calls left. Increase the chat budget to continue.');
    setT('pi-role', worker.displayName || worker.role || 'worker');
    setT('pi-model', worker.modelLabel || worker.providerId || 'Auto');
    const stEl = document.getElementById('pi-status');
    if (stEl) {
      const nextLabel = worker.tool && st.active ? `${st.label} · ${worker.tool}` : st.label;
      if (stEl.textContent !== nextLabel) stEl.textContent = nextLabel;
      const nextCls = `conclave-status-pill tone-${st.tone}`;
      if (stEl.className !== nextCls) stEl.className = nextCls;
    }
    const dialectParts = [];
    if (worker.harnessId) dialectParts.push(worker.harnessId);
    if (worker.dialect) dialectParts.push(`${worker.dialect} dialect`);
    if (typeof worker.quotaRouting === 'string' && worker.quotaRouting) dialectParts.push(worker.quotaRouting);
    else if (worker.quotaRouting?.mode) dialectParts.push(worker.quotaRouting.mode.replace('_', ' '));
    const dialectBits = dialectParts.length ? ` · ${dialectParts.join(' · ')}` : '';
    setT('pi-meta', `${worker.kind === 'crew' ? 'Coding Crew' : worker.viaHarness ? 'External CLI Harness' : 'Specialist Subagent'}${dialectBits} · ${worker.calls || 0} ${worker.calls === 1 ? 'call' : 'calls'} · ${fmtMs(worker.durationMs)}${worker.approxTokens ? ` · ${fmtTokens(worker.approxTokens)} (${fmtCost(worker.estimatedCostUsd)})` : ''}${worker.isMvp ? ' · ★ MVP' : ''}${worker.tools?.length ? ` · Tools: ${[...new Set(worker.tools)].join(', ')}` : ''}`);
    const filesEl = document.getElementById('pi-files');
    if (filesEl) {
      const files = worker.files || [];
      filesEl.classList.toggle('hidden', files.length === 0);
      const filesHtml = files.map(f => `<span class="conclave-file-chip">${esc(f)}</span>`).join('');
      if (filesEl.dataset.lastHtml !== filesHtml) {
        filesEl.dataset.lastHtml = filesHtml;
        filesEl.innerHTML = filesHtml;
      }
    }
    const outEl = document.getElementById('pi-output');
    const response = String(worker.summary || worker.streamTail || worker.prompt || 'Working…');
    const nextOut = worker.question ? `You · ${worker.question}\n\n${response}` : response;
    const sel = window.getSelection?.();
    const selectingOutput = Boolean(outEl && sel && !sel.isCollapsed && outEl.contains(sel.anchorNode));
    const threaded = window.G0DWorkerThread.render({ taskId: currentTaskId, worker, cs, report, isTeam,
      active: st.active, demoMode, busy: pendingActions.has('correct'), response });
    if (!threaded && outEl && outEl.textContent !== nextOut && !selectingOutput) outEl.textContent = nextOut;
  }

  const { prepCanvas, drawRoundedRect, drawStage, drawDiffRace, drawArenaRace, drawTimeline } = createStageDrawers({
    getCtx: () => ({ currentTaskId, data, selectedWorkerId, hoveredWorkerId, animPhase, blindMode, blindRevealedRaces, stageHitTargets, timelineHitTargets }),
    fmtMs, shortModel, roleColor, statusInfo, resolveWorkerTimes, getEffectiveData, raceStateKey,
  });
  async function loadSnapshot(taskId) {
    if (!taskId || demoMode) return;
    const token = ++fetchToken;
    try {
      const res = await fetch(`/api/tasks/${encodeURIComponent(taskId)}/conclave`);
      if (!res.ok || token !== fetchToken || taskId !== currentTaskId || demoMode) return;
      const next = await res.json();
      if (token !== fetchToken || taskId !== currentTaskId || demoMode) return;
      data = next;
      if (data?.arena?.raceId && data.arena.crownedWinnerId) {
        crownedByRace.set(raceStateKey(taskId, data.arena.raceId), data.arena.crownedWinnerId);
      }
      renderAll();
      // Auto-open gently if multiple workers or an active arena/crew are running for the first time on this task
      const autoTrigger = (data.stats?.activeWorkers >= 2) || (data.mode === 'crew' && data.crew?.status === 'running') || (data.mode === 'arena' && (data.arena?.status === 'drafting' || data.arena?.status === 'grading'));
      if (autoTrigger && !isOpenState && !autoOpenedTaskIds.has(taskId)) {
        autoOpenedTaskIds.add(taskId);
        open();
      }
    } catch {}
  }

  function syncTask(task) {
    window.G0DNativeApps.syncTask(task);
    const nextId = task?.id || null;
    if (nextId !== currentTaskId) {
      fetchToken += 1;
      currentTaskId = nextId;
      selectedWorkerId = null;
      const steer = document.getElementById('pi-steer-input');
      if (steer) steer.value = '';
      hoveredWorkerId = null;
      forceShowLaunchpad = false;
      replayPlaying = false;
      replayProgress = 100;
      if (demoMode) stopDemo();
      chamberDemoLocked.clear();
      chamberDemoNotes = [];
      chamberDemoResolved.clear();
      chamberDemoAutonomy = 'balanced';
      chamberOpenNoteSec = null;
      cancelInFlightCast();
      castPersonas = [];
      castProviders = [];
      castSource = '';
      window.G0DConclaveWorkflows?.reset();
      renderCastRoom();
      data = null;
      renderAll();
      updateHeaderBadge();
    }
    if (nextId && !demoMode) {
      loadSnapshot(nextId);
    } else {
      renderAll();
      updateHeaderBadge();
    }
  }

  function ingestStreamEvent(delta) {
    if (!delta || !currentTaskId) return;
    if (delta.taskId && delta.taskId !== currentTaskId) return;
    if (demoMode && (delta.type === 'subagent.started' || delta.type === 'race.dispatched' || delta.type === 'race.contender')) {
      stopDemo();
      data = null;
    }
    if (demoMode) return;
    if (delta.type === 'subagent.started' || delta.type === 'subagent.progress' || delta.type === 'subagent.completed') {
      if (delta.type === 'subagent.started') forceShowLaunchpad = false;
      const wk = delta.worker;
      if (!wk?.workerId) return;
      if (!data) {
        data = {
          taskId: currentTaskId, title: '', status: 'running', mode: 'swarm',
          orchestrator: { modelLabel: 'Orchestrator', status: 'running', calls: 0, maxCalls: 250, recoveries: 0 },
          workers: [], arena: null, failovers: [], fileConflicts: [], pendingApproval: null,
          stats: { totalWorkers: 0, activeWorkers: 0, completedWorkers: 0, failedWorkers: 0, totalCalls: 0 },
        };
      }
      const idx = data.workers.findIndex(w => w.workerId === wk.workerId);
      if (idx >= 0) data.workers[idx] = { ...data.workers[idx], ...wk };
      else data.workers.push(wk);
      data.mode = data.crew ? 'crew' : 'swarm';
      data.stats.totalWorkers = data.workers.length;
      data.stats.activeWorkers = data.workers.filter(w => ['thinking', 'streaming', 'tool', 'recovering'].includes(w.status)).length;
      data.stats.completedWorkers = data.workers.filter(w => w.status === 'completed').length;
      if (data.stats.activeWorkers >= 2 && !isOpenState && !autoOpenedTaskIds.has(currentTaskId)) {
        autoOpenedTaskIds.add(currentTaskId);
        open();
      }
      renderAll();
      return;
    }
    if (delta.type === 'conclave.update' || delta.type === 'conclave.steered' || delta.type === 'race.dispatched' || delta.type === 'race.result' || delta.type === 'race.completed' || delta.type === 'race.crowned' || delta.type === 'permission.requested') {
      loadSnapshot(currentTaskId);
    }
  }

  // ── Conclave Agent Stats Builder & Cross-Harness Roster ──
  let rosterLoadInFlight = null;
  async function loadRoster(force = false) {
    if (rosterData && !force) {
      renderRosterView();
      return true;
    }
    if (rosterLoadInFlight && !force) return rosterLoadInFlight;
    const mySeq = ++rosterSeq;
    rosterLoadInFlight = (async () => {
      try {
        const res = await fetch('/api/conclave/roster');
        if (!res.ok) return false;
        const next = await res.json();
        if (mySeq !== rosterSeq) return false;
        rosterData = next;
        renderRosterView();
        return true;
      } catch {
        return false;
      } finally {
        if (mySeq === rosterSeq) rosterLoadInFlight = null;
      }
    })();
    return rosterLoadInFlight;
  }

  function openBuilder(slug = null) {
    if (!rosterData) {
      loadRoster(true).then((ok) => { if (ok && rosterData) openBuilder(slug); });
      return;
    }
    const existing = slug ? (rosterData.agents || []).find(a => a.slug === slug) : null;
    if (existing) {
      builderDraft = { ...existing };
      builderStats = existing.stats || null;
    } else {
      const firstEngine = rosterData.engines?.[0] || null;
      builderDraft = {
        slug: '',
        name: '',
        sigil: '✦',
        engineType: 'api',
        providerId: firstEngine?.id || null,
        harnessId: null,
        harnessCommand: '',
        primarySpecialty: 'swe_coding',
        secondarySpecialty: 'math_reasoning',
        autonomy: 'read_only',
        effort: 'high',
        instructions: 'Deliver surgical, evidence-backed engineering output with zero hand-waving.',
        custom: false,
      };
      builderStats = firstEngine?.stats || null;
    }
    builderOpen = true;
    renderRosterView();
    refreshBuilderStats();
  }

  function openBuilderForHarness(harnessId) {
    if (!rosterData) return;
    const h = (rosterData.harnesses || []).find(x => x.id === harnessId);
    if (!h) return;
    builderDraft = {
      slug: `${h.id.replace(/[^a-z0-9]+/gi, '-')}-agent`,
      name: `${h.shortName} Specialist`,
      sigil: 'Δ',
      engineType: 'harness',
      providerId: h.providerId || null,
      harnessId: h.id,
      harnessCommand: h.command || '',
      primarySpecialty: h.id === 'hermes' || h.id === 'grok' ? 'security_research' : 'swe_coding',
      secondarySpecialty: 'math_reasoning',
      autonomy: 'external_harness',
      effort: 'high',
      instructions: `Coordinate directly via ${h.name} (${h.command}). Focus on deep precision, clean diffs, and independent verification.`,
      custom: false,
    };
    builderStats = h.stats || null;
    builderOpen = true;
    renderRosterView();
    refreshBuilderStats();
  }

  function applyArchetypeToDraft(archetypeId) {
    if (!rosterData || !builderDraft) return;
    syncDraftTextFieldsFromDom();
    const arch = (rosterData.archetypes || []).find(a => a.id === archetypeId);
    if (!arch) return;
    const isArchetypeName = (rosterData.archetypes || []).some(a => a.name === builderDraft.name);
    if (!builderDraft.name || isArchetypeName) builderDraft.name = arch.name;
    builderDraft.sigil = arch.sigil;
    builderDraft.primarySpecialty = arch.primarySpecialty;
    builderDraft.secondarySpecialty = arch.secondarySpecialty;
    builderDraft.autonomy = arch.autonomy;
    builderDraft.effort = arch.effort;
    builderDraft.instructions = arch.instructions;
    renderRosterView();
    refreshBuilderStats();
  }

  let builderStatsSeq = 0;
  async function refreshBuilderStats() {
    if (!builderDraft) return;
    const seq = ++builderStatsSeq;
    try {
      const res = await fetch('/api/conclave/stats/preview', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-g0d-request': '1' },
        body: JSON.stringify({
          providerId: builderDraft.providerId || null,
          harnessId: builderDraft.harnessId || null,
          primarySpecialty: builderDraft.primarySpecialty,
          secondarySpecialty: builderDraft.secondarySpecialty,
        }),
      });
      if (!res.ok || seq !== builderStatsSeq || !builderOpen || !builderDraft) return;
      const json = await res.json();
      if (seq !== builderStatsSeq || !builderOpen || !builderDraft) return;
      builderStats = json.stats || builderStats;
      builderBestEngine = json.bestEngine || null;
      updateBuilderStatsDom();
    } catch {}
  }

  function applyBestFitEngine() {
    if (!builderDraft || !builderBestEngine?.id) {
      if (typeof window.toast === 'function') window.toast('Connect an API or CLI harness to auto-pick the strongest engine.');
      return;
    }
    syncDraftTextFieldsFromDom();
    builderDraft.engineType = 'api';
    builderDraft.providerId = builderBestEngine.id;
    builderDraft.harnessId = null;
    renderRosterView();
    refreshBuilderStats();
    if (typeof window.toast === 'function') window.toast(`Selected strongest match: ${builderBestEngine.label} (OVR ${builderBestEngine.overall}).`);
  }

  function syncDraftTextFieldsFromDom() {
    if (!builderDraft) return;
    const nameEl = document.getElementById('pb-name');
    const cmdEl = document.getElementById('pb-custom-cmd');
    const instEl = document.getElementById('pb-instructions');
    if (nameEl) builderDraft.name = nameEl.value.trim();
    if (cmdEl) builderDraft.harnessCommand = cmdEl.value.trim();
    if (instEl) builderDraft.instructions = instEl.value.trim();
  }

  async function saveBuilderAgent() {
    if (pendingActions.has('pb-save')) return;
    syncDraftTextFieldsFromDom();
    if (!builderDraft?.name) {
      if (typeof window.toast === 'function') window.toast('Give your agent a name first.');
      document.getElementById('pb-name')?.focus();
      return;
    }
    const saveBtn = document.getElementById('pb-save');
    pendingActions.add('pb-save');
    if (saveBtn) saveBtn.disabled = true;
    try {
      const res = await fetch('/api/conclave/roster', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-g0d-request': '1' },
        body: JSON.stringify(builderDraft),
      });
      const json = await res.json();
      if (!res.ok) throw new Error(json.error || 'Could not save agent.');
      rosterData = json.roster;
      builderOpen = false;
      builderDraft = null;
      renderRosterView();
      if (typeof window.toast === 'function') window.toast(`Forged "${json.agent.name}" (OVR ${json.agent.stats?.overall ?? ''}).`);
    } catch (err) {
      if (typeof window.toast === 'function') window.toast(err.message || 'Save failed.');
    } finally {
      pendingActions.delete('pb-save');
      if (saveBtn && saveBtn.isConnected) saveBtn.disabled = false;
    }
  }

  async function deleteRosterAgent(slug) {
    try {
      const res = await fetch(`/api/conclave/roster/${encodeURIComponent(slug)}`, {
        method: 'DELETE',
        headers: { 'x-g0d-request': '1' },
      });
      const json = await res.json();
      if (!res.ok) throw new Error(json.error || 'Could not delete agent.');
      rosterData = json.roster;
      selectedSquad.delete(slug);
      launchTeam.delete(slug);
      builderOpen = false;
      builderDraft = null;
      renderRosterView();
      renderStandbyFormations();
      if (typeof window.toast === 'function') window.toast(`Removed custom agent "${slug}".`);
    } catch (err) {
      if (typeof window.toast === 'function') window.toast(err.message || 'Delete failed.');
    }
  }

  function toggleSquadMember(slug) {
    if (selectedSquad.has(slug)) selectedSquad.delete(slug);
    else if (selectedSquad.size < 4) selectedSquad.add(slug);
    else if (typeof window.toast === 'function') window.toast('Up to 4 parallel agents per Conclave Squad.');
    renderRosterView();
  }

  function deploySquadSlugs(slugs) {
    const agents = (rosterData?.agents || []).filter(a => slugs.includes(a.slug));
    if (!agents.length) return;
    const lines = agents.map(a => `- agent.spawn(role: "${a.slug}"${a.resolvedProviderId ? `, model: "${a.resolvedProviderId}"` : ''}) — ${a.name} [${a.engineLabel}, OVR ${scoreText(a.stats?.overall)}, ${String(a.primarySpecialty || 'general').replace(/_/g, ' ')}]`);
    const prompt = `Convene a parallel Conclave Squad (${agents.length} specialist${agents.length === 1 ? '' : 's'}) using agent.spawn concurrently:\n${lines.join('\n')}\n\nSynthesize their findings and deliver a verified final result for: `;
    const input = document.getElementById('composer-input');
    if (input) {
      if (isExpanded) toggleExpand();
      const existing = input.value.trim();
      const nextVal = existing ? `${prompt}${existing}` : prompt;
      input.value = nextVal;
      input.dispatchEvent(new Event('input', { bubbles: true }));
      input.focus();
      input.setSelectionRange(nextVal.length, nextVal.length);
    }
    if (typeof window.toast === 'function') window.toast(`✦ Loaded ${agents.length}-agent Conclave Squad into composer — add your goal and press Enter!`);
  }

  function deploySelectedSquad() {
    if (!selectedSquad.size) {
      const fallback = (rosterData?.agents || []).slice(0, 3).map(a => a.slug);
      deploySquadSlugs(fallback);
      return;
    }
    deploySquadSlugs([...selectedSquad]);
  }

  function deploySingleAgent(slug) {
    const ag = (rosterData?.agents || DEFAULT_STARTER_AGENTS).find(a => a.slug === slug);
    stopDemo();
    launchManualTeam = true;
    launchTeam = new Set([slug]);
    forceShowLaunchpad = true;
    setLens('stage');
    renderAll();
    renderLaunchpadControls(ag?.name || slug);
    const padInput = document.getElementById('conclave-mission-input');
    if (padInput) {
      padInput.focus();
      if (typeof window.toast === 'function') window.toast(`✦ Selected ${ag?.name || slug} — describe your mission and click Launch Conclave.`);
      return;
    }
    deploySquadSlugs([slug]);
  }

  async function saveFormationFromForm() {
    if (pendingActions.has('rf-save')) return;
    const nameEl = document.getElementById('rf-name');
    const goalEl = document.getElementById('rf-goal');
    const name = (nameEl?.value || '').trim();
    if (!name) {
      if (typeof window.toast === 'function') window.toast('Name your formation first.');
      nameEl?.focus();
      return;
    }
    const saveBtn = document.getElementById('rf-save');
    const slugs = selectedSquad.size ? [...selectedSquad] : (rosterData?.agents || []).slice(0, 3).map(a => a.slug);
    pendingActions.add('rf-save');
    if (saveBtn) saveBtn.disabled = true;
    try {
      const res = await fetch('/api/conclave/formations', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-g0d-request': '1' },
        body: JSON.stringify({ name, sigil: '◈', agents: slugs, goal: (goalEl?.value || '').trim() }),
      });
      const json = await res.json();
      if (!res.ok) throw new Error(json.error || 'Could not save formation.');
      if (rosterData) rosterData.formations = json.formations;
      formationFormOpen = false;
      renderRosterView();
      renderStandbyFormations();
      if (typeof window.toast === 'function') window.toast(`Saved formation "${json.formation.name}" (${slugs.length} agents).`);
    } catch (err) {
      if (typeof window.toast === 'function') window.toast(err.message || 'Save formation failed.');
    } finally {
      pendingActions.delete('rf-save');
      if (saveBtn && saveBtn.isConnected) saveBtn.disabled = false;
    }
  }

  async function deleteFormation(id) {
    try {
      const res = await fetch(`/api/conclave/formations/${encodeURIComponent(id)}`, {
        method: 'DELETE',
        headers: { 'x-g0d-request': '1' },
      });
      const json = await res.json();
      if (!res.ok) throw new Error(json.error || 'Could not delete formation.');
      if (rosterData) rosterData.formations = json.formations;
      renderRosterView();
      renderStandbyFormations();
      if (typeof window.toast === 'function') window.toast(`Removed formation "${id}".`);
    } catch (err) {
      if (typeof window.toast === 'function') window.toast(err.message || 'Delete failed.');
    }
  }

  async function deployFormation(id) {
    if (launchInFlight) return;
    const f = (rosterData?.formations || []).find(x => x.id === id);
    if (!f) return;
    stopDemo();
    const mission = f.goal || launchMission || '';
    if (f.goal && typeof window.launchNativeConclave === 'function') {
      launchInFlight = true;
      try {
        const launched = await window.launchNativeConclave({ mission: f.goal, agents: f.agents, mode: 'parallel', formationName: f.name });
        if (!launched) return;
        if (isExpanded) toggleExpand();
        forceShowLaunchpad = false;
        setLens('stage');
        renderAll();
        if (typeof window.toast === 'function') window.toast(`Launched "${f.name}" (${f.agents.length} specialists).`);
        return;
      } finally {
        launchInFlight = false;
      }
    }
    const prompt = buildMissionPrompt(mission, { slugs: f.agents, mode: 'parallel', formationName: f.name });
    if (f.goal && typeof window.submitConclaveMission === 'function') {
      const sent = window.submitConclaveMission(prompt);
      if (!sent) return;
      if (isExpanded) toggleExpand();
      forceShowLaunchpad = false;
      setLens('stage');
      renderAll();
      if (typeof window.toast === 'function') window.toast(`${f.sigil || '✦'} Launched "${f.name}" (${f.agents.length} specialists)!`);
      return;
    }
    // No preset goal yet — bring them cleanly into the Stage Launchpad with these exact agents pre-selected!
    stopDemo();
    launchManualTeam = true;
    launchTeam = new Set(f.agents);
    forceShowLaunchpad = true;
    setLens('stage');
    renderAll();
    renderLaunchpadControls(f.name);
    const padInput = document.getElementById('conclave-mission-input');
    if (padInput) {
      padInput.focus();
      if (typeof window.toast === 'function') window.toast(`${f.sigil || '✦'} Selected "${f.name}" — type your mission and click Launch Conclave.`);
      return;
    }
    const input = document.getElementById('composer-input');
    if (input) {
      if (isExpanded) toggleExpand();
      input.value = prompt;
      input.dispatchEvent(new Event('input', { bubbles: true }));
      input.focus();
      input.setSelectionRange(prompt.length, prompt.length);
    }
  }

  const fmtCtx = (n) => {
    const v = Number(n) || 128000;
    return v >= 1000000 ? `${(v / 1000000).toFixed(v % 1000000 === 0 ? 0 : 1)}M ctx` : `${Math.round(v / 1000)}K ctx`;
  };
  function updateBuilderStatsDom() {
    const st = builderStats;
    if (!st) return;
    const setT = (id, val) => { const el = document.getElementById(id); if (el) el.textContent = String(val); };
    setT('pb-ovr-num', scoreText(st.overall));
    setT('pb-tier-badge', statsTier(st));
    document.getElementById('pb-tier-badge')?.classList.toggle('hidden', !statsTier(st));
    setT('pb-family-label', `${st.family || 'Model'} · ${fmtCtx(st.contextWindow)}`);
    setT('pb-speed-val', `${scoreText(st.speed)}`);
    setT('pb-cost-val', `${scoreText(st.costIndex)}`);
    const sp = document.getElementById('pb-speed-bar');
    if (sp) sp.value = Number.isFinite(st.speed) ? st.speed : 0;
    const cp = document.getElementById('pb-cost-bar');
    if (cp) cp.value = Number.isFinite(st.costIndex) ? st.costIndex : 0;
    const customWrap = document.getElementById('pb-custom-cmd-wrap');
    if (customWrap) customWrap.classList.toggle('hidden', builderDraft?.engineType !== 'custom_cli');
    drawRadarChart(document.getElementById('pb-radar-canvas'), st, { compact: false });
  }

  function renderRosterView() {
    const el = document.getElementById('conclave-view-roster');
    if (!el) return;
    if (!rosterData) {
      el.innerHTML = '<div class="conclave-empty-cards"><p>Loading Conclave roster &amp; configured model priors…</p></div>';
      return;
    }
    const agents = rosterData.agents || [];
    const harnesses = rosterData.harnesses || [];
    const engines = rosterData.engines || [];
    const domains = rosterData.domains || [];
    const archetypes = rosterData.archetypes || [];
    const domainOpts = (selected) => domains.map(d => `<option value="${esc(d.id)}" ${d.id === selected ? 'selected' : ''}>${esc(d.shortLabel)}</option>`).join('');

    const currentEngineVal = builderDraft
      ? (builderDraft.engineType === 'custom_cli' ? 'custom_cli' : builderDraft.engineType === 'harness' && builderDraft.harnessId ? `harness::${builderDraft.harnessId}` : builderDraft.providerId ? `api::${builderDraft.providerId}` : '')
      : '';

    const builderHtml = builderOpen && builderDraft ? `
      <section class="pb-panel" id="conclave-builder" aria-label="Agent Stats Builder">
        <header class="pb-head">
          <div>
            <h3>Forge Conclave Agent</h3>
            <p>Estimated model-fit scores use configured priors. Local results may adjust agent scores.</p>
          </div>
          <button type="button" class="button button-quiet" id="pb-best-fit" title="Auto-select highest OVR engine for these specialties">✦ Best Fit</button>
        </header>
        <div class="pb-archetypes">
          ${archetypes.map(a => `<button type="button" class="pb-arch-pill" data-pb-archetype="${esc(a.id)}">${esc(cleanSigil(a.sigil, '◈'))} ${esc(a.name)}</button>`).join('')}
        </div>
        <div class="pb-hero">
          <canvas id="pb-radar-canvas" class="pb-radar-canvas" width="196" height="176" aria-label="Live 6-axis agent stat radar"></canvas>
          <div class="pb-readout">
            <div class="pb-ovr-row">
              <span class="pb-ovr-label">OVR</span>
              <strong class="pb-ovr-num" id="pb-ovr-num">${esc(scoreText(builderStats?.overall))}</strong>
              <span class="pb-tier-badge${statsTier(builderStats) ? '' : ' hidden'}" id="pb-tier-badge">${esc(statsTier(builderStats))}</span>
            </div>
            <p class="pb-family" id="pb-family-label">${esc(builderStats?.family || 'Model')} · ${fmtCtx(builderStats?.contextWindow)}</p>
            <div class="pb-meter-row"><span>Speed</span><progress id="pb-speed-bar" max="100" value="${esc(Number.isFinite(builderStats?.speed) ? builderStats.speed : 0)}"></progress><strong id="pb-speed-val">${esc(scoreText(builderStats?.speed))}</strong></div>
            <div class="pb-meter-row"><span>Efficiency</span><progress id="pb-cost-bar" max="100" value="${esc(Number.isFinite(builderStats?.costIndex) ? builderStats.costIndex : 0)}"></progress><strong id="pb-cost-val">${esc(scoreText(builderStats?.costIndex))}</strong></div>
          </div>
        </div>
        <form id="pb-form" class="pb-form" autocomplete="off">
          <div class="pb-row-two">
            <label>Agent Name<input type="text" id="pb-name" value="${esc(builderDraft.name || '')}" placeholder="e.g. Product Strategist" maxlength="64" required></label>
            <div class="pb-sigil-field">
              <span>Sigil</span>
              <div class="pb-sigil-row">${SIGILS.map(s => `<button type="button" class="pb-sigil-btn ${builderDraft.sigil === s ? 'active' : ''}" data-pb-sigil="${esc(s)}">${esc(s)}</button>`).join('')}</div>
            </div>
          </div>
          <label>Backing Engine or External Harness
            <select id="pb-engine">
              <option value="" ${!currentEngineVal ? 'selected' : ''}>Auto-Route Best Connected Engine</option>
              ${engines.length ? `<optgroup label="Connected Raw APIs &amp; Stack Models">${engines.map(e => `<option value="api::${esc(e.id)}" ${currentEngineVal === `api::${e.id}` ? 'selected' : ''}>${esc(e.label)} (OVR ${esc(scoreText(e.stats?.overall))})</option>`).join('')}</optgroup>` : ''}
              <optgroup label="External Harnesses (Codex, Claude Code, Antigravity, Hermes, Grok…)">
                ${harnesses.map(h => `<option value="harness::${esc(h.id)}" ${currentEngineVal === `harness::${h.id}` ? 'selected' : ''}>${esc(h.name)} · ${h.status === 'connected' ? 'Connected' : h.status === 'installed' ? 'Detected' : 'Bridge'} (OVR ${esc(scoreText(h.stats?.overall))})</option>`).join('')}
              </optgroup>
              <option value="custom_cli" ${currentEngineVal === 'custom_cli' ? 'selected' : ''}>Custom Local CLI Harness Bridge…</option>
            </select>
          </label>
          <label id="pb-custom-cmd-wrap" class="${builderDraft.engineType === 'custom_cli' ? '' : 'hidden'}">Local Harness Command<input type="text" id="pb-custom-cmd" value="${esc(builderDraft.harnessCommand || '')}" placeholder="e.g. agy, codex, claude, hermes, grok" maxlength="120"></label>
          <div class="pb-row-two">
            <label>Primary Specialty<select id="pb-primary">${domainOpts(builderDraft.primarySpecialty)}</select></label>
            <label>Secondary Specialty<select id="pb-secondary">${domainOpts(builderDraft.secondarySpecialty)}</select></label>
          </div>
          <div class="pb-row-two">
            <label>Autonomy
              <select id="pb-autonomy">
                <option value="read_only" ${builderDraft.autonomy === 'read_only' ? 'selected' : ''}>Read-Only Specialist</option>
                <option value="workspace_builder" ${builderDraft.autonomy === 'workspace_builder' ? 'selected' : ''}>Workspace Builder</option>
                <option value="external_harness" ${builderDraft.autonomy === 'external_harness' ? 'selected' : ''}>External Harness Delegate</option>
              </select>
            </label>
            <label>Reasoning Effort
              <select id="pb-effort">
                <option value="fast" ${builderDraft.effort === 'fast' ? 'selected' : ''}>Fast</option>
                <option value="medium" ${builderDraft.effort === 'medium' ? 'selected' : ''}>Medium</option>
                <option value="high" ${builderDraft.effort === 'high' ? 'selected' : ''}>High</option>
                <option value="max" ${builderDraft.effort === 'max' ? 'selected' : ''}>Max</option>
              </select>
            </label>
          </div>
          <label>System Directives<textarea id="pb-instructions" rows="2" maxlength="4000" placeholder="Role instructions injected when spawned…">${esc(builderDraft.instructions || '')}</textarea></label>
          <div class="pb-actions">
            <button type="submit" class="button button-primary" id="pb-save">Save to Conclave</button>
            <button type="button" class="button button-secondary" id="pb-cancel">Cancel</button>
            ${builderDraft.custom && !builderDraft.builtin ? '<button type="button" class="button button-danger" id="pb-delete">Delete</button>' : ''}
          </div>
        </form>
      </section>` : '';

    const prevRfName = document.getElementById('rf-name')?.value ?? null;
    const prevRfGoal = document.getElementById('rf-goal')?.value ?? null;
    const formations = rosterData.formations || [];
    const formationFormHtml = formationFormOpen ? `
      <form id="rf-form" class="rf-form" autocomplete="off">
        <div class="rf-row">
          <input type="text" id="rf-name" placeholder="Formation name (e.g. Security Swarm)" maxlength="48" value="${esc(prevRfName || '')}" required>
          <input type="text" id="rf-goal" placeholder="Optional starter mission prompt…" maxlength="400" value="${esc(prevRfGoal || '')}">
        </div>
        <div class="rf-actions">
          <span class="rf-hint">Saves ${selectedSquad.size ? `${selectedSquad.size} selected` : 'top 3'} roster agents as a 1-click preset</span>
          <button type="submit" class="button button-primary" id="rf-save">Save Formation</button>
          <button type="button" class="button button-quiet" id="rf-cancel">Cancel</button>
        </div>
      </form>` : '';

    el.innerHTML = `
      <div class="roster-toolbar">
        <button type="button" class="button button-primary" id="roster-forge-new">+ Forge Agent</button>
        <div class="roster-squad-tray">
          <span class="roster-squad-count">Squad · ${selectedSquad.size}/4</span>
          <button type="button" class="button button-quiet" id="roster-save-formation-toggle" title="Save selected agents as a 1-click formation">+ Formation</button>
          <button type="button" class="button button-secondary" id="roster-deploy-squad">✦ Deploy Squad</button>
        </div>
      </div>
      <p class="conclave-standby-copy" id="conclave-score-provenance">Estimated model-fit scores from configured priors; not a measured harness comparison. Local results may adjust agent scores.</p>
      ${formationFormHtml}
      <div class="roster-formations" aria-label="Saved 1-click formations">
        <span class="roster-strip-label">Formations</span>
        <div class="roster-harness-pills">
          ${formations.map(f => `<span class="conclave-formation-wrap"><button type="button" class="conclave-formation-chip" data-formation-launch="${esc(f.id)}" title="${esc(`${f.name}: ${f.agents.join(', ')}`)}">${esc(cleanSigil(f.sigil, '◈'))} ${esc(f.name)} <small>${esc(f.agents.length)}</small></button>${f.custom && !f.builtin ? `<button type="button" class="conclave-formation-del" data-formation-delete="${esc(f.id)}" aria-label="Delete formation ${esc(f.name)}">×</button>` : ''}</span>`).join('')}
        </div>
      </div>
      <details class="roster-harnesses roster-harnesses-details" open aria-label="External harnesses and bridges">
        <summary class="roster-strip-label">Harnesses · ${harnesses.length}</summary>
        <div class="roster-harness-pills">
          ${harnesses.map(h => `<button type="button" class="roster-harness-pill status-${esc(h.status)}" data-roster-harness="${esc(h.id)}" aria-describedby="conclave-score-provenance" title="${esc(`${h.name} (${h.status}) — click to forge an agent for this harness`)}"><i class="rh-dot"></i><span>${esc(h.shortName)}</span><small>Est. OVR ${esc(scoreText(h.stats?.overall))}</small></button>`).join('')}
        </div>
      </details>
      ${builderHtml}
      <div class="roster-grid" id="conclave-roster-grid">
        ${agents.map(ag => {
          const inSquad = selectedSquad.has(ag.slug);
          const r = ag.stats?.radar || {};
          const tier = statsTier(ag.stats);
          const xp = ag.xp || { level: 1, xp: 0, runs: 0 };
          return `<article class="roster-card ${inSquad ? 'is-in-squad' : ''}">
            <header class="roster-card-head">
              <div class="roster-card-id">
                <span class="roster-sigil">${esc(cleanSigil(ag.sigil, '✦'))}</span>
                <div>
                  <strong>${esc(ag.name)}</strong>
                  <small>${esc(ag.engineLabel)}</small>
                </div>
              </div>
              <div class="roster-badges-col">
                <span class="roster-ovr-pill tier-${esc((tier || 'unknown').replace('+', 'p'))}">OVR ${esc(scoreText(ag.stats?.overall))}${tier ? ` · ${esc(tier)}` : ''}</span>
                <span class="roster-xp-pill" title="${esc(`${xp.xp} XP · ${xp.runs} runs`)}">Lv.${esc(xp.level)}${xp.runs ? ` · ${xp.runs}r` : ''}</span>
              </div>
            </header>
            <div class="roster-card-body">
              <canvas class="roster-mini-radar" data-mini-radar="${esc(ag.slug)}" width="92" height="84" aria-hidden="true"></canvas>
              <div class="roster-stat-grid">
                <span>SWE <strong>${esc(scoreText(r.swe))}</strong></span>
                <span>UI <strong>${esc(scoreText(r.ui))}</strong></span>
                <span>MATH <strong>${esc(scoreText(r.math))}</strong></span>
                <span>SEC <strong>${esc(scoreText(r.sec))}</strong></span>
                <span>PROSE <strong>${esc(scoreText(r.prose))}</strong></span>
                <span>AGY <strong>${esc(scoreText(r.agency))}</strong></span>
              </div>
            </div>
            <div class="roster-tags">
              <span class="conclave-file-chip">${esc(String(ag.primarySpecialty || 'general').replace(/_/g, ' '))}</span>
              <span class="conclave-file-chip">${esc(ag.autonomy === 'external_harness' ? 'harness' : ag.autonomy === 'workspace_builder' ? 'builder' : 'read-only')}</span>
              ${ag.ready ? '' : '<span class="conclave-status-pill tone-amber">Bridge</span>'}
            </div>
            <footer class="roster-card-foot">
              <button type="button" class="button ${inSquad ? 'button-primary' : 'button-secondary'}" data-roster-squad="${esc(ag.slug)}">${inSquad ? '✓ In Squad' : '+ Squad'}</button>
              <button type="button" class="button button-quiet" data-roster-edit="${esc(ag.slug)}">Edit</button>
              <button type="button" class="button button-quiet" data-roster-spawn="${esc(ag.slug)}">Spawn</button>
            </footer>
          </article>`;
        }).join('')}
      </div>
    `;

    // Paint all Retina radar canvases (builder + each roster card!)
    if (builderOpen && builderStats) {
      drawRadarChart(document.getElementById('pb-radar-canvas'), builderStats, { compact: false });
    }
    el.querySelectorAll('canvas[data-mini-radar]').forEach(cv => {
      const ag = agents.find(a => a.slug === cv.dataset.miniRadar);
      if (ag?.stats) drawRadarChart(cv, ag.stats, { compact: true });
    });
  }

  async function crownContender(providerId, raceId = null) {
    const taskId = currentTaskId;
    const key = `crown:${taskId}:${providerId}`;
    if (demoMode || !taskId || !providerId || pendingActions.has(key)) return;
    pendingActions.add(key);
    try {
      const res = await fetch(`/api/tasks/${encodeURIComponent(taskId)}/race-crown`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-g0d-request': '1' },
        body: JSON.stringify({ winnerId: providerId, raceId }),
      });
      const json = await res.json();
      if (!res.ok) throw new Error(json.error || 'Could not crown contender.');
      const rKey = raceStateKey(taskId, json.raceId || raceId || '');
      if (json.raceId || raceId) {
        crownedByRace.set(rKey, providerId);
        blindRevealedRaces.add(rKey);
      }
      playTactileCue('conclave');
      const deltaTxt = json.delta >= 0 ? `+${json.delta}` : String(json.delta);
      const label = (taskId === currentTaskId ? (data?.arena?.contenders || []).find(c => c.providerId === providerId)?.label : null) || providerId;
      if (typeof window.toast === 'function') {
        window.toast(`♛ Crowned ${label} (${deltaTxt} Elo → ${json.eloAfter} · ${json.tier?.label || 'Ranked'})`);
      }
      if (taskId === currentTaskId && !demoMode) renderCards();
      loadLeaderboard();
    } catch (err) {
      if (typeof window.toast === 'function') window.toast(err.message || 'Crown failed.');
    } finally {
      pendingActions.delete(key);
    }
  }

  function copyMatchCard() {
    const arena = data?.arena;
    if (!arena?.contenders?.length) return;
    const lines = [
      `## ✦ G0DM0D3 Conclave Match Card`,
      `**Judge:** ${arena.judge?.label || 'Blind Judge'}`,
      '',
      '| Slot | Model | Score | Fidelity | Complete | Clarity | Latency |',
      '|---|---|---:|---:|---:|---:|---:|',
      ...arena.contenders.map(c => {
        const rKey = raceStateKey(currentTaskId, arena.raceId || '');
        const crown = (crownedByRace.get(rKey) || arena.crownedWinnerId || arena.winnerId) === c.providerId ? ' ♛' : '';
        const g = c.grade;
        return `| ${c.slot} | ${c.label}${crown} | ${g ? `${g.total}/15` : c.status} | ${g ? g.fidelity : '—'} | ${g ? g.completeness : '—'} | ${g ? g.clarity : '—'} | ${fmtMs(c.durationMs)} |`;
      }),
    ];
    const md = lines.join('\n');
    navigator.clipboard?.writeText(md).then(
      () => { if (typeof window.toast === 'function') window.toast('Copied Conclave Match Card to clipboard.'); },
      () => { if (typeof window.toast === 'function') window.toast('Clipboard unavailable.'); }
    );
  }

  let leaderboardSeq = 0;
  async function loadLeaderboard() {
    const seq = ++leaderboardSeq;
    const el = document.getElementById('conclave-view-ranks');
    if (el && !leaderboardData) {
      delete el.dataset.lastHtml;
      el.innerHTML = '<div class="conclave-empty-cards"><p>Loading local Elo leaderboard…</p></div>';
    }
    try {
      const res = await fetch('/api/conclave/leaderboard', { headers: { 'x-g0d-request': '1' } });
      if (!res.ok) throw new Error('Could not load leaderboard.');
      const next = await res.json();
      if (seq !== leaderboardSeq) return;
      leaderboardData = next;
      renderRanksView();
    } catch (err) {
      if (seq !== leaderboardSeq) return;
      if (el) {
        delete el.dataset.lastHtml;
        el.innerHTML = `<div class="conclave-empty-cards"><p>${esc(err.message || 'Leaderboard unavailable.')}</p><button type="button" class="button button-quiet" id="conclave-ranks-refresh">Retry</button></div>`;
      }
    }
  }

  function renderRanksView() {
    const el = document.getElementById('conclave-view-ranks');
    if (!el) return;
    const lb = leaderboardData || { rankings: [], domainTop: {}, totals: { models: 0, matches: 0, refusals: 0, topStreak: null } };
    const rows = lb.rankings || [];
    const streakBanner = lb.totals?.topStreak
      ? `<span class="conclave-streak-pill">▲ ${esc(lb.totals.topStreak.label)} · ${esc(lb.totals.topStreak.streak)}W streak</span>`
      : '';
    const html = `
      <div class="conclave-ranks-head">
        <div>
          <h3>Local Conclave Ranks</h3>
          <p>Real Elo, Grit (non-refusal), and streaks computed purely from your local runs — zero telemetry.</p>
        </div>
        <div class="conclave-ranks-actions">
          ${streakBanner}
          <button type="button" class="button button-secondary" id="conclave-ranks-refresh">Refresh</button>
        </div>
      </div>
      ${rows.length ? `<ol class="conclave-ranks-list">${rows.map((r, i) => `
        <li class="conclave-rank-row">
          <span class="conclave-rank-pos">#${i + 1}</span>
          <div class="conclave-rank-id">
            <strong>${esc(r.label)}</strong>
            <small>${esc(`${r.wins}W – ${r.losses}L · ${r.winRate}% win · Grit ${r.gritPct}%`)}</small>
          </div>
          <div class="conclave-rank-badges">
            ${r.streak >= 2 ? `<span class="conclave-streak-pill">▲ ${esc(r.streak)}W</span>` : ''}
            <span class="elo-tier-badge tier-${esc(r.tier?.id || 'obsidian')}">${esc(cleanSigil(r.tier?.sigil, '◆'))} ${esc(r.tier?.label || 'Obsidian')}</span>
            <strong class="conclave-rank-elo">${esc(r.elo)}</strong>
          </div>
        </li>`).join('')}</ol>` : '<div class="conclave-empty-cards"><p>Run a <strong>Blind Race</strong> or <strong>Conclave</strong> session to build your local Elo leaderboard.</p></div>'}
    `;
    if (el.dataset.lastHtml !== html) {
      el.dataset.lastHtml = html;
      el.innerHTML = html;
    }
  }

  const PACING_META = {
    even_burn: { label: 'Even Burn', desc: 'Prefer subscriptions ahead of weekly pace; protect scarce caps.' },
    best_first: { label: 'Best First', desc: 'Always pick highest-affinity harness; avoid active cooldowns.' },
    reserve_guard: { label: 'Reserve Guard', desc: 'Hard-protect harnesses at or below floor for manual @mentions.' },
  };

  function fmtQuotaReset(ts) {
    if (!Number.isFinite(ts) || ts <= Date.now()) return '';
    const mins = Math.round((ts - Date.now()) / 60000);
    if (mins < 90) return `resets in ${mins}m`;
    const hrs = Math.round(mins / 60);
    if (hrs < 36) return `resets in ${hrs}h`;
    return `resets ${new Date(ts).toLocaleDateString([], { weekday: 'short', hour: 'numeric' })}`;
  }

  async function loadQuotas(refresh = false) {
    const seq = ++quotaReqSeq;
    if (refresh) {
      quotaRefreshing = true;
      renderFuelBar();
      renderQuotaDrawer();
    }
    try {
      const url = refresh ? '/api/conclave/quotas/refresh' : '/api/conclave/quotas';
      const res = await fetch(url, refresh
        ? { method: 'POST', headers: { 'Content-Type': 'application/json', 'x-g0d-request': '1' }, body: '{}' }
        : { headers: { 'x-g0d-request': '1' } });
      if (!res.ok) throw new Error('Could not load harness quotas');
      const next = await res.json();
      if (seq !== quotaReqSeq) return quotaData;
      quotaData = next;
      renderFuelBar();
      renderQuotaDrawer();
      renderPlaysBar();
      return next;
    } catch {
      if (refresh) window.toast?.('Could not refresh live plan limits.');
      return quotaData;
    } finally {
      if (seq === quotaReqSeq && refresh) {
        quotaRefreshing = false;
        renderFuelBar();
        renderQuotaDrawer();
      }
    }
  }

  async function updateQuotaPolicy(patch = {}) {
    if (quotaBusy) return quotaData;
    quotaBusy = true;
    renderFuelBar();
    renderQuotaDrawer();
    try {
      const res = await fetch('/api/conclave/quotas', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', 'x-g0d-request': '1' },
        body: JSON.stringify(patch),
      });
      if (!res.ok) throw new Error('Could not save quota pacing policy');
      quotaData = await res.json();
      const modeLabel = PACING_META[quotaData.policy?.mode]?.label || 'Even Burn';
      if (patch.orchestratorEnabled !== undefined) {
        window.toast?.(`Lead multi-harness orchestration ${quotaData.policy.orchestratorEnabled ? 'enabled' : 'disabled'}.`);
      } else if (patch.mode) {
        window.toast?.(`Weekly quota pacing: ${modeLabel}`);
      }
      renderFuelBar();
      renderQuotaDrawer();
      renderPlaysBar();
      return quotaData;
    } catch (err) {
      window.toast?.(err?.message || 'Failed to update quota policy');
      return quotaData;
    } finally {
      quotaBusy = false;
      renderFuelBar();
      renderQuotaDrawer();
    }
  }

  function domEl(tag, attrs = {}, children = []) {
    const node = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs)) {
      if (v === undefined || v === null || v === false) continue;
      if (k === 'className') node.className = v;
      else if (k === 'textContent') node.textContent = String(v);
      else if (k === 'checked' || k === 'disabled' || k === 'selected') node[k] = Boolean(v);
      else if (k === 'value') node.value = String(v);
      else if (k.startsWith('data-')) node.setAttribute(k, String(v));
      else node.setAttribute(k, v === true ? '' : String(v));
    }
    for (const child of children) {
      if (child === null || child === undefined || child === false) continue;
      node.append(typeof child === 'string' ? document.createTextNode(child) : child);
    }
    return node;
  }

  function renderFuelBar() {
    const bar = document.getElementById('conclave-fuel-bar');
    if (!bar) return;
    const snap = quotaData;
    const policy = snap?.policy || { mode: 'even_burn', reserveFloorPct: 20, orchestratorEnabled: true };
    const connected = (snap?.harnesses || []).filter(h => h.connected);
    const modeLabel = PACING_META[policy.mode]?.label || 'Even Burn';
    const orchOn = policy.orchestratorEnabled !== false;

    const chipsWrap = domEl('div', { className: 'cfuel-chips', role: 'group', 'aria-label': 'Connected harness fuel' });
    if (connected.length) {
      for (const h of connected.slice(0, 6)) {
        const pct = h.weeklyRemainingPct !== null ? h.weeklyRemainingPct : h.fiveHourRemainingPct;
        const pctLabel = h.status === 'cooldown' ? '429'
          : pct !== null ? `${pct}%`
          : h.billing === 'local' ? 'Free'
          : h.billing === 'metered' ? 'API'
          : 'Ready';
        const resetNote = h.weeklyResetsAt ? ` · ${fmtQuotaReset(h.weeklyResetsAt)}` : (h.cooldownUntil ? ` · ${fmtQuotaReset(h.cooldownUntil)}` : '');
        const tip = `${h.label} (${h.badge})${pct !== null ? ` · ${pct}% left` : ''}${resetNote} — ${h.strengths}`;
        const chip = domEl('button', {
          type: 'button',
          className: `cfuel-chip is-${h.status}`,
          'data-conclave-quota-chip': h.id,
          title: tip,
          'aria-expanded': quotaDrawerOpen ? 'true' : 'false',
        }, [
          domEl('span', { className: 'cfuel-name', textContent: h.shortLabel }),
          pct !== null ? domEl('progress', { className: 'cfuel-meter', max: '100', value: String(pct), 'aria-hidden': 'true' }) : null,
          domEl('span', { className: 'cfuel-pct', textContent: pctLabel }),
        ]);
        chipsWrap.append(chip);
      }
    } else {
      chipsWrap.append(domEl('span', { className: 'cfuel-empty', textContent: 'Connect harnesses in Settings → Models to track weekly fuel' }));
    }

    const actionsWrap = domEl('div', { className: 'cfuel-actions' }, [
      domEl('button', {
        type: 'button',
        className: `cfuel-ctrl-btn${quotaDrawerOpen ? ' active' : ''}`,
        id: 'conclave-pacing-btn',
        'aria-expanded': quotaDrawerOpen ? 'true' : 'false',
        'aria-controls': 'conclave-quota-drawer',
        title: 'Configure weekly subscription pacing and reserve floors',
        textContent: `${modeLabel}${policy.mode !== 'best_first' ? ` · ${policy.reserveFloorPct}%` : ''}`,
      }),
      domEl('button', {
        type: 'button',
        className: `cfuel-ctrl-btn cfuel-orch-btn${orchOn ? ' is-on' : ''}`,
        id: 'conclave-orchestrator-toggle',
        role: 'switch',
        'aria-checked': orchOn ? 'true' : 'false',
        title: 'Let the lead agent send helpers to your other connected apps. Each chat asks first.',
        disabled: quotaBusy,
      }, [
        domEl('span', { className: 'cfuel-dot', 'aria-hidden': 'true' }),
        domEl('span', { textContent: 'Lead Tools' }),
      ]),
      domEl('button', {
        type: 'button',
        className: 'cfuel-icon-btn',
        id: 'conclave-quota-refresh',
        title: 'Refresh live weekly and 5h plan limits from connected CLIs',
        'aria-label': 'Refresh live plan limits',
        disabled: quotaRefreshing,
        textContent: quotaRefreshing ? '…' : '↻',
      }),
    ]);

    bar.replaceChildren(chipsWrap, actionsWrap);
  }

  function renderQuotaDrawer() {
    const drawer = document.getElementById('conclave-quota-drawer');
    if (!drawer) return;
    drawer.classList.toggle('hidden', !quotaDrawerOpen);
    if (!quotaDrawerOpen) return;
    const snap = quotaData || { policy: { mode: 'even_burn', reserveFloorPct: 20, orchestratorEnabled: true, preferNativeDialect: true, harnessFloors: {} }, harnesses: [] };
    const policy = snap.policy || {};
    const connected = (snap.harnesses || []).filter(h => h.connected);
    const refreshedText = snap.refreshedAt
      ? `Checked ${new Date(snap.refreshedAt).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}`
      : 'Click Refresh to pull live CLI limits';

    const head = domEl('div', { className: 'cquota-head' }, [
      domEl('div', {}, [
        domEl('strong', { textContent: 'Weekly Subscription Pacing & Cross-Harness Routing' }),
        domEl('small', { textContent: refreshedText }),
      ]),
      domEl('button', { type: 'button', className: 'icon-button', id: 'conclave-quota-close', 'aria-label': 'Close quota pacing drawer', textContent: '×' }),
    ]);

    const modeGrid = domEl('div', { className: 'cquota-mode-grid', role: 'group', 'aria-label': 'Quota pacing policy' },
      Object.entries(PACING_META).map(([id, m]) => domEl('button', {
        type: 'button',
        className: `cquota-mode-card${policy.mode === id ? ' active' : ''}`,
        'data-conclave-pacing-mode': id,
        'aria-pressed': policy.mode === id ? 'true' : 'false',
        disabled: quotaBusy,
      }, [
        domEl('strong', { textContent: m.label }),
        domEl('span', { textContent: m.desc }),
      ]))
    );

    const floorPct = policy.reserveFloorPct ?? 20;
    const controlsRow = domEl('div', { className: 'cquota-controls-row' }, [
      domEl('label', { className: 'cquota-slider-label', for: 'conclave-reserve-floor' }, [
        domEl('span', { textContent: 'Reserve floor (auto-save for manual @mentions)' }),
        domEl('strong', { id: 'conclave-reserve-floor-val', textContent: `${floorPct}%` }),
        domEl('input', { type: 'range', id: 'conclave-reserve-floor', min: '0', max: '60', step: '5', value: String(floorPct), disabled: quotaBusy }),
      ]),
      domEl('label', { className: 'cquota-check-label', for: 'conclave-dialect-toggle' }, [
        domEl('input', { type: 'checkbox', id: 'conclave-dialect-toggle', checked: policy.preferNativeDialect !== false, disabled: quotaBusy }),
        domEl('span', { textContent: 'Native prompt dialects (XML for Claude, Checklist for Codex, Synthesis for AGY)' }),
      ]),
    ]);

    const list = domEl('div', { className: 'cquota-list' });
    if (connected.length) {
      for (const h of connected) {
        const customFloor = policy.harnessFloors && Object.hasOwn(policy.harnessFloors, h.id) ? policy.harnessFloors[h.id] : null;
        let floorCtrl = null;
        if (h.billing === 'subscription') {
          const sel = domEl('select', {
            className: 'cquota-floor-select',
            'data-conclave-harness-floor': h.id,
            'aria-label': `${h.label} reserve floor`,
            disabled: quotaBusy,
          }, [
            domEl('option', { value: '', selected: customFloor === null, textContent: `Global (${floorPct}%)` }),
            ...[0, 10, 20, 30, 40, 50].map(v => domEl('option', { value: String(v), selected: customFloor === v, textContent: `${v}%` })),
          ]);
          floorCtrl = domEl('label', { className: 'cquota-floor-wrap', title: 'Per-harness reserve floor override' }, [
            domEl('span', { textContent: 'Floor' }),
            sel,
          ]);
        }

        const rowHead = domEl('div', { className: 'cquota-row-head' }, [
          domEl('strong', { textContent: h.label }),
          domEl('span', { className: `cquota-badge is-${h.status}`, textContent: h.badge }),
          typeof h.paceDeltaPct === 'number'
            ? domEl('span', { className: `cquota-pace ${h.paceDeltaPct >= 0 ? 'is-good' : 'is-hot'}`, textContent: `${h.paceDeltaPct >= 0 ? '+' : ''}${h.paceDeltaPct}% vs pace` })
            : null,
          domEl('span', { className: 'cquota-dialect', textContent: `Dialect: ${h.dialect}` }),
          floorCtrl,
        ]);

        const rowChildren = [rowHead];
        if ((h.windows || []).length) {
          for (const w of h.windows) {
            const label = [w.group, w.period].filter(Boolean).join(' ');
            const r = fmtQuotaReset(w.resetsAt);
            rowChildren.push(domEl('div', { className: 'cquota-win' }, [
              domEl('span', { textContent: label }),
              domEl('progress', { className: 'cfuel-meter', max: '100', value: String(w.remaining) }),
              domEl('strong', { textContent: `${w.remaining}%` }),
              r ? domEl('small', { textContent: r }) : null,
            ]));
          }
        } else {
          const note = h.status === 'cooldown'
            ? `Cooldown active (${fmtQuotaReset(h.cooldownUntil)})`
            : h.billing === 'local'
              ? 'Local open-weight · unlimited'
              : h.billing === 'metered'
                ? 'Metered API · pay-as-you-go'
                : 'Connected · click Refresh to query live plan windows';
          rowChildren.push(domEl('div', { className: 'cquota-win-note', textContent: note }));
        }
        list.append(domEl('div', { className: `cquota-row is-${h.status}` }, rowChildren));
      }
    } else {
      list.append(domEl('p', { className: 'cquota-empty', textContent: 'No external harnesses connected yet. Connect Claude Code, Codex, Antigravity, or Venice in Settings → Models.' }));
    }

    drawer.replaceChildren(head, modeGrid, controlsRow, list);
  }

  function renderPlaysBar() {
    const bar = document.getElementById('conclave-plays-bar');
    if (!bar) return;
    const playbooks = quotaData?.playbooks || [
      { id: 'scout_closer', label: 'Scout → Closer', shortDesc: 'Abundant harness scouts; frontier harness delivers final fix', mode: 'critique' },
      { id: 'build_audit', label: 'Build → Audit', shortDesc: 'One harness builds in worktree; another family audits', mode: 'critique' },
      { id: 'blind_vote', label: '3-Way Blind Vote', shortDesc: '3 distinct families evaluate blindly', mode: 'parallel' },
      { id: 'parallel_sprint', label: 'Parallel Sprint', shortDesc: 'Disjoint worktree slices across connected harnesses', mode: 'parallel' },
    ];
    const connected = (quotaData?.harnesses || []).filter(h => h.connected);
    const mentions = [
      { mention: '@auto', label: '@auto', title: 'Quota-aware automatic harness selection' },
      ...connected.slice(0, 5).map(h => ({ mention: h.mention, label: h.mention, title: `Direct ${h.label} (${h.badge})` })),
    ];

    const playsRow = domEl('div', { className: 'cplays-row', role: 'group', 'aria-label': 'Cross-harness playbooks' }, [
      domEl('span', { className: 'cplays-label', textContent: 'Plays' }),
      ...playbooks.map(p => domEl('button', {
        type: 'button',
        className: 'cplay-chip',
        'data-conclave-playbook': p.id,
        title: p.shortDesc,
        textContent: p.label,
      })),
    ]);
    const mentionsRow = domEl('div', { className: 'cplays-row cplays-mentions', role: 'group', 'aria-label': 'Direct connected harnesses' }, [
      domEl('span', { className: 'cplays-label', textContent: 'Direct' }),
      ...mentions.map(m => domEl('button', {
        type: 'button',
        className: 'cmention-chip',
        'data-conclave-mention': m.mention,
        title: m.title,
        textContent: m.label,
      })),
    ]);
    bar.replaceChildren(playsRow, mentionsRow);
  }

  function applyPlaybook(playbookId) {
    const playbooks = quotaData?.playbooks || [];
    const play = playbooks.find(p => p.id === playbookId);
    const fallbacks = {
      scout_closer: { mode: 'critique', template: 'Use @auto (abundant harness) to scout relevant files and root cause first, then delegate the decisive fix and verification to our strongest frontier harness.' },
      build_audit: { mode: 'critique', template: 'Have one harness family implement the changes in an isolated worktree, then have a different harness family run an adversarial code and edge-case audit before adopting.' },
      blind_vote: { mode: 'parallel', template: 'Run 3 independent read-only evaluations across distinct model families without sharing drafts, then surface consensus vs splits and pick the winner.' },
      parallel_sprint: { mode: 'parallel', template: 'Partition this task into disjoint file slices, delegate each slice to a separate connected harness in worktree mode concurrently, verify tests, and adopt clean diffs.' },
    };
    const chosen = play || fallbacks[playbookId];
    if (!chosen) return;
    launchMode = chosen.mode || 'critique';
    launchManualMode = true;
    const input = document.getElementById('conclave-mission-input');
    if (input) {
      const cur = input.value.trim();
      input.value = cur ? `${cur}\n\n[Playbook: ${play?.label || playbookId}] ${chosen.template}` : chosen.template;
      launchMission = input.value;
      input.focus();
      input.setSelectionRange(input.value.length, input.value.length);
    }
    renderLaunchpadControls(play?.label || 'Cross-harness play');
  }

  function insertHarnessMention(mention) {
    const input = document.getElementById('conclave-mission-input');
    if (!input || !mention) return;
    const start = input.selectionStart ?? input.value.length;
    const end = input.selectionEnd ?? input.value.length;
    const prefix = start > 0 && !/\s$/.test(input.value.slice(0, start)) ? ' ' : '';
    const insert = `${prefix}${mention} `;
    input.value = input.value.slice(0, start) + insert + input.value.slice(end);
    launchMission = input.value;
    const caret = start + insert.length;
    input.focus();
    input.setSelectionRange(caret, caret);
  }

  function renderConvergenceBar() {
    const bar = document.getElementById('conclave-convergence-bar');
    if (!bar) return;
    const conv = data?.convergence;
    const show = Boolean(conv && conv.workerCount >= 2 && !forceShowLaunchpad && (data?.mode || 'standby') !== 'standby');
    bar.classList.toggle('hidden', !show);
    if (!show) return;
    const alignMeta = conv.alignment === 'strong_consensus'
      ? { cls: 'is-consensus', label: 'Strong Consensus' }
      : conv.alignment === 'partial_split'
        ? { cls: 'is-split', label: 'Partial Split' }
        : { cls: 'is-divergent', label: 'Divergent Views' };

    const head = domEl('div', { className: 'cconv-head' }, [
      domEl('span', { className: `cconv-pill ${alignMeta.cls}`, textContent: `${alignMeta.label} · ${conv.workerCount} workers` }),
      domEl('button', {
        type: 'button',
        className: 'button button-quiet cconv-arb-btn',
        id: 'conclave-arbitrate-btn',
        title: 'Stage a cross-harness arbitration prompt into chat',
        textContent: 'Arbitrate split →',
      }),
    ]);
    const topics = (conv.sharedTerms || []).length
      ? domEl('div', { className: 'cconv-topics' }, conv.sharedTerms.map(t => domEl('span', { className: 'cconv-topic', textContent: t })))
      : null;
    const positions = domEl('div', { className: 'cconv-positions' },
      (conv.positions || []).slice(0, 4).map(p => domEl('div', { className: 'cconv-pos' }, [
        domEl('span', { className: 'cconv-who', textContent: `${p.role} · ${shortModel(p.modelLabel)}` }),
        domEl('span', { className: 'cconv-line', textContent: p.headline }),
      ]))
    );
    bar.replaceChildren(...[head, topics, positions].filter(Boolean));
  }

  function stageArbitrationBrief() {
    const conv = data?.convergence;
    if (!conv) return;
    const lines = [
      `Arbitrate the ${conv.alignment.replace('_', ' ')} across our ${conv.workerCount} Conclave workers using a distinct connected harness via agent.spawn(harness="auto", role="reviewer"):`,
      ...(conv.positions || []).map(p => `- ${p.role} (${shortModel(p.modelLabel)}): ${p.headline}`),
      'Verify the actual files/evidence, resolve contradictions explicitly, and recommend the winning action.',
    ];
    const composer = document.getElementById('composer-input');
    if (composer) {
      composer.value = lines.join('\n');
      composer.dispatchEvent(new Event('input', { bubbles: true }));
      composer.focus();
      window.toast?.('Cross-harness arbitration brief staged in chat.');
    }
  }

  function handleEscape() {
    if (!isOpenState) return false;
    if (quotaDrawerOpen) {
      quotaDrawerOpen = false;
      renderFuelBar();
      renderQuotaDrawer();
      document.getElementById('conclave-pacing-btn')?.focus();
      return true;
    }
    if (chamberOpenNoteSec) {
      const prevSec = chamberOpenNoteSec;
      chamberOpenNoteSec = null;
      renderChamber();
      dockEl()?.querySelector(`[data-chamber-note-open="${CSS.escape(prevSec)}"]`)?.focus();
      return true;
    }
    if (formationFormOpen) {
      formationFormOpen = false;
      renderRosterView();
      document.getElementById('roster-save-formation-toggle')?.focus();
      return true;
    }
    if (forceShowLaunchpad) {
      forceShowLaunchpad = false;
      renderAll();
      return true;
    }
    if (builderOpen) {
      builderOpen = false;
      renderRosterView();
      return true;
    }
    if (selectedWorkerId) {
      selectWorker(null);
      return true;
    }
    if (isExpanded) {
      toggleExpand();
      return true;
    }
    return false;
  }

  window.G0DConclave = {
    open,
    close,
    handleEscape,
    toggle,
    setLens,
    syncTask,
    updateHeaderBadge,
    ingestStreamEvent,
    loadSnapshot,
    loadRoster,
    loadLeaderboard,
    loadQuotas,
    syncQuotas: () => loadQuotas(false),
    updateQuotaPolicy,
    getQuotas: () => quotaData,
    crownContender,
    openBuilder,
    startDemo,
    stopDemo,
    recommendTeam,
    buildMissionPrompt,
    launchConclaveFromPad,
    templates: LONG_FORM_TEMPLATES,
    modes: CONCLAVE_MODES,
    isOpen: () => isOpenState,
    getState: () => data,
  };
})();
