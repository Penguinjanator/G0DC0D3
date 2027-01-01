import { APP_VERSION } from './version.mjs';
import { promises as fs, constants as fsConstants } from 'node:fs';
import { randomUUID, createHash } from 'node:crypto';
import path from 'node:path';
import { HttpProvider } from './providers.mjs';
import { localEffortHints } from './provider-reasoning.mjs';
import { sanitizeDefaultParameters, extractTextToolCalls, buildPlainTextToolInstruction } from './providers-http.mjs';
import { networkLocked, isLoopbackUrl, isPrivateLanUrl, privateRoute } from './privacy.mjs';

const MAX_LOCAL_MODELS = 64;
const MAX_SAVED_FILE_BYTES = 1024 * 1024;
const MAX_PROBE_RESPONSE_BYTES = 2 * 1024 * 1024;
const MAX_HF_CONFIG_BYTES = 64 * 1024;
const DEFAULT_DISCOVER_TIMEOUT_MS = 3500;
const DEFAULT_HF_INSPECT_TIMEOUT_MS = 7000;
const DEFAULT_PULL_TIMEOUT_MS = 15 * 60 * 1000;

export const LOCAL_STACK_PRESETS = Object.freeze([
  {
    id: 'ollama',
    name: 'Ollama',
    baseUrl: 'http://127.0.0.1:11434/v1',
    probeUrl: 'http://127.0.0.1:11434/api/tags',
    probeKind: 'ollama',
    placeholder: 'qwen2.5-coder:32b or hf.co/org/repo:Q4_K_M',
    supportsHfPull: true,
    launchHint: 'ollama serve'
  },
  {
    id: 'lmstudio',
    name: 'LM Studio',
    baseUrl: 'http://127.0.0.1:1234/v1',
    probeUrl: 'http://127.0.0.1:1234/v1/models',
    probeKind: 'openai',
    placeholder: 'qwen2.5-coder-32b-instruct',
    supportsHfPull: false,
    launchHint: 'Start Local Server in LM Studio (port 1234)'
  },
  {
    id: 'llamacpp',
    name: 'llama.cpp',
    baseUrl: 'http://127.0.0.1:8080/v1',
    probeUrl: 'http://127.0.0.1:8080/v1/models',
    probeKind: 'openai',
    placeholder: 'hf.co/unsloth/Qwen3-Coder-30B-A3B-GGUF',
    supportsHfPull: false,
    launchHint: 'llama-server -hf <org>/<repo> --port 8080 --jinja'
  },
  {
    id: 'vllm',
    name: 'vLLM',
    baseUrl: 'http://127.0.0.1:8000/v1',
    probeUrl: 'http://127.0.0.1:8000/v1/models',
    probeKind: 'openai',
    placeholder: 'Qwen/Qwen3-Coder-30B-A3B-Instruct',
    supportsHfPull: false,
    launchHint: 'vllm serve <org>/<repo> --port 8000 --enable-auto-tool-choice'
  },
  {
    id: 'mlx',
    name: 'MLX-LM (Apple Silicon)',
    baseUrl: 'http://127.0.0.1:8081/v1',
    probeUrl: 'http://127.0.0.1:8081/v1/models',
    probeKind: 'openai',
    placeholder: 'mlx-community/Qwen3-Coder-30B-A3B-4bit',
    supportsHfPull: false,
    launchHint: 'mlx_lm.server --model <org>/<repo> --port 8081'
  },
  {
    id: 'mlx-vlm',
    name: 'MLX-VLM (Apple Silicon)',
    baseUrl: 'http://127.0.0.1:8083/v1',
    probeUrl: 'http://127.0.0.1:8083/v1/models',
    probeKind: 'openai',
    placeholder: 'mlx-community/Qwen3.5-4B-4bit',
    supportsHfPull: false,
    launchHint: 'mlx_vlm.server --model <org>/<repo> --port 8083'
  },
  {
    id: 'tgi',
    name: 'HuggingFace TGI',
    baseUrl: 'http://127.0.0.1:8082/v1',
    probeUrl: 'http://127.0.0.1:8082/v1/models',
    probeKind: 'openai',
    placeholder: 'meta-llama/Llama-4-Scout-17B-16E-Instruct',
    supportsHfPull: false,
    launchHint: 'text-generation-launcher --model-id <org>/<repo> --port 8082'
  },
  {
    id: 'sglang',
    name: 'SGLang',
    baseUrl: 'http://127.0.0.1:30000/v1',
    probeUrl: 'http://127.0.0.1:30000/v1/models',
    probeKind: 'openai',
    placeholder: 'deepseek-ai/DeepSeek-R1-Distill-Qwen-32B',
    supportsHfPull: false,
    launchHint: 'python -m sglang.launch_server --model-path <org>/<repo> --port 30000'
  },
  {
    id: 'jan',
    name: 'Jan',
    baseUrl: 'http://127.0.0.1:1337/v1',
    probeUrl: 'http://127.0.0.1:1337/v1/models',
    probeKind: 'openai',
    placeholder: 'qwen2.5-coder-14b',
    supportsHfPull: false,
    launchHint: 'Enable Local API Server in Jan (port 1337)'
  }
]);

const PRESET_BY_ID = new Map(LOCAL_STACK_PRESETS.map(p => [p.id, p]));

const fault = (message, status = 400, code = 'LOCAL_PROVIDER_ERROR') => Object.assign(new Error(message), { status, code });

function normalizeEndpointUrlInput(raw) {
  let s = String(raw || '').trim();
  if (!s) return s;
  // Rewrite bind-all 0.0.0.0 (commonly copy-pasted from vLLM/llama-server logs) to loopback 127.0.0.1
  s = s.replace(/^(https?:\/\/)0\.0\.0\.0(?=(?::\d{1,5})?(?:\/|$))/i, '$1127.0.0.1');
  if (/^0\.0\.0\.0(?=(?::\d{1,5})?(?:\/|$))/i.test(s)) {
    s = s.replace(/^0\.0\.0\.0/i, '127.0.0.1');
  }
  // Allow spoonfeeding bare loopback or private LAN host:port (e.g. "localhost:1234", "127.0.0.1:8080/v1", "[::1]:11434")
  if (!/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(s) && !/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(s.replace(/^localhost:/i, ''))) {
    if (/^(?:localhost|127\.\d+\.\d+\.\d+|\[::1\]|10\.\d+\.\d+\.\d+|192\.168\.\d+\.\d+|172\.(?:1[6-9]|2\d|3[01])\.\d+\.\d+)(?::\d{1,5})?(?:\/.*)?$/i.test(s)) {
      s = `http://${s}`;
    }
  } else if (/^localhost:\d{1,5}(?:\/.*)?$/i.test(s)) {
    s = `http://${s}`;
  }
  return s;
}

function stripKnownApiSuffix(href) {
  return String(href || '')
    .replace(/\/+$/, '')
    .replace(/\/v1\/(?:chat\/completions|completions|models|embeddings|responses)$/i, '/v1')
    .replace(/\/api\/(?:tags|chat|generate|show|ps|pull|version)$/i, '')
    .replace(/\/(?:models|props|health|healthz|slots)$/i, '');
}

function parseStrictEndpointUrl(raw, { requireLoopback = false, requireHttpsForRemote = true, label = 'baseUrl' } = {}) {
  if (typeof raw !== 'string' || !raw.trim() || raw.length > 512 || /[\x00-\x1f\x7f]/.test(raw)) {
    throw fault(`Provide a valid http:// or https:// ${label}.`);
  }
  const normalized = normalizeEndpointUrlInput(raw);
  let parsed;
  try { parsed = new URL(normalized); } catch { throw fault(`Provide a valid http:// or https:// ${label}.`); }
  if (!['http:', 'https:'].includes(parsed.protocol)) {
    throw fault(`${label} must use http:// or https://.`);
  }
  if (parsed.username || parsed.password || parsed.search || parsed.hash || raw.includes('?') || raw.includes('#')) {
    throw fault(`${label} cannot include embedded credentials, query parameters, or fragments.`);
  }
  if (requireLoopback && parsed.pathname && parsed.pathname !== '/') {
    throw fault(`${label} cannot include a custom path.`);
  }
  const cleanHref = parsed.href.replace(/\/$/, '');
  const loopback = isLoopbackUrl(cleanHref);
  const lan = isPrivateLanUrl(cleanHref);
  if (requireLoopback && !loopback) {
    throw fault(`${label} is restricted to local loopback endpoints (127.0.0.1 / localhost).`, 403);
  }
  if (requireHttpsForRemote && !loopback && !lan && parsed.protocol !== 'https:') {
    throw fault(`Remote ${label} endpoints must use https:// (plain http:// is allowed only on loopback or private LAN).`);
  }
  return { parsed, href: cleanHref, loopback, lan };
}

export function inferStackFromUrl(baseUrl) {
  try {
    const u = new URL(baseUrl);
    const port = u.port || (u.protocol === 'https:' ? '443' : '80');
    if (port === '11434') return 'ollama';
    if (port === '1234') return 'lmstudio';
    if (port === '8000') return 'vllm';
    if (port === '8081') return 'mlx';
    if (port === '8082') return 'tgi';
    if (port === '8083') return 'mlx-vlm';
    if (port === '30000') return 'sglang';
    if (port === '1337') return 'jan';
    if (port === '8080') return 'llamacpp';
  } catch {}
  return 'custom';
}

function sanitizeContextWindow(value) {
  const n = Number(value);
  return Number.isFinite(n) && n >= 2048 && n <= 2000000 ? Math.round(n) : null;
}

/** @param {string} url */
const sameUrl = url => String(url || '').replace(/\/+$/, '').replace('://localhost', '://127.0.0.1');
const sameServedModel = (a, b) => a.model === b.model && sameUrl(a.baseUrl) === sameUrl(b.baseUrl);
const servedId = entry => `${entry.id.slice(0, 120)}-${createHash('sha256').update(`${sameUrl(entry.baseUrl)}\n${entry.model}`).digest('hex').slice(0, 6)}`;

function extractContextWindow(obj) {
  if (!obj || typeof obj !== 'object') return null;
  const direct = [
    obj.loaded_context_length,
    obj.n_ctx,
    obj.max_model_len,
    obj.context_length,
    obj.max_context_length,
    obj.context_window,
    obj.default_generation_settings?.n_ctx,
  ];
  for (const cand of direct) {
    const valid = sanitizeContextWindow(cand);
    if (valid) return valid;
  }
  // Ollama's own setting for this model, as text.
  const set = typeof obj.parameters === 'string' ? sanitizeContextWindow(/^\s*num_ctx\s+(\d+)/m.exec(obj.parameters)?.[1]) : null;
  return set || null;
}

/** What the model was trained for. A server often loads less, so this is only for when nothing tells the loaded size. */
function extractTrainedWindow(obj) {
  if (!obj || typeof obj !== 'object') return null;
  const trained = sanitizeContextWindow(obj.meta?.n_ctx_train) || sanitizeContextWindow(obj.details?.context_length);
  if (trained) return trained;
  if (obj.model_info && typeof obj.model_info === 'object') {
    for (const [k, v] of Object.entries(obj.model_info)) {
      if (k.endsWith('.context_length') || k === 'context_length') {
        const valid = sanitizeContextWindow(v);
        if (valid) return valid;
      }
    }
  }
  return null;
}

const GGUF_QUANT_RE = /(?:^|[-_.])((?:UD-)?(?:I?Q[1-8]_[0-9A-Z_]{1,6}|BF16|F16|F32|FP16|FP8|MXFP4|TQ[12]_[0-9]))(?=(?:[-_.]|\.gguf$|$))/i;

export function extractQuantFromFilename(fileName) {
  const base = String(fileName || '').split('/').pop() || '';
  const m = base.match(GGUF_QUANT_RE);
  return m ? m[1].toUpperCase() : null;
}

export function normalizeHuggingFaceRef(raw, opts = {}) {
  const s = String(raw || '').trim();
  if (!s || s.length > 320 || /[\x00-\x1f\x7f\s]/.test(s)) {
    throw fault('Enter a valid HuggingFace repo or link (e.g. https://huggingface.co/unsloth/Qwen3-Coder-30B-A3B-GGUF or hf.co/org/repo:Q4_K_M).');
  }
  let cleaned = s
    .replace(/^https?:\/\/(?:www\.)?(?:huggingface\.co|hf\.co)\//i, '')
    .replace(/^hf\.co\//i, '')
    .replace(/^models\//i, '')
    .replace(/[?#].*$/, '')
    .replace(/^\/+|\/+$/g, '');
  // Extract exact revision and relative file path when a direct /blob/<rev>/<path> or /resolve/<rev>/<path> or /tree/<rev> URL was pasted
  let pastedFilePath = null;
  let pastedRevision = null;
  let inferredQuant = null;
  const fileMatch = cleaned.match(/^([^/]+\/[^/]+)\/(?:blob|resolve)\/([^/]+)\/(.+\.gguf)$/i);
  if (fileMatch) {
    pastedRevision = fileMatch[2] || null;
    pastedFilePath = fileMatch[3].replace(/^\/+|\/+$/g, '') || null;
    inferredQuant = extractQuantFromFilename(pastedFilePath);
  } else {
    const treeMatch = cleaned.match(/^([^/]+\/[^/]+)\/tree\/([^/]+)(?:\/.*)?$/i);
    if (treeMatch && treeMatch[2]) {
      pastedRevision = treeMatch[2];
    }
  }
  // Strip /tree/... or /blob/... or /resolve/... suffixes if a browser URL was pasted
  cleaned = cleaned.replace(/\/(?:tree|blob|resolve|discussions|commits|community)(?:\/.*)?$/i, '');
  const parts = cleaned.split(':');
  if (parts.length > 2) {
    throw fault('HuggingFace model must be in "org/repo" or "hf.co/org/repo[:quant]" format.');
  }
  const [repoPart, explicitQuant] = parts;
  const optFilePath = typeof opts.filePath === 'string' && opts.filePath.trim() ? opts.filePath.trim().replace(/^\/+|\/+$/g, '') : null;
  const optRevision = typeof opts.revision === 'string' && opts.revision.trim() ? opts.revision.trim() : null;
  const filePath = optFilePath || pastedFilePath || null;
  if (filePath) {
    if (filePath.length > 260 || /[\x00-\x1f\x7f\s]/.test(filePath) || filePath.includes('..') || filePath.startsWith('-') || !/\.gguf$/i.test(filePath)) {
      throw fault('Invalid HuggingFace GGUF file path.');
    }
  }
  const rawRev = optRevision || pastedRevision || null;
  const revision = rawRev && rawRev !== 'main' ? rawRev : null;
  if (revision && (revision.length > 120 || /[\x00-\x1f\x7f\s]/.test(revision) || revision.includes('..') || !/^[a-zA-Z0-9._-]+$/.test(revision))) {
    throw fault('Invalid HuggingFace revision identifier.');
  }
  const fileName = filePath ? filePath.split('/').pop() || null : null;
  if (!inferredQuant && filePath) inferredQuant = extractQuantFromFilename(filePath);
  const quantPart = explicitQuant !== undefined ? explicitQuant : (inferredQuant || undefined);
  if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]*\/[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(repoPart || '')) {
    throw fault('HuggingFace model must be in "org/repo" or "hf.co/org/repo[:quant]" format.');
  }
  if (quantPart !== undefined && !/^[a-zA-Z0-9._-]{1,48}$/.test(quantPart)) {
    throw fault('Quantization tag must contain only letters, digits, dots, hyphens, or underscores.');
  }
  const ollamaTag = quantPart ? `hf.co/${repoPart}:${quantPart}` : `hf.co/${repoPart}`;
  if (ollamaTag.length > 200) {
    throw fault('HuggingFace model identifier exceeds maximum length (200 characters).');
  }
  const llamaCmd = filePath
    ? `llama-server -hf ${repoPart} --hf-file ${filePath} --port 8080 --jinja`
    : `llama-server -hf ${quantPart ? `${repoPart}:${quantPart}` : repoPart} --port 8080 --jinja`;
  return {
    repo: repoPart,
    revision,
    quant: quantPart || null,
    filePath,
    fileName,
    url: revision ? `https://huggingface.co/${repoPart}/tree/${revision}` : `https://huggingface.co/${repoPart}`,
    ollamaTag,
    recipes: {
      ollama: `ollama pull ${ollamaTag}`,
      llamacpp: llamaCmd,
      vllm: `vllm serve ${repoPart}${revision ? ` --revision ${revision}` : ''} --port 8000 --enable-auto-tool-choice`,
      mlx: `mlx_lm.server --model ${repoPart} --port 8081`,
      'mlx-vlm': `mlx_vlm.server --model ${repoPart} --port 8083`,
      tgi: `text-generation-launcher --model-id ${repoPart}${revision ? ` --revision ${revision}` : ''} --port 8082`
    }
  };
}

export function extractRecommendedParameters({ generationConfig = null, readme = '' } = {}) {
  const raw = {};
  if (generationConfig && typeof generationConfig === 'object' && !Array.isArray(generationConfig)) {
    const mapKeys = [
      ['temperature', 'temperature'],
      ['top_p', 'top_p'],
      ['top_k', 'top_k'],
      ['min_p', 'min_p'],
      ['presence_penalty', 'presence_penalty'],
      ['frequency_penalty', 'frequency_penalty'],
      ['repetition_penalty', 'repetition_penalty'],
    ];
    for (const [srcKey, dstKey] of mapKeys) {
      if (typeof generationConfig[srcKey] === 'number' && Number.isFinite(generationConfig[srcKey])) {
        raw[dstKey] = generationConfig[srcKey];
      }
    }
  }
  // Fallback: parse explicit recommended sampling values from HuggingFace README model cards (e.g. Qwen3 / Unsloth)
  if (typeof readme === 'string' && readme.trim() && Object.keys(raw).length === 0) {
    const text = readme.slice(0, MAX_HF_CONFIG_BYTES);
    const patterns = [
      ['temperature', /(?:^|[\s|`*,-])(?:temperature|temp)\s*(?:=|:)\s*([0-2](?:\.\d+)?)\b/im],
      ['top_p', /(?:^|[\s|`*,-])top[_-]?p\s*(?:=|:)\s*(0(?:\.\d+)?|1(?:\.0+)?)\b/im],
      ['top_k', /(?:^|[\s|`*,-])top[_-]?k\s*(?:=|:)\s*(\d{1,3})\b/im],
      ['min_p', /(?:^|[\s|`*,-])min[_-]?p\s*(?:=|:)\s*(0(?:\.\d+)?|1(?:\.0+)?)\b/im],
      ['presence_penalty', /(?:^|[\s|`*,-])presence[_-]?penalty\s*(?:=|:)\s*(-?[0-2](?:\.\d+)?)\b/im],
      ['frequency_penalty', /(?:^|[\s|`*,-])frequency[_-]?penalty\s*(?:=|:)\s*(-?[0-2](?:\.\d+)?)\b/im],
      ['repetition_penalty', /(?:^|[\s|`*,-])(?:repetition|repeat)[_-]?penalty\s*(?:=|:)\s*([01](?:\.\d+)?|2(?:\.0+)?)\b/im],
    ];
    for (const [key, re] of patterns) {
      const m = text.match(re);
      if (m) {
        const n = Number(m[1]);
        if (Number.isFinite(n)) raw[key] = n;
      }
    }
  }
  return sanitizeDefaultParameters(raw);
}

function clampLabel(text, max = 120) {
  const s = String(text || '').trim();
  return s.length <= max ? s : `${s.slice(0, max - 1)}…`;
}

function normalizeLocalInput(body = {}) {
  const rawBaseUrl = body.baseUrl === undefined || body.baseUrl === '' ? 'http://127.0.0.1:11434/v1' : body.baseUrl;
  const { parsed: parsedUrl, href: parsedHref } = parseStrictEndpointUrl(rawBaseUrl, { requireHttpsForRemote: true, label: 'baseUrl' });
  let baseUrlStr = stripKnownApiSuffix(parsedHref) || parsedHref;
  const model = typeof body.model === 'string' ? body.model.trim() : '';
  if (!model || model.length > 200 || /[\x00-\x1f\x7f]/.test(model)) {
    throw fault('Provide a valid non-empty model name.');
  }
  const stack = (typeof body.stack === 'string' && PRESET_BY_ID.has(body.stack)) ? body.stack : inferStackFromUrl(baseUrlStr);
  // Known OpenAI-compatible local stacks serve /v1/chat/completions; if user supplied root origin (e.g. localhost:11434), append /v1.
  if (PRESET_BY_ID.has(stack) && (!parsedUrl.pathname || parsedUrl.pathname === '/' || /^\/api\/(?:tags|chat|generate|show|ps|pull|version)\/?$/i.test(parsedUrl.pathname)) && !/\/v1$/i.test(baseUrlStr)) {
    baseUrlStr = `${baseUrlStr.replace(/\/+$/, '')}/v1`;
  }
  const stackName = PRESET_BY_ID.get(stack)?.name || 'Local';
  let label = body.label;
  if (label !== undefined && label !== null && label !== '') {
    if (typeof label !== 'string' || label.trim().length > 120 || /[\x00-\x1f\x7f]/.test(label)) {
      throw fault('Label must be a short string without control characters.');
    }
    label = label.trim();
  } else {
    label = clampLabel(`${model} · ${stackName}`, 120);
  }
  const tier = body.tier === undefined || body.tier === '' ? 'local' : body.tier;
  if (typeof tier !== 'string' || !['local', 'standard', 'frontier'].includes(tier)) {
    throw fault('Tier must be local, standard, or frontier.');
  }
  let apiKey = null;
  if (body.apiKey !== undefined && body.apiKey !== null && body.apiKey !== '') {
    if (typeof body.apiKey !== 'string' || body.apiKey.length > 512 || /[\x00-\x1f\x7f]/.test(body.apiKey)) {
      throw fault('Optional local API key must be a valid single-line token.');
    }
    apiKey = body.apiKey.trim() || null;
  }
  const outputLimit = (value, fallback) => {
    if (value === undefined) return fallback;
    const numeric = Number(value);
    if (!Number.isInteger(numeric) || numeric < 512 || numeric > 65536) throw fault('Local output limits must be integers from 512 to 65536.');
    return numeric;
  };
  const maxOutputTokensCeiling = outputLimit(body.maxOutputTokensCeiling, 65536);
  const maxOutputTokens = outputLimit(body.maxOutputTokens, Math.min(8192, maxOutputTokensCeiling));
  if (maxOutputTokens > maxOutputTokensCeiling) throw fault('Initial output tokens cannot exceed the configured ceiling.');
  const contextWindow = sanitizeContextWindow(body.contextWindow ?? body.context_length ?? body.n_ctx ?? body.max_model_len);
  const recommendedParameters = sanitizeDefaultParameters(body.recommendedParameters || body.defaultParameters);
  const slug = model.toLowerCase().replace(/[^a-z0-9._-]+/g, '-').replace(/-+/g, '-').replace(/^-|-$/g, '') || 'model';
  const id = `local:${slug}`;
  return {
    id,
    model,
    baseUrl: baseUrlStr,
    label,
    tier,
    stack,
    maxOutputTokens,
    maxOutputTokensCeiling,
    ...(contextWindow ? { contextWindow } : {}),
    ...(recommendedParameters ? { recommendedParameters } : {}),
    apiKey,
    remoteInference: body.remoteInference === true,
    createdAt: new Date().toISOString()
  };
}

function publicEntry(entry) {
  return {
    id: entry.id,
    model: entry.model,
    baseUrl: entry.baseUrl,
    label: entry.label,
    tier: entry.tier,
    stack: entry.stack || inferStackFromUrl(entry.baseUrl),
    maxOutputTokens: entry.maxOutputTokens || 8192,
    maxOutputTokensCeiling: entry.maxOutputTokensCeiling || 65536,
    ...(entry.contextWindow ? { contextWindow: entry.contextWindow } : {}),
    ...(entry.recommendedParameters ? { recommendedParameters: entry.recommendedParameters } : {}),
    hasApiKey: Boolean(entry.apiKey),
    credentialStorage: entry.credentialStorage || 'none',
    reconnectRequired: Boolean(entry.requiresApiKey && !entry.apiKey),
    remoteInference: entry.remoteInference === true || (entry.stack === 'ollama' && /(?:^|[-:])cloud$/i.test(entry.model)),
    networkClass: isLoopbackUrl(entry.baseUrl) ? 'loopback' : isPrivateLanUrl(entry.baseUrl) ? 'lan' : 'remote',
    createdAt: entry.createdAt || null
  };
}

async function readCappedJson(response, maxBytes = MAX_PROBE_RESPONSE_BYTES) {
  if (response.body && typeof response.body.getReader === 'function') {
    const reader = response.body.getReader();
    const chunks = [];
    let total = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        const buf = Buffer.isBuffer(value) ? value : Buffer.from(value);
        total += buf.byteLength;
        if (total > maxBytes) {
          await reader.cancel().catch(() => {});
          return null;
        }
        chunks.push(buf);
      }
      return JSON.parse(Buffer.concat(chunks, total).toString('utf8'));
    } catch {
      return null;
    }
  }
  // Fallback for test doubles implementing response.json() without ReadableStream body
  try {
    return await response.json();
  } catch {
    return null;
  }
}

async function fetchSameOriginOnce(url, init, fetchImpl) {
  let response = await fetchImpl(url, { ...init, redirect: 'manual' });
  if (response && response.status >= 300 && response.status < 400) {
    const loc = response.headers?.get?.('location');
    if (loc) {
      const origin = new URL(url).origin;
      const nextUrl = new URL(loc, url);
      if (nextUrl.origin === origin) {
        response = await fetchImpl(nextUrl.href, { ...init, redirect: 'error' });
      }
    }
  }
  return response;
}

function parseModelsFromJson(json, { id, name, baseUrl, probeKind }) {
  const models = [];
  if (!json || typeof json !== 'object') return models;
  if (Array.isArray(json)) {
    for (const m of json) {
      const modelName = String(typeof m === 'string' ? m : (m?.id || m?.name || m?.model || '')).trim();
      if (!modelName) continue;
      models.push({ stack: id, stackName: name, baseUrl, model: modelName, sizeBytes: null, family: m?.owned_by || null, parameterSize: null, quantization: null });
    }
    // Prioritize actively loaded models (e.g. mlx_vlm/LM Studio `loaded: true`) over cold HF cache entries
  models.sort((a, b) => Number(Boolean(b.loaded)) - Number(Boolean(a.loaded)));
  return models;
  }
  if (probeKind === 'ollama' && Array.isArray(json.models)) {
    for (const m of json.models) {
      const modelName = String(m?.name || m?.model || '').trim();
      if (!modelName) continue;
      models.push({
        stack: id,
        stackName: name,
        baseUrl,
        model: modelName,
        sizeBytes: Number.isFinite(Number(m.size)) ? Number(m.size) : null,
        family: m.details?.family || null,
        parameterSize: m.details?.parameter_size || null,
        quantization: m.details?.quantization_level || null,
      });
    }
  } else if (Array.isArray(json.data)) {
    const rootCtx = extractContextWindow(json);
    for (const m of json.data) {
      const modelName = String(m?.id || m?.name || m?.model || '').trim();
      if (!modelName) continue;
      const ctxWin = extractContextWindow(m) || rootCtx;
      models.push({
        stack: id,
        stackName: name,
        baseUrl,
        model: modelName,
        sizeBytes: Number.isFinite(Number(m.size)) ? Number(m.size) : null,
        family: m.owned_by || null,
        parameterSize: null,
        quantization: null,
        ...(m?.loaded === true ? { loaded: true } : {}),
        ...(ctxWin ? { contextWindow: ctxWin } : {}),
      });
    }
  } else if (Array.isArray(json.models)) {
    const rootCtx = extractContextWindow(json);
    for (const m of json.models) {
      const modelName = String(typeof m === 'string' ? m : (m?.id || m?.name || m?.model || '')).trim();
      if (!modelName) continue;
      const ctxWin = (typeof m === 'object' ? extractContextWindow(m) : null) || rootCtx;
      models.push({
        stack: id,
        stackName: name,
        baseUrl,
        model: modelName,
        sizeBytes: Number.isFinite(Number(m?.size)) ? Number(m.size) : null,
        family: m?.details?.family || m?.owned_by || null,
        parameterSize: m?.details?.parameter_size || null,
        quantization: m?.details?.quantization_level || null,
        ...(m?.loaded === true ? { loaded: true } : {}),
        ...(ctxWin ? { contextWindow: ctxWin } : {}),
      });
    }
  } else if (typeof json.model_alias === 'string' && json.model_alias.trim()) {
    // llama.cpp /props fallback
    const ctxWin = extractContextWindow(json);
    models.push({ stack: id, stackName: name, baseUrl, model: json.model_alias.trim(), sizeBytes: null, family: 'llamacpp', parameterSize: null, quantization: null, ...(ctxWin ? { contextWindow: ctxWin } : {}) });
  } else if (typeof json.default_generation_settings?.model === 'string' && json.default_generation_settings.model.trim()) {
    const rawPath = json.default_generation_settings.model.trim();
    const alias = rawPath.split(/[\\/]/).pop() || rawPath;
    const ctxWin = extractContextWindow(json);
    models.push({ stack: id, stackName: name, baseUrl, model: alias, sizeBytes: null, family: 'llamacpp', parameterSize: null, quantization: null, ...(ctxWin ? { contextWindow: ctxWin } : {}) });
  }
  // Prioritize actively loaded models (e.g. mlx_vlm/LM Studio `loaded: true`) over cold HF cache entries
  models.sort((a, b) => Number(Boolean(b.loaded)) - Number(Boolean(a.loaded)));
  return models;
}

function buildProbeCandidates({ baseUrl, probeUrl, probeKind, tryAlternatives = false }) {
  const cleanBase = String(baseUrl || '').replace(/\/+$/, '');
  const origin = cleanBase.replace(/\/v1$/i, '');
  const list = [];
  const push = (url, kind, resolvedBaseUrl) => {
    if (!url || list.some(c => c.url === url)) return;
    list.push({ url, kind, resolvedBaseUrl });
  };
  if (probeUrl) push(probeUrl, probeKind, cleanBase);
  if (tryAlternatives) {
    if (probeKind === 'ollama') {
      push(`${origin}/api/tags`, 'ollama', `${origin}/v1`);
      push(`${origin}/v1/models`, 'openai', `${origin}/v1`);
    } else {
      push(`${cleanBase.endsWith('/v1') ? cleanBase : `${cleanBase}/v1`}/models`, 'openai', cleanBase.endsWith('/v1') ? cleanBase : `${cleanBase}/v1`);
      push(`${origin}/api/tags`, 'ollama', `${origin}/v1`);
      push(`${origin}/models`, 'openai', origin);
      push(`${origin}/props`, 'llamacpp', `${origin}/v1`);
    }
  }
  return list;
}

function loopbackAlternateHostUrls(urlStr) {
  const alts = [];
  try {
    const u = new URL(urlStr);
    const candidates = u.hostname === '127.0.0.1'
      ? ['[::1]']
      : (u.hostname === '[::1]' || u.hostname === '::1')
        ? ['127.0.0.1']
        : u.hostname === 'localhost'
          ? ['127.0.0.1', '[::1]']
          : [];
    for (const host of candidates) {
      const copy = new URL(urlStr);
      copy.hostname = host;
      const href = copy.href.replace(/\/$/, '');
      if (href !== urlStr.replace(/\/$/, '')) alts.push(href);
    }
  } catch {}
  return alts;
}

function isRecognizedModelListJson(json, probeKind) {
  if (!json || typeof json !== 'object') return false;
  if (Array.isArray(json)) return true;
  if (Array.isArray(json.data)) return true;
  if (Array.isArray(json.models)) return true;
  if (probeKind === 'llamacpp' && (typeof json.model_alias === 'string' || (json.default_generation_settings && typeof json.default_generation_settings === 'object'))) {
    return true;
  }
  return false;
}

async function probeEndpoint({ id, name, baseUrl, probeUrl, probeKind = 'openai', apiKey = null, timeoutMs = DEFAULT_DISCOVER_TIMEOUT_MS, fetchImpl = fetch, tryAlternatives = false, isCustom = false }) {
  const attemptHost = async (hostBaseUrl, hostProbeUrl) => {
    const candidates = buildProbeCandidates({ baseUrl: hostBaseUrl, probeUrl: hostProbeUrl, probeKind, tryAlternatives });
    let lastReachable = null;
    let sawAuthError = null;
    let sawAnyHttp = false;
    for (const cand of candidates) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      try {
        const headers = { accept: 'application/json' };
        if (apiKey) headers.authorization = `Bearer ${apiKey}`;
        const response = await fetchSameOriginOnce(cand.url, { method: 'GET', headers, signal: controller.signal }, fetchImpl);
        if (!response) continue;
        sawAnyHttp = true;
        if (response.status === 401 || response.status === 403) {
          sawAuthError = { id, name, baseUrl: cand.resolvedBaseUrl, reachable: true, authRequired: true, status: response.status, models: [], error: 'Authentication required (add a Bearer API key).' };
          continue;
        }
        if (!response.ok) continue;
        const json = await readCappedJson(response, MAX_PROBE_RESPONSE_BYTES);
        if (!isRecognizedModelListJson(json, cand.kind)) {
          // Ignore HTML pages or unrelated JSON so fallback paths cannot mask a 401/403 auth error
          continue;
        }
        const models = parseModelsFromJson(json, { id, name, baseUrl: cand.resolvedBaseUrl, probeKind: cand.kind });
        if (models.length > 0) {
          return { id, name, baseUrl: cand.resolvedBaseUrl, reachable: true, authRequired: false, status: response.status, models, isCustom };
        }
        if (!lastReachable) {
          lastReachable = { id, name, baseUrl: cand.resolvedBaseUrl, reachable: true, authRequired: false, status: response.status, models: [], hint: 'Server is online, but no model is loaded yet.', isCustom };
        }
      } catch {
        // Network error / ECONNREFUSED / timeout — if first candidate refused, bail out of this host immediately
        if (!sawAnyHttp && cand === candidates[0]) return null;
      } finally {
        clearTimeout(timer);
      }
    }
    if (lastReachable) return lastReachable;
    if (sawAuthError) return { ...sawAuthError, isCustom };
    return sawAnyHttp ? { id, name, baseUrl: hostBaseUrl, reachable: false, authRequired: false, models: [], isCustom } : null;
  };

  const primary = await attemptHost(baseUrl, probeUrl);
  if (primary) return primary;

  // IPv4 <-> IPv6 loopback fallback (e.g. macOS server bound only to ::1 or 127.0.0.1)
  const altBases = loopbackAlternateHostUrls(baseUrl);
  const altProbes = probeUrl ? loopbackAlternateHostUrls(probeUrl) : [];
  for (let i = 0; i < altBases.length; i++) {
    const fallback = await attemptHost(altBases[i], altProbes[i] || null);
    if (fallback) return fallback;
  }

  return { id, name, baseUrl, reachable: false, authRequired: false, models: [], isCustom };
}

async function readSavedFileSafe(filename) {
  let handle;
  try {
    const flags = fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW || 0);
    handle = await fs.open(filename, flags);
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size > MAX_SAVED_FILE_BYTES) return null;
    const raw = await handle.readFile({ encoding: 'utf8' });
    return JSON.parse(raw);
  } catch {
    return null;
  } finally {
    await handle?.close().catch(() => {});
  }
}

export async function createLocalProviderManager({ dataDir, providers, keychain, fetchImpl = fetch } = {}) {
  const filename = dataDir ? path.join(dataDir, 'local-providers.json') : null;
  const entries = new Map();
  let saveQueue = Promise.resolve();
  let mutationQueue = Promise.resolve();
  const serialize = operation => {
    const result = mutationQueue.then(operation, operation);
    mutationQueue = result.catch(() => {});
    return result;
  };
  const credentialRef = entry => 'local_' + createHash('sha256').update(entry.baseUrl + '\0' + entry.model).digest('hex').slice(0, 32);
  const credentialRecord = entry => ({ key: entry.apiKey, baseUrl: entry.baseUrl, model: entry.model });
  const verifiedRecord = (entry, record) => record?.baseUrl === entry.baseUrl && record?.model === entry.model
    && typeof record.key === 'string' && record.key.length > 0 && record.key.length <= 512 && !/[\x00-\x1f\x7f]/.test(record.key);
  const persistCredential = async entry => {
    const ref = credentialRef(entry);
    await keychain.write(ref, credentialRecord(entry));
    const verified = await keychain.read(ref);
    if (!verifiedRecord(entry, verified) || verified.key !== entry.apiKey) throw fault('Credential store could not verify the local API key. Reconnect after unlocking your credential store.', 503);
    entry.credentialRef = ref;
    entry.credentialStorage = 'keychain';
  };
  const savedEntry = entry => {
    const { apiKey, credentialStorage, ...metadata } = entry;
    // Preserve an existing legacy key until verified migration. Never write a
    // new plaintext key: without an OS store, newly supplied keys are session-only.
    return { ...metadata, ...(credentialStorage === 'legacy-file' && apiKey ? { apiKey } : {}), requiresApiKey: Boolean(entry.requiresApiKey || apiKey) };
  };

  const buildProvider = (entry) => {
    const provider = new HttpProvider({
      id: entry.id,
      label: entry.label,
      protocol: 'openai-chat',
      baseUrl: entry.baseUrl,
      model: entry.model,
      inferenceStack: entry.stack,
      remoteInference: entry.remoteInference,
      ...(entry.apiKey ? { credential: entry.apiKey } : { apiKeyEnv: undefined }),
      tier: entry.tier || 'local',
      allowPrivateHttp: true,
      timeoutMs: 900000,
      maxOutputTokens: entry.maxOutputTokens,
      maxOutputTokensCeiling: entry.maxOutputTokensCeiling,
      ...(entry.contextWindow ? { contextWindow: entry.contextWindow } : {}),
      ...(entry.recommendedParameters ? { defaultParameters: entry.recommendedParameters } : {}),
    });
    provider.effortHints = localEffortHints(provider);
    return provider;
  };

  const save = (snapshot = entries) => {
    if (!filename) return Promise.resolve();
    const run = async () => {
      await fs.mkdir(path.dirname(filename), { recursive: true, mode: 0o700 });
      const tmp = `${filename}.${randomUUID()}.tmp`;
      const payload = { version: 2, providers: [...snapshot.values()].map(savedEntry) };
      try {
        await fs.writeFile(tmp, JSON.stringify(payload, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
        await fs.rename(tmp, filename);
      } finally {
        await fs.rm(tmp, { force: true }).catch(() => {});
      }
    };
    const next = saveQueue.then(run, run);
    saveQueue = next.catch(() => {});
    return next;
  };

  // Restore credentials only from their bound endpoint/model record. A missing
  // session key leaves the saved connection visible but unavailable for routing.
  if (filename) {
    const raw = await readSavedFileSafe(filename);
    const saved = Array.isArray(raw?.providers) ? raw.providers : [];
    const migratedEntries = [];
    for (const item of saved.slice(0, MAX_LOCAL_MODELS)) {
      try {
        const entry = normalizeLocalInput(item);
        if (item.createdAt) entry.createdAt = item.createdAt;
        entry.requiresApiKey = Boolean(item.requiresApiKey || entry.apiKey || item.credentialRef);
        entry.credentialStorage = entry.apiKey ? 'legacy-file' : entry.requiresApiKey ? 'unavailable' : 'none';
        if (entry.apiKey && keychain) {
          try { await persistCredential(entry); migratedEntries.push(entry); } catch { /* Keep the legacy record recoverable. */ }
        } else if (item.credentialRef === credentialRef(entry)) {
          entry.credentialRef = item.credentialRef;
          if (keychain) {
            try {
              const record = await keychain.read(entry.credentialRef);
              if (verifiedRecord(entry, record)) { entry.apiKey = record.key; entry.credentialStorage = 'keychain'; }
            } catch { /* A locked/revoked store requires reconnecting, never an unauthenticated fallback. */ }
          }
        }
        entries.set(entry.id, entry);
        if (!providers.has(entry.id) && (!entry.requiresApiKey || entry.apiKey)) providers.set(entry.id, buildProvider(entry));
      } catch {}
    }
    if (migratedEntries.length) {
      try { await save(); }
      catch {
        // On-disk plaintext was not removed; do not claim migration completed.
        for (const entry of migratedEntries) entry.credentialStorage = 'legacy-file';
      }
    }
  }

  return {
    presets: LOCAL_STACK_PRESETS,

    secrets() {
      return [...entries.values()].map(e => e.apiKey).filter(Boolean);
    },

    list() {
      return {
        presets: LOCAL_STACK_PRESETS,
        registered: [...entries.values()].map(entry => ({
          ...publicEntry(entry), effortHints: providers.get(entry.id)?.effortHints,
        })),
      };
    },

    // Explicit opt-in only. Never forward a conversation, execute a tool, or
    // trust a URL, model, or credential supplied by the test request.
    async check(id, allowed) {
      const entry = entries.get(id);
      if (!entry || !isLoopbackUrl(entry.baseUrl) || publicEntry(entry).remoteInference) {
        throw fault('Select a saved on-device model.', 400);
      }
      if (!allowed(id)) throw fault('Reconnect the model or check your routing settings.', 403);
      const signal = AbortSignal.timeout(45000);
      const pingToolDefs = [{
        name: 'ping',
        description: 'Return a test value.',
        parameters: { type: 'object', properties: { value: { type: 'string', enum: ['OK'] } }, required: ['value'] },
      }];
      const probe = async mode => {
        if (entry !== entries.get(id) || !allowed(id)) return { error: 'Connection changed. Refresh and try again.' };
        const messages = mode === 'text'
          ? [
            { role: 'system', content: buildPlainTextToolInstruction(pingToolDefs) },
            { role: 'user', content: 'Call the ping tool once with value OK.' },
          ]
          : [{ role: 'user', content: mode === 'native' ? 'Call the ping tool once with value OK.' : 'Reply with just OK.' }];
        const body = { model: entry.model, stream: false, max_tokens: 512, temperature: 0, messages };
        if (mode === 'native') body.tools = [{ type: 'function', function: pingToolDefs[0] }];
        try {
          const res = await fetchImpl(entry.baseUrl.replace(/\/+$/, '') + '/chat/completions', {
            method: 'POST', redirect: 'error', signal, body: JSON.stringify(body),
            headers: { 'content-type': 'application/json', ...(entry.apiKey ? { authorization: 'Bearer ' + entry.apiKey } : {}) },
          });
          if (!res.ok) {
            const errText = res.status === 400 ? await res.text().catch(() => '') : (await res.body?.cancel?.().catch(() => {}), '');
            if (res.status === 401 || res.status === 403) return { error: 'Authentication failed. Reconnect the key.' };
            return { status: res.status, rawError: errText, error: `Server returned HTTP ${res.status}. Check the model and server settings.` };
          }
          const json = await readCappedJson(res, 64 * 1024);
          const choice = json?.choices?.[0];
          if (entry !== entries.get(id) || !allowed(id)) return { error: 'Connection changed. Refresh and try again.' };
          if (choice?.finish_reason === 'length') return { error: 'Reply reached the test token limit. Try lower reasoning.' };
          return { message: choice?.message };
        } catch {
          return { error: signal.aborted ? 'Timed out. Load the model and retry.' : 'Cannot reach the server. Check its address and retry.' };
        }
      };
      const chat = await probe('chat');
      if (chat.error || !/^ok[.!]?$/i.test(String(chat.message?.content || '').trim())) {
        return { chat: false, tools: null, detail: chat.error || 'Expected a short OK reply. Check the chat template.' };
      }
      const verifyMessage = (msg) => {
        const calls = msg?.tool_calls;
        const fn = calls?.[0]?.function;
        if (Array.isArray(calls) && calls.length === 1 && fn?.name === 'ping') {
          try {
            const args = typeof fn.arguments === 'string' ? JSON.parse(fn.arguments) : fn.arguments;
            if (args?.value === 'OK' && Object.keys(args).length === 1) return { ok: true, rescued: false };
          } catch {}
        }
        const rescued = extractTextToolCalls(String(msg?.content || ''), null, pingToolDefs);
        if (rescued.length === 1 && rescued[0].name === 'ping' && rescued[0].args?.value === 'OK' && Object.keys(rescued[0].args || {}).length === 1) {
          return { ok: true, rescued: true };
        }
        return { ok: false, rescued: false };
      };
      let tool = await probe('native');
      let checkResult = verifyMessage(tool.message);
      if (!checkResult.ok && tool.status === 400 && /(?:does not support tools|not support tool|tools? (?:are |is )?not supported|function calling is not supported)/i.test(tool.rawError || '')) {
        tool = await probe('text');
        checkResult = verifyMessage(tool.message);
      }
      return {
        chat: true,
        tools: checkResult.ok,
        detail: checkResult.ok ? (checkResult.rescued ? 'Verified via text tool-call rescue.' : '') : (tool.error || 'Check tool calling and the chat template.'),
      };
    },

    register(input, engineAlive) { return serialize(async () => {
      const entry = normalizeLocalInput(input);
      // The id comes from the model name alone, so the same model on a second server would replace the first.
      const taken = entries.get(entry.id);
      // The app's own engine starts on a new port each time and keeps its entry.
      const ownEngine = typeof engineAlive === 'function' && taken?.model === entry.model && taken.stack === 'llamacpp' && isLoopbackUrl(taken.baseUrl);
      if (taken && !ownEngine && !sameServedModel(taken, entry)) {
        entry.id = [...entries.values()].find(other => sameServedModel(other, entry))?.id || servedId(entry);
      }
      // Only carry over existing saved apiKey when updating the EXACT SAME baseUrl (prevents cross-origin token leak!)
      const existing = entries.get(entry.id);
      if (existing?.baseUrl === entry.baseUrl) {
        if (input.maxOutputTokens === undefined) entry.maxOutputTokens = existing.maxOutputTokens;
        if (input.maxOutputTokensCeiling === undefined) entry.maxOutputTokensCeiling = existing.maxOutputTokensCeiling;
        if (entry.maxOutputTokens > entry.maxOutputTokensCeiling) {
          if (input.maxOutputTokens !== undefined) throw fault('Initial output tokens cannot exceed the configured ceiling.');
          entry.maxOutputTokens = entry.maxOutputTokensCeiling;
        }
      }
      if (!entry.apiKey && input.keepExistingApiKey !== false && existing?.apiKey && existing.baseUrl === entry.baseUrl && input.apiKey === undefined) {
        entry.apiKey = existing.apiKey;
      }
      if (!entry.recommendedParameters && input.recommendedParameters === undefined && input.defaultParameters === undefined && existing?.baseUrl === entry.baseUrl && existing.recommendedParameters) entry.recommendedParameters = existing.recommendedParameters;
      if (existing?.baseUrl === entry.baseUrl && existing.remoteInference) entry.remoteInference = true;
      // Best-effort auto-detect loaded n_ctx / max_model_len / num_ctx for loopback/LAN servers when not explicitly provided
      if ((!entry.contextWindow || entry.stack === 'ollama') && (isLoopbackUrl(entry.baseUrl) || isPrivateLanUrl(entry.baseUrl))) {
        const cleanBase = entry.baseUrl.replace(/\/+$/, '');
        const origin = cleanBase.replace(/\/v1$/i, '');
        const hdrs = { accept: 'application/json', ...(entry.apiKey ? { authorization: `Bearer ${entry.apiKey}` } : {}) };
        const probeUrls = [
          ...(entry.stack === 'ollama' ? [{ url: `${origin}/api/show`, method: 'POST', body: JSON.stringify({ name: entry.model }) }, { url: `${origin}/api/ps`, method: 'GET' }] : []),
          ...(!entry.contextWindow ? [{ url: `${cleanBase}/models`, method: 'GET' }, { url: `${origin}/props`, method: 'GET' }] : []),
        ];
        let trained = null;
        for (const p of probeUrls) {
          const ac = new AbortController();
          const t = setTimeout(() => ac.abort(), 1200);
          try {
            const r = await fetchSameOriginOnce(p.url, {
              method: p.method,
              headers: p.body ? { ...hdrs, 'content-type': 'application/json' } : hdrs,
              ...(p.body ? { body: p.body } : {}),
              signal: ac.signal,
            }, fetchImpl);
            if (!r?.ok) continue;
            const j = await readCappedJson(r, MAX_PROBE_RESPONSE_BYTES);
            if (!j) continue;
            const list = Array.isArray(j.data) ? j.data : (Array.isArray(j.models) ? j.models : []);
            const matched = list.find(m => String(m?.id || m?.name || m?.model || '').trim() === entry.model);
            if (j.remote_model || j.remote_host || matched?.remote_model || matched?.remote_host) entry.remoteInference = true;
            const detected = extractContextWindow(matched) || extractContextWindow(j);
            if (detected && !entry.contextWindow) entry.contextWindow = detected;
            trained ||= extractTrainedWindow(matched) || extractTrainedWindow(j);
            if (entry.contextWindow) break;
          } catch {} finally { clearTimeout(t); }
        }
        if (!entry.contextWindow && trained) entry.contextWindow = trained;
      }
      // The server says nothing now: keep what was known.
      if (!entry.contextWindow && existing?.contextWindow && existing.baseUrl === entry.baseUrl) entry.contextWindow = existing.contextWindow;
      if (!entries.has(entry.id) && entries.size >= MAX_LOCAL_MODELS) {
        throw fault(`At most ${MAX_LOCAL_MODELS} local models can be saved.`);
      }
      entry.createdAt = existing?.createdAt || entry.createdAt;
      entry.requiresApiKey = Boolean(entry.apiKey || (existing?.requiresApiKey && existing.baseUrl === entry.baseUrl && input.apiKey === undefined && input.keepExistingApiKey !== false));
      entry.credentialStorage = entry.apiKey ? 'session' : entry.requiresApiKey ? 'unavailable' : 'none';
      if (!entry.apiKey && entry.requiresApiKey && existing?.credentialRef && existing.baseUrl === entry.baseUrl) entry.credentialRef = existing.credentialRef;
      // Construct before mutating durable state or closing the previous provider.
      const provider = buildProvider(entry);
      if (typeof engineAlive === 'function' && isLoopbackUrl(entry.baseUrl)) {
        provider[privateRoute] = p => p.model === entry.model && p.baseUrl === entry.baseUrl && engineAlive() ? 'managed' : null;
      }
      let previousRecord = null;
      let writtenRef = null;
      try {
        if (entry.apiKey && keychain && filename) {
          const ref = credentialRef(entry);
          previousRecord = await keychain.read(ref);
          writtenRef = ref;
          await persistCredential(entry);
        } else if (entry.apiKey && existing?.credentialStorage === 'legacy-file' && existing.apiKey === entry.apiKey && existing.baseUrl === entry.baseUrl) {
          entry.credentialStorage = 'legacy-file';
        }
        const nextEntries = new Map(entries).set(entry.id, entry);
        await save(nextEntries);
      } catch (err) {
        provider.close?.();
        if (writtenRef) {
          try { if (previousRecord) await keychain.write(writtenRef, previousRecord); else await keychain.delete?.(writtenRef); } catch {}
        }
        throw err;
      }
      const prev = providers.get(entry.id);
      entries.set(entry.id, entry);
      if (entry.requiresApiKey && !entry.apiKey) { provider.close?.(); providers.delete(entry.id); }
      else providers.set(entry.id, provider);
      if (prev && prev !== provider) prev.close?.();
      if (existing?.credentialRef && existing.credentialRef !== entry.credentialRef) await Promise.resolve(keychain?.delete?.(existing.credentialRef)).catch(() => {});
      return {
        id: entry.id,
        registered: [entry.id],
        entry: publicEntry(entry),
        provider: {
          id: provider.id,
          label: provider.label,
          kind: provider.kind,
          available: provider.available,
          tier: provider.tier,
        },
      };
    }); },

    remove(id) { return serialize(async () => {
      const key = String(id || '').trim();
      if (!key.startsWith('local:')) throw fault('Only local: providers can be removed here.');
      const existing = entries.get(key);
      if (!existing && !providers.has(key)) throw fault('Local provider not found.', 404);
      const nextEntries = new Map(entries);
      nextEntries.delete(key);
      // Remove the stored secret first; a refusal keeps the connection available
      // for retry instead of silently leaving an orphaned credential.
      if (existing?.credentialRef && keychain?.delete) await keychain.delete(existing.credentialRef);
      try { await save(nextEntries); }
      catch (err) {
        if (existing?.apiKey && existing.credentialRef && keychain) await Promise.resolve(keychain.write(existing.credentialRef, credentialRecord(existing))).catch(() => {});
        throw err;
      }
      entries.delete(key);
      providers.get(key)?.close?.();
      providers.delete(key);
      return { removed: key };
    }); },

    async discover({ customBaseUrl = '', customApiKey = '', timeoutMs = DEFAULT_DISCOVER_TIMEOUT_MS, privacy = null, onlyCustom = false } = {}) {
      const cleanKey = typeof customApiKey === 'string' && !/[\x00-\x1f\x7f]/.test(customApiKey) ? customApiKey.trim().slice(0, 512) : '';
      const targets = onlyCustom ? [] : LOCAL_STACK_PRESETS.map(p => ({
        id: p.id,
        name: p.name,
        baseUrl: p.baseUrl,
        probeUrl: p.probeUrl,
        probeKind: p.probeKind,
        apiKey: null,
        tryAlternatives: true,
        isCustom: false,
      }));
      const rawCustom = String(customBaseUrl || '').trim();
      if (rawCustom) {
        const { parsed, href: parsedCustom, loopback, lan } = parseStrictEndpointUrl(rawCustom, { requireHttpsForRemote: true, label: 'custom scan URL' });
        if (networkLocked(privacy) && !loopback && (!lan || privacy?.privateOnly)) {
          throw fault('Local-Only Airgap Mode only allows scanning loopback or private LAN servers.', 403, 'PRIVACY_LOCAL_ONLY');
        }
        const cleanCustom = stripKnownApiSuffix(parsedCustom) || parsedCustom;
        const cleanNoV1 = cleanCustom.replace(/\/v1\/?$/i, '');
        const matchedPreset = targets.find(t => {
          const tClean = t.baseUrl.replace(/\/$/, '');
          const tNoV1 = tClean.replace(/\/v1\/?$/i, '');
          return tClean === cleanCustom || tNoV1 === cleanNoV1;
        });
        if (matchedPreset) {
          if (cleanKey) matchedPreset.apiKey = cleanKey;
          matchedPreset.isCustom = true;
        } else {
          const stackId = inferStackFromUrl(cleanCustom);
          const isOllama = stackId === 'ollama';
          const baseUrl = cleanCustom.endsWith('/v1') ? cleanCustom : `${cleanNoV1}/v1`;
          const probeUrl = isOllama ? `${cleanNoV1}/api/tags` : `${baseUrl}/models`;
          targets.unshift({
            id: stackId,
            name: stackId !== 'custom' && PRESET_BY_ID.has(stackId) ? `${PRESET_BY_ID.get(stackId).name} (${parsed.host})` : `Custom (${parsed.host})`,
            baseUrl,
            probeUrl,
            probeKind: isOllama ? 'ollama' : 'openai',
            apiKey: cleanKey || null,
            tryAlternatives: true,
            isCustom: true,
          });
        }
      }

      const results = await Promise.all(targets.map(t => probeEndpoint({ ...t, timeoutMs, fetchImpl })));
      const seen = new Set();
      const discovered = [];
      for (const r of results) {
        for (const m of r.models) {
          const key = `${m.baseUrl}::${m.model}`;
          if (seen.has(key)) continue;
          seen.add(key);
          const slug = m.model.toLowerCase().replace(/[^a-z0-9._-]+/g, '-').replace(/-+/g, '-').replace(/^-|-$/g, '') || 'model';
          const saved = [...entries.values()].find(other => sameServedModel(other, m)), plain = `local:${slug}`;
          const candidateId = saved?.id || (entries.has(plain) ? servedId({ id: plain, ...m }) : plain);
          discovered.push({
            ...m,
            candidateId,
            alreadyRegistered: [...entries.values()].some(saved => sameServedModel(saved, m)) || (!entries.has(candidateId) && providers.has(candidateId)),
          });
        }
      }
      return {
        stacks: results.map(({ id, name, baseUrl, reachable, authRequired, status, error, hint, isCustom, models }) => ({
          id,
          name,
          baseUrl,
          reachable: Boolean(reachable),
          authRequired: Boolean(authRequired),
          ...(status ? { status } : {}),
          ...(error ? { error } : {}),
          ...(hint ? { hint } : {}),
          ...(isCustom ? { isCustom: true } : {}),
          modelCount: models.length,
        })),
        models: discovered,
      };
    },

    huggingfaceRecipes(rawRef, opts = {}) {
      return normalizeHuggingFaceRef(rawRef, opts);
    },

    async inspectHuggingFaceRepo(rawRef, { privacy = null, timeoutMs = DEFAULT_HF_INSPECT_TIMEOUT_MS, filePath = null, revision = null } = {}) {
      const normalized = normalizeHuggingFaceRef(rawRef, { filePath, revision });
      if (networkLocked(privacy)) {
        return {
          ...normalized,
          offline: true,
          format: /gguf/i.test(normalized.repo) || normalized.filePath ? 'gguf' : /mlx/i.test(normalized.repo) ? 'mlx' : 'unknown',
          ggufFiles: [],
          recommendedQuant: normalized.quant || 'Q4_K_M',
          sameQuantConflict: false,
        };
      }
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      try {
        const revSeg = normalized.revision ? `/revision/${encodeURIComponent(normalized.revision)}` : '';
        const apiUrl = `https://huggingface.co/api/models/${normalized.repo}${revSeg}?blobs=true`;
        const response = await fetchImpl(apiUrl, {
          method: 'GET',
          headers: { accept: 'application/json', 'user-agent': `G0DM0D3/${APP_VERSION}` },
          redirect: 'follow',
          signal: controller.signal,
        });
        if (!response.ok) {
          return {
            ...normalized,
            offline: false,
            hubStatus: response.status,
            hubError: response.status === 404 ? 'Repository or revision not found on HuggingFace Hub (or private).' : response.status === 401 || response.status === 403 ? 'Repository is gated or private on HuggingFace Hub.' : `HuggingFace Hub returned HTTP ${response.status}.`,
            format: /gguf/i.test(normalized.repo) || normalized.filePath ? 'gguf' : /mlx/i.test(normalized.repo) ? 'mlx' : 'unknown',
            ggufFiles: [],
            recommendedQuant: normalized.quant || 'Q4_K_M',
            sameQuantConflict: false,
          };
        }
        const meta = await readCappedJson(response, MAX_PROBE_RESPONSE_BYTES);
        const siblings = Array.isArray(meta?.siblings) ? meta.siblings : [];
        const ggufFiles = [];
        const seenPaths = new Set();
        const quantCounts = new Map();
        let hasSafetensors = false;
        let hasMlx = /mlx/i.test(normalized.repo) || (Array.isArray(meta?.tags) && meta.tags.some(t => /^mlx$/i.test(String(t))));
        for (const s of siblings) {
          const rfilename = String(s?.rfilename || '').replace(/^\/+/, '');
          const lower = rfilename.toLowerCase();
          if (lower.endsWith('.safetensors')) hasSafetensors = true;
          if (!lower.endsWith('.gguf')) continue;
          if (lower.includes('mmproj')) continue;
          // Skip shard 2+ of multi-part GGUFs
          if (/-0000[2-9]-of-\d+\.gguf$/i.test(lower) || /-000[1-9]\d-of-\d+\.gguf$/i.test(lower)) continue;
          if (seenPaths.has(rfilename)) continue;
          seenPaths.add(rfilename);
          const quant = extractQuantFromFilename(rfilename);
          const sizeBytes = Number(s?.size || s?.lfs?.size || 0) || null;
          const sizeGb = sizeBytes ? Math.round((sizeBytes / (1024 ** 3)) * 10) / 10 : null;
          const baseName = rfilename.split('/').pop() || rfilename;
          const fallbackLabel = baseName.replace(/\.gguf$/i, '');
          const safeQuant = quant || (/^[a-zA-Z0-9._-]{1,48}$/.test(fallbackLabel) ? fallbackLabel : null);
          if (safeQuant) {
            const qKey = safeQuant.toUpperCase();
            quantCounts.set(qKey, (quantCounts.get(qKey) || 0) + 1);
          }
          ggufFiles.push({
            filePath: rfilename,
            fileName: baseName,
            quant: safeQuant,
            label: safeQuant || fallbackLabel.slice(0, 40),
            sizeBytes,
            sizeGb,
          });
        }
        // Disambiguate chip labels whenever multiple GGUF files share the same quant tag
        for (const f of ggufFiles) {
          const qKey = f.quant ? f.quant.toUpperCase() : '';
          if (qKey && (quantCounts.get(qKey) || 0) > 1) {
            f.label = f.filePath.replace(/\.gguf$/i, '').slice(-44);
          }
        }
        ggufFiles.sort((a, b) => (a.sizeBytes || 0) - (b.sizeBytes || 0));
        const preferredOrder = ['Q4_K_M', 'UD-Q4_K_XL', 'Q4_K_S', 'IQ4_XS', 'Q5_K_M', 'Q6_K', 'Q8_0', 'Q4_0'];
        const matchedFile = normalized.filePath
          ? ggufFiles.find(f => f.filePath === normalized.filePath) || null
          : null;
        const recommendedFile = matchedFile
          || (normalized.quant ? ggufFiles.find(f => f.quant && f.quant.toUpperCase() === normalized.quant.toUpperCase()) : null)
          || preferredOrder.map(q => ggufFiles.find(f => f.quant && f.quant.toUpperCase() === q)).find(Boolean)
          || ggufFiles[0]
          || null;
        const recommended = normalized.quant || recommendedFile?.quant || null;
        const selectedFilePath = normalized.filePath || recommendedFile?.filePath || null;
        const selectedQuantKey = recommended ? recommended.toUpperCase() : '';
        const sameQuantConflict = Boolean(selectedQuantKey && (quantCounts.get(selectedQuantKey) || 0) > 1);
        const format = ggufFiles.length > 0 ? 'gguf' : hasMlx ? 'mlx' : hasSafetensors ? 'safetensors' : 'unknown';
        const effectiveRef = format === 'gguf'
          ? normalizeHuggingFaceRef(recommended ? `${normalized.repo}:${recommended}` : normalized.repo, {
              filePath: selectedFilePath,
              revision: normalized.revision,
            })
          : normalized;
        // Fetch recommended sampling parameters from generation_config.json (or README.md fallback) when present
        let recommendedParameters = null;
        const revForResolve = encodeURIComponent(normalized.revision || 'main');
        const hasGenCfg = siblings.some(s => String(s?.rfilename || '').toLowerCase() === 'generation_config.json');
        const hasReadme = siblings.some(s => String(s?.rfilename || '').toLowerCase() === 'readme.md');
        const fetchHubFile = async (relName, asJson) => {
          const fc = new AbortController();
          const ft = setTimeout(() => fc.abort(), 3000);
          try {
            const r = await fetchImpl(`https://huggingface.co/${normalized.repo}/resolve/${revForResolve}/${relName}`, {
              method: 'GET',
              headers: { accept: asJson ? 'application/json' : 'text/plain', 'user-agent': `G0DM0D3/${APP_VERSION}` },
              redirect: 'follow',
              signal: fc.signal,
            });
            if (!r || !r.ok) return null;
            if (asJson) return await readCappedJson(r, MAX_HF_CONFIG_BYTES);
            if (typeof r.text === 'function') return (await r.text()).slice(0, MAX_HF_CONFIG_BYTES);
            return null;
          } catch {
            return null;
          } finally {
            clearTimeout(ft);
          }
        };
        if (hasGenCfg) {
          const genCfg = await fetchHubFile('generation_config.json', true);
          recommendedParameters = extractRecommendedParameters({ generationConfig: genCfg });
        }
        if (!recommendedParameters && hasReadme) {
          const readmeText = await fetchHubFile('README.md', false);
          recommendedParameters = extractRecommendedParameters({ readme: readmeText || '' });
        }
        return {
          ...effectiveRef,
          offline: false,
          format,
          gated: Boolean(meta?.gated),
          likes: Number(meta?.likes || 0),
          downloads: Number(meta?.downloads || 0),
          pipelineTag: meta?.pipeline_tag || null,
          ggufFiles: ggufFiles.slice(0, 24),
          recommendedQuant: recommended,
          sameQuantConflict,
          ...(recommendedParameters ? { recommendedParameters } : {}),
        };
      } catch {
        return {
          ...normalized,
          offline: true,
          format: /gguf/i.test(normalized.repo) || normalized.filePath ? 'gguf' : /mlx/i.test(normalized.repo) ? 'mlx' : 'unknown',
          ggufFiles: [],
          recommendedQuant: normalized.quant || 'Q4_K_M',
          sameQuantConflict: false,
        };
      } finally {
        clearTimeout(timer);
      }
    },

    async pullOllamaModel({ model, baseUrl = 'http://127.0.0.1:11434', privacy = null, timeoutMs = DEFAULT_PULL_TIMEOUT_MS, filePath = null, revision = null, recommendedParameters = null } = {}) {
      if (networkLocked(privacy)) {
        throw fault('Cannot download models from the internet while Local-Only Airgap Mode is enabled.', 403, 'PRIVACY_LOCAL_ONLY');
      }
      const raw = String(model || '').trim();
      if (!raw || raw.length > 320 || /[\x00-\x1f\x7f\s]/.test(raw)) {
        throw fault('Provide a valid Ollama model or HuggingFace GGUF repo (e.g. hf.co/org/repo:Q4_K_M).');
      }
      let pullName = raw;
      const isExplicitHf = /^https?:\/\/(?:www\.)?(?:huggingface\.co|hf\.co)\//i.test(raw) || /^hf\.co\//i.test(raw);
      // Treat two-segment org/repo (without a registry host dot in segment 1) as a HuggingFace GGUF repo shorthand
      const looksLikeHfShort = !isExplicitHf && /^[a-zA-Z0-9][a-zA-Z0-9_-]*\/[a-zA-Z0-9][a-zA-Z0-9._:-]*$/.test(raw) && raw.split('/').length === 2;
      if (isExplicitHf || looksLikeHfShort) {
        const parsedHf = normalizeHuggingFaceRef(raw, { filePath, revision });
        if (parsedHf.revision && parsedHf.revision !== 'main') {
          throw fault(`Ollama hf.co pulls only support the default branch (main); revision "${parsedHf.revision}" cannot be pulled via Ollama.`, 400, 'UNSUPPORTED_HF_REVISION');
        }
        if (parsedHf.filePath) {
          throw fault(`Ollama hf.co pulls select by quantization tag only and cannot guarantee exact file "${parsedHf.filePath}". Use Run on GPU (llama-server --hf-file) for exact file selection, or pass "${parsedHf.repo}${parsedHf.quant ? `:${parsedHf.quant}` : ''}".`, 400, 'UNSUPPORTED_HF_EXACT_FILE');
        }
        pullName = parsedHf.ollamaTag;
      } else if (!/^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,199}$/.test(raw)) {
        throw fault('Invalid Ollama model name.');
      }

      const rawBase = String(baseUrl || 'http://127.0.0.1:11434').trim().replace(/\/v1\/?$/i, '');
      const { parsed } = parseStrictEndpointUrl(rawBase, { requireLoopback: true, label: 'Ollama baseUrl' });
      const cleanOrigin = `${parsed.protocol}//${parsed.host}`;

      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      let data;
      try {
        const response = await fetchImpl(`${cleanOrigin}/api/pull`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ name: pullName, stream: false }),
          redirect: 'error',
          signal: controller.signal,
        });
        if (!response.ok) {
          const text = await response.text().catch(() => '');
          throw fault(`Ollama pull failed (HTTP ${response.status})${text ? `: ${text.slice(0, 180)}` : ''}. Is Ollama running?`, 502);
        }
        data = await readCappedJson(response, MAX_PROBE_RESPONSE_BYTES) || {};
      } finally {
        clearTimeout(timer);
      }
      if (data?.error) throw fault(`Ollama pull failed: ${String(data.error).slice(0, 180)}`, 502);

      // Automatically register the freshly pulled model in G0DC0D3
      const registered = await this.register({
        baseUrl: `${cleanOrigin}/v1`,
        model: pullName,
        label: clampLabel(`${pullName.replace(/^hf\.co\//i, '')} · Ollama`, 120),
        stack: 'ollama',
        tier: 'local',
        ...(recommendedParameters ? { recommendedParameters } : {}),
      });
      return {
        pulled: pullName,
        status: data?.status || 'success',
        ...registered,
      };
    },
  };
}
