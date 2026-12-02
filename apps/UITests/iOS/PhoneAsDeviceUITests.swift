// The iPhone app as a paired iPhone, not the host (the server's --phone): where the assistant runs, and the
// Mac going to sleep mid-reply (decisions of 2026-11-15, Q2 and sleep Q3–Q6).
import XCTest

final class PhoneAsDeviceUITests: XCTestCase {
    var app: XCUIApplication!

    override func setUpWithError() throws {
        continueAfterFailure = false
        let info = ProcessInfo.processInfo.environment["KREWBOT_UI_TEST_SERVER"] ?? ""
        guard info.contains("phoneToken") else { throw XCTSkip("Needs the test server's --phone (SERVER_ARGS=\"--seed --phone\")") }
        app = try launchApp(asPhone: true)
    }

    override func tearDown() {
        app?.terminate()
    }

    /// A screenshot now (the states here last seconds, too short to wait for the screen to settle).
    private func shot(_ name: String) {
        let a = XCTAttachment(screenshot: app.screenshot())
        a.name = name
        a.lifetime = .keepAlways
        add(a)
    }

    private func openDevices() {
        XCTAssertTrue(app.composer.waitForExistence(timeout: 15))
        app.buttons["BackButton"].firstMatch.tap()
        let gear = app.buttons["Settings, devices and workers"]
        XCTAssertTrue(gear.waitForExistence(timeout: 10))
        gear.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.5)).tap()
        app.buttons["Devices"].tap()
    }

    /// An assistant that was never reached (nothing loaded yet) and can't be: never a dead end.
    func testAnUnreachableAssistantCanAlwaysBeForgotten() throws {
        app.terminate()
        let info = ProcessInfo.processInfo.environment["KREWBOT_UI_TEST_SERVER"]!
        let gone = info.replacingOccurrences(of: #"127\.0\.0\.1:\d+"#, with: "127.0.0.1:9", options: .regularExpression)
        app = XCUIApplication()
        app.launchEnvironment["KREWBOT_UI_TEST_SERVER"] = gone
        app.launchEnvironment["KREWBOT_UI_TEST_AS_PHONE"] = "1"
        app.launch()
        XCTAssertTrue(app.buttons["Pair again"].waitForExistence(timeout: 30))
        shot("Loading, assistant unreachable")
        app.buttons["Pair again"].tap()
        XCTAssertTrue(app.buttons["Forget and pair again"].waitForExistence(timeout: 5))
        shot("Loading, pair again asks first")
    }

    func testDevicesSaysWhereTheAssistantRunsWithAWayOut() {
        openDevices()
        app.waitFor("Your assistant runs on")
        app.waitFor("Connected")
        app.waitFor("Assistant")
        XCTAssertTrue(app.buttons["Forget and pair again"].waitForExistence(timeout: 5))
        attachSettled(app, "Devices, connected")
        app.buttons["Forget and pair again"].tap()
        XCTAssertTrue(app.buttons["Forget and pair again"].firstMatch.waitForExistence(timeout: 5))
        attachSettled(app, "Devices, pair again asks first")
    }

    func testTheMacGoingToSleepIsSaidAndTheReplyCarriesOn() {
        XCTAssertTrue(app.composer.waitForExistence(timeout: 15))
        app.composer.tap()
        app.composer.typeText("sleepmac:lid closing")
        app.buttons["Send"].tap()
        app.waitFor("Your Mac is asleep", timeout: 15)
        XCTAssertTrue(app.descendants(matching: .any)["composer-mac-asleep"].waitForExistence(timeout: 5), "said in the text box")
        XCTAssertFalse(app.buttons["Just wait"].exists, "no banner: the Mac asleep isn't trouble")
        shot("Chat, Mac asleep")
        // A message sent meanwhile waits for the Mac rather than failing.
        app.composer.tap()
        app.composer.typeText("are you back?")
        app.buttons["Send"].tap()
        shot("Chat, message waiting")
        // Devices says it too, and the way back to the chat.
        app.buttons["BackButton"].firstMatch.tap()
        let gear = app.buttons["Settings, devices and workers"]
        XCTAssertTrue(gear.waitForExistence(timeout: 10))
        gear.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.5)).tap()
        app.buttons["Devices"].tap()
        app.waitFor("Asleep")
        shot("Devices, Mac asleep")
        app.buttons["BackButton"].firstMatch.tap()
        let mainChat = app.staticTexts.matching(NSPredicate(format: "label BEGINSWITH %@", "KrewBot, ")).firstMatch
        XCTAssertTrue(mainChat.waitForExistence(timeout: 10))
        mainChat.tap()
        XCTAssertTrue(app.composer.waitForExistence(timeout: 10))
        app.waitFor("Carrying on where I stopped.", timeout: 40)
        app.waitFor("You said: are you back?", timeout: 30)
        XCTAssertFalse(app.element(containing: "Your Mac is asleep").exists)
        attachSettled(app, "Chat, after wake")
    }
}
