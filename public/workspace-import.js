// Local workspace preview. A selected Claude project file stays in this dialog until apply.
window.WorkspaceImport = (() => {
  const root = $('#workspace-import');
  const review = $('#workspace-review');
  const transcript = $('#workspace-transcript');
  const results = $('#workspace-results');
  const library = $('#workspace-library');
  const source = $('#workspace-source');
  const label = () => source.selectedOptions[0].textContent;
  const scan = $('#workspace-scan');
  const status = $('#workspace-status');
  const esc = value => escapeHTML(String(value ?? ''));
  const url = '/api/import/workspace';
  const post = body => api(url, { method: 'POST', body: JSON.stringify({ source: source.value, ...body }) });
  const button = (action, text, id = '') => `<button type="button" class="button button-quiet" data-move="${action}" data-ref="${esc(id)}">${esc(text)}</button>`;
  const note = text => `<p class="field-help">${esc(text)}</p>`;
  const warnings = list => list.length ? `<details><summary>Needs attention · ${list.length}</summary>
    <div class="migration-list">${list.map(note).join('')}</div></details>` : '';
  const option = (type, key, title, detail, checked = false) => `<label class="migration-check">
    <input type="checkbox" data-group="${type}" value="${esc(key)}" ${checked ? 'checked' : ''}>
    <span>${esc(title)}<small>${esc(detail)}</small></span></label>`;
  let busy = false, plan = null, batch = null, offset = 0;
  function reset() {
    plan = null;
    transcript.replaceChildren();
    scan.classList.replace('button-secondary', 'button-primary');
    review.replaceChildren();
    scan.textContent = 'Review import';
  }

  function renderPlan(p) {
    const prefs = p.prefs;
    const hasChats = p.chats || p.appChats;
    const schedules = p.schedules.filter(s => !s.reason);
    const exceptions = p.schedules.filter(s => s.reason).map(s => s.name + ' · ' + s.reason);
    const zone = p.zone;
    const dates = s => s.next.map(d => new Date(d).toLocaleString(undefined, {
      timeZone: zone, ...(s.kind === 'once' ? { year: 'numeric' } : {}), month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit',
    })).join(' · ');
    scan.classList.replace('button-primary', 'button-secondary');
    scan.textContent = 'Rescan';
    review.innerHTML = `<div class="migration-choices">
      ${p.chats ? option('chats', 'all', (p.appChats ? 'Available conversations · ' : 'All conversations · ') + p.chats,
        (p.archived ? p.archived + ' archived. ' : '') + 'Keeps message text locally. Skips tool logs, attachments and internal reasoning.', true) : p.appChats ? '' : note('No local conversations found for ' + label() + '.')}
      ${p.source === 'antigravity' ? (p.includeCli
        ? (p.appChats ? option('copyApp', 'app', 'Import App chats · ' + p.appChats,
          'When needed, copy full chat databases into Antigravity CLI, including tool history. Copies remain in the CLI after undo. Godmode saves message text only.') : '')
          + (p.cliChats ? note(p.cliChats + (p.cliChats === 1 ? ' additional conversation' : ' additional conversations') + ' from Antigravity CLI.') : '')
        : p.canReplay ? button('cli', 'Check App and CLI history') + note('Lists older chats using your connected CLI. The CLI may contact Google or run its configured hooks. You choose what to import.')
        : note('To include older chats, connect Antigravity CLI in Models & connections. Your privacy settings must allow it.')) : ''}
      ${p.projects.length ? `<details><summary>Project folders · ${p.projects.length}</summary>
        ${note('Paths only. Review and attach a repository when you open a chat.')}
        <div class="migration-list">${p.projects.map(note).join('')}</div></details>` : ''}
      ${hasChats ? option('preferences', 'match', 'Match models and reasoning',
        'Use an exact connected model when available. Check the selected model before sending.', true) : ''}
      ${p.skills.length ? `<details><summary>Skills and saved prompts · ${p.skills.length}</summary>
        ${note('Choose trusted instructions to save as local skills. Existing names are skipped.')}
        <div class="migration-list">${p.skills.map(name => option('skills', name, name, 'Markdown only')).join('')}</div></details>` : ''}
      ${p.source === 'claude' ? (p.projectTasks
        ? note('Project schedules included. Choose a folder in Loops before enabling them. Rescan to remove the file.')
        : button('project-file', 'Add project schedules') + note('Optional · Choose .claude/scheduled_tasks.json from a project.')) : ''}
      ${schedules.length ? `<details><summary>Schedules · ${schedules.length}</summary>
        ${note('Imported paused and read-only. Runs start fresh in Loops. Pause the original before enabling a copy. Next runs in ' + zone + '.')}
        <div class="migration-list">${schedules.map(s => option('schedules', s.id, s.name,
          [s.sourcePath, s.kind === 'once' ? 'Once' : s.expression, dates(s)].filter(Boolean).join(' · '))).join('')}</div></details>` : ''}
      <details><summary>Permissions and connections</summary>
        ${hasChats ? option('plan', 'plan', 'Start in Plan mode', 'Review changes before editing. No permission grants are copied.', prefs.sandbox_mode === 'read-only') : ''}
        ${note([prefs.sandbox_mode, prefs.approval_policy].filter(Boolean).join(' / ') || 'No permission settings found')}
        ${note('Suggested · ' + p.permission + '. Godmode keeps your current defaults. Commands and network start off for imported chats.')}
        ${note('No credentials, tool grants or memory entries are copied.')}
        ${p.mcp.length ? note('Reconnect MCP servers manually · ' + p.mcp.join(', ')) : ''}
      </details>
      ${warnings([...p.warnings, ...exceptions])}
    </div>
    <div class="migration-row"><span class="field-help">Sync skips chats you continued here.</span>
    <div>${button('cancel','Cancel')}<button type="button" id="workspace-apply" class="button button-primary" data-move="apply">Import selected</button></div></div>`;
    update();
  }

  function update() {
    const apply = $('#workspace-apply');
    if (!apply) return;
    const chats = review.querySelector('[data-group="chats"]:checked, [data-group="copyApp"]:checked');
    for (const pref of review.querySelectorAll('[data-group="preferences"],[data-group="plan"]')) pref.disabled = !chats;
    apply.disabled = busy || !review.querySelector('input:checked:enabled:not([data-group="preferences"]):not([data-group="plan"])');
  }

  let historyRequest = 0;
  async function list(start = 0) {
    const request = ++historyRequest;
    const app = source.value;
    const data = await api(url + '/history?source=' + app + '&offset=' + start);
    if (request !== historyRequest || source.value !== app) return;
    offset = start;
    batch = data.batch;
    library.innerHTML = `${data.chats.length ? `<details><summary>Imported conversations</summary>
      <div class="migration-list">${data.chats.map(c => `<div class="migration-row">
        <div>${esc(c.title)}${c.project ? note(c.project) : ''}</div>
        <div>${button('archive','Transcript',c.id)}${c.project && !c.attached ? button('project','Review folder',c.id) : ''}
        ${button('open','Open',c.id)}</div></div>`).join('')}</div>
      ${start ? button('back','Previous') : ''}${data.more ? button('more','Next') : ''}</details>` : ''}
      ${batch ? button('undo','Undo last import') : ''}`;
    if (start) library.querySelector('details').open = true;
  }

  async function archive(id, start) {
    const data = await api(url + '/history?source=' + source.value + '&id=' + encodeURIComponent(id) + '&offset=' + start);
    transcript.innerHTML = `<div class="migration-row"><h4>Transcript · ${data.total} messages</h4>${button('close','Close')}</div>
      <div class="migration-list migration-transcript" tabindex="0">${data.messages.map(m =>
        `<strong>${m.role === 'user' ? 'You' : esc(data.label || 'Assistant')}</strong><p>${esc(m.text)}</p>`).join('')}</div>
      ${start ? button('previous','Previous',id) : ''}${start + data.messages.length < data.total ? button('next','Next',id) : ''}`;
    transcript.dataset.offset = String(start);
    transcript.scrollIntoView({ block: 'nearest' });
  }

  async function readProjectTasks(file) {
    if (file.size > 480 * 1024) throw Error('Choose a Claude schedule file under 480 KB.');
    let tasks;
    try { tasks = JSON.parse(await file.text()).tasks; } catch {}
    if (!Array.isArray(tasks) || !tasks.length || tasks.some(t => !t || typeof t !== 'object')) throw Error('Choose a project’s .claude/scheduled_tasks.json file.');
    return tasks.map(({ id, name, prompt, cron, recurring, timezone, timeZone, runAt, fireAt, oneShot, sessionId, agentId, threadId }) =>
      ({ id, name, prompt, cron, recurring, timezone, timeZone, runAt, fireAt, oneShot, sessionId, agentId, threadId }));
  }

  async function execute(action, id) {
    if (busy) return;
    if (action === 'project-file') {
      const picker = document.createElement('input');
      picker.type = 'file';
      picker.accept = '.json';
      picker.onchange = () => {
        if (picker.files[0] && source.value === 'claude') execute('project-tasks', picker.files[0]);
      };
      picker.click();
      return;
    }
    busy = true;
    root.setAttribute('aria-busy', 'true');
    source.disabled = scan.disabled = true;
    update();
    try {
      if (action === 'scan' || action === 'cli' || action === 'project-tasks') {
        const projectTasks = action === 'project-tasks' ? await readProjectTasks(id) : undefined;
        reset();
        results.replaceChildren();
        status.textContent = action === 'cli' ? 'Checking App and CLI history…' : 'Checking local ' + label() + ' files…';
        plan = await post({ previewOnly: true, includeCli: action === 'cli', projectTasks });
        if (!$('#settings-dialog').open) return reset();
        plan.projectTasks = projectTasks;
        renderPlan(plan);
        status.textContent = '';
      } else if (action === 'apply' && plan) {
        const selected = group => [...review.querySelectorAll(`[data-group="${group}"]:checked`)].map(el => el.value);
        const selection = { revision: plan.revision, includeCli: plan.includeCli, projectTasks: plan.projectTasks, chats: !!selected('chats').length, preferences: !!selected('preferences').length, planMode: !!selected('plan').length,
          copyApp: !!selected('copyApp').length, skills: selected('skills'), schedules: selected('schedules') };
        reset();
        status.textContent = 'Importing on this device… You can close Settings.';
        const r = await post(selection);
        status.textContent = [
          r.imported && r.imported + (r.imported === 1 ? ' new chat' : ' new chats'), r.updated && r.updated + ' synced',
          r.archived && r.archived + (r.archived === 1 ? ' transcript added' : ' transcripts added'), r.skills && r.skills + (r.skills === 1 ? ' skill' : ' skills'),
          r.schedules && r.schedules + (r.schedules === 1 ? ' paused schedule' : ' paused schedules'),
          r.copied && r.copied + ' copied to Antigravity CLI', r.existing && r.existing + ' already here',
        ].filter(Boolean).join(' · ') || 'No changes';
        results.innerHTML = warnings(r.warnings) + button('permissions', 'Review permissions') + (r.schedules ? button('loops','Open Loops') : '');
        await list();
        await refresh();
        if (!$('.import-harness-card').hidden) await loadImportDiscovery();
      } else if (action === 'undo' && batch) {
        const undo = batch;
        if (!await confirmModal({ title: 'Undo last ' + label() + ' import?', message: 'Remove unchanged copies and roll back the latest sync. Edited chats, attached projects and changed schedules stay here. ' + (source.value === 'antigravity' ? 'Copies in Antigravity CLI stay there.' : 'Original files stay untouched.'), confirmLabel: 'Undo import', danger: true })) return;
        const r = await post({ undo });
        reset();
        status.textContent = `${r.removed} changes undone · ${r.kept} kept`;
        results.replaceChildren();
        await list();
        await refresh();
        if (!$('.import-harness-card').hidden) await loadImportDiscovery();
      } else if (action === 'cancel') reset();
      else if (action === 'close') transcript.replaceChildren();
      else if (action === 'archive') await archive(id, 0);
      else if (action === 'next' || action === 'previous') await archive(id, Number(transcript.dataset.offset) + (action === 'next' ? 30 : -30));
      else if (action === 'back' || action === 'more') {
        await list(offset + (action === 'more' ? 50 : -50));
        library.querySelector('details').open = true;
      } else if (action === 'permissions') await selectSettingsPane('tools', { scrollTo: '#permission-gate-section' });
      else if (action === 'loops') await selectSettingsPane('schedules');
      else if (action === 'open' || action === 'project') {
        $('#settings-dialog').close();
        await selectTask(id);
        if (action === 'project' && selectedId === id) $('#open-worktrees')?.click();
      }
    } catch (error) {
      status.textContent = error.message;
    } finally {
      busy = false;
      root.removeAttribute('aria-busy');
      source.disabled = scan.disabled = false;
      update();
    }
  }

  $('#show-chat-import').addEventListener('click', () => selectSettingsPane('import', { migrate: false }));
  $('#settings-dialog').addEventListener('close', event => {
    // The native close event is queued. Do not clear a newly reopened review.
    if (event.currentTarget.open) return;
    historyRequest++;
    if (!busy || plan) reset();
    transcript.replaceChildren();
    library.replaceChildren();
    results.replaceChildren();
  });
  scan.addEventListener('click', () => execute('scan'));
  review.addEventListener('change', update);
  root.addEventListener('click', event => {
    const el = event.target.closest('[data-move]');
    if (el) execute(el.dataset.move, el.dataset.ref);
  });
  async function open() {
    if (busy) return;
    reset();
    batch = null;
    library.replaceChildren();
    results.replaceChildren();
    status.textContent = '';
    try { await list(); } catch (e) { status.textContent = e.message; }
  }
  source.addEventListener('change', open);
  return { open };
})();
