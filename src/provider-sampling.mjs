const DEFAULT_PARAM_BOUNDS = Object.freeze({
  temperature: [0, 2],
  top_p: [0, 1],
  top_k: [0, 1000],
  min_p: [0, 1],
  frequency_penalty: [-2, 2],
  presence_penalty: [-2, 2],
  repetition_penalty: [0.5, 2],
});

/** @param {Record<string, unknown> | null} raw */
export function sanitizeDefaultParameters(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const out = {};
  for (const [key, [min, max]] of Object.entries(DEFAULT_PARAM_BOUNDS)) {
    if (!Object.hasOwn(raw, key)) continue;
    const n = Number(raw[key]);
    if (!Number.isFinite(n)) continue;
    const clamped = Math.max(min, Math.min(max, key === 'top_k' ? Math.round(n) : Math.round(n * 1000) / 1000));
    out[key] = clamped;
  }
  return Object.keys(out).length ? Object.freeze(out) : null;
}

const OPTIONAL_SAMPLING_PARAMS = Object.keys(DEFAULT_PARAM_BOUNDS);

export function hasOptionalSamplingParams(body) {
  return Boolean(body && typeof body === 'object' && OPTIONAL_SAMPLING_PARAMS.some(k => body[k] !== undefined));
}

export function stripOptionalSamplingParams(body) {
  if (!body || typeof body !== 'object') return body;
  const next = { ...body };
  for (const k of OPTIONAL_SAMPLING_PARAMS) delete next[k];
  return next;
}

function locksSampling(model) {
  const base = String(model || '').toLowerCase().split('/').pop().split(':').pop();
  return /^(?:o1|o3|o4|gpt-[56])(?:$|[.-])/.test(base);
}

export function hasIncompatibleSamplingParams(model, protocol, body) {
  if (!body || typeof body !== 'object') return false;
  if (locksSampling(model)) {
    return hasOptionalSamplingParams(body);
  }
  return protocol === 'anthropic' && body.temperature !== undefined && body.top_p !== undefined;
}

export function sanitizeSamplingParams(model, protocol, body) {
  if (!body || typeof body !== 'object') return body;
  if (locksSampling(model)) {
    for (const k of OPTIONAL_SAMPLING_PARAMS) delete body[k];
  } else if (protocol === 'anthropic' && body.temperature !== undefined && body.top_p !== undefined) {
    delete body.top_p;
  }
  return body;
}

// Apply only to agent turns, after automatic tuning. Manual task controls win.
// Keep provider defaults untouched unless known to encourage repetition.
export function agentSampling(provider, generated, manual, hasToolHistory, repeatDetected = false) {
  const protocol = provider?.protocol;
  if (!['openai-chat', 'openai-responses', 'anthropic'].includes(protocol) || locksSampling(provider.model)) return generated;
  if (!hasToolHistory) return generated;
  const params = { ...generated };
  const bounds = provider.modelMetadata?.constraints;
  const value = key => params[key] ?? provider.defaultParameters?.[key] ?? bounds?.[key]?.default;
  const temp = value('temperature');
  const needsWarmup = temp === 0 || (repeatDetected && typeof temp === 'number' && temp < 0.6);
  if (manual?.temperature == null && needsWarmup) {
    const next = Math.min(bounds?.temperature?.max ?? 2, Math.max(bounds?.temperature?.min ?? 0, 0.6));
    if (next > 0) params.temperature = next;
  }
  const penalty = value('frequency_penalty');
  if (protocol === 'openai-chat' && manual?.frequency_penalty == null && penalty > 0
      && !(bounds?.frequency_penalty?.min > 0 || bounds?.frequency_penalty?.max < 0)) params.frequency_penalty = 0;
  return params;
}
