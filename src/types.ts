/**
 * Shared protocol types for Paradesk: sessions, daemon RPC, Engine A (Chrome CDP),
 * Engine B (macOS native) and status/capability reporting.
 */

export const PARADESK_VERSION = '0.2.0';

export interface ParadeskErrorShape {
  code: string;
  message: string;
  details?: Record<string, unknown>;
}

export type ApiResponse<T> = { ok: true; data: T } | { ok: false; error: ParadeskErrorShape };

export const DEFAULT_CDP_URL = 'http://127.0.0.1:9222';
export const DEFAULT_SOCKET_PATH = '~/.paradesk/paradesk.sock';
export const DEFAULT_TTL_MS = 5 * 60 * 1000;
export const DEFAULT_HUMAN_IDLE_MS = 1500;

// ---------------------------------------------------------------------------
// Engine A: Chrome / Electron CDP
// ---------------------------------------------------------------------------

export interface BrowserSessionInfo {
  sessionId: string;
  engine: 'browser';
  workerId: string;
  cdpUrl: string;
  targetId: string;
  cdpSessionId: string;
  initialUrl: string;
  currentUrl?: string;
  title?: string;
  createdAt: number;
  updatedAt: number;
  expiresAt: number;
  ttlMs: number;
  /** Whether Target.createTarget accepted `background: true` on first try. */
  backgroundCreate: boolean;
  /** How many times focus emulation + lifecycle active were (re)injected after navigation. */
  reinjections: number;
  actions: number;
  lastActionAt?: number;
  /** Non-fatal safeguard/cleanup warnings observed for this session. */
  warnings?: string[];
}

export interface OpenBrowserSessionRequest {
  workerId: string;
  url?: string;
  cdpUrl?: string;
  ttlMs?: number;
}

export type BrowserAction =
  | { action: 'navigate'; url: string }
  | { action: 'click'; selector?: string; x?: number; y?: number }
  | { action: 'type'; text: string; selector?: string }
  | { action: 'eval'; expression: string }
  | { action: 'snapshot' }
  | { action: 'screenshot'; out?: string; format?: 'png' | 'jpeg'; quality?: number }
  | { action: 'wait'; selector?: string; text?: string; expression?: string; timeoutMs?: number }
  | { action: 'upload-file'; selector: string; files: string[] }
  | { action: 'press-key'; key: string };

export type BrowserActionName = BrowserAction['action'];

export interface BrowserRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface InteractiveElement {
  tag: string;
  id?: string;
  name?: string;
  type?: string;
  role?: string;
  text?: string;
  value?: string;
  placeholder?: string;
  href?: string;
  ariaLabel?: string;
  visible: boolean;
  rect?: BrowserRect;
}

export interface BrowserSnapshot {
  title: string;
  url: string;
  readyState: string;
  hasFocus: boolean;
  visibilityState: string;
  text: string;
  interactive: InteractiveElement[];
  interactiveTotal?: number;
  interactiveTruncated: boolean;
  textLength?: number;
  counters?: Record<string, number>;
}

export interface BrowserActionResult {
  action: BrowserActionName;
  sessionId: string;
  targetId: string;
  durationMs: number;
  /** Action specific payload. */
  [key: string]: unknown;
}

/** Raw CDP response error (browser websocket / /json/version). */
export interface CdpProbeResult {
  ok: boolean;
  cdpUrl: string;
  browser?: string;
  webSocketDebuggerUrl?: string;
  error?: string;
}

// ---------------------------------------------------------------------------
// Engine B: macOS native (paradesk-native JSON envelope)
// ---------------------------------------------------------------------------

export interface NativeEnvelope<T> {
  ok: boolean;
  data?: T;
  error?: ParadeskErrorShape;
}

export interface NativeSkylightInfo {
  frameworkLoaded: boolean;
  available: boolean;
  symbols: Record<string, boolean>;
}

export interface NativePermissions {
  accessibility: boolean;
  screenRecording: boolean;
  skylight: NativeSkylightInfo;
  pid: number;
}

export interface NativeAppInfo {
  pid: number;
  bundleId: string | null;
  name: string;
  isActive: boolean;
  isHidden: boolean;
  policy: 'regular' | 'accessory' | 'prohibited' | 'unknown';
}

export interface NativeWindowBounds {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface NativeWindowInfo {
  windowId: number;
  pid: number;
  bundleId: string | null;
  appName: string | null;
  title: string | null;
  bounds: NativeWindowBounds;
  layer: number;
  isOnScreen: boolean;
  alpha: number;
}

export interface NativeAxNode {
  index: number;
  parentIndex: number | null;
  depth: number;
  role: string;
  subrole?: string;
  title?: string;
  value?: string;
  description?: string;
  identifier?: string;
  frame?: NativeWindowBounds;
  enabled?: boolean;
  focused?: boolean;
  actions: string[];
}

export interface NativeTreeResult {
  pid: number;
  windowId: number | null;
  appName: string | null;
  bundleId: string | null;
  nodes: NativeAxNode[];
  visited: number;
  truncated: boolean;
  matched: number;
  manualAxAttempted?: boolean;
  manualAxImproved?: boolean;
  nodesBeforeManualAx?: number;
  durationMs: number;
}

export interface NativeScreenshotResult {
  windowId: number;
  pid: number;
  appName: string | null;
  bundleId: string | null;
  title: string | null;
  width: number;
  height: number;
  format: 'png' | 'jpeg';
  bytes: number;
  path?: string;
  imageBase64?: string;
  durationMs: number;
  capturedInBackground: boolean;
}

export interface NativeFrontmostResult {
  pid: number;
  bundleId: string | null;
  name: string;
  isChrome: boolean;
  hidIdleMs: number;
  timestamp: number;
}

export interface NativeActionPlan {
  path: 'ax_press' | 'sl_post_to_pid' | 'cg_post_to_pid' | 'sl_key_post_to_pid' | 'cg_key_post_to_pid';
  pid: number;
  windowId: number;
  frontmostBefore: { pid: number; bundleId: string | null; name: string };
  frontmostAfter: { pid: number; bundleId: string | null; name: string };
  frontmostChanged: boolean;
  [key: string]: unknown;
}

export interface NativeAtomicResult {
  action: 'atomic-paste' | 'atomic-hotkey';
  pid: number;
  windowId: number;
  dryRun: boolean;
  key?: string;
  textLength?: number;
  humanIdleMsConfigured: number;
  humanIdleBeforeMs: number;
  waitedForHumanMs: number;
  clipboardHadText: boolean;
  clipboardChanged: boolean;
  clipboardRestored: boolean;
  clipboardTextAfterRestoreMatches: boolean;
  frontmostBefore: { pid: number; bundleId: string | null; name: string };
  frontmostAfter: { pid: number; bundleId: string | null; name: string };
  frontmostDuring?: { pid: number; bundleId: string | null; name: string };
  delivery?: 'background' | 'focus_without_raise' | 'micro_slice';
  deliveryRequested?: 'background' | 'focus_without_raise' | 'micro_slice';
  focusActivated?: boolean;
  focusActivationWaitMs?: number;
  focusSliceMs?: number;
  focusWithoutRaiseApplied?: boolean;
  settleMs?: number;
  pasteConsumption?: 'ax_focused_value' | 'settle_timeout' | 'not_applicable';
  pasteConsumeWaitMs?: number;
  pasteConsumedConfirmed?: boolean;
  totalDurationMs?: number;
  sliceBudgetMs?: number;
  sliceWithinBudget?: boolean;
  focusRestored: boolean;
  postPath: string;
  durationMs: number;
  timestamp: number;
}

export type NativeReadCommand = 'permissions' | 'apps' | 'windows' | 'tree' | 'screenshot' | 'frontmost' | 'wait';
export type NativeWriteCommand = 'click' | 'set-value' | 'type' | 'scroll' | 'press-key';
export type NativeAtomicCommand = 'atomic-paste' | 'atomic-hotkey';
export type NativeCommand = NativeReadCommand | NativeWriteCommand | NativeAtomicCommand;

export interface ProbeAppResult {
  app: string;
  query: string;
  pids: number[];
  windows: { count: number; windowIds: number[]; primaryWindowId?: number };
  cdp: { detected: boolean; port?: number; url?: string; source?: string };
  accessibility: { readable: boolean; nodeCount: number; manualAxImproved: boolean; nodesBeforeManualAx?: number; manualAxAttempted?: boolean; actionableNodeCount?: number };
  recommendedChannel: 'cdp' | 'native_ax' | 'native_coords';
  reason: string;
}

export type NativeArgs = Record<string, string | number | boolean | undefined>;

/** Commands routed through the daemon's POST /native/exec endpoint. */
export interface NativeExecRequest {
  command: NativeCommand;
  args: NativeArgs;
}

// ---------------------------------------------------------------------------
// Daemon status / lock telemetry
// ---------------------------------------------------------------------------

export interface ActiveOperation {
  id: string;
  kind: 'browser' | 'native';
  action: string;
  sessionId?: string;
  windowKey?: string;
  startedAt: number;
  detail?: string;
}

export interface LockStatsSnapshot {
  active: number;
  queued: number;
  acquired: number;
  released: number;
  maxConcurrent: number;
  totalWaitMs: number;
  maxWaitMs: number;
  totalHoldMs: number;
  maxHoldMs: number;
  totalHoldMsObserved: number;
}

export interface MicroSliceStatsSnapshot extends LockStatsSnapshot {
  samples: number;
  minDurationMs: number | null;
  avgDurationMs: number | null;
  maxDurationMs: number | null;
  p50DurationMs: number | null;
  p95DurationMs: number | null;
  lastDurationMs: number | null;
  recent: Array<{ action: string; durationMs: number; at: number }>;
}

export interface WindowLockInfo {
  windowKey: string;
  held: boolean;
  waiting: number;
  acquired: number;
  lastHoldMs?: number;
}

export interface DaemonStatus {
  ok: true;
  version: string;
  pid: number;
  startedAt: number;
  uptimeMs: number;
  socketPath: string;
  defaultCdpUrl: string;
  cdpProbe: CdpProbeResult;
  sessions: BrowserSessionInfo[];
  activeOperations: ActiveOperation[];
  locks: {
    windows: WindowLockInfo[];
    windowStats: LockStatsSnapshot;
    microSlice: MicroSliceStatsSnapshot;
  };
  native: {
    binaryPath: string | null;
    built: boolean;
    permissions?: NativePermissions;
  };
  counts: {
    sessions: number;
    activeOperations: number;
    ownedTabs: number;
  };
}

export interface HealthResponse {
  ok: true;
  service: 'paradeskd';
  version: string;
  pid: number;
  startedAt: number;
  uptimeMs: number;
  socketPath: string;
}

export interface DaemonConfigInfo {
  socketPath: string;
  defaultCdpUrl: string;
}

// ---------------------------------------------------------------------------
// CLI/MCP parameter types
// ---------------------------------------------------------------------------

export interface NativeActionInput {
  command: 'click' | 'set-value' | 'type' | 'atomic-paste' | 'atomic-hotkey' | 'scroll' | 'press-key' | 'wait';
  pid: number;
  windowId?: number;
  index?: number;
  x?: number;
  y?: number;
  value?: string;
  text?: string;
  key?: string;
  humanIdleMs?: number;
  dryRun?: boolean;
  delivery?: 'background' | 'focus-without-raise' | 'micro-slice';
  settleMs?: number;
  sliceMs?: number;
  dy?: number;
  dx?: number;
  unit?: 'pixel' | 'line';
  windowTitle?: string;
  timeoutMs?: number;
  pollMs?: number;
}

export interface NativeTreeInput {
  pid: number;
  windowId?: number;
  maxDepth?: number;
  maxNodes?: number;
  query?: string;
  noManualAx?: boolean;
}

export interface NativeScreenshotInput {
  windowId: number;
  out?: string;
  format?: 'png' | 'jpeg';
  quality?: number;
}

// ---------------------------------------------------------------------------
// MCP (stdio JSON-RPC 2.0)
// ---------------------------------------------------------------------------

export interface MCPToolDefinition {
  name: string;
  description: string;
  inputSchema: {
    type: 'object';
    properties: Record<string, unknown>;
    required?: string[];
    additionalProperties?: boolean;
  };
}

export interface MCPTextContent {
  type: 'text';
  text: string;
}

export interface MCPToolCallResult {
  content: MCPTextContent[];
  structuredContent?: Record<string, unknown>;
  isError: boolean;
}

export interface MCPServerOptions {
  socketPath?: string;
  cdpUrl?: string;
  input?: NodeJS.ReadableStream;
  output?: NodeJS.WritableStream;
}
