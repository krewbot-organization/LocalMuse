// "What I look for" on top of the Feed, on the iPhone and the Mac. Each test needs its own server data
// (serve-for-clients.ts --interests=some, long, empty or guest): TEST_RUNNER_KREWBOT_INTERESTS says which, the others skip.
import XCTest

final class FeedInterestsUITests: XCTestCase {
    var app: XCUIApplication!

    private func start(_ state: String) throws {
        continueAfterFailure = false
        guard ProcessInfo.processInfo.environment["KREWBOT_INTERESTS"] == state else { throw XCTSkip("Needs a server with --interests=\(state)") }
        app = try launchApp(asPhone: state == "guest")
        #if os(iOS)
        _ = app.buttons["tab.feed"].waitForExistence(timeout: 60)
        app.phoneTab("Feed")
        #else
        let item = app.buttons["rail.feed"].firstMatch
        XCTAssertTrue(item.waitForExistence(timeout: 60), "no Feed in the sidebar")
        // The first click after the start can get lost while the window comes to the front.
        for _ in 0..<3 {
            item.click()
            if item.wait(for: \.isSelected, toEqual: true, timeout: 5) { return }
        }
        XCTFail("the Feed didn't open")
        #endif
    }

    override func tearDown() { app?.terminate() }

    private var line: XCUIElement { app.descendants(matching: .any)["feed.interests"].firstMatch }
    private var edit: XCUIElement { app.buttons["feed.interests.edit"].firstMatch }
    private func hit(_ e: XCUIElement) {
        XCTAssertTrue(e.waitForExistence(timeout: 10), "\(e) isn't there")
        #if os(iOS)
        e.tap()
        #else
        e.click()
        #endif
    }
    /// A slow Simulator returns from typing before the field has all of it.
    private func typed(_ text: String, in field: XCUIElement) {
        let all = expectation(for: NSPredicate(format: "value == %@", text), evaluatedWith: field)
        if XCTWaiter().wait(for: [all], timeout: 20) == .completed { return }
        picture("typed")
        XCTFail("the field says \(String(describing: field.value))")
    }
    private func picture(_ name: String) {
        #if os(iOS)
        attachSettled(app, "interests-\(name)")
        #else
        attachSettled(app.windows.firstMatch, "interests-\(name)")
        #endif
    }

    func testAddChangeAndTakeOff() throws {
        try start("some")
        app.waitFor("Jazz concerts in Boston")
        picture("line")
        hit(edit)
        app.waitFor("From your chats")
        picture("list")
        let new = app.textFields["feed.interests.new"].firstMatch
        hit(new)
        new.typeText("Ferries to Maine")
        typed("Ferries to Maine", in: new)
        hit(app.buttons["feed.interests.add"].firstMatch)
        XCTAssertTrue(app.buttons["Remove Ferries to Maine"].waitForExistence(timeout: 10), "not added")
        // A worked-out one, changed: the person's own from then on.
        hit(app.buttons.matching(NSPredicate(format: "label BEGINSWITH 'Road cycling'")).firstMatch)
        let change = app.textFields["feed.interests.change"].firstMatch
        XCTAssertTrue(change.waitForExistence(timeout: 5))
        #if os(macOS)
        change.typeKey(.rightArrow, modifierFlags: .command) // the Mac selects the whole text at first
        #endif
        change.typeText(" in Vermont")
        typed("Road cycling in Vermont", in: change)
        picture("change")
        hit(app.buttons["Save"].firstMatch)
        XCTAssertTrue(app.buttons["Remove Road cycling in Vermont"].waitForExistence(timeout: 10), "not changed")
        XCTAssertFalse(app.buttons["Remove Road cycling"].exists, "the old one stayed")
        app.waitUntilGone("From your chats")
        hit(app.buttons["Remove Skip: crypto"].firstMatch)
        XCTAssertTrue(app.buttons["Remove Skip: crypto"].waitForNonExistence(timeout: 10), "not taken off")
        XCTAssertFalse(app.element(containing: "I won't look for this again.").exists, "said for the person's own line")
        hit(app.buttons["Done"].firstMatch)
        app.waitFor("Ferries to Maine")
    }

    /// With very large text it can be below what shows.
    private func scrollTo(_ e: XCUIElement) {
        for _ in 0..<6 where !(e.waitForExistence(timeout: 3) && e.isHittable) {
            #if os(iOS)
            app.swipeUp()
            #endif
        }
    }

    func testAWorkedOutOneStaysOff() throws {
        try start("long")
        XCTAssertTrue(line.waitForExistence(timeout: 15))
        picture("long-line")
        hit(edit)
        XCTAssertTrue(app.textFields["feed.interests.new"].firstMatch.waitForExistence(timeout: 10))
        picture("long-list")
        scrollTo(app.element(containing: "From your chats"))
        XCTAssertTrue(app.element(containing: "From your chats").exists)
        let remove = app.buttons["Remove Small models that run on a laptop without a network"].firstMatch
        scrollTo(remove)
        hit(remove)
        let gone = app.element(containing: "I won't look for this again.")
        scrollTo(gone)
        XCTAssertTrue(gone.exists, "it didn't say so")
        picture("taken-off")
    }

    func testNothingYet() throws {
        try start("empty")
        app.waitFor("Nothing yet. Add what you'd like news about.")
        picture("empty")
        hit(edit)
        XCTAssertTrue(app.textFields["feed.interests.new"].firstMatch.waitForExistence(timeout: 10))
        picture("empty-list")
    }

    func testAGuestSeesThemWithoutEdit() throws {
        try start("guest")
        app.waitFor("Jazz concerts in Boston")
        XCTAssertFalse(edit.exists, "a guest can't change them")
        picture("guest")
    }

    #if os(iOS)
    /// Pictures of the Sunday post: the card, and opened with its lines.
    func testTheWeekAhead() throws {
        try start("week")
        let title = app.waitFor("Your week ahead")
        picture("week-card")
        title.tap()
        app.waitFor("Evenings taken: Monday, Wednesday, Friday.")
        app.waitFor("Every Sunday I look at the week ahead in your calendar and To-do.")
        app.swipeUp()
        picture("week-opened")
    }
    #endif
}
