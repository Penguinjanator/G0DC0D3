import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createApp } from '../src/server.mjs';
import { BrowserPool, findChromiumBinary } from '../src/browser-env.mjs';
import { HttpProvider } from '../src/providers.mjs';
import { veniceEndpoint } from '../src/venice-catalog.mjs';
import { waitFor } from './helpers/wait-for.mjs';

test('model picker, larger attachments and preview tabs work in the real UI', { timeout: 90000 }, async t => {
  if (!await findChromiumBinary()) return t.skip('Chromium unavailable');
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'g0d-composer-previews-'));
  const providers = new Map(Array.from({ length: 141 }, (_, i) => {
    const id = `local:choice-${String(i).padStart(3, '0')}`;
    return [id, { id, model: i ? `choice-${i}` : 'glm-5.3', label: i ? `Choice ${i}` : 'GLM 5.3',
      kind: 'http', tier: 'local', available: true, capabilities: { tools: true },
      async turn() { return { type: 'message', text: 'Fixture response.', finish: 'done' }; }, close() {} }];
  }));
  let offline = false;
  const veniceRows = Array.from({ length: 141 }, (_, i) => ({ id: i ? `choice-${String(i).padStart(3, '0')}` : 'glm-5.3', type: 'text',
    model_spec: { name: i ? `Venice Choice ${i}` : 'GLM 5.3', capabilities: { supportsFunctionCalling: i !== 139, supportsAudioInput: i === 137, supportsVideoInput: i === 137 }, maxCompletionTokens: 4096 } }));
  const app = await createApp({ dataDir: dir, providers, auth: false, startScheduler: false, fetchCatalog: async () => offline ? new Response(null,{status:503}) : Response.json({ data: veniceRows }),
    importHomeDir: dir, overwatchHomeDir: dir, cliDiscovery: { home: dir, environment: { PATH: '' } } });
  const pool = new BrowserPool({ forceHeadless: true });
  t.after(async () => { await pool.closeAll(); await app.close(); await fs.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); });
  const base = await app.listen(0);
  const sid = 'composer-previews';
  await pool.open(sid, { url: base, viewport: { width: 1280, height: 800 }, waitMs: 500 }, { privacy: { localOnly: false } });
  const ev = async expression => JSON.parse((await pool.evaluate(sid, { expression: `(async () => JSON.stringify((await (${expression})) ?? null))()` })).result);
  // Keep startup polling outside any single eight-second browser command.
  await waitFor(() => ev(`typeof openModelPicker === 'function' && Boolean(window.G0DApp?.getState()?.providers?.length && !refreshing)`),
    'composer fixture initial provider refresh', 30000);
  await ev(`(() => {
    document.querySelectorAll('dialog[open]').forEach(d => d.close());
    window.__uiErrors = [];
    window.addEventListener('error', e => __uiErrors.push(e.error?.stack || e.message));
    document.addEventListener('securitypolicyviolation', e => __uiErrors.push(e.violatedDirective));
    return true;
  })()`);

  await t.test('the composer can open and select a model before Settings mounts', async () => {
    // The picker can be ready while later deferred scripts are still binding
    // settings handlers. Finish startup before simulating an absent dialog.
    await waitFor(() => ev("document.readyState === 'complete'"), 'deferred UI scripts', 30000);
    const result = await ev(`(async () => {
      const settings = document.querySelector('#settings-dialog');
      settings?.remove();
      try {
        await openModelPicker(null, document.querySelector('#composer-model'));
        await choosePickerModel('local:choice-002');
        return [newConversationProviders()[0], document.querySelector('#model-picker').open];
      } finally {
        if (settings) document.body.append(settings);
      }
    })()`);
    assert.deepEqual(result, ['local:choice-002', false]);
  });

  await t.test('an unpublished Min p is distinct from an explicit zero', async () => {
    const values = await ev(`(() => {
      const container = document.createElement('div');
      container.innerHTML = '<label><input name="min_p" type="number" step="any"></label>';
      ModelParameterControls(container);
      const input = container.querySelector('[name=min_p]');
      const reset = container.querySelector('.parameter-default');
      const before = input.placeholder;
      input.value = '0';
      input.dispatchEvent(new Event('input'));
      const explicit = [input.value, reset.textContent];
      reset.click();
      return [before, ...explicit, input.value, reset.textContent];
    })()`);
    assert.deepEqual(values, ['Default', '0', 'Reset', '', 'Default']);
  });

  await t.test('141 models remain visible, scrollable and selectable', async () => {
    await ev('openModelPicker(null, document.querySelector("#composer-model"))');
    const geometry = await ev(`(() => { const list=document.querySelector('#model-picker-results'), row=list.querySelector('[data-pick-model]'); return { count:document.querySelector('#model-picker-count').textContent, height:list.clientHeight, rowHeight:row?.getBoundingClientRect().height, scrollHeight:list.scrollHeight, html:document.querySelector('#model-picker').getBoundingClientRect().toJSON() }; })()`);
    assert.match(geometry.count, /141/);
    assert.ok(geometry.height >= 150, JSON.stringify(geometry));
    assert.ok(geometry.rowHeight >= 30, JSON.stringify(geometry));
    await pool.act(sid, { action: 'click', selector: '[data-pick-model="local:choice-001"]' }, { privacy: { localOnly: false } });
    assert.equal(await ev('newConversationProviders()[0]'), 'local:choice-001');
    assert.equal(await ev('document.querySelector("#model-picker").open'), false);
  });

  await t.test('Venice catalog models are selectable in a project using the connected account', async () => {
    providers.clear();
    providers.set('venice:glm-5.3', new HttpProvider({ id: 'venice:glm-5.3', model: 'glm-5.3', label: 'GLM 5.3', baseUrl: veniceEndpoint, credential: 'fixture-only-not-a-real-key' }));
    const workspace = path.join(dir, 'project');
    await fs.mkdir(workspace);
    const task = await app.runtime.createTask({ objective: 'Inspect this disposable workspace.', workspace, providers: ['venice:glm-5.3'] });
    // A background refresh may still hold the previous 141 local providers.
    // A concurrent refresh() queues its work and returns before it is applied.
    await ev('refresh()');
    await waitFor(() => ev(`!refreshing && state.providers.length === 1 && state.providers[0].id === 'venice:glm-5.3'`),
      'Venice fixture to replace the local provider list');
    await ev(`selectTask(${JSON.stringify(task.id)})`);
    await ev(`openModelPicker(selectedId, document.querySelector('#composer-model'))`);
    assert.match(await ev('document.querySelector("#venice-count").textContent'), /141 models available/);
    assert.equal(await ev('pickerModels.length'), 80);
    assert.match(await ev('document.querySelector("#model-picker-count").textContent'), /141 models/);
    // Scroll as soon as the results render, before the browser paints the next frame.
    const moreVisible = await ev(`(async () => {
      document.querySelector('#model-picker-search').dispatchEvent(new Event('input'));
      const list = document.querySelector('#model-picker-results');
      list.scrollTop = list.scrollHeight;
      await new Promise(requestAnimationFrame);
      const more = list.querySelector('[data-picker-more]').getBoundingClientRect();
      const bounds = list.getBoundingClientRect();
      return more.top >= bounds.top && more.bottom <= bounds.bottom;
    })()`);
    assert.ok(moreVisible, 'Initial selection must not scroll Show more out of view');
    await pool.act(sid, { action: 'click', selector: '[data-picker-more]' }, { privacy: { localOnly: false } });
    assert.equal(await ev('pickerModels.length'), 141);
    assert.equal(await ev('document.querySelector(".model-picker-option.highlighted").id === document.activeElement.id'), true);
    assert.equal(await ev(`document.querySelector('[data-pick-model="venice:choice-139"]')?.disabled`), true);
    const beforeRefresh = await ev('document.querySelector("#model-picker-results").scrollTop');
    await ev('(async () => { renderModelPicker(); await new Promise(requestAnimationFrame); })()');
    assert.equal(await ev('document.querySelector("#model-picker-results").scrollTop'), beforeRefresh);
    await pool.act(sid, { action: 'click', selector: '[data-pick-model="venice:choice-140"]' }, { privacy: { localOnly: false } });
    for (let i = 0; i < 100 && await ev('document.querySelector("#model-picker").open'); i++) await new Promise(r => setTimeout(r, 25));
    assert.equal(await ev('document.querySelector("#model-picker").open'), false, await ev('document.querySelector("#model-picker-error").textContent'));
    assert.equal(app.runtime.store.getTask(task.id).providerId, 'venice:choice-140');
    assert.equal(providers.get('venice:choice-140').model, 'choice-140');
    assert.equal(providers.get('venice:choice-140').baseUrl, veniceEndpoint);
    await ev('newConversation()');
    await ev('openModelPicker(null, document.querySelector("#composer-model"))');
    assert.ok(await ev('pickerModels.some(p => p.id.startsWith("venice-catalog:"))'));
    await ev('document.querySelector("#model-picker").close()');
    assert.deepEqual(await ev(`(() => { const previous=pendingProject; try { pendingProject={sourcePath:'/fixture'}; const models=selectableModels(null); const unsupported=models.find(m=>m.model==='choice-139'); return {catalogAliases:models.filter(m=>catalogId(m.id)).length,modelCount:models.length,unsupported:modelEligibilityReason(unsupported,null)}; } finally {pendingProject=previous;} })()`), {catalogAliases:0,modelCount:141,unsupported:'No tool support'});
    const kimi = 'venice-catalog:obliteratus-kimi-k3-1-pro';
    const defaults = await ev(`(() => {
      const previous = veniceCatalog.models, saved = preferredProvider;
      try {
        preferredProvider = null;
        const before = newConversationProviders();
        veniceCatalog.models = [...previous, {id:'${kimi}', available:true}];
        const available = newConversationProviders();
        preferredProvider = 'venice-catalog:choice-001';
        const selected = newConversationProviders();
        preferredProvider = null;
        veniceCatalog.models.at(-1).available = false;
        return {before, available, selected, unavailable:newConversationProviders()};
      } finally { veniceCatalog.models = previous; preferredProvider = saved; }
    })()`);
    assert.ok(!defaults.before.includes(kimi));
    assert.deepEqual(defaults.available, [kimi]);
    assert.deepEqual(defaults.selected, ['venice-catalog:choice-001']);
    assert.ok(!defaults.unavailable.includes(kimi));
    const copiedProjectRoute = await ev(`(() => { const previous=pendingProject, preferred=preferredProvider; try { pendingProject={path:'/fixture',mode:'copy'}; preferredProvider='venice-catalog:choice-001'; return newConversationProviders(); } finally {pendingProject=previous; preferredProvider=preferred;} })()`);
    assert.ok(copiedProjectRoute.length > 0);
    assert.ok(copiedProjectRoute.every(id => providers.has(id)), JSON.stringify(copiedProjectRoute));
    const routeScopes = await ev(`(() => { const previous=pendingProject, preferred=preferredProvider; try { pendingProject={path:'/fixture',mode:'copy'}; preferredProvider='venice:choice-140'; const project=newConversationProviders(); pendingProject=null; preferredProvider='venice-catalog:choice-001'; return {project,chat:newConversationProviders()}; } finally {pendingProject=previous; preferredProvider=preferred;} })()`);
    assert.equal(routeScopes.project[0], 'venice:choice-140');
    assert.ok(routeScopes.project.every(id => providers.has(id)));
    assert.equal(routeScopes.chat[0], 'venice-catalog:choice-001');
    const copiedWorkspace = path.join(dir, 'copy-route');
    await fs.mkdir(copiedWorkspace);
    const copiedTask = await app.runtime.createTask({ objective: 'Verify copied-project model route.', workspace: copiedWorkspace, providers: routeScopes.project });
    assert.equal(copiedTask.providerId, 'venice:choice-140');
  });

  await t.test('typing reuses file suggestions, moves the selection and replaces only the token at the caret', async () => {
    const result = await ev(`(() => {
      const input = $('#composer-input'), popup = $('#autocomplete-popup');
      const previous = selectedData, original = input.value;
      const type = (text, end = text.length) => {
        input.value = text;
        input.setSelectionRange(end, end);
        input.dispatchEvent(new Event('input', { bubbles: true }));
      };
      const key = key => input.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }));
      let last = 0;
      try {
        selectedData = { ...previous, files: Array.from({ length: 500 }, (_, i) => ({
          get path() { last = i; return 'src/file-' + i + '.js'; }, bytes: 32
        })) };
        type('Look @s');
        const row = popup.firstElementChild;
        type('Look @srcplease', 9);
        const count = popup.childElementCount, inspected = last + 1;
        key('ArrowDown');
        const reused = row === popup.firstElementChild;
        const active = input.getAttribute('aria-activedescendant');
        key('Tab');
        const accepted = input.value, caret = input.selectionStart;
        type(accepted + ' more text');
        const closed = popup.classList.contains('hidden') && !input.hasAttribute('aria-activedescendant');
        type('/god');
        const slash = popup.querySelector('[aria-selected="true"] .ac-name')?.textContent;
        key('Escape');
        return { count, inspected, reused, active, accepted, caret, closed, slash };
      } finally {
        selectedData = previous;
        type(original);
      }
    })()`);
    assert.deepEqual(result, { count: 12, inspected: 12, reused: true, active: 'ac-option-1',
      accepted: 'Look @src/file-1.js please', caret: 'Look @src/file-1.js '.length, closed: true, slash: '/godmode' });
  });

  await t.test('long streams keep stable blocks and match fresh rendering through Markdown changes', async () => {
    const result = await ev(`(() => {
      const host = document.createElement('div');
      const original = document.createElement('div');
      const prefix = '### Summary\\n\\n' + 'A paragraph with **bold** text.\\n\\n'.repeat(260);
      const check = text => {
        updateStreamingMarkdown(host, text);
        original.innerHTML = renderStreamTextMarkup(text);
        return host.isEqualNode(original.querySelector('.stream-md-body'));
      };
      host.className = 'stream-md-body';
      const initial = check(prefix + 'First | Second');
      const heading = host.querySelector('.message-markdown > :first-child');
      const table = check(prefix + 'First | Second\\n---|---\\n1 | 2');
      const list = check(prefix + '- One\\n- Two\\n\\n<script>text</script>');
      const shorter = check(prefix);
      const reused = heading && heading === host.querySelector('.message-markdown > :first-child');
      const reset = check('Other response\\n\\n' + prefix);
      const fallback = check(prefix + '*'.repeat(2000)) && !!host.querySelector('.message-text');
      const recovered = check(prefix) && check('Short reply.');
      return { initial, table, list, shorter, reused, reset, fallback, recovered };
    })()`);
    assert.deepEqual(result, { initial: true, table: true, list: true, shorter: true,
      reused: true, reset: true, fallback: true, recovered: true });
  });

  await t.test('Venice catalog errors offer an immediate retry in the picker', async () => {
    offline = true;
    // Opening the picker during a manual refresh must not replace its result
    // with an older cached success or hide the retry button.
    await ev(`(async () => {
      const original = window.fetch;
      const gate = Promise.withResolvers();
      window.fetch = async (url, opts) => {
        if (String(url).includes('/venice-models?refresh=1')) await gate.promise;
        return original(url, opts);
      };
      try {
        const manual = loadVeniceCatalog(true);
        const opened = openModels();
        gate.resolve();
        await Promise.all([manual, opened]);
      } finally { window.fetch = original; }
    })()`);
    assert.match(await ev('$("#model-picker-results").innerText'), /last catalog/);
    offline = false;
    await ev("$('[data-venice-retry]').click()");
    await waitFor(() => ev('!veniceRefreshing && !veniceCatalog.warning && !$("[data-venice-retry]")'), 'Venice catalog recovery');
    await ev('$("#model-picker").close()');
  });

  await t.test('search Venice in Settings and switch primary without losing audio or video', async () => {
    await ev("selectModel('venice-catalog:choice-002',{scope:null})");
    const result = await ev(`(async () => {
      clearComposerAttachments();
      const count = await addComposerFiles([new File(['video'], 'test.MP4'), new File(['wav'], 'sample.wav',{type:'audio/x-wav'})]);
      const over = await addComposerFiles([{name:'big.mp4',size:1024**3+1,type:'video/mp4'}]);
      const unsupported = await addComposerFiles([new File(['x'],'movie.mkv'),new File(['test'],'report.docx')]);
      return {count,over,unsupported,blocked:$('#composer-send').disabled,notice:$('#composer-attachment-notice').innerText,
        types:composerAttachments.map(a=>a.mediaType),images:$('#composer-attachments').querySelectorAll('img').length};
    })()`);
    assert.deepEqual(result.types, ['video/mp4','audio/wav']);
    assert.equal(result.count,2);
    assert.equal(result.images + result.over + result.unsupported,0);
    assert.ok(result.blocked);
    assert.match(result.notice, /Video and Audio/);
    await ev('openModelPicker(null, $("#composer-model"))');
    assert.equal(await ev('pickerModels[0].id'), 'venice-catalog:choice-137');
    await ev('$("#model-picker").close()');
    await ev("openSettings('models',{subtab:'catalog'})");
    const matches = await ev(`(() => {
      const input = $('#unified-catalog-search');
      input.value = 'choice-137';
      input.dispatchEvent(new Event('input',{bubbles:true}));
      return [$('#venice-list').clientHeight, $$('#venice-list [data-venice-use]').length, $('#venice-list').innerText];
    })()`);
    assert.ok(matches[0] > 0, JSON.stringify(matches));
    assert.equal(matches[1],1);
    assert.match(matches[2], /Video.*Audio/);
    await pool.act(sid,{action:'click',selector:'[data-venice-use="venice-catalog:choice-137"]'},{privacy:{localOnly:false}});
    await waitFor(() => ev("newConversationProviders()[0]==='venice-catalog:choice-137'"), 'new Venice primary');
    assert.equal(await ev("localStorage.getItem('g0dc0d3.preferredProvider')"),'venice-catalog:choice-137');
    await ev('$("#settings-dialog").close()');
    assert.equal(await ev('$("#composer-send").disabled'),false);
    assert.equal(await ev('composerAttachments.length'),2);
    const restricted = await ev(`(() => {
      const previous = state.privacy;
      try {
        state.privacy = {settings:{localOnly:true}, providers:[]};
        renderComposer();
        return $('#composer-send').disabled;
      } finally { state.privacy = previous; renderComposer(); }
    })()`);
    assert.equal(restricted,true);
    assert.match(await ev('$("#composer-attachment-notice").innerText'), /Original media/);
    await ev('clearComposerAttachments()');
  });

  await t.test('1 GiB video uses a raw local request, labels the copy and cancels cleanly', async () => {
    const result = await ev(`(async () => {
      const original = window.fetch;
      const video = { name:'large.mov', type:'video/quicktime', size:1024**3 };
      const requests = [];
      try {
        window.fetch = (url, init) => {
          if (url !== '/api/attachments/video') return original(url, init);
          requests.push([init.body === video, init.headers['Content-Type']]);
          if (requests.length === 2) return new Promise((resolve,reject) => {
            init.signal.addEventListener('abort', () => reject(init.signal.reason));
          });
          return Response.json({dataUrl:'data:video/mp4;base64,Y29weQ==',bytes:4});
        };
        const over = await addComposerFiles([{...video, size:video.size+1}]);
        const audio = await addComposerFiles([{name:'large.mp3',size:24*1024**2+1,type:'audio/mpeg'}]);
        const accepted = await addComposerFiles([video]);
        const notice = $('#composer-attachment-notice').innerText;
        const name = composerAttachments[0]?.name;
        clearComposerAttachments();
        const work = addComposerFiles([video]);
        const blocked = $('#composer-send').disabled;
        $('#composer-attachment-notice button').click();
        const cancelled = await work;
        return {requests, over, audio, accepted, notice, name, blocked, cancelled,
          remaining:composerAttachments.length, reads:attachmentReads};
      } finally {window.fetch = original; clearComposerAttachments();}
    })()`);
    assert.deepEqual(result.requests, [[true,'video/quicktime'],[true,'video/quicktime']]);
    assert.equal(result.accepted,1);
    assert.match(result.notice,/compressed copies/);
    assert.equal(result.name,'large.compressed.mp4');
    assert.equal(result.blocked,true);
    assert.equal(result.over + result.audio + result.cancelled + result.remaining + result.reads,0);
  });

  await t.test('large attachments share space, respect source limits and label excerpts', async () => {
    const result = await ev(`(async () => {
      clearComposerAttachments();
      const accepted = await addComposerFiles([new File(['x'.repeat(3*1024*1024)], 'large.txt', {type:'text/plain'})]);
      const note = $('#composer-attachment-notice');
      const noticeNode = note.firstChild;
      updateAttachmentNotice();
      const stableNotice = !!noticeNode && noticeNode === note.firstChild;
      const outgoing = composeOutgoingMessage('Review the attachment.');
      const meta = composerFileAttachments[0]?.meta;
      // A sparse file double verifies only a prefix is read without allocating a gigabyte on CI.
      let bytesRead = 0;
      const sparse = {name:'huge.log', size:1024**3, type:'text/plain', slice(start,end) {
        bytesRead += end - start;
        return new Blob(['y'.repeat(end - start)]);
      }};
      const over = await addComposerFiles([{...sparse,size:sparse.size+1}]);
      const boundary = await addComposerFiles([sparse]);
      const rest = await addComposerFiles(Array.from({length:31},(_,i)=>new File(['sample '+i], 'note-'+i+'.txt')));
      const combined = composeOutgoingMessage('Keep this request.');
      const parsed = splitAttachedFileBlocks(combined);
      const result = {accepted,over,boundary,bytesRead,meta,length:outgoing.length,rest,stableNotice,
        excerpt:outgoing.includes('remaining file content not included'),
        count:parsed.files.length,last:parsed.files.at(-1).content,prose:parsed.prose,
        lengths:parsed.files.slice(0,2).map(f=>f.content.length),total:combined.length,
        notice:document.querySelector('#composer-attachment-notice').innerText};
      clearComposerAttachments(); return result;
    })()`);
    assert.equal(result.accepted, 1); assert.equal(result.over, 0); assert.equal(result.boundary, 1);
    assert.equal(result.stableNotice, true);
    assert.equal(result.bytesRead, 8000000);
    assert.match(result.meta, /3.0 MB.*excerpt/);
    assert.equal(result.excerpt, true);
    assert.ok(result.length > 1900000 && result.length <= 2000000);
    assert.equal(result.rest, 30);
    assert.equal(result.count, 32);
    assert.equal(result.last, 'sample 29');
    assert.equal(result.prose, 'Keep this request.');
    assert.ok(result.total <= 2000000 && result.lengths.every(n => n > 990000));
    assert.match(result.notice, /2 of 32 documents excerpted/);
    const media = await ev(`(async () => {
      const canvas = document.createElement('canvas');
      const png = await new Promise(resolve=>canvas.toBlob(resolve));
      const images = Array.from({length:17},(_,i)=>new File([png], i+'.png',{type:'image/png'}));
      const count = await addComposerFiles(images);
      const pdf = new File(['%PDF-1.4\\nstream\\nBT (Browser fixture) Tj ET\\nendstream\\n'], 'fixture.pdf', {type:'application/pdf'});
      const added = await addComposerFiles([pdf]);
      const text = composerFileAttachments[0]?.content;
      const over = await addComposerFiles([{name:'big.pdf',size:100*1024*1024+1,type:'application/pdf'}]);
      clearComposerAttachments();
      return {count,added,text,over};
    })()`);
    assert.deepEqual(media, {count:16,added:1,text:'Browser fixture',over:0});
    const pdf = Buffer.concat([Buffer.from('%PDF-1.4\n1 0 obj << /Type /Page >> endobj\nstream\nBT (Large PDF fixture) Tj ET\nendstream\n'), Buffer.alloc(7*1024*1024, 32)]);
    const response = await fetch(base + '/api/attachments/extract', { method: 'POST', headers: { 'content-type': 'application/json', 'x-g0d-request': '1' }, body: JSON.stringify({name:'large.pdf',dataBase64:pdf.toString('base64')}) });
    assert.equal(response.status, 200);
    assert.match((await response.json()).text, /Large PDF fixture/);
    const binary = await fetch(base + '/api/attachments/extract', { method: 'POST', headers: { 'content-type': 'application/pdf', 'x-g0d-request': '1' }, body: Buffer.concat([pdf, Buffer.alloc(14*1024*1024,32)]) });
    assert.equal(binary.status, 200);
    assert.match((await binary.json()).text, /Large PDF fixture/);
    const rejected = await fetch(base + '/api/attachments/extract', { method: 'POST', headers: { 'content-type': 'application/json', 'x-g0d-request': '1' }, body: JSON.stringify({dataBase64:Buffer.alloc(20*1024*1024+1,32).toString('base64')}) });
    assert.equal(rejected.status, 413);
  });

  await t.test('live draft copy acknowledges the asynchronous clipboard result', async () => {
    const result = await ev(`(async () => {
      let copied;
      Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: async text => { copied = text; } } });
      try {
        openLiveDraftDock({ name: 'repo.write', preview: 'Fixture draft' });
        const button = document.querySelector('[data-draft-copy]');
        button.click();
        await new Promise(resolve => setTimeout(resolve, 0));
        return [copied, button.textContent];
      } finally {
        delete navigator.clipboard;
        closeArtifactDock();
      }
    })()`);
    assert.deepEqual(result, ['Fixture draft', 'Copied']);
  });

  await t.test('the compact preview keeps controls reachable and dismisses menus before closing the dock', async () => {
    await ev('document.querySelectorAll("dialog[open]").forEach(d => d.close())');
    const resize = width => pool.sessions.get(sid).send('Emulation.setDeviceMetricsOverride',
      { width, height: 760, deviceScaleFactor: 1, mobile: false });
    const click = selector => pool.act(sid, { action: 'click', selector, waitMs: 50 });
    try {
      await resize(482);
      await ev(`openLivePreview({ html: '# Example', title: 'long-project-notes-for-the-review-team.md', artifactKey:'menu-test' })`);
      for (const width of [482, 320, 390]) {
        await resize(width);
        const layout = await ev(`(() => {
          const bar = document.querySelector('.preview-bar');
          const rect = bar.getBoundingClientRect();
          const close = bar.querySelector('[data-preview-close]').getBoundingClientRect();
          return [bar.scrollWidth <= bar.clientWidth, rect.height <= 55,
            close.right <= innerWidth && close.width > 0, document.querySelector('.preview-tabs').offsetHeight];
        })()`);
        assert.deepEqual(layout, [true, true, true, 0], 'preview toolbar at ' + width);
      }
      await click('.preview-picker summary');
      await click('[data-preview-vp="mobile"]');
      assert.equal(await ev('document.querySelector(".preview-picker summary").dataset.hint'), 'Viewport · Mobile');
      assert.ok(await ev('document.querySelector(".artifact-stage").classList.contains("vp-mobile")'));
      await click('.preview-more summary');
      assert.deepEqual(await ev(`[...document.querySelectorAll('.preview-more button')].filter(b=>b.offsetWidth).map(b=>b.dataset.previewExport || b.textContent.trim())`), ['−', '100%', '+', 'Run Auto-QA', 'Console 0', 'Save file', 'pdf', 'png']);
      await pool.act(sid, { action: 'press', key: 'Escape', waitMs: 60 });
      assert.deepEqual(await ev('[artifactDockState.open, document.querySelector(".preview-more").open, document.activeElement.matches(".preview-more summary")]'), [true, false, true]);
      await click('.preview-more summary');
      await click('[data-preview-console]');
      assert.ok(await ev('artifactDockState.consoleOpen && !document.querySelector(".preview-more").open'));
      await click('[data-artifact-mode="code"]');
      assert.equal(await ev('artifactDockState.viewMode'), 'code');
      await click('[data-artifact-mode="preview"]');
      await click('[data-preview-fullscreen]');
      assert.equal(await ev('document.querySelector("[data-preview-fullscreen]").dataset.hint'), 'Exit fullscreen');
      await click('[data-preview-fullscreen]');
      await click('[data-preview-close]');
      assert.equal(await ev('artifactDockState.open'), false);
    } finally {
      await ev('closeArtifactDock()');
      await pool.sessions.get(sid).send('Emulation.clearDeviceMetricsOverride');
    }
  });

  await t.test('PDF zoom stays in its own tab and leaves the chat and toolbar alone', async () => {
    const session = pool.sessions.get(sid);
    const workspace = path.join(dir, 'zoom');
    await fs.mkdir(workspace);
    const pdf = await session.send('Page.printToPDF', { pageRanges: '1' });
    await fs.writeFile(path.join(workspace, 'sample.pdf'), Buffer.from(pdf.data, 'base64'));
    const { id } = await app.runtime.createTask({ objective: 'Read sample', workspace, providers: [providers.keys().next().value] });
    const click = selector => pool.act(sid, { action: 'click', selector, waitMs: 50 });
    const zoom = () => ev("$('.artifact-stage').dataset.zoom");
    try {
      await ev(`selectTask('${id}')`);
      await ev(`openLivePreview({taskId:'${id}',entry:'sample.pdf',artifactKey:'sample'})`);
      assert.equal(await ev("artifactDockState.session.mediaKind"), 'pdf');
      const metrics = () => ev("[getComputedStyle($('#composer-input')).fontSize, $('.preview-bar').offsetHeight, $('.artifact-pdf-frame').getBoundingClientRect().width]");
      const before = await metrics();
      await click('[data-preview-zoom="1"]');
      assert.equal(await zoom(), '110');
      const after = await metrics();
      assert.deepEqual(after.slice(0,2), before.slice(0,2));
      assert.ok(after[2] > before[2] * 1.07);
      assert.ok(await ev("$('.artifact-stage').scrollWidth > $('.artifact-stage').clientWidth"));
      await ev(`openLivePreview({html:'<p>Other</p>',title:'other.html',artifactKey:'other'})`);
      assert.equal(await zoom(), '100');
      await click('[data-preview-tab="sample"]');
      await waitFor(async () => (await zoom()) === '110', 'PDF tab zoom restored');
      await ev("(() => { window.__pdfFrame = $('.artifact-pdf-frame').contentWindow; return true; })()");
      const shortcut = key => ev(`$('.preview-bar').dispatchEvent(new KeyboardEvent('keydown', {key:'${key}', metaKey:true, bubbles:true, cancelable:true}))`);
      assert.equal(await shortcut('+'), false);
      assert.equal(await zoom(), '120');
      assert.equal(await shortcut('-'), false);
      assert.equal(await zoom(), '110');
      assert.equal(await shortcut('0'), false);
      assert.equal(await zoom(), '100');
      assert.ok(await ev("window.__pdfFrame === $('.artifact-pdf-frame').contentWindow"));
      for (const width of [320, 390, 860]) {
        await session.send('Emulation.setDeviceMetricsOverride', { width, height: 720, deviceScaleFactor: 1, mobile: false });
        assert.ok(await ev("$('.preview-bar').scrollWidth <= $('.preview-bar').clientWidth && $('[data-preview-close]').getBoundingClientRect().right <= innerWidth"));
      }
      await click('[data-preview-zoom="-1"]');
      assert.equal(await zoom(), '90');
      await click('[data-preview-zoom="0"]');
      assert.equal(await zoom(), '100');
    } finally {
      await ev('closeArtifactDock()');
      await session.send('Emulation.clearDeviceMetricsOverride');
    }
    assert.equal(await ev('G0DPreviewTabs.zoomPanel(1)'), false);
  });

  await t.test('preview tabs switch, close and clear when leaving the chat', async () => {
    await ev('document.querySelectorAll("dialog[open]").forEach(d => d.close())');
    await ev(`openLivePreview({html:'<!doctype html><h1>First build</h1>',title:'first.html',artifactKey:'first'})`);
    await ev(`openLivePreview({html:'<!doctype html><h1>Second build</h1>',title:'second.html',artifactKey:'second'})`);
    assert.equal(await ev('document.querySelectorAll(".preview-tab").length'), 2);
    assert.ok(await ev('document.querySelector(".preview-tabs").offsetHeight > 0 && !document.querySelector(".preview-name").offsetWidth'));
    await pool.act(sid, { action: 'click', selector: '[data-preview-tab="first"]' }, { privacy: { localOnly: false } });
    for(let i=0;i<100 && await ev('artifactDockState.key') !== 'first';i++) await new Promise(r=>setTimeout(r,25));
    assert.equal(await ev('artifactDockState.key'), 'first');
    assert.equal(await ev('document.querySelectorAll("#artifact-dock iframe").length'), 1);
    assert.equal(await ev('document.querySelector(".artifact-iframe").getAttribute("sandbox")'), 'allow-scripts allow-pointer-lock allow-forms');
    await pool.act(sid, { action: 'click', selector: '[data-preview-tab-close="first"]' }, { privacy: { localOnly: false } });
    for(let i=0;i<100 && await ev('artifactDockState.key') !== 'second';i++) await new Promise(r=>setTimeout(r,25));
    assert.equal(await ev('artifactDockState.key'), 'second');
    assert.equal(await ev('document.querySelectorAll(".preview-tab").length'), 1);
    assert.ok(await ev('!document.querySelector(".preview-tabs").offsetHeight && document.querySelector(".preview-name").offsetWidth > 0'));
    await ev(`(async () => { for(let i=0;i<10;i++) await openLivePreview({html:'<!doctype html><h1>Bounded preview '+i+'</h1>',title:'build-'+i+'.html',artifactKey:'bounded-'+i}); })()`);
    assert.equal(await ev('document.querySelectorAll(".preview-tab").length'), 8);
    assert.equal(await ev('document.querySelectorAll("#artifact-dock iframe").length'), 1);
    await ev('newConversation()');
    await ev(`openLivePreview({html:'<!doctype html><h1>New chat</h1>',title:'new.html',artifactKey:'new'})`);
    assert.equal(await ev('document.querySelectorAll(".preview-tab").length'), 1);
    await ev('closeArtifactDock()');
    assert.deepEqual(await ev('__uiErrors'), []);
  });

  await t.test('preview permits local form handlers and inline data, but blocks native submission', async () => {
    // BrowserPool separately denies opaque-origin requests to loopback. Use inline data here.
    const html = `<!doctype html><form action="./data.json"></form><script>
        document.addEventListener('securitypolicyviolation', e => console.warn('blocked-' + e.effectiveDirective));
        const form = document.querySelector('form');
        form.addEventListener('submit', e => {
          e.preventDefault();
          fetch('data:text/plain,local-data').then(r => r.text()).then(text => { console.warn(text); form.submit(); });
        });
        form.requestSubmit();
      </script>`;
    await ev(`openLivePreview({html:${JSON.stringify(html)},title:'forms.html'})`);
    for (const message of ['local-data', 'blocked-form-action']) {
      await waitFor(() => ev(`artifactDockState.logs.some(l => l.message === '${message}')`), message);
    }
    await ev('closeArtifactDock()');
  });
});
