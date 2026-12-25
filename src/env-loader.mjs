import { promises as fs } from 'node:fs';

/**
 * Load simple KEY=VALUE pairs from a local .env file into process.env
 * without overwriting already-set environment variables.
 */
export async function loadDotEnv(envFile) {
  try {
    const lines = await fs.readFile(envFile, 'utf8');
    for (const raw of lines.split(/\r?\n/)) {
      const m = raw.match(/^\s*([A-Z_][A-Z0-9_]*)=(.*)$/);
      if (m && !(m[1] in process.env)) {
        let v = m[2].trim();
        if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) {
          v = v.slice(1, -1);
        }
        process.env[m[1]] = v;
      }
    }
  } catch {}
}
