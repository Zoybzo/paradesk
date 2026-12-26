# Paradesk CLI & MCP Quick Reference

## Environment Variables

| Variable | Default | Purpose |
| --- | --- | --- |
| `PARADESK_SOCKET` | `~/.paradesk/paradesk.sock` | Unix socket for `paradeskd` (override to isolate tests) |
| `PARADESK_CDP_URL` | `http://127.0.0.1:9222` | Chrome/Electron remote debugging URL |
| `PARADESK_NATIVE_BIN` | `dist/bin/paradesk-native` | Override Swift helper binary path |
| `PARADESK_NATIVE_MODE` | `persistent` | `persistent` (`paradesk-native serve`, ~1.8ms median) or `oneshot` |

## Global & Daemon Commands

```sh
paradesk status [--json]
paradesk health [--json]
paradesk probe-app --app <name|bundleId> [--pid <pid>] [--json]
paradesk daemon start|stop|status
paradesk mcp
```

## Engine A — Chrome/Electron CDP

```sh
paradesk browser open [url] [--worker <id>] [--ttl <ms>] [--cdp-url <url>]
paradesk browser act <sessionId> navigate <url> | --url <url>
paradesk browser act <sessionId> click (--selector <css> | --x <n> --y <n>)
paradesk browser act <sessionId> type --text <text> [--selector <css>]
paradesk browser act <sessionId> eval <expression> | --expression <js>
paradesk browser act <sessionId> snapshot
paradesk browser act <sessionId> screenshot [--out <path>] [--format png|jpeg]
paradesk browser act <sessionId> wait [--selector <css>] [--text <text>] [--expression <js>] [--timeout <ms>]
paradesk browser act <sessionId> upload-file --selector <css> (--file <path> | --files <p1,p2>)
paradesk browser act <sessionId> press-key --key <combo>
paradesk browser heartbeat <sessionId> [--ttl <ms>]
paradesk browser list [--json]
paradesk browser close <sessionId>
```

## Engine B — macOS Native (`paradesk-native`)

Read-only (no write lock; `ScreenCaptureKit` screenshot capture is serialized internally on macOS 26 to avoid continuation leaks):

```sh
paradesk native permissions | apps | frontmost
paradesk native windows [--app <bundleId|name>] [--pid <pid>] [--all-layers]
paradesk native tree --pid <pid> [--window-id <id>] [--max-depth <n>] [--max-nodes <n>] [--query <text>] [--no-manual-ax]
paradesk native screenshot --window-id <id> [--out <path>] [--format png|jpeg]
paradesk native wait --pid <pid> [--window-id <id>] (--text <substr> | --window-title <substr>) [--timeout-ms <ms>] [--poll-ms <ms>]
```

Writes (serialized per `pid:windowId`, parallel across different windows):

```sh
paradesk native click --pid <pid> --window-id <id> (--index <n> | --x <x> --y <y>) [--delivery background|focus-without-raise|micro-slice]
paradesk native set-value --pid <pid> --window-id <id> --index <n> --value <text>
paradesk native type --pid <pid> --window-id <id> --text <text> [--delivery ...]
paradesk native scroll --pid <pid> --window-id <id> --x <x> --y <y> --dy <int> [--dx <int>] [--unit pixel|line] [--delivery ...]
paradesk native press-key --pid <pid> --window-id <id> --key <combo> [--delivery ...]
```

Global micro-slice actions (protected by `withMicroSliceLock` + human HID idle yield):

```sh
paradesk native atomic-paste --pid <pid> --window-id <id> --text <text> [--delivery ...] [--settle-ms <ms>] [--slice-ms <ms>] [--human-idle-ms <ms>] [--dry-run]
paradesk native atomic-hotkey --pid <pid> --window-id <id> --key <combo> [--delivery ...] [--settle-ms <ms>] [--slice-ms <ms>] [--human-idle-ms <ms>] [--dry-run]
```

Defaults: real `atomic-paste` uses `settleMs=1000` / `sliceMs=1500` with `AXFocusedUIElement` value polling (typically confirms in ~115ms before restoring the full `NSPasteboardItem` snapshot); `--dry-run` keeps a 50ms budget.

## MCP Configuration

```json
{
  "mcpServers": {
    "paradesk": {
      "command": "paradesk",
      "args": ["mcp"]
    }
  }
}
```

Exposed tools: `paradesk_status`, `paradesk_browser_open`, `paradesk_browser_action`, `paradesk_browser_close`, `paradesk_probe_app`, `paradesk_native_apps`, `paradesk_native_windows`, `paradesk_native_tree`, `paradesk_native_screenshot`, `paradesk_native_action`.
