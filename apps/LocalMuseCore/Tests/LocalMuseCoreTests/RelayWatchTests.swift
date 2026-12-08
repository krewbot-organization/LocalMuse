// The relay watch (decision of 2026-11-12, "relay watch"): a Mac away from its hosted assistant watches the
// relay and connects when the assistant comes up. A fake relay (a WebSocket server on this machine that plays the
// relay's side of the watch, and can leave pings unanswered) against the real client and Session.
import Network
import XCTest
@testable import LocalMuseCore

/// The relay's device socket, scripted: a challenge on every socket, then `onWatch` decides what a watch gets.
final class FakeRelay: @unchecked Sendable {
    final class Peer: @unchecked Sendable {
        let conn: NWConnection
        init(_ conn: NWConnection) { self.conn = conn }

        func send(_ m: [String: JSONValue]) {
            let meta = NWProtocolWebSocket.Metadata(opcode: .text)
            let ctx = NWConnection.ContentContext(identifier: "text", metadata: [meta])
            conn.send(content: try! JSONEncoder().encode(m), contentContext: ctx, isComplete: true, completion: .idempotent)
        }

        /// {t:"error", code}, then the close, as the relay does.
        func refuse(_ code: String) {
            send(["t": .string("error"), "code": .string(code)])
            DispatchQueue.global().asyncAfter(deadline: .now() + 0.1) { self.conn.cancel() }
        }
    }

    private let listener: NWListener
    private let lock = NSLock()
    private var _watches: [[String: JSONValue]] = []
    private var _connects: [[String: JSONValue]] = []
    /// What a connect gets (on the relay's queue). Default: `asleep`, as for an assistant that can't be woken.
    var onConnect: @Sendable (Peer, Int) -> Void = { peer, _ in peer.refuse("asleep") }
    var connects: [[String: JSONValue]] { lock.withLock { _connects } }
    private var _pings = 0
    private var _sockets = 0
    private var _answerPings = true
    let nonce = "nonce-\(UUID().uuidString)"
    /// What a watch gets (on the relay's queue). Default: `watching`.
    var onWatch: @Sendable (Peer, Int) -> Void = { peer, _ in peer.send(["t": .string("watching")]) }

    var watches: [[String: JSONValue]] { lock.withLock { _watches } }
    var pings: Int { lock.withLock { _pings } }
    var sockets: Int { lock.withLock { _sockets } }
    var answerPings: Bool {
        get { lock.withLock { _answerPings } }
        set { lock.withLock { _answerPings = newValue } }
    }

    init() throws {
        let params = NWParameters.tcp
        let ws = NWProtocolWebSocket.Options()
        ws.autoReplyPing = false // pongs are ours to send, or not
        params.defaultProtocolStack.applicationProtocols.insert(ws, at: 0)
        listener = try NWListener(using: params, on: .any)
        listener.newConnectionHandler = { [weak self] conn in self?.accept(conn) }
        let ready = DispatchSemaphore(value: 0)
        listener.stateUpdateHandler = { if case .ready = $0 { ready.signal() } }
        listener.start(queue: .global())
        _ = ready.wait(timeout: .now() + 5)
    }

    var url: URL { URL(string: "http://127.0.0.1:\(listener.port!.rawValue)")! }

    func stop() { listener.cancel() }

    private func accept(_ conn: NWConnection) {
        lock.withLock { _sockets += 1 }
        let peer = Peer(conn)
        conn.stateUpdateHandler = { state in
            if case .ready = state { peer.send(["t": .string("challenge"), "nonce": .string(self.nonce)]) }
        }
        conn.start(queue: .global())
        receive(peer)
    }

    private func receive(_ peer: Peer) {
        peer.conn.receiveMessage { [weak self] data, context, _, error in
            guard let self, error == nil else { return }
            let meta = context?.protocolMetadata(definition: NWProtocolWebSocket.definition) as? NWProtocolWebSocket.Metadata
            switch meta?.opcode {
            case .text?:
                if let data, let m = try? JSONDecoder().decode([String: JSONValue].self, from: data), m["t"] == .string("watch") {
                    let n: Int = self.lock.withLock {
                        self._watches.append(m)
                        return self._watches.count
                    }
                    self.onWatch(peer, n)
                } else if let data, let m = try? JSONDecoder().decode([String: JSONValue].self, from: data), m["t"] == .string("connect") {
                    let n: Int = self.lock.withLock {
                        self._connects.append(m)
                        return self._connects.count
                    }
                    self.onConnect(peer, n)
                }
            case .ping?:
                let answer: Bool = self.lock.withLock {
                    self._pings += 1
                    return self._answerPings
                }
                if answer {
                    let pong = NWProtocolWebSocket.Metadata(opcode: .pong)
                    let ctx = NWConnection.ContentContext(identifier: "pong", metadata: [pong])
                    peer.conn.send(content: data ?? Data(), contentContext: ctx, isComplete: true, completion: .idempotent)
                }
            case .close?:
                return peer.conn.cancel()
            default:
                break
            }
            self.receive(peer)
        }
    }
}

/// An assistant's key and a pass it signed for a device, as pairing would leave them.
struct WatchFixture {
    let assistant: DeviceIdentity
    let device: DeviceIdentity
    let creds: RelayCredentials

    init(relay: URL, passLife: Double = 30 * 86400) throws {
        assistant = try DeviceIdentity.ephemeral()
        device = try DeviceIdentity.ephemeral()
        let now = Date().timeIntervalSince1970.rounded(.down)
        let pass = try Signed.sign(.pass, ["aid": .string(assistant.did), "did": .string(device.did), "iat": .number(now - 60),
                                           "exp": .number(now + passLife)], with: assistant.signer)
        creds = RelayCredentials(relayURL: relay, aid: assistant.did, assistantKey: assistant.signer.publicJWK, pass: pass, deviceId: "dev1")
    }
}

final class RelayWatchTests: XCTestCase {
    var relay: FakeRelay!

    override func setUp() async throws {
        relay = try FakeRelay()
    }

    override func tearDown() async throws {
        relay?.stop()
    }

    func testTheWatchAnswersTheChallengeWithAProofAndThePassAndEndsWhenTheAssistantIsUp() async throws {
        let f = try WatchFixture(relay: relay.url)
        relay.onWatch = { peer, _ in
            peer.send(["t": .string("watching")])
            DispatchQueue.global().asyncAfter(deadline: .now() + 0.3) { peer.send(["t": .string("awake")]) }
        }
        let watching = Flag()
        let end = await RelayClient(identity: f.device).watch(f.creds) { watching.set() }
        XCTAssertEqual(end, .awake)
        XCTAssertTrue(watching.value)
        let w = try XCTUnwrap(relay.watches.first)
        XCTAssertEqual(w["pass"], .string(f.creds.pass))
        XCTAssertNil(w["ticket"])
        let proof = try XCTUnwrap(w["proof"]?.stringValue)
        let v = try Signed.verify(.proof, proof, now: Date().timeIntervalSince1970, id: f.device.did, maxAge: 60)
        XCTAssertEqual(v.claims["nonce"], .string(relay.nonce))
        XCTAssertEqual(v.claims["aid"], .string(f.creds.aid))
    }

    func testARefusalEndsTheWatchWithItsCode() async throws {
        let f = try WatchFixture(relay: relay.url)
        for code in ["bad_pass", "unknown_device", "rate_limited", "expired"] {
            relay.onWatch = { peer, _ in peer.refuse(code) }
            let end = await RelayClient(identity: f.device).watch(f.creds)
            XCTAssertEqual(end, .refused(code))
        }
    }

    func testPingsKeepTheWatchUpAndAMissingPongDropsIt() async throws {
        let f = try WatchFixture(relay: relay.url)
        let fast = RelayKeepalive(every: 0.2, within: 0.4)
        relay.onWatch = { peer, _ in
            peer.send(["t": .string("watching")])
            DispatchQueue.global().asyncAfter(deadline: .now() + 1.2) { peer.send(["t": .string("awake")]) }
        }
        let end = await RelayClient(identity: f.device).watch(f.creds, keepalive: fast)
        XCTAssertEqual(end, .awake, "answered pings keep it up")
        XCTAssertGreaterThanOrEqual(relay.pings, 3, "protocol pings, not text messages")

        relay.answerPings = false
        relay.onWatch = { peer, _ in peer.send(["t": .string("watching")]) }
        let started = Date()
        let dropped = await RelayClient(identity: f.device).watch(f.creds, keepalive: fast)
        XCTAssertEqual(dropped, .dropped("no pong"))
        XCTAssertLessThan(Date().timeIntervalSince(started), 3)
    }

    func testCancellingTheWatchClosesIt() async throws {
        let f = try WatchFixture(relay: relay.url)
        let task = Task { await RelayClient(identity: f.device).watch(f.creds) }
        try await Task.sleep(nanoseconds: 300_000_000)
        task.cancel()
        let end = await task.value
        XCTAssertEqual(end, .dropped("cancelled"))
    }

    /// An automatic reconnect asks for no TURN; one the person asked for doesn't say.
    func testAnAutomaticConnectAsksForNoTurn() async throws {
        let f = try WatchFixture(relay: relay.url)
        let client = RelayClient(identity: f.device)
        let hello = RelayHello(name: "Test", platform: .mac)
        do { _ = try await client.connect(f.creds, hello: hello, timeout: 5, automatic: true); XCTFail("connected") } catch {}
        XCTAssertEqual(relay.connects.last?["turn"], .bool(false))
        XCTAssertEqual(relay.connects.last?["pass"], .string(f.creds.pass))
        do { _ = try await client.connect(f.creds, hello: hello, timeout: 5); XCTFail("connected") } catch {}
        XCTAssertEqual(relay.connects.count, 2, "a refusal isn't an ICE failure: not tried again")
        XCTAssertNil(relay.connects.last?["turn"])
    }

    /// ICE that fails without TURN, when this device asked for none, is tried again at once with it; when the
    /// relay had none to give, it's noTurn as before.
    func testICEFailingWithoutTurnIsTriedAgainWithIt() {
        XCTAssertEqual(RelayAttempt.withoutTurn(.closed("connection failed"), turn: "skipped", peerStarted: true), .turnSkipped)
        XCTAssertEqual(RelayAttempt.withoutTurn(.timedOut, turn: "skipped", peerStarted: true), .turnSkipped)
        XCTAssertEqual(RelayAttempt.withoutTurn(.refused("asleep"), turn: "skipped", peerStarted: true), .refused("asleep"))
        XCTAssertEqual(RelayAttempt.withoutTurn(.timedOut, turn: "skipped", peerStarted: false), .timedOut)
        XCTAssertEqual(RelayAttempt.withoutTurn(.timedOut, turn: "limited", peerStarted: true), .noTurn)
        XCTAssertEqual(RelayAttempt.withoutTurn(.timedOut, turn: nil, peerStarted: true), .timedOut)
    }

    /// The watch's `awake` reconnects at once only from an error the assistant waking fixes.
    func testOnlyErrorsTheAssistantWakingFixesAreCutShortByAwake() {
        for e in [ConnectionError.unreachable("x"), .closed, Routing.connectionError(.refused("asleep")), Routing.connectionError(.timedOut),
                  Routing.connectionError(.closed("the channel closed before the pass"))] {
            XCTAssertTrue(e.assistantWakingFixes, "\(e)")
        }
        for e in [ConnectionError.noTurn, Routing.connectionError(.refused("rate_limited")), Routing.connectionError(.refused("busy")),
                  Routing.connectionError(.refused("unsupported_version")), .unauthorized, .serverMoved, .serverIdentityChanged] {
            XCTAssertFalse(e.assistantWakingFixes, "\(e)")
        }
    }

    func testAnExpiredPassIsNotCurrent() throws {
        let f = try WatchFixture(relay: relay.url, passLife: -10)
        XCTAssertFalse(RelayClient(identity: f.device).passIsCurrent(f.creds))
        let g = try WatchFixture(relay: relay.url)
        XCTAssertTrue(RelayClient(identity: g.device).passIsCurrent(g.creds))
    }
}

/// The Session's side: a Mac that dozed off watches, and connects when the relay says the assistant is up.
@MainActor
final class SessionRelayWatchTests: XCTestCase {
    var server: TestServer!
    var relay: FakeRelay!

    override func setUp() async throws {
        server = try TestServer()
        relay = try FakeRelay()
    }

    override func tearDown() async throws {
        server?.stop()
        relay?.stop()
    }

    func eventually(_ timeout: TimeInterval = 30, _ what: String = "condition", _ cond: @escaping @MainActor () -> Bool) async throws {
        let deadline = Date().addingTimeInterval(timeout)
        while !cond() {
            if Date() > deadline { return XCTFail("Timed out waiting for \(what)") }
            try await Task.sleep(nanoseconds: 50_000_000)
        }
    }

    /// The test server's host credentials with a relay route to the fake relay; dials go straight to the server.
    func session(platform: Platform = .mac) throws -> (Session, WatchFixture, () -> Int) {
        let f = try WatchFixture(relay: relay.url)
        var creds = server.hostCredentials
        creds.relay = f.creds
        let s = Session(credentials: creds)
        s.relayClient = RelayClient(identity: f.device)
        s.relayHello = RelayHello(name: "Test", platform: platform)
        s.relayKeepalive = RelayKeepalive(every: 0.2, within: 0.4)
        var dials = 0
        let endpoint = try XCTUnwrap(server.hostCredentials.endpoints.first)
        s.dial = {
            dials += 1
            let c = Connection(endpoint: endpoint)
            try await c.open()
            return c
        }
        return (s, f, { dials })
    }

    func testADozingMacWatchesAndConnectsWhenTheAssistantIsUp() async throws {
        let (s, _, dials) = try session()
        s.hostedForTests = true // its "sleeping" is a hosted machine's: a Mac's is retried
        relay.onWatch = { peer, _ in peer.send(["t": .string("watching")]) }
        s.start()
        try await eventually(15, "connected") { s.state == .connected }
        XCTAssertFalse(s.isWatchingRelay, "no watch while connected")
        XCTAssertEqual(relay.sockets, 0)

        server.sayGoodnight()
        try await eventually(5, "dozing") { s.state == .dozing }
        try await eventually(5, "watching") { self.relay.watches.count == 1 }
        XCTAssertTrue(s.isWatchingRelay)
        try await Task.sleep(nanoseconds: 600_000_000)
        XCTAssertEqual(dials(), 1, "a watch doesn't connect (or wake anything) by itself")
        XCTAssertEqual(s.state, .dozing)

        // The assistant came up (a scheduled task woke it): the relay says so, and the Mac connects.
        relay.onWatch = { peer, _ in
            peer.send(["t": .string("watching")])
            peer.send(["t": .string("awake")])
        }
        relay.answerPings = false // the current watch misses its pong and is made again, and that one hears awake
        try await eventually(15, "connected again") { s.state == .connected }
        XCTAssertEqual(dials(), 2)
        XCTAssertFalse(s.isWatchingRelay)
        XCTAssertGreaterThanOrEqual(relay.watches.count, 2, "the watch that missed its pong was made again")
        s.stop()
    }

    /// A hosted assistant the relay forgot (deleted with its account while this device was offline, so the
    /// goodbye never came) is shown deleted, remembered, with Forget it: by a connect, or by a watch.
    func testAHostedAssistantTheRelayForgotIsDeleted() async throws {
        let f = try WatchFixture(relay: relay.url)
        var creds = ServerCredentials(serverId: "s1", name: "Muse", token: "", addresses: [], fingerprint: "", deviceId: "d1")
        creds.relay = f.creds
        let s = Session(credentials: creds)
        s.hostedForTests = true
        s.relayClient = RelayClient(identity: f.device)
        s.relayHello = RelayHello(name: "Test", platform: .iphone)
        var saved: [ServerCredentials] = []
        s.saveCredentials = { saved.append($0) }
        relay.onConnect = { peer, _ in peer.refuse("unknown_assistant") }
        s.start()
        try await eventually(15, "deleted") { s.state == .offline(.assistantDeleted) }
        XCTAssertEqual(saved.last?.deleted, true)
        try await Task.sleep(nanoseconds: 1_500_000_000)
        XCTAssertEqual(relay.connects.count, 1, "not knocked on again")
        s.stop()

        // A self-hosted one isn't (its server links again once registered): retried as before.
        let mine = Session(credentials: creds)
        mine.hostedForTests = false
        mine.relayClient = RelayClient(identity: f.device)
        mine.relayHello = RelayHello(name: "Test", platform: .iphone)
        mine.start()
        try await eventually(15, "refused") { self.relay.connects.count >= 2 }
        try await Task.sleep(nanoseconds: 300_000_000)
        XCTAssertNotEqual(mine.state, .offline(.assistantDeleted))
        mine.stop()
    }

    func testAWatchForAHostedAssistantTheRelayForgotEndsDeleted() async throws {
        let (s, _, _) = try session()
        s.hostedForTests = true
        var saved: [ServerCredentials] = []
        s.saveCredentials = { saved.append($0) }
        relay.onWatch = { peer, _ in peer.refuse("unknown_assistant") }
        s.start()
        try await eventually(15, "connected") { s.state == .connected }
        server.sayGoodnight()
        try await eventually(10, "deleted") { s.state == .offline(.assistantDeleted) }
        XCTAssertEqual(saved.last?.deleted, true)
        XCTAssertEqual(relay.watches.count, 1)
        s.stop()
    }

    /// The relay's gate refuses an assistant whose account is banned with `assistant_banned`: the ban notice, never
    /// "deleted" (nothing kept), and tried again, so an unban lets it back.
    func testABannedAccountsAssistantShowsTheBanAndIsNeverDeleted() async throws {
        let f = try WatchFixture(relay: relay.url)
        var creds = ServerCredentials(serverId: "s1", name: "Muse", token: "", addresses: [], fingerprint: "", deviceId: "d1")
        creds.relay = f.creds
        let s = Session(credentials: creds)
        s.hostedForTests = true
        s.relayClient = RelayClient(identity: f.device)
        s.relayHello = RelayHello(name: "Test", platform: .iphone)
        var saved: [ServerCredentials] = []
        s.saveCredentials = { saved.append($0) }
        relay.onConnect = { peer, _ in peer.refuse("assistant_banned") }
        s.start()
        try await eventually(15, "the ban") { s.assistantBanned }
        try await eventually(15, "the ban shown") {
            s.state == .offline(.relayUnreachable("This assistant can't be reached through KrewBot."))
        }
        XCTAssertNotEqual(saved.last?.deleted, true)
        XCTAssertNotEqual(s.credentials.deleted, true)
        s.relayAccepted() // the relay took it again (unbanned)
        XCTAssertFalse(s.assistantBanned)
        s.stop()

        // A watch refused the same way: the ban, and watched again (with the backoff), not deleted.
        let (w, _, _) = try session()
        w.hostedForTests = true
        var wSaved: [ServerCredentials] = []
        w.saveCredentials = { wSaved.append($0) }
        relay.onWatch = { peer, _ in peer.refuse("assistant_banned") }
        w.start()
        try await eventually(15, "connected") { w.state == .connected }
        let before = relay.watches.count
        server.sayGoodnight()
        try await eventually(15, "watched again") { self.relay.watches.count >= before + 2 }
        XCTAssertTrue(w.assistantBanned)
        XCTAssertNotEqual(w.state, .offline(.assistantDeleted))
        XCTAssertNotEqual(wSaved.last?.deleted, true)
        w.stop()
    }

    func testARefusedPassStopsTheWatchAndARetryableRefusalWatchesAgain() async throws {
        let (s, _, _) = try session()
        s.hostedForTests = true // its "sleeping" is a hosted machine's: a Mac's is retried
        relay.onWatch = { peer, n in peer.refuse(n == 1 ? "rate_limited" : "bad_pass") }
        s.start()
        try await eventually(15, "connected") { s.state == .connected }
        server.sayGoodnight()
        try await eventually(5, "dozing") { s.state == .dozing }
        try await eventually(10, "watched twice") { self.relay.watches.count == 2 } // rate_limited: again, after the backoff
        try await eventually(5, "stopped watching") { !s.isWatchingRelay }
        try await Task.sleep(nanoseconds: 2_500_000_000)
        XCTAssertEqual(relay.watches.count, 2, "bad_pass: no more watches")
        XCTAssertEqual(s.state, .dozing, "nothing shown until the person does something")
        s.stop()
    }

    /// Design §4: a watch the relay answers with "try later" (Apple unreachable, the identity pool full) is made
    /// again quietly, a few times, then stops until the person or the network starts it; Devices says "not yet".
    @MainActor
    func testTryLaterWatchesAreCappedThenStop() async throws {
        let (s, _, _) = try session()
        s.hostedForTests = true // its "sleeping" is a hosted machine's: a Mac's is retried
        s.tryLaterWait = 0
        relay.onWatch = { peer, _ in peer.refuse("identity_pool_full") }
        s.start()
        try await eventually(15, "connected") { s.state == .connected }
        server.sayGoodnight()
        try await eventually(5, "dozing") { s.state == .dozing }
        try await eventually(40, "stopped watching") { self.relay.watches.count == Session.watchTryLaterLimit && !s.isWatchingRelay }
        XCTAssertTrue(s.relayTryLater)
        try await Task.sleep(nanoseconds: 1_500_000_000)
        XCTAssertEqual(relay.watches.count, Session.watchTryLaterLimit, "no more watches")
        XCTAssertEqual(s.state, .dozing, "nothing shown: it's quiet")
        s.stop()
    }

    /// The relay busy setting up devices answers an attestation or connect `rate_limited`: a quiet try later, never
    /// "Too many tries". (A watch's rate_limited keeps its usual backoff: testARefusedPassStopsTheWatch….)
    @MainActor
    func testARateLimitedAttestationIsATryLater() throws {
        let (s, f, _) = try session()
        s.noteRelayRefusal("rate_limited", relay: f.creds.relayURL)
        XCTAssertTrue(s.relayTryLater)
    }

    /// A watch the relay refuses with `expired` connects once instead (which renews the pass); once per pass,
    /// so a refusal that keeps coming doesn't keep knocking.
    func testAWatchRefusedAsExpiredConnectsOnceToRenewThePass() async throws {
        let (s, _, dials) = try session()
        s.hostedForTests = true // its "sleeping" is a hosted machine's: a Mac's is retried
        relay.onWatch = { peer, _ in peer.refuse("expired") }
        s.start()
        try await eventually(15, "connected") { s.state == .connected }
        server.sayGoodnight() // it dozes, and connects again at once
        try await eventually(15, "connected to renew") { s.state == .connected && dials() == 2 }
        XCTAssertEqual(relay.watches.count, 1)
        server.sayGoodnight()
        try await eventually(5, "dozing again") { s.state == .dozing }
        try await eventually(5, "watched again") { self.relay.watches.count >= 2 }
        try await Task.sleep(nanoseconds: 1_500_000_000)
        XCTAssertEqual(dials(), 2, "the same pass: no second connect")
        XCTAssertEqual(s.state, .dozing)
        s.stop()
    }

    /// A pass this Mac can see has expired isn't used to watch: it connects once to renew it instead.
    func testAnExpiredPassConnectsOnceInsteadOfWatching() async throws {
        let f = try WatchFixture(relay: relay.url, passLife: -60)
        var creds = server.hostCredentials
        creds.relay = f.creds
        let s = Session(credentials: creds)
        s.hostedForTests = true // its "sleeping" is a hosted machine's: a Mac's is retried
        s.relayClient = RelayClient(identity: f.device)
        s.relayHello = RelayHello(name: "Test", platform: .mac)
        var dials = 0
        let endpoint = try XCTUnwrap(server.hostCredentials.endpoints.first)
        s.dial = {
            dials += 1
            let c = Connection(endpoint: endpoint)
            try await c.open()
            return c
        }
        s.start()
        try await eventually(15, "connected") { s.state == .connected }
        server.sayGoodnight() // it dozes, and connects again at once
        try await eventually(15, "connected to renew") { s.state == .connected && dials == 2 }
        server.sayGoodnight()
        try await eventually(5, "dozing again") { s.state == .dozing }
        try await Task.sleep(nanoseconds: 1_500_000_000)
        XCTAssertEqual(dials, 2, "once per pass")
        XCTAssertEqual(relay.watches.count, 0, "an expired pass never watches")
        s.stop()
    }

    /// Offline because this network has no TURN (a long wait), the relay saying the assistant woke changes
    /// nothing; offline because it was unreachable, it connects at once, without TURN.
    func testAwakeEndsTheWaitOnlyWhenTheAssistantWakingFixesTheError() async throws {
        let f = try WatchFixture(relay: relay.url)
        var creds = server.hostCredentials
        creds.relay = f.creds
        let s = Session(credentials: creds)
        s.relayClient = RelayClient(identity: f.device)
        s.relayHello = RelayHello(name: "Test", platform: .mac)
        s.relayKeepalive = RelayKeepalive(every: 0.2, within: 0.4)
        s.noTurnDelay = { _ in 1000 }
        s.firstRetryDelay = 1000
        s.rewatchJitter = { 0 }
        var failure: ConnectionError? = .noTurn
        var dials = 0
        let endpoint = try XCTUnwrap(server.hostCredentials.endpoints.first)
        s.dial = {
            dials += 1
            if let failure { throw failure }
            let c = Connection(endpoint: endpoint)
            try await c.open()
            return c
        }
        relay.onWatch = { peer, _ in
            peer.send(["t": .string("watching")])
            peer.send(["t": .string("awake")])
        }
        s.start()
        try await eventually(5, "offline") { s.state == .offline(.noTurn) }
        try await eventually(5, "watched") { self.relay.watches.count >= 1 }
        try await Task.sleep(nanoseconds: 800_000_000)
        XCTAssertEqual(dials, 1, "awake doesn't end a no-TURN wait")
        XCTAssertEqual(s.state, .offline(.noTurn), "the error stays up while it waits")
        s.stop()

        // Unreachable once (the assistant asleep), then up: the watch's awake connects without the 1000 s backoff.
        failure = nil
        dials = 0
        s.dial = {
            dials += 1
            if dials == 1 { throw ConnectionError.unreachable("asleep") }
            let c = Connection(endpoint: endpoint)
            try await c.open()
            return c
        }
        s.start()
        try await eventually(10, "connected on awake") { s.state == .connected }
        XCTAssertEqual(dials, 2)
        XCTAssertTrue(s.lastConnectWasAutomatic, "no TURN for it")
        s.stop()
    }

    /// A Mac going to sleep with a hosted assistant lets the connection go and dozes, so waking watches
    /// rather than knocks. Leaving the Feed while dozing doesn't wake it.
    func testAHostedMacGoingToSleepDozesAndWatches() async throws {
        let (s, _, dials) = try session()
        s.hostedForTests = true
        relay.onWatch = { peer, _ in peer.send(["t": .string("watching")]) }
        s.start()
        try await eventually(15, "connected") { s.state == .connected }
        s.systemWillSleep()
        XCTAssertEqual(s.state, .dozing)
        try await eventually(5, "watching") { self.relay.watches.count == 1 }
        try await s.markFeedSeen()
        try await Task.sleep(nanoseconds: 1_200_000_000)
        XCTAssertEqual(dials(), 1, "no knock: not on sleep, nor for the Feed")
        XCTAssertEqual(s.state, .dozing)
        s.stop()

        // Not hosted: going to sleep changes nothing.
        let (other, _, _) = try session()
        other.start()
        try await eventually(15, "connected") { other.state == .connected }
        other.systemWillSleep()
        XCTAssertEqual(other.state, .connected)
        other.stop()
    }

    /// A hosted assistant this network can't reach without TURN: after the wait, it dozes and watches
    /// rather than knocking again.
    func testAHostedNoTurnWaitEndsInADozeNotAKnock() async throws {
        let (s, _, _) = try session()
        s.hostedForTests = true
        s.noTurnDelay = { _ in 0.3 }
        var dials = 0
        s.dial = {
            dials += 1
            throw ConnectionError.noTurn
        }
        relay.onWatch = { peer, _ in peer.send(["t": .string("watching")]) }
        s.start()
        try await eventually(5, "dozing") { s.state == .dozing }
        try await Task.sleep(nanoseconds: 1_000_000_000)
        XCTAssertEqual(dials, 1)
        XCTAssertEqual(s.state, .dozing, "no knock after the wait")
        XCTAssertTrue(s.isWatchingRelay)
        s.stop()
    }

    func testAnIPhoneDoesNotWatch() async throws {
        let (s, _, _) = try session(platform: .iphone)
        s.hostedForTests = true // its "sleeping" is a hosted machine's: a Mac's is retried
        s.start()
        try await eventually(15, "connected") { s.state == .connected }
        server.sayGoodnight()
        try await eventually(5, "dozing") { s.state == .dozing }
        try await Task.sleep(nanoseconds: 1_500_000_000)
        XCTAssertFalse(s.isWatchingRelay)
        XCTAssertEqual(relay.sockets, 0)
        s.stop()
    }

    func testAMacWithoutARelayRouteDoesNotWatch() async throws {
        let s = Session(credentials: server.hostCredentials)
        s.hostedForTests = true // its "sleeping" is a hosted machine's: a Mac's is retried
        s.relayHello = RelayHello(name: "Test", platform: .mac)
        let endpoint = try XCTUnwrap(server.hostCredentials.endpoints.first)
        s.dial = {
            let c = Connection(endpoint: endpoint)
            try await c.open()
            return c
        }
        s.start()
        try await eventually(15, "connected") { s.state == .connected }
        server.sayGoodnight()
        try await eventually(5, "dozing") { s.state == .dozing }
        XCTAssertFalse(s.isWatchingRelay)
        s.stop()
    }
}
