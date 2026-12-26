import WebSocket from 'ws';
import { ErrorCodes, ParadeskError } from '../../errors.js';
import type { CdpProbeResult } from '../../types.js';

export interface CdpEvent {
  method: string;
  params: Record<string, unknown>;
  sessionId?: string;
  /** Monotonic receive time (ms since epoch). */
  receivedAt: number;
}

interface PendingCommand {
  id: number;
  method: string;
  sessionId?: string;
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
}

export interface CdpClientOptions {
  connectTimeoutMs?: number;
  commandTimeoutMs?: number;
}

export function normalizeCdpUrl(cdpUrl: string): string {
  return cdpUrl.trim().replace(/\/+$/, '');
}

/** Probe `GET /json/version` for connectivity and browser metadata. */
export async function probeCdp(cdpUrl: string, timeoutMs = 1500): Promise<CdpProbeResult> {
  const base = normalizeCdpUrl(cdpUrl);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  timer.unref?.();
  try {
    const res = await fetch(`${base}/json/version`, { signal: controller.signal });
    if (!res.ok) {
      return { ok: false, cdpUrl: base, error: `HTTP ${res.status} from /json/version` };
    }
    const body = (await res.json()) as { Browser?: string; webSocketDebuggerUrl?: string };
    if (!body.webSocketDebuggerUrl) {
      return { ok: false, cdpUrl: base, error: '/json/version did not include webSocketDebuggerUrl' };
    }
    return { ok: true, cdpUrl: base, browser: body.Browser, webSocketDebuggerUrl: body.webSocketDebuggerUrl };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return { ok: false, cdpUrl: base, error: message };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Browser-level Chrome DevTools Protocol client.
 *
 * - Multiplexes concurrent commands by numeric id.
 * - Uses flat session mode: commands carry `sessionId` in the JSON envelope.
 * - Emits page/target events to subscribers.
 */
export class CdpClient {
  private readonly ws: WebSocket;
  private readonly commandTimeoutMs: number;
  private nextId = 1;
  private readonly pending = new Map<number, PendingCommand>();
  private readonly eventListeners = new Set<(ev: CdpEvent) => void>();
  private readonly closeListeners = new Set<(reason: string) => void>();
  private closed = false;
  private closeReason = '';
  readonly webSocketUrl: string;

  private constructor(ws: WebSocket, webSocketUrl: string, opts: CdpClientOptions) {
    this.ws = ws;
    this.webSocketUrl = webSocketUrl;
    this.commandTimeoutMs = opts.commandTimeoutMs ?? 30_000;
    ws.on('message', (data) => this.handleMessage(data));
    ws.on('close', (code, reason) => this.handleClose(`socket closed (${code}${reason.length ? `: ${reason.toString()}` : ''})`));
    ws.on('error', (err) => {
      // A transport error is always followed by close; record it for pending commands.
      this.closeReason = err.message;
    });
  }

  static async connect(cdpUrl: string, opts: CdpClientOptions = {}): Promise<CdpClient> {
    const probe = await probeCdp(cdpUrl, opts.connectTimeoutMs ?? 2000);
    if (!probe.ok || !probe.webSocketDebuggerUrl) {
      throw new ParadeskError(
        ErrorCodes.CDP_UNAVAILABLE,
        `Chrome DevTools endpoint is not reachable at ${normalizeCdpUrl(cdpUrl)}: ${probe.error ?? 'unknown error'}`,
        { cdpUrl: normalizeCdpUrl(cdpUrl) },
      );
    }
    const ws = new WebSocket(probe.webSocketDebuggerUrl, {
      perMessageDeflate: false,
      maxPayload: 256 * 1024 * 1024,
    });
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        ws.terminate();
        reject(new ParadeskError(ErrorCodes.TIMEOUT, `Timed out connecting to CDP websocket ${probe.webSocketDebuggerUrl}`));
      }, opts.connectTimeoutMs ?? 3000);
      timer.unref?.();
      const onOpen = () => {
        clearTimeout(timer);
        ws.off('error', onError);
        resolve();
      };
      const onError = (err: Error) => {
        clearTimeout(timer);
        ws.off('open', onOpen);
        reject(new ParadeskError(ErrorCodes.CDP_UNAVAILABLE, `Failed to connect to CDP websocket: ${err.message}`, { cdpUrl: normalizeCdpUrl(cdpUrl) }));
      };
      ws.once('open', onOpen);
      ws.once('error', onError);
    });
    return new CdpClient(ws, probe.webSocketDebuggerUrl, opts);
  }

  get isConnected(): boolean {
    return !this.closed && this.ws.readyState === WebSocket.OPEN;
  }

  onEvent(listener: (ev: CdpEvent) => void): () => void {
    this.eventListeners.add(listener);
    return () => this.eventListeners.delete(listener);
  }

  onClose(listener: (reason: string) => void): () => void {
    if (this.closed) {
      listener(this.closeReason || 'closed');
      return () => {};
    }
    this.closeListeners.add(listener);
    return () => this.closeListeners.delete(listener);
  }

  /** Send a CDP command. Page-level commands must pass the flat `sessionId`. */
  send<T = unknown>(
    method: string,
    params: Record<string, unknown> = {},
    sessionId?: string,
    timeoutMs?: number,
  ): Promise<T> {
    if (this.closed || this.ws.readyState !== WebSocket.OPEN) {
      return Promise.reject(new ParadeskError(ErrorCodes.CDP_DISCONNECTED, `CDP connection is closed (${this.closeReason || 'not open'}); cannot send ${method}`));
    }
    const id = this.nextId++;
    const envelope: Record<string, unknown> = { id, method, params };
    if (sessionId) envelope.sessionId = sessionId;
    const effectiveTimeout = timeoutMs ?? this.commandTimeoutMs;

    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new ParadeskError(ErrorCodes.TIMEOUT, `CDP command ${method} timed out after ${effectiveTimeout}ms`, { method, sessionId }));
      }, effectiveTimeout);
      timer.unref?.();
      this.pending.set(id, {
        id,
        method,
        sessionId,
        resolve: resolve as (value: unknown) => void,
        reject,
        timer,
      });
      try {
        this.ws.send(JSON.stringify(envelope), (err) => {
          if (err) {
            const pending = this.pending.get(id);
            if (pending) {
              this.pending.delete(id);
              clearTimeout(pending.timer);
              pending.reject(new ParadeskError(ErrorCodes.CDP_DISCONNECTED, `Failed to send ${method}: ${err.message}`));
            }
          }
        });
      } catch (err) {
        this.pending.delete(id);
        clearTimeout(timer);
        reject(new ParadeskError(ErrorCodes.CDP_DISCONNECTED, `Failed to send ${method}: ${err instanceof Error ? err.message : String(err)}`));
      }
    });
  }

  /** Wait for the first event matching the predicate (registered atomically before awaiting). */
  waitForEvent(
    predicate: (ev: CdpEvent) => boolean,
    timeoutMs: number,
    label = 'CDP event',
  ): { promise: Promise<CdpEvent>; cancel: () => void } {
    let unsubscribe: (() => void) | null = null;
    let timer: NodeJS.Timeout | null = null;
    let settled = false;
    const cleanup = () => {
      if (timer) clearTimeout(timer);
      if (unsubscribe) unsubscribe();
    };
    const promise = new Promise<CdpEvent>((resolve, reject) => {
      timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(new ParadeskError(ErrorCodes.TIMEOUT, `Timed out waiting for ${label} after ${timeoutMs}ms`));
      }, timeoutMs);
      timer.unref?.();
      unsubscribe = this.onEvent((ev) => {
        if (settled) return;
        let matches = false;
        try {
          matches = predicate(ev);
        } catch {
          matches = false;
        }
        if (matches) {
          settled = true;
          cleanup();
          resolve(ev);
        }
      });
    });
    return {
      promise,
      cancel: () => {
        if (settled) return;
        settled = true;
        cleanup();
      },
    };
  }

  /** Close the websocket; pending commands are rejected with `cdp_disconnected`. */
  close(): void {
    if (this.closed) return;
    try {
      this.ws.close();
    } catch {
      // ignore
    }
    this.handleClose('client closed');
    try {
      this.ws.terminate();
    } catch {
      // ignore
    }
  }

  private handleMessage(raw: WebSocket.RawData): void {
    let text: string;
    if (typeof raw === 'string') text = raw;
    else if (Array.isArray(raw)) text = Buffer.concat(raw).toString('utf8');
    else if (raw instanceof ArrayBuffer) text = Buffer.from(raw).toString('utf8');
    else text = raw.toString('utf8');

    let msg: Record<string, unknown>;
    try {
      msg = JSON.parse(text) as Record<string, unknown>;
    } catch {
      return;
    }

    if (typeof msg.id === 'number') {
      const pending = this.pending.get(msg.id);
      if (!pending) return;
      this.pending.delete(msg.id);
      clearTimeout(pending.timer);
      if (msg.error && typeof msg.error === 'object') {
        const errObj = msg.error as { code?: number; message?: string; data?: unknown };
        pending.reject(
          new ParadeskError(
            ErrorCodes.CDP_ERROR,
            `${pending.method} failed: ${errObj.message ?? 'unknown CDP error'}`,
            {
              method: pending.method,
              cdpCode: errObj.code,
              cdpData: errObj.data,
              ...(pending.sessionId ? { cdpSessionId: pending.sessionId } : {}),
            },
            502,
          ),
        );
      } else {
        pending.resolve(msg.result ?? {});
      }
      return;
    }

    if (typeof msg.method === 'string') {
      const ev: CdpEvent = {
        method: msg.method,
        params: (msg.params as Record<string, unknown>) ?? {},
        sessionId: typeof msg.sessionId === 'string' ? msg.sessionId : undefined,
        receivedAt: Date.now(),
      };
      for (const listener of [...this.eventListeners]) {
        try {
          listener(ev);
        } catch {
          // listener failures must not break the transport
        }
      }
    }
  }

  private handleClose(reason: string): void {
    if (this.closed) return;
    this.closed = true;
    if (!this.closeReason) this.closeReason = reason;
    const err = new ParadeskError(ErrorCodes.CDP_DISCONNECTED, `CDP connection closed: ${this.closeReason}`);
    for (const [id, pending] of this.pending) {
      clearTimeout(pending.timer);
      pending.reject(err);
      this.pending.delete(id);
    }
    for (const listener of [...this.closeListeners]) {
      try {
        listener(this.closeReason);
      } catch {
        // ignore
      }
    }
    this.closeListeners.clear();
    this.eventListeners.clear();
  }
}
