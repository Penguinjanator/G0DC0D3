import test from 'node:test';
import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';

// Textual guard against growing the HTML parsing surface. This cannot establish
// that existing templates escape their inputs. Keep browser injection tests too.
const sinks = /(?:\.\s*(?:innerHTML|outerHTML|srcdoc)\b|\[\s*['"](?:innerHTML|outerHTML|srcdoc)['"]\s*\])\s*(?:\+?=(?!=)|\|\|=|\?\?=)|\.\s*(?:insertAdjacentHTML|createContextualFragment|setHTMLUnsafe)\s*\(|\bdocument\s*\.\s*write(?:ln)?\s*\(/g;
const count = source => (source.match(sinks) || []).length;

test('the HTML guard distinguishes assignments from comparisons and text', () => {
  assert.equal(count("el.innerHTML === html; el.textContent = value; if (el.innerHTML) el.replaceChildren();"), 0);
  assert.equal(count("el['innerHTML'] = text; el.outerHTML += text; el.srcdoc = text; el.insertAdjacentHTML('beforeend', text);"), 4);
});

// New modules start at zero. Lower the ceiling when removing a sink.
const ceiling = {
  "app-tasks.js": 9,
  "app.js": 13,
  "autopilot-ui.js": 1,
  "browser-live.js": 6,
  "conclave-apps.js": 3,
  "conclave-workflows.js": 5,
  "conclave.js": 22,
  "conversation-controls.js": 4,
  "desktop.js": 6,
  "dictation.js": 2,
  "file-preview.js": 4,
  "loops.js": 2,
  "model-picker.js": 4,
  "moon.js": 1,
  "northstar.js": 3,
  "notifications-inbox.js": 2,
  "preview-tabs.js": 2,
  "prompt-commands.js": 4,
  "services-hub.js": 22,
  "settings-studio.js": 21,
  "settings.js": 22,
  "setup.js": 8,
  "split-view.js": 8,
  "themes.js": 2,
  "timeline.js": 15,
  "vendor/highlight.min.js": 1,
  "verification.js": 3,
  "visualizer.js": 1,
  "workspace-actions.js": 9,
  "workspace-docks.js": 37,
  "workspace-events.js": 9,
  "workspace-import.js": 4
};

test('public scripts do not add HTML sinks without review', async () => {
  const root = join(import.meta.dirname, '..', 'public');
  for (const name of await readdir(root, { recursive: true })) {
    if (!/\.m?js$/.test(name)) continue;
    const file = name.replaceAll('\\', '/');
    const source = await readFile(join(root, name), 'utf8');
    const limit = Object.hasOwn(ceiling, file) ? ceiling[file] : 0;
    const actual = count(source);
    assert.ok(actual <= limit, file + ' uses ' + actual + ' HTML sinks (limit ' + limit + '). Prefer textContent and replaceChildren().');
  }
});
