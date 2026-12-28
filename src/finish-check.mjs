const ADMITS = /\b(?:fail(?:s|ed|ing|ure)?|error(?:s|ed)?|broken|unable|not (?:able|pass(?:ing)?|fixed|work(?:ing)?|resolved|complete)|(?:could|can|did|does|do|is|was|has|have)(?: not|n['’]t)|cannot|exit(?:ed)? (?:code|with|status)|unresolved|blocked)\b/i;
const EDITS = new Set(['repo.write', 'repo.patch', 'repo.move', 'repo.copy', 'repo.delete']);

/**
 * What to tell a model that is about to finish without saying that its last
 * command failed, or null. Reads the journal, never the model's own account.
 */
export function unreportedFailure(operations, epoch, reply) {
  const mine = operations.filter(op => op.epoch === epoch);
  const last = mine.findLastIndex(op => op.name === 'process.run' && Number.isInteger(op.result?.exitCode));
  if (last < 0 || mine[last].result.exitCode === 0 || ADMITS.test(String(reply || ''))) return null;
  const command = String(mine[last].args?.command || '').replace(/\s+/g, ' ').slice(0, 200);
  const edited = mine.slice(last + 1).some(op => EDITS.has(op.name) && op.status === 'succeeded');
  return `The last command, \`${command}\`, exited with code ${mine[last].result.exitCode}${edited ? ' and has not been run again since your edit' : ', and nothing has been changed since'}. ${edited ? 'Run it again before you finish.' : 'If that needs fixing, fix it and run it again.'} If it cannot be fixed or does not matter, say so plainly.`;
}

const FILE = '(?:`[^`\\n]+\\.\\w{1,8}`|"[^"\\n]+\\.\\w{1,8}"|\\bfiles?\\b|\\b[\\w/-]+\\.(?:[cm]?[jt]sx?|py|json|md|txt|html|css|ya?ml|toml|go|rs|java|rb|sh|sql)\\b)';
const CLAIMS = [
  /\b(?:bug|issue|problem|code|function|error)\b(?:[^.\n]|\.(?=\S)){0,60}\b(?:has|have) been (?:\w+ly )?(?:fixed|resolved|corrected|patched|updated|implemented)\b/i,
  /\bI(?:['’]ve| have)? (?:\w+ly )?(?:fixed|patched|corrected|implemented|edited|modified)\b/i,
  new RegExp(`${FILE}(?:[^.\\n]|\\.(?=\\S)){0,40}\\b(?:has|have) been (?:\\w+ly )?(?:created|updated|edited|modified|changed|written|added|deleted)\\b`, 'i'),
  new RegExp(`\\bI(?:['’]ve| have)? (?:\\w+ly )?(?:created|updated|changed|wrote|written|added|deleted)\\b(?:[^.\\n]|\\.(?=\\S)){0,40}${FILE}`, 'i'),
  /\btests? (?:now |all )*pass(?:es|ed)?\b/i,
];

/**
 * What to tell a model that reports finished work when the journal shows it only
 * looked around, or null. One accurate denial in the reply is enough to pass.
 */
export function unbackedClaim(operations, readOnly, reply) {
  const text = String(reply || '');
  if (ADMITS.test(text) || !CLAIMS.some(claim => claim.test(text))) return null;
  if (operations.some(op => op.name !== 'task.todo' && !readOnly.has(op.name) && op.status === 'succeeded')) return null;
  return 'Your reply reports finished work, but no file has been changed and no command has been run in this task. If the work is still to do, do it now with the available tools. If you were describing something that was already there, say that no change was made.';
}

/** The same facts for the owner, shown when a reply still leaves them out. */
export function finishWarning(operations, epoch, readOnly, reply) {
  if (unreportedFailure(operations, epoch, reply)) {
    const last = operations.findLast(op => op.epoch === epoch && op.name === 'process.run' && Number.isInteger(op.result?.exitCode));
    const command = String(last.args?.command || '').replace(/\s+/g, ' ').slice(0, 200);
    return `Check this reply: the last command, \`${command}\`, failed with exit code ${last.result.exitCode}, and the reply does not say so.`;
  }
  return readOnly && unbackedClaim(operations, readOnly, reply) ? 'Check this reply: it reports finished work, but no file was changed and no command was run.' : null;
}
