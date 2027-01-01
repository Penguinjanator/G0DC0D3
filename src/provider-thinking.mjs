const MAX_THINKING_CHARS = 65536;
export const appendThinking = (cur, chunk) => cur.length >= MAX_THINKING_CHARS ? cur : (cur + chunk).slice(0, MAX_THINKING_CHARS);
export const formatThinking = value => typeof value === 'string' && value.trim() ? { thinking: value.slice(0, MAX_THINKING_CHARS) } : {};

const THINK_OPEN_TAGS = ['<think>', '<thought>', '<|thought|>'];
const THINK_CLOSE_TAGS = ['</think>', '</thought>', '<|/thought|>'];
const MAX_THINK_TAG_LEN = 12;

/** True when a tag after this text starts thinking: at the start of a line and outside code. Elsewhere the answer only mentions the tag. */
const startsThinking = before => !/\S/.test(before.slice(before.lastIndexOf('\n') + 1)) && ((before.match(/^[ \t]*```/gm) || []).length % 2 === 0);
/** A closing tag that the answer only talks about: in backticks, or inside a code block that is closed again later. */
const mentioned = (text, index, length) => (text[index - 1] === '`' && text[index + length] === '`')
  || ((text.slice(0, index).match(/^[ \t]*```/gm) || []).length % 2 === 1 && (text.slice(index).match(/^[ \t]*```/gm) || []).length % 2 === 1);

/**
 * Streaming splitter for inline reasoning tags (<think>...</think>, <thought>...</thought>)
 * emitted inside delta.content by local servers (llama.cpp, Ollama, LM Studio, MLX, vLLM).
 * Safely buffers partial tag prefixes across arbitrary SSE chunk boundaries.
 * @param {{onThinking?: (chunk: string) => void, onText?: (chunk: string) => void}} [callbacks]
 */
export function createThinkTagSplitter({ onThinking = () => {}, onText = () => {} } = {}) {
  let inThink = false;
  let closeTag = '</think>';
  let buf = '';
  let stripLeadingAfterClose = false;
  let said = '';

  const findEarliestOpen = (str) => {
    const lower = str.toLowerCase();
    let bestIdx = -1;
    let bestTagIdx = -1;
    for (let i = 0; i < THINK_OPEN_TAGS.length; i++) {
      const idx = lower.indexOf(THINK_OPEN_TAGS[i]);
      if (idx !== -1 && (bestIdx === -1 || idx < bestIdx)) {
        bestIdx = idx;
        bestTagIdx = i;
      }
    }
    return bestIdx === -1 ? null : { idx: bestIdx, openLen: THINK_OPEN_TAGS[bestTagIdx].length, close: THINK_CLOSE_TAGS[bestTagIdx] };
  };

  const trailingPartialLen = (str, tags) => {
    const lower = str.toLowerCase();
    const maxCheck = Math.min(str.length, MAX_THINK_TAG_LEN - 1);
    for (let len = maxCheck; len >= 1; len--) {
      const tail = lower.slice(-len);
      if (tags.some(t => t.startsWith(tail))) return len;
    }
    return 0;
  };

  const emitText = (chunk) => {
    if (!chunk) return;
    let out = chunk;
    if (stripLeadingAfterClose) {
      out = out.replace(/^[\r\n]+/, '');
      if (out.length > 0) stripLeadingAfterClose = false;
    }
    said += chunk;
    if (out) onText(out);
  };

  const push = (chunk) => {
    if (!chunk) return;
    buf += chunk;
    while (buf.length > 0) {
      if (!inThink) {
        const hit = findEarliestOpen(buf);
        if (hit) {
          if (!startsThinking(said + buf.slice(0, hit.idx))) {
            emitText(buf.slice(0, hit.idx + hit.openLen));
            buf = buf.slice(hit.idx + hit.openLen);
            continue;
          }
          if (hit.idx > 0) emitText(buf.slice(0, hit.idx));
          buf = buf.slice(hit.idx + hit.openLen);
          inThink = true;
          closeTag = hit.close;
          continue;
        }
        const hold = trailingPartialLen(buf, THINK_OPEN_TAGS);
        const safe = buf.slice(0, buf.length - hold);
        if (safe) emitText(safe);
        buf = hold ? buf.slice(buf.length - hold) : '';
        break;
      } else {
        const lower = buf.toLowerCase();
        const closeIdx = lower.indexOf(closeTag);
        if (closeIdx !== -1) {
          const thought = buf.slice(0, closeIdx);
          if (thought) onThinking(thought);
          buf = buf.slice(closeIdx + closeTag.length);
          inThink = false;
          stripLeadingAfterClose = true;
          continue;
        }
        const hold = trailingPartialLen(buf, [closeTag]);
        const safe = buf.slice(0, buf.length - hold);
        if (safe) onThinking(safe);
        buf = hold ? buf.slice(buf.length - hold) : '';
        break;
      }
    }
  };

  const flush = () => {
    if (!buf) return;
    if (inThink) onThinking(buf);
    else emitText(buf);
    buf = '';
  };

  return { push, flush };
}

export function splitInlineThinkTags(rawText) {
  const src = String(rawText || '');
  if (!src) return { text: '', thinking: '' };
  // Handle models whose chat template pre-opened <think> so the response starts with reasoning and closes with </think>
  const lower = src.toLowerCase();
  const hasOpen = THINK_OPEN_TAGS.some(t => lower.includes(t));
  if (!hasOpen) {
    for (const ct of THINK_CLOSE_TAGS) {
      const idx = lower.indexOf(ct);
      if (idx > 0 && !mentioned(src, idx, ct.length)) {
        const thought = src.slice(0, idx).trim();
        const rest = src.slice(idx + ct.length).replace(/^[\r\n]+/, '');
        if (thought) return { text: rest, thinking: thought };
      }
    }
    return { text: src, thinking: '' };
  }
  let text = '';
  let thinking = '';
  const splitter = createThinkTagSplitter({
    onThinking: t => { thinking = appendThinking(thinking, t); },
    onText: t => { text += t; },
  });
  splitter.push(src);
  splitter.flush();
  return { text, thinking };
}
