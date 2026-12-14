// The small pieces of screen logic that decide what the user sees: reminder notifications, snooze times,
// Feed day titles and Tracking order. Real schedule JSON from the protocol fixtures.
import XCTest
import SwiftUI
import UserNotifications
@testable import LocalMuseCore
@testable import LocalMuseUI

final class UILogicTests: XCTestCase {
    /// An approval whose page closed before the user decided offers Try again (owner, 2026-12-05); its card stays open
    /// for it. Not once tried, and not on a card that expired otherwise.
    func testTryAgainOnlyOnACardWhosePageClosed() throws {
        func card(_ extra: String) throws -> Approval {
            try JSONDecoder().decode(Approval.self, from: Data("""
                {"id":4,"chatId":"c1","tool":"browser_click","action":"Click “Place order”","status":"expired",
                 "createdAt":1,"expiresAt":2\(extra)}
                """.utf8))
        }
        XCTAssertTrue(ApprovalCard.offersTryAgain(try card(#","expiredReason":"the page was closed","offersRetry":true"#)))
        XCTAssertFalse(ApprovalCard.offersTryAgain(try card(#","expiredReason":"the page was closed""#)), "tried already")
        XCTAssertFalse(ApprovalCard.offersTryAgain(try card("")), "timed out")
    }

    private func schedule(_ id: String, kind: Schedule.Kind, paused: Bool = false, upcoming: [Date]) -> Schedule {
        Schedule(id: id, kind: kind, title: "Call the bank \(id)", prompt: nil, chatId: "c1", timeZone: TimeZone.current.identifier,
                 when: .cron("0 9 * * *"), paused: paused, nextRunAt: nil, lastRunAt: nil,
                 upcoming: upcoming.map { Int64($0.timeIntervalSince1970 * 1000) }, createdAt: 0)
    }

    /// The main chat's divider after Start fresh says so, with the day it happened.
    func testStartedFreshDividerSaysWhen() {
        let day = Date(timeIntervalSince1970: 1_796_644_800) // 2026-12-07
        XCTAssertEqual(StartedFreshDivider.label(day), "Started fresh · \(day.formatted(date: .abbreviated, time: .omitted))")
        XCTAssertTrue(StartedFreshDivider.label(day).contains("2026"))
    }

    /// Beta feedback, 2026-11-25: after a pause the recognizer starts a new segment with only the new words;
    /// what was said before stays, and the recognizer's own revisions of a segment don't duplicate it.
    @MainActor
    func testDictationKeepsWhatWasSaidBeforeAPause() {
        // Feed partial results as the recognizer sends them; the box shows `committed + segment`.
        func dictate(_ results: [String]) -> String {
            var committed = "", segment = ""
            for r in results { (committed, segment) = Dictation.merge(committed: committed, segment: segment, result: r) }
            return Dictation.join(committed, segment)
        }
        // Spoken slowly: the second segment's results hold only its own words.
        XCTAssertEqual(dictate(["Book a", "Book a table", "Book a table for two", "at", "at eight", "at eight tonight"]),
                       "Book a table for two at eight tonight")
        // Revisions within a segment replace it, never add to it.
        XCTAssertEqual(dictate(["I want", "I wanted", "I wanted to go"]), "I wanted to go")
        XCTAssertEqual(dictate(["Hi", "High", "High there"]), "High there")
        // A one-word segment, then a longer one after a pause: both kept.
        XCTAssertEqual(dictate(["Hi", "Then I'll", "Then I'll call you"]), "Hi Then I'll call you")
        // Three segments, in Italian, as the tester spoke.
        XCTAssertEqual(dictate(["Ciao", "Ciao Marco", "domani", "domani alle", "dieci"]), "Ciao Marco domani alle dieci")
    }

    /// Models are shown by name; IDs that aren't Claude's stay as they are.
    func testModelDisplayNames() {
        XCTAssertEqual(ModelProvider.displayName("claude-opus-5-5"), "Claude Opus 5.5")
        XCTAssertEqual(ModelProvider.displayName("claude-fable-5"), "Claude Fable 5")
        XCTAssertEqual(ModelProvider.displayName("claude-sonnet-5-5-20260928"), "claude-sonnet-5-5-20260928")
        XCTAssertEqual(ModelProvider.displayName("gpt-5"), "gpt-5")
        XCTAssertEqual(ModelProvider.displayName("anthropic/claude-opus-5-5"), "anthropic/claude-opus-5-5")
    }

    /// Owner, 2026-12-02: changing the model on a ChatGPT plan asked to sign in again. Signed in, its models are a menu
    /// like Claude's, and another one saves with the sign-in kept; before signing in, only the sign-in completes it.
    func testChatGPTPlanPicksAnotherModelWithoutSigningInAgain() {
        XCTAssertTrue(ModelProvider.chatgptSubscription.picksFromList)
        XCTAssertFalse(ModelProvider.chatgptSubscription.offersDefaultModel) // the plan always names a model
        XCTAssertTrue(ModelProvider.claudeSubscription.offersDefaultModel)
        var signedIn = ModelChoice(provider: .chatgptSubscription, model: "gpt-6.1-sol", saved: .chatgptSubscription)
        XCTAssertTrue(signedIn.isComplete)
        signedIn.model = ""
        XCTAssertFalse(signedIn.isComplete)
        XCTAssertFalse(ModelChoice(provider: .chatgptSubscription, model: "gpt-6.1-sol", saved: .claudeSubscription).isComplete)
        XCTAssertFalse(ModelChoice(provider: .chatgptSubscription, model: "gpt-6.1-sol").isComplete)
        // Background work left at Default runs on the chats' model (as the server does), else the provider's own.
        XCTAssertEqual(ModelProvider.chatgptSubscription.fastModelDefault(chats: "gpt-6.1-sol"), "gpt-6.1-sol")
        XCTAssertEqual(ModelProvider.claudeSubscription.fastModelDefault(chats: "claude-opus-5-5"), "claude-haiku-5-5")
        XCTAssertEqual(ModelProvider.opencodeFree.fastModelDefault(chats: ""), "deepseek-v4.1-flash-free")
        XCTAssertNil(ModelProvider.openai.fastModelDefault(chats: " "))
    }

    /// Owner, 2026-12-02: voice calls get their own model. Saved with the provider in use; another provider starts
    /// on its chats' model (a model of one provider doesn't run on another).
    func testVoiceCallModelStaysWithItsProvider() {
        var choice = ModelChoice(provider: .anthropic, model: "claude-opus-5-5", voiceModel: " claude-haiku-5-5 ", saved: .anthropic)
        XCTAssertEqual(choice.voiceModelToSend, "claude-haiku-5-5")
        choice.voiceModel = ""
        XCTAssertNil(choice.voiceModelToSend, "empty: the same as chats")
        choice.voiceModel = "claude-haiku-5-5"
        choice.provider = .openai
        XCTAssertNil(choice.voiceModelToSend)
    }

    /// "Run on this Mac": offered only where a Mac runs the assistant, never hosted; greyed with the reason on a
    /// Mac that can't run it, not shown by a build without its runtime; the first run says the download's size; a model server needs its address.
    func testLocalModelChoices() throws {
        var info = try JSONDecoder().decode(ServerInfo.self, from: Data(contentsOf: FixtureTests.dir.appendingPathComponent("server-info.json")))
        XCTAssertTrue(LocalModelInfo.offers(.macLocal, in: info))
        XCTAssertTrue(LocalModelInfo.offers(.modelServer, in: info))
        var local = try XCTUnwrap(info.localModel)
        XCTAssertEqual(local.pitch, "Private and free. Needs a 14.4 GB download.")
        XCTAssertEqual(LocalModelInfo.size(12_109_566_624), "12.1 GB", "one decimal everywhere")
        local.models[1].downloaded = true
        XCTAssertEqual(local.pitch, "Private and free. Runs on this Mac.")
        // Context length: this Mac greys what its memory has no room for; your model server's are all open.
        XCTAssertEqual(local.context, 65536)
        XCTAssertEqual(local.contextChoices(onThisMac: true).map { "\($0.label) \($0.open)" }, ["32K true", "64K true", "128K false"])
        XCTAssertEqual(local.contextChoices(onThisMac: false).map(\.open), [true, true, true])
        // A Mac with little memory for a model: the caution under Run on this Mac, only where it can run one.
        XCTAssertEqual(local.cautionNote, "Limited memory: replies may be slow. We recommend 24 GB or more.")
        var small = info
        small.localModel?.available = false
        XCTAssertNil(small.localModel?.cautionNote, "a Mac that can't run one gets its reason, not the caution")
        small.localModel?.reason = "This Mac needs at least 18 GB of memory to run a model on it."
        XCTAssertTrue(LocalModelInfo.offers(.macLocal, in: small), "an Intel Mac or one under 18 GB: shown greyed")
        XCTAssertEqual(small.localModel?.pitch, "This Mac needs at least 18 GB of memory to run a model on it.")
        XCTAssertTrue(LocalModelInfo.offers(.modelServer, in: small), "your model server, whatever the Mac's memory")
        small.localModel?.reason = nil
        XCTAssertFalse(LocalModelInfo.offers(.macLocal, in: small), "a build without the runtime: not shown")
        XCTAssertTrue(LocalModelInfo.offers(.modelServer, in: small))
        XCTAssertEqual(local.downloadLine, "Downloading Gemma 4 26B · 6.2 of 14.4 GB · about 12 min", "on any network: no pause")
        // Recommended's background download: one status line, never the chat's card.
        var quiet = local
        quiet.state = "ready"
        quiet.download = nil
        // The provider row says what the model on this Mac is doing (it said "Not used yet" while loaded).
        XCTAssertEqual(quiet.statusLine, "Loaded")
        var idle = quiet
        idle.state = "idle"
        XCTAssertEqual(idle.statusLine, "Loads with your next message")
        XCTAssertNotNil(quiet.upgrade)
        XCTAssertFalse(quiet.isPreparing)
        let total = try XCTUnwrap(local.upgrade?.total)
        local.upgrade?.received = total
        XCTAssertEqual(local.upgradeLine, "Muse Glimmer 30B is ready. It switches in when you're not using it.")
        local.upgrade?.problem = "Not enough free disk space for the newer model. KrewBot tries again later."
        XCTAssertEqual(local.upgradeLine, "Not enough free disk space for the newer model. KrewBot tries again later.")
        XCTAssertEqual(LocalModelInfo.recommendedNote, "KrewBot keeps the model up to date; it may download a new one.")
        XCTAssertEqual(LocalModelInfo.about(30), "less than a minute")
        XCTAssertEqual(LocalModelInfo.about(3900), "about 1 h 5 min")
        XCTAssertEqual(ProviderSheet.heading(info), "Your Claude or ChatGPT plan, an API key, the free models, or a model on your Mac or your own server.")
        XCTAssertEqual(LocalModelInfo.privacyNote, "Private and free: the model runs on this Mac.", "the card's words: search and apps go online")
        info.headless = true
        XCTAssertFalse(LocalModelInfo.offers(.macLocal, in: info), "a container has no Mac")
        XCTAssertTrue(LocalModelInfo.offers(.modelServer, in: info))
        XCTAssertEqual(ProviderSheet.heading(info), "Your Claude or ChatGPT plan, an API key, the free models, or your own model server.")
        info.hosted = true
        XCTAssertFalse(LocalModelInfo.offers(.modelServer, in: info), "never on a hosted assistant")
        XCTAssertEqual(ProviderSheet.heading(info), "Your Claude or ChatGPT plan, an API key, or the free models.")
        info.localModel = nil
        info.hosted = false
        XCTAssertFalse(LocalModelInfo.offers(.macLocal, in: info), "a server from before it")

        XCTAssertTrue(ModelChoice(provider: .macLocal).isComplete, "no key; no model: the recommended one")
        var server = ModelChoice(provider: .modelServer, model: "qwen3:8b")
        XCTAssertFalse(server.isComplete, "needs the server's address")
        server.serverURL = "http://ollama:11434"
        XCTAssertFalse(server.isComplete, "not connected yet: Save would switch to a server that may not answer")
        server.listedServer = "http://other:11434"
        XCTAssertFalse(server.isComplete, "another server listed its models, not this one")
        server.listedServer = "http://ollama:11434"
        XCTAssertTrue(server.isComplete)
    }

    func testPastedKeyBelongsOnlyToTheSelectedProvider() {
        var choice = ModelChoice()
        choice.pick(.google)
        choice.token = "placeholder-only"
        choice.pick(.google)
        XCTAssertTrue(choice.isComplete)
        choice.pick(.openai)
        XCTAssertTrue(choice.token.isEmpty)
        XCTAssertFalse(choice.isComplete)
        choice.pick(.google)
        XCTAssertTrue(choice.token.isEmpty)
    }

    func testLivePicksOnlyReplaceProvisionalModels() throws {
        let list = try JSONDecoder().decode([CatalogModel].self, from: Data("""
            [{"id":"gpt-6.3-sol","name":"Sol","free":false},{"id":"gpt-7-luna","name":"Luna","free":false}]
            """.utf8))
        var choice = ModelChoice()
        choice.pick(.openai)
        let fallback = choice.model
        choice.pick(.google)
        choice.pick(.openai) // Returned before the list arrived.
        choice.recommend(list, for: .openai)
        XCTAssertEqual([choice.model, choice.fastModel], ["gpt-6.3-sol", "gpt-7-luna"])
        choice.model = fallback // Picked explicitly after the list loaded.
        choice.pick(.google)
        let google = choice.model
        choice.recommend(list, for: .openai)
        XCTAssertEqual(choice.model, google)
        choice.pick(.openai)
        choice.recommend(list, for: .openai)
        XCTAssertEqual(choice.model, fallback)
        var saved = ModelChoice(provider: .openai, model: fallback, saved: .openai)
        saved.recommend(list, for: .openai)
        XCTAssertEqual(saved.model, fallback)
    }

    /// Seen on a test Mac: Run on this Mac's model "test" showed in the model server's fields, ready to be saved.
    func testAnotherProviderStartsOnItsOwnModels() {
        var choice = ModelChoice(provider: .macLocal, model: "test", fastModel: "test")
        choice.pick(.modelServer)
        XCTAssertEqual([choice.model, choice.fastModel], ["", ""])
        choice.model = "qwen3:8b"
        choice.pick(.macLocal)
        XCTAssertEqual([choice.model, choice.fastModel], ["test", "test"], "its own come back")
        choice.pick(.modelServer)
        XCTAssertEqual(choice.model, "qwen3:8b")
    }

    /// Seen on a test Mac: a test model set with launchctl setenv never reached the server the app starts.
    func testLocalModelTestingHooksReachTheServer() {
        let env = ["KREWBOT_LOCAL_MODEL_URL": "http://127.0.0.1:8000/m.gguf", "KREWBOT_LOCAL_MODEL_SHA256": "ab",
                   "KREWBOT_LOCAL_MODEL_SIZE": "12",
                   "KREWBOT_LOCAL_MODEL_BASE_URL": "http://127.0.0.1:8000/", "KREWBOT_LLAMA_SERVER_BIN": "/tmp/llama-server",
                   "SECRET": "x", "PATH": "/bin"]
        XCTAssertEqual(LocalModelInfo.testingEnvironment(env), env.filter { $0.key.hasPrefix("KREWBOT_") })
        XCTAssertEqual(LocalModelInfo.testingEnvironment(["PATH": "/bin"]), [:])
    }

    /// Seen live: a reply that said "I'll re-save it now:" and then wrote a long tool call kept its last words
    /// faded for minutes. The fade is for words arriving, not for a message that's merely still going.
    /// Seen on the iPhone: every photo was "Photo.jpeg", and Ask about this sent only that name, so the agent couldn't
    /// tell which. Photos are named by when they were added; Ask about this attaches the attachment itself again.
    func testPhotosHaveTheirOwnNamesAndAskAboutAttachesTheFile() throws {
        let at = Date(timeIntervalSince1970: 1_795_571_112) // 2026-11-25 01:45:12 UTC; named in the local time zone
        XCTAssertEqual(photoName(at: at).count, "Photo 2026-11-25 at 01.45.12".count)
        XCTAssertTrue(photoName(at: at).hasPrefix("Photo 2026-11-2"))
        XCTAssertEqual(photoName(at: at, index: 2), photoName(at: at) + " (2)")
        XCTAssertNotEqual(photoName(at: at), photoName(at: at.addingTimeInterval(1)))

        let photo = try JSONDecoder().decode(LibraryItem.self, from: Data("""
            {"id": "att:0mh8x2k1t0abcdefghijkl", "source": "attachment", "name": "Photo.jpeg", "mime": "image/jpeg",
             "size": 1200, "kind": "image", "modifiedAt": 5}
            """.utf8))
        XCTAssertEqual(photo.attachment?.id, "0mh8x2k1t0abcdefghijkl")
        XCTAssertEqual(photo.attachment?.kind, .image)
        let file = try JSONDecoder().decode(LibraryItem.self, from: Data("""
            {"id": "ws:notes/a.md", "source": "workspace", "name": "a.md", "path": "notes/a.md", "mime": "text/markdown",
             "size": 10, "kind": "file", "modifiedAt": 5}
            """.utf8))
        XCTAssertNil(file.attachment)
    }

    func testChatRewrapsOnlyOnARealWidthChange() {
        XCTAssertFalse(ChatView.widthChanged(from: 800, to: 800.4))
        XCTAssertTrue(ChatView.widthChanged(from: 800, to: 550))
        XCTAssertGreaterThan(ChatView.resizeSettleMs, 0)
    }

    /// Seen on the iPhone: a chat left at the end of a long reply reopened in its middle. At its end (within a
    /// line) it goes back there when the content's height changes; scrolled up to read, it stays put.
    func testAChatAtItsEndStaysThereWhenItsContentIsLaidOutAgain() {
        XCTAssertTrue(ChatView.atEnd(visibleMaxY: 2000, contentHeight: 2000))
        XCTAssertTrue(ChatView.atEnd(visibleMaxY: 1990, contentHeight: 2000))
        XCTAssertFalse(ChatView.atEnd(visibleMaxY: 1200, contentHeight: 2000))
    }

    func testStreamingFadeOnlyWhileWordsArrive() {
        XCTAssertEqual(StreamingMarkdown.fadeTail(visible: 100, count: 100, streaming: true, idle: false), 24)
        XCTAssertEqual(StreamingMarkdown.fadeTail(visible: 100, count: 100, streaming: true, idle: true), 0)
        XCTAssertEqual(StreamingMarkdown.fadeTail(visible: 60, count: 100, streaming: true, idle: true), 24, "still revealing")
        XCTAssertEqual(StreamingMarkdown.fadeTail(visible: 100, count: 100, streaming: false, idle: false), 0)
        XCTAssertEqual(StreamingMarkdown.fadeTail(visible: 10, count: 10, streaming: true, idle: false), 10)
    }

    func testRemindersBecomeOneNotificationPerUpcomingTime() {
        let now = Date(timeIntervalSince1970: 1_800_000_000)
        let past = now.addingTimeInterval(-60), soon = now.addingTimeInterval(3600), later = now.addingTimeInterval(86_400)
        let requests = LocalNotifications.reminderRequests([
            schedule("r1", kind: .reminder, upcoming: [past, later, soon]),
            schedule("r2", kind: .reminder, paused: true, upcoming: [soon]),
            schedule("t1", kind: .task, upcoming: [soon]),
        ], now: now)
        // Past times, paused reminders and tasks (the server runs those) are left out; soonest first.
        XCTAssertEqual(requests.map(\.identifier), ["reminder-r1-\(Int64(soon.timeIntervalSince1970 * 1000))", "reminder-r1-\(Int64(later.timeIntervalSince1970 * 1000))"])
        XCTAssertEqual(requests[0].content.title, "Call the bank r1")
        XCTAssertEqual(requests[0].content.userInfo["chatId"] as? String, "c1")
        let trigger = requests[0].trigger as? UNCalendarNotificationTrigger
        XCTAssertEqual(trigger?.nextTriggerDate(), soon)
        // At most `limit` (iOS keeps 64 pending).
        let many = schedule("r3", kind: .reminder, upcoming: (1...100).map { now.addingTimeInterval(Double($0) * 60) })
        XCTAssertEqual(LocalNotifications.reminderRequests([many], now: now).count, 60)
    }

    func testSnoozeChoices() {
        var cal = Calendar(identifier: .gregorian)
        cal.timeZone = TimeZone(identifier: "America/New_York")!
        let morning = cal.date(from: DateComponents(year: 2026, month: 11, day: 11, hour: 10))! // a Wednesday
        XCTAssertEqual(SnoozeChoice.all(now: morning, calendar: cal).map(\.title), ["This evening", "Tomorrow morning", "Next week"])
        let choices = SnoozeChoice.all(now: morning, calendar: cal)
        XCTAssertEqual(cal.dateComponents([.day, .hour], from: choices[1].until), DateComponents(day: 12, hour: 8))
        XCTAssertEqual(cal.dateComponents([.weekday, .day, .hour], from: choices[2].until), DateComponents(day: 16, hour: 8, weekday: 2))
        let night = cal.date(from: DateComponents(year: 2026, month: 11, day: 11, hour: 20))!
        XCTAssertEqual(SnoozeChoice.all(now: night, calendar: cal).map(\.title), ["Tomorrow morning", "Next week"])
    }

    func testFeedDayTitles() {
        XCTAssertEqual(FeedView.dayTitle(Date()), "Today")
        XCTAssertEqual(FeedView.dayTitle(Date().addingTimeInterval(-86_400)), "Yesterday")
        XCTAssertNotEqual(FeedView.dayTitle(Date().addingTimeInterval(-5 * 86_400)), "Yesterday")
    }

    func testTrackingOrder() throws {
        let base = try JSONDecoder().decode(TrackingItem.self, from: Data(contentsOf: fixture("tracking-item.json")))
        func item(_ id: String, urgent: Bool = false, due: String? = nil, created: Int64 = 0) -> TrackingItem {
            var i = base
            i.id = id; i.urgent = urgent; i.dueDate = due; i.createdAt = created
            return i
        }
        let sorted = [item("plain2", created: 2), item("due-late", due: "2026-12-01"), item("plain1", created: 1),
                      item("due-soon", due: "2026-11-10"), item("urgent", urgent: true)].sorted(by: TrackingView.order)
        XCTAssertEqual(sorted.map(\.id), ["urgent", "due-soon", "due-late", "plain1", "plain2"])
    }

    func testMarkdownTablesBecomeTableBlocks() {
        let text = """
        Here are the flights:

        | Flight | Stops | Price |
        |---|:---:|---:|
        | Alaska | Nonstop | **$466** |
        | Delta \\| Aeromexico | 1 (LAX) |

        Prices from last night.
        """
        let blocks = MuseMarkdown.blocks(text)
        XCTAssertEqual(blocks.count, 3)
        guard case .paragraph("Here are the flights:") = blocks[0] else { return XCTFail("expected the intro paragraph, got \(blocks[0])") }
        guard case .table(let header, let alignments, let rows) = blocks[1] else { return XCTFail("expected a table, got \(blocks[1])") }
        XCTAssertEqual(header, ["Flight", "Stops", "Price"])
        XCTAssertEqual(alignments, [.leading, .center, .trailing])
        // Inline Markdown stays in the cell; an escaped pipe is part of the cell; short rows are padded.
        XCTAssertEqual(rows, [["Alaska", "Nonstop", "**$466**"], ["Delta | Aeromexico", "1 (LAX)", ""]])
        guard case .paragraph("Prices from last night.") = blocks[2] else { return XCTFail("expected the closing paragraph, got \(blocks[2])") }
    }

    /// Models like gpt-oss break lines in a cell with `<br>`: a line break, not the tag as text.
    func testBrInATableCellIsALineBreak() {
        guard case .table(let header, _, let rows) = MuseMarkdown.blocks("""
        | Plan | Notes |
        |---|---|
        | Base | Fast<br>Cheap <br/> Open |
        | Pro | One<BR />two |
        """).first else { return XCTFail("expected a table") }
        XCTAssertEqual(header, ["Plan", "Notes"])
        XCTAssertEqual(rows, [["Base", "Fast\nCheap\nOpen"], ["Pro", "One\ntwo"]])
        // Outside a table, a paragraph is left as written.
        guard case .paragraph("a<br>b") = MuseMarkdown.blocks("a<br>b").first else { return XCTFail("expected a paragraph") }
    }

    #if os(macOS)
    /// A table wider than the bubble scrolls sideways (it was cut off at the bubble's edge); one that fits doesn't.
    @MainActor func testOnlyAWideTableScrollsSideways() {
        func scrollViews(_ text: String) -> [NSScrollView] {
            let window = NSWindow(contentRect: NSRect(x: -5000, y: -5000, width: 400, height: 400), styleMask: [.borderless], backing: .buffered, defer: false)
            window.contentView = NSHostingView(rootView: MuseMarkdown(text: text).frame(width: 400))
            window.contentView?.layoutSubtreeIfNeeded()
            func all(_ v: NSView) -> [NSScrollView] { ((v as? NSScrollView).map { [$0] } ?? []) + v.subviews.flatMap(all) }
            return all(window.contentView!)
        }
        let long = String(repeating: "Runs on this Mac with no network ", count: 3)
        let wide = scrollViews("| Option | What it does |\n|---|---|\n| Local | \(long) |")
        XCTAssertEqual(wide.count, 1)
        XCTAssertGreaterThan(wide.first?.documentView?.frame.width ?? 0, 400, "the cell keeps its natural width, on one line")
        XCTAssertEqual(scrollViews("| A | B |\n|---|---|\n| 1 | 2 |").count, 0)
    }
    #endif

    /// A draft to paste is one quote block (its `>` blank lines included), so it selects and copies whole; a line
    /// without `>` ends it. Paragraphs a blank line apart are one block too.
    func testAQuotedDraftAndAParagraphRunAreOneBlockEach() {
        let blocks = MuseMarkdown.blocks("""
        Here's the message.

        Ready to paste.

        > Hi Ahmed, thanks.
        >
        > **Scope**
        > - 10 posts

        > Another quote.
        Notes after.
        """)
        XCTAssertEqual(blocks.count, 4, "\(blocks)")
        guard case .paragraph("Here's the message.\n\nReady to paste.") = blocks[0] else { return XCTFail("expected one paragraph run, got \(blocks[0])") }
        guard case .quote("Hi Ahmed, thanks.\n\n**Scope**\n- 10 posts") = blocks[1] else { return XCTFail("expected one quote, got \(blocks[1])") }
        guard case .quote("Another quote.") = blocks[2] else { return XCTFail("a blank line ends a quote, got \(blocks[2])") }
        guard case .paragraph("Notes after.") = blocks[3] else { return XCTFail("expected the notes, got \(blocks[3])") }
    }

    /// A quote's Copy gives the words as they'd be pasted: no Markdown marks, a link's address kept.
    func testAQuoteCopiesAsPlainText() {
        XCTAssertEqual(MuseMarkdown.plain("Hi **Ahmed**,\n\n\n\nsee [the job](https://upwork.com/j/1) or https://krewbot.com.\n"),
                       "Hi Ahmed,\n\nsee the job (https://upwork.com/j/1) or https://krewbot.com.")
    }

    /// The models on this Mac: one too big at any context isn't listed unless downloaded or in use; one that fits
    /// only the shorter context is listed, greyed with why; a server before `fitsShortest` hides by `fits`.
    func testTheModelListShowsWhatFitsThisMac() throws {
        let info = try JSONDecoder().decode(ServerInfo.self, from: Data(contentsOf: FixtureTests.dir.appendingPathComponent("server-info.json")))
        var local = try XCTUnwrap(info.localModel)
        XCTAssertEqual(local.listed(current: nil).map(\.id), ["qwen-3.5-9b", "gemma-4-26b-a4b", "muse-glimmer-30b"])
        let big = try XCTUnwrap(local.models.firstIndex { $0.id == "qwen-3.8-72b" })
        XCTAssertTrue(local.listed(current: "qwen-3.8-72b").contains { $0.id == "qwen-3.8-72b" }, "in use: listed")
        local.models[big].downloaded = true
        XCTAssertTrue(local.listed(current: nil).contains { $0.id == "qwen-3.8-72b" }, "downloaded: listed, to delete it")
        XCTAssertEqual(local.whyNot(local.models[big]), "Too big for this Mac's memory")
        // At 128K: fits a shorter context (the server's fitsShortest), listed and greyed with why: maybe 64K, maybe 32K.
        local.models[big].downloaded = false
        local.models[big].fitsShortest = true
        XCTAssertTrue(local.listed(current: nil).contains { $0.id == "qwen-3.8-72b" })
        XCTAssertEqual(local.whyNot(local.models[big]), "Needs a shorter context")
        // A server before fitsShortest: hidden by fits, as it says.
        local.models[big].fitsShortest = nil
        XCTAssertFalse(local.listed(current: nil).contains { $0.id == "qwen-3.8-72b" })
    }

    func testPipesWithoutADelimiterRowStayText() {
        let blocks = MuseMarkdown.blocks("Choose red | green | blue\nthen tell me.\n\n---")
        guard case .paragraph("Choose red | green | blue\nthen tell me.") = blocks[0] else { return XCTFail("expected a paragraph, got \(blocks[0])") }
        guard case .rule = blocks[1] else { return XCTFail("expected a rule, got \(blocks[1])") }
    }

    private func fixture(_ name: String) -> URL {
        URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
            .deletingLastPathComponent().deletingLastPathComponent().appendingPathComponent("protocol/fixtures/\(name)")
    }

    /// The model picker's flags: a country code as its flag, the EU's too, and an OpenRouter model's hosts named.
    func testHostFlags() throws {
        XCTAssertEqual(HostFlags.flag("US"), "🇺🇸")
        XCTAssertEqual(HostFlags.flag("cn"), "🇨🇳")
        XCTAssertEqual(HostFlags.flag("EU"), "🇪🇺")
        XCTAssertEqual(HostFlags.name("EU"), "the EU")
        let hosting = try JSONDecoder().decode(ModelHosting.self, from: Data("""
            {"countries":["SG","US"],"hosts":[{"name":"DeepInfra","countries":["US"]},{"name":"Unlisted","countries":[]}]}
            """.utf8))
        XCTAssertEqual(HostFlags.hostsLine(hosting.hosts), "Through DeepInfra (\(HostFlags.name("US"))), Unlisted")
        XCTAssertEqual(ModelProvider.anthropic.hostedIn, ["US"])
        XCTAssertNil(ModelProvider.openrouter.hostedIn)
    }

    // The first run's wait (GettingReady): the lines go in turn, the last stays, and a long wait says why.
    func testGettingReadyLines() {
        XCTAssertEqual(GettingReady.line(at: 0, free: true), "Waking up your assistant…")
        XCTAssertEqual(GettingReady.line(at: 4, free: true), "Starting the free model…")
        XCTAssertEqual(GettingReady.line(at: 4, free: false), "Connecting to your AI…")
        XCTAssertEqual(GettingReady.line(at: 20, free: true), "Almost there…")
        XCTAssertTrue(GettingReady.line(at: 30, free: true).hasPrefix("Free models can be slow"))
        XCTAssertFalse(GettingReady.line(at: 30, free: false).contains("Free"))
        // Every icon stays on screen, inside the frame, the whole time.
        for t in stride(from: 0.0, through: 60, by: 0.37) {
            for i in GettingReady.icons.indices {
                let p = GettingReady.place(i, of: GettingReady.icons.count, at: t, radius: GettingReady.radius)
                XCTAssertLessThanOrEqual(hypot(p.offset.width, p.offset.height), GettingReady.radius + 5)
                XCTAssert((0...1).contains(p.opacity))
            }
        }
    }

    /// Seen 2026-12-08: an open browser's card stayed at the chat's end, so the next messages went above it. Each card
    /// goes under the reply that opened it (the latest, as ids are reused); one with no such reply, at the end.
    func testBrowserCardsGoUnderTheReplyThatOpenedThem() {
        func open(_ id: String, _ output: String?) -> Part {
            .tool(ToolPart(toolCallId: "t-\(id)", name: "Open a browser", rawName: "krewbot_browser_open", status: .done,
                           summary: "", input: nil, output: output))
        }
        func m(_ id: String, _ author: Author, _ parts: [Part]) -> Message {
            Message(id: id, chatId: "c1", author: author, createdAt: 0, status: .complete, parts: parts, error: nil)
        }
        func browser(_ id: String) -> BrowserInfo {
            BrowserInfo(id: id, chatId: "c1", url: "https://example.com", title: "", takenOver: false, lastUsedAt: 0, paused: nil)
        }
        let list = [
            m("a1", .agent, [open("1", "Opened browser b1. Browser page: https://old.example")]),
            m("u1", .user, [.text(TextPart(text: "three at once"))]),
            m("a2", .agent, [open("2", "Opened browser b1.\n\nBrowser page: x"), open("3", "Opened browser b2."),
                             open("4", "Couldn't open it")]),
            m("u2", .user, [.text(TextPart(text: "hi"))]),
        ]
        let placed = ChatView.placeBrowsers([browser("b1"), browser("b2"), browser("b3")], in: list)
        XCTAssertEqual(placed.after["a2"]?.map(\.id), ["b1", "b2"])
        XCTAssertNil(placed.after["a1"])
        XCTAssertEqual(placed.atEnd.map(\.id), ["b3"])
        XCTAssertTrue(ChatView.placeBrowsers([], in: list).after.isEmpty)
        // In the reply, each card follows the call that opened it (its findings, written after, come after it).
        guard case .tool(let opening) = list[2].parts[1], case .tool(let failed) = list[2].parts[2] else { return XCTFail() }
        XCTAssertEqual(ChatView.openedBrowser(opening), "b2")
        XCTAssertNil(ChatView.openedBrowser(failed))
    }

    /// The Mac's browser panel is named for what the user asked (Muse names it for its task), and shows each site.
    func testBrowserPanelNamesTheRequestThatOpenedIt() {
        func open(_ output: String) -> Part {
            .tool(ToolPart(toolCallId: output, name: "Open a browser", rawName: "krewbot_browser_open", status: .done,
                           summary: "", input: nil, output: output))
        }
        func m(_ id: String, _ author: Author, _ parts: [Part]) -> Message {
            Message(id: id, chatId: "c1", author: author, createdAt: 0, status: .complete, parts: parts, error: nil)
        }
        let list = [
            m("u1", .user, [.text(TextPart(text: "Check the weather\nin Lisbon"))]),
            m("a1", .agent, [open("Opened browser b1. Browser page: x")]),
            m("u2", .user, [.text(TextPart(text: "hi"))]),
            m("a2", .agent, [.text(TextPart(text: "Hello"))]),
        ]
        XCTAssertEqual(BrowserOpenings.request(for: "b1", in: list), "Check the weather in Lisbon")
        XCTAssertNil(BrowserOpenings.request(for: "b2", in: list))
        XCTAssertEqual(BrowserOpenings.ids(in: list[1]), ["b1"])
        XCTAssertEqual(BrowserOpenings.domain("https://www.weather.com/pt/lisbon"), "weather.com")
        XCTAssertEqual(BrowserOpenings.domain("about:blank"), "")
    }

    /// Seen 2026-11-23 on the iPhone: two sets of typing dots during one reply, one after the reply's tool group
    /// ("Used 8 tools") and one after the "Approved #1" notice the server posted mid-reply. One set, at the bottom.
    func testOneTypingIndicatorPerReplyAtTheBottom() {
        func m(_ id: String, _ author: Author, _ status: Message.Status = .complete, text: String = "") -> Message {
            Message(id: id, chatId: "c1", author: author, createdAt: 0, status: status,
                    parts: text.isEmpty ? [] : [.text(TextPart(text: text))], error: nil)
        }
        let ask = m("u1", .user, text: "Just one lb of flour")
        let reply = m("a1", .agent, .streaming)
        // A notice (or a card) after the reply, which is still streaming with no text yet: only the bottom dots.
        XCTAssertEqual(ChatView.typing([ask, reply, m("n1", .system)], busy: true, sending: false), .bottom)
        // The reply is the last message: its own dots, not the bottom ones.
        XCTAssertEqual(ChatView.typing([ask, reply], busy: true, sending: false), .inMessage("a1"))
        // With words in it: still its own sign (MessageView.working decides when it shows).
        XCTAssertEqual(ChatView.typing([ask, m("a1", .agent, .streaming, text: "On it")], busy: true, sending: false), .inMessage("a1"))
        // Not started yet, or done.
        XCTAssertEqual(ChatView.typing([ask], busy: true, sending: false), .bottom)
        XCTAssertEqual(ChatView.typing([ask, m("a1", .agent, text: "Done")], busy: false, sending: false), .none)
        // The model on the Mac downloading or loading: its card instead, and the empty reply isn't shown.
        XCTAssertEqual(ChatView.typing([ask], busy: true, sending: true, preparing: true), .none)
        XCTAssertEqual(ChatView.typing([ask, reply], busy: true, sending: false, preparing: true), .none)
        XCTAssertEqual(ChatView.shown([ask, reply], typing: .none).map(\.id), ["u1"])
    }

    /// Seen 2026-12-11: a reply with a step and a browser in it showed nothing but Stop between steps (10–90 s with a
    /// local model). Streaming, it shows it's working unless its words are arriving or a step runs or waits.
    func testAStreamingReplyShowsItsWorkingBetweenSteps() {
        func tool(_ status: ToolStatus) -> Part {
            .tool(ToolPart(toolCallId: "t1", name: "Go to a page", rawName: "krewbot_browser_go", status: status,
                           summary: "Go to a page", approvalId: nil, input: nil, output: nil))
        }
        func reply(_ status: Message.Status, _ parts: [Part]) -> Message {
            Message(id: "a1", chatId: "c1", author: .agent, createdAt: 0, status: status, parts: parts, error: nil)
        }
        let words = Part.text(TextPart(text: "Opening the page."))
        XCTAssertTrue(MessageView.working(reply(.streaming, []), textArriving: false), "no part yet")
        XCTAssertTrue(MessageView.working(reply(.streaming, [words, tool(.done)]), textArriving: false), "between steps")
        XCTAssertTrue(MessageView.working(reply(.streaming, [words]), textArriving: false), "words stopped")
        XCTAssertFalse(MessageView.working(reply(.streaming, [words]), textArriving: true), "words arriving")
        XCTAssertFalse(MessageView.working(reply(.streaming, [words, tool(.running)]), textArriving: false), "a step running")
        XCTAssertFalse(MessageView.working(reply(.streaming, [tool(.awaitingApproval)]), textArriving: false), "waits on you")
        XCTAssertFalse(MessageView.working(reply(.complete, [words, tool(.done)]), textArriving: false), "done")
        XCTAssertEqual(ToolPart.thinking.status, .running)
    }

    /// Seen 2026-11-25 on the iPhone: a reply with no word yet showed as an empty bubble above a scheduled task's
    /// notice, while the bottom dots showed too. It's left out until it has something; as the last message it stays
    /// (its own dots).
    func testAReplyWithNoWordYetIsNotAnEmptyBubbleAboveANotice() {
        func m(_ id: String, _ author: Author, _ status: Message.Status = .complete, text: String = "") -> Message {
            Message(id: id, chatId: "c1", author: author, createdAt: 0, status: status,
                    parts: text.isEmpty ? [] : [.text(TextPart(text: text))], error: nil)
        }
        let ask = m("u1", .user, text: "Why was it partial?"), reply = m("a1", .agent, .streaming), notice = m("n1", .system, text: "Running scheduled task")
        let after = [ask, reply, notice]
        XCTAssertEqual(ChatView.shown(after, typing: ChatView.typing(after, busy: true, sending: false)).map(\.id), ["u1", "n1"])
        XCTAssertEqual(ChatView.shown([ask, reply], typing: ChatView.typing([ask, reply], busy: true, sending: false)).map(\.id), ["u1", "a1"])
        let words = [ask, m("a1", .agent, .streaming, text: "It was"), notice]
        XCTAssertEqual(ChatView.shown(words, typing: ChatView.typing(words, busy: true, sending: false)).map(\.id), ["u1", "a1", "n1"])
    }

    /// The friend invite sheet asks for the owner's name too (2026-11-26: invites never say "the owner"): both
    /// names needed; the owner's saved as user.name only when it's new or changed.
    func testFriendInviteAsksForTheOwnersName() {
        XCTAssertFalse(FriendInviteNames.ready(label: "Marco", yourName: "  "))
        XCTAssertFalse(FriendInviteNames.ready(label: "", yourName: "Alice"))
        XCTAssertTrue(FriendInviteNames.ready(label: "Marco", yourName: "Alice"))
        XCTAssertEqual(FriendInviteNames.toSave(yourName: " Alice ", known: nil), "Alice")
        XCTAssertEqual(FriendInviteNames.toSave(yourName: "Alice", known: "Al"), "Alice")
        XCTAssertNil(FriendInviteNames.toSave(yourName: "Alice", known: "Alice"))
        XCTAssertNil(FriendInviteNames.toSave(yourName: "", known: nil))
    }

    /// Friend cards say what approving does (2026-11-27): an "always share" card never offers "Allow once", a
    /// suggestion is put in your chat, and an answer card with an empty field can't be sent.
    func testFriendCardsSayWhatApprovingDoes() {
        XCTAssertEqual(FriendCard.approve(tool: "friend_share_always"), "Always share")
        XCTAssertEqual(FriendCard.title(tool: "friend_share_always"), "Always share this?")
        XCTAssertEqual(FriendCard.approve(tool: "friend_propose"), "Add to my chat")
        XCTAssertEqual(FriendCard.reject(tool: "friend_propose"), "Dismiss")
        XCTAssertEqual(FriendCard.approve(tool: "friend_send_answer"), "Send")
        XCTAssertNil(FriendCard.approve(tool: "browser_click"))
        XCTAssertNil(FriendCard.title(tool: "browser_click"))
        XCTAssertFalse(FriendCard.canSend(""))
        XCTAssertFalse(FriendCard.canSend("  \n "))
        XCTAssertTrue(FriendCard.canSend("Thursday works."))
    }

    /// The friend setup screen's Done keeps what was chosen (it used to close and drop unsaved choices).
    func testFriendSetupDoneSavesChoices() {
        XCTAssertEqual(FriendSetupDone.action(edited: true), .save)
        XCTAssertEqual(FriendSetupDone.action(edited: false), .dismiss)
    }

    /// Friends' screens in plain words: no "In progress" for a question their side is holding, each calendar level
    /// said, and an invite opened with several assistants names the one that becomes the friend.
    func testFriendCopy() {
        XCTAssertEqual(FriendCopy.state(.waiting, friend: "Marco"), "Waiting for Marco")
        XCTAssertEqual(FriendCopy.state(.open, friend: "Marco"), "Asking…")
        XCTAssertTrue(FriendCopy.calendarFooter(.freeBusy).contains("no titles"))
        XCTAssertTrue(FriendCopy.calendarFooter(.details).contains("title, time and place"))
        let one = FriendCopy.acceptMessage(assistant: "Ada", severalAssistants: false)
        XCTAssertFalse(one.contains("Ada"))
        let several = FriendCopy.acceptMessage(assistant: "Ada", severalAssistants: true)
        XCTAssertTrue(several.hasPrefix("Ada becomes their friend."))
        XCTAssertTrue(FriendCopy.acceptMessage(assistant: nil, severalAssistants: false, askName: true).hasPrefix("Your name, as your friend sees it."))
    }

    /// The owner's decisions of 2026-11-27: which assistant an invite is for (only with several), the name asked
    /// when unknown, leaving a friend's page saves, open invites listed, the friend's answer as a message, and the
    /// Usage line "Friends".
    func testFriendDecisionsOf20261127() {
        XCTAssertEqual(FriendInviteOpening.step(assistants: 2, chosen: false, knownName: "Alice"), .chooseAssistant)
        XCTAssertEqual(FriendInviteOpening.step(assistants: 1, chosen: false, knownName: "Alice"), .confirm)
        XCTAssertEqual(FriendInviteOpening.step(assistants: 1, chosen: false, knownName: nil), .confirm)
        XCTAssertEqual(FriendInviteOpening.step(assistants: 2, chosen: true, knownName: "Alice"), .add)
        XCTAssertEqual(FriendInviteOpening.step(assistants: 2, chosen: true, knownName: " "), .confirm)
        XCTAssertTrue(FriendInviteOpening.needsName(nil))
        XCTAssertFalse(FriendInviteOpening.needsName("Alice"))

        XCTAssertTrue(FriendPageLeave.saves(edited: true, setup: false))
        XCTAssertFalse(FriendPageLeave.saves(edited: false, setup: false))
        XCTAssertFalse(FriendPageLeave.saves(edited: true, setup: true), "the setup sheet saves with Done")

        let now = Date()
        XCTAssertEqual(FriendCopy.openInvite(label: "Marco", expiresAt: now.addingTimeInterval(19.5 * 3600), now: now),
                       "Waiting: invite for Marco · expires in 20 h")

        XCTAssertEqual(FriendNoteBubble.header(FriendNote(label: "Marco", asked: nil, answer: "Yes", outcome: .answer)), "Marco's assistant")
        XCTAssertEqual(FriendNoteBubble.header(FriendNote(label: "Marco", asked: nil, answer: "x", outcome: .failed)), "Couldn't ask Marco")

        XCTAssertEqual(UsageSections.friendsLabel, "Friends")
    }

    /// Seen on the iPhone, 2026-12-01: "I need you · Connect Gmail" right under the add-account card it pointed
    /// to, and a tool's `another_account: true` shown as "Another account: 1".
    func testTheAddAccountCardHasItsOwnTitleAndNoTrayUnderIt() {
        let card = CardPart(card: .connectorRequest, connector: ConnectorRequest(name: "Gmail", url: "composio:gmail", action: .addAccount, connectorId: "c1"))
        XCTAssertEqual(NeedsYou.cardTitle(card)?.0, "Add another Gmail account")
        let need = NeedsYou(id: "m9-connector_request", messageId: "m9", title: "Add another Gmail account", symbol: "x")
        XCTAssertFalse(ChatView.trayShows(need, lastShownId: "m9", atBottom: true))
        XCTAssertTrue(ChatView.trayShows(need, lastShownId: "m9", atBottom: false))
        XCTAssertTrue(ChatView.trayShows(need, lastShownId: "m10", atBottom: true))
    }

    func testAToolsTrueOrFalseReadsAsYesOrNo() {
        guard case .fields(let f) = MuseFormattedText.parse(#"{"another_account":true,"name":"Gmail","limit":1}"#) else {
            return XCTFail("fields")
        }
        XCTAssertEqual(f.map(\.1), ["Yes", "1", "Gmail"])
    }
}
