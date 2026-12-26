import Foundation
import AppKit
import CoreGraphics

struct FrontmostInfo: Sendable {
    let pid: pid_t
    let bundleId: String?
    let name: String

    var dictionary: [String: Any] {
        [
            "pid": Int(pid),
            "bundleId": bundleId ?? NSNull(),
            "name": name
        ]
    }
}

func frontmostInfo() -> FrontmostInfo {
    if let app = NSWorkspace.shared.frontmostApplication {
        return FrontmostInfo(
            pid: app.processIdentifier,
            bundleId: app.bundleIdentifier,
            name: app.localizedName ?? app.bundleIdentifier ?? "pid-\(app.processIdentifier)"
        )
    }
    return FrontmostInfo(pid: 0, bundleId: nil, name: "unknown")
}

/// Seconds since the last HID input event (mouse/keyboard/tablet). Uses kCGAnyInputEventType.
func hidIdleSeconds() -> Double {
    let anyInputEventType = unsafeBitCast(UInt32.max, to: CGEventType.self)
    let seconds = CGEventSource.secondsSinceLastEventType(.combinedSessionState, eventType: anyInputEventType)
    if !seconds.isFinite || seconds < 0 { return 0 }
    return seconds
}

func hidIdleMs() -> Double {
    hidIdleSeconds() * 1000.0
}

func isChromeApp(bundleId: String?, name: String?) -> Bool {
    if let bundleId, bundleId == "com.google.Chrome" || bundleId.hasPrefix("com.google.Chrome.") {
        return true
    }
    if let name, name == "Google Chrome" || name == "Google Chrome Canary" || name == "Chromium" {
        return true
    }
    return false
}

private func activationPolicyName(_ policy: NSApplication.ActivationPolicy) -> String {
    switch policy {
    case .regular: return "regular"
    case .accessory: return "accessory"
    case .prohibited: return "prohibited"
    @unknown default: return "unknown"
    }
}

func commandApps() -> [[String: Any]] {
    var result: [[String: Any]] = []
    for app in NSWorkspace.shared.runningApplications {
        let policy = activationPolicyName(app.activationPolicy)
        guard policy == "regular" || policy == "accessory" else { continue }
        result.append([
            "pid": Int(app.processIdentifier),
            "bundleId": app.bundleIdentifier ?? NSNull(),
            "name": app.localizedName ?? app.bundleIdentifier ?? "pid-\(app.processIdentifier)",
            "isActive": app.isActive,
            "isHidden": app.isHidden,
            "policy": policy
        ])
    }
    result.sort { a, b in
        let pa = a["pid"] as? Int ?? 0
        let pb = b["pid"] as? Int ?? 0
        return pa < pb
    }
    return result
}

private func numberValue(_ any: Any?) -> Double? {
    if let n = any as? NSNumber { return n.doubleValue }
    if let d = any as? Double { return d }
    if let i = any as? Int { return Double(i) }
    return nil
}

private func intValue(_ any: Any?) -> Int? {
    if let n = any as? NSNumber { return n.intValue }
    if let i = any as? Int { return i }
    return nil
}

func cgWindowBounds(windowId: UInt32) -> CGRect? {
    guard let raw = CGWindowListCopyWindowInfo([.optionIncludingWindow], CGWindowID(windowId)) as? [[String: Any]] else {
        return nil
    }
    for entry in raw {
        guard let wid = intValue(entry[kCGWindowNumber as String]), UInt32(wid) == windowId else { continue }
        guard let boundsDict = entry[kCGWindowBounds as String] as? [String: Any] else { continue }
        if let rect = CGRect(dictionaryRepresentation: boundsDict as CFDictionary) {
            return rect
        }
    }
    return nil
}

func cgWindowIsOnScreen(windowId: UInt32) -> Bool? {
    guard let raw = CGWindowListCopyWindowInfo([.optionIncludingWindow], CGWindowID(windowId)) as? [[String: Any]] else {
        return nil
    }
    for entry in raw {
        guard let wid = intValue(entry[kCGWindowNumber as String]), UInt32(wid) == windowId else { continue }
        return (entry[kCGWindowIsOnscreen as String] as? NSNumber)?.boolValue ?? false
    }
    return nil
}

func listWindows(appFilter: String?, pidFilter: pid_t?, allLayers: Bool) -> [[String: Any]] {
    let options: CGWindowListOption = [.optionAll, .excludeDesktopElements]
    guard let raw = CGWindowListCopyWindowInfo(options, kCGNullWindowID) as? [[String: Any]] else {
        return []
    }
    var appCache: [pid_t: (bundleId: String?, name: String?)] = [:]
    var results: [[String: Any]] = []

    for entry in raw {
        guard let pidInt = intValue(entry[kCGWindowOwnerPID as String]) else { continue }
        let pid = pid_t(pidInt)
        guard let windowIdInt = intValue(entry[kCGWindowNumber as String]) else { continue }
        let layer = intValue(entry[kCGWindowLayer as String]) ?? 0
        if !allLayers && layer != 0 { continue }
        guard let boundsDict = entry[kCGWindowBounds as String] as? [String: Any],
              let rect = CGRect(dictionaryRepresentation: boundsDict as CFDictionary) else { continue }
        // Skip zero/tiny helper surfaces that are not real app windows.
        if rect.width < 40 || rect.height < 30 { continue }
        if rect.origin.x.isNaN || rect.origin.y.isNaN || !rect.width.isFinite || !rect.height.isFinite { continue }

        if let pidFilter, pid != pidFilter { continue }

        let info: (bundleId: String?, name: String?)
        if let cached = appCache[pid] {
            info = cached
        } else {
            let running = NSRunningApplication(processIdentifier: pid)
            info = (running?.bundleIdentifier, running?.localizedName)
            appCache[pid] = info
        }
        let ownerName = (entry[kCGWindowOwnerName as String] as? String) ?? info.name
        let appName = info.name ?? ownerName

        if let appFilter {
            let needle = appFilter.lowercased()
            let haystackName = (appName ?? "").lowercased()
            let haystackOwner = (ownerName ?? "").lowercased()
            let haystackBundle = (info.bundleId ?? "").lowercased()
            let matched = haystackName.contains(needle) || haystackOwner.contains(needle) || haystackBundle.contains(needle)
            if !matched { continue }
        }

        let title = entry[kCGWindowName as String] as? String
        let isOnScreen = (entry[kCGWindowIsOnscreen as String] as? NSNumber)?.boolValue ?? false
        let alpha = numberValue(entry[kCGWindowAlpha as String]) ?? 1.0

        results.append([
            "windowId": windowIdInt,
            "pid": pidInt,
            "bundleId": info.bundleId ?? NSNull(),
            "appName": appName ?? NSNull(),
            "title": title ?? NSNull(),
            "bounds": [
                "x": Double(rect.origin.x),
                "y": Double(rect.origin.y),
                "width": Double(rect.width),
                "height": Double(rect.height)
            ],
            "layer": layer,
            "isOnScreen": isOnScreen,
            "alpha": alpha
        ])
    }

    results.sort { a, b in
        let na = a["appName"] as? String ?? ""
        let nb = b["appName"] as? String ?? ""
        if na != nb { return na < nb }
        return (a["windowId"] as? Int ?? 0) > (b["windowId"] as? Int ?? 0)
    }
    return results
}

func commandFrontmost() -> [String: Any] {
    let info = frontmostInfo()
    return [
        "pid": Int(info.pid),
        "bundleId": info.bundleId ?? NSNull(),
        "name": info.name,
        "isChrome": isChromeApp(bundleId: info.bundleId, name: info.name),
        "hidIdleMs": hidIdleMs(),
        "timestamp": epochMs()
    ]
}
