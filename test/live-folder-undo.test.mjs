import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import os from 'node:os';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { Runtime } from '../src/runtime.mjs';

async function setup(t, workspaceMode, eol = '\n') {
  const root = await realpath(await mkdtemp(path.join(os.homedir(), 'undo-'))), project = path.join(root, 'project');
  await mkdir(project);
  const git = (...args) => execFileSync('git', ['-c', 'user.name=Me', '-c', 'user.email=me@example.com', '-c', 'commit.gpgsign=false', ...args], { cwd: project, encoding: 'utf8' }).trim();
  git('init', '-q');
  git('config', 'core.autocrlf', String(eol === '\r\n'));
  await writeFile(path.join(project, 'a.txt'), 'one' + eol);
  git('add', '.'); git('commit', '-qm', 'first');
  await writeFile(path.join(project, 'a.txt'), 'two' + eol);
  git('commit', '-qam', 'my work');
  await writeFile(path.join(project, 'a.txt'), 'two' + eol + 'unsaved' + eol);
  await writeFile(path.join(project, 'notes.txt'), 'new' + eol);
  const model = { id: 'm', label: 'm', kind: 'live', available: true, async turn() { return { type: 'message', text: 'ok', finish: 'done' }; } };
  const runtime = new Runtime({ dataDir: path.join(root, 'data'), providers: new Map([['m', model]]) });
  t.after(async () => { await runtime.close(); await rm(root, { recursive: true, force: true }); });
  const task = await runtime.createTask({ objective: 'Hello', workspace: project, workspaceMode, providers: ['m'], acceptance: { mode: 'owner' } });
  return { runtime, task, project, git };
}

test('undo in a live folder never touches the owner\'s commits or unsaved work', async t => {
  const { runtime, task, project, git } = await setup(t, 'live_rw');
  const first = git('rev-parse', 'HEAD~1');
  for (const target of [1, 2, { steps: 1 }, { steps: 1, confirmLive: true }, { hash: first }]) {
    await assert.rejects(runtime.rewindTask(task.id, target), { code: 'LIVE_FOLDER_UNDO' });
  }
  assert.equal(git('log', '-1', '--format=%s'), 'my work');
  assert.equal(readFileSync(path.join(project, 'a.txt'), 'utf8'), 'two\nunsaved\n');
  assert.ok(existsSync(path.join(project, 'notes.txt')));
  // A commit the owner chose and confirmed can still be restored.
  await runtime.rewindTask(task.id, { hash: first, confirmLive: true });
  assert.equal(git('log', '-1', '--format=%s'), 'first');
});

test('undo still works in a project copy', async t => {
  const { runtime, task, git } = await setup(t, 'copy');
  // Edits without a checkpoint are the last step. One undo takes back only those.
  await runtime.rewindTask(task.id, 1);
  assert.equal(git('log', '-1', '--format=%s'), 'my work');
  assert.equal(git('status', '--porcelain'), '');
  await runtime.rewindTask(task.id, 1);
  assert.equal(git('log', '-1', '--format=%s'), 'first');
});

for (const eol of ['\n','\r\n']) {
  test('live Restore preserves HEAD, index, working tree and new files with ' + (eol === '\n' ? 'LF' : 'CRLF'), async t => {
    const {runtime,task,project,git} = await setup(t,'live_rw',eol);
    git('add','a.txt');
    await writeFile(path.join(project,'a.txt'),'extra' + eol);
    const head = git('rev-parse','HEAD');
    const {rewind:{backup}} = await runtime.rewindTask(task.id,{hash:git('rev-parse','HEAD~1'),confirmLive:true});
    git('switch',backup.branch);
    git('stash','apply','--index',backup.stash);
    assert.equal(git('rev-parse','HEAD'),head);
    assert.equal(git('show',':a.txt'),'two\nunsaved');
    assert.equal(readFileSync(path.join(project,'a.txt'),'utf8'),'extra' + eol);
    assert.equal(readFileSync(path.join(project,'notes.txt'),'utf8'),'new' + eol);
  });
}

test('failed backup leaves live HEAD and files alone', async t => {
  const {runtime,task,project,git} = await setup(t,'live_rw');
  git('branch','godmode');
  const head = git('rev-parse','HEAD');
  await assert.rejects(runtime.rewindTask(task.id,{hash:git('rev-parse','HEAD~1'),confirmLive:true}));
  assert.equal(git('rev-parse','HEAD'),head);
  assert.equal(readFileSync(path.join(project,'notes.txt'),'utf8'),'new\n');
});
