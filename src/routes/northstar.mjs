import { NORTHSTAR_TEMPLATES } from '../northstar.mjs';

export async function handleNorthStarRoutes({ req, res, url, readBody, send, northStar }) {
  if (req.method === 'GET' && url.pathname === '/api/northstar') {
    send(res, 200, { runs: northStar.listRuns(), summary: northStar.summary(), templates: NORTHSTAR_TEMPLATES });
    return true;
  }
  if (req.method === 'POST' && url.pathname === '/api/northstar') {
    const body = await readBody(req);
    const runObj = await northStar.createRun(body, { autoStart: Boolean(body.autoStart) });
    send(res, 201, { run: runObj, summary: northStar.summary() });
    return true;
  }
  const nsMatch = url.pathname.match(/^\/api\/northstar\/([a-zA-Z0-9_-]{4,64})(?:\/(start|pause|resume|steer|diff|apply))?$/);
  if (!nsMatch) return false;
  const nsId = decodeURIComponent(nsMatch[1]);
  const nsAction = nsMatch[2] || '';
  if (req.method === 'GET' && !nsAction) {
    const runObj = northStar.getRun(nsId);
    const experiments = await northStar.getExperiments(nsId, 100);
    const labLog = await northStar.getLabLog(nsId);
    send(res, 200, { run: runObj, experiments, labLog });
    return true;
  }
  if (req.method === 'DELETE' && !nsAction) { send(res, 200, await northStar.deleteRun(nsId)); return true; }
  if (req.method === 'GET' && nsAction === 'diff') { send(res, 200, await northStar.getChampionDiff(nsId)); return true; }
  if (req.method === 'POST' && nsAction === 'start') { await readBody(req); send(res, 200, { run: northStar.startRun(nsId) }); return true; }
  if (req.method === 'POST' && nsAction === 'resume') { await readBody(req); send(res, 200, { run: northStar.resumeRun(nsId) }); return true; }
  if (req.method === 'POST' && nsAction === 'pause') { const body = await readBody(req); send(res, 200, { run: await northStar.pauseRun(nsId, body.reason) }); return true; }
  if (req.method === 'POST' && nsAction === 'steer') { const body = await readBody(req); send(res, 200, { run: await northStar.steerRun(nsId, body.note) }); return true; }
  if (req.method === 'POST' && nsAction === 'apply') { await readBody(req); send(res, 200, await northStar.applyChampionToRepo(nsId)); return true; }
  return false;
}
