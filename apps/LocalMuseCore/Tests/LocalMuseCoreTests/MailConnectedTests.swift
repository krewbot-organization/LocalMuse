// The empty Feed asks to connect mail only when none is: Gmail, Google Calendar and Outlook connect as apps.
import XCTest
@testable import LocalMuseCore

final class MailConnectedTests: XCTestCase {
    private func app(_ url: String, status: String = "ok", enabled: Bool = true, accounts: String = "") throws -> Connector {
        try JSONDecoder().decode(Connector.self, from: Data("""
        {"id":"1","name":"App","url":"\(url)","enabled":\(enabled),"status":"\(status)","kind":"composio","tools":[],"createdAt":1\(accounts)}
        """.utf8))
    }

    func testAWorkingMailOrCalendarAppCounts() throws {
        for toolkit in ["gmail", "googlecalendar", "outlook"] {
            XCTAssertTrue(try app("composio:\(toolkit)").isMailOrCalendar, toolkit)
        }
        XCTAssertFalse(try app("composio:github").isMailOrCalendar)
        XCTAssertFalse(try app("composio:gmail", status: "needs_signin").isMailOrCalendar)
        XCTAssertFalse(try app("composio:gmail", enabled: false).isMailOrCalendar)
        // Its second account works.
        XCTAssertTrue(try app("composio:gmail", status: "needs_signin",
                              accounts: #","accounts":[{"id":"1","label":"a","status":"needs_signin"},{"id":"2","label":"b","status":"ok"}]"#).isMailOrCalendar)
    }
}
