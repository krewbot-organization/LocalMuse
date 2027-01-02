// Settings → Connections: what a model whose provider may train on it may read, on the iPhone and the Mac. Needs its own server
// data (serve-for-clients.ts --training): TEST_RUNNER_KREWBOT_TRAINING=1 says it's there, else this skips.
import XCTest

final class TrainingUITests: XCTestCase {
    var app: XCUIApplication!

    override func tearDown() { app?.terminate() }

    private var row: XCUIElement { app.descendants(matching: .any)["connections.training"].firstMatch }

    private func hit(_ e: XCUIElement) {
        XCTAssertTrue(e.waitForExistence(timeout: 20), "\(e) isn't there")
        #if os(iOS)
        e.tap()
        #else
        e.click()
        #endif
    }
    private func flip() {
        #if os(iOS)
        // The switch itself, at the row's end: a tap on its words does nothing.
        row.coordinate(withNormalizedOffset: CGVector(dx: 0.92, dy: 0.5)).tap()
        #else
        hit(row)
        #endif
    }
    /// All of it in view, not only its top: half below the edge it counts as hittable, and the tap goes beside the switch.
    private func inView(_ e: XCUIElement) -> Bool { e.exists && e.isHittable && e.frame.maxY < app.windows.firstMatch.frame.maxY - 40 }
    private func category(_ id: String) {
        let name = app.descendants(matching: .any)["settings.\(id)"].firstMatch
        #if os(iOS)
        // With very large text it's further down the list.
        XCTAssertTrue(app.buttons["settings.close"].firstMatch.waitForExistence(timeout: 20), "Settings didn't open")
        for _ in 0..<15 where !inView(name) { scrollABit() }
        #endif
        hit(name)
    }
    private func waitFor(_ value: String) {
        let set = expectation(for: NSPredicate { [row] _, _ in "\(row.value ?? "")" == value }, evaluatedWith: nil)
        XCTAssertEqual(XCTWaiter().wait(for: [set], timeout: 20), .completed, "the switch says \(String(describing: row.value)), not \(value)")
    }
    private func picture(_ name: String) {
        #if os(iOS)
        attachSettled(app, "training-\(name)")
        #else
        attachSettled(app.windows.firstMatch, "training-\(name)")
        #endif
    }

    /// Less than a page: a whole swipe can carry it past the top.
    private func scrollABit() {
        #if os(iOS)
        let middle = app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.7))
        middle.press(forDuration: 0.05, thenDragTo: app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.45)))
        #else
        app.swipeUp()
        #endif
    }

    func testTheSwitchChangesTheAnswer() throws {
        continueAfterFailure = false
        guard ProcessInfo.processInfo.environment["KREWBOT_TRAINING"] == "1" else { throw XCTSkip("Needs a server with --training") }
        app = try launchApp()
        #if os(iOS)
        XCTAssertTrue(app.composer.waitForExistence(timeout: 60), "no chat")
        app.phoneSettings()
        #else
        XCTAssertTrue(app.buttons["rail.settings"].firstMatch.waitForExistence(timeout: 60), "no Settings on the rail")
        hit(app.buttons["rail.settings"].firstMatch)
        #endif
        category("connections")
        for _ in 0..<20 where !inView(row) { scrollABit() }
        app.waitFor("Let this model read your mail, your calendar, your text messages and your Drive files")
        waitFor("0")
        picture("off")
        flip()
        waitFor("1")
        picture("on")
        flip()
        waitFor("0")
        app.scrollTo("You're using a free model.")
    }
}
