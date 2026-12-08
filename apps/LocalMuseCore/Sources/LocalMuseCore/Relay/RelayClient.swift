// Reaching an assistant through the relay (the relay's protocol): the device's half of
// what server/src/relay/sessions.ts does on the assistant's side, matching the reference client the server's
// tests use (server/test/support/relay-device.ts).
//
//   relay socket: challenge → connect {proof, pass | ticket | intro | join} → ice → the assistant's offer (checked
//   against its pinned key: lm-dtls) → our answer, bound to our key → candidates
//   data channel: hello {name, platform, secret?, join?, grant?} → {t:"pass", pass, deviceId} → JSON-RPC (a Connection over
//   a RelayChannel)
//
// Once the channel is up the assistant tells the relay so, and the relay sends {t:"connected"} and closes our
// socket with reason "connected" (the protocol's last step): from then on the channel is the connection, and the
// socket closing is not a failure.
//
// The handshake is bound to the signed keys: the offer must declare exactly one DTLS fingerprint, equal to
// the one the assistant signed, and libdatachannel refuses a DTLS peer whose certificate doesn't match the
// remote description's fingerprint (PeerConnection::checkFingerprint), so the channel can only open to the
// holder of the certificate the assistant signed.
import Foundation
#if os(iOS)
import UIKit
#endif

public enum RelayError: Error, Equatable, Sendable, LocalizedError {
    /// The relay or the assistant said no: asleep, resting, timeout, busy, rejected, bad_pass, … Only
    /// Routing.terminalRelayCodes mean pair again; the rest are retried.
    case refused(String)
    /// This kind of device is full on the assistant (the relay's `too_many_devices`, or the assistant's own
    /// refusal with its cap): terminal until one is removed elsewhere.
    case tooManyDevices(MaxDevices?)
    /// The assistant is asleep and its monthly hours are used up (`asleep` with `reason: "monthly_limit"`).
    case monthlyLimit(resetsAt: Date)
    /// The assistant's offer isn't bound to its pinned key (or declares more than one fingerprint).
    case notBound
    case timedOut
    case closed(String)
    case badRelayURL
    /// The relay had no TURN for the session (`turn` on its ice: "limited" or "unavailable") and ICE didn't
    /// connect with STUN alone (`no_turn`).
    case noTurn
    /// An automatic reconnect asked for no TURN (`turn: false`) and ICE didn't connect with STUN
    /// alone: RelayClient tries again at once with TURN, so this never reaches the app.
    case turnSkipped

    public var errorDescription: String? {
        switch self {
        case .tooManyDevices(let cap): cap?.fullMessage(inDevices: false) ?? MaxDevices.fullWithoutCap
        case .monthlyLimit(let resetsAt): Self.monthlyLimitText(resetsAt)
        case .refused("asleep"): "Your assistant is asleep and couldn't be woken."
        case .refused("resting"): "Your assistant is resting. Try again in a minute."
        case .refused("bad_pass"): "Your assistant didn't let this device in. Pair it again."
        case .refused("bad_secret"): "That pairing link doesn't work any more. Ask for a new one."
        case .refused("unknown_device"): "This device was removed from your assistant. Pair it again."
        case .refused("timeout"): "Your assistant didn't answer in time. Try again in a moment."
        case .refused("busy"), .refused("too_many"): "Your assistant is busy. Try again in a moment."
        case .refused("rate_limited"): "Too many tries for now. Try again in a minute."
        case .refused("unsupported_version"): "Update KrewBot to keep using your assistant."
        // Usually this device's clock being off.
        case .refused("bad_proof"): PairingError.checkClock
        case .refused("unknown_assistant"): "This assistant isn't available. Check your KrewBot account."
        // A stale proof or challenge, retried; a pass past its grace is "pair again" instead (Routing).
        case .refused("expired"): "Couldn't get through to your assistant. If this keeps happening, pair this device again."
        case .refused("unavailable"): "Couldn't set up the connection to your assistant. Trying again…"
        // Device attestation (design §4): home only, an email step, or Apple to try again later.
        case .refused("device_banned"), .refused("attest_unsupported"), .refused("relay_not_allowed"): AttestError.homeOnly
        case .refused("self_built"): AttestError.selfBuiltMessage
        // The relay banned the assistant (a hosted one has no home network to fall back on).
        case .refused("assistant_banned"): "This assistant can't be reached through KrewBot."
        case .refused("device_limit"): AttestError.signInToUseAway
        // A join through the KrewBot account (the cloud's protocol).
        case .refused("approval_needed"): "Waiting for approval on your other devices."
        case .refused("not_fresh"), .refused("bad_token"), .refused("removed_key"): "Sign in with Apple again to add this assistant."
        case .refused("account_off"), .refused("wrong_account"): "This assistant isn't on your KrewBot account any more."
        // A hosted assistant's invite: redeemed signed in with Apple, then the same code again.
        case .refused("subscription_ended"): "This assistant is paused: its owner's KrewBot Cloud subscription ended. Its data is kept."
        // A hosted assistant whose machine keeps failing to start: its wakes are refused until it's looked at.
        case .refused("not_starting"): "Your assistant isn't starting. We've been told and are looking into it."
        case .refused("sign_in_needed"): "Sign in with Apple on this device first, then use the code again."
        case .refused("log_unavailable"): "Your assistant couldn't check your KrewBot account just now. Try again in a minute."
        case .refused("apple_unavailable"): AttestError.appleUnavailable.errorDescription
        case .refused("identity_pool_full"), .refused("too_much_work"): AttestError.poolFull.errorDescription
        // No raw codes: a code the app doesn't know is a refusal it retries.
        case .refused: "Couldn't get through to your assistant. Try again in a moment."
        case .notBound: "The connection wasn't from your assistant."
        case .timedOut: "Couldn't reach your assistant."
        // No raw reasons: the detail is for logs, the person just needs to know it's retried.
        case .closed: "The connection dropped. Trying again…"
        case .badRelayURL: "That link isn't valid."
        case .noTurn: "This network won't let your device connect directly. Try another Wi-Fi or mobile data; KrewBot keeps trying."
        case .turnSkipped: "Couldn't reach your assistant."
        }
    }
}

extension RelayError {
    /// A refusal as the relay (`{t:"error", code, …}`) or the assistant (`{t:"refused", code, …}`) says it.
    static func from(_ m: [String: JSONValue]) -> RelayError {
        let code = m["code"]?.stringValue ?? "unknown"
        if code == "too_many_devices" {
            guard case .object(let o)? = m["maxDevices"], let mac = o["mac"]?.numberValue, let mobile = o["mobile"]?.numberValue
            else { return .tooManyDevices(nil) }
            return .tooManyDevices(MaxDevices(mac: Int(mac), mobile: Int(mobile)))
        }
        // Any other reason, or a reset time that isn't one: the plain asleep.
        if code == "asleep", m["reason"]?.stringValue == "monthly_limit", let at = m["resetsAt"]?.numberValue, at > 0 {
            return .monthlyLimit(resetsAt: Date(timeIntervalSince1970: at))
        }
        // A hosted assistant whose subscription ended is paused (its wakes refused), should the relay say why.
        if code == "asleep", m["reason"]?.stringValue == "subscription_ended" { return .refused("subscription_ended") }
        // One that keeps failing to start isn't woken until it's looked at: said, and retried.
        if code == "asleep", m["reason"]?.stringValue == "not_starting" { return .refused("not_starting") }
        return .refused(code)
    }

    /// "Monthly limit reached. Resets on Dec 1.": the reset's day, worded for the person's locale.
    public static func monthlyLimitText(_ resetsAt: Date, locale: Locale = .current) -> String {
        "\(monthlyLimitPrefix). Resets on \(day(resetsAt, locale: locale))."
    }

    /// "Dec 1": a monthly reset's day (00:00 UTC on the 1st) in UTC, so it reads "Dec 1" west of UTC too,
    /// worded for the person's locale.
    static func day(_ date: Date, locale: Locale) -> String {
        var day = Date.FormatStyle.dateTime.month(.abbreviated).day()
        day.locale = locale
        day.timeZone = TimeZone(identifier: "UTC")!
        return date.formatted(day)
    }
    static let monthlyLimitPrefix = "Monthly limit reached"
}

/// A hosted assistant's monthly hours, from 80% of them on: the relay passes the gateway's word on with
/// the `ice` of a connect that woke it. The app's notice says it once a month.
public struct HostedBudget: Codable, Hashable, Sendable {
    public var usedHours: Int
    public var budgetHours: Int
    /// When the month's hours reset (the start of next month, UTC).
    public var resetsAt: Date
    /// How many of `usedHours` were for friends (their assistants waking it; friends.md, 2026-11-25). Nil: not said
    /// (an older gateway or relay) or none.
    public var friendHours: Int?

    public init(usedHours: Int, budgetHours: Int, resetsAt: Date, friendHours: Int? = nil) {
        self.usedHours = usedHours
        self.budgetHours = budgetHours
        self.resetsAt = resetsAt
        self.friendHours = friendHours
    }

    /// The `budget` of an `ice`: three whole numbers, hours over 0 and a positive reset time; anything else, none.
    init?(_ v: JSONValue?) {
        guard case .object(let o)? = v, let used = o["usedHours"]?.numberValue, let of = o["budgetHours"]?.numberValue,
              let at = o["resetsAt"]?.numberValue, used >= 0, of > 0, at > 0,
              used == used.rounded(), of == of.rounded(), at == at.rounded() else { return nil }
        // friendHours is optional: a malformed one is left out, never the whole notice.
        var friends: Int?
        if let f = o["friendHours"]?.numberValue, f > 0, f == f.rounded(), f <= used { friends = Int(f) }
        self.init(usedHours: Int(used), budgetHours: Int(of), resetsAt: Date(timeIntervalSince1970: at), friendHours: friends)
    }

    /// All the month's hours used (check-ins stop, tasks run at most hourly): the notice says it again.
    public var used: Bool { usedHours >= budgetHours }

    /// "You've used 80 of 100 hours this month. They reset on Dec 1."; at 100%, "Check-ins are paused until
    /// Dec 1; your own tasks run at most once an hour." The day in UTC.
    public func text(locale: Locale = .current) -> String {
        let day = RelayError.day(resetsAt, locale: locale)
        let base = used ? "Check-ins are paused until \(day); your own tasks run at most once an hour."
            : "You've used \(usedHours) of \(budgetHours) hours this month. They reset on \(day)."
        guard let f = friendHours, f > 0 else { return base }
        return base + " \(f) \(f == 1 ? "hour was" : "hours were") for friends."
    }
}

/// How this device is let in: its pass, a QR ticket with the link's secret, or an lm-join (signed in with
/// Apple).
public enum RelayAdmission: Sendable {
    case pass(String)
    case ticket(String, secret: String)
    case join(String)
}

/// This device's Apple sign-in for an assistant: a fresh identity token for its key and its approval
/// chain. Only ever inside the end-to-end channel, never to the relay.
public struct AccountProof: Sendable, Equatable {
    /// Apple's identity token for this device's key; nil for an approved owner device joining on its key alone.
    public var apple: String?
    public var chain: [String]
    public init(apple: String?, chain: [String]) {
        self.apple = apple
        self.chain = chain
    }

    var json: JSONValue {
        var o: [String: JSONValue] = ["chain": .array(chain.map(JSONValue.string))]
        if let apple { o["apple"] = .string(apple) }
        return .object(o)
    }
}

public struct RelayHello: Sendable {
    public var name: String
    public var platform: Platform
    /// A join's proof (`join` in the hello).
    public var join: AccountProof?
    /// A hosted assistant's invite redeemed signed in with Apple (`grant`): the owner's Apple ID makes an owner
    /// device, any other a guest.
    public var grant: AccountProof?
    public init(name: String, platform: Platform, join: AccountProof? = nil, grant: AccountProof? = nil) {
        self.name = name
        self.platform = platform
        self.join = join
        self.grant = grant
    }

    /// This Mac or iPhone, by the name the system gives it.
    @MainActor public static var thisDevice: RelayHello {
        #if os(iOS)
        RelayHello(name: DeviceNames.thisDevice, platform: .iphone)
        #else
        RelayHello(name: DeviceNames.thisDevice, platform: .mac)
        #endif
    }
}

public final class RelayClient: Sendable {
    /// Largest message on the channel (the server's MAX_MESSAGE_BYTES; iOS WebRTC's SCTP limit).
    public static let maxMessageBytes = 256 * 1024

    public let identity: DeviceIdentity
    /// Apple's vouching for this device, which the KrewBot relay requires (design §4); nil: none sent.
    public let attestation: DeviceAttestation?
    let now: @Sendable () -> Double

    /// `attestation`: by default this device's own (App Attest or DeviceCheck).
    public init(identity: DeviceIdentity, attestation: DeviceAttestation?? = nil,
                now: @escaping @Sendable () -> Double = { Date().timeIntervalSince1970 }) {
        self.identity = identity
        #if canImport(DeviceCheck)
        self.attestation = attestation ?? DeviceAttestation.system(identity: identity)
        #else
        self.attestation = attestation ?? nil
        #endif
        self.now = now
    }

    /// The relay's WebSocket base for a link's or a setting's relay URL (https → wss; ws only to this machine).
    public static func socketBase(_ url: URL) -> URL? {
        guard var c = URLComponents(url: url, resolvingAgainstBaseURL: false), let host = c.host else { return nil }
        switch c.scheme {
        case "https", "wss": c.scheme = "wss"
        case "http", "ws":
            guard ["localhost", "127.0.0.1", "::1", "[::1]"].contains(host) else { return nil }
            c.scheme = "ws"
        default: return nil
        }
        c.path = ""
        c.query = nil
        return c.url
    }

    /// Pairs with the assistant in `link` (a QR ticket): the new credentials, with the connection.
    public func pair(_ link: RelayPairingLink, hello: RelayHello, timeout: TimeInterval = 30,
                     progress: PairingProgressHandler? = nil) async throws -> (RelayCredentials, Connection) {
        let admission: RelayAdmission = switch link.admission { case .ticket(let t): .ticket(t, secret: link.secret) }
        let c = try await connect(relayURL: link.relayURL, aid: link.aid, assistantKey: link.assistantKey, admission: admission,
                                  hello: hello, timeout: timeout, progress: progress, gatewayURL: link.gatewayURL)
        return (RelayCredentials(relayURL: link.relayURL, aid: link.aid, assistantKey: link.assistantKey, pass: c.pass, deviceId: c.deviceId,
                                 gatewayURL: link.gatewayURL),
                Connection(relay: c))
    }

    /// Joins the assistant `aid` through this device's KrewBot account: an lm-join {aid, did, oh, iat, jti, tok}
    /// on the relay connect (`tok`: its account token's ID, which the gateway checks before a wake), the Apple
    /// token and chain in the hello. Refused with the assistant's codes
    /// (`approval_needed`, `not_fresh`, `removed_key`, `account_off`, …) as RelayError.refused.
    /// `voucher`: past the relay's monthly limit, the account's voucher for this device (`KrewBotAccount.voucher`).
    public func join(relayURL: URL, aid: String, assistantKey: PublicJWK, oh: String, proof: AccountProof, hello: RelayHello,
                     tok: String? = nil, timeout: TimeInterval = 30,
                     voucher: (@Sendable (_ did: String) async throws -> String)? = nil) async throws -> (RelayCredentials, Connection) {
        let join = try lmJoin(aid: aid, oh: oh, tok: tok)
        var hello = hello
        hello.join = proof
        let c = try await connect(relayURL: relayURL, aid: aid, assistantKey: assistantKey, admission: .join(join), hello: hello, timeout: timeout,
                                  accountVoucher: voucher)
        return (RelayCredentials(relayURL: relayURL, aid: aid, assistantKey: assistantKey, pass: c.pass, deviceId: c.deviceId), Connection(relay: c))
    }

    /// The relay-visible credential, signed by this device's key.
    func lmJoin(aid: String, oh: String, tok: String? = nil) throws -> String {
        var claims: Claims = ["aid": .string(aid), "did": .string(identity.did), "oh": .string(oh), "iat": .number(now().rounded(.down)),
                              "jti": .string(UUID().uuidString.lowercased())]
        if let tok { claims["tok"] = .string(tok) }
        return try Signed.sign(.join, claims, with: identity.signer)
    }

    /// Reconnects with a stored pass. `automatic` (a reconnect nobody asked for: the watch heard the assistant
    /// wake, a retry, a network change) asks the relay for no TURN (`turn: false`); if ICE then fails
    /// it tries again at once with TURN.
    public func connect(_ creds: RelayCredentials, hello: RelayHello, timeout: TimeInterval = 30, automatic: Bool = false) async throws -> Connection {
        func attempt(turn: Bool) async throws -> Connection {
            Connection(relay: try await connect(relayURL: creds.relayURL, aid: creds.aid, assistantKey: creds.assistantKey,
                                                admission: .pass(creds.pass), hello: hello, timeout: timeout, turn: turn,
                                                gatewayURL: creds.gatewayURL))
        }
        guard automatic else { return try await attempt(turn: true) }
        do {
            return try await attempt(turn: false)
        } catch RelayError.turnSkipped {
            Session.log.notice("relay: no direct path without TURN; trying with TURN")
            return try await attempt(turn: true)
        }
    }

    /// `turn`: false asks the relay for STUN only (its `ice` then says `turn: "skipped"`).
    /// Past the monthly limit (design §4): `accountVoucher` (a join with Apple: the account's voucher), else
    /// `gatewayURL` (a hosted assistant's gateway, for a device with its pass).
    func connect(relayURL: URL, aid: String, assistantKey: PublicJWK, admission: RelayAdmission, hello: RelayHello,
                 timeout: TimeInterval = 30, progress: PairingProgressHandler? = nil, turn: Bool = true,
                 gatewayURL: URL? = nil, accountVoucher: (@Sendable (String) async throws -> String)? = nil) async throws -> RelayChannel {
        guard (try? assistantKey.keyId()) == aid, let base = Self.socketBase(relayURL),
              var c = URLComponents(url: base.appendingPathComponent("v1/device"), resolvingAgainstBaseURL: false)
        else { throw RelayError.badRelayURL }
        c.queryItems = [URLQueryItem(name: "aid", value: aid)]
        let url = c.url!
        func once() async throws -> RelayChannel {
            let attempt = RelayAttempt(client: self, relayURL: relayURL, url: url, aid: aid, assistantKey: assistantKey, admission: admission,
                                       hello: hello, progress: progress, allowTurn: turn)
            // Cancelling the task (Cancel while pairing) ends the attempt instead of waiting out its timeout.
            return try await withTaskCancellationHandler {
                try await attempt.run(timeout: timeout)
            } onCancel: {
                attempt.cancel()
            }
        }
        let vouches = accountVoucher != nil || gatewayURL != nil
        func vouch() async throws {
            if let accountVoucher {
                try await attest(relayURL: relayURL, voucher: ["gateway": .string(accountVoucher(identity.did))])
            } else {
                try await attestWithGatewayVoucher(relayURL: relayURL, gatewayURL: gatewayURL!, aid: aid, admission: admission)
            }
        }
        // Banned or unsupported here (design §4): this relay isn't asked again; the device works at home only. Past
        // the monthly limit, the sign-in step first (an Apple join's account or a hosted assistant's gateway is asked
        // once more); after Apple said "later", a few quiet minutes. None of these opens a socket.
        if let code = await attestation?.blocked(relay: relayURL) {
            guard code == AttestError.limit.code, vouches else { throw RelayError.refused(code) }
            try await vouch()
        }
        let channel: RelayChannel
        do {
            channel = try await once()
        } catch RelayError.refused("attest_required") where attestation != nil {
            // Not attested yet (pairing), or the relay no longer takes the one we have: attest, then once more.
            do {
                try await attest(relayURL: relayURL)
            } catch RelayError.refused("device_limit") where vouches {
                // The account (an Apple join) or the hosted assistant's gateway vouches for the device: no other step.
                try await vouch()
            }
            channel = try await once()
        } catch RelayError.refused("device_banned") where attestation != nil {
            // The relay's ban list caught this device's lm-attest: for good.
            await attestation?.refusedForGood(relay: relayURL, code: "device_banned")
            throw RelayError.refused("device_banned")
        }
        if let attestation { Task { await attestation.renewIfDue(relay: relayURL) } }
        return channel
    }

    /// Past the monthly limit on a hosted assistant: a voucher from its gateway, then attest with it. A gateway
    /// that can't (yet) leaves `device_limit`, so the app shows the email step.
    func attestWithGatewayVoucher(relayURL: URL, gatewayURL: URL, aid: String, admission: RelayAdmission,
                                  vouchers: GatewayVouchers? = nil) async throws {
        let source = vouchers ?? HTTPGatewayVouchers(base: gatewayURL)
        let proof = try identity.proof(aid: aid, nonce: "voucher:" + identity.did, now: now())
        guard case .pass(let pass) = admission,
              let voucher = try? await source.voucher(aid: aid, did: identity.did, proof: proof, pass: pass) else {
            throw RelayError.refused("device_limit")
        }
        try await attest(relayURL: relayURL, voucher: ["gateway": .string(voucher)])
    }

    /// Attests this device with the relay (design §4); its refusals as the relay codes RelayError words.
    public func attest(relayURL: URL, voucher: [String: JSONValue]? = nil) async throws {
        guard let attestation else { return }
        do { try await attestation.attest(relay: relayURL, voucher: voucher) } catch let e as AttestError {
            throw RelayError.refused(e.code)
        }
    }
}

/// One connection attempt: the relay socket, the peer connection, and the hello, until the pass arrives.
final class RelayAttempt: @unchecked Sendable {
    private let client: RelayClient
    /// The relay as configured (the lm-attest is kept per relay).
    private let relayURL: URL
    private let url: URL
    private let aid: String
    private let assistantKey: PublicJWK
    private let admission: RelayAdmission
    private let hello: RelayHello
    private let lock = NSLock()
    private var socket: URLSessionWebSocketTask?
    private let session = URLSession(configuration: .ephemeral)
    private var pc: PeerConnection?
    /// The channel once the assistant opened it; closed with the attempt if it fails before the pass.
    private var dc: DataChannel?
    /// The video track, when the assistant offered one.
    private var video: DataChannel?
    private var sessionId: String?
    /// The relay's ice said it had no TURN for this session ("limited" or "unavailable"): STUN only.
    private var turn: String?
    /// The relay's ice carried the hosted assistant's hours (from 80%, the wake that let us in).
    private var budget: HostedBudget?
    private var pendingSignals: [JSONValue] = []
    private var continuation: CheckedContinuation<RelayChannel, Error>?
    private var done = false
    /// The relay let go of us ({t:"connected"}): its socket closing no longer fails the attempt.
    private var detached = false
    /// Our answer goes out before our candidates (the assistant checks the answer first).
    private let outgoing = DispatchQueue(label: "krewbot.relay.out")
    /// Pairing's steps: the relay admitted us (verifying the assistant's signed offer), the channel opened.
    private let progress: PairingProgressHandler?
    /// Cancelled before run started its continuation.
    private var cancelled = false
    /// false: the connect asks for no TURN.
    private let allowTurn: Bool

    init(client: RelayClient, relayURL: URL, url: URL, aid: String, assistantKey: PublicJWK, admission: RelayAdmission, hello: RelayHello,
         progress: PairingProgressHandler? = nil, allowTurn: Bool = true) {
        self.relayURL = relayURL
        self.progress = progress
        self.allowTurn = allowTurn
        self.client = client
        self.url = url
        self.aid = aid
        self.assistantKey = assistantKey
        self.admission = admission
        self.hello = hello
    }

    func run(timeout: TimeInterval) async throws -> RelayChannel {
        try await withCheckedThrowingContinuation { (c: CheckedContinuation<RelayChannel, Error>) in
            let early: Bool = lock.withLock {
                continuation = c
                return cancelled
            }
            if early { return fail(.closed("cancelled"), cancelling: true) }
            let task = session.webSocketTask(with: url)
            lock.withLock { socket = task }
            task.resume()
            receive()
            DispatchQueue.global().asyncAfter(deadline: .now() + timeout) { [weak self] in self?.fail(.timedOut) }
        }
    }

    // MARK: - relay socket

    private func receive() {
        guard let task = lock.withLock({ socket }) else { return }
        task.receive { [weak self] result in
            guard let self else { return }
            switch result {
            case .success(let message):
                let data: Data? = switch message {
                case .string(let s): Data(s.utf8)
                case .data(let d): d
                @unknown default: nil
                }
                if let data, let m = try? JSONDecoder().decode([String: JSONValue].self, from: data) { self.handle(m) }
                if !self.isDone && !self.lock.withLock({ self.detached }) { self.receive() }
            case .failure(let error):
                if !self.lock.withLock({ self.detached }) { self.fail(.closed(error.localizedDescription)) }
            }
        }
    }

    private var isDone: Bool { lock.withLock { done } }

    private func send(_ m: [String: JSONValue]) {
        guard let task = lock.withLock({ socket }), let data = try? JSONEncoder().encode(m) else { return }
        task.send(.string(String(decoding: data, as: UTF8.self))) { _ in }
    }

    private func handle(_ m: [String: JSONValue]) {
        switch m["t"]?.stringValue {
        case "challenge":
            guard let nonce = m["nonce"]?.stringValue else { return fail(.closed("bad challenge")) }
            let proof: String
            do { proof = try client.identity.proof(aid: aid, nonce: nonce, now: client.now()) } catch {
                return fail(.closed("couldn't sign the proof"))
            }
            var connect: [String: JSONValue] = ["t": .string("connect"), "proof": .string(proof), "attest": .string("")]
            if !allowTurn { connect["turn"] = .bool(false) }
            switch admission {
            case .pass(let p): connect["pass"] = .string(p)
            case .ticket(let t, _): connect["ticket"] = .string(t)
            case .join(let j): connect["join"] = .string(j)
            }
            // The device's attestation (design §4): its lm-attest, and an App Attest assertion over this nonce.
            let attestation = client.attestation, relay = relayURL
            let base = connect
            Task {
                var message = base
                if let attestation { message.merge(await attestation.connectFields(relay: relay, nonce: nonce)) { _, new in new } }
                self.send(message)
            }
        case "connected":
            lock.withLock { detached = true }
        case "error":
            fail(.from(m))
        case "ice":
            progress?(PairingProgress(.verifying, viaRelay: true))
            if let t = m["turn"]?.stringValue { lock.withLock { turn = t } }
            if let b = HostedBudget(m["budget"]) { lock.withLock { budget = b } }
            startPeer(iceServers: m["iceServers"])
        case "signal":
            guard let data = m["data"] else { return }
            let ready: Bool = lock.withLock {
                if pc == nil { pendingSignals.append(data) }
                return pc != nil
            }
            if ready { signal(data) }
        default:
            break
        }
    }

    // MARK: - WebRTC

    private func startPeer(iceServers: JSONValue?) {
        let pc: PeerConnection
        do {
            pc = try PeerConnection(iceServers: Self.iceServerStrings(iceServers), maxMessageSize: RelayClient.maxMessageBytes)
        } catch { return fail(.closed("couldn't start WebRTC")) }
        pc.onLocalDescription = { [weak self] sdp, type in
            guard let self else { return }
            self.outgoing.async { self.sendAnswer(sdp: sdp, type: type) }
        }
        pc.onLocalCandidate = { [weak self] candidate, mid in
            guard let self else { return }
            self.outgoing.async { self.send(["t": .string("signal"), "data": .object(["candidate": .string(candidate), "mid": .string(mid)])]) }
        }
        pc.onStateChange = { [weak self] state in
            if state == .failed || state == .closed { self?.fail(.closed(state == .failed ? "connection failed" : "connection closed")) }
        }
        // The cloud browser's video track, offered with the channel by a hosted assistant (design §14).
        pc.onTrack = { [weak self] track in
            guard let self else { return track.close() }
            self.lock.withLock { self.video = track }
        }
        pc.onDataChannel = { [weak self] dc in
            guard let self else { return dc.close() }
            let keep: Bool = self.lock.withLock {
                guard !self.done, self.dc == nil else { return false }
                self.dc = dc
                return true
            }
            if keep { self.channelOpened(dc) } else { dc.close() }
        }
        // One peer per attempt: not after it ended (a timeout while this was being made), nor a second one (a
        // relay sending ice twice); either would keep gathering, and using TURN, with nothing to close it.
        let early: [JSONValue]? = lock.withLock {
            guard !done, self.pc == nil else { return nil }
            self.pc = pc
            defer { pendingSignals.removeAll() }
            return pendingSignals
        }
        guard let early else { return pc.close() }
        for s in early { signal(s) }
    }

    private func signal(_ data: JSONValue) {
        guard case .object(let d) = data, let pc = lock.withLock({ self.pc }) else { return }
        if let sdp = d["sdp"]?.stringValue {
            // The offer is the pinned assistant's, for this device, and its one fingerprint is the signed one.
            guard let dtls = d["dtls"]?.stringValue,
                  let v = try? Signed.verify(.dtls, dtls, now: client.now(), id: aid, key: assistantKey),
                  v.claims["aid"]?.stringValue == aid,
                  v.claims["did"]?.stringValue == client.identity.did,
                  let session = v.claims["session"]?.stringValue,
                  let signed = v.claims["fp"]?.stringValue,
                  let sole = SDP.soleFingerprint(sdp),
                  SDP.normalize(signed) == sole
            else { return fail(.notBound) }
            lock.withLock { sessionId = session }
            do { try pc.setRemoteDescription(sdp, type: d["type"]?.stringValue ?? "offer") } catch { fail(.closed("bad offer")) }
        } else if let candidate = d["candidate"]?.stringValue {
            try? pc.addRemoteCandidate(candidate, mid: d["mid"]?.stringValue ?? "0")
        }
    }

    private func sendAnswer(sdp: String, type: String) {
        guard let session = lock.withLock({ sessionId }), let fp = SDP.firstFingerprint(sdp) else { return fail(.closed("no session")) }
        do {
            let dtls = try Signed.sign(.dtls, ["aid": .string(aid), "did": .string(client.identity.did), "session": .string(session),
                                               "fp": .string(fp)], with: client.identity.signer)
            send(["t": .string("signal"), "data": .object(["type": .string(type), "sdp": .string(sdp), "dtls": .string(dtls)])])
        } catch { fail(.closed("couldn't sign the answer")) }
    }

    private func channelOpened(_ dc: DataChannel) {
        dc.onMessage = { [weak self] data in
            guard let self else { return }
            dc.onMessage = nil
            guard let m = try? JSONDecoder().decode([String: JSONValue].self, from: data) else { return self.fail(.closed("bad first message")) }
            // The assistant said no, and why: only this means pair again (a bare close is a drop, retried).
            if m["t"]?.stringValue == "refused" { return self.fail(m["code"] == nil ? .refused("rejected") : .from(m)) }
            guard m["t"]?.stringValue == "pass", let pass = m["pass"]?.stringValue, let deviceId = m["deviceId"]?.stringValue
            else { return self.fail(.closed("no pass")) }
            self.succeed(pass: pass, deviceId: deviceId, dc: dc)
        }
        dc.onClosed = { [weak self] in self?.fail(.closed("the channel closed before the pass")) }
        progress?(PairingProgress(.pairing, viaRelay: true))
        var hello: [String: JSONValue] = ["t": .string("hello"), "name": .string(self.hello.name), "platform": .string(self.hello.platform.rawValue)]
        switch admission {
        case .ticket(_, let secret): hello["secret"] = .string(secret)
        case .pass, .join: break
        }
        if let join = self.hello.join { hello["join"] = join.json }
        if let grant = self.hello.grant { hello["grant"] = grant.json }
        guard let text = try? String(decoding: JSONEncoder().encode(hello), as: UTF8.self) else { return }
        do { try dc.send(text) } catch { fail(.closed("couldn't send the hello")) }
    }

    // MARK: - ending

    private func succeed(pass: String, deviceId: String, dc: DataChannel) {
        let (c, pc, socket, budget, video): (CheckedContinuation<RelayChannel, Error>?, PeerConnection?, URLSessionWebSocketTask?, HostedBudget?, DataChannel?) =
            lock.withLock {
                guard !done else { return (nil, nil, nil, nil, nil) }
                done = true
                defer { continuation = nil }
                return (continuation, self.pc, self.socket, self.budget, self.video)
            }
        guard let c, let pc, let socket else { return }
        // The relay normally lets go of the socket once the channel is up ({t:"connected"}); a relay that doesn't
        // keeps the session only while the socket is open, so the connection holds it until it ends.
        c.resume(returning: RelayChannel(pass: pass, deviceId: deviceId, channel: dc, peer: pc, socket: socket, urlSession: session,
                                         budget: budget, video: video.map(BrowserVideo.init(track:))))
    }

    /// The task waiting on it was cancelled: end it now (or as soon as it starts).
    func cancel() {
        let started: Bool = lock.withLock {
            cancelled = true
            return continuation != nil
        }
        if started { fail(.closed("cancelled"), cancelling: true) }
    }

    private func fail(_ error: RelayError, cancelling: Bool = false) {
        let (c, pc, dc, socket, turn): (CheckedContinuation<RelayChannel, Error>?, PeerConnection?, DataChannel?, URLSessionWebSocketTask?, String?) =
            lock.withLock {
                guard !done else { return (nil, nil, nil, nil, nil) }
                done = true
                defer { continuation = nil }
                return (continuation, self.pc, self.dc, self.socket, self.turn)
            }
        guard let c else { return }
        let error = Self.withoutTurn(error, turn: turn, peerStarted: pc != nil)
        dc?.close()
        pc?.close()
        socket?.cancel(with: .normalClosure, reason: nil)
        session.invalidateAndCancel()
        if cancelling { c.resume(throwing: CancellationError()) } else { c.resume(throwing: error) }
    }

    /// A session without TURN whose ICE didn't connect (it failed, or the attempt ran out of time once the peer
    /// was gathering) is `noTurn`: the app says to try Wi-Fi and retries slowly; `turnSkipped` when this device
    /// asked for none (`turn: "skipped"`), tried again at once with it. Anything else is as it was.
    static func withoutTurn(_ error: RelayError, turn: String?, peerStarted: Bool) -> RelayError {
        guard turn == "limited" || turn == "unavailable" || turn == "skipped", peerStarted else { return error }
        switch error {
        case .timedOut, .closed("connection failed"): return turn == "skipped" ? .turnSkipped : .noTurn
        default: return error
        }
    }

    /// The relay's ICE servers ([{urls, username?, credential?}]) in libdatachannel's URL form; only stun:/turn:.
    static func iceServerStrings(_ value: JSONValue?) -> [String] {
        guard case .array(let servers)? = value else { return [] }
        var out: [String] = []
        for case .object(let s) in servers {
            let urls: [String] = switch s["urls"] {
            case .string(let u)?: [u]
            case .array(let a)?: a.compactMap(\.stringValue)
            default: []
            }
            for u in urls where u.hasPrefix("stun:") || u.hasPrefix("turn:") || u.hasPrefix("turns:") {
                guard let user = s["username"]?.stringValue else { out.append(u); continue }
                let enc = { (x: String) in x.addingPercentEncoding(withAllowedCharacters: .alphanumerics) ?? "" }
                let parts = u.split(separator: ":", maxSplits: 1)
                guard parts.count == 2 else { continue }
                out.append("\(parts[0]):\(enc(user)):\(enc(s["credential"]?.stringValue ?? ""))@\(parts[1])")
            }
        }
        return out
    }
}

/// SDP's DTLS fingerprints.
public enum SDP {
    /// The first a=fingerprint value ("sha-256 AB:…"): our own answer's, which we sign.
    public static func firstFingerprint(_ sdp: String) -> String? {
        all(sdp).first
    }

    /// The one fingerprint a remote description declares (normalized), or nil when it has none or several
    /// that differ: a peer may use any of them, so an extra line would let a relay slip its own in.
    public static func soleFingerprint(_ sdp: String) -> String? {
        let values = Set(all(sdp).map(normalize))
        return values.count == 1 ? values.first : nil
    }

    /// "sha-256 ab:cd" and "SHA-256 AB:CD" are the same fingerprint.
    public static func normalize(_ fp: String) -> String {
        let parts = fp.split(whereSeparator: { $0 == " " || $0 == "\t" })
        guard parts.count >= 2 else { return fp.lowercased() }
        return "\(parts[0].lowercased()) \(parts[1].uppercased())"
    }

    private static func all(_ sdp: String) -> [String] {
        sdp.split(whereSeparator: \.isNewline).compactMap { line in
            let l = line.trimmingCharacters(in: .whitespaces)
            guard l.lowercased().hasPrefix("a=fingerprint:") else { return nil }
            let value = l.dropFirst("a=fingerprint:".count).split(whereSeparator: { $0 == " " || $0 == "\t" })
            guard value.count >= 2 else { return nil }
            return "\(value[0]) \(value[1])"
        }
    }
}
