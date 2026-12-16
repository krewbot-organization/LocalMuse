// The outbox (decision of 2026-11-12): messages sent while not connected wait, in order, and go out once
// connected; each waits at most `outboxTimeout`; a re-pairing error fails them all; nothing is sent twice; and
// after a relaunch their text comes back as a draft, never sent by itself. Against the real test server.
import XCTest
@testable import LocalMuseCore

@MainActor
final class OutboxTests: XCTestCase {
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

    /// A session whose dial fails until `reachable` is set.
    final class Gate { var reachable = false; var dials = 0; var refuse: String? }

    func session(_ gate: Gate, draftStore: UserDefaults? = nil) throws -> Session {
        let s = Session(credentials: server.hostCredentials, draftStore: draftStore)
        let endpoint = try XCTUnwrap(server.hostCredentials.endpoints.first)
        s.dial = {
            gate.dials += 1
            if let code = gate.refuse { throw Routing.connectionError(.refused(code)) }
            guard gate.reachable else { throw ConnectionError.unreachable("test: offline") }
            let c = Connection(endpoint: endpoint)
            try await c.open()
            return c
        }
        return s
    }

    /// The user messages the server has for the main chat, in order.
    func sentTexts(_ s: Session) async throws -> [String] {
        try await s.loadMessages(server.info.mainChatId)
        return (s.messages[server.info.mainChatId] ?? []).filter { $0.author == .user }.map(\.text)
    }

    func testQueuedWhileOfflineGoOutInOrderOnceConnected() async throws {
        let gate = Gate()
        let s = try session(gate)
        let chat = server.info.mainChatId
        s.start()
        try await eventually(5, "offline") { if case .offline = s.state { return true } else { return false } }

        s.enqueue("first", in: chat, clientMsgId: "same-tap")
        s.enqueue("first", in: chat, clientMsgId: "same-tap")
        s.enqueue("second", in: chat)
        s.enqueue("third", in: chat)
        XCTAssertEqual(s.outbox[chat]?.map(\.text), ["first", "second", "third"])
        XCTAssertTrue(s.isSending(in: chat), "shown as sending (Muse typing)")
        XCTAssertEqual(s.outbox[chat]?.first?.message.author, .user)

        gate.reachable = true
        s.reconnect()
        try await eventually(15, "delivered") { s.outbox[chat] == nil }
        let texts = try await sentTexts(s)
        XCTAssertEqual(texts.suffix(3), ["first", "second", "third"])
        XCTAssertEqual(texts.filter { ["first", "second", "third"].contains($0) }.count, 3, "each once")
        s.stop()
    }

    func testSendingWakesADozingAssistant() async throws {
        let gate = Gate()
        gate.reachable = true
        let s = try session(gate)
        s.hostedForTests = true // its "sleeping" is a hosted machine's: a Mac's is retried
        let chat = server.info.mainChatId
        s.start()
        try await eventually(15, "connected") { s.state == .connected }
        server.sayGoodnight()
        try await eventually(5, "dozing") { s.state == .dozing }
        XCTAssertEqual(gate.dials, 1)

        s.enqueue("wake up", in: chat)
        try await eventually(15, "delivered") { s.outbox[chat] == nil }
        XCTAssertEqual(gate.dials, 2, "the send woke it")
        let texts = try await sentTexts(s)
        XCTAssertEqual(texts.last, "wake up")
        s.stop()
    }

    func testAMessageThatWaitsTooLongIsNotDeliveredAndCanBeRetriedOrDeleted() async throws {
        let gate = Gate()
        let s = try session(gate)
        s.outboxTimeout = 0.5
        let chat = server.info.mainChatId
        s.start()
        s.enqueue("too slow", in: chat)
        s.enqueue("delete me", in: chat)
        try await eventually(5, "failed") { s.outbox[chat]?.allSatisfy { !$0.isSending } ?? false }
        XCTAssertFalse(s.isSending(in: chat), "no typing for a message that wasn't delivered")
        guard case .failed = s.outbox[chat]?.first?.status else { return XCTFail("not failed") }

        let deleted = try XCTUnwrap(s.outbox[chat]?.last)
        s.discard(deleted.id, in: chat)
        XCTAssertEqual(s.outbox[chat]?.map(\.text), ["too slow"])

        // Retry: a fresh deadline, and it goes out once the assistant is reachable.
        s.outboxTimeout = 30
        let item = try XCTUnwrap(s.outbox[chat]?.first)
        s.retry(item.id, in: chat)
        XCTAssertTrue(s.isSending(in: chat))
        try await Task.sleep(nanoseconds: 700_000_000) // past the first deadline: that one doesn't count anymore
        XCTAssertTrue(s.isSending(in: chat))
        gate.reachable = true
        s.reconnect()
        try await eventually(15, "delivered") { s.outbox[chat] == nil }
        let texts = try await sentTexts(s)
        XCTAssertEqual(texts.last, "too slow")
        XCTAssertFalse(texts.contains("delete me"))
        s.stop()
    }

    func testAPairingErrorFailsTheWholeQueueAtOnce() async throws {
        let gate = Gate()
        let s = try session(gate)
        let chat = server.info.mainChatId
        s.start()
        try await eventually(5, "offline") { if case .offline = s.state { return true } else { return false } }
        s.enqueue("one", in: chat)
        s.enqueue("two", in: chat)
        XCTAssertTrue(s.isSending(in: chat))

        gate.refuse = "bad_pass"
        s.reconnect()
        try await eventually(5, "unauthorized") { s.state == .offline(.unauthorized) }
        XCTAssertEqual(s.outbox[chat]?.count, 2)
        XCTAssertFalse(s.isSending(in: chat), "failed at once, not after the timeout")

        // While unpaired, a new message fails at once, and so does Retry.
        s.enqueue("three", in: chat)
        guard case .failed = s.outbox[chat]?.last?.status else { return XCTFail("not failed") }
        s.retry(try XCTUnwrap(s.outbox[chat]?.first?.id), in: chat)
        XCTAssertFalse(s.isSending(in: chat))
        s.stop()
    }

    /// A send cut off by a dropped connection may have reached the server: it's sent again with the same
    /// id, and the server keeps one.
    func testASendCutOffMidwayIsNotSentTwice() async throws {
        let gate = Gate()
        gate.reachable = true
        let s = try session(gate)
        let chat = server.info.mainChatId
        s.start()
        try await eventually(15, "connected") { s.state == .connected }
        for i in 0..<3 {
            s.enqueue("once \(i)", in: chat)
            s.connection?.close() // the call is under way: its answer never comes back
            try await eventually(15, "reconnected") { s.state == .connected && s.outbox[chat] == nil }
        }
        let texts = try await sentTexts(s)
        for i in 0..<3 { XCTAssertEqual(texts.filter { $0 == "once \(i)" }.count, 1, "once \(i)") }
        s.stop()
    }

    /// A send cut off by a dropped connection, whose message the reload then brought: it showed twice (the outbox
    /// copy after the real one, 2026-12-01). The server's `clientMsgId` takes it out of the outbox.
    func testAMessageTheServerHasLeavesTheOutboxByItsId() async throws {
        let gate = Gate()
        gate.reachable = true
        let s = try session(gate)
        let chat = server.info.mainChatId
        s.start()
        try await eventually(15, "connected") { s.state == .connected }
        // Waiting in the outbox, no send under way (the one that delivered it was cut off).
        s.outbox[chat] = [OutgoingMessage(id: "app-twice", chatId: chat, text: "only once", attachments: [], createdAt: Date(), status: .sending)]
        try await s.send("only once", in: chat, clientMsgId: "app-twice")
        try await s.loadMessages(chat)
        XCTAssertNil(s.outbox[chat]?.first { $0.id == "app-twice" })
        XCTAssertEqual(s.messages[chat]?.first { $0.text == "only once" }?.clientMsgId, "app-twice")
        s.stop()
    }

    func testOnlyLegacyReceiptsCanMatchAnInFlightMessageByText() throws {
        let s = Session(credentials: server.hostCredentials)
        let chat = server.info.mainChatId
        var item = OutgoingMessage(id: "mine", chatId: chat, text: "yes", attachments: [], createdAt: Date(), status: .sending)
        item.inFlight = true
        s.outbox[chat] = [item]
        var receipt = Message(id: "received", chatId: chat, author: .user, createdAt: 0, status: .complete,
                              parts: [.text(TextPart(text: "yes"))], clientMsgId: "another-device")
        s.outboxSaw(receipt)
        XCTAssertEqual(s.outbox[chat]?.first?.id, "mine")
        receipt.clientMsgId = nil
        s.outboxSaw(receipt)
        XCTAssertNil(s.outbox[chat]?.first)
    }

    /// Terminated with messages in the outbox: the next launch puts their text in the composer, never sends it.
    func testUnsentTextComesBackAsADraftAfterARelaunch() async throws {
        let suite = "LocalMuseOutboxTests.\(UUID().uuidString)"
        let store = try XCTUnwrap(UserDefaults(suiteName: suite))
        defer { store.removePersistentDomain(forName: suite) }
        let chat = server.info.mainChatId

        let gate = Gate()
        let first = try session(gate, draftStore: store)
        first.start()
        first.enqueue("remember me", in: chat)
        first.enqueue("and me", in: chat)
        first.stop() // the app is terminated

        let again = Gate()
        again.reachable = true
        let second = try session(again, draftStore: store)
        XCTAssertEqual(second.drafts[chat], "remember me\n\nand me")
        XCTAssertTrue(second.outbox.isEmpty, "nothing queued after a relaunch")
        second.start()
        try await eventually(15, "connected") { second.state == .connected }
        try await Task.sleep(nanoseconds: 500_000_000)
        let texts = try await sentTexts(second)
        XCTAssertFalse(texts.contains("remember me"), "never sent by itself")

        // Still there for a third launch until a composer takes it; gone once it has.
        XCTAssertNotNil(Session(credentials: server.hostCredentials, draftStore: store).drafts[chat])
        second.drafts[chat] = nil
        XCTAssertNil(Session(credentials: server.hostCredentials, draftStore: store).drafts[chat])
        second.stop()
    }

    /// A hosted assistant's messages still sending survive a relaunch whole: they show as sending, go out
    /// once it's up, and each is sent once (one already at the server isn't added again).
    func testAHostedAssistantsSendingMessagesGoOutAfterARelaunchOnce() async throws {
        let suite = "LocalMuseOutboxTests.\(UUID().uuidString)"
        let store = try XCTUnwrap(UserDefaults(suiteName: suite))
        defer { store.removePersistentDomain(forName: suite) }
        let chat = server.info.mainChatId

        let gate = Gate()
        let first = try session(gate, draftStore: store)
        first.hostedForTests = true
        first.start()
        first.enqueue("while it wakes", in: chat)
        first.enqueue("and this one", in: chat)
        let reached = try XCTUnwrap(first.outbox[chat]?.last?.id)
        first.stop() // the app is killed

        // The second got to the assistant before the kill, its answer lost.
        let endpoint = try XCTUnwrap(server.hostCredentials.endpoints.first)
        let c = Connection(endpoint: endpoint)
        try await c.open()
        _ = try await c.send(chat, text: "and this one", attachmentIds: [], clientMsgId: reached)
        c.close()

        let again = Gate()
        let second = try session(again, draftStore: store)
        XCTAssertEqual(second.outbox[chat]?.map(\.text), ["while it wakes", "and this one"])
        XCTAssertEqual(second.outbox[chat]?.allSatisfy(\.isSending), true, "shown as sending")
        XCTAssertNil(second.drafts[chat], "not a draft")
        second.start()
        try await Task.sleep(nanoseconds: 300_000_000)
        XCTAssertEqual(second.outbox[chat]?.count, 2, "waiting for the assistant")
        again.reachable = true // it's up
        second.retryNow(force: true)
        try await eventually(15, "delivered") { second.outbox[chat] == nil }
        let texts = try await sentTexts(second)
        XCTAssertEqual(texts.filter { $0 == "while it wakes" }.count, 1)
        XCTAssertEqual(texts.filter { $0 == "and this one" }.count, 1)
        second.stop()
        XCTAssertTrue(Session(credentials: server.hostCredentials, draftStore: store).outbox.isEmpty, "nothing left to send")
    }

    /// The deadline fails a message even while its send is under way; a message that failed because the
    /// device needs pairing again says so (Pair, not Retry).
    func testTheDeadlineFailsASendUnderWayAndPairingFailuresAreMarked() async throws {
        let s = Session(credentials: server.hostCredentials)
        s.outboxTimeout = 0.2
        s.enqueue("hello", in: "c1")
        s.outbox["c1"]![0].inFlight = true
        try await eventually(5, "failed while the send is under way") { !s.outbox["c1"]![0].isSending }
        XCTAssertEqual(s.outbox["c1"]![0].status, .failed(reason: "Test couldn't be reached."))

        s.outbox["c1"]![0].inFlight = false
        s.enqueue("second", in: "c1")
        try await eventually(5, "the second fails at its deadline") { !(s.outbox["c1"]![1].isSending) }
        XCTAssertFalse(s.outbox["c1"]![1].needsPairing)

        s.enqueue("third", in: "c1")
        s.failOutbox("This device was removed.")
        XCTAssertTrue(s.outbox["c1"]![2].needsPairing)
        XCTAssertEqual(s.outbox["c1"]![2].status, .failed(reason: "This device was removed."))
    }

    /// An assistant that's connected but never answers (a frozen server keeps its connection open) left the
    /// message "Sending…" forever. At its deadline it's "Not delivered" with why; the late answer still delivers it,
    /// shown once.
    func testAMessageAnAssistantNeverAnswersFailsAtItsDeadlineAndALateAnswerDeliversItOnce() async throws {
        let gate = Gate()
        gate.reachable = true
        let s = try session(gate)
        let chat = server.info.mainChatId
        s.start()
        try await eventually(15, "connected") { s.state == .connected }
        try await s.loadMessages(chat)
        s.outboxTimeout = 1
        let pid = server.process.processIdentifier
        kill(pid, SIGSTOP) // the connection stays open, nothing answers
        defer { kill(pid, SIGCONT) } // never left frozen: tearDown stops it

        s.enqueue("anyone there?", in: chat)
        try await eventually(5, "Not delivered at the deadline") { s.outbox[chat]?.first?.isSending == false }
        XCTAssertEqual(s.state, .connected)
        XCTAssertEqual(s.outbox[chat]?.first?.status, .failed(reason: "\(s.info?.assistantName ?? "Test") isn't responding. Try again."))

        kill(pid, SIGCONT) // it answers after all
        try await eventually(15, "delivered") { s.outbox[chat] == nil }
        XCTAssertEqual(s.messages[chat]?.filter { $0.author == .user && $0.text == "anyone there?" }.count, 1, "shown once")
        let texts = try await sentTexts(s)
        XCTAssertEqual(texts.filter { $0 == "anyone there?" }.count, 1, "sent once")
        s.stop()
    }

    /// Attachments of unsent messages don't survive a relaunch, and the chat is told how many went.
    func testAttachmentsDroppedOnRelaunchAreCounted() throws {
        let store = try XCTUnwrap(UserDefaults(suiteName: "krewbot-test-\(UUID().uuidString)"))
        let s = Session(credentials: server.hostCredentials, draftStore: store)
        let photo = Attachment(id: "a1", name: "Photo.jpg", mime: "image/jpeg", size: 10, kind: .image, createdAt: 1)
        s.enqueue("look", in: "c1", attachments: [photo, photo])
        s.stop()

        let next = Session(credentials: server.hostCredentials, draftStore: store)
        XCTAssertEqual(next.drafts["c1"], "look")
        XCTAssertEqual(next.droppedAttachments, ["c1": 2])
        next.dismissDroppedAttachments(in: "c1")
        XCTAssertTrue(next.droppedAttachments.isEmpty)
        XCTAssertTrue(Session(credentials: server.hostCredentials, draftStore: store).droppedAttachments.isEmpty, "said once")
    }

    /// Beta feedback, 2026-11-25: what's typed in a chat and not sent stays with the chat, for this launch
    /// and the next; sending (an empty box) clears it, and blank text isn't kept.
    func testTypedTextStaysWithItsChatUntilSent() throws {
        let store = try XCTUnwrap(UserDefaults(suiteName: "krewbot-test-\(UUID().uuidString)"))
        let s = Session(credentials: server.hostCredentials, draftStore: store)
        XCTAssertEqual(s.typed(in: "c1"), "")
        s.setTyped("half a thought", in: "c1")
        s.setTyped("another chat's", in: "c2")
        s.setTyped("   \n", in: "c3")
        XCTAssertEqual(s.typed(in: "c1"), "half a thought")
        XCTAssertEqual(s.typed(in: "c3"), "", "blank isn't a draft")
        s.stop()

        let next = Session(credentials: server.hostCredentials, draftStore: store)
        XCTAssertEqual(next.typed(in: "c1"), "half a thought", "kept for the next launch")
        XCTAssertEqual(next.typed(in: "c2"), "another chat's")
        XCTAssertNil(next.drafts["c1"], "never put in the outbox's drafts: nothing is sent by itself")
        next.setTyped("", in: "c1")
        next.setTyped("", in: "c2")
        XCTAssertNil(store.dictionary(forKey: "LocalMuse.typed.\(server.hostCredentials.serverId)"), "nothing left saved")
    }
}
