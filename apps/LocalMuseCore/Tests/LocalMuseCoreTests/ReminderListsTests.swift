import XCTest
@testable import LocalMuseCore

/// An empty list was invisible in the Reminders list tool, so the agent took it for missing and used the default list.
final class ReminderListsTests: XCTestCase {
    func testAnEmptyListIsNamed() {
        XCTAssertEqual(ReminderLists.line(["Home", "Errands", "Home"], counts: ["Home", "Home"]), "Lists: Errands (0), Home (2)")
    }

    func testNoListsAtAll() {
        XCTAssertEqual(ReminderLists.line([], counts: []), "Lists: none")
    }
}
