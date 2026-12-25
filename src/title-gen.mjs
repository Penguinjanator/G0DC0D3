import { callOverseerChain } from './overseer.mjs';
import { checkProviderPrivacyAllowed, DEFAULT_PRIVACY_SETTINGS, redactOutboundText } from './privacy.mjs';

/**
 * Witty AI Chat Auto-Titler — Instant 0ms cleanup + lightweight background LLM titling
 * with a crisp touch of dry wit & editorial flair.
 *
 * Strictly privacy-gated (Local-Only / ZDR / Ephemeral / secret redaction) and
 * never overwrites owner-renamed titles (task.titleSource === 'owner').
 */

const TITLE_SYSTEM_PROMPT = [
  'You name conversations for an engineering and creative AI workspace.',
  'Given the opening user request and optional assistant snippet, write ONE crisp, memorable title (3–6 words, max 48 characters).',
  'Style: sharp, specific, and genuinely informative with a light touch of dry wit, clever wordplay, or subtle flair — like a great magazine headline or inventive lab notebook title.',
  'Never be cheesy, generic ("Chat about X", "Help with Y", "Coding Task"), robotic, or verbatim copy-paste of the user prompt.',
  'Return ONLY valid JSON: {"title":"Your Crisp Witty Title"} — no quotes inside the title, no emojis, no trailing period.',
].join('\n');

const FILLER_OPENERS_RE = /^(?:(?:hey|hi|hello|yo|sup|ok|okay|alright|so|well|um|uh|yeh|yeah|yep|pls|please|plz)\b[\s,!.?-]*)+/i;
const POLITE_LEADIN_RE = /^(?:(?:fren|friend|dude|bro|man|there)\b[\s,!.?-]*|(?:can|could|would|will)\s+(?:you|u|we)\s+(?:please\s+)?|(?:let'?s|lets)\s+|i\s+(?:want|need|would\s+like)\s+(?:you\s+)?to\s+|help\s+me\s+(?:to\s+)?)+/i;

export function cleanInstantTitle(rawText = '', fallback = 'New conversation', extraSecrets = []) {
  // Redact before capitalization, truncation or line folding can hide a match.
  const safe = redactOutboundText(String(rawText || ''), extraSecrets);
  if (safe.count) return fallback;
  let s = safe.text
    .replace(/<attached_file\b[^>]*>[\s\S]*?<\/attached_file>/gi, ' ')
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!s) return fallback;

  // Strip casual chat openers ("ok hey fren!! can we work on...")
  const stripped = s.replace(FILLER_OPENERS_RE, '').replace(POLITE_LEADIN_RE, '').trim();
  if (stripped.length >= 6) s = stripped;

  // Trim to first sentence/clause if long
  const clause = s.split(/(?<=[.!?])\s+/)[0] || s;
  if (clause.length >= 10 && clause.length <= 68) s = clause;
  s = s.replace(/[?!.…,:;]+$/g, '').trim();
  if (!s) return fallback;

  // Capitalize first letter cleanly without mangling code/acronyms
  if (/^[a-z]/.test(s)) s = s[0].toUpperCase() + s.slice(1);
  if (s.length > 64) {
    const cut = s.slice(0, 61).replace(/\s+\S*$/, '').trim();
    s = `${cut || s.slice(0, 61).trim()}…`;
  }
  return s || fallback;
}

export function sanitizeGeneratedTitle(raw = '', extraSecrets = []) {
  const cleanedRaw = String(raw || '').replace(/\0/g, '').replace(/^```[a-zA-Z0-9_-]*\s*\r?\n/g, '').replace(/\r?\n```\s*$/g, '');
  const firstLine = cleanedRaw.split(/\r?\n/).map(l => l.trim()).find(Boolean) || '';
  let s = firstLine.replace(/\s+/g, ' ').trim();
  for (let i = 0; i < 4; i += 1) {
    const prev = s;
    s = s
      .replace(/^(?:chat\s+)?title\s*:\s*/i, '')
      .replace(/^\s*["'“”`*_#-]+/, '')
      .replace(/["'“”`*_#.?!]+\s*$/, '')
      .trim();
    if (s === prev) break;
  }
  if (!s || s.length < 3 || s.length > 72) return null;
  if (s.startsWith('{') || s.startsWith('[')) return null;
  if (/^(?:untitled|new\s+chat|new\s+conversation|conversation|chat|json|markdown|text)$/i.test(s)) return null;
  const red = redactOutboundText(s, Array.isArray(extraSecrets) ? extraSecrets : []);
  if (red.count > 0 || red.text !== s) return null;
  return s;
}

function selectFastTitleProviders(runtime, task, privacy) {
  const candidates = [];
  const seen = new Set();
  const add = (p) => {
    if (!p || !p.id || seen.has(p.id)) return;
    if (p.kind === 'scripted' || p.available === false || p.closed) return;
    if (!checkProviderPrivacyAllowed(p, privacy).allowed) return;
    seen.add(p.id);
    candidates.push(p);
  };

  const all = [...(runtime?.providers?.values?.() || [])];

  // 1. Zero-egress local HTTP providers first
  const localHttp = all.filter(p => p && p.kind === 'http' && p.tier === 'local' && p.available !== false && !p.closed && checkProviderPrivacyAllowed(p, privacy).allowed);
  for (const p of localHttp.slice(0, 1)) add(p);

  // 2. Active task provider & its route peers (keeps Venice ZDR chats on Venice instead of leaking to unrelated clouds)
  const taskRouteIds = [task?.providerId, ...(Array.isArray(task?.providers) ? task.providers : [])].filter(Boolean);
  for (const pid of taskRouteIds.slice(0, 3)) {
    try {
      const active = runtime.selectedProvider?.(pid, task.workspaceKind);
      if (active && (active.kind === 'http' || active.directChat)) add(active);
    } catch {}
  }

  // 3. Fast/flash/mini HTTP providers if we still need fallbacks (e.g. imported chats with no provider)
  if (candidates.length < 2) {
    const fastRanked = all
      .filter(p => p && p.kind === 'http' && p.available !== false && !p.closed && checkProviderPrivacyAllowed(p, privacy).allowed)
      .sort((a, b) => {
        const score = (p) => {
          const hay = `${p.id} ${p.model || ''} ${p.label || ''}`.toLowerCase();
          if (p.tier === 'local') return 100;
          if (/flash|mini|haiku|nano|fast|lite|turbo|small/.test(hay)) return 90;
          if (/sonnet|gemini-4|gpt-5|deepseek|glm|qwen/.test(hay)) return 70;
          return 50;
        };
        return score(b) - score(a);
      });
    for (const p of fastRanked.slice(0, 2)) add(p);
  }

  // 4. Configured Overseer (if HTTP)
  if (candidates.length < 2) {
    const ov = runtime?._resolveOverseer?.();
    if (ov?.provider && (ov.provider.kind === 'http' || ov.provider.directChat)) add(ov.provider);
  }

  // 5. Fallback to local CLI/ACP ONLY when zero HTTP/catalog candidates exist
  if (!candidates.length) {
    for (const pid of taskRouteIds.slice(0, 1)) {
      try { add(runtime.selectedProvider?.(pid, task.workspaceKind)); } catch {}
    }
    for (const p of all) add(p);
  }

  return candidates.slice(0, 3);
}

export async function generateWittyChatTitle({
  runtime,
  task,
  events = [],
  signal = null,
  timeoutMs = 12000,
} = {}) {
  if (!runtime || !task) return { ok: false, reason: 'missing_task' };
  const { privacy, onOutbound, extraSecrets } = runtime.outboundOptions
    ? runtime.outboundOptions()
    : { privacy: DEFAULT_PRIVACY_SETTINGS, onOutbound: undefined, extraSecrets: [] };

  const rawObjective = task.routing?.originalObjective || task.objective || task.title || '';
  const providers = selectFastTitleProviders(runtime, task, privacy);
  if (!providers.length) {
    const instant = cleanInstantTitle(rawObjective, 'New conversation', extraSecrets);
    return { ok: true, title: instant, source: 'heuristic', providerId: null };
  }

  const validReplies = (Array.isArray(events) ? events : []).filter(e =>
    e && e.type === 'model.response'
    && !e.data?.superseded
    && !e.data?.declined
    && e.data?.replyOutcome?.kind !== 'declined'
    && e.data?.response?.type === 'message'
    && e.data?.response?.finish !== 'refusal'
    && typeof e.data?.response?.text === 'string'
    && e.data.response.text.trim()
  );
  const firstReply = validReplies.at(-1) || null;
  const objectiveClean = redactOutboundText(String(rawObjective), extraSecrets).text.slice(0, 900);
  const replySnippet = firstReply
    ? redactOutboundText(String(firstReply.data.response.text || ''), extraSecrets).text.slice(0, 500)
    : '';
  const followupSnippets = (task.followups || [])
    .slice(0, 2)
    .map(f => redactOutboundText(String(f?.message || ''), extraSecrets).text.slice(0, 200))
    .filter(Boolean);

  const userPayload = JSON.stringify({
    openingPrompt: objectiveClean,
    ...(followupSnippets.length ? { followups: followupSnippets } : {}),
    ...(replySnippet ? { assistantPreview: replySnippet } : {}),
    ...(task.sourcePath ? { project: String(task.sourcePath).split(/[\\/]/).filter(Boolean).at(-1) } : {}),
  });

  const timed = AbortSignal.timeout(Math.max(2000, Number(timeoutMs) || 12000));
  const combinedSignal = (signal && typeof signal === 'object' && 'aborted' in signal)
    ? AbortSignal.any([signal, timed])
    : timed;

  const res = await callOverseerChain({
    provider: providers[0],
    backupProviders: providers.slice(1),
    system: TITLE_SYSTEM_PROMPT,
    user: userPayload,
    privacy,
    onOutbound,
    extraSecrets,
    signal: combinedSignal,
    maxTokens: 120,
  });

  const rawCandidate = (res?.json && typeof res.json === 'object') ? (res.json.title || '') : (res?.text || '');
  const candidateTitle = sanitizeGeneratedTitle(rawCandidate, extraSecrets);
  if (res?.ok && candidateTitle) {
    return {
      ok: true,
      title: candidateTitle,
      source: 'ai',
      providerId: res.providerId || providers[0].id,
    };
  }

  const instant = cleanInstantTitle(rawObjective, 'New conversation', extraSecrets);
  return { ok: true, title: instant, source: 'heuristic', providerId: null };
}
