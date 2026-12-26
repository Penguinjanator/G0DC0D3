// @ts-check
import { StringDecoder } from 'node:string_decoder';
import { APP_VERSION } from './version.mjs';

// One MCP conversation: JSON-RPC over a transport that only sends and closes.
// Transports: a sandboxed child process (stdio) or a remote Streamable HTTP
// endpoint. This file has no policy; callers decide what may be opened.

export const MCP_PROTOCOL_VERSION = '2025-06-18';
const MAX_MESSAGE_CHARS = 6 * 1024 * 1024; // Room for one base64 screenshot.
const MAX_TOOLS = 200, MAX_PAGES = 10;
export const MCP_TEXT_LIMIT = 24000;
const MAX_IMAGE_BYTES = 2 * 1024 * 1024;

/** @param {string} code @param {string} message @param {Record<string, any>} [extra] */
export const mcpError = (code, message, extra = {}) => Object.assign(new Error(message), { code, ...extra });

/**
 * @typedef {{ send(message: any): void | Promise<void>, close(): Promise<void> }} McpTransport
 */
export class McpSession {
  /** @param {string} name */
  constructor(name) {
    this.name = name;
    this.nextId = 1;
    /** @type {Map<number, { resolve: (value: any) => void, reject: (reason: any) => void }>} */
    this.pending = new Map();
    /** @type {McpTransport | null} */
    this.transport = null;
    /** @type {any} */
    this.serverInfo = null;
    /** @type {any} */
    this.capabilities = {};
    this.closed = false;
    /** @type {any[] | null} */
    this.tools = null;
    this.lastUsedAt = Date.now();
  }

  /** @param {any} message One decoded message from the server. */
  receive(message) {
    if (Array.isArray(message)) { for (const item of message) this.receive(item); return; }
    if (!message || typeof message !== 'object') return;
    if (message.method && message.id !== undefined) {
      // We advertise no client capabilities. Answer so a server never hangs.
      const reply = message.method === 'ping' ? { result: {} } : { error: { code: -32601, message: 'Method not supported by this client.' } };
      Promise.resolve(this.transport?.send({ jsonrpc: '2.0', id: message.id, ...reply })).catch(() => {});
      return;
    }
    if (message.method === 'notifications/tools/list_changed') { this.tools = null; return; }
    const waiter = this.pending.get(message.id);
    if (!waiter) return;
    this.pending.delete(message.id);
    if (message.error) waiter.reject(mcpError('MCP_REMOTE_ERROR', String(message.error.message || 'MCP server returned an error.').slice(0, 1000), { rpcCode: message.error.code }));
    else waiter.resolve(message.result ?? {});
  }

  /** @param {any} cause The transport ended; every waiter learns why. */
  fail(cause) {
    this.closed = true;
    for (const waiter of this.pending.values()) waiter.reject(cause);
    this.pending.clear();
  }

  /**
   * @param {string} method @param {any} params
   * @param {{ timeoutMs?: number, signal?: AbortSignal | null }} [options]
   */
  request(method, params, { timeoutMs = 15000, signal = null } = {}) {
    if (this.closed || !this.transport) return Promise.reject(mcpError('MCP_EXITED', 'The MCP server connection is closed.'));
    const id = this.nextId++;
    this.lastUsedAt = Date.now();
    return new Promise((resolve, reject) => {
      const settle = (/** @type {(value: any) => void} */ done) => (/** @type {any} */ value) => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        this.pending.delete(id);
        this.lastUsedAt = Date.now();
        done(value);
      };
      const onResolve = settle(resolve), onReject = settle(reject);
      const giveUp = (/** @type {any} */ cause) => {
        if (!this.pending.has(id)) return;
        Promise.resolve(this.transport?.send({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: id, reason: cause.message } })).catch(() => {});
        onReject(cause);
      };
      const timer = setTimeout(() => giveUp(mcpError('MCP_TIMEOUT', `MCP ${method} timed out after ${timeoutMs}ms.`)), timeoutMs);
      const onAbort = () => giveUp(mcpError('MCP_CANCELLED', 'MCP request cancelled.'));
      this.pending.set(id, { resolve: onResolve, reject: onReject });
      if (signal?.aborted) return onAbort();
      signal?.addEventListener('abort', onAbort, { once: true });
      Promise.resolve().then(() => this.transport?.send({ jsonrpc: '2.0', id, method, params })).catch(cause => { if (this.pending.has(id)) onReject(cause); });
    });
  }

  /** @param {{ timeoutMs?: number, signal?: AbortSignal | null }} [options] */
  async initialize(options) {
    const result = await this.request('initialize', {
      protocolVersion: MCP_PROTOCOL_VERSION, capabilities: {}, clientInfo: { name: 'G0DM0D3', version: APP_VERSION },
    }, options);
    this.serverInfo = result.serverInfo || { name: this.name };
    this.capabilities = result.capabilities && typeof result.capabilities === 'object' ? result.capabilities : {};
    this.protocolVersion = typeof result.protocolVersion === 'string' ? result.protocolVersion : MCP_PROTOCOL_VERSION;
    await this.transport?.send({ jsonrpc: '2.0', method: 'notifications/initialized', params: {} });
  }

  /**
   * Follow cursors so tools past the first page are not silently missing.
   * @param {string} method @param {string} key @param {any} [options]
   */
  async listAll(method, key, options) {
    const items = [], seen = new Set();
    let cursor;
    for (let page = 0; page < MAX_PAGES && items.length < MAX_TOOLS; page++) {
      const result = await this.request(method, cursor ? { cursor } : {}, options);
      if (Array.isArray(result[key])) items.push(...result[key]);
      cursor = typeof result.nextCursor === 'string' ? result.nextCursor : '';
      if (!cursor || seen.has(cursor)) break;
      seen.add(cursor);
    }
    return items.slice(0, MAX_TOOLS);
  }
  /** @param {any} [options] */
  async listTools(options) {
    this.tools ??= (await this.listAll('tools/list', 'tools', options)).filter(tool => tool && typeof tool.name === 'string' && tool.name.trim());
    return this.tools;
  }

  /**
   * Tools, plus the two read operations servers may offer under fixed names.
   * @param {string} name @param {any} args @param {any} [options]
   */
  async call(name, args, options) {
    if (name === 'resources/read' && this.capabilities.resources) {
      const result = await this.request('resources/read', { uri: String(args?.uri || '') }, options);
      return formatMcpResult({ content: (Array.isArray(result.contents) ? result.contents : []).map((/** @type {any} */ resource) => ({ type: 'resource', resource })) });
    }
    if (name === 'prompts/get' && this.capabilities.prompts) {
      const result = await this.request('prompts/get', { name: String(args?.name || ''), arguments: args?.arguments || {} }, options);
      return formatMcpResult({ content: (Array.isArray(result.messages) ? result.messages : []).map((/** @type {any} */ message) => message?.content).flat() });
    }
    return formatMcpResult(await this.request('tools/call', { name, arguments: args && typeof args === 'object' ? args : {} }, options));
  }

  async close() {
    if (!this.closed) this.fail(mcpError('MCP_EXITED', 'The MCP server connection was closed.'));
    await this.transport?.close();
  }
}

/**
 * Text for the model, images for its visual input. Binary data is never pasted into text.
 * @param {any} result
 */
export function formatMcpResult(result) {
  const parts = [], images = [];
  const binary = (/** @type {string} */ kind, /** @type {any} */ data, /** @type {any} */ mime) => {
    const type = String(mime || 'application/octet-stream').slice(0, 80);
    const bytes = Buffer.byteLength(String(data || ''), 'base64');
    const attach = /^image\/(?:png|jpeg|gif|webp)$/.test(type) && bytes > 0 && bytes <= MAX_IMAGE_BYTES && /^[A-Za-z0-9+/\s]+={0,2}\s*$/.test(String(data)) && images.length < 2;
    if (attach) images.push({ dataUrl: `data:${type};base64,${String(data).replace(/\s/g, '')}`, mediaType: type });
    parts.push(`[${kind}: ${type}, ${bytes} bytes${attach ? '' : ', not shown'}]`);
  };
  for (const item of Array.isArray(result?.content) ? result.content : []) {
    if (typeof item?.text === 'string') parts.push(item.text);
    else if (item?.type === 'image' || item?.type === 'audio') binary(item.type, item.data, item.mimeType);
    else if (item?.type === 'resource' && item.resource) {
      const { uri = '', text, blob, mimeType } = item.resource;
      if (typeof text === 'string') parts.push(`${uri ? `[${String(uri).slice(0, 500)}]\n` : ''}${text}`);
      else binary(`resource ${String(uri).slice(0, 500)}`, blob, mimeType);
    } else if (item?.type === 'resource_link') parts.push(`[resource link: ${String(item.name || '').slice(0, 200)} ${String(item.uri || '').slice(0, 500)}]`);
    else if (item !== undefined && item !== null) parts.push(JSON.stringify(item));
  }
  if (!parts.length) {
    if (result?.structuredContent !== undefined) parts.push(JSON.stringify(result.structuredContent));
    else if (!Array.isArray(result?.content)) parts.push(typeof result === 'string' ? result : JSON.stringify(result ?? {}));
  }
  const text = parts.join('\n');
  return { ok: true, content: text.slice(0, MCP_TEXT_LIMIT), isError: Boolean(result?.isError), truncated: text.length > MCP_TEXT_LIMIT, ...(images.length ? { images } : {}) };
}

/**
 * Newline-delimited JSON over a child's stdio.
 * @param {McpSession} session @param {any} child @param {() => Promise<void>} kill
 */
export function attachStdio(session, child, kill) {
  let buffer = '', scanned = 0;
  const decoder = new StringDecoder('utf8');
  /** @type {Promise<void> | null} */
  let closing = null;
  const stop = () => { closing ??= kill(); return closing; };
  const line = (/** @type {string} */ raw) => {
    const text = raw.trim();
    if (!text.startsWith('{') && !text.startsWith('[')) return; // Servers may print banners.
    let message;
    try { message = JSON.parse(text); } catch { return; }
    session.receive(message);
  };
  child.stderr?.resume();
  child.stdin?.on('error', () => {});
  child.stdout?.on('data', (/** @type {any} */ chunk) => {
    buffer += decoder.write(chunk);
    let end;
    // Resume the scan where it stopped, so one large message is not quadratic.
    while ((end = buffer.indexOf('\n', scanned)) >= 0) { line(buffer.slice(0, end)); buffer = buffer.slice(end + 1); scanned = 0; }
    scanned = buffer.length;
    if (buffer.length > MAX_MESSAGE_CHARS) {
      buffer = ''; scanned = 0;
      session.fail(mcpError('MCP_STDOUT_OVERFLOW', 'MCP server exceeded the message size limit.'));
      void stop();
    }
  });
  child.on('error', (/** @type {Error} */ cause) => { session.fail(mcpError('MCP_SPAWN_ERROR', cause.message)); void stop(); });
  child.on('close', (/** @type {number | null} */ code) => {
    line(buffer + decoder.end()); buffer = '';
    session.fail(mcpError('MCP_EXITED', `MCP server exited with code ${code ?? 'unknown'} before answering.`));
    void stop();
  });
  session.transport = {
    send(message) {
      if (session.closed || !child.stdin?.writable) throw mcpError('MCP_EXITED', 'The MCP server is not running.');
      child.stdin.write(JSON.stringify(message) + '\n');
    },
    close: stop,
  };
}

/**
 * Remote servers: HTTPS anywhere the owner chose, plain HTTP only on this computer.
 * @param {string} raw
 */
export function parseMcpUrl(raw) {
  let url;
  try { url = new URL(String(raw || '').trim()); } catch { throw mcpError('INVALID_MCP_URL', 'Enter a complete MCP server URL.', { status: 400 }); }
  if (url.username || url.password) throw mcpError('INVALID_MCP_URL', 'Put credentials in the token field, not in the URL.', { status: 400 });
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && isLoopbackUrl(url))) throw mcpError('INVALID_MCP_URL', 'Remote MCP servers must use https://. Plain http:// works only for this computer.', { status: 400 });
  // Cloud metadata services live here and are never MCP servers.
  if (/^169\.254\.|^\[fe80:|^\[fd00:ec2:/i.test(url.hostname)) throw mcpError('INVALID_MCP_URL', 'Link-local addresses are not allowed.', { status: 400 });
  url.hash = '';
  return url;
}
/** @param {URL} url */
export const isLoopbackUrl = url => /^(?:localhost|127(?:\.\d{1,3}){3}|\[::1\])$/i.test(url.hostname);

/**
 * MCP Streamable HTTP. Each message is one POST; the reply is JSON or an SSE stream.
 * @param {McpSession} session
 * @param {{ url: URL, headers: Record<string, string>, assertAllowed?: () => void, signal?: AbortSignal | null }} options
 */
export function attachHttp(session, { url, headers, assertAllowed = () => {}, signal = null }) {
  let sessionId = '';
  const controller = new AbortController();
  const life = signal ? AbortSignal.any([controller.signal, signal]) : controller.signal;
  const base = () => ({ ...headers, ...(sessionId ? { 'Mcp-Session-Id': sessionId } : {}), ...(session.protocolVersion ? { 'MCP-Protocol-Version': session.protocolVersion } : {}) });

  async function* messages(/** @type {Response} */ response) {
    const decoder = new TextDecoder();
    let text = '', size = 0;
    const stream = /text\/event-stream/i.test(response.headers.get('content-type') || '');
    for await (const chunk of /** @type {any} */ (response.body || [])) {
      size += chunk.byteLength;
      if (size > MAX_MESSAGE_CHARS) throw mcpError('MCP_STDOUT_OVERFLOW', 'MCP server exceeded the message size limit.');
      text += decoder.decode(chunk, { stream: true });
      if (!stream) continue;
      let match;
      while ((match = /\r?\n\r?\n/.exec(text))) {
        const block = text.slice(0, match.index);
        text = text.slice(match.index + match[0].length);
        const data = block.split(/\r?\n/).filter(row => row.startsWith('data:')).map(row => row.slice(5).replace(/^ /, '')).join('\n');
        if (data) { try { yield JSON.parse(data); } catch { /* Ignore one malformed event. */ } }
      }
    }
    text += decoder.decode();
    if (!stream && text.trim()) {
      try { yield JSON.parse(text); } catch { throw mcpError('MCP_BAD_RESPONSE', 'The MCP server did not return JSON.'); }
    }
  }

  session.transport = {
    async send(message) {
      assertAllowed();
      let response;
      try {
        response = await fetch(url, {
          method: 'POST', redirect: 'error', signal: life,
          headers: { ...base(), 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
          body: JSON.stringify(message),
        });
      } catch (cause) {
        assertAllowed();
        if (life.aborted) throw mcpError('MCP_EXITED', 'The MCP server connection was closed.');
        throw mcpError('MCP_UNREACHABLE', `Could not reach the MCP server at ${url.host}.`);
      }
      if (!response.ok) {
        await response.body?.cancel().catch(() => {});
        if (response.status === 404 && sessionId) { session.closed = true; throw mcpError('MCP_SESSION_EXPIRED', 'The MCP server ended this session.'); }
        if (response.status === 401 || response.status === 403) throw mcpError('MCP_UNAUTHORIZED', `The MCP server refused the credentials (HTTP ${response.status}). Sign in to it, or update its token, in Settings.`);
        throw mcpError('MCP_HTTP_ERROR', `The MCP server returned HTTP ${response.status}.`);
      }
      const assigned = response.headers.get('mcp-session-id');
      if (message.method === 'initialize' && assigned && /^[\x21-\x7e]{1,512}$/.test(assigned)) sessionId = assigned;
      if (message.id === undefined || message.method === undefined) { await response.body?.cancel().catch(() => {}); return; }
      try {
        for await (const reply of messages(response)) {
          session.receive(reply);
          // Answered: stop reading rather than wait for the server to hang up.
          if (!session.pending.has(message.id)) break;
        }
      } catch (cause) {
        if (life.aborted) throw mcpError('MCP_EXITED', 'The MCP server connection was closed.');
        throw /** @type {any} */ (cause)?.code?.startsWith?.('MCP_') ? cause : mcpError('MCP_BAD_RESPONSE', 'The MCP server connection dropped before answering.');
      }
      if (session.pending.has(message.id)) throw mcpError('MCP_BAD_RESPONSE', 'The MCP server closed the response before answering.');
    },
    async close() {
      const id = sessionId; sessionId = '';
      controller.abort();
      if (!id) return;
      // Courtesy only. Policy may forbid it, and an unreachable server keeps nothing of ours.
      try { assertAllowed(); await fetch(url, { method: 'DELETE', redirect: 'error', headers: { ...headers, 'Mcp-Session-Id': id }, signal: AbortSignal.timeout(1500) }); } catch {}
    },
  };
}
