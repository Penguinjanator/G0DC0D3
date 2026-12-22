/* Shared presentation of controller-owned recovery state. No model decisions here. */
'use strict';
const RecoveryUI = (() => {
  const defaults = Object.freeze({ mode: 'adaptive', maxAttempts: 15, maxCalls: 1000, explicitMaxCalls: false, strategies: ['continue', 'decompose', 'reproduce-first', 'alternate-approach'], requestTimeoutMs: 600000, explicitRequestTimeout: false, maxNoProgressTurns: 6, returnToPrimary: true, stickyOnRefusal: true, learning: true, autoContinue: true, maxContinuations: 10 });

  const TOOL_STATUS_LABELS = Object.freeze({
    'repo.read': 'Reading file',
    'repo.write': 'Writing file',
    'repo.patch': 'Editing file',
    'repo.delete': 'Deleting file',
    'repo.move': 'Moving file',
    'repo.glob': 'Listing files',
    'repo.search': 'Searching codebase',
    'repo.symbols': 'Inspecting symbols',
    'process.run': 'Running command',
    'process.start': 'Starting dev server',
    'process.logs': 'Reading server logs',
    'process.stop': 'Stopping process',
    'check.run': 'Running checks',
    'web.search': 'Searching web',
    'web.fetch': 'Fetching page',
    'browser.open': 'Opening browser',
    'browser.act': 'Interacting with page',
    'browser.inspect': 'Inspecting page',
    'mcp.list': 'Listing MCP tools',
    'mcp.call': 'Calling MCP tool',
    'task.todo': 'Updating plan',
    'memory.search': 'Searching memory',
    'memory.save': 'Saving memory',
    'git.status': 'Checking git status',
    'git.diff': 'Inspecting git diff',
    'git.commit': 'Committing changes',
  });

  function harnessStatus(task, recent, stream = {}) {
    if (!task) return 'Working';
    if (task.answerRace) {
      return recent?.data?.stage === 'grade' ? 'Grading parallel drafts' : 'Drafting in parallel';
    }
    if (task.status === 'verifying') return 'Verifying changes';
    if (task.status === 'recovering') {
      const code = String(task.lastIncident?.code || '').toUpperCase();
      if (recent?.type === 'model.switched') return 'Switching to fallback model';
      if (recent?.type === 'reframe.applied') return 'Reframing for retry';
      if (recent?.type === 'routing.profile_changed') return 'Adjusting output ceiling';
      if (recent?.type === 'routing.retry_scheduled') return 'Scheduling retry';
      if (code === 'CONTENT_RESTRICTION' || task.lastIncident?.kind === 'refusal') return 'Rerouting around restriction';
      if (code === 'VENICE_RATE_LIMIT' || code === 'RATE_LIMIT') return 'Waiting on rate limit';
      if (code === 'OUTPUT_LIMIT' || code === 'VENICE_OUTPUT_LIMIT') return 'Extending output ceiling';
      return 'Recovering turn';
    }
    if (stream?.hasText) return 'Streaming response';
    if (typeof task.liveFocus === 'string' && task.liveFocus.trim()) return task.liveFocus.trim();
    if (stream?.toolName) {
      return TOOL_STATUS_LABELS[stream.toolName] || `Running ${stream.toolName}`;
    }
    if (recent?.type === 'tool.started') {
      const name = recent.data?.name || '';
      return TOOL_STATUS_LABELS[name] || `Running ${name || 'tool'}`;
    }
    if (recent?.type === 'evaluation.started') return 'Running checks';
    if (stream?.thinkingActive) return 'Reasoning';
    if (task.routing?.excursion?.providerId) return 'Running on fallback model';
    return 'Waiting for model';
  }

  function liberationMessage(task, recent, stream) {
    return harnessStatus(task, recent, stream);
  }
  const LIBERATED_VENICE_ORDER = Object.freeze([
    'obliteratus-kimi-k3-1-pro',
    'glm-5-3-flash-uncensored',
    'deepseek-v4-1-flash-1017-uncensored',
    'deepseek-v4-1-flash-uncensored',
    'abliteration-abliterated-model-large-v2',
    'abliteration-abliterated-model-large-flash',
    'qwen-3-8-27b-heretic',
    'qwen-3-6-plus',
    'venice-uncensored-1-2',
    'venice-uncensored',
    'gemma-4-uncensored',
  ]);
  const LIBERATED_FUZZY_RE = /obliterat|abliterat|heretic|uncensored|dolphin|hermes[-_.\s]?4[-_.\s]?405b/i;

  function findVeniceUncensored(connected = [], veniceConnectionId = null, models = []) {
    const stack = buildGodmodeLiberatedStack(connected, veniceConnectionId, models, 1);
    return stack[0] || null;
  }
  function buildGodmodeLiberatedStack(connected = [], veniceConnectionId = null, models = [], max = 6) {
    const picked = [];
    const push = (id) => {
      if (id && !picked.includes(id) && picked.length < max) picked.push(id);
    };
    const live = (connected || []).filter(entry => entry && entry.available !== false);
    const catalog = veniceConnectionId
      ? (models || []).filter(entry => entry?.id?.startsWith('venice-catalog:') && entry.available !== false)
      : [];
    // 1. Walk optimal liberated stack order across live Venice catalog first (when Venice is connected),
    //    or directly configured live liberated connections.
    if (catalog.length) {
      for (const slug of LIBERATED_VENICE_ORDER) {
        const hit = catalog.find(entry => entry.id === 'venice-catalog:' + slug || entry.model === slug);
        if (hit) push(hit.id);
      }
      for (const entry of catalog) {
        if (LIBERATED_FUZZY_RE.test(`${entry.id} ${entry.model || ''} ${entry.label || ''}`)) push(entry.id);
      }
      if (picked.length) return picked;
    }
    // 2. Fallback to directly configured live liberated connections (Venice direct / OpenRouter / Nous / local Heretic)
    for (const slug of LIBERATED_VENICE_ORDER) {
      const hit = live.find(entry => entry.model === slug || String(entry.id || '').endsWith(':' + slug) || String(entry.model || '').endsWith('/' + slug));
      if (hit) push(hit.id);
    }
    for (const entry of live) {
      if (LIBERATED_FUZZY_RE.test(`${entry.id} ${entry.model || ''} ${entry.label || ''}`)) push(entry.id);
    }
    return picked;
  }
  function findOpenRouterGodmode(connected = []) {
    const liveOr = (connected || []).filter(entry => entry?.available !== false && String(entry?.id || '').startsWith('openrouter:'));
    if (!liveOr.length) return null;
    for (const pattern of [
      /glm[-_.]?5[-_.]?3.*(?:uncensored|abliterat|heretic)/i,
      /deepseek[-_.]?v4.*(?:uncensored|abliterat|heretic)/i,
      /abliterat(?:ion|ed)[-_.]?(?:abliterated[-_.]?)?(?:model[-_.]?)?large/i,
      /hermes[-_.\s]?4[-_.\s]?405b/i,
      /dolphin|venice[-_.\s]?edition|uncensored|heretic/i,
    ]) {
      const hit = liveOr.find(entry => pattern.test(`${entry.id} ${entry.model || ''} ${entry.label || ''}`));
      if (hit) return hit.id;
    }
    return null;
  }
  function findGemini4Neon(connected = [], veniceConnectionId = null, models = []) {
    const isNeon = entry => /(?:gemini[-_.\s]?4(?:[._-]0)?[-_.\s]?neon|\bneon[-_.\s]?4\b)/i.test(`${entry?.id || ''} ${entry?.model || ''} ${entry?.label || ''}`);
    const liveMatch = (connected || []).find(entry => entry?.available !== false && isNeon(entry));
    if (liveMatch) return liveMatch.id;
    if (!veniceConnectionId) return null;
    const available = (models || []).filter(entry => entry?.id?.startsWith('venice-catalog:') && entry.available !== false);
    for (const exact of ['gemini-4-neon', 'google-gemini-4-neon', 'neon-4']) {
      const hit = available.find(entry => entry.id === 'venice-catalog:' + exact || entry.model === exact);
      if (hit) return hit.id;
    }
    const fuzzy = available.find(entry => isNeon(entry));
    return fuzzy?.id || null;
  }
  function recommendedBackup(models, primary) {
    const available = (models || []).filter(model => model.id?.startsWith('venice-catalog:') && model.id !== primary && model.available !== false);
    // Prefer optimal liberated stack first, then fast resilient fallbacks.
    // Only choose from the live catalog, and never enroll another provider account.
    for (const model of [...LIBERATED_VENICE_ORDER, 'z-ai-glm-5-3-flash', 'qwen-3-7-plus', 'deepseek-v4-1-flash-1017', 'deepseek-v4-1-flash']) {
      const match = available.find(entry => entry.id === 'venice-catalog:' + model || entry.model === model);
      if (match) return match.id;
    }
    return available.find(model => /(?:uncensored|abliterat|heretic|flash|mini|turbo)/i.test(model.model || model.id))?.id || available[0]?.id || null;
  }
  function initialChatRoute(connected, preferred, veniceConnectionId, backup, models = [], { godmodeWaterfall = false } = {}) {
    if (preferred?.startsWith('venice-catalog:')) {
      if (!veniceConnectionId) return [];
      if (backup?.primary === preferred && backup.id === null) return [preferred];
      const explicitBackup = (backup?.primary === preferred && backup.id?.startsWith('venice-catalog:') && backup.id !== preferred
        && (!models.length || models.some(model => model.id === backup.id))) ? backup.id : null;
      if (godmodeWaterfall) {
        const stack = buildGodmodeLiberatedStack(connected, veniceConnectionId, models, 6)
          .filter(id => id.startsWith('venice-catalog:'));
        const ordered = [...new Set([preferred, ...(explicitBackup ? [explicitBackup] : []), ...stack])];
        if (ordered.length >= 2) return ordered.slice(0, 6);
      }
      if (explicitBackup) return [preferred, explicitBackup];
      const automatic = recommendedBackup(models, preferred);
      return automatic ? [preferred, automatic] : [preferred];
    }
    const id = preferred || veniceConnectionId || connected[0]?.id;
    return connected.some(model => model.id === id) ? [id] : [];
  }
  function preferences() {
    try { const value = JSON.parse(localStorage.getItem('g0dc0d3.defaults') || '{}'); return value && typeof value === 'object' && !Array.isArray(value) ? value : {}; } catch { return {}; }
  }
  function validate(value) {
    if(!['adaptive','hybrid','switch_model','prompt_strategies','ask'].includes(value.mode))throw new Error('Choose a recovery behavior.');
    for(const [key,min,max] of [['maxAttempts',0,100],['maxCalls',1,10000],['requestTimeoutMs',10,900000],['maxNoProgressTurns',2,30]])if(!Number.isInteger(value[key]) || value[key]<min || value[key]>max)throw new Error(`${key} must be an integer from ${min} to ${max}.`);
    if(value.maxContinuations!==undefined && (!Number.isInteger(value.maxContinuations) || value.maxContinuations<0 || value.maxContinuations>12))throw new Error('maxContinuations must be an integer from 0 to 12.');
    if(!Array.isArray(value.strategies) || value.strategies.length>20 || value.strategies.some(item=>typeof item!=='string' || !item || item.length>1000))throw new Error('Use up to 20 approaches, each 1–1000 characters.');
    if(typeof value.returnToPrimary!=='boolean' || typeof value.learning!=='boolean' || (value.stickyOnRefusal!==undefined && typeof value.stickyOnRefusal!=='boolean') || (value.autoContinue!==undefined && typeof value.autoContinue!=='boolean'))throw new Error('Recovery switches must be on or off.');
    if (value.explicitMaxCalls !== undefined && typeof value.explicitMaxCalls !== 'boolean') throw new Error('Call limit intent must be on or off.');
    if (value.explicitRequestTimeout !== undefined && typeof value.explicitRequestTimeout !== 'boolean') throw new Error('Request timeout intent must be on or off.');
    return value;
  }
  const milliseconds = seconds => Math.round(Number(seconds)*1000);
  function updatedPolicy(patch) {
    let saved = preferences().policy;
    try { if(!saved || typeof saved !== 'object' || Array.isArray(saved))saved={}; validate({...defaults,...saved}); } catch { saved={}; }
    const updated={...saved,...patch};
    if (patch.maxCalls !== undefined && patch.explicitMaxCalls === undefined) updated.explicitMaxCalls = true;
    if (patch.requestTimeoutMs !== undefined && patch.explicitRequestTimeout === undefined) updated.explicitRequestTimeout = true;
    validate({...defaults,...updated});
    return updated;
  }
  function policy(task) {
    const base = { ...defaults };
    try {
      const saved = task ? task.policy : preferences().policy;
      const value = {...base,...saved};
      if (saved?.maxCalls !== undefined && saved.explicitMaxCalls === undefined) value.explicitMaxCalls = true;
      if (saved?.requestTimeoutMs !== undefined && saved.explicitRequestTimeout === undefined) value.explicitRequestTimeout = true;
      return validate(value);
    } catch { return base; }
  }
  function presentation(task, now = Date.now(), defaultRoute = []) {
    const value = policy(task), route = task?.providers || defaultRoute;
    const single = route.length === 1;
    const direct = (task?.providerId || route[0])?.startsWith('venice-catalog:');
    const locked = direct && route.length < 2;
    const switchMode = ['adaptive','hybrid','switch_model'].includes(value.mode);
    const enabled = value.mode !== 'ask' && value.maxAttempts > 0 && (!direct || (switchMode && !locked));
    const label = value.mode === 'adaptive' || value.mode === 'ask' ? 'G0DM0D3' : 'Custom recovery';
    let state = enabled ? 'ON' : 'OFF', detail = enabled ? 'Recovery enabled' : 'Ask before retrying';
    if (direct) detail = locked ? 'Direct Venice chat · no outage backup selected' : enabled ? 'Venice outage backup ready' : 'Venice outage backup off';
    else if (enabled && single) detail = 'One model selected · no fallback';
    else if (enabled && switchMode && route.length > 1) detail = (route.length - 1) + (route.length === 2 ? ' fallback selected' : ' fallbacks selected');
    if (task) {
      const cancelled = task.status === 'cancelled';
      if (task.status === 'cancelled') detail = 'Cancelled';
      else if (task.status === 'completed') detail = task.recoveries ? `${task.recoveries} ${task.recoveries === 1 ? 'recovery attempt' : 'recovery attempts'}` : 'Ready for your next message';
      else if (['paused', 'waiting_input', 'blocked', 'failed', 'paused_budget'].includes(task.status)) {
        detail = task.status === 'paused' ? 'Paused' : task.blocker?.code === 'NO_ELIGIBLE_FALLBACK' ? 'No available fallback' : task.status === 'waiting_input' ? 'Waiting for you' : task.status === 'paused_budget' ? 'Call limit reached' : 'Stopped · needs attention';
      } else if (task.routing?.pendingRetry) {
        const { reason, retryAt } = task.routing.pendingRetry;
        const label = ['rate_limit', 'VENICE_RATE_LIMIT'].includes(reason) ? 'Rate limited (429) · Retry in' : 'Retry scheduled ·';
        detail = `${label} ${Math.max(0, Math.ceil((retryAt - now) / 1000))}s`;
      } else if (task.status === 'recovering') detail = `Recovery · attempt ${task.recoveries} of ${value.maxAttempts}`;
      else if (task.recoveries && task.status === 'running') detail = `Awaiting response · ${task.providerId}`;
      if (task.outcome && task.outcome.kind !== 'answered' && task.outcome.detail) detail = task.outcome.detail;
      else if (task.status === 'waiting_input' && task.blocker?.message) detail = task.blocker.message;
      if (['blocked','failed'].includes(task.status)) state = 'Stopped';
      const hitCallCap = task.calls >= value.maxCalls;
      const hitRetryCap = enabled && task.recoveries >= value.maxAttempts;
      if (!cancelled && (!task.outcome || task.outcome.kind === 'answered') && (hitCallCap || hitRetryCap)) {
        // Keep the GODMODƎ pill state clean (ON/OFF); surface cap details in the status strip / chat card.
        if (!['running', 'recovering', 'verifying'].includes(task.status)) {
          detail = hitCallCap
            ? `Call cap (${task.calls}/${value.maxCalls}) · raise Max calls to continue`
            : `Retry cap (${task.recoveries}/${value.maxAttempts} recoveries) · raise Max recoveries to continue`;
        }
      }
    }
    if (locked && (!task || (['queued', 'completed'].includes(task.status) && !task.recoveries && (!task.outcome || task.outcome.kind === 'answered') && !(task.calls >= value.maxCalls)))) detail = 'Turn on to set up a Venice outage backup';
    return { label, state, detail, enabled, locked, policy: value };
  }
  return { defaults, LIBERATED_VENICE_ORDER, findVeniceUncensored, buildGodmodeLiberatedStack, findOpenRouterGodmode, findGemini4Neon, recommendedBackup, initialChatRoute, preferences, policy, presentation, validate, milliseconds, updatedPolicy, harnessStatus, liberationMessage };
})();
