// The speech models a call runs on (design §16): Parakeet's streaming recognition, which also hears
// when you've finished (its end-of-utterance token), and Kyutai's PocketTTS voice. They're downloaded once, when
// voice calls are turned on, from KrewBot's own copy (never from Hugging Face): `scripts/voice-models.sh` has FluidAudio fetch exactly
// what it loads into a folder laid out as below, and uploads that folder with a manifest of every file's SHA-256.
// The apps download the manifest's files into the same layout and load them with FluidAudio kept offline.
import CoreML
import Foundation
import FluidAudio

public enum VoiceModelSet {
    /// The set's name in the copy's paths; a new FluidAudio version or model change is a new set.
    public static let version = "fluidaudio-0.18.5-2"

    /// Where the copy is served (the update server's `models/` folder, docs/releasing.md).
    public static let base = URL(string: "https://krewbot-updates.threenineosevenllc.workers.dev/models/")!

    /// The SHA-256 of this set's manifest as served (its copy: updates/models/<version>/manifest.json). A manifest
    /// that hashes otherwise isn't used: a new set ships with an app release that pins it.
    public static let manifestSHA256 = "0fbb23ed1c7b36e0874dbe9d4e4adfeeb68ca47000c8112c0a83b769fe0225f6"

    /// The manifest of this set: every file's path, size and SHA-256.
    public static var manifestURL: URL { base.appendingPathComponent(version).appendingPathComponent("manifest.json") }

    /// Voices offered; the Settings → Voice list in LocalMuseCore (VoiceSettingsInfo.voices) is the same.
    public static let voices = ["michael", "alba", "george", "mary", "vera"]
    public static let defaultVoice = "michael"

    /// Recognition chunk: 320 ms is the middle of Parakeet EOU's three, quick enough and steady on older iPhones.
    static let chunk: StreamingChunkSize = .ms320

    static func asrRoot(_ root: URL) -> URL { root.appendingPathComponent("asr", isDirectory: true) }
    static func ttsRoot(_ root: URL) -> URL { root.appendingPathComponent("tts", isDirectory: true) }

    /// Loads the models under `root`. `download`: let FluidAudio fetch what's missing (only the script that fills
    /// the copy does); the apps load offline, so a missing file is an error, never a download from elsewhere.
    public static func load(root: URL, voice: String = defaultVoice, download: Bool = false) async throws -> LoadedVoiceModels {
        ModelHub.offlineMode = !download
        if !download { ModelRegistry.baseURL = base.appendingPathComponent(version).absoluteString }
        // Confirm one quiet chunk after Parakeet detects the end of the utterance.
        let asr = StreamingEouAsrManager(chunkSize: chunk, eouDebounceMs: 320)
        try await asr.loadModels(to: asrRoot(root))
        let tts = PocketTtsManager(defaultVoice: voices.contains(voice) ? voice : defaultVoice, directory: ttsRoot(root))
        try await tts.initialize()
        if download {
            // Every offered voice is in the set, so switching voices never downloads.
            for v in voices { _ = try await tts.synthesize(text: "Hi.", voice: v) }
        }
        return LoadedVoiceModels(asr: asr, tts: tts)
    }
}

public struct LoadedVoiceModels: Sendable {
    public let asr: StreamingEouAsrManager
    public let tts: PocketTtsManager
}

/// The copy's manifest: what to download, and what each file must hash to.
public struct VoiceModelManifest: Codable, Equatable, Sendable {
    public struct File: Codable, Equatable, Sendable {
        public var path: String
        public var size: Int64
        public var sha256: String
        public init(path: String, size: Int64, sha256: String) {
            self.path = path
            self.size = size
            self.sha256 = sha256
        }
    }

    public var version: String
    public var files: [File]
    public init(version: String, files: [File]) {
        self.version = version
        self.files = files
    }

    public var totalBytes: Int64 { files.reduce(0) { $0 + $1.size } }
}
