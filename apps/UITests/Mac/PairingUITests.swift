// Devices → Add device on the Mac (decisions of 2026-11-21): no pairing code that works on the home network only.
// The code waits for the Mac's own relay join; Cancel always gets out; a join that couldn't reach the relay offers
// Try again and other refusals don't; there's no email join any more (the cloud's D154, D155); a banned Mac gets its
// notice; a server moved off the Mac that joined shows its code. The test server's
// "relaystate:" (server/test/support/serve-for-clients.ts) makes relay.status report each state and
// pairing.create refuse as with no route, going back after <s> seconds to the real status (where the server
// makes the code), so no test leaves a state behind.
import XCTest

final class PairingUITests: XCTestCase {
    var app: XCUIApplication!

    /// Off for now (owner, 2026-12-03): each sets the relay's state through the chat, and since the Muse layout
    /// (#77) a click on the Mac's message box doesn't give it the keyboard. To fix, then take this out.
    override func setUpWithError() throws {
        try XCTSkipIf(true, "Off for now: the Mac's message box doesn't take the keyboard on a click")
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

    private let code = "Scan with the KrewBot app on your iPhone"

    /// Sets what relay.status reports, through the chat (the test server's scripted model).
    private func relayState(_ state: String) {
        let field = app.composer
        XCTAssertTrue(field.waitForExistence(timeout: 20), "no composer")
        field.click()
        field.typeText("relaystate:\(state)\r")
        app.waitFor("Relay state: \(state.split(separator: ":")[0]).", timeout: 30)
    }

    /// Settings → Devices (owner, 2026-12-02), then Add device.
    private func addDevice() {
        let settings = app.buttons["rail.settings"].firstMatch
        XCTAssertTrue(settings.waitForExistence(timeout: 15), "no Settings")
        settings.click()
        let devices = app.descendants(matching: .any)["settings.devices"].firstMatch
        XCTAssertTrue(devices.waitForExistence(timeout: 15), "no Devices in Settings")
        devices.click()
        let add = app.buttons["Add device"].firstMatch
        XCTAssertTrue(add.waitForExistence(timeout: 15), "no Add device")
        add.click()
    }

    /// Stays absent for the whole time (a code must never appear during it).
    private func neverAppears(_ text: String, for seconds: TimeInterval, file: StaticString = #filePath, line: UInt = #line) {
        XCTAssertFalse(app.element(containing: text).waitForExistence(timeout: seconds), "\"\(text)\" appeared", file: file, line: line)
    }

    func testTheCodeWaitsForTheMacToJoinThenAppears() {
        relayState("joining:12")
        addDevice()
        app.waitFor("Setting up…")
        XCTAssertFalse(app.buttons["Show the code now"].exists, "a way to a home-only code is still offered")
        neverAppears(code, for: 4)
        app.waitFor(code, timeout: 40)
        attachSettled(app.windows.firstMatch, "Mac, code after the join")
    }

    func testCancelGetsOutOfTheWait() {
        relayState("joining:60")
        addDevice()
        app.waitFor("Setting up…")
        app.buttons["Cancel"].firstMatch.click()
        XCTAssertTrue(app.buttons["Add device"].firstMatch.waitForExistence(timeout: 10), "Cancel didn't get back to Add device")
        app.waitUntilGone("Setting up…")
    }

    func testAFailedJoinOffersTryAgainButNoCodeOrEmail() {
        relayState("failed:30")
        addDevice()
        app.waitFor("To add a device")
        let tryAgain = app.buttons["relay.tryAgain"].firstMatch
        XCTAssertTrue(tryAgain.waitForExistence(timeout: 5), "no Try again")
        XCTAssertFalse(app.textFields["relay.email"].exists, "the email join is gone (D155)")
        neverAppears(code, for: 3)
        attachSettled(app.windows.firstMatch, "Mac, join failed")
        // This build can't get a DeviceCheck token: Try again says why, and the step stays.
        tryAgain.click()
        XCTAssertTrue(app.descendants(matching: .any)["relay.error"].firstMatch.waitForExistence(timeout: 15), "Try again said nothing")
        XCTAssertTrue(tryAgain.exists, "the step went away")
        app.buttons["Cancel"].firstMatch.click()
        XCTAssertTrue(app.buttons["Add device"].firstMatch.waitForExistence(timeout: 10))
    }

    func testAddDeviceTriesTheJoinAtOnceAfterItCouldntReachTheRelay() {
        // The last try couldn't reach the relay (offline): Add device tries now instead of waiting an hour.
        relayState("failed:40")
        addDevice()
        app.waitFor("Setting up…")
        app.waitFor("To add a device", timeout: 20) // that try failed too (no relay here): the step
        neverAppears(code, for: 2)
        app.buttons["Cancel"].firstMatch.click()
        XCTAssertTrue(app.buttons["Add device"].firstMatch.waitForExistence(timeout: 10))
    }

    func testARefusedTokenOffersNoTryAgain() {
        relayState("refused:30")
        addDevice()
        app.waitFor("To add a device")
        XCTAssertTrue(app.buttons["relay.showCode"].firstMatch.waitForExistence(timeout: 5), "no tailnet way")
        XCTAssertFalse(app.buttons["relay.tryAgain"].exists, "Try again offered where it can't help")
        XCTAssertFalse(app.textFields["relay.email"].exists, "the email join is gone (D155)")
        neverAppears(code, for: 3)
        app.buttons["Cancel"].firstMatch.click()
        XCTAssertTrue(app.buttons["Add device"].firstMatch.waitForExistence(timeout: 10))
    }

    func testASelfBuiltAppRefusedACodeKeepsItsStep() {
        relayState("refused:40")
        addDevice()
        let show = app.buttons["relay.showCode"].firstMatch
        XCTAssertTrue(show.waitForExistence(timeout: 10), "no Show the pairing code")
        show.click()
        // No tailnet: the server says why, and the step (its Tailscale card) stays.
        app.waitFor("a test's state", timeout: 15)
        XCTAssertTrue(show.exists, "the step went away")
        neverAppears(code, for: 2)
        app.buttons["Cancel"].firstMatch.click()
        XCTAssertTrue(app.buttons["Add device"].firstMatch.waitForExistence(timeout: 10))
        app.waitUntilGone("a test's state")
    }

    func testAServerMovedOffTheMacThatJoinedShowsItsCode() {
        relayState("moved:30")
        addDevice()
        app.waitFor(code, timeout: 20)
        XCTAssertFalse(app.textFields["relay.email"].exists, "asked for an email the server doesn't need")
    }

    func testABannedMacGetsItsNoticeAndNoCode() {
        relayState("banned:30")
        addDevice()
        app.waitFor("send this ID")
        XCTAssertFalse(app.buttons["Try again"].exists, "Try again offered to a banned Mac")
        neverAppears(code, for: 3)
        app.buttons["Cancel"].firstMatch.click()
        XCTAssertTrue(app.buttons["Add device"].firstMatch.waitForExistence(timeout: 10))
    }
}
