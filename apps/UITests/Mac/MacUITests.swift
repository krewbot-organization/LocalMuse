// The Mac app driven like a user (design §16): one rail of icons (Muse's layout) with every section. Data comes from the seeded
// test server (server/test/support/seed-ui.ts).
import AppKit
import XCTest

final class MacUITests: XCTestCase {
    var app: XCUIApplication!

    /// Tests that fail because the app is wrong, skipped until it's fixed: why.
    static let appBugs: [String: String] = [:]

    override func setUpWithError() throws {
        if let bug = Self.appBugs.first(where: { name.contains($0.key) })?.value { throw XCTSkip(bug) }
        continueAfterFailure = false
        app = try launchApp()
    }

    func testUsagePrivacyOnboarding() throws {
        app.terminate()
        app.launchEnvironment["KREWBOT_UI_TEST_USAGE"] = UUID().uuidString
        app.launch()
        guard app.buttons["firstrun.skipName"].waitForExistence(timeout: 12) else {
            throw XCTSkip("Use a seeded first-run server")
        }
        app.buttons["firstrun.skipName"].click()
        let usage = app.buttons["firstrun.clientUsage"]
        let chats = app.buttons["firstrun.share"]
        XCTAssertTrue(usage.waitForExistence(timeout: 10))
        XCTAssertEqual(usage.value as? String, "On")
        attachSettled(app.windows.firstMatch, "usage-defaults")
        XCTAssertEqual(chats.value as? String, "Off")
        usage.click()
        XCTAssertEqual(usage.value as? String, "Off")
        XCTAssertEqual(chats.value as? String, "Off")
        chats.click()
        XCTAssertEqual(chats.value as? String, "On")
        XCTAssertEqual(usage.value as? String, "Off")
        attachSettled(app.windows.firstMatch, "independent-sharing")
    }

    func testUsagePrivacy() {
        app.terminate()
        app.launchEnvironment["KREWBOT_UI_TEST_USAGE"] = UUID().uuidString
        app.launch()
        open("Settings")
        settingsCategory("privacy")
        XCTAssertFalse(app.staticTexts["App usage privacy"].exists)
        let toggle = app.descendants(matching: .any)["privacy.clientUsage"].firstMatch
        for _ in 0..<8 {
            if toggle.exists && toggle.isHittable { break }
            app.windows.firstMatch.scroll(byDeltaX: 0, deltaY: -350)
        }
        XCTAssertTrue(toggle.waitForExistence(timeout: 5))
        func assertSharing(_ enabled: Bool) {
            let state = NSPredicate { _, _ in
                guard let value = toggle.value else { return false }
                return String(describing: value) == (enabled ? "1" : "0")
            }
            let check = XCTNSPredicateExpectation(predicate: state, object: toggle)
            XCTAssertEqual(XCTWaiter.wait(for: [check], timeout: 5), .completed)
        }
        assertSharing(true)
        attachSettled(app.windows.firstMatch, "usage-on")
        toggle.click()
        assertSharing(false)
        attachSettled(app.windows.firstMatch, "usage-off")
    }

    override func tearDown() {
        if let app {
            let capture = XCTAttachment(screenshot: app.windows.firstMatch.screenshot())
            capture.name = name
            capture.lifetime = .keepAlways
            add(capture)
        }
        app?.terminate()
    }

    /// An MCP server that runs on this Mac: its setup pasted, what will run shown, then approved; its tool asks in the
    /// chat, runs here and answers there.
    func testAddServerFromThisMac() {
        let script = URL(fileURLWithPath: #filePath).deletingLastPathComponent()
            .appendingPathComponent("../../../server/test/support/fake-mac-mcp.sh").standardizedFileURL.path
        app.terminate()
        app.launchEnvironment["KREWBOT_UI_TEST_MAC_TOOLS"] = "1"
        app.launch()
        open("Settings")
        // As on someone else's assistant: this Mac hasn't let it.
        settingsCategory("thisMac")
        app.waitFor("use this Mac")
        // The page's first switch (macOS gives a form's switches no label).
        let use = app.switches.firstMatch
        XCTAssertTrue(use.waitForExistence(timeout: 10))
        if "\(use.value ?? "")" == "1" { use.click() }
        settingsCategory("connections")
        let add = app.descendants(matching: .any)["connections.addApp"].firstMatch
        XCTAssertTrue(add.waitForExistence(timeout: 10))
        add.click()
        let fromMac = app.buttons["connections.addFromMac"].firstMatch
        XCTAssertTrue(fromMac.waitForExistence(timeout: 10))
        for _ in 0..<20 where !fromMac.isHittable { app.windows.firstMatch.scroll(byDeltaX: 0, deltaY: -400) }
        attachSettled(app.windows.firstMatch, "mac-mcp-1-all-connections")
        fromMac.click()
        let setup = app.textViews["macServer.setup"].firstMatch
        XCTAssertTrue(setup.waitForExistence(timeout: 10))
        attachSettled(app.windows.firstMatch, "mac-mcp-2-paste")
        setup.click()
        setup.typeText("not a setup")
        app.buttons["Continue"].firstMatch.click()
        app.waitFor("isn't an MCP server's setup")
        attachSettled(app.windows.firstMatch, "mac-mcp-3-wrong")
        setup.click()
        setup.typeKey("a", modifierFlags: .command)
        let json = #"{"mcpServers": {"Recipes": {"command": "/bin/sh", "args": ["\#(script)", "my kitchen"], "env": {"RECIPES_KEY": "s3cret"}}}}"#
        // Pasted, as a person does: typing it would meet smart quotes.
        copy(json)
        setup.typeKey("v", modifierFlags: .command)
        app.buttons["Continue"].firstMatch.click()
        app.waitFor("Run this on your Mac?")
        app.waitFor("'my kitchen'")
        app.waitFor("RECIPES_KEY")
        XCTAssertFalse(app.element(containing: "s3cret").exists)
        attachSettled(app.windows.firstMatch, "mac-mcp-4-review")
        // A Mac that hasn't let the assistant use it: asked right here, and nothing runs before.
        let allow = app.buttons.matching(NSPredicate(format: "(label BEGINSWITH 'Let ' OR title BEGINSWITH 'Let ') AND (label ENDSWITH 'use this Mac' OR title ENDSWITH 'use this Mac')")).firstMatch
        XCTAssertTrue(allow.waitForExistence(timeout: 5))
        XCTAssertFalse(app.buttons["Run and add"].firstMatch.isEnabled)
        allow.click()
        XCTAssertTrue(allow.waitForNonExistence(timeout: 10))
        app.buttons["Run and add"].firstMatch.click()
        app.waitUntilGone("Run this on your Mac?", timeout: 60)
        let row = app.descendants(matching: .any).matching(NSPredicate(format: "identifier BEGINSWITH 'connections.connector.' AND label CONTAINS 'Recipes'")).firstMatch
        for _ in 0..<20 where !(row.exists && row.isHittable) { app.windows.firstMatch.scroll(byDeltaX: 0, deltaY: 400) }
        XCTAssertTrue(row.waitForExistence(timeout: 10))
        attachSettled(app.windows.firstMatch, "mac-mcp-5-added")
        row.click()
        app.waitFor("Runs on")
        attachSettled(app.windows.firstMatch, "mac-mcp-6-page")
        XCTAssertFalse(app.buttons["connector.addAccount"].exists)

        open("Chat")
        XCTAssertTrue(app.composer.waitForExistence(timeout: 15))
        app.composer.click()
        app.composer.typeText("usetool:recipes__search_recipes\n")
        let approve = app.buttons.matching(NSPredicate(format: "label BEGINSWITH 'Allow' OR label BEGINSWITH 'Approve' OR title BEGINSWITH 'Allow' OR title BEGINSWITH 'Approve'")).firstMatch
        XCTAssertTrue(approve.waitForExistence(timeout: 30))
        attachSettled(app.windows.firstMatch, "mac-mcp-7-asks")
        approve.click()
        app.waitFor("Tomato soup from my kitchen", timeout: 30)
        attachSettled(app.windows.firstMatch, "mac-mcp-8-answer")

        // Removed: its setup leaves this Mac's Keychain too.
        open("Settings")
        settingsCategory("connections")
        for _ in 0..<20 where !(row.exists && row.isHittable) { app.windows.firstMatch.scroll(byDeltaX: 0, deltaY: -200) }
        row.click()
        let remove = app.buttons["Remove app"].firstMatch
        XCTAssertTrue(remove.waitForExistence(timeout: 10))
        remove.click()
        let confirm = app.sheets.buttons.matching(NSPredicate(format: "label BEGINSWITH 'Remove' OR title BEGINSWITH 'Remove'")).firstMatch
        if confirm.waitForExistence(timeout: 3) { confirm.click() }
        XCTAssertTrue(row.waitForNonExistence(timeout: 10))
    }

    /// Puts `text` on the clipboard, and what was there back when the test ends.
    private func copy(_ text: String) {
        let board = NSPasteboard.general
        let before = (board.pasteboardItems ?? []).map { item in item.types.compactMap { type in item.data(forType: type).map { (type, $0) } } }
        addTeardownBlock {
            board.clearContents()
            board.writeObjects(before.map { contents in
                let item = NSPasteboardItem()
                for (type, data) in contents { item.setData(data, forType: type) }
                return item
            })
        }
        board.clearContents()
        board.setString(text, forType: .string)
    }

    private func settingsCategory(_ id: String) {
        let row = app.descendants(matching: .any)["settings.\(id)"]
        XCTAssertTrue(row.waitForExistence(timeout: 10), "no \(id) category in Settings")
        row.click()
    }

    private func open(_ section: String) {
        // Every destination is an icon on the rail (Muse's layout, 2026-12-02), found by its identifier: its label
        // carries its count. The rail fills in once the app has connected (slower on a cold first launch).
        let icon = app.buttons["rail.\(section.lowercased())"].firstMatch
        XCTAssertTrue(icon.waitForExistence(timeout: 20), "no \(section) on the rail")
        icon.click()
    }

    /// The assistant's panel (its face at the top of a chat), on a tab: Schedules, Approvals or Identity.
    private func openPanel(_ tab: String) {
        // The face is at the top of a chat: from another page, the main chat first.
        if !app.buttons["chat.header"].exists { open("Chat") }
        let face = app.buttons["chat.header"].firstMatch
        XCTAssertTrue(face.waitForExistence(timeout: 20), "no face at the top of the chat")
        if !app.descendants(matching: .any)["assistant.panel"].exists { face.click() }
        let segment = app.buttons["panel.tab.\(tab.lowercased())"].firstMatch
        XCTAssertTrue(segment.waitForExistence(timeout: 10), "no \(tab) tab in the assistant's panel")
        segment.click()
    }

    /// A chat by its title, from the chats column (the Chats button at the top left opens it, Muse's); the main chat
    /// is the rail's Chat.
    private func openChat(_ title: String) {
        let column = app.descendants(matching: .any)["chats.column"]
        if !column.exists {
            // The Chats button is on chat pages only (a page shows the side-by-side chat's toggle there).
            if !app.buttons["toolbar.chats"].exists { open("Chat") }
            let button = app.buttons["toolbar.chats"].firstMatch
            XCTAssertTrue(button.waitForExistence(timeout: 20), "no Chats button")
            button.click()
        }
        let row = column.element(containing: title)
        XCTAssertTrue(row.waitForExistence(timeout: 15), "no \(title) in the chats column")
        row.click()
    }

    func testVisualLayoutsAtSmallAndLargeSizes() {
        XCTAssertTrue(app.composer.waitForExistence(timeout: 15))
        for size in [CGVector(dx: 900, dy: 650), CGVector(dx: 1440, dy: 900)] {
            app.terminate()
            app.launchArguments = ["-ApplePersistenceIgnoreState", "YES", "-LocalMuseTestWidth", String(Int(size.dx)), "-LocalMuseTestHeight", String(Int(size.dy))]
            app.launch()
            XCTAssertTrue(app.composer.waitForExistence(timeout: 15))
            let window = app.windows.firstMatch
            // The test size is set a moment after launch (UITestWindow).
            let sized = Date().addingTimeInterval(5)
            while abs(window.frame.width - size.dx) > 8 && Date() < sized { RunLoop.current.run(until: Date().addingTimeInterval(0.2)) }
            XCTAssertEqual(window.frame.width, size.dx, accuracy: 8)
            XCTAssertEqual(window.frame.height, size.dy, accuracy: 8)
            let capture = XCTAttachment(screenshot: window.screenshot())
            capture.name = "Chat-\(Int(size.dx))"
            capture.lifetime = .keepAlways
            add(capture)
            open("Feed")
            let feed = XCTAttachment(screenshot: window.screenshot())
            feed.name = "Feed-\(Int(size.dx))"
            feed.lifetime = .keepAlways
            add(feed)
            open("Chat")
        }
    }

    /// The README's screenshots at 1440×900, against the showcase seed (apps/scripts/screenshots.sh);
    /// skipped otherwise. Each screen waits for a known title, then until two captures in a row are the same.
    func testReadmeScreenshots() throws {
        try requireScreenshotRun()
        app.terminate()
        app.launchArguments = ["-ApplePersistenceIgnoreState", "YES", "-LocalMuseTestWidth", "1440", "-LocalMuseTestHeight", "900"]
        app.launch()
        let window = app.windows.firstMatch
        XCTAssertTrue(app.composer.waitForExistence(timeout: 20))
        // The side chats are in the Chats panel now: the main chat's reply is what shows.
        app.waitFor("Osteria Verde", timeout: 20)
        // A reply's steps aren't in the chat (they're in its menu); its approval is.
        XCTAssertTrue(app.buttons["Allow once"].firstMatch.waitForExistence(timeout: 15))
        attachSettled(window, "mac-chat")

        open("Feed")
        app.waitFor("Package arriving today")
        attachSettled(window, "mac-feed")
    }

    /// Start fresh: a right-click on the main chat in the chats column, one confirmation, a divider; the assistant no
    /// longer knows what was said above it, which stays on screen (the test server's "recall:").
    func testStartFreshFromTheMainChat() {
        let field = app.composer
        XCTAssertTrue(field.waitForExistence(timeout: 15))
        field.click()
        field.typeText("my locker word is walnut\r")
        app.waitFor("You said: my locker word is walnut", timeout: 60)
        field.typeText("recall:walnut\r")
        app.waitFor("I remember walnut.", timeout: 60)
        attachSettled(app.windows.firstMatch, "mac-1-before")

        let column = app.descendants(matching: .any)["chats.column"]
        if !column.exists {
            let button = app.buttons["toolbar.chats"].firstMatch
            XCTAssertTrue(button.waitForExistence(timeout: 20), "no Chats button")
            button.click()
        }
        let main = column.element(containing: "I remember walnut")
        XCTAssertTrue(main.waitForExistence(timeout: 15), "no main chat in the chats column")
        main.rightClick()
        let start = app.menuItems["Start fresh…"]
        XCTAssertTrue(start.waitForExistence(timeout: 5), "no Start fresh in the main chat's menu")
        attachSettled(app.windows.firstMatch, "mac-2-menu")
        start.click()
        let confirm = app.buttons["Start fresh"].firstMatch
        XCTAssertTrue(confirm.waitForExistence(timeout: 5), "no confirmation")
        attachSettled(app.windows.firstMatch, "mac-3-confirm")
        confirm.click()

        XCTAssertTrue(app.descendants(matching: .any)["chat.startedFresh"].waitForExistence(timeout: 15), "no divider")
        XCTAssertTrue(app.element(containing: "I remember walnut.").exists, "the messages above went")
        attachSettled(app.windows.firstMatch, "mac-4-divider")
        field.click()
        field.typeText("recall:walnut\r")
        app.waitFor("I don't know anything about walnut.", timeout: 60)
        attachSettled(app.windows.firstMatch, "mac-5-after")
    }

    func testChatSendsAndStreamsTheReply() {
        let field = app.composer
        XCTAssertTrue(field.waitForExistence(timeout: 15))
        field.click()
        field.typeText("hello from the Mac\r")
        app.waitFor("You said: hello from the Mac", timeout: 60)

        // The copy button under the reply puts the whole reply on the clipboard.
        NSPasteboard.general.clearContents()
        let copy = app.buttons.matching(NSPredicate(format: "label == %@", "Copy message")).allElementsBoundByIndex.last { $0.isHittable }
        XCTAssertNotNil(copy, "no copy button under the reply")
        copy?.click()
        XCTAssertTrue(NSPasteboard.general.string(forType: .string)?.contains("You said: hello from the Mac") == true)
    }

    /// A message to paste, in a quote, is one block with its own Copy button (shown with the pointer over it): it
    /// copies just the quote, as plain text.
    func testAQuotedDraftCopiesOnItsOwn() {
        let field = app.composer
        XCTAssertTrue(field.waitForExistence(timeout: 15))
        field.click()
        field.typeText("quotedraft:\r")
        let quote = app.waitFor("Hi Ahmed, thanks for the offer.", timeout: 60)
        XCTAssertTrue("\(quote.value ?? "")".contains("See the job"), "the quote's lines are one text, selected together")
        quote.hover()
        let copy = app.buttons.matching(NSPredicate(format: "label == %@", "Copy quote")).firstMatch
        XCTAssertTrue(copy.waitForExistence(timeout: 5), "no Copy on the quote")
        attachSettled(app.windows.firstMatch, "Mac, a quoted draft with its Copy")
        NSPasteboard.general.clearContents()
        copy.click()
        XCTAssertEqual(NSPasteboard.general.string(forType: .string),
                       "Hi Ahmed, thanks for the offer.\n\nScope: 10 posts and 10 comments.\nSee the job (https://upwork.com/j/1).")
    }

    /// The Mac slept mid-reply (the test server's "sleepmac:"): on waking it says what happened and offers keep
    /// awake; Keep it awake turns it on and says so (decisions of 2026-11-15).
    func testAfterASleepTheMacExplainsAndOffersKeepAwake() {
        let field = app.composer
        XCTAssertTrue(field.waitForExistence(timeout: 15))
        field.click()
        field.typeText("sleepmac:lid closing\r")
        let keep = app.buttons["Keep it awake"]
        XCTAssertTrue(keep.waitForExistence(timeout: 60), "no keep-awake offer after waking")
        app.waitFor("Your Mac went to sleep at")
        app.waitFor("Carrying on where I stopped.", timeout: 30)
        attachSettled(app.windows.firstMatch, "Mac, after the sleep")
        keep.click()
        app.waitFor("Keep awake is on", timeout: 15)
        attachSettled(app.windows.firstMatch, "Mac, keep awake on")
    }

    func testTaskConsentResumesInChat() {
        let field = app.composer
        XCTAssertTrue(field.waitForExistence(timeout: 15))
        field.click()
        field.typeText("Check ingredient prices.\r")
        app.waitFor("Check where you're signed in?", timeout: 60)
        let decline = app.buttons["Not now"].firstMatch
        XCTAssertTrue(app.buttons["Allow"].firstMatch.waitForExistence(timeout: 15))
        XCTAssertTrue(decline.waitForExistence(timeout: 15))
        attachSettled(app.windows.firstMatch, "Task consent in chat")
        decline.click()
        app.waitFor("Continuing with public prices.", timeout: 60)
        // The collapsed receipt is also called "Not now". Only the decision buttons disappear.
        XCTAssertTrue(app.buttons["Allow"].firstMatch.waitForNonExistence(timeout: 10))
        attachSettled(app.windows.firstMatch, "Task continued in chat")
    }

    func testWorkStaysInChat() {
        let field = app.composer
        XCTAssertTrue(field.waitForExistence(timeout: 15))
        field.click()
        field.typeText("worker:Compare lamp prices\r")
        app.waitFor("I'm on it.", timeout: 60)
        let stop = app.buttons["Stop work in this chat"].firstMatch
        XCTAssertTrue(stop.waitForExistence(timeout: 15))
        XCTAssertFalse(app.buttons["worker.stop"].exists)
        stop.click()
        openPanel("Approvals")
        XCTAssertFalse(app.buttons["panel.tab.background"].exists)
    }

    /// A Buy card for a button without a label: the assistant's words, apart from the action (the page's text), and
    /// never a link (the test server's "buycard:").
    func testABuyCardSaysWhatTheButtonDoes() {
        let field = app.composer
        XCTAssertTrue(field.waitForExistence(timeout: 15))
        field.click()
        field.typeText("buycard:Pays 120.00 for a [desk lamp](https://x.example)\r")
        let says = app.descendants(matching: .any)["approval.says"].firstMatch
        XCTAssertTrue(says.waitForExistence(timeout: 60))
        // Plain text: what looks like a link shows as typed.
        let words = "\(says.label) \(says.value as? String ?? "")"
        XCTAssertTrue(words.contains("KrewBot says: Pays 120.00 for a [desk lamp](https://x.example)"), words)
        XCTAssertTrue(app.buttons["Allow once"].firstMatch.exists)
        XCTAssertFalse(app.buttons["Always allow"].firstMatch.exists)
        attachSettled(app.windows.firstMatch, "Mac, Buy card")
        app.buttons["Don't allow"].firstMatch.click()
        XCTAssertTrue(app.buttons["Don't allow"].firstMatch.waitForNonExistence(timeout: 10))
    }

    /// A worker's approval card shows in the chat that started it, with the task title; answering it there
    /// clears it (the test server's "workerpush:", whose worker asks to push).
    func testAWorkersApprovalShowsInItsChat() {
        let field = app.composer
        XCTAssertTrue(field.waitForExistence(timeout: 15))
        field.click()
        field.typeText("workerpush:Push the code\r")
        XCTAssertTrue(app.buttons["Don't allow"].firstMatch.waitForExistence(timeout: 60))
        // While one waits, the face at the top of the chat counts it (Approvals are in its panel).
        let face = app.buttons["chat.header"].firstMatch
        XCTAssertTrue(face.waitForExistence(timeout: 10))
        XCTAssertTrue(app.buttons.matching(NSPredicate(format: "identifier == 'chat.header' AND label CONTAINS 'waiting'")).firstMatch.waitForExistence(timeout: 10))
        attachSettled(app.windows.firstMatch, "Mac, a worker's approval in its chat")
        app.buttons["Don't allow"].firstMatch.click()
        // The original user message still contains the task title.
        XCTAssertTrue(app.buttons["Don't allow"].firstMatch.waitForNonExistence(timeout: 10))
        XCTAssertTrue(app.buttons.matching(NSPredicate(format: "identifier == 'chat.header' AND label CONTAINS 'waiting'")).firstMatch.waitForNonExistence(timeout: 10))
    }

    func testFeedCardsAndContextMenu() {
        open("Feed")
        app.waitFor("Dentist moved to Thu 15:00")
        // An email read through Gmail by Composio shows as from Gmail too.
        app.waitFor("Parcel arrives Saturday")
        app.waitFor("Gmail · mail.google.com")
        attachSettled(app.windows.firstMatch, "feed-composio-gmail")
        app.waitFor("Board meeting cancelled")
        app.element(containing: "Humanoid robots reach a second carmaker").rightClick()
        app.waitFor("Found by searching “humanoid robot pilots”")
        app.menuItems["Hide"].click()
        app.waitUntilGone("Humanoid robots reach a second carmaker")
    }

    func testToDoLibrarySchedulesAndSettings() {
        open("To-do")
        app.waitFor("Sign the Acme PO")
        app.waitFor("Renew car insurance")

        // The Library opens on its Spaces (Muse's); the files are under Documents.
        open("Library")
        app.waitFor("Reading list")
        app.descendants(matching: .any)["library.column.Files"].firstMatch.click()
        app.waitFor("q3-summary.md")
        app.element(containing: "q3-summary.md").rightClick()
        XCTAssertTrue(app.menuItems["Show in Finder"].waitForExistence(timeout: 5))
        app.typeKey(.escape, modifierFlags: [])

        openPanel("Schedules")
        app.waitFor("Call the bank")
        app.waitFor("Weekly summary")

        // Settings is in categories: open each one, then find its settings.
        open("Settings")
        settingsCategory("model")
        app.scrollTo("Anthropic web search")
        settingsCategory("usage")
        app.waitFor("Claude Opus 5.5")
        app.waitFor("4.6k") // input + output; cache reads stay in the small print
        let vendors = app.descendants(matching: .any).matching(NSPredicate(format: "identifier BEGINSWITH 'usage.chat.' AND label BEGINSWITH 'Vendors'")).firstMatch // other tests' chats may come first
        XCTAssertTrue(vendors.waitForExistence(timeout: 10), "no chat in Usage")
        XCTAssertEqual(vendors.label, "Vendors, context 71 percent full")
        XCTAssertFalse(app.descendants(matching: .any)["usage.metrics"].exists, "metrics are off: nothing about them")
        settingsCategory("connections")
        // In the page's order: Apps (Add an app…, as on the iPhone), the vault, then skills.
        app.scrollTo("Add an app…")
        app.scrollTo("Nothing saved yet.")
        app.scrollTo("weekly-report")
        settingsCategory("advanced")
        app.scrollTo("Background check-in")
    }

    /// Settings → KrewBot ends with the SOUL.md and MEMORY.md cards, as in Muse (design §7): open one, edit and save it. The other
    /// pages are in Library → System files, the assistant's whole folder: a folder opens in place, a file to read and edit.
    func testSoulAndMemoryCards() {
        open("Settings")
        settingsCategory("muse")
        XCTAssertFalse(app.staticTexts["Your instructions"].exists)
        _ = app.scrollTo("Soul and memory")
        let soul = app.descendants(matching: .any)["memory.card.soul"]
        XCTAssertTrue(soul.waitForExistence(timeout: 10), "no SOUL.md card")
        XCTAssertTrue(app.descendants(matching: .any)["memory.card.memory"].exists, "no MEMORY.md card")
        for gone in ["user", "now", "people"] {
            XCTAssertFalse(app.descendants(matching: .any)["memory.card.\(gone)"].exists, "a \(gone) card: only SOUL.md and MEMORY.md have one")
        }
        attachSettled(app.windows.firstMatch, "mac-soul-memory-cards")
        soul.click()
        app.waitFor("You're not a chatbot", timeout: 10)
        app.buttons["memory.edit"].click()
        let editor = app.textViews["memory.editor"]
        XCTAssertTrue(editor.waitForExistence(timeout: 5))
        editor.click()
        editor.typeKey(.downArrow, modifierFlags: .command)
        editor.typeText("\n- Use metric units.")
        app.buttons["memory.save"].click()
        app.waitFor("Use metric units.", timeout: 10)
        attachSettled(app.windows.firstMatch, "mac-soul-saved")
        app.buttons["Done"].click()
        app.descendants(matching: .any)["memory.card.memory"].click()
        app.waitFor("What I know about you", timeout: 10)
        attachSettled(app.windows.firstMatch, "mac-memory-sheet")
        app.buttons["Done"].click()

        // Library → System files: the folder as a table; memory opens in place, then a person's page.
        open("Library")
        app.buttons["System files"].firstMatch.click()
        for path in ["memory", "memory/pages", "memory/pages/anna.md"] {
            let row = app.descendants(matching: .any)["systemfiles.row.\(path)"]
            XCTAssertTrue(row.waitForExistence(timeout: 10), "no \(path) in System files")
            row.click()
        }
        let page = app.textViews["systemfiles.editor"]
        XCTAssertTrue(page.waitForExistence(timeout: 10), "Anna's page didn't open as editable text")
        XCTAssertTrue((page.value as? String ?? "").contains("is a nurse in Milan"), "Anna's page shows the wrong text")
        attachSettled(app.windows.firstMatch, "mac-system-files-page")
        app.buttons["systemfiles.done"].click()
        XCTAssertTrue(app.descendants(matching: .any)["systemfiles.row.memory/USER.md"].exists, "USER.md isn't in System files")
        attachSettled(app.windows.firstMatch, "mac-system-files")
    }

    /// Beta feedback, 2026-11-25: clicking a Tracking item opens it, with its details and actions.
    func testClickingATrackingItemOpensIt() {
        open("To-do")
        app.element(containing: "Quote expires Friday").click()
        XCTAssertTrue(app.element(containing: "From the chat").waitForExistence(timeout: 10), "clicking did nothing")
        XCTAssertTrue(app.buttons["Open in chat"].exists)
        attachSettled(app.windows.firstMatch, "tracking-detail")
        app.buttons["Done"].click()
        app.waitUntilGone("From the chat")
    }

    /// Beta feedback, 2026-11-25: a message typed and not sent is still there after leaving the chat.
    /// The chat's header is solid, so messages don't show through it (screenshot attached).
    func testAnUnsentDraftStaysWithTheChatAndTheHeaderIsSolid() {
        let field = app.composer
        XCTAssertTrue(field.waitForExistence(timeout: 15))
        field.click()
        field.typeText("a half-written thought")
        openPanel("Schedules")
        app.waitFor("Call the bank")
        openChat("Password cards")
        XCTAssertTrue(app.composer.waitForExistence(timeout: 10), "this chat's box is empty: each chat has its own draft")
        // Enough long messages that the chat scrolls, then scroll up a little: text passes under the title.
        for i in 1...10 {
            app.composer.click()
            app.composer.typeText("message \(i) to fill the chat\r")
            app.waitFor("You said: message \(i) to fill", timeout: 60)
        }
        app.element(containing: "You said: message 10 to fill").scroll(byDeltaX: 0, deltaY: 150)
        attachSettled(app.windows.firstMatch, "chat-header-scrolled")
        open("Chat")
        // Found by its text: a box with text may no longer report its placeholder.
        let kept = app.descendants(matching: .any).matching(NSPredicate(format: "value == 'a half-written thought'")).firstMatch
        XCTAssertTrue(kept.waitForExistence(timeout: 10), "the draft was lost")
    }

    /// Beta feedback, 2026-11-25: Shift+Return adds a line in the message box; Return sends both lines.
    func testShiftReturnAddsALineAndReturnSends() {
        let field = app.composer
        XCTAssertTrue(field.waitForExistence(timeout: 15))
        field.click()
        field.typeText("line one")
        app.typeKey(.return, modifierFlags: .shift)
        field.typeText("line two")
        XCTAssertFalse(app.element(containing: "You said: line one").waitForExistence(timeout: 5), "Shift+Return sent the message")
        attachSettled(app.windows.firstMatch, "shift-return-two-lines")
        app.typeKey(.return, modifierFlags: [])
        app.waitFor("You said: line one", timeout: 60)
        app.waitFor("line two", timeout: 10)
    }

    /// Beta feedback of 2026-11-25 and the review of 2026-11-27: the connection is one row (Change… opens the
    /// providers); on a Claude subscription the chats' model is picked from a menu, applied at once, nothing pasted.
    func testPickAnthropicModelOnTheSubscription() {
        open("Settings")
        settingsCategory("model")
        app.waitFor("Claude subscription")
        app.waitFor("Check-ins, Feed and titles")
        XCTAssertFalse(app.buttons["Sign in with Claude"].exists, "signed in: no sign-in on the page")
        app.buttons["model.change"].click()
        app.waitFor("How KrewBot reaches a model")
        attachSettled(app.windows.firstMatch, "provider-sheet")
        app.buttons["Cancel"].click()
        app.waitUntilGone("How KrewBot reaches a model")
        let menu = app.popUpButtons["model.menu.Chats"]
        XCTAssertTrue(menu.waitForExistence(timeout: 10), "no model menu on the subscription")
        menu.click()
        app.menuItems["Claude Opus 5.5"].click()
        app.waitFor("Model saved.")
        XCTAssertEqual(app.popUpButtons["model.menu.Chats"].value as? String, "Claude Opus 5.5")
        attachSettled(app.windows.firstMatch, "model-saved")
        // Back to the default (the shared test server's other tests expect it).
        app.popUpButtons["model.menu.Chats"].click()
        app.menuItems.matching(NSPredicate(format: "title CONTAINS[c] 'default'")).firstMatch.click()
    }

    /// The rail's + (owner, 2026-12-02): two ways to add an assistant; "Get a private server" starts, signed out, with
    /// Sign in with Apple (Apple's web page on the Mac).
    func testPlusOffersAPrivateServerAfterSignIn() {
        let plus = app.buttons["rail.addAssistant"].firstMatch
        XCTAssertTrue(plus.waitForExistence(timeout: 20), "no + on the rail")
        plus.click()
        XCTAssertTrue(app.descendants(matching: .any)["addAssistant.connect"].waitForExistence(timeout: 10), "no Connect your own")
        app.descendants(matching: .any)["addAssistant.buy"].firstMatch.click()
        XCTAssertTrue(app.buttons["account.signInWithApple"].waitForExistence(timeout: 15), "no Sign in with Apple first")
        app.waitFor("Get your private server")
        attachSettled(app.windows.firstMatch, "private-server-sign-in")
    }

    /// The Mac's free trial through Stripe, stood in for (KREWBOT_UI_TEST_CHECKOUT): the free trial's button opens Checkout's sheet;
    /// paid, the page says the server is being created, then that it's ready.
    func testPrivateServerCheckoutCreatesTheServer() {
        app.terminate()
        app.launchEnvironment["KREWBOT_UI_TEST_PRIVATE_SERVER_STEP"] = "explain"
        app.launchEnvironment["KREWBOT_UI_TEST_CHECKOUT"] = "paid"
        app.launch()
        let plus = app.buttons["rail.addAssistant"].firstMatch
        XCTAssertTrue(plus.waitForExistence(timeout: 20), "no + on the rail")
        plus.click()
        let buyWay = app.descendants(matching: .any)["addAssistant.buy"].firstMatch
        XCTAssertTrue(buyWay.waitForExistence(timeout: 10), "no Get a private server")
        buyWay.click()
        let buy = app.buttons["privateServer.checkout"].firstMatch
        XCTAssertTrue(buy.waitForExistence(timeout: 10), "no Start your free trial now")
        // The plans side by side; with no Stripe price for Plus and Pro (the stand-in's account says none),
        // they're "Not yet available on the Mac".
        XCTAssertTrue(app.descendants(matching: .any)["plan.row.base"].firstMatch.exists, "no plans")
        let pro = app.descendants(matching: .any)["plan.row.pro"].firstMatch
        // The row's words are combined into its value on the Mac (its label is empty).
        XCTAssertTrue("\(pro.label) \(pro.value as? String ?? "")".contains("Not yet available on the Mac"), "pro: \(pro.debugDescription)")
        attachSettled(app.windows.firstMatch, "private-server-explain")
        buy.click()
        app.waitFor("Creating your private server…", timeout: 15)
        attachSettled(app.windows.firstMatch, "private-server-creating")
        XCTAssertTrue(app.buttons["privateServer.setUp"].waitForExistence(timeout: 20), "never ready")
        app.waitFor("Your private server is ready")
        attachSettled(app.windows.firstMatch, "private-server-ready")
    }

    /// Room for a new private server, as the stand-in answers (KREWBOT_UI_TEST_ROOM): full instead of the plans, then
    /// on the list; a held place above the plans; paid and the server late.
    func testPrivateServerRoom() {
        for mode in ["full", "held", "late"] {
            app.terminate()
            app.launchEnvironment["KREWBOT_UI_TEST_PRIVATE_SERVER_STEP"] = "explain"
            app.launchEnvironment["KREWBOT_UI_TEST_CHECKOUT"] = "paid"
            app.launchEnvironment["KREWBOT_UI_TEST_ROOM"] = mode
            app.launch()
            let plus = app.buttons["rail.addAssistant"].firstMatch
            XCTAssertTrue(plus.waitForExistence(timeout: 20), "no + on the rail")
            plus.click()
            let buyWay = app.descendants(matching: .any)["addAssistant.buy"].firstMatch
            XCTAssertTrue(buyWay.waitForExistence(timeout: 10), "no Get a private server")
            buyWay.click()
            switch mode {
            case "full":
                app.waitFor("We're full right now", timeout: 15)
                XCTAssertFalse(app.buttons["privateServer.checkout"].exists)
                attachSettled(app.windows.firstMatch, "room-full")
                app.buttons["noRoom.notify"].firstMatch.click()
                app.waitFor("You're on the list")
                attachSettled(app.windows.firstMatch, "room-listed")
            case "held":
                XCTAssertTrue(app.staticTexts["noRoom.held"].firstMatch.waitForExistence(timeout: 15), "no held place")
                XCTAssertTrue(app.buttons["privateServer.checkout"].exists)
                attachSettled(app.windows.firstMatch, "room-held")
            default:
                app.waitFor("Your payment went through", timeout: 15)
                attachSettled(app.windows.firstMatch, "room-late", timeout: 2)
            }
        }
    }

    /// The traffic lights stay put from page to page (#162): a chat's title bar was shorter than a page's.
    func testTrafficLightsStayPutAcrossTheRail() {
        let window = app.windows.firstMatch
        let close = window.buttons[XCUIIdentifierCloseWindow]
        var seen: [(String, CGRect)] = []
        for section in ["Chat", "Search", "Feed", "To-do", "Library", "Settings", "Chat"] {
            open(section)
            RunLoop.current.run(until: Date().addingTimeInterval(1)) // the title bar settles after the page
            XCTAssertTrue(close.exists, "no close button on \(section)")
            seen.append((section, close.frame.offsetBy(dx: -window.frame.minX, dy: -window.frame.minY)))
        }
        for (section, frame) in seen { XCTAssertEqual(frame, seen[0].1, "the traffic lights moved on \(section): \(seen)") }
    }

    func testSearchGroupsResults() {
        open("Search")
        let field = app.textFields["search.field"].firstMatch
        XCTAssertTrue(field.waitForExistence(timeout: 10))
        // The keyboard elsewhere first (the side-by-side chat's message box): the click must bring it to the field.
        app.buttons["toolbar.sideChat"].firstMatch.click()
        XCTAssertTrue(app.composer.waitForExistence(timeout: 10))
        // By coordinate: the bar's drawn border covers the box's center, so XCUITest calls it not hittable.
        app.composer.coordinate(withNormalizedOffset: CGVector(dx: 0.2, dy: 0.5)).click()
        app.composer.typeText("hi")
        field.click()
        field.typeText("dentist")
        app.waitFor("Dentist moved to Thu 15:00")
    }

    /// The open browsers are the assistant panel's Browser tab, each live, and live in their chat (Muse's,
    /// 2026-12-03); none on the rail. Run with and without KREWBOT_SEED_BROWSER=1 to check both.
    func testTheBrowserTabShowsWhatsOpen() {
        XCTAssertTrue(app.buttons["rail.feed"].waitForExistence(timeout: 20), "no rail")
        XCTAssertFalse(app.buttons["sidebar.browser"].exists, "a browser on the rail")
        openPanel("browser")
        let panel = app.descendants(matching: .any)["assistant.panel"]
        if hasSeededBrowser {
            XCTAssertTrue(panel.buttons["browser.open"].firstMatch.waitForExistence(timeout: 20), "no live browser in the tab")
            app.waitFor("1 browser session", timeout: 10)
            XCTAssertEqual(app.buttons.matching(identifier: "browser.open").count, 2, "not in the chat too")
            attachSettled(app.windows.firstMatch, "Mac, browser tab and chat card")
        } else {
            app.waitFor("Nothing open", timeout: 10)
        }
    }

    /// The main chat's live browser card (the seeded browser is the main chat's).
    private func openSeededBrowser() {
        if !app.buttons["chat.header"].exists { open("Chat") }
        let card = app.buttons["browser.open"].firstMatch
        XCTAssertTrue(card.waitForExistence(timeout: 20), "no live browser card in the chat")
        card.click()
    }

    func testBrowserPanelToolbarAcceptsPointerClicks() throws {
        try requireSeededBrowser()
        openSeededBrowser()
        let panel = app.descendants(matching: .any)["itemPanel"]
        XCTAssertTrue(app.descendants(matching: .any)["browser.live"].waitForExistence(timeout: 20))
        // A direct accessibility action can succeed even when the title bar eats pointer clicks.
        let center = CGVector(dx: 0.5, dy: 0.5)
        let options = panel.menuButtons["itemPanel.browserOptions"]
        XCTAssertTrue(options.waitForExistence(timeout: 5))
        options.coordinate(withNormalizedOffset: center).click()
        let page = app.menuItems["Open as a page"].firstMatch
        XCTAssertTrue(page.waitForExistence(timeout: 5))
        app.typeKey(.escape, modifierFlags: [])
        XCTAssertTrue(page.waitForNonExistence(timeout: 5))
        let close = panel.buttons["Close"].firstMatch
        XCTAssertTrue(close.exists)
        close.coordinate(withNormalizedOffset: center).click()
        XCTAssertTrue(panel.waitForNonExistence(timeout: 5))
        XCTAssertTrue(app.buttons["browser.open"].firstMatch.waitForExistence(timeout: 5))
    }

    func testLiveBrowserTakeOverAndHandBack() throws {
        try requireSeededBrowser()
        // An open browser is a live card in its chat, while it's open.
        openSeededBrowser()
        XCTAssertTrue(app.descendants(matching: .any)["browser.live"].waitForExistence(timeout: 20))
        app.buttons["browser.takeOver"].click()
        XCTAssertTrue(app.buttons["browser.handBack"].waitForExistence(timeout: 10))
        // Click the page's box and type: the keys go straight to the page (the box's text becomes its title).
        let live = app.descendants(matching: .any)["browser.live"]
        live.click()
        // ⌫ deletes (it once arrived as a space): "Macz", ⌫, "!" reads "Mac!".
        live.typeText("typed on a Macz")
        live.typeKey(.delete, modifierFlags: [])
        live.typeText("!")
        app.waitFor("typed on a Mac!", timeout: 15)
        // The trackpad scrolls the page under the pointer (the page sets its title once scrolled).
        live.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.5)).scroll(byDeltaX: 0, deltaY: -40)
        app.waitFor("scrolled", timeout: 15)
        app.buttons["browser.handBack"].click()
        XCTAssertTrue(app.buttons["browser.takeOver"].waitForExistence(timeout: 10))
        // Close is its own button and asks first; cancelling keeps the browser.
        app.buttons["Close browser"].click()
        // The dialog's Cancel in the window (the Touch Bar shows a copy of it too).
        let cancel = app.windows.buttons["Cancel"]
        XCTAssertTrue(cancel.waitForExistence(timeout: 5))
        cancel.click()
        XCTAssertTrue(app.buttons["browser.takeOver"].exists)
    }

    /// Copy and paste in the live view as in a browser window (decisions of 2026-11-16): ⌘A and ⌘C in a field
    /// copy its text to the Mac's clipboard, ⌘V pastes the clipboard, a double click selects a word and a drag
    /// selects text, and right-click offers Cut, Copy, Paste and Select All.
    func testCopyAndPasteAsInABrowserWindow() throws {
        try requireSeededBrowser()
        openSeededBrowser()
        let live = app.descendants(matching: .any)["browser.live"]
        XCTAssertTrue(live.waitForExistence(timeout: 20))
        app.buttons["browser.takeOver"].click()
        XCTAssertTrue(app.buttons["browser.handBack"].waitForExistence(timeout: 10))
        let board = NSPasteboard.general
        // A drag past a line's end takes its line break too, as in Chrome: compared without it.
        func clipboard(is text: String, _ message: String, line: UInt = #line) {
            let now = { board.string(forType: .string)?.trimmingCharacters(in: .newlines) }
            let deadline = Date().addingTimeInterval(10)
            while now() != text, Date() < deadline { Thread.sleep(forTimeInterval: 0.2) }
            XCTAssertEqual(now(), text, message, line: line)
        }

        // ⌘A, then typing replaces the box's text; ⌘A, ⌘C copies it.
        live.click()
        live.typeKey("a", modifierFlags: .command)
        live.typeText("copied on a Mac")
        app.waitFor("copied on a Mac", timeout: 15)
        live.typeKey("a", modifierFlags: .command)
        attachSettled(app.windows.firstMatch, "Mac, after ⌘A")
        live.typeKey("c", modifierFlags: .command)
        clipboard(is: "copied on a Mac", "⌘A ⌘C copies the field")

        // ⌘V pastes the Mac's clipboard over the selection.
        board.clearContents()
        board.setString("pasted on a Mac", forType: .string)
        live.typeKey("a", modifierFlags: .command)
        live.typeKey("v", modifierFlags: .command)
        app.waitFor("pasted on a Mac", timeout: 15)

        // A double click on "Copyme" selects the word; ⌘C copies it.
        let word = live.coordinate(withNormalizedOffset: CGVector(dx: 0.09, dy: 0.17))
        word.doubleClick()
        live.typeKey("c", modifierFlags: .command)
        clipboard(is: "Copyme", "a double click selects the word")

        // A drag across it selects it too. It ends on the word's last letter: "Copyme" is a fixed-position
        // paragraph (x 20 to 223 of 1280), and past its end Chrome finds no line to extend the selection to and
        // drops it, with a real mouse too (measured 2026-11-22).
        board.clearContents()
        live.coordinate(withNormalizedOffset: CGVector(dx: 0.02, dy: 0.17))
            .click(forDuration: 0.1, thenDragTo: live.coordinate(withNormalizedOffset: CGVector(dx: 0.17, dy: 0.17)))
        attachSettled(app.windows.firstMatch, "Mac, after a drag")
        live.typeKey("c", modifierFlags: .command)
        clipboard(is: "Copyme", "a drag selects text")

        // Right-click: the browser's edit menu.
        word.rightClick()
        for item in ["Cut", "Copy", "Paste", "Select All"] {
            XCTAssertTrue(app.menuItems[item].waitForExistence(timeout: 5), "right-click offers \(item)")
        }
        attachSettled(app.windows.firstMatch, "Mac, right-click menu")
        app.typeKey(.escape, modifierFlags: [])
        // The page's title back as it was, for the tests that find it by name.
        live.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.5)).click()
        live.typeKey("a", modifierFlags: .command)
        live.typeText("Seeded page")
        app.waitFor("Seeded page", timeout: 15)
        app.buttons["browser.handBack"].click()
    }

    /// Pasting into the page what the app itself copied (a reply's Copy button), as a user does: ⌘V and the
    /// right-click menu's Paste both reach the page. The test never touches the clipboard itself. Typed "<<"
    /// first, so the text found (in the page's title) can't be the reply's.
    func testPasteWhatTheAppCopiedIntoThePage() throws {
        try requireSeededBrowser()
        let word = "paste-\(Int(Date().timeIntervalSince1970) % 100_000)"
        let field = app.composer
        XCTAssertTrue(field.waitForExistence(timeout: 15))
        field.click()
        field.typeText("\(word)\r")
        app.waitFor("You said: \(word)", timeout: 60)
        let copy = app.buttons.matching(NSPredicate(format: "label == %@", "Copy message")).allElementsBoundByIndex.last { $0.isHittable }
        XCTAssertNotNil(copy, "no copy button under the reply")
        copy?.click()

        // The card opens the browser in control (whatever an earlier test left as its title).
        field.click()
        field.typeText("showuser:Please paste the code.\r")
        app.waitFor("I need you in the browser", timeout: 20)
        app.buttons["Open browser"].firstMatch.click()
        let live = app.descendants(matching: .any)["browser.live"]
        XCTAssertTrue(app.buttons["browser.handBack"].waitForExistence(timeout: 10), "opened in control")
        let box = live.coordinate(withNormalizedOffset: CGVector(dx: 0.95, dy: 0.5))
        box.click()
        live.typeKey("a", modifierFlags: .command)
        live.typeText("<<")
        live.typeKey("v", modifierFlags: .command)
        let reply = "You said: \(word)"
        app.waitFor("<<" + reply, timeout: 15)
        attachSettled(app.windows.firstMatch, "Mac, pasted with ⌘V")

        // Right-click, Paste: again, after it.
        box.rightClick()
        XCTAssertTrue(app.menuItems["Paste"].waitForExistence(timeout: 5), "right-click offers Paste")
        // The right-click menu's, not the menu bar's Edit > Paste.
        let paste = app.menuItems.matching(identifier: "Paste").allElementsBoundByIndex.first { $0.isHittable }
            ?? app.menuItems.matching(NSPredicate(format: "title == %@", "Paste")).allElementsBoundByIndex.first { $0.isHittable }
        XCTAssertNotNil(paste, "the right-click menu's Paste")
        paste?.click()
        app.waitFor("<<" + reply + reply, timeout: 15)

        // The page's title back as it was, for the tests that find it by name.
        box.click()
        live.typeKey("a", modifierFlags: .command)
        live.typeText("Seeded page")
        app.waitFor("Seeded page", timeout: 15)
        app.buttons["browser.handBack"].click()
    }

    /// The assistant asks for the user in the browser (decisions of 2026-11-15, take-over): the card opens
    /// the live view in control; typing goes to the page; the sidebar and the card say it's the user's while
    /// they're elsewhere; a chat message hands it back.
    func testTheCardOpensTheBrowserInControlAndAMessageHandsItBack() throws {
        try requireSeededBrowser()
        XCTAssertTrue(app.composer.waitForExistence(timeout: 20))
        app.composer.click()
        app.composer.typeText("showuser:Please type the message and send it.\r")
        app.waitFor("I need you in the browser", timeout: 20)
        app.buttons["Open browser"].firstMatch.click()
        let live = app.descendants(matching: .any)["browser.live"]
        XCTAssertTrue(live.waitForExistence(timeout: 20))
        XCTAssertTrue(app.buttons["browser.handBack"].waitForExistence(timeout: 10), "opened in control")
        live.click()
        live.typeText("from the Mac")
        app.waitFor("from the Mac", timeout: 15)
        attachSettled(app.windows.firstMatch, "Mac, typed in the page")
        // Elsewhere, still in control: the sidebar and the card say so.
        app.waitFor("You're in control", timeout: 10)
        open("Chat")
        app.waitFor("The browser is yours", timeout: 15)
        attachSettled(app.windows.firstMatch, "Mac, card while the browser is yours")
        app.composer.click()
        app.composer.typeText("done, go on\r")
        app.waitFor("You said: done, go on", timeout: 20)
        app.waitFor("You handed the browser back", timeout: 10)
        app.waitUntilGone("The browser is yours", timeout: 10)
        app.waitUntilGone("You're in control", timeout: 10)
    }

    /// The rail has the pinned Spaces and + to create one (Muse's); all of them are the Library's Spaces, as cards.
    func testSpacesAreInTheLibraryAndTheRailCreatesOne() {
        XCTAssertTrue(app.buttons["rail.createSpace"].firstMatch.waitForExistence(timeout: 20), "no Create a space on the rail")
        open("Library")
        app.waitFor("Reading list")
        XCTAssertTrue(app.buttons["library.createSpace"].firstMatch.exists, "no Create a space in the Library")
        // The Library's card, not the rail's pinned Space of the same name.
        let card = app.buttons.matching(NSPredicate(format: "label == 'Reading list' AND identifier != 'rail.space'")).firstMatch
        XCTAssertTrue(card.waitForExistence(timeout: 10), "no Reading list card in the Library")
        card.click()
        app.waitFor("Dune", timeout: 20)
        attachSettled(app.windows.firstMatch, "Mac, Space")
        app.buttons["Close"].firstMatch.click()
        XCTAssertTrue(card.waitForExistence(timeout: 10), "Close didn't go back to the Library")
        // + starts the request in the main chat, the caret after it (not the text selected).
        app.buttons["rail.createSpace"].firstMatch.click()
        XCTAssertTrue(app.composer.waitForExistence(timeout: 10))
        app.composer.typeText("my trip")
        XCTAssertTrue(app.descendants(matching: .any).matching(NSPredicate(format: "value == 'Make me a space for my trip'")).firstMatch
            .waitForExistence(timeout: 5), "the started request was replaced")
    }

    /// A Space from the rail is a top-level page: no X, and Esc doesn't close the window (you leave by the rail). From the
    /// Library, its X goes back to the Library.
    func testARailSpaceHasNoCloseAndTheLibrarysDoes() {
        let pinned = app.buttons.matching(NSPredicate(format: "label == 'Reading list' AND identifier == 'rail.space'")).firstMatch
        XCTAssertTrue(pinned.waitForExistence(timeout: 20), "no pinned Reading list on the rail")
        pinned.click()
        app.waitFor("Dune", timeout: 20)
        XCTAssertFalse(app.buttons["Close"].exists, "an X on a Space opened from the rail")
        app.typeKey(.escape, modifierFlags: [])
        XCTAssertTrue(app.windows.firstMatch.waitForExistence(timeout: 2), "the main window closed")
        app.waitFor("Dune", timeout: 2)

        open("Library")
        let card = app.buttons.matching(NSPredicate(format: "label == 'Reading list' AND identifier != 'rail.space'")).firstMatch
        XCTAssertTrue(card.waitForExistence(timeout: 10), "no Reading list card in the Library")
        card.click()
        app.waitFor("Dune", timeout: 20)
        let close = app.buttons["Close"].firstMatch
        XCTAssertTrue(close.waitForExistence(timeout: 5), "no X on a Space opened from the Library")
        close.click()
        XCTAssertTrue(card.waitForExistence(timeout: 10), "Close didn't go back to the Library")
        XCTAssertTrue(app.windows.firstMatch.exists, "the main window closed")
    }
}
