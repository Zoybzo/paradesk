import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ErrorCodes, ParadeskError } from '../../errors.js';
import type {
  NativeActionInput,
  NativeAppInfo,
  NativeAtomicResult,
  NativeCommand,
  NativeEnvelope,
  NativeFrontmostResult,
  NativePermissions,
  NativeScreenshotInput,
  NativeScreenshotResult,
  NativeTreeInput,
  NativeTreeResult,
  NativeWindowInfo,
} from '../../types.js';

const DEFAULT_NATIVE_TIMEOUT_MS = 30_000;
const MAX_BUFFER_BYTES = 64 * 1024 * 1024;

const MODULE_DIR = path.dirname(fileURLToPath(import.meta.url));

/** Locate the compiled Swift helper. Prefers explicit/env paths, then the built artifacts. */
export function resolveNativeBinary(explicitPath?: string): string | null {
  const candidates: string[] = [];
  if (explicitPath) candidates.push(explicitPath);
  if (process.env.PARADESK_NATIVE_BIN) candidates.push(process.env.PARADESK_NATIVE_BIN);
  // src/engines/native/bridge.ts or dist/engines/native/bridge.js -> repo root is 3 levels up.
  const repoRoot = path.resolve(MODULE_DIR, '..', '..', '..');
  candidates.push(
    path.join(repoRoot, 'dist', 'bin', 'paradesk-native'),
    path.join(repoRoot, 'native', 'ParadeskNative', '.build', 'release', 'paradesk-native'),
    path.join(repoRoot, 'native', 'ParadeskNative', '.build', 'debug', 'paradesk-native'),
  );
  for (const candidate of candidates) {
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      const stat = fs.statSync(candidate);
      if (stat.isFile()) return candidate;
    } catch {
      /* try next */
    }
  }
  return null;
}

// ---------------------------------------------------------------------------
// Argument validation & normalization
// ---------------------------------------------------------------------------

type ArgValue = string | number | boolean | null | undefined;

const COMMAND_SCHEMAS: Record<NativeCommand, { required: string[]; optional: string[] }> = {
  permissions: { required: [], optional: [] },
  apps: { required: [], optional: [] },
  windows: { required: [], optional: ['app', 'pid', 'allLayers'] },
  frontmost: { required: [], optional: [] },
  tree: { required: ['pid'], optional: ['windowId', 'maxDepth', 'maxNodes', 'query', 'noManualAx'] },
  screenshot: { required: ['windowId'], optional: ['out', 'format', 'quality'] },
  click: { required: ['pid', 'windowId'], optional: ['index', 'x', 'y', 'delivery'] },
  'set-value': { required: ['pid', 'windowId', 'index', 'value'], optional: [] },
  type: { required: ['pid', 'windowId', 'text'], optional: ['delivery'] },
  scroll: { required: ['pid', 'windowId', 'x', 'y', 'dy'], optional: ['dx', 'unit', 'delivery'] },
  'press-key': { required: ['pid', 'windowId', 'key'], optional: ['delivery'] },
  wait: { required: ['pid'], optional: ['windowId', 'text', 'windowTitle', 'timeoutMs', 'pollMs'] },
  'atomic-paste': { required: ['pid', 'windowId', 'text'], optional: ['humanIdleMs', 'dryRun', 'delivery', 'settleMs', 'sliceMs'] },
  'atomic-hotkey': { required: ['pid', 'windowId', 'key'], optional: ['humanIdleMs', 'dryRun', 'delivery', 'settleMs', 'sliceMs'] },
};

const NUMBER_ARGS = new Set([
  'pid',
  'windowId',
  'maxDepth',
  'maxNodes',
  'index',
  'x',
  'y',
  'humanIdleMs',
  'settleMs',
  'sliceMs',
  'quality',
  'dy',
  'dx',
  'timeoutMs',
  'pollMs',
]);
const BOOLEAN_ARGS = new Set(['allLayers', 'dryRun', 'noManualAx']);
const STRING_ARGS = new Set(['app', 'query', 'out', 'format', 'value', 'text', 'key', 'unit', 'windowTitle', 'delivery']);

export const NATIVE_READ_COMMANDS: ReadonlySet<NativeCommand> = new Set([
  'permissions',
  'apps',
  'windows',
  'frontmost',
  'tree',
  'screenshot',
  'wait',
]);
export const NATIVE_WRITE_COMMANDS: ReadonlySet<NativeCommand> = new Set([
  'click',
  'set-value',
  'type',
  'scroll',
  'press-key',
]);
export const NATIVE_ATOMIC_COMMANDS: ReadonlySet<NativeCommand> = new Set(['atomic-paste', 'atomic-hotkey']);

function kebabCase(key: string): string {
  return key
    .replace(/^--/, '')
    .replace(/([a-z0-9])([A-Z])/g, '$1-$2')
    .toLowerCase();
}

function normalizeArgKey(key: string): string {
  const kebab = kebabCase(key);
  // Accept both camelCase and kebab-case input keys.
  const camel = kebab.replace(/-([a-z])/g, (_, ch: string) => ch.toUpperCase());
  return camel;
}

/**
 * Validate camelCase/kebab-case native arguments and convert them to `paradesk-native` CLI flags.
 * Every value is emitted as `--flag=value` (or bare `--flag` for booleans) so user text that
 * begins with `--` can never be misparsed as a flag.
 */
export function nativeArgsToCliFlags(command: string, rawArgs: Record<string, unknown> | object | undefined): string[] {
  const schema = COMMAND_SCHEMAS[command as NativeCommand];
  if (!schema) {
    throw new ParadeskError(ErrorCodes.INVALID_REQUEST, `Unknown native command \`${command}\``);
  }
  const allowed = new Set([...schema.required, ...schema.optional]);
  const args: Record<string, ArgValue> = {};
  for (const [rawKey, rawValue] of Object.entries((rawArgs ?? {}) as Record<string, unknown>)) {
    if (rawValue === undefined) continue;
    const key = normalizeArgKey(rawKey);
    if (!allowed.has(key)) {
      throw new ParadeskError(ErrorCodes.INVALID_REQUEST, `Unknown argument \`${rawKey}\` for native command \`${command}\``);
    }
    if (!NUMBER_ARGS.has(key) && !BOOLEAN_ARGS.has(key) && !STRING_ARGS.has(key)) {
      throw new ParadeskError(ErrorCodes.INVALID_REQUEST, `Unsupported argument \`${rawKey}\` for native command \`${command}\``);
    }
    if (NUMBER_ARGS.has(key)) {
      if (typeof rawValue !== 'number' || !Number.isFinite(rawValue)) {
        throw new ParadeskError(ErrorCodes.INVALID_REQUEST, `Argument \`${rawKey}\` must be a finite number`);
      }
    } else if (BOOLEAN_ARGS.has(key)) {
      if (typeof rawValue !== 'boolean') {
        throw new ParadeskError(ErrorCodes.INVALID_REQUEST, `Argument \`${rawKey}\` must be a boolean`);
      }
    } else if (typeof rawValue !== 'string') {
      throw new ParadeskError(ErrorCodes.INVALID_REQUEST, `Argument \`${rawKey}\` must be a string`);
    }
    args[key] = rawValue as ArgValue;
  }
  for (const required of schema.required) {
    if (args[required] === undefined || args[required] === null) {
      throw new ParadeskError(ErrorCodes.INVALID_REQUEST, `Missing required argument \`${required}\` for native command \`${command}\``);
    }
  }
  if (command === 'click' && args.index === undefined && (args.x === undefined || args.y === undefined)) {
    throw new ParadeskError(ErrorCodes.INVALID_REQUEST, 'click requires either `index` or both `x` and `y`');
  }
  if (args.pid !== undefined && (!Number.isInteger(args.pid) || (args.pid as number) <= 0)) {
    throw new ParadeskError(ErrorCodes.INVALID_REQUEST, '`pid` must be a positive integer');
  }
  if (args.windowId !== undefined && (!Number.isInteger(args.windowId) || (args.windowId as number) <= 0)) {
    throw new ParadeskError(ErrorCodes.INVALID_REQUEST, '`windowId` must be a positive integer');
  }
  if (command === 'wait' && (args.text === undefined || args.text === null) && (args.windowTitle === undefined || args.windowTitle === null)) {
    throw new ParadeskError(ErrorCodes.INVALID_REQUEST, 'wait requires either `text` or `windowTitle`');
  }
  if (command === 'scroll' && args.unit !== undefined && args.unit !== 'pixel' && args.unit !== 'line') {
    throw new ParadeskError(ErrorCodes.INVALID_REQUEST, '`unit` must be `pixel` or `line`');
  }
  if (args.delivery !== undefined) {
    const validDeliveries = new Set(['background', 'focus-without-raise', 'micro-slice']);
    if (typeof args.delivery !== 'string' || !validDeliveries.has(args.delivery)) {
      throw new ParadeskError(ErrorCodes.INVALID_REQUEST, '`delivery` must be `background`, `focus-without-raise`, or `micro-slice`');
    }
  }
  if (args.settleMs !== undefined && ((args.settleMs as number) < 0 || (args.settleMs as number) > 5000)) {
    throw new ParadeskError(ErrorCodes.INVALID_REQUEST, '`settleMs` must be between 0 and 5000');
  }
  if (args.sliceMs !== undefined && (args.sliceMs as number) < 0) {
    throw new ParadeskError(ErrorCodes.INVALID_REQUEST, '`sliceMs` must be >= 0');
  }

  const flags: string[] = [];
  for (const [key, value] of Object.entries(args)) {
    if (value === undefined || value === null) continue;
    const flag = `--${kebabCase(key)}`;
    if (typeof value === 'boolean') {
      if (value) flags.push(flag);
    } else {
      flags.push(`${flag}=${String(value)}`);
    }
  }
  return flags;
}

// ---------------------------------------------------------------------------
// Error mapping
// ---------------------------------------------------------------------------

const NATIVE_ERROR_CODE_MAP: Record<string, string> = {
  invalid_request: ErrorCodes.INVALID_REQUEST,
  permission_denied: ErrorCodes.PERMISSION_DENIED,
  not_found: ErrorCodes.NOT_FOUND,
  element_not_found: ErrorCodes.ELEMENT_NOT_FOUND,
  human_active: ErrorCodes.HUMAN_ACTIVE,
  unsupported: ErrorCodes.UNSUPPORTED_ACTION,
  timeout: ErrorCodes.TIMEOUT,
  wait_timeout: ErrorCodes.WAIT_TIMEOUT,
  io_error: ErrorCodes.NATIVE_ERROR,
  native_error: ErrorCodes.NATIVE_ERROR,
  internal_error: ErrorCodes.INTERNAL_ERROR,
};

export function mapNativeError(
  code: string,
  message: string,
  extra?: { exitCode?: number | null; stderr?: string; command?: string },
): ParadeskError {
  const mapped = NATIVE_ERROR_CODE_MAP[code] ?? ErrorCodes.NATIVE_ERROR;
  return new ParadeskError(mapped, message || `paradesk-native failed with code ${code}`, {
    nativeCode: code,
    nativeExitCode: extra?.exitCode ?? null,
    command: extra?.command,
    stderr: extra?.stderr ? extra.stderr.slice(0, 2000) : undefined,
  });
}

// ---------------------------------------------------------------------------
// NativeBridge
// ---------------------------------------------------------------------------

export interface NativeExecOptions {
  timeoutMs?: number;
  signal?: AbortSignal;
}

export interface NativeBridgeOptions {
  binaryPath?: string;
  defaultTimeoutMs?: number;
  /** `persistent` (default) keeps one `paradesk-native serve` child alive; `oneshot` spawns per call. */
  mode?: 'persistent' | 'oneshot';
}

interface PendingPersistentRequest {
  command: string;
  resolve: (value: unknown) => void;
  reject: (error: unknown) => void;
  timer: NodeJS.Timeout;
  cleanup: () => void;
}

/** Multiplexes requests over a single `paradesk-native serve` NDJSON stdio process. */
class PersistentNativeProcess {
  private child: ChildProcessWithoutNullStreams | null = null;
  private readonly pending = new Map<string, PendingPersistentRequest>();
  private nextId = 1;
  private stdoutBuffer = '';
  private stderr = '';
  private closed = false;
  private lastSpawnError: Error | null = null;

  constructor(
    readonly bin: string,
    private readonly defaultTimeoutMs: number,
  ) {}

  private ensureChild(): ChildProcessWithoutNullStreams {
    if (this.child) return this.child;
    if (this.closed) {
      throw new ParadeskError(ErrorCodes.NATIVE_ERROR, 'persistent paradesk-native process is closed');
    }
    const child = spawn(this.bin, ['serve'], { stdio: ['pipe', 'pipe', 'pipe'] });
    this.child = child;
    this.stdoutBuffer = '';
    this.stderr = '';
    this.lastSpawnError = null;
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      if (this.child !== child) return;
      this.stdoutBuffer += chunk;
      if (this.stdoutBuffer.length > MAX_BUFFER_BYTES) {
        this.stdoutBuffer = '';
        try {
          child.kill('SIGKILL');
        } catch {
          /* already gone */
        }
        return;
      }
      this.drainStdout(child);
    });
    child.stderr.on('data', (chunk: string) => {
      if (this.stderr.length < 8192) this.stderr += chunk;
    });
    child.on('error', (err: NodeJS.ErrnoException) => {
      this.lastSpawnError = err;
      this.handleExit(child, null, null, err);
    });
    child.on('close', (code, signal) => {
      this.handleExit(child, code, signal, this.lastSpawnError);
    });
    // The helper must never keep a short-lived CLI invocation alive; pending
    // request timers keep the loop referenced while work is actually in flight.
    child.unref();
    (child.stdin as unknown as { unref?: () => void }).unref?.();
    (child.stdout as unknown as { unref?: () => void }).unref?.();
    (child.stderr as unknown as { unref?: () => void }).unref?.();
    return child;
  }

  private handleExit(
    child: ChildProcessWithoutNullStreams,
    code: number | null,
    signal: NodeJS.Signals | null,
    spawnError: Error | null,
  ): void {
    if (this.child !== child) return;
    this.child = null;
    const isMissing = (spawnError as NodeJS.ErrnoException | null)?.code === 'ENOENT';
    const detail = spawnError
      ? spawnError.message
      : `signal=${signal ?? 'none'} exit=${code ?? 'null'}`;
    const stderr = this.stderr.trim();
    const pending = [...this.pending.entries()];
    this.pending.clear();
    for (const [, entry] of pending) {
      clearTimeout(entry.timer);
      entry.cleanup();
      entry.reject(
        new ParadeskError(
          isMissing ? ErrorCodes.NATIVE_BINARY_MISSING : ErrorCodes.NATIVE_ERROR,
          isMissing
            ? `paradesk-native binary not executable at ${this.bin}: ${spawnError?.message ?? ''}`
            : `persistent paradesk-native serve exited (${detail}) while running ${entry.command}${stderr ? `; stderr=${stderr.slice(0, 500)}` : ''}`,
          { command: entry.command },
        ),
      );
    }
  }

  private drainStdout(child: ChildProcessWithoutNullStreams): void {
    for (;;) {
      const newline = this.stdoutBuffer.indexOf('\n');
      if (newline < 0) break;
      const line = this.stdoutBuffer.slice(0, newline).trim();
      this.stdoutBuffer = this.stdoutBuffer.slice(newline + 1);
      if (!line) continue;
      let message: {
        id?: unknown;
        ok?: boolean;
        data?: unknown;
        error?: { code?: string; message?: string; exitCode?: number };
      };
      try {
        message = JSON.parse(line);
      } catch {
        continue;
      }
      if (!message || typeof message.id !== 'string') continue;
      const entry = this.pending.get(message.id);
      if (!entry) continue;
      if (message.ok === true) {
        entry.resolve(message.data);
      } else {
        const shape = message.error ?? {};
        entry.reject(
          mapNativeError(shape.code ?? 'native_error', shape.message ?? '', {
            exitCode: shape.exitCode ?? null,
            command: entry.command,
          }),
        );
      }
    }
    if (this.child !== child) return;
  }

  send<T>(args: string[], options: NativeExecOptions = {}): Promise<T> {
    const command = args[0] ?? 'unknown';
    if (this.closed) {
      return Promise.reject(new ParadeskError(ErrorCodes.NATIVE_ERROR, 'persistent paradesk-native process is closed'));
    }
    let child: ChildProcessWithoutNullStreams;
    try {
      child = this.ensureChild();
    } catch (err) {
      return Promise.reject(err);
    }
    const timeoutMs = options.timeoutMs ?? this.defaultTimeoutMs;
    const id = `req-${process.pid}-${this.nextId++}`;
    return new Promise<T>((resolve, reject) => {
      let settled = false;
      const onAbort = () => {
        finish(() => reject(new ParadeskError(ErrorCodes.ABORTED, `paradesk-native ${command} was aborted`)));
      };
      const finish = (fn: () => void) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        options.signal?.removeEventListener('abort', onAbort);
        this.pending.delete(id);
        fn();
      };
      const timer = setTimeout(() => {
        finish(() =>
          reject(
            new ParadeskError(ErrorCodes.TIMEOUT, `paradesk-native ${command} timed out after ${timeoutMs}ms`, {
              command,
              timeoutMs,
            }),
          ),
        );
      }, timeoutMs);
      this.pending.set(id, {
        command,
        resolve: (value) => finish(() => resolve(value as T)),
        reject: (err) => finish(() => reject(err)),
        timer,
        cleanup: () => options.signal?.removeEventListener('abort', onAbort),
      });
      if (options.signal) {
        if (options.signal.aborted) {
          onAbort();
          return;
        }
        options.signal.addEventListener('abort', onAbort, { once: true });
      }
      const line = JSON.stringify({ id, command: args[0], args: args.slice(1) }) + '\n';
      try {
        child.stdin.write(line, (err) => {
          if (err) {
            finish(() =>
              reject(
                new ParadeskError(ErrorCodes.NATIVE_ERROR, `failed to write to persistent paradesk-native serve: ${err.message}`, {
                  command,
                }),
              ),
            );
          }
        });
      } catch (err) {
        finish(() =>
          reject(
            new ParadeskError(
              ErrorCodes.NATIVE_ERROR,
              `failed to write to persistent paradesk-native serve: ${err instanceof Error ? err.message : String(err)}`,
              { command },
            ),
          ),
        );
      }
    });
  }

  async close(): Promise<void> {
    this.closed = true;
    const child = this.child;
    if (!child) return;
    await new Promise<void>((resolve) => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        resolve();
      };
      child.once('close', finish);
      try {
        child.stdin.end();
      } catch {
        /* ignore */
      }
      const killTimer = setTimeout(() => {
        try {
          child.kill('SIGTERM');
        } catch {
          /* gone */
        }
        setTimeout(() => {
          try {
            child.kill('SIGKILL');
          } catch {
            /* gone */
          }
          finish();
        }, 300).unref();
      }, 800);
      killTimer.unref();
    });
  }
}

export class NativeBridge {
  private readonly explicitPath?: string;
  private readonly defaultTimeoutMs: number;
  private readonly mode: 'persistent' | 'oneshot';
  private cachedPath: string | null | undefined;
  private persistentProcess: PersistentNativeProcess | null = null;
  private closed = false;

  constructor(options: NativeBridgeOptions = {}) {
    this.explicitPath = options.binaryPath;
    this.defaultTimeoutMs = options.defaultTimeoutMs ?? DEFAULT_NATIVE_TIMEOUT_MS;
    const envMode = process.env.PARADESK_NATIVE_MODE;
    this.mode = options.mode ?? (envMode === 'oneshot' ? 'oneshot' : 'persistent');
  }

  get transportMode(): 'persistent' | 'oneshot' {
    return this.mode;
  }

  /** Gracefully close the persistent helper (if any). Safe to call multiple times. */
  async close(): Promise<void> {
    this.closed = true;
    const proc = this.persistentProcess;
    this.persistentProcess = null;
    if (proc) await proc.close();
  }

  private requirePersistent(): PersistentNativeProcess {
    const bin = this.requireBinary();
    if (!this.persistentProcess || this.persistentProcess.bin !== bin) {
      void this.persistentProcess?.close();
      this.persistentProcess = new PersistentNativeProcess(bin, this.defaultTimeoutMs);
    }
    return this.persistentProcess;
  }

  get binaryPath(): string | null {
    if (this.cachedPath === undefined) this.cachedPath = resolveNativeBinary(this.explicitPath);
    return this.cachedPath;
  }

  isAvailable(): boolean {
    return this.binaryPath !== null;
  }

  requireBinary(): string {
    const bin = this.binaryPath;
    if (!bin) {
      throw new ParadeskError(
        ErrorCodes.NATIVE_BINARY_MISSING,
        'paradesk-native binary not found. Run `npm run build:native` (or `npm run build:all`) to compile the Swift helper.',
        { searched: ['PARADESK_NATIVE_BIN', 'dist/bin/paradesk-native', 'native/ParadeskNative/.build/release/paradesk-native'] },
      );
    }
    return bin;
  }

  /** Run an arbitrary paradesk-native command line and parse its JSON envelope. */
  run<T>(args: string[], options: NativeExecOptions & { command?: string } = {}): Promise<T> {
    if (this.closed) {
      return Promise.reject(new ParadeskError(ErrorCodes.NATIVE_ERROR, 'native bridge is closed'));
    }
    if (this.mode === 'persistent' && args[0] !== 'serve') {
      return this.requirePersistent().send<T>(args, options);
    }
    const bin = this.requireBinary();
    const timeoutMs = options.timeoutMs ?? this.defaultTimeoutMs;
    const command = options.command ?? args[0] ?? 'unknown';

    return new Promise<T>((resolve, reject) => {
      let settled = false;
      let stdout = '';
      let stderr = '';
      let stdoutBytes = 0;
      let timedOut = false;

      const child = spawn(bin, args, { stdio: ['ignore', 'pipe', 'pipe'] });

      const cleanup = () => {
        clearTimeout(timer);
        options.signal?.removeEventListener('abort', onAbort);
      };
      const finish = (fn: () => void) => {
        if (settled) return;
        settled = true;
        cleanup();
        fn();
      };
      const killChild = () => {
        try {
          child.kill('SIGKILL');
        } catch {
          /* already gone */
        }
      };
      const onAbort = () => {
        killChild();
        finish(() => reject(new ParadeskError(ErrorCodes.ABORTED, `paradesk-native ${command} was aborted`)));
      };

      const timer = setTimeout(() => {
        timedOut = true;
        killChild();
        finish(() =>
          reject(
            new ParadeskError(ErrorCodes.TIMEOUT, `paradesk-native ${command} timed out after ${timeoutMs}ms`, {
              command,
              timeoutMs,
            }),
          ),
        );
      }, timeoutMs);

      if (options.signal) {
        if (options.signal.aborted) {
          onAbort();
          return;
        }
        options.signal.addEventListener('abort', onAbort, { once: true });
      }

      child.stdout.setEncoding('utf8');
      child.stderr.setEncoding('utf8');
      child.stdout.on('data', (chunk: string) => {
        stdoutBytes += Buffer.byteLength(chunk);
        if (stdoutBytes > MAX_BUFFER_BYTES) {
          killChild();
          finish(() =>
            reject(
              new ParadeskError(ErrorCodes.NATIVE_ERROR, `paradesk-native ${command} produced more than ${MAX_BUFFER_BYTES} bytes of output`),
            ),
          );
          return;
        }
        stdout += chunk;
      });
      child.stderr.on('data', (chunk: string) => {
        if (stderr.length < 8192) stderr += chunk;
      });
      child.on('error', (err: NodeJS.ErrnoException) => {
        if (err.code === 'ENOENT') {
          finish(() =>
            reject(
              new ParadeskError(ErrorCodes.NATIVE_BINARY_MISSING, `paradesk-native binary not executable at ${bin}: ${err.message}`, {
                binaryPath: bin,
              }),
            ),
          );
        } else {
          finish(() =>
            reject(new ParadeskError(ErrorCodes.NATIVE_ERROR, `failed to spawn paradesk-native: ${err.message}`, { binaryPath: bin })),
          );
        }
      });
      child.on('close', (code, signal) => {
        if (settled || timedOut) return;
        const exitCode = code ?? null;
        const trimmed = stdout.trim();
        let envelope: NativeEnvelope<T> | undefined;
        if (trimmed) {
          // The helper prints one JSON line; parse the last non-empty line defensively.
          const lastLine = trimmed.split('\n').filter((l) => l.trim().length > 0).pop() ?? trimmed;
          try {
            envelope = JSON.parse(lastLine) as NativeEnvelope<T>;
          } catch {
            envelope = undefined;
          }
        }
        if (envelope && envelope.ok === true) {
          finish(() => resolve(envelope.data as T));
          return;
        }
        const errorShape = envelope && envelope.ok === false ? envelope.error : undefined;
        if (errorShape) {
          finish(() =>
            reject(
              mapNativeError(errorShape.code ?? 'native_error', errorShape.message ?? '', {
                exitCode,
                stderr,
                command,
              }),
            ),
          );
          return;
        }
        const detail = trimmed
          ? `stdout=${trimmed.slice(0, 500)}`
          : `signal=${signal ?? 'none'} exit=${exitCode}`;
        finish(() =>
          reject(
            new ParadeskError(
              ErrorCodes.NATIVE_ERROR,
              `paradesk-native ${command} failed without a structured error envelope (${detail})${stderr ? `; stderr=${stderr.trim().slice(0, 500)}` : ''}`,
              { command, exitCode, stdout: trimmed.slice(0, 1000), stderr: stderr.slice(0, 1000) },
            ),
          ),
        );
      });
    });
  }

  /** Dispatch a typed command + camelCase args record (the daemon's `/native/exec` contract). */
  async dispatch<T = unknown>(request: { command: string; args?: Record<string, unknown> | object }, options: NativeExecOptions = {}): Promise<T> {
    if (!request || typeof request.command !== 'string') {
      throw new ParadeskError(ErrorCodes.INVALID_REQUEST, 'native exec requires a `command` string and optional `args` object');
    }
    const flags = nativeArgsToCliFlags(request.command, request.args);
    return this.run<T>([request.command, ...flags], { ...options, command: request.command });
  }

  async exec<T = unknown>(
    command: string,
    flags: Record<string, unknown> | object = {},
    options: NativeExecOptions = {},
  ): Promise<T> {
    return this.dispatch<T>({ command, args: flags }, options);
  }

  permissions(options?: NativeExecOptions): Promise<NativePermissions> {
    return this.exec<NativePermissions>('permissions', {}, options);
  }

  apps(options?: NativeExecOptions): Promise<NativeAppInfo[]> {
    return this.exec<NativeAppInfo[]>('apps', {}, options);
  }

  windows(args: { app?: string; pid?: number; allLayers?: boolean } = {}, options?: NativeExecOptions): Promise<NativeWindowInfo[]> {
    return this.exec<NativeWindowInfo[]>('windows', args, options);
  }

  frontmost(options?: NativeExecOptions): Promise<NativeFrontmostResult> {
    return this.exec<NativeFrontmostResult>('frontmost', {}, options);
  }

  tree(args: NativeTreeInput, options?: NativeExecOptions): Promise<NativeTreeResult> {
    return this.exec<NativeTreeResult>('tree', args, options);
  }

  screenshot(args: NativeScreenshotInput, options?: NativeExecOptions): Promise<NativeScreenshotResult> {
    return this.exec<NativeScreenshotResult>('screenshot', args, options);
  }

  click(args: NativeActionInput, options?: NativeExecOptions): Promise<Record<string, unknown>> {
    return this.exec('click', args, options);
  }

  setValue(args: NativeActionInput, options?: NativeExecOptions): Promise<Record<string, unknown>> {
    return this.exec('set-value', args, options);
  }

  type(args: NativeActionInput, options?: NativeExecOptions): Promise<Record<string, unknown>> {
    return this.exec('type', args, options);
  }

  scroll(args: NativeActionInput, options?: NativeExecOptions): Promise<Record<string, unknown>> {
    return this.exec('scroll', args, options);
  }

  pressKey(args: NativeActionInput, options?: NativeExecOptions): Promise<Record<string, unknown>> {
    return this.exec('press-key', args, options);
  }

  wait(args: NativeActionInput, options?: NativeExecOptions): Promise<Record<string, unknown>> {
    return this.exec('wait', args, options);
  }

  atomicPaste(args: NativeActionInput, options?: NativeExecOptions): Promise<NativeAtomicResult> {
    return this.exec<NativeAtomicResult>('atomic-paste', args, options);
  }

  atomicHotkey(args: NativeActionInput, options?: NativeExecOptions): Promise<NativeAtomicResult> {
    return this.exec<NativeAtomicResult>('atomic-hotkey', args, options);
  }
}

/** Shared defaults for the bridge. */
export function createNativeBridge(options: NativeBridgeOptions = {}): NativeBridge {
  return new NativeBridge(options);
}
