import path from 'node:path';
import { promises as fs } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { scanWorkspace, copyAppConversation, supportedSource, readSession, digest, effortFor } from './workspace-sources.mjs';
import { importNormalizedChat, existingImportMap, importedEvents } from './chat-import.mjs';
import { canReplay, openHistory } from './antigravity-history.mjs';
import { saveUserSkill, deleteUserSkill } from './skills.mjs';

export { supportedSource };

const busy = new WeakSet();
const problem = (message, status = 400) => Object.assign(new Error(message), { status, code: 'WORKSPACE_IMPORT' });
const rows = (store, batch) => store._stmt('SELECT * FROM workspace_imports WHERE batch=? ORDER BY rowid DESC').all(batch);
// Each app has its own undo stack. Include pre-upgrade Codex receipts.
const latest = (store, source) => store._stmt(
  "SELECT batch FROM workspace_imports WHERE batch LIKE ? OR (? = 'codex' AND instr(batch, ':') = 0) ORDER BY rowid DESC LIMIT 1"
).get(source + ':%', source)?.batch || null;
const record = (store, batch, kind, ref, source, info) =>
  store._stmt('INSERT INTO workspace_imports(batch,kind,ref,source,info) VALUES(?,?,?,?,?)').run(batch, kind, ref, source, JSON.stringify(info));

export function workspaceHistory(store, { id, offset = 0, source = 'codex' } = {}) {
  const start = Math.max(0, Math.trunc(Number(offset) || 0));
  if (!supportedSource(source)) throw problem('Choose a supported workspace.');
  if (id) {
    const origin = store._getTaskSlim(id)?.importedFrom;
    if (origin?.harness !== source) return { total: 0, messages: [], label: null };
    const total = store._stmt('SELECT count(*) AS n FROM workspace_turns WHERE task_id=?').get(id).n;
    const messages = store._stmt('SELECT data FROM workspace_turns WHERE task_id=? AND position>=? ORDER BY position LIMIT 30')
      .all(id, start).map(row => JSON.parse(row.data));
    return { total, messages, label: total ? origin.harnessLabel : null };
  }
  const chats = store._stmt("SELECT ref FROM workspace_imports WHERE kind='chat' AND source LIKE ? GROUP BY ref ORDER BY max(rowid) LIMIT 51 OFFSET ?")
    .all(source + ':%', start).map(({ ref }) => {
      const t = store._getTaskSlim(ref);
      return { id: ref, title: t.title, project: t.importedFrom.sourceCwd, attached: !!t.codeWorkspace };
    });
  return { batch: latest(store, source), more: chats.length > 50, chats: chats.slice(0, 50) };
}

export async function previewWorkspace(runtime, homeDir, source = 'codex', { includeCli, projectTasks } = {}) {
  const history = source === 'antigravity' && includeCli === true ? await openHistory(runtime) : null;
  let scan;
  try {
    scan = await scanWorkspace(homeDir, source, { history, projectTasks });
    history?.check();
  } finally { await history?.close(); }
  const { sessions, schedules, skills, titles, ...info } = scan;
  const permission = info.prefs.sandbox_mode === 'read-only' ? 'Read-only'
    : info.prefs.sandbox_mode === 'workspace-write' ? 'Ask for risky actions' : 'Review permissions';
  return { ...info, permission, includeCli: !!history, canReplay: source === 'antigravity' && canReplay(runtime),
    chats: sessions.length - info.appChats, archived: sessions.filter(x => x.relative.startsWith('archived_sessions/')).length,
    schedules: schedules.map(({ prompt, ...s }) => s), skills: skills.map(({ name }) => name),
    zone: Intl.DateTimeFormat().resolvedOptions().timeZone, batch: runtime ? latest(runtime.store, source) : null };
}

function unchanged(runtime, id, info) {
  const t = runtime.store._getTaskSlim(id);
  return t && t.version === info.version && t.eventSeq === info.seq && !t.codeWorkspace && t.status === 'completed'
    && !runtime.runs.has(id) && !runtime.broker.locks.has(id);
}

function archive(store, batch, id, chat, previous = null, legacy = false) {
  const start = previous?.count || 0;
  const insert = store._stmt('INSERT INTO workspace_turns(task_id,position,data) VALUES(?,?,?)');
  for (let i = start; i < chat.transcript.length; i++) insert.run(id, i, JSON.stringify(chat.transcript[i]));
  const t = store._getTaskSlim(id);
  record(store, batch, 'chat', id, chat.importKey, {
    legacy, count: chat.transcript.length, hash: digest(chat.transcript), seq: t.eventSeq, version: t.version, previous,
  });
}

// Only extend an untouched projection when the complete archived prefix matches.
// Any local continuation or upstream rewrite requires the owner to reconcile it.
function syncChat(runtime, batch, id, chat) {
  const store = runtime.store;
  const row = store._stmt("SELECT info FROM workspace_imports WHERE kind='chat' AND ref=? ORDER BY rowid DESC LIMIT 1").get(id);
  // The old single-chat importer had no archive or prefix hash. Preserve its
  // conversation and add a read-only transcript without replaying any turns.
  if (!row) {
    store.transaction(() => archive(store, batch, id, chat, null, true));
    return 'archived';
  }
  const info = JSON.parse(row.info);
  if (info.hash === digest(chat.transcript)) return 'existing';
  if (info.legacy || !unchanged(runtime, id, info) || chat.transcript.length <= info.count ||
      digest(chat.transcript.slice(0, info.count)) !== info.hash) return 'conflict';
  return store.transaction(() => {
    const t = store._getTaskSlim(id);
    const added = chat.transcript.slice(Math.max(info.count, chat.transcript.length - 160));
    const { timelineEvents, followups, contractVersion } = importedEvents(chat, added, chat.updatedAt, t.contractVersion);
    for (const ev of timelineEvents) store._appendEvent(id, ev.type, ev.data, ev.time);
    store.updateTask(id, current => {
      current.followups.push(...followups);
      current.step += added.length - followups.length;
      current.contractVersion = contractVersion;
      current.importedFrom.messageCount = chat.transcript.length;
      return current;
    }, 'task.import.synced', { added: chat.transcript.length - info.count });
    archive(store, batch, id, chat, { count: info.count, seq: info.seq, version: info.version, updatedAt: t.updatedAt,
      followups: t.followups.length, step: t.step, contractVersion: t.contractVersion, messageCount: t.importedFrom.messageCount });
    return 'updated';
  });
}

function undoSync(store, id, previous) {
  store.transaction(() => {
    if (store.hasChatFts) store._stmt('DELETE FROM chat_turns_fts WHERE rowid IN (SELECT id FROM events WHERE task_id=? AND seq>?)').run(id, previous.seq);
    store._stmt('DELETE FROM events WHERE task_id=? AND seq>?').run(id, previous.seq);
    store._stmt('DELETE FROM workspace_turns WHERE task_id=? AND position>=?').run(id, previous.count);
    const t = store._getTaskSlim(id);
    t.followups.length = previous.followups;
    t.importedFrom.messageCount = previous.messageCount;
    t.step = previous.step;
    t.contractVersion = previous.contractVersion;
    t.eventSeq = previous.seq;
    t.updatedAt = previous.updatedAt;
    t.version = previous.version;
    store._stmt('UPDATE tasks SET data=?, event_seq=? WHERE id=?').run(JSON.stringify(t), previous.seq, id);
  });
}

async function skillHash(store, name) {
  const file = path.join(await fs.realpath(store.dataDir), 'skills', name + '.md');
  if (await fs.realpath(file) !== file || (await fs.stat(file)).size > 32768) return null;
  return digest(await fs.readFile(file, 'utf8'));
}

async function undo(runtime, batch, check, source) {
  const store = runtime.store;
  if (typeof batch !== 'string' || !batch || batch !== latest(store, source)) throw problem('Review the latest import before undoing it.', 409);
  let removed = 0, kept = 0;
  for (const { kind, ref, info: raw } of rows(store, batch)) {
    check();
    const info = JSON.parse(raw);
    const before = kept;
    try {
      if (kind === 'chat' && info.legacy) {
        store._stmt('DELETE FROM workspace_turns WHERE task_id=?').run(ref);
        removed++;
      } else if (kind === 'chat' && unchanged(runtime, ref, info)) {
        if (info.previous) undoSync(store, ref, info.previous);
        else await runtime.purgeTask(ref);
        removed++;
      } else if (kind === 'skill' && await skillHash(store, ref) === info.hash) {
        await deleteUserSkill(store.dataDir, ref);
        removed++;
      } else if (kind === 'schedule' && digest(store.getScheduledJob(ref)) === info.hash) {
        runtime.deleteScheduledJob(ref);
        removed++;
      } else kept++;
    } catch { kept++; }
    if (kept !== before) store._stmt("UPDATE workspace_imports SET batch='kept:'||batch WHERE batch=? AND kind=? AND ref=?").run(batch, kind, ref);
    else store._stmt('DELETE FROM workspace_imports WHERE batch=? AND kind=? AND ref=?').run(batch, kind, ref);
  }
  store.checkpointDeletedData();
  return { removed, kept, batch: latest(store, source) };
}

export async function migrateWorkspace(runtime, homeDir, input = {}) {
  const { source = 'codex' } = input;
  if (!supportedSource(source)) throw problem('Choose a supported workspace.');
  if (busy.has(runtime)) throw problem('An import is already running.', 409);
  let history;
  const epoch = runtime._burnEpoch;
  const check = () => {
    history?.check();
    if (runtime.closed || runtime._burnEpoch !== epoch || runtime.getPrivacy().settings.ephemeralSession)
      throw problem('Persistent imports are paused. Review again outside Burn Bag.', 403);
  };
  check();
  busy.add(runtime);
  try {
    if (input.undo) return await undo(runtime, input.undo, check, source);
    if (source === 'antigravity' && input.includeCli === true) history = await openHistory(runtime);
    const scan = await scanWorkspace(homeDir, source, { history, projectTasks: input.projectTasks });
    check();
    if (scan.revision !== input.revision) throw problem('Source changed. Review the workspace again.', 409);
    const batch = source + ':' + randomUUID(), { store } = runtime;
    const report = { imported: 0, updated: 0, archived: 0, existing: 0, conflict: 0, skills: 0, schedules: 0, warnings: [...scan.warnings] };
    const copyApp = !!history && input.copyApp === true;
    if (input.chats === true || copyApp) {
      const importMap = existingImportMap(store);
      for (const item of scan.sessions) {
        if (item.app ? !copyApp : input.chats !== true) continue;
        check();
        let copied = false;
        try {
          let chat;
          if (item.app) {
            // Prefer native replay whenever it actually returns messages.
            if (history.sessions.has(item.sourceId)) {
              try { chat = await history.load(item); }
              catch (e) { if (e.code !== 'EMPTY_REPLAY' && e.rpcCode !== -32002) throw e; }
            }
            if (!chat) {
              await copyAppConversation(item, check);
              copied = true;
              report.copied = (report.copied || 0) + 1;
              check();
              chat = await history.load(item);
            }
          } else chat = item.cli ? await history.load(item) : await readSession(item);
          check();
          const id = importMap.get(chat.importKey);
          if (id) {
            const result = syncChat(runtime, batch, id, chat);
            report[result]++;
            if (result === 'conflict') report.warnings.push('Changes on both sides · ' + chat.title);
            continue;
          }
          chat.title = scan.titles.get(chat.sourceId) || chat.title;
          const preferredModel = chat.originalModel || scan.prefs.model;
          const result = await importNormalizedChat({ runtime, store, dataDir: store.dataDir, chat, options: {
            importMap, deferGit: true, planMode: input.planMode === true, matchModel: input.preferences === true ? preferredModel : null,
            importEffort: input.preferences === true ? effortFor(chat.effort || scan.prefs.model_reasoning_effort) : 'medium',
            beforeCreate: check, onCreate: ref => archive(store, batch, ref, chat),
          } });
          importMap.set(chat.importKey, result.taskId);
          report.imported++;
        } catch {
          check();
          report.warnings.push((copied ? 'Copied to CLI. Retry replay after restarting Antigravity CLI · '
            : 'Skipped unreadable or changed chat · ') + path.basename(item.relative));
        }
      }
    }
    for (const skill of scan.skills) {
      if (!Array.isArray(input.skills) || !input.skills.includes(skill.name)) continue;
      check();
      try {
        await saveUserSkill(store.dataDir, skill, { exclusive: true });
        const hash = await skillHash(store, skill.name);
        check();
        record(store, batch, 'skill', skill.name, skill.name, { hash });
        report.skills++;
      } catch (e) {
        check();
        if (e.code === 'EEXIST') report.existing++;
        else report.warnings.push('Skipped skill · ' + skill.name);
      }
    }
    for (const job of scan.schedules) {
      if (job.reason || !Array.isArray(input.schedules) || !input.schedules.includes(job.id)) continue;
      check();
      if (store._stmt("SELECT 1 FROM workspace_imports WHERE kind='schedule' AND source=?").get(job.id)) {
        report.existing++;
        continue;
      }
      try {
        store.transaction(() => {
          const created = runtime.createScheduledJob({ ...job, enabled: false, permissionPreset: 'read_only' });
          record(store, batch, 'schedule', created.id, job.id, { hash: digest(store.getScheduledJob(created.id)) });
        });
        report.schedules++;
      } catch { report.warnings.push('Review schedule · ' + job.name); }
    }
    return { ...report, batch: latest(store, source) };
  } finally { await history?.close(); busy.delete(runtime); }
}
