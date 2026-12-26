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
  paradesk-native tree --pid <pid> [--window-id <id>] [--max-depth <n>] [--max-nodes <n>] [--query <text>]
  paradesk-native click --pid <pid> --window-id <id> (--index <n> | --x <x> --y <y>)
  paradesk-native set-value --pid <pid> --window-id <id> --index <n> --value <text>
  paradesk-native type --pid <pid> --window-id <id> --text <text>
  paradesk-native atomic-paste --pid <pid> --window-id <id> --text <text> [--human-idle-ms <ms>] [--dry-run]
  paradesk-native atomic-hotkey --pid <pid> --window-id <id> --key <combo> [--human-idle-ms <ms>] [--dry-run]
  paradesk-native frontmost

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
                query: args.raw("query")
            )

        case "click":
            let pid = try args.requiredPid()
            let windowId = try args.requiredWindowId()
            if args.raw("index") != nil {
                let index = try args.requiredInt("index")
                return try commandClickByIndex(pid: pid, windowId: windowId, index: index)
            }
            guard args.raw("x") != nil, args.raw("y") != nil else {
                throw PError("invalid_request", "click requires either --index <n> or both --x <x> --y <y>", exitCode: 2)
            }
            return try commandClickByCoordinates(pid: pid, windowId: windowId, x: try args.requiredDouble("x"), y: try args.requiredDouble("y"))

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
            return try commandTypeText(pid: pid, windowId: windowId, text: text)

        case "atomic-paste", "atomic-hotkey":
            return try commandAtomicMicroSlice(kind: args.command, args: args)

        default:
            throw PError("invalid_request", "unknown command `\(args.command)`; run `paradesk-native help`", exitCode: 2)
        }
    }

    static func commandScreenshot(_ args: ParsedArgs) async throws -> [String: Any] {
        let started = monoMs()
        let windowId = try args.requiredWindowId()
        let format = (args.raw("format") ?? "png").lowercased()
        if format != "png" && format != "jpeg" && format != "jpg" {
            throw PError("invalid_request", "--format must be png or jpeg", exitCode: 2)
        }
        let before = frontmostInfo()
        let captured = try await captureWindowImage(
            windowId: windowId,
            format: format,
            quality: args.double("quality") ?? 0.9
        )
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
