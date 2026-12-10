// The app lock (design §17) on the iPhone: it covers every screen, also a sheet that was open (its own window, above
// the app's), and what Siri, Shortcuts or a notification hands over while it's locked ("Ask KrewBot") waits for the
// unlock, then runs. The test server's "passcodeset:" sets a passcode that locks every time the app opens;
// "passcodereset" forgets it again (the server is shared with the other tests).
import XCTest

final class PhoneAppLockUITests: XCTestCase {
    var app: XCUIApplication!

    override func setUpWithError() throws {
        continueAfterFailure = false
        app = try launchApp(asPhone: true)
    }

    override func tearDown() {
        if let app {
            let capture = XCTAttachment(screenshot: app.screenshot())
            capture.name = name
            capture.lifetime = .keepAlways
            add(capture)
            // Never leave the shared server locked: unlock if needed, then forget the passcode.
            if app.state == .runningForeground {
                if app.otherElements["app-lock"].exists { enter("2468") }
                if app.buttons["settings.close"].exists { app.buttons["settings.close"].tap() }
                if app.composer.waitForExistence(timeout: 10) { send("passcodereset") }
            }
        }
        app?.terminate()
    }

    private func send(_ text: String) {
        let field = app.composer
        XCTAssertTrue(field.waitForExistence(timeout: 15))
        field.tap()
        field.typeText(text)
        app.buttons["Send"].tap()
    }

    private func enter(_ code: String) {
        for digit in code {
            let key = lock.buttons[String(digit)].firstMatch
            XCTAssertTrue(key.waitForExistence(timeout: 10), "no \(digit) on the pad")
            key.tap()
        }
    }

    private var lock: XCUIElement { app.otherElements["app-lock"].firstMatch }

    func testLockCoversOpenSheetsAndAHandedOverAskWaitsForTheUnlock() {
        send("passcodeset:2468")
        app.waitFor("The passcode is set.", timeout: 60)
        // Set from another device: this one locks at once (it starts locked).
        XCTAssertTrue(lock.waitForExistence(timeout: 20), "no lock once a passcode is set")
        enter("2468")
        XCTAssertTrue(app.composer.waitForExistence(timeout: 15))

        // Settings open, the app in the background and back: the lock is above the sheet, which is still there after.
        app.phoneSettings()
        let done = app.buttons["settings.close"].firstMatch
        XCTAssertTrue(done.waitForExistence(timeout: 10))
        XCUIDevice.shared.press(.home)
        app.activate()
        XCTAssertTrue(lock.waitForExistence(timeout: 15), "no lock over Settings")
        XCTAssertTrue(lock.isHittable)
        XCTAssertFalse(done.isHittable, "Settings is usable above the lock")
        attachSettled(app, "lock-over-settings")
        enter("2468")
        XCTAssertTrue(done.waitForExistence(timeout: 10))
        XCTAssertTrue(done.isHittable, "Settings isn't as it was after unlocking")
        done.tap()

        // "Ask KrewBot" handed over as the app opens, locked: nothing is sent until the unlock, then it is.
        let question = "locked question \(UUID().uuidString.prefix(6))"
        app.terminate()
        app.launchEnvironment["KREWBOT_UI_TEST_ASK"] = question
        app.launch()
        XCTAssertTrue(lock.waitForExistence(timeout: 20), "no lock at launch")
        Thread.sleep(forTimeInterval: 8) // long enough for the connection and an echo, had it been sent
        XCTAssertFalse(app.element(containing: "You said: \(question)").exists, "sent behind the lock")
        attachSettled(app, "lock-holding-ask")
        enter("2468")
        app.waitFor("You said: \(question)", timeout: 60)
    }
}
