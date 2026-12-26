import Foundation

/// Structured error surfaced as `{ "ok": false, "error": { "code", "message" } }`.
struct PError: Error, Sendable {
    let code: String
    let message: String
    let exitCode: Int32

    init(_ code: String, _ message: String, exitCode: Int32 = 1) {
        self.code = code
        self.message = message
        self.exitCode = exitCode
    }
}

func monoMs() -> Double {
    Double(DispatchTime.now().uptimeNanoseconds) / 1_000_000.0
}

func epochMs() -> Double {
    Date().timeIntervalSince1970 * 1000.0
}

func truncate(_ value: String, maxLength: Int) -> String {
    if value.count <= maxLength { return value }
    return String(value.prefix(maxLength)) + "…"
}

func jsonLine(_ object: [String: Any]) -> String {
    let sanitized = sanitizeJSON(object)
    guard let data = try? JSONSerialization.data(
        withJSONObject: sanitized,
        options: [.sortedKeys, .withoutEscapingSlashes]
    ), let text = String(data: data, encoding: .utf8) else {
        return "{\"ok\":false,\"error\":{\"code\":\"internal_error\",\"message\":\"failed to encode JSON\"}}"
    }
    return text
}

/// Replace non-finite doubles and unsupported values before JSONSerialization.
private func sanitizeJSON(_ value: Any) -> Any {
    if let dict = value as? [String: Any] {
        var out: [String: Any] = [:]
        for (k, v) in dict {
            if v is NSNull { out[k] = NSNull(); continue }
            out[k] = sanitizeJSON(v)
        }
        return out
    }
    if let arr = value as? [Any] {
        return arr.map { sanitizeJSON($0) }
    }
    if let d = value as? Double {
        return d.isFinite ? d : 0.0
    }
    if let f = value as? Float {
        return f.isFinite ? Double(f) : 0.0
    }
    if let opt = value as? AnyOptional {
        return opt.wrappedValue.map { sanitizeJSON($0) } ?? NSNull()
    }
    return value
}

/// Helper so nested optionals can be placed in dictionaries without crashing JSONSerialization.
protocol AnyOptional {
    var wrappedValue: Any? { get }
}
extension Optional: AnyOptional {
    var wrappedValue: Any? {
        switch self {
        case .some(let v): return v
        case .none: return nil
        }
    }
}

func writeStdoutLine(_ line: String) {
    if let data = (line + "\n").data(using: .utf8) {
        FileHandle.standardOutput.write(data)
    }
}

func emitSuccess(_ data: Any) {
    writeStdoutLine(jsonLine(["ok": true, "data": data]))
}

func fail(_ code: String, _ message: String, exitCode: Int32 = 1) -> Never {
    writeStdoutLine(jsonLine(["ok": false, "error": ["code": code, "message": message]]))
    exit(exitCode)
}

/// Minimal `--flag value` / `--flag=value` / boolean flag parser.
struct ParsedArgs {
    let command: String
    private var flags: [String: String]

    init(_ argv: [String]) throws {
        guard let first = argv.first else {
            throw PError("invalid_request", "missing command; run `paradesk-native help`", exitCode: 2)
        }
        self.command = first
        var parsed: [String: String] = [:]
        var i = 1
        while i < argv.count {
            let arg = argv[i]
            if arg.hasPrefix("--") {
                let body = String(arg.dropFirst(2))
                if let eq = body.firstIndex(of: "=") {
                    let key = String(body[..<eq])
                    let value = String(body[body.index(after: eq)...])
                    parsed[key] = value
                } else if i + 1 < argv.count && !argv[i + 1].hasPrefix("--") {
                    parsed[body] = argv[i + 1]
                    i += 1
                } else {
                    parsed[body] = "true"
                }
            }
            i += 1
        }
        self.flags = parsed
    }

    func raw(_ name: String) -> String? {
        flags[name]
    }

    func string(_ name: String) -> String? {
        guard let v = flags[name] else { return nil }
        return v == "true" && !flags.keys.contains(name) ? nil : v
    }

    func requiredString(_ name: String) throws -> String {
        guard let v = flags[name], !v.isEmpty else {
            throw PError("invalid_request", "missing required --\(name)", exitCode: 2)
        }
        return v
    }

    func int(_ name: String) -> Int? {
        guard let v = flags[name] else { return nil }
        return Int(v)
    }

    func requiredInt(_ name: String) throws -> Int {
        guard let v = flags[name] else {
            throw PError("invalid_request", "missing required --\(name)", exitCode: 2)
        }
        guard let n = Int(v) else {
            throw PError("invalid_request", "--\(name) must be an integer, got `\(v)`", exitCode: 2)
        }
        return n
    }

    func requiredPid(_ name: String = "pid") throws -> pid_t {
        let n = try requiredInt(name)
        guard n > 0, n <= Int(Int32.max) else {
            throw PError("invalid_request", "--\(name) must be a positive pid", exitCode: 2)
        }
        return pid_t(n)
    }

    func requiredWindowId(_ name: String = "window-id") throws -> UInt32 {
        let n = try requiredInt(name)
        guard n > 0, n <= Int(UInt32.max) else {
            throw PError("invalid_request", "--\(name) must be a positive 32-bit window id", exitCode: 2)
        }
        return UInt32(n)
    }

    func requiredDouble(_ name: String) throws -> Double {
        guard let v = flags[name] else {
            throw PError("invalid_request", "missing required --\(name)", exitCode: 2)
        }
        guard let n = Double(v), n.isFinite else {
            throw PError("invalid_request", "--\(name) must be a number, got `\(v)`", exitCode: 2)
        }
        return n
    }

    func double(_ name: String) -> Double? {
        guard let v = flags[name] else { return nil }
        return Double(v)
    }

    func bool(_ name: String) -> Bool {
        guard let v = flags[name]?.lowercased() else { return false }
        return v == "true" || v == "1" || v == "yes"
    }
}

func mapNSErrorToPError(_ error: Error) -> PError {
    if let pe = error as? PError { return pe }
    let ns = error as NSError
    let lower = ns.localizedDescription.lowercased()
    if ns.domain == "SCStreamErrorDomain" || lower.contains("screen capture") || lower.contains("recording") {
        if ns.code == -3801 || lower.contains("declined") || lower.contains("denied") || lower.contains("permission") || lower.contains("not authorized") {
            return PError(
                "permission_denied",
                "Screen Recording permission is required for ScreenCaptureKit (\(ns.domain) \(ns.code): \(ns.localizedDescription)). Grant it in System Settings > Privacy & Security > Screen & System Audio Recording.",
                exitCode: 3
            )
        }
    }
    return PError("native_error", "\(ns.domain) \(ns.code): \(ns.localizedDescription)")
}
