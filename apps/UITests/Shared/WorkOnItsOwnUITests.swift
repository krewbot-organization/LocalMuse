// Settings → KrewBot: "Work on its own" turns everything the assistant does by itself off and on; Advanced keeps its hours
// and says where the switch is. On the iPhone and the Mac.
import XCTest

final class WorkOnItsOwnUITests: XCTestCase {
    private var app: XCUIApplication!
    private var toggle: XCUIElement { app.descendants(matching: .any)["muse.workOnItsOwn"].firstMatch }

    override func tearDown() { app?.terminate() }

    private func settings() {
        #if os(iOS)
        app.phoneSettings()
        XCTAssertTrue(app.buttons["settings.close"].firstMatch.waitForExistence(timeout: 20), "Settings didn't open")
        #else
        let gear = app.buttons["rail.settings"].firstMatch
        XCTAssertTrue(gear.waitForExistence(timeout: 30))
        gear.click()
        #endif
    }
    private func page(_ id: String) {
        let row = app.descendants(matching: .any)["settings.\(id)"].firstMatch
        #if os(iOS)
        let foot = app.windows.firstMatch.frame.maxY - 40
        // Short drags: with very large text a whole swipe can carry a row past the top.
        for _ in 0..<20 where !(row.exists && row.isHittable && row.frame.maxY < foot) {
            app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.7)).press(forDuration: 0.05, thenDragTo: app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.45)))
        }
        XCTAssertTrue(row.waitForExistence(timeout: 10), "no \(id) page")
        row.tap()
        #else
        XCTAssertTrue(row.waitForExistence(timeout: 10), "no \(id) page")
        row.click()
        #endif
    }
    private func flip() {
        #if os(iOS)
        // The switch itself, at the row's end: a tap on its words does nothing.
        toggle.coordinate(withNormalizedOffset: CGVector(dx: 0.92, dy: 0.5)).tap()
        #else
        toggle.click()
        #endif
    }
    private func waitFor(_ value: String) {
        let set = expectation(for: NSPredicate { _, _ in "\(self.toggle.value ?? "")" == value }, evaluatedWith: nil)
        XCTAssertEqual(XCTWaiter().wait(for: [set], timeout: 20), .completed, "the switch says \(String(describing: toggle.value)), not \(value)")
    }
    private func picture(_ name: String) {
        #if os(iOS)
        attachSettled(app, "own-\(name)")
        #else
        attachSettled(app.windows.firstMatch, "own-\(name)")
        #endif
    }

    func testWorkOnItsOwnTurnsOffAndOn() throws {
        continueAfterFailure = false
        app = try launchApp()
        #if os(iOS)
        XCTAssertTrue(app.composer.waitForExistence(timeout: 60), "no chat")
        #endif
        settings()
        page("muse")
        XCTAssertTrue(toggle.waitForExistence(timeout: 20), "no switch on top of the KrewBot page")
        waitFor("1")
        picture("on")
        flip()
        waitFor("0")
        picture("off")
        #if os(iOS)
        app.phoneBack()
        #endif
        page("advanced")
        app.waitFor("Turn it on or off on the KrewBot page.")
        XCTAssertFalse(app.element(containing: "morning pass").exists, "nothing runs while it's off")
        picture("advanced")
        #if os(iOS)
        app.phoneBack()
        #endif
        // Back on for the next test.
        #if os(iOS)
        for _ in 0..<4 { app.swipeDown(velocity: .slow) }
        #endif
        page("muse")
        XCTAssertTrue(toggle.waitForExistence(timeout: 20))
        flip()
        waitFor("1")
    }
}
