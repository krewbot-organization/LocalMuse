// Wire models. Hand-written mirrors of server/src/protocol/models.ts, tested against
// protocol/fixtures (design §3). Keep in sync with the TypeBox schemas.
import Foundation

// A newer server may add values and fields this build doesn't know; they must never fail a whole reply, or the
// app couldn't reconnect to it until updated. Unknown enum values decode as `.unknown`; a list skips the items it
// can't decode (this overload is what the compiler's synthesized `init(from:)` picks for every `[T]` property in
// this module).

/// A server enum a newer server may extend: a value this build doesn't know decodes as `.unknown`.
public protocol OpenEnum: RawRepresentable<String>, Decodable { static var unknown: Self { get } }

extension OpenEnum {
    public init(from decoder: Decoder) throws {
        self = Self(rawValue: try decoder.singleValueContainer().decode(String.self)) ?? .unknown
    }
}

/// One list item, nil when it couldn't be decoded.
private struct Lenient<T: Decodable>: Decodable {
    let value: T?
    init(from decoder: Decoder) { value = try? decoder.singleValueContainer().decode(T.self) }
}

extension KeyedDecodingContainer {
    func decode<T: Decodable>(_ type: [T].Type, forKey key: Key) throws -> [T] {
        var list = try nestedUnkeyedContainer(forKey: key)
        var items: [T] = []
        while !list.isAtEnd { if let item = try list.decode(Lenient<T>.self).value { items.append(item) } }
        return items
    }

    func decodeIfPresent<T: Decodable>(_ type: [T].Type, forKey key: Key) throws -> [T]? {
        guard contains(key), try !decodeNil(forKey: key) else { return nil }
        return try decode(type, forKey: key)
    }
}

public enum Author: String, Codable, Sendable, OpenEnum { case user, agent, system, unknown }

public struct Chat: Codable, Identifiable, Hashable, Sendable {
    public enum Kind: String, Codable, Sendable, OpenEnum { case main, side, unknown }
    public var id: String
    public var kind: Kind
    public var title: String
    public var createdAt: Int64
    public var lastActivityAt: Int64
    public var archived: Bool
    public var unreadCount: Int
    public var busy: Bool
    public var modelWait: String? = nil
    /// The last message's text as one line, for chat lists (absent from older servers).
    public var preview: String?
}

/// A worker: a background agent a chat's agent started, or a scheduled task's run. Its transcript is
/// its own chat's messages (messages.list with its id), read-only; it's never in chat lists.
public struct Worker: Codable, Identifiable, Hashable, Sendable {
    public struct Question: Codable, Identifiable, Hashable, Sendable {
        public let id: String
        public let kind: String
        public let expiresAt: Int64
    }
    public var question: Question? = nil
    /// `waiting`: for a free slot; it starts by itself.
    public enum State: String, Codable, Sendable, OpenEnum { case waiting, running, done, stopped, failed, unknown }
    /// Not ended yet: running, or waiting for its slot.
    public var unended: Bool { state == .running || state == .waiting }
    public var id: String
    public var title: String
    public var chatId: String
    public var scheduleId: String?
    public var state: State
    public var startedAt: Int64
    public var endedAt: Int64?
    /// Running, but waiting for a free browser.
    public var waitingFor: String?
    /// Running: its latest step in words ("Entering Stockholm as the destination"), as its browser's card says.
    public var doing: String? = nil
    /// A scheduled run's result once it ended ("no change", "stopped", "failed: …").
    public var result: String?
    /// A scheduled run that came late: when it was due, and how many more of its times had passed by then.
    public var dueAt: Int64? = nil
    public var missed: Int? = nil

    /// Its chat, for showing its transcript in the chat view.
    public var transcriptChat: Chat {
        Chat(id: id, kind: .side, title: title, createdAt: startedAt, lastActivityAt: endedAt ?? startedAt,
             archived: false, unreadCount: 0, busy: state == .running)
    }
}

public enum ToolStatus: String, Codable, Sendable, OpenEnum {
    case running, done, error, awaitingApproval = "awaiting_approval", denied, unknown
}

public struct TextPart: Codable, Hashable, Sendable {
    public var text: String
    /// First delta on the server, in Unix milliseconds. Absent in older history.
    public var startedAt: Int64? = nil
    /// "friend": a note carrying a friend's assistant's words (friends.md).
    public var from: String?
    /// A finished ask in pieces, shown as a message from the friend's assistant (2026-11-27); `text` is the whole note.
    public var friend: FriendNote?

    public init(text: String, from: String? = nil, friend: FriendNote? = nil) {
        self.text = text
        self.from = from
        self.friend = friend
    }
}

/// A finished ask's note (friends.md, 2026-11-27): who answered, what you asked, and their answer (or why it couldn't ask).
public struct FriendNote: Codable, Hashable, Sendable {
    public enum Outcome: String, Codable, Sendable, OpenEnum { case answer, needsYou = "needs-you", failed, unknown }
    public var label: String
    public var asked: String?
    public var answer: String
    public var outcome: Outcome
}

public struct AttachmentPart: Codable, Hashable, Sendable {
    public var attachmentId: String
    public var name: String
    public var mime: String
    public var size: Int
    public var kind: AttachmentKind
}

public enum AttachmentKind: String, Codable, Sendable, OpenEnum { case image, file, unknown }

public struct ToolPart: Codable, Hashable, Sendable {
    public var toolCallId: String
    public var name: String
    public var rawName: String
    public var status: ToolStatus
    public var summary: String
    public var approvalId: Int?
    /// What it's doing while it runs, and what it did, in words ("Searching the web: pizza"); nil from older servers.
    public var doing: String? = nil
    public var did: String? = nil
    /// When it started and ended (Unix ms): how long a reply's steps took.
    public var startedAt: Int64? = nil
    public var endedAt: Int64? = nil
    /// It changes something outside the chat (sends, adds, deletes): the chat keeps it in view, not folded.
    public var changes: Bool? = nil
    public var input: String?
    public var output: String?
}

extension ToolPart {
    /// A streaming reply between steps (no step running, no words arriving): a row like its steps', with a spinner.
    /// Only on screen while it lasts, never a part of the message.
    /// Its line: what it's doing while it runs, what it did once done; else its detail, else its name.
    public var line: String {
        switch status {
        case .running: doing ?? plain
        case .done: did ?? plain
        default: plain
        }
    }
    private var plain: String { summary.isEmpty ? name : summary }

    public static let thinking = ToolPart(toolCallId: "thinking", name: "Thinking", rawName: "", status: .running,
                                          summary: "Thinking", approvalId: nil, input: nil, output: nil)
}

public enum CardKind: String, Codable, Sendable {
    case tailscaleSignin = "tailscale_signin"
    case skillCreated = "skill_created"
    case vaultRequest = "vault_request"
    case connectorRequest = "connector_request"
    case browser
    case browserLogin = "browser_login"
    case macAccess = "mac_access"
    case cookieImport = "cookie_import"
    case browserProfile = "browser_profile"
    case siteLogin = "site_login"
    case browserAccess = "browser_access"
    case setup
    case settingsChanged = "settings_changed"
    case secretRequest = "secret_request"
    case notice
    /// A task got stuck (`stuck.on` says on what); Retry runs it again (`cards.retry`).
    case stuck
    /// The user agreed to send a bug report: Send (`bugReport.send`) or Not now (`cards.decline`).
    case bugReport = "bug_report"
    /// The model's provider may train on what it gets: may it have this (`training`)? Allow or Keep off (`training.answer`).
    case training
    /// OpenCode's free models refused a turn (their free usage limit): Sign in with Claude / ChatGPT.
    case freeLimit = "free_limit"
    /// The model provider refused for a limit (`limit` says who and until when).
    case modelLimit = "model_limit"
    /// The agent created or changed a scheduled task (`schedule`): shown whole, with Delete (security review #21).
    case scheduleChanged = "schedule_changed"
    /// The user started the main chat fresh (`chats.startFresh`): a divider with the message's date.
    case startedFresh = "started_fresh"
    /// What a reply made (`made`): its Spaces, documents and images, each a card that opens it (as Muse's).
    case made
}

/// One thing a reply made, in a `made` card.
public struct MadeItem: Codable, Hashable, Sendable {
    public enum Kind: String, Codable, Sendable, OpenEnum { case space, file, unknown }
    public var kind: Kind
    /// The Space's title, or the file's name.
    public var title: String
    /// A Space: its name (`spaces.get`).
    public var space: String?
    /// A file: its Library item id (`ws:<path>`).
    public var libraryId: String?
    public var mime: String?
    /// New in this reply (false: changed).
    public var created: Bool

    public init(kind: Kind, title: String, space: String? = nil, libraryId: String? = nil, mime: String? = nil, created: Bool) {
        self.kind = kind
        self.title = title
        self.space = space
        self.libraryId = libraryId
        self.mime = mime
        self.created = created
    }

    /// A file's Library item, to download or thumbnail it.
    public var libraryItem: LibraryItem? {
        guard kind == .file, let libraryId else { return nil }
        let mime = mime ?? "application/octet-stream"
        return LibraryItem(id: libraryId, source: .workspace, name: title, path: String(libraryId.dropFirst(3)), mime: mime,
                           size: 0, kind: mime.hasPrefix("image/") ? .image : .file, modifiedAt: 0)
    }
}

/// `schedule_changed` card: the task as the agent left it.
public struct ScheduleCardInfo: Codable, Hashable, Sendable {
    public enum Change: String, Codable, Sendable, OpenEnum { case created, changed, unknown }
    public var id: String
    public var title: String
    /// Its full instructions, as they'll run.
    public var prompt: String
    public var repeats: Bool
    /// Its next run times (ms), soonest first.
    public var runs: [Int64]
    public var timeZone: String
    public var change: Change
}

/// `model_limit` card: who refused, why, and when it lifts.
public struct ModelLimitInfo: Codable, Hashable, Sendable {
    /// Settings → Model's name for the provider ("ChatGPT plan").
    public var provider: String
    /// `usage`: a plan's usage limit; `credit`: an API account out of credit; `rate`: too many requests.
    public var kind: String
    /// When it lifts, ms since the epoch.
    public var resetsAt: Double?
    /// `free_limit`: always set (no time is known); they may not be back until tomorrow or later.
    public var overdue: Bool?

    public init(provider: String, kind: String, resetsAt: Double? = nil, overdue: Bool? = nil) {
        self.provider = provider
        self.kind = kind
        self.resetsAt = resetsAt
        self.overdue = overdue
    }
}

/// `bug_report` card: the agent's summary, and once sent the report's reference.
public struct BugReportInfo: Codable, Hashable, Sendable {
    public var problem: String
    public var summary: String
    public var reference: String?
}

/// `training` card: whose answer it is, what it covers, and the question as the server words it.
public struct TrainingInfo: Codable, Hashable, Sendable {
    public var provider: String
    public var covers: [String]
    public var title: String
    public var text: String
}

/// For the switch in Settings (`training.state`): what the provider in use, which may train on what it gets, may have. Without a
/// provider there's nothing to switch.
public struct TrainingState: Codable, Hashable, Sendable {
    public var provider: String?
    /// "mail", "calendar", "messages", "drive": what's connected.
    public var covers: [String]?
    public var allowed: Bool?
    /// The switch's label and what stands under it: the server's words, shown as they are.
    public var title: String?
    public var text: String?
}

/// "See what's sent" on a bug report card (`bugReport.preview`): the chat's last messages and the log, masked.
public struct BugReportContents: Codable, Hashable, Sendable {
    public struct Line: Codable, Hashable, Sendable {
        public var author: String
        public var at: String
        public var text: String
    }
    public var messages: [Line]
    public var log: [String]
}

/// `stuck` card: what the task was stuck on, in the server's words.
public struct StuckInfo: Codable, Hashable, Sendable {
    public var on: String
}

/// `settings_changed` card: the agent changed settings (design §17). Undo unless it was critical.
public struct SettingsChangeInfo: Codable, Hashable, Sendable {
    public struct Change: Codable, Hashable, Sendable {
        public var key: String
        public var from: JSONValue?
        public var to: JSONValue?
    }
    public var changes: [Change]
    public var undoable: Bool
}

/// `secret_request` card: a field for a secret the agent never sees (design §17).
public struct SecretRequestInfo: Codable, Hashable, Sendable {
    public enum Kind: String, Codable, Sendable {
        case modelToken = "model-token", tavilyKey = "tavily-key", mailPassword = "mail-password"
    }
    public var kind: Kind
    public var reason: String
    public var provider: String?
    public var model: String?
    public var email: String?
    public var preset: String?
    /// mail-password with no preset: where the password goes, shown on the card for the user to confirm.
    public var servers: MailServers?
    /// The account's servers now, when the card would change them: "Servers changed", confirmed by its button.
    public var previousServers: MailServers?
    /// Submitting needs the passcode.
    public var critical: Bool
    /// The last try failed (e.g. the provider refused the token).
    public var error: String?
}

/// `notice` card: a security notice (a wrong passcode, a critical change made on the server's machine, a new device).
public struct NoticeInfo: Codable, Hashable, Sendable {
    public enum Level: String, Codable, Sendable { case info, warning }
    /// The notice's button. `removeDevice`: Remove for a device just added (devices.remove, with the passcode).
    /// `keepAwake`: Keep it awake / Not now, on a Mac, while keep awake is off (settings.setPower).
    /// `showSoul`: opens SOUL.md, which the assistant changed (its sheet has Undo).
    public struct Action: Codable, Hashable, Sendable {
        public enum Kind: String, Codable, Sendable { case removeDevice, keepAwake, showSoul }
        public var kind: Kind
        public var deviceId: String?
        public init(kind: Kind, deviceId: String? = nil) {
            self.kind = kind
            self.deviceId = deviceId
        }
    }
    public var text: String
    public var level: Level
    /// Older servers send none; a kind this app doesn't know is dropped, not a decoding error.
    public var action: Action?

    public init(text: String, level: Level, action: Action? = nil) {
        self.text = text
        self.level = level
        self.action = action
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        text = try c.decode(String.self, forKey: .text)
        level = try c.decode(Level.self, forKey: .level)
        action = try? c.decodeIfPresent(Action.self, forKey: .action)
    }
}

/// `setup` card: the agent offers optional setup. Its state (connected, paired) comes from the server.
public struct SetupCardInfo: Codable, Hashable, Sendable {
    public enum What: String, Codable, Sendable {
        /// Built-in connections (`connections`), connected the way Settings → Connections does.
        case connection
        case iphone, mac, tailscale, model, passcode
        case webSearch = "web_search"
        /// Older cards, from before `connection`.
        case google, microsoft, mail
    }
    public var what: What
    public var reason: String
    /// `connection`: the connection ids ("imap", "apple_calendar"…); older cards may name Google or Outlook ones.
    public var connections: [String]?
    /// With `imap`: the mail service ("icloud", "yahoo" or "other"), the only one the card shows.
    public var provider: String?

    public init(what: What, reason: String, connections: [String]? = nil, provider: String? = nil) {
        self.what = what
        self.reason = reason
        self.connections = connections
        self.provider = provider
    }

    /// A card that connects built-in connections (or an older card that meant some).
    public var isConnection: Bool { !connectionIds.isEmpty }

    /// The connections the card connects: its own list, or what an older card's kind meant.
    public var connectionIds: [String] {
        switch what {
        case .connection: connections ?? []
        case .google: ["gmail", "google_calendar"]
        case .microsoft: ["outlook"]
        case .mail: ["imap"]
        default: []
        }
    }

    /// Connections older cards named that now come through Composio as apps (2026-11-15).
    public static let composioIds: Set<String> = ["gmail", "google_calendar", "google_drive", "outlook"]
    public static let legacyNames: [String: String] = [
        "gmail": "Gmail", "google_calendar": "Google Calendar", "google_drive": "Google Drive", "outlook": "Outlook",
    ]
    /// What an older Google or Outlook card says now.
    public static let composioLine =
        "Gmail, Google Calendar, Google Drive and Outlook now connect through Composio: Settings → Connections → See all."
}

/// `mac_access` card: macOS hasn't granted something a task needs, so the user is asked here first (design
/// §13): "messages" (Full Disk Access, then Messages on), a permission by its Privacy & Security id
/// ("automation-notes", "screen-recording", "contacts"…), or "login-item" (Start at login, offered once).
public struct MacAccessInfo: Codable, Hashable, Sendable {
    public var kind: String
    public var reason: String
    /// The state when the server last asked the Mac (not for messages).
    public var state: MacPermission.State?
}

/// The user's own browsers the Mac app imports cookies from (design §14).
public enum CookieBrowser: String, Codable, CaseIterable, Sendable, Identifiable {
    case chrome, arc, brave, edge, safari
    public var id: String { rawValue }
    public var displayName: String {
        switch self {
        case .chrome: "Chrome"
        case .arc: "Arc"
        case .brave: "Brave"
        case .edge: "Edge"
        case .safari: "Safari"
        }
    }
}

/// `cookie_import` card: the agent asks to import a site's cookies from the user's browser.
public struct CookieImportInfo: Codable, Hashable, Sendable {
    public var browser: CookieBrowser
    /// nil: all sites.
    public var site: String?
    public var reason: String
    public var imported: Int?
}

/// One cookie, in the shape the server's browser takes (Playwright's).
public struct Cookie: Codable, Hashable, Sendable {
    /// The site part of what the user typed: "https://www.LinkedIn.com/feed" is "linkedin.com". Empty means every site.
    public static func site(typed: String) -> String {
        var s = typed.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        if let r = s.range(of: "://") { s = String(s[r.upperBound...]) }
        s = String(s.prefix { !"/?#:".contains($0) })
        if s.hasPrefix("www.") { s.removeFirst(4) }
        return s.trimmingCharacters(in: CharacterSet(charactersIn: "."))
    }

    public enum SameSite: String, Codable, Sendable { case strict = "Strict", lax = "Lax", none = "None" }
    public var name: String
    public var value: String
    public var domain: String
    public var path: String
    /// Unix seconds; -1 for a session cookie.
    public var expires: Double
    public var httpOnly: Bool
    public var secure: Bool
    public var sameSite: SameSite

    public init(name: String, value: String, domain: String, path: String, expires: Double, httpOnly: Bool, secure: Bool, sameSite: SameSite) {
        self.name = name
        self.value = value
        self.domain = domain
        self.path = path
        self.expires = expires
        self.httpOnly = httpOnly
        self.secure = secure
        self.sameSite = sameSite
    }
}

/// A live browser page (design §14).
public struct BrowserInfo: Codable, Identifiable, Hashable, Sendable {
    public var id: String
    public var chatId: String
    public var url: String
    public var title: String
    public var takenOver: Bool
    public var openedAt: Int64? = nil
    public var lastUsedAt: Int64
    /// Its live view paused until someone watches it again (nil: a server without pauses).
    public var paused: Bool?
}

/// `browser` card: the agent needs the user in this browser.
public struct BrowserCardInfo: Codable, Hashable, Sendable {
    public var id: String
    public var reason: String
    /// A sign-up form on this site: once handed back, the card offers adding the login to the vault.
    public var signup: String?
    /// A bot check to solve: the card says where, on each device.
    public var botCheck: Bool?
}

/// `browser_profile` card: before the first browser, import one of the user's Chrome profiles or start fresh.
public struct BrowserProfileInfo: Codable, Hashable, Sendable {
    public struct Profile: Codable, Hashable, Sendable, Identifiable {
        /// Its folder in Chrome's data, e.g. "Profile 19".
        public var dir: String
        public var name: String
        /// The Google account it's signed in to.
        public var email: String?
        public var id: String { dir }
    }
    public var profiles: [Profile]
    /// Using the user's own Chrome: pick the open profile to work in (no copy, no "fresh").
    public var use: Bool?
    /// The user's own Chrome: tick the profiles KrewBot may use; each site opens in the ticked one signed
    /// in to it (read from which sites each has cookies for, never their contents).
    public var pick: Bool?
    /// Set when done: the profile's name, or "fresh"; with pick: the ticked names, or "none".
    public var chosen: String?
}

/// `site_login` card (decisions of 2026-11-20): KrewBot's own browser is about to open a site the user is
/// signed in to in their own browser. One profile: Allow / Always allow; several: pick one first. Without
/// profiles, the one-time question whether KrewBot may check which profiles are signed in to sites. With
/// `borrow` (decisions of 2026-11-22): the one-time question which profiles KrewBot may borrow a bot-protected
/// site's cookies from, for every site; `profiles` lists them all, those with this site's cookies first.
public struct SiteLoginInfo: Codable, Hashable, Sendable {
    public struct Profile: Codable, Hashable, Sendable, Identifiable {
        public var browser: CookieBrowser
        public var dir: String
        public var name: String
        public var email: String?
        public var id: String { "\(browser.rawValue)/\(dir)" }
    }
    public var site: String
    public var profiles: [Profile]?
    public var borrow: Bool?
    /// Set when done, `borrow`: the ticked profiles' names.
    public var borrowed: [String]?
    public var allowed: Bool?
    public var chosen: String?
    public var always: Bool?
    public var imported: Int?
}

/// `browser_access` card: the user's own Chrome isn't set up ("setup": everything missing, asked together)
/// or can't be used right now; the card says how to fix it.
public struct ChromeAccessInfo: Codable, Hashable, Sendable {
    /// "setup", "not-installed", "blocked-by-macos", "debugging-off", "not-allowed" or "profile-closed"; a string so new ones decode.
    public var problem: String
    /// "setup": what's still missing, kept current while the card is open ("debugging": Chrome's remote
    /// debugging switch; "accessibility": KrewBot may click Chrome's Allow).
    public var missing: [String]?
    /// Set when done: "retry", "use-own" (Don't approve), "ready" (set up) or "dismissed" (the user moved on).
    public var outcome: String?
}

/// `browser_login` card: the user logs in; the server fills the page.
public struct LoginCardInfo: Codable, Hashable, Sendable {
    public var browserId: String
    public var site: String
    /// A saved vault login for this site.
    public var saved: String?
    /// The form sets a new password (a reset or change): the user types it once.
    public var newPassword: Bool?
    /// With newPassword: the form also asks for the current password.
    public var current: Bool?
    /// With newPassword: what the site said when it last refused it.
    public var rejected: String?
}

/// What the agent asks the user to connect (a `connector_request` card).
public struct ConnectorRequest: Codable, Hashable, Sendable {
    /// add (absent): add it; signin: added, finish signing in; reconnect: sign in again; enable: turn it on (design §15);
    /// composio: sign in to Composio first, then the server finds the app; unavailable: Composio doesn't have it.
    /// addAccount: another account of a connected app.
    public enum Action: String, Codable, Sendable { case add, signin, reconnect, enable, composio, unavailable, addAccount }
    public var name: String
    public var url: String
    public var reason: String?
    /// A bundled logo: the asset `logo-<logo>`.
    public var logo: String?
    /// A logo the server keeps (an app through Composio, `apps.logo`).
    public var logoKey: String?
    public var action: Action?
    /// reconnect, enable, addAccount: the connector.
    public var connectorId: String?
    /// addAccount, once started: the new account (the card is done when it works).
    public var accountId: String?
}

/// One account of an app with several: signed in, removed and named on its own.
public struct ConnectorAccount: Codable, Identifiable, Hashable, Sendable {
    public var id: String
    /// How the assistant and Settings name it: the service's name for it, else the app's with a number.
    public var label: String
    public var status: Connector.Status
    public var error: String?
}

/// One tool of a connector and whether it runs without asking (design §15).
public struct ConnectorTool: Codable, Identifiable, Hashable, Sendable {
    public var name: String
    public var title: String?
    public var description: String
    public var readOnly: Bool
    /// What it does now: the user's choice, else the connector's, else by kind. Older servers send only `allowed`.
    public var permission: PermissionValue?
    /// The user's choice for this tool.
    public var choice: PermissionValue?
    public var allowed: Bool
    public var id: String { name }
    public var effective: PermissionValue { permission ?? (allowed ? .allow : .ask) }
}

/// A remote MCP server the agent can use (design §15).
public struct Connector: Codable, Identifiable, Hashable, Sendable {
    public enum Status: String, Codable, Sendable, OpenEnum { case ok, needsSignin = "needs_signin", error, unknown }
    public var id: String
    public var name: String
    public var url: String
    public var enabled: Bool
    public var status: Status
    public var error: String?
    /// A bundled logo: the asset `logo-<logo>`.
    public var logo: String?
    /// A logo the server keeps (`apps.logo`).
    public var logoKey: String?
    /// "composio": through the user's Composio project (url is `composio:<toolkit>`); "mac": a program on the user's
    /// Mac (url is that Mac's name); absent: an MCP server on the web.
    public var kind: String?
    public var isComposio: Bool { kind == "composio" }
    public var isOnMac: Bool { kind == "mac" }
    /// Working mail or a calendar for the check-ins to look at.
    public var isMailOrCalendar: Bool {
        enabled && ["composio:gmail", "composio:googlecalendar", "composio:outlook"].contains(url)
            && (status == .ok || accounts?.contains { $0.status == .ok } == true)
    }
    /// The Mac it runs on.
    public var macDeviceId: String?
    /// The user's choice for all its tools.
    public var choice: PermissionValue?
    public var tools: [ConnectorTool]
    /// With more than one account: each, the app's own first.
    public var accounts: [ConnectorAccount]?
    public var createdAt: Int64
}

/// An app the user can add from "Add an app" (design §15).
public struct DirectoryApp: Codable, Identifiable, Hashable, Sendable {
    public enum Kind: String, Codable, Sendable, OpenEnum { case mcp, composio, unknown }
    public var id: String
    public var name: String
    public var description: String
    public var kind: Kind
    public var url: String
    /// A bundled logo: the asset `logo-<logo>`.
    public var logo: String?
    /// A logo the server keeps (`apps.logo`).
    public var logoKey: String?
    /// On the tested list; untested ones come from a search and ask to confirm.
    public var tested: Bool
    public var added: Bool
    /// A Composio app before the person signed in to Composio: signing in comes first.
    public var needsComposio: Bool?
    /// Among the most used apps: listed first, direct or through Composio alike.
    public var popular: Bool?
}

/// A value a Composio app needs from the person (an API key, a subdomain…).
public struct AppField: Codable, Identifiable, Hashable, Sendable {
    public var name: String
    public var label: String
    public var description: String?
    public var secret: Bool
    public var required: Bool
    public var id: String { name }
}

public enum VaultKind: String, Codable, Sendable, OpenEnum { case login, secret, unknown }

/// What the agent asks the user to add to the vault (a `vault_request` card).
public struct VaultRequest: Codable, Hashable, Sendable {
    public var name: String
    public var kind: VaultKind
    public var site: String?
    public var reason: String?

    public init(name: String, kind: VaultKind, site: String? = nil, reason: String? = nil) {
        self.name = name
        self.kind = kind
        self.site = site
        self.reason = reason
    }
}

/// A vault entry as Settings lists it (design §15). Values are never sent back after saving.
public struct VaultEntry: Codable, Identifiable, Hashable, Sendable {
    public var name: String
    public var kind: VaultKind
    public var site: String?
    public var createdAt: Int64
    public var updatedAt: Int64
    public var lastUsedAt: Int64?
    /// A guest's device can't replace or remove it: a secret the owner or another guest saved (logins are shared).
    public var readOnly: Bool?
    public var id: String { name }
}

/// A card the server shows in a chat. `skill`/`undone` belong to `skill_created` (design §15).
public struct CardPart: Codable, Hashable, Sendable {
    public var card: CardKind
    public var skill: String?
    public var undone: Bool?
    public var made: [MadeItem]?
    public var vault: VaultRequest?
    public var connector: ConnectorRequest?
    public var browser: BrowserCardInfo?
    public var login: LoginCardInfo?
    public var access: MacAccessInfo?
    public var cookies: CookieImportInfo?
    public var profile: BrowserProfileInfo?
    public var siteLogin: SiteLoginInfo?
    public var chrome: ChromeAccessInfo?
    public var setup: SetupCardInfo?
    public var settings: SettingsChangeInfo?
    public var secret: SecretRequestInfo?
    public var notice: NoticeInfo?
    public var stuck: StuckInfo?
    public var bugReport: BugReportInfo?
    public var training: TrainingInfo?
    public var limit: ModelLimitInfo?
    public var schedule: ScheduleCardInfo?
    public var done: Bool?
    /// With `done`: the user said "Not now" (`cards.decline`).
    public var declined: Bool?
    /// With `done`: closed unused, the user sent a new message instead.
    public var skipped: Bool?

    public init(card: CardKind, skill: String? = nil, undone: Bool? = nil, vault: VaultRequest? = nil, connector: ConnectorRequest? = nil, done: Bool? = nil) {
        self.card = card
        self.skill = skill
        self.undone = undone
        self.vault = vault
        self.connector = connector
        self.done = done
    }
}

public enum Part: Codable, Hashable, Sendable {
    case text(TextPart)
    case attachment(AttachmentPart)
    case tool(ToolPart)
    case card(CardPart)
    case unknown(String)

    private enum Keys: String, CodingKey { case type, card }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: Keys.self)
        let type = try c.decode(String.self, forKey: .type)
        switch type {
        case "text": self = .text(try TextPart(from: decoder))
        case "attachment": self = .attachment(try AttachmentPart(from: decoder))
        case "tool": self = .tool(try ToolPart(from: decoder))
        case "card":
            // A card kind from a newer server is skipped like an unknown part.
            if let card = try? CardPart(from: decoder) { self = .card(card) } else { self = .unknown("card") }
        default: self = .unknown(type) // newer server: skip parts we don't know (design §3)
        }
    }

    public func encode(to encoder: Encoder) throws {
        var c = encoder.container(keyedBy: Keys.self)
        switch self {
        case .text(let p): try c.encode("text", forKey: .type); try p.encode(to: encoder)
        case .attachment(let p): try c.encode("attachment", forKey: .type); try p.encode(to: encoder)
        case .tool(let p): try c.encode("tool", forKey: .type); try p.encode(to: encoder)
        case .card(let p): try c.encode("card", forKey: .type); try p.encode(to: encoder)
        case .unknown(let t): try c.encode(t, forKey: .type)
        }
    }
}

public struct Message: Codable, Identifiable, Hashable, Sendable {
    public enum Status: String, Codable, Sendable, OpenEnum { case streaming, complete, error, unknown }
    public var id: String
    public var chatId: String
    public var author: Author
    public var createdAt: Int64
    public var status: Status
    public var parts: [Part]
    public var error: String?
    /// A user message: the id its app sent it with, so the outbox knows it's delivered.
    public var clientMsgId: String? = nil
    /// "Let's do it: <title>" sent by ideas.start: the idea it started, quoted above the bubble (ideas.md, 2026-12-06).
    public var ideaId: String? = nil

    public var text: String {
        parts.compactMap { if case .text(let t) = $0 { return t.text } else { return nil } }.joined()
    }
}

public struct Approval: Codable, Identifiable, Hashable, Sendable {
    public enum Status: String, Codable, Sendable, OpenEnum { case pending, approved, rejected, expired, used, unknown }
    public var id: Int
    public var chatId: String
    /// A worker's approval: the chat that started the worker, where its card shows.
    public var parentChatId: String?
    public var tool: String
    public var action: String
    public var status: Status
    public var createdAt: Int64
    public var expiresAt: Int64
    public var decidedAt: Int64?
    /// Ask-only (decision 12): one tap from any device, never Always. The passcode isn't asked any more.
    public var critical: Bool?
    /// The card can also approve it by turning full access on (a command to run outside the sandbox).
    public var offersFullAccess: Bool?
    /// The kind of action (push-code, connection…) and what Always would cover (a folder, a host…).
    public var kind: String?
    public var scope: String?
    /// The kind and scope in words: "Delete folders in ~/Downloads".
    public var kindLabel: String?
    /// The card offers Always allow.
    public var offersAlways: Bool?
    /// Always is offered but not recommended (mail or messages in the user's name): why.
    public var alwaysWarning: String?
    /// Why it expired before its time (its browser page closed); nil: it timed out.
    public var expiredReason: String?
    /// Expired because its page closed: the card offers Try again (once), which asks the agent to redo that step.
    public var offersRetry: Bool?
    /// An editable card (a drafted answer to a friend): what approving sends; the user may change it.
    public var draft: String?
    /// The Always button's own words ("Always use “gh” in commands that mention api.github.com"); nil: "Always allow".
    public var alwaysLabel: String?
    /// The user's details this form sends: the card can let them go in forms on any site.
    public var offersDetails: [String]?
    /// A Buy card for a button without a label: what the assistant says it does, shown as its words.
    public var says: String?
    public var saysLine: String? { says.map { "KrewBot says: \($0)" } }
}

/// A kind the user set to Always (Settings → Privacy & Security, with "Back to Ask").
public struct AlwaysChoice: Codable, Hashable, Sendable, Identifiable {
    public var kind: String
    public var scope: String
    public var label: String
    public var createdAt: Int64
    public var id: String { "\(kind) \(scope)" }
}

public enum Platform: String, Codable, Sendable, OpenEnum { case mac, iphone, cli, unknown }

public struct Device: Codable, Identifiable, Hashable, Sendable {
    public var id: String
    public var name: String
    public var platform: Platform
    public var isHost: Bool
    public var pairedAt: Int64
    public var lastSeenAt: Int64?
    public var connected: Bool
    /// Its relay key is known, so it reaches the assistant through the relay away from home.
    public var relay: Bool?
    /// The KrewBot account it came in through (its account hash), and how: "account" (signed in with Apple), "invite"
    /// (a hosted assistant's invite redeemed signed in with Apple); "code-grant"/"host" on older records.
    public var account: String?
    public var joinedVia: String?
    /// A device that came in through an account: its key ID there (Remove files the account's removal of it).
    public var did: String?
    /// A hosted assistant's device: "owner" or "guest". None on a self-hosted assistant, where every paired
    /// device is equal.
    public var role: String?
    /// A guest device's Apple email, and whether it's Apple's private relay address.
    public var email: String?
    public var emailPrivate: Bool?
    /// A guest's device, for servers from before guest devices had a role.
    public var shared: Bool?

    /// A guest's device on a hosted assistant: it can't add or remove devices, rename or erase the assistant.
    public var isGuest: Bool { role == "guest" || (role == nil && shared == true) }
    /// "Private email (via Apple)" for Apple's relay address, as the account page says it.
    public var emailText: String? {
        guard let email else { return emailPrivate == true ? "Private email (via Apple)" : nil }
        return emailPrivate == true ? "Private email (via Apple)" : email
    }
}

/// The KrewBot account at a hosted assistant (account.status; none self-hosted).
public struct AssistantAccount: Codable, Hashable, Sendable {
    public struct Owner: Codable, Hashable, Sendable {
        public var oh: String
        public var root: String?
        public var setAt: Int64?
        public var hosted: Bool?
        public var autoJoin: Bool
    }

    /// The Apple account of a guest device.
    public struct Guest: Codable, Hashable, Sendable {
        public var oh: String
        public var grantedAt: Int64
    }

    public struct Member: Codable, Hashable, Sendable {
        public var deviceId: String
        public var name: String
        public var oh: String
        public var joinedVia: String
        public var joinIat: Int64?
    }

    public struct Log: Codable, Hashable, Sendable {
        public var oh: String
        public var cursor: String?
        public var syncedAt: Int64?
    }

    /// The assistant's public key.
    public var publicJwk: PublicJWK
    public var owner: Owner?
    public var guests: [Guest]
    public var devices: [Member]
    public var log: [Log]
    public var removed: Int
}

/// The relay's cap on devices per assistant, by kind (the relay's protocol): Macs, and iPhones or
/// iPads (`mobile`). Only devices that use the relay count: not the Mac running the assistant, nor one without a
/// relay key (the server's DeviceRegistry.full counts the same way).
public struct MaxDevices: Codable, Hashable, Sendable {
    public var mac: Int
    public var mobile: Int
    public init(mac: Int, mobile: Int) {
        self.mac = mac
        self.mobile = mobile
    }


    /// The kind of `platform` is full among `devices` (the assistant's list): a new one of it would be refused.
    public func isFull(_ platform: Platform, among devices: [Device]) -> Bool {
        guard platform != .cli else { return false }
        let taken = devices.filter { !$0.isHost && $0.relay == true && $0.platform == platform }.count
        return taken >= (platform == .mac ? mac : mobile)
    }

    /// "2 Macs and 2 iPhones or iPads per assistant".
    public var perAssistant: String { "\(Self.count(mac, "Mac", "Macs")) and \(Self.count(mobile, "iPhone or iPad", "iPhones or iPads")) per assistant" }

    static func count(_ k: Int, _ one: String, _ many: String) -> String { "\(k) \(k == 1 ? one : many)" }

    /// What to do is said for where the person is: in Devices on this screen, or on another device
    /// (one that can't get in can't open its own Devices).
    public func fullMessage(inDevices: Bool) -> String {
        let cap = "You can have \(Self.count(mac, "Mac", "Macs")) and \(Self.count(mobile, "iPhone or iPad", "iPhones or iPads")) on this assistant."
        return cap + (inDevices ? " Remove one in Devices first." : " Remove one on your Mac or your other iPhone first.")
    }

    /// The relay's own refusal carries no cap, and it differs by account: said without numbers.
    public static let fullWithoutCap = "This assistant has all the devices it can have. Remove one on your Mac or your other iPhone first."
}

public struct Attachment: Codable, Identifiable, Hashable, Sendable {
    public var id: String
    public var name: String
    public var mime: String
    public var size: Int
    public var kind: AttachmentKind
    public var createdAt: Int64
}

public enum ModelStatus: String, Codable, Sendable, OpenEnum {
    case notConfigured = "not_configured", unknown, ok, needsReplacing = "needs_replacing"
}

public struct TailscaleState: Codable, Hashable, Sendable {
    public enum State: String, Codable, Sendable, OpenEnum { case off, starting, needsLogin = "needs_login", running, error, unknown }
    public enum Via: String, Codable, Sendable, OpenEnum { case system, bundled, unknown }
    public var state: State
    public var loginUrl: String?
    public var dnsName: String?
    public var error: String?
    /// system: the Mac's own Tailscale app carries KrewBot; bundled: KrewBot's own node.
    public var via: Via?
    /// With `via == .system`: the Mac's Tailscale address.
    public var address: String?
    /// settings.json tailscale.enabled: whether the built-in node may run; nil: no built-in node on that server.
    public var enabled: Bool?
}

/// This assistant on the relay: its ID devices pin, where it registered, and the live link.
public struct RelayStatus: Codable, Hashable, Sendable {
    public enum Link: String, Codable, Sendable, OpenEnum { case off, connecting, ready, error, unknown }
    public var url: String?
    public var aid: String
    public var link: Link
    public var linkError: String?
    /// A gateway hosts this assistant and registered it.
    public var hosted: Bool?
    /// "device": the Mac running it registered it with DeviceCheck (design §4): no address.
    public var registeredBy: String?
    /// The KrewBot accounts service the server uses (its cloud.url): the apps sign in there.
    public var cloudUrl: String?
    /// Not joined yet: the published Mac app running it joins it by itself; no join step unless that fails.
    public var byDevice: Bool?
    public struct Attest: Codable, Hashable, Sendable {
        public var kind: String
        public var exp: Double
    }
    /// The assistant's lm-attest: its kind and expiry (seconds).
    public var attest: Attest?
    public struct Retry: Codable, Hashable, Sendable {
        public var at: Double
        public var error: String
    }
    /// Waiting after a failed join or attestation: until when (seconds) and the relay's code.
    public var retry: Retry?
    /// The relay's device cap: "Add device" stops before pairing a kind that's full. nil: no cap.
    public var maxDevices: MaxDevices?

    /// The relay banned this assistant (`assistant_banned`, design §4): it's reachable on the home network (or a
    /// tailnet) only, and the server doesn't link again.
    public var banned: Bool { linkError == "assistant_banned" }

    /// The relay banned the Mac running it (`device_banned`): the operator reviews it
    /// by the assistant's ID (`aid`).
    public var macBanned: Bool { retry?.error == "device_banned" }

    /// The codes a Mac's own join waits out by itself (Apple, the relay's identity pool, the relay busy): no join step for these.
    public static let quietCodes: Set<String> = ["apple_unavailable", "identity_pool_full", "rate_limited"]

    /// Joining by itself: the Mac running it will join with DeviceCheck, now or after a quiet wait.
    public var joinsByItself: Bool { byDevice == true && (retry.map { Self.quietCodes.contains($0.error) } ?? true) }

    /// The Mac's own join couldn't reach Apple or the relay (offline, an outage): a try now can work, so it's
    /// tried at Add device and when the Mac is back online, not only when the wait is over (2026-11-21).
    public var joinCanBeTriedNow: Bool {
        byDevice == true && registeredBy == nil && ["unavailable", "apple_unavailable"].contains(retry?.error ?? "")
    }

    /// The Mac's own join was refused for the month's limit (its one new relay identity a month is used): a KrewBot
    /// account it's signed in to can vouch for it.
    public var pastMonthlyLimit: Bool { byDevice == true && registeredBy == nil && retry?.error == "device_limit" }

    /// Set to a relay but not joined it, and it won't join by itself (the month's limit, a token Apple didn't vouch
    /// for, no published Mac app): devices can't reach it away from home.
    public var needsJoining: Bool {
        guard url != nil, registeredBy == nil, hosted != true, !banned, !macBanned else { return false }
        return !joinsByItself
    }
}

/// The background check-in (design §11): every `everyHours` from `startHour` to `endHour`, local time.
public struct CheckInSettings: Codable, Hashable, Sendable {
    public var enabled: Bool
    public var startHour: Int
    public var endHour: Int
    public var everyHours: Int
    /// Last run that called the model (only in ServerInfo).
    public var lastRunAt: Int64?
}

/// Messages the assistant sends without being asked: on or off, and at most how many a day.
public struct ProactiveSettings: Codable, Hashable, Sendable {
    public var enabled: Bool
    public var perDay: Int
}

public struct ServerInfo: Codable, Hashable, Sendable {
    public struct Model: Codable, Hashable, Sendable {
        /// A `ProviderId` ("claude-subscription", "anthropic", …); kept as a string so newer providers decode.
        public var provider: String?
        public var model: String?
        public var fastModel: String?
        /// What answers on a voice call (alpha voiceCalls); nil: the chats' model.
        public var voiceModel: String?
        public var status: ModelStatus
        /// Claude subscription: the model Claude Code runs on when none is chosen, as it last said.
        public var engineDefault: String?
    }
    public var serverId: String
    public var assistantName: String
    /// What the assistant calls the user (settings.json `user.name`).
    public var userName: String?
    /// The apps' look (settings.json `appearance`); absent from older servers.
    public var appearance: AppearanceInfo?
    /// Voice calls' settings (settings.json `voice`); only while the alpha feature `voiceCalls` is on.
    public var voice: VoiceSettingsInfo?
    /// What runs the browser pages (settings.json `browser.engine`); absent from older servers.
    public var browser: BrowserSettingsInfo?
    public var version: String
    public var certFingerprint: String
    public var addresses: [String]
    public var fullAccess: Bool
    /// Conversations are shared with the KrewBot team to improve it (design §21); absent from older servers.
    public var shareConversations: Bool?
    /// The assistant may offer to send bug reports (settings.json telemetry.bugReports); absent from older servers.
    public var bugReports: Bool?
    /// The first-run setup finished; until then the Mac shows it.
    public var setupDone: Bool
    /// A container: no Mac runs it, so any paired device can set it up and manage Google.
    public var headless: Bool
    public var model: Model
    public var tailscale: TailscaleState
    public var checkIn: CheckInSettings
    /// Absent where it isn't offered (and from older servers): no switch.
    public var proactive: ProactiveSettings?
    public var webSearch: WebSearchInfo
    /// Absent from servers before the passcode (design §17).
    public var passcode: PasscodeInfo?
    public var appLock: AppLockInfo?
    /// settings.json `power`; absent from older servers.
    public var power: PowerInfo?
    /// The screen of the Mac that runs the Mac tools is locked: a card that needs someone at the Mac says
    /// "Unlock your Mac to continue". Absent when it isn't (and from older servers).
    public var macLocked: Bool?
    /// A gateway hosts this assistant (settings.json `gateway.url` is set): the apps hide what only a
    /// self-hosted server has (Tailscale, the setup cards); devices after the first come from Add device on a Mac
    ///.
    /// Optional (missing = not hosted): snapshots cached before it was added still decode.
    public var hosted: Bool?
    /// Hosted: the Machine's size, "base", "plus" or "pro", as the Machine knows it: a guest's plan
    ///, whose account doesn't list the assistant. Absent off hosted and from older servers.
    public var size: String?
    /// Hosted: the gateway's public address (settings.json `gateway.publicUrl`), for credentials that
    /// came without it (`g=`). Absent from older servers and self-hosted ones.
    public var gatewayUrl: String?
    /// More apps through the user's Composio project (design §15). Absent from older servers.
    public var apps: AppsInfo?
    /// Every alpha feature and whether it's on for this assistant (docs/localmuse/alpha-features.md). Absent from
    /// older servers, which have no alpha features: everything they have is shown.
    public var alpha: [AlphaFeature]?
    /// The model on the Mac itself ("Run on this Mac") and the person's own model server. Absent from older servers.
    public var localModel: LocalModelInfo?
    /// The main chat can start fresh (`chats.startFresh`). It came with `localModel`: servers without it (1.1.0) lack it.
    public var startsFresh: Bool { localModel != nil }
}

/// `ServerInfo.localModel`: whether this server's Mac can run a model, the tested models, the download.
public struct LocalModelInfo: Codable, Hashable, Sendable {
    public struct Model: Codable, Hashable, Sendable, Identifiable {
        public var id: String
        public var name: String
        public var sizeBytes: Int64
        public var minMemoryGB: Double
        public var downloaded: Bool
        /// Its weights fit the Mac's GPU memory: one that doesn't can't be picked (it would freeze the Mac).
        public var fits: Bool
        /// It fits at the shortest context length; false: too big for this Mac at any. Nil from servers before it.
        public var fitsShortest: Bool?
        /// The Mac's own pick or smaller: a bigger one that fits gets a warning.
        public var advised: Bool
        public var note: String?
    }
    public struct Download: Codable, Hashable, Sendable {
        public var modelId: String
        public var received: Int64
        public var total: Int64
        public var etaSeconds: Double?
    }
    /// A context length offered: `fits` false when this Mac's memory has no room for it with the model in use.
    public struct ContextChoice: Codable, Hashable, Sendable {
        public var tokens: Int
        public var fits: Bool
    }
    /// Recommended's newer pick, downloaded in the background and switched to once the Mac is quiet.
    public struct Upgrade: Codable, Hashable, Sendable {
        public var modelId: String
        public var received: Int64
        public var total: Int64
        public var downloading: Bool?
        /// Why it waits (no disk room, a damaged download): shown as one status line, never an error.
        public var problem: String?
    }
    /// Run on this Mac's two modes: KrewBot picks and updates everything, or the person sets each.
    public enum Mode: String, Codable, Hashable, Sendable { case recommended, advanced }
    /// The person's own OpenAI-compatible model server (settings.json `localModel.url`).
    public struct Server: Codable, Hashable, Sendable {
        public var url: String
        public var hasKey: Bool
    }
    /// This server's Mac can run the model.
    public var available: Bool
    /// Why this Mac can't ("This Mac needs at least 8 GB of memory to run a model on it."): shown greyed. None while
    /// unavailable: a build without the runtime, where it isn't shown.
    public var reason: String?
    public var memoryGB: Double
    /// The model picked for this Mac; in Recommended, the one it runs.
    public var recommended: String?
    /// Servers before Recommended: this Mac's pick changed while it runs the earlier pick, offered with Switch.
    public var newRecommended: String?
    /// With Run on this Mac in use: Recommended (settings.json `model` empty) or Advanced (a model named). A string
    /// so a newer mode decodes; nil from servers before the modes, which get the list as before.
    public var mode: String?
    /// Recommended's newer pick on its way: never `download` or `state` (the chat's card).
    public var upgrade: Upgrade?
    public var models: [Model]
    /// "idle", "downloading", "loading", "ready" or "error"; a string so newer states decode.
    public var state: String
    public var download: Download?
    public var keepLoaded: Bool
    /// Tokens per chat (settings.json `localModel.context`), and the choices; nil from a server before them.
    public var context: Int?
    public var contexts: [ContextChoice]?
    /// A shorter context length waits while the chats longer than it are summarized.
    public var summarizing: Bool?
    /// Why the last context change didn't apply (the context stayed as it was).
    public var contextError: String?
    /// This Mac can run a model but has less memory than advised (24 GB): one cautionary line, shown under Run on
    /// this Mac on the first-run card and in Settings → Model. Nil from older servers and on bigger Macs.
    public var memoryNote: String?
    public var error: String?
    public var server: Server?

    /// Settings → Model's "Context length": "32K", "48K", "64K" or "128K". On this Mac the ones its memory has no room
    /// for are greyed; your model server's are all open (KrewBot can't tell its memory).
    public func contextChoices(onThisMac: Bool) -> [(tokens: Int, label: String, open: Bool)] {
        (contexts ?? []).map { ($0.tokens, "\($0.tokens / 1024)K", !onThisMac || $0.fits) }
    }
    /// Why a greyed context length can't be picked.
    public static let contextTooBig = "Needs more memory on this Mac"

    /// The listed model `id`, or the recommended one when none is chosen.
    public func model(_ id: String?) -> Model? {
        let id = id.flatMap { $0.isEmpty ? nil : $0 } ?? recommended
        return models.first { $0.id == id }
    }

    /// The new pick Settings → Model offers with Switch, if any (never switched to unasked): servers before the modes.
    public var offeredPick: Model? { newRecommended.flatMap { id in models.first { $0.id == id } } }

    /// Recommended or Advanced, from a server with the modes (nil: an older one, or a mode this app doesn't know).
    public var currentMode: Mode? { mode.flatMap(Mode.init(rawValue:)) }

    /// What Recommended runs now: "Using Gemma 4 26B · 64K context".
    public var runningLine: String? {
        guard let m = model(nil) else { return nil }
        return "Using " + m.name + (context.map { " · \($0 / 1024)K context" } ?? "")
    }

    /// Recommended's newer pick in one status line, or why it waits.
    public var upgradeLine: String? {
        guard let u = upgrade else { return nil }
        if let problem = u.problem { return problem }
        let name = models.first { $0.id == u.modelId }?.name ?? u.modelId
        if u.received >= u.total { return "\(name) is ready. It switches in when you're not using it." }
        return String(format: "Updating to \(name) · downloading %.1f of %.1f GB", Double(u.received) / 1e9, Double(u.total) / 1e9)
    }

    /// Settings → Model's provider row on Run on this Mac, before any reply has said "Working": what the model is
    /// doing now ("Not used yet" read as broken while it was loaded).
    public var statusLine: String {
        switch state {
        case "ready": "Loaded"
        case "loading": "Loading…"
        case "downloading": "Downloading…"
        case "error": "Stopped. It starts again with your next message."
        default: "Loads with your next message"
        }
    }

    /// Recommended's one line under what it runs.
    public static let recommendedNote = "KrewBot keeps the model up to date; it may download a new one."

    /// Getting the model ready: downloading or loading. The chat shows a card meanwhile.
    public var isPreparing: Bool { state == "downloading" || state == "loading" || download != nil }

    /// The download in one line: "Downloading Gemma 4 26B · 6.2 of 14.4 GB · about 12 min".
    public var downloadLine: String? {
        guard let d = download else { return nil }
        let name = models.first { $0.id == d.modelId }?.name ?? d.modelId
        let amount = String(format: "%.1f of %.1f GB", Double(d.received) / 1e9, Double(d.total) / 1e9)
        return "Downloading \(name) · \(amount)" + (d.etaSeconds.map { " · \(Self.about($0))" } ?? "")
    }

    /// Testing hooks the Mac app hands its server when set (e.g. by `launchctl setenv`): a test model instead of
    /// the listed ones, another place to download from, another llama-server.
    public static func testingEnvironment(_ env: [String: String]) -> [String: String] {
        let keys = ["URL", "SHA256", "SIZE", "BASE_URL"].map { "KREWBOT_LOCAL_MODEL_\($0)" } + ["KREWBOT_LLAMA_SERVER_BIN"]
        return env.filter { keys.contains($0.key) }
    }

    /// "about 12 min", "about 1 h 5 min", "less than a minute".
    static func about(_ seconds: Double) -> String {
        if seconds < 60 { return "less than a minute" }
        let minutes = Int((seconds / 60).rounded())
        if minutes < 60 { return "about \(minutes) min" }
        return minutes % 60 == 0 ? "about \(minutes / 60) h" : "about \(minutes / 60) h \(minutes % 60) min"
    }
}

/// An alpha feature (docs/localmuse/alpha-features.md): off, and nowhere in the apps, until the owner turns it on
/// in Settings → Alpha features.
public struct AlphaFeature: Codable, Hashable, Sendable, Identifiable {
    public var id: String
    public var title: String
    public var description: String
    public var enabled: Bool
    public init(id: String, title: String, description: String, enabled: Bool) {
        self.id = id
        self.title = title
        self.description = description
        self.enabled = enabled
    }
}

public struct AppsInfo: Codable, Hashable, Sendable {
    public var composioKey: Bool
    /// Signed in to the person's own Composio account (no key needed).
    public var composioSignedIn: Bool?
}

/// Voice calls' settings (design §16): the voice and whether the speech models may use mobile data.
public struct VoiceSettingsInfo: Codable, Hashable, Sendable {
    /// A PocketTTS voice id ("michael"); a string so newer voices decode.
    public var voice: String
    public var cellularDownload: Bool
    public init(voice: String = VoiceSettingsInfo.defaultVoice, cellularDownload: Bool = false) {
        self.voice = voice
        self.cellularDownload = cellularDownload
    }

    public static let defaultVoice = "michael"

    /// The voices offered, in Settings → Voice's order, with their names there.
    public static let voices: [(id: String, name: String)] = [
        ("michael", "Michael"), ("alba", "Alba"), ("george", "George"), ("mary", "Mary"), ("vera", "Vera"),
    ]
}

public struct AppearanceInfo: Codable, Hashable, Sendable {
    public enum Theme: String, Codable, Sendable, CaseIterable { case system, light, dark }
    /// "coral", "ocean", "forest", "sunset", "lilac" or "mono"; a string so newer colors decode.
    public var theme: Theme
    public var avatarColor: String
    public init(theme: Theme = .system, avatarColor: String = "coral") {
        self.theme = theme
        self.avatarColor = avatarColor
    }
}

public struct BrowserSettingsInfo: Codable, Hashable, Sendable {
    /// "your-chrome", "chrome" or "chromium"; a string so newer engines decode.
    public var engine: String
    /// How the browser's profile began: "imported" (from the user's Chrome) or "fresh"; nil: not asked yet.
    public var profile: String?
    /// With profile "imported": the Chrome profile's name.
    public var importedFrom: String?
    /// "your-chrome": the Chrome profile folder the assistant works in; nil: the one Chrome opened with.
    public var chromeProfile: String?
    public init(engine: String = "chrome", profile: String? = nil, importedFrom: String? = nil, chromeProfile: String? = nil) {
        self.engine = engine
        self.profile = profile
        self.importedFrom = importedFrom
        self.chromeProfile = chromeProfile
    }
}

public struct PasscodeInfo: Codable, Hashable, Sendable {
    public var set: Bool
    /// Goes up whenever the passcode is set, changed, turned off or reset: this device's offline copy made
    /// for another version is stale. nil on servers from before it.
    public var version: Int?
    /// Too many wrong tries: no tries until then.
    public var lockedUntil: Int64?
}

public struct AppLockInfo: Codable, Hashable, Sendable {
    /// Lock after this long in the background; 0: every time the app opens.
    public var afterMinutes: Int
}

/// What the Mac app's keep-awake holds (its KeepAwake, design §4): only while this Mac runs the assistant. A move to
/// the cloud running ("Keep your Mac open and plugged in") keeps it awake whatever the setting
/// says and on battery too; otherwise the settings, on AC power only.
public enum KeepAwakeHold {
    public static func holds(hosting: Bool, migration: MigrationStatus?, onACPower: Bool, power: PowerInfo) -> (system: Bool, disk: Bool) {
        let plugged = hosting && onACPower
        return (hosting && migration?.isRunning == true || plugged && power.keepAwake, plugged && power.keepDiskAwake)
    }
}

/// settings.json `power`: what the Mac running KrewBot does while plugged in (its app holds it).
public struct PowerInfo: Codable, Hashable, Sendable {
    /// It doesn't go to sleep when idle.
    public var keepAwake: Bool
    /// Its disks don't sleep when idle.
    public var keepDiskAwake: Bool
    public init(keepAwake: Bool = false, keepDiskAwake: Bool = false) {
        self.keepAwake = keepAwake
        self.keepDiskAwake = keepDiskAwake
    }
}

/// A macOS permission or access KrewBot may ask for (Settings → Privacy & Security), as the Mac app reads
/// it without asking. The Mac app makes the list; the server relays it to the other devices.
public struct MacPermission: Codable, Hashable, Sendable, Identifiable {
    public enum State: String, Codable, Sendable {
        /// Granted.
        case on
        /// Not granted: turned off, or macOS doesn't say whether it was asked.
        case off
        case notAsked = "not-asked"
        /// macOS asks each time (a Keychain item, paste from other apps).
        case asks
        /// Can't be read without asking.
        case unknown

        public init(from decoder: Decoder) throws {
            self = State(rawValue: try decoder.singleValueContainer().decode(String.self)) ?? .unknown
        }
    }
    public var id: String
    public var name: String
    /// What KrewBot uses it for, in one line.
    public var purpose: String
    public var state: State
    /// A note on the state, e.g. why it can't be read now.
    public var detail: String?
    /// How the user turns it on and off (only macOS can, except Start at login).
    public var howTo: String
    /// Where it's changed: a System Settings pane, or Chrome's page.
    public var settingsUrl: String?
    /// Not asked yet, and the Mac app can show macOS's own prompt for it.
    public var canRequest: Bool?
    /// KrewBot turns it on and off itself (Start at login): a real switch.
    public var canToggle: Bool?
    public init(id: String, name: String, purpose: String, state: State, detail: String? = nil, howTo: String,
                settingsUrl: String? = nil, canRequest: Bool? = nil, canToggle: Bool? = nil) {
        self.id = id
        self.name = name
        self.purpose = purpose
        self.state = state
        self.detail = detail
        self.howTo = howTo
        self.settingsUrl = settingsUrl
        self.canRequest = canRequest
        self.canToggle = canToggle
    }

    /// What Computer use needs on this Mac: Accessibility and Screen Recording, then what Cua uses to rename a file:
    /// Finder control, and the folders it lists to check the new name (without them, macOS asks in the middle of the
    /// first such task).
    public static let desktop = ["accessibility", "screen-recording"] + desktopPrompts
    private static let desktopPrompts = ["automation-finder", "folder-desktop", "folder-documents", "folder-downloads"]

    /// The next prompt Computer use setup brings up now, while the person is at the Mac: once the first two are
    /// granted, each one macOS hasn't asked yet. Nil when there's none left, so each is asked once.
    public static func desktopAsk(_ permissions: [MacPermission]) -> String? {
        let state = { (id: String) in permissions.first { $0.id == id }?.state }
        guard state("accessibility") == .on, state("screen-recording") == .on else { return nil }
        return desktopPrompts.first { state($0) == .notAsked }
    }
}

/// mac.permissions: connected false when no Mac app is connected to tell.
public struct MacPermissionsResult: Codable, Sendable {
    public var connected: Bool
    public var permissions: [MacPermission]
}

/// Who runs web searches (named in Settings), and whether the Tavily fallback has a key.
public struct WebSearchInfo: Codable, Hashable, Sendable {
    public var service: String?
    public var tavilyKey: Bool
}

/// When a schedule fires: once at a local date-time, or on a 5-field cron, in the schedule's time zone.
public enum ScheduleWhen: Codable, Hashable, Sendable {
    case at(String)
    /// `skip`: local dates it doesn't run on, each a day ("2026-12-24") or an inclusive range ("2026-12-21/2027-01-03").
    case cron(String, skip: [String] = [])

    private enum Keys: String, CodingKey { case at, cron, skip }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: Keys.self)
        if let at = try c.decodeIfPresent(String.self, forKey: .at) { self = .at(at) }
        else {
            self = .cron(try c.decode(String.self, forKey: .cron), skip: try c.decodeIfPresent([String].self, forKey: .skip) ?? [])
        }
    }

    public func encode(to encoder: Encoder) throws {
        var c = encoder.container(keyedBy: Keys.self)
        switch self {
        case .at(let v): try c.encode(v, forKey: .at)
        case .cron(let v, let skip):
            try c.encode(v, forKey: .cron)
            if !skip.isEmpty { try c.encode(skip, forKey: .skip) }
        }
    }
}

public struct Schedule: Codable, Identifiable, Hashable, Sendable {
    /// Reminders only notify (apps schedule `upcoming` as local notifications); tasks run a prompt.
    public enum Kind: String, Codable, Sendable, OpenEnum { case reminder, task, unknown }
    public var id: String
    public var kind: Kind
    public var title: String
    public var prompt: String?
    public var chatId: String
    public var timeZone: String
    public var when: ScheduleWhen
    public var paused: Bool
    public var nextRunAt: Int64?
    public var lastRunAt: Int64?
    /// A task's last run in a few words ("no change", "couldn't sign in").
    public var lastResult: String?
    /// Its last runs that failed in a row, from the second on.
    public var failures: Int? = nil
    public var upcoming: [Int64]
    public var createdAt: Int64
    /// The agent created or changed this task since it was last opened in Schedules: highlighted there (#21).
    public var agentChange: ScheduleCardInfo.Change?
}

/// Who promised what by when: found in the person's mail, or told in the chat. The owner's only.
public struct NotedPromise: Codable, Identifiable, Hashable, Sendable {
    /// person: the person themselves.
    public enum By: String, Codable, Sendable, OpenEnum { case person, other, unknown }
    public enum Source: String, Codable, Sendable, OpenEnum { case mail, text, chat, unknown }
    public enum State: String, Codable, Sendable, OpenEnum { case open, done, removed, unknown }
    public var id: String
    public var by: By
    /// The other one's name, or address.
    public var who: String
    public var what: String
    /// By when, YYYY-MM-DD.
    public var day: String
    /// Belongs in Now: the person's own, from the day before until two days after.
    public var now: Bool
    /// The sentence it comes from, word for word.
    public var quote: String
    public var writtenAt: Int64
    public var from: Source
    public var sourceUrl: String?
    public var state: State
    /// Closed by the assistant: the sentence that settled it.
    public var keptQuote: String?
    /// Open, but a later mail may have settled it: "Is this done?"
    public var maybeDone: Bool?
    public var closedAt: Int64?
}

public struct TrackingItem: Codable, Identifiable, Hashable, Sendable {
    public enum State: String, Codable, Sendable, OpenEnum { case open, done, dismissed, unknown }
    public var id: String
    public var title: String
    public var status: String
    public var state: State
    public var urgent: Bool
    /// Local date, YYYY-MM-DD.
    public var dueDate: String?
    public var snoozedUntil: Int64?
    public var sourceRef: String?
    public var sourceUrl: String?
    public var sourceLabel: String?
    public var wikiPage: String?
    public var chatId: String
    public var createdAt: Int64
    public var updatedAt: Int64
    public var closedAt: Int64?
    /// "notices": the one question about account notices, "Were these you?". Its date is always today's (older apps
    /// sort it on top by it): never shown. Done means all were theirs.
    public var kind: String?
    /// With kind "notices", newest first.
    public var notices: [AccountNotice]?
    /// "person" or "assistant"; absent from before it was kept.
    public var addedBy: String?

    public var isAccountQuestion: Bool { kind == "notices" }
}

/// Something a mail says happened on one of the person's accounts.
public struct AccountNotice: Codable, Identifiable, Hashable, Sendable {
    public enum Answer: String, Codable, Sendable, OpenEnum { case mine, notMine = "not_mine", unknown }
    public var id: String
    /// What happened, to show: "New passkey".
    public var label: String
    /// The account's service; absent when the sender doesn't have that name.
    public var service: String?
    /// The mail's From address, shown as text, never as a link; absent when it couldn't be checked.
    public var sender: String?
    public var at: Int64
    /// Absent while open.
    public var answer: Answer?
}

/// Old open items asked about in one go. Nothing is closed without an answer.
public struct TrackingTidy: Codable, Hashable, Sendable {
    /// weekly: the assistant added them. first: once, for those from before it was kept who added what.
    public enum Kind: String, Codable, Sendable, OpenEnum { case first, weekly, unknown }
    public var kind: Kind
    public var itemIds: [String]
    public init(kind: Kind, itemIds: [String]) { self.kind = kind; self.itemIds = itemIds }
}

/// One line of "What I look for" on top of the Feed.
public struct FeedInterest: Codable, Identifiable, Hashable, Sendable {
    public var id: String
    public var text: String
    /// The person's own line; false: worked out from their chats.
    public var own: Bool

    /// Whether `text`, just added, is on the list beside this one, so this one can go. Not when the server read it as
    /// the same line ("- jazz" for "jazz"): then nothing was added, and removing this one would lose it.
    func isReplaced(by text: String, before: [FeedInterest], after: [FeedInterest]) -> Bool {
        after.contains { x in x.id != id && (x.text == text || !before.contains { $0.id == x.id }) }
    }
}

/// One Feed card: something worth knowing, tied to one real source.
public struct FeedPost: Codable, Identifiable, Hashable, Sendable {
    /// friend: a check-in's suggestion to ask a friend; its sourceUrl is a FriendAskLink.
    public enum SourceType: String, Codable, Sendable, OpenEnum { case gmail, calendar, web, app, friend, unknown }
    public enum Status: String, Codable, Sendable, OpenEnum { case active, hidden, tracked, unknown }
    public var id: String
    public var title: String
    public var body: String
    public var sourceType: SourceType
    public var sourceRef: String
    /// Opened when the card is tapped; it comes from the source, never from the model.
    public var sourceUrl: String?
    public var sourceLabel: String?
    public var status: Status
    /// "less" after "Less like this".
    public var feedback: String?
    public var trackingItemId: String?
    /// Web posts: the search that found the page (disclosed on the card).
    public var searchQuery: String?
    public var createdAt: Int64
    /// Later than `createdAt` → show "Updated".
    public var updatedAt: Int64
    public var isUpdated: Bool { updatedAt > createdAt }
}

/// Something the assistant offers to build or do for you (docs/localmuse/ideas.md, decided 2026-12-06): a personal
/// one written by the daily ideas pass, or one of the catalog that ships with the server.
/// The server never sends its `instructions` or `basis`.
public struct Idea: Codable, Identifiable, Hashable, Sendable {
    public enum Kind: String, Codable, Sendable { case personal, catalog }
    public enum State: String, Codable, Sendable { case new, started, dismissed, retired }
    /// `more` (More like this), or why it was dismissed (Not interested → Give feedback).
    public enum Feedback: String, Codable, CaseIterable, Sendable {
        case more
        case notRelevant = "not_relevant"
        case repetitive
        case tooSpecific = "too_specific"
        case dislike
        case hide

        /// The reasons Give feedback offers, in order.
        public static let dismissReasons: [Feedback] = [.notRelevant, .repetitive, .tooSpecific, .dislike, .hide]

        public var label: String {
            switch self {
            case .more: "More like this"
            case .notRelevant: "Not relevant"
            case .repetitive: "Too repetitive"
            case .tooSpecific: "Too specific"
            case .dislike: "I don't like it"
            case .hide: "I just want to hide it"
            }
        }
    }

    /// `idea_…` or `catalog:<slug>`.
    public var id: String
    public var kind: Kind
    /// Catalog ideas: the section they're listed under ("Everyday", "Mail and calendar"…).
    public var section: String?
    public var emoji: String
    /// First person: "I can…", "Give me X, I'll…".
    public var title: String
    /// The line under the title.
    public var summary: String
    public var howItWorks: String
    /// What it makes or does (1–4); the preview lets each be left out (ideas.start `skipParts`).
    public var parts: [IdeaPart]
    /// Offered in the first chat, lowest first (absent on the others and from older servers).
    public var starter: Int?
    public var state: State
    public var feedback: Feedback?
    public var feedbackText: String?
    /// The chat it was started in.
    public var chatId: String?
    public var startedAt: Int64?
    public var expiresAt: Int64?
    /// Absent on a catalog idea nobody has acted on yet (it has no row on the server).
    public var createdAt: Int64?
    public var updatedAt: Int64?

    /// Listed on the Ideas page: new or started (✓); dismissed and retired ones stay on the server only.
    public var isListed: Bool { state == .new || state == .started }
}

/// One thing an idea makes or does: a Space, a schedule, a To-do, an email, a memory note or a one-off task.
public struct IdeaPart: Codable, Hashable, Sendable {
    public enum Kind: String, Codable, Sendable {
        case space, schedule, todo, email, memory, task

        /// A kind from a newer server reads as a one-off task (design §3: never fail a list over one field).
        public init(from decoder: Decoder) throws {
            self = Kind(rawValue: try decoder.singleValueContainer().decode(String.self)) ?? .task
        }
    }
    public var kind: Kind
    public var title: String
    public var detail: String

    public init(kind: Kind, title: String, detail: String) {
        self.kind = kind
        self.title = title
        self.detail = detail
    }
}

/// A memory page the user reads and edits (design §7): SOUL.md, USER.md, MEMORY.md, NOW.md, or a person or topic's
/// `pages/<slug>.md` (memory.list).
public struct MemoryPageName: RawRepresentable, Codable, Hashable, Sendable {
    public var rawValue: String
    public init(rawValue: String) { self.rawValue = rawValue }

    /// Who the assistant is.
    public static let soul = Self(rawValue: "soul")
    /// Who the user is, and their preferences.
    public static let user = Self(rawValue: "user")
    /// The other lasting facts (the Feed's interests too).
    public static let memory = Self(rawValue: "memory")
    /// What's going on now: projects, commitments, open threads (rewritten nightly).
    public static let now = Self(rawValue: "now")
    /// The cards in Settings → KrewBot and the assistant's panel, as in Muse; the other pages are in Library → System files (Mac).
    public static let cards: [Self] = [.soul, .memory]

    public var fileName: String {
        switch rawValue {
        case "soul": "SOUL.md"
        case "user": "USER.md"
        case "memory": "MEMORY.md"
        case "now": "NOW.md"
        default: rawValue
        }
    }
}

/// A page of People & topics, best first (memory.list).
public struct MemoryPageEntry: Codable, Hashable, Sendable {
    public var page: MemoryPageName
    /// Its line 1: `<Name>: <summary>. Also: <other names>`, or the slug.
    public var title: String
}

public struct MemoryPageList: Codable, Hashable, Sendable {
    public var pages: [MemoryPageEntry]
}

/// Library → System files (Mac): a file or folder in the assistant's folder (~/KrewBot).
public struct SystemFile: Codable, Identifiable, Hashable, Sendable {
    public var name: String
    /// Relative to the assistant's folder, `/`-separated.
    public var path: String
    public var folder: Bool
    public var modifiedAt: Int64
    /// A file's size in bytes.
    public var size: Int?
    /// How many files and folders a folder holds.
    public var items: Int?
    public var id: String { path }
}

public struct SystemFileList: Codable, Hashable, Sendable {
    public var files: [SystemFile]
}

public struct SystemFileContent: Codable, Hashable, Sendable {
    public var revision: String?
    public var path: String
    public var size: Int
    /// Passed back on save: a change made since refuses it.
    public var modifiedAt: Int64
    /// nil: not a text file, or larger than 1 MB.
    public var text: String?
    /// False for a file that isn't text, and INDEX.md (rebuilt by the server).
    public var editable: Bool
}

public struct MemoryPageInfo: Codable, Hashable, Sendable {
    public var revision: String?
    public struct Change: Codable, Hashable, Sendable {
        public var revision: String?
        public var at: Int64
        public var summary: String
    }
    public var text: String
    /// When the page last changed, by anyone.
    public var changedAt: Int64?
    /// The assistant's latest edit, until the user edits or undoes it: shown with Undo.
    public var lastAgentChange: Change?
}

public struct Account: Codable, Identifiable, Hashable, Sendable {
    public enum Status: String, Codable, Sendable, OpenEnum { case ok, needsReconnect = "needs_reconnect", unknown }
    public var id: String
    public var provider: String
    public var email: String
    public var status: Status
    public var connectedAt: Int64
    /// The connections it's in ("imap"…); absent on servers from before connections.
    public var services: [String]?
}

/// The levels (decisions of 2026-11-15): allow is Always (runs on its own); ask waits for your OK each
/// time; deny is Off (the assistant can't).
public enum PermissionValue: String, Codable, Sendable, CaseIterable {
    case allow, ask, deny
    public var label: String {
        switch self {
        case .allow: "Always"
        case .ask: "Ask"
        case .deny: "Off"
        }
    }
}

/// One thing a connection lets the assistant do, and the user's choice (the server enforces it).
public struct ConnectionPermission: Codable, Identifiable, Hashable, Sendable {
    public enum Kind: String, Codable, Sendable, OpenEnum { case read, write, unknown }
    public var id: String
    public var title: String
    public var kind: Kind
    public var value: PermissionValue
    public var choices: [PermissionValue]
    public var note: String?
    /// Always is possible but not recommended: why (Send emails).
    public var warning: String?
}

/// A built-in connection (Settings → Connections): an Apple app on the Mac, or an accounts' service.
public struct ServiceConnection: Codable, Identifiable, Hashable, Sendable {
    public enum Group: String, Codable, Sendable, OpenEnum { case device, productivity, unknown }
    /// "apple_calendar", "imap"… (kept as text so newer servers' connections still decode).
    public var id: String
    public var name: String
    public var group: Group
    public var summary: String
    public var available: Bool
    public var connected: Bool
    public var usesAccounts: Bool
    public var accounts: [Account]
    public var permissions: [ConnectionPermission]
}

/// A Space (design §16): a self-contained page the agent built, in ~/KrewBot/spaces/<name>/.
public struct Space: Codable, Identifiable, Hashable, Sendable {
    public var name: String
    public var title: String
    public var pinned: Bool
    /// The page or its saved state last changed.
    public var updatedAt: Int64
    /// The page itself last changed: an open page reloads when this moves.
    public var pageUpdatedAt: Int64
    public var size: Int
    public var id: String { name }
}

/// A Space's page and what it saved (JSON text).
public struct SpacePage: Decodable, Sendable {
    public var space: Space
    public var html: String
    public var state: String?
}

/// What one friend's assistant may learn (docs/localmuse/friends.md): Spaces, a calendar level, a note and rules
/// (2026-11-30). The sources are the hard limit; `rules` narrow it further. Missing means the default:
/// on-request, calendar off, nothing chosen.
public struct FriendSharing: Codable, Hashable, Sendable {
    public enum Mode: String, Codable, CaseIterable, Sendable { case onRequest = "on-request", alsoProactive = "also-proactive" }
    public enum Calendar: String, Codable, CaseIterable, Sendable { case off, freeBusy = "free-busy", details }
    public var mode: Mode?
    public var calendar: Calendar?
    /// Spaces, by name.
    public var spaces: [String]?
    public var note: String?
    public var rules: String?
    /// Who the entry is for (informational, written by the server so settings.json reads by hand).
    public var label: String?

    public init(mode: Mode? = nil, calendar: Calendar? = nil, spaces: [String]? = nil, note: String? = nil,
                rules: String? = nil, label: String? = nil) {
        self.label = label
        self.mode = mode
        self.calendar = calendar
        self.spaces = spaces
        self.note = note
        self.rules = rules
    }

    /// "Shared with friends: Marco (free/busy), Ana (details)"; nil: none of them is shared the calendar.
    public static func calendarLine(_ friends: [Friend]) -> String? {
        let shared = friends.compactMap { f -> String? in
            switch f.sharing.calendar {
            case .freeBusy: "\(f.name) (free/busy)"
            case .details: "\(f.name) (details)"
            case .off, nil: nil
            }
        }
        return shared.isEmpty ? nil : "Shared with friends: " + shared.joined(separator: ", ")
    }

    /// The same sharing with defaults and empties left out, so two that share the same compare equal.
    public var normalized: FriendSharing {
        func list(_ l: [String]?) -> [String]? { l?.isEmpty == false ? l : nil }
        func text(_ t: String?) -> String? {
            let s = t?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            return s.isEmpty ? nil : s
        }
        return FriendSharing(mode: mode == .alsoProactive ? mode : nil, calendar: calendar == .off ? nil : calendar,
                             spaces: list(spaces), note: text(note), rules: text(rules))
    }
}

/// Another person's assistant (friends.md). `invited`: you opened their invite and their assistant hasn't
/// been reached yet (it's retried); `friends`: either side may ask. Removed friends aren't listed.
public struct Friend: Codable, Identifiable, Hashable, Sendable {
    public enum Status: String, Codable, Sendable, OpenEnum { case invited, friends, removed, unknown }
    public var id: String
    /// Your label for them (the invite's, or what you renamed them to).
    public var name: String
    /// The name their side gave, shown small under the label.
    public var theirName: String
    public var status: Status
    public var sharing: FriendSharing
    public var createdAt: Int64
    public var updatedAt: Int64
    /// The quiet line on their row: the last message either way, and the last week's questions each way. Nil:
    /// nothing said yet.
    public var activity: Activity?

    public struct Activity: Codable, Hashable, Sendable {
        public var lastAt: Int64
        public var askedYou: Int
        public var youAsked: Int

        /// "Asked you 3 times this week · last 2 hours ago"; just the time when the week was quiet.
        public func line(now: Date = Date()) -> String {
            let when = RelativeDateTimeFormatter().localizedString(for: Date(timeIntervalSince1970: Double(lastAt) / 1000), relativeTo: now)
            var parts: [String] = []
            if askedYou > 0 { parts.append("Asked you \(askedYou == 1 ? "once" : "\(askedYou) times") this week") }
            if youAsked > 0 { parts.append("you asked \(youAsked == 1 ? "once" : "\(youAsked) times")") }
            parts.append(parts.isEmpty ? "Last talked \(when)" : "last \(when)")
            return parts.joined(separator: " · ")
        }
    }
}

/// One message between your assistant and a friend's, for the friend's log.
public struct FriendMessage: Codable, Identifiable, Hashable, Sendable {
    public enum Direction: String, Codable, Sendable, OpenEnum { case `in`, out, unknown }
    public enum Kind: String, Codable, Sendable, OpenEnum { case ask, reply, waiting, end, unknown }
    public var id: String
    public var friendId: String
    public var conversationId: String?
    /// in: from their assistant; out: from yours.
    public var direction: Direction
    public var kind: Kind
    public var text: String
    public var createdAt: Int64
    /// out: their assistant has it (false: waiting to be delivered).
    public var delivered: Bool
}

/// One exchange with a friend's assistant. `out`: a side chat, started when you asked (its messages are the side
/// chat); `in`: their assistant asking yours.
public struct FriendConversation: Codable, Identifiable, Hashable, Sendable {
    public enum Direction: String, Codable, Sendable, OpenEnum { case `in`, out, unknown }
    public enum State: String, Codable, Sendable, OpenEnum { case open, waiting, done, unknown }
    public var id: String
    public var friendId: String
    public var direction: Direction
    public var state: State
    public var turns: Int
    /// out: what you asked your assistant to find out.
    public var request: String?
    /// out: what it relayed back to your chat when it ended.
    public var result: String?
    public var createdAt: Int64
    public var updatedAt: Int64
}

/// A link the agent (or outside content it read) supplied: opened only for http, https and mailto, never the app's
/// own `krewbot:` links, files or other apps' schemes (audit #48).
public enum AgentLink {
    public static func url(_ s: String?) -> URL? { url(s.flatMap { URL(string: $0) }) }
    public static func url(_ u: URL?) -> URL? {
        guard let u, ["http", "https", "mailto"].contains(u.scheme?.lowercased() ?? "") else { return nil }
        return u
    }
}

/// A Feed suggestion to ask a friend, `krewbot://friend-ask?f=<friend id>&m=<message>` (friends.md: the
/// check-in only suggests; the user edits the message and sends it with friends.ask).
public struct FriendAskLink: Hashable, Sendable {
    public let friendId: String
    public let message: String

    public init?(_ text: String) {
        guard let c = URLComponents(string: text.trimmingCharacters(in: .whitespacesAndNewlines)), c.scheme == "krewbot",
              c.host == "friend-ask", let f = c.queryItems?.first(where: { $0.name == "f" })?.value, !f.isEmpty else { return nil }
        friendId = f
        message = c.queryItems?.first(where: { $0.name == "m" })?.value ?? ""
    }
}

/// A friend invite link, `krewbot://friend?a=…&k=…&t=…&s=…&r=…&n=<name>` (friends.md "Transport"). The app
/// only tells it apart and reads the name to ask about; the server checks the rest (friends.useInvite).
public struct FriendInviteLink: Hashable, Sendable {
    public let link: String
    /// Whose assistant it is, as the invite names it.
    public let name: String?

    public init?(_ text: String) {
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard let c = URLComponents(string: trimmed), c.scheme == "krewbot", c.host == "friend",
              c.queryItems?.contains(where: { $0.name == "a" }) == true else { return nil }
        link = trimmed
        let n = c.queryItems?.first(where: { $0.name == "n" })?.value?.trimmingCharacters(in: .whitespacesAndNewlines)
        name = n?.isEmpty == false ? n : nil
    }
}

/// The servers of an IMAP/SMTP + CalDAV account ("Other" in the account form).
public struct MailServers: Codable, Hashable, Sendable {
    public struct Server: Codable, Hashable, Sendable {
        public var host: String
        public var port: Int
        /// TLS from the start; false means STARTTLS, required (no login in the clear).
        public var secure: Bool
        public init(host: String, port: Int, secure: Bool) { self.host = host; self.port = port; self.secure = secure }
    }
    public var imap: Server
    public var smtp: Server
    public var caldav: String?
    public init(imap: Server, smtp: Server, caldav: String?) { self.imap = imap; self.smtp = smtp; self.caldav = caldav }
    /// "IMAP imap.example.com:993, SMTP smtp.example.com:465, calendar https://…" (a mail-password card).
    public var summary: String {
        "IMAP \(imap.host):\(imap.port), SMTP \(smtp.host):\(smtp.port)" + (caldav.map { ", calendar \($0)" } ?? "")
    }
}

/// Providers with known servers (mirrors server/src/mail/presets.ts): the user only pastes an app password.
public struct MailPreset: Identifiable, Hashable, Sendable {
    public let id: String
    public let label: String
    public let appPasswordUrl: URL
    public static let all: [MailPreset] = [
        MailPreset(id: "icloud", label: "iCloud", appPasswordUrl: URL(string: "https://account.apple.com/account/manage")!),
        MailPreset(id: "yahoo", label: "Yahoo", appPasswordUrl: URL(string: "https://login.yahoo.com/account/security")!),
    ]
}

/// A skill folder in ~/KrewBot/skills (design §15).
public struct Skill: Codable, Identifiable, Hashable, Sendable {
    public var name: String
    public var description: String
    public var enabled: Bool
    public var id: String { name }
}

public struct LibraryItem: Codable, Identifiable, Hashable, Sendable {
    public enum Source: String, Codable, Sendable, OpenEnum { case workspace, attachment, unknown }
    /// `ws:<path>` or `att:<attachment id>`; also the key for `GET /library/<id>`.
    public var id: String
    public var source: Source
    public var name: String
    public var path: String?
    public var mime: String
    public var size: Int
    public var kind: AttachmentKind
    public var modifiedAt: Int64

    /// An attachment's item as the attachment it is (to attach it again); nil for a workspace file.
    public var attachment: Attachment? {
        guard source == .attachment, id.hasPrefix("att:") else { return nil }
        return Attachment(id: String(id.dropFirst(4)), name: name, mime: mime, size: size, kind: kind, createdAt: modifiedAt)
    }
}

public struct ChatSearchHit: Codable, Hashable, Sendable {
    public var chatId: String
    public var chatTitle: String
    public var messageId: String
    /// Matches are marked with [brackets].
    public var snippet: String
    public var createdAt: Int64
}

/// One search box over chats, Library files, Feed posts and Tracking (design §16).
public enum SearchHit: Decodable, Hashable, Identifiable, Sendable {
    case chat(ChatSearchHit)
    case library(LibraryItem)
    case feed(FeedPost)
    case tracking(TrackingItem)
    case unknown(String)

    private enum Keys: String, CodingKey { case kind, item, post }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: Keys.self)
        let kind = try c.decode(String.self, forKey: .kind)
        switch kind {
        case "chat": self = .chat(try ChatSearchHit(from: decoder))
        case "library": self = .library(try c.decode(LibraryItem.self, forKey: .item))
        case "feed": self = .feed(try c.decode(FeedPost.self, forKey: .post))
        case "tracking": self = .tracking(try c.decode(TrackingItem.self, forKey: .item))
        default: self = .unknown(kind)
        }
    }

    public var id: String {
        switch self {
        case .chat(let h): return "chat:\(h.messageId)"
        case .library(let i): return "library:\(i.id)"
        case .feed(let p): return "feed:\(p.id)"
        case .tracking(let i): return "tracking:\(i.id)"
        case .unknown(let k): return "unknown:\(k)"
        }
    }
}

public extension Int64 {
    /// Server times are Unix milliseconds.
    var date: Date { Date(timeIntervalSince1970: TimeInterval(self) / 1000) }
}

/// Any JSON value (a Mac tool call's arguments).
public indirect enum JSONValue: Codable, Hashable, Sendable {
    case string(String), number(Double), bool(Bool), object([String: JSONValue]), array([JSONValue]), null

    public init(from decoder: Decoder) throws {
        let c = try decoder.singleValueContainer()
        if c.decodeNil() { self = .null }
        else if let b = try? c.decode(Bool.self) { self = .bool(b) }
        else if let n = try? c.decode(Double.self) { self = .number(n) }
        else if let s = try? c.decode(String.self) { self = .string(s) }
        else if let a = try? c.decode([JSONValue].self) { self = .array(a) }
        else { self = .object(try c.decode([String: JSONValue].self)) }
    }

    public func encode(to encoder: Encoder) throws {
        var c = encoder.singleValueContainer()
        switch self {
        case .string(let s): try c.encode(s)
        case .number(let n):
            if n.rounded() == n, abs(n) < 9.0e15 { try c.encode(Int64(n)) } else { try c.encode(n) }
        case .bool(let b): try c.encode(b)
        case .object(let o): try c.encode(o)
        case .array(let a): try c.encode(a)
        case .null: try c.encodeNil()
        }
    }

    public var string: String? { if case .string(let s) = self { s } else { nil } }
    public var number: Double? { if case .number(let n) = self { n } else { nil } }
    public var bool: Bool? { if case .bool(let b) = self { b } else { nil } }
}

/// Live migration (design §17), as the source server sees it.
public struct MigrationStatus: Codable, Hashable, Sendable {
    public struct Check: Codable, Hashable, Sendable {
        public var name: String
        public var ok: Bool
        public var detail: String?
    }
    public var phase: String
    public var target: String?
    public var detail: String?
    public var checks: [Check]
    /// Moved to the cloud: when, in milliseconds (the Mac's local copy is kept, read-only, 7 days from then).
    public var movedAt: Int64?

    /// What the server calls the cloud as a move's target.
    public static let cloudTarget = "KrewBot cloud"
    public var isCloud: Bool { target == Self.cloudTarget }
    /// Setting up, copying, checking or switching: the Mac must stay awake.
    public var isRunning: Bool { ["setting_up", "copying", "checking", "ready", "handing_off"].contains(phase) }
    /// When the read-only local copy goes (7 days after the move).
    public var localCopyUntil: Date? { movedAt.map { Date(timeIntervalSince1970: Double($0) / 1000 + 7 * 86_400) } }
}

/// After a move to the cloud, this Mac's read-only local copy: until when it's kept, remembered
/// here since the app now connects to the cloud's assistant, which knows nothing of it.
public enum LocalCopy {
    private static let key = "localCopyUntil"
    public static var until: Date? {
        get { UserDefaults.standard.object(forKey: key) as? Date }
        set { if let newValue { UserDefaults.standard.set(newValue, forKey: key) } else { UserDefaults.standard.removeObject(forKey: key) } }
    }

    /// A copy is still kept here (its days not over): Settings → Account on the Mac offers to open it.
    public static func kept(now: Date = Date()) -> Bool { until.map { $0 > now } ?? false }
}

/// `migration.connectCredentials`: a pairing link (with the relay route and a ticket) for the host Mac's own
/// device on the new server, which the Mac pairs with through the relay; or, moved to the cloud, `join`: the Mac
/// joins the moved assistant through its owner's KrewBot account.
public struct MovedCredentials: Codable, Hashable, Sendable {
    public struct Join: Codable, Hashable, Sendable {
        public var aid: String
        public var key: PublicJWK
        public var relayUrl: String
        public var oh: String
    }

    public var serverId: String
    public var name: String
    public var link: String?
    public var join: Join?
}
