// @ts-check
import { classifyModel } from './model-groups.mjs';

// What a task has cost so far, and whether its owner's limit allows another call.
// Costs are estimates from list prices unless the provider reports the real charge.

const num = (/** @type {any} */ value) => { const number = Number(value); return Number.isFinite(number) && number > 0 ? number : 0; };

/**
 * @param {any} provider @param {any} [catalog]
 * @returns {{ free: boolean, input: number, output: number, cached: number } | null} USD per million tokens; null when unknown.
 */
export function priceFor(provider, catalog = null) {
  if (!provider) return null;
  const own = provider.pricing;
  if (provider.kind === 'scripted' && !own) return { free: true, input: 0, output: 0, cached: 0 };
  const model = classifyModel(provider, { catalog });
  // Local models and account plans have no per-token charge to count.
  if (model.billing !== 'api') return { free: true, input: 0, output: 0, cached: 0 };
  const price = [provider.modelMetadata?.livePrice, model.pricing, own].find(row => row && Number.isFinite(row.inputPer1M) && Number.isFinite(row.outputPer1M));
  if (!price) return null;
  return { free: false, input: price.inputPer1M, output: price.outputPer1M, cached: Number.isFinite(price.cachedInputPer1M) ? price.cachedInputPer1M : price.inputPer1M };
}

/** @param {any} usage @param {ReturnType<typeof priceFor>} price @returns {number | null} USD, or null when it cannot be known. */
export function costOf(usage, price) {
  if (price?.free) return 0;
  if (!usage || typeof usage !== 'object') return null;
  // OpenRouter reports what it charged. That beats any estimate.
  if (typeof usage.cost === 'number' && usage.cost >= 0) return usage.cost;
  if (!price) return null;
  const input = num(usage.input_tokens ?? usage.prompt_tokens ?? usage.inputTokens), output = num(usage.output_tokens ?? usage.completion_tokens ?? usage.outputTokens);
  if (!input && !output) return null;
  // Anthropic reports cached tokens beside input_tokens; everyone else includes them.
  const beside = usage.cache_read_input_tokens !== undefined || usage.cache_creation_input_tokens !== undefined;
  const cached = beside ? num(usage.cache_read_input_tokens) : Math.min(input, num(usage.input_tokens_details?.cached_tokens ?? usage.prompt_tokens_details?.cached_tokens ?? usage.cached_input_tokens));
  const fresh = beside ? input : input - cached;
  return (fresh * price.input + cached * price.cached + num(usage.cache_creation_input_tokens) * price.input * 1.25 + output * price.output) / 1e6;
}

/**
 * Mutates and returns the stored task. A paid reply with no usage is counted as unknown, never as free.
 * @param {any} task @param {any} provider @param {any} response @param {any} [catalog]
 */
export function chargeTask(task, provider, response, catalog) {
  const usage = response?.usage;
  // A failed request that reports no usage was not billed as far as anyone can tell.
  if (!usage && (!response || response.type === 'error')) return task;
  const cost = costOf(usage, priceFor(provider, catalog));
  if (cost === 0) return task;
  const spend = { unmetered: [], ...(task.spend || { usd: 0, unknownCalls: 0 }) };
  const id = String(provider?.id || ''), others = spend.unmetered.filter((/** @type {string} */ item) => item !== id);
  task.spend = cost === null
    ? { ...spend, unknownCalls: spend.unknownCalls + 1, unmetered: [...others, id].slice(-20) }
    : { ...spend, usd: Number((spend.usd + cost).toFixed(8)), unmetered: others };
  return task;
}

/** @param {number} usd */
const money = usd => `$${usd < 0.1 && usd > 0 ? Number(usd.toPrecision(2)) : usd.toFixed(2)}`;
/**
 * A blocker when the owner's limit forbids the next call, else null.
 * @param {any} task @param {any[]} providers @param {any} [catalog]
 */
export function spendBlocker(task, providers, catalog) {
  const limit = task.policy?.maxCostUsd;
  if (!Number.isFinite(limit) || limit === null) return null;
  const spent = task.spend?.usd || 0;
  if (spent >= limit) return { code: 'COST_LIMIT', message: `Paused at your ${money(limit)} spending limit for this chat (about ${money(spent)} used). Raise the limit in Settings to continue.` };
  const unpriced = providers.find(provider => provider && !priceFor(provider, catalog));
  if (unpriced) return { code: 'COST_UNKNOWN', message: `No price is known for ${unpriced.label || unpriced.model || unpriced.id}, so your ${money(limit)} spending limit can't be enforced. Choose another model or remove the limit.` };
  const silent = providers.find(provider => provider && task.spend?.unmetered?.includes(String(provider.id)));
  if (silent) return { code: 'COST_UNKNOWN', message: `${silent.label || silent.model || silent.id} didn't report what its last reply used, so your ${money(limit)} spending limit can't be enforced. Choose another model or remove the limit.` };
  return null;
}
