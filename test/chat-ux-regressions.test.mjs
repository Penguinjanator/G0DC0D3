import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
import { Runtime } from '../src/runtime.mjs';

const app = await readFile(new URL('../public/app.js', import.meta.url), 'utf8');
const docks = await readFile(new URL('../public/workspace-docks.js', import.meta.url), 'utf8');
const fn = (source, name) => {
  const start = source.indexOf(`function ${name}(`);
  assert.ok(start >= 0);
  return source.slice(start, source.indexOf('\n}', start) + 2);
};
const escapeHTML = value => String(value ?? '').replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;');
function inbox() {
  let writes = 0;
  const bar = { open: false, classList: { add() {}, remove() {} } };
  const list = { dataset: {}, set innerHTML(value) { this.html = value; writes++; }, replaceChildren() { this.html = ''; } };
  const context = { state: { tasks: [] }, selectedId: 'active', escapeHTML, setText: (_sel, value) => { context.count = value; }, $: sel => sel === '#global-approval-bar' ? bar : list };
  vm.runInNewContext(fn(app, 'renderGlobalApprovalBar'), context);
  return { context, bar, list, writes: () => writes };
}
const pending = (id, extra = {}) => ({ id, title: id, status: 'waiting_input', pendingApproval: { id: 'approval-' + id, tool: 'repo.write', requestedAt: '2026-01-01T00:00:00Z' }, ...extra });

test('old and current approvals are discoverable without opening the inbox', () => {
  const { context, bar, list } = inbox();
  context.state.tasks = [pending('old'), pending('active'), pending('cancelled', { status: 'cancelled' })];
  context.renderGlobalApprovalBar();
  assert.equal(context.count, '2');
  assert.equal(bar.open, false);
  assert.match(list.html, /data-jump-approval-task="old"/);
  assert.match(list.html, /data-jump-approval-task="active"/);
  assert.doesNotMatch(list.html, /data-jump-approval-task="cancelled"/);
  assert.equal(context.state.tasks[0].pendingApproval.id, 'approval-old');
});
test('refresh preserves an open inbox and row nodes; empty-to-pending repopulates', () => {
  const { context, bar, list, writes } = inbox();
  const tasks = [pending('old')]; context.state.tasks = tasks;
  context.renderGlobalApprovalBar(); bar.open = true;
  context.renderGlobalApprovalBar();
  assert.equal(bar.open, true); assert.equal(writes(), 1);
  context.state.tasks = []; context.renderGlobalApprovalBar();
  assert.equal(bar.open, false); assert.equal(list.html, '');
  context.state.tasks = tasks; context.renderGlobalApprovalBar();
  assert.match(list.html, /data-jump-approval-task="old"/);
  assert.equal(bar.open, false);
});
test('approval task titles and tool labels cannot inject inbox markup', () => {
  const { context, list } = inbox();
  context.state.tasks = [pending('x" onclick="bad', { title: '<img src=x onerror=bad>', pendingApproval: { tool: '<script>bad</script>' } })];
  context.renderGlobalApprovalBar();
  assert.doesNotMatch(list.html, /<img|<script| onclick="bad/);
  assert.match(list.html, /&lt;img/);
});
function stream() {
  const removed = [];
  const context = { streamContractVersion: 1, streamTaskId: 'chat', streamThinking: 'old reasoning', streamText: 'partial answer', streamThinkingExpanded: true, streamThinkingTall: true, streamThinkingPinned: false, streamThinkingSegments: 3, streamThinkingActive: true, streamToolName: '', streamTextStartedAt: 100, streamTurnStartedAt: 100, escapeHTML, formatLiveThinkingMeta: () => '', $: sel => ({ replaceChildren() { removed.push(sel); } }) };
  vm.runInNewContext(fn(app, 'syncStreamConversation') + '\n' + fn(docks, 'buildLiveReasoningHtml'), context);
  return { context, removed };
}
test('live headings cannot carry over to another chat, instruction or tool pass', () => {
  const c = { streamTaskId: 'A', streamContractVersion: 1, streamThinkingSegments: 1, Date: { now: () => 4000 } };
  vm.runInNewContext(docks.slice(docks.indexOf('let lastThinkingHeadline ='), docks.indexOf('function formatLiveThinkingMeta')), c);
  const headline = title => c.liveThinkingHeadlineThrottled('**' + title + '** ' + 'details '.repeat(12), true);
  assert.equal(headline('Reviewing the first project'), 'Reviewing the first project');
  assert.equal(headline('Too soon to change'), 'Reviewing the first project');
  c.streamTaskId = 'B';
  assert.equal(c.liveThinkingHeadlineThrottled('short', true), '');
  assert.equal(headline('Checking the second project'), 'Checking the second project');
  c.streamContractVersion++;
  assert.equal(headline('Checking a new request'), 'Checking a new request');
  c.streamThinkingSegments++;
  const previous = '**Previous phase** ' + 'details '.repeat(12);
  assert.equal(c.liveThinkingHeadlineThrottled(previous + '\n── Pass 2 ──\nshort', true), '');
  assert.equal(headline('Running the final checks'), 'Running the final checks');
});

test('steering starts a clean collapsed reasoning disclosure', () => {
  const { context: c, removed } = stream(); c.syncStreamConversation(2);
  assert.equal(c.streamThinking, ''); assert.equal(c.streamText, '');
  assert.equal(c.streamThinkingExpanded, false); assert.equal(c.streamThinkingTall, false);
  assert.equal(c.streamThinkingSegments, 0); assert.equal(removed.length, 2);
  c.streamThinking = 'new reasoning';
  const html = c.buildLiveReasoningHtml(new Set(['thinking-live-chat']));
  assert.match(html, /thinking-live-chat-2/);
  assert.doesNotMatch(html, / open[ >]/);
});
test('tool passes and retry calls preserve reasoning and the user expansion choice', () => {
  const { context: c, removed } = stream(); c.syncStreamConversation(1);
  assert.equal(c.streamThinking, 'old reasoning'); assert.equal(c.streamThinkingExpanded, true);
  assert.equal(removed.length, 0);
});
test('stale polls and missing versions cannot reset a newer stream', () => {
  const { context: c } = stream(); c.syncStreamConversation(3); c.streamThinking = 'new turn';
  for (const version of [1, 2, undefined, NaN, '4']) c.syncStreamConversation(version);
  assert.equal(c.streamContractVersion, 3); assert.equal(c.streamThinking, 'new turn');
});
test('late subscriptions replay only the current conversation, never the previous reply', () => {
  let version = 1;
  const runtime = { _streamSubs: new Map(), _liveTurn: new Map(), runs: new Map([['chat', true]]), getTask: () => ({ contractVersion: version }) };
  const events = []; Runtime.prototype.subscribeStream.call(runtime, 'chat', e => events.push(e));
  Runtime.prototype._emitStream.call(runtime, 'chat', { type: 'turn_start' });
  Runtime.prototype._emitStream.call(runtime, 'chat', { type: 'thinking', text: 'First reply' });
  const replay = []; Runtime.prototype.subscribeStream.call(runtime, 'chat', e => replay.push(e));
  assert.equal(replay[0].contractVersion, 1);
  assert.equal(replay[1].text, 'First reply');
  version = 2;
  const late = []; Runtime.prototype.subscribeStream.call(runtime, 'chat', e => late.push(e));
  assert.equal(late.length, 0, 'Old snapshot must not appear under a new user message');
  Runtime.prototype._emitStream.call(runtime, 'chat', { type: 'turn_start' });
  assert.equal(events.at(-1).contractVersion, 2);
  assert.equal(late[0].contractVersion, 2);
  assert.equal(runtime._liveTurn.get('chat').thinking, '');
});

const taskSource = await readFile(new URL('../public/app-tasks.js', import.meta.url), 'utf8');
const queueSource = await readFile(new URL('../public/conversation-controls.js', import.meta.url), 'utf8');
test('chat switching restores a reader but follows new content for a chat left at the bottom', () => {
  const scroller = { scrollTop: 120, scrollHeight: 1800, clientHeight: 400 };
  const c = { selectedId: 'a', selectedData: { task: { id: 'a' } }, currentTab: 'timeline', tabScrollPositions: new Map(), autoFollowPinned: true, $: () => scroller };
  vm.runInNewContext(fn(taskSource, 'rememberTaskScroll') + '\n' + fn(taskSource, 'restoreTaskScroll'), c);
  c.rememberTaskScroll(); scroller.scrollTop = 999; scroller.scrollHeight = 2200;
  c.restoreTaskScroll('a', scroller);
  assert.equal(scroller.scrollTop, 120); assert.equal(c.autoFollowPinned, false);
  scroller.scrollTop = 1800; c.rememberTaskScroll(); scroller.scrollHeight = 2600;
  c.restoreTaskScroll('a', scroller);
  assert.equal(scroller.scrollTop, 2600); assert.equal(c.autoFollowPinned, true);
});
test('a stale task view cannot overwrite another conversation reading position', () => {
  const c = { selectedId: 'new', selectedData: { task: { id: 'old' } }, currentTab: 'activity', tabScrollPositions: new Map(), $: () => ({ scrollTop: 88 }) };
  vm.runInNewContext(fn(taskSource, 'rememberTaskScroll'), c); c.rememberTaskScroll();
  assert.equal(c.tabScrollPositions.size, 0);
});
test('long queues start compact, preserve explicit expansion, and retain edit/reorder/remove controls', () => {
  const c = { escapeHTML }; vm.runInNewContext(fn(queueSource, 'renderConversationQueue'), c);
  const task = { id: 'chat', status: 'running', deferredMessages: Array.from({ length: 3 }, (_, i) => ({ id: String(i), message: '<img src=x> ' + 'A detailed follow-up. '.repeat(40) })) };
  const html = c.renderConversationQueue(task);
  assert.match(html, /<details class="queued-instructions"/);
  assert.doesNotMatch(html, / open[ >]|<img/);
  assert.match(html, /queue-title">Queued<\/span><span class="queue-count">3<\/span>/);
  assert.equal((html.match(/data-edit-queued=/g) || []).length, 3);
  assert.equal((html.match(/data-remove-message=/g) || []).length, 3);
  const expanded = c.renderConversationQueue(task, new Set(['queue-chat-deferredMessages']));
  assert.match(expanded, /data-disclosure="queue-chat-deferredMessages" open/);
  assert.match(expanded, /data-move-queued=/);
});

const timelineSource = await readFile(new URL('../public/timeline.js', import.meta.url), 'utf8');
test('the elapsed timer stays stable within a reply and resets on a steer or different chat', () => {
  const c = { streamTurnStartedAt: 9000 }; vm.runInNewContext(fn(timelineSource, 'liveTurnAnchor'), c);
  const previous = { dataset: { turnStarted: '1000', conversationTurn: 'chat:1' } };
  const events = [{ time: '2026-01-01T00:01:00Z' }];
  assert.equal(c.liveTurnAnchor({ id: 'chat', contractVersion: 1 }, events, previous), 1000);
  assert.equal(c.liveTurnAnchor({ id: 'chat', contractVersion: 2 }, events, previous), Date.parse(events[0].time));
  assert.equal(c.liveTurnAnchor({ id: 'other', contractVersion: 1 }, [], previous), 9000);
});

test('queued messages expose one-click sending from the collapsed summary and from each item', () => {
  const c={escapeHTML};vm.runInNewContext(fn(queueSource,'renderConversationQueue'),c);
  const task={id:'chat',status:'running',deferredMessages:[{id:'a',message:'Later'},{id:'b',message:'Urgent',attachments:[{name:'pixel.png'}]}]};
  const html=c.renderConversationQueue(task);
  assert.match(html,/<summary[^>]*>[\s\S]*data-send-queued="a"[\s\S]*Send now[\s\S]*<\/summary>/);
  assert.match(html,/data-send-queued="b"/);
  assert.equal((html.match(/data-send-queued=/g)||[]).length,3);
  assert.match(html,/1 attachment/);
  const blocked=c.renderConversationQueue({...task,pendingApproval:{id:'approval'}});
  const buttons=blocked.match(/<button[^>]*data-send-queued[^>]*>/g);
  assert.ok(buttons.every(button=>button.includes('disabled')));
  assert.match(blocked,/Review the pending approval/);
  assert.doesNotMatch(c.renderConversationQueue({...task,status:'cancelled'}),/data-send-queued/);
});

test('send-now UI handles errors without clearing the draft or deleting queued text', async () => {
  const item={id:'b',message:'Urgent'};let request,refreshed=0;
  const c={selectedData:{task:{id:'chat',deferredMessages:[item]}},api:async(url,init)=>{request={url,body:JSON.parse(init.body)};throw new Error('Connection lost');},toast:message=>{c.notice=message;},refresh:async()=>{refreshed++;}};
  vm.runInNewContext('async '+fn(queueSource,'sendQueuedMessageNow'),c);
  const button={dataset:{queueTask:'chat',sendQueued:'b'},disabled:false};
  await c.sendQueuedMessageNow(button);
  assert.equal(button.disabled,false);assert.equal(c.notice,'Connection lost');
  assert.equal(request.body.action,'send_now');assert.equal(request.body.expectedMessage,'Urgent');
  assert.equal(c.selectedData.task.deferredMessages[0],item);assert.equal(refreshed,0);
  c.api=async()=>({preempted:true});await c.sendQueuedMessageNow(button);
  assert.equal(refreshed,1);assert.match(c.notice,/Redirecting/);
});

test('a follow-up summary arriving before its events never inherits the old reply clock', () => {
  const c = { streamTurnStartedAt: 0 }; vm.runInNewContext(fn(timelineSource, 'liveTurnAnchor'), c);
  const boundary = '2026-01-01T00:10:00Z';
  const task = { id: 'chat', contractVersion: 2, followups: [{ contractVersion: 2, createdAt: boundary }] };
  const staleEvents = [{ time: '2026-01-01T00:00:00Z' }];
  const staleAnchor = { dataset: { turnStarted: String(Date.parse(staleEvents[0].time)), conversationTurn: 'chat:2' } };
  assert.equal(c.liveTurnAnchor(task, staleEvents, null), Date.parse(boundary));
  assert.equal(c.liveTurnAnchor(task, staleEvents, staleAnchor), Date.parse(boundary));
  const stableAnchor = { dataset: { turnStarted: String(Date.parse(boundary)), conversationTurn: 'chat:2' } };
  assert.equal(c.liveTurnAnchor(task, [{ time: '2026-01-01T00:10:02Z' }], stableAnchor), Date.parse(boundary));
});

test('getTimelineEvents preserves earlier user messages and AI replies across 250+ tool-call bursts', async () => {
  const { Store } = await import('../src/store.mjs');
  const { mkdtempSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const dir = mkdtempSync(join(tmpdir(), 'g0d-timeline-ev-'));
  const store = new Store(dir);
  try {
    const taskId = 'task-long-tools';
    store.createTask({ id: taskId, objective: 'Run huge tool burst', status: 'running', workspace: dir, providers: [], policy: {} });
    store.appendEvent(taskId, 'user.message', { id: 'u1', text: 'First user prompt' });
    store.appendEvent(taskId, 'model.response', { response: { text: 'First AI reply that must never disappear' } });
    store.appendEvent(taskId, 'user.message', { id: 'u2', text: 'Second user prompt' });
    store.appendEvent(taskId, 'model.response', { response: { text: 'Second AI reply before tool storm' } });
    // Simulate a 125-step tool storm (250 tool events > 200 recentLimit!)
    for (let i = 0; i < 125; i++) {
      store.appendEvent(taskId, 'tool.started', { name: 'repo.search', step: i });
      store.appendEvent(taskId, 'tool.completed', { name: 'repo.search', step: i });
    }
    const recentOnly = store.getRecentEvents(taskId, 200);
    assert.equal(recentOnly.some(e => e.type === 'model.response'), false, 'raw getRecentEvents(200) drops old replies');

    const timeline = store.getTimelineEvents(taskId, 200, 120);
    const aiTexts = timeline.filter(e => e.type === 'model.response').map(e => e.data.response.text);
    const userTexts = timeline.filter(e => e.type === 'user.message').map(e => e.data.text);
    assert.deepEqual(aiTexts, ['First AI reply that must never disappear', 'Second AI reply before tool storm']);
    assert.deepEqual(userTexts, ['First user prompt', 'Second user prompt']);
    // Strictly sorted ascending by seq
    for (let i = 1; i < timeline.length; i++) {
      assert.ok(timeline[i].seq > timeline[i - 1].seq);
    }
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('duplicate receipts stay visible without claiming a successful click or edit', () => {
  const c = { escapeHTML, pretty: JSON.stringify };
  for (const name of ['humanizeToolStep', 'stepIndicator', 'conversationWork']) vm.runInNewContext(fn(timelineSource, name), c);
  const events = ['browser.act', 'repo.write'].map((name, seq) => ({
    seq, type: 'tool.completed', data: { name, args: { path: 'ghost.md' },
      result: { ok: true, skipped: true, code: seq ? 'DEDUPED_IN_BATCH' : 'REPEAT_DETECTED' } },
  }));
  const html = c.conversationWork(events, new Set());
  assert.match(html, /Skipped/);
  assert.match(html, /Duplicate/);
  assert.doesNotMatch(html, /✓|browser step|file edited|data-view-change/);
  assert.equal(c.stepIndicator({})[1], '✓');
});

function previewButtons(events, start = 0, origin = 'http://127.0.0.1:4100') {
  const context = { URL, location: { origin }, escapeHTML };
  vm.runInNewContext(fn(docks, 'normalizeLocalPreviewUrl') + '\n' + fn(timelineSource, 'turnPreviewChips'), context);
  return context.turnPreviewChips(events, start, events.findLast(e => e.type === 'model.response')).join('');
}
const previewTool = (name, result, args = {}) => ({ type: 'tool.completed', data: { name, result, args } });
const previewReply = text => ({ type: 'model.response', data: { response: { text } } });

test('preview pills skip API/health JSON endpoints and deduplicate same-port subpaths to one pill', () => {
  const html = previewButtons([
    previewTool('process.start', { stdout: 'Serving on http://127.0.0.1:8666/' }),
    previewReply('Checked GET http://127.0.0.1:8666/api/status, http://127.0.0.1:8666/v1/models, http://127.0.0.1:8666/live, and http://127.0.0.1:8666.'),
  ], 0, 'http://localhost:4100');
  assert.equal(html.match(/data-open-local-preview=/g)?.length, 1);
  assert.ok(html.includes('data-open-local-preview="http://127.0.0.1:8666/"'));
  assert.doesNotMatch(html, /\/api\/status|\/v1\/models|\/live/);

  // API-only URLs without a UI page produce no preview button at all
  const apiOnly = previewButtons([
    previewReply('Probed http://127.0.0.1:54321/v1/chat/completions and http://127.0.0.1:8666/healthz.'),
  ]);
  assert.equal(apiOnly, '');
});

test('markdown bold/italic/strikethrough around localhost URLs strips cleanly and deduplicates', () => {
  const html = previewButtons([
    previewTool('process.start', { stdout: 'Listening on http://127.0.0.1:8791/' }),
    previewReply('Live now at **http://127.0.0.1:8791/**, *http://localhost:8791/*, __http://127.0.0.1:8791/__, and ~~http://127.0.0.1:8791/~~.'),
  ], 0, 'http://localhost:4100');
  assert.equal(html.match(/data-open-local-preview=/g)?.length, 1);
  assert.ok(html.includes('data-open-local-preview="http://127.0.0.1:8791/"'));
  assert.doesNotMatch(html, /8791\/\*/);
});

test('preview combines process stderr and final reply, dropping redundant HTML only', () => {
  const html = previewButtons([
    previewTool('process.run', { stderr: 'Serving http://0.0.0.0:4101/demo' }),
    previewTool('repo.write', { path: 'index.html' }),
    previewTool('repo.write', { path: 'diagram.svg' }),
    previewReply('See [demo](http://127.0.0.1:4101/demo) and http://localhost:4102/docs.'),
  ]);
  assert.equal(html.match(/data-open-local-preview=/g)?.length, 2);
  // Never the app's own hostname: cookies ignore ports, so its session cookie would be sent too.
  assert.ok(html.includes('data-open-local-preview="http://localhost:4101/demo"'));
  assert.ok(html.includes('data-open-local-preview="http://localhost:4102/docs"'));
  assert.ok(html.includes('diagram.svg'));
  assert.ok(!html.includes('index.html'));
});

test('only follow-up web edits reuse the most recent successful local server', () => {
  const prior = [
    previewTool('process.start', { stdout: 'http://localhost:4101' }),
    previewTool('process.logs', { stdout: 'http://localhost:4102 http://localhost:4103' }),
    previewTool('process.run', { stdout: 'http://localhost:4104', ok: false }),
    previewReply('http://localhost:4105'),
  ];
  const edit = previewTool('repo.patch', {}, { path: 'src/app.tsx' });
  const html = previewButtons([...prior, edit, previewReply('Updated')], prior.length);
  assert.ok(html.includes('data-open-local-preview="http://localhost:4103/"'));
  assert.doesNotMatch(html, /410[1245]/);
  assert.equal(previewButtons([...prior, previewTool('repo.write', { path: 'notes.txt' })], prior.length), '');
  assert.equal(previewButtons([...prior, ...Array(40).fill(previewTool('repo.read', {})), edit], prior.length + 40), '');
});

test('invalid, credentialed, internal and failed preview candidates keep the static fallback', () => {
  const failed = previewTool('browser.open', { url: 'http://localhost:4107' });
  failed.data.status = 'failed';
  const html = previewButtons([
    failed, previewTool('process.start', { skipped: true, url: 'http://localhost:4108' }),
    previewTool('browser.open', {}, { url: 'http://user:pw@localhost:4109/' }),
    previewTool('repo.write', { path: 'index.htm' }),
    previewReply('http://localhost:99999 http://0.0.0.0:4100 http://localhost:4102@example.org https://example.org:4102'),
  ]);
  assert.doesNotMatch(html, /data-open-local-preview/);
  assert.ok(html.includes('data-open-workspace-file="index.htm"'));
});

test('live rail resolves process.run command and tool targets from operations when tool.completed omits args', async () => {
  const timelineSrc = await readFile(new URL('../public/timeline.js', import.meta.url), 'utf8');
  const toolPhaseLabel = new Function(`${fn(app, 'toolPhaseLabel')}; return toolPhaseLabel;`)();
  assert.equal(toolPhaseLabel('process.run', { command: 'python3 -m libertarium.cli serve' }), 'Running python3 -m libertarium.cli serve…');
  assert.equal(toolPhaseLabel('web.fetch', { url: 'https://docs.venice.ai/v1/models' }), 'Reading docs.venice.ai/v1/models…');

  const helperStart = timelineSrc.indexOf('const _opArgsMapCache = new WeakMap();');
  const helperEnd = timelineSrc.indexOf('function stepIndicator(');
  assert.ok(helperStart > 0 && helperEnd > helperStart, 'lookupOperationArgs + humanizeToolStep should exist in public/timeline.js');
  const makeHumanizer = new Function('selectedData', 'providerById', 'shortUrlLabel', 'formatCompactBytes', `${timelineSrc.slice(helperStart, helperEnd)}; return humanizeToolStep;`);
  const humanizeToolStep = makeHumanizer(
    {
      operations: [
        { id: 'op-cmd-1', name: 'process.run', args: { command: 'python3 -m libertarium.cli serve --port 8791' } },
        { id: 'op-read-2', name: 'repo.read', args: { path: 'src/mycelium/router.py' } },
      ],
    },
    () => null,
    (u) => String(u || ''),
    () => '',
  );

  const cmdStep = humanizeToolStep({
    type: 'tool.completed',
    data: { operationId: 'op-cmd-1', name: 'process.run', result: { ok: true, exitCode: 0 } },
  });
  assert.equal(cmdStep.verb, 'Ran');
  assert.equal(cmdStep.target, 'python3 -m libertarium.cli serve --port 8791');

  const readStep = humanizeToolStep({
    type: 'tool.completed',
    data: { operationId: 'op-read-2', name: 'repo.read', result: { ok: true, totalLines: 140 } },
  });
  assert.equal(readStep.verb, 'Read');
  assert.equal(readStep.target, 'src/mycelium/router.py');

  assert.match(docks, /streamToolArgs\s*=\s*delta\.args/);
  assert.match(timelineSrc, /toolPhaseLabel\(streamToolName,\s*streamToolArgs\)/);
  assert.match(timelineSrc, /toolPhaseLabel\(recent\.data\?\.name \|\| 'tool',\s*lookupOperationArgs\(recent\.data\)\)/);
});

test('Waiting for you includes actionable chats once, oldest first', () => {
  const { context, list } = inbox();
  context.state.tasks = [
    { id:'done', status:'completed', title:'Done' },
    { id:'blocked', interrupted:true, updatedAt:'2026-01-05' },
    { id:'unfinished', outcome:{label:'Not finished'}, updatedAt:'2026-01-02' },
    { id:'asked', pendingQuestion:true, waitingSince:'2026-01-03' },
    pending('owner'),
  ];
  context.renderGlobalApprovalBar();
  assert.equal(context.count,'4');
  assert.deepEqual([...list.html.matchAll(/data-jump-approval-task="([^"]+)"/g)].map(m => m[1]), ['owner','unfinished','asked','blocked']);
  assert.match(list.html,/Question to answer/);
  assert.match(list.html,/Check interrupted step/);
});
