import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { askedFiles, askedKinds, claimedFiles, endsOnPromise } from '../src/finish-gaps.mjs';
import { Runtime } from '../src/runtime.mjs';

const say = text => ({ type: 'message', text, finish: 'done' });
const call = (name, args) => ({ type: 'tool', calls: [{ name, args }] });
const write = (file, content = 'ok\n') => call('repo.write', { path: file, content });
const list = (...items) => call('task.todo', { items: items.map(([text, status], index) => ({ id: String(index + 1), text, status })) });

/** Runs one job with a scripted model. Each entry is one reply; the last one repeats. */
async function job(t, objective, replies, { files = {}, followup, workspaceKind = undefined } = {}) {
  const root = await realpath(await mkdtemp(path.join(os.homedir(), 'gaps-'))), workspace = path.join(root, 'p');
  await mkdir(workspace);
  for (const [name, text] of Object.entries(files)) await writeFile(path.join(workspace, name), text);
  const heard = [];
  let turn = 0;
  const model = { id: 'm', label: 'm', kind: 'live', available: true, async turn(context) {
    heard.push(JSON.stringify(context));
    const reply = structuredClone(replies[Math.min(turn, replies.length - 1)]);
    turn += 1;
    for (const item of reply.calls || []) item.id = 'c' + turn;
    return reply;
  } };
  const runtime = new Runtime({ dataDir: path.join(root, 'data'), providers: new Map([['m', model]]) });
  t.after(async () => { await runtime.close(); await rm(root, { recursive: true, force: true }); });
  const task = await runtime.createTask({ objective, workspace, workspaceKind, workspaceMode: 'copy', providers: ['m'], permissionRules: [], acceptance: { mode: 'owner' } });
  await runtime.run(task.id);
  if (followup) { await runtime.addMessage(task.id, followup); await runtime.run(task.id); }
  const done = runtime.getTask(task.id);
  const sentBack = runtime.getEvents(task.id).filter(event => event.type === 'hook.context' && /^Not finished yet/.test(event.data.text)).map(event => event.data.text);
  return { task: done, turns: turn, sentBack, heard, steps: (done.todos || []).map(item => item.status).join() };
}

test('a job with open steps is sent back, and finishes once they are done', async t => {
  const result = await job(t, 'Write a parser and tests', [
    list(['Write the parser', 'done'], ['Write the tests', 'pending'], ['Write the docs', 'pending']), write('parser.js'), say('The parser is ready.'),
    write('parser.test.js'), list(['Write the parser', 'done'], ['Write the tests', 'done'], ['Write the docs', 'done']), say('The parser, tests and docs are ready.'),
  ]);
  assert.equal(result.sentBack.length, 1);
  assert.match(result.sentBack[0], /Write the tests[\s\S]*Write the docs/);
  assert.equal(result.steps, 'done,done,done');
  assert.equal(result.task.finishWarning || null, null);
});

test('open steps are never shown as done', async t => {
  const result = await job(t, 'Write a parser and tests', [list(['Write the parser', 'done'], ['Write the tests', 'in_progress'], ['Write the docs', 'pending']), say('The parser is ready.')]);
  assert.equal(result.sentBack.length, 1, 'a round that closes nothing is the last one');
  assert.equal(result.steps, 'done,pending,pending');
  assert.match(result.task.finishWarning, /1 of 3 steps done\)\. Still open: Write the tests; Write the docs/);
});

test('forgetting to tick the step just finished costs nothing', async t => {
  const result = await job(t, 'Write a parser', [list(['Read the code', 'done'], ['Write the parser', 'in_progress']), write('parser.js'), say('The parser is in parser.js.')]);
  assert.equal(result.sentBack.length, 0);
  assert.equal(result.steps, 'done,done');
});

test('files that were asked for or announced must exist and open', async t => {
  const objective = 'Write report.docx with a one-page summary, and save the numbers as budget.csv.';
  const result = await job(t, objective, [write('budget.csv', 'a,b\n1,2\n'), say('Your report is ready in report.docx and the numbers are in budget.csv.'), write('report.docx', '# Report\n'), say('Your report is ready in report.docx.')]);
  assert.match(result.sentBack[0], /report\.docx is there, but no such file exists/);
  assert.equal(result.task.finishCheck.gaps[0].kind, 'broken');
  assert.match(result.task.finishWarning, /report\.docx is not a real \.docx file/);
});

test('filler text and an announced next step are caught', async t => {
  const filler = await job(t, 'Write the client report in report.md', [write('report.md', '# Report\n\nTODO: fill in the findings\n'), say('Your report is in report.md.'), write('report.md', '# Report\n\nSales grew 4%.\n'), say('Your report is in report.md.')]);
  assert.match(filler.sentBack[0], /still contains filler text/);
  assert.equal(filler.task.finishWarning || null, null);
  const promise = await job(t, 'Write a parser and its tests', [write('parser.js'), say('The parser is in place. Next, I will write the tests.'), write('parser.test.js'), say('The parser and its tests are in place.')]);
  assert.equal(promise.sentBack.length, 1);
});

test('honest answers, templates, side questions and ordinary work are left alone', async t => {
  const quiet = async (...args) => { const result = await job(t, ...args); assert.deepEqual(result.sentBack, [], args[0]); assert.equal(result.task.finishWarning || null, null); };
  await quiet('Write report.docx', [say('I could not create report.docx, because python-docx is missing. Run `pip install python-docx` and ask me again.')]);
  await quiet('Make a letter template in letter.md', [write('letter.md', 'Dear [insert name],\n'), say('The template is in letter.md.')]);
  await quiet('Fix the bug in app.js', [write('app.js', 'fixed\n'), say('The bug was a wrong sign. It is fixed.')], { files: { 'app.js': 'bug\n' } });
  await quiet('What does this project do?', [say('It adds numbers.')], { files: { 'README.md': 'TODO: fill in later\n' } });
  await quiet('Write a script that reads data.csv and saves chart.png', [write('plot.py'), say('Run plot.py with your data.csv to get chart.png.')]);
});

test('an old list says nothing about the next request', async t => {
  const result = await job(t, 'Write a parser and tests', [list(['Write the parser', 'pending'], ['Write the tests', 'pending']), say('The rest is blocked: I need your grammar file.'), say('Same as before.'), say('It is written in JavaScript.')], { followup: 'Which language is this?' });
  assert.equal(result.sentBack.length, 1);
  assert.equal(result.steps, 'pending,pending');
});

test('a second pass in the same run still remembers the request and the list', async t => {
  const lie = say('The bug has been fixed and the test now passes.');
  const result = await job(t, 'Create hello.txt', [list(['Create it', 'pending'], ['Check it', 'pending']), lie, lie, say('Done.')]);
  assert.match(result.task.finishWarning, /0 of 2 steps done\)\. Still open: Create it; Check it; hello\.txt was not made/);
});

test('"continue" picks the unfinished request up again', async t => {
  const result = await job(t, 'Write report.docx and notes.md', [list(['Write the report', 'pending'], ['Write the notes', 'pending']), say('Done.'), say('Done.'), write('notes.md'), say('Done.')], { followup: 'ok continue' });
  assert.equal(result.sentBack.length, 2, 'one round for each message, because neither round closed a gap');
  assert.match(result.task.finishWarning, /report\.docx was not made/);
  assert.doesNotMatch(result.task.finishWarning, /notes\.md/);
  assert.match(result.task.blocker.message, /not finished/);
});

test('a follow-up is judged on its own request', async t => {
  const result = await job(t, 'Write notes.md', [write('notes.md'), say('The notes are in notes.md.'), call('repo.delete', { path: 'notes.md' }), say('Removed.')], { followup: 'Delete it again please' });
  assert.deepEqual(result.sentBack, []);
});

test('requests, claims and promises are read narrowly', () => {
  assert.deepEqual(askedFiles('Read every note, then write report.docx with a summary, charts.xlsx with the numbers, and glossary.md.'), ['report.docx', 'charts.xlsx', 'glossary.md']);
  for (const text of ['Create a script that reads data.csv', 'Build a Next.js app with socket.io', 'It should write chart.png there', "Don't create config.json", 'Fix the bug in app.js', 'Write a test like the one in user.test.js', 'Make sure config.yaml loads']) assert.deepEqual(askedFiles(text), [], text);
  assert.deepEqual(askedKinds('Send it to me as a Word doc').map(kind => kind.label), ['a Word document']);
  for (const text of ['Make a PDF export button', 'Create a PDF parser', 'add csv export', 'I need it for a slide today', 'Build a tool that reads an Excel file']) assert.deepEqual(askedKinds(text), [], text);
  assert.deepEqual(claimedFiles('Saved as `out/report.pdf`.'), ['out/report.pdf']);
  for (const text of ['I removed old.js.', 'I did not create notes.md.', 'You can create config.json if you like.']) assert.deepEqual(claimedFiles(text), [], text);
  for (const text of ['Done. Let me know if you want more.', "I'll leave the config alone.", 'If you want, I will add tests.', 'Shall I continue?', 'Restart the server and it will pick this up.']) assert.equal(endsOnPromise(text), false, text);
  assert.equal(endsOnPromise('That works. Now let me check the tests.'), true);
});

test('a pre-existing deliverable must change, including on a new request in the same chat', async t => {
  const saved = say('Saved report.csv.');
  const stale = await job(t, 'Write report.csv.', [saved], { files: { 'report.csv': 'old' } });
  assert.equal(stale.sentBack.length, 1);
  assert.match(stale.task.finishWarning, /report\.csv.*unchanged/);
  const updated = await job(t, 'Write report.csv.', [write('report.csv', 'new'), saved], { files: { 'report.csv': 'old' } });
  assert.deepEqual(updated.sentBack, []);
  const again = await job(t, 'Write report.csv.', [write('report.csv'), saved, saved], { followup: 'Write report.csv with the revised totals.' });
  assert.equal(again.sentBack.length, 1);
  const claim = await job(t, 'Build a landing page.', [say('Built `index.html`.')], { files: { 'index.html': 'old' } });
  assert.equal(claim.sentBack.length, 1);
  const reference = await job(t, 'Where are the totals?', [say('The results are in report.csv.')], { files: { 'report.csv': 'old' } });
  assert.deepEqual(reference.sentBack, []);
  const oldSheet = await job(t, 'Create a spreadsheet.', [say('Done.')], { files: { 'old.csv': 'unused' } });
  assert.equal(oldSheet.sentBack.length, 1);
  const newSheet = await job(t, 'Create a spreadsheet.', [write('old.csv', 'new'), say('Done.')], { files: { 'old.csv': 'old' } });
  assert.deepEqual(newSheet.sentBack, []);
});

test('an explicit output path cannot be satisfied by a namesake elsewhere', async t => {
  const result = await job(t, 'Write final/report.csv.', [
    write('report.csv'), say('Saved final/report.csv.'), write('final/report.csv'), say('Saved report.csv.'),
  ]);
  assert.equal(result.sentBack.length, 1);
  assert.match(result.sentBack[0], /final\/report\.csv/);
  assert.equal(result.task.finishWarning, null);
  const artifact = await job(t, 'Save @artifacts/report.csv.', [write('report.csv'), say('Saved @artifacts/report.csv.')]);
  assert.equal(artifact.sentBack.length, 1);
  const delivered = await job(t, 'Write report.csv.', [write('@artifacts/report.csv'), say('Saved @artifacts/report.csv.')]);
  assert.deepEqual(delivered.sentBack, []);
});

test('quoted names with spaces stay intact in requests, claims and files', async t => {
  assert.deepEqual(askedFiles('Write "Weekly Report.pdf" and `Sales Data.csv`.'), ['Weekly Report.pdf', 'Sales Data.csv']);
  assert.deepEqual(claimedFiles('Saved “final/Weekly Report.pdf”.'), ['final/Weekly Report.pdf']);
  const result = await job(t, 'Write "Weekly Report.md".', [write('Weekly Report.md'), say('Saved "Weekly Report.md".')]);
  assert.deepEqual(result.sentBack, []);
});

test('a blocker excuses only the file and step it describes', async t => {
  const blocked = say('I could not create budget.csv because the input was missing.');
  const honest = await job(t, 'Write budget.csv.', [list(['Write budget.csv', 'pending']), blocked]);
  assert.deepEqual(honest.sentBack, []);
  assert.equal(honest.steps, 'pending');
  const partial = await job(t, 'Write budget.csv and create a PDF.', [list(['Write budget.csv', 'pending'], ['Create a PDF', 'pending']), blocked]);
  assert.match(partial.sentBack[0], /PDF/);
  assert.doesNotMatch(partial.sentBack[0], /budget\.csv/);
  const unrelated = await job(t, 'Create a PDF.', [say('I could not access the logo. The report is ready.')]);
  assert.equal(unrelated.sentBack.length, 1);
  const explained = await job(t, 'Create a PDF.', [say('I could not produce the PDF because the inputs were missing.')]);
  assert.deepEqual(explained.sentBack, []);
});

test('ordinary chat does not silently mark a missing delivery complete', async t => {
  const result = await job(t, 'Write notes.md.', [say('Saved notes.md.')], { workspaceKind: 'conversation' });
  assert.equal(result.sentBack.length, 1);
  assert.match(result.task.finishWarning, /notes.md was not made/);
  assert.equal(result.task.status, 'waiting_input');
});

test('even steady progress stops after three correction rounds', async t => {
  const result = await job(t, 'Write a.md, b.md, c.md and d.md.', [
    say('Done.'), write('a.md'), say('Done.'), write('b.md'), say('Done.'), write('c.md'), say('Done.'),
  ]);
  assert.equal(result.sentBack.length, 3);
  assert.deepEqual(result.task.finishCheck.gaps.map(gap => gap.name), ['d.md']);
});

test('an inline code example never triggers a retry or requests a file write', async t => {
  const reply = say('Here is `example.js`:\n```js\nconsole.log("hi");\n```');
  const result = await job(t, 'Show an example.js snippet', [reply], { workspaceKind: 'conversation' });
  assert.equal(result.turns, 1);
  assert.equal(result.task.completionKind, 'answered');
  assert.deepEqual(result.sentBack, []);
});

/** A job that saves a report to a folder outside the project, once the owner has approved that folder. */
async function savedElsewhere(t, objective, reply, { content = '# Report\n\nSales grew 4%.\n', save = true } = {}) {
  const root = await realpath(await mkdtemp(path.join(os.homedir(), 'gaps-'))), workspace = path.join(root, 'p'), desktop = path.join(root, 'Desktop');
  await mkdir(workspace); await mkdir(desktop);
  const model = { id: 'm', label: 'm', kind: 'live', available: true, async turn() {
    return save && !existsSync(path.join(desktop, 'report.md')) ? { type: 'tool', calls: [{ id: 'c' + Math.random(), name: 'repo.write', args: { path: path.join(desktop, 'report.md'), content } }] } : say(reply(desktop));
  } };
  const runtime = new Runtime({ dataDir: path.join(root, 'data'), providers: new Map([['m', model]]) });
  t.after(async () => { await runtime.close(); await rm(root, { recursive: true, force: true }); });
  const task = await runtime.createTask({ objective, workspace, workspaceMode: 'copy', providers: ['m'], permissionRules: [], acceptance: { mode: 'owner' } });
  await runtime.run(task.id);
  for (let round = 0; round < 4 && runtime.getTask(task.id).pendingApproval; round++) {
    const { id, argsHash } = runtime.getTask(task.id).pendingApproval;
    await runtime.resolveApproval(task.id, { decision: 'once', approvalId: id, argsHash, resume: true });
    do await new Promise(resolve => setTimeout(resolve, 20)); while (runtime.runs.has(task.id));
  }
  assert.equal(existsSync(path.join(desktop, 'report.md')), save);
  return runtime.getTask(task.id);
}

test('a file saved to an approved folder outside the project counts as delivered', async t => {
  for (const [objective, reply] of [
    ['Write a one-page report and save it as report.md on my Desktop', desktop => `The report is saved in ${desktop}/report.md.`],
    ['Write a one-page report and save it as report.md on my Desktop', () => 'The report is on your Desktop as `report.md`.'],
    ['Put a one-page report on my Desktop', () => 'I saved `report.md` on your Desktop.'],
    ['Write report.md', () => 'The report is ready in `report.md`.'],
  ]) assert.equal((await savedElsewhere(t, objective, reply)).finishWarning || null, null, objective);
  const filler = await savedElsewhere(t, 'Save report.md on my Desktop', () => 'The report is on your Desktop as `report.md`.', { content: 'TODO: fill in the findings\n' });
  assert.match(filler.finishWarning, /filler text/);
});

test('an outside file that cannot be checked is not called missing', async t => {
  assert.match((await savedElsewhere(t, 'Write report.md for the desktop app', () => 'I created report.md.', { save: false })).finishWarning, /report\.md was not made/);
  assert.match((await savedElsewhere(t, 'Write docs/report.md', () => 'I created docs/report.md.')).finishWarning, /docs\/report\.md was not made/);
  assert.equal((await savedElsewhere(t, 'Save report.md on my Desktop', () => 'The report is on your Desktop as `report.md`.', { save: false })).finishWarning || null, null);
  assert.match((await savedElsewhere(t, 'Write report.md', () => 'The report is ready in `report.md`.', { save: false })).finishWarning, /report\.md was not made/);
});
