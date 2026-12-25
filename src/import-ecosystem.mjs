import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseSkillMarkdown, saveUserSkill } from './skills.mjs';
import { parseMcpUrl } from './mcp-session.mjs';
import { ALLOWED_COMMANDS, sanitizeMcpName, loadMcpServers, persistMcpServers } from './mcp-registry.mjs';

const MAX_SKILL_BYTES = 64 * 1024;
const MAX_MCP_JSON_BYTES = 10 * 1024 * 1024;
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function slugify(raw) {
  return String(raw || '')
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^[^a-z0-9]+|[-_]+$/g, '')
    .slice(0, 48) || 'imported-skill';
}

async function readBoundedText(filePath, maxBytes) {
  const st = await fs.lstat(filePath);
  if (st.isSymbolicLink() || !st.isFile() || st.size > maxBytes) return null;
  return fs.readFile(filePath, 'utf8');
}

async function readJsonSafe(filePath) {
  try {
    const raw = await readBoundedText(filePath, MAX_MCP_JSON_BYTES);
    if (!raw) return null;
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

async function scanMarkdownDir(dirPath, source, kind = 'flat') {
  const found = [];
  let entries;
  try { entries = await fs.readdir(dirPath, { withFileTypes: true }); } catch { return found; }
  for (const ent of entries) {
    if (ent.isSymbolicLink()) continue;
    if (kind === 'skill-folders' && ent.isDirectory()) {
      const skillFile = path.join(dirPath, ent.name, 'SKILL.md');
      try {
        const raw = await readBoundedText(skillFile, MAX_SKILL_BYTES);
        if (!raw) continue;
        const parsed = parseSkillMarkdown(raw);
        const body = (parsed.body || raw).trim();
        if (!body) continue;
        const name = slugify(parsed.meta?.name || ent.name);
        const desc = String(parsed.meta?.description || `Imported from ${source}`).replace(/[\0\r\n]+/g, ' ').trim().slice(0, 220);
        found.push({
          id: `${source}:${name}`,
          source,
          name,
          description: desc,
          body: body.slice(0, 16000),
          filePath: skillFile
        });
      } catch {}
    } else if (kind === 'flat' && ent.isFile() && /\.(md|mdc)$/i.test(ent.name)) {
      const filePath = path.join(dirPath, ent.name);
      try {
        const raw = await readBoundedText(filePath, MAX_SKILL_BYTES);
        if (!raw) continue;
        const parsed = parseSkillMarkdown(raw);
        const body = (parsed.body || raw).trim();
        if (!body) continue;
        const base = ent.name.replace(/\.(md|mdc)$/i, '');
        const name = slugify(parsed.meta?.name || base);
        const desc = String(parsed.meta?.description || `Imported from ${source}`).replace(/[\0\r\n]+/g, ' ').trim().slice(0, 220);
        found.push({
          id: `${source}:${name}`,
          source,
          name,
          description: desc,
          body: body.slice(0, 16000),
          filePath
        });
      } catch {}
    }
  }
  return found;
}

function extractMcpServers(obj, source, filePath) {
  const servers = obj?.mcpServers;
  if (!servers || typeof servers !== 'object' || Array.isArray(servers)) return [];
  const out = [];
  for (const [name, cfg] of Object.entries(servers)) {
    if (!cfg || typeof cfg !== 'object') continue;
    const command = typeof cfg.command === 'string' ? cfg.command : null;
    const url = typeof cfg.url === 'string' || typeof cfg.serverUrl === 'string' ? (cfg.url || cfg.serverUrl) : null;
    if (!command && !url) continue;
    out.push({
      id: `${source}:${name}`,
      source,
      name: String(name).slice(0, 64),
      command,
      args: Array.isArray(cfg.args) ? cfg.args.map(a => String(a)).slice(0, 24) : [],
      url,
      envKeys: cfg.env && typeof cfg.env === 'object' ? Object.keys(cfg.env).slice(0, 20) : [],
      filePath
    });
  }
  return out;
}

export async function discoverEcosystem({ homeDir = os.homedir() } = {}) {
  const skillDirs = [
    [path.join(homeDir, '.claude', 'commands'), 'Claude Code', 'flat'],
    [path.join(homeDir, '.claude', 'skills'), 'Claude Code', 'skill-folders'],
    [path.join(homeDir, '.cursor', 'commands'), 'Cursor', 'flat'],
    [path.join(homeDir, '.cursor', 'rules'), 'Cursor', 'flat'],
    [path.join(homeDir, '.codex', 'prompts'), 'Codex', 'flat'],
    [path.join(homeDir, '.codex', 'skills'), 'Codex', 'skill-folders'],
    [path.join(homeDir, '.gemini', 'skills'), 'Gemini CLI', 'skill-folders'],
    [path.join(homeDir, '.gemini', 'antigravity', 'skills'), 'Antigravity', 'skill-folders'],
  ];

  const mcpFiles = [
    [path.join(homeDir, '.claude.json'), 'Claude Code'],
    [path.join(homeDir, '.claude', 'settings.json'), 'Claude Code'],
    [path.join(homeDir, '.cursor', 'mcp.json'), 'Cursor'],
    [path.join(homeDir, '.gemini', 'settings.json'), 'Gemini CLI'],
  ];

  const [skillBatches, mcpBatches] = await Promise.all([
    Promise.all(skillDirs.map(([dir, src, kind]) => scanMarkdownDir(dir, src, kind))),
    Promise.all(mcpFiles.map(async ([fp, src]) => extractMcpServers(await readJsonSafe(fp), src, fp))),
  ]);

  const seenSkill = new Set();
  const skills = [];
  for (const item of skillBatches.flat()) {
    if (seenSkill.has(item.name)) continue;
    seenSkill.add(item.name);
    skills.push(item);
  }

  const seenMcp = new Set();
  const mcpServers = [];
  for (const item of mcpBatches.flat()) {
    if (seenMcp.has(item.name)) continue;
    seenMcp.add(item.name);
    mcpServers.push(item);
  }

  const sources = [...new Set([...skills.map(s => s.source), ...mcpServers.map(m => m.source)])];
  return {
    sources,
    skills: skills.map(({ filePath, body, ...meta }) => ({ ...meta, preview: body.slice(0, 140) })),
    mcpServers: mcpServers.map(({ filePath, ...meta }) => meta),
    _fullSkills: skills,
    _fullMcp: mcpServers
  };
}

export async function importEcosystem({ dataDir, homeDir = os.homedir(), skillNames = null, includeMcp = true, mcpRegistry = null } = {}) {
  if (!dataDir) throw new Error('dataDir is required');
  const discovered = await discoverEcosystem({ homeDir });
  const wanted = Array.isArray(skillNames) ? new Set(skillNames) : null;
  const importedSkills = [];
  const skippedSkills = [];

  for (const sk of discovered._fullSkills) {
    if (wanted && !wanted.has(sk.name) && !wanted.has(sk.id)) continue;
    try {
      await saveUserSkill(dataDir, { name: sk.name, description: sk.description, body: sk.body });
      importedSkills.push({ name: sk.name, source: sk.source });
    } catch (err) {
      skippedSkills.push({ name: sk.name, reason: err?.message || 'failed' });
    }
  }

  let importedMcpCount = 0;
  if (includeMcp && discovered._fullMcp.length) {
    const servers = mcpRegistry ? Object.create(null) : await loadMcpServers(dataDir);
    for (const srv of discovered._fullMcp) {
      let cleanName;
      try { cleanName = sanitizeMcpName(srv.name); } catch { continue; }
      if (Object.hasOwn(servers, cleanName)) continue;
      const cmd = typeof srv.command === 'string' ? srv.command.trim() : '';
      const baseCmd = path.basename(cmd);
      let url = '';
      // Remote servers import without their headers; those usually hold a secret in plain text.
      if (!cmd && srv.url) { try { url = parseMcpUrl(srv.url).href; } catch { continue; } }
      if (!url && (!cmd || /[\r\n\0]/.test(cmd) || !ALLOWED_COMMANDS.has(baseCmd))) continue;
      servers[cleanName] = {
        name: cleanName,
        command: cmd,
        args: Array.isArray(srv.args) ? srv.args.map(String).slice(0, 40) : [],
        ...(url ? { url, headers: {} } : {}),
        enabled: true,
        source: String(srv.source || 'import'),
        description: `Imported from ${srv.source || 'external config'}`,
        addedAt: new Date().toISOString(),
      };
      importedMcpCount += 1;
    }
    if (importedMcpCount > 0) {
      if (mcpRegistry) importedMcpCount = await mcpRegistry.import(Object.values(servers));
      else await persistMcpServers(dataDir, servers);
    }
  }

  return {
    ok: true,
    importedSkills,
    skippedSkills,
    importedMcpCount,
    totalDiscoveredMcp: discovered.mcpServers.length
  };
}
