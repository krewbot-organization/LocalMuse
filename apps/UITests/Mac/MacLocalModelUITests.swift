// Run on this Mac where the Mac can run it (the test server's --mac-model): the first run's card and Settings →
// Model's Change… with the choice offered. Needs:
//   SERVER_ARGS="--seed --first-run --mac-model" apps/scripts/ui-tests.sh mac   (the first run)
//   SERVER_ARGS="--seed --mac-model" apps/scripts/ui-tests.sh mac               (Settings)
//   SERVER_ARGS="--seed --mac-model --new-pick" apps/scripts/ui-tests.sh mac    (a new pick offered)
import XCTest

final class MacLocalModelUITests: XCTestCase {
    var app: XCUIApplication!

    override func setUpWithError() throws {
        continueAfterFailure = false
        app = try launchApp()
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

    /// Seen on a 24 GB Mac: clicking the card did nothing visible, while Use free models worked.
    func testTheFirstRunsCardStartsTheModelOnThisMac() throws {
        guard app.textFields["firstrun.name"].waitForExistence(timeout: 20) else {
            throw XCTSkip("The server is set up: run with SERVER_ARGS=\"--seed --first-run --mac-model\"")
        }
        app.buttons["firstrun.skipName"].click()
        let card = app.descendants(matching: .any)["firstrun.mac-local"].firstMatch
        XCTAssertTrue(card.waitForExistence(timeout: 10), "no Run on this Mac card: run with --mac-model")
        XCTAssertTrue(card.isEnabled, "the card is greyed")
        card.click()
        app.waitUntilGone("Choose your AI", timeout: 20)
    }

    /// Seen on a 24 GB Mac: Change… opened nothing.
    func testChangeOpensTheProvidersWithThisMacOffered() throws {
        let rail = app.buttons["rail.settings"].firstMatch
        XCTAssertTrue(rail.waitForExistence(timeout: 20))
        rail.click()
        let row = app.descendants(matching: .any)["settings.model"]
        XCTAssertTrue(row.waitForExistence(timeout: 10))
        row.click()
        app.buttons["model.change"].click()
        app.waitFor("How KrewBot reaches a model")
        let tile = app.buttons["Run on this Mac"].firstMatch
        XCTAssertTrue(tile.waitForExistence(timeout: 5))
        tile.click()
        app.waitFor("Private and free: the model runs on this Mac.")
        app.buttons["Cancel"].click()
    }

    /// A later list picked another model for this Mac: Settings → Model offers it with its download size and
    /// Switch, and the model in use stays until then.
    func testANewPickIsOfferedWithSwitch() throws {
        let rail = app.buttons["rail.settings"].firstMatch
        XCTAssertTrue(rail.waitForExistence(timeout: 20))
        rail.click()
        let row = app.descendants(matching: .any)["settings.model"]
        XCTAssertTrue(row.waitForExistence(timeout: 10))
        row.click()
        let offer = app.buttons["localModel.switch"]
        guard offer.waitForExistence(timeout: 10) else {
            throw XCTSkip("No new pick: run with SERVER_ARGS=\"--seed --mac-model --new-pick\"")
        }
        app.waitFor("New recommended model: Muse Glimmer 30B")
        app.waitFor("A 15.9 GB download")
        let before = XCTAttachment(screenshot: app.windows.firstMatch.screenshot())
        before.name = "offered"
        before.lifetime = .keepAlways
        add(before)
        offer.click()
        XCTAssertTrue(offer.waitForNonExistence(timeout: 10), "still offered after Switch")
    }
}
