// `godmode acp`: lets an editor (Zed, JetBrains and other Agent Client Protocol
// clients) use G0DC0D3 as its agent. JSON-RPC, one message per line, on stdio.
import { randomUUID } from 'node:crypto';
import { promises as fs, readFileSync, realpathSync, statSync } from 'node:fs';
import path from 'node:path';
import { applyPatchText } from './broker.mjs';
import { activeHistory } from './conversation-controls.mjs';
import { execOutcome } from './cli-exec.mjs';
import { sanitizeMcpName } from './mcp-registry.mjs';
import { parseMcpUrl } from './mcp-session.mjs';
import { STRICT_DEFAULT_PRESET } from './permissions.mjs';
import { priceFor } from './spend.mjs';
import { APP_VERSION } from './version.mjs';
import { createImportedTask } from './workspaces.mjs';

const PROTOCOL_VERSION = 1;
const MAX_LINE = 48 * 1024 * 1024; // Images arrive as base64.
const MAX_PROMPT = 200_000;
const MAX_DIFF = 1024 * 1024;
const OUTPUT_TAIL = 20_000;
const EDITS = ['repo.write', 'repo.patch', 'repo.move'];
const MODES = [
  { id: 'ask', name: 'Ask first', description: 'Approve each edit and command' },
  { id: 'edit', name: 'Edit freely', description: 'Edits files without asking. Still asks before commands and deletions' },
  { id: 'plan', name: 'Plan', description: 'Reads and plans. Changes nothing' },
];
const KINDS = { 'repo.write': 'edit', 'repo.patch': 'edit', 'repo.delete': 'delete', 'repo.move': 'move', 'repo.copy': 'edit', 'repo.search': 'search', 'repo.glob': 'search', 'repo.symbols': 'search', 'memory.search': 'search', 'web.search': 'search', 'web.fetch': 'fetch', 'browser.open': 'fetch', 'process.run': 'execute', 'process.start': 'execute', 'git.commit': 'execute', 'repo.read': 'read', 'repo.list': 'read', 'git.diff': 'read', 'git.log': 'read', 'task.history': 'read' };
const VERBS = { 'repo.read': 'Read', 'repo.write': 'Write', 'repo.patch': 'Edit', 'repo.delete': 'Delete', 'repo.move': 'Move', 'repo.copy': 'Copy', 'repo.search': 'Search for', 'repo.glob': 'Find', 'repo.symbols': 'Look up', 'web.search': 'Search the web for', 'web.fetch': 'Open', 'browser.open': 'Open' };

const rpcError = (code, message) => Object.assign(new Error(message), { rpcCode: code });
const invalid = message => rpcError(-32602, message);
const rulesFor = mode => mode === 'edit'
  ? [...EDITS.map(tool => ({ tool, action: 'allow', reason: 'Edit freely was chosen in the editor' })), ...STRICT_DEFAULT_PRESET.filter(rule => !EDITS.includes(rule.tool))]
  : [...STRICT_DEFAULT_PRESET];
const target = args => String(args?.path || args?.command || args?.query || args?.pattern || args?.url || (args?.from ? `${args.from} to ${args.to}` : '') || args?.tool || '').replace(/\s+/g, ' ').slice(0, 200);
const titleOf = (name, args) => name === 'process.run' || name === 'process.start' ? target(args) || name : `${VERBS[name] || name} ${target(args)}`.trim();

/** Turn an editor's prompt into one message and its images. */
export function readPromptBlocks(blocks) {
  if (!Array.isArray(blocks) || !blocks.length) throw invalid('The prompt is empty.');
  const text = [], attachments = [];
  for (const block of blocks) {
    if (block?.type === 'text') text.push(String(block.text ?? ''));
    else if (block?.type === 'image') attachments.push({ mediaType: block.mimeType, dataUrl: `data:${String(block.mimeType).toLowerCase()};base64,${block.data}` });
    else if (block?.type === 'resource_link') text.push(`[${String(block.name || 'file').slice(0, 200)}](${String(block.uri || '').slice(0, 2000)})`);
    else if (block?.type === 'resource' && typeof block.resource?.text === 'string') {
      // A fence longer than any in the content, so a file cannot close it and pose as the owner.
      const fence = '`'.repeat(Math.max(3, ...[...block.resource.text.matchAll(/`+/g)].map(match => match[0].length + 1)));
      text.push(`Attached ${String(block.resource.uri || 'text').slice(0, 2000)}:\n${fence}\n${block.resource.text}\n${fence}`);
    } else throw invalid(`This agent cannot read "${String(block?.type).slice(0, 40)}" content.`);
  }
  const message = text.join('\n\n').trim() || (attachments.length ? 'See the attached image.' : '');
  if (!message) throw invalid('The prompt is empty.');
  if (message.length > MAX_PROMPT) throw invalid(`The prompt is too long. The limit is ${MAX_PROMPT.toLocaleString('en-US')} characters.`);
  return { message, attachments };
}

/** The editor's servers stay in memory for its session: they can hold tokens and are not the owner's settings. */
export function sessionMcpServers(list) {
  const servers = Object.create(null);
  for (const item of Array.isArray(list) ? list.slice(0, 20) : []) {
    const name = sanitizeMcpName(item?.name);
    const pairs = rows => (Array.isArray(rows) ? rows : []).slice(0, 60).filter(row => row && typeof row.name === 'string' && typeof row.value === 'string');
    const base = { name, enabled: true, source: 'editor', description: '', addedAt: '' };
    if (item.type === 'http') {
      const headers = pairs(item.headers);
      servers[name] = { ...base, command: '', args: [], url: parseMcpUrl(item.url).href, env: Object.fromEntries(headers.map((row, index) => [`EDITOR_HEADER_${index}`, row.value])), headers: Object.fromEntries(headers.map((row, index) => [row.name, `\${EDITOR_HEADER_${index}}`])) };
    } else if (!item.type || item.type === 'stdio') {
      if (typeof item.command !== 'string' || !path.isAbsolute(item.command)) throw invalid(`MCP server "${name}" needs an absolute command path.`);
      servers[name] = { ...base, command: item.command, args: (Array.isArray(item.args) ? item.args : []).map(String).slice(0, 40), env: Object.fromEntries(pairs(item.env).map(row => [row.name, row.value])) };
    } else throw invalid(`MCP server "${name}" uses "${item.type}", which is not supported.`);
  }
  return servers;
}

/**
 * @param {{ runtime: any, providers: Map<string, any>, dataDir: string, input: any, output: any, log?: (text: string) => void, policy?: any, allowScripted?: boolean }} options
 * @returns {Promise<void>} Settles when the editor disconnects.
 */
export async function serveAcp({ runtime, providers, dataDir, input, output, log = () => {}, policy = {}, allowScripted = false }) {
  const sessions = new Map(), waiting = new Map(), folders = new Map();
  let nextId = 1, initialized = false, closed = false;
  const usable = () => [...providers.values()].filter(provider => (allowScripted || provider.kind !== 'scripted') && provider.available !== false && !provider.closed && !provider.directChat);
  const write = message => { if (!closed) output.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n'); };
  const update = (session, value) => write({ method: 'session/update', params: { sessionId: session.id, update: value } });
  const say = (session, text) => update(session, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } });
  const ask = (method, params, session) => new Promise((resolve, reject) => {
    const id = `g0d-${nextId++}`;
    waiting.set(id, { resolve, reject, session });
    write({ id, method, params });
  });

  // Chats see the owner's saved MCP servers plus the ones their own editor session brought.
  const registry = runtime.broker.mcpRegistry, loadSaved = registry.load.bind(registry);
  registry.load = async (options = {}) => {
    const session = options.taskId && [...sessions.values()].find(item => item.taskId === options.taskId);
    return Object.assign(Object.create(null), await loadSaved(), session?.mcp);
  };
  registry.hasFor = taskId => [...sessions.values()].some(item => item.taskId === taskId && Object.keys(item.mcp).length > 0);

  const configOptions = session => [{
    id: 'model', name: 'Model', category: 'model', type: 'select', currentValue: session.providerId,
    options: usable().map(provider => ({ value: provider.id, name: provider.label || provider.model || provider.id })),
  }];
  const modes = session => ({ currentModeId: session.mode, availableModes: MODES });
  const describe = session => ({ modes: modes(session), configOptions: configOptions(session) });
  const requireSession = params => {
    const session = sessions.get(params?.sessionId);
    if (!session) throw rpcError(-32002, 'This session is not open.');
    return session;
  };
  async function openFolder(cwd) {
    if (typeof cwd !== 'string' || !path.isAbsolute(cwd)) throw invalid('cwd must be an absolute path.');
    const real = await fs.realpath(cwd).catch(() => '');
    if (!real || !(await fs.stat(real)).isDirectory()) throw invalid(`"${cwd}" is not a folder.`);
    return real;
  }
  function firstProvider() {
    const provider = usable()[0];
    if (!provider) throw rpcError(-32000, 'No model is connected. Add an API key such as OPENAI_API_KEY or VENICE_API_KEY to this agent\'s environment in your editor settings, then restart it.');
    return provider.id;
  }
  const stored = () => runtime.store.listTaskSummaries().filter(task => task.editorSession);

  const methods = {
    initialize() {
      initialized = true;
      return {
        protocolVersion: PROTOCOL_VERSION, // Older or newer clients decide whether they can continue.
        agentInfo: { name: 'g0dc0d3', title: 'G0DC0D3', version: APP_VERSION },
        agentCapabilities: { loadSession: true, promptCapabilities: { image: true, embeddedContext: true }, mcpCapabilities: { http: true }, sessionCapabilities: { list: {}, resume: {}, close: {} } },
        authMethods: [],
      };
    },
    authenticate: () => ({}),
    async 'session/new'(params) {
      const session = { id: randomUUID(), cwd: await openFolder(params.cwd), mode: 'ask', providerId: firstProvider(), mcp: sessionMcpServers(params.mcpServers), taskId: null, turn: null };
      sessions.set(session.id, session);
      return { sessionId: session.id, ...describe(session) };
    },
    async 'session/load'(params) {
      const session = await reopen(params);
      replay(session);
      return describe(session);
    },
    async 'session/resume'(params) { return describe(await reopen(params)); },
    async 'session/list'(params) {
      const cwd = params?.cwd ? await openFolder(params.cwd) : null;
      return { sessions: stored().filter(task => !cwd || task.workspace === cwd).slice(0, 200).map(task => ({ sessionId: task.editorSession.id, cwd: task.workspace, title: task.title || null, updatedAt: task.updatedAt || null })) };
    },
    async 'session/close'(params) {
      const session = requireSession(params);
      cancel(session);
      await session.turn;
      sessions.delete(session.id);
      if (session.taskId) await runtime.broker.mcpPool.closeTask(session.taskId);
      return {};
    },
    'session/set_mode'(params) {
      const session = requireSession(params);
      if (!MODES.some(mode => mode.id === params.modeId)) throw invalid('Unknown mode.');
      if (session.turn) throw rpcError(-32600, 'Wait for the current reply, then change the mode.');
      const previous = session.mode;
      session.mode = params.modeId;
      try { applyMode(session); } catch (cause) { session.mode = previous; throw cause; }
      return {};
    },
    'session/set_config_option'(params) {
      const session = requireSession(params);
      if (params.configId !== 'model' || !usable().some(provider => provider.id === params.value)) throw invalid('Unknown option.');
      if (session.turn) throw rpcError(-32600, 'Wait for the current reply, then change the model.');
      if (session.taskId) runtime.setProviders(session.taskId, [params.value]);
      session.providerId = params.value;
      return { configOptions: configOptions(session) };
    },
    async 'session/prompt'(params) {
      const session = requireSession(params);
      if (session.turn) throw rpcError(-32600, 'This session is already working on a prompt.');
      const { message, attachments } = readPromptBlocks(params.prompt);
      session.cancelled = false;
      // Chats in the same folder take turns, so two agents never edit it at once.
      const before = folders.get(session.cwd) || Promise.resolve();
      const work = before.then(() => session.cancelled ? 'cancelled' : turn(session, message, attachments));
      const settled = work.catch(() => {});
      folders.set(session.cwd, settled);
      void settled.then(() => { if (folders.get(session.cwd) === settled) folders.delete(session.cwd); });
      session.turn = work.catch(() => {});
      try { return { stopReason: await work }; } finally { session.turn = null; }
    },
  };

  async function reopen(params) {
    const cwd = await openFolder(params.cwd), task = stored().find(item => item.editorSession.id === params.sessionId);
    if (!task || task.workspace !== cwd) throw rpcError(-32002, 'This session was not found for this folder.');
    if (sessions.get(params.sessionId)?.turn) throw rpcError(-32600, 'This session is still working.');
    const saved = usable().some(provider => provider.id === task.providerId) ? task.providerId : firstProvider();
    const session = { id: params.sessionId, cwd, mode: MODES.some(mode => mode.id === task.editorSession.mode) ? task.editorSession.mode : 'ask', providerId: saved, mcp: sessionMcpServers(params.mcpServers), taskId: task.id, turn: null };
    if (saved !== task.providerId) runtime.setProviders(task.id, [saved]);
    sessions.set(session.id, session);
    return session;
  }

  function replay(session) {
    const task = runtime.getTask(session.taskId), sent = new Map((task.followups || []).map(item => [item.id, item.message]));
    const user = text => { if (text) update(session, { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: String(text) } }); };
    user(task.routing?.originalObjective || task.objective);
    for (const event of activeHistory(task, runtime.getEvents(session.taskId))) {
      if (event.type === 'user.message') user(event.data?.message);
      else if (event.type === 'user.messages.applied') (event.data?.ids || []).forEach(id => user(sent.get(id)));
      else if (event.type === 'model.response' && !event.data?.superseded && event.data?.response?.text) say(session, event.data.response.text);
      else if (event.type === 'tool.completed') {
        const name = event.data?.name || 'tool', args = event.data?.args || { path: event.data?.result?.path };
        update(session, { sessionUpdate: 'tool_call', toolCallId: randomUUID(), title: titleOf(name, args), kind: KINDS[name] || 'other', status: event.data?.result?.ok === false ? 'failed' : 'completed', ...location(session, args) });
      }
    }
  }

  function applyMode(session) {
    if (!session.taskId) return;
    runtime.setPlanMode(session.taskId, session.mode === 'plan');
    runtime.updatePermissions(session.taskId, rulesFor(session.mode));
    runtime.store.updateTask(session.taskId, current => { current.editorSession = { id: session.id, mode: session.mode }; return current; });
  }

  const inside = (session, name) => {
    if (typeof name !== 'string' || !name || name.startsWith('@') || name.startsWith('~')) return '';
    const full = path.resolve(session.cwd, name), rel = path.relative(session.cwd, full);
    return rel && !rel.startsWith('..') && !path.isAbsolute(rel) ? full : '';
  };
  const location = (session, args) => { const file = inside(session, args?.path || args?.to); return file ? { locations: [{ path: file }] } : {}; };
  /** null: no such file. undefined: not something to show as a diff. */
  function textOf(session, name) {
    const full = inside(session, name);
    if (!full) return undefined;
    try {
      const real = realpathSync(full);
      if (path.relative(session.cwd, real).startsWith('..') || !statSync(real).isFile() || statSync(real).size > MAX_DIFF) return undefined;
      const text = readFileSync(real, 'utf8');
      return text.includes('\0') ? undefined : text;
    } catch (cause) { return cause.code === 'ENOENT' ? null : undefined; }
  }
  const diff = (session, name, oldText, newText) => typeof newText === 'string' && oldText !== undefined && oldText !== newText ? { content: [{ type: 'diff', path: inside(session, name), oldText, newText }] } : {};
  function proposed(session, name, args) {
    const before = textOf(session, args?.path);
    if (name === 'repo.write') return diff(session, args.path, before, args.content);
    if (name === 'repo.patch' && typeof before === 'string') { try { return diff(session, args.path, before, applyPatchText(before, args)); } catch {} }
    return {};
  }

  function cancel(session) {
    session.cancelled = true;
    for (const [id, item] of waiting) if (item.session === session) { waiting.delete(id); item.resolve({ outcome: { outcome: 'cancelled' } }); }
    if (session.working) runtime.pause(session.taskId);
  }

  async function turn(session, message, attachments) {
    let task = session.taskId ? runtime.getTask(session.taskId) : null;
    if (!task) {
      task = await createImportedTask(runtime, dataDir, {
        title: message.split('\n', 1)[0].slice(0, 80), objective: message, sourcePath: session.cwd, providerIds: [session.providerId], allowScripted,
        // Opening the folder in the editor and choosing this agent is the confirmation. In "Ask first", every edit still needs a yes.
        workspaceMode: 'live_rw', liveEditConfirmed: true, editorSession: { id: session.id, mode: session.mode }, planMode: session.mode === 'plan', permissionRules: rulesFor(session.mode),
        execution: { enabled: true, network: false, timeoutMs: 120000 }, policy: { maxCalls: 200, ...policy }, ...(attachments.length ? { attachments } : {}),
      });
      session.taskId = task.id;
    } else if (task.pendingQuestion?.questions?.length === 1 && !attachments.length) {
      await runtime.answerQuestion(task.id, { questionId: task.pendingQuestion.id, answers: [{ id: task.pendingQuestion.questions[0].id, other: message.slice(0, 1000) }] });
    } else {
      if (task.pendingQuestion) await runtime.answerQuestion(task.id, { questionId: task.pendingQuestion.id, skipped: true, resume: false });
      await runtime.submitMessage(task.id, message, undefined, 'steer', attachments.length ? attachments : undefined);
      if (runtime.getTask(task.id).status !== 'queued') runtime.resume(task.id);
    }
    const id = task.id, since = runtime.getTask(id).eventSeq || 0, calls = new Map();
    let streamed = false;
    const open = (callId, name, args, status, extra = {}) => {
      const known = calls.get(callId);
      const call = known || { id: randomUUID(), name, before: undefined, output: '', shown: 0 };
      calls.set(callId, call);
      const shape = { toolCallId: call.id, title: titleOf(name, args), kind: KINDS[name] || 'other', status, ...location(session, args), ...extra };
      update(session, known ? { sessionUpdate: 'tool_call_update', ...shape } : { sessionUpdate: 'tool_call', ...shape });
      return call;
    };
    const output = call => ({ content: [{ type: 'content', content: { type: 'text', text: call.output } }] });
    const stop = runtime.subscribeStream(id, delta => {
      if (delta.type === 'text' && delta.text) { streamed = true; say(session, delta.text); }
      else if (delta.type === 'thinking' && delta.text) update(session, { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: delta.text } });
      else if (delta.type === 'tool.start') {
        const call = open(delta.callId, delta.name, delta.args, 'in_progress');
        if (delta.name === 'repo.write' || delta.name === 'repo.patch') { call.file = delta.args?.path; call.before = textOf(session, call.file); }
      } else if (delta.type === 'command.chunk') {
        const call = calls.get(delta.callId);
        if (!call) return;
        call.output = (call.output + delta.text).slice(-OUTPUT_TAIL);
        if (Date.now() - call.shown > 400) { call.shown = Date.now(); update(session, { sessionUpdate: 'tool_call_update', toolCallId: call.id, ...output(call) }); }
      } else if (delta.type === 'tool.completed') {
        const call = calls.get(delta.callId);
        if (!call) return;
        calls.delete(delta.callId);
        const changed = delta.ok && call.file ? diff(session, call.file, call.before, textOf(session, call.file)) : {};
        update(session, { sessionUpdate: 'tool_call_update', toolCallId: call.id, status: delta.ok ? 'completed' : 'failed', ...(call.output ? output(call) : changed) });
        if (delta.name === 'task.todo') sendPlan(session, id);
      }
    });
    session.working = true;
    try {
      // Cancelled while it was being set up: put it to rest so it does not hold the folder.
      if (session.cancelled) { runtime.pause(id); return 'cancelled'; }
      task = await runtime.run(id);
      while (task.pendingApproval && !session.cancelled) {
        const approval = task.pendingApproval, args = approval.args || {};
        const call = open(approval.callId || approval.id, approval.tool, args, 'pending', proposed(session, approval.tool, args));
        const helper = approval.kind === 'helper_access';
        const connection = approval.kind === 'project_connection', wider = !approval.kind && approval.suggestedPattern?.label;
        const reply = await ask('session/request_permission', {
          sessionId: session.id,
          toolCall: { toolCallId: call.id, title: helper ? approval.reason : titleOf(approval.tool, args), kind: KINDS[approval.tool] || 'other', status: 'pending', ...location(session, args), ...proposed(session, approval.tool, args) },
          options: [
            { optionId: 'once', name: helper ? 'Allow for this chat' : approval.kind === 'folder_grant' ? 'Allow this folder' : 'Allow', kind: 'allow_once' },
            ...(connection || approval.kind ? [] : [{ optionId: 'always', name: wider ? `Always allow ${approval.suggestedPattern.label}` : 'Always allow this exact request', kind: 'allow_always' }]),
            { optionId: 'deny', name: 'Reject', kind: 'reject_once' },
          ],
        }, session).catch(() => ({ outcome: { outcome: 'cancelled' } }));
        // Anything but a clear yes is a no.
        const choice = reply?.outcome?.outcome === 'selected' ? reply.outcome.optionId : 'cancelled';
        const decision = choice === 'once' ? (connection ? 'allow_connection' : 'once') : choice === 'always' && !approval.kind ? (wider ? 'always_pattern' : 'always') : 'deny';
        if (decision === 'deny') calls.delete(approval.callId || approval.id);
        runtime.resolveApproval(id, { decision, approvalId: approval.id, argsHash: approval.argsHash, resume: false });
        if (decision === 'deny') { update(session, { sessionUpdate: 'tool_call_update', toolCallId: call.id, status: 'failed' }); }
        if (choice === 'cancelled' || session.cancelled) { session.cancelled = true; break; }
        runtime.resume(id);
        task = await runtime.run(id);
      }
      if (session.cancelled) return 'cancelled';
      if (!streamed) {
        const text = runtime.getEvents(id, since).filter(event => event.type === 'model.response' && !event.data?.superseded && event.data?.response?.text).at(-1)?.data.response.text;
        if (text) say(session, text);
      }
      sendUsage(session, id);
      const { outcome } = execOutcome(task);
      if (outcome === 'finished') return 'end_turn';
      if (task.pendingQuestion) {
        say(session, `\n\n${task.pendingQuestion.questions.map(item => `**${item.question}**\n${(item.options || []).map(option => `- ${option}`).join('\n')}`).join('\n\n')}`);
        return 'end_turn';
      }
      const reason = task.blocker?.message || `The run ended as ${task.status}.`;
      if (outcome === 'budget_reached') { say(session, `\n\n${reason}`); return 'max_turn_requests'; }
      if (outcome === 'needs_input') { say(session, `\n\n${reason}`); return 'end_turn'; }
      throw rpcError(-32603, reason);
    } finally {
      session.working = false;
      stop();
      for (const call of calls.values()) update(session, { sessionUpdate: 'tool_call_update', toolCallId: call.id, status: 'failed' });
    }
  }
  function sendPlan(session, id) {
    const status = { completed: 'completed', done: 'completed', in_progress: 'in_progress' };
    const entries = (runtime.getTask(id).todos || []).map(item => ({ content: String(item.content || item.text || item.title || ''), priority: 'medium', status: status[item.status] || 'pending' })).filter(entry => entry.content);
    if (entries.length) update(session, { sessionUpdate: 'plan', entries });
  }
  function sendUsage(session, id) {
    const task = runtime.getTask(id), provider = providers.get(task.providerId);
    const usage = runtime.getRecentEvents(id, 60).findLast(event => event.type === 'model.response' && event.data?.response?.usage)?.data.response.usage;
    const used = Number(usage?.prompt_tokens ?? usage?.input_tokens), size = Number(provider?.contextWindow || provider?.modelMetadata?.contextWindow || 0);
    if (!Number.isInteger(used) || used < 0 || !Number.isInteger(size) || size <= 0) return;
    const priced = provider && priceFor(provider, runtime.modelCatalog) && !task.spend?.unknownCalls;
    update(session, { sessionUpdate: 'usage_update', used, size, ...(priced ? { cost: { amount: task.spend?.usd || 0, currency: 'USD' } } : {}) });
  }

  async function receive(line) {
    let message;
    try { message = JSON.parse(line); } catch { write({ id: null, error: { code: -32700, message: 'Invalid JSON.' } }); return; }
    if (!message || typeof message !== 'object' || Array.isArray(message)) { write({ id: null, error: { code: -32600, message: 'Send one JSON-RPC message per line.' } }); return; }
    if (typeof message.method !== 'string') {
      const item = waiting.get(message.id);
      waiting.delete(message.id);
      if (message.error) item?.reject(new Error(String(message.error.message || 'The editor refused.'))); else item?.resolve(message.result);
      return;
    }
    const params = message.params && typeof message.params === 'object' ? message.params : {};
    if (message.id === undefined) {
      if (message.method === 'session/cancel' && sessions.has(params.sessionId)) cancel(sessions.get(params.sessionId));
      return;
    }
    try {
      if (!Object.hasOwn(methods, message.method)) throw rpcError(-32601, `"${message.method.slice(0, 80)}" is not supported.`);
      if (!initialized && message.method !== 'initialize') throw rpcError(-32600, 'Send "initialize" first.');
      write({ id: message.id, result: await methods[message.method](params) });
    } catch (cause) {
      if (!cause.rpcCode) log(cause.stack || String(cause));
      write({ id: message.id, error: { code: cause.rpcCode || -32603, message: cause.message } });
    }
  }

  let buffer = [], size = 0;
  input.setEncoding('utf8');
  try {
    for await (const chunk of input) {
      let rest = chunk;
      for (let end; (end = rest.indexOf('\n')) >= 0; rest = rest.slice(end + 1)) {
        const line = [...buffer, rest.slice(0, end)].join('').trim();
        buffer = []; size = 0;
        if (line) void receive(line);
      }
      if (rest) { buffer.push(rest); size += rest.length; }
      if (size > MAX_LINE) throw new Error('A message from the editor was too large.');
    }
  } finally {
    // The editor is gone: stop work nobody can see or approve.
    closed = true;
    for (const session of sessions.values()) cancel(session);
    await Promise.all([...sessions.values()].map(session => session.turn));
  }
}
