// The iPhone app as a paired iPhone, not the host (the server's --phone): where the assistant runs, and the
// Mac going to sleep mid-reply (decisions of 2026-11-15).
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

    func testBackgroundReply() {
        let field = app.composer
        XCTAssertTrue(field.waitForExistence(timeout: 20))
        field.tap()
        field.typeText("background-reply-test")
        app.buttons["Send"].tap()
        sleep(3)
        attachSettled(app, "streaming", timeout: 1)
        XCUIDevice.shared.press(.home)
        XCTAssertTrue(app.wait(for: .runningBackground, timeout: 5) || app.state == .runningBackgroundSuspended)
        let springboard = XCUIApplication(bundleIdentifier: "com.apple.springboard")
        let top = springboard.coordinate(withNormalizedOffset: CGVector(dx: 0.2, dy: 0.001))
        top.press(forDuration: 0.1, thenDragTo: springboard.coordinate(withNormalizedOffset: CGVector(dx: 0.2, dy: 0.8)))
        sleep(2)
        let screen = XCTAttachment(screenshot: XCUIScreen.main.screenshot())
        screen.name = "lock-screen"
        screen.lifetime = .keepAlways
        add(screen)
        XCUIDevice.shared.press(.home)
        sleep(12)
        app.activate()
        app.waitFor("The report is ready. I checked every entry and found three matching items.", timeout: 15)
        attachSettled(app, "caught-up")
    }

    /// Run on both Duo displays. The regular layout can open with its sidebar covering the chat.
    func testChatHeaderOpensAssistantPanel() {
        XCTAssertTrue(app.composer.waitForExistence(timeout: 20))
        let hide = app.buttons["Hide Sidebar"].firstMatch
        if hide.exists && hide.isHittable { hide.tap() }
        shot("chat-header")
        app.phonePanel("schedules")
        shot("assistant-panel")
        app.phoneClosePanel()
        XCTAssertTrue(app.buttons["chat.header"].waitForExistence(timeout: 5))
    }

    /// A screenshot now (the states here last seconds, too short to wait for the screen to settle).
    private func shot(_ name: String) {
        let a = XCTAttachment(screenshot: app.screenshot())
        a.name = name
        a.lifetime = .keepAlways
        add(a)
    }

    func testSwitchFromSettingsAndReturnToSingleAssistant() throws {
        guard let extra = ProcessInfo.processInfo.environment["KREWBOT_UI_TEST_EXTRA_SERVERS"] else {
            throw XCTSkip("Needs a second --phone test server")
        }
        app.terminate()
        app.launchEnvironment["KREWBOT_UI_TEST_EXTRA_SERVERS"] = extra
        app.launch()
        XCTAssertTrue(app.composer.waitForExistence(timeout: 20))
        app.phoneSettings()
        let switcher = app.buttons["settings.assistant"]
        XCTAssertTrue(switcher.waitForExistence(timeout: 10))
        let original = switcher.label
        switcher.tap()
        let other = app.buttons["assistant.other"].firstMatch
        XCTAssertTrue(other.waitForExistence(timeout: 5))
        attachSettled(app, "Two assistants")
        other.tap()
        XCTAssertTrue(app.buttons["settings.close"].waitForExistence(timeout: 20))
        XCTAssertTrue(switcher.waitForExistence(timeout: 10))
        XCTAssertNotEqual(switcher.label, original)
        attachSettled(app, "Settings after switching")
        let forget = app.buttons["settings.forget"]
        if !forget.isHittable { app.swipeUp() }
        forget.tap()
        let confirm = app.buttons.matching(NSPredicate(format: "label == 'Forget this assistant' AND identifier != 'settings.forget'")).firstMatch
        XCTAssertTrue(confirm.waitForExistence(timeout: 5))
        confirm.tap()
        XCTAssertTrue(app.composer.waitForExistence(timeout: 15))
        app.phoneDrawer()
        XCTAssertTrue(app.buttons["drawer.addAssistant"].waitForExistence(timeout: 5))
    }

    func testAddUsesPairingAndCancelKeepsExistingAssistant() {
        XCTAssertTrue(app.composer.waitForExistence(timeout: 15))
        app.phoneDrawer()
        attachSettled(app, "Drawer with one assistant")
        app.buttons["drawer.addAssistant"].tap()
        let own = app.buttons["addAssistant.connect"]
        XCTAssertTrue(own.waitForExistence(timeout: 5))
        attachSettled(app, "Add an assistant")
        own.tap()
        XCTAssertTrue(app.buttons["Scan QR code"].waitForExistence(timeout: 5))
        XCTAssertTrue(app.buttons["Connect"].waitForExistence(timeout: 5))
        attachSettled(app, "Pairing without a camera")
        let field = app.descendants(matching: .any)
            .matching(NSPredicate(format: "placeholderValue BEGINSWITH 'krewbot'")).firstMatch
        field.tap()
        field.typeText("broken")
        let connect = app.buttons["Connect"]
        if !connect.isHittable { app.swipeUp() }
        connect.tap()
        let error = app.staticTexts["That isn't a KrewBot code."]
        XCTAssertTrue(error.waitForExistence(timeout: 5))
        XCTAssertTrue(error.isHittable)
        shot("Invalid pairing link")
        app.buttons["Cancel"].tap()
        XCTAssertTrue(app.buttons["drawer.addAssistant"].waitForExistence(timeout: 5))
    }

    private func openDevices() {
        XCTAssertTrue(app.composer.waitForExistence(timeout: 15))
        // Settings → Devices (owner, 2026-12-02).
        app.phoneSettings()
        let devices = app.descendants(matching: .any)["settings.devices"]
        XCTAssertTrue(devices.waitForExistence(timeout: 10), "no Devices in Settings")
        attachSettled(app, "Assistant settings")
        devices.tap()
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

    func testDevicesRecapsClientsAndOffersInvitation() {
        openDevices()
        let copy = app.buttons["devices.copy"]
        XCTAssertTrue(copy.waitForExistence(timeout: 8))
        XCTAssertFalse(app.buttons["Scan QR code"].exists)
        XCTAssertFalse(app.buttons["Forget and pair again"].exists)
        XCTAssertFalse(app.buttons["Remove UI test iPhone"].exists)
        XCTAssertFalse(app.staticTexts["This Mac"].exists)
        attachSettled(app, "Devices, connected")
        copy.tap()
        XCTAssertTrue(app.buttons["Copy link"].waitForExistence(timeout: 5))
        attachSettled(app, "Confirm invite")
        app.buttons["Copy link"].tap()
        XCTAssertTrue(app.buttons["Link copied"].waitForExistence(timeout: 8))
        shot("Copied single-use invitation")
    }

    /// A message to paste, in a quote, has its own Copy button on the iPhone, always shown; it says Copied.
    func testAQuotedDraftHasItsOwnCopy() {
        XCTAssertTrue(app.composer.waitForExistence(timeout: 15))
        send("quotedraft:")
        app.waitFor("Hi Ahmed, thanks for the offer.", timeout: 60)
        let copy = app.buttons["Copy quote"].firstMatch
        XCTAssertTrue(copy.waitForExistence(timeout: 5), "no Copy on the quote")
        attachSettled(app, "iPhone, a quoted draft with its Copy")
        copy.tap()
        XCTAssertTrue(app.buttons["Copied"].firstMatch.waitForExistence(timeout: 2), "no Copied after the tap")
        attachSettled(app, "iPhone, the quote copied")
    }

    /// Add device on the iPhone shows a code for the other device to scan, worded for it, not for this iPhone.
    func testAddDeviceOnThePhoneShowsACodeForTheOtherDevice() {
        openDevices()
        let add = app.buttons["Add device"]
        XCTAssertTrue(add.waitForExistence(timeout: 10))
        add.tap()
        app.waitFor("Scan with the KrewBot app on the other iPhone or iPad.")
        XCTAssertFalse(app.staticTexts["Scan with the KrewBot app on your iPhone."].exists)
        attachSettled(app, "Devices, Add device on the iPhone")
    }

    private func send(_ text: String) {
        app.composer.tap()
        app.composer.typeText(text)
        app.buttons["Send"].tap()
    }

    /// Start fresh: a long press on the main chat in the drawer, one confirmation, a divider; the assistant no longer
    /// knows what was said above it, which stays on screen (the test server's "recall:" says what the model was sent).
    func testStartFreshFromTheMainChat() {
        XCTAssertTrue(app.composer.waitForExistence(timeout: 15))
        send("my locker word is pumpkin")
        app.waitFor("You said: my locker word is pumpkin", timeout: 60)
        send("recall:pumpkin")
        app.waitFor("I remember pumpkin.", timeout: 60)
        attachSettled(app, "iphone-1-before")

        app.phoneDrawer()
        let main = app.buttons["drawer.main chat"]
        XCTAssertTrue(main.waitForExistence(timeout: 5), "no Main chat in the drawer")
        main.press(forDuration: 1.2)
        let start = app.buttons["Start fresh…"]
        XCTAssertTrue(start.waitForExistence(timeout: 5), "no Start fresh in the main chat's menu")
        attachSettled(app, "iphone-2-menu")
        start.tap()
        let confirm = app.buttons["Start fresh"]
        XCTAssertTrue(confirm.waitForExistence(timeout: 5), "no confirmation")
        app.waitFor("The assistant won't keep this chat in mind; the messages stay.")
        attachSettled(app, "iphone-3-confirm")
        confirm.tap()
        if app.descendants(matching: .any)["drawer"].exists { app.phoneCloseDrawer() }

        XCTAssertTrue(app.descendants(matching: .any)["chat.startedFresh"].waitForExistence(timeout: 15), "no divider")
        app.waitFor("Started fresh")
        XCTAssertTrue(app.element(containing: "I remember pumpkin.").exists, "the messages above went")
        attachSettled(app, "iphone-4-divider")
        send("recall:pumpkin")
        app.waitFor("I don't know anything about pumpkin.", timeout: 60)
        attachSettled(app, "iphone-5-after")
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
        openDevices()
        app.waitFor("Asleep")
        shot("Devices, Mac asleep")
        // Devices is pushed in Settings, a sheet over the chat: Back to Settings, then its ✕.
        app.navigationBars.buttons.element(boundBy: 0).tap()
        let close = app.buttons["settings.close"].firstMatch
        XCTAssertTrue(close.waitForExistence(timeout: 5), "no ✕ in Settings")
        close.tap()
        XCTAssertTrue(app.composer.waitForExistence(timeout: 10))
        app.waitFor("Carrying on where I stopped.", timeout: 40)
        app.waitFor("You said: are you back?", timeout: 30)
        XCTAssertFalse(app.element(containing: "Your Mac is asleep").exists)
        attachSettled(app, "Chat, after wake")
    }
}
