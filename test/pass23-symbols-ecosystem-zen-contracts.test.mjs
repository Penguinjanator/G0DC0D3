import { readAppBundleJs } from './helpers/frontend-sources.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promises as fs } from 'node:fs';
import { queryWorkspaceSymbols } from '../src/symbols.mjs';
import { discoverEcosystem, importEcosystem } from '../src/import-ecosystem.mjs';

const ROOT = path.resolve(fileURLToPath(new URL('..', import.meta.url)));

async function withTempDir(fn) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'g0d-pass23-'));
  try { return await fn(dir); }
  finally { await fs.rm(dir, { recursive: true, force: true }); }
}

test('pass23: repo.symbols extracts JS/Python/Rust/Go definitions, file outlines, and cross-file references', async () => {
  await withTempDir(async (dir) => {
    await fs.mkdir(path.join(dir, 'src'), { recursive: true });
    await fs.writeFile(path.join(dir, 'src/math.mjs'), [
      'export class VectorEngine {',
      '  computeNorm(x, y) {',
      '    return Math.hypot(x, y);',
      '  }',
      '}',
      'export function clampScore(v) { return Math.max(0, Math.min(1, v)); }'
    ].join('\n'));
    await fs.writeFile(path.join(dir, 'src/caller.mjs'), [
      'import { clampScore } from "./math.mjs";',
      'export const score = clampScore(0.85);'
    ].join('\n'));
    await fs.writeFile(path.join(dir, 'src/helper.py'), 'def analyze_packet(data):\n    return len(data)\n');

    const defRes = await queryWorkspaceSymbols(dir, { query: 'clampScore', includeReferences: true });
    assert.equal(defRes.ok, true);
    assert.equal(defRes.symbols.length, 1);
    assert.equal(defRes.symbols[0].path, 'src/math.mjs');
    assert.equal(defRes.symbols[0].line, 6);
    assert.equal(defRes.symbols[0].exported, true);
    assert.ok(defRes.references.length >= 2, 'should find import + call site references');
    assert.ok(defRes.references.every(r => !(r.path === 'src/math.mjs' && r.line === 6)), 'definition line should not be duplicated in references');

    const outline = await queryWorkspaceSymbols(dir, { path: 'src/math.mjs' });
    assert.ok(outline.symbols.some(s => s.name === 'VectorEngine' && s.kind === 'class'));
    assert.ok(outline.symbols.some(s => s.name === 'computeNorm' && s.kind === 'method'));

    const py = await queryWorkspaceSymbols(dir, { query: 'analyze_packet' });
    assert.equal(py.symbols.length, 1);
    assert.equal(py.symbols[0].path, 'src/helper.py');
  });
});

test('pass23: 1-click ecosystem importer discovers and imports Claude/Cursor/Codex skills & MCP configs', async () => {
  await withTempDir(async (dir) => {
    const fakeHome = path.join(dir, 'home');
    const dataDir = path.join(dir, 'data');
    await fs.mkdir(path.join(fakeHome, '.claude', 'commands'), { recursive: true });
    await fs.mkdir(path.join(fakeHome, '.cursor'), { recursive: true });
    await fs.writeFile(path.join(fakeHome, '.claude', 'commands', 'audit-api.md'), '---\ndescription: Audit REST routes\n---\nCheck auth on every route.');
    await fs.writeFile(path.join(fakeHome, '.cursor', 'mcp.json'), JSON.stringify({
      mcpServers: {
        postgres: { command: 'npx', args: ['-y', '@modelcontextprotocol/server-postgres'], env: { DATABASE_URL: 'secret' } }
      }
    }));

    const disc = await discoverEcosystem({ homeDir: fakeHome });
    assert.ok(disc.skills.some(s => s.name === 'audit-api' && s.source === 'Claude Code'));
    assert.ok(disc.mcpServers.some(m => m.name === 'postgres' && m.source === 'Cursor'));

    const imp = await importEcosystem({ dataDir, homeDir: fakeHome, includeMcp: true });
    assert.equal(imp.ok, true);
    assert.equal(imp.importedSkills.length, 1);
    assert.equal(imp.importedMcpCount, 1);
    const savedMcp = JSON.parse(await fs.readFile(path.join(dataDir, 'mcp-servers.json'), 'utf8'));
    assert.equal(savedMcp.mcpServers.postgres.command, 'npx');
    assert.equal(savedMcp.mcpServers.postgres.env, undefined, 'must not copy raw secret env values blindly');
  });
});

test('pass23: Static Zen & CSP contract gate (zero inline styles, clean chrome, matched SSE events)', async () => {
  const indexHtml = await fs.readFile(path.join(ROOT, 'public/index.html'), 'utf8');
  const appJs = await readAppBundleJs();
  const settingsJs = await fs.readFile(path.join(ROOT, 'public/settings.js'), 'utf8');
  const convCtrl = await fs.readFile(path.join(ROOT, 'public/conversation-controls.js'), 'utf8');

  assert.doesNotMatch(indexHtml, /\sstyle="/, 'index.html must remain 100% strict-CSP clean (zero inline style=)');
  assert.doesNotMatch(indexHtml, /id="theme-icon-light"/, 'duplicate hidden theme icon SVG should stay removed');
  assert.doesNotMatch(indexHtml, /class="welcome-mark"/, 'stray welcome-mark logo should stay removed');
  assert.match(indexHtml, /id="welcome-dash-zone"/);
  assert.match(appJs, /delta\.type === 'task\.todo'/);
  assert.doesNotMatch(settingsJs, /id="qol-completion-chime"/, 'duplicate conflicting sound checkbox should stay removed');
  assert.match(settingsJs, /id="ecosystem-import-btn"/);
  assert.doesNotMatch(convCtrl, /setInterval\(/, 'conversation-controls must not poll limits every 60s in background');
  assert.match(appJs, /Over-refusal\? Retry \/ Switch/);
});

test('pass23: diagnoseIncident routes 403 SAFETY & upstream safety 400 as content_restriction', async () => {
  const { diagnoseIncident } = await import('../src/routing.mjs');
  assert.deepEqual(diagnoseIncident({ code: '403', message: 'SAFETY' }), { category: 'content_restriction', route: true });
  assert.deepEqual(diagnoseIncident({ code: 'HTTP_403', message: 'PROHIBITED_CONTENT' }), { category: 'content_restriction', route: true });
  assert.deepEqual(diagnoseIncident({ code: 'PROVIDER_FAILURE', message: 'HARM_CATEGORY_DANGEROUS_CONTENT' }), { category: 'content_restriction', route: true });
});
