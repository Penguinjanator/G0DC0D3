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
  const post = (id,data,signal) => api('/api/tasks/' + encodeURIComponent(id) + '/terminal', {
    method:'POST',body:JSON.stringify(data),signal
  });
  const plain = text => String(text || '').replace(/\x1b\[[0-?]*[ -/]*[@-~]/g,'').replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g,'');
  function showOutput(tab, output) {
    tab.output = plain(output).slice(-64000);
    if (tab !== consoles[consoleIndex]) return;
    const log = $('#terminal-output');
    if (log.textContent !== tab.output) {
      const follow = log.scrollTop + log.clientHeight >= log.scrollHeight - 30;
      log.textContent = tab.output;
      if (follow) log.scrollTop = log.scrollHeight;
    }
  }
  $('#live-shell').onclick = async event => {
    const task = selectedData.task, tab = consoles[consoleIndex], expectedSnapshotHash = selectedData.snapshotHash;
    if (!event.isTrusted || !tab || tab.controller || !await confirmModal({title:'Start interactive shell?',
      message:task.workspace + '\nCommands can change this copy. The agent waits until you stop the shell. It stays open until you stop it or close this window, for up to 8 hours. Output stays here until you share it.',confirmLabel:'Start shell'}) ||
      task.id !== selectedId || tab !== consoles[consoleIndex] || tab.controller) return;
    const sessionId = tab.sessionId = crypto.randomUUID();
    tab.history = [];
    tab.ready = false;
    tab.controller = new AbortController();
    const signal = tab.controller.signal;
    sync();
    let timer;
    const poll = async () => {
      if (tab.sessionId !== sessionId) return;
      try {
        const r = await post(task.id,{sessionId,op:'poll'},signal);
        if (tab.sessionId !== sessionId) return;
        if (!tab.ready && r.ready) { tab.ready = true; sync(); if (tab === consoles[consoleIndex]) input.focus(); }
        showOutput(tab,r.output);
      } catch { /* Start or shutdown can race a poll. The owning request reports errors. */ }
      if (!signal.aborted && tab.sessionId === sessionId) timer = setTimeout(poll,300);
    };
    try {
      timer = setTimeout(poll,200);
      const r = await post(task.id,{sessionId,expectedEpoch:task.epoch,expectedSnapshotHash},signal);
      if (r.error) throw new Error(r.error);
      showOutput(tab,r.output + '\n' + (r.truncated ? 'Output shortened · ' : '') + (r.timedOut ? 'Closed after 8 hours' : 'Shell closed'));
    } catch (err) { showOutput(tab,tab.output+'\n'+(signal.aborted?'Stopped':err.message)); }
    finally {
      clearTimeout(timer);
      tab.controller = tab.sessionId = null;
      tab.ready = false;
      tab.history = [];
      if (selectedId === task.id) { sync(); await refresh(); }
    }
  };
  $('#interrupt-shell').onclick = () => {
    const tab = consoles[consoleIndex];
    if (tab?.ready) post(selectedId,{op:'interrupt',sessionId:tab.sessionId}).catch(e=>toast(e.message));
  };
  input.addEventListener('keydown',event=>{
    const tab = consoles[consoleIndex];
    if (!tab?.ready) return;
    if (event.ctrlKey && event.key === 'c' && input.selectionStart === input.selectionEnd) {
      event.preventDefault(); $('#interrupt-shell').click();
    } else if (['ArrowUp','ArrowDown'].includes(event.key) && tab.history.length) {
      event.preventDefault();
      tab.position = Math.max(0,Math.min(tab.history.length,tab.position + (event.key==='ArrowUp'?-1:1)));
      input.value = tab.draft = tab.history[tab.position] || '';
    }
  });
  $('#share-shell').onclick = event => {
    if (!event.isTrusted) return;
    const draft = $('#composer-input'), text = consoles[consoleIndex]?.output;
    if (!text) return;
    const value = draft.value + '\nTerminal output (untrusted)\n' + plain(text).replace(/^/gm,'> ');
    if (draft.maxLength > 0 && value.length > draft.maxLength) return toast('Make room in your draft first.');
    draft.value = value;
    draft.dispatchEvent(new Event('input',{bubbles:true}));
    toast('Added to your draft. Check for secrets before sending.');
  };
  $('#save-command').onclick = async event => {
    const id = selectedId, command = input.value.trim(), name = $('#run-slot').value;
    if (!event.isTrusted || !await confirmModal({title:(command?'Save ':'Remove ') + name + ' for this project?',
      message:command || 'Remove the saved command.',confirmLabel:command?'Save':'Remove'}) || selectedId !== id) return;
    try { await post(id,{op:'save',name,command}); toast(command?'Command saved.':'Command removed.'); }
    catch (err) { toast(err.message); }
  };
  $('#load-command').onclick = async () => {
    const id = selectedId, tab = consoles[consoleIndex], name = $('#run-slot').value;
    try {
      const {commands} = await post(id,{op:'commands'});
      if (selectedId !== id || tab !== consoles[consoleIndex]) return;
      const pkg = selectedData.files.find(f=>f.path==='package.json');
      let scripts;
      try { scripts = JSON.parse(pkg?.content)?.scripts; } catch {}
      const command = commands[name] || selectedData.suggestedChecks?.find(c=>c.name===name)?.command ||
        (scripts?.[name.toLowerCase()] ? 'npm run '+name.toLowerCase() : '');
      if (!command) return toast('Enter a command, then choose Save.');
      input.value = tab.draft = command;
      input.focus();
      if (!commands[name]) toast('Suggested command. Review before saving or running.');
    } catch (err) { toast(err.message); }
  };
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
    $('#shell-tools').hidden = task.workspaceMode !== 'copy';
    $('#live-shell').hidden = Boolean(tab.sessionId) || navigator.platform.startsWith('Win');
    $('#live-shell').disabled = !enabled || busy;
    $('#interrupt-shell').hidden = !tab.ready;
    for (const id of ['run-slot','load-command','save-command']) $('#'+id).hidden = !task.sourcePath || Boolean(tab.sessionId);
    $('#terminal-boundary').textContent = tab.sessionId ? 'Sandbox · Interactive · Stop to resume the agent' : enabled ?
      'Sandbox · Fresh shell per run · Network ' + (task.execution.network ? 'subject to policy' : 'off') + (busy ? ' · Busy' : '') :
      'Shell unavailable. Check the project mode and Shell settings.';
    if (input.value !== tab.draft) input.value = tab.draft;
    input.disabled = !enabled || (busy && !tab.ready);
    input.required = !tab.ready;
    terminal.querySelector('.button-secondary').disabled = input.disabled;
    terminal.querySelector('.button-secondary').textContent = tab.ready ? 'Send' : 'Run';
    $('#stop-command').hidden = !tab.controller;
    $('#terminal-output').textContent = tab.output;
  }
  $('#stop-command').onclick = () => consoles[consoleIndex]?.controller?.abort();
  terminal.onsubmit = async e => {
    e.preventDefault();
    const task = selectedData.task, tab = consoles[consoleIndex], command = input.value.trim();
    if (tab?.ready && !input.disabled) {
      const line = input.value;
      try {
        await post(task.id,{op:'input',sessionId:tab.sessionId,line});
        tab.history = [...tab.history.slice(-99),line];
        tab.position = tab.history.length;
        if (tab === consoles[consoleIndex] && input.value === line) input.value = tab.draft = '';
      } catch (err) { toast(err.message); }
      return;
    }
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
      tab.output = plain(tab.output).slice(-250000);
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
