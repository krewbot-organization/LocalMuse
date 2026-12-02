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
        .library(name: "LocalMuseVoice", targets: ["LocalMuseVoice"]),
    ],
    dependencies: [
        // Voice calls' on-device speech (design §16 V2): Parakeet recognition and the PocketTTS voice (V13). Pinned.
        .package(url: "https://github.com/FluidInference/FluidAudio", exact: "0.18.5"),
    ],
    targets: [
        // libdatachannel (WebRTC data channels, as the server uses): built by apps/scripts/build-libdatachannel.sh,
        // never committed.
        .binaryTarget(name: "LibDataChannel", path: "Frameworks/LibDataChannel.xcframework"),
        .target(name: "LocalMuseCore", dependencies: ["LibDataChannel"], linkerSettings: [.linkedLibrary("c++")]),
        .target(name: "LocalMuseUI", dependencies: ["LocalMuseCore", "LocalMuseVoice"]),
        // Voice calls' audio: no LocalMuseCore, so the tool that fills the models' copy builds without the rest.
        .target(name: "LocalMuseVoice", dependencies: [.product(name: "FluidAudio", package: "FluidAudio")]),
        // apps/scripts/voice-models.sh: fetches the models the apps load and writes their manifest.
        .executableTarget(name: "VoiceModelsTool", dependencies: ["LocalMuseVoice"]),
        .testTarget(name: "LocalMuseCoreTests", dependencies: ["LocalMuseCore", "LocalMuseUI", "LocalMuseVoice"]),
        // The KrewBot integration suite's device flows (localmuse-development integration/): skipped unless its runner starts them.
        .testTarget(name: "IntegrationSuiteTests", dependencies: ["LocalMuseCore", "LocalMuseUI"]),
    ]
)
