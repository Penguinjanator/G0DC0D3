'use strict';

// The timeline and the preview keep their own DOM and scroll position.
window.codingPane = (() => {
  const pane = $('#coding-pane'), form = $('#inline-verification');
  let owner, checksKey, turn = '';
  // Unsent comments belong only to this window and their original task.
  const drafts = new Map();
  let consoles = [], consoleIndex = -1, sequence = 0;
  const terminal = $('#owner-command'), input = $('#terminal-command');
  input.oninput = () => { if (consoles[consoleIndex]) consoles[consoleIndex].draft = input.value; };
  function renderConsole(task) {
    const tab = consoles[consoleIndex], tabs = $('#console-tabs');
    const button = (text, fn, active = false) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'button button-quiet';
      b.textContent = text;
      b.setAttribute('aria-pressed', String(active));
      b.onclick = () => { fn(); sync(); };
      return b;
    };
    tabs.replaceChildren(button('Agent output', () => { consoleIndex = -1; }, !tab));
    consoles.forEach((c,i) => tabs.append(button(c.title, () => { consoleIndex = i; }, tab === c)));
    tabs.append(button('+ Terminal', () => {
      consoles.push({ title:'Shell ' + ++sequence, draft:'', output:'' });
      consoleIndex = consoles.length - 1;
    }));
    $('#agent-output').hidden = Boolean(tab);
    terminal.hidden = !tab;
    if (!tab) return;
    if (!tab.controller) tabs.append(button('Close tab', () => { consoles.splice(consoleIndex,1); consoleIndex--; }));
    const enabled = task.execution?.enabled && !task.planMode && task.workspaceMode !== 'live_ro';
    const busy = ACTIVE.has(task.status) || task.draining || task.sourceBusy || Boolean(tab.controller);
    $('#terminal-boundary').textContent = enabled ?
      'Sandbox · Fresh shell per run · Network ' + (task.execution.network ? 'subject to policy' : 'off') + (busy ? ' · Busy' : '') :
      'Shell unavailable. Check the project mode and Shell settings.';
    if (input.value !== tab.draft) input.value = tab.draft;
    input.disabled = !enabled || busy;
    terminal.querySelector('button').disabled = input.disabled;
    $('#stop-command').hidden = !tab.controller;
    $('#terminal-output').textContent = tab.output;
  }
  $('#stop-command').onclick = () => consoles[consoleIndex]?.controller?.abort();
  terminal.onsubmit = async e => {
    e.preventDefault();
    const task = selectedData.task, tab = consoles[consoleIndex], command = input.value.trim();
    if (!command || input.disabled || !tab || tab.controller) return;
    const expectedSnapshotHash = selectedData.snapshotHash;
    if (!await confirmModal({title:'Run in this workspace?',message:[task.workspace, command,'This can change files and clears previous verification.'].join('\n'),confirmLabel:'Run once'}) ||
        tab !== consoles[consoleIndex] || selectedId !== task.id) return;
    tab.controller = new AbortController();
    tab.draft = '';
    tab.output += '$ ' + command + '\n';
    sync();
    try {
      const r = await api('/api/tasks/' + encodeURIComponent(task.id) + '/terminal', {
        method:'POST', signal:tab.controller.signal, body:JSON.stringify({ command, expectedEpoch:task.epoch, expectedSnapshotHash })
      });
      tab.output += [r.stdout,r.stderr,r.truncated && 'Output shortened',r.timedOut ? 'Timed out' : r.cancelled ? 'Stopped' : 'Exit ' + r.exitCode].filter(Boolean).join('\n') + '\n';
    } catch (err) { tab.output += (tab.controller.signal.aborted ? 'Stopped' : err.message) + '\n'; }
    finally {
      tab.output = tab.output.slice(-250000);
      tab.controller = null;
      if (selectedId === task.id) { sync(); await refresh(); }
    }
  };
  function pending() { return (owner === selectedId && drafts.get(owner)) || []; }
  function forget(id) {
    if (id) drafts.delete(id);
    else drafts.clear();
    if (!id || owner === id) reset();
  }
  function chips() {
    const box = $('#review-notes');
    box.replaceChildren(...pending().map(item => {
      const chip = document.createElement('span');
      const remove = document.createElement('button');
      remove.type = 'button';
      remove.textContent = '×';
      remove.setAttribute('aria-label', 'Remove note for ' + item.ref);
      remove.onclick = () => { sent([item]); renderComposer(); };
      const stale = item.hash !== selectedData?.snapshotHash;
      chip.classList.toggle('outdated', stale);
      chip.title = item.note;
      const text = document.createElement('span');
      text.textContent = (stale ? 'Outdated · ' : '') + item.ref + ' ' + item.note;
      chip.append(text, remove);
      return chip;
    }));
  }
  function reset() {
    $('#inline-status').textContent = '';
    $('#inline-verification .verify-list')?.replaceChildren();
    $('#inline-verification .verify-suggest')?.replaceChildren();
    for (const tab of consoles) tab.controller?.abort();
    consoles = [];
    consoleIndex = -1;
    $('#terminal-output').textContent = $('#terminal-command').value = '';
    owner = selectedId;
    turn = '';
    $('#turn-diff').textContent = '';
    checksKey = null;
    $('#inline-checks').value = '';
    reviewedHunks.clear();
    diffCommentTarget = null;
    diffFileFilter = '';
    chips();
  }
  function sync() {
    if (owner !== selectedId) reset();
    const task = selectedData?.task;
    const open = currentTab !== 'timeline' && task?.id === selectedId;
    setVisible('#coding-pane', open);
    pane.parentElement.classList.toggle('with-work', Boolean(open));
    if (pending().length) chips();
    const visible = Boolean(artifactDockState.session) && artifactDockState.taskId === selectedId;
    document.querySelectorAll('.turn-deliverable-pill[data-open-workspace-file]').forEach(btn => {
      btn.hidden = visible && btn.dataset.openWorkspaceFile === artifactDockState.session?.entry;
    });
    setVisible('#turn-history', open && currentTab === 'changes');
    setVisible('#turn-diff', false);
    if (!open) return;
    history();
    for (const btn of pane.querySelectorAll('[data-pane]')) {
      const name = btn.dataset.pane;
      btn.hidden = name === 'preview' ? !artifactDockState.session
        : name !== 'close' && $('.workspace-tab[data-tab="' + name + '"]')?.classList.contains('hidden');
      btn.setAttribute('aria-pressed', String(name === currentTab));
    }
    if (currentTab === 'checks') checks(task);
    if (currentTab === 'commands') renderConsole(task);
  }
  function checks(task) {
    const key = JSON.stringify([task.id, task.checks, task.checksContractVersion, task.contractVersion]);
    const reset = checksKey !== key;
    const input = $('#inline-checks');
    if (reset) input.value = (task.checks || []).map(c => c.command).join('\n');
    checksKey = key;
    $('#inline-execution').checked = Boolean(task.execution?.enabled);
    VerificationUI.sync('inline', task.id, selectedData.suggestedChecks, reset);
    const locked = ACTIVE.has(task.status) || task.draining || task.sourceBusy || isCrewBusy(task) || settingsBusy;
    const saved = task.checks?.length && task.checksContractVersion === (task.contractVersion || 1);
    const shell = task.checks?.some(c => !VerificationUI.isFile(c.command));
    const changed = input.value !== (task.checks || []).map(c => c.command).join('\n');
    const result = task.verification;
    const status = !saved ? 'Save checks for this request first.' : changed ? 'Unsaved changes.' :
      result ? (result.snapshotHash !== selectedData.snapshotHash ? 'Files changed since the last run.' : 'Last check · ' + humanize(result.status)) : 'Saved · Not run';
    $('#inline-status').textContent = locked ? 'Wait for this task to settle before changing checks.' : status;
    $('#inline-boundary').textContent = (task.workspaceMode === 'copy' ? 'Isolated copy' : 'Workspace') +
      (task.execution?.enabled ? ' · Shell on · Network ' + (task.execution.network ? 'granted' : 'off') : ' · Shell off · File checks available');
    form.querySelectorAll('button,input,select,textarea').forEach(el => el.disabled = locked);
    $('#inline-execution').disabled = true;
    $('#inline-run').disabled = locked || !needsOwnerReview(task) || !saved || changed || !selectedData.snapshotHash ||
      (shell && !task.execution?.enabled) || task.autopilot?.active || !form.querySelector('.verify-editor').hidden;
  }
  form.addEventListener('input', () => { $('#inline-run').disabled = true; $('#inline-status').textContent = 'Save edits before running.'; });
  form.addEventListener('submit', async e => {
    e.preventDefault();
    const task = selectedData?.task;
    if (!task || task.id !== owner || settingsBusy) return;
    const ok = await saveSetting('checks', { checks: VerificationUI.checks($('#inline-checks'), task.checks) }, task);
    if (ok && selectedId === task.id) checksKey = null;
    sync();
  });
  $('#inline-access').onclick = () => openSettings('tools', { scrollTo: '#execution-form' });
  $('#inline-run').onclick = () => runSavedChecks(selectedData.task);
  pane.querySelector('nav').onclick = e => {
    const name = e.target.closest('[data-pane]')?.dataset.pane;
    if (!name) return;
    chooseTab(['close','preview'].includes(name) ? 'timeline' : name);
    if (name === 'close') $('#composer-input').focus();
  };
  function attach(target, note, end) {
    if (target.hash !== selectedData.snapshotHash || !target.hash || owner !== selectedId) return toast('Files changed. Select the lines again.');
    const ref = '@' + target.path + ':' + target.side + ':L' + target.line + (end > target.line ? '-L' + end : '');
    const notes = pending();
    notes.push({ref, note, hash: target.hash, task:owner});
    drafts.set(owner, notes);
    chips();
    renderComposer();
    $('#composer-input').focus();
  }
  function sent(items) {
    if (!items.length) return;
    const key = items[0].task;
    const left = (drafts.get(key) || []).filter(note => !items.includes(note));
    if (left.length) drafts.set(key, left);
    else drafts.delete(key);
    chips();
  }
  function history() {
    if (currentTab !== 'changes') return;
    const select = $('#turn-scope');
    const turns = selectedData?.task?.workspaceMode === 'copy' && checkpointsCacheKey.startsWith(selectedId + ':')
      ? checkpointsData.filter(cp => /^turn \d+ \[/.test(cp.subject)) : [];
    select.parentElement.hidden = turns.length < 2 && !turn;
    select.replaceChildren(new Option('All changes', ''), ...turns.map(cp => new Option(cp.subject, cp.hash)));
    if (!turns.some(cp => cp.hash === turn)) turn = '';
    select.value = turn;
    setVisible('#turn-diff', Boolean(turn));
    setVisible('#panel-changes', !turn);
  }
  $('#turn-scope').onchange = async e => {
    const hash = turn = e.target.value;
    const id = selectedId;
    const output = $('#turn-diff');
    history();
    output.textContent = '';
    if (!hash) return;
    output.textContent = 'Loading changes…';
    try {
      const data = await api('/api/tasks/' + encodeURIComponent(id) + '/checkpoints?turn=' + encodeURIComponent(hash));
      if (turn === hash && selectedId === id) output.textContent = data.patch || 'No changes recorded.';
    } catch (err) {
      if (turn === hash && selectedId === id) output.textContent = err.message;
    }
  };
  function editorLabel() {
    return window.webkit?.messageHandlers?.openCode && selectedData?.task?.workspaceMode === 'copy' ? 'Open in editor' : 'Copy location';
  }
  pane.addEventListener('click', async e => {
    const btn = e.target.closest('[data-editor-line]');
    if (!btn || !e.isTrusted) return;
    const file = btn.dataset.editorPath || fileSelections.get(selectedId);
    const root = selectedData?.task?.workspace;
    if (!root || !file || !selectedData.files.some(f => f.path === file)) return;
    const line = Number(btn.dataset.editorLine) || 1;
    if (editorLabel() === 'Open in editor') {
      window.webkit.messageHandlers.openCode.postMessage({root, file, line:String(line)});
    } else {
      try { await navigator.clipboard.writeText(root + '/' + file + ':' + line); toast('Copied file location.'); }
      catch { toast('Could not copy the location.'); }
    }
  });
  return { sync, reset, forget, attach, pending, sent, history, editorLabel };
})();

(() => {
  const dialog = $('#copy-editor'), input = dialog.querySelector('textarea');
  let file, saving = false;
  const dirty = () => dialog.open && input.value !== file.original;
  window.addEventListener('beforeunload', event => {
    if (dirty()) { event.preventDefault(); event.returnValue = true; }
  });
  dialog.oncancel = event => {
    event.preventDefault();
    dialog.querySelector('.button-quiet').click();
  };
  dialog.querySelector('.button-quiet').onclick = async () => {
    if (!saving && (!dirty() || await confirmModal({title:'Discard unsaved changes?',message:file.path,confirmLabel:'Discard',danger:true}))) dialog.close();
  };
  dialog.onclose = () => { input.value = ''; file = null; };
  document.addEventListener('click', async event => {
    const path = event.target.closest('[data-copy-edit]')?.dataset.copyEdit;
    if (!path || !selectedData || !event.isTrusted) return;
    const {id,epoch} = selectedData.task;
    try {
      const data = await api('/api/tasks/' + encodeURIComponent(id) + '/file?path=' + encodeURIComponent(path));
      if (id !== selectedId || dialog.open) return;
      if (typeof data.content !== 'string' || data.bytes > 1048576) return toast('Choose a UTF-8 text file up to 1 MiB.');
      input.value = data.content;
      file = {id,path,epoch,expectedHash:data.sha256,original:input.value,crlf:data.content.includes('\r\n')};
      $('#edit-path').textContent = path;
      dialog.showModal();
    } catch (err) { toast(err.message); }
  });
  dialog.querySelector('.button-primary').onclick = async () => {
    if (saving || !file || file.id !== selectedId) return;
    if (!dirty()) return dialog.close();
    const {path,epoch,expectedHash,crlf,id} = file;
    const content = crlf ? input.value.replaceAll('\n','\r\n') : input.value;
    saving = input.disabled = true;
    try {
      await api('/api/tasks/' + encodeURIComponent(id) + '/hunk', {method:'POST',body:JSON.stringify({edit:true,path,epoch,expectedHash,content})});
      dialog.close();
      await refresh();
    } catch (err) { toast(err.message); }
    finally { saving = input.disabled = false; }
  };
})();
