import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

function fixture(width = 360, height = 260, theme = 'dark') {
  const calls = { text: [], rect: [], points: [] };
  const context = new Proxy({
    measureText(text) { return { width: String(text).length * 6 }; },
    createRadialGradient() { return { addColorStop() {} }; },
    fillText(text, x, y) { calls.text.push({ text: String(text), x, y, width: this.measureText(text).width, align: this.textAlign }); },
    roundRect(x, y, w, h) { calls.rect.push({ x, y, w, h }); },
    moveTo(x, y) { calls.points.push({ x, y }); },
    lineTo(x, y) { calls.points.push({ x, y }); },
  }, { get(target, key) { return key in target ? target[key] : () => {}; } });
  const canvas = { width: 0, height: 0, getBoundingClientRect: () => ({ width, height }),
    getContext: () => context, classList: { toggle() {} }, setAttribute(name, value) { this[name] = value; } };
  const sandbox = { window: { devicePixelRatio: 1, matchMedia: () => ({ matches: false }) },
    document: { documentElement: { dataset: { theme } }, getElementById: () => canvas },
    getComputedStyle: () => ({ getPropertyValue: () => '' }) };
  vm.runInNewContext(fs.readFileSync(new URL('../public/conclave-stage.js', import.meta.url), 'utf8'), sandbox);
  const api = sandbox.window.__G0DConclaveStage;
  const state = { data: null, stageHitTargets: [], timelineHitTargets: [], blindRevealedRaces: new Set(), animPhase: 0 };
  const drawers = api.createStageDrawers({ getCtx: () => state, getEffectiveData: () => state.data,
    fmtMs: n => n + 'ms', shortModel: s => s, roleColor: api.roleColorForTheme,
    statusInfo: status => api.STATUS_META[status] || api.STATUS_META.queued,
    raceStateKey: (task, race) => task + ':' + race,
    resolveWorkerTimes: workers => workers.map((wk, i) => ({ wk, s: i * 100, e: 2000 + i * 100 })) });
  return { api, state, drawers, canvas, calls };
}

for (const height of [220, 260, 400]) test(`Timeline retains all nine workers in a ${height}px pane`, () => {
  const f = fixture(360, height);
  f.state.data = { workers: Array.from({ length: 9 }, (_, i) => ({ workerId: 'worker-' + i, role: 'builder', status: 'completed', durationMs: 1000 })) };
  f.drawers.drawTimeline();
  assert.equal(f.state.timelineHitTargets.length, 9);
  assert.ok(f.canvas.height >= 28 + 9 * 42);
  assert.ok(f.calls.text.every(label => label.y <= f.canvas.height));
});

test('Switching from a large team to a small team releases unused canvas height', () => {
  const f = fixture();
  f.state.data = { workers: Array.from({ length: 9 }, (_, i) => ({ workerId: 'w' + i, status: 'completed' })) };
  f.drawers.drawTimeline(); const tall = f.canvas.height;
  f.state.data.workers = f.state.data.workers.slice(0, 2);
  f.drawers.drawTimeline();
  assert.ok(f.canvas.height < tall);
  assert.equal(f.state.timelineHitTargets.length, 2);
});

test('Short stage keeps elapsed labels inside its scrollable canvas', () => {
  const f = fixture(); f.state.data = f.api.buildDemoState(1); f.drawers.drawStage();
  assert.ok(f.calls.text.every(label => label.y >= 0 && label.y <= f.canvas.height));
  assert.equal(f.state.stageHitTargets.length, 3);
});

test('Large worker teams use separated grid nodes without dropping workers', () => {
  const f = fixture();
  f.state.data = { mode: 'swarm', workers: Array.from({ length: 9 }, (_, i) => ({ workerId: 'worker-' + i, role: 'builder', status: 'completed' })) };
  f.drawers.drawStage();
  assert.equal(f.state.stageHitTargets.length, 9);
  for (const a of f.state.stageHitTargets) for (const b of f.state.stageHitTargets) {
    if (a !== b) assert.ok(Math.hypot(a.x - b.x, a.y - b.y) > a.r + b.r + 30);
  }
  assert.ok(f.calls.text.every(label => label.y >= 0 && label.y <= f.canvas.height));
});

test('Four-way race keeps its fourth contender on the canvas', () => {
  const f = fixture(); f.state.data = f.api.buildDemoState(5);
  f.state.data.arena.contenders.push({ ...f.state.data.arena.contenders[2], slot: 'D', label: 'Fourth model' });
  f.drawers.drawStage();
  assert.ok(f.calls.text.some(label => label.text.includes('Fourth model')));
  assert.ok(f.calls.text.every(label => label.y >= 0 && label.y <= f.canvas.height));
});

test('Narrow race separates model names from scores and bounds labels while preserving full accessible text', () => {
  const f = fixture(365, 260), name = 'Fourth provider with an extremely long model name '.repeat(3);
  f.state.data = f.api.buildDemoState(5);
  f.state.data.arena.contenders.push({ ...f.state.data.arena.contenders[2], slot: 'D', label: name });
  f.state.data.arena.note = 'A long verdict explaining tradeoffs. '.repeat(20);
  f.drawers.drawStage();
  const model = f.calls.text.find(label => label.text.startsWith('D ·'));
  assert.ok(model.text.endsWith('…'));
  const trackWidth = 365 - 80 - 26 - 46;
  assert.ok(model.width <= trackWidth);
  const score = f.calls.text.find(label => label.y === model.y + 17 && label.align === 'right');
  assert.ok(score && score.width <= trackWidth);
  assert.ok(f.canvas['aria-label'].includes(name));
  assert.ok(f.canvas['aria-label'].includes(f.state.data.arena.note));
  const verdict = f.calls.text.find(label => label.text.startsWith('A long verdict'));
  assert.ok(verdict.text.endsWith('…'));
  assert.ok(verdict.width <= 365 - 52);
  assert.ok(f.calls.text.every(label => label.y <= f.canvas.height));
});

test('Failed and declined races display their terminal status', () => {
  const f = fixture(); f.state.data = f.api.buildDemoState(5);
  f.state.data.arena.contenders = [{ slot: 'A', label: 'One', status: 'failed' }, { slot: 'B', label: 'Two', status: 'declined' }];
  f.drawers.drawStage();
  const labels = f.calls.text.map(label => label.text);
  assert.ok(labels.includes('FAILED') && labels.includes('DECLINED'));
  assert.ok(!labels.some(label => /DRAFTING|Streaming independent/.test(label)));
  assert.equal(f.api.STATUS_META.completed.label, 'Completed');
});

test('Radar zeros stay at zero; missing or invalid axes are explicitly unknown', () => {
  const zero = fixture();
  zero.api.drawRadarChart(zero.canvas, { overall: 0, radar: { swe: 0, ui: 0, math: 0, sec: 0, prose: 0, agency: 0 } });
  assert.ok(zero.calls.points.slice(-6).every(point => point.x === 98 && point.y === 88));
  for (const radar of [{}, { swe: NaN }, { swe: Infinity }]) {
    const missing = fixture(); missing.api.drawRadarChart(missing.canvas, { overall: 0, radar });
    assert.ok(missing.calls.text.some(label => label.text === 'Incomplete data'));
    assert.ok(missing.calls.text.some(label => label.text.includes('N/A')));
    assert.equal(missing.calls.points.length, 30, 'Only three grid rings and six spokes, no invented data polygon');
  }
});

test('Every light-theme role text color meets 4.5:1 on its white node background', () => {
  const f = fixture(360, 260, 'light');
  const luminance = hex => {
    const rgb = hex.match(/\w\w/g).map(channel => parseInt(channel, 16) / 255).map(value => value <= .04045 ? value / 12.92 : ((value + .055) / 1.055) ** 2.4);
    return rgb[0] * .2126 + rgb[1] * .7152 + rgb[2] * .0722;
  };
  for (const role of Object.keys(f.api.ROLE_COLORS)) {
    assert.ok(1.05 / (luminance(f.api.roleColorForTheme(role)) + .05) >= 4.5, role);
  }
});

test('Only active work requests ambient stage animation', () => {
  const f = fixture(), active = f.api.hasActiveStageMotion;
  for (const data of [null, {}, { workers: [] }, { workers: [{ status: 'completed' }] }, { workers: [{ status: 'failed' }] }, { arena: { status: 'completed' } }]) assert.equal(active(data), false);
  for (const data of [{ workers: [{ status: 'streaming' }] }, { workers: [{ status: 'recovering' }] }, { arena: { status: 'grading' } }, { worktreeRace: { candidates: [{ status: 'generating' }] } }]) assert.equal(active(data), true);
});

test('Keyboard worker controls include all workers in Stage and Timeline and preserve focus on refresh', () => {
  const source = fs.readFileSync(new URL('../public/conclave.js', import.meta.url), 'utf8');
  const body = source.slice(source.indexOf('  function renderLiveTicker()'), source.indexOf('  function renderDiffActionsBar()'));
  for (const lens of ['stage', 'timeline']) {
    let restored = null;
    const elements = Object.fromEntries(['conclave-live-ticker', 'conclave-timeline-workers'].map(id => [id, {
      dataset: {}, classList: { toggle() {} }, contains: () => true,
      querySelectorAll: () => [{ dataset: { tickerSelect: 'w8' }, focus: () => { restored = 'w8'; } }],
    }]));
    const sandbox = { activeLens: lens, forceShowLaunchpad: false, selectedWorkerId: 'w8',
      getEffectiveData: () => ({ mode: 'swarm', workers: Array.from({ length: 9 }, (_, i) => ({ workerId: 'w' + i, role: 'builder', status: 'completed' })) }),
      statusInfo: () => ({ label: 'Completed', tone: 'sage' }), esc: value => String(value ?? ''), fmtMs: () => '0ms',
      document: { getElementById: id => elements[id], activeElement: { dataset: { tickerSelect: 'w8' } } } };
    vm.runInNewContext(body + '\nrenderLiveTicker();', sandbox);
    const html = elements[lens === 'stage' ? 'conclave-live-ticker' : 'conclave-timeline-workers'].innerHTML;
    assert.equal((html.match(/<button /g) || []).length, 9);
    assert.match(html, /data-ticker-select="w8" aria-pressed="true"/);
    assert.equal(restored, 'w8');
  }
});

test('Roster text preserves zero, marks missing scores N/A and suppresses contradictory grades', () => {
  const source = fs.readFileSync(new URL('../public/conclave.js', import.meta.url), 'utf8');
  const helpers = source.slice(source.indexOf('  const scoreText ='), source.indexOf('  const fmtTokens ='));
  const render = source.slice(source.indexOf('  function renderRosterView()'), source.indexOf('  async function crownContender('));
  const pane = { querySelectorAll: () => [] };
  const base = { slug: 'test', name: 'Fixture', primarySpecialty: 'swe_coding' };
  const sandbox = { document: { getElementById: id => id === 'conclave-view-roster' ? pane : null },
    rosterData: { harnesses: [{ id: 'fixture-harness', name: 'Fixture Harness', shortName: 'Fixture', status: 'external', stats: { overall: 91 } }], agents: [
      { ...base, slug: 'unknown', stats: { tier: 'A', radar: {} } },
      { ...base, slug: 'zero', stats: { overall: 0, tier: 'A', radar: { swe: 0, ui: 0, math: 0, sec: 0, prose: 0, agency: 0 } } },
      { ...base, slug: 'rated', stats: { overall: 88, tier: 'S', radar: {} } },
    ] }, builderDraft: null, builderStats: null, builderOpen: false, formationFormOpen: false,
    selectedSquad: new Set(), esc: value => String(value ?? ''), cleanSigil: (s, f = '◈') => s || f, drawRadarChart() {} };
  vm.runInNewContext(helpers + render + '\nrenderRosterView();', sandbox);
  assert.match(pane.innerHTML, /id="conclave-score-provenance">Estimated model-fit scores from configured priors; not a measured harness comparison\. Local results may adjust agent scores\./);
  assert.match(pane.innerHTML, /data-roster-harness="fixture-harness" aria-describedby="conclave-score-provenance"/);
  assert.match(pane.innerHTML, /<small>Est\. OVR 91<\/small>/);
  const cards = pane.innerHTML.split('<article class="roster-card ').slice(1);
  assert.equal(cards.length, 3);
  assert.match(cards[0], /OVR N\/A<\/span>/);
  assert.equal((cards[0].match(/<strong>N\/A<\/strong>/g) || []).length, 6);
  assert.match(cards[1], /OVR 0<\/span>/);
  assert.equal((cards[1].match(/<strong>0<\/strong>/g) || []).length, 6);
  assert.doesNotMatch(cards[1], /OVR 0 · A/);
  assert.match(cards[2], /OVR 88 · S/);
});

test('Focused team fits a lead and two switchable workers in phone and desktop layouts', () => {
  for (const [width, available] of [[296, 180], [366, 405], [632, 654]]) {
    const f = fixture(width, available, width === 366 ? 'light' : 'dark');
    f.canvas.closest = () => true;
    f.canvas.parentElement = { clientHeight: available };
    f.canvas.offsetHeight = 124;
    const roles = ['lead', 'specialist-1', 'specialist-2'];
    f.state.data = {
      scopedRun: true, mode: 'swarm',
      conclaveSession: { workflowId: 'lead-team', specialists: roles.map(slug => ({ slug })) },
      workers: roles.map(role => ({ workerId: role, role, status: 'completed', modelLabel: 'Long Model Name With Versions' })),
    };
    f.drawers.drawStage();
    assert.equal(f.state.stageHitTargets.length, 3);
    for (const node of f.state.stageHitTargets) {
      assert.ok(node.x - node.r >= 0 && node.x + node.r <= width);
      assert.ok(node.y - node.r >= 0 && node.y + node.r <= f.canvas.height);
      for (const other of f.state.stageHitTargets) {
        if (other !== node) assert.ok(Math.abs(node.x - other.x) > node.r + other.r);
      }
    }
    assert.ok(f.calls.text.every(row => row.y >= 0 && row.y <= f.canvas.height));
  }
});
