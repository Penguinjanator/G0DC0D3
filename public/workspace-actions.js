/* G0DC0D3 Project Locations, API Key Submission & Global Actions (split from public/workspace-events.js) */
function normalizeProjectPath(raw) {
  const s = String(raw ?? '').trim();
  if (!s) return '';
  if (s === '/' || /^[A-Za-z]:[\\/]?$/.test(s)) return s;
  return s.replace(/[\\/]+$/, '');
}

function projectBaseName(folderPath) {
  const clean = normalizeProjectPath(folderPath);
  return clean.split(/[\\/]/).filter(Boolean).pop() || clean;
}

function projectParentDir(folderPath) {
  const clean = normalizeProjectPath(folderPath);
  const parts = clean.split(/[\\/]/);
  if (parts.length <= 2) return clean;
  return parts.slice(0, -1).join('/');
}

function loadRecentProjects() {
  const merged = [];
  const seen = new Set();
  const pushItem = (rawPath, name, mode, lastUsed) => {
    const clean = normalizeProjectPath(rawPath);
    const dedupeKey = clean.replace(/^\/private\/(tmp|var)\//, '/$1/');
    if (!clean || seen.has(dedupeKey)) return;
    seen.add(dedupeKey);
    merged.push({
      path: clean,
      name: name || projectBaseName(clean),
      mode: mode === 'worktree' ? 'worktree' : 'copy',
      lastUsed: Number(lastUsed || 0),
    });
  };
  try {
    const raw = JSON.parse(localStorage.getItem(RECENT_PROJECTS_KEY) || '[]');
    if (Array.isArray(raw)) {
      for (const item of raw) {
        if (item && typeof item.path === 'string' && item.path.trim()) {
          pushItem(item.path, item.name, item.mode, item.lastUsed);
        }
      }
    }
  } catch {}
  for (const t of (state.tasks || [])) {
    const p = t?.sourcePath || t?.codeWorkspace?.root;
    if (typeof p === 'string' && p.trim()) {
      pushItem(p, projectBaseName(p), t?.codeWorkspace ? 'worktree' : 'copy', Date.parse(t.updatedAt || t.createdAt || '') || 0);
    }
  }
  return merged.sort((a, b) => (b.lastUsed || 0) - (a.lastUsed || 0)).slice(0, 8);
}

function saveRecentProjects(list) {
  try { localStorage.setItem(RECENT_PROJECTS_KEY, JSON.stringify(list.slice(0, 8))); } catch {}
}

function recordRecentProject(folderPath, mode = 'copy') {
  const clean = normalizeProjectPath(folderPath);
  if (!clean) return;
  const current = loadRecentProjects().filter(item => item.path !== clean);
  current.unshift({ path: clean, name: projectBaseName(clean), mode: mode === 'worktree' ? 'worktree' : 'copy', lastUsed: Date.now() });
  saveRecentProjects(current);
  renderCreateRecentProjects();
  renderProjectPopover();
}
window.G0DRecordRecentProject = recordRecentProject;

function removeRecentProject(folderPath) {
  const clean = normalizeProjectPath(folderPath);
  saveRecentProjects(loadRecentProjects().filter(item => item.path !== clean));
  renderCreateRecentProjects();
  renderProjectPopover();
}

function renderCreateRecentProjects() {
  const bar = $('#create-recent-projects');
  if (!bar) return;
  const recent = loadRecentProjects();
  if (!recent.length) { bar.classList.add('hidden'); bar.textContent = ''; return; }
  bar.classList.remove('hidden');
  bar.innerHTML = `<span class="recent-projects-label">Recent</span>${recent.slice(0, 5).map(item => `<button type="button" class="recent-project-chip" data-recent-create-path="${escapeHTML(item.path)}" title="${escapeHTML(item.path)}"><span>${escapeHTML(item.name)}</span></button>`).join('')}`;
}

async function scanPendingProjectPreview(folderPath, { notifyOnResult = false } = {}) {
  const clean = normalizeProjectPath(folderPath);
  if (!clean) return;
  const seq = ++pendingProjectPreviewSeq;
  pendingProjectPreview = { sourceInput: clean, loading: true, error: null };
  renderProjectPopover();
  try {
    const res = await api('/api/workspaces/preview', { method: 'POST', body: JSON.stringify({ sourcePath: clean }) });
    if (seq !== pendingProjectPreviewSeq || pendingProject?.path !== clean) return;
    pendingProjectPreview = {
      ...res,
      sourceInput: clean,
      fileCount: Array.isArray(res.files) ? res.files.length : 0,
      omittedCount: Array.isArray(res.omitted) ? res.omitted.length : 0,
      loading: false,
      error: null,
    };
    try { localStorage.setItem(PENDING_PROJECT_KEY, JSON.stringify(pendingProject)); } catch {}
    recordRecentProject(clean, 'copy');
    if (notifyOnResult) toast(`Attached ${pendingProject.name} (Isolated Copy).`);
  } catch (err) {
    if (seq !== pendingProjectPreviewSeq) return;
    const msg = err?.message || 'Unable to scan folder';
    pendingProjectPreview = { sourceInput: clean, loading: false, error: msg };
    // Never leave an invalid/rejected path attached or persisted to Recent Projects!
    if (pendingProject?.path === clean) {
      pendingProject = null;
      draftShellNetwork = false;
      syncSecurityPostureChrome();
      try { localStorage.removeItem(PENDING_PROJECT_KEY); } catch {}
    }
    syncWorkspaceContext(null);
    if (notifyOnResult) toast(msg);
  }
  renderProjectPopover();
}

function setPendingProject(folderPath, mode = 'copy', { notify = false } = {}) {
  const clean = normalizeProjectPath(folderPath);
  if (draftShellNetwork && (pendingProject?.path !== clean || pendingProject?.mode !== mode)) {
    draftShellNetwork = false;
    syncSecurityPostureChrome();
  }
  if (!clean) {
    pendingProject = null;
    pendingProjectPreview = null;
    pendingProjectPreviewSeq += 1;
    try { localStorage.removeItem(PENDING_PROJECT_KEY); } catch {}
    syncWorkspaceContext(null);
    renderProjectPopover();
    if (notify) toast('Detached project.');
    return;
  }
  const normalizedMode = mode === 'worktree' ? 'worktree' : 'copy';
  pendingProject = { path: clean, name: projectBaseName(clean), mode: normalizedMode };
  if (normalizedMode === 'copy') {
    if (!pendingProjectPreview || pendingProjectPreview.sourceInput !== clean || pendingProjectPreview.error) {
      void scanPendingProjectPreview(clean, { notifyOnResult: notify });
    } else {
      try { localStorage.setItem(PENDING_PROJECT_KEY, JSON.stringify(pendingProject)); } catch {}
      recordRecentProject(clean, normalizedMode);
      if (notify) toast(`Attached ${pendingProject.name} (Isolated Copy).`);
    }
  } else {
    pendingProjectPreview = null;
    try { localStorage.setItem(PENDING_PROJECT_KEY, JSON.stringify(pendingProject)); } catch {}
    recordRecentProject(clean, normalizedMode);
    if (notify) toast(`Attached ${pendingProject.name} (Git Worktree).`);
  }
  syncWorkspaceContext(null);
  renderProjectPopover();
}

function handleDroppedFolderPath(folderPath) {
  const clean = normalizeProjectPath(folderPath);
  if (!clean) return;
  if ($('#create-dialog')?.open) {
    setCreateSource('project');
    $('#create-source-path').value = clean;
    void previewImport();
    toast(`Loaded ${projectBaseName(clean)} into New Task.`);
    return;
  }
  if ($('#tree-dialog')?.open) {
    const input = $('#tree-folder');
    if (input) input.value = clean;
    toast(`Loaded ${projectBaseName(clean)} into Git Worktrees.`);
    return;
  }
  const task = selectedData?.task;
  if (task?.workspaceKind === 'conversation' && typeof window.openChatCode === 'function') {
    recordRecentProject(clean, 'worktree');
    void window.openChatCode(task).then(() => {
      const input = $('#tree-folder');
      if (input) input.value = clean;
    });
    toast(`Ready to attach ${projectBaseName(clean)} worktree.`);
    return;
  }
  if (selectedId) newConversation({ keepPendingProject: true });
  setPendingProject(clean, pendingProject?.mode || 'copy', { notify: true });
  $('#composer-input')?.focus();
}

window.G0DAttachProjectFromPicker = (folder) => {
  const clean = normalizeProjectPath(folder);
  if (!clean) return;
  const task = selectedData?.task;
  if (task?.workspaceKind === 'conversation' && typeof window.openChatCode === 'function') {
    closeProjectPopover();
    recordRecentProject(clean, 'worktree');
    void window.openChatCode(task).then(() => {
      const input = $('#tree-folder');
      if (input) input.value = clean;
    });
    return;
  }
  if (selectedId) newConversation({ keepPendingProject: true });
  setPendingProject(clean, pendingProject?.mode || 'copy', { notify: true });
  closeProjectPopover();
  $('#composer-input')?.focus();
};

window.addEventListener('godcode-folder-drag', event => {
  const active = Boolean(event?.detail?.active);
  $('#composer-form')?.classList.toggle('is-folder-drop-target', active);
});
window.addEventListener('godcode-folder-drop', event => {
  $('#composer-form')?.classList.remove('is-folder-drop-target');
  const dirPath = typeof event?.detail?.path === 'string' ? event.detail.path : '';
  if (dirPath) handleDroppedFolderPath(dirPath);
});

function closeProjectPopover() {
  const pop = $('#project-popover');
  if (!pop || pop.classList.contains('hidden')) return;
  pop.classList.add('hidden');
  $('#composer-project')?.setAttribute('aria-expanded', 'false');
  lastDialogCloseAt = Date.now();
}

function positionProjectPopover() {
  const pop = $('#project-popover');
  const btn = $('#composer-project');
  if (!pop || !btn || pop.classList.contains('hidden')) return;
  const rect = resolveAnchorRect(btn);
  const popW = Math.min(400, window.innerWidth - 24);
  const left = Math.max(12, Math.min(window.innerWidth - popW - 12, rect.left));
  const bottom = Math.min(window.innerHeight - 180, Math.max(12, window.innerHeight - rect.top + 8));
  pop.style.left = `${Math.round(left)}px`;
  pop.style.bottom = `${Math.round(bottom)}px`;
}

function describeEffectiveBoundary(task, { localOnly, globalRules } = {}) {
  if (!task) {
    return {
      mode: null,
      modeLabel: 'No session selected',
      root: '',
      extras: [],
      workspaceLine: 'No session selected',
      approvalsLine: 'Unavailable',
      networkLine: 'No session selected',
      compactLine: 'Select a session to inspect workspace boundaries.',
    };
  }
  const b = task.boundary || {};
  const ws = b.workspaceScope || {};
  const appr = b.actionApprovals || {};
  const net = b.networkGrant || {};
  const mode = ws.mode || task.workspaceMode || (task.workspaceKind === 'conversation' ? 'conversation' : 'copy');
  const modes = {
    copy: 'Isolated copy',
    live_ro: 'Live folder (read-only)',
    live_rw: 'Live folder (editable)',
    conversation: 'Isolated chat',
  };
  const modeLabel = Object.hasOwn(modes, mode) ? modes[mode] : 'Unrecognized workspace mode';
  const root = ws.path || task.workspace || 'Path unavailable';
  const extras = Array.isArray(ws.extraDirectories)
    ? ws.extraDirectories
    : (Array.isArray(task.extraDirectories) ? task.extraDirectories : []);
  const extraParts = extras.map(g => `${g.alias ? `@extra/${g.alias}: ` : ''}${g.path || 'Path unavailable'} (${g.access === 'rw' ? 'read/write' : g.access === 'ro' ? 'read-only' : 'access unavailable'})`);
  const workspaceLine = `${modeLabel} — ${root}${extraParts.length ? `; extra directories: ${extraParts.join('; ')}` : '; no extra directory grants'}`;

  const inherited = appr.source ? appr.source === 'inherited' : !Array.isArray(task.permissionRules);
  const effectiveRules = inherited ? (Array.isArray(globalRules) ? globalRules : state?.permissions?.rules) : task.permissionRules;
  const hasClassifier = typeof detectPermissionPreset === 'function';
  const presetLabels = typeof PERMISSION_PRESET_LABELS === 'object' && PERMISSION_PRESET_LABELS !== null ? PERMISSION_PRESET_LABELS : null;
  const preset = Array.isArray(effectiveRules) && hasClassifier ? detectPermissionPreset(effectiveRules) : (appr.preset ?? null);
  const ruleCount = Array.isArray(effectiveRules) ? effectiveRules.length : appr.ruleCount;
  const presetText = preset === 'custom' && Array.isArray(effectiveRules) && typeof permissionSummary === 'function'
    ? permissionSummary(effectiveRules) : preset === null ? null : (presetLabels?.[preset] || (Number.isInteger(ruleCount) ? `Custom (${ruleCount})` : 'Custom'));
  const approvalsLine = task.fixtureId
    ? 'No approval rules (test fixture)'
    : (presetText ? `${presetText} (${inherited ? 'inherited default' : 'session override'})` : 'Unavailable');

  const requested = net.requested ?? task.execution?.network;
  const cmdEnabled = net.commandExecution ?? task.execution?.enabled;
  const airgap = state?.privacy?.settings?.privateOnly || (localOnly ?? state?.privacy?.settings?.localOnly ?? net.localOnly);
  const inPlanMode = Boolean(appr.planMode ?? task.planMode);
  let networkLine = 'Not granted for commands';
  if (requested === true) {
    if (cmdEnabled !== true) networkLine = 'Granted, but command execution is disabled';
    else if (state?.privacy?.settings?.privateOnly) networkLine = 'Blocked by Private mode';
    else if (airgap === true) networkLine = 'Granted, but blocked by Local-Only airgap';
    else if (inPlanMode) networkLine = 'Granted, but command execution is blocked in Plan Mode';
    else if (ws.sandboxEnforced === false) networkLine = 'Granted, but the command sandbox is unavailable';
    else if (airgap === false) networkLine = 'Granted for commands';
    else networkLine = 'Granted; airgap status unavailable';
  }
  if (cmdEnabled === true && task.execution?.fullAccess) networkLine += ' · Full access';
  const extraChip = extras.length ? ` · +${extras.length} extra ${extras.length === 1 ? 'dir' : 'dirs'}` : '';
  const compactLine = `${modeLabel}${extraChip} · ${approvalsLine} · ${networkLine}`;
  return { mode, modeLabel, root, extras, workspaceLine, approvalsLine, networkLine, compactLine, preset, ruleCount, inherited, cmdEnabled, ws, appr, net };
}

function renderBoundarySummary(task = (typeof selectedData !== 'undefined' ? selectedData?.task : null)) {
  const el = $('#workspace-boundary-summary');
  const desc = describeEffectiveBoundary(task);
  if (el && el.textContent !== desc.compactLine) el.textContent = desc.compactLine;
  if (task && $('#project-dialog')?.open) renderProjectBoundaryDialog(task);
  return desc;
}

function renderProjectBoundaryDialog(task) {
  if (!task) return;
  const desc = describeEffectiveBoundary(task);
  const { mode, modeLabel, extras, ws, appr, net } = desc;
  const savedDirs = Array.isArray(state?.savedDirectories) ? state.savedDirectories : [];
  const extrasHtml = extras.length
    ? `<ul class="boundary-grants-list">${extras.map(g => `<li><code>@extra/${escapeHTML(g.alias)}</code> <span>${escapeHTML(g.path)}</span> <span class="meta-chip neutral">${escapeHTML(g.access === 'rw' ? 'read/write' : 'read-only')}</span> <button type="button" class="button button-quiet" data-revoke-grant="${escapeHTML(g.id)}">Revoke</button></li>`).join('')}</ul>`
    : '<p class="field-help">No extra directories granted for this session.</p>';
  const savedOptions = savedDirs.length
    ? `<select id="boundary-saved-dir"><option value="">Or choose a saved directory…</option>${savedDirs.map(d => `<option value="${escapeHTML(d.id)}">${escapeHTML(d.label)} (${escapeHTML(d.maxAccess === 'rw' ? 'max rw' : 'max ro')}) — ${escapeHTML(d.path)}</option>`).join('')}</select>`
    : '';

  $('#project-location').innerHTML = `
    <section class="project-location">
      <h3>1. Workspace Scope</h3>
      <p><strong>${escapeHTML(modeLabel)}</strong>${ws.hasGit ? ' · Git repo' : ''}</p>
      <code title="${escapeHTML(task.workspace || '')}">${escapeHTML(ws.path || task.workspace || '')}</code>
      <p class="field-help">${escapeHTML(ws.undoBehavior || (mode === 'copy' ? 'Changes reach the original folder only after reviewed Apply.' : ''))}</p>
      ${task.sourcePath && mode === 'copy' ? `<p class="field-help">Original folder: <code>${escapeHTML(task.sourcePath)}</code></p>` : ''}
      <h4>Extra Directory Grants</h4>
      ${extrasHtml}
      <div class="boundary-grant-form">
        ${savedOptions}
        <input id="boundary-extra-path" type="text" placeholder="/path/to/docs-or-lib" autocomplete="off">
        <select id="boundary-extra-access"><option value="ro" selected>Read-only (default)</option><option value="rw">Read / Write</option></select>
        <button type="button" class="button button-secondary" id="boundary-grant-add">Grant directory</button>
      </div>
      <p id="boundary-grant-error" class="field-error hidden"></p>
    </section>
    <section class="project-location">
      <h3>2. Action Approvals</h3>
      <p>${escapeHTML(desc.approvalsLine)}${Number.isInteger(desc.ruleCount) ? ` · ${escapeHTML(String(desc.ruleCount))} rules` : ''}</p>
      <p class="field-help">Changing the approval preset never widens filesystem scope or enables network access.</p>
    </section>
    <section class="project-location">
      <h3>3. Network Grant</h3>
      <p>Commands: <strong>${desc.cmdEnabled ? 'Enabled' : 'Disabled'}</strong> · Network: <strong>${escapeHTML(desc.networkLine)}</strong></p>
      <p class="field-help">Network access is controlled independently from workspace scope and approval presets.</p>
    </section>`;

  const addBtn = $('#boundary-grant-add');
  addBtn?.addEventListener('click', async () => {
    const savedId = $('#boundary-saved-dir')?.value || '';
    const rawPath = ($('#boundary-extra-path')?.value || '').trim();
    const access = $('#boundary-extra-access')?.value || 'ro';
    const errEl = $('#boundary-grant-error');
    if (errEl) { errEl.textContent = ''; errEl.classList.add('hidden'); }
    if (!savedId && !rawPath) {
      if (errEl) { errEl.textContent = 'Choose a saved directory or enter an absolute path.'; errEl.classList.remove('hidden'); }
      return;
    }
    addBtn.disabled = true;
    try {
      const payload = savedId ? { savedId, access } : { path: rawPath, access };
      const res = await api(`/api/tasks/${encodeURIComponent(task.id)}/workspace-grants`, { method: 'POST', body: JSON.stringify(payload) });
      if (selectedData && selectedData.task?.id === task.id) {
        selectedData.task = res.task;
        renderSelected(selectedData, true);
      }
      renderProjectBoundaryDialog(res.task);
      void refresh();
    } catch (err) {
      addBtn.disabled = false;
      if (errEl) { errEl.textContent = err.message || 'Could not grant directory.'; errEl.classList.remove('hidden'); }
    }
  });

  $$('#project-location [data-revoke-grant]').forEach(btn => {
    btn.addEventListener('click', async () => {
      const grantId = btn.dataset.revokeGrant;
      const revokedGrant = (task.extraDirectories || []).find(g => g.id === grantId);
      btn.disabled = true;
      try {
        const res = await api(`/api/tasks/${encodeURIComponent(task.id)}/workspace-grants/${encodeURIComponent(grantId)}`, { method: 'DELETE', body: '{}' });
        if (selectedData && selectedData.task?.id === task.id) {
          selectedData.task = res.task;
          renderSelected(selectedData, true);
        }
        if (revokedGrant?.alias && typeof artifactDockState !== 'undefined' && artifactDockState.open) {
          const prefix = `@extra/${revokedGrant.alias}/`;
          if (String(artifactDockState.key || '').includes(prefix) || String(artifactDockState.title || '').includes(prefix)) {
            if (typeof closeArtifactDock === 'function') closeArtifactDock();
          }
        }
        renderProjectBoundaryDialog(res.task);
        void refresh();
      } catch (err) {
        btn.disabled = false;
        const errEl = $('#boundary-grant-error');
        if (errEl) { errEl.textContent = err.message || 'Could not revoke grant.'; errEl.classList.remove('hidden'); }
      }
    });
  });
}

function openProjectLocationsDialog(task) {
  if (!task) return;
  renderProjectBoundaryDialog(task);
  dismissDrawers();
  $('#project-dialog').showModal();
}

function renderProjectPopover() {
  const pop = $('#project-popover');
  if (!pop || pop.classList.contains('hidden')) return;
  const task = selectedData?.task || null;
  const recent = loadRecentProjects();
  const hasNativeBrowse = Boolean(window.webkit?.messageHandlers?.chooseRepository);
  let activeHtml = '';
  if (task) {
    const label = task.codeWorkspace ? task.codeWorkspace.repository : (projectLabel(task) || 'Current workspace');
    const pathLine = task.sourcePath || task.codeWorkspace?.root || task.workspace || '';
    const modeBadge = task.codeWorkspace ? 'Worktree' : task.workspaceMode === 'live_ro' ? 'Live · read only' : task.workspaceMode === 'live_rw' ? 'Live · editable' : task.sourcePath ? 'Copy' : 'Chat';
    activeHtml = `
      <div class="project-pop-active">
        <div class="project-pop-active-top">
          <strong>${escapeHTML(label)}</strong>
          <span class="project-pop-item-badge">${modeBadge}</span>
        </div>
        ${pathLine ? `<code class="project-pop-path" title="${escapeHTML(pathLine)}">${escapeHTML(pathLine)}</code>` : ''}
        <div class="project-pop-actions-row">
          ${task.workspaceKind === 'conversation' ? `<button type="button" class="button button-secondary" data-project-open-worktree>${task.codeWorkspace ? 'Open Git Worktree…' : 'Attach Git Worktree…'}</button>` : ''}
          <button type="button" class="button button-secondary" data-project-inspect>Review access</button>
          <button type="button" class="button button-quiet" data-project-new-task>New project task…</button>
        </div>
      </div>`;
  } else if (pendingProject) {
    let statusLine = '';
    if (pendingProject.mode === 'worktree') {
      statusLine = '<p class="project-pop-preview">Starts a conversation attached to a dedicated Git worktree branch.</p>';
    } else if (pendingProjectPreview?.sourceInput === pendingProject.path) {
      if (pendingProjectPreview.loading) statusLine = '<p class="project-pop-preview">Scanning project files…</p>';
      else if (pendingProjectPreview.error) statusLine = `<p class="project-pop-preview is-error">${escapeHTML(pendingProjectPreview.error)}</p>`;
      else statusLine = `<p class="project-pop-preview">✓ ${pendingProjectPreview.fileCount} files (${(Number(pendingProjectPreview.totalBytes || 0) / 1024).toFixed(1)} KiB) ready · press Enter to start</p>`;
    }
    activeHtml = `
      <div class="project-pop-active">
        <div class="project-pop-active-top">
          <strong title="${escapeHTML(pendingProject.path)}">${escapeHTML(pendingProject.name)}</strong>
          <button type="button" class="button button-quiet" data-project-detach>Detach</button>
        </div>
        <code class="project-pop-path" title="${escapeHTML(pendingProject.path)}">${escapeHTML(pendingProject.path)}</code>
        <div class="project-pop-mode-switch" role="radiogroup" aria-label="Workspace isolation mode">
          <button type="button" class="project-pop-mode-btn${pendingProject.mode === 'copy' ? ' active' : ''}" role="radio" aria-checked="${pendingProject.mode === 'copy'}" data-project-mode="copy">Isolated Copy</button>
          <button type="button" class="project-pop-mode-btn${pendingProject.mode === 'worktree' ? ' active' : ''}" role="radio" aria-checked="${pendingProject.mode === 'worktree'}" data-project-mode="worktree">Git Worktree</button>
        </div>
        ${statusLine}
      </div>`;
  }

  const recentHtml = recent.length
    ? `<div class="project-pop-recent">${recent.map(item => {
        const isCurrent = !task && pendingProject?.path === item.path;
        return `<div class="project-pop-item${isCurrent ? ' active' : ''}"><button type="button" class="project-pop-item-main" data-project-pick="${escapeHTML(item.path)}" data-project-pick-mode="${escapeHTML(item.mode)}" title="${escapeHTML(item.path)}"><span class="project-pop-item-name">${escapeHTML(item.name)}</span><span class="project-pop-item-dir">${escapeHTML(projectParentDir(item.path))}</span></button><span class="project-pop-item-badge">${item.mode === 'worktree' ? 'Worktree' : 'Copy'}</span><button type="button" class="project-pop-item-remove" data-project-remove="${escapeHTML(item.path)}" aria-label="Remove ${escapeHTML(item.name)} from recent projects">×</button></div>`;
      }).join('')}</div>`
    : `<p class="project-pop-empty">Paste a folder path above${hasNativeBrowse ? ', click Browse…,' : ''} or drag any repo folder onto the composer.</p>`;

  pop.innerHTML = `
    <div class="ultra-popover-head">
      <div><strong>Project</strong><small>${task ? 'Active session' : (pendingProject ? 'Folder selected' : 'Pick or drop a folder')}</small></div>
      <button type="button" class="icon-button" data-close-project-popover aria-label="Close project picker">×</button>
    </div>
    ${activeHtml}
    <form class="project-pop-quick-form" data-project-quick-form>
      <input type="text" data-project-quick-input placeholder="/path/to/repo" value="${!task && pendingProject ? escapeHTML(pendingProject.path) : ''}" aria-label="Project folder path" autocomplete="off" spellcheck="false">
      ${hasNativeBrowse ? '<button type="button" class="button button-secondary" data-project-browse>Browse…</button>' : ''}
      <button type="submit" class="button button-primary">Attach</button>
    </form>
    ${!task && !state.privacy?.settings?.privateOnly && !state.privacy?.settings?.localOnly && !state.privacy?.settings?.strictZdr ? `
    <details class="ssh-folder"><summary>SSH workspace</summary>
      <p>Use an SSHFS folder mounted on this computer. Commands run locally on an isolated copy. Your OS handles the connection and credentials.</p>
      <label>Mounted folder<input data-ssh-folder placeholder="/Volumes/project" autocomplete="off"></label>
      <button type="button" class="button button-secondary" data-attach-ssh>Attach as copy</button>
      <p>For a new mount, use your SSH client first. Only choose a folder you trust. Reading a mount can contact the server.</p>
    </details>` : ''}
    <div class="project-pop-section-label"><span>Recent projects</span><span>${recent.length ? `${recent.length}/8` : ''}</span></div>
    ${recentHtml}
    <div class="ultra-popover-foot">
      <button type="button" class="button button-quiet ultra-pop-advanced" data-project-advanced>Full task setup…</button>
      <button type="button" class="button button-quiet ultra-pop-advanced" data-project-fixtures>Example projects</button>
    </div>`;
  positionProjectPopover();
}

function toggleProjectPopover(force) {
  const pop = $('#project-popover');
  if (!pop) return;
  const open = typeof force === 'boolean' ? force : pop.classList.contains('hidden');
  if (!open) { closeProjectPopover(); return; }
  closeAllPopovers('project-popover');
  pop.classList.remove('hidden');
  $('#composer-project')?.setAttribute('aria-expanded', 'true');
  renderProjectPopover();
  requestAnimationFrame(() => { $('#project-popover [data-project-quick-input]')?.focus({ preventScroll: true }); });
  if (!selectedData?.task && pendingProject?.mode === 'copy' && (!pendingProjectPreview || pendingProjectPreview.sourceInput !== pendingProject.path)) {
    void scanPendingProjectPreview(pendingProject.path);
  }
}

$('#project-popover')?.addEventListener('click', event => {
  event.stopPropagation();
  if (event.target.closest('[data-close-project-popover]')) { closeProjectPopover(); return; }
  if (event.target.closest('[data-attach-ssh]')) {
    const policy = state.privacy?.settings;
    if (policy?.privateOnly || policy?.localOnly || policy?.strictZdr) return toast('SSH folders are unavailable in this mode.');
    const path = normalizeProjectPath($('#project-popover [data-ssh-folder]').value);
    if (!/^(?:\/|[a-zA-Z]:[\\/])/.test(path)) return toast('Enter the local path of your mounted SSH folder.');
    setPendingProject(path,'copy',{notify:true});
    return;
  }
  if (event.target.closest('[data-project-browse]')) { window.G0DDesktopBrowse?.('popover'); return; }
  if (event.target.closest('[data-project-detach]')) { setPendingProject(null, 'copy', { notify: true }); return; }
  const modeBtn = event.target.closest('[data-project-mode]');
  if (modeBtn && pendingProject) {
    setPendingProject(pendingProject.path, modeBtn.dataset.projectMode, { notify: false });
    return;
  }
  const rmBtn = event.target.closest('[data-project-remove]');
  if (rmBtn) { removeRecentProject(rmBtn.dataset.projectRemove); return; }
  const pickBtn = event.target.closest('[data-project-pick]');
  if (pickBtn) {
    const pickedPath = pickBtn.dataset.projectPick;
    const pickedMode = pickBtn.dataset.projectPickMode || 'copy';
    const task = selectedData?.task;
    closeProjectPopover();
    if (task?.workspaceKind === 'conversation' && typeof window.openChatCode === 'function') {
      void window.openChatCode(task).then(() => {
        const input = $('#tree-folder');
        if (input) input.value = pickedPath;
      });
    } else if (task) {
      openCreate(undefined, { source: 'project', sourcePath: pickedPath, objective: $('#composer-input').value, composerOrigin: selectedId || 'welcome' });
    } else {
      setPendingProject(pickedPath, pickedMode, { notify: true });
      $('#composer-input')?.focus();
    }
    return;
  }
  if (event.target.closest('[data-project-open-worktree]')) {
    const task = selectedData?.task;
    closeProjectPopover();
    if (task && typeof window.openChatCode === 'function') window.openChatCode(task);
    return;
  }
  if (event.target.closest('[data-project-inspect]')) {
    const task = selectedData?.task;
    closeProjectPopover();
    openProjectLocationsDialog(task);
    return;
  }
  if (event.target.closest('[data-project-new-task]') || event.target.closest('[data-project-advanced]')) {
    closeProjectPopover();
    openCreate(undefined, { source: 'project', sourcePath: pendingProject?.path || selectedData?.task?.sourcePath || '', objective: $('#composer-input').value, composerOrigin: selectedId || 'welcome' });
    return;
  }
  if (event.target.closest('[data-project-fixtures]')) {
    closeProjectPopover();
    openCreate();
    return;
  }
});

$('#project-popover')?.addEventListener('submit', async event => {
  const form = event.target.closest('[data-project-quick-form]');
  if (!form) return;
  event.preventDefault();
  const val = normalizeProjectPath(form.querySelector('[data-project-quick-input]')?.value || '');
  if (!val) return;
  const submitBtn = form.querySelector('button[type="submit"]');
  const showInlineErr = (msg) => {
    let errEl = form.parentElement?.querySelector('.project-pop-inline-error');
    if (!errEl) {
      errEl = document.createElement('p');
      errEl.className = 'project-pop-preview is-error project-pop-inline-error';
      errEl.setAttribute('role', 'alert');
      form.insertAdjacentElement('afterend', errEl);
    }
    errEl.textContent = msg;
    toast(msg);
  };
  const task = selectedData?.task;
  if (task && task.workspaceKind !== 'conversation') {
    const reqTaskId = selectedId;
    if (submitBtn) submitBtn.disabled = true;
    try {
      await api('/api/workspaces/preview', { method: 'POST', body: JSON.stringify({ sourcePath: val }) });
    } catch (err) {
      if (submitBtn) submitBtn.disabled = false;
      showInlineErr(err?.message || 'Could not inspect that project directory.');
      return;
    }
    if (submitBtn) submitBtn.disabled = false;
    if ($('#project-popover')?.classList.contains('hidden') || selectedId !== reqTaskId) return;
    closeProjectPopover();
    openCreate(undefined, { source: 'project', sourcePath: val, objective: $('#composer-input').value, composerOrigin: selectedId || 'welcome' });
    return;
  }
  closeProjectPopover();
  if (task?.workspaceKind === 'conversation' && typeof window.openChatCode === 'function') {
    recordRecentProject(val, 'worktree');
    void window.openChatCode(task).then(() => {
      const input = $('#tree-folder');
      if (input) input.value = val;
    });
  } else {
    setPendingProject(val, pendingProject?.mode || 'copy', { notify: true });
    $('#composer-input')?.focus();
  }
});

document.addEventListener('click', event => {
  const pop = $('#ultra-popover');
  if (pop && !pop.classList.contains('hidden') && !pop.contains(event.target) && !event.target.closest('#composer-race, #conclave-race-btn')) closeUltraPopover();
  const epop = $('#effort-popover');
  if (epop && !epop.classList.contains('hidden') && !epop.contains(event.target) && !event.target.closest('#composer-effort')) closeEffortPopover();
  const cpop = $('#context-popover');
  if (cpop && !cpop.classList.contains('hidden') && !cpop.contains(event.target) && !event.target.closest('#composer-context-mode')) closeContextPopover();
  const permpop = $('#permissions-popover');
  if (permpop && !permpop.classList.contains('hidden') && !permpop.contains(event.target) && !event.target.closest('#composer-permissions')) closePermissionsPopover();
  const ppop = $('#project-popover');
  if (ppop && !ppop.classList.contains('hidden') && !ppop.contains(event.target) && !event.target.closest('#composer-project')) closeProjectPopover();
});
window.addEventListener('resize', () => { positionQuickCommandsPopover(); positionUltraPopover(); positionEffortPopover(); positionContextPopover(); positionPermissionsPopover(); positionProjectPopover(); });
document.addEventListener('keydown', event => {
  if (event.isComposing) return;
  if (event.key === 'Escape' && $('#project-popover') && !$('#project-popover').classList.contains('hidden')) {
    lastDialogCloseAt = Date.now();
    event.preventDefault();
    event.stopPropagation();
    event.stopImmediatePropagation();
    closeProjectPopover();
    $('#composer-project')?.focus();
    return;
  }
  if (event.key === 'Escape' && $('#network-popover') && !$('#network-popover').classList.contains('hidden')) {
    lastDialogCloseAt = Date.now();
    event.preventDefault();
    event.stopPropagation();
    event.stopImmediatePropagation();
    const opener = $('#header-shell-pill')?.getAttribute('aria-expanded') === 'true' ? $('#header-shell-pill') : $('#header-airgap-pill');
    $('#network-popover').classList.add('hidden');
    $('#header-airgap-pill')?.setAttribute('aria-expanded', 'false');
    $('#header-shell-pill')?.setAttribute('aria-expanded', 'false');
    opener?.focus();
    return;
  }
  if (event.key === 'Escape' && $('#permissions-popover') && !$('#permissions-popover').classList.contains('hidden')) {
    lastDialogCloseAt = Date.now();
    event.preventDefault();
    event.stopPropagation();
    event.stopImmediatePropagation();
    closePermissionsPopover();
    $('#composer-permissions')?.focus();
    return;
  }
  if (event.key === 'Escape' && $('#context-popover') && !$('#context-popover').classList.contains('hidden')) {
    lastDialogCloseAt = Date.now();
    event.preventDefault();
    event.stopPropagation();
    event.stopImmediatePropagation();
    closeContextPopover();
    $('#composer-context-mode')?.focus();
    return;
  }
  if (event.key === 'Escape' && $('#effort-popover') && !$('#effort-popover').classList.contains('hidden')) {
    lastDialogCloseAt = Date.now();
    event.preventDefault();
    event.stopPropagation();
    event.stopImmediatePropagation();
    closeEffortPopover();
    $('#composer-effort')?.focus();
    return;
  }
  if (event.key === 'Escape' && $('#ultra-popover') && !$('#ultra-popover').classList.contains('hidden')) {
    lastDialogCloseAt = Date.now();
    event.preventDefault();
    event.stopPropagation();
    event.stopImmediatePropagation();
    closeUltraPopover(true);
  }
});
$('#composer-connect').addEventListener('click', () => window.SetupUI.connect());
$('#model-refresh')?.addEventListener('click',()=>Promise.all([loadModelConnections(true),loadVeniceCatalog(true)]));
$('#venice-backup')?.addEventListener('change', async () => {
  const task = settingsTaskId ? selectedData?.task : null;
  const id = task?.providerId || newConversationProviders()[0];
  try { await selectModel(id,{scope:settingsTaskId,backup:$('#venice-backup').value}); renderSettingsValues(); setText('#model-feedback','Backup saved.'); }
  catch (error) { setText('#model-feedback',error.message); }
  finally { renderVeniceCatalog(); }
});
$('#new-model-options').addEventListener('change', event => {
  if (event.target.name !== 'new-model') return;
  preferredProvider = event.target.value;
  try { localStorage.setItem('g0dc0d3.preferredProvider', preferredProvider); } catch {}
  const id = event.target.value;
  renderModelSettings();
  $$('#new-model-options input').find(input => input.value === id)?.focus({ preventScroll: true });
  renderComposer();
});
$('#header-services-btn')?.addEventListener('click', () => openSettings('models'));
$('#api-toggles-section')?.addEventListener('click', event => {
  const probe = event.target.closest('[data-check-api]');
  if (probe) {
    const model = probe.dataset.checkModel;
    const note = probe.nextElementSibling;
    probe.disabled = true;
    note.textContent = 'Testing ' + model + '…';
    api('/api/providers/check', { method: 'POST', body: JSON.stringify({ id: probe.dataset.checkApi, model }) })
      .then(result => { note.textContent = result.detail + ' · ' + model; })
      .catch(err => { note.textContent = err.message; })
      .finally(() => { probe.disabled = false; });
    return;
  }
  const expandBtn = event.target.closest('[data-expand-api-provider]');
  if (expandBtn) {
    const prov = expandBtn.dataset.expandApiProvider;
    expandedApiProvider = expandedApiProvider === prov ? null : prov;
    renderApiToggles();
    if (expandedApiProvider === prov) {
      $(`[data-update-api-key-form="${CSS.escape(prov)}"] input`)?.focus({ preventScroll: true });
    }
    return;
  }
  const removeKeyBtn = event.target.closest('[data-remove-api-key]');
  if (removeKeyBtn) {
    void removeApiProviderKey(removeKeyBtn.dataset.removeApiKey);
    return;
  }
  const refreshCatBtn = event.target.closest('[data-refresh-api-catalog]');
  if (refreshCatBtn) {
    const prov = refreshCatBtn.dataset.refreshApiCatalog;
    if (prov === 'openrouter') void loadOpenRouterCatalog(true);
    else if (prov === 'venice') void loadVeniceCatalog(true);
    else if (Object.hasOwn(directCatalogs, prov)) void loadDirectProviderCatalog(prov, true);
    toast(`Refreshing ${humanize(prov)} catalog…`);
    return;
  }
  const toggleBtn = event.target.closest('[data-toggle-api-provider]');
  if (toggleBtn) {
    void toggleApiProvider(toggleBtn.dataset.toggleApiProvider, toggleBtn.dataset.toggleEnabled === 'true');
    return;
  }
  const discCli = event.target.closest('[data-disconnect-cli-quick]');
  if (discCli && typeof disconnectCli === 'function') {
    void disconnectCli(discCli.dataset.disconnectCliQuick);
  }
});
$('#api-toggles-section')?.addEventListener('submit', event => {
  const form = event.target.closest('[data-update-api-key-form]');
  if (!form) return;
  event.preventDefault();
  const prov = form.dataset.updateApiKeyForm;
  const input = form.querySelector('.api-provider-key-input');
  const nextKey = (input?.value || '').trim();
  if (!nextKey) {
    toast('Paste a new API key first.');
    input?.focus();
    return;
  }
  void updateApiProviderKey(prov, nextKey);
});
$('#connected-services-hub')?.addEventListener('click', event => {
  if (event.target.closest('[data-refresh-services]')) {
    Promise.all([loadServices(true), loadModelConnections(true)]);
    return;
  }
  const toggleBtn = event.target.closest('[data-toggle-api-provider]');
  if (toggleBtn) {
    void toggleApiProvider(toggleBtn.dataset.toggleApiProvider, toggleBtn.dataset.toggleEnabled === 'true');
    return;
  }
  const connectBtn = event.target.closest('[data-service-connect]');
  if (connectBtn) { window.SetupUI?.open(); return; }
  const addKeyBtn = event.target.closest('[data-service-add-key]');
  if (addKeyBtn) {
    const prov = addKeyBtn.dataset.serviceAddKey;
    if ($('#api-key-provider')) $('#api-key-provider').value = prov;
    $('#api-key-setup')?.scrollIntoView({ behavior: 'smooth', block: 'center' });
    $('#api-key-input')?.focus();
    return;
  }
  if (event.target.closest('[data-service-add-local]')) {
    $('.local-model-setup')?.scrollIntoView({ behavior: 'smooth', block: 'center' });
    $('#local-model-name')?.focus();
  }
});
$('#model-groups-section')?.addEventListener('click', event => {
  const modeBtn = event.target.closest('[data-priority-mode]');
  if (modeBtn) {
    selectedPriorityMode = modeBtn.dataset.priorityMode === 'regular' ? 'regular' : 'godmode';
    renderModelGroups();
    return;
  }
  const sel = event.target.closest('[data-select-model-group]');
  if (sel) { selectedModelGroupId = sel.dataset.selectModelGroup; renderModelGroups(); return; }
  const pickModel = event.target.closest('[data-select-waterfall-model]');
  if (pickModel) {
    const pickedId = pickModel.dataset.selectWaterfallModel;
    selectModel(pickedId, { scope: settingsTaskId })
      .then(ok => {
        if (ok) {
          toast(`Selected ${providerById(pickedId)?.label || pickedId}.`);
        }
      })
      .catch(err => {
        setModelFeedback(err.message, true);
        toast(err.message);
      });
    return;
  }
  const prioPinBtn = event.target.closest('[data-priority-pin]');
  if (prioPinBtn) {
    const id = prioPinBtn.dataset.priorityPin;
    const wasServerPinned = typeof modelMetaById === 'function' && modelMetaById(id)?.preference === 'pin';
    const wasLocalPinned = Boolean(window.G0DModelPriority?.isPinned?.(selectedPriorityMode, id));
    let pinned;
    if (wasServerPinned && !wasLocalPinned) {
      setModelPreference(id, 'reset');
      pinned = false;
    } else {
      pinned = window.G0DModelPriority?.togglePin?.(selectedPriorityMode, id);
      if (!pinned && wasServerPinned) setModelPreference(id, 'reset');
    }
    const label = providerById(id)?.label || id;
    toast(`${pinned ? 'Pinned' : 'Unpinned'} ${label} in ${selectedPriorityMode === 'godmode' ? 'GODMODƎ' : 'Regular'} order.`);
    renderModelGroups();
    if ($('#model-picker')?.open) renderModelPicker();
    return;
  }
  const prefBtn = event.target.closest('[data-model-pref]');
  if (prefBtn) {
    setModelPreference(prefBtn.dataset.prefId, prefBtn.dataset.modelPref);
    return;
  }
  const moveBtn = event.target.closest('[data-waterfall-move]');
  if (moveBtn) {
    moveWaterfallModel(moveBtn.dataset.waterfallGroup, moveBtn.dataset.waterfallId, moveBtn.dataset.waterfallMove);
    return;
  }
  const resetBtn = event.target.closest('[data-reset-waterfall]');
  if (resetBtn) {
    customWaterfallOrder.delete(`${selectedPriorityMode}:${resetBtn.dataset.resetWaterfall}`);
    window.G0DModelPriority?.reset?.(selectedPriorityMode);
    renderModelGroups();
    if ($('#model-picker')?.open) renderModelPicker();
    toast(`Reset ${selectedPriorityMode === 'godmode' ? 'GODMODƎ' : 'Regular'} model priority order.`);
    return;
  }
  if (event.target.closest('[data-refresh-catalog]')) {
    refreshModelCatalog();
    return;
  }
  const apply = event.target.closest('[data-apply-model-group]');
  if (apply) { applyModelGroup(apply.dataset.applyModelGroup); }
});
let waterfallDragId = null;
$('#model-groups-section')?.addEventListener('dragstart', event => {
  const row = event.target.closest('.waterfall-item[draggable="true"]');
  if (!row) return;
  waterfallDragId = row.dataset.waterfallRowId || null;
  row.classList.add('is-dragging');
  if (event.dataTransfer && waterfallDragId) {
    event.dataTransfer.effectAllowed = 'move';
    event.dataTransfer.setData('text/plain', waterfallDragId);
  }
});
$('#model-groups-section')?.addEventListener('dragover', event => {
  if (!waterfallDragId) return;
  const row = event.target.closest('.waterfall-item[draggable="true"]');
  if (!row || row.dataset.waterfallRowId === waterfallDragId) return;
  event.preventDefault();
  if (event.dataTransfer) event.dataTransfer.dropEffect = 'move';
  $$('#model-groups-section .waterfall-item.is-drag-over').forEach(el => { if (el !== row) el.classList.remove('is-drag-over'); });
  row.classList.add('is-drag-over');
});
$('#model-groups-section')?.addEventListener('dragleave', event => {
  const row = event.target.closest('.waterfall-item');
  if (row && !row.contains(event.relatedTarget)) row.classList.remove('is-drag-over');
});
$('#model-groups-section')?.addEventListener('dragend', () => {
  waterfallDragId = null;
  $$('#model-groups-section .waterfall-item.is-dragging, #model-groups-section .waterfall-item.is-drag-over')
    .forEach(el => el.classList.remove('is-dragging', 'is-drag-over'));
});
$('#model-groups-section')?.addEventListener('drop', event => {
  if (!waterfallDragId) return;
  const targetRow = event.target.closest('.waterfall-item[draggable="true"]');
  const fromId = waterfallDragId;
  waterfallDragId = null;
  $$('#model-groups-section .waterfall-item.is-dragging, #model-groups-section .waterfall-item.is-drag-over')
    .forEach(el => el.classList.remove('is-dragging', 'is-drag-over'));
  if (!targetRow) return;
  event.preventDefault();
  const toId = targetRow.dataset.waterfallRowId;
  const groupId = targetRow.dataset.waterfallGroup;
  if (!toId || toId === fromId) return;
  const group = (state.modelGroups || []).find(g => g.id === groupId);
  const baseIds = group ? orderedModelsForGroup(group).map(m => m.id) : [];
  const next = window.G0DModelPriority?.move?.(selectedPriorityMode, fromId, toId, baseIds);
  if (next && groupId) customWaterfallOrder.set(`${selectedPriorityMode}:${groupId}`, next);
  renderModelGroups();
  if ($('#model-picker')?.open) renderModelPicker();
});
$('#model-groups-section')?.addEventListener('change', event => {
  if (event.target?.id === 'model-group-sort') {
    selectedModelSort = event.target.value || '';
    customWaterfallOrder.clear();
    loadModelGroups(selectedModelSort);
  }
});
$('#overseer-section')?.addEventListener('change', event => {
  if (event.target?.id === 'overseer-provider-select') {
    const providerId = event.target.value || null;
    updateOverseerSettings({ providerId, enabled: Boolean(providerId) });
    return;
  }
  if (event.target?.id === 'overseer-backup-select') {
    updateOverseerSettings({ backupProviderId: event.target.value || null });
    return;
  }
  if (event.target?.id === 'overseer-judge-toggle') {
    updateOverseerSettings({ autoJudgeAmbiguous: event.target.checked });
    return;
  }
  if (event.target?.id === 'overseer-unblock-toggle') {
    updateOverseerSettings({ autoUnblockStuck: event.target.checked });
    return;
  }
  if (event.target?.id === 'overseer-audit-toggle') {
    updateOverseerSettings({ autoAuditCompletion: event.target.checked });
    return;
  }
  if (event.target?.id === 'overseer-coach-toggle') {
    updateOverseerSettings({ autoCoachLongRuns: event.target.checked });
    return;
  }
  if (event.target?.id === 'overseer-consensus-toggle') {
    updateOverseerSettings({ consensusEnabled: event.target.checked, ...(event.target.checked ? { enabled: true } : {}) });
    return;
  }
  if (event.target?.id === 'overseer-consensus-quorum') {
    updateOverseerSettings({ consensusQuorum: event.target.value });
    return;
  }
  if (event.target?.id === 'overseer-consensus-rounds') {
    updateOverseerSettings({ consensusMaxRounds: Number(event.target.value) || 3 });
    return;
  }
  if (event.target?.id === 'overseer-consensus-budget') {
    updateOverseerSettings({ consensusBudgetMultiplier: Number(event.target.value) || 1.5 });
    return;
  }
  if (event.target?.id === 'overwatch-sweep-model') {
    updateOverwatchSettings({ sweepProviderId: event.target.value });
    return;
  }
  if (event.target?.id === 'overwatch-schedule-select') {
    updateOverwatchSettings({ schedule: event.target.value });
    return;
  }
  if (event.target?.id === 'overwatch-llm-toggle') {
    updateOverwatchSettings({ useOverseerLlm: event.target.checked });
    return;
  }
  if (event.target?.id === 'overwatch-network-toggle') {
    updateOverwatchSettings({ scanNetwork: event.target.checked });
    return;
  }
  if (event.target?.id === 'overwatch-launch-toggle') {
    updateOverwatchSettings({ scanLaunchAgents: event.target.checked });
    return;
  }
  if (event.target?.id === 'overwatch-pause-toggle') {
    updateOverwatchSettings({ pauseOnCritical: event.target.checked });
    return;
  }
  if (event.target?.id === 'advisor-prompts-toggle') {
    updateAdvisorSettings({ allowPromptProposals: event.target.checked });
    return;
  }
  if (event.target?.id === 'advisor-skills-toggle') {
    updateAdvisorSettings({ allowSkillProposals: event.target.checked });
    return;
  }
  if (event.target?.id === 'advisor-framework-toggle') {
    updateAdvisorSettings({ allowFrameworkProposals: event.target.checked });
  }
});
$('#overseer-section')?.addEventListener('input', event => {
  if (event.target?.id === 'overseer-custom-instructions') {
    overseerDirectivesDraft = event.target.value;
  }
});
$('#overseer-section')?.addEventListener('click', event => {
  const consensusChip = event.target.closest('[data-consensus-model]');
  if (consensusChip) {
    const id = consensusChip.dataset.consensusModel;
    const cur = Array.isArray((overseerData || state.overseer)?.settings?.consensusModels)
      ? [...(overseerData || state.overseer).settings.consensusModels]
      : [];
    const idx = cur.indexOf(id);
    if (idx >= 0) cur.splice(idx, 1);
    else if (cur.length < 4) cur.push(id);
    else { toast('Up to 4 consensus reviewer models can be selected.'); return; }
    updateOverseerSettings({ consensusModels: cur });
    return;
  }
  const postureBtn = event.target.closest('[data-overseer-posture]');
  if (postureBtn) { updateOverseerSettings({ posture: postureBtn.dataset.overseerPosture }); return; }
  const owModeBtn = event.target.closest('[data-overwatch-mode]');
  if (owModeBtn) { updateOverwatchSettings({ mode: owModeBtn.dataset.overwatchMode }); return; }
  if (event.target.closest('[data-overwatch-sweep-now]')) { runOverwatchSweepAction(); return; }
  if (event.target.closest('[data-overwatch-clear-alerts]')) { clearOverwatchAlertsAction(false); return; }
  const askRep = event.target.closest('[data-overwatch-ask-report]');
  if (askRep) { askModelAboutOverwatch({ reportIdx: Number(askRep.dataset.overwatchAskReport) }); return; }
  const askFind = event.target.closest('[data-overwatch-ask-finding]');
  if (askFind) {
    const [rIdx, fIdx] = String(askFind.dataset.overwatchAskFinding || '').split(':').map(Number);
    askModelAboutOverwatch({ reportIdx: rIdx, findingIdx: fIdx });
    return;
  }
  const askAlert = event.target.closest('[data-overwatch-ask-alert]');
  if (askAlert) { askModelAboutOverwatch({ alertIdx: Number(askAlert.dataset.overwatchAskAlert) }); return; }
  const advModeBtn = event.target.closest('[data-advisor-mode]');
  if (advModeBtn) { updateAdvisorSettings({ mode: advModeBtn.dataset.advisorMode }); return; }
  if (event.target.closest('[data-advisor-analyze-now]')) { runAdvisorAnalyzeAction(); return; }
  const advApply = event.target.closest('[data-advisor-apply]');
  if (advApply) { applyAdvisorProposalAction(advApply.dataset.advisorApply); return; }
  const advDismiss = event.target.closest('[data-advisor-dismiss]');
  if (advDismiss) { dismissAdvisorProposalAction(advDismiss.dataset.advisorDismiss); return; }
  if (event.target.closest('[data-save-overseer-directives]')) {
    const val = overseerDirectivesDraft ?? $('#overseer-custom-instructions')?.value ?? '';
    updateOverseerSettings({ customInstructions: val });
    return;
  }
  const enableRec = event.target.closest('[data-enable-recommended-overseer]');
  if (enableRec) { updateOverseerSettings({ providerId: enableRec.dataset.enableRecommendedOverseer, enabled: true }); return; }
  if (event.target.closest('[data-clear-refusal-patterns]')) { deleteLearnedPattern(null); return; }
  const delBtn = event.target.closest('[data-delete-refusal-pattern]');
  if (delBtn) deleteLearnedPattern(delBtn.dataset.deleteRefusalPattern);
});
$('#ultra-router-section')?.addEventListener('click', async event => {
  const modeBtn = event.target.closest('[data-router-mode]');
  if (modeBtn) {
    const mode = modeBtn.dataset.routerMode;
    const modeLabels = { off: 'Off', auto_route: 'Auto', auto_arena: 'Conclave Race', manual_arena: 'Custom Conclave' };
    if (mode !== 'manual_arena') {
      await applyUltraCustomArena(null, settingsTask()).catch(() => {});
      if ($('#race-enabled')) $('#race-enabled').checked = false;
      if (typeof syncRaceControls === 'function') syncRaceControls();
    } else if ($('#race-enabled')) {
      $('#race-enabled').checked = true;
      if (typeof syncRaceControls === 'function') syncRaceControls();
    }
    await updateUltraRouter({ mode }, `Smart Router set to ${modeLabels[mode] || mode.replace(/_/g, ' ')}.`);
    if (typeof renderRaceOptions === 'function') renderRaceOptions(settingsTask());
    if (mode === 'manual_arena') {
      const raceEl = $('#race-options');
      if (raceEl && !raceEl.hidden) raceEl.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    }
    return;
  }
  const metaBtn = event.target.closest('[data-router-metacog]');
  if (metaBtn) {
    const metacognition = metaBtn.dataset.routerMetacog;
    updateUltraRouter({ metacognition }, `Task metacognition set to ${metacognition.replace(/_/g, ' ')}.`);
    return;
  }
  const domBtn = event.target.closest('[data-router-domain]');
  if (domBtn) {
    selectedRouterDomain = domBtn.dataset.routerDomain;
    renderUltraRouterSection();
    return;
  }
  const pinBtn = event.target.closest('[data-router-pin]');
  if (pinBtn) {
    const dom = pinBtn.dataset.routerPinDomain;
    const pid = pinBtn.dataset.routerPin;
    const currentPin = ultraRouterData?.settings?.domainPins?.[dom];
    const nextVal = currentPin === pid ? null : pid;
    updateUltraRouter({ domainPins: { [dom]: nextVal } }, nextVal ? `Pinned ${providerById(pid)?.label || pid} for ${dom.replace(/_/g, ' ')}.` : `Unpinned ${dom.replace(/_/g, ' ')}.`);
    return;
  }
  if (event.target.closest('[data-router-save-json]')) {
    const raw = $('#ultra-benchmarks-json')?.value || '{}';
    try {
      const parsed = JSON.parse(raw);
      updateUltraRouter({ customBenchmarks: parsed }, 'Saved custom Mega Model Strengths JSON overrides.');
    } catch {
      toast('Invalid JSON in custom benchmark overrides.');
    }
    return;
  }
  if (event.target.closest('[data-router-reset]')) {
    resetUltraRouter();
  }
});
$('#ultra-router-section')?.addEventListener('change', event => {
  const slider = event.target.closest('[data-router-weight]');
  if (!slider) return;
  const weights = {};
  $$('#ultra-router-section [data-router-weight]').forEach(el => {
    weights[el.dataset.routerWeight] = Number(el.value) / 100;
  });
  updateUltraRouter({ weights }, 'Smart Router weights updated.');
});
$('#panel-changes')?.addEventListener('input', event => {
  if (!event.target.matches('[data-diff-file-filter]')) return;
  diffFileFilter = event.target.value || '';
  const pos = event.target.selectionStart ?? diffFileFilter.length;
  changesSignature = '';
  renderChanges(selectedData?.diff || []);
  const next = $('#panel-changes [data-diff-file-filter]');
  if (next) { next.focus(); next.setSelectionRange(pos, pos); }
});
$('#panel-timeline')?.addEventListener('click', event => {
  const reportBtn = event.target.closest('[data-report-refusal]');
  if (reportBtn) { reportMissedRefusal(reportBtn.dataset.reportRefusal); return; }
  const prefBtn = event.target.closest('[data-model-pref]');
  if (prefBtn) setModelPreference(prefBtn.dataset.prefId, prefBtn.dataset.modelPref, selectedData?.task?.routing?.domain || null);
});
$('#model-connections').addEventListener('click', event => {
  if (event.target.closest('[data-refresh-connections]')) { loadModelConnections(true); return; }
  const disconnectBtn = event.target.closest('[data-disconnect-cli]');
  if (disconnectBtn) { disconnectCli(disconnectBtn.dataset.disconnectCli); return; }
  const connectBtn = event.target.closest('[data-connect-cli]');
  if (connectBtn) { connectCli(connectBtn.dataset.connectCli); return; }
  const toggleChip = event.target.closest('[data-sub-toggle-model]');
  if (toggleChip) {
    const id = toggleChip.dataset.subToggleModel;
    const model = toggleChip.dataset.modelName;
    const conn = cliConnectionsData.find(c => c.id === id);
    if (!conn || !model) return;
    const current = Array.isArray(conn.models) ? [...conn.models] : [];
    const exists = current.includes(model);
    if (exists && current.length <= 1) {
      toast(`Keep at least one ${conn.name} model enabled.`);
      return;
    }
    const next = exists ? current.filter(m => m !== model) : [...current, model];
    updateCliSettings(id, { models: next }, exists ? `Hid ${model} from Model Picker.` : `Added ${model} to Model Picker.`);
    return;
  }
  const addCustomBtn = event.target.closest('[data-sub-custom-add]');
  if (addCustomBtn) {
    const id = addCustomBtn.dataset.subCustomAdd;
    const input = $(`[data-sub-custom-input="${CSS.escape(id)}"]`);
    const model = (input?.value || '').trim();
    const conn = cliConnectionsData.find(c => c.id === id);
    if (!conn || !model) { toast('Enter a model ID first.'); return; }
    const current = Array.isArray(conn.models) ? [...conn.models] : [];
    const next = [...new Set([...current, model])];
    updateCliSettings(id, { models: next }, `Added ${model} to ${conn.name}.`).then(() => { if (input) input.value = ''; });
  }
});
$('#model-connections').addEventListener('change', event => {
  const sel = event.target.closest('[data-sub-setting-id]');
  if (!sel) return;
  const id = sel.dataset.subSettingId;
  const key = sel.dataset.subSettingKey;
  if (!id || !key) return;
  const conn = cliConnectionsData.find(c => c.id === id);
  const nextSettings = { ...(conn?.settings || {}), [key]: sel.value || null };
  updateCliSettings(id, { settings: nextSettings }, `Updated ${conn?.name || id} ${humanize(key)}.`);
});
$('#model-connections').addEventListener('keydown', event => {
  const input = event.target.closest('[data-sub-custom-input]');
  if (!input || event.key !== 'Enter') return;
  event.preventDefault();
  const id = input.dataset.subCustomInput;
  $(`[data-sub-custom-add="${CSS.escape(id)}"]`)?.click();
});

let apiKeySubmitBusy = false;
async function submitApiKey(inputOrKey, feedbackEl, provider = '') {
  if (apiKeySubmitBusy) return;
  const inputEl = typeof inputOrKey === 'string' ? null : inputOrKey;
  const key = inputEl ? inputEl.value : inputOrKey;
  if (!key.trim()) { setText(feedbackEl, 'Paste an API key.'); return; }
  apiKeySubmitBusy = true;
  const submitBtn = inputEl?.closest?.('form')?.querySelector('button[type="submit"]');
  if (submitBtn) submitBtn.disabled = true;
  $(feedbackEl)?.classList.remove('error');
  setText(feedbackEl, 'Connecting…');
  try {
    const payload = { key: key.trim(), ...(provider ? { provider } : {}) };
    const result = await api('/api/providers/key', { method: 'POST', body: JSON.stringify(payload) });
    if (inputEl) inputEl.value = '';
    else {
      if (feedbackEl === '#api-key-feedback' && $('#api-key-input')) $('#api-key-input').value = '';
    }
    const providerName = humanize(result.provider || provider || 'provider');
    const storageNote = result.storage === 'keychain' ? ' Key saved in your OS credential store.' : '';
    setText(feedbackEl, `Connected ${result.registered.length} ${providerName} model${result.registered.length === 1 ? '' : 's'}.${storageNote}`);
    if (result.registered.length && (!preferredProvider || !state.providers.some(p => p.id === preferredProvider && p.available !== false))) {
      preferredProvider = result.registered[0];
      try { localStorage.setItem('g0dc0d3.preferredProvider', preferredProvider); } catch {}
    }
    if (Array.isArray(result.connectedApiProviders)) state.connectedApiProviders = result.connectedApiProviders;
    await refresh();
    if (result.provider === 'openrouter') await loadOpenRouterCatalog(true);
    else if (result.provider === 'venice') await loadVeniceCatalog(true);
    else if (Object.hasOwn(directCatalogs, result.provider)) await loadDirectProviderCatalog(result.provider, true);
    renderComposer();
    if ($('#settings-dialog').open) { await Promise.all([loadServices(true), loadModelGroups(selectedModelSort)]); renderModelSettings(); }
    setVisible('#welcome-setup', false);
    const totalOr = result.provider === 'openrouter' && openrouterCatalog.models.length > result.registered.length
      ? `${openrouterCatalog.models.length} catalog · ${result.registered.length} pinned`
      : `${result.registered.length} model${result.registered.length === 1 ? '' : 's'}`;
    setText(feedbackEl, `Saved ${providerName} (${totalOr}).${storageNote} Test the connection in provider settings.`);
    toast(`Saved ${providerName} (${totalOr}).`);
  } catch (error) {
    $(feedbackEl)?.classList.add('error');
    setText(feedbackEl, error.message);
  } finally {
    apiKeySubmitBusy = false;
    if (submitBtn && submitBtn.isConnected) submitBtn.disabled = false;
  }
}
$('#api-key-form').addEventListener('submit', event => { event.preventDefault(); submitApiKey($('#api-key-input'), '#api-key-feedback', $('#api-key-provider')?.value || ''); });
$('#custom-model-form')?.addEventListener('submit', async event => {
  event.preventDefault();
  const provider = $('#custom-model-provider')?.value || '';
  const input = $('#custom-model-name');
  const submitBtn = $('#custom-model-submit');
  const model = (input?.value || '').trim();
  if (!provider || !model) {
    $('#custom-model-feedback')?.classList.add('error');
    setText('#custom-model-feedback', 'Choose a provider and enter a model ID.');
    return;
  }
  $('#custom-model-feedback')?.classList.remove('error');
  setText('#custom-model-feedback', `Adding ${model}…`);
  if (submitBtn) submitBtn.disabled = true;
  try {
    await addProviderModel(provider, model, { feedbackEl: '#custom-model-feedback' });
    if (input) input.value = '';
  } catch {}
  finally { if (submitBtn) submitBtn.disabled = false; }
});
$('#openrouter-filter')?.addEventListener('input', event => {
  openrouterFilter = event.target.value || '';
  renderOpenRouterCatalog();
});
$('#openrouter-refresh')?.addEventListener('click', () => { void loadOpenRouterCatalog(true); });
$('#openrouter-list')?.addEventListener('click', event => {
  const addBtn = event.target.closest('[data-or-add]');
  if (addBtn) { void addProviderModel('openrouter', addBtn.dataset.orAdd).catch(err => toast(err.message)); return; }
  const useBtn = event.target.closest('[data-or-use]');
  if (useBtn) { void selectModel(useBtn.dataset.orUse, { scope: settingsTaskId }).catch(err => toast(err.message)); return; }
  const removeBtn = event.target.closest('[data-or-remove]');
  if (removeBtn) { void removeProviderModel('openrouter', removeBtn.dataset.orRemove); }
});
for (const prov of DIRECT_CATALOG_KEYS) {
  $(`#${prov}-filter`)?.addEventListener('input', event => {
    directCatalogFilters[prov] = event.target.value || '';
    renderDirectProviderCatalog(prov);
  });
  $(`#${prov}-refresh`)?.addEventListener('click', () => { void loadDirectProviderCatalog(prov, true); });
  $(`#${prov}-list`)?.addEventListener('click', event => {
    const addBtn = event.target.closest('[data-direct-add]');
    if (addBtn) { void addProviderModel(addBtn.dataset.directProvider || prov, addBtn.dataset.directAdd).catch(err => toast(err.message)); return; }
    const useBtn = event.target.closest('[data-direct-use]');
    if (useBtn) { void selectModel(useBtn.dataset.directUse, { scope: settingsTaskId }).catch(err => toast(err.message)); return; }
    const removeBtn = event.target.closest('[data-direct-remove]');
    if (removeBtn) { void removeProviderModel(removeBtn.dataset.directProvider || prov, removeBtn.dataset.directRemove); }
  });
}
function openFinishedChange(event) {
  const launcher = event?.currentTarget || $('#command-open');
  const dialog = $('#finished-change');
  dialog.addEventListener('close', () => launcher.focus({ preventScroll: true }), { once: true });
  const patch = $('#example-patch');
  patch.innerHTML = highlightCode(patch.textContent, 'diff');
  dialog.showModal();
}
$('#welcome-example')?.addEventListener('click', openFinishedChange);
let selectedLocalStack = 'ollama';
let lastDiscoveredLocalModels = [];
let lastDiscoveredLocalStacks = [];
let lastScanCustomUrl = '';
let lastScanCredential = null; // { baseUrl, apiKey, seq }
let localImportBusy = false;
let localAutoScanned = false;
let localScanSeq = 0;
let hfInspectSeq = 0;
let lastHfInspect = null;
$('#settings-dialog')?.addEventListener('close', () => { localAutoScanned = false; });

function invalidateLocalScanState() {
  localScanSeq += 1;
  lastDiscoveredLocalModels = [];
  lastDiscoveredLocalStacks = [];
  lastScanCustomUrl = '';
  lastScanCredential = null;
  renderLocalScanResults();
}

function clampLocalLabel(text, max = 120) {
  const s = String(text || '').trim();
  return s.length <= max ? s : `${s.slice(0, max - 1)}…`;
}

function looksLikeHuggingFaceInput(value) {
  const s = String(value || '').trim();
  return /^https?:\/\/(?:www\.)?(?:huggingface\.co|hf\.co)\//i.test(s) || /^hf\.co\//i.test(s);
}

function redirectToHuggingFacePanel(rawRef) {
  const ref = String(rawRef || '').trim();
  if (!ref) return false;
  const drawer = $('#local-hf-drawer');
  if (drawer) drawer.open = true;
  const hfInput = $('#local-hf-repo');
  if (hfInput) hfInput.value = ref;
  setText('#local-model-feedback', 'Recognized HuggingFace link — inspecting repo below.');
  $('#local-model-feedback')?.classList.remove('error');
  void inspectHuggingFaceLink(ref);
  return true;
}

function renderLocalScanResults() {
  const box = $('#local-scan-results');
  if (!box) return;
  const models = lastDiscoveredLocalModels;
  const reachableStacks = lastDiscoveredLocalStacks.filter(s => s.reachable);
  if (!models.length && !reachableStacks.length) {
    box.classList.add('hidden');
    box.textContent = '';
    return;
  }
  const savedIds = new Set((state.localProviders?.registered || []).map(r => r.id));
  for (const m of models) m.alreadyRegistered = savedIds.has(m.candidateId);
  const unadded = models.filter(m => !m.alreadyRegistered);
  const stackStatusHtml = reachableStacks.length
    ? `<div class="local-stack-status-bar">${reachableStacks.map(s => {
        const cls = s.authRequired ? 'is-warn' : s.modelCount > 0 ? 'is-ok' : 'is-idle';
        const note = s.authRequired ? 'auth needed' : s.modelCount > 0 ? `${s.modelCount} ready` : 'no model loaded';
        return `<span class="local-stack-pill ${cls}" title="${escapeHTML(s.baseUrl)}"><strong>${escapeHTML(s.name)}</strong> · ${escapeHTML(note)}</span>`;
      }).join('')}</div>`
    : '';
  box.classList.remove('hidden');
  box.innerHTML = stackStatusHtml
    + (models.length
      ? `<div class="local-scan-head"><strong>Discovered local models (${models.length})</strong>${unadded.length > 1 ? `<button type="button" class="button button-secondary local-import-all" id="local-import-all-btn" ${localImportBusy ? 'disabled' : ''}>Import all (${unadded.length})</button>` : ''}</div>`
        + models.map((m, idx) => {
          const detail = [m.stackName, m.parameterSize, m.quantization].filter(Boolean).join(' · ');
          return `<div class="local-scan-row">
            <div class="local-saved-meta">
              <strong>${modelBrandSvg({ id: `ollama:${m.model}`, model: m.model, label: m.model }, 13)}<span>${escapeHTML(m.model)}</span></strong>
              <small>${escapeHTML(detail || m.baseUrl)} · <code>${escapeHTML(m.baseUrl)}</code></small>
            </div>
            ${m.alreadyRegistered
              ? '<span class="meta-chip">Saved</span>'
              : `<button type="button" class="button button-secondary local-add-discovered" data-add-discovered-idx="${idx}" ${localImportBusy ? 'disabled' : ''}>+ Add</button>`}
          </div>`;
        }).join('')
      : reachableStacks.some(s => s.authRequired)
        ? '<div class="local-scan-empty">Enter the server’s API key below to check which models are loaded.</div>'
        : '<div class="local-scan-empty">Server responded, but no model is currently loaded. Load a model in your local server (or pick a HuggingFace GGUF below) and click Scan again.</div>');
}

function formatRecommendedParamsBadge(params) {
  if (!params || typeof params !== 'object') return '';
  const entries = Object.entries(params).filter(([, v]) => typeof v === 'number' && Number.isFinite(v));
  if (!entries.length) return '';
  const short = { temperature: 'temp', top_p: 'top_p', top_k: 'top_k', min_p: 'min_p', presence_penalty: 'pres', frequency_penalty: 'freq', repetition_penalty: 'rep' };
  return entries.map(([k, v]) => `${short[k] || k} ${v}`).join(' · ');
}

function renderLocalModelsList() {
  const listEl = $('#local-models-list');
  if (!listEl) return;
  const saved = Array.isArray(state.localProviders?.registered) ? state.localProviders.registered : [];
  if (!saved.length) {
    listEl.textContent = '';
  } else {
    listEl.innerHTML = `<div class="local-saved-head"><span>Saved local models (${saved.length})</span><small>Connections saved · key storage shown below</small></div>` + saved.map(item => {
      const netLabel = item.remoteInference ? 'CLOUD VIA ENDPOINT' : item.networkClass === 'loopback' ? 'LOCAL ENDPOINT' : item.networkClass === 'lan' ? 'LOCAL LAN' : 'CUSTOM';
      const paramSummary = formatRecommendedParamsBadge(item.recommendedParameters);
      return `<div class="local-saved-row">
        <div class="local-saved-meta">
          <strong>${modelBrandSvg({ id: item.id, model: item.model, label: item.label || item.model }, 13)}<span>${escapeHTML(item.label || item.model)}</span></strong>
          <small><code>${escapeHTML(item.model)}</code> · ${escapeHTML(item.baseUrl)} · <span class="meta-chip">${escapeHTML(netLabel)}</span>${item.reconnectRequired ? ' · <span class="meta-chip">Reconnect key</span>' : item.hasApiKey ? ` · <span class="meta-chip">${item.credentialStorage === 'keychain' ? 'OS credential store' : item.credentialStorage === 'legacy-file' ? 'Legacy key file · migration pending' : 'Key for this session'}</span>` : ''}${paramSummary ? ` · <span class="meta-chip" title="HuggingFace recommended defaults auto-loaded on first use">Auto: ${escapeHTML(paramSummary)}</span>` : ''}</small>
        </div>
        ${item.reconnectRequired ? `<button type="button" class="button button-quiet" data-reconnect-local-model="${escapeHTML(item.id)}">Reconnect</button>` : ''}
        ${item.networkClass === 'loopback' && !item.remoteInference && !item.reconnectRequired ? `<button type="button" class="button button-quiet" data-check-local-model="${escapeHTML(item.id)}" title="Send two short synthetic prompts to this endpoint. No tools run.">Test model</button>` : ''}
        <button type="button" class="button button-quiet local-remove-btn" data-remove-local-model="${escapeHTML(item.id)}">Remove</button>
      </div>`;
    }).join('');
  }
  if (!localAutoScanned && $('#settings-dialog')?.open) {
    localAutoScanned = true;
    void scanLocalServers({ quiet: true });
  }
}

async function submitLocalModel(override = null) {
  const feedbackEl = '#local-model-feedback';
  const rawUrlInput = override ? override.baseUrl : ($('#local-model-url')?.value || '').trim();
  const rawModelInput = override ? override.model : ($('#local-model-name')?.value || '').trim();
  // Smart redirect if user pasted a HuggingFace link into either field
  if (!override && looksLikeHuggingFaceInput(rawUrlInput)) {
    return redirectToHuggingFacePanel(rawUrlInput);
  }
  if (!override && looksLikeHuggingFaceInput(rawModelInput)) {
    return redirectToHuggingFacePanel(rawModelInput);
  }
  const baseUrl = rawUrlInput || 'http://127.0.0.1:11434/v1';
  let model = rawModelInput;
  const label = override ? (override.label ? clampLocalLabel(override.label, 120) : '') : ($('#local-model-label')?.value || '').trim();
  const apiKey = override ? (override.apiKey || '') : ($('#local-model-apikey')?.value || '').trim();
  const stack = override?.stack || selectedLocalStack;
  const submitBtn = $('#local-model-submit');

  // If user spoonfed a server URL without typing a model name, auto-detect from that exact server!
  if (!override && !model) {
    const seq = ++localScanSeq;
    $('#local-model-feedback')?.classList.remove('error');
    setText(feedbackEl, `Probing ${baseUrl} to auto-detect loaded models…`);
    if (submitBtn) submitBtn.disabled = true;
    try {
      const res = await api('/api/providers/local/discover', {
        method: 'POST',
        body: JSON.stringify({ baseUrl, apiKey, onlyCustom: true })
      });
      if (seq !== localScanSeq) return false;
      if (res.localProviders) state.localProviders = res.localProviders;
      const foundModels = Array.isArray(res.models) ? res.models : [];
      const foundStacks = Array.isArray(res.stacks) ? res.stacks : [];
      lastDiscoveredLocalStacks = foundStacks;
      lastDiscoveredLocalModels = foundModels;
      if (foundStacks[0]?.baseUrl && $('#local-model-url')) {
        $('#local-model-url').value = foundStacks[0].baseUrl;
        lastScanCustomUrl = foundStacks[0].baseUrl;
      }
      lastScanCredential = apiKey && lastScanCustomUrl ? { baseUrl: lastScanCustomUrl.replace(/\/$/, ''), apiKey, seq } : null;
      renderLocalScanResults();
      if (foundModels.length === 1) {
        const only = foundModels[0];
        if (submitBtn) submitBtn.disabled = false;
        const ok = await submitLocalModel({
          baseUrl: only.baseUrl,
          model: only.model,
          stack: only.stack,
          label: label || clampLocalLabel(`${only.model} · ${only.stackName}`, 120),
          apiKey,
        });
        if (ok) {
          if ($('#local-model-name')) $('#local-model-name').value = '';
          if ($('#local-model-label')) $('#local-model-label').value = '';
          if ($('#local-model-apikey')) $('#local-model-apikey').value = '';
        }
        return ok;
      }
      if (foundModels.length > 1) {
        // Keep the optional ID blank so another detection queries the current catalog.
        setText(feedbackEl, `Detected ${foundModels.length} models on ${foundStacks[0]?.baseUrl || baseUrl} — click "+ Add" or "Import all" above.`);
        return true;
      }
      const st = foundStacks[0];
      $('#local-model-feedback')?.classList.add('error');
      if (st?.authRequired) {
        setText(feedbackEl, `Server at ${st.baseUrl} requires authentication — enter your Bearer API key and retry.`);
        $('#local-model-apikey')?.focus();
      } else if (st?.reachable) {
        setText(feedbackEl, `Connected to ${st.baseUrl}, but no model is loaded yet. Load a model in your server first, or type its ID.`);
      } else {
        setText(feedbackEl, `Could not reach ${baseUrl}. Check that the server is running and the port is right (e.g. 11434 Ollama, 1234 LM Studio, 8080 llama.cpp).`);
      }
      return false;
    } catch (error) {
      $('#local-model-feedback')?.classList.add('error');
      setText(feedbackEl, error.message);
      return false;
    } finally {
      if (submitBtn) submitBtn.disabled = false;
    }
  }

  $('#local-model-feedback')?.classList.remove('error');
  setText(feedbackEl, `Registering ${model}…`);
  if (submitBtn) submitBtn.disabled = true;
  try {
    const payload = { baseUrl, model, tier: 'local', stack, ...(label ? { label } : {}), ...(apiKey ? { apiKey } : {}) };
    const result = await api('/api/providers/local', { method: 'POST', body: JSON.stringify(payload) });
    if (result.localProviders) state.localProviders = result.localProviders;
    if (result.id && !preferredProvider) { preferredProvider = result.id; try { localStorage.setItem('g0dc0d3.preferredProvider', preferredProvider); } catch {} }
    const storageNote = result.entry?.credentialStorage === 'session' ? 'Connection saved; the key lasts for this session only.' : result.entry?.reconnectRequired ? 'Connection saved; enter its API key to reconnect.' : 'Connection saved across restarts.';
    setText(feedbackEl, `${result.provider?.label || result.id} · ${storageNote}`);
    if (!override) {
      if ($('#local-model-name')) $('#local-model-name').value = '';
      if ($('#local-model-label')) $('#local-model-label').value = '';
      if ($('#local-model-apikey')) $('#local-model-apikey').value = '';
    }
    await refresh();
    renderComposer();
    renderLocalModelsList();
    renderLocalScanResults();
    if ($('#settings-dialog').open) { await Promise.all([loadServices(), loadModelGroups(selectedModelSort)]); renderModelSettings(); }
    setVisible('#welcome-setup', false);
    toast(`Local model saved: ${result.provider?.label || result.id}`);
    return true;
  } catch (error) {
    $('#local-model-feedback')?.classList.add('error');
    setText(feedbackEl, error.message);
    return false;
  } finally {
    if (submitBtn) submitBtn.disabled = false;
  }
}

async function removeLocalModel(id) {
  if (!id) return;
  try {
    const res = await api('/api/providers/local', { method: 'DELETE', body: JSON.stringify({ id }) });
    if (res.localProviders) state.localProviders = res.localProviders;
    await refresh();
    renderComposer();
    renderLocalModelsList();
    renderLocalScanResults();
    if ($('#settings-dialog').open) { await Promise.all([loadServices(), loadModelGroups(selectedModelSort)]); renderModelSettings(); }
    toast(`Removed local model ${id.replace(/^local:/, '')}.`);
  } catch (error) {
    toast(error.message);
  }
}

async function scanLocalServers({ quiet = false, onlyCustom = false } = {}) {
  if (localImportBusy) return;
  const seq = ++localScanSeq;
  const btn = $('#local-scan-btn');
  const probeBtn = $('#local-probe-url-btn');
  const feedbackEl = '#local-model-feedback';
  const rawUrl = ($('#local-model-url')?.value || '').trim();
  const effectiveOnlyCustom = Boolean(onlyCustom && rawUrl);
  if (!quiet && looksLikeHuggingFaceInput(rawUrl)) {
    redirectToHuggingFacePanel(rawUrl);
    return;
  }
  if (btn && !quiet) { btn.disabled = true; btn.textContent = 'Scanning…'; }
  if (probeBtn && effectiveOnlyCustom) { probeBtn.disabled = true; probeBtn.textContent = 'Probing…'; }
  if (!quiet) {
    $('#local-model-feedback')?.classList.remove('error');
    setText(feedbackEl, effectiveOnlyCustom
      ? `Probing ${rawUrl}…`
      : 'Probing local Ollama, LM Studio, llama.cpp, vLLM, MLX, TGI, SGLang, and Jan…');
  }
  try {
    const customBaseUrl = quiet ? '' : rawUrl.replace(/\/$/, '');
    const customApiKey = quiet ? '' : ($('#local-model-apikey')?.value || '').trim();
    const res = await api('/api/providers/local/discover', {
      method: 'POST',
      body: JSON.stringify({ baseUrl: customBaseUrl, apiKey: customApiKey, onlyCustom: effectiveOnlyCustom })
    });
    if (seq !== localScanSeq) return;
    if (res.localProviders) state.localProviders = res.localProviders;
    const stacks = Array.isArray(res.stacks) ? res.stacks : [];
    const reachable = stacks.filter(s => s.reachable);
    const models = Array.isArray(res.models) ? res.models : [];
    lastDiscoveredLocalStacks = stacks;
    lastDiscoveredLocalModels = models;
    const customStack = stacks.find(s => s.isCustom);
    lastScanCustomUrl = customStack?.baseUrl || (customBaseUrl ? (customBaseUrl.endsWith('/v1') ? customBaseUrl : `${customBaseUrl}/v1`) : '');
    lastScanCredential = customApiKey && lastScanCustomUrl ? { baseUrl: lastScanCustomUrl.replace(/\/$/, ''), apiKey: customApiKey, seq } : null;
    if (effectiveOnlyCustom && customStack?.baseUrl && $('#local-model-url')) {
      $('#local-model-url').value = customStack.baseUrl;
    }
    if (!quiet || reachable.length > 0) {
      if (models.length) {
        setText(feedbackEl, `Found ${models.length} model${models.length === 1 ? '' : 's'} across ${reachable.map(s => s.name).join(', ')}.`);
      } else if (reachable.some(s => s.authRequired)) {
        setText(feedbackEl, `${reachable.find(s => s.authRequired).name} responded (auth required) — enter its Bearer API key and retry.`);
        if (!quiet && effectiveOnlyCustom) $('#local-model-apikey')?.focus();
      } else if (reachable.length) {
        setText(feedbackEl, `${reachable.map(s => s.name).join(', ')} is running, but no model is loaded yet.`);
      } else if (!quiet) {
        setText(feedbackEl, effectiveOnlyCustom
          ? `No server responded at ${rawUrl}. Check the port or click "Scan local servers".`
          : 'No local inference servers responded on default ports. Start Ollama, LM Studio, llama-server, vLLM, or MLX, or paste a HuggingFace link below.');
      }
    }
    renderLocalScanResults();
    renderLocalModelsList();
  } catch (error) {
    if (seq !== localScanSeq) return;
    if (!quiet) {
      $('#local-model-feedback')?.classList.add('error');
      setText(feedbackEl, error.message);
    }
  } finally {
    if (seq === localScanSeq) {
      if (btn && !quiet) { btn.disabled = false; btn.textContent = 'Scan local servers'; }
      if (probeBtn && effectiveOnlyCustom) { probeBtn.disabled = false; probeBtn.textContent = 'Probe URL'; }
    }
  }
}

function scopedApiKeyForDiscovered(item) {
  if (!lastScanCredential || !lastScanCredential.apiKey || !lastScanCredential.baseUrl) return '';
  const itemUrl = String(item?.baseUrl || '').trim().replace(/\/$/, '');
  return itemUrl === lastScanCredential.baseUrl ? lastScanCredential.apiKey : '';
}

function getHfActionCompatibility(ref, inspect) {
  const cleanRef = String(ref || '').trim();
  const hasInspect = Boolean(inspect && !inspect.offline && inspect.repo && cleanRef.includes(inspect.repo));
  if (!hasInspect) {
    return { gpuAllowed: true, ollamaAllowed: true, gpuReason: '', ollamaReason: '' };
  }
  if (inspect.format === 'mlx' || inspect.format === 'safetensors') {
    const msg = `${inspect.repo} is ${inspect.format.toUpperCase()} (no .gguf files). Copy the ${inspect.format === 'mlx' ? 'MLX' : 'vLLM / TGI'} command below, or paste a GGUF repo.`;
    return { gpuAllowed: false, ollamaAllowed: false, gpuReason: msg, ollamaReason: msg };
  }
  if (inspect.revision && inspect.revision !== 'main') {
    const msg = `Revision "${inspect.revision}" is non-default and not supported for automatic GPU launch or Ollama hf.co pulls.`;
    return { gpuAllowed: false, ollamaAllowed: false, gpuReason: msg, ollamaReason: msg };
  }
  if (inspect.filePath && inspect.sameQuantConflict) {
    return {
      gpuAllowed: true,
      ollamaAllowed: false,
      gpuReason: '',
      ollamaReason: `Multiple GGUF files share quant "${inspect.quant || ''}" — Ollama cannot guarantee exact file "${inspect.filePath}". Use "Run on GPU" (uses --hf-file) instead.`,
    };
  }
  return { gpuAllowed: true, ollamaAllowed: true, gpuReason: '', ollamaReason: '' };
}

function updateHfActionButtons() {
  const ref = ($('#local-hf-repo')?.value || '').trim();
  const compat = getHfActionCompatibility(ref, lastHfInspect);
  const runBtn = $('#local-hf-run-btn');
  const pullBtn = $('#local-hf-pull-btn');
  if (runBtn && runBtn.textContent === 'Run on GPU') {
    runBtn.disabled = !compat.gpuAllowed;
    runBtn.title = compat.gpuReason || '';
  }
  if (pullBtn && pullBtn.textContent === 'Pull into Ollama') {
    pullBtn.disabled = !compat.ollamaAllowed;
    pullBtn.title = compat.ollamaReason || '';
  }
}

function invalidateHfInspectState() {
  hfInspectSeq += 1;
  lastHfInspect = null;
  const quantsBox = $('#local-hf-quants');
  if (quantsBox) { quantsBox.classList.add('hidden'); quantsBox.textContent = ''; }
  const recipesBox = $('#local-hf-recipes');
  if (recipesBox) { recipesBox.classList.add('hidden'); recipesBox.textContent = ''; }
  const btn = $('#local-hf-recipes-btn');
  if (btn) { btn.disabled = false; btn.textContent = 'Inspect'; }
  updateHfActionButtons();
}

function renderHuggingFaceInspect(res) {
  const quantsBox = $('#local-hf-quants');
  const box = $('#local-hf-recipes');
  if (quantsBox) {
    const files = Array.isArray(res?.ggufFiles) ? res.ggufFiles : [];
    if (files.length) {
      quantsBox.classList.remove('hidden');
      const activePath = String(res.filePath || '');
      const activeQuant = String(res.quant || res.recommendedQuant || '').toUpperCase();
      quantsBox.innerHTML = `<span class="local-hf-quants-label">GGUF files:</span>`
        + files.map(f => {
          const quantVal = f.quant || '';
          const filePathVal = f.filePath || f.fileName || '';
          const isSel = activePath
            ? filePathVal === activePath
            : (quantVal && quantVal.toUpperCase() === activeQuant);
          const sz = f.sizeGb ? ` · ${f.sizeGb} GB` : '';
          return `<button type="button" class="local-preset-chip${isSel ? ' is-active' : ''}" data-hf-quant="${escapeHTML(quantVal)}" data-hf-file-path="${escapeHTML(filePathVal)}" title="${escapeHTML(filePathVal)}">${escapeHTML(f.label || quantVal || f.fileName)}${escapeHTML(sz)}</button>`;
        }).join('');
    } else {
      quantsBox.classList.add('hidden');
      quantsBox.textContent = '';
    }
  }
  if (box && res?.recipes) {
    box.classList.remove('hidden');
    const items = [
      ['llama.cpp', res.recipes.llamacpp],
      ['Ollama', res.recipes.ollama],
      ['vLLM', res.recipes.vllm],
      ['MLX-LM (Apple Silicon)', res.recipes.mlx],
      ['MLX-VLM (Apple Silicon)', res.recipes['mlx-vlm']],
      ['HuggingFace TGI', res.recipes.tgi],
    ];
    box.innerHTML = items.map(([name, cmd]) => `<div class="local-hf-recipe-row"><span>${escapeHTML(name)}</span><code>${escapeHTML(cmd)}</code><button type="button" class="button button-quiet" data-copy-hf-cmd="${escapeHTML(cmd)}">Copy</button></div>`).join('');
  }
  updateHfActionButtons();
}

async function inspectHuggingFaceLink(overrideRef = null) {
  const ref = (overrideRef !== null ? String(overrideRef) : ($('#local-hf-repo')?.value || '')).trim();
  const fb = '#local-hf-feedback';
  const btn = $('#local-hf-recipes-btn');
  if (!ref) { setText(fb, 'Paste a HuggingFace link or repo (e.g. https://huggingface.co/unsloth/Qwen3-Coder-30B-A3B-GGUF).'); $(fb)?.classList.add('error'); return; }
  const seq = ++hfInspectSeq;
  const sourceInput = ref;
  $(fb)?.classList.remove('error');
  setText(fb, `Inspecting ${ref} on HuggingFace Hub…`);
  if (btn) { btn.disabled = true; btn.textContent = 'Inspecting…'; }
  try {
    const res = await api('/api/providers/local/hf-inspect', { method: 'POST', body: JSON.stringify({ ref }) });
    const liveInput = ($('#local-hf-repo')?.value || '').trim();
    if (seq !== hfInspectSeq || (liveInput && liveInput !== sourceInput)) return;
    lastHfInspect = res;
    if (res.repo && res.quant && !res.filePath && !res.revision && $('#local-hf-repo') && liveInput === sourceInput) {
      $('#local-hf-repo').value = `${res.repo}:${res.quant}`;
    }
    const quantCount = Array.isArray(res.ggufFiles) ? res.ggufFiles.length : 0;
    if (res.hubError) {
      setText(fb, `${res.hubError} Launch commands still ready below.`);
    } else if (quantCount > 0) {
      const selNote = res.filePath ? res.filePath : (res.quant || res.recommendedQuant);
      const revNote = res.revision ? ` @ ${res.revision}` : '';
      const paramSummary = formatRecommendedParamsBadge(res.recommendedParameters);
      setText(fb, `${res.repo}${revNote} · ${quantCount} GGUF file${quantCount === 1 ? '' : 's'} found (selected ${selNote})${paramSummary ? ` · Auto-params: ${paramSummary}` : ''}.`);
    } else if (res.format === 'mlx') {
      setText(fb, `${res.repo} (MLX Apple Silicon format) — copy the MLX command below or connect your MLX server above.`);
    } else if (res.format === 'safetensors') {
      setText(fb, `${res.repo} (Safetensors format) — use vLLM, TGI, or SGLang below, or search for a GGUF quant repo.`);
    } else {
      setText(fb, `Launch commands ready for ${res.repo}${res.quant ? `:${res.quant}` : ''}.`);
    }
    renderHuggingFaceInspect(res);
  } catch (error) {
    if (seq !== hfInspectSeq) return;
    $(fb)?.classList.add('error');
    setText(fb, error.message);
  } finally {
    if (seq === hfInspectSeq && btn) { btn.disabled = false; btn.textContent = 'Inspect'; }
  }
}

async function runHuggingFaceOnLocalGpu() {
  const ref = ($('#local-hf-repo')?.value || '').trim();
  const fb = '#local-hf-feedback';
  const btn = $('#local-hf-run-btn');
  if (!ref) { setText(fb, 'Paste a HuggingFace GGUF link or repo first.'); $(fb)?.classList.add('error'); return; }
  const compat = getHfActionCompatibility(ref, lastHfInspect);
  if (!compat.gpuAllowed) {
    $(fb)?.classList.add('error');
    setText(fb, compat.gpuReason);
    return;
  }
  const matchingInspect = lastHfInspect && lastHfInspect.repo && ref.includes(lastHfInspect.repo) ? lastHfInspect : null;
  $(fb)?.classList.remove('error');
  setText(fb, `Launching ${matchingInspect?.filePath || ref} on local GPU via llama-server (downloading GGUF if not cached)…`);
  if (btn) { btn.disabled = true; btn.textContent = 'Loading GPU…'; }
  try {
    const res = await api('/api/providers/local/hf-run', {
      method: 'POST',
      body: JSON.stringify({
        ref,
        ...(matchingInspect?.filePath ? { filePath: matchingInspect.filePath } : {}),
        ...(matchingInspect?.revision ? { revision: matchingInspect.revision } : {}),
        ...(matchingInspect?.recommendedParameters ? { recommendedParameters: matchingInspect.recommendedParameters } : {}),
      }),
    });
    if (!res?.ok || !res?.engine?.running || !res?.id) {
      throw new Error(res?.engine?.error || 'Local GPU engine failed to start or register the model.');
    }
    if (res.localProviders) state.localProviders = res.localProviders;
    if (res.id && !preferredProvider) { preferredProvider = res.id; try { localStorage.setItem('g0dc0d3.preferredProvider', preferredProvider); } catch {} }
    setText(fb, `Running ${res.engine.activeModel?.name || ref} locally on GPU and registered in G0DM0D3!`);
    await refresh();
    renderComposer();
    renderLocalModelsList();
    if ($('#settings-dialog').open) { await Promise.all([loadServices(), loadModelGroups(selectedModelSort)]); renderModelSettings(); }
    toast(`Running ${res.engine.activeModel?.name || ref} locally on GPU.`);
  } catch (error) {
    $(fb)?.classList.add('error');
    setText(fb, error.message);
  } finally {
    if (btn) { btn.disabled = false; btn.textContent = 'Run on GPU'; }
    updateHfActionButtons();
  }
}

async function pullHuggingFaceIntoOllama() {
  const ref = ($('#local-hf-repo')?.value || '').trim();
  const fb = '#local-hf-feedback';
  const btn = $('#local-hf-pull-btn');
  if (!ref) { setText(fb, 'Paste a HuggingFace GGUF repo (e.g. unsloth/Qwen3-Coder-30B-A3B-GGUF:Q4_K_M).'); $(fb)?.classList.add('error'); return; }
  const compat = getHfActionCompatibility(ref, lastHfInspect);
  if (!compat.ollamaAllowed) {
    $(fb)?.classList.add('error');
    setText(fb, compat.ollamaReason);
    return;
  }
  const matchingInspect = lastHfInspect && lastHfInspect.repo && ref.includes(lastHfInspect.repo) ? lastHfInspect : null;
  $(fb)?.classList.remove('error');
  setText(fb, `Pulling ${ref} into local Ollama (this may take a few minutes for large GGUFs)…`);
  if (btn) { btn.disabled = true; btn.textContent = 'Pulling…'; }
  try {
    const res = await api('/api/providers/local/ollama-pull', {
      method: 'POST',
      body: JSON.stringify({
        model: ref,
        ...(matchingInspect?.filePath && matchingInspect?.sameQuantConflict ? { filePath: matchingInspect.filePath } : {}),
        ...(matchingInspect?.revision ? { revision: matchingInspect.revision } : {}),
        ...(matchingInspect?.recommendedParameters ? { recommendedParameters: matchingInspect.recommendedParameters } : {}),
      }),
    });
    if (res.localProviders) state.localProviders = res.localProviders;
    setText(fb, `Pulled & registered ${res.pulled} in Ollama!`);
    await refresh();
    renderComposer();
    renderLocalModelsList();
    if ($('#settings-dialog').open) { await Promise.all([loadServices(), loadModelGroups(selectedModelSort)]); renderModelSettings(); }
    toast(`Pulled ${res.pulled} into Ollama.`);
  } catch (error) {
    $(fb)?.classList.add('error');
    setText(fb, error.message);
  } finally {
    if (btn) { btn.disabled = false; btn.textContent = 'Pull into Ollama'; }
    updateHfActionButtons();
  }
}

$('#local-model-form')?.addEventListener('submit', event => { event.preventDefault(); submitLocalModel(); });
$('#local-scan-btn')?.addEventListener('click', () => { void scanLocalServers(); });
$('#local-probe-url-btn')?.addEventListener('click', () => { void scanLocalServers({ onlyCustom: true }); });
$('#local-model-url')?.addEventListener('input', () => { invalidateLocalScanState(); });
$('#local-model-apikey')?.addEventListener('input', () => { invalidateLocalScanState(); });
$('#local-hf-repo')?.addEventListener('input', () => { invalidateHfInspectState(); });
$('#local-hf-recipes-btn')?.addEventListener('click', () => { void inspectHuggingFaceLink(); });
$('#local-hf-run-btn')?.addEventListener('click', () => { void runHuggingFaceOnLocalGpu(); });
$('#local-hf-pull-btn')?.addEventListener('click', () => { void pullHuggingFaceIntoOllama(); });
$('#local-hf-repo')?.addEventListener('paste', () => {
  setTimeout(() => {
    const v = ($('#local-hf-repo')?.value || '').trim();
    if (v) void inspectHuggingFaceLink(v);
  }, 20);
});
$('#local-model-url')?.addEventListener('paste', () => {
  setTimeout(() => {
    const v = ($('#local-model-url')?.value || '').trim();
    if (looksLikeHuggingFaceInput(v)) {
      $('#local-model-url').value = 'http://127.0.0.1:11434/v1';
      invalidateLocalScanState();
      redirectToHuggingFacePanel(v);
    }
  }, 20);
});
$('#local-hf-quants')?.addEventListener('click', event => {
  const chip = event.target.closest('[data-hf-quant]');
  if (!chip || !lastHfInspect?.repo) return;
  const quant = chip.dataset.hfQuant || '';
  const filePath = chip.dataset.hfFilePath || null;
  const revision = lastHfInspect.revision || null;
  const nextRef = quant ? `${lastHfInspect.repo}:${quant}` : lastHfInspect.repo;
  if ($('#local-hf-repo')) $('#local-hf-repo').value = nextRef;
  $$('#local-hf-quants .local-preset-chip').forEach(b => b.classList.toggle('is-active', b === chip));
  const seq = ++hfInspectSeq;
  void api('/api/providers/local/hf-recipes', {
    method: 'POST',
    body: JSON.stringify({ ref: nextRef, ...(filePath ? { filePath } : {}), ...(revision ? { revision } : {}) }),
  })
    .then(rec => {
      if (seq !== hfInspectSeq) return;
      const quantMatches = (lastHfInspect.ggufFiles || []).filter(f => f.quant && quant && f.quant.toUpperCase() === quant.toUpperCase()).length;
      lastHfInspect = { ...lastHfInspect, ...rec, quant, filePath, revision, sameQuantConflict: quantMatches > 1 };
      renderHuggingFaceInspect(lastHfInspect);
      setText('#local-hf-feedback', `Selected ${filePath || nextRef}.`);
    })
    .catch(() => {});
});
$('#local-stack-presets')?.addEventListener('click', event => {
  const chip = event.target.closest('[data-local-preset]');
  if (!chip) return;
  selectedLocalStack = chip.dataset.localPreset || 'custom';
  $$('#local-stack-presets .local-preset-chip').forEach(b => b.classList.toggle('is-active', b === chip));
  const urlInput = $('#local-model-url');
  const nameInput = $('#local-model-name');
  if (urlInput && chip.dataset.url) urlInput.value = chip.dataset.url;
  if (nameInput && chip.dataset.placeholder) nameInput.placeholder = chip.dataset.placeholder;
  void scanLocalServers({ onlyCustom: true });
});
async function checkLocalModel(button) {
  const meta = button.closest('.local-saved-row').querySelector('.local-saved-meta');
  const note = meta.querySelector('[data-model-result]') || document.createElement('small');
  note.setAttribute('role', 'status');
  note.dataset.modelResult = '';
  meta.append(note);
  button.disabled = true;
  note.textContent = 'Checking chat and tool calls with two sample prompts…';
  try {
    const { chat, tools, detail } = await api('/api/providers/local/check', {
      method: 'POST', body: JSON.stringify({ id: button.dataset.checkLocalModel }),
    });
    note.textContent = [chat ? 'Chat verified' : 'Chat unverified',
      tools === null ? 'Tools skipped' : tools ? 'Tool call verified' : 'Tool call unverified', detail].filter(Boolean).join(' · ');
  } catch (error) {
    note.textContent = error.message || 'Check the connection and retry.';
  } finally { button.disabled = false; }
}

$('#local-models-list')?.addEventListener('click', event => {
  const check = event.target.closest('[data-check-local-model]');
  if (check) { void checkLocalModel(check); return; }
  const reconnect = event.target.closest('[data-reconnect-local-model]');
  if (reconnect) {
    const item = state.localProviders?.registered?.find(entry => entry.id === reconnect.dataset.reconnectLocalModel);
    if (!item) return;
    selectedLocalStack = item.stack || 'custom';
    for (const [selector, value] of [['#local-model-url', item.baseUrl], ['#local-model-name', item.model], ['#local-model-label', item.label], ['#local-model-apikey', '']]) {
      const input = $(selector); if (input) input.value = value || '';
    }
    $$('#local-stack-presets .local-preset-chip').forEach(button => button.classList.toggle('is-active', button.dataset.localPreset === selectedLocalStack));
    $('#local-model-feedback')?.classList.remove('error');
    setText('#local-model-feedback', 'Enter the API key and choose Detect & connect to reconnect.');
    $('#local-model-apikey')?.focus();
    return;
  }
  const rm = event.target.closest('[data-remove-local-model]');
  if (rm) void removeLocalModel(rm.dataset.removeLocalModel);
});
$('#local-scan-results')?.addEventListener('click', async event => {
  if (localImportBusy) return;
  const one = event.target.closest('[data-add-discovered-idx]');
  if (one) {
    const item = lastDiscoveredLocalModels[Number(one.dataset.addDiscoveredIdx)];
    if (!item) return;
    one.disabled = true;
    const ok = await submitLocalModel({
      baseUrl: item.baseUrl,
      model: item.model,
      stack: item.stack,
      label: clampLocalLabel(`${item.model} · ${item.stackName}`, 120),
      apiKey: scopedApiKeyForDiscovered(item),
    });
    if (ok) { item.alreadyRegistered = true; renderLocalScanResults(); }
    else one.disabled = false;
    return;
  }
  const allBtn = event.target.closest('#local-import-all-btn');
  if (allBtn) {
    localImportBusy = true;
    const scanBtn = $('#local-scan-btn');
    if (scanBtn) scanBtn.disabled = true;
    renderLocalScanResults();
    try {
      const pending = lastDiscoveredLocalModels.filter(m => !m.alreadyRegistered).map(m => ({ ...m }));
      let added = 0;
      for (const item of pending) {
        const ok = await submitLocalModel({
          baseUrl: item.baseUrl,
          model: item.model,
          stack: item.stack,
          label: clampLocalLabel(`${item.model} · ${item.stackName}`, 120),
          apiKey: scopedApiKeyForDiscovered(item),
        });
        if (ok) added++;
      }
      toast(`Imported ${added} local model${added === 1 ? '' : 's'}.`);
    } finally {
      localImportBusy = false;
      if (scanBtn) scanBtn.disabled = false;
      renderLocalScanResults();
    }
  }
});
$('#local-hf-recipes')?.addEventListener('click', event => {
  const copyBtn = event.target.closest('[data-copy-hf-cmd]');
  if (!copyBtn) return;
  const cmd = copyBtn.dataset.copyHfCmd || '';
  navigator.clipboard?.writeText(cmd).then(() => toast('Copied command to clipboard.')).catch(() => {});
});

$('#sidebar-toggle').addEventListener('click', () => setSidebar($('#sidebar-toggle').getAttribute('aria-expanded') !== 'true'));
$('#inspector-toggle').addEventListener('click', () => setInspector(!document.body.classList.contains('inspector-open'), true));
$('#inspector-close').addEventListener('click', () => setInspector(false, true));
$('#sidebar-backdrop').addEventListener('click', () => {
  if (document.body.classList.contains('inspector-open')) setInspector(false, true);
  else setSidebar(false);
});
const modalDialogStack = [];
if (typeof HTMLDialogElement !== 'undefined' && HTMLDialogElement.prototype?.showModal) {
  const origShowModal = HTMLDialogElement.prototype.showModal;
  HTMLDialogElement.prototype.showModal = function trackedShowModal(...args) {
    const idx = modalDialogStack.indexOf(this);
    if (idx >= 0) modalDialogStack.splice(idx, 1);
    modalDialogStack.push(this);
    return origShowModal.apply(this, args);
  };
}
document.addEventListener('close', (event) => {
  const idx = modalDialogStack.indexOf(event.target);
  if (idx >= 0) modalDialogStack.splice(idx, 1);
}, true);

let backdropDownDialog = null;
const isOutsideDialogRect = (dlg, event) => {
  if (!dlg || dlg.tagName !== 'DIALOG' || !dlg.open || event.target !== dlg) return false;
  if (dlg.closest('#code-dock') || dlg.dataset.backdropDismiss === 'false') return false;
  const rect = dlg.getBoundingClientRect();
  if (!rect.width && !rect.height) return false;
  return event.clientX < rect.left || event.clientX > rect.right || event.clientY < rect.top || event.clientY > rect.bottom;
};
document.addEventListener('pointerdown', (event) => {
  backdropDownDialog = isOutsideDialogRect(event.target, event) ? event.target : null;
}, true);
document.addEventListener('click', (event) => {
  const dlg = backdropDownDialog;
  backdropDownDialog = null;
  if (!dlg || dlg !== event.target || !isOutsideDialogRect(dlg, event)) return;
  const cancelEvent = new Event('cancel', { cancelable: true });
  if (dlg.dispatchEvent(cancelEvent)) dlg.close();
});

document.addEventListener('keydown', (event) => {
  // Fast-path: ordinary typing inside inputs/textareas needs zero dialog DOM scans.
  if (!event.metaKey && !event.ctrlKey && event.key !== 'Escape' && event.key !== 'Tab') return;
  // Resolve top-most stacked modal dialog first so nested Escape closes ONLY the top dialog (never both)
  let openModalDialog = null;
  for (let i = modalDialogStack.length - 1; i >= 0; i -= 1) {
    const dlg = modalDialogStack[i];
    if (dlg?.isConnected && dlg.open && !dlg.closest('#code-dock')) { openModalDialog = dlg; break; }
  }
  if (!openModalDialog) openModalDialog = event.target?.closest?.('dialog[open]:not(#code-dock dialog)') || $$('dialog[open]:not(#code-dock dialog)').at(-1);
  if (openModalDialog && event.key === 'Tab' && !event.metaKey && !event.ctrlKey && !event.altKey) {
    // Lightweight focus trap inside active modal dialog
    const focusables = [...openModalDialog.querySelectorAll('a[href], button:not([disabled]), input:not([disabled]):not([type="hidden"]), select:not([disabled]), textarea:not([disabled]), summary, [tabindex]:not([tabindex="-1"])')]
      .filter(el => el.offsetParent !== null && !el.closest('[hidden], .hidden'));
    if (focusables.length) {
      const first = focusables[0];
      const last = focusables[focusables.length - 1];
      if (event.shiftKey && (document.activeElement === first || !openModalDialog.contains(document.activeElement))) {
        event.preventDefault();
        last.focus();
        return;
      }
      if (!event.shiftKey && (document.activeElement === last || !openModalDialog.contains(document.activeElement))) {
        event.preventDefault();
        first.focus();
        return;
      }
    }
  }
  if (openModalDialog && event.key === 'Escape' && !event.isComposing) {
    event.preventDefault();
    event.stopImmediatePropagation();
    lastDialogCloseAt = Date.now();
    const cancelEvent = new Event('cancel', { cancelable: true });
    if (openModalDialog.dispatchEvent(cancelEvent)) openModalDialog.close();
    return;
  }
  if ($('#command-palette-dialog')?.open && !event.repeat && (event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'k') { event.preventDefault(); $('#command-palette-dialog').close(); return; }
  if ($('dialog[open]:not(#code-dock dialog)')) return;
  if (!event.repeat && (event.metaKey || event.ctrlKey) && !event.shiftKey && !event.altKey && event.key.toLowerCase() === 'k') {
    event.preventDefault(); openCommands(); return;
  }
  if (!event.repeat && (event.metaKey || event.ctrlKey) && !event.shiftKey && !event.altKey && event.key === ',') {
    event.preventDefault(); openSettings('general'); return;
  }
  if (!event.repeat && (event.metaKey || event.ctrlKey) && !event.shiftKey && !event.altKey && event.key.toLowerCase() === 'n') {
    event.preventDefault(); newConversation(); $('#composer-input')?.focus(); return;
  }
}, true);
document.addEventListener('keydown', (event) => {
  if (event.isComposing) return;
  const tag = event.target?.tagName;
  if ((tag === 'TEXTAREA' || tag === 'INPUT') && !event.metaKey && !event.ctrlKey && event.key !== 'Escape' && event.key !== 'Tab') return;
  if ($('dialog[open]:not(#code-dock dialog)')) return;
  if ((event.metaKey || event.ctrlKey) && event.shiftKey && !event.altKey && event.key.toLowerCase() === 'g') {
    event.preventDefault();
    toggleProjectPopover();
    return;
  }
  if ((event.metaKey || event.ctrlKey) && event.shiftKey && !event.altKey && event.key.toLowerCase() === 'p') {
    event.preventDefault();
    const task = selectedData?.task?.id === selectedId ? selectedData.task : null;
    if (!task || (!ACTIVE.has(task.status) && !task.draining && !isCrewBusy(task) && (!TERMINAL.has(task.status) || (task.status === 'completed' && task.workspaceKind === 'conversation')))) {
      togglePlanMode(task);
    }
    return;
  }
  const editing = event.target?.closest?.('input, textarea, select, [contenteditable="true"]');
  let shortcutsReturnFocus = null;
  if (event.key === '?' && !editing && !event.metaKey && !event.ctrlKey && !event.altKey) {
    event.preventDefault();
    dismissDrawers();
    const sd = $('#shortcuts-dialog');
    if (sd && !sd.open) {
      shortcutsReturnFocus = document.activeElement;
      sd.showModal();
      sd.querySelector('.dialog-close')?.focus();
      sd.addEventListener('close', () => {
        shortcutsReturnFocus?.focus?.({ preventScroll: true });
        shortcutsReturnFocus = null;
      }, { once: true });
    }
    return;
  }
  if (!editing && !event.metaKey && !event.ctrlKey && !event.altKey && /^[1-5]$/.test(event.key)) {
    const visibleTabs = $$('.workspace-tab:not(.hidden)');
    const tab = visibleTabs[Number(event.key) - 1];
    if (tab) { event.preventDefault(); tab.click(); }
    return;
  }
  const singleKey = !editing && !event.metaKey && !event.ctrlKey && !event.altKey && event.key.length === 1;
  if (singleKey && event.key === qolPrefs.focusKey) {
    event.preventDefault();
    if (narrowLayout.matches) { setInspector(false); setSidebar(false); }
    $('#composer-input').focus(); return;
  }
  if (event.key === 'Tab' && narrowLayout.matches) {
    const drawer = document.body.classList.contains('inspector-open') ? $('#inspector') : document.body.classList.contains('sidebar-open') ? $('#sidebar') : null;
    if (drawer) {
      const items = $$('button:not(:disabled), a[href], input:not(:disabled), select:not(:disabled), textarea:not(:disabled), summary, [tabindex]:not([tabindex="-1"])', drawer).filter(element => element.getClientRects().length && !element.closest('[inert]'));
      const first = items[0], last = items.at(-1);
      if (first && ((!event.shiftKey && (document.activeElement === last || !drawer.contains(document.activeElement))) || (event.shiftKey && (document.activeElement === first || !drawer.contains(document.activeElement))))) {
        event.preventDefault(); (event.shiftKey ? last : first).focus();
      }
    }
    return;
  }
  if (singleKey && currentTab === 'changes' && qolPrefs.fileKeys.includes(event.key)) {
    const items = $$('.diff-file-item');
    if (items.length > 1) {
      const currentIdx = items.findIndex(el => el.classList.contains('selected'));
      const next = event.key === qolPrefs.fileKeys[0] ? Math.min(currentIdx + 1, items.length - 1) : Math.max(currentIdx - 1, 0);
      if (next !== currentIdx) { items[next].click(); items[next].scrollIntoView({ block: 'nearest' }); }
      event.preventDefault();
    }
    return;
  }
  if (singleKey && qolPrefs.tabKeys.includes(event.key)) {
    const visibleTabs = $$('.workspace-tab:not(.hidden)');
    const idx = visibleTabs.findIndex(tab => tab.dataset.tab === currentTab);
    if (idx >= 0) {
      const next = event.key === qolPrefs.tabKeys[1] ? Math.min(idx + 1, visibleTabs.length - 1) : Math.max(idx - 1, 0);
      if (next !== idx) visibleTabs[next]?.click();
      event.preventDefault();
    }
    return;
  }
  if (event.key !== 'Escape') return;
  const consumeEsc = () => {
    lastDialogCloseAt = Date.now();
    event.preventDefault();
    event.stopPropagation();
  };
  const openRowMenu = $('.task-row-menu:not(.hidden)');
  if (openRowMenu) {
    const trig = openRowMenu.closest('.task-item-row')?.querySelector('[data-task-menu-trigger]');
    closeAllTaskRowMenus();
    trig?.focus();
    consumeEsc();
    return;
  }
  if (!$('#overseer-popover')?.classList.contains('hidden')) {
    toggleOverseerPopover(false);
    $('#overseer-toggle')?.focus();
    consumeEsc();
    return;
  }
  if (!$('#theme-popover')?.classList.contains('hidden')) {
    window.G0DThemes?.togglePopover?.(false);
    $('#theme-toggle')?.focus();
    consumeEsc();
    return;
  }
  if ($('#conclave-dock')?.classList.contains('is-expanded')) {
    $('#conclave-expand')?.click();
    consumeEsc();
    return;
  }
  if ($('#browser-dock')?.classList.contains('is-expanded')) {
    $('#bl-expand')?.click();
    consumeEsc();
    return;
  }
  if ($('#visualizer-dock')?.classList.contains('is-expanded')) {
    $('#viz-expand-btn')?.click();
    consumeEsc();
    return;
  }
  if ($('#composer-shell')?.classList.contains('composer-options-open')) {
    setComposerOptionsOpen(false);
    $('#composer-options-toggle')?.focus();
    consumeEsc();
    return;
  }
  const taskMenu = $('.task-more[open]');
  if(taskMenu){taskMenu.open=false;$('summary',taskMenu)?.focus();consumeEsc();return;}
  const approvalInbox = $('#global-approval-bar');
  if (approvalInbox?.open) {
    approvalInbox.open = false;
    $('summary', approvalInbox)?.focus();
    consumeEsc();
    return;
  }
  if (document.body.classList.contains('inspector-open')) { setInspector(false, true); consumeEsc(); return; }
  if (narrowLayout.matches && document.body.classList.contains('sidebar-open')) { setSidebar(false); $('#sidebar-toggle').focus(); consumeEsc(); return; }
  const zoomOverlay = $('.preview-overlay');
  if (zoomOverlay) { zoomOverlay.remove(); consumeEsc(); return; }
  if (artifactDockState.open) {
    if (!artifactDockState.inspectMode && !artifactDockState.fullscreen) {
      closeArtifactDock({ recordDismiss: true });
      consumeEsc();
    } else {
      event.preventDefault();
    }
    return;
  }
  if (window.G0DVisualizer?.isOpen?.()) { window.G0DVisualizer.close(); consumeEsc(); return; }
  if (window.G0DConclave?.isOpen?.()) {
    if (!window.G0DConclave.handleEscape?.()) window.G0DConclave.close();
    consumeEsc();
    return;
  }
  if (window.G0DBrowserLive?.isOpen?.()) { window.G0DBrowserLive.close(); consumeEsc(); return; }
  if (window.G0DLoops?.isOpen?.()) { window.G0DLoops.close(); consumeEsc(); return; }
  if (document.body.classList.contains('code-open')) { window.closeChatCode?.(); consumeEsc(); return; }
  const activeTaskNow = selectedData?.task?.id === selectedId ? selectedData.task : null;
  // The stop button says Esc. It works from an empty message box too, where the keyboard is after sending.
  if ((!editing || event.target === $('#composer-input')) && !event.isComposing && activeTaskNow && ACTIVE.has(activeTaskNow.status) && !$('#composer-input')?.value?.trim()) {
    event.preventDefault();
    taskAction('pause');
    return;
  }
  if (document.activeElement === $('#composer-input')) {
    event.preventDefault();
    $('#composer-input').blur();
  }
});

$('#task-list')?.addEventListener('contextmenu', (event) => {
  const row = event.target.closest('.task-item-row');
  if (!row || row.classList.contains('is-renaming')) return;
  event.preventDefault();
  openTaskRowMenu(row, { x: event.clientX, y: event.clientY });
});
$('#task-list')?.addEventListener('scroll', () => closeAllTaskRowMenus(), { passive: true });
narrowLayout.addEventListener('change', (event) => {
  if (!event.matches) document.body.classList.remove('sidebar-open');
  syncPanels();
});
document.addEventListener('click', (event) => {
  const menu = $('#task-views-menu');
  if (menu?.open && !menu.contains(event.target)) menu.open = false;
});
$('.workspace-tabs').addEventListener('keydown', (event) => {
  if (event.key === 'Escape') {
    const menu = $('#task-views-menu');
    if (menu?.open) { menu.open = false; menu.querySelector('summary')?.focus(); }
    return;
  }
  if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
  const tabs = $$('.workspace-tab:not(.hidden)');
  const index = tabs.indexOf(document.activeElement);
  if (index < 0) return;
  event.preventDefault();
  const next = event.key === 'Home' ? 0 : event.key === 'End' ? tabs.length - 1 : (index + (event.key === 'ArrowRight' ? 1 : -1) + tabs.length) % tabs.length;
  tabs[next].click(); tabs[next].focus();
});
$('#welcome-create')?.addEventListener('click', () => {
  if ($('#settings-dialog')?.open) $('#settings-dialog').close();
  openCreate();
});
$('#sidebar-filter-bar')?.addEventListener('click', (event) => {
  const btn = event.target.closest('[data-sidebar-filter]');
  if (!btn) return;
  const next = btn.dataset.sidebarFilter;
  if (!['all', 'chats', 'projects'].includes(next) || next === sidebarFilter) return;
  sidebarFilter = next;
  renderTasks(true);
});
$('#godcode-open-repo')?.addEventListener('click', () => {
  openCreate(undefined, { source: 'project', objective: $('#composer-input')?.value || '', composerOrigin: selectedId || 'welcome' });
});
$('#godcode-open-worktrees')?.addEventListener('click', () => {
  $('#open-worktrees')?.click();
});
$('#godcode-open-fixtures')?.addEventListener('click', () => openCreate());
$('#task-search').title = 'Find a task (⌘K / Ctrl+K)';
$('#task-search').setAttribute('aria-keyshortcuts', 'Meta+K Control+K');
let taskSearchTimer = null;
$('#task-search').addEventListener('input', () => {
  if (taskSearchTimer) clearTimeout(taskSearchTimer);
  taskSearchTimer = setTimeout(() => { taskSearchTimer = null; renderTasks(true); }, 80);
});
$('#panel-timeline')?.addEventListener('toggle', event => {
  const det = event.target;
  if (det?.matches?.('details[data-disclosure]')) {
    det.dataset.userToggled = '1';
    if (det.open) userClosedDetails.delete(det.dataset.disclosure);
    else userClosedDetails.add(det.dataset.disclosure);
  }
}, true);
$('#task-content').addEventListener('wheel', event => {
  lastUserScrollAt = Date.now();
  if (event.deltaY < 0) {
    lastUpwardScrollAt = lastUserScrollAt;
    autoFollowPinned = false;
  }
}, { passive: true });
$('#task-content').addEventListener('pointerdown', event => {
  const scroller = $('#task-content');
  if (!scroller) return;
  // Clicking/dragging the vertical scrollbar track unpins auto-follow immediately
  if (event.clientX >= scroller.getBoundingClientRect().right - 18) {
    lastUserScrollAt = Date.now();
    lastUpwardScrollAt = lastUserScrollAt;
    autoFollowPinned = false;
  }
}, { passive: true });
$('#task-content').addEventListener('scroll', updateLatestButton, { passive: true });
let latestResizeRaf = 0;
const latestResizeObs = new ResizeObserver(() => {
  if (latestResizeRaf) return;
  latestResizeRaf = requestAnimationFrame(() => { latestResizeRaf = 0; updateLatestButton(); });
});
latestResizeObs.observe($('#task-content'));
if ($('#panel-timeline')) latestResizeObs.observe($('#panel-timeline'));
$('#jump-latest').addEventListener('click', () => {
  autoFollowPinned = true;
  const scroller = $('#task-content');
  scroller.scrollTo({ top: scroller.scrollHeight, behavior: 'smooth' });
  scroller.focus({ preventScroll: true });
  updateLatestButton();
});
$('#create-fixture').addEventListener('change', updateFixtureHelp);
$('#create-workflow')?.addEventListener('change', () => {
  const w = state.workflows?.find(item => item.name === $('#create-workflow').value);
  setText('#create-workflow-help', w ? w.description : 'Presets set retry limits, command access, and model call limits.');
});
$('#create-preferred').addEventListener('change',()=>{ createPreferredSelections.set(createSource,$('#create-preferred').value); renderCreateProviders(); createProviderSelections.set(createSource,new Set(orderedProviders($$('#create-providers input:checked').map(input=>input.value),$('#create-preferred').value))); if(createComposerOrigin)composerProviderDrafts.set(createComposerOrigin,new Map(createProviderSelections)); });
$('#create-providers').addEventListener('change', () => {
  createProviderSelections.set(createSource, new Set(orderedProviders($$('#create-providers input:checked').map(input => input.value), $('#create-preferred').value)));
  if (createComposerOrigin) composerProviderDrafts.set(createComposerOrigin, new Map(createProviderSelections));
  updateCreateAvailability();
});
$('#create-objective').addEventListener('input', () => { if (createSource === 'project') createProjectObjective = $('#create-objective').value; updateCreateAvailability(); });
$('#create-dialog').addEventListener('close', () => {
  clearTimeout(autoPreviewTimer);
  autoPreviewTimer = null;
  if (createComposerOrigin) {
    composerProviderDrafts.set(createComposerOrigin, new Map(createProviderSelections));
    const draft = createSource === 'project' ? $('#create-objective').value : createProjectObjective;
    saveComposerDraft(createComposerOrigin, draft);
    if (composerScope === createComposerOrigin) { $('#composer-input').value = draft; resizeComposer(); }
  }
  renderComposer();
});
$('#create-recent-projects')?.addEventListener('click', (event) => {
  const chip = event.target.closest('[data-recent-create-path]');
  if (!chip) return;
  const val = chip.dataset.recentCreatePath || '';
  if (!val) return;
  $('#create-source-path').value = val;
  void previewImport();
});
$('#create-source-path').addEventListener('input', () => {
  VerificationUI.sync('create', 'project');
  importPreview = null;
  importPreviewVersion += 1;
  importPreviewBusy = false;
  $('#preview-import').disabled = false;
  setText('#preview-import', 'Preview copy');
  $('#import-preview').textContent = '';
  updateCreateAvailability();
  clearTimeout(autoPreviewTimer);
  const val = $('#create-source-path').value.trim();
  if (createSource === 'project' && /^(\/|~\/|[A-Za-z]:[\\/])/.test(val) && val.length >= 2) {
    autoPreviewTimer = setTimeout(() => {
      if ($('#create-dialog')?.open && createSource === 'project' && $('#create-source-path').value.trim() === val) {
        void previewImport({ silentError: true });
      }
    }, 350);
  }
});
$('#preview-import').addEventListener('click', () => previewImport());
$('#create-form').addEventListener('submit', createTask);


$('#route-form').addEventListener('change',event=>{
  if(routeBusy)return;
  if(event.target.name==='route-primary')$('#route-preferred').value=event.target.value;
  routeDirty=true;
  saveRoute({preventDefault(){}});
});
$('#route-form').addEventListener('submit', saveRoute);
$('#benchmark-open')?.addEventListener('click', openBenchmark);
$('#benchmark-run').addEventListener('click', runBenchmark);
$('#live-bench-form').addEventListener('submit', event => { event.preventDefault(); void startLiveBench(); });
$('#live-bench-continue').addEventListener('click', () => void startLiveBench(true));
$('#live-bench-stop').addEventListener('click', async event => {
  event.currentTarget.disabled = true;
  try { await api('/api/bench/live', { method: 'DELETE', body: '{}' }); setText('#live-bench-status', 'Stopping…'); }
  catch (error) { setText('#live-bench-status', error.message); }
  finally { $('#live-bench-stop').disabled = false; }
});
$('#live-bench-copy').addEventListener('click', async () => {
  try { await copyWhenReady(api('/api/bench/live?format=markdown').then(res => res.markdown)); toast('Results copied.'); }
  catch { toast('Could not copy the results.'); }
});
$('#security-posture-pill')?.addEventListener('click', () => { toggleOverseerPopover(false); openSettings('privacy'); });
$('#loops-sidebar-btn')?.addEventListener('click', () => {
  toggleOverseerPopover(false);
  closeAllRightDocks();
  if (narrowLayout.matches) setSidebar(false);
  window.G0DLoops?.open?.();
});
window.returnToWorkspaceFromLoops = () => {
  if (selectedId && selectedData?.task) {
    setVisible('#task-workspace', true);
    setVisible('#welcome', false);
  } else {
    renderEmpty();
  }
};
window.openTaskFromLoops = (taskId) => {
  if (taskId) void selectTask(taskId);
};
window.openSettingsFromLoops = (tab = 'schedules') => {
  openSettings(tab);
};
$('#overseer-toggle')?.addEventListener('click', event => { event.stopPropagation(); toggleOverseerPopover(); });
$('#overseer-popover')?.addEventListener('click', async event => {
  event.stopPropagation();
  if (event.target.closest('[data-close-overseer-popover]')) { toggleOverseerPopover(false); return; }
  const toggleBtn = event.target.closest('[data-overseer-pop-toggle]');
  if (toggleBtn) {
    const val = toggleBtn.dataset.overseerPopToggle;
    if (val === 'off') await updateOverseerSettings({ enabled: false });
    else if (val) await updateOverseerSettings({ enabled: true, providerId: val });
    return;
  }
  const postureBtn = event.target.closest('[data-overseer-posture]');
  if (postureBtn) {
    await updateOverseerSettings({ posture: postureBtn.dataset.overseerPosture });
    return;
  }
  if (event.target.closest('[data-overseer-consult-now]')) {
    if (!selectedId || overseerBusy) return;
    overseerBusy = true;
    renderOverseerEdge();
    try {
      const res = await api(`/api/tasks/${encodeURIComponent(selectedId)}/overseer-consult`, { method: 'POST', body: JSON.stringify({}) });
      toast(`✦ Overseer (${res.advice?.status || 'reviewed'}): ${res.advice?.diagnosis || 'Guidance injected for next turn.'}`);
      await refresh();
    } catch (error) {
      toast(error.message || 'Overseer consultation failed.');
    } finally {
      overseerBusy = false;
      renderOverseerEdge();
    }
    return;
  }
  if (event.target.closest('[data-overseer-pop-clear]')) {
    try {
      const res = await api('/api/learning/patterns', { method: 'DELETE', body: '{}' });
      if (res.overseer) { overseerData = res.overseer; state.overseer = res.overseer; }
      renderOverseerSection();
      renderOverseerEdge();
      toast('Cleared learned refusal signatures.');
    } catch (error) { toast(error.message); }
    return;
  }
  if (event.target.closest('[data-overwatch-sweep-now]')) {
    await runOverwatchSweepAction();
    return;
  }
  if (event.target.closest('[data-overwatch-mark-seen]')) {
    const ow = overwatchData || state.overwatch;
    if (ow?.lastReport) {
      markOverwatchReportSeen(ow.lastReport);
      event.target.closest('[data-overwatch-mark-seen]')?.querySelector('.ow-new-pill')?.remove();
      const b = $('#overseer-edge-badge');
      if (b && b.textContent === 'Report') {
        const active = Boolean((overseerData || state.overseer)?.ready);
        b.textContent = active ? 'Active' : 'Off';
        if (!active) b.classList.add('hidden');
      }
    }
    return;
  }
  const popAskRep = event.target.closest('[data-overwatch-ask-report]');
  if (popAskRep) { askModelAboutOverwatch({ reportIdx: Number(popAskRep.dataset.overwatchAskReport) }); return; }
  const popAskFind = event.target.closest('[data-overwatch-ask-finding]');
  if (popAskFind) {
    const [rIdx, fIdx] = String(popAskFind.dataset.overwatchAskFinding || '').split(':').map(Number);
    askModelAboutOverwatch({ reportIdx: rIdx, findingIdx: fIdx });
    return;
  }
  const popAskAlert = event.target.closest('[data-overwatch-ask-alert]');
  if (popAskAlert) { askModelAboutOverwatch({ alertIdx: Number(popAskAlert.dataset.overwatchAskAlert) }); return; }
  if (event.target.closest('[data-advisor-open-panel]')) {
    toggleOverseerPopover(false);
    openSettings('advisor');
    return;
  }
  if (event.target.closest('[data-advisor-analyze-now]')) {
    await runAdvisorAnalyzeAction({ openSettingsAfter: true, closePopoverAfter: true });
    return;
  }
  if (event.target.closest('[data-overseer-pop-settings]')) {
    toggleOverseerPopover(false);
    openSettings('autonomy', { scrollTo: '#overseer-section' });
    return;
  }
  const pickBtn = event.target.closest('[data-overseer-pick]');
  if (pickBtn) {
    const slot = pickBtn.dataset.overseerPick;
    const cur = (overseerData || state.overseer)?.settings || {};
    openModelPicker(null, pickBtn, {
      selectedId: slot === 'primary' ? cur.providerId : cur.backupProviderId,
      onSelect: async (id) => {
        if (slot === 'primary') {
          await updateOverseerSettings({ providerId: id, enabled: true });
        } else {
          await updateOverseerSettings({ backupProviderId: id });
        }
        toggleOverseerPopover(true, { skipReload: true });
      },
    });
    return;
  }
  const clearBtn = event.target.closest('[data-overseer-clear]');
  if (clearBtn) {
    const slot = clearBtn.dataset.overseerClear;
    if (slot === 'primary') {
      updateOverseerSettings({ providerId: null, enabled: false });
    } else {
      updateOverseerSettings({ backupProviderId: null });
    }
    return;
  }
});
$('#overseer-popover')?.addEventListener('change', event => {
  const t = event.target;
  if (t.id === 'overseer-pop-primary') {
    const val = t.value || null;
    updateOverseerSettings({ providerId: val, enabled: Boolean(val) });
  } else if (t.id === 'overseer-pop-backup') {
    updateOverseerSettings({ backupProviderId: t.value || null });
  } else if (t.id === 'overseer-pop-judge') {
    updateOverseerSettings({ autoJudgeAmbiguous: t.checked });
  } else if (t.id === 'overseer-pop-unblock') {
    updateOverseerSettings({ autoUnblockStuck: t.checked });
  } else if (t.id === 'overseer-pop-audit') {
    updateOverseerSettings({ autoAuditCompletion: t.checked });
  } else if (t.id === 'overseer-pop-coach') {
    updateOverseerSettings({ autoCoachLongRuns: t.checked });
  }
});
$('#panel-timeline')?.addEventListener('click', (event) => {
  const directToggle = event.target.closest('[data-toggle-live-spine]');
  const headerClick = !directToggle && !event.target.closest('button, a, input, select')
    ? event.target.closest('.live-work-head')
    : null;
  const spineToggle = directToggle || headerClick?.querySelector('[data-toggle-live-spine]');
  if (spineToggle) {
    const key = spineToggle.dataset.toggleLiveSpine;
    if (key) {
      const store = (window.__g0dLiveSpineOpen ||= new Set());
      const nextOpen = !store.has(key);
      if (nextOpen) store.add(key);
      else store.delete(key);
      const rail = spineToggle.closest('.live-work-rail');
      const list = rail?.querySelector('.live-spine-list');
      if (list) list.classList.toggle('is-collapsed', !nextOpen);
      const latest = rail?.querySelector('.live-rail-latest-step');
      if (latest) latest.classList.toggle('hidden', nextOpen);
      spineToggle.setAttribute('aria-expanded', String(nextOpen));
      spineToggle.title = nextOpen ? 'Collapse activity steps' : 'Expand activity steps';
      const caret = spineToggle.querySelector('span[aria-hidden]');
      if (caret) caret.textContent = nextOpen ? '▴' : '▾';
    }
    return;
  }
  const inlineApply = event.target.closest('[data-advisor-apply-inline]');
  if (inlineApply) { applyAdvisorProposalAction(inlineApply.dataset.advisorApplyInline); return; }
  if (event.target.closest('[data-advisor-open-panel]')) { openSettings('advisor'); }
});
const flushPendingOverseerHtml = (el) => {
  if (!el?.dataset?.pendingHtml || overseerBusy || overwatchBusy || advisorBusy) return;
  const focusedEl = document.activeElement;
  if (focusedEl && el.contains(focusedEl) && isTextEntryEl(focusedEl)) return;
  const next = el.dataset.pendingHtml;
  delete el.dataset.pendingHtml;
  el.dataset.lastHtml = next;
  el.innerHTML = next;
};
$('#overseer-popover')?.addEventListener('focusout', () => setTimeout(() => flushPendingOverseerHtml($('#overseer-popover-body')), 0));
$('#overseer-section')?.addEventListener('focusout', () => setTimeout(() => flushPendingOverseerHtml($('#overseer-section')), 0));
document.addEventListener('toggle', event => {
  const el = event.target;
  if (el?.matches?.('.thinking-block.thinking-live')) {
    streamThinkingExpanded = el.open;
    const isActivelyThinking = Boolean(streamThinking && streamThinkingActive && !streamText);
    const segSuffix = streamThinkingSegments > 1 ? ` · ${streamThinkingSegments} passes` : '';
    const metaEl = $('.thinking-meta', el);
    if (metaEl) metaEl.textContent = formatLiveThinkingMeta(streamThinking, isActivelyThinking, el.open) + segSuffix;
    if (el.open) {
      const body = $('.stream-thinking-body', el);
      if (body) {
        if (body.textContent !== streamThinking) body.textContent = streamThinking;
        body.scrollTop = body.scrollHeight;
      }
    }
  }
}, true);
document.addEventListener('click', event => {
  const pop = $('#overseer-popover');
  if (pop && !pop.classList.contains('hidden') && event.target?.isConnected && !pop.contains(event.target) && !event.target.closest('#overseer-toggle')) {
    toggleOverseerPopover(false);
  }
});
window.addEventListener('keydown', event => {
  if (event.key === 'Escape') {
    const pop = $('#overseer-popover');
    if (pop && !pop.classList.contains('hidden')) toggleOverseerPopover(false);
  }
});
$('#copy-id').addEventListener('click', async () => {
  try { await navigator.clipboard.writeText(selectedId ?? ''); toast('Task ID copied.'); }
  catch { toast('Clipboard is unavailable. The full task ID is in the activity ledger.'); }
});

window.addEventListener('online', refresh);
try {
  syncPanels();
  syncWorkspaceContext(null);
  syncComposerShortcutHints();
  renderComposer();
} catch (error) {
  console.error('Initial UI setup error:', error);
}
let lastActiveWorkAt = Date.now();
function hasActiveWorkForPolling() {
  if (streamSource) return true;
  if (Array.isArray(state?.tasks) && state.tasks.some(t => ACTIVE.has(t.status) || t.draining || t.crewBusy)) return true;
  if (selectedData?.task && (ACTIVE.has(selectedData.task.status) || selectedData.task.draining)) return true;
  return false;
}
let refreshIntervalMs = 0;
// Work can start while the slow idle timer is waiting. Do not let the window sit on old news for up to 10 seconds.
function wakeRefresh() {
  if (refreshTimer && refreshIntervalMs > 1100 && hasActiveWorkForPolling()) scheduleRefresh();
}
function scheduleRefresh() {
  if (refreshTimer) { clearTimeout(refreshTimer); refreshTimer = null; }
  if (document.hidden) return;
  const activeNow = hasActiveWorkForPolling();
  const now = Date.now();
  if (activeNow) lastActiveWorkAt = now;
  const idleMs = now - lastActiveWorkAt;
  const intervalMs = activeNow ? 1100 : (idleMs < 15000 ? 2000 : (idleMs < 60000 ? 5000 : 10000));
  refreshIntervalMs = intervalMs;
  refreshTimer = setTimeout(async () => {
    refreshTimer = null;
    if (!document.hidden) await refresh();
    scheduleRefresh();
  }, intervalMs);
}
document.addEventListener('visibilitychange', () => {
  if (document.hidden) {
    if (refreshTimer) { clearTimeout(refreshTimer); refreshTimer = null; }
  } else {
    lastActiveWorkAt = Date.now();
    refresh().finally(scheduleRefresh);
  }
});
// Files can change in another program, which the app is not told about. Look again when the owner comes back to the changes.
let filesCheckedAt = 0;
function checkFilesAgain() {
  if (!selectedData?.task || !['changes', 'files'].includes(currentTab) || Date.now() - filesCheckedAt < 3000) return;
  filesCheckedAt = Date.now();
  wholeRefresh = true;
  refresh();
}
window.addEventListener('focus', checkFilesAgain);
document.addEventListener('click', event => { if (event.target.closest?.('.workspace-tab[data-tab="changes"], .workspace-tab[data-tab="files"]')) setTimeout(checkFilesAgain, 0); });
window.addEventListener('focus', () => {
  if (!document.hidden && Date.now() - lastActiveWorkAt >= 15000) {
    lastActiveWorkAt = Date.now();
    refresh().finally(scheduleRefresh);
  }
});
async function initializeSession() {
  const token = new URLSearchParams(location.hash.slice(1)).get('session');
  if (token) {
    history.replaceState(null, '', location.pathname + location.search);
    try { await api('/api/session', {method: 'POST', body: JSON.stringify({token})}); }
    catch (error) { setVisible('#initial-loading', false); errorIn('#global-error', error); return; }
  }
  await refresh();
  await loadSkills(selectedId);
  scheduleRefresh();
}
window.addEventListener('hashchange', () => {
  if (new URLSearchParams(location.hash.slice(1)).has('session')) initializeSession();
});

/* ── Theme toggle (handled by public/themes.js 8-theme engine) ── */
window.toast = toast;
