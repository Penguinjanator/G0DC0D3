// A shared view/control boundary over the existing workflow managers. No second
// scheduler or persisted run store: each manager keeps its own execution rules.
const error = (message, status = 400) => Object.assign(new Error(message), { status, code: 'LOOP_CONTROL' });

export function listLoopRuns({ autopilots = [], dreams = [], schedules = [], northstar = [] }) {
  return [
    ...autopilots.map(item => {
      const ap = item.autopilot;
      return {
        kind: 'autopilot', id: item.taskId, taskId: item.taskId, title: item.title,
        status: ap.status, active: Boolean(ap.active), updatedAt: ap.lastTurnAt || ap.startedAt,
        detail: ap.steeringNote || ap.lastVerdict || ap.milestone || 'Continue this chat',
        reason: ap.stopReason, driver: ap.useTwin ? 'Overseer Twin' : 'Goal prompter',
        expiresAt: ap.active ? ap.expiresAt : null, remainingMs: ap.remainingMs,
        progress: `${ap.turnsCompleted || 0} / ${ap.maxTurns} turns`,
        actions: ap.active ? ['pause', 'stop', 'steer'] : ap.status === 'paused' ? ['resume', 'stop', 'steer'] : [],
      };
    }),
    ...dreams.map(d => ({
      kind: 'dream', id: d.id, taskId: d.lastTaskId, title: d.title || d.goal,
      status: d.status, active: d.status === 'running', updatedAt: d.updatedAt,
      detail: d.goal, reason: d.pauseReason, driver: 'Dream',
      progress: `${d.cycles?.length || 0} / ${d.maxCycles} cycles · ${d.maxHours}h limit`,
      budget: d.localOnly ? 'Local inference · $0' : `$${Number(d.spentUsd || 0).toFixed(2)} / $${Number(d.maxBudgetUsd || 0).toFixed(2)} estimated`,
      actions: d.status === 'running' ? ['pause', 'steer'] : ['paused', 'ready'].includes(d.status) ? ['resume', 'steer'] : [],
    })),
    ...schedules.map(j => ({
      kind: 'schedule', id: j.id, taskId: j.lastTaskId, title: j.name,
      status: j.running ? (j.enabled ? 'running' : 'settling') : j.enabled ? 'scheduled' : 'paused',
      active: Boolean(j.running), enabled: j.enabled, updatedAt: j.updatedAt,
      detail: j.humanSchedule || j.expression || j.runAt, driver: 'Schedule',
      progress: `${j.runCount || 0} runs${j.nextRunAt ? ` · Next: ${j.nextRunAt}` : ''}`,
      actions: j.enabled || j.running ? ['pause'] : ['resume'],
    })),
    ...northstar.map(r => ({
      kind: 'northstar', id: r.id, title: r.name || r.goal || r.id,
      status: r.status, active: r.status === 'running', updatedAt: r.updatedAt,
      detail: r.goal, reason: r.pauseReason, driver: 'North Star',
      progress: `${r.iterations || 0} / ${r.maxIterations} iterations · ${r.maxHours}h limit${r.bestScore != null ? ` · Best: ${r.bestScore}` : ''}`,
      actions: r.status === 'running' ? ['pause', 'steer'] : ['paused', 'idle', 'failed'].includes(r.status) ? ['resume', 'steer'] : [],
    })),
  ].sort((a, b) => Number(b.active) - Number(a.active)
    || String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')));
}

export async function controlLoop({ runtime, autopilot, dreams, northStar }, kind, id, action, body = {}) {
  if (!['pause', 'resume', 'stop', 'steer'].includes(action)) throw error('Unknown loop action.');
  const reason = 'Paused from Loops';
  if (kind === 'autopilot') {
    if (action === 'pause') return autopilot.pause(id, reason);
    if (action === 'resume') return autopilot.resume(id);
    if (action === 'steer') return autopilot.steer(id, body.note);
    // End the loop and interrupt its current turn, keeping the chat available.
    autopilot.pause(id, 'Stopped from Loops');
    return autopilot.stop(id, { reason: 'Stopped from Loops' });
  }
  if (kind === 'dream') {
    if (action === 'pause') return dreams.pauseDream(id, reason);
    if (action === 'resume') return dreams.resumeDream(id);
    if (action === 'steer') return dreams.steerDream(id, body.note);
  }
  if (kind === 'northstar') {
    if (action === 'pause') return northStar.pauseRun(id, reason);
    if (action === 'resume') return northStar.resumeRun(id);
    if (action === 'steer') return northStar.steerRun(id, body.note);
  }
  if (kind === 'schedule') {
    if (action === 'pause') return runtime.pauseScheduledJob(id);
    if (action === 'resume') return runtime.updateScheduledJob(id, { enabled: true });
  }
  throw error('This workflow does not support that control.');
}

export async function pauseAllLoops(services) {
  const { runtime, autopilot, dreams, northStar } = services;
  const targets = [
    ...(autopilot?.listTasks() || []).filter(t => t.autopilot.active).map(t => ['autopilot', t.taskId]),
    ...runtime.listScheduledJobs().filter(j => j.enabled || j.running).map(j => ['schedule', j.id]),
    ...dreams.listDreams().filter(d => d.status === 'running').map(d => ['dream', d.id]),
    ...northStar.listRuns().filter(r => r.status === 'running').map(r => ['northstar', r.id]),
  ];
  // Start every pause before awaiting slow subprocess teardown. A failed adapter
  // must not prevent the others from being stopped or be reported as success.
  const results = await Promise.allSettled(targets.map(([kind, id]) => controlLoop(services, kind, id, 'pause')));
  const paused = [], errors = [];
  results.forEach((result, i) => {
    const [kind, id] = targets[i];
    if (result.status === 'fulfilled') paused.push({ kind, id });
    else errors.push({ kind, id, message: result.reason?.message || 'Pause failed' });
  });
  return { paused, errors };
}
