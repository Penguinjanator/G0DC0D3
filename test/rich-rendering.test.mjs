import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import vm from 'node:vm';

const ctx = vm.createContext({ window: {}, document: { documentElement: { dataset: { theme: 'dark' } }, createElement: () => ({ setAttribute(name, value) { this[name] = value; } }) } });
for (const file of ['mermaid-lite.js', 'message-format.js', 'file-preview.js']) {
  vm.runInContext(await fs.readFile(new URL('../public/' + file, import.meta.url), 'utf8'), ctx, { filename: file });
}
const render = text => ctx.formatMessageBody(text, true, { cache: false });
const preview = text => { const pane = {}; ctx.renderDocumentPreview(pane, 'example.md', text); return pane.innerHTML; };
const count = (html, re) => [...html.matchAll(re)].length;
const diagram = source => ctx.window.renderMermaidToSvg(source);

test('chat and file previews share fence parsing and preserve literal code', () => {
  const cases = [
    ['````md\n```js\nx < 2\n```\n````', '```js', 1],
    ['~~~js\nx < 2\n~~~', 'x &lt; 2', 1],
    ['```txt\n~~~\n```', '~~~', 1],
    ['```txt\n```not-a-close\nend\n```', '```not-a-close', 1],
    ['```txt\npartial <tag>', 'partial &lt;tag&gt;', 1],
    ['  ~~~~text\n  a\n   ~~~~~', 'a', 1],
    ['Literal ``` in a paragraph', '```', 0],
    ['~~~txt\nhello\r\n~~~\r\n\r\nDone', 'Done', 1],
  ];
  for (const [source, literal, expected] of cases) {
    const html = render(source);
    assert.equal(preview(source), html, source);
    assert.equal(count(html, /<pre\b/g), expected, source);
    assert.ok(html.includes(literal), source);
  }
});

test('escaped punctuation stays literal without changing code or currency', () => {
  for (const source of [String.raw`\*literal\*`, String.raw`\_plain\_`, String.raw`\[docs\](https://example.org)`, String.raw`\~\~old\~\~`]) {
    const html = ctx.messageInline(source);
    assert.doesNotMatch(html, /<(?:em|strong|del|a)\b/);
    assert.ok(!html.includes('\\'), source);
  }
  assert.match(ctx.messageInline(String.raw`\$1.50 and $x^2$`), /\$1\.50 and <span class="md-math-inline">x<sup>2<\/sup>/);
  assert.match(ctx.messageInline('\\`code`'), /`code`/);
  assert.match(ctx.messageInline('`\\*literal\\*`'), /<code>\\\*literal\\\*<\/code>/);
});

test('links preserve balanced URLs, labels and titles without executable schemes', () => {
  for (const url of ['https://example.org/a_(b)', 'https://example.org/a_(b_(c))', 'https://example.org/?a=1&b=2']) {
    assert.ok(ctx.messageInline('[**Guide**](' + url + ' "Documentation")').includes('href="' + ctx.messageEscape(url) + '"'));
  }
  assert.match(ctx.messageInline('[**Guide**](https://example.org)'), /<strong>Guide<\/strong><\/a>/);
  assert.match(ctx.messageInline('<https://example.org/help>'), /<a href="https:\/\/example.org\/help"/);
  assert.match(ctx.messageInline('[Mail](mailto:hello@example.org)'), /href="mailto:hello@example.org"/);
  for (const url of ['javascript:alert(1)', 'data:text/html,payload', 'vbscript:msgbox(1)', 'file:///etc/passwd', '//evil.example/x', 'https://x/\u0001']) {
    assert.doesNotMatch(ctx.messageInline('[Go](' + url + ')'), /<a\b/, url);
  }
  const image = render('![Diagram](https://example.org/tracker.png)');
  assert.match(image, /Image: Diagram/);
  assert.doesNotMatch(image, /<img\b|<iframe\b/);
});

test('lists retain real nesting, non-one numbering, continuation and fenced code', () => {
  const html = render('3. Parent\n   - [x] Child\n     continued text\n   - Other\n\n   ~~~js\n   const a = 1;\n   ~~~\n4. Last');
  assert.match(html, /<ol start="3">/);
  assert.equal(count(html, /<ol\b/g), 1);
  assert.equal(count(html, /<ul\b/g), 1);
  assert.equal(count(html, /<li\b/g), 4);
  assert.equal(count(html, /<pre\b/g), 1);
  assert.match(html, /continued text/);
  assert.ok(html.indexOf('</ul>') < html.indexOf('</ol>'));
  assert.doesNotMatch(html, /<li>\s*<li>/);
});

test('blockquotes and semantic color callouts preserve nested blocks', () => {
  for (const type of ['NOTE', 'TIP', 'IMPORTANT', 'WARNING', 'CAUTION']) {
    const html = render('> [!' + type + ']\n> **Read this**\n>\n> - One\n> - Two\n>\n> ```js\n> const x = 1;\n> ```');
    assert.match(html, new RegExp('callout-' + type.toLowerCase()));
    assert.ok(html.includes('>' + type + '</strong>'), 'Color has an explicit text label');
    assert.equal(count(html, /<li\b/g), 2);
    assert.equal(count(html, /<pre\b/g), 1);
  }
  assert.equal(count(render('> First\n> > Nested\n> > quote'), /<blockquote>/g), 2);
});

test('hostile markup stays escaped in all text-bearing surfaces', () => {
  const payload = '<img src=x onerror=alert(1)><script>alert(2)</script>';
  for (const source of [payload, '# ' + payload, '> ' + payload, '- ' + payload, '| a |\n| --- |\n| ' + payload + ' |', '```html\n' + payload + '\n```', '$' + payload + '$']) {
    const html = render(source);
    assert.doesNotMatch(html, /<(?:script|img|iframe|object|embed)\b/i, source);
    assert.doesNotMatch(html, /\sstyle\s*=/i, source);
    assert.ok(html.includes('&lt;'), source);
  }
  const svg = diagram('flowchart LR\nA["' + payload + '"] --> B[Done]');
  assert.ok(svg?.includes('&lt;img'));
  assert.doesNotMatch(svg, /<(?:script|img|foreignObject)\b|\sstyle=/i);
});

test('supported diagrams preserve labels, direction, cycles and unique markers', () => {
  const cases = [
    'flowchart LR; A[Input] --> B{Ready}; B -->|yes| C[(Store)]',
    'flowchart BT\nA[Start] --> B[Finish]',
    'flowchart TD\nA["Literal --> and ; inside a label"] --> B["Long meaningful label that must not vanish into an ellipsis"]',
    'flowchart TD\nA[Try] --> B[Check]\nB --> A\nB --> B',
    'sequenceDiagram\nparticipant A as Human reviewer\nparticipant B as Assistant\nA->>B: Read the relevant code and propose a complete change\nNote over B: Do not drop this important note\nB-->>A: Done',
    'sequenceDiagram\nA->>A: Check the result',
    'stateDiagram-v2\n[*] --> Working\nWorking --> Done: verified\nDone --> [*]',
  ];
  const ids = new Set();
  for (const source of cases) {
    const svg = diagram(source);
    assert.ok(svg?.startsWith('<svg '), source);
    assert.doesNotMatch(svg, /NaN|undefined|…|\sstyle=/);
    assert.match(svg, /width="\d+" height="\d+" role="img"/);
    for (const [, id] of svg.matchAll(/<marker id="([^"]+)"/g)) { assert.ok(!ids.has(id)); ids.add(id); }
  }
  const bt = diagram('flowchart BT\nA[Start] --> B[Finish]');
  const startY = Number(/<title>Start<\/title><rect[^>]* y="([\d.]+)"/.exec(bt)?.[1]);
  const finishY = Number(/<title>Finish<\/title><rect[^>]* y="([\d.]+)"/.exec(bt)?.[1]);
  assert.ok(startY > finishY, 'BT places the start below the finish');
});

test('pie charts label exact values; unsupported or partial syntax never invents a graph', () => {
  for (const source of ['pie title Results\n"Passed": 8\n"Failed": 2', 'pie showData\n"Only": 1\n"Zero": 0']) {
    const svg = diagram(source);
    assert.ok(svg?.includes('%'));
    assert.match(svg, /<title>/);
  }
  const unsupported = [
    'pie\n"Bad": -1', 'pie\n"Empty": 0', 'gantt\ntitle Plan\nsection Work\nBuild: 2026-01-01, 2d',
    'classDiagram\nA --|> B', 'erDiagram\nA ||--o{ B : owns', 'flowchart LR\nsubgraph x\nA-->B\nend',
    'flowchart LR\nA -->', 'sequenceDiagram\nA->>B: hello\nalt ready\nB-->>A: yes\nend',
    'stateDiagram-v2\nA --> B\nstate B {\n C --> D\n}', 'nonsense\nA-->B',
  ];
  for (const source of unsupported) {
    assert.equal(diagram(source), null, source);
    const html = render('```mermaid\n' + source + '\n```');
    assert.match(html, /Complete source is shown/);
    assert.doesNotMatch(html, /<svg\b|data-mermaid-tab=/);
  }
  assert.doesNotMatch(render('```mermaid\nflowchart LR\nA-->B'), /<svg\b/);
  assert.match(render('```mermaid\nflowchart LR\nA-->B\n```'), /mermaid-inline-canvas/);
});

test('diagram colors follow the current theme, including tilde fences', () => {
  const source = '~~~mermaid\nflowchart LR\nA-->B\n~~~';
  ctx.document.documentElement.dataset.theme = 'dark';
  assert.match(ctx.formatMessageBody(source, true), /#0b0f1a/);
  ctx.document.documentElement.dataset.theme = 'light';
  assert.match(ctx.formatMessageBody(source, true), /#faf9f7/);
  ctx.document.documentElement.dataset.theme = 'dark';
});

test('partial streamed prefixes and hostile sizes stay bounded and escaped', () => {
  const source = '> [!TIP]\n> Use **care** and [docs](https://example.org/a_(b)).\n\n~~~js\nconst value = "<tag>";\n~~~\n\n| Name | Value |\n| --- | --- |\n| A | 1 |';
  for (let i = 1; i <= source.length; i++) {
    ctx.input = source.slice(0, i);
    const html = vm.runInContext('formatMessageBody(input, true, { cache: false })', ctx, { timeout: 2000 });
    assert.doesNotMatch(html, /<tag>/);
  }
  for (const text of ['['.repeat(100000), '*'.repeat(100000), '> '.repeat(1000) + 'nested', '- '.repeat(50000)]) {
    ctx.input = text;
    vm.runInContext('formatMessageBody(input, true, { cache: false })', ctx, { timeout: 2000 });
  }
  assert.equal(diagram('flowchart LR\n' + 'A-->B\n'.repeat(10000)), null);
});

test('skeptical cases preserve JSON fields, ignore whole comments and bound math/link work', () => {
  const json = JSON.stringify({ path: 'result.txt', content: 'ok', importantStatus: 'FAILED' });
  for (const html of [render('```json\n' + json + '\n```'), preview('```json\n' + json + '\n```')]) {
    assert.ok(html.includes('importantStatus') && html.includes('FAILED'));
    assert.doesNotMatch(html, /class="file-card"/);
  }
  const exact = JSON.stringify({ path: 'result.txt', content: 'ok' });
  assert.doesNotMatch(preview('```json\n' + exact + '\n```'), /class="file-card"/);
  assert.equal(diagram('sequenceDiagram\nA->>+B: Start\nB-->>-A: Done'), null);
  const comments = diagram('flowchart LR\n%% do not draw; Z --> X\nA --> B');
  assert.ok(comments && !comments.includes('<title>Z</title>'));
  assert.doesNotMatch(comments, /<title>X<\/title>/);
  for (const text of ['[\n'.repeat(100000), '$$' + '\\sqrt{'.repeat(2500) + '1' + '}'.repeat(2500) + '$$']) {
    ctx.input = text;
    assert.doesNotThrow(() => vm.runInContext('formatMessageBody(input, true, { cache: false })', ctx, { timeout: 2000 }));
  }
});

test('actual streaming cards use the same fence boundaries as final replies', async () => {
  const docks = await fs.readFile(new URL('../public/workspace-docks.js', import.meta.url), 'utf8');
  for (const name of ['findTrailingUnclosedFence', 'renderStreamTextMarkup']) {
    const start = docks.indexOf('function ' + name + '(');
    vm.runInContext(docks.slice(start, docks.indexOf('\n}', start) + 2), ctx);
  }
  ctx.escapeHTML = ctx.messageEscape;
  const cases = [
    ['Literal ``` in prose\n' + 'x'.repeat(1300), false],
    ['~~~js\n' + 'x'.repeat(1300), true],
    ['````md\n```js\n' + 'x'.repeat(1300) + '\n```', true],
    ['````md\n```js\n' + 'x'.repeat(1300) + '\n```\n````', false],
    ['Introduction\r\n\r\n~~~html\r\n' + '<tag>'.repeat(300), true],
  ];
  for (const [source, expected] of cases) {
    const html = ctx.renderStreamTextMarkup(source);
    assert.equal(html.includes('class="stream-code-card"'), expected, source.slice(0, 60));
    assert.doesNotMatch(html, /<tag>/);
    if (expected) {
      const open = ctx.findTrailingUnclosedFence(source);
      assert.ok(source.slice(open.index + open.len).startsWith(source.startsWith('Introduction') ? '<tag>' : source.startsWith('````') ? '```js' : 'x'));
    }
  }
});

test('inline emphasis links, literal private-use characters and diagram IDs retain meaning', () => {
  assert.match(ctx.messageInline('**[Docs](https://example.org)**'), /<strong><a href=/);
  assert.equal(ctx.messageInline('\uE001'), '\uE001');
  assert.match(ctx.messageInline(String.raw`[x](https://example.org/a\$b)`), /href="https:\/\/example.org\/a\$b"/);
  const state = diagram('stateDiagram-v2\n[*] --> Start\nStart --> End\nEnd --> [*]');
  assert.equal(count(state, /<g><title>/g), 4);
  assert.equal(diagram('sequenceDiagram\nA->>>B: Invalid'), null);
  assert.ok(diagram('sequenceDiagram\nA->>B: Load x; then save').includes('Load x; then save'));
  assert.ok(diagram('flowchart LR\nA[one;two] --> B').includes('one;two'));
  const revised = diagram('flowchart LR\nA[Old] --> B\nA[New] --> C');
  assert.match(revised, /<title>New<\/title>/);
  assert.doesNotMatch(revised, /<title>Old<\/title>/);
});
