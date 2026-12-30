import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import vm from 'node:vm';

const ROOT = path.resolve(import.meta.dirname, '..');

async function loadThemesModule() {
  const src = await fs.readFile(path.join(ROOT, 'public/themes.js'), 'utf8');
  const attrs = {};
  const storage = new Map();
  const rootEl = {
    dataset: attrs,
    style: {},
  };
  const windowObj = {
    innerWidth: 1280,
    innerHeight: 720,
    devicePixelRatio: 1,
    addEventListener() {},
    removeEventListener() {},
    dispatchEvent() {},
    matchMedia: () => ({ matches: false, addEventListener() {} }),
  };
  const gradStub = { addColorStop() {} };
  const ctxProxy = new Proxy({}, {
    get(_target, prop) {
      if (prop === 'createLinearGradient' || prop === 'createRadialGradient') return () => gradStub;
      return () => {};
    },
    set() { return true; },
  });
  const context = {
    window: windowObj,
    document: {
      documentElement: rootEl,
      body: { prepend() {}, appendChild() {} },
      createElement: () => ({
        id: '',
        setAttribute() {},
        after() {},
        getContext: () => ctxProxy,
        style: {},
        width: 0,
        height: 0,
      }),
      getElementById: () => null,
      querySelector: () => null,
      addEventListener() {},
      readyState: 'complete',
    },
    localStorage: {
      getItem: (k) => (storage.has(k) ? storage.get(k) : null),
      setItem: (k, v) => storage.set(k, String(v)),
      removeItem: (k) => storage.delete(k),
    },
    matchMedia: windowObj.matchMedia,
    getComputedStyle: () => ({ getPropertyValue: () => '#111113' }),
    CustomEvent: class CustomEvent {
      constructor(type, init) {
        this.type = type;
        this.detail = init?.detail;
      }
    },
    requestAnimationFrame: () => 0,
    cancelAnimationFrame: () => {},
    performance: { now: () => 0 },
    console,
    Math,
    Date,
    JSON,
    Map,
    Set,
    Array,
    Object,
    String,
    Number,
    Boolean,
    RegExp,
    Error,
    parseInt,
    parseFloat,
  };
  vm.runInNewContext(src, context, { filename: 'public/themes.js' });
  return { api: context.window.G0DThemes, attrs, storage, src };
}

test('pass21: Obsidian (id minimal) is the default dark theme and Absinthe (id obsidian) is Classic', async () => {
  const { api, attrs } = await loadThemesModule();
  assert.ok(api, 'window.G0DThemes should be registered');
  const list = api.list();
  assert.equal(list.length, 12);
  assert.equal(api.matchByQuery('high contrast')?.id, 'contrast');
  assert.ok(list.some((t) => t.id === 'mosaic' && t.name === 'Vintage' && t.badge === 'Retro'), 'Vintage retro OS theme should be listed');
  assert.equal(api.matchByQuery('vintage')?.id, 'mosaic');
  assert.equal(api.matchByQuery('retro')?.id, 'mosaic');
  assert.equal(api.matchByQuery('1995')?.id, 'mosaic');
  assert.equal(list[0].id, 'minimal', 'Obsidian (minimal) should be first');
  assert.equal(list[0].name, 'Obsidian');
  assert.equal(list[0].badge, 'Default', 'Obsidian should carry Default badge');
  assert.equal(api.current()?.id, 'minimal', 'Obsidian (minimal) should be the active default theme');
  assert.equal(attrs.themeSkin, 'minimal');
  assert.equal(attrs.theme, 'dark');

  const absinthe = list.find((t) => t.id === 'obsidian');
  assert.ok(absinthe, 'Absinthe (obsidian) theme should be listed');
  assert.equal(absinthe.name, 'Absinthe');
  assert.equal(absinthe.badge, 'Classic');
  assert.equal(api.matchByQuery('obsidian')?.id, 'minimal');
  assert.equal(api.matchByQuery('absinthe')?.id, 'obsidian');
  assert.equal(api.matchByQuery('sage')?.id, 'obsidian');
});

test('pass21: Vino signature theme exists in JS & CSS with wine-first Cabernet & aubergine palette', async () => {
  const { api, attrs } = await loadThemesModule();
  const css = await fs.readFile(path.join(ROOT, 'public/themes.css'), 'utf8');
  const nocturne = api.list().find((t) => t.id === 'nocturne');
  assert.ok(nocturne, 'Vino (nocturne) theme should be listed');
  assert.equal(nocturne.name, 'Vino');
  assert.equal(nocturne.badge, 'Signature');
  assert.equal(nocturne.base, 'dark');
  assert.match(nocturne.desc, /wine/i);
  assert.match(nocturne.desc, /cabernet/i);
  assert.match(nocturne.desc, /aubergine/i);

  assert.equal(api.matchByQuery('vino')?.id, 'nocturne');
  assert.equal(api.matchByQuery('nocturne')?.id, 'nocturne');
  assert.equal(api.matchByQuery('oxblood')?.id, 'nocturne');
  assert.equal(api.matchByQuery('cabernet')?.id, 'nocturne');

  const applied = api.apply('nocturne', { persist: true, notify: false });
  assert.equal(applied.id, 'nocturne');
  assert.equal(attrs.themeSkin, 'nocturne');

  assert.match(css, /:root\[data-theme-skin="nocturne"\]/);
  assert.match(css, /\.theme-swatch-nocturne\s*\{/);
  assert.doesNotMatch(css, /:root\[data-theme-skin="dragons"\]/, 'standalone dragons CSS skin should be removed');
});

test('pass21: Dragons is consolidated into Vesuvian as an unannounced easter egg with clean description', async () => {
  const { api, attrs, src } = await loadThemesModule();
  const list = api.list();
  assert.equal(list.some((t) => t.id === 'dragons'), false, 'Dragons should not appear as a separate theme card');

  const vesuvian = list.find((t) => t.id === 'volcano');
  assert.ok(vesuvian, 'Vesuvian theme should exist');
  assert.equal(vesuvian.name, 'Caldera');
  assert.doesNotMatch(vesuvian.desc, /plinian/i, 'Vesuvian description must not mention Plinian sparks');
  assert.doesNotMatch(vesuvian.desc, /dragon/i, 'Dragon should remain a hidden easter egg, not spoiled in description');

  // Legacy saved skin or command query for dragons aliases cleanly to volcano
  const applied = api.apply('dragons', { persist: false, notify: false });
  assert.equal(applied.id, 'volcano');
  assert.equal(attrs.themeSkin, 'volcano');
  assert.equal(api.matchByQuery('dragons')?.id, 'volcano');
  assert.equal(api.matchByQuery('dragon')?.id, 'volcano');

  // Verify hidden easter egg dragon renderer exists inside volcano engine
  assert.match(src, /function spawnEasterDragon\(/);
  assert.match(src, /function drawEasterDragon\(/);
});
