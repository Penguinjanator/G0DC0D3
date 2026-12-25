import { createHash, randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { buildOverseerSystem, callOverseerChain } from './overseer.mjs';
import { detectMemoryPoisoning } from './memory.mjs';
import { DEFAULT_PRIVACY_SETTINGS, redactOutboundText } from './privacy.mjs';
import { saveUserSkill } from './skills.mjs';

/**
 * Overseer Advisor — Opt-in Self-Improvement & Proactive Suggestion Engine.
 *
 * Inspects real local telemetry (task friction, refusals, repeated tool errors,
 * recurring user corrections, prompt overrides, HyperTuner stats, and workflow patterns)
 * to propose concrete, 1-click-applicable upgrades to prompts, reusable /skills,
 * Memory 3.0 preferences, routing/tuning settings, or G0DM0D3 framework improvements.
 *
 * Modes:
 *   - 'off'       : Disabled (on-demand analysis still available anytime).
 *   - 'digest'    : Quietly refreshes proposals after completed sessions without interrupting.
 *   - 'interject' : Surfaces high-impact suggestions proactively after high-friction runs.
 */

export const ADVISOR_MODES = Object.freeze([
  { id: 'off', label: 'Off', description: 'No automatic suggestions. You can still click Analyze anytime.' },
  { id: 'digest', label: 'Quiet Digest', description: 'Silently spots prompt, skill, and workflow upgrades in the background without interrupting.' },
  { id: 'interject', label: 'Proactive Interject', description: 'Surfaces a non-blocking suggestion when a task hits repeated friction, retries, or recurring corrections.' },
]);

export const DEFAULT_ADVISOR_SETTINGS = Object.freeze({
  mode: 'off',
  useOverseerLlm: true,
  allowPromptProposals: true,
  allowSkillProposals: true,
  allowFrameworkProposals: true,
  minTasksBetweenAutoRuns: 3,
});

const VALID_MODES = new Set(['off', 'digest', 'interject']);
const VALID_KINDS = new Set(['prompt_patch', 'skill_create', 'memory_rule', 'routing_tune', 'framework_idea']);
const VALID_IMPACTS = new Set(['high', 'medium', 'low']);
const MAX_PROPOSALS = 24;
const MAX_DISMISSED = 120;

function fingerprintProposal(p) {
  const raw = `${p.kind || ''}|${String(p.title || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim()}|${p.action?.target || ''}`;
  return createHash('sha256').update(raw).digest('hex').slice(0, 16);
}

function normalizeTriggerCode(raw, fallback = 'UNKNOWN') {
  const cleaned = String(raw || '').trim().toUpperCase().replace(/[^A-Z0-9]+/g, '_').replace(/^_+|_+$/g, '');
  return cleaned || fallback;
}

const DEDUPE_STOPWORDS = new Set(['a', 'an', 'the', 'for', 'to', 'of', 'in', 'on', 'and', 'or', 'all', 'every', 'with', 'from', 'add', 'require']);
function proposalTitleTokens(title) {
  return new Set(
    String(title || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim()
      .split(/\s+/).filter(w => w.length >= 3 && !DEDUPE_STOPWORDS.has(w))
  );
}
function isSemanticallyDuplicateProposal(a, b) {
  if (!a || !b || a.kind !== b.kind) return false;
  if ((a.action?.target || '') !== (b.action?.target || '')) return false;
  const ta = proposalTitleTokens(a.title);
  const tb = proposalTitleTokens(b.title);
  if (!ta.size || !tb.size) return false;
  let shared = 0;
  for (const w of ta) if (tb.has(w)) shared += 1;
  const union = ta.size + tb.size - shared;
  return union > 0 && (shared / union) >= 0.5;
}

export function normalizeAdvisorSettings(input = {}, base = DEFAULT_ADVISOR_SETTINGS) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw Object.assign(new Error('Advisor settings must be an object.'), { code: 'INVALID_ADVISOR', status: 400 });
  }
  const allowed = new Set(Object.keys(DEFAULT_ADVISOR_SETTINGS));
  for (const key of Object.keys(input)) {
    if (!allowed.has(key)) {
      throw Object.assign(new Error(`Unknown advisor setting: ${key}`), { code: 'INVALID_ADVISOR', status: 400 });
    }
  }
  const modeRaw = input.mode !== undefined ? String(input.mode || '').trim().toLowerCase() : (base.mode || 'off');
  if (!VALID_MODES.has(modeRaw)) {
    throw Object.assign(new Error(`Invalid advisor mode: ${input.mode}. Use off, digest, or interject.`), { code: 'INVALID_ADVISOR', status: 400 });
  }
  const bool = (key, fallback) => {
    if (input[key] === undefined) return Boolean(base[key] ?? fallback);
    if (typeof input[key] !== 'boolean') {
      throw Object.assign(new Error(`Advisor setting "${key}" must be a boolean.`), { code: 'INVALID_ADVISOR', status: 400 });
    }
    return input[key];
  };
  let minTasks = base.minTasksBetweenAutoRuns ?? DEFAULT_ADVISOR_SETTINGS.minTasksBetweenAutoRuns;
  if (input.minTasksBetweenAutoRuns !== undefined) {
    const n = Number(input.minTasksBetweenAutoRuns);
    if (!Number.isInteger(n) || n < 1 || n > 50) {
      throw Object.assign(new Error('minTasksBetweenAutoRuns must be an integer between 1 and 50.'), { code: 'INVALID_ADVISOR', status: 400 });
    }
    minTasks = n;
  }
  return {
    mode: modeRaw,
    useOverseerLlm: bool('useOverseerLlm', true),
    allowPromptProposals: bool('allowPromptProposals', true),
    allowSkillProposals: bool('allowSkillProposals', true),
    allowFrameworkProposals: bool('allowFrameworkProposals', true),
    minTasksBetweenAutoRuns: minTasks,
  };
}

const CORRECTION_SIGNAL_RE = /\b(?:no,?\s+(?:don'?t|do not|never|stop)|actually,?\s+(?:use|prefer|make|always)|please\s+(?:always|never)|stop\s+(?:using|adding|writing)|remember\s+to\b|from\s+now\s+on\b)/i;

/**
 * 0ms deterministic telemetry collector over local SQLite tasks, events,
 * memories, HyperTuner, and privacy/overwatch posture.
 */
export function collectAdvisorSignals({ store, runtime = null, focusTaskId = null } = {}) {
  const allTasks = (store?.listTasks?.() || []).filter(t => t && !t.fixtureId && !t.crewMember && !t.importedFrom);
  const recentTasks = allTasks.slice(0, 25);
  const focusTask = focusTaskId ? allTasks.find(t => t.id === focusTaskId) || null : null;

  const toolErrorCounts = new Map();
  const providerRefusalCounts = new Map();
  const corrections = [];
  const highFrictionTasks = [];
  const objectivePrefixBuckets = new Map();
  let shellTasksCount = 0;

  for (const task of recentTasks) {
    if (task.execution?.enabled) shellTasksCount += 1;
    const events = store.getRecentEvents(task.id, 100);
    let toolErrors = 0;
    let refusals = 0;
    let retries = Number(task.recoveries || 0);
    const retryTriggers = new Map();
    const retryChanges = new Set();
    const retryTrace = [];
    let pendingRetryEntry = null;

    for (const ev of events) {
      if (ev.type === 'tool.completed') {
        if (ev.data?.result?.ok === false || ev.data?.status === 'failed') {
          toolErrors += 1;
          const code = ev.data?.result?.error?.code || ev.data?.error?.code || 'TOOL_ERROR';
          const key = `${ev.data?.name || 'tool'}:${code}`;
          toolErrorCounts.set(key, (toolErrorCounts.get(key) || 0) + 1);
        } else if (pendingRetryEntry) {
          pendingRetryEntry.advanced = true;
        }
      } else if (ev.type === 'overseer.judged' && ev.data?.isRefusal) {
        refusals += 1;
        const pid = ev.data?.providerId || task.providerId || 'unknown';
        providerRefusalCounts.set(pid, (providerRefusalCounts.get(pid) || 0) + 1);
      } else if (ev.type === 'recovery.started') {
        const trigger = normalizeTriggerCode(ev.data?.triggerCode || ev.data?.diagnosis || ev.data?.incident?.code, 'RECOVERY');
        retryTriggers.set(trigger, (retryTriggers.get(trigger) || 0) + 1);
        const changes = [];
        if (ev.data?.prevStrategy && ev.data?.strategy && ev.data.prevStrategy !== ev.data.strategy) {
          changes.push(`strategy:${ev.data.prevStrategy}->${ev.data.strategy}`);
          retryChanges.add('strategy_change');
        }
        pendingRetryEntry = {
          attempt: Number(ev.data?.attempt || retryTrace.length + 1),
          trigger,
          detail: String(ev.data?.triggerDetail || ev.data?.incident?.message || '').slice(0, 120),
          changed: changes,
          advanced: false,
        };
        retryTrace.push(pendingRetryEntry);
      } else if (ev.type === 'routing.retry_scheduled') {
        const trigger = normalizeTriggerCode(ev.data?.triggerCode || ev.data?.diagnosis || ev.data?.reason, 'TRANSPORT_RETRY');
        retryTriggers.set(trigger, (retryTriggers.get(trigger) || 0) + 1);
        const ms = ev.data?.backoffMs ?? ev.data?.retryAfterMs;
        const backoffTag = ms ? `backoff:${ms}ms` : 'backoff_retry';
        retryChanges.add('backoff_retry');
        if (pendingRetryEntry) {
          pendingRetryEntry.changed.push(backoffTag);
        } else {
          pendingRetryEntry = { attempt: retryTrace.length + 1, trigger, detail: '', changed: [backoffTag], advanced: false };
          retryTrace.push(pendingRetryEntry);
        }
      } else if (ev.type === 'routing.reframe_retry' || ev.type === 'owner.refusal_reported') {
        const trigger = normalizeTriggerCode(ev.data?.triggerCode || ev.data?.reason || (ev.type === 'owner.refusal_reported' ? 'OWNER_REFUSAL_REPORTED' : 'REFRAME_RETRY'));
        retryTriggers.set(trigger, (retryTriggers.get(trigger) || 0) + 1);
        retryChanges.add('reframe');
        pendingRetryEntry = { attempt: retryTrace.length + 1, trigger, detail: String(ev.data?.reason || '').slice(0, 120), changed: ['reframe'], advanced: false };
        retryTrace.push(pendingRetryEntry);
      } else if (ev.type === 'model.switched') {
        const tag = `model:${ev.data?.from || '?'}->${ev.data?.to || '?'}`;
        retryChanges.add('model_switch');
        if (pendingRetryEntry) pendingRetryEntry.changed.push(tag);
      } else if (ev.type === 'routing.profile_changed') {
        const tag = `profile:maxOut=${ev.data?.requestProfile?.maxOutputTokens || '?'}`;
        retryChanges.add('profile_change');
        if (pendingRetryEntry) pendingRetryEntry.changed.push(tag);
      } else if (ev.type === 'routing.strategy_changed') {
        const tag = `strategy:${ev.data?.strategy || '?'}`;
        retryChanges.add('strategy_change');
        if (pendingRetryEntry) pendingRetryEntry.changed.push(tag);
      } else if (ev.type === 'reframe.applied') {
        const tag = `reframe:pass${ev.data?.pass || 1}`;
        retryChanges.add('reframe');
        if (pendingRetryEntry) pendingRetryEntry.changed.push(tag);
      } else if (ev.type === 'context.compacted') {
        retryChanges.add('compacted');
        if (pendingRetryEntry) pendingRetryEntry.changed.push('compacted');
      } else if (ev.type === 'model.response' && pendingRetryEntry) {
        const resp = ev.data?.response;
        const okResp = !ev.data?.error && !ev.data?.superseded && (!resp || (resp.type !== 'error' && resp.finish !== 'refusal'));
        if (okResp) pendingRetryEntry.advanced = true;
        pendingRetryEntry = null;
      }
    }

    const rawObjective = String(task.objective || '').trim();
    const isInternalAutomatedTask = Boolean(
      task.dreamCycle
      || task.scheduleId
      || task.autopilotGoalId
      || task.benchmarkId
      || /(?:^|[\\/])(?:fixtures|bench)[\\/]/i.test(String(task.sourcePath || ''))
      || /^You are running \*?\*?Dream Mode/i.test(rawObjective)
      || /^\[?(?:Dream Mode|Cron|Autopilot|NorthStar)\b/i.test(String(task.title || '').trim())
    );

    // Mine user follow-up corrections (e.g. "always use ...", "never add ...")
    if (!isInternalAutomatedTask) {
      for (const f of (task.followups || [])) {
        const msg = String(f?.message || '').trim();
        if (msg.length >= 12 && msg.length <= 420 && CORRECTION_SIGNAL_RE.test(msg)) {
          corrections.push({ taskId: task.id, taskTitle: String(task.title || '').slice(0, 70), text: msg.slice(0, 240) });
        }
      }

      // Track repeated user prompt intents (first 5 normalized words) for /skill suggestions
      const objNorm = rawObjective.toLowerCase().replace(/[^a-z0-9\s]+/g, ' ').trim();
      const words = objNorm.split(/\s+/).filter(Boolean);
      if (words.length >= 5) {
        const prefix = words.slice(0, 5).join(' ');
        if (!objectivePrefixBuckets.has(prefix)) objectivePrefixBuckets.set(prefix, []);
        objectivePrefixBuckets.get(prefix).push({ taskId: task.id, title: String(task.title || '').slice(0, 80), objective: rawObjective.slice(0, 220) });
      }
    }

    const windowedRetries = [...retryTriggers.values()].reduce((sum, n) => sum + n, 0);
    const effectiveRetries = events.length >= 100 ? windowedRetries : Math.max(windowedRetries, retries);
    if (effectiveRetries > windowedRetries) {
      const missing = effectiveRetries - windowedRetries;
      const fallbackTrigger = normalizeTriggerCode(task.lastIncident?.code || task.blocker?.code, 'PRIOR_RECOVERY');
      retryTriggers.set(fallbackTrigger, (retryTriggers.get(fallbackTrigger) || 0) + missing);
      if (!retryTrace.length) {
        retryTrace.push({
          attempt: effectiveRetries,
          trigger: fallbackTrigger,
          changed: ['recorded_prior_recovery'],
          advanced: task.status === 'completed',
        });
      }
    }
    if (effectiveRetries >= 2 || refusals >= 1 || toolErrors >= 3) {
      const recentTrace = retryTrace.slice(-6).map(r => ({
        attempt: r.attempt,
        trigger: r.trigger,
        changed: r.changed.length ? [...new Set(r.changed)] : ['none'],
        advanced: r.advanced,
      }));
      highFrictionTasks.push({
        taskId: task.id,
        title: String(task.title || task.id).slice(0, 80),
        providerId: task.providerId || null,
        status: task.status,
        retries: effectiveRetries,
        refusals,
        toolErrors,
        retryTriggers: Object.fromEntries(retryTriggers),
        retryChanges: [...retryChanges],
        retryTrace: recentTrace,
      });
    }
  }

  const repeatedWorkflows = [...objectivePrefixBuckets.entries()]
    .filter(([, items]) => items.length >= 2)
    .sort((a, b) => b[1].length - a[1].length)
    .slice(0, 4)
    .map(([prefix, items]) => ({ prefix, count: items.length, sample: items[0].objective }));

  const topToolErrors = [...toolErrorCounts.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 6)
    .map(([key, count]) => ({ key, count }));

  const topRefusalProviders = [...providerRefusalCounts.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 4)
    .map(([providerId, count]) => ({ providerId, count }));

  const hypertuner = runtime?.getHyperTuner?.() || null;
  const overwatch = runtime?.getOverwatch?.() || null;
  const transparency = runtime?.getTransparencyConfig?.() || {};
  const memoryCount = runtime?.memory?.listMemories?.({ limit: 5 })?.total ?? 0;

  return {
    sampledTasks: recentTasks.length,
    focusTask: focusTask ? {
      id: focusTask.id,
      title: String(focusTask.title || '').slice(0, 90),
      status: focusTask.status,
      providerId: focusTask.providerId || null,
      recoveries: Number(focusTask.recoveries || 0),
    } : null,
    shellTasksCount,
    highFrictionTasks: highFrictionTasks.slice(0, 6),
    topToolErrors,
    topRefusalProviders,
    corrections: corrections.slice(0, 8),
    repeatedWorkflows,
    hypertunerMode: hypertuner?.mode || 'passive',
    overwatchMode: overwatch?.settings?.mode || 'off',
    hasCustomAppend: Boolean(String(transparency?.prompts?.customAppend || '').trim()),
    memoryCount,
  };
}

function buildDeterministicProposals(signals, settings, extraSecrets = []) {
  const proposals = [];

  // 1. Repeated user corrections -> Memory 3.0 preference or Prompt customAppend rule
  if (signals.corrections.length >= 2 && settings.allowPromptProposals !== false) {
    const safeCorrections = signals.corrections
      .map(c => ({ ...c, text: redactOutboundText(c.text, extraSecrets).text.replace(/\0/g, '').trim() }))
      .filter(c => c.text && !detectMemoryPoisoning('', c.text).blocked);
    if (safeCorrections.length >= 2) {
      const bullets = safeCorrections.slice(0, 3).map(c => `- ${c.text}`).join('\n');
      proposals.push({
        kind: 'memory_rule',
        impact: 'high',
        title: 'Save recurring preferences into persistent Memory 3.0',
        rationale: `You corrected agents ${safeCorrections.length} times across recent chats (e.g. "${safeCorrections[0].text.slice(0, 90)}"). Saving these as a global preference prevents repeating them.`,
        evidence: `${safeCorrections.length} user correction follow-ups observed across recent sessions`,
        action: {
          type: 'save_memory',
          target: 'global',
          title: 'Owner Recurring Style & Workflow Preferences',
          content: `Derived from recurring owner corrections:\n${bullets}`,
          tags: ['preference', 'advisor'],
        },
      });
    }
  }

  // 2. Repeated workflow prompt -> Reusable /skill
  if (signals.repeatedWorkflows.length > 0 && settings.allowSkillProposals !== false) {
    const wf = signals.repeatedWorkflows[0];
    const cleanSample = redactOutboundText(wf.sample, extraSecrets).text.replace(/\0/g, '').trim();
    if (cleanSample && !detectMemoryPoisoning(wf.prefix, cleanSample).blocked) {
      const slug = wf.prefix.replace(/[^a-z0-9]+/g, '-').replace(/^[_-]+|[_-]+$/g, '').slice(0, 28) || 'saved-workflow';
      proposals.push({
        kind: 'skill_create',
        impact: 'medium',
        title: `Turn repeated prompt into reusable /${slug} skill`,
        rationale: `You ran a very similar prompt ${wf.count} times ("${cleanSample.slice(0, 100)}"). Packaging it as a reusable /skill makes it 1-command fast and consistent.`,
        evidence: `${wf.count} matching prompts starting with "${wf.prefix}"`,
        action: {
          type: 'save_skill',
          target: slug,
          name: slug,
          description: `Reusable workflow distilled from ${wf.count} recent tasks`,
          body: `${cleanSample}\n\nAdditional context: $ARGUMENTS`,
        },
      });
    }
  }

  // 3. Repeated tool errors -> Targeted prompt rule or framework idea
  if (signals.topToolErrors.length > 0) {
    const top = signals.topToolErrors[0];
    if (top.count >= 3 && settings.allowPromptProposals !== false) {
      const appendText = redactOutboundText(
        `Before calling ${top.key.split(':')[0]}, double-check exact arguments and current file/state hashes to prevent ${top.key.split(':')[1] || 'tool'} errors.`,
        extraSecrets
      ).text.replace(/\0/g, '').trim();
      if (appendText && !detectMemoryPoisoning('', appendText).blocked) {
        proposals.push({
          kind: 'prompt_patch',
          impact: 'high',
          title: `Add guardrail for recurring ${top.key} errors`,
          rationale: `${top.key} failed ${top.count} times across recent sessions. Appending a concise pre-call check to your Global System Appendix cuts wasted retries.`,
          evidence: `${top.count}× ${top.key} failures in recent tool traces`,
          action: {
            type: 'append_prompt',
            target: 'customAppend',
            appendText,
          },
        });
      }
    }
  }

  // 4. Shell execution used while Overwatch is still Off -> Routing/Safety tune
  if (signals.shellTasksCount >= 2 && signals.overwatchMode === 'off') {
    proposals.push({
      kind: 'routing_tune',
      impact: 'medium',
      title: 'Enable daily Overseer Overwatch security sweeps',
      rationale: `Agents executed shell commands in ${signals.shellTasksCount} recent tasks while Overwatch is currently Off. Enabling a daily scheduled sweep costs 0 tokens when idle and catches injected scripts or dropped binaries.`,
      evidence: `${signals.shellTasksCount} shell-enabled tasks · Overwatch mode=off`,
      action: {
        type: 'update_overwatch',
        target: 'overwatch',
        patch: { mode: 'scheduled', schedule: '0 9 * * *' },
      },
    });
  }

  // 5. High-friction tasks -> Framework improvement idea
  if (signals.highFrictionTasks.length >= 2 && settings.allowFrameworkProposals !== false) {
    const summaryList = signals.highFrictionTasks.slice(0, 3).map(t => `${t.title} (${t.retries} retries, ${t.toolErrors} tool errs)`).join('; ');
    proposals.push({
      kind: 'framework_idea',
      impact: 'medium',
      title: 'Investigate recurring high-friction recovery loop in harness',
      rationale: `${signals.highFrictionTasks.length} recent tasks hit elevated retries or tool errors (${summaryList}). Auditing the failing tool schemas or adding a pre-flight validation helper in G0DM0D3 could eliminate this drag.`,
      evidence: `${signals.highFrictionTasks.length} high-friction runs in last ${signals.sampledTasks} tasks`,
      action: {
        type: 'framework_spec',
        target: 'framework',
        spec: `Framework improvement brief:\n- Observed friction: ${summaryList}\n- Top tool errors: ${signals.topToolErrors.map(e => `${e.key} (${e.count}x)`).join(', ') || 'none'}\n- Goal: Identify root cause of retries/errors and harden tool error hints or recovery transitions.`,
      },
    });
  }

  return proposals;
}

function sanitizeLlmProposals(rawList, settings, extraSecrets = []) {
  if (!Array.isArray(rawList)) return [];
  const out = [];
  for (const item of rawList.slice(0, 5)) {
    if (!item || typeof item !== 'object') continue;
    const kind = VALID_KINDS.has(item.kind) ? item.kind : 'framework_idea';
    if (kind === 'prompt_patch' && settings.allowPromptProposals === false) continue;
    if (kind === 'skill_create' && settings.allowSkillProposals === false) continue;
    if (kind === 'framework_idea' && settings.allowFrameworkProposals === false) continue;
    const title = redactOutboundText(String(item.title || '').replace(/[\0\r\n]+/g, ' ').trim(), extraSecrets).text.slice(0, 120);
    const rationale = redactOutboundText(String(item.rationale || '').replace(/\0/g, '').trim(), extraSecrets).text.slice(0, 360);
    if (!title || !rationale) continue;
    const impact = VALID_IMPACTS.has(item.impact) ? item.impact : 'medium';
    const evidence = redactOutboundText(String(item.evidence || 'Synthesized from recent local telemetry').replace(/\0/g, '').trim(), extraSecrets).text.slice(0, 200);
    let action = null;
    if (kind === 'prompt_patch' && typeof item.appendText === 'string' && item.appendText.trim()) {
      const cleanAppend = redactOutboundText(item.appendText.replace(/\0/g, '').trim(), extraSecrets).text.slice(0, 600);
      if (detectMemoryPoisoning(title, cleanAppend).blocked) continue;
      action = {
        type: 'append_prompt',
        target: 'customAppend',
        appendText: cleanAppend,
      };
    } else if (kind === 'skill_create' && typeof item.skillName === 'string' && typeof item.skillBody === 'string' && item.skillBody.trim()) {
      const slug = item.skillName.toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^[_-]+|[_-]+$/g, '').slice(0, 36) || 'advisor-skill';
      const cleanDesc = redactOutboundText(String(item.skillDescription || title).replace(/[\0\r\n]+/g, ' ').trim(), extraSecrets).text.slice(0, 160);
      const cleanBody = redactOutboundText(item.skillBody.replace(/\0/g, '').trim(), extraSecrets).text.slice(0, 2000);
      if (detectMemoryPoisoning(cleanDesc, cleanBody).blocked) continue;
      action = {
        type: 'save_skill',
        target: slug,
        name: slug,
        description: cleanDesc,
        body: cleanBody,
      };
    } else if (kind === 'memory_rule' && typeof item.memoryContent === 'string' && item.memoryContent.trim()) {
      const cleanMemTitle = redactOutboundText(String(item.memoryTitle || title).replace(/[\0\r\n]+/g, ' ').trim(), extraSecrets).text.slice(0, 100);
      const cleanMemBody = redactOutboundText(item.memoryContent.replace(/\0/g, '').trim(), extraSecrets).text.slice(0, 800);
      if (!cleanMemTitle || !cleanMemBody || detectMemoryPoisoning(cleanMemTitle, cleanMemBody).blocked) continue;
      action = {
        type: 'save_memory',
        target: 'global',
        title: cleanMemTitle,
        content: cleanMemBody,
        tags: ['advisor', 'preference'],
      };
    } else if (kind === 'framework_idea') {
      action = {
        type: 'framework_spec',
        target: 'framework',
        spec: redactOutboundText(String(item.spec || `${title}\n\n${rationale}`).replace(/\0/g, '').trim(), extraSecrets).text.slice(0, 1200),
      };
    }
    if (!action) continue;
    out.push({ kind, impact, title, rationale, evidence, action });
  }
  return out;
}

async function synthesizeLlmProposals({ overseer, signals, settings, customInstructions = '', privacy, getPrivacy = null, onOutbound, extraSecrets, signal }) {
  if (!overseer?.provider) return null;
  const system = buildOverseerSystem([
    'TASK: You are Overseer Advisor — a sharp, low-noise systems architect reviewing local session telemetry to propose high-leverage upgrades to the user\'s prompts, reusable /skills, persistent Memory 3.0 preferences, or the G0DM0D3/G0DC0D3 framework itself.',
    'STRICT RULES:',
    '- Quality over quantity: return 0–3 genuinely high-signal proposals backed by concrete evidence in the telemetry. Never invent fluff or generic tips when everything is already running smoothly.',
    '- Keep every proposal surgical, non-destructive, and immediately actionable.',
    '- Return ONLY raw valid JSON:',
    '{"headline":"<=120 chars summary","proposals":[{"kind":"prompt_patch"|"skill_create"|"memory_rule"|"framework_idea","impact":"high"|"medium"|"low","title":"<=90 chars","rationale":"1-2 sentences citing concrete evidence","evidence":"brief metric/signal","appendText":"for prompt_patch only","skillName":"for skill_create","skillDescription":"for skill_create","skillBody":"for skill_create","memoryTitle":"for memory_rule","memoryContent":"for memory_rule","spec":"for framework_idea"}]}',
  ].join('\n'), customInstructions);
  const user = JSON.stringify({
    signals,
    allowedKinds: [
      ...(settings.allowPromptProposals !== false ? ['prompt_patch', 'memory_rule'] : ['memory_rule']),
      ...(settings.allowSkillProposals !== false ? ['skill_create'] : []),
      ...(settings.allowFrameworkProposals !== false ? ['framework_idea'] : []),
    ],
  });
  const res = await callOverseerChain({
    provider: overseer.provider,
    backupProviders: overseer.backupProviders || [],
    system,
    user,
    privacy: privacy || DEFAULT_PRIVACY_SETTINGS,
    ...(typeof getPrivacy === 'function' ? { getPrivacy } : {}),
    onOutbound,
    extraSecrets,
    signal,
    maxTokens: 4096,
  });
  if (!res.ok || !res.json) return null;
  return {
    providerId: res.providerId || overseer.provider.id,
    headline: typeof res.json.headline === 'string' && res.json.headline.trim() ? res.json.headline.trim().slice(0, 140) : null,
    proposals: sanitizeLlmProposals(res.json.proposals, settings, extraSecrets),
  };
}

export async function runAdvisorAnalysis({
  store,
  runtime = null,
  settings = DEFAULT_ADVISOR_SETTINGS,
  overseer = null,
  dismissedKeys = [],
  existingProposals = [],
  focusTaskId = null,
  trigger = 'manual',
  privacy = DEFAULT_PRIVACY_SETTINGS,
  getPrivacy = null,
  onOutbound,
  extraSecrets,
  signal,
} = {}) {
  const startedAt = Date.now();
  const signals = collectAdvisorSignals({ store, runtime, focusTaskId });
  const detProposals = buildDeterministicProposals(signals, settings, extraSecrets);

  let llmResult = null;
  if (settings.useOverseerLlm !== false && overseer?.provider && (signals.sampledTasks > 0 || trigger === 'manual')) {
    try {
      llmResult = await synthesizeLlmProposals({
        overseer,
        signals,
        settings,
        customInstructions: overseer.settings?.customInstructions || '',
        privacy,
        getPrivacy,
        onOutbound,
        extraSecrets,
        signal,
      });
    } catch {}
  }

  const dismissedSet = new Set(Array.isArray(dismissedKeys) ? dismissedKeys : []);
  const existingByFp = new Map((Array.isArray(existingProposals) ? existingProposals : []).map(p => [p.fingerprint, p]));

  const combined = [...(llmResult?.proposals || []), ...detProposals];
  const fresh = [];
  const seenFp = new Set();

  for (const raw of combined) {
    const fp = fingerprintProposal(raw);
    if (seenFp.has(fp) || dismissedSet.has(fp)) continue;
    if (fresh.some(existing => isSemanticallyDuplicateProposal(existing, raw))) continue;
    const prev = existingByFp.get(fp);
    if (prev && prev.status === 'applied') continue;
    seenFp.add(fp);
    fresh.push({
      id: prev?.id || `adv-${randomUUID().slice(0, 10)}`,
      fingerprint: fp,
      status: 'open',
      source: llmResult?.proposals?.includes(raw) ? `overseer:${llmResult.providerId}` : 'local:telemetry',
      createdAt: prev?.createdAt || new Date().toISOString(),
      ...raw,
    });
  }

  const merged = [...fresh];
  for (const old of (Array.isArray(existingProposals) ? existingProposals : [])) {
    if (!old || old.status === 'dismissed' || dismissedSet.has(old.fingerprint)) continue;
    if (seenFp.has(old.fingerprint)) continue;
    if (merged.some(kept => isSemanticallyDuplicateProposal(kept, old))) continue;
    seenFp.add(old.fingerprint);
    merged.push(old);
  }

  return {
    ok: true,
    trigger,
    ranAt: new Date().toISOString(),
    durationMs: Math.max(1, Date.now() - startedAt),
    providerId: llmResult?.providerId || null,
    headline: llmResult?.headline || (fresh.length
      ? `${fresh.length} concrete improvement${fresh.length === 1 ? '' : 's'} spotted across ${signals.sampledTasks} recent tasks.`
      : `Everything looks tuned cleanly across ${signals.sampledTasks} recent tasks — no urgent changes needed.`),
    newCount: fresh.length,
    proposals: merged.slice(0, MAX_PROPOSALS),
    signalsSummary: {
      sampledTasks: signals.sampledTasks,
      highFrictionCount: signals.highFrictionTasks.length,
      correctionsCount: signals.corrections.length,
      repeatedWorkflowsCount: signals.repeatedWorkflows.length,
    },
  };
}

async function resolveNonCollidingSkillSlug(dataDir, rawSlug) {
  const base = String(rawSlug || 'advisor-skill').toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^[_-]+|[_-]+$/g, '').slice(0, 42) || 'advisor-skill';
  if (!dataDir) return base;
  const skillsDir = path.join(path.resolve(dataDir), 'skills');
  for (let i = 0; i < 10; i++) {
    const candidate = i === 0 ? base : `${base.slice(0, 38)}-${i + 1}`;
    try {
      await fs.lstat(path.join(skillsDir, `${candidate}.md`));
    } catch (err) {
      if (err?.code === 'ENOENT') return candidate;
      return candidate;
    }
  }
  return `${base.slice(0, 36)}-${randomUUID().slice(0, 4)}`;
}

export async function applyAdvisorProposal({ proposal, runtime, dataDir, extraSecrets = null }) {
  if (!proposal || !proposal.action) {
    throw Object.assign(new Error('Proposal has no executable action.'), { status: 400, code: 'INVALID_PROPOSAL' });
  }
  const secrets = Array.isArray(extraSecrets) ? extraSecrets : (runtime?.outboundOptions?.().extraSecrets || []);
  const act = proposal.action;

  if (act.type === 'append_prompt') {
    const current = runtime.getTransparencyConfig?.() || {};
    const existing = String(current.prompts?.customAppend || '').trim();
    const rawAddition = String(act.appendText || '').replace(/\0/g, '').trim();
    if (!rawAddition) throw Object.assign(new Error('Prompt addition is empty.'), { status: 400, code: 'INVALID_PROPOSAL' });
    const addition = redactOutboundText(rawAddition, secrets).text.trim();
    if (detectMemoryPoisoning(proposal.title || '', addition).blocked) {
      throw Object.assign(new Error('Refused to append prompt text matching injection/exfiltration signatures.'), { status: 400, code: 'ADVISOR_UNSAFE_CONTENT' });
    }
    const nextText = existing.includes(addition) ? existing : (existing ? `${existing}\n\n${addition}` : addition);
    if (nextText.length > 32768) {
      throw Object.assign(new Error('Global System Appendix would exceed the 32 KiB limit.'), { status: 400, code: 'PROMPT_APPEND_LIMIT' });
    }
    runtime.updateTransparency({ prompts: { customAppend: nextText } });
    return { applied: true, detail: 'Appended rule to Global System Appendix (Settings → Advanced).' };
  }

  if (act.type === 'save_skill') {
    const cleanDescription = redactOutboundText(String(act.description || proposal.title || '').replace(/[\0\r\n]+/g, ' ').trim(), secrets).text.slice(0, 160);
    const cleanBody = redactOutboundText(String(act.body || '').replace(/\0/g, '').trim(), secrets).text;
    if (!cleanBody) throw Object.assign(new Error('Skill body is empty.'), { status: 400, code: 'INVALID_PROPOSAL' });
    if (detectMemoryPoisoning(cleanDescription, cleanBody).blocked) {
      throw Object.assign(new Error('Refused to create skill matching injection/exfiltration signatures.'), { status: 400, code: 'ADVISOR_UNSAFE_CONTENT' });
    }
    const uniqueSlug = await resolveNonCollidingSkillSlug(dataDir, act.name);
    const skill = await saveUserSkill(dataDir, {
      name: uniqueSlug,
      description: cleanDescription,
      body: cleanBody,
      mode: 'any',
    });
    return { applied: true, detail: `Saved reusable skill /${skill.name}.`, skill };
  }

  if (act.type === 'save_memory') {
    const cleanTitle = redactOutboundText(String(act.title || proposal.title || '').replace(/[\0\r\n]+/g, ' ').trim(), secrets).text.slice(0, 100);
    const cleanContent = redactOutboundText(String(act.content || '').replace(/\0/g, '').trim(), secrets).text.slice(0, 4000);
    if (!cleanTitle || !cleanContent) throw Object.assign(new Error('Memory content is empty.'), { status: 400, code: 'INVALID_PROPOSAL' });
    if (detectMemoryPoisoning(cleanTitle, cleanContent).blocked) {
      throw Object.assign(new Error('Refused to save memory matching injection/exfiltration signatures.'), { status: 400, code: 'ADVISOR_UNSAFE_CONTENT' });
    }
    const saved = runtime.memory.saveMemory({
      title: cleanTitle,
      content: cleanContent,
      scope: 'global',
      kind: 'preference',
      importance: 0.85,
      tags: Array.isArray(act.tags) ? act.tags : ['advisor'],
      checkAdmission: true,
    });
    return { applied: true, detail: `Saved "${cleanTitle}" into global Memory 3.0.`, memory: saved };
  }

  if (act.type === 'update_overwatch') {
    const cur = runtime.getOverwatch?.()?.settings;
    if (cur?.mode === 'active') {
      return { applied: true, detail: 'Overwatch is already in Active Monitor mode (kept stricter setting).' };
    }
    runtime.updateOverwatch(act.patch || { mode: 'scheduled', schedule: '0 9 * * *' });
    return { applied: true, detail: 'Updated Overseer Overwatch schedule.' };
  }

  if (act.type === 'framework_spec') {
    return {
      applied: true,
      kind: 'framework_spec',
      spec: act.spec || proposal.rationale,
      detail: 'Framework improvement brief ready to copy or launch in GODCODƎ.',
    };
  }

  throw Object.assign(new Error(`Unsupported proposal action type: ${act.type}`), { status: 400, code: 'INVALID_PROPOSAL' });
}

export { MAX_PROPOSALS, MAX_DISMISSED };
