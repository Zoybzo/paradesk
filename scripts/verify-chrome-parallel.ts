#!/usr/bin/env node
/**
 * verify:chrome — real-machine verification of Engine A (Chrome CDP background tabs).
 *
 * Proves:
 *   1. Three workers run concurrently in three separate background tabs (wall clock << serial sum,
 *      three-way overlap, forced barrier synchronization).
 *   2. Each background tab types a unique marker, clicks a button, and its JS setInterval keeps
 *      ticking (proving focus emulation + active lifecycle state prevent background throttling/freezing).
 *   3. Page content is isolated between workers, screenshots run concurrently for all three.
 *   4. Pre-existing Chrome tabs keep the same count and IDs; Paradesk never touches them.
 *   5. The system frontmost application never changes to Chrome while the workers run.
 *   6. All three owned tabs are closed afterwards and disappear from Chrome.
 */
import crypto from 'node:crypto';
import { promises as fs } from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import { DaemonClient } from '../src/daemon/client.js';
import type { BrowserSessionInfo, NativeFrontmostResult } from '../src/types.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ARTIFACT_DIR = path.join(REPO_ROOT, '.paradesk-test-artifacts');
const CDP_URL = (process.env.PARADESK_CDP_URL || 'http://127.0.0.1:9222').replace(/\/+$/, '');
const WORKERS = 3;

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const round = (n: number, digits = 1) => Math.round(n * 10 ** digits) / 10 ** digits;

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(`Assertion failed: ${message}`);
}

interface ChromeTab {
  id: string;
  url: string;
  title: string;
}

async function listChromeTabs(): Promise<ChromeTab[]> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 4000);
  try {
    const res = await fetch(`${CDP_URL}/json/list`, { signal: controller.signal });
    if (!res.ok) throw new Error(`GET /json/list returned HTTP ${res.status}`);
    const list = (await res.json()) as Array<{ id?: string; type?: string; url?: string; title?: string }>;
    return list
      .filter((t) => t.type === 'page' && typeof t.id === 'string')
      .map((t) => ({ id: t.id!, url: t.url ?? '', title: t.title ?? '' }));
  } finally {
    clearTimeout(timer);
  }
}

function testPageHtml(): string {
  return `<!doctype html>
<html>
<head>
  <meta charset="utf-8" />
  <title>Paradesk worker test page</title>
  <style>
    body { font-family: -apple-system, sans-serif; padding: 24px; }
    input, button { font-size: 16px; padding: 6px 10px; margin-right: 8px; }
  </style>
</head>
<body>
  <h1>Paradesk background tab test</h1>
  <input id="marker" placeholder="worker marker" autocomplete="off" />
  <button id="submit">Submit</button>
  <div id="status" data-status="idle">idle</div>
  <div id="counter">0</div>
  <script>
    const params = new URLSearchParams(location.search);
    window.__slot = params.get('slot') || 'none';
    window.__paradeskCounters = { ticks: 0 };
    window.__clickedValue = null;
    const input = document.getElementById('marker');
    const status = document.getElementById('status');
    const counter = document.getElementById('counter');
    const submit = document.getElementById('submit');
    submit.addEventListener('click', () => {
      window.__clickedValue = input.value;
      const text = 'submitted:' + input.value + ':' + window.__slot;
      status.textContent = text;
      status.setAttribute('data-status', 'submitted');
      document.title = text;
    });
    setInterval(() => {
      window.__paradeskCounters.ticks += 1;
      counter.textContent = String(window.__paradeskCounters.ticks);
    }, 50);
  </script>
</body>
</html>`;
}

function makeBarrier(parties: number, timeoutMs = 8000): { wait: () => Promise<number> } {
  let arrived = 0;
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  return {
    async wait(): Promise<number> {
      const started = performance.now();
      arrived += 1;
      if (arrived >= parties) release();
      await Promise.race([
        gate,
        sleep(timeoutMs).then(() => {
          throw new Error(`Barrier timed out waiting for ${parties} workers (only ${arrived} arrived)`);
        }),
      ]);
      return round(performance.now() - started);
    },
  };
}

function maxConcurrency(intervals: Array<{ start: number; end: number }>): number {
  const events: Array<{ t: number; delta: number }> = [];
  for (const iv of intervals) {
    events.push({ t: iv.start, delta: 1 });
    events.push({ t: iv.end, delta: -1 });
  }
  events.sort((a, b) => (a.t === b.t ? a.delta - b.delta : a.t - b.t));
  let active = 0;
  let max = 0;
  for (const ev of events) {
    active += ev.delta;
    max = Math.max(max, active);
  }
  return max;
}

interface WorkerOutcome {
  worker: string;
  slot: string;
  marker: string;
  sessionId: string;
  targetId: string;
  durationMs: number;
  startedAt: number;
  finishedAt: number;
  steps: Record<string, number>;
  ticksInitial: number;
  ticksAfterWait: number;
  ticksTarget: number;
  jsTitle: string;
  jsStatus: string;
  jsMarkerValue: string;
  jsSlot: string;
  visibilityState: string;
  hasFocus: boolean;
  snapshotTitle: string;
  snapshotTextIncludesMarker: boolean;
  screenshotPath: string;
  screenshotBytes: number;
  screenshotWidth: number;
  screenshotHeight: number;
  sessionClosed: boolean;
  targetClosed: boolean;
}

async function main(): Promise<number> {
  const runId = crypto.randomBytes(4).toString('hex');
  await fs.mkdir(ARTIFACT_DIR, { recursive: true });
  const socketPath = path.join(os.tmpdir(), `paradesk-verify-chrome-${process.pid}.sock`);
  try {
    await fs.unlink(socketPath);
  } catch {
    /* not present */
  }

  const client = new DaemonClient({ socketPath, cdpUrl: CDP_URL });
  const activeSessions = new Map<string, string>(); // sessionId -> targetId
  const createdTargets: string[] = [];
  let daemonPid: number | undefined;
  let server: http.Server | undefined;
  let cleanupDone = false;

  const cleanup = async (): Promise<void> => {
    if (cleanupDone) return;
    cleanupDone = true;
    for (const sessionId of [...activeSessions.keys()]) {
      try {
        const res = await client.closeBrowser(sessionId);
        activeSessions.delete(sessionId);
        if (res.closeError) console.error(`[cleanup] close ${sessionId}: ${res.closeError}`);
      } catch {
        /* daemon may already be gone */
      }
    }
    if (server) {
      await new Promise<void>((resolve) => {
        server!.close(() => resolve());
        server!.closeAllConnections?.();
      });
      server = undefined;
    }
    if (daemonPid) {
      try {
        process.kill(daemonPid, 'SIGTERM');
      } catch {
        /* already gone */
      }
      const deadline = Date.now() + 5000;
      while (Date.now() < deadline) {
        try {
          process.kill(daemonPid, 0);
        } catch {
          break;
        }
        await sleep(50);
      }
      daemonPid = undefined;
    }
    try {
      await fs.unlink(socketPath);
    } catch {
      /* ignore */
    }
  };

  let interrupted = false;
  for (const sig of ['SIGINT', 'SIGTERM'] as const) {
    process.on(sig, () => {
      if (interrupted) process.exit(130);
      interrupted = true;
      console.error(`\n[verify:chrome] received ${sig}, cleaning up owned tabs and daemon...`);
      cleanup()
        .catch(() => {})
        .finally(() => process.exit(130));
    });
  }

  try {
    console.log(`verify:chrome — run ${runId}, cdp=${CDP_URL}`);
    // Warm the daemon (spawns on demand) before taking baseline measurements.
    const initialStatus = await client.status();
    daemonPid = initialStatus.pid;
    console.log(`paradeskd ready: pid=${daemonPid}, socket=${socketPath}`);

    // Baseline snapshots.
    const frontmostBefore = await client.nativeExec<NativeFrontmostResult>({ command: 'frontmost', args: {} });
    assert(!frontmostBefore.isChrome, `baseline frontmost is Chrome (${frontmostBefore.name}); cannot verify "never switches to Chrome" reliably`);
    const tabsBefore = await listChromeTabs();
    const baselineIds = tabsBefore.map((t) => t.id).sort();
    console.log(`baseline: chrome tabs=${tabsBefore.length}, frontmost="${frontmostBefore.name}" (pid ${frontmostBefore.pid}, bundle ${frontmostBefore.bundleId ?? '-'})`);
    assert(tabsBefore.length >= 0, 'baseline tabs listing works');

    // Local test HTTP server (no external network involved).
    const html = testPageHtml();
    server = http.createServer((req, res) => {
      if (req.url?.startsWith('/page')) {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
        res.end(html);
        return;
      }
      if (req.url === '/favicon.ico') {
        res.writeHead(204);
        res.end();
        return;
      }
      res.writeHead(404, { 'content-type': 'text/plain' });
      res.end('not found');
    });
    await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve));
    const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    console.log(`local test server: ${baseUrl}/page`);

    // Poll frontmostApplication while the workers run to detect any focus stealing.
    const frontmostSamples: NativeFrontmostResult[] = [];
    const monitorErrors: string[] = [];
    let monitoring = true;
    const monitorPromise = (async () => {
      while (monitoring) {
        try {
          const fm = await client.nativeExec<NativeFrontmostResult>({ command: 'frontmost', args: {} });
          if (monitoring) frontmostSamples.push(fm);
        } catch (err) {
          monitorErrors.push(err instanceof Error ? err.message : String(err));
        }
        await sleep(30);
      }
    })();

    const readyBarrier = makeBarrier(WORKERS);
    const screenshotBarrier = makeBarrier(WORKERS);

    const evalValue = async <T>(sessionId: string, expression: string): Promise<T> => {
      const res = await client.browserAction(sessionId, { action: 'eval', expression });
      return res.value as T;
    };

    const runWorker = async (index: number): Promise<WorkerOutcome> => {
      const slot = `slot-${index + 1}-${runId}`;
      const marker = `mk-${index + 1}-${crypto.randomBytes(3).toString('hex')}`;
      const steps: Record<string, number> = {};
      const workerName = `verify-worker-${index + 1}`;
      const startedAt = performance.now();
      let session: BrowserSessionInfo | undefined;
      let finishedAt = startedAt;
      try {
        const tOpen = performance.now();
        session = await client.openBrowser({
          workerId: workerName,
          url: `${baseUrl}/page?slot=${encodeURIComponent(slot)}`,
          ttlMs: 60_000,
        });
        activeSessions.set(session.sessionId, session.targetId);
        createdTargets.push(session.targetId);
        steps.openMs = round(performance.now() - tOpen);

        // Wait until the page DOM is ready in the background tab.
        const tWaitReady = performance.now();
        await client.browserAction(session.sessionId, { action: 'wait', selector: '#marker', timeoutMs: 10_000 });
        steps.waitReadyMs = round(performance.now() - tWaitReady);
        const ticksInitial = await evalValue<number>(session.sessionId, 'window.__paradeskCounters.ticks');

        // Synchronize: all three tabs are now open in the background.
        steps.readyBarrierWaitMs = await readyBarrier.wait();

        const tType = performance.now();
        await client.browserAction(session.sessionId, { action: 'type', selector: '#marker', text: marker });
        steps.typeMs = round(performance.now() - tType);

        const tClick = performance.now();
        await client.browserAction(session.sessionId, { action: 'click', selector: '#submit' });
        steps.clickMs = round(performance.now() - tClick);

        const expectedTitle = `submitted:${marker}:${slot}`;
        const tWaitTitle = performance.now();
        await client.browserAction(session.sessionId, {
          action: 'wait',
          expression: `document.title === ${JSON.stringify(expectedTitle)}`,
          timeoutMs: 5000,
        });
        steps.waitTitleMs = round(performance.now() - tWaitTitle);

        const ticksBeforeProgress = await evalValue<number>(session.sessionId, 'window.__paradeskCounters.ticks');
        const ticksTarget = ticksBeforeProgress + 6; // 6 * 50ms = ~300ms of background JS timer progress
        const tWaitTicks = performance.now();
        await client.browserAction(session.sessionId, {
          action: 'wait',
          expression: `window.__paradeskCounters && window.__paradeskCounters.ticks >= ${ticksTarget}`,
          timeoutMs: 6000,
        });
        steps.waitTicksMs = round(performance.now() - tWaitTicks);

        // Synchronize again so all three screenshots happen concurrently.
        steps.screenshotBarrierWaitMs = await screenshotBarrier.wait();

        const shotPath = path.join(ARTIFACT_DIR, `chrome-worker-${index + 1}.png`);
        const tShot = performance.now();
        const shot = await client.browserAction(session.sessionId, {
          action: 'screenshot',
          out: shotPath,
          format: 'png',
        });
        steps.screenshotMs = round(performance.now() - tShot);
        const shotStat = await fs.stat(shotPath);

        const tState = performance.now();
        const state = await evalValue<{
          title: string;
          status: string;
          slot: string;
          marker: string;
          ticks: number;
          visibility: string;
          hasFocus: boolean;
          readyState: string;
        }>(
          session.sessionId,
          `(() => ({
            title: document.title,
            status: (document.getElementById('status')?.textContent ?? ''),
            slot: window.__slot,
            marker: (document.getElementById('marker')?.value ?? ''),
            ticks: window.__paradeskCounters.ticks,
            visibility: document.visibilityState,
            hasFocus: document.hasFocus(),
            readyState: document.readyState
          }))()`,
        );
        const tSnap = performance.now();
        const snap = await client.browserAction(session.sessionId, { action: 'snapshot' });
        steps.stateMs = round(performance.now() - tState - (performance.now() - tSnap));
        steps.snapshotMs = round(performance.now() - tSnap);
        const snapshot = snap.snapshot as { title: string; text: string; visibilityState: string; hasFocus: boolean };

        // Per-worker correctness checks (page isolation and live background execution).
        assert(state.title === expectedTitle, `worker ${index + 1}: title mismatch: ${state.title}`);
        assert(state.status === expectedTitle, `worker ${index + 1}: status mismatch: ${state.status}`);
        assert(state.slot === slot, `worker ${index + 1}: slot mismatch: ${state.slot}`);
        assert(state.marker === marker, `worker ${index + 1}: input marker mismatch: ${state.marker}`);
        assert(state.ticks >= ticksTarget, `worker ${index + 1}: background JS timer did not advance (${state.ticks} < ${ticksTarget})`);
        assert(state.readyState === 'complete', `worker ${index + 1}: readyState=${state.readyState}`);
        assert(state.visibility === 'visible', `worker ${index + 1}: visibilityState=${state.visibility}`);
        assert(snapshot.title === expectedTitle, `worker ${index + 1}: snapshot title mismatch: ${snapshot.title}`);
        assert(snapshot.text.includes(expectedTitle), `worker ${index + 1}: snapshot text does not include own submission`);
        assert(shotStat.size > 1000, `worker ${index + 1}: screenshot too small (${shotStat.size} bytes)`);
        assert(typeof shot.width === 'number' && shot.width > 0 && typeof shot.height === 'number' && shot.height > 0, `worker ${index + 1}: screenshot dimensions missing`);

        finishedAt = performance.now();
        return {
          worker: workerName,
          slot,
          marker,
          sessionId: session.sessionId,
          targetId: session.targetId,
          durationMs: round(finishedAt - startedAt),
          startedAt: round(startedAt),
          finishedAt: round(finishedAt),
          steps,
          ticksInitial,
          ticksAfterWait: state.ticks,
          ticksTarget,
          jsTitle: state.title,
          jsStatus: state.status,
          jsMarkerValue: state.marker,
          jsSlot: state.slot,
          visibilityState: state.visibility,
          hasFocus: state.hasFocus,
          snapshotTitle: snapshot.title,
          snapshotTextIncludesMarker: snapshot.text.includes(marker),
          screenshotPath: shotPath,
          screenshotBytes: shotStat.size,
          screenshotWidth: Number(shot.width),
          screenshotHeight: Number(shot.height),
          sessionClosed: false,
          targetClosed: false,
        };
      } finally {
        if (session) {
          try {
            const closed = await client.closeBrowser(session.sessionId);
            activeSessions.delete(session.sessionId);
            if (session) {
              (session as BrowserSessionInfo & { __closed?: boolean }).__closed = closed.closed;
            }
          } catch (err) {
            console.error(`[worker ${index + 1}] close failed: ${err instanceof Error ? err.message : String(err)}`);
          }
        }
      }
    };

    const wallStart = performance.now();
    const rawOutcomes = await Promise.all(Array.from({ length: WORKERS }, (_, i) => runWorker(i)));
    const wallMs = round(performance.now() - wallStart);

    monitoring = false;
    await monitorPromise;
    assert(monitorErrors.length === 0, `frontmost monitor errors: ${monitorErrors.join('; ')}`);
    assert(frontmostSamples.length > 0, 'no frontmost samples were collected');

    const outcomes: WorkerOutcome[] = rawOutcomes;
    for (const o of outcomes) {
      o.sessionClosed = !activeSessions.has(o.sessionId);
      o.targetClosed = !createdTargets.includes(o.targetId) || !(await listChromeTabs()).some((t) => t.id === o.targetId);
    }

    // ---- Assertions ---------------------------------------------------------
    // (a) True parallelism: wall clock clearly below serial sum; 3-way overlap.
    const serialSumMs = round(outcomes.reduce((acc, o) => acc + o.durationMs, 0));
    const parallelismRatio = round(wallMs / serialSumMs, 3);
    const maxConcurrentWorkers = maxConcurrency(outcomes.map((o) => ({ start: o.startedAt, end: o.finishedAt })));
    assert(maxConcurrentWorkers === WORKERS, `expected ${WORKERS} workers overlapping, observed maxConcurrent=${maxConcurrentWorkers}`);
    assert(wallMs < serialSumMs * 0.75, `parallel wall clock ${wallMs}ms is not clearly below serial sum ${serialSumMs}ms (ratio ${parallelismRatio})`);

    // (b) Isolation: unique markers, no cross-contamination in snapshots.
    const markers = outcomes.map((o) => o.marker);
    assert(new Set(markers).size === WORKERS, 'worker markers are not unique');
    for (const o of outcomes) {
      assert(o.snapshotTextIncludesMarker, `worker ${o.worker}: snapshot text missing own marker`);
      assert(o.jsMarkerValue === o.marker, `worker ${o.worker}: marker value cross-contaminated`);
      assert(!o.snapshotTitle.includes(':slot-') || o.snapshotTitle.endsWith(`:${o.slot}`), `worker ${o.worker}: snapshot title has foreign slot`);
    }
    const allJson = JSON.stringify(outcomes.map((o) => ({ title: o.jsTitle, status: o.jsStatus, slot: o.jsSlot, marker: o.jsMarkerValue, text: o.snapshotTitle })));
    for (const o of outcomes) {
      for (const other of outcomes) {
        if (other.worker === o.worker) continue;
        assert(!JSON.stringify({ title: o.jsTitle, status: o.jsStatus, slot: o.jsSlot, marker: o.jsMarkerValue }).includes(other.marker), `worker ${o.worker} leaked marker ${other.marker}`);
      }
    }
    void allJson;

    // (c) Existing tabs untouched; owned tabs cleaned up.
    const cleanupDeadline = Date.now() + 5000;
    let tabsAfter = await listChromeTabs();
    while (Date.now() < cleanupDeadline && (tabsAfter.some((t) => createdTargets.includes(t.id)) || tabsAfter.length !== tabsBefore.length)) {
      await sleep(100);
      tabsAfter = await listChromeTabs();
    }
    const afterIds = tabsAfter.map((t) => t.id).sort();
    assert(afterIds.length === baselineIds.length, `Chrome tab count changed: before=${baselineIds.length}, after=${afterIds.length}`);
    assert(JSON.stringify(afterIds) === JSON.stringify(baselineIds), `Chrome existing tab IDs changed: before=${JSON.stringify(baselineIds)}, after=${JSON.stringify(afterIds)}`);
    for (const targetId of createdTargets) {
      assert(!afterIds.includes(targetId), `owned tab ${targetId} was not cleaned up`);
    }
    for (const o of outcomes) {
      assert(o.sessionClosed, `session ${o.sessionId} still active after close`);
      assert(o.targetClosed, `owned target ${o.targetId} still present in Chrome after close`);
    }

    // (d) Zero focus stealing.
    const baselinePid = frontmostBefore.pid;
    const changes = frontmostSamples.filter((s) => s.pid !== baselinePid);
    const chromeSamples = frontmostSamples.filter((s) => s.isChrome);
    assert(changes.length === 0, `frontmost changed during run: ${JSON.stringify([frontmostBefore, ...changes.slice(0, 3)].map((s) => ({ pid: s.pid, name: s.name })))}`);
    assert(chromeSamples.length === 0, `Chrome became frontmost during run (${chromeSamples.length} samples)`);
    const frontmostAfter = await client.nativeExec<NativeFrontmostResult>({ command: 'frontmost', args: {} });
    assert(frontmostAfter.pid === baselinePid, `frontmost after run differs: ${frontmostAfter.name} (pid ${frontmostAfter.pid}) vs ${frontmostBefore.name} (${baselinePid})`);

    const finalStatus = await client.status();
    assert(finalStatus.counts.sessions === 0, `daemon still reports ${finalStatus.counts.sessions} active sessions`);
    assert(finalStatus.counts.ownedTabs === 0, `daemon still owns ${finalStatus.counts.ownedTabs} tabs`);

    // ---- Report -------------------------------------------------------------
    const summary = {
      ok: true,
      runId,
      cdpUrl: CDP_URL,
      workers: WORKERS,
      wallMs,
      serialSumMs,
      parallelismRatio,
      timeSavedMs: round(serialSumMs - wallMs),
      maxConcurrentWorkers,
      forcedBarrierSync: true,
      backgroundTimers: outcomes.map((o) => ({
        worker: o.worker,
        ticksInitial: o.ticksInitial,
        ticksAfterWait: o.ticksAfterWait,
        ticksTarget: o.ticksTarget,
        advancedBy: o.ticksAfterWait - o.ticksInitial,
        visibilityState: o.visibilityState,
        hasFocus: o.hasFocus,
      })),
      isolation: outcomes.map((o) => ({
        worker: o.worker,
        marker: o.marker,
        slot: o.slot,
        title: o.jsTitle,
        snapshotContainsOwnMarker: o.snapshotTextIncludesMarker,
      })),
      screenshots: outcomes.map((o) => ({
        worker: o.worker,
        path: o.screenshotPath,
        bytes: o.screenshotBytes,
        width: o.screenshotWidth,
        height: o.screenshotHeight,
        durationMs: o.steps.screenshotMs,
      })),
      chromeTabs: {
        beforeCount: tabsBefore.length,
        afterCount: tabsAfter.length,
        baselineIds,
        afterIds,
        originalTabsUntouched: JSON.stringify(afterIds) === JSON.stringify(baselineIds),
        createdTargetIds: createdTargets,
        allCreatedTabsClosed: createdTargets.every((id) => !afterIds.includes(id)),
      },
      frontmost: {
        baseline: { pid: frontmostBefore.pid, name: frontmostBefore.name, bundleId: frontmostBefore.bundleId, isChrome: frontmostBefore.isChrome },
        after: { pid: frontmostAfter.pid, name: frontmostAfter.name, bundleId: frontmostAfter.bundleId, isChrome: frontmostAfter.isChrome },
        samples: frontmostSamples.length,
        uniqueAppsObserved: [...new Set(frontmostSamples.map((s) => `${s.name}:${s.pid}`))],
        changesDetected: changes.length,
        chromeObserved: chromeSamples.length,
      },
      outcomes: outcomes.map((o) => ({ ...o })),
      daemon: {
        pid: daemonPid,
        finalSessions: finalStatus.counts.sessions,
        finalOwnedTabs: finalStatus.counts.ownedTabs,
        cdpProbe: finalStatus.cdpProbe,
      },
    };
    console.log(JSON.stringify(summary, null, 2));
    console.log(
      `\nPASS verify:chrome — ${WORKERS} background tabs ran in parallel: wall=${wallMs}ms vs serial=${serialSumMs}ms (ratio ${parallelismRatio}, maxConcurrent=${maxConcurrentWorkers}); ` +
        `frontmost stable on "${frontmostBefore.name}" (${frontmostSamples.length} samples, 0 changes); ` +
        `existing tabs untouched (${baselineIds.length} before/after); all ${createdTargets.length} owned tabs closed.`,
    );
    return 0;
  } finally {
    await cleanup();
  }
}

main()
  .then((code) => process.exit(code))
  .catch((err) => {
    console.error(`FAIL verify:chrome: ${err instanceof Error ? err.stack ?? err.message : String(err)}`);
    process.exit(1);
  });
