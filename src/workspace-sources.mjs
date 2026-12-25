// Read only the supported local files. No source path, command or credential is
// accepted from a client. A preview never starts a model, MCP server or job.
import { constants, createWriteStream, promises as fs } from 'node:fs';
import { pipeline } from 'node:stream/promises';
import { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';
import { createInterface } from 'node:readline';
import path from 'node:path';
import os from 'node:os';
import { parseGeminiJson } from './chat-import.mjs';
import { transcriptReader } from './workspace-transcripts.mjs';
import { previewCronRuns } from './cron.mjs';
import { parseSkillMarkdown, SKILL_SLUG_RE } from './skills.mjs';

export const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const efforts = new Map([['off','fast'],['minimal','fast'],['low','fast'],['high','high'],['xhigh','max'],['max','max']]);
export const effortFor = value => efforts.get(value) || 'medium';
const mib = 1024 * 1024;

async function checked(root, relative, dir = false) {
  let file = root, stat;
  for (const segment of relative.split('/')) {
    if (!segment || segment === '.' || segment === '..' || segment.includes(path.sep)) throw Error('Invalid path');
    file = path.join(file, segment);
    stat = await fs.lstat(file);
    if (stat.isSymbolicLink()) throw Error('Linked source skipped');
  }
  if (!(dir ? stat.isDirectory() : stat.isFile()) || await fs.realpath(file) !== file) throw Error('Unsupported source');
  return { file, stat };
}

async function read(root, relative, limit, fn) {
  const { file, stat } = await checked(root, relative);
  if (!stat.size || stat.size > limit) throw Error('File size outside import range');
  const handle = await fs.open(file, constants.O_RDONLY | (constants.O_NOFOLLOW || 0));
  try {
    const current = await handle.stat();
    if (!current.isFile() || current.ino !== stat.ino || current.dev !== stat.dev || current.size !== stat.size) throw Error('Source changed');
    return fn ? await fn(handle, current) : await handle.readFile('utf8');
  } finally { await handle.close(); }
}

const stamp = stat => [stat.size, stat.mtimeMs, stat.ino];
// Only a UUID-named App conversation can be copied. Neither client input nor
// an ID returned by ACP can choose a source file or destination.
const appDatabase = /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}\.db$/i;
const cliDirectory = 'antigravity-cli/conversations';

async function exists(file) {
  try { await fs.lstat(file); return true; }
  catch (error) { if (error.code === 'ENOENT') return false; throw error; }
}

async function appSnapshot(root, name) {
  if (!appDatabase.test(name)) throw Error('Unknown App conversation');
  const relative = 'antigravity/conversations/' + name;
  const { file, stat } = await checked(root, relative);
  if (!stat.size || stat.nlink !== 1 || await exists(file + '-journal')) throw Error('Busy or linked database');
  const wal = await exists(file + '-wal') ? (await checked(root, relative + '-wal')).stat : null;
  if (wal && wal.nlink !== 1) throw Error('Linked write-ahead log');
  await checked(root, 'antigravity-cli', true);
  const dir = path.join(root, cliDirectory);
  if (await exists(dir)) await checked(root, cliDirectory, true);
  const target = path.join(dir, name);
  for (const suffix of ['', '-wal', '-shm', '-journal']) {
    if (await exists(target + suffix)) return null;
  }
  if (await exists(target.slice(0, -3) + '.pb')) return null;
  return { relative, target, wal: !!wal?.size, version: digest([stamp(stat), wal && stamp(wal)]) };
}

// Snapshot the database and any WAL together. SQLite opens only our private
// staging copy. Publish with an exclusive link so a racing CLI write wins.
export async function copyAppConversation(item, check) {
  const { root, sourceId, version } = item;
  const snapshot = async () => {
    const entry = await appSnapshot(root, sourceId + '.db');
    if (!entry || entry.version !== version) throw Error('App or CLI changed');
    return entry;
  };
  check();
  const { relative, target, wal } = await snapshot();
  const directory = path.dirname(target);
  check();
  await fs.mkdir(directory, { mode: 0o700 }).catch(e => { if (e.code !== 'EEXIST') throw e; });
  await checked(root, cliDirectory, true);
  const stage = await fs.mkdtemp(path.join(directory, '.godmode-'));
  const file = path.join(stage, 'chat.db');
  try {
    for (const suffix of wal ? ['', '-wal'] : ['']) {
      check();
      await read(root, relative + suffix, Number.MAX_SAFE_INTEGER, async (handle, stat) => {
        await pipeline(handle.createReadStream({ autoClose: false, end: stat.size - 1 }),
          createWriteStream(file + suffix, { flags: 'wx', mode: 0o600 }));
      });
    }
    check();
    const db = new DatabaseSync(file, { enableLoadExtension: false });
    try {
      db.exec('PRAGMA trusted_schema=OFF; PRAGMA wal_checkpoint(TRUNCATE); PRAGMA query_only=ON');
      if (db.prepare('PRAGMA quick_check(1)').get()?.quick_check !== 'ok') throw Error('Invalid database');
      db.exec('SELECT cascade_id FROM trajectory_meta LIMIT 0; SELECT step_type, step_payload FROM steps LIMIT 0');
    } finally { db.close(); }
    if (await exists(file + '-wal') && (await fs.stat(file + '-wal')).size) throw Error('Incomplete snapshot');
    await snapshot();
    check();
    await fs.link(file, target);
  } finally { await fs.rm(stage, { recursive: true, force: true }); }
}

export async function readSession(item) {
  const json = item.relative.endsWith('.json');
  return read(item.root, item.relative, (json ? 32 : 256) * mib, async (handle, stat) => {
    if (digest(stamp(stat)) !== item.stamp) throw Error('Changed since review');
    const meta = { harness: item.source, archive: true, sourceId: item.sourceId, sourceCwd: item.cwd, mtimeIso: stat.mtime.toISOString() };
    function validate(chat) {
      if (!chat || !chat.transcript?.some(m => m.role === 'user')) throw Error('No readable conversation');
      if (typeof chat.sourceCwd !== 'string' || !path.isAbsolute(chat.sourceCwd)) chat.sourceCwd = null;
      return chat;
    }
    if (json) {
      const chat = parseGeminiJson(await handle.readFile('utf8'), meta);
      if (digest(stamp(await handle.stat())) !== item.stamp) throw Error('Changed during import');
      return validate(chat);
    }
    const parser = transcriptReader(meta);
    const stream = handle.createReadStream({ autoClose: false, end: stat.size - 1 });
    const lines = createInterface({ input: stream, crlfDelay: Infinity });
    try {
      for await (const line of lines) parser.push(line);
      if (digest(stamp(await handle.stat())) !== item.stamp) throw Error('Changed during import');
      return validate(parser.finish());
    } finally { lines.close(); stream.destroy(); }
  });
}

// Only simple, unambiguous TOML strings and string lists. Unknown schedule
// semantics go to manual review rather than guessing a recurrence.
function fields(text, keys) {
  const values = Object.create(null);
  const rows = text.split(/\r?\n/);
  for (let i = 0; i < rows.length; i++) {
    const line = rows[i].trim();
    if (line.startsWith('[')) break;
    const part = /^([\w-]+)\s*=\s*(.*)$/.exec(line);
    if (!part) continue;
    const [, name, raw] = part;
    let value = raw;
    if (raw.startsWith('"""') || raw.startsWith("'''")) {
      const quote = raw.slice(0, 3);
      const start = i;
      while (i < rows.length && !(i === start ? raw.slice(3) : rows[i]).trimEnd().endsWith(quote)) i++;
      if (i >= rows.length) throw Error('Incomplete multiline value');
      value = [raw, ...rows.slice(start + 1, i + 1)].join('\n').trimEnd().slice(3, -3).replace(/^\n/, '');
      if (value.includes(quote) || (quote === '"""' && value.includes('\\'))) throw Error('Unsupported multiline value');
    } else if (keys.includes(name)) {
      if (/^'[^']*'$/.test(raw)) value = raw.slice(1, -1);
      else value = JSON.parse(raw);
    }
    if (keys.includes(name)) {
      if (Object.hasOwn(values, name)) throw Error('Duplicate field');
      values[name] = value;
    }
  }
  return values;
}

export function translateRule(rule) {
  const parts = Object.create(null);
  for (const pair of String(rule).replace(/^RRULE:/i, '').toUpperCase().split(';')) {
    const match = /^(FREQ|INTERVAL|BYHOUR|BYMINUTE|BYDAY)=(.+)$/.exec(pair);
    if (!match || parts[match[1]]) return null;
    parts[match[1]] = match[2];
  }
  const { FREQ, BYHOUR, BYMINUTE, BYDAY, INTERVAL = '1' } = parts;
  if (!/^\d{1,2}$/.test(BYMINUTE) || +BYMINUTE > 59 || INTERVAL !== '1') return null;
  if (FREQ === 'HOURLY' && !BYDAY && !BYHOUR) return Number(BYMINUTE) + ' * * * *';
  if (!/^\d{1,2}$/.test(BYHOUR) || +BYHOUR > 23) return null;
  if (!['DAILY', 'WEEKLY'].includes(FREQ) || (FREQ === 'WEEKLY' && !BYDAY)) return null;
  const days = BYDAY?.split(',').map(d => ['SU','MO','TU','WE','TH','FR','SA'].indexOf(d));
  if (days?.includes(-1)) return null;
  return [Number(BYMINUTE), Number(BYHOUR), '*', '*', days?.join(',') || '*'].join(' ');
}

function automation(text, id) {
  const row = fields(text, ['name','prompt','rrule','kind','cwds','timezone','time_zone','thread_id','threadId','reasoning_effort','reasoningEffort','model','execution_environment']);
  const expression = translateRule(row.rrule);
  const zone = row.timezone || row.time_zone;
  const reason = (row.kind && row.kind !== 'cron') || row.thread_id || row.threadId ? 'Needs its original chat or trigger'
    : zone && zone !== Intl.DateTimeFormat().resolvedOptions().timeZone ? 'Different time zone'
    : !expression ? 'Unsupported recurrence'
    : typeof row.prompt !== 'string' || !row.prompt.trim() || row.prompt.length > 16000 ? 'Review prompt'
    : row.cwds && (!Array.isArray(row.cwds) || row.cwds.length > 1 || (row.cwds.length && (typeof row.cwds[0] !== 'string' || !path.isAbsolute(row.cwds[0]) || row.cwds[0].length > 1024))) ? 'Review project folders'
    : null;
  const name = String(row.name || id).slice(0, 120);
  if (reason) return { id, name, reason };
  const sourcePath = row.cwds?.[0] || null;
  return { id, name, expression, prompt: row.prompt, sourcePath, mode: sourcePath ? 'godcode' : 'godmode',
    effort: effortFor(row.reasoning_effort ?? row.reasoningEffort), model: row.model, next: previewCronRuns(expression) };
}

// Pair Desktop timing with an already inspected prompt. A manifest cannot tell
// the importer to open an arbitrary file, project, hook or worktree.
async function claudeSchedules({ home, root, walk, config, skill, warn, schedules, projectTasks }) {
  const prompts = new Map(), matched = new Set(), jobs = new Map();
  await walk('scheduled-tasks', async (dir, entry) => {
    if (!entry.isDirectory()) return;
    const { meta, body } = parseSkillMarkdown(await read(root, dir + '/SKILL.md', 32768));
    prompts.set(entry.name, { name: meta.name || entry.name, body, description: meta.description });
  });

  function collect(data, origin) {
    const desktop = Array.isArray(data?.scheduledTasks);
    const rows = desktop ? data.scheduledTasks : data?.tasks;
    if (!Array.isArray(rows)) return warn(origin, 'Unknown schedule format');
    for (const task of rows) {
      if (typeof task?.id !== 'string' || !task.id || task.id.length > 256) {
        warn(origin, 'Missing schedule ID');
        continue;
      }
      const id = 'claude:' + digest([origin, task.id, origin === 'selected-project' ? task.prompt : null]);
      const key = typeof task.filePath === 'string' && task.filePath ? path.basename(path.dirname(task.filePath)) : task.id;
      const saved = desktop && prompts.get(key);
      const expected = saved && path.join(root, 'scheduled-tasks', key, 'SKILL.md');
      const file = typeof task.filePath === 'string' ? task.filePath.replace(/^~(?=[\\/])/, () => home) : '';
      const prompt = desktop ? saved?.body : task.prompt;
      const name = [task.displayName, saved?.name, task.name, task.id].find(v => typeof v === 'string' && v.trim())?.slice(0, 120) || 'Claude task';
      const sourcePath = desktop ? task.cwd || null : null;
      const zone = task.timezone ?? task.timeZone;
      const expression = desktop ? task.cronExpression : task.cron;
      const once = desktop && task.fireAt != null;
      const target = once && Number.isSafeInteger(task.fireAt) ? new Date(task.fireAt) : null;
      const runAt = target && target.getTime() > Date.now() ? target.toISOString() : null;
      const recurring = desktop ? task.recurring !== false : task.recurring === true;
      let reason = null;
      if (desktop && (!saved || (task.filePath && (!file || path.normalize(file) !== expected)))) reason = 'Check the original prompt file';
      else if (once && (!runAt || expression || task.lastRunAt || task.recurring === true)) reason = 'Review one-time task';
      else if (task.runAt || (!once && (!recurring || task.fireAt != null || task.oneShot))) reason = 'Review one-time task';
      else if (task.sessionId || task.threadId || task.agentId) reason = 'Needs its original session';
      else if (zone && zone !== Intl.DateTimeFormat().resolvedOptions().timeZone) reason = 'Different time zone';
      else if (sourcePath && (typeof sourcePath !== 'string' || !path.isAbsolute(sourcePath) || sourcePath.includes('\0') || sourcePath.length > 1024)) reason = 'Review project folder';
      else if (typeof prompt !== 'string' || !prompt.trim() || prompt.length > 16000) reason = 'Review prompt';
      let next = once ? [runAt] : null;
      if (!reason && !once) {
        try {
          if (typeof expression !== 'string' || expression.trim().split(/\s+/).length !== 5) throw Error('Expected five cron fields');
          next = previewCronRuns(expression);
        } catch { reason = 'Unsupported recurrence'; }
      }
      if (jobs.has(id)) reason = 'Duplicate schedule ID';
      if (reason) jobs.set(id, { id, name, reason });
      else {
        if (desktop) matched.add(key);
        jobs.set(id, { id, name, ...(once ? { kind: 'once', runAt } : { expression }), next, prompt,
          sourcePath, mode: sourcePath ? 'godcode' : 'godmode' });
      }
    }
  }

  // Only the two account directories and the known manifest are traversed.
  const bases = ['Library/Application Support/Claude', 'AppData/Roaming/Claude', '.config/Claude'];
  for (const base of bases) {
    await walk(base + '/claude-code-sessions', async (org, entry) => {
      if (!entry.isDirectory()) return;
      await walk(org, async (account, user) => {
        if (!user.isDirectory()) return;
        const file = account + '/scheduled-tasks.json';
        await config(file, data => collect(data, file), home);
      }, 0, home);
    }, 0, home);
  }
  for (const file of ['scheduled-tasks.json','scheduled_tasks.json']) await config(file, data => collect(data, file));
  // A project manifest comes only from the owner's file picker. Never walk
  // paths from a transcript or take a working directory from an uploaded task.
  if (Array.isArray(projectTasks)) collect({ tasks: projectTasks }, 'selected-project');
  for (const job of jobs.values()) schedules.push(job);
  for (const [key, item] of prompts) {
    if (matched.has(key)) continue;
    warn(item.name, 'Prompt only · Recreate the schedule in Loops');
    skill(item.name, item.body, item.description);
  }
}

const sources = {
  codex: ['.codex', 'CODEX_HOME'],
  claude: ['.claude', 'CLAUDE_CONFIG_DIR'],
  antigravity: ['.gemini'],
  gemini: ['.gemini'],
  pi: ['.pi/agent', 'PI_CODING_AGENT_DIR'],
};
export const supportedSource = source => typeof source === 'string' && Object.hasOwn(sources, source);

export async function scanWorkspace(homeDir, source = 'codex', { history, projectTasks } = {}) {
  if (!supportedSource(source)) throw Object.assign(Error('Choose a supported workspace.'), { status: 400 });
  const home = await fs.realpath(homeDir || os.homedir());
  const [folder, env] = sources[source];
  const custom = !homeDir && env && process.env[env];
  const root = path.resolve(custom || path.join(home, folder));
  const sessions = [], skills = [], schedules = [], warnings = [], mcp = [];
  const projects = new Set(), titles = new Map();
  const prefs = {};
  const warn = (file, detail = 'Could not read') => warnings.push(detail + ' · ' + path.basename(file));
  async function optional(file, fn) {
    try { return await fn(); } catch (e) { if (e.code !== 'ENOENT') warn(file); }
  }
  async function walk(dir, visit, depth = 0, base = root) {
    await optional(dir, async () => {
      const { file } = await checked(base, dir, true);
      const entries = await fs.readdir(file, { withFileTypes: true });
      for (const entry of entries) {
        const relative = dir + '/' + entry.name;
        if (entry.isSymbolicLink()) { warn(relative, 'Skipped link'); continue; }
        if (entry.name.startsWith('.')) continue;
        if (depth && entry.isDirectory()) await walk(relative, visit, depth - 1, base);
        else await optional(relative, () => visit(relative, entry));
      }
    });
  }
  async function session(relative, sourceId, cwd) {
    const json = relative.endsWith('.json');
    return read(root, relative, (json ? 32 : 256) * mib, async (handle, stat) => {
      if (['claude','pi','codex'].includes(source)) {
        const buf = Buffer.alloc(Math.min(stat.size, 65536));
        await handle.read(buf, 0, buf.length, 0);
        for (const line of buf.toString().split('\n', 12)) {
          try {
            const row = JSON.parse(line);
            cwd = source === 'codex' ? row.payload?.cwd : row.cwd;
            if (typeof cwd === 'string' && path.isAbsolute(cwd)) break;
          } catch {}
        }
      }
      if (typeof cwd === 'string' && path.isAbsolute(cwd)) projects.add(cwd);
      else cwd = null;
      sessions.push({ root, relative, source, sourceId, cwd, stamp: digest(stamp(stat)), mtime: stat.mtimeMs });
      return true;
    });
  }
  function preferences(values) {
    for (const [k,v] of Object.entries(values)) if (typeof v === 'string' && v.length <= 256) prefs[k] = v;
  }
  function connections(data) {
    for (const name of Object.keys(data?.mcpServers || {})) if (/^[\w .-]{1,100}$/.test(name)) mcp.push(name);
  }
  async function config(file, apply, base = root) {
    await optional(file, async () => apply(JSON.parse(await read(base, file, 4 * mib))));
  }
  function skill(name, body, description = '') {
    name = String(name).toLowerCase();
    if (!SKILL_SLUG_RE.test(name) || !body?.trim() || skills.some(s => s.name === name)) return warn(name, 'Invalid or duplicate skill');
    skills.push({ name, body, description });
  }
  async function instructions(file, name) {
    await optional(file, async () => skill(name, await read(root, file, 32000), 'Imported personal instructions. Invoke explicitly.'));
  }
  async function prompts(dir, flat = false, base = root) {
    await walk(dir, async (relative, entry) => {
      if (flat ? !entry.isFile() || !entry.name.endsWith('.md') : !entry.isDirectory()) return;
      const file = flat ? relative : relative + '/SKILL.md';
      const { meta, body } = parseSkillMarkdown(await read(base, file, 32768));
      const name = meta.name || entry.name.replace(/\.md$/, '');
      skill(name, body, meta.description);
    }, 0, base);
  }

  if (source === 'codex') {
    await optional('session_index.jsonl', async () => {
      const index = await read(root, 'session_index.jsonl', 16 * mib);
      for (const line of index.split('\n')) {
        if (!line.trim()) continue;
        const row = JSON.parse(line);
        if (typeof row.id === 'string' && typeof row.thread_name === 'string' && row.thread_name.trim())
          titles.set(row.id, row.thread_name.trim().slice(0, 200));
      }
    });
    for (const dir of ['sessions','archived_sessions']) await walk(dir, async (file, entry) => {
      if (entry.isFile() && file.endsWith('.jsonl')) await session(file, digest(file));
    }, 5);
    await optional('config.toml', async () => {
      const text = await read(root, 'config.toml', mib);
      preferences(fields(text, ['approval_policy','sandbox_mode','model','model_reasoning_effort']));
      for (const match of text.matchAll(/^\s*\[mcp_servers\.["']?([\w.-]+)["']?\]\s*$/gm)) mcp.push(match[1]);
    });
    await walk('automations', async (dir, entry) => {
      if (entry.isDirectory()) schedules.push(automation(await read(root, dir + '/automation.toml', mib), entry.name));
    });
    await prompts('skills');
    await prompts('.agents/skills', false, home);
    await prompts('prompts', true);
    await instructions('AGENTS.md', 'codex-instructions');
  }

  if (source === 'claude' || source === 'pi') {
    const claude = source === 'claude';
    await walk(claude ? 'projects' : 'sessions', async (file, entry) => {
      if (!entry.isFile() || !file.endsWith('.jsonl') || (claude && entry.name.startsWith('agent-'))) return;
      await session(file, path.basename(file, '.jsonl'));
    }, 1);
    await config('settings.json', data => {
      if (claude) {
        const mode = data.permissions?.defaultMode;
        preferences({ model: data.model, model_reasoning_effort: data.effortLevel,
          approval_policy: mode, sandbox_mode: mode === 'plan' ? 'read-only' : undefined });
        connections(data);
      } else preferences({ model: data.defaultModel, model_reasoning_effort: data.defaultThinkingLevel });
    });
    if (claude) {
      if (!custom) await config('.claude.json', connections, home);
      await instructions('CLAUDE.md', 'claude-instructions');
      await claudeSchedules({ home, root, walk, config, skill, warn, schedules, projectTasks });
    }
    await prompts('skills');
    await prompts(claude ? 'commands' : 'prompts', true);
  }

  let cliChats = 0, appChats = 0;
  if (source === 'antigravity') {
    const seen = new Set(), binary = new Set();
    for (const app of ['antigravity','antigravity-ide','antigravity-cli']) {
      await walk(app + '/brain', async (dir, entry) => {
        if (!entry.isDirectory() || seen.has(entry.name)) return;
        for (const tail of ['.system_generated/logs/transcript.jsonl','.system_generated/logs/transcript_full.jsonl','transcript.jsonl']) {
          const file = dir + '/' + tail;
          if (await optional(file, () => session(file, entry.name))) { seen.add(entry.name); break; }
        }
      });
      await walk(app + '/conversations', (_, entry) => {
        if (entry.isFile() && /\.(pb|db)$/.test(entry.name)) binary.add(path.parse(entry.name).name);
      });
      await prompts(app + '/skills');
      await prompts(app + '/global_workflows', true);
      await config(app + '/mcp_config.json', connections);
    }
    if (history) {
      // Some CLI versions list App titles but replay no messages until a
      // database is present. Offer these separately from ordinary CLI chats.
      await walk('antigravity/conversations', async (_, entry) => {
        const sourceId = path.parse(entry.name).name;
        if (!entry.isFile() || !appDatabase.test(entry.name) || seen.has(sourceId)) return;
        const snapshot = await appSnapshot(root, entry.name);
        if (!snapshot) {
          // After copying, some versions only list the new ID on restart.
          // A verified matching file can still be replayed directly.
          if (!history.sessions.has(sourceId)) {
            const { stat } = await checked(root, cliDirectory + '/' + entry.name);
            if (stat.nlink === 1) history.sessions.set(sourceId, { sourceId, version: digest(stamp(stat)) });
          }
          return;
        }
        const meta = history.sessions.get(sourceId);
        const { relative, version } = snapshot;
        sessions.push({ ...meta, app: true, root, sourceId, relative, version, stamp: digest([meta, version]), mtime: 0 });
        seen.add(sourceId);
        appChats++;
      });
      for (const item of history.sessions.values()) {
        if (seen.has(item.sourceId)) continue;
        seen.add(item.sourceId);
        if (item.cwd) projects.add(item.cwd);
        sessions.push({ ...item, cli: true, relative: item.sourceId, stamp: digest(item), mtime: Date.parse(item.updatedAt) || 0 });
        cliChats++;
      }
    }
    const missing = [...binary].filter(id => !seen.has(id)).length;
    if (missing) warnings.push(missing + ' with no readable transcript. ' + (history
      ? 'Use a Markdown export for unsupported formats.'
      : 'Check App and CLI history for additional chats.'));
    await config('config/mcp_config.json', connections);
    await prompts('config/skills');
    await prompts('config/workflows', true);
    await prompts('config/rules', true);
    await instructions('config/AGENTS.md', 'antigravity-instructions');
    await instructions('config/GEMINI.md', 'antigravity-gemini');
    await instructions('GEMINI.md', 'gemini-instructions');
  }

  if (source === 'gemini') {
    await walk('tmp', async (dir, entry) => {
      if (!entry.isDirectory()) return;
      const marker = dir + '/.project_root';
      const cwd = await optional(marker, async () => (await read(root, marker, 4096)).trim());
      await walk(dir + '/chats', async (file, chat) => {
        if (chat.isFile() && /^session-.*\.jsonl?$/.test(chat.name)) await session(file, chat.name.replace(/\.jsonl?$/, ''), cwd);
      });
    });
    await config('settings.json', data => {
      preferences({ model: data.model?.name });
      connections(data);
    });
    await prompts('skills');
    await walk('commands', async (file, entry) => {
      if (!entry.isFile() || !file.endsWith('.toml')) return;
      const { prompt } = fields(await read(root, file, 32768), ['prompt']);
      if (typeof prompt !== 'string' || /[!@]\{|\{\{/.test(prompt)) return warn(file, 'Review dynamic command');
      skill(path.basename(file, '.toml'), prompt);
    });
    await instructions('GEMINI.md', 'gemini-instructions');
  }

  sessions.sort((a,b) => b.mtime - a.mtime || a.relative.localeCompare(b.relative));
  const revision = digest([source, root, !!history, [...titles], sessions.map(({ relative, stamp, cwd }) => [relative, stamp, cwd]).sort(),
    skills, prefs, mcp, schedules.map(({ next, ...rest }) => rest)]);
  return { source, cliChats, appChats, sessions, titles, projects: [...projects], warnings, skills, schedules, prefs, mcp: [...new Set(mcp)], revision };
}
