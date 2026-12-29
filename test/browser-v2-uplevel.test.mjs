import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { BrowserPool } from '../src/browser-env.mjs';
import { Broker, READ_ONLY_TOOLS } from '../src/broker.mjs';
import { ToolLoop } from '../src/tool-loop.mjs';
import { Store } from '../src/store.mjs';

async function startFixtureServer(handler) {
  const server = http.createServer(handler);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  return {
    url: `http://127.0.0.1:${port}`,
    close: () => new Promise(resolve => server.close(() => resolve())),
  };
}

test('Browser v2 ToolLoop: pure DOM inspection evals reset after browser.act while mutators and unchanged polling stay guarded', () => {
  const probes = [
    `document.querySelectorAll('.row[data-state="open"]').length`,
    `getComputedStyle(document.querySelector('#panel')).display`,
    `[...document.querySelectorAll('li')].map(el => el.textContent.trim())`,
    `JSON.stringify(document.getElementById('hero').getBoundingClientRect())`,
  ];

  // Pure DOM probes reset after interactive click / batch / drag
  for (const expr of probes) {
    const evalCall = id => ({ id, name: 'browser.eval', args: { expression: expr } });
    const t1 = new ToolLoop(READ_ONLY_TOOLS, 1);
    assert.equal(t1.take(evalCall('e1')), null);
    t1.afterEffect(evalCall('e1'), { ok: true, url: 'http://127.0.0.1:3000/' });

    // Immediate repeat without interactive action still flags REPEAT_DETECTED
    const tDup = new ToolLoop(READ_ONLY_TOOLS, 2, [...t1.recent.values()]);
    assert.equal(tDup.take(evalCall('e-dup'))?.code, 'REPEAT_DETECTED', `Unchanged repeat must dedupe: ${expr}`);

    // Intervening click clears the pure read probe so post-click verification succeeds
    const click = { id: 'c1', name: 'browser.act', args: { action: 'click', selector: '#go' } };
    const t2 = new ToolLoop(READ_ONLY_TOOLS, 2, [...t1.recent.values()]);
    assert.equal(t2.take(click), null);
    t2.afterEffect(click, { ok: true, url: 'http://127.0.0.1:3000/' });
    const t3 = new ToolLoop(READ_ONLY_TOOLS, 3, [...t2.recent.values()]);
    assert.equal(t3.take(evalCall('e2')), null, `Pure DOM probe should clear after click: ${expr}`);
  }

  // Mutating evals MUST stay strictly guarded even after an interactive click
  const mutators = [
    'document.querySelector("form").requestSubmit()',
    'JSON.stringify(document.body.runAction())',
    'document.body.innerText; sendMessage()',
    `document.querySelector("#send").click()`,
    `document.querySelector("#out").textContent = "hacked"`,
    `document.querySelector("#send")["click"]()`,
    `document.querySelector("#x").setAttribute("data-a", "1")`,
    `document.querySelector("#x").classList.add("on")`,
    `fetch("/api/delete")`,
    `document.cookie = "a=b"`,
  ];
  for (const expr of mutators) {
    const mutCall = id => ({ id, name: 'browser.eval', args: { expression: expr } });
    const t1 = new ToolLoop(READ_ONLY_TOOLS, 1);
    assert.equal(t1.take(mutCall('m1')), null);
    t1.afterEffect(mutCall('m1'), { ok: true, url: 'http://127.0.0.1:3000/' });
    const click = { id: 'c1', name: 'browser.act', args: { action: 'click', selector: '#other' } };
    t1.take(click);
    t1.afterEffect(click, { ok: true, url: 'http://127.0.0.1:3000/' });
    const t2 = new ToolLoop(READ_ONLY_TOOLS, 2, [...t1.recent.values()]);
    assert.equal(t2.take(mutCall('m2'))?.code, 'REPEAT_DETECTED', `Mutator must remain guarded: ${expr}`);
  }
});

test('Browser v2 Chromium E2E: snapshot maxElements/query/role, sanitized networkLog/consoleLog, semantic targeting, batch, drag, and unclamped >8s waits/evals', async (t) => {
  const srv = await startFixtureServer((req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1');
    if (u.pathname === '/api/status') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    if (u.pathname === '/api/missing') {
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'not found' }));
      return;
    }
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(`<!doctype html>
<html>
<head><title>Browser v2 Fixture</title><style>
  body { font-family: sans-serif; margin: 16px; }
  #drag-handle { width: 80px; height: 40px; background: #4a6; color: #fff; display: inline-flex; align-items: center; justify-content: center; cursor: grab; user-select: none; }
  #drop-zone { width: 140px; height: 60px; margin-left: 160px; border: 2px dashed #555; display: inline-flex; align-items: center; justify-content: center; }
</style></head>
<body>
  <h1 id="title">Browser v2 Test Page</h1>
  <form id="signup" onsubmit="event.preventDefault(); window.__submitted = { name: fName.value, email: fEmail.value, plan: fPlan.value, agree: fAgree.checked }; document.getElementById('out').textContent = 'SUBMITTED:' + fName.value + ':' + fPlan.value + ':' + fAgree.checked;">
    <input id="fName" name="fullName" aria-label="Full Name" />
    <input id="fEmail" name="email" aria-label="Email Address" />
    <select id="fPlan" aria-label="Plan">
      <option value="free">Free</option>
      <option value="pro">Pro Tier</option>
    </select>
    <label><input id="fAgree" type="checkbox" /> Agree</label>
    <button id="submitBtn" type="submit">Create Account</button>
  </form>
  <div id="out">IDLE</div>

  <div id="spa-area">
    <button id="launch-btn" onclick="window.__launched = (window.__launched || 0) + 1">Launch Rocket</button>
    <button class="dup-save">Save</button>
    <button class="dup-save">Save</button>
  </div>
  <div id="shadow-host"></div>

  <div style="margin: 16px 0; display: flex; align-items: center;">
    <div id="drag-handle">Drag Me</div>
    <div id="drop-zone">Drop Here</div>
  </div>

  <div id="many-controls"></div>
  <div id="delayed-slot"></div>

  <script>
    console.log('BOOT_DIAG_OK');
    console.error('BOOT_ERR_SAMPLE');
    fetch('/api/status?token=supersecret123').catch(() => {});
    fetch('/api/missing?api_key=leakme999').catch(() => {});

    // Populate 140 extra buttons to verify maxElements & query/role filtering
    const many = document.getElementById('many-controls');
    for (let i = 1; i <= 140; i++) {
      const b = document.createElement('button');
      b.textContent = 'Control #' + i;
      many.appendChild(b);
    }

    // Open Shadow DOM button for semantic targeting
    const host = document.getElementById('shadow-host');
    const sr = host.attachShadow({ mode: 'open' });
    sr.innerHTML = '<button id="sh-btn">Shadow Action</button>';
    sr.getElementById('sh-btn').addEventListener('click', () => { window.__shadowClicked = true; });

    // Drag tracking
    window.__dragMoves = 0;
    window.__dropped = false;
    let dragging = false;
    const handle = document.getElementById('drag-handle');
    const zone = document.getElementById('drop-zone');
    handle.addEventListener('mousedown', () => { dragging = true; });
    window.addEventListener('mousemove', () => { if (dragging) window.__dragMoves++; });
    window.addEventListener('mouseup', (e) => {
      if (!dragging) return;
      dragging = false;
      const r = zone.getBoundingClientRect();
      if (e.clientX >= r.left && e.clientX <= r.right && e.clientY >= r.top && e.clientY <= r.bottom) {
        window.__dropped = true;
        zone.textContent = 'DROPPED_OK';
      }
    });
  </script>
</body>
</html>`);
  });
  t.after(() => srv.close());

  const policy = { privacy: { localOnly: false } };
  let active = true;
  const pool = new BrowserPool({ forceHeadless: true, isTaskActive: () => active });
  t.after(() => pool.closeAll());
  const sid = 'bv2-e2e';

  // 1. Open page and verify default 80-element snapshot + expanded maxElements + query/role filtering
  const opened = await pool.open(sid, { url: srv.url + '/', waitMs: 350 }, policy);
  assert.equal(opened.ok, true);
  assert.equal(opened.elements.length, 80, 'Default snapshot keeps 80-control cap');
  assert.equal(opened.elementsTruncated, true);
  assert.ok(opened.elementCount >= 145);

  const bigSnap = await pool.snapshot(sid, { maxElements: 200, includeNetwork: true, includeConsole: true });
  assert.ok(bigSnap.elements.length >= 145, `maxElements: 200 should return all controls (got ${bigSnap.elements.length})`);
  assert.equal(bigSnap.elementsTruncated, false);

  // Verify sanitized networkLog & consoleLog
  assert.ok(Array.isArray(bigSnap.networkLog) && bigSnap.networkLog.length >= 2);
  const statusReq = bigSnap.networkLog.find(r => r.url.endsWith('/api/status'));
  const missingReq = bigSnap.networkLog.find(r => r.url.endsWith('/api/missing'));
  assert.ok(statusReq && statusReq.status === 200 && statusReq.ok === true);
  assert.ok(missingReq && missingReq.status === 404 && missingReq.ok === false);
  assert.ok(!JSON.stringify(bigSnap.networkLog).includes('supersecret123'), 'Query tokens must be stripped from networkLog');
  assert.ok(!JSON.stringify(bigSnap.networkLog).includes('leakme999'), 'Query API keys must be stripped from networkLog');
  assert.ok(bigSnap.consoleLog.some(l => l.message.includes('BOOT_DIAG_OK')), 'includeConsole captures console.log');
  assert.ok(bigSnap.consoleErrors.some(l => l.message.includes('BOOT_ERR_SAMPLE')), 'consoleErrors captures console.error');

  // Filter by query + role to pinpoint Control #137 below the 80-control fold
  const filtered = await pool.snapshot(sid, { query: 'Control #137', role: 'button' });
  assert.equal(filtered.elements.length, 1);
  assert.equal(filtered.elements[0].text, 'Control #137');

  // 2. Semantic role+name targeting (resilient across DOM replacement + open Shadow DOM + ambiguity guard)
  await pool.evaluate(sid, {
    expression: `(() => {
      const old = document.getElementById('launch-btn');
      const clone = old.cloneNode(true);
      clone.onclick = () => { window.__launched = (window.__launched || 0) + 1; };
      old.replaceWith(clone);
      return true;
    })()`,
  }, policy);
  await pool.act(sid, { action: 'click', role: 'button', name: 'Launch Rocket' }, policy);
  assert.equal((await pool.evaluate(sid, { expression: 'window.__launched' }, policy)).result, '1');

  await pool.act(sid, { action: 'click', role: 'button', name: 'Shadow Action' }, policy);
  assert.equal((await pool.evaluate(sid, { expression: 'window.__shadowClicked' }, policy)).result, 'true');

  await assert.rejects(
    pool.act(sid, { action: 'click', role: 'button', name: 'Save' }, policy),
    { code: 'BROWSER_TARGET_AMBIGUOUS' },
    'Ambiguous semantic target must reject cleanly',
  );

  // 3. Multi-step batch form fill + select + checkbox + submit in ONE call
  const batchRes = await pool.act(sid, {
    action: 'batch',
    steps: [
      { action: 'type', selector: '#fName', text: 'Pliny', clear: true },
      { action: 'type', selector: '#fEmail', text: 'pliny@lysios.ai', clear: true },
      { action: 'select', selector: '#fPlan', text: 'Pro Tier' },
      { action: 'click', selector: '#fAgree' },
      { action: 'click', role: 'button', name: 'Create Account' },
    ],
  }, policy);
  assert.equal(batchRes.ok, true);
  assert.equal(batchRes.completedSteps, 5);
  assert.match(batchRes.text, /SUBMITTED:Pliny:pro:true/);

  // Batch partial failure reports exact step number
  await assert.rejects(
    pool.act(sid, {
      action: 'batch',
      steps: [
        { action: 'click', role: 'button', name: 'Launch Rocket' },
        { action: 'click', selector: '#does-not-exist-anywhere' },
      ],
    }, policy),
    err => err.code === 'BROWSER_ELEMENT_NOT_FOUND' && /Batch stopped at step 2\/2/.test(err.message) && err.actionDispatched === true,
  );

  // A malformed later step must not leave earlier clicks behind.
  const launches = (await pool.evaluate(sid, {expression:'window.__launched'}, policy)).result;
  await assert.rejects(pool.act(sid, {action:'batch', steps:[
    {action:'click',role:'button',name:'Launch Rocket'}, {action:'batch',steps:[]},
  ]},policy), {code:'INVALID_TOOL'});
  assert.equal((await pool.evaluate(sid, {expression:'window.__launched'}, policy)).result, launches);

  // Nested batch is rejected
  await assert.rejects(
    pool.act(sid, { action: 'batch', steps: [{ action: 'batch', steps: [{ action: 'wait', waitMs: 100 }] }] }, policy),
    { code: 'INVALID_TOOL' },
  );

  // 4. Real drag-and-drop
  const dragRes = await pool.act(sid, { action: 'drag', selector: '#drag-handle', toSelector: '#drop-zone' }, policy);
  assert.equal(dragRes.ok, true);
  assert.equal((await pool.evaluate(sid, { expression: 'window.__dropped' }, policy)).result, 'true');
  assert.ok(Number((await pool.evaluate(sid, { expression: 'window.__dragMoves' }, policy)).result) >= 4);

  // 5. Unclamped >8s eval timeout & >8s waitMs budget
  const slowEval = await pool.evaluate(sid, {
    expression: `new Promise(r => setTimeout(() => r('EVAL_9S_OK'), 8400))`,
    timeoutMs: 15000,
  }, policy);
  assert.equal(slowEval.ok, true);
  assert.equal(slowEval.result, 'EVAL_9S_OK');

  await pool.evaluate(sid, {
    expression: `setTimeout(() => { document.getElementById('delayed-slot').textContent = 'DELAYED_9S_READY'; }, 8300); true`,
  }, policy);
  const waitRes = await pool.act(sid, { action: 'wait', text: 'DELAYED_9S_READY', waitMs: 12000 }, policy);
  assert.equal(waitRes.ok, true);
  assert.match(waitRes.text, /DELAYED_9S_READY/);

  // 6. Active-task idle reaper protection
  const sess = pool.sessions.get(sid);
  assert.ok(sess);
  sess.lastUsedAt = Date.now() - 60 * 60 * 1000; // 60 min old
  pool._reapIdle();
  assert.ok(pool.sessions.has(sid), 'Active running task must NEVER have its browser reaped');
  active = false;
  sess.lastUsedAt = Date.now() - 60 * 60 * 1000;
  pool._reapIdle();
  assert.equal(pool.sessions.has(sid), false, 'Idle browser on inactive task should be reaped after TTL');
});

test('Browser v2 Upload through Broker: workspace-scoped upload works and host/symlink/dir escapes are hard-denied', async (t) => {
  const srv = await startFixtureServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(`<!doctype html>
<html><body>
  <input id="file-in" type="file" aria-label="Attachment" />
  <div id="upload-out">NONE</div>
  <script>
    document.getElementById('file-in').addEventListener('change', async (e) => {
      const f = e.target.files?.[0];
      if (!f) return;
      const txt = await f.text();
      document.getElementById('upload-out').textContent = 'UPLOADED:' + f.name + ':' + txt.trim();
    });
  </script>
</body></html>`);
  });
  t.after(() => srv.close());

  const rootDir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'g0d-bv2-upload-')));
  const workspace = path.join(rootDir, 'ws');
  const outsideFile = path.join(rootDir, 'outside-secret.txt');
  await fs.mkdir(path.join(workspace, 'subdir'), { recursive: true });
  await fs.writeFile(path.join(workspace, 'sample.txt'), 'hello browser v2 upload\n');
  await fs.writeFile(outsideFile, 'TOP_SECRET_HOST_FILE\n');
  await fs.symlink(outsideFile, path.join(workspace, 'escape-link.txt'));

  const store = new Store(path.join(rootDir, 'state'));
  const browser = new BrowserPool({ forceHeadless: true });
  const broker = new Broker({ store, browser });
  t.after(async () => {
    // Windows cannot unlink the SQLite file until both clients have closed.
    try { await broker.close(); }
    finally {
      store.close();
      await fs.rm(rootDir, { recursive: true, force: true, maxRetries: 3 });
    }
  });

  const task = store.createTask({
    id: 'task-upload-1',
    title: 'Upload test',
    objective: 'Upload a workspace file safely.',
    workspace,
    workspaceKind: 'project',
    status: 'running',
    epoch: 1,
    providerId: 'mock',
    providers: ['mock'],
    permissionRules: [{ tool: '*', action: 'allow' }],
  });

  const outbound = { privacy: { localOnly: false } };
  const openRes = await broker.execute(task.id, { id: 'o1', name: 'browser.open', args: { url: srv.url + '/' } }, { epoch: 1, outbound });
  assert.equal(openRes.ok, true);

  // reviewTarget MUST flag upload as needsOwner=true (both standalone and inside batch)
  const revSingle = await browser.reviewTarget(task.id, { action: 'upload', selector: '#file-in', paths: ['sample.txt'] });
  assert.equal(revSingle.needsOwner, true, 'Standalone upload must require owner review on external origins');
  const revBatch = await browser.reviewTarget(task.id, {
    action: 'batch',
    steps: [{ action: 'upload', selector: '#file-in', paths: ['sample.txt'] }],
  });
  assert.equal(revBatch.needsOwner, true, 'Batch containing upload must require owner review');

  await assert.rejects(browser.act(task.id, {action:'batch', steps:[
    {action:'upload', selector:'#file-in', paths:['sample.txt']}
  ]}, outbound), /Upload files separately/);
  await assert.rejects(browser.reviewTarget(task.id, {action:'batch', steps:[{action:'batch'}]}), /individual actions/);

  // Workspace file succeeds
  const upRes = await broker.execute(task.id, {
    id: 'u1',
    name: 'browser.act',
    args: { action: 'upload', selector: '#file-in', paths: ['sample.txt'] },
  }, { epoch: 1, outbound });
  assert.equal(upRes.ok, true);
  assert.match(upRes.text, /UPLOADED:sample\.txt:hello browser v2 upload/);

  // Traversal outside workspace, absolute host path, symlink escape, and directory MUST be hard-denied
  for (const [label, badPath] of [
    ['traversal', '../outside-secret.txt'],
    ['absolute', outsideFile],
    ['symlink', 'escape-link.txt'],
    ['directory', 'subdir'],
  ]) {
    const res = await broker.execute(task.id, {
      id: `bad-${label}`,
      name: 'browser.act',
      args: { action: 'upload', selector: '#file-in', paths: [badPath] },
    }, { epoch: 1, outbound });
    assert.equal(res.ok, false, `Expected ${label} upload (${badPath}) to be rejected`);
    assert.ok(['PATH_DENIED', 'SYMLINK_DENIED', 'PATH_IS_FOLDER'].includes(res.error?.code), `Unexpected error code for ${label}: ${res.error?.code}`);
  }
});

test('another localhost click never rearms an upload or a batch with a submission', () => {
  for (const args of [{action:'upload', paths:['a.txt']}, {action:'batch',steps:[{action:'press',key:'Enter'}]}]) {
    const call = {id:'first',name:'browser.act',args};
    const click = {id:'click',name:'browser.act',args:{action:'click',selector:'#other'}};
    const result = {ok:true,url:'http://localhost:3000/'};
    const first = new ToolLoop(READ_ONLY_TOOLS,1);
    first.take(call);
    first.afterEffect(call,result);
    const second = new ToolLoop(READ_ONLY_TOOLS,2,[...first.recent.values()]);
    second.take(click);
    second.afterEffect(click,result);
    const third = new ToolLoop(READ_ONLY_TOOLS,3,[...second.recent.values()]);
    assert.equal(third.take({...call,id:'duplicate'})?.code,'REPEAT_DETECTED');
  }
});
