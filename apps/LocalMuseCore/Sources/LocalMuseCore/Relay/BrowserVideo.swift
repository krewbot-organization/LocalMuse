// The cloud live browser as video (design §14, 2026-12-04): a hosted assistant streams the page it's showing as H.264
// on the relay session's video track (server/src/relay/video-track.ts), and this plays it with Apple's hardware
// decoder (VideoToolbox). RTP comes in unordered and lossy: a gap is NACKed at once (the server resends the packet
// as RTX), asked again a few times, and given up after a while with a key frame request (PLI); frames after a loss
// wait for that key frame rather than show a broken picture. Each decoded picture goes to `onFrame`.
import CoreGraphics
import CoreMedia
import Foundation
import VideoToolbox

public final class BrowserVideo: @unchecked Sendable {
    static let videoPT: UInt8 = 96
    static let rtxPT: UInt8 = 97
    /// A missing packet is asked for again this often, this many times, then the frame is given up.
    static let renackAfter: TimeInterval = 0.15
    static let giveUpAfter: TimeInterval = 0.6

    private let send: @Sendable (Data) -> Void
    private let isOpenNow: @Sendable () -> Bool
    private let closeTrack: @Sendable () -> Void
    private let queue = DispatchQueue(label: "krewbot.browser.video")
    private let lock = NSLock()
    private var _onFrame: (@Sendable (CGImage) -> Void)?
    private var timer: DispatchSourceTimer?

    // On `queue`:
    private var packets: [UInt16: (payload: Data, marker: Bool)] = [:]
    /// The last packet of the last frame handed on (or skipped).
    private var lastEnd: UInt16?
    private var highest: UInt16?
    private var asked: [UInt16: (at: Date, first: Date)] = [:]
    /// After a loss nothing is decoded until a key frame (or at the start).
    private var needsKey = true
    private var format: CMVideoFormatDescription?
    private var session: VTDecompressionSession?
    private var parameterSets: [Data] = []

    /// Each decoded picture, on a background queue.
    public var onFrame: (@Sendable (CGImage) -> Void)? {
        get { lock.withLock { _onFrame } }
        set { lock.withLock { _onFrame = newValue } }
    }

    /// The server streams the page here (the track is open).
    public var isOpen: Bool { isOpenNow() }

    /// On the relay session's track: RTP in, RTCP (NACK, PLI) out.
    convenience init(track: DataChannel) {
        self.init(send: { try? track.send($0) }, isOpen: { track.isOpen }, close: { track.close() })
        track.onMessage = { [weak self] data in self?.receive(data) }
    }

    init(send: @escaping @Sendable (Data) -> Void, isOpen: @escaping @Sendable () -> Bool = { true }, close: @escaping @Sendable () -> Void = {}) {
        self.send = send
        isOpenNow = isOpen
        closeTrack = close
        let t = DispatchSource.makeTimerSource(queue: queue)
        t.schedule(deadline: .now() + 0.05, repeating: 0.05)
        t.setEventHandler { [weak self] in self?.chase(now: Date()) }
        t.resume()
        timer = t
    }

    deinit { timer?.cancel() }

    func close() {
        timer?.cancel()
        closeTrack()
        queue.async {
            if let s = self.session { VTDecompressionSessionInvalidate(s) }
            self.session = nil
        }
    }

    /// One RTP packet off the track (RTCP, which the server doesn't send, is skipped).
    func receive(_ data: Data) {
        queue.async { self.packet(data, now: Date()) }
    }

    /// Waits until what's been received so far is handled (tests).
    func drain() { queue.sync {} }

    // MARK: - RTP

    func packet(_ d: Data, now: Date) {
        let b = [UInt8](d)
        guard b.count > 12, b[0] >> 6 == 2 else { return }
        let pt = b[1] & 0x7f
        let marker = b[1] & 0x80 != 0
        let cc = Int(b[0] & 0x0f)
        var at = 12 + 4 * cc
        if b[0] & 0x10 != 0, b.count >= at + 4 { at += 4 + 4 * (Int(b[at + 2]) << 8 | Int(b[at + 3])) }
        var seq = UInt16(b[2]) << 8 | UInt16(b[3])
        if pt == Self.rtxPT {
            // RTX: the original sequence number first.
            guard b.count >= at + 2 else { return }
            seq = UInt16(b[at]) << 8 | UInt16(b[at + 1])
            at += 2
        } else if pt != Self.videoPT {
            return
        }
        guard at <= b.count else { return }
        asked[seq] = nil
        if let end = lastEnd, !Self.after(seq, end) { return } // late, or a copy
        if lastEnd == nil { lastEnd = seq &- 1 }
        packets[seq] = (Data(b[at...]), marker)
        if pt == Self.videoPT {
            if let h = highest {
                if Self.after(seq, h) {
                    // A gap: the packets between were lost (or are late); ask for them at once.
                    var s = h &+ 1
                    var missing: [UInt16] = []
                    while s != seq, missing.count < 512 {
                        if packets[s] == nil, asked[s] == nil { missing.append(s) }
                        s = s &+ 1
                    }
                    for m in missing { asked[m] = (now, now) }
                    nack(missing)
                    highest = seq
                }
            } else {
                highest = seq
            }
        }
        assemble()
    }

    /// Hands on each frame that's complete, in order.
    private func assemble() {
        while let end = lastEnd {
            var s = end &+ 1
            var parts: [Data] = []
            var complete = false
            while let p = packets[s] {
                parts.append(p.payload)
                if p.marker { complete = true; break }
                s = s &+ 1
                if parts.count > 4000 { break }
            }
            guard complete else { return }
            var k = end &+ 1
            while k != s { packets[k] = nil; k = k &+ 1 }
            packets[s] = nil
            lastEnd = s
            frame(Self.nalUnits(parts))
        }
    }

    /// Asks again for what's still missing, and gives up on a frame missing a packet too long.
    func chase(now: Date) {
        let again = asked.filter { now.timeIntervalSince($0.value.at) >= Self.renackAfter }.map(\.key)
        for s in again { asked[s]?.at = now }
        nack(again)
        guard asked.values.contains(where: { now.timeIntervalSince($0.first) >= Self.giveUpAfter }) else { return }
        // Given up: everything so far goes, and nothing shows until the key frame asked for now.
        packets.removeAll()
        asked.removeAll()
        lastEnd = highest
        needsKey = true
        pli()
    }

    private func nack(_ seqs: [UInt16]) {
        guard !seqs.isEmpty else { return }
        // Generic NACK (RFC 4585): one PID + bitmask per run of up to 17.
        var fci: [UInt8] = []
        var rest = seqs.sorted { Self.after($1, $0) }
        while let pid = rest.first {
            var blp: UInt16 = 0
            rest.removeFirst()
            rest.removeAll { s in
                let d = s &- pid
                guard d >= 1, d <= 16 else { return false }
                blp |= 1 << (d - 1)
                return true
            }
            fci += [UInt8(pid >> 8), UInt8(pid & 0xff), UInt8(blp >> 8), UInt8(blp & 0xff)]
        }
        let words = UInt16(2 + fci.count / 4)
        send(Data([0x81, 205, UInt8(words >> 8), UInt8(words & 0xff), 0, 0, 0, 1, 0, 0, 0, 0] + fci))
    }

    private func pli() {
        send(Data([0x81, 206, 0, 2, 0, 0, 0, 1, 0, 0, 0, 0]))
    }

    /// `a` comes after `b` in sequence-number order (with wrap-around).
    static func after(_ a: UInt16, _ b: UInt16) -> Bool { a != b && (a &- b) < 0x8000 }

    /// A frame's RTP payloads back into NAL units (RFC 6184: single, STAP-A, FU-A).
    static func nalUnits(_ payloads: [Data]) -> [Data] {
        var out: [Data] = []
        var fu: Data?
        for p in payloads {
            guard let h = p.first else { continue }
            switch h & 0x1f {
            case 24:
                var i = p.startIndex + 1
                while i + 2 <= p.endIndex {
                    let n = Int(p[i]) << 8 | Int(p[i + 1])
                    guard i + 2 + n <= p.endIndex else { break }
                    out.append(p[(i + 2)..<(i + 2 + n)])
                    i += 2 + n
                }
            case 28:
                guard p.count > 2 else { continue }
                let fh = p[p.startIndex + 1]
                if fh & 0x80 != 0 { fu = Data([(h & 0xe0) | (fh & 0x1f)]) }
                fu?.append(p[(p.startIndex + 2)...])
                if fh & 0x40 != 0, let n = fu { out.append(n); fu = nil }
            default:
                out.append(p)
            }
        }
        return out
    }

    // MARK: - Decoding

    private func frame(_ nals: [Data]) {
        let types = nals.compactMap { $0.first.map { $0 & 0x1f } }
        let params = nals.filter { [7, 8].contains($0.first.map { $0 & 0x1f } ?? 0) }
        if !params.isEmpty, params != parameterSets {
            parameterSets = params
            format = Self.formatDescription(params)
            if let s = session { VTDecompressionSessionInvalidate(s) }
            session = nil
        }
        if needsKey {
            guard types.contains(5) else { return }
            needsKey = false
        }
        let slices = nals.filter { [1, 5].contains($0.first.map { $0 & 0x1f } ?? 0) }
        guard !slices.isEmpty, let format else { return }
        if session == nil { session = Self.decoder(format) }
        guard let session, let sample = Self.sample(slices, format: format) else { return }
        let deliver = onFrame
        let status = VTDecompressionSessionDecodeFrame(session, sampleBuffer: sample, flags: [], infoFlagsOut: nil) { status, _, image, _, _ in
            guard status == noErr, let image else { return }
            var cg: CGImage?
            VTCreateCGImageFromCVPixelBuffer(image, options: nil, imageOut: &cg)
            if let cg { deliver?(cg) }
        }
        // A frame the decoder can't use: start again from a key frame.
        if status != noErr {
            needsKey = true
            pli()
        }
    }

    static func formatDescription(_ params: [Data]) -> CMVideoFormatDescription? {
        guard let sps = params.first(where: { $0.first.map { $0 & 0x1f } == 7 }),
              let pps = params.first(where: { $0.first.map { $0 & 0x1f } == 8 }) else { return nil }
        let sets = [Data(sps), Data(pps)]
        var format: CMVideoFormatDescription?
        let status = sets[0].withUnsafeBytes { a in
            sets[1].withUnsafeBytes { b in
                let pointers = [a.bindMemory(to: UInt8.self).baseAddress!, b.bindMemory(to: UInt8.self).baseAddress!]
                let sizes = [sets[0].count, sets[1].count]
                return CMVideoFormatDescriptionCreateFromH264ParameterSets(
                    allocator: nil, parameterSetCount: 2, parameterSetPointers: pointers, parameterSetSizes: sizes,
                    nalUnitHeaderLength: 4, formatDescriptionOut: &format)
            }
        }
        return status == noErr ? format : nil
    }

    private static func decoder(_ format: CMVideoFormatDescription) -> VTDecompressionSession? {
        var s: VTDecompressionSession?
        let attrs = [kCVPixelBufferPixelFormatTypeKey: kCVPixelFormatType_32BGRA] as CFDictionary
        VTDecompressionSessionCreate(allocator: nil, formatDescription: format, decoderSpecification: nil,
                                     imageBufferAttributes: attrs, outputCallback: nil, decompressionSessionOut: &s)
        if let s { VTSessionSetProperty(s, key: kVTDecompressionPropertyKey_RealTime, value: kCFBooleanTrue) }
        return s
    }

    /// The frame's slices, length-prefixed (AVCC), as one sample.
    private static func sample(_ slices: [Data], format: CMVideoFormatDescription) -> CMSampleBuffer? {
        var avcc = Data()
        for n in slices {
            var len = UInt32(n.count).bigEndian
            avcc.append(Data(bytes: &len, count: 4))
            avcc.append(n)
        }
        var block: CMBlockBuffer?
        guard CMBlockBufferCreateWithMemoryBlock(allocator: nil, memoryBlock: nil, blockLength: avcc.count, blockAllocator: nil,
                                                 customBlockSource: nil, offsetToData: 0, dataLength: avcc.count, flags: 0,
                                                 blockBufferOut: &block) == noErr, let block else { return nil }
        let copied = avcc.withUnsafeBytes { CMBlockBufferReplaceDataBytes(with: $0.baseAddress!, blockBuffer: block, offsetIntoDestination: 0, dataLength: avcc.count) }
        guard copied == noErr else { return nil }
        var sample: CMSampleBuffer?
        var size = avcc.count
        CMSampleBufferCreateReady(allocator: nil, dataBuffer: block, formatDescription: format, sampleCount: 1, sampleTimingEntryCount: 0,
                                  sampleTimingArray: nil, sampleSizeEntryCount: 1, sampleSizeArray: &size, sampleBufferOut: &sample)
        return sample
    }
}
