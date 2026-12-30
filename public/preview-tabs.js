/* A bounded, chat-scoped list of build previews. Inactive previews do not run. */
'use strict';
window.G0DPreviewTabs = (() => {
  const icons = {
    preview: '<path d="M2 10q8-12 16 0-8 12-16 0Z"/><circle cx="10" cy="10" r="2.5"/>',
    code: '<path d="m6 6-4 4 4 4m8-8 4 4-4 4M11.5 4l-3 12"/>',
    desktop: '<rect x="2" y="3" width="16" height="11" rx="2"/><path d="M10 14v3m-3 0h6"/>',
    tablet: '<rect x="4" y="2" width="12" height="16" rx="2"/><path d="M9 15.5h2"/>',
    mobile: '<rect x="5.5" y="2" width="9" height="16" rx="2"/><path d="M9 15.5h2"/>',
    inspect: '<path d="M7 16H4a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1h11a1 1 0 0 1 1 1v3M9 9l9 3-4.5 1.5L12 18Z"/>',
    reload: '<path d="M16.4 8a6.5 6.5 0 1 0-.4 5M16.5 3v5h-5"/>',
    expand: '<path d="M3 8V3h5m4 0h5v5m0 4v5h-5m-4 0H3v-5"/>',
    shrink: '<path d="M8 3v5H3m14 0h-5V3M3 12h5v5m4 0v-5h5"/>',
    more: '<path d="M4 10h.1m5.9 0h.1m5.9 0h.1" stroke-width="3"/>',
    close: '<path d="m5 5 10 10M15 5 5 15"/>',
  };
  const icon = key => `<svg viewBox="0 0 20 20" aria-hidden="true">${icons[key]}</svg>`;
  const devices = { desktop: 'Desktop', tablet: 'Tablet', mobile: 'Mobile' };
  function toolbar({ label, entry, fileCount, isDocument, viewport }) {
    const title = escapeHTML(label);
    const hint = escapeHTML((entry || label) + (fileCount > 1 ? ' · ' + fileCount + ' files' : ''));
    const action = (key, name, attrs) => `<button type="button" class="preview-tool" ${attrs} aria-label="${name}" data-hint="${name}">${icon(key)}</button>`;
    const zoom = `<div class="preview-zoom" role="group" aria-label="Preview zoom">
      <button type="button" data-preview-zoom="-1" aria-label="Zoom out" title="Zoom out">−</button>
      <button type="button" data-preview-zoom="0" title="Reset preview zoom" aria-label="Reset preview zoom">100%</button>
      <button type="button" data-preview-zoom="1" aria-label="Zoom in" title="Zoom in">+</button>
    </div>`;
    return `<header class="artifact-toolbar preview-bar">
      <div class="preview-name" title="${hint}">${title}</div>
      ${isDocument ? `<div class="artifact-mode-switch" role="group" aria-label="View mode">
        <button type="button" class="artifact-mode-btn active" data-artifact-mode="preview" aria-label="Preview" data-hint="Preview" aria-pressed="true">${icon('preview')}<span>Preview</span></button>
        <button type="button" class="artifact-mode-btn" data-artifact-mode="code" aria-label="Code" data-hint="Code" aria-pressed="false">${icon('code')}<span>Code</span></button>
      </div>
      <details class="preview-picker">
        <summary class="preview-tool" aria-label="Viewport · ${devices[viewport]}" data-hint="Viewport · ${devices[viewport]}">${icon(viewport)}</summary>
        <div class="preview-options" role="group" aria-label="Viewport size">
          ${Object.entries(devices).map(([key, name]) => `<button type="button" data-preview-vp="${key}" aria-pressed="${key === viewport}">${icon(key)}${name}<small>${key === 'mobile' ? '390 px' : key === 'tablet' ? '768 px' : 'Fit'}</small></button>`).join('')}
        </div>
      </details>
      ${action('inspect', 'Inspect', 'data-preview-inspect aria-pressed="false"')}` : zoom}
      ${action('reload', 'Reload preview', 'data-preview-reload')}
      <details class="preview-more">
        <summary class="preview-tool" aria-label="More preview actions" data-hint="More actions">${icon('more')}</summary>
        <div class="preview-options" role="group" aria-label="Preview actions">
          ${isDocument ? `${zoom}<hr><button type="button" data-preview-qa title="Check desktop and mobile layouts">Run Auto-QA</button>
          <button type="button" data-preview-console aria-expanded="false">Console <small class="live-console-count">0</small></button><hr>` : ''}
          <button type="button" data-preview-download>Save file</button>
          ${isDocument ? `<button type="button" data-preview-export="pdf">Export PDF</button>
          <button type="button" data-preview-export="png">Export PNG</button>` : ''}
        </div>
      </details>
      ${action('expand', 'Fullscreen', 'data-preview-fullscreen aria-pressed="false"')}
      ${action('close', 'Close preview', 'data-preview-close')}
    </header>`;
  }

  function closeMenu(restoreFocus = false) {
    const menu = document.querySelector('.preview-bar details[open]');
    if (!menu) return;
    menu.open = false;
    if (restoreFocus) menu.querySelector('summary').focus({ preventScroll: true });
  }
  for (const event of ['pointerdown', 'focusin']) {
    document.addEventListener(event, e => {
      if (!e.target.closest('.preview-bar details[open]')) closeMenu();
    }, true);
  }
  window.addEventListener('blur', () => closeMenu());
  document.addEventListener('keydown', event => {
    if (event.key !== 'Escape' || !document.querySelector('.preview-bar details[open]')) return;
    event.preventDefault();
    event.stopPropagation();
    closeMenu(true);
  }, true);
  function setTool(button, name, image) {
    button.dataset.hint = name;
    button.setAttribute('aria-label', name);
    if (image) button.innerHTML = icon(image);
  }

  let tabs = [];
  let scope = null;
  let activeKey = null;
  const reset = () => { tabs = []; scope = null; activeKey = null; };
  function remember(options, session) {
    const nextScope = selectedId || null;
    if (scope !== nextScope) reset();
    scope = nextScope;
    const key = options.artifactKey || `${options.taskId || 'snippet'}:${session.entry}`;
    // Refreshes of the same workspace entry replace its tab rather than adding
    // one for every new content hash emitted by the agent.
    const index = tabs.findIndex(tab => tab.key === key || (options.taskId && tab.options.taskId === options.taskId && tab.entry === session.entry));
    const tab = { key, zoom: tabs[index]?.zoom ?? 100, entry: session.entry, title: options.title || session.entry || 'Preview', options: { ...options, auto: false } };
    if (index >= 0) tabs[index] = tab;
    else tabs.push(tab);
    if (tabs.length > 8) tabs.shift();
    activeKey = key;
  }
  async function activate(key) {
    const tab = tabs.find(item => item.key === key);
    if (!tab || scope !== (selectedId || null) || key === activeKey) return;
    await openLivePreview(tab.options);
    const current = document.querySelector('.preview-tab[aria-selected="true"]');
    (current?.getClientRects().length ? current : document.querySelector('.preview-bar [data-preview-close]'))?.focus({ preventScroll: true });
  }
  async function remove(key) {
    const index = tabs.findIndex(tab => tab.key === key);
    if (index < 0) return;
    tabs.splice(index, 1);
    if (key !== activeKey) { mount(document.querySelector('#artifact-dock')); return; }
    if (!tabs.length) { closeArtifactDock(); return; }
    activeKey = null;
    await activate(tabs[Math.min(index, tabs.length - 1)].key);
  }
  const dockElement = document.getElementById('artifact-dock');
  function previewHover(inside) {
    window.webkit?.messageHandlers?.previewHover?.postMessage(inside && Boolean(dockElement?.querySelector('.artifact-stage iframe')));
  }
  dockElement?.addEventListener('pointerenter', () => previewHover(true));
  dockElement?.addEventListener('pointerleave', () => previewHover(false));

  // Scale the rendered frame without touching its URL, document or sandbox.
  // Each preview tab owns its zoom until it closes.
  function zoomPreview(dock, step) {
    const stage = dock.querySelector('.artifact-stage');
    if (!stage?.querySelector('iframe')) return false;
    const tab = dock.querySelector('.preview-bar') && tabs.find(item => item.key === activeKey);
    const current = tab?.zoom ?? (Number(stage.dataset.zoom) || 100);
    const percent = step == null ? current : step === 0 ? 100 : Math.min(400, Math.max(50, current + step * 10));
    const center = (stage.scrollLeft + stage.clientWidth / 2) / Math.max(1, stage.scrollWidth);
    if (tab) tab.zoom = percent;
    stage.dataset.zoom = String(percent);
    stage.style.setProperty('--preview-scale', String(percent / 100));
    stage.toggleAttribute('data-enlarged', percent > 100);
    if (percent > 100) stage.scrollLeft = center * stage.scrollWidth - stage.clientWidth / 2;
    const code = dock.querySelector('.artifact-code-view');
    if (code) code.style.zoom = String(percent / 100);
    const reset = dock.querySelector('[data-preview-zoom="0"]');
    if (reset) {
      reset.textContent = percent + '%';
      reset.setAttribute('aria-label', 'Reset preview zoom, currently ' + percent + '%');
    }
    if (step != null && !reset?.getClientRects().length) window.toast?.('Preview ' + percent + '%');
    return true;
  }

  // The native View menu also calls this when a PDF plug-in owns keyboard focus.
  function zoomPanel(step) {
    if (document.querySelector('dialog[open]:not(#code-dock dialog)')) return false;
    const panels = '#artifact-dock, #coding-pane .tab-panel, #inspector, [data-split-body], #tree-preview';
    const target = document.querySelector(`:is(${panels}):hover`) ||
      document.activeElement?.closest(panels);
    if (!target?.getClientRects().length) return false;
    if (target.id === 'artifact-dock') return zoomPreview(target, step);
    const percent = step === 0 ? 100 : Math.min(200, Math.max(60, (Number(target.dataset.zoom) || 100) + step * 10));
    target.dataset.zoom = String(percent);
    target.style.zoom = String(percent / 100);
    window.toast?.('Panel ' + percent + '%');
    return true;
  }
  document.addEventListener('keydown', event => {
    if (event.defaultPrevented || !(event.metaKey || event.ctrlKey) || event.altKey || event.isComposing) return;
    const step = { '+': 1, '=': 1, '-': -1, '0': 0 }[event.key];
    if (step !== undefined && zoomPanel(step)) event.preventDefault();
  });
  function mount(dock) {
    if (!dock) return;
    dock.querySelector('.preview-tabs')?.remove();
    zoomPreview(dock);
    const strip = document.createElement('div');
    strip.className = 'preview-tabs';
    strip.hidden = tabs.length < 2;
    strip.setAttribute('role', 'tablist');
    strip.setAttribute('aria-label', 'Build previews');
    strip.innerHTML = tabs.map((tab, i) => `<span class="preview-tab-item"><button type="button" class="preview-tab" id="preview-tab-${i}" role="tab" aria-selected="${tab.key === activeKey}" aria-controls="preview-tab-panel" tabindex="${tab.key === activeKey ? 0 : -1}" data-preview-tab="${escapeHTML(tab.key)}" title="${escapeHTML(tab.title)} · Switching reloads the preview">${escapeHTML(tab.title)}</button><button type="button" class="preview-tab-close" data-preview-tab-close="${escapeHTML(tab.key)}" aria-label="Close preview ${escapeHTML(tab.title)}">×</button></span>`).join('');
    // Keep tab state local. A sibling :has() here makes unrelated typing recalculate styles.
    const toolbar = dock.querySelector('.artifact-toolbar');
    toolbar?.classList.toggle('has-tabs', !strip.hidden);
    toolbar?.after(strip);
    const panel = dock.querySelector('.artifact-stage');
    panel?.setAttribute('id', 'preview-tab-panel');
    if (strip.hidden) {
      panel?.removeAttribute('role');
      panel?.removeAttribute('aria-labelledby');
    } else {
      panel?.setAttribute('role', 'tabpanel');
      panel?.setAttribute('aria-labelledby', `preview-tab-${tabs.findIndex(tab => tab.key === activeKey)}`);
    }
    strip.onclick = event => {
      const close = event.target.closest('[data-preview-tab-close]');
      const tab = event.target.closest('[data-preview-tab]');
      if (close) void remove(close.dataset.previewTabClose);
      else if (tab) void activate(tab.dataset.previewTab);
    };
    strip.onkeydown = event => {
      const tab = event.target.closest('[role="tab"]');
      if (!tab) return;
      const index = tabs.findIndex(item => item.key === tab.dataset.previewTab);
      let next = index;
      if (event.key === 'ArrowRight') next = (index + 1) % tabs.length;
      else if (event.key === 'ArrowLeft') next = (index - 1 + tabs.length) % tabs.length;
      else if (event.key === 'Home') next = 0;
      else if (event.key === 'End') next = tabs.length - 1;
      else if (event.key === 'Delete') { event.preventDefault(); void remove(tabs[index].key); return; }
      else return;
      event.preventDefault();
      void activate(tabs[next].key);
    };
    if (!strip.hidden) strip.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }
  return Object.freeze({ remember, mount, reset, zoomPanel, zoomPreview, previewHover, toolbar, setTool, closeMenu, devices });
})();
