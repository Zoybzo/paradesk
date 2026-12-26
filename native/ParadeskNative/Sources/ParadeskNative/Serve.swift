import Foundation

/// Thread-safe writer for the NDJSON stdio protocol.
final class ServeOutputWriter: @unchecked Sendable {
    private let lock = NSLock()

    func write(_ line: String) {
        lock.lock()
        writeStdoutLine(line)
        fflush(stdout)
        lock.unlock()
    }
}

/// Tracks in-flight requests so EOF does not terminate the process before
/// every dispatched request has written its response.
final class InFlightTracker: @unchecked Sendable {
    private let condition = NSCondition()
    private var count = 0

    func enter() {
        condition.lock()
        count += 1
        condition.unlock()
    }

    func leave() {
        condition.lock()
        count -= 1
        if count <= 0 { condition.broadcast() }
        condition.unlock()
    }

    func waitUntilZero() {
        condition.lock()
        while count > 0 {
            condition.wait()
        }
        condition.unlock()
    }
}

private func jsonValueToString(_ value: Any) -> String {
    if let s = value as? String { return s }
    if let n = value as? NSNumber { return n.stringValue }
    if let b = value as? Bool { return b ? "true" : "false" }
    return String(describing: value)
}

/// Execute a single serve request line and return the single-line JSON response.
func handleServeRequestLine(_ line: String) async -> String {
    guard let data = line.data(using: .utf8),
          let object = try? JSONSerialization.jsonObject(with: data),
          let dict = object as? [String: Any] else {
        return jsonLine([
            "id": NSNull(),
            "ok": false,
            "error": ["code": "invalid_request", "message": "request line must be a JSON object"]
        ])
    }

    let id = dict["id"] ?? NSNull()
    guard let command = dict["command"] as? String, !command.isEmpty else {
        return jsonLine([
            "id": id,
            "ok": false,
            "error": ["code": "invalid_request", "message": "missing string `command`"]
        ])
    }
    if command == "serve" {
        return jsonLine([
            "id": id,
            "ok": false,
            "error": ["code": "invalid_request", "message": "`serve` cannot be nested inside serve"]
        ])
    }
    let rawArgs = (dict["args"] as? [Any]) ?? []
    let argv = [command] + rawArgs.map(jsonValueToString)

    do {
        let parsed = try ParsedArgs(argv)
        let result: Any
        if parsed.command == "screenshot" {
            result = try await ParadeskNative.commandScreenshot(parsed, serializeInProcess: true)
        } else {
            result = try await ParadeskNative.run(parsed)
        }
        return jsonLine(["id": id, "ok": true, "data": result])
    } catch let error as PError {
        return jsonLine([
            "id": id,
            "ok": false,
            "error": ["code": error.code, "message": error.message, "exitCode": Int(error.exitCode)]
        ])
    } catch {
        let mapped = mapNSErrorToPError(error)
        return jsonLine([
            "id": id,
            "ok": false,
            "error": ["code": mapped.code, "message": mapped.message, "exitCode": Int(mapped.exitCode)]
        ])
    }
}

/// Persistent NDJSON stdio server entry point. Reads one JSON request per line
/// from stdin, dispatches each request concurrently, and writes one JSON line
/// per response to stdout. Exits cleanly on EOF or SIGTERM.
func runServeLoop() async {
    let tracker = InFlightTracker()
    let writer = ServeOutputWriter()

    signal(SIGTERM, SIG_IGN)
    signal(SIGINT, SIG_IGN)
    let signalQueue = DispatchQueue(label: "com.paradesk.serve.signals")
    let termSource = DispatchSource.makeSignalSource(signal: SIGTERM, queue: signalQueue)
    termSource.setEventHandler {
        tracker.waitUntilZero()
        writer.write(jsonLine(["ok": true, "data": ["event": "shutdown", "signal": "SIGTERM"]]))
        fflush(stdout)
        exit(0)
    }
    termSource.resume()
    let intSource = DispatchSource.makeSignalSource(signal: SIGINT, queue: signalQueue)
    intSource.setEventHandler {
        tracker.waitUntilZero()
        exit(0)
    }
    intSource.resume()

    await withCheckedContinuation { (continuation: CheckedContinuation<Void, Never>) in
        let reader = Thread {
            while let line = readLine(strippingNewline: true) {
                let trimmed = line.trimmingCharacters(in: .whitespacesAndNewlines)
                if trimmed.isEmpty { continue }
                tracker.enter()
                Task {
                    let response = await handleServeRequestLine(trimmed)
                    writer.write(response)
                    tracker.leave()
                }
            }
            tracker.waitUntilZero()
            continuation.resume()
        }
        reader.name = "com.paradesk.serve.stdin"
        reader.start()
    }
}
