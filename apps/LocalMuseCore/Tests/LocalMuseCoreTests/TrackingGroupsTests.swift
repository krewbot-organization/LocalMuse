import XCTest
@testable import LocalMuseCore

final class TrackingGroupsTests: XCTestCase {
    private var calendar: Calendar = {
        var c = Calendar(identifier: .gregorian)
        c.timeZone = TimeZone(identifier: "America/New_York")!
        return c
    }()
    private lazy var now = calendar.date(from: DateComponents(year: 2027, month: 1, day: 15, hour: 10))!

    private func item(_ id: String, due: String? = nil, urgent: Bool = false, added: Double = 20, changed: Double? = nil,
                      snoozed: Double? = nil, kind: String? = nil, state: String = "open") throws -> TrackingItem {
        func ms(_ daysAgo: Double) -> Int64 { Int64((now.timeIntervalSince1970 - daysAgo * 86_400) * 1000) }
        var o: [String: Any] = ["id": id, "title": id, "status": "", "state": state, "urgent": urgent, "chatId": "c",
                                "createdAt": ms(added), "updatedAt": ms(changed ?? added)]
        o["dueDate"] = due; o["kind"] = kind
        if let snoozed { o["snoozedUntil"] = ms(-snoozed) }
        return try JSONDecoder().decode(TrackingItem.self, from: JSONSerialization.data(withJSONObject: o))
    }

    func testWhatMattersNowIsOnTopAndTheRestIsFolded() throws {
        let g = TrackingGroups([
            try item("new", added: 1),
            try item("overdue-7", due: "2027-01-08"),
            try item("overdue-1", due: "2027-01-14"),
            try item("today", due: "2027-01-15"),
            try item("urgent", due: "2027-01-16", urgent: true),
            try item("question", due: "2027-01-15", kind: "notices"),
            try item("overdue-8", due: "2027-01-07"),
            try item("untouched", added: 30, changed: 15),
            try item("touched", added: 30, changed: 3),
            try item("new-with-a-date-ahead", due: "2027-02-01", added: 0),
            try item("tomorrow", due: "2027-01-16"),
            try item("snoozed-urgent", due: "2027-01-10", urgent: true, snoozed: 3),
            try item("done", due: "2027-01-15", state: "done"),
        ], at: now, calendar: calendar)
        XCTAssertEqual(g.now.map(\.id), ["question", "urgent", "today", "overdue-1", "overdue-7", "new"])
        XCTAssertEqual(g.later.map(\.id), ["tomorrow", "snoozed-urgent", "new-with-a-date-ahead", "touched"])
        XCTAssertEqual(g.old.map(\.id), ["untouched", "overdue-8"])
    }

    /// The server's dates are Gregorian: read in the device's own calendar, 2027 was another year.
    func testADateIsTheSameDayInEveryCalendar() throws {
        for id in [Calendar.Identifier.buddhist, .japanese, .hebrew] {
            var other = Calendar(identifier: id)
            other.timeZone = calendar.timeZone
            let g = TrackingGroups([try item("today", due: "2027-01-15"), try item("late", due: "2027-01-07"), try item("ahead", due: "2027-01-16")],
                                   at: now, calendar: other)
            XCTAssertEqual([g.now, g.later, g.old].map { $0.map(\.id) }, [["today"], ["ahead"], ["late"]], "\(id)")
        }
    }

    func testTheNextDayMovesAnItemUp() throws {
        let items = [try item("tomorrow", due: "2027-01-16")]
        XCTAssertEqual(TrackingGroups(items, at: now, calendar: calendar).later.map(\.id), ["tomorrow"])
        XCTAssertEqual(TrackingGroups(items, at: now.addingTimeInterval(86_400), calendar: calendar).now.map(\.id), ["tomorrow"])
    }

    func testASnoozedQuestionWaitsToo() throws {
        let g = TrackingGroups([try item("question", due: "2027-01-15", snoozed: 1, kind: "notices")], at: now, calendar: calendar)
        XCTAssertEqual(g.now, [])
        XCTAssertEqual(g.later.map(\.id), ["question"])
    }

    func testAnAnswerThisAppDoesNotKnowStillReads() throws {
        let json = #"{"id":"n","what":"passkey","label":"New passkey","at":1,"answer":"later"}"#
        XCTAssertEqual(try JSONDecoder().decode(AccountNotice.self, from: Data(json.utf8)).answer, .unknown)
    }
}
