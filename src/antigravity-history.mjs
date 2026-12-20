// Opt-in replay through an already connected Antigravity CLI. The regular
// workspace scan stays file-only, including when the CLI is available.
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { checkProviderPrivacyAllowed } from './privacy.mjs';
import { antigravityTranscript } from './chat-import.mjs';

function providerFor(runtime) {
  const provider = runtime?.providers.get('antigravity-cli');
  const settings = runtime?.getPrivacy().settings;
  if (provider?.kind !== 'antigravity-cli' || !provider.historyClient || provider.closed ||
      provider.available === false || !provider.acpEnabled || settings.ephemeralSession ||
      !checkProviderPrivacyAllowed(provider, settings).allowed) return null;
  return provider;
}

export const canReplay = runtime => !!providerFor(runtime);
const problem = (message, status = 400) => Object.assign(Error(message), { status, code: 'WORKSPACE_IMPORT' });

export async function openHistory(runtime) {
  const provider = providerFor(runtime);
  const signal = runtime?._privacyController.signal;
  const check = () => {
    if (!provider || runtime.closed || signal.aborted || provider !== providerFor(runtime))
      throw problem('Antigravity CLI history requires an active, permitted connection.', 403);
  };
  check();
  const cwd = await mkdtemp(path.join(tmpdir(), 'g0d-history-'));
  let client;
  const close = async () => {
    await client?.close().catch(() => {});
    await rm(cwd, { recursive: true, force: true }).catch(() => {});
  };
  const sessions = new Map();
  try {
    check();
    client = provider.historyClient(cwd);
    const init = await client.start(signal);
    if (!init.agentCapabilities?.loadSession) throw Error();
    const cursors = new Set();
    const listing = AbortSignal.any([signal, AbortSignal.timeout(60000)]);
    let cursor;
    do {
      check();
      const page = await client.request('session/list', cursor ? { cursor } : {}, 15000, listing);
      if (!Array.isArray(page.sessions)) throw Error();
      for (const { sessionId, title, updatedAt, cwd: folder } of page.sessions) {
        if (typeof sessionId !== 'string' || !/^[\w.-]{1,180}$/.test(sessionId)) continue;
        sessions.set(sessionId, {
          sourceId: sessionId, title: typeof title === 'string' ? title.slice(0, 200) : '',
          updatedAt: typeof updatedAt === 'string' ? updatedAt : null,
          cwd: typeof folder === 'string' && path.isAbsolute(folder) ? folder : null,
        });
      }
      cursor = page.nextCursor;
      if (cursor && (typeof cursor !== 'string' || cursors.has(cursor))) throw Error();
      cursors.add(cursor);
    } while (cursor);
    check();
  } catch {
    await close();
    check();
    throw problem('Could not list CLI conversations. Check your Antigravity CLI connection or review local files only.');
  }

  async function load({ sourceId, title, updatedAt, cwd: sourceCwd, app }) {
    check();
    if (!app && !sessions.has(sourceId)) throw Error('Unknown session');
    const parser = antigravityTranscript({ archive: true, sourceId, sourceCwd, title, mtimeIso: updatedAt });
    let type, messageId, size = 0, chunks = [];
    function flush() {
      if (chunks.length) parser.push(JSON.stringify({ type, content: chunks.join('') }));
      chunks = [];
    }
    client.sessionListeners.set(sourceId, update => {
      const kind = update.sessionUpdate === 'user_message_chunk' ? 'USER_INPUT'
        : update.sessionUpdate === 'agent_message_chunk' ? 'PLANNER_RESPONSE' : null;
      const content = update.content;
      if (!kind || content?.type !== 'text' || typeof content.text !== 'string') return;
      size += Buffer.byteLength(content.text);
      if (size > 256 * 1024 * 1024) return;
      if (kind !== type || update.messageId !== messageId) flush();
      type = kind;
      messageId = update.messageId;
      chunks.push(content.text);
    });
    try {
      // Never use a project folder from a transcript as the process directory.
      await client.request('session/load', { sessionId: sourceId, cwd, mcpServers: [] }, 45000, signal);
      check();
      if (size > 256 * 1024 * 1024) throw Error('History too large');
      flush();
      const chat = parser.finish();
      if (!chat) throw Object.assign(Error('No readable messages'), { code: 'EMPTY_REPLAY' });
      return chat;
    } finally {
      client.sessionListeners.delete(sourceId);
    }
  }
  return { sessions, check, load, close };
}
