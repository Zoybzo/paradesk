import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { NativeBridge, nativeArgsToCliFlags } from '../src/engines/native/bridge.js';
import { ErrorCodes, ParadeskError } from '../src/errors.js';

const FAKE_NATIVE = `#!/usr/bin/env node
const fs = require('fs');
const args = process.argv.slice(2);
const log = process.env.FAKE_NATIVE_LOG;
function logLine(entry) {
  if (!log) return;
  try { fs.appendFileSync(log, JSON.stringify(entry) + '\\n'); } catch {}
}
function respond(obj) {
  process.stdout.write(JSON.stringify(obj) + '\\n');
}
if (args[0] === 'serve') {
  logLine({ event: 'spawn', mode: 'persistent', pid: process.pid });
  let buf = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (chunk) => {
    buf += chunk;
    let idx;
    while ((idx = buf.indexOf('\\n')) >= 0) {
      const line = buf.slice(0, idx).trim();
      buf = buf.slice(idx + 1);
      if (!line) continue;
      let req;
      try { req = JSON.parse(line); } catch { continue; }
      logLine({ event: 'request', mode: 'persistent', pid: process.pid, id: req.id, command: req.command, args: req.args });
      const pidFlag = (req.args || []).find((a) => String(a).startsWith('--pid='));
      const pidValue = pidFlag ? String(pidFlag).slice(6) : '';
      if (pidValue === '999') {
        process.exit(7);
      }
      if (pidValue === '998' || pidValue === '995') {
        continue;
      }
      const base = { mode: 'persistent', pid: process.pid, command: req.command, args: req.args };
      if (pidValue === '997') {
        respond({ id: req.id, ok: false, error: { code: 'wait_timeout', message: 'text not found' } });
        continue;
      }
      if (pidValue === '996') {
        setTimeout(() => respond({ id: req.id, ok: true, data: base }), 80);
        continue;
      }
      respond({ id: req.id, ok: true, data: base });
    }
  });
  process.stdin.on('end', () => process.exit(0));
} else {
  const command = args[0] || '';
  logLine({ event: 'spawn', mode: 'oneshot', pid: process.pid, command, args });
  if (args.includes('--pid=997')) {
    respond({ ok: false, error: { code: 'wait_timeout', message: 'text not found' } });
  } else {
    respond({ ok: true, data: { mode: 'oneshot', pid: process.pid, command, args } });
  }
}
`;

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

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

interface LogEntry {
  event: string;
  mode: string;
  pid: number;
  command?: string;
  args?: string[];
}

describe('NativeBridge persistent NDJSON transport', () => {
  let dir: string;
  let bin: string;
  let logFile: string;
  const bridges: NativeBridge[] = [];

  const readLog = (): LogEntry[] => {
    if (!fs.existsSync(logFile)) return [];
    return fs
      .readFileSync(logFile, 'utf8')
      .split('\n')
      .filter((line) => line.trim().length > 0)
      .map((line) => JSON.parse(line) as LogEntry);
  };

  const makeBridge = (mode?: 'persistent' | 'oneshot', defaultTimeoutMs = 3000): NativeBridge => {
    const bridge = new NativeBridge({ binaryPath: bin, mode, defaultTimeoutMs });
    bridges.push(bridge);
    return bridge;
  };

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'paradesk-native-bridge-test-'));
    bin = path.join(dir, 'fake-paradesk-native.cjs');
    logFile = path.join(dir, 'calls.ndjson');
    // Node ignores the shebang line, so the same file works as an executable script.
    fs.writeFileSync(bin, FAKE_NATIVE, { mode: 0o755 });
    fs.chmodSync(bin, 0o755);
    process.env.FAKE_NATIVE_LOG = logFile;
  });

  afterEach(async () => {
    for (const bridge of bridges.splice(0)) {
      await bridge.close().catch(() => {});
    }
    delete process.env.FAKE_NATIVE_LOG;
    delete process.env.PARADESK_NATIVE_MODE;
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('defaults to persistent mode and multiplexes typed commands over one long-lived process', async () => {
    const bridge = makeBridge();
    expect(bridge.transportMode).toBe('persistent');

    const tree = (await bridge.tree({ pid: 123, windowId: 456, noManualAx: true } as never)) as any;
    const scroll = (await bridge.scroll({ pid: 123, windowId: 456, x: 10, y: 20, dy: -40, dx: 0, unit: 'line' } as never)) as any;
    const press = (await bridge.pressKey({ pid: 123, windowId: 456, key: 'Enter' } as never)) as any;
    const wait = (await bridge.wait({ pid: 123, windowId: 456, text: 'Clicks: 3', timeoutMs: 1500, pollMs: 25 } as never)) as any;

    for (const result of [tree, scroll, press, wait]) {
      expect(result.mode).toBe('persistent');
      expect(result.pid).toBe(tree.pid);
    }
    expect(tree.command).toBe('tree');
    expect(tree.args).toEqual(['--pid=123', '--window-id=456', '--no-manual-ax']);
    expect(scroll.command).toBe('scroll');
    expect(scroll.args).toEqual(
      expect.arrayContaining(['--pid=123', '--window-id=456', '--x=10', '--y=20', '--dy=-40', '--dx=0', '--unit=line']),
    );
    expect(press.command).toBe('press-key');
    expect(press.args).toEqual(expect.arrayContaining(['--pid=123', '--window-id=456', '--key=Enter']));
    expect(wait.command).toBe('wait');
    expect(wait.args).toEqual(
      expect.arrayContaining(['--pid=123', '--window-id=456', '--text=Clicks: 3', '--timeout-ms=1500', '--poll-ms=25']),
    );

    const log = readLog();
    const spawns = log.filter((entry) => entry.event === 'spawn');
    expect(spawns).toHaveLength(1);
    expect(spawns[0].mode).toBe('persistent');
    expect(new Set(log.filter((e) => e.event === 'request').map((e) => e.pid)).size).toBe(1);
  });

  it('multiplexes out-of-order responses and rejects in-flight requests when the child crashes, then respawns', async () => {
    const bridge = makeBridge();
    const first = (await bridge.exec('tree', { pid: 1 })) as any;
    expect(first.mode).toBe('persistent');
    const firstPid = first.pid;

    const slow = bridge.exec('tree', { pid: 996 });
    // pid 996 responds after 80ms; it must not block the other `tree` below.
    const fast = await bridge.exec('tree', { pid: 3 });
    expect((fast as any).command).toBe('tree');
    const slowResult = (await slow) as any;
    expect(slowResult.args).toEqual(['--pid=996']);
    expect(slowResult.pid).toBe(firstPid);

    // Error envelopes round-trip through mapNativeError.
    const waitErr = await expectError(bridge.exec('tree', { pid: 997 }), 'wait_timeout');
    expect(waitErr.code).toBe('wait_timeout');

    // A hanging request is rejected when the child dies mid-flight.
    const hanging = bridge.exec('tree', { pid: 998 });
    await sleep(30);
    const crash = bridge.exec('tree', { pid: 999 });
    await expectError(hanging, ErrorCodes.NATIVE_ERROR);
    await expectError(crash, ErrorCodes.NATIVE_ERROR);

    // Next request transparently respawns a fresh child process.
    const recovered = (await bridge.exec('tree', { pid: 9 })) as any;
    expect(recovered.mode).toBe('persistent');
    expect(recovered.pid).not.toBe(firstPid);
    expect(recovered.command).toBe('tree');
    const requestPids = new Set(readLog().filter((e) => e.event === 'request').map((e) => e.pid));
    expect(requestPids.size).toBe(2);
  });

  it('enforces per-request timeouts without killing the persistent process and aborts via signal', async () => {
    const bridge = makeBridge('persistent', 1000);
    const first = (await bridge.exec('tree', { pid: 1 })) as any;
    const timeoutErr = await expectError(bridge.exec('tree', { pid: 995 }, { timeoutMs: 60 }), ErrorCodes.TIMEOUT);
    expect(timeoutErr.message).toContain('timed out');
    const after = (await bridge.exec('tree', { pid: 2 })) as any;
    expect(after.pid).toBe(first.pid);

    const controller = new AbortController();
    const aborted = bridge.exec('tree', { pid: 998 }, { timeoutMs: 2000, signal: controller.signal });
    setTimeout(() => controller.abort(), 30);
    await expectError(aborted, ErrorCodes.ABORTED);
  });

  it('supports PARADESK_NATIVE_MODE=oneshot and explicit oneshot mode (fresh process per call)', async () => {
    process.env.PARADESK_NATIVE_MODE = 'oneshot';
    const envBridge = makeBridge();
    expect(envBridge.transportMode).toBe('oneshot');
    const a = (await envBridge.exec('tree', { pid: 11 })) as any;
    const b = (await envBridge.exec('scroll', { pid: 11, windowId: 2, x: 1, y: 2, dy: -3 })) as any;
    expect(a.mode).toBe('oneshot');
    expect(b.mode).toBe('oneshot');
    expect(a.pid).not.toBe(b.pid);
    expect(a.args).toEqual(['tree', '--pid=11']);
    expect(b.args).toEqual(expect.arrayContaining(['--pid=11', '--window-id=2', '--x=1', '--y=2', '--dy=-3']));
    const spawns = readLog().filter((e) => e.event === 'spawn');
    expect(spawns).toHaveLength(2);
    expect(spawns.every((e) => e.mode === 'oneshot')).toBe(true);

    delete process.env.PARADESK_NATIVE_MODE;
    const explicit = makeBridge('oneshot');
    const c = (await explicit.exec('tree', { pid: 12 })) as any;
    expect(c.mode).toBe('oneshot');
  });

  it('close() shuts down the persistent child and rejects subsequent work', async () => {
    const bridge = makeBridge();
    const first = (await bridge.exec('tree', { pid: 1 })) as any;
    await bridge.close();
    await expectError(bridge.exec('tree', { pid: 2 }), ErrorCodes.NATIVE_ERROR);
    // Once closed the old child should be gone.
    let alive = true;
    for (let i = 0; i < 30; i++) {
      try {
        process.kill(first.pid, 0);
        await sleep(25);
      } catch {
        alive = false;
        break;
      }
    }
    expect(alive).toBe(false);
  });
});

describe('native delivery / settle argument validation', () => {
  it('passes delivery, settleMs and sliceMs through to CLI flags', () => {
    expect(nativeArgsToCliFlags('scroll', { pid: 1, windowId: 2, x: 3, y: 4, dy: 300, delivery: 'micro-slice' })).toEqual(
      expect.arrayContaining(['--delivery=micro-slice', '--dy=300']),
    );
    expect(nativeArgsToCliFlags('click', { pid: 1, windowId: 2, index: 7, delivery: 'focus-without-raise' })).toContain(
      '--delivery=focus-without-raise',
    );
    expect(
      nativeArgsToCliFlags('atomic-paste', {
        pid: 1,
        windowId: 2,
        text: 'hello',
        delivery: 'micro-slice',
        settleMs: 120,
        sliceMs: 300,
      }),
    ).toEqual(expect.arrayContaining(['--delivery=micro-slice', '--settle-ms=120', '--slice-ms=300']));
    // kebab-case input and snake-ish names both normalize to camelCase then back to flags.
    expect(nativeArgsToCliFlags('atomic-hotkey', { pid: 1, windowId: 2, key: 'cmd+c', 'settle-ms': 80 })).toContain('--settle-ms=80');
  });

  it('keeps adaptive atomic defaults and AX paste-confirmation contract in the Swift worker', () => {
    const swift = fs.readFileSync(
      new URL('../native/ParadeskNative/Sources/ParadeskNative/InputSynthesis.swift', import.meta.url),
      'utf8',
    );
    expect(swift).toContain('kind == "atomic-paste"');
    expect(swift).toContain('args.double("slice-ms") ?? (dryRun ? 50.0 : 1500.0)');
    expect(swift).toContain('explicitSettle ?? 1000.0');
    expect(swift).toContain('waitForMicroSlicePasteConsumption');
    expect(swift).toContain('"pasteConsumption"');
    expect(swift).toContain('"pasteConsumedConfirmed"');
  });

  it('rejects unknown delivery modes, bad settle/slice ranges and non-numeric values', () => {
    expect(() => nativeArgsToCliFlags('scroll', { pid: 1, windowId: 2, x: 1, y: 2, dy: 3, delivery: 'foreground' })).toThrowError(/delivery/);
    expect(() => nativeArgsToCliFlags('atomic-paste', { pid: 1, windowId: 2, text: 'x', settleMs: -1 })).toThrowError(/settleMs/);
    expect(() => nativeArgsToCliFlags('atomic-paste', { pid: 1, windowId: 2, text: 'x', settleMs: 5001 })).toThrowError(/settleMs/);
    expect(() => nativeArgsToCliFlags('atomic-paste', { pid: 1, windowId: 2, text: 'x', sliceMs: -5 })).toThrowError(/sliceMs/);
    expect(() => nativeArgsToCliFlags('atomic-paste', { pid: 1, windowId: 2, text: 'x', settleMs: 'fast' })).toThrowError(/finite number/);
  });
});
