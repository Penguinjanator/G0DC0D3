'use strict';

let promptLibrary = [], promptCatalog = [], promptCatalogCategories = [], promptRevision = '', commandBeingEdited = null;
let promptActiveTab = 'mine', promptCatalogCategory = 'all';
let libraryRequest = 0, writingCommand = false, revisionRequest = 0, proposing = false;
const commandTagPattern = /^(![A-Z][A-Z0-9_-]{0,30}\+?)(?:\s+([\s\S]*))?$/i;
function expandPromptCommand(message, limit) {
  const match = commandTagPattern.exec(message);
  if (!match) return message;
  const tag = match[1].toUpperCase();
  const command = promptLibrary.find(item => item.tag === tag);
  if (!command) return message;
  const expanded = [command.tag,command.prompt,match[2]?.trim()].filter(Boolean).join('\n\n');
  if (expanded.length > limit) throw new Error('The expanded command exceeds this message’s ' + limit.toLocaleString() + '-character limit. Shorten the instructions or message.');
  return expanded;
}

function showPromptLibrary(data) {
  promptLibrary = Array.isArray(data?.commands) ? data.commands : [];
  if (Array.isArray(data?.catalog)) promptCatalog = data.catalog;
  if (Array.isArray(data?.categories)) promptCatalogCategories = data.categories;
  promptRevision = data.revision;
  const mineCount = $('#prompt-mine-count');
  if (mineCount) mineCount.textContent = String(promptLibrary.length);
  const catCount = $('#prompt-catalog-count');
  if (catCount) catCount.textContent = String(promptCatalog.length);
  renderPromptList();
  renderPromptCatalog();
  if (typeof renderQuickCommandsPopover === 'function' && !$('#commands-popover')?.classList.contains('hidden')) {
    renderQuickCommandsPopover();
  }
}
function setPromptLibraryTab(tab) {
  promptActiveTab = tab === 'catalog' ? 'catalog' : 'mine';
  const isCatalog = promptActiveTab === 'catalog';
  $('#prompt-tab-mine')?.classList.toggle('is-active', !isCatalog);
  $('#prompt-tab-mine')?.setAttribute('aria-selected', String(!isCatalog));
  $('#prompt-tab-catalog')?.classList.toggle('is-active', isCatalog);
  $('#prompt-tab-catalog')?.setAttribute('aria-selected', String(isCatalog));
  if ($('#prompt-pane-mine')) $('#prompt-pane-mine').hidden = isCatalog;
  if ($('#prompt-pane-catalog')) $('#prompt-pane-catalog').hidden = !isCatalog;
  if (isCatalog) renderPromptCatalog();
}
function categoryLabelFor(id) {
  return promptCatalogCategories.find(c => c.id === id)?.label || id;
}
function renderPromptCatalog() {
  const catsEl = $('#prompt-catalog-cats');
  const gridEl = $('#prompt-catalog-grid');
  const addCatBtn = $('#prompt-catalog-add-cat');
  if (!catsEl || !gridEl) return;
  const installed = new Set(promptLibrary.map(c => c.tag));
  const cats = [{ id: 'all', label: 'All' }, ...promptCatalogCategories];
  catsEl.innerHTML = cats.map(c => {
    const active = c.id === promptCatalogCategory;
    const count = c.id === 'all' ? promptCatalog.length : promptCatalog.filter(i => i.category === c.id).length;
    return '<button type="button" class="prompt-cat-pill' + (active ? ' is-active' : '') + '" role="tab" aria-selected="' + active + '" data-prompt-cat="' + escapeHTML(c.id) + '">' + escapeHTML(c.label) + ' <small>' + count + '</small></button>';
  }).join('');
  const query = ($('#prompt-catalog-search')?.value || '').trim().toLowerCase();
  const visible = promptCatalog.filter(item => {
    if (promptCatalogCategory !== 'all' && item.category !== promptCatalogCategory) return false;
    if (!query) return true;
    return (item.tag + ' ' + item.summary + ' ' + item.prompt + ' ' + categoryLabelFor(item.category)).toLowerCase().includes(query);
  });
  const missingInView = visible.filter(item => !installed.has(item.tag));
  if (addCatBtn) {
    addCatBtn.hidden = missingInView.length === 0;
    addCatBtn.disabled = writingCommand;
    addCatBtn.textContent = promptCatalogCategory === 'all'
      ? '+ Add all (' + missingInView.length + ')'
      : '+ Add ' + categoryLabelFor(promptCatalogCategory) + ' (' + missingInView.length + ')';
  }
  if (!visible.length) {
    gridEl.innerHTML = '<p class="field-help">No matching meta-prompts in this category.</p>';
    return;
  }
  gridEl.innerHTML = visible.map(item => {
    const isAdded = installed.has(item.tag);
    return '<article class="prompt-booklet-card' + (isAdded ? ' is-added' : '') + '">'
      + '<div class="prompt-booklet-head"><strong class="prompt-booklet-tag">' + escapeHTML(item.tag) + '</strong><span class="prompt-booklet-cat">' + escapeHTML(categoryLabelFor(item.category)) + '</span></div>'
      + '<p class="prompt-booklet-summary">' + escapeHTML(item.summary) + '</p>'
      + '<details class="prompt-booklet-preview"><summary>Preview prompt</summary><p>' + escapeHTML(item.prompt) + '</p></details>'
      + '<div class="prompt-booklet-actions">'
      + (isAdded
        ? '<span class="prompt-added-pill">Added</span><button type="button" class="button button-quiet" data-prompt-catalog-use="' + escapeHTML(item.tag) + '">Use</button>'
        : '<button type="button" class="button button-secondary" data-prompt-catalog-add="' + escapeHTML(item.tag) + '"' + (writingCommand ? ' disabled' : '') + '>+ Add</button>')
      + '</div></article>';
  }).join('');
}
async function addCatalogCommands(items) {
  if (writingCommand || !Array.isArray(items) || !items.length) return;
  writingCommand = true;
  renderPromptCatalog();
  let added = 0;
  try {
    for (const item of items) {
      if (promptLibrary.some(c => c.tag === item.tag)) continue;
      const saved = await api('/api/prompt-commands', {
        method: 'PUT',
        body: JSON.stringify({ tag: item.tag, originalTag: item.tag, version: null, prompt: item.prompt })
      });
      libraryRequest++;
      promptLibrary = saved.commands;
      promptRevision = saved.revision;
      added += 1;
    }
    showPromptLibrary({ commands: promptLibrary, revision: promptRevision, catalog: promptCatalog, categories: promptCatalogCategories });
    if (added === 1) settingsFeedback(items[0].tag + ' added to your commands. Type ' + items[0].tag + ' in chat to use.');
    else if (added > 1) settingsFeedback(added + ' meta-prompts added to your commands.');
  } catch (error) {
    settingsFeedback(error.message, true);
  } finally {
    writingCommand = false;
    renderPromptCatalog();
  }
}
async function loadPromptLibrary(revision) {
  if (revision && revision === promptRevision) return;
  const request = ++libraryRequest, data = await api('/api/prompt-commands');
  if (request === libraryRequest) showPromptLibrary(data);
}
function renderPromptList() {
  const query = $('#prompt-search').value.trim().toLowerCase();
  const matches = promptLibrary.filter(c => (c.tag+' '+c.prompt).toLowerCase().includes(query));
  $('#prompt-list').innerHTML = matches.map(c =>
    '<div class="prompt-item"><button type="button" data-prompt-edit="'+escapeHTML(c.tag)+'"><strong>'+escapeHTML(c.tag)+'</strong><span>'+escapeHTML(c.prompt)+'</span></button>'+
    '<button type="button" class="button button-quiet" data-prompt-use="'+escapeHTML(c.tag)+'" aria-label="Use '+escapeHTML(c.tag)+' in chat">Use</button></div>'
  ).join('') || '<p class="field-help">'+(query?'No matching commands.':'Create a command to reuse a prompt across chats.')+'</p>';
}
function insertPromptTag(tag) {
  const input = $('#composer-input');
  input.value = tag + ' ' + input.value.replace(/^![A-Z][A-Z0-9_-]*\+?(?:\s+|$)/i,'');
  input.dispatchEvent(new Event('input',{bubbles:true}));
  input.focus();
}
function editPrompt(command) {
  revisionRequest++;
  proposing = false;
  commandBeingEdited = command || null;
  $('#prompt-library').hidden = true;
  $('#prompt-new').hidden = true;
  $('#prompt-editor').hidden = false;
  $('#prompt-tag').value = command?.tag || '!';
  $('#prompt-body').value = command?.prompt || '';
  $('#prompt-request').value = '';
  $('#prompt-proposal').hidden = true;
  $('#prompt-revision').open = false;
  $('#prompt-propose').disabled = false;
  $('#prompt-delete').hidden = !command;
  settingsFeedback('Save to update your command library.');
  (command ? $('#prompt-body') : $('#prompt-tag')).focus();
}
function closePromptEditor() {
  revisionRequest++;
  proposing = false;
  commandBeingEdited = null;
  $('#prompt-library').hidden = false;
  $('#prompt-editor').hidden = true;
  $('#prompt-new').hidden = false;
  renderPromptList();
  $('#prompt-new').focus({preventScroll:true});
}
async function savePrompt(remove) {
  if (writingCommand) return;
  if (remove && !commandBeingEdited) return;
  const tag = remove ? commandBeingEdited.tag : $('#prompt-tag').value.trim().toUpperCase();
  const data = {tag, originalTag:commandBeingEdited?.tag || tag, version:commandBeingEdited?.version ?? null, prompt:$('#prompt-body').value};
  if (remove && !confirm('Delete '+tag+' from your command library?')) return;
  writingCommand = true;
  revisionRequest++;
  proposing = false;
  const controls = $$('#prompt-editor input, #prompt-editor textarea, #prompt-editor button');
  controls.forEach(el=>el.disabled=true);
  try {
    const saved = await api('/api/prompt-commands',{method:remove?'DELETE':'PUT',body:JSON.stringify(data)});
    libraryRequest++;
    showPromptLibrary(saved);
    closePromptEditor();
    settingsFeedback(tag + (remove ? ' deleted.' : ' saved.'));
  } catch (error) { settingsFeedback(error.message,true); }
  finally { writingCommand=false; controls.forEach(el=>{ el.disabled = el.id === 'prompt-propose' ? proposing : false; }); }
}
$('#prompt-search')?.addEventListener('input',renderPromptList);
$('#prompt-tab-mine')?.addEventListener('click',()=>setPromptLibraryTab('mine'));
$('#prompt-tab-catalog')?.addEventListener('click',()=>setPromptLibraryTab('catalog'));
$('#prompt-catalog-search')?.addEventListener('input',renderPromptCatalog);
$('#prompt-catalog-cats')?.addEventListener('click',event=>{
  const btn = event.target.closest('[data-prompt-cat]');
  if (!btn) return;
  promptCatalogCategory = btn.dataset.promptCat || 'all';
  renderPromptCatalog();
});
$('#prompt-catalog-add-cat')?.addEventListener('click',()=>{
  const installed = new Set(promptLibrary.map(c => c.tag));
  const query = ($('#prompt-catalog-search')?.value || '').trim().toLowerCase();
  const toAdd = promptCatalog.filter(item => {
    if (installed.has(item.tag)) return false;
    if (promptCatalogCategory !== 'all' && item.category !== promptCatalogCategory) return false;
    if (!query) return true;
    return (item.tag + ' ' + item.summary + ' ' + item.prompt + ' ' + categoryLabelFor(item.category)).toLowerCase().includes(query);
  });
  void addCatalogCommands(toAdd);
});
$('#prompt-catalog-grid')?.addEventListener('click',event=>{
  const addBtn = event.target.closest('[data-prompt-catalog-add]');
  if (addBtn) {
    const item = promptCatalog.find(c => c.tag === addBtn.dataset.promptCatalogAdd);
    if (item) void addCatalogCommands([item]);
    return;
  }
  const useBtn = event.target.closest('[data-prompt-catalog-use]');
  if (useBtn) {
    settingsReturnFocus = $('#composer-input');
    $('#settings-dialog').close();
    insertPromptTag(useBtn.dataset.promptCatalogUse);
  }
});
$('#prompt-new').addEventListener('click',()=>editPrompt(null));
$('#prompt-back').addEventListener('click',closePromptEditor);
$('#prompt-list').addEventListener('click',event=>{
  const edit = event.target.closest('[data-prompt-edit]'), use = event.target.closest('[data-prompt-use]');
  if (edit) editPrompt(promptLibrary.find(c=>c.tag===edit.dataset.promptEdit));
  if (use) { settingsReturnFocus=$('#composer-input'); $('#settings-dialog').close(); insertPromptTag(use.dataset.promptUse); }
});
$('#prompt-editor').addEventListener('submit',event=>{ event.preventDefault(); savePrompt(false); });
$('#prompt-delete').addEventListener('click',()=>savePrompt(true));
$('#prompt-propose').addEventListener('click',async()=>{
  const prompt = $('#prompt-body').value, instruction = $('#prompt-request').value;
  if (!prompt.trim() || !instruction.trim()) { settingsFeedback('Enter instructions and describe the revision first.',true); return; }
  const request = ++revisionRequest;
  proposing = true;
  $('#prompt-propose').disabled = true;
  $('#prompt-proposal').hidden = true;
  settingsFeedback('Drafting with Overseer…');
  try {
    const result = await api('/api/prompt-commands/revise',{method:'POST',body:JSON.stringify({prompt,instruction})});
    if (request !== revisionRequest) return;
    if (prompt !== $('#prompt-body').value || instruction !== $('#prompt-request').value) { settingsFeedback('The draft changed. Request a new revision.'); return; }
    $('#prompt-proposed').value=result.prompt;
    $('#prompt-proposal').hidden=false;
    settingsFeedback('Review the suggestion from '+result.model+'.');
    $('#prompt-proposed').focus();
  } catch(error) { if(request===revisionRequest)settingsFeedback(error.message,true); }
  finally { if(request===revisionRequest){ proposing = false; $('#prompt-propose').disabled=false; } }
});
$('#prompt-accept').addEventListener('click',()=>{
  $('#prompt-body').value=$('#prompt-proposed').value;
  $('#prompt-proposal').hidden=true;
  $('#prompt-revision').open=false;
  $('#prompt-body').focus();
  settingsFeedback('Revision added to the draft. Save to keep it.');
});

const QUICK_CMD_TAB_KEY = 'g0dc0d3.commandsPopoverTab';
let quickCmdTab = (() => {
  try {
    const saved = localStorage.getItem(QUICK_CMD_TAB_KEY);
    return saved === 'bang' || saved === 'slash' ? saved : 'bang';
  } catch { return 'bang'; }
})();
let quickCmdCategory = 'all';

function setQuickCommandsTab(tab) {
  quickCmdTab = tab;
  quickCmdCategory = 'all';
  try { localStorage.setItem(QUICK_CMD_TAB_KEY, tab); } catch {}
  for (const btn of document.querySelectorAll('[data-commands-tab]')) {
    const active = btn.dataset.commandsTab === tab;
    btn.classList.toggle('is-active', active);
    btn.setAttribute('aria-selected', String(active));
  }
  const search = $('#commands-popover-search');
  search.value = '';
  search.placeholder = tab === 'slash' ? 'Filter /commands and skills…' : 'Filter !prompts…';
  $('#commands-popover-manage').title = tab === 'slash' ? 'Manage skills in Settings' : 'Manage prompts in Settings';
  renderQuickCommandsPopover();
  search.focus({ preventScroll: true });
}

function slashPickerItems() {
  const combined = window.getSlashCommands().map(({ cmd, hint, scope, cat, args }) => ({
    tag: cmd, summary: hint, category: cat, args,
    badge: scope ? (scope === 'project' ? 'Project' : 'Skill') : (args ? 'Insert' : 'Run'),
  }));
  const cats = [
    { id: 'all', label: 'All' },
    { id: 'skills', label: 'Skills' },
    { id: 'chat', label: 'Chat & Git' },
    { id: 'modes', label: 'Modes' },
    { id: 'loops', label: 'Loops' },
    { id: 'tools', label: 'Tools' },
  ].filter(c => c.id === 'all' || combined.some(item => item.category === c.id));
  return { combined, cats };
}

function promptPickerItems() {
  const combined = [];
  const seen = new Set();
  for (const c of promptLibrary) {
    const catMatch = promptCatalog.find(item => item.tag === c.tag);
    combined.push({
      tag: c.tag,
      summary: catMatch?.summary || String(c.prompt || '').slice(0, 110),
      category: catMatch?.category || 'mine',
      installed: true,
    });
    seen.add(c.tag);
  }
  for (const item of promptCatalog) {
    if (seen.has(item.tag)) continue;
    combined.push({
      tag: item.tag,
      summary: item.summary || String(item.prompt || '').slice(0, 110),
      category: item.category || 'general',
      installed: false,
    });
  }
  const cats = [
    { id: 'all', label: 'All' },
    { id: 'mine', label: 'Mine' },
    ...promptCatalogCategories,
  ];
  return { combined, cats };
}

function renderQuickCommandsPopover() {
  const catsEl = $('#commands-popover-cats');
  const listEl = $('#commands-popover-list');
  if (!catsEl || !listEl) return;
  const slash = quickCmdTab === 'slash';
  const { combined, cats } = slash ? slashPickerItems() : promptPickerItems();
  if (!cats.some(cat => cat.id === quickCmdCategory)) quickCmdCategory = 'all';
  catsEl.replaceChildren(...cats.map(c => {
    const tab = document.createElement('button');
    tab.type = 'button';
    tab.className = 'commands-cat-pill';
    tab.classList.toggle('is-active', c.id === quickCmdCategory);
    tab.setAttribute('role', 'tab');
    tab.setAttribute('aria-selected', String(c.id === quickCmdCategory));
    tab.dataset.quickCmdCat = c.id;
    tab.textContent = c.label;
    return tab;
  }));
  const q = ($('#commands-popover-search')?.value || '').trim().toLowerCase();
  const visible = combined.filter(item => {
    if (quickCmdCategory === 'mine' && !item.installed) return false;
    if (quickCmdCategory !== 'all' && quickCmdCategory !== 'mine' && item.category !== quickCmdCategory) return false;
    if (!q) return true;
    return (item.tag + ' ' + item.summary + ' ' + categoryLabelFor(item.category)).toLowerCase().includes(q);
  });
  if (!visible.length) {
    const empty = document.createElement('p');
    empty.className = 'commands-popover-empty';
    empty.textContent = slash ? 'No matching commands.' : 'No matching prompts.';
    listEl.replaceChildren(empty);
    return;
  }
  listEl.replaceChildren(...visible.map(item => {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'commands-popover-item';
    button.setAttribute('role', 'option');
    if (slash) {
      button.dataset.quickSlashCmd = item.tag;
      button.dataset.quickSlashArgs = item.args ? '1' : '0';
    } else {
      button.dataset.quickCmdTag = item.tag;
      button.dataset.quickCmdInstalled = item.installed ? '1' : '0';
    }
    const label = (variant, text) => {
      const span = document.createElement('span');
      span.className = 'commands-popover-' + variant;
      span.textContent = text;
      button.append(span);
    };
    label('tag', item.tag);
    label('desc', item.summary);
    if (slash) label('badge', item.badge);
    else if (!item.installed) label('add', '+ Add');
    return button;
  }));
}

function positionQuickCommandsPopover() {
  const pop = $('#commands-popover');
  if (!pop || pop.classList.contains('hidden')) return;
  pop.classList.remove('below', 'centered');
  if (pop.getBoundingClientRect().top >= 12) return;
  pop.classList.add('below');
  if (pop.getBoundingClientRect().bottom > window.innerHeight - 12) {
    pop.classList.replace('below', 'centered');
  }
}

async function openQuickCommandsPopover() {
  const pop = $('#commands-popover');
  const btn = $('#composer-commands');
  if (!pop || !btn) return;
  const opening = pop.classList.contains('hidden');
  if (!opening) { closeQuickCommandsPopover(); return; }
  closeAllPopovers('commands-popover');
  pop.classList.remove('hidden');
  positionQuickCommandsPopover();
  btn.setAttribute('aria-expanded', 'true');
  if (!promptCatalog.length && !promptLibrary.length) {
    try { await loadPromptLibrary(); } catch {}
  }
  if (pop.classList.contains('hidden')) return;
  setQuickCommandsTab(quickCmdTab);
}

$('#composer-commands')?.addEventListener('click', (event) => {
  event.stopPropagation();
  void openQuickCommandsPopover();
});
const commandTabs = $('.commands-popover-tabs');
commandTabs.addEventListener('click', event => {
  const tab = event.target.closest('[data-commands-tab]');
  if (tab) setQuickCommandsTab(tab.dataset.commandsTab);
});
commandTabs.addEventListener('keydown', event => {
  if (!['ArrowLeft', 'ArrowRight'].includes(event.key)) return;
  event.preventDefault();
  setQuickCommandsTab(quickCmdTab === 'bang' ? 'slash' : 'bang');
  commandTabs.querySelector('[aria-selected="true"]').focus();
});
$('#commands-popover-search')?.addEventListener('input', renderQuickCommandsPopover);
$('#commands-popover-cats')?.addEventListener('click', (event) => {
  const pill = event.target.closest('[data-quick-cmd-cat]');
  if (!pill) return;
  quickCmdCategory = pill.dataset.quickCmdCat || 'all';
  renderQuickCommandsPopover();
});
$('#commands-popover-list')?.addEventListener('click', async (event) => {
  const slash = event.target.closest('[data-quick-slash-cmd]');
  if (slash) {
    const cmd = slash.dataset.quickSlashCmd;
    closeQuickCommandsPopover();
    if (slash.dataset.quickSlashArgs !== '1') {
      const result = await executeSlashCommand(cmd);
      if (result?.handled) return;
    }
    const input = $('#composer-input');
    input.value = cmd + ' ' + input.value;
    input.dispatchEvent(new Event('input', { bubbles: true }));
    input.focus();
    return;
  }
  const btn = event.target.closest('[data-quick-cmd-tag]');
  if (!btn) return;
  const tag = btn.dataset.quickCmdTag;
  const isInstalled = btn.dataset.quickCmdInstalled === '1';
  closeQuickCommandsPopover();
  if (!isInstalled) {
    const item = promptCatalog.find(c => c.tag === tag);
    if (item) await addCatalogCommands([item]);
    if (!promptLibrary.some(c => c.tag === tag)) {
      toast('Could not add this command. Try again.');
      return;
    }
  }
  insertPromptTag(tag);
});
$('#commands-popover-manage')?.addEventListener('click', () => {
  closeQuickCommandsPopover();
  if (typeof openSettings === 'function') openSettings(quickCmdTab === 'slash' ? 'memory' : 'prompts');
});
document.addEventListener('click', (event) => {
  const pop = $('#commands-popover');
  if (!pop || pop.classList.contains('hidden')) return;
  // Filtering replaces the clicked category before this event reaches document.
  if (!event.composedPath().includes(pop) && !$('#composer-commands')?.contains(event.target)) {
    closeQuickCommandsPopover();
  }
});
document.addEventListener('keydown', (event) => {
  if (event.key === 'Escape' && !$('#commands-popover')?.classList.contains('hidden')) {
    event.preventDefault();
    event.stopImmediatePropagation();
    closeQuickCommandsPopover();
    $('#composer-input')?.focus();
  }
}, true);
