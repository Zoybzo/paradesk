#!/usr/bin/env node
import { DaemonAlreadyRunningError, ParadeskDaemon } from './server.js';
import { defaultCdpUrl, defaultSocketPath } from './client.js';
import { PARADESK_VERSION } from '../types.js';

const USAGE = `paradeskd — Paradesk local daemon

USAGE
  paradeskd [--socket <path>] [--cdp-url <url>]

OPTIONS
  --socket <path>    Unix domain socket path (default: $PARADESK_SOCKET or ~/.paradesk/paradesk.sock)
  --cdp-url <url>    Chrome DevTools endpoint (default: $PARADESK_CDP_URL or http://127.0.0.1:9222)
  --help             Show this help
  --version          Print version

ENVIRONMENT
  PARADESK_SOCKET, PARADESK_CDP_URL, PARADESK_NATIVE_BIN

The daemon owns all browser sessions, cleans up every Chrome tab it created on
session close / TTL expiry / SIGINT / SIGTERM, and exposes a Unix-socket HTTP API.
`;

function parseCliArgs(argv: string[]): { socketPath?: string; cdpUrl?: string; help?: boolean; version?: boolean } {
  const out: { socketPath?: string; cdpUrl?: string; help?: boolean; version?: boolean } = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') out.help = true;
    else if (arg === '--version' || arg === '-v') out.version = true;
    else if (arg === '--socket' || arg === '--cdp-url') {
      const next = argv[++i];
      if (next === undefined) throw new Error(`${arg} requires a value`);
      if (arg === '--socket') out.socketPath = next;
      else out.cdpUrl = next;
    } else if (arg.startsWith('--socket=')) out.socketPath = arg.slice('--socket='.length);
    else if (arg.startsWith('--cdp-url=')) out.cdpUrl = arg.slice('--cdp-url='.length);
    else throw new Error(`Unknown argument: ${arg}`);
  }
  return out;
}

function logLine(level: string, message: string, meta?: Record<string, unknown>): void {
  const suffix = meta && Object.keys(meta).length > 0 ? ` ${JSON.stringify(meta)}` : '';
  process.stderr.write(`[${new Date().toISOString()}] [paradeskd] ${level}: ${message}${suffix}\n`);
}

async function main(): Promise<void> {
  let parsed: ReturnType<typeof parseCliArgs>;
  try {
    parsed = parseCliArgs(process.argv.slice(2));
  } catch (err) {
    process.stderr.write(`paradeskd: ${err instanceof Error ? err.message : String(err)}\nRun \`paradeskd --help\`.\n`);
    process.exitCode = 2;
    return;
  }
  if (parsed.help) {
    process.stdout.write(USAGE);
    return;
  }
  if (parsed.version) {
    process.stdout.write(`${PARADESK_VERSION}\n`);
    return;
  }

  const socketPath = parsed.socketPath ?? defaultSocketPath();
  const cdpUrl = parsed.cdpUrl ?? defaultCdpUrl();
  const daemon = new ParadeskDaemon({ socketPath, defaultCdpUrl: cdpUrl, log: logLine });

  let stopping = false;
  const shutdown = async (reason: string, exitCode = 0) => {
    if (stopping) return;
    stopping = true;
    const force = setTimeout(() => {
      logLine('warn', 'shutdown timed out; forcing exit', { reason });
      process.exit(exitCode || 1);
    }, 5000);
    force.unref?.();
    try {
      await daemon.stop(reason);
      process.exit(exitCode);
    } catch (err) {
      logLine('error', 'shutdown failed', { error: err instanceof Error ? err.message : String(err) });
      process.exit(exitCode || 1);
    }
  };

  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
  process.on('SIGHUP', () => {
    /* keep running when a parent terminal closes; explicit stop via SIGTERM */
  });
  process.on('uncaughtException', (err) => {
    logLine('error', 'uncaught exception', { error: err.stack ?? err.message });
  });
  process.on('unhandledRejection', (reason) => {
    logLine('error', 'unhandled rejection', { error: reason instanceof Error ? reason.stack ?? reason.message : String(reason) });
  });

  try {
    await daemon.start();
  } catch (err) {
    if (err instanceof DaemonAlreadyRunningError) {
      logLine('info', 'daemon already running; exiting', { socketPath });
      process.exit(0);
    }
    logLine('error', 'failed to start', { error: err instanceof Error ? err.message : String(err) });
    process.exit(1);
  }
  logLine('info', 'ready', {
    version: PARADESK_VERSION,
    pid: process.pid,
    socketPath,
    cdpUrl,
    nativeBuilt: daemon.native.isAvailable(),
  });
}

void main();
