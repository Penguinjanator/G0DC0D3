import test from 'node:test';
import assert from 'node:assert/strict';
import { callOverseerChain, judgePermissionRisk } from '../src/overseer.mjs';
import { HttpProvider } from '../src/providers.mjs';
import { createVeniceCatalog, veniceEndpoint } from '../src/venice-catalog.mjs';

const action = { objective:'Check syntax', toolName:'process.run', args:{command:'node --check app.js'} };
const approval = {type:'message', finish:'done', text:JSON.stringify({decision:'allow',riskLevel:'low',reason:'Syntax only.'})};

test('only permission reviews use low effort on Venice routes explicitly advertising it', async t => {
  const saved = new HttpProvider({ id:'saved', label:'Venice', baseUrl:veniceEndpoint, model:'alpha', credential:'test-only' });
  t.after(() => saved.close());
  const capabilities = { supportsReasoning:true, supportsReasoningEffort:true, reasoningEffortOptions:['low','high'] };
  const catalog = createVeniceCatalog(new Map([[saved.id,saved]]), async () => Response.json({
    data:[{ id:'alpha', type:'text', model_spec:{ capabilities } }]
  }));
  const requests = [];
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    requests.push(JSON.parse(init.body));
    return Response.json({ choices:[{ finish_reason:'stop', message:{ role:'assistant', content:approval.text } }] });
  });
  async function review(provider, effort) {
    const count = requests.length;
    const result = await judgePermissionRisk({provider, ...action});
    assert.equal(result.decision, 'allow', result.reason);
    assert.equal(requests.length, count + 1);
    assert.equal(requests.at(-1).reasoning_effort, effort);
    assert.equal(requests.at(-1).tools, undefined);
  }
  await review(saved, undefined);
  await catalog.list();
  for (const provider of [saved, catalog.get('venice-catalog:alpha')]) {
    await review(provider, 'low');
    await callOverseerChain({ provider, system:'Audit', user:'Check the work' });
    assert.equal(requests.at(-1).reasoning_effort, undefined);
  }
  capabilities.reasoningEffortOptions = ['high'];
  await catalog.list(true);
  await review(saved, undefined);
  capabilities.reasoningEffortOptions = ['low'];
  capabilities.supportsReasoningEffort = false;
  await catalog.list(true);
  await review(catalog.get('venice-catalog:alpha'), undefined);
});

test('unresponsive reviewers and approvals returned on abort cannot outlive the permission deadline', async t => {
  t.mock.timers.enable({ apis:['setTimeout'] });
  t.mock.method(performance, 'now', () => 0);
  for (const ignore of [true, false]) {
    let signal;
    const provider = {id:'stuck-' + ignore, kind:'http', draft(_, s) {
      signal = s;
      return new Promise(resolve => {
        if (!ignore) s.addEventListener('abort', () => resolve(approval), {once:true});
      });
    }};
    const pending = judgePermissionRisk({provider, ...action});
    t.mock.timers.tick(11999);
    assert.equal(signal.aborted, false);
    t.mock.timers.tick(1);
    const result = await pending;
    assert.equal(signal.aborted, true);
    assert.equal(result.decision, 'ask');
    assert.match(result.reason, /timed out/);
  }
});

test('partial verdicts, refusals, unexpected tool calls and policy changes cannot authorize or switch reviewers', async () => {
  let backups = 0;
  const backup = {id:'backup', draft() { backups++; return approval; }};
  for (const response of [{finish:'length'}, {finish:'refusal'}, {type:'tool'}, {text:'unstructured'}, null]) {
    const policy = new AbortController();
    const provider = {id:'primary', draft() {
      if (!response) policy.abort();
      return {...approval,...response};
    }};
    const result = await judgePermissionRisk({provider, ...action, policySignal:policy.signal, backupProviders:[backup]});
    assert.equal(result.decision, 'ask');
    assert.equal(result.ok, false);
  }
  assert.equal(backups, 0);
});

test('failover and evidence inspection share one deadline and stay with the inspecting reviewer', async t => {
  t.mock.timers.enable({apis:['setTimeout']});
  let now = 0;
  t.mock.method(performance, 'now', () => now);
  const provider = {id:'busy', async draft() {
    now += 5000;
    return {type:'error', message:'Unavailable'};
  }};
  let followUp;
  const backup = {id:'inspector', async draft(messages, signal) {
    if (!JSON.parse(messages[1].content).inspection) {
      now += 4000;
      return {text:JSON.stringify({decision:'inspect', riskLevel:'medium', reason:'Check hooks.'})};
    }
    followUp = signal;
    return new Promise(() => {});
  }};
  const pending = judgePermissionRisk({provider, backupProviders:[backup],
    objective:'Run tests', toolName:'process.run', args:{command:'npm test'},
    evidence:{inspection:{hasPreHook:false,hasPostHook:false,entry:'standard check'}}});
  await new Promise(resolve => setImmediate(resolve));
  t.mock.timers.tick(2999);
  assert.equal(followUp.aborted, false);
  t.mock.timers.tick(1);
  assert.equal((await pending).decision, 'ask');
  assert.equal(followUp.aborted, true);
});

test('an overdue reply is rejected even if the event loop has not run the timer yet', async t => {
  let now = 0;
  t.mock.method(performance, 'now', () => now);
  const provider = {id:'delayed', draft() { now += 12001; return approval; }};
  const result = await judgePermissionRisk({provider, ...action});
  assert.equal(result.decision, 'ask');
  assert.match(result.reason, /timed out/);
});
