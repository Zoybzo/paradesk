import { describe, expect, it } from 'vitest';
import { LockManager, windowLockKey } from '../src/daemon/lock-manager.js';

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

describe('LockManager', () => {
  it('allows true parallelism across different windows and tracks overlap', async () => {
    const locks = new LockManager();
    const intervals: Array<{ key: string; start: number; end: number }> = [];
    let entered = 0;
    let openGate!: () => void;
    const gate = new Promise<void>((resolve) => {
      openGate = resolve;
    });

    const run = async (key: string) => {
      return locks.withWindowLock(key, async () => {
        const start = Date.now();
        entered += 1;
        if (entered >= 2) openGate();
        // Hold until we know both tasks entered their critical sections simultaneously.
        await gate;
        await sleep(70);
        const end = Date.now();
        intervals.push({ key, start, end });
      });
    };

    const t0 = performance.now();
    await Promise.all([run('100:window:1001'), run('200:window:2002')]);
    const elapsed = performance.now() - t0;

    expect(intervals).toHaveLength(2);
    const [a, b] = [...intervals].sort((x, y) => x.start - y.start);
    // Real overlap: the second window entered before the first exited.
    expect(b.start).toBeLessThan(a.end);
    expect(elapsed).toBeLessThan(400);
    const stats = locks.getWindowStats();
    expect(stats.maxConcurrent).toBe(2);
    expect(stats.acquired).toBe(2);
    expect(stats.active).toBe(0);
    expect(stats.queued).toBe(0);
    expect(locks.windowInfos().filter((w) => w.held)).toHaveLength(0);
  });

  it('serializes writes to the same window without overlap', async () => {
    const locks = new LockManager();
    const key = windowLockKey(555, 777);
    const events: string[] = [];
    let inFlight = 0;
    let maxInFlight = 0;
    let observedQueued = 0;

    const tasks = [1, 2, 3].map((n) =>
      locks.withWindowLock(key, async () => {
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        events.push(`start-${n}`);
        const info = locks.windowInfos().find((w) => w.windowKey === key);
        if (info?.waiting) observedQueued = Math.max(observedQueued, info.waiting);
        await sleep(35);
        events.push(`end-${n}`);
        inFlight -= 1;
      }),
    );
    const t0 = performance.now();
    await Promise.all(tasks);
    const elapsed = performance.now() - t0;

    expect(maxInFlight).toBe(1);
    expect(events).toHaveLength(6);
    for (let i = 0; i < events.length; i += 2) {
      expect(events[i]).toMatch(/^start-/);
      expect(events[i + 1]).toMatch(/^end-/);
      // Same task starts and ends consecutively: no interleaving.
      expect(events[i].split('-')[1]).toBe(events[i + 1].split('-')[1]);
    }
    expect(observedQueued).toBeGreaterThanOrEqual(1);
    expect(elapsed).toBeGreaterThanOrEqual(90);
    const stats = locks.getWindowStats();
    expect(stats.maxConcurrent).toBe(1);
    expect(stats.acquired).toBe(3);
    expect(stats.queued).toBe(0);
    expect(stats.maxHoldMs).toBeGreaterThanOrEqual(25);
    const info = locks.windowInfos().find((w) => w.windowKey === key);
    expect(info).toMatchObject({ held: false, waiting: 0, acquired: 3 });
  });

  it('releases the lock when the critical section throws', async () => {
    const locks = new LockManager();
    const key = '10:window:20';
    await expect(
      locks.withWindowLock(key, async () => {
        await sleep(10);
        throw new Error('boom');
      }),
    ).rejects.toThrow('boom');
    const after = await locks.withWindowLock(key, async () => 'ok');
    expect(after).toBe('ok');
    const stats = locks.getWindowStats();
    expect(stats.active).toBe(0);
    expect(stats.acquired).toBe(2);
    expect(stats.released).toBe(2);
  });

  it('serializes micro-slice actions globally and records latency metrics', async () => {
    const locks = new LockManager();
    let inFlight = 0;
    let maxInFlight = 0;
    const order: number[] = [];

    const tasks = [1, 2, 3, 4].map((n) =>
      locks.withMicroSliceLock(async () => {
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        order.push(n);
        await sleep(25);
        inFlight -= 1;
        return n;
      }, `atomic-${n}`),
    );
    const t0 = performance.now();
    const results = await Promise.all(tasks);
    const elapsed = performance.now() - t0;

    expect(results.sort()).toEqual([1, 2, 3, 4]);
    expect(maxInFlight).toBe(1);
    expect(order).toEqual([1, 2, 3, 4]);
    expect(elapsed).toBeGreaterThanOrEqual(80); // 4 slices * 25ms cannot overlap
    const stats = locks.getMicroSliceStats();
    expect(stats.acquired).toBe(4);
    expect(stats.released).toBe(4);
    expect(stats.samples).toBe(4);
    expect(stats.maxConcurrent).toBe(1);
    expect(stats.minDurationMs).toBeGreaterThanOrEqual(20);
    expect(stats.maxDurationMs).toBeGreaterThanOrEqual(stats.p50DurationMs ?? 0);
    expect(stats.p50DurationMs).not.toBeNull();
    expect(stats.p95DurationMs).not.toBeNull();
    expect(stats.recent).toHaveLength(4);
    expect(stats.recent.map((r) => r.action)).toEqual(['atomic-1', 'atomic-2', 'atomic-3', 'atomic-4']);
  });

  it('does not let a held window write lock block reads or other windows', async () => {
    const locks = new LockManager();
    let releaseHolder!: () => void;
    const holderEntered = new Promise<void>((resolve) => {
      void locks.withWindowLock('1:window:1', async () => {
        resolve();
        await new Promise<void>((r) => {
          releaseHolder = r;
        });
      });
    });
    await holderEntered;

    // Read-only interactions bypass withWindowLock entirely; while the write lock is held,
    // reads plus another window must finish immediately.
    const t0 = performance.now();
    const snapshot = locks.windowInfos();
    const otherWindow = locks.withWindowLock('2:window:2', async () => 'other-ok');
    const microSlice = locks.withMicroSliceLock(async () => 'micro-ok');
    expect(await otherWindow).toBe('other-ok');
    expect(await microSlice).toBe('micro-ok');
    const elapsed = performance.now() - t0;
    const stats = locks.getWindowStats();

    expect(snapshot.find((w) => w.windowKey === '1:window:1')?.held).toBe(true);
    expect(stats.active).toBe(1);
    expect(stats.maxConcurrent).toBeGreaterThanOrEqual(2);
    expect(elapsed).toBeLessThan(200);

    releaseHolder();
    await sleep(10);
    expect(locks.getWindowStats().active).toBe(0);
  });
});
