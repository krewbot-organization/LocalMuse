// Pairing (design §4). Two kinds of `krewbot://pair` link:
//   direct  ?d=<base64url JSON>: the server's addresses, certificate fingerprint and a one-time code, which
//           the device exchanges for a never-expiring token;
//   relay   ?a=&k=&t=&s=&r= (RelayPairingLink): the assistant's ID and key, a QR ticket, the
//           pairing secret and the relay; the device pairs through the relay and gets a pass.
// A self-hosted server with a relay puts both in one link (`d` and the relay's query, design §4): the device
// pairs directly, sending its relay key, and gets its pass with its token; if no address answers, it pairs
// through the relay with the ticket instead.
// Either way what the device keeps (ServerCredentials) lives in the Keychain.
import Foundation

/// A pairing link of either kind.
public enum PairingLink: Equatable, Sendable {
    case direct(PairingPayload)
    case relay(RelayPairingLink)

    /// Parses a pasted, scanned or clicked link: `d` makes it direct, `a` a relay link.
    public init(link: String) throws {
        let trimmed = link.trimmingCharacters(in: .whitespacesAndNewlines)
        guard let c = URLComponents(string: trimmed), c.scheme == "krewbot", c.host == "pair" else { throw PairingError.notAPairingLink }
        let names = Set((c.queryItems ?? []).map(\.name))
        if names.contains("d") {
            self = .direct(try PairingPayload(link: trimmed))
        } else if names.contains("a") {
            self = .relay(try RelayPairingLink(link: trimmed))
        } else {
            throw PairingError.notAPairingLink
        }
    }

    /// What a person checks before pairing from a link they clicked (anything can open a link): who it pairs
    /// with and where it connects. Pasted and scanned links don't ask; opened ones always do.
    public var confirmation: PairingConfirmation {
        switch self {
        case .direct(let p):
            let place = p.addresses.compactMap { URL(string: $0)?.host }.first ?? "unknown address"
            return PairingConfirmation(title: "Pair with “\(p.name)”?",
                                       details: ["Server ID: \(Self.short(p.serverId))", "Address: \(place)"]
                                           + (p.relay.map { ["Away from home, through: \($0.relayURL.host ?? $0.relayURL.absoluteString)"] } ?? []))
        case .relay(let r):
            return PairingConfirmation(title: "Pair with this assistant?",
                                       details: ["Assistant ID: \(Self.short(r.aid))", "Through: \(r.relayURL.host ?? r.relayURL.absoluteString)",
                                                 "From a pairing code"])
        }
    }

    private static func short(_ id: String) -> String { id.count > 12 ? "\(id.prefix(12))…" : id }

    /// A direct link with a ts.net address (reaching it may need Tailscale).
    public var reachesTailnet: Bool {
        if case .direct(let p) = self { return p.addresses.contains { $0.contains(".ts.net") } }
        return false
    }

    /// The link carries the relay route (a relay link, or a direct one with the relay half): the device can
    /// reach its assistant away from home once paired.
    public var carriesRelayRoute: Bool {
        switch self {
        case .relay: true
        case .direct(let p): p.relay != nil
        }
    }

    /// The assistant the link's relay route reaches (its aid), when it carries one.
    public var aid: String? {
        switch self {
        case .relay(let r): r.aid
        case .direct(let p): p.relay?.aid
        }
    }

    /// The relay the link names, when it carries the relay route.
    public var relayURL: URL? {
        switch self {
        case .relay(let r): r.relayURL
        case .direct(let p): p.relay?.relayURL
        }
    }

    /// Who the link pairs with, as the progress steps name it (a relay link doesn't say).
    public var assistantName: String? {
        if case .direct(let p) = self { return p.name }
        return nil
    }

    /// When the link's relay ticket runs out (its `exp`, read, not checked); nil without one.
    public var ticketExpiry: Date? {
        let r: RelayPairingLink? = switch self {
        case .relay(let r): r
        case .direct(let p): p.relay
        }
        guard let r else { return nil }
        let jws = switch r.admission { case .ticket(let t): t }
        let parts = jws.split(separator: ".", omittingEmptySubsequences: false)
        guard parts.count == 3, let payload = Data(base64URL: String(parts[1])),
              let claims = try? JSONDecoder().decode(Claims.self, from: payload), case .number(let exp)? = claims["exp"]
        else { return nil }
        return Date(timeIntervalSince1970: exp)
    }
}

/// Where pairing has got to (UX 12), for the steps the apps show while it runs.
public enum PairingStep: Int, Comparable, CaseIterable, Sendable {
    /// Trying the assistant's addresses, or the relay.
    case reaching
    /// It answered: checking it's the assistant the code names (its certificate, or its signed key).
    case verifying
    /// Exchanging the code for this device's credentials.
    case pairing

    public static func < (a: PairingStep, b: PairingStep) -> Bool { a.rawValue < b.rawValue }
}

public struct PairingProgress: Equatable, Sendable {
    public var step: PairingStep
    /// Going through the KrewBot relay rather than straight to the assistant.
    public var viaRelay: Bool
    public init(_ step: PairingStep, viaRelay: Bool) {
        self.step = step
        self.viaRelay = viaRelay
    }
}

public typealias PairingProgressHandler = @Sendable (PairingProgress) -> Void

/// The question an opened pairing link asks first.
public struct PairingConfirmation: Equatable, Sendable {
    public var title: String
    public var details: [String]
}

public struct PairingPayload: Codable, Equatable, Sendable {
    public var v: Int
    public var serverId: String
    public var name: String
    public var addresses: [String]
    public var fingerprint: String
    public var code: String
    /// The relay route in the same link (a server with a relay: both routes), when it has one. Not in `d`.
    public var relay: RelayPairingLink?

    private enum CodingKeys: String, CodingKey { case v, serverId, name, addresses, fingerprint, code }

    /// Parse `krewbot://pair?d=<base64url JSON>`, with the relay's query alongside when there is one.
    public init(link: String) throws {
        let trimmed = link.trimmingCharacters(in: .whitespacesAndNewlines)
        guard let comps = URLComponents(string: trimmed),
              comps.scheme == "krewbot", comps.host == "pair",
              let d = comps.queryItems?.first(where: { $0.name == "d" })?.value,
              let data = Data(base64URL: d)
        else { throw PairingError.notAPairingLink }
        self = try JSONDecoder().decode(PairingPayload.self, from: data)
        // A relay half that doesn't parse (or names another key) is left out: the direct route still pairs.
        if comps.queryItems?.contains(where: { $0.name == "a" }) == true { relay = try? RelayPairingLink(link: trimmed) }
    }
}

public enum PairingError: Error, LocalizedError, Equatable {
    case notAPairingLink
    case rejected(String)
    case unreachable
    /// A code with only the server's Tailscale name (no relay route) that this device couldn't reach: its
    /// Tailscale is off or on another account (no code works on the home network only, 2026-11-21).
    case tailnetUnreachable(name: String, onIPhone: Bool)
    /// The code expired, or was used already (UX 11): said with what to do next.
    case codeSpent
    /// The QR code ran out while the person signed in (design §4): scan it again.
    case scanAgain
    /// A hosted assistant's link, and the relay won't take this device (banned, or no App Attest): there's
    /// no home network to fall back on (design §4).
    case notUsableHere

    /// Couldn't reach the server (worth trying again: it may be starting, or the network coming back).
    public var isUnreachable: Bool {
        switch self {
        case .unreachable, .tailnetUnreachable: true
        default: false
        }
    }

    /// A key proof that didn't check out (the relay's or the server's `bad_proof`).
    public static let checkClock = "Check this device's date and time is set automatically, then try again."

    public var errorDescription: String? {
        switch self {
        case .notAPairingLink: return "That isn't a KrewBot code."
        case .rejected(let m): return m
        case .unreachable: return "Couldn't reach your assistant directly. Join the same network as it and try again."
        case .tailnetUnreachable(let name, let onIPhone):
            return "Couldn't reach \(name). Turn on Tailscale on this \(onIPhone ? "iPhone" : "Mac"), signed in to the same account, and try again."
        case .scanAgain: return "Scan the code again."
        case .notUsableHere: return AttestError.notUsableHere
        case .codeSpent:
            return "This code expired or was already used. Show a new one (on your Mac: Devices → Add device; on a server: krewbot pair) and scan it again."
        }
    }
}

/// What a paired device remembers about its server.
public struct ServerCredentials: Codable, Equatable, Sendable {
    public var serverId: String
    public var name: String
    public var token: String
    public var addresses: [String]
    public var fingerprint: String
    /// This device's id on the server (known after pairing; the host Mac learns it from the device list).
    public var deviceId: String?
    /// The relay route (design §4): where, the assistant's pinned key, and this device's pass. A device paired
    /// through the relay has only this (no token or addresses); absent on records from before the relay.
    public var relay: RelayCredentials?
    /// The server moved (design §17) and this device had no relay route to follow it: it says so until it's
    /// paired again (B8, UX 4).
    public var moved: Bool?
    /// The assistant was deleted with its KrewBot account (the cloud's D91): it says so until it's forgotten.
    public var deleted: Bool?

    public init(serverId: String, name: String, token: String, addresses: [String], fingerprint: String, deviceId: String? = nil,
                relay: RelayCredentials? = nil) {
        self.serverId = serverId
        self.name = name
        self.token = token
        self.addresses = addresses
        self.fingerprint = fingerprint
        self.deviceId = deviceId
        self.relay = relay
    }

    /// The same device on the same server (addresses may have changed): no need to reconnect.
    public func sameDevice(as other: ServerCredentials) -> Bool {
        serverId == other.serverId && token == other.token && relay?.pass == other.relay?.pass
    }

    /// The Mac's own assistant (Host mode), reached on this Mac's loopback.
    public var isThisMac: Bool { addresses.contains { $0.hasPrefix("ws://127.0.0.1") } }
    /// The id a notification names this assistant by: the relay's aid when it has a route (what signed alerts carry),
    /// else its server id.
    public var assistantId: String { relay?.aid ?? serverId }
    /// Whether `id` (an aid or a server id, from a notification) is this assistant.
    public func isAssistant(_ id: String) -> Bool { id == serverId || id == relay?.aid }

    /// Reached only through the relay: there's no token for a direct connection.
    public var relayOnly: Bool { token.isEmpty && relay != nil }
    /// One of its addresses is on a tailnet (ts.net): Connect mode's built-in Tailscale is needed to reach it there.
    public var reachesTailnet: Bool { addresses.contains { URL(string: $0)?.host?.hasSuffix(".ts.net") ?? false } }

    /// Endpoints to try, LAN first (pinned certificate), then Tailscale (system trust). None without a token.
    public var endpoints: [Endpoint] {
        guard !token.isEmpty else { return [] }
        return addresses.compactMap { URL(string: $0) }.filter(Endpoint.usable).map { url in
            let isTailnet = url.host?.hasSuffix(".ts.net") ?? false
            let isPlain = url.scheme == "ws" || url.scheme == "http" // this device itself (`usable`)
            return Endpoint(url: url, token: token, pinnedFingerprint: isTailnet || isPlain ? nil : fingerprint)
        }
    }
}

extension Endpoint {
    /// Encrypted (TLS, pinned to the pairing's certificate off the tailnet), or this device itself. A plain ws:// or
    /// http:// address elsewhere would carry the code and the token in the clear, unpinned: servers advertise only
    /// wss://, so only a hand-made link has one. A tailnet name (ts.net) is reached only inside Tailscale's encrypted
    /// tunnel (Connect mode's built-in Tailscale, or the phone's).
    static func usable(_ url: URL) -> Bool {
        switch url.scheme?.lowercased() {
        case "wss", "https": return true
        case "ws", "http":
            let host = (url.host ?? "").lowercased()
            return isLoopback(host) || host.hasSuffix(".ts.net")
        default: return false
        }
    }

    /// 127.0.0.0/8, ::1 or localhost.
    static func isLoopback(_ host: String) -> Bool {
        if ["localhost", "::1", "[::1]"].contains(host) { return true }
        let octets = host.split(separator: ".", omittingEmptySubsequences: false)
        return octets.count == 4 && octets[0] == "127" && octets.allSatisfy { UInt8($0) != nil }
    }
}

public enum Pairing {
    /// After signing in for the monthly limit, pairing again with the same link: a spent QR code means "scan it again".
    public static func afterSignIn(_ error: Error) -> Error {
        if case PairingError.codeSpent = error { return PairingError.scanAgain }
        return error
    }

    /// A code pairing's Apple proof (D195, D196): a hosted assistant's invite is redeemed signed in with Apple, its token
    /// for this device's key made for that assistant (ASSISTANT_NONCE, D239). Only a token still fresh: no Apple sheet
    /// for a code that may not need it (a self-hosted assistant ignores it, D193); a hosted one answers `sign_in_needed`
    /// and the app asks then.
    @MainActor public static func inviteGrant(_ account: KrewBotAccount = .shared, aid: String?) -> AccountProof? {
        guard account.signedIn, let aid, let token = account.freshJoinToken(aid: aid) else { return nil }
        return AccountProof(apple: token, chain: [])
    }

    /// Pairs with the server or assistant in a link of either kind. `progress` hears each step (from any
    /// thread); cancelling the task stops it. `grant`: this device's Apple sign-in, which a hosted assistant's invite
    /// needs (`inviteGrant`, D196).
    public static func pair(_ link: PairingLink, deviceName: String, platform: Platform, relayClient: RelayClient? = nil,
                            grant: AccountProof? = nil, progress: PairingProgressHandler? = nil) async throws -> ServerCredentials {
        switch link {
        case .direct(let payload):
            try await pair(payload, deviceName: deviceName, platform: platform,
                           identity: payload.relay == nil ? nil : try? DeviceIdentity.load(), relayClient: relayClient, grant: grant, progress: progress)
        case .relay(let link):
            try await pair(link, hello: RelayHello(name: deviceName, platform: platform, grant: grant),
                           client: relayClient ?? RelayClient(identity: DeviceIdentity.load()), progress: progress)
        }
    }

    /// Relay refusals that, while pairing with a ticket, mean it's spent or out of date.
    static let spentCodes: Set<String> = ["bad_pass", "bad_secret", "expired", "rejected"]

    /// How long pairing keeps asking while the relay answers `asleep`, and the pause between asks.
    public static let wakingBudget: TimeInterval = 90
    public static let wakingPause: TimeInterval = 2

    /// `op` again while the relay answers `asleep` (its wake hold, 15 s, ended before the assistant came up: a hosted
    /// assistant's first boot on a new host took longer on staging), until `budget` is spent; as the session's relay
    /// watch does, so the person never sees it. The monthly limit and every other refusal are answered at once.
    public static func whileWaking<T>(budget: TimeInterval = wakingBudget, pause: TimeInterval = wakingPause,
                                      _ op: () async throws -> T) async throws -> T {
        let end = Date().addingTimeInterval(budget)
        while true {
            do { return try await op() } catch RelayError.refused("asleep") where Date().addingTimeInterval(pause) < end {
                try await Task.sleep(nanoseconds: UInt64(pause * 1_000_000_000))
            }
        }
    }

    /// Pairs through the relay (a QR ticket), then asks the assistant who it is.
    public static func pair(_ link: RelayPairingLink, hello: RelayHello, client: RelayClient, timeout: TimeInterval = 30,
                            progress: PairingProgressHandler? = nil) async throws -> ServerCredentials {
        progress?(PairingProgress(.reaching, viaRelay: true))
        let relay: RelayCredentials, conn: Connection
        do {
            (relay, conn) = try await whileWaking { try await client.pair(link, hello: hello, timeout: timeout, progress: progress) }
        } catch RelayError.refused(let code) where spentCodes.contains(code) {
            throw PairingError.codeSpent
        } catch RelayError.refused(let code) where AttestError.homeOnlyCodes.contains(code) && link.gatewayURL != nil {
            if code == AttestError.selfBuilt.code { throw PairingError.rejected(AttestError.selfBuiltHosted) }
            throw PairingError.notUsableHere
        }
        defer { conn.close() }
        let info = try await conn.serverInfo()
        return ServerCredentials(serverId: info.serverId, name: info.assistantName, token: "", addresses: [], fingerprint: "",
                                 deviceId: relay.deviceId, relay: relay)
    }

    /// Try each address in the payload until one accepts the code. With the relay route in the link and this
    /// device's relay `identity`, the device sends its key and keeps the pass it gets back (both routes); if no
    /// address answers, it pairs through the relay with the link's ticket instead (that route only).
    public static func pair(_ payload: PairingPayload, deviceName: String, platform: Platform,
                            identity: DeviceIdentity? = nil, relayClient: RelayClient? = nil, grant: AccountProof? = nil,
                            progress: PairingProgressHandler? = nil) async throws -> ServerCredentials {
        var lastError: Error = PairingError.unreachable
        let link = identity == nil ? nil : payload.relay
        for address in payload.addresses {
            guard let url = URL(string: address), Endpoint.usable(url) else { continue }
            try Task.checkCancellation()
            progress?(PairingProgress(.reaching, viaRelay: false))
            let isTailnet = url.host?.hasSuffix(".ts.net") ?? false
            let endpoint = Endpoint(url: url, token: "", pinnedFingerprint: isTailnet ? nil : payload.fingerprint)
            do {
                // The key goes with a proof that this device holds it, for this assistant and this code (C1).
                let key = link.flatMap { l in identity.flatMap { i in
                    (try? i.proof(aid: l.aid, nonce: KeyProofNonce.pair(code: payload.code))).map { (i.signer.publicJWK, $0) }
                } }
                let ok = try await exchange(code: payload.code, at: endpoint, deviceName: deviceName, platform: platform,
                                            serverId: payload.serverId, deviceKey: key?.0, proof: key?.1, progress: progress)
                progress?(PairingProgress(.pairing, viaRelay: false))
                return ServerCredentials(serverId: payload.serverId, name: payload.name, token: ok.token, addresses: payload.addresses,
                                         fingerprint: payload.fingerprint, deviceId: ok.device.id,
                                         relay: link.flatMap { relayRoute(ok, link: $0) })
            } catch let e as PairingError {
                switch e {
                case .rejected, .codeSpent: throw e // the code is spent or wrong: other addresses won't help
                default: lastError = e
                }
            } catch {
                try Task.checkCancellation() // a cancelled request isn't an unreachable address
                lastError = PairingError.unreachable
            }
        }
        try Task.checkCancellation()
        if let link, let identity {
            return try await pair(link, hello: RelayHello(name: deviceName, platform: platform, grant: grant),
                                  client: relayClient ?? RelayClient(identity: identity), progress: progress)
        }
        if case PairingError.unreachable = lastError, payload.addresses.contains(where: { URL(string: $0)?.host?.hasSuffix(".ts.net") == true }) {
            throw PairingError.tailnetUnreachable(name: payload.name, onIPhone: platform == .iphone)
        }
        throw lastError
    }

    /// The relay route from a direct pairing, pinned to the link: the assistant must be the one the QR names.
    static func relayRoute(_ ok: PairResponse, link: RelayPairingLink) -> RelayCredentials? {
        guard let r = ok.relay, r.aid == link.aid, r.key == link.assistantKey else { return nil }
        return RelayCredentials(relayURL: link.relayURL, aid: link.aid, assistantKey: link.assistantKey, pass: r.pass, deviceId: ok.device.id)
    }

    static func exchange(code: String, at endpoint: Endpoint, deviceName: String, platform: Platform, serverId: String,
                         deviceKey: PublicJWK? = nil, proof: String? = nil, progress: PairingProgressHandler? = nil) async throws -> PairResponse {
        var request = URLRequest(url: endpoint.httpBase.appendingPathComponent("pair"))
        request.httpMethod = "POST"
        request.timeoutInterval = 8
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.httpBody = try JSONEncoder().encode(PairRequest(code: code, name: deviceName, platform: platform, deviceKey: deviceKey, proof: proof))
        let session = URLSession(configuration: endpoint.configure(.ephemeral), delegate: PinningDelegate(fingerprint: endpoint.pinnedFingerprint), delegateQueue: nil)
        defer { session.finishTasksAndInvalidate() }
        let (data, response) = try await session.data(for: request)
        let status = (response as? HTTPURLResponse)?.statusCode ?? 0
        // It answered, over the pinned certificate: now whether it's the server the code names.
        progress?(PairingProgress(.verifying, viaRelay: false))
        if status == 200, let ok = try? JSONDecoder().decode(PairResponse.self, from: data) {
            guard ok.serverId == serverId else { throw PairingError.rejected("This server isn't the one in the QR code.") }
            return ok
        }
        // The code is spent or out of date (the server says 403): say what to do, not its words.
        if status == 403 { throw PairingError.codeSpent }
        let said = (try? JSONDecoder().decode(HttpError.self, from: data))?.error
        // The key's proof didn't check out: almost always this device's clock (S2).
        if status == 400, said == "bad_proof" { throw PairingError.rejected(PairingError.checkClock) }
        throw PairingError.rejected(said ?? "Pairing didn't work. Try again with a new code.")
    }
}

extension Data {
    init?(base64URL s: String) {
        var b = s.replacingOccurrences(of: "-", with: "+").replacingOccurrences(of: "_", with: "/")
        while b.count % 4 != 0 { b += "=" }
        self.init(base64Encoded: b)
    }
}
