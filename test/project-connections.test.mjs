import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, mkdir, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApp } from '../src/server.mjs';
import { createProviderSettings } from '../src/provider-settings.mjs';
import { buildContext } from '../src/context-builder.mjs';
import { compileInstructionBlocks, formatCompactTurnContext, taskContextData } from '../src/prompts.mjs';
import { bwrapCommandArgs, isSandboxSupportedPlatform, runCommand } from '../src/runner.mjs';
import { createSetup, SETUP_VERSION } from '../src/setup.mjs';
import { BrowserPool } from '../src/browser-env.mjs';
import { waitFor } from './helpers/wait-for.mjs';

const key = 'synthetic-connection-never-in-child';
const keychain = { read: async name => ['venice','openrouter'].includes(name) ? { key: key + name, models: ['fixture'] } : null,
  write: async () => {}, delete: async () => {} };
const privacy = { zdrRouting: true, redactOutboundSecrets: true };
const execution = { enabled: true, network: true, projectApi: true, timeoutMs: 30000 };
const task = { id: 'chat-a', execution };
const approve = (access, t, name) => access.prepareGrant(t, { ...access.request(t, name, privacy), args: { connection: name } }, privacy)();
async function fixture(t) {
  const root = await realpath(await mkdtemp(join(tmpdir(),'project-api-')));
  const workspace = join(root,'project');
  await mkdir(workspace);
  t.after(() => rm(root, { recursive:true, force:true, maxRetries:5 }));
  return { workspace, dataDir: join(root,'data') };
}

test('Linux project credentials stay out of command-line arguments', () => {
  const args = bwrapCommandArgs({ workspace:'/tmp/project', cwd:'/tmp/project', scratch:'/tmp/scratch',
    homeDir:'/tmp/scratch/home', tmpDir:'/tmp/scratch/tmp', deniedDir:'/tmp/deny', deniedFile:'/tmp/file',
    nodeFile:'/usr/bin/node', env:{VENICE_API_KEY:'temporary-bearer'}, useSanitizedSpawnEnv:true,
    command:'node app.cjs' });
  assert.ok(!args.join(' ').includes('temporary-bearer'));
  assert.ok(args.includes('--unshare-pid'));
});

test('project access binds only to the approved chat, connection and saved account', async () => {
  const settings = await createProviderSettings(new Map(), keychain);
  const access = settings.projectConnections;
  approve(access, task, 'venice');
  assert.deepEqual(access.list(task, privacy).map(c => c.granted), [true,false]);
  assert.ok(access.list({ ...task, id:'chat-b' }, privacy).every(c => !c.granted));
  for (const patch of [{planMode:true},{parentTaskId:'original'},{crewMember:{}},{execution:{enabled:true,network:false}},{status:'cancelled'}])
    assert.deepEqual(access.list({ ...task, ...patch }, privacy), []);
  for (const policy of [{privateOnly:true},{localOnly:true},{strictZdr:true},{scopeAllow:['example.org']},{scopeDeny:['example.org']}])
    assert.deepEqual(access.list(task, policy), []);
  const pending = { ...access.request(task, 'openrouter', privacy), args: {connection:'openrouter'} };
  await settings.connect({provider:'openrouter',key:'new-fixture-key',models:['fixture']});
  assert.throws(() => access.prepareGrant(task,pending,privacy), {code:'PROJECT_ACCESS_REQUIRED'});
  await settings.setProviderEnabled({provider:'venice',enabled:false});
  assert.equal(access.list(task,privacy).length,1);
  await settings.setProviderEnabled({provider:'venice',enabled:true});
  assert.ok(access.list(task,privacy).every(c=>!c.granted));
  approve(access, task, 'openrouter');
  await settings.disconnect({provider:'openrouter'});
  assert.deepEqual(access.list(task,privacy).map(c=>c.name), ['venice']);
});

test('sandboxed project sees only a temporary credential and a fixed chat route', {skip: !isSandboxSupportedPlatform(), timeout:90000}, async t => {
  const {workspace} = await fixture(t);
  const calls = [];
  const settings = await createProviderSettings(new Map(), keychain, {fetchImpl:async (url, options) => {
    calls.push({url, options});
    if(calls.length===2) return new Response(key, {status:401});
    return Response.json({choices:[{message:{content:'ok'}}]});
  }});
  const access = settings.projectConnections;
  const current = {...task,workspace};
  const outbound = {privacy};
  const args = {command:'node client.cjs',connection:'openrouter'};
  await writeFile(join(workspace,'client.cjs'), `
    const token = process.env.OPENROUTER_API_KEY, base = process.env.OPENROUTER_BASE_URL;
    if(!token || !base) { console.log('unavailable'); process.exit(0); }
    if(process.env.VENICE_API_KEY) process.exit(2);
    const call = (path, auth=token) => fetch(base + path, {method:'POST', headers:{authorization:'Bearer '+auth}, body:JSON.stringify({model:'fixture',messages:[{role:'user',content:'sample'}]})});
    (async()=>{
      console.log(token);
      console.error(token);
      console.log(base);
      console.log((await call('/chat/completions','unapproved')).status);
      console.log((await call('/keys')).status);
      console.log(await (await call('/chat/completions')).text());
      console.log(await (await call('/chat/completions')).text());
    })().catch(e=>{console.error(e.message);process.exitCode=1;});
  `);
  await assert.rejects(access.run(current,args,{outbound}),{code:'PROJECT_ACCESS_REQUIRED'});
  approve(access,current,'openrouter');
  const result = await access.run(current,args,{outbound});
  assert.equal(result.exitCode,0,result.stderr);
  assert.match(result.stdout,/\[redacted\][\s\S]*403\s+404[\s\S]*choices[\s\S]*Provider rejected/);
  assert.match(result.stderr,/\[redacted\]/);
  assert.ok(!JSON.stringify(result).includes(key));
  assert.equal(calls.length,2);
  assert.equal(calls[0].url,'https://openrouter.ai/api/v1/chat/completions');
  assert.equal(calls[0].options.headers.authorization,'Bearer '+key+'openrouter');
  assert.equal(calls[0].options.redirect,'error');
  assert.equal(JSON.parse(calls[0].options.body).provider.zdr,true);
  const base = result.stdout.match(/http:\/\/127\.0\.0\.1:\d+\/v1/)[0];
  await assert.rejects(fetch(base));
  const plain = await runCommand(current,{command:args.command},{privacy});
  assert.equal(plain.stdout.trim(),'unavailable');
  access.revoke(task.id);
  await assert.rejects(access.run(current,args,{outbound}), {code:'PROJECT_ACCESS_REQUIRED'});
});

test('agent discovers a saved connection, requests approval in the UI and loses access on revoke', {skip: !isSandboxSupportedPlatform(),timeout:90000}, async t => {
  const pool=new BrowserPool(), sid='project-approval';
  let app;
  t.after(async()=>{await pool.closeAll();await app?.close()});
  const {workspace,dataDir} = await fixture(t);
  let turns=0, hits=0;
  const descriptions=[];
  const stub = { id:'stub', label:'Test agent', kind:'live',available:true, async turn(ctx) {
    descriptions.push(ctx.tools?.find(tool=>tool.name==='process.run')?.description);
    assert.ok(!JSON.stringify(ctx).includes(key));
    if(++turns<=2) return {type:'tool',calls:[{id:'cmd-'+turns,name:'process.run',args:{command:'node app.cjs '+turns,connection:'venice'}}]};
    return {type:'message',text:'Test complete.',finish:'done'};
  }};
  await writeFile(join(workspace,'app.cjs'),`fetch(process.env.VENICE_BASE_URL+'/chat/completions',{method:'POST',headers:{authorization:'Bearer '+process.env.VENICE_API_KEY},body:JSON.stringify({model:'fixture',messages:[{role:'user',content:'test'}]})}).then(r=>r.text()).then(console.log)`);
  app=await createApp({dataDir,auth:false,startScheduler:false,providers:new Map([[stub.id,stub]]),keychain,
    fetchCatalog:async()=>Response.json({data:[]}),fetchOpenRouterCatalog:async()=>Response.json({data:[]}),
    fetchProviderCatalog:async(url,options)=>{
      if(url==='https://api.venice.ai/api/v1/chat/completions' && options.headers.authorization==='Bearer '+key+'venice') hits++;
      return Response.json({choices:[{message:{content:'hello'}}]});
    }});
  const rt=app.runtime;
  createSetup(rt.store).acknowledge({version:SETUP_VERSION,status:'deferred'});
  const {id}=await rt.createTask({objective:'Test this app',workspace,providers:['stub'],execution,permissionRules:[{tool:'process.run',action:'allow'}],acceptance:{mode:'owner'}});
  await rt.run(id);
  const approval=rt.getTask(id).pendingApproval;
  assert.equal(approval?.kind,'project_connection');
  assert.equal(hits,0);
  assert.match(descriptions[0],/venice \(ask owner\)/);
  assert.throws(()=>rt.resolveApproval(id,{approvalId:approval.id,argsHash:approval.argsHash,decision:'once'}),{code:'INVALID_APPROVAL'});
  const read=async expression=>JSON.parse((await pool.evaluate(sid,{expression:'JSON.stringify('+expression+')'})).result);
  await pool.open(sid,{url:await app.listen(0),viewport:{width:1100,height:800}});
  // Background polling may already be refreshing again after the first task list renders.
  await waitFor(() => read(`document.readyState === 'complete' && !!window.G0DApp &&
    state.tasks.some(task => task.id === '${id}')`), 'project task in the connected workspace', 20000);
  await pool.evaluate(sid, { expression: `selectTask('${id}').then(() => true)` });
  // The approval label renders while the task is loading and controls are disabled.
  const clickReady = async selector => {
    await waitFor(() => read(`(() => {
      const button = document.querySelector('${selector}');
      return !!button?.offsetWidth && !button.matches(':disabled') &&
        !button.closest('[inert], [aria-disabled="true"]');
    })()`), 'enabled ' + selector);
    await pool.act(sid, { action: 'click', selector });
  };
  await waitFor(() => read(`selectedData?.task?.pendingApproval?.id === '${approval.id}' &&
    $('#approval-once').textContent === 'Allow for this chat'`), 'project approval');
  assert.match(await read("$('#approval-reason').textContent"),/Venice.*credits/);
  await clickReady('#approval-once');
  await waitFor(()=>hits===2 && !rt.runs.has(id),'two project requests under one grant',35000);
  assert.equal(rt.getOperations(id).filter(op=>op.name==='process.run')[0]?.callId, 'cmd-1');
  assert.match(descriptions[1],/venice \(approved\)/);
  assert.ok(!JSON.stringify([rt.getEvents(id),rt.getOperations(id),rt.getTask(id)]).includes(key));
  // The runner can finish while the browser still shows the busy task. Wait
  // for its final posture before aiming at controls below the shell explanation.
  await waitFor(() => read(`!refreshing && !approvalBusy &&
    selectedData?.task?.id === '${id}' && selectedData.task.status === '${rt.getTask(id).status}' &&
    !selectedData.task.draining && selectedData.task.projectConnections?.some(c => c.granted)`), 'settled grant in browser');
  await clickReady('#header-airgap-pill');
  await clickReady('#net-pop-revoke');
  await waitFor(()=>!rt.broker.projectConnections.list(rt.getTask(id),privacy).some(c=>c.granted),'revoked');
  const access=rt.broker.projectConnections;
  approve(access,rt.getTask(id),'venice');
  await rt.updatePrivacy({localOnly:true});
  await rt.updatePrivacy({localOnly:false});
  assert.equal(access.list(rt.getTask(id),privacy).some(c=>c.granted),false);
  assert.equal(hits,2);
});

test('process.start supports approved project connections, redacts tokens, and closes proxy on stop/revoke', { skip: !isSandboxSupportedPlatform(), timeout: 90000 }, async t => {
  const { ProcessDaemonPool } = await import('../src/process-daemons.mjs');
  const daemons = new ProcessDaemonPool();
  t.after(() => daemons.closeAll());
  const { workspace } = await fixture(t);
  const calls = [];
  const settings = await createProviderSettings(new Map(), keychain, {
    fetchImpl: async (url, options) => {
      calls.push({ url, auth: options.headers.authorization, body: JSON.parse(options.body) });
      return Response.json({ choices: [{ message: { content: 'daemon-ok' } }] });
    },
  });
  const access = settings.projectConnections;
  const current = { ...task, workspace, objective: 'Start server with Venice', constraints: [], checks: [], policy: { maxAttempts: 3 }, calls: 0, recoveries: 0, contractVersion: 1 };

  // Context builder advertises connection on process.start when network is enabled and omits when offline
  const onlineCtx = buildContext({ task: current, history: [], files: [], snapshotHash: 'abc', projectConnections: access.list(current, privacy, { includeOffline: true }) });
  const startToolOnline = onlineCtx.tools.find(tool => tool.name === 'process.start');
  assert.deepEqual(startToolOnline?.parameters?.properties?.connection?.enum, ['venice', 'openrouter']);
  const offlineTask = { ...current, execution: { ...current.execution, network: false } };
  const offlineCtx = buildContext({ task: offlineTask, history: [], files: [], snapshotHash: 'abc', projectConnections: access.list(offlineTask, privacy, { includeOffline: true }) });
  const startToolOffline = offlineCtx.tools.find(tool => tool.name === 'process.start');
  assert.equal(startToolOffline?.parameters?.properties?.connection, undefined);

  await writeFile(join(workspace, 'daemon_client.cjs'), `
    const token = process.env.VENICE_API_KEY, base = process.env.VENICE_BASE_URL;
    console.log('TOKEN=' + token);
    console.log('BASE=' + base);
    (async () => {
      const res = await fetch(base + '/chat/completions', {
        method: 'POST',
        headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'qwen3-next-80b', messages: [{ role: 'user', content: 'ping' }] }),
      });
      console.log('STATUS=' + res.status);
      console.log('BODY=' + await res.text());
      setInterval(() => {}, 10000);
    })().catch(e => { console.error(e.message); process.exit(1); });
  `);

  await assert.rejects(access.acquire(current, 'venice', { outbound: { privacy } }), { code: 'PROJECT_ACCESS_REQUIRED' });
  approve(access, current, 'venice');
  const proxy = await access.acquire(current, 'venice', { outbound: { privacy } });
  const started = await daemons.start(current, { command: 'node daemon_client.cjs', waitMs: 1200 }, {
    privacy,
    processEnv: proxy.processEnv,
    redactTokens: [proxy.token],
    onCleanup: proxy.close,
  });
  assert.equal(started.ok, true);
  assert.equal(started.running, true);
  assert.ok(!started.stdout.includes(proxy.token), 'temporary token must be redacted from process.start stdout');
  assert.ok(!started.stdout.includes(key), 'real key must never appear in stdout');
  // A started daemon may still be waiting for its first response.
  const readLogs = () => daemons.logs(current.id, { processId: started.processId });
  let logs = readLogs();
  const deadline = Date.now() + 10000;
  while (logs.running && !logs.stdout.includes('BODY=') && Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, 50));
    logs = readLogs();
  }
  assert.match(logs.stdout, /STATUS=200/);
  assert.match(logs.stdout, /daemon-ok/);
  assert.ok(!logs.stdout.includes(key), 'real key must never appear in process.logs');
  assert.ok(!logs.stdout.includes(proxy.token), 'temporary token must be redacted from process.logs');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, 'https://api.venice.ai/api/v1/chat/completions');
  assert.equal(calls[0].auth, 'Bearer ' + key + 'venice');

  // Stopping the daemon immediately closes its loopback proxy
  const base = proxy.processEnv.VENICE_BASE_URL;
  await daemons.stop(current.id, { processId: started.processId });
  await assert.rejects(fetch(base + '/chat/completions'));

  // Revoking access immediately closes an active daemon's loopback proxy
  const proxy2 = await access.acquire(current, 'venice', { outbound: { privacy } });
  const base2 = proxy2.processEnv.VENICE_BASE_URL;
  access.revoke(current.id, 'venice');
  await assert.rejects(fetch(base2 + '/chat/completions'));
});

test('revocation aborts a pending project request and blocks reuse', {skip:!isSandboxSupportedPlatform(),timeout:45000}, async t => {
  const { workspace } = await fixture(t);
  const started = Promise.withResolvers();
  const settings = await createProviderSettings(new Map(), keychain, { fetchImpl: async (_url, { signal }) => {
    started.resolve(signal);
    return new Promise((_,reject) => signal.addEventListener('abort', () => reject(new Error('cancelled')), {once:true}));
  }});
  const access = settings.projectConnections;
  await writeFile(join(workspace,'pending.cjs'),`fetch(process.env.VENICE_BASE_URL+'/chat/completions',{method:'POST',headers:{authorization:'Bearer '+process.env.VENICE_API_KEY},body:JSON.stringify({model:'fixture',messages:[{role:'user',content:'test'}]})}).catch(()=>{})`);
  const current = { ...task, workspace };
  const args = {command:'node pending.cjs',connection:'venice'};
  const outbound = {privacy};
  approve(access,current,'venice');
  const command = access.run(current,args,{outbound});
  const signal = await Promise.race([started.promise,command.then(()=>assert.fail('Command ended before reaching the fixture'))]);
  access.revoke(task.id);
  assert.ok(signal.aborted);
  await command;
  await assert.rejects(access.run(current,args,{outbound}),{code:'PROJECT_ACCESS_REQUIRED'});
});

test('denial and ordinary shell approval cannot grant project access', {timeout:60000}, async t => {
  let app;
  t.after(async()=>app?.close());
  const { workspace, dataDir } = await fixture(t);
  let hits = 0;
  const stub = { id:'stub', label:'Test agent', kind:'live',available:true, async turn() {
    return {type:'tool',calls:[{id:'request',name:'process.run',args:{command:'node --version',connection:'venice'}}]};
  }};
  app = await createApp({dataDir,auth:false,startScheduler:false,providers:new Map([[stub.id,stub]]),keychain,
    fetchCatalog:async()=>Response.json({data:[]}),fetchOpenRouterCatalog:async()=>Response.json({data:[]}),
    fetchProviderCatalog:async()=>{hits++;throw new Error('unexpected request')}});
  const rt=app.runtime;
  const {id}=await rt.createTask({objective:'Test the app',workspace,providers:['stub'],execution,permissionRules:[{tool:'process.run',action:'ask'}],acceptance:{mode:'owner'}});
  await rt.run(id);
  const approval=rt.getTask(id).pendingApproval;
  assert.equal(approval.kind,'project_connection');
  const binding={approvalId:approval.id,argsHash:approval.argsHash,resume:false};
  assert.throws(()=>rt.resolveApproval(id,{...binding,decision:'always'}),{code:'INVALID_APPROVAL'});
  assert.throws(()=>rt.resolveApproval(id,{...binding,approvalId:'stale',decision:'allow_connection'}),{code:'APPROVAL_STALE'});
  rt.resolveApproval(id,{...binding,decision:'deny'});
  assert.ok(rt.broker.projectConnections.list(rt.getTask(id),privacy).every(c=>!c.granted));
  assert.equal(hits,0);
});

test('saved projectConnections surface in Environment, compact context, taskContextData, and Venice proxy allows safe venice_parameters only', { skip: !isSandboxSupportedPlatform(), timeout: 90000 }, async t => {
  const { workspace } = await fixture(t);
  const calls = [];
  const settings = await createProviderSettings(new Map(), keychain, {
    fetchImpl: async (url, options) => {
      calls.push({ url, body: JSON.parse(options.body) });
      return Response.json({ choices: [{ message: { content: 'ok' } }] });
    },
  });
  const access = settings.projectConnections;
  const current = { ...task, workspace, objective: 'Run Venice A/B', constraints: [], checks: [], policy: { maxAttempts: 3 }, calls: 0, recoveries: 0, contractVersion: 1 };
  const conns = access.list(current, privacy, { includeOffline: true });
  const ctx = buildContext({ task: current, history: [], files: [], snapshotHash: 'abc', projectConnections: conns });
  const blocks = compileInstructionBlocks(ctx);
  assert.match(blocks.dynamicTail, /Saved project API connections:.*venice \(Venice\)/);
  assert.match(blocks.dynamicTail, /Pass connection: "venice" to process\.run/);
  const compact = formatCompactTurnContext(ctx);
  assert.match(compact, /project_api_connections:[\s\S]*venice \(Venice\)/);
  const data = taskContextData(ctx);
  assert.ok(data.permissions.projectConnections.some(c => c.connection === 'venice' && c.ready === true));

  approve(access, current, 'venice');
  await writeFile(join(workspace, 'venice_probe.cjs'), `
    const token = process.env.VENICE_API_KEY, base = process.env.VENICE_BASE_URL;
    const post = body => fetch(base + '/chat/completions', {
      method: 'POST',
      headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    (async () => {
      const ok = await post({ model: 'claude-opus-5-6', messages: [{ role: 'user', content: 'hi' }], venice_parameters: { include_venice_system_prompt: false } });
      const bad = await post({ model: 'claude-opus-5-6', messages: [{ role: 'user', content: 'hi' }], venice_parameters: { enable_web_search: 'on' } });
      console.log(JSON.stringify({ ok: ok.status, bad: bad.status }));
    })().catch(e => { console.error(e.message); process.exitCode = 1; });
  `);
  const res = await access.run(current, { command: 'node venice_probe.cjs', connection: 'venice' }, { outbound: { privacy } });
  assert.equal(res.exitCode, 0, res.stderr);
  assert.deepEqual(JSON.parse(res.stdout.trim()), { ok: 200, bad: 400 });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, 'https://api.venice.ai/api/v1/chat/completions');
  assert.deepEqual(calls[0].body.venice_parameters, { include_venice_system_prompt: false });
});

test('projectConnections supports GET /v1/models readiness probes and env-configured VENICE_API_KEY', { skip: !isSandboxSupportedPlatform(), timeout: 60000 }, async t => {
  const { workspace } = await fixture(t);
  const prevEnv = process.env.VENICE_API_KEY;
  process.env.VENICE_API_KEY = 'env-venice-secret-999';
  t.after(() => {
    if (prevEnv === undefined) delete process.env.VENICE_API_KEY;
    else process.env.VENICE_API_KEY = prevEnv;
  });
  const emptyKeychain = { async read() { return null; }, async write() {}, async remove() {} };
  const settings = await createProviderSettings(new Map(), emptyKeychain, {
    fetchImpl: async (url, options) => {
      if (url.endsWith('/models') && options.method === 'GET') {
        assert.equal(options.headers.authorization, 'Bearer env-venice-secret-999');
        return Response.json({ data: [{ id: 'venice-uncensored-1-2' }] });
      }
      return Response.json({ error: 'unexpected' }, { status: 404 });
    },
  });
  const access = settings.projectConnections;
  const current = { ...task, workspace };
  assert.ok(access.list(current, privacy).some(c => c.name === 'venice'));
  approve(access, current, 'venice');
  await writeFile(join(workspace, 'models_probe.cjs'), `
    fetch(process.env.VENICE_BASE_URL + '/models', { headers: { authorization: 'Bearer ' + process.env.VENICE_API_KEY } })
      .then(r => r.json()).then(d => console.log(JSON.stringify(d))).catch(e => { console.error(e.message); process.exitCode = 1; });
  `);
  const res = await access.run(current, { command: 'node models_probe.cjs', connection: 'venice' }, { outbound: { privacy } });
  assert.equal(res.exitCode, 0, res.stderr);
  assert.deepEqual(JSON.parse(res.stdout.trim()), { data: [{ id: 'venice-uncensored-1-2' }] });
});

test('projectApi toggle defaults to off, hiding projectConnections from agent prompt and blocking requests until enabled', async t => {
  const { workspace } = await fixture(t);
  const settings = await createProviderSettings(new Map(), keychain);
  const access = settings.projectConnections;
  const offTask = { id: 'chat-off', workspace, execution: { enabled: true, network: true, timeoutMs: 30000 } };
  // UI list (includeOffline: true) still detects saved connections so Privacy modal can render the toggle
  assert.ok(access.list(offTask, privacy, { includeOffline: true }).some(c => c.name === 'venice'));
  // Active runtime list & request are disabled while projectApi is off
  assert.deepEqual(access.list(offTask, privacy), []);
  assert.equal(access.request(offTask, 'venice', privacy), null);
});
