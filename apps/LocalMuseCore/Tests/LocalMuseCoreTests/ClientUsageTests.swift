// Privacy regression tests: synthetic values, no Apple identity or live network.
import XCTest
@testable import LocalMuseCore

final class ClientUsageTests: XCTestCase {
    #if os(macOS) || os(iOS)
    func testOnlyPublisherReleasesGetTheUsageEndpoint() {
        for app in ["com.krewbot.mac", "com.krewbot.ios"] {
            let url = ClientUsage.releaseEndpoint(team: .team(PublishedBuild.teamID), bundleID: app)
            XCTAssertEqual(url?.scheme, "https")
            XCTAssertEqual(url?.host, "krewbot-client-usage.threenineosevenllc.workers.dev")
            XCTAssertEqual(url?.path, "/v1/daily")
            XCTAssertNil(ClientUsage.releaseEndpoint(team: .none, bundleID: app))
            XCTAssertNil(ClientUsage.releaseEndpoint(team: .unknown, bundleID: app))
            XCTAssertNil(ClientUsage.releaseEndpoint(team: .team("OTHER"), bundleID: app))
        }
        XCTAssertNil(ClientUsage.releaseEndpoint(team: .team(PublishedBuild.teamID), bundleID: "example.test"))
    }
    #endif

    func testTimeAndPrivacy() throws {
        var ledger = UsageLedger()
        for minute in 0..<10 {
            let from = Double(minute * 60)
            ledger.addTime(from: from, to: from + 60, lastInput: 0, version: "1")
        }
        XCTAssertEqual(ledger.days[0]?.active, 300)
        XCTAssertEqual(ledger.days[0]?.foreground, 600)
        ledger.addTime(from: 86390, to: 86420, lastInput: 86390, version: "1")
        XCTAssertEqual(ledger.days[0]?.active, 310)
        XCTAssertEqual(ledger.days[1]?.active, 20)
        ledger.days[1]?.chats = ["local-only"]
        let req = try XCTUnwrap(ledger.request(day: 1, url: URL(string: "https://example.invalid/v1/daily")!,
                                               hardware: ["platform": "ios"]))
        let data = try XCTUnwrap(req.httpBody)
        let json = String(decoding: data, as: UTF8.self)
        XCTAssertFalse(json.contains("local-only"))
        XCTAssertFalse(json.contains(ledger.key))
        XCTAssertTrue(json.contains("1970-01-02"))
        XCTAssertEqual(req.value(forHTTPHeaderField: "Authorization"), "Bearer " + ledger.key)
        ledger.days[2] = UsageDay(version: "1", turns_completed: 1)
        XCTAssertNil(try ledger.request(day: 2, url: URL(string: "https://example.invalid")!, hardware: [:]))
        ledger.trim(7 * 86400)
        XCTAssertNil(ledger.days[0])
        XCTAssertNotNil(ledger.days[1])
    }

    func testShortVisitAndAmbiguousOutcomes() async throws {
        try await MainActor.run {
            let suite = UUID().uuidString
            let defaults = UserDefaults(suiteName: suite)!
            defer { defaults.removePersistentDomain(forName: suite) }
            var time = 86400.0
            let usage = ClientUsage(defaults: defaults, clock: { time })
            usage.configure(endpoint: { nil }, version: "1", hardware: { [:] }, digest: { String($0.hashValue) })
            let owner = ObjectIdentifier(usage)
            func state() throws -> UsageLedger {
                try JSONDecoder().decode(UsageLedger.self, from: XCTUnwrap(defaults.data(forKey: "clientUsageLocalV1")))
            }
            usage.select(owner)
            usage.focus(true)
            XCTAssertEqual(try state().nextUpload, time + 30)
            usage.sent(owner, chat: "a", id: "1")
            usage.outcome(owner, chat: "a", after: "other", id: "2", result: .completed)
            time += 5
            usage.focus(false)
            XCTAssertLessThanOrEqual(try state().nextUpload, time)
            time += 1801
            usage.outcome(owner, chat: "a", after: "1", id: "3", result: .completed)
            usage.sent(owner, chat: "a", id: "4")
            usage.select(nil)
            usage.outcome(owner, chat: "a", after: "4", id: "5", result: .completed)
            XCTAssertEqual(try state().days[1]?.turns_completed, 0)
        }
    }

    func testEligibilityCountsAndOptOut() async throws {
        try await MainActor.run {
            let suite = UUID().uuidString
            let defaults = UserDefaults(suiteName: suite)!
            defer { defaults.removePersistentDomain(forName: suite) }
            let usage = ClientUsage(defaults: defaults)
            let owner = ObjectIdentifier(usage)
            usage.configure(endpoint: { nil }, version: "1", hardware: { [:] }, digest: { String($0.hashValue) })
            usage.focus(true)
            XCTAssertNil(defaults.data(forKey: "clientUsageLocalV1"))
            usage.select(owner)
            usage.focus(true)
            usage.focus(false)
            usage.focus(true)
            usage.conversation(owner, chat: "private-chat", created: false)
            for _ in 0..<2 {
                usage.sent(owner, chat: "private-chat", id: "local-message")
                usage.outcome(owner, chat: "private-chat", after: "local-message", id: "reply", result: .completed)
            }
            let data = try XCTUnwrap(defaults.data(forKey: "clientUsageLocalV1"))
            XCTAssertFalse(String(decoding: data, as: UTF8.self).contains("private-chat"))
            let before = try JSONDecoder().decode(UsageLedger.self, from: data)
            let row = try XCTUnwrap(before.days.values.first)
            XCTAssertEqual(row.launches, 1)
            XCTAssertEqual(row.returns, 1)
            XCTAssertEqual(row.sessions_with_turns, 1)
            XCTAssertEqual(row.turns_sent, 1)
            XCTAssertEqual(row.turns_completed, 1)
            XCTAssertEqual(row.chats.count, 1)
            usage.setEnabled(false)
            usage.sent(owner, chat: "private-chat", id: "second")
            usage.tick()
            XCTAssertNil(defaults.data(forKey: "clientUsageLocalV1"))
            XCTAssertFalse(ClientUsage(defaults: defaults).enabled)
            usage.setEnabled(true)
            usage.select(owner)
            let after = try JSONDecoder().decode(UsageLedger.self, from: XCTUnwrap(defaults.data(forKey: "clientUsageLocalV1")))
            XCTAssertNotEqual(before.key, after.key)
            XCTAssertEqual(after.days.values.first?.turns_sent, 0)
        }
    }
    @MainActor
    func testTemporarySigningFailureRetriesOnlyWhileEnabled() async {
        let suite = UUID().uuidString
        let defaults = UserDefaults(suiteName: suite)!
        defer { defaults.removePersistentDomain(forName: suite) }
        var time = 86400.0
        let usage = ClientUsage(defaults: defaults, clock: { time })
        var checks = 0
        var calls = 0
        usage.configure(endpoint: {
            checks += 1
            return checks == 1 ? nil : URL(string: "https://example.invalid")
        }, version: "1", hardware: { [:] }, digest: { _ in "synthetic" })
        usage.select(ObjectIdentifier(usage)) { _ in
            calls += 1
            throw URLError(.badServerResponse)
        }
        usage.focus(true)
        XCTAssertEqual(checks, 0)
        time += 31
        usage.tick()
        XCTAssertEqual(checks, 1)
        XCTAssertEqual(calls, 0)
        time += 30
        usage.tick()
        for _ in 0..<50 where calls == 0 { await Task.yield() }
        XCTAssertEqual(checks, 2)
        XCTAssertEqual(calls, 1)
        usage.setEnabled(false)
        time += 86400
        usage.tick()
        XCTAssertEqual(checks, 2)
        XCTAssertEqual(calls, 1)
    }

    @MainActor
    func testUnavailableAssistantDoesNotDeferDueReportForAnHour() async throws {
        let suite = UUID().uuidString
        let defaults = UserDefaults(suiteName: suite)!
        defer { defaults.removePersistentDomain(forName: suite) }
        var time = 86400.0
        let usage = ClientUsage(defaults: defaults, clock: { time })
        usage.configure(endpoint: { URL(string: "https://example.invalid") }, version: "1",
                        hardware: { [:] }, digest: { _ in "synthetic" })
        let owner = ObjectIdentifier(usage)
        var calls = 0
        func nextUpload() throws -> Double {
            try JSONDecoder().decode(UsageLedger.self, from: XCTUnwrap(defaults.data(forKey: "clientUsageLocalV1"))).nextUpload
        }
        usage.select(owner) { _ in
            calls += 1
            throw ClientUsage.AuthorizationError.noConnection
        }
        usage.focus(true)
        time += 31
        usage.tick()
        for _ in 0..<50 where calls == 0 { await Task.yield() }
        XCTAssertEqual(calls, 1)
        XCTAssertLessThanOrEqual(try nextUpload(), time)
        usage.select(owner) { _ in
            calls += 1
            throw URLError(.badServerResponse)
        }
        for _ in 0..<50 where calls < 2 { await Task.yield() }
        XCTAssertEqual(calls, 2)
        XCTAssertEqual(try nextUpload(), time + 3600)
        usage.setEnabled(false)
        usage.tick()
        XCTAssertNil(defaults.data(forKey: "clientUsageLocalV1"))
    }
}
