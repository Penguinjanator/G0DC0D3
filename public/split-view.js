'use strict';

/* G0DM0D3 Split View — 2–4 parallel live chat lanes ("AI RedZone") with one unified [1][2][3][4] | [All] composer */
(function initG0DSplit() {
  const MAX_LANES = 4;
  const MIN_LANES = 2;
  const ACTIVE_SET = new Set(['running', 'recovering', 'verifying', 'queued']);

  let isOpen = false;
  let activeTarget = 0; // 0..lanes.length-1 or 'all'
  let lanes = [];
  let nextLaneSeq = 1;
  let pollTimer = null;
  let draggingTaskId = null;

  const esc = (s) => String(s ?? '')
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');

  const viewEl = () => document.getElementById('split-view');
  const toggleBtn = () => document.getElementById('split-toggle-btn');

  function getTasks() {
    return Array.isArray(window.state?.tasks) ? window.state.tasks : [];
  }

  function getProviders() {
    if (typeof window.liveProviders === 'function') return window.liveProviders();
    return (window.state?.providers || []).filter(p => p && p.ready);
  }

  function providerLabel(id) {
    if (!id) return 'Auto';
    if (typeof window.providerById === 'function') {
      const p = window.providerById(id);
      if (p?.label) return p.label;
    }
    return String(id).split(':').pop() || 'Auto';
  }

  function makeLane(taskId = null, providerId = null) {
    const provs = getProviders();
    const defaultProv = providerId || provs[lanes.length % Math.max(1, provs.length)]?.id || provs[0]?.id || null;
    return {
      key: `lane-${nextLaneSeq++}`,
      taskId: taskId || null,
      providerId: defaultProv,
      data: null,
      loading: false,
      sending: false,
      streamText: '',
      streamThinking: '',
      es: null,
      esTaskId: null,
      lastHash: '',
    };
  }

  function closeLaneStream(lane) {
    if (lane?.es) {
      try { lane.es.close(); } catch {}
      lane.es = null;
      lane.esTaskId = null;
    }
    lane?.place?.();
    if (lane) lane.place = null;
  }

  function closeAllStreams() {
    for (const lane of lanes) closeLaneStream(lane);
  }

  function attachLaneStream(lane) {
    if (!isOpen || !lane.taskId || !lanes.includes(lane)) {
      closeLaneStream(lane);
      return;
    }
    const status = lane.data?.task?.status;
    if (!ACTIVE_SET.has(status) && !lane.sending) {
      closeLaneStream(lane);
      return;
    }
    if (lane.es && lane.esTaskId === lane.taskId && lane.es.readyState !== EventSource.CLOSED) return;
    closeLaneStream(lane);
    if (lane.placeAsked) return;
    lane.placeAsked = true;
    takeStreamPlace(release => {
      lane.placeAsked = false;
      if (!release) return; // No place: this lane refreshes every few seconds.
      if (lane.es || !isOpen || !lanes.includes(lane) || !lane.taskId) return release();
      lane.place = release;
      openLaneStream(lane);
    });
  }

  function openLaneStream(lane) {
    const tid = lane.taskId;
    const es = new EventSource(`/api/tasks/${encodeURIComponent(tid)}/stream`);
    lane.es = es;
    lane.esTaskId = tid;

    const handlePayload = (d) => {
      if (!isOpen || lane.es !== es || lane.taskId !== tid || !d || typeof d !== 'object') return;
      const type = String(d.type || '');
      if (type === 'token' || type === 'text' || type === 'model.delta' || type === 'delta') {
        const chunk = d.delta || d.text || d.chunk || '';
        if (chunk) { lane.streamText += chunk; updateLaneStreamNode(lane); }
        return;
      }
      if (type === 'thinking' || type === 'reasoning' || type === 'model.reasoning') {
        const chunk = d.delta || d.text || d.chunk || '';
        if (chunk) { lane.streamThinking += chunk; updateLaneStreamNode(lane); }
        return;
      }
      if (type === 'done' || type === 'end' || type === 'error' || (type === 'task.status' && d.status && !ACTIVE_SET.has(d.status))) {
        lane.streamText = '';
        lane.streamThinking = '';
        lane.sending = false;
        closeLaneStream(lane);
        void refreshLane(lane, true);
        return;
      }
      if (type === 'task' || type === 'task.status' || type === 'tool.completed' || type === 'permission.requested') {
        void refreshLane(lane, false);
      }
    };

    es.onmessage = (ev) => {
      try { handlePayload(JSON.parse(ev.data || '{}')); } catch {}
    };
    es.addEventListener('token', (ev) => { try { handlePayload({ type: 'token', ...JSON.parse(ev.data || '{}') }); } catch {} });
    es.addEventListener('text', (ev) => { try { handlePayload({ type: 'text', ...JSON.parse(ev.data || '{}') }); } catch {} });
    es.addEventListener('thinking', (ev) => { try { handlePayload({ type: 'thinking', ...JSON.parse(ev.data || '{}') }); } catch {} });
    es.addEventListener('reasoning', (ev) => { try { handlePayload({ type: 'reasoning', ...JSON.parse(ev.data || '{}') }); } catch {} });
    es.addEventListener('done', () => handlePayload({ type: 'done' }));
    es.addEventListener('task', () => handlePayload({ type: 'task' }));
    es.onerror = () => {
      if (es.readyState === EventSource.CLOSED && lane.es === es) {
        lane.es = null;
        lane.esTaskId = null;
      }
    };
  }

  async function refreshLane(lane, scrollBottom = false) {
    if (!lane.taskId) {
      lane.data = null;
      renderLaneBody(lane, scrollBottom);
      renderComposerBar();
      return;
    }
    const tid = lane.taskId;
    const seq = (lane.refreshSeq = (lane.refreshSeq || 0) + 1);
    try {
      const resp = await fetch(`/api/tasks/${encodeURIComponent(tid)}`, { credentials: 'same-origin' });
      if (!resp.ok || !isOpen || !lanes.includes(lane) || lane.taskId !== tid || seq !== lane.refreshSeq) return;
      const json = await resp.json();
      if (!isOpen || !lanes.includes(lane) || lane.taskId !== tid || seq !== lane.refreshSeq) return;
      if (json.task?.id && json.task.id !== tid) return;
      const prevStatus = lane.data?.task?.status;
      lane.data = json;
      if (json.task?.providerId) lane.providerId = json.task.providerId;
      const nextStatus = json.task?.status;
      if (!ACTIVE_SET.has(nextStatus)) {
        lane.streamText = '';
        lane.streamThinking = '';
        lane.sending = false;
        closeLaneStream(lane);
      } else {
        attachLaneStream(lane);
      }
      renderLaneHeaderMeta(lane);
      renderLaneBody(lane, scrollBottom || prevStatus !== nextStatus);
      renderComposerBar();
    } catch {}
  }

  function extractLaneMessages(data) {
    const task = data?.task;
    if (!task) return [];
    const events = Array.isArray(data.events) ? data.events : [];
    const msgs = [];
    const hasUserEv = events.some(e => e.type === 'user.message');
    if (!hasUserEv && task.objective) {
      msgs.push({ role: 'user', text: task.objective, key: 'obj' });
    }
    for (const ev of events) {
      if (ev.type === 'user.message') {
        const text = String(ev.data?.message || '').trim();
        if (text) msgs.push({ role: 'user', text, key: `u-${ev.seq || ev.id}` });
      } else if (ev.type === 'model.response' && !ev.data?.superseded) {
        const text = String(ev.data?.response?.text || ev.data?.text || '').trim();
        const thinking = String(ev.data?.response?.thinking || '').trim();
        if (!text && !thinking) continue;
        if (ev.data?.response?.type === 'tool' && !text) continue;
        msgs.push({
          role: 'assistant',
          text,
          thinking,
          provider: providerLabel(ev.data?.providerId || task.providerId),
          key: `a-${ev.seq || ev.id}`,
        });
      }
    }
    return msgs;
  }

  function renderMarkdownSafe(text, isAssistant) {
    if (typeof window.formatMessageBody === 'function') {
      return window.formatMessageBody(text, isAssistant);
    }
    return `<p>${esc(text).replace(/\n/g, '<br>')}</p>`;
  }

  function renderLaneBody(lane, scrollBottom = false) {
    const host = document.querySelector(`[data-split-body="${lane.key}"]`);
    if (!host) return;
    if (!lane.taskId || !lane.data?.task) {
      const provs = getProviders();
      const provOpts = provs.map(p => `<option value="${esc(p.id)}"${p.id === lane.providerId ? ' selected' : ''}>${esc(p.label || p.id)}</option>`).join('');
      const emptyHtml = `<div class="split-lane-empty">
        <p class="split-empty-title">New parallel chat</p>
        <p class="split-empty-sub">Send a message below or pick an existing chat above.</p>
        ${provs.length ? `<label class="split-empty-model"><span>Model</span><select class="split-model-select" data-split-model="${esc(lane.key)}" aria-label="Choose model for new lane">${provOpts}</select></label>` : ''}
      </div>`;
      if (lane.lastHash !== emptyHtml) {
        lane.lastHash = emptyHtml;
        host.innerHTML = emptyHtml;
      }
      return;
    }

    const msgs = extractLaneMessages(lane.data);
    const task = lane.data.task;
    const isActive = ACTIVE_SET.has(task.status) || lane.sending;
    const nearBottom = host.scrollHeight - host.scrollTop - host.clientHeight < 90;

    const htmlParts = msgs.map(m => {
      if (m.role === 'user') {
        return `<div class="split-msg split-msg-user"><div class="split-msg-bubble">${esc(m.text)}</div></div>`;
      }
      const thinkPart = m.thinking
        ? `<details class="split-think"><summary>Thought · ${m.thinking.length.toLocaleString()} chars</summary><pre>${esc(m.thinking)}</pre></details>`
        : '';
      return `<div class="split-msg split-msg-assistant">${thinkPart}<div class="split-msg-prose">${renderMarkdownSafe(m.text, true)}</div></div>`;
    });

    if (isActive) {
      htmlParts.push(`<div class="split-live-slot" data-split-live="${esc(lane.key)}"></div>`);
    }

    const combined = htmlParts.join('') || '<div class="split-lane-empty"><p class="split-empty-sub">No messages yet.</p></div>';
    if (lane.lastHash !== combined) {
      lane.lastHash = combined;
      host.innerHTML = combined;
    }
    if (isActive) updateLaneStreamNode(lane);
    if (scrollBottom || nearBottom) host.scrollTop = host.scrollHeight;
  }

  function updateLaneStreamNode(lane) {
    const liveEl = document.querySelector(`[data-split-live="${lane.key}"]`);
    if (!liveEl) return;
    const host = document.querySelector(`[data-split-body="${lane.key}"]`);
    const nearBottom = host ? (host.scrollHeight - host.scrollTop - host.clientHeight < 90) : false;
    if (lane.streamText) {
      const thinkChip = lane.streamThinking
        ? `<details class="split-think"><summary>Thought · ${lane.streamThinking.length.toLocaleString()} chars</summary><pre>${esc(lane.streamThinking)}</pre></details>`
        : '';
      liveEl.innerHTML = `${thinkChip}<div class="split-msg split-msg-assistant"><div class="split-msg-prose">${renderMarkdownSafe(lane.streamText, true)}<span class="stream-cursor" aria-hidden="true"></span></div></div>`;
    } else if (lane.streamThinking) {
      liveEl.innerHTML = `<div class="split-live-pill"><span class="spinner" aria-hidden="true"></span><span>Thinking · ${lane.streamThinking.length.toLocaleString()} chars</span></div>`;
    } else {
      liveEl.innerHTML = '<div class="split-live-pill"><span class="spinner" aria-hidden="true"></span><span>Thinking…</span></div>';
    }
    if (host && nearBottom) host.scrollTop = host.scrollHeight;
  }

  function renderLaneHeaderMeta(lane) {
    const idx = lanes.indexOf(lane);
    if (idx < 0) return;
    const statusDot = document.querySelector(`[data-split-status="${lane.key}"]`);
    const modelTag = document.querySelector(`[data-split-model-tag="${lane.key}"]`);
    const task = lane.data?.task;
    const st = task?.status || '';
    if (statusDot) {
      statusDot.className = `split-lane-status${ACTIVE_SET.has(st) || lane.sending ? ' is-running' : (st === 'waiting_input' ? ' is-waiting' : '')}`;
    }
    if (modelTag) {
      modelTag.textContent = providerLabel(task?.providerId || lane.providerId);
    }
  }

  function renderGrid() {
    const root = viewEl();
    if (!root) return;
    const tasks = getTasks();
    const gridHtml = lanes.map((lane, i) => {
      const n = i + 1;
      const isFocused = activeTarget === 'all' || activeTarget === i;
      const opts = [
        `<option value=""${!lane.taskId ? ' selected' : ''}>+ New chat</option>`,
        ...tasks.slice(0, 60).map(t => `<option value="${esc(t.id)}"${t.id === lane.taskId ? ' selected' : ''}>${esc(t.title || 'Untitled')}</option>`),
      ].join('');
      const st = lane.data?.task?.status || '';
      const statusCls = ACTIVE_SET.has(st) || lane.sending ? ' is-running' : (st === 'waiting_input' ? ' is-waiting' : '');
      return `<article class="split-lane split-accent-${n}${isFocused ? ' is-targeted' : ''}" data-split-lane="${esc(lane.key)}" data-lane-index="${i}">
        <div class="split-drop-hint" aria-hidden="true"><span>Drop into Lane ${n}</span></div>
        <header class="split-lane-head">
          <button type="button" class="split-lane-num" data-split-focus="${i}" title="Target Lane ${n} (⌘${n})" aria-label="Target Lane ${n}"><span class="split-dot" aria-hidden="true"></span><span>${n}</span></button>
          <select class="split-task-select" data-split-select="${esc(lane.key)}" aria-label="Select chat for Lane ${n}">${opts}</select>
          <span class="split-lane-model" data-split-model-tag="${esc(lane.key)}">${esc(providerLabel(lane.data?.task?.providerId || lane.providerId))}</span>
          <span class="split-lane-status${statusCls}" data-split-status="${esc(lane.key)}" aria-hidden="true"></span>
          <div class="split-lane-actions">
            ${lane.taskId ? `<button type="button" class="icon-button split-lane-btn" data-split-popout="${esc(lane.taskId)}" title="Open full screen" aria-label="Open Lane ${n} full screen"><svg width="12" height="12" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M11 4h5v5M16 4l-7 7M9 5H5a1 1 0 0 0-1 1v9a1 1 0 0 0 1 1h9a1 1 0 0 0 1-1v-4"/></svg></button>` : ''}
            ${lanes.length > MIN_LANES ? `<button type="button" class="icon-button split-lane-btn" data-split-remove="${esc(lane.key)}" title="Close Lane ${n}" aria-label="Close Lane ${n}"><svg width="12" height="12" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" aria-hidden="true"><path d="M5.5 5.5l9 9M14.5 5.5l-9 9"/></svg></button>` : ''}
          </div>
        </header>
        <div class="split-lane-body" data-split-body="${esc(lane.key)}" tabindex="0" role="region" aria-label="Lane ${n} conversation"></div>
      </article>`;
    }).join('');

    const gridWrap = root.querySelector('#split-lanes-grid');
    if (gridWrap) {
      gridWrap.dataset.laneCount = String(lanes.length);
      gridWrap.innerHTML = gridHtml;
    }
    for (const lane of lanes) {
      lane.lastHash = '';
      renderLaneBody(lane, true);
    }
    renderComposerBar();
  }

  function renderComposerBar() {
    const root = viewEl();
    if (!root) return;
    const tabsEl = root.querySelector('#split-target-tabs');
    const compEl = root.querySelector('.split-composer-box');
    const inputEl = root.querySelector('#split-composer-input');
    const addBtn = root.querySelector('#split-add-lane');
    if (tabsEl) {
      const laneBtns = lanes.map((lane, i) => {
        const n = i + 1;
        const active = activeTarget === i;
        const title = lane.data?.task?.title || 'New chat';
        const st = lane.data?.task?.status || '';
        const pulse = ACTIVE_SET.has(st) || lane.sending ? ' is-running' : '';
        return `<button type="button" class="split-target-pill split-accent-${n}${active ? ' is-active' : ''}${pulse}" data-split-target="${i}" aria-pressed="${active ? 'true' : 'false'}" title="Talk to Lane ${n}: ${esc(title)} (⌘${n})"><span class="split-dot" aria-hidden="true"></span><span>${n}</span></button>`;
      }).join('');
      const allActive = activeTarget === 'all';
      tabsEl.innerHTML = `${laneBtns}<span class="split-target-sep" aria-hidden="true"></span><button type="button" class="split-target-pill split-target-all${allActive ? ' is-active' : ''}" data-split-target="all" aria-pressed="${allActive ? 'true' : 'false'}" title="Broadcast to all ${lanes.length} lanes simultaneously (⌘0)">All</button>`;
    }
    if (compEl) {
      compEl.dataset.activeAccent = activeTarget === 'all' ? 'all' : String(Number(activeTarget) + 1);
    }
    if (inputEl) {
      if (activeTarget === 'all') {
        inputEl.placeholder = `Broadcast to all ${lanes.length} lanes… (⌘1–⌘${lanes.length} to focus one)`;
      } else {
        const lane = lanes[activeTarget];
        const title = lane?.data?.task?.title;
        inputEl.placeholder = title
          ? `Message Lane ${activeTarget + 1} · ${title.slice(0, 44)}…`
          : `Start a new chat in Lane ${activeTarget + 1}…`;
      }
    }
    if (addBtn) {
      addBtn.classList.toggle('hidden', lanes.length >= MAX_LANES);
    }
    root.querySelectorAll('.split-lane').forEach((el) => {
      const idx = Number(el.dataset.laneIndex);
      el.classList.toggle('is-targeted', activeTarget === 'all' || activeTarget === idx);
    });
  }

  function setTarget(target) {
    if (target === 'all') {
      activeTarget = 'all';
    } else {
      const idx = Math.max(0, Math.min(lanes.length - 1, Number(target) || 0));
      activeTarget = idx;
    }
    renderComposerBar();
  }

  async function sendToLane(lane, text) {
    const reqTaskId = lane.taskId;
    if (!reqTaskId && lane.sending) return;
    lane.sending = true;
    lane.streamText = '';
    lane.streamThinking = '';
    renderLaneHeaderMeta(lane);
    renderLaneBody(lane, true);
    try {
      if (!reqTaskId) {
        const provId = lane.providerId || getProviders()[0]?.id || undefined;
        const body = {
          objective: text,
          workspaceKind: 'conversation',
          start: true,
          ...(provId ? { providerIds: [provId] } : {}),
        };
        const resp = await fetch('/api/tasks', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'x-g0d-request': '1' },
          credentials: 'same-origin',
          body: JSON.stringify(body),
        });
        const json = await resp.json().catch(() => ({}));
        if (!resp.ok) throw new Error(json.error || `HTTP ${resp.status}`);
        if (!lanes.includes(lane) || lane.taskId !== reqTaskId) return;
        const created = json.task || json;
        lane.taskId = created.id;
        lane.data = { task: created, events: [] };
        if (isOpen) {
          renderGrid();
          attachLaneStream(lane);
          void refreshLane(lane, true);
        }
        if (typeof refresh === 'function') void refresh();
      } else {
        const resp = await fetch(`/api/tasks/${encodeURIComponent(reqTaskId)}/message`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'x-g0d-request': '1' },
          credentials: 'same-origin',
          body: JSON.stringify({ message: text, mode: 'steer' }),
        });
        const json = await resp.json().catch(() => ({}));
        if (!resp.ok) throw new Error(json.error || `HTTP ${resp.status}`);
        if (!isOpen || !lanes.includes(lane) || lane.taskId !== reqTaskId) return;
        attachLaneStream(lane);
        void refreshLane(lane, true);
      }
    } catch (err) {
      if (lanes.includes(lane) && lane.taskId === reqTaskId) {
        lane.sending = false;
        if (isOpen) renderLaneHeaderMeta(lane);
      }
      if (typeof window.toast === 'function') window.toast(`Lane error: ${err.message || 'Failed to send'}`);
    }
  }

  async function handleSubmit() {
    const root = viewEl();
    const input = root?.querySelector('#split-composer-input');
    const text = String(input?.value || '').trim();
    if (!text) return;
    input.value = '';
    input.style.height = '';
    const targets = activeTarget === 'all' ? lanes : [lanes[activeTarget]].filter(Boolean);
    await Promise.all(targets.map(l => sendToLane(l, text)));
    input?.focus();
  }

  function ensureShell() {
    const root = viewEl();
    if (!root || root.dataset.splitInit) return root;
    root.dataset.splitInit = '1';
    root.innerHTML = `
      <div class="split-lanes-grid" id="split-lanes-grid" data-lane-count="2"></div>
      <div class="split-composer-wrap">
        <form class="split-composer-box" id="split-composer-form" data-active-accent="1">
          <div class="split-composer-top">
            <div class="split-target-tabs" id="split-target-tabs" role="group" aria-label="Target chat lane"></div>
            <div class="split-composer-utils">
              <button type="button" class="button button-quiet split-util-btn" id="split-add-lane" title="Add parallel lane (up to 4)">+ Lane</button>
              <button type="button" class="button button-quiet split-util-btn" id="split-exit-btn" title="Exit Split View (Esc)">Exit Split</button>
            </div>
          </div>
          <div class="split-composer-entry">
            <textarea id="split-composer-input" rows="2" maxlength="250000" placeholder="Message Lane 1…" aria-label="Message targeted split lane"></textarea>
            <button type="submit" class="composer-send split-send-btn" id="split-send-btn" aria-label="Send message" title="Send message"><svg viewBox="0 0 20 20" aria-hidden="true"><path d="M10 15V4M5 9l5-5 5 5"/></svg></button>
          </div>
        </form>
      </div>
    `;

    root.addEventListener('click', (e) => {
      const targetBtn = e.target.closest('[data-split-target]');
      if (targetBtn) {
        const val = targetBtn.dataset.splitTarget;
        setTarget(val === 'all' ? 'all' : Number(val));
        root.querySelector('#split-composer-input')?.focus();
        return;
      }
      const focusBtn = e.target.closest('[data-split-focus]');
      if (focusBtn) {
        setTarget(Number(focusBtn.dataset.splitFocus));
        root.querySelector('#split-composer-input')?.focus();
        return;
      }
      const removeBtn = e.target.closest('[data-split-remove]');
      if (removeBtn) {
        const key = removeBtn.dataset.splitRemove;
        const idx = lanes.findIndex(l => l.key === key);
        if (idx >= 0 && lanes.length > MIN_LANES) {
          closeLaneStream(lanes[idx]);
          lanes.splice(idx, 1);
          if (activeTarget !== 'all' && activeTarget >= lanes.length) activeTarget = lanes.length - 1;
          renderGrid();
        }
        return;
      }
      const popBtn = e.target.closest('[data-split-popout]');
      if (popBtn) {
        const tid = popBtn.dataset.splitPopout;
        close();
        if (tid && typeof window.openTaskFromLoops === 'function') window.openTaskFromLoops(tid);
        return;
      }
      if (e.target.closest('#split-add-lane')) {
        if (lanes.length < MAX_LANES) {
          const usedIds = new Set(lanes.map(l => l.taskId).filter(Boolean));
          const nextTask = getTasks().find(t => !usedIds.has(t.id));
          const nl = makeLane(nextTask?.id || null);
          lanes.push(nl);
          activeTarget = lanes.length - 1;
          renderGrid();
          if (nl.taskId) void refreshLane(nl, true);
        }
        return;
      }
      if (e.target.closest('#split-exit-btn')) {
        close();
        return;
      }
      const laneEl = e.target.closest('.split-lane');
      if (laneEl && !e.target.closest('select, button, a, summary')) {
        const idx = Number(laneEl.dataset.laneIndex);
        if (Number.isInteger(idx) && activeTarget !== 'all') setTarget(idx);
      }
    });

    root.addEventListener('change', (e) => {
      const sel = e.target.closest('[data-split-select]');
      if (sel) {
        const lane = lanes.find(l => l.key === sel.dataset.splitSelect);
        if (lane) {
          closeLaneStream(lane);
          lane.taskId = sel.value || null;
          lane.data = null;
          lane.sending = false;
          lane.streamText = '';
          lane.streamThinking = '';
          lane.lastHash = '';
          renderGrid();
          void refreshLane(lane, true);
        }
        return;
      }
      const mSel = e.target.closest('[data-split-model]');
      if (mSel) {
        const lane = lanes.find(l => l.key === mSel.dataset.splitModel);
        if (lane) {
          lane.providerId = mSel.value || null;
          renderLaneHeaderMeta(lane);
        }
      }
    });

    const form = root.querySelector('#split-composer-form');
    form?.addEventListener('submit', (e) => {
      e.preventDefault();
      void handleSubmit();
    });

    const ta = root.querySelector('#split-composer-input');
    ta?.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
        e.preventDefault();
        void handleSubmit();
      }
    });

    // Drag-and-drop chats from the left sidebar directly onto any Split lane
    root.addEventListener('dragover', (e) => {
      const laneEl = e.target.closest('.split-lane');
      if (!laneEl) return;
      const tid = draggingTaskId || e.dataTransfer?.getData('text/x-g0d-task-id') || e.dataTransfer?.getData('text/plain');
      if (!tid) return;
      e.preventDefault();
      if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy';
      root.querySelectorAll('.split-lane.is-drop-hover').forEach(el => {
        if (el !== laneEl) el.classList.remove('is-drop-hover');
      });
      laneEl.classList.add('is-drop-hover');
    });

    root.addEventListener('dragleave', (e) => {
      const laneEl = e.target.closest('.split-lane');
      if (!laneEl) return;
      if (e.relatedTarget && laneEl.contains(e.relatedTarget)) return;
      laneEl.classList.remove('is-drop-hover');
    });

    root.addEventListener('drop', (e) => {
      const laneEl = e.target.closest('.split-lane');
      root.querySelectorAll('.split-lane.is-drop-hover').forEach(el => el.classList.remove('is-drop-hover'));
      root.querySelector('#split-lanes-grid')?.classList.remove('is-drop-ready');
      if (!laneEl) return;
      const tid = draggingTaskId || e.dataTransfer?.getData('text/x-g0d-task-id') || e.dataTransfer?.getData('text/plain');
      if (!tid) return;
      e.preventDefault();
      const idx = Number(laneEl.dataset.laneIndex);
      const lane = lanes[idx];
      if (!lane) return;
      closeLaneStream(lane);
      lane.taskId = tid;
      lane.data = null;
      lane.sending = false;
      lane.streamText = '';
      lane.streamThinking = '';
      lane.lastHash = '';
      activeTarget = idx;
      renderGrid();
      void refreshLane(lane, true);
      draggingTaskId = null;
    });

    return root;
  }

  function open() {
    ensureShell();
    isOpen = true;
    document.body.classList.add('is-split-view');
    const root = viewEl();
    root?.classList.remove('hidden');
    const btn = toggleBtn();
    if (btn) {
      btn.setAttribute('aria-pressed', 'true');
      btn.classList.add('is-open');
    }
    if (lanes.length < MIN_LANES) {
      const tasks = getTasks();
      const curId = document.getElementById('selected-id')?.dataset?.fullId || null;
      const firstId = curId || tasks[0]?.id || null;
      const secondTask = tasks.find(t => t.id !== firstId);
      lanes = [
        makeLane(firstId),
        makeLane(secondTask?.id || null),
      ];
      activeTarget = 0;
    }
    renderGrid();
    for (const lane of lanes) {
      if (lane.taskId) void refreshLane(lane, true);
    }
    if (!pollTimer) {
      pollTimer = setInterval(() => {
        if (!isOpen || document.hidden) return;
        for (const lane of lanes) {
          if (lane.taskId && (ACTIVE_SET.has(lane.data?.task?.status) || lane.sending)) {
            void refreshLane(lane, false);
          }
        }
      }, 3500);
    }
    root?.querySelector('#split-composer-input')?.focus();
  }

  function close() {
    if (!isOpen) return;
    isOpen = false;
    document.body.classList.remove('is-split-view');
    viewEl()?.classList.add('hidden');
    const btn = toggleBtn();
    if (btn) {
      btn.setAttribute('aria-pressed', 'false');
      btn.classList.remove('is-open');
    }
    closeAllStreams();
    if (pollTimer) {
      clearInterval(pollTimer);
      pollTimer = null;
    }
  }

  function toggle() {
    if (isOpen) close();
    else open();
  }

  document.addEventListener('DOMContentLoaded', () => {
    toggleBtn()?.addEventListener('click', () => toggle());
    document.getElementById('new-thread')?.addEventListener('click', () => { if (isOpen) close(); });
    document.getElementById('loops-sidebar-btn')?.addEventListener('click', () => { if (isOpen) close(); });
    document.getElementById('task-list')?.addEventListener('click', (e) => {
      if (isOpen && e.target.closest('[data-select-task]')) close();
    });
    const taskList = document.getElementById('task-list');
    taskList?.addEventListener('dragstart', (e) => {
      const item = e.target.closest('[data-select-task]');
      if (!item) return;
      const tid = item.dataset.selectTask;
      if (!tid) return;
      draggingTaskId = tid;
      item.closest('.task-item-row')?.classList.add('is-dragging-chat');
      if (e.dataTransfer) {
        e.dataTransfer.effectAllowed = 'copy';
        e.dataTransfer.setData('text/x-g0d-task-id', tid);
        e.dataTransfer.setData('text/plain', tid);
      }
      if (isOpen) {
        viewEl()?.querySelector('#split-lanes-grid')?.classList.add('is-drop-ready');
      }
    });
    taskList?.addEventListener('dragend', () => {
      draggingTaskId = null;
      document.querySelectorAll('.task-item-row.is-dragging-chat').forEach(el => el.classList.remove('is-dragging-chat'));
      viewEl()?.querySelector('#split-lanes-grid')?.classList.remove('is-drop-ready');
      viewEl()?.querySelectorAll('.split-lane.is-drop-hover').forEach(el => el.classList.remove('is-drop-hover'));
    });
  });

  document.addEventListener('keydown', (e) => {
    if (e.isComposing) return;
    if ((e.metaKey || e.ctrlKey) && e.shiftKey && e.key.toLowerCase() === 's') {
      if (!e.repeat && !document.querySelector('dialog[open]')) {
        e.preventDefault();
        toggle();
      }
      return;
    }
    if (!isOpen) return;
    if ((e.metaKey || e.ctrlKey) && !e.shiftKey && !e.altKey) {
      if (e.key === '0') {
        e.preventDefault();
        setTarget('all');
        viewEl()?.querySelector('#split-composer-input')?.focus();
        return;
      }
      const num = Number(e.key);
      if (num >= 1 && num <= lanes.length) {
        e.preventDefault();
        setTarget(num - 1);
        viewEl()?.querySelector('#split-composer-input')?.focus();
        return;
      }
    }
    if (e.key === 'Escape' && !e.defaultPrevented && !document.querySelector('dialog[open]')) {
      const ta = viewEl()?.querySelector('#split-composer-input');
      if (document.activeElement !== ta || !ta.value.trim()) {
        e.preventDefault();
        close();
      }
    }
  });

  window.G0DSplit = {
    open,
    close,
    toggle,
    isOpen: () => isOpen,
    setTarget,
    laneCount: () => lanes.length,
  };
  window.G0DSplitView = window.G0DSplit;
})();
