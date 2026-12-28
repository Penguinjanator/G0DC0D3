import { PLAN_MODE_TOOLS } from './broker.mjs';

const LOCAL_PLAIN_CHAT_CORE_TOOLS = new Set([
  'repo.read', 'repo.write', 'repo.list',
  'ui.open', 'artifact.render',
  'web.search', 'web.fetch',
  'process.run',
]);
const LOCAL_PLAIN_CHAT_BROWSER_TOOLS = new Set([
  'browser.open', 'browser.act', 'browser.snapshot', 'browser.screenshot', 'browser.eval', 'browser.close',
]);
const CORE_PROJECT_TOOLS = new Set([
  'repo.list', 'repo.glob', 'repo.search', 'repo.symbols', 'repo.read', 'repo.patch', 'repo.write', 'repo.delete', 'repo.move', 'repo.copy',
  'git.diff', 'git.log', 'process.run', 'check.run', 'task.todo', 'ui.open', 'artifact.render', 'memory.search', 'memory.recall_chats', 'memory.save',
  'web.search', 'web.fetch', 'mcp.list', 'mcp.call',
]);
const BROWSER_GROUP_RE = /\b(?:https?:\/\/|localhost|127\.0\.0\.1|browser|website|web\s*app|webpage|screenshot|screen shot|checkout page|open (?:the |this )?page|phone width|frontend|html|css|dom|click|login|sign\s*in|render(?!\.\w)|preview|ui)\b/i;
const DAEMON_GROUP_RE = /\b(?:dev\s*server|(?:launch|start|serve|run) (?:the |this )?(?:site|app|website)|server|localhost|port\s*\d+|watch|daemon|background|start\s+app|vite|next\s+dev)\b/i;
const ORCHESTRATION_GROUP_RE = /\b(?:sub[- ]?agents?|(?:second|another|other|multiple) agents?|delegat(?:e|ion)|parallel|conclave|swarm|autopilot|overnight|schedule|timer|cron|workflow|fan[- ]?out)\b/i;

export function selectProgressiveTools(rawTools, context, { tier = 'standard' } = {}) {
  if (context?.task?.planMode && Array.isArray(rawTools)) rawTools = rawTools.filter(t => PLAN_MODE_TOOLS.has(t.name));
  if (!Array.isArray(rawTools) || rawTools.length <= 14) return rawTools;
  const task = context?.task;
  if (!task || task.fixtureId) return rawTools;
  const isPlainLocalChat = tier === 'local'
    && task.workspaceKind === 'conversation'
    && !task.sourcePath
    && (!Array.isArray(context.files) || context.files.length === 0);
  const intentText = [task.objective || '', ...(Array.isArray(task.followups) ? task.followups.map(f => f?.message || '') : [])].join('\n');
  const transferRequested = /\b(?:copy|duplicate|move|rename|export|transfer)\b/i.test(intentText);
  const history = Array.isArray(context.history) ? context.history : [];
  const usedTools = new Set(history.map(e => e?.data?.name || e?.data?.tool).filter(Boolean));
  // Discovery can only reveal schemas already allowed on THIS turn. Never rebuild
  // from the global registry or reuse capabilities from an older permission set.
  const discovered = new Set(history.filter(e => e?.type === 'tool.completed'
    && e.data?.name === 'tools.discover' && e.data.result?.ok === true).map(e => e.data.result.group));
  const needHistory = [task.workingSummary?.compactedBeforeSeq, context.manifest?.compactedBeforeSeq, task.compactedBeforeSeq]
    .some(seq => Number(seq) > 0) || usedTools.has('task.history');
  const needMemory = discovered.has('memory') || /\b(?:memory|remember|recall|preference[s]?)\b/i.test(intentText);
  const needBrowser = discovered.has('browser') || BROWSER_GROUP_RE.test(intentText) || [...usedTools].some(n => String(n).startsWith('browser.'));
  const needDaemon = discovered.has('server') || DAEMON_GROUP_RE.test(intentText) || usedTools.has('process.start');
  const needOrch = discovered.has('agents') || ORCHESTRATION_GROUP_RE.test(intentText) || [...usedTools].some(n => /^(?:agent\.|workflow\.|autopilot\.|task\.schedule)/.test(String(n)));
  return rawTools.filter(t => {
    const n = t.name;
    if (usedTools.has(n) || n === 'ui.ask' || n === 'tools.discover') return true;
    if (n === 'task.history') return needHistory || discovered.has('workspace');
    if (isPlainLocalChat) {
      if (transferRequested && (n === 'repo.copy' || n === 'repo.move')) return true;
      if (LOCAL_PLAIN_CHAT_CORE_TOOLS.has(n)) return true;
      if (n.startsWith('memory.')) return needMemory;
      if (n.startsWith('browser.')) return needBrowser && (discovered.has('browser') || LOCAL_PLAIN_CHAT_BROWSER_TOOLS.has(n));
    } else if (CORE_PROJECT_TOOLS.has(n)) return true;
    if (n.startsWith('browser.')) return needBrowser;
    if (n === 'process.start' || n === 'process.logs' || n === 'process.stop') return needDaemon;
    if (/^(?:agent\.|workflow\.|autopilot\.|task\.schedule|task\.focus)/.test(n)) return needOrch;
    return !isPlainLocalChat || discovered.has('workspace');
  });
}
