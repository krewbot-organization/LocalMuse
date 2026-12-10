// Downloads the call's speech models from KrewBot's copy when voice calls are on: the manifest first, then
// each file it lists, checked against its SHA-256. Wi-Fi only unless settings.json voice.cellularDownload says
// otherwise. A file already there with the right size and hash isn't fetched again, so an interrupted download
// picks up where it stopped. Turning calls off keeps them (off is dormant); a newer set replaces an older one.
import CryptoKit
import Foundation

public actor VoiceModelDownloader {
    public enum State: Equatable, Sendable {
        case notDownloaded
        /// Bytes so far of the total.
        case downloading(done: Int64, total: Int64)
        /// Waiting for Wi-Fi (mobile data isn't allowed for it).
        case waitingForWiFi
        case ready(URL)
        case failed(String)
    }

    public private(set) var state: State = .notDownloaded
    private let folder: URL
    private let manifestURL: URL
    private var running: Task<URL, Error>?
    private var observers: [UUID: @Sendable (State) -> Void] = [:]

    /// `folder`: where the sets live (one subfolder per set version).
    public init(folder: URL = VoiceModelDownloader.defaultFolder, manifestURL: URL = VoiceModelSet.manifestURL) {
        self.folder = folder
        self.manifestURL = manifestURL
        if FileManager.default.fileExists(atPath: Self.completeMarker(in: folder.appendingPathComponent(VoiceModelSet.version)).path) {
            state = .ready(folder.appendingPathComponent(VoiceModelSet.version))
        }
    }

    public static var defaultFolder: URL {
        FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0]
            .appendingPathComponent("KrewBot", isDirectory: true)
            .appendingPathComponent("VoiceModels", isDirectory: true)
    }

    static func completeMarker(in root: URL) -> URL { root.appendingPathComponent(".complete") }

    public func observe(_ f: @escaping @Sendable (State) -> Void) -> UUID {
        let id = UUID()
        observers[id] = f
        f(state)
        return id
    }

    public func stopObserving(_ id: UUID) { observers[id] = nil }

    private func set(_ s: State) {
        state = s
        for f in observers.values { f(s) }
    }

    /// The set's folder, downloading what's missing. One download at a time; callers share it.
    @discardableResult
    public func ensure(cellular: Bool) async throws -> URL {
        if case .ready(let url) = state { return url }
        if let running { return try await running.value }
        let task = Task { try await self.download(cellular: cellular) }
        running = task
        defer { running = nil }
        do {
            let url = try await task.value
            set(.ready(url))
            return url
        } catch {
            if !(error is CancellationError) { set(.failed(Self.describe(error))) }
            throw error
        }
    }

    public func cancel() { running?.cancel() }

    private func download(cellular: Bool) async throws -> URL {
        let config = URLSessionConfiguration.default
        config.allowsCellularAccess = cellular
        config.allowsExpensiveNetworkAccess = cellular
        config.waitsForConnectivity = true
        config.timeoutIntervalForResource = 60 * 60 * 6
        let session = URLSession(configuration: config, delegate: WaitDelegate { [weak self] in
            Task { await self?.set(.waitingForWiFi) }
        }, delegateQueue: nil)
        defer { session.finishTasksAndInvalidate() }

        let (data, response) = try await session.data(from: manifestURL)
        try Self.check(response)
        let manifest = try Self.pinned(data)
        let root = folder.appendingPathComponent(manifest.version, isDirectory: true)
        let fm = FileManager.default
        try fm.createDirectory(at: root, withIntermediateDirectories: true)

        var done: Int64 = 0
        set(.downloading(done: 0, total: manifest.totalBytes))
        for file in manifest.files {
            try Task.checkCancellation()
            guard let dest = Self.safePath(file.path, in: root) else { throw DownloadError.badManifest(file.path) }
            if Self.matches(dest, file) {
                done += file.size
                set(.downloading(done: done, total: manifest.totalBytes))
                continue
            }
            let base = manifestURL.deletingLastPathComponent()
            let url = base.appendingPathComponent(file.path)
            let (tmp, resp) = try await session.download(from: url)
            try Self.check(resp)
            guard try Self.sha256(of: tmp) == file.sha256 else {
                try? fm.removeItem(at: tmp)
                throw DownloadError.corrupt(file.path)
            }
            try fm.createDirectory(at: dest.deletingLastPathComponent(), withIntermediateDirectories: true)
            try? fm.removeItem(at: dest)
            try fm.moveItem(at: tmp, to: dest)
            done += file.size
            set(.downloading(done: done, total: manifest.totalBytes))
        }
        try Data().write(to: Self.completeMarker(in: root))
        // Older sets aren't used any more.
        for old in (try? fm.contentsOfDirectory(at: folder, includingPropertiesForKeys: nil)) ?? [] where old.lastPathComponent != manifest.version {
            try? fm.removeItem(at: old)
        }
        return root
    }

    /// The served manifest, used only as this app pins it: something that isn't a manifest (a Wi-Fi sign-in page) is a
    /// network error; another manifest, or another set's, needs a newer app.
    static func pinned(_ data: Data, sha256 pin: String = VoiceModelSet.manifestSHA256, version: String = VoiceModelSet.version) throws -> VoiceModelManifest {
        guard let manifest = try? JSONDecoder().decode(VoiceModelManifest.self, from: data) else { throw DownloadError.notManifest }
        let hash = SHA256.hash(data: data).map { String(format: "%02x", $0) }.joined()
        guard hash == pin, manifest.version == version, plainVersion(manifest.version) else { throw DownloadError.needsUpdate }
        return manifest
    }

    /// A set's version as a folder name: letters, digits, `.`, `_` and `-`, no `..`, not starting with a dot.
    static func plainVersion(_ v: String) -> Bool {
        !v.isEmpty && !v.hasPrefix(".") && !v.contains("..")
            && v.unicodeScalars.allSatisfy { $0.isASCII && (CharacterSet.alphanumerics.contains($0) || "._-".unicodeScalars.contains($0)) }
    }

    /// A manifest path stays inside the set's folder ("../" or an absolute path is refused).
    static func safePath(_ path: String, in root: URL) -> URL? {
        guard !path.isEmpty, !path.hasPrefix("/"), !path.split(separator: "/").contains(where: { $0 == ".." || $0 == "." }) else { return nil }
        return root.appendingPathComponent(path)
    }

    static func matches(_ url: URL, _ file: VoiceModelManifest.File) -> Bool {
        guard let size = (try? FileManager.default.attributesOfItem(atPath: url.path))?[.size] as? Int64, size == file.size else { return false }
        return (try? sha256(of: url)) == file.sha256
    }

    static func sha256(of url: URL) throws -> String {
        let handle = try FileHandle(forReadingFrom: url)
        defer { try? handle.close() }
        var hasher = SHA256()
        while let chunk = try handle.read(upToCount: 1 << 20), !chunk.isEmpty { hasher.update(data: chunk) }
        return hasher.finalize().map { String(format: "%02x", $0) }.joined()
    }

    private static func check(_ response: URLResponse) throws {
        guard let http = response as? HTTPURLResponse, (200..<300).contains(http.statusCode) else {
            throw DownloadError.http((response as? HTTPURLResponse)?.statusCode ?? 0)
        }
    }

    enum DownloadError: Error {
        case http(Int), corrupt(String), badManifest(String), notManifest, needsUpdate
    }

    static func describe(_ error: Error) -> String {
        switch error {
        case DownloadError.http(let code): "The voice download failed (\(code)). It'll try again."
        case DownloadError.notManifest: "The voice download couldn't reach KrewBot. It'll try again."
        case DownloadError.needsUpdate: "Voice calls need a newer KrewBot. Update the app."
        case DownloadError.corrupt, DownloadError.badManifest: "The voice download was damaged. It'll start that file again."
        default: "The voice download stopped: \(error.localizedDescription)"
        }
    }
}

/// Says when the session is waiting for an allowed network (Wi-Fi, when mobile data isn't allowed).
private final class WaitDelegate: NSObject, URLSessionTaskDelegate, @unchecked Sendable {
    let onWait: () -> Void
    init(onWait: @escaping () -> Void) { self.onWait = onWait }
    func urlSession(_ session: URLSession, taskIsWaitingForConnectivity task: URLSessionTask) { onWait() }
}
