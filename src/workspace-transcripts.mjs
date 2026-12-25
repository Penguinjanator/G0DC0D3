import { antigravityTranscript, claudeTranscript, codexTranscript, parseSessionMessages } from './chat-import.mjs';

export function transcriptReader(meta) {
  switch (meta.harness) {
    case 'codex': return codexTranscript(meta);
    case 'claude': return claudeTranscript(meta);
    case 'antigravity': return antigravityTranscript(meta);
    case 'gemini': return geminiLog(meta);
    case 'pi': return piBranch(meta);
    default: throw Error('Unknown transcript format');
  }
}

// Keep text projections only. A tool result or a discarded branch may be large.
function message({ type, role, id, content, model, timestamp }) {
  const kind = role || type;
  const visible = ['user','assistant','gemini','model'].includes(kind);
  const parts = Array.isArray(content) ? content : [content];
  return { id, type: kind, timestamp, model: typeof model === 'string' ? model : undefined,
    content: visible ? parts.filter(p => typeof p === 'string' || typeof p?.text === 'string') : [] };
}

// Gemini's append-only log also records rewinds, checkpoint replacements and edits.
function geminiLog(meta) {
  const header = {}, messages = new Map();
  function push(line) {
    if (!line.trim()) return;
    const row = JSON.parse(line);
    if (row.$rewindTo) {
      let remove = false;
      for (const id of messages.keys()) {
        if (id === row.$rewindTo) remove = true;
        if (remove) messages.delete(id);
      }
    } else if (row.$patch) {
      const patch = row.$patch;
      for (const edit of [patch, ...(patch.updates || [])]) {
        const old = messages.get(edit.id);
        if (old && edit.content !== undefined) messages.set(edit.id, message({ ...old, content: edit.content }));
      }
      for (const id of patch.removeIds || []) messages.delete(id);
      for (const id of patch.orderIds || []) {
        const item = messages.get(id);
        if (item) { messages.delete(id); messages.set(id, item); }
      }
    } else if (row.$set || !row.type) {
      const data = row.$set || row;
      for (const key of ['sessionId','kind','startTime','lastUpdated','summary','title']) {
        if (typeof data[key] === 'string') header[key] = data[key];
      }
      if (Array.isArray(data.messages)) {
        messages.clear();
        for (const m of data.messages) messages.set(m.id ?? Symbol(), message(m));
      }
    } else if (row.id) messages.set(row.id, message(row));
  }
  return { push, finish: () => parseSessionMessages({ ...header, messages: [...messages.values()] }, meta) };
}

// Pi stores a tree. Follow only the last entry's ancestry, including model/effort changes.
function piBranch(meta) {
  const nodes = new Map(), session = { messages: [] };
  let leaf = null;
  function push(line) {
    if (!line.trim()) return;
    const row = JSON.parse(line);
    if (row.type === 'session') {
      if (typeof row.id === 'string') session.sessionId = row.id;
      if (typeof row.cwd === 'string') meta.sourceCwd = row.cwd;
      session.startTime = row.timestamp;
      return;
    }
    if (!row.id || nodes.has(row.id) || (row.parentId !== null && !nodes.has(row.parentId))) throw Error('Invalid Pi branch');
    const node = { parent: nodes.get(row.parentId) };
    if (row.type === 'message') node.message = message({ ...row.message, timestamp: row.timestamp || row.message.timestamp });
    if (row.type === 'model_change') node.model = row.modelId;
    if (row.type === 'thinking_level_change') node.effort = row.thinkingLevel;
    if (row.type === 'session_info') node.title = row.name;
    nodes.set(row.id, node);
    leaf = node;
  }
  function finish() {
    const branch = [];
    for (let n = leaf; n; n = n.parent) branch.push(n);
    let model;
    for (const n of branch.reverse()) {
      if (typeof n.model === 'string') model = n.model;
      if (typeof n.effort === 'string') meta.effort = n.effort;
      if (typeof n.title === 'string') session.title = n.title;
      if (n.message) session.messages.push({ ...n.message, model: n.message.model || model });
    }
    return parseSessionMessages(session, meta);
  }
  return { push, finish };
}
