// The app lock (design §17) on the Mac: Quick Ask asks for the passcode first while the app is locked, and unlocking
// there unlocks the app. The test server's "passcodeset:" sets a passcode; "passcodereset" forgets it again (the
// server is shared with the other tests).
import XCTest

final class MacAppLockUITests: XCTestCase {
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
            // Never leave the shared server locked: unlock if needed, then forget the passcode.
            if app.state == .runningForeground {
                if lockField.exists { lockField.click(); lockField.typeText("2468") }
                if app.composer.waitForExistence(timeout: 10) { send("passcodereset") }
            }
        }
        app?.terminate()
    }

    private var lockField: XCUIElement { app.descendants(matching: .any)["app-lock"].secureTextFields.firstMatch }

    private var question: XCUIElement { app.descendants(matching: .any).matching(NSPredicate(format: "label == 'Quick Ask'")).firstMatch }

    private func send(_ text: String) {
        let field = app.composer
        XCTAssertTrue(field.waitForExistence(timeout: 20))
        Thread.sleep(forTimeInterval: 2) // the window settles once connected (the field is drawn again)
        XCTAssertTrue(field.waitForExistence(timeout: 10))
        field.click()
        field.typeText(text + "\r")
    }

    func testQuickAskAsksForThePasscodeAndUnlocksTheApp() {
        send("passcodeset:2468")
        app.waitFor("The passcode is set.", timeout: 60)
        let locks = app.descendants(matching: .any).matching(identifier: "app-lock")
        XCTAssertTrue(locks.firstMatch.waitForExistence(timeout: 20), "no lock once a passcode is set")

        // Quick Ask from the menu bar: the passcode, not the question field.
        app.statusItems.firstMatch.click()
        let item = app.menuItems.matching(NSPredicate(format: "title BEGINSWITH 'Quick Ask ('")).firstMatch
        XCTAssertTrue(item.waitForExistence(timeout: 10), "no Quick Ask in the menu bar")
        item.click()
        let deadline = Date().addingTimeInterval(10)
        while locks.count < 2, Date() < deadline { RunLoop.current.run(until: Date().addingTimeInterval(0.2)) }
        XCTAssertEqual(locks.count, 2, "Quick Ask isn't behind the lock")
        XCTAssertFalse(question.exists, "the question field shows while locked")
        let capture = XCTAttachment(screenshot: locks.element(boundBy: 1).screenshot())
        capture.name = "quick-ask-locked"
        capture.lifetime = .keepAlways
        add(capture)

        // The panel's passcode unlocks both.
        Thread.sleep(forTimeInterval: 1) // the pad takes focus once it's on screen
        app.typeText("2468")
        XCTAssertTrue(question.waitForExistence(timeout: 15), "Quick Ask didn't open after the passcode")
        XCTAssertEqual(locks.count, 0, "the app is still locked after Quick Ask's passcode")
        let unlocked = XCTAttachment(screenshot: question.screenshot())
        unlocked.name = "quick-ask-unlocked"
        unlocked.lifetime = .keepAlways
        add(unlocked)
        app.typeKey(.escape, modifierFlags: [])
    }
}
