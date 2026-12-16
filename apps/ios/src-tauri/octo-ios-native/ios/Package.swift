// swift-tools-version: 5.9
import PackageDescription

let package = Package(
    name: "octo-ios-native",
    platforms: [
        .macOS(.v10_13),
        .iOS(.v16),
    ],
    products: [
        .library(
            name: "octo-ios-native",
            type: .static,
            targets: ["octo-ios-native"]
        ),
    ],
    dependencies: [
        .package(name: "Tauri", path: "../.tauri/tauri-api"),
    ],
    targets: [
        .target(
            name: "octo-ios-native",
            dependencies: [
                .byName(name: "Tauri"),
            ],
            path: "Sources"
        ),
    ]
)
