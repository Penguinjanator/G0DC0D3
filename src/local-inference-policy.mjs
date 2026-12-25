// Persistent owner grant for the built-in GGUF loader.
//
// The loader owns this setting; the API and SQLite use the same schema.
import schema from './local-inference-settings.schema.json' with { type: 'json' };

export const LOCAL_INFERENCE_SETTINGS_KEY = 'local_inference_settings';
export const DEFAULT_LOCAL_INFERENCE_SETTINGS = Object.freeze({ enabled: schema.properties.enabled.default });

function validSettings(raw) {
  return raw !== null && typeof raw === 'object' && !Array.isArray(raw) &&
    Object.keys(raw).length === schema.required.length &&
    schema.required.every(key => Object.hasOwn(raw, key) && typeof raw[key] === schema.properties[key].type);
}

export function getLocalInferenceSettings(store) {
  const raw = store?.getLocalState?.(LOCAL_INFERENCE_SETTINGS_KEY, DEFAULT_LOCAL_INFERENCE_SETTINGS);
  return { enabled: validSettings(raw) && raw.enabled };
}

export function updateLocalInferenceSettings(store, patch = {}) {
  if (!validSettings(patch)) {
    throw Object.assign(new Error('enabled must be a boolean.'), { status: 400, code: 'INVALID_LOCAL_INFERENCE_SETTING' });
  }
  const next = { enabled: patch.enabled };
  store.setLocalState(LOCAL_INFERENCE_SETTINGS_KEY, next);
  return next;
}
