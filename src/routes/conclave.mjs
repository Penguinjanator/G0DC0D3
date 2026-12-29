import { localHarnessInstalls } from '../provider-connections.mjs';
import { nativeApps, nativeAvailable } from '../native-session-cli.mjs';
import { classifyProviderZdr } from '../privacy.mjs';
import { createConversationTask } from '../workspaces.mjs';
import { CONCLAVE_WORKFLOWS, resolveConclaveWorkflow } from '../conclave-workflows.mjs';
import { CONCLAVE_PLAYBOOKS } from '../conclave-orchestrator.mjs';

const VALID_CONCLAVE_MODES = new Set(['parallel', 'critique', 'debate', 'race']);
const MAX_CONCLAVE_MISSION_CHARS = 16000;

function decodeSlugParam(raw) {
  try {
    return decodeURIComponent(raw);
  } catch {
    throw Object.assign(new Error('Invalid URL-encoded identifier.'), { code: 'INVALID_SLUG', status: 400 });
  }
}

export async function handleConclaveRoutes({ req, res, url, readBody, send, runtime, dataDir, loadSelected, publicTask, cliDiscovery, cliConnections }) {
  if (req.method === 'POST' && url.pathname === '/api/conclave/plan-usage') {
    await readBody(req, 1024);
    const usage = await runtime.nativeSessions.planUsage();
    runtime.recordConclavePlanUsage?.(usage);
    send(res, 200, { usage });
    return true;
  }
  if (req.method === 'GET' && url.pathname === '/api/conclave/quotas') {
    const refresh = url.searchParams.get('refresh') === '1' || url.searchParams.get('refresh') === 'true';
    send(res, 200, await runtime.getConclaveQuotas({ refresh }));
    return true;
  }
  if (req.method === 'PATCH' && url.pathname === '/api/conclave/quotas') {
    const body = await readBody(req, 8192);
    runtime.updateConclaveQuotaPolicy(body);
    send(res, 200, await runtime.getConclaveQuotas({ refresh: false }));
    return true;
  }
  if (req.method === 'POST' && url.pathname === '/api/conclave/quotas/refresh') {
    await readBody(req, 1024);
    send(res, 200, await runtime.getConclaveQuotas({ refresh: true }));
    return true;
  }
  if (req.method === 'GET' && url.pathname === '/api/conclave/playbooks') {
    send(res, 200, { playbooks: CONCLAVE_PLAYBOOKS });
    return true;
  }
  if (req.method === 'GET' && url.pathname === '/api/conclave/harnesses') {
    const installed = await localHarnessInstalls(cliDiscovery);
    const allowed = runtime._privacyFilteredProviders();
    const providers = [...runtime.providers.values()];
    const harnesses = [...nativeApps].map(([kind, name]) => {
      const id = kind === 'codex' ? 'codex-cli' : kind === 'claude' ? 'claude-code' : kind;
      const matches = providers.filter(p => p.kind === kind && !p.closed);
      const permitted = matches.filter(p => allowed.has(p.id));
      const status = permitted.some(nativeAvailable) ? 'ready'
        : matches.length && !permitted.length ? 'restricted'
        : matches.length || (installed[id].cli && cliConnections.cachedReady(id) === false) ? 'unavailable'
        : installed[id].cli ? 'detected' : installed[id].desktop ? 'desktop' : 'missing';
      return { id, name, status };
    });
    const otherTools = Object.entries({ lms: 'LM Studio', ollama: 'Ollama', hermes: 'Hermes',
      'grok-cli': 'Grok', 'gemini-cli': 'Gemini CLI', 'copilot-cli': 'GitHub Copilot' })
      .filter(([id]) => installed[id].cli || installed[id].desktop).map(([, name]) => name);
    send(res, 200, { harnesses, otherTools });
    return true;
  }
  const apps = url.pathname.match(/^\/api\/tasks\/([^/]+)\/conclave\/apps$/);
  if (apps && (req.method === 'GET' || req.method === 'POST')) {
    const id = decodeSlugParam(apps[1]);
    if (req.method === 'GET' && url.searchParams.has('history'))
      send(res, 200, await runtime.nativeSessions.history(id, url.searchParams.get('session')));
    else if (req.method === 'GET') send(res, 200, await runtime.nativeSessions.view(id, url.searchParams.get('session')));
    else send(res, 200, await runtime.nativeSessions.action(id, await readBody(req, 96 * 1024)));
    return true;
  }
  if (req.method === 'GET' && url.pathname === '/api/conclave/workflows') {
    const providers = [...runtime._privacyFilteredProviders().values()]
      .filter(p => p.available !== false && !p.closed && p.kind !== 'scripted')
      .map(p => ({
        id: p.id, label: p.label || p.model || p.id,
        source: p.kind === 'acp' ? 'ACP' : ['codex', 'claude'].includes(p.kind) || p.kind?.endsWith('-cli') ? 'CLI'
          : classifyProviderZdr(p).localOnly ? 'Local' : 'API',
      }));
    send(res, 200, { workflows: CONCLAVE_WORKFLOWS, providers });
    return true;
  }
  if (req.method === 'GET' && url.pathname === '/api/conclave/roster') {
    send(res, 200, await runtime.getConclaveRoster());
    return true;
  }
  if (req.method === 'POST' && url.pathname === '/api/conclave/roster') {
    send(res, 201, await runtime.saveConclaveAgent(await readBody(req)));
    return true;
  }
  if (req.method === 'POST' && url.pathname === '/api/conclave/stats/preview') {
    send(res, 200, await runtime.previewConclaveStats(await readBody(req)));
    return true;
  }
  if (req.method === 'POST' && url.pathname === '/api/conclave/cast') {
    const body = await readBody(req);
    const ac = new AbortController();
    const onClose = () => { if (!res.writableEnded) ac.abort(); };
    res.on?.('close', onClose);
    try {
      send(res, 200, await runtime.castConclavePersonas(body, { signal: ac.signal }));
    } finally {
      res.off?.('close', onClose);
    }
    return true;
  }
  const rosterDelMatch = req.method === 'DELETE' && url.pathname.match(/^\/api\/conclave\/roster\/([^/]+)$/);
  if (rosterDelMatch) {
    send(res, 200, await runtime.deleteConclaveAgent(decodeSlugParam(rosterDelMatch[1])));
    return true;
  }
  if (req.method === 'GET' && url.pathname === '/api/conclave/formations') {
    send(res, 200, { formations: runtime.getConclaveFormations() });
    return true;
  }
  if (req.method === 'POST' && url.pathname === '/api/conclave/formations') {
    send(res, 201, runtime.saveConclaveFormation(await readBody(req)));
    return true;
  }
  const formDelMatch = req.method === 'DELETE' && url.pathname.match(/^\/api\/conclave\/formations\/([^/]+)$/);
  if (formDelMatch) {
    send(res, 200, runtime.deleteConclaveFormation(decodeSlugParam(formDelMatch[1])));
    return true;
  }
  if (req.method === 'GET' && url.pathname === '/api/conclave/leaderboard') {
    send(res, 200, runtime.getConclaveLeaderboard());
    return true;
  }
  if (req.method === 'POST' && url.pathname === '/api/conclave/run') {
    const body = resolveConclaveWorkflow(await readBody(req, 4 * 1024 * 1024));
    const rawMission = typeof body.mission === 'string' ? body.mission.trim() : '';
    const cleanMission = rawMission.slice(0, MAX_CONCLAVE_MISSION_CHARS);
    const safeMode = typeof body.mode === 'string' && VALID_CONCLAVE_MODES.has(body.mode.trim()) ? body.mode.trim() : 'parallel';
    const safeFormationName = typeof body.formationName === 'string' ? body.formationName.trim().slice(0, 80) : '';
    let taskId = typeof body.taskId === 'string' && body.taskId.trim() ? body.taskId.trim() : null;
    let recordUserMessage = true;
    if (!taskId) {
      if (!cleanMission) throw Object.assign(new Error('Conclave mission prompt is required.'), { code: 'INVALID_CONCLAVE', status: 400 });
      const personaProvIds = (Array.isArray(body.personas)
        ? body.personas.map(p => (typeof p?.providerId === 'string' ? p.providerId.trim() : '')).filter(Boolean)
        : []).concat(body.synthesisProviderId || []);
      const explicitProviderIds = Array.isArray(body.providerIds)
        ? body.providerIds.map(id => (typeof id === 'string' ? id.trim() : '')).filter(Boolean)
        : [];
      const baseIds = explicitProviderIds.length
        ? explicitProviderIds
        : [...runtime._privacyFilteredProviders().values()].filter(p => p.available !== false && !p.closed && p.kind !== 'scripted').map(p => p.id);
      // Pinning a specialist must not silently make it the default lead on a new chat.
      const primary = body.workflowId && baseIds.length ? [baseIds[0]] : [];
      const requestedIds = [...new Set([...primary, ...personaProvIds, ...baseIds])];
      if (!requestedIds.length) throw Object.assign(new Error('Connect at least one AI provider in Settings → Models before launching a Conclave.'), { code: 'NO_PROVIDER', status: 400 });
      await loadSelected(requestedIds);
      const allowedProviders = runtime._privacyFilteredProviders();
      const disallowed = [...new Set([...personaProvIds, ...explicitProviderIds])].filter(pid => {
        const p = allowedProviders.get(pid);
        return !p || p.available === false || p.closed;
      });
      if (disallowed.length) {
        throw Object.assign(
          new Error(`Selected specialist model(s) unavailable or blocked by privacy settings: ${disallowed.join(', ')}`),
          { code: 'PROVIDER_UNAVAILABLE', status: 400 }
        );
      }
      const title = ((safeFormationName ? `${safeFormationName}: ` : '✦ Conclave: ') + (cleanMission.slice(0, 56) || 'Multi-Agent Mission')).slice(0, 200);
      const created = await createConversationTask(runtime, dataDir, {
        title,
        objective: `✦ Conclave (${body.workflowId ? safeFormationName : safeMode}): ${cleanMission}`,
        providerIds: requestedIds.slice(0, 6),
      });
      taskId = created.id;
      recordUserMessage = false;
    } else if (Array.isArray(body.personas) && body.personas.length) {
      if (!cleanMission) throw Object.assign(new Error('Conclave mission prompt is required.'), { code: 'INVALID_CONCLAVE', status: 400 });
      // Validate task eligibility & explicit per-card model choices BEFORE mutating task.providers
      const existingTask = runtime.getTask(taskId);
      if (existingTask.crewMember) throw Object.assign(new Error('Control crew workers through their parent conversation.'), { code: 'CREW_MEMBER', status: 400 });
      if (existingTask.status === 'cancelled') throw Object.assign(new Error('Cancelled tasks cannot run a Conclave.'), { code: 'TASK_TERMINAL', status: 409 });
      if (runtime.runs.has(taskId) || ['queued', 'running'].includes(existingTask.status)) {
        throw Object.assign(new Error('This task is already running — wait for it to finish or pause it before launching a new Conclave.'), { code: 'TASK_BUSY', status: 409 });
      }
      const explicitIds = [...new Set(
        body.personas
          .map(p => (typeof p?.providerId === 'string' ? p.providerId.trim() : ''))
          .filter(Boolean).concat(body.synthesisProviderId || [])
      )];
      if (explicitIds.length) {
        await loadSelected(explicitIds);
        const allowedProviders = runtime._privacyFilteredProviders();
        const disallowed = explicitIds.filter(pid => {
          const p = allowedProviders.get(pid);
          return !p || p.available === false || p.closed;
        });
        if (disallowed.length) {
          throw Object.assign(
            new Error(`Selected specialist model(s) unavailable or blocked by privacy settings: ${disallowed.join(', ')}`),
            { code: 'PROVIDER_UNAVAILABLE', status: 400 }
          );
        }
        runtime.store.updateTask(taskId, current => {
          const merged = [...new Set([...(Array.isArray(current.providers) ? current.providers : []), ...explicitIds])];
          current.providers = merged;
          return current;
        });
      }
    }
    const started = runtime.startConclaveRun(taskId, { ...body, mission: cleanMission, mode: safeMode, formationName: safeFormationName }, { recordUserMessage });
    send(res, 202, { ok: true, task: publicTask(started.task, runtime), mode: started.mode, agents: started.agents, conclave: runtime.getConclaveState(taskId) });
    return true;
  }
  return false;
}
