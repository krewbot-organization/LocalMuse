import XCTest
@testable import LocalMuseCore
@testable import LocalMuseUI

final class FeedInterestTests: XCTestCase {
    private let jazz = FeedInterest(id: "own:1", text: "jazz", own: true), chess = FeedInterest(id: "own:2", text: "chess", own: true)
    private let found = FeedInterest(id: "t1", text: "cycling", own: false)

    func testTheOldLineGoesOnlyOnceTheNewOneIsThere() {
        let before = [jazz, chess, found]
        func replaced(_ old: FeedInterest, _ text: String, _ after: [FeedInterest]) -> Bool { old.isReplaced(by: text, before: before, after: after) }
        XCTAssertTrue(replaced(jazz, "jazz in Boston", before + [FeedInterest(id: "own:3", text: "jazz in Boston", own: true)]))
        XCTAssertTrue(replaced(found, "road cycling", before + [FeedInterest(id: "own:3", text: "road cycling", own: true)]))
        // The same as another line: the two become one.
        XCTAssertTrue(replaced(jazz, "chess", before))
        // Read as the same line: nothing was added, so removing the old one would lose it.
        XCTAssertFalse(replaced(jazz, "- jazz", before))
    }

    func testOnlyTheSundayPostIsTheWeekAhead() throws {
        func post(_ type: String, _ ref: String) throws -> FeedPost {
            try JSONDecoder().decode(FeedPost.self, from: Data("""
            {"id":"p","sourceType":"\(type)","sourceRef":"\(ref)","title":"Your week ahead","body":"b","status":"active","createdAt":1,"updatedAt":1}
            """.utf8))
        }
        XCTAssertTrue(try post("calendar", "cal:week-2027-01-04").isWeekAhead)
        // An event the person named so themselves.
        XCTAssertFalse(try post("calendar", "cal:abc123").isWeekAhead)
        XCTAssertFalse(try post("calendar", "cal:week-plan").isWeekAhead)
        XCTAssertFalse(try post("web", "cal:week-2027-01-04").isWeekAhead)
    }
}
