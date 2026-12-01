// A private server from a new iPhone (2026-11-28, simplified 2026-11-30): the first screen (the private server first,
// with its price, terms and Restore purchases; your Mac below), then signing in and the purchase at once (no screen
// in between), the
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
        // The first screen (2026-11-30): the private server first, with what App Review asks to see before buying (the
        // price, the renewal terms, Terms of Use and Privacy Policy, Restore purchases); your Mac below; Sign in with
        // Apple only once the Mac is chosen.
        let cloud = app.buttons["welcome.cloud"]
        XCTAssertTrue(cloud.waitForExistence(timeout: 15))
        XCTAssertTrue(app.buttons["welcome.mac"].exists)
        XCTAssertFalse(app.buttons["account.signInWithApple"].exists, "Sign in with Apple comes after choosing the Mac")
        app.waitFor("Use it with your Mac")
        app.waitFor("Get a private, secure server")
        XCTAssertTrue(app.staticTexts["cloud.price"].waitForExistence(timeout: 5))
        XCTAssertTrue(app.staticTexts["cloud.price"].label.contains("$9.99"))
        XCTAssertTrue(app.buttons["cloud.restore"].exists)
        XCTAssertTrue(app.links["Terms of Use"].exists || app.buttons["Terms of Use"].exists)
        XCTAssertTrue(app.links["Privacy Policy"].exists || app.buttons["Privacy Policy"].exists)
        XCTAssertLessThan(cloud.frame.minY, app.buttons["welcome.mac"].frame.minY, "the private server comes first")
        attachSettled(app, "welcome")

        // Your Mac: Sign in with Apple and pairing; Back to the choices.
        app.buttons["welcome.mac"].tap()
        XCTAssertTrue(app.buttons["account.signInWithApple"].waitForExistence(timeout: 5))
        XCTAssertTrue(app.buttons["Pair with a code instead"].exists)
        attachSettled(app, "welcome-mac")
        app.buttons["Back"].tap()

        // A private server: one tap, then signed in and Apple's purchase sheet at once (stand-ins here); then creating,
        // then the chat.
        XCTAssertTrue(cloud.waitForExistence(timeout: 5))
        cloud.tap()
        XCTAssertTrue(app.descendants(matching: .any).matching(NSPredicate(format: "label CONTAINS 'Creating your private server'")).firstMatch
            .waitForExistence(timeout: 10))
        attachSettled(app, "cloud-creating", timeout: 0.5)
        XCTAssertTrue(app.composer.waitForExistence(timeout: 30), "never reached the chat")
        attachSettled(app, "cloud-ready")
    }
}
