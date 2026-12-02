// Reset KrewBot (TestFlight, 2026-12-01; self-serve 2026-12-02): on the first screen and in Settings → Advanced →
// Developer options only in a TestFlight build (KREWBOT_TESTFLIGHT stands in for StoreKit's answer); typing RESET
// enables it, and after it the app is back on its first screen. Starts on
// the first run and gets a private server from the stand-ins (as CloudSetupUITests), so the seeded server's
// pairing isn't the app's own.
import XCTest

final class ResetThisDeviceUITests: XCTestCase {
    var app: XCUIApplication!

    override func tearDown() {
        app?.terminate()
    }

    /// Paired through the first run, then Settings → Advanced, scrolled to its end.
    private func openAdvanced(testFlight: Bool) throws {
        guard let server = ProcessInfo.processInfo.environment["KREWBOT_UI_TEST_SERVER"] else {
            throw XCTSkip("Run through apps/scripts/ui-tests.sh, which starts the seeded test server")
        }
        continueAfterFailure = false
        app = XCUIApplication()
        app.launchEnvironment["KREWBOT_UI_TEST_SERVER"] = server
        app.launchEnvironment["KREWBOT_UI_TEST_ONBOARDING"] = "1"
        app.launchEnvironment["KREWBOT_TESTFLIGHT"] = testFlight ? "1" : "0"
        app.launchArguments = ["-ApplePersistenceIgnoreState", "YES"]
        app.launch()
        let cloud = app.buttons["welcome.cloud"]
        XCTAssertTrue(cloud.waitForExistence(timeout: 15))
        // The first screen has it too, in a TestFlight build only.
        XCTAssertEqual(app.buttons["reset.thisDevice"].waitForExistence(timeout: testFlight ? 5 : 1), testFlight)
        cloud.tap()
        guard app.composer.waitForExistence(timeout: 30) else {
            throw XCTSkip("The server isn't set up: run against the usual seeded server")
        }
        app.navigationBars.buttons.element(boundBy: 0).tap()
        let gear = app.buttons["Settings, devices and workers"]
        XCTAssertTrue(gear.waitForExistence(timeout: 10))
        gear.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.5)).tap()
        app.buttons["Settings"].firstMatch.tap()
        let advanced = app.descendants(matching: .any)["settings.advanced"]
        XCTAssertTrue(advanced.waitForExistence(timeout: 10))
        advanced.tap()
        app.scrollTo("Danger zone", swipes: 12)
    }

    func testNotInTheAppStoresBuild() throws {
        try openAdvanced(testFlight: false)
        XCTAssertFalse(app.buttons["reset.thisDevice"].exists, "Reset shows only in a TestFlight build")
    }

    func testResetGoesBackToTheFirstScreen() throws {
        try openAdvanced(testFlight: true)
        let reset = app.buttons["reset.thisDevice"]
        XCTAssertTrue(reset.waitForExistence(timeout: 5))
        attachSettled(app, "reset-row")
        reset.tap()
        // Typed RESET enables it (2026-12-02). The account's deletion is stood in for: no Apple sheet in a UI test.
        let alert = app.alerts.firstMatch
        XCTAssertTrue(alert.waitForExistence(timeout: 5))
        XCTAssertTrue(alert.element(containing: "Your TestFlight subscription is kept").exists)
        let confirm = alert.buttons["Reset KrewBot"]
        XCTAssertFalse(confirm.isEnabled, "only once RESET is typed")
        alert.textFields.firstMatch.typeText("RESET")
        attachSettled(app, "reset-confirm")
        confirm.tap()
        XCTAssertTrue(app.buttons["welcome.cloud"].waitForExistence(timeout: 15), "not back on the first screen")
        XCTAssertTrue(app.buttons["welcome.mac"].exists)
        XCTAssertTrue(app.buttons["reset.thisDevice"].exists, "on the first screen too")
        attachSettled(app, "reset-first-screen")
    }
}
