// The small pieces of screen logic that decide what the user sees: reminder notifications, snooze times,
// Feed day titles and Tracking order. Real schedule JSON from the protocol fixtures.
import XCTest
import SwiftUI
import UserNotifications
@testable import LocalMuseCore
@testable import LocalMuseUI

final class UILogicTests: XCTestCase {
    @MainActor func testRequestsReserveBeforeTheNextTapAndReleaseAfterFailure() async {
        let requests = RequestActions()
        var failed = false
        let first = requests.run(.card("7"), report: { failed = $0 != nil }) { throw CancellationError() }
        XCTAssertNotNil(first)
        XCTAssertNil(requests.run(.card("7"), report: { _ in XCTFail() }) { XCTFail() })
        let other = requests.run(.approval(7), report: { _ in }) {}
        XCTAssertNotNil(other)
        await first?.value
        await other?.value
        XCTAssertTrue(failed)
        let retry = requests.run(.card("7"), report: { failed = $0 != nil }) {}
        XCTAssertNotNil(retry)
        await retry?.value
        XCTAssertFalse(failed)
        XCTAssertTrue(requests.pending.isEmpty)
    }

    @MainActor func testHandbackFailureIsVisibleAcrossSurfacesUntilRetry() async {
        let requests = RequestActions()
        requests.control("one") { throw CancellationError() }
        requests.control("one") { XCTFail("Duplicate handback") }
        while requests.pending.contains(.browser("one")) { await Task.yield() }
        XCTAssertNotNil(requests.browserErrors["one"])
        XCTAssertNil(requests.browserErrors["two"])
        requests.control("one") {}
        XCTAssertNil(requests.browserErrors["one"])
    }

    func testPhoneBrowserDoesNotReplaceTheSideChatSelection() {
        let side = Destination.chat("museum")
        let browser = Destination.browser("b1")
        XCTAssertTrue(browser.keepsSelection(side, compactPhone: true))
        XCTAssertFalse(browser.keepsSelection(side, compactPhone: false))
        XCTAssertFalse(side.keepsSelection(.chat("main"), compactPhone: true))
        XCTAssertTrue(side.keepsSelection(side, compactPhone: true))
    }

    func testBrowserCardsFollowTheAcknowledgmentWithoutWaitingForText() {
        let start = Part.tool(ToolPart(toolCallId: "s", name: "Search", rawName: "subagent", status: .done,
                                       summary: "", input: nil, output: nil))
        let open = Part.tool(ToolPart(toolCallId: "o", name: "Open", rawName: "browser_open", status: .done,
                                      summary: "", input: nil, output: "Opened browser b1."))
        let ack = Part.text(TextPart(text: "I'll check both pages."))
        let answer = Part.text(TextPart(text: "Here are the headings."))
        let pages = ["b1", "b2"].map { BrowserInfo(id: $0, chatId: "chat", url: "", title: "", takenOver: false, lastUsedAt: 0, paused: nil) }
        var worker = Worker(id: "search", title: "Look up", chatId: "chat", state: .running, startedAt: 10)
        var line = TextPart(text: "Checking.")
        line.startedAt = 12
        let pending = [start, Part.text(line)]
        let waiting = MessageView.placeCards(pending, browsers: pages, completed: [], owners: ["b1": worker])
        XCTAssertEqual(waiting.live[1]?.first?.id, "b1")
        worker.state = .done
        worker.endedAt = 20
        let finished = MessageView.placeCards(pending, browsers: pages, completed: [], owners: ["b1": worker])
        XCTAssertEqual(finished.live[1]?.first?.id, "b1")
        XCTAssertEqual(MessageView.placeCards(pending, browsers: [], completed: [worker]).snapshots[1]?.first?.id, "search")
        line.startedAt = 20
        let final = MessageView.placeCards([start, .text(line)], browsers: pages, completed: [worker], owners: ["b1": worker])
        XCTAssertEqual(final.live[0]?.first?.id, "b1")
        XCTAssertEqual(final.snapshots[0]?.first?.id, "search")
        let early = MessageView.placeCards([start, .text(TextPart(text: "  "))], browsers: pages, completed: [])
        XCTAssertEqual(early.acknowledgeAt, 0)
        XCTAssertEqual(early.live[0]?.map(\.id), ["b1", "b2"])
        for parts in [[start, ack, answer], [ack, start, answer]] {
            let live = MessageView.placeCards(parts, browsers: pages, completed: [])
            XCTAssertNil(live.acknowledgeAt)
            XCTAssertEqual(live.live[1]?.map(\.id), ["b1", "b2"])
            let done = MessageView.placeCards(parts, browsers: pages, completed: [worker])
            XCTAssertEqual(done.snapshots[1]?.first?.id, worker.id)
            XCTAssertNil(done.acknowledgeAt)
            XCTAssertEqual(done.live[1]?.map(\.id), ["b1", "b2"])
        }
        XCTAssertEqual(MessageView.placeCards([start], browsers: [], completed: [worker]).acknowledgeAt, 0)
        XCTAssertNil(MessageView.placeCards([start], browsers: [], completed: []).acknowledgeAt)
        let direct = MessageView.placeCards([open, ack, open, answer], browsers: pages, completed: [])
        XCTAssertEqual(direct.live[1]?.map(\.id), ["b1"])
        XCTAssertEqual(direct.live.count, 1)
        func click(_ id: String) -> Part {
            .tool(ToolPart(toolCallId: "c", name: "Click", rawName: "browser_click", status: .running,
                           summary: "", input: #"{"browser":"\#(id)"}"#, output: nil))
        }
        let provisional = MessageView.placeCards([open, ack], browsers: pages, completed: [], streaming: true)
        XCTAssertEqual(provisional.live[1]?.first?.id, "b1")
        let browsing = MessageView.placeCards([open, ack, click("b1")], browsers: pages, completed: [])
        XCTAssertEqual(browsing.live[1]?.first?.id, "b1")
        let unrelated = MessageView.placeCards([open, answer, click("b2")], browsers: pages, completed: [])
        XCTAssertEqual(unrelated.live[0]?.first?.id, "b1")
        let summaryOnly = MessageView.placeCards([open, answer], browsers: pages, completed: [])
        XCTAssertEqual(summaryOnly.live[0]?.map(\.id), ["b1"], "The only text after a direct lookup is the answer")
        let continuing = MessageView.placeCards([start, ack, start], browsers: pages, completed: [worker], endsGroup: false)
        XCTAssertEqual(continuing.snapshots[1]?.first?.id, worker.id)
        XCTAssertEqual(continuing.live[1]?.first?.id, "b1")
        for name in ["TaskOutput", "Read", "WebSearch", "Agent"] {
            let hidden = Part.tool(ToolPart(toolCallId: "h", name: name, rawName: name, status: .done,
                                            summary: "", input: nil, output: nil))
            for tool in [open, start] {
                let parts = [tool, answer, hidden, .text(TextPart(text: "  ")), hidden]
                let cards = MessageView.placeCards(parts, browsers: pages, completed: [worker])
                XCTAssertEqual(cards.live[0]?.first?.id, "b1", name)
                if case .tool(let t) = tool, ChatView.startsWorker(t) { XCTAssertEqual(cards.snapshots[0]?.first?.id, worker.id) }
            }
        }
        for tool in [open, start] {
            let onlyAnswer = MessageView.placeCards([tool, answer, .text(TextPart(text: "  "))], browsers: pages, completed: [worker])
            XCTAssertEqual(onlyAnswer.live[0]?.first?.id, "b1")
            if case .tool(let t) = tool, ChatView.startsWorker(t) { XCTAssertEqual(onlyAnswer.snapshots[0]?.first?.id, worker.id) }
        }
    }

    func testClosedWorkerPagesStayWithTheirOwnLaunchReply() {
        func launch(_ t: Int64) -> Message {
            let part = Part.tool(ToolPart(toolCallId: "t", name: "Search", rawName: "subagent", status: .done,
                                          summary: "", input: nil, output: nil))
            return Message(id: String(t), chatId: "chat", author: .agent, createdAt: t, status: .complete, parts: [part], error: nil)
        }
        func task(_ id: String, _ t: Int64) -> Worker {
            Worker(id: id, title: id, chatId: "chat", state: .done, startedAt: t)
        }
        func closed(_ id: String, _ t: Int64) -> FinishedBrowser {
            let b = BrowserInfo(id: "b1", chatId: id, url: "https://example.com", title: "", takenOver: false, lastUsedAt: t, paused: nil)
            return FinishedBrowser(info: b, frame: nil, closedAt: t)
        }
        let workers = [task("old", 12), task("nike", 23), task("adidas", 25), task("later", 40)]
        let pages = ["old": closed("old", 16), "nike": closed("nike", 30), "adidas": closed("adidas", 35)]
        let result = ChatView.finishedByReply([launch(10), launch(20)], workers: workers, finished: pages)
        XCTAssertEqual(result["10"]?.map(\.id), ["old"])
        XCTAssertEqual(result["20"]?.map(\.id), ["adidas", "nike"])
        let shared = ChatView.finishedByReply([launch(10), launch(20)], workers: workers, finished: ["chat": closed("chat", 32)])
        XCTAssertTrue(shared.isEmpty, "A close time alone cannot identify one of several workers")
        XCTAssertNil(shared["10"])
        var earlier = closed("chat", 32).info
        earlier.openedAt = 13
        let lateClose = FinishedBrowser(info: earlier, frame: nil, closedAt: 32)
        let anchored = ChatView.finishedByReply([launch(10), launch(20)], workers: workers, finished: ["chat": lateClose])
        XCTAssertEqual(anchored["10"]?.map(\.id), ["old"])
        XCTAssertNil(anchored["20"])
        var blank = closed("nike", 30).info
        blank.url = "about:blank"
        let pagesWithNoNavigation = ["nike": FinishedBrowser(info: blank, frame: nil, closedAt: 30)]
        XCTAssertTrue(ChatView.finishedByReply([launch(20)], workers: workers, finished: pagesWithNoNavigation).isEmpty)
    }

    func testApprovalReceiptDistinguishesPermissionFromUse() {
        XCTAssertEqual(ApprovalCard.verdict(.approved), "Approved")
        XCTAssertEqual(ApprovalCard.verdict(.used), "Approval used")
    }

    func testPreviewRequiresAPage() {
        XCTAssertFalse(ChatView.hasPage(""))
        XCTAssertFalse(ChatView.hasPage("about:blank"))
        XCTAssertFalse(ChatView.hasPage("chrome-error://chromewebdata/"))
        XCTAssertTrue(ChatView.hasPage("https://example.test/"))
        XCTAssertTrue(ChatView.hasPage("data:text/html,Hello"))
    }

    func testPhotoCellPreservesHTTPSDestinationWithoutLoadingIt() {
        let link = "[White shoes](https://example.org/image.jpg?w=500&h=400)"
        XCTAssertEqual(MuseMarkdown.tableMarkdown("!" + link), link)
        XCTAssertEqual(MuseMarkdown.tableMarkdown(link), link)
        for text in ["![local](file:///tmp/photo)", "![test](custom:open)", "![shoe](https://example.org/p) and text"] {
            XCTAssertEqual(MuseMarkdown.tableMarkdown(text), text)
        }
    }

    #if os(macOS)
    func testBrowserPanelWhileChatIsIdle() {
        var b = BrowserInfo(id: "b1", chatId: "c1", url: "about:blank", title: "", takenOver: false, lastUsedAt: 0, paused: nil)
        var w = Worker(id: "w1", title: "Shoes", chatId: "c1", state: .running, startedAt: 1)
        func label() -> String { BrowserPanelStatus.label(b, chatBusy: false, workers: [w]) }
        XCTAssertEqual(label(), "Working")
        b.chatId = "other"
        XCTAssertEqual(label(), "Done")
        b.chatId = w.id
        XCTAssertEqual(label(), "Working")
        b.takenOver = true
        XCTAssertEqual(label(), "You're in control")
        b.takenOver = false
        w.state = .done
        XCTAssertEqual(label(), "Done")
    }
    #endif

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

    /// A recurring schedule's skip dates show on its row, as days and ranges in the person's words; bad ones stay as given.
    func testScheduleRowNamesItsSkipDates() {
        XCTAssertEqual(SchedulesView.skips(["2026-12-24", "2026-12-28/2027-01-01"], locale: Locale(identifier: "en_US")),
                       "Skips Dec 24, Dec 28 – Jan 1")
        XCTAssertNil(SchedulesView.skips([], locale: Locale(identifier: "en_US")))
        XCTAssertEqual(SchedulesView.skips(["someday"], locale: Locale(identifier: "en_US")), "Skips someday")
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
        local.contexts?.insert(.init(tokens: 49_152, fits: true), at: 1)
        XCTAssertEqual(local.contextChoices(onThisMac: true).map(\.label), ["32K", "48K", "64K", "128K"])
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
        // Today, in whole seconds: the system works out a trigger's next date from the real clock.
        let now = Date(timeIntervalSince1970: Date().timeIntervalSince1970.rounded(.down))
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
    @MainActor func testComparisonWrapsIntoCardsOnlyWhenTheGridDoesNotFit() {
        let aquarium = """
        | Acquario | Orari abituali | Ultimo ingresso |
        |---|---|---|
        | [Monterey Bay Aquarium](https://www.montereybayaquarium.org/) | **10:00–17:00** | 16:00 |
        | Aquarium of the Bay — Pier 39, San Francisco | 10:00–17:00 tutti i giorni, salvo eccezioni | 16:30 |
        """
        func height(_ text: String, width: CGFloat) -> CGFloat {
            let view = NSHostingView(rootView: MuseMarkdown(text: text).frame(width: width))
            view.frame.size = view.fittingSize
            view.layoutSubtreeIfNeeded()
            func containsScroll(_ v: NSView) -> Bool { v is NSScrollView || v.subviews.contains(where: containsScroll) }
            XCTAssertFalse(containsScroll(view))
            return view.fittingSize.height
        }
        let wide = height(aquarium, width: 1200)
        XCTAssertGreaterThan(wide, 0)
        XCTAssertLessThan(wide, 150, "three compact grid rows")
        XCTAssertGreaterThan(height(aquarium, width: 285), wide * 2, "the two cards wrap their fields")
        let small = "| A | B |\n|---|---|\n| 1 | 2 |"
        XCTAssertEqual(height(small, width: 285), height(small, width: 1200), accuracy: 1)
        let message = Message(id: "a", chatId: "c", author: .agent, createdAt: 0, status: .complete,
                              parts: [.text(TextPart(text: aquarium))], error: nil)
        XCTAssertEqual(message.copyText, aquarium)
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
        XCTAssertEqual(placed.unplaced.map(\.id), ["b3"])
        XCTAssertTrue(ChatView.placeBrowsers([], in: list).after.isEmpty)
        // In the reply, each card follows the call that opened it (its findings, written after, come after it).
        guard case .tool(let opening) = list[2].parts[1], case .tool(let failed) = list[2].parts[2] else { return XCTFail() }
        XCTAssertEqual(ChatView.openedBrowser(opening), "b2")
        XCTAssertNil(ChatView.openedBrowser(failed))

        // Seen 2026-12-13: a reply that reused a browser left open showed no card. It moves to the reply using it.
        func click(_ id: String, _ input: String) -> Part {
            .tool(ToolPart(toolCallId: "c-\(id)", name: "Click", rawName: "mcp__krewbot__browser_click", status: .done,
                           summary: "", input: input, output: "Clicked."))
        }
        let reused = list + [m("a3", .agent, [.text(TextPart(text: "On it")), click("5", #"{"browser":"b2","ref":"e1"}"#),
                                               click("6", #"{"browser":"b2","text":"cut sho"#)])]
        let again = ChatView.placeBrowsers([browser("b1"), browser("b2")], in: reused)
        XCTAssertEqual(again.after["a2"]?.map(\.id), ["b1"])
        XCTAssertEqual(again.after["a3"]?.map(\.id), ["b2"])
        guard case .tool(let first) = reused[4].parts[1], case .tool(let cut) = reused[4].parts[2] else { return XCTFail() }
        XCTAssertEqual(ChatView.usedBrowser(first), "b2")
        XCTAssertEqual(ChatView.usedBrowser(cut), "b2", "a cut-off input still names its browser")
        XCTAssertNil(ChatView.usedBrowser(ToolPart(toolCallId: "w", name: "Search", rawName: "WebSearch", status: .done, summary: "",
                                                   input: #"{"browser":"b2"}"#, output: nil)), "not a browser step")

        // Ending the worker must not move its still-open page below the answer.
        let start = Part.tool(ToolPart(toolCallId: "w", name: "Start a worker", rawName: "Agent", status: .done, summary: "",
                                       input: nil, output: nil))
        let delegated = list + [m("a4", .agent, [start, .text(TextPart(text: "On it"))]), m("a5", .agent, [.text(TextPart(text: "$797"))])]
        let step = Part.tool(ToolPart(toolCallId: "s", name: "Read", rawName: "Read", status: .done,
                                      summary: "", input: nil, output: nil))
        let invisible = m("steps", .agent, [step, .text(TextPart(text: " "))])
        XCTAssertEqual(ChatView.previewFallback(delegated + [invisible]), "a5")
        XCTAssertEqual(ChatView.previewFallback([invisible]), "steps")
        XCTAssertNil(ChatView.previewFallback(delegated + [list[1]]))
        XCTAssertTrue(ChatView.endsGroup(delegated + [invisible], 5))
        XCTAssertFalse(ChatView.endsGroup(delegated + [invisible, delegated[5]], 5))
        let byWorker = ChatView.placeBrowsers([browser("b1"), browser("b7")], in: delegated)
        XCTAssertEqual(byWorker.after["a4"]?.map(\.id), ["b7"])
        XCTAssertEqual(byWorker.after["a2"]?.map(\.id), ["b1"])
        XCTAssertTrue(byWorker.unplaced.isEmpty)
        var original = delegated
        original[4].createdAt = 10
        original[5].createdAt = 15
        var next = m("a6", .agent, [start])
        next.createdAt = 20
        var page = browser("b1")
        page.chatId = "worker"
        page.openedAt = 13
        page.lastUsedAt = 25
        for state in [Worker.State.running, .done] {
            let worker = Worker(id: "worker", title: "Compare", chatId: "c1", state: state, startedAt: 12)
            let placed = ChatView.placeBrowsers([page], in: original + [next], workers: [worker])
            XCTAssertEqual(placed.after.keys.sorted(), ["a4"])
            XCTAssertTrue(placed.unplaced.isEmpty)
            let inline = MessageView.placeCards(original[4].parts, browsers: placed.after["a4"] ?? [], completed: [], endsGroup: false)
            XCTAssertEqual(inline.live[1]?.map(\.id), ["b1"])
            // A later tool explicitly targeting this page moves its one card.
            let reuse = m("a7", .agent, [open("7", "Opened browser b1.")])
            let moved = ChatView.placeBrowsers([page], in: original + [next, reuse], workers: [worker])
            XCTAssertEqual(moved.after.keys.sorted(), ["a7"])
        }
        // An engine using the main chat can reuse an id from an older server session.
        page.chatId = "c1"
        let a = Worker(id: "A", title: "First", chatId: "c1", state: .running, startedAt: 12)
        let b = Worker(id: "B", title: "Second", chatId: "c1", state: .running, startedAt: 21)
        let history = original + [next]
        let delegatedPage = ChatView.placeBrowsers([page], in: original, workers: [a])
        XCTAssertEqual(delegatedPage.owners["b1"]?.id, a.id)
        var mixed = original
        mixed[4].parts.append(open("direct", "Opened browser b1."))
        let directPage = ChatView.placeBrowsers([page], in: mixed, workers: [a])
        XCTAssertEqual(directPage.after.keys.sorted(), ["a4"])
        XCTAssertNil(directPage.owners["b1"])
        var legacy = page
        legacy.openedAt = nil
        XCTAssertEqual(ChatView.placeBrowsers([legacy], in: history, workers: [a]).after.keys.sorted(), ["a4"])
        var overlap = page
        overlap.openedAt = 22
        for pair in [[a, b], [b, a]] {
            let ambiguous = ChatView.placeBrowsers([overlap], in: history, workers: pair)
            XCTAssertEqual(ambiguous.unplaced.map(\.id), ["b1"])
            var scoped = overlap
            scoped.chatId = a.id
            XCTAssertEqual(ChatView.placeBrowsers([scoped], in: history, workers: pair).after.keys.sorted(), ["a4"])
            let done = pair.map { w in var x = w; x.state = .done; x.endedAt = 30; return x }
            let closed = FinishedBrowser(info: overlap, frame: nil, closedAt: 40)
            XCTAssertTrue(ChatView.finishedByReply(history, workers: done, finished: ["c1": closed]).isEmpty)
            var direct = m("direct", .agent, [open("8", "Opened browser b1.")])
            direct.createdAt = 31
            var later = overlap
            later.openedAt = 32
            later.lastUsedAt = 35
            let snapshot = FinishedBrowser(info: later, frame: nil, closedAt: 40)
            XCTAssertTrue(ChatView.finishedByReply(history + [direct], workers: done, finished: ["c1": snapshot]).isEmpty)
        }
        let shared = ChatView.placeBrowsers([page], in: original + [next])
        XCTAssertEqual(shared.after.keys.sorted(), ["a4"])
        XCTAssertEqual(ChatView.placeBrowsers([page], in: [next]).unplaced.map(\.id), ["b1"])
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

    /// A reply's steps aren't drawn in the chat (Muse's, owner 2026-12-13): they're in its menu ("How I did this");
    /// what changed something outside the chat, or went through an approval, stays in view on its own.
    func testAReplysStepsLeaveTheChatAndWhatChangedSomethingStays() {
        func tool(_ id: String, changes: Bool? = nil, approval: Int? = nil, _ status: ToolStatus = .done) -> Part {
            .tool(ToolPart(toolCallId: id, name: id, rawName: id, status: status, summary: "", approvalId: approval,
                           changes: changes, input: nil, output: nil))
        }
        func text(_ t: String) -> Part { .text(TextPart(text: t)) }
        func shown(_ parts: [Part]) -> [String] {
            AgentBlock.blocks(parts).compactMap { block in
                switch block.kind {
                case .step: nil
                case .part(.tool(let t)): t.toolCallId
                case .part(.text(let t)): t.text
                case .part: "other"
                }
            }
        }
        XCTAssertEqual(shown([text("Looking."), tool("read"), text("Found it."), tool("search"), text("Here.")]),
                       ["Looking.", "Found it.", "Here."])
        // Sent, approved and waiting stay in view, in place.
        let parts = [tool("read"), tool("mail_send", changes: true), tool("push", approval: 3),
                     tool("click", approval: 4, .awaitingApproval), text("Sent.")]
        XCTAssertEqual(shown(parts), ["mail_send", "push", "click", "Sent."])
        XCTAssertEqual(AgentBlock.steps(parts).map(\.toolCallId), ["read"], "the menu's steps")
        // A step keeps its place, so the browser it opened shows where it was opened.
        XCTAssertEqual(AgentBlock.blocks(parts).map(\.id), [0, 1, 2, 3, 4])
    }

    func testActivityTitleDecoratesOnlyClearTopicsOnce() {
        XCTAssertEqual(ChatView.activityTitle("Comparing aquarium hours"), "🐠 Comparing aquarium hours")
        XCTAssertEqual(ChatView.activityTitle("Confronto orari acquari"), "🐠 Confronto orari acquari")
        XCTAssertEqual(ChatView.activityTitle("Finding flights"), "✈️ Finding flights")
        for title in ["✈️ Comparing flights", "Researching flight emergencies", "Reviewing notes", "Checking flight insurance",
                      "Checking flight and train", "Comparing hours", "Waiting for your approval"] {
            XCTAssertEqual(ChatView.activityTitle(title), title)
        }
    }

    /// A step reads as what it's doing, then what it did (Muse's); "How I did this" counts the steps and their time; the
    /// face at the top says what the reply is doing or waits on (owner 2026-12-13).
    func testStepLinesSayWhatTheyDidAndTheGroupHowLongItTook() {
        func tool(_ id: String, _ status: ToolStatus = .done, raw: String = "x", start: Int64? = nil, end: Int64? = nil) -> ToolPart {
            ToolPart(toolCallId: id, name: "Search the web", rawName: raw, status: status, summary: "pizza", approvalId: nil,
                     doing: "Searching the web: pizza", did: "Searched the web: pizza", startedAt: start, endedAt: end,
                     input: nil, output: nil)
        }
        XCTAssertEqual(tool("a", .running).line, "Searching the web: pizza")
        XCTAssertEqual(tool("a").line, "Searched the web: pizza")
        XCTAssertEqual(tool("a", .error).line, "pizza", "a failed step doesn't say it did it")
        var old = tool("a"); old.did = nil
        XCTAssertEqual(old.line, "pizza", "an older server's step: its detail")

        XCTAssertEqual(StepsSheet.summary([tool("a", start: 1_000, end: 4_000), tool("b", start: 5_000, end: 13_500)]),
                       "How I did this · 2 steps · 12s")
        XCTAssertEqual(StepsSheet.summary([tool("a", start: 0, end: 125_000)]), "How I did this · 1 step · 2m 5s")
        XCTAssertEqual(StepsSheet.summary([tool("a", start: 0, end: 120_000)]), "How I did this · 1 step · 2m")
        XCTAssertEqual(StepsSheet.summary([tool("a", start: 0, end: 400)]), "How I did this · 1 step", "under a second: no time")
        XCTAssertEqual(StepsSheet.summary([tool("a")]), "How I did this · 1 step", "an older server: no time")

        func reply(_ status: Message.Status, _ tools: [ToolPart]) -> [Message] {
            [Message(id: "a1", chatId: "c1", author: .agent, createdAt: 0, status: status, parts: tools.map { .tool($0) }, error: nil)]
        }
        XCTAssertEqual(ChatView.status(reply(.streaming, [tool("a"), tool("b", .awaitingApproval)]), busy: true), "Waiting for your approval")
        XCTAssertEqual(ChatView.status(reply(.streaming, [tool("a", .running, raw: "mcp__krewbot__browser_show_user")]), busy: true),
                       "Waiting for you in the browser")
        XCTAssertEqual(ChatView.status(reply(.streaming, [tool("a"), tool("b", .running)]), busy: true), "Searching the web")
        XCTAssertEqual(ChatView.status(reply(.streaming, [tool("a", .running, raw: "mcp__krewbot__browser_click")]), busy: true), "Browsing")
        XCTAssertEqual(ChatView.status(reply(.streaming, [tool("a")]), busy: true), "Thinking", "between steps")
        XCTAssertEqual(ChatView.status([], busy: true), "Thinking", "before the reply")
        XCTAssertNil(ChatView.status(reply(.complete, [tool("a")]), busy: false), "done: nothing under the face")

        for name in ["Agent", "Task", "task", "subagent", "TaskOutput", "TaskStop", "mcp__krewbot__worker_read", "krewbot_workers_list", "workers_list", "worker_correct", "worker_stop"] {
            var stopped = tool("finished", .done, raw: name)
            stopped.changes = true
            XCTAssertTrue(AgentBlock.folds(stopped))
            XCTAssertTrue(AgentBlock.steps([.tool(stopped)]).isEmpty)
            stopped.approvalId = 3
            XCTAssertFalse(AgentBlock.folds(stopped))
            XCTAssertFalse(AgentBlock.folds(tool("pending", .awaitingApproval, raw: name)))
            let internalStep = tool("internal", .running, raw: name)
            XCTAssertTrue(AgentBlock.steps([.tool(internalStep)]).isEmpty)
            XCTAssertEqual(ChatView.status(reply(.streaming, [internalStep]), busy: true), "Thinking")
            XCTAssertEqual(ChatView.status(reply(.streaming, [tool("a", .awaitingApproval, raw: name)]), busy: true), "Waiting for your approval")
        }

        // A worker browsing in the background, as Muse's task: its goal stays under the avatar while the card changes.
        func worker(_ state: String, doing: String? = nil) -> Worker {
            let json = #"{"id":"w1","title":"✈️ Comparing flights","chatId":"c1","state":"\#(state)","startedAt":0"#
                + (doing.map { #","doing":"\#($0)""# } ?? "") + "}"
            return try! JSONDecoder().decode(Worker.self, from: Data(json.utf8))
        }
        let runs = [worker("running"), worker("done"), worker("waiting")]
        XCTAssertTrue(ChatView.stoppableWork(runs, in: "other").isEmpty)
        XCTAssertEqual(ChatView.stoppableWork(runs, in: "c1").map { $0.state }, [.running, .waiting])
        XCTAssertEqual(ChatView.status(reply(.complete, [tool("a")]), busy: false,
                                       workers: [worker("running", doing: "Entering Stockholm")]), "✈️ Comparing flights")
        let url = "https://www.example.org/flights?date=tomorrow"
        XCTAssertEqual(ChatView.browserStep(worker("running", doing: "Entering Stockholm"), url: url), "Entering Stockholm")
        XCTAssertEqual(ChatView.browserStep(worker("running"), url: url), "example.org")
        for step in ["Looked at another.org", "Looking at another.org", "Using the browser"] {
            XCTAssertEqual(ChatView.browserStep(worker("running", doing: step), url: url), "example.org")
        }
        XCTAssertEqual(ChatView.browserStep(worker("running", doing: "✈️ Comparing flights"), url: url), "example.org")
        XCTAssertEqual(ChatView.browserStep(worker("running", doing: " "), url: "about:blank"), "Browsing")
        XCTAssertEqual(ChatView.status(reply(.complete, []), busy: false, workers: [worker("running")]), "✈️ Comparing flights")
        XCTAssertNil(ChatView.status(reply(.complete, []), busy: false, workers: [worker("done", doing: "Entering Stockholm")]))
        XCTAssertEqual(ChatView.status(reply(.streaming, [tool("b", .running)]), busy: true, workers: [worker("running")]),
                       "Searching the web", "the chat's own reply first")
    }

    /// Muse's browser card says what it's doing in that browser (owner 2026-12-13): the reply's latest step there.
    func testTheBrowserCardSaysItsLatestStepInThatBrowser() {
        func step(_ raw: String, _ status: ToolStatus, input: String?, output: String? = nil, doing: String, did: String) -> Part {
            .tool(ToolPart(toolCallId: doing, name: "Step", rawName: raw, status: status, summary: "", approvalId: nil,
                           doing: doing, did: did, input: input, output: output))
        }
        let open = step("mcp__krewbot__browser_open", .done, input: #"{"url":"https://kayak.com"}"#, output: "Opened browser b1. Snapshot…",
                        doing: "Opening a browser", did: "Opened a browser")
        let type = step("mcp__krewbot__browser_type", .running, input: #"{"browser":"b1","intent":"Enter Stockholm","ref":"e3"}"#,
                        doing: "Entering Stockholm", did: "Entered Stockholm")
        let other = step("mcp__krewbot__browser_click", .done, input: #"{"browser":"b2","ref":"e9"}"#, doing: "Clicking", did: "Clicked")
        let search = step("WebSearch", .running, input: #"{"query":"b1"}"#, doing: "Searching the web", did: "Searched the web")
        XCTAssertEqual(ChatView.browserActivity([open], browserId: "b1"), "Opened a browser")
        XCTAssertEqual(ChatView.browserActivity([open, type, other, search], browserId: "b1"), "Entering Stockholm",
                       "its own latest step, not another browser's or a search's")
        XCTAssertEqual(ChatView.browserActivity([open, type, other], browserId: "b2"), "Clicked")
        XCTAssertNil(ChatView.browserActivity([open], browserId: "b3"))
        let cut = step("mcp__krewbot__browser_type", .done, input: #"{"browser":"b1","text":"a very long te"#, doing: "Typing", did: "Typed")
        XCTAssertEqual(ChatView.browserActivity([open, cut], browserId: "b1"), "Typed", "a cut-off input still names its browser")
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
        XCTAssertTrue(MessageView.working(reply(.streaming, [words, tool(.running)]), textArriving: false),
                      "a step running: it isn't drawn, so the dots show")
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

    /// The switch moved from Advanced to the KrewBot page: what people look for finds it there.
    func testSettingsSearchFindsWorkOnItsOwn() {
        for q in ["check-in", "Background", "off", "work on its own", "on its own"] { XCTAssertTrue(SettingsPage.muse.matches(q), q) }
        XCTAssertTrue(SettingsPage.advanced.matches("check-in"), "its hours are there")
    }

    @MainActor func testThePromiseSwitchesSayWhenNothingIsLookedFor() {
        let says = "No promises are looked for while “Work on its own” is off."
        XCTAssertEqual(CheckInCard.paused(checkIn: false, PromisesFinding(mail: true, texts: false), messagesOn: false), says)
        XCTAssertEqual(CheckInCard.paused(checkIn: false, PromisesFinding(mail: false, texts: true), messagesOn: true), says)
        XCTAssertNil(CheckInCard.paused(checkIn: true, PromisesFinding(mail: true, texts: true), messagesOn: true), "the check-in is on")
        XCTAssertNil(CheckInCard.paused(checkIn: false, PromisesFinding(mail: false, texts: false), messagesOn: true), "both are off anyway")
        // The switch for texts doesn't show on this device, or there are none at all.
        XCTAssertNil(CheckInCard.paused(checkIn: false, PromisesFinding(mail: false, texts: true), messagesOn: false))
        XCTAssertNil(CheckInCard.paused(checkIn: false, PromisesFinding(), messagesOn: true))
    }
}
