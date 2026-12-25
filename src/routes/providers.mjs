import path from 'node:path';
import { APP_VERSION } from '../version.mjs';
import { checkForUpdates } from '../updates.mjs';
import { veniceEndpoint } from '../venice-catalog.mjs';
import { parameterLimits, intersectParameterLimits } from '../conversation-controls.mjs';
import { classifyModel, MODEL_SORT_MODES } from '../model-groups.mjs';
import { resolveModelBrand } from '../model-catalog.mjs';
import { discoverAcpHarnesses } from '../acp-client.mjs';

export async function handleProviderRoutes({
  req, res, url, readBody, readOptionalBody = readBody, send,
  runtime, updateManager, localEngine, providers, providerSettings, localProviders,
  cliConnections, modelCatalog, catalog, serviceStatus, setup, cliDiscovery,
}) {
  if (req.method === 'GET' && url.pathname === '/api/models/groups') {
    const sortBy = url.searchParams.get('sort') || null;
    send(res, 200, { groups: runtime.getModelGroups({ sortBy, catalog: modelCatalog }), sortModes: MODEL_SORT_MODES, catalog: modelCatalog.meta() });
    return true;
  }
  if (req.method === 'POST' && url.pathname === '/api/models/catalog/refresh') {
    await readBody(req);
    const result = await modelCatalog.refresh({
      privacy: runtime.getPrivacy().settings,
      onOutbound: entry => runtime.outboundAudit.record(entry),
    });
    send(res, 200, { ...result, catalog: modelCatalog.meta(), groups: runtime.getModelGroups({ catalog: modelCatalog }) });
    return true;
  }
  if (req.method === 'GET' && url.pathname === '/api/services') {
    send(res, 200, await serviceStatus.status({ refresh: url.searchParams.get('refresh') === '1' }));
    return true;
  }
  if (req.method === 'GET' && url.pathname === '/api/providers/venice-models') {
    if (providerSettings.isProviderDisabled('venice')) {
      send(res, 200, { connected: false, disabled: true, models: [], fetchedAt: null, stale: false, warning: '' });
      return true;
    }
    const veniceList = await catalog.list(url.searchParams.get('refresh') === '1');
    if (Array.isArray(veniceList?.models)) {
      veniceList.models = veniceList.models.map(m => ({
        ...m,
        brand: resolveModelBrand(m),
        meta: m.meta || classifyModel({ ...m, baseUrl: veniceEndpoint, protocol: 'openai-chat' }, { catalog: modelCatalog }),
      }));
    }
    send(res, 200, veniceList);
    return true;
  }
  if (req.method === 'GET' && url.pathname === '/api/providers/openrouter-models') {
    if (providerSettings.isProviderDisabled('openrouter')) {
      send(res, 200, { connected: false, disabled: true, models: [], registered: [], count: 0, fetchedAt: null, stale: false, warning: '' });
      return true;
    }
    const openrouterEndpoint = 'https://openrouter.ai/api/v1';
    const connectedProviders = [...providers.values()].filter(p => p.baseUrl === openrouterEndpoint && p.available !== false && !p.closed);
    const connected = connectedProviders.length > 0 || Boolean(process.env.OPENROUTER_API_KEY);
    if (!connected) {
      send(res, 200, { connected: false, models: [], registered: [], count: 0, fetchedAt: null, stale: false, warning: '' });
      return true;
    }
    const refreshed = await modelCatalog.ensureFresh({
      privacy: runtime.getPrivacy().settings,
      onOutbound: entry => runtime.outboundAudit.record(entry),
      force: url.searchParams.get('refresh') === '1',
    });
    const registeredSet = new Set(connectedProviders.map(p => p.model).filter(Boolean));
    const seen = new Set();
    const models = [];
    const addEntry = (entry) => {
      if (!entry?.id || seen.has(entry.id)) return;
      seen.add(entry.id);
      const id = 'openrouter:' + entry.id.replaceAll('/', '-');
      const displayName = entry.name || entry.id;
      const label = `${displayName} · OpenRouter`;
      const pseudoProvider = { id, model: entry.id, label, baseUrl: openrouterEndpoint, kind: 'http' };
      models.push({
        id,
        model: entry.id,
        name: displayName,
        label,
        contextWindow: entry.contextWindow ?? null,
        maxOutput: entry.maxOutput ?? null,
        pricing: entry.pricing ?? null,
        supportsTools: Boolean(entry.supportsTools),
        supportsReasoning: Boolean(entry.supportsReasoning),
        registered: registeredSet.has(entry.id),
        meta: classifyModel(pseudoProvider, { catalog: modelCatalog }),
      });
    };
    for (const entry of refreshed.entries) addEntry(entry);
    for (const p of connectedProviders) {
      if (p.model && !seen.has(p.model)) addEntry({ id: p.model, name: p.model });
    }
    send(res, 200, {
      connected: true,
      models,
      registered: [...registeredSet],
      count: models.length,
      fetchedAt: refreshed.updatedAt,
      stale: refreshed.stale,
      warning: refreshed.warning,
    });
    return true;
  }
  if (req.method === 'GET' && url.pathname === '/api/providers/catalog') {
    const provider = (url.searchParams.get('provider') || '').trim().toLowerCase();
    const result = await providerSettings.listLiveModels(provider, {
      privacy: runtime.getPrivacy().settings,
      onOutbound: entry => runtime.outboundAudit.record(entry),
      force: url.searchParams.get('refresh') === '1',
    });
    const models = (result.models || []).map(entry => {
      const id = `${result.provider}:${entry.id.replaceAll('/', '-')}`;
      const label = `${entry.name || entry.id} · ${result.label}`;
      const pseudoProvider = { id, model: entry.id, label, baseUrl: result.endpoint, protocol: result.protocol, kind: 'http' };
      return {
        id,
        model: entry.id,
        name: entry.name || entry.id,
        label,
        registered: Boolean(entry.registered),
        curated: Boolean(entry.curated),
        source: entry.source || 'live',
        meta: classifyModel(pseudoProvider, { catalog: modelCatalog }),
      };
    });
    send(res, 200, {
      connected: result.connected,
      disabled: Boolean(result.disabled),
      provider: result.provider,
      label: result.label,
      models,
      registered: result.registered || [],
      count: models.length,
      fetchedAt: result.fetchedAt,
      stale: result.stale,
      warning: result.warning,
    });
    return true;
  }
  if (req.method === 'GET' && url.pathname === '/api/providers/parameters') {
    const ids = [...new Set((url.searchParams.get('ids') || '').split(',').filter(Boolean))];
    if (!ids.length || ids.length > 10) { send(res, 400, { error: 'Choose one to ten models.' }); return true; }
    const discovered = await catalog.list(url.searchParams.get('refresh') === '1');
    const selected = ids.map(id => providers.get(id) || catalog.get(id));
    if (selected.some(provider => !provider)) { send(res, 400, { error: 'A selected model is unavailable. Refresh the model list.' }); return true; }
    const models = selected.map(parameterLimits);
    send(res, 200, { models, fields: intersectParameterLimits(models), fetchedAt: discovered.fetchedAt, stale: discovered.stale, warning: discovered.warning });
    return true;
  }
  if (req.method === 'GET' && url.pathname === '/api/updates/status') {
    send(res, 200, updateManager.getStatus());
    return true;
  }
  if (req.method === 'PATCH' && url.pathname === '/api/updates/prefs') {
    const body = await readBody(req);
    send(res, 200, await updateManager.updatePrefs(body || {}));
    return true;
  }
  if (req.method === 'POST' && url.pathname === '/api/updates/check') {
    await readOptionalBody(req);
    const result = await updateManager.check({ manual: true });
    send(res, 200, result);
    return true;
  }
  if (req.method === 'POST' && url.pathname === '/api/updates/download') {
    await readOptionalBody(req);
    const status = await updateManager.download();
    send(res, 200, status);
    return true;
  }
  if (req.method === 'POST' && url.pathname === '/api/updates/install') {
    await readOptionalBody(req);
    const result = await updateManager.install();
    send(res, 200, result);
    return true;
  }
  if (req.method === 'GET' && url.pathname === '/api/setup') { send(res, 200, { setup: setup.state(), ...await cliConnections.status({ refresh: url.searchParams.get('refresh') === '1' }) }); return true; }
  if (req.method === 'POST' && url.pathname === '/api/setup') { send(res, 200, { setup: setup.acknowledge(await readBody(req)) }); return true; }
  if (req.method === 'GET' && url.pathname === '/api/providers/connections') { send(res, 200, await cliConnections.status({ refresh: url.searchParams.get('refresh') === '1' })); return true; }
  if (req.method === 'POST' && url.pathname === '/api/providers/connections') { send(res, 200, await cliConnections.connect(await readBody(req))); return true; }
  if (req.method === 'PATCH' && url.pathname === '/api/providers/connections') { send(res, 200, await cliConnections.updateSettings(await readBody(req))); return true; }
  if (req.method === 'DELETE' && url.pathname === '/api/providers/connections') { send(res, 200, await cliConnections.disconnect(await readBody(req))); return true; }
  if (req.method === 'POST' && url.pathname === '/api/providers/check') {
    // Only a configured API profile can receive this fixed, context-free prompt.
    const { id, model } = await readBody(req, 4096);
    const client = providers.get(id);
    const profile = client && providerSettings.connectedProfiles().find(p =>
      p.enabled && p.endpoint === client.baseUrl && p.models.includes(client.model));
    if (!profile || client.model !== model || client.available === false || client.closed ||
        typeof client.draft !== 'function' || !runtime._privacyFilteredProviders().has(id)) {
      send(res, 403, { error: 'Check the model, connection and privacy settings before testing.' });
      return true;
    }
    const timeout = AbortSignal.timeout(30000);
    const options = runtime.outboundOptions();
    const disconnected = new AbortController();
    const cancel = () => disconnected.abort();
    res.once('close', cancel);
    try {
      const signal = AbortSignal.any([timeout, disconnected.signal, options.policySignal]);
      const reply = await client.draft([{ role: 'user', content: 'Reply with OK.' }], signal, 128, {}, options);
      const ok = !signal.aborted && providers.get(id) === client && client.available !== false &&
        !client.closed && reply?.type === 'message' && !!reply.text?.trim();
      // Never reflect provider text, credentials or internal errors into Settings.
      const detail = ok ? 'Reply received' : signal.aborted ? 'Check interrupted'
        : [401, 403].includes(reply?.httpStatus) ? 'Check the API key and model access'
        : reply?.httpStatus === 429 ? 'Rate limited. Try again later' : 'No reply. Check model access and quota';
      send(res, 200, { ok, detail });
    } catch {
      if (!res.destroyed) send(res, 200, { ok: false, detail: timeout.aborted ? 'Check timed out' : 'Check interrupted. Verify the connection' });
    } finally { res.off('close', cancel); }
    return true;
  }
  if (req.method === 'POST' && url.pathname === '/api/providers/key') {
    const result = await providerSettings.connect(await readBody(req));
    send(res, 200, { ...result, connectedApiProviders: providerSettings.connectedProfiles(), providers: [...providers.values()].map(({ id, label, kind, available = true, tier = 'standard' }) => ({ id, label, kind, available, tier })) });
    return true;
  }
  if (req.method === 'DELETE' && url.pathname === '/api/providers/key') {
    const result = await providerSettings.disconnect(await readBody(req));
    send(res, 200, {
      ...result,
      connectedApiProviders: providerSettings.connectedProfiles(),
      veniceConnectionId: [...providers.values()].find(provider => provider.baseUrl === veniceEndpoint && provider.available && !provider.closed)?.id || null,
      openrouterConnectionId: [...providers.values()].find(provider => provider.baseUrl === 'https://openrouter.ai/api/v1' && provider.available && !provider.closed)?.id || null,
      providers: [...providers.values()].map(({ id, label, kind, available = true, tier = 'standard' }) => ({ id, label, kind, available, tier })),
    });
    return true;
  }
  if (req.method === 'PATCH' && url.pathname === '/api/providers/profile') {
    const result = await providerSettings.setProviderEnabled(await readBody(req));
    send(res, 200, {
      ...result,
      connectedApiProviders: providerSettings.connectedProfiles(),
      veniceConnectionId: [...providers.values()].find(provider => provider.baseUrl === veniceEndpoint && provider.available && !provider.closed)?.id || null,
      openrouterConnectionId: [...providers.values()].find(provider => provider.baseUrl === 'https://openrouter.ai/api/v1' && provider.available && !provider.closed)?.id || null,
      providers: [...providers.values()].map(({ id, label, kind, available = true, tier = 'standard' }) => ({ id, label, kind, available, tier })),
    });
    return true;
  }
  if (req.method === 'POST' && url.pathname === '/api/providers/models') {
    const result = await providerSettings.addModels(await readBody(req));
    send(res, 200, { ...result, connectedApiProviders: providerSettings.connectedProfiles(), providers: [...providers.values()].map(({ id, label, kind, available = true, tier = 'standard' }) => ({ id, label, kind, available, tier })) });
    return true;
  }
  if (req.method === 'DELETE' && url.pathname === '/api/providers/models') {
    const result = await providerSettings.removeModels(await readBody(req));
    send(res, 200, { ...result, connectedApiProviders: providerSettings.connectedProfiles(), providers: [...providers.values()].map(({ id, label, kind, available = true, tier = 'standard' }) => ({ id, label, kind, available, tier })) });
    return true;
  }
  if (req.method === 'GET' && url.pathname === '/api/acp/status') {
    const harnesses = (await discoverAcpHarnesses({ env: cliDiscovery?.environment || process.env })).map(h => ({
      id: h.id,
      acpId: h.acpId,
      label: h.label,
      binary: path.basename(String(h.binary || '')),
      args: h.args,
      installed: h.installed,
      protocol: h.protocol,
      defaultModel: h.defaultModel,
    }));
    const activeSessions = runtime.getAcpStatus().map(s => ({
      providerId: s.providerId,
      harnessId: s.harnessId,
      model: s.model,
      mode: s.mode,
      lastUsedAt: s.lastUsedAt,
    }));
    send(res, 200, { ok: true, protocol: 'acp-v1', harnesses, activeSessions });
    return true;
  }
  if (req.method === 'GET' && url.pathname === '/api/providers/local') {
    send(res, 200, localProviders.list());
    return true;
  }
  if (req.method === 'POST' && url.pathname === '/api/providers/local') {
    const body = await readBody(req);
    if (runtime.getPrivacy().settings.privateOnly)
      throw Object.assign(new Error('Private mode permits Godmode’s built-in engine only for local models.'), { status: 403 });
    const result = await localProviders.register(body);
    send(res, 200, { ...result, localProviders: localProviders.list(), providers: [...providers.values()].map(({ id: pid, label: plabel, kind, available = true, accounting, tier: ptier = 'standard' }) => ({ id: pid, label: plabel, kind, available, accounting, tier: ptier })) });
    return true;
  }
  if (req.method === 'DELETE' && url.pathname === '/api/providers/local') {
    const queryId = url.searchParams.get('id') || '';
    const body = queryId && !req.headers['content-type']?.startsWith('application/json') ? {} : await readBody(req);
    const targetId = body.id || queryId;
    const result = await localProviders.remove(targetId);
    send(res, 200, { ...result, localProviders: localProviders.list(), providers: [...providers.values()].map(({ id: pid, label: plabel, kind, available = true, accounting, tier: ptier = 'standard' }) => ({ id: pid, label: plabel, kind, available, accounting, tier: ptier })) });
    return true;
  }
  if (req.method === 'POST' && url.pathname === '/api/providers/local/check') {
    const { id } = await readBody(req);
    const result = await localProviders.check(id, key => runtime._privacyFilteredProviders().has(key));
    send(res, 200, result);
    return true;
  }
  if (req.method === 'POST' && url.pathname === '/api/providers/local/discover') {
    const body = await readBody(req);
    const result = await localProviders.discover({
      customBaseUrl: body.baseUrl || '',
      customApiKey: body.apiKey || '',
      onlyCustom: Boolean(body.onlyCustom),
      privacy: runtime.getPrivacy().settings,
    });
    send(res, 200, { ...result, localProviders: localProviders.list() });
    return true;
  }
  if (req.method === 'POST' && url.pathname === '/api/providers/local/ollama-pull') {
    req.setTimeout?.(0);
    res.setTimeout?.(0);
    const body = await readBody(req);
    const result = await localProviders.pullOllamaModel({
      model: body.model || '',
      baseUrl: body.baseUrl || 'http://127.0.0.1:11434',
      filePath: body.filePath || null,
      revision: body.revision || null,
      recommendedParameters: body.recommendedParameters || null,
      privacy: runtime.getPrivacy().settings,
    });
    send(res, 200, { ...result, localProviders: localProviders.list(), providers: [...providers.values()].map(({ id: pid, label: plabel, kind, available = true, accounting, tier: ptier = 'standard' }) => ({ id: pid, label: plabel, kind, available, accounting, tier: ptier })) });
    return true;
  }
  if (req.method === 'POST' && url.pathname === '/api/providers/local/hf-recipes') {
    const body = await readBody(req);
    send(res, 200, localProviders.huggingfaceRecipes(body.ref || body.model || '', {
      filePath: body.filePath || null,
      revision: body.revision || null,
    }));
    return true;
  }
  if (req.method === 'POST' && url.pathname === '/api/providers/local/hf-inspect') {
    const body = await readBody(req);
    const result = await localProviders.inspectHuggingFaceRepo(body.ref || body.model || '', {
      filePath: body.filePath || null,
      revision: body.revision || null,
      privacy: runtime.getPrivacy().settings,
    });
    const engineStatus = localEngine ? await localEngine.getStatus().catch(() => null) : null;
    send(res, 200, {
      ...result,
      localEngine: engineStatus ? {
        binaryInstalled: engineStatus.binaryInstalled,
        canAutoInstallEngine: engineStatus.canAutoInstallEngine,
        running: engineStatus.running,
        activeModel: engineStatus.activeModel,
      } : null,
    });
    return true;
  }
  if (req.method === 'POST' && url.pathname === '/api/providers/local/hf-run') {
    if (!localEngine?.startHuggingFace) throw Object.assign(new Error('Local GPU engine is unavailable.'), { status: 503, code: 'ENGINE_UNAVAILABLE' });
    req.setTimeout?.(0);
    res.setTimeout?.(0);
    const body = await readBody(req);
    const engine = await localEngine.startHuggingFace({
      ref: body.ref || body.model || '',
      filePath: body.filePath || null,
      revision: body.revision || null,
      ctxSize: body.ctxSize,
      recommendedParameters: body.recommendedParameters || null,
    });
    if (!engine?.running || !engine?.activeModel?.providerId) {
      throw Object.assign(new Error(engine?.error || 'Local GPU engine did not reach a running state.'), { status: 502, code: 'ENGINE_START_FAILED' });
    }
    send(res, 200, {
      ok: true,
      engine,
      id: engine.activeModel.providerId,
      localProviders: localProviders.list(),
      providers: [...providers.values()].map(({ id: pid, label: plabel, kind, available = true, accounting, tier: ptier = 'standard' }) => ({ id: pid, label: plabel, kind, available, accounting, tier: ptier })),
    });
    return true;
  }
  return false;
}
