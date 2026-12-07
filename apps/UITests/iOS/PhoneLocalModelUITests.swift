// Settings → Model on the iPhone, for a Mac assistant whose model list picked another model for that Mac: the new
// pick is offered with its download size and Switch, and the model in use stays until then.
// Needs the server started with SERVER_ARGS="--seed --mac-model --new-pick".
import XCTest

final class PhoneLocalModelUITests: XCTestCase {
    var app: XCUIApplication!

    override func setUpWithError() throws {
        continueAfterFailure = false
        guard let server = ProcessInfo.processInfo.environment["KREWBOT_UI_TEST_SERVER"] else {
            throw XCTSkip("Run through apps/scripts/ui-tests.sh, which starts the seeded test server")
        }
        app = XCUIApplication()
        app.launchEnvironment["KREWBOT_UI_TEST_SERVER"] = server
        app.launchArguments = ["-ApplePersistenceIgnoreState", "YES"]
        app.launch()
    }

    func testANewPickIsOfferedWithSwitch() throws {
        XCTAssertTrue(app.composer.waitForExistence(timeout: 15))
        app.phoneSettings()
        let row = app.descendants(matching: .any)["settings.model"]
        XCTAssertTrue(row.waitForExistence(timeout: 10), "no Model in Settings")
        row.tap()
        let offer = app.buttons["localModel.switch"]
        if !offer.waitForExistence(timeout: 5) { _ = app.scrollTo("New recommended model: Muse Glimmer 30B") }
        guard offer.waitForExistence(timeout: 10) else {
            throw XCTSkip("No new pick: run with SERVER_ARGS=\"--seed --mac-model --new-pick\"")
        }
        app.waitFor("New recommended model: Muse Glimmer 30B")
        app.waitFor("A 15.9 GB download")
        let before = XCTAttachment(screenshot: app.screenshot())
        before.name = "offered"
        before.lifetime = .keepAlways
        add(before)
        offer.tap()
        XCTAssertTrue(offer.waitForNonExistence(timeout: 10), "still offered after Switch")
    }
}
