import { CRON_PRESETS, renderWindowsTaskXml } from '../cron.mjs';

function decodeScheduleId(raw) {
  try {
    return decodeURIComponent(raw);
  } catch {
    throw Object.assign(new Error('Invalid URL-encoded schedule identifier.'), { code: 'INVALID_SCHEDULE_ID', status: 400 });
  }
}

export async function handleScheduleRoutes({ req, res, url, readBody, readOptionalBody = readBody, send, runtime }) {
  if (req.method === 'GET' && url.pathname === '/api/schedules') {
    send(res, 200, { jobs: runtime.listScheduledJobs(), summary: runtime.getSchedulesSummary(), presets: CRON_PRESETS, serverTime: new Date().toISOString() });
    return true;
  }
  if (req.method === 'POST' && url.pathname === '/api/schedules/preview') {
    send(res, 200, runtime.previewSchedule(await readBody(req)));
    return true;
  }
  if (req.method === 'POST' && url.pathname === '/api/schedules') {
    if (runtime.getPrivacy().settings.ephemeralSession === true) {
      send(res, 403, { error: 'Ephemeral / Burn Bag mode is active — schedule creation is paused.', code: 'EPHEMERAL_SESSION' });
      return true;
    }
    const job = runtime.createScheduledJob(await readBody(req));
    send(res, 201, { job, summary: runtime.getSchedulesSummary() });
    return true;
  }
  const schedRunMatch = req.method === 'POST' && url.pathname.match(/^\/api\/schedules\/([^/]+)\/run$/);
  if (schedRunMatch) {
    const body = await readOptionalBody(req);
    if (body?.wait) { req.setTimeout?.(0); res.setTimeout?.(0); }
    const result = await runtime.runScheduledJobNow(decodeScheduleId(schedRunMatch[1]), { wait: Boolean(body?.wait) });
    send(res, 202, { ...result, summary: runtime.getSchedulesSummary() });
    return true;
  }
  const schedMatch = url.pathname.match(/^\/api\/schedules\/([^/]+)$/);
  if (schedMatch) {
    const schedId = decodeScheduleId(schedMatch[1]);
    if (req.method === 'GET') {
      const job = runtime.getScheduledJob(schedId);
      send(res, 200, {
        job,
        runs: runtime.getScheduledRuns(schedId, 25),
        launchdPlist: runtime.getScheduledJobPlist(schedId),
        windowsTaskXml: job ? renderWindowsTaskXml(job, { dataDir: runtime.store?.dataDir || '' }) : null,
      });
      return true;
    }
    if (req.method === 'PATCH') {
      const body = await readBody(req);
      const job = body.enabled === false
        ? runtime.pauseScheduledJob(schedId, body)
        : runtime.updateScheduledJob(schedId, body);
      send(res, 200, { job, summary: runtime.getSchedulesSummary() });
      return true;
    }
    if (req.method === 'DELETE') {
      await readOptionalBody(req);
      send(res, 200, { ...runtime.deleteScheduledJob(schedId), summary: runtime.getSchedulesSummary() });
      return true;
    }
  }
  return false;
}
