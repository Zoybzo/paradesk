import fs from 'node:fs/promises';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { WebSocketServer, WebSocket } from 'ws';
import { CdpSessionManager } from '../src/engines/cdp/manager.js';
import { ErrorCodes, ParadeskError } from '../src/errors.js';

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

interface CdpCommand {
  id?: number;
  method: string;
  params?: Record<string, any>;
  sessionId?: string;
}

interface TargetRecord {
  targetId: string;
  url: string;
  title: string;
  sessionId?: string;
}

class MockCdpServer {
  commands: CdpCommand[] = [];
  targets = new Map<string, TargetRecord>();
  sockets = new Set<WebSocket>();
  inFlight = 0;
  maxInFlight = 0;
  rejectBackground = false;
  failAttach = false;
  evaluateHandler: (expression: string, cmd: CdpCommand) => unknown = (expression) => expression;
  delayHandler?: (cmd: CdpCommand) => number;

  private httpServer?: http.Server;
  private wss?: WebSocketServer;
  private seq = 0;
  private sessionSeq = 0;
  cdpUrl = '';

  async start(): Promise<void> {
    this.httpServer = http.createServer((req, res) => {
      if (req.url === '/json/version') {
        const port = (this.httpServer!.address() as AddressInfo).port;
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            Browser: 'Chrome/999.0.0.0',
            'Protocol-Version': '1.3',
            webSocketDebuggerUrl: `ws://127.0.0.1:${port}/devtools/browser/mock`,
          }),
        );
        return;
      }
      if (req.url === '/json/list') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify(
            [...this.targets.values()].map((t) => ({
              id: t.targetId,
              type: 'page',
              title: t.title,
              url: t.url,
              webSocketDebuggerUrl: `ws://127.0.0.1/devtools/page/${t.targetId}`,
            })),
          ),
        );
        return;
      }
      res.writeHead(404);
      res.end();
    });
    this.wss = new WebSocketServer({ server: this.httpServer, path: '/devtools/browser/mock' });
    this.wss.on('connection', (ws) => {
      this.sockets.add(ws);
      ws.on('close', () => this.sockets.delete(ws));
      ws.on('message', (raw) => {
        let cmd: CdpCommand;
        try {
          cmd = JSON.parse(raw.toString()) as CdpCommand;
        } catch {
          return;
        }
        this.commands.push(cmd);
        this.inFlight += 1;
        this.maxInFlight = Math.max(this.maxInFlight, this.inFlight);
        let finished = false;
        const finish = (payload: { result?: unknown; error?: { code: number; message: string } }) => {
          if (finished) return;
          finished = true;
          this.inFlight -= 1;
          if (ws.readyState === WebSocket.OPEN) {
            const envelope: Record<string, unknown> = { id: cmd.id, ...payload };
            if (cmd.sessionId) envelope.sessionId = cmd.sessionId;
            ws.send(JSON.stringify(envelope));
          }
        };
        const delay = this.delayHandler?.(cmd) ?? 0;
        if (delay > 0) setTimeout(() => this.handleCommand(cmd, finish), delay);
        else this.handleCommand(cmd, finish);
      });
    });
    await new Promise<void>((resolve) => this.httpServer!.listen(0, '127.0.0.1', resolve));
    this.cdpUrl = `http://127.0.0.1:${(this.httpServer.address() as AddressInfo).port}`;
  }

  private targetBySession(sessionId?: string): TargetRecord | undefined {
    if (!sessionId) return undefined;
    for (const target of this.targets.values()) {
      if (target.sessionId === sessionId) return target;
    }
    return undefined;
  }

  private handleCommand(cmd: CdpCommand, finish: (payload: { result?: unknown; error?: { code: number; message: string } }) => void): void {
    const params = cmd.params ?? {};
    switch (cmd.method) {
      case 'Target.createTarget': {
        if (params.background === true && this.rejectBackground) {
          finish({ error: { code: -32602, message: 'Invalid parameters: background is not supported' } });
          return;
        }
        const targetId = `TARGET-${++this.seq}`;
        this.targets.set(targetId, { targetId, url: String(params.url ?? 'about:blank'), title: 'Mock tab' });
        finish({ result: { targetId } });
        return;
      }
      case 'Target.attachToTarget': {
        if (this.failAttach) {
          finish({ error: { code: -32000, message: 'attach failed' } });
          return;
        }
        const target = this.targets.get(String(params.targetId));
        if (!target) {
          finish({ error: { code: -32602, message: `No target ${String(params.targetId)}` } });
          return;
        }
        const sessionId = `SESSION-${++this.sessionSeq}`;
        target.sessionId = sessionId;
        finish({ result: { sessionId } });
        return;
      }
      case 'Target.closeTarget': {
        const targetId = String(params.targetId);
        const existed = this.targets.delete(targetId);
        finish({ result: { success: existed } });
        return;
      }
      case 'Page.navigate': {
        const target = this.targetBySession(cmd.sessionId);
        if (!target) {
          finish({ error: { code: -32000, message: 'Cannot navigate: missing session' } });
          return;
        }
        const url = String(params.url);
        target.url = url;
        const frameId = `FRAME-${++this.seq}`;
        const loaderId = `LOADER-${this.seq}`;
        finish({ result: { frameId, loaderId } });
        setTimeout(() => {
          this.emitEvent(cmd.sessionId!, 'Page.frameNavigated', {
            frame: { id: frameId, loaderId, url, mimeType: 'text/html', domainAndRegistry: '', securityOrigin: 'https://example.test' },
          });
        }, 5);
        return;
      }
      case 'Runtime.evaluate': {
        const expression = String(params.expression ?? '');
        let value: unknown;
        if (expression === 'document.readyState') {
          value = 'complete';
        } else if (expression.includes('location.href')) {
          const target = this.targetBySession(cmd.sessionId);
          value = { url: target?.url ?? '', title: target?.title ?? '' };
        } else {
          value = this.evaluateHandler(expression, cmd);
        }
        finish({ result: { result: { type: typeof value, value } } });
        return;
      }
      case 'DOM.getDocument': {
        const target = this.targetBySession(cmd.sessionId);
        if (!target) {
          finish({ error: { code: -32000, message: 'Cannot get document: missing session' } });
          return;
        }
        finish({ result: { root: { nodeId: 1 } } });
        return;
      }
      case 'DOM.querySelector': {
        const target = this.targetBySession(cmd.sessionId);
        if (!target) {
          finish({ error: { code: -32000, message: 'Cannot query selector: missing session' } });
          return;
        }
        const selector = String(params.selector ?? '');
        finish({ result: { nodeId: selector === '#missing' ? 0 : 42 } });
        return;
      }
      case 'DOM.setFileInputFiles': {
        const target = this.targetBySession(cmd.sessionId);
        if (!target) {
          finish({ error: { code: -32000, message: 'Cannot set files: missing session' } });
          return;
        }
        finish({ result: {} });
        return;
      }
      case 'Input.dispatchKeyEvent':
      case 'Page.enable':
      case 'Runtime.enable':
      case 'DOM.enable':
      case 'Emulation.setFocusEmulationEnabled':
      case 'Page.setWebLifecycleState':
      case 'Input.dispatchMouseEvent':
      case 'Input.insertText':
        finish({ result: {} });
        return;
      default:
        finish({ error: { code: -32601, message: `Method not mocked: ${cmd.method}` } });
        return;
    }
  }

  emitEvent(sessionId: string, method: string, params: Record<string, unknown>): void {
    for (const ws of this.sockets) {
      if (ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({ method, params, sessionId }));
      }
    }
  }

  async stop(): Promise<void> {
    for (const ws of this.sockets) {
      try {
        ws.terminate();
      } catch {
        /* ignore */
      }
    }
    this.sockets.clear();
    await new Promise<void>((resolve) => {
      if (!this.wss) return resolve();
      this.wss.close(() => resolve());
    });
    await new Promise<void>((resolve) => {
      if (!this.httpServer) return resolve();
      this.httpServer.close(() => resolve());
      this.httpServer.closeAllConnections?.();
    });
  }
}

async function expectError(promise: Promise<unknown>, code: string): Promise<ParadeskError> {
  try {
    await promise;
  } catch (err) {
    expect(err).toBeInstanceOf(ParadeskError);
    expect((err as ParadeskError).code).toBe(code);
    return err as ParadeskError;
  }
  throw new Error(`Expected promise to reject with ${code}`);
}

describe('CdpSessionManager (mock CDP)', () => {
  let mock: MockCdpServer;
  let manager: CdpSessionManager;

  beforeEach(async () => {
    mock = new MockCdpServer();
    await mock.start();
    manager = new CdpSessionManager({ defaultCdpUrl: mock.cdpUrl, commandTimeoutMs: 5000 });
  });

  afterEach(async () => {
    manager?.disconnectClients();
    await mock.stop();
  });

  it('opens a background tab, injects safeguards and never activates it', async () => {
    const info = await manager.openSession({ workerId: 'worker-a', url: 'https://example.test/start' });
    expect(info.engine).toBe('browser');
    expect(info.workerId).toBe('worker-a');
    expect(info.backgroundCreate).toBe(true);
    expect(info.targetId).toMatch(/^TARGET-/);
    expect(info.cdpSessionId).toMatch(/^SESSION-/);
    expect(manager.listSessions()).toHaveLength(1);
    expect(manager.getOwnedTargetIds()).toEqual([info.targetId]);

    const create = mock.commands.find((c) => c.method === 'Target.createTarget');
    expect(create?.params).toEqual({ url: 'https://example.test/start', background: true });
    expect(create?.sessionId).toBeUndefined();

    const attach = mock.commands.find((c) => c.method === 'Target.attachToTarget');
    expect(attach?.params).toEqual({ targetId: info.targetId, flatten: true });

    const pageCommands = mock.commands.filter((c) => /^(Page|Runtime|DOM|Emulation)\./.test(c.method));
    expect(pageCommands.length).toBeGreaterThanOrEqual(5);
    for (const cmd of pageCommands) expect(cmd.sessionId).toBe(info.cdpSessionId);

    const focus = mock.commands.find((c) => c.method === 'Emulation.setFocusEmulationEnabled');
    expect(focus?.params).toEqual({ enabled: true });
    expect(focus?.sessionId).toBe(info.cdpSessionId);

    const lifecycle = mock.commands.find((c) => c.method === 'Page.setWebLifecycleState');
    expect(lifecycle?.params).toEqual({ state: 'active' });
    expect(lifecycle?.sessionId).toBe(info.cdpSessionId);

    const forbidden = mock.commands.filter((c) =>
      ['Target.activateTarget', 'Page.bringToFront', 'Target.setDiscoverTargets'].includes(c.method),
    );
    expect(forbidden).toEqual([]);

    const closed = await manager.closeSession(info.sessionId);
    expect(closed).toMatchObject({ sessionId: info.sessionId, targetId: info.targetId, closed: true });
    const closeCmds = mock.commands.filter((c) => c.method === 'Target.closeTarget');
    expect(closeCmds).toHaveLength(1);
    expect(closeCmds[0].params).toEqual({ targetId: info.targetId });
    expect(manager.listSessions()).toHaveLength(0);
    expect(mock.targets.size).toBe(0);
  });

  it('falls back when the browser rejects the background createTarget flag, without activating', async () => {
    mock.rejectBackground = true;
    const info = await manager.openSession({ workerId: 'worker-fallback', url: 'https://example.test/legacy' });
    expect(info.backgroundCreate).toBe(false);
    const creates = mock.commands.filter((c) => c.method === 'Target.createTarget');
    expect(creates).toHaveLength(2);
    expect(creates[0].params).toEqual({ url: 'https://example.test/legacy', background: true });
    expect(creates[1].params).toEqual({ url: 'https://example.test/legacy' });
    expect(mock.commands.some((c) => c.method === 'Target.activateTarget')).toBe(false);
    await manager.closeAll();
    expect(mock.targets.size).toBe(0);
  });

  it('enforces owned-target isolation and rejects foreign or spoofed targets', async () => {
    const info = await manager.openSession({ workerId: 'worker-safe', url: 'https://example.test/owned' });
    // Simulate an existing user tab that Paradesk must never touch.
    mock.targets.set('FOREIGN-TAB', { targetId: 'FOREIGN-TAB', url: 'https://mail.example.test/', title: 'User mail' });
    const commandsBefore = mock.commands.length;

    await expectError(manager.act('not-a-real-session', { action: 'navigate', url: 'https://evil.test' }), ErrorCodes.UNKNOWN_SESSION);
    await expectError(manager.act(info.sessionId, { action: 'navigate', url: 'https://evil.test', targetId: 'FOREIGN-TAB' } as never), ErrorCodes.FORBIDDEN_TARGET);
    await expectError(manager.closeSession('FOREIGN-TAB'), ErrorCodes.UNKNOWN_SESSION);
    await expectError(manager.heartbeat('not-a-real-session'), ErrorCodes.UNKNOWN_SESSION);

    // None of the rejected calls issued CDP traffic.
    expect(mock.commands.length).toBe(commandsBefore);
    const touchedTargets = mock.commands
      .map((c) => c.params?.targetId)
      .filter((id): id is string => typeof id === 'string');
    expect(touchedTargets).toEqual([info.targetId]); // attach only; nothing addressed FOREIGN-TAB
    expect(mock.targets.has('FOREIGN-TAB')).toBe(true);

    // A targetDestroyed event for a foreign tab must not evict our session.
    mock.emitEvent(info.cdpSessionId, 'Target.targetDestroyed', { targetId: 'FOREIGN-TAB' });
    await sleep(20);
    expect(manager.hasSession(info.sessionId)).toBe(true);

    // When our own tab is destroyed externally, it is removed without closing any other target.
    const closeBefore = mock.commands.filter((c) => c.method === 'Target.closeTarget').length;
    mock.emitEvent(info.cdpSessionId, 'Target.targetDestroyed', { targetId: info.targetId });
    await sleep(20);
    expect(manager.hasSession(info.sessionId)).toBe(false);
    expect(manager.ownedCount).toBe(0);
    expect(mock.commands.filter((c) => c.method === 'Target.closeTarget').length).toBe(closeBefore);
    expect(mock.targets.has('FOREIGN-TAB')).toBe(true);
  });

  it('re-injects focus emulation and lifecycle state after navigation, scoped to its session', async () => {
    const info = await manager.openSession({ workerId: 'worker-nav', url: 'https://example.test/one' });
    const countFocus = () => mock.commands.filter((c) => c.method === 'Emulation.setFocusEmulationEnabled').length;
    const countLifecycle = () => mock.commands.filter((c) => c.method === 'Page.setWebLifecycleState').length;
    expect(countFocus()).toBe(1);
    expect(countLifecycle()).toBe(1);

    const result = await manager.act(info.sessionId, { action: 'navigate', url: 'https://example.test/two' });
    expect(result.committed).toBe(true);
    expect(result.readyState).toBe('complete');
    expect(result.url).toBe('https://example.test/two');
    // One injection from the frameNavigated event + at least one explicit post-navigation injection.
    expect(countFocus()).toBeGreaterThanOrEqual(3);
    expect(countLifecycle()).toBeGreaterThanOrEqual(3);
    expect(manager.getSession(info.sessionId)?.reinjections).toBeGreaterThanOrEqual(2);
    expect(manager.getSession(info.sessionId)?.currentUrl).toBe('https://example.test/two');

    // All safeguard injections are routed through our own flat session only.
    const safeguards = mock.commands.filter(
      (c) => c.method === 'Emulation.setFocusEmulationEnabled' || c.method === 'Page.setWebLifecycleState',
    );
    for (const cmd of safeguards) expect(cmd.sessionId).toBe(info.cdpSessionId);

    // A frameNavigated event for another session must be ignored.
    const focusBefore = countFocus();
    const reinjectionsBefore = manager.getSession(info.sessionId)!.reinjections;
    mock.emitEvent('SESSION-FOREIGN', 'Page.frameNavigated', {
      frame: { id: 'FOREIGN-FRAME', url: 'https://other.test/', mimeType: 'text/html' },
    });
    await sleep(40);
    expect(countFocus()).toBe(focusBefore);
    expect(manager.getSession(info.sessionId)!.reinjections).toBe(reinjectionsBefore);
    expect(manager.getSession(info.sessionId)!.currentUrl).toBe('https://example.test/two');
  });

  it('multiplexes concurrent actions over one CDP connection with out-of-order responses', async () => {
    const info = await manager.openSession({ workerId: 'worker-concurrent' });
    mock.delayHandler = (cmd) => {
      if (cmd.method === 'Runtime.evaluate') {
        const match = /sleep-(\d+)/.exec(String(cmd.params?.expression ?? ''));
        if (match) return Number(match[1]);
      }
      return 0;
    };
    mock.maxInFlight = 0;
    const expressions = ['sleep-70', 'sleep-20', 'sleep-50', 'sleep-5'];
    const results = await Promise.all(
      expressions.map((expression) => manager.act(info.sessionId, { action: 'eval', expression })),
    );
    expect(results.map((r) => r.value)).toEqual(expressions);
    expect(results.map((r) => r.targetId)).toEqual(expressions.map(() => info.targetId));
    expect(mock.maxInFlight).toBeGreaterThanOrEqual(3);

    const evalCommands = mock.commands.filter((c) => c.method === 'Runtime.evaluate');
    expect(evalCommands).toHaveLength(4);
    expect(new Set(evalCommands.map((c) => c.id)).size).toBe(4);
    for (const cmd of evalCommands) expect(cmd.sessionId).toBe(info.cdpSessionId);
    expect(manager.getSession(info.sessionId)?.actions).toBe(4);
  });

  it('upload-file attaches real files to <input type=file> in the owned background tab without focusing it', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'paradesk-upload-test-'));
    const fileA = path.join(dir, 'a.txt');
    await fs.writeFile(fileA, 'hello-upload');
    try {
      mock.evaluateHandler = (expression) => {
        if (expression.includes('el.tagName')) return { tag: 'INPUT', type: 'file' };
        return expression;
      };
      const info = await manager.openSession({ workerId: 'worker-upload', url: 'https://example.test/form' });
      const before = mock.commands.length;
      const result = await manager.act(info.sessionId, { action: 'upload-file', selector: '#uploader', files: [fileA] });
      expect(result.uploaded).toBe(true);
      expect(result.selector).toBe('#uploader');
      expect(result.files).toEqual([fileA]);

      const cmds = mock.commands.slice(before);
      const getDoc = cmds.find((c) => c.method === 'DOM.getDocument');
      expect(getDoc?.params).toMatchObject({ depth: -1 });
      expect(getDoc?.sessionId).toBe(info.cdpSessionId);
      const query = cmds.find((c) => c.method === 'DOM.querySelector');
      expect(query?.params).toEqual({ nodeId: 1, selector: '#uploader' });
      expect(query?.sessionId).toBe(info.cdpSessionId);
      const setFiles = cmds.find((c) => c.method === 'DOM.setFileInputFiles');
      expect(setFiles?.params).toEqual({ nodeId: 42, files: [fileA] });
      expect(setFiles?.sessionId).toBe(info.cdpSessionId);
      for (const cmd of cmds) expect(cmd.sessionId).toBe(info.cdpSessionId);
      expect(cmds.some((c) => c.method === 'Page.bringToFront' || c.method === 'Target.activateTarget')).toBe(false);
      expect(mock.targets.size).toBe(1);

      // Missing file, missing selector, and non-file inputs are rejected.
      await expectError(manager.act(info.sessionId, { action: 'upload-file', selector: '#uploader', files: [path.join(dir, 'nope.txt')] }), ErrorCodes.NOT_FOUND);
      mock.evaluateHandler = (expression) => {
        if (expression.includes('el.tagName')) return { tag: 'INPUT', type: 'text' };
        return expression;
      };
      await expectError(manager.act(info.sessionId, { action: 'upload-file', selector: '#notfile', files: [fileA] }), ErrorCodes.INVALID_REQUEST);
      mock.evaluateHandler = (expression) => (expression.includes('el.tagName') ? null : expression);
      await expectError(manager.act(info.sessionId, { action: 'upload-file', selector: '#missing', files: [fileA] }), ErrorCodes.ELEMENT_NOT_FOUND);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it('press-key dispatches keyDown/keyUp with modifiers to the owned background tab only', async () => {
    const info = await manager.openSession({ workerId: 'worker-key', url: 'https://example.test/form' });
    const before = mock.commands.length;
    const enter = await manager.act(info.sessionId, { action: 'press-key', key: 'Enter' });
    expect(enter.key).toBe('Enter');
    expect(enter.windowsVirtualKeyCode).toBe(13);
    const enterCmds = mock.commands.slice(before).filter((c) => c.method === 'Input.dispatchKeyEvent');
    expect(enterCmds.map((c) => c.params?.type)).toEqual(['keyDown', 'keyUp']);
    expect(enterCmds[0].params).toMatchObject({ key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, modifiers: 0 });
    expect(enterCmds[0].params?.text).toBe('\r');
    for (const cmd of enterCmds) expect(cmd.sessionId).toBe(info.cdpSessionId);

    const beforeCombo = mock.commands.length;
    const combo = await manager.act(info.sessionId, { action: 'press-key', key: 'cmd+shift+p' });
    expect(combo.key).toBe('cmd+shift+p');
    expect(combo.windowsVirtualKeyCode).toBe(80);
    const comboCmds = mock.commands.slice(beforeCombo).filter((c) => c.method === 'Input.dispatchKeyEvent');
    expect(comboCmds).toHaveLength(2);
    expect(comboCmds[0].params?.type).toBe('rawKeyDown');
    expect(comboCmds[0].params?.modifiers).toBe(8 | 4); // meta + shift
    expect(comboCmds[0].params?.text).toBeUndefined();
    for (const cmd of comboCmds) expect(cmd.sessionId).toBe(info.cdpSessionId);
    expect(mock.commands.some((c) => c.method === 'Page.bringToFront' || c.method === 'Target.activateTarget')).toBe(false);

    await expectError(manager.act(info.sessionId, { action: 'press-key', key: '   ' }), ErrorCodes.INVALID_REQUEST);
    await expectError(manager.act(info.sessionId, { action: 'press-key', key: 'bogus-key' }), ErrorCodes.INVALID_REQUEST);
  });

  it('rolls back the created tab when attach fails and closes all owned tabs on TTL / shutdown', async () => {
    const ended: Array<{ sessionId: string; reason: string }> = [];
    manager = new CdpSessionManager({
      defaultCdpUrl: mock.cdpUrl,
      commandTimeoutMs: 5000,
      onSessionEnded: (s, reason) => ended.push({ sessionId: s.sessionId, reason }),
    });

    mock.failAttach = true;
    await expectError(manager.openSession({ workerId: 'worker-fail' }), ErrorCodes.CDP_ERROR);
    expect(mock.commands.filter((c) => c.method === 'Target.closeTarget')).toHaveLength(1);
    expect(manager.listSessions()).toHaveLength(0);
    expect(mock.targets.size).toBe(0);
    mock.failAttach = false;

    const ephemeral = await manager.openSession({ workerId: 'worker-ttl', ttlMs: 30 });
    await sleep(60);
    const expired = await manager.sweepExpired();
    expect(expired).toEqual([ephemeral.sessionId]);
    expect(manager.hasSession(ephemeral.sessionId)).toBe(false);
    expect(ended.find((e) => e.sessionId === ephemeral.sessionId)?.reason).toBe('ttl_expired');
    expect(mock.targets.size).toBe(0);

    const first = await manager.openSession({ workerId: 'worker-1' });
    const second = await manager.openSession({ workerId: 'worker-2' });
    expect(manager.ownedCount).toBe(2);
    const closedCount = await manager.closeAll('shutdown');
    expect(closedCount).toBe(2);
    expect(manager.ownedCount).toBe(0);
    expect(manager.listSessions()).toHaveLength(0);
    expect(mock.targets.size).toBe(0);
    expect(ended.filter((e) => e.reason === 'shutdown').map((e) => e.sessionId).sort()).toEqual([first.sessionId, second.sessionId].sort());

    await expectError(manager.act(first.sessionId, { action: 'snapshot' }), ErrorCodes.UNKNOWN_SESSION);
  });
});
