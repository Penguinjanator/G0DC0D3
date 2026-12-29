/* G0DC0D3 Autocomplete, Unified Model Picker, Live Visualizer & App Bootstrap (split from app.js) */
'use strict';


/* ── Tab completion / autocomplete (/commands & @file) ────── */
(function initTabComplete() {
  const popup = $('#autocomplete-popup');
  const input = $('#composer-input');
  if (!popup || !input) return;

  let acItems = [];
  let acIndex = -1;
  let acVisible = false;
  let acTokenRange = null;

  const SLASH_COMMANDS = [
    { cmd: '/godmode', hint: 'Switch to GODMODƎ sovereign local chat interface', cat: 'modes' },
    { cmd: '/godcode', hint: 'Switch to GODCODƎ autonomous coding & worktree workspace', cat: 'modes' },
    { cmd: '/system', hint: 'Inspect & edit all system prompts and tool schemas', cat: 'tools' },
    { cmd: '/prefill', hint: 'Open Prefills & Message Shaping (chat & reasoning prefills)', cat: 'tools' },
    { cmd: '/models', hint: 'Model connections', cat: 'tools' },
    { cmd: '/prompts', hint: 'Prompt library', cat: 'tools' },
    { cmd: '/rewind', hint: 'Edit or rewind this conversation', cat: 'chat' },
    { cmd: '/plan', hint: 'Switch to read-only Plan Mode', cat: 'modes' },
    { cmd: '/build', hint: 'Switch to Build Mode (allow edits)', cat: 'modes' },
    { cmd: '/effort', hint: 'Set thinking & planning effort (/effort fast | medium | high | max)', cat: 'modes', args: true },
    { cmd: '/fast', hint: 'Switch to Fast / Instant mode (skip todo planning)', cat: 'modes' },
    { cmd: '/compact', hint: 'Compact context into fresh-eyes summary', cat: 'chat' },
    { cmd: '/diff', hint: 'View workspace changes', cat: 'chat' },
    { cmd: '/undo', hint: 'Rewind last git checkpoint (/undo [steps])', cat: 'chat', args: true },
    { cmd: '/rename', hint: 'Rename the current conversation (/rename New Title)', cat: 'chat', args: true },
    { cmd: '/fork', hint: 'Fork this conversation into a new task (/fork [title])', cat: 'chat', args: true },
    { cmd: '/export', hint: 'Copy Markdown transcript to clipboard', cat: 'chat' },
    { cmd: '/migrate', hint: 'Import a workspace from Codex, Claude Code, Antigravity, Gemini CLI or Pi', cat: 'tools' },
    { cmd: '/import', hint: 'Migrate chat history from Claude Code, Codex, Antigravity, Gemini or exports', cat: 'tools' },
    { cmd: '/overwatch', hint: 'Configure Overseer Overwatch security sweeps (Off / Daily / Active)', cat: 'tools' },
    { cmd: '/sweep', hint: 'Run an immediate Overseer Overwatch security sweep', cat: 'tools' },
    { cmd: '/advise', hint: 'Overseer Advisor — review or generate prompt, /skill & framework upgrades', cat: 'tools' },
    { cmd: '/remember', hint: 'Save a note to persistent memory (/remember <note>)', cat: 'chat', args: true },
    { cmd: '/memory', hint: 'Search or manage persistent memory (/memory [query])', cat: 'chat', args: true },
    { cmd: '/skill', hint: 'Save reusable skill (/skill save <name> <instructions>)', cat: 'tools', args: true },
    { cmd: '/save-skill', hint: 'Save current conversation as a reusable /skill', cat: 'tools' },
    { cmd: '/privacy', hint: 'Open Privacy & ZDR Shield (zero telemetry & egress controls)', cat: 'tools' },
    { cmd: '/loops', hint: 'Open Loops hub (Dreams, Schedules, North Star & Autopilot)', cat: 'loops' },
    { cmd: '/schedules', hint: 'Open Scheduled Jobs & Cron Automations (/cron)', cat: 'loops' },
    { cmd: '/northstar', hint: 'Launch a multi-hour North Star AutoResearch hill-climb (/climb)', cat: 'loops' },
    { cmd: '/autopilot', hint: 'Put this conversation on time-boxed or milestone Autopilot (1h–12h · Overseer Twin)', cat: 'loops' },
    { cmd: '/cron', hint: 'Manage recurring cron jobs & timers', cat: 'loops' },
    { cmd: '/alerts', hint: 'Configure optional sounds & desktop notifications', cat: 'tools' },
    { cmd: '/mute', hint: 'Toggle Do Not Disturb (mute / unmute sounds & alerts)', cat: 'tools' },
    { cmd: '/schemas', hint: 'Inspect & edit all JSON tool schemas', cat: 'tools' },
    { cmd: '/inject', hint: 'Open Prefills & Message Shaping lab', cat: 'tools' },
    { cmd: '/model', hint: 'Choose or switch model route', cat: 'modes' },
    { cmd: '/review', hint: 'Review current changes for bugs & tests', cat: 'chat', args: true },
    { cmd: '/test', hint: 'Run targeted tests & checks', cat: 'chat', args: true },
    { cmd: '/help', hint: 'Show available slash commands & shortcuts', cat: 'tools' },
    { cmd: '/router', hint: 'Open Smart Router to choose Auto or compare answers', cat: 'modes' },
    { cmd: '/ultra', hint: 'Toggle Godmode recovery', cat: 'modes' },
    { cmd: '/fixtures', hint: 'Browse test fixtures', cat: 'tools' },
    { cmd: '/theme', hint: 'Switch UI theme (/theme obsidian | minimal | nocturne | light | volcano | psychedelic | hacker | synthwave | ancient | celestial | mosaic)', cat: 'tools', args: true },
    { cmd: '/settings', hint: 'Open settings', cat: 'tools' },
    { cmd: '/forge', hint: 'Forge a task-specific Megaprompt & rubric into the composer (/forge <prompt>)', cat: 'tools', args: true },
    { cmd: '/visualize', hint: 'Open bespoke Live Sidecar Visualizer for what the agent is doing (/visualize [refinement])', cat: 'tools' },
    { cmd: '/browser', hint: 'Open Live Browser mirror (/browser window | headless | close)', cat: 'tools' },
    { cmd: '/harness', hint: 'Message a project app · /harness codex, claude or antigravity', cat: 'tools', args: true },
    { cmd: '/conclave', hint: 'Open The Conclave or launch directly (/conclave <mission> | roster | demo | forge)', cat: 'loops', args: true },
    { cmd: '/swarm', hint: 'Open The Conclave multi-agent swarm visualizer', cat: 'loops' },
    { cmd: '/benchmark', hint: 'Run offline harness diagnostics', cat: 'tools' },
    { cmd: '/clear', hint: 'Start a new conversation', cat: 'chat' },
  ];
  // Keep the picker and typed autocomplete on the same list, including project skills.
  const builtInNames = new Set(SLASH_COMMANDS.map(c => c.cmd));
  function slashSkills() {
    return (state.skills || []).map(skill => ({
      cmd: (skill.command || '/' + skill.name).toLowerCase(),
      hint: skill.description || '',
      scope: skill.scope || 'global',
      cat: 'skills',
      args: true,
    })).filter(skill => !builtInNames.has(skill.cmd));
  }
  window.getSlashCommands = () => [...slashSkills(), ...SLASH_COMMANDS];

  function formatFileBytes(bytes) {
    if (!Number.isFinite(bytes)) return '';
    return bytes >= 1024 ? `${(bytes / 1024).toFixed(1)} KB` : `${bytes} B`;
  }

  function getCompletions(text, hasMention) {
    acTokenRange = null;
    // Only the token at the caret can be a file mention. Earlier @s are ordinary prose.
    if (hasMention) {
      const cursorPos = input.selectionStart ?? text.length;
      let start = cursorPos;
      while (start > 0 && !/\s/.test(text[start - 1])) start--;
      if (start < cursorPos && text[start] === '@') {
        acTokenRange = { start, end: cursorPos };
        const query = text.slice(start + 1, cursorPos).toLowerCase();
        const matches = [];
        const files = Array.isArray(selectedData?.files) ? selectedData.files : [];
        for (const file of files) {
          if (query && !file.path.toLowerCase().includes(query)) continue;
          matches.push({ value: `@${file.path} `, label: file.path, hint: formatFileBytes(file.bytes), kind: '@' });
          if (matches.length === 12) break;
        }
        return matches;
      }
    }
    const trimmed = text.trimStart();
    if (/^![A-Z0-9_+-]*$/i.test(trimmed)) return promptLibrary.filter(c=>c.tag.startsWith(trimmed.toUpperCase())).slice(0,12).map(c=>({value:c.tag+' ',label:c.tag,hint:c.prompt,kind:'!'}));
    if (trimmed.startsWith('/') && !trimmed.includes(' ')) {
      const query = trimmed.toLowerCase();
      const builtIns = SLASH_COMMANDS
        .filter(c => c.cmd.startsWith(query))
        .map(c => ({ value: c.cmd, label: c.cmd, hint: c.hint, kind: '/' }));
      const dynamicSkills = slashSkills()
        .map(({ cmd, hint, scope }) => ({
          value: cmd + ' ', label: cmd, kind: 'skill', scope,
          hint: (scope === 'project' ? 'project' : 'skill') + (hint ? ' · ' + hint : ''),
        }))
        .filter(s => s.label.startsWith(query) || s.hint.toLowerCase().includes(query.slice(1)));
      return [...dynamicSkills, ...builtIns].slice(0, 30);
    }
    return [];
  }

  function renderPopup() {
    popup.innerHTML = acItems.map((item, i) => {
      const isFile = item.kind === '@';
      const isSkill = item.kind === 'skill';
      const kindPill = isFile
        ? '<span class="ac-kind ac-kind-file">FILE</span>'
        : isSkill
          ? `<span class="ac-kind ac-kind-skill">${item.scope === 'project' ? 'PROJ' : 'SKILL'}</span>`
          : '<span class="ac-kind ac-kind-cmd">CMD</span>';
      let labelHtml;
      if (isFile) {
        const slash = item.label.lastIndexOf('/');
        if (slash >= 0) {
          const dir = item.label.slice(0, slash + 1);
          const name = item.label.slice(slash + 1);
          labelHtml = `<span class="ac-dir">${escapeHTML(dir)}</span><span class="ac-name">${escapeHTML(name)}</span>`;
        } else {
          labelHtml = `<span class="ac-name">${escapeHTML(item.label)}</span>`;
        }
      } else {
        labelHtml = `<span class="ac-name">${escapeHTML(item.label)}</span>`;
      }
      return `<button type="button" class="autocomplete-item" role="option" data-ac-index="${i}" id="ac-option-${i}" tabindex="-1" aria-selected="${i === acIndex}">`
        + kindPill
        + `<span class="ac-label">${labelHtml}</span>`
        + `<span class="ac-hint">${escapeHTML(item.hint)}</span></button>`;
    }).join('');
    popup.classList.remove('hidden');
    popup.removeAttribute('aria-hidden');
    acVisible = true;
    composerAutocompleteState.visible = true;
    input.setAttribute('aria-expanded', 'true');
    input.setAttribute('aria-activedescendant','ac-option-'+acIndex);
    popup.scrollTop = 0;
  }

  function hidePopup() {
    if (!acVisible) return;
    popup.classList.add('hidden');
    popup.setAttribute('aria-hidden', 'true');
    acVisible = false;
    composerAutocompleteState.visible = false;
    acIndex = -1;
    input.setAttribute('aria-expanded','false');
    input.removeAttribute('aria-activedescendant');
    acTokenRange = null;
  }

  let suppressNextInput = false;

  function acceptItem(index) {
    const item = acItems[index];
    if (!item) return;
    if (item.kind === '@' && acTokenRange) {
      const before = input.value.slice(0, acTokenRange.start);
      const after = input.value.slice(acTokenRange.end);
      input.value = before + item.value + after;
      const nextPos = before.length + item.value.length;
      hidePopup();
      suppressNextInput = true;
      input.dispatchEvent(new Event('input', { bubbles: true }));
      input.focus();
      try { input.setSelectionRange(nextPos, nextPos); } catch {}
      return;
    }
    input.value = item.value;
    hidePopup();
    suppressNextInput = true;
    input.dispatchEvent(new Event('input', { bubbles: true }));
    input.focus();
    try { input.setSelectionRange(input.value.length, input.value.length); } catch {}
  }

  composerAutocompleteState.hide = hidePopup;
  composerAutocompleteState.accept = () => { if (acItems.length) acceptItem(acIndex >= 0 && acIndex < acItems.length ? acIndex : 0); };
  composerAutocompleteState.shouldDeferEnter = () => {
    if (!acVisible || !acItems.length) return false;
    const item = acItems[acIndex >= 0 && acIndex < acItems.length ? acIndex : 0];
    if (!item) return false;
    if (item.kind === '@') return true;
    if (item.kind === '/' || item.kind === 'skill') {
      // If user already typed the exact slash command, let Enter submit & execute it.
      return input.value.trim().toLowerCase() !== item.label.toLowerCase();
    }
    return false;
  };
  composerAutocompleteState.handleKeydown = (event) => {
    if (!acVisible || !acItems.length || event.isComposing || event.shiftKey || event.altKey || event.metaKey || event.ctrlKey) return false;
    const activeIdx = acIndex >= 0 && acIndex < acItems.length ? acIndex : 0;
    const activeItem = acItems[activeIdx];
    const isExactSlash = (activeItem?.kind === '/' || activeItem?.kind === 'skill')
      && input.value.trim().toLowerCase() === activeItem.label.toLowerCase();
    if (event.key === 'Tab' || (event.key === 'Enter' && ['!', '/', '@', 'skill'].includes(activeItem?.kind) && !isExactSlash)) {
      event.preventDefault();
      event.stopImmediatePropagation();
      acceptItem(activeIdx);
      return true;
    }
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      event.stopImmediatePropagation();
      acIndex = (activeIdx + (event.key === 'ArrowDown' ? 1 : -1) + acItems.length) % acItems.length;
      popup.children[activeIdx]?.setAttribute('aria-selected', 'false');
      popup.children[acIndex]?.setAttribute('aria-selected', 'true');
      input.setAttribute('aria-activedescendant', 'ac-option-' + acIndex);
      popup.children[acIndex]?.scrollIntoView({ block: 'nearest' });
      return true;
    }
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopImmediatePropagation();
      hidePopup();
      return true;
    }
    if (event.key === 'Enter') {
      hidePopup();
      return false;
    }
    return false;
  };

  function updateCompletions() {
    if (suppressNextInput) { suppressNextInput = false; return; }
    const text = input.value;
    const hasMention = text.includes('@');
    if (!hasMention && !/^\s*[!/]/.test(text)) { hidePopup(); return; }
    const next = getCompletions(text, hasMention);
    if (!next.length) { hidePopup(); return; }
    // The token range can change even when the visible suggestions stay identical.
    if (acVisible && acIndex === 0 && next.length === acItems.length && next.every((item, i) =>
      item.value === acItems[i].value && item.hint === acItems[i].hint && item.kind === acItems[i].kind && item.scope === acItems[i].scope)) return;
    acItems = next;
    acIndex = 0;
    renderPopup();
  }

  input.addEventListener('input', updateCompletions);
  input.addEventListener('blur',()=>{ if (!popup.matches(':hover')) hidePopup(); });
  document.addEventListener('close',hidePopup,true);

  popup.addEventListener('mousedown', (event) => {
    if (event.target.closest('[data-ac-index]')) event.preventDefault();
  });
  popup.addEventListener('click', (event) => {
    const btn = event.target.closest('[data-ac-index]');
    if (btn) acceptItem(Number(btn.dataset.acIndex));
  });

  document.addEventListener('click', (event) => {
    if (acVisible && !popup.contains(event.target) && event.target !== input) hidePopup();
  });
})();

/* One selection surface for the composer and Settings. */
let pickerScope = null;
let pickerReturnFocus = null;
let pickerModels = [];
let pickerIndex = 0;
let pickerLoading = false;
let pickerProviderFilter = 'all';
let pickerVisibleLimit = 80;
let recentModels = [];
try { const saved = JSON.parse(localStorage.getItem('g0dc0d3.recentModels') || '[]'); if (Array.isArray(saved)) recentModels = saved.filter(id => typeof id === 'string').slice(0, 5); } catch {}

function modelSelectionLock(task) {
  if (!task) return '';
  if (isCrewBusy(task)) return 'Finish or dismiss the crew to change models.';
  if (task.draining && !ACTIVE.has(task.status)) return 'Workspace work is still settling; try again in a moment.';
  if (task.status === 'cancelled') return 'Cancelled tasks cannot change models.';
  return '';
}

function modelEligibilityReason(p, task) {
  if (!p) return 'Unavailable';
  if (p.available === false) return 'Unavailable';
  if (!isProviderPrivacyAllowed(p) && !task?.fixtureId) {
    if (state.privacy?.settings?.privateOnly || (state.privacy?.settings?.strictZdr && (catalogId(p.id) || p.catalogProvider === 'venice')))
      return 'Blocked by privacy policy';
    // Unregistered Venice and OpenRouter catalog entries inherit their
    // connection's policy until a model ID has its own server-side record.
    const alias = catalogId(p.id) || p.catalogAdd;
    const connection = alias && (p.catalogProvider === 'openrouter' || p.id.startsWith('openrouter:')
      ? state.openrouterConnectionId : state.veniceConnectionId);
    if (!connection || state.privacy?.settings?.localOnly || !isProviderPrivacyAllowed(providerById(connection)))
      return state.privacy?.settings?.localOnly ? 'Airgap blocked' : 'Blocked by privacy policy';
  }
  const isConversation = task ? task.workspaceKind === 'conversation' : !pendingProject;
  if (!isConversation && catalogId(p.id)) return 'Chats only';
  if (!isConversation && (p.capabilities?.tools === false || p.supportsFunctionCalling === false)) return 'No tool support';
  return '';
}

function pickerTask() { return pickerScope && selectedData?.task?.id === pickerScope ? selectedData.task : null; }
function selectableModels(task) {
  const configured = state.providers.filter(p => p.available !== false && (task?.fixtureId || p.kind !== 'scripted'));
  const configuredIds = new Set(configured.map(p => p.id));
  const isProject = task ? task.workspaceKind !== 'conversation' : Boolean(pendingProject);
  const catalog = veniceCatalog.models.filter(m => m && m.available !== false).flatMap(m => {
    if (!isProject) return [m];
    // Direct catalog aliases are chat-only in the runtime. Project selections
    // use the existing add-model route and the same connected Venice account.
    if (configured.some(p => /venice/i.test(p.id) && p.model === m.model)) return [];
    return [{ ...m, id: 'venice:' + m.model.replaceAll('/', '-'), kind: 'http', catalogAdd: true, catalogProvider: 'venice' }];
  });
  // The catalog and configured Venice connections can refer to the same model.
  const catalogModels = new Set(catalog.map(model => model.model));
  // Hide bare CLI subscription alias when per-model entries (e.g. codex-cli:gpt-5.4) are already present,
  // unless it is the active model for this task.
  const cliSubIdsWithChildren = new Set(
    configured
      .filter(p => ['codex', 'claude', 'antigravity-cli', 'gemini-cli', 'copilot-cli', 'grok-cli'].includes(p.kind) && p.id.includes(':'))
      .map(p => p.id.split(':')[0])
  );
  const base = [
    ...catalog,
    ...configured.filter(p => {
      if (catalogModels.has(p.model) && /venice/i.test(p.id)) return false;
      if (cliSubIdsWithChildren.has(p.id) && task?.providerId !== p.id) return false;
      return true;
    })
  ];
  if (!task?.fixtureId && openrouterCatalog.connected && Array.isArray(openrouterCatalog.models) && openrouterCatalog.models.length) {
    const existingIds = new Set(base.map(p => p.id));
    const existingOpenRouterModels = new Set(base.filter(p => p.id?.startsWith('openrouter:')).map(p => p.model).filter(Boolean));
    for (const m of openrouterCatalog.models) {
      if (existingIds.has(m.id) || existingOpenRouterModels.has(m.model)) continue;
      base.push({ ...m, kind: 'http', catalogAdd: true, catalogProvider: 'openrouter' });
    }
  }
  if (!task?.fixtureId) {
    for (const prov of DIRECT_CATALOG_KEYS) {
      const dcat = directCatalogs[prov];
      if (!dcat?.connected || !Array.isArray(dcat.models) || !dcat.models.length) continue;
      const existingIds = new Set(base.map(p => p.id));
      const existingModels = new Set(base.filter(p => p.id?.startsWith(`${prov}:`)).map(p => p.model).filter(Boolean));
      for (const m of dcat.models) {
        if (existingIds.has(m.id) || existingModels.has(m.model) || configuredIds.has(m.id)) continue;
        base.push({ ...m, kind: 'http', catalogAdd: true, catalogProvider: prov });
      }
    }
  }
  return state.privacy?.settings?.privateOnly ? base.filter(isProviderPrivacyAllowed) : base;
}

function positionModelPicker() {
  const dialog = $('#model-picker');
  if (!dialog.open) return;
  const anchor = pickerReturnFocus?.getBoundingClientRect();
  const inSettings = $('#settings-dialog')?.open;
  dialog.style.width = `${Math.min(480, window.innerWidth - 24)}px`;
  dialog.style.maxHeight = `${Math.min(560, window.innerHeight - 32)}px`;
  const left = inSettings || !anchor || window.innerWidth <= 540 ? (window.innerWidth - dialog.offsetWidth) / 2 : anchor.left;
  const top = inSettings || !anchor ? (window.innerHeight - dialog.offsetHeight) / 2 : anchor.top - dialog.offsetHeight - 8;
  dialog.style.left = `${Math.max(12, Math.min(left, window.innerWidth - dialog.offsetWidth - 12))}px`;
  dialog.style.top = `${Math.max(16, Math.min(top, window.innerHeight - dialog.offsetHeight - 16))}px`;
}

function highlightPickerModel(index, scroll = false) {
  if (!pickerModels.length) { pickerIndex = 0; return; }
  pickerIndex = ((index % pickerModels.length) + pickerModels.length) % pickerModels.length;
  $$('#model-picker-results [role="option"]').forEach((row, i) => row.classList.toggle('highlighted', i === pickerIndex));
  const row = $$('#model-picker-results [role="option"]')[pickerIndex];
  if (row) $('#model-picker-search').setAttribute('aria-activedescendant', row.id);
  else $('#model-picker-search').removeAttribute('aria-activedescendant');
  if (scroll) row?.scrollIntoView({block:'nearest'});
}

const CLEAN_MODEL_VENDOR_PREFIX = /^(?:google|openai|anthropic|x-ai|xai|meta-llama|meta|deepseek|qwen|mistralai|mistral|nousresearch|moonshotai|z-ai|minimax|cohere|perplexity|nvidia|allenai|microsoft|alibaba|bytedance|stepfun|xiaomi|baidu)\//i;
const CLEAN_MODEL_PROVIDER_SUFFIX = /\s*·\s*(?:(?:Google|OpenAI|Anthropic|Meta|GitHub)\s+)?(?:Antigravity|OpenRouter|Venice|Codex|Claude Code|Claude|Gemini API|Gemini|OpenAI API|OpenAI|Anthropic API|Anthropic|xAI|Grok|Meta AI|Nous|Copilot|Ollama|LM Studio|Local|llama\.cpp|MLX|vLLM).*$/i;
const CLEAN_MODEL_EFFORT_SUFFIX = /-(xhigh|high|medium|low|minimal)$/i;
const CLEAN_MODEL_TOKEN_MAP = Object.freeze({
  gpt: 'GPT',
  o1: 'o1',
  o3: 'o3',
  o4: 'o4',
  r1: 'R1',
  v2: 'V2',
  v3: 'V3',
  v4: 'V4',
  glm: 'GLM',
  deepseek: 'DeepSeek',
  minimax: 'MiniMax',
  codestral: 'Codestral',
  devstral: 'Devstral',
  qwen: 'Qwen',
  qwen2: 'Qwen 2',
  qwen3: 'Qwen 3',
  llama: 'Llama',
  gemini: 'Gemini',
  claude: 'Claude',
  grok: 'Grok',
  hermes: 'Hermes',
  kimi: 'Kimi',
  mistral: 'Mistral',
  moe: 'MoE',
  it: 'IT',
  fp8: 'FP8',
  gguf: 'GGUF',
  xhigh: 'xHigh',
  high: 'High',
  medium: 'Medium',
  low: 'Low',
  minimal: 'Minimal',
});

function formatCleanModelName(input) {
  const rawLabel = typeof input === 'string'
    ? input
    : (input?.label || input?.model || input?.id || '');
  let s = String(rawLabel || '').trim();
  if (!s) return '';
  if (/·\s*CLI default$/i.test(s)) return s.replace(/\s*·\s*CLI default$/i, ' (Default)');
  s = s.replace(CLEAN_MODEL_PROVIDER_SUFFIX, '').trim();
  // Strip redundant provider prefix on raw IDs like "openrouter:google/gemini-4-neon" (never strip Ollama tags like "qwen3:32b")
  const knownIdPrefix = /^(?:openrouter|venice-catalog|venice|openai|anthropic|xai|gemini|meta|nous|ollama|local-engine|local|codex-cli|claude-code|antigravity-cli|antigravity|gemini-cli|copilot-cli|grok-cli):/i;
  if (knownIdPrefix.test(s) && !/\s/.test(s)) {
    s = s.replace(knownIdPrefix, '');
  }
  s = s.replace(CLEAN_MODEL_VENDOR_PREFIX, '').trim();
  // Normalize Ollama-style colon tags ("qwen3:32b" -> "qwen3-32b") while stripping ":latest"
  if (!/\s/.test(s) && s.includes(':')) {
    s = s.replace(/:latest$/i, '').replace(/:/g, '-');
  }
  // Already a clean human-formatted name (e.g. Venice "Gemini 4 Neon", "GPT-6.2 Astra Pro")
  if (/\s/.test(s) && /[A-Z]/.test(s) && !/^[a-z0-9._-]+\s+\(/.test(s)) {
    return s;
  }
  // Extract optional trailing effort suffix (-high, -xhigh, -medium, -low)
  let effortLabel = '';
  const effMatch = CLEAN_MODEL_EFFORT_SUFFIX.exec(s);
  if (effMatch) {
    effortLabel = CLEAN_MODEL_TOKEN_MAP[effMatch[1].toLowerCase()] || effMatch[1];
    s = s.slice(0, effMatch.index);
  }
  // Normalize hyphenated minor versions like "opus-5-5" or "gemini-2-5-pro" -> "5.5", "2.5"
  s = s.replace(/(?<=[a-z]-)(\d)-(\d)(?=$|-)/gi, '$1.$2');
  const tokens = s.split(/[-_]+/).filter(Boolean);
  if (!tokens.length) return rawLabel;
  const formatted = [];
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    const lower = t.toLowerCase();
    if (CLEAN_MODEL_TOKEN_MAP[lower]) {
      formatted.push(CLEAN_MODEL_TOKEN_MAP[lower]);
    } else if (/^qwen(\d+(?:\.\d+)?)$/i.test(t)) {
      formatted.push(`Qwen ${t.slice(4)}`);
    } else if (/^(\d+(?:\.\d+)?)(b|k|m)$/i.test(t)) {
      formatted.push(t.toUpperCase());
    } else if (/^a\d+b$/i.test(t)) {
      formatted.push(t.toUpperCase());
    } else if (/^\d/.test(t)) {
      formatted.push(t);
    } else {
      formatted.push(t.charAt(0).toUpperCase() + t.slice(1));
    }
  }
  let out = formatted.join(' ').replace(/\bGPT (\d)/g, 'GPT-$1');
  if (effortLabel) out = `${out} (${effortLabel})`;
  return out;
}
window.formatCleanModelName = formatCleanModelName;

function modelMetaById(id) {
  if (!id || !Array.isArray(state.modelGroups)) return null;
  const all = state.modelGroups.find(g => g.id === 'all-smartest');
  const fromAll = all?.models?.find(m => m.id === id);
  if (fromAll) return fromAll;
  for (const g of state.modelGroups) {
    const found = g.models?.find(m => m.id === id);
    if (found) return found;
  }
  return null;
}

function pickerBucketOf(p) {
  const id = String(p?.id || '');
  if (p?.kind === 'codex' || id === 'codex-cli' || id.startsWith('codex-cli:')) return 'codex-cli';
  if (p?.kind === 'claude' || id === 'claude-code' || id.startsWith('claude-code:')) return 'claude-code';
  if (p?.kind === 'antigravity-cli' || p?.kind === 'antigravity' || id === 'antigravity-cli' || id.startsWith('antigravity-cli:') || id.startsWith('antigravity:')) return 'antigravity-cli';
  if (p?.kind === 'grok-cli' || id === 'grok-cli' || id.startsWith('grok-cli:')) return 'grok-cli';
  if (p?.kind === 'gemini-cli' || id === 'gemini-cli' || id.startsWith('gemini-cli:')) return 'gemini-cli';
  if (p?.kind === 'copilot-cli' || id === 'copilot-cli' || id.startsWith('copilot-cli:')) return 'copilot-cli';
  if (p?.catalogProvider === 'openrouter' || id.startsWith('openrouter:')) return 'openrouter';
  if (catalogId(id) || id.startsWith('venice:') || /venice/i.test(id)) return 'venice';
  if (p?.catalogProvider === 'anthropic' || id.startsWith('anthropic:')) return 'anthropic';
  if (p?.catalogProvider === 'openai' || id.startsWith('openai:')) return 'openai';
  if (p?.catalogProvider === 'xai' || id.startsWith('xai:')) return 'xai';
  if (p?.catalogProvider === 'gemini' || id.startsWith('gemini:')) return 'gemini';
  if (p?.catalogProvider === 'meta' || id.startsWith('meta:')) return 'meta';
  if (id.startsWith('nous:')) return 'nous';
  if (p?.tier === 'local' || id.startsWith('local:')) return 'local';
  if (p?.kind === 'cli') return 'cli';
  return 'other';
}

const PICKER_BUCKET_BRANDS = {
  'codex-cli': 'openai',
  'claude-code': 'anthropic',
  'antigravity-cli': 'google',
  'grok-cli': 'xai',
  'gemini-cli': 'google',
  'copilot-cli': 'copilot',
  openrouter: 'openrouter',
  venice: 'venice',
  anthropic: 'anthropic',
  openai: 'openai',
  xai: 'xai',
  gemini: 'google',
  meta: 'meta',
  nous: 'nous',
  local: 'ollama',
};

const PICKER_BUCKET_LABELS = {
  all: 'All',
  'codex-cli': 'Codex',
  'claude-code': 'Claude Code',
  'antigravity-cli': 'Antigravity',
  'grok-cli': 'Grok CLI',
  'gemini-cli': 'Gemini CLI',
  'copilot-cli': 'Copilot',
  openrouter: 'OpenRouter',
  venice: 'Venice',
  anthropic: 'Anthropic',
  openai: 'OpenAI',
  xai: 'Grok (xAI)',
  gemini: 'Gemini',
  meta: 'Meta / Muse',
  nous: 'Nous',
  local: 'Local',
  cli: 'CLI',
  other: 'Other',
};

function getOrderedChatModels({ includeCatalog = false } = {}) {
  const base = typeof selectableModels === 'function' ? selectableModels(null) : liveProviders();
  const models = includeCatalog ? [...base] : base.filter(m => m && !m.catalogAdd);
  const selected = typeof newConversationProviders === 'function' ? newConversationProviders()[0] : '';
  const prioMode = window.G0DModelPriority?.activeMode?.(null) || 'godmode';
  const rank = p => {
    const customRank = window.G0DModelPriority?.rankOf?.(prioMode, p.id) || 0;
    if (customRank < 0) return customRank;
    if (p.id === selected) return -3;
    if (Array.isArray(recentModels) && recentModels.includes(p.id)) return recentModels.indexOf(p.id) - 2;
    if (p.catalogAdd) return 20;
    return 10;
  };
  const metaOf = p => p?.meta || (typeof modelMetaById === 'function' ? modelMetaById(p?.id) : null);
  const iqOf = p => {
    const m = metaOf(p);
    return Number(m?.effectiveIntelligence ?? m?.intelligence ?? 0);
  };
  models.sort((a, b) => rank(a) - rank(b) || (iqOf(b) - iqOf(a)) || (a.label || a.id).localeCompare(b.label || b.id));
  return models;
}
window.getOrderedChatModels = getOrderedChatModels;

function modelMediaLabels(p) {
  const meta = catalogId(p.id) || p.catalogProvider === 'venice' ? p.modelMetadata :
    (p.id === state.veniceConnectionId || p.id?.startsWith('venice:')) ? veniceCatalog.models.find(m => m.model === p.model)?.modelMetadata : null;
  return [meta?.supportsVideoInput && 'Video', meta?.supportsAudioInput && 'Audio'].filter(Boolean);
}
function modelMatchesQuery(p, query) {
  return !query || [p.label, p.name, p.model, p.id, ...modelMediaLabels(p)].join(' ').toLowerCase().includes(query);
}

function renderModelPicker() {
  if (!$('#model-picker').open) return;
  const task = pickerTask();
  const isTaskActive = Boolean(task && ACTIVE.has(task.status));
  const pendingNext = task && Array.isArray(task.pendingProviders) && task.pendingProviders.length ? task.pendingProviders[0] : null;
  const selected = pendingNext || task?.providerId || newConversationProviders()[0];
  const previous = pickerModels[pickerIndex]?.id;
  const initialRender = pickerModels.length === 0;
  const rawQuery = $('#model-picker-search').value.trim();
  const query = rawQuery.toLowerCase();
  const models = selectableModels(task);
  const needs = pickerCustomSelect ? [] : clipRequirements();
  // Keep the actual active connection visible even when a catalog alias exists.
  if (selected && !models.some(p => p.id === selected)) {
    const active = providerById(selected);
    if (active && active.available !== false) models.unshift(active);
  }
  const bucketCounts = new Map();
  for (const m of models) {
    const b = pickerBucketOf(m);
    bucketCounts.set(b, (bucketCounts.get(b) || 0) + 1);
  }
  if (pickerProviderFilter !== 'all' && !bucketCounts.has(pickerProviderFilter)) {
    pickerProviderFilter = 'all';
  }
  const filterBar = $('#model-picker-filters');
  if (filterBar) {
    if (bucketCounts.size >= 2) {
      filterBar.classList.remove('hidden');
      const order = ['codex-cli', 'claude-code', 'antigravity-cli', 'grok-cli', 'gemini-cli', 'copilot-cli', 'openai', 'anthropic', 'xai', 'gemini', 'meta', 'openrouter', 'venice', 'nous', 'local', 'cli', 'other'].filter(b => bucketCounts.has(b));
      const chips = [
        `<button type="button" class="model-filter-chip${pickerProviderFilter === 'all' ? ' active' : ''}" data-picker-filter="all" aria-pressed="${pickerProviderFilter === 'all'}">All · ${models.length}</button>`,
        ...order.map(b => {
          const chipIcon = PICKER_BUCKET_BRANDS[b] ? modelBrandSvg(PICKER_BUCKET_BRANDS[b], 12) : '';
          return `<button type="button" class="model-filter-chip${pickerProviderFilter === b ? ' active' : ''}" data-picker-filter="${b}" aria-pressed="${pickerProviderFilter === b}">${chipIcon}<span>${escapeHTML(PICKER_BUCKET_LABELS[b] || b)} · ${bucketCounts.get(b)}</span></button>`;
        })
      ];
      filterBar.innerHTML = chips.join('');
    } else {
      filterBar.classList.add('hidden');
      filterBar.textContent = '';
    }
  }
  const prioMode = window.G0DModelPriority?.activeMode?.(task) || 'godmode';
  const rank = p => {
    if (needs.length && needs.every(label => modelMediaLabels(p).includes(label))) return -10000;
    const customRank = window.G0DModelPriority?.rankOf?.(prioMode, p.id) || 0;
    if (customRank < 0) return customRank;
    if (p.id === selected) return -3;
    if (recentModels.includes(p.id)) return recentModels.indexOf(p.id) - 2;
    if (p.catalogAdd) return query ? 12 : 20;
    return 10;
  };
  const metaOf = p => p?.meta || modelMetaById(p?.id);
  const iqOf = p => {
    const m = metaOf(p);
    return Number(m?.effectiveIntelligence ?? m?.intelligence ?? 0);
  };
  models.sort((a,b) => rank(a) - rank(b) || (iqOf(b) - iqOf(a)) || (a.label || a.id).localeCompare(b.label || b.id));
  const scoped = pickerProviderFilter === 'all' ? models : models.filter(p => pickerBucketOf(p) === pickerProviderFilter);
  const matched = scoped.filter(p => modelMatchesQuery(p, query));
  // If OpenRouter is connected and the user typed a custom org/model slug not yet listed, offer 1-click add.
  if (!task?.fixtureId && openrouterCatalog.connected && /^[a-zA-Z0-9][a-zA-Z0-9._-]+\/[a-zA-Z0-9][a-zA-Z0-9:._/+~-]{0,120}$/.test(rawQuery)) {
    const exactExists = matched.some(p => p.model?.toLowerCase() === query && p.id?.startsWith('openrouter:'));
    if (!exactExists) {
      matched.push({
        id: 'openrouter:' + rawQuery.replaceAll('/', '-'),
        model: rawQuery,
        label: `${rawQuery} · OpenRouter`,
        kind: 'http',
        catalogAdd: true,
        catalogProvider: 'openrouter',
        customSlug: true
      });
    }
  }
  const totalMatches = matched.length;
  pickerModels = matched.slice(0, pickerVisibleLimit);
  const lock = modelSelectionLock(task);
  setText('#model-picker-scope', `${task ? 'This chat' : 'New chats'} · ${prioMode === 'godmode' ? '✦ GODMODƎ' : '◈ Regular'}`);
  setText('#model-picker-count', pickerLoading ? 'Loading…' : `${totalMatches} ${totalMatches === 1 ? 'model' : 'models'}`);
  const race = task ? task.answerRace : RecoveryUI.preferences().answerRace;
  const completedCoding = Boolean(task && task.status === 'completed' && !(task.workspaceKind === 'conversation' && ['answered', 'imported'].includes(task.completionKind)));
  const activeNote = isTaskActive
    ? (pendingNext
        ? `Queued for your next message: ${providerById(pendingNext)?.label || pendingNext}. Current turn finishes on ${providerById(task.providerId)?.label || task.providerId}.`
        : 'Response in progress — pick a model for your next message.')
    : completedCoding
      ? (pendingNext
          ? `Queued for your next follow-up: ${providerById(pendingNext)?.label || pendingNext}.`
          : 'Pick a model to queue for your next follow-up.')
      : null;
  const noteText = lock || activeNote || (race ? 'Conclave Race is on. This model is used when the race is off.' : '');
  const noteEl = $('#model-picker-note');
  if (noteEl) {
    noteEl.textContent = noteText;
    noteEl.classList.toggle('hidden', !noteText);
  }
  const rowsHtml = pickerModels.map((p,i) => {
    const name = formatCleanModelName(p) || p.label || p.model || p.id;
    const isOr = p.id?.startsWith('openrouter:') || p.catalogProvider === 'openrouter';
    const isOpenAi = p.id?.startsWith('openai:') || p.catalogProvider === 'openai';
    const isAnthropic = p.id?.startsWith('anthropic:') || p.catalogProvider === 'anthropic';
    const isXai = p.id?.startsWith('xai:') || p.catalogProvider === 'xai';
    const isGemini = p.id?.startsWith('gemini:') || p.catalogProvider === 'gemini';
    const isMeta = p.id?.startsWith('meta:') || p.catalogProvider === 'meta';
    const connection = catalogId(p.id) || /venice/i.test(p.id)
      ? 'Venice'
      : isOr ? 'OpenRouter'
      : isOpenAi ? 'OpenAI API'
      : isAnthropic ? 'Anthropic API'
      : isXai ? 'xAI (Grok)'
      : isGemini ? 'Gemini API'
      : isMeta ? 'Meta AI'
      : kindLabel(p.kind || 'http').replace(/^Live · /, '');
    const meta = metaOf(p);
    const ineligibleReason = modelEligibilityReason(p, task);
    const airgapBlocked = ineligibleReason === 'Airgap blocked';
    const cleanZdr = meta?.zdr?.label && !/custom endpoint/i.test(meta.zdr.label) ? meta.zdr.label : '';
    const source = cleanZdr === 'LOCAL ENDPOINT' ? 'Local endpoint' : connection;
    const primary = !task && !pickerCustomSelect && p.id === selected && state.router?.mode !== 'auto_route';
    const rawDetail = [
      airgapBlocked ? 'Airgap blocked' : '',
      !airgapBlocked ? ineligibleReason : '',
      source,
      primary ? (preferredProvider === p.id ? 'Your choice' : 'Default for new chats') : '',
      ...modelMediaLabels(p),
      p.customSlug ? 'Add custom OpenRouter model' : '',
      source !== 'Local endpoint' ? cleanZdr : '',
      source !== 'Local endpoint' ? meta?.priceLabel || formatOpenRouterPrice(p.pricing) || '' : '',
      meta?.contextLabel || formatOpenRouterContext(p.contextWindow) || '',
      isTaskActive && pendingNext && p.id === task.providerId ? 'Running now' : '',
      isTaskActive && pendingNext && p.id === pendingNext ? 'Queued next' : '',
      recentModels.includes(p.id) && p.id !== selected ? 'Recent' : ''
    ].filter(Boolean);
    const seenParts = new Set();
    const detail = rawDetail.filter(part => {
      const k = String(part).trim().toLowerCase();
      if (!k || seenParts.has(k)) return false;
      seenParts.add(k);
      return true;
    }).join(' · ');
    const tooltip = meta?.tier && meta.intelligence != null
      ? `${name} · ${detail} · Estimated rating ${meta.tier} (${meta.intelligence})`
      : `${name} · ${detail}`;
    const badge = p.id === selected ? '✓' : p.catalogAdd ? '+' : '';
    const badgeTitle = p.catalogAdd ? `Click to add and select from ${humanize(p.catalogProvider || 'catalog')}` : '';
    const brandIcon = modelBrandSvg(meta?.brand ? { ...p, meta } : p, 14);
    const brandName = window.G0DModelIcons ? window.G0DModelIcons.label(meta?.brand ? { ...p, meta } : p) : '';
    const isPinned = Boolean(window.G0DModelPriority?.isPinned?.(prioMode, p.id)) || meta?.preference === 'pin';
    const canDrag = !query && !p.catalogAdd && !lock && !routeBusy && !ineligibleReason;
    const pinLabel = `${isPinned ? 'Unpin' : 'Pin'} ${name} (${prioMode === 'godmode' ? 'GODMODƎ' : 'Regular'} order)`;
    const pinBtn = !p.catalogAdd
      ? `<button type="button" class="model-picker-pin${isPinned ? ' is-pinned' : ''}" data-picker-pin="${escapeHTML(p.id)}" aria-label="${escapeHTML(pinLabel)}" aria-pressed="${isPinned}" title="${isPinned ? 'Pinned to top · click to unpin' : 'Pin to top of this list'}">★</button>`
      : '';
    return `<div class="model-picker-row${isPinned ? ' is-pinned' : ''}${ineligibleReason ? ' is-ineligible' : ''}" draggable="${canDrag ? 'true' : 'false'}" data-picker-row-id="${escapeHTML(p.id)}">${canDrag ? '<span class="model-picker-drag" aria-hidden="true" title="Drag to reorder priority">⋮⋮</span>' : ''}<button type="button" id="model-picker-option-${i}" class="model-picker-option ${p.catalogAdd ? 'is-catalog-add' : ''}${ineligibleReason ? ' is-ineligible' : ''}" role="option" aria-selected="${p.id === selected}" aria-disabled="${ineligibleReason ? 'true' : 'false'}" data-pick-model="${escapeHTML(p.id)}" ${lock || routeBusy || ineligibleReason ? 'disabled' : ''}><span class="model-picker-brand" aria-hidden="true" ${brandName ? `title="${escapeHTML(brandName)}"` : ''}>${brandIcon}</span><span class="model-picker-name" title="${escapeHTML(tooltip)}"><strong>${escapeHTML(name)}</strong><small>${escapeHTML(detail)}</small></span><span class="model-picker-check ${p.catalogAdd ? 'is-add' : ''}" aria-hidden="true" ${badgeTitle ? `title="${escapeHTML(badgeTitle)}"` : ''}>${badge}</span></button>${pinBtn}</div>`;
  }).join('');
  const overflowNote = totalMatches > pickerModels.length
    ? `<p class="model-picker-empty model-picker-more">Showing ${pickerModels.length} of ${totalMatches} models. <button type="button" class="text-button" data-picker-more>Show ${Math.min(80, totalMatches - pickerModels.length)} more</button></p>`
    : '';
  const emptyPickerHtml = pickerLoading
    ? '<p class="model-picker-empty">Loading connected models…</p>'
    : query && pickerProviderFilter !== 'all'
      ? `<p class="model-picker-empty">No matches in this provider filter. <button type="button" class="text-button" data-picker-reset-filter>Search all providers</button></p>`
      : query
        ? '<p class="model-picker-empty">No matching models. Try another name.</p>'
        : '<p class="model-picker-empty">Add an API key, local model or connected app to get started.</p>';
  const disconnected = !pickerLoading && !pickerCustomSelect && !models.length && !query && !openrouterCatalog.connected && !veniceCatalog.connected;
  $('#model-picker').classList.toggle('needs-connection', disconnected);
  const manage = $('#model-picker-manage');
  manage.textContent = disconnected ? 'Connect a provider' : 'Manage models';
  if (disconnected && document.activeElement === $('#model-picker-search')) manage.focus();
  const resultsEl = $('#model-picker-results');
  const warning = veniceCatalog.connected && veniceCatalog.warning && ['all','venice'].includes(pickerProviderFilter);
  const retry = state.privacy?.settings?.localOnly ? '' : `<button type="button" class="text-button" data-venice-retry ${veniceRefreshing ? 'disabled' : ''}>${veniceRefreshing ? 'Refreshing…' : 'Retry'}</button>`;
  const notice = warning ? `<p class="model-picker-note" role="status">${escapeHTML(veniceCatalog.warning)} ${retry}</p>` : '';
  const nextPickerHtml = notice + (pickerModels.length ? rowsHtml + overflowNote : notice && !query ? '' : emptyPickerHtml);
  if (resultsEl && resultsEl.dataset.lastHtml !== nextPickerHtml) {
    const prevScroll = resultsEl.scrollTop;
    resultsEl.dataset.lastHtml = nextPickerHtml;
    resultsEl.innerHTML = nextPickerHtml;
    resultsEl.scrollTop = prevScroll;
  }
  highlightPickerModel(Math.max(0, pickerModels.findIndex(p => p.id === previous)));
  positionModelPicker();
  // Reveal the selection before a user's first scroll can move the list.
  if (initialRender && !needs.length) resultsEl?.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: 'nearest' });
}

let pickerCustomSelect = null;
async function openModelPicker(scope = selectedId, anchor = document.activeElement, custom = null) {
  if (typeof closeAllPopovers === 'function') closeAllPopovers();
  pickerScope = scope;
  pickerCustomSelect = custom && typeof custom.onSelect === 'function' ? custom : null;
  pickerReturnFocus = anchor;
  pickerModels = [];
  pickerIndex = 0;
  pickerProviderFilter = 'all';
  pickerVisibleLimit = 80;
  $('#model-picker-search').value = '';
  setText('#model-picker-error', '');
  pickerLoading = true;
  const pickerDlg = $('#model-picker');
  if (pickerDlg) pickerDlg.classList.toggle('is-custom-picker', Boolean(pickerCustomSelect));
  if (pickerDlg && !pickerDlg.open) pickerDlg.showModal();
  if (!pickerCustomSelect) $('#composer-model').setAttribute('aria-expanded', 'true');
  renderModelPicker();
  if (!pickerCustomSelect) {
    syncPickerThermo();
    syncPickerEffortAndAuto();
  }
  $('#model-picker-search').focus();
  const activeApis = new Set((state.connectedApiProviders || []).filter(c => c.enabled !== false).map(c => c.provider));
  await Promise.all([
    loadVeniceCatalog(),
    state.openrouterConnectionId && (openrouterCatalog.stale || openrouterCatalog.models.length <= 20) ? loadOpenRouterCatalog() : Promise.resolve(),
    ...DIRECT_CATALOG_KEYS.map(prov => activeApis.has(prov) && (!directCatalogs[prov].connected || directCatalogs[prov].stale) ? loadDirectProviderCatalog(prov) : Promise.resolve()),
    Array.isArray(state.modelGroups) && state.modelGroups.length ? Promise.resolve() : loadModelGroups()
  ]);
  pickerLoading = false;
  renderModelPicker();
}
$('#model-picker-results')?.addEventListener('click', event => {
  if (event.target.closest('[data-picker-more]')) {
    const previousCount = pickerModels.length;
    pickerVisibleLimit += 80;
    renderModelPicker();
    highlightPickerModel(previousCount);
    const next = $$('#model-picker-results [data-pick-model]')[previousCount];
    next?.scrollIntoView({ block: 'nearest' });
    next?.focus({ preventScroll: true });
    return;
  }
  if (event.target.closest('[data-picker-reset-filter]')) {
    pickerProviderFilter = 'all';
    pickerIndex = 0;
    renderModelPicker();
    $('#model-picker-search')?.focus();
  }
});
function syncPickerEffortAndAuto() {
  const autoBtn = $('#model-picker-auto-route');
  if (autoBtn) {
    const isAuto = state.router?.mode === 'auto_route';
    autoBtn.disabled = ultraRouterBusy || Boolean(RecoveryUI.preferences().answerRace);
    autoBtn.title = autoBtn.disabled ? 'Configure the active Race in Conclave first' : 'Use Smart Router for new chats';
    autoBtn.classList.toggle('is-active', isAuto);
    autoBtn.setAttribute('aria-checked', String(isAuto));
  }
  const effortBar = $('#model-picker-effort-bar');
  if (effortBar) {
    const task = selectedData?.task || null;
    const cur = activeEffort(task);
    $$('[data-picker-effort]', effortBar).forEach(btn => {
      const on = btn.dataset.pickerEffort === cur;
      btn.disabled = effortBusy || task?.status === 'cancelled';
      btn.classList.toggle('active', on);
      btn.setAttribute('aria-checked', String(on));
    });
  }
}
$('#model-picker-auto-route')?.addEventListener('click', async () => {
  if (pickerCustomSelect || ultraRouterBusy) return;
  const isAuto = state.router?.mode === 'auto_route';
  const conflicts = [];
  if (state.overseer?.settings?.enabled) conflicts.push('turn off Overseer');
  if (state.router?.mode === 'auto_arena') conflicts.push('replace automatic Race');
  if (!isAuto && conflicts.length && !await confirmModal({
    title: 'Enable automatic routing?',
    message: 'This will ' + conflicts.join(' and ') + ' for the whole app.',
    confirmLabel: 'Enable routing',
  })) return;
  $('#model-picker-auto-route').disabled = true;
  try {
    await updateUltraRouter({ mode: isAuto ? 'off' : 'auto_route' }, isAuto ? 'Auto routing off.' : 'Auto routing on for new chats.');
  } finally {
    syncPickerEffortAndAuto();
  }
});
$('#model-picker-effort-bar')?.addEventListener('click', async event => {
  const btn = event.target.closest('[data-picker-effort]');
  if (!btn || pickerCustomSelect || effortBusy) return;
  const change = setEffortLevel(selectedData?.task || null, btn.dataset.pickerEffort);
  syncPickerEffortAndAuto();
  await change;
  syncPickerEffortAndAuto();
});
$('#model-picker-filters')?.addEventListener('click', event => {
  const chip = event.target.closest('[data-picker-filter]');
  if (!chip) return;
  pickerProviderFilter = chip.dataset.pickerFilter || 'all';
  pickerIndex = 0;
  renderModelPicker();
  $('#model-picker-search')?.focus();
});

async function selectModel(id, {scope = pickerScope, backup} = {}) {
  if (!id || routeBusy) return false;
  const task = scope ? selectedData?.task : null;
  if (scope && task?.id !== scope) throw new Error('The selected chat changed. Open the model picker again.');
  const lock = modelSelectionLock(task);
  if (lock) throw new Error(lock);
  const pickedProvider = providerById(id) || veniceCatalog.models.find(m => m.id === id);
  const ineligible = pickedProvider ? modelEligibilityReason(pickedProvider, task) : '';
  if (ineligible) throw new Error(`${pickedProvider.label || id} is not eligible here (${ineligible}).`);
  const previous = task ? taskProviders(task) : newConversationProviders();
  // Selecting a model or pinning it in the picker does not grant fallback access.
  const fallbacks = backup !== undefined
    ? (backup ? [backup] : [])
    : id === previous[0] ? previous.slice(1) : [];
  const providerIds = [id, ...fallbacks.filter(other => other !== id)].slice(0, catalogId(id) ? 6 : 10);
  routeBusy = true;
  renderModelPicker();
  try {
    let queuedNext = false;
    let keptActive = false;
    if (task) {
      const wasQueuedState = ACTIVE.has(task.status) || (task.status === 'completed' && !(task.workspaceKind === 'conversation' && ['answered', 'imported'].includes(task.completionKind)));
      const response = await api(`/api/tasks/${encodeURIComponent(scope)}/providers`, {method:'PATCH', body:JSON.stringify({providerIds})});
      if (selectedId === scope && selectedData) { routeDirty = false; renderSelected({...selectedData,task:response.task},true); }
      queuedNext = Boolean(response.task?.pendingProviders?.length);
      keptActive = wasQueuedState && !queuedNext;
    } else {
      preferredProvider = id;
      preferredVeniceBackup = catalogId(id) ? {primary:id,id:providerIds[1] || null,chosen:true} : null;
      try {
        localStorage.setItem('g0dc0d3.preferredProvider', id);
        localStorage.setItem('g0dc0d3.veniceBackup', JSON.stringify(preferredVeniceBackup));
        if (id !== previous[0]) localStorage.removeItem('g0dc0d3.waterfallGroup');
      } catch {}
    }
    recentModels = [id,...recentModels.filter(other => other !== id)].slice(0,5);
    try { localStorage.setItem('g0dc0d3.recentModels',JSON.stringify(recentModels)); } catch {}
    renderComposer();
    const pickedLabel = providerById(id)?.label || id;
    if (queuedNext) toast(`Queued ${pickedLabel} for your next message.`);
    else if (keptActive) toast(`Kept ${pickedLabel} for your next message.`);
    if ($('#settings-dialog')?.open) {
      renderModelSettings();
      const fbCount = Math.max(0, providerIds.length - 1);
      const msg = queuedNext
        ? `Queued ${pickedLabel} for your next message.`
        : fbCount > 0 ? `Selected ${pickedLabel} (+${fbCount} fallback${fbCount === 1 ? '' : 's'}).` : `Selected ${pickedLabel}.`;
      setModelFeedback(msg);
    }
    return true;
  } finally {
    routeBusy = false;
    if ($('#settings-dialog')?.open) renderModelSettings();
    renderModelPicker();
  }
}

async function resolveCatalogSelection(entry) {
  if (!entry.catalogAdd) return entry.id;
  routeBusy = true;
  if ($('#model-picker').open) renderModelPicker();
  if ($('#settings-dialog')?.open) renderVeniceCatalog();
  try {
    const result = await api('/api/providers/models', {
      method: 'POST',
      body: JSON.stringify({ provider: entry.catalogProvider || 'openrouter', models: [entry.model] })
    });
    const targetId = result.added?.[0] || entry.id;
    if (Array.isArray(result.connectedApiProviders)) state.connectedApiProviders = result.connectedApiProviders;
    await refresh();
    if (entry.catalogProvider === 'openrouter') await loadOpenRouterCatalog();
    else if (entry.catalogProvider === 'venice') await loadVeniceCatalog();
    else if (Object.hasOwn(directCatalogs, entry.catalogProvider)) await loadDirectProviderCatalog(entry.catalogProvider);
    return targetId;
  } finally {
    routeBusy = false;
  }
}

$('#venice-refresh')?.addEventListener('click', () => loadVeniceCatalog(true));
$('#model-picker-refresh')?.addEventListener('click', async () => {
  const btn = $('#model-picker-refresh');
  if (btn) btn.disabled = true;
  try {
    await Promise.all([
      loadVeniceCatalog(true),
      typeof loadOpenRouterCatalog === 'function' ? loadOpenRouterCatalog(true) : Promise.resolve(),
      typeof loadDirectProviderCatalog === 'function'
        ? Promise.all(['openai', 'anthropic', 'xai', 'gemini', 'meta'].map(p => loadDirectProviderCatalog(p, true)))
        : Promise.resolve(),
    ]);
    if ($('#model-picker')?.open) renderModelPicker();
    const failed = [
      ['Venice', veniceCatalog], ['OpenRouter', openrouterCatalog],
      ...DIRECT_CATALOG_KEYS.map(key => [PICKER_BUCKET_LABELS[key] || key, directCatalogs[key]]),
    ].filter(([, list]) => list?.warning).map(([name]) => name);
    if (typeof toast === 'function') toast(failed.length ? `Could not refresh ${failed.join(', ')}. Showing the last list.` : 'Model catalogs refreshed.');
  } finally {
    if (btn) btn.disabled = false;
  }
});
$('#venice-list')?.addEventListener('click', async event => {
  const button = event.target.closest('[data-venice-use]');
  if (!button || button.disabled || routeBusy) return;
  const scope = settingsTaskId;
  const task = settingsTask();
  const entry = selectableModels(task).find(p => p.id === button.dataset.veniceUse);
  if (!entry || modelEligibilityReason(entry, task) || modelSelectionLock(task)) return;
  try {
    const id = await resolveCatalogSelection(entry);
    if (settingsTaskId === scope && $('#settings-dialog').open) await selectModel(id, { scope });
  } catch (error) { setModelFeedback(error.message, true); }
  finally { renderVeniceCatalog(); }
});

async function choosePickerModel(id) {
  setText('#model-picker-error','');
  try {
    const entry = pickerModels.find(p => p.id === id);
    if (routeBusy || (entry && (modelEligibilityReason(entry, pickerTask()) || modelSelectionLock(pickerTask())))) return;
    const targetId = entry?.catalogAdd && entry.model ? await resolveCatalogSelection(entry) : id;
    if (pickerTempSaveTimer) {
      clearTimeout(pickerTempSaveTimer);
      pickerTempSaveTimer = null;
      const tempOk = await commitPickerTemperature(pickerTempState.value);
      if (!tempOk) { positionModelPicker(); return; }
    }
    if (!$('#model-picker')?.open) return;
    if (pickerCustomSelect?.onSelect) {
      const cb = pickerCustomSelect.onSelect;
      pickerCustomSelect = null;
      $('#model-picker').close();
      await cb(targetId);
      return;
    }
    if (await selectModel(targetId)) {
      const fromSettings = $('#settings-dialog')?.open;
      if (!fromSettings) pickerReturnFocus = $('#composer-input');
      $('#model-picker').close();
    }
  } catch (error) { setText('#model-picker-error',error.message); positionModelPicker(); }
}

$('#model-picker-search').addEventListener('input', () => {pickerModels = []; pickerVisibleLimit = 80; renderModelPicker();});
$('#model-picker').addEventListener('keydown', event => {
  if (!['ArrowDown','ArrowUp','Enter'].includes(event.key) || !event.target.closest('#model-picker-search, #model-picker-results')) return;
  if (event.key === 'Enter') {
    // Buttons handle their own Enter key; the search field selects its active row.
    if (event.target.id !== 'model-picker-search') return;
    event.preventDefault();
    if (pickerModels[pickerIndex]) choosePickerModel(pickerModels[pickerIndex].id);
  } else if (event.altKey && (event.key === 'ArrowDown' || event.key === 'ArrowUp')) {
    event.preventDefault();
    const cur = pickerModels[pickerIndex];
    const targetIdx = pickerIndex + (event.key === 'ArrowDown' ? 1 : -1);
    const target = pickerModels[targetIdx];
    const task = pickerTask();
    const lock = modelSelectionLock(task);
    const query = ($('#model-picker-search')?.value || '').trim();
    if (cur && target && !cur.catalogAdd && !target.catalogAdd && !query && !lock && !routeBusy) {
      const mode = window.G0DModelPriority?.activeMode?.(task) || 'godmode';
      const ids = pickerModels.filter(m => !m.catalogAdd).map(m => m.id);
      window.G0DModelPriority?.move?.(mode, cur.id, target.id, ids);
      renderModelPicker();
      if (typeof renderModelGroups === 'function' && $('#settings-dialog')?.open) renderModelGroups();
    }
  } else {
    event.preventDefault();
    highlightPickerModel(pickerIndex + (event.key === 'ArrowDown' ? 1 : -1), true);
    $('#model-picker-search').focus();
  }
});
$('#model-picker-results').addEventListener('click', event => {
  if (event.target.closest('[data-venice-retry]')) return loadVeniceCatalog(true);
  const pinBtn = event.target.closest('[data-picker-pin]');
  if (pinBtn) {
    event.stopPropagation();
    const id = pinBtn.dataset.pickerPin;
    const mode = window.G0DModelPriority?.activeMode?.(pickerTask()) || 'godmode';
    const wasServerPinned = typeof modelMetaById === 'function' && modelMetaById(id)?.preference === 'pin';
    const wasLocalPinned = Boolean(window.G0DModelPriority?.isPinned?.(mode, id));
    let pinned;
    if (wasServerPinned && !wasLocalPinned) {
      if (typeof setModelPreference === 'function') setModelPreference(id, 'reset');
      pinned = false;
    } else {
      pinned = window.G0DModelPriority?.togglePin?.(mode, id);
      if (!pinned && wasServerPinned && typeof setModelPreference === 'function') setModelPreference(id, 'reset');
    }
    const label = providerById(id)?.label || id;
    toast(`${pinned ? 'Pinned' : 'Unpinned'} ${label} in ${mode === 'godmode' ? 'GODMODƎ' : 'Regular'} order.`);
    renderModelPicker();
    if (typeof renderModelGroups === 'function' && $('#settings-dialog')?.open) renderModelGroups();
    return;
  }
  const row = event.target.closest('[data-pick-model]');
  if (row) choosePickerModel(row.dataset.pickModel);
});
let pickerDragId = null;
$('#model-picker-results').addEventListener('dragstart', event => {
  const row = event.target.closest('.model-picker-row[draggable="true"]');
  if (!row) return;
  pickerDragId = row.dataset.pickerRowId || null;
  row.classList.add('is-dragging');
  if (event.dataTransfer && pickerDragId) {
    event.dataTransfer.effectAllowed = 'move';
    event.dataTransfer.setData('text/plain', pickerDragId);
  }
});
$('#model-picker-results').addEventListener('dragover', event => {
  if (!pickerDragId) return;
  const row = event.target.closest('.model-picker-row[draggable="true"]');
  if (!row || row.dataset.pickerRowId === pickerDragId) return;
  event.preventDefault();
  if (event.dataTransfer) event.dataTransfer.dropEffect = 'move';
  $$('#model-picker-results .model-picker-row.is-drag-over').forEach(el => { if (el !== row) el.classList.remove('is-drag-over'); });
  row.classList.add('is-drag-over');
});
$('#model-picker-results').addEventListener('dragleave', event => {
  const row = event.target.closest('.model-picker-row');
  if (row && !row.contains(event.relatedTarget)) row.classList.remove('is-drag-over');
});
$('#model-picker-results').addEventListener('dragend', () => {
  pickerDragId = null;
  $$('#model-picker-results .model-picker-row.is-dragging, #model-picker-results .model-picker-row.is-drag-over')
    .forEach(el => el.classList.remove('is-dragging', 'is-drag-over'));
});
$('#model-picker-results').addEventListener('drop', event => {
  if (!pickerDragId) return;
  const targetRow = event.target.closest('.model-picker-row[draggable="true"]');
  const fromId = pickerDragId;
  pickerDragId = null;
  $$('#model-picker-results .model-picker-row.is-dragging, #model-picker-results .model-picker-row.is-drag-over')
    .forEach(el => el.classList.remove('is-dragging', 'is-drag-over'));
  if (!targetRow) return;
  event.preventDefault();
  const toId = targetRow.dataset.pickerRowId;
  if (!toId || toId === fromId) return;
  const mode = window.G0DModelPriority?.activeMode?.(pickerTask()) || 'godmode';
  const visibleIds = pickerModels.filter(m => !m.catalogAdd).map(m => m.id);
  window.G0DModelPriority?.move?.(mode, fromId, toId, visibleIds);
  renderModelPicker();
  if (typeof renderModelGroups === 'function' && $('#settings-dialog')?.open) renderModelGroups();
});
$('#model-picker').addEventListener('close', event => {
  // Dialog close is queued. Respect any interaction after it was dismissed.
  if (event.currentTarget.open) return;
  pickerCustomSelect = null;
  $('#model-picker')?.classList.remove('is-custom-picker');
  $('#composer-model').setAttribute('aria-expanded','false');
  const active = document.activeElement;
  if (active === document.body || active === $('#composer-model') || event.currentTarget.contains(active)) {
    pickerReturnFocus?.focus({ preventScroll: true });
  }
});
$('#model-picker').addEventListener('click', event => {
  if (event.target !== event.currentTarget) return;
  const rect = event.currentTarget.getBoundingClientRect();
  if (event.clientX < rect.left || event.clientX > rect.right || event.clientY < rect.top || event.clientY > rect.bottom) event.currentTarget.close();
});
$('#model-picker-params')?.addEventListener('click', async () => {
  if (pickerTempSaveTimer) {
    clearTimeout(pickerTempSaveTimer);
    pickerTempSaveTimer = null;
    await commitPickerTemperature(pickerTempState.value);
  }
  pickerReturnFocus = null;
  $('#model-picker')?.close();
  $('#composer-parameters')?.click();
});
$('#model-picker-manage').addEventListener('click', () => {
  const connect = $('#model-picker').classList.contains('needs-connection');
  $('#model-picker').close();
  openSettings('models', connect ? { subtab: 'connections' } : {});
});
$('#settings-pick-model').addEventListener('click', event => openModelPicker(settingsTaskId,event.currentTarget));
window.addEventListener('resize',positionModelPicker);

/* ── Minimalist Monochrome Vertical Temperature Fader inside Model Picker ── */
const pickerTempLimitCache = new Map();
let pickerTempState = { min: 0, max: 2, defaultVal: 0.7, supported: true, value: null, dragging: false };
let pickerTempSaveTimer = null;
let pickerTempSyncSeq = 0;

function renderPickerThermoUI() {
  const aside = $('#model-picker-thermo');
  const valEl = $('#model-picker-temp-val');
  const track = $('#model-picker-temp-track');
  const autoBtn = $('#model-picker-temp-auto');
  if (!aside || !valEl || !track || !autoBtn) return;
  const { min, max, defaultVal, supported, value } = pickerTempState;
  const task = pickerTask();
  const taskCancelled = Boolean(task?.status === 'cancelled');
  const editable = Boolean(supported && !taskCancelled);
  const isAuto = value === null || value === undefined || !Number.isFinite(value);
  const shownVal = isAuto ? Math.min(max, Math.max(min, Number.isFinite(defaultVal) ? defaultVal : 0.7)) : Math.min(max, Math.max(min, value));
  const span = Math.max(0.001, max - min);
  const ratio = Math.max(0, Math.min(1, (shownVal - min) / span));
  const pct = (ratio * 100).toFixed(2);
  aside.classList.toggle('is-locked', !editable);
  aside.classList.toggle('is-auto-mode', isAuto);
  aside.style.setProperty('--thermo-pct', pct);
  valEl.textContent = !supported ? 'Lock' : (isAuto ? 'Auto' : shownVal.toFixed(3));
  valEl.classList.toggle('is-auto', isAuto || !editable);
  autoBtn.classList.toggle('is-auto', isAuto && editable);
  autoBtn.disabled = !editable || isAuto;
  track.tabIndex = editable ? 0 : -1;
  track.setAttribute('aria-valuemin', String(min));
  track.setAttribute('aria-valuemax', String(max));
  track.setAttribute('aria-valuenow', shownVal.toFixed(3));
  track.setAttribute('aria-valuetext', !supported ? 'Locked by model' : (isAuto ? `Auto (${shownVal.toFixed(3)})` : shownVal.toFixed(3)));
  const paramsBtn = $('#model-picker-params');
  const paramsLbl = $('#model-picker-params-label');
  if (paramsBtn && paramsLbl) {
    const curGen = task ? (task.generation || {}) : (typeof generationDefaults === 'function' ? generationDefaults() : {});
    const overrideCount = Object.keys(curGen || {}).length;
    paramsLbl.textContent = overrideCount > 0 ? `Params · ${overrideCount}` : 'Params';
    paramsBtn.classList.toggle('has-overrides', overrideCount > 0);
    paramsBtn.disabled = taskCancelled;
  }
}

async function syncPickerThermo() {
  const seq = ++pickerTempSyncSeq;
  const task = pickerTask();
  const activeProvId = task ? (task.pendingProviders?.[0] || task.providerId || '') : (newConversationProviders()[0] || '');
  const curGen = task ? (task.generation || {}) : (typeof generationDefaults === 'function' ? generationDefaults() : {});
  const rawTemp = curGen?.temperature;
  pickerTempState.value = (rawTemp !== undefined && rawTemp !== null && rawTemp !== '' && Number.isFinite(Number(rawTemp))) ? Number(rawTemp) : null;
  if (activeProvId && pickerTempLimitCache.has(activeProvId)) {
    const cached = pickerTempLimitCache.get(activeProvId);
    pickerTempState = { ...pickerTempState, ...cached };
    renderPickerThermoUI();
    return;
  }
  pickerTempState = { ...pickerTempState, min: 0, max: 2, defaultVal: 0.7, supported: true };
  renderPickerThermoUI();
  if (!activeProvId) return;
  try {
    const res = await api('/api/providers/parameters?ids=' + encodeURIComponent(activeProvId));
    const tSpec = res?.fields?.temperature;
    const limits = {
      min: Number.isFinite(tSpec?.min) ? tSpec.min : 0,
      max: Number.isFinite(tSpec?.max) ? tSpec.max : 2,
      defaultVal: Number.isFinite(tSpec?.default) ? tSpec.default : 0.7,
      supported: tSpec?.supported !== false,
    };
    pickerTempLimitCache.set(activeProvId, limits);
    const curTask = pickerTask();
    const curProvId = curTask ? (curTask.pendingProviders?.[0] || curTask.providerId || '') : (newConversationProviders()[0] || '');
    if (seq === pickerTempSyncSeq && curProvId === activeProvId && $('#model-picker')?.open) {
      pickerTempState = { ...pickerTempState, ...limits };
      renderPickerThermoUI();
    }
  } catch {}
}

async function commitPickerTemperature(nextTemp) {
  const task = pickerTask();
  const baseGen = task ? { ...(task.generation || {}) } : { ...(typeof generationDefaults === 'function' ? generationDefaults() : {}) };
  if (nextTemp === null) delete baseGen.temperature;
  else baseGen.temperature = Math.round(nextTemp * 1000) / 1000;
  try {
    if (task) {
      const updated = await api(`/api/tasks/${encodeURIComponent(task.id)}/generation`, { method: 'PATCH', body: JSON.stringify(baseGen) });
      if (selectedData && selectedData.task?.id === task.id && updated?.task) {
        selectedData = { ...selectedData, task: updated.task };
      }
    } else {
      localStorage.setItem('g0dc0d3.generation.v1', JSON.stringify(baseGen));
    }
    if (typeof renderComposer === 'function') renderComposer();
    setText('#model-picker-error', '');
    renderPickerThermoUI();
    return true;
  } catch (err) {
    const persistedGen = task ? (task.generation || {}) : (typeof generationDefaults === 'function' ? generationDefaults() : {});
    const rawTemp = persistedGen?.temperature;
    pickerTempState.value = (rawTemp !== undefined && rawTemp !== null && rawTemp !== '' && Number.isFinite(Number(rawTemp))) ? Number(rawTemp) : null;
    renderPickerThermoUI();
    setText('#model-picker-error', err?.message || 'Could not update temperature.');
    return false;
  }
}

function schedulePickerTempCommit(val) {
  if (pickerTempSaveTimer) clearTimeout(pickerTempSaveTimer);
  pickerTempSaveTimer = setTimeout(() => { pickerTempSaveTimer = null; void commitPickerTemperature(val); }, 120);
}

(function bindPickerThermo() {
  const track = $('#model-picker-temp-track');
  const autoBtn = $('#model-picker-temp-auto');
  if (!track) return;
  const isEditable = () => Boolean(pickerTempState.supported && pickerTask()?.status !== 'cancelled');
  const setFromClientY = (clientY, fine = false) => {
    if (!isEditable()) return;
    const rect = track.getBoundingClientRect();
    if (!rect.height) return;
    const ratio = Math.max(0, Math.min(1, (rect.bottom - clientY) / rect.height));
    const raw = pickerTempState.min + ratio * (pickerTempState.max - pickerTempState.min);
    const step = fine ? 0.001 : 0.01;
    const snapped = Math.round(raw / step) * step;
    pickerTempState.value = Math.max(pickerTempState.min, Math.min(pickerTempState.max, Math.round(snapped * 1000) / 1000));
    renderPickerThermoUI();
  };
  track.addEventListener('pointerdown', (e) => {
    if (!isEditable()) return;
    e.preventDefault();
    pickerTempState.dragging = true;
    track.setPointerCapture?.(e.pointerId);
    setFromClientY(e.clientY, e.shiftKey);
  });
  track.addEventListener('pointermove', (e) => {
    if (!pickerTempState.dragging) return;
    setFromClientY(e.clientY, e.shiftKey);
  });
  const finishDrag = (e) => {
    if (!pickerTempState.dragging) return;
    pickerTempState.dragging = false;
    track.releasePointerCapture?.(e.pointerId);
    if (pickerTempSaveTimer) { clearTimeout(pickerTempSaveTimer); pickerTempSaveTimer = null; }
    void commitPickerTemperature(pickerTempState.value);
  };
  track.addEventListener('pointerup', finishDrag);
  track.addEventListener('pointercancel', finishDrag);
  track.addEventListener('dblclick', () => {
    if (!isEditable()) return;
    if (pickerTempSaveTimer) { clearTimeout(pickerTempSaveTimer); pickerTempSaveTimer = null; }
    pickerTempState.value = null;
    renderPickerThermoUI();
    void commitPickerTemperature(null);
  });
  track.addEventListener('wheel', (e) => {
    if (!isEditable()) return;
    e.preventDefault();
    const step = e.shiftKey ? 0.001 : 0.01;
    const cur = pickerTempState.value ?? pickerTempState.defaultVal ?? 0.7;
    const next = cur + (e.deltaY < 0 ? step : -step);
    pickerTempState.value = Math.max(pickerTempState.min, Math.min(pickerTempState.max, Math.round(next * 1000) / 1000));
    renderPickerThermoUI();
    schedulePickerTempCommit(pickerTempState.value);
  }, { passive: false });
  track.addEventListener('keydown', (e) => {
    if (!isEditable()) return;
    const step = e.shiftKey ? 0.001 : 0.01;
    const cur = pickerTempState.value ?? pickerTempState.defaultVal ?? 0.7;
    let next = null;
    if (e.key === 'ArrowUp' || e.key === 'ArrowRight') next = cur + step;
    else if (e.key === 'ArrowDown' || e.key === 'ArrowLeft') next = cur - step;
    else if (e.key === 'Home') next = pickerTempState.min;
    else if (e.key === 'End') next = pickerTempState.max;
    else if (e.key === 'Backspace' || e.key === 'Delete') {
      e.preventDefault();
      if (pickerTempSaveTimer) { clearTimeout(pickerTempSaveTimer); pickerTempSaveTimer = null; }
      pickerTempState.value = null;
      renderPickerThermoUI();
      void commitPickerTemperature(null);
      return;
    } else return;
    e.preventDefault();
    pickerTempState.value = Math.max(pickerTempState.min, Math.min(pickerTempState.max, Math.round(next * 1000) / 1000));
    renderPickerThermoUI();
    schedulePickerTempCommit(pickerTempState.value);
  });
  autoBtn?.addEventListener('click', () => {
    if (!pickerTempState.supported || pickerTask()?.status === 'cancelled') return;
    if (pickerTempSaveTimer) { clearTimeout(pickerTempSaveTimer); pickerTempSaveTimer = null; }
    pickerTempState.value = null;
    renderPickerThermoUI();
    void commitPickerTemperature(null);
  });
  $('#model-picker')?.addEventListener('close', () => {
    if (pickerTempSaveTimer) {
      clearTimeout(pickerTempSaveTimer);
      pickerTempSaveTimer = null;
      void commitPickerTemperature(pickerTempState.value);
    }
  });
})();

window.addEventListener('godmode:theme-change', (event) => {
  if (window.G0DVisualizer?.isOpen?.()) window.G0DVisualizer.scheduleTelemetryPush?.();
  if (typeof window.renderMermaidToSvg !== 'function') return;
  const baseTheme = event?.detail?.base || document.documentElement?.dataset?.theme || 'dark';
  document.querySelectorAll('.mermaid-inline-block').forEach(blockEl => {
    const codeEl = blockEl.querySelector('pre code');
    const canvasEl = blockEl.querySelector('.mermaid-inline-canvas');
    if (!codeEl || !canvasEl) return;
    const svg = window.renderMermaidToSvg(codeEl.textContent, { theme: baseTheme });
    if (svg) canvasEl.innerHTML = svg;
  });
});

window.G0DApp = Object.freeze({
  getState: () => state,
  getSelectedId: () => selectedId,
  getSelectedData: () => selectedData,
  getPendingProject: () => pendingProject,
  getNewChatDefaults: newConversationDefaults,
  getNewChatProviders: newConversationProviders,
  // Opening a workspace without a selected chat is an explicit navigation
  // choice. A newly created background task must not select itself on refresh.
  preserveChatSelection: () => { if (!selectedId) welcomeRequested = true; },
  updateSelectedTask: (task) => {
    if (selectedData && task && selectedData.task?.id === task.id) {
      selectedData = { ...selectedData, task };
    }
  },
  renderTasks,
  syncEnginePresence,
  triggerGodmodeSurge,
  escapeHTML,
  toast,
  refresh,
  api,
});


if (document.readyState !== 'complete') {
  document.addEventListener('DOMContentLoaded', () => initializeSession(), { once: true });
} else {
  initializeSession();
}
