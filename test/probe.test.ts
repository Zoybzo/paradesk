import { describe, expect, it } from 'vitest';
import { ParadeskError } from '../src/errors.js';
import { matchApps, probeApp } from '../src/engines/probe.js';
import type { NativeBridge } from '../src/engines/native/bridge.js';

interface FakeNativeOptions {
  apps?: Array<{ pid: number; name?: string; bundleId?: string }>;
  windows?: Array<Record<string, unknown>>;
  tree?: (args: Record<string, unknown>) => unknown;
}

function fakeNative(options: FakeNativeOptions): NativeBridge {
  return {
    isAvailable: () => true,
    apps: async () => options.apps ?? [],
    windows: async () => options.windows ?? [],
    tree: async (args: Record<string, unknown>) => {
      if (!options.tree) return { nodes: [] };
      return options.tree(args);
    },
  } as unknown as NativeBridge;
}

describe('probe-app app matching', () => {
  const running = [
    { pid: 14538, name: 'Gemini', bundleId: 'com.google.GeminiMacOS' },
    { pid: 16951, name: '夸克', bundleId: 'com.quark.desktop' },
    { pid: 16954, name: '百度网盘', bundleId: 'com.baidu.BaiduNetdisk-mac' },
    { pid: 22222, name: '阿里云盘', bundleId: 'com.alibaba.aliyundrive' },
  ];

  it('matches underscore product names against hyphenated bundle ids', () => {
    const matched = matchApps(running, 'BaiduNetdisk_mac');
    expect(matched.map((a) => a.pid)).toEqual([16954]);
  });

  it('matches bundle ids and common localized aliases', () => {
    expect(matchApps(running, 'Quark').map((a) => a.pid)).toEqual([16951]);
    expect(matchApps(running, 'aDrive').map((a) => a.pid)).toEqual([22222]);
    expect(matchApps(running, 'com.google.GeminiMacOS').map((a) => a.pid)).toEqual([14538]);
    expect(matchApps(running, 'not-running-app')).toEqual([]);
  });
});

describe('probe-app window fallback', () => {
  it('falls back to the app-level tree and reports manual AX diagnostics when AXWindow mapping fails', async () => {
    const calls: Array<Record<string, unknown>> = [];
    const pid = process.pid;
    const native = fakeNative({
      apps: [{ pid, name: '百度网盘', bundleId: 'com.baidu.BaiduNetdisk-mac' }],
      windows: [{ windowId: 65868, pid, title: '百度网盘', layer: 0, isOnScreen: false, bounds: { x: 0, y: 0, width: 900, height: 600 } }],
      tree: (args) => {
        calls.push(args);
        if (args.windowId !== undefined) {
          // Real native bridge errors wrap the native code in details.nativeCode.
          throw new ParadeskError('native_error', 'Could not map CoreGraphics window to AXWindow', { nativeCode: 'window_not_found' });
        }
        return {
          nodes: [
            { role: 'AXApplication' },
            { role: 'AXMenuBar' },
            { role: 'AXMenuBarItem', title: '文件' },
            { role: 'AXMenuBarItem', title: '编辑' },
          ],
          manualAxAttempted: true,
          manualAxImproved: false,
          nodesBeforeManualAx: 4,
        };
      },
    });

    const result = await probeApp({ app: 'BaiduNetdisk_mac' }, native);
    expect(calls).toHaveLength(2);
    expect(calls[0].windowId).toBe(65868);
    expect(calls[1].windowId).toBeUndefined();
    expect(result.app).toBe('百度网盘');
    expect(result.accessibility).toMatchObject({
      readable: false,
      nodeCount: 4,
      nodesBeforeManualAx: 4,
      manualAxAttempted: true,
      manualAxImproved: false,
    });
    expect(result.recommendedChannel).toBe('native_coords');
    expect(result.reason).toContain('did not expose a usable window');
  });
});
