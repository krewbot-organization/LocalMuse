// Voice calls (design §16, V1–V10): the parts of a call with no audio. The reply is cut into sentences as it
// streams, each said once; tool work gets one short status line, never on top of speech; approvals are read aloud
// once and Ask-only ones say they need a tap; a short yes or no answers, anything longer is a new message.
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

    // MARK: Status lines

    func testStatusLineFromTheToolName() {
        XCTAssertEqual(ToolStatusLine.line(for: "Search the web"), "Searching the web…")
        XCTAssertEqual(ToolStatusLine.line(for: "Read a web page"), "Reading a web page…")
        XCTAssertEqual(ToolStatusLine.line(for: "Run a command"), "Running a command…")
        XCTAssertEqual(ToolStatusLine.line(for: "Create a calendar event"), "Creating a calendar event…")
        XCTAssertEqual(ToolStatusLine.line(for: "Ask the user for a secret"), "Asking you for a secret…")
        XCTAssertEqual(ToolStatusLine.line(for: "list issues (linear)"), "Listing issues…")
        XCTAssertEqual(ToolStatusLine.line(for: "KrewBot's status"), "One moment…")
        XCTAssertEqual(ToolStatusLine.line(for: "Let KrewBot use Calendar?"), "One moment…")
    }

    // MARK: Yes or no

    func testShortYesOrNo() {
        XCTAssertEqual(VoiceAnswer.parse("Yes."), .yes)
        XCTAssertEqual(VoiceAnswer.parse("Yeah, go ahead"), .yes)
        XCTAssertEqual(VoiceAnswer.parse("okay"), .yes)
        XCTAssertEqual(VoiceAnswer.parse("No"), .no)
        XCTAssertEqual(VoiceAnswer.parse("Don’t send it"), .no)
        XCTAssertEqual(VoiceAnswer.parse("yes, no wait"), .no)
        XCTAssertEqual(VoiceAnswer.parse("Not now"), .no)
        XCTAssertNil(VoiceAnswer.parse("what's on my calendar"))
        XCTAssertNil(VoiceAnswer.parse("yes and also tell her I'll be late tomorrow"))
        XCTAssertNil(VoiceAnswer.parse(""))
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

    func testOneStatusPerToolAndNotRightAfterSpeech() {
        let t0 = Date(timeIntervalSince1970: 100)
        var f = CallFollower(chatId: "c1", after: nil)
        f.userSent("u1")
        var m = [msg("u1", .user, "check"), msg("a1", .agent, "", .streaming, tools: [tool("t1", "Search the web")])]
        XCTAssertEqual(f.update(messages: m, approvals: [], now: t0), [.status("Searching the web…")])
        m[1] = msg("a1", .agent, "", .streaming, tools: [tool("t1", "Search the web"), tool("t2", "Read a web page")])
        // Too soon after the last status: nothing, and t2 isn't said later either.
        XCTAssertEqual(f.update(messages: m, approvals: [], now: t0 + 1), [])
        m[1] = msg("a1", .agent, "", .streaming, tools: [tool("t1", "Search the web"), tool("t2", "Read a web page"), tool("t3", "Read a web page")])
        XCTAssertEqual(f.update(messages: m, approvals: [], now: t0 + 10), [.status("Reading a web page…")])
    }

    func testApprovalsReadOnceAskOnlyNeedsATapAndTheTurnWaitsForThem() {
        let t0 = Date(timeIntervalSince1970: 0)
        var f = CallFollower(chatId: "c1", after: nil)
        f.userSent("u1")
        let m = [msg("u1", .user, "send it"), msg("a1", .agent, "Drafted it.")]
        let pending = [approval(7, "Send the report to Ana."), approval(8, "Turn on full access", critical: true), approval(9, "Other chat", chat: "c2")]
        XCTAssertEqual(f.update(messages: m, approvals: pending, now: t0), [
            .say("Drafted it."),
            .approval(id: 7, prompt: "Okay to send the report to Ana?", byVoice: true),
            .approval(id: 8, prompt: "I need your OK to turn on full access. That one needs a tap on your screen.", byVoice: false),
        ])
        XCTAssertEqual(f.update(messages: m, approvals: pending, now: t0), [])
        let decided = [approval(7, "Send the report to Ana.", status: .approved), approval(8, "x", critical: true, status: .approved)]
        XCTAssertEqual(f.update(messages: m, approvals: decided, now: t0), [.turnDone])
    }

    func testInterruptingDropsTheRestOfTheReply() {
        let t0 = Date(timeIntervalSince1970: 0)
        var f = CallFollower(chatId: "c1", after: nil)
        f.userSent("u1")
        var m = [msg("u1", .user, "tell me"), msg("a1", .agent, "One. Two", .streaming)]
        XCTAssertEqual(f.update(messages: m, approvals: [], now: t0), [.say("One.")])
        f.interrupted(m)
        m[1] = msg("a1", .agent, "One. Two. Three.")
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
