import AppKit
import Foundation

/// A harmless sandbox AppKit test window used by verify:e2e-interactive.
/// It runs as an accessory app, stays behind other windows, never activates,
/// and mirrors its UI state to a JSON file so external tests can verify that
/// background events really reached the controls.

@MainActor
final class TestModel {
    let title: String
    let statePath: String
    let pid = Int(getpid())
    var windowId = 0
    var text = ""
    var clicks = 0
    var scrollY = 0
    var lastKey = ""

    init(title: String, statePath: String) {
        self.title = title
        self.statePath = statePath
    }

    func writeState() {
        let payload: [String: Any] = [
            "pid": pid,
            "windowId": windowId,
            "title": title,
            "text": text,
            "clicks": clicks,
            "scrollY": scrollY,
            "lastKey": lastKey
        ]
        guard let data = try? JSONSerialization.data(withJSONObject: payload, options: [.sortedKeys]) else { return }
        let url = URL(fileURLWithPath: statePath)
        try? FileManager.default.createDirectory(at: url.deletingLastPathComponent(), withIntermediateDirectories: true)
        try? data.write(to: url, options: .atomic)
    }
}

final class TestWindow: NSWindow {
    var model: TestModel?

    override func sendEvent(_ event: NSEvent) {
        if event.type == .keyDown {
            model?.recordKey(event)
        }
        if event.type == .scrollWheel {
            model?.recordScroll(event)
        }
        super.sendEvent(event)
    }
}

extension TestModel {
    func recordKey(_ event: NSEvent) {
        var key: String
        switch event.keyCode {
        case 36: key = "enter"
        case 48: key = "tab"
        case 49: key = "space"
        case 51: key = "backspace"
        case 53: key = "escape"
        case 123: key = "left"
        case 124: key = "right"
        case 125: key = "down"
        case 126: key = "up"
        default:
            if let chars = event.charactersIgnoringModifiers, !chars.isEmpty {
                key = chars.lowercased()
            } else {
                key = "keycode-\(event.keyCode)"
            }
        }
        let flags = event.modifierFlags
        if flags.contains(.command) { key = "cmd+" + key }
        if flags.contains(.control) { key = "ctrl+" + key }
        if flags.contains(.option) { key = "alt+" + key }
        if flags.contains(.shift) { key = "shift+" + key }
        lastKey = key
        writeState()
    }

    func recordScroll(_ event: NSEvent) {
        let delta = Int(abs(event.scrollingDeltaY).rounded())
        if delta > 0 {
            scrollY += delta
        } else {
            scrollY += 1
        }
        writeState()
    }
}

@MainActor
final class TestAppDelegate: NSObject, NSApplicationDelegate, NSTextFieldDelegate {
    var model: TestModel!
    var window: TestWindow!
    var inputField: NSTextField!
    var clicksLabel: NSTextField!
    var clicksButton: NSButton!
    var pollTimer: Timer?

    func applicationDidFinishLaunching(_ notification: Notification) {
        NSApp.setActivationPolicy(.accessory)

        let argv = Array(CommandLine.arguments.dropFirst())
        func flag(_ name: String, default def: String) -> String {
            if let idx = argv.firstIndex(of: name), idx + 1 < argv.count {
                return argv[idx + 1]
            }
            return def
        }
        let title = flag("--title", default: "Paradesk Test Window")
        let statePath = flag("--state-file", default: NSTemporaryDirectory() + "paradesk-test-window-state.json")
        let cgX = CGFloat(Double(flag("--x", default: "120")) ?? 120)
        let cgY = CGFloat(Double(flag("--y", default: "120")) ?? 120)

        model = TestModel(title: title, statePath: statePath)

        let width: CGFloat = 460
        let height: CGFloat = 380
        let screenHeight = NSScreen.main?.frame.height ?? 900
        // --x/--y are specified in CoreGraphics top-left screen coordinates.
        let appKitOrigin = NSPoint(x: cgX, y: screenHeight - cgY - height)

        let win = TestWindow(
            contentRect: NSRect(x: appKitOrigin.x, y: appKitOrigin.y, width: width, height: height),
            styleMask: [.titled, .closable],
            backing: .buffered,
            defer: false
        )
        win.title = title
        win.isReleasedWhenClosed = false
        win.model = model
        self.window = win

        let content = NSView(frame: NSRect(x: 0, y: 0, width: width, height: height))
        content.wantsLayer = true
        win.contentView = content

        let input = NSTextField(frame: NSRect(x: 20, y: 325, width: 420, height: 28))
        input.stringValue = ""
        input.placeholderString = "Type here"
        input.isEditable = true
        input.isSelectable = true
        input.bezelStyle = .roundedBezel
        input.delegate = self
        input.setAccessibilityIdentifier("input-field")
        input.identifier = NSUserInterfaceItemIdentifier("input-field")
        content.addSubview(input)
        self.inputField = input

        let button = NSButton(title: "Increment", target: self, action: #selector(incrementClicked(_:)))
        button.frame = NSRect(x: 20, y: 275, width: 140, height: 34)
        button.bezelStyle = .rounded
        button.setAccessibilityIdentifier("increment-button")
        button.identifier = NSUserInterfaceItemIdentifier("increment-button")
        content.addSubview(button)
        self.clicksButton = button

        let label = NSTextField(labelWithString: "Clicks: 0")
        label.frame = NSRect(x: 180, y: 280, width: 260, height: 24)
        label.setAccessibilityIdentifier("clicks-label")
        label.identifier = NSUserInterfaceItemIdentifier("clicks-label")
        content.addSubview(label)
        self.clicksLabel = label

        let scroll = NSScrollView(frame: NSRect(x: 20, y: 20, width: 420, height: 230))
        scroll.hasVerticalScroller = true
        scroll.autohidesScrollers = false
        scroll.borderType = .bezelBorder
        let logView = NSTextView(frame: NSRect(x: 0, y: 0, width: 400, height: 1200))
        logView.isEditable = false
        logView.string = (1...80).map { "Row \($0): background sandbox scroll content" }.joined(separator: "\n")
        logView.setAccessibilityIdentifier("log-view")
        scroll.documentView = logView
        content.addSubview(scroll)

        // Order the window to the back without ever activating this app.
        // If the macOS session is locked, background windows are omitted from
        // the Accessibility tree (even for trusted callers). An unlocked screen
        // never takes this path; when locked and explicitly requested by the
        // E2E harness, raise only the window level (never activate the app) so
        // the sandbox window remains AX-readable while loginwindow stays
        // frontmost.
        let lockRequested = argv.contains("--elevate-when-locked")
        var elevatedForLock = false
        if lockRequested, let session = CGSessionCopyCurrentDictionary() as? [String: Any],
           let locked = session["CGSSessionScreenIsLocked"] as? Bool, locked {
            win.level = NSWindow.Level(rawValue: Int(CGShieldingWindowLevel()) + 1)
            win.orderFrontRegardless()
            elevatedForLock = true
        } else {
            win.orderBack(nil)
        }
        win.makeKey()
        if elevatedForLock {
            FileHandle.standardError.write(Data("paradesk-test-window: session locked; elevated window level without activation\n".utf8))
        }
        model.windowId = win.windowNumber
        model.writeState()

        // Local monitor ensures key events routed to the app are recorded even
        // when AppKit would otherwise drop them for a non-active app.
        NSEvent.addLocalMonitorForEvents(matching: [.keyDown]) { [weak self] event in
            self?.model.recordKey(event)
            return event
        }
        NSEvent.addLocalMonitorForEvents(matching: [.scrollWheel]) { [weak self] event in
            self?.model.recordScroll(event)
            return event
        }

        // AX set-value can update NSTextField.stringValue without a delegate callback;
        // poll the control's value so the external state file always reflects the UI.
        let timer = Timer.scheduledTimer(withTimeInterval: 0.1, repeats: true) { [weak self] _ in
            Task { @MainActor in
                guard let self else { return }
                if self.model.windowId != self.window.windowNumber {
                    self.model.windowId = self.window.windowNumber
                    self.model.writeState()
                }
                if self.inputField.stringValue != self.model.text {
                    self.model.text = self.inputField.stringValue
                    self.model.writeState()
                }
                let expectedLabel = "Clicks: \(self.model.clicks)"
                if self.clicksLabel.stringValue != expectedLabel {
                    self.clicksLabel.stringValue = expectedLabel
                }
            }
        }
        RunLoop.main.add(timer, forMode: .common)
        self.pollTimer = timer
    }

    func controlTextDidChange(_ obj: Notification) {
        guard let field = obj.object as? NSTextField else { return }
        model.text = field.stringValue
        model.writeState()
    }

    @objc func incrementClicked(_ sender: Any?) {
        model.clicks += 1
        clicksLabel.stringValue = "Clicks: \(model.clicks)"
        // Confirm the accessible label is updated and persisted.
        model.text = inputField.stringValue
        model.writeState()
    }

    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool {
        false
    }
}

@main
struct ParadeskTestWindowMain {
    @MainActor
    static func main() {
        let app = NSApplication.shared
        let delegate = TestAppDelegate()
        app.delegate = delegate
        app.run()
    }
}
