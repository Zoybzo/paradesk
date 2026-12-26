# Paradesk

Parallel desktop execution engine for multi-agent workflows on macOS:

- **Engine A (Chrome / Electron CDP)**: Multi-tab true background parallelism with focus emulation and owned-tab isolation, reusing existing logged-in browser profiles.
- **Engine B (macOS Native Window Engine)**: Parallel occluded-window screenshots (`ScreenCaptureKit`), Accessibility (`AXUIElement`) inspection/actions, window-targeted background input (`CGEventPostToPid` / `SLEventPostToPid`), and 50ms micro-timeslicing for focus/clipboard-sensitive actions with human-first yield.
- **Unified Interface**: Local Unix-socket daemon (`paradeskd`), CLI (`paradesk`), and stdio MCP server (`paradesk mcp`).
