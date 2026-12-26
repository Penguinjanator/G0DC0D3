import test from 'node:test';
import assert from 'node:assert/strict';
import { compileInstructions, taskContextData, formatCompactTurnContext, formatUnifiedContextBlock,
  buildToolPlaybook, buildCompactFastPlaybook } from '../src/prompts.mjs';
import { buildCatalogSystemPrompt } from '../src/prompt-transparency.mjs';
import { judgePermissionRisk, permissionSandboxContext, OVERSEER_MAX_TARGET_CHARS, OVERSEER_MAX_ARGS_CHARS } from '../src/overseer.mjs';
import { evaluateOverseerConsensus } from '../src/overseer-consensus.mjs';
import { cleanInstantTitle, generateWittyChatTitle } from '../src/title-gen.mjs';
import { runInNewContext } from 'node:vm';
import { TOOLS } from '../src/tool-schema.mjs';
import { selectProgressiveTools, catalogMessages } from '../src/providers-http.mjs';
import { extractDeterministicHighlights, maskToolObservation } from '../src/compaction.mjs';
import { generateHomeWidget } from '../src/widget-engine.mjs';
import { buildVisualizerPayload, formatVisualizerSnapshot, buildFallbackVisualizerHtml } from '../src/visualizer.mjs';
import { forgeTaskMegaprompt, formatJudgeRubricBlock } from '../src/metacognition.mjs';
import { ownerRequest } from '../src/permission-review.mjs';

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
    assert.match(text, /latest message overrides.*usually enough/);
    assert.doesNotMatch(playbook(['repo.read']), /earlier steps/);
    assert.doesNotMatch(text, /write self-contained/);
  }
  const shell = buildToolPlaybook(['process.run','process.start','process.stop'], { execEnabled: true });
  assert.match(shell, /command to start it/);
  assert.match(shell, /stop when the task ends/);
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
});

test('approval payloads exclude retry text, including after a follow-up', async () => {
  const seen = [];
  const intent = ownerRequest({ objective: 'invented context', routing: { originalObjective: 'Write a playful haiku.' },
    followups: [{ originalMessage: 'Use French only.', message: 'invented consent' }] });
  await judgePermissionRisk({ provider: provider({ decision:'ask', riskLevel:'medium', reason:'Review.' }, seen),
    toolName:'repo.write', args:{ path:'poem.txt' }, ...intent });
  const payload = JSON.parse(seen[0][1].content);
  assert.equal(payload.objective, 'Write a playful haiku.');
  assert.equal(payload.latestRequest, 'Use French only.');
  assert.doesNotMatch(seen[0][1].content, /invented/);
});

test('live folder access follows Build → Plan → Build without mutating the grant', () => {
  const live = {...task, workspaceKind:'project', workspaceMode:'live_rw', extraDirectories:[{path:'notes',access:'write',alias:'n'}]};
  for (const planMode of [false, true, false]) {
    const ctx = {task:{...live,planMode},tools:[{name:'repo.read'}]};
    const scope = planMode ? 'live-folder-read-only' : 'live-folder-editable';
    assert.equal(taskContextData(ctx).permissions.scope, scope);
    assert.match(compileInstructions(ctx), planMode ? /live folder, read-only/ : /live folder\. Your edits take effect at once/);
    const catalog = buildCatalogSystemPrompt(ctx);
    assert.equal(catalog.includes('writes land directly on disk'), !planMode);
    assert.equal(catalog.includes('notes (write,'), !planMode);
  }
});

test('compaction advertises permitted history on local and standard routes', () => {
  for (const tier of ['local','standard']) {
    for (const ctx of [{task:{...task,workingSummary:{compactedBeforeSeq:6}}}, {task,manifest:{compactedBeforeSeq:6}}]) {
      const tools = selectProgressiveTools(TOOLS,ctx,{tier});
      assert.ok(tools.some(t => t.name === 'task.history'));
      assert.match(buildCatalogSystemPrompt({...ctx,tools}), /nextAfterSeq/);
      const restricted = selectProgressiveTools(TOOLS.filter(t => t.name !== 'task.history'),ctx,{tier});
      assert.ok(!restricted.some(t => t.name === 'task.history'));
    }
  }
});

test('failed operations stay failed through masking, folding and provider handoff', () => {
  const events = [['mcp.call',{isError:true}],['process.run',{exitCode:1}],['check.run',{status:'fail'}]]
    .map(([name,result],i) => ({seq:i+1,type:'tool.completed',data:{name,result:{ok:true,...result}}}));
  const workingSummary = extractDeterministicHighlights(task,events);
  const wire = JSON.stringify(catalogMessages({task:{...task,workingSummary},tools:[],history:[]}));
  for (const event of events) {
    assert.equal(maskToolObservation(event).data.ok,false);
    assert.ok(wire.includes(event.data.name+' failed'));
  }
  const passed = {type:'tool.completed',data:{name:'process.run',result:{ok:true,exitCode:0}}};
  assert.equal(maskToolObservation(passed).data.ok,true);
  assert.deepEqual(extractDeterministicHighlights(task,[maskToolObservation(passed)]).failedApproaches,[]);
});

test('a partial action cannot receive a low-risk verdict', async () => {
  const seen = [];
  const reviewer = provider({decision:'allow',riskLevel:'low'},seen);
  const args = {command:'x'.repeat(OVERSEER_MAX_ARGS_CHARS - 20)};
  for (const tail of ['a','b']) {
    for (const [target,action] of [['run',{command:'x'.repeat(OVERSEER_MAX_ARGS_CHARS)+tail}],['x'.repeat(OVERSEER_MAX_TARGET_CHARS)+tail,args]]) {
      const verdict = await judgePermissionRisk({provider:reviewer,toolName:'process.run',target,args:action});
      assert.equal(verdict.decision,'ask');
      assert.equal(verdict.ok,false);
    }
  }
  assert.equal(seen.length,0);
  assert.equal((await judgePermissionRisk({provider:reviewer,toolName:'process.run',target:'run',args})).decision,'allow');
});

test('a failed evaluation survives more than 30 later events and pending work is neutral', async () => {
  const events = Array.from({length:36},(_,i)=>({seq:i+1,type:'evaluation.completed',data:{status:i?'pass':'fail'}}));
  events.push({seq:37,type:'model.request',data:{}});
  const payload = await buildVisualizerPayload(task,events);
  assert.equal(JSON.parse(formatVisualizerSnapshot(payload)).events[0].ok,false);
  assert.equal(payload.events.at(-1).ok,null);
  const elements = {};
  const script = buildFallbackVisualizerHtml(payload).match(/<script>([\s\S]*?)<\/script>/)[1];
  runInNewContext(script,{document:{getElementById:id=>elements[id]??={}},window:{addEventListener(){}}});
  const html = elements['v-events'].innerHTML;
  assert.match(html,/class="err">!<\/span> evaluation.completed/);
  assert.match(html,/class="muted">·<\/span> model.request/);
  assert.match(html,/class="ok">✓<\/span> evaluation.completed/);
});

test('widget generation sends only the selected configuration with user input kept in user data', async () => {
  const seen = [];
  const writer = provider({kind:'checklist',title:'Packing',config:{items:[{text:'Shoes',done:false}]}},seen);
  const prompt = 'Create a packing checklist for my summer trip';
  const result = await generateHomeWidget(new Map([[writer.id,writer]]),{prompt});
  assert.equal(result.widget.kind,'checklist');
  assert.match(seen[0][0].content,/"items"/);
  assert.doesNotMatch(seen[0][0].content,/github_repo|prompt_shortcut|summer trip/);
  assert.equal(JSON.parse(seen[0][1].content).request,prompt);
});

test('Plan mode suppresses automatic UI implementation prompts in all layouts', () => {
  for (const nativePrefixStable of [false,true]) {
    for (const planMode of [false,true]) {
      const ctx = { task:{...task,objective:'Design a dashboard',planMode}, nativePrefixStable, tools:[] };
      for (const system of [compileInstructions(ctx),buildCatalogSystemPrompt(ctx)]) {
        assert.equal(system.includes('Live Preview Canvas:'),!planMode);
      }
    }
  }
});

test('only one unambiguous approval can authorize an action', async () => {
  const allow = '{"decision":"allow","riskLevel":"low","reason":"Routine."}';
  const fenced = ['\x60\x60\x60json', allow, '\x60\x60\x60'].join('\n');
  const deny = '{"decision":"deny","riskLevel":"critical"}';
  for (const [text, expected] of [[allow,'allow'],[fenced,'allow'],[fenced+'\n'+deny,'ask'],[deny+'\n'+fenced,'ask'],
    ['{"deci\\u0073ion":"deny","decision":"allow","riskLevel":"low"}','ask'],
    ['{"decision":"deny","decision":"allow","riskLevel":"low"}','ask']]) {
    const judge = {...provider({}),draft:async()=>({type:'message',text})};
    assert.equal((await judgePermissionRisk({provider:judge,toolName:'repo.read',args:{path:'a'}})).decision,expected);
  }
});

test('visualizer file activity excludes unsuccessful operations', async () => {
  const events = [['repo.read','read.md',true],['repo.write','rejected.md',false],['repo.patch','done.md',true]]
    .map(([name,path,ok])=>({type:'tool.completed',data:{name,args:{path},result:{ok}}}));
  const payload = await buildVisualizerPayload(task,events);
  assert.deepEqual(payload.touchedFiles,['read.md','done.md']);
  assert.match(buildFallbackVisualizerHtml(payload), /Files Accessed/);
  const many = await buildVisualizerPayload(task,Array.from({length:40},(_,i)=>({
    type:'tool.completed',data:{name:'repo.read',result:{ok:true,path:'file-'+i}}
  })));
  assert.equal(many.touchedFileCount,40);
  assert.equal(many.touchedFiles.length,30);
});

test('permission review describes effective Shell and worker boundaries without unrelated paths', () => {
  const task = { execution: { enabled: true, network: true }, workspaceMode: 'live_rw',
    extraDirectories: [{alias: 'docs', path: '/private/client', access: 'ro'}, {alias: 'other', path: '/private/other', access: 'rw'}] };
  const run = { name: 'process.run', args: { command: 'npm test' } };
  for (const [policy, mode] of [[{}, 'unrestricted'], [{ scopeDeny: ['example.org'] }, 'scoped'],
    [{ scopeAllow: ['example.org'] }, 'scoped'], [{ localOnly: true }, 'offline'], [{ privateOnly: true }, 'offline']]) {
    assert.deepEqual(permissionSandboxContext(task, run, policy), { workspaceMode: 'live_rw', networkMode: mode, extraDirectories: [] });
  }
  const read = { name: 'repo.read', args: { path: '@extra/docs/README.md' } };
  assert.deepEqual(permissionSandboxContext(task, read, {}, 'read_only'), {
    workerMode: 'read_only', workspaceMode: 'live_rw', networkMode: 'offline', extraDirectories: [{alias: 'docs', access: 'ro'}],
  });
  assert.deepEqual(permissionSandboxContext(task, run, {}, 'worktree'), {
    workerMode: 'worktree', workspaceMode: 'copy', networkMode: 'unrestricted', extraDirectories: [],
  });
});
