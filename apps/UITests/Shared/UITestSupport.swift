// Shared by the iPhone and Mac UI tests: launch the app against the seeded test server
// (apps/scripts/ui-tests.sh passes it as KREWBOT_UI_TEST_SERVER) and find things by what they say.
import XCTest

extension XCTestCase {
    /// Launches the app connected to the seeded server; skips when run outside ui-tests.sh.
    /// `asPhone`: as a paired iPhone rather than the host (needs the server's --phone).
    func launchApp(asPhone: Bool = false) throws -> XCUIApplication {
        guard let server = ProcessInfo.processInfo.environment["KREWBOT_UI_TEST_SERVER"] else {
            throw XCTSkip("Run through apps/scripts/ui-tests.sh, which starts the seeded test server")
        }
        let app = XCUIApplication()
        app.launchEnvironment["KREWBOT_UI_TEST_SERVER"] = server
        if asPhone { app.launchEnvironment["KREWBOT_UI_TEST_AS_PHONE"] = "1" }
        app.launchEnvironment["KREWBOT_PRESS"] = ProcessInfo.processInfo.environment["PRESS"] ?? "fixed"
        app.launchArguments = ["-ApplePersistenceIgnoreState", "YES"]
        app.launch()
        return app
    }
}

extension XCTestCase {
    /// The test server was seeded with a live browser (KREWBOT_SEED_BROWSER=1).
    var hasSeededBrowser: Bool {
        let info = ProcessInfo.processInfo.environment["KREWBOT_UI_TEST_SERVER"]
            .flatMap { try? JSONSerialization.jsonObject(with: Data($0.utf8)) as? [String: Any] }
        return info?["browser"] as? Bool == true
    }

    /// The live-browser tests need the browser the fixture seeds only with KREWBOT_SEED_BROWSER=1 (it
    /// starts a real Chrome on this Mac); skipped otherwise.
    func requireSeededBrowser() throws {
        guard hasSeededBrowser else {
            throw XCTSkip("No live browser seeded: run with KREWBOT_SEED_BROWSER=1 (it starts Chrome on this Mac)")
        }
    }

    /// README screenshots run only through apps/scripts/screenshots.sh (KREWBOT_SCREENSHOTS=1).
    func requireScreenshotRun() throws {
        guard ProcessInfo.processInfo.environment["KREWBOT_SCREENSHOTS"] == "1" else {
            throw XCTSkip("README screenshots: run apps/scripts/screenshots.sh")
        }
    }

    /// Attaches a screenshot once the screen has settled: two captures in a row, a moment apart, are the
    /// same (no transition, spinner or fade in progress). Gives up after `timeout` and keeps the last one.
    func attachSettled(_ element: XCUIElement, _ name: String, timeout: TimeInterval = 10) {
        let end = Date().addingTimeInterval(timeout)
        Thread.sleep(forTimeInterval: 0.6)
        var last = element.screenshot().pngRepresentation
        while Date() < end {
            Thread.sleep(forTimeInterval: 0.5)
            let next = element.screenshot().pngRepresentation
            if next == last { break }
            last = next
        }
        let capture = XCTAttachment(data: last, uniformTypeIdentifier: "public.png")
        capture.name = name
        capture.lifetime = .keepAlways
        add(capture)
    }
}

extension XCUIElement {
    /// The first element whose label contains the text (SwiftUI often merges a row's texts into one label).
    /// On macOS a Text exposes its string as the value and menu items and menu buttons as the title, not the label. A value can be a
    /// number (a switch's 1, a web heading's level), which CONTAINS can't read: it's compared as text.
    func element(containing text: String) -> XCUIElement {
        #if os(macOS)
        let predicate = NSPredicate(
            format: "label CONTAINS[c] %@ OR placeholderValue == %@ OR (elementType == %d AND CAST(value, 'NSString') CONTAINS[c] %@) OR ((elementType == %d OR elementType == %d) AND title CONTAINS[c] %@)",
            text, text, XCUIElement.ElementType.staticText.rawValue, text, XCUIElement.ElementType.menuItem.rawValue, XCUIElement.ElementType.menuButton.rawValue, text)
        #else
        let predicate = NSPredicate(format: "label CONTAINS[c] %@ OR placeholderValue == %@", text, text)
        #endif
        // Never a scroll view: its label can mention a row inside it, and it has no point to click.
        let notScrollView = NSPredicate(format: "elementType != %d", XCUIElement.ElementType.scrollView.rawValue)
        return descendants(matching: .any).matching(NSCompoundPredicate(andPredicateWithSubpredicates: [predicate, notScrollView])).firstMatch
    }

    @discardableResult
    func waitFor(_ text: String, timeout: TimeInterval = 15, file: StaticString = #filePath, line: UInt = #line) -> XCUIElement {
        let e = element(containing: text)
        XCTAssertTrue(e.waitForExistence(timeout: timeout), "\"\(text)\" never appeared", file: file, line: line)
        return e
    }

    /// Scrolls down (lists load rows lazily) until an element with that text shows up.
    @discardableResult
    func scrollTo(_ text: String, swipes: Int = 8, file: StaticString = #filePath, line: UInt = #line) -> XCUIElement {
        let e = element(containing: text)
        var n = 0
        while !e.waitForExistence(timeout: n == 0 ? 5 : 1) && n < swipes {
            swipeUp()
            n += 1
        }
        XCTAssertTrue(e.exists, "\"\(text)\" never appeared", file: file, line: line)
        return e
    }

    /// The message box (found by its placeholder).
    var composer: XCUIElement {
        descendants(matching: .any).matching(NSPredicate(format: "placeholderValue == 'Message'")).firstMatch
    }

    /// The list row that shows this text.
    func row(_ text: String) -> XCUIElement {
        cells.containing(NSPredicate(format: "label CONTAINS[c] %@", text)).firstMatch
    }

    func waitUntilGone(_ text: String, timeout: TimeInterval = 15, file: StaticString = #filePath, line: UInt = #line) {
        let e = element(containing: text)
        let gone = XCTNSPredicateExpectation(predicate: NSPredicate(format: "exists == false"), object: e)
        XCTAssertEqual(XCTWaiter().wait(for: [gone], timeout: timeout), .completed, "\"\(text)\" is still shown", file: file, line: line)
    }
}

#if os(iOS)
/// The iPhone's Muse layout (PhoneNavigation.swift): the floating tab bar, ≡ for the drawer, the assistant's face
/// for its panel (Schedules, Background, Approvals, Identity), and Settings at the drawer's foot.
extension XCUIApplication {
    /// A tab of the floating bar: "Chat", "Feed", "To-do" or "Library".
    func phoneTab(_ name: String) {
        let tab = buttons["tab.\(name.lowercased())"]
        XCTAssertTrue(tab.waitForExistence(timeout: 15), "no \(name) tab")
        tab.tap()
    }

    /// Opens the drawer (≡ at the top left of every tab).
    func phoneDrawer() {
        let button = buttons["toolbar.drawer"]
        XCTAssertTrue(button.waitForExistence(timeout: 15), "no drawer button")
        button.tap()
        XCTAssertTrue(descendants(matching: .any)["drawer"].waitForExistence(timeout: 5), "the drawer didn't open")
    }

    /// Closes the drawer by tapping the page beside it.
    func phoneCloseDrawer() {
        coordinate(withNormalizedOffset: CGVector(dx: 0.95, dy: 0.5)).tap()
    }

    /// A row of the drawer, scrolled to if needed (side chats, Spaces, browsers, assistants).
    func phoneDrawerRow(_ text: String) -> XCUIElement {
        phoneDrawer()
        let row = buttons.matching(NSPredicate(format: "label CONTAINS[c] %@", text)).firstMatch
        for _ in 0..<8 where !(row.exists && row.isHittable) {
            coordinate(withNormalizedOffset: CGVector(dx: 0.3, dy: 0.75)).press(forDuration: 0.05, thenDragTo: coordinate(withNormalizedOffset: CGVector(dx: 0.3, dy: 0.35)))
        }
        XCTAssertTrue(row.waitForExistence(timeout: 5), "no \(text) in the drawer")
        return row
    }

    /// Settings, from the gear at the drawer's foot (a sheet, closed with Done).
    func phoneSettings() {
        phoneDrawer()
        let gear = buttons["drawer.settings"].firstMatch
        XCTAssertTrue(gear.waitForExistence(timeout: 5), "no Settings in the drawer")
        gear.tap()
    }

    /// The assistant's panel (a tap on its face at the top), on one of its tabs: "schedules", "background",
    /// "approvals" or "identity".
    func phonePanel(_ tab: String) {
        let face = buttons["chat.header"]
        XCTAssertTrue(face.waitForExistence(timeout: 15), "no assistant face")
        face.tap()
        let button = buttons["panel.tab.\(tab)"]
        XCTAssertTrue(button.waitForExistence(timeout: 10), "no \(tab) in the panel")
        button.tap()
    }

    /// Back from a pushed page: the ‹ of the frontmost page's bar. Under the Settings sheet the chat's bar (its ≡)
    /// is still in the tree, first.
    func phoneBack() {
        let bar = navigationBars.allElementsBoundByIndex.last
        let back = bar?.buttons.element(boundBy: 0)
        XCTAssertTrue(back?.waitForExistence(timeout: 10) == true, "no Back")
        back?.tap()
    }

    func phoneClosePanel() {
        let close = buttons["panel.close"]
        if close.waitForExistence(timeout: 5) { close.tap() }
    }
}
#endif

extension XCUIApplication {
    /// The models on a 24 GB Mac (the test server's --mac-memory=24): too big at any context, listed only when
    /// downloaded (--downloaded=<id>, TEST_RUNNER_KREWBOT_DOWNLOADED), greyed with why; at 128K (--context=131072,
    /// TEST_RUNNER_KREWBOT_MAC_CONTEXT) gpt-oss 20B fits only the 64K context: listed, greyed with why.
    func checkTheModelsListed(file: StaticString = #filePath, line: UInt = #line) {
        let env = ProcessInfo.processInfo.environment
        let downloaded = env["KREWBOT_DOWNLOADED"]
        XCTAssertEqual(element(containing: "Too big for this Mac's memory").exists, downloaded != nil,
                       "too big at any context: listed only when downloaded", file: file, line: line)
        if let downloaded {
            XCTAssertTrue(descendants(matching: .any)["localModel.\(downloaded)"].exists, "the downloaded one listed", file: file, line: line)
        }
        XCTAssertEqual(element(containing: "Needs the 64K context").exists, env["KREWBOT_MAC_CONTEXT"] == "131072",
                       "at 128K, gpt-oss 20B is listed greyed with why", file: file, line: line)
        XCTAssertFalse(descendants(matching: .any)["localModel.qwen4-35b-a3b"].exists, "too big at any context: not listed", file: file, line: line)
    }
}
