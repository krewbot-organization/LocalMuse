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

    let notStarting = Routing.connectionError(RelayError.from(["code": .string("asleep"), "reason": .string("not_starting")]))
    let asleep = Routing.connectionError(RelayError.from(["code": .string("asleep")]))

    /// A hosted session whose connects answer `answers` in turn, then the last one again (nil: a connect).
    func session(_ answers: [ConnectionError?], wakeGrace: TimeInterval = 0) throws -> (Session, () -> Int) {
        let endpoint = try XCTUnwrap(server.hostCredentials.endpoints.first)
        let s = Session(credentials: server.hostCredentials)
        s.hostedForTests = true
        s.hostedWakeGrace = wakeGrace
        s.firstRetryDelay = 0
        var dials = 0
        s.dial = {
            defer { dials += 1 }
            if dials < answers.count, let e = answers[dials] { throw e }
            if dials >= answers.count, let e = answers.last ?? nil { throw e }
            let c = Connection(endpoint: endpoint)
            try await c.open()
            return c
        }
        return (s, { dials })
    }

    /// Seen not starting, the session keeps showing so for a plain asleep until a connect succeeds, another refusal
    /// comes, or an hour passes with no not_starting said again (the cloud retries a boot hourly: an assistant still
    /// not starting says so within it; one that's simply asleep isn't shown as not starting hours later).
    func testNotStartingIsForgottenOnAConnectAnotherRefusalOrAnHourOn() async throws {
        XCTAssertTrue(notStarting.isNotStarting)
        XCTAssertFalse(asleep.isNotStarting)

        // An hour on (here half a second): the plain asleep is a plain asleep again.
        var (s, dials) = try session([notStarting, asleep])
        s.notStartingMemory = 0.5
        s.start()
        try await eventually(10, "plain asleeps after not_starting") { dials() >= 3 }
        XCTAssertEqual(s.offlineShown, notStarting, "within the hour")
        try await eventually(10, "forgotten after the hour") { s.offlineShown == self.asleep }
        s.stop()

        // Connected once: a plain asleep after that is a plain asleep again.
        (s, dials) = try session([notStarting, nil])
        s.start()
        try await eventually(10, "connected") { s.state == .connected }
        s.stop()
        s.dial = { throw self.asleep }
        s.start()
        try await eventually(10, "asleep after the connect") { s.offlineShown == self.asleep }
        s.stop()

        // Another refusal replaces it, and the plain asleep after that is a plain asleep.
        let paused = Routing.connectionError(RelayError.from(["code": .string("asleep"), "reason": .string("subscription_ended")]))
        (s, dials) = try session([notStarting, paused, asleep])
        s.start()
        try await eventually(10, "asleep after paused") { dials() >= 4 }
        XCTAssertEqual(s.offlineShown, asleep)
        s.stop()
    }

    /// A network blip during the retry boot (the network, a dropped connection, a relay timeout) isn't another
    /// refusal: the plain asleep after it is still shown as not starting.
    func testANetworkErrorDuringTheRetryBootKeepsNotStarting() async throws {
        for blip in [ConnectionError.unreachable("offline"), .closed, Routing.connectionError(.timedOut)] {
            let (s, dials) = try session([notStarting, blip, asleep])
            s.start()
            try await eventually(10, "asleep after \(blip)") { dials() >= 4 }
            XCTAssertEqual(s.offlineShown, notStarting, "\(blip)")
            s.stop()
        }
    }

    /// Shown as not starting, a plain asleep is still a plain asleep to a call: it waits for the wake (up to the wake's
    /// grace) rather than failing "Not connected" at once (production 2026-11-23).
    func testACallStillWaitsForTheWakeOfAPlainAsleepAfterNotStarting() async throws {
        let (s, dials) = try session([notStarting, asleep], wakeGrace: 20)
        let endpoint = try XCTUnwrap(server.hostCredentials.endpoints.first)
        var up = false
        let knock = try XCTUnwrap(s.dial)
        s.dial = {
            guard up else { return try await knock() }
            let c = Connection(endpoint: endpoint)
            try await c.open()
            return c
        }
        s.start()
        try await eventually(10, "plain asleeps after not_starting") { dials() >= 3 }
        Task { try await Task.sleep(for: .milliseconds(300)); up = true }
        try await s.loadMessages(server.info.mainChatId) // waits for the wake, then loads
        XCTAssertEqual(s.state, .connected)
        s.stop()
    }

    /// The gateway refuses a wake (not_starting) only while the last failed boot is under an hour old; the knock after
    /// that starts a retry boot (about 7 minutes), and meanwhile the relay says a plain asleep. That asleep is still
    /// shown as not starting (no "asleep and couldn't be woken", no Pair again), also after the iPhone went to the
    /// background or another assistant came to the front (both pause the session) and back.
    func testPausingKeepsNotStarting() async throws {
        let (s, dials) = try session([notStarting, asleep])
        s.start()
        try await eventually(10, "plain asleeps after not_starting") { dials() >= 3 }
        XCTAssertEqual(s.offlineShown, notStarting, "a plain asleep doesn't undo not starting")
        s.pause()
        let before = dials()
        s.resume()
        try await eventually(10, "plain asleeps after coming back") { dials() >= before + 2 && s.offlineShown != nil }
        XCTAssertEqual(s.offlineShown, notStarting)
        s.stop()
    }

    /// A doze of this device's own (a hosted Mac's network change, the wait after no TURN) isn't the assistant's
    /// goodnight: woken again, its plain asleep is still shown as not starting. The assistant saying goodnight
    /// (`sleeping`) is: after that, a plain asleep is a plain asleep.
    func testOnlyTheAssistantsGoodnightForgetsNotStarting() async throws {
        // A network change on a hosted Mac.
        var (s, dials) = try session([notStarting, asleep])
        s.start()
        try await eventually(10, "plain asleeps after not_starting") { dials() >= 3 }
        s.dozeInsteadOfKnocking()
        XCTAssertEqual(s.state, .dozing)
        var before = dials()
        s.wake()
        try await eventually(10, "plain asleeps after the doze") { dials() >= before + 2 && s.offlineShown != nil }
        XCTAssertEqual(s.offlineShown, notStarting, "network change")
        s.stop()

        // No TURN, then the wait, then a doze.
        (s, dials) = try session([notStarting, asleep, .noTurn, asleep])
        s.noTurnDelay = { _ in 0 }
        s.start()
        try await eventually(10, "dozing after no TURN") { s.state == .dozing }
        before = dials()
        s.wake()
        try await eventually(10, "plain asleeps after the doze") { dials() >= before + 2 && s.offlineShown != nil }
        XCTAssertEqual(s.offlineShown, notStarting, "no TURN")
        s.stop()

        // The assistant's goodnight.
        (s, dials) = try session([notStarting, asleep, .sleeping, asleep])
        s.start()
        try await eventually(10, "dozing after goodnight") { s.state == .dozing }
        s.wake()
        try await eventually(10, "a plain asleep after goodnight") { s.offlineShown == self.asleep }
        s.stop()
    }
}
