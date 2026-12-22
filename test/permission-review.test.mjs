import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { BrowserPool, findChromiumBinary } from '../src/browser-env.mjs';
import { judgePermissionRisk, permissionSandboxContext } from '../src/overseer.mjs';
import { permissionPrompt, projectEvidence } from '../src/permission-review.mjs';

const inspect = { decision:'inspect', riskLevel:'medium', reason:'Check the package hooks.' };
const allow = { decision:'allow', riskLevel:'low', reason:'Bounded local test.' };
const call = { name:'process.run', args:{ command:'npm test' } };
const snapshot = { files:[{path:'package.json',sha256:'new',
  content: JSON.stringify({scripts:{pretest:'private-untrusted-source',test:'node --test'}})}] };
const evidence = projectEvidence(call, snapshot, {files:[{path:'package.json',sha256:'old'}]});

async function exercise(replies, options = {}) {
  const sent = [];
  const provider = {id:'fixture',kind:'local',available:true,async draft(messages) {
    sent.push({system:messages[0].content, user:JSON.parse(messages[1].content)});
    return {text:JSON.stringify(replies.shift())};
  }};
  const verdict = await judgePermissionRisk({provider,toolName:call.name,args:call.args,
    evidence, objective:'Check the package', ...options});
  return {sent, verdict};
}

test('one bounded inspection uses only derived facts and preserves the exact action', async () => {
  const {sent, verdict} = await exercise([inspect, {decision:'ask',riskLevel:'medium',reason:'Check the pretest hook.'}]);
  assert.equal(verdict.decision,'ask');
  assert.equal(sent.length,2);
  assert.equal(sent[0].user.project.state,'modified');
  assert.deepEqual(sent[1].user.inspection, {hasPreHook:true,hasPostHook:false,entry:'standard check'});
  assert.deepEqual(sent[1].user.args,call.args);
  assert.doesNotMatch(JSON.stringify(sent),/private-untrusted-source/);
  assert.match(sent[0].system,/inspect \/ medium/);
  assert.doesNotMatch(sent[1].system,/inspect \/ medium/);
  assert.equal((await exercise([inspect, allow])).verdict.decision,'allow');
  assert.equal((await exercise([allow])).sent.length,1);
});

test('repeat inspection, invented requests, non-low and malformed approvals never execute', async () => {
  for (const [replies, expected] of [
    [[inspect, inspect],2], [[{...inspect,path:'invented'}],1],
    [[inspect,{...allow,riskLevel:'high'}],2], [[{...allow,tool:'invented'}],1],
  ]) {
    const {sent,verdict} = await exercise(replies);
    assert.equal(sent.length,expected);
    assert.equal(verdict.decision,'ask');
  }
  assert.equal((await exercise([inspect],{evidence:{}})).verdict.decision,'ask');
});

test('a reviewer gets relevant guidance, constraints, scope and no unrelated project data', async () => {
  assert.match(permissionPrompt('browser.eval'),/current origin/);
  assert.doesNotMatch(permissionPrompt('browser.act'),/package hooks/);
  assert.match(permissionPrompt('mcp.call'),/recipient/);
  assert.match(permissionPrompt('repo.move'),/move destinations/);
  const {sent} = await exercise([allow], {objective:'a'.repeat(950)+'Keep original files.',sandboxContext:{workspaceMode:'live_rw'}});
  assert.equal(sent[0].user.contextAbbreviated,true);
  assert.match(sent[0].user.objective,/Keep original files/);
  assert.equal(sent[0].user.sandboxContext.workspaceMode,'live_rw');
  assert.doesNotMatch(sent[0].system,/inside the owner's isolated/);
  assert.deepEqual(projectEvidence({...call,args:{command:'npm test',cwd:'child'}}, snapshot, snapshot),{});
  assert.deepEqual(projectEvidence(call,null,snapshot),{});
});

test('screened browser controls reveal bounded hints and fail closed on changed labels or navigation', {timeout:30000}, async t => {
  if (!await findChromiumBinary()) return t.skip('Chromium unavailable');
  const pool = new BrowserPool({forceHeadless:true});
  const server = http.createServer((_req,res) => {
    res.writeHead(200,{'content-type':'text/html'});
    res.end('<button id="next" onclick="window.clicked=true">Next private-label</button><input type=password value=private-value><a href="/private-path?token=private-query">View</a>');
  });
  await new Promise(resolve => server.listen(0,'127.0.0.1',resolve));
  t.after(async () => { await pool.closeAll(); await new Promise(resolve => server.close(resolve)); });
  const origin = 'http://127.0.0.1:' + server.address().port;
  const outbound = {privacy:{localOnly:true}};
  const id = 'review';
  await pool.open(id,{url:origin+'/private-path?secret=private-query',waitMs:0},outbound);
  const snap = await pool.snapshot(id,{});
  const args = {action:'click',ref:snap.elements.find(e=>e.text?.includes('Next')).ref,waitMs:0};
  const reviewed = await pool.reviewTarget(id,args);
  assert.deepEqual(reviewed.browser,{origin,control:'button',hints:['next'],submitsForm:false});
  const anchor = await pool.reviewTarget(id,{action:'click',selector:'a'});
  assert.equal(anchor.browser.destinationOrigin,origin);
  const pwd = await pool.reviewTarget(id,{action:'type',selector:'input',text:'private-typed'});
  assert.ok(pwd.needsOwner);
  assert.doesNotMatch(JSON.stringify([reviewed,anchor,pwd]),/private-/);
  await pool.evaluate(id,{expression:'document.querySelector("button").textContent = "Delete"'},outbound);
  await assert.rejects(pool.act(id,args,outbound,{reviewedTarget:reviewed.fingerprint}),{code:'PERMISSION_DENIED'});
  assert.equal((await pool.evaluate(id,{expression:'Boolean(window.clicked)'},outbound)).result,'false');
  const current = await pool.reviewTarget(id,args);
  assert.deepEqual(current.browser.hints,['delete']);
  await pool.act(id,args,outbound,{reviewedTarget:current.fingerprint});
  assert.equal((await pool.evaluate(id,{expression:'Boolean(window.clicked)'},outbound)).result,'true');
  const before = await pool.reviewTarget(id,{expression:'true'});
  await pool.evaluate(id,{expression:'history.pushState(null,"","/changed")'},outbound);
  await assert.rejects(pool.evaluate(id,{expression:'true'},outbound,{reviewedTarget:before.fingerprint}),{code:'PERMISSION_DENIED'});
});

test('review distinguishes a one-shot wake from recurring automation and flags consequential controls', async () => {
  for (const [args, expected] of [
    [{durationSeconds:60}, /single wake/],
    [{intervalSeconds:60}, /20 wake-ups, every 60 seconds/],
    [{intervalSeconds:120,maxIterations:3}, /3 wake-ups, every 120 seconds/],
  ]) {
    const {sent} = await exercise([allow], {toolName:'task.schedule',args:{...args,prompt:'Check progress.'},evidence:{}});
    assert.match(sent[0].user.effect.timing,expected);
  }
  const {sent} = await exercise([allow],{toolName:'browser.act',args:{action:'click',ref:'e17'},
    evidence:{browser:{hints:['share'],submitsForm:false}}});
  assert.match(sent[0].user.effect,/consequential/);
});

test('permission review gives reasoning models full token budget and honors bounded medium-risk allow verdicts', async () => {
  let capturedMaxTokens = 0;
  const provider = {
    id: 'reasoning-overseer',
    kind: 'http',
    available: true,
    async draft(_messages, _signal, maxTokens) {
      capturedMaxTokens = maxTokens;
      return {
        type: 'message',
        finish: 'stop',
        text: JSON.stringify({
          decision: 'allow',
          riskLevel: 'medium',
          reason: 'Task-aligned bounded check within existing grants.'
        })
      };
    }
  };
  const verdict = await judgePermissionRisk({
    provider,
    toolName: 'process.run',
    args: { command: 'npm run lint' },
    sandboxContext: permissionSandboxContext(
      { workspaceMode: 'copy', execution: { enabled: true, network: false } },
      { name: 'process.run', args: { command: 'npm run lint' } }, {}
    ),
    objective: 'Run project linter'
  });
  assert.ok(capturedMaxTokens >= 4096, `expected >= 4096 maxTokens, got ${capturedMaxTokens}`);
  assert.equal(verdict.ok, true);
  assert.equal(verdict.decision, 'allow');
  assert.equal(verdict.riskLevel, 'medium');
});

test('medium approvals require a known routine command in an offline disposable copy', async () => {
  const task = { workspaceMode: 'copy', execution: { enabled: true, network: false } };
  const medium = { ...allow, riskLevel: 'medium' };
  for (const [changes, args] of [
    [{ workspaceMode: 'live_rw' }, call.args],
    [{ execution: { enabled: true, network: true } }, call.args],
    [{ extraDirectories: [{ alias: 'docs', access: 'rw' }] }, call.args],
    [{}, { ...call.args, connection: 'fixture' }],
    [{}, { command: 'npm test && npm run publish' }],
    [{}, { command: 'npm install --ignore-scripts' }],
  ]) {
    const sandboxContext = permissionSandboxContext({ ...task, ...changes }, { ...call, args }, {});
    const { verdict } = await exercise([medium], { sandboxContext, args });
    assert.equal(verdict.decision, 'ask');
    assert.equal(verdict.ok, false);
  }
  const missing = await exercise([medium]);
  assert.equal(missing.verdict.decision, 'ask');
  assert.doesNotMatch(missing.sent[0].system, /allow \/ medium/);
  const sandboxContext = permissionSandboxContext(task, call, {});
  const bounded = await exercise([medium], { sandboxContext });
  assert.equal(bounded.verdict.decision, 'allow');
  assert.match(bounded.sent[0].system, /allow \/ medium/);
  for (const reply of [{ ...medium, extra: true }, { ...medium, riskLevel: 'high' }, { ...medium, reason: '' }]) {
    assert.equal((await exercise([reply], { sandboxContext })).verdict.decision, 'ask');
  }
  assert.equal((await exercise([{ ...medium, decision: 'deny' }], { sandboxContext })).verdict.decision, 'deny');
});
