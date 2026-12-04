// The KrewBot integration suite's device flows (localmuse-development integration/, D100, D103): the apps' shared
// code (LocalMuseCore) plays the person's iPhone and Mac against a whole environment (relay, cloud, KrewBot servers)
// the suite's runner started, local or staging. The runner sets IT_* variables; without them every test skips, so
// a plain `swift test` is unaffected:
//   IT_CONTROL_URL   the runner's control (integration/src/control.ts): self-hosted servers, hosted assistants,
//                    relay lookups and bans, the relay's emailed codes
//   IT_RELAY_URL     the relay
//   IT_APPLE_URL, IT_APPLE_TOKEN   the relay's Apple stand-in (D102: `POST <url>/apple-stand-in/<what>`) and its
//                    captured pushes (D114: `GET <url>/test/push?token=`)
import XCTest
@testable import LocalMuseCore

enum Suite {
    static let env = ProcessInfo.processInfo.environment

    /// The run's environment, or a skip when the suite's runner didn't start this test.
    static func require() throws -> (control: URL, relay: URL, apple: URL, appleToken: String) {
        guard let c = env["IT_CONTROL_URL"].flatMap(URL.init(string:)), let r = env["IT_RELAY_URL"].flatMap(URL.init(string:)),
              let a = env["IT_APPLE_URL"].flatMap(URL.init(string:)) else {
            throw XCTSkip("run by the integration suite (localmuse-development integration: bun run it)")
        }
        return (c, r, a, env["IT_APPLE_TOKEN"] ?? "")
    }

    /// A skip unless the run's relay enforces the device cap (IT_DEVICE_CAP=on): it's paused on staging and in
    /// production (cloud D132), where nothing is refused for it.
    static func requireDeviceCap() throws {
        _ = try require()
        guard env["IT_DEVICE_CAP"] == "on" else { throw XCTSkip("the relay's device cap is paused here (D132)") }
    }

    /// One control command: its JSON answer, or its error thrown.
    static func ask(_ cmd: String, _ args: [String: JSONValue] = [:]) async throws -> [String: JSONValue] {
        let (control, _, _, _) = try require()
        var req = URLRequest(url: control.appendingPathComponent(cmd))
        req.httpMethod = "POST"
        req.httpBody = try JSONEncoder().encode(args)
        req.timeoutInterval = 300
        let (data, response) = try await URLSession.shared.data(for: req)
        let body = try JSONDecoder().decode([String: JSONValue].self, from: data)
        if (response as? HTTPURLResponse)?.statusCode != 200 {
            throw NSError(domain: "Suite", code: 1, userInfo: [NSLocalizedDescriptionKey: "\(cmd): \(body["error"]?.string ?? "\(body)")"])
        }
        return body
    }

    static func text(_ o: [String: JSONValue], _ key: String) throws -> String {
        guard let s = o[key]?.string else { throw NSError(domain: "Suite", code: 2, userInfo: [NSLocalizedDescriptionKey: "no \(key) in \(o)"]) }
        return s
    }

    /// Waits (up to `timeout` s) for `done`.
    @MainActor
    static func wait(_ what: String, timeout: Double = 30, _ done: @MainActor () async -> Bool) async throws {
        let deadline = Date().addingTimeInterval(timeout)
        while !(await done()) {
            if Date() > deadline { throw NSError(domain: "Suite", code: 3, userInfo: [NSLocalizedDescriptionKey: "timed out waiting for \(what)"]) }
            try await Task.sleep(nanoseconds: 100_000_000)
        }
    }

    /// What the relay would have pushed to APNs token `token`, newest first (D114: `GET /test/push` on the Apple
    /// stand-in's origin, the staging relay's capture; the local relay answers the same).
    static func pushes(token: String) async throws -> [[String: JSONValue]] {
        let (_, _, apple, appleToken) = try require()
        var url = URLComponents(url: apple.appendingPathComponent("test/push"), resolvingAgainstBaseURL: false)!
        url.queryItems = [URLQueryItem(name: "token", value: token)]
        var req = URLRequest(url: url.url!)
        req.setValue("Bearer \(appleToken)", forHTTPHeaderField: "Authorization")
        let (data, response) = try await URLSession.shared.data(for: req)
        guard (response as? HTTPURLResponse)?.statusCode == 200 else {
            throw NSError(domain: "Suite", code: 4, userInfo: [NSLocalizedDescriptionKey: "test/push: \(String(decoding: data, as: UTF8.self))"])
        }
        guard case .array(let list)? = try JSONDecoder().decode([String: JSONValue].self, from: data)["push"] else { return [] }
        return list.compactMap { if case .object(let o) = $0 { o } else { nil } }
    }

    /// The claims of a JWS (what it says; the relay checks the signature).
    static func claims(_ jws: String) throws -> [String: JSONValue] {
        let parts = jws.split(separator: ".")
        let payload = try XCTUnwrap(parts.count == 3 ? Data(base64URL: String(parts[1])) : nil)
        return try JSONDecoder().decode([String: JSONValue].self, from: payload)
    }

    /// As away from home: the direct address doesn't answer, so the session goes through the relay. Not
    /// ws://127.0.0.1: that's the Mac's own connection to the server it runs (`thisDeviceIsHost`).
    static func away(_ creds: ServerCredentials) -> ServerCredentials {
        var c = creds
        c.addresses = ["ws://localhost:9"]
        return c
    }
}

/// Apple's App Attest and DeviceCheck for one device (`device`, the stand-in's hardware name), played by the relay's
/// Apple stand-in on both targets (localmuse-relay README "Staging relay"; the local target's relay answers the same).
final class StagingAppleAttestation: AppleAttestation, @unchecked Sendable {
    let base: URL
    let token: String
    let device: String
    let kind: AttestKind
    private let lock = NSLock()
    private var counts = (tokens: 0, attestations: 0, assertions: 0)

    init(base: URL, token: String, device: String, kind: AttestKind) {
        self.base = base
        self.token = token
        self.device = device
        self.kind = kind
    }

    var isSupported: Bool { true }
    var tokens: Int { lock.withLock { counts.tokens } }
    var attestations: Int { lock.withLock { counts.attestations } }
    var assertions: Int { lock.withLock { counts.assertions } }

    func call(_ what: String, _ body: [String: String]) async throws -> [String: JSONValue] {
        var req = URLRequest(url: base.appendingPathComponent("apple-stand-in/\(what)"))
        req.httpMethod = "POST"
        req.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        req.httpBody = try JSONEncoder().encode(body)
        let (data, response) = try await URLSession.shared.data(for: req)
        guard (response as? HTTPURLResponse)?.statusCode == 200 else {
            throw AttestError.refused("the Apple stand-in refused \(what): \(String(decoding: data, as: UTF8.self))")
        }
        return try JSONDecoder().decode([String: JSONValue].self, from: data)
    }

    func bytes(_ o: [String: JSONValue], _ key: String) throws -> Data {
        guard let s = o[key]?.string, let d = Data(base64Encoded: s) else { throw AttestError.refused("no \(key) from the Apple stand-in") }
        return d
    }

    func deviceCheckToken() async throws -> Data {
        lock.withLock { counts.tokens += 1 }
        return try bytes(await call("devicecheck/token", ["device": device]), "token")
    }

    func generateKey() async throws -> String {
        guard let id = try await call("appattest/key", [:])["keyId"]?.string else { throw AttestError.refused("no keyId") }
        return id
    }

    func attestKey(_ keyId: String, clientDataHash: Data) async throws -> Data {
        lock.withLock { counts.attestations += 1 }
        return try bytes(await call("appattest/attest", ["keyId": keyId, "clientDataHash": clientDataHash.base64EncodedString()]), "attestation")
    }

    func assertion(_ keyId: String, clientDataHash: Data) async throws -> Data {
        lock.withLock { counts.assertions += 1 }
        return try bytes(await call("appattest/assert", ["keyId": keyId, "clientDataHash": clientDataHash.base64EncodedString()]), "assertion")
    }

    /// Apple's two bits for this device (nil: never written).
    func bits() async throws -> [String: JSONValue]? {
        guard case .object(let b)? = try await call("devicecheck/bits", ["device": device])["bits"] else { return nil }
        return b
    }
}

/// The Keychain, in memory.
final class MemoryAttestStore: AttestStore, @unchecked Sendable {
    private let lock = NSLock()
    private var all: [String: StoredAttest] = [:]
    var value: [String: StoredAttest] {
        get { lock.withLock { all } }
        set { lock.withLock { all = newValue } }
    }
    func load() -> [String: StoredAttest] { value }
    func save(_ all: [String: StoredAttest]) { value = all }
}

/// One app install on hardware `device`: its device key, its Apple, its Keychain, the relay client the app makes.
struct Install {
    let identity: DeviceIdentity
    let apple: StagingAppleAttestation
    let store: MemoryAttestStore
    let attestation: DeviceAttestation
    let client: RelayClient

    init(_ device: String, kind: AttestKind = .appAttest) throws {
        let (_, _, apple, token) = try Suite.require()
        identity = try DeviceIdentity.ephemeral()
        self.apple = StagingAppleAttestation(base: apple, token: token, device: device, kind: kind)
        store = MemoryAttestStore()
        // The test build isn't the published one: attest with this environment's relay anyway.
        attestation = DeviceAttestation(identity: identity, apple: self.apple, store: store, allowed: { _ in true })
        client = RelayClient(identity: identity, attestation: attestation)
    }

    /// Another DeviceAttestation and RelayClient over the same Keychain, as a screen makes its own (AwayFromHomeStep).
    func sameKeychain() -> (DeviceAttestation, RelayClient) {
        let a = DeviceAttestation(identity: identity, apple: apple, store: store, allowed: { _ in true })
        return (a, RelayClient(identity: identity, attestation: a))
    }

    @MainActor
    /// `cache`, `drafts`: the app's offline cache folder and its UserDefaults (what a relaunch reads back).
    func session(_ creds: ServerCredentials, platform: Platform = .iphone, cache: URL? = nil, drafts: UserDefaults? = nil) -> Session {
        let s = Session(credentials: creds, cacheDirectory: cache, draftStore: drafts)
        s.relayClient = client
        s.relayHello = RelayHello(name: "Suite device", platform: platform)
        return s
    }
}

/// Another install's first new identity this month on `device`: the next one there is past the monthly limit.
func useUpTheMonth(_ device: String) async throws {
    let (_, relay, _, _) = try Suite.require()
    try await Install(device).attestation.attest(relay: relay)
}

/// A run-unique hardware name.
func hardware(_ what: String) -> String { "it-\(what)-\(UUID().uuidString.prefix(8).lowercased())" }

/// A watch through the relay, up to 10 s.
func watch(_ client: RelayClient, _ creds: RelayCredentials) async -> RelayWatchEnd {
    await withTaskGroup(of: RelayWatchEnd.self) { group in
        group.addTask { await client.watch(creds) }
        group.addTask {
            try? await Task.sleep(nanoseconds: 10_000_000_000)
            return .dropped("timed out")
        }
        let first = await group.next()!
        group.cancelAll()
        return first
    }
}

/// The hosted assistant's Apple ID on `install` (control `hosted/appleToken {id, nonce}`: the environment's stand-in
/// Apple), signed in to the environment's accounts service as the app does it (D156).
@MainActor
func signInHosted(_ hosted: [String: JSONValue], _ install: Install, keychain: String = "it-account-\(UUID().uuidString)") async throws -> KrewBotAccount {
    guard let accounts = Suite.env["IT_ACCOUNTS_URL"].flatMap(URL.init(string:)), !accounts.absoluteString.isEmpty else {
        throw XCTSkip("this target has no accounts service")
    }
    let id = hosted["id"]!, sub = hosted["sub"]?.string ?? ""
    let a = KrewBotAccount(service: AccountService(base: accounts), keychainAccount: keychain, allowsCloud: { _ in true },
                           apple: { nonce in
                               let token = try Suite.text(await Suite.ask("hosted/appleToken", ["id": id, "nonce": .string(nonce)]), "identityToken")
                               return AppleCredential(identityToken: token, authorizationCode: "suite-code", user: sub) // the accounts service refuses an empty one
                           }, identity: { install.identity })
    try await a.signIn()
    return a
}

/// Joins the hosted assistant from `install` as AccountJoin does (spec §5): an lm-join on the relay connect and, in
/// the hello, the Apple token and this device's chain; past the relay's monthly limit, the account's voucher (D115).
/// The account's first device is its root (chain []); a later
/// one asks for approval, which `approver` (an approved device on the account) allows on its card (D172).
@MainActor
func joinHosted(_ hosted: [String: JSONValue], _ install: Install, name: String, platform: Platform,
                approver: KrewBotAccount? = nil) async throws -> (ServerCredentials, KrewBotAccount) {
    let account = try await signInHosted(hosted, install)
    if !account.approved {
        let approver = try XCTUnwrap(approver, "a second device needs an approved one to allow it")
        let asking = Task { try await account.askForApproval() }
        try await Suite.wait("the approval card on the approved device", timeout: 30) {
            try? await approver.refresh()
            return approver.status?.approvals.contains { $0.did == install.identity.did } == true
        }
        let card = try XCTUnwrap(approver.status?.approvals.first { $0.did == install.identity.did })
        try await approver.answer(card, allow: true)
        try await asking.value
    }
    let aid = hosted["aid"]?.string ?? ""
    let a = try XCTUnwrap(account.status?.assistants.first { $0.aid == aid }, "the hosted assistant on the account")
    let creds = try await AccountJoin.relayJoin(relayURL: XCTUnwrap(URL(string: a.relayUrl)), aid: aid, key: a.publicJwk,
                                                oh: XCTUnwrap(account.accountHash),
                                                proof: AccountProof(apple: account.joinToken(aid: aid), chain: account.chain),
                                                hello: RelayHello(name: name, platform: platform), tok: account.tokenId, client: install.client,
                                                voucher: { did in try await account.voucher(did: did) })
    // As AccountJoin keeps it: the gateway from the account's status (D185), for vouchers later by the pass.
    var kept = creds
    kept.relay?.gatewayURL = a.gatewayUrl.flatMap(URL.init(string:)).flatMap(RelayPairingLink.gatewayURL)
    return (kept, account)
}
