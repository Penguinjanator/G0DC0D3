// Input mappings and bounded page-side DOM helpers for the contained browser.
export const KEY_MAP = {
  Enter: { key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, text: '\r' },
  Tab: { key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9 },
  Escape: { key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 },
  Backspace: { key: 'Backspace', code: 'Backspace', windowsVirtualKeyCode: 8 },
  Delete: { key: 'Delete', code: 'Delete', windowsVirtualKeyCode: 46 },
  Space: { key: ' ', code: 'Space', windowsVirtualKeyCode: 32, text: ' ' },
  ArrowUp: { key: 'ArrowUp', code: 'ArrowUp', windowsVirtualKeyCode: 38 },
  ArrowDown: { key: 'ArrowDown', code: 'ArrowDown', windowsVirtualKeyCode: 40 },
  ArrowLeft: { key: 'ArrowLeft', code: 'ArrowLeft', windowsVirtualKeyCode: 37 },
  ArrowRight: { key: 'ArrowRight', code: 'ArrowRight', windowsVirtualKeyCode: 39 },
  Home: { key: 'Home', code: 'Home', windowsVirtualKeyCode: 36 },
  End: { key: 'End', code: 'End', windowsVirtualKeyCode: 35 },
  PageUp: { key: 'PageUp', code: 'PageUp', windowsVirtualKeyCode: 33 },
  PageDown: { key: 'PageDown', code: 'PageDown', windowsVirtualKeyCode: 34 },
};

export function parseKeySpec(rawKey) {
  const parts = String(rawKey || '').split('+').map(s => s.trim()).filter(Boolean);
  let modifiers = 0;
  let main = parts.pop() || '';
  for (const mod of parts) {
    const m = mod.toLowerCase();
    if (m === 'alt' || m === 'option') modifiers |= 1;
    else if (m === 'control' || m === 'ctrl') modifiers |= 2;
    else if (m === 'meta' || m === 'cmd' || m === 'command') modifiers |= 4;
    else if (m === 'shift') modifiers |= 8;
  }
  const base = Object.hasOwn(KEY_MAP, main) ? KEY_MAP[main] : {
    key: main,
    ...(main.length === 1 ? { text: modifiers ? undefined : main, windowsVirtualKeyCode: main.toUpperCase().charCodeAt(0) } : {}),
  };
  return { ...base, ...(modifiers ? { modifiers } : {}) };
}

export const DEEP_QUERY_HELPERS = `
  const INTERACTIVE_SEL = 'a[href], button, input, textarea, select, canvas, [role="button"], [role="link"], [role="textbox"], [role="checkbox"], [role="radio"], [role="tab"], [role="combobox"], [role="menuitem"], [contenteditable="true"], summary, [onclick]';
  function collectRoots(root, out) {
    out.push(root);
    const all = root.querySelectorAll ? root.querySelectorAll('*') : [];
    for (const n of all) {
      if (n.shadowRoot) collectRoots(n.shadowRoot, out);
    }
    return out;
  }
  function queryAllDeep(selector, root = document) {
    const roots = collectRoots(root, []);
    const seen = new Set();
    const hits = [];
    for (const r of roots) {
      let list = [];
      try { list = r.querySelectorAll(selector); } catch {}
      for (const el of list) {
        if (!seen.has(el)) { seen.add(el); hits.push(el); }
      }
    }
    return hits;
  }
  function isVisibleEl(el) {
    if (!el || !el.isConnected) return false;
    const st = window.getComputedStyle(el);
    if (!st || st.display === 'none' || st.visibility === 'hidden' || Number(st.opacity) === 0) return false;
    const r = el.getBoundingClientRect();
    return r.width >= 2 && r.height >= 2;
  }
  function implicitRole(el) {
    const explicit = (el.getAttribute?.('role') || '').trim().toLowerCase();
    if (explicit) return explicit;
    const tag = el.tagName?.toLowerCase() || '';
    if (tag === 'a') return 'link';
    if (tag === 'button') return 'button';
    if (tag === 'textarea') return 'textbox';
    if (tag === 'select') return 'combobox';
    if (tag === 'input') {
      const t = (el.type || 'text').toLowerCase();
      if (t === 'checkbox') return 'checkbox';
      if (t === 'radio') return 'radio';
      if (['button', 'submit', 'reset'].includes(t)) return 'button';
      return 'textbox';
    }
    return tag;
  }
  function accessibleLabel(el) {
    const tag = el.tagName?.toLowerCase() || '';
    const autocomplete = (el.getAttribute?.('autocomplete') || '').toLowerCase().split(/\\s+/);
    const sensitive = el.type === 'password' || autocomplete.some(token => token.startsWith('cc-') || ['one-time-code', 'current-password', 'new-password'].includes(token));
    const labelledBy = (el.getAttribute?.('aria-labelledby') || '').split(/\\s+/).map(id => el.getRootNode?.().getElementById?.(id)?.textContent || '').join(' ').trim();
    const label = [...(el.labels || [])].map(l => l.innerText || l.textContent || '').join(' ').trim();
    return String(labelledBy || el.getAttribute?.('aria-label') || label || el.innerText || el.getAttribute?.('placeholder') || el.getAttribute?.('title') || (!sensitive && el.value) || '').replace(/\\s+/g, ' ').trim();
  }
  function findBySemantic({ role, name, tag, fieldName, id, testId, allowSubstring = true } = {}) {
    const wantRole = String(role || '').trim().toLowerCase();
    const wantName = String(name || '').trim().toLowerCase();
    const wantTag = String(tag || '').trim().toLowerCase();
    const wantField = String(fieldName || '').trim().toLowerCase();
    if (id) {
      const byId = queryAllDeep('#' + CSS.escape(id)).filter(isVisibleEl);
      if (byId.length === 1) return { el: byId[0] };
    }
    if (testId) {
      const byTid = queryAllDeep('[data-testid="' + String(testId).replace(/["\\\\]/g, '\\\\$&') + '"]').filter(isVisibleEl);
      if (byTid.length === 1) return { el: byTid[0] };
    }
    if (!wantRole && !wantName && !wantField) {
      return { error: 'BROWSER_ELEMENT_NOT_FOUND', message: 'Element not found; take a new snapshot.' };
    }
    const pool = queryAllDeep(INTERACTIVE_SEL).filter(isVisibleEl);
    const matchesRole = el => {
      if (wantTag && el.tagName.toLowerCase() !== wantTag) return false;
      if (!wantRole) return true;
      const r = implicitRole(el);
      return r === wantRole || el.tagName.toLowerCase() === wantRole;
    };
    const exact = [];
    const partial = [];
    for (const el of pool) {
      if (!matchesRole(el)) continue;
      if (wantField && String(el.name || '').trim().toLowerCase() !== wantField) continue;
      if (!wantName) {
        exact.push(el);
        continue;
      }
      const lbl = accessibleLabel(el).toLowerCase();
      if (lbl === wantName) exact.push(el);
      else if (allowSubstring && lbl.includes(wantName)) partial.push(el);
    }
    const chosen = exact.length ? exact : partial;
    if (chosen.length === 1) return { el: chosen[0] };
    if (chosen.length > 1) {
      return { error: 'BROWSER_TARGET_AMBIGUOUS', message: 'Semantic target matches ' + chosen.length + ' elements; pass a snapshot ref or more specific selector.' };
    }
    return { error: 'BROWSER_ELEMENT_NOT_FOUND', message: 'Element not found; take a new snapshot.' };
  }
  function getTarget(ref, selector, semantic = null) {
    if (ref) {
      const store = globalThis.__g0dBrowserRefs;
      const el = store?.refs.get(ref)?.deref();
      if (el?.isConnected) return { el };
      return { error: 'BROWSER_ELEMENT_NOT_FOUND', message: 'Snapshot reference is stale; take a new snapshot.' };
    }
    if (selector) {
      const hits = queryAllDeep(selector);
      if (hits.length > 1) return { error: 'BROWSER_TARGET_AMBIGUOUS', message: 'Selector matches multiple elements; use a snapshot ref or a more specific selector.' };
      return hits.length ? { el: hits[0] } : { error: 'BROWSER_ELEMENT_NOT_FOUND', message: 'Element not found; take a new snapshot.' };
    }
    if (semantic && (semantic.role || semantic.name)) {
      return findBySemantic({ role: semantic.role, name: semantic.name, allowSubstring: true });
    }
    return { error: 'BROWSER_TARGET_REQUIRED', message: 'Provide a snapshot ref, selector, role/name, or x/y coordinates.' };
  }
  function isDisabled(el) {
    for (let n = el; n; n = n.parentElement || n.getRootNode?.().host) {
      if (n.inert || n.getAttribute?.('aria-disabled') === 'true') return true;
    }
    return Boolean(el.disabled || el.matches?.(':disabled'));
  }
  function isEditable(el) {
    return !isDisabled(el) && !el.readOnly && el.getAttribute('aria-readonly') !== 'true' && (el.isContentEditable || el.tagName === 'TEXTAREA' ||
      (el.tagName === 'INPUT' && !['button','checkbox','color','file','hidden','image','radio','range','reset','submit'].includes(el.type)));
  }
  function deepActiveElement() {
    let active = document.activeElement;
    while (active && active.shadowRoot && active.shadowRoot.activeElement) {
      active = active.shadowRoot.activeElement;
    }
    return active;
  }
`;

// A permission probe must not take a new snapshot, focus a field, scroll,
// create references or include form values. The raw result stays in the host.
export const REVIEW_TARGET_SCRIPT = `(({ ref, selector, role, name, action, x, y }) => {
  ${DEEP_QUERY_HELPERS}
  const doc = { url: location.href, document: performance.timeOrigin };
  if (!['click','double_click','type','press','select','hover','drag','upload'].includes(action)) return doc;
  const coordinate = Number.isFinite(x) && Number.isFinite(y);
  const semantic = role || name ? { role, name } : null;
  const el = coordinate ? document.elementFromPoint(x, y) :
    ref || selector || semantic ? getTarget(ref, selector, semantic).el : ['press','type'].includes(action) ? deepActiveElement() : null;
  if (!el || el === document.body) return null;
  const control = el.closest('a,button,input,select,textarea,[role]') || el;
  const sensitive = action === 'upload' || control.type === 'password' || control.type === 'file' ||
    /(?:cc-|one-time-code|password|webauthn)/i.test(control.autocomplete || '');
  const label = sensitive ? '' : control.getAttribute('aria-label') || control.getAttribute('title') ||
    (control.matches('button,a,summary') && !control.isContentEditable ? control.textContent : '');
  const submit = Boolean(control.form && ['submit','image'].includes(control.type));
  return { ...doc, coordinate, sensitive, submit, tag: control.localName,
    label: String(label || '').trim().slice(0, 240),
    destination: control.href || (control.form && (control.formAction || control.form.action)) || '' };
})`;

export const SNAPSHOT_SCRIPT = `(({ maxChars, maxElements = 80, query, role, namespace, sequence, ref, selector }) => {
  ${DEEP_QUERY_HELPERS}
  const target = ref || selector ? getTarget(ref, selector) : null;
  if (target?.error) return target;
  const root = target?.el || document.body || document.documentElement;
  let refs = globalThis.__g0dBrowserRefs;
  if (!refs || refs.namespace !== namespace) {
    refs = globalThis.__g0dBrowserRefs = { namespace, nodes: new WeakMap(), refs: new Map(), meta: new Map() };
  }
  if (!refs.meta) refs.meta = new Map();
  for (const [k, weak] of refs.refs) {
    if (!weak.deref()?.isConnected) refs.refs.delete(k);
  }
  const nodes = [...(root.matches?.(INTERACTIVE_SEL) ? [root] : []), ...queryAllDeep(INTERACTIVE_SEL, root)];
  const vh = window.innerHeight || 800;
  const vw = window.innerWidth || 1280;
  const activeModal = queryAllDeep('dialog[open], [role="dialog"]:not([hidden]), [aria-modal="true"]:not([hidden])')
    .find(el => el.getClientRects().length && getComputedStyle(el).visibility !== 'hidden');
  const filterQuery = String(query || '').trim().toLowerCase();
  const filterRole = String(role || '').trim().toLowerCase();
  const elemLimit = Math.max(10, Math.min(300, Number(maxElements) || 80));
  const candidates = [];
  for (const el of nodes) {
    const style = window.getComputedStyle(el);
    if (!style || style.display === 'none' || style.visibility === 'hidden' || Number(style.opacity) === 0) continue;
    const r = el.getBoundingClientRect();
    if (r.width < 2 || r.height < 2) continue;
    const tag = el.tagName.toLowerCase();
    const effRole = implicitRole(el);
    if (filterRole && effRole !== filterRole && tag !== filterRole) continue;
    const rawText = accessibleLabel(el) || (tag === 'canvas' ? 'canvas ' + Math.round(r.width) + 'x' + Math.round(r.height) : '');
    if (filterQuery) {
      const hay = (rawText + ' ' + (el.name || '') + ' ' + (el.id || '') + ' ' + (el.getAttribute('data-testid') || '') + ' ' + (el.getAttribute('placeholder') || '') + ' ' + (el.href || '') + ' ' + effRole).toLowerCase();
      if (!hay.includes(filterQuery)) continue;
    }
    const inModal = activeModal ? (activeModal.contains(el) || (el.getRootNode?.()?.host && activeModal.contains(el.getRootNode().host))) : false;
    const inViewport = r.bottom > 0 && r.top < vh && r.right > 0 && r.left < vw;
    const priority = inModal ? 0 : inViewport ? 1 : 2;
    candidates.push({ el, r, priority, rawText });
  }
  candidates.sort((a, b) => a.priority - b.priority);
  const elements = [];
  let idx = 0;
  for (const { el, r, rawText } of candidates) {
    if (elements.length >= elemLimit) break;
    let elRef = refs.nodes.get(el);
    if (!elRef) {
      elRef = 'e' + namespace + '-' + sequence.toString(36) + '-' + (++idx).toString(36);
      refs.nodes.set(el, elRef);
    }
    refs.refs.set(elRef, new WeakRef(el));
    const tag = el.tagName.toLowerCase();
    const roleAttr = el.getAttribute('role') || (tag === 'a' ? 'link' : tag === 'button' ? 'button' : tag);
    const autocomplete = (el.getAttribute('autocomplete') || '').toLowerCase().split(/\\s+/);
    const sensitive = el.type === 'password' || autocomplete.some(token => token.startsWith('cc-') || ['one-time-code', 'current-password', 'new-password'].includes(token));
    refs.meta.set(elRef, {
      tag,
      role: implicitRole(el),
      label: sensitive ? '' : rawText.slice(0, 120),
      name: String(el.name || '').slice(0, 64),
      id: String(el.id || '').slice(0, 64),
      testId: String(el.getAttribute('data-testid') || '').slice(0, 64),
    });
    if (refs.meta.size > 600) {
      const oldestKey = refs.meta.keys().next().value;
      if (oldestKey) refs.meta.delete(oldestKey);
    }
    const isCheck = tag === 'input' && (el.type === 'checkbox' || el.type === 'radio');
    const stateFlags = [];
    if (el.getAttribute('aria-expanded') === 'true') stateFlags.push('expanded');
    if (el.getAttribute('aria-selected') === 'true') stateFlags.push('selected');
    if (el.getAttribute('aria-checked') === 'true') stateFlags.push('checked');
    if (el.getAttribute('aria-invalid') === 'true') stateFlags.push('invalid');
    const selectOpts = tag === 'select'
      ? [...el.options].slice(0, 12).map(o => (o.textContent || o.value || '').trim().slice(0, 60)).filter(Boolean)
      : null;
    const entry = {
      ref: elRef,
      tag,
      role: roleAttr,
      text: rawText.slice(0, 120),
      ...(el.type ? { type: String(el.type).slice(0, 32) } : {}),
      ...(el.name ? { name: String(el.name).slice(0, 64) } : {}),
      ...(isCheck ? { value: el.checked ? 'checked' : 'unchecked' } : (tag === 'input' || tag === 'textarea' || tag === 'select' ? { value: sensitive ? '[redacted]' : String(el.value || '').slice(0, 120) } : {})),
      ...(tag === 'a' && el.href ? { href: String(el.href).slice(0, 240) } : {}),
      ...(isDisabled(el) ? { disabled: true } : {}),
      ...(stateFlags.length ? { state: stateFlags.join(',') } : {}),
      ...(selectOpts?.length ? { options: selectOpts } : {}),
      rect: { x: Math.round(r.left), y: Math.round(r.top), w: Math.round(r.width), h: Math.round(r.height) },
    };
    elements.push(entry);
  }
  function collectDeepText(root) {
    let out = '';
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT);
    let node;
    while ((node = walker.nextNode())) {
      if (node.nodeType === 1) {
        const tag = node.tagName;
        if (tag === 'SCRIPT' || tag === 'STYLE' || tag === 'NOSCRIPT') continue;
        if (node.shadowRoot) out += ' ' + collectDeepText(node.shadowRoot);
      } else if (node.nodeType === 3) {
        const p = node.parentElement;
        if (!p || p.tagName === 'SCRIPT' || p.tagName === 'STYLE' || p.tagName === 'NOSCRIPT') continue;
        const st = window.getComputedStyle(p);
        if (st && (st.display === 'none' || st.visibility === 'hidden')) continue;
        const t = node.nodeValue.trim();
        if (t) out += (out ? ' ' : '') + t;
      }
    }
    return out;
  }
  let bodyText = (root.innerText || root.textContent || '').replace(/[ \\t]+/g, ' ').replace(/\\n{3,}/g, '\\n\\n').trim();
  const shadowHosts = [...(root.shadowRoot ? [root] : []), ...queryAllDeep('*', root).filter(el => el.shadowRoot)];
  if (shadowHosts.length) {
    const shadowText = shadowHosts.map(h => collectDeepText(h.shadowRoot)).filter(Boolean).join('\\n').replace(/[ \\t]+/g, ' ').trim();
    if (shadowText) bodyText = bodyText ? bodyText + '\\n' + shadowText : shadowText;
  }
  const truncated = bodyText.length > maxChars;
  const maxY = Math.max(0, Math.round((document.documentElement?.scrollHeight || document.body?.scrollHeight || vh) - vh));
  return {
    url: location.href,
    title: document.title || '',
    viewport: { width: vw, height: vh },
    scroll: { x: Math.max(0, Math.round(window.scrollX || 0)), y: Math.max(0, Math.round(window.scrollY || 0)), maxY },
    text: truncated ? bodyText.slice(0, maxChars) + '\\n[…truncated…]' : bodyText,
    truncated,
    elements,
    dialogOpen: Boolean(activeModal),
    elementCount: candidates.length,
    elementsTruncated: candidates.length > elements.length,
    ...(target ? { scope: { ...(ref ? { ref } : { selector }) } } : {}),
  };
})`;

// Wait for a visible, stable, uncovered semantic target before resolving its
// input point. Explicit x/y actions remain literal.
export const TARGET_POINT_SCRIPT = `(async ({ ref, selector, role, name, editable, allowDisabled }) => {
  ${DEEP_QUERY_HELPERS}
  const deadline = performance.now() + 3500;
  let previous = null;
  let scrolled = null;
  let failure = { error: 'BROWSER_ELEMENT_NOT_FOUND', message: 'Target is not visible.' };
  const semantic = role || name ? { role, name } : null;
  while (performance.now() < deadline) {
    const target = getTarget(ref, selector, semantic);
    if (target.error) return target;
    const el = target.el;
    if (!allowDisabled && isDisabled(el)) return { error: 'BROWSER_ELEMENT_DISABLED', message: 'Target is disabled or inert.' };
    if (editable && !isEditable(el)) return { error: 'BROWSER_ELEMENT_NOT_EDITABLE', message: 'Target is not an editable field.' };
    if (scrolled !== el) { el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' }); scrolled = el; }
    const r = el.getBoundingClientRect();
    const st = getComputedStyle(el);
    const left = Math.max(0, r.left), right = Math.min(innerWidth, r.right);
    const top = Math.max(0, r.top), bottom = Math.min(innerHeight, r.bottom);
    const visible = st.display !== 'none' && st.visibility !== 'hidden' && Number(st.opacity) !== 0 && right - left >= 1 && bottom - top >= 1;
    const stable = previous?.el === el && ['x','y','width','height'].every(k => Math.abs(previous[k] - r[k]) < 0.25);
    if (visible && stable) {
      const x = (left + right) / 2, y = (top + bottom) / 2;
      let hit = document.elementFromPoint(x, y);
      while (hit?.shadowRoot) { const inner = hit.shadowRoot.elementFromPoint(x, y); if (!inner || inner === hit) break; hit = inner; }
      let received = false;
      for (let n = hit; n; n = n.parentElement || n.getRootNode?.().host) {
        if (n === el) { received = true; break; }
      }
      if (received) {
        // Do not infer a reversible dialog transition from a form submission.
        const button = el.closest('button, input[type="button"]') || el.closest('[role="button"]');
        const nonSubmitButton = Boolean(button && !(button.form && ['submit', 'image'].includes(button.type)));
        return { x, y, w: r.width, h: r.height, tag: el.tagName.toLowerCase(), nonSubmitButton, ...(target.recovered ? { recovered: true } : {}) };
      }
      failure = { error: 'BROWSER_ELEMENT_OCCLUDED', message: 'Another element covers this target; dismiss it or take a new snapshot.' };
    } else {
      failure = { error: visible ? 'BROWSER_ELEMENT_UNSTABLE' : 'BROWSER_ELEMENT_NOT_FOUND', message: visible ? 'Target is still moving; retry after the page settles.' : 'Target is not visible.' };
    }
    previous = { el, x: r.x, y: r.y, width: r.width, height: r.height };
    await new Promise(resolve => { const timer = setTimeout(resolve, 50); requestAnimationFrame(() => { clearTimeout(timer); resolve(); }); });
  }
  return failure;
})`;

export const FILE_INPUT_SCRIPT = `(({ ref, selector, role, name }) => {
  ${DEEP_QUERY_HELPERS}
  const semantic = role || name ? { role, name } : null;
  const target = getTarget(ref, selector, semantic);
  if (target.error) throw new Error(target.error + ':' + target.message);
  const el = target.el;
  if (!el || el.tagName !== 'INPUT' || String(el.type || '').toLowerCase() !== 'file') {
    throw new Error('BROWSER_NOT_FILE_INPUT:Target is not an <input type="file"> element.');
  }
  if (isDisabled(el)) throw new Error('BROWSER_ELEMENT_DISABLED:File input is disabled.');
  return el;
})`;

export const CONTAINMENT_INIT_SCRIPT = `(() => {
  // Keep links, forms, base targets, and window.open() inside the same contained tab so secondary tabs never bypass CDP Fetch interception.
  const SAFE_TARGETS = new Set(['', '_self', '_parent', '_top']);
  const scrubTarget = el => {
    if (!el || !el.getAttribute) return;
    const t = String(el.getAttribute('target') || '').trim().toLowerCase();
    if (t && !SAFE_TARGETS.has(t)) el.removeAttribute('target');
    const ft = String(el.getAttribute('formtarget') || '').trim().toLowerCase();
    if (ft && !SAFE_TARGETS.has(ft)) el.removeAttribute('formtarget');
  };
  const scrubBaseTargets = () => {
    try { document.querySelectorAll('base[target]').forEach(scrubTarget); } catch {}
  };
  window.open = function(url) {
    if (typeof url === 'string' && /^https?:|^\\//i.test(url.trim())) {
      try { location.assign(url); return window; } catch {}
    }
    return null;
  };
  document.addEventListener('click', ev => {
    scrubBaseTargets();
    const el = ev.target && ev.target.closest ? ev.target.closest('a[href], area[href], button[formtarget], input[formtarget]') : null;
    if (el) scrubTarget(el);
    if (el && el.form) scrubTarget(el.form);
  }, true);
  document.addEventListener('submit', ev => {
    scrubBaseTargets();
    if (ev.target) scrubTarget(ev.target);
    if (ev.submitter) scrubTarget(ev.submitter);
  }, true);
  if (typeof HTMLFormElement !== 'undefined' && HTMLFormElement.prototype?.submit) {
    const origSubmit = HTMLFormElement.prototype.submit;
    HTMLFormElement.prototype.submit = function() {
      scrubBaseTargets();
      scrubTarget(this);
      return origSubmit.apply(this, arguments);
    };
  }
})();`;

export const FOCUSED_FIELD_SCRIPT = `(({ ref, selector, role, name, clear }) => {
  ${DEEP_QUERY_HELPERS}
  const el = deepActiveElement();
  const semantic = role || name ? { role, name } : null;
  const target = ref || selector || semantic ? getTarget(ref, selector, semantic).el : el;
  if (!el || target !== el || !isEditable(el)) return false;
  if (clear) {
    if ('value' in el) {
      const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
      const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
      if (setter) setter.call(el, '');
      else el.value = '';
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
    } else if (el.isContentEditable) {
      el.textContent = '';
      el.dispatchEvent(new Event('input', { bubbles: true }));
    }
  }
  return el.isConnected && deepActiveElement() === el && isEditable(el) && (!(ref || selector || semantic) || getTarget(ref, selector, semantic).el === el);
})`;

export const FOCUS_TARGET_SCRIPT = `(({ ref, selector, role, name }) => {
  ${DEEP_QUERY_HELPERS}
  const semantic = role || name ? { role, name } : null;
  const el = getTarget(ref, selector, semantic).el;
  if (!el || isDisabled(el)) return false;
  el.focus({ preventScroll: true });
  return el.isConnected && deepActiveElement() === el;
})`;

export const SCROLL_SCRIPT = `(({ ref, selector, role, name, dx, dy }) => {
  ${DEEP_QUERY_HELPERS}
  const semantic = role || name ? { role, name } : null;
  if (!ref && !selector && !semantic) { window.scrollBy({ left: dx, top: dy, behavior: 'instant' }); return { ok: true }; }
  const target = getTarget(ref, selector, semantic);
  if (target.error) return target;
  if (typeof target.el.scrollBy !== 'function') return { error: 'BROWSER_NOT_SCROLLABLE', message: 'Target does not support scrolling.' };
  target.el.scrollBy({ left: dx, top: dy, behavior: 'instant' });
  return { ok: true };
})`;

export const GROUNDING_SCRIPT = `(() => {
  const sel = 'a[href],button,input,select,textarea,[role="button"],[role="link"],[tabindex]:not([tabindex="-1"])';
  const nodes = [...document.querySelectorAll(sel)];
  const out = [];
  for (const el of nodes) {
    if (out.length >= 40) break;
    const r = el.getBoundingClientRect();
    if (r.width < 6 || r.height < 6) continue;
    if (r.bottom < 0 || r.right < 0 || r.top > window.innerHeight || r.left > window.innerWidth) continue;
    const cs = getComputedStyle(el);
    if (cs.visibility === 'hidden' || cs.display === 'none' || Number(cs.opacity) === 0) continue;
    const label = (el.innerText || el.getAttribute('aria-label') || el.getAttribute('placeholder') || el.getAttribute('title') || el.name || el.id || el.tagName).replace(/\\s+/g, ' ').trim().slice(0, 48);
    out.push({ id: out.length + 1, tag: el.tagName.toLowerCase(), label, x: Math.round(r.left), y: Math.round(r.top), w: Math.round(r.width), h: Math.round(r.height) });
  }
  return { elements: out, viewport: { width: window.innerWidth, height: window.innerHeight } };
})()`;

export const SELECT_SCRIPT = `(({ ref, selector, role, name, text }) => {
  ${DEEP_QUERY_HELPERS}
  const semantic = role || name ? { role, name } : null;
  const target = getTarget(ref, selector, semantic);
  if (target.error) return target;
  const el = target.el;
  if (!el || el.tagName !== 'SELECT') return { ok: false, reason: 'not_found' };
  if (isDisabled(el)) return { error: 'BROWSER_ELEMENT_DISABLED', message: 'Select is disabled.' };
  const want = String(text ?? '');
  const opts = [...el.options];
  const match = opts.find(o => o.value === want) || opts.find(o => o.textContent.trim().toLowerCase() === want.trim().toLowerCase());
  if (!match) return { ok: false, reason: 'option_missing', options: opts.slice(0, 12).map(o => o.textContent.trim() + ' (' + o.value + ')') };
  if (match.disabled || match.parentElement?.disabled) return { error: 'BROWSER_ELEMENT_DISABLED', message: 'Option is disabled.' };
  const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')?.set;
  if (setter) setter.call(el, match.value);
  else el.value = match.value;
  el.dispatchEvent(new Event('input', { bubbles: true }));
  el.dispatchEvent(new Event('change', { bubbles: true }));
  return { ok: true };
})`;

export const WAIT_MATCH_SCRIPT = `(({ ref, selector, role, name, text }) => {
  ${DEEP_QUERY_HELPERS}
  const semantic = role || name ? { role, name } : null;
  const sel = ref || selector || semantic;
  const txt = String(text || '').toLowerCase();
  let selOk = !sel;
  if (sel) {
    const el = getTarget(ref, selector, semantic).el;
    if (el) {
      const st = window.getComputedStyle(el);
      const r = el.getBoundingClientRect();
      selOk = Boolean(st && st.display !== 'none' && st.visibility !== 'hidden' && Number(st.opacity) !== 0 && r.width >= 1 && r.height >= 1);
    }
  }
  let txtOk = !txt;
  if (txt) {
    let allText = (document.body?.innerText || '').toLowerCase();
    if (!allText.includes(txt)) {
      for (const h of queryAllDeep('*')) {
        if (h.shadowRoot && String(h.shadowRoot.textContent || '').toLowerCase().includes(txt)) { txtOk = true; break; }
      }
    } else {
      txtOk = true;
    }
  }
  return selOk && txtOk;
})`;
