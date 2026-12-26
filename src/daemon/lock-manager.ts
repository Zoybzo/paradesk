import { performance } from 'node:perf_hooks';
import type { LockStatsSnapshot, MicroSliceStatsSnapshot, WindowLockInfo } from '../types.js';

function round(n: number, digits = 3): number {
  const f = 10 ** digits;
  return Math.round(n * f) / f;
}

/** FIFO async mutex: one holder at a time, queued waiters are granted in order. */
class SerialMutex {
  private locked = false;
  private waiters: Array<(release: () => void) => void> = [];

  get isLocked(): boolean {
    return this.locked;
  }

  get queueLength(): number {
    return this.waiters.length;
  }

  acquire(): Promise<() => void> {
    if (!this.locked) {
      this.locked = true;
      return Promise.resolve(this.makeRelease());
    }
    return new Promise<() => void>((resolve) => {
      this.waiters.push(resolve);
    });
  }

  private makeRelease(): () => void {
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const next = this.waiters.shift();
      if (next) {
        // Hand the lock straight to the next waiter; `locked` stays true.
        next(this.makeRelease());
      } else {
        this.locked = false;
      }
    };
  }
}

function emptyStats(): LockStatsSnapshot {
  return {
    active: 0,
    queued: 0,
    acquired: 0,
    released: 0,
    maxConcurrent: 0,
    totalWaitMs: 0,
    maxWaitMs: 0,
    totalHoldMs: 0,
    maxHoldMs: 0,
    totalHoldMsObserved: 0,
  };
}

function percentile(sortedAscending: number[], p: number): number | null {
  if (sortedAscending.length === 0) return null;
  const rank = Math.ceil((p / 100) * sortedAscending.length) - 1;
  return sortedAscending[Math.max(0, Math.min(sortedAscending.length - 1, rank))];
}

interface WindowLockEntry {
  windowKey: string;
  mutex: SerialMutex;
  waiting: number;
  acquired: number;
  lastHoldMs?: number;
  lastUsedAt: number;
}

const MAX_WINDOW_ENTRIES = 256;
const MAX_RECENT_SAMPLES = 50;
const MAX_DURATION_SAMPLES = 5000;

export interface LockManagerOptions {
  maxWindowEntries?: number;
}

/**
 * Fine-grained concurrency control for Paradesk Engine B:
 *
 *  - `withWindowLock(windowKey, fn)` serializes writes to the SAME window/pid only.
 *    Different windows run fully in parallel. Read-only commands (screenshot,
 *    tree, windows, frontmost, apps) never touch this lock.
 *  - `withMicroSliceLock(fn)` is a single global mutex exclusively for the ~50ms
 *    "frontmost + clipboard" atomic commands (`atomic-paste`, `atomic-hotkey`).
 *    Everything else never waits on it.
 */
export class LockManager {
  private readonly maxWindowEntries: number;
  private readonly windowEntries = new Map<string, WindowLockEntry>();
  private readonly windowStats: LockStatsSnapshot = emptyStats();
  private readonly microMutex = new SerialMutex();
  private readonly microStats: LockStatsSnapshot = emptyStats();
  private readonly durations: number[] = [];
  private readonly recent: MicroSliceStatsSnapshot['recent'] = [];
  private microSamples = 0;

  constructor(options: LockManagerOptions = {}) {
    this.maxWindowEntries = options.maxWindowEntries ?? MAX_WINDOW_ENTRIES;
  }

  // -------------------------------------------------------------------------
  // Per-window write lock
  // -------------------------------------------------------------------------

  async withWindowLock<T>(windowKey: string, fn: () => Promise<T> | T): Promise<T> {
    if (typeof windowKey !== 'string' || windowKey.length === 0) {
      throw new Error('withWindowLock requires a non-empty windowKey');
    }
    const entry = this.entryFor(windowKey);
    const waitStart = performance.now();
    this.windowStats.queued += 1;
    entry.waiting += 1;

    const release = await entry.mutex.acquire();
    const holdStart = performance.now();
    const waitMs = holdStart - waitStart;

    this.windowStats.queued = Math.max(0, this.windowStats.queued - 1);
    entry.waiting = Math.max(0, entry.waiting - 1);
    this.windowStats.active += 1;
    this.windowStats.acquired += 1;
    this.windowStats.maxConcurrent = Math.max(this.windowStats.maxConcurrent, this.windowStats.active);
    this.windowStats.totalWaitMs += waitMs;
    this.windowStats.maxWaitMs = Math.max(this.windowStats.maxWaitMs, waitMs);
    entry.acquired += 1;
    entry.lastUsedAt = Date.now();

    try {
      return await fn();
    } finally {
      const holdMs = performance.now() - holdStart;
      this.windowStats.active = Math.max(0, this.windowStats.active - 1);
      this.windowStats.released += 1;
      this.windowStats.totalHoldMs += holdMs;
      this.windowStats.totalHoldMsObserved += holdMs;
      this.windowStats.maxHoldMs = Math.max(this.windowStats.maxHoldMs, holdMs);
      entry.lastHoldMs = round(holdMs);
      entry.lastUsedAt = Date.now();
      release();
      this.pruneWindowEntries();
    }
  }

  private entryFor(windowKey: string): WindowLockEntry {
    let entry = this.windowEntries.get(windowKey);
    if (!entry) {
      entry = {
        windowKey,
        mutex: new SerialMutex(),
        waiting: 0,
        acquired: 0,
        lastUsedAt: Date.now(),
      };
      this.windowEntries.set(windowKey, entry);
    }
    return entry;
  }

  private pruneWindowEntries(): void {
    if (this.windowEntries.size <= this.maxWindowEntries) return;
    const idle = [...this.windowEntries.values()]
      .filter((entry) => !entry.mutex.isLocked && entry.waiting === 0)
      .sort((a, b) => a.lastUsedAt - b.lastUsedAt);
    for (const entry of idle) {
      if (this.windowEntries.size <= this.maxWindowEntries) break;
      this.windowEntries.delete(entry.windowKey);
    }
  }

  // -------------------------------------------------------------------------
  // Global ~50ms micro-slice lock (frontmost + clipboard atomic actions)
  // -------------------------------------------------------------------------

  async withMicroSliceLock<T>(fn: () => Promise<T> | T, action = 'micro-slice'): Promise<T> {
    const waitStart = performance.now();
    this.microStats.queued += 1;
    const release = await this.microMutex.acquire();
    const holdStart = performance.now();
    const waitMs = holdStart - waitStart;

    this.microStats.queued = Math.max(0, this.microStats.queued - 1);
    this.microStats.active += 1;
    this.microStats.acquired += 1;
    this.microStats.maxConcurrent = Math.max(this.microStats.maxConcurrent, this.microStats.active);
    this.microStats.totalWaitMs += waitMs;
    this.microStats.maxWaitMs = Math.max(this.microStats.maxWaitMs, waitMs);

    try {
      return await fn();
    } finally {
      const holdMs = performance.now() - holdStart;
      const rounded = round(holdMs);
      this.microStats.active = Math.max(0, this.microStats.active - 1);
      this.microStats.released += 1;
      this.microStats.totalHoldMs += holdMs;
      this.microStats.totalHoldMsObserved += holdMs;
      this.microStats.maxHoldMs = Math.max(this.microStats.maxHoldMs, holdMs);

      this.microSamples += 1;
      this.durations.push(holdMs);
      if (this.durations.length > MAX_DURATION_SAMPLES) this.durations.shift();
      this.recent.push({ action, durationMs: rounded, at: Date.now() });
      if (this.recent.length > MAX_RECENT_SAMPLES) this.recent.shift();

      release();
    }
  }

  // -------------------------------------------------------------------------
  // Introspection (used by /status)
  // -------------------------------------------------------------------------

  windowInfos(): WindowLockInfo[] {
    return [...this.windowEntries.values()]
      .sort((a, b) => a.windowKey.localeCompare(b.windowKey))
      .map((entry) => ({
        windowKey: entry.windowKey,
        held: entry.mutex.isLocked,
        waiting: entry.waiting,
        acquired: entry.acquired,
        lastHoldMs: entry.lastHoldMs,
      }));
  }

  getWindowStats(): LockStatsSnapshot {
    return { ...this.windowStats };
  }

  getMicroSliceStats(): MicroSliceStatsSnapshot {
    const sorted = [...this.durations].sort((a, b) => a - b);
    const count = sorted.length;
    const sum = sorted.reduce((acc, value) => acc + value, 0);
    return {
      ...this.microStats,
      samples: this.microSamples,
      minDurationMs: count > 0 ? round(sorted[0]) : null,
      avgDurationMs: count > 0 ? round(sum / count) : null,
      maxDurationMs: count > 0 ? round(sorted[count - 1]) : null,
      p50DurationMs: percentile(sorted, 50) !== null ? round(percentile(sorted, 50) as number) : null,
      p95DurationMs: percentile(sorted, 95) !== null ? round(percentile(sorted, 95) as number) : null,
      lastDurationMs: this.recent.length > 0 ? this.recent[this.recent.length - 1].durationMs : null,
      recent: this.recent.map((sample) => ({ ...sample })),
    };
  }
}

/** Build a stable per-window lock key from a pid + window id. */
export function windowLockKey(pid: number | string, windowId: number | string): string {
  return `pid:${pid}:window:${windowId}`;
}
