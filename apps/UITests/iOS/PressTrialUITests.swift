import XCTest

final class PressTrialUITests: XCTestCase {
    func testPresses() throws {
        let busy = ProcessInfo.processInfo.environment["BUSY"] == "1"
        for variant in ["now", "fixed"] {
            let server = try XCTUnwrap(ProcessInfo.processInfo.environment["KREWBOT_UI_TEST_SERVER"])
            let app = XCUIApplication()
            app.launchEnvironment["KREWBOT_UI_TEST_SERVER"] = server
            app.launchEnvironment["KREWBOT_PRESS"] = variant
            app.launchArguments = ["-ApplePersistenceIgnoreState", "YES"]
            app.launch()
            XCTAssertTrue(app.buttons["toolbar.drawer"].waitForExistence(timeout: 30))
            let drawer = app.descendants(matching: .any)["drawer"]
            for title in busy ? ["Busy one"] : ["Vendors"] {
                for seconds in busy ? [0.1, 0.4, 1.0] : [0.05, 0.25, 0.3, 0.4, 0.45, 1.0] {
                    var got: [String] = []
                    for _ in 0..<4 {
                        if !drawer.exists { app.buttons["toolbar.drawer"].firstMatch.tap(); _ = drawer.waitForExistence(timeout: 5) }
                        Thread.sleep(forTimeInterval: 0.6)
                        let row = drawer.descendants(matching: .any).matching(NSPredicate(format: "label CONTAINS[c] %@", title)).firstMatch
                        guard row.exists, row.isHittable else { got.append("no row"); continue }
                        row.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.5)).press(forDuration: seconds)
                        Thread.sleep(forTimeInterval: 1.2)
                        if app.buttons["Rename…"].exists {
                            got.append("menu")
                            app.coordinate(withNormalizedOffset: CGVector(dx: 0.97, dy: 0.97)).tap()
                            Thread.sleep(forTimeInterval: 0.8)
                        } else { got.append(drawer.exists ? "nothing" : "OPENED") }
                        if !app.buttons["toolbar.drawer"].firstMatch.exists, !drawer.exists { app.phoneBack() }
                    }
                    print("PRESS \(variant) \(busy ? "busy" : "still") \(title) \(seconds): \(got.joined(separator: ", "))")
                }
            }
            // A drag that starts on a row scrolls or does nothing: it never opens the chat.
            if !drawer.exists { app.buttons["toolbar.drawer"].firstMatch.tap(); _ = drawer.waitForExistence(timeout: 5) }
            let row = drawer.descendants(matching: .any).matching(NSPredicate(format: "label CONTAINS[c] %@", "Vendors")).firstMatch
            let before = row.frame.minY
            row.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.5)).press(forDuration: 0.05, thenDragTo: row.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: -3)))
            Thread.sleep(forTimeInterval: 1)
            print("PRESS \(variant) \(busy ? "busy" : "still") drag: \(drawer.exists ? "stays, moved \(Int(before - row.frame.minY))" : "OPENED")")
            app.terminate()
        }
    }

    private func launch(_ variant: String, _ more: [String: String] = [:]) throws -> XCUIApplication {
        let app = XCUIApplication()
        app.launchEnvironment["KREWBOT_UI_TEST_SERVER"] = try XCTUnwrap(ProcessInfo.processInfo.environment["KREWBOT_UI_TEST_SERVER"])
        app.launchEnvironment["KREWBOT_PRESS"] = variant
        for (k, v) in more { app.launchEnvironment[k] = v }
        app.launchArguments = ["-ApplePersistenceIgnoreState", "YES"]
        app.launch()
        XCTAssertTrue(app.buttons["toolbar.drawer"].waitForExistence(timeout: 30))
        return app
    }

    /// The list beside the chat on a large iPhone on its side: what's open and what looks chosen after each step.
    func testWide() throws {
        addTeardownBlock { await MainActor.run { XCUIDevice.shared.orientation = .portrait } }
        for variant in ["now", "fixed"] {
            XCUIDevice.shared.orientation = .portrait
            let app = try launch(variant)
            XCUIDevice.shared.orientation = .landscapeLeft
            Thread.sleep(forTimeInterval: 4)
            func cell(_ t: String) -> XCUIElement { app.cells.containing(NSPredicate(format: "label CONTAINS[c] %@", t)).firstMatch }
            if !app.cells.firstMatch.waitForExistence(timeout: 5) { app.navigationBars.buttons.firstMatch.tap() }
            for _ in 0..<8 where !(cell("Vendors").exists && cell("Vendors").isHittable) { app.collectionViews.firstMatch.swipeUp(velocity: .slow) }
            func say(_ step: String) {
                Thread.sleep(forTimeInterval: 1.5)
                let menu = app.buttons["Rename…"].exists
                let bars = app.navigationBars.allElementsBoundByIndex.map(\.identifier).joined(separator: "|")
                let chosen = app.cells.allElementsBoundByIndex.filter(\.isSelected).map { $0.staticTexts.firstMatch.label }.joined(separator: "|")
                print("PRESS \(variant) wide \(step): bars \(bars); chosen \(chosen); menu \(menu)")
                let a = XCTAttachment(screenshot: app.screenshot()); a.name = "wide-\(variant)-\(step)"; a.lifetime = .keepAlways; add(a)
                if menu { app.coordinate(withNormalizedOffset: CGVector(dx: 0.97, dy: 0.97)).tap(); Thread.sleep(forTimeInterval: 1.5) }
            }
            func press(_ t: String, _ seconds: Double) { cell(t).coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.5)).press(forDuration: seconds) }
            say("start")
            press("Vendors", 0.4); say("press 1")
            press("Vendors", 0.05); say("tap after a press")
            press("Vendors", 0.05); say("tap again")
            press("Mac requests", 0.05); say("tap another")
            press("Vendors", 0.05); say("tap back")
            press("Mac requests", 0.4); say("press another")
            press("Mac requests", 0.05); say("tap it")
            press("Vendors", 1); say("long press")
            press("Vendors", 0.05); say("tap after the menu")
            app.terminate()
        }
    }

    func testAround() throws {
        for variant in ["now", "fixed"] {
            let app = try launch(variant)
            let drawer = app.descendants(matching: .any)["drawer"]
            func open() { if !drawer.exists { app.buttons["toolbar.drawer"].firstMatch.tap(); _ = drawer.waitForExistence(timeout: 5); Thread.sleep(forTimeInterval: 0.6) } }
            func row(_ title: String) -> XCUIElement { drawer.buttons.matching(NSPredicate(format: "label CONTAINS[c] %@", title)).firstMatch }
            func visible() -> XCUIElement { drawer.buttons.matching(NSPredicate(format: "label CONTAINS 'Plan'")).allElementsBoundByIndex.first { $0.isHittable } ?? row("Plan") }
            // Taps with the finger drifting a few points.
            for (dx, dy) in [(3.0, 0.0), (0.0, 4.0), (5.0, 3.0)] {
                for held in [0.05, 0.15] {
                    open()
                    let c = visible().coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.5))
                    c.press(forDuration: held, thenDragTo: c.withOffset(CGVector(dx: dx, dy: dy)), withVelocity: .fast, thenHoldForDuration: 0)
                    Thread.sleep(forTimeInterval: 1)
                    print("PRESS \(variant) tap \(held) drifting \(dx),\(dy): \(drawer.exists ? "nothing" : "OPENED")")
                    if app.buttons["Rename…"].exists { app.coordinate(withNormalizedOffset: CGVector(dx: 0.97, dy: 0.97)).tap(); Thread.sleep(forTimeInterval: 1) }
                }
            }
            // A scroll that starts on a row.
            for held in [0.05, 0.2] {
                open()
                let r = visible(), label = r.label, before = r.frame.minY
                let c = r.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.5))
                c.press(forDuration: held, thenDragTo: c.withOffset(CGVector(dx: 0, dy: -250)))
                Thread.sleep(forTimeInterval: 1)
                let after = drawer.buttons[label].frame.minY
                print("PRESS \(variant) scroll from a row after \(held): \(drawer.exists ? "moved \(Int(before - after))" : "OPENED")")
            }
            // The drawer's own swipe, started on a row.
            open()
            let s = visible().coordinate(withNormalizedOffset: CGVector(dx: 0.8, dy: 0.5))
            s.press(forDuration: 0.05, thenDragTo: s.withOffset(CGVector(dx: -200, dy: 0)))
            Thread.sleep(forTimeInterval: 1)
            print("PRESS \(variant) drawer swipe: \(drawer.exists ? "stays" : app.buttons["chat.header"].exists ? "closed, on \(app.buttons["chat.header"].label)" : "closed, other page")")
            // To-do: a swipe shows Dismiss, a press of 0.4 doesn't open, a tap does.
            if drawer.exists { app.phoneCloseDrawer() }
            app.phoneTab("To-do")
            let item = app.waitFor("Renew car insurance")
            item.press(forDuration: 0.4)
            Thread.sleep(forTimeInterval: 1)
            let detail = app.descendants(matching: .any)["tracking.detail"]
            print("PRESS \(variant) to-do 0.4: \(detail.exists ? "OPENED" : app.buttons["Snooze"].exists ? "menu" : "nothing")")
            if detail.exists { app.buttons["Done"].firstMatch.tap() } else if app.buttons["Snooze"].exists { app.coordinate(withNormalizedOffset: CGVector(dx: 0.97, dy: 0.97)).tap() }
            Thread.sleep(forTimeInterval: 1)
            item.swipeLeft(velocity: .slow)
            print("PRESS \(variant) to-do swipe: \(app.buttons["Dismiss"].waitForExistence(timeout: 3) ? "Dismiss shows" : "no Dismiss")")
            app.terminate()
        }
    }

    /// Opened by the element's own activation, as VoiceOver and Switch Control do: no touch.
    func testActivation() throws {
        for variant in ["now", "fixed"] {
            let app = try launch(variant, ["KREWBOT_ACTIVATE": "Vendors"])
            app.buttons["toolbar.drawer"].firstMatch.tap()
            let drawer = app.descendants(matching: .any)["drawer"]
            _ = drawer.waitForExistence(timeout: 5)
            print("PRESS \(variant) activation: \(drawer.waitForNonExistence(timeout: 20) ? "OPENED" : "nothing")")
            app.terminate()
        }
    }
}
