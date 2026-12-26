import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { ErrorCodes, ParadeskError, toParadeskError } from '../errors.js';
import { CdpSessionManager } from '../engines/cdp/manager.js';
import { probeCdp } from '../engines/cdp/client.js';
import { probeApp } from '../engines/probe.js';
import {
  NATIVE_ATOMIC_COMMANDS,
  NATIVE_READ_COMMANDS,
  NATIVE_WRITE_COMMANDS,
  NativeBridge,
  nativeArgsToCliFlags,
} from '../engines/native/bridge.js';
import {
  PARADESK_VERSION,
  type ActiveOperation,
  type BrowserAction,
  type CdpProbeResult,
  type DaemonStatus,
  type HealthResponse,
  type NativeCommand,
  type NativeExecRequest,
  type NativePermissions,
  type OpenBrowserSessionRequest,
  type ProbeAppResult,
} from '../types.js';
import { defaultCdpUrl, defaultSocketPath } from './client.js';
import { LockManager, windowLockKey } from './lock-manager.js';

const MAX_BODY_BYTES = 32 * 1024 * 1024;
const TTL_SWEEP_INTERVAL_MS = 400;
const CDP_PROBE_CACHE_MS = 2500;
const PERMISSIONS_CACHE_MS = 5000;

export class DaemonAlreadyRunningError extends Error {
  readonly socketPath: string;
  constructor(socketPath: string) {
    super(`paradeskd is already listening at ${socketPath}`);
    this.name = 'DaemonAlreadyRunningError';
    this.socketPath = socketPath;
  }
}

export interface DaemonServerOptions {
  socketPath?: string;
  defaultCdpUrl?: string;
  cdpManager?: CdpSessionManager;
  nativeBridge?: NativeBridge;
  lockManager?: LockManager;
  version?: string;
  /** Optional structured logger; defaults to a no-op so tests stay quiet. */
  log?: (level: 'info' | 'warn' | 'error', message: string, meta?: Record<string, unknown>) => void;
  ttlSweepIntervalMs?: number;
}

function round(n: number, digits = 3): number {
  const f = 10 ** digits;
  return Math.round(n * f) / f;
}

/** Probe an existing Unix socket for a live paradeskd. Returns null when nothing answers. */
export function probeDaemonHealth(socketPath: string, timeoutMs = 700): Promise<HealthResponse | null> {
  return new Promise((resolve) => {
    let done = false;
    const finish = (value: HealthResponse | null) => {
      if (done) return;
      done = true;
      resolve(value);
    };
    const req = http.request(
      { socketPath, path: '/health', method: 'GET', headers: { host: 'localhost', accept: 'application/json' } },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => {
          try {
            const json = JSON.parse(Buffer.concat(chunks).toString('utf8'));
            if (json && json.ok === true && json.service === 'paradeskd') finish(json as HealthResponse);
            else finish(null);
          } catch {
            finish(null);
          }
        });
      },
    );
    req.setTimeout(timeoutMs, () => {
      req.destroy();
      finish(null);
    });
    req.on('error', () => finish(null));
    req.end();
  });
}

function readJsonBody(req: http.IncomingMessage): Promise<any> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let finished = false;
    req.on('data', (chunk: Buffer) => {
      if (finished) return;
      total += chunk.length;
      if (total > MAX_BODY_BYTES) {
        finished = true;
        reject(new ParadeskError(ErrorCodes.INVALID_REQUEST, `Request body exceeds ${MAX_BODY_BYTES} bytes`, undefined, 413));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (finished) return;
      finished = true;
      if (total === 0) {
        resolve(undefined);
        return;
      }
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch (err) {
        reject(new ParadeskError(ErrorCodes.INVALID_REQUEST, `Invalid JSON body: ${err instanceof Error ? err.message : String(err)}`));
      }
    });
    req.on('error', (err) => {
      if (finished) return;
      finished = true;
      reject(new ParadeskError(ErrorCodes.INVALID_REQUEST, `Failed to read request body: ${err.message}`));
    });
  });
}

function sendJson(res: http.ServerResponse, status: number, payload: unknown): void {
  if (res.headersSent || res.writableEnded) return;
  const body = Buffer.from(JSON.stringify(payload), 'utf8');
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': String(body.length),
    'cache-control': 'no-store',
  });
  res.end(body);
}

function sendError(res: http.ServerResponse, err: unknown): void {
  const pe = toParadeskError(err);
  sendJson(res, pe.httpStatus, { ok: false, error: pe.toShape() });
}

/**
 * Paradesk local daemon: owns session lifecycle, Chrome tab cleanup, window/micro-slice locks,
 * TTL reclamation and the Unix-socket HTTP JSON API.
 */
export class ParadeskDaemon {
  readonly socketPath: string;
  readonly defaultCdpUrl: string;
  readonly version: string;
  readonly startedAt: number;
  readonly cdp: CdpSessionManager;
  readonly locks: LockManager;
  readonly native: NativeBridge;

  private readonly log: NonNullable<DaemonServerOptions['log']>;
  private readonly ttlSweepIntervalMs: number;
  private server: http.Server | null = null;
  private ttlTimer: NodeJS.Timeout | null = null;
  private closing = false;
  private opSeq = 0;
  private readonly activeOperations = new Map<string, ActiveOperation>();
  private cdpProbeCache: { at: number; result: CdpProbeResult } | null = null;
  private permissionsCache: { at: number; value?: NativePermissions } | null = null;
  private listening = false;

  constructor(options: DaemonServerOptions = {}) {
    this.socketPath = options.socketPath ?? defaultSocketPath();
    this.defaultCdpUrl = options.defaultCdpUrl ?? defaultCdpUrl();
    this.version = options.version ?? PARADESK_VERSION;
    this.startedAt = Date.now();
    this.log = options.log ?? (() => {});
    this.ttlSweepIntervalMs = options.ttlSweepIntervalMs ?? TTL_SWEEP_INTERVAL_MS;
    this.cdp =
      options.cdpManager ??
      new CdpSessionManager({
        defaultCdpUrl: this.defaultCdpUrl,
        onSessionEnded: (info, reason) => {
          this.log('info', 'browser session ended', { sessionId: info.sessionId, targetId: info.targetId, reason });
        },
      });
    this.native = options.nativeBridge ?? new NativeBridge();
    this.locks = options.lockManager ?? new LockManager();
  }

  // -------------------------------------------------------------------------
  // Lifecycle
  // -------------------------------------------------------------------------

  async start(): Promise<void> {
    if (this.listening) return;
    fs.mkdirSync(path.dirname(this.socketPath), { recursive: true, mode: 0o700 });

    if (fs.existsSync(this.socketPath)) {
      const existing = await probeDaemonHealth(this.socketPath, 700);
      if (existing) throw new DaemonAlreadyRunningError(this.socketPath);
      // Stale socket left behind by a crashed daemon.
      try {
        fs.unlinkSync(this.socketPath);
      } catch (err) {
        this.log('warn', 'failed to remove stale socket', { socketPath: this.socketPath, error: String(err) });
      }
    }

    const server = http.createServer((req, res) => {
      void this.handleRequest(req, res)
        .catch((err) => {
          this.log('error', 'unhandled request error', { error: err instanceof Error ? err.stack : String(err) });
          sendError(res, err);
        })
        .catch(() => {
          /* response already destroyed */
        });
    });
    this.server = server;

    await new Promise<void>((resolve, reject) => {
      const onError = (err: NodeJS.ErrnoException) => {
        server.off('listening', onListening);
        reject(err);
      };
      const onListening = () => {
        server.off('error', onError);
        resolve();
      };
      server.once('error', onError);
      server.once('listening', onListening);
      server.listen(this.socketPath);
    }).catch(async (err: NodeJS.ErrnoException) => {
      this.server = null;
      if (err.code === 'EADDRINUSE') {
        const existing = await probeDaemonHealth(this.socketPath, 700);
        if (existing) throw new DaemonAlreadyRunningError(this.socketPath);
      }
      throw new ParadeskError(ErrorCodes.INTERNAL_ERROR, `paradeskd failed to listen on ${this.socketPath}: ${err.message}`, {
        code: err.code,
      });
    });

    this.listening = true;
    try {
      fs.chmodSync(this.socketPath, 0o600);
    } catch {
      /* best effort */
    }

    this.ttlTimer = setInterval(() => {
      void this.sweepExpired();
    }, this.ttlSweepIntervalMs);
    this.ttlTimer.unref?.();
    this.log('info', 'paradeskd listening', { socketPath: this.socketPath, version: this.version, pid: process.pid });
  }

  private async sweepExpired(): Promise<void> {
    if (this.closing) return;
    try {
      const expired = await this.cdp.sweepExpired();
      if (expired.length > 0) {
        this.log('info', 'expired browser sessions reclaimed', { count: expired.length });
      }
    } catch (err) {
      this.log('warn', 'TTL sweep failed', { error: err instanceof Error ? err.message : String(err) });
    }
  }

  async stop(reason = 'shutdown'): Promise<void> {
    if (this.closing) return;
    this.closing = true;
    if (this.ttlTimer) {
      clearInterval(this.ttlTimer);
      this.ttlTimer = null;
    }
    const server = this.server;
    this.server = null;
    this.listening = false;

    const closeServer = new Promise<void>((resolve) => {
      if (!server) {
        resolve();
        return;
      }
      server.close(() => resolve());
      server.closeAllConnections?.();
    });

    const closeNative = async (): Promise<void> => {
      const bridge = this.native as unknown as { close?: () => Promise<void> };
      if (typeof bridge.close === 'function') await bridge.close();
    };
    const [closeResult, , nativeCloseResult] = await Promise.allSettled([
      this.cdp.closeAll(reason),
      closeServer,
      closeNative(),
    ]);
    if (closeResult.status === 'rejected') {
      this.log('warn', 'failed to close all browser sessions', { error: String(closeResult.reason) });
    }
    if (nativeCloseResult.status === 'rejected') {
      this.log('warn', 'failed to close native bridge', { error: String(nativeCloseResult.reason) });
    }
    try {
      if (fs.existsSync(this.socketPath)) fs.unlinkSync(this.socketPath);
    } catch {
      /* best effort */
    }
    this.activeOperations.clear();
    this.log('info', 'paradeskd stopped', { reason });
  }

  // -------------------------------------------------------------------------
  // Active operation telemetry
  // -------------------------------------------------------------------------

  private beginOp(op: Omit<ActiveOperation, 'id' | 'startedAt'>): string {
    const id = `op-${++this.opSeq}`;
    this.activeOperations.set(id, { ...op, id, startedAt: Date.now() });
    return id;
  }

  private endOp(id: string): void {
    this.activeOperations.delete(id);
  }

  // -------------------------------------------------------------------------
  // Read-only status
  // -------------------------------------------------------------------------

  private async getCdpProbe(): Promise<CdpProbeResult> {
    const now = Date.now();
    if (this.cdpProbeCache && now - this.cdpProbeCache.at < CDP_PROBE_CACHE_MS) return this.cdpProbeCache.result;
    const result = await probeCdp(this.defaultCdpUrl, 1000);
    this.cdpProbeCache = { at: Date.now(), result };
    return result;
  }

  private async getNativePermissions(): Promise<NativePermissions | undefined> {
    if (!this.native.isAvailable()) return undefined;
    const now = Date.now();
    if (this.permissionsCache && now - this.permissionsCache.at < PERMISSIONS_CACHE_MS) return this.permissionsCache.value;
    try {
      const value = await this.native.permissions({ timeoutMs: 5000 });
      this.permissionsCache = { at: Date.now(), value };
      return value;
    } catch (err) {
      this.log('warn', 'native permissions probe failed', { error: err instanceof Error ? err.message : String(err) });
      this.permissionsCache = { at: Date.now(), value: undefined };
      return undefined;
    }
  }

  async buildStatus(): Promise<DaemonStatus> {
    const [cdpProbe, permissions] = await Promise.all([this.getCdpProbe(), this.getNativePermissions()]);
    const sessions = this.cdp.listSessions();
    return {
      ok: true,
      version: this.version,
      pid: process.pid,
      startedAt: this.startedAt,
      uptimeMs: Date.now() - this.startedAt,
      socketPath: this.socketPath,
      defaultCdpUrl: this.defaultCdpUrl,
      cdpProbe,
      sessions,
      activeOperations: [...this.activeOperations.values()],
      locks: {
        windows: this.locks.windowInfos(),
        windowStats: this.locks.getWindowStats(),
        microSlice: this.locks.getMicroSliceStats(),
      },
      native: {
        binaryPath: this.native.binaryPath,
        built: this.native.isAvailable(),
        ...(permissions ? { permissions } : {}),
      },
      counts: {
        sessions: sessions.length,
        activeOperations: this.activeOperations.size,
        ownedTabs: this.cdp.ownedCount,
      },
    };
  }

  // -------------------------------------------------------------------------
  // HTTP routing
  // -------------------------------------------------------------------------

  private async handleRequest(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const method = (req.method ?? 'GET').toUpperCase();
    let pathname: string;
    try {
      const url = new URL(req.url ?? '/', 'http://localhost');
      pathname = url.pathname;
    } catch {
      sendError(res, new ParadeskError(ErrorCodes.INVALID_REQUEST, 'Malformed request URL'));
      return;
    }

    try {
      if (method === 'GET' && pathname === '/health') {
        const payload: HealthResponse = {
          ok: true,
          service: 'paradeskd',
          version: this.version,
          pid: process.pid,
          startedAt: this.startedAt,
          uptimeMs: Date.now() - this.startedAt,
          socketPath: this.socketPath,
        };
        sendJson(res, 200, payload);
        return;
      }

      if (method === 'GET' && pathname === '/status') {
        sendJson(res, 200, await this.buildStatus());
        return;
      }

      if (pathname === '/sessions') {
        if (method === 'GET') {
          sendJson(res, 200, { ok: true, sessions: this.cdp.listSessions() });
          return;
        }
        if (method === 'POST') {
          const body = (await readJsonBody(req)) as OpenBrowserSessionRequest | undefined;
          if (!body || typeof body !== 'object') {
            throw new ParadeskError(ErrorCodes.INVALID_REQUEST, 'POST /sessions requires a JSON object body');
          }
          const opId = this.beginOp({ kind: 'browser', action: 'open', detail: body.workerId });
          try {
            const info = await this.cdp.openSession(body);
            sendJson(res, 201, info);
          } finally {
            this.endOp(opId);
          }
          return;
        }
        sendJson(res, 405, { ok: false, error: { code: 'invalid_request', message: `Method ${method} not allowed for ${pathname}` } });
        return;
      }

      if (pathname === '/native/exec') {
        if (method !== 'POST') {
          sendJson(res, 405, { ok: false, error: { code: 'invalid_request', message: `Method ${method} not allowed for ${pathname}` } });
          return;
        }
        const body = (await readJsonBody(req)) as NativeExecRequest | undefined;
        if (!body || typeof body !== 'object' || typeof body.command !== 'string') {
          throw new ParadeskError(ErrorCodes.INVALID_REQUEST, 'POST /native/exec requires { command, args? }');
        }
        await this.handleNativeExec(body, res);
        return;
      }

      if (pathname === '/probe-app') {
        if (method !== 'POST') {
          sendJson(res, 405, { ok: false, error: { code: 'invalid_request', message: `Method ${method} not allowed for ${pathname}` } });
          return;
        }
        const body = (await readJsonBody(req)) as { app?: unknown; pid?: unknown } | undefined;
        if (!body || typeof body !== 'object' || (typeof body.app !== 'string' && typeof body.pid !== 'number')) {
          throw new ParadeskError(ErrorCodes.INVALID_REQUEST, 'POST /probe-app requires { app, pid? }');
        }
        const appQuery = typeof body.app === 'string' ? body.app : '';
        const pid = typeof body.pid === 'number' && Number.isInteger(body.pid) ? body.pid : undefined;
        if (pid !== undefined && pid <= 0) {
          throw new ParadeskError(ErrorCodes.INVALID_REQUEST, '`pid` must be a positive integer');
        }
        if (!appQuery && pid === undefined) {
          throw new ParadeskError(ErrorCodes.INVALID_REQUEST, 'probe-app requires app or pid');
        }
        const opId = this.beginOp({ kind: 'native', action: 'probe-app', detail: appQuery || `pid:${pid}` });
        try {
          const result: ProbeAppResult = await probeApp({ app: appQuery || String(pid), ...(pid !== undefined ? { pid } : {}) }, this.native);
          sendJson(res, 200, result);
        } finally {
          this.endOp(opId);
        }
        return;
      }

      const actionMatch = pathname.match(/^\/sessions\/([^/]+)\/actions$/);
      if (actionMatch) {
        if (method !== 'POST') {
          sendJson(res, 405, { ok: false, error: { code: 'invalid_request', message: `Method ${method} not allowed for ${pathname}` } });
          return;
        }
        const sessionId = decodeSegment(actionMatch[1]);
        const body = (await readJsonBody(req)) as BrowserAction | undefined;
        const actionName = body && typeof body === 'object' && typeof (body as { action?: unknown }).action === 'string'
          ? String((body as { action?: unknown }).action)
          : 'unknown';
        const opId = this.beginOp({ kind: 'browser', action: `browser:${actionName}`, sessionId });
        try {
          if (!body || typeof body !== 'object') {
            throw new ParadeskError(ErrorCodes.INVALID_REQUEST, 'Browser action body must be a JSON object');
          }
          const result = await this.cdp.act(sessionId, body);
          sendJson(res, 200, result);
        } finally {
          this.endOp(opId);
        }
        return;
      }

      const heartbeatMatch = pathname.match(/^\/sessions\/([^/]+)\/heartbeat$/);
      if (heartbeatMatch) {
        if (method !== 'POST') {
          sendJson(res, 405, { ok: false, error: { code: 'invalid_request', message: `Method ${method} not allowed for ${pathname}` } });
          return;
        }
        const sessionId = decodeSegment(heartbeatMatch[1]);
        const body = (await readJsonBody(req)) as { ttlMs?: number } | undefined;
        const info = await this.cdp.heartbeat(sessionId, body?.ttlMs);
        sendJson(res, 200, info);
        return;
      }

      const sessionMatch = pathname.match(/^\/sessions\/([^/]+)$/);
      if (sessionMatch) {
        const sessionId = decodeSegment(sessionMatch[1]);
        if (method === 'GET') {
          const info = this.cdp.getSession(sessionId);
          if (!info) {
            throw new ParadeskError(ErrorCodes.UNKNOWN_SESSION, `Unknown browser session ${sessionId}`);
          }
          sendJson(res, 200, info);
          return;
        }
        if (method === 'DELETE') {
          const opId = this.beginOp({ kind: 'browser', action: 'close', sessionId });
          try {
            const result = await this.cdp.closeSession(sessionId);
            sendJson(res, 200, result);
          } finally {
            this.endOp(opId);
          }
          return;
        }
        sendJson(res, 405, { ok: false, error: { code: 'invalid_request', message: `Method ${method} not allowed for ${pathname}` } });
        return;
      }

      throw new ParadeskError(ErrorCodes.NOT_FOUND, `No such endpoint: ${method} ${pathname}`);
    } catch (err) {
      sendError(res, err);
    }
  }

  private async handleNativeExec(body: NativeExecRequest, res: http.ServerResponse): Promise<void> {
    const requestStart = performance.now();
    const command = body.command;
    const args: Record<string, unknown> = body.args && typeof body.args === 'object' ? body.args : {};

    // Validate command/args before touching any lock so invalid requests fail fast and structured.
    nativeArgsToCliFlags(command, args);

    const isRead = NATIVE_READ_COMMANDS.has(command as NativeCommand);
    const isWrite = NATIVE_WRITE_COMMANDS.has(command as NativeCommand);
    const isAtomic = NATIVE_ATOMIC_COMMANDS.has(command as NativeCommand);

    const pid = typeof args.pid === 'number' && Number.isInteger(args.pid) ? args.pid : undefined;
    const windowId = typeof args.windowId === 'number' && Number.isInteger(args.windowId) && args.windowId > 0 ? args.windowId : undefined;
    const lockKey = pid !== undefined && windowId !== undefined ? windowLockKey(pid, windowId) : undefined;

    const opId = this.beginOp({
      kind: 'native',
      action: `native:${command}`,
      windowKey: lockKey,
      detail: lockKey ? `${isRead ? 'read' : isAtomic ? 'atomic' : 'write'}` : undefined,
    });

    try {
      let dispatchMs = 0;
      const invoke = async (): Promise<unknown> => {
        const t0 = performance.now();
        const data = await this.native.dispatch({ command, args });
        dispatchMs = round(performance.now() - t0);
        return data;
      };

      let data: unknown;
      if (isRead) {
        // Read-only native commands (screenshot, tree, windows, ...) never take a write lock.
        data = await invoke();
      } else if (isWrite) {
        data = lockKey ? await this.locks.withWindowLock(lockKey, invoke) : await invoke();
      } else if (isAtomic) {
        const runAtomic = () => this.locks.withMicroSliceLock(invoke, `native:${command}`);
        data = lockKey ? await this.locks.withWindowLock(lockKey, runAtomic) : await runAtomic();
      } else {
        data = await invoke();
      }

      const requestDurationMs = round(performance.now() - requestStart);
      sendJson(res, 200, { ok: true, data, durationMs: dispatchMs, requestDurationMs });
    } finally {
      this.endOp(opId);
    }
  }
}

function decodeSegment(segment: string): string {
  try {
    return decodeURIComponent(segment);
  } catch {
    throw new ParadeskError(ErrorCodes.INVALID_REQUEST, `Malformed URL path segment: ${segment}`);
  }
}

export function createDaemon(options: DaemonServerOptions = {}): ParadeskDaemon {
  return new ParadeskDaemon(options);
}
