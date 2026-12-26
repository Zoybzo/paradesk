import Foundation
import CoreGraphics
import ImageIO
import UniformTypeIdentifiers
import ScreenCaptureKit
import Darwin

struct CapturedWindowImage: Sendable {
    let data: Data
    let pixelWidth: Int
    let pixelHeight: Int
    let format: String
    let appName: String?
    let bundleId: String?
    let title: String?
    let pid: Int
}

/// Resumes a checked continuation at most once from whichever of the operation or the
/// timeout wins the race. Using a task group here would deadlock when the underlying
/// ScreenCaptureKit call never invokes its completion handler; an unstructured race
/// lets the timeout return a structured error and exit the CLI process instead of hanging.
private final class SingleResumeBox<T: Sendable>: @unchecked Sendable {
    private let lock = NSLock()
    private var continuation: CheckedContinuation<T, Error>?
    private var timer: DispatchSourceTimer?

    init(_ continuation: CheckedContinuation<T, Error>) {
        self.continuation = continuation
    }

    func attach(timer: DispatchSourceTimer) {
        lock.lock()
        if continuation == nil {
            lock.unlock()
            timer.cancel()
            return
        }
        self.timer = timer
        lock.unlock()
    }

    func resume(_ result: Result<T, Error>) {
        lock.lock()
        let pending = continuation
        let activeTimer = timer
        continuation = nil
        timer = nil
        lock.unlock()
        activeTimer?.cancel()
        pending?.resume(with: result)
    }
}

func withTimeout<T: Sendable>(
    seconds: Double,
    label: String,
    operation: @escaping @Sendable () async throws -> T
) async throws -> T {
    try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<T, Error>) in
        let box = SingleResumeBox(continuation)
        let timer = DispatchSource.makeTimerSource(queue: .global(qos: .utility))
        timer.schedule(deadline: .now() + max(0.001, seconds))
        timer.setEventHandler {
            box.resume(.failure(PError("timeout", "\(label) timed out after \(Int(seconds))s", exitCode: 5)))
        }
        box.attach(timer: timer)
        timer.resume()
        Task {
            do {
                let value = try await operation()
                box.resume(.success(value))
            } catch {
                box.resume(.failure(error))
            }
        }
    }
}

/// Cross-process advisory lock around ScreenCaptureKit capture.
///
/// macOS 26 (Tahoe) has a system bug where two live processes with the same code identity
/// calling SCScreenshotManager.captureImage leave Swift continuations leaked forever
/// ("SWIFT TASK CONTINUATION MISUSE"). The hang also happens if the first process has
/// merely finished capturing but is still alive while the second starts capturing.
/// paradesk-native is a one-shot CLI, so we acquire LOCK_EX before touching
/// ScreenCaptureKit and intentionally keep the descriptor open until process exit;
/// the kernel releases the flock only after the previous capture process is fully gone.
/// Serializing the capture critical section avoids the deadlock; callers can still issue
/// concurrent requests, and every non-ScreenCaptureKit action (AX tree, window listing,
/// Chrome CDP, input) remains fully parallel.
private func acquireScreenCaptureLockUntilProcessExit() throws {
    let lockURL = FileManager.default.temporaryDirectory.appendingPathComponent("paradesk-screencapture.lock")
    let fd = open(lockURL.path, O_CREAT | O_RDWR, 0o600)
    if fd < 0 {
        throw PError("io_error", "failed to open ScreenCaptureKit lock file \(lockURL.path): errno \(errno)")
    }
    while flock(fd, LOCK_EX) != 0 {
        if errno == EINTR { continue }
        let code = errno
        close(fd)
        throw PError("io_error", "failed to acquire ScreenCaptureKit lock: errno \(code)")
    }
    // Intentionally no unlock/close: the lock is held for the remainder of this CLI process.
    // (The descriptor is closed by the kernel at process termination.)
}

private func encodeImage(_ image: CGImage, format: String, quality: Double) throws -> Data {
    let isJpeg = format == "jpeg" || format == "jpg"
    let uti: CFString = isJpeg
        ? (UTType.jpeg.identifier as CFString)
        : (UTType.png.identifier as CFString)
    let out = NSMutableData()
    guard let dest = CGImageDestinationCreateWithData(out as CFMutableData, uti, 1, nil) else {
        throw PError("native_error", "failed to create image destination for \(format)")
    }
    var properties: [CFString: Any] = [:]
    if isJpeg {
        properties[kCGImageDestinationLossyCompressionQuality] = max(0.1, min(1.0, quality))
    }
    CGImageDestinationAddImage(dest, image, properties as CFDictionary)
    guard CGImageDestinationFinalize(dest) else {
        throw PError("native_error", "failed to encode \(format) image data")
    }
    return out as Data
}

/// Serializes ScreenCaptureKit work inside the long-lived `serve` process so two
/// concurrent captures never share the same macOS 26 capture critical section.
actor ScreenCaptureGate {
    func capture(windowId: UInt32, format: String, quality: Double) async throws -> CapturedWindowImage {
        try await captureWindowImage(windowId: windowId, format: format, quality: quality, crossProcessLock: false)
    }
}

let screenCaptureGate = ScreenCaptureGate()

/// Capture a single window via ScreenCaptureKit without raising it or changing focus.
/// Works for occluded / off-screen windows through SCContentFilter(desktopIndependentWindow:).
func captureWindowImage(windowId: UInt32, format: String, quality: Double, crossProcessLock: Bool = true) async throws -> CapturedWindowImage {
    guard CGPreflightScreenCaptureAccess() else {
        throw PError(
            "permission_denied",
            "Screen Recording permission is not granted to this process. Enable it in System Settings > Privacy & Security > Screen & System Audio Recording.",
            exitCode: 3
        )
    }

    let normalizedFormat = (format == "jpeg" || format == "jpg") ? "jpeg" : "png"

    if crossProcessLock {
        try acquireScreenCaptureLockUntilProcessExit()
    }
    return try await withTimeout(seconds: 12, label: "ScreenCaptureKit window \(windowId)") {
        let content: SCShareableContent
        do {
            content = try await SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: false)
        } catch {
            throw mapNSErrorToPError(error)
        }

        guard let window = content.windows.first(where: { $0.windowID == windowId }) else {
            throw PError(
                "window_not_found",
                "ScreenCaptureKit did not return a shareable window with id \(windowId) (it may have closed or belong to a protected system UI).",
                exitCode: 6
            )
        }

        let filter = SCContentFilter(desktopIndependentWindow: window)
        let config = SCStreamConfiguration()
        let contentRect = filter.contentRect
        let scale = max(1.0, CGFloat(filter.pointPixelScale))
        let width = max(1, Int((contentRect.width * scale).rounded()))
        let height = max(1, Int((contentRect.height * scale).rounded()))
        config.width = width
        config.height = height
        config.showsCursor = false
        config.captureResolution = .best

        let image: CGImage
        do {
            image = try await SCScreenshotManager.captureImage(contentFilter: filter, configuration: config)
        } catch {
            throw mapNSErrorToPError(error)
        }

        let data = try encodeImage(image, format: normalizedFormat, quality: quality)
        return CapturedWindowImage(
            data: data,
            pixelWidth: image.width,
            pixelHeight: image.height,
            format: normalizedFormat,
            appName: window.owningApplication?.applicationName,
            bundleId: window.owningApplication?.bundleIdentifier,
            title: window.title,
            pid: Int(window.owningApplication?.processID ?? 0)
        )
    }
}
