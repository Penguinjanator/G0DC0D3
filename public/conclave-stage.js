'use strict';
/* G0DC0D3 Conclave Presets, Demo State, Radar & Canvas Stage Renderers (split from public/conclave.js) */
(function initG0DConclaveStage() {
  const ROLE_COLORS = {
    explore: '#60a5fa',
    builder: '#34d399',
    designer: '#f472b6',
    reviewer: '#a78bfa',
    analyst: '#38bdf8',
    strategist: '#fbbf24',
    uncensored: '#f472b6',
    solver: '#34d399',
    challenger: '#fbbf24',
    verifier: '#2dd4bf',
    judge: '#f59e0b',
    default: '#c084fc',
  };

  const ROLE_COLORS_LIGHT = {
    explore: '#1d4ed8', builder: '#047857', designer: '#be185d', reviewer: '#6d28d9',
    analyst: '#0e7490', strategist: '#92400e', uncensored: '#be185d', solver: '#047857',
    challenger: '#92400e', verifier: '#0f766e', judge: '#92400e', default: '#7e22ce',
  };

  function roleColorForTheme(role, light = document.documentElement.dataset.theme === 'light') {
    const colors = light ? ROLE_COLORS_LIGHT : ROLE_COLORS;
    const key = String(role || '').toLowerCase();
    return Object.hasOwn(colors, key) ? colors[key] : colors.default;
  }

  function hasActiveStageMotion(data) {
    return (data?.workers || []).some(worker => STATUS_META[worker.status]?.active) ||
      ['drafting', 'grading'].includes(data?.arena?.status) ||
      (data?.worktreeRace?.candidates || []).some(candidate => ['queued', 'running', 'generating'].includes(candidate.status));
  }

  const CONCLAVE_MODES = [
    { id: 'parallel', label: 'Parallel Squad', hint: 'Specialists tackle distinct angles concurrently, then the lead synthesizes one cohesive deliverable.' },
    { id: 'critique', label: 'Draft & Critique', hint: 'Lead specialist builds or drafts while reviewers stress-test edge cases, logic, and polish.' },
    { id: 'debate',   label: 'Council Debate',  hint: 'Specialists argue competing options and tradeoffs before converging on a verified recommendation.' },
    { id: 'race',     label: 'Blind Race',      hint: 'Race 2–4 distinct model families blind head-to-head; our tastemaker Judge grades and awards local Elo.' },
  ];

  const LONG_FORM_TEMPLATES = [
    { id: 'fullstack',   icon: '{}', label: 'Full-Stack Build',   mode: 'critique', agents: ['builder', 'designer', 'reviewer'],    prompt: 'Design and build a complete end-to-end feature with clean API contracts, responsive UI, and automated tests for: ' },
    { id: 'audit',       icon: '◈',  label: 'Codebase Audit',     mode: 'parallel', agents: ['explore', 'reviewer', 'builder'],     prompt: 'Map this codebase architecture, audit for subtle bugs and technical debt, and produce a safe step-by-step refactor plan for: ' },
    { id: 'research',    icon: '◎',  label: 'Deep Research',      mode: 'parallel', agents: ['explore', 'analyst', 'strategist'],   prompt: 'Conduct a thorough multi-source research report with comparison tables, key tradeoffs, and concrete recommendations on: ' },
    { id: 'design',      icon: '◇',  label: 'UI & Design System', mode: 'critique', agents: ['designer', 'builder', 'reviewer'],    prompt: 'Create a cohesive UI design system, interactive layout prototype, and accessibility review for: ' },
    { id: 'quant',       icon: 'λ',  label: 'Data & Quant Model', mode: 'critique', agents: ['analyst', 'explore', 'strategist'],   prompt: 'Build a rigorous quantitative analysis with explicit assumptions, sensitivity scenarios, and an executive summary for: ' },
    { id: 'rfc',         icon: '▤',  label: 'Architecture RFC',   mode: 'debate',   agents: ['explore', 'analyst', 'strategist'],   prompt: 'Author a complete technical RFC comparing competing architectures, failure modes, scaling limits, and migration phases for: ' },
    { id: 'gtm',         icon: 'Δ',  label: 'Launch & GTM Plan',  mode: 'parallel', agents: ['strategist', 'explore', 'designer'],  prompt: 'Develop a full go-to-market strategy covering positioning, audience segments, launch assets, and rollout milestones for: ' },
    { id: 'incident',    icon: '⌖',  label: 'Root-Cause Triage',  mode: 'parallel', agents: ['explore', 'reviewer', 'analyst'],     prompt: 'Investigate the root cause across code paths and logs, verify reproduction steps, and propose a hardened permanent fix for: ' },
    { id: 'migration',   icon: '⇄',  label: 'Migration Roadmap',  mode: 'debate',   agents: ['explore', 'builder', 'analyst'],      prompt: 'Design a zero-downtime multi-phase migration plan with rollback gates, data validation checks, and risk mitigation for: ' },
    { id: 'decision',    icon: '◇',  label: 'Decision Council',   mode: 'debate',   agents: ['explore', 'analyst', 'strategist'],   prompt: 'Run a devil’s-advocate debate weighing competing options, hidden risks, and second-order effects to reach a clear verdict on: ' },
  ];

  const DEFAULT_STARTER_AGENTS = [
    { slug: 'explore',    name: 'Research Analyst',     sigil: '◈',  primarySpecialty: 'long_context' },
    { slug: 'builder',    name: 'Full-Stack Builder',   sigil: '{}', primarySpecialty: 'swe_coding' },
    { slug: 'designer',   name: 'UI & Design Engineer', sigil: '◇',  primarySpecialty: 'frontend_ui' },
    { slug: 'reviewer',   name: 'Code & QA Reviewer',   sigil: '⌖',  primarySpecialty: 'swe_coding' },
    { slug: 'analyst',    name: 'Data & Math Reasoner', sigil: 'λ',  primarySpecialty: 'math_reasoning' },
    { slug: 'strategist', name: 'Writer & Strategist',  sigil: 'Δ',  primarySpecialty: 'creative_writing' },
  ];


  const STATUS_META = {
    thinking:   { label: 'Thinking',   tone: 'violet', active: true },
    streaming:  { label: 'Streaming',  tone: 'violet', active: true },
    tool:       { label: 'Tool',       tone: 'amber',  active: true },
    recovering: { label: 'GODMODƎ',    tone: 'gold',   active: true },
    completed:  { label: 'Completed',   tone: 'sage',   active: false },
    failed:     { label: 'Failed',     tone: 'coral',  active: false },
    paused:     { label: 'Paused',     tone: 'amber',  active: false },
    queued:     { label: 'Queued',     tone: 'muted',  active: false },
  };

  function themePalette() {
    const cs = getComputedStyle(document.documentElement);
    const isLight = document.documentElement.dataset.theme === 'light';
    return {
      isLight,
      bg: cs.getPropertyValue('--surface').trim() || (isLight ? '#f7f5f0' : '#121315'),
      panel: cs.getPropertyValue('--panel').trim() || (isLight ? '#ffffff' : '#191b1f'),
      line: cs.getPropertyValue('--line').trim() || (isLight ? 'rgba(20,24,31,0.12)' : 'rgba(255,255,255,0.1)'),
      text: cs.getPropertyValue('--text').trim() || (isLight ? '#18191b' : '#f4f4f6'),
      muted: cs.getPropertyValue('--text-muted').trim() || (isLight ? '#646873' : '#8d92a0'),
      violet: cs.getPropertyValue('--violet').trim() || (isLight ? '#6d28d9' : '#a78bfa'),
      sage: cs.getPropertyValue('--sage').trim() || (isLight ? '#15803d' : '#4ade80'),
      amber: isLight ? '#92400e' : '#f59e0b',
      gold: isLight ? '#92400e' : '#fbbf24',
      coral: isLight ? '#b91c1c' : '#f87171',
      blue: isLight ? '#1d4ed8' : '#60a5fa',
    };
  }

  function motionReduced() {
    if (window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) return true;
    try {
      const qol = window.G0DQol?.get?.();
      if (qol?.pauseBackdrop) return true;
    } catch {}
    return false;
  }


  function buildDemoState(tick = 0) {
    const now = Date.now();
    const base = now - 14000;
    const cycle = tick % 6;
    if (cycle === 5) {
      // Showcase Head-to-Head Conclave Race mode on cycle 5!
      return {
        taskId: 'demo',
        title: 'Conclave Preview · Smart Router Race',
        status: 'completed',
        mode: 'arena',
        orchestrator: { modelLabel: 'Smart Router', status: 'completed', calls: 3, maxCalls: 250, recoveries: 0 },
        workers: [],
        arena: {
          raceId: 'demo-race-1',
          status: 'completed',
          winnerId: 'gemini:gemini-4-neon',
          contenders: [
            { slot: 'A', providerId: 'gemini:gemini-4-neon', label: 'Gemini 4 Neon', status: 'completed', durationMs: 4120, isWinner: true, grade: { id: 'A', fidelity: 5, completeness: 5, clarity: 5, total: 15, reason: 'Deepest architectural precision and zero-dependency implementation.' } },
            { slot: 'B', providerId: 'openrouter:claude-sonnet-5.5', label: 'Claude Sonnet 5.5', status: 'completed', durationMs: 4860, isWinner: false, grade: { id: 'B', fidelity: 5, completeness: 4, clarity: 5, total: 14, reason: 'Clean structure, slightly less thorough on edge cases.' } },
            { slot: 'C', providerId: 'openai:gpt-5.4', label: 'GPT-5.4', status: 'completed', durationMs: 4410, isWinner: false, grade: { id: 'C', fidelity: 4, completeness: 5, clarity: 4, total: 13, reason: 'Strong coverage, slightly denser explanation.' } },
          ],
          judge: { providerId: 'venice:hermes-4-405b', label: 'Hermes 4 405B', status: 'completed' },
          note: 'Blind judge crowned Contender A across 3 frontier models (15/15 vs 14/15 vs 13/15).',
        },
        failovers: [],
        fileConflicts: [],
        pendingApproval: null,
        stats: { totalWorkers: 4, activeWorkers: 0, completedWorkers: 4, failedWorkers: 0, totalCalls: 4 },
      };
    }
    const w1Status = cycle >= 3 ? 'completed' : cycle >= 1 ? 'tool' : 'streaming';
    const w2Status = cycle >= 4 ? 'completed' : cycle === 2 ? 'recovering' : 'streaming';
    const w3Status = cycle >= 4 ? 'completed' : cycle >= 2 ? 'tool' : 'thinking';
    return {
      taskId: 'demo',
      title: 'Conclave Live Preview',
      status: cycle >= 4 ? 'completed' : 'running',
      mode: 'swarm',
      orchestrator: { modelLabel: 'Gemini 4 Neon', status: cycle >= 4 ? 'completed' : 'running', calls: 5 + cycle, maxCalls: 250, recoveries: cycle >= 2 ? 1 : 0 },
      workers: [
        {
          workerId: 'demo-explore', kind: 'subagent', role: 'explore',
          modelLabel: 'Gemini 4 Neon', status: w1Status,
          tool: w1Status === 'tool' ? 'repo.search' : '', target: 'src/runtime.mjs',
          files: ['src/runtime.mjs', 'src/providers.mjs'], tools: ['repo.glob', 'repo.search', 'repo.read'],
          calls: 2, approxTokens: 1420, estimatedCostUsd: 0.0021, isMvp: cycle >= 4,
          startedAt: new Date(base).toISOString(), endedAt: w1Status === 'completed' ? new Date(base + 6200).toISOString() : null,
          durationMs: w1Status === 'completed' ? 6200 : 3200 + cycle * 900,
          streamTail: 'Mapped tool dispatch loop in src/runtime.mjs:1169 and Gemini wire serializer in src/providers.mjs:442.',
          summary: 'Mapped tool dispatch loop in src/runtime.mjs:1169 and Gemini wire serializer in src/providers.mjs:442. Found 2 parallelizable batch paths.',
        },
        {
          workerId: 'demo-reviewer', kind: 'subagent', role: 'reviewer',
          modelLabel: 'Claude Sonnet 5.5', status: w2Status,
          tool: w2Status === 'tool' ? 'git.diff' : '', target: 'src/runtime.mjs',
          files: ['src/runtime.mjs', 'src/server.mjs'], tools: ['git.diff', 'repo.read'],
          calls: 2, approxTokens: 1680, estimatedCostUsd: 0.0054, isMvp: false,
          startedAt: new Date(base + 400).toISOString(), endedAt: w2Status === 'completed' ? new Date(base + 9800).toISOString() : null,
          durationMs: w2Status === 'completed' ? 9400 : 2900 + cycle * 1100,
          streamTail: w2Status === 'recovering' ? 'GODMODƎ surge: switching fallback route after transient 429…' : 'Audited SSE cleanup on disconnect and verified zero inline style= CSP compliance.',
          summary: 'Audited SSE cleanup on disconnect and verified zero inline style= CSP compliance across public/conclave.js and public/settings.js.',
        },
        {
          workerId: 'demo-verifier', kind: 'subagent', role: 'verifier',
          modelLabel: 'Hermes 4 405B', status: w3Status,
          tool: w3Status === 'tool' ? 'repo.read' : '', target: 'test/conclave.test.mjs',
          files: ['test/conclave.test.mjs'], tools: ['repo.read'],
          calls: 1, approxTokens: 980, estimatedCostUsd: 0.0018, isMvp: false,
          startedAt: new Date(base + 900).toISOString(), endedAt: w3Status === 'completed' ? new Date(base + 11200).toISOString() : null,
          durationMs: w3Status === 'completed' ? 10300 : 2200 + cycle * 1200,
          streamTail: 'Verifying parallel agent.spawn fan-out assertions and headless Chromium stage rendering…',
          summary: 'All parallel fan-out assertions, SSE worker telemetry streams, and Conclave canvas hit-tests verified green.',
        },
      ],
      arena: null,
      failovers: cycle >= 2 ? [{ type: 'model.switched', at: new Date(base + 4000).toISOString(), from: 'primary', to: 'fallback', reason: 'GODMODƎ recovery' }] : [],
      fileConflicts: [{ file: 'src/runtime.mjs', owners: [{ workerId: 'demo-explore', role: 'explore' }, { workerId: 'demo-reviewer', role: 'reviewer' }] }],
      pendingApproval: null,
      chamber: {
        autonomy: 'balanced',
        livingArtifact: [
          {
            id: 'demo-sec-1',
            heading: 'Architecture · Tool Dispatch & Batching',
            author: 'Explorer',
            role: 'explore',
            workerId: 'demo-explore',
            modelLabel: 'Gemini 4 Neon',
            status: 'converged',
            round: 1,
            highSignal: true,
            signals: [{ id: 'dsig-1', kind: 'verified', text: 'Anchored to src/runtime.mjs:1169 & src/providers.mjs:442' }],
            content: 'Mapped the tool dispatch loop in `src/runtime.mjs:1169` and wire serializer in `src/providers.mjs:442`. Identified two independent read-only branches that can execute in parallel with zero lock contention.',
            marginNotes: [],
          },
          {
            id: 'demo-sec-2',
            heading: 'Security & SSE Lifecycle Audit',
            author: 'Reviewer',
            role: 'reviewer',
            workerId: 'demo-reviewer',
            modelLabel: 'Claude Sonnet 5.5',
            status: 'tension',
            round: 2,
            highSignal: true,
            signals: [{ id: 'dsig-2', kind: 'stop', text: 'Stop signal: SSE disconnect race can leak retry timers' }],
            content: 'Both Explorer and Reviewer modified `src/runtime.mjs`. Reviewer recommends explicit `AbortController` teardown on client disconnect before queuing any retry, whereas Explorer favors a 3s grace window for reconnects.',
            marginNotes: [],
          },
          {
            id: 'demo-sec-3',
            heading: 'Verification & Regression Matrix',
            author: 'Verifier',
            role: 'verifier',
            workerId: 'demo-verifier',
            modelLabel: 'Hermes 4 405B',
            status: w3Status === 'completed' ? 'converged' : 'streaming',
            round: 2,
            highSignal: w3Status !== 'completed',
            signals: w3Status === 'completed'
              ? [{ id: 'dsig-3', kind: 'verified', text: 'All fan-out & SSE cleanup assertions green' }]
              : [{ id: 'dsig-3', kind: 'needs-proof', text: 'Awaiting abrupt socket-close verification' }],
            content: w3Status === 'completed'
              ? 'All parallel fan-out assertions, SSE worker telemetry streams, and headless Chromium stage hit-tests verified green (0 console errors).'
              : 'Running parallel fan-out assertions and verifying SSE cleanup on abrupt socket close…',
            marginNotes: [],
          },
        ],
        marginNotes: [],
        decisions: [
          {
            id: 'demo-dec-overlap',
            kind: 'tension',
            title: 'Resolve disconnect strategy in runtime.mjs',
            detail: 'Explorer (3s reconnect grace) and Reviewer (immediate abort) disagree on SSE disconnect behavior.',
            options: [
              { id: 'immediate', label: 'Immediate abort (Reviewer)', action: 'decide', targetWorkerId: 'demo-explore', choice: 'Use immediate AbortController teardown on SSE disconnect', primary: true },
              { id: 'grace', label: '3s grace window (Explorer)', action: 'decide', targetWorkerId: 'demo-reviewer', choice: 'Keep 3s reconnect grace window before aborting' },
            ],
            resolved: false,
          },
          {
            id: 'demo-dec-taste',
            kind: 'taste',
            title: 'Parallel fan-out concurrency cap',
            detail: 'Choose default max concurrent workers for autonomous Conclave runs.',
            options: [
              { id: 'cap3', label: '3 specialists (Balanced)', action: 'decide', targetWorkerId: 'orchestrator', choice: 'Cap default concurrency at 3 specialists', primary: true },
              { id: 'cap5', label: '5 specialists (Max throughput)', action: 'decide', targetWorkerId: 'orchestrator', choice: 'Allow up to 5 concurrent specialists' },
            ],
            resolved: false,
          },
        ],
        epistemic: {
          convergedCount: w3Status === 'completed' ? 2 : 1,
          tensionCount: 2,
          streamingCount: w3Status === 'completed' ? 0 : 1,
          pendingDecisions: 2,
          convergencePct: w3Status === 'completed' ? 67 : 33,
        },
      },
      stats: {
        totalWorkers: 3,
        activeWorkers: [w1Status, w2Status, w3Status].filter(s => s !== 'completed').length,
        completedWorkers: [w1Status, w2Status, w3Status].filter(s => s === 'completed').length,
        failedWorkers: 0,
        totalCalls: 5 + cycle,
        totalTokens: 4080,
        totalCostUsd: 0.0093,
      },
    };
  }


  function drawRadarChart(canvas, stats, { compact = false } = {}) {
    if (!canvas) return;
    stats = { ...stats, radar: stats?.radar || {} };
    const w = compact ? 92 : 196;
    const h = compact ? 84 : 176;
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) {
      canvas.width = Math.round(w * dpr);
      canvas.height = Math.round(h * dpr);
    }
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, w, h);

    const pal = themePalette();
    const axes = [
      { key: 'swe', label: 'SWE' },
      { key: 'ui', label: 'UI' },
      { key: 'math', label: 'MATH' },
      { key: 'sec', label: 'SEC' },
      { key: 'prose', label: 'PROSE' },
      { key: 'agency', label: 'AGY' },
    ];
    const cx = w / 2;
    const cy = h / 2;
    const radius = compact ? 29 : 58;
    const n = axes.length;

    // Concentric hex web rings (33%, 66%, 100%)
    [0.33, 0.66, 1].forEach((ring, ri) => {
      ctx.beginPath();
      for (let i = 0; i < n; i++) {
        const ang = -Math.PI / 2 + (i * Math.PI * 2) / n;
        const x = cx + Math.cos(ang) * radius * ring;
        const y = cy + Math.sin(ang) * radius * ring;
        if (i === 0) ctx.moveTo(x, y);
        else ctx.lineTo(x, y);
      }
      ctx.closePath();
      ctx.strokeStyle = pal.isLight ? 'rgba(24,25,27,0.12)' : 'rgba(255,255,255,0.11)';
      ctx.lineWidth = ri === 2 ? 1.2 : 0.8;
      ctx.stroke();
    });

    // Radial spokes + axis labels
    axes.forEach((ax, i) => {
      const ang = -Math.PI / 2 + (i * Math.PI * 2) / n;
      const x = cx + Math.cos(ang) * radius;
      const y = cy + Math.sin(ang) * radius;
      ctx.beginPath();
      ctx.moveTo(cx, cy);
      ctx.lineTo(x, y);
      ctx.strokeStyle = pal.isLight ? 'rgba(24,25,27,0.09)' : 'rgba(255,255,255,0.08)';
      ctx.lineWidth = 0.8;
      ctx.stroke();

      const lx = cx + Math.cos(ang) * (radius + (compact ? 11 : 18));
      const ly = cy + Math.sin(ang) * (radius + (compact ? 9 : 15));
      ctx.fillStyle = pal.muted;
      ctx.font = compact ? '600 7.5px ui-monospace, SFMono-Regular, monospace' : '600 9px ui-monospace, SFMono-Regular, monospace';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(compact ? ax.label.slice(0, 3) : `${ax.label} ${Number.isFinite(stats.radar[ax.key]) ? stats.radar[ax.key] : 'N/A'}`, lx, ly);
    });

    // Missing capability data is unknown, never an invented 70/100 score.
    if (axes.some(ax => !Number.isFinite(stats.radar[ax.key]))) {
      ctx.fillStyle = pal.muted;
      ctx.font = compact ? '600 8px system-ui' : '500 11px system-ui';
      ctx.fillText(compact ? 'N/A' : 'Incomplete data', cx, cy);
      return;
    }

    // Data polygon
    const fillTone = stats.overall >= 92 ? (pal.isLight ? 'rgba(217, 119, 6, 0.24)' : 'rgba(251, 191, 36, 0.24)')
      : (pal.isLight ? 'rgba(109, 40, 217, 0.22)' : 'rgba(167, 139, 250, 0.28)');
    const strokeTone = stats.overall >= 92 ? pal.gold : pal.violet;

    ctx.beginPath();
    axes.forEach((ax, i) => {
      const val = Math.max(0, Math.min(100, Number(stats.radar[ax.key]))) / 100;
      const ang = -Math.PI / 2 + (i * Math.PI * 2) / n;
      const x = cx + Math.cos(ang) * radius * val;
      const y = cy + Math.sin(ang) * radius * val;
      if (i === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    });
    ctx.closePath();
    ctx.fillStyle = fillTone;
    ctx.fill();
    ctx.strokeStyle = strokeTone;
    ctx.lineWidth = compact ? 1.6 : 2.1;
    ctx.stroke();

    // Glowing vertices
    axes.forEach((ax, i) => {
      const val = Math.max(0, Math.min(100, Number(stats.radar[ax.key]))) / 100;
      const ang = -Math.PI / 2 + (i * Math.PI * 2) / n;
      const x = cx + Math.cos(ang) * radius * val;
      const y = cy + Math.sin(ang) * radius * val;
      ctx.fillStyle = strokeTone;
      ctx.beginPath();
      ctx.arc(x, y, compact ? 2.1 : 3.2, 0, Math.PI * 2);
      ctx.fill();
    });
  }


  function fitCanvasText(ctx, value, maxWidth) {
    const text = String(value ?? '');
    if (ctx.measureText(text).width <= maxWidth) return text;
    const chars = Array.from(text);
    let low = 0, high = chars.length;
    while (low < high) {
      const mid = Math.ceil((low + high) / 2);
      if (ctx.measureText(chars.slice(0, mid).join('') + '…').width <= maxWidth) low = mid;
      else high = mid - 1;
    }
    return ctx.measureText('…').width <= maxWidth ? chars.slice(0, low).join('') + '…' : '';
  }

  function createStageDrawers(env) {
    const { fmtMs, shortModel, roleColor, statusInfo, resolveWorkerTimes, getEffectiveData, raceStateKey } = env;
  function prepCanvas(canvas, contentHeight = null) {
    if (!canvas) return null;
    const rect = canvas.getBoundingClientRect();
    const w = Math.max(260, Math.round(rect.width));
    const h = contentHeight ?? Math.max(220, Math.round(rect.height));
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) {
      canvas.width = Math.round(w * dpr);
      canvas.height = Math.round(h * dpr);
    }
    const ctx = canvas.getContext('2d');
    if (!ctx) return null;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    return { ctx, w, h };
  }

  function drawRoundedRect(ctx, x, y, w, h, r) {
    ctx.beginPath();
    ctx.roundRect(x, y, w, h, r);
  }

  function drawStage() {
    const { currentTaskId, data, selectedWorkerId, hoveredWorkerId, animPhase, blindMode, blindRevealedRaces, stageHitTargets, timelineHitTargets } = env.getCtx();
    const canvas = document.getElementById('conclave-canvas');
    const stageData = getEffectiveData();
    const columns = Math.max(2, Math.min(4, Math.floor((canvas?.getBoundingClientRect().width || 360) / 180)));
    const crowded = (stageData?.workers?.length || 0) > 6;
    const raceHeight = stageData?.mode === 'arena' ? Math.max(2, Math.min(4, stageData.arena?.contenders?.length || 0)) * 108 + 120 : 410;
    const compact = stageData?.conclaveSession?.specialists?.length === 3 && canvas?.closest?.('.ct-focus');
    const threadHeight = compact ? Math.max(180, Math.min(390, canvas.parentElement.clientHeight -
      (document.getElementById('conclave-round-banner')?.offsetHeight || 0) - 24)) : 0;
    const prep = prepCanvas(canvas, threadHeight || (crowded ? Math.ceil(stageData.workers.length / columns) * 124 + 140 : raceHeight));
    if (!prep) return;
    const { ctx, w, h } = prep;
    const pal = themePalette();
    stageHitTargets.length = 0;

    ctx.clearRect(0, 0, w, h);

    // Clean radial atmospheric glow (subtracted dot grid noise for crisp OLED legibility)
    const grad = ctx.createRadialGradient(w * 0.5, h * 0.48, 12, w * 0.5, h * 0.48, Math.max(w, h) * 0.62);
    grad.addColorStop(0, pal.isLight ? 'rgba(109, 40, 217, 0.07)' : 'rgba(167, 139, 250, 0.10)');
    grad.addColorStop(0.55, pal.isLight ? 'rgba(21, 128, 61, 0.025)' : 'rgba(74, 222, 128, 0.035)');
    grad.addColorStop(1, 'rgba(0,0,0,0)');
    ctx.fillStyle = grad;
    ctx.fillRect(0, 0, w, h);

    const viewData = stageData;
    if (viewData?.mode === 'arena' && viewData?.arena) {
      drawArenaRace(ctx, w, h, pal, viewData.arena);
      return;
    }
    canvas.setAttribute?.('aria-label', 'Worker constellation. Select workers using the buttons below.');
    if (viewData?.mode === 'diff_race' && viewData?.worktreeRace) {
      drawDiffRace(ctx, w, h, pal, viewData.worktreeRace);
      return;
    }

    const cx = w * 0.5;
    const hasTicker = (viewData?.mode === 'swarm' || viewData?.mode === 'crew') && (viewData?.workers || []).length > 0;
    const cy = crowded ? 48 : h * 0.48;
    const chamberData = viewData?.chamber || null;
    const quorum = Boolean(chamberData?.epistemic?.quorumReached);
    const unresolvedForks = (chamberData?.decisions || []).filter(d => !d.resolved).length;
    const doneRatio = (viewData?.workers || []).length
      ? (viewData.workers.filter(wk => wk.status === 'completed').length / viewData.workers.length)
      : 0;
    // Convergence gravity: orbits tighten smoothly toward the nucleus as consensus forms,
    // and widen subtly when unresolved human decision forks create creative tension.
    const gravityScale = quorum ? 0.84 : (1.0 - doneRatio * 0.12 + (unresolvedForks > 0 ? 0.06 : 0));
    const rx = Math.min(w * 0.34, 224) * gravityScale;
    const ry = Math.max(24, Math.min(cy - 58, h - cy - 80, 138)) * gravityScale;

    // Obsidian OLED Stage reticle, concentric harmonic resonance ripples & radar sweep
    ctx.save();
    for (let ring = 0; ring < 3; ring++) {
      const wave = ((animPhase * 0.28 + ring / 3) % 1);
      const alpha = (1 - wave) * (pal.isLight ? 0.08 : 0.12);
      ctx.strokeStyle = quorum
        ? (pal.isLight ? `rgba(21, 128, 61, ${alpha.toFixed(3)})` : `rgba(74, 222, 128, ${alpha.toFixed(3)})`)
        : unresolvedForks > 0
          ? (pal.isLight ? `rgba(180, 83, 9, ${alpha.toFixed(3)})` : `rgba(245, 158, 11, ${alpha.toFixed(3)})`)
          : (pal.isLight ? `rgba(109, 40, 217, ${alpha.toFixed(3)})` : `rgba(167, 139, 250, ${alpha.toFixed(3)})`);
      ctx.lineWidth = 1.1;
      ctx.beginPath();
      ctx.ellipse(cx, cy, rx * (0.28 + wave * 0.92), ry * (0.28 + wave * 0.92), 0, 0, Math.PI * 2);
      ctx.stroke();
    }
    // Subtle precision compass ticks (every 45° — calm instrument restraint)
    ctx.strokeStyle = pal.isLight ? 'rgba(24,25,27,0.09)' : 'rgba(255,255,255,0.08)';
    ctx.lineWidth = 1;
    for (let deg = 0; deg < 360; deg += 45) {
      const rad = (deg * Math.PI) / 180;
      ctx.beginPath();
      ctx.moveTo(cx + Math.cos(rad) * (rx - 3.5), cy + Math.sin(rad) * (ry - 3.5));
      ctx.lineTo(cx + Math.cos(rad) * (rx + 3.5), cy + Math.sin(rad) * (ry + 3.5));
      ctx.stroke();
    }
    // Rotating radar sweep beam when council is actively deliberating
    if (!crowded && hasActiveStageMotion(viewData)) {
      const sweep = animPhase * 0.9;
      ctx.beginPath();
      ctx.moveTo(cx, cy);
      ctx.lineTo(cx + Math.cos(sweep) * rx * 1.06, cy + Math.sin(sweep) * ry * 1.06);
      ctx.strokeStyle = pal.isLight ? 'rgba(109, 40, 217, 0.14)' : 'rgba(102, 199, 180, 0.18)';
      ctx.lineWidth = 1.5;
      ctx.stroke();
    }
    // Subtle orbital guides
    ctx.strokeStyle = pal.isLight ? 'rgba(24,25,27,0.10)' : 'rgba(255,255,255,0.09)';
    ctx.setLineDash([4, 6]);
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.ellipse(cx, cy, rx, ry, 0, 0, Math.PI * 2);
    ctx.stroke();
    ctx.beginPath();
    ctx.ellipse(cx, cy, rx * 0.52, ry * 0.52, 0, 0, Math.PI * 2);
    ctx.stroke();
    ctx.restore();

    // The lead owns the hub. Only an explicit handoff shares another worker's report.
    const team = viewData?.scopedRun && viewData.conclaveSession.workflowId === 'lead-team';
    const lead = team && viewData.workers.find(w => w.role === 'lead');
    const workers = team
      ? viewData.conclaveSession.specialists.filter(s => s.slug !== 'lead').map(s =>
          viewData.workers.find(w => w.role === s.slug) ||
          { workerId: s.slug, role: s.slug, displayName: s.displayName, status: 'queued', ghost: true })
      : (viewData?.workers || []).length
      ? viewData.workers
      : [
          { workerId: '_ghost_1', role: 'explore', modelLabel: 'Standby', status: 'queued', ghost: true },
          { workerId: '_ghost_2', role: 'reviewer', modelLabel: 'Standby', status: 'queued', ghost: true },
          { workerId: '_ghost_3', role: 'verifier', modelLabel: 'Standby', status: 'queued', ghost: true },
        ];

    const coords = new Map();
    const count = workers.length;
    const standbyDrift = workers[0]?.ghost ? Math.sin(animPhase * 0.35) * 0.08 : 0;
    workers.forEach((wk, i) => {
      const angle = team && count === 2 ? (i === 0 ? Math.PI : 0)
        : -Math.PI / 2 + standbyDrift + (i * Math.PI * 2) / Math.max(1, count);
      const x = crowded ? (i % columns + 0.5) * w / columns : cx + Math.cos(angle) * rx;
      const y = crowded ? 150 + Math.floor(i / columns) * 124 : cy + Math.sin(angle) * ry;
      coords.set(wk.workerId, { x, y, angle });
    });

    // Removed static peer-to-peer mesh lines to keep active Stage telemetry crisp and legible.

    // Labeled shared-file overlap arcs between workers touching the same file
    for (const conflict of (data?.fileConflicts || [])) {
      const a = coords.get(conflict.owners[0]?.workerId);
      const b = coords.get(conflict.owners[1]?.workerId);
      if (a && b) {
        const ctrlX = (a.x + b.x) / 2 + (cx - (a.x + b.x) / 2) * 0.35;
        const ctrlY = (a.y + b.y) / 2 - 22;
        ctx.save();
        ctx.strokeStyle = 'rgba(245, 158, 11, 0.62)';
        ctx.lineWidth = 1.7;
        ctx.setLineDash([5, 4]);
        ctx.beginPath();
        ctx.moveTo(a.x, a.y);
        ctx.quadraticCurveTo(ctrlX, ctrlY, b.x, b.y);
        ctx.stroke();
        ctx.setLineDash([]);
        // Labeled overlap pill right on arc midpoint
        const midX = 0.25 * a.x + 0.5 * ctrlX + 0.25 * b.x;
        const midY = 0.25 * a.y + 0.5 * ctrlY + 0.25 * b.y;
        const fname = `! ${String(conflict.file || '').split('/').pop()}`.slice(0, 18);
        ctx.font = '600 9px ui-monospace, SFMono-Regular, monospace';
        const fw = ctx.measureText(fname).width + 12;
        ctx.fillStyle = pal.isLight ? 'rgba(255, 251, 235, 0.96)' : 'rgba(34, 24, 12, 0.92)';
        ctx.strokeStyle = 'rgba(245, 158, 11, 0.65)';
        ctx.lineWidth = 1;
        drawRoundedRect(ctx, midX - fw / 2, midY - 8, fw, 16, 8);
        ctx.fill();
        ctx.stroke();
        ctx.fillStyle = pal.amber;
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillText(fname, midX, midY + 0.5);
        ctx.restore();
      }
    }

    // Draw bi-directional signal conduits + GODMODƎ golden lightning surge
    workers.forEach((wk, idx) => {
      const pos = coords.get(wk.workerId);
      if (!pos) return;
      const st = statusInfo(wk.status);
      const stroke = wk.ghost
        ? (pal.isLight ? 'rgba(24,25,27,0.12)' : 'rgba(255,255,255,0.12)')
        : st.tone === 'gold' ? pal.gold
        : st.tone === 'amber' ? pal.amber
        : st.tone === 'sage' ? pal.sage
        : st.tone === 'coral' ? pal.coral
        : roleColor(wk.role);

      const mx = (cx + pos.x) / 2 + (pos.y - cy) * 0.14;
      const my = (cy + pos.y) / 2 - (pos.x - cx) * 0.14;

      ctx.save();
      ctx.beginPath();
      ctx.moveTo(cx, cy);
      ctx.quadraticCurveTo(mx, my, pos.x, pos.y);
      ctx.strokeStyle = stroke;
      ctx.globalAlpha = wk.ghost ? 0.5 : st.active ? 0.68 : 0.36;
      ctx.lineWidth = st.active ? 2.2 : 1.4;
      ctx.stroke();

      // GODMODƎ golden recovery lightning bypass arc
      if (wk.status === 'recovering' && !wk.ghost) {
        ctx.beginPath();
        ctx.globalAlpha = 0.85;
        ctx.strokeStyle = pal.gold;
        ctx.lineWidth = 1.6;
        for (let s = 0; s <= 10; s++) {
          const t = s / 10;
          const u = 1 - t;
          const bx = u * u * cx + 2 * u * t * mx + t * t * pos.x;
          const by = u * u * cy + 2 * u * t * my + t * t * pos.y;
          const jitter = s > 0 && s < 10 ? Math.sin(animPhase * 18 + s * 2.7 + idx) * 6 : 0;
          if (s === 0) ctx.moveTo(bx, by);
          else ctx.lineTo(bx + jitter, by - jitter * 0.7);
        }
        ctx.stroke();
      }

      // Bi-directional travelling luminous energy packets (dispatch out + synthesis return!)
      if (st.active && !wk.ghost) {
        for (let p = 0; p < 2; p++) {
          const tOut = (animPhase * 0.68 + idx * 0.23 + p * 0.5) % 1;
          const u = 1 - tOut;
          const px = u * u * cx + 2 * u * tOut * mx + tOut * tOut * pos.x;
          const py = u * u * cy + 2 * u * tOut * my + tOut * tOut * pos.y;
          ctx.globalAlpha = 0.95;
          ctx.fillStyle = st.tone === 'gold' ? pal.gold : stroke;
          ctx.beginPath();
          ctx.arc(px, py, 3.4, 0, Math.PI * 2);
          ctx.fill();
        }
        // Return insight spark flowing back to GODMODƎ nucleus
        const tBack = 1 - ((animPhase * 0.45 + idx * 0.37) % 1);
        const ub = 1 - tBack;
        const rpx = ub * ub * cx + 2 * ub * tBack * mx + tBack * tBack * pos.x;
        const rpy = ub * ub * cy + 2 * ub * tBack * my + tBack * tBack * pos.y;
        ctx.globalAlpha = 0.72;
        ctx.fillStyle = pal.sage;
        ctx.beginPath();
        ctx.arc(rpx, rpy, 2.4, 0, Math.PI * 2);
        ctx.fill();
      }
      ctx.restore();
    });

    // Draw Peer Clash Arcs during Round 2+ Critique / Debate sessions
    const cs = viewData?.conclaveSession;
    if (cs && !cs.workflowId && (cs.mode === 'critique' || cs.mode === 'debate') && (Number(cs.round || 1) >= 2 || (cs.blackboard || []).some(b => Number(b.round || 1) >= 2)) && workers.length >= 2) {
      ctx.save();
      for (let i = 0; i < workers.length; i++) {
        const a = coords.get(workers[i].workerId);
        const b = coords.get(workers[(i + 1) % workers.length].workerId);
        if (!a || !b) continue;
        const midX = (a.x + b.x) / 2 + (cx - (a.x + b.x) / 2) * 0.25;
        const midY = (a.y + b.y) / 2 + (cy - (a.y + b.y) / 2) * 0.25;
        ctx.strokeStyle = cs.mode === 'debate' ? pal.amber : pal.gold;
        ctx.lineWidth = 1.6;
        ctx.globalAlpha = 0.52 + 0.25 * Math.sin(animPhase * 3.5 + i);
        ctx.setLineDash([4, 4]);
        ctx.lineDashOffset = -animPhase * 22;
        ctx.beginPath();
        ctx.moveTo(a.x, a.y);
        ctx.quadraticCurveTo(midX, midY, b.x, b.y);
        ctx.stroke();
      }
      ctx.restore();
    }

    // Draw Live Stigmergic Signal Arcs (STOP = crimson, NEEDS-PROOF = amber, VERIFIED = sage)
    const sigList = Array.isArray(chamberData?.signals) ? chamberData.signals.slice(-6) : [];
    if (sigList.length && !workers[0]?.ghost && !crowded) {
      ctx.save();
      // Match latest-round worker so Round 2 signals snap to Round 2 nodes, not stale Round 1 nodes
      const findLatestWorkerPos = (roleOrName) => {
        const needle = String(roleOrName || '').toLowerCase();
        if (!needle) return null;
        let best = null;
        for (const wk of workers) {
          const matches = String(wk.role || '').toLowerCase() === needle
            || String(wk.displayName || '').toLowerCase() === needle
            || String(wk.baseRole || '').toLowerCase() === needle;
          if (matches && (!best || (Number(wk.round || 1) >= Number(best.round || 1)))) {
            best = wk;
          }
        }
        return best ? coords.get(best.workerId) : null;
      };
      const pairCounts = new Map();
      sigList.forEach((sig, sIdx) => {
        const src = findLatestWorkerPos(sig.role || sig.from) || { x: cx, y: cy };
        let dst = findLatestWorkerPos(sig.target) || { x: cx, y: cy };
        // Route untargeted / self-targeted signals cleanly to the central GODMODƎ nucleus
        if (src.x === dst.x && src.y === dst.y) {
          dst = { x: cx, y: cy };
          if (src.x === dst.x && src.y === dst.y) return;
        }
        const pA = `${Math.round(src.x)},${Math.round(src.y)}`;
        const pB = `${Math.round(dst.x)},${Math.round(dst.y)}`;
        const ordered = pA < pB;
        const pairKey = ordered ? `${pA}<->${pB}` : `${pB}<->${pA}`;
        const fanIdx = pairCounts.get(pairKey) || 0;
        pairCounts.set(pairKey, fanIdx + 1);
        const fanSign = fanIdx % 2 === 0 ? 1 : -1;
        const fanCurve = fanSign * (0.24 + Math.floor(fanIdx / 2) * 0.16);
        const dx = ordered ? (dst.x - src.x) : (src.x - dst.x);
        const dy = ordered ? (dst.y - src.y) : (src.y - dst.y);
        const ctrlX = (src.x + dst.x) / 2 - dy * fanCurve;
        const ctrlY = (src.y + dst.y) / 2 + dx * fanCurve;
        const sigColor = sig.kind === 'stop' ? pal.coral : sig.kind === 'verified' ? pal.sage : pal.amber;
        ctx.strokeStyle = sigColor;
        ctx.lineWidth = sig.kind === 'stop' ? 2.1 : 1.5;
        ctx.globalAlpha = sig.kind === 'stop' ? (0.68 + 0.26 * Math.sin(animPhase * 6 + sIdx)) : 0.65;
        ctx.setLineDash(sig.kind === 'verified' ? [] : [5, 4]);
        ctx.lineDashOffset = -animPhase * 26;
        ctx.beginPath();
        ctx.moveTo(src.x, src.y);
        ctx.quadraticCurveTo(ctrlX, ctrlY, dst.x, dst.y);
        ctx.stroke();
        ctx.setLineDash([]);
        const midX = 0.25 * src.x + 0.5 * ctrlX + 0.25 * dst.x;
        const midY = 0.25 * src.y + 0.5 * ctrlY + 0.25 * dst.y;
        const tag = sig.kind === 'stop' ? 'STOP' : sig.kind === 'verified' ? '✓ PROOF' : 'PROOF?';
        ctx.font = '700 9px ui-monospace, SFMono-Regular, monospace';
        const tw = ctx.measureText(tag).width + 11;
        ctx.globalAlpha = 0.96;
        ctx.fillStyle = pal.panel;
        ctx.strokeStyle = sigColor;
        ctx.lineWidth = 1;
        drawRoundedRect(ctx, midX - tw / 2, midY - 8, tw, 16, 8);
        ctx.fill();
        ctx.stroke();
        ctx.fillStyle = sigColor;
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillText(tag, midX, midY + 0.5);
      });
      ctx.restore();
    }

    // Draw Central Orchestrator Nucleus
    const coreR = 40;
    if (lead) stageHitTargets.push({ workerId: lead.workerId, x: cx, y: cy, r: coreR });
    const pulse = 1 + Math.sin(animPhase * 2.4) * 0.08;
    ctx.save();
    const coreHalo = ctx.createRadialGradient(cx, cy, 8, cx, cy, coreR * 1.9 * pulse);
    coreHalo.addColorStop(0, pal.isLight ? 'rgba(109, 40, 217, 0.20)' : 'rgba(167, 139, 250, 0.32)');
    coreHalo.addColorStop(1, 'rgba(0,0,0,0)');
    ctx.fillStyle = coreHalo;
    ctx.beginPath();
    ctx.arc(cx, cy, coreR * 1.9 * pulse, 0, Math.PI * 2);
    ctx.fill();

    ctx.fillStyle = pal.panel;
    ctx.strokeStyle = lead?.status === 'failed' ? pal.coral : pal.violet;
    ctx.lineWidth = lead && [selectedWorkerId, hoveredWorkerId].includes(lead.workerId) ? 4 : 2.2;
    ctx.beginPath();
    ctx.arc(cx, cy, coreR, 0, Math.PI * 2);
    ctx.fill();
    ctx.stroke();

    ctx.fillStyle = pal.text;
    ctx.font = '700 11px ui-monospace, SFMono-Regular, Menlo, monospace';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(team ? 'LEAD' : 'GODMODƎ', cx, cy - 6);
    ctx.fillStyle = pal.muted;
    ctx.font = '500 9px -apple-system, BlinkMacSystemFont, sans-serif';
    const hub = team ? lead?.modelLabel || 'Planning' : data?.orchestrator?.modelLabel || 'Orchestrator';
    ctx.fillText(fitCanvasText(ctx, shortModel(hub), 66), cx, cy + 10);
    ctx.restore();

    // Draw Orbiting Worker Nodes
    workers.forEach((wk) => {
      const pos = coords.get(wk.workerId);
      if (!pos) return;
      const st = statusInfo(wk.status);
      const r = wk.ghost ? 25 : 30;
      const isSel = wk.workerId === selectedWorkerId;
      const isHov = wk.workerId === hoveredWorkerId;
      const color = wk.ghost ? pal.muted
        : st.tone === 'sage' ? pal.sage
        : st.tone === 'amber' ? pal.amber
        : st.tone === 'gold' ? pal.gold
        : st.tone === 'coral' ? pal.coral
        : roleColor(wk.role);

      if (!wk.ghost) stageHitTargets.push({ workerId: wk.workerId, x: pos.x, y: pos.y, r });

      ctx.save();
      if (st.active && !wk.ghost) {
        ctx.strokeStyle = color;
        ctx.lineWidth = 2;
        ctx.globalAlpha = 0.45 + 0.3 * Math.sin(animPhase * 4);
        ctx.beginPath();
        ctx.arc(pos.x, pos.y, r + 6 + Math.sin(animPhase * 4) * 2, 0, Math.PI * 2);
        ctx.stroke();
      }
      if (isSel || isHov) {
        ctx.strokeStyle = pal.text;
        ctx.lineWidth = 1.6;
        ctx.globalAlpha = 0.7;
        ctx.beginPath();
        ctx.arc(pos.x, pos.y, r + 9, 0, Math.PI * 2);
        ctx.stroke();
      }

      ctx.globalAlpha = wk.ghost ? 0.55 : 1;
      ctx.fillStyle = pal.panel;
      ctx.strokeStyle = color;
      ctx.lineWidth = isSel ? 2.6 : 2;
      ctx.beginPath();
      ctx.arc(pos.x, pos.y, r, 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();

      // Node glyph (honors bespoke cast persona sigil!)
      ctx.fillStyle = color;
      ctx.font = '700 12px -apple-system, BlinkMacSystemFont, sans-serif';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      const glyph = wk.ghost ? '◌' : st.tone === 'sage' ? '✓' : st.tone === 'coral' ? '!' : st.tone === 'gold' ? '✦' : st.tone === 'amber' ? '⌁' : (wk.sigil || '◈');
      ctx.fillText(glyph, pos.x, pos.y - 4);

      ctx.fillStyle = pal.text;
      ctx.font = '600 8.5px ui-monospace, SFMono-Regular, monospace';
      const name = String(wk.displayName || wk.role || 'agent');
      const roleTxt = fitCanvasText(ctx, (team ? name.replace(/^Specialist /, 'Spec ') : name).toUpperCase(), r * 1.85);
      ctx.fillText(roleTxt, pos.x, pos.y + 10);

      // Caption pill beneath node
      const caption = wk.ghost
        ? (team ? (viewData.conclaveSession.active ? 'pending' : 'no report') : 'ready')
        : wk.tool && st.active
          ? wk.tool
          : `${shortModel(wk.modelLabel || wk.providerId || 'Auto').slice(0, 16)}`;
      ctx.font = '500 10px -apple-system, BlinkMacSystemFont, sans-serif';
      const fitted = fitCanvasText(ctx, caption, Math.max(35, Math.min(120, 2 * Math.min(pos.x, w - pos.x) - 18)));
      const tw = ctx.measureText(fitted).width + 16;
      const pillX = pos.x - tw / 2;
      const pillY = pos.y + r + 8;
      ctx.fillStyle = pal.isLight ? 'rgba(255,255,255,0.9)' : 'rgba(18,19,22,0.88)';
      ctx.strokeStyle = pal.line;
      ctx.lineWidth = 1;
      drawRoundedRect(ctx, pillX, pillY, tw, 20, 10);
      ctx.fill();
      ctx.stroke();
      ctx.fillStyle = pal.text;
      ctx.fillText(fitted, pos.x, pillY + 10.5);

      // Rotating velocity arc + orbiting tool sparks for active workers
      if (st.active && !wk.ghost) {
        ctx.save();
        ctx.strokeStyle = color;
        ctx.lineWidth = 2.4;
        ctx.lineCap = 'round';
        ctx.globalAlpha = 0.92;
        const arcStart = animPhase * 2.8 + (wk.workerId?.length || 1);
        ctx.beginPath();
        ctx.arc(pos.x, pos.y, r + 5, arcStart, arcStart + Math.PI * 0.72);
        ctx.stroke();
        if (wk.status === 'tool') {
          for (let sp = 0; sp < 3; sp++) {
            const sa = -animPhase * 3.4 + (sp * Math.PI * 2) / 3;
            ctx.fillStyle = pal.amber;
            ctx.beginPath();
            ctx.arc(pos.x + Math.cos(sa) * (r + 9), pos.y + Math.sin(sa) * (r + 9), 2.3, 0, Math.PI * 2);
            ctx.fill();
          }
        }
        ctx.restore();
      }

      // Golden ★ MVP crown OR live elapsed stopwatch pill above node
      if (!wk.ghost && wk.isMvp) {
        ctx.fillStyle = 'rgba(251, 191, 36, 0.18)';
        ctx.strokeStyle = pal.gold;
        ctx.lineWidth = 1.2;
        drawRoundedRect(ctx, pos.x - 24, pos.y - r - 23, 48, 16, 8);
        ctx.fill();
        ctx.stroke();
        ctx.fillStyle = pal.gold;
        ctx.font = '700 8.5px ui-monospace, SFMono-Regular, monospace';
        ctx.fillText('★ MVP', pos.x, pos.y - r - 14.5);
      } else if (!wk.ghost && wk.durationMs > 0) {
        const tLabel = fmtMs(wk.durationMs);
        ctx.font = '600 8.5px ui-monospace, SFMono-Regular, monospace';
        const etw = Math.max(34, ctx.measureText(tLabel).width + 10);
        ctx.fillStyle = pal.isLight ? 'rgba(255,255,255,0.92)' : 'rgba(18,19,22,0.88)';
        ctx.strokeStyle = st.active ? color : pal.line;
        ctx.lineWidth = 1;
        drawRoundedRect(ctx, pos.x - etw / 2, pos.y - r - 22, etw, 15, 7);
        ctx.fill();
        ctx.stroke();
        ctx.fillStyle = st.active ? color : pal.muted;
        ctx.fillText(tLabel, pos.x, pos.y - r - 14);
      }

      // File territory chip if present
      if (!wk.ghost && wk.files?.length) {
        const fLabel = wk.files[0].split('/').pop() + (wk.files.length > 1 ? ` +${wk.files.length - 1}` : '');
        ctx.fillStyle = pal.muted;
        ctx.font = '500 9px ui-monospace, SFMono-Regular, monospace';
        ctx.fillText(fLabel.slice(0, 22), pos.x, pillY + 29);
      }
      ctx.restore();
    });
  }

  function drawDiffRace(ctx, w, h, pal, race) {
    const { currentTaskId, data, selectedWorkerId, hoveredWorkerId, animPhase, blindMode, blindRevealedRaces, stageHitTargets, timelineHitTargets } = env.getCtx();
    const cands = race.candidates || [];
    const leftX = 28;
    const rightPad = 28;
    const trackW = Math.max(140, w - leftX - rightPad);
    ctx.save();
    ctx.fillStyle = pal.muted;
    ctx.font = '600 10px ui-monospace, SFMono-Regular, monospace';
    ctx.textAlign = 'left';
    ctx.fillText(`CODE DIFF RACE · ${String(race.repository || 'worktree').toUpperCase()} (${race.branch || 'branch'})`, leftX, 26);
    ctx.restore();

    const visible = cands.slice(0, 4);
    const maxLines = Math.max(1, ...visible.map(c => (c.additions || 0) + (c.deletions || 0)));
    const laneStep = Math.min(112, Math.max(76, (h - 150) / Math.max(1, visible.length)));
    const totalBlockH = laneStep * visible.length;
    const startY = Math.max(64, (h - 90 - totalBlockH) / 2 + 24);

    visible.forEach((c, idx) => {
      const ly = startY + idx * laneStep;
      const done = c.status === 'ready' || c.status === 'applied';
      const failed = c.status === 'failed';
      const isApplied = c.status === 'applied';
      const totalChg = (c.additions || 0) + (c.deletions || 0);
      ctx.save();
      // Subtle lane card backdrop
      ctx.fillStyle = pal.isLight ? 'rgba(255,255,255,0.68)' : 'rgba(255,255,255,0.025)';
      ctx.strokeStyle = isApplied ? pal.gold : pal.line;
      ctx.lineWidth = isApplied ? 1.5 : 1;
      drawRoundedRect(ctx, leftX - 10, ly - 32, trackW + 20, 74, 12);
      ctx.fill();
      ctx.stroke();

      ctx.fillStyle = pal.text;
      ctx.font = '600 12px -apple-system, BlinkMacSystemFont, sans-serif';
      ctx.textAlign = 'left';
      const statTxt = done ? `+${c.additions} / -${c.deletions} · ${fmtMs(c.elapsedMs)}` : failed ? 'FAILED' : 'GENERATING PATCH…';
      const badge = c.syntax?.issue ? ' · SYNTAX ERROR' : isApplied ? ' · APPLIED' : '';
      ctx.fillStyle = c.syntax?.issue ? pal.coral : pal.text;
      ctx.fillText(`${c.slot} · ${shortModel(c.label)}${badge}`, leftX, ly - 14, Math.max(60, trackW - ctx.measureText(statTxt).width - 12));

      ctx.fillStyle = isApplied ? pal.gold : pal.muted;
      ctx.font = '600 11px ui-monospace, SFMono-Regular, monospace';
      ctx.textAlign = 'right';
      ctx.fillText(statTxt, leftX + trackW, ly - 14);

      // Track rail
      ctx.fillStyle = pal.isLight ? 'rgba(24,25,27,0.08)' : 'rgba(255,255,255,0.08)';
      drawRoundedRect(ctx, leftX, ly - 2, trackW, 14, 7);
      ctx.fill();

      if (done && totalChg > 0) {
        // Proportional stacked emerald (+additions) + coral (-deletions) bar!
        const footprintW = Math.max(48, trackW * (0.35 + 0.65 * (totalChg / maxLines)));
        const addW = Math.max(c.additions ? 10 : 0, footprintW * (c.additions / totalChg));
        const delW = Math.max(c.deletions ? 8 : 0, footprintW - addW);
        ctx.fillStyle = isApplied ? pal.gold : pal.sage;
        drawRoundedRect(ctx, leftX, ly - 2, addW, 14, delW > 0 ? [7, 0, 0, 7] : 7);
        ctx.fill();
        if (delW > 0) {
          ctx.fillStyle = pal.coral;
          drawRoundedRect(ctx, leftX + addW, ly - 2, delW, 14, [0, 7, 7, 0]);
          ctx.fill();
        }
      } else {
        const sweep = (animPhase * 0.28 + idx * 0.19) % 1;
        const prog = failed ? 0.35 : (0.18 + 0.72 * sweep);
        ctx.fillStyle = failed ? pal.coral : pal.violet;
        drawRoundedRect(ctx, leftX, ly - 2, Math.max(18, trackW * prog), 14, 7);
        ctx.fill();
      }

      if (c.files?.length) {
        ctx.fillStyle = pal.muted;
        ctx.font = '500 9.5px ui-monospace, SFMono-Regular, monospace';
        ctx.textAlign = 'left';
        ctx.fillText(`Files: ${c.files.slice(0, 3).map(f => f.split('/').pop()).join(' · ')}`, leftX, ly + 26, trackW);
      }
      ctx.restore();
    });
  }

  function drawArenaRace(ctx, w, h, pal, arena) {
    const { currentTaskId, data, selectedWorkerId, hoveredWorkerId, animPhase, blindMode, blindRevealedRaces, stageHitTargets, timelineHitTargets } = env.getCtx();
    const contenders = (arena.contenders || []).slice(0, 4);
    const n = Math.max(2, contenders.length);
    const rKey = raceStateKey(currentTaskId, arena.raceId);
    const hideNames = blindMode && !blindRevealedRaces.has(rKey);
    const leftX = 26;
    const judgeX = w - 80;
    const trackW = Math.max(130, judgeX - leftX - 46);
    const laneColors = [pal.violet, pal.blue, '#2dd4bf', '#f472b6'];
    const cardH = 96;
    const gap = 12;
    const totalH = n * cardH + (n - 1) * gap;
    const topStart = 46;
    const centerY = topStart + totalH / 2;

    const accessible = contenders.map(c => `${hideNames ? `Contender ${c.slot}` : `${c.slot}: ${c.label}`}, ${c.status}${c.grade ? `, score ${c.grade.total} of 15` : ''}`).join('; ');
    document.getElementById('conclave-canvas')?.setAttribute?.('aria-label', `Conclave race. ${accessible}. ${arena.note || ''} Full details are also available in Cards.`);

    // Header title inside stage
    ctx.save();
    ctx.fillStyle = pal.muted;
    ctx.font = '600 10px ui-monospace, SFMono-Regular, monospace';
    ctx.textAlign = 'left';
    ctx.fillText(`Smart Router ${n}-WAY CONCLAVE RACE`, leftX, 24);
    ctx.restore();

    contenders.forEach((c, idx) => {
      const cardTop = topStart + idx * (cardH + gap);
      const ly = cardTop + 48;
      const done = c.status === 'completed';
      const failed = c.status === 'declined' || c.status === 'failed';
      const gradeRevealed = c._replayGradeRevealed !== undefined ? c._replayGradeRevealed : Boolean(c.grade);
      const arenaSweep = (animPhase * 0.26 + idx * 0.21) % 1;
      const prog = typeof c._replayProg === 'number'
        ? c._replayProg
        : done ? 1 : failed ? 0.45 : (0.18 + 0.72 * arenaSweep);
      const color = c.isWinner ? pal.gold : done ? pal.sage : failed ? pal.coral : (laneColors[idx] || pal.violet);

      ctx.save();
      // Subtle lane panel
      ctx.fillStyle = pal.isLight ? 'rgba(255,255,255,0.72)' : 'rgba(255,255,255,0.025)';
      ctx.strokeStyle = c.isWinner ? pal.gold : pal.line;
      ctx.lineWidth = c.isWinner ? 1.5 : 1;
      drawRoundedRect(ctx, leftX - 10, cardTop, trackW + 20, cardH, 11);
      ctx.fill();
      ctx.stroke();

      // Label above track
      ctx.fillStyle = pal.text;
      ctx.font = '600 12px -apple-system, BlinkMacSystemFont, sans-serif';
      ctx.textAlign = 'left';
      const displayLabel = hideNames ? `Contender ${c.slot}` : `${c.slot} · ${c.label}`;
      ctx.fillText(fitCanvasText(ctx, `${c.isWinner ? '♛ ' : ''}${displayLabel}`, trackW), leftX, cardTop + 20);

      // Duration / Score right-aligned
      ctx.fillStyle = c.isWinner ? pal.gold : pal.muted;
      ctx.font = '500 11px ui-monospace, SFMono-Regular, monospace';
      ctx.textAlign = 'right';
      const rightTxt = failed ? (c.status === 'declined' ? 'DECLINED' : 'FAILED') : (c.grade && gradeRevealed)
        ? `${c.grade.total}/15 · ${fmtMs(c.durationMs)}`
        : (done ? `READY · ${fmtMs(c.durationMs)}` : 'DRAFTING…');
      ctx.fillText(fitCanvasText(ctx, rightTxt, trackW), leftX + trackW, cardTop + 37);

      // Track rail
      ctx.fillStyle = pal.isLight ? 'rgba(24,25,27,0.08)' : 'rgba(255,255,255,0.08)';
      drawRoundedRect(ctx, leftX, ly - 2, trackW, 11, 5.5);
      ctx.fill();

      // Active velocity bar + glowing lead tip while streaming
      const barW = Math.max(16, trackW * prog);
      ctx.fillStyle = color;
      drawRoundedRect(ctx, leftX, ly - 2, barW, 11, 5.5);
      ctx.fill();
      if (!done && !failed) {
        ctx.fillStyle = '#ffffff';
        ctx.globalAlpha = 0.85;
        ctx.beginPath();
        ctx.arc(leftX + barW - 5, ly + 3.5, 2.8, 0, Math.PI * 2);
        ctx.fill();
        ctx.globalAlpha = 1;
      }

      // Converging smooth S-curve wire to Blind Judge
      ctx.strokeStyle = color;
      ctx.globalAlpha = c.isWinner ? 0.92 : 0.42;
      ctx.lineWidth = c.isWinner ? 2.2 : 1.4;
      const sx = leftX + trackW + 10;
      const wireY = cardTop + cardH / 2;
      ctx.beginPath();
      ctx.moveTo(sx, wireY);
      ctx.bezierCurveTo(sx + 24, wireY, judgeX - 46, centerY, judgeX - 30, centerY);
      ctx.stroke();

      if (c.grade && gradeRevealed) {
        ctx.globalAlpha = 1;
        const rubrics = [
          ['Fidelity', c.grade.fidelity],
          ['Complete', c.grade.completeness],
          ['Clarity', c.grade.clarity]
        ];
        const colW = Math.floor(trackW / 3);
        const rY = cardTop + 73;
        rubrics.forEach(([lbl, val], ri) => {
          const rx0 = leftX + ri * colW;
          ctx.fillStyle = pal.muted;
          ctx.font = '500 10px -apple-system, BlinkMacSystemFont, sans-serif';
          ctx.textAlign = 'left';
          ctx.fillText(fitCanvasText(ctx, lbl, colW - 6), rx0, rY);
          ctx.fillText(fitCanvasText(ctx, `${val}/5`, colW - 6), rx0, rY + 12);
          ctx.fillStyle = pal.isLight ? 'rgba(24,25,27,0.1)' : 'rgba(255,255,255,0.1)';
          drawRoundedRect(ctx, rx0, rY + 16, colW - 14, 3.5, 2);
          ctx.fill();
          ctx.fillStyle = color;
          drawRoundedRect(ctx, rx0, rY + 16, ((colW - 14) * Math.max(0, Math.min(5, val))) / 5, 3.5, 2);
          ctx.fill();
        });
      } else {
        ctx.globalAlpha = 1;
        ctx.fillStyle = pal.muted;
        ctx.font = '500 9px ui-monospace, SFMono-Regular, monospace';
        ctx.textAlign = 'left';
        ctx.fillText(fitCanvasText(ctx, failed ? 'No draft submitted.' : done ? 'Awaiting rubric scores…' : 'Draft in progress…', trackW), leftX, ly + 27);
      }
      ctx.restore();
    });

    // Blind Judge Diamond Node with gentle halo
    const jy = centerY;
    ctx.save();
    const jHalo = ctx.createRadialGradient(judgeX, jy, 6, judgeX, jy, 50);
    jHalo.addColorStop(0, arena.winnerId ? 'rgba(251, 191, 36, 0.28)' : 'rgba(245, 158, 11, 0.22)');
    jHalo.addColorStop(1, 'rgba(0,0,0,0)');
    ctx.fillStyle = jHalo;
    ctx.beginPath();
    ctx.arc(judgeX, jy, 50, 0, Math.PI * 2);
    ctx.fill();

    ctx.translate(judgeX, jy);
    ctx.rotate(Math.PI / 4);
    ctx.fillStyle = pal.panel;
    ctx.strokeStyle = arena.winnerId ? pal.gold : pal.amber;
    ctx.lineWidth = 2.4;
    drawRoundedRect(ctx, -25, -25, 50, 50, 9);
    ctx.fill();
    ctx.stroke();
    ctx.restore();

    ctx.save();
    ctx.fillStyle = arena.winnerId ? pal.gold : pal.amber;
    ctx.font = '700 13px ui-monospace, SFMono-Regular, monospace';
    ctx.textAlign = 'center';
    ctx.fillText(arena.winnerId ? '✦' : '◇', judgeX, jy - 3);
    ctx.fillStyle = pal.text;
    ctx.font = '600 9px ui-monospace, SFMono-Regular, monospace';
    ctx.fillText('JUDGE', judgeX, jy + 12);
    if (arena.judge?.label) {
      ctx.fillStyle = pal.muted;
      ctx.font = '500 9.5px -apple-system, BlinkMacSystemFont, sans-serif';
      ctx.fillText(fitCanvasText(ctx, hideNames ? 'Blind Judge' : arena.judge.label, 100), judgeX, jy + 46);
    }

    // Verdict / live phase banner neatly anchored below all lanes
    if (arena.note) {
      const bannerY = Math.min(h - 46, topStart + totalH + 26);
      const bannerX = Math.max(12, leftX - 10);
      const bannerW = Math.max(160, w - bannerX * 2);
      ctx.fillStyle = pal.isLight ? 'rgba(255,255,255,0.88)' : 'rgba(255,255,255,0.045)';
      ctx.strokeStyle = arena.winnerId ? pal.gold : pal.line;
      ctx.lineWidth = 1;
      drawRoundedRect(ctx, bannerX, bannerY - 14, bannerW, 28, 8);
      ctx.fill();
      ctx.stroke();
      ctx.fillStyle = arena.winnerId ? pal.gold : pal.text;
      ctx.font = '500 12px -apple-system, BlinkMacSystemFont, sans-serif';
      ctx.textAlign = 'center';
      ctx.fillText(fitCanvasText(ctx, arena.note, Math.max(120, bannerW - 20)), w / 2, bannerY + 1);
    }
    ctx.restore();
  }

  function drawTimeline() {
    const { currentTaskId, data, selectedWorkerId, hoveredWorkerId, animPhase, blindMode, blindRevealedRaces, stageHitTargets, timelineHitTargets } = env.getCtx();
    const canvas = document.getElementById('conclave-timeline-canvas');
    const emptyEl = document.getElementById('conclave-timeline-empty');
    const viewData = getEffectiveData();
    const workers = viewData?.workers || [];
    if (emptyEl) emptyEl.classList.toggle('hidden', workers.length > 0);
    if (canvas) canvas.classList.toggle('hidden', workers.length === 0);
    if (!workers.length) return;
    const prep = prepCanvas(canvas, 28 + workers.length * 42 + 16);
    if (!prep) return;
    const { ctx, w, h } = prep;
    const pal = themePalette();
    timelineHitTargets.length = 0;
    ctx.clearRect(0, 0, w, h);

    const times = resolveWorkerTimes(workers);
    const minT = Math.min(...times.map(t => t.s));
    const maxT = Math.max(...times.map(t => t.e), minT + 1000);
    const span = Math.max(1000, maxT - minT);

    const labelW = 116;
    const padR = 20;
    const barAreaW = Math.max(100, w - labelW - padR);
    const rowH = 42;
    const topPad = 28;

    // Time axis header
    ctx.fillStyle = pal.muted;
    ctx.font = '500 10px ui-monospace, SFMono-Regular, monospace';
    ctx.textAlign = 'left';
    ctx.fillText('0.0s', labelW, 16);
    ctx.textAlign = 'center';
    ctx.fillText(fmtMs(span / 2), labelW + barAreaW / 2, 16);
    ctx.textAlign = 'right';
    ctx.fillText(fmtMs(span), labelW + barAreaW, 16);

    times.forEach(({ wk, s, e }, idx) => {
      const y = topPad + idx * rowH;
      const st = statusInfo(wk.status);
      const x1 = labelW + ((s - minT) / span) * barAreaW;
      const fullBw = Math.max(24, ((e - s) / span) * barAreaW);
      const replayScale = typeof wk._replayFrac === 'number' ? Math.max(0.06, wk._replayFrac) : 1;
      const bw = Math.max(10, fullBw * replayScale);
      const color = wk.isMvp ? pal.gold : st.tone === 'sage' ? pal.sage : st.tone === 'amber' ? pal.amber : st.tone === 'gold' ? pal.gold : st.tone === 'coral' ? pal.coral : roleColor(wk.role);

      timelineHitTargets.push({ workerId: wk.workerId, x: 8, y, w: w - 16, h: rowH - 6 });

      // Row divider
      ctx.strokeStyle = pal.line;
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(8, y + rowH - 6);
      ctx.lineTo(w - 8, y + rowH - 6);
      ctx.stroke();

      // Label
      ctx.fillStyle = wk.isMvp ? pal.gold : pal.text;
      ctx.font = '600 11px -apple-system, BlinkMacSystemFont, sans-serif';
      ctx.textAlign = 'left';
      ctx.fillText(`${wk.isMvp ? '★ ' : ''}${String(wk.displayName || wk.role || 'worker').toUpperCase()}`, 12, y + 14);
      ctx.fillStyle = pal.muted;
      ctx.font = '500 9.5px ui-monospace, SFMono-Regular, monospace';
      ctx.fillText(shortModel(wk.modelLabel || wk.providerId || 'Auto').slice(0, 14), 12, y + 28);

      // Swimlane bar
      ctx.fillStyle = color;
      ctx.globalAlpha = wk.workerId === selectedWorkerId ? 0.98 : 0.78;
      drawRoundedRect(ctx, x1, y + 7, bw, 22, 6);
      ctx.fill();
      ctx.globalAlpha = 1;

      const barTxt = `${st.label} · ${fmtMs(wk.durationMs || (e - s))}`;
      if (bw > 74) {
        ctx.fillStyle = pal.isLight ? '#ffffff' : '#0c0d10';
        ctx.font = '700 10px ui-monospace, SFMono-Regular, monospace';
        ctx.textAlign = 'left';
        ctx.fillText(barTxt, x1 + 8, y + 21);
      } else {
        ctx.fillStyle = pal.muted;
        ctx.font = '600 10px ui-monospace, SFMono-Regular, monospace';
        ctx.textAlign = 'left';
        ctx.fillText(barTxt, x1 + bw + 8, y + 21);
      }
    });

    // Vertical playhead line during Time-Travel Replay
    if (typeof viewData?._replayCursorFrac === 'number' && viewData._replayCursorFrac < 1) {
      const px = labelW + viewData._replayCursorFrac * barAreaW;
      ctx.save();
      ctx.strokeStyle = pal.gold;
      ctx.lineWidth = 1.8;
      ctx.setLineDash([4, 3]);
      ctx.beginPath();
      ctx.moveTo(px, topPad - 6);
      ctx.lineTo(px, Math.min(h - 6, topPad + times.length * rowH));
      ctx.stroke();
      ctx.restore();
    }
  }

    return { prepCanvas, drawRoundedRect, drawStage, drawDiffRace, drawArenaRace, drawTimeline };
  }

  window.__G0DConclaveStage = {
    ROLE_COLORS,
    ROLE_COLORS_LIGHT,
    roleColorForTheme,
    hasActiveStageMotion,
    fitCanvasText,
    CONCLAVE_MODES,
    LONG_FORM_TEMPLATES,
    DEFAULT_STARTER_AGENTS,
    STATUS_META,
    themePalette,
    motionReduced,
    buildDemoState,
    drawRadarChart,
    createStageDrawers,
  };
})();
