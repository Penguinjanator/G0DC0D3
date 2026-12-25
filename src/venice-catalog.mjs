import { privateRoute } from './privacy.mjs';
// Catalog choices are explicit chat or patch selections. Connected routes keep
// their own identities and credentials when the public catalog refreshes.
export const veniceEndpoint = 'https://api.venice.ai/api/v1';
const prefix = 'venice-catalog:';
export const isCatalogModel = id => typeof id === 'string' && id.startsWith(prefix);

export function createVeniceCatalog(providers, fetchCatalog = fetch, privacySettings = () => ({})) {
  const source = () => [...providers.values()].find(p => p.baseUrl === veniceEndpoint && p.protocol === 'openai-chat' && p.available && !p.closed && p.catalogChoice);
  let records = new Map(), expires = 0, pending, warning = '', fetchedAt = null;
  // Look up the exact model again at dispatch. Old choices lose access on
  // expiry, a failed refresh, removal or a rating change, including retries.
  const rating = p => !warning && Date.now() < expires ? records.get(prefix + p.model)?.privacy : null;
  const allowed = (p, settings) => {
    // Retain cached local-only choices for audit. The send gate blocks them
    // and records the refusal, without contacting the provider.
    if (settings.localOnly) return !settings.privateOnly;
    return !(settings.privateOnly || settings.strictZdr) || rating(p) === 'private';
  };
  function choiceFor(s, entry, settings = privacySettings()) {
    if (!s || !entry || !allowed(entry, settings)) return;
    const choice = s.catalogChoice(entry);
    if (choice) choice[privateRoute] = rating;
    return choice;
  }
  async function refresh() {
    try {
      const headers = source()?.catalogHeaders?.() || {};
      const res = await fetchCatalog(veniceEndpoint + '/models?type=text', { headers, redirect: 'error', signal: AbortSignal.timeout(8000) });
      if (!res.ok) { await res.body?.cancel?.().catch(() => {}); throw new Error(); }
      const MAX_VENICE_CATALOG_BYTES = 4 * 1024 * 1024;
      let parsed;
      if (res.body && typeof res.body.getReader === 'function') {
        const reader = res.body.getReader();
        const chunks = [];
        let total = 0;
        try {
          while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            total += value.byteLength;
            if (total > MAX_VENICE_CATALOG_BYTES) {
              await reader.cancel().catch(() => {});
              throw new Error();
            }
            chunks.push(Buffer.from(value));
          }
        } catch (err) {
          await reader.cancel().catch(() => {});
          throw err;
        } finally {
          try { reader.releaseLock(); } catch {}
        }
        parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      } else {
        const raw = typeof res.text === 'function' ? await res.text() : JSON.stringify(await res.json());
        if (Buffer.byteLength(raw, 'utf8') > MAX_VENICE_CATALOG_BYTES) throw new Error();
        parsed = JSON.parse(raw);
      }
      const { data } = parsed || {};
      if (!Array.isArray(data)) throw new Error();
      const next = new Map();
      for (const entry of data) {
        const spec = entry?.model_spec;
        if (entry?.type !== 'text' || !spec || spec.offline || spec.capabilities?.supportsE2EE || entry.id?.startsWith('e2ee-')) continue;
        if (typeof entry.id !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9:._/+~-]{0,159}$/.test(entry.id)) continue;
        const id = prefix + entry.id;
        const limit = Number.isInteger(spec.maxCompletionTokens) && spec.maxCompletionTokens > 0 ? Math.min(200000, spec.maxCompletionTokens) : 16384;
        const constraints = {};
        for (const key of ['temperature','top_p','max_tokens','seed','frequency_penalty','presence_penalty','repetition_penalty','top_k','min_p']) {
          const constraint = spec.constraints?.[key];
          if (!constraint || typeof constraint !== 'object') continue;
          constraints[key] = Object.fromEntries(['min','max','default'].filter(name => Number.isFinite(constraint[name])).map(name => [name,constraint[name]]));
        }
        const supportsReasoning = Boolean(spec.capabilities?.supportsReasoning);
        const supportsFunctionCalling = Boolean(spec.capabilities?.supportsFunctionCalling);
        // USD per million tokens, as Venice bills it. The spending limit uses this over any list price.
        const usd = name => { const value = spec.pricing?.[name]?.usd; return Number.isFinite(value) && value >= 0 ? value : null; };
        const livePrice = usd('input') !== null && usd('output') !== null ? { inputPer1M: usd('input'), outputPer1M: usd('output'), cachedInputPer1M: usd('cache_input') } : null;
        const modelMetadata = { ...(livePrice ? { livePrice } : {}), constraints, fetchedAt:new Date().toISOString(),
          supportsVideoInput: spec.capabilities?.supportsVideoInput === true,
          supportsAudioInput: spec.capabilities?.supportsAudioInput === true,
          supportsReasoning: Boolean(supportsReasoning),
          supportsLowReasoningEffort: supportsReasoning && spec.capabilities?.supportsReasoningEffort === true &&
            Array.isArray(spec.capabilities.reasoningEffortOptions) && spec.capabilities.reasoningEffortOptions.includes('low'),
          supportsFunctionCalling: Boolean(supportsFunctionCalling),
          ...(Number.isInteger(spec.availableContextTokens) && spec.availableContextTokens > 0 ? { contextWindow: spec.availableContextTokens } : {}),
          ...(Number.isInteger(spec.maxCompletionTokens) && spec.maxCompletionTokens > 0 ? {maxCompletionTokens:spec.maxCompletionTokens} : {}) };
        const privacy = spec.privacy === 'private' || spec.privacy === 'anonymized' ? spec.privacy : 'unknown';
        next.set(id, { id, model: entry.id, privacy, [privateRoute]: rating, label: String(spec.name || entry.id).slice(0, 200), limit, supportsReasoning, supportsFunctionCalling, modelMetadata });
      }
      if (!next.size) throw new Error();
      records = next;
      fetchedAt = new Date().toISOString();
      warning = '';
      expires = Date.now() + 15 * 60000;
    } catch {
      warning = records.size ? 'Venice is unreachable. Showing the last catalog from this session.' : 'Could not load the Venice catalog. Refresh to try again.';
      expires = Date.now() + 30000;
    }
  }
  return {
    privacyRevision: () => [fetchedAt, Boolean(warning), Date.now() < expires].join('/'),
    async list(force = false) {
      const connected = Boolean(source());
      const initial = privacySettings();
      if (initial.localOnly) return { connected, models: connected && !initial.privateOnly ? [...records.values()] : [],
        warning: 'Local-only inference is enabled. Catalog refresh is paused.', fetchedAt, stale: true };
      if (connected && (force || Date.now() >= expires)) {
        pending ??= refresh().finally(() => { pending = null; });
        await pending;
      }
      for (const provider of providers.values()) if (provider.baseUrl === veniceEndpoint && provider.protocol === 'openai-chat') {
        provider[privateRoute] = rating;
        const meta = records.get(prefix + provider.model)?.modelMetadata;
        if (meta) provider.modelMetadata = { ...(provider.modelMetadata || {}), ...meta };
      }
      const settings = privacySettings();
      return { connected, models: connected ? [...records.values()].filter(e => allowed(e, settings)) : [], warning: connected ? warning : '', fetchedAt, stale: connected && Boolean(warning) };
    },
    get(id) {
      const entry = records.get(id);
      return choiceFor(source(), entry);
    },
    cached() {
      const s = source();
      if (!s) return [];
      const out = [], settings = privacySettings();
      for (const entry of records.values()) {
        const choice = choiceFor(s, entry, settings);
        if (choice) out.push(choice);
      }
      return out;
    },
  };
}
