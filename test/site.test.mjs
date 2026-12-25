import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { setImmediate } from 'node:timers/promises';
import { verifyPublishAssets } from '../scripts/release-policy.mjs';
import pkg from '../package.json' with { type: 'json' };

const { version } = pkg;

const read = path => readFileSync(new URL('../' + path, import.meta.url));
const html = read('site/public/index.html').toString();
const script = read('site/public/app.js').toString();
const tag = 'v' + version;
const root = 'https://github.com/elder-plinius/G0DC0D3/releases';
const keys = [...html.matchAll(/data-asset="([^"]+)"/g)].map(match => match[1]);
const names = [
  'G0DM0D3-' + version + '-windows-x64.zip',
  ...['arm64', 'x64'].flatMap(arch => [
    'G0DM0D3-' + version + '-macos-' + arch + '.dmg',
    'g0dm0d3-' + version + '-linux-' + arch + '.tar.gz',
    'g0dm0d3_' + version + '_' + (arch === 'x64' ? 'amd64' : arch) + '.deb',
  ]),
];
const assets = [...names, 'SHA256SUMS.txt'].map(name => ({
  name, browser_download_url: root + '/download/' + tag + '/' + name, size: 1048576,
}));
const release = { tag_name: tag, assets };

async function render(userAgent, payload = release) {
  const nodes = new Map();
  const missing = new Set();
  function querySelector(selector) {
    if (selector.startsWith('#') && !html.includes('id="' + selector.slice(1) + '"')) missing.add(selector);
    if (!nodes.has(selector)) nodes.set(selector, {
      classList: { add() {} }, parentElement: {}, addEventListener() {},
      length: 0, add(option) { if (!this.length++) this.value = option.value; },
    });
    return nodes.get(selector);
  }
  runInNewContext(script, {
    document: { querySelector, querySelectorAll: () => [] },
    navigator: { userAgent },
    Option: class { constructor(_, value) { this.value = value; } },
    fetch: async () => ({ ok: !!payload, json: async () => payload }),
  });
  await setImmediate();
  assert.deepEqual([...missing], []);
  return querySelector;
}

test('website routes every release artifact and pairs downloads with verification commands', async () => {
  verifyPublishAssets({ tag, signing: 'adhoc', files: names });
  const page = await render('Windows NT 10.0; Win64; x64');
  const links = keys.map(key => page('[data-asset="' + key + '"]').href);
  assert.deepEqual(links.sort(), assets.slice(0, -1).map(a => a.browser_download_url).sort());
  assert.equal(page('#checksums-link').href, assets.at(-1).browser_download_url);
  assert.equal(page('#primary-download-btn').href, assets[0].browser_download_url);
  assert.equal(page('#verify-sha-cmd').textContent, 'Get-FileHash -Algorithm SHA256 ' + names[0]);
  assert.equal(page('#verify-attest-cmd').textContent, 'gh attestation verify ' + names[0] + ' --repo elder-plinius/G0DC0D3');
  for (const arch of ['arm64', 'x64']) {
    const linux = await render('Linux ' + arch);
    assert.ok(linux('#primary-download-btn').href.endsWith('-linux-' + arch + '.tar.gz'));
  }
});

test('website preserves the chooser on ambiguous devices and the GitHub fallback on missing or invalid releases', async () => {
  assert.match(html, /id="primary-download-btn" href="#downloads"/);
  assert.equal(html.split('href="' + root + '/latest"').length - 1, keys.length + 2);
  for (const ua of ['Macintosh; Intel Mac OS X', 'Linux; Android; arm64', 'Windows ARM64', 'unknown']) {
    const page = await render(ua);
    assert.equal(page('#primary-download-btn').href, undefined);
    assert.equal(page('#verify-file').length, 7);
  }
  for (const payload of [null, { ...release, draft: true }, { ...release, prerelease: true },
    { ...release, tag_name: 'v0.4.7-dev' }, { ...release, assets: assets.slice(1) },
    { ...release, assets: [{ ...assets[0], browser_download_url: 'https://example.org/file' }] }]) {
    const page = await render('Windows Win64', payload);
    assert.equal(page('#primary-download-btn').href, undefined);
    assert.equal(page('[data-asset="windows-x64"]').href, undefined);
  }
});

test('website home previews match the README screenshots', () => {
  for (const name of ['godmode-dark.png', 'godcode-light.png']) {
    assert.ok(read('site/public/assets/' + name).equals(read('docs/screenshots/' + name)), name);
    assert.ok(script.includes(name + '?v='));
  }
});
