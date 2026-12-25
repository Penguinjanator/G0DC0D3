import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm, realpath } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { probeMcpServer, callMcpServerTool } from '../src/mcp-registry.mjs';
import { isSandboxSupportedPlatform } from '../src/runner.mjs';
import { Store } from '../src/store.mjs';
import { Broker } from '../src/broker.mjs';

test('MCP preserves split UTF-8 and reports truncation and tool errors through the broker', { skip: !isSandboxSupportedPlatform(), timeout: 30000 }, async t => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'g0d-mcp-text-')));
  const workspace = path.join(root, 'workspace'); await mkdir(workspace);
  const script = path.join(root, 'fixture.cjs');
  await writeFile(script, `
    const rl = require('node:readline').createInterface({input:process.stdin});
    function send(id,result,exit=false) {
      const data=Buffer.from(JSON.stringify({jsonrpc:'2.0',id,result})+(exit?'':'\\n'));
      const at=data.indexOf(Buffer.from('界'));
      const split=at<0?Math.floor(data.length/2):at+1;
      process.stdout.write(data.subarray(0,split));
      setTimeout(()=>process.stdout.write(data.subarray(split),()=>{if(exit)process.exit(0)}),30);
    }
    rl.on('line',line=>{const m=JSON.parse(line);
      if(m.method==='initialize')send(m.id,{protocolVersion:'2024-11-05',capabilities:{tools:{}},serverInfo:{name:'界 fixture',version:'1'}});
      if(m.method==='tools/list')send(m.id,{tools:[{name:'inspect',description:'界 🌍 café',inputSchema:{type:'object'}}]});
      if(m.method==='tools/call') {
        const large=m.params.name==='large';
        send(m.id,{content:[{type:'text',text:large?'界'.repeat(25000):'界 🌍 café'}],isError:large},m.params.name==='tail');
      }
    });
  `);
  const server = { name: 'fixture', command: process.execPath, args: [script] };
  const store = new Store(path.join(root, 'state'));
  const task = store.createTask({ id: 'mcp-text-fixture', workspace, status: 'running', epoch: 1, execution: { enabled: true, network: false } });
  const broker = new Broker({ store, mcpRegistry: { load: async () => ({ fixture: server }), clearTransient: async () => {} } });
  t.after(async () => { await broker.close(); store.close(); await rm(root, { recursive: true, force: true }); });
  const probe = await probeMcpServer(server, 5000, { task });
  assert.equal(probe.ok, true, JSON.stringify(probe));
  assert.equal(probe.serverInfo.name, '界 fixture');
  assert.equal(probe.toolSchemas[0].description, '界 🌍 café');
  for (const toolName of ['inspect', 'tail']) {
    const result = await callMcpServerTool(server, toolName, {}, { task });
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(result.content, '界 🌍 café');
    assert.equal(result.truncated, false);
  }
  const call = { id: 'large', name: 'mcp.call', args: { server: 'fixture', tool: 'large' } };
  const result = await broker.execute(task.id, call, { epoch: 1 });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.isError, true, 'a transport receipt must preserve tool-level failure');
  assert.equal(result.truncated, true);
  assert.equal(result.content, '界'.repeat(24000));
  assert.equal(result.untrustedExternalContent, true);
  assert.deepEqual(await broker.execute(task.id, call, { epoch: 1 }), result, 'replay preserves the bounded result and flags');
});
