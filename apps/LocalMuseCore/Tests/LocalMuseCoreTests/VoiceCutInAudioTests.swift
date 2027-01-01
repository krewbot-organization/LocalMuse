// Someone talking over a call's reply, on audio, with no microphone or speaker: the reply plays through the call's kind
// of player (AVAudioPlayerNode), rendered offline 20 ms at a time; the microphone is its echo plus the caller's sound;
// DoubleTalk hears a voice over it and CutIn decides, as the call does. Recognition isn't in it: the caller's words
// come as a transcript at a set time.
import AVFoundation
import LocalMuseCore
import LocalMuseVoice
import XCTest

final class VoiceCutInAudioTests: XCTestCase {
    static let rate = 24_000.0
    static let frame = 480 // 20 ms
    static let saying = ["The cheapest flight leaves on Tuesday at seven in the morning and costs eighty nine euros."]

    /// A reply whose samples don't repeat, so a skipped or repeated stretch shows.
    static func reply(seconds: Double) -> [Float] {
        (0..<Int(rate * seconds)).map { (i: Int) -> Float in
            let wave: Float = sin(Float(i) * 0.05)
            let ramp: Float = 0.5 + 0.5 * Float(i % 2400) / 2400
            return 0.3 * wave * ramp
        }
    }

    /// A voice: a low hum of harmonics that rises and falls a few times a second.
    static func voice(seconds: Double) -> [Float] {
        (0..<Int(rate * seconds)).map { (i: Int) -> Float in
            let w: Float = 2 * Float.pi * Float(i) / Float(rate)
            let low: Float = sin(150 * w)
            let mid: Float = 0.6 * sin(300 * w)
            let high: Float = 0.3 * sin(450 * w)
            let rise: Float = 0.75 + 0.25 * sin(4 * w)
            return 0.25 * (low + mid + high) * rise
        }
    }

    /// A cough or a click: a burst of noise.
    static func noise(seconds: Double) -> [Float] {
        var x: UInt32 = 12345
        return (0..<Int(rate * seconds)).map { (_: Int) -> Float in
            x = x &* 1_664_525 &+ 1_013_904_223
            let unit: Float = Float(x >> 8) / Float(1 << 24)
            return 0.6 * (unit - 0.5)
        }
    }

    struct Outcome {
        var actions: [(at: Double, action: CutIn.Action)] = []
        /// What the player put out while it played (not paused, not stopped).
        var played: [Float] = []
        var sent: [String] = []
        var stopped = false
    }

    /// Plays `reply`, with `caller` sounds mixed into the microphone at their start times, and `words` heard at theirs.
    func run(_ reply: [Float], caller: [(at: Double, sound: [Float])] = [], words: [(at: Double, text: String)] = [], seconds: Double) throws -> Outcome {
        let format = AVAudioFormat(standardFormatWithSampleRate: Self.rate, channels: 1)!
        let engine = AVAudioEngine()
        try engine.enableManualRenderingMode(.offline, format: format, maximumFrameCount: AVAudioFrameCount(Self.frame))
        let player = AVAudioPlayerNode()
        engine.attach(player)
        engine.connect(player, to: engine.mainMixerNode, format: format)
        try engine.start()
        let buffer = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: AVAudioFrameCount(reply.count))!
        buffer.frameLength = buffer.frameCapacity
        reply.withUnsafeBufferPointer { buffer.floatChannelData![0].update(from: $0.baseAddress!, count: reply.count) }
        player.scheduleBuffer(buffer)
        player.play()
        let out = AVAudioPCMBuffer(pcmFormat: engine.manualRenderingFormat, frameCapacity: AVAudioFrameCount(Self.frame))!

        var o = Outcome()
        var cutIn = CutIn()
        var doubleTalk = DoubleTalk()
        var far: [(at: Double, rms: Float)] = []
        var echo: [[Float]] = []
        var lastVoice = -1.0
        var paused = false
        var pending = words
        let base = Date(timeIntervalSince1970: 0)
        for f in 0..<Int(seconds / 0.02) {
            let t = Double(f) * 0.02
            let now = base + t
            if cutIn.tick(at: now) == .resume {
                o.actions.append((t, .resume))
                player.volume = 1
                if paused { player.play(); paused = false }
            }
            XCTAssertEqual(try engine.renderOffline(AVAudioFrameCount(Self.frame), to: out), .success)
            let samples = Array(UnsafeBufferPointer(start: out.floatChannelData![0], count: Int(out.frameLength)))
            if !paused, !o.stopped {
                o.played += samples
                far.append((t, Self.rms(samples)))
            }
            // The microphone: the reply's echo, 40 ms late and much quieter, and the caller.
            echo.append(samples)
            var mic = [Float](repeating: 0, count: Self.frame)
            if echo.count > 2 { mic = echo[echo.count - 3].map { (x: Float) -> Float in x * 0.15 } }
            for c in caller {
                let start = Int((t - c.at) * Self.rate)
                for i in mic.indices where start + i >= 0 && start + i < c.sound.count { mic[i] += c.sound[start + i] }
            }
            // As CallAudio: paused or stopped, nothing plays that a voice could be louder than.
            if paused || o.stopped { far = [] }
            if let loudest = far.filter({ $0.at >= t - DoubleTalk.window }).map({ $0.rms }).max() {
                if doubleTalk.heard(near: Self.rms(mic), far: loudest, at: t), t - lastVoice >= 0.25 {
                    lastVoice = t
                    if let action = cutIn.voice(at: now) {
                        o.actions.append((t, action))
                        if action == .pause { player.pause(); paused = true } else { player.volume = 0.25 }
                    }
                }
            } else {
                doubleTalk = DoubleTalk()
            }
            while let w = pending.first, w.at <= t {
                pending.removeFirst()
                let speaking = !o.stopped
                if speaking, cutIn.partial(w.text, saying: Self.saying) == .stop {
                    o.actions.append((t, .stop))
                    player.stop()
                    o.stopped = true
                }
                if let send = cutIn.turn(w.text, speaking: speaking && !o.stopped, saying: Self.saying).send { o.sent.append(send) }
            }
            if !o.stopped, !paused, o.played.count >= reply.count {
                if let send = cutIn.done().send { o.sent.append(send) }
                break
            }
        }
        engine.stop()
        return o
    }

    static func rms(_ s: [Float]) -> Float {
        let sum: Float = s.reduce(0) { $0 + $1 * $1 }
        return (sum / Float(max(1, s.count))).squareRoot()
    }

    /// What played is the reply from its start, sample for sample: nothing skipped or repeated.
    func assertPlayedInOrder(_ played: [Float], _ reply: [Float], file: StaticString = #filePath, line: UInt = #line) {
        XCTAssertLessThanOrEqual(played.count, reply.count + Self.frame, file: file, line: line)
        let n = min(played.count, reply.count)
        let worst: Float = zip(played.prefix(n), reply.prefix(n)).map { (a: Float, b: Float) -> Float in abs(a - b) }.max() ?? 0
        XCTAssertLessThan(worst, 1e-4, "the reply played out of order", file: file, line: line)
    }

    func testItsOwnEchoNeverPausesIt() throws {
        let reply = Self.reply(seconds: 3)
        let o = try run(reply, seconds: 4)
        XCTAssertTrue(o.actions.isEmpty)
        XCTAssertEqual(o.played.count, reply.count)
        assertPlayedInOrder(o.played, reply)
    }

    func testAVoiceOverItPausesItAtOnceAndTheCallersWordsStopIt() throws {
        let reply = Self.reply(seconds: 4)
        // The voice starts at 1 s; its words are recognized most of a second later.
        let o = try run(reply, caller: [(1, Self.voice(seconds: 1.2))], words: [(1.9, "hold on a second")], seconds: 5)
        XCTAssertEqual(o.actions.map { $0.action }, [.pause, .stop])
        let paused = try XCTUnwrap(o.actions.first?.at)
        XCTAssertLessThanOrEqual(paused - 1, 0.2, "paused within 200 ms of the voice")
        XCTAssertEqual(o.played.count, (Int((paused / 0.02).rounded()) + 1) * Self.frame, "nothing more of the reply after the pause")
        XCTAssertEqual(o.sent, ["hold on a second"])
        assertPlayedInOrder(o.played, reply)
    }

    func testACoughPausesItAndItGoesOnWhereItPaused() throws {
        let reply = Self.reply(seconds: 4)
        let o = try run(reply, caller: [(1, Self.noise(seconds: 0.3))], seconds: 7)
        XCTAssertEqual(o.actions.map { $0.action }, [.pause, .resume])
        XCTAssertEqual(o.actions[1].at - o.actions[0].at, CutIn.pauseFor, accuracy: 0.05)
        XCTAssertEqual(o.played.count, reply.count, "all of it, once")
        assertPlayedInOrder(o.played, reply)
        XCTAssertTrue(o.sent.isEmpty)
    }

    func testAClickDoesNothing() throws {
        let reply = Self.reply(seconds: 3)
        let o = try run(reply, caller: [(1, Self.noise(seconds: 0.06))], seconds: 4)
        XCTAssertTrue(o.actions.isEmpty)
        XCTAssertEqual(o.played.count, reply.count)
    }

    func testASecondSoundInTheSameReplyOnlyLowersIt() throws {
        let reply = Self.reply(seconds: 5)
        let o = try run(reply, caller: [(0.5, Self.noise(seconds: 0.3)), (3.5, Self.voice(seconds: 0.4))], seconds: 8)
        XCTAssertEqual(o.actions.map { $0.action }, [.pause, .resume, .duck, .resume])
        XCTAssertEqual(o.played.count, reply.count)
    }

    func testAShortWordOverItIsSentAfterIt() throws {
        let reply = Self.reply(seconds: 3)
        let o = try run(reply, caller: [(1, Self.voice(seconds: 0.4))], words: [(1.6, "yes")], seconds: 6)
        XCTAssertEqual(o.actions.map { $0.action }, [.pause, .resume])
        XCTAssertEqual(o.played.count, reply.count)
        assertPlayedInOrder(o.played, reply)
        XCTAssertEqual(o.sent, ["yes"])
    }
}
