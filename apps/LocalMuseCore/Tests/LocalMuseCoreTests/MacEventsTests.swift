import Foundation
import XCTest
@testable import LocalMuseCore

/// The Mac calendar tools' event ids and moved times.
final class MacEventsTests: XCTestCase {
    private let ten = Date(timeIntervalSince1970: 1_802_876_400)
    private var eleven: Date { ten.addingTimeInterval(3600) }

    func testAnEventsIdReadsBackAsWritten() {
        XCTAssertEqual(MacEventID("ABC-123"), MacEventID(item: "ABC-123"))
        let one = MacEventID(item: "ABC-123", occurrence: ten)
        XCTAssertEqual(one.text, "ABC-123@1802876400")
        XCTAssertEqual(MacEventID(one.text), one)
        // An "@" that isn't an occurrence's is part of the id.
        XCTAssertEqual(MacEventID("abc@example.com"), MacEventID(item: "abc@example.com"))
    }

    func testANewStartAloneKeepsTheLength() throws {
        let moved = try XCTUnwrap(MacEventTimes.changed(start: ten, end: eleven, newStart: eleven, newEnd: nil))
        XCTAssertEqual(moved.start, eleven)
        XCTAssertEqual(moved.end, eleven.addingTimeInterval(3600))
    }

    func testANewEndAloneKeepsTheStartAndMustComeAfterIt() throws {
        let longer = try XCTUnwrap(MacEventTimes.changed(start: ten, end: eleven, newStart: nil, newEnd: eleven.addingTimeInterval(1800)))
        XCTAssertEqual(longer.start, ten)
        XCTAssertEqual(longer.end, eleven.addingTimeInterval(1800))
        XCTAssertNil(MacEventTimes.changed(start: ten, end: eleven, newStart: nil, newEnd: ten.addingTimeInterval(-60)))
    }

    func testAnEventsNotesShowOnOneLineCutAt200() {
        XCTAssertNil(MacEventNotes.line(nil))
        XCTAssertNil(MacEventNotes.line(" \n "))
        XCTAssertEqual(MacEventNotes.line("Dial in:\n  +1 555 0100\tcode 42"), "Dial in: +1 555 0100 code 42")
        let long = MacEventNotes.line(String(repeating: "a", count: 250))!
        XCTAssertEqual(long.count, 200)
        XCTAssertTrue(long.hasSuffix("a…"))
        XCTAssertEqual(MacEventNotes.line(String(repeating: "b", count: 200)), String(repeating: "b", count: 200))
    }
}
