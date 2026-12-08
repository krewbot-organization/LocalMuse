// A hosted assistant whose wakes the gateway refuses because it isn't starting (or, alike, because it's paused):
// the banner says so, a waiting message doesn't also say "Starting your assistant…", and the relay saying the
// assistant is up ends the banner at once, not after the backoff.
import XCTest
@testable import LocalMuseCore

@MainActor
final class NotStartingTests: XCTestCase {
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

    func testAWaitingMessageDoesntSayStartingWhileTheBannerSaysItIsntStartingOrIsPaused() async throws {
        for reason in ["not_starting", "subscription_ended"] {
            let e = Routing.connectionError(RelayError.from(["code": .string("asleep"), "reason": .string(reason)]))
            let s = Session(credentials: server.hostCredentials)
            s.hostedForTests = true
            s.hostedWakeGrace = 0.3 // the banner shows after this
            s.firstRetryDelay = 1000
            s.dial = { throw e }
            s.start()
            try await eventually(5, "offline \(reason)") { s.state == .offline(e) }
            let chat = server.info.mainChatId
            s.enqueue("hello", in: chat)
            XCTAssertTrue(s.isStartingAssistant, "\(reason): before the banner, it's being reached")
            try await eventually(5, "banner \(reason)") { s.offlineShown == e }
            XCTAssertEqual(s.outbox[chat]?.first?.isSending, true, "\(reason): retried, so the message still waits")
            XCTAssertFalse(s.isStartingAssistant, "\(reason): the banner says why; not \"Starting your assistant…\" too")
            s.stop()
        }
    }

    func testTheRelaySayingTheAssistantIsUpEndsANotStartingBannerAtOnce() async throws {
        let f = try WatchFixture(relay: relay.url)
        var creds = server.hostCredentials
        creds.relay = f.creds
        let s = Session(credentials: creds)
        s.hostedForTests = true
        s.relayClient = RelayClient(identity: f.device)
        s.relayHello = RelayHello(name: "Test", platform: .mac)
        s.relayKeepalive = RelayKeepalive(every: 0.2, within: 0.4)
        s.firstRetryDelay = 1000
        s.rewatchJitter = { 0 }
        var dials = 0
        let endpoint = try XCTUnwrap(server.hostCredentials.endpoints.first)
        s.dial = {
            dials += 1
            if dials == 1 { throw Routing.connectionError(.refused("not_starting")) }
            let c = Connection(endpoint: endpoint)
            try await c.open()
            return c
        }
        relay.onWatch = { peer, _ in
            peer.send(["t": .string("watching")])
            peer.send(["t": .string("awake")])
        }
        s.start()
        try await eventually(10, "connected on awake, not after the 1000 s backoff") { s.state == .connected }
        XCTAssertEqual(dials, 2)
        XCTAssertTrue(s.lastConnectWasAutomatic, "no TURN for it")
        s.stop()
    }
    /// The gateway refuses a wake (not_starting) only while the last failed boot is under an hour old; the knock after
    /// that starts a retry boot, and meanwhile the relay says a plain asleep. Seen not starting, the session keeps
    /// saying so (no "asleep and couldn't be woken", no Pair again) until a connect succeeds or another error comes.
    func testAPlainAsleepAfterNotStartingStillSaysNotStartingUntilAConnectOrAnotherError() async throws {
        let notStarting = Routing.connectionError(RelayError.from(["code": .string("asleep"), "reason": .string("not_starting")]))
        let asleep = Routing.connectionError(RelayError.from(["code": .string("asleep")]))
        XCTAssertTrue(notStarting.isNotStarting)
        XCTAssertFalse(asleep.isNotStarting)
        let endpoint = try XCTUnwrap(server.hostCredentials.endpoints.first)
        func session(_ answers: [ConnectionError?]) -> (Session, () -> Int) {
            let s = Session(credentials: server.hostCredentials)
            s.hostedForTests = true
            s.hostedWakeGrace = 0
            s.firstRetryDelay = 0
            var dials = 0
            s.dial = {
                defer { dials += 1 }
                if dials < answers.count, let e = answers[dials] { throw e }
                // Past the answers: the last one again (a connect once the answers say so).
                if dials >= answers.count, let e = answers.last ?? nil { throw e }
                let c = Connection(endpoint: endpoint)
                try await c.open()
                return c
            }
            return (s, { dials })
        }

        // not_starting, then plain asleep knock after knock: still not starting.
        var (s, dials) = session([notStarting, asleep])
        s.start()
        try await eventually(10, "a few plain asleeps after not_starting") { dials() >= 3 }
        XCTAssertEqual(s.state, .offline(notStarting), "a plain asleep doesn't undo not starting")
        s.stop()

        // Connected once: a plain asleep after that is a plain asleep again.
        (s, dials) = session([notStarting, nil])
        s.start()
        try await eventually(10, "connected") { s.state == .connected }
        s.stop()
        s.dial = { throw asleep }
        s.start()
        try await eventually(10, "asleep after the connect") { s.state == .offline(asleep) }

        // Another error replaces it, and the plain asleep after that is a plain asleep.
        let paused = Routing.connectionError(RelayError.from(["code": .string("asleep"), "reason": .string("subscription_ended")]))
        (s, dials) = session([notStarting, paused, asleep])
        s.start()
        try await eventually(10, "asleep after paused") { dials() >= 4 }
        XCTAssertEqual(s.state, .offline(asleep))
        s.stop()
    }
}
