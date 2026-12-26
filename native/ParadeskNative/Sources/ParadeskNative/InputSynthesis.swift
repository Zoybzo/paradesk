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

func sendTargetedClick(pid: pid_t, windowId: UInt32, globalPoint: CGPoint, frontmostBefore: FrontmostInfo) throws -> [String: Any] {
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

    let after = frontmostInfo()
    return [
        "postPath": downPath,
        "downPath": downPath,
        "upPath": upPath,
        "pid": Int(pid),
        "windowId": Int(windowId),
        "x": Double(globalPoint.x),
        "y": Double(globalPoint.y),
        "frontmostBefore": frontmostBefore.dictionary,
        "frontmostAfter": after.dictionary,
        "frontmostChanged": beforePid(frontmostBefore) != after.pid
    ]
}

private func beforePid(_ info: FrontmostInfo) -> pid_t { info.pid }

func commandClickByCoordinates(pid: pid_t, windowId: UInt32, x: Double, y: Double) throws -> [String: Any] {
    let started = monoMs()
    guard let bounds = cgWindowBounds(windowId: windowId) else {
        throw PError("window_not_found", "CoreGraphics window \(windowId) was not found; cannot translate window-local coordinates", exitCode: 6)
    }
    let global = CGPoint(x: bounds.origin.x + CGFloat(x), y: bounds.origin.y + CGFloat(y))
    let before = frontmostInfo()
    var result = try sendTargetedClick(pid: pid, windowId: windowId, globalPoint: global, frontmostBefore: before)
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

func commandTypeText(pid: pid_t, windowId: UInt32, text: String) throws -> [String: Any] {
    let started = monoMs()
    let before = frontmostInfo()
    let source = try makeEventSource()
    let units = Array(text.utf16)
    let chunkSize = 20
    var chunks = 0
    var postPath = "cg_post_to_pid"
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
    let after = frontmostInfo()
    return [
        "path": postPath,
        "postPath": postPath,
        "pid": Int(pid),
        "windowId": Int(windowId),
        "characters": text.count,
        "utf16Units": units.count,
        "chunks": chunks,
        "frontmostBefore": before.dictionary,
        "frontmostAfter": after.dictionary,
        "frontmostChanged": before.pid != after.pid,
        "durationMs": monoMs() - started
    ]
}

// MARK: - Targeted key combo & scroll wheel

func commandPressKey(pid: pid_t, windowId: UInt32, key: String) throws -> [String: Any] {
    let started = monoMs()
    let combo = try parseKeyCombo(key)
    let before = frontmostInfo()
    let source = try makeEventSource()
    let down = try makeKeyEvent(source: source, keyCode: combo.keyCode, flags: combo.flags, keyDown: true, windowId: windowId)
    let up = try makeKeyEvent(source: source, keyCode: combo.keyCode, flags: combo.flags, keyDown: false, windowId: windowId)
    let postPath = postEventToPid(down, pid: pid)
    usleep(4_000)
    _ = postEventToPid(up, pid: pid)
    usleep(1_500)
    let after = frontmostInfo()
    return [
        "path": postPath,
        "postPath": postPath,
        "pid": Int(pid),
        "windowId": Int(windowId),
        "key": key,
        "keyCode": Int(combo.keyCode),
        "frontmostBefore": before.dictionary,
        "frontmostAfter": after.dictionary,
        "frontmostChanged": before.pid != after.pid,
        "durationMs": monoMs() - started
    ]
}

func commandScroll(pid: pid_t, windowId: UInt32, x: Double, y: Double, dy: Int, dx: Int, unit: String) throws -> [String: Any] {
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
    let postPath = postEventToPid(event, pid: pid)
    usleep(2_000)
    let after = frontmostInfo()
    return [
        "path": postPath,
        "postPath": postPath,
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
        "frontmostAfter": after.dictionary,
        "frontmostChanged": before.pid != after.pid,
        "durationMs": monoMs() - started
    ]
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

func restoreFrontmost(_ before: FrontmostInfo, current: FrontmostInfo) -> Bool {
    if before.pid == current.pid { return true }
    guard before.pid > 0, let app = NSRunningApplication(processIdentifier: before.pid) else { return false }
    app.activate()
    let deadline = monoMs() + 200
    while monoMs() < deadline {
        if frontmostInfo().pid == before.pid { return true }
        usleep(10_000)
    }
    return frontmostInfo().pid == before.pid
}

// MARK: - Atomic micro-slice actions

func commandAtomicMicroSlice(kind: String, args: ParsedArgs) throws -> [String: Any] {
    let pid = try args.requiredPid()
    let windowId = try args.requiredWindowId()
    let humanIdleMs = args.int("human-idle-ms") ?? 1500
    let dryRun = args.bool("dry-run")
    let sliceBudgetMs = args.double("slice-ms") ?? 50.0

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
    let frontBefore = frontmostInfo()
    let clipBefore = snapshotClipboard()
    let actionStart = monoMs()

    var postPath = "dry_run"
    var temporaryWriteVerified = false
    var clipboardTemporarilyOverwritten = false

    if dryRun {
        // Exercise the exact save -> temporary write -> restore path without posting any input.
        let marker = "paradesk-dry-run-\(Int(epochMs()))-\(pid)-\(windowId)"
        _ = writeClipboardText(marker)
        clipboardTemporarilyOverwritten = true
        temporaryWriteVerified = NSPasteboard.general.string(forType: .string) == marker
    } else if let pasteText {
        _ = writeClipboardText(pasteText)
        clipboardTemporarilyOverwritten = true
        let source = try makeEventSource()
        // Cmd+V targeted to the destination pid: never activates the app.
        let down = try makeKeyEvent(source: source, keyCode: keyCodeMap["v"]!, flags: .maskCommand, keyDown: true, windowId: windowId)
        let up = try makeKeyEvent(source: source, keyCode: keyCodeMap["v"]!, flags: .maskCommand, keyDown: false, windowId: windowId)
        postPath = postEventToPid(down, pid: pid)
        usleep(5_000)
        _ = postEventToPid(up, pid: pid)
    } else if let combo {
        let source = try makeEventSource()
        let down = try makeKeyEvent(source: source, keyCode: combo.keyCode, flags: combo.flags, keyDown: true, windowId: windowId)
        let up = try makeKeyEvent(source: source, keyCode: combo.keyCode, flags: combo.flags, keyDown: false, windowId: windowId)
        postPath = postEventToPid(down, pid: pid)
        usleep(5_000)
        _ = postEventToPid(up, pid: pid)
    }

    if !dryRun {
        // Hold the micro-slice open just long enough for the target process to read the pasteboard,
        // while keeping the total critical window at ~50ms (or --slice-ms).
        let elapsed = monoMs() - actionStart
        let remaining = sliceBudgetMs - elapsed
        if remaining > 0 { usleep(UInt32(remaining * 1000)) }
    }

    // 3) Immediately restore clipboard + frontmost app.
    let clipboardRestored: Bool
    if clipboardTemporarilyOverwritten {
        clipboardRestored = restoreClipboard(clipBefore)
    } else {
        // atomic-hotkey never touches the pasteboard; only restore if something else changed it.
        clipboardRestored = NSPasteboard.general.changeCount == clipBefore.changeCount ? true : restoreClipboard(clipBefore)
    }
    let clipboardTextMatches = NSPasteboard.general.string(forType: .string) == clipBefore.text
    let clipboardContentMatches = clipboardMatches(clipBefore)

    var frontAfter = frontmostInfo()
    let focusRestored: Bool
    if frontAfter.pid == frontBefore.pid {
        focusRestored = true
    } else {
        focusRestored = restoreFrontmost(frontBefore, current: frontAfter)
        frontAfter = frontmostInfo()
    }

    let durationMs = monoMs() - actionStart
    var result: [String: Any] = [
        "action": kind,
        "pid": Int(pid),
        "windowId": Int(windowId),
        "dryRun": dryRun,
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
        "frontmostAfter": frontAfter.dictionary,
        "focusRestored": focusRestored,
        "postPath": postPath,
        "durationMs": durationMs,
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
