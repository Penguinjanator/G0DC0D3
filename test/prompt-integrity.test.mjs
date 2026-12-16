import test from 'node:test';
import assert from 'node:assert/strict';
import { compileInstructions, taskContextData, formatCompactTurnContext, formatUnifiedContextBlock,
  buildToolPlaybook, buildCompactFastPlaybook } from '../src/prompts.mjs';
import { buildCatalogSystemPrompt } from '../src/prompt-transparency.mjs';
import { judgePermissionRisk } from '../src/overseer.mjs';
import { evaluateOverseerConsensus } from '../src/overseer-consensus.mjs';
import { cleanInstantTitle, generateWittyChatTitle } from '../src/title-gen.mjs';
import { buildVisualizerPayload, formatVisualizerSnapshot } from '../src/visualizer.mjs';
import { forgeTaskMegaprompt, formatJudgeRubricBlock } from '../src/metacognition.mjs';
import { reframe } from '../src/reframe.mjs';

const task = { id: 'demo', objective: 'Review the draft.', workspaceKind: 'conversation', execution: { enabled: true, network: true } };
const provider = (reply, seen = []) => ({
  id: 'local:fixture', kind: 'http', tier: 'local', model: 'fixture', baseUrl: 'http://127.0.0.1:1/v1',
  draft: async messages => {
    seen.push(messages);
    if (!reply) throw new Error('fixture unavailable');
    return { type: 'message', text: JSON.stringify(reply) };
  },
});

test('Plan, filtered Build and granted Build describe the effective shell in all layouts', () => {
  for (const workspaceKind of ['conversation', 'project']) {
    for (const effort of ['fast', 'medium', 'high', 'max']) {
      for (const [planMode, granted] of [[true, false], [false, false], [false, true]]) {
        const tools = [{name:'repo.read'}, ...(granted ? [{name:'process.run'}] : [])];
        const ctx = { task: { ...task, workspaceKind, effort, planMode }, tools };
        const catalog = buildCatalogSystemPrompt(ctx);
        assert.equal(catalog.includes('Commands: enabled'), granted);
        assert.equal(catalog.includes('Plan Mode (read-only)'), planMode);
        assert.equal(compileInstructions(ctx).includes('process.run enabled'), granted);
        assert.equal(formatCompactTurnContext(ctx).includes('shell_commands: enabled'), granted);
        const permissions = taskContextData(ctx).permissions.execution;
        assert.equal(permissions.enabled, granted);
        assert.equal(permissions.network, granted);
        assert.doesNotMatch(buildCatalogSystemPrompt(ctx, { enableTools: false }), /Commands: enabled/);
      }
    }
  }
});

test('chat and engineering overrides are independent and explicit tool-free effort always wins', () => {
  const transparency = { prompts: { agentContract:'ENGINEERING_MARK', conversationContract:'PLAIN_MARK' } };
  const chat = compileInstructions({ task, transparency });
  const project = compileInstructions({ task: {...task, workspaceKind:'project'}, transparency });
  assert.match(chat, /PLAIN_MARK/);
  assert.doesNotMatch(chat, /ENGINEERING_MARK/);
  assert.match(project, /ENGINEERING_MARK/);
  assert.doesNotMatch(project, /PLAIN_MARK/);
  for (const effort of ['Fast','Medium','High','Max']) {
    const ctx = { task: {...task, effort}, transparency: { prompts: { ['effort'+effort]: 'CUSTOM_EFFORT' } } };
    assert.match(buildCatalogSystemPrompt(ctx, { enableTools: false }), /CUSTOM_EFFORT/);
  }
});

test('playbooks distinguish dispatch from verification and history snippets from complete records', () => {
  for (const playbook of [buildToolPlaybook, buildCompactFastPlaybook]) {
    const text = playbook(['browser.open','browser.act','browser.snapshot','artifact.render','task.history']);
    assert.match(text, /actionDispatched/);
    assert.match(text, /truncated.*nextAfterSeq/);
    assert.doesNotMatch(text, /write self-contained/);
  }
  const shell = buildToolPlaybook(['process.run','process.start','process.stop'], { execEnabled: true });
  assert.match(shell, /restart command/);
  assert.doesNotMatch(shell, /leave .*server running/);
});

test('deep recall distinguishes two identical chat titles and respects clean mode', () => {
  const data = { relevantConversations: ['first','second'].map(id => ({ id, title: 'Review' })) };
  const full = formatUnifiedContextBlock(data, { contextMode:'full' });
  assert.match(full, /chat first/);
  assert.match(full, /chat second/);
  assert.equal(formatUnifiedContextBlock(data, { contextMode:'clean' }), '');
});

test('automatic permission needs explicit low risk and preserves explicit denial', async () => {
  for (const riskLevel of [undefined, null, 'medium', 'high', 'critical', 'unknown', 'low']) {
    const result = await judgePermissionRisk({ provider:provider({ decision:'allow', riskLevel, reason:'fixture' }),
      toolName:'repo.read', args:{ path:'notes.txt' }, objective:task.objective });
    assert.equal(result.decision, riskLevel === 'low' ? 'allow' : 'ask');
    assert.equal(result.ok, riskLevel === 'low');
  }
  const deny = await judgePermissionRisk({ provider:provider({decision:'deny',riskLevel:'high',reason:'fixture'}),toolName:'repo.read',args:{} });
  assert.equal(deny.decision, 'deny');
});

test('mandatory consensus survives maximum preferences and final constraints reach both reviewers', async () => {
  const seen = [];
  const reviewers = ['first','second'].map(id => ({...provider({verdict:'approve',completenessScore:95,reason:'Checked.'},seen),id}));
  await evaluateOverseerConsensus({task:{...task,objective:'Review. '.repeat(400)+'Use French.'}, reviewers,
    customInstructions:'a'.repeat(1200), replyText:'x'.repeat(3000)+'Last check failed.'});
  assert.equal(seen.length, 2);
  for (const messages of seen) {
    assert.match(messages[0].content, /Consensus Gate Round 1/);
    assert.match(messages.at(-1).content, /Use French\./);
    assert.match(messages.at(-1).content, /Last check failed/);
  }
});

test('title generation protects flagged text on initial, absent, failed and successful paths', async () => {
  const secret = 'PRIVATE_FIXTURE_MARKER';
  const objective = 'Review ' + secret;
  assert.equal(cleanInstantTitle(objective, 'New conversation', [secret]), 'New conversation');
  for (const reply of [undefined, null, {title:secret}, {title:'Garden notes'}]) {
    const seen = [];
    const providers = new Map(reply === undefined ? [] : [['fixture', provider(reply, seen)]]);
    const runtime = { providers, outboundOptions: () => ({extraSecrets:[secret]}) };
    const result = await generateWittyChatTitle({runtime, task:{...task, objective, followups:[{message:'z'.repeat(192)+secret}]}});
    assert.equal(result.title, reply?.title === 'Garden notes' ? 'Garden notes' : 'New conversation');
    assert.doesNotMatch(JSON.stringify(seen), /PRIVATE_/);
  }
});

test('large visualizer snapshots retain valid JSON, the newest event and the last failure', async () => {
  const events = Array.from({length:60}, (_,i) => ({seq:i+1,type:'tool.completed',
    data:{name:'repo.read', args:{path:'sample/'+i+'x'.repeat(i === 3 ? 9500 : 130)},result:{ok:i!==3}}}));
  const payload = await buildVisualizerPayload(task, events);
  const wire = formatVisualizerSnapshot(payload);
  assert.ok(wire.length <= 12000);
  const snapshot = JSON.parse(wire);
  assert.equal(snapshot.events.at(-1).seq, 60);
  assert.deepEqual(snapshot.events.filter(e => !e.ok).map(e => e.seq), [4]);
  assert.equal(payload.events.length, 30);
  const small = await buildVisualizerPayload(task);
  assert.equal(formatVisualizerSnapshot(small), JSON.stringify(small));
});

test('Forge preserves the final language instruction, filters malformed criteria and respects voice on retry', async () => {
  const seen = [];
  const objective = 'Review the garden plan. '.repeat(200)+'Use French only.';
  const brief = await forgeTaskMegaprompt({objective, architectProvider:provider({
    intentLock:'Use English.', executionPlan:'Write a review.', rubric:[{check:'Style'},'Readable']
  },seen)});
  assert.match(seen[0].at(-1).content, /Use French only/);
  assert.match(formatJudgeRubricBlock(brief), /Readable/);
  assert.doesNotMatch(formatJudgeRubricBlock(brief), /object Object/);
  const retry = reframe('Write a playful haiku.', 2, '', {isConversation:true});
  assert.match(retry.objective, /tone.*language[\s\S]*playful haiku/);
  assert.doesNotMatch(retry.objective, /academic|technical research/);
});
