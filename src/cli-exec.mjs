// `godmode exec`: one task without a terminal, for scripts and CI.
// stdout carries only the answer (or one JSON event per line); progress goes to stderr.
import { promises as fs } from 'node:fs';
import { createConversationTask, createImportedTask, fileDiff } from './workspaces.mjs';
import { createGitPatch, repositoryPrefix, withExecutable } from './patch-export.mjs';
import { requireInitialFiles } from './source-changes.mjs';

export const EXEC_EXIT = Object.freeze({ ok: 0, failed: 1, usage: 2, needsOwner: 3, budget: 4 });
// The agent finished; only an owner's sign-off is outstanding.
const FINISHED = new Set(['UNREGISTERED_ACCEPTANCE', 'PLAN_READY']);
const MAX_DENIALS = 20;

/** @param {any} task */
export function execOutcome(task) {
  const code = task.blocker?.code || '';
  if (task.pendingApproval) return { outcome: 'needs_approval', exitCode: EXEC_EXIT.needsOwner };
  if (task.status === 'completed' || (task.status === 'waiting_input' && FINISHED.has(code))) return { outcome: 'finished', exitCode: EXEC_EXIT.ok };
  if (task.status === 'paused_budget') return { outcome: 'budget_reached', exitCode: EXEC_EXIT.budget };
  if (task.status === 'waiting_input' || task.pendingQuestion) return { outcome: 'needs_input', exitCode: EXEC_EXIT.needsOwner };
  return { outcome: 'failed', exitCode: EXEC_EXIT.failed };
}

/**
 * Approvals are never granted here: the run stops, or with onApproval "deny"
 * the request is refused and the agent carries on without it.
 */
export async function runExec({ runtime, providers, dataDir, prompt, sourcePath, providerIds, modelQuery = '', matchModel, policy, workflow, planMode = false, json = false, onApproval = 'stop', patchFile = '', stdout = process.stdout, stderr = process.stderr }) {
  const usage = message => { stderr.write(`godmode exec: ${message}\n`); return EXEC_EXIT.usage; };
  const objective = String(prompt || '').trim();
  if (!objective) return usage('give a prompt, or pipe one in.');
  if (!['stop', 'deny'].includes(onApproval)) return usage('--on-approval must be stop or deny.');
  const usable = [...providers.values()].filter(provider => provider.available !== false);
  let ids = providerIds?.length ? providerIds : usable.filter(provider => provider.kind !== 'scripted').map(provider => provider.id);
  if (modelQuery && !providerIds?.length) {
    const chosen = matchModel(modelQuery, usable);
    if (!chosen) return usage(`no available model matches "${modelQuery}".`);
    ids = [chosen, ...ids.filter(id => id !== chosen)];
  }
  if (!ids.length) return usage('no model is connected. Set an API key, or choose one with --providers.');
  const unknown = ids.find(id => !providers.has(id));
  if (unknown) return usage(`unknown model "${unknown}".`);

  const emit = (type, data = {}) => { if (json) stdout.write(JSON.stringify({ type, ...data }) + '\n'); };
  const note = text => { if (!json) stderr.write(text + '\n'); };
  const settings = { objective, providerIds: ids, policy, persona: workflow?.persona, planMode };
  let task;
  try {
    task = sourcePath
      ? await createImportedTask(runtime, dataDir, { ...settings, sourcePath, workspaceMode: 'copy', execution: workflow?.execution })
      : await createConversationTask(runtime, dataDir, settings);
  } catch (cause) { return usage(cause.message); }
  const id = task.id;
  emit('task.started', { taskId: id, workspace: task.workspace, provider: task.providerId });
  note(`Task ${id}\nWorkspace ${task.workspace}`);
  const stop = runtime.subscribeStream(id, delta => {
    if (delta.type === 'text' && delta.text) emit('message.delta', { text: delta.text });
    else if (delta.type === 'tool.start') {
      const target = String(delta.args?.path || delta.args?.command || delta.args?.query || '').slice(0, 300);
      emit('tool.started', { callId: delta.callId, name: delta.name, ...(target ? { target } : {}) });
      note(`  ${delta.name}${target ? ' ' + target : ''}`);
    } else if (delta.type === 'tool.completed') emit('tool.completed', { callId: delta.callId, name: delta.name, ok: Boolean(delta.ok) });
    else if (delta.type === 'hook.blocked') { emit('hook.blocked', { name: delta.tool, reason: delta.reason }); note(`  hook blocked ${delta.tool}: ${delta.reason}`); }
  });
  let denied = 0;
  try {
    task = await runtime.run(id);
    while (task.pendingApproval && onApproval === 'deny' && denied < MAX_DENIALS) {
      const { id: approvalId, argsHash, tool, target } = task.pendingApproval;
      denied++;
      emit('approval.denied', { name: tool, target });
      note(`  denied ${tool} ${target || ''}`);
      runtime.resolveApproval(id, { decision: 'deny', approvalId, argsHash, resume: false });
      runtime.resume(id);
      task = await runtime.run(id);
    }
  } finally { stop(); }

  const reply = runtime.getRecentEvents(id, 60).findLast(event => event.type === 'model.response' && !event.data?.superseded && event.data?.response?.text)?.data.response.text.trim() || '';
  let { outcome, exitCode } = execOutcome(task);
  let changedFiles = [], patchProblem = '';
  if (sourcePath) {
    // Compare with the imported files. The copy commits checkpoints, so "git diff" there is empty.
    changedFiles = fileDiff(requireInitialFiles(task), (await runtime.snapshotTask(id)).files);
    if (patchFile) {
      try { await fs.writeFile(patchFile, createGitPatch(await withExecutable(task.workspace, changedFiles), { prefix: await repositoryPrefix(sourcePath) })); }
      catch (cause) { patchProblem = `Could not write the patch: ${cause.message}`; }
    }
  } else if (patchFile) patchProblem = '--patch needs a project; none was given.';
  if (patchProblem && exitCode === EXEC_EXIT.ok) { outcome = 'patch_failed'; exitCode = EXEC_EXIT.failed; }
  const reason = patchProblem ? patchProblem : exitCode === EXEC_EXIT.ok ? '' : task.pendingApproval ? `Needs approval: ${task.pendingApproval.tool} ${task.pendingApproval.target || ''}`.trim() : task.blocker?.message || '';
  if (json) emit('result', {
    taskId: id, outcome, exitCode, text: reply, ...(reason ? { reason } : {}), workspace: task.workspace, calls: task.calls,
    estimatedCostUsd: task.spend?.usd || 0, unpricedCalls: task.spend?.unknownCalls || 0, ...(denied ? { approvalsDenied: denied } : {}), changedFiles: changedFiles.map(file => file.path), ...(patchFile && !patchProblem ? { patchFile } : {}),
  });
  else {
    if (reply) stdout.write(reply + '\n');
    if (reason) stderr.write(`godmode exec: ${reason}\n`);
  }
  return exitCode;
}

/** Read a piped prompt, bounded like any other owner message. */
export async function readPrompt(stream = process.stdin, limit = 200_000) {
  let text = '';
  stream.setEncoding?.('utf8');
  for await (const chunk of stream) { text += chunk; if (text.length > limit) throw new Error('The piped prompt is too long.'); }
  return text;
}
