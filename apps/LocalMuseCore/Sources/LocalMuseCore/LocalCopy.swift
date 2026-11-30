// The read-only local copy a move to the cloud leaves on the Mac (the cloud's §7.7): kept 7 days, then erased. The
// server erases it on its own start, but a Mac that moved runs in Connect mode, with no server of its own: at launch
// the Mac app runs the server's `erase-local-copy` instead, the same check and the same erase (server
// src/migration/local-copy.ts). It does nothing while the copy's days last, or for a data folder that never moved.
#if os(macOS)
import Foundation

extension LocalCopy {
    /// The server's command for it (not one for people).
    public static let command = "erase-local-copy"

    /// Whether to ask the server now: its remembered date (`until`) has passed, or none is remembered (the server
    /// knows the move's date: it keeps a copy still in its days).
    public static func due(now: Date = Date()) -> Bool { until.map { $0 <= now } ?? true }

    /// What the server answered: "erased", "kept" or "none"; nil when it didn't run (no KrewBot database here) or failed.
    @discardableResult
    public static func eraseIfExpired(
        server: URL, arguments: [String] = [], currentDirectory: URL? = nil, environment: [String: String],
        dataDir: URL, log: FileHandle? = nil
    ) async -> String? {
        guard FileManager.default.fileExists(atPath: dataDir.appendingPathComponent("krewbot.sqlite").path) else { return nil }
        let p = Process()
        p.executableURL = server
        p.arguments = arguments + [command]
        p.currentDirectoryURL = currentDirectory
        p.environment = environment
        let out = Pipe()
        p.standardOutput = out
        p.standardError = log ?? FileHandle.nullDevice
        return await withCheckedContinuation { (done: CheckedContinuation<String?, Never>) in
            p.terminationHandler = { proc in
                let text = String(decoding: out.fileHandleForReading.readDataToEndOfFile(), as: UTF8.self)
                log?.write(Data(text.utf8))
                let outcome = text.split(separator: "\n").compactMap { line -> String? in
                    line.hasPrefix("local copy: ") ? String(line.dropFirst("local copy: ".count)) : nil
                }.last
                done.resume(returning: proc.terminationStatus == 0 ? outcome : nil)
            }
            do { try p.run() } catch { done.resume(returning: nil) }
        }
    }
}
#endif
