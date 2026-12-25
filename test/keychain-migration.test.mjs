import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const exec = promisify(execFile);
test('native reconnect refreshes app trust and credential migration preserves secrets until verified storage', { skip: process.platform !== 'darwin', timeout: 240000 }, async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'g0d-keychain-test-'));
  try {
    const app = path.join(root, 'MigrationFixture.app');
    const binary = path.join(app, 'Contents/MacOS/MigrationFixture');
    const resources = path.join(app, 'Contents/Resources');
    await fs.mkdir(path.dirname(binary), { recursive: true });
    await fs.mkdir(resources);
    await fs.writeFile(path.join(app, 'Contents/Info.plist'), '<?xml version="1.0"?><plist version="1.0"><dict><key>CFBundleIdentifier</key><string>local.g0dc0d3.test.migration</string><key>CFBundleExecutable</key><string>MigrationFixture</string><key>CFBundlePackageType</key><string>APPL</string></dict></plist>');
    const bundledNode = path.join(resources, 'node');
    await fs.copyFile(process.execPath, bundledNode);
    await fs.chmod(bundledNode, 0o755);
    await fs.writeFile(path.join(resources, 'sealed.txt'), 'original');
    // Each fixture deliberately builds with a cold, disposable module cache.
    await exec('xcrun', ['swiftc', '-swift-version', '5', '-module-cache-path', path.join(root, 'modules'), '-framework', 'Security', '-framework', 'IOKit', 'native/ProviderKeychain.swift', 'test/fixtures/provider-keychain-migration.swift', '-o', binary], { timeout: 180000 });
    await exec('codesign', ['--force', '--sign', '-', bundledNode]);
    await exec('codesign', ['--force', '--sign', '-', app]);
    const result = await exec(binary, [root, bundledNode]);
    assert.match(result.stdout, /checks passed/);
    await fs.writeFile(path.join(resources, 'sealed.txt'), 'tampered');
    await exec(binary, ['--expect-invalid-bundle']);
  } finally { await fs.rm(root, { recursive: true, force: true }); }
});
