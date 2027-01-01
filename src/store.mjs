import { TOOL_RESULT_CHAR_LIMIT } from './compaction.mjs';
import { parseTemporalFilter } from './recall-time.mjs';
export { parseTemporalFilter };
import { execFileSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { mkdirSync, openSync, closeSync, writeFileSync, readFileSync, unlinkSync, fsyncSync, linkSync, realpathSync, rmSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { sep } from 'node:path';
import { randomUUID, createHash } from 'node:crypto';
import { isHistoryEventActive } from './conversation-controls.mjs';
import { protectLocalDataPath } from './private-storage.mjs';
import { INTERNAL_REASONING_FIELDS } from './prompts.mjs';
import { emptyLearning, applyObservations, applyStrategyObservation, applyLearnedRefusalPattern, removeLearnedRefusalPattern, applyModelPreference, applyDomainOutcome } from './learning.mjs';

const json = value => JSON.stringify(value);
// Same field projection as portable prompt history, applied before matching or
// slicing so a snippet cannot expose private reasoning or match only its text.
const portableEventJsonSql = `json_remove(data, ${INTERNAL_REASONING_FIELDS.flatMap(key => [`'$.data.${key}'`, `'$.data.response.${key}'`]).join(', ')})`;
const parse = row => row ? JSON.parse(row.data) : undefined;
const SNAPSHOT_CACHE_BYTES = 256 * 1024 * 1024;
const deepFreeze = value => {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) { Object.freeze(value); for (const item of Object.values(value)) deepFreeze(item); }
  return value;
};
const safeParse = row => {
  if (!row) return undefined;
  try { return JSON.parse(row.data); } catch { return undefined; }
};

/** False when the running process with this number started after the lock was written. @param {any} owner */
function isOwner(owner) {
  const started = processStart(owner.pid);
  if (!started) return true;
  if (owner.started) return started === owner.started;
  // A lock from an older version has no start time. Only compare the dates when they are far apart, because a clock can be corrected.
  const began = process.platform === 'darwin' ? Date.parse(`${started} UTC`) : processStartMs(owner.pid), locked = Date.parse(owner.createdAt);
  return !(Number.isFinite(began) && Number.isFinite(locked) && began > locked + 10 * 60_000);
}
/** @param {number} pid */
function processStartMs(pid) {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8'), boot = Number(/^btime (\d+)/m.exec(readFileSync('/proc/stat', 'utf8'))?.[1]);
    return (boot + Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19]) / 100) * 1000;
  } catch { return NaN; }
}
/** When a process started, as text that stays the same while it runs, or null when the system does not say. */
function processStart(pid) {
  try {
    if (process.platform === 'linux') {
      const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
      return `${readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim()}:${stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19]}`;
    }
    if (process.platform === 'darwin') return execFileSync('/bin/ps', ['-o', 'lstart=', '-p', String(pid)], { encoding: 'utf8', timeout: 3000, env: { LC_ALL: 'C', TZ: 'UTC' }, stdio: ['ignore', 'pipe', 'ignore'] }).trim() || null;
  } catch { /* Not known: keep the careful answer. */ }
  return null;
}

// A damaged event is left out. The rest of the chat still opens.
const readEvent = row => { const event = safeParse(row); return event ? { id: Number(row.id), ...event } : null; };

// Chats opened in an editor share its folder. One that is waiting for its owner
// does not hold the folder against the others; a working one does.
export const editorChatAtRest = (status, approval = null) => !approval && ['waiting_input', 'paused', 'paused_budget', 'blocked', 'failed'].includes(status);

export class Store {
  constructor(dataDir) {
    mkdirSync(resolve(dataDir), { recursive: true, mode: 0o700 });
    this.dataDir = realpathSync(resolve(dataDir));
    protectLocalDataPath(this.dataDir, 0o700);
    for (const file of ['state.sqlite', 'state.sqlite-wal', 'state.sqlite-shm']) {
      protectLocalDataPath(join(this.dataDir, file), 0o600, { optional: true });
    }
    this.lockPath = join(this.dataDir, 'owner.lock');
    this.ownerToken = randomUUID();
    this._acquireOwnership();
    try {
      this.db = new DatabaseSync(join(this.dataDir, 'state.sqlite'));
      this._stmts = new Map();
      this._opsCache = new Map();
      this._snapshotCache = new Map();
      this.mutationVersion = 0;
      this.db.exec(`PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL; PRAGMA busy_timeout=5000; PRAGMA secure_delete=ON; PRAGMA cache_size=-16000; PRAGMA temp_store=MEMORY; PRAGMA mmap_size=67108864;
      CREATE TABLE IF NOT EXISTS tasks(id TEXT PRIMARY KEY, data TEXT NOT NULL, event_seq INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE IF NOT EXISTS snapshot_contents(hash TEXT PRIMARY KEY, body TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS snapshot_refs(task_id TEXT, hash TEXT, PRIMARY KEY(task_id,hash)) WITHOUT ROWID;
      CREATE INDEX IF NOT EXISTS snapshot_owners ON snapshot_refs(hash);
      CREATE TABLE IF NOT EXISTS task_snapshots(task_id TEXT PRIMARY KEY, initial_snapshot TEXT, import_manifest TEXT);
      CREATE TABLE IF NOT EXISTS workspace_turns(task_id TEXT, position INTEGER, data TEXT NOT NULL, PRIMARY KEY(task_id,position));
      CREATE TABLE IF NOT EXISTS workspace_imports(batch TEXT, kind TEXT, ref TEXT, source TEXT, info TEXT NOT NULL, PRIMARY KEY(batch,kind,ref));
      CREATE INDEX IF NOT EXISTS workspace_import_ref ON workspace_imports(kind,ref);
      CREATE TABLE IF NOT EXISTS events(id INTEGER PRIMARY KEY AUTOINCREMENT, task_id TEXT NOT NULL, seq INTEGER NOT NULL, type TEXT, data TEXT NOT NULL, UNIQUE(task_id,seq));
      CREATE TABLE IF NOT EXISTS operations(id TEXT PRIMARY KEY, task_id TEXT NOT NULL, data TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS local_state(key TEXT PRIMARY KEY, data TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS learned_events(key TEXT PRIMARY KEY);
      CREATE TABLE IF NOT EXISTS crews(id TEXT PRIMARY KEY, parent_id TEXT NOT NULL, data TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS source_applications(id TEXT PRIMARY KEY, task_id TEXT NOT NULL, data TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS source_application_backups(id TEXT PRIMARY KEY, data TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS memories(id TEXT PRIMARY KEY, scope TEXT NOT NULL, title TEXT NOT NULL, content TEXT NOT NULL, tags TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS scheduled_jobs(id TEXT PRIMARY KEY, data TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS scheduled_runs(id TEXT PRIMARY KEY, job_id TEXT NOT NULL, started_at TEXT NOT NULL, data TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS events_task ON events(task_id,seq);
      CREATE INDEX IF NOT EXISTS operations_task ON operations(task_id);
      CREATE INDEX IF NOT EXISTS crews_parent ON crews(parent_id);
      CREATE INDEX IF NOT EXISTS source_applications_task ON source_applications(task_id);
      CREATE INDEX IF NOT EXISTS memories_scope_title ON memories(scope, lower(title));
      CREATE INDEX IF NOT EXISTS scheduled_runs_job ON scheduled_runs(job_id, started_at DESC);`);
      // v0.3.5 safe additive migrations: dedicated tasks.event_seq + indexed events.type to eliminate monolithic blob write amplification & JSON-scan queries
      try {
        const taskCols = new Set(this.db.prepare('PRAGMA table_info(tasks)').all().map(c => c.name));
        if (!taskCols.has('event_seq')) {
          this.db.exec('ALTER TABLE tasks ADD COLUMN event_seq INTEGER NOT NULL DEFAULT 0;');
          this.db.exec("UPDATE tasks SET event_seq = COALESCE(json_extract(data, '$.eventSeq'), 0) WHERE event_seq = 0;");
        }
        const evCols = new Set(this.db.prepare('PRAGMA table_info(events)').all().map(c => c.name));
        if (!evCols.has('type')) {
          this.db.exec('ALTER TABLE events ADD COLUMN type TEXT;');
          this.db.exec("UPDATE events SET type = json_extract(data, '$.type') WHERE type IS NULL;");
        }
        this.db.exec('CREATE INDEX IF NOT EXISTS events_task_type_seq ON events(task_id, type, seq);');
      } catch {}
      // Memory 3.0 safe additive migration for bi-temporal lifecycle, importance & access reinforcement
      try {
        const memCols = new Set(this.db.prepare('PRAGMA table_info(memories)').all().map(c => c.name));
        const migrations = [
          ['kind', "ALTER TABLE memories ADD COLUMN kind TEXT NOT NULL DEFAULT 'fact'"],
          ['importance', 'ALTER TABLE memories ADD COLUMN importance REAL NOT NULL DEFAULT 0.6'],
          ['confidence', 'ALTER TABLE memories ADD COLUMN confidence REAL NOT NULL DEFAULT 0.85'],
          ['access_count', 'ALTER TABLE memories ADD COLUMN access_count INTEGER NOT NULL DEFAULT 0'],
          ['last_accessed_at', 'ALTER TABLE memories ADD COLUMN last_accessed_at TEXT'],
          ['valid_until', 'ALTER TABLE memories ADD COLUMN valid_until TEXT'],
          ['superseded_by', 'ALTER TABLE memories ADD COLUMN superseded_by TEXT'],
          ['source_task_id', 'ALTER TABLE memories ADD COLUMN source_task_id TEXT'],
        ];
        for (const [col, sql] of migrations) {
          if (!memCols.has(col)) this.db.exec(sql);
        }
        this.db.exec('CREATE INDEX IF NOT EXISTS memories_active_scope ON memories(scope, valid_until, updated_at DESC);');
      } catch {}
      this.hasMemoryFts = false;
      try {
        const existingFts = this.db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='memories_fts'").get();
        if (existingFts?.sql && (!/scope\s+UNINDEXED/i.test(existingFts.sql) || !/porter/i.test(existingFts.sql))) {
          this.db.exec('DROP TABLE IF EXISTS memories_fts;');
        }
        try {
          this.db.exec(`CREATE VIRTUAL TABLE IF NOT EXISTS memories_fts USING fts5(id UNINDEXED, scope UNINDEXED, title, content, tags, tokenize='porter unicode61');`);
        } catch {
          this.db.exec(`CREATE VIRTUAL TABLE IF NOT EXISTS memories_fts USING fts5(id UNINDEXED, scope UNINDEXED, title, content, tags);`);
        }
        const activeMemCount = Number(this.db.prepare('SELECT COUNT(*) AS n FROM memories WHERE valid_until IS NULL').get()?.n || 0);
        const ftsCount = Number(this.db.prepare('SELECT COUNT(*) AS n FROM memories_fts').get()?.n || 0);
        if (activeMemCount !== ftsCount) {
          this.db.exec('DELETE FROM memories_fts;');
          const rows = this.db.prepare('SELECT id, scope, title, content, tags FROM memories WHERE valid_until IS NULL').all();
          const ins = this.db.prepare('INSERT INTO memories_fts(id, scope, title, content, tags) VALUES(?, ?, ?, ?, ?)');
          for (const r of rows) {
            let tagText = '';
            try { const arr = JSON.parse(r.tags); if (Array.isArray(arr)) tagText = arr.join(' '); } catch {}
            ins.run(r.id, r.scope, r.title, r.content, tagText);
          }
        }
        // Core secure_delete does not remove FTS5 delete-key remnants. Enable
        // the index's separate setting and rebuild legacy segments once.
        const secureFts = this.db.prepare("SELECT v FROM memories_fts_config WHERE k='secure-delete'").get()?.v === 1;
        if (!secureFts) {
          this.db.exec("INSERT INTO memories_fts(memories_fts, rank) VALUES('secure-delete', 1)");
          if (existingFts) {
            this.db.exec("INSERT INTO memories_fts(memories_fts) VALUES('rebuild')");
            this.checkpointDeletedData();
          }
        }
        this.hasMemoryFts = true;
      } catch {
        this.hasMemoryFts = false;
      }
      // Memory 4.0: Lightweight SQLite Entity-Relation Graph + Optional Dense Embeddings + Full-History Chat FTS5
      try {
        this.db.exec(`
          CREATE TABLE IF NOT EXISTS memory_edges (
            id TEXT PRIMARY KEY,
            memory_id TEXT NOT NULL,
            subject TEXT NOT NULL,
            relation TEXT NOT NULL,
            object TEXT NOT NULL,
            scope TEXT NOT NULL,
            valid_from TEXT NOT NULL,
            valid_until TEXT
          );
          CREATE INDEX IF NOT EXISTS idx_memory_edges_subj ON memory_edges(subject, valid_until);
          CREATE INDEX IF NOT EXISTS idx_memory_edges_obj ON memory_edges(object, valid_until);
          CREATE INDEX IF NOT EXISTS idx_memory_edges_mem ON memory_edges(memory_id);
          CREATE TABLE IF NOT EXISTS memory_embeddings (
            memory_id TEXT PRIMARY KEY,
            model TEXT NOT NULL,
            dims INTEGER NOT NULL,
            vector TEXT NOT NULL,
            updated_at TEXT NOT NULL
          );
        `);
      } catch {}
      this.hasChatFts = false;
      this.chatRecallStatus = { state: 'not_checked' };
      // One eligibility rule for live indexing, migration and the no-FTS
      // fallback. The view stores no additional text. FTS hits also check the
      // current task metadata and shared history rule before returning text.
      this.db.exec(`CREATE VIEW IF NOT EXISTS chat_recall_events AS
        SELECT e.* FROM events e JOIN tasks t ON t.id=e.task_id
        WHERE coalesce(json_extract(t.data,'$.contextMode'),'unified') != 'clean'
          AND coalesce(json_extract(t.data,'$.fixtureId'),0) IN (0, '')
          AND coalesce(json_extract(t.data,'$.crewMember'),0) IN (0, '')
          AND (e.type='user.message' OR (e.type='model.response' AND coalesce(json_extract(e.data,'$.data.superseded'),0) IN (0, '')))
          AND NOT EXISTS (SELECT 1 FROM json_each(t.data,'$.historyExclusions') r
            WHERE e.seq BETWEEN json_extract(r.value,'$[0]') AND json_extract(r.value,'$[1]'))`);
      try {
        const version = this.getLocalState('chatRecallIndex', null);
        const exists = this._stmt("SELECT 1 FROM sqlite_master WHERE name='chat_turns_fts'").get();
        this.transaction(() => {
          // Rebuild the old derived index once: it used unrelated row IDs and
          // could retain deleted or rewound text. Source events stay untouched.
          if (version?.version !== 2 || !exists) {
            this.db.exec('DROP TABLE IF EXISTS chat_turns_fts');
            const complete = !this._stmt('SELECT 1 FROM events LIMIT 1').get();
            this.setLocalState('chatRecallIndex', { version: 2, cursor: 0, complete });
          }
          this.db.exec(`CREATE VIRTUAL TABLE IF NOT EXISTS chat_turns_fts USING fts5(task_id UNINDEXED, event_seq UNINDEXED, role UNINDEXED, created_at UNINDEXED, content, tokenize='porter unicode61');
            INSERT INTO chat_turns_fts(chat_turns_fts, rank) VALUES('secure-delete', 1);`);
        });
        this.hasChatFts = true;
        if (exists && version?.version !== 2) this.checkpointDeletedData();
      } catch {
        this.chatRecallStatus = { state: 'degraded', code: 'CHAT_RECALL_INDEX_UNAVAILABLE' };
      }
      for (const file of ['state.sqlite', 'state.sqlite-wal', 'state.sqlite-shm', 'owner.lock']) {
        protectLocalDataPath(join(this.dataDir, file), 0o600, { optional: true });
      }
    } catch (cause) { try { this.db?.close(); } catch {} this._releaseOwnership(); throw cause; }
    this.closed = false;
    this._txDepth = 0;
    this._scheduleChatBackfill();
  }
  _acquireOwnership() {
    for (let attempt = 0; attempt < 3; attempt++) {
      const tmpPath = `${this.lockPath}.${randomUUID()}.tmp`;
      let handle;
      try {
        handle = openSync(tmpPath, 'wx', 0o600);
        writeFileSync(handle, json({ pid: process.pid, started: processStart(process.pid), token: this.ownerToken, createdAt: new Date().toISOString() }));
        fsyncSync(handle);
        closeSync(handle);
        handle = undefined;
        linkSync(tmpPath, this.lockPath);
        try { unlinkSync(tmpPath); } catch {}
        return;
      } catch (cause) {
        if (handle !== undefined) { try { closeSync(handle); } catch {} handle = undefined; }
        try { unlinkSync(tmpPath); } catch {}
        if (cause.code !== 'EEXIST') throw cause;
        let raw, owner;
        try { raw = readFileSync(this.lockPath, 'utf8'); owner = JSON.parse(raw); }
        catch { throw Object.assign(new Error('Data directory has an unreadable ownership lock; inspect it before starting.'), { code: 'STORE_LOCKED' }); }
        if (!Number.isInteger(owner.pid) || owner.pid <= 0 || typeof owner.token !== 'string') throw Object.assign(new Error('Data directory has an invalid ownership lock.'), { code: 'STORE_LOCKED' });
        let alive = true;
        try { process.kill(owner.pid, 0); } catch (probe) { if (probe.code === 'ESRCH') alive = false; }
        // After a crash or power cut another program can get the same number. It started at another time, so it is not the owner.
        if (alive && !isOwner(owner)) alive = false;
        if (alive) throw Object.assign(new Error(`Data directory is already owned by process ${owner.pid}.`), { code: 'STORE_LOCKED' });
        // Conservative stale-owner recovery. This PID/token protocol prevents
        // ordinary duplicate launches; it is not an OS advisory lock and cannot
        // protect against another same-user process deliberately replacing files.
        try { if (readFileSync(this.lockPath, 'utf8') === raw) unlinkSync(this.lockPath); }
        catch (readError) { if (readError.code !== 'ENOENT') throw readError; }
      }
    }
    throw Object.assign(new Error('Could not acquire data-directory ownership.'), { code: 'STORE_LOCKED' });
  }
  _releaseOwnership() {
    try { if (JSON.parse(readFileSync(this.lockPath, 'utf8')).token === this.ownerToken) unlinkSync(this.lockPath); }
    catch (cause) { if (cause.code !== 'ENOENT') { /* Leave uncertain locks for inspection. */ } }
  }
  transaction(fn) {
    const depth = this._txDepth || 0;
    this._txDepth = depth + 1;
    const sp = `sp_${depth}`;
    try {
      if (depth === 0) this.db.exec('BEGIN IMMEDIATE');
      else this.db.exec(`SAVEPOINT ${sp}`);
      const value = fn();
      if (depth === 0) {
        this.db.exec('COMMIT');
        this.mutationVersion += 1;
      } else {
        this.db.exec(`RELEASE ${sp}`);
      }
      return value;
    } catch (error) {
      try {
        if (depth === 0) {
          if (this.db.isTransaction !== false) this.db.exec('ROLLBACK');
        } else {
          this.db.exec(`ROLLBACK TO ${sp}; RELEASE ${sp}`);
        }
      } catch {}
      // Nested writes and reads can cache uncommitted rows, even inside a savepoint.
      this._opsCache.clear();
      this._snapshotCache.clear();
      throw error;
    } finally {
      this._txDepth = depth;
    }
  }
  _stmt(sql) {
    let stmt = this._stmts.get(sql);
    if (!stmt) {
      stmt = this.db.prepare(sql);
      this._stmts.set(sql, stmt);
    }
    return stmt;
  }
  _splitTaskForStorage(task) {
    if (!task || typeof task !== 'object') return { slim: task, initialSnapshot: undefined, importManifest: undefined };
    const { initialSnapshot, importManifest, ...slim } = task;
    return { slim, initialSnapshot, importManifest };
  }
  _releaseContents(id) {
    const refs = this._stmt('SELECT hash FROM snapshot_refs WHERE task_id=?').all(id);
    this._stmt('DELETE FROM snapshot_refs WHERE task_id=?').run(id);
    const remove = this._stmt('DELETE FROM snapshot_contents WHERE hash=? AND NOT EXISTS (SELECT 1 FROM snapshot_refs WHERE hash=?)');
    for (const {hash} of refs) remove.run(hash, hash);
  }
  _packSnapshot(id, snapshot) {
    this._releaseContents(id);
    if (!Array.isArray(snapshot?.files)) return snapshot;
    const save = this._stmt('INSERT OR IGNORE INTO snapshot_contents VALUES(?,?)');
    const link = this._stmt('INSERT OR IGNORE INTO snapshot_refs VALUES(?,?)');
    const files = snapshot.files.map(file => {
      if (typeof file?.content !== 'string' || !file.content) return file;
      const {content, ...metadata} = file;
      const body = json(content);
      const hash = createHash('sha256').update(body).digest('hex');
      save.run(hash, body);
      link.run(id, hash);
      return {...metadata, contentRef: hash};
    });
    return {...snapshot, files};
  }
  _unpackSnapshot(id, snapshot) {
    if (!Array.isArray(snapshot?.files)) return snapshot;
    const lookup = this._stmt('SELECT body FROM snapshot_refs JOIN snapshot_contents USING(hash) WHERE task_id=? AND hash=?');
    for (const file of snapshot.files) {
      if (!file?.contentRef) continue;
      const row = lookup.get(id, file.contentRef);
      if (!row || createHash('sha256').update(row.body).digest('hex') !== file.contentRef)
        throw new Error('Starting file unavailable. Re-import before applying changes.');
      file.content = JSON.parse(row.body);
      delete file.contentRef;
    }
    return snapshot;
  }
  _persistTaskSnapshots(taskId, initialSnapshot, importManifest) {
    if (initialSnapshot === undefined && importManifest === undefined) return;
    this._snapshotCache.delete(taskId);
    const prev = this._stmt('SELECT initial_snapshot, import_manifest FROM task_snapshots WHERE task_id=?').get(taskId);
    const packed = initialSnapshot === undefined ? undefined : this._packSnapshot(taskId, initialSnapshot);
    const nextInit = initialSnapshot !== undefined ? (packed === null ? null : json(packed)) : (prev?.initial_snapshot ?? null);
    const nextManifest = importManifest !== undefined ? (importManifest === null ? null : json(importManifest)) : (prev?.import_manifest ?? null);
    this._stmt('INSERT INTO task_snapshots(task_id, initial_snapshot, import_manifest) VALUES(?,?,?) ON CONFLICT(task_id) DO UPDATE SET initial_snapshot=excluded.initial_snapshot, import_manifest=excluded.import_manifest')
      .run(taskId, nextInit, nextManifest);
  }
  _parseSnapshot(value, column) {
    if (value == null) return undefined;
    try { return JSON.parse(value); }
    catch {
      // Polling the same task must not flood the log or expose the damaged JSON.
      this.snapshotWarnings ??= new Set();
      if (!this.snapshotWarnings.has(column)) {
        this.snapshotWarnings.add(column);
        process.emitWarning(`Could not read a saved task's ${column}. Review the current files before applying changes.`, { code: 'TASK_SNAPSHOT_UNREADABLE' });
      }
      return undefined;
    }
  }
  _hydrateTaskRow(row, { includeSnapshots = true } = {}) {
    if (!row) return undefined;
    const task = safeParse(row);
    if (!task) return undefined;
    if (row.event_seq !== undefined && row.event_seq !== null) {
      task.eventSeq = Math.max(Number(task.eventSeq || 0), Number(row.event_seq || 0));
    }
    if (includeSnapshots) {
      if (task.initialSnapshot === undefined && row.initial_snapshot != null) {
        task.initialSnapshot = this._unpackSnapshot(task.id, this._parseSnapshot(row.initial_snapshot, 'initial_snapshot'));
      }
      if (task.importManifest === undefined && row.import_manifest != null) {
        task.importManifest = this._parseSnapshot(row.import_manifest, 'import_manifest');
      }
    }
    return task;
  }
  _getTaskSlim(id) {
    const row = this._stmt('SELECT data, event_seq FROM tasks WHERE id=?').get(id);
    return this._hydrateTaskRow(row, { includeSnapshots: false });
  }
  _loadTaskSnapshotField(taskId, column) {
    return this._taskSnapshots(taskId)[column === 'initial_snapshot' ? 'initialSnapshot' : 'importManifest'];
  }
  // The starting copy holds every project file and rarely changes, but one step reads its task dozens of times.
  // Keep the parsed copy and share it. It is frozen, so no caller can change what another one sees.
  _taskSnapshots(id) {
    // Sizes come from the row header, so this check does not load the files.
    const saved = this._stmt('SELECT octet_length(initial_snapshot) AS a, octet_length(import_manifest) AS b FROM task_snapshots WHERE task_id=?').get(id);
    const key = `${saved?.a}:${saved?.b}`;
    let entry = this._snapshotCache.get(id);
    if (entry?.key !== key) {
      const row = saved && this._stmt('SELECT initial_snapshot, import_manifest FROM task_snapshots WHERE task_id=?').get(id);
      entry = {
        key, size: (saved?.a || 0) + (saved?.b || 0),
        initialSnapshot: deepFreeze(this._unpackSnapshot(id, this._parseSnapshot(row?.initial_snapshot, 'initial_snapshot'))),
        importManifest: deepFreeze(this._parseSnapshot(row?.import_manifest, 'import_manifest')),
      };
      for (const file of entry.initialSnapshot?.files || []) entry.size += 2 * (file.content?.length || 0);
    }
    this._snapshotCache.delete(id);
    this._snapshotCache.set(id, entry);
    let total = 0;
    for (const value of this._snapshotCache.values()) total += value.size;
    for (const [cached, value] of this._snapshotCache) {
      if (cached === id || this._snapshotCache.size <= 8 && total <= SNAPSHOT_CACHE_BYTES) break;
      this._snapshotCache.delete(cached); total -= value.size;
    }
    return entry;
  }
  getTask(id) {
    const task = this._getTaskSlim(id);
    if (!task) return undefined;
    const saved = this._taskSnapshots(id);
    if (task.initialSnapshot === undefined && saved.initialSnapshot !== undefined) task.initialSnapshot = saved.initialSnapshot;
    if (task.importManifest === undefined && saved.importManifest !== undefined) task.importManifest = saved.importManifest;
    return task;
  }
  requireTask(id) { const task = this.getTask(id); if (!task) throw Object.assign(new Error('Task not found'), { code: 'TASK_NOT_FOUND' }); return task; }
  listTasks() {
    return this._readableTasks("SELECT t.data, t.event_seq, s.initial_snapshot, s.import_manifest FROM tasks t LEFT JOIN task_snapshots s ON s.task_id=t.id ORDER BY COALESCE(json_extract(t.data, '$.lastMessageAt'), json_extract(t.data, '$.updatedAt'), json_extract(t.data, '$.createdAt')) DESC, t.rowid DESC")
      .map(row => this._hydrateTaskRow(row, { includeSnapshots: true })).filter(Boolean);
  }
  /** One damaged row stops a whole query. Then ask again without the damaged rows, so that every other chat still opens. */
  _readableTasks(sql) {
    try { return this._stmt(sql).all(); } catch (error) {
      if (!/malformed JSON/i.test(String(error?.message))) throw error;
      const damaged = this._stmt('SELECT id FROM tasks WHERE NOT json_valid(data)').all().map(row => row.id);
      if (damaged.length !== this.damagedTasks?.length) console.error(`${damaged.length} damaged chat${damaged.length === 1 ? '' : 's'} could not be opened and ${damaged.length === 1 ? 'is' : 'are'} left untouched in the database: ${damaged.join(', ')}`);
      this.damagedTasks = damaged;
      return this._stmt(sql.replace(/ FROM tasks( t)?\b/, ' FROM (SELECT rowid, * FROM tasks WHERE json_valid(data))$1')).all();
    }
  }
  listTaskSummaries() {
    return this._readableTasks("SELECT json_remove(data, '$.initialSnapshot', '$.importManifest', '$.completionLedger', '$.recentToolCalls', '$.routeFailures', '$.attachments') AS data, event_seq FROM tasks ORDER BY COALESCE(json_extract(data, '$.lastMessageAt'), json_extract(data, '$.updatedAt'), json_extract(data, '$.createdAt')) DESC, rowid DESC")
      .map(row => this._hydrateTaskRow(row, { includeSnapshots: false })).filter(Boolean);
  }
  hasNativeFileEdits(taskId) {
    return Boolean(this._stmt("SELECT 1 FROM events WHERE task_id=? AND type='tool.completed' AND CASE WHEN json_valid(data) THEN json_extract(data,'$.data.name') END IN ('repo.write','repo.patch') LIMIT 1").get(taskId));
  }
  hasRemovedMessage(taskId, messageId) {
    return Boolean(this._stmt("SELECT 1 FROM events WHERE task_id=? AND type='user.message.removed' AND CASE WHEN json_valid(data) THEN json_extract(data,'$.data.id') END=? LIMIT 1").get(taskId, messageId));
  }
  createTask(task) {
    return this.transaction(() => {
      // Lightweight indexed/columnar workspace-overlap check (never parses full task snapshots under BEGIN IMMEDIATE)
      const existingRows = this._readableTasks("SELECT id, json_extract(data,'$.workspace') AS workspace, json_extract(data,'$.status') AS status, json_extract(data,'$.editorSession.id') AS editor, json_extract(data,'$.pendingApproval.id') AS approval FROM tasks");
      for (const existing of existingRows) {
        if (!existing.workspace || !task.workspace) continue;
        const overlaps = existing.workspace === task.workspace || existing.workspace.startsWith(task.workspace + sep) || task.workspace.startsWith(existing.workspace + sep);
        if (!overlaps) continue;
        const unresolved = this.hasUnresolvedOperations(existing.id);
        const crewOwns = ['preparing','running','verifying','applying','ready','paused'].includes(this.latestCrew(existing.id)?.status);
        const steppedAside = task.editorSession && existing.editor && editorChatAtRest(existing.status, existing.approval);
        if ((!['completed', 'cancelled'].includes(existing.status) && !steppedAside) || unresolved || crewOwns) throw Object.assign(new Error('Another unfinished task owns this workspace or an overlapping directory.'), { code: 'WORKSPACE_BUSY' });
      }
      if (task.crewMember) {
        const crew = this.getCrew(task.crewMember.runId), parent = crew && this.requireTask(crew.parentId);
        if (!crew || !['running','verifying'].includes(crew.status) || crew.parentId !== task.crewMember.parentId || parent.epoch !== crew.parentEpoch || crew.members[task.crewMember.role] || Date.now() >= crew.deadlineAt) throw Object.assign(new Error('Crew no longer owns this worker creation.'), { code: 'STALE_RUN' });
        crew.members[task.crewMember.role] = task.id;
        task.providerNotBefore = { ...(parent.providerNotBefore || {}) };
        this._writeCrew(crew);
      }
      const { slim, initialSnapshot, importManifest } = this._splitTaskForStorage(task);
      const initSeq = Number(slim.eventSeq || 0);
      this._stmt('INSERT INTO tasks(id,data,event_seq) VALUES(?,?,?)').run(task.id, json(slim), initSeq);
      this._persistTaskSnapshots(task.id, initialSnapshot, importManifest);
      this._appendEvent(task.id, 'task.created', { title: task.title });
      return this.getTask(task.id);
    });
  }
  searchMessages(query) {
    const words = String(query || '').slice(0,160).match(/[\p{L}\p{N}_]+/gu)?.slice(0,8);
    if (!this.hasChatFts || !words?.length) return [];
    this._ensureChatFtsBackfilled();
    const match = words.map(word => '"' + word + '"*').join(' AND ');
    return this._stmt(`SELECT e.task_id AS id,e.seq, snippet(chat_turns_fts,4,'','','…',18) AS excerpt
      FROM chat_turns_fts JOIN chat_recall_events e ON e.id=chat_turns_fts.rowid
      WHERE chat_turns_fts MATCH ? ORDER BY rank LIMIT 8`).all(match);
  }
  messageText(id, seq) {
    const row = this._stmt('SELECT type,data FROM chat_recall_events WHERE task_id=? AND seq=?').get(id,seq);
    if (!row) return null;
    const event = JSON.parse(row.data);
    return row.type === 'model.response' ? event.data?.response?.text : event.data?.message;
  }
  _writeChatRecallRow(row) {
    const ev = JSON.parse(row.data);
    const text = row.type === 'model.response' ? ev.data?.response?.text : ev.data?.message;
    const clean = String(text || '').replace(/\s+/g, ' ').trim();
    if (clean.length < 4) return;
    this._stmt('INSERT OR REPLACE INTO chat_turns_fts(rowid, task_id, event_seq, role, created_at, content) VALUES(?, ?, ?, ?, ?, ?)')
      .run(row.id, row.task_id, row.seq, row.type === 'model.response' ? 'assistant' : 'user', String(ev.time || ''), clean.slice(0, 6000));
  }
  _indexChatTurnEvent(eventId, type) {
    if (!this.hasChatFts || !['user.message', 'model.response'].includes(type)) return;
    try {
      const row = this._stmt('SELECT * FROM chat_recall_events WHERE id=?').get(eventId);
      if (row) this._writeChatRecallRow(row);
    } catch {
      // Preserve the user's message, but leave a durable repair cursor instead
      // of silently declaring a partially indexed history complete.
      this._restartChatBackfill();
      this.chatRecallStatus = { state: 'degraded', code: 'CHAT_RECALL_INDEX_UNAVAILABLE' };
    }
  }
  removeChatTurnsFromFts(taskId) {
    if (!taskId) return;
    if (this.hasChatFts || this._stmt("SELECT 1 FROM sqlite_master WHERE name='chat_turns_fts'").get()) {
      const condition = this.getLocalState('chatRecallIndex', null)?.version === 2
        ? 'rowid IN (SELECT id FROM events WHERE task_id=?)' : 'task_id=?';
      this._stmt(`DELETE FROM chat_turns_fts WHERE ${condition}`).run(taskId);
    }
  }
  clearChatRecall() {
    clearImmediate(this._chatBackfill);
    this._chatBackfill = null;
    if (this.hasChatFts || this._stmt("SELECT 1 FROM sqlite_master WHERE name='chat_turns_fts'").get()) this.db.exec('DELETE FROM chat_turns_fts');
    this.setLocalState('chatRecallIndex', { version: 2, cursor: 0, complete: false });
    this.chatRecallStatus = { state: 'not_checked' };
  }
  _restartChatBackfill() {
    this.setLocalState('chatRecallIndex', { version: 2, cursor: 0, complete: false });
    this._scheduleChatBackfill();
  }
  _scheduleChatBackfill() {
    if (this.closed || !this.hasChatFts || this._chatBackfill) return;
    this._chatBackfill = setImmediate(() => {
      this._chatBackfill = null;
      this._ensureChatFtsBackfilled();
    });
    this._chatBackfill.unref?.();
  }
  _ensureChatFtsBackfilled() {
    if (!this.hasChatFts || this.closed) return;
    try {
      const state = this.getLocalState('chatRecallIndex', { version: 2, cursor: 0, complete: false });
      if (state.complete) { this.chatRecallStatus = { state: 'healthy' }; return; }
      // Bound each event-loop slice. Persist progress atomically with indexed
      // rows, and key rows by source event ID so live writes/restarts are safe.
      const batch = this._stmt('SELECT id FROM events WHERE id>? ORDER BY id LIMIT 250').all(state.cursor);
      const cursor = Number(batch.at(-1)?.id || state.cursor);
      const complete = batch.length < 250;
      this.transaction(() => {
        const rows = this._stmt(`SELECT v.* FROM chat_recall_events v WHERE v.id>? AND v.id<=?
          AND NOT EXISTS (SELECT 1 FROM chat_turns_fts f WHERE f.rowid=v.id)
          ORDER BY v.id`).all(state.cursor, cursor);
        for (const row of rows) this._writeChatRecallRow(row);
        this.setLocalState('chatRecallIndex', { version: 2, cursor, complete });
      });
      this.chatRecallStatus = { state: complete ? 'healthy' : 'indexing' };
      if (!complete) this._scheduleChatBackfill();
    } catch {
      // No hot retry loop and no private database error in UI/API diagnostics.
      this.chatRecallStatus = { state: 'degraded', code: 'CHAT_RECALL_INDEX_UNAVAILABLE' };
    }
  }
  _appendEvent(taskId, type, data = {}, time = new Date().toISOString()) {
    // Fast path: increment dedicated tasks.event_seq with zero tasks.data JSON parsing or blob rewrite.
    const row = this._stmt('SELECT event_seq FROM tasks WHERE id=?').get(taskId);
    if (!row) throw Object.assign(new Error('Task not found'), { code: 'TASK_NOT_FOUND' });
    const seq = Number(row.event_seq || 0) + 1;
    const event = { taskId, seq, type, time, data };
    const inserted = this._stmt('INSERT INTO events(task_id,seq,type,data) VALUES(?,?,?,?)').run(taskId, seq, type, json(event));
    this._stmt('UPDATE tasks SET event_seq=? WHERE id=?').run(seq, taskId);
    this._indexChatTurnEvent(Number(inserted.lastInsertRowid), type);
    return { id: Number(inserted.lastInsertRowid), ...event };
  }
  appendEvent(taskId, type, data = {}) { return this.transaction(() => this._appendEvent(taskId, type, data)); }
  copyConversationHistory(targetId, events) {
    const types = new Set(['user.message', 'user.messages.applied', 'conversation.rewound', 'model.response', 'code.intent']);
    return this.transaction(() => {
      for (const event of events) if (types.has(event.type))
        this._appendEvent(targetId, event.type, { ...structuredClone(event.data),
          forkSource: { taskId: event.taskId, seq: event.seq } }, event.time);
    });
  }
  updateTask(id, mutate, type, data = {}) {
    let recallChanged = false;
    const result = this.transaction(() => {
      // Load slim task row without LEFT JOINing multi-MB task_snapshots.
      // Attach lazy getters/setters so task_snapshots is ONLY read if mutate() accesses it,
      // and ONLY written if mutate() actually sets/replaces initialSnapshot or importManifest!
      const task = this._getTaskSlim(id);
      if (!task) throw Object.assign(new Error('Task not found'), { code: 'TASK_NOT_FOUND' });
      const recallPolicy = t => json([t.contextMode === 'clean', t.fixtureId, t.crewMember, t.historyExclusions || []]);
      const previousRecallPolicy = recallPolicy(task);
      let initLoaded = Object.hasOwn(task, 'initialSnapshot');
      let initVal = task.initialSnapshot;
      let initDirty = initLoaded; // migrate legacy inline initialSnapshot out of tasks.data if present
      let manifestLoaded = Object.hasOwn(task, 'importManifest');
      let manifestVal = task.importManifest;
      let manifestDirty = manifestLoaded;
      Object.defineProperty(task, 'initialSnapshot', {
        configurable: true,
        enumerable: false,
        get: () => {
          if (!initLoaded) { initVal = this._loadTaskSnapshotField(id, 'initial_snapshot'); initLoaded = true; }
          return initVal;
        },
        set: (v) => { initVal = v; initLoaded = true; initDirty = true; },
      });
      Object.defineProperty(task, 'importManifest', {
        configurable: true,
        enumerable: false,
        get: () => {
          if (!manifestLoaded) { manifestVal = this._loadTaskSnapshotField(id, 'import_manifest'); manifestLoaded = true; }
          return manifestVal;
        },
        set: (v) => { manifestVal = v; manifestLoaded = true; manifestDirty = true; },
      });
      const prevVersion = task.version || 0;
      const updated = mutate(task) || task;
      const returnedDifferent = updated !== task;
      const nextInit = returnedDifferent && Object.hasOwn(updated, 'initialSnapshot') ? updated.initialSnapshot : (initDirty ? initVal : undefined);
      const nextManifest = returnedDifferent && Object.hasOwn(updated, 'importManifest') ? updated.importManifest : (manifestDirty ? manifestVal : undefined);
      updated.id = id;
      updated.version = prevVersion + 1;
      updated.updatedAt = new Date().toISOString();
      const latestSeqRow = this._stmt('SELECT event_seq FROM tasks WHERE id=?').get(id);
      updated.eventSeq = Math.max(Number(updated.eventSeq || 0), Number(latestSeqRow?.event_seq || 0));
      let insertedEventId;
      if (type) {
        const seq = (updated.eventSeq || 0) + 1;
        const payload = typeof data === 'function' ? data(updated) : data;
        const event = { taskId: id, seq, type, time: updated.updatedAt, data: payload };
        insertedEventId = Number(this._stmt('INSERT INTO events(task_id,seq,type,data) VALUES(?,?,?,?)').run(id, seq, type, json(event)).lastInsertRowid);
        updated.eventSeq = seq;
      }
      const { slim } = this._splitTaskForStorage(updated);
      this._stmt('UPDATE tasks SET data=?, event_seq=? WHERE id=?').run(json(slim), Number(updated.eventSeq || 0), id);
      recallChanged = previousRecallPolicy !== recallPolicy(updated);
      if (recallChanged) {
        // Cleanup shares the source update's transaction. A failure leaves the
        // previous owner state visible and retryable, never a false success.
        this.removeChatTurnsFromFts(id);
        this._restartChatBackfill();
      }
      if (insertedEventId) this._indexChatTurnEvent(insertedEventId, type);
      if (nextInit !== undefined || nextManifest !== undefined) {
        this._persistTaskSnapshots(id, nextInit, nextManifest);
      }
      // Return plain object with lazy-safe snapshot access if caller inspects it immediately
      if (nextInit !== undefined) slim.initialSnapshot = nextInit;
      else if (initLoaded && initVal !== undefined) slim.initialSnapshot = initVal;
      else Object.defineProperty(slim, 'initialSnapshot', {
        configurable: true,
        enumerable: false,
        get: () => {
          if (!initLoaded && !this.closed) { initVal = this._loadTaskSnapshotField(id, 'initial_snapshot'); initLoaded = true; }
          return initVal;
        },
      });
      if (nextManifest !== undefined) slim.importManifest = nextManifest;
      else if (manifestLoaded && manifestVal !== undefined) slim.importManifest = manifestVal;
      else Object.defineProperty(slim, 'importManifest', {
        configurable: true,
        enumerable: false,
        get: () => {
          if (!manifestLoaded && !this.closed) { manifestVal = this._loadTaskSnapshotField(id, 'import_manifest'); manifestLoaded = true; }
          return manifestVal;
        },
      });
      return slim;
    });
    if (recallChanged) this.checkpointDeletedData();
    return result;
  }
  getEvents(taskId, after = 0) {
    return this._stmt('SELECT id,data FROM events WHERE task_id=? AND seq>? ORDER BY seq').all(taskId, Number(after) || 0).map(readEvent).filter(Boolean);
  }
  getRecentEvents(taskId, limit = 80) {
    const count = Math.max(1, Math.min(1000, Math.trunc(limit) || 80));
    return this._stmt('SELECT id,data FROM events WHERE task_id=? ORDER BY seq DESC LIMIT ?').all(taskId, count).reverse().map(readEvent).filter(Boolean);
  }
  /** Everything after `seq`, oldest first. Keeps the newest `limit` if there are more. */
  getEventsAfter(taskId, seq = 0, limit = 4000) {
    return this._stmt('SELECT id,data FROM events WHERE task_id=? AND seq>? ORDER BY seq DESC LIMIT ?').all(taskId, seq, limit).reverse().map(readEvent).filter(Boolean);
  }
  getTimelineEvents(taskId, recentLimit = 200, messageLimit = 120) {
    const recent = this.getRecentEvents(taskId, recentLimit);
    const msgCap = Math.max(1, Math.min(500, Math.trunc(messageLimit) || 120));
    const convoRows = this._stmt(`SELECT id,data FROM events WHERE task_id=? AND (
      type IN ('user.message','user.messages.applied','model.interrupted','conclave.completed','advisor.interjection','task.created')
      OR (
        type='model.response'
        AND CASE WHEN json_valid(data) THEN coalesce(json_extract(data,'$.data.superseded'),0)=0
        AND length(trim(coalesce(json_extract(data,'$.data.response.text'),json_extract(data,'$.data.text'),'')))>0 END
      )
    ) ORDER BY seq DESC LIMIT ?`).all(taskId, msgCap);
    const bySeq = new Map();
    for (const row of convoRows) {
      const ev = readEvent(row);
      if (!ev) continue;
      bySeq.set(ev.seq ?? ev.id, ev);
    }
    for (const ev of recent) bySeq.set(ev.seq ?? ev.id, ev);
    return [...bySeq.values()].sort((a, b) => (a.seq ?? a.id) - (b.seq ?? b.id));
  }
  // Worker conversations live in the existing task journal. Keep them out of the hot Stage poll.
  getConclaveTurns(taskId, runId, role, before = 0, limit = 24) {
    return this._stmt(`SELECT seq,data FROM events WHERE task_id=? AND seq < ?
      AND type IN ('subagent.completed','conclave.worker_paused','conclave.delegated','conclave.steered')
      AND json_extract(data,'$.data.conclaveRunId')=? AND json_extract(data,'$.data.role')=?
      ORDER BY seq DESC LIMIT ?`).all(taskId, before || Number.MAX_SAFE_INTEGER, runId, role, limit)
      .reverse().map(row => JSON.parse(row.data));
  }
  latestModelResponse(taskId, { forRecall = false } = {}) {
    const row = this._stmt(`SELECT CASE WHEN json_valid(data) THEN json_extract(data,'$.data.response') END AS reply FROM ${forRecall ? 'chat_recall_events' : 'events'}
      WHERE task_id=? AND type='model.response'
      AND CASE WHEN json_valid(data) THEN coalesce(json_extract(data,'$.data.superseded'),0)=0 END ORDER BY seq DESC LIMIT 1`).get(taskId);
    return row?.reply ? JSON.parse(row.reply) : null;
  }
  searchEvents(taskId, { query = '', afterSeq = 0, limit = 10 } = {}) {
    // Search only this task. Exclude retrieval traffic so earlier excerpts do not
    // recursively become the principal search results.
    const rows = this._stmt(`WITH portable AS (
      SELECT id, seq, ${portableEventJsonSql} AS data FROM events
      WHERE task_id=? AND seq>? AND (?='' OR instr(lower(data),lower(?))>0)
      AND instr(data,'"name":"task.history"')=0
    ) SELECT id, seq, json_extract(data,'$.type') AS type,
      json_extract(data,'$.time') AS time, length(data) AS total_chars,
      CASE WHEN ?='' THEN 1 ELSE MAX(1,instr(lower(data),lower(?))-120) END AS snippet_start,
      substr(data,CASE WHEN ?='' THEN 1 ELSE MAX(1,instr(lower(data),lower(?))-120) END,1600) AS snippet
      FROM portable WHERE (?='' OR instr(lower(data),lower(?))>0)
      ORDER BY seq LIMIT ?`).all(taskId, afterSeq, query, query, query, query, query, query, query, query, limit + 1);
    const events = [];
    let bytes = 0;
    for (const row of rows.slice(0, limit)) {
      let snippet = row.snippet;
      const event = { id: Number(row.id), seq: Number(row.seq), type: row.type, time: row.time, snippet, snippetStart: row.snippet_start - 1, totalChars: row.total_chars, truncated: row.snippet_start > 1 || [...snippet].length < row.total_chars };
      // A single result must fit even if the source is multibyte text.
      while (Buffer.byteLength(JSON.stringify(event)) > 4096 && snippet.length > 128) { snippet = snippet.slice(0, Math.floor(snippet.length * 0.75)); event.snippet = snippet; event.truncated = true; }
      const itemBytes = Buffer.byteLength(JSON.stringify(event));
      if (bytes + itemBytes > 14 * 1024 && events.length) break;
      events.push(event); bytes += itemBytes;
    }
    // Keep the byte guard above for multibyte text. Never let the context
    // builder replace the whole page with a truncation notice.
    const page = { ok: true, events, nextAfterSeq: events.at(-1)?.seq ?? afterSeq, hasMore: rows.length > events.length, truncated: rows.length > events.length || events.some(event => event.truncated), excludedRetrievalTraffic: true };
    while (events.length > 1 && json(page).length > TOOL_RESULT_CHAR_LIMIT) {
      events.pop();
      page.nextAfterSeq = events.at(-1).seq;
      page.hasMore = true;
      page.truncated = true;
    }
    return page;
  }
  searchPastConversations({ query = '', excludeTaskId = null, limit = 12, maxExcerptChars = 480, nowMs = Date.now() } = {}) {
    const cap = Math.max(1, Math.min(20, Math.trunc(Number(limit) || 12)));
    const excerptCap = Math.max(120, Math.min(1000, Math.trunc(Number(maxExcerptChars) || 480)));
    const temporal = parseTemporalFilter(query, nowMs);
    if (temporal && !(temporal.afterMs < temporal.beforeMs)) return [];
    const windowStart = temporal && new Date(temporal.afterMs).toISOString();
    const windowEnd = temporal && new Date(temporal.beforeMs).toISOString();
    const cleanedQuery = temporal ? String(query || '').toLowerCase().replace(temporal.label, ' ') : String(query || '');
    const STOP = new Set([
      'the', 'and', 'for', 'that', 'this', 'with', 'from', 'have', 'your', 'about', 'what', 'when',
      'where', 'which', 'would', 'could', 'should', 'just', 'into', 'more', 'some', 'than', 'then',
      'them', 'they', 'were', 'been', 'will', 'make', 'like', 'also', 'only', 'very', 'please',
      'help', 'can', 'you', 'our', 'are', 'not', 'but', 'how', 'why', 'who', 'all', 'any', 'its',
      'out', 'use', 'did', 'does', 'was', 'has', 'had', 'get', 'got', 'now', 'see', 'try', 'let',
      'today', 'yesterday', 'week', 'month', 'days', 'hours', 'last', 'past',
    ]);
    const rawTokens = cleanedQuery
      .toLowerCase()
      .replace(/[^\p{L}\p{N}_/-]+/gu, ' ')
      .split(/\s+/)
      .filter(w => w.length >= 3 && !STOP.has(w));
    const tokens = [...new Set(rawTokens)].slice(0, 12);
    if (!tokens.length && !temporal && cleanedQuery.trim()) return [];
    const summaries = this.listTaskSummaries();
    const eligible = new Map();
    for (const s of summaries) {
      if (!s || !s.id || s.id === excludeTaskId || s.fixtureId || s.crewMember || s.contextMode === 'clean') continue;
      eligible.set(s.id, s);
    }
    if (!eligible.size) return [];

    const formatAge = iso => {
      const ms = Date.parse(iso || '');
      if (!Number.isFinite(ms)) return '';
      const diffMin = Math.max(0, Math.round((nowMs - ms) / 60000));
      if (diffMin < 60) return diffMin <= 1 ? 'just now' : `${diffMin}m ago`;
      const diffHr = Math.round(diffMin / 60);
      if (diffHr < 24) return `${diffHr}h ago`;
      const diffDay = Math.round(diffHr / 24);
      return diffDay === 1 ? 'yesterday' : `${diffDay}d ago`;
    };
    const extractSummaryText = s => {
      if (typeof s.workingSummary === 'string') return s.workingSummary;
      const sem = s.workingSummary?.semantic;
      if (!sem || typeof sem !== 'object') return s.workingSummary?.summary || '';
      const parts = [];
      if (typeof sem.goalAndState === 'string' && sem.goalAndState.trim()) parts.push(sem.goalAndState.trim());
      if (Array.isArray(sem.decisions) && sem.decisions.length) parts.push(`Decisions: ${sem.decisions.slice(0, 3).join('; ')}`);
      return parts.join(' · ');
    };
    const scoreField = (text, weight) => {
      if (!text || !tokens.length) return 0;
      const hay = String(text).toLowerCase();
      let hits = 0;
      for (const tok of tokens) {
        if (hay.includes(tok)) hits += 1;
      }
      if (!hits) return 0;
      return weight * (hits / Math.sqrt(tokens.length));
    };

    // Bounded BM25 candidate retrieval; source eligibility is maintained in the
    // same transaction as history changes. Recheck current metadata/ranges on
    // the small result set instead of joining every FTS match to its event JSON.
    const eventHitsByTask = new Map();
    if (tokens.length) {
      if (this.hasChatFts) {
        this._ensureChatFtsBackfilled();
        const ftsTerms = tokens.slice(0, 8).map(t => `"${t.replace(/"/g, '')}"`);
        const ftsExpr = ftsTerms.join(' OR ');
        try {
          const rows = this._stmt(`
            SELECT task_id, event_seq, created_at, content, bm25(chat_turns_fts) AS rank
            FROM chat_turns_fts WHERE chat_turns_fts MATCH ? AND task_id != ?
            ${temporal ? 'AND created_at >= ? AND created_at < ?' : ''}
            ORDER BY rank ASC LIMIT 120
          `).all(ftsExpr, excludeTaskId || '', ...(temporal ? [windowStart, windowEnd] : []));
          for (const row of rows) {
            const source = eligible.get(row.task_id);
            if (!source || !isHistoryEventActive(source, row.event_seq)) continue;
            const clean = String(row.content || '').replace(/\s+/g, ' ').trim();
            if (!clean) continue;
            const prev = eventHitsByTask.get(row.task_id) || { hits: 0, bm25Boost: 0, snippet: '' };
            prev.hits += 1;
            if (!prev.time) prev.time = row.created_at;
            const bm25Score = Number.isFinite(row.rank) ? 1 + Math.min(3.5, Math.abs(row.rank)) : 1.0;
            prev.bm25Boost = Math.max(prev.bm25Boost, bm25Score);
            if (!prev.snippet) {
              const lower = clean.toLowerCase();
              let idx = -1;
              for (const tok of tokens) {
                const pos = lower.indexOf(tok);
                if (pos >= 0 && (idx < 0 || pos < idx)) idx = pos;
              }
              const start = idx > 60 ? Math.max(0, idx - 60) : 0;
              prev.snippet = (start > 0 ? '…' : '') + clean.slice(start, start + excerptCap);
            }
            eventHitsByTask.set(row.task_id, prev);
          }
        } catch { this.chatRecallStatus = { state: 'degraded', code: 'CHAT_RECALL_INDEX_UNAVAILABLE' }; }
      }
      if (!this.hasChatFts || this.chatRecallStatus.state === 'degraded') {
        const probeTokens = [...tokens].sort((a, b) => b.length - a.length).slice(0, 4);
        for (const tok of probeTokens) {
          try {
            const rows = this._stmt(`
              SELECT task_id, time, text FROM (
                SELECT task_id, json_extract(data, '$.time') AS time,
                  CASE type WHEN 'model.response' THEN json_extract(data, '$.data.response.text')
                    ELSE json_extract(data, '$.data.message') END AS text
                FROM chat_recall_events WHERE task_id != ?
                ORDER BY id DESC LIMIT 3000
              )
              WHERE instr(lower(text), ?) > 0
              ${temporal ? 'AND time >= ? AND time < ?' : ''}
              LIMIT 80
            `).all(excludeTaskId || '', tok, ...(temporal ? [windowStart, windowEnd] : []));
            for (const row of rows) {
              if (!eligible.has(row.task_id)) continue;
              const clean = String(row.text || '').replace(/\s+/g, ' ').trim();
              if (!clean) continue;
              const prev = eventHitsByTask.get(row.task_id) || { hits: 0, bm25Boost: 0, snippet: '' };
              prev.hits += 1;
              if (!prev.time) prev.time = row.time;
              if (!prev.snippet) {
                const idx = clean.toLowerCase().indexOf(tok);
                const start = idx > 60 ? Math.max(0, idx - 60) : 0;
                prev.snippet = (start > 0 ? '…' : '') + clean.slice(start, start + excerptCap);
              }
              eventHitsByTask.set(row.task_id, prev);
            }
          } catch {}
        }
      }
    }

    // A missing dated match is a miss. Never widen the owner's time window.
    const scored = [];
    for (const [id, s] of eligible) {
      const evHit = eventHitsByTask.get(id);
      const chatTime = s.lastMessageAt || s.updatedAt || s.createdAt;
      const chatMs = Date.parse(chatTime || '');
      const inRange = !temporal || (chatMs >= temporal.afterMs && chatMs < temporal.beforeMs);
      if (!inRange && !evHit) continue;
      const matchedAt = temporal && evHit ? evHit.time : chatTime;
      const ts = Date.parse(matchedAt || '');
      const title = typeof s.title === 'string' ? s.title.trim() : '';
      const objective = inRange && typeof s.objective === 'string' ? s.objective.replace(/\s+/g, ' ').trim() : '';
      const digest = !inRange ? '' : extractSummaryText(s).replace(/\s+/g, ' ').trim();
      const project = s.sourcePath ? (String(s.sourcePath).split(/[\\/]+/).filter(Boolean).pop() || '') : '';
      const followupText = inRange && Array.isArray(s.followups)
        ? s.followups.slice(-5).map(f => String(f?.message || '')).join(' ')
        : '';
      let score = 0;
      if (tokens.length) {
        score += scoreField(title, 3.2);
        score += scoreField(digest, 2.5);
        score += scoreField(objective, 2.2);
        score += scoreField(followupText, 1.8);
        score += scoreField(project, 1.6);
        if (evHit) score += Math.min(4.5, (evHit.bm25Boost || 0) + evHit.hits * 0.85);
        if (score <= 0) continue;
      } else {
        score = 1;
      }
      const ageDays = Number.isFinite(ts) ? Math.max(0, (nowMs - ts) / 86400000) : 30;
      const recency = 1 + (0.35 / (1 + ageDays / 14));
      scored.push({
        id,
        title: (title || objective || 'Untitled chat').slice(0, 90),
        age: formatAge(matchedAt),
        project,
        score: Math.round(score * recency * 1000) / 1000,
        objective: objective.slice(0, 200),
        digest: digest.slice(0, 320),
        matchedSnippet: evHit?.snippet || '',
      });
    }
    scored.sort((a, b) => b.score - a.score);
    const top = scored.slice(0, cap);
    return top.map(item => {
      let excerpt = item.matchedSnippet;
      if (!excerpt && !temporal) {
        try {
          const reply = this.latestModelResponse(item.id, { forRecall: true });
          const replyText = String(reply?.text || '').replace(/\s+/g, ' ').trim();
          if (replyText) excerpt = replyText.slice(0, excerptCap);
        } catch {}
      }
      return {
        id: item.id,
        title: item.title,
        age: item.age,
        ...(item.project ? { project: item.project } : {}),
        score: item.score,
        ...(item.digest ? { digest: item.digest } : (item.objective ? { digest: item.objective } : {})),
        ...(excerpt ? { excerpt: excerpt.slice(0, excerptCap) } : {}),
      };
    });
  }
  getOperation(id) { return parse(this._stmt('SELECT data FROM operations WHERE id=?').get(id)); }
  getCrew(id) { return parse(this._stmt('SELECT data FROM crews WHERE id=?').get(id)); }
  latestCrew(parentId) { return parse(this._stmt('SELECT data FROM crews WHERE parent_id=? ORDER BY rowid DESC LIMIT 1').get(parentId)); }
  listCrews() { return this._stmt('SELECT data FROM crews ORDER BY rowid').all().map(safeParse).filter(Boolean); }
  listCrewsForParent(parentId) { return this._stmt('SELECT data FROM crews WHERE parent_id=? ORDER BY rowid').all(parentId).map(safeParse).filter(Boolean); }
  _writeCrew(crew) {
    crew.updatedAt = new Date().toISOString();
    this._stmt('INSERT INTO crews(id,parent_id,data) VALUES(?,?,?) ON CONFLICT(id) DO UPDATE SET data=excluded.data').run(crew.id, crew.parentId, json(crew));
    return crew;
  }
  _writeTask(task) {
    task.version = (task.version || 0) + 1; task.updatedAt = new Date().toISOString();
    const { slim } = this._splitTaskForStorage(task);
    this._stmt('UPDATE tasks SET data=?, event_seq=? WHERE id=?').run(json(slim), Number(task.eventSeq || 0), task.id);
    return task;
  }
  putCrew(crew, eventType) {
    return this.transaction(() => {
      this._writeCrew(crew);
      if (eventType) this._appendEvent(crew.parentId, eventType, { crewId: crew.id, status: crew.status, phase: crew.phase, calls: crew.calls, error: crew.error || null });
      return crew;
    });
  }
  reserveCrewCall(taskId, epoch, data) {
    return this.transaction(() => {
      const child = this.requireTask(taskId), crew = this.getCrew(child.crewMember?.runId);
      const parent = crew && this.requireTask(crew.parentId);
      const fail = (code, message) => { throw Object.assign(new Error(message), { code }); };
      if (!crew || !['running','verifying'].includes(crew.status) || child.epoch !== epoch || !['running','recovering','verifying'].includes(child.status) || parent.epoch !== crew.parentEpoch || !Object.values(crew.members).includes(child.id)) fail('STALE_RUN', 'Crew no longer owns this worker.');
      if (Date.now() >= crew.deadlineAt) fail('CREW_DEADLINE', 'Crew time limit reached.');
      if (crew.calls >= crew.maxCalls || parent.calls >= parent.policy.maxCalls || child.calls >= child.policy.maxCalls) fail('CREW_BUDGET', 'Crew call budget exhausted.');
      child.calls += 1; child.status = 'running'; child.lastSnapshotHash = data.snapshotHash;
      if (child.routing) delete child.routing.pendingRetry;
      parent.calls += 1; crew.calls += 1;
      this._writeTask(child); this._writeTask(parent); this._writeCrew(crew);
      this._appendEvent(child.id, 'model.request', { ...data, call: child.calls, crewId: crew.id });
      this._appendEvent(parent.id, 'crew.call', { crewId: crew.id, workerId: child.id, role: child.crewMember.role, providerId: child.providerId, calls: crew.calls, totalCalls: parent.calls });
      return this.getTask(child.id);
    });
  }
  reserveCrewSubagentCall(taskId) {
    return this.transaction(() => {
      const child = this.getTask(taskId);
      if (!child?.crewMember) return false;
      const crew = this.getCrew(child.crewMember.runId);
      const parent = crew && this.getTask(crew.parentId);
      if (!crew || !parent || !['running', 'verifying'].includes(crew.status) || parent.epoch !== crew.parentEpoch || !Object.values(crew.members).includes(child.id)) return false;
      if (Date.now() >= crew.deadlineAt) return false;
      if (crew.calls >= crew.maxCalls || parent.calls >= parent.policy.maxCalls || child.calls >= child.policy.maxCalls) return false;
      child.calls += 1;
      parent.calls += 1;
      crew.calls += 1;
      this._writeTask(child);
      this._writeTask(parent);
      this._writeCrew(crew);
      return true;
    });
  }
  recordProviderDelay(taskId, providerKeys, retryAt) {
    const keys = Array.isArray(providerKeys) ? providerKeys : [providerKeys];
    return this.transaction(() => {
      const task = this.requireTask(taskId);
      const targets = [task, ...(task.crewMember ? [this.requireTask(task.crewMember.parentId)] : [])];
      for (const target of targets) {
        target.providerNotBefore ||= {};
        for (const providerKey of keys) {
          target.providerNotBefore[providerKey] = Math.max(target.providerNotBefore[providerKey] || 0, retryAt);
        }
        this._writeTask(target);
        for (const providerKey of keys) {
          this._appendEvent(target.id, 'provider.wait_recorded', { providerKey, retryAt: target.providerNotBefore[providerKey], workerId: task.id });
        }
      }
      return this.getTask(taskId);
    });
  }
  reserveCrewRecovery(taskId) {
    return this.transaction(() => {
      const child = this.requireTask(taskId), crew = this.getCrew(child.crewMember?.runId);
      if (!crew || !['running','verifying'].includes(crew.status) || Date.now() >= crew.deadlineAt) return false;
      const parent = this.requireTask(crew.parentId);
      if (parent.epoch !== crew.parentEpoch || crew.recoveries >= crew.maxRecoveries || parent.recoveries >= parent.policy.maxAttempts) return false;
      parent.recoveries += 1; crew.recoveries += 1;
      this._writeTask(parent); this._writeCrew(crew);
      this._appendEvent(parent.id, 'crew.recovery', { crewId: crew.id, workerId: child.id, recoveries: crew.recoveries });
      return true;
    });
  }
  adoptCrew(crewId, workspace, verification) {
    return this.transaction(() => {
      const crew = this.getCrew(crewId);
      if (!crew) throw Object.assign(new Error('Crew not found.'), { code: 'CREW_STALE_PARENT' });
      const parent = this.requireTask(crew.parentId);
      if (parent.workspaceMode === 'live_ro') throw Object.assign(new Error('Cannot adopt crew candidate into a read-only live workspace.'), { code: 'WORKSPACE_READ_ONLY', boundaryCategory: 'workspace_scope' });
      if (crew.status !== 'applying' || parent.epoch !== crew.parentEpoch || parent.workspace !== crew.originalWorkspace || parent.contractVersion !== crew.contractVersion) throw Object.assign(new Error('Task changed before candidate adoption.'), { code: 'CREW_STALE_PARENT' });
      parent.workspace = workspace;
      if (parent.workspaceMode === 'live_rw') { parent.workspaceMode = 'copy'; delete parent.workspaceIdentity; }
      parent.epoch += 1; parent.status = 'completed'; parent.completionKind = 'verified';
      parent.verification = verification; parent.blocker = null; parent.completedAt = new Date().toISOString();
      delete parent.acceptedSnapshotHash;
      crew.status = 'applied'; crew.phase = 'done'; crew.adoptedWorkspace = workspace; crew.appliedAt = parent.completedAt;
      this._writeTask(parent); this._writeCrew(crew);
      this._appendEvent(parent.id, 'crew.applied', { crewId, snapshotHash: verification.snapshotHash, previousWorkspace: crew.originalWorkspace, workspace, completionKind: 'verified' });
      return this.getTask(parent.id);
    });
  }
  _sourceWithBackup(record) {
    if (!record) return record;
    const backup = safeParse(this._stmt('SELECT data FROM source_application_backups WHERE id=?').get(record.id));
    if (Array.isArray(backup)) {
      const byPath = new Map(backup.map(file => [file.path, file]));
      record.files = record.files.map(file => {
        const entry = byPath.get(file.path);
        return entry ? { ...file, before: entry.before, after: entry.after } : file;
      });
    }
    return record;
  }
  getSourceApplication(id) { return this._sourceWithBackup(parse(this._stmt('SELECT data FROM source_applications WHERE id=?').get(id))); }
  getSourceApplications(taskId) {
    return this.getSourceApplicationSummaries(taskId).map(record => this._sourceWithBackup(record));
  }
  getSourceApplicationSummaries(taskId) {
    return (taskId ? this._stmt('SELECT data FROM source_applications WHERE task_id=? ORDER BY rowid').all(taskId) : this._stmt('SELECT data FROM source_applications ORDER BY rowid').all()).map(parse);
  }
  putSourceApplication(application, eventType) {
    return this.transaction(() => {
      // Commit the immutable originals once. Updating progress or polling the
      // receipt must not rewrite or load every source file on every step.
      const hasContentPayload = Array.isArray(application.files) && application.files.some(f => Object.hasOwn(f, 'before') || Object.hasOwn(f, 'after'));
      if (hasContentPayload && !this._stmt('SELECT id FROM source_application_backups WHERE id=?').get(application.id)) {
        this._stmt('INSERT INTO source_application_backups(id,data) VALUES(?,?)').run(application.id, json(application.files.map(({ path, before, after }) => ({ path, before, after }))));
      }
      const metadata = { ...application, files: application.files.map(({ before, after, observed, ...file }) => ({ ...file, ...(observed ? { observed: { hash: observed.hash, mode: observed.mode, identity: observed.identity, parents: observed.parents } } : {}) })) };
      this._stmt('INSERT INTO source_applications(id,task_id,data) VALUES(?,?,?) ON CONFLICT(id) DO UPDATE SET data=excluded.data').run(application.id, application.taskId, json(metadata));
      if (eventType) this._appendEvent(application.taskId, eventType, { applicationId: application.id, status: application.status, files: application.files.map(({ path, state }) => ({ path, state })), error: application.error || null });
      return application;
    });
  }
  getLocalState(key, fallback = undefined) {
    const value = safeParse(this._stmt('SELECT data FROM local_state WHERE key=?').get(String(key)));
    return value === undefined ? fallback : value;
  }
  nativeSessionTaskIds(cwd) {
    // Query just IDs when the owner opens folder history. No task snapshots.
    return this._stmt(`SELECT t.id FROM local_state l JOIN tasks t
      ON t.id=substr(l.key,length('nativeSessions:')+1) WHERE l.key GLOB 'nativeSessions:*'
      AND json_extract(t.data,'$.workspace')=? AND l.data!='[]'
      ORDER BY t.rowid DESC LIMIT 50`).all(cwd).map(row => row.id);
  }
  clearNativeSessions(taskId) {
    if (taskId) this._stmt('DELETE FROM local_state WHERE key=?').run('nativeSessions:' + taskId);
    else this._stmt("DELETE FROM local_state WHERE key GLOB 'nativeSessions:*'").run();
  }
  setLocalState(key, value) {
    return this.transaction(() => {
      this._stmt('INSERT INTO local_state(key,data) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET data=excluded.data').run(String(key), json(value));
      return value;
    });
  }
  getLearning() { return safeParse(this._stmt("SELECT data FROM local_state WHERE key='learning'").get()) || emptyLearning(); }
  recordLearning(key, observations = [], noteIds = []) {
    return this.transaction(() => {
      if (this._stmt('SELECT key FROM learned_events WHERE key=?').get(key)) return this.getLearning();
      const learning = applyObservations(this.getLearning(), observations, noteIds);
      this._stmt("INSERT INTO local_state(key,data) VALUES('learning',?) ON CONFLICT(key) DO UPDATE SET data=excluded.data").run(json(learning));
      this._stmt('INSERT INTO learned_events(key) VALUES(?)').run(key);
      return learning;
    });
  }
  recordStrategyLearning(key, observation) {
    return this.transaction(() => {
      if (this._stmt('SELECT key FROM learned_events WHERE key=?').get(key)) return this.getLearning();
      const learning = applyStrategyObservation(this.getLearning(), observation);
      this._stmt("INSERT INTO local_state(key,data) VALUES('learning',?) ON CONFLICT(key) DO UPDATE SET data=excluded.data").run(json(learning));
      this._stmt('INSERT INTO learned_events(key) VALUES(?)').run(key);
      return learning;
    });
  }
  recordRefusalPattern(pattern) {
    return this.transaction(() => {
      const learning = applyLearnedRefusalPattern(this.getLearning(), pattern);
      this._stmt("INSERT INTO local_state(key,data) VALUES('learning',?) ON CONFLICT(key) DO UPDATE SET data=excluded.data").run(json(learning));
      return learning;
    });
  }
  deleteRefusalPattern(signature = null) {
    return this.transaction(() => {
      const learning = removeLearnedRefusalPattern(this.getLearning(), signature);
      this._stmt("INSERT INTO local_state(key,data) VALUES('learning',?) ON CONFLICT(key) DO UPDATE SET data=excluded.data").run(json(learning));
      return learning;
    });
  }
  setModelPreference(providerId, signal, domain = null) {
    return this.transaction(() => {
      let learning = applyModelPreference(this.getLearning(), { providerId, signal });
      if (domain && (signal === 'pin' || signal === 'demote')) {
        learning = applyDomainOutcome(learning, { domain, providerId, outcome: signal === 'pin' ? 'prefer' : 'demote' });
      }
      this._stmt("INSERT INTO local_state(key,data) VALUES('learning',?) ON CONFLICT(key) DO UPDATE SET data=excluded.data").run(json(learning));
      return learning;
    });
  }
  recordDomainOutcome(outcome) {
    return this.transaction(() => {
      const learning = applyDomainOutcome(this.getLearning(), outcome);
      this._stmt("INSERT INTO local_state(key,data) VALUES('learning',?) ON CONFLICT(key) DO UPDATE SET data=excluded.data").run(json(learning));
      return learning;
    });
  }
  resetDomainElo() {
    return this.transaction(() => {
      const learning = { ...this.getLearning(), domainElo: {}, updatedAt: new Date().toISOString() };
      this._stmt("INSERT INTO local_state(key,data) VALUES('learning',?) ON CONFLICT(key) DO UPDATE SET data=excluded.data").run(json(learning));
      return learning;
    });
  }
  resetLearning() {
    return this.transaction(() => {
      this._stmt("DELETE FROM local_state WHERE key='learning'").run();
      this._stmt('DELETE FROM learned_events').run();
      return this.getLearning();
    });
  }
  _setOpsCache(taskId, list) {
    if (this._opsCache.has(taskId)) this._opsCache.delete(taskId);
    this._opsCache.set(taskId, Object.freeze(list));
    if (this._opsCache.size > 6) {
      const oldest = this._opsCache.keys().next().value;
      if (oldest !== undefined) this._opsCache.delete(oldest);
    }
  }
  getOperations(taskId) {
    const cached = this._opsCache.get(taskId);
    if (cached) {
      this._opsCache.delete(taskId);
      this._opsCache.set(taskId, cached);
      return cached;
    }
    const list = this._stmt('SELECT data FROM operations WHERE task_id=? ORDER BY rowid').all(taskId).map(parse);
    this._setOpsCache(taskId, list);
    return this._opsCache.get(taskId);
  }
  getRecentOperations(taskId, limit = 100) {
    const n = Math.max(1, Math.min(2000, Number(limit) || 100));
    const cached = this._opsCache.get(taskId);
    if (cached) return cached.slice(-n);
    return this._stmt('SELECT data FROM operations WHERE task_id=? ORDER BY rowid DESC LIMIT ?').all(taskId, n).reverse().map(parse);
  }
  hasUnresolvedOperations(taskId) {
    const cached = this._opsCache.get(taskId);
    if (cached) return cached.some(op => !['succeeded', 'failed'].includes(op.status));
    return Boolean(this._stmt("SELECT 1 FROM operations WHERE task_id=? AND json_extract(data,'$.status') NOT IN ('succeeded','failed') LIMIT 1").get(taskId));
  }
  putOperation(operation, eventType, eventData) {
    const serialized = json(operation);
    const result = this.transaction(() => {
      this._stmt('INSERT INTO operations(id,task_id,data) VALUES(?,?,?) ON CONFLICT(id) DO UPDATE SET data=excluded.data').run(operation.id, operation.taskId, serialized);
      if (eventType) this._appendEvent(operation.taskId, eventType, eventData || { operationId: operation.id, name: operation.name, status: operation.status });
      return operation;
    });
    const cached = this._opsCache.get(operation.taskId);
    if (cached) {
      const copy = JSON.parse(serialized);
      const idx = cached.findIndex(op => op.id === copy.id);
      const next = idx >= 0 ? cached.with(idx, copy) : [...cached, copy];
      this._setOpsCache(operation.taskId, next);
    }
    return result;
  }
  deletePreparedOperation(id) {
    const result = this.transaction(() => {
      this._stmt("DELETE FROM operations WHERE id=? AND json_extract(data,'$.status')='prepared'").run(id);
    });
    this._opsCache.clear();
    return result;
  }
  _purgeSingleTaskRows(taskId) {
    this._opsCache.delete(taskId);
    this._stmt('DELETE FROM workspace_turns WHERE task_id=?').run(taskId);
    this._stmt("DELETE FROM workspace_imports WHERE kind='chat' AND ref=?").run(taskId);
    this.removeChatTurnsFromFts(taskId);
    const apps = this._stmt('SELECT id FROM source_applications WHERE task_id=?').all(taskId);
    for (const row of apps) {
      this._stmt('DELETE FROM source_application_backups WHERE id=?').run(row.id);
    }
    this._stmt('DELETE FROM source_applications WHERE task_id=?').run(taskId);
    this._stmt('DELETE FROM crews WHERE parent_id=?').run(taskId);
    this._stmt('DELETE FROM operations WHERE task_id=?').run(taskId);
    this._stmt('DELETE FROM events WHERE task_id=?').run(taskId);
    this._snapshotCache.delete(taskId);
    this._releaseContents(taskId);
    this._stmt('DELETE FROM task_snapshots WHERE task_id=?').run(taskId);
    this._stmt('DELETE FROM tasks WHERE id=?').run(taskId);
  }
  purgeTask(taskId) {
    const result = this.transaction(() => {
      const task = this.getTask(taskId);
      if (!task) return { deleted: false, task: null };
      // Recursively purge any child crew worker tasks so transcripts never orphan in SQLite.
      const children = this._stmt("SELECT id FROM tasks WHERE CASE WHEN json_valid(data) THEN json_extract(data,'$.crewMember.parentId') END=?").all(taskId);
      for (const child of children) {
        if (child?.id && child.id !== taskId) this._purgeSingleTaskRows(child.id);
      }
      this._purgeSingleTaskRows(taskId);
      const safeArtId = String(taskId || '').replace(/[^a-zA-Z0-9._-]/g, '');
      if (safeArtId && safeArtId !== '.' && safeArtId !== '..' && this.dataDir) {
        try { rmSync(join(this.dataDir, 'artifacts', safeArtId), { recursive: true, force: true }); } catch {}
      }
      return { deleted: true, task };
    });
    if (result.deleted) this.checkpointDeletedData();
    return result;
  }
  /** Chats whose saved data cannot be read. They are in no list, so only Delete saved data reaches them. */
  purgeDamagedTasks() {
    return this.transaction(() => {
      const ids = this._stmt('SELECT id FROM tasks WHERE NOT json_valid(data)').all().map(row => row.id);
      for (const id of ids) this._purgeSingleTaskRows(id);
      return ids.length;
    });
  }
  checkpointDeletedData() {
    if (this.closed || this._txDepth > 0) return false;
    // Best effort when another reader holds a snapshot. This clears the active
    // DB/WAL, not filesystem snapshots, backups or SSD historical blocks.
    try {
      const result = this._stmt('PRAGMA wal_checkpoint(TRUNCATE)').get();
      return Number(result?.busy) === 0;
    } catch { return false; }
  }
  shredAndCompact() {
    if (this.closed) return false;
    try {
      this._opsCache.clear();
      const checkpointed = this.checkpointDeletedData();
      this.db.exec('VACUUM');
      this.mutationVersion += 1;
      return this.checkpointDeletedData() && checkpointed;
    } catch { return false; }
  }
  listScheduledJobs() {
    return this._stmt('SELECT data FROM scheduled_jobs ORDER BY rowid DESC').all().map(safeParse).filter(Boolean);
  }
  getScheduledJob(id) {
    return safeParse(this._stmt('SELECT data FROM scheduled_jobs WHERE id=?').get(id));
  }
  putScheduledJob(job) {
    return this.transaction(() => {
      this._stmt('INSERT INTO scheduled_jobs(id,data) VALUES(?,?) ON CONFLICT(id) DO UPDATE SET data=excluded.data').run(job.id, json(job));
      return job;
    });
  }
  deleteScheduledJob(id) {
    return this.transaction(() => {
      this._stmt('DELETE FROM scheduled_runs WHERE job_id=?').run(id);
      this._stmt("DELETE FROM workspace_imports WHERE kind='schedule' AND ref=?").run(id);
      this._stmt('DELETE FROM scheduled_jobs WHERE id=?').run(id);
      return true;
    });
  }
  listScheduledRuns(jobId, limit = 25) {
    const cap = Math.max(1, Math.min(200, Number(limit) || 25));
    return this._stmt('SELECT data FROM scheduled_runs WHERE job_id=? ORDER BY started_at DESC, rowid DESC LIMIT ?').all(jobId, cap).map(safeParse).filter(Boolean);
  }
  putScheduledRun(run) {
    return this.transaction(() => {
      this._stmt('INSERT INTO scheduled_runs(id,job_id,started_at,data) VALUES(?,?,?,?) ON CONFLICT(id) DO UPDATE SET started_at=excluded.started_at, data=excluded.data').run(run.id, run.jobId, run.startedAt || new Date().toISOString(), json(run));
      this._stmt('DELETE FROM scheduled_runs WHERE job_id=? AND id NOT IN (SELECT id FROM scheduled_runs WHERE job_id=? ORDER BY started_at DESC, rowid DESC LIMIT 200)').run(run.jobId, run.jobId);
      return run;
    });
  }
  close() { if (!this.closed) { clearImmediate(this._chatBackfill); this._chatBackfill = null; try { this._opsCache?.clear(); this._snapshotCache?.clear(); this._stmts?.clear(); this.db.close(); } finally { this.closed = true; this._releaseOwnership(); } } }
}
