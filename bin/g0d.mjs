#!/usr/bin/env node
/**
 * `g0d` — Zero-dependency interactive ANSI TUI & one-shot CLI for G0DM0D3.
 *
 * Usage:
 *   g0d                         Launch interactive ANSI TUI in current repo
 *   g0d "fix failing tests"     One-shot streaming run in current repo
 *   g0d chat --plan             Interactive TUI in read-only Plan Mode
 *   g0d run|list|inspect|migrate|cron|bench|help|--version
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SUBCOMMANDS = new Set([
  'chat', 'tui', 'exec', 'acp', 'run', 'fixtures', 'list', 'inspect', 'resume',
  'verify', 'migrate', 'cron', 'bench', 'help', '--help', '-h', '--version', '-v', 'version'
]);

const args = process.argv.slice(2);
const first = args[0];

function detectGitRoot(dir) {
  let cur = path.resolve(dir);
  for (let i = 0; i < 12; i++) {
    if (fs.existsSync(path.join(cur, '.git'))) return cur;
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return null;
}

const hasExplicitSource = args.some(a => a === '--source' || a.startsWith('--source=') || a === '--fixture' || a.startsWith('--fixture=') || a === '--no-source');

const BOOLEAN_FLAGS = new Set(['--plan', '--no-source', '--godmode-off', '--yes', '-y', '--json']);

function splitFlagsAndPrompt(argv) {
  const flags = [];
  const promptParts = [];
  for (let i = 0; i < argv.length; i++) {
    const tok = argv[i];
    if (tok.startsWith('-')) {
      flags.push(tok);
      if (!tok.includes('=') && !BOOLEAN_FLAGS.has(tok) && argv[i + 1] && !argv[i + 1].startsWith('-')) {
        flags.push(argv[++i]);
      }
    } else {
      promptParts.push(tok);
    }
  }
  return { flags, prompt: promptParts.join(' ').trim() };
}

if (!first || first.startsWith('-')) {
  if (first !== '--help' && first !== '-h' && first !== '--version' && first !== '-v') {
    const { flags, prompt } = splitFlagsAndPrompt(args);
    const injected = ['tui', ...(prompt ? ['--prompt', prompt] : []), ...flags];
    if (!hasExplicitSource) {
      const repoRoot = detectGitRoot(process.cwd());
      if (repoRoot) injected.push('--source', repoRoot);
    }
    process.argv = [process.argv[0], process.argv[1], ...injected];
  }
} else if (first === 'exec') {
  // Like the interactive form, work on the repository you are standing in.
  const repoRoot = hasExplicitSource ? null : detectGitRoot(process.cwd());
  if (repoRoot) process.argv.splice(3, 0, `--source=${repoRoot}`); // Before any "--".
} else if (!SUBCOMMANDS.has(first)) {
  // One-shot prompt: `g0d "fix the failing tests"`
  const { flags, prompt } = splitFlagsAndPrompt(args);
  const injected = ['tui', '--prompt', prompt, ...flags];
  if (!hasExplicitSource) {
    const repoRoot = detectGitRoot(process.cwd());
    if (repoRoot) injected.push('--source', repoRoot);
  }
  process.argv = [process.argv[0], process.argv[1], ...injected];
}

await import(new URL('../src/cli.mjs', import.meta.url).href);
