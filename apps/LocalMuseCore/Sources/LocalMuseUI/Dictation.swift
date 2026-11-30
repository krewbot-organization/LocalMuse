// The composer mic (design §16): Apple's speech recognition, on device only, so audio never leaves the
// phone or Mac. The transcript streams into the message box; nothing is sent until the user sends.
import AVFoundation
import Observation
import Speech

@MainActor
@Observable
final class Dictation {
    private(set) var listening = false
    /// The text recognised so far in this dictation.
    private(set) var transcript = ""
    private(set) var error: String?
    /// What was said before the recognizer's current segment (B9: after a pause it starts a new one).
    private var committed = ""
    /// The current segment's latest text.
    private var segment = ""

    private let engine = AVAudioEngine()
    private var request: SFSpeechAudioBufferRecognitionRequest?
    private var task: SFSpeechRecognitionTask?

    func toggle() {
        if listening { stop() } else { Task { await start() } }
    }

    func start() async {
        error = nil
        transcript = ""
        committed = ""
        segment = ""
        guard await Self.authorize() else {
            error = "Allow Speech Recognition and the microphone for KrewBot in Settings to dictate."
            return
        }
        guard let recognizer = SFSpeechRecognizer(), recognizer.isAvailable else {
            error = "Dictation isn't available for this language."
            return
        }
        guard recognizer.supportsOnDeviceRecognition else {
            error = "On-device dictation isn't available for this language."
            return
        }
        do {
            #if os(iOS)
            let audio = AVAudioSession.sharedInstance()
            try audio.setCategory(.record, mode: .measurement, options: .duckOthers)
            try audio.setActive(true, options: .notifyOthersOnDeactivation)
            #endif
            let request = SFSpeechAudioBufferRecognitionRequest()
            request.requiresOnDeviceRecognition = true
            request.shouldReportPartialResults = true
            request.addsPunctuation = true
            self.request = request

            let input = engine.inputNode
            input.installTap(onBus: 0, bufferSize: 1024, format: input.outputFormat(forBus: 0)) { buffer, _ in
                request.append(buffer)
            }
            engine.prepare()
            try engine.start()
            listening = true

            task = recognizer.recognitionTask(with: request) { [weak self] result, error in
                let text = result?.bestTranscription.formattedString
                let final = result?.isFinal ?? false
                Task { @MainActor in
                    guard let self else { return }
                    if let text { self.take(text) }
                    if error != nil || final { self.stop() }
                }
            }
        } catch {
            self.error = error.localizedDescription
            stop()
        }
    }

    /// A partial result. After a pause the recognizer starts a new segment whose results hold only the new words: the
    /// box showed only those, so slow speech overwrote what came before (B9, a beta tester, 2026-11-25). A result that
    /// doesn't continue the current segment starts a new one after it.
    private func take(_ text: String) {
        (committed, segment) = Self.merge(committed: committed, segment: segment, result: text)
        transcript = Self.join(committed, segment)
    }

    static func merge(committed: String, segment: String, result: String) -> (committed: String, segment: String) {
        guard !segment.isEmpty, !continues(segment, with: result) else { return (committed, result) }
        return (join(committed, segment), result)
    }

    /// Whether `result` is the same segment as `previous`, perhaps revised ("I want" → "I wanted to", "Hi" → "High
    /// there"): it starts with the same word, or with the same first letters and isn't shorter. A new segment after a
    /// pause starts afresh with other words.
    static func continues(_ previous: String, with result: String) -> Bool {
        let words = { (s: String) in s.lowercased().split(whereSeparator: \.isWhitespace).map { $0.filter { $0.isLetter || $0.isNumber } } }
        guard let a = words(previous).first, let b = words(result).first else { return true }
        if a == b { return true }
        return result.count >= previous.count && a.prefix(2) == b.prefix(2)
    }

    static func join(_ a: String, _ b: String) -> String {
        a.isEmpty ? b : b.isEmpty ? a : a + " " + b
    }

    func stop() {
        guard listening || request != nil else { return }
        engine.stop()
        engine.inputNode.removeTap(onBus: 0)
        request?.endAudio()
        task?.finish()
        request = nil
        task = nil
        listening = false
        #if os(iOS)
        try? AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation)
        #endif
    }

    private static func authorize() async -> Bool {
        let speech = await withCheckedContinuation { c in
            SFSpeechRecognizer.requestAuthorization { c.resume(returning: $0 == .authorized) }
        }
        guard speech else { return false }
        #if os(iOS)
        return await AVAudioApplication.requestRecordPermission()
        #else
        return await AVCaptureDevice.requestAccess(for: .audio)
        #endif
    }
}
