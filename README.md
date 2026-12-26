# Paradesk

macOS 多 Worker 并行桌面执行引擎 MVP。让多个 AI Worker 在同一台 Mac 上并发驱动 **Chrome/Electron 后台 Tab** 与 **原生 App 窗口**，而不再整项任务串行排队，也不抢占用户当前前台窗口与剪贴板。

- **Engine A — Chrome / Electron CDP 多 Tab 真并行**：复用现有已登录 Chrome（默认 `http://127.0.0.1:9222`），为每个 Worker session 创建独立后台 Tab（`Target.createTarget({ background: true })`），注入焦点模拟与生命周期保活，导航后自动重注入；严格追踪 `ownedTargets`，绝不触碰既有 Tab。
- **Engine B — macOS 原生后台并发 + 50ms 微时间片**：Swift 6 独立可执行文件 `paradesk-native`，支持 `CGWindowListCopyWindowInfo` 窗口发现、`ScreenCaptureKit` 后台截被遮挡窗口、`AXUIElement` 无障碍树读取/语义动作、窗口定向 `CGEvent` / 运行时探测 SkyLight `SLEventPostToPid` 输入，以及带“人类优先避让”的 50ms 原子剪贴板/焦点恢复动作。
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
     │    └─ withMicroSliceLock(): global mutex only for 50ms atomic-* actions
     │
     ├─ Engine A: CDP WebSocket client (src/engines/cdp)
     │    GET /json/version → webSocketDebuggerUrl
     │    Target.createTarget(background) → attachToTarget(flatten)
     │    Emulation.setFocusEmulationEnabled(true)
     │    Page.setWebLifecycleState('active')
     │    Page.frameNavigated → re-inject focus emulation
     │    ownedTargets: Map<sessionId, targetId>  ← strict ownership guard
     │
     └─ Engine B: paradesk-native (Swift 6, native/ParadeskNative)
          ├─ WindowDiscovery: CGWindowListCopyWindowInfo(.optionAll) + NSWorkspace
          ├─ ScreenCapture: SCShareableContent + SCContentFilter(desktopIndependentWindow:)
          │                  + SCScreenshotManager.captureImage  (occluded-window, no activate)
          ├─ Accessibility: AXUIElement tree / AXPress / AXSetValue
          ├─ Input: CGEvent(mouseEventWindowUnderMousePointer... ) + CGEventPostToPid
          │          runtime dlsym SkyLight SLEventPostToPid / _SLPSSetFrontProcessWithOptions
          └─ Atomic: 50ms micro-slice save/restore of frontmost app + general pasteboard text
```

## 目录结构

```text
src/
  types.ts                     # Session / Daemon RPC / Engine A/B / permissions / error contracts
  errors.ts                    # ParadeskError + stable error codes
  engines/cdp/client.ts        # CDP WebSocket client: id/sessionId multiplexing + events
  engines/cdp/manager.ts       # owned background tabs, actions, TTL cleanup, re-injection
  engines/native/bridge.ts     # paradesk-native locator, arg validation, async JSON invocation
  daemon/lock-manager.ts       # per-window FIFO write locks, global micro-slice lock, stats
  daemon/server.ts             # Unix-socket HTTP JSON API + session manager + /status telemetry
  daemon/index.ts              # paradeskd entrypoint, signal cleanup
  daemon/client.ts             # daemon HTTP client, autostart
  cli/index.ts                 # paradesk CLI (--json, browser/native/session/daemon/mcp)
  mcp/server.ts                # minimal MCP stdio JSON-RPC 2.0 server
native/ParadeskNative/
  Package.swift
  Sources/ParadeskNative/
    ParadeskNativeMain.swift   # argument parsing + JSON envelope
    WindowDiscovery.swift      # CGWindowListCopyWindowInfo + NSWorkspace
    ScreenCapture.swift        # ScreenCaptureKit background screenshot + macOS 26 capture mutex
    Accessibility.swift        # AX tree, AXPress, AXSetValue
    InputSynthesis.swift       # directed CGEvent/SkyLight input + 50ms atomic-paste/hotkey
    SkyLight.swift             # runtime dlsym probes (no private framework hard link)
    Support.swift              # geometry, frontmost app, HID idle, permissions
scripts/
  verify-chrome-parallel.ts    # 3 concurrent background-tab workers real-machine verification
  verify-cross-app.ts          # Chrome bg tab + native screenshots/AX/dry-run concurrency verification
test/
  lock-manager.test.ts         # parallel/overlap/serialization/micro-slice tests
  cdp-manager.test.ts          # mock CDP websocket: ownership isolation, re-injection, multiplexing
  mcp-server.test.ts           # real stdio subprocess: initialize → tools/list → tools/call
```

## 环境要求与权限

- macOS 14+（本机实测 macOS 26.6.2 arm64）。
- Swift 6 toolchain（`/usr/bin/swift`，本机 Swift 6.3.3）。
- Node.js ≥ 20（本机 v23.10.0）；运行依赖仅 `ws`，不引入重型 MCP/框架依赖。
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
- 若桌面处于锁屏/休眠状态，`frontmost` 基线会是 `loginwindow`；脚本会把 `screen_locked` 写入 `limitations` 并标记 `PARTIAL PASS`（仍返回 0 并给出真实结果），解锁后重跑可获得完整焦点稳定性证据。

## 安装与构建

```sh
npm install
npm run build:all      # tsc → dist/ + swift build -c release → dist/bin/paradesk-native
npm test               # vitest: lock-manager / cdp-manager / mcp-server
npm run verify:chrome
npm run verify:cross-app
```

脚本定义：

| Script | 作用 |
| --- | --- |
| `npm run build` | `tsc -p tsconfig.json` 输出 ESM 到 `dist/` |
| `npm run build:native` | `swift build -c release --package-path native/ParadeskNative` 并复制到 `dist/bin/paradesk-native` |
| `npm run build:all` | 以上两者 |
| `npm test` | Vitest 单元测试 |
| `npm run verify:chrome` | 实机 3 并发 Chrome 后台 Tab 交付验收 |
| `npm run verify:cross-app` | 实机 Chrome + 原生窗口跨 App 并发验收 |

`package.json` 提供 `bin: { paradesk, paradeskd }`。可直接用 `node dist/cli/index.js …`，或 `npm link` 后在 PATH 中使用 `paradesk` / `paradeskd`。

常用环境变量：

| 变量 | 默认 | 说明 |
| --- | --- | --- |
| `PARADESK_SOCKET` | `~/.paradesk/paradesk.sock` | daemon Unix socket 路径（测试/多实例隔离用） |
| `PARADESK_CDP_URL` | `http://127.0.0.1:9222` | 默认 Chrome CDP 地址 |
| `PARADESK_NATIVE_BIN` | `dist/bin/paradesk-native` 优先，其次 `.build/release` | 显式指定原生助手路径 |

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
paradesk browser act <sessionId> screenshot --out /tmp/shot.png --format png
paradesk browser heartbeat <sessionId> --ttl 300000
paradesk browser list
paradesk browser close <sessionId>

# Engine B：原生命中助手（全部经 daemon，带锁与遥测）
paradesk native permissions
paradesk native apps
paradesk native frontmost
paradesk native windows --app Gemini
paradesk native tree --pid 14538 --window-id 60291 --max-depth 6 --max-nodes 200
paradesk native screenshot --window-id 60291 --out /tmp/gemini.png --format png

# 写操作：同窗口串行、不同窗口并行
paradesk native click --pid <pid> --window-id <id> --index 3
paradesk native click --pid <pid> --window-id <id> --x 120 --y 80
paradesk native set-value --pid <pid> --window-id <id> --index 5 --value 'new text'
paradesk native type --pid <pid> --window-id <id> --text 'hello'

# 50ms 微时间片原子动作（默认 human-idle 1500ms；0 表示不等待；--dry-run 不发按键）
paradesk native atomic-paste --pid <pid> --window-id <id> --text 'hello' --dry-run --human-idle-ms 0
paradesk native atomic-hotkey --pid <pid> --window-id <id> --key 'cmd+v' --dry-run --human-idle-ms 0
paradesk native atomic-paste --pid <pid> --window-id <id> --text 'hello' --human-idle-ms 1500

# MCP stdio server
paradesk mcp
```

### 引擎行为要点

**Engine A（CDP）**

- `openSession({ workerId, url?, cdpUrl?, ttlMs? })`：`Target.createTarget({ url, background: true })`；若 Chrome 版本拒绝 `background` 字段则去掉该字段重试（仍不激活窗口），随后 `Target.attachToTarget({ flatten: true })`，启用 `Page` / `Runtime` / `DOM`，注入 `Emulation.setFocusEmulationEnabled({ enabled: true })` 与 `Page.setWebLifecycleState({ state: 'active' })`，并监听 `Page.frameNavigated` 在每次导航后重新注入。
- 并发动作：`navigate`、`click`（CSS selector 或 `{x, y}`）、`type`（可选 selector 先聚焦，`Input.insertText`）、`eval`、`snapshot`、`screenshot`、`wait`（selector / text / expression）。
- **严格归属边界**：`ownedTargets: Map<sessionId, targetId>`。任何操作都只解析自己 session 的 targetId；对非本 session 创建的 targetId 直接拒绝（结构化错误），不会对其导航、点击、注入 JS 或关闭。`closeSession` / `closeAll` / TTL 过期 / `SIGINT` / `SIGTERM` 都会 `Target.closeTarget` 关闭自有 Tab。浏览器侧事件 `Target.targetDestroyed` 也会清理本地状态。
- CDP 请求按 `id` + 可选 `sessionId` 多路复用，支持大量同时在途请求；`GET /json/list` 等只读探测不会创建或关闭 Tab。

**Engine B（Swift 6 `paradesk-native`）**

所有命令向 stdout 输出 JSON：成功 `{ "ok": true, "data": ... }`；失败非零退出并输出 `{ "ok": false, "error": { "code": "...", "message": "...", ... } }`。支持 `permissions`、`apps`、`windows`、`frontmost`、`tree`、`screenshot`、`click`、`set-value`、`type`、`atomic-paste`、`atomic-hotkey`。

- **后台截窗**：`SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: false)` 匹配 `windowId`，用 `SCContentFilter(desktopIndependentWindow:)` + `SCScreenshotManager.captureImage` 抓图到 PNG/JPEG（或 base64），被其他窗口遮挡也可截取，全程不激活、不置前目标 App。
- **AX 树**：`AXUIElementCreateApplication(pid)`，按 `windowId` 定位对应 AXWindow，广度/深度有界遍历（`maxDepth` / `maxNodes`），返回每个节点的确定性 `index`、role / title / value / frame / enabled / actions，可用于 `click --index`（`AXPress`）与 `set-value`（`AXSetValue`）。
- **定向后台输入**：`click` 默认 AX 路径（`ax_press`），若元素不支持或未生效则回退到元素中心坐标的窗口定向 `CGEvent`；`click --x --y`、`type` 使用 `CGEvent` 并设置 `mouseEventWindowUnderMousePointer` / `mouseEventWindowUnderMousePointerThatCanHandleThisEvent`；每个进程动态 `dlsym` 探测 SkyLight `SLEventPostToPid` / `_SLPSSetFrontProcessWithOptions` / `SLPSPostEventRecordTo`，探测成功走 `sl_post_to_pid`，失败安全降级到公开 `CGEventPostToPid`（`cg_post_to_pid`），返回实际 `path` 及调用前后 `frontmost`。
- **50ms 微时间片**（`atomic-paste` / `atomic-hotkey`）：
  1. 读取 `CGEventSource.secondsSinceLastEventType(.combinedSessionState, eventType: .anyInputEventType)` 判断 HID 空闲；若用户未空闲则等待达到 `--human-idle-ms`（默认 1500ms，`0` 不等待；最多等待 `humanIdleMs + 3000ms` 宽限），超时返回 `human_active` 错误而不打扰用户；
  2. 记录 `frontmostApplication` 与 `NSPasteboard.general` 文本内容；
  3. 在一次原子动作内执行粘贴/快捷键（临时写入目标文本 → 投递按键）；非 dry-run 会保持临界窗口到约 50ms 预算（或 `--slice-ms`）以让目标进程读取，随后立即退出临界区；
  4. 立即恢复原剪贴板与原前台 App；
  5. 输出 `postPath`、`durationMs`、`sliceBudgetMs: 50`、`sliceWithinBudget`、`clipboardRestored`、`clipboardContentMatchesOriginal`、`focusRestored`、`frontmostBefore/After`。`--dry-run` 不投递任何按键，仅验证剪贴板临时写入→读回→恢复及焦点记录链路。
- **权限/错误**：`permissions` 返回 `accessibility`（`AXIsProcessTrusted`）、`screenRecording`（`CGPreflightScreenCaptureAccess`）、`skylight.available/frameworkLoaded/symbols`；无权限时返回 `permission_denied`，无匹配窗口返回 `window_not_found` 等，不会 crash 或无限等待。

**并发锁模型（`paradeskd`）**

| 操作类型 | 锁行为 |
| --- | --- |
| `windows` / `apps` / `frontmost` / `tree` / `screenshot` 等读操作 | 不加写锁，全并发；`screenshot` 的图像抓取阶段因下述 macOS 26 限制在跨进程 flock 内串行，AX 树读取、CDP、微时间片 dry-run 仍可与其重叠 |
| `click` / `set-value` / `type` 写操作 | 按 `pid:windowId` 取 `withWindowLock`：同窗口 FIFO 串行，不同窗口/不同 App 完全并行 |
| `atomic-paste` / `atomic-hotkey` | 先取同窗口锁，再取全局 `withMicroSliceLock`（仅 50ms 级动作互斥，记录排队/执行/耗时分布），避免两个原子动作争抢前台与剪贴板 |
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
| `paradesk_browser_action` | `{ sessionId, action, url?, selector?, x?, y?, text?, expression?, out?, format?, quality?, timeoutMs? }` | `navigate / click / type / eval / snapshot / screenshot / wait` |
| `paradesk_browser_close` | `{ sessionId }` | 关闭 session 及其自有 Tab |
| `paradesk_native_apps` | `{}` | 运行中 App 列表 |
| `paradesk_native_windows` | `{ app?, pid?, allLayers? }` | 窗口列表（只读） |
| `paradesk_native_tree` | `{ pid, windowId?, maxDepth?, maxNodes?, query? }` | 有界 AX 树（只读） |
| `paradesk_native_screenshot` | `{ windowId, out?, format?, quality? }` | ScreenCaptureKit 后台截窗 |
| `paradesk_native_action` | `{ command, pid, windowId, index?, x?, y?, value?, text?, key?, humanIdleMs?, dryRun? }` | `click / set-value / type / atomic-paste / atomic-hotkey` |

## 安全边界

- **Chrome**：只关闭/操作自己 `Target.createTarget` 创建的 `targetId`；启动、退出、TTL、异常路径均自动清理；绝不读取/修改用户既有 Tab 的内容（测试只读 `/json/list` 核对 Tab 数量与 ID）。
- **原生 App**：实机验收对用户正在运行的 App（Gemini、Finder、夸克、百度网盘等）只做**只读**操作（列表、ScreenCaptureKit 截窗、AX 读树、`atomic-* --dry-run`）；`atomic-* --dry-run` 会临时写入并恢复剪贴板、校验前后 SHA-256 一致，不发送任何真实按键。不修改或关闭用户 App。
- **自动化测试**：`.paradesk-test-artifacts/` 已被 gitignore，包含测试截图与 JSON 报告；测试使用隔离的临时 Unix socket 与本地 HTTP server，不访问外部网络。

## 实机验证结果

环境：macOS 26.6.2 (arm64)，Swift 6.3.3，Node v23.10.0，Chrome 159.0.8154.110（CDP `http://127.0.0.1:9222` 已登录 profile），基线与结束前台 App 均为 Orca（pid 7118）。

### 单元测试（`npm test`）

```text
✓ test/cdp-manager.test.ts (6 tests)
✓ test/mcp-server.test.ts (1 test)  # 真实子进程 stdio: initialize → tools/list → tools/call
✓ test/lock-manager.test.ts (5 tests)
Test Files  3 passed (3)
Tests       12 passed (12)
```

### `npm run verify:chrome`（run `0905249d`）

- 3 个 Worker 通过 `paradeskd` 并发打开 3 个 Chrome 后台 Tab，本地测试页各自输入独特 marker、点击按钮、等待 JS `setInterval` 计数推进并并行截图。
- **真并行**：总墙钟 **1365.5ms**，串行动作耗时之和 **3956.4ms**，比例 **0.345**（timeSaved 2590.9ms）；运行中最大并发 Worker 数 **3**（测试用 barrier 强制重叠）。
- **后台不冻结**：3 个 Tab 计数分别 4→19（目标 12）、1→18（目标 11）、2→16（目标 10）；`document.visibilityState` 均为 `visible`，`document.hasFocus()` 为 true（`Emulation.setFocusEmulationEnabled` 生效）。
- **互不串内容**：每个 Tab 的 DOM snapshot 只包含自己的 marker；3 张 2400×1770 PNG（50,990 / 51,321 / 49,897 bytes，耗时 274.4 / 379.3 / 312.9ms）保存在 `.paradesk-test-artifacts/chrome-worker-{1,2,3}.png`。
- **不抢焦点**：前台监控 12 次采样，0 次变化，0 次观察到 Chrome，始终 `Orca`（pid 7118）。
- **既有 Tab 未受影响**：测试前后 Chrome 均恰有 2 个既有 Gemini Tab，ID 集合完全一致；新建的 3 个 Tab 全部被关闭，daemon 最终 `sessions=0`、`ownedTabs=0`。

### `npm run verify:cross-app`（run `81f41d5e`）

同一时间窗内并发 3 个 Worker：Chrome 后台 Tab（本地测试页输入 marker、计数、截图）+ 两个原生 Worker 对本机正在运行的 **Gemini.app**（pid 14538，window 60291）与 **Finder/访达**（pid 5149，window 66152，仅可见 AX 窗口；夸克/百度网盘等窗口因无 AX 窗口被预检跳过并记录）执行只读 `ScreenCaptureKit` 截窗、`AXUIElement` 读树与 `atomic-paste --dry-run`。

- **权限**：`accessibility=true`、`screenRecording=true`、SkyLight 全部 3 个符号探测成功（`_SLPSSetFrontProcessWithOptions`、`SLEventPostToPid`、`SLPSPostEventRecordTo`）。
- **并发耗时**：总墙钟 972.8ms，并发工作窗口 847.2ms（串行工作之和 2129.5ms，加速比 **2.51×**），最大并发 Worker **3**；Chrome Worker 757.9ms（计数 0→13，2400×1770，56,588 bytes）；Gemini 524.8ms（截图 2056×1730 / 771,602 bytes / 446ms + AX 树 29 节点 / 215.5ms + dry-run）；Finder 846.8ms（截图 1840×872 / 403,361 bytes / 707.3ms + AX 树 7 节点 / 231.2ms + dry-run）。
- **微时间片**：两次 dry-run `sliceWithinBudget=true`、`clipboardRestored=true`、`clipboardContentMatchesOriginal=true`、`focusRestored=true`，原生内部耗时 1.57ms / 1.02ms（RPC 端到端 78.3ms / 139.4ms，含进程启动与微锁排队），均 ≤ 50ms。
- **焦点**：8 次采样 0 次变化、0 次 Chrome，前后均为 `Orca (pid 7118)`。
- **剪贴板**：前后文本长度 30、SHA-256 前缀 `f1ddbfe5981c04d3` 完全一致。
- **Chrome Tab**：before=2 / after=2，既有 Tab 未动，自建 Tab 已关闭。
- 产物：`.paradesk-test-artifacts/cross-app-verify-81f41d5e.json` 及对应 PNG。

### 已知限制与说明

- **macOS 26 ScreenCaptureKit 同身份并发问题**：本机实测发现多个 `paradesk-native` 进程（同一二进制/签名身份）同时对不同窗口调用 `SCScreenshotManager.captureImage` 时，系统会卡死并触发 `SWIFT TASK CONTINUATION MISUSE`。`ScreenCapture.swift` 使用跨进程 `flock` 只串行化 **实际图像抓取临界区** 并带超时保护，避免挂死；AX 读树、CDP、dry-run 等仍然并行。本环境跨 App 测试墙钟因此约 1.1s，仍显著快于串行总和（2.1s）。如需更高截图并发，可为不同 Worker 使用不同签名的 helper 副本（未在本次 MVP 范围）。
- **显示器休眠/锁屏**：ScreenCaptureKit 在显示器休眠时失败（`SCStreamError -3811`）；跨 App 脚本用 `caffeinate -d -u` 防止/唤醒，若仍处于锁屏会标记 `screen_locked` 限制并给出 `PARTIAL PASS`。本次最终验收（81f41d5e）桌面处于解锁状态，基线为真实前台 App（Orca），为完整 PASS。
- **Electron 应用**（如网盘客户端）：若其暴露 CDP 端口，可直接用同一 CDP 客户端/Manager 模式接入；默认 MVP 的 Engine A 指向 Chrome 9222，Engine B 通过原生窗口/AX 操作任意 App。
- **CLI / MCP 对二进制定位**：默认自动寻找 `dist/bin/paradesk-native`、`.build/release`、`.build/debug`；自定义路径可设 `PARADESK_NATIVE_BIN`。

## License

MIT + NO CLAUDE License (MITNC-1.0)，详见 `LICENSE`（未修改）。
