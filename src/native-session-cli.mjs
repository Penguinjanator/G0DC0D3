// Explicit, owner-started native chats. These never replace planner providers.
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { createInterface } from 'node:readline';
import path from 'node:path';
import { cliEnvironments } from './providers-http.mjs';
import { claudeSubscriptionEnvironment, antigravitySubscriptionEnvironment, cliEnvironment } from './providers-cli.mjs';
import { killProcessTree, pathsEqual, resolveSpawnTarget } from './win-native.mjs';

export const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;
export const nativeApps = new Map([['codex', 'Codex'], ['claude', 'Claude Code'], ['antigravity-cli', 'Antigravity']]);
export function nativeAvailable(provider) {
  return nativeApps.has(provider?.kind) && cliEnvironments.has(provider) && !provider.closed &&
    provider.available !== false && path.isAbsolute(provider.binary || '');
}

function invocation(provider, session, tools) {
  const environment = cliEnvironments.get(provider);
  const model = provider.model ? ['--model', provider.model] : [];
  if (provider.kind === 'codex') {
    const args = ['app-server', '--listen', 'stdio://', '-c', 'analytics.enabled=false', '-c', 'web_search="disabled"'];
    for (const name of ['hooks', 'apps', 'plugins', 'multi_agent', 'memories', 'computer_use', 'browser_use', 'goals', 'image_generation',
      ...(!tools ? ['shell_tool', 'unified_exec'] : [])]) args.push('--disable', name);
    return { env: cliEnvironment(environment), args };
  }
  if (provider.kind === 'claude') {
    const resume = session.nativeId ? ['--resume', session.nativeId] : ['--session-id', randomUUID()];
    return { env: claudeSubscriptionEnvironment(environment), args: [
      '--print', '--verbose', '--output-format', 'stream-json', '--permission-mode', 'dontAsk',
      '--tools', tools ? 'Read,Glob,Grep' : '', '--disable-slash-commands', '--no-chrome',
      '--setting-sources', '', '--settings', '{"disableAllHooks":true,"enabledPlugins":{}}',
      '--strict-mcp-config', '--mcp-config', '{"mcpServers":{}}', ...resume, ...model,
    ] };
  }
  return { env: antigravitySubscriptionEnvironment(environment), args: [
    '--sandbox', '--mode', 'plan', '--disable-slash-commands', '--input-format', 'stream-json', '--output-format', 'stream-json',
    ...(session.nativeId ? ['--conversation', session.nativeId] : []), ...model,
  ] };
}

function checkId(session, id, onLinked) {
  if (typeof id !== 'string' || !uuid.test(id) || (session.nativeId && session.nativeId !== id))
    throw new Error('The app returned a different or unsupported session ID.');
  if (!session.nativeId) {
    session.nativeId = id;
    onLinked?.();
  }
}

const toolNames = { commandExecution: 'Command', fileChange: 'File change', mcpToolCall: 'MCP tool',
  webSearch: 'Web search', dynamicToolCall: 'Tool', collabAgentToolCall: 'Delegate' };

async function codex(lines, send, context) {
  const { control = {} } = context;
  try {
    await codexLoop(lines, send, context, control);
  } finally {
    control.steer = null;
    control.finish?.(false);
  }
}

async function codexLoop(lines, send, { provider, session, cwd, prompt, event, sync, onLinked }, control) {
  const rpc = (id, method, params) => send({ id, method, params });
  rpc(1, 'initialize', { clientInfo: { name: 'godmode', title: 'Godmode', version: '1.0.0' } });
  let turnId, steerId = 10;
  // Only acknowledge instructions accepted for this exact native turn. A late
  // response must never become a follow-up in a different turn.
  function steer(text) {
    if (!turnId || control.finish) throw new Error('Wait for the current steering request.');
    return new Promise(resolve => {
      const timer = setTimeout(() => control.finish?.(false), 8000);
      control.finish = accepted => {
        clearTimeout(timer);
        control.finish = null;
        if (accepted) event('user', text, turnId);
        resolve(accepted);
      };
      rpc(++steerId, 'turn/steer', { threadId: session.nativeId, expectedTurnId: turnId, input: [{ type: 'text', text }] });
    });
  }
  for await (const line of lines) {
    const msg = JSON.parse(line);
    const { method, params: p, id, result } = msg;
    if (method && id != null) {
      // No interactive approval or tool calls are granted by this bridge.
      send({ id, error: { code: -32601, message: 'Interactive requests unavailable' } });
      continue;
    }
    if (typeof id === 'number' && id > 10) {
      if (id === steerId) control.finish?.(!msg.error && result?.turnId === turnId);
      continue;
    }
    if (msg.error) throw new Error('Codex rejected this request. Check the selected project, model and CLI sign-in.');
    if (id === 1) {
      send({ method: 'initialized' });
      if (sync) rpc(4, 'thread/read', { threadId: session.nativeId, includeTurns: false });
      else rpc(2, session.nativeId ? 'thread/resume' : 'thread/start', {
        ...(session.nativeId ? { threadId: session.nativeId } : { ephemeral: false }),
        cwd, approvalPolicy: 'never', sandbox: 'read-only', config: { web_search: 'disabled', mcp_servers: {} },
        ...(provider.model ? { model: provider.model } : {}),
      });
    } else if (id === 2 || id === 4) {
      const thread = result?.thread;
      if (!thread?.cwd || !pathsEqual(thread.cwd, cwd)) throw new Error('This Codex chat belongs to a different project.');
      checkId(session, thread.id, onLinked);
      if (id === 4) {
        // Verify scope before asking the app for any message bodies.
        rpc(2, 'thread/read', { threadId: session.nativeId, includeTurns: true });
        continue;
      }
      if (sync) {
        if (!Array.isArray(thread.turns)) throw new Error('This Codex version did not return thread history.');
        const previous = session.messages;
        session.messages = [];
        for (const turn of thread.turns.slice(-30)) {
          const items = turn.items || [];
          // Some app-server builds persist text but omit live command items.
          const liveTools = turn.id && !items.some(item => Object.hasOwn(toolNames, item.type))
            ? previous.filter(m => m.role === 'tool' && m.turnId === turn.id) : [];
          for (const item of items) {
            if (item.type === 'userMessage') event('user', item.content?.filter(c => c.type === 'text').map(c => c.text).join('\n'));
            if (item.type === 'agentMessage') {
              for (const tool of liveTools.splice(0)) event('tool', tool.text, turn.id);
              event('assistant', item.text);
            }
            if (Object.hasOwn(toolNames, item.type)) event('tool', toolNames[item.type], turn.id);
          }
          for (const tool of liveTools) event('tool', tool.text, turn.id);
        }
        return;
      }
      if (result.sandbox?.type !== 'readOnly' || result.approvalPolicy !== 'never') throw new Error('Codex did not confirm read-only mode.');
      rpc(3, 'turn/start', { threadId: thread.id, cwd, input: [{ type: 'text', text: prompt }],
        approvalPolicy: 'never', sandboxPolicy: { type: 'readOnly', networkAccess: false } });
    } else if (id === 3) {
      turnId = result?.turn?.id;
      if (turnId) control.steer = steer;
    } else if (session.nativeId && p?.threadId === session.nativeId) {
      if (method === 'turn/started') turnId ||= p.turn?.id;
      if (!turnId || (p.turnId || p.turn?.id) !== turnId) continue;
      if (method === 'item/started' && Object.hasOwn(toolNames, p.item?.type)) event('tool', toolNames[p.item.type], turnId);
      if (method === 'item/completed' && p.item?.type === 'agentMessage') event('assistant', p.item.text);
      if (method === 'turn/completed') {
        if (p.turn?.status !== 'completed' && /model/i.test(p.turn?.error?.message || '') &&
            /unsupported|not supported|invalid model|model not found/i.test(p.turn.error.message))
          throw new Error('Codex rejected the model. Update the connected CLI or choose a supported model in Settings.');
        if (p.turn?.status !== 'completed') throw new Error('Codex did not complete the turn. Check the thread in Codex.');
        return;
      }
    }
  }
  throw new Error('Codex disconnected before completing the turn.');
}

async function readOutput(lines, context) {
  const { session, provider, event } = context;
  if (provider.kind === 'antigravity-cli') {
    const seen = new Set();
    for await (const line of lines) {
      const msg = JSON.parse(line);
      const step = msg.step_update;
      const id = msg.conversation_id || step?.conversation_id || msg.result?.conversation_id;
      if (id) checkId(session, id, context.onLinked);
      if (msg.event === 'init' && msg.init?.permission_mode === 'always-proceed')
        throw new Error('Antigravity requires review mode for this connection.');
      if (step?.step_type === 'tool' && step.tool_name && !seen.has(step.step_index)) {
        seen.add(step.step_index);
        event('tool', step.tool_name);
      }
      if (msg.event === 'result') {
        if (msg.result?.status !== 'SUCCESS' || !session.nativeId || !msg.result.response)
          throw new Error('Antigravity could not complete this request.');
        event('assistant', msg.result.response);
        return;
      }
    }
    throw new Error('Antigravity disconnected before confirming the turn.');
  }
  let answered = false;
  for await (const line of lines) {
    const msg = JSON.parse(line);
    if (msg.session_id) checkId(session, msg.session_id, context.onLinked);
    if (msg.type === 'rate_limit_event') context.onRateLimit?.(msg.rate_limit_info);
    if (msg.type === 'assistant') {
      for (const block of msg.message?.content || []) {
        if (block.type === 'tool_use') event('tool', block.name);
        if (block.type === 'text') { event('assistant', block.text); answered = true; }
      }
    }
    if (msg.type === 'result') {
      if (msg.is_error || msg.subtype !== 'success' || !session.nativeId) throw new Error('Claude Code did not complete this chat.');
      if (!answered) event('assistant', msg.result);
      return;
    }
  }
  throw new Error('Claude Code disconnected before confirming the turn.');
}

export async function runNativeTurn(context) {
  const { provider, session, prompt, tools } = context;
  return runNativeProcess(context, invocation(provider, session, tools), async (lines, stdin) => {
    if (provider.kind === 'codex') return codex(lines, msg => stdin.write(JSON.stringify(msg) + '\n'), context);
    stdin.end(provider.kind === 'antigravity-cli'
      ? JSON.stringify({ event: 'user', message: { content: prompt } }) + '\n' : prompt);
    await readOutput(lines, context);
  });
}

export async function runNativeProcess({ signal, cwd, provider }, { args, env }, handle) {
  signal.throwIfAborted();
  if (!nativeAvailable(provider)) throw new Error('Reconnect the CLI in Settings.');
  const target = resolveSpawnTarget(provider.binary, args, { env });
  const child = spawn(target.command, target.args, {
    cwd, env, stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true, detached: process.platform !== 'win32',
  });
  const exited = new Promise(resolve => child.once('close', resolve));
  const terminate = () => {
    if (child.pid && child.exitCode == null && !child.signalCode) killProcessTree(child.pid);
  };
  const record = { terminate, exited };
  provider.children.add(record);
  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
  let bytes = 0;
  child.stdout.on('data', chunk => { if ((bytes += chunk.length) > 8 * 1024 * 1024) terminate(); });
  child.on('error', () => lines.close());
  child.stdin.on('error', () => lines.close());
  signal.addEventListener('abort', terminate, { once: true });
  try {
    const result = await handle(lines, child.stdin);
    signal.throwIfAborted();
    return result;
  } catch (error) {
    if (bytes > 8 * 1024 * 1024) throw new Error('The app response exceeded the session limit.');
    if (error instanceof SyntaxError || error instanceof TypeError) throw new Error('The CLI returned an unsupported response. Check its version.');
    throw error;
  } finally {
    child.stdin.end();
    const timer = setTimeout(terminate, 800);
    await exited;
    clearTimeout(timer);
    signal.removeEventListener('abort', terminate);
    provider.children.delete(record);
  }
}
