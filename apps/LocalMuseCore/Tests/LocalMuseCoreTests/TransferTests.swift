// Files through the relay, a few at a time (B4): the queue that holds the rest, a busy assistant asked again,
// and the progress an upload reports.
import XCTest
@testable import LocalMuseCore

final class TransferTests: XCTestCase {
    /// Counts transfers running at once.
    final class Meter: @unchecked Sendable {
        let lock = NSLock()
        var now = 0, most = 0, order: [Int] = []
        func enter(_ i: Int) { lock.withLock { now += 1; most = max(most, now); order.append(i) } }
        func leave() { lock.withLock { now -= 1 } }
    }

    func testAtMostFourAtOnceAndTheRestWaitTheirTurnInOrder() async throws {
        let q = TransferQueue(limit: 4)
        let meter = Meter()
        // Four hold their turn; six more queue up, one after another.
        for _ in 0..<4 { try await q.acquire() }
        XCTAssertEqual(q.active, 4)
        var waiting: [Task<Void, Error>] = []
        for i in 0..<6 {
            waiting.append(Task {
                try await q.acquire()
                meter.enter(i)
            })
            try await until { q.queued == i + 1 }
        }
        XCTAssertTrue(meter.order.isEmpty, "the rest wait")
        // Each turn given back goes to the one that has waited longest, and never more than four at once.
        for i in 0..<6 {
            q.release()
            try await until { meter.lock.withLock { meter.order.count } == i + 1 }
            XCTAssertEqual(q.active, 4)
        }
        for t in waiting { try await t.value }
        XCTAssertEqual(meter.order, Array(0..<6), "first come, first served")
        XCTAssertEqual(q.queued, 0)
        for _ in 0..<4 { q.release() }
        XCTAssertEqual(q.active, 0)
    }

    private func until(_ done: () -> Bool) async throws {
        let deadline = Date().addingTimeInterval(5)
        while !done() {
            guard Date() < deadline else { return XCTFail("timed out") }
            try await Task.sleep(nanoseconds: 2_000_000)
        }
    }

    func testClosingFailsTheWaitingAndCancellingLeavesTheQueue() async throws {
        let q = TransferQueue(limit: 1)
        try await q.acquire()
        let cancelled = Task { try await q.acquire() }
        let failed = Task { try await q.acquire() }
        try await Task.sleep(nanoseconds: 100_000_000)
        XCTAssertEqual(q.queued, 2)
        cancelled.cancel()
        do { try await cancelled.value; XCTFail("got a turn") } catch is CancellationError {}
        XCTAssertEqual(q.queued, 1)
        q.close()
        do { try await failed.value; XCTFail("got a turn") } catch let e as ConnectionError { XCTAssertEqual(e, .closed) }
        do { try await q.acquire(); XCTFail("got a turn after close") } catch let e as ConnectionError { XCTAssertEqual(e, .closed) }
    }

    func testATransferCancelledBeforeItQueuesDoesNotWait() async throws {
        let q = TransferQueue(limit: 1)
        try await q.acquire()
        let early = Task {
            withUnsafeCurrentTask { $0?.cancel() } // cancelled before it reaches the queue
            try await q.acquire()
        }
        do { try await early.value; XCTFail("got a turn") } catch is CancellationError {}
        XCTAssertEqual(q.queued, 0)
    }

    func testABusyAssistantIsAskedAgainAndOtherErrorsAreNot() async throws {
        var tries = 0
        let ok: Int = try await Transfers.retryingBusy(waits: [0.01, 0.01]) {
            tries += 1
            if tries < 3 { throw ConnectionError.rpc(code: 429, message: "busy") }
            return 7
        }
        XCTAssertEqual(ok, 7)
        XCTAssertEqual(tries, 3)

        tries = 0
        do {
            _ = try await Transfers.retryingBusy(waits: [0.01]) { () async throws -> Int in
                tries += 1
                throw ConnectionError.rpc(code: 429, message: "busy")
            }
            XCTFail("no error")
        } catch let e as ConnectionError { XCTAssertEqual(e, .rpc(code: 429, message: "busy")) }
        XCTAssertEqual(tries, 2, "once, then as many times as there are waits")

        tries = 0
        do {
            _ = try await Transfers.retryingBusy(waits: [0.01]) { () async throws -> Int in
                tries += 1
                throw ConnectionError.rpc(code: 404, message: "gone")
            }
            XCTFail("no error")
        } catch {}
        XCTAssertEqual(tries, 1)
    }

    func testErrorsAreWordedPlainlyWithTheirStatus() {
        XCTAssertEqual(Transfers.error(status: 413, message: "payload_too_large", upload: true),
                       .rpc(code: 413, message: "That file is too big to send. Files can be up to 25 MB."))
        XCTAssertEqual(Transfers.error(status: 500, message: "Internal error", upload: true),
                       .rpc(code: 500, message: "Couldn't send the file. Try again."))
        XCTAssertEqual(Transfers.error(status: 400, message: "The upload is bigger than it said", upload: true),
                       .rpc(code: 400, message: "The upload is bigger than it said"), "a sentence from the assistant is kept")
        XCTAssertEqual(Transfers.error(status: 404, message: "Not found", upload: false, notFound: "Attachment not found"),
                       .rpc(code: 404, message: "Attachment not found"))
        for e in [Transfers.error(status: 413, message: nil, upload: true), Transfers.badAnswer(upload: true), Transfers.badAnswer(upload: false)] {
            XCTAssertFalse(e.localizedDescription.contains("Bad answer"))
            XCTAssertFalse(e.localizedDescription.contains("failed ("))
        }
        XCTAssertEqual(ConnectionError.closed.localizedDescription, "The connection dropped. Trying again…")
    }

    func testAnUploadReportsItsProgressAsTheBytesGoOut() async throws {
        final class Seen: @unchecked Sendable { let lock = NSLock(); var values: [Double] = [] }
        let seen = Seen()
        let ch = StandInFileChannel()
        ch.sent = { c in
            if c.bytesSent == 3 * ChannelFiles.chunkBytes {
                c.answer(#"{"ok":true,"attachment":{"id":"a1","name":"x","mime":"x/y","size":196608,"kind":"file","createdAt":1}}"#)
            }
        }
        _ = try await ChannelFiles.upload(Data(count: 3 * ChannelFiles.chunkBytes), name: "x", mime: "x/y", over: ch,
                                          progress: { p in seen.lock.withLock { seen.values.append(p) } })
        let values = seen.lock.withLock { seen.values }
        XCTAssertEqual(values.count, 3)
        XCTAssertEqual(values.last, 1)
        XCTAssertEqual(values, values.sorted())
    }
}
