import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import net from 'node:net';
import { NorthStarManager } from '../src/northstar.mjs';

test('North Star evaluation obeys current privacy even for previously configured runs', { skip: process.platform !== 'darwin' && process.platform !== 'linux' }, async t => {
  const dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'north-privacy-')));
  const repoPath = path.join(dir, 'project');
  const server = net.createServer(socket => socket.end());
  await new Promise((resolve,reject) => server.once('error',reject).listen(0,'127.0.0.1',resolve));
  let settings = {};
  const mgr = new NorthStarManager({
    dataDir: path.join(dir, 'data'),
    runtime: { getPrivacy: () => ({ settings }) },
    iterationRunner: async () => ({ hypothesis: 'noop', providerId: 'fixture' }),
  });
  t.after(async () => { server.close(); await mgr.close(); await fs.rm(dir,{recursive:true,force:true,maxRetries:4}); });
  await fs.mkdir(repoPath);
  // No data transferred. Only connect to a local listener created by this test.
  await fs.writeFile(path.join(repoPath,'check.mjs'), `
    import net from 'node:net';
    const socket = net.connect(${server.address().port},'127.0.0.1');
    const finish = score => { socket.destroy(); console.log('Score: ' + score); };
    socket.setTimeout(1500, () => finish(3));
    socket.once('connect', () => finish(1));
    socket.once('error', () => finish(0));
  `);
  await mgr.init();
  const scores = [];
  for (const [policy, sandboxEval, allowEvalNetwork] of [
    [{},true,false], [{},true,true], [{ privateOnly:true },true,true],
    [{ privateOnly:true },false,false], [{ localOnly:true },false,false], [{localOnly:true},true,true],
  ]) {
    settings = {};
    const run = await mgr.createRun({ repoPath, goal: 'Test local reachability', evalCommand:'node check.mjs',
      metricPattern:'Score: ([0-9]+)', direction:'minimize', maxIterations:1, sandboxEval, allowEvalNetwork });
    settings = policy;
    await mgr.startRun(run.id);
    scores.push((await mgr.waitForRun(run.id)).baselineScore);
  }
  assert.deepEqual(scores,[0,1,0,0,0,0]);
});
