/* G0DC0D3 Task Actions, Checkpoints, Usage Strip & Slash Commands (split from public/app.js) */
async function loadSkills(taskId = selectedId) {
  const version = ++skillsFetchVersion;
  try {
    const query = taskId ? `?taskId=${encodeURIComponent(taskId)}` : '';
    const res = await api(`/api/skills${query}`);
    if (version !== skillsFetchVersion) return state.skills;
    state.skills = Array.isArray(res.skills) ? res.skills : [];
    return state.skills;
  } catch {
    return state.skills;
  }
}

async function forkTaskAction(task, options = {}) {
  if (!task || stripActionBusy || checkpointRestoreBusy) return null;
  stripActionBusy = true;
  renderTaskMetaStrip(task);
  renderCheckpoints(task);
  try {
    const payload = {};
    if (options.title) payload.title = options.title;
    if (options.fromHash) payload.fromHash = options.fromHash;
    if (Number.isInteger(options.upToSeq) && options.upToSeq > 0) payload.upToSeq = options.upToSeq;
    const res = await api(`/api/tasks/${encodeURIComponent(task.id)}/fork`, {
      method: 'POST',
      body: JSON.stringify(payload),
    });
    const forked = res.task;
    if (forked) {
      state.tasks.unshift(forked);
      await selectTask(forked.id);
      toast(options.fromHash
        ? `Forked from ${options.fromHash.slice(0, 7)}: ${forked.title || 'New branch'}`
        : `Forked conversation: ${forked.title || 'New branch'}`);
      await refresh();
      return forked;
    }
    return null;
  } catch (error) {
    composerErrors.set(task.id, error.message);
    toast(error.message);
    renderComposer();
    return null;
  } finally {
    stripActionBusy = false;
    if (selectedData?.task) {
      renderTaskMetaStrip(selectedData.task);
      renderCheckpoints(selectedData.task);
    }
  }
}

let confirmResolver = null;
function confirmModal({ title = 'Confirm', message = '', confirmLabel = 'Confirm', danger = false } = {}) {
  const dlg = $('#confirm-dialog');
  if (!dlg) return Promise.resolve(true);
  if (confirmResolver) confirmResolver(false);
  if (dlg.open) dlg.close();
  setText('#confirm-title', title);
  setText('#confirm-message', message);
  const accept = $('#confirm-accept');
  const cancel = $('#confirm-cancel');
  if (accept) {
    accept.textContent = confirmLabel;
    accept.classList.toggle('button-danger', Boolean(danger));
    accept.classList.toggle('button-primary', !danger);
  }
  return new Promise(resolve => {
    const finish = ok => {
      if (confirmResolver !== finish) return;
      confirmResolver = null;
      if (accept) accept.onclick = null;
      if (cancel) cancel.onclick = null;
      dlg.onclose = null;
      if (dlg.open) dlg.close();
      lastDialogCloseAt = Date.now();
      resolve(ok);
    };
    confirmResolver = finish;
    if (accept) accept.onclick = () => finish(true);
    if (cancel) cancel.onclick = () => finish(false);
    // HTMLDialogElement.close() queues 'close' asynchronously. When two confirmModal()
    // prompts run back-to-back (e.g. Custom rules -> YOLO), the previous dialog's stale
    // 'close' event arrives after showModal() has reopened dlg — ignore while dlg.open.
    dlg.onclose = () => { if (!dlg.open) finish(false); };
    dlg.showModal();
    (danger ? cancel : accept)?.focus();
  });
}

async function renameTaskAction(task, nextTitle) {
  if (!task) return null;
  const clean = String(nextTitle || '').replace(/[\r\n]+/g, ' ').trim();
  if (!clean) { toast('Title cannot be empty.'); return null; }
  if (clean === task.title) return task;
  try {
    const res = await api(`/api/tasks/${encodeURIComponent(task.id)}/title`, {
      method: 'PATCH',
      body: JSON.stringify({ title: clean.slice(0, 200) })
    });
    const updated = res.task;
    if (updated) {
      const idx = state.tasks.findIndex(t => t.id === updated.id);
      if (idx >= 0) state.tasks[idx] = { ...state.tasks[idx], title: updated.title, updatedAt: updated.updatedAt };
      if (selectedData?.task?.id === updated.id) {
        selectedData.task = updated;
        setText('#selected-title', updated.title);
        setText('#workspace-subcontext', updated.title);
        renderBranchLineage(updated);
      }
      renderTasks(true);
      toast('Conversation renamed.');
    }
    return updated;
  } catch (error) {
    toast(error.message || 'Could not rename conversation.');
    return null;
  }
}

const retitlingTasks = new Set();

async function retitleTaskAction(task) {
  if (!task || task.fixtureId || retitlingTasks.has(task.id)) return null;
  retitlingTasks.add(task.id);
  renderTasks(true);
  toast('Conjuring a sharper title…');
  try {
    const res = await api(`/api/tasks/${encodeURIComponent(task.id)}/retitle`, {
      method: 'POST',
      body: JSON.stringify({ force: true }),
    });
    const updated = res.task;
    if (!res.ok) {
      toast(res.reason === 'ephemeral' ? 'Auto-titling is paused in Ephemeral Session mode.' : res.busy ? 'Already generating a title…' : 'Could not auto-title this conversation.');
      return null;
    }
    if (updated) {
      const idx = state.tasks.findIndex(t => t.id === updated.id);
      if (idx >= 0) state.tasks[idx] = { ...state.tasks[idx], title: updated.title, titleSource: updated.titleSource, updatedAt: updated.updatedAt };
      if (selectedData?.task?.id === updated.id) {
        selectedData.task = updated;
        if (!$('#selected-title .inline-rename-input')) setText('#selected-title', updated.title);
        setText('#workspace-subcontext', updated.title);
      }
      renderTasks(true);
      toast(`Retitled: “${updated.title}”`);
    }
    return updated;
  } catch (error) {
    toast(error.message || 'Could not auto-title conversation.');
    return null;
  } finally {
    retitlingTasks.delete(task.id);
    renderTasks(true);
  }
}

function startInlineRename(task, targetEl) {
  if (!task || !targetEl || targetEl.dataset.renaming === '1') return;
  const sidebarRow = targetEl.closest('.task-item-row');
  if (sidebarRow) {
    if (sidebarRow.dataset.renaming === '1') return;
    sidebarRow.dataset.renaming = '1';
    const original = task.title || 'Untitled task';
    const input = document.createElement('input');
    input.type = 'text';
    input.className = 'inline-rename-input sidebar-rename-input';
    input.value = original;
    input.maxLength = 200;
    input.setAttribute('aria-label', 'Rename conversation');
    sidebarRow.classList.add('is-renaming');
    sidebarRow.appendChild(input);
    input.focus();
    input.select();
    let done = false;
    const finish = async commit => {
      if (done) return;
      done = true;
      const val = input.value.trim();
      input.remove();
      sidebarRow.classList.remove('is-renaming');
      delete sidebarRow.dataset.renaming;
      if (commit && val && val !== original) {
        await renameTaskAction(task, val);
      } else {
        setTimeout(() => renderTasks(true), 0);
      }
    };
    input.addEventListener('keydown', e => {
      e.stopPropagation();
      if (e.key === 'Enter') { e.preventDefault(); finish(true); }
      else if (e.key === 'Escape') { e.preventDefault(); finish(false); }
    });
    input.addEventListener('click', e => e.stopPropagation());
    input.addEventListener('blur', () => finish(true));
    return;
  }
  targetEl.dataset.renaming = '1';
  const original = task.title || 'Untitled task';
  const input = document.createElement('input');
  input.type = 'text';
  input.className = 'inline-rename-input';
  input.value = original;
  input.maxLength = 200;
  input.setAttribute('aria-label', 'Rename conversation');
  const prevText = targetEl.textContent;
  targetEl.textContent = '';
  targetEl.appendChild(input);
  input.focus();
  input.select();
  let done = false;
  const finish = async commit => {
    if (done) return;
    done = true;
    const val = input.value.trim();
    delete targetEl.dataset.renaming;
    targetEl.textContent = commit && val ? val : prevText;
    if (commit && val && val !== original) {
      const updated = await renameTaskAction(task, val);
      if (!updated && selectedId === task.id) targetEl.textContent = prevText;
    }
  };
  input.addEventListener('keydown', e => {
    e.stopPropagation();
    if (e.key === 'Enter') { e.preventDefault(); finish(true); }
    else if (e.key === 'Escape') { e.preventDefault(); finish(false); }
  });
  input.addEventListener('click', e => e.stopPropagation());
  input.addEventListener('blur', () => finish(true));
}

async function purgeTaskAction(task) {
  if (!task) return false;
  const ok = await confirmModal({
    title: 'Delete conversation?',
    message: `Delete "${task.title || 'this chat'}" and its saved history? Shared memories and external repositories are kept.`,
    confirmLabel: 'Delete',
    danger: true,
  });
  if (!ok) return false;
  try {
    const result = await api(`/api/tasks/${encodeURIComponent(task.id)}`, { method: 'DELETE', body: '{}' });
    codingPane.forget(task.id);
    state.tasks = state.tasks.filter(t => t.id !== task.id);
    if (selectedId === task.id) {
      selectedId = null;
      selectedData = null;
      closeArtifactDock({ recordDismiss: false });
      newConversation({ deleted: task.id });
    }
    renderTasks(true);
    await refresh();
    toast(result.workspaceError || 'Conversation deleted.');
    return true;
  } catch (error) {
    toast(error.message);
    return false;
  }
}

/** Copy text that is still loading. Safari and the Mac app only allow it when the copy starts with the click. */
async function copyWhenReady(text) {
  if (typeof ClipboardItem !== 'function' || !navigator.clipboard?.write) return navigator.clipboard.writeText(await text);
  await navigator.clipboard.write([new ClipboardItem({ 'text/plain': text.then(value => new Blob([value], { type: 'text/plain' })) })]);
  await text;
}
const copyProblem = (error, fallback) => error?.name === 'NotAllowedError' ? 'The clipboard is blocked. Click the window and try again.' : error?.message || fallback;

async function copyTranscriptAction(task, triggerBtn = null) {
  if (!task) return false;
  if (triggerBtn) triggerBtn.disabled = true;
  try {
    await copyWhenReady(api(`/api/tasks/${encodeURIComponent(task.id)}/transcript?format=json`).then(res => res.transcript || ''));
    if (triggerBtn) {
      if (!triggerBtn.dataset.defaultLabel) triggerBtn.dataset.defaultLabel = triggerBtn.textContent.trim() || 'Copy transcript';
      triggerBtn.classList.add('copied');
      triggerBtn.textContent = 'Copied ✓';
      clearTimeout(copyCodeTimers.get(triggerBtn));
      copyCodeTimers.set(triggerBtn, setTimeout(() => {
        triggerBtn.classList.remove('copied');
        triggerBtn.textContent = triggerBtn.dataset.defaultLabel || 'Copy transcript';
      }, 1800));
    }
    toast('Markdown transcript copied.');
    return true;
  } catch (error) {
    toast(copyProblem(error, 'Could not copy the transcript.'));
    return false;
  } finally {
    if (triggerBtn) triggerBtn.disabled = false;
  }
}

async function commitWorkspaceAction(task, message = '') {
  if (!task || commitBusy) return false;
  commitBusy = true;
  changesSignature = '';
  renderChanges(selectedData?.diff || []);
  try {
    const res = await api(`/api/tasks/${encodeURIComponent(task.id)}/commit`, {
      method: 'POST',
      body: JSON.stringify({ message: message.trim() || 'checkpoint' }),
    });
    if (Array.isArray(res.checkpoints)) checkpointsData = res.checkpoints;
    checkpointsCacheKey = '';
    commitFormOpen = false;
    renderCheckpoints(task);
    toast(res.committed
      ? `Committed checkpoint ${String(res.hash || '').slice(0, 7)}${res.summary ? ` · ${res.summary}` : ''}.`
      : 'Nothing new to commit.');
    await refresh();
    return true;
  } catch (error) {
    toast(error.message);
    return false;
  } finally {
    commitBusy = false;
    changesSignature = '';
    if (selectedData) renderChanges(selectedData.diff || []);
  }
}

function renderBranchLineage(task) {
  const section = $('#branches-section');
  const listEl = $('#branches-list');
  const countEl = $('#branches-count');
  if (!section || !listEl) return;
  if (!task?.id) {
    section.classList.add('hidden');
    listEl.textContent = '';
    return;
  }
  const byId = new Map();
  for (const t of (state.tasks || [])) {
    if (t?.id) byId.set(t.id, t);
  }
  byId.set(task.id, { ...(byId.get(task.id) || {}), ...task });

  let rootId = task.id;
  const seenUp = new Set([rootId]);
  while (byId.get(rootId)?.parentTaskId && byId.has(byId.get(rootId).parentTaskId)) {
    const parentId = byId.get(rootId).parentTaskId;
    if (seenUp.has(parentId)) break;
    seenUp.add(parentId);
    rootId = parentId;
  }

  const childrenOf = new Map();
  for (const t of byId.values()) {
    if (!t.parentTaskId || !byId.has(t.parentTaskId)) continue;
    if (!childrenOf.has(t.parentTaskId)) childrenOf.set(t.parentTaskId, []);
    childrenOf.get(t.parentTaskId).push(t);
  }
  for (const arr of childrenOf.values()) {
    arr.sort((a, b) => Date.parse(a.createdAt || 0) - Date.parse(b.createdAt || 0));
  }

  const rows = [];
  const visited = new Set();
  const walk = (id, depth) => {
    if (visited.has(id) || rows.length >= 24) return;
    visited.add(id);
    const node = byId.get(id);
    if (!node) return;
    rows.push({ node, depth: Math.min(4, depth) });
    for (const child of (childrenOf.get(id) || [])) walk(child.id, depth + 1);
  };
  const missingParentId = byId.get(rootId)?.parentTaskId && !byId.has(byId.get(rootId).parentTaskId)
    ? byId.get(rootId).parentTaskId
    : null;
  if (missingParentId) {
    const orphanSiblings = [...byId.values()]
      .filter(t => t.parentTaskId === missingParentId)
      .sort((a, b) => Date.parse(a.createdAt || 0) - Date.parse(b.createdAt || 0));
    for (const sib of orphanSiblings) walk(sib.id, 1);
  } else {
    walk(rootId, 0);
  }

  if (rows.length <= 1) {
    section.classList.add('hidden');
    listEl.textContent = '';
    return;
  }
  section.classList.remove('hidden');
  if (countEl) countEl.textContent = `${rows.length} branches`;
  const idle = !ACTIVE.has(task.status) && !task.draining && !isCrewBusy(task);
  const orphanHead = missingParentId
    ? '<li class="branch-tree-item branch-depth-0"><div class="branch-node branch-node-deleted"><span class="branch-marker" aria-hidden="true">◌</span><span class="branch-copy"><span class="branch-title">Deleted parent</span><span class="branch-meta">Surviving sibling branches</span></span></div></li>'
    : '';
  listEl.innerHTML = `<ol class="branch-tree" role="list">${orphanHead}${rows.map(({ node, depth }) => {
    const isCurrent = node.id === task.id;
    const provLabel = providerById(node.providerId)?.label || node.providerId || '';
    const marker = depth === 0 ? '●' : '↳';
    const title = String(node.title || node.objective || node.id).slice(0, 68);
    const statusText = node.status === 'recovering' ? 'Recovering' : humanize(node.status);
    return `<li class="branch-tree-item branch-depth-${depth}"><button type="button" class="branch-node${isCurrent ? ' is-current' : ''}" data-select-task="${escapeHTML(node.id)}"${isCurrent ? ' aria-current="page"' : ''}><span class="branch-marker" aria-hidden="true">${marker}</span><span class="branch-copy"><span class="branch-title">${escapeHTML(title)}</span><span class="branch-meta">${escapeHTML(statusText)}${provLabel ? ` · ${escapeHTML(provLabel)}` : ''}</span></span>${isCurrent ? '<span class="branch-current-pill">active</span>' : ''}</button></li>`;
  }).join('')}</ol>${idle ? '<div class="branch-tree-foot"><button type="button" class="button button-quiet" data-strip-action="fork">+ Fork current branch</button></div>' : ''}`;
}

// Reuse the same effective permissions, model and supervisor state in
// the inspector, model controls and Autopilot. No prompts or extra polling.
function supervisionLabel() {
  const supervisor = state.overseer;
  if (!supervisor) return 'Loading…';
  const prefs = supervisor.settings;
  if (!prefs?.enabled) return 'Off';
  if (!supervisor.ready) return 'Unavailable';
  const model = supervisor.effectiveProvider || (supervisor.selectedProvider?.allowedByPolicy ? supervisor.selectedProvider : supervisor.backupProvider);
  const review = prefs.consensusEnabled ? 'Consensus' : prefs.autoAuditCompletion ? 'Completion audit' : 'Recovery only';
  return [review, model?.id !== prefs.providerId && model?.label ? 'Backup · ' + model.label : model?.label].filter(Boolean).join(' · ');
}

function runFields(rows) {
  return '<dl class="run-fields">' + rows.filter(Boolean).map(([name, value]) =>
    `<dt>${escapeHTML(name)}</dt><dd>${escapeHTML(String(value))}</dd>`).join('') + '</dl>';
}

function runDetails(task, events = []) {
  const current = task?.providerId || (!task && newConversationProviders()[0]);
  const next = task?.pendingProviders?.[0];
  const describe = id => {
    const p = providerById(id);
    return [p?.model || p?.label, id].filter((v,i,a) => v && a.indexOf(v) === i).join(' · ') || 'Choose a model';
  };
  const s = state.privacy?.settings;
  const recallOff = s?.ephemeralSession || ['clean', 'minimal'].includes(task ? task.contextMode : draftContextMode);
  const b = task && describeEffectiveBoundary(task);
  const max = task ? task.policy?.maxCalls : RecoveryUI.policy(null)?.maxCalls;
  const shell = !state.executionAvailable ? 'Unavailable' : task?.planMode ? 'Blocked in Plan mode'
    : (task ? b.cmdEnabled : draftExecution().enabled) ? 'On' : 'Off';
  const last = events.findLast(e => ['overseer.audited','overseer.consensus','overseer.audit_skipped'].includes(e.type));
  const verdict = last?.type === 'overseer.consensus' ? (last.data.consensusReached ? 'Consensus reached' : 'Reviewers disagreed')
    : last?.type === 'overseer.audit_skipped' ? (last.data.reason === 'brief' ? 'Skipped for a short task' : 'Reviewer unavailable')
    : last?.data?.verdict === 'needs_work' ? 'Changes requested' : 'Audit passed';
  return runFields([
    ['Model', describe(current)],
    next && ['Next turn', describe(next)],
    max && ['Call budget', Math.max(0, max - (task?.calls || 0)) + ' of ' + max + ' left'],
    b && ['Workspace', task.codeWorkspace ? 'Git worktree' : b.modeLabel + (b.extras.length ? ' · +' + b.extras.length + ' folders' : '')],
    b && ['Approvals', b.approvalsLine],
    ['Shell', shell + ' · ' + (b ? b.networkLine : 'Network off')],
    ['Other chats', !s ? 'Unknown' : recallOff || s.recallOtherChats === false ? 'Recall off' : 'Recall allowed'],
    ['Overseer', supervisionLabel()],
    last && ['Last review', verdict],
  ]);
}

function renderSovereigntySummary(task, events = []) {
  const el = $('#sovereignty-summary');
  if (!el) return;
  if (!task) { el.textContent = ''; return; }
  const priv = state.privacy || {};
  const privSettings = priv.settings || {};
  // The audit is bounded and session-local. Do not infer historical routes
  // from today's model catalog, labels, or user-defined provider IDs.
  const audit = (priv.audit || []).filter(entry => entry.taskId === task.id);
  const counts = new Map();
  let scrubbed = 0;
  for (const entry of audit) {
    const route = entry.blocked ? 'Blocked'
      : entry.zdrClass === 'local-only' ? 'Local endpoint'
      : entry.zdrClass === 'local-lan' ? 'LAN'
      : entry.zdrClass === 'native-zdr' ? 'Native ZDR'
      : entry.zdrFlags?.includes('openrouter:zdr=true') ? 'ZDR requested'
      : entry.zdrClass === 'unknown' ? 'Unknown' : 'Provider policy';
    counts.set(route, (counts.get(route) || 0) + 1);
    scrubbed += Number(entry.secretsRedacted) || 0;
  }
  const postureTitle = privSettings.localOnly ? 'Local Only' : privSettings.ephemeralSession ? 'Ephemeral session'
    : privSettings.privateOnly ? 'Private mode' : privSettings.strictZdr ? 'Strict ZDR' : 'Request history';
  const postureTone = privSettings.localOnly ? 'is-local' : privSettings.ephemeralSession ? 'is-ephemeral' : 'is-sovereign';
  if (scrubbed) counts.set('Redactions', scrubbed);
  const chips = [...counts].map(([name, count]) =>
    `<span class="sov-chip">${name} <strong>${count}</strong></span>`).join('') +
    `<small class="field-help">${audit.length ? 'Recent requests in this chat. Endpoint operators control onward routing.' : 'No recent requests recorded for this chat.'}</small>`;

  el.innerHTML = runDetails(task, events) + `<div class="sov-card ${postureTone}"><div class="sov-head"><span class="sov-badge"><span aria-hidden="true">◈</span> ${escapeHTML(postureTitle)}</span><button type="button" class="button button-quiet sov-privacy-btn" data-open-privacy-settings>Privacy →</button></div><div class="sov-chips">${chips}</div></div>`;
}

function renderCheckpoints(task) {
  const container = $('#checkpoints-list');
  if (!container) return;
  if (!task) { container.innerHTML = '<p class="small-copy muted">Select a task.</p>'; return; }
  if (!checkpointsData.length) {
    container.innerHTML = '<p class="small-copy muted">No git checkpoints yet.</p>';
    return;
  }
  const idle = !ACTIVE.has(task.status) && !task.draining && task.status !== 'cancelled' && !isCrewBusy(task) && !task.sourceBusy && !sourceActionBusy;
  const busy = checkpointRestoreBusy || stripActionBusy;
  container.innerHTML = `<ol class="checkpoint-list">${checkpointsData.map((cp, index) => {
    const current = index === 0;
    const forkBtn = idle
      ? `<button type="button" class="button button-quiet checkpoint-fork" data-fork-checkpoint="${escapeHTML(cp.hash)}" title="Fork a new task from this checkpoint" ${busy ? 'disabled' : ''}>Fork</button>`
      : '';
    const rightSide = current
      ? `<span class="checkpoint-actions"><span class="checkpoint-current">Current</span>${forkBtn}</span>`
      : idle
        ? `<span class="checkpoint-actions">${forkBtn}<button type="button" class="button button-quiet checkpoint-restore" data-restore-checkpoint="${escapeHTML(cp.hash)}" ${busy ? 'disabled' : ''}>Restore</button></span>`
        : '';
    return `<li class="checkpoint-item${current ? ' is-current' : ''}"><div class="checkpoint-top"><code class="checkpoint-hash" title="${escapeHTML(cp.hash)}">${escapeHTML(cp.shortHash)}</code><time class="checkpoint-date" title="${escapeHTML(cp.date)}">${escapeHTML(shortDate(cp.date))}</time>${rightSide}</div><div class="checkpoint-subject" title="${escapeHTML(cp.subject)}">${escapeHTML(cp.subject || 'checkpoint')}</div></li>`;
  }).join('')}</ol>`;
}

async function loadCheckpoints(task, force = false) {
  if (!task) { checkpointsRequestSeq += 1; checkpointsCacheKey = ''; checkpointsData = []; renderCheckpoints(null); return; }
  const cacheKey = `${task.id}:${task.version}:${task.epoch}:${task.calls}:${task.status}`;
  if (!force && cacheKey === checkpointsCacheKey) { renderCheckpoints(task); return; }
  checkpointsCacheKey = cacheKey;
  const targetId = task.id;
  const reqSeq = ++checkpointsRequestSeq;
  try {
    const res = await api(`/api/tasks/${encodeURIComponent(targetId)}/checkpoints`);
    if (selectedId !== targetId || reqSeq !== checkpointsRequestSeq) return;
    checkpointsData = Array.isArray(res.checkpoints) ? res.checkpoints : [];
    codingPane.history();
    const currentTask = selectedData?.task || task;
    renderCheckpoints(currentTask);
    if (currentTask) renderTaskMetaStrip(currentTask);
  } catch {
    if (selectedId === targetId && reqSeq === checkpointsRequestSeq) {
      checkpointsData = [];
      const currentTask = selectedData?.task || task;
      renderCheckpoints(currentTask);
      if (currentTask) renderTaskMetaStrip(currentTask);
    }
  }
}

async function restoreCheckpointAction(task, hash) {
  if (!task || !hash || checkpointRestoreBusy || stripActionBusy) return false;
  checkpointRestoreBusy = true;
  renderCheckpoints(task);
  try {
    const response = await api(`/api/tasks/${encodeURIComponent(task.id)}/rewind`, { method: 'POST', body: JSON.stringify({ hash, ...(task.workspaceMode === 'live_rw' ? { confirmLive: true } : {}) }) });
    checkpointsCacheKey = '';
    if (response.rewind?.backup) await confirmModal({title:'Checkpoint restored', message:'Your previous work is backed up. Recover it from the project folder with ' + response.rewind.backup.recover, confirmLabel:'Done'});
    else toast(`Restored checkpoint ${response.rewind?.toHash || hash.slice(0, 7)}.`);
    await refresh();
    return true;
  } catch (error) {
    composerErrors.set(task.id, error.message);
    toast(error.message);
    renderComposer();
    return false;
  } finally {
    checkpointRestoreBusy = false;
    if (selectedData?.task) renderCheckpoints(selectedData.task);
  }
}

function formatCompactTokens(n) {
  const num = Number(n) || 0;
  if (num >= 1_000_000) return `${(num / 1_000_000).toFixed(num >= 10_000_000 ? 1 : 2)}M`;
  if (num >= 1_000) return `${(num / 1_000).toFixed(num >= 100_000 ? 0 : 1)}k`;
  return String(Math.round(num));
}

function formatEstimatedCostUsd(usd) {
  if (!Number.isFinite(usd) || usd <= 0) return '';
  if (usd < 0.001) return '<$0.001';
  if (usd < 0.01) return `~$${usd.toFixed(4)}`;
  if (usd < 1) return `~$${usd.toFixed(3)}`;
  return `~$${usd.toFixed(2)}`;
}

function pricingForProviderId(providerId) {
  if (!providerId) return null;
  const prov = providerById(providerId);
  const meta = prov?.meta || modelMetaById(providerId);
  if (meta?.billing === 'local' || meta?.billing === 'subscription' || prov?.tier === 'local' || prov?.kind === 'cli') return null;
  const p = prov?.pricing || meta?.pricing;
  if (p && Number.isFinite(p.inputPer1M) && Number.isFinite(p.outputPer1M) && (p.inputPer1M > 0 || p.outputPer1M > 0)) {
    return p;
  }
  if (prov?.model && Array.isArray(openrouterCatalog?.models)) {
    const m = openrouterCatalog.models.find(item => item.id === prov.model);
    if (m?.pricing && Number.isFinite(m.pricing.inputPer1M) && Number.isFinite(m.pricing.outputPer1M) && (m.pricing.inputPer1M > 0 || m.pricing.outputPer1M > 0)) {
      return m.pricing;
    }
  }
  return null;
}

function computeTaskUsageSummary(task, events) {
  const evList = Array.isArray(events) ? events : [];
  let totalIn = 0, totalOut = 0, totalCached = 0, totalReasoning = 0, estCostUsd = 0, pricedTurns = 0;
  for (const ev of evList) {
    if (ev.type !== 'model.response') continue;
    const usage = ev.data?.response?.usage || ev.data?.usage;
    if (!usage || typeof usage !== 'object') continue;
    const isAnthropicAdditive = usage.cache_read_input_tokens !== undefined || usage.cache_creation_input_tokens !== undefined;
    const rawIn = Number(usage.input_tokens ?? usage.prompt_tokens ?? usage.inputTokens ?? 0) || 0;
    const outTok = Number(usage.output_tokens ?? usage.completion_tokens ?? usage.outputTokens ?? 0) || 0;
    const cacheReadTok = Number(
      usage.cached_input_tokens
      ?? usage.input_tokens_details?.cached_tokens
      ?? usage.prompt_tokens_details?.cached_tokens
      ?? usage.cache_read_input_tokens
      ?? usage.cache_read_tokens
      ?? 0
    ) || 0;
    const cacheWriteTok = isAnthropicAdditive ? (Number(usage.cache_creation_input_tokens ?? 0) || 0) : 0;
    const effectiveIn = isAnthropicAdditive ? (rawIn + cacheReadTok + cacheWriteTok) : rawIn;
    const uncachedIn = isAnthropicAdditive ? rawIn : Math.max(0, rawIn - Math.min(rawIn, cacheReadTok));
    const clampedCached = isAnthropicAdditive ? cacheReadTok : Math.min(rawIn, cacheReadTok);
    const reasonTok = Number(
      usage.reasoning_tokens
      ?? usage.output_tokens_details?.reasoning_tokens
      ?? usage.completion_tokens_details?.reasoning_tokens
      ?? usage.thinking_tokens
      ?? usage.reasoningTokens
      ?? 0
    ) || 0;
    totalIn += effectiveIn;
    totalOut += outTok;
    totalCached += clampedCached;
    totalReasoning += reasonTok;
    const pid = ev.data?.providerId || task?.providerId;
    const pricing = pricingForProviderId(pid);
    if (pricing) {
      const cachedRate = Number.isFinite(pricing.cachedInputPer1M) ? pricing.cachedInputPer1M : (pricing.inputPer1M * 0.1);
      estCostUsd += (uncachedIn * pricing.inputPer1M + clampedCached * cachedRate + cacheWriteTok * pricing.inputPer1M * 1.25 + outTok * pricing.outputPer1M) / 1_000_000;
      pricedTurns += 1;
    }
  }
  const totalTokens = totalIn + totalOut;
  const cacheHitPct = totalIn > 0 && totalCached > 0 ? Math.round((totalCached / totalIn) * 100) : 0;
  const costLabel = pricedTurns > 0 ? formatEstimatedCostUsd(estCostUsd) : '';
  return { totalIn, totalOut, totalCached, totalReasoning, cacheHitPct, totalTokens, estCostUsd, costLabel };
}

function renderTaskMetaStrip(task) {
  const strip = $('#task-meta-strip');
  if (!strip) return;
  if (!task) { setVisible('#task-meta-strip', false); strip.textContent = ''; return; }
  const provider = providerById(task.providerId);
  const modelLabel = task.answerRace ? `${task.answerRace.models.length} Conclave writers` : provider?.label || task.providerId || (task.importedFrom?.harnessLabel ? `Imported · ${task.importedFrom.harnessLabel}` : providerById(newConversationProviders()[0])?.label || 'Auto');
  const tier = String(provider?.tier || 'standard').toLowerCase();
  const calls = Number(task.calls ?? 0);
  const maxCalls = Number(task.policy?.maxCalls ?? 0);
  const idle = !ACTIVE.has(task.status) && !task.draining && task.status !== 'cancelled' && !isCrewBusy(task) && !task.sourceBusy && !sourceActionBusy;
  const compactSvg = '<svg viewBox="0 0 20 20" aria-hidden="true"><path d="M4 10h12M10 3v4.5m0 0L7.8 5.3M10 7.5l2.2-2.2M10 17v-4.5m0 0-2.2 2.2M10 12.5l2.2 2.2"/></svg>';
  const undoSvg = '<svg viewBox="0 0 20 20" aria-hidden="true"><path d="M7 6 3 10l4 4"/><path d="M4 10h8a4 4 0 1 1 0 8H9"/></svg>';
  const canUndo = checkpointsData.length > 1 && task.workspaceMode !== 'live_rw';
  const undoTitle = canUndo ? 'Undo last git checkpoint (/undo)' : task.workspaceMode === 'live_rw' ? 'Undo is off in a live folder, because it would remove your own commits.' : 'No earlier git checkpoint to undo yet.';
  const hasArtifact = Boolean(lastDetectedArtifact && lastDetectedArtifact.taskId === task.id);
  const isBrowserDock = hasArtifact && lastDetectedArtifact.source === 'agent-browser';
  const dockLabel = isBrowserDock ? 'Browser' : 'Preview';
  const dockVisible = artifactDockState.open && document.body.classList.contains('artifact-open');
  const canvasBtn = hasArtifact
    ? `<button type="button" class="strip-action-btn strip-canvas-btn${dockVisible ? ' is-active' : ''}" data-toggle-artifact-dock title="${dockVisible ? `Hide ${dockLabel.toLowerCase()} panel` : `Open ${dockLabel.toLowerCase()} panel`}" aria-pressed="${dockVisible}"><span class="strip-dot" aria-hidden="true"></span><span>${dockLabel}</span></button>`
    : '';
  const evList = Array.isArray(selectedData?.events) ? selectedData.events : [];
  const usageSummary = computeTaskUsageSummary(task, evList);
  const lastReq = [...evList].reverse().find(e => e.type === 'model.request' && Number.isFinite(e.data?.contextBytes));
  const estBytes = lastReq
    ? Number(lastReq.data.contextBytes)
    : (String(task.objective || '').length + (task.followups || []).reduce((s, f) => s + String(f?.message || '').length, 0) + evList.filter(e => e.type === 'model.response').reduce((s, e) => s + String(e.data?.response?.text || '').length, 0));
  const provMeta = modelMetaById(task.providerId);
  const ctxLimitBytes = Number(lastReq?.data?.contextByteLimit)
    || (provMeta?.contextWindow ? Math.min(768 * 1024, Math.max(128 * 1024, Math.round(provMeta.contextWindow * 0.75))) : 128 * 1024);
  const ctxPct = Number.isFinite(lastReq?.data?.utilizationPct)
    ? Math.min(100, Math.round(Number(lastReq.data.utilizationPct)))
    : Math.min(100, Math.round((estBytes / ctxLimitBytes) * 100));
  const turnCount = 1 + (task.followups?.length || 0);
  const showCtx = ctxPct >= 25 || Boolean(task.workingSummary);
  const ctxTone = ctxPct >= 85 ? 'ctx-high' : ctxPct >= 65 ? 'ctx-warn' : '';
  const showCompactBtn = task.workspaceKind !== 'conversation' || ctxPct >= 50 || turnCount >= 6;
  const priv = state.privacy?.settings || {};
  const provZdr = provider?.zdr?.zdrClass || (tier === 'local' ? 'local-only' : 'provider-policy');
  const showStrictPrivacy = Boolean(priv.localOnly || priv.privateOnly || priv.strictZdr || provZdr === 'local-only');
  const privacyLabel = priv.localOnly ? 'Airgap · Local' : priv.privateOnly ? 'Private mode' : (provZdr === 'local-only' ? 'Local model' : 'Strict ZDR');
  const metaParts = [
    `<span class="strip-meta-item strip-model-name" title="Active model: ${escapeHTML(modelLabel)}">${modelBrandSvg(provider || task.providerId, 12)}<span>${escapeHTML(modelLabel)}</span></span>`,
  ];
  if (task.planMode) {
    metaParts.push('<span class="strip-meta-item strip-mode-tag" title="Read-only Plan Mode (⌘⇧P to toggle)">Plan</span>');
  }
  if (showStrictPrivacy) {
    metaParts.push(`<button type="button" class="strip-meta-link" data-open-privacy title="Privacy &amp; ZDR Shield">${escapeHTML(privacyLabel)}</button>`);
  }
  if (calls > 0) {
    const nearLimit = maxCalls > 0 && calls >= maxCalls * 0.8;
    metaParts.push(`<span class="strip-meta-item strip-calls${nearLimit ? ' is-warn' : ''}" title="Model calls used / call limit">${escapeHTML(calls)}/${escapeHTML(maxCalls || '—')} calls</span>`);
  }
  if (usageSummary.totalTokens > 0) {
    const cacheTag = usageSummary.cacheHitPct > 0 ? ` (${usageSummary.cacheHitPct}% cached)` : '';
    const tokLabel = `${formatCompactTokens(usageSummary.totalTokens)} tok${usageSummary.costLabel ? ` · ${usageSummary.costLabel}` : ''}`;
    const tokTitle = `Observed tokens: ${usageSummary.totalIn.toLocaleString()} in${cacheTag} + ${usageSummary.totalOut.toLocaleString()} out${usageSummary.totalReasoning > 0 ? ` (${usageSummary.totalReasoning.toLocaleString()} reasoning)` : ''} = ${usageSummary.totalTokens.toLocaleString()} total${usageSummary.costLabel ? ` · Estimated API spend ${usageSummary.costLabel}` : ''}`;
    metaParts.push(`<span class="strip-meta-item strip-usage" title="${escapeHTML(tokTitle)}">${escapeHTML(tokLabel)}</span>`);
  }
  if (showCtx) {
    metaParts.push(`<span class="strip-meta-item strip-ctx ${ctxTone}" title="Conversation context budget (~${Math.round(estBytes / 1024)} / ${Math.round(ctxLimitBytes / 1024)} KiB · ${turnCount} turns)">${ctxPct}% ctx</span>`);
  }
  const actionParts = [];
  if (canvasBtn) actionParts.push(canvasBtn);
  if (idle) {
    if (showCompactBtn) actionParts.push(`<button type="button" class="strip-action-btn" data-strip-action="compact" title="Compact context into fresh-eyes summary (/compact)" aria-label="Compact context" ${stripActionBusy ? 'disabled' : ''}>${compactSvg}<span>Compact</span></button>`);
    if (task.workspaceKind !== 'conversation') actionParts.push(`<button type="button" class="strip-action-btn" data-strip-action="undo" title="${undoTitle}" aria-label="Undo checkpoint" ${stripActionBusy || !canUndo ? 'disabled' : ''}>${undoSvg}<span>Undo</span></button>`);
  }
  const metaHtml = metaParts.map((part, i) => {
    if (i === 0) return part;
    const sepCls = part.includes('strip-calls') ? 'strip-sep strip-sep-calls' : 'strip-sep';
    return `<span class="${sepCls}" aria-hidden="true">·</span>${part}`;
  }).join('');
  strip.innerHTML =
    `<span class="strip-meta-group">${metaHtml}</span>`
    + (actionParts.length ? `<span class="strip-actions" role="group" aria-label="Quick actions">${actionParts.join('')}</span>` : '');
  setVisible('#task-meta-strip', true);
}

async function togglePlanMode(task, explicitEnabled) {
  const target = task || null;
  const next = typeof explicitEnabled === 'boolean' ? explicitEnabled : !(target ? Boolean(target.planMode) : draftPlanMode);
  if (!target) {
    draftPlanMode = next;
    syncSecurityPostureChrome();
    renderComposer();
    toast(next ? 'New conversation will start in Plan Mode (read-only).' : 'Switched to Build Mode.');
    return true;
  }
  if (planModeBusy) return false;
  planModeBusy = true;
  renderPlanModeControl(target, false);
  renderPlanReadyBanner(target, false);
  try {
    const response = await api(`/api/tasks/${encodeURIComponent(target.id)}/plan-mode`, { method: 'POST', body: JSON.stringify({ enabled: next }) });
    if (!next) planBannerDismissedVersion.delete(target.id);
    if (selectedData && response.task && selectedData.task?.id === target.id) {
      renderSelected({ ...selectedData, task: response.task }, true);
    }
    toast(next ? 'Plan Mode enabled (read-only).' : 'Build Mode enabled.');
    await refresh();
    return true;
  } catch (error) {
    composerErrors.set(target.id, error.message);
    renderComposer();
    return false;
  } finally {
    planModeBusy = false;
    renderPlanModeControl(selectedData?.task || null, false);
    renderPlanReadyBanner(selectedData?.task || null, false);
  }
}

const TEXTLESS_COMMANDS = new Set(['/fast', '/godmode', '/godcode', '/system', '/schemas', '/prefill', '/inject', '/compact', '/diff', '/prompts', '/retitle',
  '/export', '/privacy', '/zdr', '/import', '/migrate', '/schedules', '/schedule', '/cron', '/crons', '/alerts', '/notifications', '/sounds', '/mute', '/help',
  '/router', '/ultra', '/settings', '/fixtures', '/benchmark']);

async function executeSlashCommand(raw) {
  const trimmed = raw.trim();
  if (!trimmed.startsWith('/')) return { handled: false };
  const parts = trimmed.split(/\s+/);
  const cmd = parts[0].toLowerCase();
  const arg = trimmed.slice(parts[0].length).trim();
  const key = selectedId || 'welcome';
  const task = selectedData?.task?.id === selectedId ? selectedData.task : null;
  // Text after a command that takes none stays in the composer.
  const clearInput = () => {
    const kept = TEXTLESS_COMMANDS.has(cmd) ? arg : '';
    if (composerDrafts.get(key) === raw) saveComposerDraft(key, kept);
    if (composerScope === key && $('#composer-input').value === raw) { $('#composer-input').value = kept; resizeComposer(); }
    composerErrors.delete(key);
    renderComposer();
  };
  if (cmd === '/plan') {
    // "/plan <message>" switches to Plan Mode, then sends the message.
    if (arg) return await togglePlanMode(task, true) ? { handled: false, overrideMessage: arg } : { handled: true };
    clearInput();
    await togglePlanMode(task, true);
    return { handled: true };
  }
  if (cmd === '/effort') {
    clearInput();
    const want = arg.trim().toLowerCase();
    if (!want) { toggleEffortPopover(true); return { handled: true }; }
    await setEffortLevel(task, want === 'instant' || want === 'low' ? 'fast' : want === 'deep' ? 'high' : want);
    return { handled: true };
  }
  if (cmd === '/fast') {
    clearInput();
    await setEffortLevel(task, 'fast');
    return { handled: true };
  }
  if (cmd === '/godmode') {
    clearInput();
    applyAppMode('godmode', { persist: true, notify: true, switchView: true });
    return { handled: true };
  }
  if (cmd === '/godcode') {
    clearInput();
    applyAppMode('godcode', { persist: true, notify: true, switchView: false });
    return { handled: true };
  }
  if (cmd === '/system' || cmd === '/schemas') {
    clearInput();
    await openSettings('system', { subtab: cmd === '/schemas' ? 'tools' : 'prompts' });
    return { handled: true };
  }
  if (cmd === '/prefill' || cmd === '/inject') {
    clearInput();
    await openSettings('system', { subtab: 'lab' });
    return { handled: true };
  }
  if (cmd === '/build') {
    if (task?.workspaceKind === 'conversation') {
      if (task?.planMode) await togglePlanMode(task, false);
      if (arg || task?.codeWorkspace) return { handled: false };
      clearInput();
      return { handled: true };
    }
    if (arg) return await togglePlanMode(task, false) ? { handled: false, overrideMessage: arg } : { handled: true };
    clearInput();
    await togglePlanMode(task, false);
    return { handled: true };
  }
  if (cmd === '/compact') {
    if (!task) { composerErrors.set(key, 'Select a task before running /compact.'); renderComposer(); return { handled: true }; }
    clearInput();
    await compactTaskAction(task);
    return { handled: true };
  }
  if (cmd === '/diff') {
    if (!task) { composerErrors.set(key, 'Select a task to view its workspace diff.'); renderComposer(); return { handled: true }; }
    clearInput();
    chooseTab('changes');
    toast('Viewing workspace changes.');
    return { handled: true };
  }
  if (cmd === '/prompts') {
    clearInput();
    await openSettings('prompts');
    return { handled: true };
  }
  if (cmd === '/theme') {
    clearInput();
    if (!arg) { window.G0DThemes?.togglePopover?.(true); return { handled: true }; }
    const hit = window.G0DThemes?.matchByQuery?.(arg);
    if (hit) window.G0DThemes.apply(hit.id, { persist: true, notify: true });
    else toast(`Unknown theme "${arg}". Try: obsidian, minimal, alabaster, dragons, psychedelic, hacker, synthwave, vesuvian, ancient, celestial.`);
    return { handled: true };
  }
  if (cmd === '/rewind') {
    if (!task) { composerErrors.set(key, 'Select a conversation or task before running /rewind.'); renderComposer(); return { handled: true }; }
    if (task.workspaceKind === 'conversation') {
      clearInput();
      openLatestChatEdit();
      return { handled: true };
    }
    const steps = arg ? Number(arg) : 1;
    if (!Number.isInteger(steps) || steps < 1 || steps > 50) {
      composerErrors.set(key, 'Usage: /rewind [steps] where steps is an integer from 1 to 50.');
      renderComposer();
      return { handled: true };
    }
    clearInput();
    await rewindTaskAction(task, steps);
    return { handled: true };
  }
  if (cmd === '/undo') {
    if (!task) { composerErrors.set(key, 'Select a conversation or task before running /undo.'); renderComposer(); return { handled: true }; }
    if (task.workspaceKind === 'conversation') {
      clearInput();
      openLatestChatEdit();
      return { handled: true };
    }
    const steps = arg ? Number(arg) : 1;
    if (!Number.isInteger(steps) || steps < 1 || steps > 50) {
      composerErrors.set(key, 'Usage: /undo [steps] where steps is an integer from 1 to 50.');
      renderComposer();
      return { handled: true };
    }
    clearInput();
    await rewindTaskAction(task, steps);
    return { handled: true };
  }
  if (cmd === '/model' || cmd === '/models') {
    clearInput();
    openModels();
    return { handled: true };
  }
  if (cmd === '/review') {
    if (!task) { composerErrors.set(key, 'Select a task before running /review.'); renderComposer(); return { handled: true }; }
    const prompt = arg
      ? `Review the current workspace changes focusing on: ${arg}. Report concrete defects, edge cases, and missing tests with file paths.`
      : 'Review all current workspace changes against the objective, check for bugs, edge cases, and missing tests, and summarize concrete findings with file paths.';
    return { handled: false, overrideMessage: prompt };
  }
  if (cmd === '/test') {
    if (!task) { composerErrors.set(key, 'Select a task before running /test.'); renderComposer(); return { handled: true }; }
    const prompt = arg
      ? `Run targeted tests for: ${arg}, and report the exact observed command output and results.`
      : 'Run the relevant targeted tests and configured acceptance checks for the current changes, and report the exact observed results.';
    return { handled: false, overrideMessage: prompt };
  }
  if (cmd === '/rename') {
    if (!task) { composerErrors.set(key, 'Select a conversation before running /rename.'); renderComposer(); return { handled: true }; }
    clearInput();
    if (arg) await renameTaskAction(task, arg);
    else startInlineRename(task, $('#selected-title'));
    return { handled: true };
  }
  if (cmd === '/retitle') {
    if (!task) { composerErrors.set(key, 'Select a conversation before running /retitle.'); renderComposer(); return { handled: true }; }
    clearInput();
    await retitleTaskAction(task);
    return { handled: true };
  }
  if (cmd === '/fork') {
    if (!task) { composerErrors.set(key, 'Select a task before running /fork.'); renderComposer(); return { handled: true }; }
    clearInput();
    await forkTaskAction(task, arg ? { title: arg } : {});
    return { handled: true };
  }
  if (cmd === '/export') {
    if (!task) { composerErrors.set(key, 'Select a task before running /export.'); renderComposer(); return { handled: true }; }
    clearInput();
    await copyTranscriptAction(task);
    return { handled: true };
  }
  if (cmd === '/remember') {
    if (!arg) {
      composerErrors.set(key, 'Usage: /remember <note> (or /remember Title: details).');
      renderComposer();
      return { handled: true };
    }
    const colonIdx = arg.indexOf(':');
    let title, content;
    if (colonIdx > 0 && colonIdx <= 60 && arg.slice(colonIdx + 1).trim()) {
      title = arg.slice(0, colonIdx).trim();
      content = arg.slice(colonIdx + 1).trim();
    } else {
      title = arg.length > 60 ? `${arg.slice(0, 57).trim()}…` : arg;
      content = arg;
    }
    const scope = task?.sourcePath ? 'project' : 'global';
    clearInput();
    try {
      await api('/api/memory', {
        method: 'POST',
        body: JSON.stringify({ title, content, scope, ...(task ? { taskId: task.id } : {}) }),
      });
      toast(`Saved to ${scope} memory: ${title}`);
      if ($('#settings-dialog')?.open && typeof loadMemorySettings === 'function') await loadMemorySettings();
    } catch (error) {
      composerErrors.set(key, error.message);
      toast(error.message);
      renderComposer();
    }
    return { handled: true };
  }
  if (cmd === '/memory') {
    clearInput();
    try {
      const params = new URLSearchParams();
      if (arg) params.set('q', arg);
      if (task) params.set('taskId', task.id);
      const res = await api(`/api/memory${params.toString() ? `?${params.toString()}` : ''}`);
      const count = Array.isArray(res.memories) ? res.memories.length : 0;
      toast(arg ? `Found ${count} matching ${count === 1 ? 'memory' : 'memories'} for "${arg}".` : `${count} saved ${count === 1 ? 'memory' : 'memories'}.`);
    } catch (error) {
      toast(error.message);
    }
    openSettings('memory', { query: arg });
    return { handled: true };
  }
  if (cmd === '/skill' || cmd === '/skills') {
    if (!arg || arg === 'list') {
      clearInput();
      openSettings('memory');
      return { handled: true };
    }
    const saveMatch = arg.match(/^save\s+([a-zA-Z0-9_-]+)\s+([\s\S]+)$/);
    if (!saveMatch) {
      composerErrors.set(key, 'Usage: /skill save <name> <instructions>');
      renderComposer();
      return { handled: true };
    }
    const skillName = saveMatch[1].toLowerCase();
    const skillBody = saveMatch[2].trim();
    const skillDesc = skillBody.split('\n')[0].slice(0, 120);
    clearInput();
    try {
      await api('/api/skills', {
        method: 'POST',
        body: JSON.stringify({ name: skillName, description: skillDesc, body: skillBody }),
      });
      await loadSkills(selectedId);
      toast(`Saved reusable skill /${skillName}.`);
      if ($('#settings-dialog')?.open && typeof loadSkillsSettings === 'function') await loadSkillsSettings();
    } catch (error) {
      composerErrors.set(key, error.message);
      toast(error.message);
      renderComposer();
    }
    return { handled: true };
  }
  if (cmd === '/privacy' || cmd === '/zdr') {
    clearInput();
    openSettings('privacy');
    return { handled: true };
  }
  if (cmd === '/import' || cmd === '/migrate') {
    clearInput();
    openSettings('import', { migrate: cmd === '/migrate' });
    return { handled: true };
  }
  if (cmd === '/overwatch' || cmd === '/sweep') {
    clearInput();
    if (cmd === '/sweep' || /^sweep|now|run/i.test(arg)) {
      await runOverwatchSweepAction({ openSettingsAfter: true });
    } else {
      openSettings('overwatch');
    }
    return { handled: true };
  }
  if (cmd === '/advise' || cmd === '/advisor') {
    clearInput();
    if (/^now|run|analyze/i.test(arg)) {
      await runAdvisorAnalyzeAction({ openSettingsAfter: true });
    } else {
      openSettings('advisor');
    }
    return { handled: true };
  }
  if (cmd === '/loops' || cmd === '/dreams' || cmd === '/dream') {
    clearInput();
    if (window.G0DLoops?.open) window.G0DLoops.open(arg.trim() || (cmd === '/loops' ? 'autopilot' : 'dreams'));
    else openSettings('schedules');
    return { handled: true };
  }
  if (cmd === '/schedules' || cmd === '/schedule' || cmd === '/cron' || cmd === '/crons') {
    clearInput();
    openSettings('schedules');
    return { handled: true };
  }
  if (cmd === '/northstar' || cmd === '/climb' || cmd === '/autoresearch') {
    clearInput();
    if (window.G0DNorthStar?.openLauncher) window.G0DNorthStar.openLauncher(arg);
    else openSettings('schedules');
    return { handled: true };
  }
  if (cmd === '/autopilot') {
    clearInput();
    if (!selectedId) {
      toast('Open or start a conversation first, then launch Autopilot (or right-click any conversation in the sidebar).');
      return { handled: true };
    }
    const hrsMatch = String(arg || '').trim().match(/^(\d+(?:\.\d+)?)\s*h(?:ours?)?$/i);
    const minMatch = String(arg || '').trim().match(/^(\d+)\s*m(?:in(?:utes?)?)?$/i);
    const presetMin = hrsMatch ? Math.round(Number(hrsMatch[1]) * 60) : minMatch ? Number(minMatch[1]) : null;
    openAutopilotDialog(selectedId, presetMin ? { durationMinutes: presetMin } : undefined);
    return { handled: true };
  }
  if (cmd === '/alerts' || cmd === '/notifications' || cmd === '/sounds') {
    clearInput();
    openSettings('notifications');
    return { handled: true };
  }
  if (cmd === '/mute') {
    clearInput();
    if (window.G0DAlerts) {
      const next = !window.G0DAlerts.get().muted;
      window.G0DAlerts.update({ muted: next });
      toast(next ? 'Sounds & notifications muted (Do Not Disturb).' : 'Sounds & notifications unmuted.');
    }
    return { handled: true };
  }
  if (cmd === '/help') {
    clearInput();
    toast('Type / in the message box to see every command.');
    dismissDrawers();
    if (!$('#shortcuts-dialog')?.open) $('#shortcuts-dialog')?.showModal();
    return { handled: true };
  }
  if (cmd === '/router') {
    clearInput();
    await toggleUltraPopover(true);
    return { handled: true };
  }
  if (cmd === '/ultra') {
    clearInput();
    const wasOn = RecoveryUI.presentation(task, Date.now(), newConversationProviders()).enabled;
    if (await toggleUltra(task)) toast(`Godmode recovery is ${wasOn ? 'off' : 'on'}.`);
    return { handled: true };
  }
  if (cmd === '/settings') {
    clearInput();
    openSettings('general');
    return { handled: true };
  }
  if (cmd === '/fixtures') {
    clearInput();
    openCreate();
    return { handled: true };
  }
  if (cmd === '/forge') {
    const promptText = arg.trim();
    if (!promptText) {
      toast('Usage: /forge <your prompt> — synthesizes a task-specific Megaprompt into the composer.');
      return { handled: true };
    }
    toast('✦ Forging task-specific Megaprompt…');
    try {
      const forged = await api('/api/metacognition/forge', {
        method: 'POST',
        body: JSON.stringify({
          objective: promptText,
          providerId: task?.providerId || newConversationProviders()[0] || null,
          effort: task?.effort || draftEffort || 'medium',
          workspaceKind: task?.workspaceKind || (appMode === 'godcode' ? 'project' : 'conversation'),
        }),
      });
      const input = $('#composer-input');
      if (input && forged?.compiledBrief) {
        input.value = `${promptText}\n\n${forged.compiledBrief}`;
        input.dispatchEvent(new Event('input', { bubbles: true }));
        input.focus();
      }
      toast(`✦ Forged ${forged?.domainLabel || 'task'} Megaprompt (${forged?.tier === 'forged' ? `${forged.durationMs}ms` : '0ms smart'}) — review & press Enter.`);
    } catch (error) {
      toast(error.message || 'Could not forge Megaprompt.');
    }
    return { handled: true };
  }
  if (cmd === '/visualize' || cmd === '/viz') {
    clearInput();
    const refinement = (arg || '').trim();
    window.G0DVisualizer?.open(selectedId, { autoGenerate: true, instruction: refinement });
    return { handled: true };
  }
  if (cmd === '/browser') {
    clearInput();
    const sub = (arg || '').trim().toLowerCase();
    if (sub === 'window' || sub === 'visible' || sub === 'popout') {
      window.G0DBrowserLive?.open();
      window.G0DBrowserLive?.setWindowMode(true, { persist: false });
    } else if (sub === 'headless' || sub === 'mirror') {
      window.G0DBrowserLive?.open();
      window.G0DBrowserLive?.setWindowMode(false, { persist: false });
    } else if (sub === 'close' || sub === 'stop') {
      window.G0DBrowserLive?.stopSession();
    } else {
      window.G0DBrowserLive?.toggle();
    }
    return { handled: true };
  }
  if (cmd === '/harness' || cmd === '/harnesses' || (cmd === '/conclave' && /^harness(es)?$/i.test(arg))) {
    const target = cmd === '/conclave' ? '' : arg.toLowerCase();
    const app = new Map([['codex', 'codex-cli'], ['claude', 'claude-code'], ['claude code', 'claude-code'], ['antigravity', 'antigravity-cli']]).get(target);
    if (target && !app) {
      toast('Use /harness codex, /harness claude or /harness antigravity. Write your message in Connected apps.');
      return { handled: true };
    }
    clearInput();
    window.G0DConclave?.open({ lens: 'apps', fromSidebar: true });
    if (app) window.G0DNativeApps?.choose(app);
    return { handled: true };
  }
  if (cmd === '/conclave' || cmd === '/swarm') {
    const sub = arg.trim();
    if (!sub) {
      clearInput();
      window.G0DConclave?.toggle();
      return { handled: true };
    }
    if (/^(demo|preview)$/i.test(sub)) { clearInput(); window.G0DConclave?.open({ demo: true }); return { handled: true }; }
    if (/^(cards|timeline|stage|roster)$/i.test(sub)) { clearInput(); window.G0DConclave?.open({ lens: sub.toLowerCase() }); return { handled: true }; }
    if (/^(builder|forge)$/i.test(sub)) { clearInput(); window.G0DConclave?.open({ lens: 'roster' }); window.G0DConclave?.openBuilder(null); return { handled: true }; }
    // Direct 1-command launch: `/conclave <any long-form mission>` auto-picks specialists and runs native multi-round Conclave 2.0!
    clearInput();
    window.G0DConclave?.open({ lens: 'stage' });
    const rec = window.G0DConclave?.recommendTeam ? window.G0DConclave.recommendTeam(sub) : { agents: ['explore', 'analyst', 'strategist'], mode: 'parallel' };
    if (typeof window.launchNativeConclave === 'function') {
      void window.launchNativeConclave({ mission: sub, agents: rec.agents, mode: rec.mode });
      return { handled: true };
    }
    const built = window.G0DConclave?.buildMissionPrompt ? window.G0DConclave.buildMissionPrompt(sub) : sub;
    return { handled: false, overrideMessage: built };
  }
  if (cmd === '/save-skill') {
    if (!task) { composerErrors.set(key, 'Select a task before running /save-skill.'); renderComposer(); return { handled: true }; }
    clearInput();
    await saveTaskAsSkillAction(task, arg.trim());
    return { handled: true };
  }
  if (cmd === '/benchmark') {
    clearInput();
    openBenchmark();
    return { handled: true };
  }
  if (cmd === '/clear' || cmd === '/new') {
    clearInput();
    newConversation();
    return { handled: true };
  }
  const matchedSkill = (state.skills || []).find(s => (s.command || `/${s.name}`).toLowerCase() === cmd || `/${s.name}`.toLowerCase() === cmd);
  if (matchedSkill && matchedSkill.body) {
    let expanded = matchedSkill.body;
    if (expanded.includes('$ARGUMENTS')) {
      expanded = expanded.replaceAll('$ARGUMENTS', arg);
    } else if (arg) {
      expanded = `${expanded}\n\n${arg}`;
    }
    return { handled: false, overrideMessage: expanded.trim() };
  }
  if (/^\/[a-z][a-z0-9_-]*$/i.test(cmd) && !arg && trimmed.split(/\s+/).length === 1) {
    clearInput();
    composerErrors.set(key, `Unknown command "${cmd}". Type /help or press / to see available commands.`);
    toast(`Unknown command ${cmd} — type /help for commands.`);
    renderComposer();
    return { handled: true };
  }
  return { handled: false };
}

function closeAllRightDocks({ except = null } = {}) {
  if (except !== 'artifact') closeArtifactDock({ recordDismiss: false });
  if (except !== 'code') window.closeChatCode?.();
  if (except !== 'conclave' && window.G0DConclave?.isOpen?.()) window.G0DConclave.close();
  if (except !== 'browser' && window.G0DBrowserLive?.isOpen?.()) window.G0DBrowserLive.close();
  if (except !== 'visualizer' && window.G0DVisualizer?.isOpen?.()) window.G0DVisualizer.close();
  if (except !== 'inspector' && document.body.classList.contains('inspector-open')) {
    document.body.classList.remove('inspector-open');
    syncPanels();
  }
  if (except && window.innerWidth <= 1220 && !document.body.classList.contains('sidebar-collapsed')) {
    setSidebar(false);
  }
}
window.closeAllRightDocks = closeAllRightDocks;
window.launchNativeConclave = async function launchNativeConclave({ mission, agents, personas = [], autoCast = false, mode = 'parallel', formationName = null, workflowId = null, workflowAssignments = {}, specialistCount } = {}) {
  const cleanMission = String(mission || '').trim();
  if (!cleanMission) return false;
  if ($('#connection') && !$('#connection').classList.contains('online')) {
    toast('Server is offline — reconnect before launching a Conclave.');
    return false;
  }
  const avail = typeof newConversationProviders === 'function' ? newConversationProviders() : [];
  if (!selectedId && !avail.length) {
    toast('Connect at least one AI provider in Settings → Models before launching a Conclave.');
    return false;
  }
  const activeTask = selectedId && selectedData?.task?.id === selectedId ? selectedData.task : null;
  if (activeTask && (ACTIVE.has(activeTask.status) || activeTask.status === 'cancelled' || activeTask.draining || isCrewBusy(activeTask))) {
    toast('Current task is busy or unavailable — start a new chat or wait a moment.');
    return false;
  }
  try {
    const res = await api('/api/conclave/run', {
      method: 'POST',
      body: JSON.stringify({
        ...(selectedId ? { taskId: selectedId } : { providerIds: avail }),
        mission: cleanMission,
        agents: Array.isArray(agents) && agents.length ? agents : ['explore', 'analyst', 'strategist'],
        ...(Array.isArray(personas) && personas.length ? { personas } : {}),
        ...(autoCast ? { autoCast: true } : {}),
        mode,
        ...(formationName ? { formationName } : {}),
        ...(workflowId ? { workflowId, workflowAssignments, specialistCount } : {}),
      }),
    });
    if (res?.task?.id) {
      if (res.task.id !== selectedId) {
        state.tasks = [res.task, ...(state.tasks || []).filter(t => t.id !== res.task.id)];
        await selectTask(res.task.id);
      } else {
        await refresh();
      }
      window.G0DConclave?.open?.({ lens: 'stage' });
      window.G0DConclave?.syncTask?.(res.task);
    }
    return true;
  } catch (err) {
    toast(err?.message || 'Could not launch Conclave.');
    return false;
  }
};
window.launchBlindRace = async function launchBlindRace(mission) {
  const cleanMission = String(mission || '').trim();
  if (!cleanMission) return false;
  if ($('#connection') && !$('#connection').classList.contains('online')) {
    toast('Server is offline — reconnect before launching a Blind Race.');
    return false;
  }
  const avail = typeof newConversationProviders === 'function' ? newConversationProviders() : [];
  if (!avail.length) {
    toast('Connect at least one AI provider in Settings → Models before launching a Blind Race.');
    return false;
  }
  try {
    const routerRes = await api('/api/router', {
      method: 'PATCH',
      body: JSON.stringify({ mode: 'auto_arena' }),
    });
    if (routerRes?.settings) state.router = routerRes.settings;
    else state.router = { ...(state.router || {}), mode: 'auto_arena' };
    renderComposer();
    const preferences = RecoveryUI.preferences();
    const { task } = await api('/api/conversations', {
      method: 'POST',
      body: JSON.stringify({
        objective: cleanMission,
        providerIds: avail,
        generation: generationDefaults(),
        persona: preferences.persona || 'plinian',
        effort: draftEffort,
        policy: RecoveryUI.policy(null),
        planMode: false,
      }),
    });
    if (task?.id) {
      state.tasks = [task, ...(state.tasks || []).filter(t => t.id !== task.id)];
      await selectTask(task.id);
      window.G0DConclave?.open?.({ lens: 'stage' });
      window.G0DConclave?.syncTask?.(task);
      await api(`/api/tasks/${encodeURIComponent(task.id)}/run`, { method: 'POST', body: '{}' });
      await refresh();
    }
    return true;
  } catch (err) {
    toast(err?.message || 'Could not launch Blind Conclave Race.');
    return false;
  }
};
window.submitConclaveMission = function submitConclaveMission(promptText) {
  const input = $('#composer-input');
  const form = $('#composer-form');
  const sendBtn = $('#composer-send');
  if (!input || !promptText) return false;
  if ($('#connection') && !$('#connection').classList.contains('online')) {
    toast('Server is offline — reconnect before launching a Conclave.');
    return false;
  }
  const key = selectedId || 'welcome';
  if (!selectedId) {
    const avail = typeof newConversationProviders === 'function' ? newConversationProviders() : [];
    if (!avail.length) {
      toast('Connect at least one AI provider in Settings → Models before launching a Conclave.');
      return false;
    }
  } else {
    const task = selectedData?.task;
    if (!task || task.id !== selectedId || task.status === 'cancelled' || task.draining || task.sourceBusy || sourceActionBusy || isCrewBusy(task) || messageBusyTasks.has(key) || actionBusy) {
      toast('Current task is busy or unavailable — start a new chat or wait a moment.');
      return false;
    }
  }
  const prevValue = input.value;
  input.value = String(promptText);
  input.dispatchEvent(new Event('input', { bubbles: true }));
  if (sendBtn?.disabled) {
    input.value = prevValue;
    input.dispatchEvent(new Event('input', { bubbles: true }));
    toast('Composer is currently unavailable to send — check your connected model or task state.');
    return false;
  }
  if (form?.requestSubmit) {
    form.requestSubmit();
    return true;
  }
  input.focus();
  return false;
};

function closeQuickCommandsPopover() {
  const pop = $('#commands-popover');
  const btn = $('#composer-commands');
  if (pop) pop.classList.add('hidden');
  if (btn) btn.setAttribute('aria-expanded', 'false');
}

function closeAllPopovers(exceptId = null) {
  if (exceptId !== 'commands-popover') closeQuickCommandsPopover();
  if (exceptId !== 'theme-popover') {
    $('#theme-popover')?.classList.add('hidden');
    $('#theme-toggle')?.setAttribute('aria-expanded', 'false');
  }
  if (exceptId !== 'overseer-popover') {
    $('#overseer-popover')?.classList.add('hidden');
    $('#overseer-toggle')?.setAttribute('aria-expanded', 'false');
  }
  if (exceptId !== 'notifications-popover') {
    $('#notifications-popover')?.classList.add('hidden');
    $('#notifications-toggle')?.setAttribute('aria-expanded', 'false');
  }
  if (exceptId !== 'ultra-popover') {
    closeUltraPopover();
  }
  if (exceptId !== 'effort-popover') {
    $('#effort-popover')?.classList.add('hidden');
    $('#composer-effort')?.setAttribute('aria-expanded', 'false');
  }
  if (exceptId !== 'context-popover') {
    $('#context-popover')?.classList.add('hidden');
    $('#composer-context-mode')?.setAttribute('aria-expanded', 'false');
  }
  if (exceptId !== 'permissions-popover') {
    $('#permissions-popover')?.classList.add('hidden');
    $('#composer-permissions')?.setAttribute('aria-expanded', 'false');
  }
  if (exceptId !== 'project-popover') {
    $('#project-popover')?.classList.add('hidden');
    $('#composer-project')?.setAttribute('aria-expanded', 'false');
  }
  if (exceptId !== 'welcome-dash-popover') {
    $('#welcome-dash-popover')?.classList.add('hidden');
    $('#welcome-dash-customize-btn')?.setAttribute('aria-expanded', 'false');
    if (typeof syncDashCustomizeState === 'function') syncDashCustomizeState();
  }
  if (exceptId !== 'network-popover') {
    $('#network-popover')?.classList.add('hidden');
    $('#header-airgap-pill')?.setAttribute('aria-expanded', 'false');
  }
  if (exceptId !== 'composer-options') {
    setComposerOptionsOpen(false);
  }
}
window.closeAllPopovers = closeAllPopovers;

function dismissDrawers() {
  let changed = false;
  if (document.body.classList.contains('sidebar-open')) {
    document.body.classList.remove('sidebar-open');
    changed = true;
  }
  if (narrowLayout.matches && document.body.classList.contains('inspector-open')) {
    document.body.classList.remove('inspector-open');
    changed = true;
  }
  closeAllPopovers();
  if (changed) syncPanels();
}

function syncPanels() {
  const previousFocus = document.activeElement;
  if (!narrowLayout.matches && document.body.classList.contains('sidebar-open')) {
    document.body.classList.remove('sidebar-open');
  }
  const sidebarOpen = narrowLayout.matches ? document.body.classList.contains('sidebar-open') : !document.body.classList.contains('sidebar-collapsed');
  const inspectorOpen = document.body.classList.contains('inspector-open');
  $('#sidebar-toggle')?.setAttribute('aria-expanded', String(sidebarOpen));
  const panelButton = $('#inspector-toggle');
  if (panelButton) {
    panelButton.setAttribute('aria-expanded', String(inspectorOpen));
    panelButton.dataset.hint = inspectorOpen ? 'Hide panel' : 'Show panel';
    panelButton.setAttribute('aria-label', inspectorOpen ? 'Hide right panel' : 'Show right panel');
  }
  const sidebar = $('#sidebar'), inspector = $('#inspector');
  if (sidebar) { sidebar.inert = !sidebarOpen; sidebar.setAttribute('aria-hidden', String(!sidebarOpen)); }
  if (inspector) { inspector.inert = !inspectorOpen; inspector.setAttribute('aria-hidden', String(!inspectorOpen)); }
  const modalDrawer = narrowLayout.matches && (sidebarOpen || inspectorOpen);
  $('.app-header').inert = modalDrawer;
  $('#main-content').inert = modalDrawer;
  for (const [panel, open] of [[sidebar, sidebarOpen], [inspector, inspectorOpen]]) {
    if (narrowLayout.matches && open) { panel.setAttribute('role', 'dialog'); panel.setAttribute('aria-modal', 'true'); }
    else { panel.removeAttribute('role'); panel.removeAttribute('aria-modal'); }
  }
  $('#sidebar-backdrop').setAttribute('aria-label', inspectorOpen ? 'Close task details' : 'Close sidebar');
  setVisible('#sidebar-backdrop', modalDrawer);
  if (!$('dialog[open]')) {
    const drawer = modalDrawer ? (inspectorOpen ? inspector : sidebar) : null;
    if (drawer && !drawer.contains(previousFocus)) (inspectorOpen ? $('#inspector-close') : $('#new-thread'))?.focus();
    else if (!sidebarOpen && sidebar.contains(previousFocus)) $('#sidebar-toggle')?.focus();
    else if (!inspectorOpen && inspector.contains(previousFocus)) $('#inspector-toggle')?.focus();
  }
}

function setSidebar(open) {
  if (narrowLayout.matches) {
    document.body.classList.toggle('sidebar-open', open);
    if (open) document.body.classList.remove('inspector-open');
  } else document.body.classList.toggle('sidebar-collapsed', !open);
  syncPanels();
  if (narrowLayout.matches) (open ? $('#new-thread') : $('#sidebar-toggle'))?.focus();
}

function setInspector(open, focus = false) {
  if (open) {
    closeAllRightDocks({ except: 'inspector' });
  }
  document.body.classList.toggle('inspector-open', open);
  if (open && narrowLayout.matches) document.body.classList.remove('sidebar-open');
  syncPanels();
  if (focus || narrowLayout.matches) (open ? $('#inspector-close') : $('#inspector-toggle'))?.focus();
}

const dirtyTabs = { activity: false, changes: false, files: false };

function flushDirtyTab(name) {
  if (!selectedData?.task || !dirtyTabs[name]) return;
  dirtyTabs[name] = false;
  if (name === 'activity') renderActivity(selectedData.events || [], selectedData.eventCount ?? (selectedData.events || []).length);
  else if (name === 'changes') renderChanges(selectedData.diff || []);
  else if (name === 'files') renderFiles(selectedData.files || []);
}

function rememberTaskScroll() {
  const scroller = $('#task-content');
  if (!scroller || !selectedId || selectedData?.task?.id !== selectedId) return;
  tabScrollPositions.set(`${selectedId}:${currentTab}`, (currentTab === 'timeline' ? scroller : $('#panel-' + currentTab)).scrollTop);
  if (currentTab === 'timeline') {
    tabScrollPositions.set(`${selectedId}:follow-latest`, scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < 95);
  }
}

function restoreTaskScroll(taskId, scroller) {
  const saved = tabScrollPositions.get(`${taskId}:${currentTab}`);
  const follow = currentTab === 'timeline' && tabScrollPositions.get(`${taskId}:follow-latest`) !== false;
  scroller.scrollTop = follow ? scroller.scrollHeight : (typeof saved === 'number' ? saved : 0);
  if (currentTab === 'timeline') autoFollowPinned = follow;
}

function chooseTab(name, { rememberScroll = true } = {}) {
  if (!['timeline', 'changes', 'files', 'checks', 'commands', 'activity'].includes(name)) return;
  const scroller = $('#task-content');
  const scopeKey = selectedId || 'welcome';
  const changed = currentTab !== name;
  if (changed && rememberScroll) rememberTaskScroll();
  currentTab = name;
  document.body.dataset.workspaceTab = name;
  if (changed && artifactDockState.open && artifactDockState.session) setReviewPreviewHidden(name !== 'timeline');
  $$('.workspace-tab').forEach((element) => { const active = element.dataset.tab === name; element.classList.toggle('active', active); element.setAttribute('aria-selected', String(active)); element.tabIndex = active ? 0 : -1; });
  const viewsMenu = $('#task-views-menu');
  const viewsLabel = $('#task-views-label');
  if (viewsLabel) viewsLabel.textContent = name === 'timeline' ? 'Views' : name === 'commands' ? 'Terminal' : humanize(name);
  if (viewsMenu) {
    viewsMenu.classList.toggle('is-alt-view', name !== 'timeline');
    viewsMenu.open = false;
  }
  ['timeline', 'changes', 'files', 'checks', 'commands', 'activity'].forEach((tab) => setVisible(`#panel-${tab}`, tab === 'timeline' || tab === name));
  codingPane.sync();
  flushDirtyTab(name);
  scroller?.setAttribute('aria-label', 'Conversation content');
  if (changed && scroller && rememberScroll) {
    if (name !== 'timeline') {
      const saved = tabScrollPositions.get(`${scopeKey}:${name}`);
      $('#panel-' + name).scrollTop = typeof saved === 'number' ? saved : 0;
    }
  }
  updateLatestButton();
}

/** A message that could not be sent goes back into the box, before anything typed since. */
function returnUnsentText(key, raw) {
  const input = composerScope === key ? $('#composer-input') : null, typed = input ? input.value : composerDrafts.get(key) || '';
  const text = !typed.trim() || typed === raw ? raw : `${raw}\n\n${typed}`;
  saveComposerDraft(key, text);
  if (input && input.value !== text) { input.value = text; resizeComposer(); }
}

/** Start a chat with text the app wrote. What waits on the home page is neither sent nor lost. @param {string} text */
function askInNewChat(text) {
  const input = $('#composer-input');
  if (!selectedId) captureComposerDraft();
  const waiting = { text: composerDrafts.get('welcome') || '', files: selectedId ? stashedAttachments.get('welcome') : composerAttachments.length || composerFileAttachments.length ? { media: composerAttachments, files: composerFileAttachments } : null };
  if (selectedId) { captureComposerDraft(); switchComposerAttachments(selectedId, null); }
  stashedAttachments.delete('welcome');
  newConversation({ discard: true });
  const version = selectionVersion;
  input.value = text;
  input.dispatchEvent(new Event('input', { bubbles: true }));
  input.focus();
  $('#composer-form')?.requestSubmit?.();
  if (!waiting.text && !waiting.files) return;
  const giveBack = (tries = 0) => {
    if (selectionVersion === version && tries < 240 && (messageBusyTasks.has('welcome') || input.value === text)) return void setTimeout(giveBack, 250, tries + 1);
    if (composerScope === 'welcome') {
      if (input.value.trim() && input.value !== waiting.text) { returnUnsentText('welcome', waiting.text); return; }
      input.value = waiting.text; resizeComposer();
      if (waiting.files) { composerAttachments = waiting.files.media; composerFileAttachments = waiting.files.files; renderComposerAttachments(); }
    } else if (waiting.files) stashedAttachments.set('welcome', waiting.files);
    if (waiting.text && !composerDrafts.get('welcome')) saveComposerDraft('welcome', waiting.text, { immediate: true });
  };
  setTimeout(giveBack, 250);
}

function newConversation({ keepPendingProject = false, discard = false, deleted = null } = {}) {
  codingPane.reset();
  if (typeof closeAllPopovers === 'function') closeAllPopovers();
  rememberTaskScroll();
  window.G0DLoops?.close?.({ silent: true });
  window.G0DSplit?.close?.();
  window.closeChatCode?.();
  if (document.body.classList.contains('inspector-open')) setInspector(false);
  lastDetectedArtifact = null;
  closeArtifactDock({ recordDismiss: false });
  composerAutocompleteState.hide?.();
  if (!keepPendingProject && pendingProject) {
    pendingProject = null;
    pendingProjectPreview = null;
    pendingProjectPreviewSeq += 1;
    try { localStorage.removeItem(PENDING_PROJECT_KEY); } catch {}
  }
  window.G0DDictation?.flushAndStop?.();
  // Coming from another chat, a first message that was typed earlier is still waiting here. On the home page itself, New chat starts over.
  const returning = Boolean(selectedId || deleted) && !discard;
  if (deleted) saveComposerDraft(deleted, '');
  else if (returning) captureComposerDraft();
  const waiting = returning ? composerDrafts.get('welcome') || '' : '';
  if (typeof switchComposerAttachments === 'function' && returning) { switchComposerAttachments(selectedId || deleted, 'welcome'); if (deleted) stashedAttachments.delete(deleted); }
  else if (typeof clearComposerAttachments === 'function') clearComposerAttachments();
  composerScope = 'welcome';
  if (!waiting) saveComposerDraft('welcome', '');
  const composerEl = $('#composer-input');
  if (composerEl) { composerEl.value = waiting; resizeComposer(); }
  disconnectStream();
  welcomeRequested = true;
  draftShellNetwork = false;
  selectedId = null;
  selectedData = null;
  selectionVersion += 1;
  detailSignature = '';
  const selIdEl = $('#selected-id');
  if (selIdEl) delete selIdEl.dataset.fullId;
  routeDirty = false;
  commitFormOpen = false;
  splitPaneFile = null;
  diffCommentTarget = null;
  fileJumpTarget = null;
  try { localStorage.setItem('g0dc0d3.selectedTask', 'welcome'); } catch { /* Optional preference. */ }
  chooseTab('timeline');
  renderTasks();
  renderEmpty();
  syncSecurityPostureChrome();
  window.G0DConclave?.syncTask(null);
  window.G0DBrowserLive?.syncTask?.(null);
  window.G0DVisualizer?.onTaskChanged?.(null);
  loadSkills(null);
  if (narrowLayout.matches) setSidebar(false);
  $('#composer-input')?.focus();
}

// Reserve every file's wrapper, then give short files their full share before
// dividing the remaining space among long ones. Keep the original file order.
function planFileAttachments(message) {
  let remaining = state.attachmentLimits.messageChars - (message ? message.length + 2 : 0);
  const blocks = composerFileAttachments.map((file, index) => {
    const name = file.name.replace(/["<>]/g, '');
    const info = file.meta.replace(/["<>]/g, '');
    const header = `<attached_file name="${name}" info="${info}">\n`;
    const footer = '\n</attached_file>';
    remaining -= (index ? 2 : 0) + header.length + footer.length;
    return { file, header, footer, length: file.content.length };
  });
  const sorted = [...blocks].sort((a,b) => a.length - b.length);
  for (const [i, block] of sorted.entries()) {
    block.length = Math.min(block.length, Math.max(0, Math.floor(remaining / (blocks.length - i))));
    remaining -= block.length;
  }
  return blocks;
}

function composeOutgoingMessage(message) {
  if (!composerFileAttachments.length) return message;
  const blocks = planFileAttachments(message).map(({file, header, length, footer}) => {
    const marker = '\n[…excerpt: remaining file content not included…]';
    const content = length === file.content.length ? file.content :
      safeTextPrefix(file.content, Math.max(0, length - marker.length)) + marker;
    return header + content + footer;
  });
  return [message, ...blocks].filter(Boolean).join('\n\n');
}

async function submitMessage(event) {
  event.preventDefault();
  setComposerOptionsOpen(false);
  if ($('#composer-send')?.dataset.composerStop === '1' && !$('#composer-input').value.trim()) {
    await taskAction('pause');
    return;
  }
  captureComposerDraft();
  const startSelectedId = selectedId, startVersion = selectionVersion;
  const key = startSelectedId || 'welcome', raw = $('#composer-input').value;
  if (messageBusyTasks.has(key)) return;
  let message = raw.trim();
  if ($('#composer-send').disabled) return;
  const notes = codingPane.pending().slice();
  if (notes.length && !message.startsWith('/')) {
    if (notes.some(item => item.hash !== selectedData?.snapshotHash)) return toast('The files changed. Review or remove outdated comments before sending.');
    message = [message, ...notes.map(item => item.ref + ' ' + item.note)].filter(Boolean).join('\n');
  }
  // Keep local slash commands available. Ordinary drafts stay intact until an explicit send after setup.
  if (!selectedId && !message.startsWith('/') && !newConversationProviders().length) return window.SetupUI.connect();
  if (!message && !composerFileAttachments.length && !composerAttachments.length) return;
  // Lock synchronously before any async slash/expansion await so rapid double-clicks/double-Enter cannot spawn duplicate chats!
  messageBusyTasks.add(key);
  let handoffBusy = false;
  try {
    if (!message && (composerFileAttachments.length || composerAttachments.length)) message = 'Please analyze the attached file(s).';
    const editCommand = /^(?:please\s+)?(?:revise|edit|update|change)\s+(![A-Z][A-Z0-9_-]*\+?)(?:\s+to\s+|\s*:\s*|\s+)([\s\S]+)$/i.exec(message);
    const command = editCommand && promptLibrary.find(item=>item.tag===editCommand[1].toUpperCase());
    if (command) {
      saveComposerDraft(key,''); $('#composer-input').value=''; resizeComposer(); renderComposer();
      await openSettings('prompts');
      editPrompt(promptLibrary.find(item=>item.tag===command.tag) || command);
      $('#prompt-revision').open=true;
      $('#prompt-request').value=editCommand[2];
      $('#prompt-propose').click();
      return;
    }
    const slashResult = await executeSlashCommand(raw);
    if (selectedId !== startSelectedId || selectionVersion !== startVersion) return;
    if (slashResult.handled) return;
    if (slashResult.overrideMessage) message = slashResult.overrideMessage;
    try { message = expandPromptCommand(message, 250000); }
    catch (error) { composerErrors.set(key,error.message); renderComposer(); return; }
    message = composeOutgoingMessage(message);
    if (!selectedId) { handoffBusy = true; await startConversation(raw,message); return; }
    const taskId = selectedId, version = selectionVersion;
    const task = selectedData?.task;
    if (task?.id !== taskId || task.draining || isCrewBusy(task) || task.status === 'cancelled') return;
    handoffBusy = true;
  } finally {
    if (!handoffBusy) { messageBusyTasks.delete(key); renderComposer(); }
  }
  const taskId = selectedId, version = selectionVersion;
  const task = selectedData?.task;
  const nextAttachments = composerAttachments.length ? composerAttachments.slice() : null;
  const deliveryMode = $('#composer-delivery')?.value || 'queue';
  const sameAttachments = (a, b) => {
    const la = a || [], lb = b || [];
    return la.length === lb.length && la.every((item, idx) => item.name === lb[idx].name && item.dataUrl === lb[idx].dataUrl);
  };
  let submission = messageSubmissions.get(key);
  if (!submission || submission.message !== message || submission.mode !== deliveryMode || !sameAttachments(submission.attachments, nextAttachments)) {
    submission = { message, messageId: crypto.randomUUID(), mode: deliveryMode, ...(nextAttachments ? { attachments: nextAttachments } : {}) };
    messageSubmissions.set(key, submission);
  }
  composerErrors.delete(key);
  // Optimistically clear composer input & draft immediately on submit so sent text never lingers or leaks
  saveComposerDraft(key, '');
  if (composerScope === key) {
    const inp = $('#composer-input');
    if (inp) { inp.value = ''; resizeComposer(); }
  }
  renderControls(task);
  renderComposer();
  try {
    // The runtime grants follow-up headroom only for automatic budgets.
    const buildIntent = task.workspaceKind === 'conversation' && /^(?:\/build(?:\s|$)|let[’']?s build this\b(?:[.!?…\s]*$|[:,—]\s*))/i.test(message);
    const destination = buildIntent ? `/api/conversations/${encodeURIComponent(taskId)}/build-intent` : `/api/tasks/${encodeURIComponent(taskId)}/message`;
    const response = await api(destination, { method: 'POST', body: JSON.stringify(submission) });
    if (!raw.trim().startsWith('/')) codingPane.sent(notes);
    messageSubmissions.delete(key);
    if (response?.parallel) toast('Parallel sidecar started — running alongside main agent.');
    sentComposerAttachments(key);
    if (selectedId === taskId && version === selectionVersion && response.task && selectedData) {
      if (currentTab === 'activity') chooseTab('timeline');
      renderSelected({ ...selectedData, task: response.task }, true, { scrollToBottom: true });
      if (buildIntent) window.openChatCode(response.task, true);
    }
    await refresh();
  } catch (error) {
    composerErrors.set(key, error.message);
    returnUnsentText(key, raw);
  } finally {
    messageBusyTasks.delete(key);
    if (selectedData?.task?.id === taskId) renderControls(selectedData.task);
    renderComposer();
  }
}

function newConversationDefaults() {
  return { generation: generationDefaults(), persona: RecoveryUI.preferences().persona || 'plinian',
    effort: draftEffort, contextMode: draftContextMode, policy: RecoveryUI.policy(null) };
}

function draftExecution() {
  const privacy = state.privacy?.settings;
  const saved = RecoveryUI.preferences();
  const fullAccess = Boolean(saved.fullAccess && saved.executionEnabled && state.executionAvailable && modeAllowsFullAccess(state.permissions?.rules));
  const network = Boolean((draftShellNetwork || (fullAccess && !draftShellOffline)) && state.executionAvailable && privacy && !privacy.privateOnly && !privacy.localOnly && !draftPlanMode);
  const enabled = Boolean(state.executionAvailable && (network || saved.executionEnabled === true));
  return { enabled, network, ...(fullAccess ? { fullAccess } : {}), timeoutMs: 120000 };
}

// Consume before the request so a retry or parallel start cannot reuse the grant.
function takeDraftExecution() {
  const execution = draftExecution();
  draftShellNetwork = draftShellOffline = false;
  return execution;
}

async function projectCopySource(attached) {
  let preview = pendingProjectPreview && pendingProjectPreview.sourceInput === attached.path && pendingProjectPreview.snapshotHash
    ? pendingProjectPreview
    : null;
  if (!preview) {
    const res = await api('/api/workspaces/preview', { method: 'POST', body: JSON.stringify({ sourcePath: attached.path }) });
    preview = { ...res, sourceInput: attached.path };
    if (pendingProject === attached) pendingProjectPreview = preview;
  }
  return { sourcePath: preview.sourcePath, previewHash: preview.snapshotHash };
}

// Create an idle chat for Harnesses without consuming the composer draft,
// routing an objective to a model, or granting a native session.
async function startHarnessProject(attached) {
  if (!attached || attached !== pendingProject || selectedId) throw new Error('Choose a project first.');
  const providerIds = newConversationProviders();
  if (!providerIds.length) throw new Error('Open Connections to connect a model for this project.');
  const version = selectionVersion;
  const copy = attached.mode === 'copy';
  const source = copy ? await projectCopySource(attached) : { workspaceKind: 'conversation' };
  if (attached !== pendingProject || version !== selectionVersion) return;
  const { task } = await api('/api/tasks', { method: 'POST', body: JSON.stringify({
    ...source, ...newConversationDefaults(), providerIds, planMode: draftPlanMode, ...(draftShellNetwork || draftExecution().fullAccess ? { execution: takeDraftExecution() } : {}),
    objective: 'Project chat', autoRun: false, projectChat: true,
  }) });
  if (!copy) {
    try {
      await api(`/api/conversations/${encodeURIComponent(task.id)}/repository`, {
        method: 'POST', body: JSON.stringify({ repository: attached.path }),
      });
    } catch (error) {
      if (version === selectionVersion) await selectTask(task.id, { carryDraft: true });
      toast(`Chat ready. Attach a repository to continue. ${error.message}`);
      return;
    }
  }
  recordRecentProject(attached.path, attached.mode);
  if (version !== selectionVersion || attached !== pendingProject) return;
  setPendingProject(null);
  await selectTask(task.id, { carryDraft: true });
  if (selectedId === task.id && window.G0DConclave?.isOpen()) {
    window.G0DConclave.open({ lens: 'apps' });
    return task.id;
  }
}

async function startConversation(raw, message = raw.trim()) {
  const planMode = draftPlanMode;
  const providerIds = newConversationProviders();
  if (!providerIds.length) {
    messageBusyTasks.delete('welcome');
    renderComposer();
    return window.SetupUI.connect();
  }
  const version = selectionVersion;
  welcomeRequested = true;
  messageBusyTasks.add('welcome');
  composerErrors.delete('welcome');
  saveComposerDraft('welcome', '');
  if (composerScope === 'welcome') {
    const inp = $('#composer-input');
    if (inp) { inp.value = ''; resizeComposer(); }
  }
  renderComposer();
  let createdId;
  try {
    let preferences = {};
    try { preferences = JSON.parse(localStorage.getItem('g0dc0d3.defaults') || '{}'); } catch {}
    const attached = pendingProject?.path ? pendingProject : null;
    if (attached && attached.mode === 'copy') {
      const source = await projectCopySource(attached);
      if (version !== selectionVersion || pendingProject !== attached) throw new Error('Project changed. Review the draft before sending.');
      const { task } = await api('/api/tasks', {
        method: 'POST',
        body: JSON.stringify({
          ...source,
          objective: message,
          providerIds,
          persona: preferences.persona || 'plinian',
          effort: draftEffort,
          contextMode: draftContextMode,
          planMode,
          policy: RecoveryUI.policy(null),
          execution: takeDraftExecution(),
          checks: [],
          ...(composerAttachments.length ? { attachments: composerAttachments.slice() } : {}),
        }),
      });
      createdId = task.id;
      if (version === selectionVersion) draftPlanMode = false;
      recordRecentProject(attached.path, 'copy');
      pendingProject = null;
      pendingProjectPreview = null;
      pendingProjectPreviewSeq += 1;
      try { localStorage.removeItem(PENDING_PROJECT_KEY); } catch {}
      sentComposerAttachments('welcome');
      if (composerDrafts.get('welcome') === raw) saveComposerDraft('welcome', '');
      if (composerScope === 'welcome' && $('#composer-input').value === raw) { $('#composer-input').value = ''; resizeComposer(); }
      state.tasks.unshift(task);
      if (!selectedId && version === selectionVersion) await selectTask(task.id);
      toast(`Started in ${attached.name} (isolated copy).`);
      await refresh();
      return;
    }
    const { task } = await api('/api/conversations', { method: 'POST', body: JSON.stringify({ objective: message, providerIds, ...newConversationDefaults(), answerRace:preferences.answerRace || null, ultraplinian: Boolean(preferences.answerRace), planMode, execution: takeDraftExecution(), ...(composerAttachments.length ? { attachments: composerAttachments.slice() } : {}) }) });
    createdId = task.id;
    if (version === selectionVersion) draftPlanMode = false;
    if (attached && attached.mode === 'worktree') {
      try {
        await api(`/api/conversations/${encodeURIComponent(task.id)}/repository`, { method: 'POST', body: JSON.stringify({ repository: attached.path }) });
        recordRecentProject(attached.path, 'worktree');
      } catch (wtErr) {
        toast(`Chat started — worktree note: ${wtErr.message}`);
      }
      pendingProject = null;
      pendingProjectPreview = null;
      pendingProjectPreviewSeq += 1;
      try { localStorage.removeItem(PENDING_PROJECT_KEY); } catch {}
    }
    sentComposerAttachments('welcome');
    if (composerDrafts.get('welcome') === raw) saveComposerDraft('welcome', '');
    if (composerScope === 'welcome' && $('#composer-input').value === raw) { $('#composer-input').value = ''; resizeComposer(); }
    state.tasks.unshift(task);
    if (!selectedId && version === selectionVersion) await selectTask(task.id);
    const runRes = await api(`/api/tasks/${encodeURIComponent(task.id)}/run`, { method: 'POST', body: '{}' });
    if (runRes?.task && selectedId === task.id && selectedData?.task?.id === task.id) {
      selectedData = { ...selectedData, task: runRes.task };
      renderControls(runRes.task);
      renderComposer();
      manageStream(runRes.task);
    }
    await refresh();
  } catch (error) {
    composerErrors.set(createdId || 'welcome', error.message);
    if (!createdId) {
      returnUnsentText('welcome', raw);
    }
  } finally {
    messageBusyTasks.delete('welcome');
    syncSecurityPostureChrome();
    renderComposer();
  }
}

function openModels() {
  if (!selectedId && !state.veniceConnectionId && !selectableModels(null).length) return window.SetupUI.connect();
  return openModelPicker(selectedId, $('#composer-model'));
}
let veniceRefreshing = false;
let veniceCatalogRequest = 0;
let manualCatalogLoad = null;
async function loadVeniceCatalog(force = false) {
  // A cached request from the picker must not supersede an explicit refresh.
  // A new account or privacy setting still starts an independent request.
  const connection = veniceCatalogConnection;
  if (manualCatalogLoad && manualCatalogLoad.connection === connection) return manualCatalogLoad.promise;
  const request = ++veniceCatalogRequest;
  veniceRefreshing = force;
  manualCatalogLoad = null;
  if (force) {
    renderVeniceCatalog();
    if ($('#model-picker')?.open) renderModelPicker();
  }
  const promise = fetchVeniceCatalog(force, request, connection);
  if (force) manualCatalogLoad = { connection, promise };
  return promise;
}
async function fetchVeniceCatalog(force, request, connection) {
  const current = () => request === veniceCatalogRequest && connection === veniceCatalogConnection;
  try {
    const catalog = await api('/api/providers/venice-models' + (force ? '?refresh=1' : ''));
    if (current()) veniceCatalog = catalog;
  } catch (error) {
    if (current()) veniceCatalog = { ...veniceCatalog, connected: Boolean(state.veniceConnectionId), stale: true, warning: error.message };
  } finally {
    if (force && request === veniceCatalogRequest) {
      veniceRefreshing = false;
      manualCatalogLoad = null;
    }
  }
  renderVeniceCatalog();
  if ($('#model-picker')?.open) renderModelPicker();
  if ($('#settings-dialog')?.open) renderModelSettings();
  renderComposer();
}
function renderVeniceCatalog() {
  // The composer can load the catalog before the deferred Settings UI mounts.
  const section = $('#venice-browser');
  if (!section || typeof renderRaceOptions !== 'function') return;
  const task = typeof settingsTask === 'function' ? settingsTask() : (settingsTaskId ? selectedData?.task : null);
  renderRaceOptions(task);
  const saved = task ? taskProviders(task) : newConversationProviders();
  const primary = task?.pendingProviders?.[0] || task?.providerId || saved[0];
  const backup = $('#venice-backup');
  section.hidden = !veniceCatalog.connected;
  $('#venice-backup-options').hidden = !catalogId(primary) || Boolean(task?.pendingProviders?.length);
  $('#venice-refresh').disabled = veniceRefreshing || Boolean(state.privacy?.settings?.localOnly);
  $('#venice-refresh').textContent = veniceRefreshing ? 'Refreshing…' : 'Refresh catalog';
  const backups = veniceCatalog.models.filter(m => m.id !== primary);
  const key = JSON.stringify(backups.map(m => [m.id,m.label]));
  if (settingsListContents.get(backup) !== key) {
    backup.replaceChildren(new Option('None',''), ...backups.map(m => new Option(m.label || m.model,m.id)));
    settingsListContents.set(backup,key);
  }
  backup.value = backups.some(m => m.id === saved[1]) ? saved[1] : '';
  backup.disabled = routeBusy || !catalogId(primary) || Boolean(modelSelectionLock(task));
  setText('#venice-count', [veniceCatalog.models.length + ' models available', veniceCatalog.warning].filter(Boolean).join(' · '));
  if (section.hidden || !$('#settings-dialog')?.open || modelsSubtab !== 'catalog') return;
  const list = $('#venice-list');
  const query = $('#unified-catalog-search').value.trim().toLowerCase();
  const lock = modelSelectionLock(task);
  const rows = selectableModels(task).filter(m => (catalogId(m.id) || m.catalogProvider === 'venice' || m.id === state.veniceConnectionId || m.id.startsWith('venice:')) && modelMatchesQuery(m, query));
  const html = rows.map(m => {
    const current = m.id === primary;
    const reason = lock || modelEligibilityReason(m, task);
    const label = m.label || m.model;
    const detail = [m.model, ...modelMediaLabels(m), reason].filter(Boolean).join(' · ');
    return `<div class="openrouter-row${current ? ' is-added' : ''}"><div class="openrouter-row-info"><strong>${escapeHTML(label)}</strong><small>${escapeHTML(detail)}</small></div>
      <button type="button" class="button button-secondary openrouter-row-btn" data-venice-use="${escapeHTML(m.id)}" aria-label="${current ? 'Selected' : 'Use'} ${escapeHTML(label)}" ${current || reason || routeBusy ? 'disabled' : ''}>${current ? 'Selected' : 'Use'}</button></div>`;
  }).join('') || '<p class="field-help">' + (query ? 'No matching Venice models.' : 'No Venice models available under the current settings.') + '</p>';
  if (settingsListContents.get(list) !== html) {
    list.innerHTML = html;
    settingsListContents.set(list, html);
  }
}
async function loadOpenRouterCatalog(force = false) {
  if (force) {
    openrouterRefreshBusy = true;
    renderOpenRouterCatalog();
  }
  try {
    openrouterCatalog = await api('/api/providers/openrouter-models' + (force ? '?refresh=1' : ''));
  } catch (error) { openrouterCatalog = { ...openrouterCatalog, warning: error.message }; }
  finally {
    if (force) openrouterRefreshBusy = false;
  }
  renderOpenRouterCatalog();
  if ($('#model-picker')?.open) renderModelPicker();
  if ($('#settings-dialog')?.open) renderModelSettings();
}
function formatOpenRouterPrice(pricing) {
  if (!pricing || !Number.isFinite(pricing.inputPer1M) || !Number.isFinite(pricing.outputPer1M)) return '';
  if (pricing.inputPer1M === 0 && pricing.outputPer1M === 0) return 'Free';
  const fmt = v => v < 0.01 ? v.toFixed(4).replace(/0+$/, '').replace(/\.$/, '') : v < 1 ? v.toFixed(2).replace(/0+$/, '').replace(/\.$/, '') : v.toFixed(2).replace(/\.00$/, '');
  return `$${fmt(pricing.inputPer1M)} / $${fmt(pricing.outputPer1M)}`;
}
function formatOpenRouterContext(ctx) {
  if (!Number.isFinite(ctx) || ctx <= 0) return '';
  return ctx >= 1000000 ? `${(ctx / 1000000).toFixed(ctx % 1000000 === 0 ? 0 : 1)}M` : `${Math.round(ctx / 1000)}k`;
}
function renderOpenRouterCatalog() {
  const section = $('#openrouter-browser');
  if (!section) return;
  section.hidden = !openrouterCatalog.connected;
  if (!openrouterCatalog.connected) return;
  const refreshBtn = $('#openrouter-refresh');
  if (refreshBtn) {
    refreshBtn.disabled = openrouterRefreshBusy;
    refreshBtn.textContent = openrouterRefreshBusy ? 'Refreshing…' : 'Refresh catalog';
  }
  const registeredSet = new Set(
    state.providers
      .filter(p => p.id?.startsWith('openrouter:') && p.available !== false)
      .map(p => p.model)
      .filter(Boolean)
  );
  const models = Array.isArray(openrouterCatalog.models) ? openrouterCatalog.models : [];
  const addedCount = registeredSet.size || (openrouterCatalog.registered?.length || 0);
  setText('#openrouter-count', [
    `${models.length} models available on OpenRouter`,
    `${addedCount} added`,
    openrouterCatalog.warning
  ].filter(Boolean).join(' · '));
  const query = openrouterFilter.trim().toLowerCase();
  const filtered = query
    ? models.filter(m => `${m.name || ''} ${m.model || ''} ${m.id || ''}`.toLowerCase().includes(query))
    : models.slice().sort((a, b) => {
        const aReg = registeredSet.has(a.model) ? 0 : 1;
        const bReg = registeredSet.has(b.model) ? 0 : 1;
        if (aReg !== bReg) return aReg - bReg;
        const aIq = Number(a.meta?.intelligence ?? 0);
        const bIq = Number(b.meta?.intelligence ?? 0);
        if (bIq !== aIq) return bIq - aIq;
        return (a.name || a.model).localeCompare(b.name || b.model);
      });
  const limit = 60;
  const visible = filtered.slice(0, limit);
  const listEl = $('#openrouter-list');
  if (!listEl) return;
  if (!visible.length) {
    listEl.innerHTML = `<p class="field-help">${query ? 'No matching OpenRouter models. You can still paste any slug in “Add any model ID” above.' : 'No OpenRouter models loaded yet. Click Refresh catalog.'}</p>`;
    return;
  }
  const rows = visible.map(m => {
    const isAdded = registeredSet.has(m.model);
    const busy = openrouterBusyModel === m.model;
    const price = formatOpenRouterPrice(m.pricing);
    const ctx = formatOpenRouterContext(m.contextWindow);
    const metaParts = [m.model, ctx ? `${ctx} ctx` : '', price].filter(Boolean).join(' · ');
    const actions = isAdded
      ? `<button type="button" class="button button-secondary openrouter-row-btn" data-or-use="${escapeHTML(m.id)}" ${busy || routeBusy ? 'disabled' : ''}>Use</button>${addedCount > 1 ? `<button type="button" class="button button-quiet openrouter-row-btn" data-or-remove="${escapeHTML(m.model)}" ${busy ? 'disabled' : ''}>Remove</button>` : ''}`
      : `<button type="button" class="button button-secondary openrouter-row-btn" data-or-add="${escapeHTML(m.model)}" ${busy ? 'disabled' : ''}>${busy ? 'Adding…' : '+ Add'}</button>`;
    return `<div class="openrouter-row ${isAdded ? 'is-added' : ''}"><div class="openrouter-row-info"><strong>${modelBrandSvg(m, 14)}<span>${escapeHTML(m.name || m.model)}</span></strong><small>${escapeHTML(metaParts)}</small></div><div class="openrouter-row-actions">${actions}</div></div>`;
  }).join('');
  const tail = filtered.length > limit ? `<p class="field-help openrouter-list-more">Showing ${limit} of ${filtered.length} matching models — type to narrow the list.</p>` : '';
  listEl.innerHTML = rows + tail;
}

