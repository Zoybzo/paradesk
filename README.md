# Paradesk

English | [简体中文](./README.zh-CN.md)

A parallel desktop execution engine for multi-agent workflows on macOS: Chrome CDP multi-tab control, a persistent Swift 6 native helper, per-window locking, and micro-timeslicing. No focus fights.

Paradesk (v0.2) gives each worker its own session for controlling background Chrome tabs and native macOS windows through one local daemon. Workers can drive web pages and desktop apps at the same time without grabbing the user's foreground window or clobbering the clipboard. Licensed under **MIT + NO CLAUDE License (MITNC-1.0)**; see [License](#license).

## Highlights

- **Engine A: Chrome / Electron CDP tabs in parallel.** Reuses the running Chrome (default `http://127.0.0.1:9222`). Each worker session gets its own background tab via `Target.createTarget({ background: true })`, with focus emulation and lifecycle keep-alive re-injected after navigation. `ownedTargets` strictly tracks each session's tab and never touches existing tabs. Includes background `upload-file` (`DOM.setFileInputFiles`, no macOS file dialog) and `press-key` (`Input.dispatchKeyEvent`).
- **Engine B: native macOS concurrency.** A standalone Swift 6 binary, `paradesk-native`, provides window discovery (`CGWindowListCopyWindowInfo`), background capture of occluded windows via `ScreenCaptureKit`, AX tree reads and semantic actions via `AXUIElement`, window-directed `CGEvent` input, runtime-probed SkyLight `SLEventPostToPid`, and adaptive micro-slice clipboard/focus restore with human-first HID yield. It also ships a persistent `paradesk-native serve` NDJSON mode that removes per-call cold starts.
- **Channel probing.** `paradesk probe-app --app <name|bundleId>` checks CDP, AX readability (including manual AX unlock attempts), and recommends `cdp`, `native_ax`, or `native_coords`.
- **One local interface.** Unix-socket daemon `paradeskd`, CLI `paradesk`, and a dependency-free stdio JSON-RPC 2.0 MCP server `paradesk mcp`.

## Architecture

```text
  Worker A / Worker B / Worker C        MCP clients (Claude / Codex / Orca ...)
            |                                      | stdio JSON-RPC 2.0
            v                                      v
        paradesk CLI  ---------------------->  paradesk mcp
            | HTTP over Unix socket (autostart daemon)
            v
   paradeskd  (default: ~/.paradesk/paradesk.sock, env PARADESK_SOCKET)
     |- Session lifecycle: TTL expiry + heartbeat renewal -> close owned tab
     |- LockManager
     |    |- withWindowLock(pid:windowId): same-window writes serialize, different windows run in parallel
     |    |- read commands (windows/tree/screenshot/wait/...) take NO write lock
     |    |- withMicroSliceLock(): global mutex for atomic-* micro-slice actions only
     |
     |- Engine A: CDP WebSocket client (src/engines/cdp)
     |    GET /json/version -> webSocketDebuggerUrl
     |    Target.createTarget(background) -> attachToTarget(flatten)
     |    Emulation.setFocusEmulationEnabled(true)
     |    Page.setWebLifecycleState('active')
     |    Page.frameNavigated -> re-inject focus emulation
     |    DOM.setFileInputFiles(owned tab) / Input.dispatchKeyEvent(owned tab)
     |    ownedTargets: Map<sessionId, targetId>  <- strict ownership guard
     |
     |- Probe: src/engines/probe.ts -> probe-app (CDP port + AX readability + channel)
     |
     `- Engine B: paradesk-native (Swift 6, native/ParadeskNative)
          |- NativeBridge: persistent `paradesk-native serve` NDJSON (default) | oneshot fallback
          |- WindowDiscovery: CGWindowListCopyWindowInfo(.optionAll) + NSWorkspace
          |- ScreenCapture: SCShareableContent + SCContentFilter(desktopIndependentWindow:)
          |                  + SCScreenshotManager.captureImage (occluded windows, no activate)
          |- Accessibility: AXManualAccessibility/AXEnhancedUserInterface auto-unlock + AX tree/AXPress/AXSetValue
          |- Input: directed CGEvent mouse / click / scroll / press-key + CGEventPostToPid
          |          runtime dlsym SkyLight SLEventPostToPid / _SLPSSetFrontProcessWithOptions
          |- Wait: read-only poll for AX text or window title (no lock, no focus steal)
          `- Atomic: micro-slice save/restore of frontmost app + full NSPasteboard item snapshot
```

### Repository layout

```text
src/
  types.ts                     # Session / daemon RPC / Engine A/B / permissions / error contracts
  errors.ts                    # ParadeskError + stable error codes
  engines/cdp/client.ts        # CDP WebSocket client: id/sessionId multiplexing + events
  engines/cdp/manager.ts       # owned background tabs, actions, TTL cleanup, re-injection
  engines/native/bridge.ts     # persistent `paradesk-native serve` NDJSON bridge (oneshot via PARADESK_NATIVE_MODE=oneshot)
  engines/probe.ts             # probe-app: CDP port / AX readability + recommendedChannel
  daemon/lock-manager.ts       # per-window FIFO write locks, global micro-slice lock, stats
  daemon/server.ts             # Unix-socket HTTP JSON API + session manager + /status telemetry
  daemon/index.ts              # paradeskd entrypoint, signal cleanup
  daemon/client.ts             # daemon HTTP client, autostart
  cli/index.ts                 # paradesk CLI (--json, browser/native/session/daemon/probe-app/mcp)
  mcp/server.ts                # minimal MCP stdio JSON-RPC 2.0 server
native/ParadeskNative/
  Package.swift
  Sources/ParadeskNative/
    ParadeskNativeMain.swift   # argument parsing + JSON envelope + `serve` subcommand
    Serve.swift                # persistent NDJSON stdio server: concurrent dispatch + screenshot gate
    WindowDiscovery.swift      # CGWindowListCopyWindowInfo + NSWorkspace
    ScreenCapture.swift        # ScreenCaptureKit background screenshot + macOS 26 capture mutex
    Accessibility.swift        # manual AX unlock, AX tree, AXPress, AXSetValue
    InputSynthesis.swift       # directed CGEvent click/type/scroll/press-key + adaptive micro-slice atomic actions
    Wait.swift                 # read-only polling wait for AX text / window title
    SkyLight.swift             # runtime dlsym probes (no private framework hard link)
    Support.swift              # geometry, frontmost app, HID idle, permissions
  Sources/ParadeskTestWindow/  # harmless sandbox AppKit test window (--title --state-file --x --y)
scripts/
  verify-chrome-parallel.ts    # 3 concurrent background-tab workers on real Chrome
  verify-cross-app.ts          # Chrome background tab + native screenshots/AX/dry-run concurrency
  verify-e2e-interactive.ts    # real interactive E2E: 2 background AppKit windows + 1 Chrome background tab
skills/paradesk/
  SKILL.md                     # portable Agent Skill (channel routing, workflows)
  references/cli-and-mcp.md    # CLI and MCP quick reference
test/
  lock-manager.test.ts         # parallel/overlap/serialization/micro-slice tests
  cdp-manager.test.ts          # mock CDP websocket: ownership, upload-file, press-key, re-injection
  native-bridge.test.ts        # persistent NDJSON routing, crash respawn, oneshot fallback, atomic contracts
  mcp-server.test.ts           # real stdio subprocess: initialize -> tools/list -> tools/call
  probe.test.ts                # app alias/underscore matching, app-level fallback when no AX window
```

## Why Paradesk?

Most computer-use agents assume one active desktop: one foreground window, one mouse cursor, one clipboard, one task at a time. Running several agents then means either serializing their work or letting them fight over focus and pasteboards.

VMs solve isolation by duplicating the machine, which also means duplicate logins, duplicate app state, and heavier setup. Paradesk takes a different route: share the real desktop, but use channels that do not need foreground ownership whenever the target supports them.

- Web apps in Chrome run in background tabs over CDP. They are genuinely parallel and do not change foreground focus.
- Native apps that expose a normal accessibility tree run through background AX actions and `ScreenCaptureKit` captures, also without stealing focus.
- Apps that ignore background input fall back to a short micro-slice: activate, send input, restore the previous app. Paradesk reports this explicitly (`delivery`, `frontmostBefore/During/After`, `focusRestored`) instead of pretending it was background work.
- Every write is serialized per `pid:windowId`, while reads and writes across different windows run concurrently. Clipboard and foreground changes are protected by a global micro-slice lock and human-idle detection.

It is not a sandbox and it does not make every app background-controllable. The verified matrix below shows where each channel works on this machine, including where it does not.

## Verified Real-World Matrix

Measured on macOS 26.6.2 (arm64), Swift 6.3.3, Node v23.10.0, Chrome 159.0.8154.110, with the desktop unlocked. Numbers come from the scripts in `scripts/` and the live-app tests recorded in [README.zh-CN.md](./README.zh-CN.md). No synthetic timing figures.

| Target | Channel | Result | Evidence |
| --- | --- | --- | --- |
| Chrome background tabs (3 workers) | Engine A (CDP) | **2.95x** speedup, true parallel | Wall clock 1303.9ms vs serial sum 3844.2ms; `maxConcurrent=3`; 31 focus samples, 0 changes; existing 2 tabs untouched; 3 owned tabs closed |
| Cross-app: Chrome tab + `Gemini.app` + Finder | Engine A + Engine B (AX / ScreenCaptureKit) | **2.67x** speedup, full PASS | Wall clock 791.1ms, concurrent work 633.7ms, serial sum 1693.8ms; 22 focus samples, 0 changes; clipboard restored; `limitations=[]` |
| Interactive E2E: 2 AppKit test windows + 1 Chrome tab | Engine A + Engine B | **2.43x** speedup, true overlap | Wall clock 829.29ms vs serial sum 2016.05ms; `maxConcurrent=3`; 115 focus samples, 0 changes; isolated window state; zero leftovers |
| Persistent vs oneshot helper | `paradesk-native serve` vs spawn per call | **38.11x** faster RPC | `atomic-paste --dry-run` median **1.82ms** persistent vs **69.36ms** oneshot (5 samples each), about 67.54ms saved per call |
| `Gemini.app` | Engine B, pure background AX | **0 focus steal** for AX actions | Background `set-value` pixel diff 0.215%, background `type` 0.118%; AXPress new chat diff 64.752%; frontmost unchanged; `probe-app` reads native AXWindow tree (181 nodes, `recommendedChannel=native_ax`) |
| `Gemini.app` background `Cmd+V` | Engine B, `atomic-paste` background | Fails on Electron | Input stays empty, pixel diff 0%; clipboard restored in ~141ms. Use `set-value` / `type` instead |
| `Gemini.app` real paste | Engine B, `atomic-paste --delivery micro-slice` | Works with AX consumption check | AXValue confirms paste in ~115ms; full clipboard restored; `durationMs≈256ms`, `focusSliceMs≈771ms`; prior frontmost app restored |
| `Finder.app` | Engine B, background AX + ScreenCaptureKit | Works in background | 7 AX nodes, screenshot 1840x872 in cross-app run, `atomic-paste --dry-run` 2.76ms with clipboard and focus restored |
| `BaiduNetdisk` (`BaiduNetdisk_mac`) | Engine B | Background writes swallowed; `micro-slice` works | Background scroll and click: 0% pixel diff. `micro-slice` scroll: 1.214% diff, focus slice ~772ms (about 0.8s); harmless navigation click 35.605% diff; prior frontmost restored |
| `Quark` | Engine B | Background writes swallowed; `micro-slice` works | Background scroll and click: 0% pixel diff. `micro-slice` scroll: 50.623% diff; dialog close / navigation clicks 80.652% / 18.501%; about 0.9-1.1s per action; prior frontmost restored |

Honest limitation: `Gemini.app` is the only tested third-party app exposing a native `AXWindow` tree, so pure background AX writes work there with 0 focus change. `BaiduNetdisk` and `Quark` do not expose `AXWindow` and ignore background directed input, so writes require a micro-slice that briefly activates the target (switching Space/foreground) for about 0.8-1.1s and then restores the previous app. That is not zero-interruption. `focus-without-raise` was also tested and is not a reliable alternative on those apps. Screenshots remain background-only for all of them.

## Hard-Won Engineering Lessons

1. **macOS 26 ScreenCaptureKit same-identity hang.** Multiple `paradesk-native` processes with the same binary identity calling `SCScreenshotManager.captureImage` on different windows at once can hang the capture path and trigger `SWIFT TASK CONTINUATION MISUSE`. `ScreenCapture.swift` serializes only the actual capture critical section with a cross-process `flock` and a timeout. AX tree reads, CDP calls, and dry-run work still overlap with captures. The cross-app run finished in 791.1ms because of this, still 2.67x faster than the serial sum.
2. **Electron swallows background `Cmd+V`, and fixed paste delays race.** With background delivery, `Gemini.app` ignored directed `Cmd+V`: the field stayed empty and the clipboard was restored normally. Early micro-slice defaults (`settleMs=120`, `sliceMs=200`) restored the clipboard before the paste was consumed, so the old clipboard text got pasted instead. Bumping fixed delays helped only for plain text and failed again when the clipboard held an image. The fix polls the focused element's `AXValue` after paste (`pasteConsumption=ax_focused_value`, typically 115-147ms) and restores a full `NSPasteboardItem` snapshot, preserving images and rich content. Defaults are now `settleMs=1000` and `sliceMs=1500`; results include `pasteConsumedConfirmed`, `pasteConsumeWaitMs`, and `clipboardContentMatchesOriginal`.
3. **Deep AX trees break index assumptions.** Gemini reply text sits at AX depth 9, so default `tree` (`maxDepth=8`) never shows the leaf. Worse, `click` / `set-value --index` collect indices using the default traversal, so indices from `tree --max-depth 20` point at different nodes. Use `tree --max-depth 20 --max-nodes 3000` only for reading; use default `tree` indices for index-based writes.
4. **Closed UI clients ignore `focus-without-raise`.** `BaiduNetdisk` and `Quark` are Electron/Qt-style custom shells without an `AXWindow`. Directed `SLEventPostToPid` / `CGEventPostToPid` clicks and scrolls returned success but changed 0 pixels. The SkyLight `focus-without-raise` path was also unreliable: only the title bar reacted and asynchronous activation shifted focus. The workable path is `micro-slice`: `NSRunningApplication.activate(.activateAllWindows)`, wait until the target is frontmost and its window is on-screen (about 120ms settle; 40ms was too short), send input through the global `cghidEventTap`, then restore and verify the prior frontmost app.

## Quick Start

Requirements:

- macOS 14+ (tested on macOS 26.6.2 arm64)
- Swift 6 toolchain (`/usr/bin/swift`, tested with Swift 6.3.3)
- Node.js 20+ (tested with Node v23.10.0); only runtime dependency is `ws`
- Chrome with remote debugging enabled:

```sh
# If Chrome already exposes CDP on 9222, skip this
curl -s http://127.0.0.1:9222/json/version

# Otherwise start it with a dedicated profile
"/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" \
  --remote-debugging-port=9222 --user-data-dir="$HOME/.paradesk/chrome-profile"
```

Grant macOS TCC permissions to your terminal and `paradesk-native` under System Settings -> Privacy & Security:

- **Accessibility**: AX tree reads, `AXPress`, `AXSetValue`, directed input.
- **Screen Recording**: `ScreenCaptureKit` window capture.

Missing permissions return structured JSON errors such as `{"ok":false,"error":{"code":"permission_denied","message":"..."}}` with a non-zero exit code instead of crashing or hanging. Check with `paradesk native permissions`.

Install, build, and test:

```sh
npm install
npm run build:all     # tsc -> dist/ + swift build -c release -> dist/bin/paradesk-native and paradesk-test-window
npm test              # Vitest unit tests
```

`package.json` exposes `bin: { paradesk, paradeskd }`. Run `node dist/cli/index.js ...` directly or `npm link` to put `paradesk` / `paradeskd` on your PATH.

### Verify it yourself (one-command demos)

The verification scripts are the easiest way to see the engine work on your own machine. They use local test pages/windows and a temporary Unix socket; they do not touch existing Chrome tabs or user app content. The cross-app script briefly runs `caffeinate -d -u -t 240` so ScreenCaptureKit is not blocked by display sleep.

```sh
npm run verify:chrome           # 3 parallel background Chrome tabs; expect ~2.95x and 0 focus changes
npm run verify:cross-app        # Chrome tab + Gemini.app + Finder read-only concurrency; expect ~2.67x
npm run verify:e2e-interactive  # 2 native test windows + 1 Chrome tab doing real input, upload, scroll, wait; expect ~2.43x
```

Recorded runs on an unlocked desktop: `verify:chrome` 1303.9ms wall / 3844.2ms serial sum (2.95x), `verify:cross-app` 791.1ms wall / 1693.8ms serial sum (2.67x) with `limitations=[]`, `verify:e2e-interactive` 829.29ms wall / 2016.05ms serial sum (2.43x) with persistent helper RPC at 1.82ms median vs 69.36ms oneshot. Artifacts go to the gitignored `.paradesk-test-artifacts/` directory. If the desktop is locked, screenshots and AX fail and `verify:cross-app` reports `screen_locked` with `PARTIAL PASS`; unlock and rerun for full focus-stability evidence.

Environment variables:

| Variable | Default | Purpose |
| --- | --- | --- |
| `PARADESK_SOCKET` | `~/.paradesk/paradesk.sock` | Daemon Unix socket path (useful for test isolation) |
| `PARADESK_CDP_URL` | `http://127.0.0.1:9222` | Default Chrome CDP endpoint |
| `PARADESK_NATIVE_BIN` | `dist/bin/paradesk-native`, then `.build/release` | Explicit Swift helper path |
| `PARADESK_NATIVE_MODE` | `persistent` | `persistent` reuses `paradesk-native serve`; `oneshot` spawns per call for benchmarks or debugging |

## CLI & MCP

Global flags: `--json`, `--socket <path>`, `--cdp-url <url>`. `paradesk` starts `paradeskd` on demand. Manage it with `paradesk daemon start|status|stop`.

```sh
# Daemon and telemetry: sessions / ownedTabs / active ops / lock stats / micro-slice latency / CDP and native status
paradesk status --json

# Engine A: background tabs
paradesk browser open https://example.com --worker worker-a --ttl 300000
paradesk browser act <sessionId> navigate --url https://example.com
paradesk browser act <sessionId> snapshot
paradesk browser act <sessionId> eval --expression 'document.title'
paradesk browser act <sessionId> click --selector '#submit'
paradesk browser act <sessionId> type --selector '#input' --text 'hello'
paradesk browser act <sessionId> wait --selector '#done' --timeout 5000
paradesk browser act <sessionId> upload-file --selector '#uploader' --file /tmp/report.txt
paradesk browser act <sessionId> press-key --key cmd+a
paradesk browser act <sessionId> screenshot --out /tmp/shot.png --format png
paradesk browser close <sessionId>

# Engine B: native helper through the daemon
paradesk native permissions
paradesk native apps
paradesk native frontmost
paradesk native windows --app Gemini
paradesk native tree --pid <pid> --window-id <window-id> --max-depth 6 --max-nodes 200
paradesk native screenshot --window-id <window-id> --out /tmp/gemini.png --format png
paradesk native set-value --pid <pid> --window-id <id> --index 5 --value 'new text'
paradesk native click --pid <pid> --window-id <id> --index 3
paradesk native scroll --pid <pid> --window-id <id> --x 200 --y 300 --dy 120 --unit pixel
paradesk native press-key --pid <pid> --window-id <id> --key Enter
paradesk native wait --pid <pid> --window-id <id> --text 'Clicks: 3' --timeout-ms 3000 --poll-ms 25

# Writes for apps that ignore background input
paradesk native scroll --pid <pid> --window-id <id> --x 200 --y 300 --dy 120 --delivery micro-slice
paradesk native click --pid <pid> --window-id <id> --x 120 --y 80 --delivery micro-slice

# Adaptive micro-slice atomic actions (default human-idle 1500ms; 0 disables the wait; --dry-run sends no keys)
paradesk native atomic-paste --pid <pid> --window-id <id> --text 'hello' --human-idle-ms 1500
paradesk native atomic-paste --pid <pid> --window-id <id> --text 'hello' --dry-run --human-idle-ms 0

# Channel probe
paradesk probe-app --app Gemini
paradesk probe-app --app BaiduNetdisk_mac --json
```

For the complete command list, flags, and JSON fields, see [skills/paradesk/references/cli-and-mcp.md](./skills/paradesk/references/cli-and-mcp.md). `paradesk-native serve` can also be driven manually over NDJSON:

```sh
printf '%s\n' '{"id":"1","command":"frontmost","args":[]}' | dist/bin/paradesk-native serve
```

### MCP configuration

`paradesk mcp` is a minimal stdio JSON-RPC 2.0 MCP server supporting `initialize`, `notifications/initialized`, `tools/list`, `tools/call`, and `ping`. Replace the path with your checkout, or use `"command": "paradesk", "args": ["mcp"]` after `npm link`:

```json
{
  "mcpServers": {
    "paradesk": {
      "command": "node",
      "args": ["/ABSOLUTE/PATH/to/paradesk/dist/cli/index.js", "mcp"]
    }
  }
}
```

Exposed tools: `paradesk_status`, `paradesk_browser_open`, `paradesk_browser_action`, `paradesk_browser_close`, `paradesk_probe_app`, `paradesk_native_apps`, `paradesk_native_windows`, `paradesk_native_tree`, `paradesk_native_screenshot`, `paradesk_native_action`.

## Agent Skill

The repository ships a portable Agent Skill at [`skills/paradesk/SKILL.md`](./skills/paradesk/SKILL.md), with channel routing and workflows, plus [`references/cli-and-mcp.md`](./skills/paradesk/references/cli-and-mcp.md).

Install it into the shared local skills directory:

```sh
npm install && npm run build:all && npm link

mkdir -p ~/.agents/skills
ln -s "$(pwd)/skills/paradesk" ~/.agents/skills/paradesk
```

## Security & Safety Boundaries

- **Strict tab ownership.** Engine A only operates on `targetId`s created by `Target.createTarget` for its own session. It refuses other targets with a structured error. Sessions clean up on close, TTL expiry, daemon shutdown, or signal. Tests only read `/json/list` to confirm existing tab count and IDs.
- **Read-only by default.** The verification scripts only list apps/windows, read AX trees, capture screenshots, and run `atomic-* --dry-run` against user apps. Write tests against live third-party apps were run only with explicit authorization, on harmless reversible controls, and never touched files, accounts, payments, or destructive actions. `--dry-run` writes and restores the clipboard and sends no real key events.
- **Human-first input yield.** Atomic micro-slice actions check HID idle time via `CGEventSource.secondsSinceLastEventType`. If the user is active, they wait up to `--human-idle-ms` (default 1500ms, bounded by a grace window) and otherwise abort with `human_active` instead of interrupting.
- **Clipboard and focus restore.** Micro-slice actions snapshot the frontmost app and the full pasteboard, restore both, and report whether verification succeeded (`clipboardRestored`, `clipboardContentMatchesOriginal`, `focusRestored`).
- **No network during tests.** Verification uses isolated temporary Unix sockets and local HTTP servers. Test artifacts are gitignored and cleaned up.

## Known Limitations

- **macOS 26 ScreenCaptureKit concurrency.** Same-identity concurrent captures are serialized across processes with `flock`; only the image capture critical section is serialized, so AX/CDP/dry-run still overlap. Higher screenshot concurrency would require separately signed helper copies, which is out of scope for this MVP.
- **Display sleep and lock screen.** ScreenCaptureKit fails while the display sleeps (`SCStreamError -3811`), and AX trees do not expose normal windows on a locked screen. Scripts use `caffeinate` to avoid or wake display sleep; locked runs report `PARTIAL PASS` with `screen_locked`.
- **Closed UI shells.** Apps without an `AXWindow` and without a CDP port (tested: `BaiduNetdisk`, `Quark`) require `--delivery micro-slice` for writes, which briefly changes foreground focus. `focus-without-raise` is probed and reported honestly, but is not reliable for them.
- **Electron background paste.** Background directed `Cmd+V` is ignored by Electron apps tested here. Use `set-value`/`type`/`AXPress` for background input, or `atomic-paste --delivery micro-slice` for real paste with AX consumption confirmation.
- **AX index stability.** Indices from a deep `tree` traversal do not match the default traversal used by `click`/`set-value --index`. Use deep trees for reading only.
- **Persistent screenshot gate.** `paradesk-native serve` serializes in-process captures with an async gate; cross-process captures still use `flock`. Other commands run concurrently inside the persistent process.

## License

This project is licensed under the **MIT + NO CLAUDE License (MITNC-1.0)**. See [`LICENSE`](./LICENSE) for the full terms (`Copyright (c) 2026 Zoybzo`). `package.json` uses the SPDX identifier `LicenseRef-MITNC-1.0`. Read the full terms before use, modification, or distribution.
