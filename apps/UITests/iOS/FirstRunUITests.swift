// The first run on the iPhone: the assistant's name first (name D18: its generated name, Another name, Skip), then the
// AI choice (simplified 2026-11-30): the first question stays "Use free models" or "Use
// my AI subscription"; the subscription step offers Claude and ChatGPT plans as two rows that sign in at once, the API
// keys under "Other options", and no free models again. Needs a server whose setup isn't done:
//   SERVER_ARGS="--seed --first-run" apps/scripts/ui-tests.sh ios
// (skipped against the usual seeded server, which is set up).
import XCTest

final class FirstRunUITests: XCTestCase {
    var app: XCUIApplication!

    override func setUpWithError() throws {
        continueAfterFailure = false
        app = try launchApp()
        // Name D18: the first run starts with the assistant's name.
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
        XCTAssertTrue(app.staticTexts["Use free models"].waitForExistence(timeout: 10))
        // Back shows the name it now has; Skip keeps it.
        app.buttons["Back"].tap()
        XCTAssertTrue(field.waitForExistence(timeout: 5))
        XCTAssertEqual(field.value as? String, "Pixel Test")
        app.buttons["firstrun.skipName"].tap()
        XCTAssertTrue(app.staticTexts["Use free models"].waitForExistence(timeout: 10))
    }

    override func tearDown() {
        app?.terminate()
    }

    func testTheSubscriptionStepOffersTwoPlansAndHidesTheRest() {
        // Skip keeps the generated name.
        app.buttons["firstrun.skipName"].tap()
        XCTAssertTrue(app.staticTexts["Use free models"].waitForExistence(timeout: 10))
        attachSettled(app, "first-run-choose")
        app.staticTexts["Use my subscription"].tap()
        let claude = app.buttons["model.plan.claude-subscription"]
        XCTAssertTrue(claude.waitForExistence(timeout: 5))
        XCTAssertTrue(app.buttons["model.plan.chatgpt-subscription"].exists)
        // No tiles: the keys and the free models aren't on this screen.
        for hidden in ["Anthropic API", "OpenAI", "OpenRouter", "Google Gemini", "Free models (OpenCode)"] {
            XCTAssertFalse(app.buttons[hidden].exists, "\(hidden) shown before Other options")
        }
        attachSettled(app, "first-run-plans")

        // Other options: the API keys, still no free models (they're the first question's).
        app.buttons["model.otherOptions"].tap()
        XCTAssertTrue(app.buttons["Anthropic API"].waitForExistence(timeout: 5))
        XCTAssertTrue(app.buttons["Google Gemini"].exists)
        XCTAssertFalse(app.buttons["Free models (OpenCode)"].exists)
        XCTAssertFalse(app.buttons["Claude subscription"].exists)
        attachSettled(app, "first-run-others")

        // Back to the plans; a plan starts its sign-in at once (no second "Sign in with" button to find).
        app.buttons["Back to Claude or ChatGPT"].tap()
        XCTAssertTrue(claude.waitForExistence(timeout: 5))
        claude.tap()
        XCTAssertTrue(app.buttons["Choose another"].waitForExistence(timeout: 5))
        attachSettled(app, "first-run-claude")
    }
}
