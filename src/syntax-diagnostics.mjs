import { execFile } from 'node:child_process';
import path from 'node:path';

export const supportsSyntaxCheck = filePath => ['.json', '.js', '.mjs', '.cjs'].includes(path.extname(filePath).toLowerCase());

export async function checkSyntaxDiagnostics(filePath, content) {
  const ext = path.extname(filePath).toLowerCase();
  if (ext === '.json') {
    try { JSON.parse(content); return null; }
    catch (cause) {
      const msg = String(cause?.message || 'Invalid JSON').slice(0, 400);
      let line = null;
      const lineMatch = msg.match(/line\s+(\d+)/i);
      if (lineMatch) line = Math.max(1, Number(lineMatch[1]));
      else {
        const posMatch = msg.match(/position\s+(\d+)/i);
        if (posMatch) {
          const pos = Number(posMatch[1]);
          if (Number.isFinite(pos) && pos >= 0) line = content.slice(0, pos).split('\n').length;
        }
      }
      return [{ line, message: msg }];
    }
  }
  if (!supportsSyntaxCheck(filePath)) return null;
  // Node 22 can accept malformed ESM when --check guesses a .js file's
  // format. Use an explicit grammar. Plain .js can also be CommonJS.
  const issue = await parseJavaScript(content, ext === '.cjs' ? 'commonjs' : 'module');
  if (issue && ext === '.js' && !await parseJavaScript(content, 'commonjs')) return null;
  return issue;
}

function parseJavaScript(content, format) {
  return new Promise((resolve, reject) => {
    // Parse only reviewed bytes. No imports, inherited preload hooks or project configuration.
    const env = process.platform === 'win32' ? { SystemRoot: process.env.SystemRoot } : {};
    const child = execFile(process.execPath, ['--check', '--input-type=' + format], {
      env, timeout: 2000, maxBuffer: 16384, windowsHide: true,
    }, (err, _stdout, stderr) => {
      if (!err) return resolve(null);
      const message = stderr.match(/^SyntaxError: .+$/m)?.[0];
      if (err.killed || err.signal || !message) return reject(err);
      const line = Number(stderr.match(/^\[stdin\]:(\d+)/m)?.[1]) || null;
      resolve([{ line, message: message.slice(0, 400) }]);
    });
    child.stdin.on('error', reject);
    child.stdin.end(content);
  });
}
