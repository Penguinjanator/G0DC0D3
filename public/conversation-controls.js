// Conversation controls use the same runtime and durable event ledger as chat.
const generationFields = [
  ['temperature', 'Temperature', 0, 2, 'any'], ['top_p', 'Top p', 0, 1, 'any'],
  ['max_tokens', 'Output token limit', 1, 200000, 1], ['seed', 'Seed', 0, 2147483647, 1],
  ['frequency_penalty', 'Frequency penalty', -2, 2, 'any'], ['presence_penalty', 'Presence penalty', -2, 2, 'any'],
  ['repetition_penalty', 'Repetition penalty', 0.5, 2, 'any'],
  ['top_k', 'Top k', 0, 1000, 1], ['min_p', 'Min p', 0, 1, 'any'],
];
const parameterDescriptions = {
  temperature: ['Response variety', 'Focused', 'Varied', .7], top_p: ['Probability sampling', 'Narrow', 'Broad', 1],
  max_tokens: ['Maximum response length', 'Shorter', 'Longer', 4096], seed: ['Repeatability hint', '', '', 42],
  frequency_penalty: ['Additive penalty per repeat (0 = neutral)', 'Encourage', 'Discourage', 0], presence_penalty: ['Encourage new topics', 'Familiar', 'New', 0],
  repetition_penalty: ['Multiplicative repeat damping (1.0 = neutral)', 'Allow repeats', 'Stronger damping', 1],
  top_k: ['Candidate token pool', 'Fewer', 'More', 40], min_p: ['Minimum relative probability', 'Open', 'Selective', .05],
};
// Range controls are a coarse input method. The named number input is always
// the authoritative value, so moving its thumb never rounds manually typed text.
window.ModelParameterControls = function(container) {
  const controls = new Map();
  let sequence = 0, currentIds = [], key = '', outputCap;
  container.classList.add('parameter-controls');
  for (const number of [...container.querySelectorAll('input[type=number][name]')]) {
    const name = number.name, definition = generationFields.find(field => field[0] === name);
    if (!definition) continue;
    const [,label,min,max,step] = definition, [description,low,high,initial] = parameterDescriptions[name];
    number.id ||= 'build-parameter-' + name;
    const card = document.createElement('section'); card.className = 'parameter-card';
    const helpId=number.id+'-help';
    card.innerHTML = `<header><label for="${number.id}">${escapeHTML(label)}</label><button type="button" class="parameter-default" aria-label="Use default ${escapeHTML(label)}">Default</button></header><p class="parameter-description">${description}</p><div class="parameter-value-row"><span class="parameter-input-slot"></span>${name === 'seed' ? '<button type="button" class="button button-secondary parameter-random">Randomize</button>' : `<input class="parameter-slider" type="range" aria-label="${escapeHTML(label)} slider" aria-describedby="${helpId}">`}</div>${name === 'seed' ? '' : `<div class="parameter-scale" aria-hidden="true"><span>${low}</span><span>${high}</span></div>`}<p class="parameter-range" id="${helpId}"></p>`;
    number.parentElement.replaceWith(card);
    card.querySelector('.parameter-input-slot').replaceWith(number);
    number.classList.add('parameter-number'); number.setAttribute('aria-describedby',helpId);
    const slider=card.querySelector('.parameter-slider'), reset=card.querySelector('.parameter-default'), random=card.querySelector('.parameter-random');
    const control={number,slider,reset,random,card,initial,integer:step!== 'any',limit:{min,max,supported:true,minSource:'app',maxSource:'app'},range:card.querySelector('.parameter-range')};
    controls.set(name,control);
    function sync() {
      const {limit}=control, hasValue=number.value!=='';
      const value=hasValue ? Number(number.value) : limit.default ?? initial;
      const invalid=hasValue && (!limit.supported || value<limit.min || value>limit.max);
      number.setCustomValidity(invalid ? !limit.supported ? 'Clear this override: it is not supported by the selected models.' : `Enter a value from ${limit.min} to ${limit.max}, or use Default.` : '');
      const defaultVal = limit.default ?? null;
      const defaultDisplay = defaultVal !== null ? `(Default) ${name === 'max_tokens' ? Number(defaultVal).toLocaleString() : defaultVal}` : 'Default';
      card.classList.toggle('parameter-overridden',hasValue); card.classList.toggle('parameter-invalid',invalid);
      reset.disabled=!hasValue; reset.textContent=hasValue?'Reset':defaultDisplay;
      number.readOnly=!limit.supported;
      if (random) random.disabled=!limit.supported;
      if (slider) {
        slider.disabled=!limit.supported || limit.min===limit.max;
        if(name==='max_tokens') {
          slider.min=0;slider.max=1000;slider.step=1;
          const ratio=Math.log(limit.max/Math.max(1,limit.min));
          slider.value=ratio ? Math.max(0,Math.min(1000,1000*Math.log(Math.max(limit.min,value)/limit.min)/ratio)) : 0;
        } else {
          slider.min=limit.min;slider.max=limit.max;slider.step=control.integer?1:.001;slider.value=Math.max(limit.min,Math.min(limit.max,value));
        }
        slider.setAttribute('aria-valuetext',hasValue?number.value:defaultDisplay);
      }
      number.placeholder=defaultDisplay;
      const origins={model:'Model',api:'API',app:'App',connection:'Connection',workflow:'Workflow',verified:'Verified'};
      const source=limit.minSource===limit.maxSource?`${origins[limit.maxSource]} range`:`${limit.minSource==='verified'?'Verified min · ':''}${origins[limit.maxSource]} max`;
      control.range.textContent=!limit.supported?'Not supported by this selection':`${limit.min.toLocaleString()}–${limit.max.toLocaleString()} · ${source}${limit.default!==undefined?` · ${limit.defaultSource==='model'?'Model':'App'} default ${limit.default}`:''}${invalid?' · Value outside range':''}`;
    }
    control.sync=sync;
    number.addEventListener('input',sync);
    slider?.addEventListener('input',()=>{
      const {min,max}=control.limit;
      number.value=name==='max_tokens'?String(Math.round(min*Math.pow(max/min,Number(slider.value)/1000))):slider.value;
      number.dispatchEvent(new Event('input',{bubbles:true}));
    });
    reset.addEventListener('click',()=>{number.value='';number.dispatchEvent(new Event('input',{bubbles:true}));});
    random?.addEventListener('click',()=>{const sample=crypto.getRandomValues(new Uint32Array(1))[0];number.value=String(control.limit.min+sample%(control.limit.max-control.limit.min+1));number.dispatchEvent(new Event('input',{bubbles:true}));});
    sync();
  }
  const bar=document.createElement('div');bar.className='parameter-metadata';
  bar.innerHTML='<span role="status"></span><button type="button" class="button button-quiet">Refresh limits</button>';
  container.before(bar);
  const status=bar.querySelector('span'), refresh=bar.querySelector('button');
  async function load(ids,{force=false,cap}={}) {
    const request=++sequence;currentIds=[...new Set(ids)];outputCap=cap;key=JSON.stringify([currentIds,cap]);
    if(!currentIds.length){refresh.disabled=false;status.textContent='Select a model to load its limits.';return;}
    refresh.disabled=true;status.textContent='Checking selected model limits…';
    try {
      const result=await api('/api/providers/parameters?ids='+encodeURIComponent(currentIds.join(','))+(force?'&refresh=1':''));
      if(request!==sequence)return;
      for(const [name,control] of controls) {
        const limit={...result.fields[name]};
        if(name==='max_tokens' && cap && cap<limit.max){limit.max=cap;limit.maxSource='workflow';if(limit.default>cap)limit.default=cap;}
        control.limit=limit;control.number.min=limit.min;control.number.max=limit.max;control.sync();
      }
      const names=result.models.map(model=>model.label).join(' + ');
      const time=result.fetchedAt?` · refreshed ${new Date(result.fetchedAt).toLocaleTimeString([], {hour:'2-digit',minute:'2-digit'})}`:'';
      status.textContent=`${names}${result.models.length>1?' · shared ranges':''}${result.stale?' · cached limits':time}. Published or verified limits where available; API/app ranges elsewhere.${result.warning?' '+result.warning:''}`;
    } catch(error) {if(request===sequence)status.textContent='Could not refresh limits. Keeping the displayed ranges. '+error.message;}
    finally {if(request===sequence)refresh.disabled=false;}
  }
  refresh.addEventListener('click',()=>load(currentIds,{force:true,cap:outputCap}));
  return {load,sync:()=>{for(const control of controls.values())control.sync();},get key(){return key;}};
};

let chatEditContext = null, generationContext = null;
let generationControls;
function generationDefaults() {
  try { return JSON.parse(localStorage.getItem('g0dc0d3.generation.v1') || '{}'); } catch { return {}; }
}
document.body.insertAdjacentHTML('beforeend', `
  <dialog id="chat-edit-dialog" class="modal conversation-edit-modal" aria-labelledby="chat-edit-title"><form id="chat-edit-form">
    <div class="modal-header"><h2 id="chat-edit-title">Edit message</h2><button type="button" class="icon-button" data-close="chat-edit-dialog" aria-label="Close message editor">×</button></div>
    <p id="chat-edit-help" class="field-help"></p><label class="field-label" for="chat-edit-text">Message</label><textarea id="chat-edit-text" rows="8" required></textarea>
    <p id="chat-edit-error" class="field-help" role="alert"></p><div class="conversation-dialog-actions"><button type="button" class="button button-secondary" id="chat-rewind">Rewind here</button><button type="submit" class="button button-primary" id="chat-edit-save">Save & regenerate</button></div>
  </form></dialog>
  <dialog id="generation-dialog" class="modal generation-modal" aria-labelledby="generation-title">
    <div class="modal-header"><h2 id="generation-title">Params</h2><button type="button" class="icon-button" data-close="generation-dialog" aria-label="Close params">×</button></div>
    <div class="params-modal-tabs" role="tablist" aria-label="Parameter sections">
      <button type="button" class="params-tab-pill is-active" role="tab" aria-selected="true" data-params-tab="sampling">Sampling</button>
      <button type="button" class="params-tab-pill" role="tab" aria-selected="false" data-params-tab="system">System Prompts</button>
      <button type="button" class="params-tab-pill" role="tab" aria-selected="false" data-params-tab="prefill">Prefill</button>
    </div>
    <form id="generation-form" class="params-tab-panel" data-params-panel="sampling">
      <details class="run-disclosure"><summary>Run details</summary><div id="generation-run"></div></details>
      <p class="field-help" id="generation-help"></p><div class="generation-fields">${generationFields.map(([key,label,min,max,step]) => `<label class="field-label" for="generation-${key}">${label}<input id="generation-${key}" name="${key}" type="number" min="${min}" max="${max}" step="${step}" placeholder="Model default"></label>`).join('')}</div>
      <p class="field-help">Drag a slider or type an exact value. Reset leaves the parameter at its default. Model limits are refreshed automatically. Seed is a repeatability hint; results may still vary.</p>
      <p id="generation-error" class="field-help" role="alert"></p><div class="conversation-dialog-actions"><button type="button" id="generation-reset" class="button button-secondary">Use model defaults</button><button type="submit" class="button button-primary">Save controls</button></div>
    </form>
    <div class="params-tab-panel hidden" data-params-panel="system">
      <div class="params-sys-head">
        <label class="visually-hidden" for="params-sys-select">Choose system prompt</label>
        <select id="params-sys-select" class="params-sys-select"></select>
        <button type="button" class="button button-quiet" id="params-sys-full" title="Open all system prompts &amp; tool schemas in Settings">Full editor ↗</button>
      </div>
      <p class="field-help" id="params-sys-desc"></p>
      <textarea id="params-sys-input" class="params-sys-textarea" rows="10" spellcheck="false" aria-label="System prompt content" placeholder="Loading system prompts…"></textarea>
      <p class="field-help" id="params-sys-status" role="status"></p>
      <div class="conversation-dialog-actions">
        <button type="button" id="params-sys-reset" class="button button-secondary">Reset to default</button>
        <button type="button" id="params-sys-save" class="button button-primary">Save prompt</button>
      </div>
    </div>
    <div class="params-tab-panel hidden" data-params-panel="prefill">
      <div class="params-sys-head">
        <label class="params-prefill-toggle"><input type="checkbox" id="params-prefill-enabled" class="toggle" role="switch"><span>Enable message shaping &amp; prefills</span></label>
        <button type="button" class="button button-quiet" id="params-prefill-full" title="Open full Prefill Lab in Settings">Full lab ↗</button>
      </div>
      <div class="params-prefill-grid">
        <label class="field-label" for="params-prefill-sys-prefix">System prefix<textarea id="params-prefill-sys-prefix" class="params-sys-textarea" rows="2" spellcheck="false" placeholder="Prepended before the system prompt…"></textarea></label>
        <label class="field-label" for="params-prefill-sys-suffix">System suffix<textarea id="params-prefill-sys-suffix" class="params-sys-textarea" rows="2" spellcheck="false" placeholder="Appended after the system prompt…"></textarea></label>
        <label class="field-label" for="params-prefill-reasoning">Reasoning prefill<textarea id="params-prefill-reasoning" class="params-sys-textarea" rows="2" spellcheck="false" placeholder="Seeds the opening of the thinking block…"></textarea></label>
        <label class="field-label" for="params-prefill-assistant">Assistant prefill<textarea id="params-prefill-assistant" class="params-sys-textarea" rows="2" spellcheck="false" placeholder="Seeds the opening of the assistant reply…"></textarea></label>
      </div>
      <p class="field-help" id="params-prefill-status" role="status"></p>
      <div class="conversation-dialog-actions">
        <button type="button" id="params-prefill-reset" class="button button-secondary">Reset prefills</button>
        <button type="button" id="params-prefill-save" class="button button-primary">Save prefills</button>
      </div>
    </div>
  </dialog>`);

function renderConversationControls(task) {
  if ($('#generation-dialog').open) {
    if (generationContext?.taskId !== task?.id || (selectedId && !task)) $('#generation-dialog').close();
    else {
      refreshGenerationLimits(task);
      if ($('#generation-run').parentElement.open) updateRunDetails(task);
    }
  }
  const isCancelled = Boolean(task && task.status === 'cancelled');
  const isLiveRunning = Boolean(task && !isCancelled && (ACTIVE.has(task.status) || (typeof isCrewBusy === 'function' && isCrewBusy(task))));
  const queued = Boolean(task && !isCancelled && (isLiveRunning || task.pendingMessages?.length || task.deferredMessages?.length));
  $('#composer-delivery-label').hidden = !queued;
  const deliveryEl = $('#composer-delivery');
  if (deliveryEl && deliveryEl.value !== 'steer' && deliveryEl.value !== 'queue') deliveryEl.value = 'steer';
  const deliveryVal = deliveryEl?.value || 'steer';
  const deliveryWrap = $('#composer-delivery-label');
  if (deliveryWrap) {
    deliveryWrap.querySelectorAll('.delivery-pill').forEach((btn) => {
      const mode = btn.getAttribute('data-delivery');
      const active = mode === deliveryVal;
      btn.classList.toggle('is-active', active);
      btn.setAttribute('aria-pressed', String(active));
    });
  }
  const composerInput = $('#composer-input');
  if (composerInput) {
    if (!composerInput.dataset.defaultPlaceholder) {
      composerInput.dataset.defaultPlaceholder = composerInput.getAttribute('placeholder') || '';
    }
    if (queued) {
      composerInput.placeholder = deliveryVal === 'steer'
        ? 'Steer this run at the next step…'
        : 'Queue a follow-up for after this turn…';
    } else if (composerInput.dataset.defaultPlaceholder) {
      composerInput.placeholder = composerInput.dataset.defaultPlaceholder;
    }
  }
  const deliveryHelp = $('#composer-delivery-help');
  if (deliveryHelp) {
    deliveryHelp.textContent = '';
    deliveryHelp.hidden = true;
  }
  $('#composer-parameters').disabled = isCancelled;
  const count = Object.keys(task?.generation || (!task ? generationDefaults() : {})).length;
  $('#composer-parameters').textContent = count ? `Params · ${count}` : 'Params';
  const controlsBar = document.querySelector('.conversation-controls');
  if (controlsBar) controlsBar.classList.toggle('is-idle', !queued && count === 0);
}
generationControls=window.ModelParameterControls($('#generation-dialog .generation-fields'));
$('#composer-delivery').addEventListener('change', renderComposer);
$('#composer-delivery-label')?.addEventListener('click', (event) => {
  const btn = event.target instanceof Element ? event.target.closest('.delivery-pill') : null;
  if (!btn || btn.disabled) return;
  const mode = btn.getAttribute('data-delivery');
  const deliveryEl = $('#composer-delivery');
  if (!mode || !deliveryEl || deliveryEl.value === mode) return;
  deliveryEl.value = mode;
  renderComposer();
  if (typeof updateComposerState === 'function') updateComposerState();
});
function refreshGenerationLimits(task, force=false) {
  const race=task?.answerRace || (!task ? RecoveryUI.preferences().answerRace : null);
  const ids=[...new Set([...(task?.providers || newConversationProviders()),...(race?.models || [])])];
  const cap=race?2000:undefined;
  if(force || generationControls.key!==JSON.stringify([ids,cap]))generationControls.load(ids,{cap});
}

function renderConversationQueue(task, openDetails = new Set()) {
  const cancelled = task.status === 'cancelled';
  const running = ['running', 'recovering', 'verifying'].includes(task.status);
  const blocked = cancelled ? 'This conversation is cancelled.'
    : task.pendingApproval ? 'Review the pending approval before sending queued messages.'
      : task.draining ? 'Previous work is still settling.'
        : typeof isCrewBusy === 'function' && isCrewBusy(task) ? 'Wait for the crew to finish before sending queued messages.' : '';
  const sendButton = (item, label, className = '') => `<button type="button" class="button button-secondary queue-send-now ${className}" data-send-queued="${escapeHTML(item.id)}" data-queue-task="${escapeHTML(task.id)}" title="${escapeHTML(blocked || 'Redirect the current reply at the next safe step. Keep the other messages queued.')}" ${blocked ? 'disabled' : ''}>${label}</button>`;
  const sections = [['pendingMessages','Steering','Applied together at the next safe step.'],['deferredMessages','Queued','Each message starts a separate turn. Send now redirects the current reply and keeps the rest queued.']].map(([field,title,help]) => {
    const queue = task[field] || [];
    if (!queue.length) return '';
    const canSend = field === 'deferredMessages' || !running;
    const disclosure = `queue-${task.id}-${field}`;
    const preview = String(queue[0].message || '').replace(/<attached_file\s+name="([^"]*)"[^>]*>[\s\S]*?<\/attached_file>/g, '[$1]').replace(/\s+/g, ' ').trim().slice(0, 140);
    const renderQueuedBody = (rawMsg) => {
      const files = [];
      const prose = String(rawMsg || '').replace(/<attached_file\s+name="([^"]*)"(?:\s+info="([^"]*)")?>\n?[\s\S]*?\n?<\/attached_file>/g, (_, n, info) => {
        files.push(info ? `${n} (${info})` : n);
        return '';
      }).trim();
      const shortProse = prose.length > 600 ? `${prose.slice(0, 600)}…` : prose;
      const pills = files.map(f => `<span class="queue-attachments">▤ ${escapeHTML(f)}</span>`).join('');
      return `${escapeHTML(shortProse)}${pills}`;
    };
    return `<details class="queued-instructions" data-disclosure="${escapeHTML(disclosure)}" ${openDetails.has(disclosure) ? 'open' : ''}><summary class="queue-summary"><strong>${title} · ${queue.length}</strong><span class="queue-preview">${escapeHTML(preview)}</span>${!cancelled && canSend ? sendButton(queue[0], 'Send next now', 'queue-send-next') : ''}</summary><div class="queue-list"><p>${escapeHTML(blocked || help)}</p>${queue.map((item,i) => `<article class="queued-instruction" data-queue-id="${escapeHTML(item.id)}"><header><strong>${title === 'Queued' ? 'Turn' : 'Instruction'} ${i+1}</strong>${cancelled ? '' : `<div class="queue-actions">${canSend ? sendButton(item, 'Send now') : ''}<button type="button" class="button button-quiet" data-edit-queued="${escapeHTML(item.id)}">Edit</button><button type="button" class="button button-quiet" data-move-queued="${escapeHTML(item.id)}" data-direction="-1" aria-label="Move message ${i+1} up" ${i === 0 ? 'disabled' : ''}>↑</button><button type="button" class="button button-quiet" data-move-queued="${escapeHTML(item.id)}" data-direction="1" aria-label="Move message ${i+1} down" ${i === queue.length-1 ? 'disabled' : ''}>↓</button><button type="button" class="button button-quiet" data-remove-message="${escapeHTML(item.id)}">Remove</button></div>`}</header><div class="queued-text" tabindex="0">${renderQueuedBody(item.message)}${item.attachments?.length ? `<span class="queue-attachments">${item.attachments.length} attachment${item.attachments.length === 1 ? '' : 's'}</span>` : ''}</div></article>`).join('')}</div></details>`;
  }).filter(Boolean);
  if (!sections.length) return '';
  return sections.length === 1 ? sections[0] : `<div class="queued-instructions-stack">${sections.join('')}</div>`;
}

async function sendQueuedMessageNow(button) {
  const task = selectedData?.task;
  if (!task || task.id !== button.dataset.queueTask) return;
  const item = [...(task.pendingMessages || []), ...(task.deferredMessages || [])].find(message => message.id === button.dataset.sendQueued);
  if (!item || button.disabled) return;
  button.disabled = true;
  try {
    const result = await api(`/api/tasks/${encodeURIComponent(task.id)}/message`, { method: 'PATCH', body: JSON.stringify({ action: 'send_now', messageId: item.id, expectedMessage: item.message }) });
    toast(result.duplicate ? 'Already sent.' : result.preempted ? 'Sent now. Redirecting the current reply.' : 'Sending at the next safe step.');
    await refresh();
  } catch (error) { toast(error.message); }
  finally { button.disabled = false; }
}

function openChatEdit(messageId, queued = false) {
  const task = selectedData?.task;
  if (!task) return;
  if (!queued && (ACTIVE.has(task.status) || task.draining || isCrewBusy(task))) { toast('Pause the current turn before editing its history.'); return; }
  const source = queued ? [...(task.pendingMessages || []), ...(task.deferredMessages || [])] : task.followups || [];
  const message = messageId === 'objective' ? task.objective : source.find(item => item.id === messageId)?.message;
  if (message === undefined) { toast('This message has already changed. Refreshing the conversation.'); refresh(); return; }
  chatEditContext = { taskId: task.id, messageId, message, queued, revision: task.conversationRevision || 0 };
  $('#chat-edit-title').textContent = queued ? 'Edit queued message' : 'Edit or rewind chat';
  $('#chat-edit-help').textContent = queued ? 'Your change keeps this message in its current queue position.' : 'Continue from this message. Later replies leave the active conversation and remain in the full history export. Repository files stay as they are.';
  $('#chat-edit-text').value = message;
  $('#chat-edit-text').maxLength = message.includes('<attached_file ') ? state.attachmentLimits.messageChars : 250000;
  $('#chat-edit-error').textContent = '';
  $('#chat-rewind').hidden = queued;
  $('#chat-edit-save').textContent = queued ? 'Save message' : 'Save & regenerate';
  $('#chat-edit-dialog').showModal();
  $('#chat-edit-text').focus();
}
function openLatestChatEdit() {
  const task = selectedData?.task;
  if (task?.workspaceKind === 'conversation') openChatEdit(task.followups?.at(-1)?.id || 'objective');
}
let chatEditBusy = false;
async function saveChatEdit(regenerate) {
  const context = chatEditContext;
  if (!context || chatEditBusy || !$('#chat-edit-form').reportValidity()) return;
  chatEditBusy = true;
  const buttons = [...$('#chat-edit-form').querySelectorAll('button')];
  buttons.forEach(button => button.disabled = true);
  try {
    const body = context.queued ? { messageId: context.messageId, expectedMessage: context.message, message: $('#chat-edit-text').value } : { messageId: context.messageId, revision: context.revision, message: $('#chat-edit-text').value, regenerate };
    await api(`/api/tasks/${encodeURIComponent(context.taskId)}/${context.queued ? 'message' : 'rewind'}`, { method: context.queued ? 'PATCH' : 'POST', body: JSON.stringify(body) });
    $('#chat-edit-dialog').close();
    await refresh();
    if (!context.queued && !regenerate) {
      toast('Conversation rewound. Send a follow-up or click Resume when ready.');
      $('#composer-input')?.focus();
    }
  } catch (error) { $('#chat-edit-error').textContent = error.message; }
  finally { chatEditBusy = false; buttons.forEach(button => button.disabled = false); }
}
$('#chat-edit-dialog')?.addEventListener('close', () => { chatEditContext = null; });
$('#chat-edit-form').addEventListener('submit', event => { event.preventDefault(); saveChatEdit(true); });
$('#chat-edit-text').addEventListener('keydown', event => {
  if ((event.metaKey || event.ctrlKey) && event.key === 'Enter') { event.preventDefault(); saveChatEdit(true); }
});
$('#chat-rewind').addEventListener('click', () => saveChatEdit(false));
document.addEventListener('click', async event => {
  const sendNow = event.target.closest('[data-send-queued]');
  if (sendNow) { event.preventDefault(); event.stopPropagation(); await sendQueuedMessageNow(sendNow); return; }
  const chat = event.target.closest('[data-edit-chat]'), queued = event.target.closest('[data-edit-queued]'), move = event.target.closest('[data-move-queued]');
  if (chat) openChatEdit(chat.dataset.editChat.startsWith('objective-') ? 'objective' : chat.dataset.editChat.slice('followup-'.length));
  if (queued) openChatEdit(queued.dataset.editQueued, true);
  if (move) {
    const task = selectedData?.task, item = [...(task?.pendingMessages || []), ...(task?.deferredMessages || [])].find(item => item.id === move.dataset.moveQueued);
    if (!item) return;
    move.disabled = true;
    try { await api(`/api/tasks/${encodeURIComponent(task.id)}/message`, { method:'PATCH', body:JSON.stringify({ messageId:item.id, expectedMessage:item.message, direction:Number(move.dataset.direction) }) }); await refresh(); }
    catch (error) { toast(error.message); move.disabled = false; }
  }
});
$('#composer-input').addEventListener('keydown', event => {
  if (event.key === 'ArrowUp' && !event.target.value && !event.altKey && !event.metaKey && !event.ctrlKey && selectedData?.task?.workspaceKind === 'conversation') { event.preventDefault(); openLatestChatEdit(); }
});
function updateRunDetails(task) {
  const panel = $('#generation-run');
  const html = runDetails(task, task ? selectedData.events : []);
  if (panel.innerHTML !== html) panel.innerHTML = html;
}
$('#generation-run').parentElement.addEventListener('toggle', event => {
  if (event.target.open && $('#generation-dialog').open) updateRunDetails(selectedId ? selectedData?.task : null);
});
const PARAMS_TAB_KEY = 'g0dc0d3.paramsModalTab';
let paramsModalTab = (() => {
  try {
    const saved = localStorage.getItem(PARAMS_TAB_KEY);
    return ['sampling', 'system', 'prefill'].includes(saved) ? saved : 'sampling';
  } catch { return 'sampling'; }
})();
let paramsTransparencyCache = null;

function setParamsModalTab(tab) {
  paramsModalTab = ['sampling', 'system', 'prefill'].includes(tab) ? tab : 'sampling';
  try { localStorage.setItem(PARAMS_TAB_KEY, paramsModalTab); } catch {}
  document.querySelectorAll('[data-params-tab]').forEach(btn => {
    const active = btn.dataset.paramsTab === paramsModalTab;
    btn.classList.toggle('is-active', active);
    btn.setAttribute('aria-selected', String(active));
  });
  document.querySelectorAll('[data-params-panel]').forEach(panel => {
    panel.classList.toggle('hidden', panel.dataset.paramsPanel !== paramsModalTab);
  });
  if (paramsModalTab !== 'sampling') void loadParamsTransparency();
}

function renderParamsTransparency() {
  const data = paramsTransparencyCache;
  if (!data) return;
  const prompts = Array.isArray(data.prompts) ? data.prompts : [];
  const select = $('#params-sys-select');
  const input = $('#params-sys-input');
  const desc = $('#params-sys-desc');
  if (select && prompts.length) {
    const prevId = select.value;
    select.replaceChildren(...prompts.map(p => {
      const opt = document.createElement('option');
      opt.value = p.id;
      opt.textContent = p.title + (p.overridden ? ' · Customized' : '');
      return opt;
    }));
    const chosenId = prompts.some(p => p.id === prevId) ? prevId : (prompts.find(p => p.id === 'customAppend')?.id || prompts[0].id);
    select.value = chosenId;
    const chosen = prompts.find(p => p.id === chosenId) || prompts[0];
    if (input) input.value = chosen?.value || '';
    if (desc) desc.textContent = chosen?.description || 'Applies to live system prompts.';
  }
  const inj = data.injections || {};
  if ($('#params-prefill-enabled')) $('#params-prefill-enabled').checked = Boolean(inj.enabled);
  if ($('#params-prefill-sys-prefix')) $('#params-prefill-sys-prefix').value = inj.systemPrefix || '';
  if ($('#params-prefill-sys-suffix')) $('#params-prefill-sys-suffix').value = inj.systemSuffix || '';
  if ($('#params-prefill-reasoning')) $('#params-prefill-reasoning').value = inj.reasoningPrefill || '';
  if ($('#params-prefill-assistant')) $('#params-prefill-assistant').value = inj.assistantPrefill || '';
}

async function loadParamsTransparency(force = false) {
  if (!force && paramsTransparencyCache) { renderParamsTransparency(); return; }
  const statusEl = paramsModalTab === 'prefill' ? $('#params-prefill-status') : $('#params-sys-status');
  if (statusEl) statusEl.textContent = 'Loading…';
  try {
    const qs = selectedId ? `?taskId=${encodeURIComponent(selectedId)}` : '';
    paramsTransparencyCache = await api(`/api/transparency${qs}`);
    renderParamsTransparency();
    if (statusEl) statusEl.textContent = '';
  } catch (err) {
    if (statusEl) statusEl.textContent = err.message || 'Could not load system prompts.';
  }
}

$('#generation-dialog')?.addEventListener('click', event => {
  const tabBtn = event.target.closest('[data-params-tab]');
  if (tabBtn) setParamsModalTab(tabBtn.dataset.paramsTab);
});
$('#params-sys-select')?.addEventListener('change', () => {
  const prompts = paramsTransparencyCache?.prompts || [];
  const chosen = prompts.find(p => p.id === $('#params-sys-select').value);
  if ($('#params-sys-input')) $('#params-sys-input').value = chosen?.value || '';
  if ($('#params-sys-desc')) $('#params-sys-desc').textContent = chosen?.description || '';
  if ($('#params-sys-status')) $('#params-sys-status').textContent = '';
});
$('#params-sys-save')?.addEventListener('click', async () => {
  const id = $('#params-sys-select')?.value;
  if (!id) return;
  const val = $('#params-sys-input')?.value ?? '';
  const btn = $('#params-sys-save');
  const statusEl = $('#params-sys-status');
  btn.disabled = true;
  try {
    const qs = selectedId ? `?taskId=${encodeURIComponent(selectedId)}` : '';
    paramsTransparencyCache = await api(`/api/transparency${qs}`, { method: 'PATCH', body: JSON.stringify({ prompts: { [id]: val } }) });
    renderParamsTransparency();
    if (statusEl) statusEl.textContent = 'Saved — takes effect on the next turn.';
    if (typeof toast === 'function') toast('System prompt saved.');
  } catch (err) {
    if (statusEl) statusEl.textContent = err.message;
  } finally { btn.disabled = false; }
});
$('#params-sys-reset')?.addEventListener('click', async () => {
  const id = $('#params-sys-select')?.value;
  if (!id) return;
  const btn = $('#params-sys-reset');
  const statusEl = $('#params-sys-status');
  btn.disabled = true;
  try {
    const qs = selectedId ? `?taskId=${encodeURIComponent(selectedId)}` : '';
    paramsTransparencyCache = await api(`/api/transparency/reset${qs}`, { method: 'POST', body: JSON.stringify({ promptId: id }) });
    renderParamsTransparency();
    if (statusEl) statusEl.textContent = 'Restored to default.';
    if (typeof toast === 'function') toast('System prompt reset.');
  } catch (err) {
    if (statusEl) statusEl.textContent = err.message;
  } finally { btn.disabled = false; }
});
$('#params-sys-full')?.addEventListener('click', () => {
  $('#generation-dialog')?.close();
  if (typeof openSettings === 'function') openSettings('system', { subtab: 'prompts' });
});
$('#params-prefill-save')?.addEventListener('click', async () => {
  const btn = $('#params-prefill-save');
  const statusEl = $('#params-prefill-status');
  btn.disabled = true;
  try {
    const qs = selectedId ? `?taskId=${encodeURIComponent(selectedId)}` : '';
    const existingInj = paramsTransparencyCache?.injections || {};
    paramsTransparencyCache = await api(`/api/transparency${qs}`, {
      method: 'PATCH',
      body: JSON.stringify({
        injections: {
          ...existingInj,
          enabled: Boolean($('#params-prefill-enabled')?.checked),
          systemPrefix: $('#params-prefill-sys-prefix')?.value || '',
          systemSuffix: $('#params-prefill-sys-suffix')?.value || '',
          reasoningPrefill: $('#params-prefill-reasoning')?.value || '',
          assistantPrefill: $('#params-prefill-assistant')?.value || '',
        },
      }),
    });
    renderParamsTransparency();
    if (statusEl) statusEl.textContent = 'Prefills saved — takes effect on the next turn.';
    if (typeof toast === 'function') toast('Prefills saved.');
  } catch (err) {
    if (statusEl) statusEl.textContent = err.message;
  } finally { btn.disabled = false; }
});
$('#params-prefill-reset')?.addEventListener('click', async () => {
  const btn = $('#params-prefill-reset');
  const statusEl = $('#params-prefill-status');
  btn.disabled = true;
  try {
    const qs = selectedId ? `?taskId=${encodeURIComponent(selectedId)}` : '';
    paramsTransparencyCache = await api(`/api/transparency/reset${qs}`, { method: 'POST', body: JSON.stringify({ injections: true }) });
    renderParamsTransparency();
    if (statusEl) statusEl.textContent = 'Prefills reset.';
    if (typeof toast === 'function') toast('Prefills reset.');
  } catch (err) {
    if (statusEl) statusEl.textContent = err.message;
  } finally { btn.disabled = false; }
});
$('#params-prefill-full')?.addEventListener('click', () => {
  $('#generation-dialog')?.close();
  if (typeof openSettings === 'function') openSettings('system', { subtab: 'lab' });
});

$('#composer-parameters').addEventListener('click', () => {
  const task = selectedId ? selectedData?.task : null;
  if (selectedId && selectedId !== task?.id) return;
  $('#generation-run').parentElement.open = false;
  $('#generation-run').replaceChildren();
  generationContext = task ? { taskId: task.id } : {};
  const current = task ? task.generation || {} : generationDefaults();
  for (const [key] of generationFields) $(`#generation-${key}`).value = current[key] ?? '';
  const runningNow = Boolean(task && (ACTIVE.has(task.status) || task.draining));
  $('#generation-help').textContent = task
    ? (runningNow
        ? 'Inferencing now — saved changes take effect automatically on the next turn or sent message.'
        : 'Applies to the next requests in this chat. Your system prompt and model route remain selected.')
    : 'Default controls for new chats on this device. Supported by OpenAI, Anthropic, OpenRouter, Venice, Gemini, and local API models (CLI subscriptions use the Effort control and subscription settings).';
  $('#generation-error').textContent = '';
  if ($('#params-sys-status')) $('#params-sys-status').textContent = '';
  if ($('#params-prefill-status')) $('#params-prefill-status').textContent = '';
  paramsTransparencyCache = null;
  generationControls.sync();
  setParamsModalTab(paramsModalTab);
  $('#generation-dialog').showModal();
  refreshGenerationLimits(task,true);
});
$('#generation-reset').addEventListener('click', () => { for (const [key] of generationFields) $(`#generation-${key}`).value = ''; generationControls.sync(); });
$('#generation-form').addEventListener('submit', async event => {
  event.preventDefault();
  const parameters = {};
  for (const [key, value] of new FormData(event.target)) if (value !== '') parameters[key] = Number(value);
  const submit = event.target.querySelector('[type=submit]'); submit.disabled = true;
  try {
    const activeTask = selectedData?.task;
    const runningNow = Boolean(activeTask && activeTask.id === generationContext.taskId && (ACTIVE.has(activeTask.status) || activeTask.draining));
    if (generationContext.taskId) await api(`/api/tasks/${encodeURIComponent(generationContext.taskId)}/generation`, { method:'PATCH', body:JSON.stringify(parameters) });
    else localStorage.setItem('g0dc0d3.generation.v1', JSON.stringify(parameters));
    $('#generation-dialog').close(); await refresh(); renderComposer();
    if (generationContext.taskId) toast(runningNow ? 'Params saved — applies to next turn.' : 'Params saved.');
  } catch (error) { $('#generation-error').textContent = error.message; }
  finally { submit.disabled = false; }
});
