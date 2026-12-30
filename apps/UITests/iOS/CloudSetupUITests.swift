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
        // Room for a new server, as the stand-in answers (UITestServer.roomMode).
        for mode in ["Full", "Held", "Late"] where name.contains("Room\(mode)") {
            app.launchEnvironment["KREWBOT_UI_TEST_ROOM"] = mode.lowercased()
        }
        app.launch()
    }

    override func tearDown() {
        app?.terminate()
    }

    func testGetAPrivateServer() {
        // The first screen (2026-11-30): your Mac, then the private server with what App Review asks to see before
        // buying (the price, the renewal terms, Terms of Use and Privacy Policy, Restore purchases); Sign in with
        // Apple only under "Already have an account?".
        let cloud = app.buttons["welcome.cloud"]
        XCTAssertTrue(cloud.waitForExistence(timeout: 15))
        XCTAssertTrue(app.buttons["welcome.mac"].exists)
        XCTAssertFalse(app.buttons["account.signInWithApple"].exists, "Sign in with Apple comes after choosing to sign in")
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

        // Already have an account: Sign in with Apple, or pair; Back to the choices.
        app.buttons["welcome.signIn"].tap()
        XCTAssertTrue(app.buttons["account.signInWithApple"].waitForExistence(timeout: 5))
        XCTAssertTrue(app.buttons["Pair with a code instead"].exists)
        attachSettled(app, "welcome-sign-in")
        app.buttons["Back"].tap()

        // A private server: the plan screen (Base, Plus and Pro, Base preselected), then Sign in with Apple and
        // Apple's purchase sheet for the plan chosen (signed in first; stand-ins here); then creating, then the chat.
        XCTAssertTrue(cloud.waitForExistence(timeout: 5))
        cloud.tap()
        choosePlan("plus")
        XCTAssertTrue(app.descendants(matching: .any).matching(NSPredicate(format: "label CONTAINS 'Creating your private server'")).firstMatch
            .waitForExistence(timeout: 10))
        attachSettled(app, "cloud-creating", timeout: 0.5)
        // The usual seeded server is set up: its chat. One whose setup isn't done (--first-run): its first run, which
        // testHostedSetupStartsWithTheAssistantsName walks.
        let ready = NSPredicate { _, _ in self.app.composer.exists || self.app.textFields["firstrun.name"].exists }
        XCTAssertEqual(XCTWaiter().wait(for: [expectation(for: ready, evaluatedWith: nil)], timeout: 30), .completed, "never reached the chat")
        attachSettled(app, "cloud-ready")
    }

    /// "Use it with your Mac" without KrewBot on the Mac yet: where to get it, and a way to send that to the Mac.
    func testPairingSaysWhereToGetItForTheMac() {
        let mac = app.buttons["welcome.mac"]
        XCTAssertTrue(mac.waitForExistence(timeout: 15))
        mac.tap()
        app.waitFor("No KrewBot on your Mac yet? Get it free at krewbot.com", timeout: 10)
        let share = app.buttons["pairing.shareMac"]
        XCTAssertTrue(share.waitForExistence(timeout: 5))
        XCTAssertTrue(share.isHittable, "Share is below the fold")
        attachSettled(app, "pairing")
    }

    /// After the purchase and "Creating…", the hosted assistant's first run starts with its generated name
    /// (never KrewBot), Another name, Skip; then the AI choice. Needs a server whose setup isn't done:
    ///   SERVER_ARGS="--seed --first-run" apps/scripts/ui-tests.sh ios
    func testHostedSetupStartsWithTheAssistantsName() throws {
        let cloud = app.buttons["welcome.cloud"]
        XCTAssertTrue(cloud.waitForExistence(timeout: 15))
        cloud.tap()
        choosePlan(nil)
        let field = app.textFields["firstrun.name"]
        let reached = NSPredicate { _, _ in self.app.composer.exists || field.exists }
        XCTAssertEqual(XCTWaiter().wait(for: [expectation(for: reached, evaluatedWith: nil)], timeout: 30), .completed, "never created")
        guard field.exists else { throw XCTSkip("The server is set up: run with SERVER_ARGS=\"--seed --first-run\"") }
        let generated = field.value as? String ?? ""
        XCTAssertFalse(generated.isEmpty)
        XCTAssertNotEqual(generated, "KrewBot")
        attachSettled(app, "cloud-name")
        app.buttons["firstrun.anotherName"].tap()
        let drawn = NSPredicate { _, _ in (field.value as? String ?? generated) != generated }
        XCTAssertEqual(XCTWaiter().wait(for: [expectation(for: drawn, evaluatedWith: nil)], timeout: 10), .completed, "no new name")
        let kept = field.value as? String ?? ""
        // Skip keeps the suggestion shown: the AI choice comes next, and the assistant has that name.
        app.buttons["firstrun.skipName"].tap()
        XCTAssertTrue(app.buttons["firstrun.opencode-free"].waitForExistence(timeout: 10))
        app.buttons["Back"].tap()
        XCTAssertTrue(field.waitForExistence(timeout: 5))
        XCTAssertEqual(field.value as? String, kept)
        attachSettled(app, "cloud-name-kept")
    }

    /// Full: said after signing in, instead of Apple's sheet; Notify me and Stop notifying me; Back to the first screen.
    func testRoomFull() {
        openPlans()
        choosePlan(nil)
        app.waitFor("We're full right now")
        app.waitFor("KrewBot on your own Mac works as usual.")
        attachSettled(app, "room-full")
        app.buttons["noRoom.notify"].tap()
        app.waitFor("You're on the list")
        app.waitFor("We'll email sam@example.com. People hear in the order they asked.")
        attachSettled(app, "room-listed")
        app.buttons["noRoom.stop"].tap()
        XCTAssertTrue(app.buttons["noRoom.notify"].waitForExistence(timeout: 10))
        app.buttons["Back"].tap()
        XCTAssertTrue(app.buttons["welcome.cloud"].waitForExistence(timeout: 5))
    }

    /// Told there's room: the plans, with until when the place is held.
    func testRoomHeld() {
        openPlans()
        let held = app.staticTexts["noRoom.held"]
        XCTAssertTrue(held.waitForExistence(timeout: 10), "no held place")
        XCTAssertTrue(held.label.hasPrefix("Your place is held until "), held.label)
        XCTAssertTrue(app.buttons["plan.buy"].exists)
        attachSettled(app, "room-held")
    }

    /// Paid, the server late: said, also on the first screen.
    func testRoomLate() {
        openPlans()
        choosePlan(nil)
        app.waitFor("Your payment went through", timeout: 15)
        attachSettled(app, "room-late", timeout: 1)
        app.buttons["Back"].tap()
        XCTAssertTrue(app.buttons["welcome.cloud"].waitForExistence(timeout: 5))
        attachSettled(app, "room-late-welcome")
    }

    private func openPlans() {
        let cloud = app.buttons["welcome.cloud"]
        XCTAssertTrue(cloud.waitForExistence(timeout: 15))
        cloud.tap()
    }

    func testYourMacPairsWithACode() {
        // A Mac's assistant isn't on an account: "Use it with your Mac" is the pairing screen, no Sign in with Apple.
        let mac = app.buttons["welcome.mac"]
        XCTAssertTrue(mac.waitForExistence(timeout: 15))
        mac.tap()
        XCTAssertTrue(app.buttons["Scan QR code"].waitForExistence(timeout: 5))
        XCTAssertFalse(app.buttons["account.signInWithApple"].exists)
        attachSettled(app, "welcome-mac")
    }

    /// The plan screen: the three plans with their prices, then (a plan tapped, or Base as preselected) its
    /// button, which goes on to signing in and Apple's sheet.
    private func choosePlan(_ tier: String?) {
        let buy = app.buttons["plan.buy"]
        XCTAssertTrue(buy.waitForExistence(timeout: 10), "no plan screen")
        for t in ["base", "plus", "pro"] {
            XCTAssertTrue(app.descendants(matching: .any)["plan.row.\(t)"].firstMatch.exists, "no \(t)")
        }
        XCTAssertTrue(app.descendants(matching: .any)["plan.row.plus"].firstMatch.label.contains("100 GB storage"))
        if let tier {
            app.descendants(matching: .any)["plan.row.\(tier)"].firstMatch.tap()
            attachSettled(app, "cloud-plans")
        }
        buy.tap()
    }
}
