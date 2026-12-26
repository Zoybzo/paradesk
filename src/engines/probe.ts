import { execFile } from 'node:child_process';
import { ErrorCodes, ParadeskError } from '../errors.js';
import type { NativeBridge } from './native/bridge.js';
import type { NativeTreeInput, ProbeAppResult } from '../types.js';

export interface ProbeAppInput {
  app: string;
  pid?: number;
}

export interface RunningApp {
  pid: number;
  name?: string;
  bundleId?: string;
}

interface WindowInfo {
  windowId: number;
  pid: number;
  title?: string;
  layer?: number;
  isOnScreen?: boolean;
  bounds?: { x: number; y: number; width: number; height: number };
}

interface TreeResult {
  nodes?: Array<Record<string, unknown>>;
  visited?: number;
  manualAxAttempted?: boolean;
  manualAxImproved?: boolean;
  nodesBeforeManualAx?: number;
}

function execText(command: string, args: string[], timeoutMs: number): Promise<string> {
  return new Promise((resolve) => {
    execFile(command, args, { timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024 }, (err, stdout) => {
      if (err) resolve('');
      else resolve(String(stdout ?? ''));
    });
  });
}

// Common product-name aliases for apps whose localized name or bundle id differs.
const APP_QUERY_ALIASES: Record<string, string[]> = {
  adrive: ['adrive', 'aliyun', 'aliyundrive', '阿里云盘'],
  baidunetdisk: ['baidunetdisk', '百度网盘'],
};

/** Normalize app names/bundle ids so `BaiduNetdisk_mac`, `BaiduNetdisk-mac` and `.app` suffixes match. */
function normalizeAppToken(value: string): string {
  return value
    .trim()
    .toLowerCase()
    .replace(/\.app$/, '')
    .replace(/[_\s]+/g, '-');
}

function appTokens(query: string): string[] {
  const base = normalizeAppToken(query);
  if (!base) return [];
  const aliases = APP_QUERY_ALIASES[base.replace(/-/g, '')] ?? APP_QUERY_ALIASES[base] ?? [];
  return [...new Set([base, ...aliases.map(normalizeAppToken)])].filter(Boolean);
}

export function matchApps(apps: RunningApp[], query: string, pid?: number): RunningApp[] {
  if (pid !== undefined) return apps.filter((a) => a.pid === pid);
  const tokens = appTokens(query);
  if (tokens.length === 0) return [];
  const normalized = apps.map((a) => ({
    app: a,
    name: normalizeAppToken(a.name ?? ''),
    bundle: normalizeAppToken(a.bundleId ?? ''),
  }));
  const exact = normalized.filter(
    ({ name, bundle }) => tokens.some((token) => bundle === token || name === token),
  );
  if (exact.length > 0) return exact.map((n) => n.app);
  return normalized
    .filter(({ name, bundle }) => tokens.some((token) => name.includes(token) || bundle.includes(token)))
    .map((n) => n.app);
}

/** Detect Chromium/Electron remote debugging flags from the process command line (read-only `ps`). */
async function detectCdpFromProcesses(pids: number[]): Promise<{ port?: number; source?: string; command?: string }> {
  if (pids.length === 0) return {};
  const pidList = pids.join(',');
  const output = await execText('/bin/ps', ['-ww', '-p', pidList, '-o', 'pid=,command='], 1500);
  for (const line of output.split('\n')) {
    const m = line.match(/--remote-debugging-port(?:=|\s+)(\d{2,5})\b/);
    if (m) {
      const port = Number.parseInt(m[1], 10);
      if (Number.isInteger(port) && port > 0 && port <= 65535) {
        return { port, source: 'process_command_line', command: line.trim() };
      }
    }
  }
  return {};
}

async function probeDebugEndpoint(port: number, timeoutMs = 1200): Promise<{ reachable: boolean; browser?: string; url?: string }> {
  const url = `http://127.0.0.1:${port}`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(`${url}/json/version`, { signal: controller.signal });
    if (!res.ok) return { reachable: false, url };
    const json = (await res.json()) as { Browser?: string; webSocketDebuggerUrl?: string };
    return { reachable: true, url, ...(json.Browser ? { browser: json.Browser } : {}) };
  } catch {
    return { reachable: false, url };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Read-only smart channel probe: combines running app/window discovery, process command-line CDP detection,
 * a reachability check of any advertised debugging port, and a shallow AX tree probe (with manual AX unlock).
 */
export async function probeApp(input: ProbeAppInput, native: NativeBridge): Promise<ProbeAppResult> {
  const query = typeof input?.app === 'string' ? input.app.trim() : '';
  if (!query && input?.pid === undefined) {
    throw new ParadeskError(ErrorCodes.INVALID_REQUEST, 'probe-app requires `app` (name or bundle id) or `pid`');
  }
  if (input.pid !== undefined && (!Number.isInteger(input.pid) || input.pid <= 0)) {
    throw new ParadeskError(ErrorCodes.INVALID_REQUEST, '`pid` must be a positive integer');
  }
  if (!native.isAvailable()) {
    throw new ParadeskError(ErrorCodes.NATIVE_BINARY_MISSING, 'paradesk-native binary is not available');
  }

  const rawApps = (await native.apps({ timeoutMs: 5000 }).catch(() => [])) as unknown;
  const apps: RunningApp[] = Array.isArray(rawApps)
    ? rawApps.map((a) => {
        const obj = a as Record<string, unknown>;
        return { pid: Number(obj.pid), name: obj.name as string | undefined, bundleId: obj.bundleId as string | undefined };
      })
    : [];
  const matched = matchApps(apps, query, input.pid);
  if (matched.length === 0) {
    throw new ParadeskError(
      ErrorCodes.NOT_FOUND,
      input.pid !== undefined ? `No running application with pid ${input.pid}` : `No running application matches "${query}"`,
      { app: query, pid: input.pid },
    );
  }
  const pids = matched.map((a) => a.pid);
  const appLabel = matched[0].name ?? query;

  const rawWindows = (await native.windows({ pid: pids[0] }).catch(async () => {
    const all = (await native.windows({}).catch(() => [])) as unknown;
    return Array.isArray(all) ? all.filter((w) => pids.includes(Number((w as Record<string, unknown>).pid))) : [];
  })) as unknown;
  const allWindows: WindowInfo[] = (Array.isArray(rawWindows) ? rawWindows : [])
    .map((w) => w as unknown as WindowInfo)
    .filter((w) => pids.includes(Number(w.pid)))
    .filter((w) => (w.layer ?? 0) === 0)
    .filter((w) => {
      const b = w.bounds;
      if (!b) return true;
      return b.width >= 80 && b.height >= 60;
    });
  // Prefer on-screen, titled, larger windows for the primary probe target.
  const ranked = [...allWindows].sort((a, b) => {
    const score = (w: WindowInfo) =>
      (w.isOnScreen ? 4 : 0) + (w.title ? 2 : 0) + Math.min(2, ((w.bounds?.width ?? 0) * (w.bounds?.height ?? 0)) / 400_000);
    return score(b) - score(a);
  });
  const primary = ranked[0];
  const windowIds = allWindows.map((w) => Number(w.windowId)).filter((id) => Number.isInteger(id) && id > 0);

  // CDP detection from process command line (does not touch the app).
  const cdpProc = await detectCdpFromProcesses(pids);
  let cdp: ProbeAppResult['cdp'] = { detected: false };
  if (cdpProc.port) {
    const endpoint = await probeDebugEndpoint(cdpProc.port);
    cdp = {
      detected: true,
      port: cdpProc.port,
      url: endpoint.url ?? `http://127.0.0.1:${cdpProc.port}`,
      source: endpoint.reachable ? `${cdpProc.source ?? 'process_command_line'}+reachable` : `${cdpProc.source ?? 'process_command_line'}+unreachable`,
    };
  }

  // Shallow read-only AX probe (allows the one-time manual accessibility unlock on Electron/Chromium).
  let readability: ProbeAppResult['accessibility'] = {
    readable: false,
    nodeCount: 0,
    manualAxImproved: false,
    nodesBeforeManualAx: 0,
    manualAxAttempted: false,
    actionableNodeCount: 0,
  };
  const readTree = async (args: NativeTreeInput): Promise<TreeResult> =>
    (await native.tree(args, { timeoutMs: 15_000 })) as unknown as TreeResult;
  try {
    let tree: TreeResult;
    try {
      tree = await readTree({
        pid: pids[0],
        ...(primary ? { windowId: Number(primary.windowId) } : {}),
        maxDepth: 6,
        maxNodes: 320,
      });
    } catch (windowErr) {
      // Some apps (for example Qt/Electron shells without AX windows) expose a
      // CG window that cannot be mapped to an AXWindow. Fall back to the
      // application-level tree so manual-AX diagnostics and menu-bar-only
      // content are still reported (readable stays false without an AXWindow).
      const errShape = windowErr as { code?: string; details?: { nativeCode?: string } } | null;
      const isWindowNotFound = errShape?.code === 'window_not_found' || errShape?.details?.nativeCode === 'window_not_found';
      if (!primary || !isWindowNotFound) throw windowErr;
      tree = await readTree({ pid: pids[0], maxDepth: 6, maxNodes: 320 });
    }
    const nodeList = Array.isArray(tree.nodes) ? tree.nodes : [];
    const nodeCount = nodeList.length;
    // Menu bar items alone are not useful window automation. Require at least one
    // real AXWindow root, otherwise (for example while the session is locked or
    // the app hides its windows from AX) report the window tree as unreadable.
    const hasWindowElement = nodeList.some((n) => n.role === 'AXWindow');
    const actionable = nodeList.filter((n) => {
      const actions = n.actions;
      return (Array.isArray(actions) && actions.length > 0) || Boolean(n.title) || Boolean(n.value);
    }).length;
    readability = {
      readable: hasWindowElement && nodeCount >= 3,
      nodeCount,
      manualAxImproved: Boolean(tree.manualAxImproved),
      nodesBeforeManualAx: typeof tree.nodesBeforeManualAx === 'number' ? tree.nodesBeforeManualAx : 0,
      manualAxAttempted: Boolean(tree.manualAxAttempted),
      actionableNodeCount: actionable,
    };
  } catch {
    // AX permission may be denied or the app may expose no AX windows; keep structured defaults.
  }

  let recommendedChannel: ProbeAppResult['recommendedChannel'];
  let reason: string;
  if (cdp.detected) {
    const reachable = cdp.source?.includes('reachable') && !cdp.source?.includes('unreachable');
    recommendedChannel = 'cdp';
    reason = reachable
      ? `Electron/Chromium remote debugging port ${cdp.port} is open; use Engine A CDP for background tabs, DOM upload and key input.`
      : `Remote debugging flag found on port ${cdp.port} but the endpoint is not reachable; relaunch the app with --remote-debugging-port for CDP automation.`;
  } else if (readability.readable && readability.nodeCount >= 3) {
    recommendedChannel = 'native_ax';
    const improved = readability.manualAxImproved
      ? ` (AX manual accessibility unlocked: ${readability.nodesBeforeManualAx ?? 0} -> ${readability.nodeCount} nodes)`
      : '';
    reason = `No CDP endpoint detected; Accessibility tree exposes ${readability.nodeCount} nodes${improved}; use AX tree + set-value/click for background control.`;
  } else {
    recommendedChannel = 'native_coords';
    const detail =
      readability.nodeCount === 0
        ? 'AX tree is empty'
        : `AX tree did not expose a usable window (${readability.nodeCount} non-window or shallow nodes)`;
    reason = `No CDP endpoint and ${detail}; fall back to coordinate click/type and screenshots.`;
  }

  return {
    app: appLabel,
    query: query || String(input.pid),
    pids,
    windows: {
      count: allWindows.length,
      windowIds,
      ...(primary ? { primaryWindowId: Number(primary.windowId) } : {}),
    },
    cdp,
    accessibility: readability,
    recommendedChannel,
    reason,
  };
}
