// One effort decision for initial turns, catalog requests and continuations.
// These are request hints: enforcement still depends on the model/server.
export function cappedEffort(effort = 'medium', cap) {
  const levels = ['fast', 'medium', 'high', 'max'];
  const index = levels.indexOf(String(effort).toLowerCase());
  const requested = index < 0 ? 1 : index;
  return levels[Math.min(requested, cap === 'low' ? 0 : cap === 'medium' ? 1 : 3)];
}

export function catalogReasoningEffort(supported, effort, cap) {
  if (!supported) return undefined;
  const effective = cappedEffort(effort, cap);
  return effective === 'fast' ? 'low' : effective === 'medium' ? undefined : 'high';
}

// Project only the reasoning part of a local request, using the same policy as
// a turn. This is an upper bound, before context, owner and recovery limits.
export function localEffortHints(provider) {
  if (provider.tier !== 'local' || provider.protocol !== 'openai-chat' || provider.remoteInference ||
      !['mlx', 'ollama', 'mlx-vlm', 'llamacpp', 'vllm'].includes(provider.inferenceStack)) return;
  const hints = {};
  for (const effort of ['fast', 'medium', 'high', 'max']) {
    /** @type {Record<string, unknown> & {chat_template_kwargs?: Record<string, unknown>}} */
    const body = { max_tokens: provider.maxOutputTokensCeiling };
    applyReasoningPolicy(provider, body, { effort });
    const tokens = body.reasoning_budget_tokens ?? body.thinking_token_budget ?? body.thinking_budget;
    const level = body.reasoning_effort ?? body.chat_template_kwargs?.reasoning_effort;
    const hint = body.chat_template_kwargs?.enable_thinking === false || level === 'none'
      ? 'off' : tokens ?? level;
    if (hint === undefined) return;
    hints[effort] = hint;
  }
  return hints;
}

const REASONING_FIELDS = ['reasoning', 'reasoning_effort', 'thinking', 'extra_body',
  'chat_template_kwargs', 'enable_thinking', 'reasoning_budget', 'thinking_budget',
  'reasoning_budget_tokens', 'thinking_token_budget'];

export function hasReasoningPolicy(body) {
  return REASONING_FIELDS.some(key => body[key] !== undefined) || body.output_config?.effort !== undefined;
}

export function stripReasoningPolicy(body) {
  for (const key of REASONING_FIELDS) delete body[key];
  if (body.output_config?.effort !== undefined) {
    body.output_config = { ...body.output_config };
    delete body.output_config.effort;
    if (!Object.keys(body.output_config).length) delete body.output_config;
  }
  return body;
}

/**
 * @param {{model?: string, protocol: string, baseUrl?: string, tier?: string, inferenceStack?: string,
 *   supportsReasoning?: boolean, modelMetadata?: {supportsReasoning?: boolean}}} provider
 * @param {Record<string, unknown> & {output_config?: Record<string, unknown>,
 *   extra_body?: {google?: Record<string, unknown>}, chat_template_kwargs?: Record<string, unknown>}} body
 * @param {{effort?: string, reasoningCap?: string, allowThinking?: boolean}} [options]
 */
export function applyReasoningPolicy(provider, body, { effort, reasoningCap, allowThinking = true } = {}) {
  const model = String(provider.model || '');
  const supportsReasoning = Boolean(provider.modelMetadata?.supportsReasoning || provider.supportsReasoning)
    || /(?:o1|o3|o4|gpt-[56]|gpt-oss|claude[-_.]?(?:(?:opus|sonnet|haiku|fable|mythos)[-_.]?)?(?:3[.-]7|[45]|preview)|gemini[-_.]?(?:2\.5|3|4)|glm[-_.]?5|qwen[-_.]?[34]|gemma[-_.]?4|kimi[-_.]?k2|deepseek[-_.]?(?:r1|v4)|qwq|thinking|reasoning)/i.test(model);
  if (!supportsReasoning) return;
  const effective = cappedEffort(effort, reasoningCap);
  const xhigh = /(?:gpt-5\.[234]|gpt-6)/i.test(model);
  const apiEffort = effective === 'fast' ? 'low' : effective === 'max' ? (xhigh ? 'xhigh' : 'high') : effective;
  if (provider.protocol === 'openai-responses') {
    body.reasoning = { effort: apiEffort, summary: 'auto' };
    return;
  }
  if (provider.protocol === 'anthropic') {
    const adaptive = /claude[-_.](?:(?:opus|sonnet)[-_.]4[-_.][6-9]|(?:opus|sonnet|haiku|fable|mythos)[-_.](?:[5-9](?:[-_.]|$)|preview))/i.test(model);
    if (adaptive && allowThinking) {
      body.thinking = { type: 'adaptive', display: 'summarized' };
      body.output_config = { ...(body.output_config || {}), effort: effective === 'fast' ? 'low' : effective };
      delete body.temperature;
      delete body.top_p;
      delete body.top_k;
      return;
    }
    // Calculate after the final owner override and context clamp. Manual thinking
    // requires >=1024 tokens and strictly less than max_tokens.
    if (!allowThinking || !['high', 'max'].includes(effective)) return;
    const limit = Number(body.max_tokens);
    const budget = Math.min(effective === 'max' ? 24576 : 8192,
      Math.floor(limit * (effective === 'max' ? 0.6 : 0.4)));
    if (budget >= 1024 && budget < limit) {
      body.thinking = { type: 'enabled', budget_tokens: budget };
      delete body.temperature;
      delete body.top_p;
    }
    return;
  }
  if (provider.protocol !== 'openai-chat') return;
  if (/generativelanguage\.googleapis\.com/i.test(provider.baseUrl) && /gemini[-_.]?(?:3|4)/i.test(model)) {
    const level = apiEffort === 'xhigh' ? 'high' : apiEffort;
    body.extra_body = { ...(body.extra_body || {}), google: { ...(body.extra_body?.google || {}), thinking_config: { include_thoughts: true, thinking_level: level } } };
  } else if (provider.tier === 'local') {
    const remaining = Math.max(0, Math.floor(Number(body.max_tokens) || 0) - 256);
    const budget = Math.min(effective === 'fast' ? 128 : effective === 'max' ? 24576 : effective === 'high' ? 8192 : 2048, remaining);
    const stack = provider.inferenceStack;
    // Use the selected server's actual wire dialect. MLX-LM and Ollama have
    // no per-request numeric thinking cap; effort/template hints are not one.
    if (stack === 'ollama') {
      body.reasoning_effort = effective === 'fast' ? (/gpt-oss/i.test(model) ? 'low' : 'none') : effective === 'max' ? 'high' : effective;
      return;
    }
    if (stack === 'mlx') {
      body.chat_template_kwargs = { ...(body.chat_template_kwargs || {}), enable_thinking: effective !== 'fast', reasoning_effort: effective === 'fast' ? 'low' : effective === 'max' ? 'high' : effective };
      return;
    }
    if (stack === 'mlx-vlm') {
      // Keep its counter enabled even for Fast: some templates pre-open the
      // thinking block and cannot disable it. Fast gets a small positive cap.
      body.enable_thinking = true;
      body.thinking_budget = budget;
      body.reasoning_effort = effective === 'fast' ? 'low' : effective === 'max' ? 'high' : effective;
      return;
    }
    if (stack === 'llamacpp' || stack === 'vllm') {
      body.chat_template_kwargs = { ...(body.chat_template_kwargs || {}), enable_thinking: effective !== 'fast' };
      body[stack === 'vllm' ? 'thinking_token_budget' : 'reasoning_budget_tokens'] = effective === 'fast' ? 0 : budget;
      body.reasoning_effort = effective === 'fast' ? 'none' : effective === 'max' ? 'high' : effective;
      return;
    }
    // Preserve the existing compatibility dialect for unidentified servers.
    if (effective === 'fast') {
      body.chat_template_kwargs = { ...(body.chat_template_kwargs || {}), enable_thinking: false };
      body.reasoning_budget = 0;
      // Some MLX-VLM templates pre-open thinking. Keep a small positive counter
      // rather than disabling its counter with top-level enable_thinking=false.
      body.thinking_budget = Math.min(128, remaining);
    } else {
      body.reasoning_budget = budget;
      body.thinking_budget = budget;
      if (effective !== 'medium') body.reasoning_effort = 'high';
    }
  } else if (apiEffort !== 'medium') {
    body.reasoning_effort = apiEffort === 'xhigh' ? 'high' : apiEffort;
  }
}
