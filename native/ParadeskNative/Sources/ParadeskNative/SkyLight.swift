import Foundation
import CoreGraphics
import Darwin

/// Runtime probe for SkyLight private symbols. Never crashes if symbols are missing.
struct SkyLightProbe: Sendable {
    let frameworkLoaded: Bool
    let symbols: [String: Bool]

    var available: Bool { symbols["SLEventPostToPid"] == true }

    var dictionary: [String: Any] {
        [
            "frameworkLoaded": frameworkLoaded,
            "available": available,
            "symbols": symbols
        ]
    }
}

private let skyLightPath = "/System/Library/PrivateFrameworks/SkyLight.framework/SkyLight"
private let probedSymbols = [
    "SLEventPostToPid",
    "SLPSPostEventRecordTo",
    "_SLPSSetFrontProcessWithOptions"
]

private func openSkyLight() -> UnsafeMutableRawPointer? {
    dlopen(skyLightPath, RTLD_NOW | RTLD_GLOBAL)
}

func resolveSkyLightSymbol(_ name: String) -> UnsafeMutableRawPointer? {
    if let handle = openSkyLight(), let sym = dlsym(handle, name) {
        return sym
    }
    return dlsym(UnsafeMutableRawPointer(bitPattern: -2), name)
}

func probeSkyLight() -> SkyLightProbe {
    let handle = openSkyLight()
    var symbols: [String: Bool] = [:]
    for name in probedSymbols {
        symbols[name] = resolveSkyLightSymbol(name) != nil
    }
    return SkyLightProbe(frameworkLoaded: handle != nil, symbols: symbols)
}

typealias SLEventPostToPidFn = @convention(c) (pid_t, CGEvent?) -> Void

/// Post an event directly to a process, preferring SkyLight's SLEventPostToPid when available.
/// Returns the path actually used: "sl_post_to_pid" or "cg_post_to_pid".
@discardableResult
func postEventToPid(_ event: CGEvent, pid: pid_t) -> String {
    if let sym = resolveSkyLightSymbol("SLEventPostToPid") {
        let fn = unsafeBitCast(sym, to: SLEventPostToPidFn.self)
        fn(pid, event)
        return "sl_post_to_pid"
    }
    event.postToPid(pid)
    return "cg_post_to_pid"
}
