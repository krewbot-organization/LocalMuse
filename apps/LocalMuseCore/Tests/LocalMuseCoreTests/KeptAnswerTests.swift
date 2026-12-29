// The Mac's tool list is read for every Mac call: a slow system question in it (DeviceCheck's support, a call to
// another process) is asked once, and Messages' readability at most every 10 s.
import XCTest
@testable import LocalMuseCore

final class KeptAnswerTests: XCTestCase {
    func testAnAnswerKeptForTheRunIsAskedOnce() {
        var asked = 0
        let a = KeptAnswer { asked += 1; return true }
        for _ in 0..<1_000 { XCTAssertTrue(a.value) }
        XCTAssertEqual(asked, 1)
    }

    func testAnAnswerKeptBrieflyIsAskedAgainOnlyAfterItsTime() {
        var asked = 0
        var clock = Date(timeIntervalSinceReferenceDate: 1_000)
        var answer = false
        let a = KeptAnswer(keep: 10, now: { clock }) { asked += 1; return answer }
        XCTAssertFalse(a.value)
        answer = true
        clock += 9
        XCTAssertFalse(a.value, "still the kept answer within 10 s")
        XCTAssertEqual(asked, 1)
        clock += 1
        XCTAssertTrue(a.value, "asked again after 10 s")
        XCTAssertEqual(asked, 2)
    }

    func testAnAnswerSetElsewhereIsUsedAtOnce() {
        var asked = 0
        let a = KeptAnswer(keep: 10) { asked += 1; return false }
        XCTAssertFalse(a.value)
        a.set(true)
        XCTAssertTrue(a.value)
        XCTAssertEqual(asked, 1)
    }
}
