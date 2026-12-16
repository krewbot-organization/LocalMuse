// A new Mac customer buys a private server from the first page instead of setting KrewBot up on this Mac: the page
// in a sheet, Stripe's Checkout stood in for (KREWBOT_UI_TEST_CHECKOUT), then Set it up switches to the hosted
// assistant (the test server reached as a device stands in) and its own first run. Needs:
//   SERVER_ARGS="--seed --first-run --phone" apps/scripts/ui-tests.sh mac
import XCTest

final class MacFirstRunPrivateServerUITests: XCTestCase {
    var app: XCUIApplication!

    override func setUpWithError() throws {
        continueAfterFailure = false
        app = try launchApp()
        app.terminate()
        // Bought before a relaunch: the page starts on the server the account has.
        app.launchEnvironment["KREWBOT_UI_TEST_PRIVATE_SERVER_STEP"] = name.contains("Relaunch") ? "alreadyHave" : "explain"
        app.launchEnvironment["KREWBOT_UI_TEST_CHECKOUT"] = "paid"
        app.launch()
        guard app.buttons["firstrun.welcome"].waitForExistence(timeout: 20) else {
            throw XCTSkip("The server is set up: run with SERVER_ARGS=\"--seed --first-run --phone\"")
        }
        XCTAssertFalse(app.buttons["firstrun.privateServer"].exists)
        app.buttons["firstrun.welcome"].click()
    }

    override func tearDown() {
        if let app {
            let capture = XCTAttachment(screenshot: app.windows.firstMatch.screenshot())
            capture.name = name
            capture.lifetime = .keepAlways
            add(capture)
        }
        app?.terminate()
    }

    /// First page → Get a private server → Start your free trial → creating → Set it up → the hosted assistant's own
    /// first run, with no second offer and no half-set-up assistant of this Mac's left behind.
    func testBuyingOnTheFirstPageEndsInTheHostedAssistantsFirstRun() {
        let offer = app.buttons["firstrun.privateServer"].firstMatch
        XCTAssertTrue(offer.waitForExistence(timeout: 10), "no Get a private server on the first page")
        attachSettled(app.windows.firstMatch, "first-page")
        offer.click()
        let buy = app.buttons["privateServer.checkout"].firstMatch
        XCTAssertTrue(buy.waitForExistence(timeout: 10), "no Start your free trial now")
        attachSettled(app.windows.firstMatch, "first-page-private-server")
        buy.click()
        let setUp = app.buttons["privateServer.setUp"].firstMatch
        XCTAssertTrue(setUp.waitForExistence(timeout: 30), "never ready")
        app.waitFor("Your private server is ready")
        attachSettled(app.windows.firstMatch, "first-page-ready")
        setUp.click()
        app.waitUntilGone("Your private server is ready", timeout: 20)
        // The hosted assistant's own first run: its name, and no private server offered again.
        XCTAssertTrue(app.buttons["firstrun.welcome"].waitForExistence(timeout: 20), "not the hosted assistant's first run")
        XCTAssertFalse(app.buttons["firstrun.privateServer"].exists, "offered again on the hosted assistant's first run")
        XCTAssertFalse(app.buttons["rail.addAssistant"].exists, "a rail with this Mac's half-set-up assistant")
        attachSettled(app.windows.firstMatch, "hosted-first-run")
    }

    /// Bought, then the app quit before Set it up: the first page again, and its offer leads to the server bought.
    func testTheServerBoughtBeforeARelaunchIsSetUpFromTheOffer() {
        let offer = app.buttons["firstrun.privateServer"].firstMatch
        XCTAssertTrue(offer.waitForExistence(timeout: 10), "no Get a private server on the first page")
        offer.click()
        app.waitFor("You have a private server")
        app.waitFor("Set it up to use it on this Mac.")
        attachSettled(app.windows.firstMatch, "after-relaunch")
        app.buttons["privateServer.setUp"].firstMatch.click()
        app.waitUntilGone("You have a private server", timeout: 20)
        XCTAssertTrue(app.buttons["firstrun.welcome"].waitForExistence(timeout: 20), "not the hosted assistant's first run")
        XCTAssertFalse(app.buttons["firstrun.privateServer"].exists, "still this Mac's own first run")
    }

    /// Closed with its close button: back to the first page as it was.
    func testClosingTheSheetLeavesTheFirstPageAsItWas() {
        app.buttons["firstrun.privateServer"].firstMatch.click()
        XCTAssertTrue(app.buttons["privateServer.checkout"].firstMatch.waitForExistence(timeout: 10))
        app.buttons["Close"].firstMatch.click()
        app.waitUntilGone("Your private server", timeout: 10)
        XCTAssertTrue(app.buttons["firstrun.privateServer"].exists)
    }

    /// Not now: back to the first page as it was.
    func testNotNowLeavesTheFirstPageAsItWas() {
        let offer = app.buttons["firstrun.privateServer"].firstMatch
        XCTAssertTrue(offer.waitForExistence(timeout: 10), "no Get a private server on the first page")
        offer.click()
        XCTAssertTrue(app.buttons["privateServer.checkout"].firstMatch.waitForExistence(timeout: 10))
        app.buttons["Not now"].firstMatch.click()
        app.waitUntilGone("Your private server", timeout: 10)
        XCTAssertTrue(app.buttons["firstrun.opencode-free"].exists)
        XCTAssertTrue(app.buttons["firstrun.privateServer"].exists)
    }
}
