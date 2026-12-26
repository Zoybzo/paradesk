import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ErrorCodes, ParadeskError } from '../errors.js';
import {
  DEFAULT_CDP_URL,
  type BrowserAction,
  type BrowserActionResult,
  type BrowserSessionInfo,
  type DaemonStatus,
  type HealthResponse,
  type NativeExecRequest,
  type OpenBrowserSessionRequest,
  type ProbeAppResult,
} from '../types.js';

export function defaultSocketPath(): string {
  const fromEnv = process.env.PARADESK_SOCKET;
  if (fromEnv && fromEnv.trim().length > 0) return fromEnv.trim();
  return path.join(os.homedir(), '.paradesk', 'paradesk.sock');
}

export function defaultCdpUrl(): string {
  const fromEnv = process.env.PARADESK_CDP_URL;
  if (fromEnv && fromEnv.trim().length > 0) return fromEnv.trim();
  return DEFAULT_CDP_URL;
}

export interface DaemonClientOptions {
  socketPath?: string;
  cdpUrl?: string;
  timeoutMs?: number;
  /** Disable spawning the daemon automatically (used for liveness probes). */
  autoStart?: boolean;
}

export interface CloseBrowserResult {
  sessionId: string;
  targetId: string;
  closed: boolean;
  closeError?: string;
}

export interface NativeExecEnvelope<T = unknown> {
  ok: true;
  data: T;
  durationMs: number;
  requestDurationMs?: number;
}

const MODULE_DIR = path.dirname(fileURLToPath(import.meta.url));
const DAEMON_START_TIMEOUT_MS = 8000;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function locateDaemonEntry(): string[] {
  // When compiled: dist/daemon/client.js -> sibling index.js.
  const jsEntry = path.join(MODULE_DIR, 'index.js');
  if (fs.existsSync(jsEntry)) return [jsEntry];
  // When running TypeScript directly via tsx: src/daemon/client.ts -> sibling index.ts.
  const tsEntry = path.join(MODULE_DIR, 'index.ts');
  if (fs.existsSync(tsEntry)) return ['--import', 'tsx', tsEntry];
  return [jsEntry];
}

/**
 * Minimal HTTP-over-Unix-domain-socket client for paradeskd.
 * Uses node:http directly so it works on every Node version without extra dispatchers.
 */
export class DaemonClient {
  readonly socketPath: string;
  readonly cdpUrl: string;
  readonly timeoutMs: number;
  readonly autoStart: boolean;

  constructor(options: DaemonClientOptions = {}) {
    this.socketPath = options.socketPath ?? defaultSocketPath();
    this.cdpUrl = options.cdpUrl ?? defaultCdpUrl();
    this.timeoutMs = options.timeoutMs ?? 60_000;
    this.autoStart = options.autoStart ?? true;
  }

  // -------------------------------------------------------------------------
  // Low-level transport
  // -------------------------------------------------------------------------

  private requestRaw(
    method: string,
    urlPath: string,
    body?: unknown,
    timeoutMs = this.timeoutMs,
  ): Promise<{ status: number; json: any }> {
    const payload = body === undefined ? undefined : Buffer.from(JSON.stringify(body), 'utf8');
    return new Promise((resolve, reject) => {
      let settled = false;
      const req = http.request(
        {
          socketPath: this.socketPath,
          method,
          path: urlPath,
          headers: {
            host: 'localhost',
            accept: 'application/json',
            ...(payload
              ? { 'content-type': 'application/json', 'content-length': String(payload.length) }
              : {}),
          },
        },
        (res) => {
          const chunks: Buffer[] = [];
          res.on('data', (chunk: Buffer) => chunks.push(chunk));
          res.on('end', () => {
            if (settled) return;
            settled = true;
            const text = Buffer.concat(chunks).toString('utf8');
            let json: any;
            try {
              json = text.length > 0 ? JSON.parse(text) : {};
            } catch {
              settled = true;
              reject(
                new ParadeskError(
                  ErrorCodes.DAEMON_UNAVAILABLE,
                  `paradeskd returned non-JSON response (HTTP ${res.statusCode}) for ${method} ${urlPath}: ${text.slice(0, 300)}`,
                ),
              );
              return;
            }
            resolve({ status: res.statusCode ?? 0, json });
          });
        },
      );
      req.setTimeout(timeoutMs, () => {
        if (settled) return;
        settled = true;
        req.destroy(new Error(`timeout after ${timeoutMs}ms`));
        reject(
          new ParadeskError(ErrorCodes.TIMEOUT, `paradeskd request ${method} ${urlPath} timed out after ${timeoutMs}ms`, {
            socketPath: this.socketPath,
            timeoutMs,
          }),
        );
      });
      req.on('error', (err: NodeJS.ErrnoException) => {
        if (settled) return;
        settled = true;
        reject(
          new ParadeskError(
            ErrorCodes.DAEMON_UNAVAILABLE,
            `Cannot reach paradeskd at ${this.socketPath}: ${err.message}. Run \`paradesk daemon start\` or check the daemon log.`,
            { socketPath: this.socketPath, cause: err.code ?? err.message },
          ),
        );
      });
      if (payload) req.write(payload);
      req.end();
    });
  }

  private async request<T>(method: string, urlPath: string, body?: unknown, timeoutMs = this.timeoutMs): Promise<T> {
    const { status, json } = await this.requestRaw(method, urlPath, body, timeoutMs);
    if (status >= 200 && status < 300) return json as T;
    const errShape = json && typeof json === 'object' && json.error ? json.error : undefined;
    if (errShape && typeof errShape.code === 'string') {
      throw new ParadeskError(
        errShape.code,
        typeof errShape.message === 'string' ? errShape.message : `HTTP ${status}`,
        errShape.details,
        status,
      );
    }
    throw new ParadeskError(ErrorCodes.INTERNAL_ERROR, `paradeskd HTTP ${status} for ${method} ${urlPath}`, { response: json }, status);
  }

  // -------------------------------------------------------------------------
  // Daemon lifecycle
  // -------------------------------------------------------------------------

  async health(timeoutMs = 800): Promise<HealthResponse> {
    return this.request<HealthResponse>('GET', '/health', undefined, timeoutMs);
  }

  async isAlive(timeoutMs = 500): Promise<boolean> {
    try {
      const res = await this.health(timeoutMs);
      return res?.ok === true && res.service === 'paradeskd';
    } catch {
      return false;
    }
  }

  /** Ensure a daemon is listening on this socket, spawning a detached daemon if needed. */
  async ensureDaemon(): Promise<void> {
    if (await this.isAlive(500)) return;
    if (!this.autoStart) {
      throw new ParadeskError(ErrorCodes.DAEMON_UNAVAILABLE, `paradeskd is not running at ${this.socketPath}`);
    }
    try {
      fs.mkdirSync(path.dirname(this.socketPath), { recursive: true, mode: 0o700 });
    } catch {
      /* let spawn surface the real error */
    }
    const daemonArgs = locateDaemonEntry();
    const child = spawn(process.execPath, daemonArgs, {
      detached: true,
      stdio: 'ignore',
      env: {
        ...process.env,
        PARADESK_SOCKET: this.socketPath,
        PARADESK_CDP_URL: this.cdpUrl,
      },
    });
    let earlyExit: { code: number | null; signal: NodeJS.Signals | null } | null = null;
    child.once('exit', (code, signal) => {
      earlyExit = { code, signal };
    });
    child.once('error', () => {
      earlyExit = { code: -1, signal: null };
    });
    child.unref();

    const deadline = Date.now() + DAEMON_START_TIMEOUT_MS;
    while (Date.now() < deadline) {
      if (await this.isAlive(400)) return;
      // Another racing CLI may have started the daemon; an early exit is only fatal if no daemon appears.
      await sleep(80);
    }
    throw new ParadeskError(
      ErrorCodes.DAEMON_UNAVAILABLE,
      `paradeskd did not become ready at ${this.socketPath} within ${DAEMON_START_TIMEOUT_MS}ms` +
        (earlyExit ? ` (daemon exited early: ${JSON.stringify(earlyExit)})` : '') +
        '. Run `node dist/daemon/index.js` in the foreground to inspect startup errors.',
      { socketPath: this.socketPath },
    );
  }

  /** Convenience wrapper: auto-start the daemon, then issue a request. */
  private async withDaemon<T>(fn: () => Promise<T>): Promise<T> {
    await this.ensureDaemon();
    try {
      return await fn();
    } catch (err) {
      if (err instanceof ParadeskError && err.code === ErrorCodes.DAEMON_UNAVAILABLE) {
        // A daemon may have restarted between ensureDaemon and the request; retry once.
        await this.ensureDaemon();
        return fn();
      }
      throw err;
    }
  }

  // -------------------------------------------------------------------------
  // High-level API
  // -------------------------------------------------------------------------

  status(): Promise<DaemonStatus> {
    return this.withDaemon(() => this.request<DaemonStatus>('GET', '/status'));
  }

  openBrowser(req: OpenBrowserSessionRequest): Promise<BrowserSessionInfo> {
    return this.withDaemon(() => this.request<BrowserSessionInfo>('POST', '/sessions', { engine: 'browser', ...req }));
  }

  listSessions(): Promise<BrowserSessionInfo[]> {
    return this.withDaemon(async () => {
      const res = await this.request<{ sessions: BrowserSessionInfo[] }>('GET', '/sessions');
      return res.sessions ?? [];
    });
  }

  getSession(sessionId: string): Promise<BrowserSessionInfo> {
    return this.withDaemon(() => this.request<BrowserSessionInfo>('GET', `/sessions/${encodeURIComponent(sessionId)}`));
  }

  heartbeat(sessionId: string, ttlMs?: number): Promise<BrowserSessionInfo> {
    return this.withDaemon(() =>
      this.request<BrowserSessionInfo>('POST', `/sessions/${encodeURIComponent(sessionId)}/heartbeat`, ttlMs === undefined ? {} : { ttlMs }),
    );
  }

  browserAction(sessionId: string, action: BrowserAction): Promise<BrowserActionResult> {
    return this.withDaemon(() =>
      this.request<BrowserActionResult>('POST', `/sessions/${encodeURIComponent(sessionId)}/actions`, action),
    );
  }

  closeBrowser(sessionId: string): Promise<CloseBrowserResult> {
    return this.withDaemon(() =>
      this.request<CloseBrowserResult>('DELETE', `/sessions/${encodeURIComponent(sessionId)}`),
    );
  }

  probeApp(req: { app?: string; pid?: number }): Promise<ProbeAppResult> {
    return this.withDaemon(() => this.request<ProbeAppResult>('POST', '/probe-app', req, 25_000));
  }

  async nativeExec<T = unknown>(req: NativeExecRequest, timeoutMs?: number): Promise<T> {
    const envelope = await this.nativeExecEnvelope<T>(req, timeoutMs);
    return envelope.data;
  }

  nativeExecEnvelope<T = unknown>(req: NativeExecRequest, timeoutMs?: number): Promise<NativeExecEnvelope<T>> {
    return this.withDaemon(() =>
      this.request<NativeExecEnvelope<T>>('POST', '/native/exec', req, timeoutMs ?? this.timeoutMs),
    );
  }
}
