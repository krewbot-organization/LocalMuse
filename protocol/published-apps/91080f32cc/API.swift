// A snapshot of published iPhone build 31's API.swift (commit 91080f32cc), comments removed: kept until that build is retired.
import Foundation

public struct ChatsResult: Decodable, Sendable { public let chats: [Chat] }
public struct ChatResult: Decodable, Sendable { public let chat: Chat }
public struct WorkersResult: Decodable, Sendable { public let workers: [Worker] }
public struct MessagesResult: Decodable, Sendable { public let messages: [Message]; public let hasMore: Bool }
public struct MessageResult: Decodable, Sendable { public let message: Message }
public struct BugReportPreviewResult: Decodable, Sendable { public let report: BugReportContents }
public struct ApprovalsResult: Decodable, Sendable { public let approvals: [Approval] }
public struct ApprovalResult: Decodable, Sendable { public let approval: Approval }
public struct DevicesResult: Decodable, Sendable { public let devices: [Device] }
public struct HitsResult: Decodable, Sendable { public let hits: [SearchHit] }
public struct InfoResult: Decodable, Sendable { public let info: ServerInfo }
public struct CatalogModel: Decodable, Sendable, Hashable, Identifiable {
    public let id: String
    public let name: String
    public let free: Bool
    public let privacy: Privacy?
    public let hostedIn: [String]?

    public struct Privacy: Decodable, Sendable, Hashable {
        public let keepsData: Bool
        public let note: String?
    }
}
struct ModelsResult: Decodable { let models: [CatalogModel] }
public struct SuggestedNameResult: Decodable, Sendable { public let name: String }
struct SuggestNameParams: Encodable { let avoid: [String] }
public struct UsageInfo: Decodable, Sendable, Equatable {
    public let today: [ModelUsage]
    public let month: [ModelUsage]
    public let chats: [ChatContext]
    public let compactAt: Int
    public let metricsHost: String?
    public let friends: FriendsTotals?

    public struct FriendsTotals: Decodable, Sendable, Equatable {
        public let today: FriendsUsage
        public let month: FriendsUsage
    }

    public struct FriendsUsage: Decodable, Sendable, Equatable {
        public let input: Int
        public let output: Int
        public let cacheRead: Int
        public let cacheWrite: Int
        public let runs: Int
        public var total: Int { input + output }
    }

    public struct ModelUsage: Decodable, Sendable, Equatable, Identifiable {
        public let engine: String
        public let model: String
        public let name: String?
        public let input: Int
        public let output: Int
        public let cacheRead: Int
        public let cacheWrite: Int
        public var id: String { "\(engine)/\(model)" }
        public var total: Int { input + output }

        public static func byModel(_ rows: [ModelUsage]) -> [ModelUsage] {
            var out: [ModelUsage] = []
            for r in rows {
                guard let i = out.firstIndex(where: { ($0.name ?? $0.model) == (r.name ?? r.model) }) else { out.append(r); continue }
                let m = out[i]
                out[i] = ModelUsage(engine: m.engine, model: m.model, name: m.name, input: m.input + r.input, output: m.output + r.output,
                                    cacheRead: m.cacheRead + r.cacheRead, cacheWrite: m.cacheWrite + r.cacheWrite)
            }
            return out
        }
    }

    public struct ChatContext: Decodable, Sendable, Equatable, Identifiable {
        public let chatId: String
        public let title: String
        public let engine: String
        public let model: String
        public let tokens: Int
        public let compactions: Int
        public let compactAt: Int?
        public let updatedAt: Int64
        public var id: String { chatId }
    }
}
public struct ModelHosting: Decodable, Sendable, Hashable {
    public let countries: [String]
    public let hosts: [Host]

    public struct Host: Decodable, Sendable, Hashable {
        public let name: String
        public let countries: [String]
    }
}
struct ModelHostingResult: Decodable { let hosting: ModelHosting? }
public struct TextResult: Decodable, Sendable { public let text: String }
public struct CancelResult: Decodable, Sendable { public let cancelled: Bool }
public struct OkResult: Decodable, Sendable { public let ok: Bool }
public struct PairingCode: Decodable, Sendable { public let code: String; public let expiresAt: Int64; public let link: String }
public struct SyncResult: Decodable, Sendable { public let events: [EventEnvelope]; public let resync: Bool; public let seq: Int }
public struct SchedulesResult: Decodable, Sendable { public let schedules: [Schedule] }
public struct ScheduleResult: Decodable, Sendable { public let schedule: Schedule }
public struct TrackingItemsResult: Decodable, Sendable { public let items: [TrackingItem] }
public struct TrackingItemResult: Decodable, Sendable { public let item: TrackingItem }
public struct AccountsResult: Decodable, Sendable {
    public let accounts: [Account]
}
struct ConnectionsResult: Decodable { let connections: [ServiceConnection] }
struct ConnectionResult: Decodable { let connection: ServiceConnection }
struct ConnectionPermissionParams: Encodable { let id: String; let permission: String; let value: PermissionValue }
struct ConnectionAccountParams: Encodable { let id: String; let accountId: String; let passcode: String? }
struct AccountResult: Decodable { let account: Account }
struct MailConnectParams: Encodable {
    let email: String
    let password: String
    let preset: String?
    let servers: MailServers?
    let username: String?
}
public struct URLResult: Decodable, Sendable { public let url: String }
public struct LibraryResult: Decodable, Sendable { public let items: [LibraryItem] }
struct SpacesResult: Decodable { let spaces: [Space] }
struct SpaceResult: Decodable { let space: Space }
struct SpaceStateParams: Encodable { let name: String; let state: String }
struct SpacePinParams: Encodable { let name: String; let pinned: Bool }
public struct FriendsResult: Decodable, Sendable { public let friends: [Friend] }
public struct FriendResult: Decodable, Sendable { public let friend: Friend }
public struct FriendInvite: Decodable, Sendable, Hashable { public let link: String; public let expiresAt: Int64 }
public struct FriendMessagesResult: Decodable, Sendable { public let messages: [FriendMessage] }
public struct FriendConversationsResult: Decodable, Sendable { public let conversations: [FriendConversation] }
public struct FriendConversationResult: Decodable, Sendable { public let conversation: FriendConversation }
public struct FriendOpenInvite: Decodable, Sendable, Hashable, Identifiable {
    public let id: String
    public let label: String
    public let createdAt: Int64
    public let expiresAt: Int64
}
public struct FriendInvitesResult: Decodable, Sendable { public let invites: [FriendOpenInvite] }
struct FriendInviteIdParams: Encodable { let id: String }
struct FriendIdParams: Encodable { let friendId: String }
struct FriendInviteParams: Encodable { let link: String }
struct FriendLabelParams: Encodable { let label: String }
struct FriendRenameParams: Encodable { let friendId: String; let name: String }
struct FriendAskParams: Encodable { let friendId: String; let message: String }
struct FriendSharingParams: Encodable { let friendId: String; let sharing: FriendSharing }
struct FriendMessagesParams: Encodable { let friendId: String; let conversationId: String?; let before: Int64?; let limit: Int? }
public struct SkillsResult: Decodable, Sendable { public let skills: [Skill] }
public struct VaultResult: Decodable, Sendable { public let entries: [VaultEntry] }
public struct ConnectorsResult: Decodable, Sendable { public let connectors: [Connector] }
public struct BrowsersResult: Decodable, Sendable { public let browsers: [BrowserInfo] }
public struct BrowserResult: Decodable, Sendable { public let browser: BrowserInfo }
public struct ConnectorResult: Decodable, Sendable { public let connector: Connector }
struct DirectoryResult: Decodable, Sendable { let apps: [DirectoryApp] }
struct LogoResult: Decodable, Sendable { let mime: String; let data: String }
public struct AppConnectResult: Decodable, Sendable {
    public let connector: Connector?
    public let authUrl: String?
    public let fields: [AppField]?
}
struct AppConnectParams: Encodable {
    let id: String
    let values: [String: String]?
    let messageId: String?
}
struct ComposioKeyParams: Encodable { let key: String? }
struct AuthUrlResult: Decodable, Sendable { let authUrl: String? }
public struct ConnectorSignIn: Decodable, Sendable {
    public let connector: Connector
    public let authUrl: String?
}
public struct FeedResult: Decodable, Sendable { public let posts: [FeedPost]; public let lastSeenAt: Int64? }
public struct FeedSeenResult: Decodable, Sendable { public let lastSeenAt: Int64 }
public struct FeedPostResult: Decodable, Sendable { public let post: FeedPost }
public struct FeedTrackResult: Decodable, Sendable { public let post: FeedPost; public let item: TrackingItem }

public enum ModelProvider: String, Codable, CaseIterable, Sendable {
    case claudeSubscription = "claude-subscription", chatgptSubscription = "chatgpt-subscription", anthropic, openai, openrouter, google
    case opencodeFree = "opencode-free"

    public var label: String {
        switch self {
        case .claudeSubscription: "Claude subscription"
        case .chatgptSubscription: "ChatGPT plan"
        case .anthropic: "Anthropic API"
        case .openai: "OpenAI"
        case .openrouter: "OpenRouter"
        case .google: "Google Gemini"
        case .opencodeFree: "Free models (OpenCode)"
        }
    }

    public var hostedIn: [String]? {
        switch self {
        case .claudeSubscription, .chatgptSubscription, .anthropic, .openai, .google: ["US"]
        case .openrouter, .opencodeFree: nil
        }
    }

    public var defaultModel: String? {
        switch self {
        case .claudeSubscription: nil
        case .chatgptSubscription: nil
        case .anthropic: "claude-opus-5-5"
        case .openai, .openrouter, .google: nil
        case .opencodeFree: "deepseek-v4.1-flash-free"
        }
    }

    public var needsModel: Bool { !signsIn && defaultModel == nil }
    public var defaultFastModel: String? {
        switch self {
        case .claudeSubscription, .anthropic: "claude-haiku-5-5"
        default: nil
        }
    }
    public static func displayName(_ id: String) -> String {
        let parts = id.split(separator: "-")
        guard parts.count >= 3, parts.count <= 4, parts[0] == "claude", parts[1].allSatisfy(\.isLetter),
              parts[2].allSatisfy(\.isNumber), parts.count == 3 || (parts[3].count <= 2 && parts[3].allSatisfy(\.isNumber)) else { return id }
        let version = parts.count == 4 ? "\(parts[2]).\(parts[3])" : String(parts[2])
        return "Claude \(parts[1].prefix(1).uppercased())\(parts[1].dropFirst()) \(version)"
    }
    public func fastModelDefault(chats: String) -> String? {
        let chats = chats.trimmingCharacters(in: .whitespaces)
        return defaultFastModel ?? (chats.isEmpty ? defaultModel : chats)
    }
    public var picksFromList: Bool { self == .claudeSubscription || self == .anthropic || self == .chatgptSubscription }
    public var offersDefaultModel: Bool { self != .chatgptSubscription }
    public var needsToken: Bool { self != .opencodeFree && self != .chatgptSubscription }
    public var signsIn: Bool { self == .claudeSubscription || self == .chatgptSubscription }
}

public extension Connection {
    func serverInfo() async throws -> ServerInfo { try await call("server.info") }
    func sync(since seq: Int) async throws -> SyncResult { try await call("sync.since", ["seq": seq]) }

    func chats(includeArchived: Bool = false) async throws -> [Chat] {
        try await call("chats.list", ["includeArchived": includeArchived], as: ChatsResult.self).chats
    }
    func workers() async throws -> [Worker] { try await call("workers.list", as: WorkersResult.self).workers }
    func stopWorker(_ id: String) async throws { _ = try await call("workers.stop", ["id": id], as: OkResult.self) }
    func watchWorker(_ id: String?) async throws {
        _ = try await call("workers.watch", id.map { ["id": $0] } ?? [:], as: OkResult.self)
    }
    func createChat(title: String? = nil) async throws -> Chat {
        try await call("chats.create", TitleParams(title: title), as: ChatResult.self).chat
    }
    func renameChat(_ chatId: String, title: String) async throws -> Chat {
        try await call("chats.rename", ["chatId": chatId, "title": title], as: ChatResult.self).chat
    }
    func archiveChat(_ chatId: String, archived: Bool) async throws -> Chat {
        try await call("chats.archive", ArchiveParams(chatId: chatId, archived: archived), as: ChatResult.self).chat
    }
    func deleteChat(_ chatId: String) async throws {
        _ = try await call("chats.delete", ["chatId": chatId], as: OkResult.self)
    }
    func markRead(_ chatId: String) async throws -> Chat {
        try await call("chats.markRead", ["chatId": chatId], as: ChatResult.self).chat
    }

    func messages(_ chatId: String, before: String? = nil, limit: Int = 50) async throws -> MessagesResult {
        try await call("messages.list", MessagesParams(chatId: chatId, before: before, limit: limit))
    }
    func send(_ chatId: String, text: String, attachmentIds: [String] = [], clientMsgId: String? = nil, via: String? = nil) async throws -> Message {
        let params = SendParams(chatId: chatId, text: text, attachmentIds: attachmentIds, timeZone: TimeZone.current.identifier, clientMsgId: clientMsgId, via: via)
        return try await call("messages.send", params, as: MessageResult.self).message
    }
    func cancelTurn(_ chatId: String) async throws -> Bool {
        try await call("turn.cancel", ["chatId": chatId], as: CancelResult.self).cancelled
    }

    func search(_ q: String) async throws -> [SearchHit] { try await call("search.query", ["q": q], as: HitsResult.self).hits }

    func approvals(pendingOnly: Bool = false) async throws -> [Approval] {
        try await call("approvals.list", pendingOnly ? ["status": "pending"] : [:], as: ApprovalsResult.self).approvals
    }
    func decide(_ id: Int, approve: Bool, fullAccess: Bool? = nil, always: Bool? = nil, text: String? = nil) async throws -> Approval {
        try await call("approvals.decide",
                       DecideParams(id: id, decision: approve ? "approve" : "reject", passcode: nil, fullAccess: fullAccess, always: always,
                                    text: text),
                       as: ApprovalResult.self).approval
    }
    func alwaysList() async throws -> [AlwaysChoice] { try await call("always.list", [String: String](), as: AlwaysResult.self).always }
    func backToAsk(kind: String, scope: String) async throws -> [AlwaysChoice] {
        try await call("always.backToAsk", BackToAskParams(kind: kind, scope: scope), as: AlwaysResult.self).always
    }

    func setPasscode(_ code: String, current: String?) async throws -> ServerInfo {
        try await call("passcode.set", PasscodeSetParams(code: code, current: current), as: InfoResult.self).info
    }
    func clearPasscode(current: String) async throws -> ServerInfo {
        try await call("passcode.clear", ["current": current], as: InfoResult.self).info
    }
    func verifyPasscode(_ code: String) async throws { _ = try await call("passcode.verify", ["code": code], as: OkResult.self) }
    func undoSettings(_ messageId: String) async throws -> ServerInfo {
        try await call("settings.undo", ["messageId": messageId], as: InfoResult.self).info
    }
    func submitSecret(_ messageId: String, value: String, passcode: String?) async throws -> Message {
        try await call("secrets.submit", SecretParams(messageId: messageId, value: value, passcode: passcode), as: MessageResult.self).message
    }

    func schedules() async throws -> [Schedule] { try await call("schedules.list", as: SchedulesResult.self).schedules }
    func setSchedulePaused(_ id: String, paused: Bool) async throws -> Schedule {
        try await call("schedules.setPaused", PausedParams(id: id, paused: paused), as: ScheduleResult.self).schedule
    }
    func deleteSchedule(_ id: String) async throws { _ = try await call("schedules.delete", ["id": id], as: OkResult.self) }
    func runScheduleNow(_ id: String) async throws { _ = try await call("schedules.runNow", ["id": id], as: OkResult.self) }

    func trackingItems() async throws -> [TrackingItem] { try await call("tracking.list", as: TrackingItemsResult.self).items }
    func setTrackingDone(_ id: String, done: Bool) async throws -> TrackingItem {
        try await call("tracking.setDone", DoneParams(id: id, done: done), as: TrackingItemResult.self).item
    }
    func snoozeTracking(_ id: String, until: Date) async throws -> TrackingItem {
        let params = SnoozeParams(id: id, until: Int64(until.timeIntervalSince1970 * 1000))
        return try await call("tracking.snooze", params, as: TrackingItemResult.self).item
    }
    func dismissTracking(_ id: String) async throws -> TrackingItem {
        try await call("tracking.dismiss", ["id": id], as: TrackingItemResult.self).item
    }

    func feed() async throws -> FeedResult { try await call("feed.list") }
    func markFeedSeen() async throws -> Int64 { try await call("feed.markSeen", as: FeedSeenResult.self).lastSeenAt }
    func hideFeedPost(_ id: String) async throws -> FeedPost { try await call("feed.hide", ["id": id], as: FeedPostResult.self).post }
    func lessLikeThis(_ id: String) async throws -> FeedPost { try await call("feed.lessLikeThis", ["id": id], as: FeedPostResult.self).post }
    func trackFeedPost(_ id: String) async throws -> FeedTrackResult { try await call("feed.track", ["id": id]) }

    func accounts() async throws -> AccountsResult { try await call("accounts.list") }
    func removeAccount(_ id: String, passcode: String? = nil) async throws { _ = try await call("accounts.remove", IdPass(id: id, passcode: passcode), as: OkResult.self) }
    func connections() async throws -> [ServiceConnection] { try await call("connections.list", as: ConnectionsResult.self).connections }
    func setConnectionPermission(_ id: String, _ permission: String, _ value: PermissionValue) async throws -> ServiceConnection {
        try await call("connections.setPermission", ConnectionPermissionParams(id: id, permission: permission, value: value), as: ConnectionResult.self).connection
    }
    func setConnectionEnabled(_ id: String, _ enabled: Bool) async throws -> ServiceConnection {
        try await call("connections.setEnabled", ConnectorToggle(id: id, enabled: enabled), as: ConnectionResult.self).connection
    }
    func removeConnectionAccount(_ id: String, accountId: String, passcode: String?) async throws -> ServiceConnection {
        try await call("connections.removeAccount", ConnectionAccountParams(id: id, accountId: accountId, passcode: passcode), as: ConnectionResult.self).connection
    }
    func disconnectConnection(_ id: String, passcode: String?) async throws -> ServiceConnection {
        try await call("connections.disconnect", IdPass(id: id, passcode: passcode), as: ConnectionResult.self).connection
    }
    internal func connectMail(_ p: MailConnectParams) async throws -> Account {
        try await call("accounts.connectMail", p, as: AccountResult.self).account
    }

    func library() async throws -> [LibraryItem] { try await call("library.list", as: LibraryResult.self).items }
    func spaces() async throws -> [Space] { try await call("spaces.list", as: SpacesResult.self).spaces }
    func space(_ name: String) async throws -> SpacePage { try await call("spaces.get", ["name": name], as: SpacePage.self) }
    func saveSpaceState(_ name: String, state: String) async throws -> Space {
        try await call("spaces.saveState", SpaceStateParams(name: name, state: state), as: SpaceResult.self).space
    }
    func setSpacePinned(_ name: String, pinned: Bool) async throws -> Space {
        try await call("spaces.setPinned", SpacePinParams(name: name, pinned: pinned), as: SpaceResult.self).space
    }
    func deleteSpace(_ name: String) async throws { _ = try await call("spaces.delete", ["name": name], as: OkResult.self) }

    func friends() async throws -> [Friend] { try await call("friends.list", as: FriendsResult.self).friends }
    func createFriendInvite(label: String) async throws -> FriendInvite {
        try await call("friends.createInvite", FriendLabelParams(label: label), as: FriendInvite.self)
    }
    func useFriendInvite(_ link: String) async throws -> Friend {
        try await call("friends.useInvite", FriendInviteParams(link: link), as: FriendResult.self).friend
    }
    func friendInvites() async throws -> [FriendOpenInvite] { try await call("friends.invites", as: FriendInvitesResult.self).invites }
    func cancelFriendInvite(_ id: String) async throws {
        _ = try await call("friends.cancelInvite", FriendInviteIdParams(id: id), as: OkResult.self)
    }
    func renameFriend(_ id: String, _ name: String) async throws -> Friend {
        try await call("friends.rename", FriendRenameParams(friendId: id, name: name), as: FriendResult.self).friend
    }
    func removeFriend(_ id: String) async throws { _ = try await call("friends.remove", FriendIdParams(friendId: id), as: OkResult.self) }
    func askFriend(_ id: String, _ message: String) async throws -> FriendConversation {
        try await call("friends.ask", FriendAskParams(friendId: id, message: message), as: FriendConversationResult.self).conversation
    }
    func friendConversations(_ id: String) async throws -> [FriendConversation] {
        try await call("friends.conversations", FriendIdParams(friendId: id), as: FriendConversationsResult.self).conversations
    }
    func setFriendSharing(_ id: String, _ sharing: FriendSharing) async throws -> Friend {
        try await call("friends.setSharing", FriendSharingParams(friendId: id, sharing: sharing), as: FriendResult.self).friend
    }
    func friendMessages(_ id: String, conversationId: String? = nil, before: Int64? = nil, limit: Int? = nil) async throws -> [FriendMessage] {
        try await call("friends.messages", FriendMessagesParams(friendId: id, conversationId: conversationId, before: before, limit: limit),
                       as: FriendMessagesResult.self).messages
    }
    func skills() async throws -> [Skill] { try await call("skills.list", as: SkillsResult.self).skills }
    func setSkillEnabled(_ name: String, _ enabled: Bool) async throws -> [Skill] {
        try await call("skills.setEnabled", SkillToggle(name: name, enabled: enabled), as: SkillsResult.self).skills
    }
    func browsers() async throws -> [BrowserInfo] { try await call("browsers.list", as: BrowsersResult.self).browsers }
    func watchBrowser(_ id: String) async throws { _ = try await call("browser.watch", ["id": id], as: OkResult.self) }
    func unwatchBrowser(_ id: String) async throws { _ = try await call("browser.unwatch", ["id": id], as: OkResult.self) }
    func takeOverBrowser(_ id: String) async throws -> BrowserInfo { try await call("browser.takeOver", ["id": id], as: BrowserResult.self).browser }
    func handBackBrowser(_ id: String) async throws -> BrowserInfo { try await call("browser.handBack", ["id": id], as: BrowserResult.self).browser }
    func browserInput(_ p: BrowserInput) async throws -> BrowserInputResult { try await call("browser.input", p, as: BrowserInputResult.self) }
    func closeBrowser(_ id: String) async throws { _ = try await call("browser.close", ["id": id], as: OkResult.self) }
    func declineCard(_ messageId: String) async throws -> Message {
        try await call("cards.decline", ["messageId": messageId], as: MessageResult.self).message
    }
    func retryCard(_ messageId: String) async throws -> Message {
        try await call("cards.retry", ["messageId": messageId], as: MessageResult.self).message
    }
    func browserLogin(_ p: BrowserLogin) async throws -> Message { try await call("browser.login", p, as: MessageResult.self).message }
    func answerSiteLogin(_ p: AnswerSiteLogin) async throws -> Message { try await call("browser.answerSiteLogin", p, as: MessageResult.self).message }
    func chooseBrowserProfile(_ p: ChooseBrowserProfile) async throws -> Message { try await call("browser.chooseProfile", p, as: MessageResult.self).message }
    func browserAccess(_ p: BrowserAccessParams) async throws -> Message { try await call("browser.access", p, as: MessageResult.self).message }
    func macRegister(tools: [String], messageId: String? = nil) async throws {
        _ = try await call("mac.register", MacRegister(tools: tools, messageId: messageId), as: OkResult.self)
    }
    func macResult(_ r: MacToolResult, callId: String) async throws {
        _ = try await call("mac.result", MacResultParams(callId: callId, text: r.text, isError: r.isError ? true : nil, image: r.image, needs: r.needs), as: OkResult.self)
    }
    func importCookies(_ p: ImportCookies) async throws -> ImportCookiesResult { try await call("browser.importCookies", p, as: ImportCookiesResult.self) }
    func connectors() async throws -> [Connector] { try await call("connectors.list", as: ConnectorsResult.self).connectors }
    func addConnector(_ p: ConnectorAdd) async throws -> ConnectorSignIn { try await call("connectors.add", p, as: ConnectorSignIn.self) }
    func connectorSignIn(_ id: String) async throws -> ConnectorSignIn { try await call("connectors.signIn", ["id": id], as: ConnectorSignIn.self) }
    func completeConnectorSignIn(_ callbackUrl: String) async throws -> Connector {
        try await call("connectors.completeSignIn", ["callbackUrl": callbackUrl], as: ConnectorResult.self).connector
    }
    func setConnectorEnabled(_ id: String, _ enabled: Bool) async throws -> Connector {
        try await call("connectors.setEnabled", ConnectorToggle(id: id, enabled: enabled), as: ConnectorResult.self).connector
    }
    func setConnectorToolAllowed(_ id: String, _ tool: String, _ allowed: Bool) async throws -> Connector {
        try await call("connectors.setToolAllowed", ConnectorToolToggle(id: id, tool: tool, allowed: allowed), as: ConnectorResult.self).connector
    }
    func setConnectorPermission(_ id: String, tool: String?, _ permission: PermissionValue?) async throws -> Connector {
        try await call("connectors.setPermission", ConnectorPermissionParams(id: id, tool: tool, permission: permission), as: ConnectorResult.self)
            .connector
    }
    func appDirectory(query: String?) async throws -> [DirectoryApp] {
        try await call("apps.directory", query.map { ["query": $0] } ?? [:], as: DirectoryResult.self).apps
    }
    func appLogo(_ key: String) async throws -> Data? {
        Data(base64Encoded: try await call("apps.logo", ["key": key], as: LogoResult.self).data)
    }
    func connectApp(_ id: String, values: [String: String]?, messageId: String?) async throws -> AppConnectResult {
        try await call("apps.connect", AppConnectParams(id: id, values: values, messageId: messageId), as: AppConnectResult.self)
    }
    func setUpComposio() async throws -> String? {
        try await call("apps.setUpComposio", as: AuthUrlResult.self).authUrl
    }
    func signOutComposio() async throws -> ServerInfo {
        try await call("apps.signOutComposio", as: InfoResult.self).info
    }
    func setComposioKey(_ key: String?) async throws -> ServerInfo {
        try await call("apps.setComposioKey", ComposioKeyParams(key: key), as: InfoResult.self).info
    }
    func removeConnector(_ id: String) async throws { _ = try await call("connectors.remove", ["id": id], as: OkResult.self) }
    func addConnectorAccount(_ id: String, values: [String: String]?, messageId: String?) async throws -> AppConnectResult {
        try await call("connectors.addAccount", AppConnectParams(id: id, values: values, messageId: messageId), as: AppConnectResult.self)
    }
    func vault() async throws -> [VaultEntry] { try await call("vault.list", as: VaultResult.self).entries }
    func setVault(_ p: VaultSave) async throws -> [VaultEntry] { try await call("vault.set", p, as: VaultResult.self).entries }
    func removeVault(_ name: String) async throws -> [VaultEntry] { try await call("vault.remove", ["name": name], as: VaultResult.self).entries }
    func undoSkill(messageId: String) async throws -> Message {
        try await call("skills.undo", ["messageId": messageId], as: MessageResult.self).message
    }
    func removeSkill(_ name: String) async throws -> [Skill] { try await call("skills.remove", ["name": name], as: SkillsResult.self).skills }
    func deleteLibraryItem(_ id: String) async throws { _ = try await call("library.delete", ["id": id], as: OkResult.self) }

    func devices() async throws -> [Device] { try await call("devices.list", as: DevicesResult.self).devices }
    func opened() async throws { _ = try await call("devices.opened", as: OkResult.self) }
    func usage() async throws -> UsageInfo { try await call("usage.get", as: UsageInfo.self) }
    func removeDevice(_ id: String, passcode: String? = nil) async throws { _ = try await call("devices.remove", DevicePass(deviceId: id, passcode: passcode), as: OkResult.self) }
    func setPushToken(_ p: PushTokenParams) async throws { _ = try await call("devices.setPushToken", p, as: OkResult.self) }
    func createPairingCode(passcode: String? = nil) async throws -> PairingCode { try await call("pairing.create", OnlyPass(passcode: passcode)) }
    func eraseServer(confirm: String) async throws { _ = try await call("server.erase", EraseParams(confirm: confirm), as: OkResult.self) }

    func setModel(_ provider: ModelProvider = .claudeSubscription, token: String?, model: String? = nil, fastModel: String? = nil,
                  voiceModel: String? = nil, passcode: String? = nil) async throws -> ServerInfo {
        let params = ModelParams(provider: provider.rawValue, token: token, model: model, fastModel: fastModel, voiceModel: voiceModel, passcode: passcode)
        return try await call("settings.setModel", params, as: InfoResult.self).info
    }
    func signInStart(_ provider: ModelProvider, here: Bool, passcode: String? = nil) async throws -> SignInStarted {
        try await call("settings.signIn.start", SignInStartParams(provider: provider.rawValue, here: here, passcode: passcode), as: SignInStarted.self)
    }
    func signInStatus(_ id: String) async throws -> SignInState {
        try await call("settings.signIn.status", ["id": id], as: SignInStateResult.self).state
    }
    func signInCode(_ id: String, code: String) async throws -> SignInState {
        try await call("settings.signIn.code", ["id": id, "code": code], as: SignInStateResult.self).state
    }
    func signInCancel(_ id: String) async throws {
        _ = try await call("settings.signIn.cancel", ["id": id], as: OkResult.self)
    }
    func listModels(_ provider: ModelProvider) async throws -> [CatalogModel] {
        try await call("settings.listModels", ["provider": provider.rawValue], as: ModelsResult.self).models
    }
    func modelHosting(_ provider: ModelProvider, model: String) async throws -> ModelHosting? {
        try await call("settings.modelHosting", ["provider": provider.rawValue, "model": model], as: ModelHostingResult.self).hosting
    }
    func setTavilyKey(_ key: String?) async throws -> ServerInfo {
        try await call("settings.setSearchKey", SearchKeyParams(service: "tavily", key: key), as: InfoResult.self).info
    }
    func setAssistantName(_ name: String) async throws -> ServerInfo {
        try await call("settings.setAssistantName", ["name": name], as: InfoResult.self).info
    }
    func suggestAssistantName(avoid: [String]) async throws -> String {
        try await call("settings.suggestAssistantName", SuggestNameParams(avoid: avoid), as: SuggestedNameResult.self).name
    }
    func setUserName(_ name: String) async throws -> ServerInfo {
        try await call("settings.setUserName", ["name": name], as: InfoResult.self).info
    }
    func setVoice(voice: String? = nil, cellularDownload: Bool? = nil) async throws -> ServerInfo {
        var params: [String: JSONValue] = [:]
        if let voice { params["voice"] = .string(voice) }
        if let cellularDownload { params["cellularDownload"] = .bool(cellularDownload) }
        return try await call("settings.setVoice", params, as: InfoResult.self).info
    }

    func setAppearance(theme: AppearanceInfo.Theme? = nil, avatarColor: String? = nil) async throws -> ServerInfo {
        var params: [String: String] = [:]
        if let theme { params["theme"] = theme.rawValue }
        if let avatarColor { params["avatarColor"] = avatarColor }
        return try await call("settings.setAppearance", params, as: InfoResult.self).info
    }
    func setBrowserEngine(_ engine: String) async throws -> ServerInfo {
        try await call("settings.setBrowser", ["engine": engine], as: InfoResult.self).info
    }
    func setBugReports(_ enabled: Bool) async throws -> ServerInfo {
        try await call("settings.setBugReports", EnabledParams(enabled: enabled), as: InfoResult.self).info
    }
    func sendBugReport(_ messageId: String, note: String?) async throws -> Message {
        try await call("bugReport.send", BugReportParams(messageId: messageId, note: note), as: MessageResult.self).message
    }
    func previewBugReport(_ messageId: String) async throws -> BugReportContents {
        try await call("bugReport.preview", ["messageId": messageId], as: BugReportPreviewResult.self).report
    }
    func setAlpha(_ id: String, enabled: Bool) async throws -> ServerInfo {
        try await call("settings.setAlpha", AlphaParams(id: id, enabled: enabled), as: InfoResult.self).info
    }
    func setShareConversations(_ enabled: Bool) async throws -> ServerInfo {
        try await call("settings.setShareConversations", EnabledParams(enabled: enabled), as: InfoResult.self).info
    }
    func systemSleep(waking: Bool) async throws {
        _ = try await call(waking ? "system.didWake" : "system.willSleep", EmptyParams(), as: OkResult.self)
    }
    func setPower(keepAwake: Bool? = nil, keepDiskAwake: Bool? = nil) async throws -> ServerInfo {
        try await call("settings.setPower", PowerParams(keepAwake: keepAwake, keepDiskAwake: keepDiskAwake), as: InfoResult.self).info
    }
    func macSetLocked(_ locked: Bool) async throws {
        _ = try await call("mac.setLocked", ["locked": locked], as: OkResult.self)
    }
    func macAccess(_ messageId: String, action: String) async throws -> Message {
        try await call("mac.access", ["messageId": messageId, "action": action], as: MessageResult.self).message
    }
    func macPermissions() async throws -> MacPermissionsResult { try await call("mac.permissions") }
    func setFullAccess(_ enabled: Bool, passcode: String? = nil) async throws -> ServerInfo {
        try await call("settings.setFullAccess", FullAccessParams(enabled: enabled, passcode: passcode), as: InfoResult.self).info
    }
    func setCheckIn(enabled: Bool? = nil, startHour: Int? = nil, endHour: Int? = nil, everyHours: Int? = nil) async throws -> ServerInfo {
        let params = CheckInParams(enabled: enabled, startHour: startHour, endHour: endHour, everyHours: everyHours)
        return try await call("settings.setCheckIn", params, as: InfoResult.self).info
    }
    func finishSetup() async throws -> ServerInfo { try await call("setup.finish", as: InfoResult.self).info }
    func migrationStatus() async throws -> MigrationStatus { try await call("migration.status", as: MigrationStatus.self) }
    func migrationConnectCredentials() async throws -> MovedCredentials { try await call("migration.connectCredentials", as: MovedCredentials.self) }
    func cloudMoveStart(maxDevices: MaxDevices, oh: String?) async throws -> CloudMoveStep {
        try await call("migration.cloud.start", CloudMoveStartParams(maxDevices: maxDevices, oh: oh), as: CloudMoveStep.self)
    }
    func cloudMoveCancel() async throws -> CloudMoveStep { try await call("migration.cloud.cancel", as: CloudMoveStep.self) }
    func cloudMoveAnswer(_ answer: AccountAnswer) async throws -> MigrationStatus {
        try await call("migration.cloud.answer", answer, as: MigrationStatus.self)
    }
    func memoryPage(_ page: MemoryPageName) async throws -> MemoryPageInfo { try await call("memory.get", ["page": page.rawValue]) }
    func setMemoryPage(_ page: MemoryPageName, text: String) async throws -> MemoryPageInfo {
        try await call("memory.set", ["page": page.rawValue, "text": text])
    }
    func undoMemoryPage(_ page: MemoryPageName) async throws -> MemoryPageInfo { try await call("memory.undo", ["page": page.rawValue]) }
    func memoryPages() async throws -> [MemoryPageEntry] { try await call("memory.list", as: MemoryPageList.self).pages }

    func systemFiles(in path: String) async throws -> [SystemFile] { try await call("files.list", ["path": path], as: SystemFileList.self).files }
    func systemFile(_ path: String) async throws -> SystemFileContent { try await call("files.get", ["path": path]) }
    func saveSystemFile(_ path: String, text: String, modifiedAt: Int64) async throws -> SystemFileContent {
        try await call("files.set", SaveSystemFileParams(path: path, text: text, modifiedAt: modifiedAt))
    }

    func tailscaleStatus() async throws -> TailscaleState { try await call("tailscale.status") }
    func relayStatus() async throws -> RelayStatus { try await call("relay.status") }
    func relayEnroll(publicJWK: PublicJWK, proof: String) async throws -> PairRelayRoute {
        try await call("relay.enroll", RelayEnrollParams(publicJwk: publicJWK, proof: proof))
    }
    func relayRegisterDevice(deviceCheck: String) async throws -> RelayStatus {
        try await call("relay.registerDevice", ["deviceCheck": deviceCheck])
    }
    func accountStatus() async throws -> AssistantAccount { try await call("account.status") }
    func tailscaleLogin(authKey: String? = nil) async throws -> TailscaleState {
        try await call("tailscale.login", AuthKeyParams(authKey: authKey))
    }
    func tailscaleSetEnabled(_ enabled: Bool) async throws -> TailscaleState {
        try await call("tailscale.setEnabled", EnabledParams(enabled: enabled))
    }
}

struct TitleParams: Encodable { let title: String? }
struct ArchiveParams: Encodable { let chatId: String; let archived: Bool }
struct MessagesParams: Encodable { let chatId: String; let before: String?; let limit: Int }
struct SendParams: Encodable { let chatId: String; let text: String; let attachmentIds: [String]; let timeZone: String; var clientMsgId: String? = nil; var via: String? = nil }
struct DecideParams: Encodable {
    let id: Int; let decision: String; let passcode: String?; let fullAccess: Bool?; let always: Bool?
    var text: String? = nil
}
struct EraseParams: Encodable { let confirm: String }
struct BackToAskParams: Encodable { let kind: String; let scope: String }
public struct AlwaysResult: Decodable, Sendable { public let always: [AlwaysChoice] }
struct SignInStartParams: Encodable { let provider: String; let here: Bool; let passcode: String? }
struct SignInStateResult: Decodable { let state: SignInState }
public struct SignInStarted: Decodable, Sendable { public let id: String; public let state: SignInState }

public enum SignInState: Decodable, Sendable, Equatable {
    case waiting(url: URL, userCode: String?, canPasteCode: Bool)
    case done(model: String?)
    case failed(String)

    enum CodingKeys: String, CodingKey { case phase, url, userCode, canPasteCode, model, error }
    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        switch try c.decode(String.self, forKey: .phase) {
        case "waiting":
            self = .waiting(url: try c.decode(URL.self, forKey: .url), userCode: try c.decodeIfPresent(String.self, forKey: .userCode),
                            canPasteCode: try c.decode(Bool.self, forKey: .canPasteCode))
        case "done": self = .done(model: try c.decodeIfPresent(String.self, forKey: .model))
        default: self = .failed(try c.decodeIfPresent(String.self, forKey: .error) ?? "The sign-in failed.")
        }
    }
}

extension SignInState {
    public func after(_ error: Error) -> SignInState {
        if case ConnectionError.rpc(_, let message) = error { return .failed(message) }
        return self
    }
}

public enum SignInCode {
    public static func cleaned(_ text: String) -> String { text.filter { !$0.isWhitespace } }

    public static func looksLikeClaude(_ text: String) -> Bool {
        let parts = cleaned(text).split(separator: "#", omittingEmptySubsequences: false)
        let urlSafe = CharacterSet(charactersIn: "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_")
        func ok(_ s: Substring, min: Int) -> Bool { s.count >= min && s.unicodeScalars.allSatisfy(urlSafe.contains) }
        return parts.count == 2 && ok(parts[0], min: 20) && ok(parts[1], min: 8)
    }

    public static func pasted(_ text: String) -> (field: String, send: Bool) {
        looksLikeClaude(text) ? (cleaned(text), true) : (text.trimmingCharacters(in: .whitespacesAndNewlines), false)
    }
}

struct ModelParams: Encodable { let provider: String; let token: String?; let model: String?; let fastModel: String?; let voiceModel: String?; let passcode: String? }
struct PasscodeSetParams: Encodable { let code: String; let current: String? }
struct SecretParams: Encodable { let messageId: String; let value: String; let passcode: String? }
struct IdPass: Encodable { let id: String; let passcode: String? }
public struct PushTokenParams: Encodable, Sendable {
    public enum Environment: String, Encodable, Sendable { case sandbox, production }
    public let token: String?
    public let environment: Environment
    public let topic: String
    public let grant: String?
    public init(token: String?, environment: Environment, topic: String, grant: String? = nil) {
        self.token = token
        self.environment = environment
        self.topic = topic
        self.grant = grant
    }
}
struct DevicePass: Encodable { let deviceId: String; let passcode: String? }
struct OnlyPass: Encodable { let passcode: String? }
struct FullAccessParams: Encodable { let enabled: Bool; let passcode: String? }
struct CheckInParams: Encodable { let enabled: Bool?; let startHour: Int?; let endHour: Int?; let everyHours: Int? }
struct PausedParams: Encodable { let id: String; let paused: Bool }
struct DoneParams: Encodable { let id: String; let done: Bool }
struct SnoozeParams: Encodable { let id: String; let until: Int64 }
struct AuthKeyParams: Encodable { let authKey: String? }
struct RelayEnrollParams: Encodable { let publicJwk: PublicJWK; let proof: String }
struct EnabledParams: Encodable { let enabled: Bool }
struct AlphaParams: Encodable { let id: String; let enabled: Bool }
struct BugReportParams: Encodable { let messageId: String; let note: String? }
struct PowerParams: Encodable { let keepAwake: Bool?; let keepDiskAwake: Bool? }

struct SearchKeyParams: Encodable {
    let service: String
    let key: String?
}

struct SkillToggle: Encodable {
    let name: String
    let enabled: Bool
}

public struct VaultSave: Encodable, Sendable {
    public var name: String
    public var kind: VaultKind
    public var site: String?
    public var value: String?
    public var username: String?
    public var password: String?
    public var messageId: String?

    public init(name: String, kind: VaultKind, site: String? = nil, value: String? = nil, username: String? = nil, password: String? = nil, messageId: String? = nil) {
        self.name = name
        self.kind = kind
        self.site = site
        self.value = value
        self.username = username
        self.password = password
        self.messageId = messageId
    }
}

public struct ConnectorAdd: Encodable, Sendable {
    public var url: String
    public var name: String?
    public var clientId: String?
    public var clientSecret: String?
    public var messageId: String?
    public var untested: Bool?

    public init(url: String, name: String? = nil, clientId: String? = nil, clientSecret: String? = nil, messageId: String? = nil, untested: Bool? = nil) {
        self.untested = untested
        self.url = url
        self.name = name
        self.clientId = clientId
        self.clientSecret = clientSecret
        self.messageId = messageId
    }
}

struct ConnectorToggle: Encodable {
    let id: String
    let enabled: Bool
}

struct ConnectorToolToggle: Encodable {
    let id: String
    let tool: String
    let allowed: Bool
}

struct ConnectorPermissionParams: Encodable {
    let id: String
    let tool: String?
    let permission: PermissionValue?
    enum CodingKeys: String, CodingKey { case id, tool, permission }
    func encode(to encoder: Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        try c.encode(id, forKey: .id)
        try c.encodeIfPresent(tool, forKey: .tool)
        try c.encode(permission, forKey: .permission)
    }
}

public struct BrowserInput: Encodable, Sendable {
    public enum Kind: String, Encodable, Sendable { case click, down, move, up, scroll, key, text, copy, cut, paste, selectAll, word }
    public var id: String
    public var kind: Kind
    public var x: Double?
    public var y: Double?
    public var clicks: Int?
    public var deltaY: Double?
    public var key: String?
    public var text: String?

    public init(id: String, kind: Kind, x: Double? = nil, y: Double? = nil, clicks: Int? = nil, deltaY: Double? = nil, key: String? = nil, text: String? = nil) {
        self.id = id
        self.kind = kind
        self.x = x
        self.y = y
        self.clicks = clicks
        self.deltaY = deltaY
        self.key = key
        self.text = text
    }
}

public struct BrowserInputResult: Decodable, Sendable {
    public let ok: Bool
    public let typing: Bool?
    public let selected: Bool?
    public let copied: String?
}

public struct BrowserAccessParams: Encodable, Sendable {
    public var messageId: String
    public var action: String
    public init(messageId: String, action: String) {
        self.messageId = messageId
        self.action = action
    }
}

public struct AnswerSiteLogin: Encodable, Sendable {
    public struct Borrow: Encodable, Sendable {
        public var browser: CookieBrowser
        public var profile: String
    }
    public var messageId: String
    public var browser: CookieBrowser?
    public var profile: String?
    public var always: Bool?
    public var borrow: [Borrow]?
}

public struct ChooseBrowserProfile: Encodable, Sendable {
    public var messageId: String
    public var profile: String?
    public var profiles: [String]?
    public init(messageId: String, profile: String? = nil, profiles: [String]? = nil) {
        self.messageId = messageId
        self.profile = profile
        self.profiles = profiles
    }
}

public struct BrowserLogin: Encodable, Sendable {
    public var messageId: String
    public var useSaved: Bool?
    public var username: String?
    public var password: String?
    public var saveAs: String?
    public var newPassword: String?

    public init(messageId: String, useSaved: Bool? = nil, username: String? = nil, password: String? = nil, saveAs: String? = nil, newPassword: String? = nil) {
        self.messageId = messageId
        self.useSaved = useSaved
        self.username = username
        self.password = password
        self.saveAs = saveAs
        self.newPassword = newPassword
    }
}

struct MacRegister: Encodable { let tools: [String]; let messageId: String? }
struct MacResultParams: Encodable { let callId: String; let text: String; let isError: Bool?; let image: MacToolResult.Image?; var needs: String? = nil }

public struct MacToolResult: Sendable, Equatable {
    public struct Image: Encodable, Sendable, Equatable { public let data: String; public let mimeType: String }
    public var text: String
    public var isError: Bool
    public var image: Image?
    public var needs: String?

    public init(text: String, isError: Bool = false, image: Image? = nil, needs: String? = nil) {
        self.text = text
        self.isError = isError
        self.image = image
        self.needs = needs
    }

    public static func needs(_ kind: String) -> MacToolResult {
        MacToolResult(text: "This needs \(kind) on the Mac, which macOS hasn't granted yet.", isError: true, needs: kind)
    }

    public static func error(_ text: String) -> MacToolResult { MacToolResult(text: text, isError: true) }
    public static func jpeg(_ data: Data, text: String) -> MacToolResult { MacToolResult(text: text, image: Image(data: data.base64EncodedString(), mimeType: "image/jpeg")) }
}

public struct ImportCookies: Encodable, Sendable {
    public var messageId: String?
    public var browser: CookieBrowser
    public var site: String?
    public var cookies: [Cookie]
}
public struct ImportCookiesResult: Decodable, Sendable { public let imported: Int; public let message: Message? }

public extension ModelProvider {
    static let freeModelsNote = "Free for a limited time. The default model keeps nothing and isn't trained on your chats; some other free models keep data, and Settings → Model says which. Web search uses Exa, which needs no key."
}

struct CloudMoveStartParams: Encodable {
    var maxDevices: MaxDevices
    var oh: String?
}

public struct CloudMoveStep: Decodable, Sendable {
    public struct Send: Decodable, Sendable {
        public let move: String
        public let key: JSONValue
    }
    public let status: MigrationStatus
    public let send: Send?
}

private struct SaveSystemFileParams: Encodable {
    var path: String
    var text: String
    var modifiedAt: Int64
}
