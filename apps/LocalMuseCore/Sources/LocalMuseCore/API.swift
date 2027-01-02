// Typed wrappers for every RPC method (mirrors server/src/protocol/methods.ts).
import Foundation

struct UsagePassResult: Decodable, Sendable { let pass: String }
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
/// A model a provider offers (settings.listModels).
public struct CatalogModel: Decodable, Sendable, Hashable, Identifiable {
    public let id: String
    public let name: String
    public let free: Bool
    /// What the model's provider does with what it's sent, when known (OpenCode's free models).
    public let privacy: Privacy?
    /// Where it runs, when the list says (OpenCode's free models): ISO 3166 country codes, or "EU".
    public let hostedIn: [String]?

    public struct Privacy: Decodable, Sendable, Hashable {
        public let keepsData: Bool
        public let note: String?
    }
}
struct ModelsResult: Decodable { let models: [CatalogModel] }
/// `settings.suggestAssistantName`: a generated name to offer, not saved.
public struct SuggestedNameResult: Decodable, Sendable { public let name: String }
struct SuggestNameParams: Encodable { let avoid: [String] }
/// Settings → Usage (usage.get): tokens used today and this month by model, and each chat's context now.
public struct UsageInfo: Decodable, Sendable, Equatable {
    public let today: [ModelUsage]
    public let month: [ModelUsage]
    public let chats: [ChatContext]
    /// The most context an engine keeps before compacting: for a chat whose own point isn't known.
    public let compactAt: Int
    /// The host usage metrics are pushed to; nil: not sent.
    public let metricsHost: String?
    /// What friend sessions used (answering friends, side chats, drafts): already in today and month, shown on its
    /// own line (friends.md, 2026-11-25). Nil: none this month.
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
        /// The model's name where the server knows it; else show `model`.
        public let name: String?
        public let input: Int
        public let output: Int
        public let cacheRead: Int
        public let cacheWrite: Int
        public var id: String { "\(engine)/\(model)" }
        /// New tokens: what was sent fresh and what came back (cache reads are the same context read again).
        public var total: Int { input + output }

        /// One row per model as shown: the same model used on two engines is added up, not listed twice.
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
        /// Where its engine compacts it; nil: not known yet.
        public let compactAt: Int?
        public let updatedAt: Int64
        public var id: String { chatId }
    }
}
/// Where a listed model may run (settings.modelHosting): every host it may be sent to, and their countries.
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
public struct RunsResult: Decodable, Sendable { public let runs: [Worker]; public let hasMore: Bool }
struct RunsParams: Encodable { let id: String; let before: String?; let limit: Int }
public struct ScheduleResult: Decodable, Sendable { public let schedule: Schedule }
public struct TrackingItemsResult: Decodable, Sendable { public let items: [TrackingItem] }
public struct TrackingListResult: Decodable, Sendable {
    public let items: [TrackingItem]
    /// Old items to ask about now.
    public let tidy: TrackingTidy?
    /// The page sorts into Now, Later and Old; absent on servers from before that.
    public let groups: Bool?
}
public struct TrackingItemResult: Decodable, Sendable { public let item: TrackingItem }
/// Whether promises are looked for in `mail` and in `texts`, and when a look last saw all the texts; nil where there's no such switch.
public struct PromisesFinding: Decodable, Equatable, Sendable { public var mail: Bool?; public var texts: Bool?; public var textsLookedAt: Int64? }
public struct AccountsResult: Decodable, Sendable {
    public let accounts: [Account]
}
struct ConnectionsResult: Decodable { let connections: [ServiceConnection] }
struct ConnectionResult: Decodable { let connection: ServiceConnection }
struct ConnectionPermissionParams: Encodable { let id: String; let permission: String; let value: PermissionValue }
struct ConnectionAccountParams: Encodable { let id: String; let accountId: String; let passcode: String? }
struct AccountResult: Decodable { let account: Account }
/// `accounts.connectMail`: a preset id, or the servers for "Other".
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
/// A one-time friend invite: the link (for a QR code or a message) and when it runs out (24 hours).
public struct FriendInvite: Decodable, Sendable, Hashable { public let link: String; public let expiresAt: Int64 }
public struct FriendMessagesResult: Decodable, Sendable { public let messages: [FriendMessage] }
public struct FriendConversationsResult: Decodable, Sendable { public let conversations: [FriendConversation] }
public struct FriendConversationResult: Decodable, Sendable { public let conversation: FriendConversation }
/// An invite of yours nobody has opened yet (friends.md, 2026-11-27): `id` cancels it.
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
/// `apps.connect`: the sign-in page to open, or the fields to ask for, or the app (connected).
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
/// After adding or signing in: open `authUrl` (if any) to sign in; it returns to krewbot://oauth/callback.
public struct ConnectorSignIn: Decodable, Sendable {
    public let connector: Connector
    public let authUrl: String?
}
public struct FeedResult: Decodable, Sendable { public let posts: [FeedPost]; public let lastSeenAt: Int64? }
public struct FeedSeenResult: Decodable, Sendable { public let lastSeenAt: Int64 }
public struct FeedInterestsResult: Decodable, Sendable { public let interests: [FeedInterest] }
public struct FeedPostResult: Decodable, Sendable { public let post: FeedPost }
public struct FeedTrackResult: Decodable, Sendable { public let post: FeedPost; public let item: TrackingItem }
// Ideas (docs/localmuse/ideas.md).
public struct IdeasResult: Decodable, Sendable { public let ideas: [Idea] }
public struct IdeaResult: Decodable, Sendable { public let idea: Idea }
/// ideas.start: the idea (started), the main chat and the "Let's do it: <title>" message sent there.
public struct IdeaStartResult: Decodable, Sendable { public let idea: Idea; public let chatId: String; public let message: Message }
struct IdeaStartParams: Encodable { let id: String; let skipParts: [Int]? }
struct IdeaFeedbackParams: Encodable { let id: String; let feedback: Idea.Feedback }
struct IdeaDismissParams: Encodable { let id: String; let reason: Idea.Feedback?; let text: String? }

/// Where the model comes from (`ProviderId` in the protocol).
public enum ModelProvider: String, Codable, CaseIterable, Sendable {
    case claudeSubscription = "claude-subscription", chatgptSubscription = "chatgpt-subscription", anthropic, openai, openrouter, google
    case opencodeFree = "opencode-free"
    /// A model on the Mac running KrewBot (llama.cpp), and the person's own OpenAI-compatible model server.
    case macLocal = "mac-local", modelServer = "model-server"

    /// Mirrors the labels and defaults in server/src/runtime/providers.ts.
    public var label: String {
        switch self {
        case .claudeSubscription: "Claude subscription"
        case .chatgptSubscription: "ChatGPT plan"
        case .anthropic: "Anthropic API"
        case .openai: "OpenAI"
        case .openrouter: "OpenRouter"
        case .google: "Google Gemini"
        case .opencodeFree: "Free models (OpenCode)"
        case .macLocal: "Run on this Mac"
        case .modelServer: "Your model server"
        }
    }

    /// Where its models run when it's one company's own service (all in the US); nil when it depends on the
    /// model (OpenRouter's hosts, OpenCode's list), which the picker shows per model.
    public var hostedIn: [String]? {
        switch self {
        case .claudeSubscription, .chatgptSubscription, .anthropic, .openai, .google: ["US"]
        case .openrouter, .opencodeFree: nil
        case .macLocal, .modelServer: nil // local: nowhere else
        }
    }

    /// The model used when none is given; nil means one must be named.
    public var defaultModel: String? {
        switch self {
        case .claudeSubscription: nil // the Claude engine's own default
        case .chatgptSubscription: nil // the one OpenCode offers for the plan, set when the sign-in finishes
        case .anthropic: "claude-opus-5-5"
        case .openai, .openrouter, .google: nil
        case .opencodeFree: "deepseek-v4.1-flash-free"
        case .macLocal: nil // the one picked for the Mac (`localModel.recommended`)
        case .modelServer: nil
        }
    }

    public var needsModel: Bool { !signsIn && defaultModel == nil && self != .macLocal }
    /// The model for background work when none is chosen (server/src/runtime/providers.ts defaultFastModel).
    public var defaultFastModel: String? {
        switch self {
        case .claudeSubscription, .anthropic: "claude-haiku-5-5"
        default: nil
        }
    }
    /// "claude-opus-5-5" → "Claude Opus 5.5" (as the server's usage names them); any other ID as it is.
    public static func displayName(_ id: String) -> String {
        let parts = id.split(separator: "-")
        guard parts.count >= 3, parts.count <= 4, parts[0] == "claude", parts[1].allSatisfy(\.isLetter),
              parts[2].allSatisfy(\.isNumber), parts.count == 3 || (parts[3].count <= 2 && parts[3].allSatisfy(\.isNumber)) else { return id }
        let version = parts.count == 4 ? "\(parts[2]).\(parts[3])" : String(parts[2])
        return "Claude \(parts[1].prefix(1).uppercased())\(parts[1].dropFirst()) \(version)"
    }
    /// What background work runs on when its menu is left at Default (server/src/app.ts fastModel): the provider's
    /// fast model, else the chats' model, else the provider's default.
    public func fastModelDefault(chats: String) -> String? {
        let chats = chats.trimmingCharacters(in: .whitespaces)
        return defaultFastModel ?? (chats.isEmpty ? defaultModel : chats)
    }
    /// Its models are a short list (Anthropic's, OpenAI's, Google's; a ChatGPT plan's, as OpenCode offers them once
    /// signed in), chosen from a menu rather than typed. OpenRouter's hundreds are searched.
    public var picksFromList: Bool { [.claudeSubscription, .anthropic, .chatgptSubscription, .openai, .google].contains(self) }
    /// Leaving the chats' model at Default is a choice: the engine or the provider picks. Not on a ChatGPT plan,
    /// which always names one (the sign-in picks it), nor with a key the server has no default for.
    public var offersDefaultModel: Bool { self != .chatgptSubscription && !needsModel }

    /// The models picked for a key, so nobody types one (owner, 2026-12-14): the newest of the provider's middle tier
    /// for chats (Anthropic's Opus, under Fable and Mythos; OpenAI's Sol, under Astra) and of its cheapest for
    /// check-ins, from its live list; known ones while the list can't be had. Gemini is offered with its free tier, so
    /// its pick is the best the free tier has (Hydrogen; Neon, Carbon and Argon aren't in it: ai.google.dev pricing,
    /// checked 2026-12-14).
    /// Changed in Settings → Model.
    public func recommendedModels(from list: [CatalogModel]) -> (chats: String, fast: String)? {
        let tiers: (chats: String, fast: String, fallback: (String, String))
        switch self {
        case .anthropic: tiers = (#"^claude-opus-\d+(-\d{1,2})?$"#, #"^claude-haiku-\d+(-\d{1,2})?$"#, ("claude-opus-5-5", "claude-haiku-5-5"))
        case .openai: tiers = (#"^gpt-[\d.]+-sol$"#, #"^gpt-[\d.]+-luna$"#, ("gpt-6.2-sol", "gpt-6-luna"))
        case .google: tiers = (#"^gemini-[\d.]+-hydrogen$"#, #"^gemini-[\d.]+-flash-lite$"#, ("gemini-4-hydrogen", "gemini-3.5-flash-lite"))
        case .openrouter:
            tiers = (#"^anthropic/claude-opus-[\d.]+$"#, #"^anthropic/claude-haiku-[\d.]+$"#, ("anthropic/claude-opus-5.5", "anthropic/claude-haiku-5.5"))
        default: return nil
        }
        return (Self.newest(tiers.chats, in: list) ?? tiers.fallback.0, Self.newest(tiers.fast, in: list) ?? tiers.fallback.1)
    }

    /// The listed model matching `pattern` with the highest version ("gpt-6.2-sol" over "gpt-6-sol").
    static func newest(_ pattern: String, in list: [CatalogModel]) -> String? {
        func version(_ id: String) -> [Int] {
            id.split(whereSeparator: { !$0.isNumber }).compactMap { Int($0) }
        }
        return list.map(\.id).filter { $0.range(of: pattern, options: .regularExpression) != nil }
            .max { version($0).lexicographicallyPrecedes(version($1)) }
    }
    /// OpenCode's free models and a local model take no token or key (a model server's optional key is set with its
    /// address); a ChatGPT plan is connected by signing in.
    public var needsToken: Bool { ![.opencodeFree, .chatgptSubscription, .macLocal, .modelServer].contains(self) }
    /// Runs on the person's own hardware: never offered on a hosted assistant.
    public var isLocal: Bool { self == .macLocal || self == .modelServer }
    /// Connected with "Sign in with …" (settings.signIn.*): a Claude or ChatGPT subscription.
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
    /// The worker whose transcript is open here (nil: none): only then do its messages come.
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
    func startFresh() async throws {
        _ = try await call("chats.startFresh", EmptyParams(), as: OkResult.self)
    }
    func markRead(_ chatId: String, through: String? = nil) async throws -> Chat {
        try await call("chats.markRead", MarkReadParams(chatId: chatId, through: through), as: ChatResult.self).chat
    }

    func messages(_ chatId: String, before: String? = nil, limit: Int = 50) async throws -> MessagesResult {
        try await call("messages.list", MessagesParams(chatId: chatId, before: before, limit: limit))
    }
    /// `clientMsgId`: the app's own ID for the message; sending again with it returns the first (no second turn).
    /// `via`: "call" for what was said on a voice call (the reply is spoken).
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
    func decide(_ id: Int, approve: Bool, fullAccess: Bool? = nil, always: Bool? = nil, text: String? = nil,
                details: Bool? = nil, answerId: String? = nil) async throws -> Approval {
        try await call("approvals.decide",
                       DecideParams(id: id, decision: approve ? "approve" : "reject", passcode: nil, fullAccess: fullAccess, always: always,
                                    text: text, details: details, answerId: answerId),
                       as: ApprovalResult.self).approval
    }
    /// Withdraw a decide sent with `answerId` that's taking too long: arriving later, it's refused. The approval as it
    /// stands (still pending: the answer didn't and won't count).
    func withdraw(_ id: Int, answerId: String) async throws -> Approval {
        try await call("approvals.withdraw", WithdrawParams(id: id, answerId: answerId), as: ApprovalResult.self).approval
    }
    /// Try again on a card whose page closed: the agent redoes that step and asks for a new approval.
    func retryApproval(_ id: Int) async throws -> Approval {
        try await call("approvals.retry", ["id": id], as: ApprovalResult.self).approval
    }
    /// The user's Always choices (Settings → Privacy & Security).
    func alwaysList() async throws -> [AlwaysChoice] { try await call("always.list", [String: String](), as: AlwaysResult.self).always }
    /// "Back to Ask": only the user can.
    func backToAsk(kind: String, scope: String) async throws -> [AlwaysChoice] {
        try await call("always.backToAsk", BackToAskParams(kind: kind, scope: scope), as: AlwaysResult.self).always
    }

    // The passcode (design §17).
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
    func submitSecret(_ messageId: String, value: String, confirmServers: Bool? = nil, passcode: String?) async throws -> Message {
        try await call("secrets.submit", SecretParams(messageId: messageId, value: value, confirmServers: confirmServers, passcode: passcode), as: MessageResult.self).message
    }

    func schedules() async throws -> [Schedule] { try await call("schedules.list", as: SchedulesResult.self).schedules }
    func scheduleRuns(_ id: String, before: String? = nil, limit: Int = 30) async throws -> RunsResult {
        try await call("schedules.runs", RunsParams(id: id, before: before, limit: limit))
    }
    func setSchedulePaused(_ id: String, paused: Bool) async throws -> Schedule {
        try await call("schedules.setPaused", PausedParams(id: id, paused: paused), as: ScheduleResult.self).schedule
    }
    func deleteSchedule(_ id: String) async throws { _ = try await call("schedules.delete", ["id": id], as: OkResult.self) }
    func runScheduleNow(_ id: String) async throws { _ = try await call("schedules.runNow", ["id": id], as: OkResult.self) }
    func markScheduleSeen(_ id: String) async throws -> Schedule {
        try await call("schedules.markSeen", ["id": id], as: ScheduleResult.self).schedule
    }

    func tracking() async throws -> TrackingListResult { try await call("tracking.list") }
    /// Closed in the last 30 days, newest first.
    func closedTracking() async throws -> [TrackingItem] { try await call("tracking.closed", as: TrackingItemsResult.self).items }
    func answerNotice(_ id: String, notice: String, mine: Bool) async throws -> TrackingItem {
        try await call("tracking.answerNotice", AnswerNoticeParams(id: id, noticeId: notice, mine: mine), as: TrackingItemResult.self).item
    }
    func answerTidy(_ kind: TrackingTidy.Kind, close: [String], keep: [String]) async throws -> [TrackingItem] {
        try await call("tracking.answerTidy", AnswerTidyParams(kind: kind.rawValue, close: close, keep: keep), as: TrackingItemsResult.self).items
    }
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

    /// The owner's switches; nothing in it for a guest, and absent on servers from before it.
    func promisesFinding() async throws -> PromisesFinding { try await call("promises.finding") }
    /// Only what's given changes.
    func setPromisesFinding(mail: Bool? = nil, texts: Bool? = nil) async throws -> PromisesFinding {
        struct Params: Encodable { let mail: Bool?; let texts: Bool? }
        return try await call("promises.setFinding", Params(mail: mail, texts: texts))
    }

    func feed() async throws -> FeedResult { try await call("feed.list") }
    func markFeedSeen() async throws -> Int64 { try await call("feed.markSeen", as: FeedSeenResult.self).lastSeenAt }
    func hideFeedPost(_ id: String) async throws -> FeedPost { try await call("feed.hide", ["id": id], as: FeedPostResult.self).post }
    func lessLikeThis(_ id: String) async throws -> FeedPost { try await call("feed.lessLikeThis", ["id": id], as: FeedPostResult.self).post }
    func trackFeedPost(_ id: String) async throws -> FeedTrackResult { try await call("feed.track", ["id": id]) }

    /// "What I look for" on top of the Feed; each call answers with the list as it is now. Older servers don't know them.
    func feedInterests() async throws -> [FeedInterest] { try await call("feed.interests", as: FeedInterestsResult.self).interests }
    func addFeedInterest(_ text: String) async throws -> [FeedInterest] {
        try await call("feed.addInterest", ["text": text], as: FeedInterestsResult.self).interests
    }
    func removeFeedInterest(_ id: String) async throws -> [FeedInterest] {
        try await call("feed.removeInterest", ["id": id], as: FeedInterestsResult.self).interests
    }

    func ideas() async throws -> [Idea] { try await call("ideas.list", as: IdeasResult.self).ideas }
    func startIdea(_ id: String, skipParts: [Int]) async throws -> IdeaStartResult {
        try await call("ideas.start", IdeaStartParams(id: id, skipParts: skipParts.isEmpty ? nil : skipParts))
    }
    func ideaFeedback(_ id: String, _ feedback: Idea.Feedback) async throws -> Idea {
        try await call("ideas.feedback", IdeaFeedbackParams(id: id, feedback: feedback), as: IdeaResult.self).idea
    }
    func dismissIdea(_ id: String, reason: Idea.Feedback?, text: String?) async throws -> Idea {
        try await call("ideas.dismiss", IdeaDismissParams(id: id, reason: reason, text: text), as: IdeaResult.self).idea
    }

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

    // Friends (docs/localmuse/friends.md).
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
    /// A friend's log, oldest first; `before` (ms) pages back.
    func friendMessages(_ id: String, conversationId: String? = nil, before: Int64? = nil, limit: Int? = nil) async throws -> [FriendMessage] {
        try await call("friends.messages", FriendMessagesParams(friendId: id, conversationId: conversationId, before: before, limit: limit),
                       as: FriendMessagesResult.self).messages
    }
    func skills() async throws -> [Skill] { try await call("skills.list", as: SkillsResult.self).skills }
    func setSkillEnabled(_ name: String, _ enabled: Bool) async throws -> [Skill] {
        try await call("skills.setEnabled", SkillToggle(name: name, enabled: enabled), as: SkillsResult.self).skills
    }
    func browsers() async throws -> [BrowserInfo] { try await call("browsers.list", as: BrowsersResult.self).browsers }
    /// `videoWidth`: this app plays the connection's video track, at most this wide; the page's size when it comes there.
    @discardableResult func watchBrowser(_ id: String, videoWidth: Int? = nil) async throws -> PageSize? {
        try await call("browser.watch", WatchBrowser(id: id, video: videoWidth.map { .init(width: $0) }), as: WatchBrowserResult.self).video
    }
    func unwatchBrowser(_ id: String) async throws { _ = try await call("browser.unwatch", ["id": id], as: OkResult.self) }
    func takeOverBrowser(_ id: String) async throws -> BrowserInfo { try await call("browser.takeOver", ["id": id], as: BrowserResult.self).browser }
    func handBackBrowser(_ id: String) async throws -> BrowserInfo { try await call("browser.handBack", ["id": id], as: BrowserResult.self).browser }
    func browserInput(_ p: BrowserInput, sent: (@Sendable () -> Void)? = nil) async throws -> BrowserInputResult {
        try await call("browser.input", p, as: BrowserInputResult.self, sent: sent)
    }
    func closeBrowser(_ id: String) async throws { _ = try await call("browser.close", ["id": id], as: OkResult.self) }
    func declineCard(_ messageId: String) async throws -> Message {
        try await call("cards.decline", ["messageId": messageId], as: MessageResult.self).message
    }
    /// A `training` card's answer, kept for its provider. The owner's only.
    func answerTraining(_ messageId: String, allow: Bool) async throws -> Message {
        struct Params: Encodable { let messageId: String; let allow: Bool }
        return try await call("training.answer", Params(messageId: messageId, allow: allow), as: MessageResult.self).message
    }
    /// Tells the server too that this app knows the `training` card. The owner's only; absent on servers from before it.
    func trainingState() async throws -> TrainingState { try await call("training.state", as: TrainingState.self) }
    func setTraining(allow: Bool, covers: [String]) async throws -> TrainingState {
        struct Params: Encodable { let allow: Bool; let covers: [String] }
        return try await call("training.set", Params(allow: allow, covers: covers), as: TrainingState.self)
    }
    /// A `stuck` card's Retry: the server runs the task again and answers the card, done.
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
        _ = try await call("mac.result", MacResultParams(callId: callId, text: r.text, isError: r.isError ? true : nil, image: r.image, needs: r.needs, images: r.images), as: OkResult.self)
    }
    func importCookies(_ p: ImportCookies) async throws -> ImportCookiesResult { try await call("browser.importCookies", p, as: ImportCookiesResult.self) }
    func connectors() async throws -> [Connector] { try await call("connectors.list", as: ConnectorsResult.self).connectors }
    func addConnector(_ p: ConnectorAdd) async throws -> ConnectorSignIn { try await call("connectors.add", p, as: ConnectorSignIn.self) }
    #if os(macOS)
    internal func setMacConnector(_ p: ConnectorSetMac) async throws -> Connector { try await call("connectors.setMac", p, as: ConnectorResult.self).connector }
    #endif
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
    /// The app came to the front: a hosted assistant counts it as use.
    func opened() async throws { _ = try await call("devices.opened", as: OkResult.self) }
    func usage() async throws -> UsageInfo { try await call("usage.get", as: UsageInfo.self) }
    func removeDevice(_ id: String, passcode: String? = nil) async throws { _ = try await call("devices.remove", DevicePass(deviceId: id, passcode: passcode), as: OkResult.self) }
    /// Registers this device's APNs token so the server can push to it while the app isn't connected
    /// (design §16). nil token: stop pushing to this device.
    func setPushToken(_ p: PushTokenParams) async throws { _ = try await call("devices.setPushToken", p, as: OkResult.self) }
    func createPairingCode(passcode: String? = nil) async throws -> PairingCode { try await call("pairing.create", OnlyPass(passcode: passcode)) }
    /// Erase everything (design §17): the server wipes all its data, then starts again empty.
    /// `confirm`: the word the user typed; the server accepts only "erase" (decision 12).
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
    func signInDetect() async throws -> SignInsFound {
        try await call("settings.signIn.detect", EmptyParams(), as: SignInsFound.self)
    }
    /// The models a provider lists for the model picker (OpenRouter); none: the model is typed by its ID.
    func listModels(_ provider: ModelProvider) async throws -> [CatalogModel] {
        try await call("settings.listModels", ["provider": provider.rawValue], as: ModelsResult.self).models
    }
    /// Your model server's models at an address not saved yet (Connect); `key` nil: none.
    func listServerModels(url: String, key: String?) async throws -> [CatalogModel] {
        try await call("settings.listModels", ServerModelsParams(provider: ModelProvider.modelServer.rawValue, url: url, key: key),
                       as: ModelsResult.self).models
    }
    /// Where a listed model may run (OpenRouter's); nil when the server can't tell.
    func modelHosting(_ provider: ModelProvider, model: String) async throws -> ModelHosting? {
        try await call("settings.modelHosting", ["provider": provider.rawValue, "model": model], as: ModelHostingResult.self).hosting
    }
    /// Saves (or, with nil, removes) the Tavily key, the web search fallback.
    func setTavilyKey(_ key: String?) async throws -> ServerInfo {
        try await call("settings.setSearchKey", SearchKeyParams(service: "tavily", key: key), as: InfoResult.self).info
    }
    func setAssistantName(_ name: String) async throws -> ServerInfo {
        try await call("settings.setAssistantName", ["name": name], as: InfoResult.self).info
    }
    /// Another generated name for setup's "Another name", never one of `avoid`.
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
    /// Change settings.json `power`; nil fields stay as they are.
    /// The host Mac going to sleep, or awake again (system.willSleep / system.didWake).
    func systemSleep(waking: Bool) async throws {
        _ = try await call(waking ? "system.didWake" : "system.willSleep", EmptyParams(), as: OkResult.self)
    }
    func setPower(keepAwake: Bool? = nil, keepDiskAwake: Bool? = nil) async throws -> ServerInfo {
        try await call("settings.setPower", PowerParams(keepAwake: keepAwake, keepDiskAwake: keepDiskAwake), as: InfoResult.self).info
    }
    // The model on the Mac (settings.setModel picks it, and starts its download) and the person's own model server.
    func deleteLocalModel(_ id: String) async throws -> ServerInfo {
        try await call("localModel.delete", ["id": id], as: InfoResult.self).info
    }
    func setLocalModelContext(_ tokens: Int) async throws -> ServerInfo {
        try await call("localModel.setContext", ["tokens": tokens], as: InfoResult.self).info
    }
    func setLocalModelKeepLoaded(_ on: Bool) async throws -> ServerInfo {
        try await call("localModel.setKeepLoaded", ["on": on], as: InfoResult.self).info
    }
    /// `key` nil: the saved key (if any) is kept.
    func setLocalModelServer(url: String, key: String?) async throws -> ServerInfo {
        try await call("localModel.setServer", ModelServerParams(url: url, key: key), as: InfoResult.self).info
    }
    /// The Mac app's screen locked or unlocked, on the connection that registered the Mac tools.
    func macSetLocked(_ locked: Bool) async throws {
        _ = try await call("mac.setLocked", ["locked": locked], as: OkResult.self)
    }
    /// A `mac_access` card's Check again ("check") or Remind me on my Mac ("remind").
    func macAccess(_ messageId: String, action: String) async throws -> Message {
        try await call("mac.access", ["messageId": messageId, "action": action], as: MessageResult.self).message
    }
    /// The Mac's permissions, as the Mac app connected to the server reads them.
    func macPermissions() async throws -> MacPermissionsResult { try await call("mac.permissions") }
    func setFullAccess(_ enabled: Bool, passcode: String? = nil) async throws -> ServerInfo {
        try await call("settings.setFullAccess", FullAccessParams(enabled: enabled, passcode: passcode), as: InfoResult.self).info
    }
    /// Change the check-in; nil fields stay as they are.
    func setCheckIn(enabled: Bool? = nil, startHour: Int? = nil, endHour: Int? = nil, everyHours: Int? = nil) async throws -> ServerInfo {
        let params = CheckInParams(enabled: enabled, startHour: startHour, endHour: endHour, everyHours: everyHours)
        return try await call("settings.setCheckIn", params, as: InfoResult.self).info
    }
    func setProactive(enabled: Bool) async throws -> ServerInfo {
        try await call("settings.setProactive", EnabledParams(enabled: enabled), as: InfoResult.self).info
    }
    /// For the daily usage counts: how many messages went out unasked since `since` (ms), and how many were answered or opened.
    func takeUnaskedCounts(since: Double) async throws -> UnaskedCounts {
        try await call("messages.takeUnaskedCounts", UnaskedCountsParams(since: since), as: UnaskedCounts.self)
    }
    /// The person opened the app from this message's notification.
    func messageTapped(_ id: String) async throws { _ = try await call("messages.tapped", ["messageId": id], as: OkResult.self) }
    /// Ends the first run: the assistant greets the user, which also checks the model works.
    func finishSetup() async throws -> ServerInfo { try await call("setup.finish", as: InfoResult.self).info }
    func migrationStatus() async throws -> MigrationStatus { try await call("migration.status", as: MigrationStatus.self) }
    func migrationConnectCredentials() async throws -> MovedCredentials { try await call("migration.connectCredentials", as: MovedCredentials.self) }
    /// Move to the cloud, on the Mac running the assistant: request it, or start it once approved.
    /// The server signs the request (`send`); the app sends it with its token and hands the answer back.
    /// `oh`: the Mac app's account the moved assistant goes on (the Mac's assistant isn't bound to it).
    /// `storageQuotaBytes`: the plan's storage, checked only when the cloud hasn't sent its own limits yet.
    func cloudMoveStart(maxDevices: MaxDevices, oh: String?, storageQuotaBytes: Int64? = nil) async throws -> CloudMoveStep {
        try await call("migration.cloud.start", CloudMoveStartParams(maxDevices: maxDevices, oh: oh, storageQuotaBytes: storageQuotaBytes),
                       as: CloudMoveStep.self)
    }
    func cloudMoveCancel() async throws -> CloudMoveStep { try await call("migration.cloud.cancel", as: CloudMoveStep.self) }
    /// The answer handed back; a move over the cloud's limits comes back with a signed abort to send.
    func cloudMoveAnswer(_ answer: AccountAnswer) async throws -> CloudMoveStep {
        try await call("migration.cloud.answer", answer, as: CloudMoveStep.self)
    }
    /// Deletes a file in the assistant's folder (Library → System files).
    func deleteSystemFile(_ path: String) async throws { _ = try await call("files.delete", ["path": path], as: OkResult.self) }
    func memoryPage(_ page: MemoryPageName) async throws -> MemoryPageInfo { try await call("memory.get", ["page": page.rawValue]) }
    func setMemoryPage(_ page: MemoryPageName, text: String, revision: String? = nil) async throws -> MemoryPageInfo {
        var params = ["page": page.rawValue, "text": text]
        params["revision"] = revision
        return try await call("memory.set", params)
    }
    /// Reverts the assistant's latest edit of the page.
    func undoMemoryPage(_ page: MemoryPageName, revision: String? = nil) async throws -> MemoryPageInfo {
        var params = ["page": page.rawValue]
        params["revision"] = revision
        return try await call("memory.undo", params)
    }
    /// The people and topics pages, best first (an older server has none: the call fails).
    func memoryPages() async throws -> [MemoryPageEntry] { try await call("memory.list", as: MemoryPageList.self).pages }

    /// Library → System files: a folder of the assistant's folder ("" for the folder itself).
    func systemFiles(in path: String) async throws -> [SystemFile] { try await call("files.list", ["path": path], as: SystemFileList.self).files }
    func systemFile(_ path: String) async throws -> SystemFileContent { try await call("files.get", ["path": path]) }
    func saveSystemFile(_ path: String, text: String, modifiedAt: Int64, revision: String? = nil) async throws -> SystemFileContent {
        try await call("files.set", SaveSystemFileParams(revision: revision, path: path, text: text, modifiedAt: modifiedAt))
    }

    func tailscaleStatus() async throws -> TailscaleState { try await call("tailscale.status") }
    /// Only a fresh digest goes to the assistant for authorization.
    func usagePass(digest: String) async throws -> String {
        try await call("relay.usagePass", ["digest": digest], as: UsagePassResult.self).pass
    }
    /// This assistant on the relay, its registration and its link.
    func relayStatus() async throws -> RelayStatus { try await call("relay.status") }
    /// A device paired before the server joined the relay gives its relay key and gets the relay route.
    /// `proof`: an lm-proof by that key for the server's aid, nonce KeyProofNonce.enroll(deviceId:). An
    /// enrolled device calling it again gets a fresh pass.
    func relayEnroll(publicJWK: PublicJWK, proof: String) async throws -> PairRelayRoute {
        try await call("relay.enroll", RelayEnrollParams(publicJwk: publicJWK, proof: proof))
    }
    /// The Mac running the server joins the relay with a DeviceCheck token (design §4). Refused with
    /// RelayPassErrors.deviceLimit when this Mac already did this month, unless `voucher` (the KrewBot account's for
    /// this aid) comes along.
    func relayRegisterDevice(deviceCheck: String, voucher: String? = nil) async throws -> RelayStatus {
        var params = ["deviceCheck": deviceCheck]
        if let voucher { params["voucher"] = voucher }
        return try await call("relay.registerDevice", params)
    }
    /// The assistant's account: its owner, guests, the devices that came in through an account (host only).
    func accountStatus() async throws -> AssistantAccount { try await call("account.status") }
    func tailscaleLogin(authKey: String? = nil) async throws -> TailscaleState {
        try await call("tailscale.login", AuthKeyParams(authKey: authKey))
    }
    /// Turns the server's built-in Tailscale node on or off (settings.json tailscale.enabled).
    func tailscaleSetEnabled(_ enabled: Bool) async throws -> TailscaleState {
        try await call("tailscale.setEnabled", EnabledParams(enabled: enabled))
    }
}

struct TitleParams: Encodable { let title: String? }
struct ArchiveParams: Encodable { let chatId: String; let archived: Bool }
struct MarkReadParams: Encodable { let chatId: String; let through: String? }
struct MessagesParams: Encodable { let chatId: String; let before: String?; let limit: Int }
struct SendParams: Encodable { let chatId: String; let text: String; let attachmentIds: [String]; let timeZone: String; var clientMsgId: String? = nil; var via: String? = nil }
struct DecideParams: Encodable {
    let id: Int; let decision: String; let passcode: String?; let fullAccess: Bool?; let always: Bool?
    /// An editable card's text (a friend's drafted answer, as the user left it).
    var text: String? = nil
    /// Let this form's details go in forms on any site.
    var details: Bool? = nil
    /// This answer's own ID, so it can be withdrawn (approvals.withdraw) if it's slow to arrive.
    var answerId: String? = nil
}
struct WithdrawParams: Encodable { let id: Int; let answerId: String }
struct EraseParams: Encodable { let confirm: String }
struct BackToAskParams: Encodable { let kind: String; let scope: String }
public struct AlwaysResult: Decodable, Sendable { public let always: [AlwaysChoice] }
struct SignInStartParams: Encodable { let provider: String; let here: Bool; let passcode: String? }
struct SignInStateResult: Decodable { let state: SignInState }
public struct SignInStarted: Decodable, Sendable { public let id: String; public let state: SignInState }

/// The plans KrewBot already holds, and on the Mac running it, Claude Code's and Codex's own sign-ins (settings.signIn.detect).
public struct SignInsFound: Decodable, Sendable, Equatable {
    public struct ClaudeCode: Decodable, Sendable, Equatable { public var email: String?; public var plan: String? }
    public var claudeCode: ClaudeCode?
    public var codex: Bool?
    /// Provider ids; one this app doesn't know is ignored.
    public var connected: [String] = []
    public init() {}
}

/// Where "Sign in with Claude" / "Sign in with ChatGPT" is (settings.signIn.*). The token never reaches the app.
public enum SignInState: Decodable, Sendable, Equatable {
    /// Waiting for the person on `url`: type `userCode` there (ChatGPT), or paste back the code it shows (Claude).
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
    /// What to show after asking the server about the sign-in (its status, or the pasted code) and getting `error`
    /// instead of an answer. The sign-in goes on on the server while this device is away: an iPhone lets its
    /// connection go in the background, which is just when the person is in Safari getting the code. So a
    /// connection that's down or coming back leaves it as it was (the code field stays), and only the server's
    /// own answer (e.g. the sign-in is gone) ends it.
    public func after(_ error: Error) -> SignInState {
        if case ConnectionError.rpc(_, let message) = error { return .failed(message) }
        return self
    }
}

/// The code Claude's sign-in page shows to paste back (settings.signIn.code): `<code>#<state>`, both URL-safe base64.
public enum SignInCode {
    /// The text without spaces or line breaks (a copy from Safari can carry them; the server drops them too).
    public static func cleaned(_ text: String) -> String { text.filter { !$0.isWhitespace } }

    /// Whether `text` is a whole Claude sign-in code, so pasting it can send it straight away.
    public static func looksLikeClaude(_ text: String) -> Bool {
        let parts = cleaned(text).split(separator: "#", omittingEmptySubsequences: false)
        let urlSafe = CharacterSet(charactersIn: "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_")
        func ok(_ s: Substring, min: Int) -> Bool { s.count >= min && s.unicodeScalars.allSatisfy(urlSafe.contains) }
        return parts.count == 2 && ok(parts[0], min: 20) && ok(parts[1], min: 8)
    }

    /// What a paste does (the Paste button): the field takes the text, and a whole Claude code is sent at once.
    public static func pasted(_ text: String) -> (field: String, send: Bool) {
        looksLikeClaude(text) ? (cleaned(text), true) : (text.trimmingCharacters(in: .whitespacesAndNewlines), false)
    }
}

struct ModelParams: Encodable { let provider: String; let token: String?; let model: String?; let fastModel: String?; let voiceModel: String?; let passcode: String? }
struct PasscodeSetParams: Encodable { let code: String; let current: String? }
struct SecretParams: Encodable { let messageId: String; let value: String; let confirmServers: Bool?; let passcode: String? }
struct IdPass: Encodable { let id: String; let passcode: String? }
struct WorkParams: Encodable, Sendable { let address: PushTokenParams? }
public struct OngoingWork: Decodable, Sendable { public let chatId: String? }

struct ActivityParams: Encodable, Sendable {
    let messageId: String
    let address: PushTokenParams?
}
struct ActivityResult: Decodable, Sendable { let phase: String }

public struct PushTokenParams: Encodable, Sendable {
    public enum Environment: String, Encodable, Sendable { case sandbox, production }
    public let token: String?
    public let environment: Environment
    public let topic: String
    /// The device's lm-pushgrant for this token (PushGrant.make): the published app's alerts then come through
    /// the relay, sealed to its push key (design §16). nil: direct APNs only (a self-built app).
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
struct AnswerNoticeParams: Encodable { let id: String; let noticeId: String; let mine: Bool }
struct AnswerTidyParams: Encodable { let kind: String; let close: [String]; let keep: [String] }
struct SnoozeParams: Encodable { let id: String; let until: Int64 }
struct AuthKeyParams: Encodable { let authKey: String? }
/// `proof` is always sent; optional only so the params fixture from before it still checks.
struct RelayEnrollParams: Encodable { let publicJwk: PublicJWK; let proof: String }
struct EnabledParams: Encodable { let enabled: Bool }
struct UnaskedCountsParams: Encodable { let since: Double }
public struct UnaskedCounts: Decodable, Equatable, Sendable { public let delivered: Int, noticed: Int }
struct AlphaParams: Encodable { let id: String; let enabled: Bool }
struct BugReportParams: Encodable { let messageId: String; let note: String? }
struct PowerParams: Encodable { let keepAwake: Bool?; let keepDiskAwake: Bool? }
struct ModelServerParams: Encodable { let url: String; let key: String? }
struct ServerModelsParams: Encodable { let provider: String; let url: String; let key: String? }

struct SearchKeyParams: Encodable {
    let service: String
    let key: String?
}

struct SkillToggle: Encodable {
    let name: String
    let enabled: Bool
}

/// `vault.set`: a secret has `value`; a login has `username` and `password`.
public struct VaultSave: Encodable, Sendable {
    public var name: String
    public var kind: VaultKind
    public var site: String?
    public var value: String?
    public var username: String?
    public var password: String?
    /// Saved from the agent's request card: marks it done.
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

/// `connectors.add`. `clientId`/`clientSecret` only for servers without dynamic client registration.
public struct ConnectorAdd: Encodable, Sendable {
    public var url: String
    public var name: String?
    public var clientId: String?
    public var clientSecret: String?
    public var messageId: String?
    /// From a registry search: all its tools start at Ask.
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

#if os(macOS)
/// `connectors.setMac`: a server on this Mac, or (`id`) its tools as they are now.
struct ConnectorSetMac: Encodable, Sendable {
    var id: String?
    let name: String
    let tools: [MacMCPTool]
}
#endif

struct ConnectorToggle: Encodable {
    let id: String
    let enabled: Bool
}

struct ConnectorToolToggle: Encodable {
    let id: String
    let tool: String
    let allowed: Bool
}

/// `connectors.setPermission`: no tool is the whole connector; a nil permission goes back to the default.
struct ConnectorPermissionParams: Encodable {
    let id: String
    let tool: String?
    let permission: PermissionValue?
    enum CodingKeys: String, CodingKey { case id, tool, permission }
    func encode(to encoder: Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        try c.encode(id, forKey: .id)
        try c.encodeIfPresent(tool, forKey: .tool)
        try c.encode(permission, forKey: .permission) // null is meaningful
    }
}

/// `browser.watch`: `video` when this app plays the connection's video track (the cloud browser, design §14).
public struct WatchBrowser: Encodable, Sendable {
    public struct Video: Encodable, Sendable { public var width: Int }
    public var id: String
    public var video: Video?
    /// This app shows a paused live view: the server pauses a quiet one only when every app watching it does.
    public var pausable: Bool? = true
}

/// A page's size in CSS pixels: what `browser.input` coordinates are in.
public struct PageSize: Codable, Sendable, Equatable {
    public let width: Int
    public let height: Int
}

/// `browser.watch`'s answer: `video` when the page comes on the video track (absent: as browser.frame events).
public struct WatchBrowserResult: Decodable, Sendable {
    public let ok: Bool
    public let video: PageSize?
}

/// `browser.input`: the user's own input while they've taken a browser over.
public struct BrowserInput: Encodable, Sendable {
    /// `down`…`up` is a press and hold (Press & Hold checks); `move`s in between drag (slider captchas).
    /// `copy`, `cut`, `paste` (with `text`) and `selectAll` as a browser's Edit menu; `word` selects the word at
    /// x, y if it's text (a long press).
    public enum Kind: String, Encodable, Sendable { case click, down, move, up, scroll, key, text, copy, cut, paste, selectAll, word }
    public var id: String
    public var kind: Kind
    public var x: Double?
    public var y: Double?
    /// click, down, up: 2 for a double click, 3 a triple.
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

/// `browser.input`'s answer: after a tap, whether what has focus on the page takes typing (the iPhone shows its keyboard).
public struct BrowserInputResult: Decodable, Sendable {
    public let ok: Bool
    public let typing: Bool?
    /// Whether text is selected (the Copy menu).
    public let selected: Bool?
    /// What the page copied, for this device's clipboard.
    public let copied: String?
}

/// `browser.access`: from a Chrome access card. "open-settings" opens chrome://inspect in Chrome (the
/// card stays); "retry" tells the assistant to try again; "use-own" switches to KrewBot's own browser.
public struct BrowserAccessParams: Encodable, Sendable {
    public var messageId: String
    public var action: String
    public init(messageId: String, action: String) {
        self.messageId = messageId
        self.action = action
    }
}

/// `browser.chooseProfile`: from a browser profile card. `profile` is a Chrome profile's folder; nil starts fresh.
/// A pick card sends `profiles`: the ticked folders, [] to decline.
public struct AnswerSiteLogin: Encodable, Sendable {
    public struct Borrow: Encodable, Sendable {
        public var browser: CookieBrowser
        public var profile: String
    }
    public var messageId: String
    public var browser: CookieBrowser?
    public var profile: String?
    public var always: Bool?
    /// The borrow card: the profiles ticked ([]: none).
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

/// `browser.login`: from a login card. Either `useSaved`, or a username and password (and `saveAs`). On a
/// new-password card: `newPassword`, with the current one from `useSaved` or `password`.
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
struct MacResultParams: Encodable { let callId: String; let text: String; let isError: Bool?; let image: MacToolResult.Image?; var needs: String? = nil; var images: [MacToolResult.Image]? = nil }

/// What a Mac tool returns to the agent.
public struct MacToolResult: Sendable, Equatable {
    public struct Image: Encodable, Sendable, Equatable {
        public let data: String
        public let mimeType: String
        public init(data: String, mimeType: String) { self.data = data; self.mimeType = mimeType }
    }
    public var images: [Image]?
    public var text: String
    public var isError: Bool
    public var image: Image?
    /// The tool didn't run: macOS hasn't granted this yet (a `mac_access` kind), so the server asks with a card.
    public var needs: String?

    public init(text: String, isError: Bool = false, image: Image? = nil, needs: String? = nil) {
        self.text = text
        self.isError = isError
        self.image = image
        self.needs = needs
    }

    /// Didn't run for want of a macOS permission.
    public static func needs(_ kind: String) -> MacToolResult {
        MacToolResult(text: "This needs \(kind) on the Mac, which macOS hasn't granted yet.", isError: true, needs: kind)
    }

    public static func error(_ text: String) -> MacToolResult { MacToolResult(text: text, isError: true) }
    public static func jpeg(_ data: Data, text: String) -> MacToolResult { MacToolResult(text: text, image: Image(data: data.base64EncodedString(), mimeType: "image/jpeg")) }
}

/// `browser.importCookies`: cookies the Mac app read from the user's browser.
public struct ImportCookies: Encodable, Sendable {
    public var messageId: String?
    public var browser: CookieBrowser
    public var site: String?
    public var cookies: [Cookie]
}
public struct ImportCookiesResult: Decodable, Sendable { public let imported: Int; public let message: Message? }

public extension ModelProvider {
    /// The free option's limit, said where it's chosen (the first run's row, Settings → Model) and not only in the small
    /// note: OpenCode publishes no number or reset time, and a refusal can last a day or more.
    static let freeModelsLimit = "No account needed. Has a daily limit; when it's used up, free models can be unavailable for a day or more."
    /// What else to know (opencode.ai/docs/zen): the default model's provider keeps nothing, and OpenCode offers each
    /// free model only for a while.
    static let freeModelsNote = "Free for a limited time. The default model keeps nothing and isn't trained on your chats; some other free models keep data, and Settings → Model says which. Web search uses Exa, which needs no key."
}

struct CloudMoveStartParams: Encodable {
    var maxDevices: MaxDevices
    var oh: String?
    var storageQuotaBytes: Int64?
}

/// What migration.cloud.start, .cancel and .answer answer: the status, and the server-signed request to send.
public struct CloudMoveStep: Decodable, Sendable {
    public struct Send: Decodable, Sendable {
        public let move: String
        public let key: JSONValue
    }
    public let status: MigrationStatus
    public let send: Send?
}

private struct SaveSystemFileParams: Encodable {
    var revision: String?
    var path: String
    var text: String
    var modifiedAt: Int64
}
