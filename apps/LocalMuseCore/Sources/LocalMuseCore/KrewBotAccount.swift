// The KrewBot account (the cloud's protocol): Sign in with Apple is its only way in. The app
// talks to the accounts service itself: Apple's identity token, whose nonce binds this device's key
// (JOIN_NONCE), gets an lm-account token, encrypted to a one-time key this app made, kept in this device's Keychain
// with the device's approval chain. Shared by the iPhone and Mac apps (first run, Settings → Account).
#if canImport(AuthenticationServices)
import AuthenticationServices
#endif
import CryptoKit
import Foundation
import StoreKit
#if os(iOS)
import UIKit
#elseif os(macOS)
import AppKit
#endif

/// The account's hashes and nonces: what binds an Apple sign-in to a key, and the only form of Apple's user
/// ID anything keeps.
public enum AccountKeys {
    /// JOIN_NONCE(key): base64url(SHA-256("krewbot-join" || SPKI-DER(key))): the account sign-in's nonce, only ever sent
    /// to the accounts service.
    public static func joinNonce(_ key: PublicJWK) throws -> String { try nonce("krewbot-join", key) }
    /// ASSISTANT_NONCE(key, aid): base64url(SHA-256("krewbot-assistant" || SPKI-DER(key) || aid)), the nonce of a token
    /// sent to the assistant `aid` (a join, an invite): no use at the accounts service, nor at another assistant.
    public static func assistantNonce(_ key: PublicJWK, aid: String) throws -> String { try nonce("krewbot-assistant", key, Data(aid.utf8)) }
    /// This device key's lm-devproof over `identityToken` for `purpose` ("sign-in", "delete").
    static func deviceProof(_ purpose: String, identityToken: String, signer: RelaySigner, now: Date = Date()) throws -> String {
        try Signed.sign(.devproof, ["purpose": .string(purpose), "token": .string(Data(SHA256.hash(data: Data(identityToken.utf8))).base64URL),
                                    "iat": .number(now.timeIntervalSince1970.rounded(.down))], with: signer)
    }
    /// oh: base64url(SHA-256("krewbot-owner:" || sub)), the account hash.
    public static func accountHash(sub: String) -> String { Data(SHA256.hash(data: Data("krewbot-owner:\(sub)".utf8))).base64URL }

    private static func nonce(_ label: String, _ key: PublicJWK, _ suffix: Data = Data()) throws -> String {
        Data(SHA256.hash(data: Data(label.utf8) + (try key.publicKey().derRepresentation) + suffix)).base64URL
    }
}

/// What Apple's sheet gave back.
public struct AppleCredential: Sendable, Equatable {
    public var identityToken: String
    public var authorizationCode: String
    /// Apple's stable user ID for this team (the token's `sub`).
    public var user: String
    public init(identityToken: String, authorizationCode: String, user: String) {
        self.identityToken = identityToken
        self.authorizationCode = authorizationCode
        self.user = user
    }
}

/// Asks Apple to sign in with `nonce` (the email scope only).
public typealias AppleSignIn = @Sendable (_ nonce: String) async throws -> AppleCredential

/// The cloud's answer to "is there room for a private server?".
public struct ServerRoom: Equatable, Sendable {
    public enum Store: String, Sendable { case appstore, stripe }
    public enum Ask: Equatable, Sendable {
        /// Before paying: holds a place, if there's one.
        case hold
        /// Closed without paying: the place goes.
        case giveUp
        /// Told by email when there's room, or not any more.
        case tellMe(Bool)
    }

    public var room: Bool
    /// The place is held until then; nil: none needed.
    public var until: Date?
    /// Waiting to be told; with `room`, its turn came and the place is held for it.
    public var listed: Bool

    public init(room: Bool, until: Date? = nil, listed: Bool = false) {
        self.room = room
        self.until = until
        self.listed = listed
    }
}

/// What the account says about itself (its status).
public struct AccountStatus: Codable, Hashable, Sendable {
    public struct Features: Codable, Hashable, Sendable {
        public var moveToCloud: Bool
    }

    public struct Hosted: Codable, Hashable, Sendable {
        public var aid: String
        public var devices: Int
        public var uptimeHours: Double
        public var uptimeBudgetHours: Double

        /// "12 of 100 hours · resets Dec 1": this month's hours (UTC), and the day they start again.
        public func hoursText(now: Date = Date(), locale: Locale = .current) -> String {
            func n(_ h: Double) -> String { h.rounded() == h ? String(Int(h)) : String(format: "%.1f", h) }
            var utc = Calendar(identifier: .gregorian)
            utc.timeZone = TimeZone(identifier: "UTC")!
            let month = utc.dateInterval(of: .month, for: now)?.end ?? now
            let day = RelayError.day(month, locale: locale)
            return "\(n(uptimeHours)) of \(n(uptimeBudgetHours)) \(uptimeBudgetHours == 1 ? "hour" : "hours") · resets \(day)"
        }
    }

    /// A device signed in to the account.
    public struct Device: Codable, Hashable, Sendable {
        public var did: String
        public var name: String
        public var platform: String
        public var approvedAt: Double?
        public var lastUsedAt: Double?
    }

    /// An assistant on the account, and how to reach it.
    public struct Assistant: Codable, Hashable, Sendable {
        public var aid: String
        public var name: String?
        public var publicJwk: PublicJWK
        public var relayUrl: String
        /// Hosted: its gateway, for vouchers past the relay's monthly limit.
        public var gatewayUrl: String?
        /// "hosted" (the account holds only hosted assistants; "mac" and "shared" were before it).
        public var place: String
        public var ownerName: String?
        public var lastUsedAt: Double?

        /// Its KrewBot Cloud subscription; nil for one an admin made.
        public var subscription: Subscription?
        /// The size its Machine runs now ("base", "plus", "pro"); it differs from the subscription's tier until its
        /// next sleep or Apply now. Nil from an older cloud.
        public var size: String?
        /// Its storage folder's use and its tier's quota; nil without a bucket (or from an older cloud).
        public var storage: Storage?
        public var displayName: String { name ?? "Your assistant" }
    }

    /// A hosted assistant's storage folder: bytes used (measured hourly) and the tier's quota.
    public struct Storage: Codable, Hashable, Sendable {
        public var usedBytes: Int64
        public var quotaBytes: Int64
        public init(usedBytes: Int64, quotaBytes: Int64) {
            self.usedBytes = usedBytes
            self.quotaBytes = quotaBytes
        }
    }

    /// The tiers this environment sells in each store (Stripe only those whose price is set).
    public struct Sellable: Codable, Hashable, Sendable {
        public var appstore: [String]
        public var stripe: [String]
        public init(appstore: [String], stripe: [String]) {
            self.appstore = appstore
            self.stripe = stripe
        }
    }

    /// A device waiting for approval.
    /// A hosted assistant's subscription as the cloud follows it: `active`, `grace` (billing retrying) or `ended`
    /// (paused, no wakes); whether it renews; when the paid period ends (seconds).
    public struct Subscription: Codable, Hashable, Sendable {
        /// Where it was bought: "appstore" or "stripe" (the Mac); nil from an older cloud: the App Store.
        public var store: String?
        public var state: String
        public var autoRenew: Bool
        public var endsAt: Double?
        /// What it pays for ("base", "plus", "pro"); nil from an older cloud: Base.
        public var tier: String?
        /// A downgrade scheduled for the period's end (the contract's `pendingTier`, `pendingAt` in seconds).
        public var pendingTier: String?
        public var pendingAt: Double?
        public init(store: String? = nil, state: String, autoRenew: Bool, endsAt: Double? = nil, tier: String? = nil,
                    pendingTier: String? = nil, pendingAt: Double? = nil) {
            self.store = store
            self.state = state
            self.autoRenew = autoRenew
            self.endsAt = endsAt
            self.tier = tier
            self.pendingTier = pendingTier
            self.pendingAt = pendingAt
        }

        public var ended: Bool { state == "ended" }
        /// Bought on the Mac with Stripe: managed in Stripe's Customer Portal, not Apple's.
        public var stripe: Bool { store == "stripe" }
        /// Delete account waits while an App Store one will renew; a Stripe one is cancelled with it.
        public var blocksDelete: Bool { !stripe && !ended && autoRenew }
    }

    public struct Approval: Codable, Hashable, Sendable, Identifiable {
        public var id: String
        public var did: String
        public var name: String
        public var platform: String
        public var createdAt: Double?
    }

    public var code: String
    public var email: String?
    public var emailPrivate: Bool
    public var autoJoin: Bool
    public var plan: String
    public var status: String
    public var features: Features
    public var maxDevices: MaxDevices
    public var hosted: [Hosted]
    public var devices: [Device]
    public var assistants: [Assistant]
    public var approvals: [Approval]
    /// The tiers each store sells here; nil from an older cloud.
    public var sellable: Sellable?
    /// Paid, and its server couldn't be made yet: the cloud keeps trying, nothing to pay again.
    public var serverLate: ServerLate?

    public struct ServerLate: Codable, Hashable, Sendable {
        public var store: String
        public var since: Double
    }

    /// The Apple email, or "Private email (via Apple)" for a private relay address.
    public var emailText: String { emailPrivate || email == nil ? "Private email (via Apple)" : email! }

    /// The account's assistants, hosted only (an older cloud may still list a Mac's).
    public var hostedAssistants: [Assistant] { assistants.filter { $0.place == "hosted" } }
    /// One hosted assistant per account for now: "Get a private server" hides once there is one.
    public var hasHostedAssistant: Bool { !hostedAssistants.isEmpty }
    /// A KrewBot Cloud subscription that will renew: Delete account waits until it's cancelled.
    public var deleteWaitsForCancel: Bool { hostedAssistants.contains { $0.subscription?.blocksDelete == true } }
    /// An App Store subscription cancelled but still paid for: deleting loses the days left.
    public var paidDaysLeft: Bool { hostedAssistants.contains { $0.subscription.map { !$0.stripe && !$0.ended && !$0.autoRenew } ?? false } }
    /// A Stripe subscription not ended yet: Delete account cancels it now.
    public var deleteCancelsStripe: Bool { hostedAssistants.contains { $0.subscription.map { $0.stripe && !$0.ended } ?? false } }
    /// The account's KrewBot Cloud subscription (one hosted assistant), an ended one included; nil for none.
    public var subscription: Subscription? { hostedAssistants.lazy.compactMap(\.subscription).first }
    /// A hosted assistant still running (an admin's, or its subscription not ended): no second one is sold.
    /// A paused one is brought back by subscribing again.
    public var hasRunningHostedAssistant: Bool { hostedAssistants.contains { $0.subscription?.ended != true } }

    /// The Devices line: the account's own hosted assistant's devices, and the cap only while the relay
    /// enforces it (the cloud can pause it); nil when there's nothing to say.
    public func devicesText(capEnforced: Bool) -> String? {
        let used = hosted.first?.devices
        guard capEnforced else { return used.map { "\($0) \($0 == 1 ? "device" : "devices")" } }
        return used.map { "\($0) in use · \(maxDevices.perAssistant)" } ?? maxDevices.perAssistant
    }

    /// The cloud features turned on for the account, in words.
    public var enabledFeatures: [String] {
        features.moveToCloud ? ["Move to the cloud"] : []
    }
}

/// "Ada and Bo", "Ada, Bo and Cy".
public func joinedNames(_ names: [String]) -> String {
    guard let last = names.last else { return "" }
    return names.count == 1 ? last : names.dropLast().joined(separator: ", ") + " and " + last
}

/// A refusal from the accounts service (its `error`), or no answer.
public enum AccountError: Error, Equatable, LocalizedError {
    case refused(String)
    /// The voucher's `device_limit`: the account's vouchers a month, and when the next is allowed.
    case deviceLimit(limit: Int, resetsAt: Date)
    case unreachable
    /// The person closed Apple's sheet: nothing to say.
    case cancelled

    public var code: String? {
        switch self {
        case .refused(let c): c
        case .deviceLimit: "device_limit"
        case .unreachable, .cancelled: nil
        }
    }

    public var errorDescription: String? {
        switch self {
        case .unreachable: "Couldn't reach KrewBot. Check your connection and try again."
        case .cancelled: "Sign in with Apple was cancelled."
        case .deviceLimit(let limit, let resetsAt): Self.deviceLimitText(limit: limit, resetsAt: resetsAt)
        case .refused(let code):
            switch code {
            // Apple's token didn't check out, or is old: a new sign-in fixes both.
            case "bad_token", "not_fresh": "Sign in with Apple didn't go through. Try again."
            case "retired": "KrewBot now uses Sign in with Apple. Sign in again to continue."
            case "not_approved": "This device isn't approved on your account yet."
            // Asking for approval (this device), or answering one (an approved device's card).
            // The cloud answers asks in the hour after a deny with that deny.
            case "denied": "Your other device didn't allow this one. You can ask again in an hour."
            case "expired": "That approval request ran out after an hour. Ask again."
            case "answered": "One of your devices already answered that request."
            case "bad_approval": "That approval didn't go through. Try again."
            case "approved": "This device lost its approval. On one of your other devices, remove it under Settings → Account → Devices, then sign in here again."
            case "not_on_account": "That isn't on your KrewBot account any more."
            // The accounts service's limit on every route.
            case "rate_limited": "Too many tries for now. Wait a few minutes and try again."
            case "signed_out": "You're signed out of KrewBot."
            case "deleted": "That KrewBot account was deleted."
            case "suspended": "Your KrewBot account is suspended."
            case "move_running": "A move to the cloud is running. Wait for it to finish."
            // A private server (createHostedAssistant): Apple's transaction didn't check out, or ran out.
            case "not_subscribed": "The App Store didn't confirm your subscription. Try Restore purchases."
            case "subscription_expired": "Your KrewBot Cloud subscription has ended. Subscribe again to keep your assistant."
            // The cloud refuses Delete account while a KrewBot Cloud subscription will renew.
            case "subscription_active": "Your KrewBot Cloud subscription still renews. Cancel it in Manage subscription first, then delete your account."
            // One hosted assistant per account for now.
            case "one_per_account": "At the moment you can only have one hosted server."
            // The Customer Portal for an account that never paid by card.
            case "no_subscription": "There's no KrewBot Cloud subscription paid by card on this account."
            case "other_account": "The KrewBot Cloud subscription on this Apple Account belongs to a different KrewBot account. Sign out of KrewBot and sign in to the KrewBot account you used when you subscribed, or cancel that subscription in Manage subscription."
            // Any request that expired unanswered.
            case "try_later": "KrewBot didn't answer in time. Try again in a minute."
            case "other_cloud": "This assistant uses a different KrewBot service from the one you signed in to, so your account can't be used with it."
            // Plans.
            case "unknown_tier": "That plan isn't available on the Mac yet."
            case "not_owner": "Only the account that pays for this assistant can change its plan."
            case "no_change": "Your assistant already runs on this plan."
            default: "Couldn't do that right now. Try again later."
            }
        }
    }

    /// "This account has confirmed 3 devices this month. You can add another on Dec 1 or use another account.":
    /// the day in UTC, worded for the person's locale.
    public static func deviceLimitText(limit: Int, resetsAt: Date, locale: Locale = .current) -> String {
        "This account has confirmed \(limit) \(limit == 1 ? "device" : "devices") this month. "
            + "You can add another on \(RelayError.day(resetsAt, locale: locale)) or use another account."
    }
}

/// A one-time ECDH P-256 key: secret results come back encrypted to it.
public struct OneTimeKey: Sendable {
    let key: P256.KeyAgreement.PrivateKey

    public init() { key = P256.KeyAgreement.PrivateKey() }
    init(_ key: P256.KeyAgreement.PrivateKey) { self.key = key }
    init?(raw: Data) {
        guard let k = try? P256.KeyAgreement.PrivateKey(rawRepresentation: raw) else { return nil }
        key = k
    }
    var raw: Data { key.rawRepresentation }

    var publicJWK: JSONValue {
        let raw = key.publicKey.rawRepresentation
        return .object(["kty": .string("EC"), "crv": .string("P-256"), "x": .string(raw.prefix(32).base64URL),
                        "y": .string(raw.suffix(32).base64URL)])
    }

    /// Opens `box` (base64url epk "." iv "." ciphertext+tag) made for `requestId`: HKDF-SHA256 over the ECDH
    /// secret (empty salt, info "krewbot-result:" + id), AES-256-GCM with the id as associated data.
    func open(_ box: String, requestId: String) throws -> Data {
        let parts = box.split(separator: ".").map { Data(base64URL: String($0)) }
        guard parts.count == 3, let epk = parts[0], let iv = parts[1], let ct = parts[2], ct.count >= 16 else {
            throw AccountError.refused("bad_answer")
        }
        let secret = try key.sharedSecretFromKeyAgreement(with: P256.KeyAgreement.PublicKey(x963Representation: epk))
        let k = secret.hkdfDerivedSymmetricKey(using: SHA256.self, salt: Data(), sharedInfo: Data("krewbot-result:\(requestId)".utf8),
                                               outputByteCount: 32)
        let sealed = try AES.GCM.SealedBox(nonce: AES.GCM.Nonce(data: iv), ciphertext: ct.dropLast(16), tag: ct.suffix(16))
        return try AES.GCM.open(sealed, using: k, authenticating: Data(requestId.utf8))
    }
}

/// The accounts service's routes, each waiting out a 202 by asking for the result.
struct AccountService: Sendable {
    let base: URL
    var post: RelayPost = DeviceAttestation.urlSessionPost
    /// How long to keep asking for a pending request (each ask waits up to 20 s there).
    var patience: TimeInterval = 120

    /// POSTs `body` to `path`: the done request's id and result. `patience`: longer than usual (a deletion, an approval).
    func call(_ path: String, _ body: [String: JSONValue], patience: TimeInterval? = nil) async throws -> (request: String, result: JSONValue) {
        var answer = try await send(path, body)
        let wait = patience ?? self.patience
        let until = wait.isFinite ? Date().addingTimeInterval(wait) : .distantFuture
        while answer.status == 202, Date() < until {
            try Task.checkCancellation()
            answer = try await send("v1/account/result", ["request": answer.body["request"] ?? .null, "secret": answer.body["secret"] ?? .null])
        }
        guard answer.status == 200, let request = answer.body["request"]?.stringValue, let result = answer.body["result"] else {
            if answer.body["error"]?.stringValue == "device_limit", let limit = answer.body["limit"]?.numberValue,
               let at = answer.body["resetsAt"]?.numberValue {
                throw AccountError.deviceLimit(limit: Int(limit), resetsAt: Date(timeIntervalSince1970: at))
            }
            throw AccountError.refused(answer.body["error"]?.stringValue ?? "http_\(answer.status)")
        }
        return (request, result)
    }

    /// A secret result (★), opened with `key`.
    func secret(_ path: String, _ body: [String: JSONValue], key: OneTimeKey) async throws -> Data {
        var body = body
        body["key"] = key.publicJWK
        let r = try await call(path, body)
        return try key.open(r.result.stringValue ?? "", requestId: r.request)
    }

    func send(_ path: String, _ body: [String: JSONValue]) async throws -> (status: Int, body: [String: JSONValue]) {
        let reply: RelayReply
        do { reply = try await post(base.appendingPathComponent(path), body) } catch is CancellationError { throw CancellationError() } catch {
            throw AccountError.unreachable
        }
        return (reply.status, (try? JSONDecoder().decode([String: JSONValue].self, from: reply.body)) ?? [:])
    }
}

/// An accounts service's answer as this app got it, handed to the paired server (the server never
/// gets the token, only what came back): its HTTP status (0: not reached) and body.
public struct AccountAnswer: Codable, Equatable, Sendable {
    public var status: Int
    public var body: [String: JSONValue]
    public init(status: Int, body: [String: JSONValue]) {
        self.status = status
        self.body = body
    }
}

/// The signed-in account on this device: its token, approval chain and email (Keychain, this device only), and its
/// status as last read.
@MainActor
@Observable
public final class KrewBotAccount {
    public nonisolated static let defaultURL = URL(string: "https://krewbot-accounts.fly.dev")!
    public static let shared = KrewBotAccount()

    /// What this device keeps about its sign-in (one Keychain item, ThisDeviceOnly).
    struct Saved: Codable, Equatable {
        var token: String
        var cloud: String
        /// Apple's user ID (for the credential state at launch) and its hash, the account's `oh`.
        var user: String
        var oh: String
        var code: String
        var email: String?
        var emailPrivate: Bool
        var root: String
        /// This device's approval chain, from the root down to it: [] for the root itself. nil: not approved.
        var chain: [String]?
        var autoJoin: Bool
    }

    private(set) var saved: Saved?
    /// A callback must belong to this login, even after signing back in as the same user.
    public private(set) var loginGeneration = 0
    public private(set) var status: AccountStatus?
    /// The account was deleted (on this device or another): "Deleted with your account".
    public private(set) var deleted = false
    /// Signed out by Apple's "Stop Using" (credential state revoked): the first run says so once.
    public private(set) var stoppedUsing = false
    /// Signed out by another device's Remove, or the token running out: the page says so.
    public private(set) var signedOutElsewhere = false
    /// Waiting for an approved device to approve this one (an ask is under way).
    public var waitingForApproval: Bool { asking > 0 }
    private var asking = 0
    /// Why the last ask didn't end in an approval (`denied`, `expired`, …); nil while none was refused. A deny holds for
    /// this sign-in: nothing asks again by itself (the owner got a new card at each status read), only the person does.
    public private(set) var askRefusal: AccountError?
    /// The ask's answers that are a refusal to show (a way on: Ask again). Anything else (not reached, the cloud's 5xx or
    /// limit) is retried as before, and `approved` (approved on the account already) lets a purchase go on to the cloud.
    static let askRefusals: Set<String> = ["denied", "expired", "answered", "bad_approval"]
    public var denied: Bool { askRefusal == .refused("denied") }
    /// The ask automatic join makes by itself, while it runs.
    private var autoAsk: Task<Void, Never>?
    /// The last Apple identity token for this device's key made for each assistant (by aid), and when it was
    /// given: the assistant takes it for 10 minutes after its iat, so joins in that window cost no second Face ID.
    private var joinTokens: [String: (token: String, at: Date)] = [:]
    var service: AccountService
    private let keychainAccount: String
    /// Whether an accounts service may be used (PublishedBuild.allowsAccounts; tests decide for themselves).
    private let allowsCloud: @Sendable (URL) -> Bool
    /// Apple's sheet (tests: a stand-in).
    var apple: AppleSignIn
    /// This device's key (DeviceIdentity) and how it's named.
    var identity: () throws -> DeviceIdentity
    var deviceName: () -> String
    var platform: String
    /// StoreKit's ID for this device (AppStore.deviceVerificationID), sent with Apple's transaction so the cloud
    /// can check the transaction was given to this device (its `deviceVerification`) before passing it a subscription
    /// another account held (a deleted or purchase-made one).
    var deviceVerificationID: () -> UUID? = { AppStore.deviceVerificationID }
    /// Set by the app: this device left the account (signed out here, Stop Using, removed elsewhere): it forgets the
    /// assistants it reached through the account. `assistants`: their aids, as the account last listed them.
    public var onLeft: ((_ assistants: Set<String>) -> Void)?

    init(service: AccountService = AccountService(base: KrewBotAccount.defaultURL), keychainAccount: String = "krewbot-account",
         allowsCloud: @escaping @Sendable (URL) -> Bool = PublishedBuild.allowsAccounts(_:),
         apple: @escaping AppleSignIn = AppleIDSheet.default, identity: @escaping () throws -> DeviceIdentity = DeviceIdentity.load) {
        self.service = service
        self.keychainAccount = keychainAccount
        self.allowsCloud = allowsCloud
        self.apple = apple
        self.identity = identity
        deviceName = { DeviceNames.thisDevice }
        #if os(iOS)
        platform = AttestError.isPad ? "ipad" : "iphone"
        #else
        platform = "mac"
        #endif
        if let data = try? RelayKeychain.read(account: keychainAccount, service: Self.keychainService),
           let s = try? JSONDecoder().decode(Saved.self, from: data) {
            saved = s
            // The token is good only at the accounts service that gave it (one this build may use).
            if let cloud = URL(string: s.cloud), allowsCloud(cloud) { self.service = AccountService(base: cloud, post: service.post) }
        } else {
            // An email sign-in kept by an older version (retired, no migration).
            RelayKeychain.delete(account: keychainAccount, service: Self.keychainService)
        }
    }

    #if DEBUG
    /// UI tests (UITestServer's plan stand-in): an account that only reports `status` (signed out, its own Keychain
    /// item, so refresh() reads nothing and the app's account is never touched).
    public static func standIn(status: AccountStatus) -> KrewBotAccount {
        let a = KrewBotAccount(keychainAccount: "krewbot-account-uitest-standin")
        a.status = status
        return a
    }
    #endif

    /// The accounts service of the server this app is paired with (its cloud.url, in relay.status). Signed in,
    /// the account stays where it signed in. A published app follows only the publisher's.
    public func use(cloud: URL) {
        guard !signedIn, cloud != service.base, allowsCloud(cloud) else { return }
        service = AccountService(base: cloud, post: service.post, patience: service.patience)
    }

    /// A test process gets its own, as RelayKeychain.service: tests never write the app's account items. So does the app
    /// a UI test launches: reading the real item from a local build stops the launch at a Keychain password prompt.
    static let keychainService = service(test: NSClassFromString("XCTestCase") != nil, environment: ProcessInfo.processInfo.environment)
    nonisolated static func service(test: Bool, environment: [String: String]) -> String {
        var uiTest = false
        #if DEBUG
        uiTest = environment["KREWBOT_UI_TEST_SERVER"] != nil
        #endif
        return "KrewBot.account" + (test || uiTest ? ".tests" : "")
    }
    public var signedIn: Bool { saved != nil }
    /// Approved on the account: it may approve others, and joins with its chain.
    public var approved: Bool { saved?.chain != nil }
    /// Joins need no approval: approved, or the account lets new devices join by themselves (the account's Always option).
    public var mayJoin: Bool { approved || (status?.autoJoin ?? saved?.autoJoin ?? true) }
    public var chain: [String] { saved?.chain ?? [] }
    /// The account hash (`oh`).
    public var accountHash: String? { saved?.oh }
    /// While this device waits for approval the cloud hides the account's details (code "", no email): no code
    /// and no email then, unless an earlier read kept them.
    public var accountCode: String? { [status?.code, saved?.code].lazy.compactMap { $0 }.first { !$0.isEmpty } }
    public var emailText: String? {
        guard let s = saved else { return nil }
        if let st = status, !st.code.isEmpty { return st.emailText }
        return s.code.isEmpty ? nil : s.emailPrivate || s.email == nil ? "Private email (via Apple)" : s.email!
    }
    /// The account's other devices, where an approval is asked, each name once: a device waiting for approval
    /// sees only kinds ("iPhone", "Mac") and no key IDs, its own among them.
    public var otherDeviceNames: [String] {
        var seen = Set<String>()
        return (status?.devices ?? []).filter { $0.did != did }.map(\.name).filter { seen.insert($0).inserted }
    }
    /// This device's key ID on the account (`did`).
    public var did: String? { try? identity().did }
    /// This device's public key (its sign-in token's JOIN_NONCE is of it).
    public var publicKey: PublicJWK? { try? identity().signer.publicJWK }
    /// The ID (`jti`) of this device's account token, in its lm-join so the gateway can check the
    /// device is still on the account before waking the assistant. The ID alone lets no one in anywhere.
    public var tokenId: String? {
        guard let part = saved?.token.split(separator: ".").dropFirst().first, let payload = Data(base64URL: String(part)),
              let claims = try? JSONDecoder().decode(Claims.self, from: payload) else { return nil }
        return claims["jti"]?.stringValue
    }

    // MARK: - signing in

    /// Sign in with Apple: Apple's sheet, then the accounts service. Afterwards `approved` says whether joins
    /// need an approval first.
    public func signIn() async throws {
        let me = try identity()
        let generation = loginGeneration
        let credential = try await apple(AccountKeys.joinNonce(me.signer.publicJWK))
        guard generation == loginGeneration else { throw AccountError.cancelled }
        try await complete(credential, identity: me)
    }

    /// The nonce for Apple's own Sign in with Apple button (its request), as `signIn` asks with.
    public func joinNonce() throws -> String { try AccountKeys.joinNonce(identity().signer.publicJWK) }

    /// The Sign in with Apple button's answer (its request had `joinNonce()`).
    public func complete(_ credential: AppleCredential) async throws { try await complete(credential, identity: identity()) }

    private func complete(_ c: AppleCredential, identity me: DeviceIdentity) async throws {
        let generation = loginGeneration
        let jwk = me.signer.publicJWK
        let device: JSONValue = .object(["jwk": .object(["kty": .string(jwk.kty), "crv": .string(jwk.crv), "x": .string(jwk.x), "y": .string(jwk.y)]),
                                         "name": .string(String(deviceName().prefix(64))), "platform": .string(platform)])
        let proof = try AccountKeys.deviceProof("sign-in", identityToken: c.identityToken, signer: me.signer)
        let plain = try await service.secret("v1/account/apple", ["identityToken": .string(c.identityToken), "deviceProof": .string(proof),
                                                                  "authorizationCode": .string(c.authorizationCode), "device": device], key: OneTimeKey())
        guard generation == loginGeneration else { throw AccountError.cancelled }
        let r = try JSONDecoder().decode(SignInResult.self, from: plain)
        let isRoot = r.root == me.did
        // The root needs no link; an approved device keeps the chain it was approved with.
        if let prior = saved, prior.user != c.user { leave(stoppedUsing: false) }
        let chain: [String]? = isRoot ? [] : (r.device.approved ? saved?.chain : nil)
        try save(Saved(token: r.token, cloud: service.base.absoluteString, user: c.user, oh: AccountKeys.accountHash(sub: c.user), code: r.code,
                       email: r.email, emailPrivate: r.emailPrivate, root: r.root, chain: chain, autoJoin: r.autoJoin))
        loginGeneration &+= 1
        deleted = false
        stoppedUsing = false
        signedOutElsewhere = false
        askRefusal = nil
        try? await refresh()
    }

    private struct SignInResult: Decodable {
        struct Device: Decodable { var first: Bool; var approved: Bool }
        var token: String
        var code: String
        var email: String?
        var emailPrivate: Bool
        var device: Device
        var autoJoin: Bool
        var root: String
    }

    /// An Apple identity token for this device's key made for the assistant `aid` that it still takes (10
    /// minutes after its iat, so at most 9 here): the last one, or a new one from Apple's sheet (one Face ID).
    public func joinToken(aid: String, now: Date = Date()) async throws -> String {
        if let t = freshJoinToken(aid: aid, now: now) { return t }
        let me = try identity()
        let generation = loginGeneration
        let c = try await apple(AccountKeys.assistantNonce(me.signer.publicJWK, aid: aid))
        guard generation == loginGeneration else { throw AccountError.cancelled }
        joinTokens[aid] = (c.identityToken, now)
        return c.identityToken
    }

    /// What a join through the account carries: the last token for that assistant while it's fresh; else nothing for an
    /// approved device, which joins on its key and chain alone; else a new token from Apple's sheet (one Face ID).
    public func joinProof(aid: String) async throws -> AccountProof {
        if let t = freshJoinToken(aid: aid) { return AccountProof(apple: t, chain: chain) }
        if approved { return AccountProof(apple: nil, chain: chain) }
        return AccountProof(apple: try await joinToken(aid: aid), chain: chain)
    }

    /// The last token for the assistant `aid`, while it's fresh (no sheet).
    public func freshJoinToken(aid: String, now: Date = Date()) -> String? {
        guard let t = joinTokens[aid], now.timeIntervalSince(t.at) < 540 else { return nil }
        return t.token
    }

    /// An assistant refused `token` (bad_token, not_fresh, removed_key): it isn't offered again, so the next join asks
    /// Apple for a new one (one Face ID) instead of retrying with it until it ages out.
    public func dropJoinToken(_ token: String) {
        joinTokens = joinTokens.filter { $0.value.token != token }
    }


    // MARK: - approvals

    /// Asks the account's approved devices to approve this one, and waits (up to an hour) for the answer: the
    /// chain is kept. Refused `denied` when one said no.
    public func askForApproval() async throws {
        guard let s = saved, s.chain == nil else { return }
        let me = try identity()
        asking += 1
        defer { asking -= 1 }
        askRefusal = nil
        do { try await ask(s, me) } catch let e as AccountError where Self.askRefusals.contains(e.code ?? "") && !Task.isCancelled {
            // Not for a sign-in that ended (or changed) meanwhile.
            if saved?.oh == s.oh { askRefusal = e }
            throw e
        }
        // Approved: the status read while waiting was a waiting device's (no assistants' details): read it again.
        if saved?.chain != nil { try? await refresh() }
    }

    /// Check again / Ask again (the waiting screen): the ask under way is dropped and made again, so an approval given
    /// meanwhile comes back at once; after a refusal (a deny, an hour unanswered) it's the person asking again.
    /// Returns once that ask is answered.
    /// False (nothing done) while one is under way.
    @discardableResult
    public func askAgain() async -> Bool {
        // A second tap while one is under way: it would drop that ask and raise a second card on the other devices.
        guard !askingAgain else { return false }
        askingAgain = true
        defer { askingAgain = false }
        autoAsk?.cancel()
        autoAsk = nil
        askRefusal = nil
        try? await refresh()
        if autoAsk == nil { startAsk() }
        await autoAsk?.value
        return true
    }

    private var askingAgain = false

    /// The refusal's words for the waiting screen: "ask again in an hour" only where the cloud holds a deny that long
    /// (auto-join on: this device's asks are answered with it meanwhile).
    public var askRefusalText: String? {
        guard let askRefusal else { return nil }
        if denied, status?.autoJoin != true { return "Your other device didn't allow this one." }
        return askRefusal.localizedDescription
    }

    private func startAsk() {
        autoAsk = Task {
            try? await askForApproval()
            if !Task.isCancelled { autoAsk = nil }
        }
    }

    private func ask(_ s: Saved, _ me: DeviceIdentity) async throws {
        let generation = loginGeneration
        let asked = try await service.call("v1/account/approvals/ask", [
            "token": .string(s.token),
            "device": .object(["did": .string(me.did), "name": .string(String(deviceName().prefix(64))), "platform": .string(platform)]),
        ])
        // An approved device's ask may come back with its approval at once (the stored chain); else wait for the answer.
        var answer = asked.result
        if answer["approval"] == nil {
            guard let id = asked.result["id"]?.stringValue else { throw AccountError.refused("bad_answer") }
            answer = try await service.call("v1/account/approvals/wait", ["token": .string(s.token), "id": .string(id)], patience: 3700).result
        }
        if answer["denied"] == .bool(true) { throw AccountError.refused("denied") }
        guard let approval = answer["approval"]?.stringValue, case .array(let links)? = answer["chain"] else { throw AccountError.refused("bad_answer") }
        // Signed out (or into another account) meanwhile: this answer isn't for the sign-in there is now.
        guard generation == loginGeneration, var updated = saved, updated.oh == s.oh else { return }
        // The approver's chain, then the link naming this device.
        updated.chain = links.compactMap(\.stringValue) + [approval]
        try save(updated)
    }

    /// The card's Allow or Deny for a device waiting: Allow signs its lm-approve, with this device's own chain.
    public func answer(_ a: AccountStatus.Approval, allow: Bool, now: Double = Date().timeIntervalSince1970) async throws {
        guard let s = saved else { throw AccountError.refused("signed_out") }
        var body: [String: JSONValue] = ["token": .string(s.token), "id": .string(a.id)]
        if allow {
            guard let chain = s.chain else { throw AccountError.refused("not_approved") }
            let me = try identity()
            body["approval"] = .string(try Signed.sign(.approve, [
                "oh": .string(s.oh), "did": .string(a.did), "name": .string(a.name), "platform": .string(a.platform),
                "by": .string(me.did), "iat": .number(now.rounded(.down)), "jti": .string(UUID().uuidString.lowercased()),
            ], with: me.signer))
            body["chain"] = .array(chain.map(JSONValue.string))
        } else {
            body["deny"] = .bool(true)
        }
        do { _ = try await service.call("v1/account/approvals/answer", body) } catch let e as AccountError where ["answered", "expired"].contains(e.code) {
            // Answered on another device, or its hour is over: the card goes, and says why.
            status?.approvals.removeAll { $0.id == a.id }
            throw e
        }
        status?.approvals.removeAll { $0.id == a.id }
    }

    // MARK: - the account log: Remove, Forget, the setting, Sign out

    /// An lm-acctlog entry signed by this device, with its chain.
    func entry(_ op: String, _ extra: Claims = [:], now: Double = Date().timeIntervalSince1970) throws -> String {
        guard let s = saved else { throw AccountError.refused("signed_out") }
        let me = try identity()
        var claims: Claims = ["oh": .string(s.oh), "op": .string(op), "iat": .number(now.rounded(.down)),
                              "jti": .string(UUID().uuidString.lowercased()), "chain": .array((s.chain ?? []).map(JSONValue.string))]
        claims.merge(extra) { _, new in new }
        return try Signed.sign(.acctlog, claims, with: me.signer)
    }

    private func file(_ path: String, _ entry: String) async throws {
        guard let s = saved else { throw AccountError.refused("signed_out") }
        _ = try await service.call(path, ["token": .string(s.token), "entry": .string(entry)])
    }

    /// Remove: that device leaves every assistant on the account and its session ends.
    public func removeDevice(did: String) async throws {
        try await file("v1/account/devices/remove", entry("remove", ["did": .string(did)]))
        status?.devices.removeAll { $0.did == did }
    }

    /// The name of the assistant `aid` on the account, as the cloud keeps it (the assistant's own, as it last
    /// sent it; the cloud never names it apart, so the account's own "Name this assistant" is gone), or "Your assistant".
    public func assistantName(_ aid: String) -> String {
        status?.assistants.first { $0.aid == aid }?.displayName ?? "Your assistant"
    }

    /// "New devices on my Apple ID join automatically" (on by default).
    public func setAutoJoin(_ on: Bool) async throws {
        try await file("v1/account/settings", entry("setting", ["value": .object(["autoJoin": .bool(on)])]))
        status?.autoJoin = on
        if var s = saved {
            s.autoJoin = on
            try? save(s)
        }
    }

    /// Sign out: this device's session ends and it leaves every assistant it joined through the account.
    /// `stoppedUsing`: Apple's credential state said revoked: the first run says why.
    public func signOut(stoppedUsing: Bool = false) async throws {
        let generation = loginGeneration
        guard let s = saved else { return }
        if let e = try? entry("remove", ["did": .string(try identity().did)]) {
            do { _ = try await service.call("v1/account/sign-out", ["token": .string(s.token), "entry": .string(e)]) } catch let e as AccountError
                where stoppedUsing || e.code == "signed_out" || e.code == "deleted" {}
        }
        if generation == loginGeneration { leave(stoppedUsing: stoppedUsing) }
    }

    /// Reset on this iPhone (TestFlight): the cloud forgets this device's session when it can be reached;
    /// signed out here either way (no network, or no approved device left to say so).
    public func signOutHere() async {
        try? await signOut()
        if signedIn { leave(stoppedUsing: false) }
    }

    /// Delete account: confirmed with a fresh Apple sign-in; the accounts service revokes its Apple token.
    /// Hosted assistants go with it after their goodbye, so this waits until it's answered.
    public func delete() async throws {
        guard let s = saved else { return }
        // Always a new sheet: it confirms the deletion. With this device key's proof over it.
        let me = try identity()
        let identityToken = try await apple(AccountKeys.joinNonce(me.signer.publicJWK)).identityToken
        try await delete(token: s.token, identityToken: identityToken, identity: me)
        forget(deleted: true)
    }

    /// Reset KrewBot (dev and beta builds): deletes the account of the Apple ID in the sheet. Signed out, this
    /// device signs in first; an unapproved device is on the account, all a deletion needs. An Apple ID without an
    /// account gets one and loses it at once: nothing changes. One sheet: the cloud takes a token once per purpose,
    /// and both bind this device's key, so the sign-in's token also confirms the deletion. Throws `.cancelled` (the
    /// sheet closed), `.unreachable`, or the cloud's refusal (`subscription_active`).
    public func deleteForReset() async throws {
        let me = try identity()
        let c = try await apple(AccountKeys.joinNonce(me.signer.publicJWK))
        if !signedIn { try await complete(c, identity: me) }
        guard let s = saved else { return }
        do { try await delete(token: s.token, identityToken: c.identityToken, identity: me) } catch AccountError.refused("deleted") {}
        forget(deleted: false)
    }

    private func delete(token: String, identityToken: String, identity me: DeviceIdentity) async throws {
        let proof = try AccountKeys.deviceProof("delete", identityToken: identityToken, signer: me.signer)
        _ = try await service.call("v1/account/delete", ["token": .string(token), "identityToken": .string(identityToken),
                                                        "deviceProof": .string(proof), "key": OneTimeKey().publicJWK], patience: .infinity)
    }

    /// Apple's credential state at launch: revoked or gone is "Stop Using", the same as a sign-out everywhere.
    /// The iPhone only: the Mac signs in on the web and learns of Stop Using from the account log.
    public func checkCredentialState() async {
        #if os(iOS)
        guard let user = saved?.user, PublishedBuild.isPublished, let state = try? await ASAuthorizationAppleIDProvider().credentialState(forUserID: user)
        else { return }
        if state == .revoked || state == .notFound { try? await signOut(stoppedUsing: true) }
        #endif
    }

    /// Watches for Apple revoking the credential while the app runs (credentialRevokedNotification).
    public func watchRevocation() {
        #if os(iOS)
        NotificationCenter.default.addObserver(forName: ASAuthorizationAppleIDProvider.credentialRevokedNotification, object: nil, queue: .main) { _ in
            Task { @MainActor in await KrewBotAccount.shared.checkCredentialState() }
        }
        #endif
    }

    /// The Stop Using notice was seen.
    public func dismissStoppedUsing() { stoppedUsing = false }

    // MARK: - status

    /// Reads the account's status. Removed, signed out or deleted elsewhere: this device leaves the account.
    public func refresh() async throws {
        let generation = loginGeneration
        guard let s = saved else { return }
        do {
            let plain = try await service.secret("v1/account/status", ["token": .string(s.token)], key: OneTimeKey())
            guard generation == loginGeneration, var updated = saved, updated.token == s.token else { return }
            let st = try JSONDecoder().decode(AccountStatus.self, from: plain)
            status = st
            lastRead = Date()
            // In its last 30 days the token comes back renewed; it replaces the kept one, quietly.
            if let renewed = (try? JSONDecoder().decode(Renewal.self, from: plain))?.token { updated.token = renewed }
            // Hidden while this device waits for approval: what was kept stays.
            if !st.code.isEmpty {
                updated.code = st.code
                updated.email = st.email
                updated.emailPrivate = st.emailPrivate
            }
            updated.autoJoin = st.autoJoin
            if updated != saved { try? save(updated) }
            // With automatic join on, a device not approved yet asks for itself, and the cloud approves it at once
            // (one the account removed before waits for an Allow).
            if updated.chain == nil, st.autoJoin, autoAsk == nil, !denied { startAsk() }
        } catch let e as AccountError where ["signed_out", "deleted", "retired"].contains(e.code ?? "") {
            guard generation == loginGeneration, saved?.token == s.token else { return }
            if e.code == "deleted" {
                let aids = Set(status?.assistants.map(\.aid) ?? [])
                forget(deleted: true)
                onLeft?(aids)
            } else { leave(stoppedUsing: false, elsewhere: true) }
        }
    }

    private struct Renewal: Decodable { var token: String? }

    /// The status read again when the last read is older than `maxAge` (each read is a request the admin answers).
    public func refreshIfStale(maxAge: TimeInterval = 3600, now: Date = Date()) async {
        guard signedIn, now.timeIntervalSince(lastRead ?? .distantPast) > maxAge else { return }
        lastRead = now
        try? await refresh()
    }

    private var lastRead: Date?

    /// The kept account token (the suite puts an aged one in its place).
    var token: String? {
        get { saved?.token }
        set {
            guard var s = saved, let newValue else { return }
            s.token = newValue
            try? save(s)
        }
    }

    // MARK: - for the paired server

    /// The token, for a call this app makes for the paired server (a move to the cloud), only when the server's
    /// accounts service is the one the token came from. Never handed to the server.
    func token(forServerCloud serverCloud: String?) throws -> String {
        guard let token = saved?.token else { throw AccountError.refused("signed_out") }
        let theirs = serverCloud.flatMap(URL.init(string:)) ?? Self.defaultURL
        guard let issuer = PublishedBuild.origin(of: service.base), PublishedBuild.origin(of: theirs) == issuer else {
            throw AccountError.refused("other_cloud")
        }
        return token
    }

    /// A move request the paired server signed (migration.cloud.start or .cancel), sent with this app's
    /// token; the answer, encrypted to the server's one-time key, is for the server (migration.cloud.answer).
    public func sendMove(_ move: String, key: JSONValue, serverCloud: String?) async throws -> AccountAnswer {
        let token = try token(forServerCloud: serverCloud)
        guard let r = try? await service.send("v1/account/move", ["token": .string(token), "move": .string(move), "key": key]) else {
            return AccountAnswer(status: 0, body: ["error": .string("network")])
        }
        return AccountAnswer(status: r.status, body: r.body)
    }

    /// Past the relay's monthly limit: a voucher (lm-gwvoucher) this device attests with. Refused
    /// `device_limit` (`.deviceLimit`), `signed_out`, `deleted`, `suspended`.
    public func voucher(did: String) async throws -> String {
        guard let token = saved?.token else { throw AccountError.refused("signed_out") }
        do {
            let r = try await service.call("v1/account/voucher", ["token": .string(token), "did": .string(did)])
            guard let v = r.result["voucher"]?.stringValue else { throw AccountError.refused("bad_answer") }
            return v
        } catch let e as AccountError where e.code == "signed_out" || e.code == "deleted" {
            if e.code == "deleted" { forget(deleted: true) } else { leave(stoppedUsing: false, elsewhere: true) }
            throw e
        }
    }

    // MARK: - a private server (KrewBot Cloud)

    /// The UUID this account's App Store purchases carry (`appAccountToken`): made from the account hash (`oh`), so
    /// it's the same on every device of the account and the cloud can tell whose subscription a transaction is.
    /// Nil signed out.
    public var purchaseToken: UUID? {
        guard let oh = saved?.oh else { return nil }
        return Self.purchaseToken(accountHash: oh)
    }

    /// A v5-style (name-based) UUID of SHA-256("krewbot-cloud:" + oh).
    public nonisolated static func purchaseToken(accountHash oh: String) -> UUID {
        var b = Array(SHA256.hash(data: Data("krewbot-cloud:\(oh)".utf8)).prefix(16))
        b[6] = (b[6] & 0x0F) | 0x50
        b[8] = (b[8] & 0x3F) | 0x80
        return UUID(uuid: (b[0], b[1], b[2], b[3], b[4], b[5], b[6], b[7], b[8], b[9], b[10], b[11], b[12], b[13], b[14], b[15]))
    }

    /// A private server: Apple's signed transaction for the subscription gets a hosted assistant on this account (or
    /// the one it already has: the cloud knows it by the original transaction). No invite: the assistant is on
    /// the account, and every device signed in to it joins it (AccountJoin), this one first. Placing a machine takes
    /// a while: waits up to 5 minutes. The answer: the new assistant's `aid`.
    public func createHostedAssistant(signedTransaction: String) async throws -> String {
        guard let token = saved?.token else { throw AccountError.refused("signed_out") }
        do {
            let r = try await service.call("v1/account/cloud/create",
                                           cloudCreateBody(token: token, signedTransaction: signedTransaction), patience: 300)
            guard let aid = r.result["aid"]?.stringValue else { throw AccountError.refused("bad_answer") }
            try? await refresh()
            return aid
        } catch let e as AccountError where e.code == "signed_out" || e.code == "deleted" {
            if e.code == "deleted" { forget(deleted: true) } else { leave(stoppedUsing: false, elsewhere: true) }
            throw e
        }
    }

    /// The Apple ID's subscription reported for this account (cloud/create `record`): the cloud records it, with
    /// the notices it kept for it (a cancel), and places nothing. Quiet: the next launch or StoreKit change reports again.
    public func recordSubscription(signedTransaction: String) async {
        guard let token = saved?.token, approved else { return }
        var body = cloudCreateBody(token: token, signedTransaction: signedTransaction)
        body["record"] = .bool(true)
        _ = try? await service.call("v1/account/cloud/create", body, patience: 60)
        try? await refresh()
    }

    /// cloud/create's body: the account token, Apple's transaction and this device's verification ID.
    private func cloudCreateBody(token: String, signedTransaction: String) -> [String: JSONValue] {
        var body: [String: JSONValue] = ["token": .string(token), "transaction": .string(signedTransaction)]
        if let id = deviceVerificationID() { body["deviceVerificationId"] = .string(id.uuidString.lowercased()) }
        return body
    }

    /// Whether there's room for a new private server, asked before anything is paid: a yes holds a place while the
    /// person pays. A cloud that doesn't know the question has room.
    public func serverRoom(_ ask: ServerRoom.Ask, store: ServerRoom.Store, tier: CloudTier, sandbox: Bool = false) async throws -> ServerRoom {
        guard let token = saved?.token else { throw AccountError.refused("signed_out") }
        var body: [String: JSONValue] = ["token": .string(token), "store": .string(store.rawValue), "tier": .string(tier.rawValue)]
        if sandbox { body["sandbox"] = .bool(true) }
        switch ask {
        case .hold: break
        case .giveUp: body["cancel"] = .bool(true)
        case .tellMe(let on): body["list"] = .bool(on)
        }
        do {
            let r = try await service.call("v1/account/cloud/room", body).result
            return ServerRoom(room: r["room"]?.bool ?? true, until: r["until"]?.numberValue.map { Date(timeIntervalSince1970: $0) },
                              listed: r["listed"]?.bool ?? false)
        } catch AccountError.refused("not_found") {
            return ServerRoom(room: true)
        }
    }

    // MARK: - KrewBot Cloud bought on the Mac (Stripe)

    /// Stripe's Checkout page for this account's subscription (its link encrypted to this device).
    /// Refused `one_per_account`, `not_approved`, `signed_out`, `suspended`, `try_later`.
    public func checkoutURL(tier: CloudTier = .base) async throws -> URL {
        try await stripeLink("v1/account/cloud/checkout", tier == .base ? [:] : ["tier": .string(tier.rawValue)])
    }

    /// Apply now: the hosted assistant `aid` restarts at its subscription's tier at once (about 10 s; a running job
    /// stops). Refused `not_owner`, `no_change`, `try_later`.
    public func applyTier(aid: String) async throws {
        guard let token = saved?.token else { throw AccountError.refused("signed_out") }
        _ = try await service.call("v1/account/cloud/apply-tier", ["token": .string(token), "aid": .string(aid)])
        try? await refresh()
    }

    /// Stripe's Customer Portal (Manage subscription), the same way. Refused `no_subscription`, `try_later`.
    public func portalURL() async throws -> URL { try await stripeLink("v1/account/cloud/portal") }

    /// The nudge once Checkout came back paid: the hosted assistant's `aid` once it's placed, nil not yet.
    /// Refused `other_account`, `one_per_account`, `try_later`.
    public func checkoutDone(session: String) async throws -> String? {
        guard let token = saved?.token else { throw AccountError.refused("signed_out") }
        return try await service.call("v1/account/cloud/checkout/done", ["token": .string(token), "session": .string(session)]).result["aid"]?.stringValue
    }

    private func stripeLink(_ path: String, _ extra: [String: JSONValue] = [:]) async throws -> URL {
        guard let token = saved?.token else { throw AccountError.refused("signed_out") }
        struct Link: Decodable { var url: URL }
        let body = extra.merging(["token": .string(token)]) { _, t in t }
        let url = try JSONDecoder().decode(Link.self, from: await service.secret(path, body, key: OneTimeKey())).url
        guard url.scheme == "https" else { throw AccountError.refused("bad_answer") }
        return url
    }

    // MARK: - private

    /// This device is off the account: the app forgets what it reached through it, then the sign-in goes.
    private func leave(stoppedUsing: Bool, elsewhere: Bool = false) {
        let aids = Set(status?.assistants.map(\.aid) ?? [])
        forget(deleted: false)
        self.stoppedUsing = stoppedUsing
        signedOutElsewhere = elsewhere && !stoppedUsing
        onLeft?(aids)
    }

    private func forget(deleted: Bool) {
        loginGeneration &+= 1
        RelayKeychain.delete(account: keychainAccount, service: Self.keychainService)
        saved = nil
        status = nil
        joinTokens = [:]
        lastRead = nil
        autoAsk?.cancel()
        autoAsk = nil
        askRefusal = nil
        self.deleted = deleted
        signedOutElsewhere = false
    }

    private func save(_ s: Saved) throws {
        try RelayKeychain.write(JSONEncoder().encode(s), account: keychainAccount, service: Self.keychainService)
        saved = s
    }
}

#if canImport(AuthenticationServices)
/// Apple's Sign in with Apple sheet (ASAuthorizationController), asking for the email only.
@MainActor
public final class AppleIDSheet: NSObject, ASAuthorizationControllerDelegate, ASAuthorizationControllerPresentationContextProviding {
    private var continuation: CheckedContinuation<AppleCredential, Error>?
    /// The sheet showing (the controller doesn't keep its delegate).
    private static var showing: AppleIDSheet?

    /// This app's way to sign in: the sheet on the iPhone, Apple's web page on the Mac (Developer ID apps can't
    /// have the sheet).
    #if os(macOS)
    public static let `default`: AppleSignIn = AppleWebSignIn.signIn(nonce:)
    #else
    public static let `default`: AppleSignIn = AppleIDSheet.signIn(nonce:)
    #endif

    @Sendable public nonisolated static func signIn(nonce: String) async throws -> AppleCredential {
        try await MainActor.run { () -> AppleIDSheet in
            let sheet = AppleIDSheet()
            showing = sheet
            return sheet
        }.run(nonce: nonce)
    }

    private func run(nonce: String) async throws -> AppleCredential {
        defer { Self.showing = nil }
        let request = ASAuthorizationAppleIDProvider().createRequest()
        request.requestedScopes = [.email]
        request.nonce = nonce
        return try await withCheckedThrowingContinuation { c in
            continuation = c
            let controller = ASAuthorizationController(authorizationRequests: [request])
            controller.delegate = self
            controller.presentationContextProvider = self
            #if os(macOS)
            NSApp.activate() // as Stripe's sheet: in front, on the window presenting it
            #endif
            controller.performRequests()
        }
    }

    /// Apple's answer as KrewBot uses it: the token and code as text, and the user ID.
    public static func credential(_ authorization: ASAuthorization) throws -> AppleCredential {
        guard let c = authorization.credential as? ASAuthorizationAppleIDCredential,
              let token = c.identityToken.flatMap({ String(data: $0, encoding: .utf8) }),
              let code = c.authorizationCode.flatMap({ String(data: $0, encoding: .utf8) })
        else { throw AccountError.refused("bad_token") }
        return AppleCredential(identityToken: token, authorizationCode: code, user: c.user)
    }

    /// Cancelled is quiet; anything else is "didn't go through".
    public static func mapped(_ error: Error) -> AccountError {
        (error as? ASAuthorizationError)?.code == .canceled ? .cancelled : .refused("bad_token")
    }

    public func authorizationController(controller: ASAuthorizationController, didCompleteWithAuthorization authorization: ASAuthorization) {
        continuation?.resume(with: Result { try Self.credential(authorization) })
        continuation = nil
    }

    public func authorizationController(controller: ASAuthorizationController, didCompleteWithError error: Error) {
        continuation?.resume(throwing: Self.mapped(error))
        continuation = nil
    }

    public func presentationAnchor(for controller: ASAuthorizationController) -> ASPresentationAnchor {
        #if os(iOS)
        UIApplication.shared.connectedScenes.compactMap { ($0 as? UIWindowScene)?.keyWindow }.first ?? ASPresentationAnchor()
        #else
        PresentingWindow.anchor()
        #endif
    }
}
#endif

/// How Stripe's sheet came back (the accounts service sends it on to `krewbot://stripe`).
public enum StripeReturn: Equatable, Sendable {
    /// `?session=cs_…`: Checkout paid (or its free week started): the app nudges the cloud with it.
    case paid(session: String)
    /// `?cancelled=1`, or closed by the person: nothing happened.
    case cancelled
    /// No query: back from the Customer Portal: the status is read again.
    case back

    /// The sheet's callback; anything else (another link, a malformed session) counts as cancelled.
    public init(_ url: URL?) {
        guard let url, url.scheme == "krewbot", url.host == "stripe" else { self = .cancelled; return }
        let items = URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems ?? []
        if let session = items.first(where: { $0.name == "session" })?.value {
            self = session.range(of: "^cs_(live|test)_[A-Za-z0-9]{1,200}$", options: .regularExpression) != nil ? .paid(session: session) : .cancelled
        } else {
            self = items.isEmpty ? .back : .cancelled
        }
    }
}

#if os(macOS)
/// Stripe's Checkout and Customer Portal in a system web sheet, like Apple's sign-in page: what it came
/// back with; closed by the person, `.cancelled`.
@MainActor
public final class StripeSheet: NSObject, ASWebAuthenticationPresentationContextProviding {
    /// The sheet showing (ASWebAuthenticationSession doesn't keep its context provider).
    private static var showing: StripeSheet?

    public static func open(_ url: URL) async -> StripeReturn {
        let sheet = StripeSheet()
        showing = sheet
        defer { showing = nil }
        return await withCheckedContinuation { c in
            let session = ASWebAuthenticationSession(url: url, callbackURLScheme: AppleWebSignIn.callbackScheme) { callback, _ in
                c.resume(returning: StripeReturn(callback))
            }
            session.presentationContextProvider = sheet
            // In front, or macOS's "wants to use … to sign in" question can open behind another app's window.
            NSApp.activate()
            if !session.start() { c.resume(returning: .cancelled) }
        }
    }

    public func presentationAnchor(for session: ASWebAuthenticationSession) -> ASPresentationAnchor {
        PresentingWindow.anchor()
    }
}

/// The Mac's Sign in with Apple: Apple's sign-in page in a system web sheet for the Services ID,
/// the email only, this device's JOIN_NONCE and a random `state`. Apple posts its answer to the accounts service,
/// which hands it on to `krewbot://apple-signin`; only this session's answer with its own `state` is taken.
@MainActor
public final class AppleWebSignIn: NSObject, ASWebAuthenticationPresentationContextProviding {
    public static let servicesID = "com.krewbot.web.signin"
    public static let callbackScheme = "krewbot"
    /// The session showing (ASWebAuthenticationSession doesn't keep its context provider).
    private static var showing: AppleWebSignIn?

    @Sendable public nonisolated static func signIn(nonce: String) async throws -> AppleCredential {
        try await MainActor.run { () -> AppleWebSignIn in
            let s = AppleWebSignIn()
            showing = s
            return s
        }.run(nonce: nonce, returnURL: KrewBotAccount.defaultURL.appendingPathComponent("v1/apple/return"))
    }

    /// Apple's authorize page: code and token posted back (`form_post`, which the email scope needs).
    public nonisolated static func authorizeURL(nonce: String, state: String, returnURL: URL) -> URL {
        var c = URLComponents(string: "https://appleid.apple.com/auth/authorize")!
        c.queryItems = [URLQueryItem(name: "client_id", value: servicesID), URLQueryItem(name: "redirect_uri", value: returnURL.absoluteString),
                        URLQueryItem(name: "response_type", value: "code id_token"), URLQueryItem(name: "response_mode", value: "form_post"),
                        URLQueryItem(name: "scope", value: "email"), URLQueryItem(name: "nonce", value: nonce),
                        URLQueryItem(name: "state", value: state)]
        return c.url!
    }

    /// The answer handed back to the app: this session's `state`, then the token and code (the user ID is the
    /// token's `sub`). Apple's cancel is quiet; anything else is "didn't go through".
    public nonisolated static func credential(from callback: URL, state: String) throws -> AppleCredential {
        let items = URLComponents(url: callback, resolvingAgainstBaseURL: false)?.queryItems ?? []
        func item(_ name: String) -> String? { items.first { $0.name == name }?.value }
        guard callback.scheme == callbackScheme, callback.host == "apple-signin", item("state") == state else { throw AccountError.refused("bad_token") }
        if let error = item("error") { throw error == "user_cancelled_authorize" ? AccountError.cancelled : AccountError.refused("bad_token") }
        guard let token = item("id_token"), let code = item("code"), let sub = subject(token) else { throw AccountError.refused("bad_token") }
        return AppleCredential(identityToken: token, authorizationCode: code, user: sub)
    }

    private nonisolated static func subject(_ jwt: String) -> String? {
        let parts = jwt.split(separator: ".")
        guard parts.count == 3, let data = Data(base64URL: String(parts[1])), let claims = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else { return nil }
        return claims["sub"] as? String
    }

    private func run(nonce: String, returnURL: URL) async throws -> AppleCredential {
        defer { Self.showing = nil }
        let state = Data((0..<24).map { _ in UInt8.random(in: 0...255) }).base64URL
        let url = Self.authorizeURL(nonce: nonce, state: state, returnURL: returnURL)
        return try await withCheckedThrowingContinuation { c in
            let session = ASWebAuthenticationSession(url: url, callbackURLScheme: Self.callbackScheme) { callback, error in
                if let error {
                    c.resume(throwing: (error as? ASWebAuthenticationSessionError)?.code == .canceledLogin ? AccountError.cancelled : AccountError.refused("bad_token"))
                } else if let callback {
                    c.resume(with: Result { try Self.credential(from: callback, state: state) })
                } else {
                    c.resume(throwing: AccountError.refused("bad_token"))
                }
            }
            session.presentationContextProvider = self
            NSApp.activate() // as Stripe's sheet: its question in front
            if !session.start() { c.resume(throwing: AccountError.refused("bad_token")) }
        }
    }

    public func presentationAnchor(for session: ASWebAuthenticationSession) -> ASPresentationAnchor {
        PresentingWindow.anchor()
    }
}
#endif

#if os(macOS)
/// The window Sign in with Apple and Stripe's sheet attach to: the one the person is looking at. A sheet over the
/// main window (the first run's private server page) blocks it, so they go on that sheet, the topmost one attached,
/// also when the app isn't active (no key window: the main window would be the one the sheet blocks).
@MainActor
enum PresentingWindow {
    static func anchor() -> ASPresentationAnchor {
        pick(key: NSApp.keyWindow, windows: NSApp.orderedWindows, visible: \.isVisible, sheet: \.attachedSheet)
            ?? NSApp.windows.first ?? ASPresentationAnchor()
    }

    /// The key window if there is one, else the frontmost visible one; then down its attached sheets to the last.
    nonisolated static func pick<W: AnyObject>(key: W?, windows: [W], visible: (W) -> Bool, sheet: (W) -> W?) -> W? {
        guard var w = key ?? windows.first(where: visible) else { return nil }
        while let s = sheet(w), s !== w { w = s }
        return w
    }
}
#endif
