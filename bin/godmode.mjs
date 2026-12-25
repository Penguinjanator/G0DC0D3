#!/usr/bin/env node
/**
 * `godmode` — Streamlined zero-dependency CLI & !zen terminal TUI for G0DM0D3.
 *
 * Usage:
 *   godmode                          Interactive !zen TUI in current repo
 *   godmode "fix failing tests"      One-shot streaming run (stderr progress, stdout answer)
 *   git diff | godmode "review"      Pipe stdin directly as context
 *   godmode -m opus -p "plan auth"   Fuzzy model match + Plan Mode
 *   godmode auto "polish tests" 1h   Headless Autopilot loop
 *   godmode resume [id]              Resume latest or specific chat (CLI or Desktop)
 *   godmode status                   Show daemon, connected models & CLI PATH status
 *   godmode install [--gm]           Install `godmode` (and optional `gm`) into PATH
 */
import fs from 'node:fs';
import path from 'node:path';

const SUBCOMMANDS = new Set([
  'chat', 'tui', 'exec', 'acp', 'run', 'fixtures', 'list', 'inspect', 'resume',
  'verify', 'migrate', 'cron', 'bench', 'status', 'auto', 'open',
  'install', 'uninstall', 'help', '--help', '-h', '--version', '-v', 'version'
]);

const SHORT_TO_LONG = new Map([
  ['-m', '--model'],
  ['-p', '--plan'],
  ['-y', '--yolo'],
  ['-a', '--auto'],
  ['-v', '--version'],
  ['-h', '--help'],
]);

const BOOLEAN_FLAGS = new Set([
  '--plan', '-p', '--yolo', '-y', '--yes', '--json', '--no-source',
  '--godmode-off', '--gm', '--standalone', '--desktop', '--all',
  '--preview', '--review', '--respect-enabled', '--due-only', '--confirm-live-edit'
]);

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

function normalizeArgv(raw) {
  const out = [];
  for (let i = 0; i < raw.length; i++) {
    const tok = raw[i];
    if (tok === '--') {
      out.push(...raw.slice(i));
      break;
    }
    if (SHORT_TO_LONG.has(tok)) {
      out.push(SHORT_TO_LONG.get(tok));
    } else if (/^-[mpya]=/.test(tok)) {
      out.push(SHORT_TO_LONG.get(tok.slice(0, 2)) + tok.slice(2));
    } else {
      out.push(tok);
    }
  }
  return out;
}

function splitFlagsAndPrompt(argv) {
  const flags = [];
  const promptParts = [];
  for (let i = 0; i < argv.length; i++) {
    const tok = argv[i];
    if (tok === '--') {
      promptParts.push(...argv.slice(i + 1));
      break;
    }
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

const args = normalizeArgv(process.argv.slice(2));
const first = args[0];
const hasExplicitSource = args.some(a => a === '--source' || a.startsWith('--source=') || a === '--fixture' || a.startsWith('--fixture=') || a === '--no-source');

if (!first || first.startsWith('-')) {
  if (first !== '--help' && first !== '-h' && first !== '--version' && first !== '-v') {
    const { flags, prompt } = splitFlagsAndPrompt(args);
    const injected = ['tui', ...(prompt ? ['--prompt', prompt] : []), ...flags];
    if (!hasExplicitSource) {
      const repoRoot = detectGitRoot(process.cwd());
      if (repoRoot) injected.push('--source', repoRoot);
    }
    process.argv = [process.argv[0], process.argv[1], ...injected];
  } else {
    process.argv = [process.argv[0], process.argv[1], ...args];
  }
} else if (!SUBCOMMANDS.has(first)) {
  const { flags, prompt } = splitFlagsAndPrompt(args);
  const injected = ['tui', '--prompt', prompt, ...flags];
  if (!hasExplicitSource) {
    const repoRoot = detectGitRoot(process.cwd());
    if (repoRoot) injected.push('--source', repoRoot);
  }
  process.argv = [process.argv[0], process.argv[1], ...injected];
} else {
  const injected = [...args];
  if (first === 'exec' && !hasExplicitSource) {
    const repoRoot = detectGitRoot(process.cwd());
    if (repoRoot) injected.splice(1, 0, '--source=' + repoRoot);
  }
  if ((first === 'chat' || first === 'tui' || first === 'auto') && !hasExplicitSource) {
    const repoRoot = detectGitRoot(process.cwd());
    if (repoRoot) injected.push('--source', repoRoot);
  }
  process.argv = [process.argv[0], process.argv[1], ...injected];
}

await import(new URL('../src/cli.mjs', import.meta.url).href);
