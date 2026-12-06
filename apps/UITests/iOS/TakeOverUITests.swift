// Taking over the assistant's browser from the iPhone, as a paired phone (decisions of 2026-11-15, take-over):
// the card opens the live view in control, a tap on a field brings the keyboard up without resizing the page,
// typing goes straight to the page, a chat message hands the browser back.
// Needs SERVER_ARGS="--seed --phone" and KREWBOT_SEED_BROWSER=1 (a real Chrome on this Mac).
import UIKit
import XCTest

final class TakeOverUITests: XCTestCase {
    var app: XCUIApplication!

    override func setUpWithError() throws {
        continueAfterFailure = false
        try requireSeededBrowser()
        guard (ProcessInfo.processInfo.environment["KREWBOT_UI_TEST_SERVER"] ?? "").contains("phoneToken") else {
            throw XCTSkip("Needs the test server's --phone (SERVER_ARGS=\"--seed --phone\")")
        }
        app = try launchApp(asPhone: true)
    }

    override func tearDown() {
        app?.terminate()
    }

    private func shot(_ name: String) {
        let a = XCTAttachment(screenshot: app.screenshot())
        a.name = name
        a.lifetime = .keepAlways
        add(a)
    }

    /// The same size, give or take a point (frames' sizes round differently).
    private func sameSize(_ a: CGSize, _ b: CGSize, _ message: String, line: UInt = #line) {
        XCTAssertEqual(a.width, b.width, accuracy: 1, message, line: line)
        XCTAssertEqual(a.height, b.height, accuracy: 1, message, line: line)
    }

    private func say(_ text: String) {
        app.composer.tap()
        app.composer.typeText(text)
        app.buttons["Send"].tap()
    }

    func testTakeOverTypeAndHandBackWithAMessage() {
        XCTAssertTrue(app.composer.waitForExistence(timeout: 20))
        say("showuser:Please type the message and send it.")
        app.waitFor("I need you in the browser", timeout: 20)
        shot("1 card")

        // Open: straight into the live view, in control.
        app.buttons["Open browser"].firstMatch.tap()
        let live = app.descendants(matching: .any)["browser.live"]
        XCTAssertTrue(live.waitForExistence(timeout: 20))
        XCTAssertTrue(app.buttons["browser.handBack"].waitForExistence(timeout: 10), "opened in control")
        attachSettled(app, "2 in control")
        let size = live.frame.size

        // A tap on the page's box: the keyboard comes up, the page keeps its size, Hand back stays in reach.
        live.tap()
        XCTAssertTrue(app.keyboards.firstMatch.waitForExistence(timeout: 10), "the keyboard comes up on a field")
        Thread.sleep(forTimeInterval: 0.6)
        shot("4 keyboard up")
        sameSize(live.frame.size, size, "the keyboard doesn't resize the page")
        XCTAssertTrue(app.buttons["browser.handBack"].isHittable, "Hand back above the keyboard")
        app.typeText("typed on a phone")
        app.waitFor("typed on a phone", timeout: 15)
        shot("5 typed")

        // A tap outside any field (the heading): the keyboard goes down.
        live.coordinate(withNormalizedOffset: CGVector(dx: 0.1, dy: 0.05)).tap()
        let gone = expectation(for: NSPredicate(format: "exists == false"), evaluatedWith: app.keyboards.firstMatch)
        wait(for: [gone], timeout: 10)

        // Leave the live view (a sheet over the chat) still in control: the live card says it's the user's, with the
        // page's title, and the card asking for the user says so too.
        app.buttons["Done"].firstMatch.tap()
        // (The title has what earlier tests left in the box too.)
        XCTAssertTrue(app.buttons.matching(NSPredicate(format: "identifier == 'browser.open' AND label CONTAINS 'Yours now' AND label CONTAINS 'typed on a phone'")).firstMatch.waitForExistence(timeout: 15), "the live card doesn't say it's yours")
        shot("6 live card, yours")
        app.waitFor("The browser is yours", timeout: 15)
        XCTAssertTrue(app.buttons["Hand back"].firstMatch.exists)
        shot("7 card, yours")

        // A chat message hands it back.
        say("done, go on")
        app.waitFor("You said: done, go on", timeout: 20)
        app.waitFor("You handed the browser back", timeout: 10)
        XCTAssertFalse(app.element(containing: "The browser is yours").exists)
        shot("8 handed back by a message")

        // From the live card: watching, then taking over and handing back never resize the page.
        // Its title follows the page's, which follows the box. (The keyboard from the message is still up, over the
        // card's lower half: its top is tapped, as a finger would.)
        let card = app.buttons["browser.open"].firstMatch
        XCTAssertTrue(card.waitForExistence(timeout: 10))
        card.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.15)).tap()
        XCTAssertTrue(app.buttons["browser.takeOver"].waitForExistence(timeout: 15))
        attachSettled(app, "9 watching")
        sameSize(live.frame.size, size, "watching: the same size as in control")
        app.buttons["browser.takeOver"].tap()
        XCTAssertTrue(app.buttons["browser.handBack"].waitForExistence(timeout: 10))
        sameSize(live.frame.size, size, "taking over doesn't resize the page")
        app.buttons["browser.handBack"].tap()
        XCTAssertTrue(app.buttons["browser.takeOver"].waitForExistence(timeout: 10))
        sameSize(live.frame.size, size, "handing back doesn't resize the page")
    }

    /// The iPhone's edit menu, as in Safari (decisions of 2026-11-16, copy and paste): a tap on the cursor in a
    /// field offers Paste and pastes the iPhone's clipboard; a long press on a word selects it and offers Copy,
    /// which puts it on the iPhone's clipboard (pasted back to check, so the test never reads the clipboard).
    func testCopyAndPasteWithTheEditMenu() {
        UIPasteboard.general.string = "pasted on iPhone"
        XCTAssertTrue(app.composer.waitForExistence(timeout: 20))
        say("showuser:Please copy the code.")
        app.waitFor("I need you in the browser", timeout: 20)
        app.buttons["Open browser"].firstMatch.tap()
        let live = app.descendants(matching: .any)["browser.live"]
        XCTAssertTrue(app.buttons["browser.handBack"].waitForExistence(timeout: 20), "opened in control")
        let box = live.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.5))

        // A tap in the box brings the keyboard up; a second tap on the cursor shows Paste.
        box.tap()
        XCTAssertTrue(app.keyboards.firstMatch.waitForExistence(timeout: 10))
        Thread.sleep(forTimeInterval: 0.6)
        box.tap()
        XCTAssertTrue(menuItem("Paste").waitForExistence(timeout: 10), "a tap on the cursor offers Paste")
        shot("paste menu")
        menuItem("Paste").tap()
        app.waitFor("pasted on iPhone", timeout: 15)

        // A long press on "Copyme" selects the word and offers Copy.
        live.coordinate(withNormalizedOffset: CGVector(dx: 0.09, dy: 0.17)).press(forDuration: 1.0)
        XCTAssertTrue(menuItem("Copy").waitForExistence(timeout: 10), "a long press on a word offers Copy")
        shot("copy menu")
        menuItem("Copy").tap()

        // Pasted back at the end of the box's text: the word came to the iPhone's clipboard.
        box.tap()
        XCTAssertTrue(app.keyboards.firstMatch.waitForExistence(timeout: 10))
        Thread.sleep(forTimeInterval: 0.6)
        box.tap()
        XCTAssertTrue(menuItem("Paste").waitForExistence(timeout: 10))
        menuItem("Paste").tap()
        app.waitFor("pasted on iPhoneCopyme", timeout: 15)
        shot("copied and pasted back")
        app.buttons["browser.handBack"].tap()
    }

    /// An item of the iOS edit menu (a menu item, or a button in newer menus).
    private func menuItem(_ name: String) -> XCUIElement {
        let kinds = [XCUIElement.ElementType.menuItem, .button].map { NSNumber(value: $0.rawValue) }
        return app.descendants(matching: .any).matching(NSPredicate(format: "label == %@ AND elementType IN %@", name, kinds)).firstMatch
    }

    /// The "needs you in the browser" notification opens the live view, the user in control.
    func testTheNotificationOpensTheBrowserInControl() throws {
        XCTAssertTrue(app.composer.waitForExistence(timeout: 20))
        say("showuser:Please solve the check.")
        let springboard = XCUIApplication(bundleIdentifier: "com.apple.springboard")
        let allow = springboard.buttons["Allow"]
        if allow.waitForExistence(timeout: 3) {
            allow.tap()
            say("showuser:Please solve the check.")
        }
        let banner = springboard.descendants(matching: .any).matching(NSPredicate(format: "label CONTAINS 'Please solve the check'")).firstMatch
        guard banner.waitForExistence(timeout: 15) else { throw XCTSkip("No notification banner (notifications off in this Simulator)") }
        shot("banner")
        banner.tap()
        XCTAssertTrue(app.buttons["browser.handBack"].waitForExistence(timeout: 15), "opened in control")
        attachSettled(app, "opened from the notification")
        app.buttons["browser.handBack"].tap()
    }
}
