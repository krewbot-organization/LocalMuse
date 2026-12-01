// The first run's AI choice on the iPhone (simplified 2026-11-30): the first question stays "Use free models" or "Use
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
        guard app.staticTexts["Use free models"].waitForExistence(timeout: 20) else {
            throw XCTSkip("The server is set up: run with SERVER_ARGS=\"--seed --first-run\"")
        }
    }

    override func tearDown() {
        app?.terminate()
    }

    func testTheSubscriptionStepOffersTwoPlansAndHidesTheRest() {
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
