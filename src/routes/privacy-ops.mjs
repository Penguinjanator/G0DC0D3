import { promises as fs } from 'node:fs';
import { PERMISSION_PRESETS } from '../permissions.mjs';
import { discoverHooks } from '../hooks.mjs';
import { sendOwnerData } from '../data-export.mjs';
import { discoverSkills, saveUserSkill, deleteUserSkill } from '../skills.mjs';

async function canonicalProjectScope(rawPath) {
  const clean = String(rawPath || '').trim();
  if (!clean) return 'global';
  try { return `project:${await fs.realpath(clean)}`; } catch { return `project:${clean}`; }
}

export async function handlePrivacyOpsRoutes({ req, res, url, readBody, readOptionalBody = readBody, send, runtime, dataDir, modelCatalog, previews, sseClients }) {
  const isEphemeral = () => runtime.getPrivacy().settings.ephemeralSession === true;

  if (req.method === 'GET' && url.pathname === '/api/browser/settings') { send(res, 200, await runtime.getBrowserInfo()); return true; }
  if (req.method === 'PATCH' && url.pathname === '/api/browser/settings') {
    const body = await readBody(req);
    runtime.updateBrowserSettings(body);
    send(res, 200, await runtime.getBrowserInfo());
    return true;
  }
  if (req.method === 'GET' && url.pathname === '/api/overseer') {
    await runtime.catalog?.list?.().catch(() => {});
    send(res, 200, runtime.getOverseer());
    return true;
  }
  if (req.method === 'PATCH' && url.pathname === '/api/overseer') {
    await runtime.catalog?.list?.().catch(() => {});
    send(res, 200, runtime.updateOverseer(await readBody(req)));
    return true;
  }
  if (req.method === 'GET' && url.pathname === '/api/overwatch') { send(res, 200, runtime.getOverwatch()); return true; }
  if (req.method === 'PATCH' && url.pathname === '/api/overwatch') { send(res, 200, runtime.updateOverwatch(await readBody(req))); return true; }
  if (req.method === 'POST' && url.pathname === '/api/overwatch/sweep') {
    await readOptionalBody(req);
    send(res, 200, await runtime.runOverwatchSweepNow({ trigger: 'manual' }));
    return true;
  }
  if (req.method === 'POST' && url.pathname === '/api/overwatch/scan-task') {
    const body = await readBody(req);
    send(res, 200, await runtime.runTaskOverwatchScanNow(body?.taskId, { trigger: 'task_scan' }));
    return true;
  }
  if (req.method === 'DELETE' && url.pathname === '/api/overwatch/alerts') {
    const body = await readOptionalBody(req);
    send(res, 200, runtime.clearOverwatchAlerts({ includeHistory: Boolean(body?.includeHistory) }));
    return true;
  }
  if (req.method === 'GET' && url.pathname === '/api/advisor') { send(res, 200, runtime.getAdvisor()); return true; }
  if (req.method === 'PATCH' && url.pathname === '/api/advisor') { send(res, 200, runtime.updateAdvisor(await readBody(req))); return true; }
  if (req.method === 'POST' && url.pathname === '/api/advisor/analyze') {
    const body = await readOptionalBody(req);
    send(res, 200, await runtime.analyzeAdvisorNow({ focusTaskId: body?.taskId || null, trigger: 'manual' }));
    return true;
  }
  if (req.method === 'POST' && url.pathname === '/api/advisor/apply') {
    const body = await readBody(req);
    send(res, 200, await runtime.applyAdvisorProposalById(body.id));
    return true;
  }
  if (req.method === 'POST' && url.pathname === '/api/advisor/dismiss') {
    const body = await readBody(req);
    send(res, 200, runtime.dismissAdvisorProposalById(body.id));
    return true;
  }
  if (req.method === 'GET' && url.pathname === '/api/router') { send(res, 200, await runtime.getRouterState()); return true; }
  if (req.method === 'PATCH' && url.pathname === '/api/router') {
    const updated = runtime.updateRouterSettings(await readBody(req));
    const routerState = await runtime.getRouterState();
    send(res, 200, {
      ...routerState,
      autoDisabledOverseer: Boolean(updated?.autoDisabledOverseer),
      ...(updated?.autoDisabledOverseer ? { overseer: runtime.getOverseer() } : {}),
    });
    return true;
  }
  if (req.method === 'POST' && url.pathname === '/api/router/preview') { send(res, 200, await runtime.previewUltraRoute(await readBody(req, 12 * 1024 * 1024))); return true; }
  if (req.method === 'DELETE' && url.pathname === '/api/router/reset') {
    await readOptionalBody(req);
    runtime.resetRouter();
    send(res, 200, await runtime.getRouterState());
    return true;
  }
  if (req.method === 'POST' && url.pathname === '/api/metacognition/forge') { send(res, 200, await runtime.forgeMetapromptPreview(await readBody(req, 4 * 1024 * 1024))); return true; }
  if (req.method === 'GET' && url.pathname === '/api/hypertuner') {
    send(res, 200, runtime.getHyperTuner());
    return true;
  }
  if (req.method === 'PATCH' && url.pathname === '/api/hypertuner') {
    send(res, 200, runtime.updateHyperTuner(await readBody(req)));
    return true;
  }
  if (req.method === 'DELETE' && url.pathname === '/api/hypertuner') {
    await readOptionalBody(req);
    send(res, 200, runtime.resetHyperTuner());
    return true;
  }
  if (req.method === 'POST' && url.pathname === '/api/models/feedback') {
    if (isEphemeral()) {
      send(res, 403, { error: 'Ephemeral / Burn Bag mode is active — cross-session model feedback persistence is paused.', code: 'EPHEMERAL_SESSION' });
      return true;
    }
    const body = await readBody(req);
    const pref = runtime.setModelPreference(body.providerId, body.signal, body.domain || null);
    send(res, 200, { ...pref, groups: runtime.getModelGroups({ catalog: modelCatalog }), overseer: runtime.getOverseer(), router: runtime.getRouterSettings() });
    return true;
  }
  if (req.method === 'DELETE' && url.pathname === '/api/learning/patterns') {
    const body = await readBody(req);
    send(res, 200, { ...runtime.deleteRefusalPattern(body.signature || null), overseer: runtime.getOverseer() });
    return true;
  }
  if (req.method === 'GET' && url.pathname === '/api/learning') { send(res, 200, runtime.getLearning()); return true; }
  if (req.method === 'DELETE' && url.pathname === '/api/learning') { await readBody(req); send(res, 200, runtime.resetLearning()); return true; }

  if (req.method === 'GET' && url.pathname === '/api/privacy') { send(res, 200, runtime.getPrivacy()); return true; }
  if (req.method === 'GET' && url.pathname === '/api/privacy/export') {
    await sendOwnerData(res, runtime.store);
    return true;
  }
  if (req.method === 'PATCH' && url.pathname === '/api/privacy') {
    const body = await readBody(req);
    if (body?.expectedSettings !== undefined) {
      if (JSON.stringify(body.expectedSettings) !== JSON.stringify(runtime.getPrivacy().settings))
        throw Object.assign(new Error('Privacy changed elsewhere. Reopen setup and review the current settings.'), { status: 409 });
      delete body.expectedSettings;
    }
    const updated = await runtime.updatePrivacy(body);
    if ((body.privateOnly || body.strictZdr) && !updated.settings.localOnly) {
      await runtime.catalog?.list?.();
      Object.assign(updated, runtime.getPrivacy());
    }
    if (updated?.settings?.ephemeralSession === true) {
      await runtime.dreams?.pauseAll?.('Paused automatically: Ephemeral / Burn Bag mode active.').catch?.(() => {});
    }
    send(res, 200, updated);
    return true;
  }
  if (req.method === 'DELETE' && url.pathname === '/api/privacy/audit') { await readBody(req); send(res, 200, runtime.clearOutboundAudit()); return true; }
  if (req.method === 'POST' && url.pathname === '/api/privacy/burn') {
    const body = await readBody(req);
    previews.revokeAll();
    if (body?.includeTasks) {
      for (const client of [...sseClients]) client.close();
    }
    send(res, 200, await runtime.burnSession(body));
    return true;
  }
  if (req.method === 'GET' && url.pathname === '/api/transparency') { send(res, 200, runtime.getTransparency(url.searchParams.get('taskId') || null)); return true; }
  if (req.method === 'PATCH' && url.pathname === '/api/transparency') {
    const body = await readBody(req);
    send(res, 200, runtime.updateTransparency(body, url.searchParams.get('taskId') || body?.taskId || null));
    return true;
  }
  if (req.method === 'POST' && url.pathname === '/api/transparency/reset') {
    const body = await readBody(req);
    send(res, 200, runtime.resetTransparency({ ...body, taskId: url.searchParams.get('taskId') || body?.taskId || null }));
    return true;
  }
  if (req.method === 'GET' && url.pathname === '/api/hooks') {
    const taskId = url.searchParams.get('taskId');
    const task = taskId ? runtime.getTask(taskId) : null;
    send(res, 200, { hooks: await discoverHooks(task) });
    return true;
  }
  if (req.method === 'GET' && url.pathname === '/api/permissions') { send(res, 200, runtime.getGlobalPermissions()); return true; }
  if (req.method === 'PATCH' && url.pathname === '/api/permissions') {
    const body = await readBody(req);
    if (body.expectedRules !== undefined &&
        JSON.stringify(body.expectedRules) !== JSON.stringify(runtime.getGlobalPermissions().rules))
      throw Object.assign(new Error('Permissions changed elsewhere. Reopen setup and review the current rules.'), { status: 409 });
    let rules = body.rules;
    if (body.preset !== undefined) {
      if (typeof body.preset !== 'string' || !Object.hasOwn(PERMISSION_PRESETS, body.preset)) {
        throw Object.assign(new Error('Unknown permission preset.'), { status: 400, code: 'INVALID_PERMISSION_RULE' });
      }
      rules = [...PERMISSION_PRESETS[body.preset]];
    }
    send(res, 200, runtime.updateGlobalPermissions(rules));
    return true;
  }
  if (req.method === 'GET' && url.pathname === '/api/memory') {
    const q = url.searchParams.get('q') || '';
    const rawScope = url.searchParams.get('scope');
    const taskId = url.searchParams.get('taskId');
    const rawLimit = url.searchParams.get('limit');
    const limit = rawLimit !== null ? Number(rawLimit) : undefined;
    let projectScope = null;
    if (taskId) {
      const task = runtime.getTask(taskId);
      projectScope = await canonicalProjectScope(task.sourcePath || task.workspace);
    }
    let scope = null, includeGlobal = true;
    if (rawScope === 'global') { scope = 'global'; includeGlobal = false; }
    else if (rawScope === 'project') { scope = projectScope || 'global'; includeGlobal = false; }
    else if (rawScope && rawScope.startsWith('project:')) { scope = await canonicalProjectScope(rawScope.slice(8)); includeGlobal = false; }
    else if (projectScope) { scope = projectScope; includeGlobal = true; }
    const result = (q.trim() || projectScope)
      ? runtime.memory.searchMemories({ query: q, scope, includeGlobal, limit: limit || 20 })
      : runtime.memory.listMemories({ scope, limit: limit || 50 });
    send(res, 200, { ...result, memoryFile: runtime.memory.memoryFile });
    return true;
  }
  if (req.method === 'POST' && url.pathname === '/api/memory') {
    const body = await readBody(req);
    let scope = body.scope || 'global';
    if (scope === 'project') {
      if (typeof body.taskId !== 'string' || !body.taskId) throw Object.assign(new Error('Provide taskId or an explicit "project:<path>" scope.'), { status: 400, code: 'INVALID_MEMORY' });
      const task = runtime.getTask(body.taskId);
      scope = await canonicalProjectScope(task.sourcePath || task.workspace);
    } else if (typeof scope === 'string' && scope.startsWith('project:')) {
      scope = await canonicalProjectScope(scope.slice(8));
    }
    if (isEphemeral()) {
      send(res, 403, { error: 'Ephemeral engagement mode is active; persistent memory saves are paused.', code: 'EPHEMERAL_SESSION' });
      return true;
    }
    const result = runtime.memory.saveMemory({
      title: body.title,
      content: body.content,
      scope,
      kind: body.kind || 'fact',
      importance: body.importance,
      sourceTaskId: typeof body.taskId === 'string' ? body.taskId : null,
      tags: body.tags,
      checkAdmission: false,
    });
    send(res, 201, result);
    return true;
  }
  if (req.method === 'POST' && url.pathname === '/api/memory/forget') {
    const body = await readBody(req);
    if (isEphemeral()) {
      send(res, 403, { error: 'Ephemeral engagement mode is active; persistent memory mutations are paused.', code: 'EPHEMERAL_SESSION' });
      return true;
    }
    const result = runtime.memory.forgetMemories({
      query: body.query,
      scope: body.scope || null,
      includeGlobal: body.includeGlobal !== false,
      hard: Boolean(body.hard),
      limit: body.limit || 25,
    });
    send(res, 200, result);
    return true;
  }
  if (req.method === 'POST' && url.pathname === '/api/memory/consolidate') {
    const body = await readBody(req);
    if (isEphemeral()) {
      send(res, 403, { error: 'Ephemeral engagement mode is active; persistent memory mutations are paused.', code: 'EPHEMERAL_SESSION' });
      return true;
    }
    const result = runtime.memory.consolidateMemories({
      scope: body.scope || null,
      staleDays: body.staleDays || 60,
    });
    send(res, 200, result);
    return true;
  }
  if (req.method === 'GET' && url.pathname === '/api/memory/overview') {
    const q = url.searchParams.get('q') || '';
    const scope = url.searchParams.get('scope') || null;
    const kind = url.searchParams.get('kind') || null;
    const status = url.searchParams.get('status') || 'all';
    const offset = Number(url.searchParams.get('offset') || 0);
    const ov = runtime.memory.getOverview({ query: q, scope, kind, status, offset });
    const tasks = runtime.store?.listTaskSummaries?.() || [];
    const twinSamples = runtime.twin?.getState?.()?.profile?.sampleCount || 0;
    const dreamsCount = runtime.dreams?.summary?.()?.total || 0;
    send(res, 200, {
      ...ov,
      recallStatus: runtime.memoryRecallStatus || { state: 'not_checked' },
      dataVault: {
        directory: runtime.store.dataDir,
        protection: process.platform === 'win32' ? 'os-account' : 'owner-only-posix',
        memoriesCount: ov.stats.total,
        tasksCount: tasks.length,
        twinSamples,
        dreamsCount,
      },
    });
    return true;
  }
  if (req.method === 'GET' && url.pathname === '/api/memory/export') {
    const format = url.searchParams.get('format') || 'json';
    const exported = runtime.memory.exportMemories({ format });
    res.writeHead(200, {
      'content-type': exported.contentType,
      'content-disposition': `attachment; filename="${exported.filename}"`,
      'cache-control': 'no-store',
    });
    res.end(exported.body);
    return true;
  }
  if (req.method === 'PATCH' && url.pathname === '/api/memory/policy') {
    const body = await readBody(req);
    if (isEphemeral()) {
      send(res, 403, { error: 'Ephemeral engagement mode is active; persistent memory mutations are paused.', code: 'EPHEMERAL_SESSION' });
      return true;
    }
    const policy = runtime.memory.updateControlPolicy(body);
    send(res, 200, { policy });
    return true;
  }
  if (req.method === 'POST' && url.pathname === '/api/memory/bulk') {
    const body = await readBody(req);
    if (isEphemeral()) {
      send(res, 403, { error: 'Ephemeral engagement mode is active; persistent memory mutations are paused.', code: 'EPHEMERAL_SESSION' });
      return true;
    }
    const result = runtime.memory.bulkAction(body.ids, body.action);
    send(res, 200, result);
    return true;
  }
  const memoryIdMatch = url.pathname.match(/^\/api\/memory\/([^/]+)$/);
  if (memoryIdMatch && req.method === 'PATCH') {
    const body = await readBody(req);
    if (isEphemeral()) {
      send(res, 403, { error: 'Ephemeral engagement mode is active; persistent memory mutations are paused.', code: 'EPHEMERAL_SESSION' });
      return true;
    }
    const result = runtime.memory.updateMemory(decodeURIComponent(memoryIdMatch[1]), body);
    send(res, 200, result);
    return true;
  }
  if (memoryIdMatch && req.method === 'DELETE') {
    if (isEphemeral()) {
      send(res, 403, { error: 'Ephemeral engagement mode is active; persistent memory mutations are paused.', code: 'EPHEMERAL_SESSION' });
      return true;
    }
    const result = runtime.memory.deleteMemory(decodeURIComponent(memoryIdMatch[1]));
    if (!result.deleted) { send(res, 404, { error: 'Memory not found', code: 'MEMORY_NOT_FOUND' }); return true; }
    send(res, 200, result);
    return true;
  }
  if (req.method === 'GET' && url.pathname === '/api/skills') {
    const taskId = url.searchParams.get('taskId');
    let workspace, sourcePath;
    if (taskId) {
      const task = runtime.getTask(taskId);
      workspace = task.workspace;
      sourcePath = task.sourcePath;
    }
    const skills = await discoverSkills({ dataDir, workspace, sourcePath });
    send(res, 200, { ok: true, skills });
    return true;
  }
  if (req.method === 'POST' && url.pathname === '/api/skills') {
    if (isEphemeral()) {
      send(res, 403, { error: 'Ephemeral engagement mode is active; persistent skill saves are paused.', code: 'EPHEMERAL_SESSION' });
      return true;
    }
    const body = await readBody(req);
    const skill = await saveUserSkill(dataDir, { name: body.name, description: body.description, body: body.body, mode: body.mode });
    send(res, 201, { ok: true, skill });
    return true;
  }
  const skillDeleteMatch = url.pathname.match(/^\/api\/skills\/([^/]+)$/);
  if (skillDeleteMatch && req.method === 'DELETE') {
    if (isEphemeral()) {
      send(res, 403, { error: 'Ephemeral engagement mode is active; persistent skill mutations are paused.', code: 'EPHEMERAL_SESSION' });
      return true;
    }
    const result = await deleteUserSkill(dataDir, decodeURIComponent(skillDeleteMatch[1]));
    if (!result.deleted) { send(res, 404, { error: 'Skill not found', code: 'SKILL_NOT_FOUND' }); return true; }
    send(res, 200, result);
    return true;
  }
  return false;
}
