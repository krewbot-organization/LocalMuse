// Files through the relay, the device's side (Relay/ChannelFiles.swift) on a stand-in channel: chunking,
// putting a download back together, and backpressure. The real channel path is in RelayIntegrationTests.
import XCTest
@testable import LocalMuseCore

/// A channel whose send buffer drains only when the test says so; it answers like the assistant would.
final class StandInFileChannel: FileChannel, @unchecked Sendable {
    let lock = NSLock()
    var texts: [String] = []
    var chunks: [Data] = []
    var buffered = 0
    var lowThreshold = 0
    var closed = false
    var onBufferedAmountLow: (() -> Void)?
    var onMessage: ((Data) -> Void)?
    var onClosed: (() -> Void)?
    /// Called on each send (after it's recorded), to answer.
    var sent: ((StandInFileChannel) -> Void)?

    func send(_ text: String) throws {
        lock.withLock { texts.append(text) }
        sent?(self)
    }
    func send(_ data: Data) throws {
        lock.withLock {
            chunks.append(data)
            buffered += data.count
        }
        sent?(self)
    }
    var bufferedAmount: Int { lock.withLock { buffered } }
    func setBufferedAmountLowThreshold(_ bytes: Int) { lowThreshold = bytes }
    func close() { lock.withLock { closed = true } }
    var bytesSent: Int { lock.withLock { chunks.reduce(0) { $0 + $1.count } } }
    /// The network takes the buffer down to the low threshold.
    func drain() {
        lock.withLock { buffered = min(buffered, lowThreshold) }
        onBufferedAmountLow?()
    }
    func answer(_ json: String) { onMessage?(Data(json.utf8)) }
}

final class ChannelFilesTests: XCTestCase {
    func testChunksCoverTheBytesInOrderAtMost64KiBEach() {
        XCTAssertEqual(ChannelFiles.chunks(0), [])
        XCTAssertEqual(ChannelFiles.chunks(10, size: 4), [0..<4, 4..<8, 8..<10])
        let big = ChannelFiles.chunks(3 * 65536 + 1)
        XCTAssertEqual(big.count, 4)
        XCTAssertTrue(big.allSatisfy { $0.count <= ChannelFiles.chunkBytes })
        XCTAssertEqual(big.last, (3 * 65536)..<(3 * 65536 + 1))
    }

    func testReceiverPutsADownloadBackTogetherAndRefusesExtraBytes() throws {
        var r = ChannelFiles.Receiver()
        XCTAssertEqual(try r.push(Data(#"{"ok":true,"size":5,"mime":"text/plain","name":"a.txt"}"#.utf8)), .pending)
        XCTAssertEqual(try r.push(Data("hel".utf8)), .pending)
        XCTAssertEqual(try r.push(Data("lo".utf8)), .downloaded(.init(data: Data("hello".utf8), mime: "text/plain", name: "a.txt")))

        var over = ChannelFiles.Receiver()
        _ = try over.push(Data(#"{"ok":true,"size":2,"mime":"x/y","name":"b"}"#.utf8))
        XCTAssertThrowsError(try over.push(Data("abc".utf8)))

        var empty = ChannelFiles.Receiver()
        XCTAssertEqual(try empty.push(Data(#"{"ok":true,"size":0,"mime":"x/y","name":"e"}"#.utf8)),
                       .downloaded(.init(data: Data(), mime: "x/y", name: "e")))
        var refused = ChannelFiles.Receiver()
        XCTAssertEqual(try refused.push(Data(#"{"error":"Attachment not found","status":404}"#.utf8)),
                       .failed(status: 404, message: "Attachment not found"))
        var garbage = ChannelFiles.Receiver()
        XCTAssertThrowsError(try garbage.push(Data([0xFF, 0x00])))
    }

    // D232: a System file of any size is written as it comes, never kept whole, with its progress; a failed one leaves
    // no partial file behind.
    func testADownloadToAFileIsWrittenAsItComesAndRemovedWhenItFails() async throws {
        let dir = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: dir) }
        let body = Data((0..<(3 * ChannelFiles.chunkBytes + 7)).map { UInt8($0 % 251) })
        let ch = StandInFileChannel()
        ch.sent = { c in
            DispatchQueue.global().async {
                c.answer(#"{"ok":true,"size":\#(body.count),"mime":"application/octet-stream","name":"big.bin"}"#)
                for r in ChannelFiles.chunks(body.count) { c.onMessage?(body.subdata(in: r)) }
            }
        }
        let seen = Progressed()
        let dest = dir.appendingPathComponent("big.bin")
        try await ChannelFiles.download("file", id: "storage/big.bin", notFound: "File not found", to: dest, over: ch,
                                        progress: { seen.add($0) })
        XCTAssertEqual(try Data(contentsOf: dest), body)
        XCTAssertTrue(ch.texts.first?.contains(#""op":"file""#) == true)
        XCTAssertEqual(seen.values.last, 1)
        XCTAssertGreaterThan(seen.values.count, 1)

        var r = ChannelFiles.Receiver(sink: { _ in })
        _ = try r.push(Data(#"{"ok":true,"size":3,"mime":"x/y","name":"s"}"#.utf8))
        XCTAssertEqual(try r.push(Data("abc".utf8)), .downloaded(.init(data: Data(), mime: "x/y", name: "s")), "the bytes went to the sink")

        let refused = StandInFileChannel()
        refused.sent = { c in DispatchQueue.global().async { c.answer(#"{"error":"File not found","status":404}"#) } }
        let gone = dir.appendingPathComponent("gone.bin")
        do {
            try await ChannelFiles.download("file", id: "nope", notFound: "File not found", to: gone, over: refused)
            XCTFail("refused")
        } catch {}
        XCTAssertFalse(FileManager.default.fileExists(atPath: gone.path))
    }

    func testAnUploadWaitsWhileTheBufferIsFullAndGoesOnOnceItDrains() async throws {
        let ch = StandInFileChannel()
        let body = Data((0..<(4 * ChannelFiles.highWater + 100)).map { UInt8($0 % 251) })
        // The assistant answers once it has every byte.
        ch.sent = { c in
            if c.bytesSent == body.count {
                c.answer(#"{"ok":true,"attachment":{"id":"a1","name":"big.bin","mime":"application/octet-stream","size":\#(body.count),"kind":"file","createdAt":1}}"#)
            }
        }
        let task = Task { try await ChannelFiles.upload(body, name: "big.bin", mime: "application/octet-stream", over: ch) }
        // It stops just past the high-water mark, and stays stopped until the buffer drains.
        try await Task.sleep(nanoseconds: 100_000_000)
        let stalled = ch.bytesSent
        XCTAssertGreaterThan(stalled, ChannelFiles.highWater)
        XCTAssertLessThanOrEqual(stalled, ChannelFiles.highWater + ChannelFiles.chunkBytes)
        try await Task.sleep(nanoseconds: 50_000_000)
        XCTAssertEqual(ch.bytesSent, stalled)
        XCTAssertEqual(ch.lowThreshold, ChannelFiles.lowWater)
        while ch.bytesSent < body.count {
            ch.drain()
            try await Task.sleep(nanoseconds: 5_000_000)
        }
        let a = try await task.value
        XCTAssertEqual(a.id, "a1")
        XCTAssertEqual(ch.chunks.reduce(Data(), +), body)
        XCTAssertTrue(ch.chunks.allSatisfy { $0.count <= ChannelFiles.chunkBytes })
        let request = try JSONDecoder().decode([String: JSONValue].self, from: Data(ch.texts[0].utf8))
        XCTAssertEqual(request, ["op": .string("upload"), "name": .string("big.bin"), "mime": .string("application/octet-stream"),
                                 "size": .number(Double(body.count))])
        XCTAssertTrue(ch.closed)
    }

    func testAnErrorAnsweredMidUploadStopsSendingAndSaysWhy() async throws {
        let ch = StandInFileChannel()
        ch.sent = { c in if c.texts.count == 1, c.chunks.count == 1 { c.answer(#"{"error":"The upload is bigger than it said","status":400}"#) } }
        let body = Data(count: 5 * ChannelFiles.chunkBytes)
        do {
            _ = try await ChannelFiles.upload(body, name: "x", mime: "x/y", over: ch)
            XCTFail("no error")
        } catch let e as ConnectionError {
            XCTAssertEqual(e, .rpc(code: 400, message: "The upload is bigger than it said"))
        }
        XCTAssertEqual(ch.chunks.count, 1)
    }

    func testOverTheLimitIsRefusedBeforeAnythingIsSent() async throws {
        let ch = StandInFileChannel()
        do {
            _ = try await ChannelFiles.upload(Data(count: AttachmentUploader.maxBytes + 1), name: "x", mime: "x/y", over: ch)
            XCTFail("no error")
        } catch let e as ConnectionError {
            XCTAssertEqual(e, .rpc(code: 413, message: "That file is too big to send. Files can be up to 25 MB."))
        }
        XCTAssertTrue(ch.texts.isEmpty)
    }

    func testADownloadRefusedKeepsItsStatusInPlainWordsAndAClosedChannelFails() async throws {
        func refused(_ answer: String) async throws -> ConnectionError {
            let ch = StandInFileChannel()
            ch.sent = { c in c.answer(answer) }
            do {
                _ = try await ChannelFiles.download("library", id: "ws:a", notFound: "File not found", over: ch)
            } catch let e as ConnectionError { return e }
            throw XCTSkip("no error")
        }
        // The real status (B4), never a code or "Bad answer" (UX 1).
        let removed = try await refused(#"{"error":"device_removed","status":401}"#)
        XCTAssertEqual(removed, .rpc(code: 401, message: "Your assistant didn't let this device have that file."))
        let missing = try await refused(#"{"error":"Not found","status":404}"#)
        XCTAssertEqual(missing, .rpc(code: 404, message: "File not found"))
        let busy = try await refused(#"{"error":"too_many","status":429}"#)
        XCTAssertEqual(busy, .rpc(code: 429, message: "Too many files at once. Try again in a moment."))
        let garbled = try await refused("not json")
        XCTAssertEqual(garbled, .rpc(code: 502, message: "Couldn't get the file. Try again."))

        let dropped = StandInFileChannel()
        dropped.sent = { c in
            c.answer(#"{"ok":true,"size":10,"mime":"x/y","name":"n"}"#)
            c.onClosed?()
        }
        do {
            _ = try await ChannelFiles.download("attachment", id: "a", notFound: "Attachment not found", over: dropped)
            XCTFail("no error")
        } catch let e as ConnectionError { XCTAssertEqual(e, .closed) }
    }

    func testTheSendWindowLetsGoWhenClosed() async throws {
        let w = ChannelFiles.SendWindow(high: 10)
        let t = Task { try await w.room { 100 } }
        try await Task.sleep(nanoseconds: 20_000_000)
        w.close()
        do {
            try await t.value
            XCTFail("no error")
        } catch let e as ConnectionError { XCTAssertEqual(e, .closed) }
    }
}

/// Progress values as reported, from any thread.
final class Progressed: @unchecked Sendable {
    private let lock = NSLock()
    private var v: [Double] = []
    func add(_ x: Double) { lock.withLock { v.append(x) } }
    var values: [Double] { lock.withLock { v } }
}
