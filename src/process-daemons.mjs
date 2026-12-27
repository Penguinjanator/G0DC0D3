// @ts-check
/**
 * Sandboxed Background Process / Dev-Server Pool (`process.start`, `process.logs`, `process.stop`).
 * Every daemon uses the shared task runner, the task network policy, ring-buffered logs, and
 * bounded process-group cleanup on stop, idle timeout, or task/runtime close.
 */
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { StringDecoder } from 'node:string_decoder';
import { RUNNER_LIMITS, withTaskProcess, validateExecution, isSandboxSupportedPlatform, redactCredentialOutput } from './runner.mjs';
import { executionNetworkPolicy } from './execution-network.mjs';

export const MAX_DAEMONS_PER_TASK = 12;
export const MAX_LOG_CHARS = 131072;
const MAX_DAEMON_TTL_MS = 2 * 60 * 60 * 1000;
export const MAX_RETAINED_EXITED = 24;

/** @param {string} code @param {string} message */
function fault(code, message) {
  return Object.assign(new Error(message), { code });
}

/**
 * Append to bounded log ring buffer without splitting a UTF-16 surrogate pair at the slice boundary.
 * @param {string} buf
 * @param {string} chunk
 * @param {number} [maxChars]
 */
export function appendRing(buf, chunk, maxChars = MAX_LOG_CHARS) {
  const next = buf + chunk;
  if (next.length <= maxChars) return next;
  let start = next.length - maxChars;
  // If start lands on a UTF-16 low surrogate (0xDC00..0xDFFF), advance past it so we never emit an unpaired surrogate.
  const code = next.charCodeAt(start);
  if (code >= 0xDC00 && code <= 0xDFFF) start += 1;
  return next.slice(start);
}

/** @param {Map<string, any>} map @param {number} [maxExited] */
export function evictExitedDaemons(map, maxExited = MAX_RETAINED_EXITED) {
  const exited = [...map.values()].filter(d => !d.running);
  if (exited.length > maxExited) {
    exited.sort((a, b) => a.startedAt - b.startedAt);
    for (const old of exited.slice(0, exited.length - maxExited)) map.delete(old.processId);
  }
}

const ACTIVE_DAEMON_PIDS = new Set();
let daemonExitReaperRegistered = false;
function registerDaemonExitReaper() {
  if (daemonExitReaperRegistered) return;
  daemonExitReaperRegistered = true;
  process.once('exit', () => {
    for (const pid of ACTIVE_DAEMON_PIDS) {
      try {
        if (process.platform !== 'win32') process.kill(-pid, 'SIGKILL');
        else process.kill(pid, 'SIGKILL');
      } catch {}
    }
    ACTIVE_DAEMON_PIDS.clear();
  });
}

export class ProcessDaemonPool {
  constructor() {
    /** @type {Map<string, Map<string, any>>} */
    this.byTask = new Map();
  }

  /**
   * Launch a sandboxed background process (e.g. dev server) and wait briefly for startup output.
   * @param {any} task
   * @param {{ command?: string, cwd?: string, waitMs?: number }} args
   * @param {{ signal?: AbortSignal | null, privacy?: any, processEnv?: Record<string, string> | null, redactTokens?: string[], onCleanup?: (() => void) | null }} [opts]
   */
  async start(task, { command, cwd = '.', waitMs = 1500 } = {}, { signal = null, privacy = null, processEnv = null, redactTokens = [], onCleanup = null } = {}) {
    let cleanedUp = false;
    const runCleanup = () => {
      if (cleanedUp) return;
      cleanedUp = true;
      try { onCleanup?.(); } catch {}
    };
    const safeRedact = (text) => redactTokens?.length ? redactCredentialOutput(text, redactTokens) : text;
    try {
      const grant = validateExecution(task.execution);
      if (!grant.enabled) throw fault('EXECUTION_DENIED', 'The owner has not enabled command execution for this task.');
      if (!isSandboxSupportedPlatform()) {
        throw fault('ISOLATION_UNAVAILABLE', 'Sandboxed background daemons require macOS Seatbelt, Linux bubblewrap or Windows AppContainer.');
      }
      if (typeof command !== 'string' || !command.trim() || command.includes('\0') || command.length > RUNNER_LIMITS.maxCommandChars) {
        throw fault('INVALID_TOOL', `Command must be nonempty and at most ${RUNNER_LIMITS.maxCommandChars} characters.`);
      }
      if (signal?.aborted) throw fault('EXECUTION_CANCELLED', 'Background process cancelled before dispatch.');
      const taskId = String(task.id || 'default');
      let map = this.byTask.get(taskId);
      if (!map) {
        map = new Map();
        this.byTask.set(taskId, map);
      }
      const activeCount = [...map.values()].filter(d => d.running).length;
      if (activeCount >= MAX_DAEMONS_PER_TASK) {
        throw fault('DAEMON_LIMIT', `At most ${MAX_DAEMONS_PER_TASK} concurrent background processes are allowed per task; stop one first.`);
      }

      const networkPolicy = executionNetworkPolicy(grant, privacy);
      const effectiveNetwork = networkPolicy.mode !== 'offline';
      registerDaemonExitReaper();
      const processId = `proc_${randomUUID().slice(0, 8)}`;
      let readyResolve, readyReject;
      const ready = new Promise((resolve, reject) => { readyResolve = resolve; readyReject = reject; });
      // Reserve before asynchronous setup so simultaneous starts share the limit
      // and task cleanup can see a job even while its boundary is being prepared.
      map.set(processId, { processId, command, startedAt: Date.now(), running: true, starting: ready, stdout: '', stderr: '', exitCode: null, redactTokens, cleanup: runCleanup });
      const completion = withTaskProcess(task, { command, cwd }, { signal, privacy, processEnv, allowLoopback: true, authenticateGh: false }, (executable, args, options) => new Promise((resolve, reject) => {
        const isWin = process.platform === 'win32';
        const proc = spawn(executable, args, {
          cwd: options.cwd,
          env: options.env,
          stdio: [isWin ? 'pipe' : 'ignore', 'pipe', 'pipe'],
          detached: !isWin,
          windowsHide: true,
        });
        proc.once('error', reject);
        proc.once('close', () => resolve({}));
        readyResolve(proc);
      })).catch(err => { readyReject(err); });
      let child;
      try { child = await ready; }
      catch (error) { map.delete(processId); throw error; }
      if (child.pid) {
        ACTIVE_DAEMON_PIDS.add(child.pid);
        child.once('exit', () => ACTIVE_DAEMON_PIDS.delete(child.pid));
      }

      const record = {
        processId,
        command,
        cwd,
        pid: child.pid ?? null,
        child,
        completion,
        startedAt: Date.now(),
        running: true,
        exitCode: null,
        signal: null,
        stdout: '',
        stderr: '',
        ttlTimer: null,
        redactTokens: Array.isArray(redactTokens) ? redactTokens : [],
        cleanup: runCleanup,
      };

      const stdoutDecoder = new StringDecoder('utf8');
      const stderrDecoder = new StringDecoder('utf8');
      const flushDecoders = () => {
        const remOut = stdoutDecoder.end();
        if (remOut) record.stdout = appendRing(record.stdout, remOut);
        const remErr = stderrDecoder.end();
        if (remErr) record.stderr = appendRing(record.stderr, remErr);
      };

      child.stdout?.on('data', chunk => {
        const text = Buffer.isBuffer(chunk) ? stdoutDecoder.write(chunk) : String(chunk);
        if (text) record.stdout = appendRing(record.stdout, text);
      });
      child.stderr?.on('data', chunk => {
        const text = Buffer.isBuffer(chunk) ? stderrDecoder.write(chunk) : String(chunk);
        if (text) record.stderr = appendRing(record.stderr, text);
      });
      child.on('exit', (code, sig) => {
        record.running = false;
        record.exitCode = code;
        record.signal = sig || null;
        if (record.ttlTimer) { clearTimeout(record.ttlTimer); record.ttlTimer = null; }
        runCleanup();
        if (Number.isInteger(record.pid) && process.platform !== 'win32') {
          try { process.kill(-record.pid, 'SIGKILL'); } catch {}
        }
      });
      child.on('close', () => {
        flushDecoders();
        runCleanup();
        // Evict oldest exited records to prevent unbounded log memory retention
        evictExitedDaemons(map);
      });
      child.on('error', err => {
        flushDecoders();
        record.running = false;
        if (record.ttlTimer) { clearTimeout(record.ttlTimer); record.ttlTimer = null; }
        runCleanup();
        record.stderr = appendRing(record.stderr, `\n[spawn error] ${err.message}`);

        evictExitedDaemons(map);
      });

      record.ttlTimer = setTimeout(() => {
        this.stop(taskId, { processId }).catch(() => {});
      }, MAX_DAEMON_TTL_MS);
      record.ttlTimer.unref?.();

      map.set(processId, record);

      const boundedWait = Math.max(150, Math.min(5000, Number.isFinite(waitMs) ? Number(waitMs) : 1500));
      let abortedDuringWait = false;
      await new Promise(resolve => {
        const done = () => {
          clearTimeout(t);
          child.off('close', done);
          child.off('error', done);
          signal?.removeEventListener('abort', onAbort);
          resolve(undefined);
        };
        const onAbort = () => { abortedDuringWait = true; done(); };
        const t = setTimeout(done, boundedWait);
        child.once('close', done);
        child.once('error', done);
        signal?.addEventListener('abort', onAbort, { once: true });
      });
      if (abortedDuringWait || signal?.aborted) {
        await this.stop(taskId, { processId }).catch(() => {});
        throw fault('EXECUTION_CANCELLED', 'Background process cancelled during startup.');
      }

      return {
        ok: true,
        processId,
        pid: record.pid,
        running: record.running,
        exitCode: record.exitCode,
        stdout: safeRedact(record.stdout.slice(-4000)),
        stderr: safeRedact(record.stderr.slice(-4000)),
        cwd,
        network: effectiveNetwork,
        networkMode: networkPolicy.mode,
      };
    } catch (err) {
      runCleanup();
      throw err;
    }
  }

  /** @param {Map<string, any> | undefined} map */
  _describeKnownProcesses(map) {
    if (!map || !map.size) return 'No background processes are currently running — start one with process.start.';
    // A long-lived server can predate every retained exit. Never echo command arguments.
    const items = [...map.values()].reverse()
      .sort((a, b) => Number(b.running) - Number(a.running))
      .slice(0, 6)
      .map(d => `${d.processId} (${d.running ? 'running' : 'exited ' + (d.exitCode ?? '?')})`);
    return `Known processes: ${items.join(', ')}.`;
  }

  /**
   * Read ring-buffered logs for a specific background process, or list all processes for the task.
   * @param {string} taskId
   * @param {{ processId?: string, tailChars?: number }} [args]
   */
  logs(taskId, { processId, tailChars = 8000 } = {}) {
    const map = this.byTask.get(String(taskId || 'default'));
    const limit = Math.max(256, Math.min(MAX_LOG_CHARS, Number.isFinite(tailChars) ? Number(tailChars) : 8000));
    if (!processId) {
      const processes = map ? [...map.values()].map(d => ({
        processId: d.processId,
        command: d.command.slice(0, 160),
        running: d.running,
        exitCode: d.exitCode,
        durationMs: Date.now() - d.startedAt,
      })) : [];
      return { ok: true, processes };
    }
    const record = map?.get(processId);
    if (!record) throw fault('PROCESS_NOT_FOUND', `No background process with id "${processId}" exists for this task. ${this._describeKnownProcesses(map)}`);
    const tokens = record.redactTokens;
    return {
      ok: true,
      processId: record.processId,
      running: record.running,
      exitCode: record.exitCode,
      stdout: tokens?.length ? redactCredentialOutput(record.stdout.slice(-limit), tokens) : record.stdout.slice(-limit),
      stderr: tokens?.length ? redactCredentialOutput(record.stderr.slice(-limit), tokens) : record.stderr.slice(-limit),
      durationMs: Date.now() - record.startedAt,
    };
  }

  /**
   * Terminate a background process group cleanly and remove its scratch directory.
   * @param {string} taskId
   * @param {{ processId?: string }} [args]
   */
  async stop(taskId, { processId } = {}) {
    const map = this.byTask.get(String(taskId || 'default'));
    const record = processId ? map?.get(processId) : null;
    if (!record) throw fault('PROCESS_NOT_FOUND', `No background process with id "${processId}" exists for this task. ${this._describeKnownProcesses(map)}`);
    if (record.starting) {
      await record.starting;
      return this.stop(taskId, { processId });
    }
    if (record.ttlTimer) { clearTimeout(record.ttlTimer); record.ttlTimer = null; }
    if (Number.isInteger(record.pid) && record.running) {
      let groupAlive = true;
      if (groupAlive) {
        try { record.child.stdin?.end?.(); } catch {}
        if (process.platform !== 'win32') {
          try { process.kill(-record.pid, 'SIGTERM'); } catch {}
        }
        await new Promise(resolve => {
          let settled = false;
          const finish = () => {
            if (settled) return;
            settled = true;
            clearTimeout(t);
            record.child.off('exit', onExit);
            resolve(undefined);
          };
          const onExit = () => {
            clearTimeout(t);
            setTimeout(() => {
              if (process.platform !== 'win32') {
                try { process.kill(-record.pid, 'SIGKILL'); } catch {}
              }
              finish();
            }, 60);
          };
          const t = setTimeout(() => {
            if (process.platform !== 'win32') {
              try { process.kill(-record.pid, 'SIGKILL'); } catch {}
            }
            try { record.child.kill('SIGKILL'); } catch {}
            finish();
          }, 500);
          record.child.once('exit', onExit);
        });
      }
    }
    record.running = false;
    try { record.cleanup?.(); } catch {}
    await record.completion;
    return { ok: true, processId: record.processId, stopped: true, exitCode: record.exitCode };
  }

  /** @param {string} taskId */
  async stopAllForTask(taskId) {
    const map = this.byTask.get(String(taskId || 'default'));
    if (!map) return;
    await Promise.all([...map.keys()].map(processId => this.stop(taskId, { processId }).catch(() => {})));
    this.byTask.delete(String(taskId || 'default'));
  }

  async closeAll() {
    await Promise.all([...this.byTask.keys()].map(taskId => this.stopAllForTask(taskId)));
  }
}
