// Local deterministic UI fixture. No real model calls or user data.
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createApp } from '../src/server.mjs';
const dataDir = await mkdtemp(path.join(tmpdir(), 'g0d-chat-ux-'));
const provider = {
  id: 'http:chat-ux-fixture', label: 'Local UI Fixture', model: 'chat-ux-fixture', kind: 'http', available: true,
  async turn(context, { signal, onDelta }) {
    const version = context.task?.contractVersion || 1;
    if (context.task?.followups?.at(-1)?.message?.includes('final itinerary')) {
      const text = Array.from({ length: 24 }, (_, i) => `Paragraph ${i + 1}: Walk to the museum after breakfast. Leave time for lunch, a rest, and a flexible afternoon.\n\n`).join('');
      onDelta?.({ type: 'text', text });
      return { type: 'message', text, finish: 'done' };
    }

    const text = `Planning revision ${version}: compare itinerary timing, travel distances, and opening hours.\n`;
    onDelta?.({ type: 'thinking', text: text.repeat(160) });
    const timer = setInterval(() => onDelta?.({ type: 'thinking', text: text }), 1200);
    try { await new Promise((resolve, reject) => {
      if (signal.aborted) return reject(signal.reason);
      signal.addEventListener('abort', () => reject(signal.reason), { once: true });
    }); } finally { clearInterval(timer); }
  },
  async close() {},
};
const app = await createApp({ dataDir, providers: new Map([[provider.id, provider]]), startScheduler: false, cliDiscovery: { home: dataDir, environment: { PATH: '' } } });
async function create(title, objective) {
  const workspace = path.join(dataDir, title.replaceAll(' ', '-'));
  await mkdir(workspace, { recursive: true });
  return app.runtime.createTask({ title, objective, workspace, workspaceKind: 'conversation', acceptance: { mode: 'owner' }, providers: [provider.id] });
}
for (let i = 1; i <= 4; i++) {
  const task = await create(`Old conversation ${i}`, 'Draft a packing checklist.');
  app.runtime.store.updateTask(task.id, t => ({ ...t, status: 'waiting_input', pendingApproval: { id: 'fixture-approval-' + i, tool: 'repo.write', args: { path: 'packing.txt', content: 'Socks' }, argsHash: 'fixture-only', risk: 'write', reason: 'Save a packing checklist', requestedAt: new Date(Date.now() - 8 * 60 * 60 * 1000).toISOString() } }));
}
const notes = await create('Draft switch check', 'Help organize my book notes.');
app.runtime.store.updateTask(notes.id, t => ({ ...t, status: 'paused' }));
const task = await create('Long reasoning and steering', 'Plan a three-day museum trip. Compare travel times carefully.');
app.runtime.store.updateTask(task.id, t => ({ ...t, todos: Array.from({ length: 9 }, (_, i) => ({ id: 'todo-' + i, text: `Compare itinerary option ${i + 1}`, status: i === 0 ? 'in_progress' : 'pending' })) }));
app.runtime.store.appendEvent(task.id, 'model.response', { providerId: provider.id, response: { type: 'message', text: Array.from({ length: 24 }, (_, i) => `Earlier planning note ${i + 1}: compare museum opening hours and leave time for lunch.\n\n`).join(''), finish: 'continue' } });
await app.listen(0);
app.runtime.run(task.id).catch(error => console.error(error.message));
await mkdir('reports', { recursive: true });
await writeFile('reports/chat-ux-preview-access.json', JSON.stringify({ url: app.accessUrl, taskId: task.id, dataDir }));
console.log('Local UI fixture is ready.');
process.on('SIGINT', async () => { await app.close(); process.exit(0); });
