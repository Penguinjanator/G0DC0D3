// Keep native transcripts out of the normal timeline, prompts and memory.
(() => {
  'use strict';
  // Drafts never leave this window. Restore only after revalidating the
  // server's directory token and the source and destination chat IDs.
  const saved = new Map();
  let current, counts = {}, revision;
  function reset() {
    hide(false);
    saved.clear();
    counts = {};
    window.G0DConclave?.updateHeaderBadge();
  }
  function observeTasks(tasks, activity) {
    if (!activity) return;
    if (revision !== undefined && activity.revision !== revision) reset();
    revision = activity.revision;
    const ids = new Set(tasks.map(t => t.id));
    if (current?.taskId && !ids.has(current.taskId)) hide(false);
    for (const id of saved.keys()) if (!ids.has(id)) saved.delete(id);
    counts = activity.counts;
    window.G0DConclave?.updateHeaderBadge();
  }
  function hide(remember = true) {
    if (!current) return;
    if (remember) current.remember?.();
    clearTimeout(current.timer);
    clearTimeout(current.expiry);
    current.listeners.abort();
    current.root.replaceChildren();
    current = null;
  }

  function show(root, taskId, demo) {
    if (current?.root === root && current.taskId === taskId && current.demo === demo) return;
    hide();
    const view = current = { root, taskId, demo, listeners: new AbortController() };
    if (demo) {
      root.textContent = 'Exit Preview to connect a coding harness.';
      return;
    }
    const route = '/api/tasks/' + encodeURIComponent(taskId) + '/conclave/apps';
    const live = () => current === view && (!taskId || window.G0DApp?.getSelectedId() === taskId);
    root.innerHTML = `
      <div class="na-row na-head"><strong id="na-count">Harness chats</strong>
        <button type="button" class="button button-quiet" id="na-usage" aria-controls="na-plan" aria-expanded="false" title="Check plan limits with connected apps">Plan usage</button>
        <button type="button" class="button button-quiet" id="na-history" aria-controls="na-archive" aria-expanded="false" hidden>History</button>
        <button type="button" class="button button-quiet" id="na-connect">Connections</button>
        <button type="button" class="button button-secondary" id="na-new" hidden>+ New</button></div>
      <section id="na-plan" class="na-note" aria-label="Plan usage" hidden>
        <div class="na-row"><strong>Remaining allowance</strong><span id="na-checked"></span>
          <button type="button" class="button button-quiet" id="na-refresh" aria-label="Refresh plan usage">Refresh</button></div>
        <div id="na-limits" role="status"></div>
      </section>
      <div id="na-hint" class="na-note">Choose an app to start a project chat. Open this panel with /harness.</div>
      <div id="na-inventory" aria-live="polite" aria-label="Local harnesses">
        <div id="na-devices" class="na-note">Checking local harnesses…</div>
        <div id="na-other" class="na-note" hidden></div>
      </div>
      <div id="na-folder" class="na-note"></div>
      <div id="na-offline" class="na-row" hidden><span role="status">Updates paused. Reconnecting…</span>
        <button type="button" class="button button-quiet" id="na-retry">Retry now</button></div>
      <section id="na-archive" hidden aria-label="Harness history in this folder">
        <input type="search" id="na-search" aria-label="Filter harness history" placeholder="Find a harness chat in this folder…">
        <div id="na-results"></div>
        <div id="na-preview" hidden></div>
      </section>
      <p id="na-error" role="alert"></p>
      <div id="na-chats" role="group" aria-label="Project conversations" hidden></div>
      <button type="button" class="button button-secondary" id="na-attach" hidden>Attach a repository</button>
      <form id="na-form" hidden>
        <label id="na-app-label">Run in<select id="na-app"></select></label>
        <div id="na-links" class="na-row" hidden>
          <button type="button" class="button button-secondary" id="na-handoff" aria-expanded="false" aria-controls="na-target">Delegate ↗</button>
          <a class="button button-quiet" id="na-open" hidden>Open in Codex ↗</a>
          <button type="button" class="button button-quiet" id="na-pair" hidden></button>
          <button type="button" class="button button-secondary" id="na-stop" hidden>Stop</button>
          <select id="na-target" aria-label="Delegate to another chat" hidden></select>
        </div>
        <p id="na-ownership" class="na-note" hidden></p>
        <div class="na-row" id="na-flow" hidden></div>
        <div id="na-log" role="log" aria-label="Recent native messages"></div>
        <div class="na-row"><span id="na-status" role="status"></span>
          <button type="button" class="button button-quiet" id="na-unqueue" hidden>Cancel queued message</button></div>
        <div id="na-input">
          <div class="na-row" id="na-source" hidden><strong></strong><button type="button" class="button button-quiet" id="na-cancel">Cancel</button></div>
          <textarea id="na-prompt" rows="2" maxlength="16000" aria-label="Message to coding harness" placeholder="Give this harness a project task…"></textarea>
          <div class="na-row"><button type="button" class="button button-quiet" id="na-mission">Use project brief</button>
            <button type="button" class="button button-quiet" id="na-import">Link Codex chat</button></div>
          <label id="na-review-label" class="na-note">Second opinion<select id="na-review"></select></label>
          <label class="na-consent" id="na-return-label" hidden><input id="na-return" type="checkbox"> <span></span></label>
          <div class="na-row na-options"><p class="na-note" id="na-mode"></p>
            <label id="na-budget">Limit<select id="na-minutes" aria-label="Total time limit">
              <option value="4">4 min</option><option value="15">15 min</option><option value="30">30 min</option>
            </select></label>
          </div>
          <button type="button" class="button button-secondary" id="na-shell" hidden>Enable sandboxed shell for this chat</button>
          <label class="na-consent"><input id="na-confirm" type="checkbox"> <span id="na-disclosure"></span></label>
          <div class="na-row na-submit"><small class="na-note" id="na-shortcut"></small>
            <button class="button button-primary" id="na-send" disabled>Start chat</button></div>
        </div>
        <div class="na-row" id="na-actions" hidden>
          <button type="button" class="button button-quiet" id="na-sync">Refresh history</button>
          <button type="button" class="button button-quiet" id="na-resume">Copy resume command</button>
          <button type="button" class="button button-quiet" id="na-forget" title="Remove the local copy. The native chat stays in its app.">Unlink</button>
        </div>
        <small class="na-note">Last 40 messages and tool labels per chat. Unlink clears this copy only.</small>
      </form>
      <button type="button" class="button button-quiet" id="na-reload" title="Check local installations and CLI sign-in status">Recheck connections</button>`;
    const el = name => root.querySelector('#na-' + name);
    // Opening this tab is passive, even before a chat or project exists.
    // A separate session picker only ever uses the server's allowed apps.
    const labels = { ready: 'Connected', detected: 'CLI detected', restricted: 'Blocked by privacy settings',
      unavailable: 'Check sign-in', desktop: 'App found · CLI needed', missing: 'CLI not found' };
    const mac = /Mac|iPhone|iPad/.test(navigator.platform);
    el('shortcut').textContent = (mac ? '⌘' : 'Ctrl + ') + 'Enter to send';
    el('send').setAttribute('aria-keyshortcuts', mac ? 'Meta+Enter' : 'Control+Enter');
    let scanId = 0, pending = false, preferred, harnesses = [], usageRequest = 0;
    const time = ms => new Date(ms).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
    function hideUsage() {
      usageRequest++;
      clearTimeout(view.expiry);
      el('usage').setAttribute('aria-expanded', 'false');
      el('plan').hidden = true;
      el('limits').replaceChildren();
    }
    function renderPlan({ id, name, status }, usage) {
      const kind = id === 'codex-cli' ? 'codex' : id === 'claude-code' ? 'claude' : id;
      const windows = status === 'ready' ? usage[kind] || [] : [];
      const card = document.createElement('div');
      const heading = document.createElement('strong');
      heading.textContent = name;
      card.append(heading);
      if (!windows.some(w => w.period === 'Weekly')) {
        const note = status !== 'ready' ? labels[status] : kind === 'claude'
          ? 'Weekly limit not reported · Try /usage' : 'Weekly limit unavailable';
        card.append(' · ' + note);
      }
      for (const w of windows) {
        const line = document.createElement('div');
        line.className = 'na-limit';
        const label = [w.group, w.period].filter(Boolean).join(' · ');
        const bar = document.createElement('progress');
        bar.max = 100;
        bar.value = w.remaining;
        bar.setAttribute('aria-label', name + ' ' + label + ' remaining');
        const value = document.createElement('b');
        const pct = w.remaining;
        value.textContent = (pct > 0 && pct < 1 ? '<1' : pct > 99 && pct < 100 ? '>99' : Math.round(pct)) + '% left';
        const detail = document.createElement('span');
        if (w.resetsAt) detail.textContent = 'Resets ' + new Date(w.resetsAt).toLocaleString([], {
          month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
        if (kind === 'claude') detail.append((detail.textContent ? ' · ' : '') + 'Reported at ' + time(w.checkedAt));
        line.append(label, bar, value, detail);
        card.append(line);
      }
      return card;
    }
    async function checkUsage() {
      const request = ++usageRequest;
      clearTimeout(view.expiry);
      el('usage').setAttribute('aria-expanded', 'true');
      el('plan').hidden = false;
      el('refresh').disabled = true;
      el('checked').textContent = '';
      el('limits').textContent = 'Checking connected apps…';
      try {
        const { usage } = await api('/api/conclave/plan-usage', { method: 'POST', body: '{}', signal: view.listeners.signal });
        if (!live() || request !== usageRequest) return;
        window.G0DConclave?.syncQuotas?.();
        el('checked').textContent = 'Checked ' + time(Date.now());
        el('limits').replaceChildren(...harnesses.map(h => renderPlan(h, usage)));
        const expires = Object.values(usage).flat().map(w => Math.min(w.checkedAt + 900000, w.resetsAt || Infinity));
        if (expires.length) view.expiry = setTimeout(() => {
          if (live() && request === usageRequest) el('limits').textContent = 'Refresh to check current limits.';
        }, Math.max(0, Math.min(...expires) - Date.now()));
      } catch {
        if (live() && request === usageRequest) el('limits').textContent = 'Could not check plan usage. Try refreshing.';
      } finally {
        if (live() && request === usageRequest) el('refresh').disabled = false;
      }
    }
    el('usage').disabled = true;
    el('usage').onclick = () => el('plan').hidden ? checkUsage() : hideUsage();
    el('refresh').onclick = checkUsage;
    const highlight = (id, disabled = false) => {
      for (const button of el('devices').querySelectorAll('[data-message]')) {
        button.disabled = disabled;
        button.setAttribute('aria-pressed', String(button.dataset.message === id));
      }
    };
    const chooseApp = id => {
      if (!live() || pending) return;
      preferred = id;
      highlight(id);
      if (taskId) view.focusApp();
      else {
        view.updateProject();
        el('attach').focus();
      }
    };
    view.choose = chooseApp;
    async function scan() {
      const request = ++scanId;
      try {
        const data = await api('/api/conclave/harnesses');
        if (!live() || request !== scanId) return;
        if (data.harnesses.some((h, i) => h.status !== harnesses[i]?.status)) hideUsage();
        harnesses = data.harnesses;
        el('usage').disabled = false;
        el('devices').replaceChildren(...data.harnesses.map(({ id, name, status }) => {
          const row = document.createElement('div');
          row.className = 'na-row';
          const label = document.createElement('strong');
          label.textContent = name;
          const badge = document.createElement('span');
          badge.dataset.status = status;
          badge.textContent = labels[status] || 'Unavailable';
          row.append(label, badge);
          if (status === 'ready') {
            const action = document.createElement('button');
            action.type = 'button';
            action.className = 'button button-secondary';
            action.textContent = 'Message';
            action.dataset.message = id;
            action.setAttribute('aria-label', 'Message ' + name);
            action.setAttribute('aria-pressed', String(preferred === id));
            action.onclick = () => chooseApp(id);
            row.append(action);
          }
          return row;
        }));
        view.updateProject?.();
        view.syncActions?.();
        el('other').hidden = !data.otherTools.length;
        el('other').textContent = data.otherTools.length
          ? 'Also detected · ' + data.otherTools.join(', ') + '. Native chat control is limited to the three harnesses above.' : '';
      } catch {
        if (live() && request === scanId) el('devices').textContent = 'Could not check installations. Recheck connections to retry.';
      }
    }
    const reload = () => {
      if (!live()) return;
      void scan();
      if (taskId && !pending) void load();
    };
    window.addEventListener('godmode:privacy-change', () => {
      if (!live()) return;
      el('confirm').checked = false;
      // Invalidate pending usage without sending an outside click to the privacy menu.
      if (el('plan')?.hidden === false) el('usage')?.onclick?.();
      el('devices').textContent = 'Checking access…';
      reload();
    }, { signal: view.listeners.signal });
    el('connect').onclick = async () => {
      el('connect').focus();
      await openSettings('models', { subtab: 'connections', scrollTo: '#model-connections' });
      const panel = document.querySelector('#settings-dialog[open] #model-connections');
      const action = panel?.querySelector('[data-sub-card]:not(.is-missing) [data-connect-cli]:enabled')
        || panel?.querySelector('[data-refresh-connections]');
      action?.focus({ preventScroll: true });
      requestAnimationFrame(() => {
        if (document.activeElement === action) action.scrollIntoView({ block: 'center', behavior: 'instant' });
      });
    };
    el('reload').onclick = async () => {
      if (el('reload').dataset.checking) return;
      hideUsage();
      el('reload').dataset.checking = '1';
      el('reload').disabled = true;
      el('reload').textContent = 'Checking sign-ins…';
      try {
        await api('/api/providers/connections?refresh=1');
        if (live() && !pending) el('error').textContent = '';
      } catch {
        if (live()) el('error').textContent = 'Could not verify sign-ins. Check Connections.';
      } finally {
        if (live()) {
          delete el('reload').dataset.checking;
          el('reload').disabled = pending;
          el('reload').textContent = 'Recheck connections';
          reload();
        }
      }
    };
    document.getElementById('settings-dialog')?.addEventListener('close', () => { hideUsage(); reload(); }, { signal: view.listeners.signal });
    window.addEventListener('focus', scan, { signal: view.listeners.signal });
    void scan();
    if (!taskId) {
      el('count').textContent = 'Local harnesses';
      const attach = el('attach');
      el('hint').hidden = true;
      el('inventory').before(el('folder'), attach);
      view.updateProject = () => {
        const project = pendingProject;
        el('folder').textContent = project
          ? `${project.name} · Start a project chat first. Nothing is sent until you start a harness.`
          : 'Choose a project to start a harness chat.';
        const name = el('devices').querySelector('[aria-pressed=true]')?.closest('.na-row')?.querySelector('strong')?.textContent;
        attach.textContent = project ? 'Start project chat' : 'Choose project';
        if (name) el('folder').textContent = project
          ? project.name + ' · Start a project chat to message ' + name + '. Nothing will be sent yet.'
          : 'Choose a project to message ' + name + '.';
      };
      view.updateProject();
      attach.hidden = false;
      attach.onclick = async () => {
        const project = pendingProject;
        if (!project) {
          requestAnimationFrame(() => toggleProjectPopover(true));
          return;
        }
        attach.disabled = true;
        try {
          const id = await startHarnessProject(project);
          if (id && current?.taskId === id && preferred) current.choose(preferred);
        }
        catch (error) { if (live()) el('error').textContent = error.message; }
        finally { if (live()) attach.disabled = false; }
      };
      return;
    }
    const previous = saved.get(taskId);
    const drafts = previous?.drafts || new Map(), handoffs = previous?.handoffs || new Map();
    let misses = 0, historySeq = 0, historyRows = [];
    const elapsed = time => {
      const seconds = Math.max(0, Math.floor((Date.now() - time) / 1000));
      return Math.floor(seconds / 60) + ':' + String(seconds % 60).padStart(2, '0');
    };
    const stage = { draft: 'Drafting', review: 'Reviewing', final: 'Finalizing' };
    function reviewStatus(receipt) {
      if (!receipt) return '';
      const label = { draft: 'Draft', review: 'Review', final: 'Final answer' }[receipt.stage];
      if (receipt.state === 'running') return stage[receipt.stage];
      if (receipt.state === 'done') return receipt.returns ? 'Final answer received' : 'Review received';
      return label + ' ' + receipt.state;
    }
    const toolLabel = name => name?.replaceAll('_', ' ').replace(/^./, ch => ch.toUpperCase());
    let selected = previous?.selected || '', state, linking = false, seq = 0, handoff, sourceText, lastLog;
    const task = () => window.G0DApp.getSelectedData()?.task;
    const permissions = t => [t?.execution?.enabled, t?.planMode, t?.workspaceMode].join('|');
    let lastPermissions = permissions(task()), draftApp = '';
    const draftKey = () => selected || 'new:' + draftApp;
    function saveDraft() {
      if (!state || linking) return;
      const text = el('prompt').value;
      if (handoff) handoffs.set(selected, { ...handoff, text, app: el('app').value });
      else if (text) drafts.set(draftKey(), text);
      else drafts.delete(draftKey());
    }
    view.remember = () => {
      if (!state?.project) return;
      saveDraft();
      saved.set(taskId, { token: state.project.token, selected, drafts, handoffs, app: el('app').value });
    };
    view.syncTask = updated => {
      if (!live() || pending || !state?.project || updated?.id !== taskId) return;
      const signature = permissions(updated);
      if (signature !== lastPermissions) {
        lastPermissions = signature;
        el('confirm').checked = false;
        el('send').disabled = true;
        void load();
      }
    };
    el('shell').onclick = () => {
      if (!live() || pending || task()?.id !== taskId) return;
      el('confirm').checked = false;
      if (task().execution?.enabled) void load();
      else document.getElementById('header-shell-pill')?.click();
    };
    view.focusApp = () => {
      if (!state || !preferred) return;
      const kind = preferred === 'codex-cli' ? 'codex' : preferred === 'claude-code' ? 'claude' : preferred;
      const provider = state.apps.find(a => a.kind === kind && a.id === el('app').value) || state.apps.find(a => a.kind === kind);
      if (!provider) {
        preferred = null;
        view.syncActions();
        el('error').textContent = 'This app is unavailable. Check Connections and privacy settings.';
        el('connect').focus();
        return;
      }
      if (!state.project) {
        if (el('attach').hidden) el('error').textContent = 'Open a project chat to message ' + provider.name + '.';
        else {
          el('folder').textContent = 'Attach a repository to message ' + provider.name + '.';
          el('attach').focus();
        }
        return;
      }
      if (selected) { select(''); return; }
      preferred = null;
      if (handoff || linking) {
        view.syncActions();
        el('error').textContent = 'Finish or cancel the current link or delegation first.';
        return;
      }
      closeHistory();
      el('error').textContent = '';
      el('app').value = provider.id;
      el('review').value = '';
      el('app').onchange();
      el('prompt').focus();
      el('prompt').scrollIntoView({ block: 'center' });
    };
    const busy = () => state.sessions.filter(s => s.runId).length;
    function options(node, choices) {
      const key = JSON.stringify(choices);
      if (node.dataset.options === key) return;
      const value = node.value;
      node.dataset.options = key;
      node.replaceChildren(...choices.map(([text, id]) => new Option(text, id)));
      if (choices.some(([, id]) => id === value)) node.value = value;
    }
    const selectedChat = () => state?.sessions.find(s => s.id === selected);
    const app = () => state?.apps.find(p => p.id === (selectedChat()?.providerId || el('app').value));
    const review = () => !selected && !linking && state.apps.find(a => a.id === el('review').value);
    function reviewers() {
      const choices = state.apps.filter(a => a.kind !== app()?.kind && (a.kind !== 'antigravity-cli' || state.project?.tools));
      const selectedId = el('review').value;
      options(el('review'), [['Off · Just this app', ''], ...choices.map(a => [a.name + ' · ' + a.model, a.id])]);
      if (choices.some(a => a.id === selectedId)) el('review').value = selectedId;
      if (selectedId && selectedId !== el('review').value) el('confirm').checked = false;
    }
    function renderChats() {
      const list = el('chats');
      const rows = [...state.sessions].sort((a, b) => Number(!!b.runId) - Number(!!a.runId));
      list.hidden = !rows.length;
      el('count').textContent = misses ? 'Reconnecting…' : busy() ? busy() + ' running' : 'Harness chats';
      el('count').classList.toggle('is-live', !!busy() && !misses);
      el('new').hidden = !rows.length;
      el('history').hidden = !state.project;
      const buttons = new Map(Array.from(list.children, n => [n.dataset.id, n]));
      rows.forEach((row, index) => {
        const button = buttons.get(row.id) || document.createElement('button');
        if (!buttons.has(row.id)) {
          button.type = 'button';
          button.dataset.id = row.id;
          button.innerHTML = '<i aria-hidden="true"></i><b></b><small></small><span></span><time></time>';
          button.firstChild.innerHTML = modelBrandSvg({ id: row.providerId, kind: row.kind, label: row.name }, 17);
          button.onclick = () => { if (!pending && row.id !== selected) select(row.id); };
        }
        const active = !!row.runId;
        button.dataset.active = String(active);
        button.dataset.status = row.status;
        button.setAttribute('aria-pressed', String(selected === row.id));
        const [, name, status, title, clock] = button.children;
        name.textContent = row.name;
        title.textContent = row.title;
        status.textContent = active && misses ? 'Last known' : row.queued ? 'Queued' : row.waitingFor ? 'Awaiting review'
          : active ? stage[row.stage] || toolLabel(row.tool) || 'Running'
          : row.status === 'done' ? reviewStatus(row.handoff) || 'Done' : row.status;
        clock.textContent = active ? elapsed(row.startedAt) : handoffs.has(row.id) || drafts.has(row.id) ? 'Draft' : '';
        button.title = [row.name, row.title, status.textContent, row.tool].filter(Boolean).join(' · ');
        if (list.children[index] !== button) list.insertBefore(button, list.children[index] || null);
        buttons.delete(row.id);
      });
      for (const button of buttons.values()) button.remove();
    }
    function closeHistory() {
      ++historySeq;
      historyRows = [];
      el('archive').hidden = true;
      el('history').setAttribute('aria-expanded', 'false');
      el('search').value = '';
      el('results').replaceChildren();
      el('preview').replaceChildren();
    }
    function filterHistory() {
      const needle = el('search').value.trim().toLowerCase();
      const rows = historyRows.filter(s => (s.name + ' ' + s.title).toLowerCase().includes(needle));
      el('preview').hidden = true;
      el('results').replaceChildren(...rows.map(s => {
        const button = document.createElement('button');
        button.type = 'button';
        button.textContent = s.name + ' · ' + s.title + (s.here ? '' : ' · Read only');
        button.onclick = () => {
          if (pending) return;
          if (s.here) select(s.id);
          else void history(s.id);
        };
        return button;
      }));
      if (!rows.length) el('results').textContent = 'No matching app chats in this folder.';
    }
    async function history(id) {
      const n = ++historySeq;
      const preview = el('preview');
      preview.hidden = false;
      preview.textContent = 'Loading…';
      try {
        const data = await api(route + '?history=1&session=' + encodeURIComponent(id || ''), { signal: AbortSignal.timeout(9000) });
        if (!live() || historySeq !== n) return;
        if (!id) {
          historyRows = data.sessions;
          filterHistory();
        } else {
          preview.textContent = data.messages.map(m => (m.transfer ? 'Conclave' : m.role === 'user' ? 'You' : m.role === 'tool' ? 'Tool' : 'Reply') +
            ' · ' + m.text).join('\n\n') || 'This chat is no longer available.';
        }
      } catch { if (live() && historySeq === n) preview.textContent = 'History unavailable. Reopen to retry.'; }
    }
    function canHandToGodmode(session) {
      const last = state?.messages.findLast(m => m.role === 'assistant' || m.role === 'user');
      return live() && taskId && task()?.id === taskId && session && session.project === state.project?.token
        && last?.role === 'assistant' && sourceText?.trim() && last.text === sourceText;
    }
    function destinations(session) {
      const targets = [['Choose where to send a draft…', '']];
      if (session && state.project && session.project === state.project.token) {
        if (canHandToGodmode(session)) targets.push(['Godmode · this chat', 'godmode']);
        for (const a of state.apps) {
          if (a.kind === 'antigravity-cli' && !state.project.tools) continue;
          targets.push(['New · ' + a.name + ' · ' + a.model, 'new:' + a.id]);
        }
        for (const s of state.sessions) {
          if (s.id !== selected && !s.waitingFor && !s.imported && s.connected && s.nativeId && (!s.runId || (s.steering && !s.queued)))
            targets.push([s.name + ' · ' + s.title, s.id]);
        }
      }
      options(el('target'), targets);
      el('handoff').hidden = !sourceText || targets.length === 1;
    }
    view.syncActions = () => {
      const kind = state?.project && app()?.kind;
      const id = kind === 'codex' ? 'codex-cli' : kind === 'claude' ? 'claude-code' : kind;
      highlight(preferred || id, pending || linking || !!handoff);
    };
    function updateForm() {
      const session = selectedChat(), p = app(), codex = p?.kind === 'codex';
      const canSend = p && state.project && (!session || (session.connected && !session.imported && (session.nativeId || session.runId)));
      const waiting = state.sessions.find(s => s.id === session?.waitingFor);
      const running = !!session?.runId;
      const interrupted = session?.status === 'interrupted' || session?.status === 'stopped';
      el('budget').hidden = running || linking || !!waiting;
      const receipt = session?.handoff;
      const phase = waiting || (session?.stage ? session : receipt);
      const stamp = session?.refreshedAt;
      const history = codex || session?.kind === 'codex'
        ? stamp ? 'History refreshed ' + new Date(stamp).toLocaleString() : 'Refresh to see external changes'
        : 'Only turns captured here';
      el('ownership').hidden = !session;
      el('ownership').textContent = session
        ? [session.name, p?.model, 'Managed by CLI', history].filter(Boolean).join(' · ') : '';
      el('flow').hidden = !phase?.stage;
      if (!el('flow').hidden) {
        const steps = phase.returns ? ['draft','review','final'] : ['draft','review'];
        el('flow').replaceChildren(...steps.map((key, i) => {
          const step = document.createElement('span');
          step.textContent = ['Draft','Review','Final answer'][i];
          if (key === phase.stage) {
            if (phase.state && phase.state !== 'running') {
              step.textContent += phase.state === 'done' ? ' ✓' : ' · ' + phase.state;
              step.dataset.result = phase.state;
            } else step.setAttribute('aria-current','step');
          }
          return step;
        }));
      }
      const full = busy() >= state.maxActive && !running;
      const blocked = running && (!session.steering || session.queued);
      el('source').hidden = !handoff;
      el('source').firstElementChild.textContent = handoff ? 'From ' + handoff.name + ' · Edit before sending' : '';
      el('stop').hidden = !running && !waiting;
      el('stop').textContent = waiting ? 'Stop review' : 'Stop';
      el('stop').disabled = pending;
      el('unqueue').hidden = !session?.queued;
      el('unqueue').disabled = pending;
      const last = session?.updatedAt || session?.startedAt;
      el('status').textContent = session?.error || (session && !session.connected ? 'The original app or project is unavailable.'
        : waiting ? 'Waiting for ' + waiting.name + ' to review. The final answer will appear here.'
        : session?.queued ? 'Follow-up queued for ' + session.name
        : running ? (misses ? 'Live updates paused' : (Date.now() - last < 2000 ? 'Active now' : 'Last activity ' + elapsed(last) + ' ago') + ' · ' + session.minutes + ' min limit')
        : interrupted ? (session.nativeId ? 'No automatic retry. Check the native chat before continuing.' : 'No confirmed session. Check the app before starting again.')
        : receipt && ['interrupted', 'stopped', 'failed', 'skipped'].includes(receipt.state)
          ? reviewStatus(receipt) + '. Check both chats before continuing. Nothing will replay automatically.'
        : full ? 'Three chats running. Wait for a slot or stop one.'
        : session?.imported ? 'Read-only · Refresh history to see changes' : '');
      const agy = p?.kind === 'antigravity-cli';
      el('app-label').hidden = !!session;
      el('review-label').hidden = !!session || linking || el('review').options.length < 2;
      const reviewer = review();
      el('input').hidden = !canSend || !!waiting;
      el('return-label').hidden = !reviewer;
      if (!reviewer) el('return').checked = false;
      el('return-label').lastElementChild.textContent = 'Return the review to ' + (p?.name || 'the lead') + ' for a final answer';
      el('import').hidden = !!session || !!handoff || !codex;
      el('import').textContent = linking ? 'Write a message' : 'Link Codex chat';
      el('mission').hidden = linking || !!session || !!handoff;
      const needsShell = agy && !state.project?.tools;
      const unavailable = task()?.workspaceMode === 'live_ro' ? 'Use an isolated copy for Antigravity. This project is read-only.'
        : task()?.planMode ? 'Switch to Build Mode to use Antigravity.'
        : !window.G0DApp.getState().executionAvailable ? 'Sandboxed shell is unavailable on this device.' : '';
      el('shell').hidden = !needsShell || !!unavailable;
      el('shell').disabled = pending;
      el('mode').textContent = needsShell ? unavailable || 'Antigravity needs sandboxed shell access for this chat.'
        : running ? (session.steering === 'steer' ? 'Steer the current Codex turn.'
        : session.steering === 'queue' ? 'Send after this turn succeeds. Stop cancels the queue.' : 'Wait for this turn or stop it.')
        : linking ? 'Read only this Codex thread in the same project. Linked chats stay read-only in Godmode.'
        : agy ? 'Antigravity · Sandboxed plan mode. Tool activity appears here.'
        : !state.project?.tools ? 'Project command execution is off.'
        : codex ? 'Codex · Read-only sandbox. Command activity appears here.' : 'Claude Code · Read, Glob and Grep only.';
      el('disclosure').textContent = linking ? 'Import this thread’s recent messages into Godmode.'
        : reviewer ? 'Share up to 7,800 characters each of my prompt and ' + p.name + '’s answer with ' + reviewer.name +
          (el('return').checked ? ', then return up to 7,800 characters of feedback for one final turn.' : ' for one review.') +
          ' Both CLIs run outside Godmode’s sandbox and can share project context and use paid quota.'
        : 'Use ' + (p?.name || 'app') + ' outside Godmode’s sandbox. It can share project context with its provider and use paid quota.';
      el('hint').hidden = !!session || linking || !!handoff;
      el('shortcut').hidden = linking;
      const recipient = session?.name || p?.name || 'this app';
      el('prompt').placeholder = linking ? 'Paste a Codex chat link or thread ID'
        : session?.steering === 'steer' ? 'Steer ' + recipient + '…'
        : session?.steering === 'queue' ? 'Queue a message for ' + recipient + '…'
        : session ? 'Follow up with ' + recipient + '…' : 'Message ' + recipient + ' about this project…';
      el('prompt').setAttribute('aria-label', el('prompt').placeholder);
      el('send').textContent = linking ? 'Link read-only' : session?.queued ? 'Queued' : session?.steering === 'steer' ? 'Steer now'
        : session?.steering === 'queue' ? 'Queue next' : reviewer ? el('return').checked ? 'Review & finalize' : 'Start with review' : handoff ? 'Send to ' + p?.name
        : interrupted ? 'Continue chat' : session ? 'Send follow-up' : p ? 'Start ' + p.name + ' chat' : 'Start chat';
      view.syncActions();
      el('send').disabled = !canSend || pending || !!misses || !!waiting || full || blocked || !el('confirm').checked || !el('prompt').value.trim() || (agy && !state.project?.tools);
      for (const name of ['new','target','handoff','cancel','import','mission','app','review','prompt','confirm','return','minutes','retry']) el(name).disabled = pending;
      el('reload').disabled = pending || !!el('reload').dataset.checking;
      el('sync').disabled = pending || running || !!waiting || full || !!misses;
      el('forget').disabled = pending || running || !!waiting || !!misses;
    }
    function paint(next) {
      if (state && (state.project?.token !== next.project?.token || state.project?.tools !== next.project?.tools))
        el('confirm').checked = false;
      if (state && state.project?.token !== next.project?.token) {
        drafts.clear();
        handoffs.clear();
        closeHistory();
        handoff = null;
        el('prompt').value = '';
      }
      // Approval covers the named model and reviewer, even if a provider
      // with the same identifier was reconfigured in a different window.
      if (state && [app(), review()].some(p => p && !next.apps.some(a =>
        a.id === p.id && a.kind === p.kind && a.model === p.model))) el('confirm').checked = false;
      const wasRunning = selectedChat()?.runId;
      state = next;
      const session = selectedChat();
      if (wasRunning !== session?.runId) el('confirm').checked = false;
      renderChats();
      if (counts[taskId] !== busy()) {
        counts[taskId] = busy();
        window.G0DConclave?.updateHeaderBadge();
      }
      const model = el('app').value;
      options(el('app'), state.apps.map(p => [p.name + ' · ' + p.model, p.id]));
      if (state.apps.some(a => a.id === model)) el('app').value = model;
      if (model && model !== el('app').value) {
        el('confirm').checked = false;
        linking = false;
      }
      if (draftApp !== el('app').value) {
        if (draftApp && !selected && !handoff) saveDraft();
        draftApp = el('app').value;
        if (!selected && !handoff) el('prompt').value = drafts.get(draftKey()) || '';
      }
      reviewers();
      const project = task();
      const copy = project?.sourcePath && project.workspaceMode === 'copy';
      el('folder').title = state.project?.cwd || '';
      el('folder').textContent = !state.project ? 'Open a project or attach a repository to this chat.'
        : !state.apps.length ? 'Connect Codex, Claude Code or Antigravity in Models. Privacy settings may restrict available apps.'
        : copy ? 'Project · ' + projectLabel(project) + ' · Isolated copy'
        : session ? 'Project · ' + (state.project.cwd.split(/[\\/]/).pop() || state.project.cwd) : state.project.cwd;
      el('attach').hidden = !!state.project || window.G0DApp.getSelectedData()?.task?.workspaceKind !== 'conversation';
      el('form').hidden = !session && (!state.project || !state.apps.length);
      el('inventory').hidden = !!session && !!state.project && !!state.apps.length;
      el('links').hidden = el('actions').hidden = !session;
      const pair = state.sessions.find(s => s.id === (session?.reviewId || session?.reviewOf));
      el('pair').hidden = !pair;
      el('pair').textContent = session?.reviewOf ? 'View original' : 'Second opinion';
      el('pair').onclick = () => { if (pair && !pending) select(pair.id); };
      const nativeId = session?.nativeId;
      el('resume').hidden = !nativeId;
      el('open').hidden = !nativeId || session?.kind !== 'codex';
      if (!el('open').hidden) el('open').href = 'codex://threads/' + nativeId;
      else el('open').removeAttribute('href');
      el('sync').hidden = !nativeId || session.kind !== 'codex' || !session.connected;
      sourceText = state.messages.findLast(m => m.role === 'assistant' || m.role === 'user')?.text || '';
      destinations(session);
      updateForm();
      const signature = JSON.stringify([selected, state.messages]);
      if (signature === lastLog) return;
      lastLog = signature;
      const log = el('log');
      const follow = log.dataset.chat !== selected || log.scrollTop + log.clientHeight >= log.scrollHeight - 20;
      log.replaceChildren(...state.messages.map(m => {
        if (m.transfer) {
          const detail = document.createElement('details');
          const summary = document.createElement('summary');
          summary.textContent = m.transfer === 'review' ? 'Sent for review' : 'Feedback returned to the lead';
          detail.append(summary, document.createTextNode(m.text));
          return detail;
        }
        const node = document.createElement('div');
        const label = document.createElement('strong');
        label.textContent = m.role === 'user' ? 'You' : m.role === 'tool' ? 'Tool' : session.name;
        node.dataset.role = m.role;
        node.append(label, document.createTextNode(m.text));
        return node;
      }));
      log.dataset.chat = selected;
      if (follow) log.scrollTop = log.scrollHeight;
      const list = el('chats'), picked = list.querySelector('[aria-pressed=true]');
      if (picked && !list.matches(':focus-within')) {
        const offset = picked.getBoundingClientRect().top - list.getBoundingClientRect().top;
        if (offset < 0 || offset + picked.offsetHeight > list.clientHeight) list.scrollTop += offset;
      }
    }
    async function load() {
      clearTimeout(view.timer);
      const n = ++seq;
      try {
        const next = await api(route + '?session=' + encodeURIComponent(selected), { signal: AbortSignal.timeout(9000) });
        if (!live() || n !== seq) return;
        misses = 0;
        el('offline').hidden = true;
        const restore = !state && previous && next.project?.token === previous.token;
        if (!state && previous && !restore) {
          handoffs.clear();
          drafts.clear();
          saved.delete(taskId);
          if (selected) return select('', null, true);
        }
        const has = id => !id || next.sessions.some(s => s.id === id);
        for (const id of drafts.keys()) if (!id.startsWith('new:') && !has(id)) drafts.delete(id);
        for (const [id, source] of handoffs) if (!has(id) || !has(source.id)) handoffs.delete(id);
        if (!has(selected) || (handoff && !has(handoff.id))) return select('', null, true);
        if (restore) {
          handoff = handoffs.get(selected);
          el('prompt').value = handoff?.text ?? drafts.get(draftKey()) ?? '';
          options(el('app'), next.apps.map(p => [p.name + ' · ' + p.model, p.id]));
          if (next.apps.some(a => a.id === previous.app)) el('app').value = previous.app;
        } else if (!state && next.running && !preferred) {
          state = next;
          return select(next.running);
        }
        const focusRequested = preferred && (!state || next.project);
        paint(next);
        if (focusRequested) view.focusApp();
        if (next.running) view.timer = setTimeout(load, 900);
      } catch {
        if (!live() || n !== seq) return;
        ++misses;
        el('confirm').checked = false;
        el('offline').hidden = false;
        if (state) { renderChats(); updateForm(); }
        // Retry reads only. A failed POST may already have reached the app.
        view.timer = setTimeout(load, Math.min(10000, 1000 * 2 ** Math.min(misses - 1, 4)));
      }
    }
    function select(id, source, discard = false) {
      closeHistory();
      if (!discard) saveDraft();
      if (source) handoffs.set(id, source);
      handoff = handoffs.get(id);
      selected = id;
      sourceText = '';
      if (!id && handoff?.app) el('app').value = draftApp = handoff.app;
      el('review').value = '';
      el('return').checked = false;
      el('minutes').value = '4';
      linking = false;
      el('target').hidden = true;
      el('handoff').setAttribute('aria-expanded', 'false');
      el('prompt').value = handoff?.text ?? drafts.get(draftKey()) ?? '';
      el('confirm').checked = false;
      el('error').textContent = '';
      el('form').hidden = true;
      root.scrollTop = 0;
      void load();
    }
    async function act(action) {
      if (!live() || pending || !state) return;
      const submitting = ['send','start','link','steer','queue'].includes(action);
      if (submitting && el('send').disabled) return;
      pending = true;
      ++seq;
      clearTimeout(view.timer);
      el('error').textContent = '';
      updateForm();
      try {
        const target = action === 'stop' && selectedChat()?.waitingFor
          ? state.sessions.find(s => s.id === selectedChat().waitingFor) : selectedChat();
        const result = await api(route, { method: 'POST', body: JSON.stringify({
          action, id: target?.id, runId: target?.runId, project: state.project?.token,
          ...(['start','send'].includes(action) ? { minutes: Number(el('minutes').value) } : {}),
          ...(action === 'start' && review() ? { reviewerId: review().id, reviewerModel: review().model, shareReply: true, returnReview: el('return').checked } : {}),
          providerId: app()?.id, model: app()?.model, projectTools: state.project?.tools,
          confirmed: action === 'refresh' || el('confirm').checked,
          ...(action === 'link' ? { link: el('prompt').value } : submitting ? { prompt: el('prompt').value } : {}),
        }) });
        if (submitting || action === 'forget') {
          if (handoff || action === 'forget') handoffs.delete(selected);
          if ((!handoff && !linking) || action === 'forget') drafts.delete(draftKey());
          if (live()) select(result.id || '', null, true);
        } else if (live()) void load();
      } catch (err) {
        if (live()) { el('confirm').checked = false; el('error').textContent = err.message; void load(); }
      } finally { pending = false; }
    }
    el('new').onclick = () => select('');
    el('history').onclick = () => {
      if (!el('archive').hidden) return closeHistory();
      el('history').setAttribute('aria-expanded', 'true');
      el('archive').hidden = false;
      el('search').focus();
      void history();
    };
    el('search').oninput = filterHistory;
    el('retry').onclick = () => { el('error').textContent = ''; reload(); };
    el('attach').onclick = () => window.openChatCode?.(window.G0DApp.getSelectedData().task);
    el('app').onchange = () => {
      saveDraft();
      draftApp = el('app').value;
      if (!handoff) el('prompt').value = drafts.get(draftKey()) || '';
      linking = false;
      el('return').checked = el('confirm').checked = false;
      reviewers();
      updateForm();
    };
    el('review').onchange = () => { el('return').checked = el('confirm').checked = false; updateForm(); };
    el('return').onchange = el('minutes').onchange = () => { el('confirm').checked = false; updateForm(); };
    el('import').onclick = () => {
      if (!linking) saveDraft();
      linking = !linking;
      el('confirm').checked = false;
      el('prompt').value = linking ? '' : drafts.get(draftKey()) || '';
      updateForm();
      el('prompt').focus();
    };
    el('mission').onclick = () => {
      el('prompt').value = String(window.G0DApp.getSelectedData()?.task?.objective || '').slice(0, 16000);
      updateForm(); el('prompt').focus();
    };
    // The other app only reads. Its answer becomes a draft in the chat, where the user can edit it, and nothing runs until they send it.
    function handToGodmode() {
      const session = selectedChat();
      if (!canHandToGodmode(session)) return;
      const name = session.name;
      const input = document.querySelector('#composer-input');
      const text = `Carry out this plan from ${name}. Check it against the project first, because it can contain mistakes. It gives no permission beyond this chat's own settings.\n\nPlan from ${name}:\n${sourceText.trim().replace(/^/gm, '> ')}`;
      const draft = [input.value, text].filter(Boolean).join('\n\n');
      if (input.maxLength >= 0 && draft.length > input.maxLength) { el('error').textContent = 'This reply is too long to hand over. Ask for a shorter plan.'; return; }
      window.G0DConclave.close();
      input.value = draft;
      input.dispatchEvent(new Event('input', { bubbles: true }));
      input.focus();
      window.G0DApp.toast('Plan added to your message. Check it, then send.');
    }
    el('handoff').onclick = () => {
      el('target').hidden = !el('target').hidden;
      el('handoff').setAttribute('aria-expanded', String(!el('target').hidden));
      if (!el('target').hidden) el('target').focus();
    };
    el('target').onchange = () => {
      const target = el('target').value;
      if (!target || !sourceText) return;
      el('target').value = '';
      if (target === 'godmode') { handToGodmode(); return; }
      const fresh = target.startsWith('new:');
      const id = fresh ? '' : target;
      if (handoffs.has(id)) {
        select(id);
        el('error').textContent = 'An unfinished delegation is open here. Send or cancel it before replacing it.';
        return;
      }
      select(id, { name: selectedChat().name, id: selected, text: sourceText, app: fresh ? target.slice(4) : '' });
    };
    el('cancel').onclick = () => {
      handoffs.delete(selected);
      select(handoff.id, null, true);
    };
    el('prompt').oninput = el('confirm').onchange = updateForm;
    el('prompt').onkeydown = event => {
      if (event.key !== 'Enter' || !(event.metaKey || event.ctrlKey) || event.isComposing || event.repeat) return;
      event.preventDefault();
      event.stopPropagation();
      if (!el('send').disabled) el('form').requestSubmit();
      else if (!el('confirm').checked) el('confirm').focus();
    };
    el('form').onsubmit = e => { e.preventDefault(); void act(linking ? 'link' : selected ? selectedChat()?.steering || 'send' : 'start'); };
    for (const name of ['stop','forget','sync','unqueue']) el(name).onclick = () => act(name === 'sync' ? 'refresh' : name);
    el('resume').onclick = async () => {
      const s = selectedChat();
      const command = ({ codex: 'codex resume ', claude: 'claude --resume ', 'antigravity-cli': 'agy --conversation ' })[s.kind] + s.nativeId;
      try { await navigator.clipboard.writeText(command); window.toast?.('Copied. Run in this project folder.'); }
      catch { el('status').textContent = command; }
    };
    void load();
  }
  window.G0DNativeApps = { show, hide, reset, observeTasks, active: () => Object.values(counts).reduce((total, count) => total + count, 0),
    liveTask: id => counts[id] ? id : Object.keys(counts).find(key => counts[key]),
    syncTask: task => current?.syncTask?.(task), choose: id => current?.choose?.(id), syncProject: () => current?.updateProject?.() };
})();
