import Foundation
import CoreGraphics
import ApplicationServices

/// Read-only polling wait for native windows.
/// Does not post events, change focus, or mutate any application state.
func commandWait(
    pid: pid_t,
    windowId: UInt32?,
    text: String?,
    windowTitle: String?,
    timeoutMs: Int,
    pollMs: Int
) throws -> [String: Any] {
    let started = monoMs()
    let timeout = max(1, timeoutMs)
    let poll = max(10, pollMs)
    let deadline = started + Double(timeout)
    let needleText = text?.lowercased()
    let needleTitle = windowTitle?.lowercased()
    var polls = 0
    var lastError: String? = nil

    func matchNode(_ nodes: [[String: Any]], needle: String) -> [String: Any]? {
        for node in nodes {
            let fields: [String] = [
                node["title"] as? String ?? "",
                node["value"] as? String ?? "",
                node["description"] as? String ?? "",
                node["identifier"] as? String ?? ""
            ]
            if fields.contains(where: { $0.lowercased().contains(needle) }) {
                var match: [String: Any] = [
                    "kind": "ax_text",
                    "role": node["role"] ?? NSNull(),
                    "index": node["index"] ?? NSNull()
                ]
                if let t = node["title"] as? String { match["title"] = truncate(t, maxLength: maxValueLength) }
                if let v = node["value"] as? String { match["value"] = truncate(v, maxLength: maxValueLength) }
                if let d = node["description"] as? String { match["description"] = truncate(d, maxLength: maxValueLength) }
                return match
            }
        }
        return nil
    }

    func matchWindowTitle(_ needle: String) -> [String: Any]? {
        let windows = listWindows(appFilter: nil, pidFilter: pid, allLayers: false)
        for w in windows {
            guard let title = w["title"] as? String, !title.isEmpty else { continue }
            if title.lowercased().contains(needle) {
                return [
                    "kind": "window_title",
                    "windowId": w["windowId"] ?? NSNull(),
                    "title": title
                ]
            }
        }
        return nil
    }

    while true {
        polls += 1
        if let needleTitle {
            if let match = matchWindowTitle(needleTitle) {
                return [
                    "matched": true,
                    "match": match,
                    "elapsedMs": monoMs() - started,
                    "polls": polls
                ]
            }
        }
        if let needleText {
            do {
                let collected = try collectAXTree(
                    pid: pid,
                    windowId: windowId,
                    maxDepth: defaultTreeMaxDepth,
                    maxNodes: defaultTreeMaxNodes,
                    query: nil,
                    manualAX: false
                )
                if let match = matchNode(collected.nodes, needle: needleText) {
                    var enriched = match
                    enriched["pid"] = Int(pid)
                    if let wid = collected.windowId { enriched["windowId"] = Int(wid) }
                    return [
                        "matched": true,
                        "match": enriched,
                        "elapsedMs": monoMs() - started,
                        "polls": polls
                    ]
                }
            } catch let error as PError {
                lastError = "\(error.code): \(error.message)"
            } catch {
                lastError = error.localizedDescription
            }
        }
        if monoMs() >= deadline { break }
        usleep(useconds_t(poll * 1000))
    }

    var message = "wait timed out after \(timeout)ms (\(polls) polls)"
    if let needleText { message += "; text `\(needleText)` not found" }
    if let needleTitle { message += "; window title `\(needleTitle)` not found" }
    if let lastError { message += "; last AX error: \(lastError)" }
    throw PError("wait_timeout", message, exitCode: 5)
}
