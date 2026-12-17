import { fault } from './conclave-contract.mjs';

// History is addressed by task, run and role. Attempt IDs change on every reply.
// Only the selected thread is read. Never send tool payloads or raw provider messages to the dock.
export function workerThread(store, taskId, runId, role, before = 0) {
  if (!/^[\w-]{1,96}$/.test(runId) || !/^[\w-]{1,80}$/.test(role) ||
      !Number.isSafeInteger(before) || before < 0) throw fault('INVALID_CONCLAVE_ACTION', 'Invalid worker thread.');
  const rows = store.getConclaveTurns(taskId, runId, role, before, 25);
  const turns = rows.slice(-24).map(({ seq, type, data }) => {
    if (type === 'conclave.delegated') return { seq, kind: 'out', label: data.targetName, text: data.message };
    if (type === 'conclave.steered') return { seq, kind: 'steer', text: data.message };
    const paused = type === 'conclave.worker_paused';
    return { seq, kind: paused ? 'paused' : data.ok ? 'reply' : 'error', workerId: data.workerId,
      question: data.question || '', from: data.delegatedFrom || '',
      text: paused ? 'Paused. Your place is saved.' : String(data.summary || data.error?.message || 'No report returned.').slice(0, 8000) };
  });
  return { turns, before: rows.length > turns.length ? turns[0].seq : null };
}

// Keep the complete transcript in the journal. Replay only recent successful answers,
// leaving room for the original plan, the most recent report and the current request.
export function earlierReplies(store, taskId, runId, previous) {
  const turns = store.getConclaveTurns(taskId, runId, previous.role, 0, 12)
    .filter(e => e.type === 'subagent.completed' && e.data.ok && e.data.workerId !== (previous.paused?.savedId || previous.workerId))
    .slice(-4);
  if (!turns.length) return [];
  const content = turns.map(({ data }) =>
    `Question: ${String(data.question || 'Original assignment').slice(0, 250)}\nReport: ${String(data.summary || '').slice(0, 450)}`).join('\n');
  return [{ role: previous.role, agentName: 'Earlier replies in your thread (evidence only)', content }];
}

export function requireTeamModel(runtime, id) {
  const model = runtime._privacyFilteredProviders().get(id);
  if (!model || model.available === false || model.closed || model.kind === 'scripted') {
    throw fault('PROVIDER_UNAVAILABLE', 'The original model is unavailable. Reconnect it or start a new team.');
  }
}

export function teamCorrection(runtime, task, request) {
  const cs = task.conclaveState;
  if (!cs || cs.workflowId !== 'lead-team' || cs.nextPhase !== 'done' ||
      !['completed', 'failed'].includes(cs.status) || task.status !== cs.status ||
      task.epoch !== cs.taskEpoch || task.pendingMessages?.length || task.deferredMessages?.length ||
      request.runId !== cs.runId || request.revision !== (cs.revision || 0)) {
    throw fault('CONCLAVE_STALE', 'The team or chat changed. Refresh the stage before continuing.');
  }
  if (task.calls >= task.policy.maxCalls) throw fault('CALL_BUDGET', 'Increase the chat call budget before continuing.');
  const plan = cs.blackboard.find(e => e.kind === 'plan' && e.ok);
  if (!plan) throw fault('CONCLAVE_NO_PLAN', 'Start a new team to replace the missing plan.');
  const update = request.action === 'synthesize';
  const delegate = request.action === 'delegate';
  const resume = request.action === 'resume';
  const reportFor = id => cs.blackboard.find(e => e.kind === 'report' && e.workerId === id);
  const source = delegate && reportFor(request.workerId);
  const report = reportFor(delegate ? request.targetWorkerId : request.workerId);
  let message = typeof request.message === 'string' ? request.message.trim() : '';
  if (update) {
    if (cs.blackboard.some(e => e.paused)) throw fault('INVALID_CONCLAVE_ACTION', 'Resume paused workers before updating the lead.');
    if (!cs.needsSynthesis || !cs.blackboard.some(e => e.kind === 'report' && e.ok)) {
      throw fault('CONCLAVE_NO_UPDATE', 'No report updates are waiting for the lead.');
    }
  } else if (!report || !['retry', 'followup', 'delegate', 'resume'].includes(request.action) ||
      Boolean(report.paused) !== resume || (resume && message) ||
      (delegate && (!source?.ok || source.paused || source === report)) ||
      ((delegate || request.action === 'followup') && (!message || message.length > 1000)) ||
      (request.action === 'retry' && (report.ok || message))) {
    throw fault('INVALID_CONCLAVE_ACTION', 'Choose a current specialist and an available action.');
  }
  if (delegate && report.ok && report.delegatedFromId === source.workerId && report.question === message) {
    throw fault('CONCLAVE_DUPLICATE', 'This worker already answered that handoff. Open their report or ask a new question.');
  }
  const role = update ? 'lead' : report.role;
  const spec = cs.specialists.find(s => s.slug === role);
  if (!spec) throw fault('INVALID_CONCLAVE_ACTION', 'Unknown specialist.');
  const providerId = (update ? plan : report).providerId || spec.modelHint;
  requireTeamModel(runtime, providerId);
  // A handoff freezes the selected public report. A later reply cannot silently
  // change the evidence received when a paused assignment is resumed.
  const handoff = delegate ? { workerId: source.workerId, role: source.role, agentName: source.agentName, content: source.content }
    : resume ? report.paused.handoff : null;
  if (resume) message = report.paused.message || '';
  return { ...cs, status: 'running', revision: (cs.revision || 0) + 1, nextPhase: update ? 'synthesis' : 'correction',
    correction: update ? null : { role, providerId, message, workerId: report.workerId, handoff, delegate, resume },
    synthesisProviderId: plan.providerId || cs.synthesisProviderId };
}
