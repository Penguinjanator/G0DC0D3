'use strict';
window.SetupUI = (() => {
  let shown = false, loading = false, submitting = false, data = null, opener = null;
  let fromComposer = false;
  const chosen = new Set();
  const OPEN_MODES = ['auto', 'permissive'];
  // The same four modes as Settings and Shift+Tab, in plain words.
  const MODES = [
    { id: 'review', icon: '◎', label: 'Review', badge: 'Strict', risk: 'risk-strict', text: 'Asks before every edit and command.',
      runs: () => 'Reading the files you attach.', asks: 'Every edit and every command.' },
    { id: 'balanced', icon: '⛨', label: 'Balanced', badge: 'Recommended', risk: 'risk-balanced', text: 'Edits and tests a copy of your project. Asks before the rest.',
      runs: () => 'Edits, plus standard tests and builds in an offline copy of your project.', asks: 'Other commands, deletes, commits, new folders and connected services.' },
    { id: 'auto', icon: '✦', label: 'Overseer', badge: 'AI Screened', risk: 'risk-elevated', text: 'A second model reviews risky steps and asks you when unsure.',
      runs: full => 'Edits' + (full ? ', and anything the reviewer finds clearly safe: commands, installs and folders outside your project.' : ', and commands the reviewer finds clearly safe.'),
      asks: 'Whatever the reviewer is unsure about, app settings folders and saved API keys.' },
    { id: 'permissive', icon: '▲', label: 'YOLO', badge: 'High risk', risk: 'risk-high', text: 'Runs most actions without asking, including edits and deletes.',
      runs: full => full ? 'Edits, deletes, commands, installs, websites, connected services and eligible folders outside your project.' : 'Edits, deletes, offline commands, websites and connected services.',
      asks: 'App settings folders and saved API keys.' },
  ];
  function connectionPaths(prefix) {
    return `
      <button type="button" id="${prefix}-local"><strong>Local model</strong><small>Server URL or Hugging Face</small></button>
      <button type="button" id="${prefix}-api"><strong>Cloud provider</strong><small>Connect with an API key</small></button>
      <button type="button" id="${prefix}-apps"><strong>Installed app</strong><small>Use an existing CLI login</small></button>`;
  }
  $('#welcome-paths').innerHTML = connectionPaths('welcome');
  function syncWelcome() {
    const local = state.privacy?.settings?.localOnly === true;
    $('#welcome-api').disabled = $('#welcome-apps').disabled = local;
    setText('#welcome-connect-note', local
      ? 'Local Only is on. Connect a local server to send messages.'
      : 'You can draft a message now. Connecting won’t send it.');
  }
  syncWelcome();
  document.body.insertAdjacentHTML('beforeend', `<dialog id="setup-dialog" class="modal setup-modal" aria-labelledby="setup-title" aria-describedby="setup-intro">
    <header class="modal-header"><div class="setup-heading"><span class="brand-mark" aria-hidden="true"></span><div><span class="eyebrow">WELCOME TO GODMODƎ</span><h2 id="setup-title">Choose your defaults</h2></div></div><button type="button" class="icon-button" id="setup-close" aria-label="Close setup">×</button></header>
    <div class="setup-body" id="setup-access">
      <p id="setup-intro">How much may models do on their own? You can switch any time with Shift+Tab.</p>
      <div class="setup-modes" role="radiogroup" aria-label="Permission mode">${MODES.map(m => `<button type="button" class="setup-mode" role="radio" aria-checked="false" tabindex="-1" data-setup-mode="${m.id}">
        <span class="perm-preset-head"><strong><span aria-hidden="true">${m.icon}</span> ${m.label}</strong><span class="perm-risk-badge ${m.risk}">${m.badge}</span></span><span>${m.text}</span></button>`).join('')}</div>
      <div class="setup-meaning" id="setup-meaning" aria-live="polite"></div>
      <label class="setup-accept" id="setup-accept-row" hidden><input type="checkbox" id="setup-accept"> <span>I understand. Files on this computer could be changed, lost or sent out.</span></label>
      <details class="run-disclosure" id="setup-tune">
      <summary>Fine-tune: Shell, web, memory</summary>
      <div class="setup-choice">
        <label for="setup-approval">Permission mode</label>
        <select id="setup-approval">
          <option value="review">Review</option>
          <option value="balanced">Balanced · Recommended</option>
          <option value="auto">Overseer · AI Screened</option>
          <option value="permissive">YOLO · Auto-run all</option>
          <optgroup label="More modes">
          <option value="autonomous">Autonomous</option>
          <option value="safe">Ask Shell &amp; Deletes</option>
          <option value="default">Ask before editing</option>
          <option value="acceptEdits">Auto-Edit</option>
          <option value="dontAsk">Headless CI</option>
          </optgroup>
          <option value="custom">Keep custom rules</option>
        </select>
        <small id="setup-approval-note"></small>
      </div>
      <div class="setup-choice">
        <label for="setup-shell">Shell in new chats</label>
        <input id="setup-shell" aria-describedby="setup-shell-note" type="checkbox" class="toggle" role="switch">
        <small id="setup-shell-note"></small>
      </div>
      <div class="setup-choice">
        <label for="setup-full">Full access</label>
        <input id="setup-full" aria-describedby="setup-full-note" type="checkbox" class="toggle" role="switch">
        <small id="setup-full-note"></small>
      </div>
      <div class="setup-choice">
        <label for="setup-web">Web &amp; browser tools</label>
        <select id="setup-web"><option value="preset">Follow approvals</option><option value="ask">Ask first</option><option value="deny">Block</option></select>
        <small id="setup-web-note"></small>
      </div>
      <div class="setup-choice">
        <label for="setup-memory">Memory &amp; learning</label>
        <input type="checkbox" role="switch" class="toggle" id="setup-memory">
        <small>Save preferences and facts on this device. Models can receive relevant context. Pausing keeps saved data and chat history.</small>
      </div>
      <div class="setup-choice">
        <label for="setup-recall">Recall other chats</label>
        <input type="checkbox" role="switch" class="toggle" id="setup-recall" aria-describedby="setup-recall-note">
        <span id="setup-recall-paused" role="status" hidden>Paused</span>
        <small id="setup-recall-note"></small>
      </div>
      </details>
      <button type="button" class="button button-quiet" id="setup-migrate">Import workspace →</button>
      <details class="run-disclosure" id="setup-more">
        <summary>Providers, files &amp; other permissions</summary>
        <p id="setup-scope-note"></p>
        <div class="setup-choice">
          <label for="setup-local-only">Local endpoints only</label>
          <input type="checkbox" role="switch" class="toggle" id="setup-local-only">
          <small>Block cloud models, connected app sessions and external web access. A local server can forward data. Changing privacy may interrupt active runs.</small>
        </div>
        <div class="setup-choice">
          <label for="setup-routing">Request zero retention</label>
          <input type="checkbox" role="switch" class="toggle" id="setup-routing">
          <small>Ask supported providers to avoid retaining requests. This alone cannot guarantee deletion. Required by strict routing below.</small>
        </div>
        <div class="setup-choice">
          <label for="setup-zdr">Require zero-retention routing</label>
          <input type="checkbox" role="switch" class="toggle" id="setup-zdr">
          <small>Restrict providers to eligible routes. This does not erase local history or control how a local server handles requests.</small>
        </div>
        <div class="setup-choice">
          <label for="setup-redact">Redact outbound secrets</label>
          <input type="checkbox" role="switch" class="toggle" id="setup-redact">
          <small>Filter recognized secrets from model requests. Check sensitive files yourself. Detection can miss secrets.</small>
        </div>
        <p><strong>Files</strong> · A chat starts in its own workspace. You choose any extra folder or repository. An editable live folder changes directly. Review copies before applying them.</p>
        <p><strong>Command network</strong> · Off by default. Full access turns it on for Overseer and YOLO. In other modes, open Privacy and turn on Shell command network for that chat. Web search and AI connections have separate controls.</p>
        <p id="setup-integration-note"></p>
        <p><strong>Overseer</strong> · Screened actions can send your goal and proposed tool arguments to a reviewer model. It can approve or decline them and may use paid quota. Identical approvals can be reused for up to 10 minutes in this chat. Local preview interactions can run without a review. If the reviewer fails, a configured backup or another eligible recommended model may receive the request. If none is available, you will be asked. Choose the reviewer in Autonomy &amp; Tuning.</p>
        <p><strong>Delegation &amp; loops</strong> · Recovery can send context to fallback models. Conclave shares work with selected agents. Connected CLIs use their own accounts and run outside Godmode’s sandbox. Loops can continue unattended within your limits.</p>
        <p><strong>Device &amp; storage</strong> · Microphone and folder access may also require OS permission. Local chats and memory are stored on disk. Manage, export or erase them in Settings. Keys use OS storage when available or last for the session.</p>
      </details>
      <details class="run-disclosure" id="setup-rules">
        <summary>Exact tool approval rules</summary>
        <p>Read from top to bottom. The last match wins. “Auto” sends the decision to Overseer. Unmatched known tools are allowed. Sandbox, privacy and hard command blocks still apply.</p>
        <pre id="setup-rule-list"></pre>
      </details>
      <section id="setup-alerts" class="setup-note" hidden>
        <strong>Tell me when a job finishes or needs me</strong>
        <p>Desktop alerts keep chat and file details private. Change this anytime in Settings.</p>
        <div class="setup-actions">
          <button type="button" class="button button-secondary" id="setup-alerts-on">Turn on</button>
          <button type="button" class="button button-quiet" id="setup-alerts-skip">Not now</button>
        </div>
        <span role="status" id="setup-alerts-result"></span>
      </section>
      <p class="setup-note">Approvals apply to chats using global rules. Chat overrides stay separate. Privacy changes apply across the app. Skipping this step leaves saved choices alone.</p>
    </div>
    <div class="setup-body" id="setup-connect" hidden><p id="setup-connection-note">Choose how to connect. You can add more models later.</p>
      <div class="setup-paths">${connectionPaths('setup')}</div>
      <section id="setup-installed" aria-labelledby="setup-connections-title"><div class="setup-section-heading"><h3 id="setup-connections-title">Installed apps</h3><button type="button" class="button button-quiet" id="setup-refresh">Check again</button></div><div id="setup-connections" aria-live="polite"><p class="field-help">Checking local CLI status…</p></div></section>
      <section id="setup-disclosure" aria-label="Inference permission"></section>
      <section class="setup-permissions" aria-labelledby="setup-permissions-title"><h3 id="setup-permissions-title">Workspace permissions stay separate</h3><p>Attaching a project, allowing commands, and allowing network access are separate controls. <span id="setup-saved-shell"></span> Command network access starts off. Adding a model changes none of those grants.</p></section>
      <p class="setup-note">Chats and settings are saved on this device. Model requests go to the provider you choose. Use of third-party APIs and CLI subscriptions is governed by each provider’s Terms of Service. Recovery can retry requests. In a race, Smart Router sends context to the selected writers and judge. Models can make mistakes—review code and commands before running them.</p>
    </div>
    <footer class="setup-footer"><p id="setup-data-summary" class="field-help" hidden></p><p id="setup-feedback" class="form-feedback" role="status"></p><div class="setup-actions"><button type="button" class="button button-quiet" id="setup-back" hidden>← Defaults</button><span class="setup-actions-spacer"></span><button type="button" class="button button-quiet" id="setup-once" hidden>Close for this session</button><button type="button" class="button button-secondary" id="setup-skip">Not now</button><button type="button" class="button button-primary" id="setup-continue" disabled>Continue</button></div></footer>
  </dialog>`);
  const dialog = $('#setup-dialog');
  // Store only changes through the same permission and privacy APIs as Settings.
  // The web override is a normal, inspectable rule pair. It never grants access.
  const access = $('#setup-access');
  const fields = { localOnly: 'local-only', zdrRouting: 'routing', strictZdr: 'zdr', redactOutboundSecrets: 'redact',
    ephemeralSession: 'memory', recallOtherChats: 'recall' };
  const webRules = action => ['web.*', 'browser.*'].map(tool => ({
    tool, action, reason: 'Setup · Web & browser tools',
  }));
  const field = key => $('#setup-' + key);
  let original, stage = 'access';
  function selectedRules() {
    const mode = field('approval').value;
    const web = field('web').value;
    if (mode === 'custom') return original.rules;
    return [...state.permissions.presets[mode], ...(web === 'preset' ? [] : webRules(web))];
  }
  // Summarize broad preset rules only. The exact list keeps per-command and local preview exceptions.
  function describeRules(rules, tools) {
    const actions = { allow: 'Automatic', auto: 'Overseer reviews', ask: 'Ask first', deny: 'Blocked' };
    const groups = {};
    for (const [tool, label] of Object.entries(tools)) {
      const family = tool.split('.')[0] + '.*';
      const rule = rules.findLast(r => !r.pattern && !r.argsHash && (r.tool === tool || r.tool === family));
      (groups[rule?.action || 'allow'] ??= []).push(label);
    }
    return Object.entries(groups).map(([action, labels]) => actions[action] + ' · ' + labels.join(', ') + '.').join(' ');
  }
  function describeMode() {
    const mode = field('approval').value, full = field('full').checked;
    for (const button of $$('[data-setup-mode]')) {
      const on = button.dataset.setupMode === mode;
      button.setAttribute('aria-checked', String(on));
      button.tabIndex = on || (button.dataset.setupMode === 'balanced' && !MODES.some(m => m.id === mode)) ? 0 : -1;
      button.disabled = submitting;
    }
    const modeInfo = MODES.find(m => m.id === mode);
    const offline = field('local-only').checked || original.privacy.privateOnly;
    const reviewer = mode === 'auto' && !state.overseer?.ready ? ' No reviewer is connected yet, so it asks you until you add one.' : '';
    const lines = !modeInfo ? [['Your rules', 'You are using a custom or advanced mode. See Fine-tune below.']] : [
      ['Runs without asking', !state.executionAvailable && mode !== 'review' ? 'Edits. Commands are unavailable on this device.' : modeInfo.runs(full) + (full && offline ? ' Your privacy settings keep commands offline.' : '')],
      [mode === 'permissive' ? 'Still asks' : mode === 'auto' ? 'Checked or asked first' : 'Asks first', modeInfo.asks + reviewer],
      ['Always blocked', 'Key folders such as .ssh, system folders, admin commands, wiping your disk or home folder, and force pushes.'],
      ...(full ? [['The risk', 'A model can be tricked by instructions hidden in a file or website. Uncensored and small models are more likely to follow them. ' +
        (mode === 'auto' ? 'Overseer can catch some of these, not all.' : 'Nothing checks them in this mode. Keep passwords and private files out of projects you use it on.')]] : []),
    ];
    $('#setup-meaning').replaceChildren(...lines.map(([name, text]) => {
      const row = document.createElement('p'), title = document.createElement('strong'), body = document.createElement('span');
      row.className = name === 'The risk' ? 'setup-risk' : '';
      title.textContent = name; body.textContent = text;
      row.append(title, body);
      return row;
    }));
    $('#setup-accept-row').hidden = mode !== 'permissive';
  }
  function chooseMode(mode) {
    field('approval').value = mode;
    const open = OPEN_MODES.includes(mode) && state.executionAvailable;
    if (open) field('shell').checked = true;
    field('full').checked = Boolean(open);
    controls();
  }
  function describeAccess() {
    if (!original) return;
    const canOpen = OPEN_MODES.includes(field('approval').value) && state.executionAvailable && field('shell').checked;
    if (!canOpen) field('full').checked = false;
    field('full').disabled = submitting || !canOpen;
    setText('#setup-full-note', canOpen ? 'Commands can use the internet, open folders outside your project and read Git history.' : 'Needs Overseer or YOLO, with Shell on.');
    describeMode();
    const strict = field('zdr').checked;
    field('routing').disabled = submitting || strict;
    if (strict) field('routing').checked = true;
    const rules = selectedRules();
    if (field('rules').open) {
      setText('#setup-rule-list', rules.map(rule =>
        [rule.action, rule.tool, rule.pattern, rule.argsHash && 'exact arguments ' + rule.argsHash, rule.reason]
          .filter(Boolean).join(' · ')).join('\n') || 'No additional approval rules.');
    }
    const mode = field('approval').value;
    const auto = mode === 'auto' || mode === 'autonomous';
    const routine = mode === 'balanced' || mode === 'autonomous';
    const custom = mode === 'custom';
    const approval = custom ? 'Review your exact rules in Privacy & access. Choosing a preset replaces custom rules.'
      : describeRules(rules, {
        'repo.write': 'edits', 'git.commit': 'local commits', 'repo.delete': 'file deletions',
        'process.run': routine || ['safe', 'auto', 'acceptEdits'].includes(mode) ? 'most commands' : 'shell commands',
        'mcp.call': 'MCP calls', 'autopilot.configure': 'agent-started Autopilot',
      });
    setText('#setup-approval-note', approval + (routine ? ' With Shell on, standard tests and builds can run project code automatically in offline copies. Overseer may screen installs with scripts disabled.' : '') + (auto || routine ? ' ' +
      (state.overseer?.ready ? supervisionLabel() : 'If no reviewer is available, you decide on screened actions.') : ''));
    setText('#setup-shell-note', !state.executionAvailable ? 'Sandbox unavailable on this device.' :
      mode === 'dontAsk' ? 'Headless CI blocks commands even when the shell switch is on.' :
      'Let Godmode run commands to test code, build apps or change files.' + (field('full').checked ? '' : ' Commands start offline.'));
    const local = field('local-only').checked;
    const web = field('web');
    web.disabled = submitting || mode === 'custom';
    const webNote = custom ? 'Controlled by your custom rules.' : describeRules(rules, {
      'web.search': 'searches', 'web.fetch': 'page fetches', 'browser.open': 'browser navigation',
      'browser.act': 'clicks and forms', 'browser.eval': 'browser scripts',
    }) + ((auto || routine || mode === 'review') && web.value === 'preset' ? ' Local preview interactions run automatically.' : '');
    const webScope = local ? 'Local Only blocks external web access. ' : web.value === 'deny' ? '' : 'Sites can receive data. ';
    setText('#setup-web-note', webScope + webNote);
    setText('#setup-data-summary', !field('memory').checked ? 'Memory and cross-chat recall off' :
      field('recall').checked ? 'Memory on · Other chats may be included in model requests' : 'Memory on · Cross-chat recall off');
    field('recall').disabled = submitting || !field('memory').checked;
    field('recall').hidden = !field('memory').checked;
    $('#setup-recall-paused').hidden = field('memory').checked;
    setText('#setup-recall-note', field('memory').checked
      ? 'Include relevant excerpts from other chats in model requests.'
      : 'Your preference is saved. Turning memory back on restores it.');
    setText('#setup-integration-note', 'MCP tools · ' + (mode === 'dontAsk' ? 'Blocked.' : mode === 'permissive'
      ? 'Enabled integrations can act without asking.' : auto ? 'Screened by Overseer.' : mode === 'custom'
      ? 'Controlled by custom rules.' : 'Ask before calling a connected service.') + ' External tools may send data or change accounts.');
  }

  function startAccess() {
    const rules = state.permissions?.rules;
    const privacy = state.privacy?.settings;
    if (!Array.isArray(rules) || !privacy) return false;
    const { preset, web } = setupPermissionSelection(rules);
    original = { preset, web, rules, privacy, shell: RecoveryUI.preferences().executionEnabled, full: RecoveryUI.preferences().fullAccess === true };
    field('approval').querySelector('[value=custom]').disabled = preset !== 'custom';
    field('approval').value = state.setup?.suggestBalanced && preset === 'safe' && web === 'preset' ? 'balanced' : preset;
    field('web').value = web;
    field('shell').checked = Boolean(state.executionAvailable && (original.shell ?? state.setup?.status === 'pending'));
    field('full').checked = original.full && OPEN_MODES.includes(field('approval').value);
    field('accept').checked = original.preset === 'permissive' && original.full;
    field('tune').open = !MODES.some(m => m.id === field('approval').value);
    for (const [key, id] of Object.entries(fields))
      field(id).checked = key === 'ephemeralSession' ? !privacy[key] : Boolean(privacy[key]);
    const allow = privacy.scopeAllow?.length || 0, deny = privacy.scopeDeny?.length || 0;
    setText('#setup-scope-note', 'Web targets · ' + (allow || deny ? allow + ' allow and ' + deny + ' deny patterns.' :
      'No extra site restrictions.') + ' Edit sites in Privacy & access.');
    field('more').open = Boolean(privacy.localOnly || privacy.strictZdr || !privacy.zdrRouting || !privacy.redactOutboundSecrets || allow || deny);
    field('rules').open = false;
    describeAccess();
    return true;
  }
  function showStage(next) {
    stage = next;
    const first = next === 'access';
    dialog.setAttribute('aria-describedby', first ? 'setup-intro' : 'setup-connection-note');
    access.hidden = !first;
    field('data-summary').hidden = !first || !original;
    $('#setup-connect').hidden = first;
    $('#setup-back').hidden = first;
    setText('#setup-title', first ? 'Choose your defaults' : 'Connect a model');
    field('once').hidden = true;
    setText('#setup-skip', fromComposer ? 'Back to chat' : liveProviders().length ? 'Not now' : 'Explore without a model');
    if (!first) {
      const shell = !state.executionAvailable ? 'unavailable' : RecoveryUI.preferences().executionEnabled ? 'on' : 'off';
      setText('#setup-saved-shell', 'Shell is ' + shell + ' for new chats.' +
        (shell === 'on' && field('approval').value === 'dontAsk' ? ' Headless CI blocks commands.' : ''));
      const local = state.privacy?.settings?.localOnly === true;
      setText('#setup-connection-note', local
        ? 'Local Only is on. Connect a local server. To use a cloud model or installed CLI, go back to Defaults and turn off Local endpoints only.'
        : 'Choose how to connect. You can add more models later.');
      field('installed').hidden = field('disclosure').hidden = local;
      if (local) {
        chosen.clear();
        $$('[data-setup-cli]').forEach(input => { input.checked = false; });
      }
    }
    setText('#setup-feedback', first || field('installed').hidden ? '' : 'Only selected connections will be added.');
    controls();
    const body = first ? access : $('#setup-connect');
    body.scrollTop = 0;
    (first ? $('[data-setup-mode][tabindex="0"]') : field('local'))?.focus({ preventScroll: true });
  }
  async function saveAccess() {
    if (submitting || !original) return;
    const preset = field('approval').value;
    const web = field('web').value;
    const rules = selectedRules();
    const patch = {};
    for (const [key, id] of Object.entries(fields)) {
      const value = key === 'ephemeralSession' ? !field(id).checked : field(id).checked;
      if (value !== original.privacy[key]) patch[key] = value;
    }
    const shell = field('shell').checked;
    submitting = true; controls();
    let changed = false;
    try {
      if (Object.keys(patch).length) {
        state.privacy = await api('/api/privacy', { method: 'PATCH', body: JSON.stringify({ ...patch, expectedSettings: original.privacy }) });
        original.privacy = state.privacy.settings;
        changed = true;
      }
      if (preset !== 'custom' && (original.preset !== preset || original.web !== web)) {
        state.permissions = await api('/api/permissions', { method: 'PATCH',
          body: JSON.stringify({ rules, expectedRules: original.rules }) });
        original.rules = state.permissions.rules;
        original.preset = preset; original.web = web;
        changed = true;
      }
      const full = field('full').checked;
      if (state.executionAvailable && (shell !== original.shell || full !== original.full)) {
        saveShellDefaults({ executionEnabled: shell, fullAccess: full });
        if (preset === 'permissive') localStorage.setItem('g0dc0d3.yoloAccepted', '1');
        original.shell = shell; original.full = full;
        changed = true;
      }
      if (changed) await refresh();
      submitting = false;
      showStage('connect');
    } catch (error) {
      setText('#setup-feedback', (changed ? 'Some settings were saved. ' : '') + error.message);
    } finally { submitting = false; controls(); }
  }
  access.addEventListener('change', event => {
    if (event.target.id === 'setup-approval' && MODES.some(m => m.id === event.target.value)) return chooseMode(event.target.value);
    controls();
  });
  access.addEventListener('click', event => {
    const button = event.target.closest('[data-setup-mode]');
    if (button) chooseMode(button.dataset.setupMode);
  });
  access.addEventListener('keydown', event => {
    const step = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 }[event.key];
    const buttons = $$('[data-setup-mode]'), index = buttons.indexOf(event.target);
    if (!step || index < 0) return;
    event.preventDefault();
    const next = buttons[(index + step + buttons.length) % buttons.length];
    chooseMode(next.dataset.setupMode);
    next.focus();
  });
  field('rules').addEventListener('toggle', describeAccess);
  function disclosureHTML(consent) {
    if (!consent?.version || !Array.isArray(consent.disclosures)) return '';
    return `<div class="inference-disclosure"><h3>What adding a connection allows</h3><ul>${consent.disclosures.map(text => `<li>${escapeHTML(text)}</li>`).join('')}</ul></div>`;
  }
  function controls() {
    const locked = loading || submitting;
    $$('#setup-dialog button').forEach(button => {
      if (button.id === 'setup-close' || button.id === 'setup-skip' || button.id === 'setup-api' || button.id === 'setup-local') {
        button.disabled = submitting;
      } else {
        button.disabled = locked;
      }
    });
    if (field('installed').hidden) field('api').disabled = field('apps').disabled = true;
    field('once').disabled = submitting;
    $$('#setup-access input, #setup-access select').forEach(input => { input.disabled = submitting; });
    field('shell').disabled = submitting || !state.executionAvailable;
    describeAccess();
    $('#setup-continue').hidden = stage === 'connect' && !chosen.size && !liveProviders().length && !data?.connections.some(item => item.enabled);
    $('#setup-continue').disabled = stage === 'access' ? submitting || !original || (field('approval').value === 'permissive' && !field('accept').checked) : locked || !data;
    $('#setup-continue').textContent = stage === 'access' ? 'Save & continue' : chosen.size ? `Add ${chosen.size} ${chosen.size === 1 ? 'option' : 'options'} & continue` : 'Continue';
    $$('[data-setup-cli]').forEach(input => { const connection = data?.connections.find(item => item.id === input.dataset.setupCli); input.disabled = locked || !connection?.ready || connection.enabled; });
  }
  function render() {
    const rows = data?.connections || [];
    for (const id of chosen) if (!rows.some(connection => connection.id === id && connection.ready && !connection.enabled)) chosen.delete(id);
    const available = rows.filter(connection => connection.installed || connection.enabled);
    $('#setup-connections').innerHTML = available.length ? available.map(connection => {
      const prompt = connection.enabled ? 'Already added. Manage or disconnect in Settings → Models.'
        : connection.authenticated ? 'Use this account for model requests?' : connection.detail;
      const status = connection.enabled ? 'Added' : connection.authenticated ? 'Signed in' : connection.ready ? 'Sign-in unverified' : 'Sign in required';
      return `<label class="setup-connection ${connection.enabled ? 'is-added' : ''}"><input type="checkbox" data-setup-cli="${escapeHTML(connection.id)}" ${chosen.has(connection.id) ? 'checked' : ''} ${connection.enabled || !connection.ready ? 'disabled' : ''}><span><span class="setup-connection-title"><strong>${escapeHTML(connection.name)}</strong><span class="meta-chip">${escapeHTML(status)}</span></span><span class="field-help">${escapeHTML(prompt)}</span></span></label>`;
    }).join('') : '<p class="field-help">No supported CLI was found. You can connect a local model server, use an API key, or sign in to a CLI and check again.</p>';
    const missing = rows.filter(connection => !connection.installed && !connection.enabled);
    if (missing.length) $('#setup-connections').insertAdjacentHTML('beforeend', `<details class="setup-other"><summary>Other supported CLIs</summary>${missing.map(connection => `<p><strong>${escapeHTML(connection.name)}</strong><span class="field-help">${escapeHTML(connection.loginHint)}</span></p>`).join('')}</details>`);
    $('#setup-disclosure').innerHTML = disclosureHTML(data?.consent);
    controls();
  }
  async function load(force = false) {
    if (loading || submitting) return;
    loading = true; controls(); if (stage === 'connect') setText('#setup-feedback', 'Checking local CLI status. No model prompts are sent.');
    try {
      const result = await api('/api/setup' + (force ? '?refresh=1' : ''));
      if (!dialog.open) return;
      data = result; render();
      if (stage === 'connect' && !field('installed').hidden && field('once').hidden) setText('#setup-feedback', result.preferenceError || 'Only selected connections will be added.');
    } catch (error) { if (field('once').hidden) setText('#setup-feedback', error.message); }
    finally { loading = false; controls(); }
  }
  async function acknowledge(status) {
    const result = await api('/api/setup', { method: 'POST', body: JSON.stringify({ version: data?.setup?.version || state.setup?.version || 1, status }) });
    state.setup = result.setup;
  }
  async function defer(target = null) {
    if (submitting) return;
    submitting = true; controls();
    try {
      if (!fromComposer) await acknowledge('deferred');
      dialog.close();
    } catch (error) {
      setText('#setup-feedback', 'Could not save your choice. ' + error.message + ' Try again or close for this session.');
      field('once').hidden = false;
      setText('#setup-skip', target ? 'Not now' : 'Retry');
      return;
    } finally {
      submitting = false; controls();
    }
    if (target === 'migration') return openSettings('import', { migrate: true });
    if (target) await connectionSettings(target, !fromComposer);
  }
  async function connectionSettings(target, offerTour = false) {
    try {
      await openSettings('models', { subtab: 'connections' });
      $('#settings-dialog').addEventListener('close', () => {
        if (offerTour && liveProviders().length) window.TourUI?.offer();
        else if (!selectedId && !document.querySelector('dialog[open]')) $('#composer-input')?.focus({ preventScroll: true });
      }, { once: true });
      $(target === 'local' ? '.local-model-setup' : '#api-key-setup')?.scrollIntoView({ block: 'start' });
      $(target === 'local' ? '#local-model-url' : '#api-key-input')?.focus({ preventScroll: true });
    } catch (error) {
      if (typeof toast === 'function') toast(error.message || 'Could not open model settings.');
    }
  }
  async function connect(target) {
    if (target === 'local' || (target === 'api' && !state.privacy?.settings?.localOnly)) {
      return connectionSettings(target);
    }
    await open(true);
    if (target === 'apps' && dialog.open && stage === 'connect') field('apps').click();
  }
  async function complete() {
    if (loading || submitting || !data) return;
    submitting = true; controls();
    let closed = false;
    try {
      for (const id of [...chosen]) {
        const connection = data.connections.find(item => item.id === id);
        if (!connection || connection.enabled || !connection.ready) continue;
        setText('#setup-feedback', `Adding ${connection.name} for inference…`);
        const result = await api('/api/providers/connections', { method: 'POST', body: JSON.stringify({ id, consentVersion: data.consent.version }) });
        chosen.delete(id);
        data = { ...data, ...result };
        render();
      }
      await acknowledge('completed');
      dialog.close();
      closed = true;
      await refresh();
      if ($('#settings-dialog').open) {
        await Promise.all([loadModelConnections(), typeof loadServices === 'function' ? loadServices() : Promise.resolve()]);
        renderModelSettings();
      }
      if (!fromComposer) window.TourUI?.offer();
      else if (!selectedId) $('#composer-input')?.focus({ preventScroll: true });
    } catch (error) {
      if (closed) {
        if (typeof toast === 'function') toast(error.message || 'Setup completed, but refreshing workspace failed.');
      } else {
        render(); setText('#setup-feedback', error.message + ' Any options already added are shown above.');
      }
    } finally { submitting = false; controls(); }
  }
  const alertsCard = $('#setup-alerts');
  const alertChoice = 'g0dc0d3.setup.alerts.v1';
  let alertAsked = false;
  try { alertAsked = !!localStorage.getItem(alertChoice); } catch {}
  function rememberOffer() {
    alertAsked = true;
    try { localStorage.setItem(alertChoice, 'seen'); } catch {}
  }
  function canOffer() {
    const alerts = window.G0DAlerts;
    return alerts && !alertAsked && !alerts.get().notificationsEnabled && !alerts.get().muted &&
      !['unsupported', 'denied'].includes(alerts.getPermissionStatus());
  }
  $('#setup-alerts-on').addEventListener('click', async event => {
    if (!event.isTrusted) return;
    rememberOffer();
    event.currentTarget.disabled = true;
    const status = await window.G0DAlerts.requestNotificationPermission({ enableOnGrant: true });
    setText('#setup-alerts-result', status === 'granted' ? 'Alerts are on.' : 'Alerts are off. Check notification permissions in Settings.');
    $('#setup-alerts-on').hidden = true;
    setText('#setup-alerts-skip', 'Done');
  });
  $('#setup-alerts-skip').addEventListener('click', () => { rememberOffer(); alertsCard.hidden = true; });
  window.addEventListener('godmode-background-finished', () => {
    if (state.setup?.status !== 'deferred' || !canOffer() || dialog.open) return;
    rememberOffer();
    // Offer inline when the owner returns. Never open a permission dialog in the background.
    $('#composer-shell').prepend(alertsCard);
    alertsCard.hidden = false;
  });
  async function open(composer = false) {
    if (dialog.open) return;
    fromComposer = composer;
    if (access.contains(alertsCard)) alertsCard.hidden = fromComposer || !canOffer();
    shown = true; data = null; chosen.clear(); opener = document.activeElement;
    $('#setup-connections').innerHTML = '<p class="field-help">Checking local CLI status…</p>';
    $('#setup-disclosure').replaceChildren();
    original = null;
    dialog.showModal();
    showStage(startAccess() && !fromComposer ? 'access' : 'connect');
    await load();
  }
  function maybeOpen(setup) {
    if (shown || setup?.status !== 'pending' || document.querySelector('dialog[open]') || ACTIVE.has(selectedData?.task?.status)) return;
    void open();
  }
  dialog.addEventListener('change', event => { const input = event.target.closest('[data-setup-cli]'); if (!input || loading || submitting) return; input.checked ? chosen.add(input.dataset.setupCli) : chosen.delete(input.dataset.setupCli); controls(); });
  dialog.addEventListener('cancel', event => { event.preventDefault(); void defer(); });
  dialog.addEventListener('keydown', event => {
    if (event.key === 'Escape' && !event.isComposing) { event.preventDefault(); event.stopPropagation(); void defer(); }
  });
  dialog.addEventListener('close', () => {
    if (document.querySelector('dialog[open]')) return;
    const focus = fromComposer && !selectedId ? $('#composer-input') : opener;
    if (focus?.isConnected) focus.focus({ preventScroll: true });
  });
  $('#setup-once').addEventListener('click', () => dialog.close());
  $('#setup-migrate').addEventListener('click', () => defer('migration'));
  $('#setup-close').addEventListener('click', () => defer());
  $('#setup-skip').addEventListener('click', () => defer());
  $('#setup-apps').addEventListener('click', () => {
    const first = $('#setup-connections input:enabled') || $('#setup-connections summary') || $('#setup-refresh');
    first.scrollIntoView({ block: 'center' });
    first.focus({ preventScroll: true });
  });
  $('#setup-api').addEventListener('click', () => defer('api'));
  $('#setup-local').addEventListener('click', () => defer('local'));
  $('#setup-back').addEventListener('click', () => { if (startAccess()) showStage('access'); });
  $('#setup-continue').addEventListener('click', () => stage === 'access' ? saveAccess() : complete());
  $('#setup-refresh').addEventListener('click', () => load(true));
  document.addEventListener('click', event => { if (event.target.closest('[data-open-setup]')) void open(); });
  for (const target of ['local', 'api', 'apps']) {
    $('#welcome-' + target).addEventListener('click', () => connect(target));
  }
  return { open, maybeOpen, connect, syncWelcome, disclosureHTML, openTour: () => window.TourUI?.open() };
})();

window.TourUI = (() => {
  const storageKey = 'g0dc0d3.quickTour.v1';
  let step = 0, opener = null, outcome = 'skipped', acknowledged = false;
  try { acknowledged = ['completed', 'skipped'].includes(localStorage.getItem(storageKey)); } catch {}
  const steps = [
    {
      label: 'Permissions', title: 'Know what can run.',
      body: 'Your permission mode decides what asks first: Review, Balanced, Overseer or YOLO. Press Shift+Tab to switch. In Overseer and YOLO, Full access lets commands use the internet and your folders. In the others, commands start offline.',
      visual: '<div class="tour-controls"><span><strong>Shell</strong><small>Commands and servers</small></span><span><strong>Web</strong><small>Search and browser</small></span><span><strong>Memory</strong><small>Context across chats</small></span></div>',
      tip: 'Open Run details to see effective permissions, other-chat recall and the last review. AI Screened can approve actions using an Overseer model.'
    },
    {
      label: 'Teams', title: 'One lead or a second opinion.',
      body: 'Use Conclave for parallel workers and reviews. Apps connects installed CLIs with separate accounts, tool access and billing. Check the destination before delegating.',
      visual: '<div class="tour-flow"><span>Lead</span><i aria-hidden="true">→</i><span>Reviewer</span><i aria-hidden="true">→</i><span class="tour-accent">Final answer</span></div>',
      tip: 'In Loops, open Supervision before choosing a duration. A driver continues your chat. An Overseer can review the work. You can stop either workflow.'
    },
    {
      label: 'Chat → code', title: 'Start with an idea. Keep the thread.',
      body: 'Chat in GODMODƎ. When it’s time to build, attach a repository and continue in the same conversation with GODCODƎ.',
      visual: '<div class="tour-flow"><span>Talk it through</span><i aria-hidden="true">→</i><span>Attach a repo</span><i aria-hidden="true">→</i><span class="tour-accent">Build together</span></div>',
      tip: 'Choose Folder beside the message box to attach a project. Review patches and checks in the coding workspace.'
    },
    {
      label: 'GODMODƎ', title: 'Keep moving when a model gets stuck.',
      body: 'GODMODƎ enables recovery: supported coding routes can try another approach or switch to a configured fallback after a decline, error, or stalled task.',
      visual: '<div class="tour-flow"><span>Preferred model</span><i aria-hidden="true">→</i><span>Retry an approach</span><i aria-hidden="true">→</i><span class="tour-accent">Try a fallback</span></div>',
      tip: 'Use the GODMODƎ switch beside your message. Settings → Agent behavior controls retries and call limits. Direct Venice chats currently use outage backup; recovery does not guarantee an answer.'
    },
    {
      label: 'Smart Router', title: 'Pick one model or compare answers.',
      body: 'Auto picks a model for each new chat. Conclave Race sends your prompt to 2–4 models and asks a judge to pick the strongest answer. Each draft and review uses a separate call.',
      visual: '<div class="tour-race"><div class="tour-writers"><span>Writer A</span><span>Writer B</span></div><i aria-hidden="true">→</i><span>Judge</span><i aria-hidden="true">→</i><span class="tour-accent">Selected answer</span></div>',
      tip: 'Type /router to choose a mode. You can also turn on Auto in the model picker.'
    },
    {
      label: 'Your controls', title: 'Make the workspace yours.',
      body: 'Click the model name to switch models. Open Tune for sliders and exact values; supported ranges follow the selected model. Plan explores before Build makes changes.',
      visual: '<div class="tour-controls"><span><strong>Tune</strong><small>Temperature · top-p · more</small></span><span><strong>Plan / Build</strong><small>Explore, then make changes</small></span><span><strong>Commands</strong><small>/Commands and !Prompts</small></span></div>',
      tip: 'Manage prompt commands in Settings → Memory & instructions. Command and network permissions stay separate in Settings → Privacy & access. Revisit this tour any time in Settings → General.'
    }
  ];
  document.body.insertAdjacentHTML('beforeend', `<dialog id="tour-dialog" class="modal setup-modal tour-modal" aria-labelledby="tour-title" aria-describedby="tour-description">
    <header class="modal-header"><div class="setup-heading"><span class="brand-mark" aria-hidden="true"></span><div><span class="eyebrow">GODMODƎ · QUICK TOUR</span><p class="field-help">About a minute. Skip any time.</p></div></div><button type="button" class="icon-button" id="tour-close" aria-label="Close tour">×</button></header>
    <nav class="tour-progress" aria-label="Tour steps">${steps.map((item, index) => `<button type="button" data-tour-step="${index}" aria-label="Step ${index + 1}: ${item.label}"><span aria-hidden="true">${index + 1}</span><span>${item.label}</span></button>`).join('')}</nav>
    <div class="setup-body tour-body"><p class="eyebrow" id="tour-position"></p><h2 id="tour-title" tabindex="-1"></h2><p id="tour-description"></p><div id="tour-visual" aria-hidden="true"></div><p class="tour-tip" id="tour-tip"></p></div>
    <footer class="setup-footer"><p class="field-help tour-footnote">This tour sends no prompts and changes no model or permission settings.</p><div class="setup-actions"><button type="button" class="button button-quiet" id="tour-skip">Skip tour</button><span class="setup-actions-spacer"></span><button type="button" class="button button-secondary" id="tour-back">Back</button><button type="button" class="button button-primary" id="tour-next">Next</button></div></footer>
  </dialog>`);
  const dialog = $('#tour-dialog');
  function syncEntryPoints() {
    $$('[data-open-tour]').forEach(button => { button.textContent = acknowledged ? 'Replay quick tour' : 'Take a quick tour'; });
  }
  function render() {
    const item = steps[step];
    setText('#tour-position', `STEP ${step + 1} OF ${steps.length}`);
    setText('#tour-title', item.title); setText('#tour-description', item.body); setText('#tour-tip', item.tip);
    $('#tour-visual').innerHTML = item.visual;
    $('#tour-back').disabled = step === 0;
    setText('#tour-next', step === steps.length - 1 ? 'Let’s go' : 'Next');
    $$('[data-tour-step]').forEach(button => {
      if (Number(button.dataset.tourStep) === step) button.setAttribute('aria-current', 'step');
      else button.removeAttribute('aria-current');
    });
    $('.tour-body').scrollTop = 0;
    if (dialog.open) $('#tour-title').focus({ preventScroll: true });
  }
  function open() {
    if (dialog.open) return;
    opener = document.activeElement; outcome = 'skipped'; step = 0;
    render(); dialog.showModal(); $('#tour-title').focus({ preventScroll: true });
  }
  function offer() {
    if (!acknowledged && !document.querySelector('dialog[open]') && !ACTIVE.has(selectedData?.task?.status)) open();
  }
  function finish(status = 'skipped') { outcome = status; dialog.close(); }
  dialog.addEventListener('close', () => {
    acknowledged = true;
    try { localStorage.setItem(storageKey, outcome); } catch {}
    syncEntryPoints();
    if (opener?.isConnected && opener !== document.body && !opener.closest('dialog:not([open])')) opener.focus({ preventScroll: true });
    else $('#composer-input')?.focus({ preventScroll: true });
  });
  dialog.addEventListener('cancel', event => { event.preventDefault(); finish(); });
  $('#tour-close').addEventListener('click', () => finish());
  $('#tour-skip').addEventListener('click', () => finish());
  $('#tour-back').addEventListener('click', () => { if (step > 0) { step--; render(); } });
  $('#tour-next').addEventListener('click', () => { if (step === steps.length - 1) finish('completed'); else { step++; render(); } });
  dialog.addEventListener('click', event => {
    const button = event.target.closest('[data-tour-step]');
    if (button) { step = Number(button.dataset.tourStep); render(); }
  });
  document.addEventListener('click', event => { if (event.target.closest('[data-open-tour]')) open(); });
  syncEntryPoints();
  return { open, offer };
})();
window.SetupUI.maybeOpen(state.setup);
