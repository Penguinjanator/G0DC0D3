import http from 'node:http';
import { randomBytes, randomUUID } from 'node:crypto';
import { networkLocked, prepareOutboundRequest, checkTargetScope } from './privacy.mjs';
import { redactCredentialOutput, runCommand } from './runner.mjs';

// Only these built-in profiles. Neither the client nor the workspace chooses an upstream URL.
const supported = ['venice', 'openrouter'];
const denied = () => Object.assign(new Error('Project API access requires an enabled saved connection, Shell network and approval for this chat.'), { code: 'PROJECT_ACCESS_REQUIRED', noEffect: true });
const fields = new Set(['model', 'messages', 'temperature', 'max_tokens', 'max_completion_tokens', 'top_p', 'stop', 'stream', 'response_format', 'tools', 'tool_choice', 'seed', 'frequency_penalty', 'presence_penalty']);
const veniceFields = new Set([...fields, 'venice_parameters']);
const safeVeniceParams = new Set(['include_venice_system_prompt', 'strip_thinking_response']);

async function boundedText(stream, limit) {
  const chunks = [];
  let size = 0;
  for await (const bytes of stream) {
    size += bytes.length;
    if (size > limit) throw new Error('Payload too large');
    chunks.push(bytes);
  }
  return Buffer.concat(chunks).toString('utf8');
}

export function createProjectConnections({ profiles, savedKeys, disabledProfiles, providers = null, getHttpProviderCredential = null, fetchImpl = globalThis.fetch }) {
  // Grants and approval bindings never survive a restart, provider change or privacy tightening.
  const grants = new Map();
  const revisions = new Map(supported.map(name => [name, randomUUID()]));
  const resolveKey = name => {
    const saved = savedKeys.get(name);
    if (saved) return saved;
    const envKey = profiles[name]?.apiKeyEnv ? String(process.env[profiles[name].apiKeyEnv] || '').trim() : '';
    if (envKey) return envKey;
    const targetEndpoint = profiles[name]?.endpoint?.replace(/\/$/, '');
    if (providers && getHttpProviderCredential && targetEndpoint) {
      for (const item of providers.values()) {
        if (!item || item.available === false || item.closed) continue;
        if (String(item.baseUrl || '').replace(/\/$/, '') === targetEndpoint) {
          const cred = getHttpProviderCredential(item);
          if (cred) return cred;
        }
      }
    }
    return '';
  };
  function available(task, name, privacy, includeOffline = false) {
    return Boolean(task?.id && supported.includes(name) && resolveKey(name) && !disabledProfiles.has(name)
      && !task.fixtureId && !task.crewMember && !task.parentTaskId && !task.planMode && task.status !== 'cancelled'
      && task.execution?.enabled && (includeOffline || (task.execution.network && task.execution.projectApi === true)) && privacy && !networkLocked(privacy)
      && !privacy.strictZdr && !privacy.scopeAllow?.length && !privacy.scopeDeny?.length);
  }
  function revoke(taskId = null, provider = null) {
    for (const [key, grant] of grants) {
      if ((taskId && taskId !== grant.taskId) || (provider && provider !== grant.name)) continue;
      grants.delete(key);
      grant.controller.abort();
    }
    if (!taskId) for (const name of supported) {
      if (!provider || provider === name) revisions.set(name, randomUUID());
    }
  }
  function list(task, privacy, { includeOffline = false } = {}) {
    return supported.filter(name => available(task, name, privacy, includeOffline)).map(name => ({
      name, label: profiles[name].label, granted: grants.has(`${task.id}:${name}`),
    }));
  }
  function request(task, name, privacy) {
    if (!available(task, name, privacy) || grants.has(`${task.id}:${name}`)) return null;
    return { kind: 'project_connection', connection: name, connectionRevision: revisions.get(name),
      reason: `Allow project commands to send data to ${profiles[name].label} and spend API credits in this chat until you revoke access or quit Godmode? The saved key stays in Godmode. Shell approvals still apply.` };
  }
  function prepareGrant(task, approval, privacy) {
    const name = approval.connection;
    if (!available(task, name, privacy) || approval.args?.connection !== name || approval.connectionRevision !== revisions.get(name)) throw denied();
    return () => {
      revoke(task.id, name);
      grants.set(`${task.id}:${name}`, { taskId: task.id, name, controller: new AbortController() });
    };
  }

  // One short-lived authenticated loopback listener per opted-in command or background daemon.
  // Never forward arbitrary headers or upstream errors; real API keys never enter child env.
  /** @param {{ signal?: AbortSignal | null, outbound?: import('./web-fetch.mjs').WebOptions & { getPrivacy?: Function } }} [options] */
  async function acquire(task, name, options = {}) {
    const { signal = null, outbound } = options;
    const grant = grants.get(`${task.id}:${name}`);
    const privacy = () => outbound?.getPrivacy?.() || outbound?.privacy;
    if (!grant || !available(task, name, privacy())) throw denied();
    const profile = profiles[name];
    const url = profile.endpoint + '/chat/completions';
    const token = randomBytes(32).toString('hex');
    const lifetime = new AbortController();
    const stop = AbortSignal.any([lifetime.signal, grant.controller.signal, signal, outbound?.policySignal].filter(Boolean));
    let active = 0;
    const server = http.createServer(async (req, res) => {
      const fail = (status, message) => {
        if (!res.destroyed && !res.headersSent) res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify({ error: { message } }));
      };
      if (stop.aborted || req.headers.origin || req.headers.authorization !== 'Bearer ' + token) return fail(403, 'Access denied');
      const isModelsGet = req.method === 'GET' && (req.url === '/v1/models' || req.url?.startsWith('/v1/models?'));
      const isChatPost = req.method === 'POST' && req.url === '/v1/chat/completions';
      if (!isModelsGet && !isChatPost) return fail(404, 'Only GET /v1/models and POST /v1/chat/completions are available');
      if (active >= 4) return fail(429, 'Too many concurrent requests');
      active++;
      const client = new AbortController();
      res.once('close', () => client.abort());
      try {
        const policy = privacy();
        const key = resolveKey(name);
        if (isModelsGet) {
          const modelsUrl = profile.endpoint + '/models';
          if (stop.aborted || !key || !available(task, name, policy) || !checkTargetScope(modelsUrl, policy).allowed) return fail(403, 'Access revoked');
          const response = await fetchImpl(modelsUrl, { method: 'GET', redirect: 'error',
            headers: { authorization: 'Bearer ' + key },
            signal: AbortSignal.any([stop, client.signal, AbortSignal.timeout(30000)]) });
          if (!response.ok) {
            await response.body?.cancel();
            return fail(response.status >= 400 ? response.status : 502, 'Provider rejected the request');
          }
          const output = await boundedText(response.body, 4 * 1024 * 1024);
          if (stop.aborted || output.includes(key) || JSON.stringify(JSON.parse(output)).includes(key)) return fail(502, 'Response withheld');
          res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }).end(output);
          return;
        }
        const body = JSON.parse(await boundedText(req, 4 * 1024 * 1024));
        const allowedFields = name === 'venice' ? veniceFields : fields;
        if (!body || typeof body.model !== 'string' || !body.model.trim() || !Array.isArray(body.messages)
          || body.stream || Object.keys(body).some(k => !allowedFields.has(k))) return fail(400, 'Use non-streaming chat completions with model and messages');
        if (body.venice_parameters !== undefined) {
          const vp = body.venice_parameters;
          if (!vp || typeof vp !== 'object' || Array.isArray(vp)
            || Object.keys(vp).some(k => !safeVeniceParams.has(k) || typeof vp[k] !== 'boolean')) {
            return fail(400, 'venice_parameters supports boolean include_venice_system_prompt and strip_thinking_response only');
          }
        }
        if (stop.aborted || !key || !available(task, name, policy) || !checkTargetScope(url, policy).allowed) return fail(403, 'Access revoked');
        const payload = prepareOutboundRequest({ id: 'project:' + name, kind: 'http', protocol: profile.protocol, baseUrl: profile.endpoint }, body,
          { ...outbound, privacy: policy, extraSecrets: [...(outbound?.extraSecrets || []), key, token] });
        const json = JSON.stringify(payload);
        if (json.includes(token) || json.includes(key)) return fail(400, 'Remove credentials from the request body');
        const response = await fetchImpl(url, { method: 'POST', redirect: 'error',
          headers: { 'content-type': 'application/json', authorization: 'Bearer ' + key },
          body: json, signal: AbortSignal.any([stop, client.signal, AbortSignal.timeout(120000)]) });
        if (!response.ok) {
          await response.body?.cancel();
          return fail(response.status >= 400 ? response.status : 502, 'Provider rejected the request');
        }
        const output = await boundedText(response.body, 8 * 1024 * 1024);
        if (stop.aborted || output.includes(key) || JSON.stringify(JSON.parse(output)).includes(key)) return fail(502, 'Response withheld');
        res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }).end(output);
      } catch { fail(502, 'Project API request failed'); }
      finally { active--; }
    });
    server.maxConnections = 12;
    server.requestTimeout = 15000;
    server.headersTimeout = 10000;
    let closed = false;
    const close = () => {
      if (closed) return;
      closed = true;
      lifetime.abort();
      try { server.close(); } catch {}
      try { server.closeAllConnections(); } catch {}
    };
    try {
      await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(0, '127.0.0.1', () => resolve(undefined));
      });
      if (stop.aborted) {
        close();
        throw denied();
      }
      stop.addEventListener('abort', close, { once: true });
      const processEnv = { [profile.apiKeyEnv]: token, [name.toUpperCase() + '_BASE_URL']: `http://127.0.0.1:${server.address().port}/v1` };
      return { processEnv, token, signal: stop, close };
    } catch (err) {
      close();
      throw err;
    }
  }

  async function run(task, args, { signal, outbound }) {
    const privacy = () => outbound?.getPrivacy?.() || outbound?.privacy;
    const proxy = await acquire(task, args.connection, { signal, outbound });
    try {
      const result = await runCommand(task, args, { signal: proxy.signal, processEnv: proxy.processEnv, privacy: privacy(), authenticateGh: false });
      for (const field of ['stdout', 'stderr']) result[field] = redactCredentialOutput(result[field], [proxy.token], { truncated: result.truncated });
      return result;
    } finally {
      proxy.close();
    }
  }
  return { list, request, prepareGrant, revoke, acquire, run };
}
