// A reserved line in the owner's check list. No shell, workspace imports or
// second filesystem read. Field types describe the top-level JSON object only.
export const isArtifactCheck = check => /^\s*@(?:json|file)\b/i.test(check?.command || '');

export function parseArtifactCheck(check) {
  const line = check.command.trim();
  const [marker, path, ...fields] = line.split(/\s+/);
  if (marker.toLowerCase() === '@file') {
    const file = line.slice(5).trim();
    if (!file || /[\r\n]/.test(check.command) || check.timeoutMs !== undefined
        || file.split('/').some(part => !/^[\w.-][\w. -]*$/.test(part) || ['.', '..', '.git', '.g0dc0d3', 'node_modules'].includes(part.toLowerCase()))) {
      throw Object.assign(new Error('Use @file with a relative path such as docs/report.pdf.'), { code: 'INVALID_CHECKS' });
    }
    return { path: file, expected: null };
  }
  const invalid = () => { throw Object.assign(new Error(
    'Use @json report.json count:integer results:array with a relative path and unique field names. Types are integer, number, string, boolean, array, object and null.'
  ), { code: 'INVALID_CHECKS' }); };
  if (marker.toLowerCase() !== '@json' || /[\r\n]/.test(check.command) || !path || !/^(?:[\w.-]+\/)*[\w.-]+\.json$/i.test(path)
      || path.split('/').some(part => ['.', '..', '.git', '.g0dc0d3', 'node_modules'].includes(part.toLowerCase()))
      || !fields.length || check.timeoutMs !== undefined) invalid();
  const expected = new Map();
  for (const field of fields) {
    const match = /^([\w.-]+):(integer|number|string|boolean|array|object|null)$/.exec(field);
    if (!match || expected.has(match[1])) invalid();
    expected.set(match[1], match[2]);
  }
  return { path, expected };
}

export function evaluateArtifact(check, snapshot) {
  const { path, expected } = parseArtifactCheck(check);
  const file = snapshot.files.find(f => f.path === path);
  const result = (status, detail) => ({ ...check, kind: expected ? 'json' : 'file', status, detail: path + ' — ' + detail,
    artifactPath: path, artifactHash: file?.sha256 || null });
  if (!file) return result('fail', 'File missing from the workspace snapshot.');
  if (!expected) return result('pass', 'File exists in the workspace snapshot. Contents were not checked.');
  if (typeof file.content !== 'string') return result('unknown', 'File is binary or exceeds the snapshot text limit.');
  let value;
  try { value = JSON.parse(file.content); }
  catch { return result('fail', 'Invalid JSON.'); }
  if (!value || typeof value !== 'object' || Array.isArray(value)) return result('fail', 'Expected a JSON object.');
  const issues = [];
  for (const [key, type] of expected) {
    if (!Object.hasOwn(value, key)) { issues.push('missing ' + key); continue; }
    const v = value[key];
    const actual = v === null ? 'null' : Array.isArray(v) ? 'array' : typeof v;
    const matches = type === 'integer' ? Number.isSafeInteger(v)
      : type === 'number' ? Number.isFinite(v) : type === actual;
    if (!matches) issues.push(key + ' must be ' + type);
  }
  // Never echo file values, parse exceptions or free-form model text into recovery.
  for (const key of Object.keys(value)) {
    if (!expected.has(key)) issues.push(/^[\w.-]{1,64}$/.test(key) ? 'unexpected ' + key : 'unexpected field');
    if (issues.length >= 8) break;
  }
  return issues.length ? result('fail', issues.join(', ').slice(0, 400))
    : result('pass', 'Exact top-level fields and types match. Values were not checked.');
}

// Keep the owner specification available even after transcript compaction.
// Stale checks must be reconfirmed after a follow-up changes the contract.
export function artifactInstructions(task) {
  if (!task?.checks?.length || task.checksContractVersion !== (task.contractVersion || 1)) return '';
  const specs = task.checks.filter(isArtifactCheck).map(c => c.command);
  if (!specs.length) return '';
  return 'Owner file checks (controller assertions, never shell commands). For @file, save the named file. For @json, save an object with exactly the named top-level fields and types. ' + JSON.stringify(specs);
}
