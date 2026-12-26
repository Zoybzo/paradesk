import Foundation
import AppKit
import ApplicationServices
import CoreGraphics

let helpText = """
paradesk-native — macOS native worker helper for Paradesk Engine B

USAGE
  paradesk-native permissions
  paradesk-native apps
  paradesk-native windows [--app <bundleId|name>] [--pid <pid>] [--all-layers]
  paradesk-native screenshot --window-id <id> [--out <path>] [--format png|jpeg]
  paradesk-native tree --pid <pid> [--window-id <id>] [--max-depth <n>] [--max-nodes <n>] [--query <text>] [--no-manual-ax]
  paradesk-native click --pid <pid> --window-id <id> (--index <n> | --x <x> --y <y>) [--delivery background|focus-without-raise|micro-slice]
  paradesk-native set-value --pid <pid> --window-id <id> --index <n> --value <text>
  paradesk-native type --pid <pid> --window-id <id> --text <text> [--delivery background|focus-without-raise|micro-slice]
  paradesk-native scroll --pid <pid> --window-id <id> --x <x> --y <y> --dy <int> [--dx <int>] [--unit pixel|line] [--delivery background|focus-without-raise|micro-slice]
  paradesk-native press-key --pid <pid> --window-id <id> --key <combo> [--delivery background|focus-without-raise|micro-slice]
  paradesk-native wait --pid <pid> [--window-id <id>] (--text <substr> | --window-title <substr>) [--timeout-ms <ms>] [--poll-ms <ms>]
  paradesk-native atomic-paste --pid <pid> --window-id <id> --text <text> [--delivery background|focus-without-raise|micro-slice] [--settle-ms <ms>] [--slice-ms <ms>] [--human-idle-ms <ms>] [--dry-run]
  paradesk-native atomic-hotkey --pid <pid> --window-id <id> --key <combo> [--delivery background|focus-without-raise|micro-slice] [--settle-ms <ms>] [--slice-ms <ms>] [--human-idle-ms <ms>] [--dry-run]
  paradesk-native frontmost
  paradesk-native serve            (persistent NDJSON stdio server)

All commands print a single JSON line: {"ok":true,"data":...} or {"ok":false,"error":{"code","message"}}.
"""

@main
struct ParadeskNative {
    static func main() async {
        // ScreenCaptureKit / CoreGraphics require the AppKit/CGS connection to be initialized.
        _ = NSApplication.shared
        do {
            let argv = Array(CommandLine.arguments.dropFirst())
            let args = try ParsedArgs(argv)
            if args.command == "serve" {
                await runServeLoop()
                exit(0)
            }
            let data = try await run(args)
            emitSuccess(data)
        } catch let error as PError {
            fail(error.code, error.message, exitCode: error.exitCode)
        } catch {
            let mapped = mapNSErrorToPError(error)
            fail(mapped.code, mapped.message, exitCode: mapped.exitCode)
        }
    }

    static func run(_ args: ParsedArgs) async throws -> Any {
        switch args.command {
        case "help", "--help", "-h":
            return ["usage": helpText.trimmingCharacters(in: .whitespacesAndNewlines)]

        case "permissions":
            let ax = AXIsProcessTrusted()
            let screen = CGPreflightScreenCaptureAccess()
            let sky = probeSkyLight()
            return [
                "accessibility": ax,
                "screenRecording": screen,
                "skylight": sky.dictionary,
                "pid": Int(getpid())
            ]

        case "apps":
            return commandApps()

        case "windows":
            let appFilter = args.raw("app")
            let pidFilter = args.int("pid").map { pid_t($0) }
            return listWindows(appFilter: appFilter, pidFilter: pidFilter, allLayers: args.bool("all-layers"))

        case "frontmost":
            return commandFrontmost()

        case "screenshot":
            return try await commandScreenshot(args)

        case "tree":
            let pid = try args.requiredPid()
            let windowId: UInt32? = args.raw("window-id").flatMap { UInt32($0) }
            if args.raw("window-id") != nil && windowId == nil {
                throw PError("invalid_request", "--window-id must be an unsigned integer", exitCode: 2)
            }
            if let depth = args.int("max-depth"), depth < 0 {
                throw PError("invalid_request", "--max-depth must be >= 0", exitCode: 2)
            }
            if let nodes = args.int("max-nodes"), nodes < 1 {
                throw PError("invalid_request", "--max-nodes must be >= 1", exitCode: 2)
            }
            return try commandTree(
                pid: pid,
                windowId: windowId,
                maxDepth: args.int("max-depth"),
                maxNodes: args.int("max-nodes"),
                query: args.raw("query"),
                noManualAx: args.bool("no-manual-ax")
            )

        case "click":
            let pid = try args.requiredPid()
            let windowId = try args.requiredWindowId()
            let delivery = try DeliveryMode.parse(args.raw("delivery"))
            if args.raw("index") != nil {
                let index = try args.requiredInt("index")
                return try commandClickByIndex(pid: pid, windowId: windowId, index: index, delivery: delivery)
            }
            guard args.raw("x") != nil, args.raw("y") != nil else {
                throw PError("invalid_request", "click requires either --index <n> or both --x <x> --y <y>", exitCode: 2)
            }
            return try commandClickByCoordinates(pid: pid, windowId: windowId, x: try args.requiredDouble("x"), y: try args.requiredDouble("y"), delivery: delivery)

        case "set-value":
            let pid = try args.requiredPid()
            let windowId = try args.requiredWindowId()
            let index = try args.requiredInt("index")
            guard let value = args.raw("value"), value != "true" || args.raw("value") != nil else {
                throw PError("invalid_request", "missing required --value", exitCode: 2)
            }
            return try commandSetValue(pid: pid, windowId: windowId, index: index, value: value)

        case "type":
            let pid = try args.requiredPid()
            let windowId = try args.requiredWindowId()
            guard let text = args.raw("text") else {
                throw PError("invalid_request", "missing required --text", exitCode: 2)
            }
            return try commandTypeText(pid: pid, windowId: windowId, text: text, delivery: try DeliveryMode.parse(args.raw("delivery")))

        case "scroll":
            let pid = try args.requiredPid()
            let windowId = try args.requiredWindowId()
            let x = try args.requiredDouble("x")
            let y = try args.requiredDouble("y")
            guard args.raw("dy") != nil else {
                throw PError("invalid_request", "scroll requires --dy <int>", exitCode: 2)
            }
            let dy = try args.requiredInt("dy")
            let dx = args.int("dx") ?? 0
            return try commandScroll(pid: pid, windowId: windowId, x: x, y: y, dy: dy, dx: dx, unit: args.raw("unit") ?? "pixel", delivery: try DeliveryMode.parse(args.raw("delivery")))

        case "press-key":
            let pid = try args.requiredPid()
            let windowId = try args.requiredWindowId()
            guard let key = args.raw("key"), !key.isEmpty else {
                throw PError("invalid_request", "press-key requires --key <combo>", exitCode: 2)
            }
            return try commandPressKey(pid: pid, windowId: windowId, key: key, delivery: try DeliveryMode.parse(args.raw("delivery")))

        case "wait":
            let pid = try args.requiredPid()
            let windowId: UInt32? = args.raw("window-id").flatMap { UInt32($0) }
            if args.raw("window-id") != nil && windowId == nil {
                throw PError("invalid_request", "--window-id must be an unsigned integer", exitCode: 2)
            }
            let text = args.raw("text")
            let windowTitle = args.raw("window-title")
            guard text != nil || windowTitle != nil else {
                throw PError("invalid_request", "wait requires --text <substr> or --window-title <substr>", exitCode: 2)
            }
            return try commandWait(
                pid: pid,
                windowId: windowId,
                text: text,
                windowTitle: windowTitle,
                timeoutMs: args.int("timeout-ms") ?? 5000,
                pollMs: args.int("poll-ms") ?? 100
            )

        case "atomic-paste", "atomic-hotkey":
            return try commandAtomicMicroSlice(kind: args.command, args: args)

        default:
            throw PError("invalid_request", "unknown command `\(args.command)`; run `paradesk-native help`", exitCode: 2)
        }
    }

    static func commandScreenshot(_ args: ParsedArgs, serializeInProcess: Bool = false) async throws -> [String: Any] {
        let started = monoMs()
        let windowId = try args.requiredWindowId()
        let format = (args.raw("format") ?? "png").lowercased()
        if format != "png" && format != "jpeg" && format != "jpg" {
            throw PError("invalid_request", "--format must be png or jpeg", exitCode: 2)
        }
        let before = frontmostInfo()
        let quality = args.double("quality") ?? 0.9
        let captured: CapturedWindowImage
        if serializeInProcess {
            captured = try await screenCaptureGate.capture(windowId: windowId, format: format, quality: quality)
        } else {
            captured = try await captureWindowImage(windowId: windowId, format: format, quality: quality)
        }
        var result: [String: Any] = [
            "windowId": Int(windowId),
            "pid": captured.pid,
            "appName": captured.appName ?? NSNull(),
            "bundleId": captured.bundleId ?? NSNull(),
            "title": captured.title ?? NSNull(),
            "width": captured.pixelWidth,
            "height": captured.pixelHeight,
            "format": captured.format,
            "bytes": captured.data.count,
            "capturedInBackground": true,
            "durationMs": monoMs() - started
        ]
        if let out = args.raw("out"), !out.isEmpty {
            let url = URL(fileURLWithPath: out)
            try FileManager.default.createDirectory(at: url.deletingLastPathComponent(), withIntermediateDirectories: true)
            do {
                try captured.data.write(to: url, options: .atomic)
            } catch {
                throw PError("io_error", "failed to write screenshot to \(url.path): \(error.localizedDescription)")
            }
            result["path"] = url.standardizedFileURL.path
        } else {
            result["imageBase64"] = captured.data.base64EncodedString()
        }
        let after = frontmostInfo()
        result["frontmostBefore"] = before.dictionary
        result["frontmostAfter"] = after.dictionary
        result["frontmostChanged"] = before.pid != after.pid
        return result
    }
}
