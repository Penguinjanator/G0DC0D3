#!/usr/bin/env node
// Drift check for GitHub Actions pin inventory (issue #53).
// Every `uses:` reference in .github/workflows/*.yml that pins a full 40-hex SHA
// must be inventoried in ci/toolchain-pins.json with the same ref. Mutable
// (non-SHA) refs fail the check outright per the reviewed policy.
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const workflowsDir = path.join(repoRoot, '.github', 'workflows');
const pinsPath = path.join(repoRoot, 'ci', 'toolchain-pins.json');

const pins = JSON.parse(readFileSync(pinsPath, 'utf8'));
const inventoried = new Map(Object.entries(pins.actions).map(([name, meta]) => [`${name}@${meta.ref}`, meta]));

let failures = 0;
const seen = new Set();
for (const file of readdirSync(workflowsDir).filter(f => f.endsWith('.yml') || f.endsWith('.yaml'))) {
  const text = readFileSync(path.join(workflowsDir, file), 'utf8');
  const usesRe = /uses:\s*([^\s#'"]+)/g;
  let match;
  while ((match = usesRe.exec(text)) !== null) {
    const ref = match[1];
    // Local action references (./path) are repository-owned, not third-party.
    if (ref.startsWith('./') || ref.startsWith('.\\') || ref.startsWith('docker/')) continue;
    const shaMatch = /^([^@]+)@([0-9a-f]{40})$/.exec(ref);
    if (!shaMatch) {
      console.error(`DRIFT ${file}: mutable ref "${ref}" (policy.mutableRefsAllowed=false)`);
      failures++;
      continue;
    }
    seen.add(ref);
    if (!inventoried.has(ref)) {
      console.error(`DRIFT ${file}: "${ref}" is pinned but missing from ci/toolchain-pins.json`);
      failures++;
    }
  }
}

for (const [key, meta] of inventoried) {
  if (!seen.has(key)) {
    console.error(`STALE ci/toolchain-pins.json: "${key}" (${meta.version}) is not referenced by any workflow`);
    failures++;
  }
}

if (failures > 0) {
  console.error(`\ntoolchain pin drift check FAILED with ${failures} finding(s).`);
  console.error('Update ci/toolchain-pins.json (or pin the new ref to a reviewed full SHA) in the same change.');
  process.exit(1);
}
console.log(`toolchain pin drift check OK: ${seen.size} pinned action reference(s) verified against ci/toolchain-pins.json.`);
