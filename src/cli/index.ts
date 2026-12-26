#!/usr/bin/env node
import { ErrorCodes, ParadeskError, toParadeskError } from '../errors.js';
import { DaemonClient, defaultCdpUrl, defaultSocketPath } from '../daemon/client.js';
import { PARADESK_VERSION, type BrowserAction, type BrowserActionResult, type BrowserSessionInfo, type DaemonStatus, type NativeActionInput, type NativeCommand, type ProbeAppResult } from '../types.js';

const USAGE = `paradesk — parallel desktop engine CLI (Chrome CDP + macOS native)

GLOBAL
  paradesk status [--json]                         Daemon + engine + lock telemetry
  paradesk probe-app --app <name|bundleId> [--pid <pid>] [--json]
                                                   Read-only smart channel probe (CDP / native_ax / native_coords)
  paradesk health [--json]                         Liveness check
  paradesk daemon start|stop|status                Manage paradeskd (auto-started on demand)
  paradesk mcp                                     Run stdio MCP server
  paradesk --version | --help
  Global flags: --json, --socket <path>, --cdp-url <url>

ENGINE A — Chrome/Electron CDP background tabs
  paradesk browser open [url] [--worker <id>] [--ttl <ms>] [--cdp-url <url>]
  paradesk browser act <sessionId> navigate <url> | --url <url>
  paradesk browser act <sessionId> click (--selector <css> | --x <n> --y <n>)
  paradesk browser act <sessionId> type --text <text> [--selector <css>]
  paradesk browser act <sessionId> eval <expression> | --expression <js>
  paradesk browser act <sessionId> snapshot
  paradesk browser act <sessionId> screenshot [--out <path>] [--format png|jpeg]
  paradesk browser act <sessionId> wait [--selector <css>] [--text <text>] [--expression <js>] [--timeout <ms>]
  paradesk browser act <sessionId> upload-file --selector <css> (--file <path> | --files <p1,p2>)
  paradesk browser act <sessionId> press-key --key <combo>
  paradesk browser heartbeat <sessionId> [--ttl <ms>]
  paradesk browser list [--json]
  paradesk browser close <sessionId>

ENGINE B — macOS native helper (paradesk-native)
  paradesk native permissions | apps | frontmost
  paradesk native windows [--app <bundleId|name>] [--pid <pid>] [--all-layers]
  paradesk native tree --pid <pid> [--window-id <id>] [--max-depth <n>] [--max-nodes <n>] [--query <text>] [--no-manual-ax]
  paradesk native screenshot --window-id <id> [--out <path>] [--format png|jpeg]
  paradesk native click --pid <pid> --window-id <id> (--index <n> | --x <x> --y <y>) [--delivery background|focus-without-raise|micro-slice]
  paradesk native set-value --pid <pid> --window-id <id> --index <n> --value <text>
  paradesk native type --pid <pid> --window-id <id> --text <text> [--delivery ...]
  paradesk native scroll --pid <pid> --window-id <id> --x <x> --y <y> --dy <int> [--dx <int>] [--unit pixel|line] [--delivery ...]
  paradesk native press-key --pid <pid> --window-id <id> --key <combo> [--delivery ...]
  paradesk native wait --pid <pid> [--window-id <id>] (--text <substr> | --window-title <substr>) [--timeout-ms <ms>] [--poll-ms <ms>]
  paradesk native atomic-paste --pid <pid> --window-id <id> --text <text> [--delivery ...] [--settle-ms <ms>] [--slice-ms <ms>] [--human-idle-ms <ms>] [--dry-run]
  paradesk native atomic-hotkey --pid <pid> --window-id <id> --key <combo> [--delivery ...] [--settle-ms <ms>] [--slice-ms <ms>] [--human-idle-ms <ms>] [--dry-run]
  Native commands go through the daemon so window locks / micro-slice locks and /status telemetry apply.
`;

const BOOLEAN_FLAGS = new Set(['json', 'dry-run', 'all-layers', 'help', 'version', 'no-manual-ax']);

interface ParsedArgv {
  positionals: string[];
  flags: Record<string, string | boolean>;
}

function parseArgv(argv: string[]): ParsedArgv {
  const positionals: string[] = [];
  const flags: Record<string, string | boolean> = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--') {
      positionals.push(...argv.slice(i + 1));
      break;
    }
    if (arg === '-h') flags.help = true;
    else if (arg === '-v') flags.version = true;
    else if (arg.startsWith('--')) {
      const body = arg.slice(2);
      const eq = body.indexOf('=');
      if (eq >= 0) {
        flags[body.slice(0, eq)] = body.slice(eq + 1);
      } else if (BOOLEAN_FLAGS.has(body)) {
        flags[body] = true;
      } else if (i + 1 < argv.length && !argv[i + 1].startsWith('--')) {
        flags[body] = argv[++i];
      } else {
        flags[body] = true;
      }
    } else {
      positionals.push(arg);
    }
  }
  return { positionals, flags };
}

function flagString(flags: Record<string, string | boolean>, name: string): string | undefined {
  const value = flags[name];
  if (value === undefined) return undefined;
  if (typeof value !== 'string') {
    throw new ParadeskError(ErrorCodes.INVALID_REQUEST, `--${name} requires a value`);
  }
  return value;
}

function requiredFlagString(flags: Record<string, string | boolean>, name: string): string {
  const value = flagString(flags, name);
  if (value === undefined) {
    throw new ParadeskError(ErrorCodes.INVALID_REQUEST, `Missing required --${name}`);
  }
  return value;
}

function flagNumber(
  flags: Record<string, string | boolean>,
  name: string,
  options: { required?: boolean; integer?: boolean } = {},
): number | undefined {
  const raw = flags[name];
  if (raw === undefined) {
    if (options.required) throw new ParadeskError(ErrorCodes.INVALID_REQUEST, `Missing required --${name}`);
    return undefined;
  }
  if (typeof raw !== 'string' || raw.trim() === '') {
    throw new ParadeskError(ErrorCodes.INVALID_REQUEST, `--${name} requires a numeric value`);
  }
  const num = Number(raw);
  if (!Number.isFinite(num) || (options.integer && !Number.isInteger(num))) {
    throw new ParadeskError(ErrorCodes.INVALID_REQUEST, `--${name} must be a ${options.integer ? 'finite integer' : 'finite number'}, got \`${raw}\``);
  }
  return num;
}

function flagBool(flags: Record<string, string | boolean>, name: string): boolean {
  const raw = flags[name];
  if (raw === undefined) return false;
  if (typeof raw === 'boolean') return raw;
  return raw === '1' || raw.toLowerCase() === 'true' || raw.toLowerCase() === 'yes';
}

function printJson(value: unknown): void {
  process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);
}

function printResult(action: string, result: Record<string, unknown>): void {
  switch (action) {
    case 'navigate': {
      console.log(`navigated: ${String(result.url ?? '')}`);
      if (result.title) console.log(`title: ${String(result.title)}`);
      console.log(`readyState: ${String(result.readyState ?? 'unknown')}  committed: ${String(result.committed ?? false)}  reinjections: ${String(result.reinjections ?? 0)}  ${String(result.durationMs ?? 0)}ms`);
      return;
    }
    case 'eval': {
      const value = result.value;
      console.log(typeof value === 'string' ? value : JSON.stringify(value, null, 2));
      return;
    }
    case 'snapshot': {
      const snap = (result.snapshot ?? {}) as Record<string, any>;
      console.log(`title: ${snap.title ?? ''}`);
      console.log(`url: ${snap.url ?? ''}`);
      console.log(`readyState: ${snap.readyState ?? ''}  hasFocus: ${String(snap.hasFocus)}  visibility: ${snap.visibilityState ?? ''}`);
      const text = String(snap.text ?? '');
      console.log(`text (${snap.textLength ?? text.length} chars):\n${text.slice(0, 800)}${text.length > 800 ? '…' : ''}`);
      const interactive = Array.isArray(snap.interactive) ? snap.interactive : [];
      console.log(`interactive: ${interactive.length}/${snap.interactiveTotal ?? interactive.length}`);
      for (const el of interactive.slice(0, 25)) {
        const label = el.text || el.placeholder || el.ariaLabel || el.id || el.name || '';
        console.log(`  <${el.tag}${el.id ? `#${el.id}` : ''}> ${label}`.trimEnd());
      }
      return;
    }
    case 'screenshot': {
      if (result.path) console.log(`screenshot saved: ${String(result.path)}`);
      console.log(`format: ${String(result.format)}  bytes: ${String(result.bytes)}${result.width ? `  size: ${result.width}x${result.height}` : ''}  ${String(result.durationMs ?? 0)}ms`);
      if (result.base64) console.log(`base64: ${String(result.base64).length} chars`);
      return;
    }
    case 'click': {
      console.log(`click ok  target=${result.selector ?? `(${result.x},${result.y})`}  ${String(result.durationMs ?? 0)}ms`);
      return;
    }
    case 'type': {
      console.log(`typed ${String(result.typedLength ?? 0)} chars${result.selector ? ` into ${String(result.selector)}` : ''}  ${String(result.durationMs ?? 0)}ms`);
      return;
    }
    case 'wait': {
      console.log(`wait satisfied after ${String(result.waitedMs ?? 0)}ms (${String(result.polls ?? 0)} polls)`);
      return;
    }
    case 'upload-file': {
      const files = Array.isArray(result.files) ? result.files : [];
      console.log(`uploaded ${files.length} file(s) to ${String(result.selector ?? '')}: ${files.join(', ')}`);
      return;
    }
    case 'press-key': {
      console.log(`pressed ${String(result.key ?? '')} (key=${String(result.dispatchedKey ?? '')} code=${String(result.code ?? '')} modifiers=${String(result.modifiers ?? 0)})  ${String(result.durationMs ?? 0)}ms`);
      return;
    }
    default:
      printJson(result);
  }
}

function printProbe(p: ProbeAppResult): void {
  console.log(`probe-app: ${p.app}  pids=[${p.pids.join(',')}]  windows=${p.windows.count}${p.windows.primaryWindowId ? ` primary=${p.windows.primaryWindowId}` : ''}`);
  if (p.cdp.detected) {
    console.log(`cdp: detected port=${p.cdp.port ?? '-'} url=${p.cdp.url ?? '-'} source=${p.cdp.source ?? '-'}`);
  } else {
    console.log('cdp: not detected');
  }
  const a = p.accessibility;
  console.log(`accessibility: readable=${a.readable} nodes=${a.nodeCount} manualAxAttempted=${Boolean(a.manualAxAttempted)} manualAxImproved=${a.manualAxImproved} nodesBeforeManualAx=${a.nodesBeforeManualAx ?? 0}${a.actionableNodeCount !== undefined ? ` actionable=${a.actionableNodeCount}` : ''}`);
  console.log(`recommendedChannel: ${p.recommendedChannel}`);
  console.log(`reason: ${p.reason}`);
}

function printNative(command: string, data: unknown): void {
  if (command === 'permissions') {
    const p = data as Record<string, any>;
    console.log(`accessibility: ${p.accessibility}`);
    console.log(`screenRecording: ${p.screenRecording}`);
    console.log(`skylight: loaded=${p.skylight?.frameworkLoaded} available=${p.skylight?.available} symbols=${JSON.stringify(p.skylight?.symbols ?? {})}`);
    return;
  }
  if (command === 'frontmost') {
    const f = data as Record<string, any>;
    console.log(`frontmost: ${f.name} (pid ${f.pid}, ${f.bundleId ?? '-'})  isChrome=${f.isChrome}  hidIdleMs=${Math.round(Number(f.hidIdleMs ?? 0))}`);
    return;
  }
  if (command === 'apps') {
    const apps = (Array.isArray(data) ? data : []) as Array<Record<string, any>>;
    console.log(`apps: ${apps.length}`);
    for (const app of apps) {
      console.log(`${app.isActive ? '*' : ' '} ${String(app.pid).padStart(6)}  ${String(app.name).padEnd(24)} ${app.bundleId ?? '-'}  [${app.policy}]${app.isHidden ? ' hidden' : ''}`);
    }
    return;
  }
  if (command === 'windows') {
    const wins = (Array.isArray(data) ? data : []) as Array<Record<string, any>>;
    console.log(`windows: ${wins.length}`);
    for (const w of wins) {
      const b = w.bounds ?? {};
      console.log(`${String(w.windowId).padStart(8)}  pid=${String(w.pid).padEnd(6)} ${String(w.appName ?? '-').padEnd(18)} ${String(w.bounds ? `${b.width}x${b.height}+${b.x}+${b.y}` : '-').padEnd(18)} onScreen=${w.isOnScreen}  ${w.title ? `"${String(w.title).slice(0, 60)}"` : ''}`);
    }
    return;
  }
  if (command === 'tree') {
    const t = data as Record<string, any>;
    const nodes = (Array.isArray(t.nodes) ? t.nodes : []) as Array<Record<string, any>>;
    console.log(`tree pid=${t.pid} window=${t.windowId ?? '-'} app=${t.appName ?? '-'} nodes=${nodes.length} visited=${t.visited} matched=${t.matched} truncated=${t.truncated} manualAx=${Boolean(t.manualAxAttempted)} improved=${Boolean(t.manualAxImproved)} before=${t.nodesBeforeManualAx ?? 0} ${Number(t.durationMs ?? 0).toFixed(1)}ms`);
    for (const n of nodes) {
      const indent = '  '.repeat(Number(n.depth ?? 0));
      const title = n.title ? ` "${String(n.title).slice(0, 50)}"` : '';
      const value = n.value ? ` value="${String(n.value).slice(0, 40)}"` : '';
      const frame = n.frame ? ` @${n.frame.x},${n.frame.y} ${n.frame.width}x${n.frame.height}` : '';
      const actions = Array.isArray(n.actions) && n.actions.length > 0 ? ` actions=[${n.actions.join(',')}]` : '';
      console.log(`${indent}${n.index} ${n.role}${title}${value}${frame}${actions}`);
    }
    return;
  }
  if (command === 'screenshot') {
    const s = data as Record<string, any>;
    console.log(`screenshot window=${s.windowId} app=${s.appName ?? '-'} size=${s.width}x${s.height} format=${s.format} bytes=${s.bytes} ${Number(s.durationMs ?? 0).toFixed(1)}ms`);
    if (s.path) console.log(`path: ${s.path}`);
    console.log(`capturedInBackground=${s.capturedInBackground} frontmostChanged=${s.frontmostChanged}`);
    return;
  }
  if (command === 'scroll') {
    const s = data as Record<string, any>;
    console.log(`scroll window=${s.windowId} dy=${s.dy} dx=${s.dx ?? 0} unit=${s.unit} at=(${s.x},${s.y}) post=${s.postPath} delivery=${s.delivery ?? 'background'} focusActivated=${Boolean(s.focusActivated)} focusRestored=${s.focusRestored ?? true} frontmostChanged=${s.frontmostChanged} ${Number(s.durationMs ?? 0).toFixed(1)}ms`);
    return;
  }
  if (command === 'press-key') {
    const s = data as Record<string, any>;
    console.log(`press-key window=${s.windowId} key=${s.key} post=${s.postPath} delivery=${s.delivery ?? 'background'} focusActivated=${Boolean(s.focusActivated)} focusRestored=${s.focusRestored ?? true} frontmostChanged=${s.frontmostChanged} ${Number(s.durationMs ?? 0).toFixed(1)}ms`);
    return;
  }
  if (command === 'wait') {
    const s = data as Record<string, any>;
    const match = (s.match ?? {}) as Record<string, any>;
    console.log(`wait matched after ${s.elapsedMs}ms (${s.polls} polls) kind=${match.kind ?? '-'}${match.title ? ` title="${String(match.title).slice(0, 60)}"` : ''}${match.value ? ` value="${String(match.value).slice(0, 60)}"` : ''}`);
    return;
  }
  printJson(data);
}

function printBrowserSession(info: BrowserSessionInfo): void {
  console.log(`sessionId: ${info.sessionId}`);
  console.log(`workerId: ${info.workerId}`);
  console.log(`targetId: ${info.targetId}  (backgroundCreate=${info.backgroundCreate}, reinjections=${info.reinjections})`);
  console.log(`url: ${info.currentUrl ?? info.initialUrl}`);
  if (info.title) console.log(`title: ${info.title}`);
  console.log(`ttlMs: ${info.ttlMs}  expiresInMs: ${Math.max(0, info.expiresAt - Date.now())}`);
}

function printStatus(status: DaemonStatus): void {
  console.log(`paradeskd ${status.version}  pid=${status.pid}  uptime=${(status.uptimeMs / 1000).toFixed(1)}s`);
  console.log(`socket: ${status.socketPath}`);
  console.log(`cdp: ${status.defaultCdpUrl}  ok=${status.cdpProbe.ok}${status.cdpProbe.browser ? `  ${status.cdpProbe.browser}` : ''}${status.cdpProbe.error ? `  error=${status.cdpProbe.error}` : ''}`);
  console.log(`sessions: ${status.counts.sessions}  ownedTabs: ${status.counts.ownedTabs}  activeOperations: ${status.counts.activeOperations}`);
  for (const s of status.sessions) {
    console.log(`  session ${s.sessionId}  worker=${s.workerId}  target=${s.targetId}  actions=${s.actions}  expiresInMs=${Math.max(0, s.expiresAt - Date.now())}`);
  }
  for (const op of status.activeOperations) {
    console.log(`  active ${op.kind}:${op.action}  ${op.windowKey ?? op.sessionId ?? ''}  +${Date.now() - op.startedAt}ms`);
  }
  const w = status.locks.windowStats;
  const m = status.locks.microSlice;
  console.log(`window locks: active=${w.active} queued=${w.queued} acquired=${w.acquired} maxConcurrent=${w.maxConcurrent} maxHold=${w.maxHoldMs.toFixed(1)}ms`);
  console.log(`micro-slice: active=${m.active} queued=${m.queued} samples=${m.samples} p50=${m.p50DurationMs ?? '-'}ms p95=${m.p95DurationMs ?? '-'}ms max=${m.maxDurationMs ?? '-'}ms`);
  console.log(`native: built=${status.native.built}${status.native.binaryPath ? `  bin=${status.native.binaryPath}` : ''}${status.native.permissions ? `  accessibility=${status.native.permissions.accessibility} screenRecording=${status.native.permissions.screenRecording} skylight=${status.native.permissions.skylight.available}` : ''}`);
}

async function main(argv: string[]): Promise<number> {
  const { positionals, flags } = parseArgv(argv);
  const json = flagBool(flags, 'json');
  const socketPath = flagString(flags, 'socket') ?? defaultSocketPath();
  const cdpUrl = flagString(flags, 'cdp-url') ?? defaultCdpUrl();
  const client = new DaemonClient({ socketPath, cdpUrl });
  const command = positionals[0];

  if (flags.help || command === 'help' || command === undefined) {
    process.stdout.write(USAGE);
    return 0;
  }
  if (flags.version || command === 'version') {
    if (json) printJson({ version: PARADESK_VERSION });
    else console.log(PARADESK_VERSION);
    return 0;
  }

  if (command === 'status') {
    const status = await client.status();
    if (json) printJson(status);
    else printStatus(status);
    return 0;
  }

  if (command === 'health') {
    await client.ensureDaemon();
    const health = await client.health();
    if (json) printJson(health);
    else console.log(`paradeskd ${health.version} alive (pid ${health.pid}) at ${health.socketPath}`);
    return 0;
  }

  if (command === 'daemon') {
    const sub = positionals[1];
    if (sub === 'start') {
      await client.ensureDaemon();
      const status = await client.status();
      if (json) printJson(status);
      else console.log(`paradeskd ready at ${socketPath} (pid ${status.pid})`);
      return 0;
    }
    if (sub === 'stop') {
      const probe = new DaemonClient({ socketPath, cdpUrl, autoStart: false });
      let status: DaemonStatus;
      try {
        status = await probe.status();
      } catch (err) {
        if (err instanceof ParadeskError && err.code === ErrorCodes.DAEMON_UNAVAILABLE) {
          if (json) printJson({ ok: true, stopped: false, message: 'paradeskd is not running' });
          else console.log('paradeskd is not running');
          return 0;
        }
        throw err;
      }
      try {
        process.kill(status.pid, 'SIGTERM');
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'ESRCH') throw err;
      }
      const deadline = Date.now() + 8000;
      while (Date.now() < deadline) {
        if (!(await probe.isAlive(300))) break;
        await new Promise((r) => setTimeout(r, 100));
      }
      const stopped = !(await probe.isAlive(300));
      if (json) printJson({ ok: true, stopped, pid: status.pid });
      else console.log(stopped ? `paradeskd stopped (pid ${status.pid})` : `sent SIGTERM to pid ${status.pid}, still shutting down`);
      return stopped ? 0 : 1;
    }
    if (sub === 'status') {
      const status = await client.status();
      if (json) printJson(status);
      else printStatus(status);
      return 0;
    }
    throw new ParadeskError(ErrorCodes.INVALID_REQUEST, `Unknown daemon subcommand \`${sub ?? ''}\`; use start|stop|status`);
  }

  if (command === 'probe-app') {
    const app = flagString(flags, 'app');
    const pid = flagNumber(flags, 'pid', { integer: true });
    if (!app && pid === undefined) {
      throw new ParadeskError(ErrorCodes.INVALID_REQUEST, 'Usage: paradesk probe-app --app <name|bundleId> [--pid <pid>]');
    }
    const result: ProbeAppResult = await client.probeApp({ ...(app ? { app } : {}), ...(pid !== undefined ? { pid } : {}) });
    if (json) printJson(result);
    else printProbe(result);
    return 0;
  }

  if (command === 'browser') {
    return await handleBrowser(positionals.slice(1), flags, json, client);
  }

  if (command === 'native') {
    return await handleNative(positionals.slice(1), flags, json, client);
  }

  if (command === 'mcp') {
    const { runMcpStdioServer } = await import('../mcp/server.js');
    await runMcpStdioServer({ socketPath, cdpUrl });
    return 0;
  }

  throw new ParadeskError(ErrorCodes.INVALID_REQUEST, `Unknown command \`${command}\`. Run \`paradesk --help\`.`);
}

async function handleBrowser(
  rest: string[],
  flags: Record<string, string | boolean>,
  json: boolean,
  client: DaemonClient,
): Promise<number> {
  const sub = rest[0];
  if (sub === 'open') {
    const url = flagString(flags, 'url') ?? rest[1];
    const workerId = flagString(flags, 'worker') ?? `cli-${process.pid}`;
    const ttlMs = flagNumber(flags, 'ttl', { integer: true });
    const sessionCdpUrl = flagString(flags, 'cdp-url');
    const info = await client.openBrowser({ workerId, url, ttlMs, cdpUrl: sessionCdpUrl });
    if (json) printJson(info);
    else printBrowserSession(info);
    return 0;
  }
  if (sub === 'act') {
    const sessionId = rest[1];
    const actionName = rest[2];
    if (!sessionId || !actionName) {
      throw new ParadeskError(ErrorCodes.INVALID_REQUEST, 'Usage: paradesk browser act <sessionId> <action> [flags]');
    }
    let action: BrowserAction;
    switch (actionName) {
      case 'navigate': {
        const url = flagString(flags, 'url') ?? rest[3];
        if (!url) throw new ParadeskError(ErrorCodes.INVALID_REQUEST, 'navigate requires a URL (positional or --url)');
        action = { action: 'navigate', url };
        break;
      }
      case 'click': {
        const selector = flagString(flags, 'selector');
        const x = flagNumber(flags, 'x');
        const y = flagNumber(flags, 'y');
        if (!selector && (x === undefined || y === undefined)) {
          throw new ParadeskError(ErrorCodes.INVALID_REQUEST, 'click requires --selector or both --x and --y');
        }
        action = { action: 'click', ...(selector ? { selector } : {}), ...(x !== undefined ? { x, y } : {}) };
        break;
      }
      case 'type': {
        const text = requiredFlagString(flags, 'text');
        const selector = flagString(flags, 'selector');
        action = { action: 'type', text, ...(selector ? { selector } : {}) };
        break;
      }
      case 'eval': {
        const expression = flagString(flags, 'expression') ?? rest[3];
        if (!expression) throw new ParadeskError(ErrorCodes.INVALID_REQUEST, 'eval requires an expression (positional or --expression)');
        action = { action: 'eval', expression };
        break;
      }
      case 'snapshot':
        action = { action: 'snapshot' };
        break;
      case 'screenshot': {
        const out = flagString(flags, 'out');
        const format = flagString(flags, 'format') as 'png' | 'jpeg' | undefined;
        if (format && format !== 'png' && format !== 'jpeg') {
          throw new ParadeskError(ErrorCodes.INVALID_REQUEST, '--format must be png or jpeg');
        }
        const quality = flagNumber(flags, 'quality');
        action = { action: 'screenshot', ...(out ? { out } : {}), ...(format ? { format } : {}), ...(quality !== undefined ? { quality } : {}) };
        break;
      }
      case 'wait': {
        const selector = flagString(flags, 'selector');
        const text = flagString(flags, 'text');
        const expression = flagString(flags, 'expression');
        if (!selector && text === undefined && !expression) {
          throw new ParadeskError(ErrorCodes.INVALID_REQUEST, 'wait requires --selector, --text, or --expression');
        }
        const timeoutMs = flagNumber(flags, 'timeout', { integer: true });
        action = { action: 'wait', ...(selector ? { selector } : {}), ...(text !== undefined ? { text } : {}), ...(expression ? { expression } : {}), ...(timeoutMs !== undefined ? { timeoutMs } : {}) };
        break;
      }
      case 'upload-file': {
        const selector = flagString(flags, 'selector');
        if (!selector) throw new ParadeskError(ErrorCodes.INVALID_REQUEST, 'upload-file requires --selector <css>');
        const files: string[] = [];
        const filesFlag = flagString(flags, 'files');
        const fileFlag = flagString(flags, 'file');
        if (fileFlag) files.push(fileFlag);
        if (filesFlag) {
          for (const part of filesFlag.split(',')) {
            const trimmed = part.trim();
            if (trimmed) files.push(trimmed);
          }
        }
        for (const extra of rest.slice(3)) {
          if (extra.trim()) files.push(extra.trim());
        }
        if (files.length === 0) {
          throw new ParadeskError(ErrorCodes.INVALID_REQUEST, 'upload-file requires --file <path> or --files <p1,p2>');
        }
        action = { action: 'upload-file', selector, files };
        break;
      }
      case 'press-key': {
        const key = flagString(flags, 'key') ?? rest[3];
        if (!key) throw new ParadeskError(ErrorCodes.INVALID_REQUEST, 'press-key requires --key <combo>');
        action = { action: 'press-key', key };
        break;
      }
      default:
        throw new ParadeskError(ErrorCodes.INVALID_REQUEST, `Unknown browser action \`${actionName}\`; use navigate|click|type|eval|snapshot|screenshot|wait|upload-file|press-key`);
    }
    const result = await client.browserAction(sessionId, action);
    if (json) printJson(result);
    else printResult(action.action, result as unknown as Record<string, unknown>);
    return 0;
  }
  if (sub === 'list') {
    const sessions = await client.listSessions();
    if (json) printJson({ sessions });
    else if (sessions.length === 0) console.log('no active browser sessions');
    else for (const s of sessions) console.log(`${s.sessionId}  worker=${s.workerId}  target=${s.targetId}  url=${s.currentUrl ?? s.initialUrl}  actions=${s.actions}  expiresInMs=${Math.max(0, s.expiresAt - Date.now())}`);
    return 0;
  }
  if (sub === 'heartbeat') {
    const sessionId = rest[1];
    if (!sessionId) throw new ParadeskError(ErrorCodes.INVALID_REQUEST, 'Usage: paradesk browser heartbeat <sessionId> [--ttl <ms>]');
    const ttlMs = flagNumber(flags, 'ttl', { integer: true });
    const info = await client.heartbeat(sessionId, ttlMs);
    if (json) printJson(info);
    else console.log(`heartbeat ok: session ${info.sessionId} expiresInMs=${Math.max(0, info.expiresAt - Date.now())}`);
    return 0;
  }
  if (sub === 'close') {
    const sessionId = rest[1];
    if (!sessionId) throw new ParadeskError(ErrorCodes.INVALID_REQUEST, 'Usage: paradesk browser close <sessionId>');
    const result = await client.closeBrowser(sessionId);
    if (json) printJson(result);
    else console.log(`closed session ${result.sessionId} (target ${result.targetId}, closed=${result.closed})${result.closeError ? ` warning=${result.closeError}` : ''}`);
    return 0;
  }
  throw new ParadeskError(ErrorCodes.INVALID_REQUEST, `Unknown browser subcommand \`${sub ?? ''}\`; use open|act|list|heartbeat|close`);
}

const NATIVE_HELP = 'permissions | apps | frontmost | windows | tree | screenshot | click | set-value | type | scroll | press-key | wait | atomic-paste | atomic-hotkey';

async function handleNative(
  rest: string[],
  flags: Record<string, string | boolean>,
  json: boolean,
  client: DaemonClient,
): Promise<number> {
  const command = rest[0];
  if (!command) throw new ParadeskError(ErrorCodes.INVALID_REQUEST, `Usage: paradesk native <command>; commands: ${NATIVE_HELP}`);
  const args: Record<string, unknown> = {};
  switch (command) {
    case 'permissions':
    case 'apps':
    case 'frontmost':
      break;
    case 'windows': {
      const app = flagString(flags, 'app');
      const pid = flagNumber(flags, 'pid', { integer: true });
      if (app !== undefined) args.app = app;
      if (pid !== undefined) args.pid = pid;
      if (flagBool(flags, 'all-layers')) args.allLayers = true;
      break;
    }
    case 'tree': {
      args.pid = flagNumber(flags, 'pid', { required: true, integer: true });
      const windowId = flagNumber(flags, 'window-id', { integer: true });
      const maxDepth = flagNumber(flags, 'max-depth', { integer: true });
      const maxNodes = flagNumber(flags, 'max-nodes', { integer: true });
      const query = flagString(flags, 'query');
      if (windowId !== undefined) args.windowId = windowId;
      if (maxDepth !== undefined) args.maxDepth = maxDepth;
      if (maxNodes !== undefined) args.maxNodes = maxNodes;
      if (query !== undefined) args.query = query;
      if (flagBool(flags, 'no-manual-ax')) args.noManualAx = true;
      break;
    }
    case 'screenshot': {
      args.windowId = flagNumber(flags, 'window-id', { required: true, integer: true });
      const out = flagString(flags, 'out');
      const format = flagString(flags, 'format');
      const quality = flagNumber(flags, 'quality');
      if (out !== undefined) args.out = out;
      if (format !== undefined) args.format = format;
      if (quality !== undefined) args.quality = quality;
      break;
    }
    case 'click': {
      args.pid = flagNumber(flags, 'pid', { required: true, integer: true });
      args.windowId = flagNumber(flags, 'window-id', { required: true, integer: true });
      const index = flagNumber(flags, 'index', { integer: true });
      const x = flagNumber(flags, 'x');
      const y = flagNumber(flags, 'y');
      if (index !== undefined) args.index = index;
      if (x !== undefined) args.x = x;
      if (y !== undefined) args.y = y;
      const delivery = flagString(flags, 'delivery');
      if (delivery !== undefined) args.delivery = delivery;
      break;
    }
    case 'set-value': {
      args.pid = flagNumber(flags, 'pid', { required: true, integer: true });
      args.windowId = flagNumber(flags, 'window-id', { required: true, integer: true });
      args.index = flagNumber(flags, 'index', { required: true, integer: true });
      args.value = requiredFlagString(flags, 'value');
      break;
    }
    case 'type': {
      args.pid = flagNumber(flags, 'pid', { required: true, integer: true });
      args.windowId = flagNumber(flags, 'window-id', { required: true, integer: true });
      args.text = requiredFlagString(flags, 'text');
      const delivery = flagString(flags, 'delivery');
      if (delivery !== undefined) args.delivery = delivery;
      break;
    }
    case 'scroll': {
      args.pid = flagNumber(flags, 'pid', { required: true, integer: true });
      args.windowId = flagNumber(flags, 'window-id', { required: true, integer: true });
      args.x = flagNumber(flags, 'x', { required: true });
      args.y = flagNumber(flags, 'y', { required: true });
      args.dy = flagNumber(flags, 'dy', { required: true, integer: true });
      const dx = flagNumber(flags, 'dx', { integer: true });
      const unit = flagString(flags, 'unit');
      if (dx !== undefined) args.dx = dx;
      if (unit !== undefined) args.unit = unit;
      const delivery = flagString(flags, 'delivery');
      if (delivery !== undefined) args.delivery = delivery;
      break;
    }
    case 'press-key': {
      args.pid = flagNumber(flags, 'pid', { required: true, integer: true });
      args.windowId = flagNumber(flags, 'window-id', { required: true, integer: true });
      args.key = requiredFlagString(flags, 'key');
      const delivery = flagString(flags, 'delivery');
      if (delivery !== undefined) args.delivery = delivery;
      break;
    }
    case 'wait': {
      args.pid = flagNumber(flags, 'pid', { required: true, integer: true });
      const windowId = flagNumber(flags, 'window-id', { integer: true });
      const text = flagString(flags, 'text');
      const windowTitle = flagString(flags, 'window-title');
      const timeoutMs = flagNumber(flags, 'timeout-ms', { integer: true });
      const pollMs = flagNumber(flags, 'poll-ms', { integer: true });
      if (windowId !== undefined) args.windowId = windowId;
      if (text !== undefined) args.text = text;
      if (windowTitle !== undefined) args.windowTitle = windowTitle;
      if (timeoutMs !== undefined) args.timeoutMs = timeoutMs;
      if (pollMs !== undefined) args.pollMs = pollMs;
      if (text === undefined && windowTitle === undefined) {
        throw new ParadeskError(ErrorCodes.INVALID_REQUEST, 'native wait requires --text <substr> or --window-title <substr>');
      }
      break;
    }
    case 'atomic-paste': {
      args.pid = flagNumber(flags, 'pid', { required: true, integer: true });
      args.windowId = flagNumber(flags, 'window-id', { required: true, integer: true });
      args.text = requiredFlagString(flags, 'text');
      const humanIdleMs = flagNumber(flags, 'human-idle-ms', { integer: true });
      if (humanIdleMs !== undefined) args.humanIdleMs = humanIdleMs;
      const delivery = flagString(flags, 'delivery');
      const settleMs = flagNumber(flags, 'settle-ms');
      const sliceMs = flagNumber(flags, 'slice-ms');
      if (delivery !== undefined) args.delivery = delivery;
      if (settleMs !== undefined) args.settleMs = settleMs;
      if (sliceMs !== undefined) args.sliceMs = sliceMs;
      if (flagBool(flags, 'dry-run')) args.dryRun = true;
      break;
    }
    case 'atomic-hotkey': {
      args.pid = flagNumber(flags, 'pid', { required: true, integer: true });
      args.windowId = flagNumber(flags, 'window-id', { required: true, integer: true });
      args.key = requiredFlagString(flags, 'key');
      const humanIdleMs = flagNumber(flags, 'human-idle-ms', { integer: true });
      if (humanIdleMs !== undefined) args.humanIdleMs = humanIdleMs;
      const delivery = flagString(flags, 'delivery');
      const settleMs = flagNumber(flags, 'settle-ms');
      const sliceMs = flagNumber(flags, 'slice-ms');
      if (delivery !== undefined) args.delivery = delivery;
      if (settleMs !== undefined) args.settleMs = settleMs;
      if (sliceMs !== undefined) args.sliceMs = sliceMs;
      if (flagBool(flags, 'dry-run')) args.dryRun = true;
      break;
    }
    default:
      throw new ParadeskError(ErrorCodes.INVALID_REQUEST, `Unknown native command \`${command}\`; commands: ${NATIVE_HELP}`);
  }

  const data = await client.nativeExec({ command: command as NativeCommand, args: args as Record<string, string | number | boolean | undefined> });
  if (json) printJson(data);
  else printNative(command, data);
  return 0;
}

const argv = process.argv.slice(2);
const wantsJson = argv.includes('--json');
try {
  const code = await main(argv);
  process.exit(code);
} catch (err) {
  const pe = toParadeskError(err);
  if (wantsJson) {
    printJson({ ok: false, error: pe.toShape() });
  } else {
    process.stderr.write(`Error [${pe.code}]: ${pe.message}\n`);
  }
  process.exit(pe.code === ErrorCodes.INVALID_REQUEST ? 2 : 1);
}
