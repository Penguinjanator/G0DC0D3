import { checkSyntaxDiagnostics } from '../src/syntax-diagnostics.mjs';

// Narrow checks for the three synthetic smoke fixtures. Keep execution, content
// and parsing distinct in the report. Never run code returned by a model.
export async function contentChecks(task, answer) {
  const text = answer.replace(/[‐‑‒–—]/g, '-').replace(/[`$]|\*{2}/g, '').replace(/[^\S\n]+/g, ' ');
  const checks = [];
  const expect = (label, pattern) => checks.push({ label, pass: pattern.test(text) });
  if (task === 'invoice') {
    expect('claimed 24', /\b24\b/);
    expect('first item calculation', /\b(?:14|2\s*[x×*]\s*7|7\s*[x×*]\s*2)\b/i);
    expect('second item calculation', /\b(?:12|3\s*[x×*]\s*4|4\s*[x×*]\s*3)\b/i);
    expect('sum or corrected total 26', /(?:=|→|\btotal|\bsum|\bcorrect(?:ed)?)[^\d\n]{0,24}26\b/i);
  } else if (task === 'boundary') {
    expect('null or anonymous guard', /null|anonymous|!user|user\?/i);
    expect('admin exception', /admin/i);
    expect('ownership enforced', /owner/i);
    const blocks = [...answer.matchAll(/^[ \t]*```(js|javascript|mjs|cjs)?[ \t]*\r?\n([\s\S]*?)^[ \t]*```[ \t]*\r?$/gim)]
      .filter(([, lang, code]) => lang || /function\s+canAccess\b/.test(code));
    for (const [index, [, lang, code]] of blocks.slice(0, 8).entries()) {
      const label = `JavaScript block ${index + 1} parses`;
      try {
        const issue = await checkSyntaxDiagnostics(lang?.toLowerCase() === 'cjs' ? 'snippet.cjs' : 'snippet.mjs', code);
        checks.push({ label, pass: !issue, line: issue?.[0]?.line });
      } catch {
        checks.push({ label, pass: false, reason: 'Parser unavailable' });
      }
    }
    if (blocks.length > 8) checks.push({ label: 'All snippets checked', pass: false });
  } else if (task === 'setup-ux') {
    expect('retry action', /retry/i);
    expect('unreachable server', /unreachable|connection (?:failure|error)|cannot connect/i);
    expect('empty catalog', /\b(?:empty (?:model|list|catalog)|no models|zero models)\b/i);
    const separateSteps = text.replace(/\bchat[- ]tool\b/gi, '');
    checks.push({ label: 'distinct chat and tool steps', pass: /\bchat\b/i.test(separateSteps) && /\btool\b/i.test(separateSteps) });
    // An HTTP error response proves the server was reachable. Flag only
    // explicit blanket mappings. "Inspect the error" is not such a mapping.
    const blanket = /\bnon-?200\b[^\n.]{0,40}(?:→|->|:|means|show|display|treat as)[^\n.]{0,30}\bunreachable\b/i;
    checks.push({ label: 'No blanket non-200 → unreachable rule', pass: !blanket.test(text) });
  } else throw new Error('Unknown Conclave smoke fixture');
  return checks;
}
