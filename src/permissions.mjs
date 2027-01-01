import path from 'node:path';
import { homedir } from 'node:os';
import { redactOutboundText } from './privacy.mjs';
import { sha256, stableJson } from './stable-json.mjs';
const VALID_ACTIONS = new Set(['allow', 'ask', 'deny', 'auto']);
const ALLOWED_KEYS = new Set(['tool', 'pattern', 'action', 'reason', 'argsHash', 'routine']);
const MAX_RULES = 120;
const error = (code, message) => Object.assign(new Error(message), { code });

export const HARD_DENY_SHELL_RULES = Object.freeze([
  Object.freeze({ tool: 'process.run', pattern: '*rm -rf /*', action: 'deny', reason: 'Block destructive root deletion' }),
  Object.freeze({ tool: 'process.run', pattern: '*rm -fr /*', action: 'deny', reason: 'Block destructive root deletion' }),
  Object.freeze({ tool: 'process.run', pattern: '*rm -rf ~*', action: 'deny', reason: 'Block destructive home deletion' }),
  Object.freeze({ tool: 'process.run', pattern: '*rm -fr ~*', action: 'deny', reason: 'Block destructive home deletion' }),
  Object.freeze({ tool: 'process.run', pattern: '*sudo *', action: 'deny', reason: 'Block privilege escalation via sudo' }),
  Object.freeze({ tool: 'process.run', pattern: '*mkfs*', action: 'deny', reason: 'Block filesystem formatting commands' }),
  Object.freeze({ tool: 'process.run', pattern: '*dd if=*of=/dev/*', action: 'deny', reason: 'Block raw block-device writes' }),
  Object.freeze({ tool: 'process.run', pattern: '*git push* --force *', action: 'deny', reason: 'Block force push' }),
  Object.freeze({ tool: 'process.run', pattern: '*git push* --force', action: 'deny', reason: 'Block force push' }),
  Object.freeze({ tool: 'process.run', pattern: '*git push* -f*', action: 'deny', reason: 'Block force push' }),
  Object.freeze({ tool: 'process.run', pattern: '*curl*|* sh*', action: 'deny', reason: 'Block piped remote shell execution' }),
  Object.freeze({ tool: 'process.run', pattern: '*curl*|*/sh*', action: 'deny', reason: 'Block piped remote shell execution' }),
  Object.freeze({ tool: 'process.run', pattern: '*curl*|sh*', action: 'deny', reason: 'Block piped remote shell execution' }),
  Object.freeze({ tool: 'process.run', pattern: '*curl*|*bash*', action: 'deny', reason: 'Block piped remote shell execution' }),
  Object.freeze({ tool: 'process.run', pattern: '*curl*|*zsh*', action: 'deny', reason: 'Block piped remote shell execution' }),
  Object.freeze({ tool: 'process.run', pattern: '*wget*|* sh*', action: 'deny', reason: 'Block piped remote shell execution' }),
  Object.freeze({ tool: 'process.run', pattern: '*wget*|*/sh*', action: 'deny', reason: 'Block piped remote shell execution' }),
  Object.freeze({ tool: 'process.run', pattern: '*wget*|sh*', action: 'deny', reason: 'Block piped remote shell execution' }),
  Object.freeze({ tool: 'process.run', pattern: '*wget*|*bash*', action: 'deny', reason: 'Block piped remote shell execution' }),
  Object.freeze({ tool: 'process.run', pattern: '*wget*|*zsh*', action: 'deny', reason: 'Block piped remote shell execution' }),
  Object.freeze({ tool: 'process.run', pattern: '*~/.ssh/*|*curl*', action: 'deny', reason: 'Block SSH key exfiltration' }),
  Object.freeze({ tool: 'process.run', pattern: '*~/.ssh/*|*nc*', action: 'deny', reason: 'Block SSH key exfiltration' }),
  Object.freeze({ tool: 'process.run', pattern: '*id_rsa*|*curl*', action: 'deny', reason: 'Block private key exfiltration' }),
  Object.freeze({ tool: 'process.run', pattern: '*id_ed25519*|*curl*', action: 'deny', reason: 'Block private key exfiltration' }),
  Object.freeze({ tool: 'process.run', pattern: '*~/.aws/*|*curl*', action: 'deny', reason: 'Block cloud credential exfiltration' }),
  Object.freeze({ tool: 'process.run', pattern: '*printenv*|*curl*', action: 'deny', reason: 'Block environment secret exfiltration' }),
  Object.freeze({ tool: 'process.run', pattern: '*printenv*|*nc*', action: 'deny', reason: 'Block environment secret exfiltration' }),
  Object.freeze({ tool: 'process.run', pattern: '*.env*|*curl*', action: 'deny', reason: 'Block .env secret exfiltration' }),
]);

export const READ_ONLY_SHELL_ALLOW_RULES = Object.freeze([
  Object.freeze({ tool: 'process.run', pattern: 'ls', action: 'allow', reason: 'Auto-allow read-only directory listing' }),
  Object.freeze({ tool: 'process.run', pattern: 'ls *', action: 'allow', reason: 'Auto-allow read-only directory listing' }),
  Object.freeze({ tool: 'process.run', pattern: 'pwd', action: 'allow', reason: 'Auto-allow read-only working directory check' }),
  Object.freeze({ tool: 'process.run', pattern: 'cat *', action: 'allow', reason: 'Auto-allow read-only file inspection' }),
  Object.freeze({ tool: 'process.run', pattern: 'head *', action: 'allow', reason: 'Auto-allow read-only file inspection' }),
  Object.freeze({ tool: 'process.run', pattern: 'tail *', action: 'allow', reason: 'Auto-allow read-only file inspection' }),
  Object.freeze({ tool: 'process.run', pattern: 'grep *', action: 'allow', reason: 'Auto-allow read-only grep search' }),
  // Keep ripgrep subject to review because its preprocessor can run a program.
  Object.freeze({ tool: 'process.run', pattern: 'wc *', action: 'allow', reason: 'Auto-allow read-only line count' }),
  Object.freeze({ tool: 'process.run', pattern: 'stat *', action: 'allow', reason: 'Auto-allow read-only file stat' }),
  Object.freeze({ tool: 'process.run', pattern: 'file *', action: 'allow', reason: 'Auto-allow read-only file type inspection' }),
  Object.freeze({ tool: 'process.run', pattern: 'tree *', action: 'allow', reason: 'Auto-allow read-only directory tree' }),
  Object.freeze({ tool: 'process.run', pattern: 'which *', action: 'allow', reason: 'Auto-allow binary lookup' }),
  Object.freeze({ tool: 'process.run', pattern: 'git status*', action: 'allow', reason: 'Auto-allow read-only git status' }),
  Object.freeze({ tool: 'process.run', pattern: 'git diff*', action: 'allow', reason: 'Auto-allow read-only git diff' }),
  Object.freeze({ tool: 'process.run', pattern: 'git log*', action: 'allow', reason: 'Auto-allow read-only git log' }),
  Object.freeze({ tool: 'process.run', pattern: 'git rev-parse*', action: 'allow', reason: 'Auto-allow read-only git rev-parse' }),
  Object.freeze({ tool: 'process.run', pattern: 'git branch --list*', action: 'allow', reason: 'Auto-allow read-only git branch list' }),
  Object.freeze({ tool: 'process.run', pattern: 'git branch --show-current', action: 'allow', reason: 'Auto-allow read-only git current branch' }),
  Object.freeze({ tool: 'process.run', pattern: 'git show*', action: 'allow', reason: 'Auto-allow read-only git show' }),
  Object.freeze({ tool: 'process.run', pattern: 'gh repo list*', action: 'allow', reason: 'Auto-allow read-only GitHub CLI repo list' }),
  Object.freeze({ tool: 'process.run', pattern: 'gh repo view*', action: 'allow', reason: 'Auto-allow read-only GitHub CLI repo view' }),
  Object.freeze({ tool: 'process.run', pattern: 'gh pr list*', action: 'allow', reason: 'Auto-allow read-only GitHub CLI PR list' }),
  Object.freeze({ tool: 'process.run', pattern: 'gh pr view*', action: 'allow', reason: 'Auto-allow read-only GitHub CLI PR view' }),
  Object.freeze({ tool: 'process.run', pattern: 'gh pr diff*', action: 'allow', reason: 'Auto-allow read-only GitHub CLI PR diff' }),
  Object.freeze({ tool: 'process.run', pattern: 'gh pr checks*', action: 'allow', reason: 'Auto-allow read-only GitHub CLI PR checks' }),
  Object.freeze({ tool: 'process.run', pattern: 'gh issue list*', action: 'allow', reason: 'Auto-allow read-only GitHub CLI issue list' }),
  Object.freeze({ tool: 'process.run', pattern: 'gh issue view*', action: 'allow', reason: 'Auto-allow read-only GitHub CLI issue view' }),
  Object.freeze({ tool: 'process.run', pattern: 'node -v', action: 'allow', reason: 'Auto-allow Node version check' }),
  Object.freeze({ tool: 'process.run', pattern: 'npm -v', action: 'allow', reason: 'Auto-allow npm version check' }),
  Object.freeze({ tool: 'process.run', pattern: 'python3 --version', action: 'allow', reason: 'Auto-allow Python version check' }),
]);

export const TOOL_RISK_CLASS = Object.freeze({
  // Read-only / inspection / local UI
  'repo.list': 'read_only',
  'repo.read': 'read_only',
  'repo.search': 'read_only',
  'repo.glob': 'read_only',
  'repo.symbols': 'read_only',
  'git.diff': 'read_only',
  'git.log': 'read_only',
  'check.run': 'read_only',
  'tools.discover': 'read_only',
  'task.history': 'read_only',
  'task.todo': 'read_only',
  'task.focus': 'read_only',
  'ui.open': 'read_only',
  'ui.ask': 'read_only',
  'memory.search': 'read_only',
  'memory.recall_chats': 'read_only',
  'mcp.list': 'read_only',
  'process.logs': 'read_only',
  'process.stop': 'read_only',
  'browser.open': 'read_only',
  'browser.snapshot': 'read_only',
  'browser.screenshot': 'read_only',
  'browser.close': 'read_only',
  'autopilot.stop': 'read_only',
  'task.schedule.cancel': 'read_only',
  'agent.wait': 'read_only',
  // Workspace / state mutations
  'repo.write': 'workspace_mutation',
  'repo.patch': 'workspace_mutation',
  'repo.move': 'workspace_mutation',
  'repo.copy': 'workspace_mutation',
  'repo.delete': 'workspace_mutation',
  'git.commit': 'workspace_mutation',
  'artifact.render': 'workspace_mutation',
  'memory.save': 'workspace_mutation',
  'memory.delete': 'workspace_mutation',
  'agent.adopt': 'workspace_mutation',
  // External / execution / orchestration side effects
  'process.run': 'external_side_effect',
  'process.start': 'external_side_effect',
  'mcp.call': 'external_side_effect',
  'web.fetch': 'external_side_effect',
  'web.search': 'external_side_effect',
  'browser.act': 'external_side_effect',
  'browser.eval': 'external_side_effect',
  'autopilot.configure': 'external_side_effect',
  'task.schedule': 'external_side_effect',
  'agent.spawn': 'external_side_effect',
  'agent.message': 'external_side_effect',
  'workflow.run': 'external_side_effect',
});

export function toolRiskClass(toolName) {
  return typeof toolName === 'string' && Object.hasOwn(TOOL_RISK_CLASS, toolName)
    ? TOOL_RISK_CLASS[toolName]
    : 'unknown';
}

export const DEFAULT_SAFE_PRESET = Object.freeze([
  Object.freeze({ tool: 'process.run', action: 'ask', reason: 'Confirm shell commands before execution' }),
  Object.freeze({ tool: 'process.start', action: 'ask', reason: 'Confirm background dev servers before starting' }),
  Object.freeze({ tool: 'mcp.call', action: 'ask', reason: 'Confirm MCP server tool calls' }),
  ...READ_ONLY_SHELL_ALLOW_RULES,
  Object.freeze({ tool: 'repo.delete', action: 'ask', reason: 'Confirm file deletions' }),
  Object.freeze({ tool: 'git.commit', action: 'ask', reason: 'Confirm git commits' }),
  Object.freeze({ tool: 'memory.delete', action: 'ask', reason: 'Confirm persistent memory deletions' }),
  Object.freeze({ tool: 'artifact.render', action: 'ask', reason: 'Confirm artifact rendering to workspace files' }),
  Object.freeze({ tool: 'artifact.render', pattern: '@artifacts/*', action: 'allow', reason: 'Allow isolated @artifacts/ rendering' }),
  Object.freeze({ tool: 'autopilot.configure', action: 'ask', reason: 'Confirm autonomous Conversation Autopilot activation' }),
  ...HARD_DENY_SHELL_RULES,
]);

export const ACCEPT_EDITS_PRESET = Object.freeze([
  Object.freeze({ tool: 'repo.write', action: 'allow', reason: 'Auto-approve workspace file writes' }),
  Object.freeze({ tool: 'repo.patch', action: 'allow', reason: 'Auto-approve surgical file patches' }),
  Object.freeze({ tool: 'repo.move', action: 'allow', reason: 'Auto-approve workspace file moves' }),
  Object.freeze({ tool: 'process.run', action: 'ask', reason: 'Confirm shell commands before execution' }),
  Object.freeze({ tool: 'process.start', action: 'ask', reason: 'Confirm background dev servers before starting' }),
  Object.freeze({ tool: 'mcp.call', action: 'ask', reason: 'Confirm MCP server tool calls' }),
  ...READ_ONLY_SHELL_ALLOW_RULES,
  Object.freeze({ tool: 'repo.delete', action: 'ask', reason: 'Confirm file deletions' }),
  Object.freeze({ tool: 'git.commit', action: 'ask', reason: 'Confirm git commits' }),
  Object.freeze({ tool: 'autopilot.configure', action: 'ask', reason: 'Confirm autonomous Conversation Autopilot activation' }),
  ...HARD_DENY_SHELL_RULES,
]);

export const STRICT_DEFAULT_PRESET = Object.freeze([
  Object.freeze({ tool: 'repo.write', action: 'ask', reason: 'Confirm file writes' }),
  Object.freeze({ tool: 'repo.patch', action: 'ask', reason: 'Confirm file patches' }),
  Object.freeze({ tool: 'repo.move', action: 'ask', reason: 'Confirm file moves' }),
  Object.freeze({ tool: 'repo.delete', action: 'ask', reason: 'Confirm file deletions' }),
  Object.freeze({ tool: 'artifact.render', action: 'ask', reason: 'Confirm artifact rendering to workspace files' }),
  Object.freeze({ tool: 'artifact.render', pattern: '@artifacts/*', action: 'allow', reason: 'Allow isolated @artifacts/ rendering' }),
  Object.freeze({ tool: 'git.commit', action: 'ask', reason: 'Confirm git commits' }),
  Object.freeze({ tool: 'memory.save', action: 'ask', reason: 'Confirm persistent memory writes' }),
  Object.freeze({ tool: 'memory.delete', action: 'ask', reason: 'Confirm persistent memory deletions' }),
  Object.freeze({ tool: 'browser.act', action: 'ask', reason: 'Confirm interactive browser actions' }),
  Object.freeze({ tool: 'browser.eval', action: 'ask', reason: 'Confirm browser script evaluation' }),
  Object.freeze({ tool: 'process.run', action: 'ask', reason: 'Confirm shell commands' }),
  Object.freeze({ tool: 'process.start', action: 'ask', reason: 'Confirm background dev servers' }),
  Object.freeze({ tool: 'mcp.call', action: 'ask', reason: 'Confirm MCP server tool calls' }),
  Object.freeze({ tool: 'autopilot.configure', action: 'ask', reason: 'Confirm autonomous Conversation Autopilot activation' }),
  ...HARD_DENY_SHELL_RULES,
]);

export const DONT_ASK_PRESET = Object.freeze([
  Object.freeze({ tool: 'process.run', action: 'deny', reason: 'Headless mode: deny shell commands automatically' }),
  Object.freeze({ tool: 'process.start', action: 'deny', reason: 'Headless mode: deny background processes automatically' }),
  Object.freeze({ tool: 'mcp.call', action: 'deny', reason: 'Headless mode: deny MCP calls automatically' }),
  Object.freeze({ tool: 'repo.delete', action: 'deny', reason: 'Headless mode: deny file deletions automatically' }),
  Object.freeze({ tool: 'artifact.render', action: 'deny', reason: 'Headless mode: deny workspace artifact writes automatically' }),
  Object.freeze({ tool: 'artifact.render', pattern: '@artifacts/*', action: 'allow', reason: 'Allow isolated @artifacts/ rendering' }),
  Object.freeze({ tool: 'git.commit', action: 'deny', reason: 'Headless mode: deny git commits automatically' }),
  Object.freeze({ tool: 'memory.delete', action: 'deny', reason: 'Headless mode: deny persistent memory deletions automatically' }),
  Object.freeze({ tool: 'browser.act', action: 'deny', reason: 'Headless mode: deny interactive browser actions automatically' }),
  Object.freeze({ tool: 'browser.eval', action: 'deny', reason: 'Headless mode: deny browser script evaluation automatically' }),
  Object.freeze({ tool: 'autopilot.configure', action: 'deny', reason: 'Headless mode: deny autonomous Conversation Autopilot activation' }),
]);

export const AUTO_JUDGE_PRESET = Object.freeze([
  Object.freeze({ tool: 'repo.write', action: 'allow', reason: 'Auto-approve workspace file writes' }),
  Object.freeze({ tool: 'repo.patch', action: 'allow', reason: 'Auto-approve surgical file patches' }),
  Object.freeze({ tool: 'repo.move', action: 'allow', reason: 'Auto-approve workspace file moves' }),
  Object.freeze({ tool: 'git.commit', action: 'allow', reason: 'Auto-approve reversible local git commits' }),
  Object.freeze({ tool: 'web.search', action: 'allow', reason: 'Auto-approve read-only web search when Web is ON' }),
  Object.freeze({ tool: 'process.run', action: 'auto', reason: 'Overseer AI judges shell command safety' }),
  ...READ_ONLY_SHELL_ALLOW_RULES,
  // Project tests, builds and linters can run repository code. Leave them with the Overseer.
  Object.freeze({ tool: 'process.start', action: 'auto', reason: 'Overseer AI judges background process safety' }),
  Object.freeze({ tool: 'mcp.call', action: 'auto', reason: 'Overseer AI judges MCP tool call safety' }),
  Object.freeze({ tool: 'repo.delete', action: 'auto', reason: 'Overseer AI judges file deletion safety' }),
  Object.freeze({ tool: 'autopilot.configure', action: 'ask', reason: 'Confirm autonomous Conversation Autopilot activation' }),
  Object.freeze({ tool: 'web.fetch', action: 'allow', reason: 'Auto-approve read-only SSRF-checked public web fetch when Web is ON' }),
  Object.freeze({ tool: 'browser.open', action: 'allow', reason: 'Auto-approve read-only contained browser navigation' }),
  Object.freeze({ tool: 'browser.act', action: 'auto', reason: 'Overseer AI judges contained browser interaction security' }),
  Object.freeze({ tool: 'browser.eval', action: 'auto', reason: 'Overseer AI judges browser page JS evaluation security' }),
  ...HARD_DENY_SHELL_RULES,
]);

// A routine exception belongs to the winning rule, never to a preset name or
// human-readable reason. A later Ask or Deny therefore cancels the exception.
function workspacePreset(mode) {
  const review = mode === 'review';
  const external = mode === 'autonomous' ? 'auto' : 'ask';
  return Object.freeze([
    ...(review ? STRICT_DEFAULT_PRESET : DEFAULT_SAFE_PRESET),
    ...(!review ? [Object.freeze({ tool: 'process.run', action: 'ask', routine: true,
      reason: 'Run standard offline checks in a copy. Screen dependency installs. Ask for other commands.' })] : []),
    ...['browser.act', 'browser.eval'].map(tool => Object.freeze({ tool, action: external, routine: true,
      reason: 'Allow local preview interactions. Review other sites.' })),
    ...['mcp.call', 'task.schedule', 'workflow.run'].map(tool => Object.freeze({ tool, action: external,
      reason: external === 'auto' ? 'Screen with Overseer' : 'Confirm before running' })),
    ...HARD_DENY_SHELL_RULES,
  ]);
}

// One literal test module or project-relative file. No option parsing,
// multiple arguments, shell expansion, hidden paths or parent traversal.
function targetedCheck(command) {
  const match = /^(node --(?:check|test)|python3? -m (?:unittest|py_compile|pytest)|pytest) (.+)$/.exec(command);
  if (!match) return false;
  const [, tool, target] = match;
  if (tool.endsWith(' unittest') && /^(?:discover|(?:[A-Za-z_]\w*\.)*test\w*(?:\.[A-Za-z_]\w*)*)$/.test(target)) return true;
  if (!/^(?:\.\/)?(?:[A-Za-z0-9_][A-Za-z0-9_.-]*\/)*[A-Za-z0-9_][A-Za-z0-9_.-]*\.(?:[cm]?js|py)$/.test(target)) return false;
  const extension = tool.startsWith('node ') ? /\.[cm]?js$/ : /\.py$/;
  if (!extension.test(target)) return false;
  return tool === 'node --check' || tool.endsWith(' py_compile') ||
    /(?:^|\/)(?:tests?|__tests__)\/|(?:^|[\/._-])(?:test|spec)[._-]/.test(target);
}

export function routineAction(task, call, permission, localPreview = false) {
  const { name } = call;
  if (!permission.rule?.routine || !['ask', 'auto'].includes(permission.action)) return permission.action;
  if (name === 'browser.act' || name === 'browser.eval') return localPreview ? 'allow' : permission.action;
  return routineShellAction(task, call) ?? permission.action;
}

export function routineShellAction(task, { name, args }) {
  if (name !== 'process.run' || !args || task.workspaceMode !== 'copy' || task.planMode || task.crewMember ||
      task.fixtureId || task.extraDirectories?.length || task.execution?.enabled !== true ||
      args.connection !== undefined || (args.cwd !== undefined && args.cwd !== '.') ||
      typeof args.command !== 'string' || /[\r\n]/.test(args.command)) return null;
  // These run arbitrary project code, including package hooks. Only in an
  // offline, disposable copy, never in a live folder or with credentials.
  if (/^npm (?:ci|install) --ignore-scripts$/.test(args.command)) return 'auto';
  if (task.execution.network !== false) return null;
  const standard = /^(?:npm (?:test|run (?:test|build|lint|typecheck|check))|(?:yarn|pnpm) (?:run )?(?:test|build|lint|typecheck|check)|node (?:--test|(?:test|build)\.[cm]?js)|(?:python3? -m )?pytest|python3? -m unittest|cargo test|go test \.\/\.\.\.|make test)$/;
  return standard.test(args.command) || targetedCheck(args.command) ||
    isSafeOfflineSandboxedCommand(args.command, args, task) ? 'allow' : null;
}

export const PERMISSION_PRESETS = Object.freeze({
  review: workspacePreset('review'),
  balanced: workspacePreset('balanced'),
  autonomous: workspacePreset('autonomous'),
  permissive: Object.freeze([]),
  auto: AUTO_JUDGE_PRESET,
  acceptEdits: ACCEPT_EDITS_PRESET,
  safe: DEFAULT_SAFE_PRESET,
  default: STRICT_DEFAULT_PRESET,
  dontAsk: DONT_ASK_PRESET,
});

const UNSAFE_WILDCARD_BINARIES = new Set([
  'rm', 'dd', 'mkfs', 'sudo', 'su', 'chmod', 'chown', 'curl', 'wget',
  'sh', 'bash', 'zsh', 'dash', 'ksh', 'fish', 'csh', 'tcsh', 'eval', 'exec',
  'python', 'python3', 'node', 'deno', 'perl', 'ruby', 'php', 'lua',
  'find', 'env', 'xargs', 'awk', 'gawk', 'sed', 'tar', 'npx', 'bunx',
  'osascript', 'open', 'ssh', 'scp', 'rsync', 'nc', 'ncat',
]);
const TWO_WORD_PREFIX_BINARIES = new Set(['npm', 'pnpm', 'yarn', 'bun', 'git', 'gh', 'cargo', 'go', 'docker', 'kubectl', 'make', 'pytest', 'uv', 'pip', 'swift']);

const TRUSTED_READ_ONLY_FETCH_HOSTS = new Set([
  'github.com', 'api.github.com', 'raw.githubusercontent.com', 'docs.github.com',
  'developer.mozilla.org', 'nodejs.org', 'docs.python.org', 'python.org', 'www.python.org',
  'npmjs.com', 'www.npmjs.com', 'registry.npmjs.org',
  'pypi.org', 'crates.io', 'docs.rs', 'pkg.go.dev', 'go.dev', 'rust-lang.org',
  'en.wikipedia.org', 'arxiv.org', 'huggingface.co',
  'anthropic.com', 'www.anthropic.com', 'docs.anthropic.com', 'platform.claude.com',
  'openai.com', 'platform.openai.com', 'ai.google.dev', 'developers.google.com', 'cloud.google.com',
  'developer.apple.com', 'learn.microsoft.com', 'react.dev', 'vite.dev',
  'typescriptlang.org', 'www.typescriptlang.org', 'pytorch.org', 'docs.venice.ai',
]);

export function isTrustedReadOnlyWebFetchUrl(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) return false;
  try {
    const parsed = new URL(rawUrl.trim());
    if (parsed.protocol !== 'https:' || parsed.username || parsed.password) return false;
    if (parsed.port && parsed.port !== '443') return false;
    if (parsed.search.length > 200) return false;
    return TRUSTED_READ_ONLY_FETCH_HOSTS.has(parsed.hostname.toLowerCase());
  } catch {
    return false;
  }
}

// Skip model latency only for literal, read-only probes in an offline copy.
// Scripts and package commands can execute project code, even without networking.
export function isSafeOfflineSandboxedCommand(command, args = {}, task = null) {
  if (task?.workspaceMode !== 'copy' || task.execution?.enabled !== true ||
      task.execution.network !== false || args.connection || args.cwd || task.extraDirectories?.length) return false;
  return typeof command === 'string' && /^(?:pwd|ls(?: +-[alh]+)?)$/.test(command.trim());
}

export function derivePatternRule(toolName, args = {}) {
  if (toolName === 'process.run' || toolName === 'process.start') {
    const cmd = String(args?.command || '').trim();
    if (!cmd || /[;&|`$<>()\r\n]/.test(cmd)) return null;
    const parts = cmd.split(/\s+/).filter(Boolean);
    if (!parts.length) return null;
    const bin = parts[0].split('/').pop().toLowerCase();
    const baseBin = bin.replace(/(?:\d+(?:\.\d+)*)$/, '');
    if (!/^[a-z0-9._-]+$/i.test(bin) || UNSAFE_WILDCARD_BINARIES.has(bin) || (baseBin && UNSAFE_WILDCARD_BINARIES.has(baseBin))) return null;
    let prefix = parts[0];
    if (TWO_WORD_PREFIX_BINARIES.has(bin)) {
      const sub = parts[1] && /^[a-z0-9:._-]+$/i.test(parts[1]) && !parts[1].startsWith('-') ? parts[1] : null;
      if (!sub) return null; // Never derive broad `git*` or `docker*` from flag-only commands like `git --version`
      prefix = `${parts[0]} ${sub}`;
    }
    if (prefix.length > 80) return null;
    return { tool: toolName, pattern: `${prefix}*`, label: `${prefix} *` };
  }
  if (['repo.write', 'repo.patch', 'repo.delete'].includes(toolName) && typeof args?.path === 'string' && args.path.includes('/')) {
    const dir = args.path.split('/').slice(0, -1).join('/');
    if (dir && dir.length <= 120) {
      return { tool: toolName, pattern: `${dir}/*`, label: `${dir}/*` };
    }
  }
  if ((toolName === 'web.fetch' || toolName === 'browser.open') && typeof args?.url === 'string') {
    try {
      const parsed = new URL(args.url.trim());
      if ((parsed.protocol === 'https:' || parsed.protocol === 'http:') && parsed.hostname && !parsed.username && !parsed.password) {
        const origin = parsed.origin;
        if (origin.length <= 120) {
          return { tool: toolName, pattern: `${origin}/*`, label: `${parsed.host}/*` };
        }
      }
    } catch {}
  }
  return null;
}

export function assessToolRisk(toolName, args = {}) {
  const tags = [];
  if (toolName === 'process.run' || toolName === 'process.start') {
    const cmd = String(args?.command || '');
    tags.push('shell');
    if (/\b(?:rm\s+-|dd\s+|mkfs|sudo\s+|chmod|chown|git\s+push\s+.*(?:-f|--force)|git\s+reset\s+--hard)\b/i.test(cmd)) {
      tags.push('destructive');
      return { level: 'high', tags };
    }
    if (/\b(?:curl|wget|ssh|scp|nc|ncat|npm\s+publish|pip\s+install|brew\s+install)\b/i.test(cmd)) {
      tags.push('network');
      return { level: 'medium', tags };
    }
    if (/[|;&`]|\$\(/.test(cmd)) tags.push('pipeline');
    return { level: 'medium', tags };
  }
  if (toolName === 'mcp.call') return { level: 'high', tags: ['mcp', 'host'] };
  if (toolName === 'repo.delete') return { level: 'high', tags: ['delete'] };
  if (toolName === 'git.commit') return { level: 'medium', tags: ['git'] };
  if (toolName === 'browser.act' && args?.action === 'upload') return { level: 'high', tags: ['file upload'] };
  if (['browser.open', 'browser.act', 'browser.eval'].includes(toolName)) return { level: 'medium', tags: ['browser'] };
  if (['repo.write', 'repo.patch', 'repo.move', 'repo.copy'].includes(toolName)) return { level: 'low', tags: ['edit'] };
  return { level: 'low', tags: ['read'] };
}

export function validatePermissionRules(rules) {
  if (rules === undefined || rules === null) return [];
  if (!Array.isArray(rules)) throw error('INVALID_PERMISSION_RULE', 'Permission rules must be an array.');
  if (rules.length > MAX_RULES) throw error('INVALID_PERMISSION_RULE', `At most ${MAX_RULES} permission rules are allowed.`);
  const normalized = [];
  for (let i = 0; i < rules.length; i++) {
    const rule = rules[i];
    if (!rule || typeof rule !== 'object' || Array.isArray(rule)) {
      throw error('INVALID_PERMISSION_RULE', `Rule ${i} must be an object.`);
    }
    for (const key of Object.keys(rule)) {
      if (!ALLOWED_KEYS.has(key)) {
        throw error('INVALID_PERMISSION_RULE', `Rule ${i} has unsupported field "${key}".`);
      }
    }
    if (typeof rule.tool !== 'string' || !rule.tool.trim() || rule.tool.trim().length > 80 || /[\x00-\x1f\x7f]/.test(rule.tool)) {
      throw error('INVALID_PERMISSION_RULE', `Rule ${i}.tool must be a 1–80 character pattern without control characters.`);
    }
    if (!VALID_ACTIONS.has(rule.action)) {
      throw error('INVALID_PERMISSION_RULE', `Rule ${i}.action must be "allow", "auto", "ask", or "deny".`);
    }
    let pattern;
    if (rule.pattern !== undefined && rule.pattern !== null && rule.pattern !== '') {
      if (typeof rule.pattern !== 'string' || rule.pattern.length > 240 || /[\x00-\x1f\x7f]/.test(rule.pattern)) {
        throw error('INVALID_PERMISSION_RULE', `Rule ${i}.pattern must be at most 240 characters without control characters.`);
      }
      pattern = rule.pattern;
    }
    let reason;
    if (rule.argsHash !== undefined && (typeof rule.argsHash !== 'string' || !/^[a-f0-9]{64}$/.test(rule.argsHash))) {
      throw error('INVALID_PERMISSION_RULE', `Rule ${i}.argsHash must be a SHA-256 digest.`);
    }
    if (rule.reason !== undefined && rule.reason !== null && rule.reason !== '') {
      if (typeof rule.reason !== 'string' || rule.reason.trim().length > 240 || /[\x00-\x1f\x7f]/.test(rule.reason)) {
        throw error('INVALID_PERMISSION_RULE', `Rule ${i}.reason must be at most 240 characters without control characters.`);
      }
      reason = rule.reason.trim();
    }
    if (rule.routine !== undefined && (rule.routine !== true ||
        !['process.run', 'browser.act', 'browser.eval'].includes(rule.tool) ||
        !['ask', 'auto'].includes(rule.action) || rule.pattern || rule.argsHash)) {
      throw error('INVALID_PERMISSION_RULE', 'Invalid routine exception.');
    }
    normalized.push({
      tool: rule.tool.trim(),
      ...(pattern !== undefined ? { pattern } : {}),
      ...(rule.argsHash !== undefined ? { argsHash: rule.argsHash } : {}),
      action: rule.action,
      ...(rule.routine ? { routine: true } : {}),
      ...(reason !== undefined ? { reason } : {})
    });
  }
  return normalized;
}

/** What a question shows when the rule target alone leaves something out: where a file goes, where a command runs, what an integration is sent.
 * @param {string} toolName @param {Record<string, any>} [args] */
export function questionText(toolName, args = {}) {
  const long = (text, max) => text.length > max ? `${text.slice(0, max)}… (${text.length - max} more characters not shown)` : text;
  if ((toolName === 'repo.move' || toolName === 'repo.copy') && args?.from && args?.to) return `${args.from} → ${args.to}`;
  if (toolName === 'process.run' || toolName === 'process.start') return args?.cwd && args.cwd !== '.' ? `${args.command || ''}\n(in folder ${args.cwd})` : null;
  if (toolName === 'mcp.call') {
    const sent = args?.arguments ?? args?.args ?? args?.input;
    return sent && Object.keys(sent).length ? `${args.server || ''}:${args.tool || ''}\n${long(redactOutboundText(JSON.stringify(sent, null, 1)).text, 4000)}` : null;
  }
  return null;
}

/** @param {string} toolName @param {Record<string, any>} [args] */
export function toolTarget(toolName, args = {}) {
  if (!args || typeof args !== 'object') return '';
  if (toolName === 'process.run' || toolName === 'process.start') return String(args.command || '');
  if (toolName === 'mcp.call') return `${args.server || ''}:${args.tool || ''}`;
  if (toolName === 'repo.move' || toolName === 'repo.copy') return String(args.from || args.to || '');
  if (toolName.startsWith('repo.')) {
    if (typeof args.path === 'string') return args.path;
    if (typeof args.from === 'string') return args.from;
    if (typeof args.pattern === 'string') return args.pattern;
    if (typeof args.query === 'string') return args.query;
    return '';
  }
  if (toolName === 'git.commit') return String(args.message || '');
  if (toolName === 'web.fetch') return String(args.url || '');
  if (toolName === 'web.search') return String(args.query || '');
  if (toolName === 'browser.open') return String(args.url || '');
  if (toolName === 'browser.act') return `${args.action || ''}${args.ref ? ` ${args.ref}` : args.selector ? ` ${args.selector}` : ''}`.trim();
  if (toolName === 'browser.eval') return String(args.expression || '');
  if (toolName === 'agent.spawn') return `${args.role || 'explore'}${args.mode === 'worktree' ? ' [worktree]' : ''}: ${String(args.prompt || '')}`;
  if (toolName === 'agent.message') return `${args.workerId || ''}: ${String(args.message || '')}`;
  if (toolName === 'agent.wait') return Array.isArray(args.workerIds) ? args.workerIds.join(', ') : 'all';
  if (toolName === 'agent.adopt') return `${args.workerId || ''}${Array.isArray(args.paths) && args.paths.length ? ` (${args.paths.join(', ')})` : ''}`;
  if (toolName === 'memory.save') return String(args.title || '');
  if (toolName === 'memory.delete') return String(args.id || '');
  if (toolName === 'memory.search' || toolName === 'memory.recall_chats' || toolName === 'task.history') return String(args.query || '');
  if (toolName === 'artifact.render') {
    if (!args.outputPath) return '@artifacts/';
    const norm = String(args.outputPath).trim().replace(/\\/g, '/');
    const segs = norm.split('/');
    if (!norm || norm.includes('\0') || segs.includes('..')) return norm.replace(/^@artifacts\/?/, '');
    return norm;
  }
  if (toolName === 'ui.open') return String(args.path || args.url || '');
  return '';
}

export function globMatch(pattern, value) {
  if (typeof pattern !== 'string' || typeof value !== 'string') return false;
  // Greedy wildcard matching with bounded backtracking; no exponential regex.
  let p = 0, v = 0, star = -1, restart = 0;
  while (v < value.length) {
    if (pattern[p] === '?' || (p < pattern.length && pattern[p] === value[v])) { p++; v++; }
    else if (pattern[p] === '*') { star = p++; restart = v; }
    else if (star >= 0) { p = star + 1; v = ++restart; }
    else return false;
  }
  while (pattern[p] === '*') p++;
  return p === pattern.length;
}

function normalizeShellForDeny(command) {
  return String(command || '')
    .replace(/\\\r?\n/g, '')
    .replace(/\\(.)/g, '$1')
    .replace(/['"]/g, '')
    .replace(/[ \t]+/g, ' ')
    .trim()
    .toLowerCase();
}

const SHELL_WRAPPERS = new Set(['env', 'command', 'exec', 'nohup', 'time', 'nice', 'builtin', 'eval']);

function stripUnmatchedWrappers(token) {
  let t = token;
  while (t.startsWith('(') || t.startsWith('{')) {
    const open = t[0];
    const close = open === '(' ? ')' : '}';
    let opens = 0, closes = 0;
    for (const ch of t) {
      if (ch === open) opens += 1;
      else if (ch === close) closes += 1;
    }
    if (opens > closes) t = t.slice(1);
    else break;
  }
  while (t.endsWith(')') || t.endsWith('}')) {
    const close = t[t.length - 1];
    const open = close === ')' ? '(' : '{';
    let opens = 0, closes = 0;
    for (const ch of t) {
      if (ch === open) opens += 1;
      else if (ch === close) closes += 1;
    }
    if (closes > opens) t = t.slice(0, -1);
    else break;
  }
  return t;
}

function unwrapShellSegmentTokens(rawTokens) {
  const tokens = rawTokens
    .map(stripUnmatchedWrappers)
    .filter(Boolean);
  let i = 0;
  while (i < tokens.length) {
    const tok = tokens[i];
    if (/^[a-z_][a-z0-9_]*=/.test(tok)) { i += 1; continue; }
    const base = tok.split('/').pop();
    if (SHELL_WRAPPERS.has(base)) {
      i += 1;
      while (i < tokens.length) {
        const arg = tokens[i];
        if (arg === '--') { i += 1; break; }
        if (/^[a-z_][a-z0-9_]*=/.test(arg)) { i += 1; continue; }
        if (arg.startsWith('-')) {
          i += 1;
          if ((base === 'env' && (arg === '-u' || arg === '-c' || arg === '-s'))
            || (base === 'nice' && arg === '-n')) {
            if (i < tokens.length) i += 1;
          }
          continue;
        }
        break;
      }
      continue;
    }
    break;
  }
  return tokens.slice(i);
}

function normalizeRmTarget(target) {
  let t = String(target || '').trim().replace(/\/+/g, '/');
  if (t.startsWith('/')) {
    t = path.posix.normalize(t);
  }
  while (t.length > 1 && (t.endsWith('/.') || t.endsWith('/'))) {
    t = t.endsWith('/.') ? (t.slice(0, -2) || '/') : t.slice(0, -1);
  }
  return t;
}

function matchSemanticHardDeny(command, depth = 0) {
  if (depth > 3) return null;
  const norm = normalizeShellForDeny(command);
  if (!norm) return null;
  // Unwrap ALL chained subshell invocations like `sh -c "..."`, `bash -l -c '...'`, `bash -c $'...'`
  for (const subMatch of command.matchAll(/(?:^|[;&|\n(]\s*)(?:(?:env|command|exec|nohup|time|nice)\s+)*(?:\/[^\s]*\/)?(?:sh|bash|zsh|dash|ksh)(?:\s+-[a-zA-Z]+)*\s+(?:-[a-zA-Z]*c[a-zA-Z]*)\s+(?:--\s+)?(?:"((?:[^"\\]|\\.)*)"|\$?'((?:[^'\\]|\\.)*)'|(\S+))/gi)) {
    const innerCmd = subMatch[1] || subMatch[2] || subMatch[3] || '';
    const innerDeny = matchSemanticHardDeny(innerCmd, depth + 1);
    if (innerDeny) return innerDeny;
  }
  const segments = norm.split(/(?:&&|\|\||[;\n|])+/).map(s => s.trim()).filter(Boolean);
  for (const seg of segments) {
    const tokens = unwrapShellSegmentTokens(seg.split(' ').filter(Boolean));
    if (!tokens.length) continue;
    const cmd = tokens[0].split('/').pop();
    if (cmd === 'sudo') return 'Block privilege escalation via sudo';
    if (cmd.startsWith('mkfs')) return 'Block filesystem formatting commands';
    if (cmd === 'dd' && tokens.some(t => t.startsWith('of=/dev/'))) return 'Block raw block-device writes';
    if (cmd === 'rm') {
      let hasR = false, hasF = false;
      const targets = [];
      for (const tok of tokens.slice(1)) {
        if (tok === '--') continue;
        if (tok === '--recursive') hasR = true;
        else if (tok === '--force') hasF = true;
        else if (tok.startsWith('-') && !tok.startsWith('--')) {
          if (tok.includes('r') || tok.includes('R')) hasR = true;
          if (tok.includes('f')) hasF = true;
        } else {
          targets.push(normalizeRmTarget(tok));
        }
      }
      if (hasR && hasF && targets.some(t => t === '/' || t === '/*' || t === '~' || t.startsWith('~/') || t === '$home' || t.startsWith('$home/') || t === '${home}' || t.startsWith('${home}/'))) {
        return 'Block destructive root/home deletion';
      }
    }
    if (cmd === 'git') {
      const pushIdx = tokens.indexOf('push');
      if (pushIdx > 0) {
        const pushArgs = tokens.slice(pushIdx + 1);
        if (pushArgs.some(a => a === '-f' || a === '--force' || a === '--delete' || a === '--mirror' || a.startsWith('+') || /^:[^\s]+$/.test(a) || (a.startsWith('-') && !a.startsWith('--') && /[fd]/.test(a.slice(1))))) {
          return 'Block force push or remote branch deletion';
        }
      }
    }
    // Deleting a repository cannot be undone, so no mode does it for the owner.
    if (cmd === 'gh') {
      const args = tokens.slice(1);
      if (args.includes('repo') && args[args.indexOf('repo') + 1] === 'delete') return 'Block GitHub repository deletion';
      if (args.includes('api') && args.some((arg, index) => /^(?:-[a-z]*x=?|--method=)delete$/i.test(arg) || (/^(?:-[a-z]*x|--method)$/i.test(arg) && /^delete$/i.test(args[index + 1] || '')))
        && args.some(arg => /(?:^|\/)repos\/[^/\s]+\/[^/\s]+\/?$/i.test(arg))) return 'Block GitHub repository deletion';
    }
  }
  // Detect piped or evaluated remote script execution (curl/wget -> [wrappers] sh/bash/zsh/dash/ksh/python/node/eval)
  if (/\b(?:curl|wget)\b[^;\n]*\|\s*(?:(?:env|command|exec|nohup|time|nice)\s+)*(?:\/[^\s]*\/)?(?:sh|bash|zsh|dash|ksh|python3?|node|perl|ruby|eval)\b/.test(norm)
    || /\b(?:sh|bash|zsh|dash|ksh|eval|source|\.)\b[^;\n]*(?:<\(|\$\(|`)[^)`]*\b(?:curl|wget)\b/.test(norm)) {
    return 'Block piped remote shell execution';
  }
  return null;
}

/** Who decides when a chat needs more than it has: 'open' nobody, 'screened' the Overseer, 'ask' the owner.
 * Judged from the rules in force, so a custom or changed rule set is never treated as YOLO by its name. */
export function accessStance(rules) {
  if (!Array.isArray(rules)) return 'ask';
  const base = tool => rules.findLast(rule => rule && !rule.pattern && rule.argsHash === undefined && globMatch(rule.tool, tool))?.action || 'allow';
  const actions = ['process.run', 'repo.write', 'repo.patch', 'repo.move', 'repo.delete'].map(base);
  if (actions.every(action => action === 'allow')) return 'open';
  return actions.every(action => action === 'allow' || action === 'auto') && base('process.run') === 'auto' ? 'screened' : 'ask';
}

/** Last-match-wins evaluation of permission rules. Unknown tools fail closed (deny). */
// Advertisement only: execution still checks the actual arguments at dispatch.
// Rules are last-match-wins. A later conditional allow/ask may make a tool usable,
// so only hide it when an unconditional deny covers every possible argument.
export function isToolUnconditionallyDenied(rules, toolName) {
  if (!Array.isArray(rules)) return false;
  for (let i = rules.length - 1; i >= 0; i--) {
    const rule = rules[i];
    if (!rule || typeof rule.tool !== 'string' || !VALID_ACTIONS.has(rule.action) || !globMatch(rule.tool, toolName)) continue;
    if (rule.argsHash !== undefined || (rule.pattern !== undefined && rule.pattern !== '')) {
      if (rule.action !== 'deny') return false;
      continue;
    }
    return rule.action === 'deny';
  }
  return false;
}

const rulePath = value => process.platform === 'win32' ? value.replaceAll('\\', '/') : value;

/** The same file, as a short path in the project or shared folder and as a full path.
 * @param {string} raw @param {any} task */
function spellings(raw, task) {
  const tidy = path.posix.normalize(raw.replace(/^(?:\.\/+)+/, '')), short = new Set(), full = new Set();
  const roots = [[task?.workspace, ''], ...(Array.isArray(task?.extraDirectories) ? task.extraDirectories : []).map(grant => [grant?.path, `@extra/${grant?.alias}/`])].filter(([root]) => typeof root === 'string' && root);
  const given = raw.startsWith('~/') ? path.join(homedir(), raw.slice(2)) : path.isAbsolute(raw) ? path.normalize(raw) : null;
  if (given) full.add(given); else short.add(tidy);
  for (const [root, prefix] of roots) {
    if (given) {
      const inside = path.relative(root, given);
      if (inside && inside !== '..' && !inside.startsWith(`..${path.sep}`) && !path.isAbsolute(inside)) short.add(prefix + inside.split(path.sep).join('/'));
    } else if (!prefix ? !tidy.startsWith('@') : tidy.startsWith(prefix)) full.add(path.join(root, tidy.slice(prefix.length)));
  }
  return { short: [...short], full: [...full] };
}

/** Does a path rule cover this file? A rule such as "*test*" is about the files in the project. Where the project itself lies must not count.
 * @param {any} rule @param {any} value @param {any} task */
function pathRuleMatches(rule, value, task) {
  if (rule.pattern === '*') return true;
  if (typeof rule.pattern !== 'string') return false;
  const raw = rulePath(String(value || '')), pattern = rulePath(rule.pattern), allowing = rule.action === 'allow';
  // Names that differ only in case are the same file on most Macs and on Windows.
  const same = (pattern, name) => globMatch(pattern, name) || (!allowing && process.platform !== 'linux' && globMatch(pattern.toLowerCase(), name.toLowerCase()));
  if (!raw) return same(pattern, raw);
  if (pattern.startsWith('~/') || path.isAbsolute(pattern)) {
    const absolute = pattern.startsWith('~/') ? rulePath(path.join(homedir(), pattern.slice(2))) : pattern;
    return spellings(raw, task).full.some(name => same(absolute, rulePath(name)));
  }
  const relative = pattern.startsWith('./') ? pattern.replace(/^(?:\.\/+)+/, '') : pattern;
  // Relative rules and targets need no workspace or grant lookup.
  if (!path.isAbsolute(raw) && !raw.startsWith('~/')) {
    if (!raw.includes('//') && !/(^|\/)\.{1,2}(\/|$)/.test(raw)) return same(relative, raw);
    if (!allowing && same(relative, raw)) return true;
    const tidy = path.posix.normalize(raw);
    return (allowing || tidy !== raw) && same(relative, tidy);
  }
  const { short, full } = spellings(raw, task);
  return (short.length ? short : full).some(name => same(relative, rulePath(name)));
}

export function evaluatePermission(rules, toolName, args = {}, task = null) {
  const permission = matchPermission(rules, toolName, args, task);
  // The offline shortcut must respect an owner override on either npm spelling.
  if (toolName === 'process.run' && permission.rule?.routine) {
    const command = args.command === 'npm test' ? 'npm run test' : args.command === 'npm run test' ? 'npm test' : null;
    if (command) {
      const other = matchPermission(rules, toolName, { ...args, command }, task);
      if (!other.rule?.routine && ['deny', 'ask'].includes(other.action)) return { ...other, target: permission.target };
    }
  }
  return permission;
}

// Commands that only read until an option makes them write a file or start a program.
// Git accepts any unambiguous start of a long option, so compare from both sides.
const EFFECT_OPTIONS = {
  git: ['--output', '--ext-diff', '--textconv', '--open-files-in-pager', '--exec', '--exec-path', '--upload-pack', '--receive-pack', '--config-env', '--paginate', '-c', '-p'],
  tree: ['-o', '--output'],
};
const SHORTEST = { '--output': 5, '--ext-diff': 5, '--textconv': 7, '--open-files-in-pager': 5, '--paginate': 5 };
/** @param {string} command */
export function hasEffectOption(command) {
  // Quotes and backslashes can hide an option from a text match but not from the shell.
  const words = String(command).replace(/["'\\]/g, '').trim().split(/\s+/), options = EFFECT_OPTIONS[words[0]];
  if (!options) return false;
  if (/\{[^}]*(?:,|\.\.)[^}]*\}/.test(command)) return true; // {--output=x,} expands to an option.
  const subcommand = words[0] === 'git' ? words.findIndex((word, index) => index > 0 && !word.startsWith('-')) : 0;
  for (const [index, word] of words.entries()) {
    if (!index) continue;
    if (word === '--') return false; // Only names follow.
    if (/^[*?[]/.test(word)) return true; // A file can be named like an option.
    const name = word.split('=', 1)[0];
    for (const option of options) {
      // "git -c" and "git -p" set up the run. After the subcommand they are ordinary flags.
      if (/^-[cp]$/.test(option) && words[0] === 'git') { if (index < subcommand || subcommand < 0) { if (name === option) return true; } continue; }
      if (option.startsWith('--') ? option.startsWith(name) && name.length >= (SHORTEST[option] || 6) : /^-[A-Za-z]*o/.test(word) && !word.startsWith('--')) return true;
    }
  }
  return false;
}

function matchPermission(rules, toolName, args, task) {
  const target = toolTarget(toolName, args);
  const riskClass = toolRiskClass(toolName);
  const hasHardShellDeny = toolName === 'process.run' || toolName === 'process.start';
  if (!Array.isArray(rules) || !rules.length) {
    if (hasHardShellDeny) {
      const semanticReason = matchSemanticHardDeny(target);
      if (semanticReason) {
        return { action: 'deny', rule: { tool: 'process.run', action: 'deny', reason: semanticReason }, target, reason: semanticReason, riskClass };
      }
    }
    if (riskClass === 'unknown') {
      const unknownReason = `Unknown tool "${String(toolName || '')}" is denied by default.`;
      return { action: 'deny', rule: { tool: String(toolName || ''), action: 'deny', reason: unknownReason }, target, reason: unknownReason, riskClass };
    }
    return { action: 'allow', rule: null, target, reason: null, riskClass };
  }
  // Always enforce semantic hard-deny shell invariants (rm -rf /, force-push, curl|sh) whenever process.run rules are evaluated,
  // even if a custom ruleset omits explicit deny rules for process.run.
  let matched = null;
  for (const rule of rules) {
    if (!rule || typeof rule.tool !== 'string' || !VALID_ACTIONS.has(rule.action)) continue;
    if (!globMatch(rule.tool, toolName)) continue;
    if (rule.argsHash !== undefined && rule.argsHash !== sha256(stableJson(args || {}))) continue;
    if (rule.pattern !== undefined && rule.pattern !== '') {
      const targets = (toolName === 'repo.move' || toolName === 'repo.copy') ? [String(args.from || ''), String(args.to || '')] : [target];
      const isShellTool = toolName === 'process.run' || toolName === 'process.start';
      const isWildcardShellAllow = isShellTool && rule.action === 'allow' && /[*?]/.test(rule.pattern);
      const caseInsensitive = isShellTool && rule.action === 'deny';
      const isFileTool = toolName.startsWith('repo.') && typeof (args.path ?? args.from ?? args.to ?? (toolName === 'repo.glob' ? args.pattern : undefined)) === 'string';
      const matches = targets.map(value => {
        if (isFileTool) return pathRuleMatches(rule, value, task);
        if (isWildcardShellAllow && (/[;&|`$<>()\r\n]/.test(value) || hasEffectOption(value))) return false;
        if (isWildcardShellAllow && rule.pattern.endsWith('*') && !rule.pattern.endsWith(' *')) {
          const base = rule.pattern.slice(0, -1);
          if (base && !/[*?]/.test(base) && value !== base && !value.startsWith(base + ' ')) return false;
        }
        return caseInsensitive
          ? (globMatch(rule.pattern.toLowerCase(), value.toLowerCase()) || globMatch(rule.pattern.toLowerCase(), normalizeShellForDeny(value)))
          : globMatch(rule.pattern, value);
      });
      if (!(rule.action === 'allow' ? matches.every(Boolean) : matches.some(Boolean))) continue;
    }
    matched = rule;
  }
  if (hasHardShellDeny && matched?.action !== 'deny') {
    const semanticReason = matchSemanticHardDeny(target);
    if (semanticReason) {
      return { action: 'deny', rule: { tool: 'process.run', action: 'deny', reason: semanticReason }, target, reason: semanticReason, riskClass };
    }
  }
  if (!matched) {
    if (riskClass === 'unknown') {
      const unknownReason = `Unknown tool "${String(toolName || '')}" is denied by default.`;
      return { action: 'deny', rule: { tool: String(toolName || ''), action: 'deny', reason: unknownReason }, target, reason: unknownReason, riskClass };
    }
    return { action: 'allow', rule: null, target, reason: null, riskClass };
  }
  return {
    action: matched.action,
    rule: matched,
    target,
    reason: matched.reason || null,
    riskClass,
  };
}

/**
 * Inserts a user-approved allow rule before trailing deny rules so task-scoped
 * approvals ("Allow pattern" / "Always allow") cannot shadow hard-deny safety rules.
 * When at MAX_RULES, evicts the oldest specific allow rule instead of base ask/deny rules.
 */
export function insertTaskAllowRule(existingRules, allowRule) {
  const next = Array.isArray(existingRules) ? [...existingRules] : [];
  while (next.length >= MAX_RULES) {
    let evictIdx = next.findIndex(r => r?.action === 'allow' && (r.pattern !== undefined || r.argsHash !== undefined));
    if (evictIdx < 0) evictIdx = next.findIndex(r => r?.action === 'allow');
    if (evictIdx >= 0) next.splice(evictIdx, 1);
    else throw error('INVALID_PERMISSION_RULE', `Cannot add permission rule: all ${MAX_RULES} rule slots are occupied by non-evictable rules.`);
  }
  // Place allowRule AFTER custom ask/auto rules (so user approvals always take effect)
  // while keeping overlapping deny rules (e.g. HARD_DENY_SHELL_RULES) trailing so safety denies still win.
  const kept = [];
  const trailingMatchingDenies = [];
  for (const r of next) {
    if (r?.action === 'deny' && (globMatch(r.tool, allowRule.tool) || globMatch(allowRule.tool, r.tool))) {
      trailingMatchingDenies.push(r);
    } else {
      kept.push(r);
    }
  }
  return validatePermissionRules([...kept, allowRule, ...trailingMatchingDenies]);
}
