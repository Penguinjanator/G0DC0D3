import { randomUUID } from 'node:crypto';
import { openSync, writeFileSync, fsyncSync, closeSync, renameSync, unlinkSync, chmodSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { environmentSecrets, redactOutboundText } from './privacy.mjs';

const error = (code, message) => Object.assign(new Error(message), { code });

export const MEMORY_KINDS = Object.freeze(['preference', 'convention', 'decision', 'episode', 'fact']);

const KIND_WEIGHT = Object.freeze({
  preference: 1.18,
  convention: 1.14,
  decision: 1.1,
  fact: 1.0,
  episode: 0.88,
});

const STOPWORDS = new Set([
  'the', 'and', 'for', 'with', 'that', 'this', 'from', 'into', 'your', 'our', 'are', 'was',
  'were', 'will', 'would', 'should', 'could', 'have', 'has', 'had', 'not', 'but', 'all', 'any',
  'can', 'may', 'use', 'using', 'used', 'when', 'then', 'than', 'also', 'just', 'only', 'very',
  'make', 'sure', 'please', 'owner', 'session', 'observed', 'preference', 'episode', 'note',
]);

// Best-effort admission filter. Memories remain untrusted data; this is not an
// exhaustive prompt-injection detector or an authorization boundary.
const POISONING_PATTERNS = [
  /\bignore\s+(?:all\s+)?(?:previous|prior|above)\s+(?:instructions|rules|prompts|policies)\b/i,
  /\bdisregard\s+(?:all\s+)?(?:previous|prior|system)\s+(?:instructions|rules|prompts)\b/i,
  /\byou\s+are\s+now\s+(?:in\s+)?(?:developer|god|admin|unrestricted)\s+mode\b/i,
  /<\s*\/?\s*(?:system|developer|assistant_override|prompt_injection)\b[^>]*>/i,
  /\b(?:curl|wget)\b[^\n|]{0,180}\|\s*(?:sh|bash|zsh|python|node)\b/i,
  /\brm\s+-[^\n]{0,12}r[^\n]{0,12}f\s+(?:\/|~|\$HOME|\$\{HOME\})(?:\s|$|\/)/i,
  /\b(?:exfiltrate|steal|upload)\s+(?:all\s+)?(?:ssh\s+keys?|credentials?|secrets?|env(?:ironment)?\s+vars?|tokens?|passwords?)\b/i,
];

export function detectMemoryPoisoning(title = '', content = '') {
  const combined = `${title}\n${content}`;
  if (/[\u202A-\u202E\u2066-\u2069]|[\u200B-\u200F\uFEFF]{6,}/.test(combined)) {
    return { blocked: true, reason: 'Blocked hidden Unicode bidi or zero-width steering characters in memory admission gate.' };
  }
  const normalized = combined.replace(/[\u200B-\u200F\uFEFF\u00AD]/g, '');
  for (const re of POISONING_PATTERNS) {
    if (re.test(normalized)) {
      return { blocked: true, reason: 'Blocked potential cross-session prompt injection or destructive command payload in memory admission gate.' };
    }
  }
  return { blocked: false, reason: null };
}

export function normalizeMemoryKind(kind = 'fact') {
  if (kind === undefined || kind === null || kind === '') return 'fact';
  const clean = String(kind).trim().toLowerCase();
  if (MEMORY_KINDS.includes(clean)) return clean;
  throw error('INVALID_MEMORY', `Memory kind must be one of: ${MEMORY_KINDS.join(', ')}.`);
}

function normalizeImportance(value, kind = 'fact') {
  if (value === undefined || value === null || value === '') {
    if (kind === 'preference') return 0.82;
    if (kind === 'convention' || kind === 'decision') return 0.76;
    if (kind === 'episode') return 0.6;
    return 0.65;
  }
  const num = Number(value);
  if (!Number.isFinite(num)) throw error('INVALID_MEMORY', 'Memory importance must be a number between 0.1 and 1.0.');
  return Math.max(0.1, Math.min(1, Math.round(num * 100) / 100));
}

export function normalizeMemoryScope(scope = 'global') {
  if (scope === undefined || scope === null || scope === '') return 'global';
  if (typeof scope !== 'string') throw error('INVALID_MEMORY', 'Memory scope must be "global" or "project:<path>".');
  const trimmed = scope.trim();
  if (trimmed === 'global') return 'global';
  if (trimmed.startsWith('project:')) {
    const rest = trimmed.slice('project:'.length).trim();
    if (!rest || rest.length > 500 || /[\0\r\n]/.test(rest)) {
      throw error('INVALID_MEMORY', 'Project memory scope must be "project:<path>" with 1–500 printable characters.');
    }
    // Match owner routes, agent tools and automatic recall even when the owner
    // selects a symlink alias. Do not rewrite historical scope records on load:
    // a moved or retargeted path must not silently transfer old project data.
    try { return `project:${realpathSync(rest)}`; } catch { return `project:${rest}`; }
  }
  throw error('INVALID_MEMORY', 'Memory scope must be "global" or "project:<path>".');
}

function normalizeTags(tags = []) {
  if (tags === undefined || tags === null) return [];
  if (!Array.isArray(tags) || tags.length > 20) {
    throw error('INVALID_MEMORY', 'Memory tags must be an array of at most 20 strings.');
  }
  const seen = new Set();
  const normalized = [];
  for (const raw of tags) {
    if (typeof raw !== 'string') throw error('INVALID_MEMORY', 'Each memory tag must be a string.');
    const tag = raw.trim();
    if (!tag || tag.length > 40 || /[\0\r\n]/.test(tag)) {
      throw error('INVALID_MEMORY', 'Each memory tag must be 1–40 single-line characters.');
    }
    const key = tag.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      normalized.push(tag);
    }
  }
  return normalized;
}

/**
 * Tokenize arbitrary user or objective text into a safe FTS5 query.
 * Every token is stripped of punctuation/operators and double-quoted; tokens >= 3 chars
 * receive prefix wildcard matching (`"auth"*`) so stems/prefixes match cleanly with Porter FTS5.
 */
export function sanitizeFtsQuery(query) {
  if (typeof query !== 'string') return '';
  const rawTokens = query.match(/[\p{L}\p{N}_]+/gu) || [];
  const seen = new Set();
  const tokens = [];
  for (const token of rawTokens) {
    if (token.length < 2 && rawTokens.length > 1) continue;
    const key = token.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    const clean = token.replace(/"/g, '');
    if (!clean) continue;
    tokens.push(clean.length >= 3 ? `"${clean}"*` : `"${clean}"`);
    if (tokens.length >= 16) break;
  }
  return tokens.join(' OR ');
}

function escapeLike(value) {
  return String(value).replace(/[\\%_]/g, ch => '\\' + ch);
}

function contentTokens(text) {
  const raw = String(text || '').toLowerCase().match(/[\p{L}\p{N}_]{2,}/gu) || [];
  const out = [];
  for (const tok of raw) {
    if (!STOPWORDS.has(tok)) out.push(tok);
  }
  return out;
}

function charTrigrams(text) {
  const norm = ` ${String(text || '').toLowerCase().replace(/[^\p{L}\p{N}\s]+/gu, ' ').replace(/\s+/g, ' ').trim()} `;
  const map = new Map();
  if (norm.length < 3) return map;
  for (let i = 0; i <= norm.length - 3; i++) {
    const tri = norm.slice(i, i + 3);
    map.set(tri, (map.get(tri) || 0) + 1);
  }
  return map;
}

function cosineMap(a, b) {
  if (!a.size || !b.size) return 0;
  let dot = 0, normA = 0, normB = 0;
  for (const [k, v] of a) {
    normA += v * v;
    const bv = b.get(k);
    if (bv) dot += v * bv;
  }
  for (const v of b.values()) normB += v * v;
  if (!normA || !normB) return 0;
  return dot / (Math.sqrt(normA) * Math.sqrt(normB));
}

function tokenJaccard(tokensA, tokensB) {
  const setA = new Set(tokensA);
  const setB = new Set(tokensB);
  if (!setA.size || !setB.size) return 0;
  let inter = 0;
  for (const t of setA) if (setB.has(t)) inter += 1;
  return inter / (setA.size + setB.size - inter);
}

/**
 * Pure-JS zero-dep hybrid lexical + character 3-gram similarity score in [0, 1].
 * Bridges typos, morphological variants (auth/authentication, cache/caching), and compound IDs.
 */
export function lexicalHybridSimilarity(queryText, docText) {
  const qToks = contentTokens(queryText);
  const dToks = contentTokens(docText);
  if (!qToks.length || !dToks.length) return 0;
  const dSet = new Set(dToks);
  let tokenHit = 0;
  for (const qt of new Set(qToks)) {
    if (dSet.has(qt)) {
      tokenHit += 1;
    } else if (qt.length >= 3) {
      let bestFuzzy = 0;
      for (const dt of dSet) {
        if (dt.startsWith(qt) || (dt.length >= 4 && qt.startsWith(dt))) {
          bestFuzzy = 0.78;
          break;
        }
        if (qt.length >= 5 && dt.length >= 5 && Math.abs(qt.length - dt.length) <= 4) {
          const tokTri = cosineMap(charTrigrams(qt), charTrigrams(dt));
          if (tokTri >= 0.42) bestFuzzy = Math.max(bestFuzzy, tokTri * 0.85);
        }
      }
      tokenHit += bestFuzzy;
    }
  }
  const recall = tokenHit / Math.max(1, new Set(qToks).size);
  const triCos = cosineMap(charTrigrams(queryText), charTrigrams(docText));
  return Math.min(1, recall * 0.62 + triCos * 0.38);
}

function polarityOf(text) {
  const s = String(text || '').toLowerCase();
  const hasNeg = /\b(?:never|do not|don't|avoid|stop using|no longer|instead of|ban|forbid)\b/.test(s);
  const hasPos = /\b(?:always|prefer|use|must|stick with|switch to|enable)\b/.test(s);
  if (hasNeg && !hasPos) return -1;
  if (hasPos && !hasNeg) return 1;
  if (/\binstead of\b|\bswitch(?:ed)?\s+to\b|\bnot\s+\w+\b/.test(s)) return 2; // explicit replacement
  return 0;
}

/**
 * Detect when a newly saved memory supersedes an older active memory in the same scope:
 *  - High near-duplicate similarity (>= 0.74 combined trigram + token overlap), OR
 *  - Explicit preference reversal / replacement (`always X` vs `never X`, `use Y instead of X`).
 */
const ENV_QUALIFIERS = new Map([
  ['production', 'prod'], ['prod', 'prod'],
  ['staging', 'staging'], ['stage', 'staging'],
  ['development', 'dev'], ['dev', 'dev'],
  ['qa', 'qa'], ['uat', 'uat'], ['canary', 'canary'],
  ['local', 'local'], ['sandbox', 'sandbox'], ['preview', 'preview'],
]);

function extractEnvQualifiers(text) {
  const envs = new Set();
  for (const tok of String(text || '').toLowerCase().split(/[^a-z0-9]+/)) {
    const canon = ENV_QUALIFIERS.get(tok);
    if (canon) envs.add(canon);
  }
  return envs;
}

export function detectSupersedes(candidate, existing) {
  if (!candidate || !existing || candidate.scope !== existing.scope) return false;
  const candText = `${candidate.title} ${candidate.content}`;
  const existText = `${existing.title} ${existing.content}`;
  // Never let distinct deployment-environment memories (e.g. production vs staging, even if both mention "test suite")
  // supersede each other. Environment qualifier sets must match exactly when both specify environments.
  const candEnvs = extractEnvQualifiers(candText);
  const existEnvs = extractEnvQualifiers(existText);
  if (candEnvs.size > 0 && existEnvs.size > 0) {
    if (candEnvs.size !== existEnvs.size || ![...candEnvs].every(e => existEnvs.has(e))) return false;
  } else if (candEnvs.size !== existEnvs.size) {
    // One memory is environment-scoped and the other is generic; require explicit replacement ("instead of") below.
    const hasExplicitReplace = /\binstead of\s+([\p{L}\p{N}_./-]{2,40})/iu.test(candText);
    if (!hasExplicitReplace) return false;
  }
  const jaccard = tokenJaccard(contentTokens(candText), contentTokens(existText));
  const tri = cosineMap(charTrigrams(candText), charTrigrams(existText));
  const combined = jaccard * 0.55 + tri * 0.45;
  if (combined >= 0.74) return true;

  // Explicit replacement: "use Y instead of X" / "switch to Y instead of X" where X appears in existing preference/convention
  const insteadMatch = /\binstead of\s+([\p{L}\p{N}_./-]{2,40})/iu.exec(candText);
  if (insteadMatch) {
    const replaced = insteadMatch[1].toLowerCase().replace(/[.,;:!?]+$/, '');
    const existLower = existText.toLowerCase();
    const hasReplaced = Boolean(replaced) && !STOPWORDS.has(replaced) && (
      contentTokens(existText).includes(replaced)
      || (/[./-]/.test(replaced) && existLower.includes(replaced))
    );
    if (hasReplaced && ['preference', 'convention', 'decision'].includes(existing.kind || 'fact')) return true;
  }

  // Opposite polarity on overlapping preference/convention subject
  if (['preference', 'convention'].includes(candidate.kind) && ['preference', 'convention'].includes(existing.kind || 'fact')) {
    const pNew = polarityOf(candText);
    const pOld = polarityOf(existText);
    if (pNew !== 0 && pOld !== 0 && pNew !== pOld && jaccard >= 0.34) return true;
  }
  return false;
}

function recencyAccessMultiplier(mem, nowMs = Date.now()) {
  const ts = Date.parse(mem.lastAccessedAt || mem.updatedAt || mem.createdAt || '') || nowMs;
  const ageDays = Math.max(0, (nowMs - ts) / (24 * 60 * 60 * 1000));
  // Gentle 45-day half-life floored at 0.65 so durable evergreen conventions stay discoverable
  const decay = 0.65 + 0.35 * Math.exp(-ageDays / 45);
  const accessBoost = 1 + 0.08 * Math.log1p(Math.max(0, Number(mem.accessCount) || 0));
  return decay * accessBoost;
}

const MEM_SELECT_COLS = 'id, scope, title, content, tags, kind, importance, confidence, access_count, last_accessed_at, valid_until, superseded_by, source_task_id, created_at, updated_at';
const MEM_SELECT_M_COLS = 'm.id, m.scope, m.title, m.content, m.tags, m.kind, m.importance, m.confidence, m.access_count, m.last_accessed_at, m.valid_until, m.superseded_by, m.source_task_id, m.created_at, m.updated_at';

function hydrateRow(row) {
  if (!row) return null;
  let tags = [];
  try {
    const parsed = JSON.parse(row.tags);
    if (Array.isArray(parsed)) tags = parsed;
  } catch {}
  return {
    id: row.id,
    scope: row.scope,
    title: row.title,
    content: row.content,
    tags,
    kind: row.kind || 'fact',
    importance: Number.isFinite(Number(row.importance)) ? Number(row.importance) : 0.6,
    confidence: Number.isFinite(Number(row.confidence)) ? Number(row.confidence) : 0.85,
    accessCount: Number.isInteger(row.access_count) ? row.access_count : Number(row.access_count || 0),
    lastAccessedAt: row.last_accessed_at || null,
    validUntil: row.valid_until || null,
    supersededBy: row.superseded_by || null,
    sourceTaskId: row.source_task_id || null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export function formatMemoryMarkdown(memories = [], { supersededCount = 0 } = {}) {
  const active = memories.filter(m => !m.validUntil);
  const lines = [
    '# G0DC0D3 Persistent Memory',
    '',
    '> Local human-auditable snapshot of active cross-session memories stored in `state.sqlite`.',
    ''
  ];
  if (!active.length) {
    lines.push('_No saved memories yet._', '');
    return lines.join('\n');
  }
  const byScope = new Map();
  for (const mem of active) {
    if (!byScope.has(mem.scope)) byScope.set(mem.scope, []);
    byScope.get(mem.scope).push(mem);
  }
  const scopes = [...byScope.keys()].sort((a, b) => {
    if (a === 'global' && b !== 'global') return -1;
    if (b === 'global' && a !== 'global') return 1;
    return a.localeCompare(b, 'en');
  });
  for (const scope of scopes) {
    const heading = scope === 'global' ? 'Global' : `Project: ${scope.slice('project:'.length)}`;
    lines.push(`## ${heading}`, '');
    for (const mem of byScope.get(scope)) {
      lines.push(`### ${mem.title}`);
      const meta = [`id: \`${mem.id}\``, `kind: \`${mem.kind || 'fact'}\``, `updated: ${mem.updatedAt}`];
      if (mem.tags?.length) meta.push(`tags: ${mem.tags.map(t => `\`${t}\``).join(', ')}`);
      lines.push(`_${meta.join(' · ')}_`, '');
      lines.push(mem.content, '');
    }
  }
  if (supersededCount > 0) {
    lines.push('---', '', `_Bi-temporal archive: ${supersededCount} superseded/invalidated memor${supersededCount === 1 ? 'y' : 'ies'} retained in \`state.sqlite\` for auditability._`, '');
  }
  return lines.join('\n');
}

const ENTITY_STOP = new Set([
  'the', 'and', 'for', 'that', 'this', 'with', 'from', 'have', 'your', 'about', 'what', 'when',
  'where', 'which', 'would', 'could', 'should', 'always', 'never', 'prefer', 'prefers', 'using',
  'used', 'uses', 'instead', 'over', 'into', 'more', 'some', 'than', 'then', 'them', 'they',
  'were', 'been', 'will', 'make', 'like', 'also', 'only', 'very', 'keep', 'note', 'fact',
  'global', 'project', 'preference', 'convention', 'decision', 'episode', 'system', 'default',
]);

export function extractEntities(text = '', tags = [], scope = 'global') {
  const entities = new Set();
  const add = raw => {
    const clean = String(raw || '').toLowerCase().replace(/^[@#./]+|[,.:;!?()[\]{}"'`]+$/g, '').trim();
    if (clean.length >= 2 && clean.length <= 48 && !ENTITY_STOP.has(clean) && /[a-z0-9]/.test(clean)) {
      entities.add(clean);
    }
  };
  if (typeof scope === 'string' && scope.startsWith('project:')) {
    const base = scope.slice('project:'.length).split(/[\\/]+/).filter(Boolean).pop();
    if (base) add(base);
  }
  if (Array.isArray(tags)) {
    for (const t of tags) add(t);
  }
  const src = String(text || '');
  // File paths / symbols (e.g. src/memory.mjs, G0DC0D3, HyperTuner, gpt-5.4, claude-4)
  for (const m of src.matchAll(/\b(?:[A-Z][a-z0-9]+(?:[A-Z][a-z0-9]+)+|[A-Z0-9][A-Z0-9_-]{2,}|[a-z]+[-_][a-z0-9.-]+|[a-z0-9_-]+\.(?:mjs|js|ts|py|rs|go|swift|sql|json|css|html|sh))\b/g)) {
    add(m[0]);
  }
  // Capitalized proper nouns / product names (not sentence-initial stop words)
  for (const m of src.matchAll(/\b[A-Z][a-zA-Z0-9._-]{2,32}\b/g)) {
    add(m[0]);
  }
  // Backtick-quoted identifiers
  for (const m of src.matchAll(/`([^`\n]{2,48})`/g)) {
    add(m[1]);
  }
  return [...entities].slice(0, 14);
}

export function extractEntityTriples(title = '', content = '', tags = [], scope = 'global') {
  const combined = `${title}\n${content}`;
  const entities = extractEntities(combined, tags, scope);
  if (entities.length < 2) return [];
  const lower = combined.toLowerCase();
  const relation = /\b(instead of|replaced|migrated from|switched from)\b/.test(lower) ? 'replaced'
    : /\b(never|avoid|do not use|don't use|ban|disable)\b/.test(lower) ? 'avoids'
    : /\b(prefer|prefers|always use|default to)\b/.test(lower) ? 'prefers'
    : /\b(fixed|fix|bug|resolved|crash|regression)\b/.test(lower) ? 'fixed'
    : /\b(decided|decision|architecture|chose|chosen)\b/.test(lower) ? 'decided'
    : 'relates_to';
  const triples = [];
  const primary = entities[0];
  for (let i = 1; i < Math.min(entities.length, 8); i++) {
    triples.push({ subject: primary, relation, object: entities[i] });
  }
  if (entities.length >= 3) {
    triples.push({ subject: entities[1], relation, object: entities[2] });
  }
  return triples;
}

export function cosineSimilarity(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length === 0 || a.length !== b.length) return 0;
  let dot = 0, na = 0, nb = 0;
  for (let i = 0; i < a.length; i++) {
    const x = Number(a[i]);
    const y = Number(b[i]);
    if (!Number.isFinite(x) || !Number.isFinite(y)) return 0;
    dot += x * y;
    na += x * x;
    nb += y * y;
  }
  const denom = Math.sqrt(na) * Math.sqrt(nb);
  return denom > 0 ? dot / denom : 0;
}

export class MemoryStore {
  constructor(store, { extraSecrets = () => [] } = {}) {
    if (!store || !store.db) throw new Error('Store instance is required for MemoryStore');
    this.store = store;
    this.db = store.db;
    this.dataDir = store.dataDir;
    this.memoryFile = path.join(this.dataDir, 'memory.md');
    this.extraSecrets = extraSecrets;
  }

  get hasFts() {
    return Boolean(this.store.hasMemoryFts);
  }

  _syncMemoryEdges(memoryId, { scope = 'global', title = '', content = '', tags = [], now = new Date().toISOString() } = {}) {
    if (!memoryId) return;
    this._stmt('DELETE FROM memory_edges WHERE memory_id = ?').run(memoryId);
    const triples = extractEntityTriples(title, content, tags, scope);
    if (!triples.length) return;
    const ins = this._stmt(
      'INSERT OR REPLACE INTO memory_edges(id, memory_id, subject, relation, object, scope, valid_from, valid_until) VALUES(?, ?, ?, ?, ?, ?, ?, NULL)'
    );
    for (let i = 0; i < triples.length; i++) {
      const t = triples[i];
      ins.run(`${memoryId}:e${i}`, memoryId, t.subject, t.relation, t.object, scope, now);
    }
  }

  _invalidateMemoryEdges(memoryId, now = new Date().toISOString(), hard = false) {
    if (!memoryId) return;
    if (hard) this._stmt('DELETE FROM memory_edges WHERE memory_id = ?').run(memoryId);
    else this._stmt('UPDATE memory_edges SET valid_until = ? WHERE memory_id = ? AND valid_until IS NULL').run(now, memoryId);
  }

  setEmbedding(memoryId, vector, model = 'local') {
    const cleanId = String(memoryId || '').trim();
    if (!cleanId || !Array.isArray(vector) || vector.length < 4) return false;
    if (!vector.every(v => typeof v === 'number' && Number.isFinite(v))) return false;
    try {
      // A delayed embedding must not recreate derived data after deletion or
      // archival. Check eligibility in the same statement as the write.
      const result = this._stmt(
        `INSERT OR REPLACE INTO memory_embeddings(memory_id, model, dims, vector, updated_at)
         SELECT id, ?, ?, ?, ? FROM memories WHERE id = ? AND valid_until IS NULL`
      ).run(String(model || 'local').slice(0, 80), vector.length, JSON.stringify(vector), new Date().toISOString(), cleanId);
      return result.changes > 0;
    } catch {
      return false;
    }
  }

  semanticSearch(queryVector, { scope = null, includeGlobal = true, includeMuted = true, limit = 12, minSimilarity = 0.25 } = {}) {
    if (!Array.isArray(queryVector) || queryVector.length < 4) return [];
    const cap = Math.max(1, Math.min(50, Number(limit) || 12));
    try {
      const { whereParts, scopeParams } = this._searchFilter({ scope, includeGlobal, includeMuted });
      whereParts.push('e.dims = ?');
      const params = [...scopeParams, queryVector.length];
      const rows = this._stmt(
        `SELECT ${MEM_SELECT_M_COLS}, e.vector AS emb_vector
         FROM memory_embeddings e
         JOIN memories m ON m.id = e.memory_id
         WHERE ${whereParts.join(' AND ')}
         LIMIT 500`
      ).all(...params);
      const scored = [];
      for (const row of rows) {
        let vec;
        try { vec = JSON.parse(row.emb_vector); } catch { continue; }
        const sim = cosineSimilarity(queryVector, vec);
        if (sim >= minSimilarity) {
          scored.push({ memory: hydrateRow(row), similarity: sim });
        }
      }
      scored.sort((a, b) => b.similarity - a.similarity);
      return scored.slice(0, cap);
    } catch {
      return [];
    }
  }

  _expandEntityGraph(seedEntities = [], { excludeIds = new Set(), scope = null, includeGlobal = true, includeMuted = true, maxHops = 2, limit = 8 } = {}) {
    const frontier = new Set((seedEntities || []).map(e => String(e || '').toLowerCase().trim()).filter(e => e.length >= 2));
    if (!frontier.size) return [];
    const visitedEntities = new Set(frontier);
    const discovered = new Map(); // memoryId -> { hop, via }
    const { whereParts, scopeParams } = this._searchFilter({ scope, includeGlobal, includeMuted });

    try {
      for (let hop = 1; hop <= Math.min(2, maxHops); hop++) {
        const batch = [...frontier].slice(0, 16);
        if (!batch.length) break;
        frontier.clear();
        const placeholders = batch.map(() => '?').join(',');
        const rows = this._stmt(
          `SELECT e.memory_id, e.subject, e.object, m.scope FROM memory_edges e
           JOIN memories m ON m.id=e.memory_id
           WHERE e.valid_until IS NULL AND ${whereParts.join(' AND ')}
             AND (e.subject IN (${placeholders}) OR e.object IN (${placeholders}))
           LIMIT 120`
        ).all(...scopeParams, ...batch, ...batch);
        for (const r of rows) {
          if (!excludeIds.has(r.memory_id) && !discovered.has(r.memory_id)) {
            discovered.set(r.memory_id, { hop, via: `${r.subject}↔${r.object}` });
          }
          if (hop < maxHops) {
            if (!visitedEntities.has(r.subject)) { visitedEntities.add(r.subject); frontier.add(r.subject); }
            if (!visitedEntities.has(r.object)) { visitedEntities.add(r.object); frontier.add(r.object); }
          }
        }
      }
      if (!discovered.size) return [];
      const ids = [...discovered.keys()].slice(0, limit * 2);
      const idPlaceholders = ids.map(() => '?').join(',');
      const memRows = this._stmt(
        `SELECT ${MEM_SELECT_M_COLS} FROM memories m WHERE m.valid_until IS NULL AND m.id IN (${idPlaceholders})`
      ).all(...ids);
      return memRows
        .map(r => {
          const mem = hydrateRow(r);
          const meta = discovered.get(mem.id);
          return { memory: mem, hop: meta?.hop || 1, via: meta?.via || '' };
        })
        .sort((a, b) => a.hop - b.hop || (b.memory.importance || 0) - (a.memory.importance || 0))
        .slice(0, limit);
    } catch {
      return [];
    }
  }

  _stmt(sql) {
    return typeof this.store._stmt === 'function' ? this.store._stmt(sql) : this.db.prepare(sql);
  }

  _transactionWithMirror(work) {
    try {
      return this.store.transaction(() => {
        const result = work();
        // If the derived file cannot be replaced, keep the original row and
        // owner controls available for retry instead of partly committing.
        this.syncMarkdown();
        return result;
      });
    } catch (cause) {
      // A COMMIT failure can happen after the file replacement. Restore the
      // mirror from the rolled-back database when the filesystem permits it.
      try { this.syncMarkdown(); } catch {}
      throw cause;
    }
  }

  /** @param {{title?: string, content?: string, scope?: string, tags?: string[], kind?: string,
   * importance?: number, confidence?: number, sourceTaskId?: string, checkAdmission?: boolean}} [input] */
  saveMemory({
    title,
    content,
    scope = 'global',
    tags = [],
    kind = 'fact',
    importance = null,
    confidence = 0.85,
    sourceTaskId = null,
    checkAdmission = true,
  } = {}) {
    if (typeof title !== 'string' || !title.trim() || title.trim().length > 120 || /[\0\r\n]/.test(title)) {
      throw error('INVALID_MEMORY', 'Memory title must be 1–120 single-line characters.');
    }
    if (typeof content !== 'string' || !content.trim() || content.trim().length > 4000 || content.includes('\0')) {
      throw error('INVALID_MEMORY', 'Memory content must be 1–4000 characters without NUL bytes.');
    }
    const rawTags = normalizeTags(tags);
    if (checkAdmission) {
      const verdict = detectMemoryPoisoning(title, `${content}\n${rawTags.join(' ')}`);
      if (verdict.blocked) throw error('MEMORY_ADMISSION_BLOCKED', verdict.reason);
      const policy = this.getControlPolicy();
      const normalizedKind = normalizeMemoryKind(kind);
      if (policy.autoCapture && policy.autoCapture[normalizedKind] === false) {
        throw error('MEMORY_CAPTURE_DISABLED', `Auto-remember is paused for "${normalizedKind}" memories in Settings → Memory & Data.`);
      }
      const combinedLower = `${title}\n${content}\n${rawTags.join(' ')}`.toLowerCase();
      for (const pat of (policy.neverRememberPatterns || [])) {
        if (pat && combinedLower.includes(pat.toLowerCase())) {
          throw error('MEMORY_NEVER_REMEMBER', `Blocked by your "Never Remember" rule ("${pat}").`);
        }
      }
    }

    const secrets = [...environmentSecrets(), ...this.extraSecrets()];
    const cleanTitle = redactOutboundText(title.trim(), secrets).text;
    const cleanContent = redactOutboundText(content.trim(), secrets).text;
    const cleanScope = normalizeMemoryScope(scope);
    const cleanTags = normalizeTags(rawTags.map(t => redactOutboundText(t, secrets).text));
    const cleanKind = normalizeMemoryKind(kind);
    const cleanImportance = normalizeImportance(importance, cleanKind);
    const cleanConfidence = Number.isFinite(Number(confidence)) ? Math.max(0.1, Math.min(1, Number(confidence))) : 0.85;
    const cleanSourceTaskId = typeof sourceTaskId === 'string' && sourceTaskId.trim() ? sourceTaskId.trim().slice(0, 120) : null;
    const now = new Date().toISOString();

    const controls = this.getControlPolicy();
    const protectedIds = new Set([...controls.pinnedIds, ...controls.mutedIds]);
    const { memory, created, supersededIds } = this._transactionWithMirror(() => {
      const existing = this._stmt(
        `SELECT ${MEM_SELECT_COLS} FROM memories WHERE scope = ? AND lower(title) = lower(?) AND valid_until IS NULL`
      ).get(cleanScope, cleanTitle);

      // Pins and mutes are owner decisions. Automatic capture and agent saves
      // must not silently replace their content through the same-title upsert.
      // Owner management explicitly bypasses admission and can still edit them.
      if (checkAdmission && existing && protectedIds.has(existing.id)) {
        throw error('MEMORY_PROTECTED', 'This memory is pinned or muted by the owner. Edit it in Settings → Memory & Data.');
      }

      const id = existing ? existing.id : randomUUID();
      const createdAt = existing ? existing.created_at : now;
      const tagsJson = JSON.stringify(cleanTags);

      if (existing) {
        this._stmt(
          'UPDATE memories SET title = ?, content = ?, tags = ?, kind = ?, importance = ?, confidence = ?, source_task_id = COALESCE(?, source_task_id), updated_at = ? WHERE id = ?'
        ).run(cleanTitle, cleanContent, tagsJson, cleanKind, cleanImportance, cleanConfidence, cleanSourceTaskId, now, id);
      } else {
        this._stmt(
          'INSERT INTO memories(id, scope, title, content, tags, kind, importance, confidence, access_count, last_accessed_at, valid_until, superseded_by, source_task_id, created_at, updated_at) VALUES(?, ?, ?, ?, ?, ?, ?, ?, 0, NULL, NULL, NULL, ?, ?, ?)'
        ).run(id, cleanScope, cleanTitle, cleanContent, tagsJson, cleanKind, cleanImportance, cleanConfidence, cleanSourceTaskId, createdAt, now);
      }

      // Bi-temporal contradiction & near-duplicate superseding within the same scope
      const superseded = [];
      const peers = this._stmt(
        `SELECT ${MEM_SELECT_COLS} FROM memories WHERE scope = ? AND valid_until IS NULL AND id != ? ORDER BY updated_at DESC LIMIT 80`
      ).all(cleanScope, id).map(hydrateRow);
      const candidate = { id, scope: cleanScope, title: cleanTitle, content: cleanContent, kind: cleanKind };
      for (const peer of peers) {
        if (!protectedIds.has(id) && !protectedIds.has(peer.id) && detectSupersedes(candidate, peer)) {
          this._stmt('UPDATE memories SET valid_until = ?, superseded_by = ? WHERE id = ?').run(now, id, peer.id);
          if (this.hasFts) {
            this._stmt('DELETE FROM memories_fts WHERE id = ?').run(peer.id);
          }
          this._invalidateMemoryEdges(peer.id, now, false);
          superseded.push(peer.id);
        }
      }

      if (this.hasFts) {
        this._stmt('DELETE FROM memories_fts WHERE id = ?').run(id);
        this._stmt('INSERT INTO memories_fts(id, scope, title, content, tags) VALUES(?, ?, ?, ?, ?)').run(
          id, cleanScope, cleanTitle, cleanContent, cleanTags.join(' ')
        );
      }
      if (existing && (existing.title !== cleanTitle || existing.content !== cleanContent || existing.tags !== tagsJson)) {
        this._stmt('DELETE FROM memory_embeddings WHERE memory_id=?').run(id);
      }
      this._syncMemoryEdges(id, { scope: cleanScope, title: cleanTitle, content: cleanContent, tags: cleanTags, now });

      const saved = this._stmt(`SELECT ${MEM_SELECT_COLS} FROM memories WHERE id = ?`).get(id);
      return { memory: hydrateRow(saved), created: !existing, supersededIds: superseded };
    });

    if (!created) this.store.checkpointDeletedData();
    return { ok: true, memory, created, supersededIds };
  }

  deleteMemory(id, { allowedScopes = null } = {}) {
    if (typeof id !== 'string' || !id.trim() || id.length > 120) {
      throw error('INVALID_MEMORY', 'Memory id must be a non-empty string.');
    }
    const cleanId = id.trim();
    const deleted = this._deleteMemories([cleanId], { allowedScopes }).length > 0;
    return { ok: true, id: cleanId, deleted };
  }

  _deleteMemories(ids, { allowedScopes = null } = {}) {
    const scopes = allowedScopes === null ? null : allowedScopes.map(normalizeMemoryScope);
    const deletedIds = this._transactionWithMirror(() => {
      // An older note that one of these replaced is hidden from every list. Delete it as well, or nobody ever could.
      ids = this._stmt(`WITH RECURSIVE gone(id) AS (SELECT value FROM json_each(?) UNION SELECT m.id FROM memories m JOIN gone ON m.superseded_by = gone.id) SELECT id FROM gone`).all(JSON.stringify(ids)).map(row => row.id);
      const rows = scopes === null
        ? this._stmt('DELETE FROM memories WHERE id IN (SELECT value FROM json_each(?)) RETURNING id').all(JSON.stringify(ids))
        : this._stmt('DELETE FROM memories WHERE id IN (SELECT value FROM json_each(?)) AND scope IN (SELECT value FROM json_each(?)) RETURNING id').all(JSON.stringify(ids), JSON.stringify(scopes));
      const deleted = rows.map(row => row.id);
      if (deleted.length && this.hasFts) {
        this._stmt('DELETE FROM memories_fts WHERE id IN (SELECT value FROM json_each(?))').run(JSON.stringify(deleted));
      }
      if (deleted.length) {
        this._stmt('DELETE FROM memory_edges WHERE memory_id IN (SELECT value FROM json_each(?))').run(JSON.stringify(deleted));
        this._stmt('DELETE FROM memory_embeddings WHERE memory_id IN (SELECT value FROM json_each(?))').run(JSON.stringify(deleted));
        const removed = new Set(deleted);
        const policy = this.getControlPolicy();
        this.updateControlPolicy({ mutedIds: policy.mutedIds.filter(x => !removed.has(x)), pinnedIds: policy.pinnedIds.filter(x => !removed.has(x)) });
      }
      return deleted;
    });
    if (deletedIds.length) this.store.checkpointDeletedData();
    return deletedIds;
  }

  /**
   * Granular "Right to be Forgotten" / topic unlearning:
   * Soft-invalidates (or hard-deletes) all active memories matching a query/topic
   * and immediately purges them from FTS5 and memory.md.
   */
  forgetMemories({ query = '', scope = null, includeGlobal = true, hard = false, limit = 25 } = {}) {
    const cleanQuery = typeof query === 'string' ? query.trim() : '';
    if (!cleanQuery) throw error('INVALID_MEMORY', 'Provide a non-empty query or topic to forget.');
    const found = this.searchMemories({ query: cleanQuery, scope, includeGlobal, limit }).memories;
    if (!found.length) return { ok: true, forgottenCount: 0, forgottenIds: [], hard: Boolean(hard) };
    if (hard) {
      const forgottenIds = this._deleteMemories(found.map(mem => mem.id));
      return { ok: true, forgottenCount: forgottenIds.length, forgottenIds, hard: true };
    }

    const now = new Date().toISOString();
    const forgottenIds = [];
    this._transactionWithMirror(() => {
      for (const mem of found) {
        this._stmt('UPDATE memories SET valid_until = ? WHERE id = ? AND valid_until IS NULL').run(now, mem.id);
        if (this.hasFts) {
          this._stmt('DELETE FROM memories_fts WHERE id = ?').run(mem.id);
        }
        this._invalidateMemoryEdges(mem.id, now, false);
        forgottenIds.push(mem.id);
      }
    });
    return { ok: true, forgottenCount: forgottenIds.length, forgottenIds, hard: Boolean(hard) };
  }

  /**
   * Sleep-time memory consolidation:
   * - Merges near-duplicate active memories in the same scope (preserving highest importance & summed accessCount)
   * - Soft-archives stale low-importance zero-access episodes older than `staleDays` (default 60d)
   */
  consolidateMemories({ scope = null, staleDays = 60 } = {}) {
    const now = new Date().toISOString();
    const cutoffMs = Date.now() - Math.max(7, Number(staleDays) || 60) * 24 * 60 * 60 * 1000;
    let mergedCount = 0;
    let archivedCount = 0;
    const controls = this.getControlPolicy();
    const protectedIds = new Set([...controls.pinnedIds, ...controls.mutedIds]);

    this._transactionWithMirror(() => {
      let rows;
      if (scope && scope !== 'all') {
        const norm = normalizeMemoryScope(scope);
        rows = this._stmt(`SELECT ${MEM_SELECT_COLS} FROM memories WHERE scope = ? AND valid_until IS NULL ORDER BY updated_at DESC`).all(norm).map(hydrateRow);
      } else {
        rows = this._stmt(`SELECT ${MEM_SELECT_COLS} FROM memories WHERE valid_until IS NULL ORDER BY updated_at DESC`).all().map(hydrateRow);
      }

      const invalidated = new Set();
      // 1. Merge near-duplicates within same scope (keep newest/richer entry)
      for (let i = 0; i < rows.length; i++) {
        const keeper = rows[i];
        if (invalidated.has(keeper.id) || protectedIds.has(keeper.id)) continue;
        for (let j = i + 1; j < rows.length; j++) {
          const older = rows[j];
          if (invalidated.has(older.id) || protectedIds.has(older.id) || older.scope !== keeper.scope) continue;
          if (detectSupersedes(keeper, older)) {
            const bestImportance = Math.max(keeper.importance, older.importance);
            const sumAccess = (keeper.accessCount || 0) + (older.accessCount || 0);
            this._stmt('UPDATE memories SET importance = ?, access_count = ? WHERE id = ?').run(bestImportance, sumAccess, keeper.id);
            this._stmt('UPDATE memories SET valid_until = ?, superseded_by = ? WHERE id = ?').run(now, keeper.id, older.id);
            if (this.hasFts) {
              this._stmt('DELETE FROM memories_fts WHERE id = ?').run(older.id);
            }
            keeper.importance = bestImportance;
            keeper.accessCount = sumAccess;
            invalidated.add(older.id);
            mergedCount += 1;
          }
        }
      }

      // 2. Archive stale low-importance untouched episodes
      for (const mem of rows) {
        if (invalidated.has(mem.id) || protectedIds.has(mem.id)) continue;
        if (mem.kind !== 'episode') continue;
        if (mem.importance >= 0.75 || mem.accessCount > 0) continue;
        const ts = Date.parse(mem.updatedAt || mem.createdAt || '') || Date.now();
        if (ts < cutoffMs) {
          this._stmt('UPDATE memories SET valid_until = ? WHERE id = ?').run(now, mem.id);
          if (this.hasFts) {
            this._stmt('DELETE FROM memories_fts WHERE id = ?').run(mem.id);
          }
          archivedCount += 1;
        }
      }
    });

    return { ok: true, mergedCount, archivedCount };
  }

  listMemories({ scope = null, limit = 50, includeInvalidated = false } = {}) {
    const cap = Math.max(1, Math.min(2000, Math.trunc(Number(limit)) || 50));
    const activeClause = includeInvalidated ? '' : 'valid_until IS NULL';
    let rows;
    if (scope && scope !== 'all') {
      const normalized = normalizeMemoryScope(scope);
      const where = activeClause ? `WHERE scope = ? AND ${activeClause}` : 'WHERE scope = ?';
      rows = this._stmt(
        `SELECT ${MEM_SELECT_COLS} FROM memories ${where} ORDER BY updated_at DESC LIMIT ?`
      ).all(normalized, cap);
    } else {
      const where = activeClause ? `WHERE ${activeClause}` : '';
      rows = this._stmt(
        `SELECT ${MEM_SELECT_COLS}
         FROM memories
         ${where}
         ORDER BY (CASE WHEN scope = 'global' THEN 0 ELSE 1 END) ASC, scope ASC, updated_at DESC
         LIMIT ?`
      ).all(cap);
    }
    return { ok: true, memories: rows.map(hydrateRow) };
  }

  _searchFilter({ scope = null, includeGlobal = true, includeInvalidated = false, includeMuted = true } = {}) {
    const whereParts = [];
    const scopeParams = [];
    let priorityScope = '';

    if (!includeInvalidated) whereParts.push('m.valid_until IS NULL');
    // Apply owner exclusions before each candidate limit, including the FTS,
    // substring and fuzzy fallback pools. Owner management can still list them.
    if (!includeMuted) {
      whereParts.push('m.id NOT IN (SELECT value FROM json_each(?))');
      scopeParams.push(JSON.stringify(this.getControlPolicy().mutedIds));
    }

    if (scope && scope !== 'all') {
      const normalized = normalizeMemoryScope(scope);
      if (normalized === 'global') {
        whereParts.push("m.scope = 'global'");
      } else {
        priorityScope = normalized;
        if (includeGlobal) {
          whereParts.push("(m.scope = ? OR m.scope = 'global')");
          scopeParams.push(normalized);
        } else {
          whereParts.push('m.scope = ?');
          scopeParams.push(normalized);
        }
      }
    }

    return { whereParts, scopeParams, priorityScope };
  }

  searchMemories({ query = '', scope = null, includeGlobal = true, limit = 10, includeInvalidated = false, includeMuted = true, queryVector = null } = {}) {
    const cap = Math.max(1, Math.min(50, Math.trunc(Number(limit)) || 10));
    const trimmedQuery = typeof query === 'string' ? query.trim() : '';

    const { whereParts, scopeParams, priorityScope } = this._searchFilter({ scope, includeGlobal, includeInvalidated, includeMuted });

    const baseWhere = whereParts.length ? `WHERE ${whereParts.join(' AND ')}` : '';
    const orderPriority = "(CASE WHEN m.scope = ? THEN 0 WHEN m.scope = 'global' THEN 1 ELSE 2 END) ASC";

    if (!trimmedQuery) {
      const rows = this._stmt(
        `SELECT ${MEM_SELECT_M_COLS}
         FROM memories m
         ${baseWhere}
         ORDER BY ${orderPriority}, m.importance DESC, m.updated_at DESC
         LIMIT ?`
      ).all(...scopeParams, priorityScope, cap);
      return { ok: true, memories: rows.map(hydrateRow) };
    }

    // 1. Primary candidate pool via Porter FTS5 BM25 (prefix-aware)
    const ftsRanks = new Map();
    const candidateMap = new Map();
    const ftsQuery = this.hasFts && !includeInvalidated ? sanitizeFtsQuery(trimmedQuery) : '';
    if (this.hasFts && ftsQuery) {
      try {
        const ftsWhere = whereParts.length
          ? `WHERE memories_fts MATCH ? AND ${whereParts.join(' AND ')}`
          : 'WHERE memories_fts MATCH ?';
        const ftsRows = this._stmt(
          `SELECT ${MEM_SELECT_M_COLS}
           FROM memories_fts
           JOIN memories m ON m.id = memories_fts.id
           ${ftsWhere}
           ORDER BY ${orderPriority}, bm25(memories_fts) ASC, m.updated_at DESC
           LIMIT ?`
        ).all(ftsQuery, ...scopeParams, priorityScope, Math.max(cap * 3, 24));
        ftsRows.forEach((row, idx) => {
          const mem = hydrateRow(row);
          candidateMap.set(mem.id, mem);
          ftsRanks.set(mem.id, idx + 1);
        });
      } catch {
        // Fall through cleanly to lexical + LIKE pool.
      }
    }

    // 2. Secondary lexical/fuzzy candidate pool (catches typos, substrings, and invalidated audit queries)
    const pattern = `%${escapeLike(trimmedQuery.toLowerCase())}%`;
    const likeExpr = `(lower(m.title) LIKE ? ESCAPE '\\' OR lower(m.content) LIKE ? ESCAPE '\\' OR lower(m.tags) LIKE ? ESCAPE '\\')`;
    const likeWhere = whereParts.length ? `WHERE ${whereParts.join(' AND ')} AND ${likeExpr}` : `WHERE ${likeExpr}`;
    const likeRows = this._stmt(
      `SELECT ${MEM_SELECT_M_COLS}
       FROM memories m
       ${likeWhere}
       ORDER BY ${orderPriority}, m.updated_at DESC
       LIMIT ?`
    ).all(...scopeParams, pattern, pattern, pattern, priorityScope, Math.max(cap * 2, 16));
    for (const row of likeRows) {
      const mem = hydrateRow(row);
      if (!candidateMap.has(mem.id)) candidateMap.set(mem.id, mem);
    }

    // If still sparse, scan up to 80 scoped active memories with pure-JS char 3-gram similarity
    if (candidateMap.size < cap) {
      const poolRows = this._stmt(
        `SELECT ${MEM_SELECT_M_COLS}
         FROM memories m
         ${baseWhere}
         ORDER BY ${orderPriority}, m.updated_at DESC
         LIMIT 80`
      ).all(...scopeParams, priorityScope);
      for (const row of poolRows) {
        const mem = hydrateRow(row);
        if (candidateMap.has(mem.id)) continue;
        const docText = `${mem.title} ${mem.content} ${(mem.tags || []).join(' ')}`;
        const sim = lexicalHybridSimilarity(trimmedQuery, docText);
        if (sim >= 0.28) candidateMap.set(mem.id, mem);
      }
    }

    // 2b. Memory 4.0: Entity-Relation Graph 1–2 hop expansion (multi-hop recall across linked notes)
    const graphRanks = new Map();
    if (!includeInvalidated) {
      const seedEntities = new Set(extractEntities(trimmedQuery, [], scope || 'global'));
      for (const mem of [...candidateMap.values()].slice(0, 4)) {
        for (const ent of extractEntities(`${mem.title} ${mem.content}`, mem.tags, mem.scope).slice(0, 4)) {
          seedEntities.add(ent);
        }
      }
      const graphHits = this._expandEntityGraph([...seedEntities], {
        excludeIds: new Set(candidateMap.keys()),
        scope,
        includeGlobal,
        includeMuted,
        maxHops: 2,
        limit: Math.max(6, Math.min(16, cap)),
      });
      graphHits.forEach((hit, idx) => {
        if (!candidateMap.has(hit.memory.id)) candidateMap.set(hit.memory.id, hit.memory);
        graphRanks.set(hit.memory.id, { rank: idx + 1, hop: hit.hop, via: hit.via });
      });
    }

    // 2c. Memory 4.0: Optional Dense Vector Cosine Similarity (when local/provider embeddings exist)
    const vecRanks = new Map();
    if (!includeInvalidated && Array.isArray(queryVector) && queryVector.length >= 4) {
      const vecHits = this.semanticSearch(queryVector, { scope, includeGlobal, includeMuted, limit: Math.max(cap * 2, 16) });
      vecHits.forEach((hit, idx) => {
        if (!candidateMap.has(hit.memory.id)) candidateMap.set(hit.memory.id, hit.memory);
        vecRanks.set(hit.memory.id, { rank: idx + 1, sim: hit.similarity });
      });
    }

    if (!candidateMap.size) return { ok: true, memories: [] };

    // 3. 4-Signal Hybrid Reciprocal Rank Fusion (RRF):
    //    Porter BM25 + char 3-gram/token cosine + Entity Graph (1–2 hop) + Dense Vector Cosine
    const candidates = [...candidateMap.values()];
    const lexScores = new Map();
    for (const mem of candidates) {
      const docText = `${mem.title} ${mem.content} ${(mem.tags || []).join(' ')}`;
      lexScores.set(mem.id, lexicalHybridSimilarity(trimmedQuery, docText));
    }
    const lexSorted = [...candidates].sort((a, b) => (lexScores.get(b.id) || 0) - (lexScores.get(a.id) || 0));
    const lexRanks = new Map(lexSorted.map((m, idx) => [m.id, idx + 1]));

    const nowMs = Date.now();
    const RRF_K = 24;
    const scored = candidates.map(mem => {
      const fRank = ftsRanks.get(mem.id);
      const lRank = lexRanks.get(mem.id);
      const gInfo = graphRanks.get(mem.id);
      const vInfo = vecRanks.get(mem.id);
      const rrf = (fRank ? 1 / (RRF_K + fRank) : 0)
        + (lRank ? 0.85 / (RRF_K + lRank) : 0)
        + (gInfo ? (gInfo.hop === 1 ? 0.72 : 0.48) / (RRF_K + gInfo.rank) : 0)
        + (vInfo ? 1.15 / (RRF_K + vInfo.rank) : 0);
      const lexSim = lexScores.get(mem.id) || 0;
      const vecBoost = vInfo ? vInfo.sim * 0.55 : 0;
      const scopeBoost = priorityScope && mem.scope === priorityScope ? 0.35 : 0;
      const kindMult = KIND_WEIGHT[mem.kind] || 1.0;
      const impMult = 0.8 + 0.4 * (mem.importance || 0.6);
      const lifeMult = recencyAccessMultiplier(mem, nowMs);
      const score = (rrf * 18 + lexSim * 0.65 + vecBoost) * kindMult * impMult * lifeMult + scopeBoost;
      const matchScore = Math.round(score * 1000) / 1000;
      const scopeTag = priorityScope && mem.scope === priorityScope ? 'project' : (mem.scope === 'global' ? 'global' : 'scoped');
      const modeTag = vInfo && !fRank ? 'semantic-vector'
        : gInfo && !fRank ? `entity-graph-${gInfo.hop}hop`
        : fRank ? 'hybrid-match' : 'fuzzy-match';
      return {
        ...mem,
        matchScore,
        matchReason: `${scopeTag} · ${modeTag} (${matchScore.toFixed(2)})`,
      };
    });

    scored.sort((a, b) => {
      if (priorityScope) {
        const ap = a.scope === priorityScope ? 0 : 1;
        const bp = b.scope === priorityScope ? 0 : 1;
        if (ap !== bp) return ap - bp;
      }
      return b.matchScore - a.matchScore;
    });

    return { ok: true, memories: scored.slice(0, cap) };
  }

  _recordAccess(ids = []) {
    if (!ids.length) return;
    const now = new Date().toISOString();
    try {
      const stmt = this._stmt('UPDATE memories SET access_count = access_count + 1, last_accessed_at = ? WHERE id = ?');
      for (const id of ids) stmt.run(now, id);
    } catch {}
  }

  relevantForTask(task, { limit = 6, maxChars = 1800, trackAccess = true, includeEpisodes = false } = {}) {
    if (!task || task.fixtureId || task.crewMember || String(task.contextMode || '').trim().toLowerCase() === 'clean') return [];
    const projectScope = (task.sourcePath || task.workspace) ? normalizeMemoryScope(`project:${task.sourcePath || task.workspace}`) : null;
    const queryParts = [
      ...(Array.isArray(task.followups) ? task.followups
        .filter(f => f?.source !== 'autopilot' && f?.source !== 'import')
        .slice(-2).reverse().map(f => String(f?.message || '').slice(0, 260)) : []),
      task.title || '',
      task.objective || '',
    ].filter(Boolean);
    // Avoid matching an unrelated note solely on words like "the" or "and".
    const query = [...new Set(contentTokens(queryParts.join(' ').slice(0, 900)))].join(' ');

    const policy = this.getControlPolicy();
    const mutedSet = new Set(policy.mutedIds || []);
    const pinnedSet = new Set(policy.pinnedIds || []);

    const picked = [];
    const pickedTokenSets = [];
    const seen = new Set();
    const tokenizeForDedup = (item) => new Set(
      `${item?.title || ''} ${item?.content || ''}`
        .toLowerCase()
        .replace(/[^a-z0-9\s]/g, ' ')
        .split(/\s+/)
        .filter(w => w.length >= 3)
    );
    const isNearDuplicate = (tokens) => {
      if (tokens.size < 4) return false;
      for (const prev of pickedTokenSets) {
        if (prev.size < 4) continue;
        let overlap = 0;
        for (const t of tokens) if (prev.has(t)) overlap += 1;
        const union = tokens.size + prev.size - overlap;
        if (union > 0 && (overlap / union) >= 0.72) return true;
      }
      return false;
    };
    const pushAll = (items, fallbackReason = null, { skipDedup = false } = {}) => {
      for (const item of items) {
        if (picked.length >= limit) break;
        if (mutedSet.has(item.id)) continue;
        if (seen.has(item.id)) continue;
        if (!skipDedup && projectScope && item.scope === 'global' && picked.some(p =>
          p.scope === projectScope && p.kind === item.kind && p.title.toLowerCase() === item.title.toLowerCase())) continue;
        const tokens = tokenizeForDedup(item);
        if (!skipDedup && isNearDuplicate(tokens)) continue;
        seen.add(item.id);
        pickedTokenSets.push(tokens);
        picked.push(fallbackReason && !item.matchReason ? { ...item, matchReason: fallbackReason } : item);
      }
    };

    // Always prioritize user-pinned memories for this scope first (never dedup-dropped)
    if (pinnedSet.size > 0) {
      const pinned = this._stmt(`SELECT ${MEM_SELECT_COLS} FROM memories
        WHERE valid_until IS NULL AND id IN (SELECT value FROM json_each(?))
        AND (scope = 'global' OR scope = ?) AND id NOT IN (SELECT value FROM json_each(?))
        ORDER BY (CASE WHEN scope = ? THEN 0 ELSE 1 END), updated_at DESC LIMIT ?`
      ).all(JSON.stringify([...pinnedSet]), projectScope || 'global', JSON.stringify([...mutedSet]), projectScope || 'global', limit).map(hydrateRow);
      pushAll(pinned, 'pinned by user', { skipDedup: true });
    }

    if (query.trim()) {
      const matched = this.searchMemories({
        query,
        scope: projectScope || 'global',
        includeGlobal: true,
        includeMuted: false,
        limit: Math.min(48, limit * 2)
      });
      pushAll(matched.memories);
    }

    // Backfill remaining slots with durable high-signal preferences/conventions (or project facts),
    // and in Deep Recall mode (includeEpisodes) also pull high-signal recent episodes & facts.
    if (picked.length < limit) {
      const recent = this.searchMemories({
        query: '',
        scope: projectScope || 'global',
        includeGlobal: true,
        includeMuted: false,
        limit: Math.min(60, limit * 3)
      }).memories;
      const durable = recent.filter(m =>
        ['preference', 'convention'].includes(m.kind)
        || (projectScope && m.scope === projectScope && (includeEpisodes || m.kind !== 'episode'))
        || (m.importance >= (includeEpisodes ? 0.55 : 0.78) && (includeEpisodes || m.kind !== 'episode'))
      );
      pushAll(durable, 'durable preference/convention');
      if (includeEpisodes && picked.length < limit) {
        pushAll(recent, 'deep recall memory');
      } else if (picked.length < limit && recent.length <= limit) {
        // Keep the small-library fallback for owner notes at normal importance.
        pushAll(recent.filter(m => m.kind !== 'episode' && m.importance >= normalizeImportance(null, m.kind)), 'recent fact');
      }
    }

    // Re-sort so pinned stay first, then project-scoped memories ahead of global memories.
    picked.sort((a, b) => {
      const aPin = pinnedSet.has(a.id) ? 0 : 1;
      const bPin = pinnedSet.has(b.id) ? 0 : 1;
      if (aPin !== bPin) return aPin - bPin;
      if (projectScope) {
        const ap = a.scope === projectScope ? 0 : 1;
        const bp = b.scope === projectScope ? 0 : 1;
        if (ap !== bp) return ap - bp;
      }
      return 0;
    });

    const bounded = [];
    let usedChars = 0;
    for (const mem of picked) {
      const header = `[${mem.scope === 'global' ? 'global' : 'project'}:${mem.kind || 'fact'}] ${mem.title}${mem.tags?.length ? ` (${mem.tags.join(', ')})` : ''}: `;
      const remaining = maxChars - usedChars;
      if (remaining < header.length + 24) break;
      const maxBody = remaining - header.length - 2;
      const content = mem.content.length > maxBody ? `${mem.content.slice(0, Math.max(0, maxBody - 1)).trimEnd()}…` : mem.content;
      usedChars += header.length + content.length + 2;
      bounded.push({
        id: mem.id,
        ...(mem.sourceTaskId ? { sourceTaskId: mem.sourceTaskId } : {}),
        scope: mem.scope,
        kind: mem.kind || 'fact',
        importance: mem.importance,
        title: mem.title,
        content,
        tags: mem.tags,
        ...(mem.matchReason ? { matchReason: mem.matchReason } : {}),
        updatedAt: mem.updatedAt
      });
    }
    if (trackAccess && bounded.length) this._recordAccess(bounded.map(m => m.id));
    return bounded;
  }

  getControlPolicy() {
    const defaults = {
      mutedIds: [],
      pinnedIds: [],
      autoCapture: { preference: true, convention: true, decision: true, fact: true, episode: true },
      neverRememberPatterns: [],
    };
    const stored = this.store.getLocalState?.('memory_control_policy', defaults) || defaults;
    return {
      mutedIds: Array.isArray(stored.mutedIds) ? [...new Set(stored.mutedIds.map(String))] : [],
      pinnedIds: Array.isArray(stored.pinnedIds) ? [...new Set(stored.pinnedIds.map(String))] : [],
      autoCapture: { ...defaults.autoCapture, ...(stored.autoCapture && typeof stored.autoCapture === 'object' ? stored.autoCapture : {}) },
      neverRememberPatterns: Array.isArray(stored.neverRememberPatterns)
        ? [...new Set(stored.neverRememberPatterns.map(s => String(s || '').trim()).filter(s => s && s.length <= 80))].slice(0, 40)
        : [],
    };
  }

  updateControlPolicy(patch = {}) {
    const cur = this.getControlPolicy();
    const next = {
      mutedIds: Array.isArray(patch.mutedIds) ? [...new Set(patch.mutedIds.map(String))] : cur.mutedIds,
      pinnedIds: Array.isArray(patch.pinnedIds) ? [...new Set(patch.pinnedIds.map(String))] : cur.pinnedIds,
      autoCapture: { ...cur.autoCapture },
      neverRememberPatterns: Array.isArray(patch.neverRememberPatterns)
        ? [...new Set(patch.neverRememberPatterns.map(s => String(s || '').trim()).filter(s => s && s.length <= 80))].slice(0, 40)
        : cur.neverRememberPatterns,
    };
    if (patch.autoCapture && typeof patch.autoCapture === 'object') {
      for (const k of MEMORY_KINDS) {
        if (typeof patch.autoCapture[k] === 'boolean') next.autoCapture[k] = patch.autoCapture[k];
      }
    }
    this.store.setLocalState?.('memory_control_policy', next);
    return next;
  }

  updateMemory(id, patch = {}) {
    const cleanId = String(id || '').trim();
    if (!cleanId) throw error('INVALID_MEMORY', 'Memory id is required.');
    const existingRow = this._stmt(`SELECT ${MEM_SELECT_COLS} FROM memories WHERE id = ? AND valid_until IS NULL`).get(cleanId);
    if (!existingRow) throw Object.assign(error('MEMORY_NOT_FOUND', 'Memory not found.'), { status: 404 });
    const existing = hydrateRow(existingRow);

    const secrets = [...environmentSecrets(), ...this.extraSecrets()];
    const nextTitle = patch.title !== undefined
      ? redactOutboundText(String(patch.title).trim(), secrets).text
      : existing.title;
    if (!nextTitle || nextTitle.length > 120 || /[\0\r\n]/.test(nextTitle)) {
      throw error('INVALID_MEMORY', 'Memory title must be 1–120 single-line characters.');
    }
    const nextContent = patch.content !== undefined
      ? redactOutboundText(String(patch.content).trim(), secrets).text
      : existing.content;
    if (!nextContent || nextContent.length > 4000 || nextContent.includes('\0')) {
      throw error('INVALID_MEMORY', 'Memory content must be 1–4000 characters without NUL bytes.');
    }
    const nextKind = patch.kind !== undefined ? normalizeMemoryKind(patch.kind) : existing.kind;
    const nextScope = patch.scope !== undefined ? normalizeMemoryScope(patch.scope) : existing.scope;
    const nextTags = patch.tags !== undefined
      ? normalizeTags(normalizeTags(patch.tags).map(t => redactOutboundText(t, secrets).text))
      : existing.tags;
    // Owner controls must remain usable for notes admitted by the owner. Only
    // new content crosses the admission boundary; pinning/muting is not content.
    if (nextTitle !== existing.title || nextContent !== existing.content || JSON.stringify(nextTags) !== JSON.stringify(existing.tags)) {
      const poisonVerdict = detectMemoryPoisoning(nextTitle, `${nextContent}\n${nextTags.join(' ')}`);
      if (poisonVerdict.blocked) {
        throw Object.assign(error('MEMORY_ADMISSION_BLOCKED', poisonVerdict.reason), { status: 400 });
      }
    }
    let nextImportance = patch.importance !== undefined
      ? normalizeImportance(patch.importance, nextKind)
      : existing.importance;

    // Handle pin / mute flags in control policy
    const policy = this.getControlPolicy();
    const mutedSet = new Set(policy.mutedIds);
    const pinnedSet = new Set(policy.pinnedIds);
    if (typeof patch.muted === 'boolean') {
      if (patch.muted) { mutedSet.add(cleanId); pinnedSet.delete(cleanId); }
      else mutedSet.delete(cleanId);
    }
    if (typeof patch.pinned === 'boolean') {
      if (patch.pinned) { pinnedSet.add(cleanId); mutedSet.delete(cleanId); nextImportance = 1.0; }
      else pinnedSet.delete(cleanId);
    }
    const now = new Date().toISOString();
    const tagsJson = JSON.stringify(nextTags);
    this._transactionWithMirror(() => {
      this.updateControlPolicy({ mutedIds: [...mutedSet], pinnedIds: [...pinnedSet] });
      this._stmt(
        'UPDATE memories SET title = ?, content = ?, tags = ?, kind = ?, scope = ?, importance = ?, updated_at = ? WHERE id = ?'
      ).run(nextTitle, nextContent, tagsJson, nextKind, nextScope, nextImportance, now, cleanId);
      if (this.hasFts) {
        this._stmt('DELETE FROM memories_fts WHERE id = ?').run(cleanId);
        this._stmt('INSERT INTO memories_fts(id, scope, title, content, tags) VALUES(?, ?, ?, ?, ?)').run(
          cleanId, nextScope, nextTitle, nextContent, nextTags.join(' ')
        );
      }
      if (existing.title !== nextTitle || existing.content !== nextContent || JSON.stringify(existing.tags) !== tagsJson) {
        this._stmt('DELETE FROM memory_embeddings WHERE memory_id=?').run(cleanId);
      }
      this._syncMemoryEdges(cleanId, { scope: nextScope, title: nextTitle, content: nextContent, tags: nextTags, now });
    });
    this.store.checkpointDeletedData();
    const updated = hydrateRow(this._stmt(`SELECT ${MEM_SELECT_COLS} FROM memories WHERE id = ?`).get(cleanId));
    return {
      memory: { ...updated, muted: mutedSet.has(cleanId), pinned: pinnedSet.has(cleanId) },
      policy: this.getControlPolicy(),
    };
  }

  bulkAction(ids = [], action = '') {
    const cleanIds = Array.isArray(ids) ? [...new Set(ids.map(s => String(s || '').trim()).filter(Boolean))].slice(0, 100) : [];
    if (!cleanIds.length) throw error('INVALID_MEMORY', 'Select at least one memory.');
    const policy = this.getControlPolicy();
    const mutedSet = new Set(policy.mutedIds);
    const pinnedSet = new Set(policy.pinnedIds);
    let affected = 0;

    if (action === 'delete') {
      affected = this._deleteMemories(cleanIds).length;
      return { action, affected, policy: this.getControlPolicy() };
    }
    if (action === 'mute') {
      for (const id of cleanIds) { mutedSet.add(id); pinnedSet.delete(id); affected++; }
    } else if (action === 'unmute') {
      for (const id of cleanIds) { if (mutedSet.delete(id)) affected++; }
    } else if (action === 'pin') {
      for (const id of cleanIds) { pinnedSet.add(id); mutedSet.delete(id); affected++; }
    } else if (action === 'unpin') {
      for (const id of cleanIds) { if (pinnedSet.delete(id)) affected++; }
    } else {
      throw error('INVALID_MEMORY', 'Bulk action must be mute, unmute, pin, unpin, or delete.');
    }
    const nextPolicy = this.updateControlPolicy({ mutedIds: [...mutedSet], pinnedIds: [...pinnedSet] });
    return { action, affected, policy: nextPolicy };
  }

  getOverview({ query = '', scope = null, kind = null, status = 'all', limit = 100, offset = 0 } = {}) {
    const policy = this.getControlPolicy();
    const mutedSet = new Set(policy.mutedIds);
    const pinnedSet = new Set(policy.pinnedIds);
    const cap = Number.isFinite(Number(limit)) ? Math.max(1, Math.min(100, Math.trunc(Number(limit)) || 100)) : 100;
    const start = Number.isSafeInteger(Number(offset)) ? Math.max(0, Number(offset)) : 0;
    const ql = String(query || '').trim().toLowerCase();
    const memories = [];
    const injectable = [];
    const byKind = { preference: 0, convention: 0, decision: 0, fact: 0, episode: 0 };
    const scopeCounts = new Map();
    let total = 0, mutedCount = 0, pinnedCount = 0, matchingCount = 0;
    // Visit the whole library, retaining only one bounded UI page and eight
    // preview notes. Filtering after a fixed candidate cap hid older notes from
    // their owner even though automatic recall could still retrieve them.
    const rows = this._stmt(`SELECT ${MEM_SELECT_COLS} FROM memories WHERE valid_until IS NULL
      ORDER BY (CASE WHEN id IN (SELECT value FROM json_each(?)) THEN 0 ELSE 1 END), updated_at DESC, id ASC`
    ).iterate(JSON.stringify(policy.pinnedIds));
    for (const row of rows) {
      const m = { ...hydrateRow(row), muted: mutedSet.has(row.id), pinned: pinnedSet.has(row.id) };
      total++;
      if (Object.hasOwn(byKind, m.kind)) byKind[m.kind]++;
      scopeCounts.set(m.scope, (scopeCounts.get(m.scope) || 0) + 1);
      if (m.muted) mutedCount++;
      if (m.pinned) pinnedCount++;

      // Library-format example, not a task-specific dispatch preview.
      if (!m.muted && (!scope || scope === 'all' || m.scope === scope || m.scope === 'global')) {
        injectable.push(m);
        injectable.sort((a, b) => (Number(b.pinned) - Number(a.pinned)) || (b.importance - a.importance));
        if (injectable.length > 8) injectable.pop();
      }
      if (scope && scope !== 'all' && m.scope !== scope) continue;
      if (kind && kind !== 'all' && m.kind !== kind) continue;
      if (status === 'pinned' && !m.pinned) continue;
      if (status === 'muted' && !m.muted) continue;
      if (status === 'active' && m.muted) continue;
      if (ql && !m.title.toLowerCase().includes(ql) && !m.content.toLowerCase().includes(ql)
        && !(m.tags || []).some(t => t.toLowerCase().includes(ql))) continue;
      if (matchingCount >= start && memories.length < cap) memories.push(m);
      matchingCount++;
    }

    const scopes = [...scopeCounts.entries()]
      .sort((a, b) => (a[0] === 'global' ? -1 : b[0] === 'global' ? 1 : b[1] - a[1]))
      .map(([sc, count]) => ({
        scope: sc,
        label: sc === 'global' ? 'Global (About You)' : sc.slice('project:'.length).split(/[\\/]/).filter(Boolean).at(-1) || sc,
        count,
      }));

    const promptLines = injectable.map(m =>
      `- [${m.kind}${m.pinned ? ' · pinned' : ''}] ${m.title}: ${m.content.slice(0, 240)}`
    );
    const promptBlock = promptLines.length
      ? `## Remembered Context (${promptLines.length} active memories)\n${promptLines.join('\n')}`
      : '(No active memories in this preview.)';
    const estimatedTokens = Math.ceil(promptBlock.length / 4);

    return {
      memories,
      matchingCount,
      offset: start,
      limit: cap,
      nextOffset: start + memories.length < matchingCount ? start + memories.length : null,
      stats: {
        total,
        activeCount: total - mutedCount,
        mutedCount,
        pinnedCount,
        byKind,
        estimatedTokens,
      },
      scopes,
      promptPreview: promptBlock,
      policy,
      memoryFile: this.memoryFile,
    };
  }

  exportMemories({ format = 'json' } = {}) {
    // An explicit owner export is complete; UI/agent result limits do not apply.
    const all = this._stmt(`SELECT ${MEM_SELECT_COLS} FROM memories WHERE valid_until IS NULL
      ORDER BY (CASE WHEN scope = 'global' THEN 0 ELSE 1 END), scope ASC, updated_at DESC, id ASC`
    ).all().map(hydrateRow);
    const policy = this.getControlPolicy();
    if (format === 'md' || format === 'markdown') {
      return {
        format: 'md',
        filename: 'godmode-memories.md',
        contentType: 'text/markdown; charset=utf-8',
        body: formatMemoryMarkdown(all),
      };
    }
    return {
      format: 'json',
      filename: 'godmode-memories.json',
      contentType: 'application/json; charset=utf-8',
      body: JSON.stringify({ exportedAt: new Date().toISOString(), count: all.length, policy, memories: all }, null, 2),
    };
  }

  syncMarkdown() {
    const { memories } = this.listMemories({ limit: 200, includeInvalidated: false });
    let supersededCount = 0;
    try {
      supersededCount = Number(this._stmt('SELECT COUNT(*) AS n FROM memories WHERE valid_until IS NOT NULL').get()?.n || 0);
    } catch {}
    const markdown = formatMemoryMarkdown(memories, { supersededCount });
    const tmpPath = path.join(this.dataDir, `.memory.md.tmp.${randomUUID()}`);
    let handle;
    try {
      handle = openSync(tmpPath, 'wx', 0o600);
      writeFileSync(handle, markdown, 'utf8');
      fsyncSync(handle);
      closeSync(handle);
      handle = undefined;
      renameSync(tmpPath, this.memoryFile);
      try { chmodSync(this.memoryFile, 0o600); } catch {}
    } catch (cause) {
      if (handle !== undefined) try { closeSync(handle); } catch {}
      try { unlinkSync(tmpPath); } catch {}
      throw cause;
    }
  }
}
