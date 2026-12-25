// Verify the final distributable, including the app INSIDE the DMG. Never launch it.
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, rm, realpath } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { verifyMacAppSignature } from '../src/updates.mjs';

const exec = promisify(execFile);
const dmg = await realpath(process.argv[2]);
if (process.platform !== 'darwin' || !dmg.endsWith('.dmg')) throw new Error('A macOS DMG is required.');
if (!/^[A-Z0-9]{10}$/.test(process.env.APPLE_TEAM_ID || '')) throw new Error('APPLE_TEAM_ID must identify the expected release signer.');
const mount = await mkdtemp(path.join(os.tmpdir(), 'g0d-release-verify-'));
let attached = false;
try {
  await exec('codesign', ['--verify', '--strict', dmg]);
  await exec('xcrun', ['stapler', 'validate', dmg]);
  await exec('spctl', ['--assess', '--type', 'open', '--context', 'context:primary-signature', dmg]);
  await exec('hdiutil', ['attach', '-readonly', '-nobrowse', '-mountpoint', mount, dmg]);
  attached = true;
  const app = path.join(mount, 'G0DM0D3.app');
  await exec('codesign', ['--verify', '--deep', '--strict', app]);
  await exec('xcrun', ['stapler', 'validate', app]);
  const arch = dmg.endsWith('-arm64.dmg') ? 'arm64' : dmg.endsWith('-x64.dmg') ? 'x86_64' : null;
  if (!arch) throw new Error('Unrecognized macOS package architecture.');
  for (const binary of ['MacOS/G0DM0D3', 'Resources/node']) {
    await exec('lipo', [path.join(app, 'Contents', binary), '-verify_arch', arch]);
  }
  const details = await exec('codesign', ['-dvv', app]);
  const identity = verifyMacAppSignature(details.stdout + '\n' + details.stderr, { expectedTeamId: process.env.APPLE_TEAM_ID });
  await exec('spctl', ['--assess', '--type', 'execute', app]);
  console.log(JSON.stringify({ verified: true, asset: path.basename(dmg), teamId: identity.teamId }));
} finally {
  if (attached) await exec('hdiutil', ['detach', mount]);
  await rm(mount, { recursive: true, force: true });
}
