// The iPhone app driven like a user (design §16): tabs for Chat, Feed, To-do and Library, the side
// menu for the rest. Data comes from the seeded test server (server/test/support/seed-ui.ts).
import XCTest

final class PhoneUITests: XCTestCase {
    var app: XCUIApplication!

    override func setUpWithError() throws {
        continueAfterFailure = false
        app = try launchApp()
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
        app.tabBars.buttons[name].tap()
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
        app.waitFor("Used 3 tools", timeout: 20).tap()
        app.waitFor("Open a browser")
        XCTAssertTrue(app.buttons["Approve"].waitForExistence(timeout: 15))
        // Opening the group at the end of the chat keeps the end in view, above the message box.
        let end = app.waitFor("Friday at 7:30 is free in the quiet room", timeout: 5)
        let composer = app.composer
        let deadline = Date().addingTimeInterval(3)
        while end.frame.maxY > composer.frame.minY && Date() < deadline { RunLoop.current.run(until: Date().addingTimeInterval(0.1)) }
        XCTAssertLessThanOrEqual(end.frame.maxY, composer.frame.minY, "the end of the chat is behind the message box")
        attachSettled(app, "iphone-chat")

        app.navigationBars.buttons.element(boundBy: 0).tap()
        app.waitFor("Lisbon in December")
        app.swipeUp()  // the chats are below the browsers and Spaces
        attachSettled(app, "iphone-chats")

        tab("Feed")
        app.waitFor("Package arriving today")
        attachSettled(app, "iphone-feed")

        tab("To-do")
        app.waitFor("Dinner Friday at 7:30")
        attachSettled(app, "iphone-tracking")

        tab("Library")
        app.waitFor("lisbon-itinerary.md", timeout: 20)
        attachSettled(app, "iphone-library")

        app.buttons["Spaces"].tap()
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

    /// Workers is in the gear menu beside Settings and Devices (workers D46, navigation N9), not a tab; with no
    /// worker yet it says so. Named to run before the tests that start workers (the server is shared).
    func testAGearMenuHasWorkersWithItsEmptyState() {
        XCTAssertTrue(app.composer.waitForExistence(timeout: 15))
        XCTAssertFalse(app.tabBars.buttons["Workers"].exists, "workers have no tab")
        openWorkersFromTheGear()
        app.waitFor("No workers yet")
        app.waitFor(" starts one when a job needs to run on its own.")
        attachSettled(app, "workers-empty")
    }

    /// A worker (the test server's "worker:", workers D45, D46): no Workers tab; while it runs, its chat shows it
    /// with Stop, and it goes once stopped; Workers (the gear) still lists it, and its transcript takes no messages.
    func testARunningWorkerShowsInItsChatWithStop() {
        let field = app.composer
        XCTAssertTrue(field.waitForExistence(timeout: 15))
        field.tap()
        field.typeText("worker:Compare lamp prices")
        app.buttons["Send"].tap()
        app.waitFor("I've handed it to a worker.", timeout: 60).swipeDown()
        XCTAssertFalse(app.tabBars.buttons["Workers"].exists, "workers have no tab")
        app.waitFor("Running", timeout: 30)
        app.buttons["worker.stop"].tap()
        app.waitUntilGone("Running", timeout: 30)

        openWorkersFromTheGear()
        app.waitFor("Compare lamp prices", timeout: 15)
        app.waitFor("Stopped")
        attachSettled(app, "workers-list")
        app.element(containing: "Compare lamp prices").tap()
        app.waitFor("workerbrief:Compare lamp prices", timeout: 30)
        XCTAssertFalse(app.composer.exists, "a worker's transcript takes no messages")
    }

    /// From the main chat: Back to the side menu, then the gear's Workers.
    private func openWorkersFromTheGear() {
        app.navigationBars.buttons.element(boundBy: 0).tap()
        let gear = app.buttons["Settings, devices and workers"]
        XCTAssertTrue(gear.waitForExistence(timeout: 10))
        // A toolbar menu: XCUITest can't "scroll to visible" it, so tap where it is.
        gear.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.5)).tap()
        XCTAssertTrue(app.buttons["Settings"].waitForExistence(timeout: 5))
        XCTAssertTrue(app.buttons["Devices"].exists)
        app.buttons["Workers"].tap()
        XCTAssertTrue(app.navigationBars["Workers"].waitForExistence(timeout: 10), "Workers didn't open")
    }

    /// A worker's approval card shows in the chat that started it, with the worker's name; answering it there
    /// clears it (workers D17 on the iPhone too; the test server's "workerpush:", whose worker asks to push).
    func testAWorkersApprovalShowsInItsChat() {
        let field = app.composer
        XCTAssertTrue(field.waitForExistence(timeout: 15))
        field.tap()
        field.typeText("workerpush:Push the code")
        app.buttons["Send"].tap()
        app.waitFor("From the worker “Push the code”", timeout: 60)
        app.buttons["Don't allow"].firstMatch.tap()
        app.waitUntilGone("From the worker “Push the code”")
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

        // An email read through Gmail by Composio shows as from Gmail too (B11).
        tab("Feed")
        app.scrollTo("Parcel arrives Saturday")
        app.waitFor("Gmail · mail.google.com")
        attachSettled(app, "feed-composio-gmail")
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

        // Ticking an item done moves it to "Closed today"; unticking brings it back.
        app.row("Renew car insurance").buttons["Mark done"].tap()
        app.waitFor("Closed today")
        XCTAssertTrue(app.row("Renew car insurance").buttons["Mark not done"].waitForExistence(timeout: 10))
        app.row("Renew car insurance").buttons["Mark not done"].tap()
        app.waitUntilGone("Closed today")

        // Snooze folds it away.
        app.element(containing: "Sign the Acme PO").press(forDuration: 1.2)
        app.buttons["Snooze"].tap()
        app.buttons["Next week"].tap()
        app.waitFor("Snoozed (1)")
    }

    /// B7 (beta feedback, 2026-11-25): tapping a Tracking item opens it, with its details and actions.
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

    /// B8 (beta feedback, 2026-11-25): a message typed and not sent is still there after leaving the chat.
    func testAnUnsentDraftStaysWithTheChat() {
        let field = app.composer
        XCTAssertTrue(field.waitForExistence(timeout: 15))
        field.tap()
        field.typeText("a half-written thought")
        app.navigationBars.buttons.element(boundBy: 0).tap()
        app.scrollTo("Schedules")
        app.element(containing: "Schedules").tap()
        app.waitFor("Call the bank")
        app.navigationBars.buttons.element(boundBy: 0).tap()
        app.swipeDown()
        app.cells.element(boundBy: 0).tap()
        // Found by its text: a box with text no longer reports its placeholder.
        let kept = app.descendants(matching: .any).matching(NSPredicate(format: "value == 'a half-written thought'")).firstMatch
        XCTAssertTrue(kept.waitForExistence(timeout: 10), "the draft was lost")
        XCTAssertTrue(app.navigationBars["KrewBot"].exists, "back in the chat it was typed in")
    }

    func testLibraryFilesMediaAndPreview() {
        tab("Library")
        app.waitFor("q3-summary.md")
        app.waitFor("reports")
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
        app.buttons["Spaces"].tap()
        app.element(containing: "Reading list").tap()
        app.waitFor("Dune", timeout: 20)
        app.waitFor("0 done")
        app.webViews.buttons["Mark read"].tap()
        app.waitFor("1 done")
        // Back to the Library and in again at once: the page loads what it saved.
        app.navigationBars.buttons.element(boundBy: 0).tap()
        // The Space's row (a button), not the title of the page going away.
        let row = app.buttons.matching(NSPredicate(format: "label CONTAINS[c] %@", "Reading list")).firstMatch
        XCTAssertTrue(row.waitForExistence(timeout: 10))
        row.tap()
        app.waitFor("1 done", timeout: 20)
    }

    func testSideMenuSearchSchedulesAndSettings() {
        // The Chat tab opens on the main chat; back goes to the side menu.
        XCTAssertTrue(app.composer.waitForExistence(timeout: 15))
        app.navigationBars.buttons.element(boundBy: 0).tap()
        app.scrollTo("Vendors")
        app.swipeDown()  // back to the top of the side menu

        // Spaces and Schedules show once there's one (the seed has both).
        app.element(containing: "Spaces").tap()
        app.waitFor("Reading list")
        app.navigationBars.buttons.element(boundBy: 0).tap()

        app.element(containing: "Schedules").tap()
        app.waitFor("Call the bank")
        app.waitFor("Weekly summary")
        app.navigationBars.buttons.element(boundBy: 0).tap()

        // Search is the field at the top of the side menu: Return opens the results.
        let field = app.searchFields.firstMatch
        XCTAssertTrue(field.waitForExistence(timeout: 10))
        field.tap()
        field.typeText("insurance\n")
        app.waitFor("Renew car insurance")
        // Leave the search field, then go back to the side menu.
        // iOS 26 and later leave the field with Close, earlier ones with Cancel; then back with "KrewBot".
        for leave in ["Cancel", "Close"] where app.buttons[leave].exists { app.buttons[leave].tap() }
        let back = app.navigationBars.buttons["KrewBot"]
        if back.waitForExistence(timeout: 5) { back.tap() }

        // Settings and Devices are behind the gear menu; Settings is a list of categories.
        // A toolbar menu: XCUITest can't "scroll to visible" it, so tap where it is.
        let gear = app.buttons["Settings, devices and workers"]
        XCTAssertTrue(gear.waitForExistence(timeout: 10))
        gear.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.5)).tap()
        app.buttons["Settings"].tap()
        settingsCategory("model")
        app.scrollTo("Searches go to")
        app.waitFor("Anthropic web search")
        app.navigationBars.buttons.element(boundBy: 0).tap()
        settingsCategory("connections")
        app.scrollTo("weekly-report")
        app.scrollTo("Add an app…")
        app.scrollTo("Nothing saved yet.")
        app.navigationBars.buttons.element(boundBy: 0).tap()
        settingsCategory("advanced")
        app.scrollTo("Background check-in")
    }

    /// Settings → KrewBot ends with the SOUL.md, USER.md and MEMORY.md cards, NOW.md and People & topics (design §7): tap one to read it, edit and save it;
    /// the Feed has no instructions card any more.
    func testSoulAndMemoryCards() {
        XCTAssertTrue(app.composer.waitForExistence(timeout: 15))
        tab("Feed")
        XCTAssertFalse(app.staticTexts["Read instructions"].waitForExistence(timeout: 3), "the Feed still has its instructions card")
        tab("Chat")
        // Settings is behind the gear, in the side menu (Back from the chat).
        app.navigationBars.buttons.element(boundBy: 0).tap()
        let gear = app.buttons["Settings, devices and workers"]
        XCTAssertTrue(gear.waitForExistence(timeout: 10))
        gear.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.5)).tap()
        app.buttons["Settings"].tap()
        settingsCategory("muse")
        XCTAssertFalse(app.staticTexts["Your instructions"].exists)
        let soul = app.descendants(matching: .any)["memory.card.soul"]
        _ = app.scrollTo("Soul and memory")
        for _ in 0..<3 where !soul.isHittable { app.swipeUp() }
        XCTAssertTrue(soul.waitForExistence(timeout: 10), "no SOUL.md card")
        XCTAssertTrue(app.descendants(matching: .any)["memory.card.memory"].exists, "no MEMORY.md card")
        XCTAssertTrue(app.descendants(matching: .any)["memory.card.user"].exists, "no USER.md card")
        XCTAssertTrue(app.descendants(matching: .any)["memory.card.now"].exists, "no NOW.md card")
        XCTAssertTrue(app.descendants(matching: .any)["memory.card.people"].exists, "no People & topics card")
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

        // People & topics lists the pages; one opens like the other cards.
        app.descendants(matching: .any)["memory.card.people"].tap()
        let anna = app.descendants(matching: .any)["memory.page.pages/anna.md"]
        XCTAssertTrue(anna.waitForExistence(timeout: 10), "no page for Anna")
        attachSettled(app, "people-and-topics")
        anna.tap()
        app.waitFor("is a nurse in Milan", timeout: 10)
        attachSettled(app, "people-page")
    }

    /// Settings → Connections: an app's page, and Back, from the list and from All apps (B4: Back left an empty page).
    func testConnectorPageAndBack() {
        XCTAssertTrue(app.composer.waitForExistence(timeout: 15))
        app.navigationBars.buttons.element(boundBy: 0).tap()
        let gear = app.buttons["Settings, devices and workers"]
        XCTAssertTrue(gear.waitForExistence(timeout: 10))
        gear.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.5)).tap()
        app.buttons["Settings"].tap()
        settingsCategory("connections")
        app.waitFor("Apps")
        let notes = app.buttons.matching(NSPredicate(format: "label BEGINSWITH %@", "Example Notes")).firstMatch
        XCTAssertTrue(notes.waitForExistence(timeout: 10))
        notes.tap()
        app.waitFor("Remove app")
        app.navigationBars.buttons.element(boundBy: 0).tap()
        app.waitFor("Apps")
        app.descendants(matching: .any)["connections.seeAll"].tap()
        app.waitFor("Your apps")
        XCTAssertTrue(notes.waitForExistence(timeout: 10))
        notes.tap()
        app.waitFor("Remove app")
        app.navigationBars.buttons.element(boundBy: 0).tap()
        app.waitFor("Your apps")
        app.navigationBars.buttons.element(boundBy: 0).tap()
        app.waitFor("Apps")
    }

    /// F1 (beta feedback, 2026-11-25) and the review of 2026-11-27: the connection is one row (Change… opens the
    /// providers); on a Claude subscription the chats' model is picked from a menu, applied at once, nothing pasted.
    func testPickAnthropicModelOnTheSubscription() {
        XCTAssertTrue(app.composer.waitForExistence(timeout: 15))
        app.navigationBars.buttons.element(boundBy: 0).tap()
        let gear = app.buttons["Settings, devices and workers"]
        XCTAssertTrue(gear.waitForExistence(timeout: 10))
        gear.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.5)).tap()
        app.buttons["Settings"].tap()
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
        app.navigationBars.buttons.element(boundBy: 0).tap()
        let gear = app.buttons["Settings, devices and workers"]
        XCTAssertTrue(gear.waitForExistence(timeout: 10))
        gear.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.5)).tap()
        app.buttons["Settings"].tap()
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
        app.navigationBars.buttons.element(boundBy: 0).tap()

        app.descendants(matching: .any)["connections.seeAll"].tap()
        app.waitFor("Your apps")
        attachSettled(app, "connections-all")
        // Add an app (design §15, I3; one list 2026-11-15): the most used first, then all apps A to Z, then Composio.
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
        XCTAssertTrue(row.waitForExistence(timeout: 10), "no \(id) category in Settings")
        row.tap()
    }

    /// Signed out (2026-11-28): the soft "Sign in with Apple" card at the top of Settings, and not in the chats.
    func testSignInWithAppleCard() {
        XCTAssertTrue(app.composer.waitForExistence(timeout: 15))
        app.navigationBars.buttons.element(boundBy: 0).tap()
        XCTAssertFalse(app.buttons["account.signInWithApple"].exists, "Sign in with Apple belongs in Settings, not the chats")
        app.buttons["Settings, devices and workers"].tap()
        app.buttons["Settings"].firstMatch.tap()
        XCTAssertTrue(app.buttons["account.signInWithApple"].waitForExistence(timeout: 10), "no Sign in with Apple in Settings")
        attachSettled(app, "iphone-signin-settings")
    }

    func testMacOnlyCardsSayWhereToDoThem() {
        XCTAssertTrue(app.composer.waitForExistence(timeout: 15))
        app.navigationBars.buttons.element(boundBy: 0).tap()
        app.scrollTo("Mac requests").tap()
        app.waitFor("Turn on Messages?", timeout: 15)
        app.waitFor("This can only be turned on at your Mac, in KrewBot.", timeout: 5)
        app.waitFor("This is done on your Mac, in KrewBot.", timeout: 5)
        XCTAssertTrue(app.buttons["Remind me on my Mac"].firstMatch.waitForExistence(timeout: 5), "no way to be reminded on the Mac")
    }

    func testPasswordCards() {
        XCTAssertTrue(app.composer.waitForExistence(timeout: 15))
        app.navigationBars.buttons.element(boundBy: 0).tap()
        // On a wide screen the chats are in the sidebar on the left: scroll it, not the chat beside it.
        let chat = app.element(containing: "Password cards")
        for _ in 0..<10 where !chat.isHittable {
            app.coordinate(withNormalizedOffset: CGVector(dx: 0.12, dy: 0.8)).press(forDuration: 0.05, thenDragTo: app.coordinate(withNormalizedOffset: CGVector(dx: 0.12, dy: 0.3)))
        }
        chat.tap()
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

    /// Open browsers have their own "Web" section just above Chats, and no section while none is open
    /// (2026-12-01). Run with and without KREWBOT_SEED_BROWSER=1 to check both.
    func testWebSectionOnlyWhileABrowserIsOpen() {
        // The side menu (the Chat tab's list).
        XCTAssertTrue(app.composer.waitForExistence(timeout: 15))
        app.navigationBars.buttons.element(boundBy: 0).tap()
        let sidebar: XCUIApplication = app
        let chats = sidebar.staticTexts["Chats"]
        XCTAssertTrue(chats.waitForExistence(timeout: 15))
        let web = sidebar.staticTexts["Web"]
        if hasSeededBrowser {
            XCTAssertTrue(web.waitForExistence(timeout: 20), "no Web section with a browser open")
            let row = sidebar.descendants(matching: .any)["sidebar.browser"].firstMatch
            XCTAssertTrue(row.waitForExistence(timeout: 10))
            XCTAssertLessThan(web.frame.minY, row.frame.minY, "the browser isn't under Web")
            XCTAssertLessThan(row.frame.minY, chats.frame.minY, "Web isn't above Chats")
        } else {
            XCTAssertFalse(web.waitForExistence(timeout: 3), "a Web section with no browser open")
        }
    }

    func testLiveBrowserTakeOverAndHandBack() throws {
        try requireSeededBrowser()
        // An open browser is a row at the top of the side menu, while it's open.
        XCTAssertTrue(app.composer.waitForExistence(timeout: 15))
        app.navigationBars.buttons.element(boundBy: 0).tap()
        app.element(containing: "Seeded page").tap()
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
