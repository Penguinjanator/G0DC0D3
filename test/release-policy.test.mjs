import test from 'node:test';
import assert from 'node:assert/strict';
import { validateReleasePolicy, macSigningMode, verifyPublishAssets } from '../scripts/release-policy.mjs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';

test('desktop and UI version metadata matches the package version', async () => {
  const read = file => fs.readFile(new URL('../' + file, import.meta.url), 'utf8');
  const { version } = JSON.parse(await read('package.json'));
  for (const [file, marker] of [
    ['src/version.mjs', "let resolved = '" + version + "'"],
    ['native/main.swift', '?? "' + version + '"'],
    ['native/Info.plist', '<key>CFBundleShortVersionString</key><string>' + version + '</string>'],
    ['native/windows/G0DM0D3.csproj', '<Version>' + version + '</Version>'],
    ['public/settings.js', 'id="settings-app-version">v' + version + '</span>'],
    ['README.md', 'source-v' + version + '-']
  ]) assert.ok((await read(file)).includes(marker), file + ' needs version ' + version);
});

test('release policy enforces tag format, prerelease channel isolation, and explicit unsigned opt-in', () => {
  assert.equal(validateReleasePolicy({ tag: 'v0.4.0' }).allowUnsignedMac, false);
  assert.equal(validateReleasePolicy({ tag: 'v0.4.3', allowUnsignedMac: true }).allowUnsignedMac, true);
  assert.throws(() => validateReleasePolicy({ tag: 'v0.4.0-rc.1' }), /stable channel/);
  assert.throws(() => validateReleasePolicy({ tag: 'v0.4.0-dev.1', allowUnsignedMac: true }), /stable channel/);
  assert.equal(validateReleasePolicy({ tag: 'v0.4.0-dev.1', prerelease: true, allowUnsignedMac: true }).prerelease, true);
  assert.throws(() => validateReleasePolicy({ tag: 'not-a-tag' }), /Invalid release tag/);
});

test('preflight selects one signing mode based on the actual inputs', () => {
  const stable = validateReleasePolicy({ tag: 'v1.2.3' });
  const unsignedStable = validateReleasePolicy({ tag: 'v1.2.3', allowUnsignedMac: true });
  const dev = validateReleasePolicy({ tag: 'v1.2.3-dev.1', prerelease: true, allowUnsignedMac: true });
  const signedDev = validateReleasePolicy({ tag: dev.tag, prerelease: true });
  for (const policy of [stable, signedDev, unsignedStable, dev]) {
    assert.equal(macSigningMode(policy, true, true), 'developer-id');
    for (const [cert, notary] of [[false, false], [true, false], [false, true]]) {
      const resolve = () => macSigningMode(policy, cert, notary);
      if (policy.allowUnsignedMac) assert.equal(resolve(), 'adhoc');
      else assert.throws(resolve, cert ? /Refusing to publish an unnotarized build/ : /Refusing to publish an ad-hoc build/);
    }
  }
});

test('release gate rejects an existing tag on a different commit', async t => {
  const cwd = await fs.mkdtemp(path.join(os.tmpdir(), 'g0d-release-policy-'));
  t.after(() => fs.rm(cwd, { recursive: true, force: true }));
  const env = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_AUTHOR_NAME: 'Fixture', GIT_AUTHOR_EMAIL: 'fixture@example.invalid', GIT_COMMITTER_NAME: 'Fixture', GIT_COMMITTER_EMAIL: 'fixture@example.invalid' };
  const git = args => execFileSync('git', ['-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null', ...args], { cwd, env, stdio: 'pipe' });
  git(['init']); git(['commit', '--allow-empty', '-m', 'first']); git(['tag', 'v9.9.9']);
  const script = fileURLToPath(new URL('../scripts/release-policy.mjs', import.meta.url));
  await fs.writeFile(path.join(cwd, 'package.json'), JSON.stringify({ version: '9.9.9' }));
  const output = path.join(cwd, 'out');
  const options = { cwd, env: { ...env, HAS_CERTIFICATE: 'true', HAS_NOTARY: 'true', GITHUB_OUTPUT: output, RAW_INPUT_TAG: 'v9.9.9', PRERELEASE: 'false', ALLOW_UNSIGNED: 'false' }, stdio: 'pipe' };
  assert.match(execFileSync(process.execPath, [script], options).toString(), /developer-id/);
  assert.equal(await fs.readFile(output, 'utf8'), 'version=9.9.9\nmac_signing=developer-id\n');
  assert.throws(() => execFileSync(process.execPath, [script], { ...options, env: { ...options.env, RAW_INPUT_TAG: 'v9.9.8' } }), /does not match package/);
  git(['commit', '--allow-empty', '-m', 'second']);
  assert.throws(() => execFileSync(process.execPath, [script], options), /different commit/);
});

test('publish gate checks the channel and every platform package', () => {
  const files = tag => [
    `G0DM0D3-${tag}-macos-arm64.dmg`, `G0DM0D3-${tag}-macos-x64.dmg`, `G0DM0D3-${tag}-windows-x64.zip`,
    `g0dm0d3-${tag}-linux-arm64.tar.gz`, `g0dm0d3-${tag}-linux-x64.tar.gz`,
    `g0dm0d3_${tag}_amd64.deb`, `g0dm0d3_${tag}_arm64.deb`,
  ];
  const stable = { tag: 'v0.4.3', signing: 'developer-id', prerelease: false, files: files('0.4.3') };
  verifyPublishAssets(stable);
  for (const omitted of stable.files) {
    assert.throws(() => verifyPublishAssets({...stable,files:stable.files.filter(file=>file!==omitted)}), /Missing/);
  }
  verifyPublishAssets({ ...stable, signing: 'adhoc' });
  verifyPublishAssets({ tag: 'v0.4.3-dev.1', signing: 'adhoc', prerelease: true, files: files('0.4.3-dev.1') });
  for (const fields of [{ signing: '' }, { files: files('0.4.1') },
    { files: stable.files.slice(1) }, { files: [...stable.files, 'unexpected.dmg'] }]) {
    assert.throws(() => verifyPublishAssets({ ...stable, ...fields }));
  }
});
