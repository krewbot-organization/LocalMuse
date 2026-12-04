// A To-do's "From …" names the link's app only on its exact host (#36): a look-alike shows its real host.
import XCTest
@testable import LocalMuseUI

final class TrackingSourceKindTests: XCTestCase {
    func testTheAppIsNamedOnlyOnItsExactHost() {
        XCTAssertEqual(sourceKind("https://mail.google.com/mail/#all/abc"), "Gmail")
        XCTAssertEqual(sourceKind("https://calendar.google.com/event?eid=x"), "Calendar")
        XCTAssertEqual(sourceKind("https://outlook.office.com/mail/id/1"), "Outlook")
        XCTAssertEqual(sourceKind("https://mail.google.evil.com/v?d=1"), "mail.google.evil.com")
        XCTAssertEqual(sourceKind("https://myoutlook.example/x"), "myoutlook.example")
        XCTAssertEqual(sourceKind("https://www.example.com/a"), "example.com")
        XCTAssertNil(sourceKind(nil))
    }
}
