import Foundation
import AppKit
import ApplicationServices
import CoreGraphics

let defaultTreeMaxDepth = 8
let defaultTreeMaxNodes = 400
let maxValueLength = 240

// MARK: - AX attribute helpers

func copyAXAttr(_ element: AXUIElement, _ attribute: String) -> CFTypeRef? {
    var value: CFTypeRef?
    let err = AXUIElementCopyAttributeValue(element, attribute as CFString, &value)
    return err == .success ? value : nil
}

func axString(_ element: AXUIElement, _ attribute: String) -> String? {
    guard let raw = copyAXAttr(element, attribute) else { return nil }
    if let s = raw as? String { return s }
    if let n = raw as? NSNumber { return n.stringValue }
    return nil
}

func axBool(_ element: AXUIElement, _ attribute: String) -> Bool? {
    guard let raw = copyAXAttr(element, attribute) else { return nil }
    if let n = raw as? NSNumber { return n.boolValue }
    if let b = raw as? Bool { return b }
    return nil
}

func axValueText(_ element: AXUIElement) -> String? {
    guard let raw = copyAXAttr(element, kAXValueAttribute) else { return nil }
    if let s = raw as? String { return truncate(s, maxLength: maxValueLength) }
    if let n = raw as? NSNumber { return n.stringValue }
    return nil
}

/// Read the focused element's AXValue directly from the application element.
/// This avoids a full tree walk and works even when the target app is in the
/// background (verified on Gemini.app). Used to confirm a micro-slice paste
/// was consumed before restoring the user's clipboard.
func focusedElementValue(pid: pid_t) -> String? {
    let app = AXUIElementCreateApplication(pid)
    guard let raw = copyAXAttr(app, kAXFocusedUIElementAttribute) else { return nil }
    let element = raw as! AXUIElement
    return axString(element, kAXValueAttribute)
}

func axActions(_ element: AXUIElement) -> [String] {
    var names: CFArray?
    let err = AXUIElementCopyActionNames(element, &names)
    guard err == .success, let arr = names as? [String] else { return [] }
    return arr
}

func axFrame(_ element: AXUIElement) -> [String: Double]? {
    guard let rawPos = copyAXAttr(element, kAXPositionAttribute),
          let rawSize = copyAXAttr(element, kAXSizeAttribute),
          CFGetTypeID(rawPos) == AXValueGetTypeID(),
          CFGetTypeID(rawSize) == AXValueGetTypeID() else { return nil }
    let posValue = unsafeDowncast(rawPos, to: AXValue.self)
    let sizeValue = unsafeDowncast(rawSize, to: AXValue.self)
    var point = CGPoint.zero
    var size = CGSize.zero
    guard AXValueGetValue(posValue, .cgPoint, &point), AXValueGetValue(sizeValue, .cgSize, &size) else { return nil }
    guard point.x.isFinite, point.y.isFinite, size.width.isFinite, size.height.isFinite else { return nil }
    return [
        "x": Double(point.x),
        "y": Double(point.y),
        "width": Double(size.width),
        "height": Double(size.height)
    ]
}

func axChildren(_ element: AXUIElement) -> [AXUIElement] {
    guard let raw = copyAXAttr(element, kAXChildrenAttribute) else { return [] }
    if let arr = raw as? [AXUIElement] { return arr }
    return []
}

func axWindows(_ app: AXUIElement) -> [AXUIElement] {
    guard let raw = copyAXAttr(app, kAXWindowsAttribute) else { return [] }
    if let arr = raw as? [AXUIElement] { return arr }
    return []
}

func axErrorDescription(_ err: AXError) -> String {
    switch err {
    case .success: return "success"
    case .failure: return "failure"
    case .illegalArgument: return "illegalArgument"
    case .invalidUIElement: return "invalidUIElement"
    case .invalidUIElementObserver: return "invalidUIElementObserver"
    case .cannotComplete: return "cannotComplete"
    case .attributeUnsupported: return "attributeUnsupported"
    case .actionUnsupported: return "actionUnsupported"
    case .notificationUnsupported: return "notificationUnsupported"
    case .notImplemented: return "notImplemented"
    case .notificationAlreadyRegistered: return "notificationAlreadyRegistered"
    case .notificationNotRegistered: return "notificationNotRegistered"
    case .apiDisabled: return "apiDisabled"
    case .noValue: return "noValue"
    case .parameterizedAttributeUnsupported: return "parameterizedAttributeUnsupported"
    case .notEnoughPrecision: return "notEnoughPrecision"
    @unknown default: return "AXError(\(err.rawValue))"
    }
}

func mapAXError(_ err: AXError, context: String) -> PError {
    if err == .apiDisabled || err == .notImplemented {
        return PError(
            "permission_denied",
            "Accessibility (AXUIElement) API is disabled for this process (\(axErrorDescription(err)) while \(context)). Grant Accessibility permission in System Settings > Privacy & Security > Accessibility.",
            exitCode: 3
        )
    }
    if err == .invalidUIElement || err == .invalidUIElementObserver {
        return PError("element_not_found", "Accessibility element became invalid while \(context) (\(axErrorDescription(err))). Re-read the tree and retry.", exitCode: 7)
    }
    return PError("ax_error", "Accessibility error while \(context): \(axErrorDescription(err)) (code \(err.rawValue))")
}

func requireAccessibility() throws {
    guard AXIsProcessTrusted() else {
        throw PError(
            "permission_denied",
            "Accessibility permission is not granted to this process. Enable it in System Settings > Privacy & Security > Accessibility.",
            exitCode: 3
        )
    }
}

// MARK: - Tree traversal

struct AXTreeCollection {
    let nodes: [[String: Any]]
    let elements: [AXUIElement]
    let visited: Int
    let truncated: Bool
    let matched: Int
    let windowId: UInt32?
    /// True when traversal started from one or more AXWindow roots rather than
    /// the AXApplication fallback (which exposes only app/menu bar nodes).
    let hasWindowRoot: Bool
    var manualAxAttempted: Bool = false
    var manualAxImproved: Bool = false
    var nodesBeforeManualAx: Int = 0
}

/// Ask Electron / Chromium based apps to build their full accessibility tree.
/// Setting these attributes is best-effort: apps that do not support them simply
/// return an AX error and we keep whatever tree is already available.
@discardableResult
func enableManualAccessibilityIfNeeded(pid: pid_t, appElement: AXUIElement? = nil) -> Bool {
    let app = appElement ?? AXUIElementCreateApplication(pid)
    let manualErr = AXUIElementSetAttributeValue(app, "AXManualAccessibility" as CFString, kCFBooleanTrue)
    let enhancedErr = AXUIElementSetAttributeValue(app, "AXEnhancedUserInterface" as CFString, kCFBooleanTrue)
    return manualErr == .success || enhancedErr == .success
}

private func axWindowNumber(_ window: AXUIElement) -> UInt32? {
    guard let raw = copyAXAttr(window, "AXWindowNumber") else { return nil }
    if let n = raw as? NSNumber { return n.uint32Value }
    return nil
}

private func axFrameMatchesCGWindow(_ window: AXUIElement, cgBounds: CGRect) -> Bool {
    guard let frame = axFrame(window),
          let fx = frame["x"], let fy = frame["y"],
          let fw = frame["width"], let fh = frame["height"] else { return false }
    let tolerance = 4.0
    return abs(fx - Double(cgBounds.origin.x)) <= tolerance
        && abs(fy - Double(cgBounds.origin.y)) <= tolerance
        && abs(fw - Double(cgBounds.width)) <= tolerance
        && abs(fh - Double(cgBounds.height)) <= tolerance
}

private func resolveAXWindow(app: AXUIElement, windowId: UInt32) throws -> AXUIElement {
    let windows = axWindows(app)
    if let exact = windows.first(where: { axWindowNumber($0) == windowId }) {
        return exact
    }
    if let cgBounds = cgWindowBounds(windowId: windowId),
       let matched = windows.first(where: { axFrameMatchesCGWindow($0, cgBounds: cgBounds) }) {
        return matched
    }
    if windows.count == 1 {
        return windows[0]
    }
    throw PError(
        "window_not_found",
        "Could not map CoreGraphics window \(windowId) to an Accessibility window for pid \(appProcessId(app)); \(windows.count) AX windows available.",
        exitCode: 6
    )
}

private func appProcessId(_ app: AXUIElement) -> pid_t {
    var pid: pid_t = 0
    AXUIElementGetPid(app, &pid)
    return pid
}

private struct TraversalState {
    var nodes: [[String: Any]] = []
    var elements: [AXUIElement] = []
    var visited = 0
    var truncated = false
    let maxDepth: Int
    let maxNodes: Int
    let query: String?
}

private func matchesQuery(role: String, subrole: String?, title: String?, value: String?, description: String?, identifier: String?, query: String) -> Bool {
    let fields = [role, subrole ?? "", title ?? "", value ?? "", description ?? "", identifier ?? ""]
    for field in fields where field.lowercased().contains(query) {
        return true
    }
    return false
}

private func walkAX(_ element: AXUIElement, parentIndex: Int?, depth: Int, state: inout TraversalState) {
    if state.visited >= state.maxNodes {
        state.truncated = true
        return
    }
    let index = state.elements.count
    state.elements.append(element)
    state.visited += 1

    let role = axString(element, kAXRoleAttribute) ?? "AXUnknown"
    let subrole = axString(element, kAXSubroleAttribute)
    let title = axString(element, kAXTitleAttribute)
    let value = axValueText(element)
    let description = axString(element, kAXDescriptionAttribute)
    let identifier = axString(element, kAXIdentifierAttribute)
    let actions = axActions(element)

    let include: Bool
    if let query = state.query, !query.isEmpty {
        include = matchesQuery(role: role, subrole: subrole, title: title, value: value, description: description, identifier: identifier, query: query)
    } else {
        include = true
    }

    if include {
        var node: [String: Any] = [
            "index": index,
            "parentIndex": parentIndex.map { $0 as Any } ?? NSNull(),
            "depth": depth,
            "role": role,
            "actions": actions
        ]
        if let subrole { node["subrole"] = subrole }
        if let title, !title.isEmpty { node["title"] = truncate(title, maxLength: maxValueLength) }
        if let value { node["value"] = value }
        if let description, !description.isEmpty { node["description"] = truncate(description, maxLength: maxValueLength) }
        if let identifier, !identifier.isEmpty { node["identifier"] = identifier }
        if let frame = axFrame(element) { node["frame"] = frame }
        if let enabled = axBool(element, kAXEnabledAttribute) { node["enabled"] = enabled }
        if let focused = axBool(element, kAXFocusedAttribute) { node["focused"] = focused }
        state.nodes.append(node)
    }

    if depth >= state.maxDepth { return }
    let children = axChildren(element)
    if children.isEmpty { return }
    if state.visited + children.count > state.maxNodes {
        // Traverse what fits, but remember truncation.
        state.truncated = true
    }
    for child in children {
        if state.visited >= state.maxNodes {
            state.truncated = true
            break
        }
        // Guard against self-referential AX fallbacks (for example while the
        // macOS session is locked, where an app can report itself as its own
        // child indefinitely). Without this the walk fills maxNodes with the
        // same AXApplication element repeated and falsely looks readable.
        if state.elements.contains(where: { CFEqual($0, child) }) { continue }
        walkAX(child, parentIndex: index, depth: depth + 1, state: &state)
    }
}

private func collectAXPass(pid: pid_t, app: AXUIElement, windowId: UInt32?, maxDepth: Int, maxNodes: Int, query: String?) throws -> AXTreeCollection {
    var roots: [AXUIElement] = []
    var resolvedWindowId: UInt32? = windowId

    if let windowId {
        let window = try resolveAXWindow(app: app, windowId: windowId)
        roots = [window]
    } else {
        let windows = axWindows(app)
        if !windows.isEmpty {
            roots = windows
        } else {
            roots = [app]
        }
    }

    var state = TraversalState(maxDepth: max(0, maxDepth), maxNodes: max(1, maxNodes), query: query)
    for root in roots {
        if state.visited >= state.maxNodes {
            state.truncated = true
            break
        }
        walkAX(root, parentIndex: nil, depth: 0, state: &state)
    }
    if windowId == nil, roots.count == 1 {
        // App element fallback has no single CG window id.
        resolvedWindowId = nil
    }
    let hasWindowRoot = roots.contains { (axString($0, kAXRoleAttribute) ?? "") == "AXWindow" }
    return AXTreeCollection(
        nodes: state.nodes,
        elements: state.elements,
        visited: state.visited,
        truncated: state.truncated,
        matched: state.nodes.count,
        windowId: resolvedWindowId,
        hasWindowRoot: hasWindowRoot
    )
}

func collectAXTree(pid: pid_t, windowId: UInt32?, maxDepth: Int, maxNodes: Int, query: String?, manualAX: Bool = true) throws -> AXTreeCollection {
    try requireAccessibility()
    let app = AXUIElementCreateApplication(pid)

    if !manualAX {
        return try collectAXPass(pid: pid, app: app, windowId: windowId, maxDepth: maxDepth, maxNodes: maxNodes, query: query)
    }

    // First read without touching anything. Electron / Chromium shells often
    // expose an almost empty tree until manual accessibility is requested.
    var first: AXTreeCollection?
    var firstError: Error?
    do {
        first = try collectAXPass(pid: pid, app: app, windowId: windowId, maxDepth: maxDepth, maxNodes: maxNodes, query: query)
    } catch {
        firstError = error
    }
    let nodesBefore = first?.visited ?? 0
    // Only skip the manual unlock when we already have a real AXWindow tree.
    // An application-level fallback that merely exposes menu bar nodes (>2)
    // still deserves one unlock attempt, as Electron/Chromium shells can hide
    // their window subtree until AXManualAccessibility/AXEnhancedUserInterface
    // is requested.
    if let first, first.visited > 2, first.hasWindowRoot {
        return first
    }

    enableManualAccessibilityIfNeeded(pid: pid, appElement: app)
    usleep(80_000)
    do {
        var second = try collectAXPass(pid: pid, app: app, windowId: windowId, maxDepth: maxDepth, maxNodes: maxNodes, query: query)
        second.manualAxAttempted = true
        second.nodesBeforeManualAx = nodesBefore
        second.manualAxImproved = second.visited > nodesBefore
            || (second.hasWindowRoot && !(first?.hasWindowRoot ?? false))
            || (first == nil && second.visited > 0)
        return second
    } catch {
        if let first { return first }
        throw firstError ?? error
    }
}

func commandTree(pid: pid_t, windowId: UInt32?, maxDepth: Int?, maxNodes: Int?, query: String?, noManualAx: Bool = false) throws -> [String: Any] {
    let started = monoMs()
    let depth = maxDepth ?? defaultTreeMaxDepth
    let nodesLimit = maxNodes ?? defaultTreeMaxNodes
    let collected = try collectAXTree(pid: pid, windowId: windowId, maxDepth: depth, maxNodes: nodesLimit, query: query, manualAX: !noManualAx)
    let app = NSRunningApplication(processIdentifier: pid)
    return [
        "pid": Int(pid),
        "windowId": collected.windowId.map { Int($0) } ?? NSNull(),
        "appName": app?.localizedName ?? NSNull(),
        "bundleId": app?.bundleIdentifier ?? NSNull(),
        "nodes": collected.nodes,
        "visited": collected.visited,
        "truncated": collected.truncated,
        "matched": collected.matched,
        "maxDepth": depth,
        "maxNodes": nodesLimit,
        "manualAxAttempted": collected.manualAxAttempted,
        "manualAxImproved": collected.manualAxImproved,
        "nodesBeforeManualAx": collected.nodesBeforeManualAx,
        "durationMs": monoMs() - started
    ]
}

// MARK: - Semantics actions

// AXPress/set-value used to always collect the default 400-node prefix, which
// made deep controls (e.g. Gemini's textarea at index 420) unreachable. Grow
// the traversal on demand while keeping the default tree command compact.
private let indexedTreeHardCap = 20_000

private func collectAXTreeForIndex(pid: pid_t, windowId: UInt32, index: Int) throws -> AXTreeCollection {
    var limit = max(defaultTreeMaxNodes, max(1, index + 1))
    while true {
        let capped = min(limit, indexedTreeHardCap)
        let collected = try collectAXTree(pid: pid, windowId: windowId, maxDepth: defaultTreeMaxDepth, maxNodes: capped, query: nil)
        if index < collected.elements.count || !collected.truncated || capped >= indexedTreeHardCap {
            return collected
        }
        limit = min(indexedTreeHardCap, capped * 2)
    }
}

func commandSetValue(pid: pid_t, windowId: UInt32, index: Int, value: String) throws -> [String: Any] {
    let started = monoMs()
    let collected = try collectAXTreeForIndex(pid: pid, windowId: windowId, index: index)
    guard index >= 0, index < collected.elements.count else {
        throw PError("invalid_request", "index \(index) out of range: tree traversal visited \(collected.elements.count) elements", exitCode: 2)
    }
    let element = collected.elements[index]
    let role = axString(element, kAXRoleAttribute) ?? "AXUnknown"
    let before = frontmostInfo()
    var err = AXUIElementSetAttributeValue(element, kAXValueAttribute as CFString, value as CFString)
    var focusedFirst = false
    if err != .success {
        // Some text controls only accept AXValue while focused; try focusing once and retry.
        let focusErr = AXUIElementSetAttributeValue(element, kAXFocusedAttribute as CFString, kCFBooleanTrue)
        if focusErr == .success {
            focusedFirst = true
            err = AXUIElementSetAttributeValue(element, kAXValueAttribute as CFString, value as CFString)
        }
    }
    guard err == .success else {
        throw mapAXError(err, context: "setting AXValue on index \(index) (\(role))")
    }
    let after = frontmostInfo()
    let readBack = axValueText(element)
    return [
        "path": "ax_set_value",
        "delivery": "background",
        "pid": Int(pid),
        "windowId": Int(windowId),
        "index": index,
        "role": role,
        "valueLength": value.count,
        "focusedFirst": focusedFirst,
        "readBackMatches": readBack == truncate(value, maxLength: maxValueLength),
        "frontmostBefore": before.dictionary,
        "frontmostAfter": after.dictionary,
        "frontmostChanged": before.pid != after.pid,
        "durationMs": monoMs() - started
    ]
}

func commandClickByIndex(pid: pid_t, windowId: UInt32, index: Int, delivery: DeliveryMode = .background) throws -> [String: Any] {
    let started = monoMs()
    let collected = try collectAXTreeForIndex(pid: pid, windowId: windowId, index: index)
    guard index >= 0, index < collected.elements.count else {
        throw PError("invalid_request", "index \(index) out of range: tree traversal visited \(collected.elements.count) elements", exitCode: 2)
    }
    let element = collected.elements[index]
    let role = axString(element, kAXRoleAttribute) ?? "AXUnknown"
    let title = axString(element, kAXTitleAttribute)
    let before = frontmostInfo()
    let actions = axActions(element)
    var axPressError: String? = nil

    if actions.contains(kAXPressAction) {
        let err = AXUIElementPerformAction(element, kAXPressAction as CFString)
        if err == .success {
            let after = frontmostInfo()
            return [
                "path": "ax_press",
                "delivery": "background",
                "pid": Int(pid),
                "windowId": Int(windowId),
                "index": index,
                "role": role,
                "title": title ?? NSNull(),
                "actions": actions,
                "frontmostBefore": before.dictionary,
                "frontmostAfter": after.dictionary,
                "frontmostChanged": before.pid != after.pid,
                "durationMs": monoMs() - started
            ]
        }
        axPressError = axErrorDescription(err)
    }

    // Fallback: targeted click at the element's center via CGEvent window fields.
    guard let frame = axFrame(element),
          let fx = frame["x"], let fy = frame["y"],
          let fw = frame["width"], let fh = frame["height"],
          fw > 0, fh > 0 else {
        throw PError(
            "action_unsupported",
            "Element index \(index) (\(role)) does not support AXPress and has no usable frame for a coordinate fallback" + (axPressError.map { " (AXPress: \($0))" } ?? ""),
            exitCode: 8
        )
    }
    let center = CGPoint(x: fx + fw / 2.0, y: fy + fh / 2.0)
    let clickResult = try sendTargetedClick(pid: pid, windowId: windowId, globalPoint: center, frontmostBefore: before, delivery: delivery)
    var result = clickResult
    result["path"] = clickResult["postPath"] ?? "cg_post_to_pid"
    result["fallbackFrom"] = "ax_press_unavailable"
    result["axPressError"] = axPressError ?? "AXPress not in action list"
    result["index"] = index
    result["role"] = role
    result["title"] = title ?? NSNull()
    result["durationMs"] = monoMs() - started
    return result
}
