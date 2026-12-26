#!/usr/bin/env node
/**
 * Paradesk MCP server — standard JSON-RPC 2.0 over stdio (newline-delimited).
 *
 * Implements the MCP lifecycle:
 *   initialize -> notifications/initialized -> tools/list -> tools/call
 *
 * stdout is reserved exclusively for protocol messages; diagnostics go to stderr.
 */
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as readline from 'node:readline';
import { DaemonClient, defaultCdpUrl, defaultSocketPath } from '../daemon/client.js';
import { ErrorCodes, ParadeskError, toParadeskError } from '../errors.js';
import {
  PARADESK_VERSION,
  type BrowserAction,
  type MCPToolCallResult,
  type MCPToolDefinition,
  type MCPServerOptions,
  type NativeActionInput,
  type NativeCommand,
  type NativeScreenshotInput,
  type NativeTreeInput,
} from '../types.js';

const SUPPORTED_PROTOCOL_VERSIONS = ['2025-06-18', '2025-03-26', '2024-11-05'];
const LATEST_PROTOCOL_VERSION = SUPPORTED_PROTOCOL_VERSIONS[0];

const BROWSER_ACTIONS = ['navigate', 'click', 'type', 'eval', 'snapshot', 'screenshot', 'wait', 'upload-file', 'press-key'] as const;
const NATIVE_ACTIONS: NativeCommand[] = ['click', 'set-value', 'type', 'scroll', 'press-key', 'wait', 'atomic-paste', 'atomic-hotkey'];

const TOOL_DEFINITIONS: MCPToolDefinition[] = [
  {
    name: 'paradesk_status',
    description:
      'Get paradeskd status: active browser sessions, active operations, per-window lock contention, micro-slice latency, CDP probe and native permissions.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'paradesk_browser_open',
    description:
      'Open an isolated background Chrome/Electron tab (Engine A, CDP) owned by a worker session. Never activates the browser or touches existing tabs. Returns sessionId.',
    inputSchema: {
      type: 'object',
      properties: {
        url: { type: 'string', description: 'Initial URL (default about:blank)' },
        workerId: { type: 'string', description: 'Logical worker name (defaults to mcp)' },
        ttlMs: { type: 'number', description: 'Session TTL in milliseconds (default 300000)' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'paradesk_browser_action',
    description:
      'Run a concurrent action in an owned background tab: navigate, click (CSS selector or x/y), type, eval, snapshot, screenshot, wait, upload-file (background DOM.setFileInputFiles, no file dialog), press-key (background key combo).',
    inputSchema: {
      type: 'object',
      properties: {
        sessionId: { type: 'string' },
        action: { type: 'string', enum: [...BROWSER_ACTIONS] },
        url: { type: 'string', description: 'navigate: target URL' },
        selector: { type: 'string', description: 'click/type/wait: CSS selector' },
        x: { type: 'number', description: 'click: viewport x coordinate' },
        y: { type: 'number', description: 'click: viewport y coordinate' },
        text: { type: 'string', description: 'type: text to insert; wait: text to await' },
        expression: { type: 'string', description: 'eval: JS expression; wait: truthy JS expression' },
        out: { type: 'string', description: 'screenshot: output file path' },
        format: { type: 'string', enum: ['png', 'jpeg'], description: 'screenshot format' },
        quality: { type: 'number', description: 'screenshot JPEG quality 0-100' },
        timeoutMs: { type: 'number', description: 'wait: timeout milliseconds' },
        files: { type: 'array', items: { type: 'string' }, description: 'upload-file: absolute or relative file paths to attach to <input type="file">' },
        key: { type: 'string', description: 'press-key: key or combo, e.g. Enter, Tab, cmd+v, ctrl+shift+p' },
      },
      required: ['sessionId', 'action'],
      additionalProperties: false,
    },
  },
  {
    name: 'paradesk_browser_close',
    description: 'Close a browser session and its owned background tab. Sessions auto-close on TTL expiry and daemon shutdown.',
    inputSchema: {
      type: 'object',
      properties: { sessionId: { type: 'string' } },
      required: ['sessionId'],
      additionalProperties: false,
    },
  },
  {
    name: 'paradesk_native_apps',
    description: 'List running macOS applications (pid, bundleId, name, isActive, isHidden, policy) via NSWorkspace.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'paradesk_native_windows',
    description: 'List macOS windows with owning app, bounds, layer and on-screen state (read-only, CGWindowListCopyWindowInfo).',
    inputSchema: {
      type: 'object',
      properties: {
        app: { type: 'string', description: 'Filter by bundle id or app name (case-insensitive)' },
        pid: { type: 'number', description: 'Filter by process id' },
        allLayers: { type: 'boolean', description: 'Include non-normal window layers' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'paradesk_native_tree',
    description: 'Read a bounded Accessibility (AXUIElement) tree of an app or one of its windows (read-only). Nodes carry deterministic indices for actions.',
    inputSchema: {
      type: 'object',
      properties: {
        pid: { type: 'number' },
        windowId: { type: 'number', description: 'CGWindowID to scope the traversal (recommended)' },
        maxDepth: { type: 'number', description: 'Depth limit (default 8)' },
        maxNodes: { type: 'number', description: 'Node budget (default 400)' },
        query: { type: 'string', description: 'Case-insensitive substring filter on role/title/value' },
        noManualAx: { type: 'boolean', description: 'Disable automatic AXManualAccessibility/AXEnhancedUserInterface unlock (comparison/debug)' },
      },
      required: ['pid'],
      additionalProperties: false,
    },
  },
  {
    name: 'paradesk_probe_app',
    description:
      'Read-only smart channel probe for a running app: lists pids/windows, detects Electron/Chromium --remote-debugging-port CDP, probes AX tree readability (with manual accessibility unlock), and recommends cdp | native_ax | native_coords.',
    inputSchema: {
      type: 'object',
      properties: {
        app: { type: 'string', description: 'App name or bundle id (case-insensitive)' },
        pid: { type: 'number', description: 'Optional exact process id' },
      },
      required: ['app'],
      additionalProperties: false,
    },
  },
  {
    name: 'paradesk_native_screenshot',
    description:
      'Capture a window image in the background with ScreenCaptureKit (works for occluded windows, never raises/focuses the app). Returns dimensions, bytes and optional path/base64.',
    inputSchema: {
      type: 'object',
      properties: {
        windowId: { type: 'number' },
        out: { type: 'string', description: 'Output path (png or jpeg by extension/format)' },
        format: { type: 'string', enum: ['png', 'jpeg'] },
        quality: { type: 'number', description: 'JPEG quality 0-100' },
      },
      required: ['windowId'],
      additionalProperties: false,
    },
  },
  {
    name: 'paradesk_native_action',
    description:
      'Run a directed native action on a window via paradeskd (per-window write lock for click/set-value/type/scroll/press-key; wait is read-only and takes no write lock; atomic-* also take the global micro-slice lock). delivery=background uses targeted SLEventPostToPid/CGEventPostToPid; focus-without-raise posts targeted input to the window without switching Space; micro-slice briefly activates the app/window and restores the previous frontmost app. Actions: click, set-value, type, scroll, press-key, wait, atomic-paste, atomic-hotkey.',
    inputSchema: {
      type: 'object',
      properties: {
        command: { type: 'string', enum: NATIVE_ACTIONS },
        pid: { type: 'number' },
        windowId: { type: 'number', description: 'Required for all commands except wait' },
        index: { type: 'number', description: 'AX tree node index (click/set-value)' },
        x: { type: 'number', description: 'Window-local x (click fallback / scroll anchor)' },
        y: { type: 'number', description: 'Window-local y (click fallback / scroll anchor)' },
        value: { type: 'string', description: 'set-value: new AX value' },
        text: { type: 'string', description: 'type/atomic-paste: text; wait: substring to await' },
        key: { type: 'string', description: 'press-key/atomic-hotkey: key combo, e.g. "cmd+v", "Enter"' },
        dy: { type: 'number', description: 'scroll: vertical wheel delta' },
        dx: { type: 'number', description: 'scroll: horizontal wheel delta' },
        unit: { type: 'string', enum: ['pixel', 'line'], description: 'scroll: wheel unit (default pixel)' },
        windowTitle: { type: 'string', description: 'wait: substring to await in a window title' },
        timeoutMs: { type: 'number', description: 'wait: timeout milliseconds (default 5000)' },
        pollMs: { type: 'number', description: 'wait: poll interval milliseconds (default 100)' },
        humanIdleMs: { type: 'number', description: 'atomic-*: wait for user HID idle (default 1500, 0 disables)' },
        delivery: { type: 'string', enum: ['background', 'focus-without-raise', 'micro-slice'], description: 'Delivery strategy (default background). Use micro-slice for Electron/Qt apps that drop pure-background input; focus-without-raise is best-effort for AXPressable UI only.' },
        settleMs: { type: 'number', description: 'atomic-*: settle window in ms while pasteboard contains new text (0..5000, default 1000; 0 uses sliceMs). In micro-slice mode AX polling can finish as soon as focused AXValue confirms consumption.' },
        sliceMs: { type: 'number', description: 'atomic-*: critical-window budget in ms (dryRun default 50, real default 1500; covers activation, paste, consume wait, and clipboard restore)' },
        dryRun: { type: 'boolean', description: 'atomic-*: validate save/restore of clipboard and focus without posting keys' },
      },
      required: ['command', 'pid'],
      additionalProperties: false,
    },
  },
];

type JsonObject = Record<string, unknown>;

function asObject(value: unknown): JsonObject | undefined {
  if (value && typeof value === 'object' && !Array.isArray(value)) return value as JsonObject;
  return undefined;
}

function reqString(args: JsonObject, key: string): string {
  const value = args[key];
  if (typeof value !== 'string') {
    throw new ParadeskError(ErrorCodes.INVALID_REQUEST, `Missing or invalid string argument \`${key}\``);
  }
  return value;
}

function optString(args: JsonObject, key: string): string | undefined {
  const value = args[key];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string') {
    throw new ParadeskError(ErrorCodes.INVALID_REQUEST, `Argument \`${key}\` must be a string`);
  }
  return value;
}

function reqNumber(args: JsonObject, key: string, integer = false): number {
  const value = args[key];
  if (typeof value !== 'number' || !Number.isFinite(value) || (integer && !Number.isInteger(value))) {
    throw new ParadeskError(ErrorCodes.INVALID_REQUEST, `Missing or invalid ${integer ? 'integer' : 'number'} argument \`${key}\``);
  }
  return value;
}

function optNumber(args: JsonObject, key: string, integer = false): number | undefined {
  const value = args[key];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'number' || !Number.isFinite(value) || (integer && !Number.isInteger(value))) {
    throw new ParadeskError(ErrorCodes.INVALID_REQUEST, `Argument \`${key}\` must be a ${integer ? 'finite integer' : 'finite number'}`);
  }
  return value;
}

function optBoolean(args: JsonObject, key: string): boolean | undefined {
  const value = args[key];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'boolean') {
    throw new ParadeskError(ErrorCodes.INVALID_REQUEST, `Argument \`${key}\` must be a boolean`);
  }
  return value;
}

function buildBrowserAction(args: JsonObject): BrowserAction {
  const name = reqString(args, 'action');
  switch (name) {
    case 'navigate':
      return { action: 'navigate', url: reqString(args, 'url') };
    case 'click': {
      const selector = optString(args, 'selector');
      const x = optNumber(args, 'x');
      const y = optNumber(args, 'y');
      if (!selector && (x === undefined || y === undefined)) {
        throw new ParadeskError(ErrorCodes.INVALID_REQUEST, 'click requires `selector` or both `x` and `y`');
      }
      return { action: 'click', ...(selector ? { selector } : {}), ...(x !== undefined && y !== undefined ? { x, y } : {}) };
    }
    case 'type': {
      const text = reqString(args, 'text');
      const selector = optString(args, 'selector');
      return { action: 'type', text, ...(selector ? { selector } : {}) };
    }
    case 'eval':
      return { action: 'eval', expression: reqString(args, 'expression') };
    case 'snapshot':
      return { action: 'snapshot' };
    case 'screenshot': {
      const out = optString(args, 'out');
      const format = optString(args, 'format');
      if (format !== undefined && format !== 'png' && format !== 'jpeg') {
        throw new ParadeskError(ErrorCodes.INVALID_REQUEST, '`format` must be png or jpeg');
      }
      const quality = optNumber(args, 'quality');
      return { action: 'screenshot', ...(out ? { out } : {}), ...(format ? { format } : {}), ...(quality !== undefined ? { quality } : {}) };
    }
    case 'upload-file': {
      const selector = reqString(args, 'selector');
      const files = args.files;
      if (!Array.isArray(files) || files.length === 0 || files.some((f) => typeof f !== 'string' || f.length === 0)) {
        throw new ParadeskError(ErrorCodes.INVALID_REQUEST, 'upload-file requires a non-empty `files` array of strings');
      }
      return { action: 'upload-file', selector, files: files as string[] };
    }
    case 'press-key':
      return { action: 'press-key', key: reqString(args, 'key') };
    case 'wait': {
      const selector = optString(args, 'selector');
      const text = optString(args, 'text');
      const expression = optString(args, 'expression');
      if (!selector && text === undefined && !expression) {
        throw new ParadeskError(ErrorCodes.INVALID_REQUEST, 'wait requires `selector`, `text`, or `expression`');
      }
      const timeoutMs = optNumber(args, 'timeoutMs', true);
      return { action: 'wait', ...(selector ? { selector } : {}), ...(text !== undefined ? { text } : {}), ...(expression ? { expression } : {}), ...(timeoutMs !== undefined ? { timeoutMs } : {}) };
    }
    default:
      throw new ParadeskError(ErrorCodes.INVALID_REQUEST, `Unknown browser action \`${name}\``);
  }
}

function buildNativeAction(args: JsonObject): { command: NativeCommand; args: Record<string, string | number | boolean | undefined> } {
  const command = reqString(args, 'command') as NativeCommand;
  if (!NATIVE_ACTIONS.includes(command)) {
    throw new ParadeskError(ErrorCodes.INVALID_REQUEST, `Unknown native action \`${command}\`; expected one of ${NATIVE_ACTIONS.join(', ')}`);
  }
  const payload: Record<string, string | number | boolean | undefined> = {};
  for (const key of ['pid', 'windowId', 'index', 'x', 'y', 'dy', 'dx', 'timeoutMs', 'pollMs', 'humanIdleMs', 'settleMs', 'sliceMs'] as const) {
    const value = optNumber(args, key, key !== 'x' && key !== 'y' && key !== 'dy' && key !== 'dx' && key !== 'settleMs');
    if (value !== undefined) payload[key] = value;
  }
  for (const key of ['value', 'text', 'key', 'unit', 'windowTitle', 'delivery'] as const) {
    const value = optString(args, key);
    if (value !== undefined) payload[key] = value;
  }
  if (payload.delivery !== undefined && !['background', 'focus-without-raise', 'micro-slice'].includes(String(payload.delivery))) {
    throw new ParadeskError(ErrorCodes.INVALID_REQUEST, '`delivery` must be `background`, `focus-without-raise`, or `micro-slice`');
  }
  if (payload.settleMs !== undefined && (Number(payload.settleMs) < 0 || Number(payload.settleMs) > 5000)) {
    throw new ParadeskError(ErrorCodes.INVALID_REQUEST, '`settleMs` must be between 0 and 5000');
  }
  if (payload.sliceMs !== undefined && Number(payload.sliceMs) < 0) {
    throw new ParadeskError(ErrorCodes.INVALID_REQUEST, '`sliceMs` must be >= 0');
  }
  const dryRun = optBoolean(args, 'dryRun');
  if (dryRun !== undefined) payload.dryRun = dryRun;
  payload.pid = reqNumber(args, 'pid', true);
  if (command === 'wait') {
    if (payload.text === undefined && payload.windowTitle === undefined) {
      throw new ParadeskError(ErrorCodes.INVALID_REQUEST, 'wait requires `text` or `windowTitle`');
    }
  } else {
    payload.windowId = reqNumber(args, 'windowId', true);
  }
  return { command, args: payload };
}

function textResult(data: unknown): MCPToolCallResult {
  const structured = data && typeof data === 'object' && !Array.isArray(data) ? (data as JsonObject) : undefined;
  return {
    content: [{ type: 'text', text: JSON.stringify(data) }],
    ...(structured ? { structuredContent: structured } : {}),
    isError: false,
  };
}

function errorResult(err: ParadeskError): MCPToolCallResult {
  const shape = { ok: false, error: err.toShape() };
  return {
    content: [{ type: 'text', text: JSON.stringify(shape) }],
    structuredContent: shape,
    isError: true,
  };
}

async function callTool(client: DaemonClient, name: string, rawArgs: unknown): Promise<MCPToolCallResult> {
  const args = rawArgs === undefined || rawArgs === null ? {} : asObject(rawArgs);
  if (!args) throw new ParadeskError(ErrorCodes.INVALID_REQUEST, 'Tool arguments must be an object');
  try {
    switch (name) {
      case 'paradesk_status':
        return textResult(await client.status());
      case 'paradesk_browser_open': {
        const url = optString(args, 'url');
        const workerId = optString(args, 'workerId') ?? 'mcp';
        const ttlMs = optNumber(args, 'ttlMs', true);
        return textResult(
          await client.openBrowser({ workerId, ...(url !== undefined ? { url } : {}), ...(ttlMs !== undefined ? { ttlMs } : {}) }),
        );
      }
      case 'paradesk_browser_action': {
        const sessionId = reqString(args, 'sessionId');
        const action = buildBrowserAction(args);
        return textResult(await client.browserAction(sessionId, action));
      }
      case 'paradesk_browser_close':
        return textResult(await client.closeBrowser(reqString(args, 'sessionId')));
      case 'paradesk_native_apps':
        return textResult(await client.nativeExec({ command: 'apps', args: {} }));
      case 'paradesk_native_windows': {
        const app = optString(args, 'app');
        const pid = optNumber(args, 'pid', true);
        const allLayers = optBoolean(args, 'allLayers');
        return textResult(
          await client.nativeExec({
            command: 'windows',
            args: { ...(app !== undefined ? { app } : {}), ...(pid !== undefined ? { pid } : {}), ...(allLayers !== undefined ? { allLayers } : {}) },
          }),
        );
      }
      case 'paradesk_native_tree': {
        const input: NativeTreeInput = { pid: reqNumber(args, 'pid', true) };
        const windowId = optNumber(args, 'windowId', true);
        const maxDepth = optNumber(args, 'maxDepth', true);
        const maxNodes = optNumber(args, 'maxNodes', true);
        const query = optString(args, 'query');
        if (windowId !== undefined) input.windowId = windowId;
        if (maxDepth !== undefined) input.maxDepth = maxDepth;
        if (maxNodes !== undefined) input.maxNodes = maxNodes;
        if (query !== undefined) input.query = query;
        const noManualAx = optBoolean(args, 'noManualAx');
        if (noManualAx !== undefined) input.noManualAx = noManualAx;
        return textResult(await client.nativeExec({ command: 'tree', args: input as unknown as Record<string, string | number | boolean | undefined> }));
      }
      case 'paradesk_probe_app': {
        const app = reqString(args, 'app');
        const pid = optNumber(args, 'pid', true);
        return textResult(await client.probeApp({ app, ...(pid !== undefined ? { pid } : {}) }));
      }
      case 'paradesk_native_screenshot': {
        const input: NativeScreenshotInput = { windowId: reqNumber(args, 'windowId', true) };
        const out = optString(args, 'out');
        const format = optString(args, 'format');
        const quality = optNumber(args, 'quality');
        if (out !== undefined) input.out = out;
        if (format !== undefined) input.format = format as 'png' | 'jpeg';
        if (quality !== undefined) input.quality = quality;
        return textResult(await client.nativeExec({ command: 'screenshot', args: input as unknown as Record<string, string | number | boolean | undefined> }));
      }
      case 'paradesk_native_action': {
        const { command, args: payload } = buildNativeAction(args);
        return textResult(await client.nativeExec({ command, args: payload }));
      }
      default:
        throw new ParadeskError(ErrorCodes.NOT_FOUND, `Unknown tool: ${name}`);
    }
  } catch (err) {
    return errorResult(toParadeskError(err));
  }
}

function rpcError(id: unknown, code: number, message: string, data?: unknown): JsonObject {
  return { jsonrpc: '2.0', id: id === undefined ? null : id, error: { code, message, ...(data !== undefined ? { data } : {}) } };
}

function rpcResult(id: unknown, result: unknown): JsonObject {
  return { jsonrpc: '2.0', id, result };
}

export async function runMcpStdioServer(options: MCPServerOptions = {}): Promise<void> {
  const socketPath = options.socketPath ?? defaultSocketPath();
  const cdpUrl = options.cdpUrl ?? defaultCdpUrl();
  const client = new DaemonClient({ socketPath, cdpUrl, timeoutMs: 120000 });
  const input = options.input ?? process.stdin;
  const output = options.output ?? process.stdout;

  const send = (message: JsonObject): void => {
    output.write(`${JSON.stringify(message)}\n`);
  };

  const handleRequest = async (message: JsonObject): Promise<void> => {
    const method = message.method;
    const id = message.id;
    const isNotification = !('id' in message) || message.id === undefined;
    const params = asObject(message.params) ?? {};

    if (typeof method !== 'string') {
      if (!isNotification) send(rpcError(id, -32600, 'Invalid Request: missing method'));
      return;
    }
    // Notifications never receive a response.
    if (method.startsWith('notifications/')) return;

    try {
      switch (method) {
        case 'initialize': {
          const requested = typeof params.protocolVersion === 'string' ? params.protocolVersion : undefined;
          const protocolVersion = requested && SUPPORTED_PROTOCOL_VERSIONS.includes(requested) ? requested : LATEST_PROTOCOL_VERSION;
          send(
            rpcResult(id, {
              protocolVersion,
              capabilities: { tools: { listChanged: false } },
              serverInfo: { name: 'paradesk', version: PARADESK_VERSION },
              instructions:
                'Paradesk exposes Chrome/Electron background-tab automation (Engine A) and macOS native window capture/AX/directed input (Engine B). All actions are scoped to resources opened via paradesk_browser_open or targeted at explicit native windows. Atomic native actions protect the user clipboard and focus.',
            }),
          );
          return;
        }
        case 'ping':
          send(rpcResult(id, {}));
          return;
        case 'tools/list':
          send(rpcResult(id, { tools: TOOL_DEFINITIONS }));
          return;
        case 'tools/call': {
          const name = params.name;
          if (typeof name !== 'string') {
            send(rpcError(id, -32602, 'Invalid params: missing tool name'));
            return;
          }
          if (!TOOL_DEFINITIONS.some((t) => t.name === name)) {
            send(rpcError(id, -32602, `Unknown tool: ${name}`));
            return;
          }
          const result = await callTool(client, name, params.arguments);
          send(rpcResult(id, result));
          return;
        }
        default:
          if (!isNotification) send(rpcError(id, -32601, `Method not found: ${method}`));
          return;
      }
    } catch (err) {
      if (isNotification) return;
      if (err instanceof ParadeskError) {
        send(rpcError(id, -32602, err.message, err.toShape()));
      } else {
        const pe = toParadeskError(err);
        send(rpcError(id, -32603, pe.message, pe.toShape()));
      }
    }
  };

  const rl = readline.createInterface({ input, crlfDelay: Infinity, terminal: false });
  const pending = new Set<Promise<void>>();

  for await (const rawLine of rl) {
    const line = rawLine.trim();
    if (!line) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      send(rpcError(null, -32700, 'Parse error: invalid JSON'));
      continue;
    }
    if (Array.isArray(parsed)) {
      send(rpcError(null, -32600, 'Invalid Request: batch messages are not supported'));
      continue;
    }
    const message = asObject(parsed);
    if (!message || message.jsonrpc !== '2.0') {
      send(rpcError(message?.id, -32600, 'Invalid Request: expected JSON-RPC 2.0 object'));
      continue;
    }
    const task = handleRequest(message)
      .catch((err) => {
        const pe = toParadeskError(err);
        if (message.id !== undefined) send(rpcError(message.id, -32603, pe.message, pe.toShape()));
      })
      .finally(() => {
        pending.delete(task);
      });
    pending.add(task);
  }

  await Promise.allSettled([...pending]);
}

function isMainModule(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return path.resolve(entry) === fileURLToPath(import.meta.url);
  } catch {
    return false;
  }
}

if (isMainModule()) {
  runMcpStdioServer({
    socketPath: process.env.PARADESK_SOCKET || defaultSocketPath(),
    cdpUrl: process.env.PARADESK_CDP_URL || defaultCdpUrl(),
  }).then(
    () => process.exit(0),
    (err) => {
      const pe = toParadeskError(err);
      process.stderr.write(`paradesk mcp fatal [${pe.code}]: ${pe.message}\n`);
      process.exit(1);
    },
  );
}
