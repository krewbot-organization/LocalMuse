// System files' Quick Look, Save/Share and Delete (cloud D232), one implementation for the Mac's table and the
// iPhone's list (owner, 2026-12-04: the iPhone gets them too). The download goes to disk with its progress, any size;
// a copy made for Quick Look or Share lives in a folder of its own under the temp folder and goes when it's closed.
import Foundation
import LocalMuseCore
import Observation

/// What the person may do with a file, and what Delete asks.
enum SystemFileActions {
    /// Any file can be deleted but a memory page: the assistant forgets those itself (memory_forget).
    static func canDelete(_ f: SystemFile) -> Bool { !f.folder && !f.path.hasPrefix("memory/") }
    static func deleteTitle(_ f: SystemFile) -> String { "Delete \(f.name)?" }
    static let deleteMessage = "It's deleted from your assistant's folder for good, and its space is free at once."
}

/// The temp copies Quick Look and Share show: each in a folder of its own (so two files of one name never meet)
/// under `root`, removed with its folder when it's done with.
struct SystemFileCopies: Sendable {
    var root = FileManager.default.temporaryDirectory.appendingPathComponent("KrewBot-files", isDirectory: true)

    /// Where a new copy of `name` goes; its folder is made.
    func place(_ name: String) throws -> URL {
        let dir = root.appendingPathComponent(UUID().uuidString, isDirectory: true)
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        return dir.appendingPathComponent(name.isEmpty ? "file" : name)
    }

    /// Removes a copy with its folder; anything not a copy under `root` is left alone.
    func discard(_ url: URL) {
        let dir = url.deletingLastPathComponent().standardizedFileURL
        guard dir.deletingLastPathComponent().path == root.standardizedFileURL.path else { return }
        try? FileManager.default.removeItem(at: dir)
    }

    /// Every copy, left over from an earlier time (the app quit with one open).
    func discardAll() { try? FileManager.default.removeItem(at: root) }
}

/// One file's actions as a sheet runs them: the download's progress (0–1) and the last error, shown under it.
@MainActor
@Observable
final class SystemFileTransfer {
    var progress: Double?
    var error: String?
    let copies: SystemFileCopies
    /// The copies this sheet made and hasn't discarded yet.
    private(set) var made: [URL] = []

    init(copies: SystemFileCopies = SystemFileCopies()) { self.copies = copies }

    /// Fetches `fetch` to `url` with progress; false (and `error` set) if it failed.
    func download(to url: URL, _ fetch: @escaping (URL, @escaping TransferProgress) async throws -> Void) async -> Bool {
        progress = 0
        error = nil
        defer { progress = nil }
        do {
            try await fetch(url) { p in Task { @MainActor [weak self] in if self?.progress != nil { self?.progress = p } } }
            return true
        } catch {
            self.error = error.localizedDescription
            return false
        }
    }

    /// A temp copy of `name` (Quick Look, Share), or nil if the download failed (its partial copy is gone).
    func copy(_ name: String, _ fetch: @escaping (URL, @escaping TransferProgress) async throws -> Void) async -> URL? {
        let url: URL
        do { url = try copies.place(name) } catch { self.error = error.localizedDescription; return nil }
        made.append(url)
        guard await download(to: url, fetch) else { discard(url); return nil }
        return url
    }

    func discard(_ url: URL) {
        copies.discard(url)
        made.removeAll { $0 == url }
    }

    /// Every copy this sheet made (it's closing).
    func discardAll() { for url in made { discard(url) } }

    /// Deletes the file; false (and `error` set) if it failed.
    func delete(_ action: () async throws -> Void) async -> Bool {
        error = nil
        do { try await action(); return true } catch { self.error = error.localizedDescription; return false }
    }
}

extension SystemFileTransfer {
    func copy(_ file: SystemFile, from session: Session) async -> URL? {
        await copy(file.name) { url, progress in try await session.downloadSystemFile(file.path, to: url, progress: progress) }
    }

    func save(_ file: SystemFile, to url: URL, from session: Session) async -> Bool {
        await download(to: url) { url, progress in try await session.downloadSystemFile(file.path, to: url, progress: progress) }
    }

    func delete(_ file: SystemFile, from session: Session) async -> Bool {
        await delete { try await session.deleteSystemFile(file.path) }
    }
}
