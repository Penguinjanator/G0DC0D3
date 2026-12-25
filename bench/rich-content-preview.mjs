// Reproducible local UI fixture: synthetic replies, no model calls or user data.
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createApp } from '../src/server.mjs';
const fence = (lang, text, marker = '```') => `${marker}${lang}\n${text}\n${marker}`;
const samples = [
  ['Rich data and Markdown', [
    '# Release review',
    'Use **bold**, *emphasis*, ~~superseded text~~, and `literal_code`. Escaped \\*stars\\* stay literal. [Balanced URL](https://example.com/a_(b)) and <https://example.com/help>.',
    '> [!NOTE]\n> The figures below are synthetic UI test data.\n>\n> - Numeric values retain their units.\n> - Colors always have labels.',
    '> [!TIP]\n> Review the diff before applying it.\n\n> [!IMPORTANT]\n> Keep the source available.\n\n> [!WARNING]\n> This example has missing values.\n\n> [!CAUTION]\n> Do not treat missing data as zero.',
    '3. Review the implementation\n   - [x] Check escaping\n   - [ ] Check a long nested item that should wrap without breaking the list hierarchy\n\n   ~~~js\n   const value = "<literal>";\n   ~~~\n4. Compare the result',
    '| Product | Revenue | Change | Availability | Explanation |\n| :--- | ---: | ---: | :---: | --- |\n| Example A | $1,234.56 | +4.2% | Ready | Fully labelled synthetic measurement |\n| Example B | — | — | Unavailable | No data has been fabricated |\n| A\\|B | €95.00 | -1.5% | Pending | Escaped pipe in a cell |',
    fence('json', JSON.stringify({ path: 'results.json', content: 'review', importantStatus: 'FAILED', values: [0, -3, null, '東京 🌧️'] }, null, 2)),
    fence('diff', '@@ -1,2 +1,2 @@\n-const stale = true;\n+const stale = false;\n unchanged'),
    '$$\\frac{1}{2} + \\sqrt{x^2} = \\alpha$$\n\nPrice: \\$1.50. Inline formula: $x^2 + y^2$.',
    fence('md', '```js\nconst nestedFence = true;\n```', '````'),
    '| Wide data | Stable ID |\n| --- | --- |\n| Long identifier | ' + '0123456789abcdef'.repeat(30) + ' |',
  ].join('\n\n')],
  ['Diagrams and source fallback', [
    '# Diagram review',
    fence('mermaid', 'flowchart LR\nA["Request from a human user"] --> B{Review}\nB -->|ready| C[(Store)]\nB -->|revise| D["Preserve all the details in this longer label"]\nD --> B'),
    fence('mermaid', 'flowchart BT\nA[Start] --> B[Finish]'),
    fence('mermaid', 'sequenceDiagram\nparticipant U as Human reviewer\nparticipant A as Assistant\nU->>A: Review the code; keep the context\nNote over A: A note with enough text to wrap to another line\nA->>A: Verify the result\nA-->>U: Complete'),
    fence('mermaid', 'stateDiagram-v2\n[*] --> Start\nStart --> Working\nWorking --> End\nEnd --> [*]'),
    fence('mermaid', 'pie title Test results\n"Passed": 27\n"Needs review": 3\n"Unavailable": 0', '~~~'),
    'Unsupported syntax remains source:',
    fence('mermaid', 'classDiagram\nAnimal <|-- Duck\nAnimal: +name'),
    fence('mermaid', 'sequenceDiagram\nA->>+B: Start\nB-->>-A: Finish'),
  ].join('\n\n')],
  ['Literal and hostile content', [
    '# Literal content',
    '<img src=x onerror=alert(1)><script>alert(2)</script>',
    '[Blocked link](javascript:alert(1)) and ![Explicit image link](https://example.com/tracking.png)',
    fence('html', '<div onclick="alert(1)">Preview content runs in its separate sandbox.</div>'),
    '> [!NOTE]\n> This is a literal example, including <svg onload=alert(1)>.',
    fence('mermaid', 'flowchart LR\nA["<script>alert(1)</script>"] --> B[Safe]'),
    'Unicode: 日本語 · العربية · français · 👩🏽‍💻 · U+E001: \uE001',
  ].join('\n\n')],
];
const dataDir = await mkdtemp(path.join(tmpdir(), 'g0d-rich-ui-'));
const provider = {
  id: 'http:rich-ui-fixture', label: 'Local rendering fixture', model: 'fixture', kind: 'http', available: true,
  async turn(context, { signal, onDelta }) {
    const text = 'Streaming fence test:\n\n~~~js\n' + Array.from({ length: 150 }, (_, i) => `const line${i} = "literal <tag>";`).join('\n') + '\n~~~\n\nFinished without losing the source.';
    for (let i = 0; i < text.length; i += 100) {
      if (signal.aborted) throw signal.reason;
      onDelta?.({ type: 'text', text: text.slice(i, i + 100) });
      await new Promise(resolve => setTimeout(resolve, 80));
    }
    return { type: 'message', text, finish: 'done' };
  }, async close() {},
};
const app = await createApp({ dataDir, providers: new Map([[provider.id, provider]]), startScheduler: false, cliDiscovery: { home: dataDir, environment: { PATH: '' } } });
const taskIds = [];
for (const [title, text] of samples) {
  const workspace = path.join(dataDir, 'workspace-' + taskIds.length);
  await mkdir(workspace, { recursive: true });
  const task = await app.runtime.createTask({ title, objective: 'Show the rendering fixture for ' + title + '.', workspace, workspaceKind: 'conversation', providers: [provider.id], acceptance: { mode: 'owner' } });
  app.runtime.store.appendEvent(task.id, 'model.response', { providerId: provider.id, response: { type: 'message', text, finish: 'done' } });
  app.runtime.store.updateTask(task.id, t => ({ ...t, status: 'completed', completedAt: new Date().toISOString() }));
  taskIds.push({ title, id: task.id });
}
await app.listen(0);
await mkdir('reports', { recursive: true });
await writeFile('reports/rich-content-preview-access.json', JSON.stringify({ url: app.accessUrl, dataDir, tasks: taskIds }), { mode: 0o600 });
console.log('Local rich-content fixture ready. Access details are in reports/rich-content-preview-access.json.');
process.on('SIGINT', async () => { await app.close(); process.exit(0); });
