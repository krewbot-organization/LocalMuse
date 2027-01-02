// The iPhone app driven like a user (design §16, Muse's layout): the floating tab bar for Chat, Feed, To-do and
// Library, ≡ for the drawer (Spaces, side chats, assistants, Settings), the assistant's face for its panel. Data comes from the seeded test server (server/test/support/seed-ui.ts).
import XCTest

final class PhoneUITests: XCTestCase {
    var app: XCUIApplication!

    override func setUpWithError() throws {
        continueAfterFailure = false
        app = try launchApp(asPhone: name.contains("testUsagePrivacy"))
    }

    func testUsagePrivacyOnboarding() throws {
        app.terminate()
        app.launchEnvironment["KREWBOT_UI_TEST_USAGE"] = UUID().uuidString
        app.launch()
        guard app.buttons["firstrun.skipName"].waitForExistence(timeout: 12) else {
            throw XCTSkip("Use a seeded first-run server")
        }
        app.buttons["firstrun.skipName"].tap()
        let usage = app.buttons["firstrun.clientUsage"]
        let chats = app.buttons["firstrun.share"]
        XCTAssertTrue(usage.waitForExistence(timeout: 10))
        XCTAssertEqual(usage.value as? String, "On")
        attachSettled(app, "usage-defaults")
        XCTAssertEqual(chats.value as? String, "Off")
        usage.tap()
        XCTAssertEqual(usage.value as? String, "Off")
        XCTAssertEqual(chats.value as? String, "Off")
        chats.tap()
        XCTAssertEqual(chats.value as? String, "On")
        XCTAssertEqual(usage.value as? String, "Off")
        attachSettled(app, "independent-sharing")
    }

    func testUsagePrivacy() {
        app.terminate()
        app.launchEnvironment["KREWBOT_UI_TEST_USAGE"] = UUID().uuidString
        app.launch()
        app.phoneSettings()
        settingsCategory("privacy")
        XCTAssertFalse(app.staticTexts["App usage privacy"].exists)
        let toggle = app.descendants(matching: .any)["privacy.clientUsage"].firstMatch
        for _ in 0..<8 {
            if toggle.exists && toggle.isHittable { break }
            app.swipeUp()
        }
        XCTAssertTrue(toggle.waitForExistence(timeout: 5))
        attachSettled(app, "usage-default")
        let before = String(describing: toggle.value)
        toggle.coordinate(withNormalizedOffset: CGVector(dx: 0.92, dy: 0.5)).tap()
        XCTAssertNotEqual(String(describing: toggle.value), before)
        attachSettled(app, "usage-off")
        toggle.coordinate(withNormalizedOffset: CGVector(dx: 0.92, dy: 0.5)).tap()
    }

    override func tearDown() {
        if let app {
            let capture = XCTAttachment(screenshot: app.screenshot())
            capture.name = name
            capture.lifetime = .keepAlways
            add(capture)
        }
        app?.terminate()
    }

    private func tab(_ name: String) {
        app.phoneTab(name)
    }

    func testVisualSurfacesInBothAppearances() {
        for appearance in ["Light", "Dark"] {
            app.terminate()
            app.launchArguments = ["-AppleInterfaceStyle", appearance]
            app.launch()
            XCTAssertTrue(app.composer.waitForExistence(timeout: 15))
            for destination in ["Chat", "Feed", "To-do", "Library"] {
                tab(destination)
                let capture = XCTAttachment(screenshot: app.screenshot())
                capture.name = "\(destination)-\(appearance)"
                capture.lifetime = .keepAlways
                add(capture)
            }
        }
    }

    /// The README's screenshots, against the showcase seed (apps/scripts/screenshots.sh); skipped otherwise.
    /// Each screen waits for a known title, then until two captures in a row are the same.
    func testReadmeScreenshots() throws {
        try requireScreenshotRun()
        XCTAssertTrue(app.composer.waitForExistence(timeout: 20))
        // A reply's steps aren't in the chat (they're in its menu); its approval is.
        XCTAssertTrue(app.buttons["Allow once"].waitForExistence(timeout: 20))
        // The end of the chat is in view, above the message box.
        let end = app.waitFor("Friday at 7:30 is free in the quiet room", timeout: 5)
        let composer = app.composer
        let deadline = Date().addingTimeInterval(3)
        while end.frame.maxY > composer.frame.minY && Date() < deadline { RunLoop.current.run(until: Date().addingTimeInterval(0.1)) }
        XCTAssertLessThanOrEqual(end.frame.maxY, composer.frame.minY, "the end of the chat is behind the message box")
        attachSettled(app, "iphone-chat")

        app.phoneDrawer()
        app.waitFor("Lisbon in December")
        app.phoneCloseDrawer()

        tab("Feed")
        app.waitFor("Package arriving today")
        attachSettled(app, "iphone-feed")

        tab("To-do")
        app.waitFor("Dinner Friday at 7:30")
        attachSettled(app, "iphone-tracking")

        tab("Library")
        app.waitFor("lisbon-itinerary.md", timeout: 20)

        app.element(containing: "Lisbon trip").tap()
        app.waitFor("Sintra day trip", timeout: 20)
        attachSettled(app, "iphone-space")
    }

    func testChatSendsAndStreamsTheReply() {
        let field = app.composer
        XCTAssertTrue(field.waitForExistence(timeout: 15))
        field.tap()
        field.typeText("hello from the UI test")
        app.buttons["Send"].tap()
        app.waitFor("You said: hello from the UI test", timeout: 60)
    }

    func testTaskConsentResumesInChat() {
        let field = app.composer
        XCTAssertTrue(field.waitForExistence(timeout: 15))
        field.tap()
        field.typeText("Check ingredient prices.")
        app.buttons["Send"].tap()
        app.waitFor("Check where you're signed in?", timeout: 60)
        let decline = app.buttons["Not now"].firstMatch
        XCTAssertTrue(app.buttons["Allow"].firstMatch.waitForExistence(timeout: 15))
        XCTAssertTrue(decline.waitForExistence(timeout: 15))
        attachSettled(app, "Task consent in chat")
        decline.tap()
        app.waitFor("Continuing with public prices.", timeout: 60)
        // The collapsed receipt is also called "Not now". Only the decision buttons disappear.
        XCTAssertTrue(app.buttons["Allow"].firstMatch.waitForNonExistence(timeout: 10))
        attachSettled(app, "Task continued in chat")
    }

    func testWorkStaysInChat() {
        let field = app.composer
        XCTAssertTrue(field.waitForExistence(timeout: 15))
        field.tap()
        field.typeText("worker:Compare lamp prices")
        app.buttons["Send"].tap()
        app.waitFor("I'm on it.", timeout: 60)
        let stop = app.buttons["Stop work in this chat"].firstMatch
        XCTAssertTrue(stop.waitForExistence(timeout: 15))
        XCTAssertFalse(app.buttons["worker.stop"].exists)
        stop.tap()
        app.phonePanel("approvals")
        XCTAssertFalse(app.buttons["panel.tab.background"].exists)
    }

    /// A Buy card for a button without a label: the assistant's words, apart from the action (the page's text), and
    /// never a link (the test server's "buycard:").
    func testABuyCardSaysWhatTheButtonDoes() {
        let field = app.composer
        XCTAssertTrue(field.waitForExistence(timeout: 15))
        field.tap()
        field.typeText("buycard:Pays 120.00 for a [desk lamp](https://x.example)")
        app.buttons["Send"].tap()
        let says = app.descendants(matching: .any)["approval.says"].firstMatch
        XCTAssertTrue(says.waitForExistence(timeout: 60))
        // Plain text: what looks like a link shows as typed.
        XCTAssertTrue(says.label.contains("KrewBot says: Pays 120.00 for a [desk lamp](https://x.example)"), says.label)
        XCTAssertTrue(app.buttons["Allow once"].firstMatch.exists)
        XCTAssertFalse(app.buttons["Always allow"].firstMatch.exists)
        attachSettled(app, "Buy card")
        app.buttons["Don't allow"].firstMatch.tap()
        XCTAssertTrue(app.buttons["Don't allow"].firstMatch.waitForNonExistence(timeout: 10))
    }

    /// A worker's approval card shows in the chat that started it, with the task title; answering it there
    /// clears it (workers' push on the iPhone too; the test server's "workerpush:", whose worker asks to push).
    func testAWorkersApprovalShowsInItsChat() {
        let field = app.composer
        XCTAssertTrue(field.waitForExistence(timeout: 15))
        field.tap()
        field.typeText("workerpush:Push the code")
        app.buttons["Send"].tap()
        XCTAssertTrue(app.buttons["Don't allow"].firstMatch.waitForExistence(timeout: 60))
        app.buttons["Don't allow"].firstMatch.tap()
        // The original user message still contains the task title.
        XCTAssertTrue(app.buttons["Don't allow"].firstMatch.waitForNonExistence(timeout: 10))
    }

    func testFeedCardsMenuAndTrackThis() {
        tab("Feed")
        app.waitFor("Dentist moved to Thu 15:00")
        app.waitFor("Gmail · Lee Dental")
        app.waitFor("Today")
        // No instructions card: the Feed's interests live in MEMORY.md (2026-11-30).
        XCTAssertFalse(app.staticTexts["Instructions"].exists)

        // The web card's menu discloses the search that found it.
        app.element(containing: "Humanoid robots reach a second carmaker").press(forDuration: 1.2)
        app.waitFor("Found by searching “humanoid robot pilots”")
        XCTAssertTrue(app.buttons["Open in chat"].exists)
        XCTAssertTrue(app.buttons["Less like this"].exists)
        XCTAssertTrue(app.buttons["Hide"].exists)

        // Add to To-do: the post moves from the Feed to To-do (the card's chip and its menu item share the label).
        app.buttons["Add to To-do"].firstMatch.tap()
        app.waitUntilGone("Humanoid robots reach a second carmaker")
        tab("To-do")
        app.waitFor("Humanoid robots reach a second carmaker")

        // An email read through Gmail by Composio shows as from Gmail too.
        tab("Feed")
        app.scrollTo("Parcel arrives Saturday")
        app.waitFor("Gmail · mail.google.com")
        attachSettled(app, "feed-composio-gmail")
    }

    /// A large iPhone held sideways shows the list over the chat, as on an iPad: its rows open their page.
    func testTheListOpensPagesOnALargePhoneHeldSideways() throws {
        XCTAssertTrue(app.buttons["tab.feed"].firstMatch.waitForExistence(timeout: 30))
        addTeardownBlock { await MainActor.run { XCUIDevice.shared.orientation = .portrait } }
        XCUIDevice.shared.orientation = .landscapeLeft
        let row = app.cells.containing(NSPredicate(format: "label == 'Feed'")).firstMatch
        guard row.waitForExistence(timeout: 15) else {
            if app.buttons["tab.feed"].firstMatch.exists { throw XCTSkip("only the large iPhones have this layout") }
            return XCTFail("no list")
        }
        row.tap()
        app.waitFor("What I look for")
    }

    func testFeedSwipeHides() {
        tab("Feed")
        let card = app.waitFor("Board meeting cancelled")
        card.swipeLeft()
        app.buttons["Hide"].tap()
        app.waitUntilGone("Board meeting cancelled")
    }

    func testTrackingTickAndSnooze() {
        tab("To-do")
        app.waitFor("Sign the Acme PO")
        app.waitFor("Anna needs it signed by 5pm")
        app.waitFor("Renew car insurance")

        // Ticking an item done takes it off the list; it can be brought back from those closed.
        app.row("Renew car insurance").buttons["Mark done"].tap()
        app.waitUntilGone("Renew car insurance")
        app.buttons["tracking.closed"].tap()
        app.waitFor("Renew car insurance")
        app.buttons["Bring back"].firstMatch.tap()
        app.waitFor("Nothing closed in the last 30 days.")
        app.buttons["Done"].firstMatch.tap()
        app.waitFor("Renew car insurance")

        // Snooze folds it away.
        app.element(containing: "Sign the Acme PO").press(forDuration: 1.2)
        app.buttons["Snooze"].tap()
        app.buttons["Next week"].tap()
        let later = app.buttons["tracking.later"]
        XCTAssertTrue(later.waitForExistence(timeout: 10), "a snoozed item isn't under Later")
        app.waitUntilGone("Sign the Acme PO")
        later.tap()
        app.waitFor("Sign the Acme PO")
    }

    /// Beta feedback, 2026-11-25: tapping a Tracking item opens it, with its details and actions.
    func testTappingATrackingItemOpensIt() {
        tab("To-do")
        app.element(containing: "Renew car insurance").tap()
        XCTAssertTrue(app.descendants(matching: .any)["tracking.detail"].waitForExistence(timeout: 10), "tapping did nothing")
        app.waitFor("Quote expires Friday")
        app.waitFor("From the chat")
        XCTAssertTrue(app.buttons["Open in chat"].exists)
        attachSettled(app, "tracking-detail")
        // The sheet's own button (the row's tick behind it has the same label).
        let done = app.buttons["tracking.detail.done"]
        XCTAssertEqual(done.label, "Mark done")
        done.tap()
        XCTAssertTrue(app.buttons.matching(NSPredicate(format: "identifier == 'tracking.detail.done' AND label == 'Mark not done'")).firstMatch
            .waitForExistence(timeout: 10), "the sheet follows the item")
        app.buttons["tracking.detail.done"].tap()
        app.buttons["Done"].tap()
        app.waitUntilGone("From the chat")
    }

    /// Beta feedback, 2026-11-25: a message typed and not sent is still there after leaving the chat.
    func testAnUnsentDraftStaysWithTheChat() {
        let field = app.composer
        XCTAssertTrue(field.waitForExistence(timeout: 15))
        field.tap()
        field.typeText("a half-written thought")
        app.phonePanel("schedules")
        app.waitFor("Call the bank")
        app.phoneClosePanel()
        tab("Feed")
        tab("Chat")
        // Found by its text: a box with text no longer reports its placeholder.
        let kept = app.descendants(matching: .any).matching(NSPredicate(format: "value == 'a half-written thought'")).firstMatch
        XCTAssertTrue(kept.waitForExistence(timeout: 10), "the draft was lost")
        XCTAssertTrue(app.buttons["chat.header"].exists, "back in the chat it was typed in")
    }

    func testLibraryFilesMediaAndPreview() {
        tab("Library")
        app.waitFor("q3-summary.md")
        app.waitFor("Reading list")  // the Spaces are listed with the files (Muse's)
        app.buttons["Media"].tap()
        app.waitFor("chart.png")
        app.buttons["Files"].tap()
        app.element(containing: "q3-summary.md").tap()
        // Quick Look shows the downloaded file.
        app.waitFor("Revenue up 12%", timeout: 20)
    }

    /// A Space in the locked-down web view: it shows, and its button saves state that survives reopening.
    func testSpaceShowsAndKeepsItsState() {
        tab("Library")
        app.element(containing: "Reading list").tap()
        app.waitFor("Dune", timeout: 20)
        app.waitFor("0 done")
        app.webViews.buttons["Mark read"].tap()
        app.waitFor("1 done")
        // Back to the Library and in again at once: the page loads what it saved.
        app.phoneBack()
        // The Space's row (a button holding its name), not its ⋮ ("Reading list options") nor the page going away.
        let row = app.buttons.containing(NSPredicate(format: "label == %@", "Reading list")).firstMatch
        XCTAssertTrue(row.waitForExistence(timeout: 10))
        row.tap()
        app.waitFor("1 done", timeout: 20)
    }

    func testSideMenuSearchSchedulesAndSettings() {
        XCTAssertTrue(app.composer.waitForExistence(timeout: 15))
        // The drawer lists the side chats and the Spaces; a Space opens in the Library.
        app.phoneDrawerRow("Vendors")
        app.phoneCloseDrawer()
        app.phoneDrawerRow("Reading list").tap()
        app.waitFor("Dune", timeout: 20)
        // A pushed page has no tab bar: back to the Library first.
        app.phoneBack()

        // Schedules are in the assistant's panel.
        tab("Chat")
        app.phonePanel("schedules")
        app.waitFor("Call the bank")
        app.waitFor("Weekly summary")
        app.phoneClosePanel()

        // Search is the field at the drawer's foot: Return opens the results.
        app.phoneDrawer()
        let field = app.descendants(matching: .any)["drawer.search"]
        XCTAssertTrue(field.waitForExistence(timeout: 10))
        field.tap()
        field.typeText("insurance\n")
        app.waitFor("Renew car insurance")
        app.buttons["Done"].firstMatch.tap()

        // Settings is the gear at the drawer's foot, a list of categories.
        app.phoneSettings()
        settingsCategory("model")
        app.scrollTo("Searches go to")
        app.waitFor("Anthropic web search")
        app.phoneBack()
        settingsCategory("connections")
        // In the page's order (Apps, then the vault, then skills): the list drops rows scrolled past.
        app.scrollTo("Add an app…")
        app.scrollTo("Nothing saved yet.")
        app.scrollTo("weekly-report")
        app.phoneBack()
        settingsCategory("advanced")
        Thread.sleep(forTimeInterval: 3)
        let pic = XCTAttachment(screenshot: app.screenshot()); pic.name = "advanced"; pic.lifetime = .keepAlways; add(pic)
        print("PRESS advanced: bars=\(app.navigationBars.allElementsBoundByIndex.map(\.identifier))")
        app.scrollTo("Background check-in")
    }

    /// Settings → KrewBot ends with the SOUL.md and MEMORY.md cards, as in Muse (design §7): tap one to read it, edit and save it;
    /// the Feed has no instructions card any more.
    func testSoulAndMemoryCards() {
        XCTAssertTrue(app.composer.waitForExistence(timeout: 15))
        tab("Feed")
        XCTAssertFalse(app.staticTexts["Read instructions"].waitForExistence(timeout: 3), "the Feed still has its instructions card")
        tab("Chat")
        app.phoneSettings()
        settingsCategory("muse")
        XCTAssertFalse(app.staticTexts["Your instructions"].exists)
        let soul = app.descendants(matching: .any)["memory.card.soul"]
        // The introduction also mentions soul and memory. Scroll to the actual card.
        for _ in 0..<4 where !soul.exists { app.swipeUp() }
        XCTAssertTrue(soul.waitForExistence(timeout: 10), "no SOUL.md card")
        // Whole on screen: hittable only says its top shows, and a tap at its centre would land under the screen's foot.
        for _ in 0..<4 where soul.frame.maxY > app.windows.firstMatch.frame.maxY - 40 { app.swipeUp() }
        XCTAssertTrue(app.descendants(matching: .any)["memory.card.memory"].exists, "no MEMORY.md card")
        for gone in ["user", "now", "people"] {
            XCTAssertFalse(app.descendants(matching: .any)["memory.card.\(gone)"].exists, "a \(gone) card: only SOUL.md and MEMORY.md have one")
        }
        attachSettled(app, "settings-soul-memory-cards")

        soul.tap()
        app.waitFor("You're not a chatbot", timeout: 10)
        attachSettled(app, "soul-sheet")
        app.buttons["memory.edit"].tap()
        let editor = app.textViews["memory.editor"]
        XCTAssertTrue(editor.waitForExistence(timeout: 5))
        // At the end of the text, as a person adding a line would.
        editor.tap()
        for _ in 0..<4 { editor.swipeUp() }
        editor.coordinate(withNormalizedOffset: CGVector(dx: 0.95, dy: 0.99)).tap()
        editor.typeText("\n- Use metric units.")
        app.buttons["memory.save"].tap()
        app.swipeUp()
        app.swipeUp()
        app.waitFor("Use metric units.", timeout: 10)
        attachSettled(app, "soul-saved")
        app.buttons["Done"].tap()

        app.descendants(matching: .any)["memory.card.memory"].tap()
        app.waitFor("What I know about you", timeout: 10)
        attachSettled(app, "memory-sheet")
        app.buttons["Done"].tap()
    }

    /// Settings → Connections: an app's page, and Back, from the list and from All apps (Back left an empty page).
    func testConnectorPageAndBack() {
        XCTAssertTrue(app.composer.waitForExistence(timeout: 15))
        app.phoneSettings()
        settingsCategory("connections")
        app.waitFor("Apps")
        let notes = app.buttons.matching(NSPredicate(format: "label BEGINSWITH %@", "Example Notes")).firstMatch
        XCTAssertTrue(notes.waitForExistence(timeout: 10))
        XCTAssertTrue(notes.label.contains("Couldn't connect just now"), notes.label)
        attachSettled(app, "connector-offline")
        notes.tap()
        app.waitFor("Remove app")
        app.phoneBack()
        app.waitFor("Apps")
        app.descendants(matching: .any)["connections.seeAll"].tap()
        app.waitFor("Your apps")
        XCTAssertTrue(notes.waitForExistence(timeout: 10))
        notes.tap()
        app.waitFor("Remove app")
        app.phoneBack()
        app.waitFor("Your apps")
        app.phoneBack()
        app.waitFor("Apps")
    }

    /// An MCP server that runs on the person's Mac, seen from the iPhone (needs the server's --mac-mcp): where it runs, no
    /// accounts or sign-in, and where to add one. Its Mac is away: the chat says so.
    func testServerOnTheMac() throws {
        XCTAssertTrue(app.composer.waitForExistence(timeout: 15))
        app.phoneSettings()
        settingsCategory("connections")
        app.waitFor("Apps")
        let recipes = app.buttons.matching(NSPredicate(format: "label BEGINSWITH %@", "Recipes")).firstMatch
        guard recipes.waitForExistence(timeout: 10) else { throw XCTSkip("Run with SERVER_ARGS=\"--seed --mac-mcp\"") }
        XCTAssertTrue(recipes.label.contains("On Lee's MacBook · 2 tools"), recipes.label)
        attachSettled(app, "phone-mcp-1-list")
        recipes.tap()
        app.waitFor("Runs on")
        attachSettled(app, "phone-mcp-2-page")
        XCTAssertFalse(app.buttons["connector.addAccount"].exists)
        app.scrollTo("Remove app")
        app.phoneBack()
        app.descendants(matching: .any)["connections.seeAll"].tap()
        app.scrollTo("is added in KrewBot on that Mac", swipes: 20)
        attachSettled(app, "phone-mcp-3-where-to-add")
        app.phoneBack()
        app.phoneBack()
        app.buttons["settings.close"].firstMatch.tap()
        XCTAssertTrue(app.composer.waitForExistence(timeout: 10))
        app.composer.tap()
        app.composer.typeText("usetool:recipes__search_recipes")
        app.buttons["Send"].tap()
        let approve = app.buttons.matching(NSPredicate(format: "label BEGINSWITH 'Allow' OR label BEGINSWITH 'Approve'")).firstMatch
        XCTAssertTrue(approve.waitForExistence(timeout: 30))
        attachSettled(app, "phone-mcp-4-asks")
        approve.tap()
        app.waitFor("which isn't connected now", timeout: 30)
        attachSettled(app, "phone-mcp-5-mac-away")
    }

    /// Beta feedback (2026-11-25) and the review of 2026-11-27: the connection is one row (Change… opens the
    /// providers); on a Claude subscription the chats' model is picked from a menu, applied at once, nothing pasted.
    func testPickAnthropicModelOnTheSubscription() {
        XCTAssertTrue(app.composer.waitForExistence(timeout: 15))
        app.phoneSettings()
        settingsCategory("model")
        app.waitFor("Claude subscription")
        app.waitFor("Check-ins, Feed and titles")
        XCTAssertFalse(app.buttons["Sign in with Claude"].exists, "signed in: no sign-in on the page")
        // Change… opens the providers, apart from the menus.
        app.descendants(matching: .any)["model.change"].tap()
        app.waitFor("How KrewBot reaches a model")
        attachSettled(app, "provider-sheet")
        app.buttons["Cancel"].tap()
        app.waitUntilGone("How KrewBot reaches a model")
        let menu = app.descendants(matching: .any)["model.menu.Chats"]
        XCTAssertTrue(menu.waitForExistence(timeout: 10), "no model menu on the subscription")
        menu.tap()
        app.buttons["Claude Opus 5.5"].tap()
        XCTAssertTrue(app.descendants(matching: .any).matching(NSPredicate(format: "identifier == 'model.menu.Chats' AND (label CONTAINS 'Claude Opus 5.5' OR value CONTAINS 'Claude Opus 5.5')")).firstMatch.waitForExistence(timeout: 10))
        attachSettled(app, "model-saved")
        // Back to the default (the shared test server's other tests expect it).
        app.descendants(matching: .any)["model.menu.Chats"].tap()
        app.buttons.matching(NSPredicate(format: "label CONTAINS[c] 'default'")).firstMatch.tap()
    }

    /// Settings → Connections: the grouped list, a connection's page with its accounts and permissions.
    func testConnectionsListAndDetail() {
        XCTAssertTrue(app.composer.waitForExistence(timeout: 15))
        app.phoneSettings()
        settingsCategory("connections")
        app.waitFor("Apps")
        attachSettled(app, "connections-list")

        // Other mail (IMAP) is the one built-in productivity connection (Gmail and Outlook come through Composio).
        let mail = app.descendants(matching: .any)["connections.imap.view"]
        XCTAssertTrue(mail.waitForExistence(timeout: 10))
        mail.tap()
        app.waitFor("You can give read-only or read and write access")
        app.waitFor("team@example.com")
        attachSettled(app, "connection-mail")
        // Past the floating tab bar: a row under it exists but isn't reachable.
        _ = app.scrollTo("Send emails", swipes: 12)
        app.swipeUp()
        attachSettled(app, "connection-mail-permissions")
        app.phoneBack()

        app.descendants(matching: .any)["connections.seeAll"].tap()
        app.waitFor("Your apps")
        attachSettled(app, "connections-all")
        // Add an app (design §15; one list 2026-11-15): the most used first, then all apps A to Z, then Composio.
        app.waitFor("Most popular")
        _ = app.scrollTo("Notion")
        app.waitFor("Pages, databases and comments")
        attachSettled(app, "connections-add-app")
        _ = app.scrollTo("All apps", swipes: 20)
        _ = app.scrollTo("Use a Composio key instead…", swipes: 30)
        attachSettled(app, "connections-composio")
    }

    private func settingsCategory(_ id: String) {
        let row = app.descendants(matching: .any)["settings.\(id)"]
        XCTAssertTrue(app.buttons["settings.close"].firstMatch.waitForExistence(timeout: 10), "Settings didn't open")
        // The last ones are below the edge, where the list doesn't make them yet.
        // Whole on screen: a tap at the screen's foot is the system's.
        let foot = app.windows.firstMatch.frame.maxY - 40
        for _ in 0..<6 where !(row.exists && row.isHittable && row.frame.maxY < foot) { app.swipeUp() }
        XCTAssertTrue(row.waitForExistence(timeout: 10), "no \(id) category in Settings")
        row.tap()
    }

    /// Signed out (2026-11-28): the soft "Sign in with Apple" card at the top of Settings, and not in the chats.
    func testSignInWithAppleCard() {
        XCTAssertTrue(app.composer.waitForExistence(timeout: 15))
        app.phoneDrawer()
        XCTAssertFalse(app.buttons["account.signInWithApple"].exists, "Sign in with Apple belongs in Settings, not the chats")
        app.phoneCloseDrawer()
        app.phoneSettings()
        XCTAssertTrue(app.buttons["account.signInWithApple"].waitForExistence(timeout: 10), "no Sign in with Apple in Settings")
        attachSettled(app, "iphone-signin-settings")
    }

    /// Asked once on this iPhone, as soon as an assistant is here; Settings says they're off when the answer was no.
    func testNotificationsAreAskedForAndSettingsSaysWhenTheyreOff() throws {
        app.terminate()
        app.launchEnvironment["KREWBOT_UI_TEST_NOTIFICATIONS"] = "1"
        app.launch()
        let springboard = XCUIApplication(bundleIdentifier: "com.apple.springboard")
        let dont = springboard.alerts.buttons.element(boundBy: 0)
        guard dont.waitForExistence(timeout: 20) else { throw XCTSkip("Answered on this Simulator before") }
        attachSettled(springboard, "notifications-ask")
        dont.tap()
        XCTAssertTrue(app.composer.waitForExistence(timeout: 15))
        app.phoneSettings()
        let off = app.buttons["settings.notificationsOff"]
        XCTAssertTrue(off.waitForExistence(timeout: 10))
        XCTAssertTrue(off.label.contains("Open Settings"), off.label)
        attachSettled(app, "settings-notifications-off")
    }

    /// Never asked: off as well, and turned on from there.
    func testSettingsOffersToTurnOnNotificationsNeverAskedFor() throws {
        XCTAssertTrue(app.composer.waitForExistence(timeout: 15))
        app.phoneSettings()
        let off = app.buttons["settings.notificationsOff"]
        XCTAssertTrue(off.waitForExistence(timeout: 10))
        guard off.label.contains("Turn on") else { throw XCTSkip("Answered on this Simulator before") }
        attachSettled(app, "settings-notifications-never-asked")
    }

    func testAConnectCardSaysWhatComesAfterTheSignIn() {
        XCTAssertTrue(app.composer.waitForExistence(timeout: 15))
        app.phoneDrawerRow("Connect my mail").tap()
        app.waitFor("Next, Gmail.", timeout: 15)
        attachSettled(app, "connect-gmail-card")
    }

    func testMacOnlyCardsSayWhereToDoThem() {
        XCTAssertTrue(app.composer.waitForExistence(timeout: 15))
        app.phoneDrawerRow("Mac requests").tap()
        app.waitFor("Turn on Messages?", timeout: 15)
        app.waitFor("This can only be turned on at your Mac, in KrewBot.", timeout: 5)
        app.waitFor("This is done on your Mac, in KrewBot.", timeout: 5)
        XCTAssertTrue(app.buttons["Remind me on my Mac"].firstMatch.waitForExistence(timeout: 5), "no way to be reminded on the Mac")
    }

    /// A side chat opens again after going back to the main chat (owner, 2026-12-03: the second tap did nothing,
    /// the main chat stayed).
    func testASideChatOpensAgainAfterTheMainChat() {
        XCTAssertTrue(app.composer.waitForExistence(timeout: 15))
        app.phoneDrawerRow("Mac requests").tap()
        app.waitFor("Turn on Messages?", timeout: 15)
        app.phoneDrawer()
        app.buttons.matching(NSPredicate(format: "label CONTAINS[c] 'Main chat'")).firstMatch.tap()
        app.waitUntilGone("Turn on Messages?")
        app.phoneDrawerRow("Mac requests").tap()
        app.waitFor("Turn on Messages?", timeout: 15)
    }

    /// Settings opens again after Done (owner, 2026-12-03: the first time worked, then the gear did nothing).
    func testSettingsOpensAgainAfterDone() {
        XCTAssertTrue(app.composer.waitForExistence(timeout: 15))
        for round in 1...2 {
            app.phoneSettings()
            let devices = app.descendants(matching: .any)["settings.devices"].firstMatch
            XCTAssertTrue(devices.waitForExistence(timeout: 10), "Settings didn't open (round \(round))")
            app.buttons["settings.close"].firstMatch.tap()
            XCTAssertTrue(devices.waitForNonExistence(timeout: 10), "Settings didn't close (round \(round))")
        }
    }

    /// A press held longer than a tap never opens the chat, also one let go just before its options come (owner,
    /// 2027-01-01: "Long presses in the chat selector sometimes opens the chat instead of the options").
    func testALongPressOnAChatNeverOpensIt() {
        XCTAssertTrue(app.composer.waitForExistence(timeout: 15))
        let drawer = app.descendants(matching: .any)["drawer"]
        let row = app.phoneDrawerRow("Vendors")
        for seconds in [0.4, 0.4, 0.4, 1] {
            row.press(forDuration: seconds)
            Thread.sleep(forTimeInterval: 1)
            XCTAssertTrue(drawer.exists, "a press of \(seconds) s opened the chat")
            let menu = app.buttons["Rename…"].exists
            if seconds == 1 { XCTAssertTrue(menu, "no options after a second") }
            if menu {
                app.coordinate(withNormalizedOffset: CGVector(dx: 0.97, dy: 0.97)).tap()
                XCTAssertTrue(app.buttons["Rename…"].waitForNonExistence(timeout: 5))
            }
        }
        // And a tap opens it as before, right after a press too.
        row.tap()
        XCTAssertTrue(drawer.waitForNonExistence(timeout: 5), "a tap didn't open the chat")
    }

    /// A swipe to the left closes the drawer, also one that starts on a chat: it opened that chat.
    func testASwipeOnAChatClosesTheDrawer() {
        XCTAssertTrue(app.composer.waitForExistence(timeout: 15))
        let drawer = app.descendants(matching: .any)["drawer"]
        let from = app.phoneDrawerRow("Mac requests").coordinate(withNormalizedOffset: CGVector(dx: 0.8, dy: 0.5))
        from.press(forDuration: 0.05, thenDragTo: from.withOffset(CGVector(dx: -200, dy: 0)))
        XCTAssertTrue(drawer.waitForNonExistence(timeout: 5), "the drawer stayed")
        XCTAssertFalse(app.element(containing: "Turn on Messages?").waitForExistence(timeout: 3), "the swipe opened the chat")
    }

    /// The menu puts the keyboard away as it opens (owner, 2026-12-03: it stayed up over the drawer).
    func testTheMenuPutsTheKeyboardAway() {
        let field = app.composer
        XCTAssertTrue(field.waitForExistence(timeout: 15))
        field.tap()
        XCTAssertTrue(app.keyboards.firstMatch.waitForExistence(timeout: 5), "no keyboard")
        app.phoneDrawer()
        let gone = XCTNSPredicateExpectation(predicate: NSPredicate(format: "exists == false"), object: app.keyboards.firstMatch)
        XCTAssertEqual(XCTWaiter().wait(for: [gone], timeout: 5), .completed, "the keyboard stayed up")
    }

    /// A swipe in from the left edge opens the drawer, as ≡ does (owner, 2026-12-03).
    func testASwipeFromTheLeftEdgeOpensTheDrawer() {
        XCTAssertTrue(app.composer.waitForExistence(timeout: 15))
        let from = app.coordinate(withNormalizedOffset: CGVector(dx: 0.01, dy: 0.5))
        from.press(forDuration: 0.05, thenDragTo: app.coordinate(withNormalizedOffset: CGVector(dx: 0.7, dy: 0.5)))
        XCTAssertTrue(app.descendants(matching: .any)["drawer"].waitForExistence(timeout: 5), "the drawer didn't open")
    }

    func testPasswordCards() {
        XCTAssertTrue(app.composer.waitForExistence(timeout: 15))
        app.phoneDrawerRow("Password cards").tap()
        app.waitFor("New password for", timeout: 15)
        app.waitFor("shop.example.com said: Use at least 12 characters", timeout: 5)
        app.waitFor("If you keep it in Passwords or Chrome too, update it there.", timeout: 5)
        app.waitFor("Add this login to the vault…", timeout: 5)
        attachSettled(app, "iphone-password-cards")
        app.secureTextFields["Current password"].tap()
        XCTAssertTrue(app.keyboards.firstMatch.waitForExistence(timeout: 10))
        // The whole screen: the keyboard's AutoFill bar isn't part of the app's own screenshot.
        screen("iphone-password-current-focused")
        app.buttons["Add this login to the vault…"].tap()
        app.waitFor("Add shop-example-com", timeout: 10)
        app.textFields["Username"].tap()
        screen("iphone-vault-login-form")
    }

    private func screen(_ name: String) {
        sleep(2)
        let a = XCTAttachment(screenshot: XCUIScreen.main.screenshot())
        a.name = name
        a.lifetime = .keepAlways
        add(a)
    }

    /// The open browsers are the panel's Browser tab, each live (Muse's, 2026-12-03); none in the side menu. Run
    /// with and without KREWBOT_SEED_BROWSER=1 to check both.
    func testTheBrowserTabShowsWhatsOpen() {
        XCTAssertTrue(app.composer.waitForExistence(timeout: 15))
        app.phoneDrawer()
        XCTAssertFalse(app.descendants(matching: .any)["drawer.browser"].exists, "a browser in the side menu")
        app.phoneCloseDrawer()
        app.phonePanel("browser")
        if hasSeededBrowser {
            XCTAssertTrue(app.buttons["browser.open"].firstMatch.waitForExistence(timeout: 20), "no live browser in the tab")
            app.waitFor("1 browser session", timeout: 10)
            attachSettled(app, "panel-browser-tab")
        } else {
            app.waitFor("Nothing open", timeout: 10)
        }
    }

    /// An open browser is live in the chat that opened it (Muse's card, 2026-12-03).
    func testAnOpenBrowserIsLiveInItsChat() throws {
        try requireSeededBrowser()
        XCTAssertTrue(app.composer.waitForExistence(timeout: 15))
        XCTAssertTrue(app.buttons["browser.open"].firstMatch.waitForExistence(timeout: 20), "no live browser card in the chat")
        app.waitFor("Seeded page", timeout: 10)
        attachSettled(app, "chat-browser-card")
    }

    func testLiveBrowserTakeOverAndHandBack() throws {
        try requireSeededBrowser()
        // An open browser is a live card in its chat, while it's open.
        XCTAssertTrue(app.composer.waitForExistence(timeout: 15))
        app.buttons["browser.open"].firstMatch.tap()
        // The screencast shows, and the user can take over, tap the page's box (the keyboard comes up), type
        // straight into the page (the box's text becomes its title) and hand back.
        let live = app.descendants(matching: .any)["browser.live"]
        XCTAssertTrue(live.waitForExistence(timeout: 20))
        app.buttons["browser.takeOver"].tap()
        XCTAssertTrue(app.buttons["browser.handBack"].waitForExistence(timeout: 10))
        live.tap()
        XCTAssertTrue(app.keyboards.firstMatch.waitForExistence(timeout: 10))
        app.typeText("typed here")
        app.waitFor("typed here", timeout: 15)
        // The Hand back button stays in reach above the keyboard.
        XCTAssertTrue(app.buttons["browser.handBack"].isHittable)
        app.buttons["browser.handBack"].tap()
        XCTAssertTrue(app.buttons["browser.takeOver"].waitForExistence(timeout: 10))
    }
}
