// A call's audio (design §16): the microphone through Apple's voice processing (echo cancellation, so you can
// talk over the assistant), into a listener that hears what you say and when you've finished, and sentences spoken
// through one player on the same engine. Two of each: FluidAudio's (Parakeet, PocketTTS) on Apple Silicon in English,
// Apple's own speech elsewhere (Intel Macs, other languages). Nothing here leaves the device.
import AVFoundation
import Foundation
import FluidAudio
import os
import Speech

let voiceLog = Logger(subsystem: "com.krewbot", category: "voice")

/// Hears what's said. `onPartial`: the words so far; `onTurn`: the speaker finished, with what they said.
public protocol CallListener: AnyObject, Sendable {
    var onPartial: (@Sendable (String) -> Void)? { get set }
    var onTurn: (@Sendable (String) -> Void)? { get set }
    func feed(_ buffer: AVAudioPCMBuffer)
    /// Forget what's been heard (after a turn, or when the assistant is cut in on).
    func reset()
    func stop()
}

/// Turns a sentence into audio to play.
public protocol CallSpeaker: AnyObject, Sendable {
    func audio(for sentence: String) async throws -> [AVAudioPCMBuffer]
}

public enum CallAudioEvent: Sendable, Equatable {
    case partial(String)
    case turn(String)
    /// The microphone's level, 0…1, for the waveform.
    case level(Float)
    /// First audio buffer for a sentence. Queued or failed sentences cannot echo. `gap`: the silence since the
    /// sentence before it finished, when one did in the same reply.
    case playbackStarted(String, gap: TimeInterval?)
    /// A voice louder than the assistant's own echo while it speaks (DoubleTalk): maybe the caller cutting in.
    case voiceOver
    /// Everything queued has been said.
    case doneSpeaking
    case failed(String)
    /// The audio stopped (its route changed) and couldn't start again: the call can't go on.
    case audioLost(String)
}

/// The call's audio off for a while: its route changed (AirPods in or out, the Mac's output switched) or something else
/// took it (a phone call, put on hold). What was being said is kept and said again when it's back, from the start of the
/// sentence it cut; a reply paused when it stopped stays paused.
public struct AudioBreak: Sendable, Equatable {
    public private(set) var off = false
    public private(set) var toSay: [String] = []
    public private(set) var held = false
    /// Taken by something else (a phone call): only its giving the audio back brings it back, not a route change.
    public private(set) var taken = false

    public init() {}

    /// Something else took the audio, now or while it was already off for a route change.
    public mutating func take() {
        if off { taken = true }
    }

    /// The pause ended while the audio was off (the caller said nothing more): it plays on when it's back.
    public mutating func unhold() {
        held = false
    }

    /// The audio goes off while `current` plays (if any) and `waiting` wait. False when it already was.
    public mutating func stop(saying current: String?, waiting: [String], held: Bool) -> Bool {
        guard !off else { return false }
        off = true
        toSay = (current.map { [$0] } ?? []) + waiting
        self.held = held
        return true
    }

    /// The caller cut the reply while the audio was off: nothing is said again.
    public mutating func forget() {
        toSay = []
        held = false
    }

    /// The audio is back: what to say again, in order, and whether it stays paused. Nil when it wasn't off.
    public mutating func resume() -> (say: [String], held: Bool)? {
        guard off else { return nil }
        defer { self = AudioBreak() }
        return (toSay, held)
    }
}

/// What the microphone has sent since it started: a call that hears nothing at all is broken, not quiet (TestFlight
/// 2026-12-01: "Listening", a flat bar, no reply).
public struct MicHealth: Sendable, Equatable {
    public var buffers = 0
    public var peak: Float = 0
    /// Real rooms are never exactly silent; nothing or digital zeros mean the input isn't working.
    public var heardSound: Bool { buffers > 0 && peak > 1e-6 }
}

/// What a call does about a microphone that's been on for a few seconds.
public enum MicCheck: Equatable, Sendable {
    case fine
    /// Nothing heard: start the microphone again, still with echo cancellation (a call never runs without it: the
    /// assistant would hear itself).
    case retry
    /// Nothing heard after the retry either: end the call and say so.
    case giveUp

    public static func decide(_ health: MicHealth, retried: Bool) -> MicCheck {
        if health.heardSound { return .fine }
        return retried ? .giveUp : .retry
    }

    public static let noSound = "The microphone isn't sending any sound. Check that no other app is using it, then call again."
}

public enum EchoTail {
    /// What the microphone hears this long after the assistant finished speaking is dropped: the end of its own
    /// voice and the room's echo, which echo cancellation lets through (TestFlight 2026-12-11: its last words sent
    /// as the user's). Someone answering at once is heard from 0.6 s on.
    public static let ignore: TimeInterval = 0.6

    /// Whether what's heard at `at` is listened to.
    public static func hears(at: Date, doneSpeakingAt: Date?) -> Bool {
        guard let doneSpeakingAt else { return true }
        return at.timeIntervalSince(doneSpeakingAt) >= ignore
    }
}

/// Whether the microphone hears someone besides the assistant while it speaks, from loudness alone (words come later
/// and slower): sound well above the loudest of the assistant's recent playback, which is all its echo can be after
/// echo cancellation, for a moment. Hearing it lowers the assistant's voice (CallAudio.duck), it stops only on words.
public struct DoubleTalk: Sendable {
    /// Louder than this share of the loudest playback in `window` (echo cancelled or not, the echo is quieter).
    public static let ratio: Float = 0.5
    /// RMS under this (about -40 dBFS) is the room, not a voice.
    public static let floor: Float = 0.01
    /// The playback the echo can come from: its delay through the speaker, the room and the microphone.
    public static let window: TimeInterval = 0.3
    /// How long the voice lasts before it counts (a click or a cough doesn't).
    public static let hold: TimeInterval = 0.12
    private var since: TimeInterval?

    public init() {}

    /// `near`: the microphone's RMS now; `far`: the loudest playback RMS in the last `window`.
    public mutating func heard(near: Float, far: Float, at t: TimeInterval) -> Bool {
        guard near >= Self.floor, near > far * Self.ratio else { since = nil; return false }
        let start = since ?? t
        since = start
        return t - start >= Self.hold
    }
}

/// Every microphone buffer becomes this before anything reads it (16 kHz mono floats, what Parakeet hears), whatever
/// the device sends: echo cancellation can hand out other sample formats and several channels.
public enum MicFormat {
    public static let listen = AVAudioFormat(commonFormat: .pcmFormatFloat32, sampleRate: 16_000, channels: 1, interleaved: false)!

    /// Converts one buffer; keeps the converter for the next one in the same format.
    public final class Converter: @unchecked Sendable {
        private var converter: AVAudioConverter?
        private var from: AVAudioFormat?
        public init() {}

        public func convert(_ buffer: AVAudioPCMBuffer) -> AVAudioPCMBuffer? {
            if buffer.format == MicFormat.listen { return buffer }
            if from != buffer.format {
                from = buffer.format
                converter = AVAudioConverter(from: buffer.format, to: MicFormat.listen)
                // Several channels: keep the first (the voice-processed one), don't sum them.
                if buffer.format.channelCount > 1 { converter?.channelMap = [0] }
            }
            guard let converter else { return nil }
            let ratio = MicFormat.listen.sampleRate / buffer.format.sampleRate
            let capacity = AVAudioFrameCount((Double(buffer.frameLength) * ratio).rounded(.up)) + 32
            guard let out = AVAudioPCMBuffer(pcmFormat: MicFormat.listen, frameCapacity: capacity) else { return nil }
            var given = false
            var error: NSError?
            let status = converter.convert(to: out, error: &error) { _, s in
                if given { s.pointee = .noDataNow; return nil }
                given = true
                s.pointee = .haveData
                return buffer
            }
            guard status != .error, error == nil else { return nil }
            return out
        }
    }
}

public final class CallAudio: @unchecked Sendable {
    public let events: AsyncStream<CallAudioEvent>
    private let continuation: AsyncStream<CallAudioEvent>.Continuation
    private var engine = AVAudioEngine()
    private var player = AVAudioPlayerNode()
    private let mic = MicFormat.Converter()
    private var _health = MicHealth()
    private let listener: CallListener
    private let speaker: CallSpeaker
    private let lock = NSLock()
    // Serialize enqueue, cancellation and scheduling with the call controller. Synthesis
    // remains asynchronous and the microphone tap never waits for the main actor.
    @MainActor private var queue: [String] = []
    @MainActor private var speakingTask: Task<Void, Never>?
    private var toneTask: Task<Void, Never>?
    private var _muted = false
    /// The assistant's playback loudness as it goes out, 20 ms at a time (DoubleTalk's far end).
    private var _far: [(at: TimeInterval, rms: Float)] = []
    private var doubleTalk = DoubleTalk()
    private var lastVoiceOver: TimeInterval = 0
    /// When the player paused (hold): its playback loudness waits with it.
    private var _heldAt: TimeInterval?
    private var _peakRatio: Float?
    /// The next sentence, synthesized while the one before it plays.
    @MainActor private var next: (sentence: String, audio: Task<[AVAudioPCMBuffer], Error>)?
    /// When the assistant last finished saying everything: what's heard just after is its own voice's tail (EchoTail).
    private var _doneSpeakingAt: Date?
    /// The sentence playing now (a break says it again).
    @MainActor private var current: String?
    @MainActor private var audioBreak = AudioBreak()
    /// The call ended (stop): nothing starts the audio again.
    @MainActor private var ended = false
    /// The engine's "its configuration changed" notice (it stopped: a new route, a new device).
    private var routeObserver: NSObjectProtocol?
    private let playFormat = AVAudioFormat(standardFormatWithSampleRate: 24_000, channels: 1)!

    public init(listener: CallListener, speaker: CallSpeaker) {
        self.listener = listener
        self.speaker = speaker
        (events, continuation) = AsyncStream.makeStream(of: CallAudioEvent.self, bufferingPolicy: .bufferingNewest(256))
        listener.onPartial = { [weak self] in self?.continuation.yield(.partial($0)) }
        listener.onTurn = { [weak self] in self?.continuation.yield(.turn($0)) }
    }

    /// Whether the microphone is off (what's heard is dropped).
    public var muted: Bool {
        get { lock.withLock { _muted } }
        set { lock.withLock { _muted = newValue } }
    }

    /// Whether a sentence is being said or waits to be.
    @MainActor public var speaking: Bool { speakingTask != nil }

    /// What the microphone has sent since it (re)started.
    public var health: MicHealth { lock.withLock { _health } }

    /// Starts the microphone and the player, with Apple's voice processing (echo cancellation). On the iPhone the
    /// audio session is CallKit's, already active.
    public func start() throws {
        let input = engine.inputNode
        engine.attach(player)
        engine.connect(player, to: engine.mainMixerNode, format: playFormat)
        // Voice processing after the playback path exists, on both ends: enabled first, the microphone sent nothing
        // (0 buffers on the iPhone and the Simulator, 2026-12-01) and calls fell back to no echo cancellation.
        try input.setVoiceProcessingEnabled(true)
        if !engine.outputNode.isVoiceProcessingEnabled { try engine.outputNode.setVoiceProcessingEnabled(true) }
        let format = input.outputFormat(forBus: 0)
        voiceLog.notice("mic start: format=\(format.description, privacy: .public) \(Self.sessionDescription(), privacy: .public)")
        guard format.sampleRate > 0, format.channelCount > 0 else { throw MicError.noInput }
        lock.withLock { _health = MicHealth() }
        input.installTap(onBus: 0, bufferSize: 1024, format: format) { [weak self] buffer, _ in
            guard let self, let heard = self.mic.convert(buffer) else { return }
            let level = Self.level(heard)
            self.lock.withLock {
                self._health.buffers += 1
                self._health.peak = max(self._health.peak, Self.peak(heard))
            }
            guard !self.muted, EchoTail.hears(at: Date(), doneSpeakingAt: self.lock.withLock({ self._doneSpeakingAt })) else { return }
            self.listener.feed(heard)
            self.continuation.yield(.level(level))
            if self.voiceOver(near: Self.rms(heard)) { self.continuation.yield(.voiceOver) }
        }
        engine.prepare()
        try engine.start()
        player.play()
        // After the start: turning voice processing on can post it too.
        let started = engine
        routeObserver = NotificationCenter.default.addObserver(
            forName: .AVAudioEngineConfigurationChange, object: started, queue: .main
        ) { [weak self] _ in
            MainActor.assumeIsolated {
                // The engine goes on through some changes: only a stopped one is started again.
                // Only the change that turned it off tries again (a notice already queued finds it off).
                guard let self, self.engine === started, !started.isRunning, self.suspend("its route changed") else { return }
                // A moment later: Bluetooth connects in steps, and a phone call taking the audio also stops the
                // engine (that one comes back when the call gives it back, not now).
                Task { @MainActor [weak self] in
                    // A failed start may be a phone call whose notice is still on its way: it gets 3 s to come.
                    for wait in [0.5, 3] {
                        try? await Task.sleep(nanoseconds: UInt64(wait * 1_000_000_000))
                        guard let self, self.audioBreak.off, !self.audioBreak.taken else { return }
                        do {
                            try self.resume("the new route")
                            return
                        } catch where wait < 3 {
                            continue
                        } catch {
                            self.continuation.yield(.audioLost("The microphone couldn't start again: \(error.localizedDescription)"))
                        }
                    }
                }
            }
        }
    }

    /// Whether the audio is off for now (suspend).
    @MainActor public var suspended: Bool { audioBreak.off }

    /// Times the audio went off and came back this call (its microphone's first seconds are behind it).
    @MainActor public private(set) var breaks = 0

    /// The audio taken by something else (a phone call): off until it's given back (resume).
    @MainActor
    public func take(_ why: String) {
        suspend(why)
        audioBreak.take()
    }

    /// The audio off for a while (a phone call, a new route): the microphone and player stop, what was being said waits.
    @MainActor @discardableResult
    private func suspend(_ why: String) -> Bool {
        let waiting = (next.map { [$0.sentence] } ?? []) + queue
        guard audioBreak.stop(saying: current, waiting: waiting, held: lock.withLock { _heldAt != nil }) else { return false }
        voiceLog.notice("audio off: \(why, privacy: .public)")
        flush() // the working bubble goes on waiting: it plays again once the audio is back
        teardown()
        return true
    }

    /// The audio back on a new engine (the route may have changed): the cut sentence again, then the rest.
    @MainActor
    public func resume(_ why: String) throws {
        let kept = audioBreak
        guard !ended, let back = audioBreak.resume() else { return }
        engine = AVAudioEngine()
        player = AVAudioPlayerNode()
        breaks += 1
        do { try start() } catch {
            // Still off, with what it was saying: a later try (or the end of the call) decides.
            teardown()
            audioBreak = kept
            throw error
        }
        voiceLog.notice("audio back: \(why, privacy: .public)")
        queue = back.say + queue
        if back.held { hold(true) }
        if !queue.isEmpty, speakingTask == nil { pump() }
    }

    /// Starts the microphone again on a new engine (it sent nothing).
    @MainActor
    public func restart() throws {
        stopSpeaking()
        teardown()
        engine = AVAudioEngine()
        player = AVAudioPlayerNode()
        try start()
    }

    @MainActor
    public func stop() {
        ended = true
        stopSpeaking()
        setWorking(false)
        teardown()
        listener.stop()
        continuation.finish()
    }

    private func teardown() {
        if let routeObserver { NotificationCenter.default.removeObserver(routeObserver) }
        routeObserver = nil
        engine.inputNode.removeTap(onBus: 0)
        // Voice processing off before the engine stops (the other order can crash on iOS 18).
        if engine.inputNode.isVoiceProcessingEnabled { try? engine.inputNode.setVoiceProcessingEnabled(false) }
        engine.stop()
    }

    public enum MicError: LocalizedError {
        case noInput
        public var errorDescription: String? { "no microphone input is available" }
    }

    static func sessionDescription() -> String {
        #if os(iOS)
        let s = AVAudioSession.sharedInstance()
        let inputs = s.currentRoute.inputs.map { $0.portType.rawValue }.joined(separator: ",")
        let outputs = s.currentRoute.outputs.map { $0.portType.rawValue }.joined(separator: ",")
        return "session=\(s.category.rawValue)/\(s.mode.rawValue) inputAvailable=\(s.isInputAvailable) in=[\(inputs)] out=[\(outputs)] rate=\(s.sampleRate)"
        #else
        return ""
        #endif
    }

    /// Say a sentence after the ones already queued.
    @MainActor
    public func say(_ sentence: String) {
        queue.append(sentence)
        setWorking(false)
        guard !audioBreak.off else { return } // said when the audio is back
        if speakingTask == nil { pump() } else { prefetch() }
    }

    /// Start synthesizing the next queued sentence, so it's ready when the one playing ends.
    @MainActor
    private func prefetch() {
        guard next == nil, !queue.isEmpty else { return }
        let sentence = queue.removeFirst()
        let speaker = speaker
        next = (sentence, Task { try await speaker.audio(for: sentence) })
    }

    /// Stop talking now and drop what's queued (the user cut in).
    @MainActor
    public func stopSpeaking() {
        audioBreak.forget()
        flush()
    }

    /// Drop what's playing and queued; the player goes on for what comes next (not while the audio is off).
    @MainActor
    private func flush() {
        queue.removeAll()
        current = nil
        next?.audio.cancel()
        next = nil
        speakingTask?.cancel()
        speakingTask = nil
        player.stop()
        player.volume = 1
        lock.withLock { _far = []; _heldAt = nil }
        // A player told to play on a stopped engine raises (the audio off, or a start that failed).
        if !audioBreak.off, engine.isRunning { player.play() }
    }

    /// The loudest microphone-to-playback ratio since the last call, then a fresh count.
    public func takePeakRatio() -> Float? { lock.withLock { defer { _peakRatio = nil }; return _peakRatio } }

    /// Lower the assistant's voice while the caller may be cutting in, or bring it back.
    @MainActor
    public func duck(_ on: Bool) { player.volume = on ? 0.25 : 1 }

    /// Pause the assistant's voice while the caller may be cutting in, or go on where it paused. Paused, nothing plays
    /// that a voice could be louder than.
    @MainActor
    public func hold(_ on: Bool) {
        let now = ProcessInfo.processInfo.systemUptime
        if on, audioBreak.off {
            return // nothing plays while the audio is off
        } else if on {
            player.pause()
            lock.withLock { if _heldAt == nil { _heldAt = now } }
        } else if audioBreak.off {
            audioBreak.unhold()
        } else if let at = lock.withLock({ _heldAt }) {
            // What was still to play plays later by the pause.
            lock.withLock {
                _far = _far.map { $0.at >= at ? (at: $0.at + now - at, rms: $0.rms) : $0 }
                _heldAt = nil
            }
            player.play()
        }
    }

    /// The tap's check: a voice over the playback, said at most every quarter second while it lasts.
    private func voiceOver(near: Float) -> Bool {
        let now = ProcessInfo.processInfo.systemUptime
        return lock.withLock {
            guard _heldAt == nil else { doubleTalk = DoubleTalk(); return false } // paused: nothing plays
            _far.removeAll { $0.at < now - 2 }
            let far = _far.lazy.filter { $0.at >= now - DoubleTalk.window && $0.at <= now }.map { $0.rms }.max()
            guard let far else { doubleTalk = DoubleTalk(); return false } // nothing playing
            if near >= DoubleTalk.floor, far > 0 { _peakRatio = max(_peakRatio ?? 0, near / far) }
            guard doubleTalk.heard(near: near, far: far, at: now), now - lastVoiceOver >= 0.25 else { return false }
            lastVoiceOver = now
            return true
        }
    }

    /// Forget what's been heard so far.
    public func resetListening() { listener.reset() }

    /// A soft low bubble every few seconds while the assistant works and says nothing.
    @MainActor
    public func setWorking(_ on: Bool) {
        toneTask?.cancel()
        toneTask = nil
        guard on else { return }
        toneTask = Task { [weak self] in
            while !Task.isCancelled {
                try? await Task.sleep(nanoseconds: UInt64(WorkingTone.every * 1_000_000_000))
                guard let self, !Task.isCancelled, !self.speaking, !self.audioBreak.off else { continue }
                self.player.scheduleBuffer(self.tone(), completionHandler: nil)
            }
        }
    }

    @MainActor
    private func pump() {
        speakingTask = Task { [weak self] in
            var lastEnded: Date?
            while let self, !Task.isCancelled {
                self.prefetch()
                guard let item = self.next else {
                    self.lock.withLock { self._doneSpeakingAt = Date() }
                    self.speakingTask = nil
                    self.continuation.yield(.doneSpeaking)
                    return
                }
                let sentence = item.sentence, audio = item.audio
                do {
                    let buffers = try await audio.value
                    guard !Task.isCancelled else { return }
                    self.next = nil
                    self.prefetch()
                    var started = false
                    for buffer in buffers where buffer.frameLength > 0 {
                        // stopSpeaking can run during synthesis or while a buffer plays.
                        guard !Task.isCancelled else { return }
                        if !started {
                            self.current = sentence
                            self.continuation.yield(.playbackStarted(sentence, gap: lastEnded.map { Date().timeIntervalSince($0) }))
                            started = true
                        }
                        await self.play(buffer)
                    }
                    if started { lastEnded = Date() }
                    guard !Task.isCancelled else { return } // a break's flush: that sentence is said again
                    self.current = nil
                } catch {
                    guard !Task.isCancelled else { return }
                    self.next = nil
                    self.continuation.yield(.failed("Couldn't speak: \(error.localizedDescription)"))
                }
            }
        }
    }

    @MainActor
    private func play(_ buffer: AVAudioPCMBuffer) async {
        let b = buffer.format == playFormat ? buffer : (Self.convert(buffer, to: playFormat) ?? buffer)
        // Scheduled while paused, it plays from the pause's end: stamped as if at its start, then moved with the rest.
        let start = lock.withLock { _heldAt } ?? ProcessInfo.processInfo.systemUptime
        let frames = Self.frameRMS(b, every: 0.02)
        lock.withLock { _far += frames.enumerated().map { (start + Double($0.offset) * 0.02, $0.element) } }
        await withCheckedContinuation { (c: CheckedContinuation<Void, Never>) in
            player.scheduleBuffer(b, completionCallbackType: .dataPlayedBack) { _ in c.resume() }
        }
    }

    /// RMS of each `every` seconds of the buffer.
    static func frameRMS(_ buffer: AVAudioPCMBuffer, every: TimeInterval) -> [Float] {
        guard let data = buffer.floatChannelData?[0] else { return [] }
        let n = max(1, Int(buffer.format.sampleRate * every))
        return stride(from: 0, to: Int(buffer.frameLength), by: n).map { i in
            let end = min(Int(buffer.frameLength), i + n)
            var sum: Float = 0
            for j in i..<end { sum += data[j] * data[j] }
            return (sum / Float(end - i)).squareRoot()
        }
    }

    static func rms(_ buffer: AVAudioPCMBuffer) -> Float {
        frameRMS(buffer, every: Double(buffer.frameLength) / buffer.format.sampleRate).first ?? 0
    }

    private func tone() -> AVAudioPCMBuffer {
        let samples = WorkingTone.samples(rate: playFormat.sampleRate)
        let n = AVAudioFrameCount(samples.count)
        let b = AVAudioPCMBuffer(pcmFormat: playFormat, frameCapacity: n)!
        b.frameLength = n
        samples.withUnsafeBufferPointer { b.floatChannelData![0].update(from: $0.baseAddress!, count: samples.count) }
        return b
    }

    static func peak(_ buffer: AVAudioPCMBuffer) -> Float {
        guard let data = buffer.floatChannelData?[0] else { return 0 }
        var p: Float = 0
        for i in 0..<Int(buffer.frameLength) { p = max(p, abs(data[i])) }
        return p
    }

    static func level(_ buffer: AVAudioPCMBuffer) -> Float {
        guard let data = buffer.floatChannelData?[0], buffer.frameLength > 0 else { return 0 }
        var sum: Float = 0
        for i in 0..<Int(buffer.frameLength) { sum += data[i] * data[i] }
        let rms = (sum / Float(buffer.frameLength)).squareRoot()
        return min(1, max(0, (20 * log10(max(rms, 1e-6)) + 60) / 60))
    }

    static func convert(_ buffer: AVAudioPCMBuffer, to format: AVAudioFormat) -> AVAudioPCMBuffer? {
        guard let converter = AVAudioConverter(from: buffer.format, to: format) else { return nil }
        let ratio = format.sampleRate / buffer.format.sampleRate
        let capacity = AVAudioFrameCount(Double(buffer.frameLength) * ratio) + 32
        guard let out = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: capacity) else { return nil }
        var given = false
        var error: NSError?
        converter.convert(to: out, error: &error) { _, status in
            if given { status.pointee = .endOfStream; return nil }
            given = true
            status.pointee = .haveData
            return buffer
        }
        return error == nil ? out : nil
    }
}

/// The sound while the assistant works (picked by ear 2026-12-02): a soft low bubble, two rounded notes (A2,
/// then C♯3) that rise a touch and fade out over about two seconds, every four seconds.
public enum WorkingTone {
    public static let every: TimeInterval = 4

    public static func samples(rate: Double) -> [Float] {
        let notes: [(freq: Double, start: Double, length: Double, decay: Double, amp: Double, overtone: Double)] = [
            (110, 0, 2.0, 0.45, 0.24, 0.18), (138.6, 0.22, 2.2, 0.55, 0.20, 0.15),
        ]
        var out = [Float](repeating: 0, count: Int(rate * 2.42))
        for n in notes {
            var phase = 0.0
            let first = Int(n.start * rate)
            for i in 0..<Int(n.length * rate) where first + i < out.count {
                let t = Double(i) / rate
                phase += 2 * .pi * n.freq * (1 + 0.05 * min(1, t / 0.12)) / rate
                let envelope = min(1, t / 0.03) * exp(-max(0, t - 0.03) / n.decay) * min(1, (n.length - t) / 0.3)
                out[first + i] += Float(n.amp * envelope * (sin(phase) + n.overtone * sin(2 * phase)))
            }
        }
        return out
    }
}

// MARK: - FluidAudio: Parakeet listens, PocketTTS speaks

public final class ParakeetListener: CallListener, @unchecked Sendable {
    public var onPartial: (@Sendable (String) -> Void)?
    public var onTurn: (@Sendable (String) -> Void)?
    // A playback boundary invalidates queued microphone buffers and callbacks from an
    // in-flight decode. Only the consumer touches the recognizer, between complete packets.
    private struct Packet: @unchecked Sendable {
        let generation: Int
        let buffer: AVAudioPCMBuffer
    }
    private let lock = NSLock()
    private var generation = 0
    private var decoding = -1
    private var ended = false
    private let input: AsyncStream<Packet>.Continuation
    private var task: Task<Void, Never>?

    public init(asr: StreamingEouAsrManager) async {
        let (stream, input) = AsyncStream.makeStream(of: Packet.self, bufferingPolicy: .bufferingNewest(64))
        self.input = input
        await asr.setPartialCallback { [weak self] text in
            guard let self, self.lock.withLock({ self.decoding == self.generation }) else { return }
            self.onPartial?(text)
        }
        await asr.setEouCallback { [weak self] text in
            guard let self else { return }
            let current = self.lock.withLock {
                self.ended = true
                return self.decoding == self.generation
            }
            let said = text.trimmingCharacters(in: .whitespacesAndNewlines)
            if current, !said.isEmpty { self.onTurn?(said) }
        }
        task = Task { [weak self] in
            for await packet in stream {
                guard let self, !Task.isCancelled else { break }
                guard self.lock.withLock({ packet.generation == self.generation }) else { continue }
                if self.lock.withLock({ self.decoding != packet.generation }) {
                    // After playback even a fraction of a buffered word can be the assistant's.
                    await asr.reset()
                    // Give the first word a quiet lead-in without replaying the speaker or
                    // waiting for another live chunk during the echo suppression interval.
                    let frames = AVAudioFrameCount(MicFormat.listen.sampleRate * 0.16)
                    if let quiet = AVAudioPCMBuffer(pcmFormat: MicFormat.listen, frameCapacity: frames) {
                        quiet.frameLength = quiet.frameCapacity
                        quiet.floatChannelData?[0].update(repeating: 0, count: Int(quiet.frameLength))
                        _ = try? await asr.process(audioBuffer: quiet)
                    }
                    self.lock.withLock { self.decoding = packet.generation }
                }
                guard !Task.isCancelled else { break }
                _ = try? await asr.process(audioBuffer: packet.buffer)
                let rearm = self.lock.withLock {
                    defer { self.ended = false }
                    return self.ended && self.decoding == self.generation
                }
                // Between user turns preserve any new speech during the debounce window.
                if rearm, !Task.isCancelled { try? await asr.rearm(keepTranscript: false) }
            }
        }
    }

    public func feed(_ buffer: AVAudioPCMBuffer) {
        let epoch = lock.withLock { generation }
        // The tap reuses its buffer: copy it before it crosses threads.
        guard let copy = AVAudioPCMBuffer(pcmFormat: buffer.format, frameCapacity: buffer.frameLength) else { return }
        copy.frameLength = buffer.frameLength
        let channels = Int(buffer.format.channelCount)
        if let src = buffer.floatChannelData, let dst = copy.floatChannelData {
            for c in 0..<channels { dst[c].update(from: src[c], count: Int(buffer.frameLength)) }
        }
        input.yield(Packet(generation: epoch, buffer: copy))
    }

    public func reset() { lock.withLock { generation += 1 } }

    public func stop() {
        reset()
        input.finish()
        task?.cancel()
    }
}

public final class PocketSpeaker: CallSpeaker, @unchecked Sendable {
    private let tts: PocketTtsManager
    private let voice: String

    public init(tts: PocketTtsManager, voice: String) {
        self.tts = tts
        self.voice = voice
    }

    public func audio(for sentence: String) async throws -> [AVAudioPCMBuffer] {
        let r = try await tts.synthesizeDetailed(text: sentence, voice: voice)
        let format = AVAudioFormat(standardFormatWithSampleRate: Double(PocketTtsConstants.audioSampleRate), channels: 1)!
        guard let b = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: AVAudioFrameCount(r.samples.count)) else { return [] }
        b.frameLength = AVAudioFrameCount(r.samples.count)
        r.samples.withUnsafeBufferPointer { b.floatChannelData![0].update(from: $0.baseAddress!, count: r.samples.count) }
        return [b]
    }
}

// MARK: - Apple's speech: Intel Macs and languages Parakeet doesn't know

/// On-device recognition; you've finished when the words stop changing for `pause` seconds.
public final class AppleListener: CallListener, @unchecked Sendable {
    public var onPartial: (@Sendable (String) -> Void)?
    public var onTurn: (@Sendable (String) -> Void)?
    private let recognizer: SFSpeechRecognizer
    private let lock = NSLock()
    private var request: SFSpeechAudioBufferRecognitionRequest?
    private var task: SFSpeechRecognitionTask?
    private var latest = ""
    private var timer: DispatchWorkItem?
    /// Bumped by reset: a result of the request before it (it can still arrive) is never heard.
    private var generation = 0
    private let pause: TimeInterval

    public init?(pause: TimeInterval = 1.0) {
        guard let r = SFSpeechRecognizer(), r.isAvailable, r.supportsOnDeviceRecognition else { return nil }
        recognizer = r
        self.pause = pause
    }

    public func feed(_ buffer: AVAudioPCMBuffer) {
        let req = lock.withLock { () -> SFSpeechAudioBufferRecognitionRequest in
            if let request { return request }
            let r = SFSpeechAudioBufferRecognitionRequest()
            r.requiresOnDeviceRecognition = true
            r.shouldReportPartialResults = true
            r.addsPunctuation = true
            request = r
            let mine = generation
            task = recognizer.recognitionTask(with: r) { [weak self] result, _ in
                guard let self, self.lock.withLock({ self.generation == mine }),
                      let text = result?.bestTranscription.formattedString, !text.isEmpty else { return }
                self.heard(text)
            }
            return r
        }
        req.append(buffer)
    }

    private func heard(_ text: String) {
        lock.withLock {
            latest = text
            timer?.cancel()
            let item = DispatchWorkItem { [weak self] in self?.finishTurn() }
            timer = item
            DispatchQueue.global().asyncAfter(deadline: .now() + pause, execute: item)
        }
        onPartial?(text)
    }

    private func finishTurn() {
        let said = lock.withLock { latest }
        reset()
        if !said.isEmpty { onTurn?(said) }
    }

    public func reset() {
        lock.withLock {
            generation += 1
            timer?.cancel()
            timer = nil
            latest = ""
            request?.endAudio()
            task?.cancel()
            request = nil
            task = nil
        }
    }

    public func stop() { reset() }
}

/// Apple's voices, rendered into the call's player (so echo cancellation knows what's playing).
public final class AppleSpeaker: CallSpeaker, @unchecked Sendable {
    private let synth = AVSpeechSynthesizer()

    public init() {}

    public func audio(for sentence: String) async throws -> [AVAudioPCMBuffer] {
        let utterance = AVSpeechUtterance(string: sentence)
        return await withCheckedContinuation { c in
            var out: [AVAudioPCMBuffer] = []
            var done = false
            synth.write(utterance) { buffer in
                guard !done else { return }
                if let pcm = buffer as? AVAudioPCMBuffer, pcm.frameLength > 0 {
                    out.append(pcm)
                } else {
                    done = true
                    c.resume(returning: out)
                }
            }
        }
    }
}

public enum CallEngines {
    /// Parakeet needs Apple Silicon (it runs on the Neural Engine); it and PocketTTS speak English.
    public static var fluidAudioSupported: Bool {
        #if arch(arm64)
        let english = Locale.current.language.languageCode?.identifier == "en"
        return english
        #else
        return false
        #endif
    }
}
