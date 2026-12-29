import { detectProjectChecks } from './workspaces.mjs';
import { evaluatePermission, routineAction } from './permissions.mjs';

// An advisory check, never an acceptance contract. Only consider pre-existing,
// unchanged test manifests after an edit in this run. Don't retry a denied,
// failed or already attempted command behind the owner's back.
export function suggestedProjectCheck(task, snapshot, rules, operations, epoch, platform = process.platform) {
  if (task.acceptance?.mode !== 'owner' || task.checks?.length || !task.execution?.enabled ||
      task.planMode || task.workspaceMode !== 'copy' || task.execution.network !== false ||
      task.extraDirectories?.length || task.crewMember || task.fixtureId ||
      evaluatePermission(rules, 'check.run', {}).action !== 'allow') return null;
  const request = [task.objective, ...(task.followups || []).map(f => f.message)].join('\n');
  if (/\b(?:skip|avoid|without|do not|don['’]t|never|no)\b[^.\n]{0,60}\b(?:commands?|shell|checks?|tests?|testing|run|execute)\b/i.test(request)) return null;
  const edit = operations.findLastIndex(op => op.epoch === epoch && op.status === 'succeeded' &&
    ['repo.write', 'repo.patch', 'repo.move', 'repo.copy', 'repo.delete'].includes(op.name));
  if (edit < 0 || operations.some(op => !['succeeded','failed'].includes(op.status))) return null;
  const check = detectProjectChecks(snapshot.files).find(c => c.name !== 'Build');
  if (!check) return null;
  const original = task.initialSnapshot?.files?.find(f => f.path === check.source);
  const manifest = snapshot.files.find(f => f.path === check.source);
  if (!original?.sha256 || original.sha256 !== manifest?.sha256) return null;

  // Check permissions and prior attempts for equivalent spellings as well
  // as the selected command. An alias must never retry a denied check.
  const commands = [check.command];
  let selected = check.command;
  if (check.command === 'pytest') commands.push('python -m pytest', 'python3 -m pytest');
  if (check.command === 'npm test') {
    commands.push('npm run test');
    const { scripts } = JSON.parse(manifest.content); // already parsed by detectProjectChecks
    const direct = ['node test.js', 'node test.cjs', 'node test.mjs', 'node --test'].find(cmd => cmd === scripts.test);
    if (direct) {
      commands.push(direct);
      // AppContainer may only have staged Node. Preserve npm lifecycle hooks.
      if (platform === 'win32' && !scripts.pretest && !scripts.posttest) selected = direct;
    }
  }
  for (const command of commands) {
    if (operations.some((op, i) => op.name === 'process.run' && op.args?.command === command &&
        (i > edit || op.status !== 'succeeded'))) return null;
    const call = { name: 'process.run', args: { command } };
    const permission = evaluatePermission(rules, call.name, call.args);
    if (!permission.rule?.routine || routineAction(task, call, permission) !== 'allow') return null;
  }
  return { name: 'process.run', args: { command: selected } };
}
