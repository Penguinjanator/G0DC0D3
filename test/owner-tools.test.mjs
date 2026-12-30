import {createServer} from 'node:http';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {randomUUID,createHash} from 'node:crypto';
import {createApp} from '../src/server.mjs';
import {setTimeout as delay} from 'node:timers/promises';

async function fixture(t) {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(),'owner-tools-')));
  const workspace = path.join(root,'workspace');
  await fs.mkdir(workspace);
  await fs.writeFile(path.join(workspace,'example.txt'),'original');
  const app = await createApp({dataDir:path.join(root,'state'),startScheduler:false,
    providers:new Map([['mock',{id:'mock',kind:'http',available:true}]]),importHomeDir:root,overwatchHomeDir:root,
    cliDiscovery:{home:root,environment:{PATH:''}}});
  t.after(async()=>{await app.close();await fs.rm(root,{recursive:true,force:true,maxRetries:5});});
  const rt = app.runtime;
  const {id} = await rt.createTask({workspace,objective:'Edit',providers:['mock'],execution:{enabled:true,network:false}});
  const task = rt.store.updateTask(id,task=>({...task,status:'paused',sourcePath:path.join(root,'original')}));
  const url = await app.listen(0);
  const token = new URLSearchParams(new URL(app.accessUrl).hash.slice(1)).get('session');
  const headers = {'x-g0d-request':'1','content-type':'application/json',origin:url};
  const session = await fetch(url+'/api/session',{method:'POST',headers,body:JSON.stringify({token})});
  const cookie = session.headers.get('set-cookie').split(';')[0];
  const request = (action,body,extra={cookie},signal) => fetch(url+'/api/tasks/'+id+'/'+action,
    {method:'POST',headers:{...headers,...extra},signal,body:JSON.stringify(body)});
  return {request,rt,id,workspace,task};
}
test('owner can edit an unchanged file once, never overwrite a newer version or write a read-only folder',async t=>{
  const {request,workspace,task,rt,id} = await fixture(t);
  const body = {edit:true,epoch:task.epoch,path:'example.txt',content:'edited',expectedHash:createHash('sha256').update('original').digest('hex')};
  assert.equal((await request('hunk',body,{})).status,401);
  assert.equal((await request('hunk',body)).status,200);
  assert.equal((await request('hunk',{...body,epoch:rt.getTask(id).epoch})).status,409);
  rt.store.updateTask(id,x=>({...x,workspaceMode:'live_ro'}));
  assert.equal((await request('hunk',body)).status,403);
  assert.equal(await fs.readFile(path.join(workspace,'example.txt'),'utf8'),'edited');
});
test('only the owner saves project commands, never project contents',async t=>{
  const {request,rt,id,workspace} = await fixture(t);
  const post = async body=>(await request('terminal',body)).json();
  await post({op:'save',name:'Test',command:'npm test'});
  await fs.writeFile(path.join(workspace,'package.json'),'{"scripts":{"test":"other"}}');
  assert.deepEqual((await post({op:'commands'})).commands,{Test:'npm test'});
  rt.store.updateTask(id,x=>({...x,sourcePath:workspace}));
  assert.deepEqual((await post({op:'commands'})).commands,{});
});
test('interactive shell keeps state and standard input, excludes agent and closes with its owner',
  {skip:process.platform==='win32',timeout:30000},async t=>{
  const {rt,id,task,workspace} = await fixture(t);
  const outside = path.join(path.dirname(workspace),'.ssh');
  await fs.mkdir(outside);
  await fs.writeFile(path.join(outside,'synthetic'),'private-marker');
  let hits=0;
  const server = createServer((req,res)=>{hits++;res.end();});
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  t.after(()=>server.close());
  await fs.writeFile(path.join(workspace,'probe.cjs'), `
    try {console.log(require('fs').readFileSync(${JSON.stringify(path.join(outside,'synthetic'))},'utf8'))}catch{console.log('file denied')}
    require('http').get('http://127.0.0.1:${server.address().port}/').on('error',()=>console.log('network denied'));
  `);
  rt.store.updateTask(id,x=>({...x,execution:{...x.execution,timeoutMs:2000}}));
  const started = Date.now();
  const sessionId=randomUUID(), controller=new AbortController();
  const req = {sessionId,expectedEpoch:task.epoch,expectedSnapshotHash:(await rt.snapshotTask(id)).snapshotHash};
  const done=rt.runOwnerCommand(id,req,controller.signal);
  let failure;
  done.catch(e=>{failure=e;});
  const send=(line,op='input')=>rt.ownerTerminalInput(id,{sessionId,op,line});
  const wait = async predicate=>{
    for(let i=0;i<300;i++){
      if(failure) throw failure;
      const poll=send(null,'poll');
      if(predicate(poll))return;
      await delay(20);
    }
    assert.fail('Shell timed out ' + send(null,'poll').output);
  };
  try {
    await wait(p=>p.ready);
    await assert.rejects(rt.run(id),{code:'RUN_DRAINING'});
    assert.throws(()=>rt.ownerTerminalInput(id,{sessionId:randomUUID(),op:'input',line:'echo stale'}));
    send('node probe.cjs');
    await wait(p=>p.output.includes('file denied') && p.output.includes('network denied'));
    assert.equal(hits,0);
    assert.doesNotMatch(send(null,'poll').output,/private-marker/);
    send('mkdir nested && cd nested');
    send('export MARK=alpha');
    send('read answer; echo "$MARK-$answer-${PWD##*/}"');
    send('bravo');
    await wait(p=>p.output.includes('alpha-bravo-nested'));
    send('echo starting; sleep 20');
    await wait(p=>p.output.includes('starting'));
    await delay(150);
    send(null,'interrupt');
    await delay(100);
    send('echo re""sumed');
    await wait(p=>p.output.includes('resumed'));
    // The agent's command limit does not close the owner's shell, and Bash's no-terminal warnings stay out.
    await delay(Math.max(0, started + 2500 - Date.now()));
    send('echo still""open');
    await wait(p=>p.output.includes('stillopen'));
    assert.doesNotMatch(send(null,'poll').output,/no job control|terminal process group/);
  } finally {controller.abort();await done;}
  assert.throws(()=>send('echo stale'));
  assert.doesNotMatch(JSON.stringify(rt.getEvents(id)),/alpha-bravo/);
});

test('idle interactive owner requests stay connected and disconnect releases the shell',
  {skip:process.platform==='win32',timeout:40000},async t=>{
  const {request,rt,id,task} = await fixture(t);
  const controller = new AbortController();
  const signal = AbortSignal.any([controller.signal,AbortSignal.timeout(30000)]);
  try {
    const res = await request('terminal',{sessionId:randomUUID(),expectedEpoch:task.epoch,
      expectedSnapshotHash:(await rt.snapshotTask(id)).snapshotHash},undefined,signal);
    assert.equal(res.status,200);
    const {value} = await res.body.getReader().read();
    assert.equal(new TextDecoder().decode(value),'\n');
    assert.ok(rt.runs.has(id));
  } finally {
    controller.abort();
  }
  for(let i=0;i<100 && rt.runs.has(id);i++) await delay(50);
  assert.ok(!rt.runs.has(id));
});
