/* G0DC0D3 Timeline, Unified Calm Spine, Diff & Inspector Controller (split from app.js) */
'use strict';

function liveClockLabel(started, retryAt) {
  if (retryAt > Date.now()) return `Retry in ${Math.ceil((retryAt - Date.now()) / 1000)}s`;
  const sec = Math.max(0, Math.floor((Date.now() - started) / 1000));
  return sec >= 60 ? `${Math.floor(sec / 60)}m ${sec % 60}s` : `${sec}s`;
}

function workerErrorText(error) {
  if (typeof error === 'string') return error;
  return [error?.message, error?.code].find(value => typeof value === 'string' && value.trim()) || '';
}

const eventJsonByDisclosure = new WeakMap();
const eventJsonByPanel = new WeakMap();

function populateEventJson(disclosure) {
  const payload = eventJsonByDisclosure.get(disclosure);
  if (!disclosure?.open || !payload) return;
  if (payload.text === undefined) {
    payload.text = pretty(payload.data);
    delete payload.data;
    delete payload.searchText;
  }
  const pre = $('pre', disclosure);
  if (pre && pre.textContent !== payload.text) pre.textContent = payload.text;
  eventJsonByDisclosure.delete(disclosure);
}

function bindEventJson(panel, scope, payloads) {
  const previous = eventJsonByPanel.get(panel);
  const entries = new Map();
  for (const disclosure of $$('details[data-event-json]', panel)) {
    const { key, data } = payloads[disclosure.dataset.eventJson];
    const cached = previous?.scope === scope ? previous.entries.get(key) : undefined;
    const payload = cached ?? (typeof data === 'string'
      ? { text: data.replace(/\r\n?/g, '\n').replace(/^\n|\0/g, '') }
      : { data });
    entries.set(key, payload);
    eventJsonByDisclosure.set(disclosure, payload);
    if (disclosure.open) {
      populateEventJson(disclosure);
    } else {
      const pre = $('pre', disclosure);
      if (pre && pre.textContent) pre.textContent = '';
    }
  }
  eventJsonByPanel.set(panel, { scope, entries });
}

document.addEventListener('toggle', event => populateEventJson(event.target), true);

function renderActivity(events, total = events.length) {
  const panel = $('#panel-activity');
  if (!panel) return;
  if (!events.length) {
    panel.innerHTML = '<div class="panel-empty"><span class="panel-empty-icon" aria-hidden="true">↗</span><div><h3>The next move is yours.</h3><p>Run the task to see model requests, tool operations,<br>recoveries, and verification appear here.</p></div></div>';
    eventJsonByPanel.delete(panel);
    return;
  }
  const openEvents = new Set($$('.activity-details[open]', panel).map((item) => item.dataset.event));
  const eventPayloads = [];
  const evLimit = selectedData?.displayLimits?.events || 200;
  const notice = events.length >= evLimit && total > events.length ? `<div class="history-notice">Showing the latest ${events.length} of ${total} events. <a href="/api/tasks/${encodeURIComponent(selectedId)}/export" download>Export the full ledger ↗</a></div>` : '';
  panel.innerHTML = notice + events.map((event) => {
    const [title, icon, iconClass, rawSummary] = eventDescription(event);
    const summary = typeof rawSummary === 'string' ? rawSummary : pretty(rawSummary);
    const data = event.data ?? {};
    const key = String(event.id ?? event.seq);
    const payloadIdx = eventPayloads.push({ key: `${key}/${event.time}/${event.type}`, data }) - 1;
    return `<article class="activity-entry"><span class="activity-icon ${iconClass}" aria-hidden="true">${icon}</span><div class="activity-entry-header"><h3 class="activity-title">${escapeHTML(title)}</h3><time class="activity-time" title="${escapeHTML(event.time)}">${escapeHTML(timeLabel(event.time))}</time></div>${summary ? `<p class="activity-subtitle">${escapeHTML(summary.slice(0, 1400))}${summary.length > 1400 ? '…' : ''}</p>` : ''}<details class="activity-details" data-event="${escapeHTML(key)}" data-event-json="${payloadIdx}" ${openEvents.has(key) ? 'open' : ''}><summary>EVENT ${escapeHTML(event.seq ?? '—')} · ${escapeHTML(event.type)}</summary><pre class="activity-code" tabindex="0" role="region" aria-label="Event details"></pre></details></article>`;
  }).join('');
  bindEventJson(panel, selectedId, eventPayloads);
}

window.__lazyFileBodies ||= new Map();
window.__copyTextStore ||= new Map();
function splitAttachedFileBlocks(rawText) {
  const src = String(rawText || '');
  if (!src.includes('<attached_file ')) return { prose: src, files: [] };
  const files = [];
  const prose = src.replace(/<attached_file\s+name="([^"]*)"(?:\s+info="([^"]*)")?>\n?([\s\S]*?)\n?<\/attached_file>/g, (_, name, info, content) => {
    files.push({
      name: name || 'file.txt',
      info: info || `${Math.max(0.1, content.length / 1024).toFixed(1)} KB`,
      content: content.replace(/<\\\/attached_file>/gi, '</attached_file>'),
    });
    return '';
  }).trim();
  return { prose, files };
}

function interruptedStepTarget(op) {
  if (op.name === 'memory.save') return op.args?.title || '';
  if (op.name === 'memory.delete') return op.args?.id || '';
  return op.args?.command || op.args?.path || '';
}

function conversationMessage({ role, text, time, provider, providerObj, key, raw, outcome, thinking, attachments, autoExpandThinking = true }, openDetails) {
  const title = role === 'user' ? 'You' : '<span class="wordmark" role="img" aria-label="GodMode">GODMODƎ</span>';
  const parsedUser = role === 'user' ? splitAttachedFileBlocks(text) : { prose: String(text || ''), files: [] };
  const displayProse = role === 'user'
    ? parsedUser.prose.replace(/^(\[Autopilot[^\]]*\])\nAutomated suggestion only\.[^\n]*\n/i, '$1\n')
    : parsedUser.prose;
  const attachedFiles = parsedUser.files;
  const long = role === 'user' && displayProse.length > 1800;
  const expandedKey = `message-${key}`;
  const thinkingKey = `thinking-${key}`;
  const thinkingOpen = openDetails.has(thinkingKey) || (autoExpandThinking && qolPrefs.expandThinking && !userClosedDetails.has(thinkingKey));
  const thinkingHtml = role === 'assistant' && typeof thinking === 'string' && thinking.trim()
    ? `<details class="thinking-block" data-disclosure="${escapeHTML(thinkingKey)}" ${thinkingOpen ? 'open' : ''}><summary class="thinking-summary"><span class="thinking-icon" aria-hidden="true">◇</span><span>Reasoning</span><span class="thinking-meta">${escapeHTML(thinking.trim().length.toLocaleString())} chars</span><button type="button" class="thinking-expand-btn" data-expand-thinking aria-pressed="false" title="Expand thinking box height" aria-label="Expand thinking box height">⤢</button></summary><pre class="thinking-body" tabindex="0" role="region" aria-label="Model reasoning">${escapeHTML(thinking.trim())}</pre></details>`
    : '';
  const attList = role === 'user' && Array.isArray(attachments) ? attachments.filter(a => typeof a?.dataUrl === 'string' && /^data:image\/(?:png|jpe?g|webp|gif);base64,/i.test(a.dataUrl)) : [];
  const clipsHtml = role === 'user' && Array.isArray(attachments) ? attachments.filter(a => /^(video|audio)\//.test(a?.mediaType))
    .map(a => `<span class="attachment-chip"><span class="attachment-file-size">${a.mediaType.startsWith('audio/') ? 'Audio' : 'Video'}</span><span class="attachment-name">${escapeHTML(a.name)}</span></span>`).join('') : '';
  const attachmentsHtml = attList.length
    ? `<div class="message-attachments">${attList.map(att => `<button type="button" class="message-attachment-btn" data-zoom-image="${escapeHTML(att.dataUrl)}" data-zoom-name="${escapeHTML(att.name || 'image')}" title="View ${escapeHTML(att.name || 'image')}"><img src="${escapeHTML(att.dataUrl)}" alt="${escapeHTML(att.name || 'Attached image')}"><span>${escapeHTML(att.name || 'image')}</span></button>`).join('')}</div>`
    : '';
  const attachedFilesHtml = attachedFiles.length
    ? `<div class="message-file-attachments">${attachedFiles.map((f, idx) => {
        const fKey = `msg-file-${key}-${idx}`;
        window.__lazyFileBodies.set(fKey, f.content);
        if (window.__lazyFileBodies.size > 200) window.__lazyFileBodies.delete(window.__lazyFileBodies.keys().next().value);
        const isOpen = openDetails.has(fKey);
        return `<details class="message-long message-file-attachment" data-disclosure="${escapeHTML(fKey)}" data-lazy-file-disclosure="${escapeHTML(fKey)}" ${isOpen ? 'open' : ''}><summary><span class="message-preview">▤ ${escapeHTML(f.name)}</span><span class="message-expand-label">${escapeHTML(f.info)}</span></summary><pre class="message-full message-file-body" tabindex="0" role="region" aria-label="${escapeHTML(f.name)}">${isOpen ? escapeHTML(f.content) : ''}</pre></details>`;
      }).join('')}</div>`
    : '';
  if (long) {
    window.__lazyFileBodies.set(expandedKey, displayProse);
    if (window.__lazyFileBodies.size > 200) window.__lazyFileBodies.delete(window.__lazyFileBodies.keys().next().value);
  }
  const longOpen = long && openDetails.has(expandedKey);
  const body = long
    ? `<details class="message-long" data-disclosure="${escapeHTML(expandedKey)}" data-lazy-file-disclosure="${escapeHTML(expandedKey)}" ${longOpen ? 'open' : ''}><summary><span class="message-preview">${escapeHTML(displayProse.slice(0, 600))}…</span><span class="message-expand-label">Read full request · ${displayProse.length.toLocaleString()} characters</span></summary><div class="message-full" tabindex="0" role="region" aria-label="Full request">${longOpen ? formatMessageBody(displayProse) : ''}</div></details>`
    : (displayProse ? formatMessageBody(displayProse, role === 'assistant') : '');
  const score = raw?.scorecard;
  const scoreKey = 'score-'+key;
  const scoreTitle = score?.status === 'godmode_recovered' ? 'Smart Router · G0DM0D3 recovered' : score?.status === 'single_completion' ? 'Smart Router result' : 'Smart Router scorecard';
  const scoreOutcomes = Array.isArray(score?.outcomes) && !score.grades?.length
    ? score.outcomes.map(o => `<div><strong>${escapeHTML(providerById(o.providerId)?.label || o.providerId)}</strong> <small>${escapeHTML(o.status || 'unknown')} · ${escapeHTML(duration(o.durationMs))}</small></div>`).join('')
    : '';
  const crownedByRace = selectedData?.task?.crownedRaces || {};
  const crownedForThisRace = score?.raceId ? (crownedByRace[score.raceId]?.winnerId || score.crownedWinnerId || null) : (score?.crownedWinnerId || null);
  const scorecard = score ? `<details class="race-scorecard" data-disclosure="${escapeHTML(scoreKey)}" ${openDetails.has(scoreKey)?'open':''}><summary>${scoreTitle}</summary>${score.note ? `<p>${escapeHTML(score.note)}</p>` : `<p>Tastemaker Judge · ${escapeHTML(providerById(score.judgeId)?.label || score.judgeId)}</p>`}${(score.grades || []).map(g=>{ const isCrowned = crownedForThisRace === g.providerId; return `<div class="scorecard-contender-row"><div class="scorecard-contender-top"><strong>${modelBrandSvg(g.providerId, 12)}<span>${escapeHTML(providerById(g.providerId)?.label || g.providerId)} · ${escapeHTML(g.total)}/15${g.providerId===score.winnerId?' · ♛ winner':''}</span></strong><button type="button" class="button button-quiet race-crown-inline" data-inline-crown="${escapeHTML(g.providerId)}" data-inline-race-id="${escapeHTML(score.raceId || '')}"${isCrowned ? ' disabled' : ''} title="Crown this answer as your pick (+local Elo)">${isCrowned ? '♛ Crowned' : '♛ Crown'}</button></div><small>Fidelity ${escapeHTML(g.fidelity)} · Completeness ${escapeHTML(g.completeness)} · Clarity ${escapeHTML(g.clarity)}</small><p>${escapeHTML(g.reason)}</p></div>`; }).join('')}${scoreOutcomes}</details>` : '';
  let copyAttr = '';
  if (text) {
    if (String(text).length <= 4000) {
      copyAttr = `data-copy-text="${escapeHTML(text)}"`;
    } else {
      window.__copyTextStore.set(key, String(text));
      if (window.__copyTextStore.size > 200) window.__copyTextStore.delete(window.__copyTextStore.keys().next().value);
      copyAttr = `data-copy-key="${escapeHTML(key)}"`;
    }
  }
  const copyBtn = text ? `<button type="button" class="copy-response" ${copyAttr} title="${role === 'user' ? 'Copy message' : 'Copy response'}" aria-label="${role === 'user' ? 'Copy message' : 'Copy response'}"><svg viewBox="0 0 20 20" aria-hidden="true"><rect x="6" y="6" width="10" height="11" rx="2"/><path d="M12 6V4a2 2 0 0 0-2-2H4a2 2 0 0 0-2 2v6a2 2 0 0 0 2 2h2"/></svg></button>` : '';
  const saveSkillBtn = role === 'assistant' && text && selectedData?.task
    ? `<button type="button" class="copy-response save-turn-skill-btn" data-save-turn-skill title="Save this response as a reusable /skill" aria-label="Save response as reusable /skill"><svg viewBox="0 0 20 20" aria-hidden="true"><path d="M5.5 3.5h9a1.5 1.5 0 0 1 1.5 1.5v11.5l-6-3.4-6 3.4V5a1.5 1.5 0 0 1 1.5-1.5Z"/><path d="M10 6.5v4M8 8.5h4"/></svg></button>`
    : '';
  const turnSeq = Number.isInteger(raw?.__turnSeq) ? raw.__turnSeq : null;
  const forkHereBtn = role === 'assistant' && turnSeq && selectedData?.task && !ACTIVE.has(selectedData.task.status)
    ? `<button type="button" class="copy-response fork-here-btn" data-fork-from-seq="${turnSeq}" title="Fork conversation from this turn" aria-label="Fork conversation from this turn"><svg viewBox="0 0 20 20" aria-hidden="true"><circle cx="6" cy="5" r="2"/><circle cx="14" cy="5" r="2"/><circle cx="10" cy="15" r="2"/><path d="M6 7v2a3 3 0 0 0 3 3h2a3 3 0 0 0 3-3V7M10 12v1"/></svg></button>`
    : '';
  const regenBtn = role === 'assistant' && Boolean(raw?.__isLatestRegeneratable)
    ? `<button type="button" class="copy-response regenerate-response" data-regenerate-last title="Regenerate response" aria-label="Regenerate response"><svg viewBox="0 0 20 20" aria-hidden="true"><path d="M15.5 10a5.5 5.5 0 1 1-1.6-3.9M15.5 4.5v3h-3"/></svg></button>`
    : '';
  const isConclave = role === 'assistant' && Boolean(score);
  const avatarHtml = role === 'system'
    ? '<div class="message-avatar" aria-hidden="true"><svg viewBox="0 0 20 20" width="14" height="14" aria-hidden="true"><circle cx="10" cy="10" r="7"/><path d="M10 6.5v4.5M10 13.5v.5"/></svg></div>'
    : '';
  const brandTarget = providerObj || provider;
  const authorHtml = isConclave
    ? `<span class="conclave-msg-badge" title="Multi-model Conclave result">◈ Conclave</span>${provider ? `<strong class="message-author">${modelBrandSvg(brandTarget, 12)}<span>${escapeHTML(provider)}</span></strong>` : ''}`
    : role === 'system'
      ? `<strong class="message-author">${title}</strong>`
      : '';
  const providerHtml = !isConclave && role === 'assistant' && provider
    ? `<span class="message-provider">${modelBrandSvg(brandTarget, 12)}<span>${escapeHTML(provider)}</span></span>`
    : '';
  const editChatBtn = role === 'user' && selectedData?.task?.workspaceKind === 'conversation' && /^(objective|followup)-/.test(key)
    ? `<button type="button" class="button button-quiet edit-chat" data-edit-chat="${escapeHTML(key)}" aria-label="Edit or rewind this message">Edit / rewind</button>`
    : '';
  const rawKey = `raw-${key}`;
  const isRawOpen = Boolean(raw && openDetails.has(rawKey));
  const rawDetailsBtn = raw
    ? `<button type="button" class="copy-response raw-details-btn" data-toggle-raw="${escapeHTML(rawKey)}" aria-expanded="${isRawOpen ? 'true' : 'false'}" title="Response details" aria-label="Toggle response details"><svg viewBox="0 0 20 20" aria-hidden="true"><path d="M7 4.5C5.5 4.5 5 5.3 5 6.5v2c0 .9-.5 1.5-1.3 1.5.8 0 1.3.6 1.3 1.5v2c0 1.2.5 2 2 2M13 4.5c1.5 0 2 .8 2 2v2c0 .9.5 1.5 1.3 1.5-.8 0-1.3.6-1.3 1.5v2c0 1.2-.5 2-2 2"/></svg></button>`
    : '';
  const actionsHtml = (regenBtn || forkHereBtn || saveSkillBtn || copyBtn || rawDetailsBtn || editChatBtn)
    ? `<span class="message-actions">${regenBtn}${forkHereBtn}${saveSkillBtn}${copyBtn}${rawDetailsBtn}${editChatBtn}</span>`
    : '';
  return `<article class="message message-${role}${isConclave ? ' is-conclave-message' : ''}" data-message="${escapeHTML(key)}">${avatarHtml}<div class="message-main"><header class="message-header">${authorHtml}${providerHtml}<time class="message-time" title="${escapeHTML(time)}">${escapeHTML(shortDate(time))}</time>${actionsHtml}</header>${['declined','partial'].includes(outcome?.kind) ? `<p class="reply-outcome" title="${outcome.source === 'text_heuristic' ? 'Detected from reply wording; no retry decision is made by this label.' : 'Reported by provider'}">${escapeHTML(outcome.label)}</p>` : ''}${thinkingHtml}${attachmentsHtml}${clipsHtml}${attachedFilesHtml}${body ? `<div class="message-body">${body}</div>` : ''}${scorecard}${raw ? `<div class="message-raw${isRawOpen ? '' : ' hidden'}" data-raw-panel="${escapeHTML(rawKey)}"><pre tabindex="0" role="region" aria-label="Model response details">${escapeHTML(pretty(raw))}</pre></div>` : ''}</div></article>`;
}

function shortUrlLabel(rawUrl) {
  const s = String(rawUrl || '').trim();
  if (!s) return '';
  try {
    const u = new URL(s);
    const host = u.hostname.replace(/^www\./, '');
    const path = u.pathname && u.pathname !== '/' ? u.pathname : '';
    const full = `${host}${path}`;
    return full.length > 52 ? `${full.slice(0, 49)}…` : full;
  } catch {
    return s.length > 52 ? `${s.slice(0, 49)}…` : s;
  }
}

function formatCompactBytes(bytes) {
  const n = Number(bytes);
  if (!Number.isFinite(n) || n <= 0) return '';
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(n >= 10240 ? 0 : 1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(1)} MB`;
}

const _opArgsMapCache = new WeakMap();
function lookupOperationArgs(data) {
  if (data?.args && typeof data.args === 'object' && Object.keys(data.args).length > 0) return data.args;
  const opId = data?.operationId;
  const ops = typeof selectedData !== 'undefined' && Array.isArray(selectedData?.operations) ? selectedData.operations : null;
  if (!opId || !ops) return data?.args && typeof data.args === 'object' ? data.args : {};
  let map = _opArgsMapCache.get(ops);
  if (!map) {
    map = new Map();
    for (const op of ops) {
      if (op?.id && op.args && typeof op.args === 'object') map.set(op.id, op.args);
    }
    _opArgsMapCache.set(ops, map);
  }
  return map.get(opId) || {};
}

function humanizeToolStep(event) {
  const data = event?.data || {};
  const isErr = event?.type === 'tool.failed' || event?.type === 'model.error' || data?.ok === false || data?.status === 'failed' || data?.result?.ok === false;
  const isRun = event?.type?.endsWith('.started');
  const name = String(data.name || '');
  const args = typeof lookupOperationArgs === 'function'
    ? lookupOperationArgs(data)
    : (data.args && typeof data.args === 'object' ? data.args : {});
  const res = data.result && typeof data.result === 'object' ? data.result : {};
  const durMs = Number(data.durationMs || res.durationMs || 0);
  const durBadge = durMs >= 1000 ? `${(durMs / 1000).toFixed(1)}s` : '';

  if (res.skipped) {
    const repeated = res.code === 'REPEAT_DETECTED' || res.code === 'DEDUPED_IN_BATCH';
    const badge = repeated ? 'Duplicate' : res.code === 'PATCH_UNCHANGED' ? 'No change' : res.error?.code === 'CIRCUIT_BREAKER_TRIGGERED' ? 'Loop stopped' : '';
    return { verb: 'Skipped', target: name, badge, badgeKind: 'muted', isSkipped: true, isErr };
  }
  if (event?.type === 'evaluation.started') {
    return { verb: 'Verifying', target: 'workspace checks & tests', badge: '', badgeKind: 'accent', isErr: false };
  }
  if (event?.type === 'evaluation.completed') {
    if (data.status === 'unknown') return { verb: 'Review needed', target: data.summary || 'Checks incomplete', badge: '', badgeKind: 'muted', isErr: false };
    const ok = data.status === 'pass';
    return {
      verb: ok ? 'Verified' : 'Check failed',
      target: data.summary || (ok ? 'All checks passed' : 'Verification failed'),
      badge: ok ? 'pass' : 'fail',
      badgeKind: ok ? 'ok' : 'err',
      isErr: !ok,
    };
  }
  if (event?.type === 'model.switched') {
    const fromLabel = providerById(data.from)?.label || data.from || '';
    const toLabel = providerById(data.to)?.label || data.to || 'backup model';
    const isReturn = data.reason === 'RETURN_TO_PRIMARY';
    const reasonText = isReturn ? 'returned to primary' : String(data.reason || 'failover').replace(/_/g, ' ').toLowerCase();
    const deadlinePart = Number.isFinite(data.effectiveTimeoutMs) ? `deadline ${Math.round(data.effectiveTimeoutMs / 1000)}s` : '';
    const progressPart = data.lastProgress ? `last: ${String(data.lastProgress).slice(0, 48)}` : '';
    const detailParts = [
      fromLabel ? `${fromLabel} → ${toLabel}` : `→ ${toLabel}`,
      data.reasonDetail ? String(data.reasonDetail).slice(0, 96) : deadlinePart,
      progressPart,
    ].filter(Boolean);
    return { verb: isReturn ? 'Returned' : 'Switched', target: detailParts.join(' · '), badge: reasonText, badgeKind: 'recovery', isErr: false, isRecovery: true };
  }
  if (event?.type === 'routing.reframe_retry') {
    return { verb: 'Reframed', target: 'Adjusted approach & retrying', badge: 'GODMODƎ', badgeKind: 'recovery', isErr: false, isRecovery: true };
  }
  if (event?.type === 'routing.strategy_changed') {
    if (data.strategy === 'retry_original') return { verb: 'Retrying', target: 'Original request unchanged', badge: 'GODMODƎ', badgeKind: 'recovery', isErr: false, isRecovery: true };
    return { verb: 'Strategy', target: String(data.strategy || data.reason || 'Adjusted recovery strategy').replace(/_/g, ' '), badge: 'route', badgeKind: 'recovery', isErr: false, isRecovery: true };
  }
  if (event?.type === 'routing.retry_scheduled') {
    const delay = Number(data.backoffMs || data.retryAfterMs || data.delayMs || data.waitMs);
    const secs = delay > 0 ? `${Math.ceil(delay / 1000)}s` : 'backoff';
    const limited = ['rate_limit', 'VENICE_RATE_LIMIT'].includes(data.triggerCode);
    const count = data.alternativesTried;
    const tried = Number.isInteger(count) ? ` · ${count} fallback${count === 1 ? '' : 's'} tried` : '';
    const reason = limited ? 'Rate limited (429)' + tried : String(data.reason || 'Provider cooldown').replace(/_/g, ' ');
    if (data.reason === 'Waiting for the connection') return { verb: 'No answer', target: 'The model server does not answer. Trying again', badge: secs, badgeKind: 'recovery', isErr: false, isRecovery: true };
    return { verb: 'Waiting', target: reason, badge: secs, badgeKind: 'recovery', isErr: false, isRecovery: true };
  }
  if (event?.type === 'recovery.attempt') {
    const detail = String(data.strategy || data.reason || 'Retrying step').replace(/_/g, ' ');
    return { verb: 'Retrying', target: detail, badge: data.attempt ? `#${data.attempt}` : 'retry', badgeKind: 'recovery', isErr: false, isRecovery: true };
  }
  if (event?.type === 'owner.refusal_reported') {
    return { verb: 'Over-refusal', target: 'Retrying via GODMODƎ fallback', badge: 'retry', badgeKind: 'recovery', isErr: false, isRecovery: true };
  }
  if (event?.type === 'overseer.advised' || event?.type === 'overseer.judged' || event?.type === 'overseer.coached' || event?.type === 'overseer.audited') {
    const detail = String(data.guidance || data.verdict || data.reason || 'Reviewed progress').slice(0, 60);
    const badge = event.type === 'overseer.judged' ? 'judge' : event.type === 'overseer.audited' ? 'audit' : 'coach';
    return { verb: 'Overseer', target: detail, badge, badgeKind: 'recovery', isErr: false, isRecovery: true };
  }
  if (event?.type === 'hook.blocked') {
    return { verb: 'Hook blocked', target: String(data.reason || data.tool || 'Blocked by lifecycle hook').slice(0, 60), badge: 'hook', badgeKind: 'err', isErr: true };
  }
  if (event?.type === 'subagent.started') {
    const role = data.role || 'sidecar';
    return { verb: 'Running', target: data.prompt ? `${role} · ${String(data.prompt).slice(0, 48)}` : `${role} sidecar`, badge: 'parallel', badgeKind: 'accent', isErr: false };
  }
  if (event?.type === 'subagent.completed') {
    const role = data.role || 'subagent';
    return { verb: 'Delegated', target: `${role} finished`, badge: data.calls ? `${data.calls} ${data.calls === 1 ? 'call' : 'calls'}` : '', badgeKind: 'accent', isErr: !data.ok };
  }

  const pickPath = () => String(res.path || args.path || args.file || args.filePath || res.filePath || args.target || (Array.isArray(res.files) && typeof res.files[0] === 'string' ? res.files[0] : '') || '').replace(/^\.\//, '');
  const pickUrl = () => shortUrlLabel(res.finalUrl || res.url || args.url || '');

  if (event?.type === 'recovery.started') {
    const reason = String(data.diagnosis || data.reason || 'switching model / retrying').replace(/_/g, ' ');
    return { verb: 'Recovering', target: reason, badge: data.attempt ? `#${data.attempt}` : 'GODMODƎ', badgeKind: 'recovery', isErr: false, isRecovery: true };
  }

  switch (name) {
    case 'web.fetch': {
      const target = pickUrl() || 'web page';
      const size = formatCompactBytes(res.bytes || res.length || (typeof res.text === 'string' ? res.text.length : 0));
      const status = res.status && res.status !== 200 ? `HTTP ${res.status}` : '';
      return {
        verb: isRun ? 'Fetching' : (isErr ? 'Fetch failed' : 'Fetched'),
        target,
        badge: status || size || durBadge,
        badgeKind: isErr ? 'err' : 'muted',
        isErr,
      };
    }
    case 'web.search': {
      const q = String(args.query || res.query || '').trim();
      const count = Array.isArray(res.results) ? `${res.results.length} hits` : (res.count ? `${res.count} hits` : '');
      return {
        verb: isRun ? 'Searching' : 'Searched',
        target: q ? `“${q.slice(0, 48)}${q.length > 48 ? '…' : ''}”` : 'the web',
        badge: count || durBadge,
        badgeKind: isErr ? 'err' : 'muted',
        isErr,
      };
    }
    case 'repo.read': {
      const p = pickPath() || 'file';
      const lines = res.totalLines || res.lines || (args.startLine && args.endLine ? `L${args.startLine}-${args.endLine}` : '');
      return {
        verb: isRun ? 'Reading' : 'Read',
        target: p,
        badge: typeof lines === 'number' ? `${lines}L` : String(lines || ''),
        badgeKind: isErr ? 'err' : 'muted',
        isErr,
      };
    }
    case 'repo.glob': {
      const pat = String(args.pattern || args.glob || '**/*').trim();
      const hits = Array.isArray(res.files) ? `${res.files.length} files` : (Array.isArray(res.matches) ? `${res.matches.length} files` : (res.count ? `${res.count} files` : ''));
      return {
        verb: isRun ? 'Finding' : 'Found',
        target: pat,
        badge: hits || durBadge,
        badgeKind: isErr ? 'err' : 'muted',
        isErr,
      };
    }
    case 'repo.list': {
      const dir = pickPath() || '.';
      const count = Array.isArray(res.files) ? `${res.files.length} files` : (res.count ? `${res.count} items` : '');
      return {
        verb: isRun ? 'Listing' : 'Listed',
        target: dir === '.' ? 'workspace files' : dir,
        badge: count,
        badgeKind: isErr ? 'err' : 'muted',
        isErr,
      };
    }
    case 'repo.search': {
      const q = String(args.query || args.pattern || '').trim();
      const hits = Array.isArray(res.matches) ? `${res.matches.length} matches` : (res.count ? `${res.count} matches` : '');
      return {
        verb: isRun ? 'Searching' : 'Searched',
        target: q ? `/${q.slice(0, 42)}/` : 'repository',
        badge: hits,
        badgeKind: isErr ? 'err' : 'muted',
        isErr,
      };
    }
    case 'repo.write':
    case 'repo.patch': {
      const p = pickPath() || 'file';
      if (isErr) return { verb: name === 'repo.patch' ? 'Could not edit' : 'Could not save', target: p, badge: 'Not saved', badgeKind: 'err', isErr };
      const verb = name === 'repo.patch' ? (isRun ? 'Editing' : 'Edited') : (isRun ? 'Writing' : 'Wrote');
      const size = formatCompactBytes(res.bytes || (typeof args.content === 'string' ? args.content.length : 0));
      return { verb, target: p, badge: size || durBadge, badgeKind: isErr ? 'err' : 'ok', isErr };
    }
    case 'repo.delete': {
      return { verb: isRun ? 'Removing' : isErr ? 'Could not remove' : 'Removed', target: pickPath() || 'file', badge: '', badgeKind: isErr ? 'err' : 'muted', isErr };
    }
    case 'process.run': {
      const cmd = String(args.command || res.command || 'command').trim();
      const shortCmd = cmd.length > 52 ? `${cmd.slice(0, 49)}…` : cmd;
      const exitCode = res.exitCode ?? res.code;
      if (res.cancelled) return { verb: 'Stopped', target: shortCmd, badge: durBadge, badgeKind: 'muted', isSkipped: true, isErr: false };
      if (res.timedOut) return { verb: 'Timed out', target: shortCmd, badge: durBadge, badgeKind: 'err', isErr: true };
      const badge = exitCode !== undefined && exitCode !== null
        ? (exitCode === 0 ? (durBadge || 'exit 0') : `exit ${exitCode}`)
        : durBadge;
      const failed = isErr || (typeof exitCode === 'number' && exitCode !== 0);
      return { verb: isRun ? 'Running' : 'Ran', target: shortCmd, badge, badgeKind: failed ? 'err' : 'ok', isErr: failed };
    }
    case 'git.status':
    case 'git.diff':
    case 'git.commit': {
      const sub = name.split('.')[1];
      const msg = String(args.message || res.message || '').trim();
      return {
        verb: isRun ? `Git ${sub}` : (sub === 'commit' ? 'Committed' : `Checked git ${sub}`),
        target: msg ? msg.slice(0, 48) : (pickPath() || 'repository'),
        badge: res.hash ? String(res.hash).slice(0, 7) : '',
        badgeKind: isErr ? 'err' : 'ok',
        isErr,
      };
    }
    default: {
      if (name.startsWith('browser.')) {
        const act = name.slice(8);
        const url = pickUrl();
        const label = args.selector || args.text || url || act;
        return {
          verb: isRun ? `Browser ${act}` : `Browser ${act}`,
          target: String(label).slice(0, 48),
          badge: durBadge,
          badgeKind: isErr ? 'err' : 'accent',
          isErr,
        };
      }
      const cleanName = name ? name.replace(/[._]/g, ' ') : (event?.type || 'step');
      const fallbackTarget = pickPath() || pickUrl() || String(args.query || data.message || '').slice(0, 48);
      return {
        verb: isRun ? 'Running' : (isErr ? 'Failed' : 'Completed'),
        target: fallbackTarget ? `${cleanName} · ${fallbackTarget}` : cleanName,
        badge: durBadge,
        badgeKind: isErr ? 'err' : 'muted',
        isErr,
      };
    }
  }
}

function stepIndicator(step, running = false) {
  if (running) return ['is-running', '◐'];
  if (step.isErr) return ['is-err', '!'];
  if (step.isSkipped) return ['is-skipped', '–'];
  return step.isRecovery ? ['is-recovery', '↻'] : ['is-ok', '✓'];
}

function conversationWork(events, openDetails) {
  // An absent acceptance plan is explained by the result card. No check ran.
  events = events.filter(e => e.type !== 'evaluation.completed' || e.data?.code !== 'UNREGISTERED_ACCEPTANCE');
  if (!events.length) return '';
  const key = `work-${events[0].id ?? events[0].seq}`;
  const stepEvents = events.filter((event) => event._foldedNarration || [
    'tool.completed', 'tool.failed', 'evaluation.completed', 'model.switched',
    'recovery.started', 'recovery.attempt', 'routing.reframe_retry', 'routing.strategy_changed',
    'routing.retry_scheduled', 'owner.refusal_reported', 'overseer.advised', 'overseer.coached', 'overseer.audited', 'overseer.judged', 'hook.blocked',
    'model.error', 'task.failed', 'task.cancelled', 'subagent.completed'
  ].includes(event.type));
  if (!stepEvents.length) return '';

  const toolDone = events.filter(e => e.type === 'tool.completed' && !e.data?.result?.skipped);
  const checks = events.filter(e => e.type === 'evaluation.completed').length;
  const recoveryCount = stepEvents.filter(e => ['recovery.started', 'model.switched', 'routing.reframe_retry', 'owner.refusal_reported'].includes(e.type)).length;
  const writes = toolDone.filter(e => ['repo.write', 'repo.patch', 'git.commit'].includes(e.data?.name) && e.data?.result?.ok !== false);
  const writePaths = [...new Set(writes.map(e => e.data?.result?.path || e.data?.args?.path).filter(Boolean))];
  const reads = toolDone.filter(e => ['repo.read', 'repo.search', 'repo.list', 'repo.glob'].includes(e.data?.name));
  const fetches = toolDone.filter(e => ['web.fetch', 'web.search'].includes(e.data?.name));
  const commands = toolDone.filter(e => e.data?.name === 'process.run');
  const browserOps = toolDone.filter(e => String(e.data?.name || '').startsWith('browser.'));
  const commits = writes.filter(e => e.data?.name === 'git.commit' && e.data?.result?.committed);

  const parts = [];
  if (writePaths.length) parts.push(`${writePaths.length} ${writePaths.length === 1 ? 'file' : 'files'} edited`);
  if (reads.length) parts.push(`${reads.length} ${reads.length === 1 ? 'file' : 'files'} explored`);
  if (fetches.length) parts.push(`${fetches.length} ${fetches.length === 1 ? 'source' : 'sources'} fetched`);
  if (commands.length) parts.push(`${commands.length} ${commands.length === 1 ? 'command' : 'commands'}`);
  if (browserOps.length) parts.push(`${browserOps.length} browser ${browserOps.length === 1 ? 'step' : 'steps'}`);
  const unsaved = toolDone.filter(e => ['repo.write', 'repo.patch'].includes(e.data?.name) && e.data?.result?.ok === false).length;
  if (unsaved) parts.unshift(`${unsaved} ${unsaved === 1 ? 'change' : 'changes'} not saved`);
  if (!parts.length && toolDone.length) parts.push(`${toolDone.length} ${toolDone.length === 1 ? 'step' : 'steps'}`);
  if (checks) parts.push(`${checks} ${checks === 1 ? 'check' : 'checks'}`);
  if (recoveryCount) parts.push(`↻ ${recoveryCount} ${recoveryCount === 1 ? 'recovery' : 'recoveries'}`);
  const title = parts.slice(0, 3).join(' · ') || (recoveryCount ? `↻ ${recoveryCount} ${recoveryCount === 1 ? 'recovery' : 'recoveries'}` : 'Agent activity');

  const outcome = [...events].reverse().find((event) => ['task.completed', 'task.failed', 'task.cancelled', 'evaluation.completed'].includes(event.type));
  const summary = outcome ? eventDescription(outcome)[0] : '';

  let fileChips = '';
  if (writePaths.length) {
    fileChips = `<div class="work-file-chips">${writePaths.map(p => {
      const name = p.split('/').pop();
      return `<button type="button" class="work-file-chip" data-view-change="${escapeHTML(p)}" title="${escapeHTML(p)}"><span class="work-file-chip-icon">M</span>${escapeHTML(name)}</button>`;
    }).join('')}${commits.length ? '<span class="work-commit-chip">committed</span>' : ''}</div>`;
  }

  const formatToolPeek = (ev) => {
    const d = ev?.data || {};
    const toolName = String(d.name || '');
    const args = d.args || {};
    const res = d.result || {};
    const rawKey = `raw-tool-${ev?.id ?? ev?.seq ?? toolName}`;
    const rawDisclosure = `<details class="live-rail-raw" data-disclosure="${escapeHTML(rawKey)}" ${openDetails.has(rawKey) ? 'open' : ''}><summary>Raw payload</summary><pre class="live-rail-peek" tabindex="0">${escapeHTML(pretty(d))}</pre></details>`;
    if (res.skipped) return rawDisclosure;
    if (toolName === 'repo.read' && typeof res.content === 'string') {
      const filePath = String(res.path || args.path || 'file');
      const ext = filePath.includes('.') ? filePath.split('.').pop().toLowerCase() : '';
      const snippet = res.content.split('\n').slice(0, 60).join('\n');
      const highlighted = typeof highlightCode === 'function' ? highlightCode(snippet, ext) : escapeHTML(snippet);
      const more = res.content.split('\n').length > 60 ? `\n… (${res.content.split('\n').length} total lines)` : '';
      return `<div class="live-rail-formatted"><pre class="live-rail-peek" tabindex="0"><code>${highlighted}${escapeHTML(more)}</code></pre>${rawDisclosure}</div>`;
    }
    if ((toolName === 'repo.patch' || toolName === 'repo.write') && (args.oldText !== undefined || args.newText !== undefined || typeof args.content === 'string' || typeof res.diff === 'string' || typeof res.patch === 'string' || res.path)) {
      const lines = [];
      if (typeof res.diff === 'string' && res.diff.trim()) {
        lines.push(...res.diff.split('\n').slice(0, 48));
      } else if (typeof res.patch === 'string' && res.patch.trim()) {
        lines.push(...res.patch.split('\n').slice(0, 48));
      } else {
        if (typeof args.oldText === 'string') {
          for (const l of args.oldText.split('\n').slice(0, 20)) lines.push(`- ${l}`);
        }
        if (typeof args.newText === 'string') {
          for (const l of args.newText.split('\n').slice(0, 24)) lines.push(`+ ${l}`);
        } else if (typeof args.content === 'string') {
          for (const l of args.content.split('\n').slice(0, 24)) lines.push(`+ ${l}`);
        } else if (res.path) {
          lines.push(`# Modified ${res.path}${res.bytes ? ` (${res.bytes} bytes)` : ''}${res.sha256 ? ` · sha256:${String(res.sha256).slice(0, 12)}` : ''}`);
        }
      }
      const diffHtml = typeof highlightCode === 'function' ? highlightCode(lines.join('\n'), 'diff') : escapeHTML(lines.join('\n'));
      return `<div class="live-rail-formatted"><pre class="live-rail-peek" tabindex="0"><code>${diffHtml}</code></pre>${rawDisclosure}</div>`;
    }
    if (toolName === 'repo.glob' || toolName === 'repo.list') {
      const rawFiles = Array.isArray(res.files) ? res.files : (Array.isArray(res.matches) ? res.matches : []);
      const files = rawFiles.map(f => typeof f === 'string' ? f : (f?.path || f?.name || '')).filter(Boolean);
      if (files.length) {
        return `<div class="live-rail-formatted"><pre class="live-rail-peek" tabindex="0">${escapeHTML(files.slice(0, 40).join('\n') + (files.length > 40 ? `\n… +${files.length - 40} more` : ''))}</pre>${rawDisclosure}</div>`;
      }
    }
    if (toolName === 'process.run') {
      const cmdStr = String(args.command || res.command || '');
      const out = String(res.stdout || '');
      const errOut = String(res.stderr || '');
      const combined = [`$ ${cmdStr}`, out, errOut].filter(Boolean).join('\n').slice(0, 3000);
      const rendered = typeof ansiToHtml === 'function' ? ansiToHtml(combined) : escapeHTML(combined);
      return `<div class="live-rail-formatted"><pre class="live-rail-peek" tabindex="0">${rendered}</pre>${rawDisclosure}</div>`;
    }
    return `<pre class="live-rail-peek" tabindex="0" role="region" aria-label="Work step details">${escapeHTML(pretty(d))}</pre>`;
  };

  const rowsHtml = stepEvents.map((event) => {
    if (event._foldedNarration) {
      return `<div class="work-folded-note">${escapeHTML(event._narrationText)}</div>`;
    }
    const s = humanizeToolStep(event);
    const stepKey = `step-${event.id ?? event.seq}`;
    const [dotCls, dotSym] = stepIndicator(s);
    return `<details class="live-rail-step ${dotCls}" data-disclosure="${escapeHTML(stepKey)}" ${openDetails.has(stepKey) ? 'open' : ''}><summary class="live-rail-row"><span class="live-rail-dot ${dotCls}" aria-hidden="true">${dotSym}</span><span class="live-rail-verb">${escapeHTML(s.verb)}</span><span class="live-rail-target" title="${escapeHTML(s.target)}">${escapeHTML(s.target)}</span>${s.badge ? `<span class="live-rail-badge kind-${escapeHTML(s.badgeKind)}">${escapeHTML(s.badge)}</span>` : ''}</summary>${formatToolPeek(event)}</details>`;
  }).join('');

  return `<details class="work-group work-group-rail" data-disclosure="${escapeHTML(key)}" ${openDetails.has(key) ? 'open' : ''}><summary class="work-group-summary"><span class="work-group-title">${escapeHTML(title)}</span><span class="work-group-outcome">${escapeHTML(summary)}</span></summary>${fileChips}<div class="live-rail-list live-spine-list work-group-body">${rowsHtml}</div></details>`;
}

const userClosedDetails = new Set();

function liveTurnAnchor(task, turnEvents, previous) {
  const followup = task.followups?.findLast(item => item.contractVersion === task.contractVersion);
  const boundary = Date.parse(followup?.createdAt || '');
  const anchor = Number(previous?.dataset?.turnStarted || 0);
  if (anchor > 0 && (!Number.isFinite(boundary) || anchor >= boundary) && previous?.dataset?.conversationTurn === `${task.id}:${task.contractVersion || 1}`) return anchor;
  const started = Date.parse(turnEvents[0]?.time || '');
  const updated = Date.parse(task.updatedAt || '');
  // A task-summary poll can arrive before its new events. Never latch that
  // reply's clock to old conversation history while the event fetch catches up.
  if (Number.isFinite(boundary) && (!Number.isFinite(started) || started < boundary)) return boundary;
  return Number.isFinite(started) ? started : (streamTurnStartedAt || (Number.isFinite(updated) ? updated : Date.now()));
}

const pendingStepReviews = new Set();

function projectReviewState(task, changed) {
  if (!task.sourcePath || task.workspaceMode !== 'copy') return null;
  const receipt = selectedData?.sourceApplications?.at(-1);
  if (!receipt && !changed) return null;
  // The diff is relative to import, even after applying. Only a receipt for
  // this exact snapshot can tell us how many files still need to be applied.
  if (receipt && (receipt.snapshotHash !== selectedData?.snapshotHash || !receipt.previewPaths
    || !['applied', 'undone', 'unchanged'].includes(receipt.status))) {
    return { note: 'Isolated copy · Review the latest changes against your project', pending: true };
  }
  const count = receipt ? Math.max(0, receipt.previewPaths.length - receipt.files.filter(f => f.state === 'applied').length) : changed;
  return {
    note: count ? `Isolated copy · ${count} ${count === 1 ? 'file' : 'files'} not applied to your project` : 'Isolated copy · Applied to your project',
    pending: count > 0,
  };
}

function resultSummary(task, events, diff) {
  const review = needsOwnerReview(task);
  const verified = task.status === 'completed' && task.completionKind !== 'user_accepted' && checksCurrent(task);
  const project = projectReviewState(task, diff.length);
  const accepted = task.status === 'completed' && task.completionKind === 'user_accepted';
  if (!review && !verified && !(accepted && project)) return '';
  const lastRun = events.findLast(e => e.type === 'tool.completed' && e.data?.name === 'process.run' && !e.data.result?.skipped);
  const exit = lastRun?.data.result?.exitCode;
  const changed = diff.length;
  const count = task.checks?.length || 0;
  if (!project && !task.fixtureId && !count && !verified) return '';
  const configured = count && task.checksContractVersion === (task.contractVersion || 1);
  const needsShell = configured && !task.execution?.enabled && task.checks.some(c => !VerificationUI.isFile(c.command));
  const locked = task.sourceBusy || isCrewBusy(task) || task.pendingMessages?.length || task.draining;
  const disabled = locked ? 'disabled' : '';
  const probe = events.findLast(e => e.type === 'project.check');
  let checks = count ? 'Checks from an earlier request · Review and save again' : 'No checks configured';
  if (!count && probe?.data?.snapshotHash && probe.data.snapshotHash === selectedData?.snapshotHash)
    checks = escapeHTML(probe.data.command) + (probe.data.passed ? ' passed' : ' did not pass') + ' · Automatic check';
  if (configured) {
    const result = task.verification;
    const status = needsShell ? 'commands off' : !result ? 'not run' : result.snapshotHash !== selectedData?.snapshotHash
      ? 'out of date' : result.status === 'pass' ? 'passed' : result.status === 'fail' ? 'failed' : 'inconclusive';
    checks = `${count} ${count === 1 ? 'check' : 'checks'} saved · ${status}`;
  }
  const shipButton = project && changed && !task.fixtureId
    ? `<button type="button" class="button button-secondary" data-ship-review ${disabled}>Ship it</button>` : '';
  if (changed && project?.pending) {
    const finish = review ? `<button type="button" class="button button-quiet" data-action="accept" ${disabled}>Finish without applying</button>` : '';
    const status = verified ? 'Checks passed' : accepted ? 'Owner accepted' : checks;
    return `<section class="result-summary result-project" data-review-task="${escapeHTML(task.id)}" aria-label="Result">
      <strong>${project.note}</strong><small>${status}</small>
      <div class="coding-actions"><button type="button" class="button button-primary" data-tab="changes">Review ${changed} ${changed === 1 ? 'file' : 'files'}</button>
      ${shipButton}<button type="button" class="button button-quiet" data-review-checks>Checks</button>
      ${finish ? `<details><summary aria-label="More result actions">•••</summary>${finish}</details>` : ''}</div></section>`;
  }
  const decisions = [];
  const links = [];
  if (changed) links.push(`<button type="button" class="button button-quiet" data-tab="changes">Review changes · ${changed}</button>`);
  else if (project) links.push('<button type="button" class="button button-quiet" data-tab="changes">View receipt</button>');
  if (shipButton) links.push(shipButton);
  if (Number.isInteger(exit)) links.push(`<button type="button" class="button button-quiet" data-tab="activity">${exit === 0 ? 'Last command passed' : 'Last command failed'}</button>`);
  if (review) {
    links.push(`<button type="button" class="button button-quiet" data-review-checks>${needsShell ? 'Review shell access' : count ? 'Edit checks' : 'Add check'}</button>`);
    if (configured && !needsShell && !task.autopilot?.active && selectedData?.snapshotHash) links.push(`<button type="button" class="button button-secondary" data-run-checks ${disabled}>Run checks</button>`);
    decisions.push(`<button type="button" class="button ${project?.pending ? 'button-secondary' : 'button-primary'}" data-action="accept" ${disabled}>${project?.pending ? 'Accept without applying' : 'Accept result'}</button>`);
  } else {
    links.push('<button type="button" class="button button-quiet" data-mobile-inspector>View evidence</button>');
  }
  if (project?.pending && task.importManifest?.sourceIdentity) {
    decisions.push(`<button type="button" class="button button-primary" data-source-preview ${disabled}>Review &amp; apply</button>`);
  }
  const note = verified ? 'Checks passed for this version.' : `${review ? 'Ready for review' : 'Owner accepted'} · ${checks}`;
  return `<section class="result-summary" data-review-task="${escapeHTML(task.id)}" aria-label="Result"><strong>${note}</strong>${project ? `<div>${project.note}</div>` : ''}<div>${links.join('')}${decisions.length ? `<div class="review-decisions">${decisions.join('')}</div>` : ''}</div></section>`;
}

function turnPreviewChips(conversationEvents, activeTurnStartIdx, lastReplyEvent) {
  const successfulTool = e => e.data && e.type === 'tool.completed' && !e.data?.result?.skipped && e.data?.status !== 'failed' && e.data?.ok !== false && e.data?.result?.ok !== false;
  const liveUrls = new Map();
  const previewFiles = new Map();
  const PREVIEW_EXT_RE = /\.(?:html?|svg|png|jpe?g|webp|md)$/i;
  const LOCAL_URL_RE = /https?:\/\/(?:127\.0\.0\.1|localhost|0\.0\.0\.0|\[::1\]):\d+[^\s"'<>)\]`*{}|]*/gi;
  const NON_UI_PREVIEW_PATH_RE = /^\/(?:api|v\d+|healthz?|readyz?|livez?|metrics|graphql)(?:\/|$)|\.json$/i;
  const addLocalUrlCandidate = raw => {
    const u = normalizeLocalPreviewUrl(raw);
    if (!u || NON_UI_PREVIEW_PATH_RE.test(u.pathname)) return;
    const key = u.port;
    const isRoot = u.pathname === '/';
    const existing = liveUrls.get(key);
    // Keep one preview pill per local server port; prefer the root page ("/") over deep subpaths on the same port.
    if (existing && existing.isRoot && !isRoot) return;
    const label = `:${u.port}${isRoot ? '' : u.pathname}`;
    liveUrls.delete(key);
    liveUrls.set(key, { href: u.href, label, isRoot });
  };
  const scanText = text => {
    for (const raw of String(text || '').match(LOCAL_URL_RE) || []) {
      addLocalUrlCandidate(raw.replace(/[.,;:!?*_~]+$/, ''));
    }
  };
  const scanToolForLocalUrls = ev => {
    const { name, args, result } = ev.data;
    if (!['process.start', 'process.logs', 'process.run', 'browser.open'].includes(name)) return;
    if (args?.url) addLocalUrlCandidate(args.url);
    if (result?.url) addLocalUrlCandidate(result.url);
    scanText(result?.stdout);
    scanText(result?.stderr);
  };
  let editedWebFile = false;
  for (const ev of conversationEvents.slice(activeTurnStartIdx)) {
    if (!successfulTool(ev)) continue;
    scanToolForLocalUrls(ev);
    const name = ev.data?.name || '';
    const args = ev.data?.args || {};
    const res = ev.data?.result || {};
    if (name === 'repo.write' || name === 'repo.patch') {
      const p = String(args.path || res.path || '').trim();
      if (p && /\.(?:html?|css|mjs|cjs|jsx?|tsx?|svelte|vue)$/i.test(p)) editedWebFile = true;
      if (p && PREVIEW_EXT_RE.test(p)) {
        const base = p.split('/').pop() || p;
        previewFiles.set(p, base);
      }
    }
  }
  // Only the current turn can contribute a reply link.
  if (conversationEvents.lastIndexOf(lastReplyEvent) >= activeTurnStartIdx) {
    scanText(lastReplyEvent.data.response?.text || lastReplyEvent.data.text);
  }
  const liveLimit = liveUrls.size ? 2 : 1;
  // A follow-up edit can reuse the most recent server without restarting it.
  if (!liveUrls.size && editedWebFile) {
    let remaining = 40;
    for (let i = activeTurnStartIdx - 1; i >= 0 && remaining && !liveUrls.size; i--) {
      if (!successfulTool(conversationEvents[i])) continue;
      remaining--;
      scanToolForLocalUrls(conversationEvents[i]);
    }
  }
  // When a live localhost server preview pill is already shown, omit redundant static .html/.htm file preview pills
  const filteredPreviewFiles = liveUrls.size
    ? [...previewFiles.entries()].filter(([filePath]) => !/\.html?$/i.test(filePath))
    : [...previewFiles.entries()];
  return [
    ...[...liveUrls.values()].slice(-liveLimit).map(({ href, label }) => `<button type="button" class="button button-secondary turn-deliverable-pill" data-open-local-preview="${escapeHTML(href)}" data-preview-label="${escapeHTML(label)}" title="Open ${escapeHTML(href)} in right sidebar">↗ Open preview · ${escapeHTML(label)}</button>`),
    ...filteredPreviewFiles.slice(-2).map(([filePath, base]) => `<button type="button" class="button button-secondary turn-deliverable-pill" data-open-workspace-file="${escapeHTML(filePath)}" title="Preview ${escapeHTML(filePath)} in side panel">↗ Preview ${escapeHTML(base)}</button>`),
  ].slice(0, 3);
}

function renderTimeline(events, total, task) {
  const panel = $('#panel-timeline');
  const openDetails = new Set($$('details[open][data-disclosure]', panel).map((element) => element.dataset.disclosure));
  $$('details[data-disclosure]:not([open])', panel).forEach(el => {
    if (el.dataset.userToggled === '1') userClosedDetails.add(el.dataset.disclosure);
  });
  openDetails.forEach(k => userClosedDetails.delete(k));
  const codeBlockStates = new Map();
  const codeBlockWrapStates = new Map();
  panel.querySelectorAll('.message[data-message]').forEach(msgEl => {
    const mKey = msgEl.dataset.message;
    msgEl.querySelectorAll('.message-code-block').forEach((blk, idx) => {
      if (blk.querySelector('[data-collapse-code]')) {
        codeBlockStates.set(`${mKey}::${idx}`, blk.classList.contains('is-collapsed'));
      }
      const pre = blk.querySelector('pre.message-code');
      if (pre?.classList.contains('is-wrapped')) {
        codeBlockWrapStates.set(`${mKey}::${idx}`, true);
      }
    });
  });
  const followups = Array.isArray(task.followups) ? task.followups : [];
  const mediaOwner = followups.findLast(f => f.attachmentsHash);
  const messages = [conversationMessage({ role: 'user', text: task.objective, time: task.createdAt, key: `objective-${task.id}`, attachments: mediaOwner ? null : task.attachments }, openDetails)];
  const followupById = new Map(followups.map((followup) => [followup.id, followup]));
  // The finish check can send an answer back. If the same answer comes again, show it once.
  const sentBack = new Set();
  let heldAnswer = null;
  for (const event of events) {
    const text = event.type === 'model.response' && event.data?.response?.type === 'message' ? event.data.response.text?.trim() : null;
    if (event.type === 'user.message' || event.type === 'user.messages.applied') heldAnswer = null;
    else if (event.type === 'hook.context' && event.data?.hook === 'Finish check' && heldAnswer) heldAnswer.held = true;
    else if (text) {
      if (heldAnswer?.held && heldAnswer.text === text) sentBack.add(heldAnswer.seq);
      heldAnswer = { seq: event.seq, text, held: false };
    }
  }
  const conversationEvents = events.flatMap(event => event.type === 'user.messages.applied'
    ? [event, ...(event.data?.ids || []).map(id => followupById.get(id)).filter(Boolean).map(followup => ({ type: 'user.message', time: followup.appliedAt, data: followup }))]
    : [event]);
  const visibleFollowups = new Set(conversationEvents.filter((event) => event.type === 'user.message').map((event) => event.data?.id));
  // Merge missing canonical messages (e.g. immediately after POST or after conversation.rewound hides old user.message)
  // anchoring rewound turns right at their conversation.rewound slot so regenerated replies always render AFTER the edited prompt.
  for (const followup of followups) {
    if (visibleFollowups.has(followup.id)) continue;
    const rewindIdx = conversationEvents.findIndex(ev => ev.type === 'conversation.rewound' && ev.data?.messageId === followup.id);
    const time = followup.appliedAt || followup.createdAt || (rewindIdx >= 0 ? conversationEvents[rewindIdx].time : undefined);
    const synthetic = { type: 'user.message', time, data: followup };
    if (rewindIdx >= 0) {
      conversationEvents.splice(rewindIdx + 1, 0, synthetic);
      continue;
    }
    const parsedTime = Date.parse(time);
    const index = Number.isFinite(parsedTime)
      ? conversationEvents.findIndex((event) => Date.parse(event.time) > parsedTime)
      : -1;
    if (index < 0) conversationEvents.push(synthetic);
    else conversationEvents.splice(index, 0, synthetic);
  }
  const evLimit = selectedData?.displayLimits?.events || 200;
  if (task.conversationRevision) messages.push('<div class="history-notice">Rewound · earlier turns preserved in export.</div>');
  if (events.length >= evLimit && total > events.length) messages.push(`<div class="history-notice">Showing the latest ${events.length} of ${total} activity events. <a href="/api/tasks/${encodeURIComponent(task.id)}/export" download>Export full history</a></div>`);
  let work = [];
  let lastFlushedSeq = 0;
  const flush = () => {
    if (work.length) {
      const tailSeq = Number(work[work.length - 1]?.seq || 0);
      if (tailSeq > lastFlushedSeq) lastFlushedSeq = tailSeq;
      messages.push(conversationWork(work, openDetails));
      work = [];
    }
  };
  let finalAssistantEvent = null;
  for (let idx = conversationEvents.length - 1; idx >= 0; idx--) {
    const ev = conversationEvents[idx];
    const txt = ev.data?.response?.text || ev.data?.text;
    if (ev.type === 'model.response' && !ev.data?.superseded && typeof txt === 'string' && txt.trim()) {
      finalAssistantEvent = ev;
      break;
    }
  }
  const canRegen = task.workspaceKind === 'conversation' && !ACTIVE.has(task.status) && !task.draining && task.status !== 'cancelled' && !isCrewBusy(task);
  const lastAssistantEvent = canRegen ? finalAssistantEvent : null;
  const auditedDraftEvents = new Set();
  for (let idx = 0; idx < conversationEvents.length; idx++) {
    const ev = conversationEvents[idx];
    if (ev.type === 'overseer.audited' && ev.data?.verdict === 'needs_work') {
      for (let prev = idx - 1; prev >= 0; prev--) {
        if (conversationEvents[prev].type === 'model.response' && !conversationEvents[prev].data?.superseded) {
          auditedDraftEvents.add(conversationEvents[prev]);
          break;
        }
        if (conversationEvents[prev].type === 'user.message') break;
      }
    }
  }
  // Compare array index (not `ev.seq`, which is undefined on synthetic follow-up user.message items!)
  // so Turn 2+ NEVER hides prior Turn-1 Conclave/Subagent/Advisor cards while running.
  let activeTurnStartIdx = 0;
  for (let idx = conversationEvents.length - 1; idx >= 0; idx--) {
    if (conversationEvents[idx]?.type === 'user.message') {
      activeTurnStartIdx = idx;
      break;
    }
  }
  // Only a real fold changes what the model sees. Skip bookkeeping checkpoints.
  const latestFold = conversationEvents.findLast(e => e.type === 'task.compacted' && e.data?.foldedEvents > 0);
  const inActiveTurn = (evIdx) => ACTIVE.has(task.status) && evIdx >= activeTurnStartIdx;
  for (let evIdx = 0; evIdx < conversationEvents.length; evIdx++) {
    const event = conversationEvents[evIdx];
    if (event === latestFold) {
      messages.push('<p class="context-note" role="note">Earlier messages summarized for the model. Originals stay in this chat.</p>');
      continue;
    }
    const assistantText = event.data?.response?.text || (event.data?.response?.type === 'error' && event.data.replyOutcome ? event.data.response.message || event.data.replyOutcome.label : event.data?.text);
    if (event.type === 'user.message') {
      flush();
      const canonical = followupById.get(event.data?.id);
      const userKey = canonical ? `followup-${canonical.id}` : `history-user-${event.seq}`;
      messages.push(conversationMessage({ role: 'user', text: canonical?.message ?? event.data?.message ?? '', time: canonical?.createdAt ?? event.time, key: userKey, attachments: canonical?.attachments || event.data?.attachments || (mediaOwner && canonical === mediaOwner ? task.attachments : null) }, openDetails));
    } else if (event.type === 'code.intent') {
      flush();
      messages.push(conversationMessage({ role: 'user', text: event.data.message, time: event.time, key: 'code-' + event.seq }, openDetails));
    } else if (event.type.startsWith('code.')) {
      flush();
      const data = event.data;
      const summary = { 'code.attached': 'Attached ' + data.repository, 'code.build': data.valid + ' of ' + data.total + ' passed Git checks' +
        (data.syntaxErrors ? ' · ' + data.syntaxErrors + ' with syntax errors' : '') + ' · ' + (data.objective || ''),
        'code.applied': 'Applied ' + data.provider + ' patch', 'code.checked': (data.cancelled ? 'Check cancelled' : data.timedOut ? 'Check timed out' : 'Check exited ' + data.exitCode) + ' · ' + (data.command || ''), 'code.removed': 'Worktree removed' };
      messages.push('<div class="code-receipt"><span class="brand-mark" aria-hidden="true"></span><strong class="wordmark" role="img" aria-label="GodCode">GODCODƎ</strong><span>' + escapeHTML(summary[event.type] || event.type) + '</span></div>');
    } else if (sentBack.has(event.seq)) {
      continue;
    } else if (event.type === 'model.response' && !event.data?.superseded && typeof assistantText === 'string' && assistantText.trim()) {
      const isToolNarration = event.data?.response?.type === 'tool';
      flush();
      const id = event.data.providerId;
      const provider = providerById(id);
      if (auditedDraftEvents.has(event)) {
        const draftKey = `audited-draft-${event.id ?? event.seq}`;
        messages.push(`<details class="overseer-audited-draft" data-disclosure="${escapeHTML(draftKey)}" ${openDetails.has(draftKey) ? 'open' : ''}><summary>Earlier draft sent back for revision by Overseer (${escapeHTML(provider ? provider.label : id || 'worker')})</summary><div class="overseer-audited-draft-body">${formatMessageBody(assistantText, true)}</div></details>`);
        continue;
      }
      // Until the next step arrives, this is live progress, even if it is the latest response.
      if (isToolNarration) {
        messages.push(`<div class="agent-aside" data-aside-seq="${escapeHTML(String(event.seq ?? ''))}"><span class="agent-aside-dot" aria-hidden="true"></span><div class="agent-aside-body">${formatMessageBody(assistantText, true)}</div></div>`);
        continue;
      }
      const assistantKey = `assistant-${event.id ?? event.seq}`;
      if (event === finalAssistantEvent && !ACTIVE.has(task.status)) {
        const liveThinkKey = `thinking-live-${task.id}${task.contractVersion > 1 ? `-${task.contractVersion}` : ''}`;
        if (userClosedDetails.has(liveThinkKey)) {
          userClosedDetails.add(`thinking-${assistantKey}`);
          userClosedDetails.delete(liveThinkKey);
        } else if (openDetails.has(liveThinkKey) && !userClosedDetails.has(`thinking-${assistantKey}`)) {
          openDetails.add(`thinking-${assistantKey}`);
        }
      }
      const rawData = { ...(event.data || {}), ...(event === lastAssistantEvent ? { __isLatestRegeneratable: true } : {}), ...(Number.isInteger(event.seq) ? { __turnSeq: event.seq } : {}) };
      messages.push(conversationMessage({ role: 'assistant', text: assistantText, time: event.time, provider: provider ? provider.label : id, providerObj: provider || id, key: assistantKey, raw: rawData, outcome: event.data.replyOutcome, thinking: event.data.response?.thinking }, openDetails));
    } else if (event.type === 'model.interrupted' && (typeof event.data?.partialText === 'string' && event.data.partialText.trim() || typeof event.data?.partialThinking === 'string' && event.data.partialThinking.trim())) {
      flush();
      const id = event.data.providerId;
      const provider = providerById(id);
      const steered = event.data.reason === 'steer_preempted';
      const pText = (event.data.partialText || '').trim() || (steered ? '*(Interrupted by your update)*' : '*(Generation stopped while thinking)*');
      messages.push(conversationMessage({
        role: 'assistant',
        text: pText,
        time: event.time,
        provider: `${provider ? provider.label : id || 'model'} · ${steered ? 'Redirected' : 'Stopped'}`,
        providerObj: provider || id,
        key: `interrupted-${event.id ?? event.seq}`,
        thinking: event.data.partialThinking || undefined,
        autoExpandThinking: false,
      }, openDetails));
    } else if (event.type === 'router.selected' && event.data?.selected) {
      // Keep routing metadata calm & tucked inside Activity/Details instead of interrupting chat prose
      work.push(event);
    } else if (event.type === 'conclave.completed' && event.data) {
      if (inActiveTurn(evIdx)) { work.push(event); continue; }
      flush();
      const cd = event.data;
      const cKey = `conclave-done-${event.id ?? event.seq}`;
      const entries = Array.isArray(cd.entries) ? cd.entries : [];
      const submitted = entries.filter(e => e.ok !== false).length;
      const contributions = entries.length ? `${submitted} of ${entries.length} contributions` : 'No contributions recorded';
      const bbHtml = entries.map(e => `<div class="conclave-bb-entry"><div class="conclave-bb-head"><strong>R${escapeHTML(e.round)} · ${escapeHTML(e.agentName || e.role)}</strong><span class="conclave-bb-kind">${e.ok === false ? 'Failed' : escapeHTML(e.kind || 'finding')} · ${escapeHTML(e.modelLabel || 'Auto')}</span></div><p class="conclave-bb-excerpt">${escapeHTML(String(e.excerpt || '').slice(0, 600))}</p></div>`).join('');
      messages.push(`<details class="overseer-receipt conclave-verdict-receipt" data-disclosure="${escapeHTML(cKey)}" ${openDetails.has(cKey) ? 'open' : ''}><summary><span aria-hidden="true">✦</span><span class="overseer-receipt-title">Conclave · ${escapeHTML(cd.modeLabel || cd.mode || 'Council')} (${escapeHTML(cd.rounds || 2)} rounds)</span><span>${contributions}${cd.durationMs ? ` · ${escapeHTML(duration(cd.durationMs))}` : ''}</span></summary><div class="overseer-receipt-body">${bbHtml || '<p class="field-help">No worker notes recorded.</p>'}</div></details>`);
    } else if (event.type === 'operations.reconciled' && event.data?.auto) {
      flush();
      const settled = event.data, what = settled.command ? `“${settled.command}”` : settled.name || 'A step';
      messages.push(`<p class="field-help" role="note">${escapeHTML(what)} was cut off. Overseer marked it as ${settled.resolution === 'succeeded' ? 'finished' : 'not finished'}, and the agent carried on.${settled.reason ? ` Why: ${escapeHTML(settled.reason)}` : ''}</p>`);
    } else if (event.type === 'conclave.worker_paused' && event.data) {
      flush();
      const paused = event.data;
      messages.push(`<button type="button" class="button button-quiet inline-worker-conclave-btn" data-open-conclave="1" data-inspect-worker="${escapeHTML(paused.workerId)}">${escapeHTML(paused.displayName || paused.role)} paused · Open conversation ↗</button>`);
    } else if (event.type === 'subagent.completed' && event.data) {
      if (inActiveTurn(evIdx)) { work.push(event); continue; }
      flush();
      lastFlushedSeq = Math.max(lastFlushedSeq, Number(event.seq || 0));
      const sa = event.data;
      const key = `subagent-${event.id ?? event.seq}`;
      const ok = sa.ok !== false;
      const statusDot = ok ? '<span class="inline-worker-dot is-ok" aria-hidden="true">✓</span>' : '<span class="inline-worker-dot is-err" aria-hidden="true">!</span>';
      const bodyMarkup = sa.summary
        ? formatMessageBody(sa.summary, true)
        : `<p class="field-help">${escapeHTML(workerErrorText(sa.error) || (ok ? 'Subagent completed with no summary.' : 'Subagent exited early.'))}</p>`;
      messages.push(`<details class="subagent-card ${ok ? 'is-ok' : 'is-err'}" data-disclosure="${escapeHTML(key)}" ${openDetails.has(key) ? 'open' : ''}><summary class="subagent-card-summary">${statusDot}<span class="subagent-badge">${escapeHTML(sa.displayName || sa.role || 'explore')}</span><span class="subagent-provider">${modelBrandSvg(sa.providerId, 12)}<span>${escapeHTML(providerById(sa.providerId)?.label || sa.providerId || 'model')}</span></span><span class="subagent-meta">${escapeHTML(`${sa.calls || 1} call${sa.calls === 1 ? '' : 's'} · ${duration(sa.durationMs || 0)}`)}</span></summary><div class="subagent-card-body">${sa.question ? `<p><strong>You</strong> · ${escapeHTML(sa.question)}</p>` : ''}${bodyMarkup}<div class="subagent-card-foot"><button type="button" class="button button-quiet inline-worker-conclave-btn" data-open-conclave="1" data-inspect-worker="${escapeHTML(sa.workerId || '')}">Inspect in Conclave ↗</button></div></div></details>`);
    } else if (event.type === 'advisor.interjection' && event.data?.title) {
      if (inActiveTurn(evIdx)) { work.push(event); continue; }
      flush();
      lastFlushedSeq = Math.max(lastFlushedSeq, Number(event.seq || 0));
      const ad = event.data;
      const aKey = `advisor-${event.id ?? event.seq}`;
      const advState = advisorData || state.advisor;
      const advList = advState?.proposals || [];
      const liveProp = ad.proposalId ? advList.find(p => p && p.id === ad.proposalId) : null;
      const isApplied = liveProp?.status === 'applied';
      const applyLabel = ad.kind === 'framework_idea' ? 'Copy brief' : 'Apply 1-click';
      const applyBtnHtml = isApplied
        ? '<span class="import-done-pill advisor-status-applied">Applied ✓</span>'
        : ad.proposalId && (!advState || liveProp)
          ? `<button type="button" class="button button-primary svc-action-btn" data-advisor-apply-inline="${escapeHTML(ad.proposalId)}" ${advisorBusy ? 'disabled' : ''}>${applyLabel}</button>`
          : '<span class="field-help">Dismissed</span>';
      messages.push(`<details class="overseer-receipt advisor-interject-receipt" data-disclosure="${escapeHTML(aKey)}" ${openDetails.has(aKey) ? 'open' : ''}><summary><span aria-hidden="true">✦</span><span class="overseer-receipt-title">Overseer Advisor · ${escapeHTML(ad.title)}</span><span>${escapeHTML(ad.kind || 'suggestion')} · ${escapeHTML(ad.impact || 'medium')}</span></summary><div class="overseer-receipt-body"><p class="overseer-receipt-guidance">${escapeHTML(ad.rationale || '')}</p><div class="advisor-interject-actions">${applyBtnHtml}<button type="button" class="button button-quiet svc-action-btn" data-advisor-open-panel>Review all in Settings →</button></div></div></details>`);
    } else if (['overseer.advised', 'overseer.audited', 'overseer.coached', 'overseer.judged', 'hypertuner.selected', 'providers.updated', 'permission.auto_approved', 'memory.auto_learned', 'routing.retry_scheduled', 'routing.strategy_changed', 'routing.profile_changed', 'routing.reframe_retry', 'model.switched', 'owner.refusal_reported', 'hook.blocked'].includes(event.type)) {
      // Unify recoveries, model switches, and routing steps inside the single chronological Run-Log spine
      // instead of flushing and spawning separate jumping banners mid-conversation.
      work.push(event);
    } else if (event.type === 'skill.created') {
      if (inActiveTurn(evIdx)) { work.push(event); continue; }
      flush();
      lastFlushedSeq = Math.max(lastFlushedSeq, Number(event.seq || 0));
      const description = eventDescription(event);
      messages.push(`<div class="recovery-event"><span aria-hidden="true">✦</span><span><strong>${escapeHTML(description[0])}</strong> ${escapeHTML(description[3])}</span></div>`);
    } else work.push(event);
  }
  // When the task is actively running, keep the trailing work inside the unified Live Work Rail
  // instead of rendering a duplicate floating "18 tools used" box right above it!
  if (!ACTIVE.has(task.status)) flush();
  if (typeof renderConversationQueue === 'function') messages.push(renderConversationQueue(task, openDetails));
  const visiblePartial = task.outcome?.kind === 'partial' && conversationEvents.findLast(e => e.type === 'model.response' && !e.data?.superseded)?.data?.replyOutcome?.kind === 'partial';
  const inlineDecision = task.pendingApproval || task.pendingQuestion || (task.status === 'waiting_input' && needsOwnerReview(task));
  if (task.finishWarning && ['waiting_input', 'completed'].includes(task.status)) messages.push(conversationMessage({ role: 'system', text: task.finishWarning, time: task.updatedAt, key: `finish-warning-${task.id}` }, openDetails));
  if (task.blocker?.message && !inlineDecision && !visiblePartial && !ACTIVE.has(task.status) && !TERMINAL.has(task.status)) messages.push(conversationMessage({ role: 'system', text: task.outcome ? `${task.outcome.label}\n\n${task.outcome.detail}` : task.blocker.message, raw: task.outcome ? task.blocker : null, time: task.updatedAt, key: `blocker-${task.id}` }, openDetails));
  if (ACTIVE.has(task.status)) {
    const lastUserIdx = events.findLastIndex(e => ['user.message', 'user.messages.applied', 'conversation.rewound'].includes(e.type));
    const lastUserSeq = lastUserIdx >= 0 ? Number(events[lastUserIdx]?.seq || 0) : 0;
    const minRailSeq = Math.max(lastUserSeq, lastFlushedSeq);
    const fullTurnEvents = lastUserIdx >= 0 ? events.slice(lastUserIdx + 1) : events;
    const turnSlice = fullTurnEvents.filter(e => Number(e.seq || 0) > minRailSeq);

    const recent = [...fullTurnEvents].reverse().find(e => ['model.request', 'tool.started', 'evaluation.started', 'routing.auto_continued'].includes(e.type));
    const activeProvLabel = providerById(task.providerId)?.label || task.providerId || '';
    const phase = task.answerRace
      ? (events.findLast(e => e.type === 'race.dispatched')?.data.stage === 'grade' ? 'Grading parallel drafts' : `Drafting with ${task.answerRace.models?.length || 2} Conclave writers`)
      : task.status === 'verifying'
        ? 'Verifying changes & tests'
        : streamToolName
          ? toolPhaseLabel(streamToolName, streamToolArgs).replace(/…$/, '')
          : streamTaskId === task.id && typeof streamDraftTool === 'object' && streamDraftTool?.name
            ? (typeof formatDraftToolPhase === 'function' ? formatDraftToolPhase(streamDraftTool) : `Preparing ${streamDraftTool.name}`)
            : streamTaskId === task.id && streamText
            ? 'Responding'
            : streamTaskId === task.id && streamThinkingActive
              ? 'Thinking'
              : recent?.type === 'routing.auto_continued'
                ? 'Continuing output'
                : recent?.type === 'tool.started'
                  ? toolPhaseLabel(recent.data?.name || 'tool', lookupOperationArgs(recent.data)).replace(/…$/, '')
                  : recent?.type === 'routing.retry_scheduled' && recent.data?.reason === 'Waiting for the connection'
                    ? 'Waiting for the model server'
                  : task.status === 'recovering'
                    ? `Recovering${activeProvLabel ? ` · ${activeProvLabel}` : ''}`
                    : 'Thinking';

    // Note: pinned #todo-strip right above the composer already displays Plan progress; keep Live Rail focused on steps.
    const planHtml = '';

    const completedWorkerIds = new Set(events.filter(e => (e.type === 'subagent.completed' || e.type === 'conclave.worker_paused') && e.data?.workerId).map(e => e.data.workerId));
    const runningSidecars = events.filter(e => e.type === 'subagent.started' && e.data?.workerId && !completedWorkerIds.has(e.data.workerId));
    const lastEvalCompletedSeq = turnSlice.reduce((m, e) => e.type === 'evaluation.completed' ? Math.max(m, Number(e.seq || 0)) : m, 0);
    const allTurnSteps = turnSlice.filter(e => {
      if (e.type === 'evaluation.started') return Number(e.seq || 0) > lastEvalCompletedSeq;
      return [
        'tool.completed', 'tool.failed', 'evaluation.completed', 'model.switched',
        'recovery.started', 'recovery.attempt', 'routing.reframe_retry', 'routing.strategy_changed',
        'routing.retry_scheduled', 'overseer.advised', 'overseer.coached', 'overseer.audited', 'overseer.judged', 'owner.refusal_reported',
        'hook.blocked', 'subagent.completed'
      ].includes(e.type);
    });
    const finishedOpIds = new Set(
      turnSlice
        .filter(e => e.type === 'tool.completed' || e.type === 'tool.failed')
        .map(e => e.data?.operationId || e.data?.callId)
        .filter(Boolean)
    );
    const lastToolDoneSeq = turnSlice.reduce((m, e) => (e.type === 'tool.completed' || e.type === 'tool.failed') ? Math.max(m, Number(e.seq || 0)) : m, 0);
    const activeStarted = turnSlice.filter(e => {
      if (e.type !== 'tool.started') return false;
      const opId = e.data?.operationId || e.data?.callId;
      if (opId) return !finishedOpIds.has(opId);
      return Number(e.seq || 0) > lastToolDoneSeq;
    });
    const combinedSteps = [...allTurnSteps, ...runningSidecars, ...activeStarted]
      .sort((a, b) => Number(a?.seq || 0) - Number(b?.seq || 0));
    const renderRailStep = (ev) => {
      const s = humanizeToolStep(ev);
      const isRun = ev.type.endsWith('.started') && ev.type !== 'recovery.started';
      const stepKey = `step-${ev.id ?? ev.seq}`;
      const [dotCls, dotSym] = stepIndicator(s, isRun);
      return `<details class="live-rail-step ${dotCls}" data-disclosure="${escapeHTML(stepKey)}" ${openDetails.has(stepKey) ? 'open' : ''}><summary class="live-rail-row"><span class="live-rail-dot ${dotCls}" aria-hidden="true">${dotSym}</span><span class="live-rail-verb">${escapeHTML(s.verb)}</span><span class="live-rail-target" title="${escapeHTML(s.target)}">${escapeHTML(s.target)}</span>${s.badge ? `<span class="live-rail-badge kind-${escapeHTML(s.badgeKind)}">${escapeHTML(s.badge)}</span>` : ''}</summary><pre class="live-rail-peek" tabindex="0" role="region" aria-label="Step details">${escapeHTML(pretty(ev.data ?? {}))}</pre></details>`;
    };
    const liveRecoveryCount = combinedSteps.filter(e => ['recovery.started', 'model.switched', 'routing.reframe_retry', 'owner.refusal_reported'].includes(e.type)).length;
    const recoveryChipHtml = liveRecoveryCount
      ? `<span class="live-rail-recovery-chip" title="GODMODƎ adaptive recovery handled ${liveRecoveryCount} ${liveRecoveryCount === 1 ? 'transition' : 'transitions'}">↻ ${liveRecoveryCount}</span>`
      : '';
    // Chronological Calm Spine: collapsed by default to keep compressed/long chats clean and scroll-smooth;
    // users can 1-click the steps pill to expand or collapse, with state preserved across live updates.
    const liveSpineKey = `live-spine:${task.id}`;
    const liveSpineExpanded = Boolean(window.__g0dLiveSpineOpen?.has(liveSpineKey));
    const latestStepSummary = combinedSteps.length ? humanizeToolStep(combinedSteps[combinedSteps.length - 1]) : null;
    const latestStepInline = !liveSpineExpanded && latestStepSummary
      ? `<span class="live-rail-latest-step" title="${escapeHTML(`${latestStepSummary.verb} ${latestStepSummary.target}`)}">· ${escapeHTML(latestStepSummary.verb)} ${escapeHTML(latestStepSummary.target)}</span>`
      : '';
    const trailHtml = combinedSteps.length
      ? `<div class="live-rail-list live-spine-list${liveSpineExpanded ? '' : ' is-collapsed'}" role="log" aria-label="Chronological activity steps">${combinedSteps.map(renderRailStep).join('')}</div>`
      : '';

    const thoughtTickerHtml = '';

    // Inline Parallel Subagent Pills & Live Worker Peek right inside active timeline (scoped strictly to current turn)
    const activeTurnWorkerEvents = conversationEvents[activeTurnStartIdx]?.type === 'user.message'
      ? conversationEvents.slice(activeTurnStartIdx + 1)
      : turnSlice;
    const workerMap = new Map();
    for (const ev of activeTurnWorkerEvents) {
      if (ev.type === 'subagent.started' && ev.data) {
        const wid = String(ev.data.workerId || ev.id || ev.seq);
        workerMap.set(wid, {
          id: wid,
          role: ev.data.role || 'explore',
          providerId: ev.data.providerId || (ev.data.conclaveRunId ? '' : task.providerId) || '',
          prompt: String(ev.data.prompt || '').trim(),
          status: 'running',
          progress: 'Working…',
          calls: 0,
          durationMs: 0,
          summary: '',
        });
      } else if (ev.type === 'subagent.progress' && ev.data) {
        const wid = String(ev.data.workerId || '');
        const w = workerMap.get(wid);
        if (w) {
          if (ev.data.providerId) w.providerId = ev.data.providerId;
          w.progress = String(ev.data.message || ev.data.tool || ev.data.status || w.progress).slice(0, 140);
          if (Number.isFinite(ev.data.calls)) w.calls = ev.data.calls;
        }
      } else if (ev.type === 'conclave.worker_paused' && ev.data) {
        workerMap.delete(ev.data.workerId);
      } else if (ev.type === 'subagent.completed' && ev.data) {
        const wid = String(ev.data.workerId || ev.id || ev.seq);
        const w = workerMap.get(wid) || {
          id: wid,
          role: ev.data.role || 'explore',
          providerId: ev.data.providerId || '',
          prompt: '',
          calls: 0,
          durationMs: 0,
          summary: '',
        };
        w.status = ev.data.ok === false ? 'err' : 'ok';
        w.providerId = ev.data.providerId || w.providerId;
        w.calls = ev.data.calls || w.calls;
        w.durationMs = ev.data.durationMs || 0;
        w.summary = String(ev.data.summary || workerErrorText(ev.data.error)).trim();
        w.progress = w.status === 'ok'
          ? `${w.calls || 1} call${w.calls === 1 ? '' : 's'} · ${duration(w.durationMs)}`
          : (workerErrorText(ev.data.error) || 'Exited');
        workerMap.set(wid, w);
      }
    }
    const turnWorkers = [...workerMap.values()];
    let workersHtml = '';
    if (turnWorkers.length) {
      const activeWorkers = turnWorkers.filter(w => w.status === 'running').length;
      const doneWorkers = turnWorkers.length - activeWorkers;
      const workerPills = turnWorkers.map(w => {
        const wKey = `worker-pill-${w.id}`;
        const dotCls = w.status === 'running' ? 'is-running' : (w.status === 'err' ? 'is-err' : 'is-ok');
        const dotSym = w.status === 'running' ? '◐' : (w.status === 'err' ? '!' : '✓');
        const provLabel = w.providerId ? providerById(w.providerId)?.label || w.providerId : (w.status === 'running' ? 'Choosing model' : 'Auto');
        const peekBody = w.summary
          ? formatMessageBody(w.summary, true)
          : `<p class="inline-worker-prompt">${escapeHTML(w.prompt || 'Running parallel research…')}</p>`;
        return `<details class="inline-worker-pill ${dotCls}" data-disclosure="${escapeHTML(wKey)}" ${openDetails.has(wKey) ? 'open' : ''}><summary class="inline-worker-summary"><span class="inline-worker-dot ${dotCls}" aria-hidden="true">${dotSym}</span><span class="subagent-badge">${escapeHTML(w.role)}</span><span class="inline-worker-model">${modelBrandSvg(w.providerId || provLabel, 12)}<span>${escapeHTML(provLabel)}</span></span><span class="inline-worker-status">${escapeHTML(w.progress)}</span></summary><div class="inline-worker-peek">${peekBody}</div></details>`;
      }).join('');
      workersHtml = `<div class="inline-worker-strip" aria-label="Parallel subagent workers"><div class="inline-worker-strip-head"><span class="inline-worker-strip-title"><span aria-hidden="true">⑂</span> Parallel workers · ${activeWorkers ? `${activeWorkers} running` : 'all finished'}${doneWorkers && activeWorkers ? ` · ${doneWorkers} done` : ''}</span><button type="button" class="button button-quiet inline-worker-conclave-btn" data-open-conclave="1">Conclave ↗</button></div><div class="inline-worker-grid">${workerPills}</div></div>`;
    }

    const stepCountChip = combinedSteps.length
      ? `<button type="button" class="live-rail-count live-rail-count-btn" data-toggle-live-spine="${escapeHTML(liveSpineKey)}" aria-expanded="${liveSpineExpanded ? 'true' : 'false'}" title="${liveSpineExpanded ? 'Collapse activity steps' : 'Expand activity steps'}">${combinedSteps.length} ${combinedSteps.length === 1 ? 'step' : 'steps'} <span aria-hidden="true">${liveSpineExpanded ? '▴' : '▾'}</span></button>`
      : '';
    const existingElapsedEl = panel.querySelector('.live-work-elapsed[data-turn-started]');
    const turnAnchorTime = liveTurnAnchor(task, fullTurnEvents, existingElapsedEl);
    const retryAt = Number(task.routing?.pendingRetry?.retryAt) || 0;
    const elapsedLabel = liveClockLabel(turnAnchorTime, retryAt);
    const phaseKind = (phase === 'Thinking' || phase === 'Continuing output') ? 'thinking' : (phase === 'Responding' ? 'responding' : 'tool');
    const isDraftingLive = Boolean(streamTaskId === task.id && typeof streamDraftTool === 'object' && streamDraftTool?.name);
    const watchAttr = isDraftingLive ? ' data-watch-draft="1" title="Click to watch file being written in side view"' : '';
    const watchHintHtml = isDraftingLive ? '<span class="draft-watch-hint">· click to watch</span>' : '';
    const liveCoreHtml = `<div class="live-work-head" data-phase="${phaseKind}"${watchAttr}><span class="spinner" aria-hidden="true"></span><span class="activity-label"><span class="activity-phase-text is-shimmer">${escapeHTML(phase)}</span>${watchHintHtml}${latestStepInline}</span><div class="live-rail-head-right">${recoveryChipHtml}${stepCountChip}<span class="live-work-elapsed" data-retry-at="${retryAt}" data-conversation-turn="${escapeHTML(`${task.id}:${task.contractVersion || 1}`)}" data-turn-started="${escapeHTML(String(turnAnchorTime))}">${escapeHTML(elapsedLabel)}</span><button type="button" class="button button-quiet live-viz-btn" data-open-visualizer="1" aria-label="Visualize live activity" title="Generate a live visual dashboard for what the agent is doing (/visualize)"><span aria-hidden="true">◈</span></button></div></div>${thoughtTickerHtml}${workersHtml}${planHtml}${trailHtml}`;
    messages.__liveCoreHtml = liveCoreHtml;
    messages.__liveActive = true;
  } else if (task.draining) {
    messages.__liveRailHtml = '<div class="conversation-state">Stopping the previous request…</div>';
  }
  if (task.status === 'paused_budget' && !ACTIVE.has(task.status) && !task.draining && Number(task.policy?.maxCalls || 0) < 100000 && !['COST_LIMIT', 'COST_UNKNOWN'].includes(task.blocker?.code)) {
    const extra = Math.min(3000, 100000 - Number(task.policy?.maxCalls || 0));
    messages.__liveRailHtml = (messages.__liveRailHtml || '') + `<div class="report-refusal-bar"><button type="button" class="button button-primary report-refusal-btn" data-action="resume-budget" title="Add ${extra} calls and resume${task.policy?.explicitMaxCalls ? '. Future follow-ups can extend the call limit automatically.' : ''}">▶ Continue (+${extra} calls)${task.policy?.explicitMaxCalls ? ' · Auto-extend' : ''}</button></div>`;
  }
  if (['configuration', 'authentication'].includes(task.outcome?.kind) && RESUMABLE.has(task.status)
      && !task.draining && !inlineDecision && task.status !== 'paused_budget') {
    messages.__liveRailHtml = `<div class="report-refusal-bar" data-connection-task="${escapeHTML(task.id)}"><button type="button" class="button button-secondary" data-model-settings>Model settings</button><button type="button" class="button button-primary" data-action="resume">Retry</button></div>`;
  }
  if (['OUTCOME_UNKNOWN', 'RESTART_RECONCILIATION'].includes(task.blocker?.code)
      && !ACTIVE.has(task.status) && !task.draining && !task.pendingApproval && !task.pendingQuestion) {
    const unresolvedOps = (selectedData?.operations || []).filter(op => !['succeeded', 'failed'].includes(op.status));
    const step = unresolvedOps[0] || null;
    const memoryStep = step?.name === 'memory.save' || step?.name === 'memory.delete';
    const extraCount = Math.max(0, unresolvedOps.length - 1);
    const last = events.findLast(e => e.type === 'tool.completed' && e.data?.result?.ok && !e.data.result.skipped);
    const title = step
      ? (memoryStep || task.blocker?.code === 'RESTART_RECONCILIATION'
        ? (extraCount > 0 ? `${unresolvedOps.length} interrupted steps need review` : 'Interrupted step needs review')
        : (extraCount > 0 ? `${unresolvedOps.length} command outcomes uncertain` : 'Command outcome uncertain'))
      : (last ? `Paused after restart · Last step: ${last.data.name}` : 'Paused after restart');
    const stepTarget = step ? [interruptedStepTarget(step), step.args?.cwd ? `in ${step.args.cwd}` : ''].filter(Boolean).join(' ') : '';
    const badgeText = step ? (extraCount > 0 ? `${step.name} (+${extraCount} more)` : step.name) : 'Paused';
    const explanation = memoryStep
      ? 'This memory change may have finished. Check saved memories before marking the result.'
      : step ? (task.blocker?.code === 'RESTART_RECONCILIATION'
        ? 'The app restarted while this step was running. Confirm whether it finished before resuming.'
        : 'This command timed out or spawned a background process and was stopped. Mark whether it succeeded or failed so you can resume.')
      : 'Confirm the last completed step, then resume when ready.';
    const overseerReady = !memoryStep && Boolean(state?.overseer?.enabled || state?.overseer?.ready);
    const busyAttr = pendingStepReviews.has(task.id) ? ' disabled' : '';
    const choices = step
      ? [
          overseerReady
            ? `<button type="button" class="button button-primary" data-reconcile-overseer="${escapeHTML(task.id)}" data-operation="${escapeHTML(step.id)}"${busyAttr}>✦ Let Overseer decide</button>`
            : '',
          `<button type="button" class="button ${overseerReady ? 'button-secondary' : 'button-primary'}" data-reconcile-unknown="${escapeHTML(task.id)}" data-operation="${escapeHTML(step.id)}" data-resolution="failed"${busyAttr}>Mark failed</button>`,
          `<button type="button" class="button button-secondary" data-reconcile-unknown="${escapeHTML(task.id)}" data-operation="${escapeHTML(step.id)}" data-resolution="succeeded"${busyAttr}>Mark succeeded</button>`,
          extraCount > 0
            ? `<button type="button" class="button button-secondary" data-reconcile-unknown="${escapeHTML(task.id)}" data-operation="" data-resolution="failed"${busyAttr}>Mark all ${unresolvedOps.length} failed</button>`
            : '',
        ].filter(Boolean).join('')
      : '<button type="button" class="button button-primary" data-action="resume">Resume</button>';
    messages.__liveRailHtml = `<section class="restart-review-card" role="region" aria-label="Interrupted step review"><div class="restart-review-head"><strong>${escapeHTML(title)}</strong><span class="restart-review-badge">${escapeHTML(badgeText)}</span></div>${stepTarget ? `<code class="restart-review-target">${escapeHTML(stepTarget)}</code>` : ''}<p class="restart-review-note">${escapeHTML(explanation)}</p><div class="restart-review-actions">${choices}<button type="button" class="button button-quiet" data-tab="activity">Review activity</button></div></section>`;
  }
  const lastReplyEvent = conversationEvents.findLast(e => e.type === 'model.response' && !e.data?.superseded && typeof (e.data?.response?.text || e.data?.text) === 'string');
  if (lastReplyEvent && !ACTIVE.has(task.status) && !task.draining && task.status !== 'cancelled') {
    const deliverableChips = turnPreviewChips(conversationEvents, activeTurnStartIdx, lastReplyEvent);
    if (deliverableChips.length) {
      messages.__liveRailHtml = (messages.__liveRailHtml || '') + `<div class="turn-deliverable-bar" role="group" aria-label="Try what was built">${deliverableChips.join('')}</div>`;
    }
    const replyProv = lastReplyEvent.data?.providerId || task.providerId;
    const replyLabel = providerById(replyProv)?.label || replyProv || 'model';
    const showKeepRolling = task.status === 'waiting_input' && (task.blocker?.code === 'VENICE_OUTPUT_LIMIT' || task.outcome?.kind === 'partial');
    messages.__liveRailHtml = (messages.__liveRailHtml || '') + `<div class="report-refusal-bar">${showKeepRolling ? `<button type="button" class="button button-primary report-refusal-btn" data-continue-output="${escapeHTML(task.id)}" title="Continue seamlessly from where the output stopped">Keep rolling →</button>` : ''}${replyProv ? `<button type="button" class="button button-quiet report-refusal-btn" data-model-pref="pin" data-pref-id="${escapeHTML(replyProv)}" title="Pin ${escapeHTML(replyLabel)} higher in your waterfall">★ Prefer</button><button type="button" class="button button-quiet report-refusal-btn" data-model-pref="demote" data-pref-id="${escapeHTML(replyProv)}" title="Demote ${escapeHTML(replyLabel)} lower in your waterfall">⊘ Demote</button>` : ''}<button type="button" class="button button-quiet report-refusal-btn" data-report-refusal="${escapeHTML(task.id)}" title="Flag the last reply as an over-refusal to trigger G0DM0D3 retry/switch and train local refusal detection">↻ Over-refusal? Retry / Switch</button></div>`;
  }

  const completedReview = task.status === 'completed' && (task.verification?.status === 'pass' || task.completionKind === 'user_accepted');
  if (!task.draining && (task.status === 'waiting_input' || completedReview)) {
    messages.__liveRailHtml = resultSummary(task, conversationEvents.slice(activeTurnStartIdx), selectedData?.diff || []) + (messages.__liveRailHtml || '');
  }

  if (task.shipReceipt) messages.__liveRailHtml = '<section class="ship-card" data-ship-receipt aria-label="GitHub pull request"></section>' + (messages.__liveRailHtml || '');

  // Incremental DOM reconciliation: keep #timeline-history, #timeline-live-rail, and #stream-slot
  // as persistent siblings so historical nodes & active streaming are never torn down on poll ticks.
  let convEl = panel.querySelector(':scope > .conversation');
  let historyEl = convEl?.querySelector(':scope > #timeline-history');
  let liveRailEl = convEl?.querySelector(':scope > #timeline-live-rail');
  let streamSlotEl = convEl?.querySelector(':scope > #stream-slot');
  const sameTaskShell = Boolean(convEl && historyEl && liveRailEl && streamSlotEl && convEl.dataset.taskId === task.id);
  if (!sameTaskShell) {
    panel.innerHTML = `<div class="conversation" data-task-id="${escapeHTML(task.id)}"><div id="timeline-history"></div><div id="timeline-live-rail"></div><div id="stream-slot"></div></div>`;
    convEl = panel.querySelector(':scope > .conversation');
    historyEl = convEl.querySelector(':scope > #timeline-history');
    liveRailEl = convEl.querySelector(':scope > #timeline-live-rail');
    streamSlotEl = convEl.querySelector(':scope > #stream-slot');
  }

  const quickHash = str => {
    let h = 2166136261;
    for (let i = 0; i < str.length; i++) { h ^= str.charCodeAt(i); h = Math.imul(h, 16777619); }
    return `${str.length}:${(h >>> 0).toString(36)}`;
  };
  const renderedMessages = messages.filter(m => typeof m === 'string' && m.trim().length > 0);
  const knownFiles = new Set((selectedData?.files || []).map(f => f.path));
  for (const ev of (selectedData?.events || [])) {
    if (ev?.type === 'tool.completed' && ev.data) {
      const r = ev.data.result || {};
      const a = ev.data.args || {};
      for (const p of [r.path, r.pdfPath, r.previewPath, r.artifactPath, r.entry, a.path, a.outputPath]) {
        if (typeof p === 'string' && p.trim()) knownFiles.add(p.trim().replace(/^\.\//, ''));
      }
    }
  }
  const filesSig = knownFiles.size ? `${knownFiles.size}` : '0';
  const isPlanReview = Boolean(task.planMode === true && task.blocker?.code === 'PLAN_READY' && !ACTIVE.has(task.status) && !TERMINAL.has(task.status) && !task.draining);
  let lastAssistantIdx = -1;
  if (isPlanReview) {
    for (let j = renderedMessages.length - 1; j >= 0; j--) {
      if (renderedMessages[j].includes('message-assistant')) {
        lastAssistantIdx = j;
        break;
      }
    }
  }
  const enhanceMessageNode = (node, isPlanCard = false) => {
    if (!node || node.nodeType !== 1) return;
    if (isPlanCard && node.classList.contains('message-assistant')) {
      node.classList.add('is-plan-card');
      const bodyEl = node.querySelector('.message-body');
      if (bodyEl && !bodyEl.querySelector(':scope > .plan-card-badge')) {
        const badge = document.createElement('div');
        badge.className = 'plan-card-badge';
        badge.innerHTML = '<span class="plan-card-badge-dot" aria-hidden="true">◈</span><span>Implementation Plan — hover any step to leave a note</span>';
        bodyEl.prepend(badge);
        const candidates = bodyEl.querySelectorAll('li, h2, h3, h4');
        let added = 0;
        for (const el of candidates) {
          if (added >= 40) break;
          if (el.closest('pre, code, .plan-card-badge, .message-code-block')) continue;
          const rawLine = (el.textContent || '').replace(/\s+/g, ' ').trim();
          if (rawLine.length < 8) continue;
          el.classList.add('plan-review-line');
          const snippet = rawLine.slice(0, 88) + (rawLine.length > 88 ? '…' : '');
          const noteBtn = document.createElement('button');
          noteBtn.type = 'button';
          noteBtn.className = 'plan-comment-btn';
          noteBtn.dataset.planComment = snippet;
          noteBtn.setAttribute('aria-label', `Add note on: ${snippet}`);
          noteBtn.textContent = '+ Note';
          el.appendChild(noteBtn);
          added++;
        }
      }
    }
    if (codeBlockStates.size || codeBlockWrapStates.size) {
      const msgEls = node.matches?.('.message[data-message]') ? [node] : [...node.querySelectorAll('.message[data-message]')];
      msgEls.forEach(msgEl => {
        const mKey = msgEl.dataset.message;
        msgEl.querySelectorAll('.message-code-block').forEach((blk, idx) => {
          const key = `${mKey}::${idx}`;
          if (codeBlockStates.has(key)) {
            const shouldCollapse = codeBlockStates.get(key);
            blk.classList.toggle('is-collapsed', shouldCollapse);
            const btn = blk.querySelector('[data-collapse-code]');
            if (btn) {
              btn.setAttribute('aria-expanded', String(!shouldCollapse));
              btn.textContent = shouldCollapse ? 'Expand' : 'Collapse';
            }
          }
          if (codeBlockWrapStates.get(key)) {
            const pre = blk.querySelector('pre.message-code');
            const wrapBtn = blk.querySelector('[data-wrap-code]');
            pre?.classList.add('is-wrapped');
            if (wrapBtn) {
              wrapBtn.setAttribute('aria-pressed', 'true');
              wrapBtn.classList.add('is-active');
            }
          }
        });
      });
    }
    if (knownFiles.size) {
      const knownList = [...knownFiles];
      const resolveKnownFile = (candidate) => {
        if (!candidate) return null;
        const clean = String(candidate).replace(/^\.\//, '');
        if (knownFiles.has(clean)) return clean;
        const noAt = clean.replace(/^@/, '');
        if (knownFiles.has(noAt)) return noAt;
        if (knownFiles.has(`@${noAt}`)) return `@${noAt}`;
        if (knownFiles.has(`@artifacts/${noAt}`)) return `@artifacts/${noAt}`;
        if (knownFiles.has(`artifacts/${noAt}`)) return `artifacts/${noAt}`;
        const base = noAt.split('/').pop();
        if (base && base.includes('.')) {
          const tailMatches = knownList.filter(p => p === base || p.endsWith(`/${base}`));
          if (tailMatches.length === 1) return tailMatches[0];
        }
        return null;
      };
      const isPreviewableExt = (p) => /\.(?:html?|svg|pdf|png|jpe?g|webp|gif|md|markdown)$/i.test(String(p || ''));
      const makeFileLinkBtn = (label, basePath, lineNum) => {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'inline-file-link';
        btn.dataset.openWorkspaceFile = basePath;
        if (Number.isInteger(lineNum) && lineNum > 0) btn.dataset.openWorkspaceLine = String(lineNum);
        btn.title = lineNum ? `Open ${basePath} at line ${lineNum} in Files` : (isPreviewableExt(basePath) ? `Open ${basePath} in Live Preview` : `Open ${basePath} in Files`);
        btn.textContent = label;
        return btn;
      };
      node.querySelectorAll('.message-assistant .message-body :not(pre) > code').forEach(codeEl => {
        if (codeEl.closest('button, a')) return;
        const raw = codeEl.textContent.trim();
        const cleaned = raw.replace(/^\.\//, '');
        const lineMatch = /:L?(\d+)(?:[-–]L?\d+)?$/.exec(cleaned);
        const basePath = cleaned.replace(/:L?\d+(?:[-–]L?\d+)?$/, '');
        const resolved = resolveKnownFile(basePath);
        if (resolved) {
          codeEl.replaceWith(makeFileLinkBtn(raw, resolved, lineMatch ? Number(lineMatch[1]) : null));
        }
      });
      const walker = document.createTreeWalker(node, NodeFilter.SHOW_TEXT, {
        acceptNode(tn) {
          if (!tn.nodeValue || (!tn.nodeValue.includes('@') && !tn.nodeValue.includes('/') && !tn.nodeValue.includes('.'))) return NodeFilter.FILTER_REJECT;
          const p = tn.parentElement;
          if (!p || !p.closest('.message-body') || p.closest('pre, code, button, a, summary')) return NodeFilter.FILTER_REJECT;
          return NodeFilter.FILTER_ACCEPT;
        }
      });
      const textNodes = [];
      while (walker.nextNode()) textNodes.push(walker.currentNode);
      const fileRefRe = /(^|[\s([{"'])(@(?:\.\/)?[A-Za-z0-9._/@-]+?|(?:(?:\.\/)?[A-Za-z0-9._-]+\/)+[A-Za-z0-9._-]+|[A-Za-z0-9._-]+\.(?:mjs|cjs|js|ts|tsx|jsx|py|rs|go|swift|c|cpp|h|hpp|java|rb|sh|css|html|json|yaml|yml|toml|md|sql|svg|pdf|png|jpg|jpeg|webp|gif))(?::L?(\d+)(?:[-–]L?\d+)?)?(?=$|[\s.,:;!?)\]}'"])/g;
      for (const tn of textNodes) {
        const text = tn.nodeValue;
        let last = 0, m, changed = false;
        const frag = document.createDocumentFragment();
        while ((m = fileRefRe.exec(text)) !== null) {
          const prefix = m[1];
          const rawRef = m[2];
          const resolved = rawRef.startsWith('@')
            ? (resolveKnownFile(rawRef) || resolveKnownFile(rawRef.slice(1)))
            : resolveKnownFile(rawRef);
          if (!resolved) continue;
          changed = true;
          const start = m.index + prefix.length;
          if (start > last) frag.append(text.slice(last, start));
          const basePath = resolved;
          const tokenLabel = m[0].slice(prefix.length);
          frag.append(makeFileLinkBtn(tokenLabel, basePath, m[3] ? Number(m[3]) : null));
          last = m.index + m[0].length;
        }
        if (changed) {
          if (last < text.length) frag.append(text.slice(last));
          tn.replaceWith(frag);
        }
      }
    }
  };

  // Keyed reconciliation by tlHash: when older messages slide off the top of the 200-event window,
  // surviving message DOM nodes are reused in-place (preserving selection, <details> state, and scroll anchor)
  // instead of tearing down and rebuilding every node on index shift.
  const existingPool = new Map();
  for (const child of [...historyEl.children]) {
    const h = child.dataset.tlHash;
    if (h) {
      let q = existingPool.get(h);
      if (!q) { q = []; existingPool.set(h, q); }
      q.push(child);
    }
  }
  const desiredNodes = [];
  const reusedSet = new Set();
  for (let i = 0; i < renderedMessages.length; i++) {
    const html = renderedMessages[i];
    const isPlanCard = isPlanReview && i === lastAssistantIdx;
    const hash = `${isPlanCard ? 'P' : 'N'}:${quickHash(html)}`;
    const q = existingPool.get(hash);
    const reused = q?.length ? q.shift() : null;
    if (reused) {
      reusedSet.add(reused);
      if (reused.dataset.tlFilesSig !== filesSig) {
        reused.dataset.tlFilesSig = filesSig;
        if (knownFiles.size) enhanceMessageNode(reused, isPlanCard);
      }
      desiredNodes.push(reused);
      continue;
    }
    const tpl = document.createElement('template');
    tpl.innerHTML = html.trim();
    const nextNode = tpl.content.firstElementChild;
    if (!nextNode) continue;
    nextNode.dataset.tlHash = hash;
    nextNode.dataset.tlFilesSig = filesSig;
    enhanceMessageNode(nextNode, isPlanCard);
    desiredNodes.push(nextNode);
  }
  const prevHistoryHeight = historyEl.offsetHeight;
  if (historyEl.style && prevHistoryHeight > 0) historyEl.style.minHeight = `${prevHistoryHeight}px`;
  if (typeof historyEl.insertBefore === 'function') {
    for (const child of [...historyEl.children]) {
      if (!reusedSet.has(child)) child.remove();
    }
    for (let i = 0; i < desiredNodes.length; i++) {
      const node = desiredNodes[i];
      const cur = historyEl.children[i];
      if (cur !== node) historyEl.insertBefore(node, cur || null);
    }
  } else if (typeof historyEl.replaceChildren === 'function') {
    historyEl.replaceChildren(...desiredNodes);
  } else {
    historyEl.textContent = '';
    for (const node of desiredNodes) historyEl.appendChild(node);
  }
  if (historyEl.style) historyEl.style.minHeight = '';

  if (messages.__liveActive) {
    let railSection = liveRailEl.querySelector(':scope > section.live-work-rail');
    let coreEl = railSection?.querySelector(':scope > #live-rail-core');
    let reasonEl = railSection?.querySelector(':scope > #live-rail-reasoning');
    if (!railSection || !coreEl || !reasonEl) {
      liveRailEl.innerHTML = '<section class="live-work-rail" aria-label="Active agent progress"><div id="live-rail-core"></div><div id="live-rail-reasoning"></div></section>';
      liveRailEl.dataset.tlHash = '';
      railSection = liveRailEl.querySelector(':scope > section.live-work-rail');
      coreEl = railSection.querySelector(':scope > #live-rail-core');
      reasonEl = railSection.querySelector(':scope > #live-rail-reasoning');
    }
    const nextCoreHtml = messages.__liveCoreHtml || '';
    // Ignore the 1s ticking .live-work-elapsed clock in coreHash so #live-rail-core
    // never tears down inner <pre> scroll or text selection on poll ticks!
    const stableCoreStr = nextCoreHtml.replace(/(<span class="live-work-elapsed"[^>]*>)[^<]*/g, '$1');
    const coreHash = quickHash(stableCoreStr);
    if (coreEl.dataset.tlHash !== coreHash) {
      const prevSpine = coreEl.querySelector('.live-spine-list');
      const prevAtBottom = !prevSpine || (prevSpine.scrollHeight - prevSpine.scrollTop - prevSpine.clientHeight < 24);
      const prevScrollTop = prevSpine ? prevSpine.scrollTop : 0;
      const prevHeight = coreEl.offsetHeight;
      if (coreEl.style && prevHeight > 0) coreEl.style.minHeight = `${prevHeight}px`;
      coreEl.dataset.tlHash = coreHash;
      coreEl.innerHTML = nextCoreHtml;
      if (coreEl.style) coreEl.style.minHeight = '';
      const nextSpine = coreEl.querySelector('.live-spine-list');
      if (nextSpine) {
        if (prevAtBottom) nextSpine.scrollTop = nextSpine.scrollHeight;
        else nextSpine.scrollTop = prevScrollTop;
      }
    } else {
      const elapsedMatch = nextCoreHtml.match(/<span class="live-work-elapsed"[^>]*>([^<]*)<\/span>/);
      const elSpan = coreEl.querySelector('.live-work-elapsed');
      if (elapsedMatch && elSpan && elSpan.textContent !== elapsedMatch[1]) {
        elSpan.textContent = elapsedMatch[1];
      }
    }
  } else {
    const nextLiveHtml = messages.__liveRailHtml || '';
    const liveHash = quickHash(nextLiveHtml);
    if (liveRailEl.dataset.tlHash !== liveHash || liveRailEl.querySelector(':scope > section.live-work-rail')) {
      const prevLiveHeight = liveRailEl.offsetHeight;
      if (liveRailEl.style && prevLiveHeight > 0) liveRailEl.style.minHeight = `${prevLiveHeight}px`;
      liveRailEl.dataset.tlHash = liveHash;
      liveRailEl.innerHTML = nextLiveHtml;
      if (liveRailEl.style) liveRailEl.style.minHeight = '';
    }
  }

  window.ShipReview?.sync(task, liveRailEl.querySelector('[data-ship-receipt]'));
  const isStreamingThisTask = Boolean(ACTIVE.has(task.status) && streamTaskId === task.id && (streamText || streamThinking));
  if (!isStreamingThisTask) {
    const reasonEl = liveRailEl.querySelector('#live-rail-reasoning');
    if (reasonEl && reasonEl.innerHTML) reasonEl.textContent = '';
    if (streamSlotEl.innerHTML) streamSlotEl.textContent = '';
  } else {
    updateLiveStreamSlot();
  }
}

/** Every line of both versions in order, as equal, added or removed. Null when there is too much to compare. */
function lineOperations(beforeText, afterText) {
  const a = beforeText.split('\n'), b = afterText.split('\n');
  // Comparing every line with every line is too slow for a large file. Skip what is the same at the start and the end.
  const head = [], tail = [];
  if (a.length * b.length > 800000) {
    let start = 0, end = 0;
    while (start < a.length && start < b.length && a[start] === b[start]) start++;
    while (end < a.length - start && end < b.length - start && a[a.length - 1 - end] === b[b.length - 1 - end]) end++;
    for (let k = 0; k < start; k++) head.push({ type: 'equal', text: a[k], oldLine: k + 1, newLine: k + 1 });
    for (let k = end; k > 0; k--) tail.push({ type: 'equal', text: a[a.length - k], oldLine: a.length - k + 1, newLine: b.length - k + 1 });
    a.splice(a.length - end, end); a.splice(0, start); b.splice(b.length - end, end); b.splice(0, start);
    if (a.length * b.length > 800000) return null;
  }
  const m = a.length, n = b.length, skipped = head.length;
  const dp = new Uint16Array((m + 1) * (n + 1));
  for (let i = m - 1; i >= 0; i--)
    for (let j = n - 1; j >= 0; j--)
      dp[i * (n + 1) + j] = a[i] === b[j] ? dp[(i + 1) * (n + 1) + j + 1] + 1 : Math.max(dp[(i + 1) * (n + 1) + j], dp[i * (n + 1) + j + 1]);
  const ops = head;
  let i = 0, j = 0;
  while (i < m || j < n) {
    if (i < m && j < n && a[i] === b[j]) { ops.push({ type: 'equal', text: a[i], oldLine: skipped + i + 1, newLine: skipped + j + 1 }); i++; j++; }
    else if (j < n && (i >= m || dp[i * (n + 1) + j + 1] >= dp[(i + 1) * (n + 1) + j])) { ops.push({ type: 'add', text: b[j], newLine: skipped + j + 1 }); j++; }
    else { ops.push({ type: 'remove', text: a[i], oldLine: skipped + i + 1 }); i++; }
  }
  for (const line of tail) ops.push(line);
  return ops;
}

function computeHunks(beforeText, afterText, context = 3) {
  if (beforeText == null && afterText == null) return [];
  // The break after the last line ends that line. It is not one more line.
  const whole = text => text.replace(/\n$/, '').split('\n');
  if (beforeText == null) return [{ oldStart: 0, newStart: afterText ? 1 : 0, changedAt: 1, lines: afterText ? whole(afterText).map((t, i) => ({ type: 'add', text: t, newLine: i + 1 })) : [] }];
  if (afterText == null) return [{ oldStart: beforeText ? 1 : 0, newStart: 0, changedAt: 1, lines: beforeText ? whole(beforeText).map((t, i) => ({ type: 'remove', text: t, oldLine: i + 1 })) : [] }];
  const ops = lineOperations(beforeText, afterText);
  if (!ops) return null;
  const hunks = [];
  let hi = -1, lastChange = -1;
  for (let k = 0; k < ops.length; k++) {
    if (ops[k].type !== 'equal') {
      if (hi < 0 || k - lastChange > context * 2 + 1) {
        hunks.push({ lines: [], oldStart: 0, newStart: 0, changedAt: ops[k].newLine || (ops[k - 1]?.newLine ?? 1) });
        hi = hunks.length - 1;
        for (let c = Math.max(0, k - context); c < k; c++) hunks[hi].lines.push(ops[c]);
      } else { for (let c = lastChange + 1; c < k; c++) hunks[hi].lines.push(ops[c]); }
      hunks[hi].lines.push(ops[k]);
      lastChange = k;
    }
  }
  for (const hunk of hunks) {
    const li = hunk.lines.at(-1);
    const afterIdx = ops.indexOf(li);
    for (let c = afterIdx + 1; c < Math.min(ops.length, afterIdx + 1 + context); c++) if (ops[c].type === 'equal') hunk.lines.push(ops[c]); else break;
    const end = hunk.lines.at(-1);
    if (end.type === 'equal' && end.text === '' && end === ops.at(-1)) hunk.lines.pop();
    // As in every patch: the header names the first line shown on each side, or the line before when that side has none.
    const first = ops.indexOf(hunk.lines[0]), before = side => ops.slice(0, first).findLast(op => op[side])?.[side] ?? 0;
    hunk.oldStart = hunk.lines.find(line => line.oldLine)?.oldLine ?? before('oldLine');
    hunk.newStart = hunk.lines.find(line => line.newLine)?.newLine ?? before('newLine');
  }
  return hunks;
}

function reconstructFileWithHunkAction(beforeText, afterText, targetHunkIndex, action) {
  const hunks = computeHunks(beforeText, afterText);
  if (!hunks || targetHunkIndex < 0 || targetHunkIndex >= hunks.length) return null;
  const ops = lineOperations(beforeText, afterText);
  const hunkLineSets = [];
  let hi = -1, lastChange = -1;
  for (let k = 0; k < ops.length; k++) {
    if (ops[k].type !== 'equal') {
      if (hi < 0 || k - lastChange > 7) { hunkLineSets.push(new Set()); hi = hunkLineSets.length - 1; }
      hunkLineSets[hi].add(k);
      lastChange = k;
    }
  }
  const targetSet = hunkLineSets[targetHunkIndex] || new Set();
  const result = [];
  for (let k = 0; k < ops.length; k++) {
    const inTarget = targetSet.has(k);
    if (ops[k].type === 'equal') { result.push(ops[k].text); }
    else if (ops[k].type === 'add') {
      if (inTarget) { if (action === 'accept') result.push(ops[k].text); }
      else result.push(ops[k].text);
    } else {
      if (inTarget) { if (action === 'reject') result.push(ops[k].text); }
    }
  }
  return result.join('\n');
}

let diffViewMode = 'unified';
try { const savedDiffMode = localStorage.getItem('g0dc0d3.diffViewMode'); if (savedDiffMode === 'split' || savedDiffMode === 'unified') diffViewMode = savedDiffMode; } catch {}
let diffCommentTarget = null;

function diffLanguageForPath(filePath) {
  const base = String(filePath || '').split('/').pop().toLowerCase();
  if (base === 'dockerfile') return 'dockerfile';
  if (base === 'makefile') return 'makefile';
  if (base === 'cmakelists.txt') return 'cmake';
  if (base.startsWith('.env')) return 'env';
  const ext = base.includes('.') ? base.split('.').pop() : '';
  return typeof normalizeCodeLanguage === 'function' ? normalizeCodeLanguage(ext) : ext;
}

function computeIntralineDiff(oldText, newText) {
  if (oldText == null || newText == null || oldText === newText) return null;
  if (oldText.length > 600 || newText.length > 600) return null;
  const tok = s => s.match(/\w+|\s+|[^\w\s]+/g) || [];
  const a = tok(oldText), b = tok(newText);
  if (a.length * b.length > 16000) return null;
  const m = a.length, n = b.length;
  const dp = new Uint16Array((m + 1) * (n + 1));
  for (let i = m - 1; i >= 0; i--) {
    for (let j = n - 1; j >= 0; j--) {
      dp[i * (n + 1) + j] = a[i] === b[j]
        ? dp[(i + 1) * (n + 1) + j + 1] + 1
        : Math.max(dp[(i + 1) * (n + 1) + j], dp[i * (n + 1) + j + 1]);
    }
  }
  let i = 0, j = 0, oldHtml = '', newHtml = '', common = 0;
  while (i < m || j < n) {
    if (i < m && j < n && a[i] === b[j]) {
      const esc = escapeHTML(a[i]);
      oldHtml += esc;
      newHtml += esc;
      common += a[i].length;
      i++; j++;
    } else if (j < n && (i >= m || dp[i * (n + 1) + j + 1] >= dp[(i + 1) * (n + 1) + j])) {
      newHtml += `<mark class="diff-word-add">${escapeHTML(b[j])}</mark>`;
      j++;
    } else {
      oldHtml += `<mark class="diff-word-del">${escapeHTML(a[i])}</mark>`;
      i++;
    }
  }
  if (common < Math.min(oldText.length, newText.length) * 0.2) return null;
  return { oldHtml: oldHtml || ' ', newHtml: newHtml || ' ' };
}

function pairHunkLines(lines) {
  const rows = [];
  for (let i = 0; i < lines.length;) {
    if (lines[i].type === 'equal') {
      rows.push({ kind: 'equal', left: lines[i], right: lines[i] });
      i++;
      continue;
    }
    const dels = [], adds = [];
    while (i < lines.length && lines[i].type !== 'equal') {
      if (lines[i].type === 'remove') dels.push(lines[i]);
      else adds.push(lines[i]);
      i++;
    }
    const count = Math.max(dels.length, adds.length);
    for (let k = 0; k < count; k++) {
      const left = dels[k] || null;
      const right = adds[k] || null;
      const intra = left && right ? computeIntralineDiff(left.text, right.text) : null;
      rows.push({ kind: 'change', left, right, intra });
    }
  }
  return rows;
}

function renderDiffLineCode(text, lang, intraHtml) {
  if (intraHtml) return intraHtml;
  if (typeof highlightCodeLine === 'function' && lang) return highlightCodeLine(text, lang);
  return escapeHTML(text) || ' ';
}

const reviewedHunks = new Set();
function reviewKey(path, index) {
  return JSON.stringify([selectedId, selectedData?.snapshotHash, path, index]);
}

function renderInlineCommentBox(filePath, lineNum, side = 'new') {
  if (!diffCommentTarget || diffCommentTarget.path !== filePath || diffCommentTarget.line !== lineNum) return '';
  if (diffCommentTarget.side && diffCommentTarget.side !== side) return '';
  return `<form class="diff-comment-box" data-diff-comment-form data-comment-path="${escapeHTML(filePath)}" data-comment-line="${lineNum}" autocomplete="off"><label class="diff-comment-ref">${side === 'old' ? 'Before' : 'After'} · L${lineNum}–<input aria-label="Through line" type="number" name="end" min="${lineNum}" value="${lineNum}" required></label><input type="text" class="diff-comment-input" name="note" maxlength="1000" placeholder="Add review feedback for line ${lineNum}…" aria-label="Review comment for ${escapeHTML(filePath)} line ${lineNum}" required><button type="submit" class="button button-primary">Attach note</button><button type="button" class="button button-quiet" data-diff-comment-cancel>Cancel</button></form>`;
}

function renderUnifiedDiff(hunks, file) {
  if (file.binary) return `<div class="diff-empty">Binary file changed${file.beforeBytes != null || file.afterBytes != null ? ` (${file.beforeBytes != null ? `${file.beforeBytes.toLocaleString()} B` : 'new'} → ${file.afterBytes != null ? `${file.afterBytes.toLocaleString()} B` : 'deleted'})` : ''}.</div>`;
  if (!hunks || !hunks.length) return `<div class="diff-empty">No differences</div>`;
  const canEdit = selectedData?.task && !ACTIVE.has(selectedData.task.status) && !selectedData.task.draining;
  const lang = diffLanguageForPath(file.path);
  return hunks.map((hunk, idx) => {
    const oldCount = hunk.lines.filter(l => l.type !== 'add').length;
    const newCount = hunk.lines.filter(l => l.type !== 'remove').length;
    const isReviewed = reviewedHunks.has(reviewKey(file.path, idx));
    const buttons = canEdit && hunks.length > 0 ? `<span class="hunk-actions"><button type="button" class="hunk-btn hunk-accept" data-hunk-index="${idx}" data-hunk-action="accept" data-hunk-path="${escapeHTML(file.path)}" aria-pressed="${isReviewed ? 'true' : 'false'}" title="Mark reviewed" aria-label="Mark reviewed">&#10003;</button><button type="button" class="hunk-btn hunk-reject" data-hunk-index="${idx}" data-hunk-action="reject" data-hunk-path="${escapeHTML(file.path)}" title="Reject this change">&#10005;</button></span>` : '';
    const paired = pairHunkLines(hunk.lines);
    const body = paired.map(row => {
      if (row.kind === 'equal') {
        const line = row.left;
        const lineNum = line.newLine ?? line.oldLine;
        return `<div class="diff-line diff-equal"><span class="diff-ln">${line.oldLine}</span><span class="diff-ln">${line.newLine}</span><button type="button" class="diff-comment-trigger" data-diff-comment data-comment-path="${escapeHTML(file.path)}" data-comment-line="${lineNum}" data-comment-side="new" title="Comment on line ${lineNum}" aria-label="Comment on line ${lineNum}">+</button><span class="diff-prefix"> </span><span class="diff-text hljs">${renderDiffLineCode(line.text, lang, null)}</span></div>${renderInlineCommentBox(file.path, lineNum, 'new')}`;
      }
      let html = '';
      if (row.left) {
        const lineNum = row.left.oldLine;
        html += `<div class="diff-line diff-remove"><span class="diff-ln">${row.left.oldLine}</span><span class="diff-ln"></span><button type="button" class="diff-comment-trigger" data-diff-comment data-comment-path="${escapeHTML(file.path)}" data-comment-line="${lineNum}" data-comment-side="old" title="Comment on line ${lineNum}" aria-label="Comment on line ${lineNum}">+</button><span class="diff-prefix">-</span><span class="diff-text hljs">${renderDiffLineCode(row.left.text, lang, row.intra?.oldHtml)}</span></div>${renderInlineCommentBox(file.path, lineNum, 'old')}`;
      }
      if (row.right) {
        const lineNum = row.right.newLine;
        html += `<div class="diff-line diff-add"><span class="diff-ln"></span><span class="diff-ln">${row.right.newLine}</span><button type="button" class="diff-comment-trigger" data-diff-comment data-comment-path="${escapeHTML(file.path)}" data-comment-line="${lineNum}" data-comment-side="new" title="Comment on line ${lineNum}" aria-label="Comment on line ${lineNum}">+</button><span class="diff-prefix">+</span><span class="diff-text hljs">${renderDiffLineCode(row.right.text, lang, row.intra?.newHtml)}</span></div>${renderInlineCommentBox(file.path, lineNum, 'new')}`;
      }
      return html;
    }).join('');
    return `<div class="diff-hunk${isReviewed ? ' is-reviewed' : ''}"><div class="diff-hunk-header"><span>@@ -${hunk.oldStart},${oldCount} +${hunk.newStart},${newCount} @@</span>${buttons}</div>${body}</div>`;
  }).join('');
}

function renderSplitDiff(hunks, file) {
  if (file.binary) return `<div class="diff-empty">Binary file changed${file.beforeBytes != null || file.afterBytes != null ? ` (${file.beforeBytes != null ? `${file.beforeBytes.toLocaleString()} B` : 'new'} → ${file.afterBytes != null ? `${file.afterBytes.toLocaleString()} B` : 'deleted'})` : ''}.</div>`;
  if (!hunks || !hunks.length) return `<div class="diff-empty">No differences</div>`;
  const canEdit = selectedData?.task && !ACTIVE.has(selectedData.task.status) && !selectedData.task.draining;
  const lang = diffLanguageForPath(file.path);
  return hunks.map((hunk, idx) => {
    const oldCount = hunk.lines.filter(l => l.type !== 'add').length;
    const newCount = hunk.lines.filter(l => l.type !== 'remove').length;
    const isReviewed = reviewedHunks.has(reviewKey(file.path, idx));
    const buttons = canEdit && hunks.length > 0 ? `<span class="hunk-actions"><button type="button" class="hunk-btn hunk-accept" data-hunk-index="${idx}" data-hunk-action="accept" data-hunk-path="${escapeHTML(file.path)}" aria-pressed="${isReviewed ? 'true' : 'false'}" title="Mark reviewed" aria-label="Mark reviewed">&#10003;</button><button type="button" class="hunk-btn hunk-reject" data-hunk-index="${idx}" data-hunk-action="reject" data-hunk-path="${escapeHTML(file.path)}" title="Reject this change">&#10005;</button></span>` : '';
    const rows = pairHunkLines(hunk.lines).map(row => {
      const leftCls = row.left ? (row.kind === 'equal' ? 'diff-equal' : 'diff-remove') : 'diff-pad';
      const rightCls = row.right ? (row.kind === 'equal' ? 'diff-equal' : 'diff-add') : 'diff-pad';
      const leftHtml = row.left ? renderDiffLineCode(row.left.text, lang, row.intra?.oldHtml) : ' ';
      const rightHtml = row.right ? renderDiffLineCode(row.right.text, lang, row.intra?.newHtml) : ' ';
      const commentLine = row.right?.newLine ?? row.left?.oldLine ?? 1;
      const commentSide = row.right ? 'new' : 'old';
      return `<div class="diff-split-row"><div class="diff-split-cell ${leftCls}"><span class="diff-ln">${row.left?.oldLine ?? ''}</span><span class="diff-prefix">${row.left ? (row.kind === 'equal' ? ' ' : '-') : ''}</span><span class="diff-text hljs">${leftHtml}</span></div><div class="diff-split-cell ${rightCls}"><span class="diff-ln">${row.right?.newLine ?? ''}</span><button type="button" class="diff-comment-trigger" data-diff-comment data-comment-path="${escapeHTML(file.path)}" data-comment-line="${commentLine}" data-comment-side="${commentSide}" title="Comment on line ${commentLine}" aria-label="Comment on line ${commentLine}">+</button><span class="diff-prefix">${row.right ? (row.kind === 'equal' ? ' ' : '+') : ''}</span><span class="diff-text hljs">${rightHtml}</span></div></div>${renderInlineCommentBox(file.path, commentLine, commentSide)}`;
    }).join('');
    return `<div class="diff-hunk${isReviewed ? ' is-reviewed' : ''}"><div class="diff-hunk-header"><span>@@ -${hunk.oldStart},${oldCount} +${hunk.newStart},${newCount} @@</span>${buttons}</div><div class="diff-split-table">${rows}</div></div>`;
  }).join('');
}

/** For a file that is not text, both sides are null. Its sizes say whether it existed. */
function changeKind(item) {
  const [before, after] = item.binary && (item.beforeBytes != null || item.afterBytes != null) ? [item.beforeBytes, item.afterBytes] : [item.before, item.after];
  return before == null ? 'Added' : after == null ? 'Deleted' : 'Modified';
}

function diffFileStats(item) {
  const hunks = computeHunks(item.before, item.after);
  if (hunks) {
    const added = hunks.reduce((n, h) => n + h.lines.filter(l => l.type === 'add').length, 0);
    const removed = hunks.reduce((n, h) => n + h.lines.filter(l => l.type === 'remove').length, 0);
    return { hunks, added, removed };
  }
  // Too large to line up. Count the lines that only one side has.
  const left = new Map();
  for (const line of String(item.before ?? '').split('\n')) left.set(line, (left.get(line) || 0) + 1);
  let added = 0;
  for (const line of String(item.after ?? '').split('\n')) { const count = left.get(line) || 0; if (count) left.set(line, count - 1); else added++; }
  return { hunks: null, added, removed: [...left.values()].reduce((sum, count) => sum + count, 0) };
}

let diffFileFilter = '';

function formatPrSummaryMarkdown(task, diff, statsByPath) {
  const title = task?.title || 'Code changes';
  const totalAdded = diff.reduce((n, item) => n + (statsByPath.get(item.path)?.added || 0), 0);
  const totalRemoved = diff.reduce((n, item) => n + (statsByPath.get(item.path)?.removed || 0), 0);
  const lines = [
    `## ${title}`,
    '',
    task?.objective ? `> ${String(task.objective).replace(/\s+/g, ' ').trim().slice(0, 400)}` : '',
    '',
    `### Changed files (${diff.length} ${diff.length === 1 ? 'file' : 'files'}, +${totalAdded} / -${totalRemoved})`,
    ...diff.map(item => {
      const tag = changeKind(item);
      const st = statsByPath.get(item.path) || { added: 0, removed: 0 };
      return `- \`${item.path}\` (${tag}: +${st.added} / -${st.removed})`;
    }),
  ].filter((line, idx, arr) => !(line === '' && arr[idx - 1] === ''));
  if (task?.verification?.checks?.length) {
    lines.push('', '### Verification');
    for (const c of task.verification.checks) {
      lines.push(`- ${c.status === 'pass' ? '✓' : c.status === 'fail' ? '✗' : '○'} ${c.name}${c.detail ? ` — ${String(c.detail).slice(0, 160)}` : ''}`);
    }
  }
  return lines.join('\n');
}

function renderChanges(diff) {
  const panel = $('#panel-changes'), task = selectedData?.task;
  if (selectedData?.missingBaseline) {
    changesSignature = null;
    panel.innerHTML = '<div class="panel-empty"><div><h3>Comparison unavailable</h3><p>The starting snapshot is missing. You can still browse files or open a fresh project to track changes.</p></div></div>';
    return;
  }
  const sourceControls = renderSourceControls(task);
  if (!diff.some(file => file.path === changeSelections.get(selectedId))) changeSelections.set(selectedId, diff[0]?.path);
  const signature = JSON.stringify([selectedId, selectedData?.snapshotHash, diff, task?.status, task?.draining, sourceControls, changeSelections.get(selectedId), commitFormOpen, commitBusy, diffViewMode, diffCommentTarget, diffFileFilter]);
  if (signature === changesSignature) return;
  changesSignature = signature;
  const settled = task && !ACTIVE.has(task.status) && !task.draining;
  if (!diff.length) {
    const emptyActions = task
      ? `<div class="changes-empty-actions"><button type="button" class="button button-secondary copy-transcript-btn" data-copy-transcript>Copy transcript</button></div>`
      : '';
    panel.innerHTML = sourceControls + `<div class="panel-empty"><div><h3>No changes in this view</h3><p>Edits will appear here for review.</p>${emptyActions}</div></div>`;
    return;
  }
  const statsByPath = new Map();
  let totalAdded = 0, totalRemoved = 0;
  for (const item of diff) {
    const info = diffFileStats(item);
    statsByPath.set(item.path, info);
    totalAdded += info.added;
    totalRemoved += info.removed;
  }
  const file = diff.find(file => file.path === changeSelections.get(selectedId));
  const selectedStats = statsByPath.get(file.path) || { hunks: null, added: 0, removed: 0 };
  const hunks = selectedStats.hunks;
  const fileLabel = changeKind(file);
  const totalStatsHtml = `<span class="diff-stat-add">+${totalAdded}</span><span class="diff-stat-remove">-${totalRemoved}</span>`;
  const fileStatsHtml = `<span class="diff-stat-add">+${selectedStats.added}</span><span class="diff-stat-remove">-${selectedStats.removed}</span>`;
  const filterQuery = diffFileFilter.trim().toLowerCase();
  const visibleDiff = filterQuery ? diff.filter(item => item.path.toLowerCase().includes(filterQuery)) : diff;
  const filterInputHtml = diff.length >= 5
    ? `<input type="search" class="diff-file-filter" data-diff-file-filter value="${escapeHTML(diffFileFilter)}" placeholder="Filter ${diff.length} files…" aria-label="Filter changed files" autocomplete="off" spellcheck="false">`
    : '';
  const fileListHtml = filterInputHtml + (visibleDiff.length
    ? visibleDiff.map(item => {
        const label = changeKind(item)[0];
        const cls = changeKind(item).toLowerCase();
        const st = statsByPath.get(item.path) || { added: 0, removed: 0 };
        return `<button type="button" class="diff-file-item ${item.path === file.path ? 'selected' : ''}" data-select-diff="${escapeHTML(item.path)}" title="${escapeHTML(item.path)} (+${st.added} -${st.removed})"><span class="diff-file-badge ${cls}">${label}</span><span class="diff-file-name">${escapeHTML(item.path)}</span><span class="diff-file-stats"><span class="diff-stat-add">+${st.added}</span><span class="diff-stat-remove">-${st.removed}</span></span></button>`;
      }).join('')
    : '<p class="field-help">No files match filter.</p>');
  const patchActions = settled
    ? `<div class="changes-actions"><button type="button" class="button button-secondary" data-commit-toggle ${commitBusy ? 'disabled' : ''}>Checkpoint</button><details class="handoff"><summary>Export</summary><button type="button" class="button button-secondary copy-pr-btn" data-copy-pr-summary title="Copy GitHub PR summary markdown">Copy PR summary</button><button type="button" class="button button-secondary copy-transcript-btn" data-copy-transcript>Copy transcript</button><button type="button" class="button button-secondary copy-patch-btn" data-copy-patch>Copy patch</button><a class="button button-secondary" href="/api/tasks/${encodeURIComponent(task.id)}/patch" download>Export patch</a></details></div>`
    : `<div class="changes-actions"><button type="button" class="button button-secondary copy-transcript-btn" data-copy-transcript>Copy transcript</button></div>`;
  const commitBar = settled && commitFormOpen
    ? `<form class="changes-commit-bar" id="changes-commit-form" autocomplete="off"><small>All uncommitted workspace changes, including files outside this filter. No push.</small><input id="changes-commit-message" type="text" maxlength="500" placeholder="Checkpoint commit message (default: checkpoint)" aria-label="Checkpoint commit message"><button type="submit" class="button button-primary" ${commitBusy ? 'disabled' : ''}>${commitBusy ? 'Committing…' : 'Save checkpoint'}</button><button type="button" class="button button-quiet" data-commit-cancel ${commitBusy ? 'disabled' : ''}>Cancel</button></form>`
    : '';
  const diffModeSwitch = `<span class="diff-mode-switch" role="group" aria-label="Diff view mode"><button type="button" class="diff-mode-btn ${diffViewMode === 'unified' ? 'active' : ''}" data-diff-view-mode="unified" aria-pressed="${diffViewMode === 'unified'}">Unified</button><button type="button" class="diff-mode-btn ${diffViewMode === 'split' ? 'active' : ''}" data-diff-view-mode="split" aria-pressed="${diffViewMode === 'split'}">Split</button></span>`;
  const prevViewerScroll = $('.diff-viewer', panel)?.scrollTop || 0;
  const prevListScroll = $('.diff-file-list', panel)?.scrollTop || 0;
  const prevCommitDraft = $('#changes-commit-message', panel)?.value ?? null;
  const prevCommentDraft = $('.diff-comment-input', panel)?.value ?? null;
  const renderedDiff = hunks ? (diffViewMode === 'split' ? renderSplitDiff(hunks, file) : renderUnifiedDiff(hunks, file)) : (file.binary ? renderUnifiedDiff([], file) : `<div class="diff-grid"><div class="diff-side before"><div class="diff-label">Before</div><pre tabindex="0">${escapeHTML(file.before ?? 'File did not exist')}</pre></div><div class="diff-side after"><div class="diff-label">After</div><pre tabindex="0">${escapeHTML(file.after ?? 'File deleted')}</pre></div></div>`);
  panel.innerHTML = sourceControls + `<div class="changes-toolbar"><span class="change-summary">${diff.length} changed ${diff.length === 1 ? 'file' : 'files'} ${totalStatsHtml}</span>${patchActions}</div>${commitBar}<div class="diff-layout"><aside class="diff-file-list" aria-label="Changed files" ${diff.length === 1 ? 'hidden' : ''}>${fileListHtml}</aside><section class="diff-viewer" tabindex="0" role="region" aria-label="Diff for ${escapeHTML(file.path)}"><h3 class="diff-viewer-header"><span>${escapeHTML(file.path)}</span><span class="diff-header-right">${file.after != null ? `${selectedData?.task?.workspaceMode === 'copy' && !selectedData.task.planMode && selectedData.files.some(f=>f.path===file.path) ? `<button type="button" class="button button-quiet" data-copy-edit="${escapeHTML(file.path)}">Edit</button>` : ''}<button type="button" class="button button-quiet" data-editor-line="${hunks?.[0]?.changedAt || 1}" data-editor-path="${escapeHTML(file.path)}">${codingPane.editorLabel()}</button>` : ''}${diffModeSwitch}<span class="file-size">${fileLabel} ${fileStatsHtml}</span></span></h3>${renderedDiff}</section></div>`;
  const nextViewer = $('.diff-viewer', panel);
  const nextList = $('.diff-file-list', panel);
  if (nextViewer && prevViewerScroll > 0) nextViewer.scrollTop = prevViewerScroll;
  if (nextList && prevListScroll > 0) nextList.scrollTop = prevListScroll;
  if (prevCommitDraft !== null && $('#changes-commit-message', panel)) $('#changes-commit-message', panel).value = prevCommitDraft;
  if (prevCommentDraft !== null && $('.diff-comment-input', panel)) $('.diff-comment-input', panel).value = prevCommentDraft;
}

function sourceStatus(status) {
  return ({ applied: 'Applied to source', undone: 'File changes undone', partial: 'Partially applied', unchanged: 'No applied changes remain', interrupted: 'Interrupted · inspect receipt', needs_review: 'Source conflict · owner review needed', applying: 'Applying source changes', undoing: 'Restoring original files' })[status] || humanize(status);
}

function renderSourceControls(task) {
  if (!task?.sourcePath || task.workspaceMode !== 'copy') return '';
  const locked = ACTIVE.has(task.status) || task.draining || task.sourceBusy || sourceActionBusy || isCrewBusy(task) || task.pendingMessages?.length;
  const receipt = selectedData?.sourceApplications?.at(-1);
  const excluded = Math.max(0, (receipt?.previewPaths?.length || 0) - (receipt?.files?.length || 0));
  const uncertain = receipt?.files?.some(file => ['writing', 'undoing', 'uncertain'].includes(file.state));
  const hint = !task.importManifest?.sourceIdentity ? 'Re-import to apply, or download a patch.' : isCrewBusy(task) ? 'Finish or dismiss the crew first.' : task.pendingMessages?.length ? 'Resume or remove queued instructions first.' : locked ? 'Pause and wait before applying.' : 'Review files before applying. Originals are backed up.';
  return `<section class="source-controls" aria-label="Apply changes to original project"><div class="destination-copy"><details><summary>Original · ${escapeHTML(projectBaseName(task.sourcePath))}</summary><p class="source-destination">${escapeHTML(task.sourcePath)}</p></details><small>${escapeHTML(hint)}</small></div><button type="button" class="button button-primary" data-source-preview ${locked || !task.importManifest?.sourceIdentity ? 'disabled' : ''}>Review destination</button>${receipt ? `<div class="source-receipt"><strong>${escapeHTML(sourceStatus(receipt.status))}</strong><p>${receipt.files.filter(file => file.state === 'applied').length} of ${receipt.files.length} selected files currently recorded as applied. ${excluded ? `${excluded} other ${excluded === 1 ? 'file was' : 'files were'} excluded from this application.` : ''} ${receipt.error ? escapeHTML(receipt.error) : ''}</p><details><summary>File receipt</summary><ul>${receipt.files.map(file => `<li><code>${escapeHTML(file.path)}</code><span>${escapeHTML(humanize(file.state))}</span></li>`).join('')}</ul></details><div class="source-actions">${['interrupted', 'needs_review', 'partial'].includes(receipt.status) ? `<button type="button" class="button button-secondary" data-source-inspect="${escapeHTML(receipt.id)}" ${locked ? 'disabled' : ''}>Inspect interrupted apply</button>` : ''}${receipt.files.some(file => file.state === 'applied') && !uncertain ? `<button type="button" class="button button-secondary" data-source-undo="${escapeHTML(receipt.id)}" ${locked ? 'disabled' : ''}>Review undo</button>` : ''}<a class="button button-quiet" href="/api/tasks/${encodeURIComponent(task.id)}/source-backup?id=${encodeURIComponent(receipt.id)}" download>Download original-file backup ↓</a></div>${uncertain ? '<p>Inspect the receipt to reconcile recorded effects. If a file differs from both versions, resolve it in your editor using the backup, then inspect again. Nothing is replayed automatically.</p>' : ''}</div>` : ''}</section>`;
}

function updateSourceSelection() {
  const review = sourceReview;
  if (!review?.files || review.mode !== 'apply') return;
  const count = review.selected.size, conflicts = review.files.filter(file => file.conflict).length;
  const locked = sourceActionBusy || review.failed;
  review.canApply = count > 0 && !locked;
  setText('#source-selection-summary', `${count} of ${review.files.length} files selected${conflicts ? ` · ${conflicts} ${conflicts === 1 ? 'conflict' : 'conflicts'} excluded` : ''}`);
  setText('#source-review-confirm', `Apply ${count} selected ${count === 1 ? 'file' : 'files'}`);
  $('#source-review-confirm').disabled = !review.canApply;
  $('#source-select-all').disabled = locked || count === review.files.filter(file => !file.conflict).length;
  $('#source-select-none').disabled = locked || !count;
  document.querySelectorAll('[data-source-file]').forEach(input => {
    const file = review.files[Number(input.dataset.sourceFile)];
    input.checked = review.selected.has(file.path); input.disabled = Boolean(locked || file.conflict);
  });
}

async function openSourceReview(mode = 'apply', applicationId) {
  if (!selectedData?.task || sourceActionBusy || isCrewBusy()) return;
  const task = selectedData.task, review = { taskId: task.id, mode, applicationId };
  sourceReview = review;
  setText('#source-review-title', mode === 'undo' ? 'Review undo' : 'Review source changes');
  setText('#source-review-destination', task.sourcePath);
  setText('#source-review-note', 'Preparing the file review…');
  $('#source-review-files').textContent = '';
  setVisible('#source-selection', false);
  $('#source-review-confirm').disabled = true;
  setText('#source-review-error', ''); setVisible('#source-review-error', false);
  dismissDrawers();
  $('#source-review-dialog').showModal();
  try {
    let files;
    if (mode === 'undo') {
      const backup = await api(`/api/tasks/${encodeURIComponent(task.id)}/source-backup?id=${encodeURIComponent(applicationId)}`);
      files = backup.files.filter(file => file.state === 'applied').map(file => ({ ...file, before: file.after, after: file.before }));
      review.canApply = Boolean(files.length);
    } else {
      const { preview } = await api(`/api/tasks/${encodeURIComponent(task.id)}/apply-preview`, { method: 'POST', body: '{}' });
      review.previewId = preview.id; review.canApply = preview.canApply; files = preview.files;
    }
    if (sourceReview !== review || !$('#source-review-dialog').open) return;
    review.files = files;
    setText('#source-review-note', !files.length ? 'There are no file changes to apply to the source.' : mode === 'undo' ? `Restore ${files.length} files from the saved originals. Undo stops if a source file has changed since application. New empty directories may remain.` : 'Choose files to apply. Unselected changes stay in the task copy. Conflicted files are excluded; resolve them and review again. Backups are saved first. Keep other editors idle while applying. This does not mark the task verified.');
    $('#source-review-files').innerHTML = files.map((file, index) => `<section class="code-file"><h3 class="code-file-header">${mode === 'apply' ? `<label class="source-file-choice"><input type="checkbox" data-source-file="${index}" aria-label="Include ${escapeHTML(file.path)}" ${file.conflict ? `disabled aria-describedby="source-conflict-${index}"` : 'checked'}><span>${escapeHTML(file.path)}</span></label><span class="file-size">${escapeHTML(file.kind.toUpperCase())}</span>` : escapeHTML(file.path)}</h3>${file.conflict ? `<p class="source-conflict" id="source-conflict-${index}"><strong>Excluded · conflict.</strong> ${escapeHTML(file.conflict)} The diff below shows the expected source, not your current edited file.</p>` : ''}<div class="diff-grid"><div class="diff-side before"><div class="diff-label">${mode === 'undo' ? 'APPLIED VERSION' : 'EXPECTED SOURCE'}</div><pre tabindex="0" aria-label="Expected source for ${escapeHTML(file.path)}">${escapeHTML(file.before ?? 'File does not exist')}</pre></div><div class="diff-side after"><div class="diff-label">${mode === 'undo' ? 'RESTORE ORIGINAL' : 'AFTER APPLY'}</div><pre tabindex="0" aria-label="Proposed content for ${escapeHTML(file.path)}">${escapeHTML(file.after ?? 'File will be removed')}</pre></div></div></section>`).join('');
    if (mode === 'apply') {
      review.selected = new Set(files.filter(file => !file.conflict).map(file => file.path));
      setVisible('#source-selection', Boolean(files.length)); updateSourceSelection();
    } else {
      setText('#source-review-confirm', `Restore ${files.length} files`);
      $('#source-review-confirm').disabled = !review.canApply;
    }
  } catch (error) { if (sourceReview === review && $('#source-review-dialog').open) errorIn('#source-review-error', error); }
}

async function confirmSourceReview() {
  const review = sourceReview;
  if (!review?.canApply || sourceActionBusy) return;
  sourceActionBusy = true; $('#source-review-confirm').disabled = true; updateSourceSelection();
  setText('#source-review-note', review.mode === 'undo' ? 'Restoring files and recording the result…' : 'Saving originals and applying the reviewed files…');
  if (selectedData?.task) renderControls(selectedData.task);
  try {
    const action = review.mode === 'undo' ? 'undo-apply' : 'apply-source';
    const body = review.mode === 'undo' ? { applicationId: review.applicationId } : { previewId: review.previewId, paths: [...review.selected] };
    const { application } = await api(`/api/tasks/${encodeURIComponent(review.taskId)}/${action}`, { method: 'POST', body: JSON.stringify(body) });
    if (sourceReview === review && $('#source-review-dialog').open) $('#source-review-dialog').close();
    toast(sourceStatus(application.status));
    await refresh();
  } catch (error) {
    review.failed = true;
    if (sourceReview === review && $('#source-review-dialog').open) {
      errorIn('#source-review-error', error);
      setText('#source-review-note', 'Inspect the file receipt in Changes. Close this review and preview again before retrying.');
    } else toast(error.message);
  } finally {
    sourceActionBusy = false;
    if (selectedData?.task) { renderControls(selectedData.task); renderChanges(selectedData.diff || []); }
  }
}

async function inspectSourceApplication(applicationId) {
  const taskId = selectedId;
  if (!taskId || sourceActionBusy) return;
  sourceActionBusy = true;
  if (selectedData?.task) { renderControls(selectedData.task); renderChanges(selectedData.diff || []); }
  try {
    const { application } = await api(`/api/tasks/${encodeURIComponent(taskId)}/inspect-apply`, { method: 'POST', body: JSON.stringify({ applicationId }) });
    toast(sourceStatus(application.status)); await refresh();
  } catch (error) { toast(error.message); }
  finally { sourceActionBusy = false; if (selectedData?.task) { renderControls(selectedData.task); renderChanges(selectedData.diff || []); } }
}

function renderFiles(files) {
  const signature = JSON.stringify([selectedId, files.map(file => [file.path, file.sha256, file.bytes ?? 0, Boolean(file.omitted)])]);
  if (signature === fileSignature && filePanelTaskId === selectedId) return;
  fileSignature = signature;
  filePanelTaskId = selectedId;
  const panel = $('#panel-files');
  const currentSel = fileSelections.get(selectedId);
  const hasExtraSel = typeof currentSel === 'string' && (currentSel.startsWith('@extra/') || currentSel.startsWith('@artifacts/'));
  if (!files.length && !hasExtraSel) { panel.innerHTML = '<div class="panel-empty"><div><h3>No files yet</h3><p>Workspace files appear here.</p></div></div>'; return; }
  if (!hasExtraSel && !files.some(file => file.path === currentSel)) fileSelections.set(selectedId, files[0].path);
  const focused = document.activeElement?.id === 'file-filter';
  const previousScroll = $('.file-code', panel)?.scrollTop || 0;
  panel.innerHTML = `<div class="file-workspace"><aside class="file-tree" aria-label="Workspace files"><label class="visually-hidden" for="file-filter">Filter files</label><input id="file-filter" type="search" placeholder="Find a file…" value="${escapeHTML(fileQueries.get(selectedId) || '')}"><div id="file-tree-list"></div></aside><div id="file-tree-splitter" class="panel-splitter file-tree-splitter" role="separator" aria-orientation="vertical" aria-label="Resize file explorer" title="Drag to resize file list · Double-click to reset" tabindex="0"></div><section class="file-preview" id="file-preview" aria-label="Selected file"></section></div>`;
  wireFileTreeSplitter();
  renderFileTree(); renderFilePreview();
  if (focused) $('#file-filter').focus({preventScroll:true});
  if ($('.file-code', panel)) $('.file-code', panel).scrollTop = previousScroll;
}

function renderFileTree() {
  const list = $('#file-tree-list');
  if (!list) return;
  const query = (fileQueries.get(selectedId) || '').toLowerCase();
  const files = (selectedData?.files || []).filter(file => file.path.toLowerCase().includes(query));
  list.innerHTML = files.length ? files.map(file => `<button type="button" class="file-tree-item ${fileSelections.get(selectedId) === file.path ? 'selected' : ''}" data-open-file="${escapeHTML(file.path)}" aria-current="${fileSelections.get(selectedId) === file.path ? 'true' : 'false'}" title="${escapeHTML(file.path)}"><svg viewBox="0 0 20 20" aria-hidden="true"><path d="M5 2h6l4 4v12H5zM11 2v5h4"/></svg><span>${escapeHTML(file.path)}</span></button>`).join('') : '<p class="field-help">No matching files.</p>';
}

function previewEntryForWorkspace(files, preferredPath = '') {
  const list = Array.isArray(files) ? files.map(f => f.path) : [];
  if (preferredPath && /\.(?:html?|svg)$/i.test(preferredPath) && list.includes(preferredPath)) return preferredPath;
  return list.find(p => /^index\.html?$/i.test(p))
    || list.find(p => /\/index\.html?$/i.test(p))
    || list.find(p => /\.(?:html?|svg)$/i.test(p))
    || null;
}

const artifactDismissedKeys = new Set();
let lastDetectedArtifact = null;
let artifactOpenSeq = 0;
let lastDialogCloseAt = 0;
document.addEventListener('close', () => { lastDialogCloseAt = Date.now(); }, true);
const artifactDockState = {
  open: false,
  key: null,
  manualOverrideForKey: null,
  taskId: null,
  session: null,
  title: '',
  files: null,
  viewport: 'desktop',
  viewMode: 'preview',
  consoleOpen: false,
  fullscreen: false,
  logs: [],
  onMessage: null,
  onKey: null,
  splitterWired: false,
};

function quickHashString(str) {
  let h = 2166136261;
  const s = String(str || '');
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0).toString(16);
}

function inferArtifactFilename(lang, hint, body, usedNames) {
  const cleanHint = String(hint || '').trim().replace(/^["'`(<[]+|["'`>\])]+$/g, '').split(/\s+/)[0] || '';
  if (/^[a-z0-9._/-]+\.(?:html?|svg|css|m?js|json)$/i.test(cleanHint) && !cleanHint.startsWith('/') && !cleanHint.includes('..')) {
    return cleanHint.replace(/^\.\//, '');
  }
  const firstComment = String(body || '').trim().slice(0, 140).match(/^(?:<!--\s*|\/\/\s*|\/\*\s*)([a-z0-9._/-]+\.(?:html?|svg|css|m?js))/i);
  if (firstComment && !firstComment[1].includes('..')) return firstComment[1].replace(/^\.\//, '');
  const l = String(lang || '').toLowerCase();
  const base = l === 'css' ? 'style.css' : /^(?:js|javascript|mjs)$/.test(l) ? 'app.js' : l === 'svg' ? 'graphic.svg' : 'index.html';
  if (!usedNames.has(base)) return base;
  const dot = base.lastIndexOf('.');
  let n = 2;
  while (usedNames.has(`${base.slice(0, dot)}-${n}${base.slice(dot)}`)) n++;
  return `${base.slice(0, dot)}-${n}${base.slice(dot)}`;
}

function stitchHtmlBundle(blocks) {
  const htmlBlock = blocks.find(b => /^(?:html|htm)$/.test(b.lang) || /^\s*(?:<!doctype\s+html|<html\b)/i.test(b.code))
    || blocks.find(b => /<(?:canvas|main|section|div|svg)\b/i.test(b.code) && /<(?:script|style|svg|button|h1)\b/i.test(b.code));
  const svgBlock = !htmlBlock ? blocks.find(b => b.lang === 'svg' || /^\s*<svg\b[\s\S]*<\/svg>\s*$/i.test(b.code.trim())) : null;
  if (!htmlBlock && !svgBlock) return null;

  if (svgBlock) {
    const svgCode = svgBlock.code.trim();
    const titleMatch = svgCode.match(/<title[^>]*>([^<]{1,80})<\/title>/i);
    const title = titleMatch ? titleMatch[1].trim() : (svgBlock.filename || 'graphic.svg');
    return {
      title,
      entry: svgBlock.filename || 'graphic.svg',
      html: svgCode,
      files: { [svgBlock.filename || 'graphic.svg']: svgCode },
    };
  }

  const used = new Set();
  const files = {};
  const entryName = htmlBlock.filename && /\.html?$/i.test(htmlBlock.filename) ? htmlBlock.filename : 'index.html';
  used.add(entryName);
  let html = htmlBlock.code;

  const cssRefs = [...html.matchAll(/<link\b[^>]*href=["'](?:\.\/)?([^"'?#]+\.css)["'][^>]*>/gi)].map(m => m[1]);
  const jsRefs = [...html.matchAll(/<script\b[^>]*src=["'](?:\.\/)?([^"'?#]+\.m?js)["']/gi)].map(m => m[1]);
  const cssBlocks = blocks.filter(b => b !== htmlBlock && b.lang === 'css');
  const jsBlocks = blocks.filter(b => b !== htmlBlock && /^(?:js|javascript|mjs)$/.test(b.lang));

  // Discover ES module relative imports across sibling JS blocks (e.g. import { x } from './physics.js')
  const importedByJs = new Set();
  for (const jb of jsBlocks) {
    for (const im of jb.code.matchAll(/\b(?:import|export)\b[^'"]*?\bfrom\s*["'](?:\.\/)?([^"'?#]+\.m?js)["']/g)) {
      importedByJs.add(im[1]);
    }
    for (const im of jb.code.matchAll(/\bimport\s*\(\s*["'](?:\.\/)?([^"'?#]+\.m?js)["']\s*\)/g)) {
      importedByJs.add(im[1]);
    }
  }
  const allJsCandidates = [...jsRefs, ...[...importedByJs].filter(r => !jsRefs.includes(r))];

  let cssIdx = 0;
  for (const cb of cssBlocks) {
    let fname = cb.filename;
    if (!fname || !/\.css$/i.test(fname)) {
      fname = cssRefs[cssIdx] && !used.has(cssRefs[cssIdx]) ? cssRefs[cssIdx] : inferArtifactFilename('css', cb.hint, cb.code, used);
    }
    cssIdx++;
    used.add(fname);
    files[fname] = cb.code;
    const escapedRef = fname.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    if (!new RegExp(`href=["'](?:\\.\\/)?${escapedRef}(?:[?#][^"']*)?["']`, 'i').test(html)) {
      const linkTag = `<link rel="stylesheet" href="./${fname}">`;
      html = /<\/head>/i.test(html) ? html.replace(/<\/head>/i, `${linkTag}\n</head>`) : `${linkTag}\n${html}`;
    }
  }

  let jsIdx = 0;
  for (const jb of jsBlocks) {
    let fname = jb.filename;
    if (!fname || !/\.m?js$/i.test(fname)) {
      const nextRef = allJsCandidates.find(r => !used.has(r));
      fname = nextRef || inferArtifactFilename('js', jb.hint, jb.code, used);
    }
    jsIdx++;
    used.add(fname);
    files[fname] = jb.code;
    const escapedRef = fname.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const alreadyInHtml = new RegExp(`src=["'](?:\\.\\/)?${escapedRef}(?:[?#][^"']*)?["']`, 'i').test(html);
    if (!alreadyInHtml && !importedByJs.has(fname)) {
      const isModule = /\b(?:import|export)\s+/.test(jb.code);
      const scriptTag = `<script${isModule ? ' type="module"' : ''} src="./${fname}"></script>`;
      html = /<\/body>/i.test(html) ? html.replace(/<\/body>/i, `${scriptTag}\n</body>`) : `${html}\n${scriptTag}`;
    }
  }

  files[entryName] = html;
  const titleMatch = html.match(/<title[^>]*>([^<]{1,80})<\/title>/i);
  const title = titleMatch ? titleMatch[1].trim() : entryName;
  const fileCount = Object.keys(files).length;
  return {
    title,
    entry: entryName,
    files,
    html: fileCount === 1 ? html : null,
  };
}

function extractArtifactBundle(text) {
  const src = String(text || '');
  const blocks = [];
  if (src.includes('```')) {
    const fenceRe = /(`{3,4})([a-zA-Z0-9_-]*)(?:[: \t]+([^\n`]+))?\r?\n([\s\S]*?)\1/g;
    let m;
    const used = new Set();
    while ((m = fenceRe.exec(src)) !== null) {
      const lang = (m[2] || '').toLowerCase();
      const headerHint = (m[3] || '').trim();
      const code = m[4] || '';
      if (!code.trim()) continue;
      let hint = headerHint;
      if (!hint) {
        const before = src.slice(Math.max(0, m.index - 220), m.index);
        const recentLines = before.split(/\r?\n/).map(l => l.trim()).filter(Boolean).slice(-2).reverse();
        for (const line of recentLines) {
          const prevMatch = line.match(/([a-z0-9._/-]+\.(?:html?|svg|css|m?js))/i);
          if (prevMatch) { hint = prevMatch[1]; break; }
        }
      }
      const filename = hint ? inferArtifactFilename(lang, hint, code, used) : null;
      if (filename) used.add(filename);
      blocks.push({ lang, hint, filename, code });
    }
  }
  if (blocks.length) {
    const stitched = stitchHtmlBundle(blocks);
    if (stitched) return stitched;
    const mermaidBlock = blocks.find(b => b.lang === 'mermaid');
    if (mermaidBlock && typeof window.renderMermaidToSvg === 'function') {
      const svg = window.renderMermaidToSvg(mermaidBlock.code);
      if (svg) {
        return {
          title: 'Mermaid Diagram',
          entry: 'diagram.svg',
          html: svg,
          files: { 'diagram.mmd': mermaidBlock.code, 'diagram.svg': svg },
        };
      }
    }
  }
  const rawHtml = src.match(/(<!doctype\s+html[\s\S]*?<\/html>|<html\b[\s\S]*?<\/html>)/i);
  if (rawHtml) return stitchHtmlBundle([{ lang: 'html', hint: '', filename: 'index.html', code: rawHtml[1] }]);
  const rawSvg = src.match(/(<svg\b[^>]*>[\s\S]*?<\/svg>)/i);
  if (rawSvg) return stitchHtmlBundle([{ lang: 'svg', hint: '', filename: 'graphic.svg', code: rawSvg[1] }]);
  return null;
}

function extractBundleFromMessageElement(messageEl, clickedBlockEl) {
  const codeBlocks = $$('.message-code-block', messageEl).map(block => {
    const langEl = block.querySelector('.message-code-lang');
    const codeEl = block.querySelector('pre code');
    const lang = (langEl?.textContent || '').trim().toLowerCase();
    return { lang, hint: '', filename: null, code: codeEl?.textContent || '', el: block };
  }).filter(b => b.code.trim());
  const clicked = codeBlocks.find(b => b.el === clickedBlockEl);
  if (clicked && clicked.lang === 'svg') {
    return stitchHtmlBundle([clicked]);
  }
  const ordered = clicked ? [clicked, ...codeBlocks.filter(b => b !== clicked)] : codeBlocks;
  return stitchHtmlBundle(ordered);
}

function applyArtifactWidth(pct) {
  const clamped = Math.max(28, Math.min(74, Number(pct) || 52));
  document.documentElement.style.setProperty('--artifact-width', `${clamped.toFixed(1)}%`);
  try { localStorage.setItem('g0dc0d3.artifactWidth', String(clamped.toFixed(1))); } catch {}
}

function wireVerticalResize(el, { storageKey, cssVar, defaultPx, minPx, maxPx, fromBottom = false, anchorEl = null, onApply = null, valueAnnouncer = null }) {
  if (!el || el.dataset.splitterWired) return;
  el.dataset.splitterWired = '1';
  const announce = px => { if (valueAnnouncer) valueAnnouncer(px); };
  const apply = px => {
    const clamped = Math.round(Math.max(minPx, Math.min(maxPx, Number(px) || defaultPx)));
    announce(clamped);
    if (onApply) { onApply(clamped); return; }
    document.documentElement.style.setProperty(cssVar, `${clamped}px`);
    try { localStorage.setItem(storageKey, String(clamped)); } catch {}
  };
  try {
    const saved = parseFloat(localStorage.getItem(storageKey) || '');
    if (Number.isFinite(saved)) { announce(Math.round(saved)); apply(saved); }
    else announce(defaultPx);
  } catch {}
  let dragging = false, pointerId = null, startY = 0, startVal = defaultPx;
  const readCurrent = () => {
    if (cssVar) {
      const v = parseFloat(getComputedStyle(document.documentElement).getPropertyValue(cssVar));
      if (Number.isFinite(v)) return v;
    }
    return defaultPx;
  };
  el.addEventListener('pointerdown', event => {
    if (event.button !== 0) return;
    dragging = true;
    pointerId = event.pointerId;
    startY = event.clientY;
    startVal = readCurrent();
    el.classList.add('is-dragging');
    document.body.classList.add('is-resizing-panel-h');
    try { el.setPointerCapture(event.pointerId); } catch {}
    event.preventDefault();
  });
  el.addEventListener('pointermove', event => {
    if (!dragging || event.pointerId !== pointerId) return;
    if (fromBottom && anchorEl) {
      const rect = anchorEl.getBoundingClientRect();
      apply(rect.bottom - event.clientY);
    } else {
      const delta = fromBottom ? (startY - event.clientY) : (event.clientY - startY);
      apply(startVal + delta);
    }
  });
  const end = event => {
    if (!dragging || (event && event.pointerId !== pointerId)) return;
    dragging = false;
    pointerId = null;
    el.classList.remove('is-dragging');
    document.body.classList.remove('is-resizing-panel-h');
  };
  el.addEventListener('pointerup', end);
  el.addEventListener('pointercancel', end);
  el.addEventListener('dblclick', () => {
    if (onApply) onApply(null);
    else apply(defaultPx);
  });
  el.addEventListener('keydown', event => {
    const cur = readCurrent();
    if (event.key === 'ArrowUp') { event.preventDefault(); apply(cur + (fromBottom ? 16 : -16)); }
    else if (event.key === 'ArrowDown') { event.preventDefault(); apply(cur + (fromBottom ? -16 : 16)); }
    else if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); if (onApply) onApply(null); else apply(defaultPx); }
  });
}

function wireFileTreeSplitter() {
  const splitter = $('#file-tree-splitter');
  const container = splitter?.closest('.file-workspace');
  if (!splitter || !container || splitter.dataset.splitterWired) return;
  splitter.dataset.splitterWired = '1';
  const apply = px => {
    const maxW = Math.min(480, Math.max(220, Math.round(container.getBoundingClientRect().width - 260)));
    const clamped = Math.round(Math.max(150, Math.min(maxW, Number(px) || 220)));
    document.documentElement.style.setProperty('--file-tree-width', `${clamped}px`);
    try { localStorage.setItem('g0dc0d3.fileTreeWidth', String(clamped)); } catch {}
  };
  try {
    const saved = parseFloat(localStorage.getItem('g0dc0d3.fileTreeWidth') || '');
    if (Number.isFinite(saved)) apply(saved);
  } catch {}
  let dragging = false, pointerId = null;
  splitter.addEventListener('pointerdown', event => {
    if (event.button !== 0) return;
    dragging = true; pointerId = event.pointerId;
    splitter.classList.add('is-dragging');
    document.body.classList.add('is-resizing-panel');
    try { splitter.setPointerCapture(event.pointerId); } catch {}
    event.preventDefault();
  });
  splitter.addEventListener('pointermove', event => {
    if (!dragging || event.pointerId !== pointerId) return;
    const rect = container.getBoundingClientRect();
    apply(event.clientX - rect.left);
  });
  const end = event => {
    if (!dragging || (event && event.pointerId !== pointerId)) return;
    dragging = false; pointerId = null;
    splitter.classList.remove('is-dragging');
    document.body.classList.remove('is-resizing-panel');
  };
  splitter.addEventListener('pointerup', end);
  splitter.addEventListener('pointercancel', end);
  splitter.addEventListener('dblclick', () => apply(220));
  splitter.addEventListener('keydown', event => {
    const cur = parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--file-tree-width')) || 220;
    if (event.key === 'ArrowRight') { event.preventDefault(); apply(cur + 16); }
    else if (event.key === 'ArrowLeft') { event.preventDefault(); apply(cur - 16); }
    else if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); apply(220); }
  });
}

