// Device attestation (the relay's protocol, design §4): the KrewBot relay serves
// only devices Apple vouches for. An iPhone attests an App Attest key once and signs an assertion on every relay
// connect and watch; a Mac sends a DeviceCheck token. The relay answers with an `lm-attest` (90 days), kept in
// the Keychain per relay and sent with every connect and watch; it's renewed in the background once it has less
// than 30 days left. Direct connections on the home network don't use any of this.
//
// Nothing here is shown unless it can't be done: the first connect a relay refuses with `attest_required`
// attests and connects again (RelayClient), so pairing looks as it always did.
import CryptoKit
import Foundation
#if canImport(DeviceCheck)
import DeviceCheck
#endif

public enum AttestKind: String, Codable, Sendable {
    case appAttest = "appattest"
    case deviceCheck = "devicecheck"
}

/// Why this device couldn't be attested. Each has the relay error code RelayClient reports it as.
public enum AttestError: Error, Equatable, Sendable, LocalizedError {
    /// No App Attest (iPhone) or DeviceCheck (Mac) here: home network only.
    case unsupported
    /// The relay banned this device (`device_banned`, permanent for the hardware): home network only.
    case banned
    /// Not the publisher's build (a self-built app, signed by another team): Apple's answers for it never check
    /// out at the relay, so it isn't asked at all; the person's own tailnet is the way away from home.
    case selfBuilt
    /// This device already made its new relay identity this month (`device_limit`): confirm with an email.
    case limit
    /// Apple couldn't be reached, or throttled (`apple_unavailable`), or Apple's API failed some other way
    /// here: try again later (quietly at first).
    case appleUnavailable
    /// The relay's pool of new device identities is used up for today (`identity_pool_full`, 429 with
    /// Retry-After): tried again quietly, after the wait it asks for.
    case poolFull
    /// Not one of the publisher's relays (PublishedBuild.relayOrigins): it gets none of Apple's material, so a relay
    /// that asks for attestation is home only for this device (item 1 of the review of 2026-11-16).
    case notAllowed
    /// Anything else the relay said no with (its code), retried later.
    case refused(String)

    /// The code RelayClient reports it as (RelayError.refused).
    public var code: String {
        switch self {
        case .unsupported: "attest_unsupported"
        case .banned: "device_banned"
        case .selfBuilt: "self_built"
        case .limit: "device_limit"
        case .appleUnavailable: "apple_unavailable"
        case .poolFull: "identity_pool_full"
        case .notAllowed: "relay_not_allowed"
        case .refused(let c): c
        }
    }

    /// The error for a relay code (RelayError.refused's), or nil for one that isn't about attestation.
    public init?(code: String) {
        switch code {
        case "attest_unsupported": self = .unsupported
        case "device_banned": self = .banned
        case "self_built": self = .selfBuilt
        case "device_limit": self = .limit
        case "apple_unavailable": self = .appleUnavailable
        case "identity_pool_full": self = .poolFull
        case "relay_not_allowed": self = .notAllowed
        default: return nil
        }
    }

    /// The codes that keep this device off the relay for good: it works at home (or over a tailnet) only.
    public static let homeOnlyCodes: Set<String> = ["device_banned", "attest_unsupported", "self_built", "relay_not_allowed"]

    /// The codes Session retries quietly for a few minutes before saying "try again later" (`rate_limited`: the
    /// relay busy setting up other devices).
    public static let tryLaterCodes: Set<String> = ["apple_unavailable", "identity_pool_full", "rate_limited"]

    public var errorDescription: String? {
        switch self {
        case .unsupported, .banned, .notAllowed: AttestError.homeOnly
        case .selfBuilt: AttestError.selfBuiltMessage
        case .limit: AttestError.signInToUseAway
        case .appleUnavailable, .poolFull, .refused: AttestError.finishesByItself
        }
    }

    /// Apple or the relay asked to wait (item 19 of the review of 2026-11-16): nothing for the person to do.
    public static var finishesByItself: String {
        "This \(deviceWord) isn't set up for use away from home yet. KrewBot finishes setting it up by itself."
    }
    /// The same for a hosted assistant (no home network): there's no "away from home".
    public static var finishesByItselfHosted: String {
        "This \(deviceWord) isn't set up to reach your assistant yet. KrewBot finishes setting it up by itself."
    }

    /// Who to ask when the relay banned this device: the operator reviews it by the device's full ID, shown
    /// to copy. The same address as the server's SUPPORT_CONTACT.
    public static let supportContact = "info@krewbot.com"
    /// Every device on the account lost: support approves a new one on a hosted assistant; a self-hoster
    /// approves from the host Mac. On the first screen of an unpaired app.
    public static var lostOnlyDevice: String {
        "Lost every device signed in to your KrewBot account? Write to \(supportContact)."
    }

    /// A forgotten passcode on a hosted assistant: there's no machine of the person's to reset it on, so support does.
    public static var hostedPasscodeReset: String {
        "Contact KrewBot support at \(supportContact) to reset your passcode."
    }

    /// How a device is added to (or paired again with) a hosted assistant: it signs in with Apple, or
    /// a paired Mac shows a code.
    public static var hostedAddDevice: String {
        "To add a device, open KrewBot on it and sign in with Apple, or use Devices → Add device on a paired Mac."
    }

    /// What a banned device says besides "home only": send its ID to support to have it reviewed.
    public static func reviewBan(id: String) -> String {
        "If you think that's a mistake, send this ID to \(supportContact) to have it reviewed: \(id)"
    }

    /// What the apps call this device in these messages: "iPad" on an iPad.
    public static var deviceWord: String {
        #if os(iOS)
        isPad ? "iPad" : "iPhone"
        #else
        "Mac"
        #endif
    }

    /// The other phone or tablet on an assistant, said from this one: "iPhone", or on an iPad "iPhone or iPad" (the
    /// relay counts them as one kind).
    public static var mobileWord: String { isPad ? "iPhone or iPad" : "iPhone" }

    /// This device is an iPad, by its model ("iPad13,4"; the simulator's own model).
    public static let isPad: Bool = {
        #if os(iOS)
        if let model = ProcessInfo.processInfo.environment["SIMULATOR_MODEL_IDENTIFIER"] { return model.hasPrefix("iPad") }
        var u = utsname()
        uname(&u)
        let machine = withUnsafeBytes(of: &u.machine) { String(decoding: $0.prefix { $0 != 0 }, as: UTF8.self) }
        return machine.hasPrefix("iPad")
        #else
        return false
        #endif
    }()

    /// Self-hosted: the relay won't take this device; at home it still works directly.
    public static var homeOnly: String { "This \(deviceWord) can't use KrewBot away from home." }
    /// A self-built app: the relay serves only the published apps; the person's own tailnet works instead.
    public static var selfBuiltMessage: String {
        "This build of KrewBot can't connect through KrewBot's servers. Reach your assistant over your own tailnet instead (Settings → Advanced)."
    }
    /// A self-built app with a hosted assistant (no home network, no tailnet): only the published app works.
    public static var selfBuiltHosted: String { "This build of KrewBot can't reach a hosted assistant. Use the published KrewBot app." }
    /// Hosted (no home network): banned or unsupported means KrewBot doesn't work here at all.
    public static var notUsableHere: String { "KrewBot can't be used on this \(deviceWord)." }
    /// Past the monthly limit, the reason first (design §4): the account's voucher lets it in.
    public static var signInToUseAway: String {
        "This \(deviceWord) was already set up with KrewBot this month, so sign in with Apple to use it away from home."
    }
}

/// Apple's side: App Attest and DeviceCheck, behind a protocol so tests use a stand-in.
public protocol AppleAttestation: Sendable {
    var kind: AttestKind { get }
    var isSupported: Bool { get }
    /// Whether this app is the publisher's build (PublishedBuild): a self-built one is never attested.
    var isPublishedBuild: Bool { get }
    /// A fresh DeviceCheck token.
    func deviceCheckToken() async throws -> Data
    /// App Attest: a new key's ID.
    func generateKey() async throws -> String
    /// App Attest: Apple's attestation object for `keyId` over `clientDataHash`.
    func attestKey(_ keyId: String, clientDataHash: Data) async throws -> Data
    /// App Attest: an assertion by `keyId` over `clientDataHash`.
    func assertion(_ keyId: String, clientDataHash: Data) async throws -> Data
}

extension AppleAttestation {
    public var isPublishedBuild: Bool { true }
}

#if canImport(DeviceCheck)
/// The real services: App Attest on the iPhone, DeviceCheck on both (only DeviceCheck on the Mac, as the relay's protocol says).
public struct SystemAttestation: AppleAttestation {
    public init() {}

    public var kind: AttestKind {
        #if os(iOS)
        .appAttest
        #else
        .deviceCheck
        #endif
    }

    public var isPublishedBuild: Bool { PublishedBuild.isPublished }

    public var isSupported: Bool {
        #if os(iOS)
        DCAppAttestService.shared.isSupported && DCDevice.current.isSupported
        #else
        DCDevice.current.isSupported
        #endif
    }

    public func deviceCheckToken() async throws -> Data {
        do { return try await DCDevice.current.generateToken() } catch { throw Self.mapped(error) }
    }

    public func generateKey() async throws -> String {
        do { return try await DCAppAttestService.shared.generateKey() } catch { throw Self.mapped(error) }
    }

    public func attestKey(_ keyId: String, clientDataHash: Data) async throws -> Data {
        do { return try await DCAppAttestService.shared.attestKey(keyId, clientDataHash: clientDataHash) } catch { throw Self.mapped(error) }
    }

    public func assertion(_ keyId: String, clientDataHash: Data) async throws -> Data {
        do { return try await DCAppAttestService.shared.generateAssertion(keyId, clientDataHash: clientDataHash) } catch {
            throw Self.mapped(error)
        }
    }

    /// An unsupported feature reads as "home only"; anything else Apple's API says (an outage, a key it lost,
    /// an error with no meaning to the person) as "try again later". No raw domain or code ever reaches a screen.
    static func mapped(_ error: Error) -> Error {
        if error is CancellationError { return error }
        if let dc = error as? DCError, dc.code == .featureUnsupported { return AttestError.unsupported }
        // A key Apple won't use (lost, or already attested): a new key next time.
        if let dc = error as? DCError, dc.code == .invalidKey { return AttestError.refused("invalid_key") }
        return AttestError.appleUnavailable
    }
}
#endif

/// Where the lm-attests live: the Keychain (ThisDeviceOnly), one per relay.
public protocol AttestStore: Sendable {
    func load() -> [String: StoredAttest]
    func save(_ all: [String: StoredAttest])
}

public struct StoredAttest: Codable, Equatable, Sendable {
    /// The relay's lm-attest; empty when the relay refused this device for good (`homeOnly`).
    public var attest: String
    /// App Attest: the key it attested (its ID as Apple gives it).
    public var keyId: String?
    /// The lm-attest's exp (seconds).
    public var exp: Double
    /// Why this device uses this relay's assistants at home only (`device_banned`, `attest_unsupported`): the
    /// app stops asking that relay (design §4).
    public var homeOnly: String?
    /// Past the monthly limit (`device_limit`): nothing is asked of the relay until the person confirms an email,
    /// or the month (UTC, `needsEmailMonth`, "2026-11") is over: then plain attestation is tried again.
    public var needsEmail: Bool?
    public var needsEmailMonth: String?
    /// Meanwhile one plain attestation is tried about daily (seconds; jittered, invisible), so an operator's waiver
    /// reaches this device within a day. The email step stays offered.
    public var needsEmailRetryAt: Double?
    /// After `apple_unavailable` / `identity_pool_full`: no attestation before this (seconds), and how many in a
    /// row; a few minutes at most, or the relay's Retry-After.
    public var retryAt: Double?
    public var retries: Int?
    public var retryCode: String?
    /// After a failed renewal: none before this (seconds; doubling from an hour to two days, or Retry-After).
    public var renewRetryAt: Double?
    public var renewRetries: Int?
    /// Days (0–14), chosen with each lm-attest, added to the 30-day renewal threshold so renewals spread out.
    public var renewJitterDays: Double?
    /// App Attest (under `DeviceAttestation.pendingKeyEntry`): a key generated but not yet attested by Apple,
    /// kept so the next try attests the same key (Apple: retry attestKey with the same key after
    /// serverUnavailable). Gone once Apple attested it (a key can't be attested twice) or called it invalid.
    public var pendingKeyId: String?

    public init(attest: String, keyId: String? = nil, exp: Double, homeOnly: String? = nil, renewJitterDays: Double? = nil) {
        self.attest = attest
        self.keyId = keyId
        self.exp = exp
        self.homeOnly = homeOnly
        self.renewJitterDays = renewJitterDays
    }
}

/// A hosted assistant's gateway vouches for its customer's device past the monthly limit (an lm-gwvoucher,
/// the relay's protocol for devices past the monthly limit), so hosted users never see the email step.
public protocol GatewayVouchers: Sendable {
    /// An lm-gwvoucher for this device (`did`), proved by `proof` (an lm-proof by the device key for `aid`,
    /// nonce "voucher:" + `did`) and admitted by the device's `pass`.
    func voucher(aid: String, did: String, proof: String, pass: String) async throws -> String
}

/// The hosted gateway's HTTP side: `POST <gateway>/v1/device/voucher {aid, did, proof, pass}` → `{voucher}`; past its
/// own limit (3 devices a customer a month) it refuses, and the app shows the sign-in step. The gateway's base URL
/// comes from the account's status (`gatewayUrl`) or the server's info.
public struct HTTPGatewayVouchers: GatewayVouchers {
    public let base: URL
    public init(base: URL) { self.base = base }

    public func voucher(aid: String, did: String, proof: String, pass: String) async throws -> String {
        let body: [String: JSONValue] = ["aid": .string(aid), "did": .string(did), "proof": .string(proof), "pass": .string(pass)]
        let reply = try await DeviceAttestation.urlSessionPost(base.appendingPathComponent("v1/device/voucher"), body)
        guard (200..<300).contains(reply.status), let v = (try? JSONDecoder().decode([String: JSONValue].self, from: reply.body))?["voucher"]?.stringValue
        else { throw AttestError.refused("no_voucher") }
        return v
    }
}

struct KeychainAttestStore: AttestStore {
    static let account = "relay-attest"
    /// The last list read or written: a read that times out (a Keychain prompt open) answers with it, and a save after such
    /// a read can't drop the other relays' passes it didn't see.
    private static let last = NSLock()
    nonisolated(unsafe) private static var known: [String: StoredAttest]?

    func load() -> [String: StoredAttest] {
        do {
            let data = try RelayKeychain.read(account: Self.account, timeout: 10)
            let all = data.flatMap { try? JSONDecoder().decode([String: StoredAttest].self, from: $0) } ?? [:]
            Self.last.withLock { Self.known = all }
            return all
        } catch {
            return Self.last.withLock { Self.known } ?? [:]
        }
    }

    func save(_ all: [String: StoredAttest]) {
        var all = all
        // Never read (a prompt kept it out): what's stored now, with these over it; unreadable still, nothing's written.
        if Self.last.withLock({ Self.known }) == nil {
            let stored: Data?
            do { stored = try RelayKeychain.read(account: Self.account, timeout: 10) } catch { return }
            let before = stored.flatMap { try? JSONDecoder().decode([String: StoredAttest].self, from: $0) } ?? [:]
            all = before.merging(all) { $1 }
        }
        guard let data = try? JSONEncoder().encode(all) else { return }
        Self.last.withLock { Self.known = all }
        try? RelayKeychain.write(data, account: Self.account)
    }
}

/// The relay's answer to a POST: its status, body, and Retry-After (seconds), if it sent one.
public struct RelayReply: Sendable {
    public var status: Int
    public var body: Data
    public var retryAfter: Double?
    public init(_ status: Int, _ body: Data, retryAfter: Double? = nil) {
        self.status = status
        self.body = body
        self.retryAfter = retryAfter
    }
}

/// An HTTP POST of JSON to the relay.
public typealias RelayPost = @Sendable (_ url: URL, _ body: [String: JSONValue]) async throws -> RelayReply

/// A refusal on its way out of `send`, with the relay's Retry-After.
private struct Refusal: Error {
    let error: AttestError
    let retryAfter: Double?
}

public actor DeviceAttestation {
    /// Renew once less than this is left (design §4).
    static let renewBefore: Double = 30 * 86_400

    let identity: DeviceIdentity
    let apple: AppleAttestation
    let store: AttestStore
    let post: RelayPost
    let now: @Sendable () -> Double
    /// Whether this relay may get Apple's material (PublishedBuild.allowsAttestation; tests decide for themselves).
    let allowed: @Sendable (URL) -> Bool
    /// Jitter for waits, 0..<1 (tests fix it).
    let random: @Sendable () -> Double
    /// One attestation at a time per relay: a second caller waits for the first.
    private var inFlight: [String: Task<StoredAttest, Error>] = [:]

    public init(identity: DeviceIdentity, apple: AppleAttestation, store: AttestStore? = nil, post: RelayPost? = nil,
                now: @escaping @Sendable () -> Double = { Date().timeIntervalSince1970 },
                allowed: @escaping @Sendable (URL) -> Bool = PublishedBuild.allowsAttestation(relay:),
                random: @escaping @Sendable () -> Double = { Double.random(in: 0..<1) }) {
        self.identity = identity
        self.apple = apple
        self.store = store ?? KeychainAttestStore()
        self.post = post ?? DeviceAttestation.urlSessionPost
        self.now = now
        self.allowed = allowed
        self.random = random
    }

    /// A banned device asks once more about weekly (item 18 of the review of 2026-11-16): the operator may have
    /// lifted it.
    static let bannedRecheck: Double = 7 * 86_400

    /// Waits get up to this share more, at random, so devices refused together don't come back together (item 13).
    static let jitter = 0.1

    /// The calendar month (UTC) of a time, as "2026-11".
    static func month(_ t: Double) -> String {
        var cal = Calendar(identifier: .gregorian)
        cal.timeZone = TimeZone(identifier: "UTC")!
        let c = cal.dateComponents([.year, .month], from: Date(timeIntervalSince1970: t))
        return String(format: "%04d-%02d", c.year ?? 0, c.month ?? 0)
    }

    #if canImport(DeviceCheck)
    /// This device's attestation with Apple's services.
    public static func system(identity: DeviceIdentity) -> DeviceAttestation {
        DeviceAttestation(identity: identity, apple: SystemAttestation())
    }
    #endif

    /// The relay's HTTP origin for a relay URL (wss → https; ws only to this machine → http).
    static func httpBase(_ relay: URL) -> URL? {
        guard let socket = RelayClient.socketBase(relay), var c = URLComponents(url: socket, resolvingAgainstBaseURL: false) else { return nil }
        c.scheme = c.scheme == "ws" ? "http" : "https"
        return c.url
    }

    static func key(_ relay: URL) -> String { httpBase(relay)?.absoluteString ?? relay.absoluteString }

    /// Read from the store every time, never cached: another instance (the email step's, pairing's) may have
    /// written since, and a stale copy would send no lm-attest and ask for a new identity again.
    private func all() -> [String: StoredAttest] { store.load() }

    /// The stored lm-attest for this relay, if any (expired or not: the relay says when it isn't good).
    public func stored(relay: URL) -> StoredAttest? {
        guard let s = all()[Self.key(relay)], !s.attest.isEmpty else { return nil }
        return s
    }

    /// The key a ban is remembered under for every relay: the hardware is banned (bit0), whichever relay said so.
    static let everyRelay = "*"

    /// Why this device can use this relay's assistants only at home (`device_banned`, `attest_unsupported`, `self_built`), or
    /// nil. A ban from any relay counts for all (it's the hardware's). An unsupported device is asked again once
    /// Apple's service is there (an OS update).
    public func homeOnly(relay: URL) -> String? {
        if !apple.isPublishedBuild { return AttestError.selfBuilt.code }
        let a = all()
        // Banned: one more try about weekly (item 18); a ban said again starts the next week.
        if let ban = a[Self.everyRelay], ban.homeOnly == AttestError.banned.code, now() < (ban.retryAt ?? .infinity) {
            return AttestError.banned.code
        }
        guard let reason = a[Self.key(relay)]?.homeOnly else { return nil }
        if reason == AttestError.banned.code { return now() < (a[Self.key(relay)]?.retryAt ?? .infinity) ? reason : nil }
        if reason == AttestError.unsupported.code, apple.isSupported {
            forget(relay: relay)
            return nil
        }
        // One of the publisher's relays after all (an update added it): asked again.
        if reason == AttestError.notAllowed.code, allowed(relay) {
            forget(relay: relay)
            return nil
        }
        return reason
    }

    /// Whether this relay said this device is past its monthly limit and the person hasn't confirmed an email
    /// since: until they do, the relay isn't asked (no connects, no watches, no attestation).
    public func needsEmail(relay: URL) -> Bool {
        guard let s = all()[Self.key(relay)], s.needsEmail == true else { return false }
        // A new month (UTC): this device may make its identity again, so plain attestation is tried (item 9).
        if let month = s.needsEmailMonth, month != Self.month(now()) {
            update(relay) { $0.needsEmail = nil; $0.needsEmailMonth = nil; $0.needsEmailRetryAt = nil }
            return false
        }
        // About daily: one plain try (a waiver may have come); refused again, another day.
        if let at = s.needsEmailRetryAt, now() >= at { return false }
        return true
    }

    /// When the next daily plain try is due past the monthly limit (seconds), if this relay is waiting for the email.
    public func emailWaitRetryAt(relay: URL) -> Double? {
        guard let s = all()[Self.key(relay)], s.needsEmail == true else { return nil }
        return s.needsEmailRetryAt
    }

    /// A day between plain tries past the monthly limit.
    static let limitRecheck: Double = 86_400

    /// What keeps this device off this relay for now, as a relay code: home only, the email step, or a quiet
    /// wait after `apple_unavailable` / `identity_pool_full` while it has no lm-attest. nil: go ahead.
    public func blocked(relay: URL) -> String? {
        if let reason = homeOnly(relay: relay) { return reason }
        if needsEmail(relay: relay) { return AttestError.limit.code }
        if stored(relay: relay) == nil, let e = all()[Self.key(relay)], let at = e.retryAt, now() < at {
            return e.retryCode ?? AttestError.appleUnavailable.code
        }
        return nil
    }

    /// When the next quiet try is after Apple or the relay said "later" (seconds), if it's waiting.
    public func retryAt(relay: URL) -> Double? {
        guard let at = all()[Self.key(relay)]?.retryAt, at > now() else { return nil }
        return at
    }

    /// The relay refused this device for good outside an attestation (its ban list, on a connect).
    public func refusedForGood(relay: URL, code: String) { markHomeOnly(relay: relay, code) }

    private func markHomeOnly(relay: URL, _ reason: String) {
        var s = StoredAttest(attest: "", exp: 0, homeOnly: reason)
        if reason == AttestError.banned.code { s.retryAt = now() + Self.bannedRecheck * (1 + Self.jitter * random()) }
        update(relay) { $0 = s }
        if reason == AttestError.banned.code { update(Self.everyRelay) { $0 = s } }
    }

    private func update(_ relay: URL, _ change: (inout StoredAttest) -> Void) { update(Self.key(relay), change) }

    private func update(_ key: String, _ change: (inout StoredAttest) -> Void) {
        var a = all()
        var s = a[key] ?? StoredAttest(attest: "", exp: 0)
        change(&s)
        a[key] = s
        store.save(a)
    }

    /// Forgets this relay's lm-attest (the relay refused it) and anything else kept for it.
    public func forget(relay: URL) {
        var a = all()
        a[Self.key(relay)] = nil
        store.save(a)
    }

    /// What a connect or watch carries: `attest`, and for App Attest an `assertion` over this socket's challenge.
    /// Empty without a stored lm-attest: the relay then says `attest_required` (or, with ATTEST=off, lets it in).
    public func connectFields(relay: URL, nonce: String) async -> [String: JSONValue] {
        // Always the field, empty without one (item 7): the relay answers a connect or watch without it
        // `unsupported_version`, and an empty one `attest_required` (or, with ATTEST=off, lets it in).
        guard let s = stored(relay: relay) else { return ["attest": .string("")] }
        var fields: [String: JSONValue] = ["attest": .string(s.attest)]
        if let keyId = s.keyId {
            let hash = Data(SHA256.hash(data: Data("lm-connect:\(nonce):\(identity.did)".utf8)))
            if let assertion = try? await apple.assertion(keyId, clientDataHash: hash) {
                fields["assertion"] = .string(assertion.base64EncodedString())
            }
        }
        return fields
    }

    /// Whether the stored lm-attest is due for renewal: less than 30 days left, plus its own 0–14 days (so
    /// devices attested on the same day don't all renew on the same day), and not waiting after a failed one.
    public func renewalDue(relay: URL) -> Bool {
        guard let s = stored(relay: relay) else { return false }
        if let at = s.renewRetryAt, now() < at { return false }
        return s.exp - now() < Self.renewBefore + (s.renewJitterDays ?? 0) * 86_400
    }

    /// Renews in the background when due; failures are kept quiet (the old one works until it expires) and
    /// back off (kept in the store, so a relaunch doesn't retry at once).
    public func renewIfDue(relay: URL) async {
        guard renewalDue(relay: relay) else { return }
        do { _ = try await attest(relay: relay, renewal: true) } catch {
            Session.log.notice("relay: renewing this device's attestation failed: \(String(describing: error), privacy: .public)")
        }
    }

    /// Attests (or renews, with the stored lm-attest as `previous`) and keeps the answer. `voucher`: past the
    /// monthly limit, `{email, code}` from an emailed code or `{gateway}` from a hosted assistant's gateway.
    @discardableResult
    public func attest(relay: URL, voucher: [String: JSONValue]? = nil, renewal: Bool = false) async throws -> StoredAttest {
        if let reason = homeOnly(relay: relay) { throw AttestError(code: reason) ?? AttestError.unsupported }
        // Not one of the publisher's relays: no Apple material goes to it; it's home only for this device.
        guard allowed(relay) else {
            markHomeOnly(relay: relay, AttestError.notAllowed.code)
            throw AttestError.notAllowed
        }
        if voucher == nil, !renewal {
            // Waiting for the person (the email step), or a few quiet minutes after Apple or the relay said later.
            if needsEmail(relay: relay) { throw AttestError.limit }
            if let e = all()[Self.key(relay)], let at = e.retryAt, now() < at {
                throw e.retryCode.flatMap(AttestError.init(code:)) ?? AttestError.appleUnavailable
            }
        }
        do {
            return try await attestOnce(relay: relay, voucher: voucher)
        } catch let r as Refusal {
            noteFailure(relay: relay, r.error, retryAfter: r.retryAfter, renewal: renewal, voucher: voucher != nil)
            throw r.error
        } catch let e as AttestError {
            noteFailure(relay: relay, e, retryAfter: nil, renewal: renewal, voucher: voucher != nil)
            throw e
        }
    }

    /// Keeps what a refusal means for the next try: home only (for good), the email step, or a wait.
    private func noteFailure(relay: URL, _ e: AttestError, retryAfter: Double?, renewal: Bool, voucher: Bool) {
        switch e {
        case .banned, .unsupported:
            markHomeOnly(relay: relay, e.code)
        case .limit where !voucher:
            update(relay) { s in
                s.needsEmail = true
                s.needsEmailMonth = Self.month(self.now())
                s.needsEmailRetryAt = self.now() + self.jittered(Self.limitRecheck)
            }
        case .appleUnavailable, .poolFull:
            update(relay) { s in
                let n = (s.retries ?? 0) + 1
                s.retries = n
                s.retryCode = e.code
                s.retryAt = self.now() + self.jittered(max(retryAfter ?? 0, min(30 * pow(2, Double(n - 1)), 300)))
            }
        default:
            break
        }
        if renewal, e != .banned, e != .unsupported {
            update(relay) { s in
                let n = (s.renewRetries ?? 0) + 1
                s.renewRetries = n
                s.renewRetryAt = self.now() + self.jittered(max(retryAfter ?? 0, min(3600 * pow(2, Double(n - 1)), 2 * 86_400)))
            }
        }
    }

    /// A wait with its jitter: up to 10% more (item 13).
    private func jittered(_ wait: Double) -> Double { wait * (1 + Self.jitter * random()) }

    private func attestOnce(relay: URL, voucher: [String: JSONValue]?) async throws -> StoredAttest {
        let k = Self.key(relay)
        if voucher == nil, let running = inFlight[k] { return try await running.value }
        let task = Task { try await self.run(relay: relay, voucher: voucher) }
        if voucher == nil { inFlight[k] = task }
        defer { if voucher == nil { inFlight[k] = nil } }
        let s = try await task.value
        // A fresh record: no home-only, email step or waits left over; a ban that was lifted is gone too.
        update(k) { $0 = s }
        if all()[Self.everyRelay]?.homeOnly == AttestError.banned.code {
            var a = all()
            a[Self.everyRelay] = nil
            store.save(a)
        }
        return s
    }

    /// Past the monthly limit: asks the relay to email a code to `email` for this device (the relay's
    /// protocol for devices past the monthly limit). Then `attest(relay:voucher: ["email": …, "code": …])`.
    public func startEmail(relay: URL, email: String) async throws {
        guard allowed(relay) else { throw AttestError.notAllowed }
        var retried = false
        while true {
            do {
                return try await startEmailOnce(relay: relay, email: email)
            } catch AttestError.refused("bad_pow") where !retried {
                // The day's work level rose meanwhile (a stale challenge): a fresh one, once.
                retried = true
            }
        }
    }

    private func startEmailOnce(relay: URL, email: String) async throws {
        do {
            let (challenge, nonce) = try await challenge(relay: relay)
            var body: [String: JSONValue] = [
                "email": .string(email.trimmingCharacters(in: .whitespaces).lowercased()), "did": .string(identity.did),
                "challenge": .string(challenge),
                "proof": .string(try identity.proof(aid: "attest", nonce: challenge, now: now())),
            ]
            if let nonce { body["pow"] = .object(["nonce": .string(nonce)]) }
            try await send(relay: relay, path: "v1/attest/email/start", body: body)
        } catch let r as Refusal { throw r.error }
    }

    // MARK: - the exchange

    private func run(relay: URL, voucher: [String: JSONValue]?) async throws -> StoredAttest {
        guard apple.isSupported else { throw AttestError.unsupported }
        var retried: Set<String> = []
        while true {
            do { return try await once(relay: relay, voucher: voucher) } catch let r as Refusal {
                switch r.error {
                // A challenge gone stale meanwhile: once more with a fresh one.
                case .refused("bad_pow") where !retried.contains("bad_pow"):
                    retried.insert("bad_pow")
                // The relay won't renew from the lm-attest we kept (another relay key, past its grace, a
                // different kind): forget it and attest afresh.
                case .refused("bad_previous") where !retried.contains("bad_previous"):
                    retried.insert("bad_previous")
                    forget(relay: relay)
                default:
                    throw r
                }
            } catch let e as AttestError {
                throw e
            } catch is CancellationError {
                throw CancellationError()
            } catch {
                // Apple's API, the Keychain, anything with no meaning to the person: "try again later".
                throw AttestError.appleUnavailable
            }
        }
    }

    /// App Attest's client data for an attestation or a renewal's assertion (the relay's protocol, the attest
    /// client data): `lm-attest:<challenge>:<did>:<t>:<p>:<v>`, where t, p and v are base64url SHA-256s of the
    /// DeviceCheck token, the `previous` lm-attest and the voucher, each exactly as sent (empty when not sent). The
    /// App Attest key so vouches for all three: none can be moved into another device's request.
    static func attestClientData(challenge: String, did: String, deviceCheck: String, previous: String?,
                                 voucher: [String: JSONValue]?) -> Data {
        func h(_ s: String) -> String { Data(SHA256.hash(data: Data(s.utf8))).base64URL }
        let v: String = switch (voucher?["email"]?.stringValue, voucher?["code"]?.stringValue, voucher?["gateway"]?.stringValue) {
        case (let email?, let code?, _): h("email:\(email):\(code)")
        case (_, _, let gateway?): h("gateway:\(gateway)")
        default: ""
        }
        return Data("lm-attest:\(challenge):\(did):\(h(deviceCheck)):\(previous.map(h) ?? ""):\(v)".utf8)
    }

    private func once(relay: URL, voucher: [String: JSONValue]?) async throws -> StoredAttest {
        let (challenge, nonce) = try await challenge(relay: relay)
        let did = identity.did
        let previous = stored(relay: relay)
        let token = try await apple.deviceCheckToken().base64EncodedString()
        var body: [String: JSONValue] = [
            "kind": .string(apple.kind.rawValue), "did": .string(did), "challenge": .string(challenge),
            "proof": .string(try identity.proof(aid: "attest", nonce: challenge, now: now())),
            "deviceCheck": .string(token),
        ]
        if let nonce { body["pow"] = .object(["nonce": .string(nonce)]) }
        if let previous { body["previous"] = .string(previous.attest) }
        if let voucher { body["voucher"] = .object(voucher) }
        var keyId: String?
        if apple.kind == .appAttest {
            let clientData = Self.attestClientData(challenge: challenge, did: did, deviceCheck: token, previous: previous?.attest,
                                                   voucher: voucher)
            let hash = Data(SHA256.hash(data: clientData))
            // Renewing with the same key: an assertion. After a reinstall or a restore the key is gone (Apple
            // refuses the assertion): a new key, attested; the device key is the same, so it's still a renewal.
            if let previous, let old = previous.keyId, let assertion = try? await apple.assertion(old, clientDataHash: hash) {
                keyId = old
                body["assertion"] = .string(assertion.base64EncodedString())
            } else {
                let fresh = try await keyToAttest()
                keyId = fresh
                do {
                    body["attestation"] = .string(try await apple.attestKey(fresh, clientDataHash: hash).base64EncodedString())
                } catch let e where e is CancellationError || (e as? AttestError) == .appleUnavailable {
                    throw e // Apple didn't attest it: the same key next time
                } catch {
                    setPendingKey(nil)
                    throw error
                }
                // Attested by Apple: it can't be attested again, whatever the relay says.
                setPendingKey(nil)
            }
            body["keyId"] = .string(keyId!)
        }
        let data = try await send(relay: relay, path: "v1/attest", body: body)
        guard let answer = try? JSONDecoder().decode([String: JSONValue].self, from: data), let attest = answer["attest"]?.stringValue
        else { throw AttestError.refused("bad_answer") }
        return StoredAttest(attest: attest, keyId: keyId, exp: Self.expiry(of: attest) ?? now() + 90 * 86_400,
                            renewJitterDays: Double.random(in: 0..<14))
    }

    /// Where the not-yet-attested App Attest key is kept (one per device, whichever relay).
    static let pendingKeyEntry = "appattest-pending-key"

    /// The key to attest: the one Apple didn't get to last time, or a new one (kept until Apple attests it).
    private func keyToAttest() async throws -> String {
        if let pending = all()[Self.pendingKeyEntry]?.pendingKeyId { return pending }
        let fresh = try await apple.generateKey()
        setPendingKey(fresh)
        return fresh
    }

    private func setPendingKey(_ keyId: String?) {
        update(Self.pendingKeyEntry) { $0.pendingKeyId = keyId }
    }

    /// The most proof of work this device does for a challenge: an iPhone stops at 24 bits (seconds of work);
    /// a relay asking more is treated as "try again later".
    static var maxPowBits: Int {
        #if os(iOS)
        24
        #else
        28
        #endif
    }

    /// The relay's challenge and, when it asks for work, a nonce for it (over this device's ID).
    private func challenge(relay: URL) async throws -> (String, String?) {
        let data = try await send(relay: relay, path: "v1/attest/challenge", body: [:])
        guard let body = try? JSONDecoder().decode([String: JSONValue].self, from: data), let challenge = body["challenge"]?.stringValue
        else { throw AttestError.refused("bad_challenge") }
        let bits = Int(body["bits"]?.numberValue ?? 0)
        guard bits <= Self.maxPowBits else { throw AttestError.refused("too_much_work") }
        return (challenge, bits > 0 ? try await ProofOfWork.solve(challenge: challenge, subject: identity.did, bits: bits) : nil)
    }

    @discardableResult
    private func send(relay: URL, path: String, body: [String: JSONValue]) async throws -> Data {
        guard let base = Self.httpBase(relay) else { throw RelayError.badRelayURL }
        let reply: RelayReply
        do { reply = try await post(base.appendingPathComponent(path), body) } catch let e as AttestError { throw e } catch is CancellationError {
            throw CancellationError()
        } catch {
            throw AttestError.refused("unreachable")
        }
        if (200..<300).contains(reply.status) { return reply.body }
        let code = (try? JSONDecoder().decode([String: JSONValue].self, from: reply.body))?["error"]?.stringValue ?? "http_\(reply.status)"
        throw Refusal(error: AttestError(code: code) ?? .refused(code), retryAfter: reply.retryAfter)
    }

    /// The `exp` claim of a JWS, unchecked (the relay checks it; this only schedules the renewal).
    static func expiry(of jws: String) -> Double? {
        let parts = jws.split(separator: ".")
        guard parts.count == 3, let payload = Data(base64URL: String(parts[1])),
              let claims = try? JSONDecoder().decode([String: JSONValue].self, from: payload)
        else { return nil }
        return claims["exp"]?.numberValue
    }

    static let urlSessionPost: RelayPost = { url, body in
        var req = URLRequest(url: url, timeoutInterval: 30)
        req.httpMethod = "POST"
        req.setValue("application/json", forHTTPHeaderField: "content-type")
        req.httpBody = try JSONEncoder().encode(body)
        let (data, res) = try await URLSession.shared.data(for: req)
        let http = res as? HTTPURLResponse
        return RelayReply(http?.statusCode ?? 0, data, retryAfter: (http?.value(forHTTPHeaderField: "Retry-After")).flatMap(Double.init))
    }
}

/// The relay's proof of work (the relay's protocol): a nonce such that SHA-256("<challenge>:<subject>:<nonce>")
/// starts with `bits` zero bits.
enum ProofOfWork {
    /// Solved in slices that yield (the UI stays responsive) and stop when the task is cancelled.
    static func solve(challenge: String, subject: String, bits: Int, slice: Int = 4096) async throws -> String {
        var n = 0
        while true {
            for _ in 0..<slice {
                let nonce = String(n, radix: 36)
                if leadingZeroBits(SHA256.hash(data: Data("\(challenge):\(subject):\(nonce)".utf8))) >= bits { return nonce }
                n += 1
            }
            try Task.checkCancellation()
            await Task.yield()
        }
    }

    static func leadingZeroBits(_ digest: SHA256.Digest) -> Int {
        var count = 0
        for byte in digest {
            if byte == 0 { count += 8; continue }
            return count + byte.leadingZeroBitCount
        }
        return count
    }
}
