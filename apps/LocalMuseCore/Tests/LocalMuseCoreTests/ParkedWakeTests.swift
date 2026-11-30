// A hosted assistant's wake as the apps show it (D70, cloud DESIGN.md §5.3), iPhone and Mac alike: a message waits
// as long as the wake may (a parked assistant's is a create, 90 s), "Starting your assistant…" while it's woken, and
// a refused or timed-out wake makes it "Not sent" with the reason; "Tap to send" sends it again.
import XCTest
@testable import LocalMuseCore

@MainActor
final class ParkedWakeTests: XCTestCase {
    var server: TestServer!

    override func setUp() async throws {
        server = try TestServer()
    }

    override func tearDown() async throws {
        server?.stop()
    }

    func eventually(_ timeout: TimeInterval = 30, _ what: String = "condition", _ cond: @escaping @MainActor () -> Bool) async throws {
        let deadline = Date().addingTimeInterval(timeout)
        while !cond() {
            if Date() > deadline {
                XCTFail("Timed out waiting for \(what)")
                return
            }
            try await Task.sleep(nanoseconds: 50_000_000)
        }
    }

    /// A hosted session that's connected and then dozes; `fail` makes each later dial fail with that error.
    func dozing(_ fail: @escaping () -> ConnectionError?) async throws -> (Session, () -> Int) {
        let s = Session(credentials: server.hostCredentials)
        s.hostedForTests = true
        var dials = 0
        let endpoint = try XCTUnwrap(server.hostCredentials.endpoints.first)
        s.dial = {
            dials += 1
            if dials > 1, let e = fail() { throw e }
            let c = Connection(endpoint: endpoint)
            try await c.open()
            return c
        }
        s.start()
        try await eventually(15, "connected") { s.state == .connected }
        server.sayGoodnight()
        try await eventually(5, "dozing") { s.state == .dozing }
        return (s, { dials })
    }

    func testAWakeThatTimesOutWaitsTheWholeWakeThenIsNotSent() async throws {
        let (s, _) = try await dozing { .relayUnreachable(RelayError.refused("asleep").errorDescription!) }
        s.outboxTimeout = 0.2 // a Mac's deadline: a hosted message waits for the wake instead
        s.hostedWakeGrace = 1.5
        let chat = server.info.mainChatId
        XCTAssertFalse(s.isStartingAssistant, "dozing quietly, nobody waiting")
        s.enqueue("are you up?", in: chat)
        XCTAssertTrue(s.isStartingAssistant)
        try await Task.sleep(nanoseconds: 800_000_000)
        XCTAssertEqual(s.outbox[chat]?.first?.isSending, true, "still sending within the wake's time")
        try await eventually(10, "not sent") { s.outbox[chat]?.first?.isSending == false }
        XCTAssertEqual(s.outbox[chat]?.first?.status, .failed(reason: Session.couldntStartText))
        s.stop()
    }

    func testAMonthlyLimitRefusalIsNotSentAtOnceWithItsReason() async throws {
        let resets = Date(timeIntervalSince1970: 1_806_537_600)
        let (s, dials) = try await dozing { Routing.connectionError(.monthlyLimit(resetsAt: resets)) }
        let chat = server.info.mainChatId
        s.enqueue("hello", in: chat)
        try await eventually(5, "not sent") { s.outbox[chat]?.first?.isSending == false }
        XCTAssertEqual(s.outbox[chat]?.first?.status, .failed(reason: RelayError.monthlyLimitText(resets)))
        try await Task.sleep(nanoseconds: 1_500_000_000)
        XCTAssertEqual(dials(), 2, "a refusal isn't retried by itself")
        s.stop()
    }

    func testTapToSendSendsWhatWasntSent() async throws {
        var refuse = true
        let (s, _) = try await dozing { refuse ? Routing.connectionError(.monthlyLimit(resetsAt: Date())) : nil }
        let chat = server.info.mainChatId
        s.enqueue("try again", in: chat)
        try await eventually(5, "not sent") { s.outbox[chat]?.first?.isSending == false }
        XCTAssertFalse(s.hasSending)
        XCTAssertEqual(s.outboxIds.count, 1)
        refuse = false
        s.retryUnsent(in: chat)
        XCTAssertTrue(s.hasSending)
        try await eventually(15, "delivered") { s.outbox[chat] == nil }
        try await s.loadMessages(chat)
        XCTAssertEqual(s.messages[chat]?.filter { $0.author == .user }.last?.text, "try again")
        XCTAssertFalse(s.isStartingAssistant)
        s.stop()
    }

    /// Production, 2026-11-23: the iPhone came back to the front while its hosted assistant was suspended. Its
    /// reconnect (state `connecting`, then `offline` while the relay answered `asleep`) woke it, and a model picked
    /// meanwhile failed at once with "Not connected" (the picker's list came back empty too); later tries worked.
    /// A call made while it wakes waits for the connection, as a sent message does, and goes through.
    func testACallMadeWhileTheAssistantWakesAfterComingBackWaitsAndGoesThrough() async throws {
        let s = Session(credentials: server.hostCredentials)
        s.hostedForTests = true
        let endpoint = try XCTUnwrap(server.hostCredentials.endpoints.first)
        var dials = 0
        var asleepTries = 0
        s.dial = {
            dials += 1
            // After coming back: the relay's first answer is `asleep`, then the machine takes a moment to come up.
            if dials > 1, asleepTries < 1 {
                asleepTries += 1
                throw Routing.connectionError(.refused("asleep"))
            }
            if dials > 1 { try await Task.sleep(nanoseconds: 1_000_000_000) }
            let c = Connection(endpoint: endpoint)
            try await c.open()
            return c
        }
        s.start()
        try await eventually(15, "connected") { s.state == .connected }
        // To the background (the connection closes), then back to the front: a reconnect, not a wake.
        s.pause()
        s.resume()
        XCTAssertNotEqual(s.state, .connected)
        XCTAssertNotEqual(s.state, .dozing)

        async let models = s.listModels(.opencodeFree)
        async let picked: Void = s.setModel(.opencodeFree, token: nil, model: "big-pickle")
        async let chat = s.createChat(title: "while waking")
        try await picked
        let made = try await chat
        _ = await models // the list itself needs the internet; what matters is that it was asked, not refused
        XCTAssertEqual(s.info?.model.model, "big-pickle")
        XCTAssertFalse(made.id.isEmpty)
        XCTAssertEqual(s.state, .connected)
        s.stop()
    }

    /// Production, 2026-11-23: back to the front after a long time away, the chat said "Not connected" at once while
    /// the assistant woke (the time in the background counted as time failing). Asleep → reconnecting → connected
    /// within the wake's grace never shows it; a wake still failing past the grace does.
    func testWakingAfterALongTimeAwayNeverShowsNotConnectedButARealFailureDoes() async throws {
        let s = Session(credentials: server.hostCredentials)
        s.hostedForTests = true
        s.hostedWakeGrace = 3
        let endpoint = try XCTUnwrap(server.hostCredentials.endpoints.first)
        var dials = 0
        var asleepFor = 1 // after coming back: answers `asleep` this many times, then comes up slowly
        s.dial = {
            dials += 1
            if dials > 1, asleepFor > 0 {
                asleepFor -= 1
                throw Routing.connectionError(.refused("asleep"))
            }
            if dials > 1 { try await Task.sleep(nanoseconds: 500_000_000) }
            let c = Connection(endpoint: endpoint)
            try await c.open()
            return c
        }
        s.start()
        try await eventually(15, "connected") { s.state == .connected }
        s.pause()
        try await Task.sleep(nanoseconds: 3_500_000_000) // away longer than the grace
        s.resume()
        var saw: [String] = []
        while s.state != .connected {
            if s.unreachableLong() { saw.append("composer: not connected in \(s.state)") }
            if let shown = s.offlineShown { saw.append("banner: \(shown)") }
            try await Task.sleep(nanoseconds: 20_000_000)
            if saw.count > 0 || dials > 20 { break }
        }
        XCTAssertEqual(saw, [], "nothing said while it woke")
        try await eventually(10, "connected") { s.state == .connected }

        // A real failure: still asleep past the grace is said.
        s.pause()
        asleepFor = 1000
        s.resume()
        try await Task.sleep(nanoseconds: 1_500_000_000)
        XCTAssertFalse(s.unreachableLong(), "not yet: within the grace")
        XCTAssertNil(s.offlineShown)
        try await eventually(10, "said after the grace") { s.unreachableLong() && s.offlineShown != nil }
        s.stop()
    }

    /// A call while reconnecting still fails at once when nothing will connect: the device needs pairing again.
    func testACallWhileTheDeviceNeedsPairingFailsAtOnce() async throws {
        let s = Session(credentials: server.hostCredentials)
        s.hostedForTests = true
        s.dial = { throw ConnectionError.deviceRemoved }
        s.start()
        try await eventually(5, "needs pairing") { if case .offline(let e) = s.state { return e.needsPairing } else { return false } }
        let began = Date()
        do {
            _ = try await s.createChat()
            XCTFail("a call went through without a pairing")
        } catch {}
        XCTAssertLessThan(Date().timeIntervalSince(began), 1)
        s.stop()
    }

    /// Cloud D126: coming to the front, the app sends the assistant one `devices.opened`, once connected if it
    /// wasn't; again only after it went to the back.
    func testComingToTheFrontSendsOneOpenedOnceConnected() async throws {
        let s = Session(credentials: server.hostCredentials)
        s.hostedForTests = true
        s.cameToFront()
        XCTAssertTrue(s.openedPending, "not connected yet: waits")
        s.start()
        try await eventually(15, "connected") { s.state == .connected }
        try await eventually(5, "sent") { !s.openedPending }
        s.cameToFront()
        XCTAssertFalse(s.openedPending, "still in front: not a new open")
        s.leftFront()
        s.cameToFront()
        XCTAssertFalse(s.openedPending, "connected: sent at once")
        // The server knows the call.
        let c = Connection(endpoint: try XCTUnwrap(server.hostCredentials.endpoints.first))
        try await c.open()
        try await c.opened()
        c.close()
        s.stop()
    }
}
