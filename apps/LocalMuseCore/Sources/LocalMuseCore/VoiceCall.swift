// Voice calls (design §16, decisions V1–V10 of 2026-12-01): a turn-based call with your assistant. What you say is
// recognised on the device and sent to the chat like a typed message; the assistant's reply is spoken sentence by
// sentence as it streams; tool work is filled with a short spoken status; approvals are read aloud and answered by
// voice, except Ask-only ones, which wait on screen. This file is the part with no audio in it, so it can be tested:
// the audio engine (LocalMuseUI/VoiceEngine.swift) only listens and speaks what these types decide.
import Foundation

public enum VoiceCalls {
    /// The alpha feature's id (V3, `alpha.voiceCalls`).
    public static let alphaId = "voiceCalls"

    /// Whether calls show for this assistant: off until its owner turns the alpha feature on.
    public static func isOn(in info: ServerInfo?) -> Bool { AlphaFeatures.isOn(alphaId, in: info) }

    public static let offMessage = AlphaFeatures.offMessage("Voice calls")
}

// MARK: - Speaking the reply sentence by sentence

/// Cuts a reply that grows as it streams into sentences to speak (V2: speak the first sentence while the rest is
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

// MARK: - Spoken status while it works (V9)

public enum ToolStatusLine {
    /// The line for a running tool, from its name as the chat shows it: "Search the web" → "Searching the web…".
    /// A connector's "(linear)" is dropped. A name that doesn't start with a verb: "One moment…".
    public static func line(for toolName: String) -> String {
        var name = toolName.replacingOccurrences(of: #"\s*\([^)]*\)\s*$"#, with: "", options: .regularExpression)
            .trimmingCharacters(in: .whitespaces)
        name = name.replacingOccurrences(of: "?", with: "")
        let words = name.split(separator: " ", maxSplits: 1).map(String.init)
        guard let first = words.first, let verb = gerund(first) else { return "One moment…" }
        let rest = words.count > 1 ? " " + person(words[1]) : ""
        return verb + rest + "…"
    }

    /// "the user's" → "your", "the user" → "you": the assistant is talking to the user.
    private static func person(_ s: String) -> String {
        s.replacingOccurrences(of: "the user's", with: "your").replacingOccurrences(of: "the user", with: "you")
    }

    private static let irregular: [String: String] = [
        "run": "Running", "get": "Getting", "set": "Setting", "stop": "Stopping", "put": "Putting", "log": "Logging",
        "plan": "Planning", "ask": "Asking", "list": "Listing", "open": "Opening", "be": "Being", "see": "Seeing",
        "copy": "Copying", "go": "Going", "do": "Doing",
    ]
    /// Words a tool name may start with that aren't verbs.
    private static let notVerbs: Set<String> = ["krewbot", "krewbot's", "calendar", "calendar,", "friends", "bug", "move", "check-ins", "let", "import"]

    static func gerund(_ word: String) -> String? {
        let w = word.lowercased()
        if let g = irregular[w] { return g }
        guard !notVerbs.contains(w), w.count > 1, w.allSatisfy({ $0.isLetter }) else { return nil }
        var stem = w
        if stem.hasSuffix("ie") { stem = String(stem.dropLast(2)) + "y" } else if stem.hasSuffix("e"), !stem.hasSuffix("ee") { stem.removeLast() }
        let g = stem + "ing"
        return g.prefix(1).uppercased() + g.dropFirst()
    }
}

// MARK: - Yes or no by voice (V5)

public enum VoiceAnswer: Equatable, Sendable {
    case yes, no

    /// "Yes", "yeah, go ahead", "no", "don't", "not now": a short answer. Anything longer, or neither, is a new
    /// message instead (nil). A no anywhere wins ("yes, no wait" is no).
    public static func parse(_ transcript: String) -> VoiceAnswer? {
        let words = transcript.lowercased()
            .replacingOccurrences(of: "’", with: "'")
            .split(whereSeparator: { !$0.isLetter && $0 != "'" })
            .map(String.init)
        guard !words.isEmpty, words.count <= 6 else { return nil }
        let joined = " " + words.joined(separator: " ") + " "
        let noPhrases = [" no ", " nope ", " nah ", " don't ", " do not ", " not now ", " stop ", " cancel ", " wait ", " deny ", " never "]
        if noPhrases.contains(where: joined.contains) { return .no }
        let yesPhrases = [" yes ", " yeah ", " yep ", " yup ", " sure ", " ok ", " okay ", " go ahead ", " do it ", " approve ",
                          " send it ", " sounds good ", " please do ", " correct ", " right ", " absolutely ", " of course "]
        if yesPhrases.contains(where: joined.contains) { return .yes }
        return nil
    }
}

// MARK: - Following the reply during a call

/// What the call does next, as the assistant's turn comes in.
public enum CallCue: Equatable, Sendable {
    /// Say these words (a sentence of the reply).
    case say(String)
    /// Say a short status over the working tone (V9).
    case status(String)
    /// Read an approval aloud. `byVoice`: a spoken yes or no answers it; otherwise it waits on screen (Ask-only).
    case approval(id: Int, prompt: String, byVoice: Bool)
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
    private var announcedTools: Set<String> = []
    private var lastStatus: Date?
    private var lastSpoke: Date?
    private var waitingForReply = false
    /// No status line closer than this to the last one, or to the last sentence said.
    public var statusGap: TimeInterval = 4

    public init(chatId: String, after messageId: String?) {
        self.chatId = chatId
        self.after = messageId
    }

    /// The user said something that was sent as message `id`: what comes after it is the reply.
    public mutating func userSent(_ id: String) {
        after = id
        waitingForReply = true
    }

    /// The user cut in: what's left of the current reply isn't said.
    public mutating func interrupted(_ messages: [Message]) {
        for m in replies(messages) {
            var s = streams[m.id] ?? SentenceStream()
            _ = s.flush(m.text)
            streams[m.id] = s
            if m.status != .streaming { finished.insert(m.id) }
        }
    }

    public mutating func update(messages: [Message], approvals: [Approval], now: Date) -> [CallCue] {
        var cues: [CallCue] = []
        let mine = replies(messages)
        for m in mine where !finished.contains(m.id) {
            var stream = streams[m.id] ?? SentenceStream()
            let said = m.status == .streaming ? stream.feed(m.text) : stream.flush(m.text)
            streams[m.id] = stream
            for s in said { cues.append(.say(s)); lastSpoke = now }
            if m.status != .streaming { finished.insert(m.id) }
            for case .tool(let t) in m.parts where t.status == .running && !announcedTools.contains(t.toolCallId) {
                announcedTools.insert(t.toolCallId)
                let quiet = [lastStatus, lastSpoke].compactMap { $0 }.allSatisfy { now.timeIntervalSince($0) >= statusGap }
                if quiet && said.isEmpty {
                    cues.append(.status(ToolStatusLine.line(for: t.name)))
                    lastStatus = now
                }
            }
        }
        for a in approvals where a.status == .pending && (a.chatId == chatId || a.parentChatId == chatId) && !announcedApprovals.contains(a.id) {
            announcedApprovals.insert(a.id)
            cues.append(.approval(id: a.id, prompt: Self.prompt(for: a), byVoice: a.critical != true))
        }
        let pending = approvals.contains { $0.status == .pending && ($0.chatId == chatId || $0.parentChatId == chatId) }
        if waitingForReply, !mine.isEmpty, mine.allSatisfy({ $0.status != .streaming }), !pending {
            waitingForReply = false
            cues.append(.turnDone)
        }
        return cues
    }

    /// The assistant's messages after the last thing the user said.
    private func replies(_ messages: [Message]) -> [Message] {
        let inChat = messages.filter { $0.chatId == chatId }
        let start: Int
        if let after, let i = inChat.firstIndex(where: { $0.id == after }) { start = i + 1 } else if after == nil { start = 0 } else { return [] }
        return inChat[start...].filter { $0.author == .agent }
    }

    /// "Okay to send the report to Ana?" Ask-only: the same, then that it needs a tap (V5).
    public static func prompt(for a: Approval) -> String {
        let what = a.action.trimmingCharacters(in: .whitespacesAndNewlines).trimmingCharacters(in: CharacterSet(charactersIn: ".?"))
        let lowered = what.isEmpty ? "go ahead" : what.prefix(1).lowercased() + what.dropFirst()
        if a.critical == true { return "I need your OK to \(lowered). That one needs a tap on your screen." }
        return "Okay to \(lowered)?"
    }
}
