'use strict';

const choice = (name, value, label) => `<label><input type="radio" name="${name}" value="${value}"><span>${label}</span></label>`;
const SETTINGS_ICONS = {
  general: '<svg viewBox="0 0 20 20" aria-hidden="true"><rect x="2.8" y="3.5" width="14.4" height="13" rx="2"/><path d="M2.8 7.5h14.4"/></svg>',
  models: '<svg viewBox="0 0 20 20" aria-hidden="true"><rect x="5.5" y="5.5" width="9" height="9" rx="1.6"/><path d="M8 2.5v3M12 2.5v3M8 14.5v3M12 14.5v3M2.5 8h3M2.5 12h3M14.5 8h3M14.5 12h3"/></svg>',
  autonomy: '<svg viewBox="0 0 20 20" aria-hidden="true"><path d="M4 6h12M4 10h12M4 14h12"/><circle cx="7.5" cy="6" r="1.8"/><circle cx="13" cy="10" r="1.8"/><circle cx="9" cy="14" r="1.8"/></svg>',
  memory: '<svg viewBox="0 0 20 20" aria-hidden="true"><path d="M10 4.5 3 8l7 3.5L17 8zM3 11.5 10 15l7-3.5"/></svg>',
  import: '<svg viewBox="0 0 20 20" aria-hidden="true"><path d="M10 3v9m0 0-3.2-3.2M10 12l3.2-3.2M4 13.5v2A1.5 1.5 0 0 0 5.5 17h9a1.5 1.5 0 0 0 1.5-1.5v-2"/></svg>',
  schedules: '<svg viewBox="0 0 20 20" aria-hidden="true"><circle cx="10" cy="10" r="6.8"/><path d="M10 6.2V10l2.8 1.8"/></svg>',
  tools: '<svg viewBox="0 0 20 20" aria-hidden="true"><path d="m10 2.5 6 2.8v4.8c0 3.8-2.6 6.3-6 7.4-3.4-1.1-6-3.6-6-7.4V5.3z"/></svg>',
  developer: '<svg viewBox="0 0 20 20" aria-hidden="true"><path d="M6.5 7 3.5 10l3 3M13.5 7l3 3-3 3M11.2 5l-2.4 10"/></svg>',
};
const SETTINGS_TABS = [
  { id: 'general', label: 'General', hint: 'Appearance, themes, sound packs, updates and keyboard shortcuts' },
  { id: 'models', label: 'Models & connections', hint: 'API keys, CLI accounts, local models, Hugging Face and the catalog' },
  { id: 'autonomy', label: 'Agent behavior', legacy: 'Autonomy & Tuning', hint: 'Godmode recovery, Smart Router, Conclave, Overseer and HyperTuner' },
  { id: 'tools', label: 'Privacy & access', legacy: 'Permissions & Privacy', hint: 'Approvals, permissions, shell, browser, MCP, ZDR and data controls' },
  { id: 'memory', label: 'Memory & instructions', legacy: 'Instructions & Skills', hint: 'Personal rules, memory, skills, commands and history import' },
  { id: 'developer', label: 'Advanced', hint: 'Developer tools, system prompts, tool schemas, backups and diagnostics' },
];
const SETTINGS_TAB_ALIASES = Object.freeze({
  notifications: { pane: 'general', scrollTo: '#settings-section-notifications' },
  shortcuts: { pane: 'general', scrollTo: '#settings-section-shortcuts' },
  hypertuner: { pane: 'autonomy', scrollTo: '#hypertuner-card' },
  overseer: { pane: 'autonomy', scrollTo: '#overseer-section' },
  overwatch: { pane: 'autonomy', scrollTo: '#overwatch-panel' },
  advisor: { pane: 'autonomy', scrollTo: '#advisor-panel' },
  recovery: { pane: 'autonomy', scrollTo: '#settings-section-recovery' },
  prompts: { pane: 'memory', scrollTo: '#settings-section-prompts' },
  migrate: { pane: 'import' },
  privacy: { pane: 'tools', scrollTo: '#settings-section-privacy' },
  system: { pane: 'developer', scrollTo: '#settings-section-system' },
  advanced: { pane: 'developer', scrollTo: '#settings-section-advanced' },
});
document.body.insertAdjacentHTML('beforeend', `<dialog id="settings-dialog" class="modal settings-modal" aria-labelledby="settings-title">
  <header class="modal-header settings-header">
    <div class="settings-header-copy">
      <h2 id="settings-title">Settings</h2>
      <p class="settings-header-sub">Preferences for this device</p>
    </div>
    <div class="settings-header-actions">
      <div class="settings-context hidden" id="settings-context-bar">
        <div id="settings-scope-choices" class="segmented" aria-label="Settings apply to"><button type="button" data-settings-scope="task" aria-pressed="true">This chat</button><button type="button" data-settings-scope="defaults" aria-pressed="false">New chats</button></div>
        <span id="settings-scope" class="settings-scope-pill"></span>
      </div>
      <span class="settings-esc-hint"><kbd>Esc</kbd></span>
      <button type="button" class="icon-button" data-close="settings-dialog" aria-label="Close settings">×</button>
    </div>
  </header>
  <nav class="settings-tabs" aria-label="Settings categories">
    <div class="settings-search-box">
      <svg viewBox="0 0 20 20" aria-hidden="true"><circle cx="8.5" cy="8.5" r="5.5"/><path d="m13 13 4 4"/></svg>
      <input type="search" id="settings-global-search" placeholder="Search…" aria-label="Search all settings" autocomplete="off" spellcheck="false">
      <kbd aria-hidden="true">⌘F</kbd>
    </div>
    <select id="settings-section-picker" aria-label="Settings section">
      ${SETTINGS_TABS.map(tab => `<option value="${tab.id}">${tab.label}</option>`).join('')}
    </select>
    <div role="tablist" aria-label="Settings sections" aria-orientation="vertical">
      ${SETTINGS_TABS.map((tab, i) => `<button type="button" role="tab" id="settings-tab-${tab.id}" aria-controls="settings-pane-${tab.id}" aria-selected="${i === 0}" tabindex="${i ? -1 : 0}" data-settings-tab="${tab.id}" title="${tab.hint}">
        <span class="settings-tab-icon" aria-hidden="true">${SETTINGS_ICONS[tab.id]}</span>
        <span class="settings-tab-text"><strong>${tab.label}</strong></span>
      </button>`).join('')}
    </div>
  </nav>
  <div class="settings-body">
    <section id="settings-search-results" class="settings-search-results hidden" aria-label="Matching settings"></section>
    <section id="settings-pane-general" role="tabpanel" aria-labelledby="settings-tab-general">
      <header class="settings-pane-head">
        <h3>General <span class="settings-nav-badge hidden" id="settings-badge-general"></span></h3>
        <p>Appearance, typing, sounds and updates on this device.</p>
      </header>

      <div class="settings-card">
        <div class="settings-theme-block">
          <div class="settings-theme-head"><h3>Theme</h3><span id="settings-theme-active">Obsidian</span></div>
          <div id="settings-theme-grid" class="theme-gallery-grid theme-gallery-compact" role="group" aria-label="Theme gallery"></div>
        </div>
        <fieldset class="setting-row plain-fieldset"><legend class="visually-hidden">Text size</legend><div><h3>Text size</h3><p>Adjusts reading size across the app on this device.</p></div><div class="segmented">${choice('settings-text-size','comfortable','Default')}${choice('settings-text-size','large','Larger')}${choice('settings-text-size','extra-large','Largest')}</div></fieldset>
      </div>

      <div class="settings-card">
        <div class="settings-card-head">
          <h4>Typing &amp; previews</h4>
          <p>Everyday composer behavior, live preview canvas, diff viewer, and subtle completion alerts.</p>
        </div>
        <fieldset class="setting-row plain-fieldset"><legend class="visually-hidden">Send message shortcut</legend><div><h3>Send message shortcut</h3><p>Choose whether <strong>Enter</strong> sends immediately or inserts a newline (so <strong>⌘/Ctrl+Enter</strong> sends).</p></div><div class="segmented">${choice('qol-send-key','enter','Enter')}${choice('qol-send-key','mod_enter','⌘ / Ctrl + Enter')}</div></fieldset>
        <div class="setting-row"><label for="qol-chat-autocorrect">Autocorrect &amp; spellcheck in chat box<small>Off by default so code, flags, and slash commands are never mangled while typing.</small></label><input type="checkbox" role="switch" class="toggle" id="qol-chat-autocorrect" data-qol="chatAutocorrect"></div>
        <div class="setting-row"><label for="qol-auto-preview">Auto-open Live Preview Canvas<small>Automatically slide open the split-screen preview dock when a model finishes an HTML5, SVG, or Mermaid artifact.</small></label><input type="checkbox" role="switch" class="toggle" id="qol-auto-preview" data-qol="autoOpenPreview"></div>
        <div class="setting-row"><label for="qol-expand-thinking">Auto-expand reasoning blocks<small>Show completed model <code>Reasoning</code> sections expanded by default instead of collapsed.</small></label><input type="checkbox" role="switch" class="toggle" id="qol-expand-thinking" data-qol="expandThinking"></div>
        <div class="setting-row"><label for="qol-pause-backdrop">Pause animated theme backdrops<small>Freeze live animated themes on a static art frame to save battery and GPU while keeping full theme colors.</small></label><input type="checkbox" role="switch" class="toggle" id="qol-pause-backdrop" data-qol="pauseBackdrop"></div>
        <fieldset class="setting-row plain-fieldset"><legend class="visually-hidden">Default diff layout</legend><div><h3>Default diff viewer layout</h3><p>Preferred layout inside GODCODƎ’s <strong>Changes</strong> tab.</p></div><div class="segmented">${choice('qol-diff-mode','unified','Unified')}${choice('qol-diff-mode','split','Side-by-side')}</div></fieldset>
      </div>

      <div class="settings-card">
        <div class="settings-card-head">
          <h4>Setup &amp; tour</h4>
          <p>Quickly revisit first-run connections or take the interactive walkthrough.</p>
        </div>
        <div class="setting-row"><div><h3>Inference connections &amp; permissions</h3><p>Change approvals, Shell, web tools, memory and provider access. Review connections.</p></div><button type="button" class="button button-secondary" data-open-setup>Review setup</button></div>
        <div class="setting-row"><div><h3>Get to know GODMODƎ</h3><p>A 1-minute tour of GODMODƎ recovery, Smart Router, and Tune.</p></div><button type="button" class="button button-secondary" data-open-tour>Take a quick tour</button></div>
      </div>

      <div class="settings-card" id="settings-updates-card">
        <div class="setting-row update-version">
          <div>
            <h4>Software updates</h4>
            <p>Installed <span id="settings-app-version">v0.5.5</span></p>
            <button type="button" class="button button-quiet" id="about-open" aria-haspopup="dialog" aria-controls="about-dialog">Build notes &amp; license</button>
          </div>
          <button type="button" class="button button-secondary" id="settings-check-updates">Check for updates</button>
        </div>
        <div id="settings-update-result" class="update-status-card hidden" role="status" aria-live="polite">
          <div class="update-copy">
            <strong id="settings-update-summary"></strong>
            <p id="update-detail"></p>
            <progress class="update-progress-bar hidden" aria-label="Download progress" max="100"></progress>
          </div>
          <div class="update-links">
            <a class="button button-quiet" id="update-notes" target="_blank" rel="noopener noreferrer">Release notes</a>
            <button type="button" class="button button-primary hidden" id="settings-download-update-btn">Download</button>
            <button type="button" class="button button-primary hidden" id="settings-install-update-btn">Install update</button>
          </div>
        </div>
        <div class="setting-row">
          <label for="updates-auto-check">Check automatically<small>Check GitHub for updates at launch and every six hours.</small></label>
          <input type="checkbox" role="switch" class="toggle" id="updates-auto-check" checked>
        </div>
        <div class="setting-row">
          <label for="updates-auto-download">Download automatically<small>Download and verify updates in the background. You choose when to install.</small></label>
          <input type="checkbox" role="switch" class="toggle" id="updates-auto-download" checked>
        </div>
      </div>

      <div class="settings-card" id="settings-cli-card">
        <div class="setting-row">
          <div>
            <h4>Terminal CLI (<code>godmode</code>)</h4>
            <p id="settings-cli-status">Run <code>godmode</code> in any terminal — shares your desktop keys, Memory 3.0, and live chats.</p>
          </div>
          <div class="update-links">
            <button type="button" class="button button-quiet hidden" id="settings-cli-uninstall">Remove</button>
            <button type="button" class="button button-secondary" id="settings-cli-install">Install CLI</button>
          </div>
        </div>
        <div class="setting-row">
          <label for="settings-cli-alias-gm">Also install short alias <code>gm</code><small>Skips automatically if another <code>gm</code> binary (like GraphicsMagick) is already installed.</small></label>
          <input type="checkbox" role="switch" class="toggle" id="settings-cli-alias-gm">
        </div>
        <p class="form-feedback" id="settings-cli-feedback" role="status"></p>
      </div>

      <div id="settings-section-notifications" class="settings-subsection">
        <div class="settings-card">
          <div class="settings-card-head alert-heading">
            <h4>Sounds &amp; notifications</h4>
            <button type="button" class="button button-secondary settings-test-chime" id="alerts-test-all">Test alert</button>
          </div>
          <div class="setting-row">
            <label for="alerts-muted">Do Not Disturb<small>Mute sounds, banners and Dock bounces. Toggle with <code>/mute</code>.</small></label>
            <input type="checkbox" role="switch" class="toggle" id="alerts-muted" data-alert-bool="muted">
          </div>
          <div class="setting-row">
            <label for="alerts-sounds-enabled">Enable sound effects<small>Play distinct audio cues for completions, approvals, errors, crons, and Conclave runs.</small></label>
            <input type="checkbox" role="switch" class="toggle" id="alerts-sounds-enabled" data-alert-bool="soundsEnabled">
          </div>
          <div class="setting-row alerts-pack-row">
            <div>
              <h3>Sound pack</h3>
              <p>Click any pack to select and preview its chime.</p>
            </div>
            <div class="alerts-pack-grid" id="alerts-pack-grid" role="radiogroup" aria-label="Sound pack">
              <button type="button" class="alerts-pack-btn" role="radio" aria-checked="false" data-alert-pack="glass"><strong>Crystal Glass</strong><small>Harmonic chime</small></button>
              <button type="button" class="alerts-pack-btn" role="radio" aria-checked="false" data-alert-pack="synth"><strong>Warm Synth</strong><small>Warm chord</small></button>
              <button type="button" class="alerts-pack-btn" role="radio" aria-checked="false" data-alert-pack="minimal"><strong>Studio Tap</strong><small>Subtle pulse</small></button>
              <button type="button" class="alerts-pack-btn" role="radio" aria-checked="false" data-alert-pack="retro"><strong>Retro 8-bit</strong><small>Chiptune blip</small></button>
              <button type="button" class="alerts-pack-btn" role="radio" aria-checked="false" data-alert-pack="system"><strong>System Sound</strong><small>Native OS chime</small></button>
            </div>
          </div>
          <div class="setting-row">
            <label for="alerts-volume">Sound volume<small>Adjust playback loudness for chimes on this device.</small></label>
            <div class="alerts-volume-control">
              <input type="range" id="alerts-volume" min="0" max="100" step="5" value="65" aria-label="Sound volume">
              <span class="alerts-volume-val" id="alerts-volume-val">65%</span>
            </div>
          </div>
          <div class="setting-row">
            <label for="alerts-notifs-enabled">Enable desktop notifications<small>Opt-in OS banners. Clicking a banner jumps straight to that chat.</small></label>
            <input type="checkbox" role="switch" class="toggle" id="alerts-notifs-enabled" data-alert-bool="notificationsEnabled">
          </div>
          <details class="settings-disclosure">
            <summary>Fine-tune desktop banners &amp; per-event alerts</summary>
            <div class="setting-row">
              <label for="alerts-sound-unfocused">Only play sounds when app is unfocused<small>Stay silent while you are actively looking at G0DM0D3.</small></label>
              <input type="checkbox" role="switch" class="toggle" id="alerts-sound-unfocused" data-alert-bool="onlySoundWhenUnfocused">
            </div>
            <div class="setting-row">
              <div>
                <h3>System permission</h3>
                <p id="alerts-perm-detail">Checking notification permission on this device…</p>
              </div>
              <div class="setting-row-controls">
                <span class="alerts-perm-pill" id="alerts-perm-pill">Not requested</span>
                <button type="button" class="button button-secondary settings-test-chime" id="alerts-request-perm">Allow</button>
                <button type="button" class="button button-quiet settings-test-chime" id="alerts-test-notif">Test banner</button>
              </div>
            </div>
            <div class="setting-row">
              <label for="alerts-only-unfocused">Only show banners when app is unfocused<small>Avoid redundant OS popups while G0DM0D3 is already in front of you.</small></label>
              <input type="checkbox" role="switch" class="toggle" id="alerts-only-unfocused" data-alert-bool="onlyWhenUnfocused">
            </div>
            <div class="setting-row" id="alerts-dock-row">
              <label for="alerts-dock-bounce">Alert Dock / Taskbar icon when backgrounded<small>Bounce the macOS Dock icon or flash the Windows taskbar icon in the desktop app when a background run completes or needs approval.</small></label>
              <input type="checkbox" role="switch" class="toggle" id="alerts-dock-bounce" data-alert-bool="dockBounce">
            </div>
            <div class="setting-row"><label for="alerts-ev-completed">Task or reply finished<small>When an active build, edit, or long chat answer finishes.</small></label><div class="setting-row-controls"><button type="button" class="button button-quiet alerts-event-play" data-alert-preview="completed">Play</button><input type="checkbox" role="switch" class="toggle" id="alerts-ev-completed" data-alert-event="completed"></div></div>
            <div class="setting-row"><label for="alerts-ev-approval">Approval required<small>When a tool call or shell command pauses waiting for your permission.</small></label><div class="setting-row-controls"><button type="button" class="button button-quiet alerts-event-play" data-alert-preview="approval">Play</button><input type="checkbox" role="switch" class="toggle" id="alerts-ev-approval" data-alert-event="approval"></div></div>
            <div class="setting-row"><label for="alerts-ev-error">Error, blocked, or paused<small>When a run fails, hits a budget limit, or gets blocked and needs attention.</small></label><div class="setting-row-controls"><button type="button" class="button button-quiet alerts-event-play" data-alert-preview="error">Play</button><input type="checkbox" role="switch" class="toggle" id="alerts-ev-error" data-alert-event="error"></div></div>
            <div class="setting-row"><label for="alerts-ev-schedule">Scheduled cron or North Star milestone<small>When a scheduled job completes or a North Star run hits a new record.</small></label><div class="setting-row-controls"><button type="button" class="button button-quiet alerts-event-play" data-alert-preview="schedule">Play</button><input type="checkbox" role="switch" class="toggle" id="alerts-ev-schedule" data-alert-event="schedule"></div></div>
            <div class="setting-row"><label for="alerts-ev-conclave">Conclave squad or race finished<small>When a multi-agent Conclave squad or Race reports its verdict.</small></label><div class="setting-row-controls"><button type="button" class="button button-quiet alerts-event-play" data-alert-preview="conclave">Play</button><input type="checkbox" role="switch" class="toggle" id="alerts-ev-conclave" data-alert-event="conclave"></div></div>
          </details>
        </div>
      </div>

      <div id="settings-section-shortcuts" class="settings-subsection">
        <div class="settings-card">
          <div class="setting-row settings-row-bare">
            <div>
              <h3>Keyboard Shortcuts &amp; Slash Commands</h3>
              <p>Change navigation keys on this device. Press <kbd>?</kbd> outside text fields for the full list.</p>
            </div>
            <button type="button" class="button button-secondary" id="settings-open-shortcuts-modal">Quick overlay (?)</button>
          </div>
          <div class="shortcuts-guide">
            <h4 class="shortcuts-group-title">Navigation</h4>
            <div class="shortcuts-table">
              <div class="shortcut-row"><span>Search &amp; Command Palette</span><kbd>⌘ K</kbd></div>
              <div class="shortcut-row"><span>Open Settings</span><kbd>⌘ ,</kbd></div>
              <div class="shortcut-row"><span>New chat / thread</span><kbd>⌘ N</kbd></div>
              <label class="shortcut-row"><span>Focus message composer</span><select data-navigation-keys="focusKey"><option value="/">/</option><option value="f">F</option><option value="">Off</option></select></label>
              <div class="shortcut-row"><span>Toggle Split View</span><kbd>⌘ ⇧ S</kbd></div>
              <div class="shortcut-row"><span>Switch workspace tabs (Conversation → Activity)</span><span class="shortcut-keys"><kbd>1 – 5</kbd></span></div>
              <label class="shortcut-row"><span>Previous / next tab</span><select data-navigation-keys="tabKeys"><option value="[]">[ / ]</option><option value="hl">H / L</option><option value="">Off</option></select></label>
              <label class="shortcut-row"><span>Next / previous changed file</span><select data-navigation-keys="fileKeys"><option value="jk">J / K</option><option value="np">N / P</option><option value="">Off</option></select></label>
              <div class="shortcut-row"><span>Stop active generation or close dialog</span><kbd>Esc</kbd></div>
            </div>
            <h4 class="shortcuts-group-title">Composer &amp; Modes</h4>
            <div class="shortcuts-table">
              <div class="shortcut-row"><span>Send message / New line</span><span class="shortcut-keys"><kbd>Enter</kbd><kbd>Shift + Enter</kbd></span></div>
              <div class="shortcut-row"><span>Accept slash or @file autocomplete</span><kbd>Tab</kbd></div>
              <div class="shortcut-row"><span>Paste screenshot or file into composer</span><kbd>⌘ V</kbd></div>
              <div class="shortcut-row" data-search-keywords="add project attach repository"><span>Attach folder / project</span><kbd>⌘ ⇧ G</kbd></div>
              <div class="shortcut-row"><span>Toggle Plan / Build mode</span><kbd>⌘ ⇧ P</kbd></div>
              <div class="shortcut-row"><span>Toggle voice dictation (Esc finishes)</span><kbd>⌘ ⇧ M</kbd></div>
              <div class="shortcut-row"><span>Cycle Permission Gate preset</span><kbd>Shift + Tab</kbd></div>
            </div>
            <h4 class="shortcuts-group-title">Slash Commands</h4>
            <div class="shortcuts-table">
              <div class="shortcut-row"><span>Modes, effort &amp; Conclave</span><code>/godmode · /godcode · /effort · /conclave · /loops</code></div>
              <div class="shortcut-row"><span>Planning, git undo &amp; memory</span><code>/plan · /build · /undo · /fork · /remember · /skill</code></div>
              <div class="shortcut-row"><span>Privacy, lab &amp; schedules</span><code>/privacy · /zdr · /system · /prefill · /schedules · /mute</code></div>
            </div>
          </div>
        </div>
      </div>
    </section>

    <section id="settings-pane-models" role="tabpanel" aria-labelledby="settings-tab-models" hidden>
      <header class="settings-pane-head">
        <h3>Models &amp; connections <span class="settings-nav-badge hidden" id="settings-badge-models"></span></h3>
        <p>Connections are shared across chats. Pick a model for this chat or change the default.</p>
      </header>
      <div class="transparency-subtabs models-subtabs" role="tablist" aria-label="Models sections">
        <button type="button" class="transparency-subtab active" data-models-subtab="connections" role="tab" aria-selected="true">Connections</button>
        <button type="button" class="transparency-subtab" data-models-subtab="catalog" role="tab" aria-selected="false">Catalog</button>
      </div>
      <div id="unified-catalog-bar" class="settings-card unified-catalog-bar hidden" aria-label="Unified model catalog filter">
        <div class="unified-catalog-top">
          <input type="search" id="unified-catalog-search" placeholder="Search all connected models…" aria-label="Search all connected catalogs" autocomplete="off" spellcheck="false">
        </div>
        <div id="unified-catalog-pills" class="transparency-cat-pills" role="group" aria-label="Filter catalog by provider"></div>
      </div>
    </section>

    <section id="settings-pane-autonomy" role="tabpanel" aria-labelledby="settings-tab-autonomy" hidden>
      <header class="settings-pane-head">
        <h3>Agent behavior <span class="settings-nav-badge hidden" id="settings-badge-autonomy"></span></h3>
        <p>Choose how the agent recovers, picks a model and reviews its work.</p>
      </header>
      <div id="settings-section-recovery" class="settings-card">
        <div class="setting-row ultra-setting"><div><h3>GODMODƎ recovery</h3><p>Retry or switch models if the current one declines or stalls.</p></div><button type="button" id="settings-ultra" class="setting-switch" role="switch" aria-label="GODMODƎ recovery" aria-checked="true"><span>On</span></button></div>
        <p id="settings-recovery-state" class="recovery-readout" role="status"></p>
        <div class="setting-row"><label for="settings-return">Return to preferred model<small>Switch back to your primary model once a fallback gets the task moving.</small></label><input type="checkbox" role="switch" class="toggle" id="settings-return" data-policy="returnToPrimary"></div>
        <div class="setting-row"><label for="settings-sticky-refusal">Stick with working model after decline<small>Keep using the model that helped until it fails, instead of bouncing back to one that just declined.</small></label><input type="checkbox" role="switch" class="toggle" id="settings-sticky-refusal" data-policy="stickyOnRefusal"></div>
        <div class="setting-row"><label for="settings-learning">Learn from outcomes<small>Remember which models succeed best for different tasks — stored locally on this device only.</small></label><input type="checkbox" role="switch" class="toggle" id="settings-learning" data-policy="learning"></div>
        <fieldset class="setting-row plain-fieldset"><legend class="visually-hidden">Personality</legend><div><h3>Assistant personality</h3><p><strong>Sovereign</strong> is high-agency, first-principles, and direct; <strong>Surgical</strong> keeps replies minimal, exact, and structured.</p></div><div class="segmented">${choice('settings-persona','plinian','Sovereign')}${choice('settings-persona','focused','Surgical')}</div></fieldset>
        <details class="settings-disclosure">
          <summary>Advanced recovery limits, timeouts &amp; strategies</summary>
          <div class="settings-limits">
            <label>Retry limit<span class="settings-field-hint">Max recovery attempts before asking you</span><input id="settings-attempts" data-policy="maxAttempts" type="number" min="0" max="250" required></label>
            <label>Model call limit<span class="settings-field-hint">Defaults to 5000 calls with up to 3000 more on follow-ups (Autopilot scales higher with duration). Set a fixed limit here.</span><input id="settings-calls" data-policy="maxCalls" type="number" min="1" max="100000" required></label>
            <label>Spending limit per chat (US$)<span class="settings-field-hint">Pauses at this estimated cost. Leave empty for no limit. Counts replies, chat summaries, Smart Router drafts and sub-agents; not AI reviews or Conclave.</span><input id="settings-cost" data-policy="maxCostUsd" type="number" min="0.01" max="10000" step="0.01" placeholder="No limit"></label>
          </div>
          <fieldset class="plain-fieldset"><legend>Recovery behavior</legend><div class="recovery-choices">${[['adaptive','GODMODƎ enabled (Recommended — adapts strategy & model)'],['ask','Ask me before switching or retrying'],['switch_model','Switch models only'],['prompt_strategies','Change prompt approach only'],['hybrid','Change approach first, then switch model']].map(([value,label])=>choice('settings-mode',value,label)).join('')}</div></fieldset>
          <div class="setting-row"><label for="settings-auto-continue">Auto-continue truncated replies<small>Automatically stitch follow-up continuations when a model hits its single-turn output token limit.</small></label><input type="checkbox" role="switch" class="toggle" id="settings-auto-continue" data-policy="autoContinue"></div>
          <div class="settings-limits settings-limits-three">
            <label>Request timeout (seconds)<span class="settings-field-hint">Edits cap new requests; automatic defaults adapt to model speed.</span><input id="settings-timeout" data-policy="requestTimeoutMs" type="number" min="0.01" max="1800" step="0.01" required></label>
            <label>No-progress limit<span class="settings-field-hint">Turns before intervening (default 6)</span><input id="settings-stalls" data-policy="maxNoProgressTurns" type="number" min="2" max="60" required></label>
            <label>Max continuation hops<span class="settings-field-hint">Auto-stitch passes (0–50, default 24)</span><input id="settings-max-continuations" data-policy="maxContinuations" type="number" min="0" max="50" required></label>
          </div>
          <div class="settings-field-block">
            <label class="field-label" for="settings-strategies">Recovery approaches</label>
            <input id="settings-strategies" data-policy="strategies" type="text">
            <p class="field-help">Comma-separated strategy names. Retries preserve your original request and permissions.</p>
          </div>
        </details>
      </div>
    </section>

    <section id="settings-pane-tools" role="tabpanel" aria-labelledby="settings-tab-tools" hidden>
      <header class="settings-pane-head">
        <h3>Privacy &amp; access <span class="settings-nav-badge hidden" id="settings-badge-tools"></span></h3>
        <p>Choose when tools can act and when they need your approval.</p>
      </header>

      <div class="settings-shortcuts" aria-label="Jump to access settings">
        <button type="button" class="button button-secondary" data-settings-jump="settings-section-privacy">Privacy</button>
        <button type="button" class="button button-secondary" data-settings-jump="settings-execution">Shell</button>
        <button type="button" class="button button-secondary" data-settings-jump="browser-settings-card">Browser</button>
        <button type="button" class="button button-secondary" data-settings-jump="mcp-registry-section">MCP</button>
      </div>
      <section class="settings-card permission-gate-section" id="permission-gate-section">
        <div class="permission-gate-header">
          <div>
            <h4>Tool approvals</h4>
            <p class="field-help" id="permission-gate-scope-note">Pick a preset below to decide whether tools run automatically or pause for your approval.</p>
          </div>
          <span class="meta-chip" id="permission-gate-badge">Ask Shell &amp; Deletes</span>
        </div>
        <div class="permission-presets" role="group" aria-label="Permission presets">
          ${workspacePermissionChoices().map(c => `<button type="button" class="permission-preset-card" data-permission-preset="${c.id}" aria-pressed="false">
            <div class="perm-preset-head"><strong>${c.label}</strong>${c.badge ? `<span class="perm-risk-badge ${c.badgeClass || ''}">${c.badge}</span>` : ''}</div><span>${c.desc}</span>
          </button>`).join('')}
        </div>
        <p class="field-help">With Shell on, Balanced and Overseer can run project code and check edits automatically in offline copies. Live folders, extra folders and network access require command review. Overseer can screen dependency installs with scripts disabled.</p>
        <details><summary>Advanced modes</summary>
        <div class="permission-presets" role="group" aria-label="Advanced presets">
          <button type="button" class="permission-preset-card" data-permission-preset="dontAsk" aria-pressed="false">
            <div class="perm-preset-head"><strong>Headless CI (No Prompts)</strong><span class="perm-risk-badge risk-strict">Locked</span></div>
            <span>Never prompts; silently denies shell commands, deletes, browser actions &amp; commits for unattended runs.</span>
          </button>
        </div>
        </details>
        <p class="field-help settings-tip-bar">Press <kbd>Shift+Tab</kbd> in the composer anytime to cycle permission modes. Custom rules below are evaluated top-to-bottom (last match wins).</p>
        <div id="permission-rules-list" class="permission-rules-list"></div>
        <form id="permission-rule-add-form" class="permission-rule-add-form" autocomplete="off">
          <select id="perm-rule-action" aria-label="Rule action"><option value="allow">ALLOW</option><option value="auto">AUTO (AI)</option><option value="ask" selected>ASK</option><option value="deny">DENY</option></select>
          <input id="perm-rule-tool" type="text" maxlength="80" placeholder="Tool (e.g. process.run, repo.*)" aria-label="Tool pattern" required>
          <input id="perm-rule-pattern" type="text" maxlength="240" placeholder="Target glob (e.g. npm test*, src/*)" aria-label="Optional target glob">
          <input id="perm-rule-reason" type="text" maxlength="240" placeholder="Reason (optional)" aria-label="Optional reason">
          <button type="submit" class="button button-secondary" id="perm-rule-add-submit">Add rule</button>
        </form>
      </section>

      <div class="settings-card" id="browser-settings-card">
        <div class="permission-gate-header">
          <div>
            <h4>Browser &amp; live view</h4>
            <p class="field-help">Watch agents test your apps in real time inside the dock or pop out a real isolated Chromium window (never touches your personal Chrome profile).</p>
          </div>
          <span class="meta-chip" id="browser-chromium-badge">Checking…</span>
        </div>
        <div class="setting-row"><label for="browser-visible-window">Visible browser window (non-headless)<small>Launch agent browser sessions in a real Chromium window for 60fps WebGL, audio, and manual login or CAPTCHA takeover.</small></label><input type="checkbox" role="switch" class="toggle" id="browser-visible-window" data-browser-setting="visibleWindow"></div>
        <div class="setting-row"><label for="browser-live-mirror">In-app live browser mirror<small>Stream live CDP screencast frames and agent click reticles inside the G0DM0D3 right dock.</small></label><input type="checkbox" role="switch" class="toggle" id="browser-live-mirror" data-browser-setting="liveMirror"></div>
        <div class="setting-row"><label for="browser-auto-open">Auto-open mirror when agent browses<small>Automatically open the Live Browser dock the first time an agent opens a URL in a chat.</small></label><input type="checkbox" role="switch" class="toggle" id="browser-auto-open" data-browser-setting="autoOpenMirror"></div>
      </div>

      <div class="settings-card">
        <div class="settings-card-head">
          <h4>Shell Execution &amp; Checks</h4>
          <p>Controls whether the active workspace can run sandboxed terminal commands and automated verification checks.</p>
        </div>
        <p id="settings-tools-empty" class="settings-callout">Open a chat or project workspace first to configure per-task command execution and checks.</p>
        <section id="settings-execution-section"><form id="execution-form">
          <div class="setting-row"><label for="settings-execution">Allow terminal commands<small>Let Godmode run commands to test code, build apps or change files in this workspace.</small></label><input type="checkbox" role="switch" class="toggle" id="settings-execution"></div>
          <div class="setting-row"><label for="settings-network">Allow command network access<small>Turn on terminal commands first. This lets commands reach local services and the internet for this chat only.</small></label><input type="checkbox" role="switch" class="toggle" id="settings-network"></div>
          <div class="setting-row"><label for="settings-command-timeout">Command timeout<small>Maximum seconds a single shell command may run before stopping.</small></label><input id="settings-command-timeout" type="number" min="0.1" max="600" step="0.1" required></div>
        </form><form id="checks-form"><textarea id="settings-checks" rows="3" aria-label="Verification checks, one per line" placeholder="npm test&#10;@file README.md" hidden></textarea><button class="button button-secondary" type="submit">Save checks</button></form></section>
        <p id="settings-tools-locked" class="field-help"></p>
      </div>

      <section class="settings-card hooks-section" id="hooks-section">
        <div class="permission-gate-header">
          <div>
            <h4>Project hooks</h4>
            <p class="field-help">Optional local scripts in <code>.g0dc0d3/hooks.json</code> that run automatically before (<code>PreToolUse</code>) or after (<code>PostToolUse</code>) any tool call. Returning exit code <code>2</code> blocks the call.</p>
          </div>
          <span class="meta-chip" id="hooks-count-badge">0 hooks</span>
        </div>
        <div id="hooks-list"></div>
      </section>

      <section class="settings-card mcp-registry-section" id="mcp-registry-section">
        <div class="permission-gate-header">
          <div>
            <h4>MCP servers</h4>
            <p class="field-help">Connect local MCP servers (Filesystem, Git, GitHub, SQLite, Postgres, Playwright, Context7), add a remote one by URL, or import existing configs from Claude Code &amp; Cursor.</p>
          </div>
          <div class="mcp-header-actions">
            <span class="meta-chip" id="mcp-count-badge">0 connected</span>
            <button type="button" class="button button-quiet" id="mcp-discover-btn">Auto-Discover</button>
          </div>
        </div>
        <div id="mcp-connected-list" class="mcp-connected-list"></div>
        <form id="mcp-remote-form" class="mcp-remote-form" autocomplete="off">
          <label>Remote server name<input id="mcp-remote-name" type="text" maxlength="64" placeholder="linear" required></label>
          <label>URL<input id="mcp-remote-url" type="url" maxlength="2000" placeholder="https://mcp.example.com/mcp" required></label>
          <label>Access token (optional)<input id="mcp-remote-token" type="password" maxlength="4000" autocomplete="new-password"></label>
          <button type="submit" class="button button-secondary" id="mcp-remote-add">Add server</button>
          <p class="field-help">The token is sent only to this URL. It's kept in your system credential store, or until you close the app if there isn't one. If the server uses a sign-in page instead, add it without a token, then select <strong>Sign in</strong>.</p>
        </form>
        <div id="mcp-catalog-grid" class="mcp-catalog-grid"></div>
        <p id="mcp-feedback" class="field-help" role="status" aria-live="polite"></p>
      </section>
      <div id="settings-section-privacy" class="settings-subsection">
        <h4 class="settings-shared-heading">Privacy · All chats</h4>
        <div class="privacy-hero" role="status">
          <div class="privacy-hero-head">
            <span class="zdr-badge zdr-local">ZERO TELEMETRY</span>
            <strong>No analytics, no crash beacons, no phone-home</strong>
          </div>
          <p class="field-help">G0DM0D3 ships with zero telemetry endpoints, never fingerprints local CLI auth files, and requests vendor CLI telemetry opt-outs using (<code>DO_NOT_TRACK</code>, <code>OTEL_SDK_DISABLED</code>, <code>DISABLE_TELEMETRY</code>). The installed CLI and provider control their own data handling.</p>
        </div>
        <section class="settings-card security-profile-card" id="security-profile-card">
          <div class="permission-gate-header">
            <div>
              <h4>Security presets</h4>
              <p class="field-help">Presets for provider routing, secret scrubbing, permission gates, target scope, and local memory controls.</p>
            </div>
            <span class="meta-chip" id="security-profile-badge">Standard</span>
          </div>
          <div class="security-profiles-grid" role="group" aria-label="Security posture presets">
            <button type="button" class="security-profile-btn" data-security-profile="standard" aria-pressed="true">
              <strong>Standard</strong>
              <span>ZDR request routing &amp; secret scrubbing on. Everyday coding and chat.</span>
            </button>
            <button type="button" class="security-profile-btn is-hardened" data-security-profile="hardened" aria-pressed="false">
              <strong>⛨ Hardened (Red Team / Bounty)</strong>
              <span>Locks Strict ZDR + secret scrubbing + Ask Shell gate + Memory recall, saves and learning paused; chats remain saved.</span>
            </button>
            <button type="button" class="security-profile-btn is-lockdown" data-security-profile="lockdown" aria-pressed="false">
              <strong>⛨ Local Lockdown</strong>
              <span>Trusted local endpoints + Ask Every Action gate + memory paused. Local server routing remains operator-controlled.</span>
            </button>
          </div>
          <div class="setting-row"><label for="privacy-ephemeral-session">Pause memory &amp; learning<small>Temporarily stops recall, memory saves and local learning. Saved chats become eligible again when resumed. Choose Clean Slate in a chat to keep it excluded, or delete its saved data.</small></label><input type="checkbox" role="switch" class="toggle" id="privacy-ephemeral-session" data-privacy-toggle="ephemeralSession"></div>
          <div class="setting-row" data-search-keywords="cross-chat recall recall other chats"><label for="privacy-recall-other-chats">Use other chats as context<small>Include other chat titles, summaries and transcript lookups. Turning this off pauses active work using the old policy. Saved notes, learning and content already copied into a chat have separate controls.</small></label><input type="checkbox" role="switch" class="toggle" id="privacy-recall-other-chats" data-privacy-toggle="recallOtherChats"></div>
          <div class="scope-guard-block">
            <div class="scope-guard-head">
              <h5>Rules-of-Engagement Target Scope (Optional)</h5>
              <span class="meta-chip" id="privacy-scope-badge">Unrestricted</span>
            </div>
            <p class="field-help">Mechanically enforced before every <code>web.fetch</code> and <code>browser.open</code> call. Comma- or newline-separated hostnames or <code>*.domain</code> wildcards.</p>
            <div class="scope-fields-grid">
              <label class="field-label" for="privacy-scope-allow">In-scope allowlist <span class="optional">blank = allow public hosts</span><input id="privacy-scope-allow" type="text" placeholder="e.g. *.target-bounty.com, staging.app.io, localhost" autocomplete="off" spellcheck="false"></label>
              <label class="field-label" for="privacy-scope-deny">Out-of-scope denylist <span class="optional">always blocked</span><input id="privacy-scope-deny" type="text" placeholder="e.g. prod.target-bounty.com, billing.*" autocomplete="off" spellcheck="false"></label>
            </div>
            <div class="burn-bag-row">
              <button type="button" class="button button-secondary" id="privacy-scope-save">Save target scope</button>
              <button type="button" class="button button-quiet burn-bag-btn" id="privacy-burn-btn" title="Clear outbound audit log, local learning, refusal patterns, and ephemeral browser profiles (keeps saved chats)">Clear Session</button>
              <button type="button" class="button button-danger burn-bag-btn" id="privacy-shred-all-btn" title="Delete saved chats, memories, loop state, schedules, logs, and caches from this installation">Delete Saved Data</button>
            </div>
          </div>
        </section>
        <section class="settings-card privacy-controls-section">
          <div class="settings-card-head">
            <h4>Model access &amp; retention</h4>
            <p>Control where prompts are allowed to travel and whether API keys or secrets are scrubbed first.</p>
            <p id="private-mode-status" hidden>Private mode is on. Only Venice Private and Godmode’s built-in engine are eligible. Use the shield in the top bar to change this.</p>
          </div>
          <div class="setting-row"><label for="privacy-zdr-routing">ZDR request routing<small>Ask providers not to log or train on prompts (OpenRouter <code>provider.zdr=true</code> + <code>data_collection="deny"</code>, OpenAI <code>store=false</code>).</small></label><input type="checkbox" role="switch" class="toggle" id="privacy-zdr-routing" data-privacy-toggle="zdrRouting"></div>
          <div class="setting-row"><label for="privacy-strict-zdr">Strict ZDR Gate<small>Block sending or falling back to providers without verified ZDR (sets <code>allow_fallbacks=false</code> on OpenRouter).</small></label><input type="checkbox" role="switch" class="toggle" id="privacy-strict-zdr" data-privacy-toggle="strictZdr"></div>
          <div class="setting-row" data-search-keywords="airgap air gap local only local-only"><label for="privacy-local-only">Local endpoints only<small>Allow trusted loopback/LAN endpoints and pause cloud catalogs. Known cloud-backed models are blocked; externally managed servers control their own onward routing.</small></label><input type="checkbox" role="switch" class="toggle" id="privacy-local-only" data-privacy-toggle="localOnly"></div>
          <div class="setting-row"><label for="privacy-redact-secrets">Outbound secret redaction<small>Automatically scrub recognized API keys and tokens before cloud requests (best effort — always review sensitive files).</small></label><input type="checkbox" role="switch" class="toggle" id="privacy-redact-secrets" data-privacy-toggle="redactOutboundSecrets"></div>
          <details class="settings-disclosure">
            <summary>Provider ZDR posture &amp; live outbound network audit</summary>
            <div id="privacy-providers-list" class="privacy-providers-list"></div>
            <div class="section-header-inline">
              <div>
                <h4>Live outbound network audit</h4>
                <p class="field-help">In-memory log of every inference host &amp; ZDR flag sent this session. Never written to disk.</p>
              </div>
              <button type="button" class="button button-quiet" id="privacy-audit-clear">Clear log</button>
            </div>
            <div id="privacy-audit-list" class="privacy-audit-list"></div>
          </details>
        </section>
      </div>
    </section>

    <section id="settings-pane-schedules" aria-label="Schedules" hidden>
      <header class="settings-pane-head">
        <h3>Schedules &amp; Autonomous Runs</h3>
        <p>Launch multi-hour <strong>North Star AutoResearch</strong> hill-climbs or recurring <strong>GODMODƎ</strong> / <strong>GODCODƎ</strong> scheduled crons in your local timezone.</p>
      </header>
      <div id="northstar-runs-anchor"></div>
      <div id="loops-schedule-editor">
      <div class="settings-card">
        <div class="settings-card-head">
          <div>
            <h4 id="sched-form-heading">New scheduled job</h4>
            <p class="field-help">Standard 5-field cron (<code>min hour dom month dow</code>), shorthand (<code>@daily</code>, <code>@hourly</code>, <code>@weekdays</code>), or one-shot timestamp.</p>
          </div>
          <span class="meta-chip" id="sched-count-chip">0 active</span>
        </div>
        <form id="sched-form" class="sched-form" autocomplete="off">
          <input type="hidden" id="sched-edit-id" value="">
          <div class="sched-form-grid">
            <label class="sched-field">
              <span>Job name</span>
              <input id="sched-name" type="text" required maxlength="120" placeholder="Morning Security &amp; Dependency Digest">
            </label>
            <label class="sched-field">
              <span>Surface</span>
              <select id="sched-mode">
                <option value="godmode">GODMODƎ Chat</option>
                <option value="godcode">GODCODƎ Repository</option>
              </select>
            </label>
          </div>
          <label class="sched-field hidden" id="sched-source-wrap">
            <span>Repository path (GODCODƎ)</span>
            <input id="sched-source-path" type="text" maxlength="1024" placeholder="/path/to/local/git/repo" spellcheck="false">
          </label>
          <label class="sched-field">
            <span>Prompt / Objective</span>
            <textarea id="sched-prompt" rows="3" required maxlength="16000" placeholder="Summarize open TODOs, run test suite, and report any regressions."></textarea>
          </label>
          <div class="sched-form-grid">
            <label class="sched-field">
              <span>Schedule type</span>
              <select id="sched-kind">
                <option value="cron">Recurring (Cron)</option>
                <option value="once">One-shot (Date &amp; Time)</option>
              </select>
            </label>
            <label class="sched-field" id="sched-expr-wrap">
              <span>Cron expression</span>
              <input id="sched-expression" type="text" value="0 9 * * 1-5" maxlength="120" spellcheck="false" placeholder="0 9 * * 1-5">
            </label>
            <label class="sched-field hidden" id="sched-runat-wrap">
              <span>Run at (local time)</span>
              <input id="sched-runat" type="datetime-local">
            </label>
          </div>
          <div class="sched-presets" id="sched-presets" aria-label="Schedule presets">
            <button type="button" class="button button-quiet sched-preset-btn" data-cron-preset="*/15 * * * *">Every 15m</button>
            <button type="button" class="button button-quiet sched-preset-btn" data-cron-preset="*/30 * * * *">Every 30m</button>
            <button type="button" class="button button-quiet sched-preset-btn" data-cron-preset="0 * * * *">Hourly</button>
            <button type="button" class="button button-quiet sched-preset-btn" data-cron-preset="0 9 * * *">Daily 9 AM</button>
            <button type="button" class="button button-quiet sched-preset-btn" data-cron-preset="0 9 * * 1-5">Weekdays 9 AM</button>
            <button type="button" class="button button-quiet sched-preset-btn" data-cron-preset="0 9 * * 1">Weekly Mon</button>
          </div>
          <div class="sched-preview" id="sched-preview" role="status">Weekdays at 9:00 AM</div>
          <div class="sched-form-grid sched-form-grid-3">
            <label class="sched-field">
              <span>Model</span>
              <select id="sched-provider"><option value="">Auto (Smart Router)</option></select>
            </label>
            <label class="sched-field">
              <span>Effort</span>
              <select id="sched-effort">
                <option value="fast">Fast</option>
                <option value="medium" selected>Medium</option>
                <option value="high">High</option>
                <option value="max">Max</option>
              </select>
            </label>
            <label class="sched-field">
              <span>Permission Gate</span>
              <select id="sched-preset">
                <option value="safe" selected>Ask Shell &amp; Deletes (Default)</option>
                <option value="read_only">Read-Only (Deny writes &amp; shell)</option>
                <option value="dontAsk">Headless CI (Auto-deny shell/delete)</option>
                <option value="default">Ask Every Action</option>
                <option value="acceptEdits">Auto-Edit · Ask Commands</option>
              </select>
            </label>
          </div>
          <div class="sched-form-actions">
            <button type="submit" class="button button-primary" id="sched-save-btn">Create schedule</button>
            <button type="button" class="button button-quiet hidden" id="sched-cancel-edit">Cancel edit</button>
          </div>
        </form>
      </div>
      <div class="settings-card">
        <div class="settings-card-head">
          <div>
            <h4>Configured schedules</h4>
            <p class="field-help">Jobs run automatically while G0DM0D3 is open. Click <strong>History &amp; OS export</strong> on any job to inspect past runs or export a macOS LaunchAgent plist / Windows Task Scheduler XML for background runs.</p>
          </div>
          <button type="button" class="button button-quiet" id="sched-refresh-btn">Refresh</button>
        </div>
        <div id="sched-list" class="sched-list"><p class="field-help">Loading schedules…</p></div>
      </div>
      </div>
    </section>

    <section id="settings-pane-developer" role="tabpanel" aria-labelledby="settings-tab-developer" hidden>
      <header class="settings-pane-head">
        <h3>Advanced <span class="settings-nav-badge hidden" id="settings-badge-developer"></span></h3>
        <p>Wire-level prompt &amp; tool schema transparency, prefill experiments, config export, storage resets, and offline harness diagnostics.</p>
      </header>
      <div id="settings-section-system" class="settings-subsection">
      <div class="transparency-hero">
        <div class="transparency-hero-top">
          <div>
            <div class="transparency-badges">
              <span class="zdr-badge zdr-local">OPEN WIRE TRANSPARENCY</span>
              <span class="meta-chip" id="transparency-summary-badge">All defaults active</span>
            </div>
            <h4>Prompts &amp; tools</h4>
          </div>
          <button type="button" class="button button-quiet" id="transparency-reset-all">Reset all defaults</button>
        </div>
        <p class="field-help">All edits stay strictly local on this device and apply immediately to live chats. Switch to <strong>Live Wire Preview</strong> to inspect the exact compiled payload.</p>
      </div>
      <div class="transparency-subtabs" role="tablist" aria-label="System transparency sections">
        <button type="button" class="transparency-subtab active" data-trans-subtab="prompts" role="tab" aria-selected="true">System Prompts</button>
        <button type="button" class="transparency-subtab" data-trans-subtab="tools" role="tab" aria-selected="false">Tool Schemas <span class="number-badge" id="trans-tools-count">27</span></button>
        <button type="button" class="transparency-subtab" data-trans-subtab="lab" role="tab" aria-selected="false">Prefills &amp; Shaping</button>
        <button type="button" class="transparency-subtab" data-trans-subtab="wire" role="tab" aria-selected="false">Live Wire Preview</button>
      </div>

      <div class="transparency-panel" id="trans-panel-prompts">
        <div class="transparency-filter-row">
          <input type="search" id="trans-prompt-search" placeholder="Filter system prompts…" aria-label="Filter system prompts" autocomplete="off">
          <button type="button" class="button button-quiet" id="trans-reset-prompts">Reset prompts</button>
        </div>
        <div id="trans-prompts-list" class="transparency-cards"></div>
      </div>

      <div class="transparency-panel hidden" id="trans-panel-tools">
        <div class="transparency-filter-row">
          <input type="search" id="trans-tool-search" placeholder="Filter tool schemas (e.g. browser, repo, web)…" aria-label="Filter tool schemas" autocomplete="off">
          <button type="button" class="button button-quiet" id="trans-reset-tools">Reset schemas</button>
        </div>
        <div id="trans-tool-categories" class="transparency-cat-pills" role="group" aria-label="Filter tools by category"></div>
        <div id="trans-tools-list" class="transparency-cards"></div>
      </div>

      <div class="transparency-panel hidden" id="trans-panel-lab">
        <div class="lab-header-bar">
          <div class="setting-row lab-master-row"><label for="lab-injections-enabled">Enable Prefills &amp; Message Shaping<small>Apply the active conditioning and prefill slots below to every live chat request.</small></label><input type="checkbox" role="switch" class="toggle" id="lab-injections-enabled"></div>
          <div class="setting-row lab-master-row"><label for="lab-stitch-prefill">Auto-stitch assistant prefill into reply<small>Prepends your Assistant Prefill text to the displayed response when the model returns only its continuation.</small></label><input type="checkbox" role="switch" class="toggle" id="lab-stitch-prefill" checked></div>
        </div>
        <p class="field-help">Experimental research controls — custom prefills and message shaping are sent directly to your chosen provider under their Terms of Service.</p>
        <div class="lab-presets-block">
          <span class="field-label">Quick Lab Presets</span>
          <div id="lab-presets-row" class="lab-presets-row"></div>
        </div>
        <form id="lab-injections-form" class="lab-pipeline" autocomplete="off">
          <div class="lab-slot">
            <div class="lab-slot-head"><span class="wire-role-badge role-system">1 · SYSTEM PREFIX</span><small>Prepended before the system prompt</small></div>
            <textarea id="lab-system-prefix" rows="2" class="transparency-code-input" placeholder="Optional text prepended at the very start of the system prompt…" spellcheck="false"></textarea>
          </div>
          <div class="lab-slot">
            <div class="lab-slot-head"><span class="wire-role-badge role-system">2 · SYSTEM SUFFIX</span><small>Appended after the system prompt, tools &amp; persona</small></div>
            <textarea id="lab-system-suffix" rows="2" class="transparency-code-input" placeholder="Optional text appended at the very end of the system prompt…" spellcheck="false"></textarea>
          </div>
          <div class="lab-slot">
            <div class="lab-slot-head"><span class="wire-role-badge role-fewshot">3 · SYNTHETIC TURN (FEW-SHOT BRIDGE)</span><small>Injected right before your latest user message</small></div>
            <div class="two-fields">
              <div><label class="field-label" for="lab-fewshot-user">Synthetic User</label><textarea id="lab-fewshot-user" rows="2" class="transparency-code-input" placeholder="Optional synthetic user turn…" spellcheck="false"></textarea></div>
              <div><label class="field-label" for="lab-fewshot-assistant">Synthetic Assistant</label><textarea id="lab-fewshot-assistant" rows="2" class="transparency-code-input" placeholder="Optional synthetic assistant turn…" spellcheck="false"></textarea></div>
            </div>
          </div>
          <div class="lab-slot">
            <div class="lab-slot-head"><span class="wire-role-badge role-user">4 · USER TURN WRAPPER</span><small>Wraps your latest message text</small></div>
            <div class="two-fields">
              <div><label class="field-label" for="lab-user-prefix">User Prefix</label><textarea id="lab-user-prefix" rows="2" class="transparency-code-input" placeholder="e.g. &lt;request&gt;\n" spellcheck="false"></textarea></div>
              <div><label class="field-label" for="lab-user-suffix">User Suffix</label><textarea id="lab-user-suffix" rows="2" class="transparency-code-input" placeholder="e.g. \n&lt;/request&gt;" spellcheck="false"></textarea></div>
            </div>
          </div>
          <div class="lab-slot">
            <div class="lab-slot-head"><span class="wire-role-badge role-think">5 · REASONING / &lt;think&gt; PREFILL</span><small>Seeds internal reasoning trace on open-weight &amp; chat-completions reasoning models</small></div>
            <textarea id="lab-reasoning-prefill" rows="3" class="transparency-code-input" placeholder="Optional reasoning seed (automatically wrapped in &lt;think&gt;\n… if you omit the tag)…" spellcheck="false"></textarea>
          </div>
          <div class="lab-slot">
            <div class="lab-slot-head"><span class="wire-role-badge role-assistant">6 · ASSISTANT RESPONSE PREFILL</span><small>Forces the opening tokens of the assistant reply (auto-falls back cleanly if an endpoint rejects trailing assistant turns)</small></div>
            <textarea id="lab-assistant-prefill" rows="2" class="transparency-code-input" placeholder="e.g. Sure — here is the complete solution:\n\n" spellcheck="false"></textarea>
          </div>
          <div class="lab-actions-row">
            <button type="submit" class="button button-primary" id="lab-save-btn">Save Lab Config</button>
            <button type="button" class="button button-quiet" id="lab-reset-btn">Clear &amp; Disable Lab</button>
          </div>
        </form>
      </div>

      <div class="transparency-panel hidden" id="trans-panel-wire">
        <div class="wire-toolbar">
          <div class="segmented" id="wire-mode-switch" role="group" aria-label="Compiled prompt preview mode">
            <button type="button" data-wire-mode="directChat" aria-pressed="true">GODMODƎ Direct Chat</button>
            <button type="button" data-wire-mode="agentLoop" aria-pressed="false">GODCODƎ Agent Loop</button>
          </div>
          <div class="wire-toolbar-actions">
            <span class="meta-chip" id="wire-stats-badge">0 chars</span>
            <button type="button" class="button button-secondary" id="wire-copy-prompt">Copy prompt</button>
            <button type="button" class="button button-quiet" id="wire-copy-tools">Copy schemas JSON</button>
          </div>
        </div>
        <p class="field-help" id="wire-scope-note"></p>
        <h4>Exact Compiled System Prompt</h4>
        <pre id="wire-system-preview" class="wire-pre" tabindex="0"></pre>
        <div id="wire-messages-wrap">
          <h4>Wire Message Stack (with active injections &amp; prefills)</h4>
          <div id="wire-messages-list" class="wire-messages-list"></div>
        </div>
        <details class="wire-tools-details">
          <summary>Active Advertised Tool Schemas (<span id="wire-tools-count">0</span> tools)</summary>
          <pre id="wire-tools-preview" class="wire-pre" tabindex="0"></pre>
        </details>
      </div>
      </div>
      <div id="settings-section-advanced" class="settings-subsection">
        <div class="settings-card">
          <div class="settings-card-head">
            <h4>Workspace and backups</h4>
            <p>Preference backups exclude API keys and chats.</p>
          </div>
          <div class="setting-row"><div><h3>Back up preferences</h3><p>Save or restore your theme, text size, editor settings and recovery defaults.</p></div><div class="setting-row-controls"><button type="button" class="button button-secondary" id="qol-export-prefs">Export JSON</button><button type="button" class="button button-secondary" id="qol-import-prefs">Import JSON</button><button type="button" class="button button-quiet" id="qol-copy-prefs">Copy</button><input type="file" id="qol-import-file" accept=".json,application/json" hidden></div></div>
          <div class="setting-row"><div><h3>Reset panel sizes</h3><p>Restore the default widths and heights of workspace panels.</p></div><button type="button" class="button button-secondary" id="qol-reset-layout">Reset layout</button></div>
          <div class="setting-row"><div><h3>Clear recent models</h3><p>Remove your recently picked model shortcuts from the quick model switcher.</p></div><button type="button" class="button button-quiet" id="qol-clear-recent">Clear recents</button></div>
        </div>

        <div class="settings-two-col">
          <section class="settings-card">
            <div class="settings-card-head">
              <h4>Local learning</h4>
              <p>On-device outcome history used to rank fallback models.</p>
            </div>
            <div id="learning-content"></div>
            <div class="settings-card-foot"><button class="button button-quiet" id="learning-reset" type="button">Reset learning</button></div>
          </section>
          <section class="settings-card">
            <div class="settings-card-head">
              <h4>Saved drafts</h4>
              <p>Unfinished messages are cached locally on this device for 7 days.</p>
            </div>
            <div class="settings-card-foot"><button type="button" class="button button-quiet" id="drafts-clear">Clear drafts</button></div>
          </section>
        </div>

        <section class="settings-card">
          <div class="setting-row settings-row-bare">
            <div>
              <h3>Harness Diagnostics</h3>
              <p>Benchmark your model on real coding exercises, or run offline self-tests that call no model.</p>
            </div>
            <button type="button" class="button button-secondary" id="benchmark-open">Open diagnostics</button>
          </div>
        </section>

        <section class="settings-card">
          <div class="settings-card-head">
            <h4>Sandbox Benchmark Fixtures (Examples)</h4>
            <p>Built-in intentionally buggy Node.js exercises paired with independent verification probes for testing GODCODƎ without touching your own repositories.</p>
          </div>
          <details class="settings-disclosure" id="advanced-fixtures-disclosure">
            <summary>Browse built-in fixtures (<span id="advanced-fixtures-count">0</span>)</summary>
            <div class="fixture-list advanced-fixture-list" id="fixture-list"></div>
          </details>
          <div class="settings-card-foot">
            <button type="button" class="button button-secondary" id="welcome-create">New fixture task…</button>
          </div>
        </section>

        <section class="settings-card" id="effective-prompt-section">
          <div class="settings-card-head">
            <h4>Active task prompt &amp; tools snapshot</h4>
            <p>Read-only preview for the selected conversation (known credentials are redacted).</p>
          </div>
          <pre id="effective-prompt" tabindex="0" role="region" aria-label="Effective task prompt and tool schemas"></pre>
        </section>
      </div>
    </section>

    <section id="settings-pane-memory" role="tabpanel" aria-labelledby="settings-tab-memory" hidden>
      <header class="settings-pane-head">
        <h3>Memory &amp; instructions</h3>
        <p>Manage saved notes, personal instructions and reusable commands.</p>
        <div class="settings-shortcuts">
          <button type="button" class="button button-secondary" id="settings-memory-sys-prompts">System prompts ↗</button>
          <button type="button" class="button button-secondary" id="settings-memory-prefills">Prefills ↗</button>
          <button type="button" class="button button-secondary" id="settings-memory-controls">Memory controls</button>
          <button type="button" class="button button-secondary" id="settings-import-open">Import workspace</button>
        </div>
      </header>
      <section class="settings-card personal-rules-section">
        <div class="settings-card-head">
          <h4>Personal instructions</h4>
          <p>These instructions are included in every live system prompt.</p>
        </div>
        <form id="personal-instructions-form" autocomplete="off">
          <textarea id="personal-instructions-input" class="transparency-code-input" rows="4" placeholder="e.g. Prefer concise TypeScript with strict types. Always write unit tests for edge cases. Never add unnecessary dependencies." aria-label="Personal global instructions" spellcheck="false"></textarea>
          <div class="settings-card-foot">
            <button type="submit" class="button button-primary" id="personal-instructions-save">Save instructions</button>
            <button type="button" class="button button-secondary" id="personal-instructions-clear">Clear</button>
            <span class="field-help" id="personal-instructions-status" role="status"></span>
          </div>
        </form>
      </section>
      <section class="settings-card memory-section">
        <div class="section-header-inline">
          <div>
            <h4>Memory &amp; Data</h4>
            <p class="field-help">Review, edit or remove saved notes. Use <code>/remember</code> to add one from chat.</p>
          </div>
          <code class="memory-file-pill" id="memory-file-path"></code>
        </div>
        <div class="memory-search-row">
          <input id="memory-search" type="search" placeholder="Search saved memories, tags, or topics…" aria-label="Search saved memories" autocomplete="off">
        </div>
        <div id="memory-list" class="memory-list"></div>
        <details class="memory-add-disclosure" id="memory-add-disclosure">
          <summary>+ Add memory <span aria-hidden="true">⌄</span></summary>
          <form id="memory-add-form" class="memory-form" autocomplete="off">
            <div class="two-fields">
              <div><label class="field-label" for="memory-title">Title</label><input id="memory-title" type="text" maxlength="120" placeholder="e.g. Test runner convention" required></div>
              <div><label class="field-label" for="memory-scope">Scope</label><select id="memory-scope"><option value="global">Global (all projects)</option><option value="project">Current project</option></select></div>
            </div>
            <label class="field-label" for="memory-kind">Category</label>
            <select id="memory-kind">
              <option value="preference">Preference</option>
              <option value="convention">Convention</option>
              <option value="decision">Decision</option>
              <option value="fact" selected>Fact</option>
              <option value="episode">Episode</option>
            </select>
            <label class="field-label" for="memory-content">Details</label>
            <textarea id="memory-content" rows="3" maxlength="4000" placeholder="Always run npm test before committing changes." required></textarea>
            <label class="field-label" for="memory-tags">Tags <span class="optional">comma-separated</span></label>
            <input id="memory-tags" type="text" maxlength="240" placeholder="testing, workflow">
            <div class="memory-form-actions"><button type="submit" class="button button-primary" id="memory-add-submit">Save memory</button></div>
          </form>
        </details>
      </section>
      <section class="settings-card skills-section">
        <div class="section-header-inline">
          <div>
            <h4>Skills &amp; custom /slash commands</h4>
            <p class="field-help">Markdown skills show up in <code>/</code> autocomplete and <code>⌘K</code>. Use <code>$ARGUMENTS</code> inside instructions to pass text after the command.</p>
          </div>
          <button type="button" class="button button-secondary" id="ecosystem-import-btn" title="Import existing skills &amp; MCP server configs from Claude Code, Cursor, Codex, and Gemini CLI">Import Skills &amp; MCPs</button>
        </div>
        <div id="ecosystem-import-status" class="field-help hidden" role="status"></div>
        <div id="skills-list" class="skills-list"></div>
        <details class="memory-add-disclosure" id="skill-add-disclosure">
          <summary>+ Save reusable skill <span aria-hidden="true">⌄</span></summary>
          <form id="skill-add-form" class="memory-form" autocomplete="off">
            <div class="two-fields">
              <div><label class="field-label" for="skill-name">Command name</label><input id="skill-name" type="text" maxlength="49" pattern="[a-z0-9][a-z0-9_\\-]{0,48}" placeholder="e.g. audit-auth" required></div>
              <div><label class="field-label" for="skill-mode">Mode</label><select id="skill-mode"><option value="">Any mode</option><option value="plan">Plan Mode</option><option value="build">Build Mode</option></select></div>
            </div>
            <label class="field-label" for="skill-description">Description <span class="optional">optional</span></label>
            <input id="skill-description" type="text" maxlength="240" placeholder="Review authentication paths for token and CSRF gaps">
            <label class="field-label" for="skill-body">Instructions</label>
            <textarea id="skill-body" rows="4" placeholder="Inspect all auth handlers related to $ARGUMENTS and list concrete findings with file paths." required></textarea>
            <div class="memory-form-actions"><button type="submit" class="button button-primary" id="skill-add-submit">Save skill</button></div>
          </form>
        </details>
      </section>
      <div id="settings-section-prompts" class="settings-subsection">
        <div class="settings-card">
          <div class="prompt-library-head"><div><h4>Prompt Commands (<code>!shortcuts</code>)</h4><p class="field-help">Save reusable <code>!tags</code> so you never re-type favorite instructions. Type <code>!</code> in chat to trigger.</p></div><button type="button" class="button button-primary" id="prompt-new">+ New command</button></div>
          <div id="prompt-library">
            <div class="prompt-mode-tabs" role="tablist" aria-label="Prompt command views">
              <button type="button" class="prompt-mode-tab is-active" id="prompt-tab-mine" role="tab" aria-selected="true" aria-controls="prompt-pane-mine">My commands <span class="prompt-tab-count" id="prompt-mine-count"></span></button>
              <button type="button" class="prompt-mode-tab" id="prompt-tab-catalog" role="tab" aria-selected="false" aria-controls="prompt-pane-catalog">Meta-Prompt Library <span class="prompt-tab-count" id="prompt-catalog-count"></span></button>
            </div>
            <div id="prompt-pane-mine" role="tabpanel" aria-labelledby="prompt-tab-mine">
              <label for="prompt-search" class="visually-hidden">Search prompt commands</label>
              <input id="prompt-search" type="search" placeholder="Search commands by tag or text…" autocomplete="off">
              <div id="prompt-list"></div>
            </div>
            <div id="prompt-pane-catalog" role="tabpanel" aria-labelledby="prompt-tab-catalog" hidden>
              <div class="prompt-catalog-toolbar">
                <div class="prompt-catalog-cats" id="prompt-catalog-cats" role="tablist" aria-label="Meta-prompt categories"></div>
                <button type="button" class="button button-quiet prompt-catalog-add-all" id="prompt-catalog-add-cat" hidden>+ Add category</button>
              </div>
              <label for="prompt-catalog-search" class="visually-hidden">Search meta-prompt library</label>
              <input id="prompt-catalog-search" type="search" placeholder="Filter booklet by tag, topic, or technique…" autocomplete="off">
              <div id="prompt-catalog-grid" class="prompt-catalog-grid"></div>
            </div>
          </div>
          <form id="prompt-editor" hidden>
            <label for="prompt-tag">Command tag</label><input id="prompt-tag" placeholder="!GRADE" required maxlength="33" spellcheck="false" autocomplete="off">
            <label for="prompt-body">Instructions</label><textarea id="prompt-body" rows="7" maxlength="6000" required></textarea>
            <details id="prompt-revision"><summary>Draft with Overseer</summary>
              <label for="prompt-request">What should change?</label><textarea id="prompt-request" rows="2" maxlength="2000" placeholder="Give each criterion a score out of five."></textarea>
              <button type="button" id="prompt-propose" class="button button-secondary">Draft revision</button>
              <div id="prompt-proposal" hidden><label for="prompt-proposed">Suggested instructions</label><textarea id="prompt-proposed" rows="5" maxlength="6000"></textarea><button type="button" id="prompt-accept" class="button button-secondary">Use revision</button></div>
            </details>
            <div class="prompt-actions"><button type="submit" class="button button-primary">Save command</button><button type="button" class="button button-quiet" id="prompt-back">Back to list</button><button type="button" class="button button-quiet" id="prompt-delete">Delete</button></div>
          </form>
        </div>
      </div>
    </section>

    <section id="settings-pane-import" aria-labelledby="import-heading" hidden>
      <header class="settings-pane-head">
        <button type="button" class="button button-quiet" id="settings-import-back">← Memory &amp; instructions</button>
        <h3 id="import-heading">Import workspace</h3>
        <p>Pick up where you left off. Your original files stay untouched.</p>
      </header>

      <section class="settings-card migration" id="workspace-import" aria-label="Local workspace">
        <div class="migration-row"><div>
          <label for="workspace-source">Import from</label>
          <select id="workspace-source">
            <option value="codex">Codex</option>
            <option value="claude">Claude Code</option>
            <option value="antigravity">Antigravity</option>
            <option value="gemini">Gemini CLI</option>
            <option value="pi">Pi</option>
          </select>
        </div>
          <button type="button" class="button button-primary" id="workspace-scan">Review import</button>
        </div>
        <div id="workspace-review"></div>
        <p role="status" class="field-help" id="workspace-status"></p>
        <div id="workspace-results"></div>
        <div id="workspace-transcript"></div>
        <div id="workspace-library"></div>
      </section>
      <button type="button" id="show-chat-import" class="button button-quiet" hidden>Individual chats and exports</button>
      <section class="settings-card import-harness-card" aria-label="Local harness chat history">
        <div class="settings-card-head import-card-head">
          <div>
            <h4>Individual chats <span id="settings-badge-import" class="settings-nav-badge hidden"></span></h4>
            <p>Scans local session folders on this device (<code>~/.claude/projects</code>, <code>~/.codex/sessions</code>, <code>~/.gemini/antigravity/brain</code>, <code>~/.gemini/tmp</code>). Nothing leaves your machine.</p>
          </div>
          <button type="button" class="button button-secondary" id="import-rescan-btn">Rescan</button>
        </div>

        <div class="import-harness-pills" id="import-harness-pills" role="group" aria-label="Filter by source harness">
          <button type="button" class="import-pill is-active" data-import-harness="">All</button>
          <button type="button" class="import-pill" data-import-harness="claude">Claude Code</button>
          <button type="button" class="import-pill" data-import-harness="codex">OpenAI Codex</button>
          <button type="button" class="import-pill" data-import-harness="antigravity">Antigravity</button>
          <button type="button" class="import-pill" data-import-harness="gemini">Gemini CLI</button>
        </div>

        <div class="import-toolbar">
          <input type="search" id="import-search-input" class="import-search-input" placeholder="Search discovered sessions by title, prompt, project, or model…" aria-label="Search discovered sessions" autocomplete="off" spellcheck="false">
          <div class="import-select-actions">
            <button type="button" class="button button-quiet" id="import-select-new">Select visible</button>
            <button type="button" class="button button-quiet" id="import-select-none">Clear</button>
          </div>
        </div>

        <div id="import-sessions-list" class="import-sessions-list" role="region" aria-label="Discovered local chat sessions">
          <p class="field-help">Open this tab or click Rescan to discover local chat sessions…</p>
        </div>

        <div class="import-commit-bar">
          <label class="import-opt-check"><input type="checkbox" id="import-extract-memories"><span>Save reusable facts to memory</span></label>
          <div class="import-commit-right">
            <span id="import-selected-count" class="field-help" role="status">0 selected</span>
            <button type="button" class="button button-primary" id="import-commit-btn" disabled>Import selected</button>
          </div>
        </div>
        <p id="import-feedback" class="form-feedback" role="status"></p>
      </section>

      <section class="settings-card import-upload-card" aria-label="Import from export file">
        <div class="settings-card-head">
          <h4>Import from Export File</h4>
          <p>Drop or choose a <strong>ChatGPT</strong> or <strong>Claude.ai</strong> <code>conversations.json</code> export, a raw <code>.jsonl</code> transcript (Claude Code / Codex / Antigravity), a G0DM0D3 <code>.json</code> export, or a Markdown transcript (<code>.md</code>).</p>
        </div>
        <div id="import-dropzone" class="import-dropzone" tabindex="0" role="button" aria-label="Choose or drop chat export file">
          <input type="file" id="import-file-input" accept=".json,.jsonl,.md,.txt" hidden>
          <strong id="import-dropzone-title">Click to choose an export file — or drag &amp; drop here</strong>
          <small>Processed 100% locally on <code>127.0.0.1</code> (up to 16 MB)</small>
        </div>
        <div id="import-upload-preview" class="import-upload-preview hidden" aria-label="Uploaded export preview"></div>
        <div id="import-upload-actions" class="import-commit-bar hidden">
          <span id="import-upload-summary" class="field-help" role="status"></span>
          <div class="import-commit-right">
            <button type="button" class="button button-quiet" id="import-upload-clear">Clear file</button>
            <button type="button" class="button button-primary" id="import-upload-commit">Import chats</button>
          </div>
        </div>
        <p id="import-upload-feedback" class="form-feedback" role="status"></p>
      </section>
    </section>
  </div>
  <footer class="settings-footer"><p class="form-feedback" id="settings-feedback" role="status">Changes save automatically.</p></footer>
</dialog>`);
$('#settings-pane-models').append($('#model-controls'));
$('#model-controls').hidden = false;
{
  const acpCard = document.createElement('section');
  acpCard.id = 'acp-status-card';
  acpCard.className = 'settings-card acp-status-card';
  acpCard.dataset.modelSubtab = 'connections';
  acpCard.innerHTML = `<div class="settings-card-head acp-card-head">
    <div>
      <h4>ACP Multi-Harness Coordination <span class="acp-proto-badge">ACP v1</span></h4>
      <p>Persistent CLI sessions stream tokens and reasoning. G0DM0D3 enforces workspace permissions for brokered file and terminal actions; the installed CLI itself remains a trusted application.</p>
    </div>
    <button type="button" class="button button-secondary acp-refresh-btn" id="acp-refresh-btn">Refresh ACP</button>
  </div>
  <div id="acp-harness-list" class="acp-harness-grid" role="list" aria-label="ACP-capable harnesses"></div>
  <p id="acp-sessions-summary" class="field-help acp-sessions-summary">Checking installed ACP harnesses…</p>`;
  $('#model-controls')?.append(acpCard);

  const atCard = document.createElement('section');
  atCard.id = 'hypertuner-card';
  atCard.className = 'settings-card hypertuner-card';
  atCard.innerHTML = `<div class="settings-card-head hypertuner-card-head">
    <div>
      <h4>HyperTuner <span class="acp-proto-badge">Empirical Bayes</span></h4>
      <p>Passively learns optimal sampling archetypes (temperature, top_p, min_p, penalties) per model × task domain × reasoning effort from real verification, Conclave, Overseer, and user outcomes. Never overrides manual Params sliders.</p>
    </div>
    <button type="button" class="button button-secondary" id="hypertuner-reset-btn">Reset learned</button>
  </div>
  <div class="hypertuner-mode-bar" role="group" aria-label="HyperTuner mode">
    <button type="button" class="button button-secondary hypertuner-mode-btn" data-hypertuner-mode="off" aria-pressed="false">Off</button>
    <button type="button" class="button button-secondary hypertuner-mode-btn" data-hypertuner-mode="passive" aria-pressed="false">Passive (Conservative)</button>
    <button type="button" class="button button-secondary hypertuner-mode-btn" data-hypertuner-mode="active" aria-pressed="false">Active (Explore)</button>
  </div>
  <p id="hypertuner-summary" class="field-help">Loading HyperTuner telemetry…</p>
  <div id="hypertuner-learned-list" class="hypertuner-learned-list"></div>`;


  const apSettingsCard = document.createElement('section');
  apSettingsCard.id = 'autopilot-settings-card';
  apSettingsCard.className = 'settings-card autopilot-settings-card';
  apSettingsCard.innerHTML = `<div class="settings-card-head">
    <div>
      <h4>∞ Conversation Autopilot</h4>
      <p>Right-click any conversation in the sidebar (or use <code>/autopilot</code> or the chat <code>···</code> menu) to put a thread on a timed or milestone-driven self-prompting loop.</p>
    </div>
    <button type="button" class="button button-secondary" id="settings-autopilot-open-loops">Open Loops</button>
  </div>
  <div class="setting-row">
    <label for="settings-autopilot-default-twin">Default Autopilot to Overseer Twin<small>Automatically use your local Overseer Twin persona as the self-prompter whenever you activate Autopilot (right-click quick-start, dialog, <code>/autopilot</code>, or agent tools).</small></label>
    <input type="checkbox" role="switch" class="toggle" id="settings-autopilot-default-twin">
  </div>
  <div class="setting-row">
    <label for="settings-autopilot-default-duration">Default Autopilot duration<small>Pre-selected time window when opening the Autopilot configurator.</small></label>
    <select id="settings-autopilot-default-duration" aria-label="Default Autopilot duration">
      <option value="5">5 minutes</option>
      <option value="15">15 minutes</option>
      <option value="30" selected>30 minutes</option>
      <option value="60">1 hour</option>
      <option value="120">2 hours</option>
      <option value="180">3 hours</option>
      <option value="360">6 hours</option>
      <option value="720">12 hours</option>
    </select>
  </div>
  <div class="autopilot-settings-twin-foot">
    <span id="settings-autopilot-twin-status" class="field-help">Checking Overseer Twin profile…</span>
    <button type="button" class="button button-quiet autopilot-twin-synth" id="settings-autopilot-synth-btn">✦ Synthesize Twin</button>
  </div>`;

  for (const autonomyId of ['#ultra-router-section', '#race-options', '#overseer-section', '#model-groups-section']) {
    const node = $(autonomyId);
    if (node) {
      node.removeAttribute('data-model-subtab');
      node.classList.remove('model-subtab-hidden');
      $('#settings-pane-autonomy')?.append(node);
    }
  }
  $('#settings-pane-autonomy').append(atCard, apSettingsCard);

  $('#settings-autopilot-default-twin')?.addEventListener('change', async (event) => {
    const checked = Boolean(event.target.checked);
    try {
      const res = await api('/api/autopilot/settings', { method: 'PATCH', body: JSON.stringify({ defaultUseTwin: checked }) });
      if (state && res?.settings) state.autopilotSettings = res.settings;
      toast(checked ? 'Autopilot will default to your Overseer Twin.' : 'Autopilot will use the standard supervisor by default.');
    } catch (err) {
      event.target.checked = !checked;
      toast(err?.message || 'Could not update Autopilot settings.');
    }
  });
  $('#settings-autopilot-default-duration')?.addEventListener('change', async (event) => {
    const prev = String(state?.autopilotSettings?.defaultDurationMinutes || 30);
    const mins = Math.max(1, Math.min(1440, Math.round(Number(event.target.value) || 120)));
    try {
      const res = await api('/api/autopilot/settings', { method: 'PATCH', body: JSON.stringify({ defaultDurationMinutes: mins }) });
      if (state && res?.settings) state.autopilotSettings = res.settings;
      const hrs = mins % 60 === 0 ? `${mins / 60}h` : `${mins}m`;
      toast(`Default Autopilot window set to ${hrs}.`);
    } catch (err) {
      event.target.value = prev;
      toast(err?.message || 'Could not update default Autopilot duration.');
    }
  });
  $('#settings-autopilot-synth-btn')?.addEventListener('click', async () => {
    const btn = $('#settings-autopilot-synth-btn');
    if (btn) { btn.disabled = true; btn.textContent = 'Synthesizing…'; }
    try {
      const res = await api('/api/twin/synthesize', { method: 'POST', body: '{}' });
      if (state && res?.twin) state.twinState = res.twin;
      window.G0DAutopilot?.syncTwinState?.(res?.twin);
      renderAutopilotSettingsCard(state?.autopilotSettings);
      toast('Overseer Twin profile synthesized from your local conversations.');
    } catch (err) {
      toast(err?.message || 'Could not synthesize Twin profile.');
    } finally {
      if (btn) btn.disabled = false;
      renderAutopilotSettingsCard(state?.autopilotSettings);
    }
  });
  $('#settings-autopilot-open-loops')?.addEventListener('click', () => {
    $('#settings-dialog')?.close();
    window.G0DLoops?.open?.('twin');
  });
}

// Keep one instance of each editor, including its draft and event listeners.
function foldSettings(selector, title, hint) {
  const section = $(selector);
  const group = document.createElement('details');
  group.className = 'settings-fold';
  const summary = document.createElement('summary');
  summary.textContent = title;
  const detail = document.createElement('small');
  detail.textContent = hint;
  summary.append(detail);
  section.before(group);
  group.append(summary, section);
}
foldSettings('#settings-section-shortcuts', 'Keyboard shortcuts', 'Change navigation keys and browse slash commands');
$('#ultra-router-section').insertAdjacentHTML('beforebegin', '<h4 class="settings-shared-heading">Routing &amp; supervision · All chats</h4>');
foldSettings('#hypertuner-card', 'HyperTuner', 'Learn sampling preferences by model and task');
foldSettings('#autopilot-settings-card', 'Autopilot defaults', 'Duration and Overseer Twin for new loops');
foldSettings('#model-groups-section', 'Model priority', 'Fallback order and model preferences');
foldSettings('#overseer-section', 'Overseer', 'Review, consensus, security scans and suggestions');
foldSettings('#hooks-section', 'Project hooks', 'Local scripts triggered by project events');
foldSettings('#mcp-registry-section', 'MCP servers', 'Connect tools or install the command line app');

let hyperTunerState = null;
let hyperTunerReqSeq = 0;
function renderAutopilotSettingsCard(settingsData = state?.autopilotSettings) {
  const s = settingsData || { defaultUseTwin: false, defaultDurationMinutes: 30, explicitDefaultUseTwin: false };
  const twin = state?.twinState;
  const samples = Number(twin?.profile?.sampleCount || 0);
  const ready = typeof window.G0DAutopilot?.hasReadyTwinProfile === 'function'
    ? window.G0DAutopilot.hasReadyTwinProfile(twin)
    : Boolean(samples > 0 || twin?.lastSynthesizedAt || (twin?.profile?.styleDirectives?.length && twin?.profile?.personaSummary && !String(twin.profile.personaSummary).startsWith('Opt-in digital twin prototype.')));
  const twinChk = $('#settings-autopilot-default-twin');
  if (twinChk) twinChk.checked = s.explicitDefaultUseTwin ? Boolean(s.defaultUseTwin) : ready;
  const durSel = $('#settings-autopilot-default-duration');
  if (durSel) {
    const targetVal = String(Number(s.defaultDurationMinutes) || 30);
    if ([...durSel.options].some(o => o.value === targetVal)) durSel.value = targetVal;
  }
  const statusEl = $('#settings-autopilot-twin-status');
  if (statusEl) {
    statusEl.textContent = samples > 0
      ? `Overseer Twin ready (${samples} local prompt samples · ${twin.profile.preferredEffort || 'medium'} effort).`
      : ready
        ? 'Custom Overseer Twin persona ready (saved locally).'
        : 'Not synthesized yet — will auto-synthesize locally on first Twin Autopilot run, or click Synthesize now.';
  }
  const synthBtn = $('#settings-autopilot-synth-btn');
  if (synthBtn && !synthBtn.disabled) {
    synthBtn.textContent = ready ? '↻ Refresh Twin' : '✦ Synthesize Twin';
  }
}
async function loadAutopilotSettings() {
  renderAutopilotSettingsCard(state?.autopilotSettings);
  try {
    const res = await api('/api/autopilot/settings');
    if (res?.settings) {
      if (state) state.autopilotSettings = res.settings;
      renderAutopilotSettingsCard(res.settings);
    }
  } catch {}
}
async function loadHyperTunerSettings() {
  const sumEl = $('#hypertuner-summary');
  const listEl = $('#hypertuner-learned-list');
  if (!sumEl || !listEl) return;
  const seq = ++hyperTunerReqSeq;
  try {
    const data = await api('/api/hypertuner');
    if (seq !== hyperTunerReqSeq) return;
    hyperTunerState = data;
    renderHyperTunerCard(data);
  } catch (err) {
    if (seq !== hyperTunerReqSeq) return;
    sumEl.textContent = `Could not load HyperTuner: ${err?.message || 'error'}`;
  }
}
function renderHyperTunerCard(data) {
  const sumEl = $('#hypertuner-summary');
  const listEl = $('#hypertuner-learned-list');
  if (!sumEl || !listEl || !data) return;
  hyperTunerState = data;
  $$('.hypertuner-mode-btn').forEach(btn => {
    const active = btn.dataset.hypertunerMode === data.mode;
    btn.classList.toggle('is-active', active);
    btn.setAttribute('aria-pressed', String(active));
  });
  const obs = Number(data.totalObservations || 0);
  const rows = Array.isArray(data.learned) ? data.learned : [];
  const pinsObj = data.pins && typeof data.pins === 'object' ? data.pins : {};
  const profilesList = Array.isArray(data.profiles) ? data.profiles : [];
  const profileById = new Map(profilesList.map(p => [p.id, p]));
  const resetBtn = $('#hypertuner-reset-btn');
  if (resetBtn) resetBtn.disabled = obs === 0 && rows.length === 0 && !Object.keys(pinsObj).length;
  const modeDesc = data.mode === 'off'
    ? 'Disabled — models use their provider defaults or manual sliders.'
    : data.mode === 'active'
      ? `Active Thompson Sampling · ${obs} recorded outcome${obs === 1 ? '' : 's'}.`
      : `Passive Conservative mode (≤10% safe adjacent exploration) · ${obs} recorded outcome${obs === 1 ? '' : 's'}.`;
  sumEl.textContent = modeDesc;

  const visibleRows = rows.slice(0, 12);
  const visiblePinKeys = new Set(visibleRows.map(r => `${r.modelKey}::${r.domain}`));
  const orphanPins = Object.entries(pinsObj)
    .filter(([k]) => !visiblePinKeys.has(k) && k.includes('::'))
    .map(([k, profileId]) => {
      const idx = k.lastIndexOf('::');
      return { modelKey: k.slice(0, idx), domain: k.slice(idx + 2), effort: 'all', observations: 0, winRatePct: 0, pinnedProfile: profileId, bestLabel: profileById.get(profileId)?.label || profileId, bestParams: profileById.get(profileId)?.params || {} };
    });
  const displayRows = [...visibleRows, ...orphanPins];

  if (!displayRows.length) {
    listEl.innerHTML = '<p class="field-help hypertuner-empty">No learned model × domain cells yet — HyperTuner observes passively on cold start and adapts automatically as tasks verify and complete.</p>';
    return;
  }
  const profileOpts = profilesList.map(p => `<option value="${escapeHTML(p.id)}">${escapeHTML(p.label)}</option>`).join('');
  listEl.innerHTML = `<div class="hypertuner-table">${displayRows.map(r => {
    const pinnedMeta = r.pinnedProfile ? profileById.get(r.pinnedProfile) : null;
    const inherited = r.domain !== '*' && profileById.get(pinsObj[`${r.modelKey}::*`]);
    const domainLabel = r.domain === '*' ? 'All tasks' : r.domain;
    const shownLabel = pinnedMeta ? `Pinned: ${pinnedMeta.label}` : inherited ? `Default: ${inherited.label}` : r.bestLabel;
    const shownTemp = pinnedMeta?.params?.temperature ?? inherited?.params?.temperature ?? r.bestParams?.temperature;
    const tVal = shownTemp !== undefined ? `T=${shownTemp}` : 'default';
    return `<div class="hypertuner-row">
      <div class="hypertuner-row-main">
        <strong>${escapeHTML(r.modelKey)}</strong>
        <span class="hypertuner-domain-pill">${escapeHTML(domainLabel)}${r.domain === '*' ? '' : ' · ' + escapeHTML(r.effort)}</span>
      </div>
      <div class="hypertuner-row-meta">
        <span class="hypertuner-profile-pill">${escapeHTML(shownLabel)} (${escapeHTML(tVal)})</span>
        <span class="hypertuner-stat">${escapeHTML(String(r.winRatePct))}% · ${escapeHTML(String(r.observations))}n</span>
        <select class="hypertuner-pin-select" data-at-model="${escapeHTML(r.modelKey)}" data-at-domain="${escapeHTML(r.domain)}" title="Pin a fixed sampling archetype for this model &amp; domain" aria-label="Pin sampling profile for ${escapeHTML(r.modelKey)} ${escapeHTML(domainLabel)}">
          <option value="">${inherited ? 'Model default' : 'Pin: Auto'}</option>${profileOpts}
        </select>
      </div>
    </div>`;
  }).join('')}</div>`;
  listEl.querySelectorAll('.hypertuner-pin-select').forEach((sel, idx) => {
    const row = displayRows[idx];
    if (row?.pinnedProfile) sel.value = row.pinnedProfile;
    sel.addEventListener('change', async () => {
      const val = sel.value;
      const body = val
        ? { pin: { modelKey: sel.dataset.atModel, domain: sel.dataset.atDomain, profileId: val } }
        : { unpin: { modelKey: sel.dataset.atModel, domain: sel.dataset.atDomain } };
      const seq = ++hyperTunerReqSeq;
      sel.disabled = true;
      try {
        const updated = await api('/api/hypertuner', { method: 'PATCH', body: JSON.stringify(body) });
        if (seq !== hyperTunerReqSeq) return;
        renderHyperTunerCard(updated);
        settingsFeedback(val ? `Pinned ${val} profile for ${sel.dataset.atModel} (${sel.dataset.atDomain}).` : `Restored HyperTuner Auto selection for ${sel.dataset.atModel} (${sel.dataset.atDomain}).`);
      } catch (err) {
        if (seq !== hyperTunerReqSeq) return;
        settingsFeedback(err?.message || 'Could not update HyperTuner pin.', true);
        if (hyperTunerState) renderHyperTunerCard(hyperTunerState);
      } finally {
        sel.disabled = false;
      }
    });
  });
}
$$('.hypertuner-mode-btn').forEach(btn => {
  btn.addEventListener('click', async () => {
    const mode = btn.dataset.hypertunerMode;
    const allModeBtns = $$('.hypertuner-mode-btn');
    const seq = ++hyperTunerReqSeq;
    allModeBtns.forEach(b => { b.disabled = true; });
    try {
      const updated = await api('/api/hypertuner', { method: 'PATCH', body: JSON.stringify({ mode }) });
      if (seq !== hyperTunerReqSeq) return;
      renderHyperTunerCard(updated);
      settingsFeedback(`HyperTuner set to ${mode}.`);
      updateSettingsNavBadges();
    } catch (err) {
      if (seq !== hyperTunerReqSeq) return;
      settingsFeedback(err?.message || 'Could not update HyperTuner mode.', true);
      if (hyperTunerState) renderHyperTunerCard(hyperTunerState);
    } finally {
      allModeBtns.forEach(b => { b.disabled = false; });
    }
  });
});
$('#hypertuner-reset-btn')?.addEventListener('click', async () => {
  const ok = await confirmModal({
    title: 'Reset HyperTuner learned profiles?',
    message: 'This clears all learned sampling posteriors and model × domain pins. HyperTuner mode stays unchanged.',
    confirmLabel: 'Reset HyperTuner',
    danger: true,
  });
  if (!ok) return;
  const resetBtn = $('#hypertuner-reset-btn');
  const seq = ++hyperTunerReqSeq;
  if (resetBtn) resetBtn.disabled = true;
  try {
    const updated = await api('/api/hypertuner', { method: 'DELETE', body: '{}' });
    if (seq !== hyperTunerReqSeq) return;
    renderHyperTunerCard(updated);
    settingsFeedback('HyperTuner learned profiles reset.');
  } catch (err) {
    if (seq !== hyperTunerReqSeq) return;
    settingsFeedback(err?.message || 'Could not reset HyperTuner.', true);
    if (resetBtn) resetBtn.disabled = false;
  }
});

let acpStatusCache = null;
let acpStatusInFlight = null;
let acpStatusReqSeq = 0;
async function refreshAcpStatus({ force = false } = {}) {
  const listEl = $('#acp-harness-list');
  const sumEl = $('#acp-sessions-summary');
  const btnEl = $('#acp-refresh-btn');
  if (!listEl || !sumEl) return;
  if (acpStatusCache && !force) return;
  if (acpStatusInFlight && !force) return acpStatusInFlight;
  const reqId = ++acpStatusReqSeq;
  if (btnEl) {
    btnEl.disabled = true;
    btnEl.textContent = 'Refreshing…';
  }
  const run = (async () => {
    try {
      const data = await api('/api/acp/status');
      if (reqId !== acpStatusReqSeq) return;
      const harnesses = Array.isArray(data?.harnesses) ? data.harnesses : [];
      const active = Array.isArray(data?.activeSessions) ? data.activeSessions : [];
      listEl.innerHTML = harnesses.map(h => {
        const stateCls = h.installed ? 'is-ready' : 'is-missing';
        const stateTxt = h.installed ? 'ACP detected' : 'ACP not found';
        const args = Array.isArray(h.args) ? h.args : [];
        return `<div class="acp-harness-chip ${stateCls}" role="listitem">
        <div class="acp-harness-top">
          <strong>${escapeHTML(h.label || h.id || 'ACP Harness')}</strong>
          <span class="acp-pill ${stateCls}">${stateTxt}</span>
        </div>
        <code class="acp-harness-cmd">${escapeHTML([h.binary, ...args].filter(Boolean).join(' '))}</code>
      </div>`;
      }).join('');
      const installedCount = harnesses.filter(h => h.installed).length;
      sumEl.textContent = `${installedCount}/${harnesses.length} ACP harnesses detected · ${active.length} live persistent session${active.length === 1 ? '' : 's'} active.`;
      acpStatusCache = data;
    } catch (err) {
      if (reqId === acpStatusReqSeq) {
        sumEl.textContent = `Could not query ACP status: ${err?.message || 'error'}`;
      }
    } finally {
      if (reqId === acpStatusReqSeq) {
        acpStatusInFlight = null;
        if (btnEl) {
          btnEl.disabled = false;
          btnEl.textContent = 'Refresh ACP';
        }
      }
    }
  })();
  acpStatusInFlight = run;
  return run;
}
$('#acp-refresh-btn')?.addEventListener('click', () => refreshAcpStatus({ force: true }));

let settingsTaskId = null;
let settingsReturnFocus = null;
let settingsBusy = false;
let recoveryToggleBusy = false;
let settingsPane = 'general';
let globalPermissionsState = { rules: [], presets: {}, defaultSafePreset: [] };
let memorySearchTimer = null;
const settingsCheckDrafts = new Map();
let settingsSubTimer = null;
const SETTINGS_SUB_DEFAULT = 'Preferences for this device';
const settingsFeedback = (text, error = false, { neutral = false } = {}) => {
  if (error && !document.getElementById('settings-dialog')?.open && window.G0DLoops?.isOpen?.()) window.toast?.(text);
  setText('#settings-feedback', text);
  $('#settings-feedback')?.classList.toggle('error', error);
  const sub = $('#settings-dialog .settings-header-sub');
  if (!sub) return;
  const msg = String(text || '').trim();
  const isNeutral = neutral || !msg || msg === 'Changes save automatically.' || msg === SETTINGS_SUB_DEFAULT || /…$/.test(msg);
  clearTimeout(settingsSubTimer);
  if (isNeutral) {
    sub.classList.remove('is-saved', 'is-error');
    sub.textContent = SETTINGS_SUB_DEFAULT;
    return;
  }
  if (error) {
    sub.classList.remove('is-saved');
    sub.classList.add('is-error');
    sub.textContent = msg;
    settingsSubTimer = setTimeout(() => {
      sub.classList.remove('is-error');
      sub.textContent = SETTINGS_SUB_DEFAULT;
    }, 2800);
    return;
  }
  sub.classList.remove('is-error');
  sub.classList.add('is-saved');
  sub.textContent = `Saved ✓ · ${msg.replace(/\.$/, '')}`;
  settingsSubTimer = setTimeout(() => {
    sub.classList.remove('is-saved');
    sub.textContent = SETTINGS_SUB_DEFAULT;
  }, 1800);
};
window.settingsFeedback = settingsFeedback;
const settingsTask = () => settingsTaskId && selectedData?.task?.id === settingsTaskId ? selectedData.task : null;

function renderTaskSettings(task) {
  const panel = $('#agent-output');
  // The live block already shows the running command with its output.
  const live = ACTIVE.has(task?.status) ? panel?.querySelector(`.terminal-live-block[data-task-id="${CSS.escape(task.id)}"]`)?.dataset.command : null;
  const commands = (selectedData?.operations || []).filter(op => op.name === 'process.run' && !(op.status === 'dispatching' && op.args?.command === live));
  if (panel) {
    const nextHtml = commands.length ? `<div class="terminal-emulator" role="log" aria-label="Terminal output">${commands.map(op => {
      const result = op.result || {};
      const cmd = op.args?.command || 'command';
      const running = op.status === 'dispatching';
      const exitCode = result.exitCode ?? (running ? 'running…' : result.cancelled ? 'stopped' : result.timedOut ? 'timed out' : '?');
      const ok = exitCode === 0 || running || Boolean(result.cancelled);
      const stdout = result.stdout || '';
      const stderr = result.stderr || '';
      const errMsg = result.error?.message || '';
      const output = [stdout, stderr, errMsg].filter(Boolean).join('\n') || (op.status === 'dispatching' ? 'Running…' : '');
      const ansi = typeof ansiToHtml === 'function' ? ansiToHtml(output) : escapeHTML(output);
      const plainOutput = output.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '');
      const tailOutput = plainOutput.length > 600 ? plainOutput.slice(-600) : plainOutput;
      const rerunBtn = `<button type="button" class="terminal-action-btn" data-cmd-rerun="${escapeHTML(cmd)}" title="Queue this command in composer to re-run" aria-label="Re-run command">↻ Re-run</button>`;
      const fixBtn = !ok && op.status !== 'dispatching'
        ? `<button type="button" class="terminal-action-btn terminal-fix-btn" data-cmd-fix="${escapeHTML(cmd)}" data-cmd-exit="${escapeHTML(String(exitCode))}" data-cmd-output="${escapeHTML(tailOutput)}" title="Send this failing command and output to the agent to fix" aria-label="Fix failing command with agent">✦ Fix</button>`
        : '';
      const copyBtn = output ? `<button type="button" class="terminal-copy-btn" data-copy-text="${escapeHTML(plainOutput)}" aria-label="Copy command output">Copy</button>` : '';
      return `<div class="terminal-block${running ? ' is-running' : ''} ${ok ? '' : 'terminal-error'}"><div class="terminal-prompt"><span class="terminal-ps1">$</span><span class="terminal-cmd">${escapeHTML(cmd)}</span><span class="terminal-exit ${running || result.cancelled ? '' : ok ? 'exit-ok' : 'exit-fail'}">${escapeHTML(String(exitCode))}</span>${result.durationMs != null ? `<span class="terminal-duration">${escapeHTML(duration(result.durationMs))}</span>` : ''}${fixBtn}${rerunBtn}${copyBtn}</div>${output ? `<pre class="terminal-output">${ansi}</pre>` : ''}</div>`;
    }).join('')}</div>` : '<div class="panel-empty"><div><h3>No commands yet.</h3><p>Shell commands executed by the agent appear here.</p><button type="button" class="button button-secondary" data-command-settings>Command settings</button></div></div>';
    if (!ACTIVE.has(task?.status)) {
      panel.querySelectorAll('.terminal-live-block').forEach(el => el.remove());
    } else {
      panel.querySelectorAll('.terminal-live-block').forEach(el => {
        if (el.dataset.taskId && el.dataset.taskId !== task?.id) el.remove();
      });
    }
    if (panel.dataset.lastHtml !== nextHtml) {
      const candidateLive = ACTIVE.has(task?.status) ? panel.querySelector('.terminal-live-block') : null;
      const liveBlock = candidateLive && (!candidateLive.dataset.taskId || candidateLive.dataset.taskId === task?.id) ? candidateLive : null;
      if (candidateLive) candidateLive.remove();
      panel.dataset.lastHtml = nextHtml;
      panel.innerHTML = nextHtml;
      if (liveBlock) {
        let emu = panel.querySelector('.terminal-emulator');
        if (!emu) {
          panel.innerHTML = '<div class="terminal-emulator" role="log" aria-label="Terminal output"></div>';
          emu = panel.querySelector('.terminal-emulator');
        }
        emu?.append(liveBlock);
      }
    }
  }
  if ($('#command-count')) setText('#command-count', commands.length);
  if ($('#settings-dialog').open) {
    syncSettingsLocks();
    if (settingsTaskId === task.id) {
      const view = RecoveryUI.presentation(task, Date.now(), newConversationProviders());
      $('#settings-ultra').setAttribute('aria-checked', String(view.enabled));
      setText('#settings-ultra span', view.state);
      setText('#settings-recovery-state', `${view.detail} · ${task.recoveries}/${view.policy.maxAttempts} recovery attempts · ${task.calls}/${view.policy.maxCalls} calls`);
      if (settingsPane === 'tools') renderPermissionsSection();
    }
  }
}

function rulesSignature(rules) {
  if (!Array.isArray(rules)) return '[]';
  return JSON.stringify(rules.map(r => ({ tool: r.tool, pattern: r.pattern || '', action: r.action, argsHash: r.argsHash || '', routine: r.routine === true })));
}

function workspacePermissionChoices() {
  return [
    { id: 'review', icon: '◎', label: 'Review', badge: 'Strict', badgeClass: 'risk-strict', desc: 'Ask before editing files or running commands. Allow local preview interactions.' },
    { id: 'balanced', icon: '⛨', label: 'Balanced', badge: 'Default', badgeClass: 'risk-balanced', desc: 'Allow edits and standard offline tests and builds in a copy. Ask before deletes, commits and external actions.' },
    { id: 'auto', icon: '✦', label: 'Overseer', badge: 'AI Screened', badgeClass: 'risk-elevated', desc: 'A second model checks commands, deletes, folders and outside actions. It allows what is clearly safe and asks you about the rest. Edits run without a check.' },
    { id: 'permissive', icon: '▲', label: 'YOLO', badge: 'High risk', badgeClass: 'risk-high', desc: 'Almost nothing asks. Commands can use the internet, open your folders and read Git history. A few hard stops remain.' },
  ];
}

const PERMISSION_PRESET_LABELS = Object.freeze({
  ...Object.fromEntries(workspacePermissionChoices().map(c => [c.id, c.label])),
  permissive: 'YOLO',
  auto: 'Overseer',
  acceptEdits: 'Auto-Edit',
  safe: 'Ask Shell & Deletes',
  default: 'Ask Every Action',
  dontAsk: 'Headless CI',
});

function setupPermissionSelection(rules) {
  const tail = rules.slice(-2);
  const override = ['ask', 'deny'].includes(tail[0]?.action) && tail[1]?.action === tail[0].action
    && tail[0].tool === 'web.*' && tail[1].tool === 'browser.*'
    && tail.every(rule => !rule.pattern && !rule.argsHash && rule.reason === 'Setup · Web & browser tools');
  const preset = detectPermissionPreset(override ? rules.slice(0, -2) : rules);
  return { preset, web: override && preset !== 'custom' ? tail[0].action : 'preset' };
}

// Classify for display only. Runtime grants sit after prompts but before
// matching denies, so neither a prefix nor a suffix identifies the preset.
function permissionSelection(rules) {
  const base = rules.filter(r => !(r.action === 'allow' && (
    (r.argsHash && r.reason === 'Approved exact arguments for this task') ||
    (r.pattern && /^Approved ".+" for this task$/.test(r.reason))
  )));
  const grants = rules.length - base.length;
  if (!grants) {
    const selection = setupPermissionSelection(rules);
    return { ...selection, grants, webRules: selection.web === 'preset' ? [] : rules.slice(-2) };
  }
  // A saved shell grant can move hard shell denies behind the web pair.
  const webRules = base.filter(r => r.reason === 'Setup · Web & browser tools');
  const ordered = [...base.filter(r => r.reason !== 'Setup · Web & browser tools'), ...webRules];
  const selection = setupPermissionSelection(ordered);
  return { ...selection, grants, webRules: selection.web === 'preset' ? [] : webRules };
}

function permissionSummary(rules) {
  if (!Array.isArray(rules)) return 'Unavailable';
  const { preset, web, grants } = permissionSelection(rules);
  return (PERMISSION_PRESET_LABELS[preset] || `Custom (${rules.length})`) +
    (web === 'deny' ? ' · Web blocked' : web === 'ask' ? ' · Ask for web' : '') +
    (grants ? ` · ${grants} grant${grants === 1 ? '' : 's'}` : '');
}

function detectPermissionPreset(rules) {
  if (!Array.isArray(rules) || rules.length === 0) return 'permissive';
  const presets = Object.keys(globalPermissionsState.presets || {}).length
    ? globalPermissionsState.presets
    : (state.permissions?.presets || {});
  const defaultSafe = globalPermissionsState.defaultSafePreset || state.permissions?.defaultSafePreset || null;
  const sig = rulesSignature(rules);
  for (const key of Object.keys(PERMISSION_PRESET_LABELS)) {
    const candidate = presets[key] || (key === 'safe' ? defaultSafe : null);
    if (Array.isArray(candidate) && candidate.length && sig === rulesSignature(candidate)) return key;
  }
  return 'custom';
}

function activePermissionRulesForScope() {
  const task = settingsTask();
  const baseGlobal = state.permissions || globalPermissionsState;
  const globalRules = Array.isArray(baseGlobal?.rules) ? baseGlobal.rules : [];
  const hasTaskOverride = Boolean(task && Array.isArray(task.permissionRules));
  return { task, hasTaskOverride, rules: hasTaskOverride ? task.permissionRules : globalRules };
}

function renderPermissionsSection() {
  const { task, hasTaskOverride, rules: activeRules } = activePermissionRulesForScope();
  const { preset } = permissionSelection(activeRules);
  if (typeof renderBoundarySummary === 'function') renderBoundarySummary();

  const ovState = overseerData || state.overseer || null;
  const ovReady = Boolean(ovState?.ready);
  const ovProviderId = ovState?.settings?.providerId || '';
  const ovProvider = ovProviderId && typeof providerById === 'function' ? providerById(ovProviderId) : null;
  const ovIsCli = Boolean(ovProvider && ['antigravity-cli', 'codex', 'claude', 'gemini-cli', 'copilot-cli', 'grok-cli'].includes(ovProvider.kind));
  const baseScopeNote = task
    ? (hasTaskOverride ? 'Custom rules override global defaults for this chat.' : 'Inheriting global defaults. Select a preset or add a rule to override for this chat.')
    : 'Applies to new chats and existing chats that inherit defaults.';
  const autoOverseerHint = ['auto', 'autonomous'].includes(preset)
    ? (!ovReady
      ? ' Overseer mode requires an Overseer model to be enabled (Agent behavior or sidebar Overseer); otherwise screened actions pause for manual confirmation.'
      : ovIsCli
        ? ' Note: your Overseer is a CLI model (10–18s per screened action) — a fast API or local model makes Overseer mode feel instant.'
        : '')
    : '';
  setText('#permission-gate-scope-note', `${baseScopeNote}${autoOverseerHint}`);
  setText('#permission-gate-badge', permissionSummary(activeRules));

  const visualPreset = preset === 'autonomous' ? 'auto' : preset === 'default' ? 'review' : (preset === 'safe' || preset === 'acceptEdits') ? 'balanced' : preset;
  $$('[data-permission-preset]').forEach(btn => {
    const active = btn.dataset.permissionPreset === visualPreset;
    btn.classList.toggle('active', active);
    btn.setAttribute('aria-pressed', String(active));
  });

  const list = $('#permission-rules-list');
  if (!list) return;
  const nextListHtml = !activeRules.length
    ? '<p class="field-help permission-rules-empty">No blocking rules active — allowed tools execute automatically.</p>'
    : `<ul class="permission-rule-items">${activeRules.map((rule, idx) => {
        const action = String(rule.action || 'ask').toLowerCase();
        return `<li class="permission-rule-item"><span class="perm-action-pill perm-action-${escapeHTML(action)}">${escapeHTML(action.toUpperCase())}</span><code class="perm-rule-tool">${escapeHTML(rule.tool)}</code>${rule.pattern ? `<code class="perm-rule-pattern">${escapeHTML(rule.pattern)}</code>` : ''}${rule.reason ? `<span class="perm-rule-reason">${escapeHTML(rule.reason)}</span>` : ''}<button type="button" class="icon-button perm-rule-del" data-delete-perm-rule="${idx}" aria-label="Remove rule" title="Remove rule">×</button></li>`;
      }).join('')}</ul>`;
  if (list.dataset.lastHtml !== nextListHtml) {
    list.dataset.lastHtml = nextListHtml;
    list.innerHTML = nextListHtml;
  }
}

async function saveCustomPermissionRules(nextRules, toastMsg) {
  if (settingsBusy) return false;
  const task = settingsTask();
  settingsBusy = true;
  syncSettingsLocks();
  settingsFeedback('Saving permission rules…');
  let saved = false;
  try {
    if (task) {
      const { task: updated } = await api(`/api/tasks/${encodeURIComponent(task.id)}/permissions`, {
        method: 'PATCH',
        body: JSON.stringify({ rules: nextRules }),
      });
      if (selectedId === task.id && selectedData) renderSelected({ ...selectedData, task: updated }, true);
    } else {
      const updated = await api('/api/permissions', {
        method: 'PATCH',
        body: JSON.stringify({ rules: nextRules }),
      });
      globalPermissionsState = updated;
      state.permissions = updated;
    }
    saved = true;
    settingsFeedback(toastMsg || 'Permission rules saved.');
    toast(toastMsg || 'Permission rules saved.');
  } catch (error) {
    settingsFeedback(error.message, true);
    toast(error.message);
  } finally {
    settingsBusy = false;
    renderSettingsValues();
    renderPermissionsSection();
    renderComposer();
  }
  return saved;
}

async function loadPermissionsSettings() {
  try {
    const data = await api('/api/permissions');
    globalPermissionsState = data;
    state.permissions = data;
  } catch (error) {
    settingsFeedback(error.message, true);
  }
  renderPermissionsSection();
}

// Full access goes with the two modes that decide without you. Everything else ends it.
function modeAllowsFullAccess(rules) {
  return Array.isArray(rules) && ['permissive', 'auto'].includes(permissionSelection(rules).preset);
}

function saveShellDefaults(patch) {
  localStorage.setItem('g0dc0d3.defaults', JSON.stringify({ ...RecoveryUI.preferences(), ...patch }));
}

const YOLO_RISK = 'Models can change, delete or send out files in your project and your other folders, without asking. ' +
  'Uncensored and small models are more likely to follow harmful instructions hidden in a file or website. ' +
  'Keep passwords and private files out of projects you use it on.\n\nStill blocked: key folders such as .ssh, system folders, admin commands, wiping your disk or home folder, and force pushes. ' +
  'App settings folders and saved API keys still ask.';

async function confirmYolo() {
  try { if (localStorage.getItem('g0dc0d3.yoloAccepted') === '1') return true; } catch {}
  const ok = await confirmModal({ title: 'Turn on YOLO?', message: YOLO_RISK, confirmLabel: 'Turn on YOLO', danger: true });
  if (ok) try { localStorage.setItem('g0dc0d3.yoloAccepted', '1'); } catch {}
  return ok;
}

async function applyPermissionPreset(preset, explicitTask = undefined) {
  if (settingsBusy || !Object.hasOwn(PERMISSION_PRESET_LABELS, preset)) return;
  const task = explicitTask !== undefined ? explicitTask : settingsTask();
  const global = state.permissions || globalPermissionsState;
  const rules = task?.permissionRules ?? global?.rules;
  if (!Array.isArray(rules) || !Array.isArray(global?.presets?.[preset])) return;
  const { preset: previous, webRules, grants } = permissionSelection(rules);
  if ((previous === 'custom' || grants) && !await confirmModal({
    title: grants ? 'Replace rules and clear saved grants?' : 'Replace custom permission rules?',
    message: task ? 'This replaces the rules for this conversation, including custom blocks.' :
      'This replaces custom rules for all chats that inherit defaults, including existing chats.',
    confirmLabel: 'Replace rules', danger: true,
  })) return;
  if (preset === 'permissive' && !await confirmYolo()) return;
  const fullAccess = preset === 'permissive' && state.executionAvailable === true;
  // Web access is independent of the tool preset in first-run setup.
  const body = JSON.stringify({ ...(webRules.length ? { rules: [...global.presets[preset], ...webRules] } : { preset }), ...(task && fullAccess ? { fullAccess } : {}) });
  let pending = false;
  settingsBusy = true;
  syncSettingsLocks();
  settingsFeedback('Saving permission preset…');
  try {
    if (task) {
      const { task: updated, accessPending } = await api(`/api/tasks/${encodeURIComponent(task.id)}/permissions`, {
        method: 'PATCH',
        body,
      });
      pending = accessPending;
      if (selectedId === task.id && selectedData) renderSelected({ ...selectedData, task: updated }, true);
    } else {
      const updated = await api('/api/permissions', {
        method: 'PATCH',
        body,
      });
      globalPermissionsState = updated;
      state.permissions = updated;
      if (fullAccess) saveShellDefaults({ executionEnabled: true, fullAccess: true });
      else if (preset !== 'auto') saveShellDefaults({ fullAccess: false });
    }
    const label = PERMISSION_PRESET_LABELS[preset] || preset;
    const ovState = overseerData || state.overseer || null;
    if (preset === 'autonomous' && !ovState?.ready) {
      settingsFeedback('Autonomous is on. You’ll review external actions until an Overseer is connected.');
      toast('Autonomous · You review external actions');
    } else if (preset === 'auto' && !ovState?.ready) {
      settingsFeedback('Permission gate set to Overseer — enable an Overseer model in Agent behavior for automatic risk judging.');
      toast('Overseer mode active (enable an Overseer model in Agent behavior to auto-approve)');
    } else {
      const note = pending ? ' · Pause the chat to turn on Full access' : fullAccess ? ' · Full access on' : '';
      settingsFeedback(`Permission gate set to ${label}.${note}`);
      toast(`Permission gate: ${label}${note}`);
    }
  } catch (error) {
    settingsFeedback(error.message, true);
    toast(error.message);
  } finally {
    settingsBusy = false;
    renderSettingsValues();
    renderPermissionsSection();
    renderComposer();
    if (typeof syncSecurityPostureChrome === 'function') syncSecurityPostureChrome();
  }
}

async function cyclePermissionMode() {
  const order = workspacePermissionChoices().map(c => c.id);
  const task = selectedData?.task || null;
  if (selectedId && task?.id !== selectedId) return;
  const baseGlobal = state.permissions || globalPermissionsState;
  const activeRules = task && Array.isArray(task.permissionRules)
    ? task.permissionRules
    : (Array.isArray(baseGlobal?.rules) ? baseGlobal.rules : []);
  const { preset: current } = permissionSelection(activeRules);
  const idx = order.indexOf(current);
  const next = order[(idx + 1) % order.length];
  await applyPermissionPreset(next, task);
}

let memoryLoadSeq = 0;
let skillsLoadSeq = 0;

const memoryUiState = {
  kind: 'all',
  scope: 'all',
  status: 'all',
  editingId: null,
  selectedIds: new Set(),
  lastOverview: null,
  offset: 0,
  filterKey: null,
};

async function loadMemorySettings(queryOverride) {
  const seq = ++memoryLoadSeq;
  const input = $('#memory-search');
  if (typeof queryOverride === 'string' && input) input.value = queryOverride;
  const q = (input?.value || '').trim();
  const params = new URLSearchParams();
  if (q) params.set('q', q);
  if (memoryUiState.scope && memoryUiState.scope !== 'all') params.set('scope', memoryUiState.scope);
  if (memoryUiState.kind && memoryUiState.kind !== 'all') params.set('kind', memoryUiState.kind);
  if (memoryUiState.status && memoryUiState.status !== 'all') params.set('status', memoryUiState.status);
  const filterKey = params.toString();
  if (filterKey !== memoryUiState.filterKey) {
    memoryUiState.filterKey = filterKey;
    memoryUiState.offset = 0;
    memoryUiState.selectedIds.clear();
    memoryUiState.editingId = null;
  }
  if (memoryUiState.offset > 0) params.set('offset', String(memoryUiState.offset));
  const scopeSelect = $('#memory-scope');
  if (scopeSelect) {
    const projectOption = $('option[value="project"]', scopeSelect);
    if (projectOption) {
      projectOption.disabled = !selectedId;
      projectOption.textContent = selectedId ? `Current project (${projectLabel(selectedData?.task) || 'task'})` : 'Current project (select a task)';
    }
    if (!selectedId && scopeSelect.value === 'project') scopeSelect.value = 'global';
  }
  try {
    const res = await api(`/api/memory/overview${params.toString() ? `?${params.toString()}` : ''}`);
    if (seq !== memoryLoadSeq) return;
    memoryUiState.lastOverview = res;
    const memories = Array.isArray(res.memories) ? res.memories : [];
    if (!memories.length && memoryUiState.offset > 0) {
      memoryUiState.offset = 0;
      memoryUiState.selectedIds.clear();
      return loadMemorySettings();
    }
    const stats = res.stats || { total: 0, activeCount: 0, mutedCount: 0, pinnedCount: 0, byKind: {}, estimatedTokens: 0 };
    const policy = res.policy || { autoCapture: {}, neverRememberPatterns: [] };
    const scopes = Array.isArray(res.scopes) ? res.scopes : [];
    const vault = res.dataVault || {};

    const fileEl = $('#memory-file-path');
    if (fileEl) {
      const shortName = res.memoryFile ? res.memoryFile.split(/[\\/]/).slice(-2).join('/') : 'memory.md';
      fileEl.textContent = shortName;
      fileEl.title = res.memoryFile || '';
    }
    const list = $('#memory-list');
    if (!list) return;

    const kindDefs = [
      ['all', 'All', stats.total],
      ['preference', 'Preferences', stats.byKind?.preference || 0],
      ['convention', 'Conventions', stats.byKind?.convention || 0],
      ['decision', 'Decisions', stats.byKind?.decision || 0],
      ['fact', 'Facts', stats.byKind?.fact || 0],
      ['episode', 'Episodes', stats.byKind?.episode || 0],
    ];

    const selectedCount = memoryUiState.selectedIds.size;
    const emptyLibrary = !filterKey && !stats.total && !memories.length;
    const commandHeader = `
      ${res.recallStatus?.state === 'degraded' ? '<p class="field-help" role="status">Some memory recall is temporarily unavailable. The last response may have used incomplete context.</p>' : ''}
      ${res.recallStatus?.state === 'indexing' ? '<p class="field-help" role="status">Updating conversation recall in the background. Older chats may take a moment to appear.</p>' : ''}
      <div class="mem-cc-strip">
        <div class="mem-cc-chips${emptyLibrary ? ' hidden' : ''}" role="group" aria-label="Filter by memory category">
          ${kindDefs.map(([k, label, cnt]) => `<button type="button" class="mem-chip-btn ${memoryUiState.kind === k && memoryUiState.status === 'all' ? 'is-active' : ''}" data-mem-filter-kind="${k}">${escapeHTML(label)} <span>${cnt}</span></button>`).join('')}
          <button type="button" class="mem-chip-btn ${memoryUiState.status === 'pinned' ? 'is-active' : ''}" data-mem-filter-status="pinned">★ Pinned <span>${stats.pinnedCount || 0}</span></button>
          <button type="button" class="mem-chip-btn ${memoryUiState.status === 'muted' ? 'is-active' : ''}" data-mem-filter-status="muted">Muted <span>${stats.mutedCount || 0}</span></button>
        </div>
        <div class="mem-cc-meta-row${emptyLibrary ? ' hidden' : ''}">
          <select class="mem-scope-select" id="mem-cc-scope-filter" aria-label="Filter by scope">
            <option value="all" ${memoryUiState.scope === 'all' ? 'selected' : ''}>All scopes (${stats.total})</option>
            ${scopes.map(s => `<option value="${escapeHTML(s.scope)}" ${memoryUiState.scope === s.scope ? 'selected' : ''}>${escapeHTML(s.label)} (${s.count})</option>`).join('')}
          </select>
          <span class="meta-chip" title="Estimated size of this example block; actual recall depends on the chat and its memory mode">~${stats.estimatedTokens || 0} preview tokens</span>
          ${q ? '<button type="button" class="button button-quiet" data-clear-memory-search>Clear search</button>' : ''}
        </div>
        <details class="mem-cc-disclosure">
          <summary>Memory preview &amp; automatic saving</summary>
          <div class="mem-cc-drawer">
            <div class="mem-cc-block">
              <strong>Example memory block</strong>
              <p class="field-help">Actual recall depends on the chat, project scope, and memory mode. Inspect the chat prompt to see its selected memories.</p>
              <pre class="mem-cc-pre">${escapeHTML(res.promptPreview || '(No active memories)')}</pre>
            </div>
            <div class="mem-cc-block">
              <strong>What can be auto-remembered</strong>
              <div class="mem-capture-row">
                ${['preference', 'convention', 'decision', 'fact', 'episode'].map(k => `
                  <label class="mem-capture-toggle">
                    <input type="checkbox" data-mem-autocapture="${k}" ${policy.autoCapture?.[k] !== false ? 'checked' : ''}>
                    <span>${escapeHTML(k)}</span>
                  </label>
                `).join('')}
              </div>
              <div class="mem-never-row">
                <input type="text" id="mem-never-input" placeholder="Never remember keywords (comma-separated, e.g. client-x, secret-proj)" value="${escapeHTML((policy.neverRememberPatterns || []).join(', '))}">
                <button type="button" class="button button-quiet" data-mem-save-policy>Save Rules</button>
              </div>
            </div>
          </div>
        </details>
      </div>
    `;

    const bulkBar = selectedCount > 0 ? `
      <div class="mem-bulk-bar">
        <span><strong>${selectedCount}</strong> selected</span>
        <div class="mem-bulk-actions">
          <button type="button" class="button button-quiet" data-mem-bulk="pin">★ Pin</button>
          <button type="button" class="button button-quiet" data-mem-bulk="mute">Mute</button>
          <button type="button" class="button button-quiet" data-mem-bulk="unmute">Unmute</button>
          <button type="button" class="button button-quiet" data-mem-bulk="delete">Delete</button>
          <button type="button" class="button button-quiet" data-mem-bulk-clear>Clear</button>
        </div>
      </div>
    ` : '';

    const cardsHtml = !memories.length
      ? `<p class="field-help">${filterKey ? 'No memories match these filters.' : 'No saved memories yet.'}</p>`
      : memories.map(mem => {
          const isProject = typeof mem.scope === 'string' && mem.scope.startsWith('project:');
          const scopeText = isProject ? `Project · ${mem.scope.slice('project:'.length).split(/[\\/]/).filter(Boolean).at(-1) || 'workspace'}` : 'Global';
          const isEditing = memoryUiState.editingId === mem.id;
          const isChecked = memoryUiState.selectedIds.has(mem.id);
          const tagsHtml = Array.isArray(mem.tags) && mem.tags.length
            ? `<div class="memory-tags">${mem.tags.map(t => `<span class="memory-tag">${escapeHTML(t)}</span>`).join('')}</div>`
            : '';

          if (isEditing) {
            return `
              <article class="memory-card is-editing" data-mem-edit-card="${escapeHTML(mem.id)}">
                <div class="two-fields">
                  <input type="text" class="mem-edit-title" maxlength="120" value="${escapeHTML(mem.title)}" aria-label="Edit title">
                  <select class="mem-edit-kind" aria-label="Edit category">
                    ${['preference', 'convention', 'decision', 'fact', 'episode'].map(k => `<option value="${k}" ${mem.kind === k ? 'selected' : ''}>${k}</option>`).join('')}
                  </select>
                </div>
                <textarea class="mem-edit-content" rows="3" maxlength="4000" aria-label="Edit content">${escapeHTML(mem.content)}</textarea>
                <input type="text" class="mem-edit-tags" maxlength="240" value="${escapeHTML((mem.tags || []).join(', '))}" placeholder="tags, comma-separated" aria-label="Edit tags">
                <div class="mem-edit-actions">
                  <button type="button" class="button button-primary" data-mem-save-edit="${escapeHTML(mem.id)}">Save</button>
                  <button type="button" class="button button-quiet" data-mem-cancel-edit>Cancel</button>
                </div>
              </article>
            `;
          }

          return `
            <article class="memory-card ${mem.muted ? 'is-muted' : ''} ${mem.pinned ? 'is-pinned' : ''}">
              <div class="memory-card-top">
                <label class="mem-select-box"><input type="checkbox" data-mem-select="${escapeHTML(mem.id)}" ${isChecked ? 'checked' : ''} aria-label="Select ${escapeHTML(mem.title)}"></label>
                <strong>${escapeHTML(mem.title)}</strong>
                <span class="meta-chip">${escapeHTML(mem.kind || 'fact')}</span>
                <span class="meta-chip ${isProject ? 'memory-scope-project' : 'memory-scope-global'}">${escapeHTML(scopeText)}</span>
                ${mem.pinned ? '<span class="meta-chip mem-chip-pin">★ Pinned</span>' : ''}
                ${mem.muted ? '<span class="meta-chip mem-chip-mute">Muted</span>' : ''}
                <div class="mem-card-actions">
                  <button type="button" class="button button-quiet mem-act-btn" data-mem-toggle-pin="${escapeHTML(mem.id)}" data-mem-pinned="${mem.pinned ? '1' : '0'}" title="${mem.pinned ? 'Unpin memory' : 'Prioritize this memory when recall is enabled'}">${mem.pinned ? 'Unpin' : 'Pin'}</button>
                  <button type="button" class="button button-quiet mem-act-btn" data-mem-toggle-mute="${escapeHTML(mem.id)}" data-mem-muted="${mem.muted ? '1' : '0'}" title="${mem.muted ? 'Unmute memory' : 'Mute (keep locally, never inject)'}">${mem.muted ? 'Unmute' : 'Mute'}</button>
                  <button type="button" class="button button-quiet mem-act-btn" data-mem-edit="${escapeHTML(mem.id)}">Edit</button>
                  <button type="button" class="button button-quiet memory-delete-btn" data-delete-memory="${escapeHTML(mem.id)}" aria-label="Delete memory ${escapeHTML(mem.title)}">Delete</button>
                </div>
              </div>
              <p class="memory-card-body">${escapeHTML(mem.content)}</p>
              <div class="memory-card-meta">
                ${tagsHtml}
                <span class="mem-recall-note">Recalled ${Number(mem.accessCount || 0)}×</span>
                <time title="${escapeHTML(mem.updatedAt)}">${escapeHTML(shortDate(mem.updatedAt))}</time>
              </div>
            </article>
          `;
        }).join('');

    const vaultFooter = `
      <div class="mem-vault-bar">
        <div class="mem-vault-counts">
          <strong>Your Local Data:</strong>
          <span>${vault.memoriesCount ?? stats.total} memories</span>
          <span>· ${vault.tasksCount ?? 0} threads</span>
          <span>· ${vault.twinSamples ?? 0} twin samples</span>
          <span>· ${vault.dreamsCount ?? 0} dreams</span>
        </div>
        <div class="mem-vault-actions">
          <button type="button" class="button button-quiet" data-consolidate-memory title="Merge duplicate or stale memories cleanly">Consolidate</button>
          <a class="button button-quiet" href="/api/memory/export?format=json" download="godmode-memories.json">Active notes · JSON</a>
          <a class="button button-quiet" href="/api/memory/export?format=md" download="godmode-memories.md">Active notes · MD</a>
        </div>
      </div>
      <details class="setup-other"><summary>Storage &amp; portable export</summary>
        <p class="field-help">Chats and notes are stored in plaintext at <code>${escapeHTML(vault.directory || 'your configured data directory')}</code>.
        ${vault.protection === 'owner-only-posix' ? 'Restricted file modes are checked at startup; operating system ACLs also apply.' : 'Protection depends on your operating system account and directory permissions.'}
        Use disk encryption for protection when your device is off. This is separate from OS credential storage.</p>
        <p class="field-help">Download every saved chat’s event history (including rewound events) and active or archived notes as JSON Lines. Content may include secrets you supplied. Credential stores, settings and workspace files are excluded. Pause active work for a stable export; check the final completion record. This is a portable copy, not a full restore backup. Downloaded copies are outside Delete Saved Data.</p>
        <a class="button button-secondary" href="/api/privacy/export" download="godmode-chats-and-notes.jsonl">Download chats &amp; notes</a>
      </details>
    `;

    const pageOffset = Number(res.offset) || 0;
    const matchingCount = Number(res.matchingCount) || memories.length;
    const pageControls = matchingCount > memories.length ? `
      <div class="mem-cc-meta-row" role="group" aria-label="Memory library pages">
        <span class="field-help">Showing ${pageOffset + 1}–${pageOffset + memories.length} of ${matchingCount} matching memories</span>
        <button type="button" class="button button-quiet" data-mem-page-offset="${Math.max(0, pageOffset - (Number(res.limit) || 100))}" ${pageOffset === 0 ? 'disabled' : ''}>Previous page</button>
        <button type="button" class="button button-quiet" data-mem-page-offset="${res.nextOffset ?? pageOffset}" ${res.nextOffset == null ? 'disabled' : ''}>Next page</button>
      </div>` : '';
    list.innerHTML = commandHeader + pageControls + bulkBar + cardsHtml + vaultFooter;
  } catch (error) {
    if (seq !== memoryLoadSeq) return;
    setText('#memory-list', error.message);
  }
}

async function loadSkillsSettings() {
  const seq = ++skillsLoadSeq;
  try {
    const skills = typeof loadSkills === 'function' ? await loadSkills(selectedId) : (await api(`/api/skills${selectedId ? `?taskId=${encodeURIComponent(selectedId)}` : ''}`)).skills || [];
    if (seq !== skillsLoadSeq) return;
    const list = $('#skills-list');
    if (!list) return;
    if (!skills.length) {
      list.innerHTML = '<p class="field-help">No project or global skills discovered yet. Save one below or use <code>/skill save &lt;name&gt; &lt;instructions&gt;</code>.</p>';
      return;
    }
    list.innerHTML = skills.map(skill => {
      const deletable = skill.source === 'global:skills';
      const scopeLabel = skill.scope === 'project' ? 'Project' : 'Global';
      return `<article class="skill-card"><div class="skill-card-top"><code class="skill-command">${escapeHTML(skill.command || `/${skill.name}`)}</code><span class="meta-chip ${skill.scope === 'project' ? 'skill-scope-project' : ''}">${escapeHTML(scopeLabel)}</span>${skill.mode ? `<span class="meta-chip">${escapeHTML(skill.mode)}</span>` : ''}${deletable ? `<button type="button" class="button button-quiet memory-delete-btn" data-delete-skill="${escapeHTML(skill.name)}" aria-label="Delete skill ${escapeHTML(skill.name)}">Delete</button>` : `<span class="skill-source-note">${escapeHTML(skill.source || '')}</span>`}</div>${skill.description ? `<p class="skill-card-desc">${escapeHTML(skill.description)}</p>` : ''}<details class="skill-body-preview"><summary>Instructions</summary><pre>${escapeHTML(skill.body || '')}</pre></details></article>`;
    }).join('');
  } catch (error) {
    if (seq !== skillsLoadSeq) return;
    setText('#skills-list', error.message);
  }
}

$('#memory-list')?.addEventListener('change', async event => {
  if (event.target.id === 'mem-cc-scope-filter') {
    memoryUiState.scope = event.target.value || 'all';
    await loadMemorySettings();
    return;
  }
  const selBox = event.target.closest('[data-mem-select]');
  if (selBox) {
    const id = selBox.dataset.memSelect;
    if (selBox.checked) memoryUiState.selectedIds.add(id);
    else memoryUiState.selectedIds.delete(id);
    await loadMemorySettings();
    return;
  }
  const autoCap = event.target.closest('[data-mem-autocapture]');
  if (autoCap) {
    const kind = autoCap.dataset.memAutocapture;
    try {
      await api('/api/memory/policy', { method: 'PATCH', body: JSON.stringify({ autoCapture: { [kind]: Boolean(autoCap.checked) } }) });
      toast(`Auto-remember for ${kind} ${autoCap.checked ? 'enabled' : 'paused'}.`);
    } catch (err) {
      toast(err?.message || 'Could not update capture policy.');
    }
  }
});

$('#memory-list')?.addEventListener('click', async event => {
  const pageBtn = event.target.closest('[data-mem-page-offset]');
  if (pageBtn && !pageBtn.disabled) {
    memoryUiState.offset = Math.max(0, Number(pageBtn.dataset.memPageOffset) || 0);
    memoryUiState.selectedIds.clear();
    memoryUiState.editingId = null;
    await loadMemorySettings();
    return;
  }
  if (event.target.closest('[data-clear-memory-search]')) {
    const inp = $('#memory-search');
    if (inp) inp.value = '';
    await loadMemorySettings('');
    return;
  }
  const kindBtn = event.target.closest('[data-mem-filter-kind]');
  if (kindBtn) {
    memoryUiState.kind = kindBtn.dataset.memFilterKind || 'all';
    memoryUiState.status = 'all';
    await loadMemorySettings();
    return;
  }
  const statusBtn = event.target.closest('[data-mem-filter-status]');
  if (statusBtn) {
    const next = statusBtn.dataset.memFilterStatus;
    memoryUiState.status = memoryUiState.status === next ? 'all' : next;
    memoryUiState.kind = 'all';
    await loadMemorySettings();
    return;
  }
  const pinBtn = event.target.closest('[data-mem-toggle-pin]');
  if (pinBtn) {
    const id = pinBtn.dataset.memTogglePin;
    const pinned = pinBtn.dataset.memPinned === '1';
    try {
      await api(`/api/memory/${encodeURIComponent(id)}`, { method: 'PATCH', body: JSON.stringify({ pinned: !pinned }) });
      toast(!pinned ? '★ Memory pinned for priority recall.' : 'Memory unpinned.');
      await loadMemorySettings();
    } catch (err) { toast(err?.message || 'Could not update pin.'); }
    return;
  }
  const muteBtn = event.target.closest('[data-mem-toggle-mute]');
  if (muteBtn) {
    const id = muteBtn.dataset.memToggleMute;
    const muted = muteBtn.dataset.memMuted === '1';
    try {
      await api(`/api/memory/${encodeURIComponent(id)}`, { method: 'PATCH', body: JSON.stringify({ muted: !muted }) });
      toast(!muted ? 'Memory muted (kept locally, excluded from prompts).' : 'Memory unmuted.');
      await loadMemorySettings();
    } catch (err) { toast(err?.message || 'Could not update mute.'); }
    return;
  }
  const editBtn = event.target.closest('[data-mem-edit]');
  if (editBtn) {
    memoryUiState.editingId = editBtn.dataset.memEdit;
    await loadMemorySettings();
    return;
  }
  if (event.target.closest('[data-mem-cancel-edit]')) {
    memoryUiState.editingId = null;
    await loadMemorySettings();
    return;
  }
  const saveEditBtn = event.target.closest('[data-mem-save-edit]');
  if (saveEditBtn) {
    const id = saveEditBtn.dataset.memSaveEdit;
    const card = saveEditBtn.closest('[data-mem-edit-card]');
    const title = card?.querySelector('.mem-edit-title')?.value?.trim() || '';
    const kind = card?.querySelector('.mem-edit-kind')?.value || 'fact';
    const content = card?.querySelector('.mem-edit-content')?.value?.trim() || '';
    const tags = (card?.querySelector('.mem-edit-tags')?.value || '').split(',').map(s => s.trim()).filter(Boolean);
    try {
      await api(`/api/memory/${encodeURIComponent(id)}`, { method: 'PATCH', body: JSON.stringify({ title, kind, content, tags }) });
      memoryUiState.editingId = null;
      toast('Memory updated.');
      await loadMemorySettings();
    } catch (err) { toast(err?.message || 'Could not save memory.'); }
    return;
  }
  if (event.target.closest('[data-mem-save-policy]')) {
    const raw = $('#mem-never-input')?.value || '';
    const neverRememberPatterns = raw.split(',').map(s => s.trim()).filter(Boolean);
    try {
      await api('/api/memory/policy', { method: 'PATCH', body: JSON.stringify({ neverRememberPatterns }) });
      toast('Saved Memory & Never-Remember rules.');
      await loadMemorySettings();
    } catch (err) { toast(err?.message || 'Could not save rules.'); }
    return;
  }
  if (event.target.closest('[data-mem-bulk-clear]')) {
    memoryUiState.selectedIds.clear();
    await loadMemorySettings();
    return;
  }
  const bulkBtn = event.target.closest('[data-mem-bulk]');
  if (bulkBtn) {
    const action = bulkBtn.dataset.memBulk;
    const ids = [...memoryUiState.selectedIds];
    try {
      const res = await api('/api/memory/bulk', { method: 'POST', body: JSON.stringify({ ids, action }) });
      memoryUiState.selectedIds.clear();
      toast(`Bulk ${action}: ${res.affected || 0} memories updated.`);
      await loadMemorySettings();
    } catch (err) { toast(err?.message || 'Bulk action failed.'); }
    return;
  }
  const consolidateBtn = event.target.closest('[data-consolidate-memory]');
  if (consolidateBtn) {
    consolidateBtn.disabled = true;
    try {
      const res = await api('/api/memory/consolidate', { method: 'POST', body: '{}' });
      const merged = Number(res.mergedCount) || 0;
      const archived = Number(res.archivedCount) || 0;
      toast(merged || archived ? `Merged ${merged} duplicate memories; archived ${archived} stale memories.` : 'Memories are already clean and deduplicated.');
      await loadMemorySettings();
    } catch (err) {
      toast(err?.message || 'Could not consolidate memories.');
    } finally {
      consolidateBtn.disabled = false;
    }
  }
});

function zdrBadgeClass(zdrClass) {
  if (zdrClass === 'local-only' || zdrClass === 'local-lan') return 'zdr-local';
  if (zdrClass === 'native-zdr') return 'zdr-native';
  if (zdrClass === 'zdr-enforced') return 'zdr-routed';
  if (zdrClass === 'no-store') return 'zdr-nostore';
  return 'zdr-terms';
}

function renderPrivacySettings(data) {
  const privacy = data || state.privacy;
  if (!privacy) return;
  state.privacy = privacy;
  if (typeof renderBoundarySummary === 'function') renderBoundarySummary();
  const s = privacy.settings || {};
  const setChecked = (sel, val) => { const el = $(sel); if (el) el.checked = Boolean(val); };
  setChecked('#privacy-zdr-routing', s.zdrRouting !== false);
  const privateNote = $('#private-mode-status');
  if (privateNote) privateNote.hidden = !s.privateOnly;
  setChecked('#privacy-strict-zdr', s.strictZdr === true);
  setChecked('#privacy-local-only', s.localOnly === true);
  setChecked('#privacy-redact-secrets', s.redactOutboundSecrets !== false);
  setChecked('#privacy-ephemeral-session', s.ephemeralSession === true);
  setChecked('#privacy-recall-other-chats', s.recallOtherChats !== false);
  const routingEl = $('#privacy-zdr-routing');
  if (routingEl) routingEl.disabled = Boolean(s.strictZdr);
  const activeProfile = s.securityProfile || (s.localOnly && s.strictZdr ? 'lockdown' : s.strictZdr && s.ephemeralSession ? 'hardened' : 'standard');
  $$('[data-security-profile]').forEach(btn => {
    const on = btn.dataset.securityProfile === activeProfile;
    btn.classList.toggle('active', on);
    btn.setAttribute('aria-pressed', String(on));
  });
  setText('#security-profile-badge', activeProfile === 'lockdown' ? 'Local Lockdown' : activeProfile === 'hardened' ? 'Hardened' : 'Standard');
  const allow = Array.isArray(s.scopeAllow) ? s.scopeAllow : [];
  const deny = Array.isArray(s.scopeDeny) ? s.scopeDeny : [];
  const allowEl = $('#privacy-scope-allow');
  const denyEl = $('#privacy-scope-deny');
  if (allowEl && !allowEl.dataset.dirtyWired) {
    allowEl.dataset.dirtyWired = '1';
    allowEl.addEventListener('input', () => { allowEl.dataset.dirty = '1'; });
  }
  if (denyEl && !denyEl.dataset.dirtyWired) {
    denyEl.dataset.dirtyWired = '1';
    denyEl.addEventListener('input', () => { denyEl.dataset.dirty = '1'; });
  }
  if (allowEl && document.activeElement !== allowEl && allowEl.dataset.dirty !== '1') allowEl.value = allow.join(', ');
  if (denyEl && document.activeElement !== denyEl && denyEl.dataset.dirty !== '1') denyEl.value = deny.join(', ');
  setText('#privacy-scope-badge', (allow.length || deny.length) ? `${allow.length} allow · ${deny.length} deny` : 'Unrestricted');
  if (typeof window.syncSecurityPostureChrome === 'function') window.syncSecurityPostureChrome(privacy);

  const provList = $('#privacy-providers-list');
  if (provList) {
    const provs = (privacy.providers || []).filter(p => p.kind !== 'scripted');
    provList.innerHTML = provs.length
      ? provs.map(p => `<div class="privacy-provider-row"><div class="privacy-provider-main"><strong>${escapeHTML(p.label || p.id)}</strong><span class="field-help">${escapeHTML(p.detail || '')}</span></div><div class="privacy-provider-badges"><span class="zdr-badge ${zdrBadgeClass(p.zdrClass)}">${escapeHTML(p.label ? (p.zdrClass === 'local-only' ? 'LOCAL ENDPOINT' : p.zdrClass === 'local-lan' ? 'LOCAL LAN' : p.zdrClass === 'native-zdr' ? 'NATIVE ZDR' : p.zdrClass === 'zdr-enforced' ? 'ZDR ROUTED' : p.zdrClass === 'no-store' ? 'NO STORE' : 'PROVIDER TERMS') : 'UNKNOWN')}</span>${p.allowedByPolicy === false ? '<span class="zdr-badge zdr-blocked">BLOCKED</span>' : ''}</div></div>`).join('')
      : '<p class="field-help">No live providers connected yet. Connect a local model, Venice, OpenRouter, or subscription in Settings → Models.</p>';
  }

  const auditList = $('#privacy-audit-list');
  if (auditList) {
    const rows = Array.isArray(privacy.audit) ? privacy.audit : [];
    auditList.innerHTML = rows.length
      ? rows.slice(0, 40).map(entry => `<div class="privacy-audit-row ${entry.blocked ? 'is-blocked' : ''}"><div class="privacy-audit-top"><code>${escapeHTML(entry.host || 'local')}</code><span class="zdr-badge ${entry.blocked ? 'zdr-blocked' : zdrBadgeClass(entry.zdrClass)}">${escapeHTML(entry.blocked ? 'BLOCKED' : entry.zdrClass)}</span>${entry.secretsRedacted > 0 ? `<span class="meta-chip">${escapeHTML(entry.secretsRedacted)} secret${entry.secretsRedacted === 1 ? '' : 's'} scrubbed</span>` : ''}<time>${escapeHTML(shortDate(entry.time))}</time></div>${entry.zdrFlags?.length ? `<div class="privacy-audit-flags">${entry.zdrFlags.map(f => `<code>${escapeHTML(f)}</code>`).join('')}</div>` : ''}${entry.reason ? `<p class="field-help">${escapeHTML(entry.reason)}</p>` : ''}</div>`).join('')
      : '<p class="field-help">No outbound inference requests recorded in this session (0 telemetry calls).</p>';
  }
}

let privacyReqSeq = 0;
async function loadPrivacySettings() {
  const seq = ++privacyReqSeq;
  try {
    const data = await api('/api/privacy');
    if (seq !== privacyReqSeq) return;
    renderPrivacySettings(data);
  } catch (error) {
    if (seq !== privacyReqSeq) return;
    settingsFeedback(error.message, true);
  }
}

async function updatePrivacySetting(key, value) {
  const seq = ++privacyReqSeq;
  settingsFeedback('Saving privacy setting…');
  try {
    const payload = typeof key === 'object' ? key : { [key]: value };
    const data = await api('/api/privacy', { method: 'PATCH', body: JSON.stringify(payload) });
    if (seq !== privacyReqSeq) return;
    if (data.permissions) {
      globalPermissionsState = data.permissions;
      state.permissions = data.permissions;
      renderPermissionsSection();
    }
    renderPrivacySettings(data);
    updateSettingsNavBadges();
    if (typeof renderComposer === 'function') renderComposer();
    if (typeof loadOverseer === 'function') void loadOverseer();
    if (typeof window.pollUpdateStatus === 'function') void window.pollUpdateStatus();
    if (selectedData?.task) renderTaskMetaStrip(selectedData.task);
    const keyLabels = {
      zdrRouting: 'ZDR request routing',
      strictZdr: 'Strict ZDR enforcement',
      localOnly: 'Local endpoints only',
      redactOutboundSecrets: 'Outbound secret scrubbing',
      ephemeralSession: 'Memory and learning paused',
      recallOtherChats: 'Use other chats as context',
    };
    const label = payload.applyProfile
      ? `Security posture set to ${payload.applyProfile === 'lockdown' ? 'Local Lockdown' : payload.applyProfile === 'hardened' ? 'Hardened (Red Team / Bounty)' : 'Standard'}.`
      : typeof key === 'string'
        ? `${keyLabels[key] || key}: ${value ? 'ON' : 'OFF'}`
        : 'Security scope saved.';
    if (typeof key !== 'string' && !payload.applyProfile) {
      delete $('#privacy-scope-allow')?.dataset.dirty;
      delete $('#privacy-scope-deny')?.dataset.dirty;
    }
    settingsFeedback(label);
    toast(label);
  } catch (error) {
    settingsFeedback(error.message, true);
    toast(error.message);
    await loadPrivacySettings();
  }
}

function syncSettingsLocks() {
  syncRaceControls();
  const task = settingsTask(), policyLocked = settingsBusy || Boolean(task?.draining) || isCrewBusy(task) || task?.status === 'cancelled';
  const ownerLocked = policyLocked || (task && ACTIVE.has(task.status));
  $$('#settings-dialog [data-policy]').forEach(el => el.disabled = policyLocked);
  $$('[name="settings-mode"], #settings-attempts').forEach(el => el.disabled = policyLocked);
  $('#settings-ultra').disabled = policyLocked || recoveryToggleBusy;
  $$('#execution-form input, #checks-form :is(textarea,button,input,select), [name="settings-persona"]').forEach(el => el.disabled = ownerLocked);
  const permLocked = settingsBusy || task?.status === 'cancelled';
  $$('[data-permission-preset]').forEach(el => el.disabled = permLocked);
  $('#settings-network').disabled = ownerLocked || !$('#settings-execution').checked;
  $$('[data-settings-scope]').forEach(el => el.disabled = settingsBusy);
  setText('#settings-tools-locked', ownerLocked && !settingsBusy ? 'Pause and settle the task to change shell execution or checks.' : '');
}
function renderSettingsValues() {
  const task = settingsTask(), prefs = RecoveryUI.preferences(), view = RecoveryUI.presentation(task, Date.now(), newConversationProviders());
  setText('#settings-scope', task ? task.title : 'Defaults for new conversations');
  $('#settings-scope').title = task?.title || '';
  setVisible('#settings-scope-choices', Boolean(selectedData?.task));
  $$('[data-settings-scope]').forEach(button => button.setAttribute('aria-pressed', String(button.dataset.settingsScope === (task ? 'task' : 'defaults'))));
  $('#settings-ultra').setAttribute('aria-checked', String(view.enabled));
  setText('#settings-ultra span', view.state);
  setText('#settings-recovery-state', task ? `${view.detail} · ${task.recoveries}/${view.policy.maxAttempts} recovery attempts · ${task.calls}/${view.policy.maxCalls} calls` : view.detail);
  const values = { 'settings-attempts': view.policy.maxAttempts, 'settings-calls': view.policy.maxCalls, 'settings-cost': view.policy.maxCostUsd ?? '', 'settings-timeout': view.policy.requestTimeoutMs / 1000, 'settings-stalls': view.policy.maxNoProgressTurns, 'settings-max-continuations': view.policy.maxContinuations ?? 24, 'settings-strategies': view.policy.strategies.join(', ') };
  for (const [id, value] of Object.entries(values)) { const el = $('#' + id); if (el) el.value = value; }
  const direct = catalogId(task?.providers?.[0] || (!task && newConversationProviders()[0]));
  $('label[for="settings-return"] small').textContent = direct ? 'Start the next message on the preferred model.' : 'After a fallback makes progress.';
  $('#settings-learning').closest('.setting-row').hidden = false;
  $('#settings-stalls').closest('label').hidden = direct;
  $('#settings-strategies').hidden = direct;
  $('label[for="settings-strategies"]').hidden = direct;
  $('#settings-strategies').nextElementSibling.hidden = direct;
  $('#settings-return').checked = view.policy.returnToPrimary;
  if ($('#settings-sticky-refusal')) $('#settings-sticky-refusal').checked = view.policy.stickyOnRefusal !== false;
  if ($('#settings-auto-continue')) $('#settings-auto-continue').checked = view.policy.autoContinue !== false;
  $('#settings-learning').checked = view.policy.learning;
  const qol = window.G0DQol?.get?.() || { sendKey: 'enter', autoOpenPreview: true, expandThinking: false, pauseBackdrop: false, completionChime: true, chatAutocorrect: false };
  $$('[name="qol-send-key"]').forEach(el => el.checked = el.value === qol.sendKey);
  $$('select[data-navigation-keys]').forEach(el => el.value = qol[el.dataset.navigationKeys] ?? el.options[0].value);
  if ($('#qol-chat-autocorrect')) $('#qol-chat-autocorrect').checked = qol.chatAutocorrect === true;
  if ($('#qol-auto-preview')) $('#qol-auto-preview').checked = qol.autoOpenPreview !== false;
  if ($('#qol-expand-thinking')) $('#qol-expand-thinking').checked = qol.expandThinking === true;
  if ($('#qol-completion-chime')) $('#qol-completion-chime').checked = qol.completionChime !== false;
  if ($('#qol-pause-backdrop')) $('#qol-pause-backdrop').checked = qol.pauseBackdrop === true;
  const curDiffMode = (typeof diffViewMode === 'string' && diffViewMode === 'split') ? 'split' : 'unified';
  $$('[name="qol-diff-mode"]').forEach(el => el.checked = el.value === curDiffMode);
  $$('[name="settings-mode"]').forEach(el => el.checked = el.value === view.policy.mode);
  $$('[name="settings-persona"]').forEach(el => el.checked = el.value === (task?.persona || prefs.persona || 'plinian'));
  $$('[name="settings-text-size"]').forEach(el => el.checked = el.value === (document.documentElement.dataset.textSize || 'comfortable'));
  $('#settings-execution').checked = task?.execution?.enabled === true;
  $('#settings-network').checked = task?.execution?.network === true;
  $('#settings-command-timeout').value = (task?.execution?.timeoutMs || 120000) / 1000;
  $('#settings-checks').value = task && settingsCheckDrafts.has(task.id) ? settingsCheckDrafts.get(task.id) : (task?.checks || []).map(check => check.command).join('\n');
  VerificationUI.sync('settings', task?.id || '', task ? selectedData?.suggestedChecks : []);
  setVisible('#settings-execution-section', Boolean(task));
  setVisible('#settings-tools-empty', !task);
  setVisible('#effective-prompt-section', Boolean(task));
  renderPermissionsSection();
  renderAlertsSettings();
  window.G0DThemes?.syncUI();
  syncSettingsLocks();
}

function renderAlertsSettings() {
  const api = window.G0DAlerts;
  if (!api) return;
  const p = api.get();
  const setChk = (id, val) => { const el = $(`#${id}`); if (el) el.checked = Boolean(val); };
  setChk('alerts-muted', p.muted);
  setChk('alerts-sounds-enabled', p.soundsEnabled);
  setChk('alerts-sound-unfocused', p.onlySoundWhenUnfocused);
  setChk('alerts-notifs-enabled', p.notificationsEnabled);
  setChk('alerts-only-unfocused', p.onlyWhenUnfocused);
  setChk('alerts-dock-bounce', p.dockBounce);
  if ($('#qol-completion-chime')) $('#qol-completion-chime').checked = !p.muted && p.soundsEnabled;
  const volEl = $('#alerts-volume');
  if (volEl) volEl.value = String(p.volume);
  setText('#alerts-volume-val', `${p.volume}%`);
  $$('[data-alert-pack]').forEach(btn => {
    const active = btn.dataset.alertPack === p.soundPack;
    btn.classList.toggle('is-active', active);
    btn.setAttribute('aria-checked', String(active));
  });
  for (const key of api.EVENT_KEYS) {
    setChk(`alerts-ev-${key}`, p.events[key] !== false);
  }
  const perm = api.getPermissionStatus();
  const pill = $('#alerts-perm-pill');
  const detail = $('#alerts-perm-detail');
  const allowBtn = $('#alerts-request-perm');
  const isNative = api.hasNativeBridge();
  if (pill) {
    pill.textContent = perm === 'granted' ? 'Granted' : perm === 'denied' ? 'Blocked' : perm === 'unsupported' ? 'Unavailable' : 'Not requested';
    pill.className = `alerts-perm-pill is-${perm === 'granted' ? 'granted' : perm === 'denied' ? 'denied' : 'default'}`;
  }
  if (detail) {
    const osNotifName = state?.hostPlatform === 'win32' ? 'Windows notification' : 'macOS Notification Center';
    const osNotifPath = state?.hostPlatform === 'win32'
      ? 'Blocked in Windows Settings → System → Notifications → G0DM0D3.'
      : 'Blocked in macOS Settings → Notifications → G0DM0D3.';
    detail.textContent = perm === 'granted'
      ? (isNative ? `${osNotifName} permission is granted for G0DM0D3.` : 'Browser notification permission is granted for this origin.')
      : perm === 'denied'
        ? (isNative ? osNotifPath : 'Blocked in your browser site settings for localhost.')
        : perm === 'unsupported'
          ? 'This environment does not expose OS notifications (audio chimes still work).'
          : 'Click Allow (or toggle Desktop Notifications on) to grant local banner permission.';
  }
  if (allowBtn) {
    allowBtn.hidden = perm !== 'default';
  }
  const dockRow = $('#alerts-dock-row');
  if (dockRow) dockRow.hidden = !isNative;
}
async function loadLearning() {
  const value = await api('/api/learning'), rows = value.stats || [];
  $('#learning-content').innerHTML = rows.length ? `<div class="learning-table" tabindex="0" role="region" aria-label="Local model outcomes"><table><thead><tr><th>Model / incident</th><th>Samples</th><th>Success / failure</th></tr></thead><tbody>${rows.slice(0, 30).map(row => `<tr><td>${escapeHTML(providerById(row.providerId)?.label || row.providerId)}<small>${escapeHTML(humanize(row.category))}</small></td><td>${escapeHTML(row.samples)}</td><td>${escapeHTML(row.successes)} / ${escapeHTML(row.failures)}</td></tr>`).join('')}</tbody></table></div>` : '<p class="field-help">Outcomes appear after useful work and adaptive recovery.</p>';
}
async function loadHooksSettings() {
  const listEl = $('#hooks-list');
  if (!listEl) return;
  try {
    const task = settingsTask();
    const qs = task ? `?taskId=${encodeURIComponent(task.id)}` : '';
    const { hooks } = await api(`/api/hooks${qs}`);
    const entries = [
      ...(hooks?.PreToolUse || []).map(h => ({ ...h, event: 'PreToolUse' })),
      ...(hooks?.PostToolUse || []).map(h => ({ ...h, event: 'PostToolUse' }))
    ];
    setText('#hooks-count-badge', `${entries.length} hook${entries.length === 1 ? '' : 's'}`);
    if (!entries.length) {
      listEl.innerHTML = '<p class="field-help">No active hooks found. Add <code>~/.g0dc0d3/hooks.json</code> (or set <code>G0D_ALLOW_PROJECT_HOOKS=1</code> for project hooks) to run deterministic pre/post checks inside the OS sandbox.</p>';
      return;
    }
    listEl.innerHTML = `<ul class="hooks-section-list">${entries.map(h =>
      `<li class="hooks-section-item"><span class="perm-action-pill perm-action-${h.event === 'PreToolUse' ? 'ask' : 'allow'}">${escapeHTML(h.event)}</span><code>${escapeHTML(h.tool)}</code>${h.pattern ? `<code class="perm-rule-pattern">${escapeHTML(h.pattern)}</code>` : ''}<code>${escapeHTML(h.command.slice(0, 90))}</code></li>`
    ).join('')}</ul>`;
  } catch (err) {
    listEl.innerHTML = `<p class="field-help">${escapeHTML(err.message)}</p>`;
  }
}

let modelsSubtab = 'connections';
let unifiedCatalogProvider = 'all';
const CATALOG_PROVIDERS = [
  { id: 'openrouter', label: 'OpenRouter', browserId: 'openrouter-browser', filterId: 'openrouter-filter' },
  { id: 'openai', label: 'OpenAI', browserId: 'openai-browser', filterId: 'openai-filter' },
  { id: 'anthropic', label: 'Anthropic', browserId: 'anthropic-browser', filterId: 'anthropic-filter' },
  { id: 'xai', label: 'xAI', browserId: 'xai-browser', filterId: 'xai-filter' },
  { id: 'gemini', label: 'Gemini', browserId: 'gemini-browser', filterId: 'gemini-filter' },
  { id: 'meta', label: 'Meta AI', browserId: 'meta-browser', filterId: 'meta-filter' },
  { id: 'venice', label: 'Venice', browserId: 'venice-browser', filterId: null },
];
function syncUnifiedCatalogBar() {
  const bar = $('#unified-catalog-bar');
  const pillsEl = $('#unified-catalog-pills');
  if (!bar || !pillsEl) return;
  const isCatalog = modelsSubtab === 'catalog';
  const connected = CATALOG_PROVIDERS.filter(p => {
    const el = $(`#${p.browserId}`);
    return el && !el.hidden && !el.classList.contains('hidden');
  });
  bar.classList.toggle('hidden', !isCatalog || connected.length === 0);
  if (!isCatalog || !connected.length) return;
  if (unifiedCatalogProvider !== 'all' && !connected.some(p => p.id === unifiedCatalogProvider)) {
    unifiedCatalogProvider = 'all';
  }
  const pills = [
    `<button type="button" class="transparency-cat-pill${unifiedCatalogProvider === 'all' ? ' active' : ''}" data-unified-cat="all">All (${connected.length})</button>`,
    ...connected.map(p => `<button type="button" class="transparency-cat-pill${unifiedCatalogProvider === p.id ? ' active' : ''}" data-unified-cat="${escapeHTML(p.id)}">${escapeHTML(p.label)}</button>`)
  ].join('');
  if (pillsEl.dataset.lastHtml !== pills) {
    pillsEl.dataset.lastHtml = pills;
    pillsEl.innerHTML = pills;
  }
  for (const p of CATALOG_PROVIDERS) {
    const el = $(`#${p.browserId}`);
    if (!el) continue;
    const hideByFilter = isCatalog && unifiedCatalogProvider !== 'all' && unifiedCatalogProvider !== p.id;
    el.classList.toggle('catalog-provider-filtered', hideByFilter);
  }
}
$('#unified-catalog-pills')?.addEventListener('click', event => {
  const btn = event.target.closest('[data-unified-cat]');
  if (!btn) return;
  unifiedCatalogProvider = btn.dataset.unifiedCat || 'all';
  syncUnifiedCatalogBar();
});
$('#unified-catalog-search')?.addEventListener('input', event => {
  const q = event.target.value || '';
  renderVeniceCatalog();
  for (const p of CATALOG_PROVIDERS) {
    if (!p.filterId) continue;
    const input = $(`#${p.filterId}`);
    if (!input) continue;
    if (input.value !== q) {
      input.value = q;
      input.dispatchEvent(new Event('input', { bubbles: true }));
    }
  }
});
function selectModelsSubtab(subtab) {
  if (subtab === 'routing' || subtab === 'overseer') {
    void selectSettingsPane('autonomy', { scrollTo: subtab === 'overseer' ? '#overseer-section' : '#ultra-router-section' });
    return;
  }
  modelsSubtab = ['connections', 'catalog'].includes(subtab) ? subtab : 'connections';
  $$('[role="tab"][data-models-subtab]').forEach(btn => {
    const active = btn.dataset.modelsSubtab === modelsSubtab;
    btn.classList.toggle('active', active);
    btn.setAttribute('aria-selected', String(active));
  });
  $$('#model-controls > [data-model-subtab]').forEach(el => {
    el.classList.toggle('model-subtab-hidden', el.dataset.modelSubtab !== modelsSubtab);
  });
  if (modelsSubtab === 'connections') refreshAcpStatus();
  else renderVeniceCatalog();
  syncUnifiedCatalogBar();
  let emptyEl = $('#models-catalog-empty');
  if (modelsSubtab === 'catalog') {
    const visibleCatalogCards = $$('#model-controls > [data-model-subtab="catalog"]').filter(el => !el.hidden && !el.classList.contains('hidden') && !el.classList.contains('model-subtab-hidden'));
    if (visibleCatalogCards.length === 0) {
      if (!emptyEl) {
        emptyEl = document.createElement('div');
        emptyEl.id = 'models-catalog-empty';
        emptyEl.className = 'settings-card';
        emptyEl.innerHTML = '<div class="settings-card-head"><h4>No browsable catalogs connected yet</h4><p>Connect an <strong>OpenAI</strong>, <strong>Anthropic</strong>, <strong>xAI</strong>, <strong>Gemini</strong>, <strong>Meta AI</strong>, <strong>OpenRouter</strong>, or <strong>Venice</strong> API key in <strong>Connections</strong> to browse and pin available models.</p></div><button type="button" class="button button-secondary" data-models-subtab="connections">Go to Connections</button>';
        $('#settings-pane-models')?.append(emptyEl);
      }
      emptyEl.hidden = false;
    } else if (emptyEl) {
      emptyEl.hidden = true;
    }
  } else if (emptyEl) {
    emptyEl.hidden = true;
  }
}

