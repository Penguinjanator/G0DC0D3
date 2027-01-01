/* G0DC0D3 Settings Studio: Search, Transparency, Schedules, Memory & Privacy (split from settings.js) */
'use strict';

function updateSettingsNavBadges() {
  const setBadge = (id, text, cls = '') => {
    const el = $(`#${id}`);
    if (!el) return;
    el.textContent = text || '';
    el.className = `settings-nav-badge${text ? '' : ' hidden'}${cls ? ` ${cls}` : ''}`;
  };
  const liveCount = (state.providers || []).filter(p => p.kind !== 'scripted' && p.available !== false).length;
  setBadge('settings-badge-models', liveCount ? `${liveCount} available` : 'No models', liveCount > 0 ? 'is-ok' : 'is-warn');
  const task = settingsTask();
  const view = RecoveryUI.presentation(task, Date.now(), newConversationProviders());
  const htMode = String(hyperTunerState?.mode || state.hypertuner?.mode || 'passive').toLowerCase();
  setBadge('settings-badge-autonomy', view.enabled ? (htMode === 'active' ? 'Godmode + HyperTuner' : 'Godmode on') : 'Godmode off', view.enabled ? 'is-accent' : '');
  const { rules } = activePermissionRulesForScope();
  const { preset } = permissionSelection(rules);
  const ps = state.privacy?.settings;
  const privTag = ps?.privateOnly ? (ps.localOnly ? 'Private + local' : 'Private')
    : ps?.securityProfile === 'lockdown' ? 'Local only'
    : ps?.securityProfile === 'hardened' ? 'Hardened'
    : ps?.localOnly ? 'Local only' : '';
  const permTag = workspacePermissionChoices().find(c => c.id === preset)?.label || (preset === 'permissive' ? 'YOLO' : preset === 'auto' ? 'AI' : preset === 'safe' ? 'Ask Shell' : preset === 'acceptEdits' ? 'Edit' : preset === 'dontAsk' ? 'CI' : preset === 'custom' ? 'Custom' : 'Ask All');
  setBadge('settings-badge-tools', privTag || permTag, privTag ? 'is-ok' : '');
  const ov = transparencyState?.overrideCount;
  const ovTotal = (ov?.prompts || 0) + (ov?.tools || 0) + (ov?.disabledTools || 0) + (ov?.injectionsActive ? 1 : 0);
  setBadge('settings-badge-developer', ovTotal > 0 ? 'Custom' : '', ovTotal > 0 ? 'is-accent' : '');
  if (window.G0DAlerts) {
    const alertTxt = window.G0DAlerts.statusBadgeText();
    setBadge('settings-badge-general', alertTxt === 'Muted' ? 'Muted' : '', alertTxt === 'Muted' ? 'is-warn' : '');
  }
}

function renderPersonalInstructionsFromTransparency() {
  const input = $('#personal-instructions-input');
  if (!input || !transparencyState) return;
  const entry = (transparencyState.prompts || []).find(p => p.id === 'customAppend');
  if (entry && document.activeElement !== input) input.value = entry.value || '';
  setText('#personal-instructions-status', entry?.overridden ? `Active (${entry.value.length} chars)` : 'Using default (empty)');
}

function truncateWord(text, maxLen) {
  const s = String(text || '').replace(/\s+/g, ' ').trim();
  if (s.length <= maxLen) return s;
  const cut = s.slice(0, maxLen);
  const sp = cut.lastIndexOf(' ');
  return `${(sp > maxLen * 0.55 ? cut.slice(0, sp) : cut).trim()}…`;
}
function directTextOnly(el) {
  if (!el) return '';
  let out = '';
  for (const node of el.childNodes) {
    if (node.nodeType === 3) out += node.textContent;
  }
  return out.replace(/\s+/g, ' ').trim();
}
function expandSetting(el) {
  for (let node = el; node; node = node.parentElement) {
    if (node.tagName === 'DETAILS') node.open = true;
  }
}
function revealSetting(el) {
  expandSetting(el);
  el.scrollIntoView({ block: 'center' });
}
function showSettingsPage(id) {
  for (const panel of $$('.settings-body > [id^="settings-pane-"]')) panel.hidden = panel.id !== 'settings-pane-' + id;
}
function renderSettingsSearchResults(rawQuery) {
  const q = String(rawQuery || '').trim().toLowerCase();
  const box = $('#settings-search-results');
  if (!box) return;
  if (!q) {
    box.classList.add('hidden');
    box.textContent = '';
    showSettingsPage(settingsPane);
    box._targets = [];
    return;
  }
  showSettingsPage(null);
  $('.settings-body').scrollTop = 0;
  const matches = [];
  const seen = new Set();
  // Search shortcuts without opening import discovery or starting a loop.
  for (const item of [
    { tabId: 'models', tabLabel: 'Models & connections', subtab: 'connections', title: 'Connected apps', desc: 'Manage Codex, Claude Code and Antigravity connections', targetEl: $('#model-connections') },
    { tabId: 'import', tabLabel: 'Memory & instructions', title: 'Import workspace', desc: 'Import history and migrate local chats from Claude Code, Codex, Antigravity, Gemini CLI, Pi or a file' },
    { tabId: 'schedules', tabLabel: 'Loops', title: 'Open Loops', desc: 'Autopilot, Dreams, schedules, cron and North Star' },
  ]) {
    if ((item.title + ' ' + item.desc).toLowerCase().includes(q)) matches.push(item);
  }
  for (const tab of SETTINGS_TABS) {
    const paneEl = $(`#settings-pane-${tab.id}`);
    if (!paneEl) continue;

    const tabHay = `${tab.label} ${tab.hint || ''} ${tab.legacy || ''}`.toLowerCase();
    if (tabHay.includes(q)) {
      const tabKey = `${tab.id}::__tab__`;
      if (!seen.has(tabKey)) {
        seen.add(tabKey);
        matches.push({ tabId: tab.id, tabLabel: tab.label, subtab: null, title: tab.label, desc: tab.hint || '', targetEl: paneEl });
      }
    }
    const candidates = [...paneEl.querySelectorAll('.settings-card, .setting-row, .shortcut-row, .transparency-card, .settings-limits label, .settings-field-block, .privacy-hero, details.settings-fold > summary, details.settings-disclosure > summary, details.privacy-audit-disclosure > summary')];
    for (const el of candidates) {
      if (el.closest('#memory-list, #prompt-library-list, #skills-list, #privacy-audit-list')) continue;
      if (el.hidden || el.classList.contains('hidden') || el.closest('[hidden]:not([role="tabpanel"])')) continue;
      if (el.classList.contains('settings-card') && el.querySelector('.setting-row')) {
        const head = el.querySelector('.settings-card-head, .permission-gate-header');
        const hText = `${head?.textContent || ''} ${el.dataset?.searchKeywords || ''}`.trim();
        if (!hText || !hText.toLowerCase().includes(q)) continue;
        const title = truncateWord(head?.querySelector('h4, h3, strong')?.textContent || tab.label, 68);
        const desc = truncateWord(head?.querySelector('p')?.textContent || '', 130);
        const key = `${tab.id}::${title}`;
        if (seen.has(key)) continue;
        seen.add(key);
        const transSub = el.closest('[id^="trans-panel-"]')?.id?.replace('trans-panel-', '') || null;
        matches.push({ tabId: tab.id, tabLabel: tab.label, subtab: el.dataset.modelSubtab || transSub || null, title, desc, targetEl: el });
        continue;
      }
      const rawTxt = (el.textContent || '').replace(/\s+/g, ' ').trim();
      const alias = el.dataset.searchKeywords?.toLowerCase().includes(q);
      if (!rawTxt || (!alias && !rawTxt.toLowerCase().includes(q))) continue;
      let title = '';
      let desc = '';
      const heading = el.querySelector('h3, h4, strong, legend');
      const label = el.querySelector('label');
      if (el.tagName === 'SUMMARY') {
        title = directTextOnly(el);
      } else if (heading) {
        title = heading.textContent.replace(/\s+/g, ' ').trim();
      } else if (label) {
        title = directTextOnly(label) || label.textContent.replace(/\s+/g, ' ').trim();
      } else {
        title = (el.querySelector('span')?.textContent || rawTxt).replace(/\s+/g, ' ').trim();
      }
      const descEl = el.querySelector('label small, p:not(.field-help), .settings-card-head p, .trans-item-desc, small');
      if (descEl) {
        desc = descEl.textContent.replace(/\s+/g, ' ').trim();
      } else if (el.classList.contains('shortcut-row')) {
        desc = [...el.querySelectorAll('kbd, code')].map(k => k.textContent.trim()).join(' · ');
      }
      title = truncateWord(title, 68);
      desc = desc === title ? '' : truncateWord(desc, 130);
      const key = `${tab.id}::${title}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const modelSub = el.closest('[data-model-subtab]')?.dataset?.modelSubtab || null;
      const transSub = el.closest('[id^="trans-panel-"]')?.id?.replace('trans-panel-', '') || null;
      matches.push({ tabId: tab.id, tabLabel: tab.label, subtab: modelSub || transSub, title, desc, alias, targetEl: el });
    }
  }
  // Prefer the exact control to a broad category whose hint also mentions it.
  const directMatch = item => Number(item.alias || item.title.toLowerCase().includes(q));
  matches.sort((a, b) => directMatch(b) - directMatch(a));
  box._targets = matches;
  box.classList.remove('hidden');
  box.innerHTML = `<header class="settings-pane-head"><h3>Search results</h3><p>${matches.length} matching setting${matches.length === 1 ? '' : 's'} for “${escapeHTML(rawQuery.trim())}”</p></header>` + (matches.length
    ? `<div class="settings-search-list">${matches.slice(0, 24).map((m, idx) => `<button type="button" class="settings-search-hit" data-search-hit="${idx}"><div class="settings-search-hit-top"><strong>${escapeHTML(m.title)}</strong><span class="meta-chip">${escapeHTML(m.tabLabel)}${m.subtab ? ` · ${escapeHTML(m.subtab)}` : ''}</span></div>${m.desc ? `<p>${escapeHTML(m.desc)}</p>` : ''}</button>`).join('')}</div>`
    : '<p class="field-help">No settings match that query. Try keywords like “theme”, “Antigravity”, “HuggingFace”, “alerts”, “cron”, “ZDR”, “timeout”, or “Ollama”.</p>');
}

async function selectSettingsPane(pane, options = {}) {
  let scrollTarget = options.scrollTo || null;
  if (pane === 'models' && (options.subtab === 'routing' || options.subtab === 'overseer')) {
    scrollTarget = options.subtab === 'overseer' ? '#overseer-section' : '#ultra-router-section';
    pane = 'autonomy';
  }
  if (Object.hasOwn(SETTINGS_TAB_ALIASES, pane)) {
    const alias = SETTINGS_TAB_ALIASES[pane];
    pane = alias.pane;
    if (!scrollTarget) scrollTarget = alias.scrollTo;
  }
  if (!['import', 'schedules'].includes(pane) && !SETTINGS_TABS.some(t => t.id === pane)) pane = 'general';
  if (pane === 'schedules' && window.G0DLoops) {
    $('#settings-dialog')?.close();
    window.G0DLoops.open('schedules');
    return;
  }
  const searchInput = $('#settings-global-search');
  if (searchInput && (searchInput.value || !$('#settings-search-results').classList.contains('hidden'))) { searchInput.value = ''; renderSettingsSearchResults(''); }
  settingsPane = pane;
  const category = pane === 'import' ? 'memory' : pane;
  $('#settings-section-picker').value = category;
  $$('[data-settings-tab]').forEach(button => { const active = button.dataset.settingsTab === category; button.setAttribute('aria-selected', String(active)); button.tabIndex = active ? 0 : -1; });
  $(`[data-settings-tab="${category}"]`)?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  showSettingsPage(pane);
  $('.settings-body').scrollTop = 0;
  const scopedPanes = new Set(['models', 'autonomy', 'tools']);
  const ctxBar = $('#settings-context-bar');
  if (ctxBar) {
    ctxBar.classList.toggle('hidden', !scopedPanes.has(pane));
    ctxBar.classList.toggle('is-muted', !scopedPanes.has(pane));
  }
  const feedback = {
    general: 'Changes apply on this device.',
    models: 'Connecting a provider makes it available across chats.',
    autonomy: 'Recovery follows the selected scope. Shared settings are labeled below.',
    memory: 'Memory controls apply across chats. Use Clean Slate for a single chat.',
    import: 'Review the selection before importing. Original files stay unchanged.',
    tools: 'Privacy limits apply everywhere, including autonomous runs.',
    developer: 'Changes to prompts and tools can affect every chat.',
  };
  settingsFeedback(feedback[pane] || '', false, { neutral: true });
  if (pane === 'general') { window.G0DAlerts?.refreshNativePermission?.(); renderAlertsSettings(); }
  if (pane === 'autonomy') {
    await Promise.all([
      loadHyperTunerSettings(),
      typeof loadAutopilotSettings === 'function' ? loadAutopilotSettings() : Promise.resolve(),
      typeof loadModelGroups === 'function' ? loadModelGroups() : Promise.resolve(),
      typeof loadOverseer === 'function' ? loadOverseer() : Promise.resolve(),
      typeof loadOverwatch === 'function' ? loadOverwatch() : Promise.resolve(),
      typeof loadAdvisor === 'function' ? loadAdvisor() : Promise.resolve(),
      typeof loadUltraRouter === 'function' ? loadUltraRouter() : Promise.resolve(),
      loadVeniceCatalog(),
    ]);
  }
  if (pane === 'schedules') {
    try { await loadSchedulesSettings(); } catch (error) { settingsFeedback(error.message, true); }
    if (typeof window.G0DNorthStar?.refresh === 'function') window.G0DNorthStar.refresh().catch(() => {});
  }
  if (pane === 'developer') {
    if (options.subtab) selectTransparencySubtab(options.subtab);
    await Promise.all([
      loadTransparencySettings(),
      loadLearning().catch(() => {}),
      settingsTaskId ? api(`/api/tasks/${encodeURIComponent(settingsTaskId)}/prompt`).then(prompt => { setText('#effective-prompt', pretty({ ...prompt, tools: state.tools })); }).catch(() => {}) : Promise.resolve(),
    ]);
  }
  if (pane === 'models') {
    $('#api-key-local-only').hidden = !state.privacy?.settings?.localOnly;
    if (options.subtab) selectModelsSubtab(options.subtab);
    else selectModelsSubtab(modelsSubtab);
    renderModelSettings();
    await Promise.all([loadModelConnections(), refreshAcpStatus({ force: true }), loadVeniceCatalog(), typeof loadOpenRouterCatalog === 'function' ? loadOpenRouterCatalog() : Promise.resolve(), ...(typeof loadDirectProviderCatalog === 'function' ? ['openai', 'anthropic', 'xai', 'gemini', 'meta'].map(p => loadDirectProviderCatalog(p)) : []), typeof loadServices === 'function' ? loadServices() : Promise.resolve()]);
    selectModelsSubtab(modelsSubtab);
  }
  if (pane === 'tools') { await Promise.all([loadPermissionsSettings(), loadHooksSettings(), loadBrowserSettings(), loadPrivacySettings(), typeof loadMcpRegistry === 'function' ? loadMcpRegistry() : Promise.resolve(), refreshCliInstallStatus()]); }
  if (pane === 'memory') { await Promise.all([loadMemorySettings(options.query), loadSkillsSettings(), loadPromptLibrary().catch(() => {}), loadTransparencySettings().then(renderPersonalInstructionsFromTransparency)]); }
  if (pane === 'import') {
    const workspaceOnly = options.migrate !== false;
    $('#show-chat-import').hidden = !workspaceOnly;
    $('.import-harness-card').hidden = workspaceOnly;
    $('.import-upload-card').hidden = workspaceOnly;
    await Promise.all([workspaceOnly ? null : loadImportDiscovery(), window.WorkspaceImport?.open()]);
  }
  if (pane !== settingsPane || searchInput?.value) return;
  if (scrollTarget) expandSetting($(scrollTarget));
  updateSettingsNavBadges();
  if (scrollTarget) {
    const targetEl = $(scrollTarget);
    if (targetEl && scrollTarget === '#checks-form') {
      // The tool settings above Verification load asynchronously. Land directly
      // on the editor once they're ready, without moving it under the pointer.
      if (settingsPane !== pane || !$('#settings-dialog').open || targetEl.contains(document.activeElement)) return;
      targetEl.scrollIntoView({ behavior: 'instant', block: 'center' });
      const control = targetEl.querySelector('.verify-add:not([hidden]), textarea:not([hidden]), .verify-editor:not([hidden]) .verify-value');
      control?.focus({ preventScroll: true });
    } else if (targetEl) {
      requestAnimationFrame(() => targetEl.scrollIntoView({ behavior: 'smooth', block: 'start' }));
    }
  } else {
    const bodyScroller = $('#settings-dialog .settings-body');
    const paneEl = $(`#settings-pane-${pane}`);
    if (bodyScroller) bodyScroller.scrollTop = 0;
    if (paneEl) paneEl.scrollTop = 0;
    const dlg = $('#settings-dialog');
    if (dlg) dlg.scrollTop = 0;
  }
}
async function openSettings(pane = 'general', options = {}) {
  if (typeof pane !== 'string') pane = 'general';
  settingsReturnFocus = document.activeElement;
  if (typeof dismissDrawers === 'function') dismissDrawers();
  const currentTask = selectedData?.task || null;
  settingsTaskId = currentTask && currentTask.status !== 'cancelled' ? currentTask.id : null;
  delete $('#race-options').dataset.scope;
  settingsFeedback('Changes save automatically.');
  if ($('#settings-app-version') && state?.version) {
    $('#settings-app-version').textContent = 'v' + String(state.version).replace(/^v/i, '');
  }
  renderSettingsValues();
  if (!$('#settings-dialog').open) $('#settings-dialog').showModal();
  await selectSettingsPane(pane, options);
}
window.openSettings = openSettings;
async function saveSetting(action, body, task = settingsTask()) {
  if (settingsBusy) return;
  const id = task?.id || null;
  const focused = document.activeElement;
  settingsBusy = true; syncSettingsLocks(); renderComposer(); settingsFeedback('Saving…');
  try {
    if (id) {
      const { task: updated } = await api(`/api/tasks/${encodeURIComponent(id)}/${action}`, { method: 'PATCH', body: JSON.stringify(body) });
      if (selectedId === id && selectedData) renderSelected({ ...selectedData, task: updated }, true);
    } else {
      const prefs = RecoveryUI.preferences();
      localStorage.setItem('g0dc0d3.defaults', JSON.stringify(action === 'policy' ? { ...prefs, policy: RecoveryUI.updatedPolicy(body) } : { ...prefs, ...body }));
    }
    if (action === 'checks') settingsCheckDrafts.delete(id);
    settingsFeedback(task && ACTIVE.has(task.status) && action === 'policy' ? 'Saved for the next recovery attempt.' : 'Saved.');
    return true;
  } catch (error) { settingsFeedback(error.message, true); toast(error.message); return false; }
  finally { settingsBusy = false; renderSettingsValues(); renderComposer(); if (focused?.isConnected && !focused.disabled && document.activeElement === document.body && focused.getClientRects().length) focused.focus({ preventScroll: true }); }
}
async function toggleUltra(task) {
  if (settingsBusy || routeBusy || recoveryToggleBusy) return;
  recoveryToggleBusy = true;
  renderComposer(); syncSettingsLocks();
  try {
    const route = newConversationProviders();
    const view = RecoveryUI.presentation(task, Date.now(), route);
    // Changing recovery policy must not also change the displayed primary.
    if (!task && !preferredProvider && route.length) preferredProvider = route[0];
    const patch = view.enabled ? { mode: 'ask' } : { mode: 'adaptive', maxAttempts: view.policy.maxAttempts || 6 };
    return await saveSetting('policy', patch, task);
  } finally { recoveryToggleBusy = false; renderSettingsValues(); renderComposer(); }
}
$('#settings-open').addEventListener('click', () => openSettings());
$('#settings-section-picker').addEventListener('change', event => selectSettingsPane(event.target.value));
$('#settings-import-open').addEventListener('click', () => {
  void selectSettingsPane('import');
  $('#settings-import-back').focus();
});
$('#settings-import-back').addEventListener('click', () => {
  void selectSettingsPane('memory');
  $('#settings-import-open').focus();
});
$('#settings-memory-sys-prompts')?.addEventListener('click', () => {
  void selectSettingsPane('developer', { subtab: 'prompts', scrollTo: '#settings-transparency-section' });
});
$('#settings-memory-prefills')?.addEventListener('click', () => {
  void selectSettingsPane('developer', { subtab: 'lab', scrollTo: '#settings-transparency-section' });
});
$('#settings-memory-controls').addEventListener('click', () => {
  void selectSettingsPane('tools', { scrollTo: '#privacy-ephemeral-session' });
});
$('#settings-ultra').addEventListener('click', () => toggleUltra(settingsTask()));
$('#settings-dialog').addEventListener('close', () => {
  const opener = settingsReturnFocus?.isConnected && !settingsReturnFocus.closest('[inert]') && settingsReturnFocus.getClientRects().length ? settingsReturnFocus : $('#composer-input'); opener?.focus({ preventScroll: true });
});
$('#settings-dialog').addEventListener('click', async event => {
  const jump = event.target.closest('[data-settings-jump]');
  if (jump) { revealSetting(document.getElementById(jump.dataset.settingsJump)); return; }
  const tab = event.target.closest('[data-settings-tab]'); if (tab) { selectSettingsPane(tab.dataset.settingsTab); return; }
  const modelSub = event.target.closest('[data-models-subtab]'); if (modelSub) { selectModelsSubtab(modelSub.dataset.modelsSubtab); return; }
  const hitBtn = event.target.closest('[data-search-hit]');
  if (hitBtn) {
    const box = $('#settings-search-results');
    const hit = box?._targets?.[Number(hitBtn.dataset.searchHit)];
    if (hit) {
      await selectSettingsPane(hit.tabId, hit.subtab ? { subtab: hit.subtab } : {});
      if (hit.tabId === 'import') $('#settings-import-back').focus();
      if (hit.targetEl?.isConnected && settingsPane === hit.tabId) {
        revealSetting(hit.targetEl);
        hit.targetEl.classList.remove('settings-jump-pulse');
        void hit.targetEl.offsetWidth;
        hit.targetEl.classList.add('settings-jump-pulse');
        setTimeout(() => hit.targetEl.classList.remove('settings-jump-pulse'), 1400);
      }
    }
    return;
  }
  const scope = event.target.closest('[data-settings-scope]');
  if (scope && !settingsBusy) {
    settingsTaskId = scope.dataset.settingsScope === 'task' ? selectedData?.task?.id || null : null;
    renderSettingsValues();
    selectSettingsPane(settingsPane);
    return;
  }
  const secProfileBtn = event.target.closest('[data-security-profile]');
  if (secProfileBtn) { updatePrivacySetting({ applyProfile: secProfileBtn.dataset.securityProfile }); return; }
  const presetBtn = event.target.closest('[data-permission-preset]');
  if (presetBtn) { applyPermissionPreset(presetBtn.dataset.permissionPreset); return; }
  const delPerm = event.target.closest('[data-delete-perm-rule]');
  if (delPerm) {
    const idx = Number(delPerm.dataset.deletePermRule);
    const { rules } = activePermissionRulesForScope();
    if (Number.isInteger(idx) && idx >= 0 && idx < rules.length) {
      saveCustomPermissionRules(rules.filter((_, i) => i !== idx), 'Permission rule removed.');
    }
    return;
  }
  const delMem = event.target.closest('[data-delete-memory]');
  if (delMem) {
    delMem.disabled = true;
    try {
      await api(`/api/memory/${encodeURIComponent(delMem.dataset.deleteMemory)}`, { method: 'DELETE', body: '{}' });
      await loadMemorySettings();
      settingsFeedback('Memory deleted.');
      toast('Memory deleted.');
    } catch (error) {
      delMem.disabled = false;
      settingsFeedback(error.message, true);
      toast(error.message);
    }
    return;
  }
  if (event.target.closest('#ecosystem-import-btn')) {
    const btn = $('#ecosystem-import-btn');
    const status = $('#ecosystem-import-status');
    if (btn) btn.disabled = true;
    if (status) { status.textContent = 'Scanning Claude Code, Cursor, Codex & Gemini CLI…'; status.classList.remove('hidden'); }
    try {
      const disc = await api('/api/ecosystem/discover');
      const total = (disc.skills?.length || 0) + (disc.mcpServers?.length || 0);
      if (!total) {
        if (status) status.textContent = 'No external skills or MCP configs found in ~/.claude, ~/.cursor, ~/.codex, or ~/.gemini.';
        settingsFeedback('No external skills or MCP configs found.');
      } else {
        const res = await api('/api/ecosystem/import', { method: 'POST', body: JSON.stringify({ includeMcp: true }) });
        await loadSkillsSettings();
        if (typeof loadMcpRegistry === 'function') await loadMcpRegistry();
        const msg = `Imported ${res.importedSkills?.length || 0} skill(s) and ${res.importedMcpCount || 0} MCP server config(s) from ${(disc.sources || []).join(', ')}.`;
        if (status) status.textContent = msg;
        settingsFeedback(msg);
        toast(msg);
      }
    } catch (error) {
      if (status) status.textContent = error.message;
      settingsFeedback(error.message, true);
    } finally {
      if (btn) btn.disabled = false;
    }
    return;
  }
  const delSkill = event.target.closest('[data-delete-skill]');
  if (delSkill) {
    delSkill.disabled = true;
    try {
      await api(`/api/skills/${encodeURIComponent(delSkill.dataset.deleteSkill)}`, { method: 'DELETE', body: '{}' });
      await loadSkillsSettings();
      settingsFeedback('Skill deleted.');
      toast(`Deleted skill /${delSkill.dataset.deleteSkill}.`);
    } catch (error) {
      delSkill.disabled = false;
      settingsFeedback(error.message, true);
      toast(error.message);
    }
  }
});
$('.settings-tabs').addEventListener('keydown', event => {
  if (!['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End'].includes(event.key)) return;
  const buttons = $$('[data-settings-tab]'), index = buttons.indexOf(document.activeElement); if (index < 0) return;
  event.preventDefault(); const next = event.key === 'Home' ? 0 : event.key === 'End' ? buttons.length - 1 : (index + (['ArrowRight', 'ArrowDown'].includes(event.key) ? 1 : -1) + buttons.length) % buttons.length;
  buttons[next].focus(); selectSettingsPane(buttons[next].dataset.settingsTab);
});
$('#settings-dialog').addEventListener('change', event => {
  const input = event.target;
  if (input.matches('[data-privacy-toggle]')) {
    updatePrivacySetting(input.dataset.privacyToggle, input.checked);
    return;
  }
  if (input.matches('[data-browser-setting]')) {
    updateBrowserSetting(input.dataset.browserSetting, input.checked);
    return;
  }
  if (input.matches('[data-alert-bool]')) {
    const key = input.dataset.alertBool;
    if (key === 'notificationsEnabled' && input.checked && window.G0DAlerts) {
      const currentPerm = window.G0DAlerts.getPermissionStatus();
      if (currentPerm === 'default') {
        window.G0DAlerts.requestNotificationPermission({ enableOnGrant: true }).then(status => {
          const granted = status === 'granted';
          if (!granted) window.G0DAlerts.update({ notificationsEnabled: false });
          renderAlertsSettings();
          updateSettingsNavBadges();
          settingsFeedback(granted ? 'Desktop notifications enabled.' : 'Notification permission was not granted.', !granted);
        });
        return;
      }
      if (currentPerm === 'denied' || currentPerm === 'unsupported') {
        input.checked = false;
        window.G0DAlerts.update({ notificationsEnabled: false });
        renderAlertsSettings();
        settingsFeedback(currentPerm === 'denied' ? 'Notifications are blocked in OS / browser settings.' : 'Desktop notifications are unavailable in this environment.', true);
        return;
      }
    }
    window.G0DAlerts?.update?.({ [key]: input.checked });
    renderAlertsSettings();
    updateSettingsNavBadges();
    settingsFeedback(key === 'muted' ? (input.checked ? 'Muted all sounds & notifications.' : 'Unmuted sounds & notifications.') : 'Alert preference saved on this device.');
    return;
  }
  if (input.matches('[data-alert-event]')) {
    const evKey = input.dataset.alertEvent;
    window.G0DAlerts?.update?.({ events: { [evKey]: input.checked } });
    renderAlertsSettings();
    updateSettingsNavBadges();
    settingsFeedback('Event alert preference saved.');
    return;
  }
  if (input.id === 'alerts-volume') {
    const vol = Number(input.value);
    window.G0DAlerts?.update?.({ volume: vol });
    setText('#alerts-volume-val', `${vol}%`);
    window.G0DAlerts?.playSound?.('completed', { force: true });
    settingsFeedback(`Sound volume set to ${vol}%.`);
    return;
  }
  if (input.matches('select[data-navigation-keys]')) {
    window.G0DQol.update({ [input.dataset.navigationKeys]: input.value });
    settingsFeedback('Shortcut saved on this device.');
    return;
  }
  if (input.matches('[data-qol]')) {
    const key = input.dataset.qol;
    window.G0DQol?.update?.({ [key]: input.checked });
    if (key === 'expandThinking' && selectedData) renderSelected(selectedData, true);
    settingsFeedback('Quality-of-life preference saved on this device.');
    return;
  }
  if (input.name === 'qol-send-key') {
    window.G0DQol?.update?.({ sendKey: input.value });
    settingsFeedback(input.value === 'mod_enter' ? 'Send shortcut set to ⌘/Ctrl + Enter.' : 'Send shortcut set to Enter.');
    return;
  }
  if (input.name === 'qol-diff-mode') {
    const mode = input.value === 'split' ? 'split' : 'unified';
    try { localStorage.setItem('g0dc0d3.diffViewMode', mode); } catch {}
    if (typeof diffViewMode !== 'undefined') diffViewMode = mode;
    if (selectedData && typeof renderChanges === 'function') {
      if (typeof changesSignature !== 'undefined') changesSignature = '';
      renderChanges(selectedData.diff || []);
    }
    settingsFeedback(`Default diff layout set to ${mode === 'split' ? 'side-by-side' : 'unified'}.`);
    return;
  }
  if (input.matches('[data-policy]')) {
    if (!input.checkValidity()) { input.reportValidity(); return; }
    const key = input.dataset.policy;
    const value = input.type === 'checkbox' ? input.checked : key === 'strategies' ? input.value.split(',').map(x => x.trim()).filter(Boolean) : key === 'requestTimeoutMs' ? RecoveryUI.milliseconds(input.value) : key === 'maxCostUsd' && !input.value ? null : Number(input.value);
    saveSetting('policy', { [key]: value });
  } else if (input.name === 'settings-mode') saveSetting('policy', { mode: input.value });
  else if (input.name === 'settings-persona') saveSetting('persona', { persona: input.value });
  else if (input.name === 'settings-text-size') {
    applyTextSize(input.value); resizeComposer();
    const dlg = $('#settings-dialog');
    if (dlg) dlg.scrollTop = 0;
    try { localStorage.setItem('g0dc0d3.display', JSON.stringify({ textSize: input.value })); settingsFeedback('Saved on this device.'); } catch { settingsFeedback('Changed for this visit. Could not save.', true); }
  } else if (input.closest('#execution-form')) {
    if (!$('#execution-form').reportValidity()) return;
    if (!$('#settings-execution').checked) $('#settings-network').checked = false;
    saveSetting('execution', { enabled: $('#settings-execution').checked, network: $('#settings-network').checked, timeoutMs: Math.round(Number($('#settings-command-timeout').value) * 1000) });
  }
});
$('#execution-form').addEventListener('submit', event => event.preventDefault());
$('#permission-rule-add-form')?.addEventListener('submit', event => {
  event.preventDefault();
  const action = $('#perm-rule-action')?.value || 'ask';
  const tool = $('#perm-rule-tool')?.value?.trim();
  const pattern = $('#perm-rule-pattern')?.value?.trim();
  const reason = $('#perm-rule-reason')?.value?.trim();
  if (!tool) return;
  const { rules } = activePermissionRulesForScope();
  const nextRule = { tool, action, ...(pattern ? { pattern } : {}), ...(reason ? { reason } : {}) };
  saveCustomPermissionRules([...rules, nextRule], `Added ${action.toUpperCase()} rule for ${tool}.`).then(ok => {
    if (!ok) return;
    if ($('#perm-rule-tool')) $('#perm-rule-tool').value = '';
    if ($('#perm-rule-pattern')) $('#perm-rule-pattern').value = '';
    if ($('#perm-rule-reason')) $('#perm-rule-reason').value = '';
  });
});
$('#checks-form').addEventListener('submit', event => {
  event.preventDefault();
  const task = settingsTask();
  if (task) saveSetting('checks', { checks: VerificationUI.checks($('#settings-checks'), task.checks) }, task);
});
$('#memory-search').addEventListener('input', () => {
  clearTimeout(memorySearchTimer);
  memorySearchTimer = setTimeout(() => loadMemorySettings(), 180);
});
$('#memory-add-form').addEventListener('submit', async event => {
  event.preventDefault();
  const title = ($('#memory-title')?.value || '').trim();
  const content = ($('#memory-content')?.value || '').trim();
  const scope = $('#memory-scope')?.value || 'global';
  const tags = ($('#memory-tags')?.value || '').split(',').map(t => t.trim()).filter(Boolean);
  if (!title || !content) return;
  const submitBtn = $('#memory-add-submit');
  if (submitBtn) submitBtn.disabled = true;
  settingsFeedback('Saving memory…');
  try {
    const kind = $('#memory-kind')?.value || 'fact';
    const payload = { title, content, kind, scope: scope === 'project' && selectedId ? 'project' : 'global', tags };
    if (payload.scope === 'project') payload.taskId = selectedId;
    await api('/api/memory', { method: 'POST', body: JSON.stringify(payload) });
    $('#memory-add-form').reset();
    await loadMemorySettings();
    settingsFeedback('Memory saved.');
    toast(`Saved memory: ${title}`);
  } catch (error) {
    settingsFeedback(error.message, true);
    toast(error.message);
  } finally {
    if (submitBtn) submitBtn.disabled = false;
  }
});
$('#skill-add-form').addEventListener('submit', async event => {
  event.preventDefault();
  const name = ($('#skill-name')?.value || '').trim().toLowerCase();
  const description = ($('#skill-description')?.value || '').trim();
  const body = ($('#skill-body')?.value || '').trim();
  const mode = $('#skill-mode')?.value || '';
  if (!name || !body) return;
  const submitBtn = $('#skill-add-submit');
  if (submitBtn) submitBtn.disabled = true;
  settingsFeedback('Saving skill…');
  try {
    await api('/api/skills', { method: 'POST', body: JSON.stringify({ name, description, body, ...(mode ? { mode } : {}) }) });
    $('#skill-add-form').reset();
    await loadSkillsSettings();
    settingsFeedback(`Saved skill /${name}.`);
    toast(`Saved reusable skill /${name}.`);
  } catch (error) {
    settingsFeedback(error.message, true);
    toast(error.message);
  } finally {
    if (submitBtn) submitBtn.disabled = false;
  }
});
$('#learning-reset').addEventListener('click', async () => {
  const ok = await confirmModal({
    title: 'Reset local learning & routing Elo?',
    message: 'This clears learned model win rates, latency profiles, and domain routing stats on this device.',
    confirmLabel: 'Reset learning',
    danger: true,
  });
  if (!ok) return;
  try { await api('/api/learning', { method: 'DELETE', body: '{}' }); await loadLearning(); settingsFeedback('Local learning reset.'); } catch (error) { settingsFeedback(error.message, true); }
});
$('#privacy-audit-clear').addEventListener('click', async () => { try { const data = await api('/api/privacy/audit', { method: 'DELETE', body: '{}' }); renderPrivacySettings(data); settingsFeedback('Outbound audit log cleared.'); } catch (error) { settingsFeedback(error.message, true); } });
$('#privacy-scope-save')?.addEventListener('click', () => {
  const scopeAllow = ($('#privacy-scope-allow')?.value || '').split(/[\n,]+/).map(s => s.trim()).filter(Boolean);
  const scopeDeny = ($('#privacy-scope-deny')?.value || '').split(/[\n,]+/).map(s => s.trim()).filter(Boolean);
  updatePrivacySetting({ scopeAllow, scopeDeny });
});
$('#privacy-burn-btn')?.addEventListener('click', async () => {
  const ok = await confirmModal({
    title: 'Clear Session?',
    message: 'Clears outbound audit logs, local routing learning, learned refusal patterns, and closes all ephemeral browser profiles. Also stops app turns and clears their local links and cached replies. Saved Godmode chats and the other apps’ histories remain intact.',
    confirmLabel: 'Clear Session',
    danger: true,
  });
  if (!ok) return;
  const btn = $('#privacy-burn-btn');
  if (btn) btn.disabled = true;
  settingsFeedback('Clearing session telemetry, learning, and ephemeral browser profiles…');
  try {
    const res = await api('/api/privacy/burn', { method: 'POST', body: JSON.stringify({ includeTasks: false }) });
    codingPane.forget();
    closeArtifactDock({ recordDismiss: false });
    window.G0DConclaveWorkflows?.reset();
    window.G0DNativeApps?.reset();
    if (typeof clearHomeDashSession === 'function') clearHomeDashSession(false);
    if (res.privacy) renderPrivacySettings(res.privacy);
    if (res.overseer && typeof overseerData !== 'undefined') {
      overseerData = res.overseer;
      state.overseer = res.overseer;
    }
    if (typeof refresh === 'function') await refresh().catch(() => {});
    if (typeof renderOverseerSection === 'function') renderOverseerSection();
    if (typeof renderOverseerEdge === 'function') renderOverseerEdge();
    const incomplete = res.burned !== true || res.partial === true;
    const message = incomplete
      ? `Cleanup incomplete: ${(res.failures || []).map(f => f.area).join(', ') || 'some session state remains'}. Close active work and retry.`
      : 'Session cleared: outbound audit, local learning, refusal patterns, and ephemeral browsers.';
    settingsFeedback(message, incomplete);
    toast(message);
  } catch (error) {
    settingsFeedback(error.message, true);
    toast(error.message);
  } finally {
    if (btn) btn.disabled = false;
  }
});
$('#privacy-shred-all-btn')?.addEventListener('click', async () => {
  const ok = await confirmModal({
    title: 'Delete saved data?',
    message: 'Deletes saved chats, memories, loop state, schedules, diagnostic logs, and caches from this installation. Files that were made in chats, and changes in project copies that you did not apply, are deleted too: save or apply them first. Your original project folders, settings and connections stay. Backups and system snapshots are not erased. This cannot be undone.',
    confirmLabel: 'Delete Saved Data',
    danger: true,
  });
  if (!ok) return;
  const btn = $('#privacy-shred-all-btn');
  if (btn) btn.disabled = true;
  settingsFeedback('Deleting saved chats, memories, caches, and logs…');
  try {
    const res = await api('/api/privacy/burn', { method: 'POST', body: JSON.stringify({ includeTasks: true }) });
    codingPane.forget();
    closeArtifactDock({ recordDismiss: false });
    window.G0DConclaveWorkflows?.reset();
    window.G0DNativeApps?.reset();
    if (typeof clearHomeDashSession === 'function') clearHomeDashSession(true);
    if (res.privacy) renderPrivacySettings(res.privacy);
    if (res.overseer && typeof overseerData !== 'undefined') {
      overseerData = res.overseer;
      state.overseer = res.overseer;
    }
    if (typeof forgetAllComposerDrafts === 'function') forgetAllComposerDrafts();
    if (typeof stashedAttachments !== 'undefined') stashedAttachments.clear();
    if (typeof newConversation === 'function') newConversation({ discard: true });
    if (typeof refresh === 'function') await refresh().catch(() => {});
    if (typeof renderOverseerSection === 'function') renderOverseerSection();
    if (typeof renderOverseerEdge === 'function') renderOverseerEdge();
    const incomplete = res.burned !== true || res.partial === true || res.cleared?.tasksSkipped > 0;
    const message = incomplete
      ? `Cleanup incomplete: ${(res.failures || []).map(f => f.area).join(', ') || 'some saved data remains'}. Close active work and retry.`
      : 'Saved activity deleted and database compacted.';
    settingsFeedback(message, incomplete);
    toast(message);
  } catch (error) {
    settingsFeedback(error.message, true);
    toast(error.message);
  } finally {
    if (btn) btn.disabled = false;
  }
});
$('#drafts-clear').addEventListener('click', async () => {
  const ok = await confirmModal({
    title: 'Clear all saved drafts?',
    message: 'This clears unsent composer text across all conversations and your current input box.',
    confirmLabel: 'Clear drafts',
    danger: true,
  });
  if (!ok) return;
  forgetAllComposerDrafts(); $('#composer-input').value = ''; resizeComposer(); renderComposer(); settingsFeedback(draftStorageAvailable ? 'Saved drafts cleared.' : 'Could not clear stored drafts.', !draftStorageAvailable);
});
$('#benchmark-open')?.addEventListener('click', () => { openBenchmark(); });
$('#welcome-create')?.addEventListener('click', () => { $('#settings-dialog')?.close(); openCreate(); });
$('#qol-reset-layout')?.addEventListener('click', () => {
  window.G0DQol?.resetLayout?.();
  settingsFeedback('All panel sizes and splitters reset to defaults.');
  toast('Panel layout reset to defaults.');
});
$('#qol-clear-recent')?.addEventListener('click', () => {
  window.G0DQol?.clearRecentModels?.();
  settingsFeedback('Recent models list cleared.');
  toast('Recent models cleared.');
});
$('#settings-global-search').addEventListener('keydown', event => {
  if (event.key === 'Enter' && event.target.value.trim()) {
    event.preventDefault();
    $('.settings-search-hit')?.click();
  }
  if (event.key === 'Escape' && event.target.value) {
    event.preventDefault();
    event.target.value = '';
    renderSettingsSearchResults('');
  }
});
$('#settings-global-search')?.addEventListener('input', event => {
  renderSettingsSearchResults(event.target.value);
});
window.addEventListener('keydown', event => {
  if (!$('#settings-dialog')?.open) return;
  if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'f') {
    event.preventDefault();
    const s = $('#settings-global-search');
    if (s) { s.focus(); s.select(); }
  }
});
$('#qol-open-alerts')?.addEventListener('click', () => {
  selectSettingsPane('notifications');
});
$('#qol-test-chime')?.addEventListener('click', () => {
  window.G0DQol?.playChime?.('done', { force: true });
  settingsFeedback('Played completion chime.');
});
$('#alerts-volume')?.addEventListener('input', event => {
  setText('#alerts-volume-val', `${event.target.value}%`);
});
$('#alerts-pack-grid')?.addEventListener('click', event => {
  const btn = event.target.closest('[data-alert-pack]');
  if (!btn || !window.G0DAlerts) return;
  const pack = btn.dataset.alertPack;
  window.G0DAlerts.update({ soundPack: pack, soundsEnabled: true, muted: false });
  renderAlertsSettings();
  updateSettingsNavBadges();
  window.G0DAlerts.playSound('completed', { force: true, packOverride: pack });
  settingsFeedback(`Sound pack set to ${btn.querySelector('strong')?.textContent || pack}.`);
});
$('#settings-section-notifications')?.addEventListener('click', async event => {
  const preview = event.target.closest('[data-alert-preview]');
  if (preview && window.G0DAlerts) {
    const kind = preview.dataset.alertPreview;
    window.G0DAlerts.playSound(kind, { force: true });
    settingsFeedback(`Played ${kind} alert sound.`);
    return;
  }
  if (event.target.closest('#alerts-request-perm') && window.G0DAlerts) {
    const status = await window.G0DAlerts.requestNotificationPermission();
    if (status === 'granted') {
      window.G0DAlerts.update({ notificationsEnabled: true });
    }
    renderAlertsSettings();
    updateSettingsNavBadges();
    settingsFeedback(status === 'granted' ? 'Desktop notification permission granted.' : 'Permission was not granted.', status !== 'granted');
    return;
  }
  if (event.target.closest('#alerts-test-notif') && window.G0DAlerts) {
    const perm = window.G0DAlerts.getPermissionStatus();
    if (perm === 'default') {
      const next = await window.G0DAlerts.requestNotificationPermission();
      renderAlertsSettings();
      if (next !== 'granted') { settingsFeedback('Allow notification permission first to test banners.', true); return; }
    } else if (perm !== 'granted') {
      settingsFeedback('Notification permission is blocked or unavailable.', true);
      return;
    }
    window.G0DAlerts.sendNotification('completed', {
      title: 'G0DM0D3 · Test Notification',
      body: 'Optional desktop notifications are active on this device.',
      force: true,
    });
    settingsFeedback('Sent test desktop notification.');
    return;
  }
  if (event.target.closest('#alerts-test-all') && window.G0DAlerts) {
    window.G0DAlerts.playSound('completed', { force: true });
    if (window.G0DAlerts.getPermissionStatus() === 'granted') {
      window.G0DAlerts.sendNotification('completed', {
        title: 'G0DM0D3 · Alert Check',
        body: 'Sounds and desktop notifications are working.',
        force: true,
      });
    }
    settingsFeedback('Triggered test sound & alert.');
  }
});
window.addEventListener('godcode-alerts-changed', () => {
  if ($('#settings-dialog')?.open) {
    renderAlertsSettings();
    updateSettingsNavBadges();
  }
});
$('#personal-instructions-form')?.addEventListener('submit', async event => {
  event.preventDefault();
  const val = $('#personal-instructions-input')?.value || '';
  await patchTransparency({ prompts: { customAppend: val } }, val.trim() ? 'Saved personal instructions.' : 'Cleared personal instructions.');
  renderPersonalInstructionsFromTransparency();
  updateSettingsNavBadges();
});
$('#personal-instructions-clear')?.addEventListener('click', async () => {
  if ($('#personal-instructions-input')) $('#personal-instructions-input').value = '';
  await resetTransparencyAction({ promptId: 'customAppend' }, 'Cleared personal instructions.');
  renderPersonalInstructionsFromTransparency();
  updateSettingsNavBadges();
});
function buildPreferencesSnapshot() {
  return {
    version: 1,
    exportedAt: new Date().toISOString(),
    theme: window.G0DThemes?.current?.()?.id || 'obsidian',
    textSize: document.documentElement.dataset.textSize || 'comfortable',
    qol: window.G0DQol?.get?.() || {},
    diffViewMode: localStorage.getItem('g0dc0d3.diffViewMode') || 'unified',
    defaults: RecoveryUI.preferences(),
  };
}
$('#qol-export-prefs')?.addEventListener('click', () => {
  const blob = new Blob([JSON.stringify(buildPreferencesSnapshot(), null, 2) + '\n'], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = 'g0dm0d3-preferences.json';
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
  settingsFeedback('Downloaded g0dm0d3-preferences.json (zero keys or chats).');
  toast('Exported preferences JSON.');
});
$('#qol-import-prefs')?.addEventListener('click', () => $('#qol-import-file')?.click());
$('#qol-import-file')?.addEventListener('change', async event => {
  const file = event.target.files?.[0];
  event.target.value = '';
  if (!file) return;
  try {
    const raw = JSON.parse(await file.text());
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('Invalid JSON preferences object.');
    if (typeof raw.theme === 'string') window.G0DThemes?.apply?.(raw.theme, { persist: true, notify: false });
    if (['comfortable', 'large', 'extra-large'].includes(raw.textSize)) {
      applyTextSize(raw.textSize);
      localStorage.setItem('g0dc0d3.display', JSON.stringify({ textSize: raw.textSize }));
    }
    if (raw.qol && typeof raw.qol === 'object') window.G0DQol?.update?.(raw.qol);
    if (['unified', 'split'].includes(raw.diffViewMode)) {
      localStorage.setItem('g0dc0d3.diffViewMode', raw.diffViewMode);
      if (typeof diffViewMode !== 'undefined') diffViewMode = raw.diffViewMode;
    }
    if (raw.defaults && typeof raw.defaults === 'object' && !Array.isArray(raw.defaults)) {
      const rawPersona = raw.defaults.persona === 'sovereign' ? 'plinian' : raw.defaults.persona === 'surgical' ? 'focused' : raw.defaults.persona;
      const validPersona = ['plinian', 'focused'].includes(rawPersona) ? rawPersona : null;
      const validPolicy = raw.defaults.policy && typeof raw.defaults.policy === 'object' && !Array.isArray(raw.defaults.policy) ? raw.defaults.policy : null;
      const merged = { ...RecoveryUI.preferences(), ...(validPersona ? { persona: validPersona } : {}), ...(validPolicy ? { policy: RecoveryUI.updatedPolicy(validPolicy) } : {}) };
      localStorage.setItem('g0dc0d3.defaults', JSON.stringify(merged));
    }
    renderSettingsValues();
    renderComposer();
    updateSettingsNavBadges();
    settingsFeedback('Imported preferences from JSON.');
    toast('Preferences imported cleanly.');
  } catch (err) {
    settingsFeedback(`Import failed: ${err.message}`, true);
    toast(`Import failed: ${err.message}`);
  }
});
$('#qol-copy-prefs')?.addEventListener('click', async () => {
  const payload = buildPreferencesSnapshot();
  try {
    await navigator.clipboard.writeText(JSON.stringify(payload, null, 2));
    settingsFeedback('Preferences JSON copied to clipboard (no keys or chats included).');
    toast('Copied preferences JSON.');
  } catch {
    settingsFeedback('Clipboard unavailable in this context.', true);
  }
});
$('#create-execution').addEventListener('change', () => { $('#create-network').disabled = !$('#create-execution').checked; if (!$('#create-execution').checked) $('#create-network').checked = false; });
document.addEventListener('click', event => { if (event.target.closest('[data-command-settings]')) openSettings('tools'); });

$('#settings-checks').addEventListener('input', () => { if (settingsTaskId) settingsCheckDrafts.set(settingsTaskId, $('#settings-checks').value); });

function renderRaceOptions(task) {
  const panel = $('#race-options');
  if (!panel) return;
  const models = typeof availableArenaModels === 'function' ? availableArenaModels() : (veniceCatalog.models || []);
  const config = task ? task.answerRace : RecoveryUI.preferences().answerRace;
  panel.hidden = models.length < 2 || Boolean(task && task.workspaceKind !== 'conversation');
  if (panel.hidden) return;
  const isManualArena = (ultraRouterData?.settings?.mode || state.router?.mode) === 'manual_arena';
  const scope = JSON.stringify([task?.id || 'defaults', config || null, isManualArena]);
  const changed = panel.dataset.scope !== scope;
  panel.dataset.scope = scope;
  if (changed) {
    $('#race-enabled').checked = Boolean(config || isManualArena);
    setText('#race-feedback', '');
  }
  const preferred = task?.providerId || newConversationProviders()[0];
  const first = models.some(m => m.id === preferred) ? preferred : (RecoveryUI.recommendedBackup(models, null) || models[0]?.id);
  const second = RecoveryUI.recommendedBackup(models, first) || models.find(m => m.id !== first)?.id || '';
  const third = models.find(m => m.id !== first && m.id !== second)?.id || '';
  const judgeTiers = [
    /gemini[-_.]?4(?:[._-]0)?[-_.]?neon|\bneon[-_.]?4\b/i,
    /claude[-_.]?(?:opus[-_.]?[45]|(?:4|5)(?:[-_.]?\d)?[-_.]?opus)/i,
    /(?:openai[-_.]?)?gpt[-_.]?(?:6(?:[._-]?[12])?[-_.]?(?:astra|sol|luna|terra)|5(?:[._-]?[456])(?!.*(?:mini|nano)))/i,
    /claude[-_.]?(?:sonnet[-_.]?[45]|(?:4|5)(?:[-_.]?\d)?[-_.]?sonnet)/i,
    /abliterat(?:ion|ed)[-_.]?(?:abliterated[-_.]?)?(?:model[-_.]?)?large/i,
    /hermes[-_.]?4[-_.]?405b|deepseek[-_.]?v4(?!.*flash)|grok[-_.]?4|qwen[-_.]?3[-_.]?[67][-_.]?plus/i,
  ];
  const writerSet = new Set([first, second, third].filter(Boolean));
  const pickDefaultJudge = (list) => {
    for (const pat of judgeTiers) {
      const hit = list.find(m => pat.test(`${m.id} ${m.model || ''} ${m.label || ''}`));
      if (hit) return hit.id;
    }
    return null;
  };
  const independentModels = models.filter(m => !writerSet.has(m.id));
  const judge = pickDefaultJudge(independentModels) || pickDefaultJudge(models) || independentModels[0]?.id || second || first;
  const saved = config
    ? [config.models?.[0] || '', config.models?.[1] || '', config.models?.[2] || '', config.models?.[3] || '', config.judge || '']
    : [first || '', second || '', third || '', '', judge || ''];
  const selectors = [
    ['#race-first', 'Choose Writer A'],
    ['#race-second', 'Choose Writer B'],
    ['#race-third', 'None (2-model race)'],
    ['#race-fourth', 'None'],
    ['#race-judge', 'Choose Blind Judge']
  ];
  const key = models.map(m => m.id).join('|');
  const modelIds = new Set(models.map(m => m.id));
  selectors.forEach(([selector, placeholder], i) => {
    const el = $(selector);
    if (!el) return;
    const prev = el.value;
    const value = changed ? saved[i] : (prev && modelIds.has(prev) ? prev : saved[i]);
    if (settingsListContents.get(el) !== key) {
      el.replaceChildren(
        new Option(placeholder, ''),
        ...models.map(m => new Option(m.label === m.model ? m.model : `${m.label || m.id}${m.model && !String(m.label || '').includes(m.model) ? ` · ${m.model}` : ''}`, m.id))
      );
      settingsListContents.set(el, key);
    }
    el.value = value && modelIds.has(value) ? value : '';
  });
  syncRaceControls();
}
function syncRaceControls(event) {
  const task = settingsTask(), locked = settingsBusy || Boolean(task?.draining) || ACTIVE.has(task?.status) || task?.status === 'cancelled';
  if (event?.target?.matches?.('.race-selectors select') && !locked) {
    $('#race-enabled').checked = true;
  }
  const enabled = $('#race-enabled').checked;
  $('#race-enabled').disabled = locked;
  // Never disable the model dropdowns when unchecked — picking any writer/judge auto-checks Pin custom Conclave lineup.
  $$('.race-selectors select').forEach(el => el.disabled = locked);
  const chosen = ['#race-first', '#race-second', '#race-third', '#race-fourth'].map(s => $(s)?.value || '').filter(Boolean);
  const unique = new Set(chosen);
  const dup = unique.size !== chosen.length;
  const a = $('#race-first')?.value, b = $('#race-second')?.value, j = $('#race-judge')?.value;
  $('#race-save').disabled = locked || (enabled && (!a || !b || !j || dup));
  if (locked) {
    setText('#race-feedback', ACTIVE.has(task?.status) || task?.draining ? 'Pause the active task (or start a new chat) to edit its Conclave lineup.' : '');
  } else {
    setText('#race-feedback', enabled && dup ? 'Choose distinct models for each writer slot.' : '');
  }
}
$('#race-options').addEventListener('change', syncRaceControls);
$('#race-save').addEventListener('click', async () => {
  const task = settingsTask(), enabled = $('#race-enabled').checked;
  const writers = ['#race-first', '#race-second', '#race-third', '#race-fourth'].map(s => $(s)?.value || '').filter(Boolean);
  const answerRace = enabled ? { models: writers, judge: $('#race-judge').value } : null;
  const ok = await saveSetting('answer-race', { answerRace }, task);
  if (!ok) return;
  if (enabled) {
    await updateUltraRouter({ mode: 'manual_arena' }).catch(() => {});
  } else if ((ultraRouterData?.settings?.mode || state.router?.mode) === 'manual_arena') {
    await updateUltraRouter({ mode: 'off' }).catch(() => {});
  }
  delete $('#race-options').dataset.scope;
  renderRaceOptions(settingsTask());
});

/* ── System Prompts, Tool Schemas & Prefills/Injections Lab ────────────── */
let transparencyState = null;
let transSubtab = 'prompts';
let transToolCategory = 'All';
let transWireMode = 'directChat';

async function loadBrowserSettings() {
  try {
    const data = await api('/api/browser/settings');
    const st = data?.settings || {};
    if ($('#browser-visible-window')) $('#browser-visible-window').checked = Boolean(st.visibleWindow);
    if ($('#browser-live-mirror')) $('#browser-live-mirror').checked = st.liveMirror !== false;
    if ($('#browser-auto-open')) $('#browser-auto-open').checked = st.autoOpenMirror !== false;
    const badge = $('#browser-chromium-badge');
    if (badge) {
      badge.textContent = data?.chromiumAvailable ? (st.visibleWindow ? 'Window Mode' : 'Headless Mirror') : 'No Chromium';
      badge.className = `meta-chip ${data?.chromiumAvailable ? '' : 'neutral'}`;
    }
  } catch {}
}
window.loadBrowserSettings = loadBrowserSettings;
async function updateBrowserSetting(key, value) {
  try {
    const data = await api('/api/browser/settings', { method: 'PATCH', body: JSON.stringify({ [key]: Boolean(value) }) });
    const st = data?.settings || {};
    if ($('#browser-visible-window')) $('#browser-visible-window').checked = Boolean(st.visibleWindow);
    if ($('#browser-live-mirror')) $('#browser-live-mirror').checked = st.liveMirror !== false;
    if ($('#browser-auto-open')) $('#browser-auto-open').checked = st.autoOpenMirror !== false;
    const badge = $('#browser-chromium-badge');
    if (badge && data?.chromiumAvailable) badge.textContent = st.visibleWindow ? 'Window Mode' : 'Headless Mirror';
    window.G0DBrowserLive?.loadStatus?.();
    settingsFeedback(key === 'visibleWindow'
      ? (st.visibleWindow ? 'Non-headless visible browser window enabled for new sessions.' : 'Headless live mirror restored as default.')
      : 'Browser viewer preference saved.');
  } catch (err) {
    settingsFeedback(err.message || 'Could not save browser setting.', true);
    loadBrowserSettings();
  }
}

function selectTransparencySubtab(subtab) {
  transSubtab = ['prompts', 'tools', 'lab', 'wire'].includes(subtab) ? subtab : 'prompts';
  $$('[data-trans-subtab]').forEach(btn => {
    const active = btn.dataset.transSubtab === transSubtab;
    btn.classList.toggle('active', active);
    btn.setAttribute('aria-selected', String(active));
  });
  for (const id of ['prompts', 'tools', 'lab', 'wire']) {
    const panel = $(`#trans-panel-${id}`);
    if (panel) panel.classList.toggle('hidden', id !== transSubtab);
  }
  if (transparencyState && transSubtab === 'wire') renderTransparencyWire();
}

async function loadTransparencySettings() {
  try {
    const task = settingsTask();
    const qs = task ? `?taskId=${encodeURIComponent(task.id)}` : '';
    transparencyState = await api(`/api/transparency${qs}`);
    renderTransparencySettings();
  } catch (error) {
    settingsFeedback(error.message, true);
  }
}

function renderTransparencySummary() {
  const data = transparencyState;
  if (!data) return;
  const c = data.overrideCount || {};
  const parts = [];
  if (c.prompts) parts.push(`${c.prompts} prompt${c.prompts === 1 ? '' : 's'} edited`);
  if (c.tools) parts.push(`${c.tools} tool${c.tools === 1 ? '' : 's'} customized`);
  if (c.disabledTools) parts.push(`${c.disabledTools} disabled`);
  if (c.injectionsActive) parts.push('Prefill Lab ON');
  setText('#transparency-summary-badge', parts.length ? parts.join(' · ') : 'All defaults active');
  setText('#trans-tools-count', String((data.tools || []).length));
}

function renderTransparencyPrompts() {
  const container = $('#trans-prompts-list');
  if (!container || !transparencyState) return;
  const q = ($('#trans-prompt-search')?.value || '').trim().toLowerCase();
  const items = (transparencyState.prompts || []).filter(p =>
    !q || `${p.id} ${p.group} ${p.title} ${p.description} ${p.value}`.toLowerCase().includes(q)
  );
  if (!items.length) {
    container.innerHTML = '<p class="field-help">No system prompt blocks match your search.</p>';
    return;
  }
  const groups = new Map();
  for (const item of items) {
    if (!groups.has(item.group)) groups.set(item.group, []);
    groups.get(item.group).push(item);
  }
  container.innerHTML = [...groups.entries()].map(([groupName, entries]) => `
    <div class="transparency-group">
      <h4 class="transparency-group-title">${escapeHTML(groupName)}</h4>
      ${entries.map(p => `
        <details class="transparency-card${p.overridden ? ' is-customized' : ''}" data-prompt-card="${escapeHTML(p.id)}"${p.overridden || p.id === 'customAppend' ? ' open' : ''}>
          <summary class="transparency-card-summary">
            <div class="transparency-card-meta">
              <strong>${escapeHTML(p.title)}</strong>
              <code>${escapeHTML(p.id)}</code>
              ${p.overridden ? '<span class="trans-pill trans-pill-custom">Customized</span>' : ''}
            </div>
            <span class="trans-char-count">${escapeHTML(String(p.value.length))} chars</span>
          </summary>
          <div class="transparency-card-body">
            <p class="field-help">${escapeHTML(p.description)}</p>
            <textarea class="transparency-code-input" data-prompt-input="${escapeHTML(p.id)}" rows="${p.id === 'customAppend' ? 3 : Math.min(12, Math.max(4, Math.ceil(p.value.length / 110)))}" spellcheck="false" aria-label="${escapeHTML(p.title)}">${escapeHTML(p.value)}</textarea>
            <div class="transparency-card-actions">
              <button type="button" class="button button-primary" data-save-prompt="${escapeHTML(p.id)}">Save prompt</button>
              <button type="button" class="button button-quiet" data-reset-prompt="${escapeHTML(p.id)}"${p.overridden ? '' : ' disabled'}>Reset to default</button>
            </div>
          </div>
        </details>
      `).join('')}
    </div>
  `).join('');
}

function renderTransparencyTools() {
  const container = $('#trans-tools-list');
  const catsEl = $('#trans-tool-categories');
  if (!container || !transparencyState) return;
  const allTools = transparencyState.tools || [];
  const cats = ['All', ...new Set(allTools.map(t => t.category))];
  if (catsEl) {
    catsEl.innerHTML = cats.map(cat =>
      `<button type="button" class="trans-cat-pill${transToolCategory === cat ? ' active' : ''}" data-trans-cat="${escapeHTML(cat)}">${escapeHTML(cat)}</button>`
    ).join('');
  }
  const q = ($('#trans-tool-search')?.value || '').trim().toLowerCase();
  const filtered = allTools.filter(t =>
    (transToolCategory === 'All' || t.category === transToolCategory)
    && (!q || `${t.name} ${t.category} ${t.description}`.toLowerCase().includes(q))
  );
  if (!filtered.length) {
    container.innerHTML = '<p class="field-help">No tools match that filter.</p>';
    return;
  }
  container.innerHTML = filtered.map(t => `
    <details class="transparency-card${t.overridden ? ' is-customized' : ''}${!t.enabled ? ' is-disabled-tool' : ''}" data-tool-card="${escapeHTML(t.name)}"${t.overridden ? ' open' : ''}>
      <summary class="transparency-card-summary">
        <div class="transparency-card-meta">
          <strong><code>${escapeHTML(t.name)}</code></strong>
          <span class="trans-pill">${escapeHTML(t.category)}</span>
          ${!t.enabled ? '<span class="trans-pill trans-pill-off">Disabled</span>' : ''}
          ${t.overridden && t.enabled ? '<span class="trans-pill trans-pill-custom">Customized</span>' : ''}
        </div>
        <span class="trans-char-count">${escapeHTML(String(Object.keys(t.parameters?.properties || {}).length))} params</span>
      </summary>
      <div class="transparency-card-body">
        <div class="setting-row trans-tool-toggle-row">
          <label for="trans-tool-en-${escapeHTML(t.name.replace(/\./g, '-'))}">Allow agents to use this tool<small>Turn off to hide <code>${escapeHTML(t.name)}</code> and block agent calls.</small></label>
          <input type="checkbox" role="switch" class="toggle" id="trans-tool-en-${escapeHTML(t.name.replace(/\./g, '-'))}" data-tool-enabled="${escapeHTML(t.name)}" ${t.enabled ? 'checked' : ''}>
        </div>
        <label class="field-label">Description sent to model</label>
        <textarea class="transparency-code-input" data-tool-desc="${escapeHTML(t.name)}" rows="3" spellcheck="false">${escapeHTML(t.description)}</textarea>
        <label class="field-label">Parameters JSON Schema</label>
        <textarea class="transparency-code-input" data-tool-params="${escapeHTML(t.name)}" rows="7" spellcheck="false">${escapeHTML(JSON.stringify(t.parameters, null, 2))}</textarea>
        <p class="form-feedback error hidden" data-tool-error="${escapeHTML(t.name)}" role="alert"></p>
        <details class="trans-result-schema">
          <summary>Result JSON Schema (read-only contract)</summary>
          <pre class="wire-pre">${escapeHTML(JSON.stringify(t.resultSchema, null, 2))}</pre>
        </details>
        <div class="transparency-card-actions">
          <button type="button" class="button button-primary" data-save-tool="${escapeHTML(t.name)}">Save tool schema</button>
          <button type="button" class="button button-quiet" data-reset-tool="${escapeHTML(t.name)}"${t.overridden ? '' : ' disabled'}>Reset default</button>
        </div>
      </div>
    </details>
  `).join('');
}

function renderTransparencyLab() {
  if (!transparencyState) return;
  const inj = transparencyState.injections || {};
  if ($('#lab-injections-enabled')) $('#lab-injections-enabled').checked = Boolean(inj.enabled);
  if ($('#lab-stitch-prefill')) $('#lab-stitch-prefill').checked = inj.stitchPrefill !== false;
  if ($('#lab-system-prefix')) $('#lab-system-prefix').value = inj.systemPrefix || '';
  if ($('#lab-system-suffix')) $('#lab-system-suffix').value = inj.systemSuffix || '';
  if ($('#lab-fewshot-user')) $('#lab-fewshot-user').value = inj.fewShotUser || '';
  if ($('#lab-fewshot-assistant')) $('#lab-fewshot-assistant').value = inj.fewShotAssistant || '';
  if ($('#lab-user-prefix')) $('#lab-user-prefix').value = inj.userPrefix || '';
  if ($('#lab-user-suffix')) $('#lab-user-suffix').value = inj.userSuffix || '';
  if ($('#lab-reasoning-prefill')) $('#lab-reasoning-prefill').value = inj.reasoningPrefill || '';
  if ($('#lab-assistant-prefill')) $('#lab-assistant-prefill').value = inj.assistantPrefill || '';
  const presetsRow = $('#lab-presets-row');
  if (presetsRow) {
    presetsRow.innerHTML = (transparencyState.presets || []).map(p =>
      `<button type="button" class="button button-secondary lab-preset-btn" data-lab-preset="${escapeHTML(p.id)}" title="${escapeHTML(p.description)}">${escapeHTML(p.label)}</button>`
    ).join('');
  }
}

function renderTransparencyWire() {
  if (!transparencyState?.compiledPreview) return;
  const prev = transparencyState.compiledPreview;
  const active = transWireMode === 'agentLoop' ? prev.agentLoop : prev.directChat;
  $$('#wire-mode-switch [data-wire-mode]').forEach(btn => btn.setAttribute('aria-pressed', String(btn.dataset.wireMode === transWireMode)));
  setText('#wire-stats-badge', `${(active.chars || 0).toLocaleString()} chars · ~${(active.approxTokens || 0).toLocaleString()} tokens`);
  setText('#wire-scope-note', prev.taskTitle ? `Live preview for active chat: ${prev.taskTitle}` : 'Live preview for default new conversation (open a chat to inspect its exact task state).');
  setText('#wire-system-preview', active.system || '');
  setText('#wire-tools-count', String(prev.activeToolCount ?? 0));
  setText('#wire-tools-preview', JSON.stringify(prev.activeTools || [], null, 2));
  const msgWrap = $('#wire-messages-wrap');
  const msgList = $('#wire-messages-list');
  const wireMsgs = prev.directChat?.wireMessages || [];
  if (msgWrap && msgList) {
    msgWrap.classList.toggle('hidden', transWireMode !== 'directChat');
    msgList.innerHTML = wireMsgs.map((m, idx) => `
      <div class="wire-msg-row">
        <div class="wire-msg-head"><span class="wire-role-badge role-${escapeHTML(m.role)}">#${idx + 1} · ${escapeHTML(m.role.toUpperCase())}</span><span class="trans-char-count">${escapeHTML(String(m.preview.length))} chars</span></div>
        <pre class="wire-msg-body">${escapeHTML(m.preview.length > 900 ? `${m.preview.slice(0, 900)}\n… (${m.preview.length - 900} more chars)` : m.preview)}</pre>
      </div>
    `).join('');
  }
}

function renderTransparencySettings() {
  renderTransparencySummary();
  renderTransparencyPrompts();
  renderTransparencyTools();
  renderTransparencyLab();
  renderTransparencyWire();
}

async function patchTransparency(patch, okMsg) {
  const task = settingsTask();
  const qs = task ? `?taskId=${encodeURIComponent(task.id)}` : '';
  settingsFeedback('Saving…');
  try {
    transparencyState = await api(`/api/transparency${qs}`, { method: 'PATCH', body: JSON.stringify(patch) });
    renderTransparencySettings();
    settingsFeedback(okMsg || 'Saved.');
    if (okMsg) toast(okMsg);
  } catch (error) {
    settingsFeedback(error.message, true);
    toast(error.message);
  }
}

async function resetTransparencyAction(payload, okMsg) {
  const task = settingsTask();
  const qs = task ? `?taskId=${encodeURIComponent(task.id)}` : '';
  settingsFeedback('Resetting…');
  try {
    transparencyState = await api(`/api/transparency/reset${qs}`, { method: 'POST', body: JSON.stringify(payload) });
    renderTransparencySettings();
    settingsFeedback(okMsg || 'Reset to defaults.');
    if (okMsg) toast(okMsg);
  } catch (error) {
    settingsFeedback(error.message, true);
    toast(error.message);
  }
}

$('#settings-section-system')?.addEventListener('click', async event => {
  const sub = event.target.closest('[data-trans-subtab]');
  if (sub) { selectTransparencySubtab(sub.dataset.transSubtab); return; }
  const cat = event.target.closest('[data-trans-cat]');
  if (cat) { transToolCategory = cat.dataset.transCat; renderTransparencyTools(); return; }
  const wireBtn = event.target.closest('[data-wire-mode]');
  if (wireBtn) { transWireMode = wireBtn.dataset.wireMode; renderTransparencyWire(); return; }
  const savePrompt = event.target.closest('[data-save-prompt]');
  if (savePrompt) {
    const id = savePrompt.dataset.savePrompt;
    const input = $(`[data-prompt-input="${CSS.escape(id)}"]`);
    if (input) await patchTransparency({ prompts: { [id]: input.value } }, `Saved prompt "${id}".`);
    return;
  }
  const resetPrompt = event.target.closest('[data-reset-prompt]');
  if (resetPrompt) {
    const id = resetPrompt.dataset.resetPrompt;
    await resetTransparencyAction({ promptId: id }, `Reset "${id}" to default.`);
    return;
  }
  const saveTool = event.target.closest('[data-save-tool]');
  if (saveTool) {
    const name = saveTool.dataset.saveTool;
    const descEl = $(`[data-tool-desc="${CSS.escape(name)}"]`);
    const paramsEl = $(`[data-tool-params="${CSS.escape(name)}"]`);
    const enEl = $(`[data-tool-enabled="${CSS.escape(name)}"]`);
    const errEl = $(`[data-tool-error="${CSS.escape(name)}"]`);
    let parsedParams;
    try {
      parsedParams = JSON.parse(paramsEl?.value || '{}');
      if (errEl) { errEl.textContent = ''; errEl.classList.add('hidden'); }
    } catch (parseErr) {
      if (errEl) { errEl.textContent = `Invalid JSON schema: ${parseErr.message}`; errEl.classList.remove('hidden'); }
      return;
    }
    await patchTransparency({
      tools: { [name]: { enabled: Boolean(enEl?.checked ?? true), description: descEl?.value || '', parameters: parsedParams } }
    }, `Saved tool schema for ${name}.`);
    return;
  }
  const resetTool = event.target.closest('[data-reset-tool]');
  if (resetTool) {
    const name = resetTool.dataset.resetTool;
    await resetTransparencyAction({ toolName: name }, `Reset ${name} schema to default.`);
    return;
  }
  const presetBtn = event.target.closest('[data-lab-preset]');
  if (presetBtn) {
    const preset = (transparencyState?.presets || []).find(p => p.id === presetBtn.dataset.labPreset);
    if (preset?.patch) {
      await patchTransparency({ injections: preset.patch }, `Applied preset: ${preset.label}.`);
    }
    return;
  }
});

$('#settings-section-system')?.addEventListener('change', async event => {
  const toolToggle = event.target.closest('[data-tool-enabled]');
  if (toolToggle) {
    const name = toolToggle.dataset.toolEnabled;
    await patchTransparency({ tools: { [name]: { enabled: toolToggle.checked } } }, `${name} ${toolToggle.checked ? 'enabled' : 'disabled'}.`);
    return;
  }
  if (event.target?.id === 'lab-injections-enabled' || event.target?.id === 'lab-stitch-prefill') {
    await patchTransparency({
      injections: {
        enabled: Boolean($('#lab-injections-enabled')?.checked),
        stitchPrefill: Boolean($('#lab-stitch-prefill')?.checked),
        systemPrefix: $('#lab-system-prefix')?.value || '',
        systemSuffix: $('#lab-system-suffix')?.value || '',
        fewShotUser: $('#lab-fewshot-user')?.value || '',
        fewShotAssistant: $('#lab-fewshot-assistant')?.value || '',
        userPrefix: $('#lab-user-prefix')?.value || '',
        userSuffix: $('#lab-user-suffix')?.value || '',
        reasoningPrefill: $('#lab-reasoning-prefill')?.value || '',
        assistantPrefill: $('#lab-assistant-prefill')?.value || '',
      }
    }, event.target.id === 'lab-injections-enabled' ? ($('#lab-injections-enabled').checked ? 'Prefills & Message Shaping enabled.' : 'Prefills & Message Shaping disabled.') : 'Updated prefill stitch preference.');
  }
});

$('#lab-injections-form')?.addEventListener('submit', async event => {
  event.preventDefault();
  await patchTransparency({
    injections: {
      enabled: Boolean($('#lab-injections-enabled')?.checked),
      stitchPrefill: Boolean($('#lab-stitch-prefill')?.checked),
      systemPrefix: $('#lab-system-prefix')?.value || '',
      systemSuffix: $('#lab-system-suffix')?.value || '',
      fewShotUser: $('#lab-fewshot-user')?.value || '',
      fewShotAssistant: $('#lab-fewshot-assistant')?.value || '',
      userPrefix: $('#lab-user-prefix')?.value || '',
      userSuffix: $('#lab-user-suffix')?.value || '',
      reasoningPrefill: $('#lab-reasoning-prefill')?.value || '',
      assistantPrefill: $('#lab-assistant-prefill')?.value || '',
    }
  }, 'Saved Prefills & Message Shaping config.');
});

$('#lab-reset-btn')?.addEventListener('click', () => resetTransparencyAction({ scope: 'injections' }, 'Cleared and disabled Prefills & Message Shaping.'));
$('#trans-reset-prompts')?.addEventListener('click', () => resetTransparencyAction({ scope: 'prompts' }, 'All system prompts reset to defaults.'));
$('#trans-reset-tools')?.addEventListener('click', () => resetTransparencyAction({ scope: 'tools' }, 'All tool schemas reset to defaults.'));
$('#transparency-reset-all')?.addEventListener('click', async () => {
  const toolCount = Array.isArray(transparencyState?.tools) ? transparencyState.tools.length : (Array.isArray(state?.tools) ? state.tools.length : 30);
  const ok = await confirmModal({
    title: 'Reset all System Lab overrides?',
    message: `Restores all system prompts, ${toolCount} tool schemas, and Prefills & Message Shaping back to factory defaults.`,
    confirmLabel: 'Reset all defaults',
    danger: true,
  });
  if (ok) resetTransparencyAction({ scope: 'all' }, 'Reset all prompts, tool schemas, and message shaping to defaults.');
});
$('#trans-prompt-search')?.addEventListener('input', renderTransparencyPrompts);
$('#trans-tool-search')?.addEventListener('input', renderTransparencyTools);
$('#wire-copy-prompt')?.addEventListener('click', async () => {
  const txt = $('#wire-system-preview')?.textContent || '';
  try { await navigator.clipboard.writeText(txt); toast('Copied compiled system prompt.'); } catch { toast('Clipboard unavailable.'); }
});
$('#wire-copy-tools')?.addEventListener('click', async () => {
  const txt = $('#wire-tools-preview')?.textContent || '';
  try { await navigator.clipboard.writeText(txt); toast('Copied active tool schemas JSON.'); } catch { toast('Clipboard unavailable.'); }
});

/* ── Scheduled Jobs & Cron Automations ─────────────────────────────────── */
let schedulesData = { jobs: [], summary: { total: 0, enabled: 0, running: 0, nextRunAt: null } };
let schedulesDetailOpen = new Map();
let schedPreviewTimer = null;
let schedPreviewSeq = 0;

function formatScheduleTime(iso) {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '—';
  return d.toLocaleString(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
}

function populateScheduleProviderSelect(selectedValue = undefined) {
  const sel = $('#sched-provider');
  if (!sel) return;
  const live = typeof window.getOrderedChatModels === 'function'
    ? window.getOrderedChatModels({ includeCatalog: false })
    : (state.providers || []).filter(p => p.kind !== 'scripted' && p.available !== false);
  const current = selectedValue !== undefined ? selectedValue : (sel.value || '');
  const opts = [`<option value="">Auto (Default${live[0] ? `: ${escapeHTML(live[0].label || live[0].id)}` : ''})</option>`];
  for (const p of live) {
    opts.push(`<option value="${escapeHTML(p.id)}" ${p.id === current ? 'selected' : ''}>${escapeHTML(p.label || p.id)}</option>`);
  }
  if (current && !live.some(p => p.id === current)) {
    opts.push(`<option value="${escapeHTML(current)}" selected>${escapeHTML(current)}</option>`);
  }
  sel.innerHTML = opts.join('');
}

function syncScheduleFormVisibility() {
  const mode = $('#sched-mode')?.value || 'godmode';
  const kind = $('#sched-kind')?.value || 'cron';
  $('#sched-source-wrap')?.classList.toggle('hidden', mode !== 'godcode');
  $('#sched-expr-wrap')?.classList.toggle('hidden', kind !== 'cron');
  $('#sched-runat-wrap')?.classList.toggle('hidden', kind !== 'once');
  $('#sched-presets')?.classList.toggle('hidden', kind !== 'cron');
  if (kind === 'once' && $('#sched-runat') && !$('#sched-runat').value) {
    const plusOneHr = new Date(Date.now() + 3600_000);
    $('#sched-runat').value = new Date(plusOneHr.getTime() - plusOneHr.getTimezoneOffset() * 60000).toISOString().slice(0, 16);
  }
}

function resetScheduleForm() {
  if ($('#sched-edit-id')) $('#sched-edit-id').value = '';
  if ($('#sched-name')) $('#sched-name').value = '';
  if ($('#sched-mode')) $('#sched-mode').value = 'godmode';
  if ($('#sched-source-path')) $('#sched-source-path').value = '';
  if ($('#sched-prompt')) $('#sched-prompt').value = '';
  if ($('#sched-kind')) $('#sched-kind').value = 'cron';
  if ($('#sched-expression')) $('#sched-expression').value = '0 9 * * 1-5';
  if ($('#sched-runat')) $('#sched-runat').value = '';
  if ($('#sched-effort')) $('#sched-effort').value = 'medium';
  if ($('#sched-preset')) $('#sched-preset').value = 'safe';
  populateScheduleProviderSelect('');
  setText('#sched-form-heading', 'New scheduled job');
  setText('#sched-save-btn', 'Create schedule');
  $('#sched-cancel-edit')?.classList.add('hidden');
  syncScheduleFormVisibility();
  void refreshSchedulePreview();
}

function parseLocalDateTimeToIso(raw) {
  if (!raw) return null;
  const d = new Date(raw);
  if (Number.isNaN(d.getTime())) return null;
  return d.toISOString();
}

async function refreshSchedulePreview() {
  const box = $('#sched-preview');
  if (!box) return;
  const seq = ++schedPreviewSeq;
  const kind = $('#sched-kind')?.value || 'cron';
  const expression = $('#sched-expression')?.value || '';
  const runAtIso = kind === 'once' ? parseLocalDateTimeToIso($('#sched-runat')?.value || '') : null;
  if (kind === 'once' && !runAtIso) {
    box.classList.add('is-error');
    box.textContent = 'Choose a valid date and time for a one-shot schedule.';
    return;
  }
  const payload = kind === 'once'
    ? { kind: 'once', runAt: runAtIso }
    : { kind: 'cron', expression };
  try {
    const res = await api('/api/schedules/preview', { method: 'POST', body: JSON.stringify(payload) });
    if (seq !== schedPreviewSeq) return;
    box.classList.remove('is-error');
    const upcoming = (res.previewRuns || []).slice(0, 3).map(formatScheduleTime).join(' · ');
    box.innerHTML = `<strong>${escapeHTML(res.humanLabel || res.normalized || '')}</strong>${upcoming ? `<span class="sched-preview-next">Next: ${escapeHTML(upcoming)}</span>` : ''}`;
  } catch (err) {
    if (seq !== schedPreviewSeq) return;
    box.classList.add('is-error');
    box.textContent = err.message || 'Invalid schedule expression.';
  }
}

function renderSchedulesList() {
  const list = $('#sched-list');
  if (!list) return;
  const jobs = schedulesData.jobs || [];
  const enabledCount = jobs.filter(j => j.enabled).length;
  setText('#sched-count-chip', `${enabledCount} active`);
  state.schedulesSummary = schedulesData.summary || { total: jobs.length, enabled: enabledCount, running: jobs.filter(j => j.running).length };
  updateSettingsNavBadges();
  if (typeof renderOverseerEdge === 'function') renderOverseerEdge();

  if (!jobs.length) {
    list.innerHTML = '<p class="field-help">No scheduled jobs yet. Create a recurring cron or one-shot timer above.</p>';
    return;
  }

  const providerLabel = id => {
    if (!id) return 'Auto (Smart Router)';
    const found = (state.providers || []).find(p => p.id === id);
    return found?.label || id;
  };

  list.innerHTML = jobs.map(job => {
    const statusCls = job.running ? 'is-running' : job.enabled ? 'is-active' : 'is-paused';
    const statusLabel = job.running ? 'Running' : job.enabled ? 'Active' : 'Paused';
    const detail = schedulesDetailOpen.get(job.id);
    const lastChip = job.lastStatus
      ? `<span class="meta-chip sched-status-${escapeHTML(job.lastStatus)}">Last: ${escapeHTML({ waiting_input: 'needs your answer', paused_budget: 'stopped at its limit' }[job.lastStatus] || job.lastStatus)}${job.lastRunAt ? ` · ${escapeHTML(formatScheduleTime(job.lastRunAt))}` : ''}</span>`
      : '<span class="meta-chip">Never run</span>';
    return `<article class="sched-job-card ${statusCls}" data-sched-id="${escapeHTML(job.id)}">
      <div class="sched-job-top">
        <div class="sched-job-title-wrap">
          <span class="sched-dot ${statusCls}" aria-hidden="true"></span>
          <strong>${escapeHTML(job.name)}</strong>
          <span class="meta-chip">${escapeHTML(statusLabel)}</span>
          <span class="meta-chip">${job.mode === 'godcode' ? 'GODCODƎ' : 'GODMODƎ'}</span>
          ${job.expression ? `<code class="sched-cron-code">${escapeHTML(job.expression)}</code>` : '<span class="meta-chip">One-shot</span>'}
        </div>
        <div class="sched-job-actions">
          <button type="button" class="button button-secondary" data-sched-run="${escapeHTML(job.id)}" ${job.running ? 'disabled' : ''}>Run now</button>
          <button type="button" class="button button-quiet" data-sched-toggle="${escapeHTML(job.id)}">${job.enabled ? 'Pause' : 'Resume'}</button>
          <button type="button" class="button button-quiet" data-sched-edit="${escapeHTML(job.id)}">Edit</button>
          <button type="button" class="button button-quiet" data-sched-detail="${escapeHTML(job.id)}">${detail ? 'Hide' : 'History &amp; OS export'}</button>
          <button type="button" class="button button-quiet burn-bag-btn" data-sched-delete="${escapeHTML(job.id)}">Delete</button>
        </div>
      </div>
      <p class="sched-job-prompt">${escapeHTML(job.prompt)}</p>
      <div class="sched-job-meta">
        <span class="meta-chip">${escapeHTML(job.humanLabel || '')}</span>
        <span class="meta-chip">Next: ${escapeHTML(job.enabled ? formatScheduleTime(job.nextRunAt) : 'Paused')}</span>
        <span class="meta-chip">Model: ${escapeHTML(providerLabel(job.providerIds?.[0]))}</span>
        <span class="meta-chip">Gate: ${escapeHTML(PERMISSION_PRESET_LABELS[job.permissionPreset || 'safe'] || job.permissionPreset || 'Ask Shell')}</span>
        ${lastChip}
        ${job.lastTaskId ? `<button type="button" class="button button-quiet sched-open-task" data-sched-open-task="${escapeHTML(job.lastTaskId)}">Open thread →</button>` : ''}
      </div>
      ${job.lastError ? `<p class="sched-job-error">${escapeHTML(job.lastError)}</p>` : ''}
      ${detail ? (() => {
        const isWinHost = state?.hostPlatform === 'win32' && Boolean(detail.windowsTaskXml);
        const exportLabel = isWinHost ? 'Windows Task Scheduler XML' : 'macOS launchd plist';
        const exportSummary = isWinHost
          ? 'Windows Task Scheduler XML (import via schtasks /Create /XML)'
          : 'macOS LaunchAgent plist (run even when app is closed)';
        const exportPayload = isWinHost ? (detail.windowsTaskXml || '') : (detail.launchdPlist || '');
        return `<div class="sched-detail-drawer">
        <div class="sched-detail-head"><strong>Recent runs (${(detail.runs || []).length})</strong><button type="button" class="button button-quiet" data-sched-copy-plist="${escapeHTML(job.id)}">Copy ${escapeHTML(exportLabel)}</button></div>
        ${(detail.runs || []).length
          ? `<div class="sched-runs-list">${detail.runs.slice(0, 8).map(r => `<div class="sched-run-row">
              <span class="meta-chip sched-status-${escapeHTML(r.status)}">${escapeHTML(r.status)}</span>
              <span>${escapeHTML(formatScheduleTime(r.startedAt))}</span>
              <span class="field-help">${escapeHTML(r.trigger || 'schedule')}${r.durationMs != null ? ` · ${(r.durationMs / 1000).toFixed(1)}s` : ''}</span>
              <span class="sched-run-summary">${escapeHTML(r.error || r.summary || '')}</span>
              ${r.taskId ? `<button type="button" class="button button-quiet sched-open-task" data-sched-open-task="${escapeHTML(r.taskId)}">Open →</button>` : ''}
            </div>`).join('')}</div>`
          : '<p class="field-help">No runs recorded yet.</p>'}
        <details class="sched-plist-details"><summary>${escapeHTML(exportSummary)}</summary><pre class="sched-plist-code">${escapeHTML(exportPayload)}</pre></details>
      </div>`;
      })() : ''}
    </article>`;
  }).join('');
}

async function loadSchedulesSettings() {
  populateScheduleProviderSelect();
  syncScheduleFormVisibility();
  const data = await api('/api/schedules');
  schedulesData = data;
  const liveIds = new Set((data.jobs || []).map(j => j.id));
  const refreshDetails = [];
  for (const openId of [...schedulesDetailOpen.keys()]) {
    if (!liveIds.has(openId)) {
      schedulesDetailOpen.delete(openId);
    } else {
      refreshDetails.push(
        api(`/api/schedules/${encodeURIComponent(openId)}`)
          .then(d => schedulesDetailOpen.set(openId, d))
          .catch(() => {})
      );
    }
  }
  if (refreshDetails.length) await Promise.all(refreshDetails);
  renderSchedulesList();
  void refreshSchedulePreview();
}
window.G0DSchedules = { refresh: loadSchedulesSettings };

$('#sched-mode')?.addEventListener('change', syncScheduleFormVisibility);
$('#sched-kind')?.addEventListener('change', () => { syncScheduleFormVisibility(); void refreshSchedulePreview(); });
$('#sched-expression')?.addEventListener('input', () => {
  clearTimeout(schedPreviewTimer);
  schedPreviewTimer = setTimeout(() => void refreshSchedulePreview(), 180);
});
$('#sched-runat')?.addEventListener('change', () => void refreshSchedulePreview());
$('#sched-presets')?.addEventListener('click', event => {
  const btn = event.target.closest('[data-cron-preset]');
  if (!btn) return;
  if ($('#sched-kind')) $('#sched-kind').value = 'cron';
  if ($('#sched-expression')) $('#sched-expression').value = btn.dataset.cronPreset;
  syncScheduleFormVisibility();
  void refreshSchedulePreview();
});
$('#sched-cancel-edit')?.addEventListener('click', resetScheduleForm);
$('#sched-refresh-btn')?.addEventListener('click', () => {
  void loadSchedulesSettings().catch(error => settingsFeedback(error.message, true));
});

let schedFormBusy = false;
$('#sched-form')?.addEventListener('submit', async event => {
  event.preventDefault();
  if (schedFormBusy) return;
  const saveBtn = $('#sched-save-btn') || event.target.querySelector('button[type="submit"]');
  schedFormBusy = true;
  if (saveBtn) saveBtn.disabled = true;
  const editId = $('#sched-edit-id')?.value?.trim() || '';
  const kind = $('#sched-kind')?.value || 'cron';
  const mode = $('#sched-mode')?.value || 'godmode';
  const providerVal = $('#sched-provider')?.value || '';
  const payload = {
    name: $('#sched-name')?.value?.trim() || '',
    mode,
    sourcePath: mode === 'godcode' ? ($('#sched-source-path')?.value?.trim() || null) : null,
    prompt: $('#sched-prompt')?.value?.trim() || '',
    kind,
    expression: kind === 'cron' ? ($('#sched-expression')?.value?.trim() || '') : null,
    runAt: kind === 'once' ? parseLocalDateTimeToIso($('#sched-runat')?.value || '') : null,
    providerIds: providerVal ? [providerVal] : [],
    effort: $('#sched-effort')?.value || 'medium',
    permissionPreset: $('#sched-preset')?.value || 'safe',
  };
  try {
    if (editId) {
      await api(`/api/schedules/${encodeURIComponent(editId)}`, { method: 'PATCH', body: JSON.stringify(payload) });
      settingsFeedback(`Updated schedule "${payload.name}".`);
      toast(`Schedule updated: ${payload.name}`);
    } else {
      await api('/api/schedules', { method: 'POST', body: JSON.stringify(payload) });
      settingsFeedback(`Created schedule "${payload.name}".`);
      toast(`Schedule created: ${payload.name}`);
    }
    resetScheduleForm();
    await loadSchedulesSettings();
  } catch (error) {
    settingsFeedback(error.message, true);
  } finally {
    schedFormBusy = false;
    if (saveBtn && saveBtn.isConnected) saveBtn.disabled = false;
  }
});

$('#sched-list')?.addEventListener('click', async event => {
  const openTaskBtn = event.target.closest('[data-sched-open-task]');
  if (openTaskBtn) {
    const taskId = openTaskBtn.dataset.schedOpenTask;
    $('#settings-dialog')?.close();
    if (typeof refresh === 'function') await refresh();
    if (typeof selectTask === 'function') await selectTask(taskId);
    return;
  }
  const runBtn = event.target.closest('[data-sched-run]');
  if (runBtn) {
    const id = runBtn.dataset.schedRun;
    runBtn.disabled = true;
    try {
      await api(`/api/schedules/${encodeURIComponent(id)}/run`, { method: 'POST', body: '{}' });
      settingsFeedback('Scheduled job triggered — check Chats or History for progress.');
      toast('Scheduled job started.');
      await loadSchedulesSettings();
      if (typeof refresh === 'function') setTimeout(() => void refresh(), 500);
      [1400, 3200, 6000].forEach(ms => setTimeout(() => {
        if ($('#settings-dialog')?.open && settingsPane === 'schedules') void loadSchedulesSettings();
      }, ms));
    } catch (error) {
      settingsFeedback(error.message, true);
      runBtn.disabled = false;
    }
    return;
  }
  const toggleBtn = event.target.closest('[data-sched-toggle]');
  if (toggleBtn) {
    if (toggleBtn.disabled) return;
    const id = toggleBtn.dataset.schedToggle;
    const job = (schedulesData.jobs || []).find(j => j.id === id);
    if (!job) return;
    toggleBtn.disabled = true;
    try {
      await api(`/api/schedules/${encodeURIComponent(id)}`, { method: 'PATCH', body: JSON.stringify({ enabled: !job.enabled }) });
      settingsFeedback(`${job.name} ${job.enabled ? 'paused' : 'resumed'}.`);
      await loadSchedulesSettings();
    } catch (error) { settingsFeedback(error.message, true); }
    finally { if (toggleBtn.isConnected) toggleBtn.disabled = false; }
    return;
  }
  const editBtn = event.target.closest('[data-sched-edit]');
  if (editBtn) {
    const job = (schedulesData.jobs || []).find(j => j.id === editBtn.dataset.schedEdit);
    if (!job) return;
    $('#sched-edit-id').value = job.id;
    $('#sched-name').value = job.name || '';
    $('#sched-mode').value = job.mode || 'godmode';
    $('#sched-source-path').value = job.sourcePath || '';
    $('#sched-prompt').value = job.prompt || '';
    $('#sched-kind').value = job.kind || 'cron';
    $('#sched-expression').value = job.expression || '0 9 * * 1-5';
    if (job.runAt) {
      const dt = new Date(job.runAt);
      if (!Number.isNaN(dt.getTime())) {
        const localIso = new Date(dt.getTime() - dt.getTimezoneOffset() * 60000).toISOString().slice(0, 16);
        $('#sched-runat').value = localIso;
      } else {
        $('#sched-runat').value = '';
      }
    } else {
      $('#sched-runat').value = '';
    }
    $('#sched-effort').value = job.effort === 'low' ? 'fast' : (job.effort || 'medium');
    $('#sched-preset').value = job.permissionPreset || 'safe';
    populateScheduleProviderSelect(job.providerIds?.[0] || '');
    setText('#sched-form-heading', `Edit schedule: ${job.name}`);
    setText('#sched-save-btn', 'Save changes');
    $('#sched-cancel-edit')?.classList.remove('hidden');
    syncScheduleFormVisibility();
    void refreshSchedulePreview();
    $('#sched-name')?.focus();
    return;
  }
  const detailBtn = event.target.closest('[data-sched-detail]');
  if (detailBtn) {
    const id = detailBtn.dataset.schedDetail;
    if (schedulesDetailOpen.has(id)) {
      schedulesDetailOpen.delete(id);
      renderSchedulesList();
      return;
    }
    try {
      const detail = await api(`/api/schedules/${encodeURIComponent(id)}`);
      schedulesDetailOpen.set(id, detail);
      renderSchedulesList();
    } catch (error) { settingsFeedback(error.message, true); }
    return;
  }
  const copyPlistBtn = event.target.closest('[data-sched-copy-plist]');
  if (copyPlistBtn) {
    const detail = schedulesDetailOpen.get(copyPlistBtn.dataset.schedCopyPlist);
    const isWinHost = state?.hostPlatform === 'win32' && Boolean(detail?.windowsTaskXml);
    const payload = isWinHost ? detail?.windowsTaskXml : detail?.launchdPlist;
    if (!payload) return;
    try {
      await navigator.clipboard.writeText(payload);
      toast(isWinHost ? 'Copied Windows Task Scheduler XML to clipboard.' : 'Copied macOS launchd plist to clipboard.');
    } catch { settingsFeedback('Clipboard unavailable in this context.', true); }
    return;
  }
  const delBtn = event.target.closest('[data-sched-delete]');
  if (delBtn) {
    const id = delBtn.dataset.schedDelete;
    const job = (schedulesData.jobs || []).find(j => j.id === id);
    const ok = await confirmModal({
      title: `Delete schedule "${job?.name || id}"?`,
      message: 'This permanently deletes the schedule and its run history. Already-created conversations remain in your sidebar.',
      confirmLabel: 'Delete schedule',
      danger: true,
    });
    if (!ok) return;
    try {
      await api(`/api/schedules/${encodeURIComponent(id)}`, { method: 'DELETE', body: '{}' });
      schedulesDetailOpen.delete(id);
      if ($('#sched-edit-id')?.value === id) resetScheduleForm();
      settingsFeedback(`Deleted schedule "${job?.name || id}".`);
      await loadSchedulesSettings();
    } catch (error) { settingsFeedback(error.message, true); }
  }
});

let updateCheckBusy = false;
let updateStatusCache = null;
let updatePollTimer = null;
let updatePollSeq = 0;
let updateDownloadBusy = false;
let updateInstallBusy = false;
let updateInstallFailure = null;
const updateVersion = status => status?.latest?.tagName || status?.latest?.latestVersion || '';

function formatUpdateBytes(bytes) {
  const n = Number(bytes) || 0;
  if (n >= 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(1)} MB`;
  if (n >= 1024) return `${Math.round(n / 1024)} KB`;
  return `${n} B`;
}

function syncUpdatePill(status) {
  const pill = $('#update-ready-pill');
  const label = $('#update-ready-label');
  const ver = $('#update-ready-ver');
  if (!pill || !label || !ver) return;
  if (!status || status.localOnly) {
    pill.classList.add('hidden');
    return;
  }
  const st = status.state;
  const tag = status.latest?.tagName || (status.latest?.latestVersion ? `v${status.latest.latestVersion}` : '');
  pill.classList.remove('is-ready', 'is-downloading');
  if (st === 'ready') {
    pill.classList.remove('hidden');
    pill.classList.add('is-ready');
    label.textContent = status.installerShown ? 'Finish in Finder' : 'Update ready';
    ver.textContent = tag;
    pill.title = `Review update ${tag} in Settings`;
  } else if (st === 'downloading' || st === 'verifying') {
    pill.classList.remove('hidden');
    pill.classList.add('is-downloading');
    const pct = Math.max(0, Math.min(100, Number(status.progress?.percent) || 0));
    label.textContent = st === 'verifying' ? 'Verifying update…' : `Downloading ${pct}%`;
    ver.textContent = tag;
    pill.title = `Downloading ${tag} in background`;
  } else if (st === 'available' && status.latest?.updateAvailable && status.prefs?.skippedVersion !== status.latest?.latestVersion) {
    pill.classList.remove('hidden');
    label.textContent = 'Update available';
    ver.textContent = tag;
    pill.title = `Click to view and download ${tag}`;
  } else {
    pill.classList.add('hidden');
  }
}

function renderUpdateStatus(status, errorMessage = '') {
  // Background polls know the package is ready, but not why the local install failed.
  if (status?.state !== 'ready' || status.localOnly || updateInstallFailure?.version !== updateVersion(status)) {
    updateInstallFailure = null;
  }
  if (updateInstallFailure && !errorMessage) errorMessage = updateInstallFailure.message;
  if (status) updateStatusCache = status;
  syncUpdatePill(errorMessage ? null : status);
  const autoCheckEl = $('#updates-auto-check');
  const autoDownloadEl = $('#updates-auto-download');
  if (status?.prefs) {
    if (autoCheckEl) autoCheckEl.checked = status.prefs.autoCheck !== false;
    if (autoDownloadEl) autoDownloadEl.checked = status.prefs.autoDownload !== false;
  }
  const box = $('#settings-update-result');
  const summary = $('#settings-update-summary');
  const verChip = $('#settings-app-version');
  const curVer = status?.currentVersion || status?.latest?.currentVersion || state?.version;
  if (verChip && curVer) {
    verChip.textContent = 'v' + String(curVer).replace(/^v/i, '');
  }
  if (!box) return;
  const result = status?.latest;
  const tag = result?.tagName || (result?.latestVersion ? `v${result.latestVersion}` : '');
  const paused = status?.localOnly;
  const phase = paused ? 'paused' : errorMessage ? 'error' : updateInstallBusy ? 'installing' : status?.state || 'idle';
  const check = $('#settings-check-updates');
  const notes = $('#update-notes');
  const download = $('#settings-download-update-btn');
  const install = $('#settings-install-update-btn');
  const bar = box.querySelector('progress');
  const busy = ['checking', 'downloading', 'verifying', 'installing'].includes(phase);
  check.disabled = paused || busy || updateCheckBusy;
  check.textContent = phase === 'checking' ? 'Checking…' : 'Check for updates';
  const available = phase === 'available' && result?.updateAvailable;
  const canDownload = Boolean(result?.downloadAsset?.url && result?.checksumAsset?.url);
  const retryInstall = phase === 'error' && status?.state === 'ready' && status.stagedFile?.verifiedSha256;
  const ready = phase === 'ready' || retryInstall;
  const manual = status?.manualMacInstall;
  const inFinder = manual && status.installerShown;
  const progress = phase === 'downloading';
  // Keep focus stable across polls. The full release body belongs on GitHub.
  notes.classList.toggle('hidden', !(ready || available || phase === 'up_to_date' || phase === 'ahead' || (phase === 'error' && tag)));
  notes.href = /^https:\/\//i.test(result?.releaseUrl || '') ? result.releaseUrl : 'https://github.com/elder-plinius/G0DC0D3/releases';
  download.classList.toggle('hidden', !available || !canDownload);
  download.disabled = updateDownloadBusy;
  download.textContent = updateDownloadBusy ? 'Downloading…' : 'Download';
  install.classList.toggle('hidden', !ready);
  install.disabled = updateInstallBusy;
  install.textContent = status?.canAutoInstall ? 'Install and restart' : manual ? 'Show in Finder' : status?.showsFolder ? 'Show in folder' : 'Open installer';
  bar.classList.toggle('hidden', !progress);
  let title = '', detail = '';
  if (paused) {
    title = 'Updates paused';
    detail = 'Update checks and downloads pause in Private and Local Only modes.';
  } else if (phase === 'error') {
    title = 'Update unavailable';
    detail = errorMessage || status.error || 'Try checking again.';
  } else if (progress) {
    title = `Downloading ${tag}`;
    const { bytesDownloaded, totalBytes, percent } = status.progress || {};
    detail = formatUpdateBytes(bytesDownloaded);
    if (totalBytes) {
      bar.value = Math.max(0, Math.min(100, Number(percent) || 0));
      detail += ` of ${formatUpdateBytes(totalBytes)} · ${Math.round(bar.value)}%`;
    } else bar.removeAttribute('value');
  } else if (phase === 'verifying') {
    title = `Verifying ${tag}…`;
  } else if (phase === 'installing') {
    title = status.canAutoInstall ? `Installing ${tag}…` : manual ? 'Opening Finder…' : status.showsFolder ? 'Opening folder…' : 'Opening installer…';
    detail = 'Checking the downloaded file. This may take a moment.';
  } else if (ready) {
    title = inFinder ? `Finish installing ${tag} in Finder` : `${tag} is ready`;
    const hint = inFinder ? 'Quit G0DM0D3. Drag the app to Applications, choose Replace, then reopen it from Applications.' :
      manual ? 'This Mac build needs a manual install in Finder.' :
      status.canAutoInstall ? 'Save your work before restarting.' :
      status.showsFolder ? 'Open the downloaded package to finish installing.' : '';
    detail = [status.stagedFile?.verifiedSha256 && 'SHA-256 verified.', hint].filter(Boolean).join(' ');
  } else if (available) {
    title = `${tag} is available`;
    detail = !result.downloadAsset?.url ? 'No installer is available for this device.' :
      !canDownload ? 'Download disabled. This release has no SHA-256 checksum.' :
      result.downloadAsset.size ? formatUpdateBytes(result.downloadAsset.size) : '';
  } else if (phase === 'ahead') {
    title = 'Development build';
    if (tag) detail = `Latest release ${tag}`;
  } else if (phase === 'up_to_date') {
    title = 'Up to date';
  }
  box.classList.toggle('hidden', !title);
  box.classList.toggle('is-ready', ready);
  box.classList.toggle('is-error', phase === 'error');
  if (summary.textContent !== title) summary.textContent = title;
  const info = $('#update-detail');
  if (info.textContent !== detail) info.textContent = detail;
}

$('#settings-download-update-btn').addEventListener('click', () => void downloadAvailableUpdate());
$('#settings-install-update-btn').addEventListener('click', () => void installStagedUpdate());
window.addEventListener('godmode:privacy-change', () => void pollUpdateStatus());

async function pollUpdateStatus() {
  const seq = ++updatePollSeq;
  try {
    const status = await api('/api/updates/status');
    if (seq !== updatePollSeq) return status;
    renderUpdateStatus(status);
    if (!document.hidden && ['downloading', 'verifying', 'checking', 'installing'].includes(status.state)) {
      clearTimeout(updatePollTimer);
      updatePollTimer = setTimeout(() => void pollUpdateStatus(), 1000);
    }
    return status;
  } catch {
    return null;
  }
}
window.pollUpdateStatus = pollUpdateStatus;

async function downloadAvailableUpdate() {
  if (updateDownloadBusy) return;
  updateDownloadBusy = true;
  const dlBtn = $('#settings-download-update-btn');
  if (dlBtn) { dlBtn.disabled = true; dlBtn.textContent = 'Starting download…'; }
  try {
    clearTimeout(updatePollTimer);
    updatePollTimer = setTimeout(() => void pollUpdateStatus(), 600);
    const status = await api('/api/updates/download', { method: 'POST', body: '{}' });
    updatePollSeq += 1;
    clearTimeout(updatePollTimer);
    renderUpdateStatus(status);
    if (status.state === 'ready') {
      toast(`Update ${status.latest?.tagName || ''} verified and ready to install.`);
    }
  } catch (error) {
    updatePollSeq += 1;
    clearTimeout(updatePollTimer);
    const msg = error?.message || 'Update download failed.';
    renderUpdateStatus(updateStatusCache, msg);
    toast(msg);
  } finally {
    updateDownloadBusy = false;
    if (dlBtn) { dlBtn.disabled = false; dlBtn.textContent = 'Download'; }
  }
}

async function installStagedUpdate() {
  if (updateInstallBusy || updateStatusCache?.state !== 'ready' || updateStatusCache.localOnly) return;
  const version = updateVersion(updateStatusCache);
  updateInstallFailure = null;
  updateInstallBusy = true;
  renderUpdateStatus(updateStatusCache);
  let restarting = false;
  try {
    const host = window.webkit?.messageHandlers?.appUpdater;
    if (updateStatusCache.canAutoInstall && !host?.postMessage) throw new Error('Open the desktop app to install and restart.');
    const res = await api('/api/updates/install', { method: 'POST', body: '{}' });
    if (res?.mode === 'auto_relaunch') {
      host.postMessage({ action: 'quitForUpdate' });
      restarting = true;
      // The native helper gives up after 15 seconds if the host does not exit.
      setTimeout(() => {
        updateInstallBusy = false;
        updateInstallFailure = { version, message: 'The app did not restart. Save your work, quit G0DM0D3 and try again.' };
        renderUpdateStatus(updateStatusCache, updateInstallFailure.message);
      }, 16000);
      return;
    }
    if (res?.manualMacInstall) {
      updateStatusCache = { ...updateStatusCache, manualMacInstall: true, installerShown: true, canAutoInstall: false };
      toast('Finish installing in Finder. Quit G0DM0D3 before replacing it.');
    } else if (res?.showsFolder) {
      toast('Open the downloaded package to finish installing.');
    } else {
      toast(res?.notice || `Opened the installer for v${res?.version || ''}.`);
    }
  } catch (error) {
    updateInstallFailure = { version, message: error?.message || 'Could not install update.' };
    toast(updateInstallFailure.message);
  } finally {
    if (!restarting) {
      updateInstallBusy = false;
      renderUpdateStatus(updateStatusCache);
      await pollUpdateStatus();
    }
  }
}

async function checkForUpdates({ openSettings: shouldOpenSettings = false, announce = false, openOnUpdate = false } = {}) {
  if (shouldOpenSettings) {
    await openSettings('general');
    $('#settings-updates-card')?.scrollIntoView({ block: 'nearest' });
  }
  if (updateCheckBusy) return;
  updateCheckBusy = true;
  if (announce && !shouldOpenSettings) toast('Checking for updates…');
  const btn = $('#settings-check-updates');
  if (btn) { btn.disabled = true; btn.textContent = 'Checking…'; }
  renderUpdateStatus({ ...updateStatusCache, state: 'checking' });
  try {
    const result = await api('/api/updates/check', { method: 'POST', body: '{}' });
    const status = result?.manager || await pollUpdateStatus();
    renderUpdateStatus(status || { state: result.status, latest: result });
    if (result.updateAvailable) {
      const tag = result.tagName || ('v' + result.latestVersion);
      if (status?.state === 'ready') {
        toast(`${tag} is ready. ${status.canAutoInstall ? 'Install the update' : 'Open the installer'} from Settings.`);
      } else if (status?.state === 'downloading' || status?.state === 'verifying') {
        toast(`Update ${tag} found — downloading in background…`);
      } else {
        if (openOnUpdate && !shouldOpenSettings) {
          await openSettings('general');
          $('#settings-updates-card')?.scrollIntoView({ block: 'nearest' });
        }
        toast(`Update available: ${tag} (current v${result.currentVersion})`);
      }
    } else if (shouldOpenSettings || announce) {
      const isAhead = status?.state === 'ahead' || result.status === 'ahead';
      toast(isAhead
        ? `G0DM0D3 v${result.currentVersion} is ahead of latest release v${result.latestVersion}.`
        : `G0DM0D3 v${result.currentVersion} is up to date.`);
    }
    return result;
  } catch (error) {
    const msg = error?.message || 'Could not check for updates.';
    renderUpdateStatus(updateStatusCache, msg);
    toast(msg);
    return null;
  } finally {
    updateCheckBusy = false;
    if (btn) btn.disabled = Boolean(updateStatusCache?.localOnly || ['downloading', 'verifying', 'installing'].includes(updateStatusCache?.state));
  }
}
window.checkForUpdates = checkForUpdates;
$('#about-open').addEventListener('click', () => {
  renderAbout();
  $('#about-dialog').showModal();
});
$('#settings-check-updates')?.addEventListener('click', () => void checkForUpdates({ openSettings: false }));

function renderCliInstallStatus(st) {
  const statusEl = $('#settings-cli-status');
  const installBtn = $('#settings-cli-install');
  const uninstallBtn = $('#settings-cli-uninstall');
  const gmToggle = $('#settings-cli-alias-gm');
  if (!statusEl || !installBtn) return;
  if (st?.installed) {
    const aliasText = st.gmInstalled ? ` · alias \`gm\` active` : '';
    statusEl.textContent = `Installed at ${st.commandPath}${aliasText}${st.inPath ? '' : ` (add ${st.targetDir} to PATH)`}`;
    installBtn.textContent = 'Reinstall CLI';
    uninstallBtn?.classList.remove('hidden');
  } else {
    statusEl.textContent = 'Run godmode in any terminal — shares your desktop keys, Memory 3.0, and live chats.';
    installBtn.textContent = 'Install CLI';
    uninstallBtn?.classList.add('hidden');
  }
  if (gmToggle && typeof st?.gmInstalled === 'boolean') gmToggle.checked = st.gmInstalled;
}

async function refreshCliInstallStatus() {
  try {
    const st = await api('/api/cli/status');
    renderCliInstallStatus(st);
  } catch {}
}
window.refreshCliInstallStatus = refreshCliInstallStatus;

$('#settings-cli-install')?.addEventListener('click', async () => {
  const btn = $('#settings-cli-install');
  const fb = $('#settings-cli-feedback');
  const aliasGm = Boolean($('#settings-cli-alias-gm')?.checked);
  if (btn) btn.disabled = true;
  if (fb) { fb.textContent = 'Installing…'; fb.classList.remove('is-error'); }
  try {
    const res = await api('/api/cli/install', { method: 'POST', body: JSON.stringify({ aliasGm }) });
    renderCliInstallStatus(res?.status || res);
    const note = [res?.gmSkippedReason, res?.pathHint].filter(Boolean).join(' ');
    if (fb) fb.textContent = note || `Installed at ${res.commandPath}.`;
    toast(`Installed godmode CLI${res?.gmPath ? ' + gm' : ''}`);
  } catch (err) {
    if (fb) { fb.textContent = err.message; fb.classList.add('is-error'); }
  } finally {
    if (btn) btn.disabled = false;
  }
});

$('#settings-cli-uninstall')?.addEventListener('click', async () => {
  const fb = $('#settings-cli-feedback');
  try {
    await api('/api/cli/uninstall', { method: 'POST', body: '{}' });
    await refreshCliInstallStatus();
    if (fb) { fb.textContent = 'Removed godmode CLI wrappers.'; fb.classList.remove('is-error'); }
    toast('Removed godmode CLI');
  } catch (err) {
    if (fb) { fb.textContent = err.message; fb.classList.add('is-error'); }
  }
});
void refreshCliInstallStatus();
$('#updates-auto-check')?.addEventListener('change', async (e) => {
  try {
    const status = await api('/api/updates/prefs', { method: 'PATCH', body: JSON.stringify({ autoCheck: Boolean(e.target.checked) }) });
    renderUpdateStatus(status);
  } catch (err) {
    e.target.checked = !e.target.checked;
    toast(err?.message || 'Could not save update preference.');
  }
});
$('#updates-auto-download')?.addEventListener('change', async (e) => {
  try {
    const status = await api('/api/updates/prefs', { method: 'PATCH', body: JSON.stringify({ autoDownload: Boolean(e.target.checked) }) });
    renderUpdateStatus(status);
  } catch (err) {
    e.target.checked = !e.target.checked;
    toast(err?.message || 'Could not save update preference.');
  }
});
$('#update-ready-pill')?.addEventListener('click', () => {
  // Review the required action before quitting the app or handing off to Finder.
  void openSettings('general').then(() => $('#settings-updates-card')?.scrollIntoView({ block: 'nearest' }));
});
// Quietly sync background auto-update status after initial paint and periodically
setTimeout(() => void pollUpdateStatus(), 2500);
setInterval(() => { if (!document.hidden) void pollUpdateStatus(); }, 5 * 60 * 1000);
$('#settings-open-shortcuts-modal')?.addEventListener('click', () => {
  $('#settings-dialog')?.close();
  const dlg = $('#shortcuts-dialog');
  if (dlg && !dlg.open) dlg.showModal();
});

// ── Chat History Import & Migration ───────────────────────────────────────
let importDiscoveryData = null;
let importHarnessFilter = '';
let importSelectedIds = new Set();
let importDiscoverySeq = 0;
let importUploadSeq = 0;
let importCommitBusy = false;
let importSearchTimer = null;
let importUploadState = null;

function formatImportDate(iso) {
  if (!iso) return '';
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return '';
  const diffMs = Date.now() - ts;
  if (diffMs >= 0 && diffMs < 3600 * 1000) {
    const mins = Math.max(1, Math.round(diffMs / 60000));
    return `${mins}m ago`;
  }
  if (diffMs >= 0 && diffMs < 86400 * 1000) {
    return `${Math.round(diffMs / 3600000)}h ago`;
  }
  return new Date(ts).toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' });
}

function updateImportSelectionBar() {
  const countEl = $('#import-selected-count');
  const commitBtn = $('#import-commit-btn');
  const n = importSelectedIds.size;
  if (countEl) countEl.textContent = `${n} selected`;
  if (commitBtn) {
    commitBtn.disabled = importCommitBusy || n === 0;
    commitBtn.textContent = importCommitBusy ? 'Importing…' : (n > 0 ? `Import ${n} chat${n === 1 ? '' : 's'}` : 'Import selected');
  }
  $$('#import-sessions-list [data-import-one]').forEach(btn => { btn.disabled = importCommitBusy; });
  updateUploadSelectionBar();
}

function updateUploadSelectionBar() {
  const summaryEl = $('#import-upload-summary');
  const commitBtn = $('#import-upload-commit');
  const clearBtn = $('#import-upload-clear');
  if (!importUploadState) return;
  const n = importUploadState.selectedKeys.size;
  const total = importUploadState.sessions.length;
  if (summaryEl) summaryEl.textContent = `${n} of ${total} ready to import`;
  if (commitBtn) {
    commitBtn.disabled = n === 0 || importCommitBusy;
    commitBtn.textContent = importCommitBusy ? 'Importing…' : (n > 0 ? `Import ${n} chat${n === 1 ? '' : 's'}` : 'Nothing new to import');
  }
  if (clearBtn) clearBtn.disabled = importCommitBusy;
}

function renderImportSessions() {
  const listEl = $('#import-sessions-list');
  const pillsEl = $('#import-harness-pills');
  if (!listEl) return;

  if (!importDiscoveryData) {
    listEl.innerHTML = '<p class="field-help">Scanning local harness folders…</p>';
    updateImportSelectionBar();
    return;
  }

  const harnesses = Array.isArray(importDiscoveryData.harnesses) ? importDiscoveryData.harnesses : [];
  const totalAll = Number(importDiscoveryData.totalDiscovered || 0);
  const badge = $('#settings-badge-import');
  if (badge) {
    badge.textContent = totalAll > 0 ? String(totalAll) : '';
    badge.classList.toggle('hidden', totalAll === 0);
  }

  if (pillsEl) {
    const allActive = !importHarnessFilter;
    const pillHtml = [
      `<button type="button" class="import-pill ${allActive ? 'is-active' : ''}" data-import-harness="">All <span class="import-pill-count">${escapeHTML(String(totalAll))}</span></button>`,
      ...harnesses.map(h => `<button type="button" class="import-pill ${importHarnessFilter === h.id ? 'is-active' : ''}" data-import-harness="${escapeHTML(h.id)}" title="${escapeHTML(h.hint || '')}">${escapeHTML(h.label)} <span class="import-pill-count">${escapeHTML(String(h.count || 0))}</span></button>`),
    ].join('');
    pillsEl.innerHTML = pillHtml;
  }

  const sessions = Array.isArray(importDiscoveryData.sessions) ? importDiscoveryData.sessions : [];
  if (!sessions.length) {
    const q = ($('#import-search-input')?.value || '').trim();
    listEl.innerHTML = q
      ? `<p class="field-help">No local sessions match “${escapeHTML(q)}”.</p>`
      : '<p class="field-help">No local sessions found for this harness on this device. You can still drop a ChatGPT, Claude.ai, JSONL, or Markdown export file below.</p>';
    updateImportSelectionBar();
    return;
  }

  const totalForFilter = importHarnessFilter
    ? (harnesses.find(h => h.id === importHarnessFilter)?.count || sessions.length)
    : (Number(importDiscoveryData.totalDiscovered) || sessions.length);
  const truncNote = totalForFilter > sessions.length
    ? `<p class="field-help import-trunc-note">Showing latest ${sessions.length} of ${totalForFilter} sessions — narrow with search or a harness filter.</p>`
    : '';
  listEl.innerHTML = truncNote + sessions.map(s => {
    const checked = importSelectedIds.has(s.id);
    const metaParts = [
      `${s.messageCount} msg${s.messageCount === 1 ? '' : 's'}`,
      s.projectLabel ? `◰ ${s.projectLabel}` : '',
      s.originalModel ? s.originalModel : '',
      formatImportDate(s.updatedAt),
    ].filter(Boolean);
    return `<div class="import-session-row ${s.alreadyImported ? 'is-imported' : ''} ${checked ? 'is-selected' : ''}" data-import-row="${escapeHTML(s.id)}">
      <label class="import-session-check">
        <input type="checkbox" class="import-session-cb" data-import-cb="${escapeHTML(s.id)}" ${checked ? 'checked' : ''} ${s.alreadyImported ? 'disabled' : ''}>
        <span class="import-session-main">
          <span class="import-session-top">
            <span class="import-harness-tag tag-${escapeHTML(s.harness)}">${escapeHTML(s.shortLabel || s.harness)}</span>
            <strong class="import-session-title">${escapeHTML(s.title)}</strong>
          </span>
          ${s.preview ? `<span class="import-session-preview">${escapeHTML(s.preview)}</span>` : ''}
          <span class="import-session-meta">${metaParts.map(p => `<span>${escapeHTML(p)}</span>`).join('')}</span>
        </span>
      </label>
      <div class="import-session-actions">
        ${s.alreadyImported && s.existingTaskId
          ? `<span class="import-done-pill">Imported</span><button type="button" class="button button-quiet import-open-btn" data-import-open="${escapeHTML(s.existingTaskId)}">Open ↗</button>`
          : `<button type="button" class="button button-secondary import-single-btn" data-import-one="${escapeHTML(s.id)}" ${importCommitBusy ? 'disabled' : ''}>Import</button>`}
      </div>
    </div>`;
  }).join('');
  updateImportSelectionBar();
}

async function loadImportDiscovery({ preserveSelection = false } = {}) {
  const listEl = $('#import-sessions-list');
  const rescanBtn = $('#import-rescan-btn');
  const seq = ++importDiscoverySeq;
  if (listEl && !importDiscoveryData) listEl.innerHTML = '<p class="field-help">Scanning local harness folders…</p>';
  if (rescanBtn) { rescanBtn.disabled = true; rescanBtn.textContent = 'Scanning…'; }
  try {
    const q = ($('#import-search-input')?.value || '').trim();
    const params = new URLSearchParams();
    if (importHarnessFilter) params.set('harness', importHarnessFilter);
    if (q) params.set('q', q);
    const data = await api(`/api/import/discover${params.toString() ? `?${params.toString()}` : ''}`);
    if (seq !== importDiscoverySeq) return;
    importDiscoveryData = data;
    const alreadyIds = new Set((data.sessions || []).filter(s => s.alreadyImported).map(s => s.id));
    for (const id of alreadyIds) importSelectedIds.delete(id);
    if (!preserveSelection) {
      const validIds = new Set((data.sessions || []).filter(s => !s.alreadyImported).map(s => s.id));
      for (const id of [...importSelectedIds]) {
        if (!validIds.has(id)) importSelectedIds.delete(id);
      }
    }
    renderImportSessions();
  } catch (err) {
    if (seq !== importDiscoverySeq) return;
    if (listEl) listEl.innerHTML = `<p class="field-help">Could not scan local harnesses: ${escapeHTML(err?.message || 'error')}</p>`;
  } finally {
    if (seq === importDiscoverySeq && rescanBtn) { rescanBtn.disabled = false; rescanBtn.textContent = 'Rescan'; }
  }
}

async function commitDiscoveredImport(sessionIds) {
  if (importCommitBusy || !sessionIds.length) return;
  importCommitBusy = true;
  updateImportSelectionBar();
  const fb = $('#import-feedback');
  if (fb) fb.textContent = `Importing ${sessionIds.length} conversation${sessionIds.length === 1 ? '' : 's'}…`;
  try {
    const extractMemories = Boolean($('#import-extract-memories')?.checked);
    const res = await api('/api/import/sessions', {
      method: 'POST',
      body: JSON.stringify({ sessionIds, extractMemories }),
    });
    for (const id of sessionIds) importSelectedIds.delete(id);
    const parts = [];
    if (res.importedCount) parts.push(`Imported ${res.importedCount} chat${res.importedCount === 1 ? '' : 's'}`);
    if (res.skippedCount) parts.push(`${res.skippedCount} already imported`);
    if (res.failedCount) parts.push(`${res.failedCount} failed`);
    if (res.totalMemories) parts.push(`${res.totalMemories} memories extracted`);
    const summary = parts.join(' · ') || 'Nothing new to import.';
    if (fb) fb.textContent = summary;
    toast(summary);
    if (typeof refresh === 'function') await refresh();
    await loadImportDiscovery({ preserveSelection: true });
    if (sessionIds.length === 1 && res.importedCount === 1 && res.results?.[0]?.taskId && typeof selectTask === 'function') {
      $('#settings-dialog')?.close();
      await selectTask(res.results[0].taskId);
    }
  } catch (err) {
    const msg = err?.message || 'Import failed.';
    if (fb) fb.textContent = msg;
    toast(msg);
  } finally {
    importCommitBusy = false;
    updateImportSelectionBar();
  }
}

function renderUploadPreview() {
  const previewEl = $('#import-upload-preview');
  const actionsEl = $('#import-upload-actions');
  const summaryEl = $('#import-upload-summary');
  const commitBtn = $('#import-upload-commit');
  const dropTitle = $('#import-dropzone-title');
  if (!previewEl || !actionsEl) return;

  if (!importUploadState) {
    previewEl.classList.add('hidden');
    previewEl.textContent = '';
    actionsEl.classList.add('hidden');
    if (dropTitle) dropTitle.textContent = 'Click to choose an export file — or drag & drop here';
    return;
  }

  const { filename, sessions, selectedKeys } = importUploadState;
  if (dropTitle) dropTitle.textContent = `${filename} (${sessions.length} chat${sessions.length === 1 ? '' : 's'} detected)`;
  previewEl.classList.remove('hidden');
  actionsEl.classList.remove('hidden');
  previewEl.innerHTML = sessions.map(s => {
    const checked = selectedKeys.has(s.importKey);
    return `<div class="import-session-row ${s.alreadyImported ? 'is-imported' : ''} ${checked ? 'is-selected' : ''}">
      <label class="import-session-check">
        <input type="checkbox" data-upload-cb="${escapeHTML(s.importKey)}" ${checked ? 'checked' : ''} ${s.alreadyImported ? 'disabled' : ''}>
        <span class="import-session-main">
          <span class="import-session-top">
            <span class="import-harness-tag tag-${escapeHTML(s.harness)}">${escapeHTML(s.harnessLabel || s.harness)}</span>
            <strong class="import-session-title">${escapeHTML(s.title)}</strong>
          </span>
          ${s.preview ? `<span class="import-session-preview">${escapeHTML(s.preview)}</span>` : ''}
          <span class="import-session-meta"><span>${escapeHTML(String(s.messageCount))} msgs</span>${s.updatedAt ? `<span>${escapeHTML(formatImportDate(s.updatedAt))}</span>` : ''}</span>
        </span>
      </label>
      <div class="import-session-actions">
        ${s.alreadyImported && s.existingTaskId
          ? `<span class="import-done-pill">Imported</span><button type="button" class="button button-quiet import-open-btn" data-import-open="${escapeHTML(s.existingTaskId)}">Open ↗</button>`
          : ''}
      </div>
    </div>`;
  }).join('');

  updateUploadSelectionBar();
}

async function handleImportUploadFile(file) {
  if (!file || importCommitBusy) return;
  const seq = ++importUploadSeq;
  const fb = $('#import-upload-feedback');
  if (file.size > 16 * 1024 * 1024) {
    if (fb) fb.textContent = 'File exceeds 16 MB upload limit.';
    if ($('#import-file-input')) $('#import-file-input').value = '';
    return;
  }
  if (fb) fb.textContent = `Parsing ${file.name} locally…`;
  try {
    const content = await file.text();
    const res = await api('/api/import/upload', {
      method: 'POST',
      body: JSON.stringify({ filename: file.name, content, previewOnly: true }),
    });
    if (seq !== importUploadSeq) return;
    const selectedKeys = new Set((res.sessions || []).filter(s => !s.alreadyImported).map(s => s.importKey));
    importUploadState = { filename: file.name, content, sessions: res.sessions || [], selectedKeys };
    renderUploadPreview();
    if (fb) fb.textContent = `Detected ${res.totalFound} conversation${res.totalFound === 1 ? '' : 's'} in ${file.name}.${res.remaining ? ` The first ${res.sessions.length} are listed. Import them, then choose the file again for the next ones.` : ''}`;
  } catch (err) {
    if (seq !== importUploadSeq) return;
    importUploadState = null;
    if ($('#import-file-input')) $('#import-file-input').value = '';
    renderUploadPreview();
    if (fb) fb.textContent = err?.message || 'Could not parse export file.';
  }
}

$('#import-rescan-btn')?.addEventListener('click', () => void loadImportDiscovery());
$('#import-search-input')?.addEventListener('input', () => {
  clearTimeout(importSearchTimer);
  importSearchTimer = setTimeout(() => void loadImportDiscovery({ preserveSelection: true }), 180);
});
$('#import-harness-pills')?.addEventListener('click', (event) => {
  const btn = event.target.closest('[data-import-harness]');
  if (!btn) return;
  importHarnessFilter = btn.dataset.importHarness || '';
  void loadImportDiscovery({ preserveSelection: true });
});
$('#import-select-new')?.addEventListener('click', () => {
  for (const s of (importDiscoveryData?.sessions || [])) {
    if (!s.alreadyImported) importSelectedIds.add(s.id);
  }
  renderImportSessions();
});
$('#import-select-none')?.addEventListener('click', () => {
  importSelectedIds.clear();
  renderImportSessions();
});
$('#import-commit-btn')?.addEventListener('click', () => {
  void commitDiscoveredImport([...importSelectedIds]);
});
$('#import-sessions-list')?.addEventListener('change', (event) => {
  const cb = event.target.closest('[data-import-cb]');
  if (!cb) return;
  const id = cb.dataset.importCb;
  if (cb.checked) importSelectedIds.add(id);
  else importSelectedIds.delete(id);
  cb.closest('.import-session-row')?.classList.toggle('is-selected', cb.checked);
  updateImportSelectionBar();
});
$('#settings-pane-import')?.addEventListener('click', async (event) => {
  const openBtn = event.target.closest('[data-import-open]');
  if (openBtn) {
    const taskId = openBtn.dataset.importOpen;
    $('#settings-dialog')?.close();
    if (taskId && typeof selectTask === 'function') await selectTask(taskId);
    return;
  }
  const oneBtn = event.target.closest('[data-import-one]');
  if (oneBtn) {
    void commitDiscoveredImport([oneBtn.dataset.importOne]);
  }
});
$('#import-upload-preview')?.addEventListener('change', (event) => {
  const cb = event.target.closest('[data-upload-cb]');
  if (!cb || !importUploadState) return;
  const key = cb.dataset.uploadCb;
  if (cb.checked) importUploadState.selectedKeys.add(key);
  else importUploadState.selectedKeys.delete(key);
  cb.closest('.import-session-row')?.classList.toggle('is-selected', cb.checked);
  updateUploadSelectionBar();
});
$('#import-upload-clear')?.addEventListener('click', () => {
  if (importCommitBusy) return;
  importUploadSeq += 1;
  importUploadState = null;
  if ($('#import-file-input')) $('#import-file-input').value = '';
  if ($('#import-upload-feedback')) $('#import-upload-feedback').textContent = '';
  renderUploadPreview();
});
$('#import-upload-commit')?.addEventListener('click', async () => {
  if (!importUploadState || importCommitBusy) return;
  const selectedKeys = [...importUploadState.selectedKeys];
  if (!selectedKeys.length) return;
  const uploadSnapshot = importUploadState;
  importCommitBusy = true;
  updateImportSelectionBar();
  const fb = $('#import-upload-feedback');
  if (fb) fb.textContent = `Importing ${selectedKeys.length} chat${selectedKeys.length === 1 ? '' : 's'}…`;
  try {
    const extractMemories = Boolean($('#import-extract-memories')?.checked);
    const res = await api('/api/import/upload', {
      method: 'POST',
      body: JSON.stringify({
        filename: uploadSnapshot.filename,
        content: uploadSnapshot.content,
        selectedKeys,
        extractMemories,
      }),
    });
    const parts = [];
    if (res.importedCount) parts.push(`Imported ${res.importedCount} chat${res.importedCount === 1 ? '' : 's'}`);
    if (res.skippedCount) parts.push(`${res.skippedCount} skipped`);
    if (res.failedCount) parts.push(`${res.failedCount} failed`);
    if (res.totalMemories) parts.push(`${res.totalMemories} memories`);
    if (res.remaining > 0) parts.push(`${res.remaining} more in the file: choose it again to continue`);
    const summary = parts.join(' · ') || 'Nothing new to import.';
    if (fb) fb.textContent = summary;
    toast(summary);
    if (importUploadState === uploadSnapshot && !(res.importedCount === 0 && res.failedCount > 0)) {
      importUploadState = null;
      if ($('#import-file-input')) $('#import-file-input').value = '';
      renderUploadPreview();
    }
    if (typeof refresh === 'function') await refresh();
    await loadImportDiscovery({ preserveSelection: true });
    if (selectedKeys.length === 1 && res.importedCount === 1 && res.results?.[0]?.taskId && typeof selectTask === 'function') {
      $('#settings-dialog')?.close();
      await selectTask(res.results[0].taskId);
    }
  } catch (err) {
    if (fb) fb.textContent = err?.message || 'Upload import failed.';
    toast(err?.message || 'Upload import failed.');
  } finally {
    importCommitBusy = false;
    updateImportSelectionBar();
    renderUploadPreview();
  }
});
const importDropzone = $('#import-dropzone');
const importFileInput = $('#import-file-input');
importDropzone?.addEventListener('click', (e) => {
  if (e.target === importFileInput || importCommitBusy) return;
  importFileInput?.click();
});
importDropzone?.addEventListener('keydown', (e) => {
  if ((e.key === 'Enter' || e.key === ' ') && !importCommitBusy) { e.preventDefault(); importFileInput?.click(); }
});
importDropzone?.addEventListener('dragover', (e) => {
  e.preventDefault();
  if (!importCommitBusy) importDropzone.classList.add('is-dragover');
});
importDropzone?.addEventListener('dragleave', () => importDropzone.classList.remove('is-dragover'));
importDropzone?.addEventListener('drop', (e) => {
  e.preventDefault();
  importDropzone.classList.remove('is-dragover');
  if (importCommitBusy) return;
  const file = e.dataTransfer?.files?.[0];
  if (file) void handleImportUploadFile(file);
});
importFileInput?.addEventListener('change', (e) => {
  if (importCommitBusy) return;
  const file = e.target.files?.[0];
  if (file) void handleImportUploadFile(file);
});

/* ── 1-Click MCP Server Registry & Auto-Discovery ── */
let mcpRegistryData = null;
let mcpBusy = false;

async function loadMcpRegistry() {
  const grid = $('#mcp-catalog-grid');
  if (!grid) return;
  try {
    mcpRegistryData = await api('/api/mcp/registry');
    renderMcpRegistry();
  } catch (err) {
    const fb = $('#mcp-feedback');
    if (fb) fb.textContent = err?.message || 'Could not load MCP registry.';
  }
}

function renderMcpRegistry() {
  const connectedEl = $('#mcp-connected-list');
  const grid = $('#mcp-catalog-grid');
  const badge = $('#mcp-count-badge');
  if (!connectedEl || !grid || !mcpRegistryData) return;
  const servers = Array.isArray(mcpRegistryData.servers) ? mcpRegistryData.servers : [];
  const catalog = Array.isArray(mcpRegistryData.catalog) ? mcpRegistryData.catalog : [];
  const connectedNames = new Set(servers.map(s => s.name));
  if (badge) badge.textContent = `${servers.length} connected`;
  connectedEl.innerHTML = servers.length
    ? servers.map(s => `
      <div class="mcp-server-row">
        <div class="mcp-server-info">
          <strong>${escapeHTML(s.name)}</strong>
          <code>${escapeHTML(s.url || [s.command, ...(s.args || [])].join(' '))}</code>
          <small>${escapeHTML(s.needsCredentials ? 'Credentials unavailable — reconnect this server.' : s.credentialStorage === 'session' ? 'Credentials last until app close or Burn Bag. Reconnect after restart.' : s.credentialStorage === 'legacy-file' ? 'Legacy credentials remain in the config file. Enable OS credential storage to migrate them.' : s.credentialStorage === 'keychain' ? 'Credentials stored in the OS credential store.' : 'No saved credentials.')}</small>
        </div>
        <div class="mcp-server-actions">
          <button type="button" class="button button-quiet" data-mcp-probe="${escapeHTML(s.name)}" ${mcpBusy ? 'disabled' : ''}>Test</button>
          ${s.url ? mcpSignInButtons(s) : ''}
          ${s.envKeys?.length && !s.envKeys.includes('MCP_OAUTH_ACCESS') ? `<button type="button" class="button button-quiet" data-mcp-reconnect="${escapeHTML(s.name)}" ${mcpBusy ? 'disabled' : ''}>Reconnect</button>` : ''}
          <button type="button" class="button button-quiet" data-mcp-toggle="${escapeHTML(s.name)}" data-mcp-enabled="${s.enabled !== false ? '1' : '0'}" ${mcpBusy ? 'disabled' : ''}>${s.enabled !== false ? 'Disable' : 'Enable'}</button>
          <button type="button" class="button button-quiet" data-mcp-delete="${escapeHTML(s.name)}" ${mcpBusy ? 'disabled' : ''}>Remove</button>
        </div>
      </div>`).join('')
    : '<p class="field-help">No MCP servers connected yet. Pick one below or click Auto-Discover.</p>';

  grid.innerHTML = catalog.map(c => {
    const installed = connectedNames.has(c.id);
    return `
      <div class="mcp-catalog-card${installed ? ' is-installed' : ''}">
        <div class="mcp-catalog-head">
          <strong>${escapeHTML(c.name)}</strong>
          <span class="meta-chip">${escapeHTML(c.localOnlySafe ? 'Local' : c.category)}</span>
        </div>
        <p class="field-help">${escapeHTML(c.description)}</p>
        <div class="mcp-catalog-foot">
          <code>${escapeHTML(c.command)}</code>
          <button type="button" class="button ${installed ? 'button-quiet' : 'button-secondary'}" data-mcp-install="${escapeHTML(c.id)}" ${installed || mcpBusy ? 'disabled' : ''}>${installed ? 'Connected ✓' : '+ Connect'}</button>
        </div>
      </div>`;
  }).join('');
}

let mcpSignIn = { status: 'idle' }, mcpSignInTimer = 0;
function mcpSignInButtons(server) {
  const mine = mcpSignIn.name === server.name;
  if (mine && mcpSignIn.status === 'waiting') return `<a class="button button-primary" data-sign-in-link href="${escapeHTML(mcpSignIn.authorizationUrl)}" target="_blank" rel="noopener noreferrer">Open sign-in page</a><button type="button" class="button button-quiet" data-mcp-signin-cancel>Cancel</button>`;
  const signedIn = server.envKeys?.includes('MCP_OAUTH_ACCESS') && !server.needsCredentials;
  return `<button type="button" class="button button-quiet" data-mcp-signin="${escapeHTML(server.name)}" ${mcpBusy ? 'disabled' : ''}>${signedIn ? 'Sign in again' : 'Sign in'}</button>`;
}
async function startMcpSignIn(name, clientId = '') {
  const fb = $('#mcp-feedback');
  mcpSignIn = { status: 'idle' };
  fb.textContent = `Finding the sign-in page for "${name}"…`;
  try {
    mcpSignIn = await api(`/api/mcp/servers/${encodeURIComponent(name)}/sign-in`, { method: 'POST', body: JSON.stringify({ clientId }) });
    fb.textContent = `Open the sign-in page for "${name}" and approve access. It opens in your browser.`;
    clearTimeout(mcpSignInTimer);
    mcpSignInTimer = setTimeout(checkMcpSignIn, 1500);
  } catch (err) {
    if (err?.code === 'MCP_OAUTH_CLIENT_ID' && !clientId) {
      const id = window.prompt(`${err.message}\n\nClient ID:`, '');
      if (id?.trim()) return startMcpSignIn(name, id.trim());
    }
    fb.textContent = err?.message || 'Could not start the sign-in.';
  }
  renderMcpRegistry();
}
async function checkMcpSignIn() {
  const before = mcpSignIn, fb = $('#mcp-feedback');
  try { mcpSignIn = await api('/api/mcp/sign-in'); } catch { mcpSignInTimer = setTimeout(checkMcpSignIn, 3000); return; }
  if (['waiting', 'finishing'].includes(mcpSignIn.status)) { mcpSignInTimer = setTimeout(checkMcpSignIn, 1500); return; }
  if (mcpSignIn.status === 'signed_in') {
    const check = await api(`/api/mcp/servers/${encodeURIComponent(before.name)}/probe`, { method: 'POST', body: '{}' }).catch(err => ({ ok: false, error: err.message }));
    fb.textContent = check.ok ? `Signed in to "${before.name}": ${check.toolCount} tool${check.toolCount === 1 ? '' : 's'}.` : `Signed in to "${before.name}", but it didn't answer: ${check.error || 'no response'}`;
    await loadMcpRegistry();
  } else fb.textContent = mcpSignIn.error || 'Sign-in cancelled.';
  renderMcpRegistry();
}
$('#mcp-registry-section')?.addEventListener('click', async (event) => {
  const signInName = event.target.closest('[data-mcp-signin]')?.dataset.mcpSignin;
  if (signInName && !mcpBusy) { await startMcpSignIn(signInName); return; }
  if (event.target.closest('[data-mcp-signin-cancel]')) {
    clearTimeout(mcpSignInTimer);
    mcpSignIn = await api('/api/mcp/sign-in', { method: 'DELETE', body: '{}' }).catch(() => ({ status: 'idle' }));
    $('#mcp-feedback').textContent = 'Sign-in cancelled.';
    renderMcpRegistry();
    return;
  }
  const installId = event.target.closest('[data-mcp-install]')?.dataset.mcpInstall;
  const probeName = event.target.closest('[data-mcp-probe]')?.dataset.mcpProbe;
  const reconnectName = event.target.closest('[data-mcp-reconnect]')?.dataset.mcpReconnect;
  const toggleBtn = event.target.closest('[data-mcp-toggle]');
  const delName = event.target.closest('[data-mcp-delete]')?.dataset.mcpDelete;
  const discoverBtn = event.target.closest('#mcp-discover-btn');
  if (!installId && !probeName && !reconnectName && !toggleBtn && !delName && !discoverBtn) return;
  if (mcpBusy) return;
  const fb = $('#mcp-feedback');
  let customPayload = null;
  if (reconnectName) {
    const server = mcpRegistryData?.servers?.find(s => s.name === reconnectName);
    if (!server?.envKeys?.length) return;
    const env = {};
    for (const key of server.envKeys) {
      const value = window.prompt(`Reconnect ${server.name}: enter ${key}`, '');
      if (value === null || !value.trim()) return;
      env[key] = value.trim();
    }
    customPayload = { env };
  }
  if (installId && mcpRegistryData?.catalog) {
    const entry = mcpRegistryData.catalog.find(c => c.id === installId);
    if (entry && Array.isArray(entry.envKeys) && entry.envKeys.length) {
      const env = {};
      for (const key of entry.envKeys) {
        const val = window.prompt(`Enter ${key} for ${entry.name} MCP server:`, '');
        if (val === null) return;
        if (val.trim()) env[key] = val.trim();
      }
      customPayload = { id: installId, env };
    } else if (entry && (installId === 'sqlite' || installId === 'postgres' || installId === 'filesystem')) {
      const defaultArg = entry.args?.[entry.args.length - 1] || '.';
      const label = installId === 'postgres' ? 'PostgreSQL connection URL' : installId === 'sqlite' ? 'SQLite database path' : 'Allowed root folder path';
      const val = window.prompt(`Configure ${label} for ${entry.name}:`, defaultArg);
      if (val === null) return;
      const nextArgs = [...(entry.args || [])];
      if (val.trim() && nextArgs.length) nextArgs[nextArgs.length - 1] = val.trim();
      customPayload = { id: installId, args: nextArgs };
    }
  }
  mcpBusy = true;
  renderMcpRegistry();
  try {
    if (installId) {
      const res = await api('/api/mcp/servers', { method: 'POST', body: JSON.stringify(customPayload || { id: installId }) });
      if (mcpRegistryData && Array.isArray(res.servers)) mcpRegistryData.servers = res.servers;
      if (fb) fb.textContent = `Connected MCP server "${installId}".`;
      toast(`Connected ${installId} MCP server.`);
    } else if (reconnectName) {
      const res = await api(`/api/mcp/servers/${encodeURIComponent(reconnectName)}`, { method: 'PATCH', body: JSON.stringify(customPayload) });
      if (mcpRegistryData && Array.isArray(res.servers)) mcpRegistryData.servers = res.servers;
      if (fb) fb.textContent = `Reconnected MCP server "${reconnectName}".`;
      toast(`Reconnected ${reconnectName} MCP server.`);
    } else if (probeName) {
      if (fb) fb.textContent = `Testing "${probeName}"…`;
      const res = await api(`/api/mcp/servers/${encodeURIComponent(probeName)}/probe`, { method: 'POST', body: '{}' });
      const msg = res.ok
        ? `"${probeName}" healthy — ${res.toolCount} tool${res.toolCount === 1 ? '' : 's'} discovered.`
        : `"${probeName}" probe failed: ${res.error || 'no response'}`;
      if (fb) fb.textContent = msg;
      toast(msg);
    } else if (toggleBtn) {
      const name = toggleBtn.dataset.mcpToggle;
      const nextEnabled = toggleBtn.dataset.mcpEnabled !== '1';
      const res = await api(`/api/mcp/servers/${encodeURIComponent(name)}`, { method: 'PATCH', body: JSON.stringify({ enabled: nextEnabled }) });
      if (mcpRegistryData && Array.isArray(res.servers)) mcpRegistryData.servers = res.servers;
      toast(`${nextEnabled ? 'Enabled' : 'Disabled'} ${name} MCP server.`);
    } else if (delName) {
      const res = await api(`/api/mcp/servers/${encodeURIComponent(delName)}`, { method: 'DELETE', body: '{}' });
      if (mcpRegistryData && Array.isArray(res.servers)) mcpRegistryData.servers = res.servers;
      toast(`Removed ${delName} MCP server.`);
    } else if (discoverBtn) {
      const res = await api('/api/mcp/discover', { method: 'POST', body: '{}' });
      if (mcpRegistryData && Array.isArray(res.servers)) mcpRegistryData.servers = res.servers;
      const count = res.importedMcpCount ?? res.totalDiscoveredMcp ?? 0;
      const msg = count ? `Auto-discovered ${count} MCP server${count === 1 ? '' : 's'} from local configs.` : 'No new MCP servers found in Claude/Cursor configs.';
      if (fb) fb.textContent = msg;
      toast(msg);
    }
  } catch (err) {
    if (fb) fb.textContent = err?.message || 'MCP action failed.';
    toast(err?.message || 'MCP action failed.');
  } finally {
    mcpBusy = false;
    renderMcpRegistry();
  }
});
$('#mcp-remote-form')?.addEventListener('submit', async event => {
  event.preventDefault();
  if (mcpBusy) return;
  const fb = $('#mcp-feedback'), button = $('#mcp-remote-add'), tokenField = $('#mcp-remote-token');
  const name = $('#mcp-remote-name').value.trim(), url = $('#mcp-remote-url').value.trim(), token = tokenField.value.trim();
  mcpBusy = true;
  button.disabled = true;
  renderMcpRegistry();
  try {
    const res = await api('/api/mcp/servers', { method: 'POST', body: JSON.stringify({
      name, url, ...(token ? { headers: { Authorization: 'Bearer ${MCP_TOKEN}' }, env: { MCP_TOKEN: token } } : {}),
    }) });
    if (mcpRegistryData && Array.isArray(res.servers)) mcpRegistryData.servers = res.servers;
    // Saving is not proof it works, so check the connection before saying so.
    const check = await api(`/api/mcp/servers/${encodeURIComponent(res.server.name)}/probe`, { method: 'POST', body: '{}' });
    if (check.ok) event.target.reset();
    fb.textContent = check.ok
      ? `Connected "${res.server.name}": ${check.toolCount} tool${check.toolCount === 1 ? '' : 's'}.`
      : `Saved "${res.server.name}", but it didn't answer: ${check.error || 'no response'}`;
  } catch (err) {
    fb.textContent = err?.message || 'Could not add this server.';
  } finally {
    tokenField.value = '';
    mcpBusy = false;
    button.disabled = false;
    renderMcpRegistry();
  }
});
document.addEventListener('click', (event) => {
  if (event.target.closest('[data-settings-tab="tools"], #settings-open')) {
    if (!mcpRegistryData) void loadMcpRegistry();
  }
});

