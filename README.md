<div align="center">
  <img src="./docs/assets/hero-banner.svg" alt="Paradesk — parallel desktop execution engine for multi-agent workflows on macOS" width="100%" />

  <p><strong>Parallel desktop execution for multi-agent workflows on macOS.</strong><br />
  Background Chrome tabs over CDP, a persistent Swift 6 native helper, per-window locks, and adaptive micro-timeslicing.<br />
  No focus fights. No duplicate VMs. No fabricated numbers.</p>

  <p>
    <img alt="macOS 14+" src="https://img.shields.io/badge/macOS-14%2B-000000?logo=apple&amp;logoColor=white" />
    <img alt="Swift 6" src="https://img.shields.io/badge/Swift-6-F05138?logo=swift&amp;logoColor=white" />
    <img alt="Node 20+" src="https://img.shields.io/badge/Node-20%2B-5FA04E?logo=nodedotjs&amp;logoColor=white" />
    <img alt="MCP stdio" src="https://img.shields.io/badge/MCP-stdio-D97757" />
    <img alt="License: MITNC-1.0" src="https://img.shields.io/badge/License-MITNC--1.0-2563EB" />
  </p>

  <p><strong>English</strong> · <a href="./README.zh-CN.md">简体中文</a></p>

  <p>
    <a href="#quick-start">Quick Start</a> ·
    <a href="#verified-benchmarks">Benchmarks</a> ·
    <a href="#architecture">Architecture</a> ·
    <a href="#real-world-app-compatibility">Compatibility</a> ·
    <a href="#cli--mcp">CLI &amp; MCP</a> ·
    <a href="#agent-skill">Agent Skill</a> ·
    <a href="https://zoybzo.github.io/paradesk/">Website</a> ·
    <a href="./README.zh-CN.md">简体中文</a>
  </p>
</div>

---

**Paradesk** (v0.2) gives each worker its own session for controlling background Chrome tabs and native macOS windows through one local daemon. Workers drive web pages and desktop apps at the same time without grabbing the user's foreground window or clobbering the clipboard. Licensed **MIT + NO CLAUDE (MITNC-1.0)** — see [License](#license).

## Why Paradesk?

Most computer-use agents assume one active desktop: one foreground window, one pointer, one clipboard, one task at a time. Running several agents then means serializing their work or letting them fight over focus.

VMs solve isolation by duplicating the machine — and with it duplicate logins, duplicate app state, and heavier setup. Paradesk keeps the real desktop but uses channels that do not require foreground ownership whenever the target supports them, and states plainly when a target does not:

- **Chrome / Electron tabs over CDP.** Background tabs (`Target.createTarget({ background: true })`) with focus emulation and lifecycle keep-alive re-injection. Genuinely parallel, zero focus changes.
- **Native apps with an accessibility tree.** Background AX reads and actions plus `ScreenCaptureKit` captures, with no window activation.
- **Closed UI shells that ignore background input.** A short, explicit **micro-slice** (`activate → input → restore`) bounded by a global lock and human-idle detection. Reported as `delivery: "micro-slice"` with `focusSliceMs`, never disguised as background work.

| Capability | Traditional single-focus CUA | macOS VMs (Tart / Lume) | **Paradesk** |
| --- | :---: | :---: | :---: |
| Same-app browser concurrency | ❌ Serialized on one foreground window | ✅ Separate VM, separate Chrome | ✅ **Parallel background CDP tabs in the host Chrome** (3 tabs, 2.95×) |
| Native background reads | ⚠️ Often needs foreground/visible window | ✅ Inside each VM | ✅ AX tree + `ScreenCaptureKit` on occluded windows, no activation |
| Native background writes | ❌ Drives the foreground window | ✅ Inside each VM | ⚠️ Real background AX on Electron (`Gemini.app`); ~0.8–1.1s micro-slice on closed shells |
| Existing logins | ✅ Host session | ❌ Fresh login per VM | ✅ Host session: existing cookies, apps, and accounts |
| Focus stealing | ❌ Owns the foreground | ✅ None on the host | ✅ **0 focus changes in all background runs**; micro-slice briefly activates, then restores |
| Host RAM & disk | Low | High — a full OS image per VM | Low — one daemon + one persistent Swift helper |
| Apple 2-VM cap | Not applicable | ❌ Capped at 2 concurrent macOS VMs | ✅ No VM cap; writes serialize only per `pid:windowId` |

> Honest scope: Paradesk is not a sandbox and does not make every app background-controllable. The [compatibility matrix](#real-world-app-compatibility) shows exactly where each channel works on the verified machine — and where it does not.

## Verified Benchmarks

![Paradesk verified benchmarks](./docs/assets/benchmark.svg)

Measured on an unlocked desktop: **macOS 26.6.2 (arm64)**, **Swift 6.3.3**, **Node v23.10.0**, **Chrome 159.0.8154.110**. Every figure is copied from a repeated run of the scripts in `scripts/`.

| Scenario | Parallel run | Serial baseline | Speedup | Focus samples / changes |
| --- | ---: | ---: | ---: | :---: |
| Chrome 3-Tab (`verify:chrome`) | **1303.9 ms** wall | 3844.2 ms | **2.95×** | 31 / **0** |
| Cross-App (`verify:cross-app`) | **791.1 ms** wall | 1693.8 ms | **2.67×** | 22 / **0** |
| Interactive E2E (`verify:e2e-interactive`) | **829.29 ms** wall | 2016.05 ms | **2.43×** | 115 / **0** |
| Persistent helper RPC vs oneshot spawn | **1.82 ms** median | 69.36 ms median | **38.11×** | — (5 samples each) |

- **Chrome 3-Tab** — three workers drive three owned background tabs concurrently: `maxConcurrent=3`, wall 1303.9 ms, serial sum 3844.2 ms (2540.3 ms saved). Existing tab count and IDs unchanged (2 before, 2 after); all 3 owned tabs closed; screenshots 2400×1770.
- **Cross-App** — one Chrome background tab plus `Gemini.app` and `Finder.app`: `limitations=[]`, wall 791.1 ms, concurrent work 633.7 ms, serial sum 1693.8 ms. Clipboard verified consistent afterward.
- **Interactive E2E** — two separate-PID `ParadeskTestWindow` instances plus one Chrome background tab doing real input: native `set-value`, `click` ×3, `scroll`, `press-key`, screenshot, Chrome DOM marker and file upload. Window state stayed isolated; the clipboard (29 chars) was unchanged; clipboard restore verified for the dry-run paste.
- **Persistent helper RPC** — the same `atomic-paste --dry-run` end-to-end call costs a 1.82 ms median through `paradesk-native serve` (1.96 / 1.82 / 1.45 / 1.55 / 1.83 ms) versus 69.36 ms median with per-call spawn (69.36 / 70.83 / 66.33 / 72.16 / 64.35 ms) — **38.11× faster**, about 67.5 ms saved per call.

Artifacts from verification runs go to the gitignored `.paradesk-test-artifacts/` directory. If the display is asleep or the screen is locked, capture is unavailable (`SCStreamError -3811`) and `verify:cross-app` reports `PARTIAL PASS` with `screen_locked` instead of pretending success.

## Architecture

```mermaid
flowchart TB
    subgraph clients["Workers & clients"]
        W["Worker A / Worker B / Worker C"]
        M["MCP clients<br/>Claude · Codex · Orca …"]
    end

    CLI["paradesk CLI"]
    MCP["paradesk mcp<br/>stdio JSON-RPC 2.0"]

    subgraph daemon["paradeskd — one Unix-socket daemon"]
        S["Sessions<br/>TTL · heartbeat renewal · owned tab cleanup"]
        L["LockManager<br/>per-window FIFO write locks · read lock-free · global micro-slice mutex"]
    end

    subgraph engineA["Engine A — CDP"]
        CDP["src/engines/cdp<br/>owned background tabs · focus emulation · keep-alive"]
    end

    P["probe-app<br/>CDP port · AX readability · recommended channel"]

    subgraph engineB["Engine B — paradesk-native (Swift 6)"]
        BR["NativeBridge<br/>persistent NDJSON serve · oneshot fallback"]
        NAT["WindowDiscovery · ScreenCaptureKit<br/>AXUIElement · CGEvent / SkyLight · NSPasteboard"]
    end

    subgraph targets["Target apps"]
        CH["Chrome tabs"]
        GA["Gemini.app"]
        FI["Finder.app"]
        BD["BaiduNetdisk / Quark"]
    end

    W --> CLI
    M --> MCP
    CLI -->|"HTTP over Unix socket · autostart"| S
    MCP -->|"HTTP over Unix socket"| S
    S --> L
    L --> CDP
    L --> BR
    S --> P
    CDP -->|"DevTools Protocol"| CH
    BR --> NAT
    NAT -->|"AX + ScreenCaptureKit (background)"| GA
    NAT -->|"AX + ScreenCaptureKit (background)"| FI
    NAT -->|"background capture · micro-slice input"| BD
    P -.-> GA
```

**Locking model in one paragraph.** Read commands (`windows`, `apps`, `frontmost`, `tree`, `screenshot`, `wait`, browser reads) take no write lock; screenshot capture is serialized only in its critical section (cross-process `flock` and an in-process async gate in `serve`). Native writes (`click`, `set-value`, `type`, `scroll`, `press-key`) serialize per `pid:windowId` and run in parallel across windows. `atomic-paste` / `atomic-hotkey` take the window lock plus the global micro-slice mutex. Chrome CDP tabs never take a native window lock.

### Session & isolation guarantees

- **Strict tab ownership.** Engine A creates tabs with `Target.createTarget({ background: true })`, tracks them in `ownedTargets`, and refuses to act on any other target with a structured error. Sessions expire by TTL or heartbeat renewal and close owned tabs on close, expiry, or daemon shutdown.
- **Channel probing.** `paradesk probe-app --app <name|bundleId>` checks the CDP port, AX readability (including manual AX unlock attempts), and recommends `cdp`, `native_ax`, or `native_coords` before a worker commits to a strategy.
- **One local interface.** `paradeskd` (default `~/.paradesk/paradesk.sock`), the `paradesk` CLI, and a dependency-free stdio JSON-RPC 2.0 MCP server.

<details>
<summary><strong>Repository layout</strong></summary>

```text
src/
  types.ts                     # Session / daemon RPC / Engine A/B / permissions / error contracts
  errors.ts                    # ParadeskError + stable error codes
  engines/cdp/client.ts        # CDP WebSocket client: id/sessionId multiplexing + events
  engines/cdp/manager.ts       # owned background tabs, actions, TTL cleanup, re-injection
  engines/native/bridge.ts     # persistent paradesk-native serve NDJSON bridge (oneshot fallback)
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
    ParadeskNativeMain.swift   # argument parsing + JSON envelope + serve subcommand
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
  verify-e2e-interactive.ts    # real interactive E2E: 2 background AppKit windows + 1 Chrome tab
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

</details>

## Real-World App Compatibility

Every row was exercised on the reference machine with harmless, reversible actions. `✅` verified, `⚠️` works with a stated trade-off, `❌` not supported on that channel.

| App | Channel | Background read | Background write | Micro-slice write | Evidence & caveats |
| --- | --- | :---: | :---: | :---: | --- |
| **Chrome** (`159.0.8154.110`) | Engine A, CDP | ✅ | ✅ | — | 3 owned background tabs, **2.95×**; 31 focus samples, 0 changes; background `upload-file` via `DOM.setFileInputFiles` (no file dialog), `press-key` via `Input.dispatchKeyEvent`. |
| **Gemini.app** (`com.google.GeminiMacOS`, Electron) | Engine B, `native_ax` | ✅ | ✅ | ✅ | AXWindow tree readable (181 nodes in probe). Background `set-value`: **0.215%** pixel diff; background `type`: **0.118%**; `AXPress` new chat: **64.752%** — frontmost unchanged. Background `Cmd+V` is swallowed (**0%** diff, clipboard restored ~141 ms). Micro-slice paste: AXValue confirms consumption in **115–147 ms**, slice ~771 ms, clipboard restored. |
| **Finder.app** | Engine B, background AX + SCK | ✅ | ✅ (AX) | — | 7 AX nodes, screenshot 1840×872, `atomic-paste --dry-run` 2.76 ms with clipboard and focus restored. |
| **BaiduNetdisk** (`BaiduNetdisk_mac`) | Engine B, `native_coords` | ⚠️ Capture only | ❌ | ✅ | No `AXWindow`; manual AX unlock returns `-25205` / `-25208`; app-level 132 nodes, `readable=false`. Background scroll/click **0%** diff; `focus-without-raise` **0%**. Micro-slice scroll: **1.214%** diff (~772 ms slice); harmless navigation click: **35.605%**; prior frontmost restored. |
| **Quark** (夸克) | Engine B, `native_coords` | ⚠️ Capture only | ❌ | ✅ | No `AXWindow`; app-level 320 nodes (capped), `readable=false`. Background scroll/click **0%**; micro-slice scroll **50.623%** diff; dialog-close click **80.652%**; navigation clicks **18.501%** / **0.079%**; ~0.9–1.1 s per action; prior frontmost restored. |

- **Electron background paste ❌:** `Gemini.app` ignores directed `Cmd+V` in the background — use `set-value`, `type`, or `AXPress` for background edits, and `atomic-paste --delivery micro-slice` when a real paste is required.
- **Closed UI shells ⚠️:** apps with neither an `AXWindow` nor a CDP port still capture in the background, but writes require `--delivery micro-slice`, which briefly activates the target (switching foreground/Space for ~0.8–1.1 s) and then restores the previous app. That is **not zero-interruption**; `focus-without-raise` was probed and is not reliable on these apps.
- **Display sleep / lock screen ⚠️:** `ScreenCaptureKit` fails while the display sleeps (`SCStreamError -3811`), and AX trees hide normal windows on a locked screen. The scripts run `caffeinate -d -u -t 240`; a locked run reports `PARTIAL PASS` + `screen_locked`.

## Engineering Deep Dive

Four hard problems surfaced during live multi-app testing; each fix is in the shipped code and covered by the verification scripts.

### 1. macOS 26 ScreenCaptureKit same-identity hang

Multiple `paradesk-native` processes with the same binary identity calling `SCScreenshotManager.captureImage` on different windows at the same time could hang the capture path and trigger `SWIFT TASK CONTINUATION MISUSE`. **Fix:** `ScreenCapture.swift` serializes only the critical capture section through a cross-process `flock` plus a timeout. AX reads, CDP calls, and dry-run operations still overlap with captures — the cross-app run finished in 791.1 ms despite serialized captures, still 2.67× faster than serial.

### 2. Electron swallows `Cmd+V`; fixed paste delays race the clipboard

With background delivery, `Gemini.app` ignored directed `Cmd+V`: the field stayed empty and the clipboard restored normally. Early micro-slice defaults (`settleMs=120`, `sliceMs=200`) restored the clipboard *before* the paste was consumed, pasting the old clipboard text. Increasing fixed delays only worked for plain text and failed again with an image clipboard. **Fix:** poll the focused element's `AXValue` after paste (`pasteConsumption=ax_focused_value`, typically 115–147 ms) and snapshot/restore the full `NSPasteboardItem` set, preserving images and rich content. Defaults are now `settleMs=1000`, `sliceMs=1500` (dry-run keeps a 50 ms budget); results report `pasteConsumedConfirmed`, `pasteConsumeWaitMs`, and `clipboardContentMatchesOriginal`.

### 3. Deep AX trees vs default index mismatch

`Gemini.app` reply text sits at **AX depth 9**, so the default tree (`maxDepth=8`) never shows the leaf. Worse, `click` / `set-value --index` build indices from the default traversal, so indices taken from `tree --max-depth 20` point at different nodes. **Fix / rule:** use `tree --max-depth 20 --max-nodes 3000` for reading only, and take indices from the default `tree` output for index-based writes.

### 4. Closed UI shells ignore `focus-without-raise`

`BaiduNetdisk` and `Quark` are custom UI shells without an `AXWindow`; they return `-25205` (`AXManualAccessibility` unsupported) / `-25208` (`AXEnhancedUserInterface` not implemented). Directed `SLEventPostToPid` / `CGEventPostToPid` clicks and scrolls and the SkyLight `focus-without-raise` path reported success but changed **0 pixels** (only the title bar reacted, plus asynchronous focus drift). **Fix:** `micro-slice` — `NSRunningApplication.activate(.activateAllWindows)`, wait until the target is frontmost and its window is on-screen (~120 ms settle; 40 ms was too short), send input via the global `cghidEventTap`, then restore the prior frontmost app and verify (`focusRestored`). Every result reports `delivery`, `frontmostBefore/During/After`, and `focusSliceMs`.

## Quick Start

**Requirements:** macOS 14+ (tested on macOS 26.6.2 arm64) · Swift 6 toolchain (`/usr/bin/swift`, tested with 6.3.3) · Node.js 20+ (tested with v23.10.0; the only runtime dependency is `ws`) · Google Chrome.

```sh
# 0. Optional: check whether Chrome already exposes CDP on 9222
curl -s http://127.0.0.1:9222/json/version

#    If not, start Chrome with a dedicated debugging profile
"/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" \
  --remote-debugging-port=9222 --user-data-dir="$HOME/.paradesk/chrome-profile"
```

**macOS TCC permissions** — grant your terminal and `paradesk-native` under *System Settings → Privacy & Security*:

- **Accessibility** — AX tree reads, `AXPress`, `AXSetValue`, directed input.
- **Screen Recording** — `ScreenCaptureKit` window capture.

Missing permissions return structured JSON (`{"ok":false,"error":{"code":"permission_denied","message":"..."}}`) with a non-zero exit code instead of crashing or hanging. Verify with `paradesk native permissions`.

```sh
npm install
npm run build:all     # tsc -> dist/ + swift build -c release -> dist/bin/paradesk-native & paradesk-test-window
npm test              # Vitest: 25 tests across 5 files
npm link              # optional: puts paradesk / paradeskd on PATH (package.json bin)
```

**Verify on your own machine (one command each).** The scripts use local test pages/windows and an isolated temporary Unix socket; they never touch existing Chrome tabs or user app content.

```sh
npm run verify:chrome           # 3 parallel background Chrome tabs       -> expect ~2.95×, 0 focus changes
npm run verify:cross-app        # Chrome tab + Gemini.app + Finder reads   -> expect ~2.67×, limitations=[]
npm run verify:e2e-interactive  # 2 AppKit test windows + 1 Chrome tab    -> expect ~2.43×, isolated window state
```

Unlock the desktop for full evidence; the scripts already run `caffeinate -d -u -t 240`. Artifacts land in gitignored `.paradesk-test-artifacts/`.

| Environment variable | Default | Purpose |
| --- | --- | --- |
| `PARADESK_SOCKET` | `~/.paradesk/paradesk.sock` | Daemon Unix socket path (test isolation) |
| `PARADESK_CDP_URL` | `http://127.0.0.1:9222` | Default Chrome CDP endpoint |
| `PARADESK_NATIVE_BIN` | `dist/bin/paradesk-native`, then `.build/release` | Explicit Swift helper path |
| `PARADESK_NATIVE_MODE` | `persistent` | `persistent` reuses `paradesk-native serve`; `oneshot` spawns per call for benchmarks/debugging |

### MCP configuration

`paradesk mcp` is a dependency-free stdio JSON-RPC 2.0 server supporting `initialize`, `notifications/initialized`, `tools/list`, `tools/call`, and `ping`. Replace the path with your checkout, or use `"command": "paradesk", "args": ["mcp"]` after `npm link`:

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

Tools: `paradesk_status`, `paradesk_browser_open`, `paradesk_browser_action`, `paradesk_browser_close`, `paradesk_probe_app`, `paradesk_native_apps`, `paradesk_native_windows`, `paradesk_native_tree`, `paradesk_native_screenshot`, `paradesk_native_action`.

## CLI & MCP

Global flags: `--json`, `--socket <path>`, `--cdp-url <url>`. `paradesk` starts `paradeskd` on demand; manage it with `paradesk daemon start|status|stop`.

```sh
# Daemon telemetry: sessions / ownedTabs / active ops / lock stats / micro-slice latency / CDP & native status
paradesk status --json

# Engine A: owned background tabs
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

`paradesk-native serve` can also be driven directly over NDJSON (one JSON request per line, one response line per request):

```sh
printf '%s\n' '{"id":"1","command":"frontmost","args":[]}' | dist/bin/paradesk-native serve
```

For every command, flag, and JSON field, see **[skills/paradesk/references/cli-and-mcp.md](./skills/paradesk/references/cli-and-mcp.md)**.

## Agent Skill

The repository ships a portable Agent Skill at **[skills/paradesk/SKILL.md](./skills/paradesk/SKILL.md)** (channel routing and workflows) with [`references/cli-and-mcp.md`](./skills/paradesk/references/cli-and-mcp.md). Install it into the shared local skills directory:

```sh
npm install && npm run build:all && npm link

mkdir -p ~/.agents/skills
ln -s "$(pwd)/skills/paradesk" ~/.agents/skills/paradesk
```

## Security Model

- **Strict tab ownership.** Engine A only operates on `targetId`s created by `Target.createTarget` for its own session; any other target is refused with a structured error. Sessions clean up on close, TTL expiry, daemon shutdown, or signal. Tests only read `/json/list` to confirm existing tab count and IDs.
- **Read-only by default.** Verification scripts only list apps/windows, read AX trees, capture screenshots, and run `atomic-* --dry-run` against user apps. Live third-party write tests were run only with explicit authorization, on harmless reversible controls, and never touched files, accounts, payments, or destructive actions.
- **Human-first input yield.** Atomic micro-slice actions check HID idle time via `CGEventSource.secondsSinceLastEventType`. If the user is active they wait up to `--human-idle-ms` (default 1500 ms, bounded by a grace window) and otherwise abort with `human_active` instead of interrupting.
- **Clipboard and focus restore.** Micro-slice actions snapshot the frontmost app and the full pasteboard, restore both, and report verification (`clipboardRestored`, `clipboardContentMatchesOriginal`, `focusRestored`). `--dry-run` writes and restores the clipboard without sending key events.
- **Safe error contract.** Failures are structured (`window_not_found`, `wait_timeout`, `human_active`, `screen_locked`, `permission_denied`, …) with non-zero exit codes; no private frameworks are hard-linked (`SLEventPostToPid` is `dlsym`-probed at runtime).
- **No network during tests.** Verification uses isolated temporary Unix sockets and local HTTP servers; artifacts are gitignored and cleaned up.

## Known Limitations

- **ScreenCaptureKit concurrency.** Same-identity concurrent captures are serialized with `flock`; only the capture critical section is serialized, so AX/CDP/dry-run overlap. Higher screenshot concurrency would need separately signed helper copies — out of scope for this MVP.
- **Display sleep and locked screen.** `ScreenCaptureKit` fails while the display sleeps (`SCStreamError -3811`) and AX trees do not expose normal windows on a locked screen; scripts use `caffeinate` and report `PARTIAL PASS` + `screen_locked` rather than faking results.
- **Closed UI shells.** Apps without an `AXWindow` or CDP port (`BaiduNetdisk`, `Quark`) require `--delivery micro-slice` for writes, briefly changing foreground focus (~0.8–1.1 s) before restoring the previous app.
- **Electron background paste.** Tested Electron apps ignore directed background `Cmd+V`; use `set-value` / `type` / `AXPress`, or `atomic-paste --delivery micro-slice` with AX consumption confirmation.
- **AX index stability.** Indices from a deep `tree` traversal do not match the default traversal used by `click` / `set-value --index`; use deep trees for reading only.
- **Persistent screenshot gate.** `paradesk-native serve` serializes in-process captures with an async gate (cross-process still uses `flock`); other commands dispatch concurrently inside the persistent process.

## License

**MIT + NO CLAUDE License (MITNC-1.0)** — see [`LICENSE`](./LICENSE) (`Copyright (c) 2026 Zoybzo`, SPDX `LicenseRef-MITNC-1.0`). It grants MIT terms while excluding Anthropic PBC and affiliates from all rights; redistribution and derivative works must remain under Section 2 as written. Read the full terms before use, modification, or distribution.

## Contributing

Issues and pull requests are welcome at [github.com/Zoybzo/paradesk](https://github.com/Zoybzo/paradesk).

- Run `npm test` (25 Vitest specs) and any affected `npm run verify:*` script before opening a PR; include the command output or a committed log summary rather than estimated numbers.
- Keep benchmark claims traceable to a recorded run and a script in `scripts/`; never add synthetic timings or omit failing scenarios from the compatibility matrix.
- New native channels should probe capabilities (`probe-app`) and report `delivery`, focus transitions, and clipboard status honestly. Do not add destructive actions to verification scripts.
- Contributions are accepted under MITNC-1.0; by submitting a PR you agree your changes may be distributed under the same license.
