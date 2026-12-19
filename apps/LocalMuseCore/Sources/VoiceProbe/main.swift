// The call's echo and cutting-in rules on the real speech models, with no microphone or speaker
// (apps/scripts/voice-synthetic-test.sh, design §16). A scripted caller (macOS `say`) talks to Parakeet in real time;
// the assistant's replies are rendered by PocketTTS and fed back quieter, as the echo that's left after echo
// cancellation. It checks what the call would do: transcribe each turn exactly, never cut in on its own echo, and
// stop when the caller says "stop" over it, with and without lowering its voice when it hears them (DoubleTalk).
// It bypasses the call screen, the audio engine, Apple's echo cancellation and the room.
import AVFoundation
import Foundation
import LocalMuseCore
import LocalMuseVoice

let rate = 16_000
let frame = 320 // 20 ms, as the app's playback loudness

final class Heard: @unchecked Sendable {
    private let lock = NSLock()
    private var partials: [String] = []
    private var finals: [String] = []
    func partial(_ s: String) { lock.withLock { partials.append(s) } }
    func final(_ s: String) { lock.withLock { finals.append(s) } }
    func clear() { lock.withLock { partials = []; finals = [] } }
    var allPartials: [String] { lock.withLock { partials } }
    var allFinals: [String] { lock.withLock { finals } }
}

enum ProbeError: Error { case say, audio }

func caller(_ text: String) throws -> [Float] {
    let file = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString + ".aiff")
    defer { try? FileManager.default.removeItem(at: file) }
    let p = Process()
    p.executableURL = URL(fileURLWithPath: "/usr/bin/say")
    p.arguments = ["-v", "Samantha", "-o", file.path, text]
    try p.run()
    p.waitUntilExit()
    guard p.terminationStatus == 0 else { throw ProbeError.say }
    let f = try AVAudioFile(forReading: file)
    let b = AVAudioPCMBuffer(pcmFormat: f.processingFormat, frameCapacity: AVAudioFrameCount(f.length))!
    try f.read(into: b)
    return try samples(b)
}

func samples(_ b: AVAudioPCMBuffer) throws -> [Float] {
    guard let m = MicFormat.Converter().convert(b), let p = m.floatChannelData?[0] else { throw ProbeError.audio }
    return Array(UnsafeBufferPointer(start: p, count: Int(m.frameLength)))
}

func buffer(_ s: ArraySlice<Float>) -> AVAudioPCMBuffer {
    let b = AVAudioPCMBuffer(pcmFormat: MicFormat.listen, frameCapacity: AVAudioFrameCount(s.count))!
    b.frameLength = AVAudioFrameCount(s.count)
    s.withUnsafeBufferPointer { b.floatChannelData![0].update(from: $0.baseAddress!, count: s.count) }
    return b
}

func rms(_ s: ArraySlice<Float>) -> Float {
    s.isEmpty ? 0 : (s.reduce(0) { $0 + $1 * $1 } / Float(s.count)).squareRoot()
}

/// Sample `j` of `pcm`, or silence outside it.
func sample(_ pcm: [Float], _ j: Int) -> Float { j >= 0 && j < pcm.count ? pcm[j] : 0 }

/// The loudest 20 ms of playback in DoubleTalk's window ending at frame `i` (the app's far end).
func farEnd(_ pcm: [Float], at i: Int) -> Float {
    var loudest: Float = 0
    for k in max(0, i - Int((DoubleTalk.window / 0.02).rounded()))...i {
        let lo = min(k * frame, pcm.count), hi = min((k + 1) * frame, pcm.count)
        loudest = max(loudest, rms(pcm[lo..<hi]))
    }
    return loudest
}

func norm(_ s: String) -> String {
    s.lowercased().split(whereSeparator: { !$0.isLetter && !$0.isNumber }).joined(separator: " ")
}

func reply(_ text: String, _ speaker: PocketSpeaker) async throws -> (sentences: [String], pcm: [Float]) {
    var stream = SentenceStream()
    let sentences = stream.flush(text)
    var pcm: [Float] = []
    for s in sentences { for b in try await speaker.audio(for: s) { pcm += try samples(b) } }
    return (sentences, pcm)
}

/// One stretch of microphone input in real time, 20 ms at a time. `make(i)` gives frame i.
func feed(_ listener: ParakeetListener, frames: Int, _ make: (Int) -> ArraySlice<Float>) async {
    for i in 0..<frames {
        listener.feed(buffer(make(i)))
        try? await Task.sleep(nanoseconds: 20_000_000)
    }
}

let conversation: [(String, String)] = [
    ("What time is it in Tokyo", "It is eight in the morning there."),
    ("What about London", "It is midnight in London."),
    ("Where is my meeting", "Your meeting is at the library."),
    ("Who will be there", "Sarah and David are coming."),
    ("When does it start", "It starts at eleven tomorrow."),
    ("How long will it take", "It should take about an hour."),
    ("Do I have time for lunch", "Yes you have an hour for lunch."),
    ("Find a quiet place nearby", "There is a cafe across the street."),
    ("Can I walk there", "Yes it is a short walk."),
    ("Thank you very much", "You are welcome."),
]

/// After the assistant speaks, the call resets recognition and drops 0.6 s of tail (EchoTail).
func afterReply(_ listener: ParakeetListener) async {
    listener.reset()
    try? await Task.sleep(nanoseconds: UInt64(EchoTail.ignore * 1e9))
}

struct Echo { let delayMs: Int; let amp: Float; let onsetMs: Int }

func run() async throws -> Bool {
    let folder = ProcessInfo.processInfo.environment["KREWBOT_VOICE_MODELS"].map { URL(fileURLWithPath: $0) }
        ?? FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask)[0].appendingPathComponent("krewbot-voice-probe")
    let root = try await VoiceModelDownloader(folder: folder).ensure(cellular: true)
    let models = try await VoiceModelSet.load(root: root)
    let listener = await ParakeetListener(asr: models.asr)
    defer { listener.stop() }
    let heard = Heard()
    listener.onPartial = { heard.partial($0) }
    listener.onTurn = { heard.final($0) }
    let speaker = PocketSpeaker(tts: models.tts, voice: VoiceModelSet.defaultVoice)
    var ok = true

    // 1. A ten-turn conversation, each reply coming back as 15% echo 40 ms late.
    print("== conversation (echo 15%, 40 ms)")
    var exact = 0, echoCuts = 0, echoDucks = 0
    var latencies: [Int] = []
    for (prompt, answer) in conversation {
        heard.clear()
        let speech = try caller(prompt)
        let speechFrames = speech.count / frame + 1
        var wordsEnd = Date()
        var finalAt: Date?
        for i in 0..<(speechFrames + 200) { // up to 4 s of quiet after the words
            let lo = min(i * frame, speech.count)
            listener.feed(buffer(i < speechFrames ? speech[lo..<min(lo + frame, speech.count)] : ArraySlice(repeating: 0, count: frame)))
            try? await Task.sleep(nanoseconds: 20_000_000)
            if i == speechFrames - 1 { wordsEnd = Date() }
            if i >= speechFrames, !heard.allFinals.isEmpty { finalAt = Date(); break }
        }
        let finals = heard.allFinals
        let good = finals.count == 1 && norm(finals[0]) == norm(prompt)
        if good { exact += 1 }
        if let finalAt { latencies.append(Int(finalAt.timeIntervalSince(wordsEnd) * 1000)) }
        print("  \(good ? "ok " : "BAD") \(prompt) -> \(finals)")

        let (sentences, pcm) = try await reply(answer, speaker)
        heard.clear()
        let delay = 40 * rate / 1000
        var talk = DoubleTalk()
        let frames = (pcm.count + delay) / frame + 1
        await feed(listener, frames: frames) { i in
            var samples = [Float](repeating: 0, count: frame)
            for n in 0..<frame { samples[n] = sample(pcm, i * frame + n - delay) * 0.15 }
            let mic = ArraySlice(samples)
            let far = farEnd(pcm, at: i)
            if talk.heard(near: rms(mic), far: far, at: Double(i) * 0.02) { echoDucks += 1; talk = DoubleTalk() }
            return mic
        }
        try? await Task.sleep(nanoseconds: 300_000_000)
        if (heard.allPartials + heard.allFinals).contains(where: { BargeIn.isUser($0, saying: sentences) }) { echoCuts += 1; print("  ECHO cut in: \(answer)") }
        await afterReply(listener)
    }
    let median = latencies.sorted()[safe: latencies.count / 2] ?? -1
    print("  exact \(exact)/10, echo cut-ins \(echoCuts), echo ducks \(echoDucks), median final after words \(median) ms")
    if exact < 9 || echoCuts > 0 || echoDucks > 0 { ok = false }

    // 2. Cutting in over a reply: echo only (must never stop or lower it), "Stop", "Please stop talking now"; voice
    // lowering off and on. Two stress pairings of echo delay, loudness and when the caller starts, and an echo just
    // under DoubleTalk's threshold (45%, echo only: a speaker turned up loud, before echo cancellation settles).
    print("== cutting in")
    let replies = ["We can take the train to the station and then walk to the park.", "Your meeting is at the library tomorrow morning."]
    let echoes = [Echo(delayMs: 40, amp: 0.06, onsetMs: 300), Echo(delayMs: 160, amp: 0.20, onsetMs: 800), Echo(delayMs: 80, amp: 0.45, onsetMs: 500)]
    var falseDucks = 0, missedDucks = 0
    var tally: [String: (stops: Int, of: Int, ms: [Int])] = [:]
    for text in replies {
        let (sentences, pcm) = try await reply(text, speaker)
        for echo in echoes {
            let callers: [String?] = echo.amp > 0.3 ? [nil] : [nil, "Stop", "Please stop talking now"]
            for what in callers {
                let voice = try what.map(caller) ?? []
                let reps = what == "Stop" ? 3 : 1
                for trial in 0..<(reps * 2) {
                    let duck = trial % 2 == 1
                    heard.clear()
                    let delay = echo.delayMs * rate / 1000, onset = echo.onsetMs * rate / 1000
                    let frames = max(pcm.count + delay, onset + voice.count) / frame + 75
                    var talk = DoubleTalk()
                    var stoppedAt: Int?, duckedAt: Int?, duckedUntil = -1
                    var seen = 0
                    await feed(listener, frames: frames) { i in
                        let partials = heard.allPartials
                        if stoppedAt == nil, partials[seen...].contains(where: { BargeIn.isUser($0, saying: sentences) }) { stoppedAt = i }
                        seen = partials.count
                        let gain: Float = stoppedAt != nil ? 0 : (i <= duckedUntil ? 0.25 : 1)
                        var samples = [Float](repeating: 0, count: frame)
                        for n in 0..<frame {
                            let j = i * frame + n
                            samples[n] = sample(pcm, j - delay) * echo.amp * gain + sample(voice, j - onset)
                        }
                        let mic = ArraySlice(samples)
                        if stoppedAt == nil {
                            let far = farEnd(pcm, at: i)
                            if talk.heard(near: rms(mic), far: far, at: Double(i) * 0.02), duck {
                                if duckedAt == nil { duckedAt = i }
                                duckedUntil = i + 50 // a second
                            }
                        }
                        return mic
                    }
                    try? await Task.sleep(nanoseconds: 300_000_000)
                    if stoppedAt == nil, (heard.allPartials + heard.allFinals).contains(where: { BargeIn.isUser($0, saying: sentences) }) { stoppedAt = frames }
                    if duck, what == nil, duckedAt != nil { falseDucks += 1 }
                    if duck, what != nil, duckedAt == nil { missedDucks += 1 }
                    let ms = stoppedAt.map { $0 * 20 - echo.onsetMs }
                    let key = "\(what ?? "echo only") duck=\(duck ? "on " : "off")"
                    var t = tally[key] ?? (0, 0, [])
                    t.of += 1
                    if stoppedAt != nil { t.stops += 1; if let ms { t.ms.append(ms) } }
                    tally[key] = t
                    var line = "  \(key) echo \(echo.delayMs)ms/\(Int(echo.amp * 100))%: "
                    line += ms.map { "stopped after \($0) ms" } ?? "went on"
                    if let duckedAt { line += ", lowered after \(duckedAt * 20 - echo.onsetMs) ms" }
                    line += " | " + (heard.allPartials.last ?? "-")
                    print(line)
                    await afterReply(listener)
                }
            }
        }
    }
    for key in tally.keys.sorted() {
        let t = tally[key]!
        var line = "  \(key): \(t.stops)/\(t.of) stopped"
        if !t.ms.isEmpty { line += ", median \(t.ms.sorted()[t.ms.count / 2]) ms after the caller started" }
        print(line)
    }
    print("  echo lowered it \(falseDucks) times; a caller didn't lower it \(missedDucks) times")
    for duck in ["off", "on "] {
        if tally["echo only duck=\(duck)"]?.stops ?? 0 > 0 { ok = false }
        if let t = tally["Please stop talking now duck=\(duck)"], t.stops < t.of { ok = false }
    }
    // A lone "Stop" over the reply is measured, not required: recognition misses some (the counts above).
    if falseDucks > 0 || missedDucks > 0 { ok = false }
    print(ok ? "PASS" : "FAIL")
    return ok
}

extension Array { subscript(safe i: Int) -> Element? { indices.contains(i) ? self[i] : nil } }

Task.detached {
    do { exit(try await run() ? 0 : 1) } catch {
        FileHandle.standardError.write(Data("voice probe: \(error)\n".utf8))
        exit(2)
    }
}
dispatchMain()
