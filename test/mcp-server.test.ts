import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

interface RpcResponse {
  jsonrpc: string;
  id: number | string | null;
  result?: any;
  error?: { code: number; message: string; data?: unknown };
}

class McpStdioClient {
  readonly child: ChildProcessWithoutNullStreams;
  stderr = '';
  notifications: any[] = [];
  private buffer = '';
  private nextId = 1;
  private pending = new Map<number, { resolve: (value: RpcResponse) => void; reject: (err: Error) => void; timer: NodeJS.Timeout }>();
  private exited: Promise<number | null>;

  constructor(env: NodeJS.ProcessEnv) {
    this.child = spawn(process.execPath, ['--import', 'tsx', 'src/mcp/server.ts'], {
      cwd: REPO_ROOT,
      env: { ...process.env, ...env },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    this.child.stdout.setEncoding('utf8');
    this.child.stdout.on('data', (chunk: string) => this.onStdout(chunk));
    this.child.stderr.setEncoding('utf8');
    this.child.stderr.on('data', (chunk: string) => {
      this.stderr += chunk;
    });
    this.exited = new Promise((resolve) => {
      this.child.once('exit', (code) => {
        for (const [, p] of this.pending) {
          clearTimeout(p.timer);
          p.reject(new Error(`MCP server exited (code ${code}) while request was pending. stderr: ${this.stderr}`));
        }
        this.pending.clear();
        resolve(code);
      });
    });
  }

  private onStdout(chunk: string): void {
    this.buffer += chunk;
    let idx: number;
    while ((idx = this.buffer.indexOf('\n')) >= 0) {
      const line = this.buffer.slice(0, idx).trim();
      this.buffer = this.buffer.slice(idx + 1);
      if (!line) continue;
      let msg: any;
      try {
        msg = JSON.parse(line);
      } catch {
        throw new Error(`MCP server wrote non-JSON to stdout: ${line.slice(0, 300)}`);
      }
      if (msg && msg.id !== undefined && msg.id !== null && this.pending.has(Number(msg.id))) {
        const p = this.pending.get(Number(msg.id))!;
        this.pending.delete(Number(msg.id));
        clearTimeout(p.timer);
        p.resolve(msg as RpcResponse);
      } else {
        this.notifications.push(msg);
      }
    }
  }

  writeRaw(line: string): void {
    this.child.stdin.write(`${line}\n`);
  }

  notify(method: string, params?: Record<string, unknown>): void {
    const payload: Record<string, unknown> = { jsonrpc: '2.0', method };
    if (params !== undefined) payload.params = params;
    this.writeRaw(JSON.stringify(payload));
  }

  request(method: string, params?: Record<string, unknown>, timeoutMs = 20000): Promise<RpcResponse> {
    const id = this.nextId++;
    const payload: Record<string, unknown> = { jsonrpc: '2.0', id, method };
    if (params !== undefined) payload.params = params;
    return new Promise<RpcResponse>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`Timed out waiting for MCP response to ${method} (id ${id}). stderr: ${this.stderr}`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      this.writeRaw(JSON.stringify(payload));
    });
  }

  async callTool(name: string, args: Record<string, unknown> = {}): Promise<RpcResponse> {
    return this.request('tools/call', { name, arguments: args });
  }

  waitForExit(timeoutMs = 5000): Promise<number | null> {
    return Promise.race([
      this.exited,
      sleep(timeoutMs).then(() => {
        throw new Error(`MCP server did not exit within ${timeoutMs}ms. stderr: ${this.stderr}`);
      }),
    ]);
  }

  async kill(): Promise<void> {
    if (this.child.exitCode === null && this.child.signalCode === null) {
      this.child.kill('SIGKILL');
      await this.exited.catch(() => {});
    }
  }
}

async function waitForProcessExit(pid: number, timeoutMs = 6000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      process.kill(pid, 0);
    } catch {
      return true;
    }
    await sleep(50);
  }
  return false;
}

describe('MCP stdio server', () => {
  let client: McpStdioClient | undefined;
  let tempDir: string | undefined;
  let daemonPid: number | undefined;

  afterEach(async () => {
    if (client) {
      await client.kill();
      client = undefined;
    }
    if (daemonPid) {
      try {
        process.kill(daemonPid, 'SIGTERM');
      } catch {
        /* already gone */
      }
      await waitForProcessExit(daemonPid);
      daemonPid = undefined;
    }
    if (tempDir) {
      fs.rmSync(tempDir, { recursive: true, force: true });
      tempDir = undefined;
    }
  });

  it('completes initialize -> tools/list -> tools/call over newline-delimited JSON-RPC', async () => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'paradesk-mcp-test-'));
    const socketPath = path.join(tempDir, 'paradesk.sock');
    client = new McpStdioClient({
      PARADESK_SOCKET: socketPath,
      PARADESK_CDP_URL: 'http://127.0.0.1:9',
    });

    // 1) initialize
    const init = await client.request('initialize', {
      protocolVersion: '2025-03-26',
      capabilities: {},
      clientInfo: { name: 'paradesk-vitest', version: '1.0.0' },
    });
    expect(init.error).toBeUndefined();
    expect(init.result.protocolVersion).toBe('2025-03-26');
    expect(init.result.serverInfo).toMatchObject({ name: 'paradesk' });
    expect(init.result.capabilities.tools).toBeDefined();

    // 2) notifications/initialized (no id, no response expected)
    client.notify('notifications/initialized');

    // 3) tools/list
    const list = await client.request('tools/list');
    expect(list.error).toBeUndefined();
    const names = list.result.tools.map((t: any) => t.name);
    expect(names).toEqual([
      'paradesk_status',
      'paradesk_browser_open',
      'paradesk_browser_action',
      'paradesk_browser_close',
      'paradesk_native_apps',
      'paradesk_native_windows',
      'paradesk_native_tree',
      'paradesk_probe_app',
      'paradesk_native_screenshot',
      'paradesk_native_action',
    ]);
    for (const tool of list.result.tools) {
      expect(tool.description.length).toBeGreaterThan(10);
      expect(tool.inputSchema.type).toBe('object');
    }
    const byName = new Map(list.result.tools.map((t: any) => [t.name, t]));
    const browserSchema = byName.get('paradesk_browser_action').inputSchema;
    expect(browserSchema.properties.action.enum).toEqual(expect.arrayContaining(['upload-file', 'press-key']));
    expect(browserSchema.properties.files.type).toBe('array');
    expect(browserSchema.properties.key.type).toBe('string');
    const nativeSchema = byName.get('paradesk_native_action').inputSchema;
    expect(nativeSchema.properties.command.enum).toEqual(
      expect.arrayContaining(['scroll', 'press-key', 'wait']),
    );
    expect(nativeSchema.properties).toHaveProperty('dy');
    expect(nativeSchema.properties).toHaveProperty('dx');
    expect(nativeSchema.properties).toHaveProperty('unit');
    expect(nativeSchema.properties).toHaveProperty('windowTitle');
    expect(nativeSchema.properties).toHaveProperty('timeoutMs');
    expect(nativeSchema.properties).toHaveProperty('pollMs');
    expect(nativeSchema.properties).toHaveProperty('delivery');
    expect(nativeSchema.properties.delivery.enum).toEqual(['background', 'focus-without-raise', 'micro-slice']);
    expect(nativeSchema.properties).toHaveProperty('settleMs');
    expect(nativeSchema.properties).toHaveProperty('sliceMs');
    expect(nativeSchema.properties.settleMs.description).toContain('default 1000');
    expect(nativeSchema.properties.sliceMs.description).toContain('default 1500');
    expect(nativeSchema.properties.settleMs.description).toContain('AX polling');
    expect(nativeSchema.required).toEqual(['command', 'pid']);
    const treeSchema = byName.get('paradesk_native_tree').inputSchema;
    expect(treeSchema.properties).toHaveProperty('noManualAx');
    const probeSchema = byName.get('paradesk_probe_app').inputSchema;
    expect(probeSchema.required).toEqual(['app']);
    expect(probeSchema.properties).toHaveProperty('pid');

    // Protocol only on stdout: notification must not have produced a response.
    const ping = await client.request('ping');
    expect(ping.result).toEqual({});
    expect(client.notifications.filter((m) => m.id !== undefined && m.id !== null)).toEqual([]);

    // 4) tools/call paradesk_status (spawns the daemon on demand)
    const statusRes = await client.callTool('paradesk_status');
    expect(statusRes.error).toBeUndefined();
    expect(statusRes.result.isError).toBe(false);
    expect(statusRes.result.content[0].type).toBe('text');
    const status = JSON.parse(statusRes.result.content[0].text);
    expect(status.ok).toBe(true);
    expect(status.version).toBe('0.2.0');
    expect(status.sessions).toEqual([]);
    expect(status.locks.windowStats).toBeDefined();
    expect(status.locks.microSlice).toBeDefined();
    expect(status.pid).toBeGreaterThan(0);
    daemonPid = status.pid;
    expect(fs.existsSync(socketPath)).toBe(true);

    // Missing browser -> structured CDP_UNAVAILABLE tool error, not a crash.
    const openRes = await client.callTool('paradesk_browser_open', { workerId: 'mcp-test', url: 'about:blank' });
    expect(openRes.error).toBeUndefined();
    expect(openRes.result.isError).toBe(true);
    const openErr = JSON.parse(openRes.result.content[0].text);
    expect(openErr.ok).toBe(false);
    expect(openErr.error.code).toBe('cdp_unavailable');

    // Invalid action arguments -> structured invalid_request tool error.
    const badArgs = await client.callTool('paradesk_browser_action', { sessionId: 'whatever', action: 'click' });
    expect(badArgs.result.isError).toBe(true);
    expect(JSON.parse(badArgs.result.content[0].text).error.code).toBe('invalid_request');

    // v0.2 browser actions: argument validation happens in the MCP layer.
    const uploadMissing = await client.callTool('paradesk_browser_action', {
      sessionId: 'whatever',
      action: 'upload-file',
      selector: '#uploader',
    });
    expect(uploadMissing.result.isError).toBe(true);
    expect(JSON.parse(uploadMissing.result.content[0].text).error.code).toBe('invalid_request');
    const uploadBadFiles = await client.callTool('paradesk_browser_action', {
      sessionId: 'whatever',
      action: 'upload-file',
      selector: '#uploader',
      files: [],
    });
    expect(JSON.parse(uploadBadFiles.result.content[0].text).error.code).toBe('invalid_request');
    const pressNoKey = await client.callTool('paradesk_browser_action', {
      sessionId: 'whatever',
      action: 'press-key',
    });
    expect(JSON.parse(pressNoKey.result.content[0].text).error.code).toBe('invalid_request');
    const pressValidShape = await client.callTool('paradesk_browser_action', {
      sessionId: 'whatever',
      action: 'press-key',
      key: 'Enter',
    });
    expect(JSON.parse(pressValidShape.result.content[0].text).error.code).toBe('unknown_session');
    const uploadValidShape = await client.callTool('paradesk_browser_action', {
      sessionId: 'whatever',
      action: 'upload-file',
      selector: '#uploader',
      files: ['/tmp/example.txt'],
    });
    expect(JSON.parse(uploadValidShape.result.content[0].text).error.code).toBe('unknown_session');

    // v0.2 native actions: wait requires text/windowTitle and does not require windowId;
    // scroll/press-key require windowId and numeric/string parameters.
    const nativeWaitMissing = await client.callTool('paradesk_native_action', { command: 'wait', pid: 1 });
    expect(nativeWaitMissing.result.isError).toBe(true);
    expect(JSON.parse(nativeWaitMissing.result.content[0].text).error.code).toBe('invalid_request');
    const nativeWaitOkShape = await client.callTool('paradesk_native_action', {
      command: 'wait',
      pid: 999999,
      text: 'Clicks: 3',
      timeoutMs: 50,
      pollMs: 20,
    });
    expect(nativeWaitOkShape.result.isError).toBe(true);
    expect(JSON.parse(nativeWaitOkShape.result.content[0].text).error.code).not.toBe('invalid_request');
    const nativeScrollBad = await client.callTool('paradesk_native_action', {
      command: 'scroll',
      pid: 1,
      windowId: 1,
      x: 10,
      y: 10,
    });
    expect(JSON.parse(nativeScrollBad.result.content[0].text).error.code).toBe('invalid_request');
    const nativePressNoWindow = await client.callTool('paradesk_native_action', {
      command: 'press-key',
      pid: 1,
      key: 'Enter',
    });
    expect(JSON.parse(nativePressNoWindow.result.content[0].text).error.code).toBe('invalid_request');
    const nativePressOkShape = await client.callTool('paradesk_native_action', {
      command: 'press-key',
      pid: 999999,
      windowId: 1,
      key: 'Enter',
    });
    const nativePressBody = JSON.parse(nativePressOkShape.result.content[0].text);
    expect(nativePressBody.error?.code).not.toBe('invalid_request');
    const nativeScrollOkShape = await client.callTool('paradesk_native_action', {
      command: 'scroll',
      pid: 999999,
      windowId: 1,
      x: 10,
      y: 10,
      dy: -40,
      dx: 0,
      unit: 'pixel',
    });
    const nativeScrollBody = JSON.parse(nativeScrollOkShape.result.content[0].text);
    expect(nativeScrollBody.error?.code).not.toBe('invalid_request');
    const nativeBadDelivery = await client.callTool('paradesk_native_action', {
      command: 'scroll',
      pid: 1,
      windowId: 1,
      x: 10,
      y: 10,
      dy: 300,
      delivery: 'foreground',
    });
    expect(nativeBadDelivery.result.isError).toBe(true);
    expect(JSON.parse(nativeBadDelivery.result.content[0].text).error.code).toBe('invalid_request');
    const nativeBadSettle = await client.callTool('paradesk_native_action', {
      command: 'atomic-paste',
      pid: 1,
      windowId: 1,
      text: 'x',
      settleMs: 6000,
    });
    expect(nativeBadSettle.result.isError).toBe(true);
    expect(JSON.parse(nativeBadSettle.result.content[0].text).error.code).toBe('invalid_request');

    // probe-app requires an app name/bundle id.
    const probeMissing = await client.callTool('paradesk_probe_app', {});
    expect(probeMissing.result.isError).toBe(true);
    expect(JSON.parse(probeMissing.result.content[0].text).error.code).toBe('invalid_request');

    // Unknown session -> structured unknown_session tool error from the daemon.
    const badClose = await client.callTool('paradesk_browser_close', { sessionId: 'nope' });
    expect(badClose.result.isError).toBe(true);
    expect(JSON.parse(badClose.result.content[0].text).error.code).toBe('unknown_session');

    // Unknown tool -> JSON-RPC error; unknown method -> -32601; malformed JSON -> -32700.
    const unknownTool = await client.callTool('definitely_not_a_tool');
    expect(unknownTool.error?.code).toBe(-32602);
    const unknownMethod = await client.request('does/not/exist');
    expect(unknownMethod.error?.code).toBe(-32601);
    client.writeRaw('{not valid json');
    await sleep(150);
    const parseErr = client.notifications.find((m) => m.error?.code === -32700);
    expect(parseErr).toBeDefined();
    // Server remains healthy after a parse error.
    const pingAfter = await client.request('ping');
    expect(pingAfter.result).toEqual({});

    // 5) closing stdin terminates the MCP server cleanly.
    client.child.stdin.end();
    const exitCode = await client.waitForExit();
    expect(exitCode).toBe(0);
  }, 30000);
});
