// Voice calls (design §16, decisions of 2026-12-01): a turn-based call with your assistant. What you say is
// recognised on the device and sent to the chat like a typed message; the assistant's reply is spoken sentence by
// sentence as it streams; the assistant says what it's doing in its own words, and the call checks in when a task runs
// long; an approval is announced once and decided only by a tap on the call screen. This file is the part with no audio in it, so it can be tested:
// the audio engine (LocalMuseUI/VoiceEngine.swift) only listens and speaks what these types decide.
import Foundation

public enum VoiceCalls {
    /// The alpha feature's id (`alpha.voiceCalls`).
    public static let alphaId = "voiceCalls"

    /// Whether calls show for this assistant: off until its owner turns the alpha feature on.
    public static func isOn(in info: ServerInfo?) -> Bool { AlphaFeatures.isOn(alphaId, in: info) }

    public static let offMessage = AlphaFeatures.offMessage("Voice calls")
}

// MARK: - Speaking the reply sentence by sentence

/// Cuts a reply that grows as it streams into sentences to speak (speak the first sentence while the rest is
/// still coming). Feed it the message's whole text each time; it returns only sentences it hasn't returned before.
public struct SentenceStream: Equatable, Sendable {
    /// How much of the text has been handed out already.
    private var spoken = 0

    public init() {}

    /// The new complete sentences in `text` (the reply so far).
    public mutating func feed(_ text: String) -> [String] {
        let chars = Array(text)
        guard spoken < chars.count else { return [] }
        var out: [String] = []
        var start = spoken
        var i = spoken
        while i < chars.count {
            if Self.endsSentence(chars, at: i) {
                let piece = Self.speakable(String(chars[start...i]))
                if !piece.isEmpty { out.append(piece) }
                start = i + 1
            }
            i += 1
        }
        spoken = start
        return out
    }

    /// The rest, once the reply is complete.
    public mutating func flush(_ text: String) -> [String] {
        var out = feed(text)
        let chars = Array(text)
        if spoken < chars.count {
            let piece = Self.speakable(String(chars[spoken...]))
            if !piece.isEmpty { out.append(piece) }
            spoken = chars.count
        }
        return out
    }

    /// A sentence ends at . ! ? … followed by a space or a line break, or at a blank line (a paragraph, a list).
    /// Not at a decimal point ("3.5"), and not after a common abbreviation ("e.g.", "Dr.").
    static func endsSentence(_ c: [Character], at i: Int) -> Bool {
        let ch = c[i]
        if ch == "\n" { return i + 1 < c.count && c[i + 1] == "\n" || (i > 0 && !c[i - 1].isWhitespace && i + 1 < c.count && Self.startsListItem(c, at: i + 1)) }
        guard ".!?…".contains(ch) else { return false }
        guard i + 1 < c.count else { return false } // the stream may still be mid-word ("3." of "3.5")
        guard c[i + 1].isWhitespace else { return false }
        if ch == "." {
            var j = i - 1
            while j >= 0, c[j].isLetter { j -= 1 }
            let word = String(c[(j + 1)..<i]).lowercased()
            if abbreviations.contains(word) { return false }
            if j >= 0, c[j] == ".", word.count == 1 { return false } // "e.g.", "U.S."
        }
        return true
    }

    private static func startsListItem(_ c: [Character], at i: Int) -> Bool {
        var j = i
        while j < c.count, c[j] == " " { j += 1 }
        guard j < c.count else { return false }
        if "-*•".contains(c[j]) { return true }
        var k = j
        while k < c.count, c[k].isNumber { k += 1 }
        return k > j && k < c.count && c[k] == "."
    }

    private static let abbreviations: Set<String> = ["mr", "mrs", "ms", "dr", "st", "vs", "etc", "e.g", "i.e", "jr", "sr", "no", "approx", "min", "max", "ft", "inc"]

    /// The words to say: Markdown taken out (emphasis, code marks, headings, list marks, links keep their text,
    /// bare web addresses become "a link").
    public static func speakable(_ s: String) -> String {
        var t = s
        t = t.replacingOccurrences(of: #"\[([^\]]+)\]\([^)]*\)"#, with: "$1", options: .regularExpression)
        t = t.replacingOccurrences(of: #"https?://\S+"#, with: "a link", options: .regularExpression)
        t = t.replacingOccurrences(of: #"(?m)^\s*(#{1,6}\s+|[-*•]\s+|\d+\.\s+|>\s*)"#, with: "", options: .regularExpression)
        t = t.replacingOccurrences(of: #"[*_`~]+"#, with: "", options: .regularExpression)
        t = t.replacingOccurrences(of: #"\s+"#, with: " ", options: .regularExpression)
        return t.trimmingCharacters(in: .whitespacesAndNewlines)
    }
}

// MARK: - Checking in while it works

/// What the call says when the assistant has been quiet a while during a long task. The assistant says what it's
/// doing in its own words (the voice-call skill); tool names and browser steps are never read out.
public enum CheckIn {
    /// The first check-in, this long after anything was said; then one every `every`.
    public static let first: TimeInterval = 8
    public static let every: TimeInterval = 15

    static let lines = [
        "Still on it.", "Bear with me, I'm still working on it.", "Almost there.", "Just a little longer.",
        "This one's taking a bit, hang on.", "Still going, one moment.",
    ]

    /// The `n`th check-in of a turn (0 first): never the same line twice in a row.
    public static func line(_ n: Int) -> String { lines[n % lines.count] }

    /// Said once as a call starts on the model of the Mac (`provider`, the one in use): its replies take a while.
    public static func opening(provider: String?) -> String? {
        provider == ModelProvider.macLocal.rawValue ? "Replies may be slow on this Mac's model." : nil
    }
}

// MARK: - Cutting in

public enum BargeIn {
    /// Whether words heard while the assistant speaks are the user cutting in: an explicit stop or two or more of the
    /// user's own words. At a call's start, before echo cancellation has adapted, the microphone hears the assistant's
    /// own voice and it cut itself off (TestFlight 2026-12-02). Its echo is whole words of what it's saying, in order: a
    /// short word of the user's ("no", "on") isn't its echo for being inside one of its words.
    public static func isUser(_ heard: String, saying: [String]) -> Bool {
        let h = Heard(heard, saying: saying)
        // A short stop command can follow a fragment of our own playback.
        if h.tokens.last == "stop", !h.said.contains("stop") { return true }
        guard h.tokens.count >= 2, h.novel >= 2 else { return false }
        if h.echoed * 2 < h.tokens.count { return true }
        // A microphone can catch the start of playback and then the user's words in the same partial ("we can" +
        // "change the subject"): what follows a run of its own words counts on its own.
        return h.lead >= 2 && h.novel * 2 > h.tokens.count - h.lead
    }

    /// Whether what's heard is the assistant's own words (its echo), not something the user said over it: all of it,
    /// or all but one misheard word among three or more of its own.
    public static func isEcho(_ heard: String, saying: [String]) -> Bool {
        let h = Heard(heard, saying: saying)
        return h.novel == 0 || (h.novel == 1 && h.echoed >= 3)
    }

    /// What the user said: the heard text without the run of the assistant's own words it starts with, three or more
    /// (two can be the user's own: "book it for Friday" over "Should I book it?").
    public static func withoutEcho(_ heard: String, saying: [String]) -> String {
        let h = Heard(heard, saying: saying)
        guard h.leadWords > 0, h.leadWords < h.raw.count else { return heard }
        return String(heard[h.raw[h.leadWords].startIndex...])
    }

    /// The heard words, with a word of the assistant's split by recognition joined again ("to morrow"), each marked
    /// its echo or not.
    private struct Heard {
        let raw: [Substring]
        let said: Set<String>
        var tokens: [String] = []
        /// How many heard words each token is.
        var spans: [Int] = []
        var echo: [Bool] = []
        /// Tokens at the start that are a run of one of its sentences, in order.
        var lead = 0

        init(_ heard: String, saying: [String]) {
            raw = heard.split(whereSeparator: { !$0.isLetter && !$0.isNumber && $0 != "'" })
            let sentences = saying.map { BargeIn.numbers(BargeIn.words($0)).map { $0.word } }
            said = Set(sentences.joined())
            // Numbers as digits, whether heard as words or digits ("eighty nine", "89").
            let heardWords = BargeIn.numbers(raw.map { $0.lowercased() })
            let words = heardWords.map { $0.word }
            var i = 0
            while i < words.count {
                var n = 1
                for m in [3, 2] where i + m <= words.count && said.contains(words[i..<(i + m)].joined()) { n = m; break }
                tokens.append(words[i..<(i + n)].joined())
                spans.append(heardWords[i..<(i + n)].reduce(0) { $0 + $1.span })
                i += n
            }
            echo = tokens.map { $0.count >= 4 && said.contains($0) }
            for k in tokens.indices.dropLast() where sentences.contains(where: { Self.follows(tokens[k], tokens[k + 1], in: $0) }) {
                echo[k] = true
                echo[k + 1] = true
            }
            lead = sentences.map { Self.run(tokens, in: $0) }.max() ?? 0
        }

        var echoed: Int { echo.filter { $0 }.count }
        var novel: Int { tokens.count - echoed }
        /// Heard words in the leading run.
        var leadWords: Int { lead >= 3 ? spans.prefix(lead).reduce(0, +) : 0 }

        static func follows(_ a: String, _ b: String, in s: [String]) -> Bool {
            s.indices.dropLast().contains { s[$0] == a && s[$0 + 1] == b }
        }

        /// How many of `t` from the start are a run of `s`.
        static func run(_ t: [String], in s: [String]) -> Int {
            s.indices.map { j in zip(t, s[j...]).prefix(while: { $0 == $1 }).count }.max() ?? 0
        }
    }

    /// Number words as digits, a tens word and a ones word together ("eighty nine" is "89"), with how many words each
    /// is. "One" stays a word: it's more often "a later one" than a number.
    static func numbers(_ words: [String]) -> [(word: String, span: Int)] {
        var out: [(word: String, span: Int)] = []
        var i = 0
        while i < words.count {
            if let tens = tensWords[words[i]], i + 1 < words.count, let ones = onesWords[words[i + 1]], ones > 0 {
                out.append((word: String(tens + ones), span: 2))
                i += 2
            } else {
                let w = words[i]
                let value: Int? = tensWords[w] ?? onesWords[w]
                out.append((word: value.map { String($0) } ?? w, span: 1))
                i += 1
            }
        }
        return out
    }

    private static let onesWords: [String: Int] = [
        "zero": 0, "two": 2, "three": 3, "four": 4, "five": 5, "six": 6, "seven": 7, "eight": 8, "nine": 9, "ten": 10,
        "eleven": 11, "twelve": 12, "thirteen": 13, "fourteen": 14, "fifteen": 15, "sixteen": 16, "seventeen": 17,
        "eighteen": 18, "nineteen": 19,
    ]
    private static let tensWords: [String: Int] = [
        "twenty": 20, "thirty": 30, "forty": 40, "fifty": 50, "sixty": 60, "seventy": 70, "eighty": 80, "ninety": 90,
    ]

    static func words(_ s: String) -> [String] {
        s.lowercased().split(whereSeparator: { !$0.isLetter && !$0.isNumber && $0 != "'" }).map(String.init)
    }
}

// MARK: - Someone talking over the reply

/// What the call does when someone may be talking over the assistant: a voice pauses the reply (the first time in a
/// reply; after that it only lowers it, so a TV doesn't keep stopping it), the caller's words stop it, and without words
/// it goes on where it paused. Words said over it that don't stop it are sent once it's done, never dropped.
public struct CutIn: Sendable {
    public enum Action: Equatable, Sendable { case pause, duck, resume, stop }

    /// How long a voice pauses the reply, or lowers it, before it goes on without words.
    public static let pauseFor: TimeInterval = 1.5
    public static let duckFor: TimeInterval = 1

    /// Paused or lowered until then.
    public private(set) var until: Date?
    private var pausedThisReply = false
    /// What it was saying when it was cut: the caller's words are sent without its echo in front.
    private var cutOver: [String] = []
    /// Said over the reply, not enough to stop it: sent once it's done.
    public private(set) var saidOver: String?

    public init() {}

    /// A voice over the reply (DoubleTalk). Not pushed back by more voice: a TV mustn't keep it paused or low.
    public mutating func voice(at t: Date) -> Action? {
        guard until == nil else { return nil }
        if pausedThisReply {
            until = t + Self.duckFor
            return .duck
        }
        pausedThisReply = true
        until = t + Self.pauseFor
        return .pause
    }

    /// The time passing: a voice without words, and the reply goes on.
    public mutating func tick(at t: Date) -> Action? {
        guard let until, t > until else { return nil }
        self.until = nil
        return .resume
    }

    /// Words heard while it speaks, as they come.
    public mutating func partial(_ text: String, saying: [String]) -> Action? {
        BargeIn.isUser(text, saying: saying) ? cut(saying) : nil
    }

    /// Words heard to the end. `speaking`: the reply still plays. What to do, and the words to send now.
    public mutating func turn(_ text: String, speaking: Bool, saying: [String]) -> (action: Action?, send: String?) {
        var action: Action?
        if speaking {
            guard BargeIn.isUser(text, saying: saying) else {
                // Too short to cut in ("yes"), and not its own echo: sent once it's done.
                if !BargeIn.isEcho(text, saying: saying) {
                    let said = BargeIn.withoutEcho(text, saying: saying)
                    saidOver = saidOver.map { $0 + " " + said } ?? said
                }
                return (nil, nil)
            }
            action = cut(saying)
        }
        let said = BargeIn.withoutEcho(text, saying: cutOver)
        let send = saidOver.map { $0 + " " + said } ?? said
        cutOver = []
        saidOver = nil
        return (action, send)
    }

    /// The reply is over: whether to bring its voice back, and what was said over it to send.
    public mutating func done() -> (resume: Bool, send: String?) {
        let out = (until != nil, saidOver)
        self = CutIn()
        return out
    }

    /// The microphone was muted: what was heard and kept isn't sent.
    public mutating func forgetWords() {
        saidOver = nil
        cutOver = []
    }

    /// The caller's words stop the reply; what they said over it before is sent with them.
    private mutating func cut(_ saying: [String]) -> Action {
        cutOver = saying
        until = nil
        pausedThisReply = false
        return .stop
    }
}

// MARK: - Following the reply during a call

/// What the call does next, as the assistant's turn comes in.
public enum CallCue: Equatable, Sendable {
    /// Say these words (a sentence of the reply).
    case say(String)
    /// Check in while the assistant works quietly, over the working sound.
    case status(String)
    /// Say that an approval waits on screen: only a tap decides it, never what's said on the call.
    case approval(id: Int, prompt: String)
    /// The assistant finished its turn: listen again.
    case turnDone
}

/// Follows one chat during a call: after the user speaks, it turns the assistant's reply, its tool work and its
/// approvals into cues, each said once. Pure: it's fed the session's messages and approvals and the time.
public struct CallFollower: Sendable {
    public let chatId: String
    /// Messages at or before this one are history: never spoken.
    private var after: String?
    private var streams: [String: SentenceStream] = [:]
    private var finished: Set<String> = []
    private var announcedApprovals: Set<Int> = []
    /// When something was last said or heard; check-ins count from here.
    private var lastSpoke: Date?
    private var checkIns = 0
    private var waitingForReply = false

    public init(chatId: String, after messageId: String?) {
        self.chatId = chatId
        self.after = messageId
    }

    /// The user said something that was sent as message `id`: what comes after it is the reply.
    public mutating func userSent(_ id: String, now: Date = Date()) {
        after = id
        waitingForReply = true
        lastSpoke = now
        checkIns = 0
    }

    /// The user cut in: what's left of the current reply isn't said.
    public mutating func interrupted(_ messages: [Message]) {
        for m in replies(messages) {
            // The stream may keep growing before the interruption becomes a sent message.
            finished.insert(m.id)
            streams[m.id] = nil
        }
    }

    /// `speaking`: the call is still saying something, so it isn't quiet.
    public mutating func update(messages: [Message], approvals: [Approval], now: Date, speaking: Bool = false) -> [CallCue] {
        var cues: [CallCue] = []
        if speaking { lastSpoke = now }
        let mine = replies(messages)
        for m in mine where !finished.contains(m.id) {
            var stream = streams[m.id] ?? SentenceStream()
            // What it wrote before a tool is finished ("Let me check your email."): said now, not when the turn ends.
            var said = stream.flush(Self.textBeforeLastTool(m))
            said += m.status == .streaming ? stream.feed(m.text) : stream.flush(m.text)
            streams[m.id] = stream
            for s in said { cues.append(.say(s)); lastSpoke = now }
            if m.status != .streaming { finished.insert(m.id) }
        }
        for a in approvals.sorted(by: { $0.id < $1.id }) where a.status == .pending && (a.chatId == chatId || a.parentChatId == chatId) && !announcedApprovals.contains(a.id) {
            announcedApprovals.insert(a.id)
            cues.append(.approval(id: a.id, prompt: Self.prompt(for: a)))
        }
        let pending = approvals.contains { $0.status == .pending && ($0.chatId == chatId || $0.parentChatId == chatId) }
        if waitingForReply, !mine.isEmpty, mine.allSatisfy({ $0.status != .streaming }), !pending {
            waitingForReply = false
            cues.append(.turnDone)
        } else if waitingForReply, !pending, cues.isEmpty, let lastSpoke,
                  now.timeIntervalSince(lastSpoke) >= (checkIns == 0 ? CheckIn.first : CheckIn.every) {
            cues.append(.status(CheckIn.line(checkIns)))
            checkIns += 1
            self.lastSpoke = now
        }
        return cues
    }

    /// The text parts before the message's last tool: complete, since the assistant moved on to the tool.
    static func textBeforeLastTool(_ m: Message) -> String {
        guard let last = m.parts.lastIndex(where: { if case .tool = $0 { return true } else { return false } }) else { return "" }
        return m.parts[..<last].compactMap { if case .text(let t) = $0 { return t.text } else { return nil } }.joined()
    }

    /// The assistant's messages after the last thing the user said.
    private func replies(_ messages: [Message]) -> [Message] {
        let inChat = messages.filter { $0.chatId == chatId }
        let start: Int
        if let after, let i = inChat.firstIndex(where: { $0.id == after }) { start = i + 1 } else if after == nil { start = 0 } else { return [] }
        return inChat[start...].filter { $0.author == .agent }
    }

    /// "I need your OK on screen to send the report to Ana." Every approval, Ask-only or not: calls never take a
    /// spoken yes ("I'm not sure" or "is that right?" mustn't approve anything).
    public static func prompt(for a: Approval) -> String {
        let what = a.action.trimmingCharacters(in: .whitespacesAndNewlines).trimmingCharacters(in: CharacterSet(charactersIn: ".?"))
        let lowered = what.isEmpty ? "go ahead" : what.prefix(1).lowercased() + what.dropFirst()
        return "I need your OK on screen to \(lowered)."
    }

    /// The approval the call screen shows: the oldest one still pending in this chat or its workers.
    public static func onScreen(_ approvals: [Approval], chatId: String) -> Approval? {
        approvals.filter { $0.status == .pending && ($0.chatId == chatId || $0.parentChatId == chatId) }.min { $0.id < $1.id }
    }
}

// MARK: - How long a turn took

/// Durations of one call turn, for the device log (never words or audio): how long the last words took to become a
/// final transcript, from sending it to the first sentence playing, the gaps between sentences, and from the caller's
/// voice over the reply to the reply stopping (the player's stop, not the speaker going quiet).
public struct CallTimings: Equatable, Sendable {
    private var lastPartial: Date?
    private var finalMs: Int?
    private var sentAt: Date?
    private var replyMs: Int?
    private var gaps: [Int] = []
    private var voiceAt: Date?
    private var voices = 0
    private var pausedAt: Date?
    private var resumedMs: Int?
    private var stopMs: Int?
    private var ratio: Float?

    public init() {}
    private init(lastPartial: Date?) { self.lastPartial = lastPartial }

    public mutating func partial(at t: Date) { lastPartial = t }
    public mutating func turn(at t: Date) {
        finalMs = lastPartial.map { Self.ms(t, since: $0) }
        lastPartial = nil
    }
    public mutating func sent(at t: Date) { sentAt = t }
    public mutating func playbackStarted(gap: TimeInterval?, at t: Date) {
        if let sentAt, replyMs == nil { replyMs = Self.ms(t, since: sentAt) }
        if let gap { gaps.append(Int((gap * 1000).rounded())) }
    }
    /// The caller's voice heard over the reply (the first time this turn).
    public mutating func voice(at t: Date) {
        voices += 1
        if voiceAt == nil { voiceAt = t }
    }
    /// The reply paused for the voice, and when it went on without words.
    public mutating func paused(at t: Date) { if pausedAt == nil { pausedAt = t } }
    public mutating func resumed(at t: Date) { if resumedMs == nil, let pausedAt { resumedMs = Self.ms(t, since: pausedAt) } }
    public mutating func stopped(at t: Date) { if stopMs == nil { stopMs = voiceAt.map { Self.ms(t, since: $0) } } }
    /// The loudest the microphone was against the assistant's playback while it spoke (DoubleTalk's measure), to
    /// tune its threshold on real devices.
    public mutating func loudest(_ r: Float?) { if let r { ratio = max(ratio ?? 0, r) } }
    /// The reply went on: the voice wasn't the caller cutting in.
    public mutating func voiceIgnored() { voiceAt = nil }

    /// The turn's line, then a fresh count. Nil when nothing was measured.
    public mutating func line() -> String? {
        var parts: [String] = []
        if let finalMs { parts.append("final=\(finalMs)ms") }
        if let replyMs { parts.append("reply=\(replyMs)ms") }
        if let max = gaps.max() { parts.append("gaps=\(gaps.count) maxGap=\(max)ms") }
        if voices > 0 { parts.append("voices=\(voices)") }
        if pausedAt != nil { parts.append(resumedMs.map { "paused resumedAfter=\($0)ms" } ?? "paused") }
        if let stopMs { parts.append("voiceToStop=\(stopMs)ms") }
        if let ratio { parts.append(String(format: "micOverPlayback=%.2f", ratio)) }
        self = CallTimings(lastPartial: lastPartial) // the next words may already be coming in
        return parts.isEmpty ? nil : "call turn: " + parts.joined(separator: " ")
    }

    private static func ms(_ t: Date, since s: Date) -> Int { Int((t.timeIntervalSince(s) * 1000).rounded()) }
}
