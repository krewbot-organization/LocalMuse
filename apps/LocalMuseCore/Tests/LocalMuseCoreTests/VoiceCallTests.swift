// Voice calls (design §16): the parts of a call with no audio. The reply is cut into sentences as it
// streams, each said once; tool work gets one short status line, never on top of speech; an approval is announced
// once and waits on screen for a tap (nothing said decides it).
import AVFoundation
import CryptoKit
import XCTest
@testable import LocalMuseCore
@testable import LocalMuseUI
@testable import LocalMuseVoice

final class VoiceCallTests: XCTestCase {
    // MARK: Sentences

    func testSentencesComeOutAsTheyCompleteAndOnlyOnce() {
        var s = SentenceStream()
        XCTAssertEqual(s.feed("Sure. I'll ch"), ["Sure."])
        XCTAssertEqual(s.feed("Sure. I'll check your calendar! Then"), ["I'll check your calendar!"])
        XCTAssertEqual(s.feed("Sure. I'll check your calendar! Then"), [])
        XCTAssertEqual(s.flush("Sure. I'll check your calendar! Then we're done"), ["Then we're done"])
        XCTAssertEqual(s.flush("Sure. I'll check your calendar! Then we're done"), [])
    }

    func testNoSplitOnDecimalsOrAbbreviations() {
        var s = SentenceStream()
        XCTAssertEqual(s.feed("It costs 3."), [])
        XCTAssertEqual(s.feed("It costs 3.50 today, e.g. with Dr. Rossi. Next"), ["It costs 3.50 today, e.g. with Dr. Rossi."])
    }

    func testParagraphsAndListsSplitAndMarkdownIsNotSpoken() {
        var s = SentenceStream()
        let text = "## Your day\n\n- **9:00** standup\n- Lunch with [Ana](https://x.y/z)\n\nSee https://example.com for more"
        XCTAssertEqual(s.flush(text), ["Your day", "9:00 standup", "Lunch with Ana", "See a link for more"])
    }

    // MARK: Cutting in

    func testItsOwnVoiceComingBackIsNotTheUserCuttingIn() {
        let saying = ["Let me take a look at your calendar.", "You have lunch with Ana at one."]
        XCTAssertFalse(BargeIn.isUser("look at your calendar", saying: saying))
        XCTAssertFalse(BargeIn.isUser("lunch with Anna at one", saying: saying))
        XCTAssertFalse(BargeIn.isUser("wait", saying: saying))
        XCTAssertTrue(BargeIn.isUser("wait stop", saying: saying))
        XCTAssertTrue(BargeIn.isUser("no actually move it to Friday", saying: saying))
    }

    func testStopCanInterruptWithOrWithoutAnEchoedPrefix() {
        let saying = ["We can take the train."]
        XCTAssertTrue(BargeIn.isUser("Stop!", saying: saying))
        XCTAssertTrue(BargeIn.isUser("we can stop", saying: saying))
        XCTAssertFalse(BargeIn.isUser("stop", saying: ["The next stop is here."]))
        XCTAssertFalse(BargeIn.isUser("we can stop", saying: ["We can stop there."]))
        XCTAssertFalse(BargeIn.isUser("stopping", saying: saying))
    }

    /// Everyday short interruptions stop a long reply, early or late, with or without its echo in front, and as Apple's
    /// recognition writes them too. Its own short words inside longer ones ("no" in "noon", "on" in "Lisbon") aren't
    /// its echo.
    func testShortInterruptionsStopALongReply() {
        let reply = [
            "Sure, here is what I found for your trip to Lisbon next week.",
            "The cheapest flight leaves on Tuesday at seven in the morning and costs eighty nine euros.",
            "There is also a later one at noon that is a bit more expensive but has more legroom.",
        ]
        let early = "sure here is what I found for your trip"
        let late = "a bit more expensive but has more legroom"
        for said in ["no wait", "hold on", "hold on a second", "can you stop", "hang on", "no no no", "wait a moment", "Hold on, wait."] {
            for heard in [said, "\(early) \(said)", "\(late) \(said)"] {
                XCTAssertTrue(BargeIn.isUser(heard, saying: reply), heard)
                XCTAssertFalse(BargeIn.isEcho(heard, saying: reply), heard)
            }
            XCTAssertEqual(BargeIn.withoutEcho("\(late) \(said)", saying: reply), said, "sent without its echo")
        }
        for echo in [early, late, "the cheapest flight leaves on Tuesday", "eighty nine euros", "at noon", "Lisbon"] {
            XCTAssertFalse(BargeIn.isUser(echo, saying: reply), echo)
            XCTAssertTrue(BargeIn.isEcho(echo, saying: reply), echo)
        }
        XCTAssertEqual(BargeIn.withoutEcho("hold on", saying: []), "hold on")
    }

    /// Numbers come back as digits or words, and the caller may repeat the assistant's own words.
    func testNumbersInItsEchoAndTheCallersOwnWordsKept() {
        let reply = ["The cheapest flight leaves on Tuesday at seven in the morning and costs eighty nine euros."]
        for echo in ["at 7 in the morning and costs 89 euros", "costs 89", "89 euros", "Tuesday at 7 and costs 89 euros"] {
            XCTAssertFalse(BargeIn.isUser(echo, saying: reply), echo)
            XCTAssertTrue(BargeIn.isEcho(echo, saying: reply), echo)
        }
        let meeting = ["Your meeting is at 3:30 with Ana."]
        XCTAssertFalse(BargeIn.isUser("at three thirty with Ana", saying: meeting))
        XCTAssertFalse(BargeIn.isUser("is at three thirty", saying: meeting))
        // A caller changing a number isn't its echo.
        let table = ["I can book a table for two at eight."]
        for change in ["for four at nine", "actually 6 at 7", "for 4 at 9 instead please"] {
            XCTAssertTrue(BargeIn.isUser(change, saying: table), change)
            XCTAssertEqual(BargeIn.withoutEcho(change, saying: table), change)
        }
        XCTAssertEqual(BargeIn.withoutEcho("a later one please", saying: ["There is one at noon."]), "a later one please")
        XCTAssertTrue(BargeIn.isUser("book it for Friday", saying: ["Should I book it?"]))
        XCTAssertEqual(BargeIn.withoutEcho("book it for Friday", saying: ["Should I book it?"]), "book it for Friday")
    }

    func testAPhoneCallOrANewRouteKeepsTheReplyAndSaysTheCutSentenceAgain() {
        var b = AudioBreak()
        XCTAssertNil(b.resume(), "never off: nothing to say again")
        XCTAssertTrue(b.stop(saying: "The table is at eight.", waiting: ["It's for two."], held: false))
        XCTAssertTrue(b.off)
        // A second notice of the same break (CallKit's hold, then its session) keeps what the first one kept.
        XCTAssertFalse(b.stop(saying: nil, waiting: [], held: true))
        let back = b.resume()
        XCTAssertEqual(back?.say, ["The table is at eight.", "It's for two."])
        XCTAssertEqual(back?.held, false)
        XCTAssertFalse(b.off)
        XCTAssertNil(b.resume(), "back once")

        // Paused when it went off (the caller was cutting in): it stays paused when it's back.
        XCTAssertTrue(b.stop(saying: "Shall I book it?", waiting: [], held: true))
        XCTAssertEqual(b.resume()?.held, true)

        // Nothing playing: nothing to say again.
        XCTAssertTrue(b.stop(saying: nil, waiting: [], held: false))
        XCTAssertEqual(b.resume()?.say, [])

        // Cut while off: nothing is said again, and it's still off until the audio is back.
        XCTAssertTrue(b.stop(saying: "The table is at eight.", waiting: ["It's for two."], held: true))
        b.forget()
        XCTAssertTrue(b.off)
        let cut = b.resume()
        XCTAssertEqual(cut?.say, [])
        XCTAssertEqual(cut?.held, false)

        // A pause that ended while off (the caller said nothing more): it plays on when it's back.
        XCTAssertTrue(b.stop(saying: "Shall I book it?", waiting: [], held: true))
        b.unhold()
        XCTAssertEqual(b.resume()?.held, false)

        // A route change, then a phone call taking the audio: only the call's giving it back brings it back.
        b.take()
        XCTAssertFalse(b.taken, "not off: nothing was taken")
        XCTAssertTrue(b.stop(saying: nil, waiting: ["It's for two."], held: false))
        XCTAssertFalse(b.taken)
        b.take()
        XCTAssertTrue(b.taken)
        XCTAssertEqual(b.resume()?.say, ["It's for two."])
        XCTAssertFalse(b.taken)
    }

    /// A voice pauses the reply once; words stop it, with what was said over it before; without words it goes on.
    func testCutInPausesOnceAndKeepsEveryWord() {
        let t = Date(timeIntervalSince1970: 0)
        let reply = ["The cheapest flight leaves on Tuesday at seven in the morning."]
        var c = CutIn()
        XCTAssertEqual(c.voice(at: t), .pause)
        XCTAssertNil(c.voice(at: t + 0.5), "not pushed back by more voice")
        XCTAssertNil(c.tick(at: t + 1.4))
        XCTAssertEqual(c.tick(at: t + 1.6), .resume)
        XCTAssertEqual(c.voice(at: t + 3), .duck, "a second voice in the same reply only lowers it")
        XCTAssertEqual(c.tick(at: t + 4.1), .resume)
        // "yes" over it is kept; then words that stop it are sent with it, without the echo before them.
        XCTAssertEqual(c.turn("yes", speaking: true, saying: reply).action, nil)
        XCTAssertEqual(c.partial("the cheapest flight leaves hold on a second", saying: reply), .stop)
        XCTAssertEqual(c.turn("the cheapest flight leaves hold on a second", speaking: false, saying: []).send, "yes hold on a second")
        // A new call or reply pauses again; what's said over a reply that ends is sent after it.
        var d = CutIn()
        XCTAssertEqual(d.voice(at: t), .pause)
        XCTAssertEqual(d.turn("yes", speaking: true, saying: reply).send, nil)
        let done = d.done()
        XCTAssertTrue(done.resume)
        XCTAssertEqual(done.send, "yes")
        XCTAssertEqual(d.voice(at: t + 10), .pause)
        XCTAssertNil(d.turn("in the morning", speaking: true, saying: reply).send, "its echo isn't sent")
        XCTAssertNil(d.done().send)
        // Muted before its words were heard to the end: what was kept isn't sent later.
        var m = CutIn()
        _ = m.turn("yes", speaking: true, saying: reply)
        m.forgetWords()
        XCTAssertNil(m.done().send)
    }

    func testInterruptionAfterAnEchoedPhrase() {
        let reply = ["We can take the train to the park."]
        XCTAssertTrue(BargeIn.isUser("we can change the subject", saying: reply))
        XCTAssertTrue(BargeIn.isUser("take the train actually cancel", saying: reply))
        XCTAssertFalse(BargeIn.isUser("we can take the trai", saying: reply))
        XCTAssertFalse(BargeIn.isUser("we can take the plane", saying: reply))
        XCTAssertFalse(BargeIn.isUser("park train please wait", saying: reply))
    }

    // MARK: Following a turn

    private func msg(_ id: String, _ author: Author, _ text: String, _ status: Message.Status = .complete, tools: [ToolPart] = [], chat: String = "c1") -> Message {
        Message(id: id, chatId: chat, author: author, createdAt: 0, status: status,
                parts: [.text(TextPart(text: text))] + tools.map { .tool($0) }, error: nil)
    }

    private func tool(_ id: String, _ name: String, _ status: ToolStatus = .running) -> ToolPart {
        ToolPart(toolCallId: id, name: name, rawName: name, status: status, summary: "", approvalId: nil, input: nil, output: nil)
    }

    private func approval(_ id: Int, _ action: String, critical: Bool? = nil, status: Approval.Status = .pending, chat: String = "c1") -> Approval {
        Approval(id: id, chatId: chat, parentChatId: nil, tool: "mail", action: action, status: status, createdAt: 0, expiresAt: 0,
                 decidedAt: nil, critical: critical, offersFullAccess: nil, kind: nil, scope: nil, kindLabel: nil, offersAlways: nil,
                 alwaysWarning: nil, expiredReason: nil, draft: nil)
    }

    func testHistoryIsNeverSpokenAndTheReplyIsSpokenOnce() {
        let t0 = Date(timeIntervalSince1970: 0)
        var f = CallFollower(chatId: "c1", after: "a0")
        let history = [msg("u0", .user, "earlier"), msg("a0", .agent, "Old answer.")]
        XCTAssertEqual(f.update(messages: history, approvals: [], now: t0), [])
        f.userSent("u1")
        var all = history + [msg("u1", .user, "What's next?"), msg("a1", .agent, "You have standup. Then", .streaming)]
        XCTAssertEqual(f.update(messages: all, approvals: [], now: t0), [.say("You have standup.")])
        all[3] = msg("a1", .agent, "You have standup. Then lunch.")
        XCTAssertEqual(f.update(messages: all, approvals: [], now: t0), [.say("Then lunch."), .turnDone])
        XCTAssertEqual(f.update(messages: all, approvals: [], now: t0), [])
    }

    func testToolNamesAreNeverSpokenAndWhatItSaidBeforeAToolIsSaidRightAway() {
        let t0 = Date(timeIntervalSince1970: 100)
        var f = CallFollower(chatId: "c1", after: nil)
        f.userSent("u1", now: t0)
        var m = [msg("u1", .user, "check"), msg("a1", .agent, "Let me check your email.", .streaming, tools: [tool("t1", "Search mail")])]
        XCTAssertEqual(f.update(messages: m, approvals: [], now: t0 + 1), [.say("Let me check your email.")])
        m[1] = msg("a1", .agent, "Let me check your email.", .streaming, tools: [tool("t1", "Search mail"), tool("t2", "Click a link")])
        XCTAssertEqual(f.update(messages: m, approvals: [], now: t0 + 2), [])
    }

    func testItChecksInWhenALongTaskIsQuietWithADifferentLineEachTime() {
        let t0 = Date(timeIntervalSince1970: 100)
        var f = CallFollower(chatId: "c1", after: nil)
        f.userSent("u1", now: t0)
        let m = [msg("u1", .user, "book it"), msg("a1", .agent, "", .streaming, tools: [tool("t1", "Open a page")])]
        XCTAssertEqual(f.update(messages: m, approvals: [], now: t0 + 7), [])
        XCTAssertEqual(f.update(messages: m, approvals: [], now: t0 + 8), [.status(CheckIn.line(0))])
        XCTAssertEqual(f.update(messages: m, approvals: [], now: t0 + 20), [])
        // Still speaking: not quiet, so the clock restarts when it stops.
        XCTAssertEqual(f.update(messages: m, approvals: [], now: t0 + 22, speaking: true), [])
        XCTAssertEqual(f.update(messages: m, approvals: [], now: t0 + 36), [])
        XCTAssertEqual(f.update(messages: m, approvals: [], now: t0 + 37), [.status(CheckIn.line(1))])
        XCTAssertNotEqual(CheckIn.line(0), CheckIn.line(1))
        // A call on the Mac's model starts by saying replies may be slow; on any other, straight to listening.
        XCTAssertEqual(CheckIn.opening(provider: "mac-local"), "Replies may be slow on this Mac's model.")
        XCTAssertNil(CheckIn.opening(provider: "anthropic"))
        XCTAssertNil(CheckIn.opening(provider: nil))
        // Waiting on the user's OK isn't working: no check-ins.
        XCTAssertEqual(f.update(messages: m, approvals: [approval(7, "Pay")], now: t0 + 90).filter { if case .status = $0 { true } else { false } }, [])
    }

    func testTheWorkingSoundIsALowSoftBubble() {
        let rate = 24_000.0
        let s = WorkingTone.samples(rate: rate)
        XCTAssertEqual(Double(s.count) / rate, 2.42, accuracy: 0.01)
        XCTAssertLessThan(s.map(abs).max()!, 0.6)
        XCTAssertLessThan(s.suffix(100).map(abs).max()!, 0.001, "it fades out")
        // Low: about 110 Hz, counted from zero crossings in its first half second.
        let start = s.prefix(Int(rate / 2))
        let crossings = zip(start, start.dropFirst()).filter { $0 < 0 && $1 >= 0 }.count
        XCTAssertLessThan(Double(crossings) * 2, 300)
        XCTAssertGreaterThanOrEqual(WorkingTone.every, 4)
    }

    func testApprovalsAreAnnouncedOnceInOrderForATapAndTheTurnWaitsForThem() {
        let t0 = Date(timeIntervalSince1970: 0)
        var f = CallFollower(chatId: "c1", after: nil)
        f.userSent("u1")
        let m = [msg("u1", .user, "send it"), msg("a1", .agent, "Drafted it.")]
        let pending = [approval(8, "Turn on full access", critical: true), approval(7, "Send the report to Ana."), approval(9, "Other chat", chat: "c2")]
        XCTAssertEqual(f.update(messages: m, approvals: pending, now: t0), [
            .say("Drafted it."),
            .approval(id: 7, prompt: "I need your OK on screen to send the report to Ana."),
            .approval(id: 8, prompt: "I need your OK on screen to turn on full access."),
        ])
        XCTAssertEqual(f.update(messages: m, approvals: pending, now: t0), [])
        let decided = [approval(7, "Send the report to Ana.", status: .approved), approval(8, "x", critical: true, status: .approved)]
        XCTAssertEqual(f.update(messages: m, approvals: decided, now: t0), [.turnDone])
    }

    /// A spoken or tapped answer says "Okay." only once the approval is decided; a failed one says it couldn't.
    @MainActor
    func testAnApprovalAnswerSaysOkayOnlyOnceDecided() async {
        struct Down: LocalizedError { var errorDescription: String? { "Not connected." } }
        let ok = await VoiceCallController.answered(approve: true) {}
        XCTAssertEqual(ok.line, "Okay.")
        XCTAssertTrue(ok.decided)
        let failed = await VoiceCallController.answered(approve: true) { throw Down() }
        XCTAssertEqual(failed.line, "I couldn't answer that. Not connected.")
        XCTAssertFalse(failed.decided)
        // Already decided as asked (elsewhere): done, without the server's approval number.
        let already = await VoiceCallController.answered(approve: false) {
            throw ConnectionError.rpc(code: 409, message: "Approval #7 is already rejected")
        }
        XCTAssertEqual(already.line, "Okay, I won't.")
        XCTAssertTrue(already.decided && already.asAsked)
        let seen = await VoiceCallController.answered(approve: true, stored: { .approved }) { throw Down() }
        XCTAssertTrue(seen.decided && seen.asAsked)
        // Decided otherwise, or expired: said so, never "Okay."
        let other = await VoiceCallController.answered(approve: true) {
            throw ConnectionError.rpc(code: 409, message: "Approval #7 is already rejected")
        }
        XCTAssertEqual(other.line, "That one was already declined.")
        XCTAssertTrue(other.decided)
        XCTAssertFalse(other.asAsked)
        let expired = await VoiceCallController.answered(approve: false, stored: { .expired }) { throw Down() }
        XCTAssertEqual(expired.line, "That one had expired.")
    }

    /// A half-open connection never answers the decide call: the call says it couldn't, and the card answers again.
    @MainActor
    func testAnApprovalAnswerThatNeverComesBackGivesUp() async {
        let hung = await VoiceCallController.answered(approve: true) {
            try await Session.within(0.2) { try await Task.sleep(nanoseconds: 30_000_000_000) }
        }
        XCTAssertEqual(hung.line, "I couldn't answer that. Your assistant didn't answer in time. Try again in a moment.")
        XCTAssertFalse(hung.decided)
        // An answer in time is the answer.
        let quick = await VoiceCallController.answered(approve: true) { try await Session.within(5) {} }
        XCTAssertEqual(quick.line, "Okay.")
    }

    /// The answer's time starts once connected: a slow reconnect isn't "didn't answer in time" (the answer would
    /// still go once connected, after the call said it couldn't).
    @MainActor
    func testAnApprovalAnswersTimeDoesntCountTheWaitForTheConnection() async {
        let s = Session(credentials: ServerCredentials(serverId: "s", name: "Muse", token: "t", addresses: ["ws://127.0.0.1:1"], fingerprint: "f"))
        s.hostedForTests = true
        s.hostedWakeGrace = 1 // still connecting: the connection gives up after this
        let r = await VoiceCallController.answered(approve: true) { try await s.decide(7, approve: true, within: 0.2) }
        XCTAssertEqual(r.line, "Your assistant is still waking up. Answer again in a moment.", "not \"didn't answer in time\"")
        XCTAssertFalse(r.decided)
    }

    /// A voice answer that reaches the assistant after the call gave up on it never counts (owner, 2026-12-08): it's
    /// withdrawn, the call says it couldn't once the assistant confirms, and the card stays pending; answered again in
    /// time, it counts. Against the real test server, the decide sent late as over a slow link.
    @MainActor
    func testALateVoiceAnswerIsWithdrawnAndNeverCounts() async throws {
        let server = try TestServer()
        defer { server.stop() }
        let s = Session(credentials: server.hostCredentials)
        s.start()
        defer { s.stop() }
        try await eventually(15, "connected") { s.isConnected }
        let chat = try await s.createChat(title: "Call")
        try await s.send("run:git push origin main", in: chat.id)
        try await eventually(60, "the card") { !s.pendingApprovals.isEmpty }
        let id = try XCTUnwrap(s.pendingApprovals.first?.id)
        let status = { s.approvals.first { $0.id == id }?.status }

        s.decideLatency = 1.5
        let late = await VoiceCallController.answered(approve: true, stored: status) { try await s.decide(id, approve: true, within: 0.3) }
        XCTAssertEqual(late.line, "I couldn't answer that. Your assistant didn't answer in time. Try again in a moment.")
        XCTAssertFalse(late.decided)
        try await Task.sleep(nanoseconds: 2_500_000_000) // the late decide has reached the server by now
        let onServer = try await s.connectedNow().approvals(pendingOnly: true).map(\.id)
        XCTAssertTrue(onServer.contains(id), "the late yes didn't count")
        XCTAssertEqual(status(), .pending)

        s.decideLatency = 0
        let quick = await VoiceCallController.answered(approve: true, stored: status) { try await s.decide(id, approve: true, within: 5) }
        XCTAssertEqual(quick.line, "Okay.")
        try await eventually(5, "approved") { status() == .approved }
    }

    /// The connection drops while a voice answer is on its way (it reached the assistant, its reply is lost): it's
    /// withdrawn like a late one, so the call never says it couldn't while the card ends up approved.
    @MainActor
    func testAVoiceAnswerWhoseConnectionDropsIsWithdrawnNotCouldnt() async throws {
        let server = try TestServer()
        defer { server.stop() }
        let s = Session(credentials: server.hostCredentials)
        s.start()
        defer { s.stop() }
        try await eventually(15, "connected") { s.isConnected }
        let chat = try await s.createChat(title: "Call")
        try await s.send("run:git push origin main", in: chat.id)
        try await eventually(60, "the card") { !s.pendingApprovals.isEmpty }
        let id = try XCTUnwrap(s.pendingApprovals.first?.id)

        s.decideReplyLatency = 1.5
        let dropped = Task { @MainActor in
            // The card's event is lost with the connection too: only the withdrawal tells.
            await VoiceCallController.answered(approve: true, stored: { nil }) { try await s.decide(id, approve: true, within: 5) }
        }
        try await Task.sleep(nanoseconds: 700_000_000) // the yes has reached the assistant; its reply hasn't come back
        s.connection?.close()
        let r = await dropped.value
        XCTAssertFalse(r.line.hasPrefix("I couldn't"), r.line)
        XCTAssertEqual(r.line, "Okay.")
        XCTAssertTrue(r.decided)
        let onServer = try await s.connectedNow().approvals(pendingOnly: false).first { $0.id == id }?.status
        XCTAssertEqual(onServer, .approved)
    }

    /// A late answer the server can't withdraw: an older server (no approvals.withdraw) says it couldn't at once, as
    /// before; one that already counted says "Okay."; no answer to the withdrawal either is never "couldn't".
    @MainActor
    func testALateAnswerOnAnOlderServerOrWithNoAnswerAtAll() async throws {
        var tries = 0
        let old = try await Session.withdrawLate(0.2, retry: { tries += 1 }) {
            throw ConnectionError.rpc(code: -32601, message: "Unknown method approvals.withdraw")
        }
        XCTAssertNil(old, "an older server: as before")
        XCTAssertEqual(tries, 1)

        let approved = approval(7, "x", status: .approved)
        let counted = try await Session.withdrawLate(0.2, retry: {}) { approved }
        XCTAssertEqual(counted?.status, .approved)
        let okay = await VoiceCallController.answered(approve: true, stored: { counted?.status }) { throw RelayError.refused("timeout") }
        XCTAssertEqual(okay.line, "Okay.")

        tries = 0
        let silent = await VoiceCallController.answered(approve: true) {
            _ = try await Session.withdrawLate(0.1, retry: { tries += 1 }) { try await Task.sleep(nanoseconds: 30_000_000_000); return approved }
        }
        XCTAssertEqual(tries, 2, "the withdrawal's time is capped: a call waits at most about 45 s for an answer")
        XCTAssertEqual(silent.line, "Your assistant isn't answering, so I can't tell yet if that went through.")
        XCTAssertFalse(silent.decided, "it can be answered again")
    }

    /// A voice answer while the assistant dozes waits for the wake only as long as an answer may take (15 s on a
    /// call), then says it couldn't, and is never sent: not "One moment." to every yes for the whole wake.
    @MainActor
    func testAVoiceAnswerWaitsForADozingAssistantOnlySoLong() async throws {
        let server = try TestServer()
        defer { server.stop() }
        let s = Session(credentials: server.hostCredentials)
        s.hostedForTests = true
        s.hostedWakeGrace = 20
        var dials = 0
        let endpoint = try XCTUnwrap(server.hostCredentials.endpoints.first)
        s.dial = {
            dials += 1
            if dials > 1 { throw ConnectionError.relayUnreachable(RelayError.refused("asleep").errorDescription!) }
            let c = Connection(endpoint: endpoint)
            try await c.open()
            return c
        }
        s.start()
        defer { s.stop() }
        try await eventually(15, "connected") { s.state == .connected }
        server.sayGoodnight()
        try await eventually(5, "dozing") { s.state == .dozing }

        let started = Date()
        let r = await VoiceCallController.answered(approve: true) { try await s.decide(7, approve: true, within: 0.5) }
        XCTAssertLessThan(Date().timeIntervalSince(started), 5, "not the whole wake")
        XCTAssertEqual(r.line, "Your assistant is still waking up. Answer again in a moment.")
        XCTAssertFalse(r.decided)
    }

    @MainActor
    func eventually(_ timeout: TimeInterval, _ what: String, _ cond: @escaping @MainActor () -> Bool) async throws {
        let deadline = Date().addingTimeInterval(timeout)
        while !cond() {
            if Date() > deadline { return XCTFail("Timed out waiting for \(what)") }
            try await Task.sleep(nanoseconds: 50_000_000)
        }
    }

    /// A word said over the assistant ("yes") is kept to send once it's done; its own word coming back isn't.
    func testAShortReplyOverTheAssistantIsKeptButItsEchoIsNot() {
        let saying = ["It is midnight in London."]
        XCTAssertFalse(BargeIn.isUser("yes", saying: saying), "too short to cut in")
        XCTAssertFalse(BargeIn.isEcho("yes", saying: saying))
        XCTAssertFalse(BargeIn.isEcho("yes send it", saying: saying))
        XCTAssertTrue(BargeIn.isEcho("London", saying: saying))
        XCTAssertTrue(BargeIn.isEcho("in London", saying: saying))
    }

    /// Recognition can split the assistant's word in its echo ("tomorrow" as "to morrow", the synthetic check with a
    /// loud echo): the pieces are its own, not the user cutting in. The user's own words still are.
    func testASplitWordOfItsOwnIsStillItsEcho() {
        let reply = ["Your meeting is at the library tomorrow morning."]
        XCTAssertFalse(BargeIn.isUser("your meeting is at the library to morrow morning", saying: reply))
        XCTAssertFalse(BargeIn.isUser("to morrow", saying: reply))
        XCTAssertTrue(BargeIn.isUser("your meeting change the subject", saying: reply))
        XCTAssertTrue(BargeIn.isUser("stop", saying: reply))
    }

    /// The call screen shows the oldest approval waiting in this chat or its workers, whatever order they arrive in;
    /// one decided makes way for the next, and other chats' never show.
    func testTheCallScreenShowsTheOldestWaitingApproval() {
        var worker = approval(5, "Book the table")
        worker.chatId = "w1"
        worker.parentChatId = "c1"
        let all = [approval(9, "Other chat", chat: "c2"), approval(8, "Turn on full access", critical: true), worker, approval(7, "Send it")]
        XCTAssertEqual(CallFollower.onScreen(all, chatId: "c1")?.id, 5)
        let decided = all.map { a in var a = a; if a.id == 5 { a.status = .approved }; return a }
        XCTAssertEqual(CallFollower.onScreen(decided, chatId: "c1")?.id, 7)
        XCTAssertNil(CallFollower.onScreen([approval(9, "Other chat", chat: "c2")], chatId: "c1"))
    }

    // MARK: Cutting in by voice level

    /// A voice louder than half the assistant's loudest recent playback, above room level, for 120 ms: never its
    /// echo (always quieter), never a click, never the room.
    func testAVoiceOverTheReplyCountsAfterAMomentAndItsEchoNever() {
        var d = DoubleTalk()
        for i in 0..<20 { XCTAssertFalse(d.heard(near: 0.2, far: 0.5, at: Double(i) * 0.02), "a loud echo") }
        XCTAssertFalse(d.heard(near: 0.005, far: 0, at: 1), "the room between sentences")
        XCTAssertFalse(d.heard(near: 0.3, far: 0.5, at: 2))
        XCTAssertFalse(d.heard(near: 0.3, far: 0.5, at: 2.1), "not yet 120 ms")
        XCTAssertTrue(d.heard(near: 0.3, far: 0.5, at: 2.12))
        XCTAssertFalse(d.heard(near: 0.1, far: 0.5, at: 2.14), "it stopped")
        XCTAssertFalse(d.heard(near: 0.3, far: 0.5, at: 2.2), "and starts counting again")
        XCTAssertFalse(d.heard(near: 0.004, far: 0, at: 2.5), "the room")
        XCTAssertFalse(d.heard(near: 0.9, far: 0, at: 3))
        XCTAssertFalse(d.heard(near: 0.9, far: 0, at: 3.06), "a click")
        XCTAssertFalse(d.heard(near: 0.004, far: 0, at: 3.2), "quiet again")
    }

    func testPlaybackLoudnessIsMeasuredEvery20ms() throws {
        let format = AVAudioFormat(standardFormatWithSampleRate: 24_000, channels: 1)!
        let b = try XCTUnwrap(AVAudioPCMBuffer(pcmFormat: format, frameCapacity: 960))
        b.frameLength = 960
        for i in 0..<960 { b.floatChannelData![0][i] = i < 480 ? 0.5 : 0 }
        XCTAssertEqual(CallAudio.frameRMS(b, every: 0.02), [0.5, 0])
        XCTAssertEqual(Double(CallAudio.rms(b)), 0.125.squareRoot(), accuracy: 1e-6)
    }

    // MARK: Timings in the log

    /// One line a turn, durations only: end of words to the final, send to the first sentence playing, the gaps, the
    /// voice over the reply to its stop. A voice that only dipped the reply isn't a stop.
    func testATurnsTimingsAreOneLineOfDurations() {
        let t = Date(timeIntervalSince1970: 0)
        var c = CallTimings()
        XCTAssertNil(c.line())
        c.partial(at: t)
        c.turn(at: t + 0.32)
        c.sent(at: t + 0.33)
        c.playbackStarted(gap: nil, at: t + 1.33)
        c.playbackStarted(gap: 0.04, at: t + 3)
        c.voice(at: t + 3.5)
        c.voiceIgnored()
        c.playbackStarted(gap: 0.12, at: t + 5)
        c.voice(at: t + 5.5)
        c.voice(at: t + 5.6)
        c.stopped(at: t + 5.9)
        c.partial(at: t + 6) // the next words, already coming in
        XCTAssertEqual(c.line(), "call turn: final=320ms reply=1000ms gaps=2 maxGap=120ms voices=3 voiceToStop=400ms")
        c.turn(at: t + 6.5)
        c.loudest(0.4)
        c.loudest(nil)
        c.loudest(1.25)
        XCTAssertEqual(c.line(), "call turn: final=500ms micOverPlayback=1.25")
        XCTAssertNil(c.line())
        // A voice that paused the reply: it went on without words, or words stopped it.
        c.voice(at: t + 10)
        c.paused(at: t + 10)
        c.resumed(at: t + 11.5)
        c.voiceIgnored()
        XCTAssertEqual(c.line(), "call turn: voices=1 paused resumedAfter=1500ms")
        c.voice(at: t + 20)
        c.paused(at: t + 20)
        c.stopped(at: t + 20.6)
        XCTAssertEqual(c.line(), "call turn: voices=1 paused voiceToStop=600ms")
    }

    func testInterruptingDropsTheRestOfTheReply() {
        let t0 = Date(timeIntervalSince1970: 0)
        var f = CallFollower(chatId: "c1", after: nil)
        f.userSent("u1")
        var m = [msg("u1", .user, "tell me"), msg("a1", .agent, "One. Two", .streaming)]
        XCTAssertEqual(f.update(messages: m, approvals: [], now: t0), [.say("One.")])
        f.interrupted(m)
        m[1] = msg("a1", .agent, "One. Two. Three. Four", .streaming)
        XCTAssertEqual(f.update(messages: m, approvals: [], now: t0), [])
        m[1] = msg("a1", .agent, "One. Two. Three. Four.")
        XCTAssertEqual(f.update(messages: m, approvals: [], now: t0), [.turnDone])
        f.userSent("u2")
        XCTAssertEqual(f.update(messages: m + [msg("u2", .user, "stop")], approvals: [], now: t0), [])
    }

    // MARK: A call's message says so

    func testACallsMessageIsSentViaCallAndATypedOneIsNot() throws {
        func json(_ p: SendParams) throws -> [String: Any] { try JSONSerialization.jsonObject(with: JSONEncoder().encode(p)) as! [String: Any] }
        XCTAssertEqual(try json(SendParams(chatId: "c", text: "hi", attachmentIds: [], timeZone: "UTC", via: "call"))["via"] as? String, "call")
        XCTAssertNil(try json(SendParams(chatId: "c", text: "hi", attachmentIds: [], timeZone: "UTC"))["via"])
    }

    // MARK: Siri's "Call KrewBot"

    func testCallActionWaitsForTheConnectionAndSaysHowToTurnCallsOn() {
        XCTAssertEqual(PendingStep.next(.call, mainChat: "m", state: .connecting, browsers: [], voiceCallsOn: true), .wait)
        XCTAssertEqual(PendingStep.next(.call, mainChat: "m", state: .connected, browsers: [], voiceCallsOn: true), .call(mainChat: "m"))
        XCTAssertEqual(PendingStep.next(.call, mainChat: "m", state: .connected, browsers: [], voiceCallsOn: false), .callOff)
        XCTAssertEqual(PendingStep.next(.call, mainChat: nil, state: .connected, browsers: [], voiceCallsOn: true), .wait)
    }

    // MARK: Voices and the models' copy

    func testSettingsOffersExactlyTheVoicesInTheModelSet() {
        XCTAssertEqual(VoiceSettingsInfo.voices.map(\.id), VoiceModelSet.voices)
        XCTAssertEqual(VoiceSettingsInfo().voice, VoiceModelSet.defaultVoice)
    }

    func testAManifestPathStaysInsideTheSetsFolder() {
        let root = URL(fileURLWithPath: "/tmp/set")
        XCTAssertEqual(VoiceModelDownloader.safePath("asr/a/b.bin", in: root)?.path, "/tmp/set/asr/a/b.bin")
        XCTAssertEqual(VoiceModelDownloader.safePath("tts/.fluidaudio-revision", in: root)?.path, "/tmp/set/tts/.fluidaudio-revision")
        XCTAssertNil(VoiceModelDownloader.safePath("../x", in: root))
        XCTAssertNil(VoiceModelDownloader.safePath("a/../../x", in: root))
        XCTAssertNil(VoiceModelDownloader.safePath("/etc/passwd", in: root))
        XCTAssertNil(VoiceModelDownloader.safePath("", in: root))
    }

    /// The manifest is used only as pinned: today's served copy (checked in) hashes to the pin; another manifest, one
    /// for another set, or a version that's a path needs a newer app; a page that isn't a manifest is a network error.
    func testOnlyThePinnedManifestIsUsed() throws {
        let repo = URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent()
            .deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
        let copy = try Data(contentsOf: repo.appendingPathComponent("updates/models/\(VoiceModelSet.version)/manifest.json"))
        let manifest = try VoiceModelDownloader.pinned(copy)
        XCTAssertEqual(manifest.version, VoiceModelSet.version)
        XCTAssertFalse(manifest.files.isEmpty)

        func error(_ data: Data, sha256: String? = nil, version: String = VoiceModelSet.version) -> String? {
            let pin = sha256 ?? SHA256.hash(data: data).map { String(format: "%02x", $0) }.joined()
            do { _ = try VoiceModelDownloader.pinned(data, sha256: pin, version: version); return nil } catch {
                return VoiceModelDownloader.describe(error)
            }
        }
        let update = "Voice calls need a newer KrewBot. Update the app."
        var changed = manifest
        changed.files[0].sha256 = String(repeating: "0", count: 64)
        XCTAssertEqual(error(try JSONEncoder().encode(changed), sha256: VoiceModelSet.manifestSHA256), update)
        let escape = try JSONEncoder().encode(VoiceModelManifest(version: "../../../LaunchAgents", files: manifest.files))
        XCTAssertEqual(error(escape, version: "../../../LaunchAgents"), update, "a version that's a path, even pinned")
        XCTAssertEqual(error(try JSONEncoder().encode(VoiceModelManifest(version: "fluidaudio-9", files: []))), update, "another set")
        XCTAssertEqual(error(Data("<html>Sign in to the Wi-Fi</html>".utf8)), "The voice download couldn't reach KrewBot. It'll try again.")
        for bad in ["", ".hidden", "a..b", "a/b", "a b", "é"] { XCTAssertFalse(VoiceModelDownloader.plainVersion(bad), bad) }
        XCTAssertTrue(VoiceModelDownloader.plainVersion(VoiceModelSet.version))
    }

    func testAFileIsKeptOnlyWithTheRightSizeAndHash() throws {
        let dir = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: dir) }
        let f = dir.appendingPathComponent("w.bin")
        try Data("hello".utf8).write(to: f)
        let sha = "2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824"
        XCTAssertTrue(VoiceModelDownloader.matches(f, .init(path: "w.bin", size: 5, sha256: sha)))
        XCTAssertFalse(VoiceModelDownloader.matches(f, .init(path: "w.bin", size: 6, sha256: sha)))
        XCTAssertFalse(VoiceModelDownloader.matches(f, .init(path: "w.bin", size: 5, sha256: String(repeating: "0", count: 64))))
        XCTAssertFalse(VoiceModelDownloader.matches(dir.appendingPathComponent("none"), .init(path: "none", size: 5, sha256: sha)))
    }

    // MARK: Microphone (TestFlight 2026-12-01: "Listening", a flat bar, no reply)

    private func sine(_ format: AVAudioFormat, seconds: Double = 0.1) -> AVAudioPCMBuffer {
        let n = AVAudioFrameCount(format.sampleRate * seconds)
        let b = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: n)!
        b.frameLength = n
        for c in 0..<Int(format.channelCount) {
            for i in 0..<Int(n) {
                let v = sin(2 * Double.pi * 440 * Double(i) / format.sampleRate) * 0.5
                if let f = b.floatChannelData { f[c][i] = Float(v) }
                if let s = b.int16ChannelData { s[c][i] = Int16(v * 32767) }
            }
        }
        return b
    }

    func testAnInt16MicrophoneBufferIsHeardAfterConversion() throws {
        let int16 = AVAudioFormat(commonFormat: .pcmFormatInt16, sampleRate: 48_000, channels: 1, interleaved: false)!
        let raw = sine(int16)
        XCTAssertEqual(CallAudio.level(raw), 0, "read as floats, an Int16 buffer is silence: the flat bar")
        let heard = try XCTUnwrap(MicFormat.Converter().convert(raw))
        XCTAssertEqual(heard.format, MicFormat.listen)
        XCTAssertGreaterThan(CallAudio.level(heard), 0.5)
        XCTAssertGreaterThan(CallAudio.peak(heard), 0.3)
        XCTAssertGreaterThan(heard.frameLength, 1200, "a stream: the resampler holds a few ms for the next buffer")
    }

    func testASeveralChannelMicrophoneBufferBecomesMono16k() throws {
        let stereo = AVAudioFormat(standardFormatWithSampleRate: 48_000, channels: 2)!
        let heard = try XCTUnwrap(MicFormat.Converter().convert(sine(stereo)))
        XCTAssertEqual(heard.format.channelCount, 1)
        XCTAssertEqual(heard.format.sampleRate, 16_000)
        XCTAssertGreaterThan(CallAudio.peak(heard), 0.3)
    }

    func testTheConverterKeepsWorkingAcrossBuffers() throws {
        let f = AVAudioFormat(standardFormatWithSampleRate: 48_000, channels: 1)!
        let c = MicFormat.Converter()
        var frames = 0
        for _ in 0..<10 {
            let out = try XCTUnwrap(c.convert(sine(f)))
            XCTAssertGreaterThan(CallAudio.peak(out), 0.3)
            frames += Int(out.frameLength)
        }
        XCTAssertEqual(Double(frames), 16_000, accuracy: 400, "one second in, about one second out")
    }

    func testWhatsHeardJustAfterTheAssistantSpeaksIsItsOwnEcho() {
        let done = Date(timeIntervalSince1970: 1_000)
        XCTAssertTrue(EchoTail.hears(at: done, doneSpeakingAt: nil), "before it ever spoke")
        XCTAssertFalse(EchoTail.hears(at: done, doneSpeakingAt: done), "the moment it stops")
        XCTAssertFalse(EchoTail.hears(at: done.addingTimeInterval(0.59), doneSpeakingAt: done), "its voice's tail")
        XCTAssertTrue(EchoTail.hears(at: done.addingTimeInterval(0.6), doneSpeakingAt: done), "the user answering")
    }

    func testASilentMicrophoneIsRetriedThenTheCallEnds() {
        var health = MicHealth()
        XCTAssertEqual(MicCheck.decide(health, retried: false), .retry, "nothing at all")
        health.buffers = 90
        XCTAssertEqual(MicCheck.decide(health, retried: false), .retry, "digital zeros")
        XCTAssertEqual(MicCheck.decide(health, retried: true), .giveUp)
        health.peak = 0.002
        XCTAssertEqual(MicCheck.decide(health, retried: false), .fine, "a quiet room is fine")
        XCTAssertEqual(MicCheck.decide(health, retried: true), .fine)
    }

    // MARK: The published model set

    /// Downloads nothing: point KREWBOT_VOICE_MODELS at a folder holding the set (apps/scripts/voice-models.sh builds
    /// one). The voice must make sound: Kokoro loaded "Ready" and rendered silence (2026-12-02).
    func testThePublishedModelSetLoadsAndSpeaks() async throws {
        guard let dir = ProcessInfo.processInfo.environment["KREWBOT_VOICE_MODELS"] else { throw XCTSkip("set KREWBOT_VOICE_MODELS") }
        let models = try await VoiceModelSet.load(root: URL(fileURLWithPath: dir, isDirectory: true))
        for voice in VoiceModelSet.voices {
            let buffers = try await PocketSpeaker(tts: models.tts, voice: voice).audio(for: "Let me take a look at your calendar.")
            let seconds = buffers.reduce(0.0) { $0 + Double($1.frameLength) / $1.format.sampleRate }
            XCTAssertGreaterThan(seconds, 1, voice)
            XCTAssertGreaterThan(buffers.map { CallAudio.peak($0) }.max() ?? 0, 0.05, "\(voice) is silent")
        }
    }

    // MARK: CallKit

    /// CallKit refuses an app's outgoing call unless the app declares voip (TestFlight 2026-12-01: every call ended
    /// at once with "The call couldn't start.").
    func testTheIPhoneAppDeclaresTheBackgroundModesACallNeeds() throws {
        let yml = URL(fileURLWithPath: #filePath).deletingLastPathComponent().appendingPathComponent("../../../project.yml")
        let text = try String(contentsOf: yml, encoding: .utf8)
        let ios = try XCTUnwrap(text.components(separatedBy: "\n  LocalMuseiOS:").dropFirst().first).components(separatedBy: "\n  Local").first ?? ""
        let line = try XCTUnwrap(ios.split(separator: "\n").first { $0.contains("UIBackgroundModes:") })
        XCTAssertTrue(line.contains("voip"), "CallKit needs voip: \(line)")
        XCTAssertTrue(line.contains("audio"), "a locked call needs audio: \(line)")
    }

    // MARK: Alpha

    func testCallsAreOffUntilTheAlphaFeatureIsOn() throws {
        func info(_ alpha: [[String: Any]]?) throws -> ServerInfo {
            var i = try JSONSerialization.jsonObject(with: Data(contentsOf: FixtureTests.dir.appendingPathComponent("server-info.json"))) as! [String: Any]
            if let alpha { i["alpha"] = alpha } else { i.removeValue(forKey: "alpha") }
            return try JSONDecoder().decode(ServerInfo.self, from: JSONSerialization.data(withJSONObject: i))
        }
        XCTAssertFalse(VoiceCalls.isOn(in: nil))
        XCTAssertFalse(VoiceCalls.isOn(in: try info([["id": "voiceCalls", "title": "Voice calls", "description": "d", "enabled": false]])))
        XCTAssertTrue(VoiceCalls.isOn(in: try info([["id": "voiceCalls", "title": "Voice calls", "description": "d", "enabled": true]])))
    }
}
