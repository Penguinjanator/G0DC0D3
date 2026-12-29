import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, realpath, mkdir, readFile, writeFile, rm, readdir } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Runtime } from '../src/runtime.mjs';
import { createSessionDirectoryGrant } from '../src/workspace-grants.mjs';
import { transferPermission } from '../src/file-transfer.mjs';
import { matchHooks } from '../src/hooks.mjs';
import { judgeInterruptedOperation } from '../src/overseer.mjs';
import { sha256 } from '../src/broker.mjs';

const bytes = Buffer.from([0, 255, 0, 13, 10, 98, 128]);
const transfer = (name = 'repo.move', from = 'a.bin', to = '@extra/out/b.bin') => ({ id: 'transfer', name, args: { from, to } });
async function fixture(t, { call = transfer(), access = 'rw', rules = [], grant = true } = {}) {
  const root = await realpath(await mkdtemp(path.join(os.homedir(), 'transfer-')));
  const workspace = path.join(root, 'project'), folder = path.join(root, 'output');
  await mkdir(workspace); await mkdir(folder);
  const src = path.join(workspace, 'a.bin'), dst = path.join(folder, 'b.bin');
  await writeFile(src, bytes);
  const extra = await createSessionDirectoryGrant({ dirPath: folder, alias: 'out', access, primaryRoot: workspace });
  let calls = 0;
  const provider = { id:'script', kind:'live', available:true, label:'Script', async turn() {
    if (!calls++) return { type:'tool', calls:[structuredClone(call)] };
    return { type:'message', text:'See the transfer result.', finish:'done' };
  } };
  const runtime = new Runtime({ dataDir: path.join(root,'data'), providers:new Map([[provider.id,provider]]) });
  t.after(async () => { await runtime.close(); await rm(root, { recursive:true, force:true, maxRetries:3 }); });
  const task = await runtime.createTask({ objective:'Transfer the requested file', workspace, workspaceMode:'copy',
    extraDirectories:grant ? [extra] : [], providers:[provider.id], permissionRules:rules, acceptance:{ mode:'owner' } });
  const { id } = task;
  const current = () => runtime.getTask(id);
  const broker = runtime.broker;
  const execute = async (op = call, options = {}) => {
    runtime.store.updateTask(id, x => { x.status = 'running'; return x; });
    return broker.execute(id, op, { epoch: current().epoch, transfer:true, authorize:() => true, ...options });
  };
  const approve = async (decision = 'once') => {
    const { id: approvalId, argsHash } = current().pendingApproval;
    await runtime.resolveApproval(id, { decision, approvalId, argsHash, resume:true });
    while (runtime.runs.has(id)) await new Promise(resolve => setTimeout(resolve, 15));
  };
  return { id, task, current, approve, runtime, src, dst, workspace, folder, execute, broker };
}

test('cross-folder move honors delete approval separately from a folder grant', async t => {
  const call = transfer();
  const f = await fixture(t, { call, grant:false, rules:[{tool:'repo.delete',action:'ask'}] });
  call.args.to = f.dst;
  await f.runtime.run(f.id);
  assert.equal(f.current().pendingApproval?.kind, 'folder_grant');
  await f.approve();
  const approval = f.current().pendingApproval;
  assert.equal(approval?.transfer, true);
  assert.match(approval.reason, /remove the original/);
  assert.ok(approval.target.includes('a.bin') && approval.target.includes('b.bin'));
  assert.ok(existsSync(f.src) && !existsSync(f.dst));
  await f.approve();
  assert.deepEqual(await readFile(f.dst),bytes);
  assert.equal(existsSync(f.src),false);
  assert.equal(f.runtime.getOperations(f.id).filter(o => o.name === 'repo.move' && o.status === 'succeeded').length,1);
});

test('copy reads a read-only grant, preserves binary data and never requests deletion', async t => {
  const call = transfer('repo.copy','@extra/out/b.bin','folder/c.bin');
  const f = await fixture(t,{call, access:'ro',rules:[{tool:'repo.delete',action:'deny'}]});
  await writeFile(f.dst,bytes);
  await f.runtime.run(f.id);
  assert.deepEqual(await readFile(path.join(f.workspace,'folder/c.bin')),bytes);
  assert.deepEqual(await readFile(f.dst),bytes);
  assert.equal(f.current().extraDirectories[0].access,'ro');
});

test('copies respect both path policies, hooks, plan mode and occupied destinations', async t => {
  const call = transfer('repo.copy');
  const f = await fixture(t,{call});
  for (const [tool,pattern] of [['repo.read','a.bin'],['repo.write', '@extra/out/*'],['repo.copy','*b.bin']]) {
    assert.equal((await transferPermission(f.task, call, [{tool,pattern,action:'deny'}])).action,'deny');
  }
  assert.equal(matchHooks([{tool:'repo.copy',pattern:'*b.bin'}],'repo.copy',call.args).length,1);
  assert.equal((await f.execute({...call,id:'unauthorized'},{transfer:false})).error.code,'PERMISSION_DENIED');
  await writeFile(f.dst,'existing');
  assert.equal((await f.execute()).error.code,'PATH_EXISTS');
  assert.equal(await readFile(f.dst,'utf8'),'existing');
  f.runtime.store.updateTask(f.id, x=>{x.planMode=true;return x;});
  await assert.rejects(f.execute({...call,id:'plan'}),{code:'PERMISSION_DENIED'});
});

test('a denied source deletion prevents even the copy step of a move', async t => {
  const f = await fixture(t,{rules:[{tool:'repo.delete',pattern:'a.bin',action:'deny'}]});
  await f.runtime.run(f.id);
  assert.equal(existsSync(f.dst),false);
  assert.deepEqual(await readFile(f.src),bytes);
  assert.ok(f.runtime.getEvents(f.id).some(e => e.type === 'permission.denied'));
});

test('same folder alias and absolute names still use a normal rename, even under a delete rule', async t => {
  const call = transfer('repo.move','@extra/out/b.bin');
  const f = await fixture(t,{call,rules:[{tool:'repo.delete',action:'deny'}]});
  call.args.to = path.join(f.folder,'new.bin');
  await writeFile(f.dst,bytes);
  await f.runtime.run(f.id);
  assert.deepEqual(await readFile(call.args.to),bytes);
  assert.equal(existsSync(f.dst),false);
});

test('a normal copy keeps the original, works with artifacts, and refuses a stale hash', async t => {
  const f = await fixture(t);
  const copy = transfer('repo.copy','a.bin','@artifacts/fixture.bin');
  const stale = { ...copy, id:'stale', args:{...copy.args,expectedHash:'0'.repeat(64)} };
  assert.equal((await f.execute(stale)).error.code,'PREIMAGE_MISMATCH');
  assert.equal((await f.execute(copy)).sha256,sha256(bytes));
  assert.deepEqual(await readFile(f.src),bytes);
  const result = await f.execute({...transfer('repo.move',copy.args.to,'@extra/out/b.bin'),id:'out'});
  assert.equal(result.ok,true,JSON.stringify(result));
  assert.deepEqual(await readFile(f.dst),bytes);
  assert.deepEqual(await readdir(f.folder),['b.bin']);
});

for (const change of ['interruption','destination changed','source changed','grant revoked']) {
  test('keep the original after publication on ' + change, async t => {
    const f = await fixture(t);
    f.broker.faultInjector = async phase => {
      if (phase !== 'after_copy') return;
      if (change === 'interruption') throw new Error('interrupted');
      if (change === 'destination changed') await writeFile(f.dst,'changed');
      if (change === 'source changed') await writeFile(f.src,'changed');
      if (change === 'grant revoked') f.runtime.store.updateTask(f.id,x => { x.extraDirectories=[]; return x; });
    };
    await assert.rejects(f.execute());
    const unresolved = await f.broker.reconcileTask(f.id);
    assert.equal(unresolved.length,1);
    const verdict = await judgeInterruptedOperation({operation:unresolved[0]});
    assert.equal(verdict.resolution,'uncertain');
    assert.deepEqual(await readFile(f.src),change === 'source changed' ? Buffer.from('changed') : bytes);
    assert.deepEqual(await readFile(f.dst),change === 'destination changed' ? Buffer.from('changed') : bytes);
    await assert.rejects(f.execute(),{code:'OUTCOME_UNKNOWN'});
  });
}

for (const name of ['repo.copy','repo.move']) {
  test(name + ' reconciles after a lost final receipt without repeating the effect', async t => {
    const f = await fixture(t,{call:transfer(name)});
    f.broker.faultInjector = async phase => { if (phase === 'after_effect') throw new Error('lost receipt'); };
    await assert.rejects(f.execute(),/lost receipt/);
    assert.deepEqual(await f.broker.reconcileTask(f.id),[]);
    assert.equal((await f.execute()).reconciled,true);
    assert.equal(existsSync(f.src),name === 'repo.copy');
    assert.deepEqual(await readFile(f.dst),bytes);
  });
}

test('a transfer above the old worker limit verifies and removes the original', async t => {
  const f = await fixture(t);
  const large = Buffer.alloc(8 * 1024 * 1024 + 1, 147);
  await writeFile(f.src, large);
  assert.equal((await f.execute()).sha256, sha256(large));
  assert.equal(sha256(await readFile(f.dst)),sha256(large));
  assert.equal(existsSync(f.src),false);
});

test('a changed permission after copying prevents source removal', async t => {
  const f = await fixture(t);
  let allowed = true;
  f.broker.faultInjector = async phase => { if (phase === 'after_copy') allowed = false; };
  await assert.rejects(f.execute(transfer(), { authorize: () => allowed }), {code:'PERMISSION_DENIED'});
  assert.deepEqual(await readFile(f.src),bytes);
  assert.deepEqual(await readFile(f.dst),bytes);
});

test('copy cannot write to a read-only grant or a protected directory', async t => {
  const f = await fixture(t,{access:'ro'});
  assert.equal((await f.execute(transfer('repo.copy'))).error.code,'WORKSPACE_READ_ONLY');
  assert.equal((await f.execute({...transfer('repo.copy','a.bin','.git/config'), id:'protected'})).error.code,'PATH_DENIED');
  assert.equal(existsSync(f.dst),false);
  assert.deepEqual(await readFile(f.src),bytes);
});

test('the original survives a rejected transfer approval', async t => {
  const f = await fixture(t,{rules:[{tool:'repo.delete',action:'ask'}]});
  await f.runtime.run(f.id);
  assert.ok(f.current().pendingApproval?.transfer);
  await f.approve('deny');
  assert.equal(existsSync(f.dst),false);
  assert.deepEqual(await readFile(f.src),bytes);
});

test('a transfer approved for this chat cannot authorize other pairs or bypass later denials', async t => {
  const f = await fixture(t,{rules:[{tool:'repo.delete',action:'ask'}]});
  await f.runtime.run(f.id);
  await f.approve('always');
  assert.deepEqual(await readFile(f.dst),bytes);
  assert.equal(existsSync(f.src),false);
  const rules = f.current().permissionRules;
  const next = transfer('repo.move','other.bin','@extra/out/other.bin');
  assert.equal((await transferPermission(f.current(),next,rules)).action,'ask');
  assert.equal((await transferPermission(f.current(),transfer(),[...rules,{tool:'repo.delete',action:'deny'}])).action,'deny');
});

test('absolute paths do not evade an alias-specific destination denial', async t => {
  const f = await fixture(t);
  const call = transfer('repo.copy','a.bin',f.dst);
  for (const tool of ['repo.copy', 'repo.write']) {
    for (const action of ['ask','deny']) {
      const rules = [{tool,pattern:'@extra/out/*',action}];
      assert.equal((await transferPermission(f.task,call,rules)).action,action);
    }
  }
});
