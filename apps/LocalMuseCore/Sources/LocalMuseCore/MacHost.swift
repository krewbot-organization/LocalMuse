import Foundation

/// What only the Mac app can do for the server (design §13, §14): run the Mac tools, and read cookies from
/// the user's own browsers. The Mac app sets one on its Session; the iPhone has none.
@MainActor
public protocol MacHost: AnyObject {
    /// The Mac tools this Mac can run now (Messages ones once Full Disk Access lets it read them). Which of them an
    /// assistant gets is that assistant's choice on this Mac (MacUse).
    var availableTools: [String] { get }
    func desktop(owner: String, assistant: String, args: [String: JSONValue]) async -> MacToolResult
    func revokeDesktop(_ owner: String)
    /// An assistant has the screen, keyboard and pointer now, or waits for them (computer use).
    var desktopInUse: Bool { get }
    func lockDesktop(_ locked: Bool)
    /// macOS lets KrewBot read Messages (Full Disk Access).
    var messagesReadable: Bool { get }
    func run(tool: String, args: [String: JSONValue]) async -> MacToolResult
    /// Before Messages is turned on for an assistant: throws with what the user still has to do (e.g. grant Full Disk Access).
    func enableMessages() async throws
    /// The cookies for a site (or every site when nil) from one of the user's browsers on this Mac.
    func readCookies(from browser: CookieBrowser, site: String?) async throws -> [Cookie]
    /// macOS's own permission for an Apple app ("apple_calendar", "apple_reminders", "apple_contacts").
    func appleAccess(_ connection: String) -> AppleAccess
    /// Asks macOS for it (the system's prompt the first time); true when allowed.
    func requestAppleAccess(_ connection: String) async -> Bool
    /// Every macOS permission KrewBot may ask for, read without asking (Settings → Privacy & Security).
    func permissions() async -> [MacPermission]
    func desktopPermissions() async -> [MacPermission]
    /// With Screen Recording granted, one direct capture that's thrown away: macOS 15 asks to let KrewBot bypass its
    /// private window picker on the first such capture (and about monthly), so it asks while the person is at the Mac.
    func primeScreenCapture() async
    /// Shows macOS's own prompt for one (when it has `canRequest`), else opens where it's changed.
    func openPermission(_ id: String) async
    /// One KrewBot turns on and off itself (`canToggle`: Start at login).
    func setPermission(_ id: String, on: Bool) async
}

/// What this Mac lets one assistant use (security #27, UX review item 14), kept on this Mac per assistant: its tools
/// are on by default only for an assistant you own (this Mac's own, or your account's hosted one as its owner); any
/// other, one you're a guest on too, needs "Let <name> use this Mac". Messages is per assistant: the old one switch
/// for every assistant carries over as on only for the ones you own.
public struct MacUse {
    /// mac_messages_since isn't an agent tool: the server's own look for new texts that name a day or time (TextsSince).
    public static let messagesTools = ["mac_messages_search", "mac_messages_chats", "mac_messages_read", "mac_messages_attachment", "mac_message_send",
                                       "mac_messages_since"]
    static let legacyMessagesKey = "macMessages"
    let serverId: String
    /// You own the assistant: its tools are on until you turn them off.
    let owned: Bool
    let defaults: UserDefaults

    public init(serverId: String, owned: Bool, defaults: UserDefaults = .standard) {
        self.serverId = serverId
        self.owned = owned
        self.defaults = defaults
    }

    public var desktop: Bool {
        get { defaults.bool(forKey: "desktop.\(serverId)") }
        nonmutating set { defaults.set(newValue, forKey: "desktop.\(serverId)") }
    }

    private var allowedKey: String { "macAllowed.\(serverId)" }
    private var messagesKey: String { "macMessages.\(serverId)" }

    /// "Let <name> use this Mac".
    public var allowed: Bool {
        get { defaults.object(forKey: allowedKey) as? Bool ?? owned }
        nonmutating set { defaults.set(newValue, forKey: allowedKey) }
    }

    /// Messages for this assistant (it also needs Full Disk Access).
    public var messages: Bool {
        get { defaults.object(forKey: messagesKey) as? Bool ?? (owned && defaults.bool(forKey: Self.legacyMessagesKey)) }
        nonmutating set { defaults.set(newValue, forKey: messagesKey) }
    }

    /// The tools this assistant gets of those the Mac can run: none until it's allowed, Messages only with its switch.
    public func tools(_ available: [String]) -> [String] {
        guard allowed else { return [] }
        return messages ? available : available.filter { !Self.messagesTools.contains($0) }
    }
}

/// Whether macOS lets KrewBot use an Apple app.
public enum AppleAccess: Sendable {
    case granted, denied, notDetermined
}

public extension MacHost {
    func desktop(owner: String, assistant: String, args: [String: JSONValue]) async -> MacToolResult { .error("Desktop unavailable") }
    func revokeDesktop(_ owner: String) {}
    var desktopInUse: Bool { false }
    func lockDesktop(_ locked: Bool) {}
    func appleAccess(_ connection: String) -> AppleAccess { .notDetermined }
    func requestAppleAccess(_ connection: String) async -> Bool { false }
    func permissions() async -> [MacPermission] { [] }
    func desktopPermissions() async -> [MacPermission] { [] }
    func primeScreenCapture() async {}
    func openPermission(_ id: String) async {}
    func setPermission(_ id: String, on: Bool) async {}
}
