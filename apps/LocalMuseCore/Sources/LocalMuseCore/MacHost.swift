import Foundation

/// What only the Mac app can do for the server (design §13, §14): run the Mac tools, and read cookies from
/// the user's own browsers. The Mac app sets one on its Session; the iPhone has none.
@MainActor
public protocol MacHost: AnyObject {
    /// The Mac tools this Mac can run now (Messages ones only once Messages is on).
    var availableTools: [String] { get }
    var messagesEnabled: Bool { get }
    func run(tool: String, args: [String: JSONValue]) async -> MacToolResult
    /// Turns Messages on; throws with what the user still has to do (e.g. grant Full Disk Access).
    func enableMessages() async throws
    func disableMessages()
    /// The cookies for a site (or every site when nil) from one of the user's browsers on this Mac.
    func readCookies(from browser: CookieBrowser, site: String?) async throws -> [Cookie]
    /// macOS's own permission for an Apple app ("apple_calendar", "apple_reminders", "apple_contacts").
    func appleAccess(_ connection: String) -> AppleAccess
    /// Asks macOS for it (the system's prompt the first time); true when allowed.
    func requestAppleAccess(_ connection: String) async -> Bool
    /// Every macOS permission KrewBot may ask for, read without asking (Settings → Privacy & Security).
    func permissions() async -> [MacPermission]
    /// Shows macOS's own prompt for one (when it has `canRequest`), else opens where it's changed.
    func openPermission(_ id: String) async
    /// One KrewBot turns on and off itself (`canToggle`: Start at login).
    func setPermission(_ id: String, on: Bool) async
}

/// Whether macOS lets KrewBot use an Apple app.
public enum AppleAccess: Sendable {
    case granted, denied, notDetermined
}

public extension MacHost {
    func appleAccess(_ connection: String) -> AppleAccess { .notDetermined }
    func requestAppleAccess(_ connection: String) async -> Bool { false }
    func permissions() async -> [MacPermission] { [] }
    func openPermission(_ id: String) async {}
    func setPermission(_ id: String, on: Bool) async {}
}

/// The assistants the user let use this Mac's tools besides the ones that are theirs anyway (this Mac's own, one it
/// moved to, one joined through their KrewBot account): by server id, on this Mac only. A pairing link alone never
/// adds one: whoever runs that assistant would read this Mac's cookies, files and messages.
public enum MacToolsTrust {
    static let key = "macTools.allowed"

    public static func allows(_ serverId: String, defaults: UserDefaults = .standard) -> Bool {
        (defaults.stringArray(forKey: key) ?? []).contains(serverId)
    }

    /// The update that brought this (2026-12-01): the assistants already here keep the tools they had.
    public static func keepExisting(_ serverIds: [String], defaults: UserDefaults = .standard) {
        guard defaults.object(forKey: key) == nil else { return }
        defaults.set(serverIds.sorted(), forKey: key)
    }

    public static func set(_ serverId: String, _ on: Bool, defaults: UserDefaults = .standard) {
        var ids = Set(defaults.stringArray(forKey: key) ?? [])
        if on { ids.insert(serverId) } else { ids.remove(serverId) }
        defaults.set(ids.sorted(), forKey: key)
    }
}
