// Read only the supported Codex files. No source path, command or credential is
// accepted from a client. A preview never starts a model, MCP server or job.
import { constants, promises as fs } from 'node:fs';
import { createHash } from 'node:crypto';
import { createInterface } from 'node:readline';
import path from 'node:path';
import os from 'node:os';
import { codexTranscript } from './chat-import.mjs';
import { previewCronRuns } from './cron.mjs';
import { parseSkillMarkdown, SKILL_SLUG_RE } from './skills.mjs';

export const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const efforts = new Map([['minimal','fast'],['low','fast'],['high','high'],['xhigh','max'],['max','max']]);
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
export async function readSession(item) {
  return read(item.root, item.relative, 256 * mib, async (handle, stat) => {
    if (digest(stamp(stat)) !== item.stamp) throw Error('Changed since review');
    const parser = codexTranscript({ archive: true, sourceId: digest(item.relative), mtimeIso: stat.mtime.toISOString() });
    const stream = handle.createReadStream({ autoClose: false, end: stat.size - 1 });
    const lines = createInterface({ input: stream, crlfDelay: Infinity });
    try {
      for await (const line of lines) parser.push(line);
      if (digest(stamp(await handle.stat())) !== item.stamp) throw Error('Changed during import');
      const chat = parser.finish();
      if (!chat) throw Error('No readable conversation');
      return chat;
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

export async function scanCodex(homeDir) {
  const home = await fs.realpath(homeDir || os.homedir());
  const root = path.resolve(!homeDir && process.env.CODEX_HOME || path.join(home, '.codex'));
  const sessions = [], skills = [], schedules = [], warnings = [], mcp = [];
  let prefs = {};
  const warn = (file, detail = 'Could not read') => warnings.push(detail + ' · ' + path.basename(file));
  async function optional(file, fn) {
    try { await fn(); } catch (e) { if (e.code !== 'ENOENT') warn(file); }
  }
  async function walk(base, dir, visit, depth = 0) {
    await optional(dir, async () => {
      const { file } = await checked(base, dir, true);
      const entries = await fs.readdir(file, { withFileTypes: true });
      for (const entry of entries) {
        const relative = dir + '/' + entry.name;
        if (entry.isSymbolicLink()) { warn(relative, 'Skipped link'); continue; }
        if (depth && entry.isDirectory()) await walk(base, relative, visit, depth - 1);
        else await optional(relative, () => visit(relative, entry));
      }
    });
  }
  const titles = new Map();
  await optional('session_index.jsonl', async () => {
    const index = await read(root, 'session_index.jsonl', 16 * mib);
    for (const line of index.split('\n')) {
      if (!line.trim()) continue;
      const row = JSON.parse(line);
      if (typeof row.id === 'string' && typeof row.thread_name === 'string' && row.thread_name.trim())
        titles.set(row.id, row.thread_name.trim().slice(0, 200));
    }
  });
  const projects = new Set();
  async function session(relative, entry) {
    if (!entry.isFile() || !entry.name.endsWith('.jsonl')) return;
    await read(root, relative, 256 * mib, async (handle, stat) => {
      const buf = Buffer.alloc(Math.min(stat.size, 65536));
      await handle.read(buf, 0, buf.length, 0);
      let cwd;
      try { cwd = JSON.parse(buf.toString().split('\n', 1)[0]).payload?.cwd; } catch {}
      if (typeof cwd === 'string' && path.isAbsolute(cwd)) projects.add(cwd);
      sessions.push({ root, relative, stamp: digest(stamp(stat)), mtime: stat.mtimeMs });
    });
  }
  for (const dir of ['sessions','archived_sessions']) await walk(root, dir, session, 5);
  sessions.sort((a,b) => b.mtime - a.mtime || a.relative.localeCompare(b.relative));
  await optional('config.toml', async () => {
    const config = await read(root, 'config.toml', mib);
    const parsed = fields(config, ['approval_policy','sandbox_mode','model','model_reasoning_effort']);
    prefs = Object.fromEntries(Object.entries(parsed).filter(([, value]) => typeof value === 'string' && value.length <= 256));
    for (const match of config.matchAll(/^\s*\[mcp_servers\.["']?([\w.-]+)["']?\]\s*$/gm)) mcp.push(match[1]);
  });
  for (const [base, dir] of [[root,'skills'],[home,'.agents/skills'],[root,'prompts']]) {
    await walk(base, dir, async (relative, entry) => {
      if (entry.name.startsWith('.')) return;
      const flat = dir === 'prompts';
      if (flat ? !entry.isFile() || !entry.name.endsWith('.md') : !entry.isDirectory()) return;
      const file = flat ? relative : relative + '/SKILL.md';
      const { meta, body } = parseSkillMarkdown(await read(base, file, 32768));
      const name = String(meta.name || entry.name.replace(/\.md$/, '')).toLowerCase();
      if (!SKILL_SLUG_RE.test(name) || !body || skills.some(s => s.name === name)) return warn(file, 'Invalid or duplicate skill');
      skills.push({ name, body, description: meta.description || '' });
    });
  }
  await optional('AGENTS.md', async () => {
    const body = await read(root, 'AGENTS.md', 32000);
    if (skills.some(s => s.name === 'codex-instructions')) return warn('AGENTS.md','Duplicate skill');
    skills.push({ name: 'codex-instructions', body, description: 'Imported personal instructions. Invoke explicitly.' });
  });
  await walk(root, 'automations', async (dir, entry) => {
    if (entry.isDirectory()) schedules.push(automation(await read(root, dir + '/automation.toml', mib), entry.name));
  });
  const revision = digest([[...titles], sessions.map(({ relative, stamp }) => [relative, stamp]).sort(), skills, prefs, mcp,
    schedules.map(({ next, ...rest }) => rest)]);
  return { sessions, titles, projects: [...projects], warnings, skills, schedules, prefs, mcp, revision };
}
