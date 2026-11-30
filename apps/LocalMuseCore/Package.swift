// swift-tools-version:5.10
import PackageDescription

// Shared code for the Mac and iPhone apps (design §2): protocol types, connection, pairing, Keychain,
// the live session store, and the SwiftUI views both apps use.
let package = Package(
    name: "LocalMuseCore",
    platforms: [.macOS(.v14), .iOS(.v17)],
    products: [
        .library(name: "LocalMuseCore", targets: ["LocalMuseCore"]),
        .library(name: "LocalMuseUI", targets: ["LocalMuseUI"]),
    ],
    targets: [
        // libdatachannel (WebRTC data channels, as the server uses): built by apps/scripts/build-libdatachannel.sh,
        // never committed.
        .binaryTarget(name: "LibDataChannel", path: "Frameworks/LibDataChannel.xcframework"),
        .target(name: "LocalMuseCore", dependencies: ["LibDataChannel"], linkerSettings: [.linkedLibrary("c++")]),
        .target(name: "LocalMuseUI", dependencies: ["LocalMuseCore"]),
        .testTarget(name: "LocalMuseCoreTests", dependencies: ["LocalMuseCore", "LocalMuseUI"]),
        // The KrewBot integration suite's device flows (localmuse-development integration/): skipped unless its runner starts them.
        .testTarget(name: "IntegrationSuiteTests", dependencies: ["LocalMuseCore", "LocalMuseUI"]),
    ]
)
