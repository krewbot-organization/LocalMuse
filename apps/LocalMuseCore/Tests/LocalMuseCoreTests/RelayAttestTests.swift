// Device attestation end to end (design §4, localmuse-relay PROTOCOL.md "Device attestation"): a real relay that
// attests devices (ATTEST=required) and a real server that joined it by DeviceCheck
// (serve-for-relay-clients.ts --attest), with Apple's side played by the relay's own stand-ins: its fake
// DeviceCheck and its App Attest test CA, reached from here through HarnessApple. So what goes over the wire is
// what the apps send: the DeviceCheck token and App Attest key ID, attestation and assertions in base64, the
// lm-attest, and the fields a connect and a watch carry. Through Session, as the apps run it: attesting right
// after pairing at home, the account's voucher past the monthly limit (D115, from the cloud run locally), a hosted
// assistant's real gateway vouching for its customer's devices, and home only when banned or unsupported. Skipped
// without bun or the localmuse-relay checkout (RELAY_DIR); the account and hosted ones without a checkout of the cloud
// (CLOUD_DIR).
import XCTest
@testable import LocalMuseCore

/// Apple's App Attest and DeviceCheck for one device (`hw`), answered by the harness's stand-ins.
final class HarnessApple: AppleAttestation, @unchecked Sendable {
    let server: RelayServer
    let kind: AttestKind
    let hw: String
    private let lock = NSLock()
    private var supported = true
    private var published = true
    private var counts = (tokens: 0, attestations: 0, assertions: 0)

    init(_ server: RelayServer, kind: AttestKind, hw: String) {
        self.server = server
        self.kind = kind
        self.hw = hw
    }

    var isSupported: Bool {
        get { lock.withLock { supported } }
        set { lock.withLock { supported = newValue } }
    }
    var isPublishedBuild: Bool {
        get { lock.withLock { published } }
        set { lock.withLock { published = newValue } }
    }
    /// DeviceCheck tokens made, keys attested, assertions signed.
    var tokens: Int { lock.withLock { counts.tokens } }
    var attestations: Int { lock.withLock { counts.attestations } }
    var assertions: Int { lock.withLock { counts.assertions } }

    func deviceCheckToken() async throws -> Data {
        lock.withLock { counts.tokens += 1 }
        return try Self.bytes(await server.ask("dcToken", ["hw": hw]), "token")
    }

    func generateKey() async throws -> String {
        try Self.text(await server.ask("aaKey"), "keyId")
    }

    func attestKey(_ keyId: String, clientDataHash: Data) async throws -> Data {
        lock.withLock { counts.attestations += 1 }
        return try Self.bytes(await server.ask("aaAttest", ["keyId": keyId, "hash": clientDataHash.base64EncodedString()]), "attestation")
    }

    func assertion(_ keyId: String, clientDataHash: Data) async throws -> Data {
        lock.withLock { counts.assertions += 1 }
        return try Self.bytes(await server.ask("aaAssert", ["keyId": keyId, "hash": clientDataHash.base64EncodedString()]), "assertion")
    }

    static func text(_ v: JSONValue, _ key: String) throws -> String {
        guard case .object(let o) = v, let s = o[key]?.string else { throw AttestError.refused("no \(key) in \(v)") }
        return s
    }

    static func bytes(_ v: JSONValue, _ key: String) throws -> Data {
        guard let d = Data(base64Encoded: try text(v, key)) else { throw AttestError.refused("\(key) isn't base64") }
        return d
    }
}

final class RelayAttestTests: XCTestCase {
    var server: RelayServer!

    override func setUp() async throws {
        server = try RelayServer(arguments: ["--attest"])
    }

    override func tearDown() async throws {
        server?.stop()
    }

    /// One app install on device `hw`: its device key, its Apple, its Keychain, and the relay client the app makes.
    struct Install {
        let identity: DeviceIdentity
        let apple: HarnessApple
        let store: DeviceAttestationTests.MemoryStore
        let attestation: DeviceAttestation
        let client: RelayClient

        /// Another DeviceAttestation and RelayClient over the same Keychain, as a screen makes its own
        /// (AwayFromHomeStep): what one writes, the other must see.
        func sameKeychain() -> (DeviceAttestation, RelayClient) {
            let a = DeviceAttestation(identity: identity, apple: apple, store: store)
            return (a, RelayClient(identity: identity, attestation: a))
        }
    }

    func install(_ hw: String, kind: AttestKind = .appAttest) throws -> Install {
        let identity = try DeviceIdentity.ephemeral()
        let apple = HarnessApple(server, kind: kind, hw: hw)
        let store = DeviceAttestationTests.MemoryStore()
        let attestation = DeviceAttestation(identity: identity, apple: apple, store: store)
        return Install(identity: identity, apple: apple, store: store, attestation: attestation,
                       client: RelayClient(identity: identity, attestation: attestation))
    }

    var relayURL: URL { URL(string: server.info.relayUrl)! }

    /// A fresh pairing link with both routes (pairing spends every open code).
    func freshLink() async throws -> PairingPayload {
        guard case .direct(var home) = try PairingLink(link: try HarnessApple.text(await server.ask("link"), "link")) else {
            throw XCTSkip("not a direct link")
        }
        home.addresses = [server.info.lanUrl]
        return home
    }

    /// Paired on the home network (no relay involved), with the relay route.
    func pairAtHome(_ i: Install, name: String = "Swift iPhone", platform: Platform = .iphone) async throws -> ServerCredentials {
        let creds = try await Pairing.pair(try await freshLink(), deviceName: name, platform: platform, identity: i.identity)
        XCTAssertEqual(creds.relay?.aid, server.info.aid, "the server joined the relay by DeviceCheck: links carry the relay route")
        return creds
    }

    @MainActor
    func session(_ creds: ServerCredentials, _ i: Install, platform: Platform = .iphone) -> Session {
        let s = Session(credentials: creds)
        s.relayClient = i.client
        s.relayHello = RelayHello(name: "Swift device", platform: platform)
        return s
    }

    /// As away from home: the direct address doesn't answer, so the session goes through the relay.
    func away(_ creds: ServerCredentials) -> ServerCredentials {
        var c = creds
        c.addresses = ["ws://127.0.0.1:9"]
        return c
    }

    @MainActor
    func wait(_ what: String, timeout: Double = 30, _ done: @MainActor () async -> Bool) async throws {
        let deadline = Date().addingTimeInterval(timeout)
        while !(await done()) {
            if Date() > deadline { throw NSError(domain: "RelayAttestTests", code: 1, userInfo: [NSLocalizedDescriptionKey: "timed out waiting for \(what)"]) }
            try await Task.sleep(nanoseconds: 50_000_000)
        }
    }

    /// The claims of a JWS (the relay checks its signature; here only what it says).
    func claims(_ jws: String) throws -> [String: JSONValue] {
        let parts = jws.split(separator: ".")
        let payload = try XCTUnwrap(parts.count == 3 ? Data(base64URL: String(parts[1])) : nil)
        return try JSONDecoder().decode([String: JSONValue].self, from: payload)
    }

    /// Another install's first relay identity this month on device `hw`: the next one there is past the limit.
    func useUpTheMonth(_ hw: String) async throws {
        let first = try install(hw)
        try await first.attestation.attest(relay: relayURL)
    }

    // MARK: - attesting at pairing, connecting, renewing

    /// An iPhone paired at home attests right after, before it ever uses the relay: App Attest's attestation
    /// over "lm-attest:<challenge>:<did>" (with the relay's proof of work), the relay's lm-attest back. Away from
    /// home its connect carries the lm-attest and an assertion over the socket's nonce; renewing uses an
    /// assertion with the same key and isn't a new identity (in the same month, a new one would be refused).
    @MainActor
    func testAniPhoneAttestsRightAfterPairingAtHomeThenUsesTheRelayAndRenews() async throws {
        let phone = try install("phone-1")
        let creds = try await pairAtHome(phone)
        XCTAssertEqual(phone.apple.tokens, 0, "pairing at home asks Apple nothing")

        let s = session(creds, phone)
        s.start()
        defer { s.stop() }
        try await wait("connected") { s.state == .connected }
        try await wait("attested") { await phone.attestation.stored(relay: self.relayURL) != nil }
        XCTAssertFalse(s.connection?.isRelayed ?? true, "at home, directly")
        XCTAssertEqual(phone.apple.attestations, 1)
        XCTAssertEqual(phone.apple.assertions, 0, "no relay connect before the attestation")
        XCTAssertNil(s.relayNeedsSignIn)
        XCTAssertFalse(s.relayHomeOnly)
        let firstStored = await phone.attestation.stored(relay: relayURL)
        let first = try XCTUnwrap(firstStored)
        let c = try claims(first.attest)
        XCTAssertEqual(c["did"]?.string, phone.identity.did)
        XCTAssertEqual(c["kind"]?.string, "appattest")
        XCTAssertNotNil(c["key"], "the attested App Attest key, for the assertions")
        XCTAssertNotNil(first.keyId)
        XCTAssertEqual(first.exp, c["exp"]?.number)
        try await wait("Devices says ready") { s.devices.first { s.isThisDevice($0) }.map { s.awayFromHome($0) } == .ready }
        s.stop()

        // Away from home, through the relay as this device.
        let relayed = try await phone.client.connect(try XCTUnwrap(creds.relay), hello: RelayHello(name: "Swift iPhone", platform: .iphone))
        XCTAssertTrue(relayed.isRelayed)
        let info = try await relayed.serverInfo()
        XCTAssertEqual(info.serverId, creds.serverId)
        relayed.close()
        XCTAssertEqual(phone.apple.assertions, 1, "the connect's assertion")
        XCTAssertEqual(phone.apple.attestations, 1)

        // Renewing: an assertion by the same key, with the old lm-attest; not a new identity.
        let renewed = try await phone.attestation.attest(relay: relayURL)
        XCTAssertNotEqual(renewed.attest, first.attest)
        XCTAssertEqual(renewed.keyId, first.keyId)
        XCTAssertEqual(phone.apple.attestations, 1, "no new key")
        XCTAssertEqual(phone.apple.assertions, 2)
        let again = try await phone.client.connect(try XCTUnwrap(creds.relay), hello: RelayHello(name: "Swift iPhone", platform: .iphone))
        XCTAssertTrue(again.isRelayed)
        again.close()
        // The server's own Mac joined by DeviceCheck, and this iPhone made its one identity this month.
        guard case .object(let bits) = try await server.ask("dcBits", ["hw": "phone-1"]) else { return XCTFail("no bits") }
        XCTAssertEqual(bits["bit0"]?.bool, false)
        XCTAssertNotNil(bits["lastUpdate"]?.string)
    }

    /// A Mac (DeviceCheck: no App Attest) attests after pairing at home; its relay connect and its watch carry
    /// the lm-attest with no assertion. A device without one is refused (attest_required).
    @MainActor
    func testAMacAttestsByDeviceCheckAndItsConnectAndWatchCarryIt() async throws {
        let mac = try install("mac-1", kind: .deviceCheck)
        let creds = try await pairAtHome(mac, name: "Swift Mac", platform: .mac)
        let s = session(creds, mac, platform: .mac)
        s.start()
        defer { s.stop() }
        try await wait("attested") { await mac.attestation.stored(relay: self.relayURL) != nil }
        let macStored = await mac.attestation.stored(relay: relayURL)
        let stored = try XCTUnwrap(macStored)
        XCTAssertNil(stored.keyId)
        XCTAssertEqual(try claims(stored.attest)["kind"]?.string, "devicecheck")
        s.stop()

        let route = try XCTUnwrap(creds.relay)
        let conn = try await mac.client.connect(route, hello: RelayHello(name: "Swift Mac", platform: .mac))
        XCTAssertTrue(conn.isRelayed)
        conn.close()
        XCTAssertEqual(mac.apple.assertions, 0)
        let end = await watch(mac.client, route)
        XCTAssertEqual(end, .awake)

        // Without attestation (an app from before it): the relay serves nothing.
        let bare = RelayClient(identity: mac.identity, attestation: .some(nil))
        let refused = await watch(bare, route)
        XCTAssertEqual(refused, .refused("attest_required"))
        do {
            _ = try await bare.connect(route, hello: RelayHello(name: "Swift Mac", platform: .mac))
            XCTFail("connected unattested")
        } catch let e as RelayError { XCTAssertEqual(e, .refused("attest_required")) }
    }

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

    // MARK: - past the monthly limit

    /// The app reinstalled on the same iPhone (a new device key) is past the month's one new identity: at pairing
    /// on the home network, the session says to show the sign-in step; signed in with Apple, the account's voucher
    /// (D115) attests it on the step's own screen (its own DeviceAttestation, the same Keychain); then the relay
    /// route works.
    @MainActor
    func testPastTheMonthlyLimitAtPairingTheAccountsVoucherLetsTheDeviceIn() async throws {
        _ = try hosted()
        try await useUpTheMonth("phone-2")
        let phone = try install("phone-2")
        let creds = try await pairAtHome(phone)
        let s = session(creds, phone)
        s.start()
        defer { s.stop() }
        try await wait("the sign-in step") { s.relayNeedsSignIn != nil }
        XCTAssertEqual(s.relayNeedsSignIn, creds.relay?.relayURL)
        let none = await phone.attestation.stored(relay: relayURL)
        XCTAssertNil(none)
        // Devices says what to do (never "ready"), and nothing more is asked of Apple or the relay meanwhile.
        try await wait("Devices asks to sign in") { s.devices.first { s.isThisDevice($0) }.map { s.awayFromHome($0) } == .needsSignIn }
        let asked = (phone.apple.tokens, phone.apple.attestations)
        await s.attestWithRelayIfNeeded()
        XCTAssertEqual(phone.apple.tokens, asked.0)
        XCTAssertEqual(phone.apple.attestations, asked.1)

        try await confirmByAccount(phone)
        s.deviceConfirmed()
        XCTAssertNil(s.relayNeedsSignIn)
        let route = try XCTUnwrap(creds.relay)
        let conn = try await phone.client.connect(route, hello: RelayHello(name: "Swift iPhone", platform: .iphone))
        XCTAssertTrue(conn.isRelayed)
        conn.close()
    }

    /// Renewing at home too: a stored lm-attest near its end is renewed by the session on the home network (an
    /// assertion with the same key, not a new identity), so a device that stays home never lapses.
    @MainActor
    func testTheSessionRenewsAtHome() async throws {
        let phone = try install("phone-renew")
        try await phone.attestation.attest(relay: relayURL)
        let key = DeviceAttestation.key(relayURL)
        let before = try XCTUnwrap(phone.store.value[key])
        phone.store.value[key]?.exp = Date().timeIntervalSince1970 + 86_400 // a day left: due whatever the jitter
        let creds = try await pairAtHome(phone)
        let s = session(creds, phone)
        s.start()
        defer { s.stop() }
        try await wait("renewed at home") { phone.store.value[key]?.attest != before.attest }
        XCTAssertFalse(s.connection?.isRelayed ?? true)
        XCTAssertEqual(phone.apple.attestations, 1, "the same key")
        XCTAssertGreaterThanOrEqual(phone.apple.assertions, 1)
        XCTAssertGreaterThan(try XCTUnwrap(phone.store.value[key]?.exp), Date().timeIntervalSince1970 + 30 * 86_400)
    }

    /// A self-built iPhone app (design §4, "Self-built apps"): paired at home it works directly as ever, but it
    /// asks neither Apple nor the relay, and Devices says to use the person's own tailnet.
    @MainActor
    func testASelfBuiltAppWorksAtHomeAndPointsAtTheTailnet() async throws {
        let phone = try install("phone-self-built")
        phone.apple.isPublishedBuild = false
        let creds = try await pairAtHome(phone)
        let s = session(creds, phone)
        s.start()
        defer { s.stop() }
        try await wait("connected") { s.state == .connected }
        XCTAssertFalse(s.connection?.isRelayed ?? true)
        try await wait("home only") {
            s.relayHomeOnly && s.devices.first { s.isThisDevice($0) }.map { s.awayFromHome($0) } == .homeOnly
        }
        XCTAssertEqual(s.relayHomeOnlyReason, "self_built")
        XCTAssertEqual(s.homeOnlyMessage, AttestError.selfBuiltMessage)
        XCTAssertEqual(phone.apple.tokens + phone.apple.attestations + phone.apple.assertions, 0, "Apple isn't asked")
        let stored = await phone.attestation.stored(relay: relayURL)
        XCTAssertNil(stored)
        // Away from home the relay isn't tried either: the error says to use the tailnet.
        do {
            _ = try await phone.client.connect(try XCTUnwrap(creds.relay), hello: RelayHello(name: "Swift iPhone", platform: .iphone))
            XCTFail("a self-built app used the relay")
        } catch let e as RelayError { XCTAssertEqual(e, .refused("self_built")) }
    }

    /// Signed in with Apple to the harness's KrewBot account (the cloud's accounts service, its stand-in Apple), as
    /// `i`'s device key.
    @MainActor
    func signIn(_ i: Install) async throws -> KrewBotAccount {
        _ = try hosted()
        let accounts = try XCTUnwrap(server.info.accountsUrl.flatMap(URL.init(string:)), "the harness gives the accounts service")
        let sub = try XCTUnwrap(server.info.hostedSub)
        let keychain = "krewbot-account-test-\(UUID().uuidString)"
        addTeardownBlock { RelayKeychain.delete(account: keychain, service: KrewBotAccount.keychainService) }
        let server = self.server!
        let a = KrewBotAccount(service: AccountService(base: accounts), keychainAccount: keychain, allowsCloud: { _ in true },
                               apple: { nonce in
                                   let token = try HarnessApple.text(await server.ask("appleToken", ["nonce": nonce]), "token")
                                   return AppleCredential(identityToken: token, authorizationCode: "harness-code", user: sub)
                               }, identity: { i.identity })
        try await a.signIn()
        return a
    }

    /// What AwayFromHomeStep does: signed in with Apple, the account's voucher for this device (D115), then attest
    /// with it.
    @MainActor
    func confirmByAccount(_ i: Install) async throws {
        let account = try await signIn(i)
        let (_, client) = i.sameKeychain()
        let v = try await account.voucher(did: client.identity.did)
        try await client.attest(relayURL: relayURL, voucher: ["gateway": .string(v)])
    }

    /// Past the limit on a later relay connect (paired before attestation, now away from home): the session
    /// says to show the sign-in step and stops there; once the account's voucher is in, it connects through the relay.
    @MainActor
    func testPastTheMonthlyLimitOnALaterRelayConnectTheSessionAsksForTheSignInStep() async throws {
        _ = try hosted()
        try await useUpTheMonth("phone-3")
        let phone = try install("phone-3")
        let creds = try await pairAtHome(phone) // no session at home: never attested
        let s = session(away(creds), phone)
        s.start()
        defer { s.stop() }
        try await wait("the sign-in step") { s.relayNeedsSignIn != nil }
        XCTAssertNotEqual(s.state, .connected)
        XCTAssertEqual(s.relayNeedsSignIn, creds.relay?.relayURL)

        try await confirmByAccount(phone)
        s.deviceConfirmed()
        try await wait("connected through the relay", timeout: 60) { s.state == .connected }
        XCTAssertTrue(s.connection?.isRelayed ?? false)
        XCTAssertNil(s.relayNeedsSignIn)

        // A watch past the limit says so too (another install on the same iPhone). The first one is removed
        // first: the relay's cap (D59) has room for one iPhone, and the server refuses a second before it pairs.
        try? await s.removeDevice(try XCTUnwrap(creds.deviceId)) // its own connection closes with it
        let other = try install("phone-3")
        let otherCreds = try await pairAtHome(other)
        let end = await watch(other.client, try XCTUnwrap(otherCreds.relay))
        XCTAssertEqual(end, .refused("device_limit"))
    }

    // MARK: - hosted: the real cloud (gateway and admin)

    /// The hosted assistant on its KrewBot account (the harness's first line): its aid, owner hash and key.
    func hosted() throws -> (aid: String, oh: String, key: PublicJWK) {
        guard let aid = server.info.hostedAid, let oh = server.info.hostedOh else { throw XCTSkip("no checkout of the cloud (CLOUD_DIR)") }
        let key = try XCTUnwrap(server.info.hostedJwk, "the harness gives the hosted assistant's key")
        XCTAssertEqual(try key.keyId(), aid)
        return (aid, oh, key)
    }

    /// Joins the hosted assistant as the account's device, as AccountJoin does (spec §5): signed in with Apple, an
    /// lm-join on the connect and, in the hello, an Apple token for this device's key (the harness's stand-in Apple,
    /// `appleToken`) and its chain: [] for the first device, the account's root. Past the relay's monthly limit, the
    /// account's voucher (D115).
    @MainActor
    func pairHosted(_ i: Install) async throws -> ServerCredentials {
        let h = try hosted()
        let account = try await signIn(i)
        var creds = try await AccountJoin.relayJoin(relayURL: relayURL, aid: h.aid, key: h.key, oh: h.oh,
                                                    proof: AccountProof(apple: account.joinToken(aid: h.aid), chain: account.chain),
                                                    hello: RelayHello(name: "Hosted iPhone", platform: .iphone), tok: account.tokenId, client: i.client,
                                                    voucher: { did in try await account.voucher(did: did) })
        // As AccountJoin keeps it: the gateway from the account's status (D185), for vouchers later.
        let listed = try XCTUnwrap(account.status?.assistants.first { $0.aid == h.aid }, "the hosted assistant is on the account")
        creds.relay?.gatewayURL = listed.gatewayUrl.flatMap(URL.init(string:)).flatMap(RelayPairingLink.gatewayURL)
        XCTAssertNotNil(creds.relay?.gatewayURL, "the account's status gives its gateway")
        return creds
    }

    /// A hosted customer's iPhone past the monthly limit joins with Apple: the relay says device_limit, the app asks
    /// the account (D115), the admin vouches, the relay takes the voucher; no other step.
    /// Later, its lm-attest lost (a restore), a relay connect asks the gateway, admitted by its pass (the device is in
    /// the gateway's mirror of the assistant's devices).
    @MainActor
    func testAHostedDevicePastTheLimitJoinsWithTheAccountsVoucherAndItsGatewayVouchesLater() async throws {
        _ = try hosted()
        try await useUpTheMonth("hosted-1")
        let phone = try install("hosted-1")
        let creds = try await pairHosted(phone)
        XCTAssertTrue(creds.relayOnly)
        let attested = await phone.attestation.stored(relay: relayURL)
        XCTAssertNotNil(attested, "attested with the account's voucher")
        try await wait("the gateway's mirror") {
            guard case .object(let o) = try? await self.server.ask("mirrored", ["did": phone.identity.did]) else { return false }
            return o["mirrored"]?.bool == true
        }

        await phone.attestation.forget(relay: relayURL)
        let s = session(creds, phone)
        s.start()
        defer { s.stop() }
        try await wait("connected through the relay") { s.state == .connected }
        XCTAssertTrue(s.connection?.isRelayed ?? false)
        XCTAssertNil(s.relayNeedsSignIn)
        let again = await phone.attestation.stored(relay: relayURL)
        XCTAssertNotNil(again)
    }

    /// The account vouches for 3 devices a month (D115, D125): a 4th joining past the relay's limit is refused, and
    /// its row says so with when it resets.
    @MainActor
    func testPastTheAccountsMonthlyVouchersAHostedJoinIsRefused() async throws {
        _ = try hosted()
        // shortcut: the harness's account has no root on the accounts service (the first device becomes the assistant's
        // root by joining), so nothing there can approve the 2nd to 4th devices; un-skip with an approving root.
        throw XCTSkip("later devices need an approval on the accounts service (no account root in this harness)")
    }

    // MARK: - home only

    /// Banned by the operator: the relay refuses the next connect (and sets the iPhone's bit0, so a reinstall
    /// is banned too). The session marks this device home only, stops asking the relay, and Devices says
    /// "Home network only"; at home it still works directly.
    @MainActor
    func testABannedDeviceIsHomeOnlyAndTheRelayIsNotAskedAgain() async throws {
        let phone = try install("phone-5")
        let creds = try await pairAtHome(phone)
        let home = session(creds, phone)
        home.start()
        try await wait("attested") { await phone.attestation.stored(relay: self.relayURL) != nil }
        home.stop()

        _ = try await server.ask("ban", ["did": phone.identity.did])
        let s = session(away(creds), phone)
        s.start()
        defer { s.stop() }
        try await wait("home only") { s.relayHomeOnly }
        XCTAssertNotEqual(s.state, .connected)
        let banned = await phone.attestation.homeOnly(relay: relayURL)
        XCTAssertEqual(banned, "device_banned")
        try await wait("bit0 at Apple") {
            guard case .object(let b) = try? await self.server.ask("dcBits", ["hw": "phone-5"]) else { return false }
            return b["bit0"]?.bool == true
        }
        s.stop()

        // No more relay attempts: refused here, with nothing sent (no assertion, no token).
        let (assertions, tokens) = (phone.apple.assertions, phone.apple.tokens)
        do {
            _ = try await phone.client.connect(try XCTUnwrap(creds.relay), hello: RelayHello(name: "Swift iPhone", platform: .iphone))
            XCTFail("a banned device connected")
        } catch let e as RelayError { XCTAssertEqual(e, .refused("device_banned")) }
        let watched = await watch(phone.client, try XCTUnwrap(creds.relay))
        XCTAssertEqual(watched, .refused("device_banned"))
        XCTAssertEqual(phone.apple.assertions, assertions)
        XCTAssertEqual(phone.apple.tokens, tokens)

        // At home: directly, and Devices says home only.
        let back = session(creds, phone)
        back.start()
        defer { back.stop() }
        try await wait("connected at home") { back.state == .connected }
        XCTAssertFalse(back.connection?.isRelayed ?? true)
        try await wait("Devices says home only") {
            back.relayHomeOnly && back.devices.first { back.isThisDevice($0) }.map { back.awayFromHome($0) } == .homeOnly
        }

        // The hardware is banned: the app reinstalled (a new device key) is refused too.
        let reinstalled = try install("phone-5")
        do {
            try await reinstalled.attestation.attest(relay: relayURL)
            XCTFail("a banned iPhone attested again")
        } catch let e as AttestError { XCTAssertEqual(e, .banned) }
    }

    /// No App Attest here: home only from pairing on, without asking the relay or Apple; Devices says so. Once
    /// Apple's service is there (an OS update) the device attests after all.
    @MainActor
    func testAnUnsupportedDeviceIsHomeOnlyUntilAppleAttestationIsThere() async throws {
        let phone = try install("phone-6")
        phone.apple.isSupported = false
        let creds = try await pairAtHome(phone)
        let s = session(creds, phone)
        s.start()
        defer { s.stop() }
        try await wait("connected at home") { s.state == .connected }
        try await wait("Devices says home only") {
            s.relayHomeOnly && s.devices.first { s.isThisDevice($0) }.map { s.awayFromHome($0) } == .homeOnly
        }
        XCTAssertEqual(phone.apple.tokens, 0)
        let unsupported = await phone.attestation.homeOnly(relay: relayURL)
        XCTAssertEqual(unsupported, "attest_unsupported")
        do {
            _ = try await phone.client.connect(try XCTUnwrap(creds.relay), hello: RelayHello(name: "Swift iPhone", platform: .iphone))
            XCTFail("connected without attestation")
        } catch let e as RelayError { XCTAssertEqual(e, .refused("attest_unsupported")) }
        s.stop()

        phone.apple.isSupported = true
        let supported = await phone.attestation.homeOnly(relay: relayURL)
        XCTAssertNil(supported)
        let conn = try await phone.client.connect(try XCTUnwrap(creds.relay), hello: RelayHello(name: "Swift iPhone", platform: .iphone))
        XCTAssertTrue(conn.isRelayed)
        conn.close()
    }
}
