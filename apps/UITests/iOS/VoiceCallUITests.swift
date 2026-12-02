// A voice call in the Simulator (design §16): turned on in Settings → Alpha features, a call from the chat hears
// the Mac's microphone, sends what it heard and the scripted model's "You said: …" comes back. It needs sound, so it
// runs only through apps/scripts/voice-call-test.sh, which speaks a phrase on the Mac while it runs.
import XCTest

final class VoiceCallUITests: XCTestCase {
    func testACallHearsTheMicrophoneAndSends() throws {
        guard ProcessInfo.processInfo.environment["KREWBOT_VOICE_TEST"] == "1" else {
            throw XCTSkip("Needs the Mac's microphone and speaker: run apps/scripts/voice-call-test.sh")
        }
        continueAfterFailure = false
        let app = try launchApp()
        XCTAssertTrue(app.composer.waitForExistence(timeout: 15))

        // Settings → Alpha features → Voice calls, as a person turns it on.
        app.navigationBars.buttons.element(boundBy: 0).tap()
        let gear = app.buttons["Settings, devices and workers"]
        XCTAssertTrue(gear.waitForExistence(timeout: 10))
        gear.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.5)).tap()
        app.buttons["Settings"].tap()
        let alpha = app.descendants(matching: .any)["settings.alpha"]
        if !alpha.waitForExistence(timeout: 5) { app.swipeUp() }
        alpha.tap()
        let toggle = app.switches["alpha.voiceCalls"]
        XCTAssertTrue(toggle.waitForExistence(timeout: 10))
        if toggle.value as? String != "1" { toggle.coordinate(withNormalizedOffset: CGVector(dx: 0.9, dy: 0.5)).tap() }
        XCTAssertTrue(app.switches["alpha.voiceCalls"].waitForValue("1", timeout: 10), "Voice calls didn't turn on")
        // The switch is the assistant's (settings.json): the app opens again on the main chat with it on.
        app.terminate()
        app.launch()
        XCTAssertTrue(app.composer.waitForExistence(timeout: 15))

        // The call: allow the microphone and speech recognition when asked.
        let call = app.descendants(matching: .any)["chat.call"]
        XCTAssertTrue(call.waitForExistence(timeout: 10), "no call button with Voice calls on")
        call.tap()
        let springboard = XCUIApplication(bundleIdentifier: "com.apple.springboard")
        let status = app.descendants(matching: .any)["call.status"]
        let end = Date().addingTimeInterval(60)
        var listening = false
        var started = false
        while Date() < end {
            for label in ["Allow", "OK"] where springboard.buttons[label].exists { springboard.buttons[label].tap() }
            let s = status.exists ? status.label : ""
            if s == "Listening" { listening = true }
            if listening, s == "Thinking…" || s == "Speaking" { break }
            // "Call ended" is also the idle screen's label: only an end once the call has begun.
            if !s.isEmpty, s != "Call ended" { started = true }
            if started, s == "Call ended" { break }
            Thread.sleep(forTimeInterval: 0.5)
        }
        let shot = XCTAttachment(screenshot: app.screenshot())
        shot.name = "call"
        shot.lifetime = .keepAlways
        add(shot)
        XCTAssertTrue(listening, "the call never listened: \(status.exists ? status.label : "no call screen")")
        XCTAssertTrue(["Thinking…", "Speaking"].contains(status.label), "nothing was heard and sent (\(status.label))")

        // What it heard went to the chat as a message, and the model answered it.
        XCTAssertTrue(app.element(containing: "You said:").waitForExistence(timeout: 30), "no reply in the chat")
        app.descendants(matching: .any)["call.end"].tap()
    }
}

private extension XCUIElement {
    func waitForValue(_ value: String, timeout: TimeInterval) -> Bool {
        let end = Date().addingTimeInterval(timeout)
        while Date() < end {
            if self.value as? String == value { return true }
            Thread.sleep(forTimeInterval: 0.3)
        }
        return false
    }
}
