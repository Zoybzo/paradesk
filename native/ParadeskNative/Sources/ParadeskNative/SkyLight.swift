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
    "_SLPSSetFrontProcessWithOptions",
    "GetProcessForPID"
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
typealias SLPSGetProcessForPIDFn = @convention(c) (pid_t, UnsafeMutableRawPointer) -> Int32
typealias SLPSSetFrontProcessWithOptionsFn = @convention(c) (UnsafeRawPointer, UInt32, UInt32) -> Int32

struct SkyLightProcessSerialNumber {
    var high: UInt32 = 0
    var low: UInt32 = 0
}

/// Ask SkyLight to make `pid` the active process without raising its window or switching visible Spaces.
/// Returns true when both the private symbol lookup and the call succeeded.
@discardableResult
func focusProcessWithoutRaise(pid: pid_t, windowId: UInt32, options: UInt32 = 0x200) -> Bool {
    guard let getSym = resolveSkyLightSymbol("GetProcessForPID"),
          let setSym = resolveSkyLightSymbol("_SLPSSetFrontProcessWithOptions") else { return false }
    let getPSN = unsafeBitCast(getSym, to: SLPSGetProcessForPIDFn.self)
    let setFront = unsafeBitCast(setSym, to: SLPSSetFrontProcessWithOptionsFn.self)
    var psn = SkyLightProcessSerialNumber()
    let getResult = getPSN(pid, &psn)
    guard getResult == 0 else { return false }
    let setResult = withUnsafePointer(to: &psn) { ptr in
        setFront(UnsafeRawPointer(ptr), windowId, options)
    }
    return setResult == 0
}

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
