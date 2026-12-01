// A private server from a new iPhone (2026-11-28, simplified 2026-11-30): the first screen (your Mac, then the private
// server with its price, terms and Restore purchases), then signing in and the purchase at once (no screen in
// between), the
// assistant "created", and its chat. The account, the App Store and the cloud are stand-ins (UITestServer: signing in
// succeeds; the purchase succeeds; creating pairs with the seeded test server in place of the account's join):
// Xcode's StoreKit testing doesn't reach an app launched from the command line. Apple's real sheet with the free
// week is tried by running the app from Xcode (⌘R), whose scheme uses apps/iOS/KrewBotCloud.storekit.
import XCTest

final class CloudSetupUITests: XCTestCase {
    var app: XCUIApplication!

    override func setUpWithError() throws {
        continueAfterFailure = false
        guard let server = ProcessInfo.processInfo.environment["KREWBOT_UI_TEST_SERVER"] else {
            throw XCTSkip("Run through apps/scripts/ui-tests.sh, which starts the seeded test server")
        }
        app = XCUIApplication()
        app.launchEnvironment["KREWBOT_UI_TEST_SERVER"] = server
        app.launchEnvironment["KREWBOT_UI_TEST_ONBOARDING"] = "1"
        app.launchArguments = ["-ApplePersistenceIgnoreState", "YES"]
        app.launch()
    }

    override func tearDown() {
        app?.terminate()
    }

    func testGetAPrivateServer() {
        // The first screen (2026-11-30): your Mac, then the private server with what App Review asks to see before
        // buying (the price, the renewal terms, Terms of Use and Privacy Policy, Restore purchases); Sign in with
        // Apple only once the Mac is chosen.
        let cloud = app.buttons["welcome.cloud"]
        XCTAssertTrue(cloud.waitForExistence(timeout: 15))
        XCTAssertTrue(app.buttons["welcome.mac"].exists)
        XCTAssertFalse(app.buttons["account.signInWithApple"].exists, "Sign in with Apple comes after choosing the Mac")
        app.waitFor("Use it with your Mac")
        app.waitFor("Get a private, secure server")
        XCTAssertTrue(app.staticTexts["cloud.price"].waitForExistence(timeout: 5))
        XCTAssertTrue(app.staticTexts["cloud.price"].label.contains("$9.99"))
        // The small print is one line at the foot (2026-12-01): Restore purchases, Terms, Privacy.
        XCTAssertTrue(app.buttons["cloud.restore"].exists)
        XCTAssertTrue(app.links["Terms"].exists || app.buttons["Terms"].exists)
        XCTAssertTrue(app.links["Privacy"].exists || app.buttons["Privacy"].exists)
        XCTAssertLessThan(app.buttons["welcome.mac"].frame.minY, cloud.frame.minY, "your Mac first, then the private server")
        attachSettled(app, "welcome")

        // Your Mac: Sign in with Apple and pairing; Back to the choices.
        app.buttons["welcome.mac"].tap()
        XCTAssertTrue(app.buttons["account.signInWithApple"].waitForExistence(timeout: 5))
        XCTAssertTrue(app.buttons["Pair with a code instead"].exists)
        attachSettled(app, "welcome-mac")
        app.buttons["Back"].tap()

        // Already have an account: Sign in with Apple, or (a private server bought without it, D190) Restore purchases.
        app.buttons["welcome.signIn"].tap()
        XCTAssertTrue(app.buttons["welcome.restore"].waitForExistence(timeout: 5))
        attachSettled(app, "welcome-sign-in")
        app.buttons["Back"].tap()

        // A private server: one tap, then Apple's purchase sheet, which is the sign-in too (D190: no Sign in with Apple;
        // stand-ins here); then creating, then the chat.
        XCTAssertTrue(cloud.waitForExistence(timeout: 5))
        cloud.tap()
        XCTAssertTrue(app.descendants(matching: .any).matching(NSPredicate(format: "label CONTAINS 'Creating your private server'")).firstMatch
            .waitForExistence(timeout: 10))
        attachSettled(app, "cloud-creating", timeout: 0.5)
        XCTAssertTrue(app.composer.waitForExistence(timeout: 30), "never reached the chat")
        attachSettled(app, "cloud-ready")
    }
}
