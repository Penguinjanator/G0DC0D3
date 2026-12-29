import path from 'node:path';
import { evaluatePermission } from './permissions.mjs';
import { parseArtifactsRef, resolveTaskTargetRoot } from './workspace-grants.mjs';

// Check the user's spelling and the granted folder's canonical names. An alias
// and an absolute path to the same folder must agree about the operation.
async function endpoint(task, raw, writing, dataDir) {
  const artifact = parseArtifactsRef(raw);
  if (artifact) return { root: '@artifacts', paths: [raw, '@artifacts/' + path.posix.normalize(artifact.relPath)] };
  const { root, relPath, grant } = await resolveTaskTargetRoot(task, raw, { writing, dataDir });
  const relative = path.posix.normalize(relPath);
  const canonical = grant ? '@extra/' + grant.alias + '/' + relative : relative;
  return { root, paths: [...new Set([raw, canonical, path.join(root, relative)])] };
}

// A rename remains one operation. A transfer must also satisfy each underlying
// read, create and (only for a move) delete policy, including disabled tools.
export async function transferPermission(task, call, rules, dataDir) {
  const moving = call.name === 'repo.move';
  const { from, to } = call.args;
  const source = await endpoint(task, from, moving, dataDir);
  const destination = await endpoint(task, to, true, dataDir);
  if (moving && source.root === destination.root) return null;
  const direct = evaluatePermission(rules, call.name, call.args);
  const checks = [direct];
  for (const a of source.paths) {
    for (const b of destination.paths) {
      const alias = evaluatePermission(rules, call.name, { ...call.args, from: a, to: b });
      checks.push(alias);
    }
  }
  for (const name of source.paths) {
    checks.push(evaluatePermission(rules, 'repo.read', { path: name }));
    if (moving) checks.push(evaluatePermission(rules, 'repo.delete', { path: name }));
  }
  for (const name of destination.paths) checks.push(evaluatePermission(rules, 'repo.write', { path: name }));
  const denied = checks.find(p => p.action === 'deny');
  // A chat grant covers this exact pair only. It never overrides a denial.
  const exact = direct.action === 'allow' && direct.rule?.argsHash && direct.rule.tool === call.name;
  const decision = denied || (exact ? direct : checks.find(p => p.action === 'ask') || checks.find(p => p.action === 'auto') || direct);
  return { ...decision, target: from + ' → ' + to, reason: denied ? denied.reason || 'This file transfer is blocked by your permissions.'
    : moving ? 'Save and verify a copy, then remove the original. Project Undo does not cover external folders.'
      : 'Save a copy and keep the original. Project Undo does not cover external folders.' };
}
