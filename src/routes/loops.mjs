import { promises as fs, constants as fsConstants } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { isLoopbackUrl, isPrivateLanUrl } from '../privacy.mjs';
import {
  DREAM_PRESETS,
  probeHardwareProfile,
  recommendLocalDreamModels,
} from '../dream.mjs';
import { updateLocalInferenceSettings } from '../local-inference-policy.mjs';
import { listLoopRuns, controlLoop, pauseAllLoops } from '../loop-controls.mjs';

import { findWindowsExecutableSync, resolveSpawnTarget } from '../win-native.mjs';

async function pathExists(p, executable = false) {
  if (!p) return false;
  try {
    const mode = process.platform === 'win32'
      ? (executable ? fsConstants.R_OK : fsConstants.F_OK)
      : (executable ? fsConstants.X_OK : fsConstants.F_OK);
    await fs.access(p, mode);
    return true;
  } catch {
    return false;
  }
}

function safeSpawnDetached(cmd, args) {
  try {
    const target = resolveSpawnTarget(cmd, args);
    const child = spawn(target.command, target.args, { detached: true, stdio: 'ignore', windowsHide: true });
    child.on('error', () => {});
    child.unref();
    return true;
  } catch {
    return false;
  }
}

async function detectInstalledLocalStacks() {
  const isMac = process.platform === 'darwin';
  const isWin = process.platform === 'win32';
  const home = os.homedir();
  const localAppData = process.env.LOCALAPPDATA || path.join(home, 'AppData', 'Local');
  const programFiles = process.env.ProgramFiles || 'C:\\Program Files';
  const ollamaCandidates = isMac
    ? [['/Applications/Ollama.app', false], ['/opt/homebrew/bin/ollama', true], ['/usr/local/bin/ollama', true]]
    : isWin
      ? [
          [findWindowsExecutableSync('ollama'), true],
          [path.join(localAppData, 'Programs', 'Ollama', 'ollama.exe'), true],
          [path.join(programFiles, 'Ollama', 'ollama.exe'), true],
        ].filter(([p]) => Boolean(p))
      : [['/usr/local/bin/ollama', true], ['/usr/bin/ollama', true]];
  const lmStudioCandidates = isMac
    ? ['/Applications/LM Studio.app']
    : isWin
      ? [
          path.join(localAppData, 'Programs', 'LM Studio', 'LM Studio.exe'),
          path.join(localAppData, 'LM-Studio', 'LM Studio.exe'),
          path.join(programFiles, 'LM Studio', 'LM Studio.exe'),
        ]
      : [];
  const lmsCliCandidates = isWin
    ? [
        findWindowsExecutableSync('lms'),
        path.join(home, '.lmstudio', 'bin', 'lms.exe'),
        path.join(home, '.cache', 'lm-studio', 'bin', 'lms.exe'),
      ].filter(Boolean)
    : [
        path.join(home, '.lmstudio', 'bin', 'lms'),
        path.join(home, '.cache', 'lm-studio', 'bin', 'lms'),
        '/opt/homebrew/bin/lms',
        '/usr/local/bin/lms',
      ];
  let ollamaPath = null;
  for (const [p, isBin] of ollamaCandidates) {
    if (await pathExists(p, isBin)) { ollamaPath = p; break; }
  }
  let lmStudioPath = null;
  for (const p of lmStudioCandidates) {
    if (await pathExists(p, false)) { lmStudioPath = p; break; }
  }
  let lmsCliPath = null;
  for (const p of lmsCliCandidates) {
    if (await pathExists(p, true)) { lmsCliPath = p; break; }
  }
  return {
    ollamaInstalled: Boolean(ollamaPath),
    ollamaPath,
    lmStudioInstalled: Boolean(lmStudioPath),
    lmStudioPath,
    lmsCliInstalled: Boolean(lmsCliPath),
    lmsCliPath,
  };
}

function collectDiscoveredModels(discovered, registeredProviders) {
  const registeredKeys = new Set(
    (registeredProviders || []).map(p => String(p?.model || '').trim().toLowerCase())
  );
  const out = [];
  const seen = new Set();
  const pushModel = (stackId, stackName, baseUrl, rawModel) => {
    const m = String(typeof rawModel === 'string' ? rawModel : (rawModel?.model || rawModel?.id || '')).trim();
    if (!m) return;
    const key = `${stackId}:${m.toLowerCase()}`;
    if (seen.has(key) || registeredKeys.has(m.toLowerCase())) return;
    seen.add(key);
    out.push({ stackId, stackName, baseUrl, model: m, ...(rawModel?.loaded === true ? { loaded: true } : {}) });
  };
  // localProviders.discover() puts models in top-level discovered.models
  for (const item of (Array.isArray(discovered?.models) ? discovered.models : [])) {
    if (item?.alreadyRegistered) continue;
    pushModel(item?.stack || 'local', item?.stackName || 'Local', item?.baseUrl || '', item);
  }
  for (const stack of (discovered?.stacks || [])) {
    if (!stack?.reachable) continue;
    for (const rawModel of (stack.models || [])) {
      pushModel(stack.id, stack.name, stack.baseUrl, rawModel);
    }
  }
  out.sort((a, b) => Number(Boolean(b.loaded)) - Number(Boolean(a.loaded)));
  return out;
}

export async function handleLoopsRoutes({
  req,
  res,
  url,
  readBody,
  send,
  runtime,
  northStar,
  dreams,
  twin,
  autopilot,
  localProviders,
  localEngine,
  providers,
  dataDir,
}) {
  if (req.method === 'GET' && url.pathname === '/api/loops/overview') {
    const dreamSummary = dreams.summary();
    const schedSummary = runtime.getSchedulesSummary();
    const nsSummary = northStar.summary();
    const autopilotSummary = autopilot?.summary?.() || { running: 0, total: 0 };
    const activeCount = (dreamSummary.running || 0)
      + (nsSummary.running || 0)
      + (schedSummary.running || 0)
      + (autopilotSummary.running || 0);
    const lists = { dreams: dreams.listDreams(), schedules: runtime.listScheduledJobs(),
      northstar: northStar.listRuns(), autopilots: autopilot?.listTasks?.() || [] };
    send(res, 200, {
      ...lists,
      runs: listLoopRuns(lists),
      dreamSummary,
      presets: DREAM_PRESETS,
      schedulesSummary: schedSummary,
      northstarSummary: nsSummary,
      twin: twin.getState(),
      autopilotSummary,
      autopilotSettings: autopilot?.getSettings?.() || { defaultUseTwin: false, defaultDurationMinutes: 30 },
      activeCount,
      unreadReports: dreamSummary.unreadReports || 0,
      serverTime: new Date().toISOString(),
    });
    return true;
  }

  if (req.method === 'GET' && url.pathname === '/api/autopilot') {
    send(res, 200, {
      autopilots: autopilot?.listTasks?.() || [],
      summary: autopilot?.summary?.() || { running: 0, total: 0 },
      settings: autopilot?.getSettings?.() || { defaultUseTwin: false, defaultDurationMinutes: 30 },
    });
    return true;
  }

  if (req.method === 'GET' && url.pathname === '/api/autopilot/settings') {
    send(res, 200, { settings: autopilot?.getSettings?.() || { defaultUseTwin: false, defaultDurationMinutes: 30 } });
    return true;
  }

  if (req.method === 'PATCH' && url.pathname === '/api/autopilot/settings') {
    const body = await readBody(req);
    const settings = autopilot?.updateSettings?.(body) || { defaultUseTwin: false, defaultDurationMinutes: 30 };
    send(res, 200, { settings });
    return true;
  }

  if (req.method === 'POST' && url.pathname === '/api/loops/pause-all') {
    await readBody(req);
    const result = await pauseAllLoops({ runtime, autopilot, dreams, northStar });
    send(res, 200, {
      ...result,
      pausedDreams: result.paused.filter(r => r.kind === 'dream').map(r => r.id),
      pausedNorthStar: result.paused.filter(r => r.kind === 'northstar').map(r => r.id),
      pausedAutopilots: result.paused.filter(r => r.kind === 'autopilot').map(r => r.id),
      pausedSchedules: result.paused.filter(r => r.kind === 'schedule').map(r => r.id),
      dreamSummary: dreams.summary(),
      northstarSummary: northStar.summary(),
      autopilotSummary: autopilot?.summary?.() || { running: 0, total: 0 },
    });
    return true;
  }

  const controlMatch = req.method === 'POST' && url.pathname.match(/^\/api\/loops\/(autopilot|dream|northstar|schedule)\/([a-zA-Z0-9_-]{1,128})\/(pause|resume|stop|steer)$/);
  if (controlMatch) {
    const [, kind, id, action] = controlMatch;
    await controlLoop({ runtime, autopilot, dreams, northStar }, kind, id, action, await readBody(req));
    send(res, 200, { ok: true });
    return true;
  }

  if (req.method === 'GET' && url.pathname === '/api/dreams/hardware') {
    const customBaseUrl = String(url.searchParams.get('baseUrl') || '').trim();
    const [hardware, installedStacks, engineStatus] = await Promise.all([
      probeHardwareProfile({ dataDir }),
      detectInstalledLocalStacks(),
      localEngine ? localEngine.getStatus({ refresh: url.searchParams.get('refresh') === '1' }).catch(() => null) : null,
    ]);
    const discovered = localProviders
      ? await localProviders.discover({ customBaseUrl, privacy: runtime.getPrivacy().settings }).catch(() => null)
      : null;
    const registered = providers ? [...providers.values()] : [];
    const recommendation = recommendLocalDreamModels(hardware, discovered, registered);
    send(res, 200, {
      ...recommendation,
      installedStacks,
      localEngine: engineStatus,
      discoveredModels: collectDiscoveredModels(discovered, registered),
    });
    return true;
  }

  if (req.method === 'GET' && url.pathname === '/api/local-engine/status') {
    if (!localEngine) throw Object.assign(new Error('Local GPU engine is unavailable.'), { status: 503, code: 'ENGINE_UNAVAILABLE' });
    send(res, 200, await localEngine.getStatus({ refresh: url.searchParams.get('refresh') === '1' }));
    return true;
  }

  if (req.method === 'PATCH' && url.pathname === '/api/local-engine/settings') {
    if (!localEngine) throw Object.assign(new Error('Local GPU engine is unavailable.'), { status: 503, code: 'ENGINE_UNAVAILABLE' });
    const body = await readBody(req);
    const next = updateLocalInferenceSettings(runtime.store, body);
    // Persist the gate before stopping so a closing model cannot restart.
    const engine = next.enabled ? await localEngine.getStatus({ refresh: true }) : await localEngine.stop();
    send(res, 200, { enabled: engine.enabled, engine });
    return true;
  }

  if (req.method === 'POST' && url.pathname === '/api/local-engine/start') {
    if (!localEngine) throw Object.assign(new Error('Local GPU engine is unavailable.'), { status: 503, code: 'ENGINE_UNAVAILABLE' });
    const body = await readBody(req);
    req.setTimeout?.(0);
    res.setTimeout?.(0);
    const engine = await localEngine.start({ modelPath: body.modelPath, ctxSize: body.ctxSize });
    send(res, 200, { ok: true, engine, providerId: engine.activeModel?.providerId || '' });
    return true;
  }

  if (req.method === 'POST' && url.pathname === '/api/local-engine/stop') {
    if (!localEngine) throw Object.assign(new Error('Local GPU engine is unavailable.'), { status: 503, code: 'ENGINE_UNAVAILABLE' });
    await readBody(req);
    send(res, 200, { ok: true, engine: await localEngine.stop() });
    return true;
  }

  if (req.method === 'POST' && url.pathname.startsWith('/api/dreams/local/') && runtime.getPrivacy().settings.privateOnly) {
    throw Object.assign(new Error('Private mode blocks connections to external model servers. Use the built-in local engine.'), { status: 403 });
  }
  if (req.method === 'POST' && url.pathname === '/api/dreams/local/start-stack') {
    const body = await readBody(req);
    const stack = String(body.stack || 'ollama').trim().toLowerCase();
    const installed = await detectInstalledLocalStacks();
    if (stack === 'ollama') {
      if (!installed.ollamaInstalled) {
        throw Object.assign(new Error('Ollama is not installed on this machine yet. Install Ollama from ollama.com/download or via Homebrew, then click Rescan.'), { status: 400, code: 'OLLAMA_NOT_INSTALLED' });
      }
      if (process.platform === 'darwin' && installed.ollamaPath === '/Applications/Ollama.app') {
        safeSpawnDetached('open', ['-a', 'Ollama']);
      } else {
        safeSpawnDetached(installed.ollamaPath || 'ollama', ['serve']);
      }
      // Wait up to 5s for Ollama loopback API to respond
      let reachable = false;
      for (let i = 0; i < 10; i++) {
        await new Promise(r => setTimeout(r, 500));
        try {
          const r = await fetch('http://127.0.0.1:11434/api/tags', { signal: AbortSignal.timeout(700) });
          if (r.ok) { reachable = true; break; }
        } catch {}
      }
      const [hardware, discovered] = await Promise.all([
        probeHardwareProfile({ dataDir }),
        localProviders ? localProviders.discover({ privacy: runtime.getPrivacy().settings }).catch(() => null) : null,
      ]);
      const registered = providers ? [...providers.values()] : [];
      const recommendation = recommendLocalDreamModels(hardware, discovered, registered);
      send(res, 200, {
        ok: true,
        stack: 'ollama',
        launched: true,
        reachable,
        recommendation: {
          ...recommendation,
          installedStacks: installed,
          discoveredModels: collectDiscoveredModels(discovered, registered),
        },
      });
      return true;
    }
    if (stack === 'lmstudio') {
      if (!installed.lmStudioInstalled && !installed.lmsCliInstalled) {
        const hint = process.platform === 'win32'
          ? 'LM Studio is not installed on this machine yet. Install LM Studio from lmstudio.ai, then click Rescan.'
          : 'LM Studio is not installed in /Applications.';
        throw Object.assign(new Error(hint), { status: 400, code: 'LMSTUDIO_NOT_INSTALLED' });
      }
      if (installed.lmsCliInstalled) {
        safeSpawnDetached(installed.lmsCliPath, ['server', 'start']);
      } else if (process.platform === 'win32' && installed.lmStudioPath) {
        safeSpawnDetached(installed.lmStudioPath, []);
      } else {
        safeSpawnDetached('open', ['-a', 'LM Studio']);
      }
      let reachable = false;
      for (let i = 0; i < 8; i++) {
        await new Promise(r => setTimeout(r, 500));
        try {
          const r = await fetch('http://127.0.0.1:1234/v1/models', { signal: AbortSignal.timeout(700) });
          if (r.ok) { reachable = true; break; }
        } catch {}
      }
      const [hardware, discovered] = await Promise.all([
        probeHardwareProfile({ dataDir }),
        localProviders ? localProviders.discover({ privacy: runtime.getPrivacy().settings }).catch(() => null) : null,
      ]);
      const registered = providers ? [...providers.values()] : [];
      const recommendation = recommendLocalDreamModels(hardware, discovered, registered);
      send(res, 200, {
        ok: true,
        stack: 'lmstudio',
        launched: true,
        usedCli: Boolean(installed.lmsCliInstalled),
        reachable,
        recommendation: {
          ...recommendation,
          installedStacks: installed,
          discoveredModels: collectDiscoveredModels(discovered, registered),
        },
      });
      return true;
    }
    throw Object.assign(new Error('Unsupported local stack. Choose ollama or lmstudio.'), { status: 400, code: 'INVALID_LOCAL_STACK' });
  }

  if (req.method === 'POST' && url.pathname === '/api/dreams/local/connect-model') {
    const body = await readBody(req);
    const model = String(body.model || '').trim();
    const baseUrl = String(body.baseUrl || '').trim();
    const stackId = String(body.stackId || 'ollama').trim().toLowerCase();
    const stackName = String(body.stackName || stackId).trim();
    if (!model || !baseUrl) {
      throw Object.assign(new Error('Provide model and baseUrl to connect a local model.'), { status: 400, code: 'INVALID_LOCAL_MODEL' });
    }
    if (!localProviders) {
      throw Object.assign(new Error('Local provider manager is unavailable.'), { status: 503, code: 'LOCAL_UNAVAILABLE' });
    }
    const cleanBase = baseUrl.replace(/\/+$/, '');
    const apiBase = cleanBase.endsWith('/v1') ? cleanBase : `${cleanBase}/v1`;
    if (!isLoopbackUrl(apiBase) && !isPrivateLanUrl(apiBase)) {
      throw Object.assign(new Error('Local Dream connection only allows loopback or private LAN server URLs.'), { status: 403, code: 'PRIVACY_LOCAL_ONLY' });
    }
    const reg = await localProviders.register({
      baseUrl: apiBase,
      model,
      label: `${model} · ${stackName}`.slice(0, 120),
      stack: stackId,
      tier: 'local',
    });
    send(res, 200, { ok: true, ...reg });
    return true;
  }

  if (req.method === 'POST' && url.pathname === '/api/dreams/local/approve-load') {
    const body = await readBody(req);
    if (body.approved !== true) {
      throw Object.assign(new Error('Explicit user approval (approved: true) is required before downloading a local model.'), { status: 400, code: 'APPROVAL_REQUIRED' });
    }
    const model = String(body.model || '').trim();
    if (!model) {
      throw Object.assign(new Error('Provide a local model tag to pull and load.'), { status: 400, code: 'INVALID_MODEL' });
    }
    if (!localProviders) {
      throw Object.assign(new Error('Local provider manager is unavailable.'), { status: 503, code: 'LOCAL_UNAVAILABLE' });
    }
    req.setTimeout?.(0);
    res.setTimeout?.(0);
    const pulled = await localProviders.pullOllamaModel({
      model,
      baseUrl: body.baseUrl || 'http://127.0.0.1:11434',
      privacy: runtime.getPrivacy().settings,
    });
    send(res, 200, { ok: true, ...pulled });
    return true;
  }

  if (req.method === 'GET' && url.pathname === '/api/dreams') {
    send(res, 200, { dreams: dreams.listDreams(), summary: dreams.summary(), presets: DREAM_PRESETS });
    return true;
  }

  if (req.method === 'POST' && url.pathname === '/api/dreams') {
    const body = await readBody(req);
    const dream = await dreams.createDream(body, { autoStart: Boolean(body.autoStart) });
    send(res, 201, { dream, summary: dreams.summary() });
    return true;
  }

  const dreamMatch = url.pathname.match(/^\/api\/dreams\/([a-zA-Z0-9_-]{4,64})(?:\/(start|pause|resume|steer|read-report))?$/);
  if (dreamMatch) {
    const dreamId = decodeURIComponent(dreamMatch[1]);
    const action = dreamMatch[2] || '';
    if (req.method === 'GET' && !action) {
      send(res, 200, { dream: dreams.getDream(dreamId), summary: dreams.summary() });
      return true;
    }
    if (req.method === 'DELETE' && !action) {
      send(res, 200, { ...(await dreams.deleteDream(dreamId)), summary: dreams.summary() });
      return true;
    }
    if (req.method === 'POST' && action === 'start') {
      await readBody(req);
      send(res, 200, { dream: dreams.startDream(dreamId), summary: dreams.summary() });
      return true;
    }
    if (req.method === 'POST' && action === 'resume') {
      await readBody(req);
      send(res, 200, { dream: dreams.resumeDream(dreamId), summary: dreams.summary() });
      return true;
    }
    if (req.method === 'POST' && action === 'pause') {
      const body = await readBody(req);
      send(res, 200, { dream: await dreams.pauseDream(dreamId, body.reason), summary: dreams.summary() });
      return true;
    }
    if (req.method === 'POST' && action === 'steer') {
      const body = await readBody(req);
      send(res, 200, { dream: await dreams.steerDream(dreamId, body.note), summary: dreams.summary() });
      return true;
    }
    if (req.method === 'POST' && action === 'read-report') {
      await readBody(req);
      send(res, 200, { dream: await dreams.markReportRead(dreamId), summary: dreams.summary() });
      return true;
    }
  }

  // Overseer Twin (Opt-in Autopilot Prototype)
  if (req.method === 'GET' && url.pathname === '/api/twin') {
    send(res, 200, { twin: twin.getState() });
    return true;
  }
  if (req.method === 'PATCH' && url.pathname === '/api/twin') {
    if (runtime.getPrivacy?.()?.settings?.ephemeralSession === true) {
      send(res, 403, { error: 'Ephemeral / Burn Bag mode is active — Overseer Twin writes are paused.', code: 'EPHEMERAL_SESSION' });
      return true;
    }
    const body = await readBody(req);
    send(res, 200, { twin: await twin.updateSettings(body) });
    return true;
  }
  if (req.method === 'POST' && url.pathname === '/api/twin/synthesize') {
    if (runtime.getPrivacy?.()?.settings?.ephemeralSession === true) {
      send(res, 403, { error: 'Ephemeral / Burn Bag mode is active — Overseer Twin synthesis is paused.', code: 'EPHEMERAL_SESSION' });
      return true;
    }
    await readBody(req);
    send(res, 200, { twin: await twin.synthesize() });
    return true;
  }
  if (req.method === 'POST' && url.pathname === '/api/twin/suggest') {
    const body = await readBody(req);
    send(res, 200, await twin.suggestNextPrompts(body.taskId || ''));
    return true;
  }

  return false;
}
