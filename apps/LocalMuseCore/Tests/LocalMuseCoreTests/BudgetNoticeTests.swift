// A hosted assistant past 80% of its month's hours (cloud D82): the relay passes the gateway's word on with the
// `ice` of a connect that woke it (relay PROTOCOL.md "Wake"), and both apps say "You've used 80 of 100 hours this
// month, resets on Dec 1" (the day in UTC, UX-24), until it's closed, once a month.
import XCTest
@testable import LocalMuseCore

@MainActor
final class BudgetNoticeTests: XCTestCase {
    private let resetsAt: Double = 1_796_083_200 // 2026-12-01 00:00 UTC

    func testTheIcesBudgetIsThreeWholeNumbersElseNone() {
        let ok: JSONValue = .object(["usedHours": .number(80), "budgetHours": .number(100), "resetsAt": .number(resetsAt)])
        XCTAssertEqual(HostedBudget(ok), HostedBudget(usedHours: 80, budgetHours: 100, resetsAt: Date(timeIntervalSince1970: resetsAt)))
        for bad: JSONValue? in [
            nil, .string("x"),
            .object(["usedHours": .number(80.5), "budgetHours": .number(100), "resetsAt": .number(resetsAt)]),
            .object(["usedHours": .number(80), "budgetHours": .number(0), "resetsAt": .number(resetsAt)]),
            .object(["usedHours": .number(-1), "budgetHours": .number(100), "resetsAt": .number(resetsAt)]),
            .object(["usedHours": .number(80), "budgetHours": .number(100), "resetsAt": .string("soon")]),
            .object(["usedHours": .number(80), "budgetHours": .number(100)]),
        ] {
            XCTAssertNil(HostedBudget(bad), "\(String(describing: bad))")
        }
    }

    func testTheNoticeSaysTheHoursAndTheResetDayInUTC() throws {
        let b = HostedBudget(usedHours: 80, budgetHours: 100, resetsAt: Date(timeIntervalSince1970: resetsAt))
        // Midnight UTC is still Nov 30 in New York, but the month resets on the 1st (UX-24).
        try inTimeZone("America/New_York") {
            XCTAssertEqual(b.text(locale: Locale(identifier: "en_US")), "You've used 80 of 100 hours this month. They reset on Dec 1.")
        }
    }

    func testTheFriendsShareIsSaidWhenTheGatewaySaysIt() throws {
        let with: JSONValue = .object(["usedHours": .number(80), "budgetHours": .number(100), "resetsAt": .number(resetsAt), "friendHours": .number(6)])
        XCTAssertEqual(HostedBudget(with)?.friendHours, 6)
        // A malformed share is left out; the notice still shows.
        let bad: JSONValue = .object(["usedHours": .number(80), "budgetHours": .number(100), "resetsAt": .number(resetsAt), "friendHours": .number(90)])
        XCTAssertEqual(HostedBudget(bad)?.friendHours, nil)
        XCTAssertNotNil(HostedBudget(bad))
        try inTimeZone("UTC") {
            XCTAssertEqual(HostedBudget(with)!.text(locale: Locale(identifier: "en_US")),
                           "You've used 80 of 100 hours this month. They reset on Dec 1. 6 hours were for friends.")
        }
    }

    func testShownUntilClosedThenNotAgainThisMonthButAgainNextMonth() throws {
        let suite = "BudgetNoticeTests.\(UUID().uuidString)"
        let defaults = try XCTUnwrap(UserDefaults(suiteName: suite))
        defer { defaults.removePersistentDomain(forName: suite) }
        let creds = ServerCredentials(serverId: "s1", name: "Muse", token: "t", addresses: [], fingerprint: "f", deviceId: "d1")
        let s = Session(credentials: creds, draftStore: defaults)
        let december = HostedBudget(usedHours: 80, budgetHours: 100, resetsAt: Date(timeIntervalSince1970: resetsAt))
        XCTAssertNil(s.budgetNotice)
        s.noteBudget(december)
        XCTAssertEqual(s.budgetNotice, december)
        // A later wake the same month updates the hours while it's still shown.
        let more = HostedBudget(usedHours: 85, budgetHours: 100, resetsAt: december.resetsAt)
        s.noteBudget(more)
        XCTAssertEqual(s.budgetNotice, more)
        s.dismissBudgetNotice()
        XCTAssertNil(s.budgetNotice)
        s.noteBudget(HostedBudget(usedHours: 90, budgetHours: 100, resetsAt: december.resetsAt))
        XCTAssertNil(s.budgetNotice, "closed this month: not again")
        // The same assistant on this device after a relaunch: still closed.
        let relaunched = Session(credentials: creds, draftStore: defaults)
        relaunched.noteBudget(more)
        XCTAssertNil(relaunched.budgetNotice)
        // Next month's (a new reset date): shown again.
        let january = HostedBudget(usedHours: 81, budgetHours: 100, resetsAt: Date(timeIntervalSince1970: resetsAt + 31 * 86400))
        relaunched.noteBudget(january)
        XCTAssertEqual(relaunched.budgetNotice, january)
    }

    /// UX-25: closed at 80%, the notice comes back once at 100%, saying what stopped.
    func testShownAgainOnceAllTheHoursAreUsed() throws {
        let suite = "BudgetNoticeTests.\(UUID().uuidString)"
        let defaults = try XCTUnwrap(UserDefaults(suiteName: suite))
        defer { defaults.removePersistentDomain(forName: suite) }
        let creds = ServerCredentials(serverId: "s1", name: "Muse", token: "t", addresses: [], fingerprint: "f", deviceId: "d1")
        let s = Session(credentials: creds, draftStore: defaults)
        let at = Date(timeIntervalSince1970: resetsAt)
        s.noteBudget(HostedBudget(usedHours: 80, budgetHours: 100, resetsAt: at))
        s.dismissBudgetNotice()
        let used = HostedBudget(usedHours: 100, budgetHours: 100, resetsAt: at)
        s.noteBudget(used)
        XCTAssertEqual(s.budgetNotice, used)
        try inTimeZone("America/New_York") {
            XCTAssertEqual(used.text(locale: Locale(identifier: "en_US")),
                           "Check-ins are paused until Dec 1; your own tasks run at most once an hour.")
        }
        s.dismissBudgetNotice()
        s.noteBudget(HostedBudget(usedHours: 110, budgetHours: 100, resetsAt: at))
        XCTAssertNil(s.budgetNotice, "closed at 100%: not again this month")
        s.noteBudget(HostedBudget(usedHours: 85, budgetHours: 100, resetsAt: at))
        XCTAssertNil(s.budgetNotice)
    }
}

/// Runs `body` with the process's default time zone set to `id` (TimeZone.current follows it).
func inTimeZone(_ id: String, _ body: () throws -> Void) throws {
    let was = NSTimeZone.default
    NSTimeZone.default = try XCTUnwrap(TimeZone(identifier: id))
    defer { NSTimeZone.default = was }
    try body()
}
