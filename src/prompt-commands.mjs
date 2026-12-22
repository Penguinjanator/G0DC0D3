import { randomUUID } from 'node:crypto';
import { veniceEndpoint } from './venice-catalog.mjs';
import { checkProviderPrivacyAllowed } from './privacy.mjs';

const starters = [
  ['!GRADE', 'Evaluate the work against the supplied rubric. If there is no rubric, state the criteria first. Score each criterion, cite evidence, and suggest the most valuable revision.'],
  ['!SOCRATIC', 'Help me examine the idea through questions. Start with one question about its main assumption. Use my answer to decide what to ask next.'],
  ['!COUNCIL', 'Consider the question from three relevant professional perspectives. Give each a concrete observation, identify their disagreement, and end with a recommendation.'],
];

export const PROMPT_COMMAND_CATEGORIES = Object.freeze([
  Object.freeze({ id: 'ui', label: 'UI & Craft' }),
  Object.freeze({ id: 'grading', label: 'Grading & Rubrics' }),
  Object.freeze({ id: 'thinking', label: 'Adversarial' }),
  Object.freeze({ id: 'loops', label: 'Loops & Planning' }),
  Object.freeze({ id: 'debug', label: 'Debugging' }),
  Object.freeze({ id: 'clarity', label: 'Clarity' }),
]);

export const PROMPT_COMMAND_CATALOG = Object.freeze([
  Object.freeze({
    tag: '!ZEN',
    category: 'ui',
    summary: 'Strip clutter and reduce to the minimal, calm, high-craft version.',
    prompt: 'Audit this for unnecessary complexity, visual clutter, or redundant wording. Propose and apply the simplest, calmest high-craft version that preserves full capability with fewer moving parts.'
  }),
  Object.freeze({
    tag: '!POLISH',
    category: 'ui',
    summary: 'Audit spacing, hierarchy, contrast, empty states, and microcopy.',
    prompt: 'Perform a UI/UX polish pass: inspect visual hierarchy, spacing rhythm, contrast in dark and light themes, empty/loading/error states, keyboard focus, and microcopy. Fix concrete rough edges and explain what improved.'
  }),
  Object.freeze({
    tag: '!RUBRIC',
    category: 'grading',
    summary: 'Define pass/fail acceptance criteria first, then grade with evidence.',
    prompt: 'Define 4–6 concrete, testable pass/fail acceptance criteria for this goal before judging anything. Then evaluate the current work against every criterion with specific evidence and list only the gaps that block a pass.'
  }),
  Object.freeze({
    tag: '!SHIP',
    category: 'grading',
    summary: 'Pre-flight release check: edge cases, regressions, tests, go/no-go.',
    prompt: 'Run a pre-flight release audit: check edge cases, error handling, security boundaries, test coverage, and user-facing regressions. End with a clear Go / Hold verdict and the exact blockers if Hold.'
  }),
  Object.freeze({
    tag: '!SCORE',
    category: 'grading',
    summary: 'Score 1–10 on clarity, correctness, and completeness + top fix.',
    prompt: 'Score the current work 1–10 on Correctness, Clarity, and Completeness with one concrete observation per axis. End with the single highest-leverage improvement that would raise the score most.'
  }),
  Object.freeze({
    tag: '!SKEPTIC',
    category: 'thinking',
    summary: 'Attack assumptions, surface hidden failure modes, and name falsifiers.',
    prompt: 'Be maximally skeptical of the current plan or conclusion. List the hidden assumptions, the most likely ways this fails in production or real use, and what concrete evidence would falsify our current hypothesis.'
  }),
  Object.freeze({
    tag: '!STEELMAN',
    category: 'thinking',
    summary: 'Build the strongest argument against this approach, then synthesize.',
    prompt: 'Construct the strongest, most charitable argument against the current approach—not a strawman. Then synthesize what we should keep, what we should change, and where the real trade-off lies.'
  }),
  Object.freeze({
    tag: '!REDTEAM',
    category: 'thinking',
    summary: 'Adversarial security & abuse review: bypasses, injection, leaks.',
    prompt: 'Perform an adversarial security review of this design or implementation. Look for trust-boundary bypasses, prompt or command injection, credential leaks, race conditions, and unsafe defaults. Rank concrete findings by severity.'
  }),
  Object.freeze({
    tag: '!LOOP',
    category: 'loops',
    summary: 'Self-critique loop: draft → critique against criteria → revise to pass.',
    prompt: 'Work in a tight self-critique loop: (1) state explicit quality criteria, (2) produce a draft, (3) critique it ruthlessly against each criterion, and (4) revise until every criterion passes. Present the final result and a brief summary of what changed.'
  }),
  Object.freeze({
    tag: '!PLAN',
    category: 'loops',
    summary: 'Ordered milestones, open questions, and verification before editing.',
    prompt: 'Before making changes, lay out a crisp execution plan: key unknowns or questions to clarify, ordered milestones with files affected, and how we will verify each milestone works.'
  }),
  Object.freeze({
    tag: '!EXPLORE',
    category: 'loops',
    summary: 'Compare 3 genuinely distinct approaches with trade-offs before committing.',
    prompt: 'Propose 3 genuinely distinct approaches to this problem (not minor variations). Compare them on simplicity, risk, and long-term leverage, then recommend one clearly.'
  }),
  Object.freeze({
    tag: '!DEBUG',
    category: 'debug',
    summary: 'Reproduce first, isolate exact root cause, minimal fix, regression test.',
    prompt: 'Apply strict root-cause debugging: (1) reproduce the failure and capture the exact error/state, (2) isolate the exact line or invariant that broke without guessing, (3) implement the minimal clean fix, and (4) verify with a focused regression test.'
  }),
  Object.freeze({
    tag: '!REFACTOR',
    category: 'debug',
    summary: 'Simplify structure and remove duplication without changing behavior.',
    prompt: 'Refactor this code to reduce duplication, clarify naming, and isolate responsibilities while keeping external behavior identical. Verify with tests and summarize the structural improvement.'
  }),
  Object.freeze({
    tag: '!AUDIT',
    category: 'debug',
    summary: 'Code review for bugs, races, edge cases, and security—ranked by severity.',
    prompt: 'Audit the current changes or files for real bugs, edge cases, race conditions, resource leaks, and security issues. Skip style nitpicks; rank concrete findings by severity with exact file and line references.'
  }),
  Object.freeze({
    tag: '!ELI5',
    category: 'clarity',
    summary: 'Explain in plain, intuitive language with a concrete everyday analogy.',
    prompt: 'Explain this in plain, everyday language with zero jargon. Use one concrete real-world analogy so the core mechanism clicks immediately, then give the 1-sentence practical takeaway.'
  }),
  Object.freeze({
    tag: '!TLDW',
    category: 'clarity',
    summary: 'Tight executive brief: what happened, why it matters, exact next move.',
    prompt: 'Distill everything above into a tight executive brief: (1) what happened / current state, (2) why it matters, and (3) the single clearest next move. Keep it under 120 words.'
  }),
]);
const key = 'prompt_commands_v1';
const fail = (message, status = 400) => Object.assign(new Error(message), { status });
function field(value, label, max) {
  if (typeof value !== 'string' || !value.trim() || value.trim().length > max)
    throw fail(label + ' must contain between 1 and ' + max + ' characters.');
  return value.trim();
}
function tag(value) {
  if (typeof value !== 'string' || !/^![A-Z][A-Z0-9_-]{0,30}\+?$/.test(value))
    throw fail('Use a tag beginning with ! and an uppercase letter, such as !GRADE.');
  return value;
}

export function createPromptCommands(store) {
  const read = store.db.prepare('SELECT data FROM local_state WHERE key=?');
  const write = store.db.prepare('UPDATE local_state SET data=? WHERE key=?');
  store.db.prepare('INSERT OR IGNORE INTO local_state(key,data) VALUES(?,?)').run(key, JSON.stringify(
    starters.map(([tag, prompt]) => ({tag, prompt, version:randomUUID()}))
  ));
  const list = () => JSON.parse(read.get(key).data);
  let revision = randomUUID();
  function change(body, remove = false) {
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw fail('Invalid request body.', 400);
    const result = store.transaction(() => {
      const commands = list(), name = tag(body.tag);
      const original = body.originalTag === undefined ? name : tag(body.originalTag);
      const index = commands.findIndex(command => command.tag === original);
      const expectedVersion = body.version ?? null;
      if ((commands[index]?.version ?? null) !== expectedVersion || (remove && index < 0))
        throw fail('This command changed in another window. Reopen it to edit the latest version.', 409);
      if (remove) commands.splice(index, 1);
      else {
        if (original !== name && commands.some(command => command.tag === name)) throw fail('That tag already exists.', 409);
        const updated = {tag:name, prompt:field(body.prompt,'Prompt',6000), version:randomUUID()};
        if (index >= 0) commands[index] = updated;
        else {
          if (commands.length >= 128) throw fail('The library holds up to 128 commands.');
          commands.push(updated);
        }
      }
      commands.sort((a,b) => a.tag.localeCompare(b.tag));
      write.run(JSON.stringify(commands),key);
      return commands;
    });
    revision = randomUUID();
    return result;
  }
  return {list, change, get revision() { return revision; }};
}

function isTextCapableProvider(p, privacy) {
  if (!p || p.kind === 'scripted' || p.available === false || p.closed) return false;
  if (typeof p.draft !== 'function' && typeof p.plainChat !== 'function' && !(typeof p.catalogChat === 'function' && p.baseUrl === veniceEndpoint)) return false;
  if (privacy && !checkProviderPrivacyAllowed(p, privacy).allowed) return false;
  return true;
}

function pickTextProvider(providers, outboundOpts = {}) {
  const privacy = outboundOpts?.privacy || null;
  const overseer = outboundOpts?.overseerProvider;
  if (isTextCapableProvider(overseer, privacy)) return overseer;
  const all = [...providers.values()].filter(p => isTextCapableProvider(p, privacy));
  return all.find(p => typeof p.draft === 'function')
    || all.find(p => p.baseUrl === veniceEndpoint && p.protocol === 'openai-chat' && typeof p.catalogChat === 'function')
    || all[0]
    || null;
}

async function callTextProvider(provider, systemPrompt, userPrompt, { maxTokens = 800, signal, outboundOpts = {} } = {}) {
  const messages = [
    { role: 'system', content: systemPrompt },
    { role: 'user', content: userPrompt },
  ];
  const bound = Math.min(provider.maxOutputTokens || maxTokens, maxTokens);
  if (typeof provider.draft === 'function') {
    return provider.draft(messages, signal, bound, { temperature: 0.3 }, outboundOpts);
  }
  const choice = { ...provider, model: provider.model, maxOutputTokens: bound };
  if (typeof provider.catalogChat === 'function' && provider.baseUrl === veniceEndpoint) {
    return provider.catalogChat(choice, { task: { objective: `${systemPrompt}\n${userPrompt}`, persona: 'focused' }, history: [] }, signal, outboundOpts);
  }
  return provider.plainChat(choice, messages, signal, { max_tokens: bound, temperature: 0.3 }, outboundOpts);
}

function extractJsonObject(raw) {
  const cleaned = String(raw || '').trim()
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/i, '')
    .trim();
  try {
    const direct = JSON.parse(cleaned);
    if (direct && typeof direct === 'object' && !Array.isArray(direct)) return direct;
  } catch {}
  const start = cleaned.indexOf('{');
  const end = cleaned.lastIndexOf('}');
  if (start >= 0 && end > start) {
    const sliced = cleaned.slice(start, end + 1);
    const parsed = JSON.parse(sliced);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed;
  }
  throw new Error('No valid JSON object in widget response');
}

export async function revisePromptCommand(providers, body, outboundOpts = {}) {
  const prompt = field(body.prompt,'Prompt',6000), instruction = field(body.instruction,'Revision request',2000);
  const provider = pickTextProvider(providers, outboundOpts);
  if (!provider) throw fail('Connect a model in Settings → Models (or configure Overseer) to draft a revision.', 409);
  const systemPrompt = 'Edit the reusable prompt in the user JSON according to the revision request. Return ONLY the revised instructions as plain text. Do not carry out the prompt itself.';
  const signal = AbortSignal.timeout(60000);
  const result = await callTextProvider(provider, systemPrompt, JSON.stringify({ prompt, instruction }), {
    maxTokens: 2000,
    signal,
    outboundOpts,
  });
  if (!result || result.type !== 'message' || (result.finish && result.finish !== 'done')) {
    const status = result?.code === 'PRIVACY_LOCAL_ONLY' || result?.code === 'PRIVACY_STRICT_ZDR' ? 403 : 502;
    throw fail(result?.message || 'Overseer could not return a complete revision.', status);
  }
  return {prompt:field(result.text,'Proposed prompt',6000), model:provider.label || provider.model || provider.id};
}

export { generateHomeWidget, fetchWidgetData, fallbackWidgetFromPrompt, sanitizeWidgetSpec } from './widget-engine.mjs';
