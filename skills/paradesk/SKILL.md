---
name: paradesk
description: >-
  Drives multiple Chrome/Electron background tabs and macOS native app windows
  in parallel via Paradesk (`paradesk` CLI / `paradesk mcp`) without stealing
  focus or serializing whole tasks. Use when multiple agents/workers need to
  operate Chrome web apps (including headless file uploads via DOM), Gemini.app,
  Finder, or desktop netdisk apps (BaiduNetdisk, Quark, aDrive) concurrently, or
  when asked to "用 paradesk", "后台并发操作 Chrome/桌面 App", "免弹窗上传",
  "多 worker 不抢窗口", or "run parallel browser/native desktop actions on macOS".
  Prefer programmatic APIs/CLIs when available; for simple single-app non-parallel
  GUI checks, `orca computer` also works.
---

# Paradesk — Parallel macOS Desktop Engine

Use `paradesk` (local daemon `paradeskd` + Engine A Chrome CDP + Engine B Swift 6
`paradesk-native serve`) when several workers must control web tabs and native
macOS windows **at the same time** without fighting over foreground focus or
clobbering the clipboard.

## Channel Routing (Choose First — Based on Live Verification)

Always pick the highest-concurrency channel that works for the target app:

| Target | Channel | Delivery / Flags | Real-world Behavior |
| --- | --- | --- | --- |
| **Web apps in Chrome** (incl. Web Gemini, Web Netdisk, Xiaohongshu web) | **Engine A (CDP)** | `paradesk browser open/act/close` | **100% true parallel, 0 focus steal**. Reuses logged-in Chrome (`:9222`), keeps background tabs unfrozen, supports headless `upload-file` (`DOM.setFileInputFiles`). Always prefer web version over closed desktop clients when equivalent. |
| **`Gemini.app` (`com.google.GeminiMacOS`)** | **Engine B (Native AX)** | `set-value` / `type` / `click --index` (`--delivery background`) | **True background, 0 focus steal**. Read deep replies with `tree --max-depth 20 --max-nodes 3000`; use **default `tree`** indices for `--index` actions. **Never** rely on background `Cmd+V` (Electron swallows it). |
| **Standard macOS / AppKit apps** (Finder, etc.) | **Engine B (Native AX)** | `tree` / `set-value` / `click --index` / `screenshot` | Background AX actions + occluded `ScreenCaptureKit` screenshots work with 0 focus steal. |
| **BaiduNetdisk / Quark / closed custom UI shells** | **Engine B (`micro-slice`)** | `--delivery micro-slice` (after `probe-app`) | No `AXWindow`; pure background clicks/scrolls are swallowed (`0%` diff), and `focus-without-raise` is unreliable. **Screenshots remain pure background**, while writes must borrow foreground for ~0.8–1.1s and automatically restore the prior frontmost app. |
| **Real clipboard paste (`atomic-paste`)** | **Engine B (`micro-slice`)** | `atomic-paste --delivery micro-slice` | Wait for `AXFocusedUIElement` value confirmation (full `NSPasteboardItem` snapshot/restore preserves images/rich content). Always check `pasteConsumedConfirmed` and `clipboardRestored`. |

If unsure which channel an app supports, probe it read-only first:

```sh
paradesk probe-app --app <name-or-bundleId> --json
```

## Quick Pre-flight

1. Confirm `paradesk` is available (if missing, run `npm install && npm run build:all && npm link` in the cloned `paradesk` repo):
   ```sh
   which paradesk && paradesk status --json
   ```
   `paradesk` auto-starts `paradeskd` on demand.
2. For Engine A (Chrome), verify CDP is reachable:
   ```sh
   curl -s --max-time 2 http://127.0.0.1:9222/json/version
   ```
3. For Engine B (native), check permissions if a call returns `permission_denied`:
   ```sh
   paradesk native permissions --json
   ```

## Core Workflows

### 1. Parallel Chrome Background Tabs (Engine A)

```sh
SID=$(paradesk browser open 'https://example.com' --worker worker-a --json | node -e "const d = JSON.parse(require('fs').readFileSync(0,'utf8')); console.log(d.sessionId ?? d.result?.sessionId ?? '');")
paradesk browser act "$SID" type --selector '#input' --text 'hello' --json
paradesk browser act "$SID" press-key --key Enter --json
paradesk browser act "$SID" upload-file --selector '#uploader' --file /abs/path/to/file.txt --json
paradesk browser act "$SID" screenshot --out /tmp/worker-a.png --json
paradesk browser close "$SID"
```

- Always close sessions you opened when done (sessions also auto-close on TTL expiry or daemon shutdown).
- `paradesk` enforces strict `ownedTargets` isolation—it can never inspect, navigate, or close the user's pre-existing tabs.

### 2. Background Native App Control (Engine B)

```sh
paradesk native windows --app Gemini --json
paradesk native tree --pid <pid> --window-id <wid> --json
paradesk native screenshot --window-id <wid> --out /tmp/gemini.png --json
paradesk native set-value --pid <pid> --window-id <wid> --index <idx> --value 'hello' --json
paradesk native click --pid <pid> --window-id <wid> --index <idx> --json
paradesk native wait --pid <pid> --window-id <wid> --text 'OK' --timeout-ms 15000 --json
```

### 3. Closed UI Clients (`micro-slice` Fallback)

Only use `--delivery micro-slice` when pure background fails or `probe-app` recommends `native_coords`:

```sh
paradesk native scroll --pid <pid> --window-id <wid> --x 500 --y 400 --dy 300 --delivery micro-slice --json
paradesk native click --pid <pid> --window-id <wid> --x 120 --y 260 --delivery micro-slice --json
```

- Check `frontmostRestored` / `focusRestored` and `delivery` in the JSON output.
- Verify UI change with before/after `screenshot` or `tree`—never assume a synthetic event succeeded solely because the command exited 0.
- Positive `--dy` scrolls list content **down** on macOS.

## Hard Rules

- **Never** modify, delete, share, or pay inside user apps/accounts unless the user explicitly asked for that action.
- **Never** steal focus unnecessarily: default to Engine A (CDP) or Engine B AX (`background`) first; reserve `--delivery micro-slice` for apps proven to drop background input or for real `atomic-paste`.
- **Do not** pass indices from `tree --max-depth 20` into `click/set-value --index` (those use default traversal indexing). Use deep `tree` strictly for reading.
- Full CLI & MCP reference: [cli-and-mcp.md](./references/cli-and-mcp.md).
- Source repository: `https://github.com/Zoybzo/paradesk`.
