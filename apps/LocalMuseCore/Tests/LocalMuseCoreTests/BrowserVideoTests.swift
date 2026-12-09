// The cloud live browser as video (design §14, 2026-12-04): RTP from the server's track back into pictures with
// VideoToolbox, a lost packet NACKed at once and filled by its RTX copy, a hole given up with a key frame request;
// the last picture shown at once (dimmed) when a live view opens again; input sent without waiting, in order.
import CoreMedia
import CoreVideo
@testable import LocalMuseCore
import VideoToolbox
import XCTest
import ImageIO
import CoreGraphics

final class BrowserVideoTests: XCTestCase {
    /// Frames as the server sends them: H.264 (baseline, no B-frames) in NAL units, SPS and PPS before a key frame.
    static func encode(frames: Int, width: Int = 320, height: Int = 240) throws -> [[Data]] {
        var session: VTCompressionSession?
        XCTAssertEqual(VTCompressionSessionCreate(allocator: nil, width: Int32(width), height: Int32(height), codecType: kCMVideoCodecType_H264,
                                                  encoderSpecification: nil, imageBufferAttributes: nil, compressedDataAllocator: nil,
                                                  outputCallback: nil, refcon: nil, compressionSessionOut: &session), noErr)
        let s = try XCTUnwrap(session)
        defer { VTCompressionSessionInvalidate(s) }
        VTSessionSetProperty(s, key: kVTCompressionPropertyKey_RealTime, value: kCFBooleanTrue)
        VTSessionSetProperty(s, key: kVTCompressionPropertyKey_ProfileLevel, value: kVTProfileLevel_H264_Baseline_AutoLevel)
        VTSessionSetProperty(s, key: kVTCompressionPropertyKey_AllowFrameReordering, value: kCFBooleanFalse)
        let out = Locked<[[Data]]>([])
        for i in 0..<frames {
            var pb: CVPixelBuffer?
            CVPixelBufferCreate(nil, width, height, kCVPixelFormatType_32BGRA, nil, &pb)
            let buffer = try XCTUnwrap(pb)
            CVPixelBufferLockBaseAddress(buffer, [])
            memset(CVPixelBufferGetBaseAddress(buffer), Int32(40 + i * 30), CVPixelBufferGetDataSize(buffer))
            CVPixelBufferUnlockBaseAddress(buffer, [])
            let props = i == 0 ? [kVTEncodeFrameOptionKey_ForceKeyFrame: true] as CFDictionary : nil
            VTCompressionSessionEncodeFrame(s, imageBuffer: buffer, presentationTimeStamp: CMTime(value: CMTimeValue(i), timescale: 30),
                                            duration: .invalid, frameProperties: props, infoFlagsOut: nil) { status, _, sample in
                guard status == noErr, let sample else { return }
                out.mutate { $0.append(Self.nalUnits(sample)) }
            }
            VTCompressionSessionCompleteFrames(s, untilPresentationTimeStamp: .invalid)
        }
        return out.value
    }

    private static func nalUnits(_ sample: CMSampleBuffer) -> [Data] {
        var nals: [Data] = []
        let attachments = CMSampleBufferGetSampleAttachmentsArray(sample, createIfNecessary: false) as? [[CFString: Any]]
        let key = !(attachments?.first?[kCMSampleAttachmentKey_NotSync] as? Bool ?? false)
        if key, let format = CMSampleBufferGetFormatDescription(sample) {
            for i in 0..<2 {
                var p: UnsafePointer<UInt8>?
                var n = 0
                CMVideoFormatDescriptionGetH264ParameterSetAtIndex(format, parameterSetIndex: i, parameterSetPointerOut: &p, parameterSetSizeOut: &n,
                                                                   parameterSetCountOut: nil, nalUnitHeaderLengthOut: nil)
                if let p { nals.append(Data(bytes: p, count: n)) }
            }
        }
        guard let block = CMSampleBufferGetDataBuffer(sample) else { return nals }
        var avcc = Data(count: CMBlockBufferGetDataLength(block))
        avcc.withUnsafeMutableBytes { _ = CMBlockBufferCopyDataBytes(block, atOffset: 0, dataLength: $0.count, destination: $0.baseAddress!) }
        var i = 0
        while i + 4 <= avcc.count {
            let len = Int(avcc[i]) << 24 | Int(avcc[i + 1]) << 16 | Int(avcc[i + 2]) << 8 | Int(avcc[i + 3])
            nals.append(avcc.subdata(in: (i + 4)..<(i + 4 + len)))
            i += 4 + len
        }
        return nals
    }

    /// As server/src/relay/video-track.ts packs them: one NAL per packet, FU-A above 1100 bytes, the marker on the
    /// frame's last.
    static func packets(_ frames: [[Data]], firstSeq: UInt16 = 65_530) -> [Data] {
        var seq = firstSeq
        var out: [Data] = []
        for (f, nals) in frames.enumerated() {
            var payloads: [Data] = []
            for n in nals {
                if n.count <= 1100 { payloads.append(n); continue }
                let h = n[n.startIndex]
                var at = n.startIndex + 1
                while at < n.endIndex {
                    let end = min(at + 1098, n.endIndex)
                    let start: UInt8 = at == n.startIndex + 1 ? 0x80 : 0
                    let last: UInt8 = end == n.endIndex ? 0x40 : 0
                    var fu = Data([(h & 0xe0) | 28, (h & 0x1f) | start | last])
                    fu.append(n[at..<end])
                    payloads.append(fu)
                    at = end
                }
            }
            for (i, p) in payloads.enumerated() {
                let marker: UInt8 = i == payloads.count - 1 ? 0x80 : 0
                var ts = UInt32(f * 3000).bigEndian
                var rtp = Data([0x80, marker | 96, UInt8(seq >> 8), UInt8(seq & 0xff)])
                rtp.append(Data(bytes: &ts, count: 4))
                rtp.append(contentsOf: [0, 0, 0, 1] as [UInt8])
                rtp.append(p)
                out.append(rtp)
                seq = seq &+ 1
            }
        }
        return out
    }

    /// The RTX copy of a packet (RFC 4588): payload type 97, its own sequence, the original's first.
    static func rtx(_ p: Data, seq: UInt16) -> Data {
        let marker: UInt8 = p[1] & 0x80
        var r = Data([0x80, marker | 97, UInt8(seq >> 8), UInt8(seq & 0xff)])
        r.append(p[4..<12])
        r.append(contentsOf: [p[2], p[3]])
        r.append(p[12...])
        return r
    }

    func testALostPacketIsNackedAtOnceAndItsCopyCompletesThePicture() throws {
        let frames = try Self.encode(frames: 3)
        let packets = Self.packets(frames)
        XCTAssertGreaterThan(packets.count, 3)
        let sent = Locked<[Data]>([])
        let video = BrowserVideo(send: { d in sent.mutate { $0.append(d) } })
        defer { video.close() }
        let pictures = Locked<[CGImage]>([])
        video.onFrame = { image in pictures.mutate { $0.append(image) } }
        // The key frame's second packet is lost (sequence numbers wrap around meanwhile).
        let lost = 1
        for (i, p) in packets.enumerated() where i != lost { video.receive(p) }
        video.drain()
        let nack = try XCTUnwrap(sent.value.first { $0[1] == 205 }, "no NACK for the gap")
        let lostSeq = UInt16(packets[lost][2]) << 8 | UInt16(packets[lost][3])
        XCTAssertEqual(UInt16(nack[12]) << 8 | UInt16(nack[13]), lostSeq)
        XCTAssertTrue(pictures.value.isEmpty, "a picture decoded with a packet missing")
        video.receive(Self.rtx(packets[lost], seq: 7))
        video.drain()
        let deadline = Date().addingTimeInterval(3)
        while pictures.value.count < 3, Date() < deadline { RunLoop.current.run(until: Date().addingTimeInterval(0.02)) }
        XCTAssertEqual(pictures.value.count, 3)
        XCTAssertEqual(pictures.value.first?.width, 320)
        XCTAssertEqual(pictures.value.first?.height, 240)
        XCTAssertFalse(sent.value.contains { $0[1] == 206 }, "asked for a key frame though nothing was given up")
    }

    func testAHoleNeverFilledIsGivenUpWithAKeyFrameRequest() throws {
        let frames = try Self.encode(frames: 3)
        let packets = Self.packets(frames)
        let sent = Locked<[Data]>([])
        let video = BrowserVideo(send: { d in sent.mutate { $0.append(d) } })
        defer { video.close() }
        let pictures = Locked<Int>(0)
        video.onFrame = { _ in pictures.mutate { $0 += 1 } }
        for (i, p) in packets.enumerated() where i != 1 { video.receive(p) }
        // Asked again meanwhile, then given up: a key frame request.
        let deadline = Date().addingTimeInterval(3)
        while !sent.value.contains(where: { $0[1] == 206 }), Date() < deadline { RunLoop.current.run(until: Date().addingTimeInterval(0.05)) }
        XCTAssertTrue(sent.value.contains { $0[1] == 206 }, "no key frame request")
        XCTAssertGreaterThan(sent.value.filter { $0[1] == 205 }.count, 1, "not asked again before giving up")
        // The frames after the hole aren't shown broken; the next key frame is.
        XCTAssertEqual(pictures.value, 0)
        let next = Self.packets([try Self.encode(frames: 1)[0]], firstSeq: (UInt16(packets.last![2]) << 8 | UInt16(packets.last![3])) &+ 1)
        for p in next { video.receive(p) }
        video.drain()
        let shown = Date().addingTimeInterval(3)
        while pictures.value == 0, Date() < shown { RunLoop.current.run(until: Date().addingTimeInterval(0.02)) }
        XCTAssertEqual(pictures.value, 1)
    }

    func testNalUnitsFromSingleStapAndFuA() {
        let fuStart = Data([0x7c, 0x85, 1, 2])
        let fuEnd = Data([0x7c, 0x45, 3])
        let stap = Data([0x78, 0, 2, 0x67, 9, 0, 1, 0x68])
        XCTAssertEqual(BrowserVideo.nalUnits([stap, Data([0x41, 7]), fuStart, fuEnd]),
                       [Data([0x67, 9]), Data([0x68]), Data([0x41, 7]), Data([0x65, 1, 2, 3])])
    }

    @MainActor
    func testTheLastPictureStaysDimmedForTheNextLiveView() async throws {
        let dir = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: dir) }
        let s = Session(credentials: ServerCredentials(serverId: "s1", name: "Muse", token: "t", addresses: [], fingerprint: "f", deviceId: "d1"),
                        cacheDirectory: dir)
        s.apply(try JSONDecoder().decode(EventEnvelope.self, from: Data("""
            {"type": "browser.frame", "browserId": "b1", "data": "AAAA", "width": 1280, "height": 832}
            """.utf8)))
        XCTAssertEqual(s.browserFrames["b1"]?.live, true)
        await s.unwatchBrowser("b1")
        // The live view closed: its picture stays, not live, so it opens on it at once next time.
        let last = try XCTUnwrap(s.browserFrames["b1"])
        XCTAssertFalse(last.live)
        XCTAssertEqual(last.width, 1280)
        s.apply(try JSONDecoder().decode(EventEnvelope.self, from: Data("""
            {"type": "browser.frame", "browserId": "b1", "data": "AAAA", "width": 1280, "height": 832}
            """.utf8)))
        XCTAssertEqual(s.browserFrames["b1"]?.live, true)
    }

    /// Seen 2026-12-08: three live browsers froze the Mac app, every view decoding every frame on the main thread.
    /// A frame is kept at once; its picture is decoded off the main thread, for that browser's views only, and a
    /// closed browser's late picture is dropped.
    @MainActor
    func testFramesAreDecodedOffTheMainThreadPerBrowser() async throws {
        let dir = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: dir) }
        let s = Session(credentials: ServerCredentials(serverId: "s1", name: "Muse", token: "t", addresses: [], fingerprint: "f", deviceId: "d1"),
                        cacheDirectory: dir)
        s.stop()
        let jpeg = try Self.jpeg(width: 64, height: 40).base64EncodedString()
        func frame(_ id: String) throws {
            s.apply(try JSONDecoder().decode(EventEnvelope.self, from: Data("""
                {"type": "browser.frame", "browserId": "\(id)", "data": "\(jpeg)", "width": 1280, "height": 800}
                """.utf8)))
        }
        try frame("b1"); try frame("b1"); try frame("b1")
        XCTAssertNotNil(s.browserFrames["b1"], "kept at once")
        let slot = s.frameSlot("b1")
        for _ in 0..<200 where slot.picture == nil { try await Task.sleep(for: .milliseconds(10)) }
        let picture = try XCTUnwrap(slot.picture)
        XCTAssertEqual(picture.image?.width, 64, "decoded")
        XCTAssertEqual(picture.width, 1280)
        XCTAssertNotNil(slot.preview)
        XCTAssertNil(s.frameSlot("b2").picture, "another browser's slot is its own")
        XCTAssertTrue(s.frameSlot("b1") === slot, "the same slot for an id")

        // Closed while its frame decodes: the late picture isn't shown.
        try frame("b2")
        s.apply(try JSONDecoder().decode(EventEnvelope.self, from: Data(#"{"type": "browser.closed", "browserId": "b2"}"#.utf8)))
        try await Task.sleep(for: .milliseconds(300))
        XCTAssertNil(s.frameSlot("b2").picture)
        XCTAssertNil(s.browserFrames["b2"])
    }

    private static func jpeg(width: Int, height: Int) throws -> Data {
        let ctx = try XCTUnwrap(CGContext(data: nil, width: width, height: height, bitsPerComponent: 8, bytesPerRow: 0,
                                          space: CGColorSpaceCreateDeviceRGB(), bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue))
        ctx.setFillColor(CGColor(red: 0.2, green: 0.5, blue: 0.8, alpha: 1))
        ctx.fill(CGRect(x: 0, y: 0, width: width, height: height))
        let image = try XCTUnwrap(ctx.makeImage())
        let out = NSMutableData()
        let dest = try XCTUnwrap(CGImageDestinationCreateWithData(out, "public.jpeg" as CFString, 1, nil))
        CGImageDestinationAddImage(dest, image, nil)
        XCTAssertTrue(CGImageDestinationFinalize(dest))
        return out as Data
    }

    /// A quiet live view paused on the server (owner, 2026-12-05): its picture dims under "Paused, tap to resume", and
    /// nothing watches it again (a view opening, a reconnect) until the user resumes it.
    @MainActor
    func testAPausedLiveViewWaitsForATapToResume() async throws {
        let dir = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: dir) }
        let s = Session(credentials: ServerCredentials(serverId: "s1", name: "Muse", token: "t", addresses: [], fingerprint: "f", deviceId: "d1"),
                        cacheDirectory: dir)
        s.stop() // no connection: a call to the server fails at once
        s.apply(try JSONDecoder().decode(EventEnvelope.self, from: Data("""
            {"type": "browser.frame", "browserId": "b1", "data": "AAAA", "width": 1280, "height": 832}
            """.utf8)))
        s.apply(try JSONDecoder().decode(EventEnvelope.self, from: Data(#"{"type": "browser.paused", "browserId": "b1"}"#.utf8)))
        XCTAssertEqual(s.pausedBrowsers, ["b1"])
        XCTAssertEqual(s.browserFrames["b1"]?.live, false, "the last picture stays, dimmed")
        // Another view opening on it doesn't restart the stream (no connection here: a watch would throw).
        try await s.watchBrowser("b1")
        XCTAssertEqual(s.pausedBrowsers, ["b1"])
        // The tap: it watches again (and, with no connection, says so and stays paused).
        do {
            try await s.resumeBrowser("b1")
            XCTFail("resuming watches again")
        } catch {}
        XCTAssertEqual(s.pausedBrowsers, ["b1"])
        await s.unwatchBrowser("b1")
        s.apply(try JSONDecoder().decode(EventEnvelope.self, from: Data(#"{"type": "browser.closed", "browserId": "b1"}"#.utf8)))
        XCTAssertEqual(s.pausedBrowsers, [])
    }

    /// Whether a view is paused is the server's to say: a pause from before a server restart (whose browser ids start
    /// again at b1) or one lifted on another device isn't kept by the app.
    @MainActor
    func testTheServerSaysWhichLiveViewsArePaused() async throws {
        let dir = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: dir) }
        let s = Session(credentials: ServerCredentials(serverId: "s1", name: "Muse", token: "t", addresses: [], fingerprint: "f", deviceId: "d1"),
                        cacheDirectory: dir)
        s.stop()
        func browser(_ id: String, paused: Bool?) -> BrowserInfo {
            BrowserInfo(id: id, chatId: "c1", url: "https://example.com", title: "", takenOver: false, lastUsedAt: 0, paused: paused)
        }
        s.apply(try JSONDecoder().decode(EventEnvelope.self, from: Data(#"{"type": "browser.paused", "browserId": "b1"}"#.utf8)))
        XCTAssertEqual(s.pausedBrowsers, ["b1"])
        // The server restarted: its new b1 streams; b2 is paused there.
        s.adoptBrowsers([browser("b1", paused: false), browser("b2", paused: true)])
        XCTAssertEqual(s.pausedBrowsers, ["b2"])
        // An older server (no paused field) never pauses.
        s.adoptBrowsers([browser("b1", paused: nil)])
        XCTAssertEqual(s.pausedBrowsers, [])
        // Pauses and resumes come with the browser's upserts too.
        let upsert = { (paused: Bool) in
            try JSONDecoder().decode(EventEnvelope.self, from: Data("""
                {"type": "browser.upserted", "browser": {"id": "b1", "chatId": "c1", "url": "https://example.com", "title": "", "takenOver": false, "lastUsedAt": 0, "paused": \(paused)}}
                """.utf8))
        }
        s.apply(try upsert(true))
        XCTAssertEqual(s.pausedBrowsers, ["b1"])
        s.apply(try upsert(false))
        XCTAssertEqual(s.pausedBrowsers, [])
    }

    /// Input goes out without waiting for the last reply, in order, each reply to its own callback.
    @MainActor
    func testInputIsSentWithoutWaitingInOrder() async throws {
        var sentOrder: [String] = []
        var replies: [String: CheckedContinuation<BrowserInputResult, Error>] = [:]
        let q = BrowserInputQueue { input, sent in
            let name = input.key ?? input.text ?? input.kind.rawValue
            sentOrder.append(name)
            sent()
            return try await withCheckedThrowingContinuation { replies[name] = $0 }
        }
        var got: [String] = []
        q.enqueue(BrowserInput(id: "b1", kind: .click, x: 1, y: 1)) { r in got.append((try? r.get()).map { "click \($0.typing == true)" } ?? "click failed") }
        q.enqueue(BrowserInput(id: "b1", kind: .text, text: "hi")) { _ in got.append("hi") }
        q.enqueue(BrowserInput(id: "b1", kind: .key, key: "Enter")) { r in if case .failure = r { got.append("Enter failed") } }
        for _ in 0..<50 where sentOrder.count < 3 { try await Task.sleep(nanoseconds: 10_000_000) }
        // All three went out with no reply yet.
        XCTAssertEqual(sentOrder, ["click", "hi", "Enter"])
        replies["Enter"]?.resume(throwing: ConnectionError.closed)
        // The last one's error shows while the earlier ones still wait for theirs.
        for _ in 0..<50 where got.isEmpty { try await Task.sleep(nanoseconds: 10_000_000) }
        XCTAssertEqual(got, ["Enter failed"])
        replies["click"]?.resume(returning: try JSONDecoder().decode(BrowserInputResult.self, from: Data(#"{"ok":true,"typing":true}"#.utf8)))
        replies["hi"]?.resume(returning: try JSONDecoder().decode(BrowserInputResult.self, from: Data(#"{"ok":true}"#.utf8)))
        for _ in 0..<50 where got.count < 3 { try await Task.sleep(nanoseconds: 10_000_000) }
        XCTAssertEqual(Set(got), ["Enter failed", "click true", "hi"])
    }
}

/// A value shared with callbacks on other threads.
final class Locked<T>: @unchecked Sendable {
    private let lock = NSLock()
    private var v: T
    init(_ v: T) { self.v = v }
    var value: T { lock.withLock { v } }
    func mutate(_ f: (inout T) -> Void) { lock.withLock { f(&v) } }
}
