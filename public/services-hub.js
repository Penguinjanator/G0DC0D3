/* G0DC0D3 Services Hub, Providers, Overseer & Sidebar Controller (split from app.js) */
'use strict';

async function loadDirectProviderCatalog(provider, force = false) {
  if (!Object.hasOwn(directCatalogs, provider)) return;
  if (force) {
    directCatalogRefreshBusy[provider] = true;
    renderDirectProviderCatalog(provider);
  }
  try {
    directCatalogs[provider] = await api(`/api/providers/catalog?provider=${encodeURIComponent(provider)}${force ? '&refresh=1' : ''}`);
  } catch (error) {
    directCatalogs[provider] = { ...directCatalogs[provider], warning: error.message };
  } finally {
    if (force) directCatalogRefreshBusy[provider] = false;
  }
  renderDirectProviderCatalog(provider);
  if ($('#model-picker')?.open) renderModelPicker();
  if ($('#settings-dialog')?.open) renderModelSettings();
}

function renderDirectProviderCatalog(provider) {
  const cat = directCatalogs[provider];
  const section = $(`#${provider}-browser`);
  if (!section || !cat) return;
  section.hidden = !cat.connected;
  if (!cat.connected) return;
  const refreshBtn = $(`#${provider}-refresh`);
  if (refreshBtn) {
    refreshBtn.disabled = Boolean(directCatalogRefreshBusy[provider]);
    refreshBtn.textContent = directCatalogRefreshBusy[provider] ? 'Refreshing…' : 'Refresh catalog';
  }
  const registeredSet = new Set(
    state.providers
      .filter(p => p.id?.startsWith(`${provider}:`) && p.available !== false)
      .map(p => p.model)
      .filter(Boolean)
  );
  const models = Array.isArray(cat.models) ? cat.models : [];
  const addedCount = registeredSet.size || (cat.registered?.length || 0);
  const label = cat.label || humanize(provider);
  setText(`#${provider}-count`, [
    `${models.length} models on ${label}`,
    `${addedCount} pinned`,
    cat.warning
  ].filter(Boolean).join(' · '));
  const query = (directCatalogFilters[provider] || '').trim().toLowerCase();
  const filtered = query
    ? models.filter(m => `${m.name || ''} ${m.model || ''} ${m.id || ''}`.toLowerCase().includes(query))
    : models;
  const limit = 60;
  const visible = filtered.slice(0, limit);
  const listEl = $(`#${provider}-list`);
  if (!listEl) return;
  if (!visible.length) {
    listEl.innerHTML = `<p class="field-help">${query ? `No matching ${escapeHTML(label)} models. You can still paste any slug in “Add any model ID”.` : `No ${escapeHTML(label)} models loaded yet. Click Refresh catalog.`}</p>`;
    return;
  }
  const rows = visible.map(m => {
    const isAdded = registeredSet.has(m.model);
    const busy = directCatalogBusyModel === `${provider}:${m.model}` || openrouterBusyModel === m.model;
    const ctx = formatOpenRouterContext(m.meta?.contextWindow);
    const metaParts = [m.model, m.meta?.tier ? `Est. ${m.meta.tier}·${m.meta.intelligence}` : '', ctx ? `${ctx} ctx` : '', m.curated ? 'Recommended' : ''].filter(Boolean).join(' · ');
    const actions = isAdded
      ? `<button type="button" class="button button-secondary openrouter-row-btn" data-direct-use="${escapeHTML(m.id)}" ${busy || routeBusy ? 'disabled' : ''}>Use</button>${addedCount > 1 ? `<button type="button" class="button button-quiet openrouter-row-btn" data-direct-remove="${escapeHTML(m.model)}" data-direct-provider="${escapeHTML(provider)}" ${busy ? 'disabled' : ''}>Remove</button>` : ''}`
      : `<button type="button" class="button button-secondary openrouter-row-btn" data-direct-add="${escapeHTML(m.model)}" data-direct-provider="${escapeHTML(provider)}" ${busy ? 'disabled' : ''}>${busy ? 'Adding…' : '+ Add'}</button>`;
    return `<div class="openrouter-row ${isAdded ? 'is-added' : ''}"><div class="openrouter-row-info"><strong>${modelBrandSvg(m, 14)}<span>${escapeHTML(m.name || m.model)}</span></strong><small>${escapeHTML(metaParts)}</small></div><div class="openrouter-row-actions">${actions}</div></div>`;
  }).join('');
  const tail = filtered.length > limit ? `<p class="field-help openrouter-list-more">Showing ${limit} of ${filtered.length} matching models — type to narrow the list.</p>` : '';
  listEl.innerHTML = rows + tail;
}

function renderDirectProviderCatalogs() {
  for (const key of DIRECT_CATALOG_KEYS) renderDirectProviderCatalog(key);
}

let apiToggleBusy = null;
let expandedApiProvider = null;
let apiKeyUpdateBusy = null;

function renderApiToggles() {
  const section = $('#api-toggles-section');
  if (!section) return;
  const profiles = Array.isArray(state.connectedApiProviders) ? state.connectedApiProviders : [];
  if (expandedApiProvider && !profiles.some(p => p.provider === expandedApiProvider)) {
    expandedApiProvider = null;
  }
  const liveCliAll = liveProviders().filter(p => ['codex', 'claude', 'antigravity-cli', 'gemini-cli', 'copilot-cli', 'grok-cli'].includes(p.kind));
  const cliGrouped = new Map();
  for (const p of liveCliAll) {
    const baseId = String(p.id || '').split(':')[0];
    if (!cliGrouped.has(baseId)) cliGrouped.set(baseId, { id: baseId, kind: p.kind, count: 0, primaryLabel: '' });
    const entry = cliGrouped.get(baseId);
    if (p.id.includes(':')) entry.count += 1;
    else entry.primaryLabel = p.label || baseId;
  }
  const liveCli = [...cliGrouped.values()].map(entry => ({
    ...entry,
    count: Math.max(1, entry.count),
    name: entry.kind === 'codex' ? 'OpenAI Codex' : entry.kind === 'claude' ? 'Claude Code' : entry.kind === 'antigravity-cli' ? 'Google Antigravity (agy)' : entry.kind === 'grok-cli' ? 'Grok (xAI)' : entry.kind === 'gemini-cli' ? 'Gemini CLI (Legacy)' : entry.kind === 'copilot-cli' ? 'GitHub Copilot' : (entry.primaryLabel || entry.id),
  }));
  const liveLocal = liveProviders().filter(p => p.tier === 'local' || String(p.id || '').startsWith('local:'));
  section.hidden = profiles.length === 0 && liveCli.length === 0 && liveLocal.length === 0;
  if (section.hidden) return;
  const activeApiCount = profiles.filter(p => p.enabled !== false).length;
  const totalCount = profiles.length + liveCli.length + (liveLocal.length ? 1 : 0);
  const activeCount = activeApiCount + liveCli.length + (liveLocal.length ? 1 : 0);
  const apiRows = profiles.map(p => {
    const enabled = p.enabled !== false;
    const busy = apiToggleBusy === p.provider || apiKeyUpdateBusy === p.provider;
    const isExpanded = expandedApiProvider === p.provider;
    const provEsc = escapeHTML(p.provider);
    const labelEsc = escapeHTML(p.label || humanize(p.provider));
    const count = Number(p.modelCount ?? p.models?.length ?? 0);
    const directCat = directCatalogs[p.provider];
    const catalogNote = p.provider === 'openrouter' && enabled && openrouterCatalog.models.length > count
      ? `${openrouterCatalog.models.length} catalog · ${count} pinned`
      : directCat?.connected && enabled && directCat.models.length > count
        ? `${directCat.models.length} catalog · ${count} pinned`
        : p.provider === 'venice' && enabled && veniceCatalog.models.length > count
          ? `${veniceCatalog.models.length} catalog`
          : `${count} ${count === 1 ? 'model' : 'models'}`;
    const storageLabel = p.storage === 'keychain' ? 'Local Vault' : p.storage === 'env' ? 'Env' : 'Session';
    const keyBadge = p.keyHint ? ` · ${p.keyHint}` : '';
    const meta = enabled
      ? `${catalogNote} · ${storageLabel}${keyBadge}`
      : `Paused (${count} ${count === 1 ? 'model' : 'models'} hidden · key kept in ${storageLabel.toLowerCase()})`;
    const canRefreshCatalog = enabled && (p.provider === 'openrouter' || p.provider === 'venice' || Object.hasOwn(directCatalogs, p.provider));
    const probe = isExpanded && enabled && state.providers.find(item =>
      item.available !== false && item.id.startsWith(p.provider + ':') && p.models?.includes(item.model) && isProviderPrivacyAllowed(item));
    const drawerHtml = isExpanded ? `<div class="api-provider-drawer" data-api-provider-drawer="${provEsc}">
      <div class="api-provider-meta-row">
        ${p.endpoint ? `<span class="api-provider-meta-chip" title="${escapeHTML(p.endpoint)}">${escapeHTML(p.endpoint.replace(/^https?:\/\//, ''))}</span>` : ''}
        <span class="api-provider-meta-chip">${escapeHTML(storageLabel)}${p.keyHint ? ` · ${escapeHTML(p.keyHint)}` : ''}</span>
      </div>
      ${probe ? `<div class="api-check">
        <button type="button" class="button button-secondary" data-check-api="${escapeHTML(probe.id)}" data-check-model="${escapeHTML(probe.model)}">Test connection</button>
        <small role="status">Send “Reply with OK.” to ${escapeHTML(probe.model)}. Uses provider quota.</small>
      </div>` : ''}
      <form class="api-provider-key-form" data-update-api-key-form="${provEsc}">
        <input type="password" class="api-provider-key-input" placeholder="Paste new ${labelEsc} API key to rotate…" autocomplete="off" spellcheck="false" maxlength="512" aria-label="New ${labelEsc} API key" ${busy ? 'disabled' : ''}>
        <button type="submit" class="button button-secondary svc-action-btn" ${busy ? 'disabled' : ''}>${apiKeyUpdateBusy === p.provider ? 'Updating…' : 'Update key'}</button>
      </form>
      <div class="api-provider-drawer-actions">
        ${canRefreshCatalog ? `<button type="button" class="button button-quiet svc-action-btn" data-refresh-api-catalog="${provEsc}" ${busy ? 'disabled' : ''}>Refresh catalog</button>` : ''}
        ${p.canRemoveKey ? `<button type="button" class="button button-quiet svc-action-btn api-provider-remove-btn" data-remove-api-key="${provEsc}" ${busy ? 'disabled' : ''}>Remove saved key</button>` : `<span class="field-help api-provider-env-note">Configured via ${escapeHTML(p.apiKeyEnv || 'environment')}. Paste a key above to override in Local Vault.</span>`}
      </div>
    </div>` : '';
    return `<div class="api-toggle-card ${enabled ? '' : 'is-disabled'}${isExpanded ? ' is-expanded' : ''}">
      <div class="api-toggle-row ${enabled ? '' : 'is-disabled'}">
        <div class="api-toggle-info">
          <span class="api-toggle-title"><span class="svc-dot ${enabled ? 'svc-connected' : 'svc-muted'}" aria-hidden="true"></span>${modelBrandSvg({ id: `${p.provider}:`, label: p.label || p.provider }, 13)}<span>${labelEsc}</span></span>
          <span class="api-toggle-meta">${escapeHTML(meta)}</span>
        </div>
        <div class="api-toggle-controls">
          <button type="button" class="button button-quiet svc-action-btn api-provider-settings-btn" data-expand-api-provider="${provEsc}" aria-expanded="${isExpanded ? 'true' : 'false'}" title="Update API key or manage ${labelEsc} settings">${isExpanded ? 'Close' : 'Settings'}</button>
          <button type="button" class="api-switch" role="switch" aria-checked="${enabled ? 'true' : 'false'}" data-toggle-api-provider="${provEsc}" data-toggle-enabled="${enabled ? 'false' : 'true'}" ${busy ? 'disabled' : ''}>
            <span class="api-switch-track" aria-hidden="true"><span class="api-switch-thumb"></span></span>
            <span>${apiToggleBusy === p.provider ? 'Saving…' : enabled ? 'Active' : 'Disabled'}</span>
          </button>
        </div>
      </div>
      ${drawerHtml}
    </div>`;
  });
  const cliRows = liveCli.map(p => `<div class="api-toggle-row">
    <div class="api-toggle-info">
      <span class="api-toggle-title"><span class="svc-dot svc-connected" aria-hidden="true"></span>${modelBrandSvg({ id: p.id, label: p.name }, 13)}<span>${escapeHTML(p.name)}</span></span>
      <span class="api-toggle-meta">${p.count} ${p.count === 1 ? 'model' : 'models'} · CLI subscription · active</span>
    </div>
    <button type="button" class="button button-quiet svc-action-btn" data-disconnect-cli-quick="${escapeHTML(p.id)}" ${connectionBusy ? 'disabled' : ''}>Disconnect</button>
  </div>`);
  const localRows = liveLocal.length ? [`<div class="api-toggle-row">
    <div class="api-toggle-info">
      <span class="api-toggle-title"><span class="svc-dot svc-connected" aria-hidden="true"></span>${modelBrandSvg('ollama', 13)}<span>Local Models</span></span>
      <span class="api-toggle-meta">${liveLocal.length} on-device ${liveLocal.length === 1 ? 'model' : 'models'} (${escapeHTML(liveLocal.map(p => p.model || p.label).slice(0, 2).join(', '))})</span>
    </div>
    <span class="svc-status-pill svc-connected">Local</span>
  </div>`] : [];
  section.innerHTML = `<div class="settings-card-head">
    <h4>Active Providers &amp; APIs</h4>
    <p>${activeCount} of ${totalCount} connected provider${totalCount === 1 ? '' : 's'} active. Toggle any API off to hide its models from the picker &amp; routing without deleting your saved key.</p>
  </div><div class="api-toggles-list">${[...apiRows, ...cliRows, ...localRows].join('')}</div>`;
}

async function toggleApiProvider(provider, enabled) {
  if (!provider || apiToggleBusy) return;
  apiToggleBusy = provider;
  renderApiToggles();
  try {
    const res = await api('/api/providers/profile', {
      method: 'PATCH',
      body: JSON.stringify({ provider, enabled: Boolean(enabled) }),
    });
    if (Array.isArray(res.connectedApiProviders)) state.connectedApiProviders = res.connectedApiProviders;
    if ('openrouterConnectionId' in res) state.openrouterConnectionId = res.openrouterConnectionId;
    if ('veniceConnectionId' in res) state.veniceConnectionId = res.veniceConnectionId;
    if (provider === 'openrouter') {
      if (enabled) await loadOpenRouterCatalog(true);
      else openrouterCatalog = { connected: false, models: [], registered: [], warning: '' };
    } else if (provider === 'venice') {
      if (enabled) await loadVeniceCatalog(true);
      else veniceCatalog = { connected: false, models: [], warning: '' };
    } else if (Object.hasOwn(directCatalogs, provider)) {
      if (enabled) await loadDirectProviderCatalog(provider, true);
      else directCatalogs[provider] = { connected: false, models: [], registered: [], warning: '' };
    }
    await refresh();
    if (!enabled && preferredProvider && !state.providers.some(p => p.id === preferredProvider && p.available !== false)) {
      const nextActive = state.providers.find(p => p.available !== false && p.kind !== 'scripted');
      preferredProvider = nextActive?.id || '';
      try {
        if (preferredProvider) localStorage.setItem('g0dc0d3.preferredProvider', preferredProvider);
        else localStorage.removeItem('g0dc0d3.preferredProvider');
      } catch {}
    }
    renderComposer();
    if ($('#settings-dialog')?.open) {
      await Promise.all([loadServices(true), loadModelGroups(selectedModelSort)]);
      renderModelSettings();
    }
    if ($('#model-picker')?.open) renderModelPicker();
    const name = res.label || humanize(provider);
    const msg = enabled ? `Enabled ${name}.` : `Disabled ${name} (saved key kept).`;
    setModelFeedback(msg);
    toast(msg);
  } catch (error) {
    setModelFeedback(error.message, true);
    toast(error.message);
  } finally {
    apiToggleBusy = null;
    renderApiToggles();
    renderServicesHub();
  }
}

async function updateApiProviderKey(provider, key) {
  const cleanProvider = String(provider || '').trim().toLowerCase();
  const cleanKey = String(key || '').trim();
  if (!cleanProvider || apiKeyUpdateBusy) return;
  if (!cleanKey) {
    toast('Paste a new API key first.');
    return;
  }
  apiKeyUpdateBusy = cleanProvider;
  renderApiToggles();
  try {
    const res = await api('/api/providers/key', {
      method: 'POST',
      body: JSON.stringify({ provider: cleanProvider, key: cleanKey }),
    });
    if (Array.isArray(res.connectedApiProviders)) state.connectedApiProviders = res.connectedApiProviders;
    if (cleanProvider === 'openrouter') await loadOpenRouterCatalog(true);
    else if (cleanProvider === 'venice') await loadVeniceCatalog(true);
    else if (Object.hasOwn(directCatalogs, cleanProvider)) await loadDirectProviderCatalog(cleanProvider, true);
    await refresh();
    renderComposer();
    if ($('#settings-dialog')?.open) {
      await Promise.all([loadServices(true), loadModelGroups(selectedModelSort)]);
      renderModelSettings();
    }
    if ($('#model-picker')?.open) renderModelPicker();
    const label = state.connectedApiProviders.find(p => p.provider === cleanProvider)?.label || humanize(cleanProvider);
    const msg = `Updated ${label} API key (${res.storage === 'keychain' ? 'saved to Local Vault' : 'session only'}).`;
    setModelFeedback(msg);
    toast(msg);
  } catch (error) {
    setModelFeedback(error.message || 'Could not update API key.', true);
    toast(error.message || 'Could not update API key.');
  } finally {
    apiKeyUpdateBusy = null;
    renderApiToggles();
    renderServicesHub();
  }
}

async function removeApiProviderKey(provider) {
  const cleanProvider = String(provider || '').trim().toLowerCase();
  if (!cleanProvider || apiKeyUpdateBusy) return;
  const profile = state.connectedApiProviders.find(p => p.provider === cleanProvider);
  const label = profile?.label || humanize(cleanProvider);
  if (!window.confirm(`Remove the saved ${label} API key from Local Vault?`)) return;
  apiKeyUpdateBusy = cleanProvider;
  renderApiToggles();
  try {
    const res = await api('/api/providers/key', {
      method: 'DELETE',
      body: JSON.stringify({ provider: cleanProvider }),
    });
    if (Array.isArray(res.connectedApiProviders)) state.connectedApiProviders = res.connectedApiProviders;
    if ('openrouterConnectionId' in res) state.openrouterConnectionId = res.openrouterConnectionId;
    if ('veniceConnectionId' in res) state.veniceConnectionId = res.veniceConnectionId;
    if (cleanProvider === 'openrouter') openrouterCatalog = { connected: false, models: [], registered: [], warning: '' };
    else if (cleanProvider === 'venice') veniceCatalog = { connected: false, models: [], warning: '' };
    else if (Object.hasOwn(directCatalogs, cleanProvider)) directCatalogs[cleanProvider] = { connected: false, models: [], registered: [], warning: '' };
    if (expandedApiProvider === cleanProvider) expandedApiProvider = null;
    await refresh();
    if (preferredProvider && !state.providers.some(p => p.id === preferredProvider && p.available !== false)) {
      const nextActive = state.providers.find(p => p.available !== false && p.kind !== 'scripted');
      preferredProvider = nextActive?.id || '';
      try {
        if (preferredProvider) localStorage.setItem('g0dc0d3.preferredProvider', preferredProvider);
        else localStorage.removeItem('g0dc0d3.preferredProvider');
      } catch {}
    }
    renderComposer();
    if ($('#settings-dialog')?.open) {
      await Promise.all([loadServices(true), loadModelGroups(selectedModelSort)]);
      renderModelSettings();
    }
    if ($('#model-picker')?.open) renderModelPicker();
    const msg = `Removed saved ${label} API key.`;
    setModelFeedback(msg);
    toast(msg);
  } catch (error) {
    setModelFeedback(error.message || 'Could not remove API key.', true);
    toast(error.message || 'Could not remove API key.');
  } finally {
    apiKeyUpdateBusy = null;
    renderApiToggles();
    renderServicesHub();
  }
}

function renderCustomModelForm() {
  const wrap = $('#custom-model-setup');
  const select = $('#custom-model-provider');
  if (!wrap || !select) return;
  const connected = (Array.isArray(state.connectedApiProviders) ? state.connectedApiProviders : []).filter(c => c.enabled !== false);
  wrap.hidden = connected.length === 0;
  if (!connected.length) return;
  const prev = select.value;
  const key = JSON.stringify(connected.map(c => [c.provider, c.label]));
  if (settingsListContents.get(select) !== key) {
    select.replaceChildren(...connected.map(c => new Option(c.label, c.provider)));
    settingsListContents.set(select, key);
  }
  if (connected.some(c => c.provider === prev)) select.value = prev;
  else if (connected.some(c => c.provider === 'openrouter')) select.value = 'openrouter';
}
async function addProviderModel(provider, model, { select = false, feedbackEl = null } = {}) {
  const slug = String(model || '').trim();
  if (!slug) throw new Error('Enter a model ID.');
  openrouterBusyModel = slug;
  directCatalogBusyModel = `${provider}:${slug}`;
  renderOpenRouterCatalog();
  renderDirectProviderCatalogs();
  try {
    const result = await api('/api/providers/models', { method: 'POST', body: JSON.stringify({ provider, models: [slug] }) });
    if (Array.isArray(result.connectedApiProviders)) state.connectedApiProviders = result.connectedApiProviders;
    await refresh();
    if (provider === 'openrouter') await loadOpenRouterCatalog();
    else if (Object.hasOwn(directCatalogs, provider)) await loadDirectProviderCatalog(provider);
    if ($('#settings-dialog')?.open) {
      await Promise.all([loadServices(), loadModelGroups(selectedModelSort)]);
      renderModelSettings();
    }
    const newId = result.added?.[0] || `${provider}:${slug.replaceAll('/', '-')}`;
    if (select) await selectModel(newId);
    if (feedbackEl) {
      $(feedbackEl)?.classList.remove('error');
      setText(feedbackEl, `Added ${slug} to ${humanize(provider)}.`);
    }
    toast(`Added ${slug} (${humanize(provider)}).`);
    return newId;
  } catch (error) {
    if (feedbackEl) {
      $(feedbackEl)?.classList.add('error');
      setText(feedbackEl, error.message);
    }
    throw error;
  } finally {
    openrouterBusyModel = null;
    directCatalogBusyModel = null;
    renderOpenRouterCatalog();
    renderDirectProviderCatalogs();
  }
}
async function removeProviderModel(provider, model) {
  const slug = String(model || '').trim();
  if (!slug) return;
  openrouterBusyModel = slug;
  directCatalogBusyModel = `${provider}:${slug}`;
  renderOpenRouterCatalog();
  renderDirectProviderCatalogs();
  try {
    const result = await api('/api/providers/models', { method: 'DELETE', body: JSON.stringify({ provider, models: [slug] }) });
    if (Array.isArray(result.connectedApiProviders)) state.connectedApiProviders = result.connectedApiProviders;
    await refresh();
    if (provider === 'openrouter') await loadOpenRouterCatalog();
    else if (Object.hasOwn(directCatalogs, provider)) await loadDirectProviderCatalog(provider);
    if ($('#settings-dialog')?.open) {
      await Promise.all([loadServices(), loadModelGroups(selectedModelSort)]);
      renderModelSettings();
    }
    toast(`Removed ${slug}.`);
  } catch (error) {
    toast(error.message);
  } finally {
    openrouterBusyModel = null;
    directCatalogBusyModel = null;
    renderOpenRouterCatalog();
    renderDirectProviderCatalogs();
  }
}
let selectedModelGroupId = 'flagship-waterfall';
let selectedModelSort = '';
let modelGroupBusy = false;
let catalogRefreshBusy = false;
let servicesData = null;
let servicesBusy = false;
let servicesLoadedOnce = false;
const customWaterfallOrder = new Map();

function serviceStatusClass(status) {
  if (status === 'connected') return 'svc-connected';
  if (status === 'ready') return 'svc-ready';
  if (status === 'signin') return 'svc-signin';
  if (status === 'blocked') return 'svc-blocked';
  return 'svc-muted';
}

function updateHeaderServicesBadge() {
  const btn = $('#header-services-btn');
  const dot = $('#header-services-dot');
  const label = $('#header-services-label');
  if (!dot || !label) return;
  const summary = servicesData?.summary;
  const liveCount = liveProviders().length;
  if (!summary) {
    label.textContent = liveCount ? String(liveCount) : 'Connect';
    dot.className = `svc-dot ${liveCount ? 'svc-connected' : 'svc-signin'}`;
    const tip = liveCount ? `${liveCount} AI provider${liveCount === 1 ? '' : 's'} online — click to manage` : 'Connect an AI API key, CLI login, or local model';
    btn?.setAttribute('aria-label', tip);
    return;
  }
  const aiCount = Number(summary.connectedAiCount || 0);
  const parts = [`${aiCount} AI provider${aiCount === 1 ? '' : 's'} online`];
  if (summary.connectedDevtools) parts.push(`${summary.connectedDevtools} dev tool${summary.connectedDevtools === 1 ? '' : 's'}`);
  if (summary.githubAuthenticated && summary.githubAccount) parts.push(`gh @${summary.githubAccount}`);
  label.textContent = aiCount > 0 ? String(aiCount) : 'Connect';
  const tip = aiCount > 0 ? `${parts.join(' · ')} — click to manage` : 'Connect an AI API key, CLI login, or local model';
  btn?.setAttribute('aria-label', tip);
  dot.className = `svc-dot ${aiCount > 0 ? 'svc-connected' : 'svc-signin'}`;
}

let servicesPendingForce = null;
async function loadServices(force = false) {
  if (servicesBusy) {
    servicesPendingForce = Boolean(servicesPendingForce || force);
    return;
  }
  servicesBusy = true;
  if ($('#settings-dialog')?.open) renderServicesHub();
  try {
    servicesData = await api(`/api/services${force ? '?refresh=1' : ''}`);
    servicesLoadedOnce = true;
    updateHeaderServicesBadge();
    renderServicesHub();
  } catch (error) {
    if ($('#connected-services-hub')) {
      $('#connected-services-hub').innerHTML = `<p class="field-help">${escapeHTML(error.message)}</p>`;
    }
  } finally {
    servicesBusy = false;
    if ($('#settings-dialog')?.open) renderServicesHub();
    if (servicesPendingForce !== null) {
      const nextForce = servicesPendingForce;
      servicesPendingForce = null;
      void loadServices(nextForce);
    }
  }
}

function renderServiceTile(svc) {
  const cls = serviceStatusClass(svc.status);
  const zdrBadge = svc.zdr?.label
    ? `<span class="zdr-badge ${(svc.zdr.zdrClass === 'local-only' || svc.zdr.zdrClass === 'local-lan') ? 'zdr-local' : svc.zdr.zdrClass === 'native-zdr' ? 'zdr-native' : svc.zdr.zdrClass === 'zdr-enforced' ? 'zdr-routed' : svc.zdr.zdrClass === 'no-store' ? 'zdr-nostore' : 'zdr-terms'}">${escapeHTML(svc.zdr.label)}</span>`
    : '';
  let action = '';
  if (svc.category === 'subscription' && svc.status === 'ready') {
    action = `<button type="button" class="button button-secondary svc-action-btn" data-service-connect="${escapeHTML(svc.id)}" ${connectionBusy ? 'disabled' : ''}>Review connection</button>`;
  } else if (svc.category === 'api' && svc.status === 'unconfigured') {
    action = `<button type="button" class="button button-quiet svc-action-btn" data-service-add-key="${escapeHTML(svc.id)}">Add key</button>`;
  } else if (svc.category === 'api' && svc.connected) {
    const nextOn = !svc.enabled;
    action = `<button type="button" class="button ${nextOn ? 'button-secondary' : 'button-quiet'} svc-action-btn" data-toggle-api-provider="${escapeHTML(svc.id)}" data-toggle-enabled="${nextOn ? 'true' : 'false'}" ${apiToggleBusy === svc.id ? 'disabled' : ''}>${nextOn ? 'Enable' : 'Disable'}</button>`;
  } else if (svc.id === 'local-inference' && svc.status !== 'connected') {
    action = '<button type="button" class="button button-quiet svc-action-btn" data-service-add-local>Add model</button>';
  }
  const extraTag = svc.model
    ? `<span class="meta-chip">${escapeHTML(svc.model)}</span>`
    : svc.version
      ? `<span class="meta-chip">${escapeHTML(svc.version)}</span>`
      : svc.billing
        ? `<span class="meta-chip">${escapeHTML(svc.billing)}</span>`
        : '';
  return `<article class="service-tile ${cls}" title="${escapeHTML(svc.detail || '')}">
    <div class="service-tile-top">
      <div class="service-tile-name"><span class="svc-dot ${cls}" aria-hidden="true"></span>${modelBrandSvg({ id: svc.id || svc.provider || '', model: svc.model || '', label: svc.name || '' }, 13)}<strong>${escapeHTML(svc.name)}</strong></div>
      <span class="svc-status-pill ${cls}">${escapeHTML(svc.statusLabel)}</span>
    </div>
    <p class="service-tile-detail">${escapeHTML(svc.detail || '')}</p>
    <div class="service-tile-foot">
      <span class="service-tile-tags">${extraTag}${zdrBadge}</span>
      ${action}
    </div>
  </article>`;
}

function renderServicesHub() {
  const container = $('#connected-services-hub');
  if (!container) return;
  if (!servicesData) {
    container.innerHTML = `<div class="services-hub-head"><div><h3>Connected Coding &amp; AI Services</h3><p class="field-help">Checking Claude Code, Codex, Gemini CLI, GitHub Copilot, GitHub (gh), Git, Ollama, and API keys…</p></div></div>`;
    return;
  }
  const wasOpen = Boolean(container.querySelector('.services-disclosure')?.open);
  const s = servicesData.summary || {};
  const summaryBits = [
    `${s.connectedSubscriptions || 0} CLI sub${s.connectedSubscriptions === 1 ? '' : 's'}`,
    `${s.connectedApis || 0} API${s.connectedApis === 1 ? '' : 's'}`,
    `${s.localModelCount || 0} local`,
    s.githubAuthenticated ? `GitHub @${s.githubAccount || 'signed-in'}` : 'GitHub sign-in not checked'
  ];
  const allSvcs = [
    ...(servicesData.subscriptions || []),
    ...(servicesData.devtools || []),
    ...(servicesData.apis || [])
  ];
  const highlighted = allSvcs.filter(svc => svc.status === 'connected' || svc.status === 'ready');
  const quickStrip = highlighted.length
    ? `<div class="service-quick-strip" aria-label="Active services">${highlighted.map(svc => {
        const cls = serviceStatusClass(svc.status);
        return `<span class="service-quick-pill ${cls}" title="${escapeHTML(svc.detail || svc.statusLabel || '')}"><span class="svc-dot ${cls}" aria-hidden="true"></span>${escapeHTML(svc.name)}</span>`;
      }).join('')}</div>`
    : `<p class="field-help">No active services yet — expand below to connect a CLI login, local model, or API key.</p>`;
  container.innerHTML = `
    <div class="services-hub-head">
      <div>
        <h3>Connected Coding &amp; AI Services</h3>
        <p class="field-help">${escapeHTML(summaryBits.join(' · '))}</p>
      </div>
      <button type="button" class="button button-quiet" data-refresh-services ${servicesBusy ? 'disabled' : ''}>${servicesBusy ? 'Scanning…' : 'Refresh services'}</button>
    </div>
    ${quickStrip}
    <details class="services-disclosure"${wasOpen ? ' open' : ''}>
      <summary>Manage all ${allSvcs.length} CLI tools, subscriptions &amp; API services</summary>
      <div class="service-group">
        <div class="service-group-label">AI CLI Accounts</div>
        <div class="service-grid">${(servicesData.subscriptions || []).map(renderServiceTile).join('')}</div>
      </div>
      <div class="service-group">
        <div class="service-group-label">Developer &amp; Local CLIs</div>
        <div class="service-grid">${(servicesData.devtools || []).map(renderServiceTile).join('')}</div>
      </div>
      <div class="service-group">
        <div class="service-group-label">Direct API Providers (Local Vault / Env)</div>
        <div class="service-grid">${(servicesData.apis || []).map(renderServiceTile).join('')}</div>
      </div>
    </details>`;
}

async function loadModelGroups(sortOverride = selectedModelSort) {
  try {
    const query = sortOverride ? `?sort=${encodeURIComponent(sortOverride)}` : '';
    const res = await api(`/api/models/groups${query}`);
    state.modelGroups = Array.isArray(res.groups) ? res.groups : [];
    if (Array.isArray(res.sortModes)) state.sortModes = res.sortModes;
    if (res.catalog) state.catalogMeta = res.catalog;
    renderModelGroups();
  } catch {}
}

function setModelFeedback(msg, isError = false) {
  const el = $('#model-feedback');
  if (el) {
    el.textContent = msg ?? '';
    el.classList.toggle('error', Boolean(isError && msg));
  }
  if (typeof settingsFeedback === 'function') settingsFeedback(msg, isError);
}

async function refreshModelCatalog() {
  if (catalogRefreshBusy) return;
  catalogRefreshBusy = true;
  renderModelGroups();
  try {
    const res = await api('/api/models/catalog/refresh', { method: 'POST', body: '{}' });
    if (res.catalog) state.catalogMeta = res.catalog;
    await loadModelGroups(selectedModelSort);
    const msg = `Synced live pricing & context for ${res.count} models from OpenRouter.`;
    setModelFeedback(msg);
    toast(msg);
  } catch (error) {
    setModelFeedback(error.message, true);
    toast(error.message);
  } finally {
    catalogRefreshBusy = false;
    renderModelGroups();
  }
}

let selectedPriorityMode = 'godmode'; // 'godmode' | 'regular'

function orderedModelsForGroup(group) {
  const models = Array.isArray(group?.models) ? group.models : [];
  if (!models.length) return models;
  const byId = new Map(models.map(m => [m.id, m]));
  const baseIds = models.map(m => m.id);
  const custom = customWaterfallOrder.get(`${selectedPriorityMode}:${group?.id}`);
  const mergedIds = custom && custom.length
    ? custom
    : (window.G0DModelPriority?.applyOrder?.(selectedPriorityMode, baseIds) || baseIds);
  const ordered = [];
  for (const id of mergedIds) {
    if (byId.has(id)) {
      ordered.push(byId.get(id));
      byId.delete(id);
    }
  }
  for (const rest of byId.values()) ordered.push(rest);
  return ordered;
}

function moveWaterfallModel(groupId, providerId, direction) {
  const groups = Array.isArray(state.modelGroups) ? state.modelGroups : [];
  const group = groups.find(g => g.id === groupId);
  if (!group) return;
  const ids = orderedModelsForGroup(group).map(m => m.id);
  const idx = ids.indexOf(providerId);
  const target = direction === 'up' ? idx - 1 : idx + 1;
  if (idx < 0 || target < 0 || target >= ids.length) return;
  [ids[idx], ids[target]] = [ids[target], ids[idx]];
  customWaterfallOrder.set(`${selectedPriorityMode}:${groupId}`, ids);
  window.G0DModelPriority?.setOrder?.(selectedPriorityMode, ids);
  renderModelGroups();
  if ($('#model-picker')?.open) renderModelPicker();
}

function tierBadgeClass(tier) {
  if (tier === 'S') return 'tier-s';
  if (tier === 'A') return 'tier-a';
  if (tier === 'B') return 'tier-b';
  return 'tier-c';
}

function priceBadgeClass(billing) {
  if (billing === 'local') return 'price-free';
  if (billing === 'subscription') return 'price-sub';
  return 'price-api';
}

let overseerData = null;
let overseerBusy = false;
let overwatchData = null;
let overwatchBusy = false;
let advisorData = null;
let advisorBusy = false;

const OVERWATCH_SEEN_KEY = 'g0dc0d3.overwatchLastSeenAt';
function getOverwatchLastSeenAt() {
  try { return localStorage.getItem(OVERWATCH_SEEN_KEY) || ''; } catch { return ''; }
}
function isOverwatchReportUnread(report) {
  if (!report?.ranAt) return false;
  const seen = getOverwatchLastSeenAt();
  if (!seen) return true;
  return Date.parse(report.ranAt) > Date.parse(seen);
}
function markOverwatchReportSeen(report) {
  if (!report?.ranAt) return;
  try { localStorage.setItem(OVERWATCH_SEEN_KEY, String(report.ranAt)); } catch {}
}
function buildOverwatchAskPrompt({ report = null, finding = null, alert = null } = {}) {
  if (alert) {
    return [
      'Overwatch Active Monitor flagged a live security alert — please explain what this means, assess whether it is a real threat or a benign false positive, and tell me what action (if any) I should take:',
      '',
      `- Severity: ${String(alert.severity || 'high').toUpperCase()}`,
      `- Title: ${alert.title || 'Security alert'}`,
      alert.detail ? `- Detail: ${alert.detail}` : '',
      alert.path ? `- Path: ${alert.path}` : '',
    ].filter(Boolean).join('\n');
  }
  if (finding) {
    const ranWhen = report?.ranAt ? new Date(report.ranAt).toLocaleString() : 'recent sweep';
    const isTaskScope = report?.scope === 'task';
    return [
      isTaskScope
        ? `Overwatch Per-Chat Recon ("${report.taskTitle || report.taskId || 'chat'}", ${ranWhen}) flagged this finding — please explain what it means, whether it looks like a real security risk or a benign developer artifact, and exact next steps:`
        : `Overwatch Security Sweep (${ranWhen}) flagged this finding — please explain what it means, whether it looks like a real security risk or a benign false positive, and exact next steps:`,
      '',
      `- Severity: ${String(finding.severity || 'medium').toUpperCase()}`,
      `- Title: ${finding.title || 'Flagged finding'}`,
      finding.detail ? `- Detail: ${finding.detail}` : '',
      finding.path ? `- Path: ${finding.path}` : '',
      report?.headline ? `- Verdict: ${report.headline}` : '',
    ].filter(Boolean).join('\n');
  }
  if (report) {
    const ranWhen = report.ranAt ? new Date(report.ranAt).toLocaleString() : 'recent sweep';
    const findings = Array.isArray(report.findings) ? report.findings : [];
    const isTaskScope = report.scope === 'task';
    const cp = report.chatProfile;
    const postureLine = isTaskScope && cp
      ? `- Posture: ${cp.archetype || 'chat'} · workspace=${cp.workspaceMode || 'none'} · shell=${cp.shellEnabled ? 'on' : 'off'} · network=${cp.networkEnabled ? 'on' : 'off'} · context=${cp.contextMode || 'unified'}${cp.elevatedAllowRules ? ` · ${cp.elevatedAllowRules} standing allow rule(s)` : ''}`
      : '';
    const lines = [
      isTaskScope
        ? `Please review this Overwatch Per-Chat Recon report for "${report.taskTitle || report.taskId || 'chat'}" (${ranWhen}) and give me a concise triage of what matters, what is benign, and any recommended fixes:`
        : `Please review this Overwatch Security Sweep report (${ranWhen}) and give me a concise triage of what matters, what is benign, and any recommended fixes:`,
      '',
      `- Status: ${String(report.status || 'completed').toUpperCase()}`,
      isTaskScope ? `- Chat: ${report.taskTitle || report.taskId || 'session'}` : '',
      postureLine,
      `- Headline: ${report.headline || 'Security sweep completed'}`,
      report.summary ? `- Summary: ${report.summary}` : '',
    ].filter(Boolean);
    if (findings.length) {
      lines.push('', `Findings (${findings.length}):`);
      for (const f of findings.slice(0, 12)) {
        lines.push(`- [${String(f.severity || 'info').toUpperCase()}] ${f.title || ''}${f.detail ? ` — ${f.detail}` : ''}${f.path ? ` (${f.path})` : ''}`);
      }
    }
    return lines.filter(l => l !== undefined).join('\n');
  }
  return '';
}
function askModelAboutOverwatch({ reportIdx = null, findingIdx = null, alertIdx = null } = {}) {
  const ow = overwatchData || state.overwatch;
  const history = Array.isArray(ow?.history) ? ow.history : (ow?.lastReport ? [ow.lastReport] : []);
  const alerts = Array.isArray(ow?.activeAlerts) ? ow.activeAlerts : [];
  let prompt = '';
  if (Number.isInteger(alertIdx) && alerts[alertIdx]) {
    prompt = buildOverwatchAskPrompt({ alert: alerts[alertIdx] });
  } else if (Number.isInteger(reportIdx) && history[reportIdx]) {
    const report = history[reportIdx];
    markOverwatchReportSeen(report);
    const finding = Number.isInteger(findingIdx) && Array.isArray(report.findings) ? report.findings[findingIdx] : null;
    prompt = buildOverwatchAskPrompt({ report, finding });
  }
  if (!prompt) return;
  toggleOverseerPopover(false);
  const settingsDlg = $('#settings-dialog');
  if (settingsDlg?.open) settingsDlg.close();
  window.G0DSplit?.close?.();
  if (typeof newConversation === 'function') newConversation();
  const input = $('#composer-input');
  if (input) {
    input.value = prompt;
    input.dispatchEvent(new Event('input', { bubbles: true }));
    input.focus();
    const form = $('#composer-form');
    if (form?.requestSubmit) form.requestSubmit();
  }
  renderOverseerEdge();
}
function formatOverwatchReportSummaryLine(r) {
  const status = String(r?.status || 'all_clear');
  const badgeLabel = status === 'all_clear' ? 'All Clear' : status === 'advisory' ? 'Advisory' : status === 'warning' ? 'Warning' : 'Critical';
  const badgeClass = `overwatch-verdict-badge ow-status-${status === 'all_clear' || status === 'advisory' || status === 'warning' || status === 'critical' ? status : 'advisory'}`;
  const findingsCount = Array.isArray(r?.findings) ? r.findings.length : 0;
  const ranWhen = r?.ranAt ? new Date(r.ranAt).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }) : '';
  return { badgeLabel, badgeClass, findingsCount, ranWhen };
}
function renderOverwatchChatPostureHtml(report) {
  if (!report || report.scope !== 'task' || !report.chatProfile) return '';
  const cp = report.chatProfile;
  const ctxLabel = cp.contextMode === 'full' ? 'deep recall' : cp.contextMode === 'clean' ? 'clean slate' : (cp.contextMode || 'unified');
  const pills = [
    { text: cp.archetype || 'chat', elevated: Boolean(cp.autopilotActive) },
    { text: `ws: ${cp.workspaceMode || 'none'}`, elevated: cp.workspaceMode === 'live_rw' || cp.workspaceMode === 'direct' },
    { text: `shell: ${cp.shellEnabled ? 'on' : 'off'}`, elevated: Boolean(cp.shellEnabled) },
    { text: `net: ${cp.networkEnabled ? 'on' : 'off'}`, elevated: Boolean(cp.networkEnabled) },
    { text: `ctx: ${ctxLabel}`, elevated: cp.contextMode === 'full' && (cp.shellEnabled || cp.networkEnabled) },
  ];
  if (cp.elevatedAllowRules > 0) {
    pills.push({ text: `${cp.elevatedAllowRules} allow rule${cp.elevatedAllowRules === 1 ? '' : 's'}`, elevated: true });
  }
  return `<div class="ow-posture-pills" aria-label="Chat permissions and sandbox posture">${pills.map(p => `<span class="ow-posture-pill${p.elevated ? ' is-elevated' : ''}">${escapeHTML(p.text)}</span>`).join('')}</div>`;
}
function renderOverwatchFindingsList(findings, reportIdx, { limit = 12 } = {}) {
  if (!Array.isArray(findings) || !findings.length) return '';
  return `<div class="overwatch-findings">${findings.slice(0, limit).map((f, fi) => `<div class="overwatch-finding-row sev-${escapeHTML(f.severity || 'medium')}">
    <span class="overwatch-sev">${escapeHTML((f.severity || 'info').toUpperCase())}</span>
    <div class="overwatch-finding-copy">
      <strong>${escapeHTML(f.title)}</strong>
      <span>${escapeHTML(f.detail || '')}${f.path ? ` · <code>${escapeHTML(f.path)}</code>` : ''}</span>
    </div>
    <button type="button" class="button button-quiet ow-finding-ask-btn" data-overwatch-ask-finding="${reportIdx}:${fi}" title="Ask a model to explain and triage this finding">Ask model</button>
  </div>`).join('')}</div>`;
}

async function loadOverseer() {
  try {
    const [os, ow, adv] = await Promise.all([
      api('/api/overseer'),
      api('/api/overwatch').catch(() => null),
      api('/api/advisor').catch(() => null),
    ]);
    overseerData = os;
    state.overseer = os;
    if (ow) { overwatchData = ow; state.overwatch = ow; }
    if (adv) { advisorData = adv; state.advisor = adv; }
    renderOverseerSection();
    renderOverseerEdge();
  } catch {}
}

async function loadAdvisor() {
  try {
    advisorData = await api('/api/advisor');
    state.advisor = advisorData;
    renderOverseerSection();
    renderOverseerEdge();
  } catch {}
}

async function updateAdvisorSettings(patch) {
  if (advisorBusy) return;
  advisorBusy = true;
  renderOverseerSection();
  renderOverseerEdge();
  try {
    advisorData = await api('/api/advisor', { method: 'PATCH', body: JSON.stringify(patch) });
    state.advisor = advisorData;
    const lbl = advisorData.settings?.mode === 'interject'
      ? 'Proactive Interject'
      : advisorData.settings?.mode === 'digest'
        ? 'Quiet Digest'
        : 'Off';
    toast(`Overseer Advisor: ${lbl}.`);
  } catch (error) {
    toast(error.message || 'Could not update Advisor settings.');
  } finally {
    advisorBusy = false;
    renderOverseerSection();
    renderOverseerEdge();
  }
}

async function runAdvisorAnalyzeAction({ openSettingsAfter = false, closePopoverAfter = false } = {}) {
  if (advisorBusy) return;
  advisorBusy = true;
  renderOverseerSection();
  renderOverseerEdge();
  toast('Workflow Advisor: scanning recent sessions…');
  let ok = false;
  try {
    const res = await api('/api/advisor/analyze', { method: 'POST', body: JSON.stringify({ taskId: selectedId || null }) });
    if (res.advisor) { advisorData = res.advisor; state.advisor = res.advisor; }
    toast(`Advisor: ${res.analysis?.headline || 'Analysis finished.'}`);
    ok = true;
  } catch (error) {
    toast(error.message || 'Advisor analysis failed.');
  } finally {
    advisorBusy = false;
    renderOverseerSection();
    renderOverseerEdge();
  }
  if (ok && closePopoverAfter) toggleOverseerPopover(false);
  if (ok && openSettingsAfter) openSettings('advisor');
}

async function applyAdvisorProposalAction(id) {
  if (advisorBusy || !id) return;
  advisorBusy = true;
  renderOverseerSection();
  if (selectedData?.task) renderSelected(selectedData, true);
  try {
    const res = await api('/api/advisor/apply', { method: 'POST', body: JSON.stringify({ id }) });
    if (res.advisor) { advisorData = res.advisor; state.advisor = res.advisor; }
    if (res.result?.kind === 'framework_spec' && res.result?.spec) {
      try { await navigator.clipboard.writeText(res.result.spec); toast('Framework spec copied to clipboard — paste into GODCODƎ to build it!'); }
      catch { toast(res.result.detail || 'Framework brief ready.'); }
    } else {
      toast(res.result?.detail || 'Improvement applied.');
    }
    if (typeof refresh === 'function') await refresh().catch(() => {});
  } catch (error) {
    toast(error.message || 'Could not apply suggestion.');
  } finally {
    advisorBusy = false;
    renderOverseerSection();
    renderOverseerEdge();
    if (selectedData?.task) renderSelected(selectedData, true);
  }
}

async function dismissAdvisorProposalAction(id) {
  if (advisorBusy || !id) return;
  advisorBusy = true;
  renderOverseerSection();
  if (selectedData?.task) renderSelected(selectedData, true);
  try {
    const res = await api('/api/advisor/dismiss', { method: 'POST', body: JSON.stringify({ id }) });
    if (res.advisor) { advisorData = res.advisor; state.advisor = res.advisor; }
    toast('Suggestion dismissed (will not repeat).');
  } catch (error) {
    toast(error.message || 'Could not dismiss suggestion.');
  } finally {
    advisorBusy = false;
    renderOverseerSection();
    renderOverseerEdge();
    if (selectedData?.task) renderSelected(selectedData, true);
  }
}

async function loadOverwatch() {
  try {
    overwatchData = await api('/api/overwatch');
    state.overwatch = overwatchData;
    renderOverseerSection();
    renderOverseerEdge();
  } catch {}
}

async function updateOverwatchSettings(patch) {
  if (overwatchBusy) return;
  overwatchBusy = true;
  renderOverseerSection();
  renderOverseerEdge();
  try {
    overwatchData = await api('/api/overwatch', { method: 'PATCH', body: JSON.stringify(patch) });
    state.overwatch = overwatchData;
    const modeLabel = overwatchData.settings?.mode === 'active'
      ? 'Active Monitor'
      : overwatchData.settings?.mode === 'scheduled'
        ? `Scheduled (${overwatchData.scheduleLabel || 'Daily'})`
        : 'Off';
    toast(`Overwatch updated: ${modeLabel}.`);
  } catch (error) {
    toast(error.message || 'Could not update Overwatch settings.');
  } finally {
    overwatchBusy = false;
    renderOverseerSection();
    renderOverseerEdge();
  }
}

async function runOverwatchSweepAction({ openSettingsAfter = false } = {}) {
  if (overwatchBusy) return;
  overwatchBusy = true;
  renderOverseerSection();
  renderOverseerEdge();
  try {
    const res = await api('/api/overwatch/sweep', { method: 'POST', body: '{}' });
    if (res.overwatch) {
      overwatchData = res.overwatch;
      state.overwatch = res.overwatch;
    }
    const r = res.report;
    const statusWord = r?.status === 'all_clear' ? 'All Clear ✓' : (r?.status || 'done').toUpperCase();
    toast(`Overwatch Sweep (${statusWord}): ${r?.headline || 'Completed.'}`);
    if (openSettingsAfter) openSettings('overwatch');
  } catch (error) {
    toast(error.message || 'Overwatch sweep failed.');
  } finally {
    overwatchBusy = false;
    renderOverseerSection();
    renderOverseerEdge();
  }
}

async function runTaskOverwatchScanAction(taskId, { openPopover = true } = {}) {
  const cleanId = String(taskId || '').trim();
  if (!cleanId) return;
  if (overwatchBusy) {
    toast('An Overwatch scan is already running.');
    return;
  }
  overwatchBusy = true;
  renderOverseerSection();
  renderOverseerEdge();
  const taskObj = state.tasks.find(t => t.id === cleanId);
  const label = taskObj?.title ? `"${String(taskObj.title).slice(0, 48)}"` : 'chat';
  toast(`Overwatch: scanning ${label}…`);
  let ok = false;
  try {
    const res = await api('/api/overwatch/scan-task', { method: 'POST', body: JSON.stringify({ taskId: cleanId }) });
    if (res.overwatch) {
      overwatchData = res.overwatch;
      state.overwatch = res.overwatch;
    }
    const r = res.report;
    const statusWord = r?.status === 'all_clear' ? 'All Clear ✓' : (r?.status || 'done').toUpperCase();
    toast(`Overwatch Recon (${statusWord}): ${r?.headline || 'Completed.'}`);
    ok = true;
  } catch (error) {
    toast(error.message || 'Per-chat Overwatch scan failed.');
  } finally {
    overwatchBusy = false;
    renderOverseerSection();
    renderOverseerEdge();
  }
  if (ok && openPopover) {
    toggleOverseerPopover(true, { skipReload: true });
  }
}

async function clearOverwatchAlertsAction(includeHistory = false) {
  if (overwatchBusy) return;
  overwatchBusy = true;
  renderOverseerSection();
  renderOverseerEdge();
  try {
    overwatchData = await api('/api/overwatch/alerts', { method: 'DELETE', body: JSON.stringify({ includeHistory }) });
    state.overwatch = overwatchData;
    toast(includeHistory ? 'Cleared Overwatch alerts and sweep history.' : 'Cleared active Overwatch alerts.');
  } catch (error) {
    toast(error.message || 'Could not clear Overwatch alerts.');
  } finally {
    overwatchBusy = false;
    renderOverseerSection();
    renderOverseerEdge();
  }
}

async function updateOverseerSettings(patch) {
  if (overseerBusy) return;
  overseerBusy = true;
  renderOverseerSection();
  renderOverseerEdge();
  try {
    overseerData = await api('/api/overseer', { method: 'PATCH', body: JSON.stringify(patch) });
    state.overseer = overseerData;
    if (Object.hasOwn(patch, 'customInstructions')) overseerDirectivesDraft = null;
    const msg = overseerData.settings?.enabled && overseerData.selectedProvider
      ? `Overseer active: ${overseerData.selectedProvider.label}.`
      : 'Overseer settings saved.';
    setModelFeedback(msg);
    toast(msg);
  } catch (error) {
    setModelFeedback(error.message, true);
    toast(error.message);
  } finally {
    overseerBusy = false;
    renderOverseerSection();
    renderOverseerEdge();
  }
}

function shellNetworkBlock(task) {
  const privacy = state.privacy?.settings;
  if (!privacy || (selectedId && !task)) return 'Loading permissions…';
  if (privacy.privateOnly) return 'Private mode blocks network access for commands.';
  if (privacy.localOnly) return 'Local Only blocks network access for commands.';
  if (!state.executionAvailable) return 'Sandboxed Shell is unavailable on this device.';
  if (task ? task.planMode : draftPlanMode) return 'Switch to Build mode to allow command network access.';
  if (task?.status === 'cancelled') return 'Permissions are locked for cancelled chats.';
  if (task && ACTIVE.has(task.status)) return 'Pause this chat before changing command network access.';
  if (task?.draining || task?.sourceBusy || isCrewBusy(task)) return 'Wait for current work to finish.';
  if (!task && messageBusyTasks.has('welcome')) return 'Starting chat…';
  return '';
}

let lastHarnessPrivacy;
function syncSecurityPostureChrome(privacyData = null) {
  if (privacyData) state.privacy = privacyData;
  if (selectedData?.task) renderSovereigntySummary(selectedData.task, selectedData.events || []);
  const pill = $('#security-posture-pill');
  const headerAirgap = $('#header-airgap-pill');
  const s = (privacyData || state.privacy)?.settings || {};
  const isAirgap = Boolean(s.localOnly);
  const isPrivate = Boolean(s.privateOnly);
  const restricted = isPrivate || isAirgap;
  const harnessPrivacy = [isPrivate, isAirgap, Boolean(s.strictZdr)].join('/');
  if (lastHarnessPrivacy !== harnessPrivacy) {
    lastHarnessPrivacy = harnessPrivacy;
    window.dispatchEvent(new Event('godmode:privacy-change'));
  }
  const privateToggle = $('#net-pop-private');
  if (privateToggle) privateToggle.checked = isPrivate;
  const prof = isAirgap ? 'lockdown' : (s.securityProfile || (s.strictZdr && s.ephemeralSession ? 'hardened' : 'standard'));
  const allowLen = Array.isArray(s.scopeAllow) ? s.scopeAllow.length : 0;
  const denyLen = Array.isArray(s.scopeDeny) ? s.scopeDeny.length : 0;
  const hasScope = allowLen > 0 || denyLen > 0;
  const activeTask = selectedId && selectedData?.task?.id === selectedId ? selectedData.task : null;
  if (restricted || selectedId || draftPlanMode || !state.executionAvailable) draftShellNetwork = draftShellOffline = false;
  const execution = activeTask ? activeTask.execution : !selectedId && draftExecution();
  const shellEnabled = Boolean(execution?.enabled);
  const shellNetOn = Boolean(!restricted && !activeTask?.planMode && state.executionAvailable && shellEnabled && execution?.network);
  const blocked = shellNetworkBlock(activeTask);
  if (headerAirgap) {
    headerAirgap.classList.remove('hidden');
    headerAirgap.classList.toggle('is-airgap', isAirgap);
    headerAirgap.classList.toggle('is-private', isPrivate);
    headerAirgap.classList.toggle('is-web-on', !restricted);
    headerAirgap.classList.toggle('is-net-full', shellNetOn);
    const networkLabel = isAirgap ? 'Local Only' : isPrivate ? 'Private' : 'Privacy';
    setText('#header-network-label', networkLabel);
    headerAirgap.dataset.hint = isAirgap ? 'Privacy · Local only' : isPrivate ? 'Privacy · Private mode on' : 'Privacy';
    headerAirgap.setAttribute('aria-label', headerAirgap.dataset.hint + ' · Review cloud, web and shell access');
    const rules = activeTask?.permissionRules ?? state.permissions?.rules;
    const label = typeof permissionSummary === 'function' ? permissionSummary(rules) : 'Loading…';
    setText('#net-pop-rules', 'Tool approvals · ' + label + (activeTask?.permissionRules ? ' · This chat' : ' · Global'));
  }
  const headerShell = $('#header-shell-pill');
  if (headerShell) {
    headerShell.classList.toggle('hidden', !state.executionAvailable);
    headerShell.classList.toggle('is-shell-on', shellEnabled);
    headerShell.classList.toggle('is-shell-net', shellEnabled && shellNetOn);
    headerShell.classList.toggle('is-shell-off', !shellEnabled);
    headerShell.setAttribute('aria-pressed', String(shellEnabled));
    const scope = activeTask || (draftShellNetwork && !RecoveryUI.preferences().executionEnabled) ? 'This chat' : 'New chat default';
    const planning = activeTask ? activeTask.planMode : draftPlanMode;
    const status = !shellEnabled ? 'Shell off' : planning ? 'Shell paused'
      : execution.fullAccess ? (shellNetOn ? 'Full access' : 'Full access, offline') : 'Shell on';
    setText('#header-shell-label', status);
    headerShell.dataset.hint = [status.startsWith('Shell') ? status : 'Shell · ' + status, scope].join(' · ');
    headerShell.setAttribute('aria-label', headerShell.dataset.hint);
    const network = planning ? 'Commands are blocked in Plan mode.'
      : restricted ? blocked
      : `Network ${shellNetOn ? 'on' : 'off'}. Right-click or Shift-click for options.`;
    headerShell.setAttribute('aria-description',
      `Let Godmode run commands to test code, build apps or change files.\n${network}`);
  }
  const webToggle = $('#net-pop-web');
  if (webToggle) {
    webToggle.checked = !restricted;
    webToggle.disabled = isPrivate;
  }
  setText('#net-web-label', isPrivate ? 'Other cloud access' : 'Allow cloud access');
  setText('#net-web-note', isPrivate
    ? (isAirgap ? 'Local Only also applies. Only the built-in engine is available.' : 'Private mode allows only Venice Private for cloud inference.')
    : 'App-wide. Turns off Local Only for models, installed apps and web tools. Tool approval rules still apply.');
  const shellToggle = $('#net-pop-shell');
  if (shellToggle) {
    shellToggle.checked = shellNetOn;
    shellToggle.disabled = Boolean(blocked || shellPermissionBusy);
  }
  setText('#net-pop-badge', isAirgap ? 'Local Only' : isPrivate ? 'Private' : shellNetOn ? 'Cloud + shell' : 'Cloud allowed');
  setText('#net-pop-shell-note', blocked || (!shellEnabled
    ? 'Shell is off. Enable both to let commands go online in this chat only.'
    : 'Let commands connect to the internet or local services in this chat. For example, they can download tools your project needs.'));
  const sshRow = $('#net-pop-ssh-row');
  const sshToggle = $('#net-pop-ssh-agent');
  const showSshRow = Boolean(activeTask && state.hostPlatform === 'darwin' && !blocked && !activeTask?.planMode);
  if (sshRow) sshRow.classList.toggle('hidden', !showSshRow);
  if (sshToggle) {
    sshToggle.checked = Boolean(shellNetOn && activeTask?.execution?.sshAgent);
    sshToggle.disabled = Boolean(!shellNetOn || shellPermissionBusy || !showSshRow);
  }
  setText('#net-pop-ssh-note', !shellNetOn
    ? 'Turn on Shell command network first to allow ssh-agent signing in this chat.'
    : 'Let sandboxed ssh sign logins via your host ssh-agent without exposing ~/.ssh private keys.');
  const ghRow = $('#net-pop-github-row');
  const ghToggle = $('#net-pop-github');
  const showGhRow = Boolean(activeTask && state.hostPlatform !== 'win32' && !blocked && !activeTask?.planMode);
  if (ghRow) ghRow.classList.toggle('hidden', !showGhRow);
  if (ghToggle) {
    ghToggle.checked = Boolean(shellNetOn && activeTask?.execution?.githubAccess);
    ghToggle.disabled = Boolean(!shellNetOn || shellPermissionBusy || !showGhRow);
  }
  setText('#net-pop-github-note', !shellNetOn
    ? 'Turn on Shell command network first to allow host GitHub CLI (gh) and git access in this chat.'
    : 'Let gh and git act as you on GitHub in this chat: read private repos, push, open and merge PRs, or delete. Commands can also read your sign-in token.' + (state.hostPlatform === 'darwin' ? '' : ' Here, commands cannot commit in this project’s own Git folder.'));
  const connections = activeTask?.projectConnections || [];
  const granted = connections.filter(c => c.granted).map(c => c.label);
  const showProjectRow = !restricted && !s.strictZdr && !activeTask?.planMode && connections.length > 0;
  const projectApiOn = Boolean(shellNetOn && activeTask?.execution?.projectApi);
  setVisible('#net-pop-project', showProjectRow);
  const projToggle = $('#net-pop-project-api');
  if (projToggle) {
    projToggle.checked = projectApiOn;
    projToggle.disabled = Boolean(!shellNetOn || shellPermissionBusy || !showProjectRow);
  }
  setVisible('#net-pop-revoke-row', showProjectRow && granted.length > 0);
  setVisible('#net-pop-revoke', granted.length > 0);
  setText('#net-pop-project-note', !shellNetOn
    ? `Turn on Shell command network first to allow ${connections.map(c => c.label).join(' or ')} API access in this chat.`
    : !projectApiOn
    ? `Off by default. Turn on to let this agent request ${connections.map(c => c.label).join(' or ')} access (saved keys stay in Godmode).`
    : granted.length
    ? `${granted.join(', ')} enabled for this chat until you toggle off, revoke, or quit. Requests can cost credits.`
    : `On — commands can ask to use ${connections.map(c => c.label).join(' or ')}. Saved keys stay in Godmode.`);
  if (!pill) return;
  const show = prof !== 'standard' || hasScope || Boolean(s.strictZdr);
  pill.classList.toggle('hidden', !show);
  pill.classList.toggle('is-lockdown', prof === 'lockdown');
  pill.classList.toggle('is-hardened', prof === 'hardened' || (prof === 'standard' && (hasScope || Boolean(s.strictZdr))));
  setText('#security-posture-label', prof === 'lockdown' ? 'Airgap' : prof === 'hardened' ? 'Hardened' : (hasScope ? 'Scoped' : 'Strict ZDR'));
  setText('#security-posture-scope', hasScope ? `${allowLen}/${denyLen}` : (prof === 'lockdown' ? 'Local' : 'ZDR'));
}
window.syncSecurityPostureChrome = syncSecurityPostureChrome;

function isTextEntryEl(el) {
  if (!el) return false;
  if (el.tagName === 'TEXTAREA' || el.tagName === 'SELECT') return true;
  if (el.tagName === 'INPUT') {
    const t = String(el.type || 'text').toLowerCase();
    return ['text', 'search', 'url', 'email', 'number', 'password'].includes(t);
  }
  return false;
}

function renderOverseerEdge() {
  const data = overseerData || state.overseer;
  const badge = $('#overseer-edge-badge');
  const btn = $('#overseer-toggle');
  const activeCount = Number(state.dreamsSummary?.running || 0)
    + Number(state.schedulesSummary?.running || 0)
    + Number(state.northstarSummary?.running || 0)
    + Number(state.autopilotSummary?.running || 0);
  const unreadReports = Number(state.dreamsSummary?.unreadReports || 0);
  window.G0DLoops?.updateSidebarBadge?.({
    activeCount,
    unreadReports,
    schedulesSummary: state.schedulesSummary,
  });
  if (badge && btn) {
    const s = data?.settings || {};
    const active = Boolean(data?.ready);
    const blocked = Boolean(!active && s.enabled && s.providerId && !data?.selectedProvider?.allowedByPolicy);
    const ow = overwatchData || state.overwatch;
    const owAlerts = Number(ow?.alertCount || 0);
    const owUnread = isOverwatchReportUnread(ow?.lastReport);
    const hasOwNotice = owAlerts > 0 || owUnread;
    badge.textContent = owAlerts > 0
      ? `${owAlerts} alert${owAlerts === 1 ? '' : 's'}`
      : owUnread
        ? 'Report'
        : blocked ? 'Blocked' : active ? 'Active' : 'Off';
    const isBlockedOrAlert = owAlerts > 0 || blocked;
    badge.className = `overseer-edge-badge utility-status-pip${isBlockedOrAlert ? ' is-blocked' : owUnread ? ' is-active' : active ? ' is-active' : ' hidden'}`;
    btn.classList.toggle('is-overseer-on', (active || owUnread) && !isBlockedOrAlert);
    btn.classList.toggle('is-overseer-blocked', isBlockedOrAlert);
    btn.title = owAlerts > 0
      ? `Overseer · ${owAlerts} Overwatch alert${owAlerts === 1 ? '' : 's'} (click to review)`
      : owUnread
        ? 'Overseer · New Overwatch sweep report ready (click to view)'
        : blocked ? 'Overseer · Blocked by Privacy Gate' : active ? `Overseer · Active (${data?.effectiveProvider?.label || data?.selectedProvider?.label || 'ready'})` : 'Overseer · Off (click to configure)';
  }
  const pop = $('#overseer-popover');
  const body = $('#overseer-popover-body');
  if (!pop || !body || pop.classList.contains('hidden')) return;
  if (!data) {
    body.innerHTML = '<p class="field-help">Loading Overseer status…</p>';
    return;
  }
  const s = data.settings || {};
  const providers = Array.isArray(data.availableProviders) ? data.availableProviders : [];
  const topRecommended = providers.find(p => p.recommended && p.allowedByPolicy) || providers.find(p => p.allowedByPolicy) || null;
  const isEnabled = Boolean(s.enabled && s.providerId);
  const activeLabel = data.ready
    ? (data.effectiveProvider?.label || data.selectedProvider?.label || s.providerId)
    : (isEnabled && !data.selectedProvider?.allowedByPolicy ? 'Blocked by Privacy Gate' : 'Idle · zero token cost');
  setText('#overseer-pop-sub', activeLabel);
  const primaryProvider = s.providerId ? (providers.find(p => p.id === s.providerId) || data.selectedProvider || null) : null;
  const backupProvider = s.backupProviderId ? (providers.find(p => p.id === s.backupProviderId) || data.backupProvider || null) : null;
  const primaryLabel = primaryProvider?.label || s.providerId || 'Choose model…';
  const backupLabel = backupProvider?.label || s.backupProviderId || 'No backup';
  const brandSvgFor = id => (id && window.G0DModelIcons?.svg ? window.G0DModelIcons.svg(id, { size: 13 }) : '');
  const patternCount = (data.refusalPatterns || []).length;
  const stratCount = (data.strategyStats || []).length;
  const postures = Array.isArray(data.postures) && data.postures.length ? data.postures : [
    { id: 'reactive', label: 'Unblock Only', description: 'Zero idle cost — steps in on soft refusals, loops & check plateaus.' },
    { id: 'active', label: 'Quality Guard', description: 'Adds pre-finish stub & completeness audit before workers finish.' },
    { id: 'proactive', label: 'Full Co-Pilot', description: 'Adds mid-run trajectory coaching on long 6+ turn runs.' },
  ];
  const curPosture = s.posture || (s.consensusEnabled ? 'consensus' : s.autoCoachLongRuns ? 'proactive' : s.autoAuditCompletion ? 'active' : 'reactive');
  const curPostureDesc = postures.find(p => p.id === curPosture)?.description || '';
  const showConsult = Boolean(data.ready && selectedId);
  const nextHtml = `
    <div class="overseer-pop-row">
      <div class="overseer-pop-status">
        <span class="svc-dot ${data.ready ? 'svc-connected' : isEnabled ? 'svc-blocked' : 'svc-muted'}" aria-hidden="true"></span>
        <strong>${data.ready ? 'Overseer Active' : isEnabled ? 'Blocked by Privacy' : 'Overseer Off'}</strong>
      </div>
      <button type="button" class="button ${isEnabled ? 'button-secondary' : 'button-primary'} overseer-pop-switch" data-overseer-pop-toggle="${isEnabled ? 'off' : escapeHTML(topRecommended?.id || '')}" ${overseerBusy || (!isEnabled && !topRecommended) ? 'disabled' : ''}>${isEnabled ? 'Turn off' : topRecommended ? 'Enable' : 'No model'}</button>
    </div>
    <div class="overseer-pop-selects">
      <div class="overseer-pop-field">
        <span>Primary Overseer</span>
        <div class="overseer-model-picker-row">
          <button type="button" class="overseer-model-btn" id="overseer-pop-primary" data-overseer-pick="primary" aria-haspopup="dialog" ${overseerBusy ? 'disabled' : ''}>
            <span class="overseer-model-btn-left">${brandSvgFor(s.providerId)}<span class="overseer-model-btn-label">${escapeHTML(primaryLabel)}</span></span>
            <span class="overseer-model-btn-caret" aria-hidden="true">⌄</span>
          </button>
          ${s.providerId ? `<button type="button" class="icon-button overseer-model-clear" data-overseer-clear="primary" title="Clear Primary Overseer (turn off)" aria-label="Clear Primary Overseer" ${overseerBusy ? 'disabled' : ''}>×</button>` : ''}
        </div>
      </div>
      <div class="overseer-pop-field">
        <span>Backup reviewer</span>
        <div class="overseer-model-picker-row">
          <button type="button" class="overseer-model-btn" id="overseer-pop-backup" data-overseer-pick="backup" aria-haspopup="dialog" ${overseerBusy || !s.providerId ? 'disabled' : ''}>
            <span class="overseer-model-btn-left">${brandSvgFor(s.backupProviderId)}<span class="overseer-model-btn-label">${escapeHTML(backupLabel)}</span></span>
            <span class="overseer-model-btn-caret" aria-hidden="true">⌄</span>
          </button>
          ${s.backupProviderId ? `<button type="button" class="icon-button overseer-model-clear" data-overseer-clear="backup" title="Remove backup reviewer" aria-label="Remove backup reviewer" ${overseerBusy ? 'disabled' : ''}>×</button>` : ''}
        </div>
      </div>
    </div>
    <div class="overseer-posture-wrap">
      <span class="overseer-posture-label">Supervision Mode</span>
      <div class="overseer-posture-row" role="group" aria-label="Overseer supervision mode">
        ${postures.map(p => `<button type="button" class="overseer-posture-btn ${p.id === curPosture ? 'active' : ''}" data-overseer-posture="${escapeHTML(p.id)}" aria-pressed="${p.id === curPosture ? 'true' : 'false'}" ${overseerBusy || !s.providerId ? 'disabled' : ''}>${escapeHTML(p.label)}</button>`).join('')}
      </div>
      <p class="field-help overseer-posture-help">${escapeHTML(curPostureDesc)}</p>
    </div>
    <div class="overseer-pop-checks">
      <label class="check-setting"><input type="checkbox" id="overseer-pop-judge" ${s.autoJudgeAmbiguous !== false ? 'checked' : ''} ${overseerBusy || !s.providerId ? 'disabled' : ''}> Judge ambiguous soft refusals</label>
      <label class="check-setting"><input type="checkbox" id="overseer-pop-unblock" ${s.autoUnblockStuck !== false ? 'checked' : ''} ${overseerBusy || !s.providerId ? 'disabled' : ''}> Unblock loops &amp; check plateaus</label>
      <label class="check-setting"><input type="checkbox" id="overseer-pop-audit" ${s.autoAuditCompletion ? 'checked' : ''} ${overseerBusy || !s.providerId ? 'disabled' : ''}> Pre-finish stub &amp; completeness audit</label>
      <label class="check-setting"><input type="checkbox" id="overseer-pop-coach" ${s.autoCoachLongRuns ? 'checked' : ''} ${overseerBusy || !s.providerId ? 'disabled' : ''}> Mid-run long-task trajectory coaching</label>
    </div>
    ${showConsult ? `<button type="button" class="button button-secondary overseer-consult-btn" data-overseer-consult-now ${overseerBusy ? 'disabled' : ''}>${overseerBusy ? '✦ Consulting Overseer…' : '✦ Consult Overseer on Current Task'}</button>` : ''}
    ${(() => {
      const ow = overwatchData || state.overwatch;
      const owMode = ow?.settings?.mode || 'off';
      const owAlerts = Number(ow?.alertCount || 0);
      const owHistory = Array.isArray(ow?.history) ? ow.history : (ow?.lastReport ? [ow.lastReport] : []);
      const owLast = owHistory[0] || null;
      const owUnread = isOverwatchReportUnread(owLast);
      const owLabel = owMode === 'active' ? 'Active' : owMode === 'scheduled' ? 'Scheduled' : 'Off';
      const owTone = owAlerts > 0 || owLast?.status === 'critical' ? 'svc-blocked' : owMode !== 'off' ? 'svc-connected' : 'svc-muted';
      const owBodyHtml = owLast ? (() => {
        const { badgeLabel, badgeClass, findingsCount, ranWhen } = formatOverwatchReportSummaryLine(owLast);
        const c = owLast.counts || {};
        const isTaskScope = owLast.scope === 'task';
        const stats = isTaskScope
          ? `${c.eventsAudited || 0} events · ${c.operationsAudited || 0} ops · ${c.filesScanned || 0} files · ${c.permissionsAudited || 0} perms${c.outboundChecked ? ` · ${c.outboundChecked} egress` : ''}`
          : `${c.tasksAudited || 0} tasks · ${c.memoriesAudited || 0} mem · ${c.filesScanned || 0} files · ${c.configsAudited || 0} configs · ${c.hygieneChecked || 0} hygiene · ${c.persistenceChecked || 0} hooks`;
        const findings = Array.isArray(owLast.findings) ? owLast.findings : [];
        const actions = Array.isArray(owLast.recommendedActions) ? owLast.recommendedActions : [];
        const autoOpen = owUnread && (findingsCount > 0 || isTaskScope);
        return `<details class="ow-pop-report" ${autoOpen ? 'open' : ''}>
          <summary data-overwatch-mark-seen>
            <span class="ow-pop-report-left">
              <span class="${badgeClass}"><span class="ow-status-dot" aria-hidden="true"></span>${escapeHTML(badgeLabel)}</span>
              ${isTaskScope ? `<span class="ow-scope-pill" title="${escapeHTML(owLast.taskTitle || owLast.taskId || '')}">Chat</span>` : ''}
              ${owUnread ? '<span class="ow-new-pill">New</span>' : ''}
              <span class="ow-pop-headline" title="${escapeHTML(owLast.headline || 'Security sweep completed')}">${escapeHTML(owLast.headline || 'Security sweep completed')}</span>
            </span>
            <span class="ow-pop-time">${escapeHTML(ranWhen)}${findingsCount > 0 ? ` · ${findingsCount} flagged` : ''}</span>
          </summary>
          <div class="ow-pop-report-body">
            ${renderOverwatchChatPostureHtml(owLast)}
            ${owLast.summary ? `<p class="overwatch-verdict-summary">${escapeHTML(owLast.summary)}</p>` : ''}
            <p class="overwatch-verdict-stats">${escapeHTML(stats)} · ${escapeHTML(String(owLast.durationMs || 0))}ms</p>
            ${actions.length ? `<ul class="overwatch-actions-list">${actions.map(a => `<li>${escapeHTML(a)}</li>`).join('')}</ul>` : ''}
            ${renderOverwatchFindingsList(findings, 0, { limit: 8 })}
            ${findingsCount > 0 ? `<div class="ow-pop-report-actions"><button type="button" class="button button-secondary svc-action-btn" data-overwatch-ask-report="0">Ask model about report</button></div>` : ''}
          </div>
        </details>
        ${owHistory.length > 1 ? `<details class="ow-pop-history">
          <summary>Past Overwatch runs (${owHistory.length - 1})</summary>
          <div class="ow-history-list">
            ${owHistory.slice(1, 8).map((r, offset) => {
              const idx = offset + 1;
              const info = formatOverwatchReportSummaryLine(r);
              const rFindings = Array.isArray(r.findings) ? r.findings : [];
              return `<details class="ow-history-item">
                <summary>
                  <span class="ow-pop-report-left"><span class="${info.badgeClass}"><span class="ow-status-dot" aria-hidden="true"></span>${escapeHTML(info.badgeLabel)}</span>${r.scope === 'task' ? `<span class="ow-scope-pill" title="${escapeHTML(r.taskTitle || r.taskId || '')}">Chat</span>` : ''}<span class="ow-pop-headline" title="${escapeHTML(r.headline || 'Sweep completed')}">${escapeHTML(r.headline || 'Sweep completed')}</span></span>
                  <span class="ow-pop-time">${escapeHTML(info.ranWhen)}${info.findingsCount > 0 ? ` · ${info.findingsCount}` : ''}</span>
                </summary>
                <div class="ow-pop-report-body">
                  ${renderOverwatchChatPostureHtml(r)}
                  ${r.summary ? `<p class="overwatch-verdict-summary">${escapeHTML(r.summary)}</p>` : ''}
                  ${renderOverwatchFindingsList(rFindings, idx, { limit: 6 })}
                  ${info.findingsCount > 0 ? `<div class="ow-pop-report-actions"><button type="button" class="button button-quiet svc-action-btn" data-overwatch-ask-report="${idx}">Ask model about run</button></div>` : ''}
                </div>
              </details>`;
            }).join('')}
          </div>
        </details>` : ''}`;
      })() : '';
      const owCardTone = owLast?.status === 'critical' ? 'is-critical' : owLast?.status === 'warning' ? 'is-warning' : owLast?.status === 'advisory' ? 'is-advisory' : 'is-clear';
      return `<div class="ow-pop-card ${owCardTone}">
        <div class="ow-pop-card-head">
          <div class="overseer-pop-status"><span class="svc-dot ${owTone}" aria-hidden="true"></span><strong>Overwatch</strong><span class="ow-pop-meta">· ${escapeHTML(owLabel)}${owAlerts > 0 ? ` · ${owAlerts} alert${owAlerts === 1 ? '' : 's'}` : ''}</span></div>
          <button type="button" class="button button-secondary svc-action-btn" data-overwatch-sweep-now ${overwatchBusy ? 'disabled' : ''}>${overwatchBusy ? 'Sweeping…' : 'Sweep now'}</button>
        </div>
        ${owBodyHtml}
      </div>
      ${(() => {
        const adv = advisorData || state.advisor;
        const advMode = adv?.settings?.mode || 'off';
        const advOpen = Number(adv?.openCount || 0);
        const advLabel = advMode === 'interject' ? 'Proactive' : advMode === 'digest' ? 'Digest' : 'Off';
        return `<div class="ow-pop-card ow-pop-advisor-card">
          <div class="ow-pop-card-head">
            <div class="overseer-pop-status"><span class="svc-dot ${advOpen > 0 || advMode !== 'off' ? 'svc-connected' : 'svc-muted'}" aria-hidden="true"></span><strong>Workflow Advisor</strong><span class="ow-pop-meta">· ${escapeHTML(advLabel)}${advOpen > 0 ? ` · ${advOpen} ready` : ''}</span></div>
            <div class="overseer-pop-row-actions">
              ${advOpen > 0 ? `<button type="button" class="button button-quiet svc-action-btn" data-advisor-open-panel ${advisorBusy ? 'disabled' : ''}>Review (${advOpen})</button>` : ''}
              <button type="button" class="button button-secondary svc-action-btn" data-advisor-analyze-now title="Scan recent tasks for prompt, /skill & memory upgrades" ${advisorBusy ? 'disabled' : ''}>${advisorBusy ? 'Scanning…' : 'Scan'}</button>
            </div>
          </div>
          <span class="overseer-pop-subcopy">Scans recent chats for prompt, <code>/skill</code> &amp; memory upgrades.</span>
        </div>`;
      })()}`;
    })()}
    <div class="overseer-pop-foot">
      <span class="field-help">${patternCount} learned 0ms ${patternCount === 1 ? 'pattern' : 'patterns'} · ${stratCount} ${stratCount === 1 ? 'bandit' : 'bandits'}</span>
      <div class="overseer-pop-foot-actions">
        ${patternCount > 0 ? '<button type="button" class="button button-quiet" data-overseer-pop-clear>Clear</button>' : ''}
        <button type="button" class="button button-quiet" data-overseer-pop-settings>Full settings →</button>
      </div>
    </div>`;
  if (body.dataset.lastHtml === nextHtml) return;
  const focusedEl = document.activeElement;
  if (!overseerBusy && !overwatchBusy && !advisorBusy && focusedEl && body.contains(focusedEl) && isTextEntryEl(focusedEl)) {
    body.dataset.pendingHtml = nextHtml;
    return;
  }
  delete body.dataset.pendingHtml;
  const openReport = body.querySelector('.ow-pop-report')?.hasAttribute('open') || false;
  const openHistory = body.querySelector('.ow-pop-history')?.hasAttribute('open') || false;
  const openRuns = new Set([...body.querySelectorAll('.ow-history-item[open]')].map(el => el.dataset.overwatchRun || '').filter(Boolean));
  body.dataset.lastHtml = nextHtml;
  body.innerHTML = nextHtml;
  if (openReport) body.querySelector('.ow-pop-report')?.setAttribute('open', '');
  if (openHistory) body.querySelector('.ow-pop-history')?.setAttribute('open', '');
  if (openRuns.size) {
    body.querySelectorAll('.ow-history-item').forEach(el => {
      if (openRuns.has(el.dataset.overwatchRun || '')) el.setAttribute('open', '');
    });
  }
}

function toggleOverseerPopover(force, { skipReload = false } = {}) {
  const pop = $('#overseer-popover');
  const btn = $('#overseer-toggle');
  if (!pop) return;
  const open = typeof force === 'boolean' ? force : pop.classList.contains('hidden');
  if (open) closeAllPopovers('overseer-popover');
  pop.classList.toggle('hidden', !open);
  btn?.setAttribute('aria-expanded', String(open));
  if (open) {
    renderOverseerEdge();
    if (!skipReload) void loadOverseer();
  }
}

function renderOverwatchPanelHtml() {
  const ow = overwatchData || state.overwatch;
  const s = ow?.settings || { mode: 'off', schedule: '0 9 * * *', useOverseerLlm: true, scanLaunchAgents: true, pauseOnCritical: false, notifyOnFindings: true };
  const modes = Array.isArray(ow?.modes) && ow.modes.length ? ow.modes : [
    { id: 'off', label: 'Off', description: 'Security sweeps paused. You can still run an on-demand sweep anytime.' },
    { id: 'scheduled', label: 'Scheduled', description: 'Runs an automatic read-only security sweep on your schedule (default: daily).' },
    { id: 'active', label: 'Active Monitor', description: 'Watches live tool calls, writes, downloads & memory saves in real time + runs scheduled sweeps.' },
  ];
  const presets = Array.isArray(ow?.presets) && ow.presets.length ? ow.presets : [
    { id: 'daily_9am', label: 'Daily (9:00 AM)', expression: '0 9 * * *' },
    { id: 'daily_midnight', label: 'Daily (Midnight)', expression: '0 0 * * *' },
    { id: 'every_6h', label: 'Every 6 hours', expression: '0 */6 * * *' },
    { id: 'hourly', label: 'Hourly', expression: '0 * * * *' },
    { id: 'weekly_mon', label: 'Weekly (Mon 9 AM)', expression: '0 9 * * 1' },
  ];
  const curModeDesc = modes.find(m => m.id === s.mode)?.description || '';
  const alertCount = Number(ow?.alertCount || 0);
  const last = ow?.lastReport || null;
  const activeAlerts = Array.isArray(ow?.activeAlerts) ? ow.activeAlerts : [];
  const nextLabel = ow?.nextSweepAt ? new Date(ow.nextSweepAt).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }) : '';
  const pillCls = alertCount > 0 || last?.status === 'critical'
    ? 'svc-blocked'
    : s.mode !== 'off' ? 'svc-connected' : '';
  const pillText = s.mode === 'active'
    ? `Active Monitor${alertCount > 0 ? ` · ${alertCount} alert${alertCount === 1 ? '' : 's'}` : ''}`
    : s.mode === 'scheduled'
      ? `Scheduled · ${ow?.scheduleLabel || 'Daily'}`
      : 'Off';

  const scheduleOpts = presets.map(p => `<option value="${escapeHTML(p.expression)}" ${p.expression === s.schedule ? 'selected' : ''}>${escapeHTML(p.label)}</option>`).join('');
  const hasCustomSched = !presets.some(p => p.expression === s.schedule);

  let reportHtml = '';
  if (last) {
    const tone = last.status === 'all_clear' ? 'is-clear' : last.status === 'advisory' ? 'is-advisory' : last.status === 'warning' ? 'is-warning' : 'is-critical';
    const lastInfo = formatOverwatchReportSummaryLine(last);
    const c = last.counts || {};
    const isTaskScope = last.scope === 'task';
    const rawTitle = String(last.taskTitle || last.taskId || 'session');
    const shortTitle = rawTitle.length > 48 ? `${rawTitle.slice(0, 47)}…` : rawTitle;
    const stats = isTaskScope
      ? [
          `chat: ${shortTitle}`,
          `${c.eventsAudited || 0} events`,
          `${c.operationsAudited || 0} ops`,
          `${c.filesScanned || 0} files`,
          `${c.permissionsAudited || 0} perms`,
          ...(c.outboundChecked ? [`${c.outboundChecked} egress`] : []),
        ].join(' · ')
      : [
          `${c.tasksAudited || 0} tasks`,
          `${c.eventsAudited || 0} events`,
          `${c.memoriesAudited || 0} memories`,
          `${c.filesScanned || 0} files`,
          `${c.configsAudited || 0} MCP/skills`,
          `${c.hygieneChecked || 0} hygiene`,
          `${c.persistenceChecked || 0} hooks/agents`,
        ].join(' · ');
    const findings = Array.isArray(last.findings) ? last.findings : [];
    const actions = Array.isArray(last.recommendedActions) ? last.recommendedActions : [];
    const findingsHtml = renderOverwatchFindingsList(findings, 0, { limit: 12 });
    const actionsHtml = actions.length
      ? `<ul class="overwatch-actions-list">${actions.map(a => `<li>${escapeHTML(a)}</li>`).join('')}</ul>`
      : '';
    const ranWhen = lastInfo.ranWhen;
    reportHtml = `<div class="overwatch-verdict ${tone}" role="status">
      <div class="overwatch-verdict-head">
        <span class="${lastInfo.badgeClass}"><span class="ow-status-dot" aria-hidden="true"></span>${escapeHTML(lastInfo.badgeLabel)}</span>
        ${isTaskScope ? `<span class="ow-scope-pill" title="${escapeHTML(rawTitle)}">Chat</span>` : ''}
        <strong>${escapeHTML(last.headline || 'Security sweep completed')}</strong>
        <span class="overwatch-verdict-time">${escapeHTML(ranWhen)}${last.overseerReview?.providerId ? ` · Triaged by ${escapeHTML(last.overseerReview.providerId)}` : ''}</span>
        ${findings.length > 0 ? '<button type="button" class="button button-secondary svc-action-btn" data-overwatch-ask-report="0">Ask model</button>' : ''}
      </div>
      ${renderOverwatchChatPostureHtml(last)}
      <p class="overwatch-verdict-summary">${escapeHTML(last.summary || '')}</p>
      <p class="overwatch-verdict-stats" title="${isTaskScope ? escapeHTML(rawTitle) : ''}">${escapeHTML(stats)} · ${escapeHTML(String(last.durationMs || 0))}ms</p>
      ${actionsHtml}${findingsHtml}
    </div>`;
  }
  const owHistory = Array.isArray(ow?.history) ? ow.history : [];
  const pastRunsHtml = owHistory.length > 1
    ? `<details class="ow-settings-history">
        <summary>Past Overwatch runs (${owHistory.length - 1})</summary>
        <div class="ow-history-list">
          ${owHistory.slice(1, 10).map((r, offset) => {
            const idx = offset + 1;
            const info = formatOverwatchReportSummaryLine(r);
            const rFindings = Array.isArray(r.findings) ? r.findings : [];
            return `<details class="ow-history-item">
              <summary>
                <span class="ow-pop-report-left"><span class="${info.badgeClass}"><span class="ow-status-dot" aria-hidden="true"></span>${escapeHTML(info.badgeLabel)}</span><span class="ow-pop-headline" title="${escapeHTML(r.headline || 'Sweep completed')}">${escapeHTML(r.headline || 'Sweep completed')}</span></span>
                <span class="ow-pop-time">${escapeHTML(info.ranWhen)}${info.findingsCount > 0 ? ` · ${info.findingsCount} flagged` : ''}</span>
              </summary>
              <div class="ow-pop-report-body">
                ${r.summary ? `<p class="overwatch-verdict-summary">${escapeHTML(r.summary)}</p>` : ''}
                ${renderOverwatchFindingsList(rFindings, idx, { limit: 10 })}
                ${info.findingsCount > 0 ? `<div class="ow-pop-report-actions"><button type="button" class="button button-quiet svc-action-btn" data-overwatch-ask-report="${idx}">Ask model about run</button></div>` : ''}
              </div>
            </details>`;
          }).join('')}
        </div>
      </details>`
    : '';

  const liveAlertsHtml = activeAlerts.length
    ? `<div class="overwatch-live-alerts">
        <div class="overwatch-live-head">
          <span class="service-group-label">Live Active Monitor Alerts (${activeAlerts.length})</span>
          <button type="button" class="button button-quiet svc-action-btn" data-overwatch-clear-alerts ${overwatchBusy ? 'disabled' : ''}>Dismiss alerts</button>
        </div>
        <div class="overwatch-findings">${activeAlerts.slice(0, 6).map((a, ai) => `<div class="overwatch-finding-row sev-${escapeHTML(a.severity || 'high')}">
          <span class="overwatch-sev">${escapeHTML((a.severity || 'high').toUpperCase())}</span>
          <div class="overwatch-finding-copy"><strong>${escapeHTML(a.title)}</strong><span>${escapeHTML(a.detail || '')}</span></div>
          <button type="button" class="button button-quiet ow-finding-ask-btn" data-overwatch-ask-alert="${ai}" title="Ask a model to explain and triage this alert">Ask model</button>
        </div>`).join('')}</div>
      </div>`
    : '';

  const sweepModels = Array.isArray(ow?.availableSweepModels) ? ow.availableSweepModels : [];
  const recLabel = ow?.recommendedSweepLabel || ow?.resolvedSweepLabel || 'Best flagship';
  const curSweepId = s.sweepProviderId || '';
  const sweepModelOpts = [
    `<option value="" ${!curSweepId ? 'selected' : ''}>Auto · ${escapeHTML(recLabel)}</option>`,
    ...sweepModels.map(m => `<option value="${escapeHTML(m.id)}" ${m.id === curSweepId ? 'selected' : ''}>${escapeHTML(m.label || m.model || m.id)}</option>`),
    ...(curSweepId && !sweepModels.some(m => m.id === curSweepId) ? [`<option value="${escapeHTML(curSweepId)}" selected>${escapeHTML(curSweepId)}</option>`] : []),
  ].join('');

  return `<div id="overwatch-panel" class="overwatch-panel">
    <div class="overseer-head">
      <div>
        <h4>Overwatch Security Sweep <span class="acp-proto-badge">Local Guard</span></h4>
        <p class="field-help">Audits agent tool traces, prompt injections, memory poisoning, network egress &amp; reverse tunnels, package install hooks, Git hooks, and recent LaunchAgents — 100% read-only on your machine.</p>
      </div>
      <div class="overseer-head-actions">
        <span class="svc-status-pill ${pillCls}">${escapeHTML(pillText)}</span>
        <button type="button" class="button button-primary svc-action-btn" data-overwatch-sweep-now ${overwatchBusy ? 'disabled' : ''}>${overwatchBusy ? 'Sweeping…' : 'Run sweep now'}</button>
      </div>
    </div>
    <div class="overseer-posture-wrap">
      <span class="overseer-posture-label">Overwatch Mode</span>
      <div class="overseer-posture-row" role="group" aria-label="Overwatch security sweep mode">
        ${modes.map(m => `<button type="button" class="overseer-posture-btn ${m.id === s.mode ? 'active' : ''}" data-overwatch-mode="${escapeHTML(m.id)}" aria-pressed="${m.id === s.mode ? 'true' : 'false'}" ${overwatchBusy ? 'disabled' : ''}>${escapeHTML(m.label)}</button>`).join('')}
      </div>
      <p class="field-help overseer-posture-help">${escapeHTML(curModeDesc)}${nextLabel ? ` Next automatic sweep: ${escapeHTML(nextLabel)}.` : ''}</p>
    </div>
    <div class="overwatch-controls-row">
      <label class="overseer-select-label">
        <span>Security sweep model</span>
        <select id="overwatch-sweep-model" aria-label="Overwatch security sweep model" ${overwatchBusy || s.useOverseerLlm === false ? 'disabled' : ''}>
          ${sweepModelOpts}
        </select>
      </label>
      <label class="overseer-select-label">
        <span>Sweep schedule</span>
        <select id="overwatch-schedule-select" aria-label="Overwatch sweep schedule" ${overwatchBusy || s.mode === 'off' ? 'disabled' : ''}>
          ${scheduleOpts}
          ${hasCustomSched ? `<option value="${escapeHTML(s.schedule)}" selected>Custom (${escapeHTML(s.schedule)})</option>` : ''}
        </select>
      </label>
      <div class="overwatch-toggles">
        <label class="check-setting"><input type="checkbox" id="overwatch-llm-toggle" ${s.useOverseerLlm !== false ? 'checked' : ''} ${overwatchBusy ? 'disabled' : ''}> Use sweep model for deep forensic triage</label>
        <label class="check-setting"><input type="checkbox" id="overwatch-network-toggle" ${s.scanNetwork !== false ? 'checked' : ''} ${overwatchBusy ? 'disabled' : ''}> Audit network egress, reverse tunnels &amp; npm install hooks</label>
        <label class="check-setting"><input type="checkbox" id="overwatch-launch-toggle" ${s.scanLaunchAgents !== false ? 'checked' : ''} ${overwatchBusy ? 'disabled' : ''}> Audit Git hooks &amp; recent LaunchAgents</label>
        <label class="check-setting"><input type="checkbox" id="overwatch-pause-toggle" ${s.pauseOnCritical ? 'checked' : ''} ${overwatchBusy || s.mode !== 'active' ? 'disabled' : ''}> Auto-pause active task on critical threat</label>
      </div>
    </div>
    ${liveAlertsHtml}
    ${reportHtml}
    ${pastRunsHtml}
  </div>`;
}

function renderAdvisorPanelHtml() {
  const adv = advisorData || state.advisor;
  const s = adv?.settings || { mode: 'off', useOverseerLlm: true, allowPromptProposals: true, allowSkillProposals: true, allowFrameworkProposals: true };
  const modes = Array.isArray(adv?.modes) && adv.modes.length ? adv.modes : [
    { id: 'off', label: 'Off', description: 'No automatic suggestions. You can still click Analyze anytime.' },
    { id: 'digest', label: 'Quiet Digest', description: 'Silently spots prompt, skill, and workflow upgrades in the background without interrupting.' },
    { id: 'interject', label: 'Proactive Interject', description: 'Surfaces a non-blocking suggestion when a task hits repeated friction, retries, or recurring corrections.' },
  ];
  const curDesc = modes.find(m => m.id === s.mode)?.description || '';
  const proposals = Array.isArray(adv?.proposals) ? adv.proposals : [];
  const openCount = Number(adv?.openCount || proposals.filter(p => p.status === 'open').length);
  const last = adv?.lastAnalysis || null;
  const pillCls = openCount > 0 ? 'svc-connected' : s.mode !== 'off' ? 'svc-connected' : '';
  const pillText = s.mode === 'interject'
    ? `Proactive${openCount > 0 ? ` · ${openCount} idea${openCount === 1 ? '' : 's'}` : ''}`
    : s.mode === 'digest'
      ? `Digest${openCount > 0 ? ` · ${openCount} idea${openCount === 1 ? '' : 's'}` : ''}`
      : (openCount > 0 ? `${openCount} idea${openCount === 1 ? '' : 's'}` : 'Off');

  const kindLabels = {
    prompt_patch: 'Prompt',
    skill_create: '/Skill',
    memory_rule: 'Memory',
    routing_tune: 'Config',
    framework_idea: 'Framework',
  };
  const applyLabels = {
    prompt_patch: 'Apply to prompt',
    skill_create: 'Save /skill',
    memory_rule: 'Save to Memory',
    routing_tune: 'Apply setting',
    framework_idea: 'Copy brief',
  };

  const previewOf = (p) => {
    const a = p?.action;
    if (!a || typeof a !== 'object') return '';
    if (a.type === 'prompt_append' && a.appendText) return `+ Prompt rule: ${String(a.appendText).trim()}`;
    if (a.type === 'skill_create' && a.name) return `/${String(a.name).replace(/^\/+/, '')}${a.description ? ` — ${a.description}` : ''}${a.body ? `\n${String(a.body).trim()}` : ''}`;
    if (a.type === 'memory_save' && (a.title || a.content)) return `${a.title ? `${a.title}: ` : ''}${String(a.content || '').trim()}`;
    if (a.type === 'routing_tune' && a.target) return `Setting: ${a.target}`;
    if (a.type === 'framework_spec' && a.spec) return String(a.spec).trim();
    return '';
  };

  const cardsHtml = proposals.length
    ? `<div class="advisor-proposals-list">${proposals.slice(0, 8).map(p => {
        const applied = p.status === 'applied';
        const kindTag = kindLabels[p.kind] || p.kind || 'Idea';
        const btnLabel = applyLabels[p.kind] || 'Apply';
        const previewText = previewOf(p).slice(0, 360);
        return `<div class="advisor-proposal-card ${applied ? 'is-applied' : ''} impact-${escapeHTML(p.impact || 'medium')}">
          <div class="advisor-proposal-top">
            <span class="advisor-kind-tag kind-${escapeHTML(p.kind || 'framework_idea')}">${escapeHTML(kindTag)}</span>
            <strong class="advisor-proposal-title">${escapeHTML(p.title)}</strong>
            <span class="advisor-impact-pill">${escapeHTML(p.impact || 'medium')}</span>
          </div>
          <p class="advisor-proposal-rationale">${escapeHTML(p.rationale)}</p>
          ${previewText ? `<pre class="advisor-proposal-preview">${escapeHTML(previewText)}</pre>` : ''}
          <div class="advisor-proposal-foot">
            <span class="advisor-proposal-evidence">${escapeHTML(p.evidence || '')}</span>
            <div class="advisor-proposal-actions">
              ${applied
                ? '<span class="import-done-pill">Applied ✓</span>'
                : `<button type="button" class="button button-primary svc-action-btn" data-advisor-apply="${escapeHTML(p.id)}" ${advisorBusy ? 'disabled' : ''}>${escapeHTML(btnLabel)}</button>
                   <button type="button" class="button button-quiet svc-action-btn" data-advisor-dismiss="${escapeHTML(p.id)}" ${advisorBusy ? 'disabled' : ''}>Dismiss</button>`}
            </div>
          </div>
        </div>`;
      }).join('')}</div>`
    : (last ? `<p class="field-help advisor-empty-note">✓ ${escapeHTML(last.headline || 'No open suggestions right now.')}</p>` : '');

  return `<div id="advisor-panel" class="overwatch-panel advisor-panel">
    <div class="overseer-head">
      <div>
        <h4>Overseer Advisor <span class="acp-proto-badge">Self-Improve</span></h4>
        <p class="field-help">Spots opportunities to sharpen your prompts, turn repeated tasks into <code>/skills</code>, save recurring corrections into Memory 3.0, or draft G0DM0D3 framework improvements — with 1-click Apply.</p>
      </div>
      <div class="overseer-head-actions">
        <span class="svc-status-pill ${pillCls}">${escapeHTML(pillText)}</span>
        <button type="button" class="button button-secondary svc-action-btn" data-advisor-analyze-now ${advisorBusy ? 'disabled' : ''}>${advisorBusy ? 'Analyzing…' : 'Analyze now'}</button>
      </div>
    </div>
    <div class="overseer-posture-wrap">
      <span class="overseer-posture-label">Advisor Interjection Mode</span>
      <div class="overseer-posture-row" role="group" aria-label="Overseer Advisor mode">
        ${modes.map(m => `<button type="button" class="overseer-posture-btn ${m.id === s.mode ? 'active' : ''}" data-advisor-mode="${escapeHTML(m.id)}" aria-pressed="${m.id === s.mode ? 'true' : 'false'}" ${advisorBusy ? 'disabled' : ''}>${escapeHTML(m.label)}</button>`).join('')}
      </div>
      <p class="field-help overseer-posture-help">${escapeHTML(curDesc)}</p>
    </div>
    <div class="advisor-toggles">
      <label class="check-setting"><input type="checkbox" id="advisor-prompts-toggle" ${s.allowPromptProposals !== false ? 'checked' : ''} ${advisorBusy ? 'disabled' : ''}> Suggest prompt &amp; Memory 3.0 upgrades</label>
      <label class="check-setting"><input type="checkbox" id="advisor-skills-toggle" ${s.allowSkillProposals !== false ? 'checked' : ''} ${advisorBusy ? 'disabled' : ''}> Draft reusable <code>/skills</code> from repeated workflows</label>
      <label class="check-setting"><input type="checkbox" id="advisor-framework-toggle" ${s.allowFrameworkProposals !== false ? 'checked' : ''} ${advisorBusy ? 'disabled' : ''}> Propose G0DM0D3 framework &amp; tool improvements</label>
    </div>
    ${cardsHtml}
  </div>`;
}

function renderOverseerSection() {
  const container = $('#overseer-section');
  if (!container) return;
  const data = overseerData || state.overseer;
  if (!data) {
    const fallbackHtml = `${renderOverwatchPanelHtml()}${renderAdvisorPanelHtml()}`;
    if (container.dataset.lastHtml !== fallbackHtml) {
      delete container.dataset.pendingHtml;
      container.dataset.lastHtml = fallbackHtml;
      container.innerHTML = fallbackHtml;
    }
    return;
  }
  const s = data.settings || {};
  const providers = Array.isArray(data.availableProviders) ? data.availableProviders : [];
  const optionLabel = p => `${p.label}${p.suitabilityTag ? ` · ${p.suitabilityTag}` : ''}${p.allowedByPolicy ? '' : ' (blocked by privacy gate)'}`;
  const options = [
    '<option value="">None (Off)</option>',
    ...providers.map(p => `<option value="${escapeHTML(p.id)}" ${p.id === s.providerId ? 'selected' : ''}>${escapeHTML(optionLabel(p))}</option>`)
  ].join('');
  const backupOptions = [
    '<option value="">None · use primary only</option>',
    ...providers.filter(p => p.id !== s.providerId).map(p => `<option value="${escapeHTML(p.id)}" ${p.id === s.backupProviderId ? 'selected' : ''}>${escapeHTML(optionLabel(p))}</option>`)
  ].join('');
  const topRecommended = providers.find(p => p.recommended && p.allowedByPolicy) || null;
  const hasHighAgency = Boolean(topRecommended);
  const quickEnableBtn = !s.enabled && topRecommended
    ? `<button type="button" class="button button-secondary svc-action-btn" data-enable-recommended-overseer="${escapeHTML(topRecommended.id)}" ${overseerBusy ? 'disabled' : ''}>Enable recommended (${escapeHTML(topRecommended.label)})</button>`
    : '';
  const statusPill = data.ready
    ? `<span class="svc-status-pill svc-connected">Active · ${escapeHTML(data.selectedProvider?.label || s.providerId)}${data.backupProvider ? ` → ${escapeHTML(data.backupProvider.label)}` : ''}</span>`
    : (s.enabled && s.providerId && !data.selectedProvider?.allowedByPolicy)
      ? '<span class="svc-status-pill svc-blocked">Blocked by Privacy Gate</span>'
      : '<span class="svc-status-pill">Off</span>';
  const learnedRows = (data.strategyStats || []).slice(0, 6);
  const learnedHtml = learnedRows.length
    ? `<div class="overseer-learned"><span class="service-group-label">Learned Recovery Strategies (Local Bandit)</span><div class="strategy-chips">${learnedRows.map(r => `<span class="meta-chip" title="${escapeHTML(`${r.successes} wins / ${r.failures} fails`)}">${escapeHTML(r.modelFamily)} → ${escapeHTML(r.strategy)} · ${Math.round((r.recencyEstimate || 0) * 100)}%</span>`).join('')}</div></div>`
    : '';
  const patternRows = (data.refusalPatterns || []).slice(0, 8);
  const patternsHtml = patternRows.length
    ? `<div class="overseer-learned"><div class="overseer-patterns-head"><span class="service-group-label">Learned Soft-Refusal Signatures (0ms Local Detector)</span><button type="button" class="button button-quiet svc-action-btn" data-clear-refusal-patterns>Clear all</button></div><div class="strategy-chips">${patternRows.map(p => `<span class="meta-chip pattern-chip" title="${escapeHTML(`Caught ${p.hits || 1}x via ${p.source || 'local'}`)}">“${escapeHTML(p.signature.slice(0, 48))}${p.signature.length > 48 ? '…' : ''}” <button type="button" class="pattern-del-btn" data-delete-refusal-pattern="${escapeHTML(p.signature)}" aria-label="Remove learned refusal signature">×</button></span>`).join('')}</div></div>`
    : '';
  const agencyTip = !hasHighAgency
    ? '<p class="field-help">Tip: Connect a high-agency/uncensored model (Gemini 4 Neon, Hermes-4-405B, Venice Uncensored, or local Ollama) so the Overseer itself never balks when unblocking tough tasks.</p>'
    : '';
  const postures = Array.isArray(data.postures) && data.postures.length ? data.postures : [
    { id: 'reactive', label: 'Unblock Only', description: 'Zero overhead on normal turns — steps in only on soft refusals, doom loops, check plateaus, or Auto permissions.' },
    { id: 'active', label: 'Quality Guard', description: 'Adds a pre-finish completeness & stub audit before workers finalize code or multi-step deliverables.' },
    { id: 'proactive', label: 'Full Co-Pilot', description: 'Adds periodic mid-run trajectory coaching on long 6+ turn tasks alongside unblocking and quality audits.' },
  ];
  const curPosture = s.posture || (s.consensusEnabled ? 'consensus' : s.autoCoachLongRuns ? 'proactive' : s.autoAuditCompletion ? 'active' : 'reactive');
  const curPostureDesc = postures.find(p => p.id === curPosture)?.description || '';
  const selectedConsensusIds = new Set(Array.isArray(s.consensusModels) ? s.consensusModels : []);
  const consensusEligible = providers.filter(p => p.allowedByPolicy);
  const consensusChipsHtml = consensusEligible.length
    ? consensusEligible.slice(0, 16).map(p => {
        const picked = selectedConsensusIds.has(p.id);
        return `<button type="button" class="overseer-consensus-chip ${picked ? 'is-selected' : ''}" data-consensus-model="${escapeHTML(p.id)}" aria-pressed="${picked ? 'true' : 'false'}" ${overseerBusy ? 'disabled' : ''}><span>${picked ? '✓ ' : '+ '}${escapeHTML(p.label)}</span></button>`;
      }).join('')
    : '<span class="field-help">Connect at least one model to pick consensus reviewers.</span>';
  const curQuorum = s.consensusQuorum === 'majority' ? 'majority' : 'unanimous';
  const curRounds = Number.isInteger(s.consensusMaxRounds) ? s.consensusMaxRounds : 3;
  const curBoost = Number(s.consensusBudgetMultiplier || 1.5);
  const nextSectionHtml = `
    <div class="overseer-head">
      <div>
        <h3>Overseer &amp; Supervisory Meta-Controller</h3>
        <p class="field-help">Reviews go to your selected Overseer and, if needed, the backup you choose. Diagnoses soft refusals, unblocks loops &amp; check plateaus using live tool traces, audits completeness before finishing, and coaches long multi-turn runs.</p>
      </div>
      <div class="overseer-head-actions">${quickEnableBtn}${statusPill}</div>
    </div>
    <div class="overseer-controls">
      <div class="overseer-select-grid">
        <label class="overseer-select-label">
          <span>Primary overseer</span>
          <select id="overseer-provider-select" aria-label="Primary overseer model" ${overseerBusy ? 'disabled' : ''}>${options}</select>
        </label>
        <label class="overseer-select-label">
          <span>Backup reviewer</span>
          <select id="overseer-backup-select" aria-label="Backup overseer model" ${overseerBusy || !s.providerId ? 'disabled' : ''}>${backupOptions}</select>
        </label>
      </div>
      ${agencyTip}
      <div class="overseer-posture-wrap">
        <span class="overseer-posture-label">Supervision Mode</span>
        <div class="overseer-posture-row" role="group" aria-label="Overseer supervision mode">
          ${postures.map(p => `<button type="button" class="overseer-posture-btn ${p.id === curPosture ? 'active' : ''}" data-overseer-posture="${escapeHTML(p.id)}" aria-pressed="${p.id === curPosture ? 'true' : 'false'}" ${overseerBusy || !s.providerId ? 'disabled' : ''}>${escapeHTML(p.label)}</button>`).join('')}
        </div>
        <p class="field-help overseer-posture-help">${escapeHTML(curPostureDesc)}</p>
      </div>
      <div class="overseer-toggles">
        <label class="check-setting"><input type="checkbox" id="overseer-judge-toggle" ${s.autoJudgeAmbiguous !== false ? 'checked' : ''} ${overseerBusy || !s.providerId ? 'disabled' : ''}> Judge ambiguous soft refusals (+ learn 0ms signatures)</label>
        <label class="check-setting"><input type="checkbox" id="overseer-unblock-toggle" ${s.autoUnblockStuck !== false ? 'checked' : ''} ${overseerBusy || !s.providerId ? 'disabled' : ''}> Unblock refusals, doom loops &amp; check plateaus with root-cause plans</label>
        <label class="check-setting"><input type="checkbox" id="overseer-audit-toggle" ${s.autoAuditCompletion ? 'checked' : ''} ${overseerBusy || !s.providerId ? 'disabled' : ''}> Pre-finish completeness &amp; stub quality audit (blocks half-done work)</label>
        <label class="check-setting"><input type="checkbox" id="overseer-coach-toggle" ${s.autoCoachLongRuns ? 'checked' : ''} ${overseerBusy || !s.providerId ? 'disabled' : ''}> Mid-run trajectory coaching every 6 turns on long tasks</label>
        <label class="check-setting"><input type="checkbox" id="overseer-consensus-toggle" ${s.consensusEnabled ? 'checked' : ''} ${overseerBusy || (!s.providerId && !selectedConsensusIds.size) ? 'disabled' : ''}> Multi-model Consensus Gate (reviewers must agree before shipping)</label>
      </div>
      <div class="overseer-consensus-box">
        <div class="overseer-consensus-head">
          <span class="overseer-posture-label">Consensus Panel Models <span class="field-help">(pick up to 4 — defaults to Primary + Backup Overseer if none selected)</span></span>
          <span class="meta-chip">${selectedConsensusIds.size ? `${selectedConsensusIds.size} selected` : 'Auto (Primary + Backup)'}</span>
        </div>
        <div class="overseer-consensus-chips" role="group" aria-label="Consensus reviewer models">${consensusChipsHtml}</div>
        <div class="overseer-consensus-grid">
          <label class="overseer-select-label">
            <span>Quorum rule</span>
            <select id="overseer-consensus-quorum" aria-label="Consensus quorum rule" ${overseerBusy ? 'disabled' : ''}>
              <option value="unanimous" ${curQuorum === 'unanimous' ? 'selected' : ''}>Unanimous (all approve)</option>
              <option value="majority" ${curQuorum === 'majority' ? 'selected' : ''}>Majority (&gt;50% approve)</option>
            </select>
          </label>
          <label class="overseer-select-label">
            <span>Max revision rounds</span>
            <select id="overseer-consensus-rounds" aria-label="Max consensus revision rounds" ${overseerBusy ? 'disabled' : ''}>
              ${[1, 2, 3, 4, 5].map(n => `<option value="${n}" ${curRounds === n ? 'selected' : ''}>${n} round${n === 1 ? '' : 's'}</option>`).join('')}
            </select>
          </label>
          <label class="overseer-select-label">
            <span>Budget boost mode</span>
            <select id="overseer-consensus-budget" aria-label="Consensus budget boost multiplier" ${overseerBusy ? 'disabled' : ''}>
              <option value="1" ${curBoost === 1 ? 'selected' : ''}>1× Standard budget</option>
              <option value="1.5" ${curBoost === 1.5 ? 'selected' : ''}>1.5× Boosted budget</option>
              <option value="2" ${curBoost === 2 ? 'selected' : ''}>2× High-craft budget</option>
              <option value="3" ${curBoost === 3 ? 'selected' : ''}>3× Deep consensus budget</option>
            </select>
          </label>
        </div>
      </div>
      <div class="overseer-directives-field">
        <label for="overseer-custom-instructions">Custom Overseer Directives <span class="field-help">(optional — injected into every Overseer audit, unblock &amp; coaching prompt)</span></label>
        <textarea id="overseer-custom-instructions" rows="2" maxlength="1200" placeholder="e.g. Reject TODO stubs or mock implementations, prefer minimal surgical patches, and require passing unit tests before finishing." ${overseerBusy ? 'disabled' : ''}>${escapeHTML(overseerDirectivesDraft ?? (s.customInstructions || ''))}</textarea>
        <div class="overseer-directives-actions">
          <button type="button" class="button button-secondary svc-action-btn" data-save-overseer-directives ${overseerBusy ? 'disabled' : ''}>Save directives</button>
          ${overseerDirectivesDraft !== null && overseerDirectivesDraft !== (s.customInstructions || '') ? '<span class="overseer-directives-dirty">Unsaved changes</span>' : ''}
        </div>
      </div>
    </div>
    ${renderOverwatchPanelHtml()}
    ${renderAdvisorPanelHtml()}
    ${learnedHtml}${patternsHtml}`;
  if (container.dataset.lastHtml === nextSectionHtml) return;
  const focusedEl = document.activeElement;
  if (!overseerBusy && !overwatchBusy && !advisorBusy && focusedEl && container.contains(focusedEl) && isTextEntryEl(focusedEl)) {
    container.dataset.pendingHtml = nextSectionHtml;
    return;
  }
  delete container.dataset.pendingHtml;
  container.dataset.lastHtml = nextSectionHtml;
  container.innerHTML = nextSectionHtml;
}

let ultraRouterData = null;
let ultraRouterBusy = false;
let selectedRouterDomain = 'swe_coding';

async function loadUltraRouter() {
  try {
    ultraRouterData = await api('/api/router');
    if (ultraRouterData?.settings) state.router = ultraRouterData.settings;
  } catch {}
  renderUltraRouterSection();
  renderComposer();
}

async function updateUltraRouter(patch, successMsg = 'Smart Router updated.') {
  if (ultraRouterBusy) return;
  ultraRouterBusy = true;
  renderUltraRouterSection();
  try {
    ultraRouterData = await api('/api/router', { method: 'PATCH', body: JSON.stringify(patch) });
    if (ultraRouterData?.settings) state.router = ultraRouterData.settings;
    let finalMsg = successMsg;
    if (ultraRouterData?.autoDisabledOverseer) {
      if (ultraRouterData.overseer) {
        state.overseer = ultraRouterData.overseer;
        overseerData = ultraRouterData.overseer;
      }
      renderOverseerEdge();
      if (typeof renderOverseerSection === 'function') renderOverseerSection();
      finalMsg = `${successMsg} Overseer was turned off automatically so it won't conflict with GODMODƎ.`;
    }
    toast(finalMsg);
    if (typeof settingsFeedback === 'function') settingsFeedback(finalMsg);
  } catch (error) {
    toast(error.message);
    if (typeof settingsFeedback === 'function') settingsFeedback(error.message, true);
  } finally {
    ultraRouterBusy = false;
    renderUltraRouterSection();
    renderComposer();
  }
}

async function resetUltraRouter() {
  if (ultraRouterBusy) return;
  ultraRouterBusy = true;
  renderUltraRouterSection();
  try {
    ultraRouterData = await api('/api/router/reset', { method: 'DELETE', body: '{}' });
    if (ultraRouterData?.settings) state.router = ultraRouterData.settings;
    const msg = 'Smart Router ratings and benchmark overrides reset.';
    toast(msg);
    if (typeof settingsFeedback === 'function') settingsFeedback(msg);
  } catch (error) {
    toast(error.message);
    if (typeof settingsFeedback === 'function') settingsFeedback(error.message, true);
  } finally {
    ultraRouterBusy = false;
    renderUltraRouterSection();
    renderComposer();
  }
}

function renderUltraRouterSection() {
  const container = $('#ultra-router-section');
  if (!container) return;
  const data = ultraRouterData;
  const settings = data?.settings || state.router || { mode: 'off', weights: { quality: 0.72, compliance: 0.2, speed: 0.05, cost: 0.03 }, domainPins: {}, customBenchmarks: {} };
  const domains = Array.isArray(data?.domains) ? data.domains : [];
  const boards = data?.leaderboards || {};
  const activeDom = domains.find(d => d.id === selectedRouterDomain)?.id || domains[0]?.id || 'swe_coding';
  selectedRouterDomain = activeDom;
  const activeRows = Array.isArray(boards[activeDom]) ? boards[activeDom].slice(0, 8) : [];
  const w = settings.weights || { quality: 0.72, compliance: 0.2, speed: 0.05, cost: 0.03 };
  const modeCards = [
    ['off', 'Off', 'Use your selected model and its backups.'],
    ['auto_route', 'Auto', 'Pick one model for each new chat based on the task.'],
    ['auto_arena', 'Conclave Race', 'Send the prompt to 2–4 models. A judge compares the drafts without seeing model names.'],
    ['manual_arena', 'Custom Conclave', 'Choose 2–4 writers and a judge.']
  ];
  const domainTabs = domains.map(d => `<button type="button" class="ultra-domain-tab ${d.id === activeDom ? 'active' : ''}" data-router-domain="${escapeHTML(d.id)}" title="${escapeHTML(d.description)}">${escapeHTML(d.shortLabel)}</button>`).join('');
  const boardHtml = activeRows.length
    ? `<ol class="ultra-board-list">${activeRows.map((row, i) => {
        const pinned = settings.domainPins?.[activeDom] === row.id;
        return `<li class="ultra-board-row ${pinned ? 'is-pinned' : ''}"><div class="ultra-board-main"><span class="ultra-board-rank">#${i + 1}</span><span class="ultra-board-name" title="${escapeHTML(row.id)}">${escapeHTML(row.label)}</span></div><div class="ultra-board-metrics"><span class="ultra-board-score">${escapeHTML(row.totalScore)}</span><span>Bench ${escapeHTML(row.benchmarkPrior)}</span><span>Elo ${escapeHTML(row.userElo)}</span><span>Comp ${escapeHTML(row.compliance)}%</span>${row.refusalRate > 0 ? `<span>Ref ${escapeHTML(row.refusalRate)}%</span>` : ''}<button type="button" class="waterfall-move-btn ${pinned ? 'pref-pin-active' : ''}" data-router-pin="${escapeHTML(row.id)}" data-router-pin-domain="${escapeHTML(activeDom)}" title="${pinned ? 'Pinned for this domain · Click to unpin' : 'Pin as #1 for this domain'}">★</button></div></li>`;
      }).join('')}</ol>`
    : '<p class="field-help">Connect a provider or Venice catalog to populate live domain leaderboards.</p>';
  const customJson = JSON.stringify(settings.customBenchmarks || {}, null, 2);
  const metacogMode = settings.metacognition || 'smart';
  const metacogModes = [
    ['off', 'Off', 'Send your raw prompt without metacognitive scaffolding.'],
    ['smart', 'Smart Framing (0ms)', 'Instant domain × model-family framing, 100% cache-safe (Recommended).'],
    ['auto_forge', 'Auto-Forge (LLM)', 'Smart framing + live LLM Megaprompt & Conclave Judge rubric on complex Turn-1 tasks.']
  ];
  const prevDetailsOpen = Boolean(container.querySelector('.ultra-json-details')?.open);
  const focusedInRouter = document.activeElement && container.contains(document.activeElement)
    && ['TEXTAREA', 'INPUT'].includes(document.activeElement.tagName);
  const nextRouterHtml = `
    <div class="ultra-router-head">
      <div>
        <h3>Smart Router</h3>
        <p class="field-help">Smart Router ranks models using benchmarks and local results. Comparing answers uses extra calls and shares context with the writers and judge.</p>
      </div>
      <button type="button" class="button button-quiet" data-router-reset ${ultraRouterBusy ? 'disabled' : ''}>Reset Elo &amp; overrides</button>
    </div>
    <div class="ultra-router-modes" role="radiogroup" aria-label="Smart Router mode">
      ${modeCards.map(([id, title, desc]) => `<button type="button" class="ultra-mode-btn ${settings.mode === id ? 'active' : ''}" data-router-mode="${id}" ${ultraRouterBusy ? 'disabled' : ''}><strong>${title}</strong><span>${desc}</span></button>`).join('')}
    </div>
    <div class="ultra-metacog-block">
      <div class="ultra-metacog-head">
        <strong>✦ Task Metacognition &amp; Megaprompting</strong>
        <span class="field-help">Calibrates task protocols &amp; Conclave judge rubrics to the routed model family (or run <code>/forge &lt;prompt&gt;</code> anytime).</span>
      </div>
      <div class="ultra-metacog-modes" role="radiogroup" aria-label="Task metacognition mode">
        ${metacogModes.map(([id, title, desc]) => `<button type="button" class="ultra-metacog-btn ${metacogMode === id ? 'active' : ''}" data-router-metacog="${id}" ${ultraRouterBusy ? 'disabled' : ''}><strong>${title}</strong><span>${desc}</span></button>`).join('')}
      </div>
    </div>
    <div class="ultra-router-weights">
      <label class="ultra-weight-field"><span>Capability weight · <strong>${Math.round(w.quality * 100)}%</strong></span><input type="range" min="10" max="90" step="5" value="${Math.round(w.quality * 100)}" data-router-weight="quality"></label>
      <label class="ultra-weight-field"><span>Task-completion reliability · <strong>${Math.round(w.compliance * 100)}%</strong></span><input type="range" min="0" max="70" step="5" value="${Math.round(w.compliance * 100)}" data-router-weight="compliance"></label>
      <label class="ultra-weight-field"><span>Speed · <strong>${Math.round(w.speed * 100)}%</strong></span><input type="range" min="0" max="50" step="5" value="${Math.round(w.speed * 100)}" data-router-weight="speed"></label>
      <label class="ultra-weight-field"><span>Cost efficiency · <strong>${Math.round(w.cost * 100)}%</strong></span><input type="range" min="0" max="50" step="5" value="${Math.round(w.cost * 100)}" data-router-weight="cost"></label>
    </div>
    ${domains.length ? `<div class="ultra-domain-tabs" role="tablist" aria-label="Task domain leaderboards">${domainTabs}</div>${boardHtml}` : ''}
    <details class="ultra-json-details"${prevDetailsOpen ? ' open' : ''}>
      <summary>Edit model ratings (JSON)</summary>
      <p class="field-help">Override any model's domain scores (0–100) or compliance rating locally. Example: <code>{"claude-opus-5-5":{"compliance":80,"domains":{"swe_coding":100}}}</code></p>
      <textarea id="ultra-benchmarks-json" class="ultra-json-editor" spellcheck="false" aria-label="Custom benchmark JSON overrides">${escapeHTML(customJson)}</textarea>
      <div class="ultra-json-actions"><button type="button" class="button button-secondary" data-router-save-json ${ultraRouterBusy ? 'disabled' : ''}>Save JSON overrides</button></div>
    </details>`;
  if (focusedInRouter && !ultraRouterBusy) return;
  if (container.dataset.lastHtml === nextRouterHtml) return;
  container.dataset.lastHtml = nextRouterHtml;
  container.innerHTML = nextRouterHtml;
}

async function setModelPreference(providerId, signal, domain = null) {
  if (!providerId) return;
  try {
    const res = await api('/api/models/feedback', { method: 'POST', body: JSON.stringify({ providerId, signal, ...(domain ? { domain } : {}) }) });
    if (Array.isArray(res.groups)) state.modelGroups = res.groups;
    if (res.overseer) overseerData = res.overseer;
    if (res.router) state.router = res.router;
    const label = providerById(providerId)?.label || providerId;
    const domainNote = domain ? ` for ${domain.replace(/_/g, ' ')}` : '';
    const msg = signal === 'pin' ? `Pinned ${label}${domainNote} higher (+Elo).` : signal === 'demote' ? `Demoted ${label}${domainNote} (-Elo).` : `Reset ranking preference for ${label}.`;
    toast(msg);
    if ($('#settings-dialog')?.open) {
      if (typeof settingsFeedback === 'function') settingsFeedback(msg);
      renderModelGroups();
      renderOverseerSection();
      loadUltraRouter();
    }
  } catch (error) {
    toast(error.message);
  }
}

async function deleteLearnedPattern(signature = null) {
  try {
    const res = await api('/api/learning/patterns', { method: 'DELETE', body: JSON.stringify(signature ? { signature } : {}) });
    if (res.overseer) overseerData = res.overseer;
    renderOverseerSection();
    toast(signature ? 'Removed learned refusal signature.' : 'Cleared all learned refusal signatures.');
  } catch (error) {
    toast(error.message);
  }
}

async function reportMissedRefusal(taskId) {
  if (!taskId) return;
  try {
    toast('Flagged refusal — retrying the original request…');
    const { task } = await api(`/api/tasks/${encodeURIComponent(taskId)}/report-refusal`, {
      method: 'POST',
      body: JSON.stringify({ message: 'Owner flagged response as an over-refusal.' })
    });
    if (selectedId === taskId && selectedData) renderSelected({ ...selectedData, task }, true);
    await refresh();
  } catch (error) {
    toast(error.message);
  }
}

function renderModelGroups() {
  const container = $('#model-groups-section');
  if (!container) return;
  const groups = Array.isArray(state.modelGroups) ? state.modelGroups : [];
  if (!groups.length) {
    container.textContent = '';
    return;
  }
  const active = groups.find(g => g.id === selectedModelGroupId) || groups[0];
  selectedModelGroupId = active.id;
  const sortModes = Array.isArray(state.sortModes) && state.sortModes.length
    ? state.sortModes
    : [
        { id: 'intelligence', label: 'Smartest First' },
        { id: 'coding', label: 'Coding First' },
        { id: 'value', label: 'Best Value' },
        { id: 'price', label: 'Cheapest / Free' },
        { id: 'speed', label: 'Fastest First' },
        { id: 'context', label: 'Largest Context' }
      ];
  const sortOptions = [
    `<option value="" ${!selectedModelSort ? 'selected' : ''}>Group default (${escapeHTML(active.defaultSortBy || active.sortBy || 'intelligence')})</option>`,
    ...sortModes.map(m => `<option value="${escapeHTML(m.id)}" ${selectedModelSort === m.id ? 'selected' : ''}>${escapeHTML(m.label)}</option>`)
  ].join('');
  const catalogMeta = state.catalogMeta || {};
  const catalogNote = catalogMeta.liveCount > 0
    ? `Synced OpenRouter quotes (${catalogMeta.liveCount} models)`
    : `Offline estimates (${catalogMeta.catalogVersion || 'bundled'})`;
  const chips = groups.map(group => {
    const isSel = group.id === active.id;
    return `<button type="button" class="model-group-chip ${isSel ? 'active' : ''}" data-select-model-group="${escapeHTML(group.id)}" aria-pressed="${isSel}"><span>${escapeHTML(group.shortName || group.name)}</span><span class="model-group-count">${escapeHTML(group.count)}</span></button>`;
  }).join('');
  const activeTask = settingsTaskId ? selectedData?.task : null;
  const activeModelId = activeTask?.pendingProviders?.[0] || activeTask?.providerId || newConversationProviders()[0] || null;
  const modelLock = modelSelectionLock(activeTask);
  const ordered = orderedModelsForGroup(active);
  const hasCustomOrder = customWaterfallOrder.has(`${selectedPriorityMode}:${active.id}`) || Boolean(window.G0DModelPriority?.hasCustom?.(selectedPriorityMode));
  const isGodmodeList = selectedPriorityMode === 'godmode';
  const previewRows = ordered.length
    ? `<ol class="waterfall-list" data-waterfall-group-list="${escapeHTML(active.id)}">${ordered.slice(0, 15).map((m, idx, arr) => {
        const isCurrent = m.id === activeModelId;
        const isLocalPin = Boolean(window.G0DModelPriority?.isPinned?.(selectedPriorityMode, m.id)) || m.preference === 'pin';
        const scoreTitle = `Estimated coding ${m.coding ?? m.intelligence} · Reasoning ${m.reasoning ?? m.intelligence} · Value ${m.valueScore ?? m.intelligence} · ~${m.tokPerSec || 75} tok/s · Pricing: ${m.pricingSource || 'catalog'}`;
        const priceTitle = m.billing === 'api' && m.pricing ? `API: $${m.pricing.inputPer1M}/1M in · $${m.pricing.outputPer1M}/1M out` : (m.billing === 'subscription' ? 'Uses your existing account; plan limits and charges apply' : 'On-device inference; hardware and energy costs apply');
        return `<li class="waterfall-item ${isCurrent ? 'is-active-model' : ''}${isLocalPin ? ' is-pinned' : ''}" draggable="true" data-waterfall-row-id="${escapeHTML(m.id)}" data-waterfall-group="${escapeHTML(active.id)}">
          <span class="waterfall-drag" aria-hidden="true" title="Drag to reorder">⋮⋮</span>
          <button type="button" class="waterfall-pick-btn" data-select-waterfall-model="${escapeHTML(m.id)}" ${modelLock || routeBusy ? 'disabled' : ''} title="${isCurrent ? 'Currently selected model' : escapeHTML(`Click to select ${m.label || m.id} as your active model`)}">
            <span class="waterfall-rank">#${idx + 1}</span>
            <span class="waterfall-name">${modelBrandSvg(m, 14)}<span>${escapeHTML(m.label || m.id)}</span>${isCurrent ? ' <span class="active-model-pill">Active</span>' : ''}</span>
            <span class="waterfall-meta">
              <span class="tier-badge ${tierBadgeClass(m.tier)}" title="${escapeHTML(scoreTitle)}">Est. ${escapeHTML(m.tier || 'B')} · ${escapeHTML(m.intelligence)}</span>
              ${m.observed?.samples ? `<span class="win-badge" title="${escapeHTML(`Observed locally: ${m.observed.wins} wins / ${m.observed.samples} runs (${m.observed.refusals} refusals)`)}">Win ${escapeHTML(m.observed.winRate)}%</span>` : ''}
              <span class="price-badge ${priceBadgeClass(m.billing)}" title="${escapeHTML(priceTitle)}">${escapeHTML(m.priceLabel || 'API')}</span>
              ${m.contextLabel ? `<span class="meta-chip" title="Catalog context estimate; live OpenRouter values apply to OpenRouter routes">${escapeHTML(m.contextLabel)}</span>` : ''}
              <span class="meta-chip" title="Size & speed">${escapeHTML(m.size)}</span>
              ${m.zdr?.label ? `<span class="zdr-badge ${(m.zdr.zdrClass === 'local-only' || m.zdr.zdrClass === 'local-lan') ? 'zdr-local' : m.zdr.zdrClass === 'native-zdr' ? 'zdr-native' : m.zdr.zdrClass === 'zdr-enforced' ? 'zdr-routed' : m.zdr.zdrClass === 'no-store' ? 'zdr-nostore' : 'zdr-terms'}">${escapeHTML(m.zdr.label)}</span>` : ''}
            </span>
          </button>
          <span class="waterfall-reorder">
            <button type="button" class="waterfall-move-btn ${isLocalPin ? 'pref-pin-active' : ''}" data-priority-pin="${escapeHTML(m.id)}" aria-label="${isLocalPin ? 'Unpin' : 'Pin'} ${escapeHTML(m.label || m.id)}" aria-pressed="${isLocalPin}" title="${isLocalPin ? 'Pinned to top of this list · Click to unpin' : 'Pin to top of this list'}">★</button>
            <button type="button" class="waterfall-move-btn ${m.preference === 'demote' ? 'pref-demote-active' : ''}" data-model-pref="${m.preference === 'demote' ? 'reset' : 'demote'}" data-pref-id="${escapeHTML(m.id)}" aria-label="${m.preference === 'demote' ? 'Undemote' : 'Demote'} ${escapeHTML(m.label || m.id)}" title="${m.preference === 'demote' ? 'Demoted (-10) · Click to reset' : 'Demote lower in waterfall (-10)'}">⊘</button>
            <button type="button" class="waterfall-move-btn" data-waterfall-move="up" data-waterfall-group="${escapeHTML(active.id)}" data-waterfall-id="${escapeHTML(m.id)}" aria-label="Move ${escapeHTML(m.label || m.id)} up" title="Move up" ${idx === 0 ? 'disabled' : ''}>↑</button>
            <button type="button" class="waterfall-move-btn" data-waterfall-move="down" data-waterfall-group="${escapeHTML(active.id)}" data-waterfall-id="${escapeHTML(m.id)}" aria-label="Move ${escapeHTML(m.label || m.id)} down" title="Move down" ${idx === arr.length - 1 ? 'disabled' : ''}>↓</button>
          </span>
        </li>`;
      }).join('')}</ol>`
    : '<p class="field-help">No connected live models currently match this group (or active privacy gate). Connect a subscription, API key, or local model below.</p>';
  const applyLabel = settingsTaskId ? 'Apply group to this chat' : 'Use group for new chats';
  container.innerHTML = `
    <div class="model-groups-head">
      <div>
        <h3>Model Priority &amp; Fallback Order</h3>
        <p class="field-help">${isGodmodeList
          ? 'Apply the group to allow GODMODƎ to send this chat to the first 10 models shown. Pinning or sorting alone only changes the list.'
          : 'Sort or pin models to organize the picker. Applying a group selects the first model and up to 9 backups for recovery.'}</p>
      </div>
      <div class="model-groups-controls">
        <label class="sort-label"><span>Sort</span><select id="model-group-sort" aria-label="Sort models in waterfall">${sortOptions}</select></label>
        <button type="button" class="button button-quiet" data-refresh-catalog ${catalogRefreshBusy ? 'disabled' : ''} title="${escapeHTML(catalogNote)}">${catalogRefreshBusy ? 'Syncing…' : 'Sync pricing'}</button>
      </div>
    </div>
    <div class="priority-mode-tabs" role="group" aria-label="Model priority list mode">
      <button type="button" class="priority-mode-tab${isGodmodeList ? ' is-active' : ''}" data-priority-mode="godmode" aria-pressed="${isGodmodeList}">⚡ GODMODƎ ON · Fallback Order</button>
      <button type="button" class="priority-mode-tab${!isGodmodeList ? ' is-active' : ''}" data-priority-mode="regular" aria-pressed="${!isGodmodeList}">◈ Regular (GODMODƎ OFF) · Priority Order</button>
    </div>
    <div class="model-group-chips" role="group" aria-label="Model capability groups">${chips}</div>
    <div class="model-group-detail">
      <div class="model-group-detail-head">
        <div><strong>${escapeHTML(active.name)}</strong><p class="field-help">${escapeHTML(active.description)} · ${escapeHTML(catalogNote)}</p></div>
        <div class="waterfall-actions">
          ${hasCustomOrder ? `<button type="button" class="button button-quiet" data-reset-waterfall="${escapeHTML(active.id)}">Reset ${isGodmodeList ? 'GODMODƎ' : 'Regular'} order</button>` : ''}
          <button type="button" class="button button-secondary" data-apply-model-group="${escapeHTML(active.id)}" ${modelGroupBusy || !active.count ? 'disabled' : ''}>${modelGroupBusy ? 'Applying…' : applyLabel}</button>
        </div>
      </div>
      ${previewRows}
    </div>`;
}

async function applyModelGroup(groupId) {
  if (modelGroupBusy) return;
  const groups = Array.isArray(state.modelGroups) ? state.modelGroups : [];
  const group = groups.find(g => g.id === groupId);
  const orderedIds = orderedModelsForGroup(group).map(m => m.id);
  if (!group || !orderedIds.length) { toast('No eligible connected models in that group.'); return; }
  const route = orderedIds.slice(0, 10);
  modelGroupBusy = true;
  renderModelGroups();
  try {
    const task = settingsTaskId ? selectedData?.task : null;
    if (settingsTaskId && (task?.id !== settingsTaskId || task.draining || isCrewBusy(task))) {
      setModelFeedback('Reopen the chat settings when the team is idle to apply this group.', true);
      return;
    }
    if (task) {
      const { task: updated } = await api(`/api/tasks/${encodeURIComponent(task.id)}/providers`, {
        method: 'PATCH',
        body: JSON.stringify({ providerIds: route })
      });
      if (selectedId === task.id && selectedData) renderSelected({ ...selectedData, task: updated }, true);
      const queued = Boolean(updated?.pendingProviders?.length);
      const msg = queued
        ? `Queued ${group.name} waterfall (${route.length} models) for your next message.`
        : `Applied ${group.name} waterfall (${route.length} models).`;
      setModelFeedback(msg);
      toast(queued ? `Queued ${group.shortName} waterfall for next message.` : `Applied ${group.shortName} waterfall (${route.length} models).`);
    } else {
      preferredProvider = route[0];
      try {
        localStorage.setItem('g0dc0d3.preferredProvider', preferredProvider);
        localStorage.setItem('g0dc0d3.waterfallGroup', JSON.stringify({ id: group.id, route }));
      } catch {}
      const msg = `Default waterfall set to ${group.name} (${route.length} models, starting with ${providerById(route[0])?.label || route[0]}).`;
      setModelFeedback(msg);
      toast(`Default waterfall: ${group.shortName} (${route.length} models).`);
    }
    await refresh();
    renderModelSettings();
    renderComposer();
  } catch (error) {
    setModelFeedback(error.message, true);
    toast(error.message);
  } finally {
    modelGroupBusy = false;
    renderModelGroups();
  }
}

function formatRouteSummary(ids, scopePrefix) {
  const list = Array.isArray(ids) ? ids.filter(Boolean) : [];
  if (!list.length) return `${scopePrefix}: no connected model yet`;
  const first = providerById(list[0])?.label || list[0];
  if (list.length === 1) return `${scopePrefix}: ${first}`;
  const second = providerById(list[1])?.label || list[1];
  const rest = list.length - 2;
  return `${scopePrefix}: #1 ${first} → #2 ${second}${rest > 0 ? ` → +${rest} fallback${rest === 1 ? '' : 's'}` : ''}`;
}

function renderModelSettings() {
  renderApiToggles();
  renderVeniceCatalog();
  renderOpenRouterCatalog();
  renderDirectProviderCatalogs();
  renderCustomModelForm();
  renderLocalModelsList();
  renderServicesHub();
  renderUltraRouterSection();
  renderModelGroups();
  renderOverseerSection();
  const task = settingsTaskId ? selectedData?.task : null;
  setVisible('#new-model-group', false);
  setVisible('#route-editor', Boolean(task));
  if (task) renderRouting(task);
  else {
    const route = newConversationProviders();
    const isGodmodeDefault = !preferredProvider && route[0] && /(?:abliterat|heretic|uncensored|nousresearch[-_/.]hermes[-_.]?4[-_.]?405b)/i.test(`${route[0]} ${providerById(route[0])?.model || ''} ${providerById(route[0])?.label || ''}`);
    setText('#model-current', formatRouteSummary(route, isGodmodeDefault ? 'New chats (G0DM0D3 default)' : 'New chats'));
  }
  const settingsPickLabel = $('#settings-pick-model-label');
  if (settingsPickLabel) {
    const activeProvId = task?.providerId || newConversationProviders()[0];
    const activeProv = providerById(activeProvId);
    settingsPickLabel.innerHTML = `${modelBrandSvg(activeProv || activeProvId, 13)}<span>${escapeHTML(activeProv?.label || 'Choose model')}</span>`;
  }
}

let connectionConsent = null;
let cliConnectionsData = [];

function renderCliNativeSettings(connection) {
  if (!connection.enabled || !connection.ready) return '';
  const st = connection.settings || {};
  const disabled = connectionBusy ? 'disabled' : '';
  if (connection.id === 'codex-cli') {
    const eff = st.reasoningEffort || '';
    const tier = st.serviceTier || '';
    const verb = st.verbosity || '';
    const localParts = [];
    if (connection.localDefaults) {
      if (connection.localDefaults.model) localParts.push(connection.localDefaults.model);
      if (connection.localDefaults.reasoningEffort) localParts.push(`effort=${connection.localDefaults.reasoningEffort}`);
      if (connection.localDefaults.serviceTier) localParts.push(`tier=${connection.localDefaults.serviceTier}`);
    }
    const hintSegments = [
      localParts.length ? `Config (<code>~/.codex/config.toml</code>): ${escapeHTML(localParts.join(' · '))}` : '',
      connection.localCacheCount > 0 ? `Synced ${connection.localCacheCount} live models from <code>~/.codex/models_cache.json</code>` : ''
    ].filter(Boolean);
    const localHint = hintSegments.length ? `<p class="sub-local-hint">${hintSegments.join(' · ')}</p>` : '';
    return `<div class="sub-settings-block">
      <div class="sub-settings-grid">
        <label class="sub-setting-field"><span>Reasoning effort</span><select data-sub-setting-id="codex-cli" data-sub-setting-key="reasoningEffort" ${disabled}>
          <option value="" ${eff === '' ? 'selected' : ''}>Match composer</option>
          <option value="low" ${eff === 'low' ? 'selected' : ''}>Low</option>
          <option value="medium" ${eff === 'medium' ? 'selected' : ''}>Medium</option>
          <option value="high" ${eff === 'high' ? 'selected' : ''}>High</option>
          <option value="xhigh" ${eff === 'xhigh' ? 'selected' : ''}>Extra High (xhigh)</option>
          <option value="max" ${eff === 'max' ? 'selected' : ''}>Max</option>
          <option value="ultra" ${eff === 'ultra' ? 'selected' : ''}>Ultra</option>
        </select></label>
        <label class="sub-setting-field"><span>Service tier</span><select data-sub-setting-id="codex-cli" data-sub-setting-key="serviceTier" ${disabled}>
          <option value="" ${tier === '' ? 'selected' : ''}>Default</option>
          <option value="priority" ${tier === 'priority' ? 'selected' : ''}>Priority</option>
          <option value="fast" ${tier === 'fast' ? 'selected' : ''}>Fast</option>
          <option value="flex" ${tier === 'flex' ? 'selected' : ''}>Flex</option>
        </select></label>
        <label class="sub-setting-field"><span>Verbosity</span><select data-sub-setting-id="codex-cli" data-sub-setting-key="verbosity" ${disabled}>
          <option value="" ${verb === '' ? 'selected' : ''}>Default</option>
          <option value="low" ${verb === 'low' ? 'selected' : ''}>Low</option>
          <option value="medium" ${verb === 'medium' ? 'selected' : ''}>Medium</option>
          <option value="high" ${verb === 'high' ? 'selected' : ''}>High</option>
        </select></label>
      </div>
      ${localHint}
    </div>`;
  }
  if (connection.id === 'claude-code') {
    const eff = st.effort || '';
    return `<div class="sub-settings-block">
      <div class="sub-settings-grid">
        <label class="sub-setting-field"><span>Claude CLI effort</span><select data-sub-setting-id="claude-code" data-sub-setting-key="effort" ${disabled}>
          <option value="" ${eff === '' ? 'selected' : ''}>Match composer</option>
          <option value="low" ${eff === 'low' ? 'selected' : ''}>Low</option>
          <option value="medium" ${eff === 'medium' ? 'selected' : ''}>Medium</option>
          <option value="high" ${eff === 'high' ? 'selected' : ''}>High</option>
          <option value="max" ${eff === 'max' ? 'selected' : ''}>Max</option>
        </select></label>
      </div>
    </div>`;
  }
  return '';
}

function renderCliModelsSection(connection) {
  if (!connection.enabled || !connection.ready) return '';
  const activeModels = Array.isArray(connection.models) ? connection.models : [];
  const activeSet = new Set(activeModels);
  const available = Array.isArray(connection.availableModels) && connection.availableModels.length
    ? connection.availableModels
    : (Array.isArray(connection.suggestedModels) ? connection.suggestedModels : []);
  const chips = available.map(model => {
    const on = activeSet.has(model);
    return `<button type="button" class="sub-model-chip ${on ? 'is-active' : ''}" data-sub-toggle-model="${escapeHTML(connection.id)}" data-model-name="${escapeHTML(model)}" aria-pressed="${on ? 'true' : 'false'}" ${connectionBusy ? 'disabled' : ''}><span class="sub-chip-check" aria-hidden="true">${on ? '✓' : '+'}</span><span>${escapeHTML(model)}</span></button>`;
  }).join('');
  return `<div class="sub-models-block">
    <div class="sub-models-head"><span>Exposed in Model Picker</span><small>${activeModels.length} active</small></div>
    <div class="sub-model-chips" role="group" aria-label="${escapeHTML(connection.name)} models">${chips}</div>
    <div class="sub-custom-add">
      <input type="text" class="sub-custom-input" data-sub-custom-input="${escapeHTML(connection.id)}" placeholder="Add custom model ID (e.g. ${escapeHTML(available[0] || 'model-id')})" aria-label="Add custom ${escapeHTML(connection.name)} model" autocomplete="off" spellcheck="false" maxlength="120" ${connectionBusy ? 'disabled' : ''}>
      <button type="button" class="button button-quiet" data-sub-custom-add="${escapeHTML(connection.id)}" ${connectionBusy ? 'disabled' : ''}>+ Add</button>
    </div>
  </div>`;
}

async function loadModelConnections(force = false) {
  try {
    const { connections, consent } = await api(`/api/providers/connections${force ? '?refresh=1' : ''}`);
    connectionConsent = consent;
    cliConnectionsData = Array.isArray(connections) ? connections : [];
    const cards = cliConnectionsData.map(connection => {
      const statusClass = connection.enabled && connection.ready
        ? 'sub-status-connected'
        : connection.ready
          ? 'sub-status-ready'
          : connection.installed
            ? 'sub-status-signin'
            : 'sub-status-missing';
      const activeCount = Array.isArray(connection.models) ? connection.models.length : 0;
      const statusLabel = connection.enabled && connection.ready
        ? (activeCount > 1 ? `Connected · ${activeCount} models` : 'Connected')
        : connection.ready
          ? connection.authenticated ? 'Signed in' : 'Sign-in unverified'
          : connection.installed
            ? 'Sign in required'
            : 'Not installed';
      const suggested = Array.isArray(connection.availableModels) && connection.availableModels.length
        ? connection.availableModels
        : (Array.isArray(connection.suggestedModels) ? connection.suggestedModels : []);
      const currentModel = connection.model || '';
      const modelOptions = [
        '<option value="">CLI default</option>',
        ...(currentModel && !suggested.includes(currentModel) ? [`<option value="${escapeHTML(currentModel)}" selected>${escapeHTML(currentModel)}</option>`] : []),
        ...suggested.map(model => `<option value="${escapeHTML(model)}" ${model === currentModel ? 'selected' : ''}>${escapeHTML(model)}</option>`),
      ].join('');
      const actionButtons = connection.enabled
        ? `<button type="button" class="button button-secondary" data-connect-cli="${escapeHTML(connection.id)}" ${connectionBusy || !connection.ready ? 'disabled' : ''}>Set default</button><button type="button" class="button button-quiet" data-disconnect-cli="${escapeHTML(connection.id)}" ${connectionBusy ? 'disabled' : ''}>Disconnect</button>`
        : `<button type="button" class="button button-primary" data-connect-cli="${escapeHTML(connection.id)}" aria-describedby="cli-inference-disclosure" ${connectionBusy || !connection.ready || !consent?.version ? 'disabled' : ''}>Add inference option</button>`;
      return `<article class="subscription-card ${connection.enabled && connection.ready ? 'is-connected' : ''} ${!connection.installed ? 'is-missing' : ''}" data-sub-card="${escapeHTML(connection.id)}"><div class="subscription-card-top"><div class="subscription-identity"><strong>${escapeHTML(connection.name)}</strong>${connection.subscription ? `<span class="sub-plan-badge">${escapeHTML(connection.subscription)}</span>` : ''}</div><span class="sub-status-pill ${statusClass}">${escapeHTML(statusLabel)}</span></div><p class="field-help sub-detail">${escapeHTML(connection.detail || connection.loginHint || '')}</p><div class="subscription-card-controls"><select class="sub-model-select" data-sub-model="${escapeHTML(connection.id)}" aria-label="${escapeHTML(connection.name)} default model" ${connectionBusy || !connection.ready ? 'disabled' : ''}>${modelOptions}</select><div class="subscription-card-actions">${actionButtons}</div></div>${renderCliModelsSection(connection)}${renderCliNativeSettings(connection)}</article>`;
    }).join('');
    $('#model-connections').innerHTML = `<div class="connections-header"><div><h3>Use an existing CLI login</h3><p class="field-help">Connect a local CLI subscription to expose its full model lineup and native effort/tier controls right inside the Model Picker.</p></div><button type="button" class="button button-quiet" data-refresh-connections ${connectionBusy ? 'disabled' : ''}>Refresh logins</button></div><div id="cli-inference-disclosure">${window.SetupUI?.disclosureHTML(consent) || ''}</div><div class="subscription-grid">${cards}</div>`;
  } catch (error) { setText('#model-connections', error.message); }
}

async function updateCliSettings(id, patch, feedbackMsg = '') {
  if (connectionBusy) return;
  connectionBusy = true;
  setText('#model-feedback', 'Updating CLI settings…');
  $('#model-feedback')?.classList.remove('error');
  try {
    await api('/api/providers/connections', {
      method: 'PATCH',
      body: JSON.stringify({ id, ...patch }),
    });
    await refresh();
    if ($('#settings-dialog')?.open) {
      await Promise.all([loadServices(), loadModelGroups(selectedModelSort)]);
      renderModelSettings();
    }
    if ($('#model-picker')?.open) renderModelPicker();
    renderComposer();
    const msg = feedbackMsg || `Updated ${id} settings.`;
    setText('#model-feedback', msg);
    toast(msg);
  } catch (error) {
    $('#model-feedback')?.classList.add('error');
    setText('#model-feedback', error.message);
    toast(error.message);
  } finally {
    connectionBusy = false;
    if ($('#settings-dialog')?.open) await loadModelConnections();
  }
}

async function connectCli(id) {
  if (connectionBusy) return;
  connectionBusy = true;
  setText('#model-feedback', 'Connecting…');
  $('#model-feedback')?.classList.remove('error');
  $$('[data-connect-cli], [data-disconnect-cli], [data-refresh-connections]').forEach(button => button.disabled = true);
  const select = $(`[data-sub-model="${CSS.escape(id)}"]`);
  const model = select ? select.value : undefined;
  try {
    const payload = { id, ...(model !== undefined ? { model } : {}), consentVersion: connectionConsent?.version };
    const result = await api('/api/providers/connections', { method: 'POST', body: JSON.stringify(payload) });
    await refresh();
    if ($('#settings-dialog').open) {
      renderModelSettings();
      setText('#model-feedback', model ? `Connected (${model}).` : 'Connected.');
    }
    toast(model ? `Connected ${id} (${model}).` : `Connected ${id}.`);
  } catch (error) {
    $('#model-feedback')?.classList.add('error');
    setText('#model-feedback', error.message);
    toast(error.message);
  } finally {
    connectionBusy = false;
    if ($('#settings-dialog').open) { await Promise.all([loadModelConnections(), loadServices()]); }
    renderComposer();
  }
}

async function disconnectCli(id) {
  if (connectionBusy) return;
  connectionBusy = true;
  setText('#model-feedback', 'Disconnecting…');
  $('#model-feedback')?.classList.remove('error');
  $$('[data-connect-cli], [data-disconnect-cli], [data-refresh-connections]').forEach(button => button.disabled = true);
  try {
    await api('/api/providers/connections', { method: 'DELETE', body: JSON.stringify({ id }) });
    if (preferredProvider === id || preferredProvider?.startsWith(`${id}:`)) {
      preferredProvider = null;
      try { localStorage.removeItem('g0dc0d3.preferredProvider'); } catch {}
    }
    await refresh();
    if ($('#settings-dialog').open) {
      renderModelSettings();
      setText('#model-feedback', 'Disconnected.');
    }
    toast(`Disconnected ${id}.`);
  } catch (error) {
    $('#model-feedback')?.classList.add('error');
    setText('#model-feedback', error.message);
    toast(error.message);
  } finally {
    connectionBusy = false;
    if ($('#settings-dialog').open) { await Promise.all([loadModelConnections(), loadServices()]); }
    renderComposer();
  }
}

const PINNED_TASKS_KEY = 'g0dc0d3.pinnedTasks.v1';
const pinnedTaskIds = new Set((() => {
  try {
    const raw = JSON.parse(localStorage.getItem(PINNED_TASKS_KEY) || '[]');
    return Array.isArray(raw) ? raw.filter(id => typeof id === 'string') : [];
  } catch { return []; }
})());
function togglePinTask(id) {
  if (!id) return false;
  let pinned;
  if (pinnedTaskIds.has(id)) { pinnedTaskIds.delete(id); pinned = false; }
  else { pinnedTaskIds.add(id); pinned = true; }
  try { localStorage.setItem(PINNED_TASKS_KEY, JSON.stringify([...pinnedTaskIds])); } catch {}
  renderTasks(true);
  toast(pinned ? 'Pinned conversation.' : 'Unpinned conversation.');
  return pinned;
}

let sidebarFilter = 'all';

// Replacing a pressed button between pointerdown and click loses the click.
// Let the browser finish the gesture, including drag or cancellation, first.
let pressedTaskPointer = null;
let pendingTaskRender = false;
$('#task-list')?.addEventListener('pointerdown', event => {
  if (event.isPrimary && event.button === 0 && event.target.closest('[data-task-row]')) pressedTaskPointer = event.pointerId;
}, true);
function finishTaskPress(event) {
  if (pressedTaskPointer === null || (event.pointerId != null && event.pointerId !== pressedTaskPointer)) return;
  pressedTaskPointer = null;
  if (pendingTaskRender) {
    pendingTaskRender = false;
    setTimeout(() => renderTasks(), 0);
  }
}
for (const type of ['pointerup', 'pointercancel', 'dragend', 'blur']) window.addEventListener(type, finishTaskPress);

function syncTaskSelection() {
  const previous = $('#task-list .task-item.selected');
  const next = selectedId ? $('#task-list [data-select-task="' + CSS.escape(selectedId) + '"]') : null;
  if (previous === next) return;
  for (const button of [previous, next]) {
    if (!button) continue;
    button.classList.toggle('selected', button === next);
    button.closest('.task-item-row').classList.toggle('selected', button === next);
    button.setAttribute('aria-current', String(button === next));
  }
}

function renderTasks(force = false) {
  if (pressedTaskPointer !== null) {
    pendingTaskRender = true;
    if (force) listSignature = '';
    return;
  }
  if ($('#task-list .inline-rename-input')) return;
  if (!force && $('#task-list .task-row-menu:not(.hidden)')) return;
  const query = $('#task-search').value.trim().toLowerCase();
  const hasChats = state.tasks.some(t => !isCodingWorkspaceTask(t));
  const hasProjects = state.tasks.some(t => isCodingWorkspaceTask(t));
  const showFilterBar = hasChats && hasProjects;
  if (!showFilterBar && sidebarFilter !== 'all') sidebarFilter = 'all';
  setText('#sidebar-list-label', sidebarFilter === 'projects' ? 'Projects' : sidebarFilter === 'chats' ? 'Chats' : (showFilterBar ? 'Threads' : (hasProjects && !hasChats ? 'Projects' : 'Chats')));
  const filterBar = $('#sidebar-filter-bar');
  if (filterBar) {
    filterBar.classList.toggle('hidden', !showFilterBar);
    filterBar.querySelectorAll('[data-sidebar-filter]').forEach(btn => {
      const on = btn.dataset.sidebarFilter === sidebarFilter;
      btn.classList.toggle('active', on);
      btn.setAttribute('aria-selected', String(on));
    });
  }
  const signature = JSON.stringify([state.tasks.map(task => [task.id, task.title, task.status, task.updatedAt, task.outcome?.label, Boolean(task.pendingApproval), projectLabel(task), pinnedTaskIds.has(task.id), Boolean(task.autopilot?.active), task.autopilot?.active ? (window.G0DAutopilot?.formatRemaining?.(task.autopilot.expiresAt) || '') : '']), query, sidebarFilter, showFilterBar]);
  if (!force && signature === listSignature) return syncTaskSelection();
  listSignature = signature;
  const filteredByType = state.tasks.filter(task => {
    if (sidebarFilter === 'chats') return !isCodingWorkspaceTask(task);
    if (sidebarFilter === 'projects') return isCodingWorkspaceTask(task);
    return true;
  });
  setText('#task-count', filteredByType.length);
  const tasks = filteredByType.filter(task => `${task.title ?? ''} ${projectLabel(task)} ${task.id}`.toLowerCase().includes(query));
  const groups = new Map();
  const pinnedList = tasks.filter(t => pinnedTaskIds.has(t.id));
  const unpinnedList = tasks.filter(t => !pinnedTaskIds.has(t.id));
  const taskRecencyMs = (t) => Date.parse(t?.lastMessageAt || t?.updatedAt || t?.createdAt || '') || 0;
  unpinnedList.sort((a, b) => taskRecencyMs(b) - taskRecencyMs(a));
  if (pinnedList.length) groups.set('__pinned__', { label: 'Pinned', tasks: pinnedList, pinned: true });
  for (const task of unpinnedList) {
    const key = task.sourcePath || task.fixtureId || 'conversations';
    if (!groups.has(key)) groups.set(key, { label: projectLabel(task) || 'Recent', tasks: [], pinned: false });
    groups.get(key).tasks.push(task);
  }
  const showGroupHeadings = groups.size > 1 || [...groups.keys()].some(k => k !== 'conversations');
  const pinSvg = '<svg viewBox="0 0 20 20" aria-hidden="true"><path d="m12.5 3.5 4 4-2 2 .8 4.2-2.8-2.8-3.8 3.8-1-1 3.8-3.8-2.8-2.8L12.5 3.5ZM4.5 15.5 8 12"/></svg>';
  const moreSvg = '<svg viewBox="0 0 20 20" aria-hidden="true"><circle cx="4.5" cy="10" r="1.4" fill="currentColor" stroke="none"/><circle cx="10" cy="10" r="1.4" fill="currentColor" stroke="none"/><circle cx="15.5" cy="10" r="1.4" fill="currentColor" stroke="none"/></svg>';
  const autopilotSvg = '<svg viewBox="0 0 20 20" aria-hidden="true"><path d="M7.2 7.2a3.3 3.3 0 1 0 0 5.6c1.6-1 3.8-4.6 5.6-5.6a3.3 3.3 0 1 1 0 5.6c-1.8-1-4-4.6-5.6-5.6Z"/></svg>';
  const overwatchSvg = '<svg viewBox="0 0 20 20" aria-hidden="true"><path d="M10 2.5 16.5 5v4.8c0 3.7-2.6 6.8-6.5 7.7-3.9-.9-6.5-4-6.5-7.7V5L10 2.5Z"/><path d="M7.5 10.2 9.2 12l3.4-3.6"/></svg>';
  const renameSvg = '<svg viewBox="0 0 20 20" aria-hidden="true"><path d="M13.5 3.5a2.1 2.1 0 0 1 3 3L7 16l-4 1 1-4 9.5-9.5Z"/></svg>';
  const deleteSvg = '<svg viewBox="0 0 20 20" aria-hidden="true"><path d="M5 6h10M8 6V4h4v2M6.5 6l.7 10h5.6l.7-10"/></svg>';
  $('#task-list').innerHTML = tasks.length ? [...groups.values()].map(group => `<section class="task-project-group${group.pinned ? ' is-pinned-group' : ''}">${showGroupHeadings ? `<h3 class="task-project-heading" title="${escapeHTML(group.label)}">${group.pinned ? pinSvg : '<svg viewBox="0 0 20 20" aria-hidden="true"><path d="M3 5h5l2 2h7v9H3z"/></svg>'}<span>${escapeHTML(group.label)}</span></h3>` : ''}${group.tasks.map(task => {
    const busy = ACTIVE.has(task.status) || task.draining;
    const isPinned = pinnedTaskIds.has(task.id);
    const apActive = Boolean(task.autopilot?.active);
    const apRem = apActive ? formatAutopilotRemaining(task.autopilot.expiresAt) : '';
    const tid = escapeHTML(task.id);
    const tLabel = escapeHTML(task.title || 'Untitled task');
    const status = task.status === 'running' && !task.pendingQuestion ? 'Working' : taskStatusLabel(task);
    const statusText = task.pendingApproval || apActive ? '' :
      `<span class="task-item-status" aria-hidden="true">${escapeHTML(status)}</span>`;
    const apSectionHtml = apActive
      ? `<div class="task-row-menu-section-label is-live" role="presentation">∞ Autopilot · ${escapeHTML(apRem)} left</div><button type="button" class="task-row-menu-item is-autopilot-primary" role="menuitem" data-autopilot-task="${tid}">${autopilotSvg}<span>Configure Autopilot…</span></button><button type="button" class="task-row-menu-item is-danger" role="menuitem" data-stop-autopilot-task="${tid}">${autopilotSvg}<span>Stop Autopilot</span></button><div class="task-row-menu-sep" role="separator"></div>`
      : `<div class="task-row-menu-section-label" role="presentation">Autopilot · Self-prompt</div><button type="button" class="task-row-menu-item is-autopilot-primary" role="menuitem" data-autopilot-task="${tid}">${autopilotSvg}<span>Put on Autopilot…</span><span class="task-row-menu-hint">Custom</span></button><div class="task-row-ap-quick" role="group" aria-label="Quick start Autopilot for ${tLabel}"><button type="button" class="task-row-ap-chip" role="menuitem" data-autopilot-quick="${tid}" data-ap-minutes="15" title="Start Autopilot immediately for 15 minutes">15m</button><button type="button" class="task-row-ap-chip" role="menuitem" data-autopilot-quick="${tid}" data-ap-minutes="30" title="Start Autopilot immediately for 30 minutes">30m</button><button type="button" class="task-row-ap-chip" role="menuitem" data-autopilot-quick="${tid}" data-ap-minutes="60" title="Start Autopilot immediately for 1 hour">1h</button><button type="button" class="task-row-ap-chip" role="menuitem" data-autopilot-quick="${tid}" data-ap-minutes="240" title="Start Autopilot immediately for 4 hours">4h</button></div><div class="task-row-menu-sep" role="separator"></div>`;
    const menuHtml = `<div class="task-row-menu hidden" role="menu" aria-label="Actions for ${tLabel}" data-task-menu-panel="${tid}">${apSectionHtml}<button type="button" class="task-row-menu-item" role="menuitem" data-overwatch-scan-task="${tid}" title="Run a read-only Overwatch recon &amp; permissions scan for this chat">${overwatchSvg}<span>Overwatch Scan</span><span class="task-row-menu-hint">Recon</span></button><div class="task-row-menu-sep" role="separator"></div><button type="button" class="task-row-menu-item" role="menuitem" data-pin-task="${tid}">${pinSvg}<span>${isPinned ? 'Unpin' : 'Pin'}</span></button><button type="button" class="task-row-menu-item" role="menuitem" data-rename-task="${tid}">${renameSvg}<span>Rename</span></button>${!busy ? `<button type="button" class="task-row-menu-item is-danger" role="menuitem" data-delete-task="${tid}">${deleteSvg}<span>Delete</span></button>` : ''}</div>`;
    return `<div class="task-item-row ${task.id === selectedId ? 'selected' : ''}${isPinned ? ' is-pinned' : ''}${apActive ? ' is-autopilot' : ''}${task.pendingApproval ? ' is-approval-waiting' : ''}" data-task-row="${tid}"><button type="button" class="task-item ${task.id === selectedId ? 'selected' : ''}" data-select-task="${tid}" draggable="true" aria-current="${task.id === selectedId ? 'true' : 'false'}" aria-label="${tLabel} — ${escapeHTML(apActive ? `Autopilot active (${apRem} left)` : task.pendingApproval ? 'Approval required' : status)}" title="${escapeHTML(task.title)} · Right-click for Autopilot, Overwatch Scan, Pin, Rename, Delete"><span class="task-item-top"><span class="status-dot ${escapeHTML(task.pendingApproval ? 'waiting_input' : task.outcome?.label === 'Not finished' ? 'paused' : task.outcome?.kind === 'review' ? 'completed' : task.status)}" aria-hidden="true"></span><span class="task-item-name">${tLabel}</span>${statusText}${apActive ? `<span class="task-autopilot-badge" title="${escapeHTML(`Autopilot active · ${apRem} left${task.autopilot.useTwin ? ' · Overseer Twin' : ''}`)}">∞ ${escapeHTML(apRem)}</span>` : ''}${task.importedFrom?.shortLabel ? `<span class="task-import-badge" title="Imported from ${escapeHTML(task.importedFrom.harnessLabel || task.importedFrom.shortLabel)}">${escapeHTML(task.importedFrom.shortLabel)}</span>` : ''}${task.pendingApproval ? '<span class="task-approval-pill" title="Approval required — click to review">APPROVAL</span>' : ''}</span><time class="task-item-date">${escapeHTML(shortDate(task.lastMessageAt ?? task.updatedAt ?? task.createdAt))}</time></button><span class="task-item-actions"><button type="button" class="icon-button task-row-action task-row-more" data-task-menu-trigger="${tid}" aria-haspopup="menu" aria-expanded="false" title="Autopilot, Overwatch Scan, pin, rename, or delete (or right-click)" aria-label="Actions for ${tLabel}">${moreSvg}</button></span>${menuHtml}</div>`;
  }).join('')}</section>`).join('') : `<p class="sidebar-empty">${query ? 'No matching conversations.' : 'Your conversations will appear here.'}</p>`;
  window.G0DAutopilot?.ensureCountdownTicker?.();
  if (typeof renderGlobalApprovalBar === 'function') renderGlobalApprovalBar();
}

function renderFixtures() {
  const signature = JSON.stringify(state.fixtures);
  if (signature === fixtureSignature) return;
  fixtureSignature = signature;
  const listEl = $('#fixture-list');
  if (listEl) {
    listEl.innerHTML = state.fixtures.map((fixture, index) => `<button type="button" class="fixture-item" data-create-fixture="${escapeHTML(fixture.id)}"><span class="fixture-icon">${String(index + 1).padStart(2, '0')}</span><span class="fixture-copy"><strong>${escapeHTML(fixture.title)}</strong><p>${escapeHTML(fixture.description)}</p></span><span class="fixture-arrow" aria-hidden="true">↗</span></button>`).join('') || '<p class="sidebar-empty">No fixtures are available.</p>';
  }
  setText('#advanced-fixtures-count', String(state.fixtures.length));
  const wf = $('#create-workflow');
  if (wf && Array.isArray(state.workflows)) {
    wf.innerHTML = '<option value="">Custom</option>' + state.workflows.map(w => `<option value="${escapeHTML(w.name)}">${escapeHTML(w.label)} — ${escapeHTML(w.maxCalls)} calls, ${w.executionEnabled ? 'exec on' : 'exec off'}</option>`).join('');
  }
}

function renderControls(task) {
  let controls = '';
  const moreOpen = Boolean($('#task-controls .task-more')?.open);
  const focused = $('#task-controls').contains(document.activeElement) ? document.activeElement : null;
  const focusKey = focused?.matches('summary') ? 'summary' : focused?.dataset.action ? `[data-action="${focused.dataset.action}"]` : focused?.dataset.crewAction ? '[data-crew-action]' : focused?.hasAttribute('data-mobile-inspector') ? '[data-mobile-inspector]' : focused?.matches('a') ? 'a' : null;
  const playSvg = '<svg class="task-ctrl-ico" width="10" height="10" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true"><path d="M4.2 2.8a1 1 0 0 1 1.5-.86l7.8 4.6a1 1 0 0 1 0 1.72l-7.8 4.6a1 1 0 0 1-1.5-.86V2.8Z"/></svg>';
  const pauseSvg = '<svg class="task-ctrl-ico" width="10" height="10" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true"><rect x="3.5" y="2.5" width="3" height="11" rx="1"/><rect x="9.5" y="2.5" width="3" height="11" rx="1"/></svg>';
  if (task.status === 'queued') controls += `<button type="button" class="button button-primary" data-action="run">${playSvg}<span>Run task</span></button>`;
  const hasUnresolvedStep = ['OUTCOME_UNKNOWN', 'RESTART_RECONCILIATION'].includes(task.blocker?.code)
    && Boolean(selectedData?.task?.id === task.id && selectedData?.operations?.some(op => !['succeeded', 'failed'].includes(op.status)));
  const decisionPending = task.pendingApproval || task.pendingQuestion || hasUnresolvedStep || needsOwnerReview(task) || (task.planMode && task.blocker?.code === 'PLAN_READY');
  if (RESUMABLE.has(task.status) && !decisionPending) {
    const budgetExhausted = !['COST_LIMIT', 'COST_UNKNOWN'].includes(task.blocker?.code)
      && (task.status === 'paused_budget' || (Number(task.policy?.maxCalls || 0) > 0 && Number(task.calls || 0) >= Number(task.policy.maxCalls)));
    if (budgetExhausted && Number(task.policy?.maxCalls || 0) >= 100000) {
      controls += '<span class="field-help">Call limit reached. Start a new chat to continue.</span>';
    } else if (budgetExhausted) {
      const extra = Math.min(3000, 100000 - Number(task.policy?.maxCalls || 0));
      controls += `<button type="button" class="button button-primary" data-action="resume-budget" title="Add ${extra} calls and resume${task.policy?.explicitMaxCalls ? '. Future follow-ups can extend the call limit automatically.' : ''}">${playSvg}<span>Continue (+${extra} calls)${task.policy?.explicitMaxCalls ? ' · Auto-extend' : ''}</span></button>`;
    } else {
      controls += `<button type="button" class="button button-primary" data-action="resume">${playSvg}<span>Resume</span></button>`;
    }
  }
  if (ACTIVE.has(task.status)) controls += `<button type="button" class="button button-secondary" data-action="pause">${pauseSvg}<span>Pause</span></button>`;
  if (!TERMINAL.has(task.status)) controls += '<button type="button" class="button button-quiet" data-action="cancel">Cancel</button>';

  if (task.status === 'completed' && !['answered', 'imported'].includes(task.completionKind)) controls += `<button type="button" class="button button-quiet checks-shortcut" data-mobile-inspector>${task.completionKind === 'user_accepted' ? 'Owner accepted' : checksCurrent(task) ? '✓ Checks passed' : 'Review checks'}</button>`;

  const apIcon = '<svg class="task-menu-ico" width="14" height="14" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M6.4 6.5a3.5 3.5 0 1 0 0 7c2.4 0 4.8-7 7.2-7a3.5 3.5 0 1 1 0 7c-2.4 0-4.8-7-7.2-7Z"/></svg>';
  const stopIcon = '<svg class="task-menu-ico" width="14" height="14" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="5" y="5" width="10" height="10" rx="2"/></svg>';
  const checkIcon = '<svg class="task-menu-ico" width="14" height="14" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m4.5 10.5 3.5 3.5 7.5-8"/></svg>';
  const crewIcon = '<svg class="task-menu-ico" width="14" height="14" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="7.5" cy="7" r="2.5"/><path d="M3 16a4.5 4.5 0 0 1 9 0"/><circle cx="14" cy="8" r="2"/><path d="M13 16a3.5 3.5 0 0 1 4.5-3.2"/></svg>';
  const renameIcon = '<svg class="task-menu-ico" width="14" height="14" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M13.5 3.5a2.1 2.1 0 0 1 3 3L7 16l-4 1 1-4 9.5-9.5Z"/></svg>';
  const detailsIcon = '<svg class="task-menu-ico" width="14" height="14" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="3.5" width="14" height="13" rx="2"/><path d="M12.5 3.5v13"/></svg>';
  const copyIcon = '<svg class="task-menu-ico" width="14" height="14" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="7" y="7" width="9.5" height="9.5" rx="2"/><path d="M13 7V5a2 2 0 0 0-2-2H5a2 2 0 0 0-2 2v6a2 2 0 0 0 2 2h2"/></svg>';
  const exportIcon = '<svg class="task-menu-ico" width="14" height="14" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M10 3.5v9m0 0-3.2-3.2M10 12.5l3.2-3.2M4 15.5h12"/></svg>';
  const trashIcon = '<svg class="task-menu-ico" width="14" height="14" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4.5 6h11M8 6V4.2A1.2 1.2 0 0 1 9.2 3h1.6A1.2 1.2 0 0 1 12 4.2V6m-6 0 .7 9.6A1.5 1.5 0 0 0 8.2 17h3.6a1.5 1.5 0 0 0 1.5-1.4L14 6"/></svg>';

  const runItems = [];
  const tidEnc = escapeHTML(task.id);
  const apActive = Boolean(task.autopilot?.active);
  const apRem = apActive ? formatAutopilotRemaining(task.autopilot.expiresAt) : '';
  runItems.push(`<button type="button" class="button button-quiet${apActive ? ' is-accent' : ''}" data-autopilot-task="${tidEnc}">${apIcon}<span>${apActive ? `Autopilot · ${escapeHTML(apRem)}` : 'Autopilot…'}</span></button>`);
  if (apActive) runItems.push(`<button type="button" class="button button-quiet danger-menu-btn" data-stop-autopilot-task="${tidEnc}">${stopIcon}<span>Stop Autopilot</span></button>`);
  if (!TERMINAL.has(task.status) && !ACTIVE.has(task.status) && task.status !== 'queued' && !task.pendingMessages?.length && !task.deferredMessages?.length && !decisionPending) {
    runItems.push(`<button type="button" class="button button-quiet" data-action="accept" title="Accept the current result; recorded check failures and gaps are preserved">${checkIcon}<span>Accept result</span></button>`);
  }
  const ownerChecks = Boolean(task.checks?.length && task.checksContractVersion === task.contractVersion);
  const registeredChecks = Boolean(!task.followups?.length && (task.fixtureId || task.acceptance?.checkType));
  const crewBudgetLeft = Math.max(0, Number(task.policy?.maxCalls ?? 0) - Number(task.calls ?? 0));
  const crewReason = (!ownerChecks && !registeredChecks)
    ? 'Add checks (or use a fixture/project task with checks) before using a crew.'
    : (ownerChecks && !task.execution?.enabled && !task.checks.every(c => VerificationUI.isFile(c.command)))
      ? 'Enable command execution in Settings → Tools to run configured checks with a crew.'
      : crewBudgetLeft < 3
        ? 'A crew needs at least 3 remaining model calls.'
        : '';
  if (!ACTIVE.has(task.status) && task.status !== 'cancelled' && !isCrewBusy(task)) {
    runItems.push(`<button type="button" class="button button-quiet" data-crew-action="start" title="${escapeHTML(crewReason || 'Solver, challenger and verifier share this task’s remaining budget.')}">${crewIcon}<span>Use crew</span></button>`);
  }

  const chatItems = [
    `<button type="button" class="button button-quiet" data-rename-current>${renameIcon}<span>Rename</span></button>`,
    `<button type="button" class="button button-quiet" data-mobile-inspector>${detailsIcon}<span>Task details</span></button>`,
    `<button type="button" class="button button-quiet" data-copy-transcript>${copyIcon}<span>Copy Markdown</span></button>`,
    `<a class="button button-quiet export-link" href="/api/tasks/${encodeURIComponent(task.id)}/export" download>${exportIcon}<span>Export conversation</span></a>`,
  ];

  const dangerItems = [];
  if (!ACTIVE.has(task.status) && !task.draining && !isCrewBusy(task)) {
    dangerItems.push(`<button type="button" class="button button-quiet danger-menu-btn" data-purge-task title="Delete saved chat and managed workspace">${trashIcon}<span>Delete chat</span></button>`);
  }

  const menuSections = [runItems, chatItems, dangerItems].filter(s => s.length);
  const secondary = menuSections.map(s => s.join('')).join('<div class="task-more-sep" role="separator"></div>');
  const moreSvg = '<svg class="task-more-ico" width="14" height="14" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><circle cx="5" cy="12" r="1.75"/><circle cx="12" cy="12" r="1.75"/><circle cx="19" cy="12" r="1.75"/></svg>';
  controls += `<details class="task-more" ${moreOpen ? 'open' : ''}><summary aria-label="More task actions" title="More task actions">${moreSvg}</summary><div class="task-more-menu" role="menu">${secondary}</div></details>`;
  $('#task-controls').innerHTML = controls;
  $$('#task-controls button[data-action]').forEach((button) => { button.disabled = actionBusy || isCrewBusy(task) || ((task.sourceBusy || sourceActionBusy) && !['pause', 'cancel'].includes(button.dataset.action)) || (task.draining && button.dataset.action !== 'cancel') || (messageBusyTasks.has(task.id) && !['pause', 'cancel'].includes(button.dataset.action)); });
  const crewStart = $('#task-controls [data-crew-action="start"]');
  if (crewStart) crewStart.disabled = Boolean(crewReason) || actionBusy || task.draining || task.sourceBusy || sourceActionBusy || Boolean(task.pendingMessages?.length) || messageBusyTasks.has(task.id);
  if (focusKey) { const target = $(focusKey, $('#task-controls')); if(target && !target.disabled)target.focus({preventScroll:true}); }
  renderComposer();
}

function isCrewBusy(task = selectedData?.task) {
  if (!task) return false;
  return Boolean(task.crewBusy || crewRequests.has(task.id) || (selectedData?.task?.id === task.id && selectedData.crewBusy));
}

function renderCrew() {
  const panel = $('#crew-panel'), task = selectedData?.task, crew = selectedData?.crew;
  const pending = Boolean(task && crewRequests.has(task.id));
  setVisible('#crew-panel', Boolean(crew || pending));
  if (!crew) { panel.innerHTML = pending ? '<p class="crew-status" role="status">Starting crew…</p>' : ''; return; }
  const labels = { preparing: 'Crew preparing', running: 'Crew investigating', verifying: 'Crew checking', paused: 'Crew paused', ready: 'Candidate ready', applying: 'Using candidate', applied: 'Candidate applied', cancelled: 'Crew stopped', failed: 'Crew needs attention' };
  const sameCrew = panel.dataset.crewId === crew.id;
  const open = sameCrew && Boolean($('#crew-details')?.open);
  const previousFocus = sameCrew && panel.contains(document.activeElement) ? document.activeElement : null;
  const focusAction = previousFocus?.dataset.crewAction;
  const focusReview = previousFocus?.hasAttribute('data-crew-review');
  const focusDetails = previousFocus?.matches('#crew-details > summary');
  const scroll = sameCrew ? $('.crew-detail-body', panel)?.scrollTop || 0 : 0;
  panel.dataset.crewId = crew.id;
  const workers = Array.isArray(crew.workers) ? crew.workers : [];
  const settled = ['applied', 'cancelled', 'failed'].includes(crew.status);
  let actions = crew.status === 'ready' ? '<button type="button" class="button button-primary" data-crew-review>Review candidate</button>' : crew.status === 'paused' ? '<button type="button" class="button button-secondary" data-crew-action="resume">Resume crew</button>' : ['preparing', 'running', 'verifying'].includes(crew.status) ? '<button type="button" class="button button-secondary" data-crew-action="pause">Pause crew</button>' : '';
  if (crew.unresolved?.length && !['preparing', 'running', 'verifying', 'applying'].includes(crew.status)) actions += '<button type="button" class="button button-secondary" data-crew-action="inspect">Inspect effects</button>';
  const deadline = typeof crew.deadlineAt === 'number' ? crew.deadlineAt : Date.parse(crew.deadlineAt);
  const remaining = Math.max(0, Math.ceil((deadline - Date.now()) / 60000));
  panel.innerHTML = `<div class="crew-heading"><p class="crew-status" role="status">${escapeHTML(labels[crew.status] || humanize(crew.status))}${!settled && workers.length ? `<span> · ${workers.length} ${workers.length === 1 ? 'worker' : 'workers'}</span>` : ''}</p><div class="crew-actions">${actions}${!settled && crew.status !== 'applying' ? `<button type="button" class="button button-quiet" data-crew-action="cancel">${crew.status === 'ready' ? 'Dismiss' : 'Cancel crew'}</button>` : ''}</div></div><details id="crew-details" ${open ? 'open' : ''}><summary>Details <span>${escapeHTML(crew.calls ?? 0)} / ${escapeHTML(crew.maxCalls ?? 12)} calls</span></summary><div class="crew-detail-body"><p class="crew-budget">${escapeHTML(crew.recoveries ?? 0)} / ${escapeHTML(crew.maxRecoveries ?? 0)} recoveries${!settled && crew.status !== 'ready' && Number.isFinite(remaining) ? ` · ${remaining} min left` : ''}</p>${workers.map(worker => `<article class="crew-worker"><div><strong>${escapeHTML(humanize(worker.role))}</strong><span>${escapeHTML(humanize(worker.status))}</span></div><p>${escapeHTML(providerById(worker.providerId)?.label || worker.providerId || 'Checks')} · ${escapeHTML(worker.calls ?? 0)} ${worker.calls === 1 ? 'call' : 'calls'}</p>${worker.summary ? `<p class="crew-finding">${escapeHTML(worker.summary)}</p>` : ''}</article>`).join('')}${crew.error?.message ? `<p class="crew-error">${escapeHTML(crew.error.message)}</p>` : ''}</div></details>`;
  $$('#crew-panel button').forEach(button => { button.disabled = pending; });
  $('.crew-detail-body', panel).scrollTop = scroll;
  const focusTarget = focusAction ? $$('[data-crew-action]', panel).find(button => button.dataset.crewAction === focusAction) : focusReview ? $('[data-crew-review]', panel) : focusDetails ? $('#crew-details > summary') : null;
  if (previousFocus) (focusTarget || $('#crew-details > summary'))?.focus({ preventScroll: true });
}

function renderCrewLocks() {
  if (!selectedData?.task) return;
  renderControls(selectedData.task);
  renderCrew();
  renderChanges(selectedData.diff || []);
  renderPolicy(selectedData.task);
  renderRouting(selectedData.task);
  if (typeof renderTaskSettings === 'function') renderTaskSettings(selectedData.task);
}

async function refreshCrewTask(taskId) {
  const version = selectionVersion;
  const detail = await api(`/api/tasks/${encodeURIComponent(taskId)}`);
  if (selectedId === taskId && selectionVersion === version) renderSelected(detail, true);
  await refresh();
}

async function crewAction(action, options = {}) {
  const taskId = selectedId;
  if (!taskId || crewRequests.has(taskId)) return;
  if (action === 'start' && (isCrewBusy() || ACTIVE.has(selectedData?.task?.status))) return;
  crewRequests.add(taskId);
  renderCrewLocks();
  try {
    const endpoint = action === 'start' ? 'crew' : `crew/${action}`;
    await api(`/api/tasks/${encodeURIComponent(taskId)}/${endpoint}`, { method: 'POST', body: JSON.stringify(options) });
    await refreshCrewTask(taskId);
    return true;
  } catch (error) { toast(error.message); }
  finally { crewRequests.delete(taskId); if (selectedId === taskId) renderCrewLocks(); }
}

async function openCrewReview() {
  const taskId = selectedId;
  if (!taskId || crewRequests.has(taskId)) return;
  const review = { taskId, candidate: null };
  crewReview = review;
  setText('#crew-review-note', 'Loading candidate…');
  $('#crew-review-checks').textContent = '';
  $('#crew-review-files').textContent = '';
  setVisible('#crew-review-error', false);
  $('#crew-review-confirm').disabled = true;
  dismissDrawers();
  $('#crew-review-dialog').showModal();
  try {
    const candidate = await api(`/api/tasks/${encodeURIComponent(taskId)}/crew/candidate`);
    if (crewReview !== review || !$('#crew-review-dialog').open) return;
    if (selectedId !== taskId) throw new Error('The active task changed. Open review from the original task.');
    review.candidate = candidate;
    const files = Array.isArray(candidate.files) ? candidate.files : [];
    const checks = Array.isArray(candidate.verification?.checks) ? candidate.verification.checks : [];
    const passed = candidate.verification?.status === 'pass' && candidate.verification.snapshotHash === candidate.snapshotHash &&
      checks.length > 0 && checks.every(check => check.status === 'pass');
    const findings = Array.isArray(candidate.review?.findings) ? candidate.review.findings : [];
    const earlierReview = candidate.review && candidate.review.snapshotHash !== candidate.snapshotHash;
    const advisory = candidate.review ? `<section class="crew-review-findings" aria-label="Challenger findings"><h3>Challenger <span>Advisory</span></h3>${earlierReview ? '<p class="crew-review-age">Findings from before the repair.</p>' : ''}${findings.length ? `<p>Changes requested${earlierReview ? ' before repair' : ''}.</p>${findings.map(finding => `<article><code>${escapeHTML(finding.path)}</code><p>${escapeHTML(finding.detail)}</p></article>`).join('')}` : '<p>No issues reported.</p>'}</section>` : '';
    const snapshot = String(candidate.snapshotHash || '').slice(0, 10);
    const counts = ['added', 'modified', 'deleted'].map(kind => {
      const n = files.filter(file => file.status === kind).length;
      return n ? `${n} ${kind}` : '';
    }).filter(Boolean).join(' · ');
    setText('#crew-review-note', `${counts || 'No file changes'} · ${passed ? 'Verified' : 'Unverified'} copy ${snapshot}. Original project files stay unchanged.`);
    $('#crew-review-checks').innerHTML = `<details class="crew-review-evidence"><summary>${passed ? '✓ Checks passed' : 'Checks incomplete'} · ${checks.filter(check => check.status === 'pass').length}/${checks.length}</summary>${checks.map(check => `<p><strong>${escapeHTML(check.name)}</strong> · ${escapeHTML(humanize(check.status))}${check.detail ? `<br>${escapeHTML(pretty(check.detail))}` : ''}</p>`).join('')}<code>${escapeHTML(candidate.snapshotHash)}</code></details>${advisory}`;
    $('#crew-review-files').innerHTML = files.map(file => `<section class="code-file"><h3 class="code-file-header">${escapeHTML(file.path)}<span class="file-size">${escapeHTML(humanize(file.status))}</span></h3><div class="diff-grid"><div class="diff-side before"><div class="diff-label">CURRENT COPY</div><pre tabindex="0" aria-label="Current content of ${escapeHTML(file.path)}">${escapeHTML(file.before ?? 'File does not exist')}</pre></div><div class="diff-side after"><div class="diff-label">CANDIDATE</div><pre tabindex="0" aria-label="Candidate content of ${escapeHTML(file.path)}">${escapeHTML(file.after ?? 'File will be removed')}</pre></div></div></section>`).join('');
    $('#crew-review-confirm').disabled = !passed || !candidate.crewId || !candidate.snapshotHash;
  } catch (error) {
    if (crewReview === review && $('#crew-review-dialog').open) {
      setText('#crew-review-note', 'Could not load reviewed candidate.');
      errorIn('#crew-review-error', error);
    }
  }
}

async function confirmCrewReview() {
  const review = crewReview;
  if (!review?.candidate || crewRequests.has(review.taskId) || $('#crew-review-confirm').disabled) return;
  if (selectedId !== review.taskId) {
    $('#crew-review-confirm').disabled = true;
    errorIn('#crew-review-error', new Error('The active task changed. Reopen the review.'));
    return;
  }
  crewRequests.add(review.taskId);
  $('#crew-review-confirm').disabled = true;
  setText('#crew-review-note', 'Using reviewed candidate…');
  renderCrewLocks();
  try {
    await api(`/api/tasks/${encodeURIComponent(review.taskId)}/crew/apply`, { method: 'POST', body: JSON.stringify({ crewId: review.candidate.crewId, snapshotHash: review.candidate.snapshotHash }) });
    if (crewReview === review && $('#crew-review-dialog').open) $('#crew-review-dialog').close();
    await refreshCrewTask(review.taskId);
    if (selectedId === review.taskId) chooseTab('changes');
    toast('Candidate applied to working copy.');
  } catch (error) {
    if (crewReview === review && $('#crew-review-dialog').open) {
      errorIn('#crew-review-error', error);
      setText('#crew-review-note', 'Close and review the candidate again before retrying.');
    } else {
      toast(error.message || 'Could not apply candidate.');
    }
  } finally { crewRequests.delete(review.taskId); if (selectedId === review.taskId) renderCrewLocks(); }
}

function eventDescription(event) {
  const data = event.data ?? {};
  const type = event.type ?? 'event';
  const summaries = {
    'task.created': ['Task created', '◆', '', data.title ?? data.objective ?? 'The task is recorded in the local ledger.'],
    'user.message': ['User message', '↑', '', data.message ?? ''],
    'user.message.queued': ['Instructions queued', '↑', '', 'Saved for the next settled step.'],
    'user.message.removed': ['Queued instructions removed', '×', '', 'Removed before application.'],
    'user.messages.applied': ['Queued instructions applied', '↑', '', `${data.ids?.length || 0} messages added to the task requirements.`],
    'tools.superseded': ['Remaining tools superseded', '·', '', data.reason ?? ''],
    'task.status': [`Task ${humanize(data.status ?? data.to ?? '')}`, '·', '', data.reason ?? data.message ?? ''],
    'race.dispatched': [data.stage==='grade'?'Grading anonymous drafts':'Drafting in parallel','↗','',(data.models || []).join(' · ')],
    'race.result': [data.stage==='grade'?'Judge finished':'Writer finished','↙','',[data.providerId || 'model', data.status || (data.ok === false ? (data.error || 'failed') : 'done'), duration(data.durationMs)].filter(Boolean).join(' · ')],
    'model.request': ['Model request', '↗', '', [data.providerId ?? data.provider ?? data.model, data.strategy ? `strategy: ${data.strategy}` : '', data.call ? `call ${data.call}` : ''].filter(Boolean).join(' · ')],
    'model.response': [data.superseded ? 'Response superseded by new instructions' : 'Model response', '↙', '', data.superseded ? data.reason : data.text ?? data.response?.text ?? data.response?.message ?? data.message ?? ''],
    'model.interrupted': ['Model request interrupted', '■', '', `${data.providerId} · ${data.reason} after ${data.durationMs} ms`],
    'tool.started': (() => { const s = humanizeToolStep({ type: 'tool.started', data }); return [s.verb, '⌁', 'tool', s.target]; })(),
    'tool.completed': (() => { const s = humanizeToolStep({ type: 'tool.completed', data }); return [s.verb, '⌁', s.isErr ? 'error' : 'tool', s.target]; })(),
    'tool.failed': (() => { const s = humanizeToolStep({ type: 'tool.failed', data }); return [s.verb, '!', 'error', s.target || data.error?.message || data.message || '']; })(),
    'hypertuner.selected': ['HyperTuner', '◈', 'info', `${data.profileLabel || data.profileId || 'Focused'}${data.applied?.temperature !== undefined ? ` (T=${data.applied.temperature})` : ''} · ${data.domain || 'general'} · ${data.winRatePct ?? 0}%`],
    'recovery.started': ['Recovery initiated', '↻', 'warning', data.incident?.message ?? data.reason ?? data.diagnosis ?? data.strategy ?? data.message ?? 'Resuming G0DM0D3 recovery.'],
    'routing.retry_scheduled': ['Retry scheduled', '↻', 'warning', [
      (Number.isFinite(Number(data.retry)) && Number.isFinite(Number(data.maxRetries))) ? `Attempt ${data.retry} of ${data.maxRetries}.` : '',
      data.reason ? String(data.reason) : '',
      Number.isFinite(Number(data.retryAt)) ? `Waiting until ${new Date(data.retryAt).toLocaleTimeString()}.` : '',
    ].filter(Boolean).join(' ')],
    'routing.profile_changed': ['Output allowance adjusted', '↻', 'warning', `${data.before?.maxOutputTokens} → ${data.requestProfile?.maxOutputTokens} tokens.`],
    'routing.auto_continued': ['Auto-continued seamlessly', '↻', 'info', data.reason || `Continued output (part ${(data.hop || 1) + 1}).`],
    'routing.strategy_changed': data.strategy === 'retry_original'
      ? ['Retrying the original request', '↻', 'warning', 'Request unchanged']
      : ['Trying another approach', '↻', 'warning', data.strategy || ''],
    'recovery.attempt': ['Recovery attempt', '↻', 'warning', data.strategy ?? data.reason ?? ''],
    'providers.updated': ['Route saved', '⇄', '', 'Next request · ' + (providerById(data.providerId)?.label || data.providerId || '')],
    'model.switched': [
      data.reason === 'VENICE_SERVICE_OUTAGE'
        ? 'Venice outage · model switched'
        : data.reason === 'RACE_GODMODE_RECOVERY'
          ? 'G0DM0D3 recovered Smart Router'
          : data.reason === 'RETURN_TO_PRIMARY'
            ? 'Returned to primary model'
            : 'Model switched',
      '⇄',
      '',
      [
        `${String(data.from || '').split(/,\s*/).filter(Boolean).map(pid => providerById(pid)?.label || pid).join(' + ') || 'Previous model'} → ${providerById(data.to)?.label || data.to || data.providerId || 'Next model'}`,
        data.reasonDetail || (Number.isFinite(data.effectiveTimeoutMs) ? `deadline ${Math.round(data.effectiveTimeoutMs / 1000)}s` : ''),
        data.lastProgress ? `last progress: ${data.lastProgress}` : '',
      ].filter(Boolean).join(' · ')
    ],
    'overseer.advised': ['Overseer unblocked', '✦', '', `${providerById(data.overseerId)?.label || data.overseerId || 'Overseer'} (${data.strategy || 'advice'}): ${data.rootCause || data.reason || ''}`],
    'overseer.judged': ['Overseer classified reply', '✦', '', `${data.classification || 'checked'} — ${data.reason || ''}`],
    'overseer.audited': [data.verdict === 'needs_work' ? 'Overseer caught gaps before finish' : 'Overseer verified completion', '✦', data.verdict === 'needs_work' ? 'warning' : 'success', `${Number.isFinite(data.completenessScore) ? `${data.completenessScore}% · ` : ''}${data.reason || ''}`],
    'overseer.coached': [data.manual ? 'Overseer consulted' : 'Overseer trajectory check', '✦', data.status === 'stuck' ? 'warning' : 'info', `${data.status || 'checked'} — ${data.diagnosis || data.reason || ''}`],
    'memory.auto_learned': ['Brain 2.0 learned memory', '✦', 'info', Array.isArray(data.titles) && data.titles.length ? data.titles.join(' · ') : `${data.count || 1} episodic memory saved`],
    'skill.created': ['Saved reusable skill', '✦', 'success', `${data.command || `/${data.name || 'skill'}`}${data.description ? ` — ${data.description}` : ''}`],
    'autopilot.started': ['Autopilot started', '∞', 'info', `${data.durationMinutes || 60}m · ${data.useTwin ? 'Overseer Twin' : 'Goal prompter'}${data.milestone ? ` · Milestone: ${String(data.milestone).slice(0, 90)}` : ''}`],
    'autopilot.turn': ['Autopilot prompted next turn', '∞', 'info', `Turn ${data.turn || 1}/${data.maxTurns || 40}${data.usedTwin ? ' · Overseer Twin' : ''}${data.reason ? ` — ${data.reason}` : ''}`],
    'autopilot.stopped': ['Autopilot finished', '∞', data.status === 'stopped_error' ? 'warning' : 'success', data.reason || humanize(data.status || 'stopped')],
    'owner.refusal_reported': ['Refusal flagged by you', '↻', '', data.reason || 'Retrying with recovery / fallback.'],
    'routing.reframe_retry': ['G0DM0D3 reframed retry', '↻', '', `${providerById(data.providerId)?.label || data.providerId || 'Model'} (pass ${data.pass || 1} · ${data.level || 'reframe'})`],
    'evaluation.completed': ['Evaluation recorded', '◎', (data.status ?? data.result?.status) === 'pass' ? 'success' : 'warning', data.status ? humanize(data.status) : data.result?.status ? humanize(data.result.status) : 'Inspect the check results for this snapshot.'],
    'task.completed': [data.completionKind === 'user_accepted' ? 'Owner accepted result' : 'Task completed', '✓', 'success', data.completionKind === 'user_accepted' ? 'Owner acceptance recorded. Failed or unknown checks remain unchanged.' : data.reason ?? data.message ?? 'Completion was recorded by the controller.'],
    'task.accepted': ['Owner accepted result', '✓', 'success', 'Recorded test outcomes and gaps remain unchanged.'],
    'task.failed': ['Task failed', '!', 'error', data.reason ?? data.message ?? data.error ?? ''],
    'task.cancelled': ['Task cancelled', '×', '', data.reason ?? 'The task history is retained.'],
    'policy.updated': ['Recovery policy updated', '≡', '', 'Future attempts use the updated override policy.'],
    'checkpoint.created': ['Checkpoint saved', '◇', '', data.reason ?? ''],
    'git.checkpoint': ['Checkpoint committed', '◇', 'success', [data.hash ? String(data.hash).slice(0, 7) : '', data.message || data.summary || ''].filter(Boolean).join(' · ')],
    'task.forked': ['Task forked', '⑂', '', data.fromHash ? `Branched from ${String(data.fromHash).slice(0, 7)}` : 'Branched into a new task.'],
    'task.compacted': ['Context compacted', '⏚', 'info', [
      data.reason ? humanize(data.reason) : '',
      (Number.isFinite(data.utilizationBeforePct) && Number.isFinite(data.utilizationAfterPct)) ? `${data.utilizationBeforePct}% → ${data.utilizationAfterPct}%` : '',
      data.foldedEvents ? `${data.foldedEvents} events folded` : '',
      data.semanticDistilled ? 'semantic + structural' : 'structural',
    ].filter(Boolean).join(' · ')],
    'permission.requested': ['Approval requested', '!', 'warning', [data.tool, data.target || data.reason].filter(Boolean).join(' · ')],
    'permission.auto_approved': ['Auto-approved by Overseer', '✦', 'success', [data.tool, data.target, data.reason].filter(Boolean).join(' · ')],
    'permission.resolved': ['Approval resolved', '✓', data.decision === 'deny' ? 'warning' : 'success', [data.tool, data.decision].filter(Boolean).join(' · ')],
    'subagent.started': ['Subagent launched', '⑂', 'tool', `${data.role || 'explore'} · ${String(data.prompt || '').slice(0, 120)}`],
    'subagent.completed': ['Subagent finished', '✓', data.ok ? 'success' : 'warning', `${data.role || 'explore'} (${data.providerId || 'model'}) · ${data.calls || 0} calls`],
    'hook.blocked': ['Blocked by PreToolUse hook', '⊘', 'warning', data.reason || data.tool || ''],
    'permissions.updated': ['Permission rules updated', '≡', '', 'Updated tool approval rules.'],
    'todos.updated': ['Checklist updated', '✓', '', `${Array.isArray(data.todos) ? data.todos.length : 0} items`],
  };
  return summaries[type] ?? [humanize(type), '·', /fail|error/.test(type) ? 'error' : /recover|refus|block/.test(type) ? 'warning' : '', data.message ?? data.reason ?? ''];
}

