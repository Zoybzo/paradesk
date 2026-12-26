import { randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import { performance } from 'node:perf_hooks';
import path from 'node:path';
import { ErrorCodes, ParadeskError, toParadeskError } from '../../errors.js';
import {
  DEFAULT_CDP_URL,
  DEFAULT_TTL_MS,
  type BrowserAction,
  type BrowserActionResult,
  type BrowserSessionInfo,
  type BrowserSnapshot,
  type OpenBrowserSessionRequest,
} from '../../types.js';
import { CdpClient, normalizeCdpUrl, type CdpEvent } from './client.js';

export interface CdpManagerOptions {
  defaultCdpUrl?: string;
  defaultTtlMs?: number;
  commandTimeoutMs?: number;
  /** Notified whenever a session ends: explicit close, TTL expiry, external tab destruction, connection loss. */
  onSessionEnded?: (info: BrowserSessionInfo, reason: string) => void;
}

interface OwnedTarget {
  info: BrowserSessionInfo;
  client: CdpClient;
  unsubscribeEvents: () => void;
  unsubscribeClientClose: () => void;
  pendingReinjections: Set<Promise<void>>;
  warnings: string[];
}

const DEFAULT_ACTION_TIMEOUT_MS = 20_000;
const CLOSE_TARGET_TIMEOUT_MS = 5_000;

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

const SNAPSHOT_EXPRESSION = `(() => {
  const isVisible = (el) => {
    const r = el.getBoundingClientRect();
    if (r.width <= 0 || r.height <= 0) return false;
    const s = getComputedStyle(el);
    return s.visibility !== 'hidden' && s.display !== 'none';
  };
  const selector = 'a,button,input,textarea,select,[role="button"],[contenteditable="true"]';
  const all = Array.from(document.querySelectorAll(selector));
  const els = all.slice(0, 200);
  const round = (n) => Math.round(n * 100) / 100;
  const interactive = els.map((el) => {
    const r = el.getBoundingClientRect();
    const out = {
      tag: el.tagName.toLowerCase(),
      visible: isVisible(el),
      rect: { x: round(r.x), y: round(r.y), width: round(r.width), height: round(r.height) }
    };
    if (el.id) out.id = el.id;
    const name = el.getAttribute('name'); if (name) out.name = name;
    const type = el.getAttribute('type'); if (type) out.type = type;
    const role = el.getAttribute('role'); if (role) out.role = role;
    const text = ((el.innerText || el.textContent || '') + '').trim().slice(0, 120); if (text) out.text = text;
    if (typeof el.value === 'string' && el.value.length > 0) out.value = el.value.slice(0, 200);
    const placeholder = el.getAttribute('placeholder'); if (placeholder) out.placeholder = placeholder;
    const href = el.getAttribute('href'); if (href) out.href = el.href || href;
    const ariaLabel = el.getAttribute('aria-label'); if (ariaLabel) out.ariaLabel = ariaLabel;
    return out;
  });
  const counters = {};
  const c = window.__paradeskCounters;
  if (c && typeof c === 'object') {
    for (const k of Object.keys(c)) { if (typeof c[k] === 'number') counters[k] = c[k]; }
  }
  const bodyText = (document.body && document.body.innerText) || '';
  const out = {
    title: document.title,
    url: location.href,
    readyState: document.readyState,
    hasFocus: document.hasFocus(),
    visibilityState: document.visibilityState,
    text: bodyText.slice(0, 4000),
    textLength: bodyText.length,
    interactive,
    interactiveTotal: all.length,
    interactiveTruncated: all.length > els.length
  };
  if (Object.keys(counters).length > 0) out.counters = counters;
  return out;
})()`;

/**
 * Engine A: Chrome / Electron CDP multi-tab engine.
 *
 * Safety boundary: every target is created by this manager, recorded in `ownedTargets`,
 * and only its dedicated flat CDP session (`info.cdpSessionId`) is ever addressed.
 * Non-owned tabs are never navigated, scripted, focused or closed.
 */
export class CdpSessionManager {
  private readonly defaultCdpUrl: string;
  private readonly defaultTtlMs: number;
  private readonly commandTimeoutMs: number;
  private readonly onSessionEnded?: (info: BrowserSessionInfo, reason: string) => void;
  private readonly clients = new Map<string, CdpClient>();
  private readonly ownedTargets = new Map<string, OwnedTarget>();
  private readonly targetIndex = new Map<string, string>();

  constructor(options: CdpManagerOptions = {}) {
    this.defaultCdpUrl = normalizeCdpUrl(options.defaultCdpUrl ?? DEFAULT_CDP_URL);
    this.defaultTtlMs = options.defaultTtlMs ?? DEFAULT_TTL_MS;
    this.commandTimeoutMs = options.commandTimeoutMs ?? 30_000;
    this.onSessionEnded = options.onSessionEnded;
  }

  // -------------------------------------------------------------------------
  // Read-only introspection
  // -------------------------------------------------------------------------

  listSessions(): BrowserSessionInfo[] {
    return [...this.ownedTargets.values()].map((owned) => this.publicInfo(owned));
  }

  getSession(sessionId: string): BrowserSessionInfo | null {
    const owned = this.ownedTargets.get(sessionId);
    return owned ? this.publicInfo(owned) : null;
  }

  hasSession(sessionId: string): boolean {
    return this.ownedTargets.has(sessionId);
  }

  /** Target ids owned by this daemon (created by us, tracked for cleanup). */
  getOwnedTargetIds(): string[] {
    return [...this.targetIndex.keys()];
  }

  isTargetOwned(targetId: string): boolean {
    return this.targetIndex.has(targetId);
  }

  get ownedCount(): number {
    return this.ownedTargets.size;
  }

  // -------------------------------------------------------------------------
  // Session lifecycle
  // -------------------------------------------------------------------------

  async openSession(req: OpenBrowserSessionRequest): Promise<BrowserSessionInfo> {
    if (!req || typeof req.workerId !== 'string' || req.workerId.trim() === '') {
      throw new ParadeskError(ErrorCodes.INVALID_REQUEST, 'workerId is required to open a browser session');
    }
    const workerId = req.workerId.trim();
    const cdpUrl = normalizeCdpUrl(req.cdpUrl ?? this.defaultCdpUrl);
    const ttlMs = req.ttlMs ?? this.defaultTtlMs;
    if (typeof ttlMs !== 'number' || !Number.isFinite(ttlMs) || ttlMs <= 0) {
      throw new ParadeskError(ErrorCodes.INVALID_REQUEST, 'ttlMs must be a positive number');
    }
    const initialUrl = typeof req.url === 'string' && req.url.length > 0 ? req.url : 'about:blank';
    const client = await this.getClient(cdpUrl);

    // 1) Create a background tab. If this Chrome build rejects the experimental
    //    `background` parameter, retry with the minimal public parameters (never
    //    activating/focusing the window explicitly).
    let targetId: string;
    let backgroundCreate = true;
    try {
      const created = await client.send<{ targetId?: string }>('Target.createTarget', { url: initialUrl, background: true });
      if (!created.targetId) throw new ParadeskError(ErrorCodes.CDP_ERROR, 'Target.createTarget returned no targetId');
      targetId = created.targetId;
    } catch (err) {
      if (err instanceof ParadeskError && err.code === ErrorCodes.CDP_ERROR) {
        const created = await client.send<{ targetId?: string }>('Target.createTarget', { url: initialUrl });
        if (!created.targetId) throw new ParadeskError(ErrorCodes.CDP_ERROR, 'Target.createTarget (fallback) returned no targetId');
        targetId = created.targetId;
        backgroundCreate = false;
      } else {
        throw err;
      }
    }

    if (this.targetIndex.has(targetId)) {
      // Should be impossible; never adopt an already-owned/foreign target.
      try {
        await client.send('Target.closeTarget', { targetId }, undefined, CLOSE_TARGET_TIMEOUT_MS);
      } catch {
        /* ignore */
      }
      throw new ParadeskError(ErrorCodes.INTERNAL_ERROR, `Target id ${targetId} is already tracked; refusing to adopt it`);
    }

    // 2) Attach with flat session mode; every subsequent page command is scoped
    //    to this dedicated session id.
    let cdpSessionId: string;
    try {
      const attached = await client.send<{ sessionId?: string }>('Target.attachToTarget', { targetId, flatten: true });
      if (!attached.sessionId) throw new ParadeskError(ErrorCodes.CDP_ERROR, 'Target.attachToTarget returned no sessionId');
      cdpSessionId = attached.sessionId;
    } catch (err) {
      // Roll back the tab we just created so failures never leak tabs.
      try {
        await client.send('Target.closeTarget', { targetId }, undefined, CLOSE_TARGET_TIMEOUT_MS);
      } catch {
        /* ignore rollback failure */
      }
      throw err;
    }

    const now = this.now();
    const info: BrowserSessionInfo = {
      sessionId: randomUUID(),
      engine: 'browser',
      workerId,
      cdpUrl,
      targetId,
      cdpSessionId,
      initialUrl,
      createdAt: now,
      updatedAt: now,
      expiresAt: now + ttlMs,
      ttlMs,
      backgroundCreate,
      reinjections: 0,
      actions: 0,
    };
    const owned: OwnedTarget = {
      info,
      client,
      unsubscribeEvents: () => {},
      unsubscribeClientClose: () => {},
      pendingReinjections: new Set(),
      warnings: [],
    };

    this.ownedTargets.set(info.sessionId, owned);
    this.targetIndex.set(targetId, info.sessionId);
    owned.unsubscribeEvents = client.onEvent((ev) => this.handleEvent(owned, ev));
    owned.unsubscribeClientClose = client.onClose((reason) => {
      this.removeOwned(owned, `cdp_connection_closed: ${reason}`);
    });

    try {
      await this.initializeTarget(owned);
    } catch (err) {
      await this.teardownOwned(owned, 'open_failed', true).catch(() => {});
      throw toParadeskError(err);
    }
    return this.publicInfo(owned);
  }

  async heartbeat(sessionId: string, ttlMs?: number): Promise<BrowserSessionInfo> {
    const owned = this.requireOwned(sessionId);
    if (ttlMs !== undefined) {
      if (!Number.isFinite(ttlMs) || ttlMs <= 0) {
        throw new ParadeskError(ErrorCodes.INVALID_REQUEST, 'ttlMs must be a positive number');
      }
      owned.info.ttlMs = ttlMs;
    }
    const now = this.now();
    owned.info.expiresAt = now + owned.info.ttlMs;
    owned.info.updatedAt = now;
    return this.publicInfo(owned);
  }

  /** Close all sessions whose TTL has elapsed. Returns the closed session ids. */
  async sweepExpired(now = this.now()): Promise<string[]> {
    const expired: OwnedTarget[] = [];
    for (const owned of this.ownedTargets.values()) {
      if (now >= owned.info.expiresAt) expired.push(owned);
    }
    const results = await Promise.allSettled(expired.map((owned) => this.teardownOwned(owned, 'ttl_expired', true)));
    return expired
      .filter((_, i) => results[i].status === 'fulfilled')
      .map((owned) => owned.info.sessionId);
  }

  async closeSession(sessionId: string): Promise<{ sessionId: string; targetId: string; closed: boolean; closeError?: string }> {
    const owned = this.ownedTargets.get(sessionId);
    if (!owned) {
      throw new ParadeskError(ErrorCodes.UNKNOWN_SESSION, `Unknown browser session ${sessionId}; Paradesk only closes tabs it created for an active owned session`);
    }
    return this.teardownOwned(owned, 'closed', true);
  }

  /** Close every owned tab and websocket. Safe to call on daemon shutdown. */
  async closeAll(reason = 'shutdown'): Promise<number> {
    const ownedList = [...this.ownedTargets.values()];
    const results = await Promise.allSettled(ownedList.map((owned) => this.teardownOwned(owned, reason, true)));
    for (const client of this.clients.values()) {
      try {
        client.close();
      } catch {
        /* ignore */
      }
    }
    this.clients.clear();
    return results.filter((r) => r.status === 'fulfilled').length;
  }

  /** Close cached websockets without issuing target cleanup (used by tests). */
  disconnectClients(): void {
    for (const client of this.clients.values()) client.close();
    this.clients.clear();
  }

  // -------------------------------------------------------------------------
  // Actions (all scoped to owned sessions)
  // -------------------------------------------------------------------------

  async act(sessionId: string, action: BrowserAction): Promise<BrowserActionResult> {
    const owned = this.requireOwned(sessionId);
    if (!action || typeof action !== 'object' || typeof action.action !== 'string') {
      throw new ParadeskError(ErrorCodes.INVALID_REQUEST, 'action must be an object with an `action` field');
    }
    this.rejectForeignTargetFields(action);

    const { info, client } = owned;
    const now = this.now();
    info.actions += 1;
    info.lastActionAt = now;
    info.updatedAt = now;
    const started = performance.now();
    const base = () => ({
      action: action.action,
      sessionId: info.sessionId,
      targetId: info.targetId,
      durationMs: Math.round((performance.now() - started) * 1000) / 1000,
    });

    switch (action.action) {
      case 'navigate': {
        if (typeof action.url !== 'string' || action.url.trim() === '') {
          throw new ParadeskError(ErrorCodes.INVALID_REQUEST, 'navigate requires a non-empty url');
        }
        const payload = await this.navigate(owned, action.url.trim());
        return { ...base(), ...payload };
      }
      case 'click': {
        const payload = await this.click(owned, action);
        return { ...base(), ...payload };
      }
      case 'type': {
        if (typeof action.text !== 'string') {
          throw new ParadeskError(ErrorCodes.INVALID_REQUEST, 'type requires `text`');
        }
        const payload = await this.typeText(owned, action.text, action.selector);
        return { ...base(), ...payload };
      }
      case 'eval': {
        if (typeof action.expression !== 'string' || action.expression.trim() === '') {
          throw new ParadeskError(ErrorCodes.INVALID_REQUEST, 'eval requires a non-empty expression');
        }
        const { value, type } = await this.evaluateRaw(client, info.cdpSessionId, action.expression);
        return { ...base(), value: value === undefined ? null : value, type };
      }
      case 'snapshot': {
        const snapshot = (await this.evaluate(client, info.cdpSessionId, SNAPSHOT_EXPRESSION)) as BrowserSnapshot;
        info.currentUrl = snapshot.url;
        info.title = snapshot.title;
        return { ...base(), snapshot };
      }
      case 'screenshot': {
        const payload = await this.screenshot(owned, action);
        return { ...base(), ...payload };
      }
      case 'wait': {
        const payload = await this.waitFor(owned, action);
        return { ...base(), ...payload };
      }
      case 'upload-file': {
        const payload = await this.uploadFile(owned, action);
        return { ...base(), ...payload };
      }
      case 'press-key': {
        if (typeof action.key !== 'string' || action.key.trim() === '') {
          throw new ParadeskError(ErrorCodes.INVALID_REQUEST, 'press-key requires a non-empty `key` combo');
        }
        const payload = await this.pressKey(owned, action.key);
        return { ...base(), ...payload };
      }
      default:
        throw new ParadeskError(ErrorCodes.UNSUPPORTED_ACTION, `Unsupported browser action: ${(action as { action?: string }).action}`);
    }
  }

  // -------------------------------------------------------------------------
  // Internal: target setup and event handling
  // -------------------------------------------------------------------------

  private async getClient(cdpUrl: string): Promise<CdpClient> {
    const base = normalizeCdpUrl(cdpUrl);
    const existing = this.clients.get(base);
    if (existing?.isConnected) return existing;
    if (existing) this.clients.delete(base);
    const client = await CdpClient.connect(base, {
      connectTimeoutMs: Math.min(this.commandTimeoutMs, 5000),
      commandTimeoutMs: this.commandTimeoutMs,
    });
    this.clients.set(base, client);
    client.onClose((reason) => {
      if (this.clients.get(base) === client) this.clients.delete(base);
      for (const owned of [...this.ownedTargets.values()]) {
        if (owned.client === client) this.removeOwned(owned, `cdp_connection_closed: ${reason}`);
      }
    });
    return client;
  }

  private async initializeTarget(owned: OwnedTarget): Promise<void> {
    const { client, info } = owned;
    await client.send('Page.enable', {}, info.cdpSessionId);
    await client.send('Runtime.enable', {}, info.cdpSessionId);
    try {
      await client.send('DOM.enable', {}, info.cdpSessionId);
    } catch (err) {
      owned.warnings.push(`DOM.enable failed: ${errorMessage(err)}`);
    }
    await this.injectSafeguards(owned, 'initial');
  }

  /**
   * Enable focus emulation + active page lifecycle so a background tab keeps timers
   * running and stays renderable/screenshot-able without ever calling bringToFront.
   */
  private async injectSafeguards(owned: OwnedTarget, reason: string): Promise<void> {
    const { client, info } = owned;
    const results = await Promise.allSettled([
      client.send('Emulation.setFocusEmulationEnabled', { enabled: true }, info.cdpSessionId, 5000),
      client.send('Page.setWebLifecycleState', { state: 'active' }, info.cdpSessionId, 5000),
    ]);
    const failures: string[] = [];
    if (results[0].status === 'rejected') failures.push(`Emulation.setFocusEmulationEnabled: ${errorMessage(results[0].reason)}`);
    if (results[1].status === 'rejected') failures.push(`Page.setWebLifecycleState: ${errorMessage(results[1].reason)}`);
    if (failures.length === 2) {
      throw new ParadeskError(ErrorCodes.CDP_ERROR, `Failed to inject background safeguards (${reason}): ${failures.join('; ')}`);
    }
    if (failures.length === 1) {
      owned.warnings.push(`safeguard partially failed (${reason}): ${failures[0]}`);
    }
  }

  private triggerReinjection(owned: OwnedTarget): Promise<void> {
    const task = (async () => {
      try {
        await this.injectSafeguards(owned, 'frame_navigated');
        if (this.ownedTargets.get(owned.info.sessionId) === owned) {
          owned.info.reinjections += 1;
          owned.info.updatedAt = this.now();
        }
      } catch (err) {
        owned.warnings.push(`reinjection after frameNavigated failed: ${errorMessage(err)}`);
      }
    })();
    owned.pendingReinjections.add(task);
    void task.finally(() => owned.pendingReinjections.delete(task));
    return task;
  }

  private handleEvent(owned: OwnedTarget, ev: CdpEvent): void {
    const { info } = owned;
    if (ev.method === 'Page.frameNavigated' && ev.sessionId === info.cdpSessionId) {
      const frame = ev.params.frame as { parentId?: string; url?: string } | undefined;
      if (frame && !frame.parentId) {
        if (typeof frame.url === 'string') info.currentUrl = frame.url;
        void this.triggerReinjection(owned);
      }
      return;
    }
    if (ev.method === 'Target.targetDestroyed' || ev.method === 'Target.detachedFromTarget') {
      const targetId = ev.params.targetId;
      if (typeof targetId === 'string' && targetId === info.targetId) {
        // The tab is gone (or detached); drop it without trying to close a foreign target.
        this.removeOwned(owned, ev.method === 'Target.targetDestroyed' ? 'target_destroyed' : 'target_detached');
      }
    }
  }

  private removeOwned(owned: OwnedTarget, reason: string): boolean {
    const current = this.ownedTargets.get(owned.info.sessionId);
    if (current !== owned) return false;
    this.ownedTargets.delete(owned.info.sessionId);
    if (this.targetIndex.get(owned.info.targetId) === owned.info.sessionId) {
      this.targetIndex.delete(owned.info.targetId);
    }
    try {
      owned.unsubscribeEvents();
    } catch {
      /* ignore */
    }
    try {
      owned.unsubscribeClientClose();
    } catch {
      /* ignore */
    }
    try {
      this.onSessionEnded?.(this.publicInfo(owned), reason);
    } catch {
      /* listener failures must not break cleanup */
    }
    return true;
  }

  private async teardownOwned(
    owned: OwnedTarget,
    reason: string,
    closeTarget: boolean,
  ): Promise<{ sessionId: string; targetId: string; closed: boolean; closeError?: string }> {
    const { sessionId, targetId } = owned.info;
    const wasOwned = this.removeOwned(owned, reason);
    let closeError: string | undefined;
    if (closeTarget && wasOwned) {
      try {
        await owned.client.send('Target.closeTarget', { targetId }, undefined, CLOSE_TARGET_TIMEOUT_MS);
      } catch (err) {
        closeError = errorMessage(err);
      }
    }
    return closeError ? { sessionId, targetId, closed: true, closeError } : { sessionId, targetId, closed: true };
  }

  private requireOwned(sessionId: string): OwnedTarget {
    if (typeof sessionId !== 'string' || sessionId.length === 0) {
      throw new ParadeskError(ErrorCodes.INVALID_REQUEST, 'sessionId is required');
    }
    const owned = this.ownedTargets.get(sessionId);
    if (!owned) {
      throw new ParadeskError(
        ErrorCodes.UNKNOWN_SESSION,
        `Session ${sessionId} is not an active Paradesk-owned browser session; refusing to touch any tab that Paradesk did not create for this session`,
      );
    }
    return owned;
  }

  private rejectForeignTargetFields(action: BrowserAction): void {
    const raw = action as Record<string, unknown>;
    for (const key of ['targetId', 'cdpSessionId', 'browserSessionId']) {
      if (raw[key] !== undefined) {
        throw new ParadeskError(
          ErrorCodes.FORBIDDEN_TARGET,
          `Action must not carry \`${key}\`; Paradesk addresses tabs exclusively through its owned session mapping`,
        );
      }
    }
  }

  private publicInfo(owned: OwnedTarget): BrowserSessionInfo {
    const out: BrowserSessionInfo = { ...owned.info };
    if (owned.warnings.length > 0) out.warnings = [...owned.warnings];
    return out;
  }

  private now(): number {
    return Date.now();
  }

  // -------------------------------------------------------------------------
  // Internal: action implementations
  // -------------------------------------------------------------------------

  private async evaluateRaw(
    client: CdpClient,
    cdpSessionId: string,
    expression: string,
    timeoutMs = 10_000,
  ): Promise<{ value: unknown; type: string; description?: string }> {
    const res = await client.send<{
      result?: { type?: string; value?: unknown; description?: string; unserializableValue?: string };
      exceptionDetails?: { text?: string; exception?: { description?: string; value?: unknown } };
    }>(
      'Runtime.evaluate',
      { expression, returnByValue: true, awaitPromise: true, userGesture: false },
      cdpSessionId,
      timeoutMs,
    );
    if (res.exceptionDetails) {
      const desc =
        res.exceptionDetails.exception?.description ??
        res.exceptionDetails.text ??
        'page evaluation threw an exception';
      throw new ParadeskError(ErrorCodes.EVAL_ERROR, `Page evaluation failed: ${desc}`, {
        expression: expression.slice(0, 300),
      });
    }
    const result = res.result ?? {};
    let value = result.value;
    if (value === undefined && result.unserializableValue !== undefined) value = result.unserializableValue;
    return {
      value,
      type: result.type ?? 'undefined',
      ...(result.description ? { description: result.description } : {}),
    };
  }

  private async evaluate(client: CdpClient, cdpSessionId: string, expression: string, timeoutMs = 10_000): Promise<unknown> {
    return (await this.evaluateRaw(client, cdpSessionId, expression, timeoutMs)).value;
  }

  private async navigate(owned: OwnedTarget, url: string): Promise<Record<string, unknown>> {
    const { client, info } = owned;
    const timeoutMs = DEFAULT_ACTION_TIMEOUT_MS;

    // Register the navigation-commit waiter before sending the command.
    const navWaiter = client.waitForEvent(
      (ev) =>
        ev.sessionId === info.cdpSessionId &&
        ev.method === 'Page.frameNavigated' &&
        !(ev.params.frame as { parentId?: string } | undefined)?.parentId,
      timeoutMs,
      'Page.frameNavigated',
    );

    let navResult: { frameId?: string; loaderId?: string; errorText?: string };
    try {
      navResult = await client.send<{ frameId?: string; loaderId?: string; errorText?: string }>(
        'Page.navigate',
        { url },
        info.cdpSessionId,
        timeoutMs,
      );
    } catch (err) {
      navWaiter.cancel();
      throw err;
    }
    if (navResult.errorText) {
      navWaiter.cancel();
      throw new ParadeskError(ErrorCodes.NAVIGATION_FAILED, `Navigation to ${url} failed: ${navResult.errorText}`, {
        url,
        errorText: navResult.errorText,
      });
    }

    // Wait for commit; tolerate same-document navigations that emit no frameNavigated.
    let committed = false;
    try {
      await navWaiter.promise;
      committed = true;
    } catch {
      committed = false;
    }

    // Wait for the new document to reach readyState=complete.
    const deadline = Date.now() + timeoutMs;
    let readyState = 'unknown';
    while (Date.now() < deadline) {
      try {
        const state = await this.evaluate(client, info.cdpSessionId, 'document.readyState', 3000);
        readyState = typeof state === 'string' ? state : 'unknown';
        if (readyState === 'complete' && committed) break;
        if (readyState === 'complete' && !committed && Date.now() > deadline - timeoutMs + 250) break;
      } catch {
        /* context may be swapping while navigating; retry */
      }
      await sleep(50);
    }

    // Make sure the post-navigation safeguards are applied before returning.
    const pending = [...owned.pendingReinjections];
    if (pending.length > 0) await Promise.allSettled(pending);
    const reinjection = this.triggerReinjection(owned);
    await reinjection;

    let finalUrl = url;
    let title = '';
    try {
      const meta = (await this.evaluate(
        client,
        info.cdpSessionId,
        '({ url: location.href, title: document.title })',
        3000,
      )) as { url?: string; title?: string } | undefined;
      if (meta?.url) finalUrl = meta.url;
      if (meta?.title) title = meta.title;
    } catch {
      /* metadata is best-effort */
    }
    info.currentUrl = finalUrl;
    info.title = title;

    return {
      requestedUrl: url,
      url: finalUrl,
      title,
      readyState,
      committed,
      frameId: navResult.frameId,
      loaderId: navResult.loaderId,
      reinjections: info.reinjections,
    };
  }

  private async click(owned: OwnedTarget, action: Extract<BrowserAction, { action: 'click' }>): Promise<Record<string, unknown>> {
    const { client, info } = owned;
    let x: number;
    let y: number;
    let elementInfo: Record<string, unknown> | undefined;

    if (typeof action.selector === 'string' && action.selector.length > 0) {
      const sel = JSON.stringify(action.selector);
      const expression = `(() => {
        const el = document.querySelector(${sel});
        if (!el) return null;
        el.scrollIntoView({ block: 'center', inline: 'center' });
        const r = el.getBoundingClientRect();
        return {
          x: r.left + r.width / 2,
          y: r.top + r.height / 2,
          width: r.width,
          height: r.height,
          tag: el.tagName.toLowerCase(),
          text: ((el.innerText || el.value || el.textContent || '') + '').trim().slice(0, 120)
        };
      })()`;
      const found = (await this.evaluate(client, info.cdpSessionId, expression)) as
        | { x: number; y: number; width: number; height: number; tag: string; text: string }
        | null;
      if (!found || !Number.isFinite(found.x) || !Number.isFinite(found.y)) {
        throw new ParadeskError(ErrorCodes.ELEMENT_NOT_FOUND, `No clickable element matches selector ${action.selector}`, {
          selector: action.selector,
        });
      }
      x = found.x;
      y = found.y;
      elementInfo = found as unknown as Record<string, unknown>;
    } else if (typeof action.x === 'number' && Number.isFinite(action.x) && typeof action.y === 'number' && Number.isFinite(action.y)) {
      x = action.x;
      y = action.y;
    } else {
      throw new ParadeskError(ErrorCodes.INVALID_REQUEST, 'click requires `selector` or numeric `x` and `y`');
    }

    await client.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y, button: 'none', buttons: 0 }, info.cdpSessionId);
    await client.send(
      'Input.dispatchMouseEvent',
      { type: 'mousePressed', x, y, button: 'left', buttons: 1, clickCount: 1 },
      info.cdpSessionId,
    );
    await client.send(
      'Input.dispatchMouseEvent',
      { type: 'mouseReleased', x, y, button: 'left', buttons: 0, clickCount: 1 },
      info.cdpSessionId,
    );
    return {
      x,
      y,
      ...(action.selector ? { selector: action.selector } : {}),
      ...(elementInfo ? { element: elementInfo } : {}),
    };
  }

  private async typeText(owned: OwnedTarget, text: string, selector?: string): Promise<Record<string, unknown>> {
    const { client, info } = owned;
    let focused = false;
    if (selector) {
      const sel = JSON.stringify(selector);
      const expression = `(() => {
        const el = document.querySelector(${sel});
        if (!el) return { found: false, focused: false };
        el.focus();
        if (typeof el.value === 'string' && typeof el.setSelectionRange === 'function') {
          try { el.setSelectionRange(el.value.length, el.value.length); } catch (e) {}
        }
        const active = document.activeElement;
        return { found: true, focused: active === el || (!!active && el.contains(active)) };
      })()`;
      const res = (await this.evaluate(client, info.cdpSessionId, expression)) as
        | { found: boolean; focused: boolean }
        | undefined;
      if (!res?.found) {
        throw new ParadeskError(ErrorCodes.ELEMENT_NOT_FOUND, `No element matches selector ${selector}`, { selector });
      }
      focused = Boolean(res.focused);
    }
    if (text.length > 0) {
      await client.send('Input.insertText', { text }, info.cdpSessionId);
    }
    return {
      typedLength: text.length,
      ...(selector ? { selector, focused } : {}),
    };
  }

  private async screenshot(owned: OwnedTarget, action: Extract<BrowserAction, { action: 'screenshot' }>): Promise<Record<string, unknown>> {
    const { client, info } = owned;
    const format = action.format === 'jpeg' ? 'jpeg' : 'png';
    const params: Record<string, unknown> = { format, fromSurface: true, captureBeyondViewport: false };
    if (format === 'jpeg') params.quality = Math.max(1, Math.min(100, Math.round(action.quality ?? 85)));
    const res = await client.send<{ data?: string }>('Page.captureScreenshot', params, info.cdpSessionId, 15_000);
    if (!res.data) throw new ParadeskError(ErrorCodes.CDP_ERROR, 'Page.captureScreenshot returned no image data');
    const buffer = Buffer.from(res.data, 'base64');
    const out: Record<string, unknown> = {
      format,
      bytes: buffer.length,
      mimeType: format === 'jpeg' ? 'image/jpeg' : 'image/png',
    };
    const dims = imageDimensions(buffer, format);
    if (dims) {
      out.width = dims.width;
      out.height = dims.height;
    }
    if (typeof action.out === 'string' && action.out.length > 0) {
      const target = path.resolve(action.out);
      await fs.mkdir(path.dirname(target), { recursive: true });
      await fs.writeFile(target, buffer);
      out.path = target;
    } else {
      out.base64 = res.data;
    }
    return out;
  }

  /**
   * Set files on a background tab's `<input type="file">` via DOM.setFileInputFiles.
   * Never opens a macOS file picker and only touches the session's owned target.
   */
  private async uploadFile(
    owned: OwnedTarget,
    action: Extract<BrowserAction, { action: 'upload-file' }>,
  ): Promise<Record<string, unknown>> {
    const { client, info } = owned;
    if (typeof action.selector !== 'string' || action.selector.trim() === '') {
      throw new ParadeskError(ErrorCodes.INVALID_REQUEST, 'upload-file requires a non-empty `selector`');
    }
    if (!Array.isArray(action.files) || action.files.length === 0) {
      throw new ParadeskError(ErrorCodes.INVALID_REQUEST, 'upload-file requires a non-empty `files` array');
    }
    const files: string[] = [];
    for (const raw of action.files) {
      if (typeof raw !== 'string' || raw.trim() === '') {
        throw new ParadeskError(ErrorCodes.INVALID_REQUEST, 'upload-file `files` entries must be non-empty strings');
      }
      const abs = path.resolve(raw);
      let stat: { isFile: () => boolean };
      try {
        stat = await fs.stat(abs);
      } catch {
        throw new ParadeskError(ErrorCodes.NOT_FOUND, `Upload file does not exist: ${abs}`, { file: abs });
      }
      if (!stat.isFile()) {
        throw new ParadeskError(ErrorCodes.INVALID_REQUEST, `Upload path is not a regular file: ${abs}`, { file: abs });
      }
      files.push(abs);
    }

    try {
      await client.send('DOM.enable', {}, info.cdpSessionId);
    } catch {
      /* DOM is usually already enabled by initializeTarget */
    }
    const doc = await client.send<{ root?: { nodeId?: number } }>(
      'DOM.getDocument',
      { depth: -1, pierce: true },
      info.cdpSessionId,
    );
    const rootNodeId = doc.root?.nodeId;
    if (!rootNodeId) {
      throw new ParadeskError(ErrorCodes.CDP_ERROR, 'DOM.getDocument returned no root node');
    }
    const found = await client.send<{ nodeId?: number }>(
      'DOM.querySelector',
      { nodeId: rootNodeId, selector: action.selector },
      info.cdpSessionId,
    );
    const inputNodeId = found.nodeId ?? 0;
    if (!inputNodeId) {
      throw new ParadeskError(ErrorCodes.ELEMENT_NOT_FOUND, `No element matches selector ${action.selector}`, {
        selector: action.selector,
      });
    }
    // Verify the target is an <input type="file"> before mutating it.
    const check = await this.evaluateRaw(
      client,
      info.cdpSessionId,
      `(() => { const el = document.querySelector(${JSON.stringify(action.selector)}); if (!el) return null; return { tag: el.tagName, type: el.type || '' }; })()`,
    );
    const target = check.value as { tag?: string; type?: string } | null;
    if (!target) {
      throw new ParadeskError(ErrorCodes.ELEMENT_NOT_FOUND, `No element matches selector ${action.selector}`, {
        selector: action.selector,
      });
    }
    if (String(target.tag).toLowerCase() !== 'input' || String(target.type).toLowerCase() !== 'file') {
      throw new ParadeskError(ErrorCodes.INVALID_REQUEST, `Selector ${action.selector} is not an <input type="file"> element`, {
        selector: action.selector,
        tag: target.tag,
        type: target.type,
      });
    }
    await client.send('DOM.setFileInputFiles', { nodeId: inputNodeId, files }, info.cdpSessionId);
    return { uploaded: true, selector: action.selector, files };
  }

  /** Dispatch a key or modifier combination to the background tab via Input.dispatchKeyEvent. */
  private async pressKey(owned: OwnedTarget, combo: string): Promise<Record<string, unknown>> {
    const { client, info } = owned;
    const parsed = parseKeyCombo(combo);
    const noTextModifiers = parsed.modifiers & (MODIFIER_ALT | MODIFIER_CTRL | MODIFIER_META);
    const text = noTextModifiers ? undefined : parsed.text;
    const baseEvent: Record<string, unknown> = {
      key: parsed.key,
      code: parsed.code,
      windowsVirtualKeyCode: parsed.windowsVirtualKeyCode,
      nativeVirtualKeyCode: parsed.windowsVirtualKeyCode,
      modifiers: parsed.modifiers,
    };
    if (text !== undefined) {
      await client.send(
        'Input.dispatchKeyEvent',
        { type: 'keyDown', ...baseEvent, text, unmodifiedText: text },
        info.cdpSessionId,
      );
    } else {
      await client.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', ...baseEvent }, info.cdpSessionId);
    }
    await client.send('Input.dispatchKeyEvent', { type: 'keyUp', ...baseEvent }, info.cdpSessionId);
    return {
      key: combo,
      dispatchedKey: parsed.key,
      code: parsed.code,
      windowsVirtualKeyCode: parsed.windowsVirtualKeyCode,
      modifiers: parsed.modifiers,
      ...(text !== undefined ? { text } : {}),
    };
  }

  private async waitFor(
    owned: OwnedTarget,
    action: Extract<BrowserAction, { action: 'wait' }>,
  ): Promise<Record<string, unknown>> {
    const { client, info } = owned;
    const checks: string[] = [];
    if (typeof action.selector === 'string' && action.selector.length > 0) {
      checks.push(`!!document.querySelector(${JSON.stringify(action.selector)})`);
    }
    if (typeof action.text === 'string' && action.text.length > 0) {
      checks.push(`(((document.body && document.body.innerText) || '').includes(${JSON.stringify(action.text)}))`);
    }
    if (typeof action.expression === 'string' && action.expression.trim().length > 0) {
      checks.push(`!!(${action.expression})`);
    }
    if (checks.length === 0) {
      throw new ParadeskError(ErrorCodes.INVALID_REQUEST, 'wait requires at least one of `selector`, `text`, or `expression`');
    }
    const timeoutMs = typeof action.timeoutMs === 'number' && action.timeoutMs > 0 ? action.timeoutMs : 5000;
    const expression = checks.length === 1 ? checks[0] : checks.map((c) => `(${c})`).join(' && ');
    const started = performance.now();
    const deadline = started + timeoutMs;
    let polls = 0;
    let lastError: string | undefined;
    while (true) {
      polls += 1;
      try {
        const ok = await this.evaluate(client, info.cdpSessionId, expression, Math.min(5000, Math.max(500, timeoutMs)));
        if (ok === true) {
          return {
            waitedMs: Math.round((performance.now() - started) * 1000) / 1000,
            polls,
            ...(action.selector ? { selector: action.selector } : {}),
            ...(action.text ? { text: action.text } : {}),
            ...(action.expression ? { expression: action.expression } : {}),
          };
        }
      } catch (err) {
        lastError = errorMessage(err);
      }
      if (performance.now() >= deadline) {
        throw new ParadeskError(ErrorCodes.TIMEOUT, `wait condition was not met within ${timeoutMs}ms`, {
          selector: action.selector,
          text: action.text,
          expression: action.expression,
          polls,
          ...(lastError ? { lastError } : {}),
        });
      }
      await sleep(50);
    }
  }
}

const MODIFIER_ALT = 1;
const MODIFIER_CTRL = 2;
const MODIFIER_META = 4;
const MODIFIER_SHIFT = 8;

interface ParsedKeyCombo {
  key: string;
  code: string;
  windowsVirtualKeyCode: number;
  text?: string;
  modifiers: number;
}

interface NamedKey {
  key: string;
  code: string;
  vk: number;
  text?: string;
}

const NAMED_KEYS: Record<string, NamedKey> = {
  enter: { key: 'Enter', code: 'Enter', vk: 13, text: '\r' },
  return: { key: 'Enter', code: 'Enter', vk: 13, text: '\r' },
  tab: { key: 'Tab', code: 'Tab', vk: 9 },
  escape: { key: 'Escape', code: 'Escape', vk: 27 },
  esc: { key: 'Escape', code: 'Escape', vk: 27 },
  backspace: { key: 'Backspace', code: 'Backspace', vk: 8 },
  delete: { key: 'Delete', code: 'Delete', vk: 46 },
  del: { key: 'Delete', code: 'Delete', vk: 46 },
  arrowup: { key: 'ArrowUp', code: 'ArrowUp', vk: 38 },
  up: { key: 'ArrowUp', code: 'ArrowUp', vk: 38 },
  arrowdown: { key: 'ArrowDown', code: 'ArrowDown', vk: 40 },
  down: { key: 'ArrowDown', code: 'ArrowDown', vk: 40 },
  arrowleft: { key: 'ArrowLeft', code: 'ArrowLeft', vk: 37 },
  left: { key: 'ArrowLeft', code: 'ArrowLeft', vk: 37 },
  arrowright: { key: 'ArrowRight', code: 'ArrowRight', vk: 39 },
  right: { key: 'ArrowRight', code: 'ArrowRight', vk: 39 },
  space: { key: ' ', code: 'Space', vk: 32, text: ' ' },
  home: { key: 'Home', code: 'Home', vk: 36 },
  end: { key: 'End', code: 'End', vk: 35 },
  pageup: { key: 'PageUp', code: 'PageUp', vk: 33 },
  pagedown: { key: 'PageDown', code: 'PageDown', vk: 34 },
  insert: { key: 'Insert', code: 'Insert', vk: 45 },
};
for (let i = 1; i <= 12; i++) {
  NAMED_KEYS[`f${i}`] = { key: `F${i}`, code: `F${i}`, vk: 111 + i };
}

const PUNCTUATION_KEYS: Record<string, { code: string; vk: number; shifted: string }> = {
  '-': { code: 'Minus', vk: 189, shifted: '_' },
  '=': { code: 'Equal', vk: 187, shifted: '+' },
  '[': { code: 'BracketLeft', vk: 219, shifted: '{' },
  ']': { code: 'BracketRight', vk: 221, shifted: '}' },
  '\\': { code: 'Backslash', vk: 220, shifted: '|' },
  ';': { code: 'Semicolon', vk: 186, shifted: ':' },
  "'": { code: 'Quote', vk: 222, shifted: '"' },
  ',': { code: 'Comma', vk: 188, shifted: '<' },
  '.': { code: 'Period', vk: 190, shifted: '>' },
  '/': { code: 'Slash', vk: 191, shifted: '?' },
  '`': { code: 'Backquote', vk: 192, shifted: '~' },
};

function parseKeyCombo(combo: string): ParsedKeyCombo {
  const rawTokens = combo.split('+').map((t) => t.trim()).filter((t) => t.length > 0);
  if (rawTokens.length === 0) {
    throw new ParadeskError(ErrorCodes.INVALID_REQUEST, 'press-key requires a non-empty key combo');
  }
  let modifiers = 0;
  let keyToken = rawTokens[rawTokens.length - 1];
  for (const token of rawTokens.slice(0, -1)) {
    switch (token.toLowerCase()) {
      case 'cmd':
      case 'command':
      case 'meta':
      case 'super':
        modifiers |= MODIFIER_META;
        break;
      case 'ctrl':
      case 'control':
        modifiers |= MODIFIER_CTRL;
        break;
      case 'alt':
      case 'option':
      case 'opt':
        modifiers |= MODIFIER_ALT;
        break;
      case 'shift':
        modifiers |= MODIFIER_SHIFT;
        break;
      default:
        throw new ParadeskError(ErrorCodes.INVALID_REQUEST, `Unknown modifier \`${token}\` in key combo \`${combo}\``);
    }
  }
  if (keyToken.toLowerCase() === 'plus') keyToken = '+';
  if (keyToken === '+') {
    return { key: '+', code: 'Equal', windowsVirtualKeyCode: 187, text: '+', modifiers: modifiers | MODIFIER_SHIFT };
  }

  const named = NAMED_KEYS[keyToken.toLowerCase()];
  if (named) {
    const shift = Boolean(modifiers & MODIFIER_SHIFT);
    const key = named.key.length === 1 && shift ? named.key.toUpperCase() : named.key;
    const text = named.text === undefined ? undefined : named.key.length === 1 && shift ? key : named.text;
    return { key, code: named.code, windowsVirtualKeyCode: named.vk, ...(text !== undefined ? { text } : {}), modifiers };
  }

  if (keyToken.length === 1) {
    const lower = keyToken.toLowerCase();
    if (lower >= 'a' && lower <= 'z') {
      const upper = lower.toUpperCase();
      const shift = Boolean(modifiers & MODIFIER_SHIFT);
      const key = shift || keyToken === upper ? upper : lower;
      return { key, code: `Key${upper}`, windowsVirtualKeyCode: upper.charCodeAt(0), text: key, modifiers };
    }
    if (keyToken >= '0' && keyToken <= '9') {
      const shiftedDigits = ')!@#$%^&*(';
      const shift = Boolean(modifiers & MODIFIER_SHIFT);
      const text = shift ? shiftedDigits[Number(keyToken)] : keyToken;
      return { key: text, code: `Digit${keyToken}`, windowsVirtualKeyCode: keyToken.charCodeAt(0), text, modifiers };
    }
    const baseEntry = Object.entries(PUNCTUATION_KEYS).find(([base, def]) => base === keyToken || def.shifted === keyToken);
    if (baseEntry) {
      const [base, def] = baseEntry;
      let effectiveModifiers = modifiers;
      let text = keyToken;
      if (keyToken === def.shifted) {
        effectiveModifiers |= MODIFIER_SHIFT;
      } else if (modifiers & MODIFIER_SHIFT) {
        text = def.shifted;
      }
      const key = text;
      return { key, code: def.code, windowsVirtualKeyCode: def.vk, text, modifiers: effectiveModifiers };
    }
  }

  throw new ParadeskError(ErrorCodes.INVALID_REQUEST, `Unsupported key \`${keyToken}\` in combo \`${combo}\``);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Best-effort image dimension parsing for PNG and JPEG screenshot payloads. */
function imageDimensions(buffer: Buffer, format: 'png' | 'jpeg'): { width: number; height: number } | undefined {
  if (format === 'png') {
    if (buffer.length >= 24 && buffer.readUInt32BE(0) === 0x89504e47) {
      const width = buffer.readUInt32BE(16);
      const height = buffer.readUInt32BE(20);
      if (width > 0 && height > 0) return { width, height };
    }
    return undefined;
  }
  // JPEG: walk markers until a Start-Of-Frame segment (SOF0..SOF3, SOF5..SOF7, SOF9..SOF11, SOF13..SOF15).
  if (buffer.length < 4 || buffer[0] !== 0xff || buffer[1] !== 0xd8) return undefined;
  let offset = 2;
  while (offset + 9 < buffer.length) {
    if (buffer[offset] !== 0xff) {
      offset += 1;
      continue;
    }
    const marker = buffer[offset + 1];
    if (marker === 0xff) {
      offset += 1;
      continue;
    }
    const isSof =
      (marker >= 0xc0 && marker <= 0xc3) ||
      (marker >= 0xc5 && marker <= 0xc7) ||
      (marker >= 0xc9 && marker <= 0xcb) ||
      (marker >= 0xcd && marker <= 0xcf);
    if (isSof) {
      const height = buffer.readUInt16BE(offset + 5);
      const width = buffer.readUInt16BE(offset + 7);
      if (width > 0 && height > 0) return { width, height };
      return undefined;
    }
    if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      offset += 2;
      continue;
    }
    const segmentLength = buffer.readUInt16BE(offset + 2);
    if (segmentLength < 2) return undefined;
    offset += 2 + segmentLength;
  }
  return undefined;
}
