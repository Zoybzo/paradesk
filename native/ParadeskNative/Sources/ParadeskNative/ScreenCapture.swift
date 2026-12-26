import Foundation
import CoreGraphics
import ImageIO
import UniformTypeIdentifiers
import ScreenCaptureKit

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

func withTimeout<T: Sendable>(
    seconds: Double,
    label: String,
    operation: @escaping @Sendable () async throws -> T
) async throws -> T {
    try await withThrowingTaskGroup(of: T.self) { group in
        group.addTask { try await operation() }
        group.addTask {
            try await Task.sleep(nanoseconds: UInt64(seconds * 1_000_000_000))
            throw PError("timeout", "\(label) timed out after \(Int(seconds))s", exitCode: 5)
        }
        guard let result = try await group.next() else {
            throw PError("timeout", "\(label) produced no result", exitCode: 5)
        }
        group.cancelAll()
        return result
    }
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

/// Capture a single window via ScreenCaptureKit without raising it or changing focus.
/// Works for occluded / off-screen windows through SCContentFilter(desktopIndependentWindow:).
func captureWindowImage(windowId: UInt32, format: String, quality: Double) async throws -> CapturedWindowImage {
    guard CGPreflightScreenCaptureAccess() else {
        throw PError(
            "permission_denied",
            "Screen Recording permission is not granted to this process. Enable it in System Settings > Privacy & Security > Screen & System Audio Recording.",
            exitCode: 3
        )
    }

    let normalizedFormat = (format == "jpeg" || format == "jpg") ? "jpeg" : "png"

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
