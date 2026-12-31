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

// The model named a wrong place and then used another one, so the first name is no missing file.
const WRONG_PLACE = new Set(['PATH_IS_FOLDER', 'PATH_DENIED', 'INVALID_TOOL', 'SYMLINK_DENIED', 'EXTRA_DIR_REVOKED', 'EXTRA_DIR_UNAVAILABLE']);
const baseName = file => file.split(/[\\/]/).at(-1);

/**
 * Files whose last save in this run failed, with nothing afterwards that could have changed them.
 * A later command might have, so then nothing is claimed. A save the owner refused is no failure.
 */
function unsavedFiles(operations, epoch, reply) {
  if (ADMITS.test(String(reply || ''))) return [];
  const open = new Map();
  for (const op of operations.filter(op => op.epoch === epoch)) {
    if (op.name === 'process.run' && op.result?.ok !== false) open.clear();
    else if (EDITS.has(op.name) && typeof (op.args?.path ?? op.args?.to) === 'string') {
      const file = (op.args.path ?? op.args.to).replace(/^(?:\.\/)+/, ''), code = op.result?.error?.code;
      if (op.status === 'succeeded') {
        for (const [name, failed] of open) if (baseName(name) === baseName(file) || WRONG_PLACE.has(failed.code)) open.delete(name);
      } else if (['repo.write', 'repo.patch'].includes(op.name) && op.status === 'failed' && code !== 'PERMISSION_DENIED')
        open.set(file, { path: file, code, why: String(op.result?.error?.message || '').replace(/\s+/g, ' ').slice(0, 200) });
    }
  }
  return [...open.values()];
}

/** What to tell a model that is about to finish without saying that a file was not saved, or null. */
export function unreportedSave(operations, epoch, reply) {
  const files = unsavedFiles(operations, epoch, reply);
  return files.length ? `These files were not saved:\n${files.slice(0, 5).map(file => `- ${file.path}${file.why ? `: ${file.why}` : ''}`).join('\n')}\nSave them another way if they are still needed. If they are not, or it cannot be done, say so plainly.` : null;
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
  const unsaved = unsavedFiles(operations, epoch, reply).map(file => file.path);
  if (unsaved.length) return `Check this reply: ${unsaved.slice(0, 3).join(', ')}${unsaved.length > 3 ? ` and ${unsaved.length - 3} more` : ''} could not be saved, and the reply does not say so.`;
  return readOnly && unbackedClaim(operations, readOnly, reply) ? 'Check this reply: it reports finished work, but no file was changed and no command was run.' : null;
}
