// Settings → Advanced: where promises are looked for, on the iPhone and the Mac. Needs its own server data
// (serve-for-clients.ts --promises): TEST_RUNNER_KREWBOT_PROMISES=1 says it's there, else this skips.
import XCTest

final class PromiseSwitchesUITests: XCTestCase {
    var app: XCUIApplication!

    override func tearDown() { app?.terminate() }

    private var mail: XCUIElement { app.descendants(matching: .any)["promises.mail"].firstMatch }

    private func hit(_ e: XCUIElement) {
        XCTAssertTrue(e.waitForExistence(timeout: 60), "\(e) isn't there")
        #if os(iOS)
        e.tap()
        #else
        e.click()
        #endif
    }
    private func flip(_ toggle: XCUIElement) {
        #if os(iOS)
        // The switch itself, at the row's end: a tap on its words does nothing.
        toggle.coordinate(withNormalizedOffset: CGVector(dx: 0.92, dy: 0.5)).tap()
        #else
        hit(toggle)
        #endif
    }
    private func inView(_ e: XCUIElement) -> Bool { e.exists && e.isHittable && e.frame.maxY < app.windows.firstMatch.frame.maxY - 40 }
    /// Less than a page: a whole swipe can carry it past the top.
    private func bring(_ e: XCUIElement) {
        for _ in 0..<25 where !inView(e) {
            #if os(iOS)
            app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.7)).press(forDuration: 0.05, thenDragTo: app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.45)))
            #else
            app.swipeUp()
            #endif
        }
        XCTAssertTrue(inView(e), "\(e) never came into view")
    }
    private func waitFor(_ e: XCUIElement, _ value: String) {
        let set = expectation(for: NSPredicate { _, _ in "\(e.value ?? "")" == value }, evaluatedWith: nil)
        XCTAssertEqual(XCTWaiter().wait(for: [set], timeout: 20), .completed, "the switch says \(String(describing: e.value)), not \(value)")
    }
    private func picture(_ name: String) {
        #if os(iOS)
        attachSettled(app, "promises-\(name)")
        #else
        attachSettled(app.windows.firstMatch, "promises-\(name)")
        #endif
    }

    func testTheSwitchForMailTurnsOffAndOn() throws {
        continueAfterFailure = false
        guard ProcessInfo.processInfo.environment["KREWBOT_PROMISES"] == "1" else { throw XCTSkip("Needs a server with --promises") }
        app = try launchApp()
        #if os(iOS)
        XCTAssertTrue(app.composer.waitForExistence(timeout: 60), "no chat")
        app.phoneSettings()
        #else
        hit(app.buttons["rail.settings"].firstMatch)
        #endif
        let advanced = app.descendants(matching: .any)["settings.advanced"].firstMatch
        #if os(iOS)
        // With very large text it's further down the list.
        XCTAssertTrue(app.buttons["settings.close"].firstMatch.waitForExistence(timeout: 20), "Settings didn't open")
        bring(advanced)
        #endif
        hit(advanced)
        bring(mail)
        waitFor(mail, "1")
        picture("on")
        flip(mail)
        waitFor(mail, "0")
        picture("off")
        flip(mail)
        waitFor(mail, "1")
    }

    #if os(macOS)
    func testEverySettingsPage() throws {
        app = try launchApp()
        hit(app.buttons["rail.settings"].firstMatch)
        for page in ["muse", "model", "voice", "usage", "connections", "privacy", "devices", "thisMac", "account", "plan", "advanced", "alpha"] {
            let row = app.descendants(matching: .any)["settings.\(page)"].firstMatch
            guard row.waitForExistence(timeout: 3) else { print("PRESS no page \(page)"); continue }
            row.click()
            picture("page-\(page)-1")
            app.scrollViews.allElementsBoundByIndex.last?.swipeUp()
            picture("page-\(page)-2")
            if page == "advanced" {
                app.scrollViews.allElementsBoundByIndex.last?.swipeDown()
                let checkIn = app.descendants(matching: .any).matching(NSPredicate(format: "label BEGINSWITH 'Check in on my mail'")).firstMatch
                if checkIn.waitForExistence(timeout: 5) { checkIn.click(); picture("check-in-off") }
            }
        }
    }
    #endif
}
