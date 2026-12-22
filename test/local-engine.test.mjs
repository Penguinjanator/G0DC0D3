import test from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { createServer } from 'node:http';
import { createLocalEngineManager, scanLocalGgufModels } from '../src/local-engine.mjs';
import { getLocalInferenceSettings } from '../src/local-inference-policy.mjs';
import { createApp } from '../src/server.mjs';

test('local-engine: scanLocalGgufModels finds LM Studio & G0DM0D3 GGUFs and skips mmproj & secondary shards', async () => {
  const root = await fs.mkdtemp(path.join(tmpdir(), 'g0d-gguf-scan-'));
  const homeDir = path.join(root, 'home');
  const dataDir = path.join(root, 'data');
  try {
    const lmDir = path.join(homeDir, '.lmstudio', 'models', 'bartowski', 'Qwen3-32B');
    const ownDir = path.join(dataDir, 'models');
    await fs.mkdir(lmDir, { recursive: true });
    await fs.mkdir(ownDir, { recursive: true });

    await fs.writeFile(path.join(lmDir, 'Qwen3-32B-Q4_K_M.gguf'), Buffer.alloc(1024));
    await fs.writeFile(path.join(lmDir, 'mmproj-model-f16.gguf'), Buffer.alloc(1024));
    await fs.writeFile(path.join(lmDir, 'model-00002-of-00002.gguf'), Buffer.alloc(1024));
    await fs.writeFile(path.join(ownDir, 'DeepSeek-R1-8B.gguf'), Buffer.alloc(1024));

    const found = await scanLocalGgufModels({ dataDir, homeDir, minBytes: 512 });
    assert.equal(found.length, 2);
    const names = found.map(m => m.fileName).sort();
    assert.deepEqual(names, ['DeepSeek-R1-8B.gguf', 'Qwen3-32B-Q4_K_M.gguf']);
    assert.equal(found.find(m => m.fileName === 'Qwen3-32B-Q4_K_M.gguf')?.source, 'lmstudio');
    assert.equal(found.find(m => m.fileName === 'DeepSeek-R1-8B.gguf')?.source, 'g0dm0d3');
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('local-engine: a full root never hides later installations or double counts 100+ shards', async t => {
  const dir = await fs.mkdtemp(path.join(tmpdir(), 'g0d-library-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const own = path.join(dir, 'models');
  const lm = path.join(dir, '.lmstudio', 'models');
  await fs.mkdir(own);
  await fs.mkdir(lm, { recursive: true });
  for (let n = 0; n < 601; n++) await fs.writeFile(path.join(own, `other-${n}.txt`), '');
  const pad = n => String(n).padStart(5, '0');
  for (const parts of [2, 99, 100, 128]) {
    for (let i = 1; i <= parts; i++) {
      await fs.writeFile(path.join(lm, `model-${pad(i)}-of-${pad(parts)}.gguf`), 'x');
    }
  }
  const single = path.join(lm, 'single.gguf');
  await fs.writeFile(single, 'x');
  const files = await scanLocalGgufModels({ dataDir: dir, homeDir: dir, minBytes: 1 });
  assert.equal(files.length, 5);
  assert.ok(files.every(m => m.source === 'lmstudio' && (m.filePath === single || m.fileName.includes('-00001-of-'))));
  await fs.truncate(single, 50 * 1024 * 1024);
  const manager = createLocalEngineManager({ dataDir: dir, homeDir: dir });
  t.after(() => manager.close());
  const status = await manager.getStatus();
  assert.equal(status.ggufScanPartial, true);
  assert.equal(status.ggufModels[0].filePath, single);
  assert.equal((await manager.getStatus()).ggufScanPartial, true);
  await fs.unlink(path.join(own, 'other-600.txt'));
  assert.equal((await manager.getStatus({ refresh: true })).ggufScanPartial, false);
});

test('local-engine: discovery is bounded, file budgets and disabled state are enforced', async () => {
  const dir = await fs.mkdtemp(path.join(tmpdir(), 'g0d-engine-boundaries-'));
  let enabled = true;
  const modelPath = path.join(dir, 'models', 'oversized.gguf');
  const mgr = createLocalEngineManager({
    dataDir: dir,
    homeDir: dir,
    maxModelBytes: 64,
    getEnabled: () => enabled,
  });
  try {
    const empty = await mgr.getStatus();
    assert.equal(empty.enabled, true);
    assert.equal(empty.limits.maxModelBytes, 64);
    assert.equal(empty.limits.maxLoadedModels, 1);

    await fs.mkdir(path.dirname(modelPath), { recursive: true });
    await fs.writeFile(modelPath, Buffer.alloc(64));
    await fs.truncate(modelPath, 50 * 1024 * 1024);
    // A forced rescan discovers the file once; ordinary status uses that cache.
    assert.equal((await mgr.getStatus()).ggufModels.length, 0);
    const available = await mgr.getStatus({ refresh: true });
    assert.equal(available.ggufModels.length, 1);
    assert.equal(available.ggufModels[0].withinResourceBudget, false);
    assert.equal((await mgr.getStatus()).ggufModels.length, 1);
    await assert.rejects(() => mgr.start({ modelPath }), err => err.code === 'MODEL_RESOURCE_LIMIT');

    const firstShard = path.join(path.dirname(modelPath), 'split-00001-of-00002.gguf');
    await fs.writeFile(firstShard, Buffer.alloc(40));
    await assert.rejects(() => mgr.start({ modelPath: firstShard }), err => err.code === 'INVALID_MODEL_SHARDS');
    await fs.writeFile(firstShard.replace('00001', '00002'), Buffer.alloc(40));
    await assert.rejects(() => mgr.start({ modelPath: firstShard }), err => err.code === 'MODEL_RESOURCE_LIMIT');

    enabled = false;
    const disabled = await mgr.getStatus({ refresh: true });
    assert.equal(disabled.enabled, false);
    assert.equal(disabled.ggufModels.length, 0);
    assert.equal(disabled.limits.maxModelBytes, 64);
    await assert.rejects(() => mgr.start({ modelPath }), err => err.code === 'LOCAL_INFERENCE_DISABLED');
    await assert.rejects(() => mgr.startHuggingFace({ ref: 'example/test-GGUF' }), err => err.code === 'LOCAL_INFERENCE_DISABLED');
    await assert.rejects(() => mgr.installEngine(), err => err.code === 'LOCAL_INFERENCE_DISABLED');
  } finally {
    await mgr.stop();
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('local-engine: discovery budgets complete shard sets and isolates incomplete models', async () => {
  const dir = await fs.mkdtemp(path.join(tmpdir(), 'g0d-engine-shard-budgets-'));
  const mib = 1024 ** 2;
  const modelsDir = path.join(dir, 'models');
  const mgr = createLocalEngineManager({ dataDir: dir, homeDir: dir, maxModelBytes: 125 * mib,
    detectEngineBinary: () => null, detectHomebrew: () => null });
  const writeModel = async (name, size) => {
    const filePath = path.join(modelsDir, name);
    await fs.writeFile(filePath, 'GGUF');
    await fs.truncate(filePath, size);
    return filePath;
  };
  try {
    await fs.mkdir(modelsDir);
    const first = {};
    for (const [name, count, present] of [['complete', 2, 2], ['oversized', 4, 4], ['incomplete', 2, 1]]) {
      for (let i = 1; i <= present; i++) {
        const filePath = await writeModel(`${name}-${String(i).padStart(5, '0')}-of-${String(count).padStart(5, '0')}.gguf`, 50 * mib);
        if (i === 1) first[name] = filePath;
      }
    }
    const single = await writeModel('single.gguf', 125 * mib);
    const status = await mgr.getStatus();
    assert.equal(status.ggufModels.length, 4);
    const byPath = new Map(status.ggufModels.map(model => [model.filePath, model]));
    assert.equal(byPath.get(first.complete).sizeBytes, 100 * mib);
    assert.equal(byPath.get(first.complete).withinResourceBudget, true);
    assert.equal(byPath.get(first.oversized).sizeBytes, 200 * mib);
    assert.equal(byPath.get(first.oversized).sizeGb, 0.2);
    assert.equal(byPath.get(first.oversized).withinResourceBudget, false);
    assert.equal(byPath.get(single).withinResourceBudget, true);
    assert.equal(byPath.get(first.incomplete).sizeBytes, null);
    assert.equal(byPath.get(first.incomplete).withinResourceBudget, false);
    assert.match(byPath.get(first.incomplete).unavailableReason, /complete model/);
    await assert.rejects(() => mgr.start({ modelPath: first.oversized }), err => err.code === 'MODEL_RESOURCE_LIMIT');
    await assert.rejects(() => mgr.start({ modelPath: first.incomplete }), err => err.code === 'INVALID_MODEL_SHARDS');
    // A forced rescan updates a previously valid set when a later shard disappears.
    await fs.rm(first.complete.replace('00001', '00002'));
    const refreshed = await mgr.getStatus({ refresh: true });
    assert.equal(refreshed.ggufModels.find(model => model.filePath === first.complete).withinResourceBudget, false);
  } finally { await mgr.close(); await fs.rm(dir, { recursive: true, force: true }); }
});

test('local-engine: a newly installed executable is fingerprinted and checked before loading', async () => {
  const dir = await fs.mkdtemp(path.join(tmpdir(), 'g0d-engine-fingerprint-'));
  const binaryPath = path.join(dir, 'bin', 'llama-server');
  const modelPath = path.join(dir, 'models', 'small.gguf');
  const installed = Buffer.from('installed-direct-inference-binary');
  let binaryAvailable = false;
  const upgraded = Buffer.from('replacement-trusted-formula');
  const brewCalls = [];
  const brew = async (_brew, args) => {
    if (args[0] === '--prefix') return { stdout: `${dir}\n` };
    if (args[0] === '--cellar') return { stdout: path.join(dir, 'Cellar', 'llama.cpp') };
    brewCalls.push(args[0]);
    await fs.mkdir(path.dirname(binaryPath), { recursive: true });
    await fs.writeFile(binaryPath, args[0] === 'reinstall' ? upgraded : installed, { mode: 0o755 });
    binaryAvailable = true;
  };
  const mgr = createLocalEngineManager({
    dataDir: dir,
    homeDir: dir,
    maxModelBytes: 512,
    env: { G0D_LLAMA_SERVER: binaryPath },
    detectEngineBinary: () => binaryAvailable ? binaryPath : null,
    detectHomebrew: () => '/test/brew',
    execFileImpl: brew,
  });
  try {
    const status = await mgr.installEngine();
    assert.equal(status.binarySha256, createHash('sha256').update(installed).digest('hex'));
    await fs.mkdir(path.dirname(modelPath), { recursive: true });
    await fs.writeFile(modelPath, Buffer.from('small-model'));
    await fs.writeFile(binaryPath, Buffer.from('tampered-binary-after-install'));
    await assert.rejects(() => mgr.start({ modelPath }), err => err.code === 'ENGINE_BINARY_VERIFICATION_FAILED');
    await assert.rejects(() => mgr.startHuggingFace({ ref: 'example/test-GGUF' }), err => err.code === 'ENGINE_BINARY_VERIFICATION_FAILED');
    let selected = binaryPath;
    const restarted = createLocalEngineManager({
      dataDir: dir, homeDir: dir, detectEngineBinary: () => selected,
      detectHomebrew: () => '/test/brew', execFileImpl: brew,
      spawnImpl: () => assert.fail('Unverified executable must not spawn'),
    });
    const tampered = await restarted.getStatus();
    assert.equal(tampered.binaryInstalled, false);
    assert.equal(tampered.binarySha256, null);
    assert.match(tampered.error, /Managed llama-server changed/);
    await assert.rejects(() => restarted.start({ modelPath }), err => err.code === 'ENGINE_BINARY_VERIFICATION_FAILED');
    await fs.writeFile(binaryPath, installed);
    selected = path.join(dir, 'alternate-server');
    await fs.writeFile(selected, installed, { mode: 0o755 });
    assert.equal(await fs.realpath((await restarted.getStatus()).binaryPath), await fs.realpath(binaryPath));
    await fs.unlink(path.join(dir, 'local-engine-install-receipt.json'));
    const afterDeletion = createLocalEngineManager({ dataDir: dir, homeDir: dir, detectEngineBinary: () => binaryPath,
      spawnImpl: () => assert.fail('Missing receipt must not allow a managed executable to spawn') });
    assert.equal((await afterDeletion.getStatus()).managed, true);
    await assert.rejects(() => afterDeletion.start({ modelPath }), err => err.code === 'ENGINE_BINARY_VERIFICATION_FAILED');
    selected = binaryPath;
    assert.equal((await restarted.installEngine()).binarySha256, createHash('sha256').update(upgraded).digest('hex'));
    assert.deepEqual(brewCalls, ['install', 'reinstall']);
  } finally {
    await mgr.stop();
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('local-engine: stopping cancels installation and startup even after re-enable', async () => {
  const dir = await fs.mkdtemp(path.join(tmpdir(), 'g0d-engine-stop-'));
  let enabled = true;
  let available = false;
  let spawned = 0;
  let signal;
  let release;
  let markInstalling;
  const installing = new Promise(resolve => { markInstalling = resolve; });
  const hold = new Promise(resolve => { release = resolve; });
  const binaryPath = path.join(dir, 'bin', 'llama-server');
  const modelPath = path.join(dir, 'models', 'model.gguf');
  const mgr = createLocalEngineManager({
    dataDir: dir, homeDir: dir,
    getEnabled: () => enabled,
    detectHomebrew: () => '/test/brew',
    detectEngineBinary: () => available ? binaryPath : null,
    execFileImpl: async (_binary, args, options) => {
      if (args[0] === '--prefix') return { stdout: `${dir}\n` };
      if (args[0] === '--cellar') return { stdout: path.join(dir, 'Cellar', 'llama.cpp') };
      signal = options.signal;
      await fs.mkdir(path.dirname(binaryPath), { recursive: true });
      await fs.writeFile(binaryPath, 'formula-installed', { mode: 0o755 });
      // A valid prior receipt must not override the outstanding install marker.
      await fs.writeFile(path.join(dir, 'local-engine-install-receipt.json'), JSON.stringify({
        path: await fs.realpath(binaryPath), sha256: createHash('sha256').update('formula-installed').digest('hex'),
      }));
      available = true;
      markInstalling();
      await hold;
    },
    spawnImpl: () => { spawned += 1; throw new Error('Unexpected process launch'); },
  });
  try {
    await fs.mkdir(path.dirname(modelPath), { recursive: true });
    await fs.writeFile(modelPath, 'model fixture');
    const starting = mgr.start({ modelPath });
    const rejected = assert.rejects(starting, err => err.code === 'ENGINE_INSTALL_CANCELLED');
    await installing;
    // Brew has already exposed the binary, but has not completed the trust transition.
    await assert.rejects(() => mgr.startHuggingFace({ ref: 'example/test-GGUF' }), err => err.code === 'ENGINE_STARTING');
    enabled = false;
    const stopping = mgr.stop();
    assert.equal(signal.aborted, true);
    enabled = true;
    release();
    await rejected;
    assert.equal((await stopping).running, false);
    await assert.rejects(() => mgr.start({ modelPath }), err => err.code === 'ENGINE_BINARY_VERIFICATION_FAILED');
    const restarted = createLocalEngineManager({dataDir: dir, homeDir: dir, detectEngineBinary: () => binaryPath,
      spawnImpl: () => assert.fail('Interrupted install must not spawn after restart')});
    await assert.rejects(() => restarted.start({ modelPath }), err => err.code === 'ENGINE_BINARY_VERIFICATION_FAILED');
    assert.equal(spawned, 0);
  } finally {
    release();
    await mgr.stop();
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('local-engine: failed first install keeps managed trust but a pinned external engine works in Local-Only', async t => {
  const dir = await fs.mkdtemp(path.join(tmpdir(), 'g0d-engine-external-recovery-'));
  const modelPath = path.join(dir, 'models', 'model.gguf');
  const partial = path.join(dir, 'bin', 'llama-server');
  const external = path.join(dir, 'external-llama-server');
  const detected = () => partial;
  let onBrew, resumeBrew, installed = false;
  const brewStarted = new Promise(resolve => { onBrew = resolve; });
  const hold = new Promise(resolve => { resumeBrew = resolve; });
  const first = createLocalEngineManager({dataDir: dir, homeDir: dir, env: {},
    detectEngineBinary: () => installed ? partial : null, detectHomebrew: () => '/test/brew',
    async execFileImpl(_program, args) {
      if (args[0] === '--prefix') return { stdout: dir };
      assert.deepEqual(args, ['install', 'llama.cpp']);
      await fs.mkdir(path.dirname(partial), { recursive: true });
      await fs.writeFile(partial, 'partial install', { mode: 0o755 });
      installed = true;
      onBrew();
      await hold;
      throw new Error('Fixture package manager failure');
    },
    spawnImpl: () => assert.fail('Installing binary must not spawn'),
  });
  try {
    await fs.mkdir(path.dirname(modelPath), { recursive: true });
    await fs.writeFile(modelPath, 'model fixture');
    const failed = assert.rejects(first.installEngine(), err => err.code === 'ENGINE_INSTALL_FAILED');
    await brewStarted;
    await assert.rejects(() => first.start({ modelPath }), err => err.code === 'ENGINE_INSTALLING');
    resumeBrew();
    await failed;

    const digest = createHash('sha256').update('separate executable').digest('hex');
    await fs.writeFile(external, 'separate executable', { mode: 0o755 });
    const spawnReached = new Error('Fixture reached the verified external spawn');
    const realExternal = await fs.realpath(external);
    const base = { dataDir: dir, homeDir: dir, detectEngineBinary: detected, detectHomebrew: () => null,
      getPrivacy: () => ({ localOnly: true }), spawnImpl(bin) {
        assert.equal(bin, realExternal);
        throw spawnReached;
      } };
    const partialDigest = createHash('sha256').update('partial install').digest('hex');
    const symlink = path.join(dir, 'partial-symlink');
    const hardlink = path.join(dir, 'partial-hardlink');
    await fs.symlink(partial, symlink);
    await fs.link(partial, hardlink);
    for (const alias of [partial, symlink, hardlink]) {
      const rejected = createLocalEngineManager({ ...base, getPrivacy: () => ({}),
        env: { G0D_LLAMA_SERVER: alias, G0D_LLAMA_SERVER_SHA256: partialDigest } });
      assert.equal((await rejected.getStatus()).binaryInstalled, false);
      await assert.rejects(() => rejected.start({ modelPath }), { code: 'ENGINE_BINARY_VERIFICATION_FAILED' });
      await assert.rejects(() => rejected.startHuggingFace({ ref: 'example/test-GGUF' }), { code: 'ENGINE_BINARY_VERIFICATION_FAILED' });
    }
    const pendingPath = path.join(dir, 'local-engine-install-pending');
    const recordedPending = await fs.readFile(pendingPath, 'utf8');
    assert.equal(recordedPending, partial);
    await fs.writeFile(pendingPath, '');
    const unknown = createLocalEngineManager({ ...base, env: { G0D_LLAMA_SERVER: external, G0D_LLAMA_SERVER_SHA256: digest } });
    await assert.rejects(() => unknown.start({ modelPath }), { code: 'ENGINE_BINARY_VERIFICATION_FAILED' });
    await fs.writeFile(pendingPath, recordedPending);
    const noOverride = createLocalEngineManager({ ...base, env: {} });
    const recovery = await noOverride.getStatus();
    assert.equal(recovery.canAutoInstallEngine, false);
    assert.match(recovery.error, /connect another local provider/);
    await assert.rejects(() => noOverride.start({ modelPath }), err => err.code === 'ENGINE_BINARY_VERIFICATION_FAILED');
    const unpinned = createLocalEngineManager({ ...base, env: { G0D_LLAMA_SERVER: external } });
    assert.match((await unpinned.getStatus()).error, /G0D_LLAMA_SERVER_SHA256/);
    await assert.rejects(() => unpinned.start({ modelPath }), err => err.code === 'ENGINE_BINARY_VERIFICATION_FAILED');
    const pinned = createLocalEngineManager({ ...base, env: { G0D_LLAMA_SERVER: external, G0D_LLAMA_SERVER_SHA256: digest } });
    const originalOpen = fs.open;
    let binaryReads = 0;
    t.mock.method(fs, 'open', (...args) => {
      if (args[0] === realExternal) binaryReads++;
      return originalOpen(...args);
    });
    assert.equal((await pinned.getStatus()).binaryPath, realExternal);
    assert.equal((await pinned.getStatus()).externalOverride, true);
    assert.equal(binaryReads, 1, 'polls reuse the unchanged verified file identity');
    await assert.rejects(() => pinned.start({ modelPath }), err => err === spawnReached);
    assert.equal(binaryReads, 2, 'launch always re-verifies independently of a status hit');
    await fs.access(path.join(dir, 'local-engine-install-pending'));

    // An explicit, independently pinned override also takes precedence over a valid receipt.
    await fs.unlink(path.join(dir, 'local-engine-install-pending'));
    await fs.writeFile(path.join(dir, 'local-engine-install-receipt.json'), JSON.stringify({
      path: await fs.realpath(partial), sha256: createHash('sha256').update('partial install').digest('hex'),
    }));
    // Distinct Windows file IDs can round to the same Number. Simulate that on every OS.
    const managedPath = await fs.realpath(partial);
    const stat = fs.stat;
    const mockStat = t.mock.method(fs, 'stat', async (file, options) => {
      const info = await stat(file, options);
      if (file === managedPath || file === realExternal) {
        const id = file === managedPath ? 2n ** 54n : 2n ** 54n + 1n;
        info.ino = options?.bigint ? id : Number(id);
      }
      return info;
    });
    assert.equal((await pinned.getStatus()).binaryPath, realExternal);
    await assert.rejects(() => pinned.start({ modelPath }), err => err === spawnReached);
    mockStat.mock.restore();
    assert.equal((await pinned.getStatus()).binaryPath, realExternal);
    const receiptPath = path.join(dir, 'local-engine-install-receipt.json');
    const validReceipt = await fs.readFile(receiptPath);
    await fs.writeFile(receiptPath, '{not json');
    await fs.writeFile(path.join(dir, 'local-engine-install-pending'), '');
    const alias = path.join(dir, 'managed-alias');
    await fs.link(partial, alias);
    const pinnedAlias = createLocalEngineManager({ ...base, env: { G0D_LLAMA_SERVER: alias,
      G0D_LLAMA_SERVER_SHA256: createHash('sha256').update('partial install').digest('hex') } });
    for (const engine of [noOverride, pinned, pinnedAlias]) {
      const unavailable = await engine.getStatus();
      assert.equal(unavailable.binaryInstalled, false);
      assert.match(unavailable.error, /receipt could not be verified/);
      await assert.rejects(() => engine.start({ modelPath }), err => err.code === 'ENGINE_BINARY_VERIFICATION_FAILED');
    }
    await assert.rejects(() => createLocalEngineManager({ ...base, getPrivacy: () => ({}),
      env: { G0D_LLAMA_SERVER: alias, G0D_LLAMA_SERVER_SHA256: createHash('sha256').update('partial install').digest('hex') },
    }).startHuggingFace({ ref: 'example/test-GGUF' }), err => err.code === 'ENGINE_BINARY_VERIFICATION_FAILED');
    assert.equal(await fs.readFile(receiptPath, 'utf8'), '{not json');
    await fs.writeFile(receiptPath, validReceipt);
    await fs.unlink(path.join(dir, 'local-engine-install-pending'));

    await fs.writeFile(external, 'changed external binary');
    const invalid = await pinned.getStatus();
    assert.equal(invalid.binaryInstalled, false);
    assert.equal(invalid.binaryPath, null);
    assert.equal(invalid.binarySha256, null);
    assert.match(invalid.error, /does not match G0D_LLAMA_SERVER_SHA256/);
    await assert.rejects(() => pinned.start({ modelPath }), err => err.code === 'ENGINE_BINARY_VERIFICATION_FAILED');
  } finally {
    resumeBrew();
    await first.stop();
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('local-engine: a first Homebrew failure before the executable exists permits a distinct pinned override', async () => {
  const dir = await fs.mkdtemp(path.join(tmpdir(), 'g0d-engine-missing-formula-'));
  const modelPath = path.join(dir, 'models', 'test.gguf');
  const formula = path.join(dir, 'bin', 'llama-server');
  const external = path.join(dir, 'external');
  const alias = path.join(dir, 'formula-hardlink');
  const rack = path.join(dir, 'Cellar', 'llama.cpp');
  const keg = path.join(rack, '1.0', 'bin', 'llama-server');
  const pendingMarker = path.join(dir, 'local-engine-install-pending');
  const digest = bytes => createHash('sha256').update(bytes).digest('hex');
  const spawnReached = new Error('Fixture reached the separate pinned executable');
  const install = createLocalEngineManager({ dataDir: dir, homeDir: dir, env: {},
    detectEngineBinary: () => null, detectHomebrew: () => '/test/brew',
    async execFileImpl(_brew, args) {
      if (args[0] === '--prefix') return { stdout: dir };
      if (args[0] === '--cellar') return { stdout: rack };
      assert.deepEqual(args, ['install', 'llama.cpp']);
      throw Object.assign(new Error('Fixture brew failed before writing any executable'), { code: 1 });
    },
  });
  const base = {dataDir: dir, homeDir: dir, detectHomebrew: () => null, detectEngineBinary: () => null};
  try {
    await fs.mkdir(path.dirname(modelPath), { recursive: true });
    await fs.writeFile(modelPath, 'model fixture');
    await assert.rejects(() => install.start({ modelPath }), { code: 'ENGINE_INSTALL_FAILED' });
    await assert.rejects(() => fs.lstat(formula), { code: 'ENOENT' });
    await fs.writeFile(external, 'external engine', { mode: 0o755 });
    const realExternal = await fs.realpath(external);
    const restarted = createLocalEngineManager({ ...base, getPrivacy: () => ({ localOnly: true }),
      env: { G0D_LLAMA_SERVER: external, G0D_LLAMA_SERVER_SHA256: digest('external engine') },
      spawnImpl(binary) { assert.equal(binary, realExternal); throw spawnReached; },
    });
    assert.equal((await restarted.getStatus()).binaryPath, realExternal);
    await assert.rejects(() => restarted.start({ modelPath }), err => err === spawnReached);
    const online = createLocalEngineManager({ ...base, env: { G0D_LLAMA_SERVER: external,
      G0D_LLAMA_SERVER_SHA256: digest('external engine') },
    spawnImpl(binary) { assert.equal(binary, realExternal); throw spawnReached; } });
    await assert.rejects(() => online.startHuggingFace({ ref: 'example/test-GGUF' }), err => err === spawnReached);
    const recorded = await fs.readFile(pendingMarker, 'utf8');
    for (const invalid of [recorded.replace('missing-', 'unknown-'),
      recorded.slice(0, recorded.lastIndexOf('\n')), `${recorded}${path.sep}`,
      Buffer.from(recorded.replace('Cellar', 'Cell\xffar'), 'latin1')]) {
      await fs.writeFile(pendingMarker, invalid);
      assert.equal((await restarted.getStatus()).binaryInstalled, false);
    }
    await fs.writeFile(pendingMarker, recorded);
    await fs.symlink(path.join(dir, 'missing-parent'), path.dirname(formula));
    assert.equal((await restarted.getStatus()).binaryInstalled, false);
    await fs.unlink(path.dirname(formula));
    await fs.mkdir(path.dirname(keg), { recursive: true });
    await fs.writeFile(keg, 'unlinked managed engine', { mode: 0o755 });
    const kegSymlink = path.join(dir, 'keg-symlink');
    const kegHardlink = path.join(dir, 'keg-hardlink');
    await fs.symlink(keg, kegSymlink);
    await fs.link(keg, kegHardlink);
    await assert.rejects(() => fs.lstat(formula), { code: 'ENOENT' });
    for (const binaryPath of [keg, kegSymlink, kegHardlink]) {
      const unavailable = createLocalEngineManager({ ...base, env: { G0D_LLAMA_SERVER: binaryPath,
        G0D_LLAMA_SERVER_SHA256: digest('unlinked managed engine') },
      spawnImpl: () => assert.fail('An unlinked managed keg cannot be an external override') });
      assert.equal((await unavailable.getStatus()).binaryInstalled, false);
      await assert.rejects(() => unavailable.start({ modelPath }), { code: 'ENGINE_BINARY_VERIFICATION_FAILED' });
      await assert.rejects(() => unavailable.startHuggingFace({ ref: 'example/test-GGUF' }), { code: 'ENGINE_BINARY_VERIFICATION_FAILED' });
    }
    // The missing outcome does not apply once the formula entry appears.
    await fs.mkdir(path.dirname(formula), { recursive: true });
    await fs.writeFile(formula, 'partial engine', { mode: 0o755 });
    await fs.link(formula, alias);
    const partial = createLocalEngineManager({ ...base,
      env: { G0D_LLAMA_SERVER: alias, G0D_LLAMA_SERVER_SHA256: digest('partial engine') },
      spawnImpl: () => assert.fail('An alias of the managed executable must not start'),
    });
    assert.equal((await partial.getStatus()).binaryInstalled, false);
    await assert.rejects(() => partial.start({ modelPath }), { code: 'ENGINE_BINARY_VERIFICATION_FAILED' });
    await assert.rejects(() => partial.startHuggingFace({ ref: 'example/test-GGUF' }), { code: 'ENGINE_BINARY_VERIFICATION_FAILED' });
  } finally {
    await install.stop();
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('local-engine: uncertain first Homebrew failures never record missing managed state', async t => {
  for (const [scenario, failure] of Object.entries({
    'timeout': { code: 1, killed: true, signal: null },
    'buffer overflow': { code: 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' },
    'interrupt exit': { code: 130 },
    'spawn failure': { code: 'ENOENT' },
    'abort at absence check': { code: 1 },
    'unlinked keg at failure': { code: 1 },
  })) await t.test(scenario, async st => {
    const dir = await fs.mkdtemp(path.join(tmpdir(), 'g0d-engine-first-failure-'));
    const formula = path.join(dir, 'opt', 'llama.cpp', 'bin', 'llama-server');
    const rack = path.join(dir, 'Cellar', 'llama.cpp');
    let stopPromise;
    const mgr = createLocalEngineManager({ dataDir: dir, homeDir: dir, env: {},
      detectEngineBinary: () => null, detectHomebrew: () => '/test/brew',
      async execFileImpl(_brew, args) {
        if (args[0] === '--prefix') return { stdout: path.dirname(path.dirname(formula)) };
        if (args[0] === '--cellar') return { stdout: rack };
        if (scenario === 'unlinked keg at failure') {
          const bin = path.join(rack, '1.0', 'bin');
          await fs.mkdir(bin, { recursive: true });
          await fs.writeFile(path.join(bin, 'llama-server'), 'fixture', { mode: 0o755 });
        }
        if (scenario === 'abort at absence check') {
          const originalLstat = fs.lstat;
          st.mock.method(fs, 'lstat', (target, ...rest) => {
            if (target === formula && !stopPromise) stopPromise = mgr.stop();
            return originalLstat(target, ...rest);
          });
        }
        throw Object.assign(new Error(scenario), failure);
      },
    });
    try {
      await assert.rejects(() => mgr.installEngine(), { code: scenario === 'abort at absence check'
        ? 'ENGINE_INSTALL_CANCELLED' : 'ENGINE_INSTALL_FAILED' });
      await stopPromise;
      assert.equal(await fs.readFile(path.join(dir, 'local-engine-install-pending'), 'utf8'), formula);
    } finally {
      await mgr.stop();
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
});

test('local-engine: a failed cancellation rollback preserves pending verification across restart', async t => {
  const dir = await fs.mkdtemp(path.join(tmpdir(), 'g0d-engine-rollback-'));
  const prefix = path.join(dir, 'opt', 'llama.cpp');
  const formula = path.join(prefix, 'bin', 'llama-server');
  const pendingMarker = path.join(dir, 'local-engine-install-pending');
  const modelPath = path.join(dir, 'models', 'model.gguf');
  const alias = path.join(dir, 'alias');
  const base = { dataDir: dir, homeDir: dir, env: {}, detectEngineBinary: () => null };
  const mgr = createLocalEngineManager({ ...base, detectHomebrew: () => '/test/brew',
    async execFileImpl(_brew, args) {
      if (args[0] === '--prefix') return { stdout: prefix };
      if (args[0] === '--cellar') return { stdout: path.join(dir, 'Cellar', 'llama.cpp') };
      throw Object.assign(new Error('Fixture Homebrew exit'), { code: 1 });
    },
  });
  let renames = 0;
  let stopPromise;
  let rollbackFailures = 0;
  try {
    const rename = fs.rename;
    const writeFile = fs.writeFile;
    t.mock.method(fs, 'rename', async (from, to) => {
      if (to === pendingMarker && ++renames === 2) stopPromise = mgr.stop();
      return rename(from, to);
    });
    t.mock.method(fs, 'writeFile', async (target, ...args) => {
      if (stopPromise && target.startsWith(`${pendingMarker}.`)) {
        rollbackFailures++;
        throw Object.assign(new Error('Fixture rollback ENOSPC'), { code: 'ENOSPC' });
      }
      return writeFile(target, ...args);
    });
    await assert.rejects(() => mgr.installEngine(), { code: 'ENGINE_INSTALL_CANCELLED' });
    await stopPromise;
    assert.equal(rollbackFailures, 1);
    assert.match(await fs.readFile(pendingMarker, 'utf8'), /^missing-formula-and-rack-/);

    await fs.mkdir(path.dirname(formula), { recursive: true });
    await fs.mkdir(path.dirname(modelPath), { recursive: true });
    await fs.writeFile(formula, 'fixture formula', { mode: 0o755 });
    await fs.writeFile(modelPath, 'fixture model');
    await fs.link(formula, alias);
    const pin = createHash('sha256').update('fixture formula').digest('hex');
    for (const binary of [formula, alias]) {
      const restarted = createLocalEngineManager({ ...base,
        env: { G0D_LLAMA_SERVER: binary, G0D_LLAMA_SERVER_SHA256: pin },
        spawnImpl: () => assert.fail('Preserved pending marker must block the unfinished formula') });
      assert.equal((await restarted.getStatus()).binaryInstalled, false);
      await assert.rejects(() => restarted.start({ modelPath }), { code: 'ENGINE_BINARY_VERIFICATION_FAILED' });
      await assert.rejects(() => restarted.startHuggingFace({ ref: 'example/test-GGUF' }), { code: 'ENGINE_BINARY_VERIFICATION_FAILED' });
    }
  } finally {
    t.mock.restoreAll();
    await mgr.stop();
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('local-engine: status preserves a configured external engine launch error', async () => {
  const dir = await fs.mkdtemp(path.join(tmpdir(), 'g0d-external-engine-error-'));
  const modelPath = path.join(dir, 'models', 'model.gguf');
  const binaryPath = path.join(dir, 'external-llama-server');
  const error = 'Fixture external executable failed to start';
  const mgr = createLocalEngineManager({
    dataDir: dir, homeDir: dir, env: { G0D_LLAMA_SERVER: binaryPath },
    spawnImpl() {
      const child = Object.assign(new EventEmitter(), { exitCode: null, signalCode: null });
      queueMicrotask(() => child.emit('error', new Error(error)));
      return child;
    },
  });
  try {
    await fs.mkdir(path.dirname(modelPath), { recursive: true });
    await fs.writeFile(modelPath, 'model fixture');
    await fs.writeFile(binaryPath, 'external executable fixture', { mode: 0o755 });
    assert.equal((await mgr.getStatus()).externalOverride, true);
    await assert.rejects(() => mgr.start({ modelPath }), err => err.code === 'ENGINE_START_FAILED' && err.message === error);
    const status = await mgr.getStatus();
    assert.equal(status.externalOverride, true);
    assert.equal(status.state, 'error');
    assert.equal(status.error, error);
  } finally {
    await mgr.stop();
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('local-engine: late managed state does not authorize an unpinned override', async () => {
  const dir = await fs.mkdtemp(path.join(tmpdir(), 'g0d-engine-late-receipt-'));
  const modelPath = path.join(dir, 'models', 'model.gguf');
  const binaryPath = path.join(dir, 'external-llama-server');
  const receiptPath = path.join(dir, 'local-engine-install-receipt.json');
  const mgr = createLocalEngineManager({ dataDir: dir, homeDir: dir,
    env: { get G0D_LLAMA_SERVER() { writeFileSync(receiptPath, '{}'); return binaryPath; } },
    spawnImpl: () => assert.fail('A late managed receipt must not allow an unpinned spawn'),
  });
  try {
    await fs.mkdir(path.dirname(modelPath), { recursive: true });
    await fs.writeFile(modelPath, 'model fixture');
    await fs.writeFile(binaryPath, 'executable fixture', { mode: 0o755 });
    await assert.rejects(() => mgr.start({ modelPath }), err => err.code === 'ENGINE_BINARY_VERIFICATION_FAILED' && /appeared during selection/.test(err.message));
  } finally {
    await mgr.stop();
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('local-engine: failed managed marker backfill returns an actionable verification error', async t => {
  const dir = await fs.mkdtemp(path.join(tmpdir(), 'g0d-engine-marker-error-'));
  const modelPath = path.join(dir, 'models', 'model.gguf');
  const binaryPath = path.join(dir, 'managed-llama-server');
  const mgr = createLocalEngineManager({ dataDir: dir, homeDir: dir, env: {},
    spawnImpl: () => assert.fail('A failed managed marker write must not allow spawn'),
  });
  try {
    await fs.mkdir(path.dirname(modelPath), { recursive: true });
    await fs.writeFile(modelPath, 'model fixture');
    await fs.writeFile(binaryPath, 'executable fixture', { mode: 0o755 });
    await fs.writeFile(path.join(dir, 'local-engine-install-receipt.json'), JSON.stringify({
      path: await fs.realpath(binaryPath), sha256: createHash('sha256').update('executable fixture').digest('hex'),
    }));
    const originalWrite = fs.writeFile;
    t.mock.method(fs, 'writeFile', (...args) => {
      if (args[0] === path.join(dir, 'local-engine-managed')) throw Object.assign(new Error(`EACCES ${dir}`), { code: 'EACCES' });
      return originalWrite(...args);
    });
    assert.equal((await mgr.getStatus()).binaryInstalled, true);
    await assert.rejects(() => mgr.start({ modelPath }), err => err.status === 409 &&
      err.code === 'ENGINE_BINARY_VERIFICATION_FAILED' && /Restore write access/.test(err.message) && !err.message.includes(dir));
    t.mock.restoreAll();
    await fs.writeFile(binaryPath, 'changed managed executable');
    await assert.rejects(() => mgr.start({ modelPath }), err => err.code === 'ENGINE_BINARY_VERIFICATION_FAILED' && /Managed llama-server changed/.test(err.message));
    await fs.access(path.join(dir, 'local-engine-managed'));
    await fs.unlink(path.join(dir, 'local-engine-install-receipt.json'));
    const restarted = createLocalEngineManager({ dataDir: dir, homeDir: dir, env: {}, detectEngineBinary: () => binaryPath,
      spawnImpl: () => assert.fail('A lost legacy receipt must not resume unpinned discovery') });
    await assert.rejects(() => restarted.start({ modelPath }), { code: 'ENGINE_BINARY_VERIFICATION_FAILED' });
  } finally {
    await mgr.stop();
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('local-engine: missing Homebrew leaves engine stopped without an install error', async () => {
  const mgr = createLocalEngineManager({ homeDir: '', env: {}, detectHomebrew: () => null, detectEngineBinary: () => null });
  await assert.rejects(() => mgr.installEngine(), err => err.code === 'HOMEBREW_NOT_FOUND' && /Ollama/.test(err.message));
  const status = await mgr.getStatus();
  assert.equal(status.state, 'stopped');
  assert.equal(status.error, null);
  assert.equal(status.managed, false);
});

test('local-engine: a failed receipt write never authorizes an installed executable', async () => {
  const dir = await fs.mkdtemp(path.join(tmpdir(), 'g0d-engine-receipt-write-'));
  const receiptPath = path.join(dir, 'local-engine-install-receipt.json');
  const binaryPath = path.join(dir, 'bin', 'llama-server');
  const modelPath = path.join(dir, 'models', 'model.gguf');
  let binaryAvailable = false;
  const options = {
    dataDir: dir, homeDir: dir,
    detectEngineBinary: () => binaryAvailable ? binaryPath : null,
    detectHomebrew: () => '/test/brew',
    async execFileImpl(_program, args) {
      if (args[0] === '--prefix') return { stdout: dir };
      await fs.mkdir(path.dirname(binaryPath), { recursive: true });
      await fs.writeFile(binaryPath, 'installed fixture', { mode: 0o755 });
      binaryAvailable = true;
      await fs.mkdir(receiptPath); // Prevent atomic replacement by the new receipt.
    },
    spawnImpl: () => assert.fail('The binary must not spawn when its receipt could not be persisted'),
  };
  const mgr = createLocalEngineManager(options);
  try {
    await fs.mkdir(path.dirname(modelPath), { recursive: true });
    await fs.writeFile(modelPath, 'model fixture');
    await assert.rejects(() => mgr.installEngine(), err => err.code === 'ENGINE_INSTALL_FAILED');
    assert.equal(binaryAvailable, true);
    await fs.rmdir(receiptPath);
    const restarted = createLocalEngineManager(options);
    await assert.rejects(() => restarted.start({ modelPath }), err => err.code === 'ENGINE_BINARY_VERIFICATION_FAILED');
    await assert.rejects(() => restarted.startHuggingFace({ ref: 'example/test-GGUF' }), err => err.code === 'ENGINE_BINARY_VERIFICATION_FAILED');
  } finally {
    await mgr.stop();
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('local-engine: migrates a legacy symlink receipt, launches both paths on loopback, and unloads when disabled', async () => {
  const dir = await fs.mkdtemp(path.join(tmpdir(), 'g0d-engine-unload-'));
  const modelPath = path.join(dir, 'models', 'model.gguf');
  const binaryPath = path.join(dir, 'llama-server');
  let enabled = true;
  let boot;
  let realModelPath;
  let realBinaryPath;
  const shadowPath = path.join(dir, 'shadow-server');
  const legacyAlias = path.join(dir, 'formula-alias');
  const overrideAlias = path.join(dir, 'configured-alias');
  let kills = 0;
  const registrations = new Set();
  const mgr = createLocalEngineManager({
    dataDir: dir, homeDir: dir, getEnabled: () => enabled, detectEngineBinary: () => path.relative(process.cwd(), shadowPath),
    env: { G0D_LLAMA_SERVER: overrideAlias },
    spawnImpl(binary, args) {
      assert.equal(binary, realBinaryPath);
      const port = Number(args[args.indexOf('--port') + 1]);
      assert.ok(port > 0);
      const source = args[0] === '--model' ? ['--model', realModelPath] : ['-hf', 'example/test-GGUF'];
      const alias = args[0] === '--model' ? 'model' : 'test-GGUF';
      assert.deepEqual(args, [...source, '--host', '127.0.0.1', '--port', String(port), '--ctx-size', '2048', '--gpu-layers', '99', '--jinja', '--alias', alias]);
      boot = createServer((_req, res) => res.end('{"status":"ok"}'));
      boot.listen(port, '127.0.0.1');
      const child = Object.assign(new EventEmitter(), { exitCode: null, signalCode: null, killed: false });
      child.kill = signal => {
        kills++;
        child.killed = true;
        boot.closeAllConnections?.();
        boot.close(() => {
          child.signalCode = signal;
          child.emit('exit', null, signal);
        });
        return true;
      };
      return child;
    },
    localProviders: {
      async register({ baseUrl }) {
        assert.equal(new URL(baseUrl).hostname, '127.0.0.1');
        registrations.add('local-engine');
        return { registered: ['local-engine'] };
      },
      async remove(id) { registrations.delete(id); },
    },
  });
  try {
    await fs.mkdir(path.dirname(modelPath), { recursive: true });
    await fs.writeFile(modelPath, 'model fixture');
    // Temp roots can be aliases, e.g. /var → /private/var on macOS.
    realModelPath = await fs.realpath(modelPath);
    await fs.writeFile(binaryPath, 'executable fixture', { mode: 0o755 });
    realBinaryPath = await fs.realpath(binaryPath);
    await fs.writeFile(shadowPath, 'earlier discovered executable', { mode: 0o755 });
    await fs.symlink(binaryPath, legacyAlias);
    await fs.link(binaryPath, overrideAlias);
    await fs.writeFile(path.join(dir, 'local-engine-install-receipt.json'), JSON.stringify({
      path: legacyAlias, sha256: createHash('sha256').update('executable fixture').digest('hex'),
    }));
    const status = await mgr.getStatus();
    assert.equal(status.externalOverride, false);
    assert.equal(status.binaryPath, legacyAlias);
    await assert.rejects(() => fs.access(path.join(dir, 'local-engine-managed')), { code: 'ENOENT' });
    const pendingPath = path.join(dir, 'local-engine-install-pending');
    await fs.writeFile(pendingPath, '');
    await assert.rejects(() => mgr.start({ modelPath, ctxSize: 2048 }), err => err.code === 'ENGINE_BINARY_VERIFICATION_FAILED');
    await fs.unlink(pendingPath);
    assert.equal((await mgr.start({ modelPath, ctxSize: 2048 })).running, true);
    assert.equal((await fs.stat(path.join(dir, 'local-engine-managed'))).isFile(), true);
    assert.equal((await mgr.startHuggingFace({ ref: 'example/test-GGUF', ctxSize: 2048 })).running, true);
    assert.equal(registrations.size, 1);
    enabled = false;
    const stopped = await mgr.stop();
    assert.equal(stopped.enabled, false);
    assert.equal(stopped.running, false);
    assert.equal(kills, 2);
    assert.equal(boot.listening, false);
    assert.equal(registrations.size, 0);
    await assert.rejects(() => mgr.start({ modelPath }), err => err.code === 'LOCAL_INFERENCE_DISABLED');
  } finally {
    await mgr.stop();
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('local-engine settings: CSRF, persisted disablement, fresh equivalent app, and validation', async () => {
  const dir = await fs.mkdtemp(path.join(tmpdir(), 'g0d-engine-preferences-'));
  const headers = { 'x-g0d-request': '1', 'content-type': 'application/json' };
  let app;
  let baseUrl;
  try {
    app = await createApp({ dataDir: dir, auth: false });
    baseUrl = await app.listen(0);
    const csrf = await fetch(`${baseUrl}/api/local-engine/settings`, { method: 'PATCH', body: JSON.stringify({ enabled: false }) });
    assert.equal(csrf.status, 403);
    assert.equal(getLocalInferenceSettings(app.runtime.store).enabled, true);

    const denied = await fetch(`${baseUrl}/api/local-engine/settings`, { method: 'PATCH', headers, body: JSON.stringify({ enabled: false }) });
    assert.equal(denied.status, 200);
    const deniedJson = await denied.json();
    assert.equal(deniedJson.enabled, false);
    assert.equal(deniedJson.engine.enabled, false);
    assert.equal(getLocalInferenceSettings(app.runtime.store).enabled, false);
    const startDenied = await fetch(`${baseUrl}/api/local-engine/start`, { method: 'POST', headers, body: JSON.stringify({ modelPath: '/etc/passwd.gguf' }) });
    assert.equal(startDenied.status, 403);
    assert.equal((await startDenied.json()).code, 'LOCAL_INFERENCE_DISABLED');

    await app.close();
    app = await createApp({ dataDir: dir, auth: false });
    baseUrl = await app.listen(0);
    const persisted = await (await fetch(`${baseUrl}/api/local-engine/status`)).json();
    assert.equal(persisted.enabled, false);
    const enabled = await fetch(`${baseUrl}/api/local-engine/settings`, { method: 'PATCH', headers, body: JSON.stringify({ enabled: true }) });
    assert.equal(enabled.status, 200);
    assert.equal(getLocalInferenceSettings(app.runtime.store).enabled, true);
    const invalid = await fetch(`${baseUrl}/api/local-engine/settings`, { method: 'PATCH', headers, body: JSON.stringify({ enabled: 'yes' }) });
    assert.equal(invalid.status, 400);
    assert.equal(getLocalInferenceSettings(app.runtime.store).enabled, true);
  } finally {
    await app?.close();
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('local-engine: enforces model root confinement, Local-Only install guard, and HTTP CSRF', async () => {
  const dir = await fs.mkdtemp(path.join(tmpdir(), 'g0d-engine-api-'));
  const mgr = createLocalEngineManager({
    dataDir: dir,
    homeDir: dir,
    getPrivacy: () => ({ localOnly: true }),
  });
  await assert.rejects(
    () => mgr.start({ modelPath: '/etc/passwd' }),
    err => err.code === 'MODEL_PATH_DENIED' && err.status === 403
  );
  // Symlink inside dataDir/models pointing outside allowed roots must also be denied
  const outsideFile = path.join(tmpdir(), `g0d-outside-${Date.now()}.gguf`);
  const modelsDir = path.join(dir, 'models');
  await fs.mkdir(modelsDir, { recursive: true });
  await fs.writeFile(outsideFile, Buffer.alloc(64));
  const evilLink = path.join(modelsDir, 'escape.gguf');
  await fs.symlink(outsideFile, evilLink);
  try {
    await assert.rejects(
      () => mgr.start({ modelPath: evilLink }),
      err => err.code === 'MODEL_PATH_DENIED' && err.status === 403
    );
  } finally {
    await fs.rm(outsideFile, { force: true }).catch(() => {});
  }
  await assert.rejects(
    () => mgr.installEngine(),
    err => err.code === 'PRIVACY_LOCAL_ONLY' && err.status === 403
  );
  await assert.rejects(
    () => mgr.startHuggingFace({ ref: 'example/test-GGUF' }),
    err => err.code === 'PRIVACY_LOCAL_ONLY' && err.status === 403
  );

  const app = await createApp({ dataDir: dir, auth: false });
  const baseUrl = await app.listen(0);
  try {
    const statusRes = await fetch(`${baseUrl}/api/local-engine/status`);
    assert.equal(statusRes.status, 200);
    const statusJson = await statusRes.json();
    assert.equal(typeof statusJson.binaryInstalled, 'boolean');
    assert.ok(Array.isArray(statusJson.ggufModels));

    const csrfRes = await fetch(`${baseUrl}/api/local-engine/start`, {
      method: 'POST',
      body: JSON.stringify({ modelPath: '/etc/passwd' }),
    });
    assert.equal(csrfRes.status, 403);
  } finally {
    await app.close();
    await fs.rm(dir, { recursive: true, force: true });
  }
});
