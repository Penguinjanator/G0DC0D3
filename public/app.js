/* GodCode operator console. Dependency-free, same-origin, observed data only. */
'use strict';

const $ = (selector, scope = document) => scope.querySelector(selector);
const $$ = (selector, scope = document) => [...scope.querySelectorAll(selector)];
// Conversation Autopilot UI lives in public/autopilot-ui.js (window.G0DAutopilot).
function formatAutopilotRemaining(expiresAt) { return window.G0DAutopilot?.formatRemaining?.(expiresAt) || '<1m'; }
function renderAutopilotBanner(task) { return window.G0DAutopilot?.renderBanner?.(task); }
function openAutopilotDialog(taskId, overrides) { return window.G0DAutopilot?.open?.(taskId, overrides); }
function stopAutopilotForTask(taskId) { return window.G0DAutopilot?.stop?.(taskId); }
const escapeHTML = (value) => String(value ?? '').replace(/[&<>"']/g, (character) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[character]));
const pretty = (value) => typeof value === 'string' ? value : JSON.stringify(value, null, 2) ?? '';
const ACTIVE = new Set(['running', 'recovering', 'verifying']);
const RESUMABLE = new Set(['paused', 'paused_budget', 'waiting_input', 'blocked', 'failed']);
const TERMINAL = new Set(['completed', 'cancelled']);
const state = { tasks: [], providers: [], fixtures: [], capabilities: [], limitations: [], benchmark: null, skills: [], permissions: null };
let selectedId = null;
let selectedData = null;
let currentTab = 'timeline';
let hasConnected = false;
let refreshing = false;
let refreshQueued = false;
let selectionVersion = 0;
let actionBusy = false;
let createBusy = false;
let createSource = 'fixture';
let importPreview = null;
let importPreviewBusy = false;
let importPreviewVersion = 0;
let autoPreviewTimer = null;
const RECENT_PROJECTS_KEY = 'g0dc0d3.recentProjects';
const PENDING_PROJECT_KEY = 'g0dc0d3.pendingProject';
let pendingProjectPreview = null;
let pendingProjectPreviewSeq = 0;
let pendingProject = (() => {
  try {
    const raw = JSON.parse(localStorage.getItem(PENDING_PROJECT_KEY) || 'null');
    if (raw && typeof raw.path === 'string' && raw.path.trim()) {
      const cleaned = raw.path.trim().replace(/[\\/]+$/, '') || raw.path.trim();
      const name = cleaned.split(/[\\/]/).filter(Boolean).pop() || cleaned;
      return { path: cleaned, name, mode: raw.mode === 'worktree' ? 'worktree' : 'copy' };
    }
  } catch {}
  return null;
})();
let routeTaskId = null;
let routeDirty = false;
let streamSource = null;
// A browser opens at most six connections to one address. Four live streams may be open in all windows together; the rest refresh instead.
const streamPlaces = typeof navigator !== 'undefined' && navigator.locks?.request ? navigator.locks : null;
/** Ask for a place. `granted` gets a function that gives it back, or null when all are taken. */
function takeStreamPlace(granted, slot = 0) {
  if (!streamPlaces) return granted(() => {});
  streamPlaces.request(`g0dc0d3-stream-${slot}`, { ifAvailable: true }, lock => {
    if (lock) return new Promise(release => granted(() => release()));
    if (slot < 3) takeStreamPlace(granted, slot + 1); else granted(null);
  }).catch(() => granted(() => {}));
}
let streamPlace = null, streamPlaceAsked = false;
let streamTaskId = null;
let streamText = '';
let streamThinking = '';
let streamThinkingExpanded = false;
let streamContractVersion = 0;

function syncStreamConversation(version) {
  if (!Number.isInteger(version) || version <= streamContractVersion) return;
  const isFollowup = streamContractVersion > 0;
  streamContractVersion = version;
  if (!isFollowup) return;
  streamText = '';
  streamThinking = '';
  streamThinkingSegments = 0;
  streamThinkingActive = false;
  streamThinkingExpanded = false;
  streamThinkingTall = false;
  streamThinkingPinned = true;
  streamToolName = '';
  streamToolArgs = null;
  streamDraftTool = null;
  streamTextStartedAt = 0;
  streamTurnStartedAt = Date.now();
  for (const selector of ['#live-rail-reasoning', '#stream-slot']) {
    const host = $(selector);
    if (host) host.replaceChildren();
  }
}


let streamThinkingSegments = 0;
let streamThinkingActive = false;
let streamToolName = '';
let streamToolArgs = null;
let streamTurnStartedAt = 0;
let streamTextStartedAt = 0;
let godmodeSurgeTimer = null;
let liveElapsedTimer = null;
const tabScrollPositions = new Map();
let overseerDirectivesDraft = null;
let routeBusy = false;
let detailSignature = '';
let wholeRefresh = false;
let listSignature = '';
let fixtureSignature = '';
let benchmarkSignature = '';
let toastTimer;
let refreshTimer;
let composerFocusHeld = false;
let welcomeRequested = false;
let composerScope = null;
let createProjectObjective = '';
let createComposerOrigin = null;
let createProviderSelections = new Map();
let createPreferredSelections = new Map();
const composerDrafts = new Map();
const composerDraftTimes = new Map();
let draftStorageAvailable = true;
let draftPlanMode = false;
// A one-chat grant. Never write this into the saved Shell default.
let draftShellNetwork = false;
let draftShellOffline = false; // This chat starts offline even though Full access is the default.
let shellPermissionBusy = false;
let planModeBusy = false;
let draftContextMode = 'unified';
let contextModeBusy = false;
const EFFORT_META = Object.freeze({
  fast: { label: 'Fast', icon: '○', desc: 'Prioritize speed and shorter planning' },
  medium: { label: 'Medium', icon: '◔', desc: 'Balance response speed, reasoning, and planning' },
  high: { label: 'High', icon: '◕', desc: 'Request deeper reasoning and more verification' },
  max: { label: 'Max', icon: '●', desc: 'Request the strongest supported reasoning and thorough verification' },
});
let draftEffort = (() => {
  try {
    const saved = String(localStorage.getItem('g0dc0d3.effort') || '').toLowerCase();
    return Object.hasOwn(EFFORT_META, saved) ? saved : 'medium';
  } catch { return 'medium'; }
})();
const APP_MODE_STARTERS = Object.freeze({
  godmode: [
    { icon: '◎', title: 'Browse & research', prompt: 'Open Hacker News in the browser and summarize the top 5 AI stories right now' },
    { icon: '✦', title: 'Build live canvas', prompt: 'Build an interactive neon cyberpunk audio visualizer in a single HTML file' },
    { icon: '∞', title: 'Deep dive', prompt: 'Break down the most surprising recent breakthroughs in open-weight LLMs and inference speed' },
  ],
  godcode: [
    { icon: '⌨', title: 'Build a CLI tool', prompt: 'Write a Python CLI tool that converts CSV files to SQLite databases with tests' },
    { icon: '{ }', title: 'Create a REST API', prompt: 'Create a REST API with Express.js that manages a todo list with CRUD operations and unit tests' },
    { icon: '⎇', title: 'Debug & test repo', prompt: 'Inspect this repository, run the test suite, identify any failing checks or edge cases, and propose a minimal fix' },
  ],
});
// Disjoint choices keep single-key navigation clear of OS and command shortcuts.
const navigationKeys = { focusKey: ['/', 'f', ''], tabKeys: ['[]', 'hl', ''], fileKeys: ['jk', 'np', ''] };
function readNavigationKeys(values = {}) {
  return Object.fromEntries(Object.entries(navigationKeys).map(([name, choices]) =>
    [name, choices.includes(values[name]) ? values[name] : choices[0]]));
}
let qolPrefs = (() => {
  const defaults = { ...readNavigationKeys(), sendKey: 'enter', autoOpenPreview: true, expandThinking: false, pauseBackdrop: false, completionChime: true, chatAutocorrect: false };
  try {
    const raw = JSON.parse(localStorage.getItem('g0dc0d3.qol.v1') || '{}');
    if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
      return {
        ...readNavigationKeys(raw),
        sendKey: raw.sendKey === 'mod_enter' ? 'mod_enter' : 'enter',
        autoOpenPreview: raw.autoOpenPreview !== false,
        expandThinking: raw.expandThinking === true,
        pauseBackdrop: raw.pauseBackdrop === true,
        completionChime: raw.completionChime !== false,
        chatAutocorrect: raw.chatAutocorrect === true,
      };
    }
  } catch {}
  return defaults;
})();
function updateQolPrefs(patch = {}) {
  qolPrefs = {
    ...qolPrefs,
    ...readNavigationKeys({ ...qolPrefs, ...patch }),
    ...(patch.sendKey !== undefined ? { sendKey: patch.sendKey === 'mod_enter' ? 'mod_enter' : 'enter' } : {}),
    ...(patch.autoOpenPreview !== undefined ? { autoOpenPreview: Boolean(patch.autoOpenPreview) } : {}),
    ...(patch.expandThinking !== undefined ? { expandThinking: Boolean(patch.expandThinking) } : {}),
    ...(patch.pauseBackdrop !== undefined ? { pauseBackdrop: Boolean(patch.pauseBackdrop) } : {}),
    ...(patch.completionChime !== undefined ? { completionChime: Boolean(patch.completionChime) } : {}),
    ...(patch.chatAutocorrect !== undefined ? { chatAutocorrect: Boolean(patch.chatAutocorrect) } : {}),
  };
  try { localStorage.setItem('g0dc0d3.qol.v1', JSON.stringify(qolPrefs)); } catch {}
  if (patch.completionChime !== undefined && window.G0DAlerts) {
    window.G0DAlerts.update({ soundsEnabled: Boolean(patch.completionChime), ...(patch.completionChime ? { muted: false } : {}) });
  }
  syncComposerShortcutHints();
  window.G0DThemes?.setMotionPaused?.(qolPrefs.pauseBackdrop);
  return qolPrefs;
}
function playCompletionChime(kind = 'done', { force = false } = {}) {
  if (window.G0DAlerts) {
    return window.G0DAlerts.playSound(kind, { force });
  }
  if (!force && qolPrefs.completionChime === false) return false;
  return false;
}
function syncComposerShortcutHints() {
  $$('[data-navigation-keys]').forEach(el => {
    const value = qolPrefs[el.dataset.navigationKeys];
    if (el.tagName === 'SELECT') el.value = value;
    else el.textContent = value ? [...value].join('  ') : 'Off';
  });
  const input = $('#composer-input');
  const keys = $('#composer-keys');
  const mod = qolPrefs.sendKey === 'mod_enter';
  const action = $('#composer-send')?.dataset.iconMode === 'connect' ? 'connect a model' : 'send';
  const msg = mod ? `⌘/Ctrl + Enter to ${action}. Enter for a new line.` : `Enter to ${action}. Shift + Enter for a new line.`;
  if (input) {
    input.title = (qolPrefs.focusKey ? `Press ${qolPrefs.focusKey} to focus. ` : '') + msg;
    const ac = qolPrefs.chatAutocorrect === true;
    input.spellcheck = ac;
    input.setAttribute('spellcheck', ac ? 'true' : 'false');
    input.setAttribute('autocorrect', ac ? 'on' : 'off');
    input.setAttribute('autocapitalize', ac ? 'sentences' : 'off');
  }
  if (keys) keys.textContent = msg;
}
function resetPanelLayout() {
  for (const key of ['g0dc0d3.sidebarWidth', 'g0dc0d3.sidebarSplitWidth', 'g0dc0d3.browserDockWidth', 'g0dc0d3.artifactWidth', 'g0dc0d3.inspectorWidth', 'g0dc0d3.fileTreeWidth', 'g0dc0d3.composerHeight', 'g0dc0d3.consoleHeight']) {
    try { localStorage.removeItem(key); } catch {}
  }
  const root = document.documentElement;
  for (const prop of ['--sidebar-width', '--sidebar-split-width', '--browser-dock-width', '--artifact-width', '--inspector-width', '--file-tree-width', '--console-height', '--artifact-console-height', '--composer-height']) {
    root.style.removeProperty(prop);
  }
  applyComposerHeight(null);
}
function clearRecentModels() {
  recentModels = [];
  try { localStorage.removeItem('g0dc0d3.recentModels'); } catch {}
}
window.G0DQol = {
  get: () => ({ ...qolPrefs, ...(window.G0DAlerts ? { completionChime: !window.G0DAlerts.get().muted && window.G0DAlerts.get().soundsEnabled } : {}) }),
  update: updateQolPrefs,
  resetLayout: resetPanelLayout,
  clearRecentModels,
  playChime: playCompletionChime,
};

// Dual persisted model priority & pin store: separate lists for GODMODƎ ON (fallback order) and Regular (GODMODƎ OFF).
let modelPriorityState = (() => {
  const empty = () => ({ order: [], pinned: [] });
  try {
    const raw = JSON.parse(localStorage.getItem('g0dc0d3.modelPriority.v1') || '{}');
    const clean = (src) => ({
      order: Array.isArray(src?.order) ? [...new Set(src.order.filter(x => typeof x === 'string' && x.trim()))].slice(0, 120) : [],
      pinned: Array.isArray(src?.pinned) ? [...new Set(src.pinned.filter(x => typeof x === 'string' && x.trim()))].slice(0, 40) : [],
    });
    return { godmode: clean(raw?.godmode), regular: clean(raw?.regular) };
  } catch {
    return { godmode: empty(), regular: empty() };
  }
})();
function saveModelPriorityState() {
  try { localStorage.setItem('g0dc0d3.modelPriority.v1', JSON.stringify(modelPriorityState)); } catch {}
}
window.G0DModelPriority = {
  activeMode(task = null) {
    const pol = typeof RecoveryUI !== 'undefined' ? RecoveryUI.policy(task) : { mode: 'adaptive', maxAttempts: 4 };
    return (pol.mode !== 'ask' && (pol.maxAttempts || 0) > 0) ? 'godmode' : 'regular';
  },
  get(mode = 'godmode') {
    const key = mode === 'regular' ? 'regular' : 'godmode';
    const cur = modelPriorityState[key] || { order: [], pinned: [] };
    return { order: [...cur.order], pinned: [...cur.pinned] };
  },
  isPinned(mode, id) {
    const key = mode === 'regular' ? 'regular' : 'godmode';
    return Boolean(id && modelPriorityState[key]?.pinned?.includes(id));
  },
  togglePin(mode, id) {
    if (!id) return false;
    const key = mode === 'regular' ? 'regular' : 'godmode';
    const cur = modelPriorityState[key] || { order: [], pinned: [] };
    const idx = cur.pinned.indexOf(id);
    let nowPinned = false;
    if (idx >= 0) {
      cur.pinned.splice(idx, 1);
    } else {
      cur.pinned = [id, ...cur.pinned.filter(x => x !== id)].slice(0, 40);
      cur.order = [id, ...cur.order.filter(x => x !== id)].slice(0, 120);
      nowPinned = true;
    }
    modelPriorityState[key] = cur;
    saveModelPriorityState();
    return nowPinned;
  },
  setOrder(mode, ids) {
    const key = mode === 'regular' ? 'regular' : 'godmode';
    const cur = modelPriorityState[key] || { order: [], pinned: [] };
    const next = Array.isArray(ids) ? [...new Set(ids.filter(x => typeof x === 'string' && x.trim()))].slice(0, 120) : [];
    cur.order = next;
    // Keep pinned list sorted in the same relative order as next
    if (cur.pinned.length > 1 && next.length) {
      cur.pinned.sort((a, b) => {
        const ia = next.indexOf(a);
        const ib = next.indexOf(b);
        if (ia < 0 && ib < 0) return 0;
        if (ia < 0) return 1;
        if (ib < 0) return -1;
        return ia - ib;
      });
    }
    modelPriorityState[key] = cur;
    saveModelPriorityState();
    return [...cur.order];
  },
  move(mode, fromId, toId, baseIds = []) {
    if (!fromId || !toId || fromId === toId) return null;
    const key = mode === 'regular' ? 'regular' : 'godmode';
    const cur = this.get(key);
    const fullUniverse = [];
    const seen = new Set();
    for (const id of [...cur.pinned, ...cur.order, ...(Array.isArray(baseIds) ? baseIds : []), fromId, toId]) {
      if (id && !seen.has(id)) { seen.add(id); fullUniverse.push(id); }
    }
    const merged = this.applyOrder(key, fullUniverse);
    const fromIdx = merged.indexOf(fromId);
    const toIdx = merged.indexOf(toId);
    if (fromIdx < 0 || toIdx < 0) return null;
    const targetIsPinned = cur.pinned.includes(toId);
    const sourceIsPinned = cur.pinned.includes(fromId);
    if (targetIsPinned && !sourceIsPinned) {
      cur.pinned = [...cur.pinned, fromId];
      modelPriorityState[key] = cur;
    } else if (!targetIsPinned && sourceIsPinned) {
      cur.pinned = cur.pinned.filter(id => id !== fromId);
      modelPriorityState[key] = cur;
    }
    merged.splice(fromIdx, 1);
    merged.splice(toIdx, 0, fromId);
    return this.setOrder(key, merged);
  },
  reset(mode) {
    const key = mode === 'regular' ? 'regular' : 'godmode';
    modelPriorityState[key] = { order: [], pinned: [] };
    saveModelPriorityState();
  },
  hasCustom(mode) {
    const key = mode === 'regular' ? 'regular' : 'godmode';
    const cur = modelPriorityState[key];
    return Boolean(cur && (cur.order.length || cur.pinned.length));
  },
  applyOrder(mode, ids) {
    const list = Array.isArray(ids) ? [...ids] : [];
    const { order, pinned } = this.get(mode);
    if (!order.length && !pinned.length) return list;
    const set = new Set(list);
    const out = [];
    const push = (id) => { if (set.has(id)) { out.push(id); set.delete(id); } };
    for (const id of pinned) push(id);
    for (const id of order) push(id);
    for (const id of list) push(id);
    return out;
  },
  rankOf(mode, id) {
    const { order, pinned } = this.get(mode);
    const pIdx = pinned.indexOf(id);
    if (pIdx >= 0) return -200 + pIdx;
    const oIdx = order.indexOf(id);
    if (oIdx >= 0) return -100 + Math.min(oIdx, 95);
    return 0;
  },
};
window.addEventListener('godcode-alerts-changed', ev => {
  const detail = ev?.detail;
  if (detail && typeof detail === 'object') {
    qolPrefs.completionChime = !detail.muted && Boolean(detail.soundsEnabled);
  }
});

let appMode = (() => {
  try {
    const saved = String(localStorage.getItem('g0dc0d3.appMode') || '').toLowerCase();
    return saved === 'godcode' ? 'godcode' : 'godmode';
  } catch { return 'godmode'; }
})();

function renderStarterSuggestions() {
  const box = $('#composer-suggestions');
  if (!box || box.hidden || box.classList.contains('hidden')) return;
  const items = APP_MODE_STARTERS[appMode] || APP_MODE_STARTERS.godmode;
  box.innerHTML = items.map(item =>
    `<button type="button" data-starter-prompt="${escapeHTML(item.prompt)}"><span class="starter-icon" aria-hidden="true">${escapeHTML(item.icon)}</span><span class="starter-copy"><strong>${escapeHTML(item.title)}</strong></span><span class="starter-arrow" aria-hidden="true">↗</span></button>`
  ).join('');
}

function isCodingWorkspaceTask(task) {
  if (!task) return false;
  return task.workspaceKind !== 'conversation' || Boolean(task.sourcePath) || Boolean(task.fixtureId) || Boolean(task.codeWorkspace);
}

function syncWorkspaceContext(taskOverride = undefined) {
  const activeTask = taskOverride !== undefined
    ? taskOverride
    : (selectedData?.task?.id === selectedId ? selectedData.task : null);
  const hasWorkspace = Boolean(activeTask ? isCodingWorkspaceTask(activeTask) : pendingProject?.path);
  window.G0DNativeApps?.syncProject?.();
  const next = hasWorkspace ? 'godcode' : 'godmode';
  appMode = next;
  document.body.dataset.appMode = next;
  document.body.dataset.hasWorkspace = String(hasWorkspace);
  const brandWordmark = $('#sidebar-brand-wordmark');
  if (brandWordmark) {
    brandWordmark.textContent = 'GODMODƎ';
    brandWordmark.setAttribute('aria-label', 'GodMode');
  }
  $('#sidebar-brand')?.setAttribute('aria-label', 'GODMODƎ home');
  setText('#sidebar-list-label', 'Chats');
  setText('#new-thread-label', 'New chat');
  const headline = $('#welcome-headline');
  if (headline) {
    const customHeadline = (homeDashState?.customHeadline || '').trim();
    if (customHeadline) {
      headline.textContent = customHeadline;
      headline.classList.remove('hidden');
    } else {
      headline.textContent = '';
      headline.classList.add('hidden');
    }
  }
  renderHomeDashboard();
  setVisible('#welcome-godcode-sub', false);
  renderStarterSuggestions();
  syncAdaptiveCompactUI();
  if (!hasWorkspace) {
    window.closeChatCode?.();
  }
  if (!selectedId) {
    setText('#workspace-context', hasWorkspace && pendingProject?.name ? pendingProject.name : 'GODMODƎ');
    setText('#workspace-subcontext', hasWorkspace ? 'Project workspace' : 'New chat');
    $('.header-context')?.classList.toggle('is-plain-chat', !hasWorkspace);
  }
  renderComposer();
}

function applyAppMode(mode, { notify = false, switchView = false } = {}) {
  if (mode === 'godcode') {
    if (!selectedId && !pendingProject?.path) {
      toggleProjectPopover();
      if (notify) toast('Attach a folder or repository to unlock coding tools.');
      return;
    }
    syncWorkspaceContext();
    if (notify) toast('Coding tools active for this workspace.');
    return;
  }
  if (switchView && selectedData?.task && isCodingWorkspaceTask(selectedData.task)) {
    newConversation();
  } else if (pendingProject?.path) {
    setPendingProject(null, 'copy', { notify: false });
  } else {
    syncWorkspaceContext();
  }
  if (notify) toast('GODMODƎ — sovereign local workspace.');
}
let effortBusy = false;
let stripActionBusy = false;
let checkpointsCacheKey = '';
let checkpointsRequestSeq = 0;
let checkpointsData = [];
let checkpointRestoreBusy = false;
let approvalBusy = false;
let commitBusy = false;
let commitFormOpen = false;
let skillsFetchVersion = 0;
const planBannerDismissedVersion = new Map();
const copyCodeTimers = new WeakMap();
let composerAutocompleteState = { visible: false, accept: null, shouldDeferEnter: () => false };
// Chats whose draft this window changed since its last save. Every other draft belongs to whichever window saved it last.
const draftsChangedHere = new Set();
// The last text this window itself saved for a chat.
const draftsWrittenHere = new Map();
let draftClearVersion = null;
function clearDraftCache(version) {
  draftClearVersion = version;
  composerDrafts.clear(); composerDraftTimes.clear(); draftsChangedHere.clear(); draftsWrittenHere.clear();
}
/** Take over the saved drafts, except the ones this window has changed. */
function readStoredDrafts() {
  const records = JSON.parse(localStorage.getItem('g0dc0d3.drafts.v1') || '[]');
  const changed = new Map([...draftsChangedHere].map(key => [key, [composerDrafts.get(key), composerDraftTimes.get(key)]]));
  composerDrafts.clear(); composerDraftTimes.clear();
  if (Array.isArray(records)) for (const record of records.slice(-20)) {
    if (record && typeof record.key === 'string' && record.key.length < 100 && !changed.has(record.key)
      && typeof record.text === 'string' && record.text.length <= 250000
      && Number.isFinite(record.savedAt) && Date.now() - record.savedAt < 7 * 86400000) {
      composerDrafts.set(record.key, record.text);
      composerDraftTimes.set(record.key, record.savedAt);
    }
  }
  for (const [key, [text, savedAt]] of changed) if (text) { composerDrafts.set(key, text); composerDraftTimes.set(key, savedAt); }
}
try {
  draftClearVersion = localStorage.getItem('g0dc0d3.drafts.cleared');
  readStoredDrafts();
} catch { draftStorageAvailable = false; }
let draftPersistTimer = null;
function forgetAllComposerDrafts() {
  clearDraftCache(String(Date.now()) + "-" + Math.random());
  if (draftPersistTimer) { clearTimeout(draftPersistTimer); draftPersistTimer = null; }
  try { localStorage.setItem('g0dc0d3.drafts.cleared', draftClearVersion); localStorage.removeItem('g0dc0d3.drafts.v1'); draftStorageAvailable = true; } catch { draftStorageAvailable = false; }
}
function flushComposerDraftStorage() {
  if (draftPersistTimer) { clearTimeout(draftPersistTimer); draftPersistTimer = null; }
  if (!draftsChangedHere.size) return;
  // Other tabs can read the same draft list before either writes it. Serialize the whole merge.
  if (globalThis.navigator?.locks?.request) {
    return navigator.locks.request('g0dc0d3-drafts', persistComposerDrafts).catch(persistComposerDrafts);
  }
  persistComposerDrafts();
}
function persistComposerDrafts() {
  if (!draftsChangedHere.size) return;
  try {
    // A clear in another tab wins even if its storage event is still in the queue.
    const version = localStorage.getItem('g0dc0d3.drafts.cleared');
    if (version !== draftClearVersion) return clearDraftCache(version);
    readStoredDrafts();
  } catch { /* Unreadable: write what this window has. */ }
  while (composerDrafts.size > 20) {
    const oldest = composerDrafts.keys().next().value;
    composerDrafts.delete(oldest);
    composerDraftTimes.delete(oldest);
  }
  let saved = false;
  while (!saved) {
    try {
      if (composerDrafts.size) localStorage.setItem('g0dc0d3.drafts.v1', JSON.stringify([...composerDrafts].map(([k, t]) => ({ key: k, text: t, savedAt: composerDraftTimes.get(k) }))));
      else localStorage.removeItem('g0dc0d3.drafts.v1');
      draftStorageAvailable = true;
      saved = true;
      draftsChangedHere.clear();
    } catch {
      if (composerDrafts.size > 1) {
        const oldest = composerDrafts.keys().next().value;
        composerDrafts.delete(oldest);
        composerDraftTimes.delete(oldest);
      } else {
        draftStorageAvailable = false;
        break;
      }
    }
  }
}
if (typeof window !== 'undefined') {
  window.addEventListener('beforeunload', persistComposerDrafts); // The page cannot wait for an asynchronous lock here.
  window.addEventListener('storage', event => {
    if (event.key === 'g0dc0d3.drafts.cleared') return clearDraftCache(event.newValue);
    if (event.key !== 'g0dc0d3.drafts.v1') return;
    // Text typed in this window and still in its box stays this window's, whatever another window sent or saved.
    // It is stored again with the next change here or when this window closes. Writing it at once would make two windows overwrite each other for ever.
    const text = composerScope !== null ? $('#composer-input')?.value : '';
    if (text && draftsWrittenHere.get(composerScope) === text && composerDrafts.get(composerScope) === text) draftsChangedHere.add(composerScope);
    try { readStoredDrafts(); } catch { /* Keep what this window has. */ }
  });
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden') flushComposerDraftStorage(); });
}
function saveComposerDraft(key, text, { immediate = false } = {}) {
  const now = Date.now(), previousText = composerDrafts.get(key), previousTime = composerDraftTimes.get(key);
  if ((text || '') !== (previousText || '')) { draftsChangedHere.add(key); if (text) draftsWrittenHere.set(key, text); else draftsWrittenHere.delete(key); }
  composerDrafts.delete(key);
  composerDraftTimes.delete(key);
  if (text) {
    composerDrafts.set(key, text);
    composerDraftTimes.set(key, text === previousText && Number.isFinite(previousTime) ? previousTime : now);
  }
  for (const draftKey of composerDrafts.keys()) {
    if (now - composerDraftTimes.get(draftKey) >= 7 * 86400000) {
      composerDrafts.delete(draftKey);
      composerDraftTimes.delete(draftKey);
    }
  }
  while (composerDrafts.size > 20) {
    const oldest = composerDrafts.keys().next().value;
    composerDrafts.delete(oldest);
    composerDraftTimes.delete(oldest);
  }
  if (immediate || !text) {
    flushComposerDraftStorage();
    return;
  }
  if (draftPersistTimer) clearTimeout(draftPersistTimer);
  draftPersistTimer = setTimeout(flushComposerDraftStorage, 350);
}
const composerProviderDrafts = new Map();
const composerErrors = new Map();
const messageBusyTasks = new Set();
const messageSubmissions = new Map();
let sourceReview = null;
let sourceActionBusy = false;
let crewReview = null;
const crewRequests = new Set();
const projectLabels = new Map();
const fileSelections = new Map();
const fileQueries = new Map();
let fileSignature = '';
let filePanelTaskId = null;
const changeSelections = new Map();
let changesSignature = "";
let commandItems = [];
let commandIndex = 0;
let commandReturnFocus = null;
let preferredProvider = null, preferredVeniceBackup = null;
try {
  // Older versions stored auto-selected models in the same field as owner choices.
  const saved = JSON.parse(localStorage.getItem('g0dc0d3.veniceBackup'));
  if (saved?.chosen === true) preferredVeniceBackup = saved;
} catch {}
let connectionBusy = false;
try { preferredProvider = localStorage.getItem('g0dc0d3.preferredProvider'); } catch {}
const narrowLayout = window.matchMedia('(max-width: 900px)');
const TEXT_SIZES = new Set(['comfortable', 'large', 'extra-large']);

function applyTextSize(value) {
  document.documentElement.dataset.textSize = TEXT_SIZES.has(value) ? value : 'comfortable';
}
try { applyTextSize(JSON.parse(localStorage.getItem('g0dc0d3.display') || '{}')?.textSize); }
catch { applyTextSize('comfortable'); }

try {
  const remembered = localStorage.getItem('g0dc0d3.selectedTask');
  welcomeRequested = remembered === 'welcome';
  selectedId = welcomeRequested ? null : remembered;
} catch { /* Optional UI preference only. */ }

function humanize(value) { return String(value ?? 'unknown').replace(/[_.-]+/g, ' ').replace(/\b\w/g, (letter) => letter.toUpperCase()); }
function toolPhaseLabel(name, args) {
  if (name === 'repo.read') return `Reading ${args?.path ? args.path.split('/').pop() : 'file'}…`;
  if (name === 'repo.write') return `Writing ${args?.path ? args.path.split('/').pop() : 'file'}…`;
  if (name === 'repo.patch') return `Patching ${args?.path ? args.path.split('/').pop() : 'file'}…`;
  if (name === 'repo.search') return `Searching${args?.query ? ' for ' + args.query.slice(0, 30) : ''}…`;
  if (name === 'repo.list') return 'Listing files…';
  if (name === 'process.run') {
    const cmd = String(args?.command || '').trim().replace(/\s+/g, ' ');
    return `Running ${cmd ? (cmd.length > 36 ? `${cmd.slice(0, 35)}…` : cmd) : 'command'}…`;
  }
  if (name === 'check.run') return 'Running checks…';
  if (name === 'git.diff') return 'Checking diff…';
  if (name === 'git.log') return 'Reading git log…';
  if (name === 'git.commit') return 'Committing…';
  if (name === 'task.history') return 'Searching history…';
  if (name === 'web.search') return `Searching web${args?.query ? `: ${String(args.query).slice(0, 28)}` : ''}…`;
  if (name === 'web.fetch') return `Reading ${args?.url ? String(args.url).replace(/^https?:\/\//i, '').slice(0, 32) : 'web page'}…`;
  if (name === 'browser.open') return `Opening browser${args?.url ? `: ${String(args.url).replace(/^https?:\/\//i, '').slice(0, 32)}` : ''}…`;
  if (name === 'browser.snapshot') return 'Inspecting browser page…';
  if (name === 'browser.act') return `Browser ${args?.action || 'action'}${args?.ref ? ` (${args.ref})` : ''}…`;
  if (name === 'browser.screenshot') return 'Capturing browser view…';
  if (name === 'browser.eval') return 'Evaluating page JS…';
  if (name === 'browser.close') return 'Closing browser…';
  return `Running ${name}…`;
}
function kindLabel(kind) { return kind === 'scripted' ? 'Scripted' : kind === 'codex' ? 'Live · Codex' : kind === 'claude' ? 'Live · Claude Code' : kind === 'antigravity-cli' ? 'Live · Google Antigravity' : kind === 'grok-cli' ? 'Live · Grok CLI' : kind === 'gemini-cli' ? 'Live · Gemini CLI' : kind === 'copilot-cli' ? 'Live · GitHub Copilot' : kind === 'http' ? 'Live · HTTP' : humanize(kind); }
function needsOwnerReview(task) {
  return task.status === 'waiting_input' && task.blocker?.code === 'UNREGISTERED_ACCEPTANCE'
    && !task.pendingApproval && !task.pendingQuestion && !task.pendingMessages?.length && !task.deferredMessages?.length;
}
function hasManualReviewSurface(task) {
  return Boolean(
    (task.sourcePath && task.workspaceMode === 'copy')
    || task.fixtureId
    || task.checks?.length
  );
}
function checksCurrent(task) {
  const hash = selectedData?.task?.id === task.id && selectedData.snapshotHash;
  return Boolean(hash && task.verification?.status === 'pass' && task.verification.snapshotHash === hash);
}
function taskStatusLabel(task) {
  if (task.pendingApproval) return 'Approval needed';
  if (task.pendingQuestion) return 'Answer needed';
  if (needsOwnerReview(task)) return task.outcome?.label === 'Not finished' ? 'Not finished' : hasManualReviewSurface(task) ? 'Ready for review' : 'Replied';
  if (task.completionKind === 'verified' && checksCurrent(task)) return 'Verified';
  if (task.status === 'waiting_input' && !task.outcome?.label) return 'Needs input';
  return task.outcome?.label || (task.completionKind === 'imported' ? 'Imported' : task.completionKind === 'answered' ? 'Replied' : task.status === 'recovering' ? 'Recovering' : humanize(task.status));
}
function statusBadge(status) { return `<span class="status-badge ${escapeHTML(status)}"><span class="status-dot ${escapeHTML(status)}"></span>${escapeHTML(status === 'recovering' ? 'Recovering' : humanize(status))}</span>`; }
function timeLabel(value) {
  if (!value) return '';
  const date = new Date(value);
  return Number.isNaN(date.valueOf()) ? '' : date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
}
function shortDate(value) {
  if (!value) return '';
  const date = new Date(value);
  if (Number.isNaN(date.valueOf())) return '';
  return date.toDateString() === new Date().toDateString() ? date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : date.toLocaleDateString([], { month: 'short', day: 'numeric' });
}
function duration(value) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return '—';
  return value < 1000 ? `${Math.round(value)} ms` : value < 60000 ? `${(value / 1000).toFixed(1)} s` : `${Math.floor(value / 60000)}m ${Math.round(value % 60000 / 1000)}s`;
}
const settingsListContents = new WeakMap();
let veniceCatalog = { connected: false, models: [], warning: '' };
let veniceCatalogConnection = null;
let openrouterCatalog = { connected: false, models: [], registered: [], warning: '' };
let openrouterCatalogConnection = null;
let openrouterFilter = '';
let openrouterBusyModel = null;
let openrouterRefreshBusy = false;
const DIRECT_CATALOG_KEYS = ['openai', 'anthropic', 'xai', 'gemini', 'meta'];
const directCatalogs = {
  openai: { connected: false, models: [], registered: [], warning: '' },
  anthropic: { connected: false, models: [], registered: [], warning: '' },
  xai: { connected: false, models: [], registered: [], warning: '' },
  gemini: { connected: false, models: [], registered: [], warning: '' },
  meta: { connected: false, models: [], registered: [], warning: '' },
};
const directCatalogFilters = { openai: '', anthropic: '', xai: '', gemini: '', meta: '' };
const directCatalogRefreshBusy = { openai: false, anthropic: false, xai: false, gemini: false, meta: false };
let directCatalogBusyModel = null;
const catalogId = id => typeof id === 'string' && id.startsWith('venice-catalog:');
function providerById(id) {
  return state.providers.find(provider => provider.id === id)
    || (catalogId(id) && (veniceCatalog.models.find(model => model.id === id) || {id, label:id.slice('venice-catalog:'.length)}))
    || openrouterCatalog.models.find(model => model.id === id)
    || DIRECT_CATALOG_KEYS.map(k => directCatalogs[k].models.find(model => model.id === id)).find(Boolean);
}
function modelBrandSvg(input, size = 14, className = '') {
  if (!window.G0DModelIcons) return '';
  if (state.modelBrands && window.__G0D_MODEL_BRANDS !== state.modelBrands) {
    window.__G0D_MODEL_BRANDS = state.modelBrands;
  }
  const resolved = typeof input === 'string' ? (providerById(input) || input) : input;
  return window.G0DModelIcons.svg(resolved, { size, className });
}
function providerPrivacyEntry(id) {
  return (state.privacy?.providers || []).find(entry => entry.id === id) || null;
}
function isProviderPrivacyAllowed(provider) {
  if (!provider) return false;
  const entry = providerPrivacyEntry(provider.id);
  // A locally named endpoint can route to the cloud. Prefer the server's
  // classification over model IDs, names or a user-supplied tier.
  if (entry?.allowedByPolicy === false || entry?.allowed === false) return false;
  const posture = entry || provider.zdr;
  const policy = state.privacy?.settings;
  if ((policy?.privateOnly || policy?.strictZdr) && !entry && (catalogId(provider.id) || provider.catalogProvider === 'venice'))
    return !policy.localOnly && provider.privacy === 'private' && !veniceCatalog.stale;
  if (policy?.privateOnly && entry?.allowedByPolicy !== true) return false;
  if (state.privacy?.settings?.localOnly && !posture?.localOnly) return false;
  if (state.privacy?.settings?.strictZdr && !posture?.strictZdrEligible) return false;
  return true;
}
function liveProviders() { return state.providers.filter(provider => provider.kind !== 'scripted' && provider.available !== false && isProviderPrivacyAllowed(provider)); }
function newConversationProviders() {
  const projectCopy = pendingProject?.mode === 'copy';
  const live = liveProviders().filter(p => !projectCopy || (p.capabilities?.tools !== false && p.supportsFunctionCalling !== false));
  // Copied projects execute configured tool routes. Catalog aliases remain
  // available to ordinary chats, but cannot be their primary or fallback here.
  const allowCatalog = !projectCopy && !state.privacy?.settings?.localOnly;
  const locked = state.privacy?.settings?.privateOnly || state.privacy?.settings?.strictZdr;
  const catalogModels = allowCatalog ? veniceCatalog.models.filter(m => m.available !== false && isProviderPrivacyAllowed(m)) : [];
  const veniceConnection = allowCatalog ? state.veniceConnectionId : null;
  const pol = RecoveryUI.policy(null);
  const godmodeOn = pol.mode !== 'ask' && (pol.maxAttempts || 0) > 0;
  const liveIds = new Set(live.map(p => p.id));
  const canPick = id => liveIds.has(id) || (allowCatalog && catalogId(id) && (!locked || catalogModels.some(m => m.id === id)));
  const allGroup = Array.isArray(state.modelGroups) ? state.modelGroups.find(g => g.id === 'all-smartest') : null;
  // A default can only fill an empty choice, using this chat's eligible routes.
  const godmodeDefault = godmodeOn
    ? (RecoveryUI.findVeniceUncensored?.(live, veniceConnection, catalogModels) || RecoveryUI.findOpenRouterGodmode?.(live))
    : null;
  const gemini4Neon = !godmodeOn ? RecoveryUI.findGemini4Neon(live, veniceConnection, catalogModels) : null;
  const preferred = ((!locked && allowCatalog) || canPick(preferredProvider)) ? preferredProvider : null;
  const defaultChoice = preferred || godmodeDefault || gemini4Neon || (allGroup?.providerIds?.find(id => (!projectCopy && !locked) || liveIds.has(id)) ?? null);
  const base = RecoveryUI.initialChatRoute(live, defaultChoice, veniceConnection, preferredVeniceBackup, catalogModels)
    .filter(id => !locked || canPick(id));
  if (locked && !base.length && catalogModels.length) base.push(catalogModels[0].id);
  if (!godmodeOn || !base.length || catalogId(base[0])) return base;
  // A group is a snapshot of the route the owner applied. New connections
  // and changes to the picker sort order cannot expand it.
  try {
    const group = JSON.parse(localStorage.getItem('g0dc0d3.waterfallGroup'));
    if (Array.isArray(group?.route) && group.route[0] === base[0]) {
      return group.route.filter(id => liveIds.has(id)).slice(0, 10);
    }
  } catch {}
  return base;
}
function taskProviders(task) { return task.providers ?? task.providerIds ?? (task.providerId ? [task.providerId] : []); }
function projectLabel(task) {
  if (task?.sourcePath) return task.sourcePath.split(/[\\/]/).filter(Boolean).at(-1) || task.sourcePath;
  if (task?.fixtureId) return state.fixtures.find((fixture) => fixture.id === task.fixtureId)?.title || humanize(task.fixtureId);
  return task?.id ? projectLabels.get(task.id) || '' : '';
}
function setText(selector, value) { const element = $(selector); if (element) element.textContent = value ?? ''; }
function setVisible(selector, visible) { const element = $(selector); if (element) element.classList.toggle('hidden', !visible); }
function errorIn(selector, error) {
  const target = $(selector);
  let msg = error?.message ?? String(error ?? 'An unexpected error occurred.');
  msg = msg.replace(/ENOENT[^']*'[^']+\/workspaces\/[^']+'/g, 'Workspace directory not found');
  msg = msg.replace(/\/[^\s'"]+\/\.g0dc0d3\/workspaces\/[a-f0-9-]+/g, 'workspace');
  target.textContent = msg;
  target.classList.remove('hidden');
}
let toastHideTimer = null;
function toast(message) {
  const el = $('#toast');
  if (!el) return;
  clearTimeout(toastTimer);
  clearTimeout(toastHideTimer);
  el.textContent = message;
  el.classList.remove('hidden');
  try { if (typeof el.showPopover === 'function' && !el.matches(':popover-open')) el.showPopover(); } catch {}
  toastTimer = setTimeout(() => {
    el.classList.add('hidden');
    toastHideTimer = setTimeout(() => {
      try { if (el.classList.contains('hidden') && typeof el.hidePopover === 'function' && el.matches(':popover-open')) el.hidePopover(); } catch {}
    }, 240);
  }, 4000);
}

async function api(path, options = {}) {
  const response = await fetch(path, {
    ...options,
    headers: { 'Content-Type': 'application/json', 'X-G0D-Request': '1', ...(options.headers ?? {}) },
    cache: 'no-store',
  });
  const type = response.headers.get('content-type') ?? '';
  const data = type.includes('json') ? await response.json() : { error: await response.text() };
  if (!response.ok) {
    const detail = typeof data.error === 'string' ? data.error : data.error?.message ?? data.message ?? `Request failed (${response.status}).`;
    throw Object.assign(new Error(detail), { code: data.code ?? data.error?.code, status: response.status });
  }
  return data;
}

function renderConnection(connected) {
  const element = $('#connection');
  element.className = `connection ${connected ? 'online' : 'offline'}`;
  element.innerHTML = `<span class="connection-dot"></span><span>${connected ? 'Runtime online' : 'Disconnected'}</span>`;
  renderComposer();
}

function captureComposerDraft() {
  if (composerScope !== null && $('#composer-input')) saveComposerDraft(composerScope, $('#composer-input').value);
}

let manualComposerHeight = null;
function applyComposerHeight(px) {
  if (px === null || !Number.isFinite(px)) {
    manualComposerHeight = null;
    document.body.classList.remove('composer-manual-height');
    document.documentElement.style.removeProperty('--composer-height');
    try { localStorage.removeItem('g0dc0d3.composerHeight'); } catch {}
    resizeComposer();
    syncAdaptiveCompactUI();
    return;
  }
  const clamped = Math.round(Math.max(44, Math.min(420, px)));
  manualComposerHeight = clamped;
  document.documentElement.style.setProperty('--composer-height', `${clamped}px`);
  document.body.classList.add('composer-manual-height');
  try { localStorage.setItem('g0dc0d3.composerHeight', String(clamped)); } catch {}
  syncAdaptiveCompactUI();
}

const composerOptionPortals = [];

function portalComposerControl(el, slot) {
  if (!el || !slot) return false;
  if (!composerOptionPortals.some(item => item.el === el)) {
    composerOptionPortals.push({ el, parent: el.parentNode, nextSibling: el.nextSibling });
  }
  slot.appendChild(el);
  return true;
}

function restoreComposerOptionPortals() {
  for (let i = composerOptionPortals.length - 1; i >= 0; i--) {
    const { el, parent, nextSibling } = composerOptionPortals[i];
    if (!el || !parent) continue;
    if (nextSibling && nextSibling.parentNode === parent) parent.insertBefore(el, nextSibling);
    else parent.appendChild(el);
  }
  composerOptionPortals.length = 0;
}

function positionComposerOptionsPopover() {
  const pop = $('#composer-options-popover');
  const btn = $('#composer-options-toggle');
  if (!pop || !btn || pop.classList.contains('hidden')) return;
  const rect = btn.getBoundingClientRect();
  const popW = pop.offsetWidth || Math.min(332, window.innerWidth - 24);
  const popH = pop.offsetHeight || 240;
  const rightAligned = rect.right - popW;
  const left = Math.max(12, Math.min(window.innerWidth - popW - 12, rightAligned));
  const preferredBottom = window.innerHeight - rect.top + 8;
  const maxBottom = Math.max(12, window.innerHeight - popH - 12);
  const bottom = Math.max(12, Math.min(maxBottom, preferredBottom));
  pop.style.left = `${Math.round(left)}px`;
  pop.style.bottom = `${Math.round(bottom)}px`;
}

function syncComposerOptionsPopoverState() {
  const pop = $('#composer-options-popover');
  if (!pop || pop.classList.contains('hidden')) return;
  const ultraOn = $('#composer-ultra')?.getAttribute('aria-checked') === 'true';
  const badge = $('#co-pop-badge');
  if (badge) {
    badge.textContent = ultraOn ? 'GODMODƎ ON' : 'Standard';
    badge.classList.toggle('is-active', ultraOn);
  }
  const permLabel = $('#composer-permissions-label')?.textContent?.trim() || 'Ask First';
  const projLabel = $('#composer-project-label')?.textContent?.trim() || 'Folder';
  const proxyPerm = $('#co-proxy-permissions-label');
  const proxyProj = $('#co-proxy-project-label');
  if (proxyPerm) proxyPerm.textContent = permLabel;
  if (proxyProj) proxyProj.textContent = projLabel;
}

function isComposerControlOverflowed(el, optionsEl) {
  if (!el || el.classList.contains('hidden')) return false;
  if (!el.checkVisibility?.()) return true;
  if (!optionsEl) return false;
  const er = el.getBoundingClientRect();
  const or = optionsEl.getBoundingClientRect();
  if (er.width <= 0 || er.height <= 0) return true;
  return er.right > or.right + 1 || er.left < or.left - 1;
}

function setComposerOptionsOpen(open) {
  const shell = $('#composer-shell');
  const btn = $('#composer-options-toggle');
  const pop = $('#composer-options-popover');
  if (!shell || !btn) return;
  const next = Boolean(open && shell.classList.contains('composer-compact'));
  if (next && typeof closeAllPopovers === 'function') closeAllPopovers('composer-options');
  shell.classList.toggle('composer-options-open', next);
  btn.setAttribute('aria-expanded', String(next));
  btn.setAttribute('aria-label', next ? 'Close chat controls' : 'Chat controls');
  if (!pop) return;
  if (!next) {
    pop.classList.add('hidden');
    restoreComposerOptionPortals();
    return;
  }
  restoreComposerOptionPortals();
  const optionsEl = $('#composer-options');
  const barW = Math.round($('.composer-toolbar')?.getBoundingClientRect?.().width || shell.getBoundingClientRect().width || 0);
  const narrowIcons = barW > 0 && barW <= 500;

  const ultraEl = $('#composer-ultra');
  const showUltra = Boolean(ultraEl && !ultraEl.classList.contains('hidden'));
  $('#co-row-ultra')?.classList.toggle('hidden', !showUltra);
  if (showUltra) portalComposerControl(ultraEl, $('#co-slot-ultra'));

  const planEl = $('#composer-plan-mode');
  const showPlan = Boolean(planEl && appMode === 'godcode' && !planEl.classList.contains('hidden'));
  $('#co-row-plan')?.classList.toggle('hidden', !showPlan);
  if (showPlan) portalComposerControl(planEl, $('#co-slot-plan'));

  const raceEl = $('#composer-race');
  const showRace = Boolean(raceEl && !raceEl.classList.contains('hidden'));
  $('#co-row-race')?.classList.toggle('hidden', !showRace);
  if (showRace) portalComposerControl(raceEl, $('#co-slot-race'));

  const ctxEl = $('#composer-context-mode');
  const showCtx = Boolean(ctxEl && isComposerControlOverflowed(ctxEl, optionsEl));
  $('#co-row-context')?.classList.toggle('hidden', !showCtx);
  if (showCtx) portalComposerControl(ctxEl, $('#co-slot-context'));

  const effortEl = $('#composer-effort');
  const showEffort = Boolean(effortEl && isComposerControlOverflowed(effortEl, optionsEl));
  $('#co-row-effort')?.classList.toggle('hidden', !showEffort);
  if (showEffort) portalComposerControl(effortEl, $('#co-slot-effort'));

  const permEl = $('#composer-permissions');
  const showPermProxy = Boolean(permEl && !permEl.classList.contains('hidden') && (narrowIcons || isComposerControlOverflowed(permEl, optionsEl)));
  $('#co-row-permissions')?.classList.toggle('hidden', !showPermProxy);

  const projEl = $('#composer-project');
  const showProjProxy = Boolean(projEl && !projEl.classList.contains('hidden') && (narrowIcons || isComposerControlOverflowed(projEl, optionsEl)));
  $('#co-row-project')?.classList.toggle('hidden', !showProjProxy);

  const actionsSlot = $('#co-slot-actions');
  const paramsEl = $('#composer-parameters');
  const cmdsEl = $('#composer-commands');
  if (actionsSlot) {
    if (paramsEl) portalComposerControl(paramsEl, actionsSlot);
    if (cmdsEl) portalComposerControl(cmdsEl, actionsSlot);
  }
  const recBtn = $('#composer-recovery-settings');
  const footSlot = $('#co-slot-foot');
  if (recBtn && footSlot) portalComposerControl(recBtn, footSlot);

  pop.classList.remove('hidden');
  syncComposerOptionsPopoverState();
  positionComposerOptionsPopover();
}

function syncAdaptiveCompactUI() {
  const shell = $('#composer-shell');
  if (shell) {
    const w = Math.round(shell.getBoundingClientRect().width);
    const wasCompact = shell.classList.contains('composer-compact');
    // Leave room for Memory + GODMODE + orchestration controls as well as the
    // model label. A fitting outer rail can still clip its last button at zoom.
    const enterThreshold = appMode === 'godcode' ? 880 : 820;
    const exitThreshold = enterThreshold + 24;
    const manuallySquished = manualComposerHeight !== null && manualComposerHeight <= 72;
    const isCompact = manuallySquished || (w > 0 && (wasCompact ? w < exitThreshold : w < enterThreshold));
    if (isCompact !== wasCompact) {
      shell.classList.toggle('composer-compact', isCompact);
      if (wasCompact && !isCompact) setComposerOptionsOpen(false);
    } else if (isCompact && shell.classList.contains('composer-options-open')) {
      positionComposerOptionsPopover();
    }
  }
  const ws = $('#task-workspace');
  if (ws) {
    const wsW = Math.round(ws.getBoundingClientRect().width);
    const wasWsCompact = ws.classList.contains('workspace-compact');
    const nextWsCompact = wsW > 0 && (wasWsCompact ? wsW < 564 : wsW < 540);
    if (nextWsCompact !== wasWsCompact) ws.classList.toggle('workspace-compact', nextWsCompact);
  }
}

let resizeComposerRaf = 0;
function scheduleResizeComposer() {
  if (manualComposerHeight !== null) {
    resizeComposer();
    return;
  }
  if (resizeComposerRaf) return;
  resizeComposerRaf = requestAnimationFrame(() => {
    resizeComposerRaf = 0;
    resizeComposer();
  });
}

let lastComposerTextLen = 0;
let lastComposerAutoHeightPx = 48;
function resizeComposer(force = false) {
  const input = $('#composer-input');
  if (!input) return;
  if (manualComposerHeight !== null) {
    const nextH = `${manualComposerHeight}px`;
    if (input.style.height !== nextH) input.style.height = nextH;
    lastComposerAutoHeightPx = manualComposerHeight;
    return;
  }
  const len = input.value.length;
  const prevLen = lastComposerTextLen;
  lastComposerTextLen = len;
  if (len === 0) {
    if (force || lastComposerAutoHeightPx !== 48 || input.style.height !== '48px') {
      input.style.height = '48px';
      lastComposerAutoHeightPx = 48;
    }
    return;
  }
  // Growing fast-path: never reset height='auto' (avoids forced synchronous layout thrash on every keystroke).
  if (!force && len >= prevLen) {
    if (lastComposerAutoHeightPx >= 180) return;
    const sh = input.scrollHeight;
    const nextPx = Math.min(180, Math.max(48, sh));
    if (nextPx > lastComposerAutoHeightPx) {
      input.style.height = `${nextPx}px`;
      lastComposerAutoHeightPx = nextPx;
    }
    return;
  }
  // Shrinking fast-path: if already at minimum height, it cannot shrink further.
  if (!force && lastComposerAutoHeightPx <= 48) return;
  input.style.height = 'auto';
  const nextPx = Math.min(180, Math.max(48, input.scrollHeight));
  input.style.height = `${nextPx}px`;
  lastComposerAutoHeightPx = nextPx;
}

let lastComposerInputHasText = null;
let lastComposerInputHasRawText = null;
let lastComposerCountVisible = null;
let composerFastState = null;
function updateComposerInputFast() {
  const input = $('#composer-input');
  if (!input) return;
  const maxLen = input.maxLength > 0 ? input.maxLength : 250000;
  const len = input.value.length;
  const showCount = (maxLen - len) <= maxLen * 0.2;
  if (showCount) setText('#composer-count', `${len.toLocaleString()} / ${maxLen.toLocaleString()} characters`);
  if (lastComposerCountVisible !== showCount) {
    lastComposerCountVisible = showCount;
    setVisible('#composer-count', showCount);
  }
  const hasRaw = len > 0;
  const hasText = hasRaw && Boolean(input.value.trim());
  const key = selectedId || 'welcome';
  const hadErr = composerErrors.delete(key);
  if (hadErr) {
    lastComposerInputHasText = hasText;
    lastComposerInputHasRawText = hasRaw;
    renderComposer();
    return;
  }
  if (lastComposerInputHasText === hasText && lastComposerInputHasRawText === hasRaw) return;
  lastComposerInputHasText = hasText;
  lastComposerInputHasRawText = hasRaw;
  // O(1) send-button & draft-hint update when empty <-> non-empty flips without stop-icon swap.
  const fs = composerFastState;
  if (fs && fs.key === key && !fs.activeStopEligible) {
    const hasPayload = Boolean(hasText || fs.hasNonTextPayload);
    const sendBtn = $('#composer-send');
    if (sendBtn) {
      const nextDisabled = fs.baseSendDisabled || (!hasPayload && !fs.needsConnection);
      if (sendBtn.disabled !== nextDisabled) sendBtn.disabled = nextDisabled;
    }
    const hint = hasRaw
      ? `${fs.baseHint}${fs.baseHint ? ' · ' : ''}${draftStorageAvailable ? 'Draft saved' : 'Draft saved in this window only'}`
      : fs.baseHint;
    setText('#composer-hint', hint);
    return;
  }
  renderComposer();
}

let autoFollowPinned = true;
let lastUpwardScrollAt = 0;
let lastUserScrollAt = 0;
function updateLatestButton() {
  const scroller = $('#task-content');
  if (!scroller) return;
  const distFromBottom = scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight;
  const recentUpward = (Date.now() - lastUpwardScrollAt) < 450;
  if (currentTab === 'timeline') {
    if (distFromBottom <= 16 && !recentUpward) autoFollowPinned = true;
    else if (distFromBottom > 48 || recentUpward) autoFollowPinned = false;
  }
  setVisible('#jump-latest', Boolean(selectedId) && currentTab === 'timeline' && distFromBottom > 95);
}

function extractDraftFileMentions(text, files) {
  if (!text || !text.includes('@') || !Array.isArray(files) || !files.length) return [];
  const pathSet = new Set(files.map(f => f?.path).filter(Boolean));
  const found = [];
  const seen = new Set();
  for (const match of text.matchAll(/(?:^|[\s([{"'`])@([A-Za-z0-9._/@-]+)/g)) {
    const candidate = match[1].replace(/[.,:;!?)\]}'"]+$/, '').replace(/^\.\//, '');
    if (candidate && pathSet.has(candidate) && !seen.has(candidate)) {
      seen.add(candidate);
      found.push(candidate);
    }
  }
  return found;
}

function renderComposerMentions() {
  const row = $('#composer-mentions');
  const input = $('#composer-input');
  if (!row || !input) return;
  const files = selectedData?.task?.id === selectedId ? (selectedData.files || []) : [];
  const mentions = extractDraftFileMentions(input.value, files);
  if (!mentions.length) {
    if (row.innerHTML) row.textContent = '';
    setVisible('#composer-mentions', false);
    return;
  }
  const html = mentions.map(filePath => {
    const slash = filePath.lastIndexOf('/');
    const labelHtml = slash >= 0
      ? `<span class="mention-dir">${escapeHTML(filePath.slice(0, slash + 1))}</span><span class="mention-name">${escapeHTML(filePath.slice(slash + 1))}</span>`
      : `<span class="mention-name">${escapeHTML(filePath)}</span>`;
    return `<span class="composer-mention-pill" role="listitem" title="${escapeHTML(filePath)}"><span class="mention-at" aria-hidden="true">@</span><span class="mention-path">${labelHtml}</span><button type="button" class="mention-remove" data-remove-mention="${escapeHTML(filePath)}" aria-label="Remove @${escapeHTML(filePath)}" title="Remove @${escapeHTML(filePath)}">×</button></span>`;
  }).join('');
  if (row.innerHTML !== html) row.innerHTML = html;
  setVisible('#composer-mentions', true);
}

function removeDraftMention(filePath) {
  const input = $('#composer-input');
  if (!input || !filePath) return;
  const escaped = filePath.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp(`(^|[\\s([{"'\`])@(?:\\./)?${escaped}(?=$|[\\s.,:;!?)\\]}'"\`])`, 'g');
  const next = input.value.replace(re, '$1').replace(/ {2,}/g, ' ').replace(/^ +/gm, '');
  input.value = next;
  captureComposerDraft();
  resizeComposer();
  renderComposer();
  input.focus();
}

function renderComposer() {
  const input = $('#composer-input');
  if (!input) return;
  const key = selectedId || 'welcome';
  if (composerScope !== key) {
    window.G0DDictation?.flushAndStop?.();
    captureComposerDraft();
    flushComposerDraftStorage();
    composerScope = key;
    input.value = composerDrafts.get(key) || '';
    lastComposerInputHasText = Boolean(input.value.trim());
    lastComposerInputHasRawText = input.value.length > 0;
    resizeComposer(true);
  }
  lastComposerInputHasText = Boolean(input.value.trim());
  lastComposerInputHasRawText = input.value.length > 0;
  const task = selectedData?.task?.id === selectedId ? selectedData.task : null;
  const loading = Boolean(selectedId && !task);
  const active = task && (ACTIVE.has(task.status) || task.draining);
  const cancelled = task?.status === 'cancelled';
  const busy = messageBusyTasks.has(key);
  const online = $('#connection')?.classList.contains('online');
  // A disabled box loses the keyboard. Give it back once the new chat has loaded, unless the person moved on.
  if (loading && !input.disabled && document.activeElement === input) composerFocusHeld = true;
  input.disabled = loading || cancelled;
  if (composerFocusHeld && !loading) {
    composerFocusHeld = false;
    if (!cancelled && (!document.activeElement || document.activeElement === document.body)) input.focus({ preventScroll: true });
  }
  input.maxLength = 250000;
  const remaining = input.maxLength - input.value.length;
  const showCountNow = remaining <= input.maxLength * .2;
  if (showCountNow) setText('#composer-count', `${input.value.length.toLocaleString()} / ${input.maxLength.toLocaleString()} characters`);
  if (lastComposerCountVisible !== showCountNow) {
    lastComposerCountVisible = showCountNow;
    setVisible('#composer-count', showCountNow);
  }
  const queueing = task && (ACTIVE.has(task.status) || task.pendingMessages?.length || task.deferredMessages?.length);
  if (typeof renderConversationControls === 'function') renderConversationControls(task);
  const primary = newConversationProviders()[0];
  const preferred = providerById(primary);
  const needsConnection = !selectedId && !primary;
  if (needsConnection) window.SetupUI?.syncWelcome();
  input.placeholder = !selectedId
    ? (pendingProject?.name ? `Work in ${pendingProject.name}…` : needsConnection ? 'Draft a message…' : 'Ask anything…')
    : queueing ? 'Add instructions…'
    : task?.codeWorkspace ? 'Follow up, or type /build to propose an edit…' : 'Follow up…';
  const dictating = Boolean(window.G0DDictation?.isActive?.());
  const hasPayload = Boolean(window.codingPane?.pending().length || input.value.trim() || composerAttachments.length || composerFileAttachments.length || dictating);
  const needs = clipRequirements();
  const mediaIssue = clipIssue(task, needs);
  if (needs.length) updateAttachmentNotice(mediaIssue);
  const canStop = Boolean(task && ACTIVE.has(task.status) && !task.draining && !isCrewBusy(task) && !hasPayload && !busy && online);
  const sendBtn = $('#composer-send');
  if (sendBtn) {
    sendBtn.dataset.composerStop = canStop ? '1' : '';
    sendBtn.classList.toggle('is-stop-mode', canStop);
    sendBtn.disabled = canStop ? Boolean(actionBusy) : (attachmentReads > 0 || Boolean(mediaIssue) || !online || loading || task?.draining || task?.sourceBusy || sourceActionBusy || isCrewBusy(task) || cancelled || busy || (Boolean(selectedId) && actionBusy) || (!hasPayload && !needsConnection));
    const sendLabel = canStop ? 'Stop generation' : busy ? 'Sending message' : needsConnection ? 'Connect to send' : queueing ? ($('#composer-delivery')?.value === 'steer' ? 'Steer current turn' : 'Queue next message') : 'Send message';
    sendBtn.setAttribute('aria-label', sendLabel);
    sendBtn.title = canStop ? 'Stop current turn (Esc)' : mediaIssue || sendLabel;
    sendBtn.setAttribute('aria-busy', String(busy));
    const iconMode = canStop ? 'stop' : needsConnection ? 'connect' : 'send';
    if (sendBtn.dataset.iconMode !== iconMode) {
      sendBtn.dataset.iconMode = iconMode;
      syncComposerShortcutHints();
      sendBtn.innerHTML = needsConnection ? 'Connect to send' : canStop
        ? '<svg viewBox="0 0 20 20" aria-hidden="true"><rect x="5" y="5" width="10" height="10" rx="2" fill="currentColor" stroke="none"/></svg>'
        : '<svg viewBox="0 0 20 20" aria-hidden="true"><path d="M10 15V4M5 9l5-5 5 5"/></svg>';
    }
  }
  $('#composer-project').disabled = loading || createBusy;
  $('#composer-model').disabled = loading || createBusy;
  document.body.classList.toggle('is-home-view', !selectedId);
  const label = projectLabel(task);
  const attachedPending = !task && pendingProject?.path ? pendingProject : null;
  setVisible('#composer-code-prefix', Boolean(task?.codeWorkspace));
  setText('#composer-project-label', task?.codeWorkspace ? task.codeWorkspace.repository : label || attachedPending?.name || 'Folder');
  $('#composer-project').classList.toggle('has-project', Boolean(task?.codeWorkspace || task?.sourcePath || attachedPending));
  const race = task ? task.answerRace : RecoveryUI.preferences().answerRace;
  const pendingNextId = task && Array.isArray(task.pendingProviders) && task.pendingProviders.length ? task.pendingProviders[0] : null;
  const cleanModel = (p, fallback) => {
    const raw = p ? (p.label || p.model || p.id) : fallback;
    if (!raw || raw === 'Auto' || raw === 'Connect model') return raw;
    return typeof window.formatCleanModelName === 'function' ? window.formatCleanModelName(p || raw) : raw;
  };
  const currentModelLabel = task
    ? cleanModel(providerById(task.providerId), task.providerId || cleanModel(preferred, 'Auto'))
    : cleanModel(preferred, 'Connect model');
  const pendingNextLabel = pendingNextId ? cleanModel(providerById(pendingNextId), pendingNextId) : '';
  const activeModelObj = race
    ? 'conclave'
    : pendingNextId
      ? (providerById(pendingNextId) || pendingNextId)
      : (task ? (providerById(task.providerId) || task.providerId || preferred) : preferred);
  const composerModelIconEl = $('#composer-model-icon');
  if (composerModelIconEl && window.G0DModelIcons) {
    const brandId = window.G0DModelIcons.resolveBrand(activeModelObj);
    if (composerModelIconEl.dataset.brandKey !== brandId) {
      composerModelIconEl.dataset.brandKey = brandId;
      composerModelIconEl.innerHTML = window.G0DModelIcons.svg(brandId, { size: 14 });
    }
  }
  const curEffort = activeEffort(task);
  const effortTag = { fast: 'Fast', medium: 'Med', high: 'High', max: 'Max' }[curEffort] || '';
  const ultraAutoSingle = !needs.length && !task && !race && state.router?.mode === 'auto_route' && preferred;
  const baseModelDisplay = race
    ? `${race.models?.length || 2} Conclave writers`
    : pendingNextLabel
      ? `Next: ${pendingNextLabel}`
      : ultraAutoSingle
        ? 'Auto'
        : currentModelLabel;
  setText('#composer-model-name', baseModelDisplay);
  setText('#composer-model-effort', !race && effortTag && !['Choose model', 'Connect model'].includes(baseModelDisplay) ? ` · ${effortTag}` : '');
  $('#composer-model').classList.toggle('is-queued-model', Boolean(pendingNextLabel && !race));
  $('#composer-project').title = attachedPending
    ? `Attached project (${attachedPending.mode === 'worktree' ? 'Git Worktree' : 'Isolated Copy'}): ${attachedPending.path} — click to switch or detach`
    : task?.workspaceKind === 'conversation'
      ? (task.codeWorkspace ? 'Open GodCode or switch repository' : 'Attach a repository to this chat')
      : task ? 'Project locations, recent repos, and worktrees' : 'Choose a recent project, browse a folder, or drop one here';
  setVisible('#composer-permissions', true);
  $('#composer-permissions').disabled = loading || cancelled;
  const permRulesNow = task && Array.isArray(task.permissionRules)
    ? task.permissionRules
    // Not loaded is not the same as no rules, which would read as YOLO.
    : (Array.isArray(state.permissions?.rules) ? state.permissions.rules : null);
  const shortPermLabel = typeof permissionSummary === 'function' ? permissionSummary(permRulesNow) : 'Permissions';
  setText('#composer-permissions-label', shortPermLabel);
  $('#composer-permissions').classList.toggle('is-yolo', shortPermLabel.startsWith('YOLO'));
  $('#composer-permissions').title = `Permission Gate: ${shortPermLabel} (Shift+Tab to cycle, click to choose)`;
  $('#composer-model').title = race
    ? 'View the Conclave writers and judge'
    : pendingNextLabel
      ? `Queued for your next message: ${pendingNextLabel} (current response continues on ${currentModelLabel})`
      : task && ACTIVE.has(task.status)
        ? 'Select a model for your next message while this response finishes'
        : task ? 'Change model for this chat' : 'Choose or connect a model';
  setVisible('#composer-connect', !task && Boolean(composerErrors.get(key)) && !preferred);
  renderRecoveryControl(task, loading || !online);
  renderAutopilotBanner(task);
  renderPlanModeControl(task, loading || !online);
  renderEffortControl(task, loading || !online);
  renderContextModeControl(task, loading || !online);
  const optToggle = $('#composer-options-toggle');
  if (optToggle) {
    const ultraOn = $('#composer-ultra')?.getAttribute('aria-checked') === 'true';
    const planOn = Boolean(task ? task.planMode : draftPlanMode);
    const activeFlags = [];
    if (ultraOn) activeFlags.push('GODMODƎ On');
    const routerMode = state.router?.mode || ultraRouterData?.settings?.mode || '';
    if (race || ['auto_route', 'auto_arena'].includes(routerMode)) activeFlags.push('Smart Router');
    if (planOn) activeFlags.push('Plan Mode');
    optToggle.title = activeFlags.length
      ? `Chat controls (${activeFlags.join(' · ')})`
      : 'Chat controls';
    syncComposerOptionsPopoverState();
  }
  renderPlanReadyBanner(task, loading || !online);
  renderApprovalBanner(task, loading || !online);
  renderQuestionBanner(task, loading || !online);
  renderTimersBanner(task);
  renderTodoStrip(task);
  renderComposerMentions();
  let hint = '';
  if (!online) hint = 'Connecting…';
  else if (loading) hint = 'Loading…';
  else if (cancelled) hint = 'Cancelled. Start a new task.';
  else if (task?.pendingApproval) hint = `Approval required for ${task.pendingApproval.tool || 'tool call'}.`;
  else if (task?.draining) hint = 'Stopping…';
  else if (task?.sourceBusy || sourceActionBusy) hint = 'Updating source files…';
  else if (isCrewBusy(task)) hint = selectedData?.crew?.status === 'ready' ? 'Review or dismiss the crew candidate to continue.' : selectedData?.crew?.status === 'paused' ? 'Resume or cancel the crew to continue.' : 'Crew working. Your draft stays saved.';
  else if (task?.status === 'recovering' && task.routing?.pendingRetry?.retryAt > Date.now()) hint = '';
  else if (active && currentTab !== 'timeline') {
    const recent = [...(selectedData?.events || [])].reverse().find(event => ['model.request','race.dispatched','tool.started','tool.completed','evaluation.started','model.switched','reframe.applied','routing.profile_changed','routing.retry_scheduled'].includes(event.type));
    const isThisStream = streamTaskId === task.id;
    const phase = RecoveryUI.harnessStatus(task, recent, {
      hasText: isThisStream && Boolean(streamText),
      thinkingActive: isThisStream && Boolean(streamThinkingActive),
      toolName: isThisStream ? streamToolName : '',
    });
    const elapsed = recent ? Math.max(0, Date.now() - Date.parse(recent.time)) : 0;
    hint = `${phase}${Number.isFinite(elapsed) ? ` · ${duration(elapsed)}` : ''}`;
  }
  else if (task?.pendingMessages?.length || task?.deferredMessages?.length) hint = 'Send a queued message now, or resume to continue.';
  else if (busy) hint = 'Sending…';
  const baseHint = hint;
  const hasNonTextPayload = Boolean(window.codingPane?.pending().length || composerAttachments.length || composerFileAttachments.length || dictating);
  composerFastState = {
    key,
    baseHint,
    hasNonTextPayload,
    needsConnection,
    activeStopEligible: Boolean(task && ACTIVE.has(task.status) && !task.draining && !isCrewBusy(task) && !busy && online),
    baseSendDisabled: Boolean(attachmentReads > 0 || Boolean(mediaIssue) || !online || loading || task?.draining || task?.sourceBusy || sourceActionBusy || isCrewBusy(task) || cancelled || busy || (Boolean(selectedId) && actionBusy)),
  };
  if (input.value) hint += `${hint ? ' · ' : ''}${draftStorageAvailable ? 'Draft saved' : 'Draft saved in this window only'}`;
  setText('#composer-hint', hint);
  const error = composerErrors.get(key);
  setText('#composer-error', error || '');
  setVisible('#composer-error', Boolean(error));
}

function renderRecoveryControl(task, loading = false) {
  const view = RecoveryUI.presentation(task, Date.now(), newConversationProviders());
  const racing = task ? task.answerRace : RecoveryUI.preferences().answerRace;
  const routerMode = state.router?.mode || ultraRouterData?.settings?.mode || 'off';
  const ultraRouting = routerMode === 'auto_route' || routerMode === 'auto_arena';
  const ultraOn = Boolean(racing) || ultraRouting;
  $('#main-content').classList.toggle('ultra-active', ultraOn);
  // Race is launched from Conclave. Keep the legacy anchor hidden.
  $('#composer-race').classList.toggle('race-enabled', ultraOn);
  const arenaN = racing?.models?.length || state.router?.arenaSize || ultraRouterData?.settings?.arenaSize || 3;
  const allowUltra = !task || task.workspaceKind === 'conversation';
  const activeUltraForm = !allowUltra
    ? 'off'
    : (racing ? 'manual_arena' : (routerMode === 'auto_route' || routerMode === 'auto_arena' ? routerMode : 'off'));
  const raceLabel = activeUltraForm === 'auto_route'
    ? 'Auto'
    : activeUltraForm === 'auto_arena'
      ? `Conclave ${arenaN}×`
      : activeUltraForm === 'manual_arena'
        ? `Custom ${arenaN}×`
        : 'Smart Router';
  const raceLabelEl = $('#composer-race-label');
  if (raceLabelEl) raceLabelEl.textContent = raceLabel;
  else $('#composer-race').textContent = `${raceLabel} ⌄`;
  const composerFormEl = $('#composer-form');
  if (composerFormEl) {
    if (activeUltraForm === 'off') composerFormEl.removeAttribute('data-ultra-mode');
    else composerFormEl.setAttribute('data-ultra-mode', activeUltraForm);
  }
  const raceDisabled = loading || Boolean(task?.draining) || ACTIVE.has(task?.status);
  const ultraStripEl = $('#ultra-mode-strip');
  if (ultraStripEl) {
    ultraStripEl.disabled = raceDisabled;
    if (activeUltraForm === 'off') {
      ultraStripEl.classList.add('hidden');
      ultraStripEl.textContent = '';
      delete ultraStripEl.dataset.lastHtml;
    } else {
      const metaMode = state.router?.metacognition || 'smart';
      const metaBadge = metaMode === 'auto_forge' ? '<span class="ultra-strip-pill">Auto-Forge</span>' : '';
      let leftHtml = '';
      let rightHtml = '';
      if (activeUltraForm === 'auto_route') {
        leftHtml = '<span class="ultra-strip-title">Smart Router</span><span class="ultra-strip-sep" aria-hidden="true">·</span><span class="ultra-strip-mode">Auto</span>';
        rightHtml = `${metaBadge}<span class="ultra-strip-detail">Local ratings</span>`;
      } else if (activeUltraForm === 'auto_arena') {
        const pips = Array.from({ length: arenaN }, () => '<span class="ultra-pip" aria-hidden="true"></span>').join('');
        leftHtml = `<span class="ultra-strip-title">Smart Router</span><span class="ultra-strip-sep" aria-hidden="true">·</span><span class="ultra-strip-mode">${arenaN}× Conclave Race</span>`;
        rightHtml = `${metaBadge}<span class="ultra-strip-pips" aria-hidden="true">${pips}<span class="ultra-strip-arrow">→</span><span class="ultra-strip-judge">Judge</span></span>`;
      } else {
        const writerIds = Array.isArray(racing?.models) ? racing.models : [];
        const icons = writerIds.slice(0, 4).map(id => {
          const p = providerById(id) || id;
          return window.G0DModelIcons ? `<span class="ultra-writer-ico">${window.G0DModelIcons.svg(p, { size: 12 })}</span>` : '<span class="ultra-pip"></span>';
        }).join('');
        leftHtml = `<span class="ultra-strip-sigil" aria-hidden="true">◈</span><span class="ultra-strip-title">Smart Router</span><span class="ultra-strip-sep" aria-hidden="true">·</span><span class="ultra-strip-mode">Custom ${writerIds.length || arenaN}×</span>`;
        rightHtml = `${metaBadge}<span class="ultra-strip-pips">${icons}<span class="ultra-strip-arrow" aria-hidden="true">→</span><span class="ultra-strip-judge">◈ Judge</span></span>`;
      }
      const nextHtml = `<span class="ultra-strip-left">${leftHtml}</span><span class="ultra-strip-right">${rightHtml}</span>`;
      if (ultraStripEl.dataset.lastHtml !== nextHtml) {
        ultraStripEl.dataset.lastHtml = nextHtml;
        ultraStripEl.innerHTML = nextHtml;
      }
      ultraStripEl.classList.remove('hidden');
    }
  }
  $('#composer-race').title = routerMode === 'auto_route' && !racing
    ? 'Smart Router · Auto'
    : ultraOn
      ? (view.enabled ? 'Smart Router + G0DM0D3 active · Click to configure' : 'Smart Router active · Click to configure')
      : 'Smart Router · Choose a model automatically or compare answers';
  $('#composer-race').disabled = loading || Boolean(task?.draining) || ACTIVE.has(task?.status);

  setText('#composer-ultra-label', view.label === 'G0DM0D3' || view.label === 'GodMode' ? 'GODMODƎ' : view.label);
  $('#composer-ultra-label').classList.toggle('wordmark', view.label === 'G0DM0D3' || view.label === 'GodMode');
  setText('#composer-ultra-state', view.state);
  const kv = task?.routing?.lastKvTelemetry;
  const fmtTok = (n) => n >= 1000 ? `${(n / 1000).toFixed(n >= 10000 ? 0 : 1)}K` : String(n);
  const kvSuffix = (kv && kv.contextWindow > 0 && (kv.isLocal || kv.utilizationPct >= 55))
    ? (kv.usedTokens > 0 ? ` · ${fmtTok(kv.usedTokens)} / ${fmtTok(kv.contextWindow)} KV (${kv.utilizationPct}%)` : ` · ${fmtTok(kv.contextWindow)} KV`)
    : '';
  setText('#composer-recovery-status', (routerMode === 'auto_route' && !racing
    ? (task?.blocker?.message || (view.enabled ? 'Smart Router · Auto with Godmode recovery' : 'Smart Router · Auto'))
    : ultraOn
      ? (task?.blocker?.message || (view.enabled ? 'G0DM0D3 + Smart Router · parallel writers with adaptive recovery fallback' : 'Smart Router · Parallel drafts and a judge'))
      : view.detail) + kvSuffix);
  const recoveryStrip = document.querySelector('.recovery-strip');
  if (recoveryStrip) {
    // Keep the composer footer clean; retry/call caps and blockers surface in the chat history when they occur.
    recoveryStrip.classList.add('is-idle');
  }
  $('#composer-ultra').setAttribute('aria-checked', String(view.enabled));
  $('#composer-ultra').classList.toggle('enabled', view.enabled);
  $('#composer-ultra').disabled = loading || Boolean(task?.draining) || isCrewBusy(task) || task?.status === 'cancelled' || (typeof settingsBusy !== 'undefined' && settingsBusy) || (typeof recoveryToggleBusy !== 'undefined' && recoveryToggleBusy);
  $('#composer-ultra').title = (ultraOn
    ? (view.enabled ? 'G0DM0D3 recovery is active alongside Smart Router (auto-recovers errors, declines & output limits).' : 'Turn on G0DM0D3 to auto-recover Smart Router errors, declines & output limits.')
    : view.detail);
  setText('#inspector-recovery-state', routerMode === 'auto_route' && !racing
    ? `Smart Router · Auto${view.enabled ? ' with Godmode recovery' : ''}`
    : ultraOn
      ? (view.enabled ? `Smart Router · ${arenaN} writers, a judge and Godmode recovery.` : `Smart Router · ${arenaN} writers and a judge.`)
      : `${view.label} · ${view.state}. ${view.detail}.`);
}

function renderPlanModeControl(task, loading = false) {
  const button = $('#composer-plan-mode');
  if (!button) return;
  const enabled = task ? Boolean(task.planMode) : draftPlanMode;
  button.classList.toggle('godcode-only', !enabled);
  const active = task && (ACTIVE.has(task.status) || task.draining);
  const completedNonChat = Boolean(task && task.status === 'completed' && task.workspaceKind !== 'conversation');
  const terminalLocked = Boolean(task && (task.status === 'cancelled' || completedNonChat));
  button.setAttribute('aria-checked', String(enabled));
  button.classList.toggle('enabled', enabled);
  button.disabled = loading || planModeBusy || Boolean(active) || isCrewBusy(task) || terminalLocked;
  setText('#composer-plan-label', enabled ? 'Plan' : 'Build');
  button.title = task?.status === 'cancelled'
    ? 'Cancelled tasks cannot change mode.'
    : completedNonChat
      ? 'Task is completed. Send a follow-up message to continue in Plan or Build mode.'
      : enabled
        ? 'Plan Mode active (read-only research & planning). Click or type /build to allow edits.'
        : 'Build Mode active. Click or type /plan for read-only planning.';
}

const CONTEXT_MODE_META = Object.freeze({
  clean: { label: 'Clean', title: 'Clean Slate', icon: '○', desc: 'No cross-chat memory, Twin, or learned tuning. Current chat history remains; start a new chat for a clean evaluation.' },
  minimal: { label: 'Minimal', title: 'Minimal Memory', icon: '◔', desc: 'Core memories only (top 3 · 900 chars); no cross-chat summaries' },
  unified: { label: 'Memory', title: 'Unified Context', icon: '◑', desc: 'Saved memories (top 8 · 2.4k chars) + 5 active projects & 6 recent chats (default)' },
  full: { label: 'Deep', title: 'Deep Recall', icon: '●', desc: 'Up to 80 memories + episodes (36k chars), 100 recent sessions, 12 cross-chat excerpts & active Loops' },
});

function activeContextMode(task) {
  if (state.privacy?.settings?.ephemeralSession) return 'clean';
  const raw = String(task ? (task.contextMode || 'unified') : draftContextMode).toLowerCase();
  return Object.hasOwn(CONTEXT_MODE_META, raw) ? raw : 'unified';
}

function renderContextModeControl(task, loading = false) {
  const button = $('#composer-context-mode');
  if (!button) return;
  const globalEphemeral = Boolean(state.privacy?.settings?.ephemeralSession);
  const mode = activeContextMode(task);
  const meta = CONTEXT_MODE_META[mode] || CONTEXT_MODE_META.unified;
  const active = task && (ACTIVE.has(task.status) || task.draining);
  const cancelled = Boolean(task && task.status === 'cancelled');
  button.dataset.contextMode = mode;
  button.classList.toggle('is-clean-slate', mode === 'clean');
  button.classList.toggle('enabled', mode !== 'clean');
  button.disabled = loading || contextModeBusy || globalEphemeral || isCrewBusy(task) || cancelled;
  button.title = globalEphemeral
    ? 'Global Ephemeral Session is enabled: memory recall and learning are off; chat transcripts remain saved.'
    : active
      ? `Context density: ${meta.title} — changes apply on the next turn.`
      : `Context density: ${meta.title} — ${meta.desc}`;
  setText('#composer-context-label', globalEphemeral ? 'Clean' : meta.label);
}

async function setContextMode(task = null, nextMode = 'unified') {
  if (contextModeBusy) return false;
  if (state.privacy?.settings?.ephemeralSession) {
    toast('Global Ephemeral Session is on in Settings → Privacy.');
    return false;
  }
  const normalized = Object.hasOwn(CONTEXT_MODE_META, String(nextMode || '').toLowerCase())
    ? String(nextMode).toLowerCase()
    : 'unified';
  const meta = CONTEXT_MODE_META[normalized];
  if (!task) {
    draftContextMode = normalized;
    renderContextModeControl(null, false);
    toast(`Context density: ${meta.title} — ${meta.desc}`);
    return true;
  }
  const wasActive = Boolean(ACTIVE.has(task.status) || task.draining);
  contextModeBusy = true;
  renderContextModeControl(task, false);
  try {
    const res = await api(`/api/tasks/${encodeURIComponent(task.id)}/context-mode`, {
      method: 'POST',
      body: JSON.stringify({ mode: normalized }),
    });
    if (selectedData && res.task && selectedData.task?.id === task.id) {
      renderSelected({ ...selectedData, task: res.task }, true);
    }
    toast(wasActive ? `Context density set to ${meta.title} (applies next turn).` : `Context density set to ${meta.title}.`);
    return true;
  } catch (err) {
    toast(err?.message || 'Could not change context density.');
    return false;
  } finally {
    contextModeBusy = false;
    renderContextModeControl(selectedData?.task || null, false);
  }
}

async function toggleContextMode(task = null) {
  const cur = activeContextMode(task);
  return setContextMode(task, cur === 'clean' ? 'unified' : 'clean');
}

function activeEffort(task) {
  const raw = String(task?.pendingEffort || task?.effort || draftEffort || 'medium').toLowerCase();
  return Object.hasOwn(EFFORT_META, raw) ? raw : 'medium';
}

function renderEffortControl(task, loading = false) {
  const button = $('#composer-effort');
  if (!button) return;
  const level = activeEffort(task);
  const meta = EFFORT_META[level];
  const active = Boolean(task && (ACTIVE.has(task.status) || task.draining));
  button.dataset.effort = level;
  button.disabled = loading || effortBusy || task?.status === 'cancelled';
  setText('#composer-effort-icon', meta.icon);
  setText('#composer-effort-label', meta.label);
  button.title = `Thinking effort: ${meta.label} — ${meta.desc}${active ? ' · Changes apply to next turn' : ''} (/effort fast | medium | high | max)`;
}

async function setEffortLevel(task, level) {
  const normalized = String(level || '').toLowerCase();
  if (!Object.hasOwn(EFFORT_META, normalized)) {
    toast('Effort must be fast, medium, high, or max.');
    return false;
  }
  if (effortBusy || task?.status === 'cancelled') return false;
  const saveDraft = () => {
    draftEffort = normalized;
    try { localStorage.setItem('g0dc0d3.effort', normalized); } catch {}
  };
  if (!task) {
    saveDraft();
    renderComposer();
    toast(`Effort set to ${EFFORT_META[normalized].label}.`);
    return true;
  }
  effortBusy = true;
  const runningNow = Boolean(ACTIVE.has(task.status) || task.draining);
  renderEffortControl(task, false);
  try {
    const res = await api(`/api/tasks/${encodeURIComponent(task.id)}/effort`, {
      method: 'PATCH',
      body: JSON.stringify({ effort: normalized }),
    });
    saveDraft();
    if (selectedData && res.task && selectedData.task?.id === task.id) {
      renderSelected({ ...selectedData, task: res.task }, true);
    }
    const label = EFFORT_META[normalized].label;
    if (res.task?.pendingEffort) toast(`Queued ${label} for the next model.`);
    else toast(runningNow ? `Effort set to ${label} — applies to next turn.` : `Effort set to ${label}.`);
    return true;
  } catch (error) {
    toast(error.message || 'Could not update thinking effort.');
    return false;
  } finally {
    effortBusy = false;
    renderEffortControl(selectedData?.task || null, false);
  }
}

function renderPlanReadyBanner(task, loading = false) {
  const banner = $('#plan-ready-banner');
  if (!banner) return;
  const planActuallyReady = Boolean(task && task.planMode === true && task.blocker?.code === 'PLAN_READY' && !ACTIVE.has(task.status) && !TERMINAL.has(task.status) && !task.draining && task.status !== 'queued');
  const dismissed = Boolean(task && planBannerDismissedVersion.get(task.id) === Number(task.version));
  const show = planActuallyReady && !dismissed;
  setVisible('#plan-ready-banner', show);
  if (!show) return;
  const approveBtn = $('#plan-approve-build');
  const refineBtn = $('#plan-keep-refining');
  const busy = loading || planModeBusy || actionBusy || isCrewBusy(task) || Boolean(task.sourceBusy || sourceActionBusy);
  if (approveBtn) {
    approveBtn.disabled = busy;
    approveBtn.textContent = planModeBusy ? 'Switching to Build…' : 'Approve & Build →';
  }
  if (refineBtn) refineBtn.disabled = busy;
}

async function approvePlanAndBuild(task) {
  if (!task || planModeBusy || actionBusy) return;
  const targetId = task.id;
  planModeBusy = true;
  renderPlanModeControl(task, false);
  renderPlanReadyBanner(task, false);
  try {
    const modeRes = await api(`/api/tasks/${encodeURIComponent(targetId)}/plan-mode`, { method: 'POST', body: JSON.stringify({ enabled: false }) });
    planBannerDismissedVersion.delete(targetId);
    if (selectedData && modeRes.task && selectedData.task?.id === targetId) {
      renderSelected({ ...selectedData, task: modeRes.task }, true);
    }
    const resumeRes = await api(`/api/tasks/${encodeURIComponent(targetId)}/resume`, { method: 'POST', body: '{}' });
    if (selectedData && resumeRes.task && selectedData.task?.id === targetId) {
      renderSelected({ ...selectedData, task: resumeRes.task }, true);
    }
    toast('Plan approved — switched to Build Mode and executing.');
    await refresh();
  } catch (error) {
    composerErrors.set(targetId, error.message);
    toast(error.message);
    renderComposer();
  } finally {
    planModeBusy = false;
    renderPlanModeControl(selectedData?.task || null, false);
    renderPlanReadyBanner(selectedData?.task || null, false);
  }
}

async function compactTaskAction(task) {
  if (!task || stripActionBusy) return false;
  stripActionBusy = true;
  renderTaskMetaStrip(task);
  try {
    const response = await api(`/api/tasks/${encodeURIComponent(task.id)}/compact`, { method: 'POST', body: '{}' });
    if (selectedData && response.task && selectedData.task?.id === task.id) renderSelected({ ...selectedData, task: response.task }, true);
    toast('Context compacted into a fresh-eyes working summary.');
    await refresh();
    return true;
  } catch (error) {
    composerErrors.set(task.id, error.message);
    toast(error.message);
    renderComposer();
    return false;
  } finally {
    stripActionBusy = false;
    if (selectedData?.task) renderTaskMetaStrip(selectedData.task);
  }
}

async function rewindTaskAction(task, steps = 1) {
  if (!task || stripActionBusy) return false;
  stripActionBusy = true;
  renderTaskMetaStrip(task);
  try {
    const response = await api(`/api/tasks/${encodeURIComponent(task.id)}/rewind`, { method: 'POST', body: JSON.stringify({ steps }) });
    checkpointsCacheKey = '';
    // Do not draw the new task with the old files: the next refresh would find nothing new and keep them on screen.
    toast(`Rewound ${response.rewind?.steps || steps} checkpoint(s) to ${response.rewind?.toHash || 'previous commit'}.`);
    await refresh();
    return true;
  } catch (error) {
    composerErrors.set(task.id, error.message);
    toast(error.message);
    renderComposer();
    return false;
  } finally {
    stripActionBusy = false;
    if (selectedData?.task) renderTaskMetaStrip(selectedData.task);
  }
}

function formatWaitDuration(isoOrMs) {
  const ts = typeof isoOrMs === 'number' ? isoOrMs : Date.parse(isoOrMs || '');
  if (!Number.isFinite(ts)) return '';
  const secs = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (secs < 60) return `${secs}s`;
  const mins = Math.floor(secs / 60);
  const rem = secs % 60;
  return `${mins}m ${String(rem).padStart(2, '0')}s`;
}

function renderGlobalApprovalBar() {
  const bar = $('#global-approval-bar');
  if (!bar) return;
  const waiting = [];
  for (const task of state.tasks || []) {
    if (!task || task.status === 'cancelled' || task.crewMember) continue;
    const reason = task.pendingApproval ? 'Approval · ' + (task.pendingApproval?.tool || task.pendingApprovalTool || 'tool call')
      : task.pendingQuestion ? 'Question to answer'
      : task.interrupted || task.blocker?.code === 'OUTCOME_UNKNOWN' ? 'Check interrupted step'
      : task.outcome?.label === 'Not finished' ? 'Not finished' : '';
    if (!reason) continue;
    const time = Date.parse(task.waitingSince || task.pendingApproval?.requestedAt || task.pendingQuestion?.createdAt || task.updatedAt || '');
    waiting.push({ task, reason, time });
  }
  waiting.sort((a, b) => (a.time || Infinity) - (b.time || Infinity));
  setText('#approval-inbox-count', String(waiting.length));
  if (!waiting.length) {
    bar.classList.add('hidden');
    bar.open = false;
    $('#approval-inbox-list').replaceChildren();
    delete $('#approval-inbox-list').dataset.html;
    return;
  }
  const list = $('#approval-inbox-list');
  const html = waiting.map(({ task: t, reason, time }) => {
    const requested = Number.isFinite(time) ? new Date(time).toLocaleString() : '';
    return `<button type="button" class="approval-inbox-item" data-jump-approval-task="${escapeHTML(t.id)}"><strong>${escapeHTML(t.title || 'Conversation')}</strong><span>${escapeHTML(reason)}</span>${requested ? `<small>${escapeHTML(requested)}</small>` : ''}</button>`;
  }).join('');
  // Keep the disclosure and focused row intact during ordinary state refreshes.
  if (list.dataset.html !== html) { list.innerHTML = html; list.dataset.html = html; }
  bar.classList.remove('hidden');
}

$('#global-approval-bar')?.addEventListener('click', event => {
  const btn = event.target.closest('[data-jump-approval-task]');
  if (!btn) return;
  $('#global-approval-bar').open = false;
  const tid = btn.dataset.jumpApprovalTask;
  if (tid && typeof selectTask === 'function') selectTask(tid);
});

let approvalExplanation = null;
let approvalExplainBusyKey = '';

function renderApprovalOverseerNote(noteEl, entry) {
  if (!noteEl) return;
  noteEl.textContent = '';
  if (!entry) {
    noteEl.classList.add('hidden');
    return;
  }
  noteEl.classList.remove('hidden');
  const head = document.createElement('div');
  head.className = 'approval-overseer-head';
  const rec = ['allow', 'caution', 'deny'].includes(entry.recommendation) ? entry.recommendation : 'caution';
  const badge = document.createElement('span');
  badge.className = `approval-rec-pill approval-rec-${rec}`;
  badge.textContent = rec === 'allow' ? '✦ Recommend Allow' : rec === 'deny' ? '✦ Recommend Deny' : '✦ Proceed with caution';
  head.append(badge);
  if (entry.recommendationReason) {
    const why = document.createElement('span');
    why.className = 'approval-overseer-why';
    why.textContent = entry.recommendationReason;
    head.append(why);
  }
  noteEl.append(head);
  if (entry.summary) {
    const sum = document.createElement('p');
    sum.className = 'approval-overseer-summary';
    sum.textContent = entry.summary;
    noteEl.append(sum);
  }
  if (entry.risks) {
    const risk = document.createElement('p');
    risk.className = 'approval-overseer-risks';
    const label = document.createElement('strong');
    label.textContent = 'Risk: ';
    risk.append(label, document.createTextNode(entry.risks));
    noteEl.append(risk);
  }
}

function renderApprovalBanner(task, loading = false) {
  renderGlobalApprovalBar();
  const banner = $('#approval-banner');
  if (!banner) return;
  const approval = task?.pendingApproval || null;
  const show = Boolean(approval && !task.draining && !ACTIVE.has(task.status) && task.status !== 'cancelled');
  setVisible('#approval-banner', show);
  const moreBtn = $('#approval-more-btn');
  const moreMenu = $('#approval-more-menu');
  const requestKey = show ? JSON.stringify([task.id, approval.id, approval.argsHash]) : '';
  if (!show || banner.dataset.requestKey !== requestKey || approvalBusy) {
    moreMenu?.classList.add('hidden');
    moreBtn?.setAttribute('aria-expanded', 'false');
    if (banner.contains(document.activeElement)) document.activeElement.blur();
  }
  if (!show || banner.dataset.requestKey !== requestKey || !state.overseer?.ready) {
    approvalExplanation = null;
    renderApprovalOverseerNote($('#approval-overseer-note'), null);
  }
  banner.dataset.requestKey = requestKey;
  if (!show) return;
  const isFolderGrant = approval.kind === 'folder_grant';
  const isCommandGrant = approval.kind === 'command_grant';
  const isConnection = approval.kind === 'project_connection';
  const isHelper = approval.kind === 'helper_access';
  const isSessionGrant = isFolderGrant || isCommandGrant || isConnection || isHelper;
  setText('#approval-title', approval.transfer ? (approval.tool === 'repo.move' ? 'Move this file?' : 'Copy this file?') : isHelper ? 'Send work to another AI?' : isConnection ? 'Use a saved API connection?' : isFolderGrant ? 'Folder access requested' : isCommandGrant ? 'Command execution requested' : 'Approval required');
  setText('#approval-tool', approval.tool || 'tool');
  const riskLevel = approval.risk?.level || '';
  banner.dataset.risk = riskLevel || 'low';
  const riskEl = $('#approval-risk');
  if (riskEl) {
    const tags = Array.isArray(approval.risk?.tags) && approval.risk.tags.length ? ` · ${approval.risk.tags.join(', ')}` : '';
    riskEl.textContent = riskLevel ? `${riskLevel} risk${tags}` : '';
    riskEl.className = `approval-risk ${riskLevel ? `risk-${riskLevel}` : 'hidden'}`;
  }
  const onceBtn = $('#approval-once');
  if (onceBtn) {
    const label = isFolderGrant
      ? `Grant ${approval.requestedAccess === 'rw' ? 'read/write' : 'read-only'} for session`
      : isCommandGrant
        ? 'Enable sandboxed commands for session'
        : 'Allow once';
    const shortcuts = !isSessionGrant && ['low','medium'].includes(riskLevel);
    banner.dataset.shortcuts = String(shortcuts);
    onceBtn.textContent = isConnection || isHelper ? 'Allow for this chat' : label + (shortcuts ? ' · Alt Y' : '');
    $('#approval-deny').textContent = shortcuts ? 'Deny · Alt N' : 'Deny';
    onceBtn.dataset.approvalDecision = isConnection ? 'allow_connection' : 'once';
  }
  if (moreBtn) {
    moreBtn.classList.toggle('hidden', isSessionGrant);
    moreBtn.disabled = loading || approvalBusy || actionBusy || isCrewBusy(task);
  }
  const alwaysBtn = $('#approval-always');
  if (alwaysBtn) alwaysBtn.classList.toggle('hidden', isSessionGrant || (approval.tool === 'browser.act' && approval.args?.action === 'upload'));
  const patBtn = $('#approval-always-pattern');
  if (patBtn) {
    const suggested = approval.suggestedPattern;
    patBtn.classList.toggle('hidden', isSessionGrant || !suggested?.label);
    if (suggested?.label) patBtn.textContent = `Allow "${suggested.label}" (this chat)`;
  }
  const targetText = approval.display || approval.target || (approval.args && Object.keys(approval.args).length ? JSON.stringify(approval.args).slice(0, 220) : '');
  setText('#approval-target', targetText);
  setVisible('#approval-target', Boolean(targetText));
  setText('#approval-reason', approval.reason || approval.rule?.reason || 'Confirm this tool call before execution.');
  const disabled = loading || approvalBusy || actionBusy || isCrewBusy(task);
  $$('[data-approval-decision]', banner).forEach(btn => { btn.disabled = disabled; });
  const explainBtn = $('#approval-explain-btn');
  const noteEl = $('#approval-overseer-note');
  const overseerReady = Boolean(state.overseer?.ready);
  const cachedExplain = approvalExplanation;
  const explainingThis = approvalExplainBusyKey === requestKey;
  if (explainBtn) {
    explainBtn.classList.toggle('hidden', !overseerReady);
    explainBtn.disabled = disabled || explainingThis;
    explainBtn.textContent = explainingThis ? '✦ Explaining…' : cachedExplain ? '✦ Re-explain' : '✦ Ask Overseer';
  }
  renderApprovalOverseerNote(noteEl, cachedExplain);
}

async function explainPendingApprovalAction() {
  const task = selectedData?.task;
  const approval = task?.pendingApproval;
  if (!task || !approval || approvalBusy || actionBusy) return;
  const requestKey = JSON.stringify([task.id, approval.id, approval.argsHash]);
  if (approvalExplainBusyKey === requestKey) return;
  approvalExplainBusyKey = requestKey;
  approvalExplanation = null;
  renderApprovalBanner(task, false);
  try {
    const res = await api(`/api/tasks/${encodeURIComponent(task.id)}/approval`, {
      method: 'POST',
      body: JSON.stringify({ action: 'explain', approvalId: approval.id }),
    });
    if ($('#approval-banner')?.dataset.requestKey !== requestKey || res?.approvalId !== approval.id) return;
    if (res.ok) {
      approvalExplanation = res;
    } else {
      toast(res?.recommendationReason || 'Overseer could not explain this approval right now.');
    }
  } catch (error) {
    toast(error.message);
  } finally {
    if (approvalExplainBusyKey === requestKey) approvalExplainBusyKey = '';
    renderApprovalBanner(selectedData?.task || null, false);
  }
}

$('#approval-explain-btn')?.addEventListener('click', () => {
  void explainPendingApprovalAction();
});

async function resolveApprovalAction(task, decision) {
  if (!task || !task.pendingApproval || approvalBusy || actionBusy) return false;
  if (!['once', 'always', 'always_pattern', 'deny', 'allow_connection'].includes(decision)) return false;
  const isFolderGrant = task.pendingApproval.kind === 'folder_grant';
  const isCommandGrant = task.pendingApproval.kind === 'command_grant';
  const isHelper = task.pendingApproval.kind === 'helper_access';
  const requestedAccess = task.pendingApproval.requestedAccess;
  const pressed = $('#approval-banner')?.contains(document.activeElement) ? document.activeElement : null;
  let approved = false;
  approvalBusy = true;
  renderApprovalBanner(task, false);
  try {
    const res = await api(`/api/tasks/${encodeURIComponent(task.id)}/approval`, {
      method: 'POST',
      body: JSON.stringify({
        decision,
        approvalId: task.pendingApproval.id,
        argsHash: task.pendingApproval.argsHash,
        resume: true,
      }),
    });
    if (selectedData && res.task && selectedData.task?.id === task.id) {
      renderSelected({ ...selectedData, task: res.task }, true);
    }
    const labels = isFolderGrant
      ? {
          once: `Folder access (${requestedAccess === 'rw' ? 'read/write' : 'read-only'}) granted for this session — resuming.`,
          always: `Folder access (${requestedAccess === 'rw' ? 'read/write' : 'read-only'}) granted for this session — resuming.`,
          always_pattern: `Folder access granted for this session — resuming.`,
          deny: 'Folder access denied — resuming with feedback.',
        }
      : isCommandGrant
        ? {
            once: 'Sandboxed command execution enabled (network: off) — resuming.',
            always: 'Sandboxed command execution enabled (network: off) — resuming.',
            always_pattern: 'Sandboxed command execution enabled (network: off) — resuming.',
            deny: 'Command execution denied — resuming with feedback.',
          }
        : {
            once: 'Allowed once — resuming.',
            always: 'This exact call is allowed for this chat — resuming.',
            always_pattern: 'Allowed matching pattern for this chat — resuming.',
            deny: 'Tool call denied — resuming with feedback.',
          };
    toast(isHelper ? (decision === 'deny' ? 'This chat stays on its own models.' : 'Allowed for this chat.') : decision === 'allow_connection' ? 'Project access granted. Revoke it in Privacy.' : labels[decision] || 'Approval recorded.');
    approved = true;
    await refresh();
    return true;
  } catch (error) {
    composerErrors.set(task.id, error.message);
    toast(error.message);
    renderComposer();
    return false;
  } finally {
    approvalBusy = false;
    renderApprovalBanner(selectedData?.task || null, false);
    // The pressed button is gone. Move to the message box, never to the next question, so that a second Enter cannot answer it.
    if (pressed && (!document.activeElement || document.activeElement === document.body)) (approved ? $('#composer-input') : pressed)?.focus({ preventScroll: true });
  }
}

const todoStripUiState = { userToggled: new Map(), programmatic: false };

let questionBusy = false;
let questionDisabled = false;
let renderedQuestionId = null;
let timerCountdownInterval = null;

function formatTimerCountdown(nextFireAt) {
  const ms = Math.max(0, new Date(nextFireAt).getTime() - Date.now());
  const totalSec = Math.ceil(ms / 1000);
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  return mins > 0 ? `${mins}m ${String(secs).padStart(2, '0')}s` : `${secs}s`;
}

const cancellingTimerIds = new Set();
function renderTimersBanner(task) {
  const banner = $('#timers-banner');
  if (!banner) return;
  const timers = Array.isArray(task?.timers) ? task.timers : [];
  if (!timers.length) {
    setVisible('#timers-banner', false);
    banner.textContent = '';
    delete banner.dataset.timerSig;
    if (timerCountdownInterval) { clearInterval(timerCountdownInterval); timerCountdownInterval = null; }
    return;
  }
  setVisible('#timers-banner', true);
  const sig = `${task.id}:${timers.map(t => `${t.timerId}:${t.nextFireAt}:${t.iteration || 0}:${cancellingTimerIds.has(t.timerId) ? 1 : 0}`).join('|')}`;
  if (banner.dataset.timerSig !== sig) {
    banner.dataset.timerSig = sig;
    banner.innerHTML = timers.map(t => {
      const rem = formatTimerCountdown(t.nextFireAt);
      const iter = t.mode === 'interval' ? ` (${t.iteration || 0}/${t.maxIterations || 20})` : '';
      const busy = cancellingTimerIds.has(t.timerId);
      return `<span class="timer-pill" data-timer-id="${escapeHTML(t.timerId)}" data-next-fire="${escapeHTML(t.nextFireAt)}" title="${escapeHTML(t.prompt || '')}">`
        + `<span class="timer-pill-label">◷ ${escapeHTML(t.label || 'Timer')}${escapeHTML(iter)}</span>`
        + `<span class="timer-pill-countdown">${escapeHTML(rem)}</span>`
        + `<button type="button" class="timer-pill-cancel" data-cancel-timer="${escapeHTML(t.timerId)}" aria-label="Cancel timer"${busy ? ' disabled' : ''}>×</button>`
        + `</span>`;
    }).join('');
    banner.querySelectorAll('[data-cancel-timer]').forEach(btn => {
      btn.addEventListener('click', async () => {
        const tid = btn.getAttribute('data-cancel-timer');
        if (!task?.id || !tid || btn.disabled || cancellingTimerIds.has(tid)) return;
        cancellingTimerIds.add(tid);
        btn.disabled = true;
        try {
          await api(`/api/tasks/${encodeURIComponent(task.id)}/timers-cancel`, { method: 'POST', body: JSON.stringify({ timerId: tid }) });
          toast('Timer cancelled.');
          await refresh();
        } catch (err) {
          btn.disabled = false;
          toast(err?.message || 'Failed to cancel timer.');
        } finally {
          cancellingTimerIds.delete(tid);
        }
      });
    });
  }
  if (!timerCountdownInterval) {
    timerCountdownInterval = setInterval(() => {
      const pills = document.querySelectorAll('#timers-banner .timer-pill[data-next-fire]');
      if (!pills.length) { clearInterval(timerCountdownInterval); timerCountdownInterval = null; return; }
      pills.forEach(pill => {
        const cd = pill.querySelector('.timer-pill-countdown');
        if (cd) cd.textContent = formatTimerCountdown(pill.getAttribute('data-next-fire'));
      });
    }, 1000);
  }
}

function renderQuestionBanner(task, disabled = false) {
  questionDisabled = Boolean(disabled);
  const banner = $('#question-banner');
  const body = $('#question-banner-body');
  const titleEl = $('#question-banner-title');
  const submitBtn = $('#question-submit-btn');
  const skipBtn = $('#question-skip-btn');
  if (!banner || !body) return;
  const pq = task?.pendingQuestion || null;
  if (!pq || !Array.isArray(pq.questions) || !pq.questions.length) {
    setVisible('#question-banner', false);
    if (renderedQuestionId !== null) {
      body.textContent = '';
      renderedQuestionId = null;
    }
    return;
  }
  setVisible('#question-banner', true);
  if (titleEl) titleEl.textContent = pq.title || 'Your choice';
  const updateControls = () => {
    const items = [...body.querySelectorAll('.question-item')];
    const complete = items.length === pq.questions.length && items.every(item =>
      item.querySelector('input:checked') || item.querySelector('.question-other-input')?.value.trim());
    if (submitBtn) submitBtn.disabled = Boolean(questionDisabled || questionBusy || !complete);
    if (skipBtn) skipBtn.disabled = Boolean(questionDisabled || questionBusy);
    items.forEach(item => { item.disabled = Boolean(questionDisabled || questionBusy); });
    banner.setAttribute('aria-busy', String(questionBusy));
  };
  updateControls();
  const questionKey = `${task.id}:${pq.id}`;
  if (renderedQuestionId === questionKey) return;
  renderedQuestionId = questionKey;
  body.innerHTML = pq.questions.map((q, qi) => {
    const inputType = q.multiSelect ? 'checkbox' : 'radio';
    const name = `ui-ask-${escapeHTML(pq.id)}-${qi}`;
    const opts = (q.options || []).map(opt =>
      `<label class="question-option"><input type="${inputType}" name="${name}" value="${escapeHTML(opt)}"><span>${escapeHTML(opt)}</span></label>`
    ).join('');
    return `<fieldset class="question-item" data-question-id="${escapeHTML(q.id || `q${qi + 1}`)}" data-question-text="${escapeHTML(q.question || '')}">`
      + `<legend class="question-prompt">${escapeHTML(q.question || '')}</legend>`
      + `<p class="question-hint">${q.multiSelect ? 'Choose one or more, or add your own.' : 'Choose one, or enter your own answer.'}</p>`
      + `<div class="question-options">${opts}</div>`
      + `<input type="text" class="question-other-input" maxlength="1000" placeholder="Your own answer…" aria-label="Custom answer for ${escapeHTML(q.question || 'this question')}">`
      + `</fieldset>`;
  }).join('');

  body.querySelectorAll('.question-item').forEach(item => {
    const otherInput = item.querySelector('.question-other-input');
    const radios = item.querySelectorAll('input[type="radio"]');
    if (otherInput && radios.length) {
      otherInput.addEventListener('input', () => {
        if (otherInput.value.trim()) radios.forEach(r => { r.checked = false; });
        updateControls();
      });
    }
    radios.forEach(radio => radio.addEventListener('change', () => {
      if (radio.checked && otherInput) otherInput.value = '';
      updateControls();
    }));
    item.addEventListener('input', updateControls);
    item.addEventListener('change', updateControls);
  });
  updateControls();

  const submitAnswers = async (skipped = false) => {
    if (questionBusy || !task?.id || (skipped ? skipBtn?.disabled : submitBtn?.disabled)) return;
    questionBusy = true;
    renderQuestionBanner(task, true);
    try {
      const answers = [];
      body.querySelectorAll('.question-item').forEach(item => {
        const qid = item.getAttribute('data-question-id') || '';
        const qtext = item.getAttribute('data-question-text') || '';
        const selected = [...item.querySelectorAll('input[type="radio"]:checked, input[type="checkbox"]:checked')].map(el => el.value);
        const other = item.querySelector('.question-other-input')?.value?.trim() || '';
        answers.push({ id: qid, question: qtext, selected, ...(other ? { other } : {}) });
      });
      await api(`/api/tasks/${task.id}/question`, {
        method: 'POST',
        body: JSON.stringify({ questionId: pq.id, answers, skipped }),
      });
      renderedQuestionId = null;
      toast(skipped ? 'Question skipped — resuming.' : 'Answers submitted — resuming.');
      await refresh();
    } catch (err) {
      toast(err?.message || 'Failed to submit answers.');
    } finally {
      questionBusy = false;
      renderQuestionBanner(selectedData?.task || null, false);
    }
  };

  if (submitBtn) submitBtn.onclick = () => submitAnswers(false);
  if (skipBtn) skipBtn.onclick = () => submitAnswers(true);
}

function renderTodoStrip(task) {
  const strip = $('#todo-strip');
  if (!strip) return;
  const todos = Array.isArray(task?.todos) ? task.todos : [];
  if (!todos.length) {
    setVisible('#todo-strip', false);
    setVisible('#todo-strip-dismiss', false);
    if ($('#todo-strip-list')) $('#todo-strip-list').textContent = '';
    return;
  }
  const isActive = ['running', 'recovering', 'verifying', 'queued'].includes(task?.status);
  const doneCount = todos.filter(item => item.status === 'done').length;
  const allDone = doneCount === todos.length;
  const activeItem = isActive ? todos.find(item => item.status === 'in_progress') : null;
  const title = allDone
    ? `✓ Plan complete: ${doneCount}/${todos.length} done`
    : !isActive
      ? (task?.blocker?.code === 'PLAN_READY' ? `Plan ready: ${todos.length} steps` : `${task?.status === 'completed' || task?.blocker?.code === 'UNREGISTERED_ACCEPTANCE' ? 'Not finished' : 'Plan paused'}: ${doneCount}/${todos.length} done`)
      : `Plan progress: ${doneCount}/${todos.length} done`;
  setText('#todo-strip-title', title);
  setText('#todo-strip-active', activeItem ? activeItem.text : '');
  strip.classList.toggle('is-complete', allDone);
  const dismissBtn = $('#todo-strip-dismiss');
  if (dismissBtn) dismissBtn.classList.toggle('hidden', isActive);
  const phase = (isActive && !allDone) ? 'active' : 'settled';
  const toggleKey = `${task.id || 'none'}:${phase}`;
  strip.dataset.toggleKey = toggleKey;
  const desiredOpen = todoStripUiState.userToggled.has(toggleKey)
    ? todoStripUiState.userToggled.get(toggleKey)
    : false;
  if (strip.open !== desiredOpen) {
    todoStripUiState.programmatic = true;
    strip.open = desiredOpen;
    const sum = strip.querySelector('summary');
    if (sum) sum.setAttribute('aria-expanded', String(desiredOpen));
    todoStripUiState.programmatic = false;
  }
  const list = $('#todo-strip-list');
  if (list) {
    const html = todos.map(item => {
      const status = item.status === 'done' ? 'done' : (isActive && item.status === 'in_progress') ? 'in_progress' : 'pending';
      const glyph = status === 'done' ? '✓' : status === 'in_progress' ? '◉' : '○';
      return `<li class="todo-row todo-${status}"><span class="todo-glyph" aria-hidden="true">${glyph}</span><span class="todo-text">${escapeHTML(item.text || '')}</span></li>`;
    }).join('');
    if (list.innerHTML !== html) list.innerHTML = html;
  }
  setVisible('#todo-strip', true);
}

const HOME_DASH_KEY = 'g0dc0d3.homeWidgets.v1';
const HOME_DASH_PRESETS = [
  { id: 'weather', title: 'Weather', icon: '☀' },
  { id: 'clock', title: 'Clock', icon: '◷' },
  { id: 'moon', title: 'Moon', icon: '☾' },
  { id: 'calendar', title: 'Calendar', icon: '▦' },
  { id: 'checklist', title: 'Tasks', icon: '✓' },
  { id: 'focus', title: 'Focus Sprint', icon: '◴' },
  { id: 'markets', title: 'Markets', icon: '↗' },
  { id: 'scratchpad', title: 'Scratchpad', icon: '✎' },
  { id: 'fleet', title: 'Active Fleet', icon: '◈' },
  { id: 'overwatch', title: 'Overwatch', icon: '⛨' },
  { id: 'conclave', title: 'Conclave #1', icon: '✦' },
  { id: 'memory', title: 'Memory & Skills', icon: '⌘' },
  { id: 'smoke', title: 'Quick !SMOKE', icon: '⚡' }
];
const LIVE_DASH_KINDS = new Set(['weather', 'crypto', 'stock', 'fx', 'github_repo', 'feed']);
const homeDashState = (() => {
  try {
    const saved = JSON.parse(localStorage.getItem(HOME_DASH_KEY) || '{}');
    return {
      presets: Array.isArray(saved.presets) ? saved.presets : [],
      custom: Array.isArray(saved.custom) ? saved.custom : [],
      order: Array.isArray(saved.order) ? saved.order.filter(k => typeof k === 'string') : [],
      timerState: saved.timerState && typeof saved.timerState === 'object' ? saved.timerState : {},
      customHeadline: typeof saved.customHeadline === 'string' ? saved.customHeadline : '',
      scratchpad: typeof saved.scratchpad === 'string' ? saved.scratchpad : '',
      presetWeather: saved.presetWeather && typeof saved.presetWeather === 'object'
        ? saved.presetWeather
        : { city: 'San Francisco', unit: 'F' },
      presetTasks: Array.isArray(saved.presetTasks) && saved.presetTasks.length
        ? saved.presetTasks
        : [
            { text: 'Review priorities', done: false },
            { text: 'Deep work sprint', done: false },
            { text: 'Ship & verify', done: false }
          ]
    };
  } catch {
    return {
      presets: [],
      custom: [],
      order: [],
      customHeadline: '',
      scratchpad: '',
      presetWeather: { city: 'San Francisco', unit: 'F' },
      presetTasks: [
        { text: 'Review priorities', done: false },
        { text: 'Deep work sprint', done: false },
        { text: 'Ship & verify', done: false }
      ]
    };
  }
})();
const homeDashTimers = new Map(Object.entries(homeDashState.timerState || {}).filter(([id, st]) =>
  (id === 'preset-focus' && homeDashState.presets.includes('focus') || homeDashState.custom.some(w => w.id === id && w.kind === 'pomodoro'))
  && st && Number.isFinite(st.remainingMs) && st.remainingMs >= 0 && st.remainingMs <= 10800000
).map(([id, st]) => [id, { remainingMs: st.remainingMs, remaining: Math.ceil(st.remainingMs / 1000), running: st.running === true && Number.isFinite(st.deadlineMs), deadlineMs: st.deadlineMs }]));
const homeDashStopwatches = new Map();
const homeDashBreathing = new Map();
const homeDashLive = new Map();
let homeDashLiveSeq = 0;
let homeDashBuildSeq = 0;
let homeDashTick = null;

function saveHomeDashState() {
  homeDashState.timerState = Object.fromEntries(homeDashTimers);
  try { localStorage.setItem(HOME_DASH_KEY, JSON.stringify(homeDashState)); } catch {}
}

function clearHomeDashSession(includeWidgets = false) {
  homeDashTimers.clear();
  homeDashStopwatches.clear();
  homeDashBreathing.clear();
  homeDashLive.clear();
  homeDashLiveSeq++;
  homeDashBuildSeq++;
  homeDashState.timerState = {};
  const genBtn = $('#welcome-dash-gen-btn');
  if (genBtn) genBtn.disabled = false;
  const genInput = $('#welcome-dash-gen-input');
  if (genInput) genInput.value = '';
  const genStatus = $('#welcome-dash-gen-status');
  if (genStatus) genStatus.textContent = '';
  if (includeWidgets) {
    homeDashState.presets = [];
    homeDashState.custom = [];
    homeDashState.order = [];
    homeDashState.scratchpad = '';
    homeDashState.customHeadline = '';
    homeDashState.presetWeather = { city: 'San Francisco', unit: 'F' };
    homeDashState.presetTasks = [];
  }
  if (homeDashTick) { clearInterval(homeDashTick); homeDashTick = null; }
  if (includeWidgets) { try { localStorage.removeItem(HOME_DASH_KEY); } catch {} }
  else saveHomeDashState();
}

function homeDashTimerSeconds(config) {
  const value = Number(config?.seconds ?? Number(config?.minutes ?? 25) * 60);
  return Math.min(10800, Math.max(1, Number.isFinite(value) ? Math.round(value) : 1500));
}

function advanceHomeDashTimer(st, now = Date.now()) {
  if (!Number.isFinite(st.remainingMs)) st.remainingMs = Math.max(0, Number(st.remaining) || 0) * 1000;
  if (st.running) {
    if (!Number.isFinite(st.deadlineMs) || st.deadlineMs <= 0) st.deadlineMs = now + st.remainingMs;
    st.remainingMs = Math.min(st.remainingMs, Math.max(0, st.deadlineMs - now));
  }
  st.remaining = Math.ceil(st.remainingMs / 1000);
  const completed = st.running && st.remainingMs === 0;
  if (completed) { st.running = false; st.deadlineMs = 0; }
  return completed;
}

function getHomeDashTimer(id, seconds = 1500) {
  let st = homeDashTimers.get(id);
  if (!st) { st = { remaining: seconds, remainingMs: seconds * 1000, running: false, deadlineMs: 0 }; homeDashTimers.set(id, st); }
  advanceHomeDashTimer(st);
  return st;
}

function toggleHomeDashTimer(id, seconds = 1500) {
  const st = getHomeDashTimer(id, seconds);
  if (st.remainingMs <= 0) st.remainingMs = seconds * 1000;
  st.running = !st.running;
  st.deadlineMs = st.running ? Date.now() + st.remainingMs : 0;
  st.remaining = Math.ceil(st.remainingMs / 1000);
  saveHomeDashState();
}

function resetHomeDashTimer(id, seconds = 1500) {
  homeDashTimers.set(id, { remaining: seconds, remainingMs: seconds * 1000, running: false, deadlineMs: 0 });
  saveHomeDashState();
}

function formatClock(timeZone) {
  try {
    const now = new Date();
    const time = new Intl.DateTimeFormat(undefined, { hour: '2-digit', minute: '2-digit', ...(timeZone ? { timeZone } : {}) }).format(now);
    const date = new Intl.DateTimeFormat(undefined, { weekday: 'short', month: 'short', day: 'numeric', ...(timeZone ? { timeZone } : {}) }).format(now);
    return { time, date };
  } catch {
    return { time: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }), date: '' };
  }
}

function formatCountdown(targetIso) {
  const ts = Date.parse(targetIso || '');
  if (!Number.isFinite(ts)) return 'Invalid date';
  const diff = Math.max(0, ts - Date.now());
  const d = Math.floor(diff / 86400000);
  const h = Math.floor((diff % 86400000) / 3600000);
  const m = Math.floor((diff % 3600000) / 60000);
  return diff === 0 ? 'Reached' : `${d}d ${h}h ${m}m`;
}

function formatCompactPrice(n, currency = 'USD') {
  const num = Number(n);
  if (n == null || n === '' || !Number.isFinite(num)) return '—';
  const amount = Math.abs(num) < 1 && num !== 0 ? num.toPrecision(4) : num.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  if (currency === 'USD') return `$${amount}`;
  // Preserve the source's currency (including exchange subunits such as GBp).
  // A missing currency stays explicit rather than silently acquiring a '$'.
  return `${amount} ${currency || '(currency unavailable)'}`;
}

// Exchange rates and conversions span many magnitudes; never round a real value to 0.00.
function formatConverted(n) {
  const num = Number(n);
  if (n == null || n === '' || !Number.isFinite(num)) return '—';
  return num !== 0 && Math.abs(num) < 1 ? String(Number(num.toPrecision(4))) : num.toFixed(2);
}

function formatCompactCount(n) {
  if (n == null || n === '' || !Number.isFinite(Number(n))) return '—';
  const num = Number(n);
  if (num >= 1e6) return `${(num / 1e6).toFixed(1)}M`;
  if (num >= 1e3) return `${(num / 1e3).toFixed(1)}k`;
  return String(num);
}

function formatDeltaBadge(pct) {
  if (pct == null || pct === '' || !Number.isFinite(Number(pct))) return '';
  const v = Number(pct);
  const cls = v > 0.05 ? 'is-up' : (v < -0.05 ? 'is-down' : 'is-flat');
  const sign = v > 0 ? '+' : '';
  return `<span class="wd-delta ${cls}">${sign}${v.toFixed(1)}%</span>`;
}

// The user's own day, not the UTC one, which changes in the middle of an American evening.
function localIsoDay(daysAgo = 0) {
  const now = new Date();
  const d = new Date(now.getFullYear(), now.getMonth(), now.getDate() - daysAgo);
  return { d, iso: `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}` };
}

function computeHabitStreak(days) {
  const set = new Set(Array.isArray(days) ? days : []);
  let streak = 0;
  for (let i = 0; i < 60; i++) {
    const { iso } = localIsoDay(i);
    if (set.has(iso)) streak += 1;
    else if (i > 0) break;
  }
  return streak;
}

function last7DayItems() {
  const letters = ['S', 'M', 'T', 'W', 'T', 'F', 'S'];
  const out = [];
  for (let i = 6; i >= 0; i--) {
    const { d, iso } = localIsoDay(i);
    out.push({ iso, letter: letters[d.getDay()], isToday: i === 0 });
  }
  return out;
}

function computeConverterOutput(cfg) {
  const input = Number(cfg?.input ?? 0);
  if (!Number.isFinite(input)) return '—';
  if (cfg?.preset === 'temp') {
    const isF = String(cfg.fromUnit || '°F').toUpperCase().includes('F');
    const out = isF ? ((input - 32) * 5) / 9 : (input * 9) / 5 + 32;
    return `${out.toFixed(1)}${cfg.toUnit || (isF ? '°C' : '°F')}`;
  }
  const factor = Number(cfg?.factor || 1);
  const offset = Number(cfg?.offset || 0);
  const out = input * factor + offset;
  const formatted = Math.abs(out) >= 100 ? out.toFixed(1) : formatConverted(out).replace(/\.00$/, '');
  return `${formatted} ${cfg?.toUnit || ''}`.trim();
}

function fetchHomeDashLive(widgetId, kind, config, { forceRefresh = false } = {}) {
  const sig = JSON.stringify({ kind, config });
  const prev = homeDashLive.get(widgetId);
  const now = Date.now();
  const ttl = kind === 'crypto' || kind === 'stock' ? 60000 : 300000;
  if (!forceRefresh && prev && prev.sig === sig) {
    if (prev.status === 'loading') return;
    if (prev.status === 'ready' && now - prev.fetchedAt < ttl) return;
    if (prev.status === 'error' && now < (prev.retryAfter || 0)) return;
  }
  const reqSeq = ++homeDashLiveSeq;
  const priorFailures = (!forceRefresh && prev && prev.sig === sig) ? (prev.failures || 0) : 0;
  homeDashLive.set(widgetId, {
    sig,
    reqSeq,
    status: 'loading',
    data: prev?.sig === sig ? prev.data : null,
    error: null,
    fetchedAt: now,
    failures: priorFailures,
    retryAfter: 0,
  });
  api('/api/widgets/data', {
    method: 'POST',
    body: JSON.stringify({ kind, config, forceRefresh })
  }).then(res => {
    const current = homeDashLive.get(widgetId);
    if (!current || current.reqSeq !== reqSeq || current.sig !== sig) return;
    const completedAt = Date.now();
    if (res?.ok && res.data) {
      homeDashLive.set(widgetId, {
        sig, reqSeq, status: 'ready', data: res.data, error: null, fetchedAt: completedAt, failures: 0, retryAfter: 0,
      });
    } else {
      const failures = priorFailures + 1;
      const backoffMs = res?.blocked ? 300000 : Math.min(300000, 15000 * Math.pow(2, failures - 1));
      homeDashLive.set(widgetId, {
        sig, reqSeq, status: 'error', data: null, error: res?.error || 'Live feed unavailable',
        fetchedAt: completedAt, failures, retryAfter: completedAt + backoffMs,
      });
    }
    renderHomeDashboard();
  }).catch(err => {
    const current = homeDashLive.get(widgetId);
    if (!current || current.reqSeq !== reqSeq || current.sig !== sig) return;
    const completedAt = Date.now();
    const failures = priorFailures + 1;
    const backoffMs = Math.min(300000, 15000 * Math.pow(2, failures - 1));
    homeDashLive.set(widgetId, {
      sig, reqSeq, status: 'error', data: null, error: err?.message || 'Live feed unavailable',
      fetchedAt: completedAt, failures, retryAfter: completedAt + backoffMs,
    });
    renderHomeDashboard();
  });
}

function renderRichLiveCard(id, title, icon, kind, config, isPreset) {
  fetchHomeDashLive(id, kind, config);
  const live = homeDashLive.get(id);
  const rmBtn = `<button type="button" class="welcome-dash-card-rm" data-dash-remove="${escapeHTML(id)}" data-dash-preset-rm="${isPreset ? '1' : '0'}" title="Remove widget" aria-label="Remove ${escapeHTML(title)}">×</button>`;
  const refreshBtn = `<button type="button" class="wd-mini-btn" data-wd-refresh="${escapeHTML(id)}" title="Refresh live data" aria-label="Refresh ${escapeHTML(title)}">↻</button>`;
  let bodyHtml = '';

  if (kind === 'weather') {
    const city = config?.city || 'San Francisco';
    const unit = config?.unit === 'C' ? 'C' : 'F';
    const unitBtn = `<button type="button" class="wd-mini-btn" data-wd-wx-unit="${escapeHTML(id)}" title="Switch °F / °C">°${unit}</button>`;
    if (live?.status === 'ready' && live.data) {
      const d = live.data;
      const hl = (d.high != null && d.low != null) ? `H:${d.high}° L:${d.low}°` : '';
      const metaRight = [hl, d.humidity != null ? `${d.humidity}%` : ''].filter(Boolean).join(' · ');
      bodyHtml = `<div class="wd-rich-head"><span class="wd-rich-title"><span aria-hidden="true">${escapeHTML(d.icon || icon)}</span><span>${escapeHTML(title)}</span></span><span class="wd-rich-actions">${unitBtn}${refreshBtn}</span></div>`
        + `<div class="wd-wx-main"><span class="wd-wx-temp">${escapeHTML(d.temp == null ? '—' : String(d.temp))}°${escapeHTML(d.unit)}</span><span class="wd-wx-cond">${escapeHTML(d.condition)}</span></div>`
        + `<div class="wd-wx-meta"><button type="button" class="wd-link-btn" data-wd-wx-city="${escapeHTML(id)}" title="Click to change city">${escapeHTML(d.city)}${d.region && d.region !== d.city ? `, ${escapeHTML(d.region)}` : ''}${d.country ? `, ${escapeHTML(d.country)}` : ''} ✎</button><span>${escapeHTML(metaRight)}</span></div>`
        + (Array.isArray(d.forecast) && d.forecast.length ? '<div class="wd-forecast-scroll" tabindex="0" role="region" aria-label="Daily weather forecast"><table class="wd-forecast"><thead><tr><th scope="col">Date</th><th scope="col">Weather</th><th scope="col">High</th><th scope="col">Low</th></tr></thead><tbody>' + d.forecast.slice(0, 14).map(day =>
          `<tr><th scope="row">${escapeHTML(day.date)}</th><td><span aria-hidden="true">${escapeHTML(day.icon || '')}</span> ${escapeHTML(day.condition || 'Unavailable')}</td><td>${day.high == null ? '—' : escapeHTML(String(day.high)) + '°' + escapeHTML(d.unit)}</td><td>${day.low == null ? '—' : escapeHTML(String(day.low)) + '°' + escapeHTML(d.unit)}</td></tr>`
        ).join('') + '</tbody></table></div>' : '');
    } else if (live?.status === 'error') {
      bodyHtml = `<div class="wd-rich-head"><span class="wd-rich-title"><span aria-hidden="true">${escapeHTML(icon)}</span><span>${escapeHTML(title)}</span></span><span class="wd-rich-actions">${unitBtn}${refreshBtn}</span></div>`
        + `<div class="wd-sub-muted">${escapeHTML(live.error || 'Weather unavailable')}</div>`
        + `<div class="wd-wx-meta"><button type="button" class="wd-link-btn" data-wd-wx-city="${escapeHTML(id)}">${escapeHTML(city)} ✎</button></div>`;
    } else {
      bodyHtml = `<div class="wd-rich-head"><span class="wd-rich-title"><span aria-hidden="true">${escapeHTML(icon)}</span><span>${escapeHTML(title)}</span></span><span class="wd-rich-actions">${unitBtn}${refreshBtn}</span></div>`
        + `<div class="wd-wx-main"><span class="wd-wx-temp">…</span><span class="wd-wx-cond">Fetching ${escapeHTML(city)}</span></div>`;
    }
  } else if (kind === 'crypto' || kind === 'stock') {
    const syms = Array.isArray(config?.symbols) ? config.symbols : [];
    const rows = live?.status === 'ready' && Array.isArray(live.data?.quotes)
      ? live.data.quotes.map(q => `<div class="wd-row"><span class="wd-row-sym">${escapeHTML(q.symbol)}</span><span class="wd-row-val">${escapeHTML(formatCompactPrice(q.price, kind === 'stock' ? q.currency ?? '' : 'USD'))}</span>${formatDeltaBadge(kind === 'crypto' ? q.change24h : q.changePct)}</div>${q.name && q.name.toUpperCase() !== q.symbol ? `<div class="wd-row-name">${escapeHTML(q.name)}</div>` : ''}${q.note ? `<div class="wd-truth">${escapeHTML(q.symbol)}: ${escapeHTML(q.note)}${q.asOf ? ` (last ${escapeHTML(formatAsOf(q.asOf))})` : ''}</div>` : ''}`).join('')
        + (Array.isArray(live.data.missing) ? live.data.missing : []).map(m => `<div class="wd-truth">${escapeHTML(m.symbol)}: ${escapeHTML(m.reason)}</div>`).join('')
      : live?.status === 'error'
        ? `<div class="wd-sub-muted">${escapeHTML(live.error || 'Feed unavailable')}</div>`
        : `<div class="wd-sub-muted">Fetching ${escapeHTML(syms.join(', '))}…</div>`;
    bodyHtml = `<div class="wd-rich-head"><span class="wd-rich-title"><span aria-hidden="true">${escapeHTML(icon)}</span><span>${escapeHTML(title)}</span></span><span class="wd-rich-actions">${refreshBtn}</span></div><div class="wd-rows">${rows}</div>`;
  } else if (kind === 'fx') {
    const d = live?.status === 'ready' ? live.data : null;
    const amt = Number(config?.amount ?? 1);
    const valLine = d
      ? `<div class="wd-inline-row"><input type="number" class="wd-conv-input" data-wd-fx-amt="${escapeHTML(id)}" value="${escapeHTML(String(amt))}" aria-label="FX amount"> <span class="wd-conv-out">${escapeHTML(formatConverted(d.rate * amt))} ${escapeHTML(d.target)}</span></div><div class="wd-sub-muted">1 ${escapeHTML(d.base)} = ${escapeHTML(d.rate < 1 ? String(Number(d.rate.toPrecision(5))) : d.rate.toFixed(4))} ${escapeHTML(d.target)}</div>`
      : live?.status === 'error'
        ? `<div class="wd-sub-muted">${escapeHTML(live.error)}</div>`
        : `<div class="wd-sub-muted">Fetching ${escapeHTML(config?.base || 'USD')} → ${escapeHTML(config?.target || 'EUR')}…</div>`;
    bodyHtml = `<div class="wd-rich-head"><span class="wd-rich-title"><span aria-hidden="true">${escapeHTML(icon)}</span><span>${escapeHTML(title)}</span></span><span class="wd-rich-actions">${refreshBtn}</span></div>${valLine}`;
  } else if (kind === 'github_repo') {
    const d = live?.status === 'ready' ? live.data : null;
    const content = d
      ? `<div class="wd-wx-main"><span class="wd-wx-temp">★ ${escapeHTML(formatCompactCount(d.stars))}</span><span class="wd-wx-cond">${escapeHTML(d.language || 'GitHub')}</span></div><div class="wd-wx-meta"><span>⑂ ${escapeHTML(formatCompactCount(d.forks))} · ◎ ${escapeHTML(formatCompactCount(d.issues))} issues + PRs</span></div>`
      : live?.status === 'error'
        ? `<div class="wd-sub-muted">${escapeHTML(live.error)}</div>`
        : `<div class="wd-sub-muted">Fetching ${escapeHTML(config?.repo || '')}…</div>`;
    bodyHtml = `<div class="wd-rich-head"><span class="wd-rich-title"><span aria-hidden="true">${escapeHTML(icon)}</span><span>${escapeHTML(title)}</span></span><span class="wd-rich-actions">${refreshBtn}</span></div>${content}`;
  } else if (kind === 'feed') {
    const safeFeedHref = (raw) => {
      try {
        const u = new URL(String(raw || ''));
        return (u.protocol === 'http:' || u.protocol === 'https:') ? u.href : '';
      } catch {
        return '';
      }
    };
    const items = live?.status === 'ready' && Array.isArray(live.data?.items) ? live.data.items : [];
    const listHtml = items.length
      ? items.map(it => {
          const href = safeFeedHref(it.url);
          return href
            ? `<a class="wd-feed-item" href="${escapeHTML(href)}" target="_blank" rel="noopener noreferrer"><span class="wd-feed-title">${escapeHTML(it.title)}</span><span class="wd-feed-pts">▲${escapeHTML(it.points == null ? '—' : String(it.points))}</span></a>`
            : `<span class="wd-feed-item"><span class="wd-feed-title">${escapeHTML(it.title)}</span><span class="wd-feed-pts">▲${escapeHTML(it.points == null ? '—' : String(it.points))}</span></span>`;
        }).join('')
      : live?.status === 'error'
        ? `<div class="wd-sub-muted">${escapeHTML(live.error)}</div>`
        : `<div class="wd-sub-muted">${live?.status === 'ready' ? 'No matching stories found.' : 'Fetching stories…'}</div>`;
    bodyHtml = `<div class="wd-rich-head"><span class="wd-rich-title"><span aria-hidden="true">${escapeHTML(icon)}</span><span>${escapeHTML(title)}</span></span><span class="wd-rich-actions">${refreshBtn}</span></div><div class="wd-feed-list">${listHtml}</div>`;
  }

  const truth = live?.status === 'ready' && live.data ? renderWidgetTruth(live.data) : '';
  return `<div class="welcome-dash-card is-rich" data-dash-card="${escapeHTML(id)}" data-dash-kind="${escapeHTML(kind)}">${bodyHtml}${truth}${rmBtn}</div>`;
}

function formatAsOf(asOf) {
  // A bare date is a published day, not a moment: format it without shifting time zones.
  const dayOnly = /^\d{4}-\d{2}-\d{2}$/.test(String(asOf || ''));
  const at = new Date(asOf || NaN);
  if (!Number.isFinite(at.getTime())) return '';
  if (dayOnly) return new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC' }).format(at);
  const recent = Math.abs(Date.now() - at.getTime()) < 20 * 3600000;
  return new Intl.DateTimeFormat(undefined, { ...(recent ? {} : { month: 'short', day: 'numeric' }), hour: '2-digit', minute: '2-digit' }).format(at);
}

// Where the numbers came from, when the source says they were true, and any caveat.
function renderWidgetTruth(data) {
  const asOf = formatAsOf(data.asOf);
  const quotes = Array.isArray(data.quotes) ? data.quotes : [];
  const closed = quotes.length > 0 && quotes.every(q => q.marketOpen === false);
  const parts = [data.source || '', asOf ? `as of ${asOf}` : (data.source && data.source !== 'Same currency' ? 'source gives no time' : ''), closed ? 'market closed' : ''].filter(Boolean);
  const lines = [
    data.stale ? `Saved copy, not current: ${data.staleReason || 'the source is unavailable.'}` : '',
    data.notice || '',
    parts.join(' · '),
  ].filter(Boolean);
  return lines.map((line, index) => `<div class="wd-truth${data.stale && index === 0 ? ' is-stale' : ''}">${escapeHTML(line)}</div>`).join('');
}

function renderRichInteractiveCard(cw, isPreset = false) {
  const id = cw.id;
  const rmBtn = `<button type="button" class="welcome-dash-card-rm" data-dash-remove="${escapeHTML(id)}" data-dash-preset-rm="${isPreset ? '1' : '0'}" title="Remove widget" aria-label="Remove ${escapeHTML(cw.title)}">×</button>`;
  const kind = cw.kind;

  if (kind === 'moon') {
    return `<div class="welcome-dash-card is-rich" data-dash-card="${escapeHTML(id)}" data-dash-kind="moon">`
      + '<div class="wd-rich-head"><span class="wd-rich-title"><span aria-hidden="true">☾</span>Moon phase</span></div>'
      + `<moon-tracker></moon-tracker>${rmBtn}</div>`;
  }

  if (kind === 'checklist') {
    const items = Array.isArray(cw.config?.items) ? cw.config.items : [];
    const doneN = items.filter(i => i?.done).length;
    const rows = items.map((it, idx) => (
      `<button type="button" class="wd-check-item${it.done ? ' is-done' : ''}" data-wd-check="${escapeHTML(id)}" data-wd-check-idx="${idx}" data-wd-preset="${isPreset ? '1' : '0'}">`
      + `<span class="wd-check-box" aria-hidden="true">${it.done ? '✓' : ''}</span>`
      + `<span>${escapeHTML(it.text)}</span></button>`
    )).join('');
    return `<div class="welcome-dash-card is-rich" data-dash-card="${escapeHTML(id)}" data-dash-kind="checklist">`
      + `<div class="wd-rich-head"><span class="wd-rich-title"><span aria-hidden="true">${escapeHTML(cw.icon || '✓')}</span><span>${escapeHTML(cw.title)} (${doneN}/${items.length})</span></span><span class="wd-rich-actions"><button type="button" class="wd-mini-btn" data-wd-check-add="${escapeHTML(id)}" data-wd-preset="${isPreset ? '1' : '0'}" title="Add item">+</button></span></div>`
      + `<div class="wd-check-list">${rows}</div>${rmBtn}</div>`;
  }

  if (kind === 'habit') {
    const days = Array.isArray(cw.config?.days) ? cw.config.days : [];
    const daySet = new Set(days);
    const streak = computeHabitStreak(days);
    const dots = last7DayItems().map(d => (
      `<button type="button" class="wd-dot${daySet.has(d.iso) ? ' is-done' : ''}${d.isToday ? ' is-today' : ''}" data-wd-habit="${escapeHTML(id)}" data-wd-habit-day="${d.iso}" title="${d.iso}">${d.letter}</button>`
    )).join('');
    return `<div class="welcome-dash-card is-rich" data-dash-card="${escapeHTML(id)}" data-dash-kind="habit">`
      + `<div class="wd-rich-head"><span class="wd-rich-title"><span aria-hidden="true">${escapeHTML(cw.icon || '●')}</span><span>${escapeHTML(cw.title)}</span></span><span class="wd-sub-muted">${streak}d streak</span></div>`
      + `<div class="wd-dots">${dots}</div>${rmBtn}</div>`;
  }

  if (kind === 'calendar') {
    const now = new Date();
    const monthDay = new Intl.DateTimeFormat(undefined, { weekday: 'short', month: 'short', day: 'numeric' }).format(now);
    const weekStart = new Date(now);
    weekStart.setDate(now.getDate() - now.getDay());
    const cells = [];
    for (let i = 0; i < 7; i++) {
      const d = new Date(weekStart);
      d.setDate(weekStart.getDate() + i);
      const isToday = d.toDateString() === now.toDateString();
      cells.push(`<span class="wd-dot${isToday ? ' is-done' : ''}">${d.getDate()}</span>`);
    }
    return `<div class="welcome-dash-card is-rich" data-dash-card="${escapeHTML(id)}" data-dash-kind="calendar">`
      + `<div class="wd-rich-head"><span class="wd-rich-title"><span aria-hidden="true">▦</span><span>Calendar</span></span><span class="wd-sub-muted">${escapeHTML(String(now.getFullYear()))}</span></div>`
      + `<span class="welcome-dash-card-val">${escapeHTML(monthDay)}</span>`
      + `<div class="wd-dots">${cells.join('')}</div>${rmBtn}</div>`;
  }

  if (kind === 'counter') {
    const n = Number(cw.config?.count || 0);
    const goal = Number(cw.config?.goal || 0);
    const unit = cw.config?.unit ? ` ${cw.config.unit}` : '';
    const val = goal > 0 ? `${n} / ${goal}${unit}` : `${n}${unit}`;
    const pct = goal > 0 ? Math.min(100, Math.round((n / goal) * 100)) : 0;
    return `<div class="welcome-dash-card is-rich" data-dash-card="${escapeHTML(id)}" data-dash-kind="counter">`
      + `<div class="wd-rich-head"><span class="wd-rich-title"><span aria-hidden="true">${escapeHTML(cw.icon || '＋')}</span><span>${escapeHTML(cw.title)}</span></span><span class="wd-rich-actions"><button type="button" class="wd-mini-btn" data-wd-cnt="${escapeHTML(id)}" data-wd-cnt-delta="-1" aria-label="Decrement">−</button><button type="button" class="wd-mini-btn" data-wd-cnt="${escapeHTML(id)}" data-wd-cnt-delta="1" aria-label="Increment">+</button></span></div>`
      + `<span class="welcome-dash-card-val">${escapeHTML(val)}</span>`
      + (goal > 0 ? `<progress class="wd-progress" value="${pct}" max="100"></progress>` : `<span class="wd-sub-muted">${escapeHTML(cw.sub || 'Tap + / −')}</span>`)
      + `${rmBtn}</div>`;
  }

  if (kind === 'stopwatch') {
    const st = homeDashStopwatches.get(id) || { elapsedMs: 0, running: false, startedAt: 0, lap: '' };
    const totalMs = st.running ? st.elapsedMs + (Date.now() - st.startedAt) : st.elapsedMs;
    const mins = String(Math.floor(totalMs / 60000)).padStart(2, '0');
    const secs = String(Math.floor((totalMs % 60000) / 1000)).padStart(2, '0');
    const tenths = String(Math.floor((totalMs % 1000) / 100));
    return `<div class="welcome-dash-card is-rich" data-dash-card="${escapeHTML(id)}" data-dash-kind="stopwatch">`
      + `<div class="wd-rich-head"><span class="wd-rich-title"><span aria-hidden="true">◷</span><span>${escapeHTML(cw.title)}</span></span><span class="wd-rich-actions"><button type="button" class="wd-mini-btn${st.running ? ' is-active' : ''}" data-wd-sw="${escapeHTML(id)}" data-wd-sw-act="toggle">${st.running ? 'Pause' : 'Start'}</button><button type="button" class="wd-mini-btn" data-wd-sw="${escapeHTML(id)}" data-wd-sw-act="reset">↺</button></span></div>`
      + `<span class="welcome-dash-card-val">${mins}:${secs}.${tenths}</span>`
      + `<span class="wd-sub-muted">${escapeHTML(st.lap || (st.running ? 'Running…' : 'Ready'))}</span>${rmBtn}</div>`;
  }

  if (kind === 'breathing') {
    const phases = Array.isArray(cw.config?.phases) && cw.config.phases.length ? cw.config.phases : [{ label: 'Inhale', seconds: 4 }, { label: 'Hold', seconds: 4 }, { label: 'Exhale', seconds: 4 }];
    const st = homeDashBreathing.get(id) || { running: false, phaseIdx: 0, remaining: phases[0].seconds, cycles: 0 };
    const cur = phases[st.phaseIdx % phases.length];
    const pct = st.running ? Math.round(((cur.seconds - st.remaining) / Math.max(1, cur.seconds)) * 100) : 0;
    const label = st.running ? `${cur.label} · ${st.remaining}s` : 'Ready';
    return `<div class="welcome-dash-card is-rich" data-dash-card="${escapeHTML(id)}" data-dash-kind="breathing">`
      + `<div class="wd-rich-head"><span class="wd-rich-title"><span aria-hidden="true">◎</span><span>${escapeHTML(cw.title)}</span></span><span class="wd-rich-actions"><button type="button" class="wd-mini-btn${st.running ? ' is-active' : ''}" data-wd-breath="${escapeHTML(id)}">${st.running ? 'Pause' : 'Start'}</button></span></div>`
      + `<span class="welcome-dash-card-val">${escapeHTML(label)}</span>`
      + `<progress class="wd-progress" value="${pct}" max="100"></progress>`
      + `<span class="wd-sub-muted">${st.cycles ? `${st.cycles} cycles · ` : ''}${escapeHTML(phases.map(p => `${p.label} ${p.seconds}s`).join(' · '))}</span>${rmBtn}</div>`;
  }

  if (kind === 'converter') {
    const out = computeConverterOutput(cw.config);
    return `<div class="welcome-dash-card is-rich" data-dash-card="${escapeHTML(id)}" data-dash-kind="converter">`
      + `<div class="wd-rich-head"><span class="wd-rich-title"><span aria-hidden="true">⇌</span><span>${escapeHTML(cw.title)}</span></span><span class="wd-rich-actions"><button type="button" class="wd-mini-btn" data-wd-conv-swap="${escapeHTML(id)}" title="Swap units">⇄</button></span></div>`
      + `<div class="wd-inline-row"><input type="number" class="wd-conv-input" data-wd-conv-in="${escapeHTML(id)}" value="${escapeHTML(String(cw.config?.input ?? 0))}" aria-label="${escapeHTML(cw.config?.fromUnit || 'Value')}"><span class="wd-sub-muted">${escapeHTML(cw.config?.fromUnit || '')} =</span><span class="wd-conv-out">${escapeHTML(out)}</span></div>`
      + `<span class="wd-sub-muted">${escapeHTML(cw.config?.fromUnit || '')} ⇄ ${escapeHTML(cw.config?.toUnit || '')}</span>${rmBtn}</div>`;
  }

  if (kind === 'world_clock' && Array.isArray(cw.config?.zones) && cw.config.zones.length > 1) {
    const rows = cw.config.zones.map(z => {
      const c = formatClock(z.timeZone);
      return `<div class="wd-row"><span class="wd-row-sym">${escapeHTML(z.label)}</span><span class="wd-row-val">${escapeHTML(c.time)}</span></div>`;
    }).join('');
    return `<div class="welcome-dash-card is-rich" data-dash-card="${escapeHTML(id)}" data-dash-kind="world_clock">`
      + `<div class="wd-rich-head"><span class="wd-rich-title"><span aria-hidden="true">◷</span><span>${escapeHTML(cw.title)}</span></span></div>`
      + `<div class="wd-rows">${rows}</div>${rmBtn}</div>`;
  }

  return '';
}

function renderHomeDashCardData(id) {
  if (id === 'clock') {
    const { time, date } = formatClock();
    return { id, title: 'Local Time', icon: '◷', value: time, sub: date };
  }
  if (id === 'fleet') {
    const avail = (state.providers || []).filter(p => p.available !== false);
    const primary = avail[0]?.label || 'No model connected';
    return { id, title: 'Active Fleet', icon: '◈', value: `${avail.length} connected`, sub: primary };
  }
  if (id === 'overwatch') {
    const airgap = Boolean(state.privacy?.settings?.localOnly);
    return { id, title: 'Overwatch', icon: '⛨', value: airgap ? 'Local-only ON' : 'Tool boundaries', sub: airgap ? 'Trusted local endpoints only' : 'Task sandbox · privacy controls' };
  }
  if (id === 'conclave') {
    const top = window.G0DConclave?.getTopLeader?.() || null;
    return { id, title: 'Conclave #1', icon: '✦', value: top?.label || 'Open Conclave', sub: top?.elo ? `${Math.round(top.elo)} ELO` : 'Multi-model arena ready' };
  }
  if (id === 'memory') {
    const skillsN = Array.isArray(state.skills) ? state.skills.length : 0;
    const memN = Number(state.memoryCount || 0);
    return { id, title: 'Memory & Skills', icon: '⌘', value: `${skillsN} skills`, sub: memN ? `${memN} memories saved` : 'Click to inspect library' };
  }
  if (id === 'focus') {
    const st = getHomeDashTimer('preset-focus');
    const mm = String(Math.floor(st.remaining / 60)).padStart(2, '0');
    const ss = String(st.remaining % 60).padStart(2, '0');
    return { id, title: 'Focus Sprint', icon: '◴', value: `${mm}:${ss}`, sub: st.running ? 'Running · click to pause' : 'Click to start · dbl-click reset' };
  }
  if (id === 'smoke') {
    return { id, title: 'Quick !SMOKE', icon: '⚡', value: 'Run Gauntlet', sub: '5-layer verification sweep' };
  }
  if (id === 'scratchpad') {
    const note = (homeDashState.scratchpad || '').trim();
    return { id, title: 'Scratchpad', icon: '✎', value: note || 'Pin a focus note…', sub: 'Click to edit quick note' };
  }
  return null;
}

function isDashCustomizing() {
  const pop = $('#welcome-dash-popover');
  return Boolean(pop && !pop.classList.contains('hidden'));
}

function syncHomeDashOrder() {
  const activeKeys = [
    ...homeDashState.presets.map(pid => `preset:${pid}`),
    ...homeDashState.custom.filter(cw => cw && cw.enabled !== false).map(cw => `custom:${cw.id}`),
  ];
  const activeSet = new Set(activeKeys);
  const existing = Array.isArray(homeDashState.order) ? homeDashState.order.filter(k => activeSet.has(k)) : [];
  const seen = new Set(existing);
  for (const k of activeKeys) {
    if (!seen.has(k)) { existing.push(k); seen.add(k); }
  }
  homeDashState.order = existing;
  return existing;
}

function moveHomeDashCard(fromKey, toKey, placeAfter = false) {
  if (!fromKey || !toKey || fromKey === toKey) return false;
  const order = syncHomeDashOrder();
  const fromIdx = order.indexOf(fromKey);
  const toIdx = order.indexOf(toKey);
  if (fromIdx < 0 || toIdx < 0) return false;
  order.splice(fromIdx, 1);
  const nextToIdx = order.indexOf(toKey);
  const insertAt = placeAfter ? nextToIdx + 1 : nextToIdx;
  order.splice(insertAt, 0, fromKey);
  homeDashState.order = order;
  saveHomeDashState();
  renderHomeDashboard();
  return true;
}

function syncDashCustomizeState() {
  const grid = $('#welcome-dash-grid');
  if (!grid) return;
  const customizing = isDashCustomizing();
  grid.classList.toggle('is-customizing', customizing);
  grid.querySelectorAll('.welcome-dash-card').forEach(card => {
    card.draggable = customizing;
  });
}

function renderHomeDashboard({ tickOnly = false } = {}) {
  const grid = $('#welcome-dash-grid');
  const presetsWrap = $('#welcome-dash-presets');
  const headlineInput = $('#welcome-dash-headline-input');
  if (!tickOnly) {
    if (headlineInput && document.activeElement !== headlineInput) headlineInput.value = homeDashState.customHeadline || '';
    if (presetsWrap) {
      const existingPills = presetsWrap.querySelectorAll('[data-dash-preset]');
      if (existingPills.length === HOME_DASH_PRESETS.length) {
        existingPills.forEach(pill => {
          const on = homeDashState.presets.includes(pill.dataset.dashPreset);
          pill.classList.toggle('active', on);
          pill.setAttribute('aria-pressed', String(on));
        });
      } else {
        presetsWrap.innerHTML = HOME_DASH_PRESETS.map(p => {
          const on = homeDashState.presets.includes(p.id);
          return `<button type="button" class="welcome-dash-preset-pill${on ? ' active' : ''}" data-dash-preset="${escapeHTML(p.id)}" aria-pressed="${on}"><span>${p.icon}</span><span>${escapeHTML(p.title)}</span></button>`;
        }).join('');
      }
    }
  }
  if (!grid) return;
  const renderedByKey = new Map();
  const simpleCards = [];

  for (const pid of homeDashState.presets) {
    const key = `preset:${pid}`;
    if (pid === 'weather') {
      renderedByKey.set(key, renderRichLiveCard('weather', 'Weather', '☀', 'weather', homeDashState.presetWeather || { city: 'San Francisco', unit: 'F' }, true));
      continue;
    }
    if (pid === 'markets') {
      renderedByKey.set(key, renderRichLiveCard('markets', 'Markets', '↗', 'crypto', { symbols: ['BTC', 'ETH', 'SOL'] }, true));
      continue;
    }
    if (pid === 'calendar' || pid === 'moon') {
      renderedByKey.set(key, renderRichInteractiveCard({ id: pid, kind: pid, title: pid === 'moon' ? 'Moon' : 'Calendar', icon: '▦' }, true));
      continue;
    }
    if (pid === 'checklist') {
      renderedByKey.set(key, renderRichInteractiveCard({ id: 'checklist', kind: 'checklist', title: 'Tasks', icon: '✓', config: { items: homeDashState.presetTasks } }, true));
      continue;
    }
    const card = renderHomeDashCardData(pid);
    if (card) {
      simpleCards.push(card);
      renderedByKey.set(key,
        `<div class="welcome-dash-card" data-dash-card="${escapeHTML(card.id)}" data-dash-kind="${escapeHTML(card.id)}">`
        + `<button type="button" class="welcome-dash-card-btn">`
        + `<span class="welcome-dash-card-head"><span class="welcome-dash-card-icon" aria-hidden="true">${escapeHTML(card.icon)}</span><span>${escapeHTML(card.title)}</span></span>`
        + `<span class="welcome-dash-card-val">${escapeHTML(card.value)}</span>`
        + (card.sub ? `<span class="welcome-dash-card-sub">${escapeHTML(card.sub)}</span>` : '')
        + `</button>`
        + `<button type="button" class="welcome-dash-card-rm" data-dash-remove="${escapeHTML(card.id)}" data-dash-preset-rm="1" title="Remove widget" aria-label="Remove ${escapeHTML(card.title)}">×</button>`
        + `</div>`
      );
    }
  }

  for (const cw of homeDashState.custom) {
    if (!cw || cw.enabled === false) continue;
    const key = `custom:${cw.id}`;
    if (LIVE_DASH_KINDS.has(cw.kind)) {
      renderedByKey.set(key, renderRichLiveCard(cw.id, cw.title, cw.icon || '✦', cw.kind, cw.config || {}, false));
      continue;
    }
    const rich = renderRichInteractiveCard(cw, false);
    if (rich) {
      renderedByKey.set(key, rich);
      continue;
    }
    let value = cw.value || '';
    let sub = cw.sub || '';
    if (cw.kind === 'world_clock') {
      const c = formatClock(cw.config?.timeZone);
      value = c.time;
      sub = `${cw.config?.timeZone || 'UTC'} · ${c.date}`;
    } else if (cw.kind === 'countdown') {
      value = formatCountdown(cw.config?.targetIso);
    } else if (cw.kind === 'pomodoro') {
      const st = getHomeDashTimer(cw.id, homeDashTimerSeconds(cw.config));
      const mm = String(Math.floor(st.remaining / 60)).padStart(2, '0');
      const ss = String(st.remaining % 60).padStart(2, '0');
      value = `${mm}:${ss}`;
      sub = st.running ? 'Running · click to pause' : (cw.sub || 'Click to start · dbl-click reset');
    } else if (cw.kind === 'quote' && Array.isArray(cw.config?.quotes) && cw.config.quotes.length) {
      const idx = Math.max(0, Number(cw.config.index || 0)) % cw.config.quotes.length;
      const q = cw.config.quotes[idx];
      value = q.text || value;
      sub = q.author ? `${q.author}${cw.config.unverified ? ' (unverified)' : ''}${cw.config.quotes.length > 1 ? ' · click next' : ''}` : (cw.config.quotes.length > 1 ? 'Click for next quote' : sub);
    } else if (cw.kind === 'note') {
      value = cw.config?.text || value || 'Click to edit';
      sub = 'Click to edit note';
    }
    simpleCards.push({ id: cw.id, value, sub });
    renderedByKey.set(key,
      `<div class="welcome-dash-card" data-dash-card="${escapeHTML(cw.id)}" data-dash-kind="${escapeHTML(cw.kind || cw.id)}">`
      + `<button type="button" class="welcome-dash-card-btn">`
      + `<span class="welcome-dash-card-head"><span class="welcome-dash-card-icon" aria-hidden="true">${escapeHTML(cw.icon || '✦')}</span><span>${escapeHTML(cw.title)}</span></span>`
      + `<span class="welcome-dash-card-val">${escapeHTML(value)}</span>`
      + (sub ? `<span class="welcome-dash-card-sub">${escapeHTML(sub)}</span>` : '')
      + `</button>`
      + `<button type="button" class="welcome-dash-card-rm" data-dash-remove="${escapeHTML(cw.id)}" data-dash-preset-rm="0" title="Remove widget" aria-label="Remove ${escapeHTML(cw.title)}">×</button>`
      + `</div>`
    );
  }

  const orderedKeys = syncHomeDashOrder().filter(k => renderedByKey.has(k));
  const htmlCards = orderedKeys.map(k => renderedByKey.get(k));

  if (!htmlCards.length) {
    grid.classList.add('hidden');
    grid.classList.remove('is-customizing');
    grid.textContent = '';
    if (homeDashTick) { clearInterval(homeDashTick); homeDashTick = null; }
    return;
  }

  const activeInput = document.activeElement && grid.contains(document.activeElement) && document.activeElement.tagName === 'INPUT';
  const isDraggingCard = Boolean(grid.querySelector('.welcome-dash-card.is-dragging'));
  if (tickOnly && grid.children.length === htmlCards.length) {
    for (const c of simpleCards) {
      const el = grid.querySelector(`[data-dash-card="${CSS.escape(c.id)}"]`);
      if (!el) continue;
      const valEl = el.querySelector('.welcome-dash-card-val');
      const subEl = el.querySelector('.welcome-dash-card-sub');
      if (valEl && valEl.textContent !== c.value) valEl.textContent = c.value;
      if (subEl && subEl.textContent !== (c.sub || '')) subEl.textContent = c.sub || '';
    }
    if (!isDraggingCard) {
      for (const cw of homeDashState.custom) {
        if (cw.kind === 'stopwatch' || cw.kind === 'breathing' || (cw.kind === 'world_clock' && cw.config?.zones?.length > 1)) {
          const el = grid.querySelector(`[data-dash-card="${CSS.escape(cw.id)}"]`);
          if (el) {
            const temp = document.createElement('div');
            temp.innerHTML = renderRichInteractiveCard(cw, false);
            if (temp.firstElementChild) {
              temp.firstElementChild.dataset.dashKey = `custom:${cw.id}`;
              temp.firstElementChild.draggable = isDashCustomizing();
              el.replaceWith(temp.firstElementChild);
            }
          }
        }
      }
    }
  } else if (!activeInput && !isDraggingCard) {
    grid.innerHTML = htmlCards.join('');
    const children = [...grid.children];
    orderedKeys.forEach((k, i) => {
      if (children[i]) children[i].dataset.dashKey = k;
    });
  }
  grid.classList.remove('hidden');
  syncDashCustomizeState();

  const needsTick = homeDashState.presets.includes('clock')
    || homeDashState.presets.includes('focus')
    || homeDashState.custom.some(w => w.kind === 'world_clock' || w.kind === 'countdown' || w.kind === 'pomodoro' || w.kind === 'stopwatch' || w.kind === 'breathing');
  if (needsTick && !homeDashTick) {
    homeDashTick = setInterval(() => {
      for (const [, st] of homeDashTimers.entries()) {
        if (advanceHomeDashTimer(st)) {
          saveHomeDashState();
          toast('Focus timer complete!');
        }
      }
      for (const [wid, st] of homeDashBreathing.entries()) {
        if (!st.running) continue;
        const cw = homeDashState.custom.find(w => w.id === wid);
        const phases = cw?.config?.phases || [{ label: 'Inhale', seconds: 4 }, { label: 'Hold', seconds: 4 }, { label: 'Exhale', seconds: 4 }];
        st.remaining -= 1;
        if (st.remaining <= 0) {
          st.phaseIdx = (st.phaseIdx + 1) % phases.length;
          if (st.phaseIdx === 0) st.cycles += 1;
          st.remaining = phases[st.phaseIdx].seconds;
        }
      }
      if (!$('#welcome')?.classList.contains('hidden')) {
        renderHomeDashboard({ tickOnly: true });
      }
    }, 1000);
  } else if (!needsTick && homeDashTick) {
    clearInterval(homeDashTick);
    homeDashTick = null;
  }
}

function wireHomeDashboard() {
  const btn = $('#welcome-dash-customize-btn');
  const pop = $('#welcome-dash-popover');
  const grid = $('#welcome-dash-grid');
  const presetsWrap = $('#welcome-dash-presets');
  const clearBtn = $('#welcome-dash-clear');
  const headlineInput = $('#welcome-dash-headline-input');
  const genForm = $('#welcome-dash-gen-form');
  const genInput = $('#welcome-dash-gen-input');
  const genBtn = $('#welcome-dash-gen-btn');
  const genStatus = $('#welcome-dash-gen-status');
  const ideasWrap = $('#welcome-dash-ideas');
  if (!btn || !pop) return;

  btn.addEventListener('click', (event) => {
    event.stopPropagation();
    const next = pop.classList.contains('hidden');
    if (next) {
      window.closeAllPopovers?.('welcome-dash-popover');
      $('#theme-popover')?.classList.add('hidden');
    }
    pop.classList.toggle('hidden', !next);
    btn.setAttribute('aria-expanded', String(next));
    if (next) renderHomeDashboard();
    else syncDashCustomizeState();
  });
  pop.addEventListener('click', (event) => { event.stopPropagation(); });
  document.addEventListener('click', (event) => {
    if (!pop.classList.contains('hidden') && !pop.contains(event.target) && event.target !== btn && !(grid && grid.contains(event.target))) {
      pop.classList.add('hidden');
      btn.setAttribute('aria-expanded', 'false');
      syncDashCustomizeState();
    }
  });

  // Drag-and-drop widget reordering while in Customize mode
  let dragDashKey = null;
  let dragDropTargetKey = null;
  let dragDropAfter = false;
  const clearDragClasses = () => {
    grid?.querySelectorAll('.is-dragging, .is-drop-before, .is-drop-after').forEach(el => {
      el.classList.remove('is-dragging', 'is-drop-before', 'is-drop-after');
    });
  };
  grid?.addEventListener('dragstart', (event) => {
    if (!isDashCustomizing()) { event.preventDefault(); return; }
    if (event.target.closest('input, textarea, select, [data-dash-remove]')) { event.preventDefault(); return; }
    const card = event.target.closest('.welcome-dash-card[data-dash-key]');
    if (!card) return;
    dragDashKey = card.dataset.dashKey;
    dragDropTargetKey = null;
    dragDropAfter = false;
    card.classList.add('is-dragging');
    if (event.dataTransfer) {
      event.dataTransfer.effectAllowed = 'move';
      try { event.dataTransfer.setData('text/plain', dragDashKey); } catch {}
    }
  });
  grid?.addEventListener('dragover', (event) => {
    if (!dragDashKey || !isDashCustomizing()) return;
    const card = event.target.closest('.welcome-dash-card[data-dash-key]');
    if (!card || card.dataset.dashKey === dragDashKey) return;
    event.preventDefault();
    if (event.dataTransfer) event.dataTransfer.dropEffect = 'move';
    const rect = card.getBoundingClientRect();
    const after = event.clientX > rect.left + rect.width / 2;
    dragDropTargetKey = card.dataset.dashKey;
    dragDropAfter = after;
    grid.querySelectorAll('.is-drop-before, .is-drop-after').forEach(el => {
      if (el !== card) el.classList.remove('is-drop-before', 'is-drop-after');
    });
    card.classList.toggle('is-drop-before', !after);
    card.classList.toggle('is-drop-after', after);
  });
  grid?.addEventListener('dragleave', (event) => {
    const card = event.target.closest('.welcome-dash-card[data-dash-key]');
    if (card && !card.contains(event.relatedTarget)) {
      card.classList.remove('is-drop-before', 'is-drop-after');
    }
  });
  grid?.addEventListener('drop', (event) => {
    if (!dragDashKey || !isDashCustomizing()) return;
    event.preventDefault();
    const card = event.target.closest('.welcome-dash-card[data-dash-key]');
    const targetKey = card?.dataset.dashKey || dragDropTargetKey;
    let after = dragDropAfter;
    if (card) {
      const rect = card.getBoundingClientRect();
      after = event.clientX > rect.left + rect.width / 2;
    }
    const fromKey = dragDashKey;
    dragDashKey = null;
    dragDropTargetKey = null;
    clearDragClasses();
    if (targetKey && targetKey !== fromKey) {
      moveHomeDashCard(fromKey, targetKey, after);
    }
  });
  grid?.addEventListener('dragend', () => {
    dragDashKey = null;
    dragDropTargetKey = null;
    clearDragClasses();
  });
  presetsWrap?.addEventListener('click', (event) => {
    const pill = event.target.closest('[data-dash-preset]');
    if (!pill) return;
    const pid = pill.dataset.dashPreset;
    const idx = homeDashState.presets.indexOf(pid);
    if (idx >= 0) {
      homeDashState.presets.splice(idx, 1);
      if (pid === 'focus') homeDashTimers.delete('preset-focus');
      homeDashLive.delete(pid);
    } else {
      homeDashState.presets.push(pid);
    }
    saveHomeDashState();
    renderHomeDashboard();
  });
  clearBtn?.addEventListener('click', () => {
    clearHomeDashSession(true);
    syncWorkspaceContext();
    renderHomeDashboard();
  });
  headlineInput?.addEventListener('input', () => {
    homeDashState.customHeadline = headlineInput.value.slice(0, 80);
    saveHomeDashState();
    syncWorkspaceContext();
  });
  ideasWrap?.addEventListener('click', (event) => {
    const chip = event.target.closest('[data-wd-idea]');
    if (!chip || !genInput || !genForm) return;
    genInput.value = chip.dataset.wdIdea || '';
    genForm.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
  });
  genForm?.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (genBtn?.disabled) return;
    const prompt = String(genInput?.value || '').trim();
    if (!prompt) return;
    if (genBtn) genBtn.disabled = true;
    if (genStatus) genStatus.textContent = 'Building widget…';
    const buildSeq = ++homeDashBuildSeq;
    try {
      const res = await api('/api/widgets/generate', { method: 'POST', body: JSON.stringify({ prompt }) });
      if (buildSeq !== homeDashBuildSeq) return;
      if (res?.status === 'needs_input' || res?.status === 'unsupported') {
        if (genStatus) genStatus.textContent = res.message || 'Please add more detail to the request.';
        genInput?.focus();
      } else if (res?.widget) {
        homeDashState.custom.push(res.widget);
        saveHomeDashState();
        if (genInput) genInput.value = '';
        if (genStatus) {
          const via = res.fallback ? 'smart builder' : (res.model || 'AI');
          genStatus.textContent = `Added "${res.widget.title}" (${via})`;
        }
        renderHomeDashboard();
      }
    } catch (err) {
      if (buildSeq !== homeDashBuildSeq) return;
      if (genStatus) genStatus.textContent = err?.message || 'Could not build widget.';
    } finally {
      if (genBtn && buildSeq === homeDashBuildSeq) genBtn.disabled = false;
    }
  });

  grid?.addEventListener('input', (event) => {
    const convIn = event.target.closest('[data-wd-conv-in]');
    if (convIn) {
      const cw = homeDashState.custom.find(w => w.id === convIn.dataset.wdConvIn);
      if (cw) {
        cw.config = cw.config || {};
        cw.config.input = Number(convIn.value);
        const outEl = convIn.closest('[data-dash-card]')?.querySelector('.wd-conv-out');
        if (outEl) outEl.textContent = computeConverterOutput(cw.config);
        saveHomeDashState();
      }
      return;
    }
    const fxIn = event.target.closest('[data-wd-fx-amt]');
    if (fxIn) {
      const cw = homeDashState.custom.find(w => w.id === fxIn.dataset.wdFxAmt);
      if (cw) {
        cw.config = cw.config || {};
        const amt = Number(fxIn.value);
        cw.config.amount = Number.isFinite(amt) && amt >= 0 ? amt : 1;
        const live = homeDashLive.get(cw.id);
        const outEl = fxIn.closest('[data-dash-card]')?.querySelector('.wd-conv-out');
        if (outEl && live?.data?.rate) outEl.textContent = `${formatConverted(live.data.rate * cw.config.amount)} ${live.data.target}`;
        saveHomeDashState();
      }
    }
  });

  grid?.addEventListener('click', (event) => {
    const rm = event.target.closest('[data-dash-remove]');
    if (rm) {
      event.stopPropagation();
      const id = rm.dataset.dashRemove;
      if (rm.dataset.dashPresetRm === '1') {
        homeDashState.presets = homeDashState.presets.filter(p => p !== id);
        if (id === 'focus') homeDashTimers.delete('preset-focus');
        homeDashLive.delete(id);
      } else {
        homeDashState.custom = homeDashState.custom.filter(w => w.id !== id);
        homeDashTimers.delete(id);
        homeDashStopwatches.delete(id);
        homeDashBreathing.delete(id);
        homeDashLive.delete(id);
      }
      saveHomeDashState();
      renderHomeDashboard();
      return;
    }
    // Live data manual refresh
    const refBtn = event.target.closest('[data-wd-refresh]');
    if (refBtn) {
      event.stopPropagation();
      const wid = refBtn.dataset.wdRefresh;
      if (wid === 'weather') fetchHomeDashLive('weather', 'weather', homeDashState.presetWeather || { city: 'San Francisco', unit: 'F' }, { forceRefresh: true });
      else if (wid === 'markets') fetchHomeDashLive('markets', 'crypto', { symbols: ['BTC', 'ETH', 'SOL'] }, { forceRefresh: true });
      else {
        const cw = homeDashState.custom.find(w => w.id === wid);
        if (cw) fetchHomeDashLive(cw.id, cw.kind, cw.config || {}, { forceRefresh: true });
      }
      renderHomeDashboard();
      return;
    }
    // Weather city editor & unit toggle
    const wxCity = event.target.closest('[data-wd-wx-city]');
    if (wxCity) {
      event.stopPropagation();
      const wid = wxCity.dataset.wdWxCity;
      const isPreset = wid === 'weather';
      const targetCfg = isPreset ? (homeDashState.presetWeather ||= { city: 'San Francisco', unit: 'F' }) : (homeDashState.custom.find(w => w.id === wid)?.config);
      if (targetCfg) {
        const nextCity = window.prompt('Enter city for live weather:', targetCfg.city || 'San Francisco');
        if (nextCity && nextCity.trim()) {
          targetCfg.city = nextCity.trim().slice(0, 60);
          saveHomeDashState();
          fetchHomeDashLive(wid, 'weather', targetCfg, { forceRefresh: true });
          renderHomeDashboard();
        }
      }
      return;
    }
    const wxUnit = event.target.closest('[data-wd-wx-unit]');
    if (wxUnit) {
      event.stopPropagation();
      const wid = wxUnit.dataset.wdWxUnit;
      const isPreset = wid === 'weather';
      const targetCfg = isPreset ? (homeDashState.presetWeather ||= { city: 'San Francisco', unit: 'F' }) : (homeDashState.custom.find(w => w.id === wid)?.config);
      if (targetCfg) {
        targetCfg.unit = targetCfg.unit === 'C' ? 'F' : 'C';
        saveHomeDashState();
        fetchHomeDashLive(wid, 'weather', targetCfg, { forceRefresh: true });
        renderHomeDashboard();
      }
      return;
    }
    // Interactive checklist item toggle & add
    const chk = event.target.closest('[data-wd-check]');
    if (chk) {
      event.stopPropagation();
      const wid = chk.dataset.wdCheck;
      const idx = Number(chk.dataset.wdCheckIdx);
      const items = chk.dataset.wdPreset === '1' ? homeDashState.presetTasks : homeDashState.custom.find(w => w.id === wid)?.config?.items;
      if (Array.isArray(items) && items[idx]) {
        items[idx].done = !items[idx].done;
        saveHomeDashState();
        renderHomeDashboard();
      }
      return;
    }
    const chkAdd = event.target.closest('[data-wd-check-add]');
    if (chkAdd) {
      event.stopPropagation();
      const wid = chkAdd.dataset.wdCheckAdd;
      const items = chkAdd.dataset.wdPreset === '1' ? homeDashState.presetTasks : homeDashState.custom.find(w => w.id === wid)?.config?.items;
      const txt = window.prompt('Add checklist item:');
      if (Array.isArray(items) && txt && txt.trim()) {
        items.push({ text: txt.trim().slice(0, 56), done: false });
        saveHomeDashState();
        renderHomeDashboard();
      }
      return;
    }
    // Habit 7-day dot toggle
    const hab = event.target.closest('[data-wd-habit]');
    if (hab) {
      event.stopPropagation();
      const cw = homeDashState.custom.find(w => w.id === hab.dataset.wdHabit);
      const day = hab.dataset.wdHabitDay;
      if (cw && day) {
        cw.config = cw.config || {};
        cw.config.days = Array.isArray(cw.config.days) ? cw.config.days : [];
        const i = cw.config.days.indexOf(day);
        if (i >= 0) cw.config.days.splice(i, 1);
        else cw.config.days.push(day);
        saveHomeDashState();
        renderHomeDashboard();
      }
      return;
    }
    // Counter +/- buttons
    const cntBtn = event.target.closest('[data-wd-cnt]');
    if (cntBtn) {
      event.stopPropagation();
      const cw = homeDashState.custom.find(w => w.id === cntBtn.dataset.wdCnt);
      if (cw) {
        cw.config = cw.config || {};
        const delta = Number(cntBtn.dataset.wdCntDelta || 1);
        cw.config.count = Math.max(0, Number(cw.config.count || 0) + delta);
        if (delta > 0 && cw.config.goal && cw.config.count === Number(cw.config.goal)) {
          toast(`${cw.title}: goal reached (${cw.config.goal})!`);
        }
        saveHomeDashState();
        renderHomeDashboard();
      }
      return;
    }
    // Stopwatch controls
    const swBtn = event.target.closest('[data-wd-sw]');
    if (swBtn) {
      event.stopPropagation();
      const wid = swBtn.dataset.wdSw;
      const act = swBtn.dataset.wdSwAct;
      const st = homeDashStopwatches.get(wid) || { elapsedMs: 0, running: false, startedAt: 0, lap: '' };
      if (act === 'reset') {
        homeDashStopwatches.set(wid, { elapsedMs: 0, running: false, startedAt: 0, lap: '' });
      } else {
        if (st.running) {
          st.elapsedMs += Date.now() - st.startedAt;
          st.running = false;
        } else {
          st.startedAt = Date.now();
          st.running = true;
        }
        homeDashStopwatches.set(wid, st);
      }
      renderHomeDashboard();
      return;
    }
    // Breathing pacer toggle
    const brBtn = event.target.closest('[data-wd-breath]');
    if (brBtn) {
      event.stopPropagation();
      const wid = brBtn.dataset.wdBreath;
      const cw = homeDashState.custom.find(w => w.id === wid);
      const phases = cw?.config?.phases || [{ label: 'Inhale', seconds: 4 }, { label: 'Hold', seconds: 4 }, { label: 'Exhale', seconds: 4 }];
      const st = homeDashBreathing.get(wid) || { running: false, phaseIdx: 0, remaining: phases[0].seconds, cycles: 0 };
      st.running = !st.running;
      homeDashBreathing.set(wid, st);
      renderHomeDashboard();
      return;
    }
    // Converter swap
    const swapBtn = event.target.closest('[data-wd-conv-swap]');
    if (swapBtn) {
      event.stopPropagation();
      const cw = homeDashState.custom.find(w => w.id === swapBtn.dataset.wdConvSwap);
      if (cw?.config) {
        const tmp = cw.config.fromUnit;
        cw.config.fromUnit = cw.config.toUnit;
        cw.config.toUnit = tmp;
        if (cw.config.preset !== 'temp' && Number(cw.config.factor) > 0) {
          cw.config.factor = 1 / Number(cw.config.factor);
        }
        saveHomeDashState();
        renderHomeDashboard();
      }
      return;
    }
    if (event.target.closest('a, input')) return;

    const card = event.target.closest('[data-dash-card]');
    if (!card) return;
    const id = card.dataset.dashCard;
    if (id === 'fleet') return openSettings('models');
    if (id === 'overwatch') return openSettings('overwatch');
    if (id === 'conclave') return $('#conclave-toggle-btn')?.click();
    if (id === 'memory') return openSettings('memory');
    if (id === 'focus') {
      toggleHomeDashTimer('preset-focus');
      renderHomeDashboard({ tickOnly: true });
      return;
    }
    if (id === 'smoke') {
      const inp = $('#composer-input');
      if (inp) {
        inp.value = 'Run a comprehensive 5-layer !SMOKE verification across tests, settings controls, theme micro-details, runtime interruption recovery, and static assets, then report a clean scoreboard.';
        inp.focus(); resizeComposer(); renderComposer();
      }
      return;
    }
    if (id === 'scratchpad') {
      const next = window.prompt('Pin a quick note to your home dashboard (leave empty to clear):', homeDashState.scratchpad || '');
      if (next !== null) {
        homeDashState.scratchpad = next.trim().slice(0, 120);
        saveHomeDashState();
        renderHomeDashboard();
      }
      return;
    }
    const cw = homeDashState.custom.find(w => w.id === id);
    if (!cw) return;
    if (cw.kind === 'pomodoro') {
      toggleHomeDashTimer(cw.id, homeDashTimerSeconds(cw.config));
      renderHomeDashboard();
    } else if (cw.kind === 'quote' && Array.isArray(cw.config?.quotes) && cw.config.quotes.length > 1) {
      cw.config.index = (Number(cw.config.index || 0) + 1) % cw.config.quotes.length;
      saveHomeDashState();
      renderHomeDashboard();
    } else if (cw.kind === 'note') {
      const next = window.prompt('Edit pinned note:', cw.config?.text || cw.value || '');
      if (next !== null) {
        cw.config = { ...(cw.config || {}), text: next.trim().slice(0, 240) };
        cw.value = cw.config.text || 'Pinned note';
        saveHomeDashState();
        renderHomeDashboard();
      }
    } else if (cw.kind === 'prompt_shortcut' && cw.config?.prompt) {
      const inp = $('#composer-input');
      if (inp) { inp.value = cw.config.prompt; inp.focus(); resizeComposer(); renderComposer(); }
    } else if (cw.value && !LIVE_DASH_KINDS.has(cw.kind)) {
      navigator.clipboard?.writeText?.(cw.value).then(() => toast(`Copied "${cw.title}"`)).catch(() => {});
    }
  });
  grid?.addEventListener('dblclick', (event) => {
    const card = event.target.closest('[data-dash-card]');
    if (!card) return;
    if (card.dataset.dashCard === 'focus') {
      resetHomeDashTimer('preset-focus');
      renderHomeDashboard({ tickOnly: true });
      return;
    }
    const cw = homeDashState.custom.find(w => w.id === card.dataset.dashCard);
    if (cw?.kind === 'pomodoro') {
      resetHomeDashTimer(cw.id, homeDashTimerSeconds(cw.config));
      renderHomeDashboard({ tickOnly: true });
    }
  });
  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && !pop.classList.contains('hidden')) {
      pop.classList.add('hidden');
      btn.setAttribute('aria-expanded', 'false');
      btn.focus?.();
    }
  });
  renderHomeDashboard();
}


// The buttons say Alt Y and Alt N, so the keys work where the keyboard normally is: in the message box as well as on the buttons.
document.addEventListener('keydown', event => {
  const banner = $('#approval-banner');
  if (banner?.dataset.shortcuts !== 'true' || !event.isTrusted || !event.altKey || event.metaKey ||
      event.shiftKey || event.ctrlKey || event.repeat || event.isComposing || !['KeyY','KeyN'].includes(event.code) ||
      !(event.target === document.body || event.target.matches?.('#approval-once,#approval-deny,#composer-input')) ||
      document.querySelector('dialog[open]')) return;
  // Alt also types letters, and Option N starts an ñ on a Mac. So never in the middle of a text.
  if (event.target.id === 'composer-input' && (event.target.value || (event.code === 'KeyN' && /Mac/.test(navigator.platform)))) return;
  const button = $(event.code === 'KeyY' ? '#approval-once' : '#approval-deny');
  if (!button || button.disabled || !button.checkVisibility()) return;
  event.preventDefault();
  event.stopPropagation();
  button.click();
}, true);
