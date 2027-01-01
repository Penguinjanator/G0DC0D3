import test from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import { Readable } from 'node:stream';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createCliConnections } from '../src/provider-connections.mjs';
import { AntigravityCliProvider, antigravitySubscriptionEnvironment, catalogMessages } from '../src/providers.mjs';
import { createLocalProviderManager, normalizeHuggingFaceRef, extractRecommendedParameters } from '../src/local-providers.mjs';
import { createThinkTagSplitter, splitInlineThinkTags, sanitizeDefaultParameters } from '../src/providers-http.mjs';
import { resolveModelBrand } from '../src/model-catalog.mjs';
import { createApp } from '../src/server.mjs';
import { Runtime } from '../src/runtime.mjs';
import { createScriptedProviders } from '../bench/scripted.mjs';

function dispatch(app, { method = 'GET', url = '/', body } = {}) {
  const address = app.server.address() || { address: '127.0.0.1', port: 4317 };
  if (!app.server.address()) app.server.address = () => address;
  const payload = body === undefined ? null : Buffer.from(typeof body === 'string' ? body : JSON.stringify(body));
  const req = Readable.from(payload ? [payload] : []);
  req.method = method;
  req.url = url;
  req.headers = {
    host: `127.0.0.1:${address.port}`,
    ...(['POST', 'PATCH', 'PUT', 'DELETE'].includes(method) ? { origin: `http://127.0.0.1:${address.port}`, 'x-g0d-request': '1' } : {}),
    ...(payload ? { 'content-type': 'application/json' } : {}),
  };
  req.setTimeout = () => {};
  return new Promise((resolve, reject) => {
    const chunks = [];
    const res = {
      statusCode: 200,
      setHeader() {},
      getHeader() {},
      writeHead(status) { this.statusCode = status; },
      write(chunk) { chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk))); },
      end(chunk) {
        if (chunk !== undefined) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
        const text = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try { json = JSON.parse(text); } catch {}
        resolve({ status: this.statusCode, text, json });
      },
    };
    try { app.server.emit('request', req, res); }
    catch (err) { reject(err); }
  });
}

test('Google Antigravity CLI (agy) discovery parses live models, strips API keys, and executes planner turns', async () => {
  const dir = await fs.mkdtemp(path.join(tmpdir(), 'g0d-agy-cli-'));
  try {
    const binDir = path.join(dir, 'bin');
    await fs.mkdir(binDir, { recursive: true });
    const fakeAgy = path.join(binDir, 'agy');
    await fs.writeFile(fakeAgy, `#!/bin/sh
if [ "$1" = "models" ]; then
  printf "\\033[?25lFetching...\\rgemini-4-neon-live-preview     Gemini 4 Neon Live\\nMODEL                          DESCRIPTION\\ngemini-4-neon-high             Gemini 4 Neon (High)\\ngemini-4-carbon-high           Gemini 4 Carbon (High)\\n"
  exit 0
fi
if [ -n "$GEMINI_API_KEY" ]; then
  echo "LEAKED_API_KEY" >&2
  exit 1
fi
cat >/dev/null
cat <<'EOF'
{"conversation_id":"c1","status":"SUCCESS","num_turns":1,"response":"{\\"type\\":\\"message\\",\\"calls\\":[],\\"text\\":\\"Antigravity Neon reply\\",\\"finish\\":\\"done\\"}","usage":{"input_tokens":120,"output_tokens":18,"total_tokens":138}}
EOF
`, { mode: 0o755 });

    const envOut = antigravitySubscriptionEnvironment({ HOME: dir, PATH: '/usr/bin', GEMINI_API_KEY: 'secret', GOOGLE_API_KEY: 'secret2' });
    assert.equal(envOut.GEMINI_API_KEY, undefined);
    assert.equal(envOut.GOOGLE_API_KEY, undefined);
    assert.equal(envOut.DO_NOT_TRACK, '1');

    const providers = new Map();
    const connections = await createCliConnections({
      dataDir: path.join(dir, 'data'),
      providers,
      home: dir,
      environment: {
        HOME: dir,
        PATH: '/usr/bin:/bin',
        GEMINI_API_KEY: 'must-be-stripped',
        G0D_ANTIGRAVITY_BINARY: fakeAgy,
        G0D_CLAUDE_BINARY: path.join(binDir, 'missing-claude'),
        G0D_CODEX_BINARY: path.join(binDir, 'missing-codex'),
        G0D_GEMINI_BINARY: path.join(binDir, 'missing-gemini'),
        G0D_COPILOT_BINARY: path.join(binDir, 'missing-copilot'),
      },
    });

    const st = await connections.status({ refresh: true });
    const agy = st.connections.find(c => c.id === 'antigravity-cli');
    assert.equal(agy?.installed, true);
    assert.equal(agy?.authenticated, true);
    assert.equal(agy?.ready, true);
    assert.equal(agy?.localCacheCount, 3);
    assert.ok(agy.availableModels.includes('gemini-4-neon-live-preview'));
    assert.equal(agy.availableModels.includes('MODEL'), false);

    const conn = await connections.connect({ id: 'antigravity-cli', model: 'gemini-4-neon-high', consentVersion: 1 });
    assert.equal(conn.providerId, 'antigravity-cli');
    assert.equal(providers.get('antigravity-cli') instanceof AntigravityCliProvider, true);

    const turn = await providers.get('antigravity-cli').turn({
      task: { id: 't1', title: 'Test', objective: 'Say hi', constraints: [], status: 'running', calls: 0, recoveries: 0 },
      files: [], events: [], tools: [],
    });
    assert.equal(turn.type, 'message');
    assert.equal(turn.text, 'Antigravity Neon reply');
    assert.equal(turn.evidenceKind, 'live_antigravity_cli');
    assert.equal(turn.usage?.total_tokens, 138);

    await connections.disconnect({ id: 'antigravity-cli' });
    assert.equal(providers.has('antigravity-cli'), false);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('Local & HuggingFace provider manager persists models, redacts bearer keys, discovers stacks, and handles HF pulls/recipes', async () => {
  const dir = await fs.mkdtemp(path.join(tmpdir(), 'g0d-local-hf-'));
  try {
    // 1. HuggingFace ref normalization & recipe generation
    const hf1 = normalizeHuggingFaceRef('https://huggingface.co/unsloth/Qwen3-Coder-30B-A3B-GGUF/tree/main');
    assert.equal(hf1.repo, 'unsloth/Qwen3-Coder-30B-A3B-GGUF');
    assert.equal(hf1.ollamaTag, 'hf.co/unsloth/Qwen3-Coder-30B-A3B-GGUF');
    assert.match(hf1.recipes.llamacpp, /llama-server -hf unsloth\/Qwen3-Coder-30B-A3B-GGUF/);
    assert.match(hf1.recipes.vllm, /vllm serve unsloth\/Qwen3-Coder-30B-A3B-GGUF/);
    assert.match(hf1.recipes.mlx, /mlx_lm\.server --model unsloth\/Qwen3-Coder-30B-A3B-GGUF/);

    const hf2 = normalizeHuggingFaceRef('hf.co/bartowski/DeepSeek-R1-GGUF:Q4_K_M');
    assert.equal(hf2.quant, 'Q4_K_M');
    assert.equal(hf2.ollamaTag, 'hf.co/bartowski/DeepSeek-R1-GGUF:Q4_K_M');

    assert.throws(() => normalizeHuggingFaceRef('not-a-valid-repo; rm -rf /'), /valid HuggingFace/i);

    // 2. Mock local discovery & Ollama pull fetch
    const pullCalls = [];
    const fakeFetch = async (url, init = {}) => {
      const u = String(url);
      if (u === 'http://127.0.0.1:11434/api/tags') {
        return { ok: true, status: 200, json: async () => ({ models: [{ name: 'qwen2.5-coder:32b', size: 19e9, details: { parameter_size: '32B', quantization_level: 'Q4_K_M' } }] }) };
      }
      if (u === 'http://127.0.0.1:1234/v1/models') {
        return { ok: true, status: 200, json: async () => ({ data: [{ id: 'mlx-community/Qwen3-Coder-4bit', owned_by: 'lmstudio' }] }) };
      }
      if (u === 'http://127.0.0.1:11434/api/pull' && init.method === 'POST') {
        pullCalls.push(JSON.parse(init.body));
        return { ok: true, status: 200, json: async () => ({ status: 'success' }) };
      }
      throw new Error('ECONNREFUSED');
    };

    // 3. Register + persist + reload across fresh manager instance
    const credentials = new Map();
    const keychain = { read: async id => credentials.get(id), write: async (id, value) => credentials.set(id, value), delete: async id => credentials.delete(id) };
    const providersA = new Map();
    const mgrA = await createLocalProviderManager({ dataDir: dir, providers: providersA, keychain, fetchImpl: fakeFetch });
    const reg = await mgrA.register({
      baseUrl: 'http://192.168.1.50:8000/v1',
      model: 'Qwen/Qwen3-Coder-30B-A3B-Instruct',
      apiKey: 'local-vllm-secret-token',
      stack: 'vllm',
    });
    assert.equal(reg.id, 'local:qwen-qwen3-coder-30b-a3b-instruct');
    assert.equal(reg.entry.hasApiKey, true);
    assert.equal(reg.entry.networkClass, 'lan');
    assert.equal('apiKey' in reg.entry, false); // never leak raw token in public view

    // Reload from disk in a brand-new manager
    const providersB = new Map();
    const mgrB = await createLocalProviderManager({ dataDir: dir, providers: providersB, keychain, fetchImpl: fakeFetch });
    assert.equal(providersB.has(reg.id), true);
    assert.equal(mgrB.list().registered.length, 1);
    assert.equal(mgrB.list().registered[0].hasApiKey, true);
    assert.deepEqual(mgrB.secrets(), ['local-vllm-secret-token']);

    // Cross-origin model collision MUST NOT carry over apiKey to a different host
    const moved = await mgrB.register({
      baseUrl: 'http://127.0.0.1:8000/v1',
      model: 'Qwen/Qwen3-Coder-30B-A3B-Instruct',
      stack: 'vllm',
    });
    assert.equal(moved.entry.hasApiKey, false);
    assert.notEqual(moved.id, reg.id, 'the same model on another server gets its own entry');
    assert.deepEqual(mgrB.secrets(), ['local-vllm-secret-token'], 'the first server keeps its entry and key');
    await mgrB.remove(moved.id);
    await mgrB.remove(reg.id);
    assert.deepEqual(mgrB.secrets(), []);

    // SSRF & fragment rejection in pullOllamaModel
    await assert.rejects(
      () => mgrB.pullOllamaModel({ model: 'qwen2.5:7b', baseUrl: 'http://127.0.0.1:11434/evil#' }),
      /fragments|credentials/i
    );

    // 4. Auto-discover running Ollama + LM Studio stacks
    const disc = await mgrB.discover();
    assert.equal(disc.models.length, 2);
    assert.ok(disc.models.some(m => m.stack === 'ollama' && m.model === 'qwen2.5-coder:32b' && m.parameterSize === '32B'));
    assert.ok(disc.models.some(m => m.stack === 'lmstudio' && m.model === 'mlx-community/Qwen3-Coder-4bit'));

    // 5. Pull HuggingFace GGUF into local Ollama (blocked in airgap, allowed normally)
    await assert.rejects(
      () => mgrB.pullOllamaModel({ model: 'unsloth/Qwen3-Coder-30B-A3B-GGUF:Q4_K_M', privacy: { localOnly: true } }),
      /Local-Only Airgap Mode/i
    );
    await assert.rejects(
      () => mgrB.pullOllamaModel({ model: 'qwen2.5:7b', baseUrl: 'http://192.168.1.50:11434' }),
      /loopback/i
    );
    const pulled = await mgrB.pullOllamaModel({ model: 'unsloth/Qwen3-Coder-30B-A3B-GGUF:Q4_K_M' });
    assert.equal(pulled.pulled, 'hf.co/unsloth/Qwen3-Coder-30B-A3B-GGUF:Q4_K_M');
    assert.equal(pullCalls[0]?.name, 'hf.co/unsloth/Qwen3-Coder-30B-A3B-GGUF:Q4_K_M');
    assert.equal(providersB.has(pulled.id), true);

    // 6. Full HTTP API roundtrip through createApp
    const app = await createApp({ dataDir: path.join(dir, 'srv'), providers: createScriptedProviders(), auth: false, startScheduler: false, fetchLocal: fakeFetch });
    try {
      const listRes = await dispatch(app, { method: 'GET', url: '/api/providers/local' });
      assert.equal(listRes.status, 200);
      assert.ok(Array.isArray(listRes.json.presets) && listRes.json.presets.length >= 6);

      const discRes = await dispatch(app, { method: 'POST', url: '/api/providers/local/discover', body: {} });
      assert.equal(discRes.status, 200);
      assert.equal(discRes.json.models.length, 2);

      const addRes = await dispatch(app, { method: 'POST', url: '/api/providers/local', body: { baseUrl: 'http://127.0.0.1:11434/v1', model: 'qwen2.5-coder:32b', apiKey: 'top-secret-local-tok' } });
      assert.equal(addRes.status, 200);
      assert.equal(addRes.json.localProviders.registered.length, 1);
      assert.equal(addRes.json.localProviders.registered[0].hasApiKey, true);
      assert.equal(addRes.text.includes('top-secret-local-tok'), false);

      const pullRes = await dispatch(app, { method: 'POST', url: '/api/providers/local/ollama-pull', body: { model: 'unsloth/Qwen3-Coder-30B-A3B-GGUF:Q4_K_M' } });
      assert.equal(pullRes.status, 200);
      assert.equal(pullRes.json.pulled, 'hf.co/unsloth/Qwen3-Coder-30B-A3B-GGUF:Q4_K_M');

      const delRes = await dispatch(app, { method: 'DELETE', url: `/api/providers/local?id=${encodeURIComponent(addRes.json.id)}` });
      assert.equal(delRes.status, 200);
      assert.equal(delRes.json.localProviders.registered.length, 1);

      const recRes = await dispatch(app, { method: 'POST', url: '/api/providers/local/hf-recipes', body: { ref: 'Qwen/Qwen3-Coder-30B-A3B-Instruct' } });
      assert.equal(recRes.status, 200);
      assert.match(recRes.json.recipes.ollama, /ollama pull hf\.co\/Qwen\/Qwen3-Coder-30B-A3B-Instruct/);
    } finally {
      await app.close();
    }
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('Local discovery handles spoonfed bare/endpoint URLs, IPv6 loopback fallback, /props fallback, auth diagnostics, and HF Hub inspection', async () => {
  const dir = await fs.mkdtemp(path.join(tmpdir(), 'g0d-local-discover-'));
  try {
    // 1. Direct .gguf file URL extracts quant automatically
    const hfFile = normalizeHuggingFaceRef('https://huggingface.co/unsloth/Qwen3-Coder-30B-A3B-GGUF/blob/main/Qwen3-Coder-30B-A3B-Q4_K_M.gguf?download=true');
    assert.equal(hfFile.repo, 'unsloth/Qwen3-Coder-30B-A3B-GGUF');
    assert.equal(hfFile.quant, 'Q4_K_M');
    assert.equal(hfFile.fileName, 'Qwen3-Coder-30B-A3B-Q4_K_M.gguf');
    assert.equal(hfFile.ollamaTag, 'hf.co/unsloth/Qwen3-Coder-30B-A3B-GGUF:Q4_K_M');

    const fakeFetch = async (url, init = {}) => {
      const u = String(url);
      // IPv6-only server on port 1234 (127.0.0.1 refuses, [::1] answers)
      if (u === 'http://[::1]:1234/v1/models') {
        return { ok: true, status: 200, json: async () => ({ data: [{ id: 'qwen3-coder-30b' }] }) };
      }
      // llama.cpp server on 8080 where /v1/models returns 404 but /props returns model_alias
      if (u === 'http://127.0.0.1:8080/v1/models') {
        return { ok: false, status: 404, json: async () => ({}) };
      }
      if (u === 'http://127.0.0.1:8080/props') {
        return { ok: true, status: 200, json: async () => ({ model_alias: 'llama-cpp-local-gguf' }) };
      }
      // Auth-protected custom server on 9090
      if (u === 'http://127.0.0.1:9090/v1/models') {
        if (init.headers?.authorization === 'Bearer secret-key') {
          return { ok: true, status: 200, json: async () => ({ data: [{ id: 'private-vllm-model' }] }) };
        }
        return { ok: false, status: 401, json: async () => ({ error: 'unauthorized' }) };
      }
      // HuggingFace Hub metadata API
      if (u === 'https://huggingface.co/api/models/unsloth/Qwen3-Coder-30B-A3B-GGUF?blobs=true') {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            likes: 420,
            downloads: 12000,
            pipeline_tag: 'text-generation',
            siblings: [
              { rfilename: 'Qwen3-Coder-30B-A3B-IQ4_XS.gguf', size: 16 * 1024 ** 3 },
              { rfilename: 'Qwen3-Coder-30B-A3B-Q4_K_M.gguf', size: 18.5 * 1024 ** 3 },
              { rfilename: 'Qwen3-Coder-30B-A3B-Q8_0.gguf', size: 32 * 1024 ** 3 },
              { rfilename: 'mmproj-F16.gguf', size: 800 * 1024 ** 2 },
            ],
          }),
        };
      }
      throw new Error('ECONNREFUSED');
    };

    const providers = new Map();
    const mgr = await createLocalProviderManager({ dataDir: dir, providers, fetchImpl: fakeFetch });

    // Spoonfed bare host:port without http:// finds IPv6-only LM Studio (also via localhost and 0.0.0.0)
    const bare = await mgr.discover({ customBaseUrl: '127.0.0.1:1234', onlyCustom: true });
    assert.equal(bare.models.length, 1);
    assert.equal(bare.models[0].model, 'qwen3-coder-30b');
    assert.equal(bare.models[0].baseUrl, 'http://[::1]:1234/v1');

    const viaLocalhost = await mgr.discover({ customBaseUrl: 'localhost:1234', onlyCustom: true });
    assert.equal(viaLocalhost.models.length, 1);
    assert.equal(viaLocalhost.models[0].baseUrl, 'http://[::1]:1234/v1');

    const viaBindAll = await mgr.discover({ customBaseUrl: 'http://0.0.0.0:1234', onlyCustom: true });
    assert.equal(viaBindAll.models.length, 1);
    assert.equal(viaBindAll.models[0].baseUrl, 'http://[::1]:1234/v1');

    // Registering a root origin on a known OpenAI-/v1 stack auto-appends /v1 so /chat/completions works
    const regNoV1 = await mgr.register({ baseUrl: 'http://127.0.0.1:11434', model: 'qwen3:8b' });
    assert.equal(regNoV1.entry.baseUrl, 'http://127.0.0.1:11434/v1');

    // Unsloth Dynamic quant tag preserved from direct file URL
    const udHf = normalizeHuggingFaceRef('https://huggingface.co/unsloth/Qwen3-Coder-30B-A3B-GGUF/resolve/main/Qwen3-Coder-30B-A3B-UD-Q4_K_XL.gguf');
    assert.equal(udHf.quant, 'UD-Q4_K_XL');

    // Spoonfed full chat completions URL strips suffix and falls back to llama.cpp /props
    const propsRes = await mgr.discover({ customBaseUrl: 'http://127.0.0.1:8080/v1/chat/completions', onlyCustom: true });
    assert.equal(propsRes.models.length, 1);
    assert.equal(propsRes.models[0].model, 'llama-cpp-local-gguf');
    assert.equal(propsRes.models[0].baseUrl, 'http://127.0.0.1:8080/v1');

    // Auth-protected server surfaces authRequired without key, discovers with key
    const unauth = await mgr.discover({ customBaseUrl: 'localhost:9090', onlyCustom: true });
    assert.equal(unauth.stacks[0].reachable, true);
    assert.equal(unauth.stacks[0].authRequired, true);
    const authed = await mgr.discover({ customBaseUrl: 'localhost:9090', customApiKey: 'secret-key', onlyCustom: true });
    assert.equal(authed.models.length, 1);
    assert.equal(authed.models[0].model, 'private-vllm-model');

    // HuggingFace Hub inspect lists GGUF quants (skipping mmproj) and picks Q4_K_M
    const inspected = await mgr.inspectHuggingFaceRepo('https://huggingface.co/unsloth/Qwen3-Coder-30B-A3B-GGUF');
    assert.equal(inspected.format, 'gguf');
    assert.equal(inspected.recommendedQuant, 'Q4_K_M');
    assert.equal(inspected.quant, 'Q4_K_M');
    assert.equal(inspected.ggufFiles.length, 3);
    assert.equal(inspected.ggufFiles.some(f => f.fileName.includes('mmproj')), false);

    // Local-Only airgap mode skips Hub network call cleanly
    const airgapInspect = await mgr.inspectHuggingFaceRepo('https://huggingface.co/unsloth/Qwen3-Coder-30B-A3B-GGUF', { privacy: { localOnly: true } });
    assert.equal(airgapInspect.offline, true);
    assert.equal(airgapInspect.ggufFiles.length, 0);

    // Full HTTP route /api/providers/local/hf-inspect
    const app = await createApp({ dataDir: path.join(dir, 'srv'), providers: createScriptedProviders(), auth: false, startScheduler: false, fetchLocal: fakeFetch });
    try {
      const hfRes = await dispatch(app, { method: 'POST', url: '/api/providers/local/hf-inspect', body: { ref: 'https://huggingface.co/unsloth/Qwen3-Coder-30B-A3B-GGUF' } });
      assert.equal(hfRes.status, 200);
      assert.equal(hfRes.json.format, 'gguf');
      assert.equal(hfRes.json.ggufFiles.length, 3);
    } finally {
      await app.close();
    }
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('Local model audit regressions: exact HF file/revision preservation, HTML fallback preserves 401, and GPU startup exit fails cleanly', async () => {
  const dir = await fs.mkdtemp(path.join(tmpdir(), 'g0d-local-audit-'));
  try {
    // Finding 2 (P1): exact filePath and non-default revision preserved; two same-quant files NOT collapsed
    const mainFile = normalizeHuggingFaceRef('https://huggingface.co/org/model-GGUF/blob/main/model-Q4_K_M.gguf');
    const revFile = normalizeHuggingFaceRef('https://huggingface.co/org/model-GGUF/blob/release-v2/subfolder/model-imatrix-Q4_K_M.gguf');
    assert.equal(mainFile.revision, null);
    assert.equal(mainFile.filePath, 'model-Q4_K_M.gguf');
    assert.equal(revFile.revision, 'release-v2');
    assert.equal(revFile.filePath, 'subfolder/model-imatrix-Q4_K_M.gguf');
    assert.match(revFile.recipes.llamacpp, /--hf-file subfolder\/model-imatrix-Q4_K_M\.gguf/);

    const hubUrls = [];
    const auditFetch = async (url) => {
      const u = String(url);
      if (u.startsWith('https://huggingface.co/api/models/')) {
        hubUrls.push(u);
        return {
          ok: true,
          status: 200,
          json: async () => ({
            siblings: [
              { rfilename: 'model-Q4_K_M.gguf', size: 10 * 1024 ** 3 },
              { rfilename: 'subfolder/model-imatrix-Q4_K_M.gguf', size: 10.5 * 1024 ** 3 },
            ],
          }),
        };
      }
      // Finding 5 (P2): /v1/models returns 401 while fallback paths return 200 HTML
      if (u === 'http://127.0.0.1:19950/v1/models') {
        return { ok: false, status: 401, json: async () => ({ error: 'unauthorized' }) };
      }
      if (u.startsWith('http://127.0.0.1:19950/')) {
        return { ok: true, status: 200, json: async () => { throw new SyntaxError('Unexpected token <'); } };
      }
      throw new Error('ECONNREFUSED');
    };

    const providers = new Map();
    const mgr = await createLocalProviderManager({ dataDir: dir, providers, fetchImpl: auditFetch });

    // Inspecting non-default revision queries /revision/release-v2 and preserves BOTH same-quant files
    const inspectedRev = await mgr.inspectHuggingFaceRepo('https://huggingface.co/org/model-GGUF/blob/release-v2/subfolder/model-imatrix-Q4_K_M.gguf');
    assert.ok(hubUrls.some(u => u.includes('/revision/release-v2?blobs=true')));
    assert.equal(inspectedRev.ggufFiles.length, 2);
    assert.equal(inspectedRev.sameQuantConflict, true);
    assert.equal(inspectedRev.filePath, 'subfolder/model-imatrix-Q4_K_M.gguf');
    assert.equal(inspectedRev.revision, 'release-v2');

    // Ollama pull rejects non-default revision AND exact-file URLs instead of silently downloading default quant
    await assert.rejects(
      () => mgr.pullOllamaModel({ model: 'https://huggingface.co/org/model-GGUF/blob/release-v2/subfolder/model-imatrix-Q4_K_M.gguf' }),
      /default branch \(main\)/i
    );
    await assert.rejects(
      () => mgr.pullOllamaModel({ model: 'https://huggingface.co/org/model-GGUF/blob/main/subfolder/model-imatrix-Q4_K_M.gguf' }),
      /exact file/i
    );

    // Finding 5 (P2): 200 HTML fallback does NOT erase 401 authRequired
    const authDisc = await mgr.discover({ customBaseUrl: 'http://127.0.0.1:19950', onlyCustom: true });
    assert.equal(authDisc.stacks[0].reachable, true);
    assert.equal(authDisc.stacks[0].authRequired, true);
    assert.equal(authDisc.models.length, 0);

    // Finding 3 (P1): fake llama-server exiting code 7 before /health rejects with 502 instead of returning ok:true
    const fakeLlama = path.join(dir, 'fake-llama-server');
    await fs.writeFile(fakeLlama, '#!/bin/sh\necho "fatal: failed to load gguf" >&2\nexit 7\n', { mode: 0o755 });
    const { createLocalEngineManager } = await import('../src/local-engine.mjs');
    const engine = createLocalEngineManager({
      dataDir: dir,
      localProviders: mgr,
      env: { ...process.env, G0D_LLAMA_SERVER: fakeLlama },
    });
    await assert.rejects(
      () => engine.startHuggingFace({ ref: 'org/model-GGUF:Q4_K_M' }),
      (err) => err && err.status === 502 && err.code === 'ENGINE_START_FAILED' && /failed to load gguf|code 7/i.test(err.message)
    );
    // Non-default revision also rejected cleanly before spawning
    await assert.rejects(
      () => engine.startHuggingFace({ ref: 'https://huggingface.co/org/model-GGUF/blob/release-v2/model-Q4_K_M.gguf' }),
      (err) => err && err.status === 400 && err.code === 'UNSUPPORTED_HF_REVISION'
    );

    // Findings 1, 4, 6 (UI static guards): credential bound to lastScanCredential, input invalidation, and Ollama format guard
    const uiSrc = await fs.readFile(path.join(process.cwd(), 'public', 'workspace-actions.js'), 'utf8');
    const scopedFn = uiSrc.match(/function scopedApiKeyForDiscovered\([^)]*\)\s*\{[^}]*\}/)?.[0] || '';
    assert.match(scopedFn, /lastScanCredential\.apiKey/);
    assert.doesNotMatch(scopedFn, /#local-model-apikey/);
    assert.match(uiSrc, /#local-model-url'\)\?\.addEventListener\('input',\s*\(\)\s*=>\s*\{\s*invalidateLocalScanState\(\)/);
    assert.match(uiSrc, /#local-hf-repo'\)\?\.addEventListener\('input',\s*\(\)\s*=>\s*\{\s*invalidateHfInspectState\(\)/);
    assert.match(uiSrc, /function pullHuggingFaceIntoOllama[\s\S]*?compat\.ollamaAllowed/);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('Local model inline <think> streaming splitter, HF recommended parameter autoload, and hover-only reasoning hint', async () => {
  // 1. Streaming <think>...</think> split across arbitrary SSE chunk boundaries
  let streamedThink = '';
  let streamedText = '';
  const splitter = createThinkTagSplitter({
    onThinking: t => { streamedThink += t; },
    onText: t => { streamedText += t; },
  });
  for (const chunk of ['<thi', 'nk>step 1: check ', 'edge cases</thi', 'nk>\n\nFinal answer!']) {
    splitter.push(chunk);
  }
  splitter.flush();
  assert.equal(streamedThink, 'step 1: check edge cases');
  assert.equal(streamedText, 'Final answer!');

  // Pre-opened chat template (no opening <think>, closes with </think>)
  const preOpened = splitInlineThinkTags('internal chain of thought\n</think>\nVisible reply');
  assert.equal(preOpened.thinking, 'internal chain of thought');
  assert.equal(preOpened.text, 'Visible reply');
  for (const close of ['</think>', '</THOUGHT>', '<|/thought|>']) {
    assert.deepEqual(splitInlineThinkTags('draft only' + close + '\n'), { text: '', thinking: 'draft only' });
  }

  // 2. Extract recommended parameters from generation_config.json and README.md fallback
  const fromGenCfg = extractRecommendedParameters({
    generationConfig: { temperature: 0.6, top_p: 0.95, top_k: 20, min_p: 0, presence_penalty: 1.5, bogus: 'ignore' },
  });
  assert.deepEqual(fromGenCfg, { temperature: 0.6, top_p: 0.95, top_k: 20, min_p: 0, presence_penalty: 1.5 });

  const fromReadme = extractRecommendedParameters({
    readme: 'Recommended sampling settings:\n- temperature = 0.7\n- top_p = 0.8\n- top_k = 20\n- min_p = 0.0\n',
  });
  assert.deepEqual(fromReadme, { temperature: 0.7, top_p: 0.8, top_k: 20, min_p: 0 });
  assert.deepEqual(sanitizeDefaultParameters({ temperature: 9, top_k: 20.4 }), { temperature: 2, top_k: 20 });

  // 3. inspectHuggingFaceRepo fetches generation_config.json and persists recommendedParameters onto HttpProvider.defaultParameters
  const dir = await fs.mkdtemp(path.join(tmpdir(), 'g0d-hf-params-'));
  try {
    const fakeFetch = async (url) => {
      const u = String(url);
      if (u.startsWith('https://huggingface.co/api/models/Qwen/Qwen3-32B-GGUF')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            siblings: [
              { rfilename: 'Qwen3-32B-Q4_K_M.gguf', size: 19 * 1024 ** 3 },
              { rfilename: 'generation_config.json', size: 240 },
            ],
          }),
        };
      }
      if (u === 'https://huggingface.co/Qwen/Qwen3-32B-GGUF/resolve/main/generation_config.json') {
        return { ok: true, status: 200, json: async () => ({ temperature: 0.6, top_p: 0.95, top_k: 20, min_p: 0 }) };
      }
      throw new Error('ECONNREFUSED');
    };
    const providers = new Map();
    const mgr = await createLocalProviderManager({ dataDir: dir, providers, fetchImpl: fakeFetch });
    const inspected = await mgr.inspectHuggingFaceRepo('https://huggingface.co/Qwen/Qwen3-32B-GGUF');
    assert.deepEqual(inspected.recommendedParameters, { temperature: 0.6, top_p: 0.95, top_k: 20, min_p: 0 });

    const reg = await mgr.register({
      baseUrl: 'http://127.0.0.1:8080/v1',
      model: 'Qwen3-32B-Q4_K_M',
      recommendedParameters: inspected.recommendedParameters,
    });
    assert.deepEqual(reg.entry.recommendedParameters, { temperature: 0.6, top_p: 0.95, top_k: 20, min_p: 0 });
    assert.deepEqual(providers.get(reg.id)?.defaultParameters, { temperature: 0.6, top_p: 0.95, top_k: 20, min_p: 0 });

    // 4. Hover-only reasoning hint in chat + LYSIOS brand mark for Obliteratus / llama.cpp strip
    const docksSrc = await fs.readFile(path.join(process.cwd(), 'public', 'workspace-docks.js'), 'utf8');
    const metaFn = docksSrc.match(/function formatLiveThinkingMeta\([^)]*\)\s*\{[^}]*\}/)?.[0] || '';
    assert.match(docksSrc, /thinking-hover-hint/);
    assert.doesNotMatch(metaFn, /click to view/);
    assert.equal(resolveModelBrand({ id: 'local:obliteratus-llama-3-8b', model: 'elder-plinius/OBLITERATUS-Llama-3-8B', label: 'OBLITERATUS-Llama-3-8B · llama.cpp' }), 'lysios');
    assert.equal(resolveModelBrand({ id: 'local:qwen3-coder-30b', model: 'Qwen3-Coder-30B-Q4_K_M', label: 'Qwen3-Coder-30B-Q4_K_M · llama.cpp' }), 'qwen');
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('AntigravityCliProvider reuses --conversation for KV cache, resets on recovery, and falls back on expired session', async () => {
  const dir = await fs.mkdtemp(path.join(tmpdir(), 'g0d-agy-sess-'));
  try {
    const logFile = path.join(dir, 'calls.log');
    const failOnceFlag = path.join(dir, 'fail-conv-once');
    const fakeAgy = path.join(dir, 'agy');
    await fs.writeFile(fakeAgy, `#!/bin/sh
BODY=$(cat)
printf "ARGS:%s|LEN:%s\\n" "$*" "\${#BODY}" >> "${logFile}"
case "$*" in
  *"--conversation conv-abc"*)
    if [ -f "${failOnceFlag}" ]; then
      rm -f "${failOnceFlag}"
      exit 1
    fi
    cat <<'EOF'
{"conversation_id":"conv-abc","status":"SUCCESS","num_turns":1,"response":"{\\"type\\":\\"message\\",\\"calls\\":[],\\"text\\":\\"Warm cache reply\\",\\"finish\\":\\"done\\"}","usage":{"input_tokens":80,"cache_read_tokens":5000,"output_tokens":12,"total_tokens":5092}}
EOF
    ;;
  *)
    cat <<'EOF'
{"conversation_id":"conv-abc","status":"SUCCESS","num_turns":1,"response":"{\\"type\\":\\"message\\",\\"calls\\":[],\\"text\\":\\"Fresh turn reply\\",\\"finish\\":\\"done\\"}","usage":{"input_tokens":5000,"cache_read_tokens":0,"output_tokens":20,"total_tokens":5020}}
EOF
    ;;
esac
`, { mode: 0o755 });

    const provider = new AntigravityCliProvider({ binary: fakeAgy, model: 'gemini-4-neon-medium', useAcp: false });
    try {
      const baseTask = { id: 'task-kv-1', title: 'KV', objective: 'Build feature', constraints: [], status: 'running', calls: 1, recoveries: 0, contractVersion: 1 };
      const bigContent = 'export const data = "' + 'x'.repeat(2000) + '";\n';
      const files = [{ path: 'src/big.mjs', content: bigContent, sha256: 'a'.repeat(64), bytes: bigContent.length }];

      // Turn 1: fresh session (no --conversation)
      const t1 = await provider.turn({ task: baseTask, files, history: [{ seq: 1, type: 'task.created', data: {} }], tools: [] });
      assert.equal(t1.text, 'Fresh turn reply');

      // Turn 2: same task, new tool event -> reuses --conversation conv-abc with compact delta payload
      const t2 = await provider.turn({
        task: { ...baseTask, calls: 2 },
        files,
        history: [
          { seq: 1, type: 'task.created', data: {} },
          { seq: 2, type: 'tool.completed', data: { name: 'repo.write', result: { ok: true, path: 'src/big.mjs' } } },
        ],
        tools: [],
      });
      assert.equal(t2.text, 'Warm cache reply');
      assert.equal(t2.usage?.cache_read_tokens, 5000);

      // Turn 3: expired warm session fails -> transparently falls back to fresh full-context turn
      await fs.writeFile(failOnceFlag, '1');
      const t3 = await provider.turn({
        task: { ...baseTask, calls: 3 },
        files,
        history: [
          { seq: 1, type: 'task.created', data: {} },
          { seq: 3, type: 'tool.completed', data: { name: 'check.run', result: { ok: true } } },
        ],
        tools: [],
      });
      assert.equal(t3.text, 'Fresh turn reply');

      // Turn 4: recovery/reframe increments recoveries -> MUST start fresh (no --conversation)
      const t4 = await provider.turn({
        task: { ...baseTask, calls: 4, recoveries: 1 },
        files,
        history: [
          { seq: 1, type: 'task.created', data: {} },
          { seq: 4, type: 'recovery.started', data: {} },
        ],
        tools: [],
      });
      assert.equal(t4.text, 'Fresh turn reply');

      // Stateless subagent call (history: []) on same task ID must NOT evict the cached parent session
      const tSub = await provider.turn({
        task: { ...baseTask, calls: 1, recoveries: 1 },
        files: [],
        history: [],
        tools: [],
      });
      assert.equal(tSub.text, 'Fresh turn reply');
      assert.equal(provider.sessions.get('task-kv-1')?.conversationId, 'conv-abc');

      // Turn 5: appended user follow-up increments contractVersion (1 -> 2) -> MUST stay warm on --conversation!
      const t5 = await provider.turn({
        task: { ...baseTask, calls: 5, recoveries: 1, contractVersion: 2, followups: [{ id: 'f1', message: 'Now add edge-case tests too.' }] },
        files,
        history: [
          { seq: 1, type: 'task.created', data: {} },
          { seq: 4, type: 'recovery.started', data: {} },
          { seq: 5, type: 'user.message', data: { id: 'f1', message: 'Now add edge-case tests too.' } },
        ],
        tools: [],
      });
      assert.equal(t5.text, 'Warm cache reply');

      const lines = (await fs.readFile(logFile, 'utf8')).trim().split('\n');
      assert.equal(lines.length, 7); // T1 fresh, T2 warm, T3 warm fail + T3 fresh fallback, T4 fresh after recovery, TSub stateless, T5 warm follow-up
      assert.equal(lines[0].includes('--conversation'), false);
      assert.equal(lines[1].includes('--conversation conv-abc'), true);
      const len1 = Number(lines[0].match(/LEN:(\d+)/)[1]);
      const len2 = Number(lines[1].match(/LEN:(\d+)/)[1]);
      assert.ok(len2 < len1, `Expected warm delta payload (${len2}) to be smaller than full Turn 1 payload (${len1})`);
      assert.equal(lines[2].includes('--conversation conv-abc'), true);
      assert.equal(lines[3].includes('--conversation'), false);
      assert.equal(lines[4].includes('--conversation'), false);
      assert.equal(lines[5].includes('--conversation'), false);
      assert.equal(lines[6].includes('--conversation conv-abc'), true);
    } finally {
      await provider.close();
    }
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('AntigravityCliProvider.draft returns raw JSON for Overseer and catalogMessages applies overseerGuidance & skips audited drafts', async () => {
  const dir = await fs.mkdtemp(path.join(tmpdir(), 'g0d-agy-draft-'));
  try {
    const fakeAgy = path.join(dir, 'fake-agy');
    await fs.writeFile(fakeAgy, `#!/bin/sh
cat > /dev/null
printf '%s\\n' '{"status":"SUCCESS","response":"{\\"verdict\\":\\"approved\\",\\"completenessScore\\":98,\\"gaps\\":[],\\"guidance\\":\\"\\",\\"reason\\":\\"Complete.\\"}","usage":{"input_tokens":120,"output_tokens":28}}'
`);
    await fs.chmod(fakeAgy, 0o755);
    const provider = new AntigravityCliProvider({
      id: 'antigravity-cli:gemini-4-neon',
      label: 'Gemini 4 Neon',
      model: 'gemini-4-neon',
      binary: fakeAgy,
    });
    try {
      const res = await provider.draft([
        { role: 'system', content: 'Return JSON only.' },
        { role: 'user', content: 'Audit this reply.' },
      ], undefined, 256);
      assert.equal(res.type, 'message');
      const parsed = JSON.parse(res.text);
      assert.equal(parsed.verdict, 'approved');
      assert.equal(parsed.completenessScore, 98);
    } finally {
      await provider.close();
    }

    const msgs = catalogMessages({
      task: {
        id: 't-cat',
        objective: 'Build parser',
        workspaceKind: 'conversation',
        overseerGuidance: 'Replace TODO placeholders with real parsing code.',
      },
      history: [
        { seq: 1, type: 'model.response', data: { response: { type: 'message', text: '// TODO: stub' } } },
        { seq: 2, type: 'overseer.audited', data: { verdict: 'needs_work', reason: 'Stub detected' } },
        { seq: 3, type: 'model.response', data: { response: { type: 'message', text: 'Full parser implemented.' } } },
      ],
      tools: [],
      files: [],
    });
    const sysText = msgs.filter(m => m.role === 'system').map(m => m.content).join('\n');
    const asstTexts = msgs.filter(m => m.role === 'assistant').map(m => m.content);
    assert.doesNotMatch(sysText, /Replace TODO placeholders with real parsing code/);
    assert.match(msgs.filter(m => m.role === 'user').map(m => m.content).join('\n'), /Replace TODO placeholders with real parsing code/);
    assert.equal(asstTexts.some(t => t.includes('// TODO: stub')), false);
    assert.equal(asstTexts.some(t => t.includes('Full parser implemented.')), true);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('Runtime isolates per-file INVALID_TOOL errors in multi-file repo.write batches so valid writes still land', async () => {
  const dir = await fs.mkdtemp(path.join(tmpdir(), 'g0d-batch-iso-'));
  const workDir = path.join(dir, 'work');
  await fs.mkdir(workDir, { recursive: true });
  await fs.writeFile(path.join(workDir, 'a.mjs'), 'export const a = 0;\n');
  await fs.writeFile(path.join(workDir, 'b.mjs'), 'export const b = 0;\n');
  await fs.writeFile(path.join(workDir, 'c.mjs'), 'export const c = 0;\n');

  let turnIdx = 0;
  const stub = {
    id: 'stub-batch',
    label: 'Stub Batch',
    available: true,
    capabilities: { tools: true, nativeTools: true, portableContext: true, nativeToolReplay: false, toolNames: ['repo.write'], instructionRole: 'system' },
    async turn() {
      turnIdx += 1;
      if (turnIdx === 1) {
        return {
          type: 'tool',
          calls: [
            { id: 'w1', name: 'repo.write', args: { path: 'a.mjs', content: 'export const a = 1;\n' } },
            // Malformed 63-char expectedHash typo on File #2 — must NOT abort File #3!
            { id: 'w2', name: 'repo.write', args: { path: 'b.mjs', content: 'export const b = 2;\n', expectedHash: 'f'.repeat(63) } },
            { id: 'w3', name: 'repo.write', args: { path: 'c.mjs', content: 'export const c = 3;\n' } },
          ],
        };
      }
      if (turnIdx === 2) {
        return {
          type: 'tool',
          calls: [
            { id: 'w2-fix', name: 'repo.write', args: { path: 'b.mjs', content: 'export const b = 2;\n' } },
          ],
        };
      }
      return { type: 'message', text: 'All three files written.', finish: 'done' };
    },
    close() {},
  };

  const runtime = new Runtime({ dataDir: path.join(dir, 'data'), providers: new Map([['stub-batch', stub]]), startScheduler: false });
  try {
    const task = await runtime.createTask({
      title: 'Batch Isolation Test',
      objective: 'Update a.mjs, b.mjs, c.mjs',
      workspace: workDir,
      providers: ['stub-batch'],
      policy: { mode: 'ask', maxCalls: 6, maxAttempts: 0, learning: false },
      acceptance: { mode: 'owner' },
      permissionRules: [{ tool: '*', action: 'allow', reason: 'test' }],
    });
    const done = await runtime.run(task.id);
    // Owner-acceptance tasks complete into waiting_input after the final finish="done" turn (turnIdx === 3).
    assert.equal(done.status, 'waiting_input');
    assert.equal(turnIdx, 3);
    assert.equal(await fs.readFile(path.join(workDir, 'a.mjs'), 'utf8'), 'export const a = 1;\n');
    assert.equal(await fs.readFile(path.join(workDir, 'b.mjs'), 'utf8'), 'export const b = 2;\n');
    assert.equal(await fs.readFile(path.join(workDir, 'c.mjs'), 'utf8'), 'export const c = 3;\n');
    const events = runtime.store.getEvents(task.id);
    assert.ok(events.some(e => e.type === 'tool.completed' && e.data?.operationId === `${task.id}:w2` && e.data?.result?.error?.code === 'INVALID_TOOL'));

    // Security regression: a prior recoverable INVALID_TOOL in a batch MUST NEVER mask a subsequent non-recoverable PATH_DENIED!
    const secStub = {
      id: 'stub-sec-batch',
      label: 'Stub Sec Batch',
      available: true,
      capabilities: { tools: true, nativeTools: true, portableContext: true, nativeToolReplay: false, toolNames: ['repo.write'], instructionRole: 'system' },
      async turn() {
        return {
          type: 'tool',
          calls: [
            { id: 's1', name: 'repo.write', args: { path: 'a.mjs', content: 'export const a = 2;\n' } },
            { id: 's2', name: 'repo.write', args: { path: 'b.mjs', content: 'export const b = 9;\n', expectedHash: 'f'.repeat(63) } },
            { id: 's3', name: 'repo.write', args: { path: '../escape.mjs', content: 'pwned\n' } },
          ],
        };
      },
      close() {},
    };
    const secRuntime = new Runtime({ dataDir: path.join(dir, 'sec-data'), providers: new Map([['stub-sec-batch', secStub]]), startScheduler: false });
    try {
      const secTask = await secRuntime.createTask({
        title: 'Security Non-Masking Test',
        objective: 'Attempt traversal after recoverable error',
        workspace: workDir,
        providers: ['stub-sec-batch'],
        policy: { mode: 'adaptive', maxCalls: 4, maxAttempts: 4, learning: false },
        acceptance: { mode: 'owner' },
        permissionRules: [{ tool: '*', action: 'allow', reason: 'test' }],
      });
      const blocked = await secRuntime.run(secTask.id);
      assert.equal(blocked.status, 'blocked');
      assert.equal(blocked.blocker?.code, 'PATH_DENIED');
    } finally {
      await secRuntime.close();
    }
  } finally {
    await runtime.close();
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('Round 2 regressions: all CLI bridges expose .draft(), forkTask preserves initialSnapshot diff, and GET /api/tasks/:id degrades gracefully on SNAPSHOT_LIMIT', async () => {
  const { CodexProvider, ClaudeCodeProvider, GeminiCliProvider, CopilotCliProvider } = await import('../src/providers.mjs');
  const { fileDiff } = await import('../src/workspaces.mjs');
  for (const Cls of [CodexProvider, ClaudeCodeProvider, GeminiCliProvider, CopilotCliProvider]) {
    const inst = new Cls({});
    assert.equal(typeof inst.draft, 'function', `${Cls.name} must implement .draft()`);
    await inst.close();
  }

  const dir = await fs.mkdtemp(path.join(tmpdir(), 'g0d-fork-snap-'));
  const workDir = path.join(dir, 'work');
  await fs.mkdir(workDir, { recursive: true });
  await fs.writeFile(path.join(workDir, 'app.js'), 'export const v = 1;\n');
  const app = await createApp({ dataDir: path.join(dir, 'data'), auth: false, cliDiscovery: { probes: [] }, startScheduler: false });
  try {
    const task = await app.runtime.createTask({
      title: 'Fork Diff Test',
      objective: 'Edit app.js',
      workspace: workDir,
      providers: ['scripted-primary'],
      acceptance: { mode: 'owner' },
    });
    // Edit workspace file before forking
    await fs.writeFile(path.join(workDir, 'app.js'), 'export const v = 2;\n');
    const forked = await app.runtime.forkTask(task.id);
    const forkedSnap = await app.runtime.snapshotTask(forked.id);
    const diff = fileDiff(forked.initialSnapshot.files, forkedSnap.files);
    assert.equal(diff.length, 1);
    assert.equal(diff[0].path, 'app.js');
    assert.equal(diff[0].before, 'export const v = 1;\n');
    assert.equal(diff[0].after, 'export const v = 2;\n');

    // Oversized file (>1 MiB) must NOT brick GET /api/tasks/:id with 400
    await fs.writeFile(path.join(forked.workspace, 'bundle.js'), 'x'.repeat(1200 * 1024));
    const res = await dispatch(app, { method: 'GET', url: `/api/tasks/${forked.id}` });
    assert.equal(res.status, 200);
    assert.equal(res.json.task.id, forked.id);
    assert.ok(res.json.snapshotWarning, 'Should include snapshotWarning instead of failing with HTTP 400');
  } finally {
    await app.close();
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('AntigravityCliProvider keeps KV-cache warm across probeProgress/overseerGuidance updates and classifies quota_exhausted vs transient rate_limit with retryAfterMs', async () => {
  const { diagnoseIncident } = await import('../src/routing.mjs');
  assert.deepEqual(diagnoseIncident({ code: 'quota_exhausted', retryable: true }), { category: 'transport', route: true });
  assert.deepEqual(diagnoseIncident({ code: 'rate_limit', retryable: true }), { category: 'transport', route: true });

  const dir = await fs.mkdtemp(path.join(tmpdir(), 'g0d-agy-quota-'));
  try {
    const argLog = path.join(dir, 'args.log');
    const fakeAgy = path.join(dir, 'fake-agy');
    await fs.writeFile(fakeAgy, `#!/bin/sh
echo "$*" >> "${argLog}"
cat > /dev/null
if [ "$FAKE_MODE" = "quota" ]; then
  echo "error: Third-party quota reached. Please switch to Gemini models. Resets in 49m23s." >&2
  exit 3
fi
if [ "$FAKE_MODE" = "429" ]; then
  echo "error: HTTP 429 too many requests" >&2
  exit 1
fi
printf '%s\\n' '{"conversation_id":"conv-warm-1","status":"SUCCESS","response":"{\\"type\\":\\"message\\",\\"calls\\":[],\\"text\\":\\"ok\\",\\"finish\\":\\"done\\"}","usage":{"input_tokens":100,"output_tokens":20,"cache_read_tokens":80}}'
`);
    await fs.chmod(fakeAgy, 0o755);

    // 1. Warm KV-cache survives probeProgress and overseerGuidance changes
    const pWarm = new AntigravityCliProvider({ binary: fakeAgy, model: 'gemini-4-neon-medium' });
    try {
      await pWarm.turn({
        task: { id: 't-warm', objective: 'Fix bugs', calls: 1, contractVersion: 1, recoveries: 0 },
        history: [{ seq: 1, type: 'user.message', data: { text: 'Fix bugs' } }],
        tools: [], files: [],
      }, { privacy: { localOnly: false } });
      await pWarm.turn({
        task: {
          id: 't-warm', objective: 'Fix bugs', calls: 2, contractVersion: 1, recoveries: 0,
          overseerGuidance: 'Check edge case 2', probeProgress: { passed: 10, total: 12, highWater: 10 },
        },
        history: [
          { seq: 1, type: 'user.message', data: { text: 'Fix bugs' } },
          { seq: 2, type: 'tool.completed', data: { name: 'repo.write' } },
        ],
        tools: [], files: [],
      }, { privacy: { localOnly: false } });
      const lines = (await fs.readFile(argLog, 'utf8')).trim().split('\n');
      assert.equal(lines.length, 2);
      assert.equal(lines[0].includes('--conversation'), false);
      assert.equal(lines[1].includes('--conversation conv-warm-1'), true, 'Expected warm --conversation reuse across overseerGuidance/probeProgress delta');
    } finally {
      await pWarm.close();
    }

    // 2. Hard quota exhaustion sets code=quota_exhausted & retryAfterMs=300000 for instant failover
    const fakeQuota = path.join(dir, 'fake-agy-quota');
    await fs.writeFile(fakeQuota, `#!/bin/sh\ncat > /dev/null\necho "error: Third-party quota reached. Please switch to Gemini models. Resets in 49m23s." >&2\nexit 3\n`);
    await fs.chmod(fakeQuota, 0o755);
    const pQuota = new AntigravityCliProvider({ binary: fakeQuota, model: 'claude-sonnet-5-5-medium' });
    try {
      await assert.rejects(
        () => pQuota.turn({ task: { id: 't-q', objective: 'Hi' }, history: [], tools: [], files: [] }, { privacy: { localOnly: false } }),
        err => err?.code === 'quota_exhausted' && err?.retryable === true && err?.retryAfterMs === 300000 && /Resets in 49m23s/i.test(err.message)
      );
    } finally {
      await pQuota.close();
    }

    // 3. Transient 429 sets code=rate_limit & retryAfterMs=2500
    const fake429 = path.join(dir, 'fake-agy-429');
    await fs.writeFile(fake429, `#!/bin/sh\ncat > /dev/null\necho "error: HTTP 429 too many requests" >&2\nexit 1\n`);
    await fs.chmod(fake429, 0o755);
    const p429 = new AntigravityCliProvider({ binary: fake429, model: 'gemini-4-neon-medium' });
    try {
      await assert.rejects(
        () => p429.turn({ task: { id: 't-r', objective: 'Hi' }, history: [], tools: [], files: [] }, { privacy: { localOnly: false } }),
        err => err?.code === 'rate_limit' && err?.retryable === true && err?.retryAfterMs === 2500
      );
    } finally {
      await p429.close();
    }
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});
