import { constants as fsConstants, createReadStream, promises as fs } from 'node:fs';
import { createInterface } from 'node:readline';
import { createHash, randomUUID } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { gitInit } from './git.mjs';

export const HARNESS_META = Object.freeze({
  claude: {
    id: 'claude',
    label: 'Claude Code',
    shortLabel: 'Claude',
    defaultHint: '~/.claude/projects',
  },
  codex: {
    id: 'codex',
    label: 'OpenAI Codex',
    shortLabel: 'Codex',
    defaultHint: '~/.codex/sessions',
  },
  antigravity: {
    id: 'antigravity',
    label: 'Antigravity',
    shortLabel: 'AGY',
    defaultHint: '~/.gemini/antigravity/brain',
  },
  gemini: {
    id: 'gemini',
    label: 'Gemini CLI',
    shortLabel: 'Gemini',
    defaultHint: '~/.gemini/tmp',
  },
  pi: {
    id: 'pi',
    label: 'Pi',
    shortLabel: 'Pi',
    defaultHint: '~/.pi/agent/sessions',
  },
  chatgpt: {
    id: 'chatgpt',
    label: 'ChatGPT Export',
    shortLabel: 'ChatGPT',
    defaultHint: 'conversations.json',
  },
  claude_web: {
    id: 'claude_web',
    label: 'Claude.ai Export',
    shortLabel: 'Claude.ai',
    defaultHint: 'conversations.json',
  },
  g0dm0d3: {
    id: 'g0dm0d3',
    label: 'G0DM0D3 Export',
    shortLabel: 'G0DM0D3',
    defaultHint: 'export.json',
  },
  markdown: {
    id: 'markdown',
    label: 'Markdown Transcript',
    shortLabel: 'Markdown',
    defaultHint: 'transcript.md',
  },
});

const MAX_SCAN_FILE_BYTES = 256 * 1024 * 1024;
const MAX_JSON_FILE_BYTES = 16 * 1024 * 1024;
const MAX_PREVIEW_BYTES = 4 * 1024 * 1024;
const MAX_DISCOVERED_PER_HARNESS = 120;
const MAX_COLLECT_SCAN_FILES = 2000;
const MAX_BATCH_IMPORT_SESSIONS = 200;
const MAX_TURNS_PER_IMPORT = 160;
const MAX_OBJECTIVE_CHARS = 28000;
const MAX_FOLLOWUP_CHARS = 11500;
const MAX_ASSISTANT_CHARS = 60000;
const MAX_THINKING_CHARS = 16000;

function sha16(input) {
  return createHash('sha256').update(String(input || '')).digest('hex').slice(0, 16);
}

function toIso(value, fallback = null) {
  if (value === null || value === undefined || value === '') return fallback;
  if (typeof value === 'number' && Number.isFinite(value)) {
    const ms = value > 1e12 ? value : value * 1000;
    const d = new Date(ms);
    return Number.isFinite(d.getTime()) ? d.toISOString() : fallback;
  }
  const parsed = Date.parse(String(value));
  return Number.isFinite(parsed) ? new Date(parsed).toISOString() : fallback;
}

function cleanText(text, maxChars = MAX_ASSISTANT_CHARS) {
  if (typeof text !== 'string') return '';
  const trimmed = text.replace(/\r\n/g, '\n').trim();
  if (!trimmed) return '';
  return trimmed.length > maxChars ? `${trimmed.slice(0, maxChars - 24).trimEnd()}\n…[truncated on import]` : trimmed;
}

const TITLE_UNSAFE_CHARS_RE = /[\x00-\x1f\x7f\u202A-\u202E\u2066-\u2069]/g;

function sanitizeTitleText(raw) {
  return String(raw || '').replace(TITLE_UNSAFE_CHARS_RE, ' ').replace(/\s+/g, ' ').trim();
}

function stripTagBlocks(text, tags, maxInputChars = 128000) {
  let out = String(text || '');
  if (!out) return '';
  if (out.length > maxInputChars) out = out.slice(0, maxInputChars);
  for (const tag of tags) {
    const openNeedle = `<${tag}`.toLowerCase();
    const closeNeedle = `</${tag}>`.toLowerCase();
    let lower = out.toLowerCase();
    let searchFrom = 0;
    let res = '';
    let changed = false;
    while (true) {
      const start = lower.indexOf(openNeedle, searchFrom);
      if (start < 0) break;
      const afterOpen = start + openNeedle.length;
      const nextCh = lower[afterOpen];
      if (nextCh && nextCh !== '>' && nextCh !== ' ' && nextCh !== '\t' && nextCh !== '\n' && nextCh !== '\r') {
        res += out.slice(searchFrom, afterOpen);
        searchFrom = afterOpen;
        continue;
      }
      const openEnd = lower.indexOf('>', afterOpen);
      if (openEnd < 0) break;
      const closeIdx = lower.indexOf(closeNeedle, openEnd + 1);
      if (closeIdx < 0) break;
      res += out.slice(searchFrom, start);
      searchFrom = closeIdx + closeNeedle.length;
      changed = true;
    }
    if (changed) {
      res += out.slice(searchFrom);
      out = res;
    }
  }
  return out;
}

function decodeCommonEntities(text) {
  return String(text || '')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&amp;/gi, '&');
}

function deriveTitle(explicitTitle, messages, fallback = 'Imported conversation') {
  const cleanExplicit = typeof explicitTitle === 'string'
    ? sanitizeTitleText(stripTagBlocks(decodeCommonEntities(explicitTitle), CLAUDE_WRAPPER_TAGS))
    : '';
  if (cleanExplicit && cleanExplicit.length >= 2 && !/^new chat$/i.test(cleanExplicit)) {
    return cleanExplicit.slice(0, 140);
  }
  const firstUser = messages.find(m => m.role === 'user' && m.text)?.text || messages[0]?.text || '';
  const firstLine = sanitizeTitleText(
    stripTagBlocks(decodeCommonEntities(firstUser), CLAUDE_WRAPPER_TAGS)
      .replace(/^#+\s*/gm, '')
      .replace(/```[\s\S]*?```/g, '[code]')
  );
  if (!firstLine) return fallback;
  return firstLine.length > 78 ? `${firstLine.slice(0, 75).trimEnd()}…` : firstLine;
}

function extractTextParts(content, { includeThinking = false } = {}) {
  if (typeof content === 'string') return { text: content.trim(), thinking: '' };
  if (content && typeof content === 'object' && !Array.isArray(content)) {
    const val = typeof content.text === 'string' ? content.text : typeof content.content === 'string' ? content.content : typeof content.value === 'string' ? content.value : '';
    return { text: val.trim(), thinking: '' };
  }
  if (!Array.isArray(content)) return { text: '', thinking: '' };
  const textParts = [];
  const thinkParts = [];
  for (const part of content) {
    if (typeof part === 'string') {
      if (part.trim()) textParts.push(part.trim());
      continue;
    }
    if (!part || typeof part !== 'object') continue;
    const type = String(part.type || '').toLowerCase();
    if (type === 'thinking' || type === 'reasoning') {
      if (includeThinking) {
        const t = part.thinking || part.text || part.summary;
        if (typeof t === 'string' && t.trim()) thinkParts.push(t.trim());
      }
      continue;
    }
    if (type === 'tool_use' || type === 'tool_result' || type === 'function_call' || type === 'function_call_output') {
      continue;
    }
    const val = typeof part.text === 'string'
      ? part.text
      : typeof part.content === 'string'
        ? part.content
        : typeof part.value === 'string'
          ? part.value
          : '';
    if (val.trim()) textParts.push(val.trim());
  }
  return {
    text: textParts.join('\n\n').trim(),
    thinking: thinkParts.join('\n\n').trim(),
  };
}

function mergeConsecutiveTurns(rawMessages) {
  const out = [];
  for (const item of rawMessages) {
    if (!item || (item.role !== 'user' && item.role !== 'assistant')) continue;
    const text = cleanText(item.text, item.role === 'assistant' ? MAX_ASSISTANT_CHARS : MAX_OBJECTIVE_CHARS);
    if (!text) continue;
    const thinking = item.role === 'assistant' && item.thinking ? cleanText(item.thinking, MAX_THINKING_CHARS) : '';
    const prev = out[out.length - 1];
    if (prev && prev.role === item.role) {
      prev.text = cleanText(`${prev.text}\n\n${text}`, item.role === 'assistant' ? MAX_ASSISTANT_CHARS : MAX_OBJECTIVE_CHARS);
      if (thinking) prev.thinking = cleanText(prev.thinking ? `${prev.thinking}\n\n${thinking}` : thinking, MAX_THINKING_CHARS);
      if (item.time) prev.time = item.time;
      if (item.model && !prev.model) prev.model = item.model;
    } else {
      out.push({
        role: item.role,
        text,
        ...(thinking ? { thinking } : {}),
        ...(item.time ? { time: item.time } : {}),
        ...(item.model ? { model: item.model } : {}),
      });
    }
  }
  return out;
}

function decodeClaudeProjectDir(dirName) {
  if (!dirName || dirName === '-') return null;
  if (dirName.startsWith('-')) {
    return '/' + dirName.slice(1).replace(/-/g, '/');
  }
  return dirName;
}

const CLAUDE_WRAPPER_TAGS = ['local-command-caveat', 'command-name', 'command-message', 'command-args', 'local-command-stdout', 'system-reminder', 'scheduled-task', 'task-notification', 'ide_opened_file', 'ide_selection'];

function isClaudeSystemWrapper(text) {
  const t = decodeCommonEntities(text).trim();
  if (!t) return true;
  if (/^<(?:local-command-caveat|command-name|command-message|command-args|local-command-stdout|system-reminder|scheduled-task|task-notification|ide_opened_file|ide_selection)\b/i.test(t)
    && !stripTagBlocks(t, CLAUDE_WRAPPER_TAGS).trim()) {
    return true;
  }
  return false;
}

// Workspace archives retain visible text only, even for unknown tool block types.
function visibleContent(value, meta) {
  if (!meta.archive) return value;
  return (Array.isArray(value) ? value : [value]).filter(part =>
    typeof part === 'string' || (typeof part?.text === 'string' && !part.thought && (!part.type || part.type === 'text')));
}

export function parseClaudeJsonl(rawText, meta = {}) {
  const parser = claudeTranscript(meta);
  for (const line of String(rawText || '').split('\n')) parser.push(line);
  return parser.finish(rawText);
}

export function claudeTranscript(meta) {
  const rawMessages = [];
  let title = '';
  let sessionId = '';
  let cwd = null;
  let model = null;
  let startedAt = null;
  let updatedAt = null;
  let pendingThinking = '';

  function push(line) {
    if (!line.trim()) return;
    let obj;
    try { obj = JSON.parse(line); } catch (e) { if (meta.archive) throw e; return; }
    if (!obj || typeof obj !== 'object') return;
    if (obj.isSidechain || obj.isMeta || obj.isCompactSummary) return;
    if (!sessionId && typeof obj.sessionId === 'string' && obj.sessionId) sessionId = obj.sessionId;
    if (!cwd && typeof obj.cwd === 'string' && obj.cwd) cwd = obj.cwd;
    const ts = toIso(obj.timestamp);
    if (ts) {
      if (!startedAt || ts < startedAt) startedAt = ts;
      if (!updatedAt || ts > updatedAt) updatedAt = ts;
    }

    if (obj.type === 'custom-title' && typeof obj.customTitle === 'string' && obj.customTitle.trim()) {
      title = obj.customTitle.trim();
      return;
    }
    if (obj.type === 'summary' && !title && typeof obj.summary === 'string' && obj.summary.trim()) {
      title = obj.summary.trim();
      return;
    }

    if (obj.type === 'user' && obj.message) {
      pendingThinking = '';
      const { text } = extractTextParts(visibleContent(obj.message.content, meta));
      const cleanedUserText = stripTagBlocks(decodeCommonEntities(text), CLAUDE_WRAPPER_TAGS).trim();
      if (cleanedUserText && !isClaudeSystemWrapper(text)) {
        rawMessages.push({ role: 'user', text: cleanedUserText, time: ts });
      }
      return;
    }

    if (obj.type === 'assistant' && obj.message && !obj.isApiErrorMessage) {
      if (typeof obj.message.model === 'string' && obj.message.model && obj.message.model !== '<synthetic>') {
        model = obj.message.model;
      }
      const { text, thinking } = extractTextParts(visibleContent(obj.message.content, meta), { includeThinking: !meta.archive });
      if (thinking && !text) {
        pendingThinking = pendingThinking ? `${pendingThinking}\n\n${thinking}` : thinking;
      } else if (text) {
        const mergedThinking = [pendingThinking, thinking].filter(Boolean).join('\n\n');
        pendingThinking = '';
        rawMessages.push({ role: 'assistant', text, thinking: mergedThinking, time: ts, model: meta.archive ? model : obj.message.model || model });
      }
    }
  }

  function finish(rawText = '') {
    const messages = mergeConsecutiveTurns(rawMessages);
    if (!messages.length || !messages.some(m => m.role === 'user')) return null;
    const resolvedId = sessionId || meta.sourceId || sha16(meta.sourcePath || rawText);
    return {
      harness: 'claude',
      harnessLabel: HARNESS_META.claude.label,
      sourceId: resolvedId,
      importKey: `claude:${resolvedId}`,
      title: deriveTitle(title, messages, 'Claude Code session'),
      sourceCwd: cwd || meta.sourceCwd || null,
      originalModel: model,
      startedAt: startedAt || meta.mtimeIso || new Date().toISOString(),
      updatedAt: updatedAt || meta.mtimeIso || startedAt || new Date().toISOString(),
      messages,
      ...(meta.archive ? { transcript: rawMessages } : {}),
    };
  }
  return { push, finish };
}

const CODEX_WRAPPER_TAGS = ['environment_context', 'permissions instructions', 'collaboration_mode', 'INSTRUCTIONS', 'user_instructions', 'turn_aborted'];

function stripCodexUserWrapper(text) {
  const out = String(text || '').trim();
  if (!out) return '';
  // Strip pure Codex system-context tags injected as user messages (linear-time, ReDoS-safe)
  const stripped = stripTagBlocks(out, CODEX_WRAPPER_TAGS, out.length).trim();
  if (!stripped) return '';
  if (/^(?:#+\s*)?AGENTS\.md instructions\b/i.test(stripped)) return '';
  return stripped;
}

export function parseCodexJsonl(rawText, meta = {}) {
  const parser = codexTranscript(meta);
  for (const line of String(rawText || '').split('\n')) parser.push(line);
  return parser.finish(rawText);
}

export function codexTranscript(meta = {}) {
  const rawMessages = [];
  let sessionId = '';
  let cwd = null;
  let model = null, effort = null;
  let startedAt = null;
  let updatedAt = null;
  let sawEventUserMessages = false;

  const eventUserMsgs = [];
  const responseMessages = [];

  function push(line) {
    if (!line.trim()) return;
    let obj;
    try { obj = JSON.parse(line); } catch { if (meta.archive) throw new Error("Malformed session line"); return; }
    if (!obj || typeof obj !== 'object') return;
    const ts = toIso(obj.timestamp);
    if (ts) {
      if (!startedAt || ts < startedAt) startedAt = ts;
      if (!updatedAt || ts > updatedAt) updatedAt = ts;
    }

    if (obj.type === 'session_meta' && obj.payload) {
      if (!sessionId && (obj.payload.id || obj.payload.session_id)) {
        sessionId = String(obj.payload.id || obj.payload.session_id);
      }
      if (!cwd && typeof obj.payload.cwd === 'string') cwd = obj.payload.cwd;
      const metaTs = toIso(obj.payload.timestamp);
      if (metaTs && (!startedAt || metaTs < startedAt)) startedAt = metaTs;
      return;
    }

    if (obj.type === 'turn_context' && obj.payload) {
      effort = obj.payload.effort ?? obj.payload.reasoning_effort ?? effort;
      if (typeof obj.payload.model === 'string' && obj.payload.model) model = obj.payload.model.slice(0, 256);
      if (!cwd && typeof obj.payload.cwd === 'string') cwd = obj.payload.cwd;
      return;
    }

    if (obj.type === 'event_msg' && obj.payload) {
      if (obj.payload.type === 'user_message' && typeof obj.payload.message === 'string' && obj.payload.message.trim()) {
        const text = stripCodexUserWrapper(obj.payload.message);
        if (!text) return;
        sawEventUserMessages = true;
        eventUserMsgs.push({ role: 'user', text, time: ts });
      } else if (obj.payload.type === 'agent_message' && typeof obj.payload.message === 'string' && obj.payload.message.trim()) {
        eventUserMsgs.push({ role: 'assistant', text: obj.payload.message.trim(), time: ts, model });
      }
      return;
    }

    if (obj.type === 'response_item' && obj.payload && obj.payload.type === 'message') {
      const role = obj.payload.role;
      if (role !== 'user' && role !== 'assistant') return;
      const { text } = extractTextParts(obj.payload.content);
      const cleaned = role === 'user' ? stripCodexUserWrapper(text) : text;
      if (cleaned) {
        responseMessages.push({ role, text: cleaned, time: ts, ...(role === 'assistant' && model ? { model } : {}) });
      }
    }
  }

  function finish(rawText = '') {
    // Prefer response_item timeline if it has both user & assistant messages; fallback to event_msg stream
    const hasRespBoth = responseMessages.some(m => m.role === 'user') && responseMessages.some(m => m.role === 'assistant');
    const chosen = hasRespBoth ? responseMessages : (sawEventUserMessages && eventUserMsgs.length >= responseMessages.length ? eventUserMsgs : responseMessages);
    for (const m of chosen) rawMessages.push(m);

    const messages = mergeConsecutiveTurns(rawMessages);
    if (!messages.length || !messages.some(m => m.role === 'user')) return null;
    const resolvedId = sessionId || meta.sourceId || sha16(meta.sourcePath || rawText);
    return {
      harness: 'codex',
      ...(meta.archive ? { transcript: chosen, effort } : {}),
      harnessLabel: HARNESS_META.codex.label,
      sourceId: resolvedId,
      importKey: `codex:${resolvedId}`,
      title: deriveTitle('', messages, 'Codex session'),
      sourceCwd: cwd || meta.sourceCwd || null,
      originalModel: model,
      startedAt: startedAt || meta.mtimeIso || new Date().toISOString(),
      updatedAt: updatedAt || meta.mtimeIso || startedAt || new Date().toISOString(),
      messages,
    };
  }
  return { push, finish };
}

function cleanAntigravityUserInput(text) {
  let out = String(text || '').trim();
  if (!out) return '';
  const lower = out.toLowerCase();
  const reqOpen = lower.indexOf('<user_request>');
  if (reqOpen >= 0) {
    const reqClose = lower.indexOf('</user_request>', reqOpen + 14);
    if (reqClose > reqOpen + 14) {
      const inner = out.slice(reqOpen + 14, reqClose).trim();
      if (inner) out = inner;
    }
  }
  out = stripTagBlocks(out, ['ADDITIONAL_METADATA', 'CONTEXT_SUMMARY']).trim();
  return out;
}

export function parseAntigravityJsonl(rawText, meta = {}) {
  const parser = antigravityTranscript(meta);
  for (const line of String(rawText || '').split('\n')) parser.push(line);
  return parser.finish(rawText);
}

export function antigravityTranscript(meta) {
  const rawMessages = [];
  let model = null;
  let startedAt = null;
  let updatedAt = null;

  function push(line) {
    if (!line.trim()) return;
    let obj;
    try { obj = JSON.parse(line); } catch (e) { if (meta.archive) throw e; return; }
    if (!obj || typeof obj !== 'object') return;
    const ts = toIso(obj.created_at || obj.timestamp);
    if (ts) {
      if (!startedAt || ts < startedAt) startedAt = ts;
      if (!updatedAt || ts > updatedAt) updatedAt = ts;
    }

    const type = String(obj.type || '').toUpperCase();
    if (type === 'USER_INPUT') {
      const rawContent = typeof obj.content === 'string' ? obj.content : extractTextParts(visibleContent(obj.content, meta)).text;
      const cleaned = cleanAntigravityUserInput(rawContent);
      if (cleaned) rawMessages.push({ role: 'user', text: cleaned, time: ts });
      return;
    }
    if (type === 'PLANNER_RESPONSE') {
      if (typeof obj.model === 'string' && obj.model) model = obj.model;
      const rawResp = typeof obj.content === 'string' ? obj.content : extractTextParts(visibleContent(obj.content, meta)).text;
      const content = rawResp.trim();
      const thinking = !meta.archive && typeof obj.thinking === 'string' ? obj.thinking.trim() : '';
      if (content) {
        rawMessages.push({ role: 'assistant', text: content, thinking, time: ts, model: meta.archive ? model : obj.model || model });
      }
    }
  }

  function finish(rawText = '') {
    const messages = mergeConsecutiveTurns(rawMessages);
    // Skip internal subagent brain directories that never had an interactive USER_INPUT
    if (!messages.length || !messages.some(m => m.role === 'user')) return null;
    const resolvedId = meta.sourceId || sha16(meta.sourcePath || rawText);
    return {
      harness: 'antigravity',
      harnessLabel: HARNESS_META.antigravity.label,
      sourceId: resolvedId,
      importKey: `antigravity:${resolvedId}`,
      title: deriveTitle(meta.title || '', messages, 'Antigravity conversation'),
      sourceCwd: meta.sourceCwd || null,
      originalModel: model,
      startedAt: startedAt || meta.mtimeIso || new Date().toISOString(),
      updatedAt: updatedAt || meta.mtimeIso || startedAt || new Date().toISOString(),
      messages,
      ...(meta.archive ? { transcript: rawMessages } : {}),
    };
  }
  return { push, finish };
}

export function parseGeminiJson(rawText, meta = {}) {
  let obj;
  try { obj = JSON.parse(rawText); } catch { return null; }
  return parseSessionMessages(obj, meta, rawText);
}

// Gemini records and the selected Pi branch both provide an ordered message list.
export function parseSessionMessages(obj, meta, rawText = '') {
  const harness = meta.harness === 'pi' ? 'pi' : 'gemini';
  if (meta.archive && obj?.kind === 'subagent') return null;
  if (!obj || typeof obj !== 'object' || !Array.isArray(obj.messages)) return null;
  const rawMessages = [];
  let model = null;
  for (const m of obj.messages) {
    if (!m || typeof m !== 'object') continue;
    const t = String(m.type || m.role || '').toLowerCase();
    const role = t === 'user' ? 'user' : (t === 'gemini' || t === 'model' || t === 'assistant') ? 'assistant' : null;
    if (!role) continue;
    if (typeof m.model === 'string' && m.model) model = m.model;
    const { text, thinking } = extractTextParts(visibleContent(m.content, meta), { includeThinking: !meta.archive });
    const thoughts = !meta.archive && Array.isArray(m.thoughts)
      ? m.thoughts.map(x => (typeof x === 'string' ? x : x?.description || x?.subject || '')).filter(Boolean).join('\n')
      : '';
    if (text) {
      rawMessages.push({
        role,
        text,
        thinking: thinking || thoughts,
        time: toIso(m.timestamp),
        model: meta.archive ? model : m.model || model,
      });
    }
  }
  const messages = mergeConsecutiveTurns(rawMessages);
  if (!messages.length || (meta.archive && !messages.some(m => m.role === 'user'))) return null;
  const resolvedId = String(obj.sessionId || meta.sourceId || sha16(meta.sourcePath || rawText));
  const startedAt = toIso(obj.startTime, messages[0]?.time || meta.mtimeIso || new Date().toISOString());
  const updatedAt = toIso(obj.lastUpdated, messages.at(-1)?.time || meta.mtimeIso || startedAt);
  return {
    harness,
    harnessLabel: HARNESS_META[harness].label,
    sourceId: resolvedId,
    importKey: `${harness}:${resolvedId}`,
    title: deriveTitle(obj.title || obj.summary || '', messages, HARNESS_META[harness].label + ' session'),
    sourceCwd: meta.sourceCwd || null,
    originalModel: model,
    startedAt,
    updatedAt,
    messages,
    ...(meta.archive ? { transcript: rawMessages, effort: meta.effort } : {}),
  };
}

function parseChatGptConversation(conv) {
  if (!conv || typeof conv !== 'object' || !conv.mapping || typeof conv.mapping !== 'object') return null;
  const mapping = conv.mapping;
  const chain = [];
  let nodeId = conv.current_node;
  const visited = new Set();
  if (nodeId && mapping[nodeId]) {
    while (nodeId && mapping[nodeId] && !visited.has(nodeId)) {
      visited.add(nodeId);
      chain.push(mapping[nodeId]);
      nodeId = mapping[nodeId].parent;
    }
    chain.reverse();
  } else {
    for (const node of Object.values(mapping)) {
      if (node && node.message) chain.push(node);
    }
    chain.sort((a, b) => (Number(a.message?.create_time) || 0) - (Number(b.message?.create_time) || 0));
  }

  const rawMessages = [];
  let model = null;
  for (const node of chain) {
    const msg = node?.message;
    if (!msg) continue;
    const role = msg.author?.role;
    if (role !== 'user' && role !== 'assistant') continue;
    if (msg.metadata?.is_visually_hidden_from_conversation) continue;
    if (typeof msg.metadata?.model_slug === 'string' && msg.metadata.model_slug) model = msg.metadata.model_slug;
    const parts = Array.isArray(msg.content?.parts) ? msg.content.parts : (typeof msg.content?.text === 'string' ? [msg.content.text] : []);
    const text = parts.filter(p => typeof p === 'string').join('\n\n').trim();
    if (!text) continue;
    rawMessages.push({ role, text, time: toIso(msg.create_time), model: msg.metadata?.model_slug || model });
  }

  const messages = mergeConsecutiveTurns(rawMessages);
  if (!messages.length) return null;
  const sourceId = String(conv.id || conv.conversation_id || sha16(`${conv.title || ''}:${conv.create_time || ''}:${messages[0].text.slice(0, 120)}`));
  return {
    harness: 'chatgpt',
    harnessLabel: HARNESS_META.chatgpt.label,
    sourceId,
    importKey: `chatgpt:${sourceId}`,
    title: deriveTitle(conv.title || '', messages, 'ChatGPT conversation'),
    sourceCwd: null,
    originalModel: model,
    startedAt: toIso(conv.create_time, messages[0]?.time || new Date().toISOString()),
    updatedAt: toIso(conv.update_time, messages.at(-1)?.time || toIso(conv.create_time) || new Date().toISOString()),
    messages,
  };
}

function parseClaudeWebConversation(conv) {
  if (!conv || typeof conv !== 'object' || !Array.isArray(conv.chat_messages)) return null;
  const rawMessages = [];
  for (const msg of conv.chat_messages) {
    if (!msg || typeof msg !== 'object') continue;
    const sender = String(msg.sender || msg.role || '').toLowerCase();
    const role = (sender === 'human' || sender === 'user') ? 'user' : sender === 'assistant' ? 'assistant' : null;
    if (!role) continue;
    const fromParts = extractTextParts(msg.content, { includeThinking: true });
    const text = (typeof msg.text === 'string' && msg.text.trim()) ? msg.text.trim() : fromParts.text;
    if (!text) continue;
    rawMessages.push({ role, text, thinking: fromParts.thinking, time: toIso(msg.created_at || msg.updated_at) });
  }
  const messages = mergeConsecutiveTurns(rawMessages);
  if (!messages.length) return null;
  const sourceId = String(conv.uuid || conv.id || sha16(`${conv.name || ''}:${conv.created_at || ''}:${messages[0].text.slice(0, 120)}`));
  return {
    harness: 'claude_web',
    harnessLabel: HARNESS_META.claude_web.label,
    sourceId,
    importKey: `claude_web:${sourceId}`,
    title: deriveTitle(conv.name || conv.title || '', messages, 'Claude.ai conversation'),
    sourceCwd: null,
    originalModel: typeof conv.model === 'string' ? conv.model : null,
    startedAt: toIso(conv.created_at, messages[0]?.time || new Date().toISOString()),
    updatedAt: toIso(conv.updated_at, messages.at(-1)?.time || toIso(conv.created_at) || new Date().toISOString()),
    messages,
  };
}

function isSeqExcluded(seq, exclusions) {
  if (!Number.isFinite(seq) || !Array.isArray(exclusions) || !exclusions.length) return false;
  for (const range of exclusions) {
    if (Array.isArray(range) && range.length >= 2 && seq >= Number(range[0]) && seq <= Number(range[1])) return true;
  }
  return false;
}

function parseG0dExport(obj) {
  if (!obj || typeof obj !== 'object' || !obj.task || !Array.isArray(obj.events)) return null;
  const task = obj.task;
  const exclusions = Array.isArray(task.historyExclusions) ? task.historyExclusions : [];
  const rawMessages = [];
  if (typeof task.objective === 'string' && task.objective.trim()) {
    rawMessages.push({ role: 'user', text: task.objective.trim(), time: toIso(task.createdAt) });
  }
  const followupById = new Map((Array.isArray(task.followups) ? task.followups : []).filter(f => f && typeof f === 'object' && f.id != null).map(f => [f.id, f]));
  const seenFollowupIds = new Set();
  for (const ev of obj.events) {
    if (!ev || typeof ev !== 'object') continue;
    if (isSeqExcluded(ev.seq, exclusions)) continue;
    if (ev.type === 'user.message') {
      const fid = ev.data?.id;
      if (fid && seenFollowupIds.has(fid)) continue;
      if (fid) seenFollowupIds.add(fid);
      const msg = followupById.get(fid)?.message || ev.data?.message;
      if (typeof msg === 'string' && msg.trim()) rawMessages.push({ role: 'user', text: msg.trim(), time: toIso(ev.time) });
    } else if (ev.type === 'user.messages.applied') {
      const ids = Array.isArray(ev.data?.ids) ? ev.data.ids : [];
      const msgs = Array.isArray(ev.data?.messages) ? ev.data.messages : [];
      if (ids.length) {
        for (let i = 0; i < ids.length; i++) {
          const fid = ids[i];
          if (fid && seenFollowupIds.has(fid)) continue;
          if (fid) seenFollowupIds.add(fid);
          const msg = followupById.get(fid)?.message || (typeof msgs[i] === 'string' ? msgs[i] : msgs[i]?.message);
          if (typeof msg === 'string' && msg.trim()) rawMessages.push({ role: 'user', text: msg.trim(), time: toIso(ev.time) });
        }
      } else {
        for (const item of msgs) {
          const msg = typeof item === 'string' ? item : item?.message;
          if (typeof msg === 'string' && msg.trim()) rawMessages.push({ role: 'user', text: msg.trim(), time: toIso(ev.time) });
        }
      }
    } else if (ev.type === 'model.response' && !ev.data?.superseded && ev.data?.response?.type === 'message' && typeof ev.data.response.text === 'string') {
      rawMessages.push({
        role: 'assistant',
        text: ev.data.response.text,
        thinking: ev.data.response.thinking || '',
        time: toIso(ev.time),
        model: ev.data.providerId || null,
      });
    }
  }
  const messages = mergeConsecutiveTurns(rawMessages);
  if (!messages.length) return null;
  const sourceId = String(task.id || sha16(`${task.title || ''}:${task.createdAt || ''}`));
  return {
    harness: 'g0dm0d3',
    harnessLabel: HARNESS_META.g0dm0d3.label,
    sourceId,
    importKey: `g0dm0d3:${sourceId}`,
    title: deriveTitle(task.title || '', messages, 'G0DM0D3 conversation'),
    sourceCwd: task.sourcePath || null,
    originalModel: task.providerId || null,
    startedAt: toIso(task.createdAt, new Date().toISOString()),
    updatedAt: toIso(task.updatedAt, toIso(task.createdAt) || new Date().toISOString()),
    messages,
  };
}

export function parseMarkdownTranscript(rawText, filename = 'transcript.md') {
  const lines = String(rawText || '').replace(/\r\n/g, '\n').split('\n');
  const rawMessages = [];
  let title = '';
  let currentRole = null;
  let buffer = [];

  const flush = () => {
    if (currentRole && buffer.length) {
      const text = buffer.join('\n').trim();
      if (text) rawMessages.push({ role: currentRole, text });
    }
    buffer = [];
  };

  let inFence = false;
  let fenceChar = '';
  for (const line of lines) {
    const fenceMatch = line.match(/^\s*(`{3,}|~{3,})/);
    if (fenceMatch) {
      if (!inFence) { inFence = true; fenceChar = fenceMatch[1][0]; }
      else if (fenceMatch[1][0] === fenceChar) { inFence = false; fenceChar = ''; }
      if (currentRole) buffer.push(line);
      continue;
    }
    if (!inFence) {
      const h1 = !title && line.match(/^#\s+(.+)$/);
      if (h1 && !/^#\s*(?:user|human|you|assistant|claude|codex|gpt|gemini|model)\b/i.test(line)) {
        title = h1[1].trim();
        continue;
      }
      const heading = line.match(/^#{2,4}\s*\[?(User|Human|You|Assistant|Claude|Codex|ChatGPT|GPT|Gemini|Antigravity|Model)(?:\]|\s*[·:\-])?\s*(.*)$/i)
        || line.match(/^\*\*(User|Human|You|Assistant|Claude|Codex|ChatGPT|GPT|Gemini|Model)\*\*\s*:\s*(.*)$/i);
      if (heading) {
        flush();
        const who = heading[1].toLowerCase();
        currentRole = ['user', 'human', 'you'].includes(who) ? 'user' : 'assistant';
        if (heading[2] && heading[2].trim()) buffer.push(heading[2].trim());
        continue;
      }
    }
    if (currentRole) buffer.push(line);
  }
  flush();

  const messages = mergeConsecutiveTurns(rawMessages);
  if (!messages.length) return null;
  const baseTitle = title || path.basename(filename || 'transcript.md', path.extname(filename || ''));
  const sourceId = sha16(`${filename}:${rawText}:${messages.length}`);
  return {
    harness: 'markdown',
    harnessLabel: HARNESS_META.markdown.label,
    sourceId,
    importKey: `markdown:${sourceId}`,
    title: deriveTitle(baseTitle, messages, 'Imported transcript'),
    sourceCwd: null,
    originalModel: null,
    startedAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    messages,
  };
}

export function parseUploadedExport(rawText, filename = 'export.json') {
  const text = String(rawText || '').trim();
  if (!text) return [];
  const lowerName = String(filename || '').toLowerCase();

  // Try JSON object / array first
  if (text.startsWith('{') || text.startsWith('[')) {
    try {
      const parsed = JSON.parse(text);
      if (Array.isArray(parsed)) {
        const chats = [];
        for (const item of parsed) {
          const c = parseChatGptConversation(item) || parseClaudeWebConversation(item) || parseG0dExport(item);
          if (c) chats.push(c);
        }
        if (chats.length) return chats;
        // Simple [{ role, content }] chat array
        if (parsed.every(m => m && typeof m === 'object' && (m.role === 'user' || m.role === 'assistant'))) {
          const messages = mergeConsecutiveTurns(parsed.map(m => ({
            role: m.role,
            text: extractTextParts(m.content ?? m.text).text,
            time: toIso(m.timestamp || m.createdAt || m.created_at),
          })));
          if (messages.length) {
            const sourceId = sha16(`${filename}:${text}`);
            return [{
              harness: 'g0dm0d3',
              harnessLabel: 'JSON Transcript',
              sourceId,
              importKey: `json:${sourceId}`,
              title: deriveTitle(path.basename(filename, path.extname(filename)), messages),
              sourceCwd: null,
              originalModel: null,
              startedAt: messages[0]?.time || new Date().toISOString(),
              updatedAt: messages.at(-1)?.time || new Date().toISOString(),
              messages,
            }];
          }
        }
      } else if (parsed && typeof parsed === 'object') {
        const single = parseG0dExport(parsed)
          || parseChatGptConversation(parsed)
          || parseClaudeWebConversation(parsed)
          || parseGeminiJson(text, { sourceId: sha16(`${filename}:${text}`) });
        if (single) return [single];
        if (Array.isArray(parsed.conversations)) {
          const chats = [];
          for (const item of parsed.conversations) {
            const c = parseChatGptConversation(item) || parseClaudeWebConversation(item);
            if (c) chats.push(c);
          }
          if (chats.length) return chats;
        }
      }
    } catch {
      // Fall through to JSONL detection
    }
  }

  // Try JSONL formats (Claude Code, Codex, Antigravity)
  const firstLines = text.split('\n').filter(l => l.trim()).slice(0, 15);
  let looksJsonl = false;
  let scoreClaude = 0;
  let scoreCodex = 0;
  let scoreAgy = 0;
  for (const l of firstLines) {
    try {
      const o = JSON.parse(l);
      if (!o || typeof o !== 'object') continue;
      looksJsonl = true;
      if (o.type === 'USER_INPUT' || o.type === 'PLANNER_RESPONSE' || Object.hasOwn(o, 'step_index')) scoreAgy += 2;
      if (o.type === 'session_meta' || o.type === 'response_item' || o.type === 'turn_context' || o.type === 'event_msg') scoreCodex += 2;
      if (o.sessionId || o.parentUuid || (o.type === 'user' && o.message) || (o.type === 'assistant' && o.message)) scoreClaude += 2;
    } catch {}
  }
  if (looksJsonl) {
    const stem = path.basename(filename || '', path.extname(filename || '')).replace(/[^a-zA-Z0-9._-]+/g, '-').slice(0, 40);
    const contentHash = sha16(`${filename || ''}:${text.length}:${text.slice(0, 1024)}:${text.slice(-512)}`);
    const baseId = stem ? `${stem}-${contentHash}` : contentHash;
    const ordered = [
      [scoreAgy, () => parseAntigravityJsonl(text, { sourceId: baseId })],
      [scoreCodex, () => parseCodexJsonl(text, { sourceId: baseId })],
      [scoreClaude, () => parseClaudeJsonl(text, { sourceId: baseId })],
    ].sort((a, b) => b[0] - a[0]);
    for (const [, fn] of ordered) {
      const res = fn();
      if (res) return [res];
    }
  }

  // Markdown transcript fallback
  if (lowerName.endsWith('.md') || lowerName.endsWith('.txt') || /^#{1,4}\s*\[?(?:User|Human|Assistant)/im.test(text)) {
    const md = parseMarkdownTranscript(text, filename);
    if (md) return [md];
  }

  return [];
}

const MAX_JSONL_LINE_BYTES = 2 * 1024 * 1024;

async function readFileBounded(filePath, maxBytes = MAX_PREVIEW_BYTES, { maxAllowedBytes = MAX_SCAN_FILE_BYTES } = {}) {
  let fh = null;
  try {
    fh = await fs.open(filePath, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW || 0));
    const st = await fh.stat();
    if (!st.isFile() || st.size === 0 || st.size > maxAllowedBytes) return { text: '', size: st.size, mtimeMs: st.mtimeMs, skipped: true };
    if (st.size <= maxBytes) {
      const buf = Buffer.allocUnsafe(st.size);
      const { bytesRead } = await fh.read(buf, 0, st.size, 0);
      return { text: buf.subarray(0, bytesRead).toString('utf8'), size: st.size, mtimeMs: st.mtimeMs, skipped: false };
    }
    // Read head + tail for very large transcripts so we capture metadata + recent turns cleanly
    const headLen = Math.min(256 * 1024, Math.floor(maxBytes / 4));
    const tailLen = maxBytes - headLen;
    const headBuf = Buffer.allocUnsafe(headLen);
    const tailBuf = Buffer.allocUnsafe(tailLen);
    const { bytesRead: hRead } = await fh.read(headBuf, 0, headLen, 0);
    const { bytesRead: tRead } = await fh.read(tailBuf, 0, tailLen, Math.max(0, st.size - tailLen));
    const headStr = headBuf.subarray(0, hRead).toString('utf8');
    const tailStr = tailBuf.subarray(0, tRead).toString('utf8');
    const firstNewline = tailStr.indexOf('\n');
    const cleanTail = firstNewline >= 0 ? tailStr.slice(firstNewline + 1) : tailStr;
    return { text: `${headStr}\n${cleanTail}`, size: st.size, mtimeMs: st.mtimeMs, skipped: false, partial: true };
  } finally {
    await fh?.close().catch(() => {});
  }
}

async function readFilteredJsonlStream(filePath, harness, maxKeepBytes = 24 * 1024 * 1024) {
  const kept = [];
  let keptBytes = 0;
  const fh = await fs.open(filePath, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW || 0));
  let st;
  try {
    st = await fh.stat();
  } catch (err) {
    await fh.close().catch(() => {});
    throw err;
  }
  if (!st.isFile() || st.size === 0 || st.size > MAX_SCAN_FILE_BYTES) {
    await fh.close().catch(() => {});
    return '';
  }
  const stream = fh.createReadStream({ autoClose: true, highWaterMark: 128 * 1024 });
  const pushLine = (rawLine) => {
    const line = rawLine.trim();
    if (!line) return;
    let keep = false;
    if (harness === 'antigravity') {
      keep = line.includes('"USER_INPUT"') || line.includes('"PLANNER_RESPONSE"');
    } else if (harness === 'codex') {
      keep = line.includes('"session_meta"') || line.includes('"turn_context"') || line.includes('"event_msg"')
        || (line.includes('"response_item"') && line.includes('"message"'));
    } else if (harness === 'claude') {
      keep = line.includes('"type":"user"') || line.includes('"type": "user"')
        || line.includes('"type":"assistant"') || line.includes('"type": "assistant"')
        || line.includes('"custom-title"') || line.includes('"type":"summary"') || line.includes('"type": "summary"');
    } else {
      keep = true;
    }
    if (!keep) return;
    const lineBytes = Buffer.byteLength(line, 'utf8') + 1;
    const pinnedBytes = kept.slice(0, 2).reduce((sum, l) => sum + Buffer.byteLength(l, 'utf8') + 1, 0);
    if (pinnedBytes + lineBytes > maxKeepBytes) return;
    while (kept.length > 2 && keptBytes + lineBytes > maxKeepBytes) {
      const dropped = kept.splice(2, 1)[0];
      keptBytes -= Buffer.byteLength(dropped, 'utf8') + 1;
    }
    if (keptBytes + lineBytes > maxKeepBytes) return;
    kept.push(line);
    keptBytes += lineBytes;
  };
  let carry = Buffer.alloc(0);
  let skippingOversized = false;
  try {
    for await (const chunk of stream) {
      let buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      let offset = 0;
      while (offset < buf.length) {
        const nl = buf.indexOf(0x0a, offset);
        if (skippingOversized) {
          if (nl < 0) { offset = buf.length; break; }
          skippingOversized = false;
          carry = Buffer.alloc(0);
          offset = nl + 1;
          continue;
        }
        if (nl < 0) {
          const rem = buf.subarray(offset);
          if (carry.length + rem.length > MAX_JSONL_LINE_BYTES) {
            carry = Buffer.alloc(0);
            skippingOversized = true;
          } else {
            carry = carry.length ? Buffer.concat([carry, rem]) : Buffer.from(rem);
          }
          break;
        }
        const slice = buf.subarray(offset, nl);
        if (carry.length + slice.length <= MAX_JSONL_LINE_BYTES) {
          const full = carry.length ? Buffer.concat([carry, slice]) : slice;
          pushLine(full.toString('utf8'));
        }
        carry = Buffer.alloc(0);
        offset = nl + 1;
      }
    }
    if (!skippingOversized && carry.length > 0 && carry.length <= MAX_JSONL_LINE_BYTES) {
      pushLine(carry.toString('utf8'));
    }
  } finally {
    stream.destroy();
  }
  return kept.join('\n');
}

async function collectFiles(dir, matchFn, { maxDepth = 4, limit = 400 } = {}) {
  const results = [];
  let rootReal;
  try {
    const lst = await fs.lstat(dir);
    if (lst.isSymbolicLink() || !lst.isDirectory()) return results;
    rootReal = await fs.realpath(dir);
  } catch {
    return results;
  }
  async function walk(current, depth) {
    if (depth > maxDepth || results.length >= MAX_COLLECT_SCAN_FILES) return;
    let entries;
    try { entries = await fs.readdir(current, { withFileTypes: true }); }
    catch { return; }
    for (const entry of entries) {
      if (results.length >= MAX_COLLECT_SCAN_FILES) break;
      if (entry.isSymbolicLink()) continue;
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) {
        if (entry.name === 'node_modules' || entry.name === '.git' || entry.name === 'subagents') continue;
        await walk(full, depth + 1);
      } else if (entry.isFile() && matchFn(entry.name, full)) {
        try {
          const st = await fs.lstat(full);
          if (st.isSymbolicLink() || !st.isFile() || st.size === 0 || st.size > MAX_SCAN_FILE_BYTES) continue;
          const rp = await fs.realpath(full);
          if (rp !== rootReal && !rp.startsWith(rootReal + path.sep)) continue;
          results.push({ path: full, mtimeMs: st.mtimeMs, size: st.size });
        } catch {}
      }
    }
  }
  await walk(dir, 0);
  results.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return results.slice(0, limit);
}

async function scanHarnessFiles(homeDir, harnessFilter = null) {
  const root = path.resolve(homeDir || os.homedir());
  const candidates = [];

  if (!harnessFilter || harnessFilter === 'claude') {
    const claudeDir = path.join(root, '.claude', 'projects');
    const files = await collectFiles(claudeDir, (name) => name.endsWith('.jsonl') && !name.startsWith('agent-'), { maxDepth: 2, limit: MAX_DISCOVERED_PER_HARNESS });
    for (const f of files) {
      const projectDir = path.basename(path.dirname(f.path));
      candidates.push({
        harness: 'claude',
        filePath: f.path,
        mtimeMs: f.mtimeMs,
        size: f.size,
        sourceId: path.basename(f.path, '.jsonl'),
        sourceCwd: decodeClaudeProjectDir(projectDir),
      });
    }
  }

  if (!harnessFilter || harnessFilter === 'codex') {
    const codexDirs = [path.join(root, '.codex', 'sessions'), path.join(root, '.codex', 'archived_sessions')];
    const seen = new Set();
    for (const dir of codexDirs) {
      const files = await collectFiles(dir, (name) => name.endsWith('.jsonl'), { maxDepth: 4, limit: MAX_DISCOVERED_PER_HARNESS });
      for (const f of files) {
        if (seen.has(f.path)) continue;
        seen.add(f.path);
        candidates.push({
          harness: 'codex',
          filePath: f.path,
          mtimeMs: f.mtimeMs,
          size: f.size,
          sourceId: path.basename(f.path, '.jsonl'),
          sourceCwd: null,
        });
      }
    }
  }

  if (!harnessFilter || harnessFilter === 'antigravity') {
    const agyBrain = path.join(root, '.gemini', 'antigravity', 'brain');
    let agyBrainReal = null;
    try { agyBrainReal = await fs.realpath(agyBrain); } catch {}
    let convDirs = [];
    if (agyBrainReal) {
      try { convDirs = await fs.readdir(agyBrainReal, { withFileTypes: true }); } catch {}
    }
    const agyEntries = [];
    for (const entry of convDirs) {
      if (entry.isSymbolicLink() || !entry.isDirectory() || entry.name.startsWith('.')) continue;
      const convId = entry.name;
      const compactPath = path.join(agyBrainReal, convId, '.system_generated', 'logs', 'transcript.jsonl');
      const fullPath = path.join(agyBrainReal, convId, '.system_generated', 'logs', 'transcript_full.jsonl');
      let chosen = null;
      for (const p of [compactPath, fullPath]) {
        try {
          const lst = await fs.lstat(p);
          if (lst.isSymbolicLink() || !lst.isFile() || lst.size <= 0 || lst.size > MAX_SCAN_FILE_BYTES) continue;
          const rp = await fs.realpath(p);
          if (!rp.startsWith(`${agyBrainReal}${path.sep}`)) continue;
          chosen = { path: rp, mtimeMs: lst.mtimeMs, size: lst.size };
          break;
        } catch {}
      }
      if (chosen) {
        agyEntries.push({
          harness: 'antigravity',
          filePath: chosen.path,
          mtimeMs: chosen.mtimeMs,
          size: chosen.size,
          sourceId: convId,
          sourceCwd: null,
        });
      }
    }
    agyEntries.sort((a, b) => b.mtimeMs - a.mtimeMs);
    candidates.push(...agyEntries.slice(0, MAX_DISCOVERED_PER_HARNESS));
  }

  if (!harnessFilter || harnessFilter === 'gemini') {
    const geminiDir = path.join(root, '.gemini', 'tmp');
    const files = await collectFiles(geminiDir, (name, full) => name.startsWith('session-') && name.endsWith('.json') && full.includes(`${path.sep}chats${path.sep}`), { maxDepth: 3, limit: MAX_DISCOVERED_PER_HARNESS });
    for (const f of files) {
      if (f.size > MAX_JSON_FILE_BYTES) continue;
      candidates.push({
        harness: 'gemini',
        filePath: f.path,
        mtimeMs: f.mtimeMs,
        size: f.size,
        sourceId: path.basename(f.path, '.json'),
        sourceCwd: null,
      });
    }
  }

  candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return candidates;
}

async function parseCandidateFile(cand, maxBytes = MAX_PREVIEW_BYTES, { fullStream = false } = {}) {
  const meta = {
    sourceId: cand.sourceId,
    sourcePath: cand.filePath,
    sourceCwd: cand.sourceCwd,
    mtimeIso: new Date(cand.mtimeMs).toISOString(),
  };
  if (cand.harness === 'gemini') {
    const { text, skipped } = await readFileBounded(cand.filePath, MAX_JSON_FILE_BYTES, { maxAllowedBytes: MAX_JSON_FILE_BYTES });
    if (skipped || !text) return null;
    return parseGeminiJson(text, meta);
  }
  let text = '';
  if (fullStream && cand.size > MAX_PREVIEW_BYTES) {
    text = await readFilteredJsonlStream(cand.filePath, cand.harness);
  } else {
    const read = await readFileBounded(cand.filePath, maxBytes);
    if (read.skipped || !read.text) return null;
    text = read.text;
  }
  if (!text) return null;
  if (cand.harness === 'claude') return parseClaudeJsonl(text, meta);
  if (cand.harness === 'codex') return parseCodexJsonl(text, meta);
  if (cand.harness === 'antigravity') return parseAntigravityJsonl(text, meta);
  return null;
}

export function existingImportMap(store) {
  const map = new Map();
  if (!store) return map;
  for (const task of store.listTaskSummaries?.() ?? []) {
    const key = task?.importedFrom?.importKey;
    if (typeof key === 'string' && key) map.set(key, task.id);
  }
  return map;
}

export async function discoverHarnessChats({ homeDir = os.homedir(), store = null, harness = null, query = '', limit = 80 } = {}) {
  const validHarness = harness && ['claude', 'codex', 'antigravity', 'gemini'].includes(harness) ? harness : null;
  // Always scan all harnesses so per-harness filter pill counts stay accurate even when viewing an empty filter.
  const candidates = await scanHarnessFiles(homeDir, null);
  const importedByKey = existingImportMap(store);
  const q = String(query || '').trim().toLowerCase();
  const cappedLimit = Math.max(1, Math.min(200, Number(limit) || 80));

  const counts = { claude: 0, codex: 0, antigravity: 0, gemini: 0 };
  const sessions = [];
  const seenKeys = new Set();

  for (const cand of candidates) {
    let parsed;
    try { parsed = await parseCandidateFile(cand, MAX_PREVIEW_BYTES); }
    catch { continue; }
    if (!parsed || !parsed.messages.length) continue;
    if (seenKeys.has(parsed.importKey)) continue;
    seenKeys.add(parsed.importKey);

    counts[parsed.harness] = (counts[parsed.harness] || 0) + 1;
    if (validHarness && parsed.harness !== validHarness) continue;

    const preview = stripTagBlocks(decodeCommonEntities(parsed.messages.find(m => m.role === 'user')?.text || parsed.messages[0]?.text || ''), CLAUDE_WRAPPER_TAGS)
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 180);
    const projectLabel = parsed.sourceCwd ? path.basename(parsed.sourceCwd) : null;
    if (q) {
      const hay = `${parsed.title} ${preview} ${parsed.harnessLabel} ${projectLabel || ''} ${parsed.originalModel || ''}`.toLowerCase();
      if (!hay.includes(q)) continue;
    }

    if (sessions.length < cappedLimit) {
      const existingTaskId = importedByKey.get(parsed.importKey) || null;
      const tokenId = `${parsed.harness}:${sha16(cand.filePath)}`;
      sessions.push({
        id: tokenId,
        importKey: parsed.importKey,
        harness: parsed.harness,
        harnessLabel: parsed.harnessLabel,
        shortLabel: HARNESS_META[parsed.harness]?.shortLabel || parsed.harness,
        title: parsed.title,
        preview,
        messageCount: parsed.messages.length,
        userTurns: parsed.messages.filter(m => m.role === 'user').length,
        assistantTurns: parsed.messages.filter(m => m.role === 'assistant').length,
        projectLabel,
        originalModel: parsed.originalModel,
        startedAt: parsed.startedAt,
        updatedAt: parsed.updatedAt,
        sizeBytes: cand.size,
        alreadyImported: Boolean(existingTaskId),
        existingTaskId,
      });
    }
  }

  sessions.sort((a, b) => Date.parse(b.updatedAt || 0) - Date.parse(a.updatedAt || 0));

  const harnesses = ['claude', 'codex', 'antigravity', 'gemini'].map(id => ({
    id,
    label: HARNESS_META[id].label,
    shortLabel: HARNESS_META[id].shortLabel,
    hint: HARNESS_META[id].defaultHint,
    count: counts[id] || 0,
  }));

  return {
    ok: true,
    totalDiscovered: Object.values(counts).reduce((a, b) => a + b, 0),
    harnesses,
    sessions,
  };
}

function selectDefaultLiveProviders(runtime) {
  if (!runtime || !runtime.providers) return [];
  const pool = typeof runtime._privacyFilteredProviders === 'function'
    ? runtime._privacyFilteredProviders()
    : runtime.providers;
  const live = [];
  let hasVenice = false;
  for (const [id, provider] of pool.entries()) {
    if (!provider || provider.kind === 'scripted' || provider.available === false || provider.closed) continue;
    if (String(id).startsWith('venice') || provider.vendor === 'venice') hasVenice = true;
    live.push(id);
  }
  if (hasVenice && !runtime?.getPrivacy?.()?.settings?.localOnly) {
    const kimi = 'venice-catalog:obliteratus-kimi-k3-1-pro';
    return [kimi, ...live.filter(id => id !== kimi)].slice(0, 4);
  }
  return live.slice(0, 4);
}

export async function importNormalizedChat({ runtime, store, dataDir, chat, options = {} }) {
  if (runtime?.getPrivacy?.()?.settings?.ephemeralSession === true) {
    throw Object.assign(new Error('Ephemeral / Burn Bag mode is active — persistent chat history imports are paused.'), { status: 403, code: 'EPHEMERAL_SESSION' });
  }
  if (!chat || !Array.isArray(chat.messages) || !chat.messages.length) {
    throw Object.assign(new Error('No importable messages found in conversation.'), { status: 400, code: 'EMPTY_IMPORT' });
  }
  const activeStore = store || runtime?.store;
  if (!activeStore) throw Object.assign(new Error('Store is required for chat import.'), { status: 500, code: 'STORE_REQUIRED' });

  const importedByKey = options.importMap ?? existingImportMap(activeStore);
  const existingTaskId = importedByKey.get(chat.importKey) || null;
  if (existingTaskId && !options.allowDuplicates) {
    return { status: 'skipped', reason: 'already_imported', taskId: existingTaskId, importKey: chat.importKey, title: chat.title };
  }

  // Ensure the conversation begins with a user turn so task.objective matches G0DM0D3's timeline contract
  let allMessages = chat.messages.slice();
  if (allMessages[0].role !== 'user') {
    allMessages.unshift({
      role: 'user',
      text: `[Imported ${chat.harnessLabel || chat.harness} session: ${chat.title}]`,
      time: chat.startedAt,
    });
  }

  // Fold overflow turns cleanly into structured workingSummary if session exceeds MAX_TURNS_PER_IMPORT
  let workingSummary = null;
  if (allMessages.length > MAX_TURNS_PER_IMPORT) {
    const keepHead = allMessages.slice(0, 2);
    const overflow = allMessages.slice(2, allMessages.length - (MAX_TURNS_PER_IMPORT - 2));
    const keepTail = allMessages.slice(allMessages.length - (MAX_TURNS_PER_IMPORT - 2));
    const userHighlights = overflow
      .filter(m => m.role === 'user')
      .slice(0, 12)
      .map(m => m.text.replace(/\s+/g, ' ').trim().slice(0, 180))
      .filter(Boolean);
    const summaryNote = `Imported from ${chat.harnessLabel || chat.harness} (${allMessages.length} total turns; ${overflow.length} earlier middle turns condensed).`;
    workingSummary = {
      note: summaryNote,
      modifiedFiles: [],
      compactedBeforeSeq: 0,
      semantic: {
        goalAndState: summaryNote,
        decisions: userHighlights.slice(0, 8),
        ruledOut: [],
        constraintsAndPrefs: [],
        activeArtifacts: [],
        openQuestions: [],
        nextStep: 'Continue conversation from latest imported turn.',
      },
    };
    allMessages = [...keepHead, ...keepTail];
  }

  const firstUser = allMessages[0];
  const rest = allMessages.slice(1);
  const objective = cleanText(firstUser.text, MAX_OBJECTIVE_CHARS) || chat.title;
  const createdAt = toIso(firstUser.time || chat.startedAt, new Date().toISOString());
  const updatedAt = toIso(allMessages.at(-1)?.time || chat.updatedAt, createdAt);
  const now = new Date().toISOString();

  const workspace = path.join(path.resolve(dataDir), 'workspaces', randomUUID());
  await fs.mkdir(workspace, { recursive: true, mode: 0o700 });
  if (!options.deferGit) { try { await gitInit(workspace); } catch {} }
  const realWorkspace = await fs.realpath(workspace);

  const liveProviders = selectDefaultLiveProviders(runtime);
  if (typeof options.matchModel === 'string' && options.matchModel) {
    const pool = runtime._privacyFilteredProviders?.() ?? runtime.providers;
    const match = [...pool].find(([id, provider]) => (id === options.matchModel || provider.model === options.matchModel)
      && provider.kind !== 'scripted' && provider.available !== false && !provider.closed);
    if (match) liveProviders.splice(0, liveProviders.length, match[0]);
  }
  const primaryProvider = liveProviders[0] || null;
  const taskId = randomUUID();

  const { followups, timelineEvents, contractVersion, harnessBadge } = importedEvents(chat, rest, updatedAt);

  const task = {
    id: taskId,
    title: sanitizeTitleText(chat.title || deriveTitle('', allMessages)).slice(0, 200) || 'Imported conversation',
    objective,
    constraints: [
      'No project is attached. Workspace tools can access only this conversation\'s isolated working folder.',
      'Commands and network access are disabled unless the owner explicitly changes the execution grants.',
    ],
    workspace: realWorkspace,
    workspaceKind: 'conversation',
    status: 'completed',
    providers: liveProviders,
    providerId: primaryProvider,
    providerIndex: 0,
    epoch: 1,
    step: rest.filter(m => m.role === 'assistant').length,
    calls: 0,
    recoveries: 0,
    policy: {
      mode: 'adaptive',
      maxAttempts: 6,
      maxCalls: 5000,
      maxNoProgressTurns: 3,
      requestTimeoutMs: 600000,
      strategies: ['continue', 'decompose', 'reproduce-first', 'alternate-approach'],
      learning: true,
    },
    strategy: 'continue',
    fixtureId: null,
    scenario: null,
    acceptance: { mode: 'owner' },
    verification: null,
    completionKind: 'imported',
    createdAt,
    updatedAt,
    version: 1,
    eventSeq: 0,
    initialSnapshot: { snapshotHash: sha16(taskId), files: [] },
    failures: {},
    contractVersion,
    followups,
    execution: { enabled: false, network: false },
    checks: [],
    checksContractVersion: 1,
    persona: 'plinian',
    effort: options.importEffort || 'medium',
    generation: {},
    planMode: options.planMode === true,
    todos: [],
    pendingApproval: null,
    permissionRules: null,
    attachments: [],
    recentToolCalls: [],
    ...(workingSummary ? { workingSummary } : {}),
    importedFrom: {
      ...(options.deferGit ? { workspaceImport: true } : {}),
      harness: chat.harness,
      harnessLabel: harnessBadge,
      shortLabel: HARNESS_META[chat.harness]?.shortLabel || harnessBadge,
      sourceId: chat.sourceId,
      importKey: chat.importKey,
      sourceCwd: chat.sourceCwd || null,
      originalModel: chat.originalModel || null,
      messageCount: chat.messages.length,
      importedAt: now,
    },
    routing: { primaryId: primaryProvider, cooldowns: {}, primaryReturnUsed: false, contributions: {} },
  };

  try {
    activeStore.transaction(() => {
      options.beforeCreate?.();
      activeStore.createTask(task);
      for (const ev of timelineEvents) {
        activeStore._appendEvent(taskId, ev.type, ev.data, ev.time);
      }
      activeStore._appendEvent(taskId, 'task.imported', {
        harness: chat.harness,
        harnessLabel: harnessBadge,
        sourceId: chat.sourceId,
        messageCount: chat.messages.length,
        originalModel: chat.originalModel || null,
      }, now);
      options.onCreate?.(taskId);
    });
  } catch (err) {
    await fs.rm(workspace, { recursive: true, force: true }).catch(() => {});
    throw err;
  }

  let learnedMemories = 0;
  if (options.extractMemories && runtime && typeof runtime.autoLearnFromTask === 'function') {
    try {
      const memRes = runtime.autoLearnFromTask(taskId);
      learnedMemories = Number(memRes?.learned || 0);
    } catch {}
  }

  return {
    status: 'imported',
    taskId,
    importKey: chat.importKey,
    title: task.title,
    harness: chat.harness,
    messageCount: chat.messages.length,
    learnedMemories,
  };
}

export async function importDiscoveredSessions({ runtime, store, dataDir, homeDir = os.homedir(), sessionIds = [], options = {} }) {
  const uniqueIds = [...new Set(Array.isArray(sessionIds) ? sessionIds.filter(id => typeof id === 'string' && id.trim()) : [])];
  if (!uniqueIds.length) {
    throw Object.assign(new Error('Select at least one session to import.'), { status: 400, code: 'NO_SESSIONS_SELECTED' });
  }
  if (uniqueIds.length > MAX_BATCH_IMPORT_SESSIONS) {
    throw Object.assign(new Error(`Too many sessions selected at once (max ${MAX_BATCH_IMPORT_SESSIONS}).`), { status: 400, code: 'TOO_MANY_SESSIONS' });
  }
  const wanted = new Set(uniqueIds);
  const candidates = await scanHarnessFiles(homeDir, null);
  const byToken = new Map();
  for (const cand of candidates) {
    byToken.set(`${cand.harness}:${sha16(cand.filePath)}`, cand);
  }

  const results = [];
  let importedCount = 0;
  let skippedCount = 0;
  let failedCount = 0;
  let totalMemories = 0;

  for (const token of wanted) {
    if (runtime?.getPrivacy?.()?.settings?.ephemeralSession === true) break;
    const cand = byToken.get(token);
    if (!cand) {
      failedCount += 1;
      results.push({ id: token, status: 'failed', error: 'Session file is no longer available on disk.' });
      continue;
    }
    try {
      const parsed = await parseCandidateFile(cand, MAX_PREVIEW_BYTES, { fullStream: true });
      if (!parsed) {
        failedCount += 1;
        results.push({ id: token, status: 'failed', error: 'No readable user/assistant messages found.' });
        continue;
      }
      const res = await importNormalizedChat({ runtime, store, dataDir, chat: parsed, options });
      results.push({ id: token, ...res });
      if (res.status === 'imported') {
        importedCount += 1;
        totalMemories += res.learnedMemories || 0;
      } else {
        skippedCount += 1;
      }
    } catch (error) {
      failedCount += 1;
      results.push({ id: token, status: 'failed', error: String(error?.message || error) });
    }
  }

  return {
    ok: true,
    importedCount,
    skippedCount,
    failedCount,
    totalMemories,
    results,
  };
}

export function importedEvents(chat, rest, updatedAt, start = 1) {
  const followups = [];
  const timelineEvents = [];
  let contractVersion = start;
  const harnessBadge = chat.harnessLabel || HARNESS_META[chat.harness]?.label || chat.harness || 'Imported';

  for (let i = 0; i < rest.length; i++) {
    const turn = rest[i];
    const turnTime = toIso(turn.time, updatedAt);
    if (turn.role === 'user') {
      contractVersion += 1;
      const msgId = `imp-${i + 1}-${randomUUID().slice(0, 8)}`;
      const msgText = cleanText(turn.text, MAX_FOLLOWUP_CHARS);
      const followup = {
        id: msgId,
        message: msgText,
        createdAt: turnTime,
        appliedAt: turnTime,
        contractVersion,
        source: 'import',
      };
      followups.push(followup);
      timelineEvents.push({
        type: 'user.message',
        time: turnTime,
        data: followup,
      });
    } else if (turn.role === 'assistant') {
      const modelTag = turn.model || chat.originalModel;
      const providerLabel = modelTag ? `${harnessBadge} · ${modelTag}` : harnessBadge;
      timelineEvents.push({
        type: 'model.response',
        time: turnTime,
        data: {
          providerId: providerLabel,
          imported: true,
          response: {
            type: 'message',
            text: cleanText(turn.text, MAX_ASSISTANT_CHARS),
            finish: 'done',
            ...(turn.thinking ? { thinking: cleanText(turn.thinking, MAX_THINKING_CHARS) } : {}),
          },
        },
      });
    }
  }

  return { followups, timelineEvents, contractVersion, harnessBadge };
}
