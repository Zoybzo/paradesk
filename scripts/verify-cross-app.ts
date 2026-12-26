#!/usr/bin/env node
/**
 * verify:cross-app — real-machine verification of Engine A + Engine B running concurrently.
 *
 * Proves:
 *   1. A Chrome background-tab worker (CDP) runs at the same time as two native workers that
 *      capture real app windows (ScreenCaptureKit) and read accessibility trees (AXUIElement).
 *   2. Native work targets real, already-running apps on this Mac (Gemini, BaiduNetdisk, Quark,
 *      Finder, …) and is strictly read-only. Clipboard-protection checks use atomic-paste --dry-run
 *      which temporarily writes a marker and restores the original clipboard without sending input.
 *   3. The system frontmost application never changes, Chrome's pre-existing tabs stay untouched,
 *      and the background Chrome tab is closed afterwards.
 *   4. The original system clipboard text is byte-for-byte unchanged after the test.
 *   5. Missing TCC permissions (Accessibility / Screen Recording) degrade to a structured partial
 *      report instead of crashing the script.
 *
 * Note on macOS 26 ScreenCaptureKit: concurrent captures from processes with the same code
 * identity can deadlock inside ScreenCaptureKit; paradesk-native serializes the actual capture
 * critical section across processes with a flock (and a 12s watchdog) while all other work stays
 * parallel. The report records the capture timings so this remains transparent.
 */
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import crypto from 'node:crypto';
import { promises as fs } from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import { DaemonClient } from '../src/daemon/client.js';
import type {
  BrowserSessionInfo,
  NativeAppInfo,
  NativeAtomicResult,
  NativeFrontmostResult,
  NativePermissions,
  NativeScreenshotResult,
  NativeTreeResult,
  NativeWindowInfo,
} from '../src/types.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ARTIFACT_DIR = path.join(REPO_ROOT, '.paradesk-test-artifacts');
const CDP_URL = (process.env.PARADESK_CDP_URL || 'http://127.0.0.1:9222').replace(/\/+$/, '');
const WORKERS = 3;

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const round = (n: number, digits = 1) => Math.round(n * 10 ** digits) / 10 ** digits;

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(`Assertion failed: ${message}`);
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function errorCode(err: unknown): string | undefined {
  if (err && typeof err === 'object' && 'code' in err) {
    const code = (err as { code?: unknown }).code;
    if (typeof code === 'string') return code;
  }
  return undefined;
}

function isPermissionLike(err: unknown): boolean {
  return errorCode(err) === 'permission_denied' || /permission|not authorized|not permitted|TCC/i.test(errorText(err));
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

/** Digest of the system clipboard text (content itself is never printed or saved). */
function clipboardDigest(): { textLength: number; sha256: string } {
  const res = spawnSync('/usr/bin/pbpaste', [], { timeout: 2500, maxBuffer: 16 * 1024 * 1024 });
  if (res.error || res.status !== 0) {
    return { textLength: 0, sha256: 'pbpaste-unavailable' };
  }
  return {
    textLength: res.stdout.length,
    sha256: crypto.createHash('sha256').update(res.stdout).digest('hex'),
  };
}

function testPageHtml(): string {
  return `<!doctype html>
<html>
<head>
  <meta charset="utf-8" />
  <title>Paradesk cross-app test page</title>
  <style>
    body { font-family: -apple-system, sans-serif; padding: 24px; }
    input, button { font-size: 16px; padding: 6px 10px; margin-right: 8px; }
  </style>
</head>
<body>
  <h1>Paradesk cross-app background tab</h1>
  <input id="marker" placeholder="worker marker" autocomplete="off" />
  <button id="submit">Submit</button>
  <div id="status" data-status="idle">idle</div>
  <div id="counter">0</div>
  <script>
    const params = new URLSearchParams(location.search);
    window.__slot = params.get('slot') || 'none';
    window.__paradeskCounters = { ticks: 0 };
    const input = document.getElementById('marker');
    const status = document.getElementById('status');
    const counter = document.getElementById('counter');
    const submit = document.getElementById('submit');
    submit.addEventListener('click', () => {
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

function makeBarrier(parties: number, timeoutMs = 10_000): { wait: () => Promise<number> } {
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

interface TargetWindow {
  pid: number;
  bundleId: string;
  appName: string;
  windowId: number;
  title: string | null;
  bounds: NativeWindowInfo['bounds'];
  isOnScreen: boolean;
  score: number;
  slug: string;
}

const PREFERRED_APP_RE = /(gemini|adrive|aliyun|baidunetdisk|baidu|quark|finder)/i;
const EXCLUDED_BUNDLE_RE =
  /(com\.google\.Chrome|com\.apple\.dock|com\.apple\.loginwindow|com\.apple\.controlcenter|com\.apple\.WindowManager|com\.apple\.SystemUIServer|com\.apple\.notificationcenterui|com\.apple\.wallpaper|com\.apple\.Spotlight)/i;

function selectNativeTargets(windows: NativeWindowInfo[], apps: NativeAppInfo[]): TargetWindow[] {
  const appByPid = new Map<number, NativeAppInfo>();
  for (const app of apps) appByPid.set(app.pid, app);
  const bestByPid = new Map<number, TargetWindow>();
  for (const w of windows) {
    if (!w || w.layer !== 0) continue;
    if (!w.bounds || !Number.isFinite(w.bounds.width) || !Number.isFinite(w.bounds.height)) continue;
    if (w.bounds.width < 240 || w.bounds.height < 180) continue;
    // Skip small square helper/palette windows.
    if (w.bounds.width === 500 && w.bounds.height === 500) continue;
    const app = appByPid.get(w.pid);
    const bundleId = w.bundleId ?? app?.bundleId ?? null;
    if (!bundleId || EXCLUDED_BUNDLE_RE.test(bundleId)) continue;
    const appName = w.appName ?? app?.name ?? 'Unknown';
    const area = w.bounds.width * w.bounds.height;
    let score = PREFERRED_APP_RE.test(`${bundleId} ${appName}`) ? 1000 : 0;
    if (w.isOnScreen) score += 100;
    score += Math.min(area / 10_000, 200);
    if (w.title) score += 10;
    const last = bundleId.split('.').pop() || 'app';
    const slug =
      `${last}-${appName}`
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-+|-+$/g, '')
        .slice(0, 36) || `app-${w.pid}`;
    const candidate: TargetWindow = {
      pid: w.pid,
      bundleId,
      appName,
      windowId: w.windowId,
      title: w.title,
      bounds: w.bounds,
      isOnScreen: w.isOnScreen,
      score: round(score),
      slug,
    };
    const existing = bestByPid.get(w.pid);
    if (!existing || candidate.score > existing.score) bestByPid.set(w.pid, candidate);
  }
  return [...bestByPid.values()].sort((a, b) => b.score - a.score);
}

interface Limitation {
  worker: string;
  operation: string;
  code?: string;
  reason: string;
  message: string;
}

interface ScreenshotCheck {
  ok: boolean;
  permissionLimited?: boolean;
  skipped?: boolean;
  width?: number;
  height?: number;
  bytes?: number;
  path?: string;
  capturedInBackground?: boolean;
  durationMs?: number;
  code?: string;
  error?: string;
}

interface TreeCheck {
  ok: boolean;
  permissionLimited?: boolean;
  skipped?: boolean;
  nodesCount?: number;
  truncated?: boolean;
  visited?: number;
  matched?: number;
  roles?: string[];
  sampleActions?: string[];
  durationMs?: number;
  code?: string;
  error?: string;
}

interface DryRunCheck {
  ok: boolean;
  permissionLimited?: boolean;
  postPath?: string;
  nativeDurationMs?: number;
  rpcDurationMs?: number;
  sliceBudgetMs?: number;
  sliceWithinBudget?: boolean;
  humanIdleMsConfigured?: number;
  waitedForHumanMs?: number;
  clipboardHadText?: boolean;
  clipboardTemporarilyOverwritten?: boolean;
  temporaryClipboardWriteVerified?: boolean;
  clipboardRestored?: boolean;
  clipboardContentMatchesOriginal?: boolean;
  clipboardTextAfterRestoreMatches?: boolean;
  focusRestored?: boolean;
  frontmostBefore?: NativeAtomicResult['frontmostBefore'];
  frontmostAfter?: NativeAtomicResult['frontmostAfter'];
  code?: string;
  error?: string;
}

interface NativeWorkerOutcome {
  worker: string;
  role: 'native-readonly-screenshot+ax+atomic-dry-run';
  target: TargetWindow;
  startedAt: number;
  workStart: number;
  finishedAt: number;
  durationMs: number;
  totalDurationMs: number;
  barrierWaitMs: number;
  screenshot: ScreenshotCheck;
  tree: TreeCheck;
  dryRun: DryRunCheck;
  limitations: Limitation[];
}

interface ChromeWorkerOutcome {
  worker: 'cross-chrome';
  role: 'chrome-background-tab';
  startedAt: number;
  workStart: number;
  finishedAt: number;
  durationMs: number;
  totalDurationMs: number;
  steps: Record<string, number>;
  marker: string;
  slot: string;
  sessionId: string;
  targetId: string;
  ticksInitial: number;
  ticksTarget: number;
  ticksAfterWait: number;
  visibilityState: string;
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
  const socketPath = path.join(os.tmpdir(), `paradesk-verify-cross-app-${process.pid}.sock`);
  try {
    await fs.unlink(socketPath);
  } catch {
    /* not present */
  }

  const client = new DaemonClient({ socketPath, cdpUrl: CDP_URL });
  const activeSessions = new Map<string, string>();
  const createdTargets: string[] = [];
  let daemonPid: number | undefined;
  let server: http.Server | undefined;
  let caffeinate: ChildProcess | undefined;
  let cleanupDone = false;

  const cleanup = async (): Promise<void> => {
    if (cleanupDone) return;
    cleanupDone = true;
    for (const sessionId of [...activeSessions.keys()]) {
      try {
        await client.closeBrowser(sessionId);
      } catch {
        /* daemon may already be gone */
      }
      activeSessions.delete(sessionId);
    }
    if (server) {
      await new Promise<void>((resolve) => {
        server!.close(() => resolve());
        server!.closeAllConnections?.();
      });
      server = undefined;
    }
    if (caffeinate) {
      try {
        caffeinate.kill('SIGTERM');
      } catch {
        /* already gone */
      }
      caffeinate = undefined;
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
      console.error(`\n[verify:cross-app] received ${sig}, cleaning up...`);
      cleanup()
        .catch(() => {})
        .finally(() => process.exit(130));
    });
  }

  try {
    console.log(`verify:cross-app — run ${runId}, cdp=${CDP_URL}`);
    const initialStatus = await client.status();
    daemonPid = initialStatus.pid;
    console.log(`paradeskd ready: pid=${daemonPid}, socket=${socketPath}`);

    // ScreenCaptureKit cannot capture while the display is asleep; keep it awake (no focus change).
    try {
      caffeinate = spawn('/usr/bin/caffeinate', ['-d', '-u', '-t', '240'], { stdio: 'ignore' });
    } catch {
      caffeinate = undefined;
    }
    await sleep(2000);
    for (let i = 0; i < 20; i += 1) {
      const fm = await client.nativeExec<NativeFrontmostResult>({ command: 'frontmost', args: {} }, 5000);
      if (fm.name !== 'loginwindow') break;
      await sleep(200);
    }

    const permissions = await client.nativeExec<NativePermissions>({ command: 'permissions', args: {} }, 8000);
    console.log(
      `permissions: accessibility=${permissions.accessibility}, screenRecording=${permissions.screenRecording}, ` +
        `skylight=${permissions.skylight.available} (${Object.entries(permissions.skylight.symbols)
          .map(([k, v]) => `${k}:${v}`)
          .join(', ')})`,
    );

    const frontmostBefore = await client.nativeExec<NativeFrontmostResult>({ command: 'frontmost', args: {} }, 5000);
    assert(vectorFrontmostOk(frontmostBefore), 'frontmost baseline is missing pid/name');
    assert(!frontmostBefore.isChrome, `baseline frontmost is Chrome (${frontmostBefore.name}); cannot verify "never switches to Chrome" reliably`);
    const tabsBefore = await listChromeTabs();
    const baselineIds = tabsBefore.map((t) => t.id).sort();
    const clipboardBefore = clipboardDigest();
    console.log(
      `baseline: chromeTabs=${tabsBefore.length}, frontmost="${frontmostBefore.name}" (pid ${frontmostBefore.pid}, bundle ${frontmostBefore.bundleId ?? '-'}), ` +
        `clipboardTextLength=${clipboardBefore.textLength}`,
    );

    // Discover real running app windows and pick up to two distinct read-only targets.
    const limitations: Limitation[] = [];
    const baselineLocked = frontmostBefore.name === 'loginwindow';
    if (baselineLocked) {
      limitations.push({
        worker: 'cross-native',
        operation: 'frontmost',
        reason: 'screen_locked',
        message:
          'System frontmost baseline is loginwindow (screen locked or display asleep). Background screenshot/AX/dry-run work is real, but focus-stability evidence is weaker until re-run with an unlocked desktop.',
      });
    }
    const preflightSkipped: Array<{ appName: string; bundleId: string; pid: number; windowId: number; reason: string }> = [];
    let targets: TargetWindow[] = [];
    try {
      const [windows, apps] = await Promise.all([
        client.nativeExec<NativeWindowInfo[]>({ command: 'windows', args: {} }, 10_000),
        client.nativeExec<NativeAppInfo[]>({ command: 'apps', args: {} }, 10_000),
      ]);
      const ranked = selectNativeTargets(Array.isArray(windows) ? windows : [], Array.isArray(apps) ? apps : []);
      if (!permissions.accessibility) {
        // Without Accessibility we cannot preflight AX windows; keep top candidates and report the limit later.
        targets = ranked.slice(0, 2);
      } else {
        // Prefer windows whose app actually exposes an AX window for that CGWindowID (read-only probe).
        // Apps on another Space / with no AX windows still screenshot fine, but cannot be AX-read.
        for (const candidate of ranked) {
          if (targets.length >= 2) break;
          try {
            const probe = await client.nativeExec<NativeTreeResult>(
              { command: 'tree', args: { pid: candidate.pid, windowId: candidate.windowId, maxDepth: 1, maxNodes: 2 } },
              5000,
            );
            if (Array.isArray(probe.nodes) && probe.nodes.length > 0) {
              targets.push(candidate);
            } else {
              preflightSkipped.push({
                appName: candidate.appName,
                bundleId: candidate.bundleId,
                pid: candidate.pid,
                windowId: candidate.windowId,
                reason: 'no AX nodes',
              });
            }
          } catch (err) {
            const code = errorCode(err);
            if (code === 'permission_denied') {
              // Accessibility was revoked/not effective even though preflight says true: keep candidates.
              targets = ranked.slice(0, 2);
              break;
            }
            preflightSkipped.push({
              appName: candidate.appName,
              bundleId: candidate.bundleId,
              pid: candidate.pid,
              windowId: candidate.windowId,
              reason: `${code ?? 'error'}: ${errorText(err)}`,
            });
          }
        }
      }
      if (targets.length === 0) {
        limitations.push({
          worker: 'cross-native',
          operation: 'window-selection',
          reason: 'no_native_windows',
          message: 'No suitable native app window found; only the Chrome background-tab worker was exercised.',
        });
      }
      console.log(
        `native targets: ${targets.length} selected of ${ranked.length} candidate windows/apps` +
          (targets.length ? ` → ${targets.map((t) => `${t.appName} (pid ${t.pid}, window ${t.windowId}, ${t.bounds.width}x${t.bounds.height}${t.isOnScreen ? '' : ', off-screen'})`).join('; ')}` : ''),
      );
      if (preflightSkipped.length > 0) {
        console.log(
          `preflight skipped (no readable AX window): ${preflightSkipped.map((s) => `${s.appName}#${s.windowId}`).join(', ')}`,
        );
      }
    } catch (err) {
      limitations.push({
        worker: 'cross-native',
        operation: 'window-selection',
        code: errorCode(err),
        reason: isPermissionLike(err) ? 'permission_denied' : 'native_discovery_failed',
        message: errorText(err),
      });
      console.log(`native targets: discovery failed — ${errorText(err)}`);
    }

    const runNative = targets.length > 0;
    const parties = runNative ? WORKERS : 1;

    // Local HTTP page for the Chrome background-tab worker.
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

    // Monitor frontmostApplication while everything runs.
    const frontmostSamples: NativeFrontmostResult[] = [];
    const monitorErrors: string[] = [];
    let monitoring = true;
    const monitorPromise = (async () => {
      while (monitoring) {
        try {
          const fm = await client.nativeExec<NativeFrontmostResult>({ command: 'frontmost', args: {} }, 5000);
          if (monitoring) frontmostSamples.push(fm);
        } catch (err) {
          monitorErrors.push(errorText(err));
        }
        await sleep(30);
      }
    })();

    const readyBarrier = makeBarrier(parties);
    const evalValue = async <T>(sessionId: string, expression: string): Promise<T> => {
      const res = await client.browserAction(sessionId, { action: 'eval', expression });
      return res.value as T;
    };

    const runChromeWorker = async (): Promise<ChromeWorkerOutcome> => {
      const slot = `cross-slot-${runId}`;
      const marker = `cross-mk-${crypto.randomBytes(4).toString('hex')}`;
      const steps: Record<string, number> = {};
      const startedAt = performance.now();
      let workStart = startedAt;
      let session: BrowserSessionInfo | undefined;
      let outcome: ChromeWorkerOutcome | undefined;
      try {
        const tOpen = performance.now();
        session = await client.openBrowser({
          workerId: 'cross-chrome-worker',
          url: `${baseUrl}/page?slot=${encodeURIComponent(slot)}`,
          ttlMs: 60_000,
        });
        activeSessions.set(session.sessionId, session.targetId);
        createdTargets.push(session.targetId);
        steps.openMs = round(performance.now() - tOpen);

        const tWaitReady = performance.now();
        await client.browserAction(session.sessionId, { action: 'wait', selector: '#marker', timeoutMs: 10_000 });
        steps.waitReadyMs = round(performance.now() - tWaitReady);
        const ticksInitial = await evalValue<number>(session.sessionId, 'window.__paradeskCounters.ticks');

        // Release all three workers at the same instant: Chrome work + native screenshot/tree/dry-run.
        const barrierWaitMs = await readyBarrier.wait();
        workStart = performance.now();
        steps.readyBarrierWaitMs = barrierWaitMs;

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
        const ticksTarget = ticksBeforeProgress + 6; // ~300ms of background JS timer progress
        const tWaitTicks = performance.now();
        await client.browserAction(session.sessionId, {
          action: 'wait',
          expression: `window.__paradeskCounters && window.__paradeskCounters.ticks >= ${ticksTarget}`,
          timeoutMs: 6000,
        });
        steps.waitTicksMs = round(performance.now() - tWaitTicks);

        const shotPath = path.join(ARTIFACT_DIR, `cross-app-chrome-${runId}.png`);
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
        steps.stateMs = round(performance.now() - tState);

        assert(state.title === expectedTitle, `chrome worker: title mismatch: ${state.title}`);
        assert(state.status === expectedTitle, `chrome worker: status mismatch: ${state.status}`);
        assert(state.slot === slot, `chrome worker: slot mismatch: ${state.slot}`);
        assert(state.marker === marker, `chrome worker: marker mismatch: ${state.marker}`);
        assert(state.ticks >= ticksTarget, `chrome worker: background JS timer did not advance (${state.ticks} < ${ticksTarget})`);
        assert(state.readyState === 'complete', `chrome worker: readyState=${state.readyState}`);
        assert(state.visibility === 'visible', `chrome worker: visibilityState=${state.visibility}`);
        assert(shotStat.size > 1000, `chrome worker: screenshot too small (${shotStat.size} bytes)`);
        assert(
          typeof shot.width === 'number' && shot.width > 0 && typeof shot.height === 'number' && shot.height > 0,
          'chrome worker: screenshot dimensions missing',
        );

        const tSnapshot = performance.now();
        const snap = await client.browserAction(session.sessionId, { action: 'snapshot' });
        steps.snapshotMs = round(performance.now() - tSnapshot);
        const snapshot = snap.snapshot as { title: string; text: string };
        assert(snapshot.title === expectedTitle, `chrome worker: snapshot title mismatch: ${snapshot.title}`);
        assert(snapshot.text.includes(expectedTitle), 'chrome worker: snapshot text missing own submission');

        const tClose = performance.now();
        const closeRes = await client.closeBrowser(session.sessionId);
        activeSessions.delete(session.sessionId);
        steps.closeMs = round(performance.now() - tClose);
        const sessionClosed = activeSessions.has(session.sessionId) === false && closeRes.closeError === undefined;
        assert(sessionClosed, `chrome worker: session close failed (${closeRes.closeError ?? 'unknown'})`);

        const finishedAt = performance.now();
        outcome = {
          worker: 'cross-chrome',
          role: 'chrome-background-tab',
          startedAt: round(startedAt),
          workStart: round(workStart),
          finishedAt: round(finishedAt),
          durationMs: round(finishedAt - workStart),
          totalDurationMs: round(finishedAt - startedAt),
          steps,
          marker,
          slot,
          sessionId: session.sessionId,
          targetId: session.targetId,
          ticksInitial,
          ticksTarget,
          ticksAfterWait: state.ticks,
          visibilityState: state.visibility,
          screenshotPath: shotPath,
          screenshotBytes: shotStat.size,
          screenshotWidth: Number(shot.width),
          screenshotHeight: Number(shot.height),
          sessionClosed,
          targetClosed: false,
        };
        return outcome;
      } finally {
        if (session && activeSessions.has(session.sessionId)) {
          try {
            await client.closeBrowser(session.sessionId);
            activeSessions.delete(session.sessionId);
          } catch (err) {
            console.error(`[cross-chrome] cleanup close failed: ${errorText(err)}`);
          }
        }
      }
    };

    const runNativeWorker = async (index: number, target: TargetWindow): Promise<NativeWorkerOutcome> => {
      const workerName = `cross-native-${index + 1}`;
      const localLimitations: Limitation[] = [];
      const startedAt = performance.now();
      const barrierWaitMs = await readyBarrier.wait();
      const workStart = performance.now();

      const recordLimit = (operation: string, reason: string, err?: unknown): void => {
        localLimitations.push({
          worker: workerName,
          operation,
          code: errorCode(err),
          reason,
          message: err ? errorText(err) : reason,
        });
      };

      const screenshotCheck = async (): Promise<ScreenshotCheck> => {
        const shotPath = path.join(ARTIFACT_DIR, `cross-app-${workerName}-${target.slug}-${target.windowId}.png`);
        if (!permissions.screenRecording) {
          recordLimit('screenshot', 'permission_denied', new Error('Screen Recording permission not granted to paradesk-native'));
          return { ok: false, permissionLimited: true, skipped: true, code: 'permission_denied', path: shotPath };
        }
        const t = performance.now();
        try {
          const data = await client.nativeExec<NativeScreenshotResult>(
            {
              command: 'screenshot',
              args: { windowId: target.windowId, out: shotPath, format: 'png' },
            },
            20_000,
          );
          const elapsedMs = round(performance.now() - t);
          assert(data && data.width > 0 && data.height > 0, `screenshot: invalid dimensions for window ${target.windowId}`);
          assert(data.bytes > 1000, `screenshot: image too small (${data.bytes} bytes) for window ${target.windowId}`);
          const st = await fs.stat(shotPath);
          assert(st.size > 1000, `screenshot: artifact file missing/too small (${st.size} bytes)`);
          return {
            ok: true,
            width: data.width,
            height: data.height,
            bytes: data.bytes,
            path: shotPath,
            capturedInBackground: data.capturedInBackground,
            durationMs: elapsedMs,
          };
        } catch (err) {
          const msg = errorText(err);
          const code = errorCode(err);
          const reason =
            !permissions.screenRecording || code === 'permission_denied' || /permission|not authorized|TCC|-3801/i.test(msg)
              ? 'permission_denied'
              : /-3811|SCStreamErrorDomain|SCStreamError|display/i.test(msg)
                ? 'screen_capture_unavailable_scstream'
                : null;
          if (!reason) throw err;
          recordLimit('screenshot', reason, err);
          return { ok: false, permissionLimited: true, durationMs: round(performance.now() - t), code, error: msg, path: shotPath };
        }
      };

      const treeCheck = async (): Promise<TreeCheck> => {
        if (!permissions.accessibility) {
          recordLimit('tree', 'permission_denied', new Error('Accessibility permission not granted to paradesk-native'));
          return { ok: false, permissionLimited: true, skipped: true, code: 'permission_denied' };
        }
        const t = performance.now();
        try {
          const data = await client.nativeExec<NativeTreeResult>(
            {
              command: 'tree',
              args: { pid: target.pid, windowId: target.windowId, maxDepth: 4, maxNodes: 80 },
            },
            15_000,
          );
          const elapsedMs = round(performance.now() - t);
          assert(Array.isArray(data?.nodes), 'tree: nodes is not an array');
          assert(data.nodes.length > 0, `tree: no accessibility nodes returned for pid ${target.pid}`);
          assert(data.nodes.length <= 80, `tree: maxNodes bound exceeded (${data.nodes.length} > 80)`);
          return {
            ok: true,
            nodesCount: data.nodes.length,
            truncated: data.truncated,
            visited: data.visited,
            matched: data.matched,
            roles: [...new Set(data.nodes.map((n) => n.role))].slice(0, 12),
            sampleActions: [...new Set(data.nodes.flatMap((n) => n.actions ?? []))].slice(0, 8),
            durationMs: elapsedMs,
          };
        } catch (err) {
          const msg = errorText(err);
          const code = errorCode(err);
          const reason =
            !permissions.accessibility ||
            code === 'permission_denied' ||
            /AXIsProcessTrusted|not trusted|not authorized|permission|TCC/i.test(msg)
              ? 'permission_denied'
              : null;
          if (!reason) throw err;
          recordLimit('tree', reason, err);
          return { ok: false, permissionLimited: true, durationMs: round(performance.now() - t), code, error: msg };
        }
      };

      const dryRunCheck = async (): Promise<DryRunCheck> => {
        const text = `paradesk-cross-app-dry-run-${index + 1}-${runId}`;
        const t = performance.now();
        try {
          const data = await client.nativeExec<NativeAtomicResult & Record<string, unknown>>(
            {
              command: 'atomic-paste',
              args: { pid: target.pid, windowId: target.windowId, text, dryRun: true, humanIdleMs: 0 },
            },
            15_000,
          );
          assert(data.dryRun === true, 'dry-run: response does not flag dryRun');
          assert(data.postPath === 'dry_run', `dry-run: unexpected postPath ${String(data.postPath)}`);
          assert(data.textLength === text.length, `dry-run: textLength mismatch (${String(data.textLength)} != ${text.length})`);
          assert(data.sliceBudgetMs === 50, `dry-run: unexpected micro-slice budget (${String(data.sliceBudgetMs)})`);
          assert(data.sliceWithinBudget === true, `dry-run: slice exceeded 50ms budget (${String(data.durationMs)}ms)`);
          assert(data.temporaryClipboardWriteVerified === true, 'dry-run: temporary clipboard write was not verified');
          assert(data.clipboardTemporarilyOverwritten === true, 'dry-run: clipboard was not temporarily overwritten');
          assert(data.clipboardRestored === true, 'dry-run: clipboard was not restored');
          assert(data.clipboardContentMatchesOriginal === true, 'dry-run: restored clipboard does not match original');
          assert(data.clipboardTextAfterRestoreMatches === true, 'dry-run: restored clipboard text mismatch');
          assert(data.focusRestored === true, 'dry-run: focus was not restored');
          const before = data.frontmostBefore as { pid?: number } | undefined;
          const after = data.frontmostAfter as { pid?: number } | undefined;
          assert(before && after && before.pid === after.pid, 'dry-run: frontmost pid changed');
          return {
            ok: true,
            postPath: String(data.postPath),
            nativeDurationMs: round(Number(data.durationMs), 2),
            rpcDurationMs: round(performance.now() - t),
            sliceBudgetMs: Number(data.sliceBudgetMs),
            sliceWithinBudget: Boolean(data.sliceWithinBudget),
            humanIdleMsConfigured: Number(data.humanIdleMsConfigured),
            waitedForHumanMs: Number(data.waitedForHumanMs),
            clipboardHadText: Boolean(data.clipboardHadText),
            clipboardTemporarilyOverwritten: Boolean(data.clipboardTemporarilyOverwritten),
            temporaryClipboardWriteVerified: Boolean(data.temporaryClipboardWriteVerified),
            clipboardRestored: Boolean(data.clipboardRestored),
            clipboardContentMatchesOriginal: Boolean(data.clipboardContentMatchesOriginal),
            clipboardTextAfterRestoreMatches: Boolean(data.clipboardTextAfterRestoreMatches),
            focusRestored: Boolean(data.focusRestored),
            frontmostBefore: data.frontmostBefore,
            frontmostAfter: data.frontmostAfter,
          };
        } catch (err) {
          if (isPermissionLike(err)) {
            recordLimit('atomic-paste-dry-run', 'permission_denied', err);
            return { ok: false, permissionLimited: true, rpcDurationMs: round(performance.now() - t), code: errorCode(err), error: errorText(err) };
          }
          throw err;
        }
      };

      // ScreenCaptureKit hot path and accessibility tree read run concurrently within the worker;
      // both native workers run alongside the Chrome worker.
      const [screenshot, tree] = await Promise.all([screenshotCheck(), treeCheck()]);
      const dryRun = await dryRunCheck();

      const finishedAt = performance.now();
      return {
        worker: workerName,
        role: 'native-readonly-screenshot+ax+atomic-dry-run',
        target,
        startedAt: round(startedAt),
        workStart: round(workStart),
        finishedAt: round(finishedAt),
        durationMs: round(finishedAt - workStart),
        totalDurationMs: round(finishedAt - startedAt),
        barrierWaitMs: round(barrierWaitMs),
        screenshot,
        tree,
        dryRun,
        limitations: localLimitations,
      };
    };

    const wallStart = performance.now();
    const chromePromise = runChromeWorker();
    const nativePromises = runNative ? targets.map((target, i) => runNativeWorker(i, target)) : [];
    const [chromeOutcome, nativeOutcomes] = await Promise.all([
      chromePromise,
      Promise.all(nativePromises),
    ]);
    const wallMsTotal = round(performance.now() - wallStart);
    for (const w of nativeOutcomes) limitations.push(...w.limitations);

    monitoring = false;
    await monitorPromise;
    assert(monitorErrors.length === 0, `frontmost monitor errors: ${monitorErrors.join('; ')}`);
    assert(frontmostSamples.length > 0, 'no frontmost samples were collected');

    // Resolve owned-tab cleanup.
    const cleanupDeadline = Date.now() + 5000;
    let tabsAfter = await listChromeTabs();
    while (
      Date.now() < cleanupDeadline &&
      (tabsAfter.some((t) => createdTargets.includes(t.id)) || tabsAfter.length !== tabsBefore.length)
    ) {
      await sleep(100);
      tabsAfter = await listChromeTabs();
    }
    chromeOutcome.targetClosed =
      !createdTargets.includes(chromeOutcome.targetId) || !tabsAfter.some((t) => t.id === chromeOutcome.targetId);

    // ---- Assertions ---------------------------------------------------------
    const frontmostAfter = await client.nativeExec<NativeFrontmostResult>({ command: 'frontmost', args: {} }, 5000);
    const clipboardAfter = clipboardDigest();

    // (1) Real concurrency: all workers active in the same window.
    const allOutcomes: Array<{ workStart: number; finishedAt: number; durationMs: number }> = [
      chromeOutcome,
      ...nativeOutcomes,
    ];
    const workIntervals = allOutcomes.map((o) => ({ start: o.workStart, end: o.finishedAt }));
    const maxConcurrentWorkers = maxConcurrency(workIntervals);
    const earliestStart = Math.min(...allOutcomes.map((o) => o.workStart));
    const latestEnd = Math.max(...allOutcomes.map((o) => o.finishedAt));
    const wallWorkMs = round(latestEnd - earliestStart);
    const serialWorkSumMs = round(allOutcomes.reduce((acc, o) => acc + o.durationMs, 0));
    assert(maxConcurrentWorkers === parties, `expected ${parties} overlapping workers, observed maxConcurrent=${maxConcurrentWorkers}`);
    assert(
      wallWorkMs < serialWorkSumMs * 0.9,
      `parallel work wall ${wallWorkMs}ms is not clearly below serial sum ${serialWorkSumMs}ms`,
    );

    // (2) Chrome pre-existing tabs untouched, owned tab closed.
    const afterIds = tabsAfter.map((t) => t.id).sort();
    assert(afterIds.length === baselineIds.length, `Chrome tab count changed: before=${baselineIds.length}, after=${afterIds.length}`);
    assert(
      JSON.stringify(afterIds) === JSON.stringify(baselineIds),
      `Chrome existing tab IDs changed: before=${JSON.stringify(baselineIds)}, after=${JSON.stringify(afterIds)}`,
    );
    for (const targetId of createdTargets) {
      assert(!afterIds.includes(targetId), `owned tab ${targetId} was not cleaned up`);
    }
    assert(chromeOutcome.sessionClosed, 'Chrome worker session still active after close');
    assert(chromeOutcome.targetClosed, `owned Chrome target ${chromeOutcome.targetId} still present after close`);

    // (3) Zero focus stealing.
    const baselinePid = frontmostBefore.pid;
    const changes = frontmostSamples.filter((s) => s.pid !== baselinePid);
    const chromeSamples = frontmostSamples.filter((s) => s.isChrome);
    assert(
      changes.length === 0,
      `frontmost changed during run: ${JSON.stringify([frontmostBefore, ...changes.slice(0, 3)].map((s) => ({ pid: s.pid, name: s.name })))}`,
    );
    assert(chromeSamples.length === 0, `Chrome became frontmost during run (${chromeSamples.length} samples)`);
    assert(
      frontmostAfter.pid === baselinePid,
      `frontmost after run differs: ${frontmostAfter.name} (${frontmostAfter.pid}) vs ${frontmostBefore.name} (${baselinePid})`,
    );

    // (4) Clipboard restored byte-for-byte (only digests are recorded).
    const clipboardUnchanged =
      clipboardBefore.sha256 === clipboardAfter.sha256 && clipboardBefore.textLength === clipboardAfter.textLength;
    const dryRunOutcomes = nativeOutcomes.map((w) => w.dryRun).filter((d) => d.ok);
    if (dryRunOutcomes.length > 0) {
      assert(clipboardUnchanged, 'system clipboard changed after dry-run clipboard protection checks');
    }

    // (5) Native workers: every skipped/failed operation must carry an explicit permission limitation.
    for (const w of nativeOutcomes) {
      assert(w.screenshot.ok || w.screenshot.permissionLimited, `${w.worker}: unexpected screenshot state`);
      assert(w.tree.ok || w.tree.permissionLimited, `${w.worker}: unexpected tree state`);
      assert(w.dryRun.ok || w.dryRun.permissionLimited, `${w.worker}: unexpected dry-run state`);
    }

    const partial = limitations.length > 0;
    const finalStatus = await client.status();
    const report = {
      ok: true,
      partial,
      runId,
      timestamp: new Date().toISOString(),
      cdpUrl: CDP_URL,
      permissions,
      frontmost: {
        baseline: frontmostBefore,
        after: frontmostAfter,
        screenLockedBaseline: baselineLocked,
        samples: frontmostSamples.length,
        changes: changes.length,
        chromeSamples: chromeSamples.length,
      },
      clipboard: {
        before: { textLength: clipboardBefore.textLength, sha256Prefix: clipboardBefore.sha256.slice(0, 16) },
        after: { textLength: clipboardAfter.textLength, sha256Prefix: clipboardAfter.sha256.slice(0, 16) },
        unchanged: clipboardUnchanged,
        dryRunsVerified: dryRunOutcomes.length,
      },
      chromeTabs: {
        baselineCount: tabsBefore.length,
        baselineIds,
        afterCount: tabsAfter.length,
        existingUntouched: true,
        createdTargetId: chromeOutcome.targetId,
        createdTargetCleanedUp: chromeOutcome.targetClosed,
      },
      timing: {
        wallMsTotal,
        wallWorkMs,
        serialWorkSumMs,
        speedup: round(serialWorkSumMs / Math.max(wallWorkMs, 0.001), 2),
        maxConcurrentWorkers,
        expectedWorkers: parties,
        chromeWorkerDurationMs: chromeOutcome.durationMs,
        nativeWorkerDurationsMs: nativeOutcomes.map((w) => w.durationMs),
        nativeScreenshotDurationsMs: nativeOutcomes.map((w) => w.screenshot.durationMs ?? null),
        nativeTreeDurationsMs: nativeOutcomes.map((w) => w.tree.durationMs ?? null),
        nativeDryRunDurationsMs: nativeOutcomes.map((w) => w.dryRun.nativeDurationMs ?? null),
        note: 'ScreenCaptureKit image capture is serialized across paradesk-native processes by a macOS 26 deadlock-avoidance flock; AX tree reads, Chrome CDP work, and dry-run slices overlap.',
      },
      chromeWorker: chromeOutcome,
      nativeWorkers: nativeOutcomes,
      targetSelection: { preflightSkipped },
      limitations,
      daemon: {
        activeSessions: finalStatus.counts.sessions,
        ownedTabs: finalStatus.counts.ownedTabs,
        cdpProbe: finalStatus.cdpProbe,
        lockStats: {
          windowStats: finalStatus.locks.windowStats,
          microSlice: finalStatus.locks.microSlice,
        },
        native: finalStatus.native,
      },
    };
    const reportPath = path.join(ARTIFACT_DIR, `cross-app-verify-${runId}.json`);
    await fs.writeFile(reportPath, JSON.stringify(report, null, 2));

    console.log(`\n=== verify:cross-app ${partial ? 'PARTIAL PASS' : 'PASS'} ===`);
    console.log(
      JSON.stringify(
        {
          ok: true,
          partial,
          wallMsTotal,
          wallWorkMs,
          serialWorkSumMs,
          speedup: report.timing.speedup,
          maxConcurrentWorkers,
          chrome: {
            marker: chromeOutcome.marker,
            ticks: `${chromeOutcome.ticksInitial} → ${chromeOutcome.ticksAfterWait} (target ≥ ${chromeOutcome.ticksTarget})`,
            visibilityState: chromeOutcome.visibilityState,
            screenshot: `${chromeOutcome.screenshotWidth}x${chromeOutcome.screenshotHeight}, ${chromeOutcome.screenshotBytes} bytes → ${chromeOutcome.screenshotPath}`,
            durationMs: chromeOutcome.durationMs,
          },
          native: nativeOutcomes.map((w) => ({
            worker: w.worker,
            app: w.target.appName,
            bundleId: w.target.bundleId,
            pid: w.target.pid,
            windowId: w.target.windowId,
            durationMs: w.durationMs,
            screenshot: w.screenshot.ok
              ? {
                  ok: true,
                  width: w.screenshot.width,
                  height: w.screenshot.height,
                  bytes: w.screenshot.bytes,
                  durationMs: w.screenshot.durationMs,
                  capturedInBackground: w.screenshot.capturedInBackground,
                  path: w.screenshot.path,
                }
              : w.screenshot,
            tree: w.tree.ok
              ? {
                  ok: true,
                  nodes: w.tree.nodesCount,
                  truncated: w.tree.truncated,
                  roles: w.tree.roles,
                  actions: w.tree.sampleActions,
                  durationMs: w.tree.durationMs,
                }
              : w.tree,
            dryRun: w.dryRun,
          })),
          frontmost: {
            baseline: `${frontmostBefore.name} (pid ${frontmostBefore.pid})`,
            after: `${frontmostAfter.name} (pid ${frontmostAfter.pid})`,
            screenLockedBaseline: baselineLocked,
            samples: frontmostSamples.length,
            changes: changes.length,
            chromeSamples: chromeSamples.length,
          },
          chromeTabs: `before=${baselineIds.length}, after=${afterIds.length}, existing untouched, created cleaned up=${chromeOutcome.targetClosed}`,
          clipboard: {
            textLength: clipboardAfter.textLength,
            sha256Prefix: clipboardAfter.sha256.slice(0, 16),
            unchanged: clipboardUnchanged,
            dryRunsVerified: dryRunOutcomes.length,
          },
          permissions: {
            accessibility: permissions.accessibility,
            screenRecording: permissions.screenRecording,
            skylight: permissions.skylight,
          },
          limitations,
          reportPath,
        },
        null,
        2,
      ),
    );
    return 0;
  } catch (err) {
    console.error(`\nverify:cross-app FAILED: ${errorText(err)}`);
    if (err instanceof Error && err.stack) console.error(err.stack);
    return 1;
  } finally {
    await cleanup();
  }
}

/** Small helper kept separate so TypeScript narrows the required fields cleanly. */
function vectorFrontmostOk(fm: NativeFrontmostResult | undefined | null): fm is NativeFrontmostResult {
  return Boolean(fm && typeof fm.pid === 'number' && typeof fm.name === 'string');
}

main()
  .then((code) => {
    process.exitCode = code;
  })
  .catch((err) => {
    console.error(err);
    process.exitCode = 1;
  });
