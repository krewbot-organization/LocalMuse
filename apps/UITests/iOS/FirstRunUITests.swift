// The first run on the iPhone: the assistant's name first (its generated name, Another name, Skip), then the
// AI choice as one list: Claude and ChatGPT plans that sign in at once in their row, a Gemini key, the free models
// (and this Mac where it can run), the other keys under More options. Needs a server whose setup isn't done:
//   SERVER_ARGS="--seed --first-run" apps/scripts/ui-tests.sh ios
// (skipped against the usual seeded server, which is set up).
import XCTest

final class FirstRunUITests: XCTestCase {
    var app: XCUIApplication!

    override func setUpWithError() throws {
        continueAfterFailure = false
        app = try launchApp()
        // The first run starts with the assistant's name.
        guard app.textFields["firstrun.name"].waitForExistence(timeout: 20) else {
            throw XCTSkip("The server is set up: run with SERVER_ARGS=\"--seed --first-run\"")
        }
    }

    func testTheFirstRunStartsWithTheGeneratedNameToKeepChangeOrDrawAgain() {
        let field = app.textFields["firstrun.name"]
        let generated = field.value as? String ?? ""
        XCTAssertFalse(generated.isEmpty)
        XCTAssertNotEqual(generated, "KrewBot")
        attachSettled(app, "first-run-name")
        // Another name: a different one, in the field.
        app.buttons["firstrun.anotherName"].tap()
        let drawn = NSPredicate { _, _ in (field.value as? String ?? generated) != generated }
        XCTAssertEqual(XCTWaiter().wait(for: [expectation(for: drawn, evaluatedWith: nil)], timeout: 10), .completed, "no new name")
        // Typed: Continue saves it, and the AI choice follows.
        field.doubleTap() // a generated name is one word: selected, then replaced
        field.typeText("Pixel Test")
        app.buttons["firstrun.keepName"].tap()
        XCTAssertTrue(app.buttons["firstrun.opencode-free"].waitForExistence(timeout: 10))
        // Back shows the name it now has; Skip keeps it.
        app.buttons["Back"].tap()
        XCTAssertTrue(field.waitForExistence(timeout: 5))
        XCTAssertEqual(field.value as? String, "Pixel Test")
        app.buttons["firstrun.skipName"].tap()
        XCTAssertTrue(app.buttons["firstrun.opencode-free"].waitForExistence(timeout: 10))
    }

    override func tearDown() {
        app?.terminate()
    }

    func testTheListOffersThePlansAndTheRestUnderMoreOptions() {
        // Skip keeps the generated name.
        app.buttons["firstrun.skipName"].tap()
        let claude = app.buttons["firstrun.provider.claude-subscription"]
        XCTAssertTrue(claude.waitForExistence(timeout: 10))
        XCTAssertTrue(app.buttons["firstrun.provider.chatgpt-subscription"].exists)
        XCTAssertTrue(app.buttons["firstrun.provider.google"].exists)
        XCTAssertTrue(app.buttons["firstrun.opencode-free"].exists)
        // Nothing picked yet: Continue waits.
        XCTAssertFalse(app.buttons["firstrun.continue"].isEnabled)
        // The other keys aren't in the list.
        for hidden in ["anthropic", "openai", "openrouter"] {
            XCTAssertFalse(app.buttons["firstrun.provider.\(hidden)"].exists, "\(hidden) shown before More options")
        }
        attachSettled(app, "first-run-choose")

        // More options: the other keys, found by name; picked, it joins the list with its key field.
        app.buttons["firstrun.moreOptions"].tap()
        let search = app.textFields["firstrun.moreOptions.search"]
        XCTAssertTrue(search.waitForExistence(timeout: 5))
        XCTAssertTrue(app.buttons["firstrun.provider.anthropic"].exists)
        search.tap()
        search.typeText("router")
        XCTAssertFalse(app.buttons["firstrun.provider.anthropic"].waitForExistence(timeout: 1))
        attachSettled(app, "first-run-more-options")
        app.buttons["firstrun.provider.openrouter"].tap()
        XCTAssertTrue(app.secureTextFields["Paste an API key"].waitForExistence(timeout: 5))
        attachSettled(app, "first-run-openrouter")

        // The free models: picked, Continue finishes (the share box under the list is read then).
        app.buttons["firstrun.opencode-free"].tap()
        XCTAssertTrue(app.buttons["firstrun.continue"].isEnabled)

        // A plan opens its sign-in in its row, started at once (no second "Sign in with" button to find). The seeded
        // server already holds the Claude plan: Connected, and Reconnect signs in again.
        let reconnect = app.buttons["firstrun.reconnect.claude-subscription"]
        if reconnect.exists {
            claude.tap()
            XCTAssertTrue(app.buttons["firstrun.continue"].isEnabled, "a plan KrewBot holds is a choice as it is")
            reconnect.tap()
        } else {
            claude.tap()
        }
        let paste = app.buttons.matching(NSPredicate(format: "label BEGINSWITH 'Or paste a token'")).firstMatch
        XCTAssertTrue(paste.waitForExistence(timeout: 5))
        attachSettled(app, "first-run-claude")
    }
}
