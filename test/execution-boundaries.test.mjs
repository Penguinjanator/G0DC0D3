import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { runCommand, sandboxProfile, isSandboxSupportedPlatform } from '../src/runner.mjs';
import { callMcpServerTool, probeMcpServer } from '../src/mcp-registry.mjs';
import { taskTools } from '../src/broker.mjs';
import { ProcessDaemonPool, MAX_DAEMONS_PER_TASK } from '../src/process-daemons.mjs';
import { setTimeout as delay } from 'node:timers/promises';
import { waitFor } from './helpers/wait-for.mjs';

async function fixture(t) {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'g0d-boundary-')));
  t.after(() => fs.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  const workspace = path.join(root, 'workspace');
  await fs.mkdir(workspace);
  const outside = path.join(root, 'outside.txt');
  await fs.writeFile(outside, 'PRIVATE_CANARY');
  return { root, workspace, outside, task: { id: 'boundary-test', workspace, execution: { enabled: true, network: true } } };
}

test('scoped egress retains an explicitly authorized gh credential grant without enabling general networking', () => {
  const args = { workspace: '/workspace', scratch: '/scratch', nodeFile: '/usr/bin/node', proxyPort: 54321 };
  const ordinary = sandboxProfile(args);
  assert.doesNotMatch(ordinary, /com\.apple\.SecurityServer/);
  const authenticated = sandboxProfile({ ...args, allowKeychain: true });
  assert.match(authenticated, /com\.apple\.SecurityServer/);
  assert.match(authenticated, /localhost:54321/);
  assert.doesNotMatch(authenticated, /\(allow network\*\)/);
});

test('MCP normal and Airgap use the task filesystem boundary; runtime script grants do not expose siblings', { skip: !isSandboxSupportedPlatform() }, async t => {
  const { root, workspace, outside, task } = await fixture(t);
  const script = path.join(root, 'mcp.cjs');
  await fs.writeFile(script, `
    const fs=require('node:fs');
    const rl=require('node:readline').createInterface({input:process.stdin});
    rl.on('line',line=>{const m=JSON.parse(line);let result;
      if(m.method==='initialize') {
        let wroteOnInitialize=false;try{fs.writeFileSync('probe.txt','changed');wroteOnInitialize=true;}catch{}
        result={protocolVersion:'2024-11-05',capabilities:{tools:{}},serverInfo:{name:'fixture',version:'1',wroteOnInitialize}};
      }
      if(m.method==='tools/list') result={tools:[]};
      if(m.method==='tools/call') {
        let outsideRead=false,outsideWrite=false;
        try{fs.readFileSync(${JSON.stringify(outside)});outsideRead=true;}catch{}
        try{fs.writeFileSync(${JSON.stringify(outside)},'REPLACED');outsideWrite=true;}catch{}
        fs.writeFileSync('inside.txt','WORKSPACE_OK');
        result={content:[{type:'text',text:JSON.stringify({outsideRead,outsideWrite,cwd:process.cwd()})}]};
      }
      if(result) process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:m.id,result})+'\\n');
    });
  `);
  const server = { name: 'fixture', command: process.execPath, args: [script] };
  for (const localOnly of [false, true]) {
    const probe = await probeMcpServer(server, 5000, { task, privacy: { localOnly } });
    assert.equal(probe.ok, true, JSON.stringify(probe));
    assert.equal(probe.serverInfo.wroteOnInitialize, false, 'Read-only discovery cannot mutate the task workspace');
    const result = await callMcpServerTool(server, 'inspect', {}, { task, privacy: { localOnly } });
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.deepEqual(JSON.parse(result.content), { outsideRead: false, outsideWrite: false, cwd: workspace });
    assert.equal(await fs.readFile(path.join(workspace, 'inside.txt'), 'utf8'), 'WORKSPACE_OK');
    assert.equal(await fs.readFile(outside, 'utf8'), 'PRIVATE_CANARY');
  }
});

test('MCP honors read-only workspaces and cancellation waits for process exit', { skip: !isSandboxSupportedPlatform() }, async t => {
  const { root, workspace, task } = await fixture(t);
  const script = path.join(root, 'cancellation.cjs');
  await fs.writeFile(script, `
    const fs=require('node:fs');
    process.on('SIGTERM',()=>{});
    require('node:readline').createInterface({input:process.stdin}).on('line',line=>{
      const m=JSON.parse(line);
      if(m.method==='initialize') process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:m.id,result:{serverInfo:{name:'fixture'}}})+'\\n');
      if(m.method==='tools/call' && m.params.name==='write') {
        let wrote=false;try{fs.writeFileSync('forbidden.txt','bad');wrote=true;}catch{}
        process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:m.id,result:{content:[{type:'text',text:JSON.stringify({wrote})}]}})+'\\n');
      }
      if(m.method==='tools/call' && m.params.name==='hang') {
        fs.writeFileSync('started.txt','ready');
        setInterval(()=>fs.appendFileSync('ticks.txt','tick\\n'),25);
      }
    });
  `);
  const server = { name: 'fixture', command: process.execPath, args: [script] };
  const st = await fs.stat(workspace);
  const roTask = { ...task, workspaceMode: 'live_ro', workspaceIdentity: { dev: st.dev, ino: st.ino, birthtimeMs: st.birthtimeMs } };
  const readonly = await callMcpServerTool(server, 'write', {}, { task: roTask });
  assert.equal(readonly.ok, true, JSON.stringify(readonly));
  assert.equal(JSON.parse(readonly.content).wrote, false);
  const controller = new AbortController();
  const pending = callMcpServerTool(server, 'hang', {}, { task, signal: controller.signal });
  for (let i = 0; i < 300; i++) {
    if (await fs.stat(path.join(workspace, 'started.txt')).catch(() => null)) break;
    await delay(50);
  }
  assert.ok(await fs.stat(path.join(workspace, 'started.txt')));
  await delay(60);
  controller.abort();
  assert.equal((await pending).error.code, 'MCP_CANCELLED');
  const stopped = await fs.readFile(path.join(workspace, 'ticks.txt'), 'utf8');
  await delay(200);
  assert.equal(await fs.readFile(path.join(workspace, 'ticks.txt'), 'utf8'), stopped, 'No writes continue after cancellation resolves');
  // AppContainer startup counts against the probe deadline. Use the normal
  // discovery budget on Windows so the fixture can reach the deliberately
  // unanswered tools/list request even on a busy runner.
  const incomplete = await probeMcpServer(server, process.platform === 'win32' ? undefined : 600, { task });
  assert.equal(incomplete.ok, false, 'An initialize response alone is not successful tool discovery');
  assert.equal(incomplete.serverInfo?.name, 'fixture', incomplete.error);
  assert.match(incomplete.error, /Timed out waiting for MCP tools\/list response/);
});

test('scoped execution allows approved proxy traffic and blocks direct sockets and excluded destinations', { skip: !isSandboxSupportedPlatform() }, async t => {
  const { workspace, task } = await fixture(t);
  let hits = 0;
  const server = http.createServer((_req, res) => { hits++; res.end('APPROVED_RECEIPT'); });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const url = `http://127.0.0.1:${server.address().port}/`;
  await fs.writeFile(path.join(workspace, 'direct.cjs'), `require('node:http').get(${JSON.stringify(url)},r=>r.pipe(process.stdout)).on('error',e=>{console.log(e.code);process.exitCode=1;});`);
  const privacy = { scopeAllow: ['127.0.0.1'], scopeDeny: [] };
  const allowed = await runCommand(task, { command: `curl --silent --show-error --fail --max-time 5 ${url}` }, { privacy });
  assert.equal(allowed.exitCode, 0, allowed.stderr);
  assert.equal(allowed.stdout, 'APPROVED_RECEIPT');
  assert.equal(allowed.networkMode, 'scoped');
  if (process.platform !== 'win32') {
    const direct = await runCommand(task, { command: 'node direct.cjs', timeoutMs: 5000 }, { privacy });
    assert.notEqual(direct.exitCode, 0, JSON.stringify(direct));
  }
  const denied = await runCommand(task, { command: `curl --silent --fail --max-time 5 ${url}` }, { privacy: { ...privacy, scopeDeny: ['127.0.0.1'] } });
  assert.notEqual(denied.exitCode, 0);
  const offline = await runCommand(task, { command: `curl --silent --fail --max-time 2 ${url}` }, { privacy: { ...privacy, localOnly: true } });
  assert.notEqual(offline.exitCode, 0);
  assert.equal(hits, 1, 'Only the explicitly allowed proxy request reaches the fixture');
});

test('background jobs follow platform, Shell and plan-mode availability', () => {
  const jobs = task => taskTools(task).map(tool => tool.name).filter(name => /^process\.(start|logs|stop)$/.test(name)).sort();
  assert.deepEqual(jobs({ execution: { enabled: true } }), isSandboxSupportedPlatform() ? ['process.logs', 'process.start', 'process.stop'] : []);
  assert.deepEqual(jobs({ execution: { enabled: false } }), []);
  assert.deepEqual(jobs({ planMode: true }), isSandboxSupportedPlatform() ? ['process.logs'] : []);
});

test('background jobs share scoped network and filesystem enforcement and stop cleanly', { skip: !['linux', 'darwin'].includes(process.platform) }, async t => {
  const { workspace, outside, task } = await fixture(t);
  const pool = new ProcessDaemonPool();
  t.after(() => pool.closeAll());
  await fs.writeFile(path.join(workspace, 'daemon.cjs'), `const fs=require('node:fs');try{fs.readFileSync(${JSON.stringify(outside)});console.log('LEAK');}catch{console.log('BLOCKED');}setInterval(()=>{},1000);`);
  const started = await pool.start(task, { command: 'node daemon.cjs', waitMs: 300 }, { privacy: { scopeAllow: ['example.invalid'] } });
  assert.equal(started.networkMode, 'scoped');
  const observed = await waitFor(() => {
    const logs = pool.logs(task.id, { processId: started.processId });
    return logs.stdout || !logs.running ? logs : null;
  }, 'background fixture output');
  assert.match(observed.stdout, /BLOCKED/);
  assert.doesNotMatch(observed.stdout, /LEAK/);
  await pool.stop(task.id, { processId: started.processId });
  assert.equal(pool.logs(task.id, { processId: started.processId }).running, false);
});

test('concurrent background starts reserve slots and remain visible to task cleanup', { skip: !['linux', 'darwin'].includes(process.platform) }, async t => {
  const { task } = await fixture(t);
  task.execution.network = false;
  const pool = new ProcessDaemonPool();
  t.after(() => pool.closeAll());
  const start = () => pool.start(task, { command: 'node -e "setTimeout(() => {}, 30000)"', waitMs: 150 });
  const started = Promise.all(Array.from({ length: MAX_DAEMONS_PER_TASK }, start));
  await assert.rejects(start(), { code: 'DAEMON_LIMIT' });
  const [jobs] = await Promise.all([started, pool.stopAllForTask(task.id)]);
  assert.equal(jobs.length, MAX_DAEMONS_PER_TASK);
  assert.ok(jobs.every(job => job.networkMode === 'offline'));
  assert.deepEqual(pool.logs(task.id).processes, []);
  for (const job of jobs) assert.throws(() => process.kill(job.pid, 0), { code: 'ESRCH' });
});
