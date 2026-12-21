#if os(macOS)
import Foundation

/// The folders macOS guards one by one (Files & Folders). Cua lists a file's folder after renaming it through the
/// Finder, so the first rename in each one brought up macOS's prompt in the middle of a task and waited on it
/// (2026-12-20). macOS has no way to read the state without asking: KrewBot remembers that it asked.
public final class FolderAccess: @unchecked Sendable {
    public static let shared = FolderAccess()
    public static let folders: [(id: String, name: String)] = [
        ("folder-desktop", "Desktop"), ("folder-documents", "Documents"), ("folder-downloads", "Downloads"),
    ]

    private let defaults: UserDefaults
    /// Opens the folder (macOS asks here the first time, and this waits for the answer): 0, or why not.
    private let open: @Sendable (String) -> Int32
    private let wait: TimeInterval

    init(defaults: UserDefaults = .standard, wait: TimeInterval = 2, open: @escaping @Sendable (String) -> Int32 = FolderAccess.openFolder) {
        self.defaults = defaults
        self.wait = wait
        self.open = open
    }

    private static func openFolder(_ name: String) -> Int32 {
        guard let dir = opendir(FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent(name).path) else { return errno }
        closedir(dir)
        return 0
    }

    private func key(_ id: String) -> String { "folderAsked.\(id)" }

    /// Never asks: until `ask` has had an answer it only says "not asked". Blocks briefly: off the main thread.
    public func state(_ id: String) -> MacPermission.State {
        guard let name = Self.folders.first(where: { $0.id == id })?.name else { return .unknown }
        guard defaults.bool(forKey: key(id)) else { return .notAsked }
        // The answer was reset outside KrewBot (tccutil): macOS asks again, and this mustn't wait on it.
        let open = open
        switch try? KeychainWait.run(wait, { open(name) }) {
        case 0: return .on
        case EPERM, EACCES: return .off
        default: return .unknown
        }
    }

    /// Asks macOS and waits for the answer: off the main thread. Answered before, it returns at once.
    public func ask(_ id: String) {
        guard let name = Self.folders.first(where: { $0.id == id })?.name else { return }
        _ = open(name)
        defaults.set(true, forKey: key(id))
    }
}
#endif
