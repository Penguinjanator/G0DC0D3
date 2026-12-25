// Project creation and task settings share a single line-based check format.
// Detected scripts are suggestions only. Never change the command grant here.
const VerificationUI = (() => {
  const isFile = command => /^\s*@(?:json|file)\b/i.test(command);
  const lines = input => input.value.split('\n').map(s => s.trim()).filter(Boolean);
  const types = ['string', 'integer', 'number', 'boolean', 'array', 'object', 'null'];
  function checks(input, original = []) {
    const unused = [...original], names = new Set(original.map(c => c.name));
    return lines(input).map((command, i) => {
      const found = unused.findIndex(c => c.command === command);
      if (found >= 0) return unused.splice(found, 1)[0];
      let n = i + 1;
      while (names.has('Project check ' + n)) ++n;
      const name = 'Project check ' + n;
      names.add(name);
      return { name, command };
    });
  }

  function mount(input, execution) {
    const box = document.createElement('section');
    box.className = 'verify';
    box.setAttribute('aria-label', 'Verification');
    box.innerHTML = `
      <div class="verify-head"><strong>Verification</strong>
        <button type="button" class="button button-quiet verify-text" aria-pressed="false">Edit as text</button>
      </div>
      <div class="verify-list"></div>
      <div class="verify-suggest"></div>
      <button type="button" class="button button-secondary verify-add" aria-expanded="false">+ Add check</button>
      <div class="verify-editor" hidden>
        <select aria-label="Check type" class="verify-kind">
          <option value="command">Run a command</option><option value="file">Check a file exists</option><option value="json">Verify JSON fields</option>
        </select>
        <input class="verify-value" type="text" autocomplete="off" maxlength="16000">
        <div class="verify-json" hidden>
          <small>Require exactly these top-level fields and types.</small>
          <div class="verify-fields"></div>
          <button type="button" class="button button-quiet verify-more">+ Field</button>
        </div>
        <div class="verify-buttons">
          <button type="button" class="button button-quiet verify-cancel">Cancel</button>
          <button type="button" class="button button-secondary verify-apply">Add</button>
        </div>
      </div>
      <small class="verify-error" role="alert"></small>
      <small class="verify-help"></small>`;
    input.before(box);
    const get = name => box.querySelector('.verify-' + name);
    get('head').after(input);
    const editor = get('editor'), kind = get('kind'), value = get('value'), fields = get('fields');
    let scope, suggestions = [], editing = -1;
    const fail = message => { get('error').textContent = message; };
    function addField(name = '', type = 'string') {
      const row = document.createElement('div');
      row.className = 'verify-field';
      row.innerHTML = '<input type="text" placeholder="Field name" aria-label="Field name" autocomplete="off"><select aria-label="Field type"></select><button type="button" class="button button-quiet" aria-label="Remove field">×</button>';
      row.firstChild.value = name;
      const select = row.querySelector('select');
      select.append(...types.map(t => new Option(t, t)));
      select.value = type;
      row.lastChild.onclick = () => { row.remove(); if (!fields.children.length) addField(); };
      fields.append(row);
      return row.firstChild;
    }
    function changeKind() {
      get('json').hidden = kind.value !== 'json';
      value.placeholder = { command: 'npm test', file: 'docs/report.pdf', json: 'report.json' }[kind.value];
      value.setAttribute('aria-label', kind.value === 'command' ? 'Command' : 'Project-relative file path');
      fail('');
    }
    function edit(index = -1) {
      const line = lines(input)[index] || '';
      const match = line.match(/^@(file|json)\s+(.+)$/i);
      kind.value = match ? match[1].toLowerCase() : 'command';
      const [path, ...specs] = (match?.[2] || '').split(/\s+/);
      value.value = kind.value === 'file' ? match[2] : kind.value === 'json' ? path : line;
      fields.replaceChildren();
      if (kind.value === 'json' && specs.length) {
        for (const spec of specs) addField(...spec.split(':'));
      } else addField();
      changeKind();
      editing = index;
      editor.hidden = false;
      get('add').setAttribute('aria-expanded','true');
      get('apply').textContent = index < 0 ? 'Add' : 'Update';
      render();
      (line ? value : kind).focus();
    }
    function close() {
      editor.hidden = true;
      editing = -1;
      fields.replaceChildren();
      value.value = '';
      get('add').setAttribute('aria-expanded','false');
      fail('');
    }
    function setLines(next) {
      close();
      input.value = next.join('\n');
      input.dispatchEvent(new Event('input', { bubbles: true }));
      get('add').focus();
    }
    function apply(command) {
      const next = lines(input);
      if (next.some((s, i) => i !== editing && s === command)) return fail('This check is already in the list.');
      if (editing < 0 && next.length >= 8) return fail('Remove a check first. Each project supports eight checks.');
      next[editing < 0 ? next.length : editing] = command;
      setLines(next);
    }
    function commit() {
      const text = value.value.trim();
      if (!text) return fail(kind.value === 'command' ? 'Enter a command.' : 'Enter a project-relative file path.');
      if (kind.value === 'command') {
        if (isFile(text)) return fail('Choose a file check or use Edit as text.');
        return apply(text);
      }
      if (text.split('/').some(part => !/^[\w.-][\w. -]*$/.test(part) || ['.', '..', '.git', '.g0dc0d3', 'node_modules'].includes(part.toLowerCase())))
        return fail('Use a relative path inside this project, such as docs/report.pdf.');
      if (kind.value === 'file') return apply('@file ' + text);
      if (!/\.json$/i.test(text) || /\s/.test(text)) return fail('Use a .json path without spaces.');
      const specs = new Map();
      for (const row of fields.children) {
        const name = row.firstChild.value.trim();
        if (!/^[\w.-]+$/.test(name) || specs.has(name)) return fail('Use unique field names with letters, digits, dots, underscores or hyphens.');
        specs.set(name, row.querySelector('select').value);
      }
      apply('@json ' + text + ' ' + [...specs].map(([key, type]) => key + ':' + type).join(' '));
    }
    function render() {
      const entries = lines(input);
      const raw = !input.hidden;
      get('text').textContent = raw ? 'Show list' : 'Edit as text';
      get('text').setAttribute('aria-pressed', String(raw));
      get('text').hidden = !editor.hidden;
      get('list').hidden = raw || !editor.hidden;
      get('add').hidden = raw || !editor.hidden;
      get('list').replaceChildren(...entries.map((command, index) => {
        const row = document.createElement('div');
        row.className = 'verify-row';
        const title = /^@file\b/i.test(command) ? 'File exists' : /^@json\b/i.test(command) ? 'JSON fields' : 'Command';
        const detail = isFile(command) ? command.slice(5).trim() : command;
        row.innerHTML = '<button type="button" class="verify-edit"><small></small><code></code></button><button type="button" class="button button-quiet verify-remove">×</button>';
        row.querySelector('small').textContent = title;
        row.querySelector('code').textContent = detail;
        row.firstChild.setAttribute('aria-label', 'Edit ' + title + ' ' + detail);
        row.firstChild.onclick = () => edit(index);
        row.lastChild.setAttribute('aria-label', 'Remove ' + detail);
        row.lastChild.onclick = () => setLines(entries.filter((_, i) => i !== index));
        return row;
      }));
      const choices = suggestions.filter(s => !entries.includes(s.command));
      const tray = get('suggest');
      tray.hidden = raw || !editor.hidden || !choices.length || entries.length >= 8;
      tray.replaceChildren();
      if (!tray.hidden) {
        const label = document.createElement('small');
        label.textContent = 'Suggested for this project';
        tray.append(label);
        for (const {command, source} of choices) {
          const button = document.createElement('button');
          button.type = 'button';
          button.className = 'check-chip';
          button.title = 'Add check from ' + source;
          button.textContent = '+ ' + command;
          button.onclick = () => apply(command);
          tray.append(button);
        }
      }
      const commands = entries.some(c => !isFile(c));
      get('help').textContent = raw ? 'One check per line. Use npm test, @file README.md or @json report.json count:integer.'
        : commands && !execution.checked ? 'Commands are off. Enable them above to run command checks.'
        : !editor.hidden ? '' : entries.length ? 'Edit a check by selecting it.' : 'Optional checks run before completion. File checks need no shell.';
    }
    get('text').onclick = () => { input.hidden = !input.hidden; fail(''); render(); if (!input.hidden) input.focus(); };
    get('add').onclick = () => edit();
    get('cancel').onclick = () => { close(); render(); get('add').focus(); };
    get('apply').onclick = commit;
    get('more').onclick = () => addField().focus();
    kind.onchange = () => { value.value = ''; changeKind(); value.focus(); };
    input.addEventListener('input', render);
    execution.addEventListener('change', render);
    editor.addEventListener('keydown', event => {
      if (event.key === 'Enter' && !event.isComposing && event.target.matches('input')) {
        event.preventDefault();
        commit();
      }
    });
    input.form.addEventListener('submit', event => {
      if (editor.hidden || !box.getClientRects().length) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      fail('Finish or cancel the open check first.');
      value.focus();
    }, true);
    return (id, detected = [], reset = false) => {
      if (scope !== id || reset) { close(); input.hidden = true; scope = id; }
      suggestions = detected;
      render();
    };
  }
  const sync = (prefix, ...args) => {
    const el = document.getElementById(prefix + '-checks');
    el.syncChecks ??= mount(el, document.getElementById(prefix + '-execution'));
    el.syncChecks(...args);
  };
  return { sync, checks, isFile };
})();
