// What the workers and usage screens say (UI/UX review, 2026-11-24): a short run isn't "0 min", an old schedule
// run carries its day, and Usage calls the main chat by the assistant's name.
import XCTest
@testable import LocalMuseCore
@testable import LocalMuseUI

final class WorkersUITextTests: XCTestCase {
    func testAHistoryShowsLiveRunsAsTheyAreAndOlderOnesAfterThem() {
        func run(_ id: String, _ state: Worker.State, _ at: Int64) -> Worker { Worker(id: id, title: "T", chatId: "c", state: state, startedAt: at) }
        let shown = ScheduleRunsView.merged([run("b", .running, 2), run("a", .done, 1)], live: [run("c", .running, 3), run("b", .failed, 2)])
        XCTAssertEqual(shown.map(\.id), ["c", "b", "a"])
        XCTAssertEqual(shown[1].state, .failed)
        XCTAssertNil(ScheduleRunsView.late(shown[2]))
        var late = run("d", .done, 4)
        late.dueAt = 1
        late.missed = 2
        XCTAssertTrue(ScheduleRunsView.late(late)!.hasSuffix(", ran late · missed 2 more"))
    }

    func testAHistoryLoadedAgainKeepsItsOlderPages() {
        func runs(_ ids: String...) -> [Worker] { ids.map { Worker(id: $0, title: "T", chatId: "c", state: .done, startedAt: 1) } }
        let loaded = runs("e", "d", "c", "b", "a")
        XCTAssertEqual(ScheduleRunsView.older(loaded, than: RunsResult(runs: runs("f", "e", "d"), hasMore: true)).map(\.id), ["c", "b", "a"])
        XCTAssertEqual(ScheduleRunsView.older(loaded, than: RunsResult(runs: runs("z", "y"), hasMore: true)).map(\.id), [], "a gap: start over")
        XCTAssertEqual(ScheduleRunsView.older(loaded, than: RunsResult(runs: runs("e"), hasMore: false)).map(\.id), [])
    }

    func testARunUnderAMinuteShowsSecondsNotZeroMinutes() {
        XCTAssertFalse(WorkerRow.ran(20_000).contains("0 min"))
        XCTAssertTrue(WorkerRow.ran(20_000).contains("20"))
        XCTAssertTrue(WorkerRow.ran(5 * 60_000).contains("5"))
    }

    func testAScheduleRunFromAnotherDaySaysWhichDay() {
        var cal = Calendar(identifier: .gregorian)
        cal.timeZone = .current
        let now = cal.date(from: DateComponents(year: 2026, month: 11, day: 24, hour: 12))!
        let today = cal.date(byAdding: .hour, value: -3, to: now)!
        let yesterday = cal.date(byAdding: .day, value: -1, to: today)!
        let lastWeek = cal.date(byAdding: .day, value: -10, to: today)!
        let time = today.formatted(date: .omitted, time: .shortened)
        XCTAssertEqual(SchedulesView.when(today, now: now, calendar: cal), time)
        XCTAssertEqual(SchedulesView.when(yesterday, now: now, calendar: cal), "Yesterday \(time)")
        XCTAssertNotEqual(SchedulesView.when(lastWeek, now: now, calendar: cal), time)
        XCTAssertEqual(ScheduleRunsView.started(today, now: now), "Today \(time)")
        XCTAssertEqual(ScheduleRunsView.started(yesterday, now: now), "Yesterday \(time)")
    }

    func testUsageCallsTheMainChatByTheAssistantsName() throws {
        let c = try JSONDecoder().decode(UsageInfo.ChatContext.self, from: Data("""
        {"chatId":"main1","title":"Main","engine":"claude","model":"m","tokens":1,"compactions":0,"updatedAt":1}
        """.utf8))
        XCTAssertEqual(UsageSections.title(c, mainChatId: "main1", assistantName: "Ada"), "Ada")
        XCTAssertEqual(UsageSections.title(c, mainChatId: "other", assistantName: "Ada"), "Main")
    }

    func testAssistantPanelKeepsBrowserAndApprovalsWithoutDelegationControls() {
        XCTAssertEqual(AssistantPanelTab.allCases.map(\.title), ["Schedules", "Approvals", "Browser", "Identity"])
    }

    func testUsageAddsUpAModelUsedOnTwoEngines() throws {
        let rows = try JSONDecoder().decode([UsageInfo.ModelUsage].self, from: Data("""
        [{"engine":"claude","model":"claude-opus-5-5","name":"Claude Opus 5.5","input":1,"output":2,"cacheRead":3,"cacheWrite":4},
         {"engine":"opencode","model":"anthropic/claude-opus-5-5","name":"Claude Opus 5.5","input":10,"output":20,"cacheRead":30,"cacheWrite":40},
         {"engine":"claude","model":"claude-sonnet-5-5","name":"Claude Sonnet 5.5","input":1,"output":1,"cacheRead":0,"cacheWrite":0}]
        """.utf8))
        let merged = UsageInfo.ModelUsage.byModel(rows)
        XCTAssertEqual(merged.map(\.name), ["Claude Opus 5.5", "Claude Sonnet 5.5"])
        XCTAssertEqual(merged[0].total, 33)
        XCTAssertEqual(merged[0].cacheWrite, 44)
    }
}
