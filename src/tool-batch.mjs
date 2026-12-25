export const MAX_TOOL_CALLS_PER_RESPONSE = 32;
export const MAX_TOOL_BATCH_REPAIRS = 2;
export const TOOL_BATCH_INSTRUCTIONS = `- Return at most ${MAX_TOOL_CALLS_PER_RESPONSE} tool calls per response. Split larger jobs across successive responses, waiting for tool results before continuing. Never omit remaining work to fit a batch.`;

export function toolBatchRepairGuidance(attempt) {
  const suggestedBatchSize = MAX_TOOL_CALLS_PER_RESPONSE / (2 ** attempt);
  return `Your previous response exceeded the ${MAX_TOOL_CALLS_PER_RESPONSE}-call limit. No tools from that rejected batch were executed. Return at most ${suggestedBatchSize} tool calls now, wait for their results, then continue the remaining work in later responses. Do not omit work or report unexecuted calls as completed.`;
}

export function assertToolCallBatch(calls) {
  if (!Array.isArray(calls)) throw Object.assign(new Error('Tool calls must be an array.'), { code: 'tool_protocol' });
  if (calls.length > MAX_TOOL_CALLS_PER_RESPONSE) throw Object.assign(new Error(
    `The model requested ${calls.length} tool calls in one response; the limit is ${MAX_TOOL_CALLS_PER_RESPONSE}. No tools from this batch were executed.`
  ), { code: 'TOOL_BATCH_LIMIT', receivedCalls: calls.length, maxCalls: MAX_TOOL_CALLS_PER_RESPONSE, retryable: true });
}
