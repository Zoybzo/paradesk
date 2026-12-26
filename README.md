# Paradesk

Parallel desktop execution engine for multi-agent workflows on macOS.

多个 AI Worker 并发操作同一台 Mac 时，常见的问题是抢同一个前台窗口、互相覆盖剪贴板，或者只能把整项任务排队串行执行。Paradesk（v0.2）把 **Chrome/Electron 后台 Tab（CDP）** 与 **原生 App 窗口（ScreenCaptureKit + Accessibility + 进程定向输入）** 统一到同一个本地守护进程，让不同 Worker 各用各的会话并行操作，而不抢占用户当前前台窗口与剪贴板。许可证为 **MIT + NO CLAUDE License (MITNC-1.0)**，详见 [License](#license)。

- **Engine A — Chrome / Electron CDP 多 Tab 真并行**：复用运行中的 Chrome（默认 `http://127.0.0.1:9222`），为每个 Worker session 创建独立后台 Tab（`Target.createTarget({ background: true })`），注入焦点模拟与生命周期保活，导航后自动重注入；严格追踪 `ownedTargets`，绝不触碰既有 Tab。v0.2 新增 `upload-file`（`DOM.setFileInputFiles`，**100% 后台免系统文件弹窗**）与 `press-key`（`Input.dispatchKeyEvent` 后台按键/快捷键）。
- **Engine B — macOS 原生后台并发 + 常驻引擎 + 微时间片**：Swift 6 独立可执行文件 `paradesk-native`，支持 `CGWindowListCopyWindowInfo` 窗口发现、`ScreenCaptureKit` 后台截被遮挡窗口、`AXUIElement` 无障碍树读取/语义动作、窗口定向 `CGEvent` / 运行时探测 SkyLight `SLEventPostToPid` 输入，以及带“人类优先避让”的自适应微时间片原子剪贴板/焦点恢复动作（默认真实预算 1500ms；在 `micro-slice` 模式下通过 AX 焦点元素值确认粘贴已消费后提前恢复剪贴板，通常约 0.2–0.8s）。v0.2 新增 `scroll`、`press-key`、`wait`、Electron/Chromium `AXManualAccessibility` 自动解锁，以及 `paradesk-native serve` 常驻 NDJSON 模式（消除每次 cold start）。
- **智能通道探测**：`paradesk probe-app --app <名称|bundleId>` 自动检测 CDP 端口、AX 可读性（含 manual AX 解锁前后对比与无 AXWindow 时的多节点兜底）并推荐 `cdp` / `native_ax` / `native_coords`；支持 `BaiduNetdisk` / `BaiduNetdisk_mac` / `百度网盘`、`aDrive` / `阿里云盘` 等别名匹配。
- **统一入口**：本地 Unix Domain Socket 守护进程 `paradeskd`、友好 CLI `paradesk`、标准 stdio JSON-RPC 2.0 MCP Server `paradesk mcp`。

## 架构

```text
  Worker A / Worker B / Worker C        MCP clients (Claude / Codex / Orca ...)
            │                                      │ stdio JSON-RPC 2.0
            ▼                                      ▼
        paradesk CLI  ──────────────────────►  paradesk mcp
            │ HTTP over Unix socket (autostart daemon)
            ▼
   paradeskd  (default: ~/.paradesk/paradesk.sock, env PARADESK_SOCKET)
     ├─ Session lifecycle: TTL expiry + heartbeat renewal → auto close owned tab
     ├─ LockManager
     │    ├─ withWindowLock(pid:windowId): same-window writes serialize, different windows parallel
     │    ├─ read commands (windows/tree/screenshot/...) take NO write lock
     │    └─ withMicroSliceLock(): global mutex only for atomic-* micro-slice actions (AX-confirmed paste exits early; default real budget 1500ms)
     │
     ├─ Engine A: CDP WebSocket client (src/engines/cdp)
     │    GET /json/version → webSocketDebuggerUrl
     │    Target.createTarget(background) → attachToTarget(flatten)
     │    Emulation.setFocusEmulationEnabled(true)
     │    Page.setWebLifecycleState('active')
     │    Page.frameNavigated → re-inject focus emulation
     │    DOM.setFileInputFiles(owned tab) / Input.dispatchKeyEvent(owned tab)
     │    ownedTargets: Map<sessionId, targetId>  ← strict ownership guard
     │
     ├─ Probe: src/engines/probe.ts → probe-app (CDP port + AX readability + channel)
     │
     └─ Engine B: paradesk-native (Swift 6, native/ParadeskNative)
          ├─ NativeBridge: persistent `paradesk-native serve` NDJSON (default) | oneshot fallback
          ├─ WindowDiscovery: CGWindowListCopyWindowInfo(.optionAll) + NSWorkspace
          ├─ ScreenCapture: SCShareableContent + SCContentFilter(desktopIndependentWindow:)
          │                  + SCScreenshotManager.captureImage  (occluded-window, no activate)
          ├─ Accessibility: AXManualAccessibility/AXEnhancedUserInterface auto-unlock + AX tree/AXPress/AXSetValue
          ├─ Input: directed CGEvent mouse / click / scroll / press-key + CGEventPostToPid
          │          runtime dlsym SkyLight SLEventPostToPid / _SLPSSetFrontProcessWithOptions
          ├─ Wait: read-only poll for AX text or window title (no lock, no focus steal)
          └─ Atomic: micro-slice save/restore of frontmost app + general pasteboard text (AX-confirmed paste consumption)
```

## 目录结构

```text
src/
  types.ts                     # Session / Daemon RPC / Engine A/B / permissions / error contracts
  errors.ts                    # ParadeskError + stable error codes
  engines/cdp/client.ts        # CDP WebSocket client: id/sessionId multiplexing + events
  engines/cdp/manager.ts       # owned background tabs, actions, TTL cleanup, re-injection
  engines/native/bridge.ts     # persistent `paradesk-native serve` NDJSON bridge (oneshot via PARADESK_NATIVE_MODE=oneshot)
  engines/probe.ts             # probe-app: CDP port/AX readability + recommendedChannel
  daemon/lock-manager.ts       # per-window FIFO write locks, global micro-slice lock, stats
  daemon/server.ts             # Unix-socket HTTP JSON API + session manager + /status telemetry
  daemon/index.ts              # paradeskd entrypoint, signal cleanup (closes persistent native child)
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
    InputSynthesis.swift       # directed CGEvent click/type/scroll/press-key + adaptive micro-slice atomic-paste/hotkey
    Wait.swift                 # read-only polling wait for AX text / window title
    SkyLight.swift             # runtime dlsym probes (no private framework hard link)
    Support.swift              # geometry, frontmost app, HID idle, permissions
  Sources/ParadeskTestWindow/  # harmless sandbox AppKit test window (--title --state-file --x --y)
scripts/
  verify-chrome-parallel.ts    # 3 concurrent background-tab workers real-machine verification
  verify-cross-app.ts          # Chrome bg tab + native screenshots/AX/dry-run concurrency verification
  verify-e2e-interactive.ts    # real interactive parallel E2E: 2 bg AppKit windows + 1 Chrome bg tab
test/
  lock-manager.test.ts         # parallel/overlap/serialization/micro-slice tests
  cdp-manager.test.ts          # mock CDP websocket: ownership, upload-file, press-key, re-injection
  native-bridge.test.ts        # persistent NDJSON routing, out-of-order replies, crash respawn, oneshot fallback
  mcp-server.test.ts           # real stdio subprocess: initialize → tools/list → tools/call (new tools)
  probe.test.ts                # probe-app 应用别名/下划线匹配、AX 无窗口时 app-level 兜底
```

## 环境要求与权限

- macOS 14+（实测环境 macOS 26.6.2 arm64）。
- Swift 6 toolchain（`/usr/bin/swift`，实测 Swift 6.3.3）。
- Node.js ≥ 20（实测 Node v23.10.0）；运行依赖仅 `ws`，不引入重型 MCP/框架依赖。
- Chrome 带远程调试端口运行，例如：

  ```sh
  # 已有带 CDP 9222 的 Chrome 时无需重启
  curl -s http://127.0.0.1:9222/json/version
  # 如未开启（示例：使用独立 profile 启动，不影响日常 Chrome）
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" \
    --remote-debugging-port=9222 --user-data-dir="$HOME/.paradesk/chrome-profile"
  ```

- macOS TCC 权限（首次运行请在“系统设置 → 隐私与安全性”为终端 / `paradesk-native` 授权）：
  - **辅助功能 (Accessibility)**：`AXUIElement` 树读取、`AXPress`、`AXSetValue`。
  - **屏幕录制 (Screen Recording)**：`ScreenCaptureKit` 截窗。
  - 权限缺失时 `paradesk-native` 不会崩溃或挂死，而是返回结构化 JSON 错误（如 `{"ok":false,"error":{"code":"permission_denied","message":"..."}}`）与非零退出码；可用 `paradesk native permissions` 查看当前状态。
- `verify:cross-app` 会短暂拉起 `caffeinate -d -u -t 240` 防止显示器休眠（ScreenCaptureKit 在显示器休眠时无法抓图），不发送任何键盘/鼠标事件，退出时自动结束。
- 桌面解锁时，`frontmost` 基线是真实前台 App，三组实机验收都会以完整 `PASS` 运行。若桌面处于锁屏/休眠状态，`frontmost` 基线会是 `loginwindow`；`verify:cross-app` 会把 `screen_locked` 写入 `limitations` 并标记 `PARTIAL PASS`（仍返回 0 并给出真实结果），解锁后重跑即可获得完整焦点稳定性证据。`verify:e2e-interactive` 在锁屏时会提示 `NOTE`：短暂通过 `caffeinate -d -u` 尝试唤醒无效后，仅对**自带沙盒测试窗**启用 `CGShieldingWindowLevel` 级 `orderFrontRegardless`（不激活、不改变 frontmost、不影响任何用户 App）；解锁桌面则走普通 `orderBack(nil)` 路径。

## 安装与构建

```sh
npm install
npm run build:all      # tsc → dist/ + swift build -c release → dist/bin/paradesk-native & paradesk-test-window
npm test               # vitest: lock-manager / cdp-manager / native-bridge / mcp-server / probe
npm run verify:chrome
npm run verify:cross-app
npm run verify:e2e-interactive
```

脚本定义：

| Script | 作用 |
| --- | --- |
| `npm run build` | `tsc -p tsconfig.json` 输出 ESM 到 `dist/` |
| `npm run build:native` | `swift build -c release --package-path native/ParadeskNative` 并复制 `paradesk-native` 与 `paradesk-test-window` 到 `dist/bin/` |
| `npm run build:all` | 以上两者 |
| `npm test` | Vitest 单元测试 |
| `npm run verify:chrome` | 实机 3 并发 Chrome 后台 Tab 交付验收 |
| `npm run verify:cross-app` | 实机 Chrome + 原生窗口跨 App 并发验收 |
| `npm run verify:e2e-interactive` | 真实交互级并发 E2E：2 个后台原生测试窗 + 1 个 Chrome 后台 Tab 同时点击/输入/滚动/等待/免弹窗上传 |

`package.json` 提供 `bin: { paradesk, paradeskd }`。可直接用 `node dist/cli/index.js …`，或 `npm link` 后在 PATH 中使用 `paradesk` / `paradeskd`。

常用环境变量：

| 变量 | 默认 | 说明 |
| --- | --- | --- |
| `PARADESK_SOCKET` | `~/.paradesk/paradesk.sock` | daemon Unix socket 路径（测试/多实例隔离用） |
| `PARADESK_CDP_URL` | `http://127.0.0.1:9222` | 默认 Chrome CDP 地址 |
| `PARADESK_NATIVE_BIN` | `dist/bin/paradesk-native` 优先，其次 `.build/release` | 显式指定原生助手路径 |
| `PARADESK_NATIVE_MODE` | `persistent` | `persistent` 复用常驻 `paradesk-native serve` 子进程；`oneshot` 逐次 spawn，便于基准对照/排障 |

## CLI 用法

全局 flag：`--json`（机器可读输出）、`--socket <path>`、`--cdp-url <url>`。`paradesk` 会自动按需拉起 `paradeskd`；daemon 也可手动管理：`paradesk daemon start|status|stop`。

```sh
# 守护进程与遥测（sessions / ownedTabs / 活跃操作 / 锁统计 / 微时间片耗时分布 / CDP & native 状态）
paradesk status
paradesk status --json

# Engine A：后台标签页并发
paradesk browser open https://example.com --worker worker-a --ttl 300000
paradesk browser act <sessionId> navigate --url https://example.com
paradesk browser act <sessionId> snapshot
paradesk browser act <sessionId> eval --expression 'document.title'
paradesk browser act <sessionId> click --selector '#submit'
paradesk browser act <sessionId> type --selector '#input' --text 'hello'
paradesk browser act <sessionId> wait --selector '#done' --timeout 5000
paradesk browser act <sessionId> upload-file --selector '#uploader' --file /tmp/report.txt
paradesk browser act <sessionId> upload-file --selector '#uploader' --files /tmp/a.txt,/tmp/b.txt
paradesk browser act <sessionId> press-key --key Enter
paradesk browser act <sessionId> press-key --key cmd+a
paradesk browser act <sessionId> screenshot --out /tmp/shot.png --format png
paradesk browser heartbeat <sessionId> --ttl 300000
paradesk browser list
paradesk browser close <sessionId>

# Engine B：原生命中助手（全部经 daemon，带锁与遥测）
paradesk native permissions
paradesk native apps
paradesk native frontmost
paradesk native windows --app Gemini
paradesk native tree --pid <pid> --window-id <window-id> --max-depth 6 --max-nodes 200
paradesk native tree --pid <pid> --window-id <window-id> --no-manual-ax   # 对比：关闭 AXManualAccessibility 自动解锁
paradesk native screenshot --window-id <window-id> --out /tmp/gemini.png --format png
paradesk native scroll --pid <pid> --window-id <id> --x 200 --y 300 --dy 120 --dx 0 --unit pixel
paradesk native scroll --pid <pid> --window-id <id> --x 200 --y 300 --dy 120 --delivery micro-slice   # Electron/Qt 前台内容滚动
paradesk native click --pid <pid> --window-id <id> --x 120 --y 80 --delivery micro-slice
paradesk native press-key --pid <pid> --window-id <id> --key Enter
paradesk native wait --pid <pid> --window-id <id> --text 'Clicks: 3' --timeout-ms 3000 --poll-ms 25
paradesk native wait --pid <pid> --window-title 'Done' --timeout-ms 5000
paradesk probe-app --app Gemini
paradesk probe-app --app BaiduNetdisk_mac --json
paradesk probe-app --app com.google.GeminiMacOS --pid <pid> --json

# 写操作：同窗口串行、不同窗口并行
paradesk native click --pid <pid> --window-id <id> --index 3
paradesk native click --pid <pid> --window-id <id> --x 120 --y 80
paradesk native set-value --pid <pid> --window-id <id> --index 5 --value 'new text'
paradesk native type --pid <pid> --window-id <id> --text 'hello'

# 自适应微时间片原子动作（默认 human-idle 1500ms；0 表示不等待；--dry-run 不发按键）
# 非 dry-run 默认 settle-ms 1000、slice-ms 1500；micro-slice 下 AX 确认粘贴消费后提前恢复剪贴板
paradesk native atomic-paste --pid <pid> --window-id <id> --text 'hello' --dry-run --human-idle-ms 0
paradesk native atomic-hotkey --pid <pid> --window-id <id> --key 'cmd+v' --dry-run --human-idle-ms 0
paradesk native atomic-paste --pid <pid> --window-id <id> --text 'hello' --human-idle-ms 1500

# 常驻 NDJSON 原生服务（由 NativeBridge 自动按需拉起；也可手动调试）
# 每行请求: {"id":"req-1","command":"tree","args":["--pid","123","--window-id","456"]}
# 每行响应: {"id":"req-1","ok":true,"data":{...}}
printf '%s\n' '{"id":"1","command":"frontmost","args":[]}' | dist/bin/paradesk-native serve

# MCP stdio server
paradesk mcp
```

### 引擎行为要点

**Engine A（CDP）**

- `openSession({ workerId, url?, cdpUrl?, ttlMs? })`：`Target.createTarget({ url, background: true })`；若 Chrome 版本拒绝 `background` 字段则去掉该字段重试（仍不激活窗口），随后 `Target.attachToTarget({ flatten: true })`，启用 `Page` / `Runtime` / `DOM`，注入 `Emulation.setFocusEmulationEnabled({ enabled: true })` 与 `Page.setWebLifecycleState({ state: 'active' })`，并监听 `Page.frameNavigated` 在每次导航后重新注入。
- 并发动作：`navigate`、`click`（CSS selector 或 `{x, y}`）、`type`（可选 selector 先聚焦，`Input.insertText`）、`eval`、`snapshot`、`screenshot`、`wait`（selector / text / expression）、`upload-file`、`press-key`。
- **`upload-file`**：`{ action: 'upload-file', selector, files }`。校验文件存在并规范化为绝对路径，`DOM.getDocument({ depth: -1 })` + `DOM.querySelector` 定位 `<input type="file">`，调用 `DOM.setFileInputFiles`；仅作用于本 session 自有后台 Tab，**不弹出 macOS 文件选择框**，返回 `{ uploaded: true, selector, files }`。
- **`press-key`**：`{ action: 'press-key', key }`。解析 `Enter` / `Tab` / `Escape` / `Backspace` / `Delete` / `ArrowUp|Down|Left|Right` / `Space` 以及 `Cmd/Ctrl/Alt/Shift + key`（支持 `cmd+a`、`ctrl+shift+p` 等），通过 `Input.dispatchKeyEvent`（`rawKeyDown` + `keyUp`，带 `modifiers` / `windowsVirtualKeyCode` / 可打印字符 `text`）发送到后台 Tab。
- **严格归属边界**：`ownedTargets: Map<sessionId, targetId>`。任何操作都只解析自己 session 的 targetId；对非本 session 创建的 targetId 直接拒绝（结构化错误），不会对其导航、点击、注入 JS 或关闭。`closeSession` / `closeAll` / TTL 过期 / `SIGINT` / `SIGTERM` 都会 `Target.closeTarget` 关闭自有 Tab。浏览器侧事件 `Target.targetDestroyed` 也会清理本地状态。
- CDP 请求按 `id` + 可选 `sessionId` 多路复用，支持大量同时在途请求；`GET /json/list` 等只读探测不会创建或关闭 Tab。

**Engine B（Swift 6 `paradesk-native`）**

所有命令向 stdout 输出 JSON：成功 `{ "ok": true, "data": ... }`；失败非零退出并输出 `{ "ok": false, "error": { "code": "...", "message": "...", ... } }`。支持 `permissions`、`apps`、`windows`、`frontmost`、`tree`、`screenshot`、`click`、`set-value`、`type`、`scroll`、`press-key`、`wait`、`atomic-paste`、`atomic-hotkey`，以及常驻模式子命令 `serve`。

- **后台截窗**：`SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: false)` 匹配 `windowId`，用 `SCContentFilter(desktopIndependentWindow:)` + `SCScreenshotManager.captureImage` 抓图到 PNG/JPEG（或 base64），被其他窗口遮挡也可截取，全程不激活、不置前目标 App。
- **AX 树与 Electron/Chromium 解锁**：`AXUIElementCreateApplication(pid)`，按 `windowId` 定位对应 AXWindow，广度/深度有界遍历（`maxDepth` / `maxNodes`），返回每个节点的确定性 `index`、role / title / value / frame / enabled / actions，可用于 `click --index`（`AXPress`）与 `set-value`（`AXSetValue`）。读取前/发现无 AXWindow 根或节点过浅（≤2）时自动尝试设置 `AXManualAccessibility = true` 与 `AXEnhancedUserInterface = true`（属性不支持时忽略错误），短暂等待后重读一次，并在返回数据中附带 `manualAxAttempted`、`manualAxImproved`、`nodesBeforeManualAx`；`--no-manual-ax` 可关闭以便对比。`manualAxAttempted` 表示确实尝试过解锁（即使系统拒绝属性设置），`manualAxImproved` 仅在重读后出现 AXWindow 根或节点数增加时为 `true`。`probe-app` 的 `readable` 严格要求树中存在 `AXWindow`，只有菜单栏节点时如实判为不可用并推荐 `native_coords`。遍历带已访问元素去重，避免锁屏时自引用 AXApplication 造成死循环假节点。
- **定向后台输入**：`click` 默认 AX 路径（`ax_press`），若元素不支持或未生效则回退到元素中心坐标的窗口定向 `CGEvent`；`click --x --y`、`type`、`scroll`、`press-key` 使用 `CGEvent` 并设置窗口字段 `91/92` 及 `mouseEventWindowUnderMousePointer` / `mouseEventWindowUnderMousePointerThatCanHandleThisEvent`；每个进程动态 `dlsym` 探测 SkyLight `SLEventPostToPid` / `_SLPSSetFrontProcessWithOptions` / `SLPSPostEventRecordTo`，探测成功走 `sl_post_to_pid`，失败安全降级到公开 `CGEventPostToPid`（`cg_post_to_pid`），返回实际 `postPath` 及调用前后 `frontmost` / `frontmostChanged` / `durationMs`。
- **投递模式 `--delivery`**：`background`（默认，纯后台定向事件，不激活目标 App）、`focus-without-raise`（运行时探测 SkyLight，尝试在不上屏/不提窗的前提下投递，失败或目标内容无响应时如实返回 `focusWithoutRaiseApplied=false`）、`micro-slice`（最短原子聚焦：`NSRunningApplication.activate(.activateAllWindows)`，等待目标成为 frontmost 且窗口 `isOnScreen` 并 settle，再用全局 `cghidEventTap` 输入，最后恢复原前台 App；用于 Electron/Qt 等忽略纯后台事件的 App）。返回 `delivery`、`frontmostBefore/During/After`、`focusSliceMs`、`focusRestored`、`postPath` 等字段。微时间片会短暂（实测约 0.4–1.1s）把目标 App 带到前台后再恢复，**不是 0 焦点变化**；需要 0 抢占时优先用纯后台 AXPress / `set-value` / `type` 路径。
- **`scroll`**：窗口局部坐标 `(x, y)` 转屏幕坐标，构造 `CGEvent(scrollWheelEvent2Source:units:wheelCount:wheel1:wheel2:wheel3:)`（macOS `wheel1 = dy`，`wheel2 = dx`，`--unit pixel|line`）定向投递到目标窗口。`dy` 为正值表示向下滚动内容（显示更靠下的列表项），负值表示向上；内容已在顶部时负值滚轮不会产生像素变化。
- **`press-key`**：复用 `parseKeyCombo`，发送绑定目标窗口的 keyDown + keyUp，可后台向非前台窗口发送普通键与组合键。
- **`wait`**：只读轮询（不持写锁、不抢焦点、不写状态）等待 AX 树节点 title/value/description 或窗口标题包含指定子串（大小写不敏感）；命中返回 `{ matched: true, match: { kind, title?, value?, ... }, elapsedMs, polls }`，超时返回结构化错误 `wait_timeout`。
- **常驻 `serve` 模式**：stdin 逐行读取 `{"id","command","args":[...]}`，每条请求在并发 `Task` 中派发（仅 `screenshot` 经进程内 async 串行 gate 保护 `SCScreenshotManager.captureImage` 临界区）；stdout 写入加 `NSLock`，严格输出单行 `{"id","ok":true,"data":...}` 并 `fflush`；EOF/SIGTERM 优雅退出。NativeBridge 默认按需拉起单个常驻子进程并多路复用请求（单请求超时、子进程异常退出拒绝在途请求并自动重建）；`PARADESK_NATIVE_MODE=oneshot` 可切回逐次 spawn。
- **自适应微时间片**（`atomic-paste` / `atomic-hotkey`）：
  1. 读取 `CGEventSource.secondsSinceLastEventType(.combinedSessionState, eventType: .anyInputEventType)` 判断 HID 空闲；若用户未空闲则等待达到 `--human-idle-ms`（默认 1500ms，`0` 不等待；最多等待 `humanIdleMs + 3000ms` 宽限），超时返回 `human_active` 错误而不打扰用户；
  2. 记录 `frontmostApplication` 与 `NSPasteboard.general` 实际内容（`NSPasteboardItem` 快照，不仅文本；包含图片等富剪贴板时可无损恢复）；
  3. 非 dry-run 默认 `--settle-ms 1000`、`--slice-ms 1500`：临时写入目标文本后向目标定向/聚焦投递粘贴；`--delivery micro-slice` 的 `atomic-paste` 会以约 20ms 间隔轮询目标进程 AX 焦点元素的 `AXValue`，一旦确认包含新文本即视为目标已消费（`pasteConsumption: "ax_focused_value"`、`pasteConsumedConfirmed: true`，实测 Gemini 约 115–147ms；留 30ms 余量后恢复剪贴板），无需傻等完整 settle 窗口；若 settle 窗口超时则如实返回 `pasteConsumption: "settle_timeout"`、`pasteConsumedConfirmed: false`；
  4. 恢复原剪贴板并校验内容哈希/像素/原始条目；恢复原前台 App 并验证稳定；
  5. 输出 `postPath`、`durationMs`、`settleMs`、`sliceBudgetMs`、`sliceWithinBudget`、`pasteConsumption`、`pasteConsumeWaitMs`、`pasteConsumedConfirmed`、`clipboardRestored`、`clipboardContentMatchesOriginal`、`focusRestored`、`frontmostBefore/During/After`。`--dry-run` 不投递任何按键，仅验证剪贴板临时写入→读回→恢复及焦点记录链路。
  - 实测教训：Electron（Gemini）在纯 `background` 下会忽略定向 `Cmd+V`，须用 `--delivery micro-slice`；且固定 120/200ms 就恢复剪贴板会把旧剪贴板内容粘进输入框（竞态），250–300ms 对纯文本可能够用但剪贴板为图片时又会失效，因此默认改为 AX 消费确认 + 1000/1500ms 上限。
- **权限/错误**：`permissions` 返回 `accessibility`（`AXIsProcessTrusted`）、`screenRecording`（`CGPreflightScreenCaptureAccess`）、`skylight.available/frameworkLoaded/symbols`；无权限时返回 `permission_denied`，无匹配窗口返回 `window_not_found` 等，不会 crash 或无限等待。

**并发锁模型（`paradeskd`）**

| 操作类型 | 锁行为 |
| --- | --- |
| `windows` / `apps` / `frontmost` / `tree` / `screenshot` / `wait` 等读操作 | 不加写锁（`wait` 全程只读轮询，不持写锁），全并发；`screenshot` 的图像抓取阶段因下述 macOS 26 限制在跨进程 flock 内串行，AX 树读取、CDP、微时间片 dry-run 仍可与其重叠；常驻 `serve` 内 `screenshot` 另有进程内串行 gate |
| `click` / `set-value` / `type` / `scroll` / `press-key` 写操作 | 按 `pid:windowId` 取 `withWindowLock`：同窗口 FIFO 串行，不同窗口/不同 App 完全并行 |
| `atomic-paste` / `atomic-hotkey` | 先取同窗口锁，再取全局 `withMicroSliceLock`（仅原子微时间片动作互斥；默认真实预算 1500ms，AX 确认粘贴消费后提前结束；记录排队/执行/耗时分布），避免两个原子动作争抢前台与剪贴板 |
| Chrome CDP 多 Tab | 不占原生窗口锁；与原生截图/AX 读取跨 App 并行 |

`GET /status`（`paradesk status --json`）返回活跃 sessions、owned targets、running operations、每窗口锁与微时间片锁的 queued/active/耗时分布、CDP probe 与 native binary/permissions。

## MCP 接入

`paradesk mcp` 是零框架依赖的标准 stdio JSON-RPC 2.0 MCP Server，支持 `initialize`、`notifications/initialized`、`tools/list`、`tools/call`（以及 `ping`）。示例配置（将 `/ABSOLUTE/PATH/to/paradesk` 替换为仓库绝对路径，或 `npm link` 后用 `"command": "paradesk", "args": ["mcp"]`）：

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

暴露工具：

| Tool | 参数（摘要） | 说明 |
| --- | --- | --- |
| `paradesk_status` | `{}` | daemon / engine / lock 遥测 |
| `paradesk_browser_open` | `{ url?, workerId?, ttlMs? }` | 打开自有后台 Tab，返回 `sessionId` |
| `paradesk_browser_action` | `{ sessionId, action, url?, selector?, x?, y?, text?, expression?, out?, format?, quality?, timeoutMs?, files?, key? }` | `navigate / click / type / eval / snapshot / screenshot / wait / upload-file / press-key` |
| `paradesk_browser_close` | `{ sessionId }` | 关闭 session 及其自有 Tab |
| `paradesk_probe_app` | `{ app?, pid? }` | 只读探测目标 App：CDP 端口 / AX 可读节点数 / `manualAxImproved` / 推荐通道 `cdp|native_ax|native_coords` |
| `paradesk_native_apps` | `{}` | 运行中 App 列表 |
| `paradesk_native_windows` | `{ app?, pid?, allLayers? }` | 窗口列表（只读） |
| `paradesk_native_tree` | `{ pid, windowId?, maxDepth?, maxNodes?, query?, noManualAx? }` | 有界 AX 树（只读）；默认可触发 AXManualAccessibility 自动解锁 |
| `paradesk_native_screenshot` | `{ windowId, out?, format?, quality? }` | ScreenCaptureKit 后台截窗 |
| `paradesk_native_action` | `{ command, pid, windowId?, index?, x?, y?, value?, text?, key?, dx?, dy?, unit?, windowTitle?, timeoutMs?, pollMs?, humanIdleMs?, delivery?, settleMs?, sliceMs?, dryRun? }` | `click / set-value / type / scroll / press-key / wait / atomic-paste / atomic-hotkey`（`wait` 可省略 `windowId`；`delivery=background|focus-without-raise|micro-slice`，atomic 默认 `settleMs=1000`、`sliceMs=1500`） |

## Agent Skill 接入

仓库内置面向多 Agent 的可移植 Skill：[`skills/paradesk/SKILL.md`](./skills/paradesk/SKILL.md)（含通道选择决策表、常用并发工作流与 [`references/cli-and-mcp.md`](./skills/paradesk/references/cli-and-mcp.md) 速查）。

安装到本机共享技能目录（Antigravity / Pi / Orca / Codex 等均可读取）：

```sh
# 1. 构建并全局链接 CLI
npm install && npm run build:all && npm link

# 2. 软链 Skill 到 ~/.agents/skills/
mkdir -p ~/.agents/skills
ln -s "$(pwd)/skills/paradesk" ~/.agents/skills/paradesk
```

## 安全边界

- **Chrome**：只关闭/操作自己 `Target.createTarget` 创建的 `targetId`；启动、退出、TTL、异常路径均自动清理；绝不读取/修改用户既有 Tab 的内容（测试只读 `/json/list` 核对 Tab 数量与 ID）。
- **原生 App**：常规自动化验收（`verify:chrome` / `verify:cross-app` / `verify:e2e-interactive`）对用户正在运行的 App 只做**只读**操作（列表、ScreenCaptureKit 截窗、AX 读树、`atomic-* --dry-run`）。在用户明确授权的第三方 App 无害写操作专项测试中，才对新开对话或非破坏性 UI 控件执行真实输入/点击/滚动；严禁删除、移动、重命名、分享、上传/下载文件、点击付费/退出登录/清空记录等操作；测试结束恢复剪贴板与焦点，并清理临时截图。`atomic-* --dry-run` 会临时写入并恢复剪贴板、校验前后内容一致，不发送任何真实按键。不修改或关闭用户 App。
- **自动化测试**：`.paradesk-test-artifacts/` 已被 gitignore，包含测试截图与 JSON 报告；测试使用隔离的临时 Unix socket 与本地 HTTP server，不访问外部网络。

## 实机验证结果

实测环境：macOS 26.6.2 (arm64)，Swift 6.3.3，Node v23.10.0，Chrome 159.0.8154.110（CDP `http://127.0.0.1:9222`）。最新一轮验收在**桌面解锁状态**下运行：`frontmost` 基线为真实前台应用（Orca），三组实机验证全部完整 `PASS`，`verify:cross-app` 的 `limitations` 为空数组。以下数据已去敏：不包含用户目录、本机进程/窗口 ID、剪贴板具体哈希或用户窗口内容。

### 真实第三方 App 无害写操作实弹测试（2026-12-27）

在桌面解锁期间，经用户明确授权，对真实运行的 `Gemini.app`、`百度网盘`（`BaiduNetdisk_mac`）、`夸克`（`Quark`）执行**无害、可逆**的真实写操作，用操作前后 `AXUIElement` 状态与 `ScreenCaptureKit` 截图的像素差异（阈值 8，`pixdiff`）客观判定是否生效，不以事件投递 API 返回成功为准。未执行删除、移动、分享、上传/下载文件、付费或修改账号设置等操作；临时截图均位于 gitignored 的 `.paradesk-test-artifacts/` 并在测试后清理。

| App | 动作 | 模式 / 结果 | 客观铁证与耗时 |
| --- | --- | --- | --- |
| Gemini.app | AX 读树（后台/被遮挡） | ✅ 原生 AXWindow 可读；`set-value` / `type` 后台输入成功 | `set-value` 写入 AXTextArea：像素 diff **0.215%**（仅输入框区域）；后台 `type`：diff **0.118%**；`frontmost` 采样全程未变（0 变化） |
| Gemini.app | `click --index`（AXPress）新建对话 / 发送 | ✅ 纯后台成功，无需激活 | 新对话：diff **64.752%**，`path=ax_press`，`frontmostChanged=false`；后台发送：`durationMs≈1.64s`，`frontmost` 不变；随后 AX 深度树出现用户消息与回复文本 `OK`，会话标题从新对话变为 `Live Test Response`（发送后相对发送前 diff **57.632%**） |
| Gemini.app | 纯后台 `atomic-paste`（定向 Cmd+V） | ❌ 被 Electron 忽略 | 输入框保持空、像素 diff **0%**；约 141ms 内恢复剪贴板且焦点不变。结论：Gemini 后台纯输入应改用 `set-value` / `type` |
| Gemini.app | `micro-slice` 真实 `atomic-paste` | ✅ 最终通过（需 AX 消费确认） | 修复前固定 settle 120ms / 200ms 有剪贴板恢复竞态，输入框粘出**旧剪贴板文本**；固定 250ms / 300ms 仅在剪贴板为纯文本时成功，剪贴板含图片（macOS 富剪贴板）时 300ms 仍失败。最终改为 `settleMs=1000`、`sliceMs=1500` + 轮询焦点 AXValue：AX 确认约 **115ms** 消费、恢复剪贴板并校验原富剪贴板逐项一致，`durationMs≈256ms`、`totalDurationMs≈783ms`、`focusSliceMs≈771ms`，输入框值精确等于目标文本且不含旧剪贴板内容；`frontmost` 仅在微时间片内切到 Gemini 后恢复 Chrome |
| Gemini.app | 并发 Chrome 后台 Tab Worker | ✅ 真重叠 | Gemini 微时间片激活窗口期间（约 283ms 重叠），Chrome 后台 Tab 输入、点击、DOM/JS 计数推进、截图全部成功；既有 3 个 Tab 未动、自建 Tab 已关闭 |
| 百度网盘 | 纯后台 `scroll`（内容区 dy=+300） | ❌ 被吞 | 前后截图像素 diff **0%**（0 changed pixels），前台保持其他 App |
| 百度网盘 | 纯后台坐标 `click` | ❌ 被吞 | 前后像素 diff **0%**，`sl_post_to_pid` 返回成功但 UI 无变化 |
| 百度网盘 | `focus-without-raise` `scroll` | ❌ 不可靠 | 内容区 0 变化（仅标题栏 1452 px / 0.047% 左侧彩点）；且异步激活会导致短暂/延迟前台切换 |
| 百度网盘 | `micro-slice` `scroll`（+300 然后 -300） | ✅ 内容真正滚动 | `dy=+300` 后 diff **1.214%**（截图像素实证文件列表向下滚动，视觉确认行从顶部文件夹变为下部文件夹）；随后 `dy=-300` 回到顶部，diff 回到 0；单次约 0.8s（`focusSliceMs≈772ms`），恢复原前台 |
| 百度网盘 | `micro-slice` 坐标 `click` 左侧「传输」→「首页」 | ✅ 生效（纯无害导航） | 修复后点击「传输」：diff **35.605%**（列表页切换，未触碰任何文件项）；再点「首页」回到首页；两次均恢复原前台。返回首页后截图较最早基线 diff 4.763%，来自用户恢复操作/界面状态变化，非删除或移动操作（全程未点击文件操作/删除/分享按钮） |
| 夸克 | 纯后台 `scroll`（内容区 dy=+300） | ❌ 被吞 | 前后 diff **0%**（0 changed pixels） |
| 夸克 | 纯后台坐标 `click` | ❌ 被吞 | 点击弹窗关闭 X 前后 diff **0%**，弹窗仍在 |
| 夸克 | `micro-slice` `scroll` +300 / 返回 | ✅ 内容滚动 | 列表内容区 diff **50.623%**（`2760×1560` 截图），随后反向滚动恢复 |
| 夸克 | `micro-slice` 坐标 `click`：关闭分享链接弹窗 → 「传输」→「首页」 | ✅ 生效（纯无害导航） | 关闭 X（窗口局部坐标 `963,262`）后 diff **80.652%**；修复点击后稳定等待，点击「传输」后 diff **18.501%**（人工点击参照 18.482%）；点「首页」后与人工首页参照 diff **0.079%**；全流程约 0.9–1.1s/次，结束后恢复原前台 |

实测暴露并修复的实现问题：

1. **后端默认参数过小 + 剪贴板恢复竞态（`atomic-paste`）**：默认 `settleMs=120 / sliceMs=200` 时，实测 Gemini 在宏微时间片内 `Cmd+V` 还没读取剪贴板就恢复了旧内容，导致粘出旧剪贴板文本；剪贴板为图片时更长 fixed settle 也会失败。修复为 `InputSynthesis.swift` 默认 `settleMs=1000`、真实 `sliceMs=1500`（`dryRun` 仍 50ms），并在 `micro-slice` 粘贴时通过 `AXUIElement` 焦点元素 `AXValue` 轮询确认目标已消费新文本（`pasteConsumption=ax_focused_value`，通常 ~115–147ms）后短暂余量即恢复；剪贴板恢复改为 `NSPasteboardItem` 快照校验（支持图片/富内容），返回 `pasteConsumedConfirmed` / `pasteConsumeWaitMs`。MCP schema 与 README 同步更新。
2. **微时间片激活 settle 不足 / 坐标点击被吞**：实测 Electron（Gemini）与 Qt/自定义框架（百度网盘、夸克）在 `NSApp.isActive == false` 时可读部分 AX，但定向 `SLEventPostToPid` / `CGEventPostToPid` 的坐标点击与滚轮常被吞；`_SLPSSetFrontProcessWithOptions` + `SLPSPostEventRecordTo` 的 focus-without-raise 在百度网盘上内容区仍不响应（仅标题栏有反应）且异步焦点不稳。修复为可用的 `micro-slice` 路径：`NSRunningApplication.activate(.activateAllWindows)` 后等待目标成为 `frontmost` 且 `CGWindowList` 确认窗口 on-screen（实测 40ms 过早，增加 ~120ms settle），使用全局 `cghidEventTap` 输入，点击前后有明确 warp/post settle，统一走 `finishMicroSlice` 恢复原前台并校验；`scroll`/`click`/`type`/`press-key`/`atomic-*` 都支持 `--delivery micro-slice`，并在 JSON 结果如实标注 `delivery="micro_slice"` / `focusSliceMs` / `frontmostBefore/During/After` / `focusRestored`。`focus-without-raise` 在限位返回 `focusWithoutRaiseApplied`，不谎称成功。
3. **AX 深层节点截断与索引一致性**：Gemini 回复文本位于 AX 深度 9，默认 `tree`（`maxDepth=8`）看不到回复叶子；而 `click/set-value --index` 仍按默认默认深度收集索引，若把 `tree --max-depth 20` 的 index 直接传给点击会错位。建议：`tree --max-depth 20 --max-nodes 3000` 仅用于读取深层回复；按索引写操作使用默认 `tree` 输出的 index。

诚实边界：`Gemini.app` 是三者中唯一暴露原生 `AXWindow` 树的应用，因此纯后台 `AXPress` / `set-value` / `type` 可 0 焦点变化完成对话与输入；Electron 的纯后台 `Cmd+V` 与百度网盘/夸克的坐标/滚轮在纯后台不可用，必须付出 0.4–1.1s 的短暂激活微时间片（会切换当前 Space/前台再恢复，并非零打扰）；`focus-without-raise` 当前不是可靠替代。夸克与百度网盘无 `AXWindow`，只能坐标输入。`dy` 正值向下列表；在顶部向上滚不会产生像素差。显示器休眠/锁屏会阻断全部 AX 截图与交互，必须解锁桌面运行。

### 单元测试（`npm test`）

```text
✓ test/cdp-manager.test.ts (8 tests)
✓ test/mcp-server.test.ts (1 test)        # 真实子进程 stdio: initialize → tools/list → tools/call（含 upload-file/press-key/probe_app/scroll/wait 参数）
✓ test/native-bridge.test.ts (8 tests)    # 常驻 NDJSON 路由、乱序响应、崩溃重建、超时、oneshot 切换、自适应 atomic 默认值与 AX 粘贴确认契约、参数校验
✓ test/lock-manager.test.ts (5 tests)
✓ test/probe.test.ts (3 tests)            # 应用别名/下划线匹配、window_not_found 时 app-level 兜底
Test Files  5 passed (5)
Tests       25 passed (25)
```

### `npm run verify:e2e-interactive`（run `9aa35a09`）

2 个独立 PID 的后台 `ParadeskTestWindow`（真实 AppKit 窗口：输入框、`Increment` 按钮、`NSScrollView`、按键监听，实时原子写入状态文件）+ 1 个 Chrome 后台 Tab（输入框、Enter 提交监听、`<input type="file">`、JS 计数器）由 3 个 Worker 在同一时间窗内真实交互：

- **真并发**：barrier 强制重叠，`maxConcurrent = 3`；墙钟 **829.29ms** vs 串行和 **2016.05ms**，加速比 **2.43×**（worker 耗时 native-1 829.22ms / native-2 799.89ms / chrome 386.94ms）。
- **Chrome Worker（386.94ms）**：后台 Tab 输入 marker → `press-key Enter` 提交（`enterCount=1`）→ `upload-file` 免弹窗上传临时文件（`size=286`、`count=1`）→ JS 计数 5→18 → 后台截图 2400×1770 / 86,286 bytes。
- **Native Worker 1（829.22ms）**：`tree`（17 节点）→ `set-value` 写入 `worker-1-payload` → `click Increment` 3 次 → `scroll`（`scrollY=120`）→ `press-key Enter`（`lastKey=enter`）→ `wait --text "Clicks: 3"` 命中（46.73ms / 1 poll）→ 截图 920×824 / 148,305 bytes；外部状态文件记录 `clicks=3, scrollY=120, lastKey=enter`。
- **Native Worker 2（799.89ms）**：同时 `tree`（17 节点）→ `set-value` 写入 `worker-2-payload` → `click Increment` 2 次 → `scroll`（`scrollY=120`）→ `atomic-paste --dry-run`（1.68ms，`clipboardRestored=true`，前台仍为 Orca）→ 截图 920×824 / 148,784 bytes；状态 `clicks=2, scrollY=120, lastKey=""`。两个窗口状态完全隔离、互不串台。
- **常驻 vs 逐次冷启动延迟**：`atomic-paste --dry-run` 端到端 RPC（各 5 次）`persistent` 中位 **1.82ms**（样本 1.96/1.82/1.45/1.55/1.83ms）vs `PARADESK_NATIVE_MODE=oneshot` 中位 **69.36ms**（样本 69.36/70.83/66.33/72.16/64.35ms），**38.11×** 更快，每次节省约 **67.54ms**。
- **0 抢焦点**：全程 115 次 `frontmostApplication` 采样，0 次变化，0 次观察到 Chrome/测试窗，基线=结束=前台应用 Orca。
- **剪贴板**：前后内容一致（长度 29 字符未变），dry-run 临时写入并恢复验证通过。
- **0 残留**：2 个测试窗进程均已终止，临时文件/目录与 Chrome 自建 Tab 全部清理；Chrome 既有 Tab before=2 / after=2 且 ID 不变；`cleanup.ok=true`。产物位于 gitignored 的 `.paradesk-test-artifacts/e2e-interactive-9aa35a09/`。
- **只读 `probe-app`**：运行中的 `Gemini` 直接暴露 AXWindow 树（181 节点，`manualAxAttempted=false`，`manualAxImproved=false`，`readable=true`，推荐 `native_ax`）；`BaiduNetdisk_mac`（匹配到 `百度网盘`，2 个窗口）与 `Quark`（5 个窗口）均无 AXWindow，分别读到 132/320 个 app-level 节点（`manualAxAttempted=true`、`manualAxImproved=false`、`readable=false`，推荐 `native_coords`）；`aDrive` 未运行，已只读跳过，不写入任何 App。

### `probe-app` 与 `AXManualAccessibility` 解锁前后对比（解锁桌面）

对同一进程分别执行 `tree --no-manual-ax` 与默认 `tree`（窗口级 `--max-depth 6 --max-nodes 320`，无窗口时再测 app-level），并在 `probe-app` 中汇总：

| App（运行状态） | 窗口级 AX 树（关闭 manual → 默认） | app-level AX 树（关闭 manual → 默认） | `probe-app` 结论 |
| --- | --- | --- | --- |
| Gemini（1 窗口） | 184 → 184 节点；已有 `AXWindow` 根；`manualAxAttempted=false`，`manualAxImproved=false` | 不需要兜底 | `readable=true`，`nodeCount=181`（动态 UI），`recommendedChannel=native_ax` |
| BaiduNetdisk_mac / 百度网盘（2 窗口） | 两种模式均 `window_not_found`（0 AX windows） | 132 → 132 节点（无 AXWindow 根）；`manualAxAttempted=true`，`manualAxImproved=false`，`nodesBeforeManualAx=132` | `readable=false`，`nodeCount=132`，`recommendedChannel=native_coords` |
| Quark / 夸克（5 窗口） | 两种模式均 `window_not_found`（0 AX windows） | 320 → 320 节点（达到 `maxNodes=320` 截断，无 AXWindow 根）；`manualAxAttempted=true`，`manualAxImproved=false`，`nodesBeforeManualAx=320` | `readable=false`，`nodeCount=320`，`recommendedChannel=native_coords` |
| aDrive | 未运行 | 未运行 | 跳过 |

- Gemini 的窗口本身已可映射到 `AXWindow`，无需触发 manual AX 解锁，树读取稳定。
- 百度网盘与夸克在当前版本把窗口托管在自定义框架里，窗口级无法映射到 AXWindow；尝试设置 `AXManualAccessibility` 返回 `-25205 (attributeUnsupported)`、`AXEnhancedUserInterface` 返回 `-25208 (notImplemented)`，因此解锁尝试前后节点数不变、`manualAxImproved=false`，探针如实降级推荐 `native_coords`（并保留 app-level 菜单栏节点诊断信息），而不是误报可读。
- 早期实现遇到无 AXWindow 的应用只保留空树；本轮修复后，`probe-app` 会回退读取 app-level 树并正确报告非窗口节点数量，`manualAxAttempted` 也反映“已尝试但系统拒绝”，便于区分“未尝试”和“尝试无效”。

### `npm run verify:chrome`（run `6174a10b`）

- 3 个 Worker 通过 `paradeskd` 并发打开 3 个 Chrome 后台 Tab，本地测试页各自输入独有 marker、点击按钮、等待 JS `setInterval` 计数推进并并行截图。
- **真并行**：总墙钟 **1303.9ms**，串行和 **3844.2ms**，比例 **0.339**（约 2.95× 提速，节省 2540.3ms）；强重叠下 `maxConcurrent=3`。
- 3 个 Tab 后台均 `visibilityState=visible`、`hasFocus=true`，计数分别推进到 17 / 17 / 18，DOM 内容互不串台；3 张 2400×1770 PNG 保存于 gitignored 的 `.paradesk-test-artifacts/`。
- **0 抢焦点**：31 次采样 0 次变化，0 次观察到 Chrome；基线=结束=前台应用 Orca。
- **既有 Tab 未受影响**：before=2 / after=2，既有 Tab ID 集合完全一致；自建 3 个 Tab 全部关闭，daemon 最终 `sessions=0`、`ownedTabs=0`。

### `npm run verify:cross-app`（run `ab9a3631`）

同一时间窗内并发 3 个 Worker：Chrome 后台 Tab（本地测试页输入 marker、计数、截图）+ 两个原生 Worker 对 **Gemini.app** 与 **Finder/访达** 执行只读 `ScreenCaptureKit` 截窗、`AXUIElement` 读树与 `atomic-paste --dry-run`。

- **完整 PASS**：`ok=true`、`partial=false`、`limitations=[]`，桌面解锁态下无任何降级项。
- **权限**：`accessibility=true`、`screenRecording=true`、SkyLight 3 个符号全部探测成功。
- **并发**：总墙钟 **791.1ms**、并发工作 **633.7ms**、串行和 **1693.8ms**，加速比 **2.67×**；Chrome Worker 489.7ms（计数 0→10，截图 2400×1770 / 56,252 bytes）；Gemini 633.7ms（AX 40 节点，截图 2056×1730 / 2,930,308 bytes，dry-run 0.93ms）；Finder 570.4ms（AX 7 节点，截图 1840×872 / 403,362 bytes，dry-run 2.76ms）；两次 dry-run 均满足预算且剪贴板/焦点恢复。
- **焦点/剪贴板/Tab**：22 次采样 0 次变化（基线=结束=前台应用 Orca），剪贴板前后一致（2 次 dry-run 校验通过）；Chrome Tab before=2 / after=2 且既有 Tab 未动，自建 Tab 已关闭。
- **选窗说明**：预检会跳过没有 AXWindow 的应用（本轮跳过夸克与百度网盘，选择 Gemini + Finder），因此跨 App 脚本仍可在解锁桌面稳定选择只读目标。
- 产物：gitignored 的 `.paradesk-test-artifacts/cross-app-verify-ab9a3631.json` 及对应 PNG。

### 已知限制与说明

- **macOS 26 ScreenCaptureKit 同身份并发问题**：多个 `paradesk-native` 进程（同一二进制/签名身份）同时对不同窗口调用 `SCScreenshotManager.captureImage` 时，系统可能卡死并触发 `SWIFT TASK CONTINUATION MISUSE`。`ScreenCapture.swift` 使用跨进程 `flock` 只串行化**实际图像抓取临界区**并带超时保护；AX 读树、CDP、dry-run 等仍然并行。上一轮跨 App 实测因此墙钟 791.1ms，仍比串行总和 1693.8ms 快 2.67×。如需更高截图并发，可为不同 Worker 使用不同签名的 helper 副本（未在本次 MVP 范围）。
- **显示器休眠/锁屏**：ScreenCaptureKit 在显示器休眠时失败（`SCStreamError -3811`）；脚本用 `caffeinate -d -u` 防止/唤醒，若仍处于锁屏会标记 `screen_locked` 限制并给出 `PARTIAL PASS`。锁屏时 AX 树不暴露普通窗口，`probe-app` 会如实判为 `readable=false` 并推荐 `native_coords`；`ParadeskTestWindow` 的 `--elevate-when-locked` 仅用于沙盒测试窗，不影响用户 App 与生产逻辑，解锁桌面后走普通 `orderBack(nil)`。
- **Electron / 自定义框架应用**：若应用开放 CDP 端口（`--remote-debugging-port`），`probe-app` 会检测并推荐 `cdp`，Engine A 可直接接入；未开放 CDP 时，`tree` 会在缺少 `AXWindow` 根或节点过浅时自动尝试 `AXManualAccessibility`/`AXEnhancedUserInterface`，`probe-app` 返回 `manualAxAttempted`、`manualAxImproved` 与推荐通道。解锁桌面实测中 Gemini 直接提供原生 AXWindow 树（`native_ax`）；百度网盘、夸克客户端未暴露 AXWindow 且系统拒绝上述解锁属性，节点数在解锁前后无变化，探针如实降级为 `native_coords`（保留 app-level 菜单栏诊断）。
- **常驻 `serve` 与截图串行**：常驻模式只对同进程内的 `SCScreenshotManager.captureImage` 临界区加 async gate，跨进程仍由 `flock` 串行；其余命令（tree/windows/apps/frontmost/click/set-value/type/scroll/press-key/wait/atomic-*）在同一常驻进程内并发执行，不共享可变输入状态。若常驻子进程异常退出，在途请求立即以结构化错误拒绝，下一次请求自动重建子进程。
- **CLI / MCP 对二进制定位**：默认自动寻找 `dist/bin/paradesk-native`、`.build/release`、`.build/debug`；自定义路径可设 `PARADESK_NATIVE_BIN`。

## License

本项目采用 **MIT + NO CLAUDE License (MITNC-1.0)**，完整条款见仓库根目录 [`LICENSE`](./LICENSE)（`Copyright (c) 2026 Zoybzo`）。`package.json` 中使用 SPDX 标识符 `LicenseRef-MITNC-1.0`。使用、修改或分发前请阅读完整条款。
