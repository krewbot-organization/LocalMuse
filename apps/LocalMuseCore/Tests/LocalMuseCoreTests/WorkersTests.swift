// Workers in the apps (workers D8, D17, D18): the list follows worker.upserted / worker.deleted, running ones
// first; the badge counts the running ones; a chat knows its workers (their cards show in it).
import XCTest
@testable import LocalMuseCore

@MainActor
final class WorkersTests: XCTestCase {
    private func event(_ json: [String: Any]) throws -> EventEnvelope {
        try JSONDecoder().decode(EventEnvelope.self, from: JSONSerialization.data(withJSONObject: json))
    }
    private func upserted(_ id: String, chat: String, state: String, startedAt: Int) throws -> EventEnvelope {
        try event(["type": "worker.upserted",
                   "worker": ["id": id, "title": id, "chatId": chat, "state": state, "startedAt": startedAt]])
    }

    func testTheListFollowsItsEventsRunningFirstThenNewest() throws {
        let s = Session(credentials: ServerCredentials(serverId: "s1", name: "Muse", token: "t", addresses: ["wss://192.0.2.1:47111"],
                                                       fingerprint: "f", deviceId: "d1"))
        s.apply(try upserted("old-done", chat: "c1", state: "done", startedAt: 1))
        s.apply(try upserted("new-done", chat: "c2", state: "done", startedAt: 3))
        s.apply(try upserted("running", chat: "c1", state: "running", startedAt: 2))
        XCTAssertEqual(s.workers.map(\.id), ["running", "new-done", "old-done"])
        XCTAssertEqual(s.runningWorkers, 1)
        XCTAssertEqual(s.workerIds(of: "c1"), ["running", "old-done"])

        // It ends: the same row, now done, in its place by start.
        s.apply(try upserted("running", chat: "c1", state: "done", startedAt: 2))
        XCTAssertEqual(s.workers.map(\.id), ["new-done", "running", "old-done"])
        XCTAssertEqual(s.runningWorkers, 0)

        s.apply(try event(["type": "worker.deleted", "workerId": "old-done"]))
        XCTAssertEqual(s.workers.map(\.id), ["new-done", "running"])
    }

    /// D21: the open transcript is the one the server sends; closing one another replaced changes nothing.
    func testTheWatchedTranscriptIsTheLastOpened() {
        let s = Session(credentials: ServerCredentials(serverId: "s1", name: "Muse", token: "t", addresses: ["wss://192.0.2.1:47111"],
                                                       fingerprint: "f", deviceId: "d1"))
        s.watchWorker("a", open: true)
        s.watchWorker("b", open: true)
        s.watchWorker("a", open: false)
        XCTAssertEqual(s.watchedWorker, "b")
        s.watchWorker("b", open: false)
        XCTAssertNil(s.watchedWorker)
    }

    private func session() -> Session {
        Session(credentials: ServerCredentials(serverId: "s1", name: "Muse", token: "t", addresses: ["wss://192.0.2.1:47111"],
                                               fingerprint: "f", deviceId: "d1"))
    }

    /// D39: a worker waiting for its slot is listed with the running ones, ahead of finished ones.
    func testAWaitingWorkerIsListedWithTheRunningOnes() throws {
        let s = session()
        s.apply(try upserted("done", chat: "c1", state: "done", startedAt: 3))
        s.apply(try upserted("waiting", chat: "c1", state: "waiting", startedAt: 2))
        XCTAssertEqual(s.workers.map(\.id), ["waiting", "done"])
        XCTAssertTrue(s.workers[0].unended)
        XCTAssertEqual(s.runningWorkers, 0)
    }

    /// D37: a cut-off worker's rerun is the newest of its chat with its title; another chat's or title's isn't.
    func testARerunIsFoundByItsChatAndTitle() throws {
        let s = session()
        s.apply(try upserted("old", chat: "c1", state: "running", startedAt: 1))
        let old = s.workers[0]
        s.apply(try event(["type": "worker.deleted", "workerId": "old"]))
        s.apply(try upserted("other-chat", chat: "c2", state: "running", startedAt: 2))
        s.apply(try event(["type": "worker.upserted",
                           "worker": ["id": "other-title", "title": "x", "chatId": "c1", "state": "running", "startedAt": 2]]))
        XCTAssertNil(s.rerun(of: old))
        s.apply(try event(["type": "worker.upserted",
                           "worker": ["id": "rerun", "title": "old", "chatId": "c1", "state": "running", "startedAt": 3]]))
        XCTAssertEqual(s.rerun(of: old)?.id, "rerun")
    }

    /// D20: a schedule's newest run while Workers lists it.
    func testAScheduleKnowsItsNewestRun() throws {
        let s = session()
        for (id, at) in [("r1", 1), ("r2", 2)] {
            s.apply(try event(["type": "worker.upserted",
                               "worker": ["id": id, "title": "Mail", "chatId": "c1", "scheduleId": "s1", "state": "done", "startedAt": at]]))
        }
        XCTAssertEqual(s.lastRun(of: "s1")?.id, "r2")
        XCTAssertNil(s.lastRun(of: "s2"))
    }

    /// D42: a schedule's runs are one row, where its first run is (an unended one first) and showing it; a chat's
    /// workers and a schedule's only run are a row each. Each run keeps its result.
    func testAScheduleRunsAreOneRowWhereItsFirstRunIs() throws {
        let s = session()
        func run(_ id: String, _ schedule: String?, _ state: String, _ at: Int, result: String? = nil) throws {
            var w: [String: Any] = ["id": id, "title": id, "chatId": "c1", "state": state, "startedAt": at]
            if let schedule { w["scheduleId"] = schedule }
            if let result { w["result"] = result }
            s.apply(try event(["type": "worker.upserted", "worker": w]))
        }
        try run("resy1", "resy", "done", 1, result: "no change")
        try run("chat", nil, "done", 2)
        try run("resy2", "resy", "done", 3, result: "no change")
        try run("once", "other", "done", 4)
        XCTAssertEqual(s.workerGroups.map(\.first.id), ["once", "resy2", "chat"])
        XCTAssertEqual(s.workerGroups[1].runs.map(\.id), ["resy2", "resy1"])
        XCTAssertEqual(s.workerGroups[1].runs.last?.result, "no change")
        XCTAssertEqual(s.workerGroups[0].runs.count, 1)

        // A new run starts: the row moves up with it and shows it running.
        try run("resy3", "resy", "running", 5)
        XCTAssertEqual(s.workerGroups.map(\.first.id), ["resy3", "once", "chat"])
        XCTAssertEqual(s.workerGroups[0].first.state, .running)
        XCTAssertEqual(s.runs(of: "resy").map(\.id), ["resy3", "resy2", "resy1"])
    }
}
