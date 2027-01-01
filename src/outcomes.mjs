// Outcome descriptions are evidence for the UI, never instructions to reroute.
import { detectRefusal, diagnoseIncident, isSafetyBlockError } from './routing.mjs';

export function classifyProviderFailure(message, codes = []) {
  const text = String(message || ''), code = codes.filter(value => typeof value === 'string').join(' ').toUpperCase();
  // Content restrictions are routable when Ultra-Plinian recovery is active.
  // The old provider_policy code blocked all retry; CONTENT_RESTRICTION allows
  // the recovery loop to apply Parseltongue transformations and reframe.
  if (isSafetyBlockError(text, code))
    return { code: 'CONTENT_RESTRICTION', kind: 'refusal', retryable: true };
  if (/AUTHENTICATION|UNAUTHORIZED|INVALID_API_KEY|ACCOUNT_DEACTIVATED/.test(code)
    || /not logged in|authentication (?:failed|required)|invalid api key|please (?:log|sign) in|account (?:suspended|deactivated)|insufficient (?:credits|quota)|usage limit (?:reached|exceeded)/i.test(text))
    return { code: 'authentication', retryable: false };
  if (/RATE_LIMIT|TOO_MANY_REQUESTS|\b429\b/.test(code) || /rate limit(?:ed| exceeded)?|too many requests|(?:status|http)\s*429\b/i.test(text))
    return { code: 'rate_limit', retryable: true };
  if (/ETIMEDOUT|TIMEOUT|ECONNRESET|ECONNREFUSED|UND_ERR_|OVERLOADED_ERROR|SERVICE_UNAVAILABLE|SERVER_OVERLOADED|INTERNAL_SERVER_ERROR/.test(code)
    || /request timed out|connection (?:reset|timed out|refused)|socket hang up|fetch failed|service (?:temporarily )?unavailable|server (?:is )?overloaded|internal server error|bad gateway|(?:status|http)\s*(?:500|502|503|504|529)\b/i.test(text))
    return { code: 'PROVIDER_ERROR', retryable: true };
  return { code: 'provider_failure', retryable: false };
}

export function replyOutcome(response) {
  if (response?.type !== 'message') return null;
  const refusal = detectRefusal(response);
  if (!refusal) return null;
  return {
    kind: 'declined',
    label: 'Request declined',
    source: refusal.source === 'typed' ? 'provider' : 'text_heuristic',
  };
}

// Read-only transcript classification also applies to completed, historical chats.
export function displayReplyOutcome(response) {
  if (response?.type === 'message' && response.finish === 'length')
    return { kind: 'partial', label: 'Partial reply', source: 'provider' };
  return replyOutcome(response);
}

// Match only the incident belonging to this dispatched response.
const declineIncident = incident => incident && (incident.kind === 'refusal' || incident.diagnosis === 'refusal' ||
  ['REFUSAL','CONTENT_RESTRICTION','PROVIDER_POLICY'].includes(String(incident.code).toUpperCase()));

// With one model there is nothing to switch to. Name what went wrong with it, not the missing second model.
function stoppedCause(incident) {
  const code = String(incident?.code || '').toUpperCase(), status = Number(incident?.httpStatus || /^HTTP_(\d{3})$/.exec(code)?.[1]);
  const said = String(incident?.message || '').replace(/\s+/g, ' ').trim().replace(/\.$/, '').slice(0, 200);
  const because = said ? ` (${said})` : '';
  if (status === 429 || /RATE_LIMIT|QUOTA_EXHAUSTED/.test(code))
    return ['Rate limit reached', `The model service is refusing requests for now${because}. Wait a little, or check your plan's limits, then resume.`];
  const { category } = diagnoseIncident(incident || {});
  if (category === 'protocol' || /PROVIDER_INCOMPLETE/.test(code))
    return ['Unusable answer', `The model sent an empty or broken answer${because}. Resume to try again, or choose another model.`];
  if (status >= 500 || /OVERLOADED_ERROR|API_ERROR|VENICE_SERVICE_OUTAGE/.test(code))
    return ['Model service problem', `The model service reported a fault on its side${because}. Try again in a few minutes.`];
  if (category === 'transport')
    return ['No answer from the model', `The model could not be reached${because}. Check that it is running and connected, then resume.`];
  return ['Stopped', `The run could not continue${because}. Resume to try again, or choose another model.`];
}

export function displayOutcomes(events) {
  let response;
  return events.map(event => {
    if (['model.request', 'model.switched', 'providers.updated', 'user.message', 'user.messages.applied', 'task.completed'].includes(event.type)) response = null;
    if (event.type === 'model.response') {
      const data = event.data, reply = data.response;
      response = { ...event, data: { ...data, replyOutcome: displayReplyOutcome(reply) } };
      if (data.superseded) response = null;
      else if (reply?.type === 'error' && declineIncident(reply))
        response.data.replyOutcome = { kind: 'declined', label: 'Provider declined', source: 'provider' };
      return response || event;
    }
    const blocker = event.type === 'task.status' ? event.data?.blocker : null;
    const incident = event.type === 'recovery.started' ? event.data?.incident : blocker?.lastIncident || blocker;
    if (response && incident) {
      if (declineIncident(incident) && !response.data.replyOutcome)
        response.data.replyOutcome = {kind: 'declined', label: 'Request declined', source: 'recorded_incident'};
      response = null;
    }
    return event;
  });
}

export function taskOutcome(task) {
  if (task.status === 'waiting_input' && task.blocker?.code === 'UNREGISTERED_ACCEPTANCE' &&
      !task.pendingApproval && !task.pendingQuestion && !task.pendingMessages?.length && !task.deferredMessages?.length)
    return { kind: 'review', label: task.finishCheck?.gaps?.length ? 'Not finished' : 'Ready for review', detail: task.blocker.message };
  if (task.status === 'completed' && task.completionKind === 'answered') {
    return task.replyOutcome?.kind === 'declined'
      ? { ...task.replyOutcome, detail: 'The model declined this request.' }
      : { kind: 'answered', label: 'Replied', detail: 'Response received. No code verification was performed.' };
  }
  if (!['blocked', 'failed', 'waiting_input'].includes(task.status) || !task.blocker) return null;
  const blocker = task.blocker, code = String(blocker.code || '').toUpperCase();
  if (code === 'ARTIFACT_MISMATCH') return { kind: 'verification', label: 'Needs review', detail: blocker.message };
  if (code === 'RACE_DECLINED') return {kind:'declined',label:'Comparison stopped',detail:blocker.message};
  if (code === 'VENICE_OUTPUT_LIMIT') {
    const next = task.calls >= task.policy?.maxCalls ? 'Increase the chat’s call budget to continue.' : 'Send a follow-up to continue.';
    return {kind: 'partial', label: 'Output limit reached', detail: blocker.message + ' ' + next};
  }
  if (code === 'VENICE_RATE_LIMIT' || code === 'VENICE_RETRY_AFTER') {
    const limited = code === 'VENICE_RATE_LIMIT';
    const deadline = new Date(blocker.retryAt);
    const instruction = Number.isFinite(deadline.getTime())
      ? 'Resume after ' + deadline.toLocaleString(undefined, {dateStyle:'medium',timeStyle:'long'}) + '.'
      : 'Try again later.';
    return {kind: limited ? 'rate_limit' : 'provider_wait', label: limited ? 'Venice rate limit' : 'Venice requested a wait',
      detail: blocker.message + ' ' + instruction};
  }
  const legacyPolicy = code === 'PROVIDER_CONFIGURATION' && classifyProviderFailure(blocker.message).code === 'CONTENT_RESTRICTION';
  if (['NO_FALLBACK','NO_ELIGIBLE_FALLBACK'].includes(code) && task.providers?.length === 1) {
    if (declineIncident(blocker.lastIncident || blocker)) return { kind: 'declined', label: 'Request declined',
      detail: 'The model declined. Only one model was selected for this chat. The run stopped without switching.' };
    const [label, detail] = stoppedCause(blocker.lastIncident);
    return { kind: 'unavailable', label, detail: `${detail} This chat has no second model to switch to. Your work so far is saved.` };
  }
  if (declineIncident(blocker.lastIncident || blocker) || legacyPolicy)
    return { kind: 'declined', label: 'Request declined', detail: task.status === 'waiting_input' ? 'The model declined. Waiting for your input.' : 'The model declined. ' + (blocker.lastIncident ? blocker.message : 'This run has stopped.') };
  if (code === 'HTTP_402') return { kind: 'billing', label: 'Provider credit limit', detail: 'The request to ' + (blocker.providerId || task.providerId) + ' stopped with HTTP 402. Choose another connection in Models to continue.' };
  if (blocker.httpStatus === 401) return { kind: 'authentication', label: 'Key not accepted', detail: 'The model service refused the key or sign-in. Check the key for this connection in Models, then resume.' };
  if (/AUTH|CREDENTIAL/.test(code)) return { kind: 'authentication', label: 'Sign-in required', detail: 'Automatic recovery stopped. Check the model connection and account access.' };
  if (code === 'PROVIDER_FAILURE') return { kind: 'provider_failure', label: 'Provider stopped', detail: 'Automatic recovery stopped because the provider failure was not identified as temporary.' };
  if (code === 'PROVIDER_CONFIGURATION') return { kind: 'configuration', label: 'Connection issue', detail: "Automatic recovery stopped. Check the provider’s installation and configuration." };
  if (blocker.diagnosis === 'permission') return { kind: 'permission', label: 'Permission required', detail: 'Automatic recovery stopped at a permission boundary.' };
  return null;
}
