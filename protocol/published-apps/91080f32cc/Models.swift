// A snapshot of published iPhone build 31's Models.swift (commit 91080f32cc), comments removed: kept until that build is retired.
import Foundation

public enum Author: String, Codable, Sendable { case user, agent, system }

public struct Chat: Codable, Identifiable, Hashable, Sendable {
    public enum Kind: String, Codable, Sendable { case main, side }
    public var id: String
    public var kind: Kind
    public var title: String
    public var createdAt: Int64
    public var lastActivityAt: Int64
    public var archived: Bool
    public var unreadCount: Int
    public var busy: Bool
    public var preview: String?
}

public struct Worker: Codable, Identifiable, Hashable, Sendable {
    public enum State: String, Codable, Sendable { case waiting, running, done, stopped, failed }
    public var unended: Bool { state == .running || state == .waiting }
    public var id: String
    public var title: String
    public var chatId: String
    public var scheduleId: String?
    public var state: State
    public var startedAt: Int64
    public var endedAt: Int64?
    public var waitingFor: String?
    public var result: String?

    public var transcriptChat: Chat {
        Chat(id: id, kind: .side, title: title, createdAt: startedAt, lastActivityAt: endedAt ?? startedAt,
             archived: false, unreadCount: 0, busy: state == .running)
    }
}

public enum ToolStatus: String, Codable, Sendable {
    case running, done, error, awaitingApproval = "awaiting_approval", denied
}

public struct TextPart: Codable, Hashable, Sendable {
    public var text: String
    public var from: String?
    public var friend: FriendNote?

    public init(text: String, from: String? = nil, friend: FriendNote? = nil) {
        self.text = text
        self.from = from
        self.friend = friend
    }
}

public struct FriendNote: Codable, Hashable, Sendable {
    public enum Outcome: String, Codable, Sendable { case answer, needsYou = "needs-you", failed }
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

public enum AttachmentKind: String, Codable, Sendable { case image, file }

public struct ToolPart: Codable, Hashable, Sendable {
    public var toolCallId: String
    public var name: String
    public var rawName: String
    public var status: ToolStatus
    public var summary: String
    public var approvalId: Int?
    public var input: String?
    public var output: String?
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
    case stuck
    case bugReport = "bug_report"
    case freeLimit = "free_limit"
    case modelLimit = "model_limit"
}

public struct ModelLimitInfo: Codable, Hashable, Sendable {
    public var provider: String
    public var kind: String
    public var resetsAt: Double?

    public init(provider: String, kind: String, resetsAt: Double? = nil) {
        self.provider = provider
        self.kind = kind
        self.resetsAt = resetsAt
    }
}

public struct BugReportInfo: Codable, Hashable, Sendable {
    public var problem: String
    public var summary: String
    public var reference: String?
}

public struct BugReportContents: Codable, Hashable, Sendable {
    public struct Line: Codable, Hashable, Sendable {
        public var author: String
        public var at: String
        public var text: String
    }
    public var messages: [Line]
    public var log: [String]
}

public struct StuckInfo: Codable, Hashable, Sendable {
    public var on: String
}

public struct SettingsChangeInfo: Codable, Hashable, Sendable {
    public struct Change: Codable, Hashable, Sendable {
        public var key: String
        public var from: JSONValue?
        public var to: JSONValue?
    }
    public var changes: [Change]
    public var undoable: Bool
}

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
    public var critical: Bool
    public var error: String?
}

public struct NoticeInfo: Codable, Hashable, Sendable {
    public enum Level: String, Codable, Sendable { case info, warning }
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

public struct SetupCardInfo: Codable, Hashable, Sendable {
    public enum What: String, Codable, Sendable {
        case connection
        case iphone, mac, tailscale, model, passcode
        case webSearch = "web_search"
        case google, microsoft, mail
    }
    public var what: What
    public var reason: String
    public var connections: [String]?
    public var provider: String?

    public init(what: What, reason: String, connections: [String]? = nil, provider: String? = nil) {
        self.what = what
        self.reason = reason
        self.connections = connections
        self.provider = provider
    }

    public var isConnection: Bool { !connectionIds.isEmpty }

    public var connectionIds: [String] {
        switch what {
        case .connection: connections ?? []
        case .google: ["gmail", "google_calendar"]
        case .microsoft: ["outlook"]
        case .mail: ["imap"]
        default: []
        }
    }

    public static let composioIds: Set<String> = ["gmail", "google_calendar", "google_drive", "outlook"]
    public static let legacyNames: [String: String] = [
        "gmail": "Gmail", "google_calendar": "Google Calendar", "google_drive": "Google Drive", "outlook": "Outlook",
    ]
    public static let composioLine =
        "Gmail, Google Calendar, Google Drive and Outlook now connect through Composio: Settings → Connections → See all."
}

public struct MacAccessInfo: Codable, Hashable, Sendable {
    public var kind: String
    public var reason: String
    public var state: MacPermission.State?
}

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

public struct CookieImportInfo: Codable, Hashable, Sendable {
    public var browser: CookieBrowser
    public var site: String?
    public var reason: String
    public var imported: Int?
}

public struct Cookie: Codable, Hashable, Sendable {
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

public struct BrowserInfo: Codable, Identifiable, Hashable, Sendable {
    public var id: String
    public var chatId: String
    public var url: String
    public var title: String
    public var takenOver: Bool
    public var lastUsedAt: Int64
}

public struct BrowserCardInfo: Codable, Hashable, Sendable {
    public var id: String
    public var reason: String
    public var signup: String?
    public var botCheck: Bool?
}

public struct BrowserProfileInfo: Codable, Hashable, Sendable {
    public struct Profile: Codable, Hashable, Sendable, Identifiable {
        public var dir: String
        public var name: String
        public var email: String?
        public var id: String { dir }
    }
    public var profiles: [Profile]
    public var use: Bool?
    public var pick: Bool?
    public var chosen: String?
}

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
    public var borrowed: [String]?
    public var allowed: Bool?
    public var chosen: String?
    public var always: Bool?
    public var imported: Int?
}

public struct ChromeAccessInfo: Codable, Hashable, Sendable {
    public var problem: String
    public var missing: [String]?
    public var outcome: String?
}

public struct LoginCardInfo: Codable, Hashable, Sendable {
    public var browserId: String
    public var site: String
    public var saved: String?
    public var newPassword: Bool?
    public var current: Bool?
    public var rejected: String?
}

public struct ConnectorRequest: Codable, Hashable, Sendable {
    public enum Action: String, Codable, Sendable { case add, signin, reconnect, enable, composio, unavailable, addAccount }
    public var name: String
    public var url: String
    public var reason: String?
    public var logo: String?
    public var logoKey: String?
    public var action: Action?
    public var connectorId: String?
    public var accountId: String?
}

public struct ConnectorAccount: Codable, Identifiable, Hashable, Sendable {
    public var id: String
    public var label: String
    public var status: Connector.Status
    public var error: String?
}

public struct ConnectorTool: Codable, Identifiable, Hashable, Sendable {
    public var name: String
    public var title: String?
    public var description: String
    public var readOnly: Bool
    public var permission: PermissionValue?
    public var choice: PermissionValue?
    public var allowed: Bool
    public var id: String { name }
    public var effective: PermissionValue { permission ?? (allowed ? .allow : .ask) }
}

public struct Connector: Codable, Identifiable, Hashable, Sendable {
    public enum Status: String, Codable, Sendable { case ok, needsSignin = "needs_signin", error }
    public var id: String
    public var name: String
    public var url: String
    public var enabled: Bool
    public var status: Status
    public var error: String?
    public var logo: String?
    public var logoKey: String?
    public var kind: String?
    public var isComposio: Bool { kind == "composio" }
    public var choice: PermissionValue?
    public var tools: [ConnectorTool]
    public var accounts: [ConnectorAccount]?
    public var createdAt: Int64
}

public struct DirectoryApp: Codable, Identifiable, Hashable, Sendable {
    public enum Kind: String, Codable, Sendable { case mcp, composio }
    public var id: String
    public var name: String
    public var description: String
    public var kind: Kind
    public var url: String
    public var logo: String?
    public var logoKey: String?
    public var tested: Bool
    public var added: Bool
    public var needsComposio: Bool?
    public var popular: Bool?
}

public struct AppField: Codable, Identifiable, Hashable, Sendable {
    public var name: String
    public var label: String
    public var description: String?
    public var secret: Bool
    public var required: Bool
    public var id: String { name }
}

public enum VaultKind: String, Codable, Sendable { case login, secret }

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

public struct VaultEntry: Codable, Identifiable, Hashable, Sendable {
    public var name: String
    public var kind: VaultKind
    public var site: String?
    public var createdAt: Int64
    public var updatedAt: Int64
    public var lastUsedAt: Int64?
    public var id: String { name }
}

public struct CardPart: Codable, Hashable, Sendable {
    public var card: CardKind
    public var skill: String?
    public var undone: Bool?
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
    public var limit: ModelLimitInfo?
    public var done: Bool?
    public var declined: Bool?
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
            if let card = try? CardPart(from: decoder) { self = .card(card) } else { self = .unknown("card") }
        default: self = .unknown(type)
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
    public enum Status: String, Codable, Sendable { case streaming, complete, error }
    public var id: String
    public var chatId: String
    public var author: Author
    public var createdAt: Int64
    public var status: Status
    public var parts: [Part]
    public var error: String?
    public var clientMsgId: String? = nil

    public var text: String {
        parts.compactMap { if case .text(let t) = $0 { return t.text } else { return nil } }.joined()
    }
}

public struct Approval: Codable, Identifiable, Hashable, Sendable {
    public enum Status: String, Codable, Sendable { case pending, approved, rejected, expired, used }
    public var id: Int
    public var chatId: String
    public var parentChatId: String?
    public var tool: String
    public var action: String
    public var status: Status
    public var createdAt: Int64
    public var expiresAt: Int64
    public var decidedAt: Int64?
    public var critical: Bool?
    public var offersFullAccess: Bool?
    public var kind: String?
    public var scope: String?
    public var kindLabel: String?
    public var offersAlways: Bool?
    public var alwaysWarning: String?
    public var expiredReason: String?
    public var draft: String?
}

public struct AlwaysChoice: Codable, Hashable, Sendable, Identifiable {
    public var kind: String
    public var scope: String
    public var label: String
    public var createdAt: Int64
    public var id: String { "\(kind) \(scope)" }
}

public enum Platform: String, Codable, Sendable { case mac, iphone, cli }

public struct Device: Codable, Identifiable, Hashable, Sendable {
    public var id: String
    public var name: String
    public var platform: Platform
    public var isHost: Bool
    public var pairedAt: Int64
    public var lastSeenAt: Int64?
    public var connected: Bool
    public var relay: Bool?
    public var account: String?
    public var joinedVia: String?
    public var role: String?
    public var email: String?
    public var emailPrivate: Bool?
    public var shared: Bool?

    public var isGuest: Bool { role == "guest" || (role == nil && shared == true) }
    public var emailText: String? {
        guard let email else { return emailPrivate == true ? "Private email (via Apple)" : nil }
        return emailPrivate == true ? "Private email (via Apple)" : email
    }
}

public struct AssistantAccount: Codable, Hashable, Sendable {
    public struct Owner: Codable, Hashable, Sendable {
        public var oh: String
        public var root: String?
        public var setAt: Int64?
        public var hosted: Bool?
        public var autoJoin: Bool
    }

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

    public var publicJwk: PublicJWK
    public var owner: Owner?
    public var guests: [Guest]
    public var devices: [Member]
    public var log: [Log]
    public var removed: Int
}

public struct MaxDevices: Codable, Hashable, Sendable {
    public var mac: Int
    public var mobile: Int
    public init(mac: Int, mobile: Int) {
        self.mac = mac
        self.mobile = mobile
    }


    public func isFull(_ platform: Platform, among devices: [Device]) -> Bool {
        guard platform != .cli else { return false }
        let taken = devices.filter { !$0.isHost && $0.relay == true && $0.platform == platform }.count
        return taken >= (platform == .mac ? mac : mobile)
    }

    public var perAssistant: String { "\(Self.count(mac, "Mac", "Macs")) and \(Self.count(mobile, "iPhone or iPad", "iPhones or iPads")) per assistant" }

    static func count(_ k: Int, _ one: String, _ many: String) -> String { "\(k) \(k == 1 ? one : many)" }

    public func fullMessage(inDevices: Bool) -> String {
        let cap = "You can have \(Self.count(mac, "Mac", "Macs")) and \(Self.count(mobile, "iPhone or iPad", "iPhones or iPads")) on this assistant."
        return cap + (inDevices ? " Remove one in Devices first." : " Remove one on your Mac or your other iPhone first.")
    }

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

public enum ModelStatus: String, Codable, Sendable {
    case notConfigured = "not_configured", unknown, ok, needsReplacing = "needs_replacing"
}

public struct TailscaleState: Codable, Hashable, Sendable {
    public enum State: String, Codable, Sendable { case off, starting, needsLogin = "needs_login", running, error }
    public enum Via: String, Codable, Sendable { case system, bundled }
    public var state: State
    public var loginUrl: String?
    public var dnsName: String?
    public var error: String?
    public var via: Via?
    public var address: String?
    public var enabled: Bool?
}

public struct RelayStatus: Codable, Hashable, Sendable {
    public enum Link: String, Codable, Sendable { case off, connecting, ready, error }
    public var url: String?
    public var aid: String
    public var link: Link
    public var linkError: String?
    public var hosted: Bool?
    public var registeredBy: String?
    public var cloudUrl: String?
    public var byDevice: Bool?
    public struct Attest: Codable, Hashable, Sendable {
        public var kind: String
        public var exp: Double
    }
    public var attest: Attest?
    public struct Retry: Codable, Hashable, Sendable {
        public var at: Double
        public var error: String
    }
    public var retry: Retry?
    public var maxDevices: MaxDevices?

    public var banned: Bool { linkError == "assistant_banned" }

    public var macBanned: Bool { retry?.error == "device_banned" }

    public static let quietCodes: Set<String> = ["apple_unavailable", "identity_pool_full"]

    public var joinsByItself: Bool { byDevice == true && (retry.map { Self.quietCodes.contains($0.error) } ?? true) }

    public var joinCanBeTriedNow: Bool {
        byDevice == true && registeredBy == nil && ["unavailable", "apple_unavailable"].contains(retry?.error ?? "")
    }

    public var needsJoining: Bool {
        guard url != nil, registeredBy == nil, hosted != true, !banned, !macBanned else { return false }
        return !joinsByItself
    }
}

public struct CheckInSettings: Codable, Hashable, Sendable {
    public var enabled: Bool
    public var startHour: Int
    public var endHour: Int
    public var everyHours: Int
    public var lastRunAt: Int64?
}

public struct ServerInfo: Codable, Hashable, Sendable {
    public struct Model: Codable, Hashable, Sendable {
        public var provider: String?
        public var model: String?
        public var fastModel: String?
        public var voiceModel: String?
        public var status: ModelStatus
        public var engineDefault: String?
    }
    public var serverId: String
    public var assistantName: String
    public var userName: String?
    public var appearance: AppearanceInfo?
    public var voice: VoiceSettingsInfo?
    public var browser: BrowserSettingsInfo?
    public var version: String
    public var certFingerprint: String
    public var addresses: [String]
    public var fullAccess: Bool
    public var shareConversations: Bool?
    public var bugReports: Bool?
    public var setupDone: Bool
    public var headless: Bool
    public var model: Model
    public var tailscale: TailscaleState
    public var checkIn: CheckInSettings
    public var webSearch: WebSearchInfo
    public var passcode: PasscodeInfo?
    public var appLock: AppLockInfo?
    public var power: PowerInfo?
    public var macLocked: Bool?
    public var hosted: Bool?
    public var gatewayUrl: String?
    public var apps: AppsInfo?
    public var alpha: [AlphaFeature]?
}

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
    public var composioSignedIn: Bool?
}

public struct VoiceSettingsInfo: Codable, Hashable, Sendable {
    public var voice: String
    public var cellularDownload: Bool
    public init(voice: String = VoiceSettingsInfo.defaultVoice, cellularDownload: Bool = false) {
        self.voice = voice
        self.cellularDownload = cellularDownload
    }

    public static let defaultVoice = "michael"

    public static let voices: [(id: String, name: String)] = [
        ("michael", "Michael"), ("alba", "Alba"), ("george", "George"), ("mary", "Mary"), ("vera", "Vera"),
    ]
}

public struct AppearanceInfo: Codable, Hashable, Sendable {
    public enum Theme: String, Codable, Sendable, CaseIterable { case system, light, dark }
    public var theme: Theme
    public var avatarColor: String
    public init(theme: Theme = .system, avatarColor: String = "coral") {
        self.theme = theme
        self.avatarColor = avatarColor
    }
}

public struct BrowserSettingsInfo: Codable, Hashable, Sendable {
    public var engine: String
    public var profile: String?
    public var importedFrom: String?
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
    public var version: Int?
    public var lockedUntil: Int64?
}

public struct AppLockInfo: Codable, Hashable, Sendable {
    public var afterMinutes: Int
}

public enum KeepAwakeHold {
    public static func holds(hosting: Bool, migration: MigrationStatus?, onACPower: Bool, power: PowerInfo) -> (system: Bool, disk: Bool) {
        let plugged = hosting && onACPower
        return (hosting && migration?.isRunning == true || plugged && power.keepAwake, plugged && power.keepDiskAwake)
    }
}

public struct PowerInfo: Codable, Hashable, Sendable {
    public var keepAwake: Bool
    public var keepDiskAwake: Bool
    public init(keepAwake: Bool = false, keepDiskAwake: Bool = false) {
        self.keepAwake = keepAwake
        self.keepDiskAwake = keepDiskAwake
    }
}

public struct MacPermission: Codable, Hashable, Sendable, Identifiable {
    public enum State: String, Codable, Sendable {
        case on
        case off
        case notAsked = "not-asked"
        case asks
        case unknown

        public init(from decoder: Decoder) throws {
            self = State(rawValue: try decoder.singleValueContainer().decode(String.self)) ?? .unknown
        }
    }
    public var id: String
    public var name: String
    public var purpose: String
    public var state: State
    public var detail: String?
    public var howTo: String
    public var settingsUrl: String?
    public var canRequest: Bool?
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
}

public struct MacPermissionsResult: Codable, Sendable {
    public var connected: Bool
    public var permissions: [MacPermission]
}

public struct WebSearchInfo: Codable, Hashable, Sendable {
    public var service: String?
    public var tavilyKey: Bool
}

public enum ScheduleWhen: Codable, Hashable, Sendable {
    case at(String)
    case cron(String)

    private enum Keys: String, CodingKey { case at, cron }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: Keys.self)
        if let at = try c.decodeIfPresent(String.self, forKey: .at) { self = .at(at) }
        else { self = .cron(try c.decode(String.self, forKey: .cron)) }
    }

    public func encode(to encoder: Encoder) throws {
        var c = encoder.container(keyedBy: Keys.self)
        switch self {
        case .at(let v): try c.encode(v, forKey: .at)
        case .cron(let v): try c.encode(v, forKey: .cron)
        }
    }
}

public struct Schedule: Codable, Identifiable, Hashable, Sendable {
    public enum Kind: String, Codable, Sendable { case reminder, task }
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
    public var lastResult: String?
    public var upcoming: [Int64]
    public var createdAt: Int64
}

public struct TrackingItem: Codable, Identifiable, Hashable, Sendable {
    public enum State: String, Codable, Sendable { case open, done, dismissed }
    public var id: String
    public var title: String
    public var status: String
    public var state: State
    public var urgent: Bool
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
}

public struct FeedPost: Codable, Identifiable, Hashable, Sendable {
    public enum SourceType: String, Codable, Sendable { case gmail, calendar, web, app, friend }
    public enum Status: String, Codable, Sendable { case active, hidden, tracked }
    public var id: String
    public var title: String
    public var body: String
    public var sourceType: SourceType
    public var sourceRef: String
    public var sourceUrl: String?
    public var sourceLabel: String?
    public var status: Status
    public var feedback: String?
    public var trackingItemId: String?
    public var searchQuery: String?
    public var createdAt: Int64
    public var updatedAt: Int64
    public var isUpdated: Bool { updatedAt > createdAt }
}

public struct MemoryPageName: RawRepresentable, Codable, Hashable, Sendable {
    public var rawValue: String
    public init(rawValue: String) { self.rawValue = rawValue }

    public static let soul = Self(rawValue: "soul")
    public static let user = Self(rawValue: "user")
    public static let memory = Self(rawValue: "memory")
    public static let now = Self(rawValue: "now")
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

public struct MemoryPageEntry: Codable, Hashable, Sendable {
    public var page: MemoryPageName
    public var title: String
}

public struct MemoryPageList: Codable, Hashable, Sendable {
    public var pages: [MemoryPageEntry]
}

public struct SystemFile: Codable, Identifiable, Hashable, Sendable {
    public var name: String
    public var path: String
    public var folder: Bool
    public var modifiedAt: Int64
    public var size: Int?
    public var items: Int?
    public var id: String { path }
}

public struct SystemFileList: Codable, Hashable, Sendable {
    public var files: [SystemFile]
}

public struct SystemFileContent: Codable, Hashable, Sendable {
    public var path: String
    public var size: Int
    public var modifiedAt: Int64
    public var text: String?
    public var editable: Bool
}

public struct MemoryPageInfo: Codable, Hashable, Sendable {
    public struct Change: Codable, Hashable, Sendable {
        public var at: Int64
        public var summary: String
    }
    public var text: String
    public var changedAt: Int64?
    public var lastAgentChange: Change?
}

public struct Account: Codable, Identifiable, Hashable, Sendable {
    public enum Status: String, Codable, Sendable { case ok, needsReconnect = "needs_reconnect" }
    public var id: String
    public var provider: String
    public var email: String
    public var status: Status
    public var connectedAt: Int64
    public var services: [String]?
}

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

public struct ConnectionPermission: Codable, Identifiable, Hashable, Sendable {
    public enum Kind: String, Codable, Sendable { case read, write }
    public var id: String
    public var title: String
    public var kind: Kind
    public var value: PermissionValue
    public var choices: [PermissionValue]
    public var note: String?
    public var warning: String?
}

public struct ServiceConnection: Codable, Identifiable, Hashable, Sendable {
    public enum Group: String, Codable, Sendable { case device, productivity }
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

public struct Space: Codable, Identifiable, Hashable, Sendable {
    public var name: String
    public var title: String
    public var pinned: Bool
    public var updatedAt: Int64
    public var pageUpdatedAt: Int64
    public var size: Int
    public var id: String { name }
}

public struct SpacePage: Decodable, Sendable {
    public var space: Space
    public var html: String
    public var state: String?
}

public struct FriendSharing: Codable, Hashable, Sendable {
    public enum Mode: String, Codable, CaseIterable, Sendable { case onRequest = "on-request", alsoProactive = "also-proactive" }
    public enum Calendar: String, Codable, CaseIterable, Sendable { case off, freeBusy = "free-busy", details }
    public var mode: Mode?
    public var calendar: Calendar?
    public var spaces: [String]?
    public var note: String?
    public var rules: String?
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

public struct Friend: Codable, Identifiable, Hashable, Sendable {
    public enum Status: String, Codable, Sendable { case invited, friends, removed }
    public var id: String
    public var name: String
    public var theirName: String
    public var status: Status
    public var sharing: FriendSharing
    public var createdAt: Int64
    public var updatedAt: Int64
    public var activity: Activity?

    public struct Activity: Codable, Hashable, Sendable {
        public var lastAt: Int64
        public var askedYou: Int
        public var youAsked: Int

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

public struct FriendMessage: Codable, Identifiable, Hashable, Sendable {
    public enum Direction: String, Codable, Sendable { case `in`, out }
    public enum Kind: String, Codable, Sendable { case ask, reply, waiting, end }
    public var id: String
    public var friendId: String
    public var conversationId: String?
    public var direction: Direction
    public var kind: Kind
    public var text: String
    public var createdAt: Int64
    public var delivered: Bool
}

public struct FriendConversation: Codable, Identifiable, Hashable, Sendable {
    public enum Direction: String, Codable, Sendable { case `in`, out }
    public enum State: String, Codable, Sendable { case open, waiting, done }
    public var id: String
    public var friendId: String
    public var direction: Direction
    public var state: State
    public var turns: Int
    public var request: String?
    public var result: String?
    public var createdAt: Int64
    public var updatedAt: Int64
}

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

public struct FriendInviteLink: Hashable, Sendable {
    public let link: String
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

public struct MailServers: Codable, Hashable, Sendable {
    public struct Server: Codable, Hashable, Sendable {
        public var host: String
        public var port: Int
        public var secure: Bool
        public init(host: String, port: Int, secure: Bool) { self.host = host; self.port = port; self.secure = secure }
    }
    public var imap: Server
    public var smtp: Server
    public var caldav: String?
    public init(imap: Server, smtp: Server, caldav: String?) { self.imap = imap; self.smtp = smtp; self.caldav = caldav }
}

public struct MailPreset: Identifiable, Hashable, Sendable {
    public let id: String
    public let label: String
    public let appPasswordUrl: URL
    public static let all: [MailPreset] = [
        MailPreset(id: "icloud", label: "iCloud", appPasswordUrl: URL(string: "https://account.apple.com/account/manage")!),
        MailPreset(id: "yahoo", label: "Yahoo", appPasswordUrl: URL(string: "https://login.yahoo.com/account/security")!),
    ]
}

public struct Skill: Codable, Identifiable, Hashable, Sendable {
    public var name: String
    public var description: String
    public var enabled: Bool
    public var id: String { name }
}

public struct LibraryItem: Codable, Identifiable, Hashable, Sendable {
    public enum Source: String, Codable, Sendable { case workspace, attachment }
    public var id: String
    public var source: Source
    public var name: String
    public var path: String?
    public var mime: String
    public var size: Int
    public var kind: AttachmentKind
    public var modifiedAt: Int64

    public var attachment: Attachment? {
        guard source == .attachment, id.hasPrefix("att:") else { return nil }
        return Attachment(id: String(id.dropFirst(4)), name: name, mime: mime, size: size, kind: kind, createdAt: modifiedAt)
    }
}

public struct ChatSearchHit: Codable, Hashable, Sendable {
    public var chatId: String
    public var chatTitle: String
    public var messageId: String
    public var snippet: String
    public var createdAt: Int64
}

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
    var date: Date { Date(timeIntervalSince1970: TimeInterval(self) / 1000) }
}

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
    public var movedAt: Int64?

    public static let cloudTarget = "KrewBot cloud"
    public var isCloud: Bool { target == Self.cloudTarget }
    public var isRunning: Bool { ["setting_up", "copying", "checking", "ready", "handing_off"].contains(phase) }
    public var localCopyUntil: Date? { movedAt.map { Date(timeIntervalSince1970: Double($0) / 1000 + 7 * 86_400) } }
}

public enum LocalCopy {
    private static let key = "localCopyUntil"
    public static var until: Date? {
        get { UserDefaults.standard.object(forKey: key) as? Date }
        set { if let newValue { UserDefaults.standard.set(newValue, forKey: key) } else { UserDefaults.standard.removeObject(forKey: key) } }
    }

    public static func kept(now: Date = Date()) -> Bool { until.map { $0 > now } ?? false }
}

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
