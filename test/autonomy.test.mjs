import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, writeFile, rm, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Runtime } from '../src/runtime.mjs';
import { evaluateTask } from '../src/evaluator.mjs';
import { taskOutcome } from '../src/outcomes.mjs';
import { deriveTaskStatusView } from '../src/completion-ledger.mjs';
import { evaluatePermission, PERMISSION_PRESETS, routineAction, validatePermissionRules } from '../src/permissions.mjs';
import { suggestedProjectCheck } from '../src/project-check.mjs';

const offline = { workspaceMode: 'copy', execution: { enabled: true, network: false } };
const balanced = validatePermissionRules(PERMISSION_PRESETS.balanced);
function action(command, patch = {}, args = {}, rules = balanced) {
  const call = { name: 'process.run', args: { command, ...args } };
  return routineAction({ ...offline, ...patch }, call, evaluatePermission(rules, call.name, call.args));
}

test('offline project commands require all grants and an exact, unmodified command', () => {
  for (const command of ['npm test', 'node --check src/index.js', 'node build.js', 'node test.js', 'npm run lint',
    'pytest', 'python3 -m pytest', 'cargo test', 'go test ./...', 'make test', 'pnpm run typecheck']) {
    assert.equal(action(command), 'allow', command);
    for (const patch of [{workspaceMode:'live_rw'}, {workspaceMode:'live_ro'}, {planMode:true}, {crewMember:{}},
      {extraDirectories:[{}]}, {execution:{enabled:true,network:true}}, {execution:{enabled:false,network:false}}])
      assert.equal(action(command, patch), 'ask');
    for (const args of [{cwd:'src'}, {connection:'venice'}]) assert.equal(action(command, {}, args), 'ask');
    for (const kind of ['deny', 'ask'])
      assert.equal(action(command, {}, {}, [...balanced, {tool:'process.run',action:kind}]), kind);
    assert.equal(action(command, {}, {}, PERMISSION_PRESETS.review), 'ask');
    assert.equal(action(command, {}, {}, PERMISSION_PRESETS.safe), 'ask');
  }
  for (const str of ['npm test\n', 'npm test && echo x', 'node --check ../a.js', 'node -e 42',
    'npm run build -- --extra', 'npm ci', 'npm test > log', 'git push', 'node --check -r.js'])
    assert.equal(action(str), 'ask', str);
  assert.equal(action('npm ci --ignore-scripts'), 'auto');
  assert.equal(action('sudo npm test'), 'deny');
  for (const mode of ['review','balanced','autonomous']) {
    const rules = PERMISSION_PRESETS[mode];
    for (const tool of ['repo.delete','memory.delete','git.commit','autopilot.configure'])
      assert.equal(evaluatePermission(rules,tool,{}).action, 'ask');
    const call = { name:'browser.act', args:{} };
    assert.equal(routineAction(offline, call, evaluatePermission(rules,call.name), true), 'allow');
    assert.equal(routineAction(offline, call, evaluatePermission(rules,call.name), false), mode === 'autonomous' ? 'auto' : 'ask');
    const denied = evaluatePermission([...rules, {tool:'browser.*',action:'deny'}], call.name);
    assert.equal(routineAction(offline, call, denied, true), 'deny');
  }
});

const write = {id:'original', name:'repo.write', args:{path:'out.js',content:'module.exports = 42;',expectedHash:null}};
const done = {type:'message',finish:'done',text:'Updated out.js.'};
async function fixture(t, turns, rules = balanced, files = {}, options = {}) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'g0d-autonomy-')));
  const workspace = join(root, 'work');
  await mkdir(workspace);
  for (const [file, text] of Object.entries(files)) await writeFile(join(workspace,file), text);
  const provider = { id:'synthetic',kind:'local',available:true,
    async turn(){ return turns.shift() || done; } };
  const rt = new Runtime({ dataDir:join(root,'state'), providers:new Map([[provider.id,provider]]),
    evaluator:evaluateTask, startScheduler:false });
  t.after(async () => { await rt.close(); await rm(root, {recursive:true,force:true}); });
  const {id} = await rt.createTask({objective:'Update out.js and test it.', workspace, providers:[provider.id],
    acceptance:{mode:'owner'}, permissionRules:rules, ...offline, ...options});
  return {rt,id,workspace};
}
const approve = a => ({approvalId:a.id,argsHash:a.argsHash,decision:'once',resume:false});

test('replay consumes the approval once, closes trailing calls and keeps review separate from verification', async t => {
  const {rt,id,workspace} = await fixture(t, [{type:'tool',calls:[write,{id:'tail',name:'repo.delete',args:{path:'out.js'}}]}], PERMISSION_PRESETS.review);
  const approval = (await rt.run(id)).pendingApproval;
  rt.resolveApproval(id, approve(approval));
  assert.equal(rt.resolveApproval(id, approve(approval)).duplicate, true);
  rt.resume(id);
  const end = await rt.run(id);
  assert.equal(end.calls, 2);
  assert.equal(await readFile(join(workspace,'out.js'),'utf8'),write.args.content);
  assert.equal(rt.getOperations(id).filter(o=>o.callId==='original').length,1);
  assert.equal(rt.getOperations(id).find(o=>o.callId==='tail').result.error.code,'SKIPPED_AFTER_ABORT');
  assert.equal(end.approvedOnceCall,null);
  assert.equal(end.verification.status,'unknown');
  assert.equal(taskOutcome(end).label,'Ready for review');
  assert.equal(deriveTaskStatusView(end).phase,'ready_for_review');
  assert.equal(deriveTaskStatusView(end).blocker,null);
  assert.equal(deriveTaskStatusView({...end,blocker:{code:'MISSING_INPUT'}}).phase,'waiting_input');
});

for (const change of ['workspace','policy','denial']) {
  test('approval cannot replay after '+change, async t => {
    const {rt,id,workspace} = await fixture(t, [{type:'tool',calls:[write]}], PERMISSION_PRESETS.review);
    const approval=(await rt.run(id)).pendingApproval;
    rt.resolveApproval(id,{...approve(approval),decision:change==='denial'?'deny':'once'});
    if (change==='workspace') await writeFile(join(workspace,'change.txt'),'owner');
    if (change==='policy') rt.updatePermissions(id,[{tool:'repo.write',action:'deny'}]);
    rt.resume(id);
    await rt.run(id);
    await assert.rejects(readFile(join(workspace,'out.js')),{code:'ENOENT'});
    assert.equal(rt.getOperations(id)[0].result.error.code,change==='denial'?'PERMISSION_DENIED':'APPROVAL_STALE');
  });
}

test('automatic check requires an unchanged manifest, current edits and both tool permissions', () => {
  const snapshot={files:[{path:'package.json',sha256:'same',content:'{"scripts":{"test":"node test.js"}}'}]};
  const task={...offline,initialSnapshot:snapshot,acceptance:{mode:'owner'}};
  const edit={epoch:1,name:'repo.write',status:'succeeded'};
  const select=(patch={},rules=balanced,ops=[edit])=>suggestedProjectCheck({...task,...patch},snapshot,rules,ops,1);
  const expected = process.platform === 'win32' ? 'node test.js' : 'npm test';
  assert.equal(select().args.command,expected);
  const windows = (rules = balanced) => suggestedProjectCheck(task,snapshot,rules,[edit],1,'win32');
  assert.equal(windows().args.command,'node test.js');
  for (const pattern of ['npm test','node test.js']) {
    for (const action of ['deny','ask'])
      assert.equal(windows([...balanced,{tool:'process.run',pattern,action}]),null);
  }
  for (const scripts of [{pretest:'node prepare.js'}, {posttest:'node clean.js'}, {test:'node test.js && node extra.js'}]) {
    snapshot.files[0].content = JSON.stringify({scripts:{test:'node test.js',...scripts}});
    assert.equal(windows().args.command,'npm test');
  }
  snapshot.files[0].content = '{"scripts":{"test":"node test.js"}}';
  for (const patch of [{initialSnapshot:{}},{checks:[{}]},{objective:"Don't run tests"},{workspaceMode:'live_rw'}])
    assert.equal(select(patch),null);
  for (const tool of ['process.run','check.run'])
    assert.equal(select({},[...balanced,{tool,action:'deny'}]),null);
  assert.equal(select({},balanced,[edit,{name:'process.run',args:{command:'npm test'},status:'succeeded'}]),null);
  assert.equal(select({},balanced,[{...edit,epoch:0}]),null);
});

test('a real sandbox check runs once without granting acceptance or changing the project', async t => {
  const {rt,id} = await fixture(t,[{type:'tool',calls:[write]}],balanced,{
    'package.json': '{"scripts":{"test":"node test.js"}}',
    'test.js': 'require("node:assert").equal(require("./out.js"),42);'
  });
  const end = await rt.run(id);
  const ops = rt.getOperations(id);
  assert.deepEqual(ops.map(o=>o.name), ['repo.write','process.run']);
  assert.equal(ops[1].args.command,process.platform === 'win32' ? 'node test.js' : 'npm test');
  assert.equal(ops[1].result.exitCode,0, JSON.stringify(ops[1].result).slice(0,500));
  assert.equal(end.calls,2);
  assert.equal(end.verification.status,'unknown');
  assert.equal(rt.getEvents(id).find(e=>e.type==='project.check').data.snapshotHash,end.verification.snapshotHash);
});

test('a failing discovered test goes back to the worker, then rechecks the repair', async t => {
  const repair = {id:'repair',name:'repo.write',args:{path:'out.js',content:'module.exports = 43;'}};
  const {rt,id} = await fixture(t,[{type:'tool',calls:[write]},done,{type:'tool',calls:[repair]},done],balanced,{
    'package.json': '{"scripts":{"test":"node test.js"}}',
    'test.js': 'require("node:assert").equal(require("./out.js"),43);'
  });
  const end = await rt.run(id);
  assert.deepEqual(rt.getOperations(id).filter(o=>o.name==='process.run').map(o=>o.result.exitCode),[1,0]);
  assert.deepEqual(rt.getEvents(id).filter(e=>e.type==='project.check').map(e=>e.data.passed),[false,true]);
  assert.equal(end.calls,4);
  assert.equal(end.verification.status,'unknown');
});

test('shell grant resumes offline, while denied commands cannot even request a grant', async t => {
  const call = {id:'probe',name:'process.run',args:{command:'node --version'}};
  const restricted = { execution:{enabled:false,network:false} };
  const {rt,id} = await fixture(t,[{type:'tool',calls:[call]}],balanced,{},restricted);
  const a = (await rt.run(id)).pendingApproval;
  assert.equal(a.kind,'command_grant');
  rt.resolveApproval(id,approve(a));
  rt.resume(id);
  const end = await rt.run(id);
  assert.equal(end.execution.network,false);
  assert.equal(end.calls,2);
  assert.equal(rt.getOperations(id)[0].result.exitCode,0);
  const blocked = await fixture(t,[{type:'tool',calls:[call]}],PERMISSION_PRESETS.dontAsk,{},restricted);
  assert.equal((await blocked.rt.run(blocked.id)).pendingApproval,null);
  assert.equal(blocked.rt.getOperations(blocked.id)[0].result.error.code,'PERMISSION_DENIED');
});

test('an exact refusal survives other prompts but expires with new owner instructions', async t => {
  const commands = ['node test.js', 'node --version', 'node test.js', 'node --version'];
  const request = (command,i) => ({type:'tool', calls:[{id:'cmd-'+i,name:'process.run',args:{command}}]});
  const {rt,id} = await fixture(t, [...commands.map(request), done, request(commands[0],5)],
    [...balanced, {tool:'process.run',action:'ask'}]);
  for (const command of commands.slice(0,2)) {
    const approval = (await rt.run(id)).pendingApproval;
    assert.equal(approval.args.command,command);
    rt.resolveApproval(id,{...approve(approval),decision:'deny'});
    rt.resume(id);
  }
  assert.equal((await rt.run(id)).pendingApproval,null);
  assert.deepEqual(rt.getOperations(id).map(op => op.result.error?.code),Array(4).fill('PERMISSION_DENIED'));
  await rt.addMessage(id,'Please retry the test.');
  rt.resume(id);
  assert.equal((await rt.run(id)).pendingApproval.args.command,commands[0]);
});

test('disabled tools cannot run through explicit allows or parallel reads', async t => {
  const read = {id:'r1',name:'repo.read',args:{path:'test.js'}};
  const {rt,id} = await fixture(t, [
    {type:'tool',calls:[read,{...read,id:'r2',args:{path:'two.js'}}]},
    {type:'tool',calls:[write]},
  ], [{tool:'repo.*',action:'allow'}], {'test.js':'test','two.js':'two'});
  rt.updateTransparency({tools:{'repo.read':{enabled:false},'repo.write':{enabled:false}}});
  assert.equal((await rt.run(id)).pendingApproval,null);
  assert.deepEqual(rt.getOperations(id).map(op => op.result.error?.code),
    ['PERMISSION_DENIED','SKIPPED_AFTER_ABORT','PERMISSION_DENIED']);
});

test('unavailable actions never request grants', async t => {
  for (const [name,args,options] of [
    ['process.run',{command:'node test.js'},{planMode:true}],
    ['repo.delete',{path:'out.js'},{planMode:true}],
    ['mcp.call',{server:'missing',tool:'status',arguments:{}},{}],
  ]) {
    const {rt,id} = await fixture(t, [{type:'tool',calls:[{id:'unavailable',name,args}]}],balanced,{},options);
    assert.equal((await rt.run(id)).pendingApproval,null);
    assert.equal(rt.getOperations(id)[0].result.error.code,'PERMISSION_DENIED');
  }
});

test('a screened command can inspect package metadata once before it asks, with no command executed', async t => {
  const call = {id:'inspect',name:'process.run',args:{command:'npm test'}};
  const files = {'package.json': JSON.stringify({scripts:{test:'node --test',posttest:'private-code'}})};
  const {rt,id} = await fixture(t,[{type:'tool',calls:[call]}],PERMISSION_PRESETS.auto,files);
  const reviews = [];
  rt.providers.get('synthetic').draft = async messages => {
    const request = JSON.parse(messages[1].content);
    reviews.push(request);
    const decision = request.inspection ? 'ask' : 'inspect';
    return {text:JSON.stringify({decision,riskLevel:'medium',reason:'Review the hook.'})};
  };
  rt.updateOverseer({enabled:true,providerId:'synthetic',autoJudgeAmbiguous:false,autoUnblockStuck:false});
  const end = await rt.run(id);
  assert.equal(reviews.length,2);
  assert.equal(reviews[1].inspection.hasPostHook,true);
  assert.doesNotMatch(JSON.stringify(reviews),/private-code/);
  assert.equal(end.pendingApproval?.tool,'process.run');
  assert.equal(rt.getOperations(id).length,0);
});

test('screened browser calls bind the reviewed control and keep sensitive input away from the judge', async t => {
  const click = {id:'preview',name:'browser.act',args:{action:'click',ref:'e17'}};
  const type = {id:'secret',name:'browser.act',args:{action:'type',ref:'e18',text:'fixture-password'}};
  const {rt,id} = await fixture(t,[{type:'tool',calls:[click]},{type:'tool',calls:[type]}],PERMISSION_PRESETS.autonomous);
  const reviews = [], dispatched = [];
  rt.providers.get('synthetic').draft = async messages => {
    reviews.push(JSON.parse(messages[1].content));
    return {text:JSON.stringify({decision:'allow',riskLevel:'low',reason:'Open preview.'})};
  };
  rt.updateOverseer({enabled:true,providerId:'synthetic',autoJudgeAmbiguous:false,autoUnblockStuck:false});
  const browser = {origin:'https://example.test',control:'button',hints:['preview']};
  rt.broker.browser.reviewTarget = async (_, args) => ({browser,fingerprint:args.ref,needsOwner:args.ref==='e18'});
  rt.broker.browser.act = async (_id,_args,_opts,options) => {
    dispatched.push(options.reviewedTarget);
    return {ok:true};
  };
  const end = await rt.run(id);
  assert.deepEqual(dispatched,['e17']);
  assert.equal(reviews.length,1);
  assert.deepEqual(reviews[0].browser,browser);
  assert.equal(end.pendingApproval?.args.ref,'e18');
  const explanation = await rt.explainPendingApproval(id,{approvalId:end.pendingApproval.id});
  assert.equal(explanation.recommendation,'caution');
  assert.doesNotMatch(JSON.stringify(reviews),/fixture-password/);
  rt.resolveApproval(id,approve(end.pendingApproval));
  rt.resume(id);
  await rt.run(id);
  assert.deepEqual(dispatched,['e17','e18']);
});
