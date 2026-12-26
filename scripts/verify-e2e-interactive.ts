#!/usr/bin/env tsx
/**
 * Paradesk v0.2 real interactive parallel E2E verification.
 *
 * 3 workers run truly concurrently against background targets only:
 *   - Worker Chrome: background tab -> type -> Enter (press-key) -> upload-file (no dialog) -> screenshot
 *   - Worker Native 1: background AppKit test window 1 -> tree -> set-value -> click x3 -> scroll -> press-key -> wait -> screenshot
 *   - Worker Native 2: background AppKit test window 2 -> tree -> set-value -> click x2 -> scroll -> screenshot -> atomic-paste --dry-run
 *
 * Everything is verified against external state files (test windows), DOM/JS state in the background tab,
 * frontmost application sampling (0 focus steal), clipboard SHA-256 (unchanged), and Chrome tab inventory
 * (zero drift for pre-existing tabs). Persistent vs oneshot native RPC latency is benchmarked, and read-only
 * probe-app is run against whatever local apps (Gemini / aDrive / BaiduNetdisk_mac / Quark) are currently running.
 */

import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import crypto from 'node:crypto';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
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
  NativeScreenshotResult,
  NativeTreeResult,
  NativeWindowInfo,
  ProbeAppResult,
  BrowserActionResult,
} from '../src/types.js';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(SCRIPT_DIR, '..');
const TEST_WINDOW_BIN = path.join(REPO_ROOT, 'dist/bin/paradesk-test-window');
const DAEMON_ENTRY = path.join(REPO_ROOT, 'dist/daemon/index.js');
const CDP_URL = (process.env.PARADESK_CDP_URL || 'http://127.0.0.1:9222').replace(/\/+$/, '');
const PROBE_TARGETS = ['Gemini', 'aDrive', 'BaiduNetdisk_mac', 'Quark'];

// ---------------------------------------------------------------------------
// Small utilities
// ---------------------------------------------------------------------------

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function round(value: number, digits = 2): number {
  const f = 10 ** digits;
  return Math.round(value * f) / f;
}

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(`ASSERTION FAILED: ${message}`);
}

function errorText(err: unknown): string {
  if (err instanceof Error) return err.message;
  return String(err);
}

function errorCode(err: unknown): string | undefined {
  const e = err as { code?: unknown; details?: { nativeCode?: unknown } } | null;
  if (e && typeof e.code === 'string') return e.code;
  if (e && e.details && typeof e.details.nativeCode === 'string') return e.details.nativeCode;
  return undefined;
}

function sha256Hex(data: string | Buffer): string {
  return crypto.createHash('sha256').update(data).digest('hex');
}

function clipboardDigest(): { available: boolean; length: number; sha256: string } {
  const res = spawnSync('/usr/bin/pbpaste', [], { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });
  if (res.error || res.status !== 0) {
    return { available: false, length: -1, sha256: 'pbpaste-unavailable' };
  }
  const text = String(res.stdout ?? '');
  return { available: true, length: text.length, sha256: sha256Hex(Buffer.from(text, 'utf8')) };
}

interface ChromeTabInfo {
  id: string;
  url: string;
  title?: string;
}

async function listChromeTabs(): Promise<ChromeTabInfo[]> {
  let res: Response;
  try {
    res = await fetch(`${CDP_URL}/json/list`);
  } catch (err) {
    throw new Error(`Chrome CDP endpoint ${CDP_URL} is not reachable: ${errorText(err)}`);
  }
  if (!res.ok) throw new Error(`Chrome CDP /json/list returned HTTP ${res.status}`);
  const raw = (await res.json()) as unknown;
  const list = Array.isArray(raw) ? raw : [];
  return list
    .map((t) => t as { id?: unknown; type?: unknown; url?: unknown; title?: unknown })
    .filter((t) => t.type === 'page' && typeof t.id === 'string')
    .map((t) => ({ id: String(t.id), url: String(t.url ?? ''), ...(typeof t.title === 'string' ? { title: t.title } : {}) }));
}

function makeBarrier(parties: number, timeoutMs = 15_000): { wait: () => Promise<number> } {
  let arrived = 0;
  let releasedAt: number | null = null;
  let resolveAll: (() => void) | null = null;
  const startedAt = performance.now();
  const allArrived = new Promise<void>((resolve) => {
    resolveAll = resolve;
  });
  return {
    wait(): Promise<number> {
      arrived += 1;
      if (arrived >= parties) {
        releasedAt = performance.now();
        resolveAll?.();
      }
      return new Promise<number>((resolve, reject) => {
        const timer = setTimeout(() => {
          reject(new Error(`barrier timeout: only ${arrived}/${parties} workers arrived after ${timeoutMs}ms`));
        }, timeoutMs);
        void allArrived.then(() => {
          clearTimeout(timer);
          resolve(releasedAt ?? performance.now());
        });
      });
    },
  };
}

function maxConcurrency(intervals: Array<{ start: number; end: number }>): number {
  const events: Array<{ t: number; delta: number }> = [];
  for (const iv of intervals) {
    events.push({ t: iv.start, delta: +1 });
    events.push({ t: iv.end, delta: -1 });
  }
  // Ends sort before starts at the exact same timestamp.
  events.sort((a, b) => (a.t === b.t ? a.delta - b.delta : a.t - b.t));
  let cur = 0;
  let peak = 0;
  for (const ev of events) {
    cur += ev.delta;
    if (cur > peak) peak = cur;
  }
  return peak;
}

async function waitFor<T>(
  fn: () => Promise<T | null | undefined | false> | T | null | undefined | false,
  description: string,
  timeoutMs = 5000,
  intervalMs = 40,
): Promise<T> {
  const start = performance.now();
  let lastError: string | undefined;
  while (performance.now() - start < timeoutMs) {
    try {
      const value = await fn();
      if (value) return value as T;
    } catch (err) {
      lastError = errorText(err);
    }
    await sleep(intervalMs);
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for ${description}${lastError ? ` (last error: ${lastError})` : ''}`);
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitPidGone(pid: number, timeoutMs = 3000): Promise<boolean> {
  const start = performance.now();
  while (performance.now() - start < timeoutMs) {
    if (!isPidAlive(pid)) return true;
    await sleep(40);
  }
  return !isPidAlive(pid);
}

async function terminateChild(child: ChildProcess | null | undefined, label: string, timeoutMs = 2500): Promise<void> {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  await new Promise<void>((resolve) => {
    let settled = false;
    const done = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      try {
        child.kill('SIGKILL');
      } catch {
        /* ignore */
      }
      setTimeout(done, 300);
    }, timeoutMs);
    child.once('exit', done);
    try {
      child.kill('SIGTERM');
    } catch {
      done();
    }
    // If it already exited right before we attached the listener.
    if (child.exitCode !== null || child.signalCode !== null) done();
    void label;
  });
}

async function killPidGracefully(pid: number, label: string, timeoutMs = 4000): Promise<void> {
  if (!isPidAlive(pid)) return;
  try {
    process.kill(pid, 'SIGTERM');
  } catch {
    /* already gone */
  }
  const gone = await waitPidGone(pid, timeoutMs);
  if (!gone) {
    try {
      process.kill(pid, 'SIGKILL');
    } catch {
      /* ignore */
    }
    const goneAfterKill = await waitPidGone(pid, 1500);
    if (!goneAfterKill) throw new Error(`failed to terminate ${label} pid ${pid}`);
  }
}

// ---------------------------------------------------------------------------
// HTTP test page
// ---------------------------------------------------------------------------

const E2E_PAGE_HTML = `<!doctype html>
<html>
<head>
<meta charset="utf-8">
<title>Paradesk E2E Background Page</title>
<style>
  body { font-family: -apple-system, sans-serif; margin: 24px; }
  input, #upload-result, #status, #ticks { font-family: ui-monospace, monospace; }
  #upload-result { padding: 8px; background: #f2f2f2; }
</style>
</head>
<body>
  <h1>Paradesk E2E interactive background tab</h1>
  <div>slot: <span id="slot"></span></div>
  <div>ticks: <span id="ticks">0</span></div>
  <div>
    <label for="marker">marker</label>
    <input id="marker" type="text" autocomplete="off" placeholder="type marker here">
  </div>
  <div>status: <span id="status">idle</span></div>
  <div>
    <label for="uploader">uploader</label>
    <input id="uploader" type="file">
  </div>
  <div id="upload-result">none</div>
  <script>
    (function () {
      var params = new URLSearchParams(window.location.search);
      document.getElementById('slot').textContent = params.get('slot') || '';
      var marker = document.getElementById('marker');
      var statusEl = document.getElementById('status');
      var uploader = document.getElementById('uploader');
      var uploadResult = document.getElementById('upload-result');
      var ticks = 0;
      window.__ticks = 0;
      window.__enterCount = 0;
      window.__uploadEvents = 0;
      setInterval(function () {
        ticks += 1;
        window.__ticks = ticks;
        document.getElementById('ticks').textContent = String(ticks);
      }, 20);
      marker.addEventListener('keydown', function (e) {
        if (e.key === 'Enter') {
          window.__enterCount += 1;
          var v = marker.value;
          statusEl.textContent = 'submitted:' + v;
          document.title = 'submitted:' + v;
        }
      });
      uploader.addEventListener('change', function () {
        window.__uploadEvents += 1;
        var files = uploader.files;
        if (!files || !files[0]) {
          uploadResult.textContent = 'none';
          return;
        }
        var f = files[0];
        window.__uploadMeta = { name: f.name, size: f.size, count: files.length };
        uploadResult.textContent = 'name=' + f.name + ';size=' + f.size + ';count=' + files.length;
        uploadResult.dataset.name = f.name;
        uploadResult.dataset.size = String(f.size);
        uploadResult.dataset.count = String(files.length);
        uploadResult.dataset.events = String(window.__uploadEvents);
        f.arrayBuffer().then(function (buf) {
          return crypto.subtle.digest('SHA-256', buf);
        }).then(function (hash) {
          var bytes = new Uint8Array(hash);
          var hex = '';
          for (var i = 0; i < bytes.length; i++) {
            hex += bytes[i].toString(16).padStart(2, '0');
          }
          window.__uploadSha = hex;
          uploadResult.dataset.sha256 = hex;
        }).catch(function (err) {
          uploadResult.dataset.error = String(err);
        });
        f.text().then(function (t) {
          window.__uploadTextLength = t.length;
        }).catch(function () {});
      });
    })();
  </script>
</body>
</html>`;

// ---------------------------------------------------------------------------
// Local types
// ---------------------------------------------------------------------------

interface TestWindowState {
  pid: number;
  windowId: number;
  title: string;
  text: string;
  clicks: number;
  scrollY: number;
  lastKey: string;
}

interface TestWindowHandle {
  label: string;
  title: string;
  child: ChildProcess;
  statePath: string;
  pid: number;
  windowId: number;
  stderr: string[];
}

interface NativeActionData {
  path?: string;
  postPath?: string;
  frontmostBefore?: { pid: number; name: string };
  frontmostAfter?: { pid: number; name: string };
  frontmostChanged?: boolean;
  durationMs?: number;
  readBackMatches?: boolean;
  [key: string]: unknown;
}

interface NativeWaitData {
  matched: boolean;
  elapsedMs: number;
  polls: number;
  match?: {
    kind?: string;
    index?: number;
    role?: string;
    title?: string;
    value?: string;
    windowId?: number;
    pid?: number;
  };
}

interface WorkerInterval {
  start: number;
  end: number;
}

interface WorkerResult {
  worker: string;
  durationMs: number;
  interval: WorkerInterval;
  details: Record<string, unknown>;
}

interface BenchStats {
  n: number;
  minMs: number;
  medianMs: number;
  meanMs: number;
  maxMs: number;
  samples: number[];
}

function benchStats(samples: number[]): BenchStats {
  const sorted = [...samples].sort((a, b) => a - b);
  const n = sorted.length;
  const median = n % 2 === 1 ? sorted[(n - 1) / 2] : (sorted[n / 2 - 1] + sorted[n / 2]) / 2;
  const mean = sorted.reduce((a, b) => a + b, 0) / n;
  return {
    n,
    minMs: round(sorted[0], 2),
    medianMs: round(median, 2),
    meanMs: round(mean, 2),
    maxMs: round(sorted[n - 1], 2),
    samples: samples.map((s) => round(s, 2)),
  };
}

function findControlIndex(tree: NativeTreeResult, kind: 'input' | 'increment' | 'clicks'): number {
  const nodes = Array.isArray(tree.nodes) ? tree.nodes : [];
  let node = undefined as (typeof nodes)[number] | undefined;
  if (kind === 'input') {
    node = nodes.find((n) => n.identifier === 'input-field') ?? nodes.find((n) => n.role === 'AXTextField');
  } else if (kind === 'increment') {
    node =
      nodes.find((n) => n.identifier === 'increment-button') ??
      nodes.find((n) => n.role === 'AXButton' && (n.title === 'Increment' || n.description === 'Increment'));
  } else {
    node =
      nodes.find((n) => n.identifier === 'clicks-label') ??
      nodes.find((n) => n.role === 'AXStaticText' && typeof n.value === 'string' && n.value.startsWith('Clicks:'));
  }
  assert(node, `could not find ${kind} control in AX tree (nodes=${nodes.length})`);
  return node.index;
}

async function readStateFile(file: string): Promise<TestWindowState | null> {
  try {
    const text = await fs.readFile(file, 'utf8');
    const parsed = JSON.parse(text) as TestWindowState;
    if (parsed && typeof parsed === 'object') return parsed;
    return null;
  } catch {
    return null;
  }
}

async function waitForState(
  statePath: string,
  predicate: (state: TestWindowState) => boolean,
  description: string,
  timeoutMs = 4000,
): Promise<TestWindowState> {
  const start = performance.now();
  let last: TestWindowState | null = null;
  while (performance.now() - start < timeoutMs) {
    last = await readStateFile(statePath);
    if (last && predicate(last)) return last;
    await sleep(40);
  }
  throw new Error(`Timed out waiting for ${description}; last state=${JSON.stringify(last)}`);
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

async function main(): Promise<void> {
  const runId = crypto.randomBytes(4).toString('hex');
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'paradesk-e2e-interactive-'));
  const artifactDir = path.join(REPO_ROOT, '.paradesk-test-artifacts', `e2e-interactive-${runId}`);
  await fs.mkdir(artifactDir, { recursive: true });

  for (const bin of [TEST_WINDOW_BIN, DAEMON_ENTRY]) {
    assert(fsSync.existsSync(bin), `missing required build artifact: ${bin} (run npm run build:all)`);
  }

  const originalNativeMode = process.env.PARADESK_NATIVE_MODE;
  // The main daemon must use persistent mode for the run; oneshot is benchmarked via a separate daemon.
  process.env.PARADESK_NATIVE_MODE = 'persistent';
  const socketPath = path.join(tmpDir, 'main.sock');
  const oneshotSocket = path.join(tmpDir, 'oneshot.sock');
  const client = new DaemonClient({ socketPath, cdpUrl: CDP_URL });

  // Resource registry for idempotent cleanup.
  const testWindows: TestWindowHandle[] = [];
  const activeSessions = new Set<string>();
  const createdTargetIds = new Set<string>();
  let caffeinate: ChildProcess | null = null;
  let httpServer: http.Server | null = null;
  let oneshotDaemon: ChildProcess | null = null;
  let oneshotPid: number | null = null;
  let mainDaemonPid: number | null = null;
  let monitorRunning = false;
  let monitorPromise: Promise<void> | null = null;
  let cleaned = false;
  let chromeCleanupDone = false;
  let tmpCleanupDone = false;
  let signalInstalled = false;

  const stopMonitor = async (): Promise<void> => {
    monitorRunning = false;
    if (monitorPromise) {
      try {
        await monitorPromise;
      } catch {
        /* ignore */
      }
    }
  };

  const cleanupBrowserSessions = async (): Promise<Array<{ sessionId: string; closed: boolean; error?: string }>> => {
    const out: Array<{ sessionId: string; closed: boolean; error?: string }> = [];
    const sessions = [...activeSessions];
    for (const sessionId of sessions) {
      try {
        const res = await client.closeBrowser(sessionId);
        out.push({ sessionId, closed: Boolean(res.closed), ...(res.closeError ? { error: res.closeError } : {}) });
        activeSessions.delete(sessionId);
      } catch (err) {
        out.push({ sessionId, closed: false, error: errorText(err) });
      }
    }
    chromeCleanupDone = activeSessions.size === 0;
    return out;
  };

  const stopHttpServer = async (): Promise<void> => {
    if (!httpServer) return;
    const server = httpServer;
    httpServer = null;
    await new Promise<void>((resolve) => {
      try {
        server.closeAllConnections?.();
      } catch {
        /* ignore */
      }
      server.close(() => resolve());
      setTimeout(resolve, 1000);
    });
  };

  const killTestWindows = async (): Promise<void> => {
    for (const win of testWindows) {
      await terminateChild(win.child, `test-window-${win.label}`);
    }
    // Wait for exit and ensure no PID remains.
    for (const win of testWindows) {
      const gone = await waitPidGone(win.pid, 3000);
      if (!gone) {
        try {
          process.kill(win.pid, 'SIGKILL');
        } catch {
          /* ignore */
        }
        await waitPidGone(win.pid, 1000);
      }
    }
  };

  const stopOneshotDaemon = async (): Promise<void> => {
    if (oneshotDaemon) {
      await terminateChild(oneshotDaemon, 'oneshot-daemon');
      oneshotDaemon = null;
    }
    if (oneshotPid !== null) {
      await waitPidGone(oneshotPid, 2500);
      if (isPidAlive(oneshotPid)) {
        try {
          process.kill(oneshotPid, 'SIGKILL');
        } catch {
          /* ignore */
        }
        await waitPidGone(oneshotPid, 1000);
      }
      oneshotPid = null;
    }
    try {
      await fs.unlink(oneshotSocket);
    } catch {
      /* ignore */
    }
  };

  const removeTmpDir = async (): Promise<void> => {
    if (tmpCleanupDone) return;
    tmpCleanupDone = true;
    try {
      await fs.rm(tmpDir, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  };

  const emergencyCleanup = async (): Promise<void> => {
    if (cleaned) return;
    cleaned = true;
    await stopMonitor();
    try {
      if (activeSessions.size > 0) await cleanupBrowserSessions();
    } catch {
      /* ignore */
    }
    try {
      await stopHttpServer();
    } catch {
      /* ignore */
    }
    try {
      await killTestWindows();
    } catch {
      /* ignore */
    }
    try {
      await stopOneshotDaemon();
    } catch {
      /* ignore */
    }
    try {
      await terminateChild(caffeinate, 'caffeinate');
    } catch {
      /* ignore */
    }
    try {
      await removeTmpDir();
    } catch {
      /* ignore */
    }
    try {
      await fs.unlink(socketPath);
    } catch {
      /* ignore */
    }
    try {
      await fs.unlink(oneshotSocket);
    } catch {
      /* ignore */
    }
    if (mainDaemonPid !== null) {
      try {
        await killPidGracefully(mainDaemonPid, 'main-daemon');
      } catch {
        /* ignore */
      }
    }
    if (originalNativeMode === undefined) delete process.env.PARADESK_NATIVE_MODE;
    else process.env.PARADESK_NATIVE_MODE = originalNativeMode;
  };

  const onSignal = (sig: NodeJS.Signals): void => {
    console.error(`\n[cleanup] received ${sig}; cleaning up test windows, tabs, daemons and temp files...`);
    void emergencyCleanup().finally(() => process.exit(130));
  };
  process.once('SIGINT', onSignal);
  process.once('SIGTERM', onSignal);
  signalInstalled = true;

  let failure: unknown = null;
  try {
    // -----------------------------------------------------------------------
    // 1. Baseline: daemon, permissions, tabs, clipboard, frontmost
    // -----------------------------------------------------------------------
    console.log(`[e2e-interactive] runId=${runId} tmpDir=${tmpDir}`);
    console.log(`[e2e-interactive] artifacts=${artifactDir}`);

    const status = await client.status();
    mainDaemonPid = status.pid;
    console.log(`[e2e-interactive] main daemon pid=${status.pid} version=${status.version} socket=${socketPath} nativeMode=persistent`);

    const tabsBefore = await listChromeTabs();
    const tabsBeforeIds = new Set(tabsBefore.map((t) => t.id));
    console.log(`[e2e-interactive] pre-existing Chrome tabs: ${tabsBefore.length}`);

    const clipboardBefore = clipboardDigest();
    assert(
      clipboardBefore.available,
      'pbpaste is unavailable; cannot verify clipboard SHA-256 preservation',
    );
    console.log(`[e2e-interactive] clipboard sha256 before: ${clipboardBefore.sha256} (len=${clipboardBefore.length})`);

    const lockProbe = spawnSync('/usr/sbin/ioreg', ['-n', 'Root', '-d1', '-a'], { encoding: 'utf8' });
    const screenLocked = /CGSSessionScreenIsLocked[\s\S]{0,40}<true\/>/.test(lockProbe.stdout ?? '');
    if (screenLocked) {
      console.log('[e2e-interactive] NOTE: macOS session is locked (loginwindow is frontmost). Test windows will use the sandbox-only --elevate-when-locked fallback so AX stays readable; they still never activate and frontmost stays unchanged. Production Paradesk behavior is unaffected.');
    } else {
      console.log('[e2e-interactive] macOS session is unlocked; test windows stay ordered behind the frontmost app.');
    }

    const baselineFrontmost = await client.nativeExec<NativeFrontmostResult>({ command: 'frontmost', args: {} }, 5000);
    assert(baselineFrontmost && typeof baselineFrontmost.pid === 'number' && baselineFrontmost.name, 'baseline frontmost is invalid');
    console.log(`[e2e-interactive] baseline frontmost: ${baselineFrontmost.name} pid=${baselineFrontmost.pid} bundle=${baselineFrontmost.bundleId ?? '-'}`);

    const permissionProbe = await client.nativeExec<{ accessibility?: boolean; screenRecording?: boolean }>(
      { command: 'permissions', args: {} },
      8000,
    );
    console.log(`[e2e-interactive] permissions: accessibility=${permissionProbe.accessibility} screenRecording=${permissionProbe.screenRecording}`);
    assert(permissionProbe.accessibility === true, 'Accessibility permission is required for native AX interactions');
    assert(permissionProbe.screenRecording === true, 'Screen Recording permission is required for background screenshots');

    // Keep display awake during the run.
    try {
      caffeinate = spawn('/usr/bin/caffeinate', ['-d', '-u', '-t', '300'], { stdio: 'ignore' });
      caffeinate.on('error', () => {
        caffeinate = null;
      });
    } catch {
      caffeinate = null;
    }

    // Frontmost monitor sampling every 30ms for the entire run.
    const frontmostSamples: Array<{ at: number; pid: number; name: string; isChrome: boolean }> = [];
    const monitorErrors: string[] = [];
    const monitorStart = performance.now();
    frontmostSamples.push({
      at: 0,
      pid: baselineFrontmost.pid,
      name: baselineFrontmost.name,
      isChrome: baselineFrontmost.isChrome,
    });
    monitorRunning = true;
    monitorPromise = (async () => {
      while (monitorRunning) {
        try {
          const fm = await client.nativeExec<NativeFrontmostResult>({ command: 'frontmost', args: {} }, 4000);
          if (monitorRunning) {
            frontmostSamples.push({
              at: round(performance.now() - monitorStart, 1),
              pid: fm.pid,
              name: fm.name,
              isChrome: fm.isChrome,
            });
          }
        } catch (err) {
          if (monitorRunning) monitorErrors.push(errorText(err));
        }
        await sleep(30);
      }
    })();

    // -----------------------------------------------------------------------
    // 2. Local HTTP server + temp upload file
    // -----------------------------------------------------------------------
    const pageRequests: string[] = [];
    httpServer = http.createServer((req, res) => {
      const reqUrl = new URL(req.url ?? '/', 'http://127.0.0.1');
      pageRequests.push(`${reqUrl.pathname}${reqUrl.search}`);
      if (reqUrl.pathname === '/page') {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
        res.end(E2E_PAGE_HTML);
        return;
      }
      if (reqUrl.pathname === '/favicon.ico') {
        res.writeHead(204);
        res.end();
        return;
      }
      res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
      res.end('not found');
    });
    await new Promise<void>((resolve, reject) => {
      httpServer?.once('error', reject);
      httpServer?.listen(0, '127.0.0.1', () => resolve());
    });
    const address = httpServer.address() as AddressInfo;
    const baseUrl = `http://127.0.0.1:${address.port}`;

    const uploadName = `paradesk-e2e-upload-${runId}.txt`;
    const uploadFile = path.join(tmpDir, uploadName);
    const uploadContent = `paradesk-e2e-upload:${runId}\n` + 'x'.repeat(256) + '\n';
    await fs.writeFile(uploadFile, uploadContent, 'utf8');
    const uploadBytes = Buffer.byteLength(uploadContent, 'utf8');
    const uploadSha = sha256Hex(Buffer.from(uploadContent, 'utf8'));
    console.log(`[e2e-interactive] HTTP test server: ${baseUrl} upload=${uploadName} bytes=${uploadBytes} sha256=${uploadSha.slice(0, 16)}...`);

    // -----------------------------------------------------------------------
    // 3. Launch 2 background AppKit test windows (partially overlapping)
    // -----------------------------------------------------------------------
    const launchTestWindow = async (label: string, x: number, y: number, expectedFrontmostPid: number): Promise<TestWindowHandle> => {
      const title = `Paradesk E2E ${label} ${runId}`;
      const statePath = path.join(tmpDir, `state-${label.toLowerCase()}.json`);
      const stderr: string[] = [];
      const child = spawn(TEST_WINDOW_BIN, ['--title', title, '--state-file', statePath, '--x', String(x), '--y', String(y), '--elevate-when-locked'], {
        stdio: ['ignore', 'ignore', 'pipe'],
      });
      child.stderr?.on('data', (chunk: Buffer) => stderr.push(String(chunk)));
      child.on('error', (err) => stderr.push(String(err)));
      const state = await waitForState(
        statePath,
        (s) => Number.isInteger(s.pid) && s.pid > 0 && Number.isInteger(s.windowId) && s.windowId > 0,
        `test window ${label} state file`,
        8000,
      );
      assert(child.pid === state.pid, `test window ${label} state pid ${state.pid} != child pid ${child.pid}`);
      const handle: TestWindowHandle = {
        label,
        title,
        child,
        statePath,
        pid: state.pid,
        windowId: state.windowId,
        stderr,
      };
      testWindows.push(handle);
      const windows = await waitFor(
        async () => {
          const list = await client.nativeExec<NativeWindowInfo[]>(
            { command: 'windows', args: { pid: handle.pid, ...(screenLocked ? { allLayers: true } : {}) } },
            8000,
          );
          // When unlocked the window sits on normal layer 0 behind the frontmost app.
          // When the session is locked the sandbox-only elevated window sits on a
          // shielding layer, so accept that layer as long as it is still on screen.
          const found = (Array.isArray(list) ? list : []).find(
            (w) => w.windowId === handle.windowId && (w.layer === 0 || (screenLocked && w.isOnScreen)),
          );
          return found ?? null;
        },
        `native window ${handle.windowId} for ${label}`,
        5000,
      );
      assert(windows.isOnScreen === true, `test window ${label} is not on screen`);
      const fm = await client.nativeExec<NativeFrontmostResult>({ command: 'frontmost', args: {} }, 5000);
      assert(
        fm.pid === expectedFrontmostPid,
        `launching background test window ${label} stole focus: ${fm.name} (${fm.pid}) vs baseline pid ${expectedFrontmostPid}`,
      );
      console.log(
        `[e2e-interactive] launched background test window ${label}: pid=${handle.pid} windowId=${handle.windowId} bounds=${windows.bounds.width}x${windows.bounds.height}@(${windows.bounds.x},${windows.bounds.y})`,
      );
      return handle;
    };

    // Deliberately overlap: both 460x412-ish; window 2 offset inside window 1's area.
    const win1 = await launchTestWindow('One', 140, 140, baselineFrontmost.pid);
    const win2 = await launchTestWindow('Two', 320, 220, baselineFrontmost.pid);

    const winArgs = (pid: number) => ({ pid, ...(screenLocked ? { allLayers: true } : {}) });
    const win1Info = (await client.nativeExec<NativeWindowInfo[]>({ command: 'windows', args: winArgs(win1.pid) }, 8000)).find(
      (w) => w.windowId === win1.windowId,
    );
    const win2Info = (await client.nativeExec<NativeWindowInfo[]>({ command: 'windows', args: winArgs(win2.pid) }, 8000)).find(
      (w) => w.windowId === win2.windowId,
    );
    assert(win1Info && win2Info, 'could not read test window bounds');
    const overlapW = Math.min(win1Info.bounds.x + win1Info.bounds.width, win2Info.bounds.x + win2Info.bounds.width) - Math.max(win1Info.bounds.x, win2Info.bounds.x);
    const overlapH = Math.min(win1Info.bounds.y + win1Info.bounds.height, win2Info.bounds.y + win2Info.bounds.height) - Math.max(win1Info.bounds.y, win2Info.bounds.y);
    assert(overlapW > 0 && overlapH > 0, `test windows are not overlapping (overlap=${overlapW}x${overlapH})`);
    console.log(
      `[e2e-interactive] test window overlap: ${Math.round(overlapW)}x${Math.round(overlapH)} px; ${
        screenLocked
          ? `elevated sandbox windows while session is locked; frontmost unchanged (${baselineFrontmost.name} pid ${baselineFrontmost.pid})`
          : `both behind frontmost ${baselineFrontmost.name} (pid ${baselineFrontmost.pid})`
      }`,
    );

    // -----------------------------------------------------------------------
    // 4. Three concurrent interactive workers
    // -----------------------------------------------------------------------
    const barrier = makeBarrier(3, 15_000);
    const intervals: WorkerInterval[] = [];
    const workerResults = new Map<string, WorkerResult>();
    const chromeMarker = `chrome-${runId}`;

    const evalValue = async <T = unknown>(sessionId: string, expression: string): Promise<T> => {
      const res = await client.browserAction(sessionId, { action: 'eval', expression });
      return res.value as T;
    };

    const waitEval = async <T = unknown>(
      sessionId: string,
      expression: string,
      predicate: (value: T) => boolean,
      description: string,
      timeoutMs = 6000,
    ): Promise<T> => {
      const start = performance.now();
      let last: unknown;
      let lastErr: string | undefined;
      while (performance.now() - start < timeoutMs) {
        try {
          const value = await evalValue<T>(sessionId, expression);
          last = value;
          if (predicate(value)) return value;
        } catch (err) {
          lastErr = errorText(err);
        }
        await sleep(40);
      }
      throw new Error(`Timed out waiting for ${description}; last=${JSON.stringify(last)}${lastErr ? ` lastErr=${lastErr}` : ''}`);
    };

    const runBrowserWorker = async (): Promise<void> => {
      const session: BrowserSessionInfo = await client.openBrowser({
        workerId: `e2e-chrome-${runId}`,
        url: `${baseUrl}/page?slot=${runId}`,
        ttlMs: 120_000,
      });
      activeSessions.add(session.sessionId);
      createdTargetIds.add(session.targetId);
      assert(
        !tabsBeforeIds.has(session.targetId),
        `Chrome worker opened target ${session.targetId} which collides with a pre-existing tab`,
      );
      console.log(`[worker chrome] opened background tab session=${session.sessionId} target=${session.targetId} backgroundCreate=${session.backgroundCreate}`);
      await waitEval(
        session.sessionId,
        `document.readyState === 'complete' && !!document.getElementById('marker') && !!document.getElementById('uploader') && !!document.getElementById('upload-result')`,
        (v) => v === true,
        'background page ready',
      );
      const ticksAtStart = await evalValue<number>(session.sessionId, 'window.__ticks');
      const slotText = await evalValue<string>(session.sessionId, `document.getElementById('slot').textContent`);
      assert(slotText === runId, `page slot mismatch: ${slotText} != ${runId}`);

      await barrier.wait();
      const t0 = performance.now();
      const details: Record<string, unknown> = {};
      try {
        const typeRes = await client.browserAction(session.sessionId, { action: 'type', selector: '#marker', text: chromeMarker });
        assert(typeRes.action === 'type', `browser type returned action=${typeRes.action}`);
        const markerValue = await evalValue<string>(session.sessionId, `document.getElementById('marker').value`);
        assert(markerValue === chromeMarker, `#marker value after type: ${markerValue}`);

        const pressRes = await client.browserAction(session.sessionId, { action: 'press-key', key: 'Enter' });
        assert(pressRes.action === 'press-key', `browser press-key returned action=${pressRes.action}`);
        assert(pressRes.dispatchedKey === 'Enter', `press-key dispatchedKey=${String(pressRes.dispatchedKey)}`);
        const expectedStatus = `submitted:${chromeMarker}`;
        const statusText = await waitEval<string>(
          session.sessionId,
          `document.getElementById('status').textContent`,
          (v) => v === expectedStatus,
          `Enter submit handler (${expectedStatus})`,
        );
        const enterCount = await evalValue<number>(session.sessionId, 'window.__enterCount');
        assert(enterCount >= 1, `Enter handler count=${enterCount}`);
        details.statusText = statusText;
        details.enterCount = enterCount;

        const uploadRes: BrowserActionResult = await client.browserAction(session.sessionId, {
          action: 'upload-file',
          selector: '#uploader',
          files: [uploadFile],
        });
        assert(uploadRes.action === 'upload-file', `upload-file returned action=${uploadRes.action}`);
        assert(uploadRes.uploaded === true, `upload-file uploaded=${String(uploadRes.uploaded)}`);
        assert(Array.isArray(uploadRes.files) && uploadRes.files.length === 1 && uploadRes.files[0] === uploadFile, `upload-file files=${JSON.stringify(uploadRes.files)}`);

        const expectedDomText = `name=${uploadName};size=${uploadBytes};count=1`;
        const domText = await waitEval<string>(
          session.sessionId,
          `document.getElementById('upload-result').textContent`,
          (v) => v === expectedDomText,
          `DOM upload result text (${expectedDomText})`,
        );
        const uploadInfo = await waitEval<{
          name: string;
          size: number;
          count: number;
          sha256: string;
          events: number;
          textLength: number;
        }>(
          session.sessionId,
          `(function(){
            var el = document.getElementById('upload-result');
            if (!el.dataset.sha256) return null;
            return {
              name: String(el.dataset.name),
              size: Number(el.dataset.size),
              count: Number(el.dataset.count),
              sha256: String(el.dataset.sha256),
              events: Number(window.__uploadEvents || 0),
              textLength: Number(window.__uploadTextLength || 0)
            };
          })()`,
          (v) => Boolean(v) && v.sha256 === uploadSha,
          'DOM upload file sha256',
        );
        assert(uploadInfo.name === uploadName, `DOM upload name ${uploadInfo.name} != ${uploadName}`);
        assert(uploadInfo.size === uploadBytes, `DOM upload size ${uploadInfo.size} != ${uploadBytes}`);
        assert(uploadInfo.count === 1, `DOM upload count ${uploadInfo.count} != 1`);
        assert(uploadInfo.sha256 === uploadSha, `DOM upload sha256 mismatch`);
        assert(uploadInfo.textLength === uploadContent.length, `DOM upload text length ${uploadInfo.textLength} != ${uploadContent.length}`);
        assert(uploadInfo.events >= 1, `upload change event count=${uploadInfo.events}`);
        details.upload = { domText, ...uploadInfo };

        const ticksEnd = await evalValue<number>(session.sessionId, 'window.__ticks');
        assert(ticksEnd > ticksAtStart, `background tab JS counter did not advance (${ticksAtStart} -> ${ticksEnd})`);
        details.jsTicks = { before: ticksAtStart, after: ticksEnd };

        const shotPath = path.join(artifactDir, 'chrome-background-tab.png');
        const shotRes = await client.browserAction(session.sessionId, { action: 'screenshot', out: shotPath, format: 'png' });
        assert(typeof shotRes.bytes === 'number' && shotRes.bytes > 1000, `browser screenshot bytes=${String(shotRes.bytes)}`);
        const shotStat = await fs.stat(shotPath);
        assert(shotStat.size > 1000, `browser screenshot file too small (${shotStat.size} bytes)`);
        assert(shotStat.size === shotRes.bytes, `browser screenshot file size ${shotStat.size} != response bytes ${shotRes.bytes}`);
        details.screenshot = { path: shotPath, bytes: shotRes.bytes, width: shotRes.width, height: shotRes.height };

        const t1 = performance.now();
        intervals.push({ start: t0, end: t1 });
        workerResults.set('chrome', { worker: 'chrome', durationMs: round(t1 - t0), interval: { start: t0, end: t1 }, details });
        console.log(
          `[worker chrome] done in ${round(t1 - t0)}ms: marker=${chromeMarker} status=${statusText} upload=${domText} sha=${uploadInfo.sha256.slice(0, 12)}... ticks ${ticksAtStart}->${ticksEnd} screenshot=${shotRes.width}x${shotRes.height} (${shotRes.bytes}B)`,
        );
      } catch (err) {
        const t1 = performance.now();
        intervals.push({ start: t0, end: t1 });
        throw err;
      }
    };

    const runNativeWorker = async (which: 1 | 2, win: TestWindowHandle, label: string): Promise<void> => {
      const payload = `worker-${which}-payload`;
      const clickCount = which === 1 ? 3 : 2;
      const tree = await client.nativeExec<NativeTreeResult>(
        { command: 'tree', args: { pid: win.pid, windowId: win.windowId, maxNodes: 200 } },
        10_000,
      );
      assert(Array.isArray(tree.nodes) && tree.nodes.length > 5, `native ${label} AX tree too shallow (${tree.nodes?.length ?? 0})`);
      const inputIdx = findControlIndex(tree, 'input');
      const incrementIdx = findControlIndex(tree, 'increment');
      const clicksIdx = findControlIndex(tree, 'clicks');
      const initialClicksText = tree.nodes.find((n) => n.index === clicksIdx)?.value;

      await barrier.wait();
      const t0 = performance.now();
      const details: Record<string, unknown> = {
        tree: {
          nodes: tree.nodes.length,
          visited: tree.visited,
          manualAxAttempted: tree.manualAxAttempted ?? false,
          manualAxImproved: tree.manualAxImproved ?? false,
          nodesBeforeManualAx: tree.nodesBeforeManualAx ?? 0,
          inputIdx,
          incrementIdx,
          clicksIdx,
        },
      };
      try {
        // set-value on editable input
        const setRes = await client.nativeExec<NativeActionData>(
          { command: 'set-value', args: { pid: win.pid, windowId: win.windowId, index: inputIdx, value: payload } },
          10_000,
        );
        assert(setRes.frontmostChanged === false, `native ${label} set-value changed frontmost`);
        assert(setRes.readBackMatches !== false, `native ${label} set-value read-back mismatch`);
        const afterSet = await waitForState(win.statePath, (s) => s.text === payload, `${label} state text "${payload}"`, 3000);
        details.setValue = { path: setRes.path, readBackMatches: setRes.readBackMatches, stateText: afterSet.text };

        // Real AX button clicks
        for (let i = 1; i <= clickCount; i += 1) {
          const clickRes = await client.nativeExec<NativeActionData>(
            { command: 'click', args: { pid: win.pid, windowId: win.windowId, index: incrementIdx } },
            10_000,
          );
          assert(clickRes.path === 'ax_press', `native ${label} click #${i} path=${String(clickRes.path)} (expected ax_press)`);
          assert(clickRes.frontmostChanged === false, `native ${label} click #${i} changed frontmost`);
          const st = await waitForState(win.statePath, (s) => s.clicks === i, `${label} state clicks === ${i}`, 2500);
          if (i === 1) details.firstClickDurationMs = round(Number(clickRes.durationMs ?? 0));
          assert(st.clicks === i, `native ${label} clicks=${st.clicks} after click #${i}`);
        }
        details.clicks = clickCount;

        // Window-targeted background scroll
        const scrollRes = await client.nativeExec<NativeActionData>(
          { command: 'scroll', args: { pid: win.pid, windowId: win.windowId, x: 200, y: 300, dy: -120, unit: 'pixel' } },
          10_000,
        );
        assert(typeof scrollRes.postPath === 'string' && scrollRes.postPath.length > 0, `native ${label} scroll missing postPath`);
        assert(scrollRes.frontmostChanged === false, `native ${label} scroll changed frontmost`);
        const afterScroll = await waitForState(win.statePath, (s) => s.scrollY > 0, `${label} state scrollY > 0`, 2500);
        details.scroll = { postPath: scrollRes.postPath, scrollY: afterScroll.scrollY, global: { x: scrollRes.x, y: scrollRes.y } };

        if (which === 1) {
          // Background press-key
          const keyRes = await client.nativeExec<NativeActionData>(
            { command: 'press-key', args: { pid: win.pid, windowId: win.windowId, key: 'Enter' } },
            10_000,
          );
          assert(typeof keyRes.postPath === 'string' && keyRes.postPath.length > 0, `native ${label} press-key missing postPath`);
          assert(keyRes.frontmostChanged === false, `native ${label} press-key changed frontmost`);
          const afterKey = await waitForState(win.statePath, (s) => String(s.lastKey).includes('enter'), `${label} state lastKey enter`, 2500);
          details.pressKey = { key: 'Enter', postPath: keyRes.postPath, lastKey: afterKey.lastKey };

          // Read-only polling wait for AX text
          const waitRes = await client.nativeExec<NativeWaitData>(
            { command: 'wait', args: { pid: win.pid, windowId: win.windowId, text: 'Clicks: 3', timeoutMs: 3000, pollMs: 25 } },
            10_000,
          );
          assert(waitRes.matched === true, `native ${label} wait matched=${String(waitRes.matched)}`);
          assert(waitRes.match && typeof waitRes.match === 'object', `native ${label} wait missing match details`);
          assert(waitRes.elapsedMs >= 0 && waitRes.polls >= 1, `native ${label} wait invalid metrics`);
          details.wait = {
            matched: waitRes.matched,
            elapsedMs: round(waitRes.elapsedMs),
            polls: waitRes.polls,
            match: waitRes.match,
          };
        } else {
          // Native 2 also exercises persistent-mode atomic-paste --dry-run (save -> write -> restore clipboard)
          const atomicRes = await client.nativeExec<NativeAtomicResult>(
            {
              command: 'atomic-paste',
              args: { pid: win.pid, windowId: win.windowId, text: `paradesk-e2e-dryrun-${runId}`, humanIdleMs: 0, dryRun: true },
            },
            15_000,
          );
          assert(atomicRes && atomicRes.dryRun === true, `native ${label} atomic-paste dryRun=${String(atomicRes?.dryRun)}`);
          assert(atomicRes.frontmostBefore.pid === baselineFrontmost.pid && atomicRes.frontmostAfter.pid === baselineFrontmost.pid, `native ${label} atomic-paste dry-run frontmost changed`);
          assert(atomicRes.clipboardRestored === true, `native ${label} atomic-paste dry-run clipboardRestored=${String(atomicRes.clipboardRestored)}`);
          details.atomicPasteDryRun = {
            dryRun: atomicRes.dryRun,
            postPath: atomicRes.postPath,
            clipboardRestored: atomicRes.clipboardRestored,
            frontmostBefore: atomicRes.frontmostBefore.name,
            frontmostAfter: atomicRes.frontmostAfter.name,
            durationMs: round(atomicRes.durationMs),
          };
        }

        // Background window screenshot (ScreenCaptureKit under the daemon's serialized capture gate)
        const shotPath = path.join(artifactDir, `native-window-${which}.png`);
        const shot = await client.nativeExec<NativeScreenshotResult>(
          { command: 'screenshot', args: { windowId: win.windowId, out: shotPath, format: 'png' } },
          25_000,
        );
        assert(shot.width > 0 && shot.height > 0, `native ${label} screenshot invalid dimensions ${shot.width}x${shot.height}`);
        assert(shot.bytes > 1000, `native ${label} screenshot too small (${shot.bytes} bytes)`);
        const shotStat = await fs.stat(shotPath);
        assert(shotStat.size === shot.bytes, `native ${label} screenshot file size ${shotStat.size} != response bytes ${shot.bytes}`);
        details.screenshot = {
          path: shotPath,
          width: shot.width,
          height: shot.height,
          bytes: shot.bytes,
          capturedInBackground: shot.capturedInBackground,
        };

        const t1 = performance.now();
        intervals.push({ start: t0, end: t1 });
        workerResults.set(label, { worker: label, durationMs: round(t1 - t0), interval: { start: t0, end: t1 }, details });
        console.log(
          `[worker ${label}] done in ${round(t1 - t0)}ms: treeNodes=${tree.nodes.length} text="${afterSet.text}" clicks=${clickCount} scrollY=${afterScroll.scrollY}${which === 1 ? ` lastKey=${String(details.pressKey && (details.pressKey as { lastKey?: string }).lastKey)} wait=${JSON.stringify((details.wait as { elapsedMs?: number; polls?: number }) ?? {})}` : ' atomicDryRun=' + JSON.stringify(details.atomicPasteDryRun)} screenshot=${shot.width}x${shot.height} (${shot.bytes}B)`,
        );
        void initialClicksText;
      } catch (err) {
        const t1 = performance.now();
        intervals.push({ start: t0, end: t1 });
        throw err;
      }
    };

    console.log('[e2e-interactive] releasing 3 concurrent workers via barrier...');
    const workerOutcomes = await Promise.allSettled([
      runBrowserWorker(),
      runNativeWorker(1, win1, 'native-1'),
      runNativeWorker(2, win2, 'native-2'),
    ]);
    const rejected = workerOutcomes.filter((o): o is PromiseRejectedResult => o.status === 'rejected');
    if (rejected.length > 0) {
      throw new Error(`worker failure(s): ${rejected.map((r) => errorText(r.reason)).join(' | ')}`);
    }
    assert(workerResults.size === 3, `expected 3 worker results, got ${workerResults.size}`);

    // -----------------------------------------------------------------------
    // 5. Concurrency + real state assertions
    // -----------------------------------------------------------------------
    const workerList = ['native-1', 'native-2', 'chrome']
      .map((name) => workerResults.get(name))
      .filter((w): w is WorkerResult => Boolean(w));
    assert(workerList.length === 3, 'missing worker result records');
    assert(intervals.length === 3, `expected 3 worker intervals, got ${intervals.length}`);

    const peakConcurrency = maxConcurrency(intervals);
    const wallClockMs = Math.max(...intervals.map((iv) => iv.end)) - Math.min(...intervals.map((iv) => iv.start));
    const serialSumMs = intervals.reduce((sum, iv) => sum + (iv.end - iv.start), 0);
    const speedup = serialSumMs / wallClockMs;
    assert(peakConcurrency === 3, `workers did not all overlap: maxConcurrent=${peakConcurrency} (expected 3)`);
    assert(wallClockMs < serialSumMs, `wall clock ${round(wallClockMs)}ms is not below serial sum ${round(serialSumMs)}ms`);
    console.log(
      `[concurrency] maxConcurrent=${peakConcurrency} wallClock=${round(wallClockMs)}ms serialSum=${round(serialSumMs)}ms speedup=${round(speedup)}x workerDurations=${JSON.stringify(workerList.map((w) => ({ worker: w.worker, ms: w.durationMs })))}`,
    );

    const finalState1 = await waitForState(
      win1.statePath,
      (s) => s.text === 'worker-1-payload' && s.clicks === 3,
      'window 1 final state (text=worker-1-payload clicks=3)',
      3000,
    );
    const finalState2 = await waitForState(
      win2.statePath,
      (s) => s.text === 'worker-2-payload' && s.clicks === 2,
      'window 2 final state (text=worker-2-payload clicks=2)',
      3000,
    );
    assert(finalState1.text === 'worker-1-payload', `window1 text=${finalState1.text}`);
    assert(finalState1.clicks === 3, `window1 clicks=${finalState1.clicks}`);
    assert(finalState1.pid === win1.pid && finalState1.windowId === win1.windowId, 'window1 state pid/windowId mismatch');
    assert(finalState1.scrollY > 0, `window1 scrollY=${finalState1.scrollY}`);
    assert(String(finalState1.lastKey).includes('enter'), `window1 lastKey=${finalState1.lastKey}`);
    assert(finalState2.text === 'worker-2-payload', `window2 text=${finalState2.text}`);
    assert(finalState2.clicks === 2, `window2 clicks=${finalState2.clicks}`);
    assert(finalState2.pid === win2.pid && finalState2.windowId === win2.windowId, 'window2 state pid/windowId mismatch');
    assert(finalState2.scrollY > 0, `window2 scrollY=${finalState2.scrollY}`);
    assert(finalState1.text !== finalState2.text, 'native windows cross-talked: identical text state');
    assert(finalState1.pid !== finalState2.pid, 'native windows did not have independent PIDs');
    console.log(
      `[native-state] window1=${JSON.stringify({ pid: finalState1.pid, windowId: finalState1.windowId, text: finalState1.text, clicks: finalState1.clicks, scrollY: finalState1.scrollY, lastKey: finalState1.lastKey })}`,
    );
    console.log(
      `[native-state] window2=${JSON.stringify({ pid: finalState2.pid, windowId: finalState2.windowId, text: finalState2.text, clicks: finalState2.clicks, scrollY: finalState2.scrollY, lastKey: finalState2.lastKey })}`,
    );

    const chromeDetails = workerResults.get('chrome')?.details ?? {};
    assert((chromeDetails.upload as { sha256?: string } | undefined)?.sha256 === uploadSha, 'chrome upload SHA-256 verification missing');
    assert((chromeDetails.enterCount as number | undefined) !== undefined, 'chrome Enter verification missing');

    // Mid-run frontmost check (still before probe/benchmark/cleanup)
    const midFrontmost = await client.nativeExec<NativeFrontmostResult>({ command: 'frontmost', args: {} }, 5000);
    assert(midFrontmost.pid === baselineFrontmost.pid, `frontmost changed after workers: ${midFrontmost.name} (${midFrontmost.pid})`);

    const clipboardMid = clipboardDigest();
    assert(clipboardMid.available && clipboardMid.sha256 === clipboardBefore.sha256, `clipboard changed during workers: ${clipboardBefore.sha256} -> ${clipboardMid.sha256}`);
    assert(clipboardMid.length === clipboardBefore.length, `clipboard length changed during workers: ${clipboardBefore.length} -> ${clipboardMid.length}`);

    // -----------------------------------------------------------------------
    // 6. Persistent vs oneshot native RPC latency benchmark
    // -----------------------------------------------------------------------
    const BENCH_ITERATIONS = 5;
    const benchArgs = (): Record<string, string | number | boolean> => ({
      pid: win1.pid,
      windowId: win1.windowId,
      text: `paradesk-e2e-bench-${runId}`,
      humanIdleMs: 0,
      dryRun: true,
    });
    const checkBenchResult = (res: NativeAtomicResult, mode: string): void => {
      assert(res.dryRun === true, `${mode} bench dryRun=${String(res.dryRun)}`);
      assert(res.clipboardRestored === true, `${mode} bench clipboardRestored=${String(res.clipboardRestored)}`);
      assert(res.frontmostBefore.pid === baselineFrontmost.pid && res.frontmostAfter.pid === baselineFrontmost.pid, `${mode} bench changed frontmost`);
      assert(res.postPath === 'dry_run', `${mode} bench postPath=${res.postPath}`);
    };

    const persistentSamples: number[] = [];
    // Warm-up (persistent child is already running from worker interactions, but do one explicit call).
    {
      const envelope = await client.nativeExecEnvelope<NativeAtomicResult>(
        { command: 'atomic-paste', args: { ...benchArgs() } },
        15_000,
      );
      checkBenchResult(envelope.data, 'persistent warmup');
    }
    for (let i = 0; i < BENCH_ITERATIONS; i += 1) {
      const t = performance.now();
      const envelope = await client.nativeExecEnvelope<NativeAtomicResult>(
        { command: 'atomic-paste', args: { ...benchArgs() } },
        15_000,
      );
      const elapsed = performance.now() - t;
      checkBenchResult(envelope.data, `persistent #${i + 1}`);
      persistentSamples.push(elapsed);
    }
    const persistentStats = benchStats(persistentSamples);
    console.log(
      `[benchmark] persistent n=${persistentStats.n} min=${persistentStats.minMs}ms median=${persistentStats.medianMs}ms mean=${persistentStats.meanMs}ms max=${persistentStats.maxMs}ms samples=${JSON.stringify(persistentStats.samples)}`,
    );

    const oneshotSamples: number[] = [];
    try {
      const oneshotEnv = {
        ...process.env,
        PARADESK_SOCKET: oneshotSocket,
        PARADESK_CDP_URL: CDP_URL,
        PARADESK_NATIVE_MODE: 'oneshot',
      };
      oneshotDaemon = spawn(process.execPath, [DAEMON_ENTRY], { env: oneshotEnv, stdio: ['ignore', 'ignore', 'pipe'] });
      const oneshotStderr: string[] = [];
      oneshotDaemon.stderr?.on('data', (chunk: Buffer) => oneshotStderr.push(String(chunk)));
      const oneshotClient = new DaemonClient({ socketPath: oneshotSocket, cdpUrl: CDP_URL, autoStart: false });
      await waitFor(
        async () => (await oneshotClient.isAlive(500)) === true,
        `oneshot daemon ready on ${oneshotSocket} (stderr=${oneshotStderr.join('').slice(-500)})`,
        8000,
        80,
      );
      const oneshotStatus = await oneshotClient.status();
      oneshotPid = oneshotStatus.pid;
      assert(oneshotStatus.pid === oneshotDaemon.pid || isPidAlive(oneshotStatus.pid), `oneshot daemon pid invalid: ${oneshotStatus.pid}`);
      for (let i = 0; i < BENCH_ITERATIONS; i += 1) {
        const t = performance.now();
        const envelope = await oneshotClient.nativeExecEnvelope<NativeAtomicResult>(
          { command: 'atomic-paste', args: { ...benchArgs() } },
          15_000,
        );
        const elapsed = performance.now() - t;
        checkBenchResult(envelope.data, `oneshot #${i + 1}`);
        oneshotSamples.push(elapsed);
      }
    } finally {
      await stopOneshotDaemon();
    }
    const oneshotStats = benchStats(oneshotSamples);
    console.log(
      `[benchmark] oneshot    n=${oneshotStats.n} min=${oneshotStats.minMs}ms median=${oneshotStats.medianMs}ms mean=${oneshotStats.meanMs}ms max=${oneshotStats.maxMs}ms samples=${JSON.stringify(oneshotStats.samples)}`,
    );
    assert(
      persistentStats.medianMs < oneshotStats.medianMs,
      `persistent median ${persistentStats.medianMs}ms was not lower than oneshot median ${oneshotStats.medianMs}ms`,
    );
    console.log(
      `[benchmark] persistent is ${round(oneshotStats.medianMs / persistentStats.medianMs)}x faster than oneshot at median (${persistentStats.medianMs}ms vs ${oneshotStats.medianMs}ms), saving ${round(oneshotStats.medianMs - persistentStats.medianMs)}ms per native RPC`,
    );

    // Benchmarks must not have mutated the background test windows or clipboard.
    const stateAfterBench1 = await readStateFile(win1.statePath);
    assert(
      stateAfterBench1 && stateAfterBench1.text === 'worker-1-payload' && stateAfterBench1.clicks === 3,
      `benchmark mutated window1 state: ${JSON.stringify(stateAfterBench1)}`,
    );
    const clipboardAfterBench = clipboardDigest();
    assert(
      clipboardAfterBench.available && clipboardAfterBench.sha256 === clipboardBefore.sha256 && clipboardAfterBench.length === clipboardBefore.length,
      `clipboard changed after benchmarks: ${clipboardBefore.sha256} -> ${clipboardAfterBench.sha256}`,
    );

    // -----------------------------------------------------------------------
    // 7. Read-only probe-app on locally running apps (Gemini / aDrive / BaiduNetdisk_mac / Quark)
    // -----------------------------------------------------------------------
    const runningApps = await client.nativeExec<NativeAppInfo[]>({ command: 'apps', args: {} }, 8000);
    assert(Array.isArray(runningApps), 'native apps did not return an array');
    const probeSummaries: Array<Record<string, unknown>> = [];
    const probeSkipped: string[] = [];
    for (const target of PROBE_TARGETS) {
      const needle = target.toLowerCase();
      const matches = runningApps.filter((a) => {
        const name = String(a.name ?? '').toLowerCase();
        const bundle = String(a.bundleId ?? '').toLowerCase();
        return name === needle || name.includes(needle) || bundle.includes(needle);
      });
      if (matches.length === 0) {
        probeSkipped.push(target);
        continue;
      }
      const pidList = matches.map((m) => m.pid);
      let probe: ProbeAppResult | null = null;
      let probeError: string | null = null;
      for (const candidate of [
        { app: target },
        ...(matches[0]?.bundleId ? [{ app: String(matches[0].bundleId) }] : []),
        { app: String(matches[0]?.name ?? target), pid: matches[0]?.pid },
      ]) {
        try {
          probe = await client.probeApp(candidate);
          break;
        } catch (err) {
          probeError = errorText(err);
          if (errorCode(err) !== 'not_found') break;
        }
      }
      if (!probe) {
        assert(false, `probe-app failed for running app ${target} (pids=${pidList.join(',')}): ${probeError}`);
      }
      assert(
        ['cdp', 'native_ax', 'native_coords'].includes(probe.recommendedChannel),
        `probe-app ${target} returned invalid channel ${String(probe.recommendedChannel)}`,
      );
      assert(probe.pids.length > 0, `probe-app ${target} returned no pids`);
      const acc = probe.accessibility;
      const before = Number(acc.nodesBeforeManualAx ?? 0);
      const after = Number(acc.nodeCount ?? 0);
      if (acc.manualAxImproved) {
        assert(after > before, `probe-app ${target} reported manualAxImproved but nodes ${before} -> ${after}`);
      }
      const summary = {
        target,
        app: probe.app,
        pids: probe.pids,
        windows: probe.windows,
        cdp: probe.cdp,
        accessibility: {
          readable: acc.readable,
          nodesBeforeManualAx: before,
          nodeCount: after,
          manualAxAttempted: Boolean(acc.manualAxAttempted),
          manualAxImproved: Boolean(acc.manualAxImproved),
          actionableNodeCount: Number(acc.actionableNodeCount ?? 0),
        },
        recommendedChannel: probe.recommendedChannel,
        reason: probe.reason,
      };
      probeSummaries.push(summary);
      console.log(
        `[probe-app] ${target}: app="${probe.app}" pids=[${probe.pids.join(',')}] windows=${probe.windows.count}${probe.windows.primaryWindowId ? `(primary=${probe.windows.primaryWindowId})` : ''} cdp=${JSON.stringify(probe.cdp)} AX=${before}->${after} nodes (attempted=${Boolean(acc.manualAxAttempted)} improved=${Boolean(acc.manualAxImproved)} actionable=${Number(acc.actionableNodeCount ?? 0)}) recommended=${probe.recommendedChannel} | ${probe.reason}`,
      );
    }
    if (probeSkipped.length > 0) {
      console.log(`[probe-app] not currently running (skipped, read-only): ${probeSkipped.join(', ')}`);
    }
    if (probeSummaries.length === 0) {
      console.log(`[probe-app] none of ${PROBE_TARGETS.join(', ')} were running; skipped live probes (no app was written to).`);
    }
    const frontmostAfterProbes = await client.nativeExec<NativeFrontmostResult>({ command: 'frontmost', args: {} }, 5000);
    assert(frontmostAfterProbes.pid === baselineFrontmost.pid, `frontmost changed after probe-app: ${frontmostAfterProbes.name} (${frontmostAfterProbes.pid})`);

    // -----------------------------------------------------------------------
    // 8. Verified cleanup: tabs, windows, temp files, clipboard, frontmost, monitor
    // -----------------------------------------------------------------------
    const closeResults = await cleanupBrowserSessions();
    assert(closeResults.every((r) => r.closed), `failed to close browser sessions: ${JSON.stringify(closeResults)}`);
    const tabsAfterClose = await waitFor(
      async () => {
        const tabs = await listChromeTabs();
        const ids = new Set(tabs.map((t) => t.id));
        const preExistingIntact = tabsBefore.every((t) => ids.has(t.id));
        const createdGone = [...createdTargetIds].every((id) => !ids.has(id));
        return preExistingIntact && createdGone ? tabs : null;
      },
      'Chrome tabs to return to pre-existing state after session close',
      5000,
      100,
    );
    const tabsAfterIds = new Set(tabsAfterClose.map((t) => t.id));
    assert(tabsAfterClose.length === tabsBefore.length, `Chrome tab count changed: ${tabsBefore.length} -> ${tabsAfterClose.length}`);
    assert(tabsBefore.every((t) => tabsAfterIds.has(t.id)), 'a pre-existing Chrome tab ID disappeared');
    assert([...createdTargetIds].every((id) => !tabsAfterIds.has(id)), 'a created Chrome target was left behind');
    console.log(`[cleanup] Chrome tabs after close: ${tabsAfterClose.length} (pre-existing IDs intact, created targets removed)`);

    await stopHttpServer();
    await killTestWindows();
    for (const win of testWindows) {
      assert(!isPidAlive(win.pid), `test window ${win.label} pid ${win.pid} is still alive after cleanup`);
    }
    console.log(`[cleanup] test windows terminated: ${testWindows.map((w) => `${w.label}(pid=${w.pid},windowId=${w.windowId})`).join(', ')}`);

    const frontmostAfterCleanup = await client.nativeExec<NativeFrontmostResult>({ command: 'frontmost', args: {} }, 5000);
    assert(frontmostAfterCleanup.pid === baselineFrontmost.pid, `frontmost changed after cleanup: ${frontmostAfterCleanup.name} (${frontmostAfterCleanup.pid})`);

    await stopMonitor();
    assert(monitorErrors.length === 0, `frontmost monitor errors: ${monitorErrors.slice(0, 3).join('; ')}`);
    assert(frontmostSamples.length >= 10, `too few frontmost samples: ${frontmostSamples.length}`);
    const focusChanges = frontmostSamples.filter((s) => s.pid !== baselineFrontmost.pid);
    assert(
      focusChanges.length === 0,
      `frontmost focus was stolen during run: ${JSON.stringify(focusChanges.slice(0, 3))} (baseline ${baselineFrontmost.name} pid=${baselineFrontmost.pid})`,
    );
    const chromeFrontmostSamples = frontmostSamples.filter((s) => s.isChrome).length;
    assert(chromeFrontmostSamples === 0, `Chrome was frontmost in ${chromeFrontmostSamples} samples`);

    const clipboardAfter = clipboardDigest();
    assert(clipboardAfter.available, 'pbpaste unavailable at final clipboard check');
    assert(
      clipboardAfter.sha256 === clipboardBefore.sha256 && clipboardAfter.length === clipboardBefore.length,
      `clipboard SHA-256 changed across full run: ${clipboardBefore.sha256} (len ${clipboardBefore.length}) -> ${clipboardAfter.sha256} (len ${clipboardAfter.length})`,
    );
    console.log(
      `[clipboard] sha256 unchanged across full run: ${clipboardBefore.sha256} (len ${clipboardBefore.length})`,
    );

    await removeTmpDir();
    try {
      await fs.unlink(socketPath);
    } catch {
      /* ignore */
    }
    await terminateChild(caffeinate, 'caffeinate');
    caffeinate = null;
    console.log(`[cleanup] temp dir removed: ${tmpDir}; sockets removed`);

    // Final tabs call after all cleanup (must still match pre-existing inventory exactly).
    const tabsFinal = await listChromeTabs();
    const tabsFinalIds = new Set(tabsFinal.map((t) => t.id));
    assert(tabsFinal.length === tabsBefore.length, `final Chrome tab count changed: ${tabsBefore.length} -> ${tabsFinal.length}`);
    assert(tabsBefore.every((t) => tabsFinalIds.has(t.id)), 'final Chrome tab IDs differ from pre-existing tabs');
    assert([...createdTargetIds].every((id) => !tabsFinalIds.has(id)), 'final Chrome tab list contains a created target');

    console.log(
      `[frontmost] samples=${frontmostSamples.length} focusChanges=${focusChanges.length} chromeFrontmost=${chromeFrontmostSamples} baseline="${baselineFrontmost.name}" pid=${baselineFrontmost.pid} durationMs=${round(performance.now() - monitorStart)}`,
    );

    const summary = {
      runId,
      workers: workerList.map((w) => ({ worker: w.worker, durationMs: w.durationMs })),
      concurrency: {
        maxConcurrent: peakConcurrency,
        wallClockMs: round(wallClockMs),
        serialSumMs: round(serialSumMs),
        speedup: round(speedup),
      },
      chrome: {
        targetId: [...createdTargetIds][0],
        marker: chromeMarker,
        details: chromeDetails,
        preExistingTabs: tabsBefore.length,
        tabsAfterCleanup: tabsFinal.length,
        preExistingTabIdsIntact: true,
        createdTargetsRemoved: true,
      },
      nativeStates: {
        window1: finalState1,
        window2: finalState2,
      },
      frontmost: {
        baseline: { pid: baselineFrontmost.pid, name: baselineFrontmost.name, bundleId: baselineFrontmost.bundleId },
        final: { pid: frontmostAfterCleanup.pid, name: frontmostAfterCleanup.name, bundleId: frontmostAfterCleanup.bundleId },
        samples: frontmostSamples.length,
        focusChanges: focusChanges.length,
        chromeFrontmostSamples,
        monitorErrors,
      },
      clipboard: {
        before: clipboardBefore,
        after: clipboardAfter,
        unchanged: true,
      },
      benchmark: {
        persistent: persistentStats,
        oneshot: oneshotStats,
        speedupMedian: round(oneshotStats.medianMs / persistentStats.medianMs),
        deltaMedianMs: round(oneshotStats.medianMs - persistentStats.medianMs),
      },
      probeApps: probeSummaries,
      probeSkipped,
      cleanup: {
        testWindowPidsTerminated: testWindows.map((w) => w.pid),
        tempDirRemoved: true,
        chromeSessionsClosed: closeResults,
      },
      artifacts: artifactDir,
    };
    console.log('\n=== PARADESK E2E INTERACTIVE RESULT SUMMARY ===');
    console.log(JSON.stringify(summary, null, 2));

    // Stop the main daemon (persistent child is terminated by daemon shutdown).
    if (mainDaemonPid !== null) {
      await killPidGracefully(mainDaemonPid, 'main-daemon');
      assert(!isPidAlive(mainDaemonPid), `main daemon pid ${mainDaemonPid} still alive`);
      mainDaemonPid = null;
    }
    try {
      await fs.unlink(socketPath);
    } catch {
      /* ignore */
    }
    cleaned = true;
    if (originalNativeMode === undefined) delete process.env.PARADESK_NATIVE_MODE;
    else process.env.PARADESK_NATIVE_MODE = originalNativeMode;
    if (signalInstalled) {
      process.removeListener('SIGINT', onSignal);
      process.removeListener('SIGTERM', onSignal);
    }
    console.log('\n✓ verify:e2e-interactive passed: 3 concurrent real interactions, 0 focus steals, 0 clipboard changes, 0 leftover windows/tabs.');
  } catch (err) {
    failure = err;
  } finally {
    await emergencyCleanup();
  }

  if (failure) {
    console.error('\n✗ verify:e2e-interactive failed:', errorText(failure));
    if (failure instanceof Error && failure.stack) console.error(failure.stack);
    process.exit(1);
  }
}

main().catch((err) => {
  console.error('✗ verify:e2e-interactive crashed:', errorText(err));
  if (err instanceof Error && err.stack) console.error(err.stack);
  process.exit(1);
});
