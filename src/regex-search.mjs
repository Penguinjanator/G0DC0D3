import { Worker, isMainThread, parentPort, workerData as payload } from 'node:worker_threads';

const fault = (code, message) => Object.assign(new Error(message), { code });

// Evaluate model-supplied expressions outside the server event loop. The worker
// receives only the broker's bounded, scoped snapshot and is always terminated.
export function regexSearch(files, query, limit, /** @type {{ signal?: AbortSignal }} */ { signal } = {}) {
  if (signal?.aborted) return Promise.reject(fault('STALE_RUN', 'Search was cancelled.'));
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL(import.meta.url), {
      workerData: { kind: 'repo.regex-search', files, query, limit },
      execArgv: [],
      resourceLimits: { maxOldGenerationSizeMb: 128, stackSizeMb: 2 }
    });
    let settled = false;
    const finish = async (cause, result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
      try { await worker.terminate(); }
      catch (error) { cause ||= error; }
      if (cause) reject(cause); else resolve(result);
    };
    const abort = () => { void finish(fault('STALE_RUN', 'Search was cancelled.')); };
    const timer = setTimeout(() => {
      void finish(fault('SEARCH_TIMEOUT', 'Regular expression search exceeded 750 ms. Simplify the expression or use a literal search.'));
    }, 750);
    worker.once('message', message => {
      void finish(message.error ? fault(message.error.code, message.error.message) : null, message.result);
    });
    worker.once('error', cause => { void finish(fault('SEARCH_FAILED', cause.message)); });
    worker.once('exit', () => { void finish(fault('SEARCH_FAILED', 'Search worker exited before returning a result.')); });
    signal?.addEventListener('abort', abort, { once: true });
    if (signal?.aborted) abort();
  });
}

/** @typedef {{ kind: string, query: string, files: { path: string, content: string, sha256: string }[], limit: number }} SearchJob */
const workerData = /** @type {SearchJob} */ (payload);
if (!isMainThread && workerData?.kind === 'repo.regex-search') {
  let regex;
  try {
    regex = new RegExp(workerData.query);
  } catch (cause) {
    parentPort.postMessage({ error: { code: 'INVALID_TOOL', message: `Invalid regular expression: ${cause.message}` } });
    regex = null;
  }
  if (regex) {
    try {
      const matches = [];
      let truncated = false;
      for (const file of workerData.files) {
        if (typeof file?.content !== 'string') continue;
        const text = file.content;
        let line = 0;
        let pos = 0;
        while (pos <= text.length) {
          const nl = text.indexOf('\n', pos);
          const end = nl === -1 ? text.length : nl;
          const lineStr = text.slice(pos, end);
          const found = regex.exec(lineStr);
          if (found) {
            if (matches.length === workerData.limit) { truncated = true; break; }
            matches.push({ path: file.path, line: line + 1, text: lineStr.slice(Math.max(0, found.index - 80), found.index + 240), sha256: file.sha256 });
          }
          if (nl === -1) break;
          pos = nl + 1;
          line += 1;
        }
        if (truncated) break;
      }
      parentPort.postMessage({ result: { ok: true, matches, truncated } });
    } catch (cause) {
      parentPort.postMessage({ error: { code: 'SEARCH_FAILED', message: `Search failed: ${cause.message}` } });
    }
  }
}
