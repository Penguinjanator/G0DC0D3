import { promises as fs, constants } from 'node:fs';
import path from 'node:path';
import { HttpProvider } from './providers.mjs';
import { checkWindowsPrivatePath } from './win-native.mjs';

const profiles = Object.freeze({
  venice: { endpoint: 'https://api.venice.ai/api/v1', keyName: 'VENICE_API_KEY', label: 'Venice' },
  openrouter: { endpoint: 'https://openrouter.ai/api/v1', keyName: 'OPENROUTER_API_KEY', label: 'OpenRouter' }
});
const invalid = () => new Error('Provider reference could not be configured.');
const object = value => value && typeof value === 'object' && !Array.isArray(value);

async function privateFile(filename, limit, exactMode) {
  const isWin = process.platform === 'win32';
  if (typeof filename !== 'string' || !path.isAbsolute(filename) || filename.includes('\0')) throw invalid();
  if (!isWin && typeof process.getuid !== 'function') throw invalid();
  if (isWin) {
    const lst = await fs.lstat(filename);
    if (!lst.isFile() || lst.isSymbolicLink()) throw invalid();
    await checkWindowsPrivatePath(filename).catch(() => { throw invalid(); });
  }
  const handle = await fs.open(filename, constants.O_RDONLY | (constants.O_NOFOLLOW || 0));
  try {
    const before = await handle.stat();
    if (!before.isFile() || before.size > limit) throw invalid();
    if (!isWin && (before.uid !== process.getuid() || (before.mode & 0o077) !== 0 || (exactMode && (before.mode & 0o777) !== exactMode))) throw invalid();
    const buffer = Buffer.alloc(limit + 1);
    let size = 0;
    while (size < buffer.length) {
      const { bytesRead } = await handle.read(buffer, size, buffer.length - size, size);
      if (!bytesRead) break;
      size += bytesRead;
    }
    const after = await handle.stat();
    if (size > limit || before.size !== after.size || before.mtimeMs !== after.mtimeMs || before.ctimeMs !== after.ctimeMs || (!isWin && (before.mode !== after.mode || before.uid !== after.uid))) throw invalid();
    return new TextDecoder('utf-8', { fatal: true }).decode(buffer.subarray(0, size));
  } finally { await handle.close(); }
}

// Read one literal credential assignment, never source a file or interpolate it.
// Only single-line dotenv tokens are supported. Duplicate, multiline, escaped
// or shell-expression values fail closed; unrelated variables are not loaded.
function credentialValue(source, keyName) {
  const assignment = new RegExp(`^[ \\t]*(?:export[ \\t]+)?${keyName}[ \\t]*=[ \\t]*(.*)$`);
  const entries = source.split(/\r?\n/).map(line => assignment.exec(line)).filter(Boolean);
  if (entries.length !== 1) throw invalid();
  const raw = entries[0][1];
  const match = /^(?:"([A-Za-z0-9._~+\/=\-]{8,4096})"|'([A-Za-z0-9._~+\/=\-]{8,4096})'|([A-Za-z0-9._~+\/=\-]{8,4096}))[ \t]*(?:#.*)?$/.exec(raw);
  if (!match) throw invalid();
  return match[1] || match[2] || match[3];
}

function scrubOutput(value, redactionKey) {
  if (!redactionKey) return value;
  if (typeof value === 'string') return value.split(redactionKey).join('[redacted credential]');
  if (value && typeof value === 'object') {
    return JSON.parse(JSON.stringify(value).split(redactionKey).join('[redacted credential]'));
  }
  return value;
}

function sanitizeRefError(cause) {
  const error = new Error('Referenced provider request failed.');
  error.code = ['tool_protocol', 'provider_configuration', 'cancelled'].includes(cause?.code) ? cause.code : 'PROVIDER_ERROR';
  if (['TimeoutError', 'AbortError'].includes(cause?.name)) error.name = cause.name;
  if (typeof cause?.retryable === 'boolean') error.retryable = cause.retryable;
  return error;
}

const secretRefCounts = new WeakMap();

function retainReferenceSecret(secrets, secret) {
  if (!(secrets instanceof Set) || !secret) return;
  let counts = secretRefCounts.get(secrets);
  if (!counts) {
    counts = new Map();
    secretRefCounts.set(secrets, counts);
  }
  counts.set(secret, (counts.get(secret) || 0) + 1);
  secrets.add(secret);
}

function releaseReferenceSecret(secrets, secret) {
  if (!(secrets instanceof Set) || !secret) return;
  const counts = secretRefCounts.get(secrets);
  if (!counts) {
    secrets.delete(secret);
    return;
  }
  const next = (counts.get(secret) || 0) - 1;
  if (next <= 0) {
    counts.delete(secret);
    secrets.delete(secret);
  } else {
    counts.set(secret, next);
  }
}

function referenceProvider(profile, definition, key, secrets = null) {
  try {
    const provider = new HttpProvider({ id: profile.id, label: `${definition.label} · ${profile.model}`, protocol: 'openai-chat', baseUrl: definition.endpoint, model: profile.model, credential: key, timeoutMs: 180000, maxOutputTokens: 32768, maxOutputTokensCeiling: 200000 });
    retainReferenceSecret(secrets, key);
    const close = provider.close.bind(provider);
    const wrapMethod = (methodName, { returnErrorOnClosed = true } = {}) => {
      if (typeof provider[methodName] !== 'function') return;
      const orig = provider[methodName].bind(provider);
      provider[methodName] = async (...args) => {
        if (provider.closed || !key) {
          if (returnErrorOnClosed) return { type: 'error', code: 'provider_configuration', message: 'Referenced provider is closed.', retryable: false };
          throw Object.assign(new Error('Referenced provider is closed.'), { code: 'provider_configuration', retryable: false });
        }
        const redactionKey = key;
        try {
          return scrubOutput(await orig(...args), redactionKey);
        } catch (cause) {
          throw sanitizeRefError(cause);
        }
      };
    };
    wrapMethod('turn');
    wrapMethod('continueTurn');
    wrapMethod('draft');
    wrapMethod('continueDraft');
    wrapMethod('plainChat');
    wrapMethod('catalogChat');
    wrapMethod('proposePatch', { returnErrorOnClosed: false });
    provider.cloneWithModel = ({ id, label, model }) => {
      if (provider.closed || !key) throw Object.assign(new Error('Referenced provider is closed.'), { status: 400 });
      return referenceProvider({ id, provider: profile.provider, model }, definition, key, secrets);
    };
    provider.close = () => {
      const k = key;
      close();
      key = null;
      releaseReferenceSecret(secrets, k);
    };
    return provider;
  } catch { throw invalid(); }
}

/** Startup-only, owner-managed references. No API accepts reference paths.
 * Reads dataDir/provider-references.json (0600) and adds valid profiles to Map.
 * Returns counts only; credentials, reference paths and parser errors are never
 * returned, persisted or placed in task/model/browser state.
 */
export async function loadProviderReferences({ dataDir, providers, secrets = null }) {
  if (typeof dataDir !== 'string' || !(providers instanceof Map)) throw invalid();
  const result = { configured: 0, failed: 0 };
  let config;
  try {
    config = JSON.parse(await privateFile(path.join(path.resolve(dataDir), 'provider-references.json'), 32 * 1024, 0o600));
    if (!object(config) || config.version !== 1 || Object.keys(config).some(key => !['version', 'profiles'].includes(key)) || !Array.isArray(config.profiles) || config.profiles.length > 10) throw invalid();
  } catch (cause) { if (cause.code !== 'ENOENT') result.failed = 1; return result; }
  for (const profile of config.profiles) {
    try {
      if (!object(profile) || Object.keys(profile).some(key => !['id', 'provider', 'model', 'credential'].includes(key))
        || typeof profile.id !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9:_-]{0,79}$/.test(profile.id) || providers.has(profile.id)
        || !Object.hasOwn(profiles, profile.provider) || typeof profile.model !== 'string' || !/^[a-zA-Z0-9~][a-zA-Z0-9:._/+~\-]{0,159}$/.test(profile.model)
        || !object(profile.credential) || Object.keys(profile.credential).some(key => !['file', 'keyName'].includes(key))) throw invalid();
      const definition = profiles[profile.provider];
      if (profile.credential.keyName !== definition.keyName) throw invalid();
      const source = await privateFile(profile.credential.file, 256 * 1024);
      const key = credentialValue(source, definition.keyName);
      providers.set(profile.id, referenceProvider(profile, definition, key, secrets));
      result.configured++;
    } catch { result.failed++; }
  }
  return result;
}
