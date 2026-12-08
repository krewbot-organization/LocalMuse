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
}
