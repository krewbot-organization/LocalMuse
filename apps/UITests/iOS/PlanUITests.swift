// Settings → Plan on the iPhone: each plan is a list row with its Upgrade or Downgrade beside it. In a List row
// a plain Button takes a tap anywhere on the row, and every button in the row fires: one tap on Plus's Upgrade opened
// Apple's sheet for Plus and Pro both (1.5.0), and a tap on a row's text opened it (1.5.1). The buttons are borderless
// now (PR #144). The account and the App Store are stand-ins (UITestServer's KREWBOT_UI_TEST_PLAN: an owner on Base,
// all three plans sold); a purchase opens no sheet, it shows "UI test purchases: <tiers>" as the plan's error line.
import XCTest

final class PlanUITests: XCTestCase {
    var app: XCUIApplication!

    override func setUpWithError() throws {
        continueAfterFailure = false
        guard let server = ProcessInfo.processInfo.environment["KREWBOT_UI_TEST_SERVER"] else {
            throw XCTSkip("Run through apps/scripts/ui-tests.sh, which starts the seeded test server")
        }
        app = XCUIApplication()
        app.launchEnvironment["KREWBOT_UI_TEST_SERVER"] = server
        app.launchEnvironment["KREWBOT_UI_TEST_PLAN"] = "1"
        app.launchArguments = ["-ApplePersistenceIgnoreState", "YES"]
        app.launch()
    }

    override func tearDown() {
        if let app {
            let capture = XCTAttachment(screenshot: app.screenshot())
            capture.name = name
            capture.lifetime = .keepAlways
            add(capture)
        }
        app?.terminate()
    }

    private var purchases: XCUIElement { app.element(containing: "UI test purchases:") }

    func testOnlyTheUpgradeButtonBuysAndOnlyItsPlan() {
        app.phoneSettings()
        let plan = app.descendants(matching: .any)["settings.plan"]
        // The list loads its rows as they come up: on a small iPhone, Plan is further down.
        for _ in 0..<8 {
            if plan.waitForExistence(timeout: 2), plan.isHittable { break }
            app.swipeUp()
        }
        XCTAssertTrue(plan.exists, "no Plan in Settings")
        plan.tap()
        let plus = app.buttons["plan.upgrade.plus"]
        XCTAssertTrue(plus.waitForExistence(timeout: 10), "no Upgrade for Plus")
        XCTAssertTrue(app.buttons["plan.upgrade.pro"].exists, "no Upgrade for Pro")
        attachSettled(app, "plan")

        // A tap on a row's text (Plus's name, its specs) buys nothing.
        let row = app.descendants(matching: .any)["plan.row.plus"].firstMatch
        XCTAssertTrue(row.exists, "no Plus row")
        row.coordinate(withNormalizedOffset: CGVector(dx: 0.1, dy: 0.2)).tap()
        row.coordinate(withNormalizedOffset: CGVector(dx: 0.3, dy: 0.8)).tap()
        XCTAssertFalse(purchases.waitForExistence(timeout: 3), "a tap on the Plus row's text started a purchase: \(purchases.label)")

        // Plus's Upgrade buys Plus, once, and not Pro.
        plus.tap()
        XCTAssertTrue(purchases.waitForExistence(timeout: 10), "Upgrade started no purchase")
        Thread.sleep(forTimeInterval: 1)
        XCTAssertEqual(purchases.label, "UI test purchases: plus")

        // Under the plans: what an hour is.
        app.scrollTo("Hours count only while it's awake.")
        attachSettled(app, "plan-hours")
    }
}
