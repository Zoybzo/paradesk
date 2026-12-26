import Foundation
import AppKit
import CoreGraphics
import ApplicationServices

private let mouseWindowUnderPointerField = CGEventField(rawValue: 91)!
private let mouseWindowCanHandleField = CGEventField(rawValue: 92)!

// MARK: - Targeted CGEvent primitives

private func makeEventSource() throws -> CGEventSource {
    guard let source = CGEventSource(stateID: .combinedSessionState) else {
        throw PError("native_error", "unable to create CGEventSource(.combinedSessionState)")
    }
    return source
}

private func setWindowTargetFields(_ event: CGEvent, windowId: UInt32) {
    let wid = Int64(windowId)
    event.setIntegerValueField(mouseWindowUnderPointerField, value: wid)
    event.setIntegerValueField(mouseWindowCanHandleField, value: wid)
}

enum DeliveryMode: String, Sendable {
    case background
    case focusWithoutRaise = "focus_without_raise"
    case microSlice = "micro_slice"

    static func parse(_ raw: String?) throws -> DeliveryMode {
        guard let raw = raw?.trimmingCharacters(in: .whitespacesAndNewlines), !raw.isEmpty else {
            return .background
        }
        switch raw.lowercased().replacingOccurrences(of: "-", with: "_") {
        case "background", "bg", "targeted": return .background
        case "focus_without_raise", "focuswithoutraise": return .focusWithoutRaise
        case "micro_slice", "microslice", "atomic": return .microSlice
        default:
            throw PError("invalid_request", "--delivery must be background, focus-without-raise, or micro-slice", exitCode: 2)
        }
    }
}

private func makeGlobalEventSource() throws -> CGEventSource {
    if let source = CGEventSource(stateID: .hidSystemState) { return source }
    return try makeEventSource()
}

private func cursorLocation() -> CGPoint {
    CGEvent(source: nil)?.location ?? .zero
}

private func warpCursor(_ point: CGPoint) {
    CGWarpMouseCursorPosition(point)
    CGAssociateMouseAndMouseCursorPosition(boolean_t(1))
}

// Live measurements on Electron/Qt apps showed targeted background scroll/click
// is dropped unless the app receives real foreground (HID) input. After
// activation, the window server / app needs a short settle before HID events are
// accepted; 40ms after `isOnScreen` was still too early, while ~120ms worked.
private let microActivationSettleUs: UInt32 = 120_000
private let microCursorSettleUs: UInt32 = 60_000
private let microPostSettleUs: UInt32 = 120_000
private let microClickWarpSettleUs: UInt32 = 250_000
private let microClickPostSettleUs: UInt32 = 200_000

struct MicroSliceSession {
    let before: FrontmostInfo
    let activationStartMs: Double
    let activationWaitMs: Double
    let frontmostDuring: FrontmostInfo
    let windowOnScreenDuring: Bool?
}

/// Activate the target for the shortest practical window when Chromium/Electron/
/// Qt ignores targeted background events. This is explicitly reported as
/// `delivery: "micro_slice"`; the caller must pair it with `finishMicroSlice`.
private func beginMicroSlice(pid: pid_t, windowId: UInt32) throws -> MicroSliceSession {
    let before = frontmostInfo()
    let start = monoMs()
    if before.pid == pid {
        return MicroSliceSession(
            before: before,
            activationStartMs: start,
            activationWaitMs: 0,
            frontmostDuring: before,
            windowOnScreenDuring: cgWindowIsOnScreen(windowId: windowId)
        )
    }
    guard let app = NSRunningApplication(processIdentifier: pid) else {
        throw PError("process_not_found", "no running application for pid \(pid)", exitCode: 5)
    }
    let activated = app.activate(options: [.activateAllWindows])
    let deadline = start + 1_800.0
    var during = frontmostInfo()
    var onscreen = cgWindowIsOnScreen(windowId: windowId)
    while monoMs() < deadline {
        during = frontmostInfo()
        onscreen = cgWindowIsOnScreen(windowId: windowId)
        if during.pid == pid && onscreen == true { break }
        usleep(10_000)
    }
    let waitMs = monoMs() - start
    if during.pid != pid || onscreen != true {
        _ = restoreFrontmost(before, current: frontmostInfo())
        throw PError(
            "activation_failed",
            "micro-slice activation failed for pid \(pid) window \(windowId) (activate=\(activated), frontmost=\(during.name) pid \(during.pid), onScreen=\(String(describing: onscreen)), waited \(Int(waitMs))ms)",
            exitCode: 7
        )
    }
    // Let the window server/Space switch and app first-responder settle before
    // posting foreground HID input. Re-check that the target is still active.
    usleep(microActivationSettleUs)
    during = frontmostInfo()
    onscreen = cgWindowIsOnScreen(windowId: windowId)
    let settledWaitMs = monoMs() - start
    guard during.pid == pid && onscreen == true else {
        _ = restoreFrontmost(before, current: frontmostInfo(), force: true, stableMs: 200)
        throw PError(
            "activation_failed",
            "micro-slice activation was lost while settling for pid \(pid) window \(windowId) (frontmost=\(during.name) pid \(during.pid), onScreen=\(String(describing: onscreen)), waited \(Int(settledWaitMs))ms)",
            exitCode: 7
        )
    }
    return MicroSliceSession(
        before: before,
        activationStartMs: start,
        activationWaitMs: settledWaitMs,
        frontmostDuring: during,
        windowOnScreenDuring: onscreen
    )
}

private func finishMicroSlice(_ session: MicroSliceSession) -> (frontmostAfter: FrontmostInfo, focusRestored: Bool, focusSliceMs: Double) {
    var after = frontmostInfo()
    var restored = true
    if after.pid != session.before.pid {
        restored = restoreFrontmost(session.before, current: after)
        after = frontmostInfo()
    }
    return (after, restored, monoMs() - session.activationStartMs)
}

private func microSliceFields(_ session: MicroSliceSession, after: FrontmostInfo, restored: Bool, focusSliceMs: Double) -> [String: Any] {
    [
        "delivery": DeliveryMode.microSlice.rawValue,
        "frontmostBefore": session.before.dictionary,
        "frontmostDuring": session.frontmostDuring.dictionary,
        "frontmostAfter": after.dictionary,
        "frontmostChanged": session.before.pid != after.pid,
        "focusActivated": session.before.pid != session.frontmostDuring.pid,
        "focusActivationWaitMs": session.activationWaitMs,
        "focusWindowOnScreenDuring": session.windowOnScreenDuring ?? NSNull(),
        "focusRestored": restored,
        "focusSliceMs": focusSliceMs
    ]
}

private func postGlobalClick(at point: CGPoint) throws -> (downPath: String, upPath: String, cursorBefore: CGPoint, cursorRestored: Bool) {
    let source = try makeGlobalEventSource()
    guard let down = CGEvent(mouseEventSource: source, mouseType: .leftMouseDown, mouseCursorPosition: point, mouseButton: .left),
          let up = CGEvent(mouseEventSource: source, mouseType: .leftMouseUp, mouseCursorPosition: point, mouseButton: .left) else {
        throw PError("native_error", "failed to create global mouse CGEvents")
    }
    down.setIntegerValueField(.mouseEventClickState, value: 1)
    up.setIntegerValueField(.mouseEventClickState, value: 1)
    down.setIntegerValueField(.mouseEventButtonNumber, value: 0)
    up.setIntegerValueField(.mouseEventButtonNumber, value: 0)
    down.setDoubleValueField(.mouseEventPressure, value: 1.0)
    up.setDoubleValueField(.mouseEventPressure, value: 0.0)
    let cursorBefore = cursorLocation()
    warpCursor(point)
    usleep(microClickWarpSettleUs)
    down.post(tap: .cghidEventTap)
    usleep(20_000)
    up.post(tap: .cghidEventTap)
    usleep(microClickPostSettleUs)
    warpCursor(cursorBefore)
    usleep(10_000)
    let restored = hypot(cursorLocation().x - cursorBefore.x, cursorLocation().y - cursorBefore.y) <= 2.0
    return ("global_hid", "global_hid", cursorBefore, restored)
}

func sendTargetedClick(pid: pid_t, windowId: UInt32, globalPoint: CGPoint, frontmostBefore: FrontmostInfo, delivery: DeliveryMode = .background) throws -> [String: Any] {
    if delivery == .microSlice {
        let session = try beginMicroSlice(pid: pid, windowId: windowId)
        let click = try postGlobalClick(at: globalPoint)
        let finished = finishMicroSlice(session)
        var result = microSliceFields(session, after: finished.frontmostAfter, restored: finished.focusRestored, focusSliceMs: finished.focusSliceMs)
        result["postPath"] = click.downPath
        result["downPath"] = click.downPath
        result["upPath"] = click.upPath
        result["pid"] = Int(pid)
        result["windowId"] = Int(windowId)
        result["x"] = Double(globalPoint.x)
        result["y"] = Double(globalPoint.y)
        result["cursorBefore"] = ["x": Double(click.cursorBefore.x), "y": Double(click.cursorBefore.y)]
        result["cursorRestored"] = click.cursorRestored
        return result
    }

    var focusWithoutRaiseApplied = false
    var frontmostDuring = frontmostBefore
    if delivery == .focusWithoutRaise {
        let prepared = prepareFocusWithoutRaise(pid: pid, windowId: windowId, before: frontmostBefore)
        focusWithoutRaiseApplied = prepared.applied
        frontmostDuring = prepared.during
    }

    let source = try makeEventSource()

    guard let down = CGEvent(mouseEventSource: source, mouseType: .leftMouseDown, mouseCursorPosition: globalPoint, mouseButton: .left),
          let up = CGEvent(mouseEventSource: source, mouseType: .leftMouseUp, mouseCursorPosition: globalPoint, mouseButton: .left) else {
        throw PError("native_error", "failed to create mouse CGEvents")
    }
    setWindowTargetFields(down, windowId: windowId)
    setWindowTargetFields(up, windowId: windowId)
    down.setIntegerValueField(.mouseEventClickState, value: 1)
    up.setIntegerValueField(.mouseEventClickState, value: 1)
    down.setIntegerValueField(.mouseEventButtonNumber, value: 0)
    up.setIntegerValueField(.mouseEventButtonNumber, value: 0)
    down.setDoubleValueField(.mouseEventPressure, value: 1.0)
    up.setDoubleValueField(.mouseEventPressure, value: 0.0)

    let downPath = postEventToPid(down, pid: pid)
    usleep(6_000)
    let upPath = postEventToPid(up, pid: pid)
    usleep(1_500)

    var after = frontmostInfo()
    var focusRestored = true
    if delivery == .focusWithoutRaise, frontmostBefore.pid != pid {
        focusRestored = restoreFrontmost(frontmostBefore, current: after, force: true, stableMs: 250)
        after = frontmostInfo()
    }
    var result: [String: Any] = [
        "postPath": downPath,
        "downPath": downPath,
        "upPath": upPath,
        "delivery": delivery.rawValue,
        "pid": Int(pid),
        "windowId": Int(windowId),
        "x": Double(globalPoint.x),
        "y": Double(globalPoint.y),
        "frontmostBefore": frontmostBefore.dictionary,
        "frontmostDuring": frontmostDuring.dictionary,
        "frontmostAfter": after.dictionary,
        "frontmostChanged": beforePid(frontmostBefore) != after.pid,
        "focusRestored": focusRestored
    ]
    if delivery == .focusWithoutRaise {
        result["focusWithoutRaiseApplied"] = focusWithoutRaiseApplied
    }
    return result
}

private func beforePid(_ info: FrontmostInfo) -> pid_t { info.pid }

func commandClickByCoordinates(pid: pid_t, windowId: UInt32, x: Double, y: Double, delivery: DeliveryMode = .background) throws -> [String: Any] {
    let started = monoMs()
    guard let bounds = cgWindowBounds(windowId: windowId) else {
        throw PError("window_not_found", "CoreGraphics window \(windowId) was not found; cannot translate window-local coordinates", exitCode: 6)
    }
    let global = CGPoint(x: bounds.origin.x + CGFloat(x), y: bounds.origin.y + CGFloat(y))
    let before = frontmostInfo()
    var result = try sendTargetedClick(pid: pid, windowId: windowId, globalPoint: global, frontmostBefore: before, delivery: delivery)
    result["path"] = result["postPath"] ?? "cg_post_to_pid"
    result["localX"] = x
    result["localY"] = y
    result["windowBounds"] = [
        "x": Double(bounds.origin.x),
        "y": Double(bounds.origin.y),
        "width": Double(bounds.size.width),
        "height": Double(bounds.size.height)
    ]
    result["durationMs"] = monoMs() - started
    return result
}

// MARK: - Key combos

struct KeyCombo: Sendable {
    let keyCode: CGKeyCode
    let flags: CGEventFlags
}

private let keyCodeMap: [String: CGKeyCode] = [
    "a": 0, "s": 1, "d": 2, "f": 3, "h": 4, "g": 5, "z": 6, "x": 7, "c": 8, "v": 9,
    "b": 11, "q": 12, "w": 13, "e": 14, "r": 15, "y": 16, "t": 17,
    "1": 18, "2": 19, "3": 20, "4": 21, "6": 22, "5": 23, "=": 24, "9": 25, "7": 26, "-": 27, "8": 28, "0": 29,
    "]": 30, "o": 31, "u": 32, "[": 33, "i": 34, "p": 35, "return": 36, "enter": 36, "l": 37, "j": 38, "'": 39,
    "k": 40, ";": 41, "\\": 42, ",": 43, "/": 44, "n": 45, "m": 46, ".": 47,
    "tab": 48, "space": 49, "`": 50, "delete": 51, "backspace": 51, "escape": 53, "esc": 53,
    "f1": 122, "f2": 120, "f3": 99, "f4": 118, "f5": 96, "f6": 97, "f7": 98, "f8": 100, "f9": 101, "f10": 109, "f11": 103, "f12": 111,
    "home": 115, "pageup": 116, "forwarddelete": 117, "end": 119, "pagedown": 121,
    "left": 123, "right": 124, "down": 125, "up": 126
]

func parseKeyCombo(_ combo: String) throws -> KeyCombo {
    let parts = combo
        .lowercased()
        .split(separator: "+", omittingEmptySubsequences: false)
        .map { $0.trimmingCharacters(in: .whitespaces) }
    guard let last = parts.last, !last.isEmpty else {
        throw PError("invalid_request", "empty key combo", exitCode: 2)
    }
    var flags: CGEventFlags = []
    for part in parts.dropLast() {
        switch part {
        case "cmd", "command", "meta", "⌘": flags.insert(.maskCommand)
        case "shift", "⇧": flags.insert(.maskShift)
        case "alt", "opt", "option", "⌥": flags.insert(.maskAlternate)
        case "ctrl", "control", "⌃": flags.insert(.maskControl)
        case "": break
        default:
            throw PError("invalid_request", "unknown modifier `\(part)` in key combo `\(combo)`", exitCode: 2)
        }
    }
    let normalizedKey = last == "plus" ? "+" : last
    guard let code = keyCodeMap[normalizedKey] else {
        throw PError("invalid_request", "unknown key `\(last)` in key combo `\(combo)`", exitCode: 2)
    }
    return KeyCombo(keyCode: code, flags: flags)
}

private func makeKeyEvent(source: CGEventSource, keyCode: CGKeyCode, flags: CGEventFlags, keyDown: Bool, windowId: UInt32) throws -> CGEvent {
    guard let event = CGEvent(keyboardEventSource: source, virtualKey: keyCode, keyDown: keyDown) else {
        throw PError("native_error", "failed to create keyboard CGEvent")
    }
    event.flags = flags
    setWindowTargetFields(event, windowId: windowId)
    return event
}

private func makeHIDKeyEvent(source: CGEventSource, keyCode: CGKeyCode, flags: CGEventFlags, keyDown: Bool, unicode: [UniChar]? = nil) throws -> CGEvent {
    guard let event = CGEvent(keyboardEventSource: source, virtualKey: keyCode, keyDown: keyDown) else {
        throw PError("native_error", "failed to create keyboard CGEvent")
    }
    event.flags = flags
    if let unicode {
        unicode.withUnsafeBufferPointer { buffer in
            if let base = buffer.baseAddress {
                event.keyboardSetUnicodeString(stringLength: unicode.count, unicodeString: base)
            }
        }
    }
    return event
}

func commandTypeText(pid: pid_t, windowId: UInt32, text: String, delivery: DeliveryMode = .background) throws -> [String: Any] {
    let started = monoMs()
    let before = frontmostInfo()
    let units = Array(text.utf16)
    let chunkSize = 20
    var chunks = 0
    var postPath = "cg_post_to_pid"
    var focusWithoutRaiseApplied = false
    var frontmostDuring = before
    var microSession: MicroSliceSession? = nil
    var after: FrontmostInfo
    var focusRestored = true
    var focusSliceMs = 0.0

    if delivery == .microSlice {
        let session = try beginMicroSlice(pid: pid, windowId: windowId)
        microSession = session
        frontmostDuring = session.frontmostDuring
        let source = try makeGlobalEventSource()
        var offset = 0
        while offset < units.count {
            let end = min(offset + chunkSize, units.count)
            let chunk = Array(units[offset..<end])
            let down = try makeHIDKeyEvent(source: source, keyCode: 0, flags: [], keyDown: true, unicode: chunk)
            let up = try makeHIDKeyEvent(source: source, keyCode: 0, flags: [], keyDown: false, unicode: chunk)
            down.post(tap: .cghidEventTap)
            usleep(2_500)
            up.post(tap: .cghidEventTap)
            usleep(2_500)
            chunks += 1
            offset = end
        }
        postPath = "global_hid"
        usleep(40_000)
        let finished = finishMicroSlice(session)
        after = finished.frontmostAfter
        focusRestored = finished.focusRestored
        focusSliceMs = finished.focusSliceMs
    } else {
        if delivery == .focusWithoutRaise {
            let prepared = prepareFocusWithoutRaise(pid: pid, windowId: windowId, before: before)
            focusWithoutRaiseApplied = prepared.applied
            frontmostDuring = prepared.during
        }
        let source = try makeEventSource()
        var offset = 0
        while offset < units.count {
            let end = min(offset + chunkSize, units.count)
            let chunk = Array(units[offset..<end])
            let down = try makeKeyEvent(source: source, keyCode: 0, flags: [], keyDown: true, windowId: windowId)
            chunk.withUnsafeBufferPointer { buffer in
                if let base = buffer.baseAddress {
                    down.keyboardSetUnicodeString(stringLength: chunk.count, unicodeString: base)
                }
            }
            postPath = postEventToPid(down, pid: pid)
            chunks += 1
            offset = end
            usleep(2_000)
        }
        let up = try makeKeyEvent(source: source, keyCode: 0, flags: [], keyDown: false, windowId: windowId)
        _ = postEventToPid(up, pid: pid)
        usleep(1_500)
        after = frontmostInfo()
        if delivery == .focusWithoutRaise, before.pid != pid {
            focusRestored = restoreFrontmost(before, current: after, force: true, stableMs: 250)
            after = frontmostInfo()
        }
    }

    var result: [String: Any] = [
        "path": postPath,
        "postPath": postPath,
        "delivery": microSession != nil ? DeliveryMode.microSlice.rawValue : delivery.rawValue,
        "pid": Int(pid),
        "windowId": Int(windowId),
        "characters": text.count,
        "utf16Units": units.count,
        "chunks": chunks,
        "frontmostBefore": before.dictionary,
        "frontmostDuring": frontmostDuring.dictionary,
        "frontmostAfter": after.dictionary,
        "frontmostChanged": before.pid != after.pid,
        "focusRestored": focusRestored,
        "durationMs": monoMs() - started
    ]
    if let microSession {
        result.merge(microSliceFields(microSession, after: after, restored: focusRestored, focusSliceMs: focusSliceMs)) { _, new in new }
        result["path"] = postPath
        result["postPath"] = postPath
    }
    if delivery == .focusWithoutRaise {
        result["focusWithoutRaiseApplied"] = focusWithoutRaiseApplied
    }
    return result
}

// MARK: - Targeted key combo & scroll wheel

func commandPressKey(pid: pid_t, windowId: UInt32, key: String, delivery: DeliveryMode = .background) throws -> [String: Any] {
    let started = monoMs()
    let combo = try parseKeyCombo(key)
    let before = frontmostInfo()
    var postPath = "cg_post_to_pid"
    var focusWithoutRaiseApplied = false
    var frontmostDuring = before
    var microSession: MicroSliceSession? = nil
    var after: FrontmostInfo
    var focusRestored = true
    var focusSliceMs = 0.0

    if delivery == .microSlice {
        let session = try beginMicroSlice(pid: pid, windowId: windowId)
        microSession = session
        frontmostDuring = session.frontmostDuring
        let source = try makeGlobalEventSource()
        let down = try makeHIDKeyEvent(source: source, keyCode: combo.keyCode, flags: combo.flags, keyDown: true)
        let up = try makeHIDKeyEvent(source: source, keyCode: combo.keyCode, flags: combo.flags, keyDown: false)
        down.post(tap: .cghidEventTap)
        usleep(4_000)
        up.post(tap: .cghidEventTap)
        usleep(40_000)
        postPath = "global_hid"
        let finished = finishMicroSlice(session)
        after = finished.frontmostAfter
        focusRestored = finished.focusRestored
        focusSliceMs = finished.focusSliceMs
    } else {
        if delivery == .focusWithoutRaise {
            let prepared = prepareFocusWithoutRaise(pid: pid, windowId: windowId, before: before)
            focusWithoutRaiseApplied = prepared.applied
            frontmostDuring = prepared.during
        }
        let source = try makeEventSource()
        let down = try makeKeyEvent(source: source, keyCode: combo.keyCode, flags: combo.flags, keyDown: true, windowId: windowId)
        let up = try makeKeyEvent(source: source, keyCode: combo.keyCode, flags: combo.flags, keyDown: false, windowId: windowId)
        postPath = postEventToPid(down, pid: pid)
        usleep(4_000)
        _ = postEventToPid(up, pid: pid)
        usleep(1_500)
        after = frontmostInfo()
        if delivery == .focusWithoutRaise, before.pid != pid {
            focusRestored = restoreFrontmost(before, current: after, force: true, stableMs: 250)
            after = frontmostInfo()
        }
    }

    var result: [String: Any] = [
        "path": postPath,
        "postPath": postPath,
        "delivery": microSession != nil ? DeliveryMode.microSlice.rawValue : delivery.rawValue,
        "pid": Int(pid),
        "windowId": Int(windowId),
        "key": key,
        "keyCode": Int(combo.keyCode),
        "frontmostBefore": before.dictionary,
        "frontmostDuring": frontmostDuring.dictionary,
        "frontmostAfter": after.dictionary,
        "frontmostChanged": before.pid != after.pid,
        "focusRestored": focusRestored,
        "durationMs": monoMs() - started
    ]
    if let microSession {
        result.merge(microSliceFields(microSession, after: after, restored: focusRestored, focusSliceMs: focusSliceMs)) { _, new in new }
        result["path"] = postPath
        result["postPath"] = postPath
    }
    if delivery == .focusWithoutRaise {
        result["focusWithoutRaiseApplied"] = focusWithoutRaiseApplied
    }
    return result
}

func commandScroll(pid: pid_t, windowId: UInt32, x: Double, y: Double, dy: Int, dx: Int, unit: String, delivery: DeliveryMode = .background) throws -> [String: Any] {
    let started = monoMs()
    guard let bounds = cgWindowBounds(windowId: windowId) else {
        throw PError("window_not_found", "CoreGraphics window \(windowId) was not found; cannot translate window-local coordinates", exitCode: 6)
    }
    let normalizedUnit = unit.lowercased()
    let cgUnit: CGScrollEventUnit
    switch normalizedUnit {
    case "pixel", "pixels": cgUnit = .pixel
    case "line", "lines": cgUnit = .line
    default:
        throw PError("invalid_request", "--unit must be pixel or line", exitCode: 2)
    }
    let global = CGPoint(x: bounds.origin.x + CGFloat(x), y: bounds.origin.y + CGFloat(y))
    let before = frontmostInfo()
    var postPath = "cg_post_to_pid"
    var focusWithoutRaiseApplied = false
    var frontmostDuring = before
    var microSession: MicroSliceSession? = nil
    var after: FrontmostInfo
    var focusRestored = true
    var focusSliceMs = 0.0
    var cursorBefore: CGPoint? = nil
    var cursorRestored: Bool? = nil

    if delivery == .microSlice {
        let session = try beginMicroSlice(pid: pid, windowId: windowId)
        microSession = session
        frontmostDuring = session.frontmostDuring
        let source = try makeGlobalEventSource()
        guard let event = CGEvent(
            scrollWheelEvent2Source: source,
            units: cgUnit,
            wheelCount: 2,
            wheel1: Int32(clamping: dy),
            wheel2: Int32(clamping: dx),
            wheel3: 0
        ) else {
            throw PError("native_error", "failed to create scroll wheel CGEvent")
        }
        event.location = global
        let origin = cursorLocation()
        cursorBefore = origin
        warpCursor(global)
        usleep(microCursorSettleUs)
        event.post(tap: .cghidEventTap)
        usleep(microPostSettleUs)
        warpCursor(origin)
        usleep(10_000)
        cursorRestored = hypot(cursorLocation().x - origin.x, cursorLocation().y - origin.y) <= 2.0
        postPath = "global_hid"
        let finished = finishMicroSlice(session)
        after = finished.frontmostAfter
        focusRestored = finished.focusRestored
        focusSliceMs = finished.focusSliceMs
    } else {
        if delivery == .focusWithoutRaise {
            let prepared = prepareFocusWithoutRaise(pid: pid, windowId: windowId, before: before)
            focusWithoutRaiseApplied = prepared.applied
            frontmostDuring = prepared.during
        }
        let source = try makeEventSource()
        // macOS convention: wheel1 = vertical delta (dy), wheel2 = horizontal delta (dx).
        guard let event = CGEvent(
            scrollWheelEvent2Source: source,
            units: cgUnit,
            wheelCount: 2,
            wheel1: Int32(clamping: dy),
            wheel2: Int32(clamping: dx),
            wheel3: 0
        ) else {
            throw PError("native_error", "failed to create scroll wheel CGEvent")
        }
        event.location = global
        setWindowTargetFields(event, windowId: windowId)
        postPath = postEventToPid(event, pid: pid)
        usleep(2_000)
        after = frontmostInfo()
        if delivery == .focusWithoutRaise, before.pid != pid {
            focusRestored = restoreFrontmost(before, current: after, force: true, stableMs: 250)
            after = frontmostInfo()
        }
    }

    var result: [String: Any] = [
        "path": postPath,
        "postPath": postPath,
        "delivery": microSession != nil ? DeliveryMode.microSlice.rawValue : delivery.rawValue,
        "pid": Int(pid),
        "windowId": Int(windowId),
        "x": Double(global.x),
        "y": Double(global.y),
        "localX": x,
        "localY": y,
        "dy": dy,
        "dx": dx,
        "unit": normalizedUnit,
        "frontmostBefore": before.dictionary,
        "frontmostDuring": frontmostDuring.dictionary,
        "frontmostAfter": after.dictionary,
        "frontmostChanged": before.pid != after.pid,
        "focusRestored": focusRestored,
        "durationMs": monoMs() - started
    ]
    if let microSession {
        result.merge(microSliceFields(microSession, after: after, restored: focusRestored, focusSliceMs: focusSliceMs)) { _, new in new }
        result["path"] = postPath
        result["postPath"] = postPath
        if let cursorBefore {
            result["cursorBefore"] = ["x": Double(cursorBefore.x), "y": Double(cursorBefore.y)]
        }
        if let cursorRestored { result["cursorRestored"] = cursorRestored }
    }
    if delivery == .focusWithoutRaise {
        result["focusWithoutRaiseApplied"] = focusWithoutRaiseApplied
    }
    return result
}

// MARK: - Clipboard snapshot / restore

struct SavedPasteboardItem {
    let types: [NSPasteboard.PasteboardType]
    let data: [Data?]
}

struct ClipboardSnapshot {
    let items: [SavedPasteboardItem]
    let text: String?
    let changeCount: Int
}

func snapshotClipboard() -> ClipboardSnapshot {
    let pb = NSPasteboard.general
    let rawItems = pb.pasteboardItems ?? []
    var saved: [SavedPasteboardItem] = []
    for item in rawItems {
        var types: [NSPasteboard.PasteboardType] = []
        var data: [Data?] = []
        for type in item.types {
            types.append(type)
            data.append(item.data(forType: type))
        }
        saved.append(SavedPasteboardItem(types: types, data: data))
    }
    return ClipboardSnapshot(items: saved, text: pb.string(forType: .string), changeCount: pb.changeCount)
}

func clipboardMatches(_ snapshot: ClipboardSnapshot) -> Bool {
    let pb = NSPasteboard.general
    if pb.string(forType: .string) != snapshot.text { return false }
    let current = pb.pasteboardItems ?? []
    if current.count != snapshot.items.count { return false }
    for (i, item) in current.enumerated() where i < snapshot.items.count {
        let saved = snapshot.items[i]
        for (j, type) in saved.types.enumerated() where j < saved.data.count {
            if item.data(forType: type) != saved.data[j] { return false }
        }
    }
    return true
}

@discardableResult
func writeClipboardText(_ text: String) -> Bool {
    let pb = NSPasteboard.general
    pb.clearContents()
    return pb.setString(text, forType: .string)
}

@discardableResult
func restoreClipboard(_ snapshot: ClipboardSnapshot) -> Bool {
    let pb = NSPasteboard.general
    if pb.changeCount == snapshot.changeCount { return true }
    pb.clearContents()
    if !snapshot.items.isEmpty {
        var restored: [NSPasteboardItem] = []
        for saved in snapshot.items {
            let item = NSPasteboardItem()
            for (j, type) in saved.types.enumerated() where j < saved.data.count {
                if let data = saved.data[j] {
                    item.setData(data, forType: type)
                }
            }
            restored.append(item)
        }
        if !restored.isEmpty {
            pb.writeObjects(restored)
        }
    }
    return clipboardMatches(snapshot)
}

// MARK: - Human-first yield + focus restore

func waitForHumanIdle(humanIdleMs: Int, graceMs: Int = 3000) throws {
    if humanIdleMs <= 0 { return }
    let start = monoMs()
    let limit = Double(humanIdleMs + graceMs)
    while true {
        let idle = hidIdleMs()
        if idle >= Double(humanIdleMs) { return }
        let waited = monoMs() - start
        if waited >= limit {
            throw PError(
                "human_active",
                "Human input is active (idle \(Int(idle))ms < required \(humanIdleMs)ms after waiting \(Int(waited))ms); yielded to the human instead of stealing input.",
                exitCode: 9
            )
        }
        usleep(25_000)
    }
}

private func waitForFrontmost(pid: pid_t, timeoutMs: Double) -> FrontmostInfo {
    let deadline = monoMs() + timeoutMs
    while monoMs() < deadline {
        let info = frontmostInfo()
        if info.pid == pid { return info }
        usleep(10_000)
    }
    return frontmostInfo()
}

/// Best-effort SkyLight focus-without-raise. `_SLPSSetFrontProcessWithOptions`
/// can update the front process asynchronously and usually does not switch the
/// visible Space, so Electron/Qt windows still drop the event. We wait for the
/// change to surface (if any) and always force-restore afterwards so a delayed
/// activation never leaks past the call.
private func prepareFocusWithoutRaise(pid: pid_t, windowId: UInt32, before: FrontmostInfo) -> (applied: Bool, during: FrontmostInfo) {
    let applied = focusProcessWithoutRaise(pid: pid, windowId: windowId)
    guard applied, before.pid != pid else { return (applied, frontmostInfo()) }
    let during = waitForFrontmost(pid: pid, timeoutMs: 350)
    return (applied, during)
}

/// Restore the previous frontmost app. Uses `.activateAllWindows` (plain
/// `activate()` could briefly report success and then let the target bounce
/// back on another Space) and requires the restored app to stay frontmost for a
/// short stability window.
func restoreFrontmost(_ before: FrontmostInfo, current: FrontmostInfo, force: Bool = false, stableMs: Int = 120, timeoutMs: Double = 1800) -> Bool {
    if !force, before.pid == current.pid { return true }
    guard before.pid > 0, let app = NSRunningApplication(processIdentifier: before.pid) else { return false }
    let deadline = monoMs() + timeoutMs
    repeat {
        app.activate(options: [.activateAllWindows])
        let appearDeadline = min(deadline, monoMs() + 500)
        while monoMs() < appearDeadline {
            if frontmostInfo().pid == before.pid { break }
            usleep(10_000)
        }
        if frontmostInfo().pid == before.pid {
            usleep(UInt32(max(0, stableMs)) * 1000)
            if frontmostInfo().pid == before.pid { return true }
        }
        usleep(30_000)
    } while monoMs() < deadline
    return frontmostInfo().pid == before.pid
}

// MARK: - Atomic micro-slice actions

private struct PasteConsumptionObservation {
    let consumed: Bool
    let waitedMs: Double
    let source: String
    let observedValueLength: Int
}

/// Poll the focused AX element value until the target text appears. This is
/// the definitive signal that the target app has actually consumed Cmd+V and
/// it is safe to restore the user's original clipboard. Falls back to the
/// bounded settle timeout for apps that do not expose AX values (BaiduNetdisk,
/// Quark, etc.).
private func waitForMicroSlicePasteConsumption(
    pid: pid_t,
    text: String,
    maxMs: Double,
    priorValue: String?
) -> PasteConsumptionObservation {
    let started = monoMs()
    let probeNeedle = String(text.prefix(120))
    let prior = priorValue ?? ""
    var lastLength = 0
    while true {
        let value = focusedElementValue(pid: pid) ?? ""
        lastLength = value.count
        if !probeNeedle.isEmpty, value != prior, value.contains(probeNeedle) {
            return PasteConsumptionObservation(
                consumed: true,
                waitedMs: monoMs() - started,
                source: "ax_focused_value",
                observedValueLength: lastLength
            )
        }
        let elapsed = monoMs() - started
        if elapsed >= maxMs {
            return PasteConsumptionObservation(
                consumed: false,
                waitedMs: elapsed,
                source: "settle_timeout",
                observedValueLength: lastLength
            )
        }
        usleep(20_000)
    }
}

func commandAtomicMicroSlice(kind: String, args: ParsedArgs) throws -> [String: Any] {
    let pid = try args.requiredPid()
    let windowId = try args.requiredWindowId()
    let humanIdleMs = args.int("human-idle-ms") ?? 1500
    let dryRun = args.bool("dry-run")
    let requestedDelivery = try DeliveryMode.parse(args.raw("delivery"))
    let delivery: DeliveryMode = dryRun ? .background : requestedDelivery
    let sliceBudgetMs = args.double("slice-ms") ?? (dryRun ? 50.0 : 1500.0)
    if sliceBudgetMs < 0 {
        throw PError("invalid_request", "--slice-ms must be >= 0", exitCode: 2)
    }
    let explicitSettle = args.double("settle-ms")
    if let explicitSettle, explicitSettle < 0 || explicitSettle > 5000 {
        throw PError("invalid_request", "--settle-ms must be between 0 and 5000", exitCode: 2)
    }
    // Real paste/hotkey needs the target process time to consume the temporary
    // pasteboard before we restore it (Electron/Chromium read asynchronously).
    // Dry-run never posts input and keeps the historical 50ms budget.
    let settleMs = dryRun ? 0.0 : max(0.0, explicitSettle ?? 1000.0)

    var pasteText: String? = nil
    var combo: KeyCombo? = nil
    var comboString: String? = nil
    if kind == "atomic-paste" {
        guard let text = args.raw("text"), args.raw("text") != "true" else {
            throw PError("invalid_request", "missing required --text", exitCode: 2)
        }
        pasteText = text
    } else {
        let key = try args.requiredString("key")
        comboString = key
        combo = try parseKeyCombo(key)
    }

    // 1) Human-first yield: never race a human who is actively typing/mousing.
    let humanIdleBeforeMs = hidIdleMs()
    let waitStart = monoMs()
    try waitForHumanIdle(humanIdleMs: humanIdleMs)
    let waitedForHumanMs = monoMs() - waitStart

    // 2) Snapshot frontmost app + full pasteboard.
    let totalStarted = monoMs()
    let frontBefore = frontmostInfo()
    let clipBefore = snapshotClipboard()

    var microSession: MicroSliceSession? = nil
    var focusWithoutRaiseApplied = false
    var frontmostDuring = frontBefore
    if !dryRun {
        if delivery == .microSlice {
            let session = try beginMicroSlice(pid: pid, windowId: windowId)
            microSession = session
            frontmostDuring = session.frontmostDuring
        } else if delivery == .focusWithoutRaise {
            let prepared = prepareFocusWithoutRaise(pid: pid, windowId: windowId, before: frontBefore)
            focusWithoutRaiseApplied = prepared.applied
            frontmostDuring = prepared.during
        }
    }
    let priorFocusedValue = (!dryRun && delivery == .microSlice && kind == "atomic-paste") ? focusedElementValue(pid: pid) : nil
    let actionStart = monoMs()

    var postPath = "dry_run"
    var temporaryWriteVerified = false
    var clipboardTemporarilyOverwritten = false
    var pasteConsumption = "not_applicable"
    var pasteConsumeWaitMs = 0.0
    var pasteConsumedConfirmed = false

    if dryRun {
        // Exercise the exact save -> temporary write -> restore path without posting any input.
        let marker = "paradesk-dry-run-\(Int(epochMs()))-\(pid)-\(windowId)"
        _ = writeClipboardText(marker)
        clipboardTemporarilyOverwritten = true
        temporaryWriteVerified = NSPasteboard.general.string(forType: .string) == marker
    } else if let pasteText {
        _ = writeClipboardText(pasteText)
        clipboardTemporarilyOverwritten = true
        let source = delivery == .microSlice ? try makeGlobalEventSource() : try makeEventSource()
        let down = try makeKeyEvent(source: source, keyCode: keyCodeMap["v"]!, flags: .maskCommand, keyDown: true, windowId: windowId)
        let up = try makeKeyEvent(source: source, keyCode: keyCodeMap["v"]!, flags: .maskCommand, keyDown: false, windowId: windowId)
        if delivery == .microSlice {
            postPath = "global_hid"
            down.post(tap: .cghidEventTap)
            usleep(5_000)
            up.post(tap: .cghidEventTap)
        } else {
            postPath = postEventToPid(down, pid: pid)
            usleep(5_000)
            _ = postEventToPid(up, pid: pid)
        }
    } else if let combo {
        let source = delivery == .microSlice ? try makeGlobalEventSource() : try makeEventSource()
        let down = try makeKeyEvent(source: source, keyCode: combo.keyCode, flags: combo.flags, keyDown: true, windowId: windowId)
        let up = try makeKeyEvent(source: source, keyCode: combo.keyCode, flags: combo.flags, keyDown: false, windowId: windowId)
        if delivery == .microSlice {
            postPath = "global_hid"
            down.post(tap: .cghidEventTap)
            usleep(5_000)
            up.post(tap: .cghidEventTap)
        } else {
            postPath = postEventToPid(down, pid: pid)
            usleep(5_000)
            _ = postEventToPid(up, pid: pid)
        }
    }

    if !dryRun {
        if delivery == .microSlice, let text = pasteText, settleMs > 0 {
            // Electron/Chromium can read Cmd+V asynchronously well after 50ms
            // (and even after 300ms on Gemini with a rich image clipboard).
            // Do not restore the user's clipboard until the focused AX value
            // shows the pasted text, or until the bounded settle timeout.
            let observation = waitForMicroSlicePasteConsumption(
                pid: pid,
                text: text,
                maxMs: settleMs,
                priorValue: priorFocusedValue
            )
            pasteConsumption = observation.source
            pasteConsumeWaitMs = observation.waitedMs
            pasteConsumedConfirmed = observation.consumed
            if observation.consumed {
                // Give the app a short commit window after the value updates.
                usleep(30_000)
            }
        } else if settleMs > 0 {
            // Hold the critical window until the target has had time to consume
            // the temporary pasteboard.
            usleep(UInt32(settleMs * 1000))
        } else {
            let elapsed = monoMs() - actionStart
            let remaining = sliceBudgetMs - elapsed
            if remaining > 0 { usleep(UInt32(remaining * 1000)) }
        }
    }

    // 3) Restore clipboard immediately after input has settled.
    let clipboardRestored: Bool
    if clipboardTemporarilyOverwritten {
        clipboardRestored = restoreClipboard(clipBefore)
    } else {
        clipboardRestored = NSPasteboard.general.changeCount == clipBefore.changeCount ? true : restoreClipboard(clipBefore)
    }
    let clipboardTextMatches = NSPasteboard.general.string(forType: .string) == clipBefore.text
    let clipboardContentMatches = clipboardMatches(clipBefore)
    // `durationMs` is the input critical window (posting + settle + clipboard
    // restore), excluding the focus-activation slice overhead reported separately.
    let durationMs = monoMs() - actionStart

    // 4) Restore focus (micro-slice activation or explicit focus-without-raise).
    var frontAfter = frontmostInfo()
    var focusRestored = true
    var focusSliceMs = 0.0
    if let microSession {
        let finished = finishMicroSlice(microSession)
        frontAfter = finished.frontmostAfter
        focusRestored = finished.focusRestored
        focusSliceMs = finished.focusSliceMs
    } else {
        if frontAfter.pid != frontBefore.pid || (delivery == .focusWithoutRaise && frontBefore.pid != pid) {
            let force = delivery == .focusWithoutRaise && frontBefore.pid != pid
            focusRestored = restoreFrontmost(frontBefore, current: frontAfter, force: force, stableMs: force ? 250 : 120)
            frontAfter = frontmostInfo()
        }
        if delivery == .focusWithoutRaise {
            focusSliceMs = monoMs() - actionStart
        }
    }
    let totalDurationMs = monoMs() - totalStarted

    var result: [String: Any] = [
        "action": kind,
        "pid": Int(pid),
        "windowId": Int(windowId),
        "dryRun": dryRun,
        "delivery": microSession != nil ? DeliveryMode.microSlice.rawValue : (delivery == .focusWithoutRaise ? DeliveryMode.focusWithoutRaise.rawValue : DeliveryMode.background.rawValue),
        "deliveryRequested": requestedDelivery.rawValue,
        "humanIdleMsConfigured": humanIdleMs,
        "humanIdleBeforeMs": humanIdleBeforeMs,
        "humanIdleAfterWaitMs": hidIdleMs(),
        "waitedForHumanMs": waitedForHumanMs,
        "clipboardHadText": clipBefore.text != nil,
        "clipboardTemporarilyOverwritten": clipboardTemporarilyOverwritten,
        "clipboardRestored": clipboardRestored && clipboardTextMatches && clipboardContentMatches,
        "clipboardTextAfterRestoreMatches": clipboardTextMatches,
        "clipboardContentMatchesOriginal": clipboardContentMatches,
        "frontmostBefore": frontBefore.dictionary,
        "frontmostDuring": frontmostDuring.dictionary,
        "frontmostAfter": frontAfter.dictionary,
        "frontmostChanged": frontBefore.pid != frontAfter.pid,
        "focusActivated": frontBefore.pid != frontmostDuring.pid,
        "focusActivationWaitMs": microSession?.activationWaitMs ?? 0,
        "focusRestored": focusRestored,
        "focusSliceMs": focusSliceMs,
        "focusWithoutRaiseApplied": focusWithoutRaiseApplied,
        "settleMs": settleMs,
        "pasteConsumption": pasteConsumption,
        "pasteConsumeWaitMs": pasteConsumeWaitMs,
        "pasteConsumedConfirmed": pasteConsumedConfirmed,
        "postPath": postPath,
        "durationMs": durationMs,
        "totalDurationMs": totalDurationMs,
        "sliceBudgetMs": sliceBudgetMs,
        "sliceWithinBudget": durationMs <= sliceBudgetMs,
        "timestamp": epochMs()
    ]
    if dryRun {
        result["temporaryClipboardWriteVerified"] = temporaryWriteVerified
    }
    if let pasteText {
        result["textLength"] = pasteText.count
    }
    if let comboString {
        result["key"] = comboString
    }
    return result
}
