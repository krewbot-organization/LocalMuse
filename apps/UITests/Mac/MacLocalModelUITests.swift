// Run on this Mac where the Mac can run it (the test server's --mac-model): the first run's card and Settings →
// Model's Change… with the choice offered. Needs:
//   SERVER_ARGS="--seed --first-run --mac-model" apps/scripts/ui-tests.sh mac   (the first run)
//   SERVER_ARGS="--seed --mac-model" apps/scripts/ui-tests.sh mac               (Settings)
//   SERVER_ARGS="--seed --mac-model --new-pick" apps/scripts/ui-tests.sh mac    (Recommended and Advanced)
//   SERVER_ARGS="--seed --mac-model --mac-memory=16" TEST_RUNNER_KREWBOT_MAC_MEMORY=16 apps/scripts/ui-tests.sh mac
//   (and 24): the provider sheet by the Mac's memory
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
        // With --new-pick this Mac's model is already in use, so Recommended / Advanced shows before and after.
        let onThisMac = app.descendants(matching: .any)["localModel.mode"].waitForExistence(timeout: 3)
        app.buttons["model.change"].click()
        app.waitFor("How KrewBot reaches a model")
        let tile = app.buttons["Run on this Mac"].firstMatch
        XCTAssertTrue(tile.waitForExistence(timeout: 5))
        tile.click()
        app.waitFor("Private and free: the model runs on this Mac.")
        app.buttons["Cancel"].click()
        // Cancelled: the provider in use is unchanged, so Recommended / Advanced shows only if it already did.
        XCTAssertEqual(app.descendants(matching: .any)["localModel.mode"].exists, onThisMac)
    }

    /// Run on this Mac by the Mac's memory, with no alpha: 16 GB is greyed with why (it needs 18 GB); 24 GB is
    /// offered, Qwen 3.5 9B marked Recommended.
    func testTheProviderSheetByTheMacsMemory() throws {
        guard let gb = ProcessInfo.processInfo.environment["KREWBOT_MAC_MEMORY"].flatMap(Int.init) else {
            throw XCTSkip("Run with SERVER_ARGS=\"--seed --mac-model --mac-memory=<GB>\" TEST_RUNNER_KREWBOT_MAC_MEMORY=<GB>")
        }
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
        if gb <= 16 {
            XCTAssertFalse(tile.isEnabled, "a \(gb) GB Mac can't pick it")
            app.waitFor("This Mac needs at least 18 GB of memory to run a model on it.")
        } else {
            XCTAssertTrue(tile.isEnabled, "a \(gb) GB Mac can pick it, no alpha")
            tile.click()
            let qwen = app.descendants(matching: .any)["localModel.qwen3.5-9b"].firstMatch
            XCTAssertTrue(qwen.waitForExistence(timeout: 5))
            let badge = qwen.descendants(matching: .any).matching(NSPredicate(format: "label CONTAINS 'Recommended' OR value CONTAINS 'Recommended'"))
            XCTAssertGreaterThan(badge.count, 0, "Qwen 3.5 9B is this Mac's Recommended")
            XCTAssertFalse(app.element(containing: "Too big for this Mac's memory").exists, "a model too big for this Mac isn't listed")
        }
        let shot = XCTAttachment(screenshot: app.windows.firstMatch.screenshot())
        shot.name = "provider-sheet-\(gb)gb"
        shot.lifetime = .keepAlways
        add(shot)
        app.buttons["Cancel"].click()
    }

    /// Run on this Mac, Recommended: what it runs, its one line and the newer pick downloading in the background;
    /// Advanced shows the list from Recommended's model; back to Recommended.
    func testRecommendedAndAdvanced() throws {
        let rail = app.buttons["rail.settings"].firstMatch
        XCTAssertTrue(rail.waitForExistence(timeout: 20))
        rail.click()
        let row = app.descendants(matching: .any)["settings.model"]
        XCTAssertTrue(row.waitForExistence(timeout: 10))
        row.click()
        let mode = app.descendants(matching: .any)["localModel.mode"].firstMatch
        guard mode.waitForExistence(timeout: 10) else {
            throw XCTSkip("Not on Run on this Mac: run with SERVER_ARGS=\"--seed --mac-model --new-pick\"")
        }
        app.waitFor("Using Gemma 4 26B · 64K context")
        app.waitFor("Updating to Muse Glimmer 30B · downloading")
        app.waitFor("KrewBot keeps the model up to date; it may download a new one.")
        XCTAssertTrue(app.descendants(matching: .any)["localModel.upgrade"].waitForExistence(timeout: 10))
        XCTAssertFalse(app.buttons["localModel.switch"].exists, "Recommended offers nothing with Switch")
        // The provider row says what the model is doing, not "Not used yet" while it's loaded.
        let status = app.descendants(matching: .any)["model.localStatus"].firstMatch
        XCTAssertTrue(status.waitForExistence(timeout: 10))
        XCTAssertEqual([status.label, status.value as? String ?? ""].first { !$0.isEmpty }, "Loaded")
        shot("recommended")

        mode.radioButtons["Advanced"].firstMatch.click()
        XCTAssertTrue(app.descendants(matching: .any)["localModel.old-pick"].waitForExistence(timeout: 10), "no list in Advanced")
        XCTAssertFalse(app.element(containing: "Too big for this Mac's memory").exists, "a model too big for this Mac isn't listed")
        XCTAssertFalse(app.descendants(matching: .any)["localModel.upgrade"].exists)
        shot("advanced")

        mode.radioButtons["Recommended"].firstMatch.click()
        app.waitFor("KrewBot keeps the model up to date; it may download a new one.")
        shot("recommended-again")
    }

    private func shot(_ name: String) {
        let s = XCTAttachment(screenshot: app.windows.firstMatch.screenshot())
        s.name = name
        s.lifetime = .keepAlways
        add(s)
    }
}
