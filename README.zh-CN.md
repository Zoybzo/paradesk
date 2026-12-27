<div align="center">
  <img src="./docs/assets/hero-banner.svg" alt="Paradesk — 面向 macOS 多智能体工作流的并行桌面执行引擎" width="100%" />

  <p><strong>面向 macOS 多智能体工作流的并行桌面执行引擎。</strong><br />
  CDP 后台 Chrome 标签页 · 常驻 Swift 6 原生助手 · 按窗口锁 · 自适应微时间片。<br />
  <strong>不抢焦点、不复制整台虚拟机、不编造任何数据。</strong></p>

  <p>
    <img alt="macOS 14+" src="https://img.shields.io/badge/macOS-14%2B-000000?logo=apple&amp;logoColor=white" />
    <img alt="Swift 6" src="https://img.shields.io/badge/Swift-6-F05138?logo=swift&amp;logoColor=white" />
    <img alt="Node 20+" src="https://img.shields.io/badge/Node-20%2B-5FA04E?logo=nodedotjs&amp;logoColor=white" />
    <img alt="MCP stdio" src="https://img.shields.io/badge/MCP-stdio-D97757" />
    <img alt="License: MITNC-1.0" src="https://img.shields.io/badge/License-MITNC--1.0-2563EB" />
  </p>

  <p><a href="./README.md"><strong>English</strong></a> · <strong>简体中文</strong></p>

  <p>
    <a href="#快速开始">快速开始</a> ·
    <a href="#实测基准">实测基准</a> ·
    <a href="#架构">架构</a> ·
    <a href="#真实应用兼容矩阵">兼容性</a> ·
    <a href="#cli-与-mcp">CLI 与 MCP</a> ·
    <a href="#agent-skill">Agent Skill</a> ·
    <a href="https://zoybzo.github.io/paradesk/">官网</a> ·
    <a href="./README.md">English</a>
  </p>
</div>

---

**Paradesk**（v0.2）让每个 worker 拥有独立会话，通过一个本地守护进程同时操控**后台 Chrome 标签页**与**原生 macOS 窗口**。多个 worker 可以并行驱动网页和桌面应用，而不抢占用户的前台窗口、不污染剪贴板。许可证为 **MIT + NO CLAUDE License（MITNC-1.0）**，详见 [许可证](#许可证)。

## 为什么是 Paradesk？

绝大多数 computer-use agent 默认整个桌面只有一个活动焦点：一个前台窗口、一个鼠标指针、一份剪贴板、同一时刻只做一件事。让多个 agent 并行时，要么把任务排成串行，要么让它们互相抢焦点、互相覆盖剪贴板。

虚拟机靠"复制一台机器"解决隔离，代价是重复的登录态、重复的应用状态和更重的资源开销。Paradesk 走另一条路：**共享真实桌面，但在目标支持的前提下，优先使用不需要前台所有权的通道**；对于不支持的目标，如实说明并给出受控的降级方案：

- **Chrome / Electron 标签页（CDP）**：`Target.createTarget({ background: true })` 创建后台标签页，注入焦点模拟与页面存活保活，导航后自动重注入。真正并行、零焦点切换。
- **具备可访问性树的原生应用**：后台读取 AX 树并执行语义动作，配合 `ScreenCaptureKit` 后台截图，不激活窗口。
- **无视后台输入的封闭 UI 外壳**：走一段显式声明的 **micro-slice**（微时间片：`激活 → 输入 → 还原`），受全局微时间片锁和人类空闲检测约束，结果里如实上报 `delivery: "micro-slice"` 与 `focusSliceMs`，绝不伪装成纯后台操作。

| 能力 | 传统单焦点 CUA | macOS 虚拟机（Tart / Lume） | **Paradesk** |
| --- | :---: | :---: | :---: |
| 同应用浏览器并发 | ❌ 单前台窗口串行 | ✅ 各 VM 独立 Chrome | ✅ **宿主 Chrome 后台 CDP 标签并行**（3 标签页，2.95×） |
| 原生后台读取 | ⚠️ 往往依赖前台/可见窗口 | ✅ 各自 VM 内 | ✅ AX 树 + `ScreenCaptureKit` 读取被遮挡窗口，无需激活 |
| 原生后台写入 | ❌ 只能驱动前台窗口 | ✅ 各自 VM 内 | ⚠️ Electron 可真后台 AX 写入（`Gemini.app`）；封闭外壳需 ~0.8–1.1 s 微时间片 |
| 复用已有登录态 | ✅ 宿主会话 | ❌ 每台 VM 需重新登录 | ✅ 直接复用宿主会话：Cookie、应用、账号全在 |
| 抢占焦点 | ❌ 独占前台 | ✅ 不占宿主焦点 | ✅ **所有后台实测 0 次焦点切换**；微时间片仅短暂激活并还原 |
| 宿主机内存与磁盘 | 低 | 高：每台 VM 一整套系统镜像 | 低：一个守护进程 + 一个常驻 Swift 助手 |
| Apple 2-VM 上限 | 不适用 | ❌ 受同时 2 台 macOS VM 上限约束 | ✅ 无 VM 数量上限；写入仅按 `pid:windowId` 串行 |

> 诚实的边界：Paradesk 不是沙箱，也不能让所有应用都变成"纯后台可写"。下方的 [真实应用兼容矩阵](#真实应用兼容矩阵) 逐项列出在实测机器上哪些通道有效、哪些无效。

## 实测基准

![Paradesk 实测基准](./docs/assets/benchmark.svg)

测试环境：未锁屏的桌面，**macOS 26.6.2（arm64）**、**Swift 6.3.3**、**Node v23.10.0**、**Chrome 159.0.8154.110**。所有数字均逐字取自 `scripts/` 下脚本的多次真实运行结果，无任何合成或估算值。

| 场景 | 并行耗时 | 串行基线 | 加速比 | 焦点采样 / 变化次数 |
| --- | ---: | ---: | ---: | :---: |
| Chrome 3-Tab（`verify:chrome`） | **1303.9 ms** wall | 3844.2 ms | **2.95×** | 31 / **0** |
| Cross-App（`verify:cross-app`） | **791.1 ms** wall | 1693.8 ms | **2.67×** | 22 / **0** |
| Interactive E2E（`verify:e2e-interactive`） | **829.29 ms** wall | 2016.05 ms | **2.43×** | 115 / **0** |
| 常驻助手 RPC vs 每次 oneshot 启动 | **1.82 ms** 中位数 | 69.36 ms 中位数 | **38.11×** | —（各 5 次采样） |

- **Chrome 3-Tab**：3 个 worker 各自驱动一个归属自己的后台标签页，真实并发 `maxConcurrent=3`；wall 1303.9 ms，串行总和 3844.2 ms（节省 2540.3 ms）。原有标签页数量与 ID 前后一致（操作前 2 个、操作后 2 个）；3 个自有标签页全部关闭；截图 2400×1770。
- **Cross-App**：1 个 Chrome 后台标签页 + `Gemini.app` + `Finder.app` 并发，`limitations=[]` 完整通过；wall 791.1 ms，并发工作量 633.7 ms，串行总和 1693.8 ms。结束后剪贴板保持一致。
- **Interactive E2E**：两个独立 PID 的 `ParadeskTestWindow` + 1 个 Chrome 后台标签页，执行真实输入：原生 `set-value`、`click` ×3、`scroll`、`press-key`、截图，Chrome 侧插入 DOM 标记、Enter、上传文件与 JS 计数。两个窗口状态严格隔离；29 字符的剪贴板保持未变；dry-run 粘贴的剪贴板还原校验通过。
- **常驻助手 RPC**：同一条 `atomic-paste --dry-run` 端到端调用，经 `paradesk-native serve` 的中位数为 1.82 ms（1.96 / 1.82 / 1.45 / 1.55 / 1.83 ms），每次冷启动 spawn 的中位数为 69.36 ms（69.36 / 70.83 / 66.33 / 72.16 / 64.35 ms），**快 38.11×**，每次调用约省 67.5 ms。

验证产物写入被 `.gitignore` 忽略的 `.paradesk-test-artifacts/`。若显示器休眠或锁屏，截图不可用（`SCStreamError -3811`），`verify:cross-app` 会如实输出 `PARTIAL PASS` + `screen_locked`，而不是假装通过。

## 架构

```mermaid
flowchart TB
    subgraph clients["Workers 与客户端"]
        W["Worker A / Worker B / Worker C"]
        M["MCP 客户端<br/>Claude · Codex · Orca …"]
    end

    CLI["paradesk CLI"]
    MCP["paradesk mcp<br/>stdio JSON-RPC 2.0"]

    subgraph daemon["paradeskd — 单一 Unix Socket 守护进程"]
        S["会话管理<br/>TTL · 心跳续期 · 自有标签页清理"]
        L["LockManager<br/>按窗口 FIFO 写锁 · 读无写锁 · 全局微时间片互斥锁"]
    end

    subgraph engineA["Engine A — CDP"]
        CDP["src/engines/cdp<br/>自有后台标签页 · 焦点模拟 · 存活保活"]
    end

    P["probe-app<br/>CDP 端口 · AX 可读性 · 推荐通道"]

    subgraph engineB["Engine B — paradesk-native（Swift 6）"]
        BR["NativeBridge<br/>常驻 NDJSON serve · oneshot 回退"]
        NAT["WindowDiscovery · ScreenCaptureKit<br/>AXUIElement · CGEvent / SkyLight · NSPasteboard"]
    end

    subgraph targets["目标应用"]
        CH["Chrome 标签页"]
        GA["Gemini.app"]
        FI["Finder.app"]
        BD["BaiduNetdisk / Quark"]
    end

    W --> CLI
    M --> MCP
    CLI -->|"Unix Socket 上的 HTTP · 按需拉起"| S
    MCP -->|"Unix Socket 上的 HTTP"| S
    S --> L
    L --> CDP
    L --> BR
    S --> P
    CDP -->|"DevTools Protocol"| CH
    BR --> NAT
    NAT -->|"AX + ScreenCaptureKit（后台）"| GA
    NAT -->|"AX + ScreenCaptureKit（后台）"| FI
    NAT -->|"后台截图 · 微时间片输入"| BD
    P -.-> GA
```

**锁模型一览。** 读类命令（`windows`、`apps`、`frontmost`、`tree`、`screenshot`、`wait` 以及浏览器读操作）不获取写锁；截图只在关键区内串行（跨进程 `flock` + `serve` 进程内异步闸门）。原生写操作（`click`、`set-value`、`type`、`scroll`、`press-key`）按 `pid:windowId` 串行，不同窗口可并行。`atomic-paste` / `atomic-hotkey` 先取窗口锁，再取全局微时间片互斥锁。Chrome 的 CDP 标签页完全不占原生窗口锁。

### 会话与隔离保障

- **严格的标签页归属。** Engine A 只操作自己通过 `Target.createTarget({ background: true })` 创建的 `targetId`，记录在 `ownedTargets` 中；对任何其他 target 一律返回结构化错误并拒绝执行。会话在主动关闭、TTL 过期或心跳续期停止、守护进程退出或收到信号时清理并关闭自有标签页。
- **通道探测。** `paradesk probe-app --app <名称|bundleId>` 会探测 CDP 端口、AX 可读性（含手动 AX 解锁尝试），并推荐 `cdp`、`native_ax` 或 `native_coords`，让 worker 在投入执行前就知道该走哪条通道。
- **单一本地接口。** `paradeskd`（默认 `~/.paradesk/paradesk.sock`）、`paradesk` CLI，以及零外部依赖的 stdio JSON-RPC 2.0 MCP 服务 `paradesk mcp`。

<details>
<summary><strong>仓库结构</strong></summary>

```text
src/
  types.ts                     # 会话 / 守护进程 RPC / Engine A/B / 权限 / 错误契约
  errors.ts                    # ParadeskError 与稳定错误码
  engines/cdp/client.ts        # CDP WebSocket 客户端：id/sessionId 多路复用 + 事件
  engines/cdp/manager.ts       # 自有后台标签页、动作、TTL 清理、焦点模拟重注入
  engines/native/bridge.ts     # 常驻 paradesk-native serve NDJSON 桥（支持 oneshot 回退）
  engines/probe.ts             # probe-app：CDP 端口 / AX 可读性 + recommendedChannel
  daemon/lock-manager.ts       # 按窗口 FIFO 写锁、全局微时间片锁、锁统计
  daemon/server.ts             # Unix Socket HTTP JSON API + 会话管理 + /status 遥测
  daemon/index.ts              # paradeskd 入口、信号清理
  daemon/client.ts             # 守护进程 HTTP 客户端、按需自动拉起
  cli/index.ts                 # paradesk CLI（--json、browser/native/session/daemon/probe-app/mcp）
  mcp/server.ts                # 极简 MCP stdio JSON-RPC 2.0 服务
native/ParadeskNative/
  Package.swift
  Sources/ParadeskNative/
    ParadeskNativeMain.swift   # 参数解析 + JSON 信封 + `serve` 子命令
    Serve.swift                # 常驻 NDJSON stdio 服务：并发分发 + 截图闸门
    WindowDiscovery.swift      # CGWindowListCopyWindowInfo + NSWorkspace
    ScreenCapture.swift        # ScreenCaptureKit 后台截图 + macOS 26 截图互斥
    Accessibility.swift        # 手动 AX 解锁、AX 树、AXPress、AXSetValue
    InputSynthesis.swift       # 定向 CGEvent 点击/输入/滚轮/按键 + 自适应微时间片原子动作
    Wait.swift                 # 只读轮询等待 AX 文本 / 窗口标题
    SkyLight.swift             # 运行时 dlsym 探测（不硬链接私有框架）
    Support.swift              # 几何、前台应用、HID 空闲、权限
  Sources/ParadeskTestWindow/  # 无害的沙箱 AppKit 测试窗口（--title --state-file --x --y）
scripts/
  verify-chrome-parallel.ts    # 真实 Chrome 上 3 个并发后台标签页 worker
  verify-cross-app.ts          # Chrome 后台标签页 + 原生截图/AX/dry-run 并发
  verify-e2e-interactive.ts    # 真实交互 E2E：2 个后台 AppKit 窗口 + 1 个 Chrome 后台标签页
skills/paradesk/
  SKILL.md                     # 可移植 Agent Skill（通道路由、工作流）
  references/cli-and-mcp.md    # CLI 与 MCP 速查
test/
  lock-manager.test.ts         # 并行/重叠/串行化/微时间片测试
  cdp-manager.test.ts          # mock CDP websocket：归属、上传文件、按键、焦点重注入
  native-bridge.test.ts        # 常驻 NDJSON 路由、崩溃后重生、oneshot 回退、原子动作契约
  mcp-server.test.ts           # 真实 stdio 子进程：initialize -> tools/list -> tools/call
  probe.test.ts                # 应用别名/下划线匹配、无 AX 窗口时的应用级回退
```

</details>

## 真实应用兼容矩阵

下表每一行都在参考机器上用无害、可逆的操作实测过。`✅` 已验证有效，`⚠️` 可用但有明确代价，`❌` 该通道不支持。

| 应用 | 通道 | 后台读取 | 后台写入 | 微时间片写入 | 实测证据与注意事项 |
| --- | --- | :---: | :---: | :---: | --- |
| **Chrome**（`159.0.8154.110`） | Engine A，CDP | ✅ | ✅ | — | 3 个自有后台标签页，**2.95×**；31 次焦点采样 0 变化；后台 `upload-file` 经 `DOM.setFileInputFiles`（无系统文件对话框），`press-key` 经 `Input.dispatchKeyEvent`。 |
| **Gemini.app**（`com.google.GeminiMacOS`，Electron） | Engine B，`native_ax` | ✅ | ✅ | ✅ | 可读取原生 AXWindow 树（探测时 181 个节点）。后台 `set-value` 像素差异 **0.215%**；后台 `type` **0.118%**；`AXPress` 新建对话 **64.752%**，前台应用始终未变。后台 `Cmd+V` 被吞（**0%** 差异，剪贴板约 141 ms 还原）。微时间片粘贴：AXValue 在 **115–147 ms** 内确认消费，切片约 771 ms，剪贴板已还原。 |
| **Finder.app** | Engine B，后台 AX + SCK | ✅ | ✅（AX） | — | 7 个 AX 节点，截图 1840×872；`atomic-paste --dry-run` 2.76 ms，剪贴板与焦点均已还原。 |
| **BaiduNetdisk**（`BaiduNetdisk_mac`） | Engine B，`native_coords` | ⚠️ 仅截图 | ❌ | ✅ | 无 `AXWindow`；手动 AX 解锁返回 `-25205` / `-25208`，应用级 132 个节点，`readable=false`。后台滚轮/点击 **0%** 差异；`focus-without-raise` **0%**。微时间片滚动 **1.214%** 差异（切片 ~772 ms）；无害导航点击 **35.605%**；原前台应用已还原。 |
| **Quark**（夸克） | Engine B，`native_coords` | ⚠️ 仅截图 | ❌ | ✅ | 无 `AXWindow`；应用级 320 个节点（已截断），`readable=false`。后台滚轮/点击 **0%**；微时间片滚动 **50.623%**；关闭对话框 **80.652%**；导航点击 **18.501%** / **0.079%**；单动作约 0.9–1.1 s；原前台应用已还原。 |

- **Electron 后台粘贴 ❌**：实测 Electron 应用会忽略定向后台 `Cmd+V`。后台编辑请用 `set-value`、`type` 或 `AXPress`；确需真实粘贴时使用 `atomic-paste --delivery micro-slice`。
- **封闭 UI 外壳 ⚠️**：既无 `AXWindow` 也无 CDP 端口的应用（`BaiduNetdisk`、`Quark`）可以后台截图，但写入必须走 `--delivery micro-slice`：短暂激活目标（切换前台/Space 约 0.8–1.1 s）再还原原前台应用。**这不是零打断**；`focus-without-raise` 已实测，在这类应用上不可靠。
- **显示器休眠 / 锁屏 ⚠️**：显示器休眠时 `ScreenCaptureKit` 会失败（`SCStreamError -3811`），锁屏时 AX 树也不会暴露普通窗口。验证脚本会执行 `caffeinate -d -u -t 240`；锁屏运行会如实报告 `PARTIAL PASS` + `screen_locked`。

## 工程深潜：四个硬核踩坑记录

以下问题均在真实多应用测试中暴露，修复已经进入发布代码，并由验证脚本覆盖。

### 1. macOS 26 ScreenCaptureKit 同身份卡死

多个同二进制身份的 `paradesk-native` 进程同时对不同窗口调用 `SCScreenshotManager.captureImage` 时，截图路径可能卡住并触发 `SWIFT TASK CONTINUATION MISUSE`。**修复**：`ScreenCapture.swift` 只用跨进程 `flock` 加超时串行化真正的截图关键区。AX 读取、CDP 调用与 dry-run 仍可与截图重叠——因此跨应用测试尽管截图串行化，整轮仍在 791.1 ms 内完成，比串行总和快 2.67×。

### 2. Electron 吞掉后台 `Cmd+V`，固定延时又和剪贴板赛跑

后台投递时 `Gemini.app` 会忽略定向 `Cmd+V`：输入框保持为空，剪贴板正常还原。早期微时间片默认值（`settleMs=120`、`sliceMs=200`）在粘贴被消费之前就还原了剪贴板，结果粘贴进去的是旧剪贴板文本。单纯加大固定延时只对纯文本有效，剪贴板为图片时再次失败。**修复**：粘贴后轮询聚焦元素的 `AXValue`（`pasteConsumption=ax_focused_value`，通常 115–147 ms），并对完整的 `NSPasteboardItem` 集合做快照与还原，保留图片和富文本。默认值调整为 `settleMs=1000`、`sliceMs=1500`（dry-run 保留 50 ms 预算）；结果中上报 `pasteConsumedConfirmed`、`pasteConsumeWaitMs` 与 `clipboardContentMatchesOriginal`。

### 3. 深层 AX 树与默认索引错位

`Gemini.app` 的回复文本位于 **AX 深度 9**，默认的 `tree`（`maxDepth=8`）根本看不到该叶子节点。更麻烦的是，`click` / `set-value --index` 的索引按默认遍历生成，用 `tree --max-depth 20` 得到的索引会指向不同节点。**修复/规则**：`tree --max-depth 20 --max-nodes 3000` 只用于读取；按索引写入时一律使用默认 `tree` 输出的索引。

### 4. 封闭 UI 外壳无视 `focus-without-raise`

`BaiduNetdisk` 与 `Quark` 是没有 `AXWindow` 的自绘 UI 外壳，手动 AX 解锁分别返回 `-25205`（不支持 `AXManualAccessibility`）与 `-25208`（未实现 `AXEnhancedUserInterface`）。定向 `SLEventPostToPid` / `CGEventPostToPid` 点击与滚轮，以及 SkyLight 的 `focus-without-raise` 路径，都返回了成功但像素变化为 **0**（只有标题栏有反应，还伴随异步焦点漂移）。**修复**：采用 `micro-slice`——`NSRunningApplication.activate(.activateAllWindows)`，等待目标成为前台且窗口已在屏上（约 120 ms 稳定时间；40 ms 明显不够），通过全局 `cghidEventTap` 发送输入，再还原原前台应用并校验（`focusRestored`）。每条结果都明确上报 `delivery`、`frontmostBefore/During/After` 与 `focusSliceMs`。

## 快速开始

**环境要求：** macOS 14+（实测 macOS 26.6.2 arm64）· Swift 6 工具链（`/usr/bin/swift`，实测 6.3.3）· Node.js 20+（实测 v23.10.0；唯一运行时依赖为 `ws`）· Google Chrome。

```sh
# 0. 可选：检查 Chrome 是否已在 9222 暴露 CDP
curl -s http://127.0.0.1:9222/json/version

#    若没有，用独立调试配置目录启动 Chrome
"/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" \
  --remote-debugging-port=9222 --user-data-dir="$HOME/.paradesk/chrome-profile"
```

**macOS TCC 权限**——在 *系统设置 → 隐私与安全性* 中为终端和 `paradesk-native` 授予：

- **辅助功能（Accessibility）**：AX 树读取、`AXPress`、`AXSetValue`、定向输入。
- **屏幕录制（Screen Recording）**：`ScreenCaptureKit` 窗口截图。

权限缺失时返回结构化 JSON 错误（如 `{"ok":false,"error":{"code":"permission_denied","message":"..."}}`）并以非零码退出，不会崩溃或挂起。可用 `paradesk native permissions` 检查。

```sh
npm install
npm run build:all     # tsc -> dist/ + swift build -c release -> dist/bin/paradesk-native 与 paradesk-test-window
npm test              # Vitest：5 个文件共 25 条用例
npm link              # 可选：把 paradesk / paradeskd 放进 PATH（package.json bin）
```

**在自己的机器上验证（每条命令一个场景）。** 脚本只使用本地测试页/测试窗口和隔离的临时 Unix Socket，不会触碰已有 Chrome 标签页或用户应用内容。

```sh
npm run verify:chrome           # 3 个并行后台 Chrome 标签页         -> 预期 ~2.95×，0 焦点变化
npm run verify:cross-app        # Chrome 标签页 + Gemini.app + Finder  -> 预期 ~2.67×，limitations=[]
npm run verify:e2e-interactive  # 2 个 AppKit 测试窗口 + 1 个 Chrome 标签 -> 预期 ~2.43×，窗口状态隔离
```

请保持桌面解锁以获得完整证据；脚本已内置 `caffeinate -d -u -t 240`。产物位于被 `.gitignore` 忽略的 `.paradesk-test-artifacts/`。

| 环境变量 | 默认值 | 用途 |
| --- | --- | --- |
| `PARADESK_SOCKET` | `~/.paradesk/paradesk.sock` | 守护进程 Unix Socket 路径（测试隔离用） |
| `PARADESK_CDP_URL` | `http://127.0.0.1:9222` | 默认 Chrome CDP 端点 |
| `PARADESK_NATIVE_BIN` | `dist/bin/paradesk-native`，其次 `.build/release` | 显式指定 Swift 助手路径 |
| `PARADESK_NATIVE_MODE` | `persistent` | `persistent` 复用 `paradesk-native serve`；`oneshot` 每次调用重新启动，用于对比或调试 |

### MCP 配置

`paradesk mcp` 是零依赖的 stdio JSON-RPC 2.0 服务，支持 `initialize`、`notifications/initialized`、`tools/list`、`tools/call`、`ping`。请把路径替换为自己的仓库路径，或在 `npm link` 后使用 `"command": "paradesk", "args": ["mcp"]`：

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

暴露工具：`paradesk_status`、`paradesk_browser_open`、`paradesk_browser_action`、`paradesk_browser_close`、`paradesk_probe_app`、`paradesk_native_apps`、`paradesk_native_windows`、`paradesk_native_tree`、`paradesk_native_screenshot`、`paradesk_native_action`。

## CLI 与 MCP

全局参数：`--json`、`--socket <path>`、`--cdp-url <url>`。`paradesk` 会按需自动启动 `paradeskd`；可用 `paradesk daemon start|status|stop` 管理。

```sh
# 守护进程遥测：会话 / ownedTabs / 活跃操作 / 锁统计 / 微时间片耗时 / CDP 与原生状态
paradesk status --json

# Engine A：自有的后台标签页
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

# Engine B：通过守护进程调用原生助手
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

# 针对无视后台输入的应用，改用微时间片写入
paradesk native scroll --pid <pid> --window-id <id> --x 200 --y 300 --dy 120 --delivery micro-slice
paradesk native click --pid <pid> --window-id <id> --x 120 --y 80 --delivery micro-slice

# 自适应微时间片原子动作（默认 human-idle 1500ms；设为 0 关闭等待；--dry-run 不发送真实按键）
paradesk native atomic-paste --pid <pid> --window-id <id> --text 'hello' --human-idle-ms 1500
paradesk native atomic-paste --pid <pid> --window-id <id> --text 'hello' --dry-run --human-idle-ms 0

# 通道探测
paradesk probe-app --app Gemini
paradesk probe-app --app BaiduNetdisk_mac --json
```

`paradesk-native serve` 也可以直接以 NDJSON 驱动（每行一个 JSON 请求，每个请求返回一行响应）：

```sh
printf '%s\n' '{"id":"1","command":"frontmost","args":[]}' | dist/bin/paradesk-native serve
```

完整命令、参数与 JSON 字段见 **[skills/paradesk/references/cli-and-mcp.md](./skills/paradesk/references/cli-and-mcp.md)**。

## Agent Skill

仓库内置可移植 Agent Skill：[**skills/paradesk/SKILL.md**](./skills/paradesk/SKILL.md)（通道选择与工作流），以及 [`references/cli-and-mcp.md`](./skills/paradesk/references/cli-and-mcp.md)。安装到本地共享 skills 目录：

```sh
npm install && npm run build:all && npm link

mkdir -p ~/.agents/skills
ln -s "$(pwd)/skills/paradesk" ~/.agents/skills/paradesk
```

## 安全模型

- **严格的标签页归属。** Engine A 只操作会话自己通过 `Target.createTarget` 创建的 `targetId`，其他 target 一律结构化报错拒绝。会话在关闭、TTL 过期、守护进程退出或收到信号时清理；测试只读取 `/json/list` 来核对已有标签页的数量与 ID。
- **默认只读。** 验证脚本对用户应用只做列出应用/窗口、读取 AX 树、截图以及 `atomic-* --dry-run`。针对真实第三方应用的写入测试只在获得明确授权后、对无害可逆控件执行，绝不触碰文件、账号、支付或破坏性操作。
- **人类优先的输入让行。** 原子微时间片动作通过 `CGEventSource.secondsSinceLastEventType` 检查 HID 空闲时间；用户正在操作时最多等待 `--human-idle-ms`（默认 1500 ms，并有宽限窗口），否则以 `human_active` 中止，绝不打断用户。
- **剪贴板与焦点还原。** 微时间片动作会快照前台应用与完整剪贴板（`NSPasteboardItem`），操作后还原并校验（`clipboardRestored`、`clipboardContentMatchesOriginal`、`focusRestored`）。`--dry-run` 会写入并还原剪贴板，但不会发送任何真实按键。
- **可预期的错误契约。** 失败均返回结构化错误（`window_not_found`、`wait_timeout`、`human_active`、`screen_locked`、`permission_denied` 等）与非零退出码；不硬链接私有框架（`SLEventPostToPid` 运行时 `dlsym` 探测）。
- **测试不联网。** 验证使用隔离的临时 Unix Socket 和本地 HTTP 服务；产物被 git 忽略并自动清理。

## 已知限制

- **ScreenCaptureKit 并发。** 同身份并发截图用 `flock` 串行化；只串行化截图关键区，AX/CDP/dry-run 仍可重叠。若需更高截图并发，需要分别签名的助手副本——超出本 MVP 范围。
- **显示器休眠与锁屏。** 显示器休眠时 `ScreenCaptureKit` 失败（`SCStreamError -3811`），锁屏时 AX 树不暴露普通窗口；脚本使用 `caffeinate`，并以 `PARTIAL PASS` + `screen_locked` 如实报告，而非伪造结果。
- **封闭 UI 外壳。** 没有 `AXWindow` 也没有 CDP 端口的应用（`BaiduNetdisk`、`Quark`）写入必须使用 `--delivery micro-slice`，会短暂切换前台焦点（约 0.8–1.1 s）后还原。
- **Electron 后台粘贴。** 实测 Electron 应用忽略定向后台 `Cmd+V`；后台编辑请用 `set-value` / `type` / `AXPress`，需要真实粘贴时用 `atomic-paste --delivery micro-slice` 并确认 AX 消费。
- **AX 索引稳定性。** 深层 `tree`（如 `--max-depth 20`）得到的索引与默认遍历不匹配，不能直接用于 `click` / `set-value --index`；深层树只用于读取。
- **常驻进程截图闸门。** `paradesk-native serve` 在进程内用异步闸门串行化截图（跨进程仍用 `flock`）；其他命令在常驻进程内并发分发。

## 许可证

**MIT + NO CLAUDE License（MITNC-1.0）**——完整条款见 [`LICENSE`](./LICENSE)（`Copyright (c) 2026 Zoybzo`，SPDX 标识符 `LicenseRef-MITNC-1.0`）。该许可证在 MIT 条款基础上，将 Anthropic PBC 及其关联实体排除在所有权利之外；再分发及衍生作品必须继续按第 2 节条款授权。使用、修改或分发前请阅读完整条款。

## 参与贡献

欢迎在 [github.com/Zoybzo/paradesk](https://github.com/Zoybzo/paradesk) 提交 Issue 与 Pull Request。

- 提交 PR 前请运行 `npm test`（25 条 Vitest 用例）及受影响的 `npm run verify:*` 脚本；请附上真实命令输出或可追溯的运行记录，而不是估算数字。
- 任何基准声明都必须能对应到 `scripts/` 中的脚本和一次真实运行；不得添加合成耗时，也不得从兼容矩阵中省略失败的场景。
- 新增原生通道应先通过 `probe-app` 探测能力，并如实上报 `delivery`、焦点变化与剪贴板状态；不要在验证脚本中加入破坏性操作。
- 贡献按 MITNC-1.0 接收；提交 PR 即表示你同意你的改动以相同许可证分发。
