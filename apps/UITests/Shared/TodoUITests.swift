// To-do in Now, Later and Old, the question about account notices and the one about old things, on the iPhone and the
// Mac. Each test needs its own server data (serve-for-clients.ts --todo=full, first or empty): TEST_RUNNER_KREWBOT_TODO
// says which, the others skip. A test changes what's on the list, so each runs on a fresh server.
import XCTest

final class TodoUITests: XCTestCase {
    var app: XCUIApplication!

    private func start(_ state: String) throws {
        continueAfterFailure = false
        guard ProcessInfo.processInfo.environment["KREWBOT_TODO"] == state else { throw XCTSkip("Needs a server with --todo=\(state)") }
        app = try launchApp()
        #if os(iOS)
        _ = app.buttons["tab.to-do"].waitForExistence(timeout: 60)
        app.phoneTab("To-do")
        #else
        let item = app.buttons["rail.to-do"].firstMatch
        XCTAssertTrue(item.waitForExistence(timeout: 60), "no To-do in the sidebar")
        // The first click after the start can get lost while the window comes to the front.
        for _ in 0..<3 {
            item.click()
            if item.wait(for: \.isSelected, toEqual: true, timeout: 5) { return }
        }
        XCTFail("To-do didn't open")
        #endif
    }

    override func tearDown() { app?.terminate() }

    private func press(_ id: String) {
        let b = app.descendants(matching: .any)[id].firstMatch
        // Down, then back up: with large text it can be above what shows.
        for i in 0..<20 where !(b.exists && b.isHittable) { scroll(up: i >= 8) }
        XCTAssertTrue(b.waitForExistence(timeout: 10), "no \(id)")
        hit(b)
    }
    private func hit(_ e: XCUIElement) {
        #if os(iOS)
        e.tap()
        #else
        e.click()
        #endif
    }
    private func scroll(up: Bool = false) {
        #if os(iOS)
        if up { app.swipeDown() } else { app.swipeUp() }
        #else
        app.tables.firstMatch.exists ? app.tables.firstMatch.scroll(byDeltaX: 0, deltaY: up ? 300 : -300) : app.outlines.firstMatch.scroll(byDeltaX: 0, deltaY: up ? 300 : -300)
        #endif
    }
    private func picture(_ name: String) {
        #if os(iOS)
        attachSettled(app, "todo-\(name)")
        #else
        attachSettled(app.windows.firstMatch, "todo-\(name)")
        #endif
    }

    func testNowIsOnTopAndNotMeAddsWhatToDo() throws {
        try start("full")
        app.waitFor("Were these you?")
        app.waitFor("sender not confirmed")
        XCTAssertFalse(app.element(containing: "Order new running shoes").exists, "more than five show at once")
        picture("now")
        // No Dismiss on the question.
        #if os(iOS)
        app.element(containing: "Were these you?").press(forDuration: 1.2)
        #else
        app.element(containing: "Were these you?").rightClick()
        #endif
        let snooze = app.descendants(matching: .any).matching(NSPredicate(format: "label == 'Tomorrow morning' OR title == 'Tomorrow morning'")).firstMatch
        XCTAssertTrue(snooze.waitForExistence(timeout: 5), "no Snooze on the account question")
        picture("question-menu")
        XCTAssertFalse(app.descendants(matching: .any).matching(NSPredicate(format: "label == 'Dismiss' OR title == 'Dismiss'")).firstMatch.exists, "Dismiss on the account question")
        #if os(iOS)
        app.coordinate(withNormalizedOffset: CGVector(dx: 0.97, dy: 0.97)).tap()
        #else
        app.typeKey(.escape, modifierFlags: [])
        #endif
        press("tracking.notices.each")
        picture("look-at-each")
        // The first is the newest: the passkey at Example Mail.
        press("tracking.notice.no")
        app.waitFor("Secure your Example Mail account")
        picture("after-no")
        press("tracking.more")
        picture("more")
        press("tracking.later")
        press("tracking.old")
        picture("rest")
    }

    func testChooseWhichOldOnesToCloseAndBringOneBack() throws {
        try start("full")
        press("tracking.tidy.choose")
        app.waitFor("Choose what to close")
        for title in ["Label the coats", "Return the library books"] { hit(app.buttons.matching(NSPredicate(format: "label CONTAINS %@", title)).firstMatch) }
        picture("choose")
        press("tracking.choose.done")
        app.waitFor("2 closed. You can bring them back for 30 days.")
        picture("closed-two")
        press("tracking.closed")
        app.waitFor("Return the library books")
        picture("closed-list")
        hit(app.buttons["Bring back"].firstMatch)
        XCTAssertTrue(app.buttons.matching(NSPredicate(format: "label == 'Bring back'")).element(boundBy: 1).waitForNonExistence(timeout: 10))
    }

    func testTheQuestionsAboutOneNoticeAndTheOldThings() throws {
        try start("first")
        app.waitFor("Was this you?")
        app.waitFor("You have 5 open things from earlier. Shall we go through the old ones?")
        picture("first")
        press("tracking.tidy.close")
        app.waitFor("5 closed. You can bring them back for 30 days.")
        press("tracking.notice.yes")
        app.waitUntilGone("Was this you?")
        hit(app.buttons["Undo"].firstMatch)
        // Just touched, so not old any more.
        XCTAssertTrue(app.descendants(matching: .any)["tracking.later"].waitForExistence(timeout: 10), "Undo didn't bring them back")
    }

    #if os(iOS)
    /// A slow press on an answer either answers or opens the options: it's never lost without a sign.
    func testASlowPressOnAnAnswerIsNeverLost() throws {
        try start("first")
        app.waitFor("Was this you?")
        let yes = app.buttons["tracking.notice.yes"].firstMatch
        let option = app.buttons.matching(NSPredicate(format: "label IN {'This evening', 'Tomorrow morning', 'Next week'}")).firstMatch
        for _ in 0..<6 {
            yes.press(forDuration: 0.38)
            if app.element(containing: "Was this you?").waitForNonExistence(timeout: 8) { return }
            XCTAssertTrue(option.exists, "the press did nothing")
            app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.04)).tap()
            XCTAssertTrue(option.waitForNonExistence(timeout: 10))
        }
        XCTFail("every press opened the options")
    }
    #endif

    func testNothingToDo() throws {
        try start("empty")
        app.waitFor("All clear")
        picture("empty")
    }
}
