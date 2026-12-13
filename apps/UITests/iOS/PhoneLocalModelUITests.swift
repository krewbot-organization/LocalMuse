// Settings → Model on the iPhone, for a Mac assistant on Run on this Mac: Recommended shows what it runs, its one
// line and the newer pick downloading in the background; Advanced shows the list, starting from Recommended's model;
// back to Recommended. Needs the server started with SERVER_ARGS="--seed --mac-model --new-pick --phone".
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

    private func shot(_ name: String) {
        let s = XCTAttachment(screenshot: app.screenshot())
        s.name = name
        s.lifetime = .keepAlways
        add(s)
    }

    /// Picking Run on this Mac from the iPhone lists only the models that fit the Mac's memory. Needs
    /// SERVER_ARGS="--seed --mac-model --mac-memory=24 --phone" TEST_RUNNER_KREWBOT_MAC_MEMORY=24.
    func testTheProviderSheetListsOnlyWhatFitsTheMac() throws {
        guard ProcessInfo.processInfo.environment["KREWBOT_MAC_MEMORY"] != nil else {
            throw XCTSkip("Run with SERVER_ARGS=\"--seed --mac-model --mac-memory=<GB> --phone\" TEST_RUNNER_KREWBOT_MAC_MEMORY=<GB>")
        }
        XCTAssertTrue(app.composer.waitForExistence(timeout: 15))
        app.phoneSettings()
        let row = app.descendants(matching: .any)["settings.model"]
        XCTAssertTrue(row.waitForExistence(timeout: 10), "no Model in Settings")
        row.tap()
        app.descendants(matching: .any)["model.change"].tap()
        app.waitFor("How KrewBot reaches a model")
        let tile = app.buttons["Run on this Mac"].firstMatch
        XCTAssertTrue(tile.waitForExistence(timeout: 5))
        tile.tap()
        XCTAssertTrue(app.descendants(matching: .any)["localModel.qwen3.5-9b"].firstMatch.waitForExistence(timeout: 5), "no model list")
        XCTAssertFalse(app.element(containing: "Too big for this Mac's memory").exists, "a model too big for the Mac isn't listed")
        shot("provider-sheet-fits")
        app.swipeUp()
        XCTAssertFalse(app.element(containing: "Too big for this Mac's memory").exists, "a model too big for the Mac isn't listed")
        shot("provider-sheet-fits-scrolled")
        app.buttons["Cancel"].tap()
    }

    func testRecommendedAndAdvanced() throws {
        XCTAssertTrue(app.composer.waitForExistence(timeout: 15))
        app.phoneSettings()
        let row = app.descendants(matching: .any)["settings.model"]
        XCTAssertTrue(row.waitForExistence(timeout: 10), "no Model in Settings")
        row.tap()
        let mode = app.segmentedControls["localModel.mode"]
        guard mode.waitForExistence(timeout: 10) else {
            throw XCTSkip("Not on Run on this Mac: run with SERVER_ARGS=\"--seed --mac-model --new-pick --phone\"")
        }
        XCTAssertTrue(mode.buttons["Recommended"].isSelected)
        app.waitFor("Using Gemma 4 26B · 64K context")
        app.waitFor("Updating to Muse Glimmer 30B · downloading")
        app.waitFor("KrewBot keeps the model up to date; it may download a new one.")
        // The newer pick: one status line (downloading, or waiting for disk room), never the chat's card.
        XCTAssertTrue(app.descendants(matching: .any)["localModel.upgrade"].waitForExistence(timeout: 10))
        XCTAssertFalse(app.buttons["localModel.switch"].exists, "Recommended offers nothing with Switch")
        XCTAssertFalse(app.descendants(matching: .any)["localModel.context"].exists, "Recommended sets the context")
        // The provider row says what the model is doing, not "Not used yet" while it's loaded.
        let status = app.descendants(matching: .any)["model.localStatus"].firstMatch
        XCTAssertTrue(status.waitForExistence(timeout: 10))
        XCTAssertEqual([status.label, status.value as? String ?? ""].first { !$0.isEmpty }, "Loaded")
        shot("recommended")

        mode.buttons["Advanced"].tap()
        let inUse = app.descendants(matching: .any)["localModel.old-pick"]
        XCTAssertTrue(inUse.waitForExistence(timeout: 10), "no list in Advanced")
        XCTAssertTrue(inUse.isSelected, "Advanced starts from Recommended's model")
        XCTAssertFalse(app.element(containing: "Too big for this Mac's memory").exists, "a model too big for this Mac isn't listed")
        XCTAssertFalse(app.descendants(matching: .any)["localModel.upgrade"].exists, "Advanced downloads nothing on its own")
        XCTAssertTrue(app.staticTexts["Context length"].waitForExistence(timeout: 5), "the context control has its title")
        shot("advanced")

        mode.buttons["Recommended"].tap()
        app.waitFor("KrewBot keeps the model up to date; it may download a new one.")
        shot("recommended-again")
    }
}
