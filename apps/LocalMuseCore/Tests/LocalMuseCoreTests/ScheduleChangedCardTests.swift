// A task the agent created or changed shows in its chat with when it runs (security review #21).
import XCTest
@testable import LocalMuseCore
@testable import LocalMuseUI

final class ScheduleChangedCardTests: XCTestCase {
    private func info(repeats: Bool, runs: [Int64], zone: String = TimeZone.current.identifier) -> ScheduleCardInfo {
        ScheduleCardInfo(id: "s1", title: "Digest", prompt: "Do it", repeats: repeats, runs: runs, timeZone: zone, change: .created)
    }

    func testTimingSaysOnceOrItsNextRuns() {
        let now = Date()
        let tomorrow = Int64((now.timeIntervalSince1970 + 86_400) * 1000)
        let next = SchedulesView.next(tomorrow.date, now: now)
        XCTAssertEqual(ScheduleChangedCard.timing(info(repeats: false, runs: [tomorrow]), now: now), "Once: \(next)")
        XCTAssertEqual(ScheduleChangedCard.timing(info(repeats: true, runs: [tomorrow, tomorrow]), now: now), "Repeats: \(next), \(next)…")
        XCTAssertEqual(ScheduleChangedCard.timing(info(repeats: false, runs: []), now: now), "Not set to run")
        XCTAssertTrue(ScheduleChangedCard.timing(info(repeats: false, runs: [tomorrow], zone: "Pacific/Kiritimati"), now: now).hasSuffix("(Pacific/Kiritimati)"))
    }
}
