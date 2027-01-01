import { setTimeout, clearTimeout } from 'node:timers';
import crypto from 'node:crypto';

const MAX_TIMERS_PER_TASK = 8;
const MAX_DURATION_SEC = 86400; // 24 hours
const MIN_INTERVAL_SEC = 5;
const MAX_ITERATIONS = 200;
const VALID_WAKE_ON = new Set(['never', 'any', 'subagent', 'process']);

// Keep the reviewer's description and the actual timer limit identical.
export function timerIterations(args) {
  if (args.durationSeconds != null) return 1;
  return Math.max(1, Math.min(MAX_ITERATIONS, Number.isInteger(args.maxIterations) ? args.maxIterations : 20));
}

const MISSED_AFTER_MS = 10 * 60_000;

/**
 * Manages per-task one-shot wait timers, recurring interval schedules,
 * and reactive early wakeups (e.g., when a background subagent or daemon settles).
 * All handles are unref()'d so they never block clean process shutdown.
 */
export class TaskTimerManager {
  constructor({ store, onFire }) {
    this.store = store;
    this.onFire = onFire;
    /** @type {Map<string, Map<string, { meta: any, handle: any }>>} */
    this.byTask = new Map();
    this.closed = false;
  }

  _taskMap(taskId) {
    let m = this.byTask.get(taskId);
    if (!m) {
      m = new Map();
      this.byTask.set(taskId, m);
    }
    return m;
  }

  _syncStore(taskId, eventType = null, eventData = null) {
    try {
      const m = this.byTask.get(taskId);
      const list = m ? [...m.values()].map(entry => ({ ...entry.meta })) : [];
      this.store.updateTask(
        taskId,
        current => {
          current.timers = list;
          return current;
        },
        eventType || undefined,
        eventData || undefined
      );
    } catch {
      // Task may have been deleted/purged.
    }
  }

  list(taskId) {
    const m = this.byTask.get(taskId);
    return m ? [...m.values()].map(entry => ({ ...entry.meta })) : [];
  }

  schedule(taskId, args = {}) {
    if (this.closed) {
      return { ok: false, error: { code: 'TIMER_UNAVAILABLE', message: 'Timer manager is shut down.' } };
    }
    const prompt = String(args.prompt || '').trim().slice(0, 2000);
    if (!prompt) {
      return { ok: false, error: { code: 'INVALID_TOOL', message: 'task.schedule requires a non-empty prompt.' } };
    }
    const hasDuration = args.durationSeconds !== undefined && args.durationSeconds !== null;
    const hasInterval = args.intervalSeconds !== undefined && args.intervalSeconds !== null;
    if (hasDuration === hasInterval) {
      return { ok: false, error: { code: 'INVALID_TOOL', message: 'Provide exactly one of durationSeconds (one-shot timer) or intervalSeconds (recurring schedule).' } };
    }
    const mode = hasDuration ? 'once' : 'interval';
    const rawSec = Number(hasDuration ? args.durationSeconds : args.intervalSeconds);
    const minSec = mode === 'once' ? 1 : MIN_INTERVAL_SEC;
    if (!Number.isFinite(rawSec) || rawSec < minSec || rawSec > MAX_DURATION_SEC) {
      return { ok: false, error: { code: 'INVALID_TOOL', message: `${mode === 'once' ? 'durationSeconds' : 'intervalSeconds'} must be between ${minSec} and ${MAX_DURATION_SEC}.` } };
    }
    const seconds = Math.round(rawSec);
    const wakeOn = VALID_WAKE_ON.has(args.wakeOn) ? args.wakeOn : 'never';
    const maxIterations = timerIterations(args);
    const label = typeof args.label === 'string' && args.label.trim() ? args.label.trim().slice(0, 80) : null;

    const map = this._taskMap(taskId);
    if (map.size >= MAX_TIMERS_PER_TASK) {
      return { ok: false, error: { code: 'TIMER_LIMIT', message: `Task already has ${MAX_TIMERS_PER_TASK} active timers. Cancel one before scheduling another.` } };
    }

    const timerId = `tmr_${crypto.randomBytes(4).toString('hex')}`;
    const now = Date.now();
    const fireAtMs = now + seconds * 1000;
    const meta = {
      timerId,
      mode,
      seconds,
      prompt,
      label: label || (mode === 'once' ? `Wait ${seconds}s` : `Every ${seconds}s`),
      wakeOn,
      iteration: 0,
      maxIterations,
      createdAt: new Date(now).toISOString(),
      nextFireAt: new Date(fireAtMs).toISOString(),
    };

    const entry = { meta, handle: null };
    map.set(timerId, entry);
    this._arm(taskId, entry, seconds * 1000);
    this._syncStore(taskId, 'timer.scheduled', { ...meta });

    return {
      ok: true,
      timerId,
      mode,
      seconds,
      nextFireAt: meta.nextFireAt,
      maxIterations,
      wakeOn,
      label: meta.label,
      note: mode === 'once'
        ? `Timer ${timerId} armed for ${seconds}s. You may finish your turn now; the harness will wake this task automatically when it fires.`
        : `Recurring schedule ${timerId} armed every ${seconds}s (up to ${maxIterations} runs).`,
    };
  }

  /**
   * Timers live in memory. After a start, arm the saved ones again. One that came due moments ago still fires.
   * One that came due long ago is called missed: starting old work by surprise could cost money or do harm.
   */
  restore(tasks) {
    let late = 0;
    for (const task of tasks) {
      if (!Array.isArray(task?.timers) || !task.timers.length || task.status === 'cancelled') continue;
      const missed = [];
      for (const meta of task.timers.slice(0, MAX_TIMERS_PER_TASK)) {
        const due = Date.parse(meta?.nextFireAt), wait = due - Date.now();
        if (!meta?.timerId || this.byTask.get(task.id)?.has(meta.timerId)) continue;
        if (!Number.isFinite(due) || wait < -MISSED_AFTER_MS || task.status === 'paused') { missed.push(meta.timerId); continue; }
        const entry = { meta: { ...meta }, handle: null };
        this._taskMap(task.id).set(meta.timerId, entry);
        this._arm(task.id, entry, wait > 3000 ? wait : 3000 + 2000 * late++);
      }
      if (missed.length) this._syncStore(task.id, 'timer.cancelled', { cancelledIds: missed, remaining: this.byTask.get(task.id)?.size || 0, reason: 'Missed while the app was closed' });
    }
  }

  _arm(taskId, entry, delayMs) {
    if (entry.handle) clearTimeout(entry.handle);
    const h = setTimeout(() => {
      entry.handle = null;
      this._trigger(taskId, entry.meta.timerId, { earlyWake: false, eventSummary: null });
    }, Math.max(50, delayMs));
    h.unref?.();
    entry.handle = h;
  }

  _trigger(taskId, timerId, { earlyWake = false, eventSummary = null } = {}) {
    if (this.closed) return;
    const map = this.byTask.get(taskId);
    const entry = map?.get(timerId);
    if (!entry) return;
    if (entry.handle) {
      clearTimeout(entry.handle);
      entry.handle = null;
    }

    entry.meta.iteration += 1;
    const remaining = Math.max(0, entry.meta.maxIterations - entry.meta.iteration);
    const payload = {
      timerId,
      mode: entry.meta.mode,
      label: entry.meta.label,
      prompt: entry.meta.prompt,
      iteration: entry.meta.iteration,
      maxIterations: entry.meta.maxIterations,
      remainingIterations: remaining,
      earlyWake,
      eventSummary,
      firedAt: new Date().toISOString(),
    };

    if (entry.meta.mode === 'once' || remaining <= 0 || earlyWake) {
      map.delete(timerId);
      if (map.size === 0) this.byTask.delete(taskId);
    } else {
      const nextMs = Date.now() + entry.meta.seconds * 1000;
      entry.meta.nextFireAt = new Date(nextMs).toISOString();
      this._arm(taskId, entry, entry.meta.seconds * 1000);
    }

    this._syncStore(taskId, 'timer.fired', payload);
    try {
      this.onFire?.(taskId, payload);
    } catch {
      // Never crash the timer loop on wakeup callback errors.
    }
  }

  /**
   * Called by Runtime when an async event occurs (background subagent finished,
   * daemon exited, or owner message arrived) to wake matching timers early.
   */
  notifyEvent(taskId, kind, eventSummary = null) {
    if (this.closed) return 0;
    const map = this.byTask.get(taskId);
    if (!map || map.size === 0) return 0;
    const matching = [];
    for (const [timerId, entry] of map.entries()) {
      const cond = entry.meta.wakeOn;
      if (cond === 'never') continue;
      if (cond === 'any' || cond === kind) matching.push(timerId);
    }
    for (const timerId of matching) {
      this._trigger(taskId, timerId, { earlyWake: true, eventSummary });
    }
    return matching.length;
  }

  cancel(taskId, timerId = 'all', reason = 'Cancelled') {
    const map = this.byTask.get(taskId);
    if (!map || map.size === 0) {
      // A saved timer with nothing behind it would stay on screen for good.
      let saved = [];
      try { saved = this.store.getTask(taskId)?.timers || []; } catch { /* The chat is gone. */ }
      if (saved.length) this._syncStore(taskId, 'timer.cancelled', { cancelledIds: saved.map(timer => timer.timerId), remaining: 0, reason });
      return { ok: true, cancelledIds: saved.map(timer => timer.timerId), remaining: 0 };
    }
    const cancelledIds = [];
    if (timerId === 'all' || !timerId) {
      for (const [id, entry] of map.entries()) {
        if (entry.handle) clearTimeout(entry.handle);
        cancelledIds.push(id);
      }
      this.byTask.delete(taskId);
    } else {
      const entry = map.get(timerId);
      if (!entry) {
        return { ok: false, error: { code: 'TIMER_NOT_FOUND', message: `No active timer with id "${timerId}".` } };
      }
      if (entry.handle) clearTimeout(entry.handle);
      map.delete(timerId);
      if (map.size === 0) this.byTask.delete(taskId);
      cancelledIds.push(timerId);
    }
    const remaining = this.byTask.get(taskId)?.size || 0;
    this._syncStore(taskId, 'timer.cancelled', { cancelledIds, remaining, reason });
    return { ok: true, cancelledIds, remaining };
  }

  clearTask(taskId, reason = 'Task stopped') {
    const map = this.byTask.get(taskId);
    if (!map || map.size === 0) return;
    this.cancel(taskId, 'all', reason);
  }

  clearAll() {
    this.closed = true;
    for (const map of this.byTask.values()) {
      for (const entry of map.values()) {
        if (entry.handle) clearTimeout(entry.handle);
      }
    }
    this.byTask.clear();
  }
}
