// swift-tools-version: 6.0
import PackageDescription

let package = Package(
    name: "ParadeskNative",
    platforms: [
        .macOS(.v14)
    ],
    products: [
        .executable(name: "paradesk-native", targets: ["paradesk-native"]),
        .executable(name: "paradesk-test-window", targets: ["ParadeskTestWindow"])
    ],
    targets: [
        .executableTarget(
            name: "paradesk-native",
            path: "Sources/ParadeskNative",
            linkerSettings: [
                .linkedFramework("AppKit"),
                .linkedFramework("ApplicationServices"),
                .linkedFramework("CoreGraphics"),
                .linkedFramework("ScreenCaptureKit"),
                .linkedFramework("ImageIO"),
                .linkedFramework("UniformTypeIdentifiers")
            ]
        ),
        .executableTarget(
            name: "ParadeskTestWindow",
            path: "Sources/ParadeskTestWindow",
            linkerSettings: [
                .linkedFramework("AppKit"),
                .linkedFramework("ApplicationServices")
            ]
        )
    ]
)
