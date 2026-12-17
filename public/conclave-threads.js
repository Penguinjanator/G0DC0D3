// One inspector for the selected worker. Discard in-flight history reads when
// the user changes chats or roles. Conversation data stays in the task journal.
(() => {
  /** @overload @param {'recipient'} id @returns {HTMLSelectElement} */
  /** @overload @param {'steer-input'} id @returns {HTMLInputElement} */
  /** @overload @param {'delegate'|'control'} id @returns {HTMLButtonElement} */
  /** @overload @param {string} id @returns {HTMLElement} */
  function el(id) { return document.getElementById('pi-' + id); }
  let scope = '', version = '', read = null, delegating = false, crewWorker = null;

  function clear() {
    if (read) read.abort();
    read = null;
    scope = version = '';
    delegating = false;
    crewWorker = null;
    el('output').replaceChildren();
    el('recipient').replaceChildren();
    el('handoff').classList.add('hidden');
  }

  function composer() {
    const button = el('delegate');
    button.setAttribute('aria-expanded', String(delegating));
    button.textContent = delegating ? 'Cancel' : 'Delegate';
    el('handoff').classList.toggle('hidden', !delegating);
    el('transfer').classList.toggle('hidden', !crewWorker);
    el('sharing').textContent = crewWorker
      ? 'This model will receive the worker’s project context and history. Permissions, time and budget stay the same.'
      : `Only ${el('recipient').selectedOptions[0]?.textContent || 'the recipient'} runs. Shares this report and your instruction, not the private thread.`;
    if (crewWorker) el('control').classList.toggle('hidden', delegating || !el('control').dataset.workerAction);
    if (el('steer-form').dataset.report === 'true') {
      const placeholder = delegating ? 'What should they check?' : 'Ask a follow-up…';
      el('steer-input').placeholder = placeholder;
      el('steer-input').setAttribute('aria-label', placeholder);
      el('steer-form').querySelector('[type=submit]').textContent = delegating ? 'Send' : 'Ask';
    }
  }

  function bind(dock, correct, controlCrew) {
    el('recipient').addEventListener('change', composer);
    el('delegate').addEventListener('click', () => {
      delegating = !delegating;
      composer();
      (delegating && (crewWorker || el('recipient').options.length > 1) ? el('recipient') : crewWorker ? el('delegate') : el('steer-input')).focus();
    });
    el('control').addEventListener('click', () => {
      const action = el('control').dataset.workerAction;
      if (!action) return;
      if (crewWorker) void controlCrew(crewWorker, action);
      else void correct(action);
    });
    el('transfer').addEventListener('click', () => {
      if (crewWorker && delegating && el('recipient').value) void controlCrew(crewWorker, 'resume', el('recipient').value);
    });
    dock.addEventListener('keydown', event => {
      if (delegating && event.key === 'Escape' && event.target.closest('#conclave-inspector')) {
        event.preventDefault();
        event.stopPropagation();
        delegating = false;
        composer();
        el('delegate').focus();
      }
    });
  }

  function bubble(label, text, kind) {
    const row = document.createElement('div');
    row.className = 'ct-row ct-' + kind;
    const by = document.createElement('strong');
    by.textContent = label;
    row.append(by, document.createTextNode(text));
    return row;
  }

  async function history(taskId, worker, before = 0) {
    const output = el('output');
    read?.abort();
    const controller = read = new AbortController();
    const params = new URLSearchParams({ runId: worker.conclaveRunId || worker.crewId, role: worker.role, before: String(before) });
    const older = output.querySelector('.ct-older');
    if (older instanceof HTMLButtonElement) older.disabled = true;
    try {
      const page = await api(`/api/tasks/${encodeURIComponent(taskId)}/conclave/thread?${params}`, { signal: controller.signal });
      if (controller.signal.aborted) return;
      const fragment = document.createDocumentFragment();
      if (page.before) {
        const more = document.createElement('button');
        more.type = 'button';
        more.className = 'ct-older button button-quiet';
        more.textContent = 'Earlier messages';
        more.onclick = () => void history(taskId, worker, page.before);
        fragment.append(more);
      }
      for (const turn of page.turns) {
        if (turn.question) fragment.append(bubble(turn.from ? 'Delegated from ' + turn.from : 'You', turn.question, 'owner'));
        const label = { out: 'Delegated to ' + turn.label, paused: 'Paused', steer: 'You · live instruction', error: 'Failed' }[turn.kind];
        fragment.append(bubble(label || worker.displayName || worker.role, turn.text, turn.kind));
      }
      const height = output.scrollHeight;
      if (before) {
        older?.remove();
        output.prepend(fragment);
        output.scrollTop += output.scrollHeight - height;
      } else {
        const live = output.querySelector('.ct-live');
        if (page.turns.length) output.replaceChildren(fragment);
        if (live) output.append(live);
        output.scrollTop = output.scrollHeight;
      }
    } catch (err) {
      if (controller.signal.aborted) return;
      if (older instanceof HTMLButtonElement) older.disabled = false;
      const again = document.createElement('button');
      again.type = 'button';
      again.className = 'button button-secondary';
      again.textContent = 'Retry loading conversation';
      again.onclick = () => { again.remove(); void history(taskId, worker, before); };
      output.prepend(again);
    }
  }

  function render({ taskId, worker, cs, report, isTeam, active, demoMode, busy, response }) {
    const panel = document.getElementById('conclave-inspector');
    const crew = worker.kind === 'crew' && worker.crewId && worker.role !== 'verifier' && worker.epoch !== undefined;
    const threaded = Boolean(!demoMode && (worker.conclaveRunId || crew));
    const key = threaded ? JSON.stringify([taskId, worker.conclaveRunId || worker.crewId, worker.role]) : '';
    if (scope !== key) { clear(); scope = key; }
    panel.classList.toggle('ct-thread', threaded);
    crewWorker = !demoMode && crew ? worker : null;
    const item = isTeam && cs.blackboard.find(e => e.workerId === worker.workerId);
    const action = crewWorker ? (worker.canPause ? 'pause' : worker.canResume ? 'resume' : '')
      : isTeam && active && worker.canPause ? 'pause' : item?.paused && (cs.canCorrect || cs.active) ? 'resume' : '';
    const control = el('control');
    control.classList.toggle('hidden', !action);
    control.dataset.workerAction = action;
    control.textContent = action === 'pause' ? 'Pause' : 'Resume';
    control.disabled = busy || (!crewWorker && action === 'resume' && !cs?.remainingCalls);
    const peers = crewWorker ? worker.targets : report?.ok && !report.paused ? cs.blackboard
      .filter(e => e.kind === 'report' && e.workerId !== report.workerId && !e.paused)
      .map(e => ({ id: e.workerId, label: `${e.agentName} · ${e.modelLabel}` })) : [];
    const selector = el('recipient');
    const optionsKey = JSON.stringify(peers);
    if (selector.dataset.key !== optionsKey || selector.options.length !== peers.length) {
      selector.dataset.key = optionsKey;
      selector.replaceChildren(...peers.map(e => new Option(e.label, e.id)));
      delegating = false;
    }
    if (!peers.length) delegating = false;
    el('delegate').classList.toggle('hidden', !peers.length);
    el('delegate').disabled = busy || (!crewWorker && !cs?.remainingCalls && !delegating);
    selector.disabled = busy;
    composer();
    if (!threaded) return false;
    if (isTeam) {
      const tools = worker.tools?.length ? ' · ' + [...new Set(worker.tools)].join(', ') : '';
      const origin = item?.delegatedFrom ? `From ${item.delegatedFrom}` : 'Worker conversation';
      const files = item?.filesRead ? ` · ${item.filesRead} file${item.filesRead === 1 ? '' : 's'} read` : '';
      el('meta').textContent = (worker.role === 'lead' ? 'Team plan' : origin) + files + tools;
    }
    if (isTeam && report && !active && !item?.paused && !delegating) {
      el('meta').title = 'Follow-ups include the plan, current report and up to four earlier replies in shortened form.';
    } else el('meta').removeAttribute('title');
    if (isTeam && item?.paused) {
      el('cost').classList.remove('hidden');
      el('cost').textContent = cs.remainingCalls ? 'Resumes from the last saved report. Other specialists keep their work.' : 'No calls left. Increase the chat budget to resume.';
    }
    const nextVersion = JSON.stringify([worker.workerId, active, worker.status === 'paused', cs?.revision, cs?.active, worker.epoch, worker.steerState]);
    if (nextVersion !== version) {
      version = nextVersion;
      // Updating the lead also increments the run revision. Keep the current
      // thread visible until its replacement arrives. clear() isolates roles.
      const output = el('output');
      output.querySelector('.ct-live')?.remove();
      if (!output.querySelector('.ct-row')) output.textContent = active || crewWorker ? '' : response;
      void history(taskId, worker);
    }
    if (active || crewWorker) {
      const text = crewWorker ? response : worker.streamTail || (worker.tool ? 'Using ' + worker.tool : 'Working…');
      let live = el('output').querySelector('.ct-live');
      if (!live) {
        live = bubble(worker.displayName || worker.role, '', 'live');
        el('output').append(live);
      }
      if (live.lastChild.textContent !== text) {
        const output = el('output');
        const atEnd = output.scrollHeight - output.scrollTop - output.clientHeight < 24;
        live.lastChild.textContent = text;
        if (atEnd) output.scrollTop = output.scrollHeight;
      }
    }
    return true;
  }
  window.G0DWorkerThread = { bind, render, clear, recipient: () => delegating ? el('recipient').value : undefined };
})();
