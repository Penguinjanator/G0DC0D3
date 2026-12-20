import { appendFileSync, existsSync, readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { createInterface } from 'node:readline';
const file = process.argv[2];
const send = data => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...data }) + '\n');
createInterface({ input: process.stdin }).on('line', line => {
  const { method, params, id } = JSON.parse(line);
  appendFileSync(file + '.log', JSON.stringify({ method, params }) + '\n');
  const data = JSON.parse(readFileSync(file, 'utf8'));
  if (method === 'initialize') return send({ id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } });
  if (method === 'session/list') {
    if (params.cursor === 'next') return send({ id, result: { sessions: data.sessions } });
    return send({ id, result: { sessions: [{ sessionId: 'local' }], nextCursor: 'next' } });
  }
  const app = method === 'session/load' && data.appId && params.sessionId === data.appId;
  if (app && !data.native && !existsSync(data.target)) return send({ id, result: {} });
  if (!app && (method !== 'session/load' || params.sessionId !== 'older')) return send({ id, error: { code: -32002, message: 'NEVER_COPY' } });
  const emit = (sessionUpdate, text, sessionId = 'older') => send({
    method: 'session/update', params: { sessionId, update: { sessionUpdate, content: { type: 'text', text } } },
  });
  if (app) {
    let answer = 'Native';
    if (!data.native) {
      const db = new DatabaseSync(data.target, { readOnly: true });
      try { answer = db.prepare('SELECT step_payload FROM steps ORDER BY rowid DESC LIMIT 1').get().step_payload; }
      finally { db.close(); }
    }
    emit('user_message_chunk', 'Synthetic App question', data.appId);
    emit('agent_thought_chunk', 'NEVER_COPY', data.appId);
    emit('agent_message_chunk', answer, data.appId);
    return send({ id, result: {} });
  }
  emit('user_message_chunk', 'Hello ');
  emit('user_message_chunk', 'again');
  emit('agent_thought_chunk', 'NEVER_COPY');
  emit('tool_call', 'NEVER_COPY');
  emit('agent_message_chunk', 'NEVER_COPY', 'different');
  emit('agent_message_chunk', 'Visible ');
  emit('agent_message_chunk', 'response');
  if (data.extended) emit('user_message_chunk', 'Another turn');
  send({ id, result: {} });
});
