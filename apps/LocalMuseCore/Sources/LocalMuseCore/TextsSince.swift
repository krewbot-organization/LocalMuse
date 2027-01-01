#if os(macOS)
import CryptoKit
import Foundation
import SQLite3

/// What's the same wherever Messages' store (chat.db) is read.
public enum MessagesStore {
    /// The id Messages' scripting uses: service, `;+;` for a group or `;-;` for a 1:1, then the chat identifier.
    public static func chatId(service: String, group: Bool, identifier: String) -> String { "\(service);\(group ? "+" : "-");\(identifier)" }
    /// The chat identifier inside an id ("iMessage;+;chat123" → "chat123").
    public static func identifier(of id: String) -> String { id.split(separator: ";", maxSplits: 2).dropFirst(2).first.map(String.init) ?? id }

    /// chat.db dates: nanoseconds since 2001 on recent macOS, seconds before.
    public static func date(_ raw: Int64) -> Date {
        let d = Double(raw)
        return Date(timeIntervalSinceReferenceDate: d > 1e12 ? d / 1e9 : d)
    }

    /// Phone numbers compare by their last 10 digits; emails case-insensitively.
    public static func normalize(_ handle: String) -> String {
        if handle.contains("@") { return handle.lowercased() }
        return String(handle.filter(\.isNumber).suffix(10))
    }

    /// The text inside a message's attributedBody (an NSArchiver typedstream): the bytes after NSString.
    public static func attributedBodyText(_ data: Data) -> String? {
        let b = [UInt8](data)
        guard let r = data.range(of: Data("NSString".utf8)) else { return nil }
        var i = r.upperBound + 5
        guard i < b.count else { return nil }
        var length = Int(b[i])
        i += 1
        if length == 0x81, i + 2 <= b.count {
            length = Int(b[i]) | Int(b[i + 1]) << 8
            i += 2
        }
        guard i + length <= b.count else { return nil }
        return String(bytes: b[i..<(i + length)], encoding: .utf8)
    }

    /// Which store a cursor belongs to: this Mac, and this file (a reset makes a new one).
    public static func mark(path: String) -> String {
        var host = [UInt8](repeating: 0, count: 16)
        var wait = timespec(tv_sec: 1, tv_nsec: 0)
        _ = gethostuuid(&host, &wait)
        let made = (try? FileManager.default.attributesOfItem(atPath: path))?[.creationDate] as? Date
        let digest = SHA256.hash(data: Data(host) + Data("\(Int(made?.timeIntervalSince1970 ?? 0))".utf8))
        return digest.prefix(6).map { String(format: "%02x", $0) }.joined()
    }
}

/// `mac_messages_since` (design §13, "Texts in the background"): the texts that are new since the last look and name a
/// day or time, with the two messages around each. The rest never leaves the Mac. Only the server asks; it isn't an
/// agent tool. Nothing here is logged, and nothing here asks macOS for a permission.
public enum TextsSince {
    public struct Request: Sendable {
        /// What the last answer gave; nil the first time, which only says where to start.
        public var cursor: String?
        /// The last full look, for a cursor from another store (the person's other Mac, a new or reset one).
        public var since: Date?
        /// Older messages are left out whatever their number: iCloud delivers old ones late, with new numbers.
        public var notBefore: Date
        /// ICU regular expressions, case ignored.
        public var words: [String]
        /// Chats where every new message counts, without a time word.
        public var chats: [String]
        public var limit: Int

        public init(cursor: String?, since: Date?, notBefore: Date?, words: [String], chats: [String], limit: Int?, now: Date = Date()) {
            self.cursor = cursor
            self.since = since
            self.notBefore = max(notBefore ?? .distantPast, now.addingTimeInterval(-TextsSince.maxAge))
            self.words = words
            self.chats = chats
            self.limit = min(max(limit ?? TextsSince.maxHits, 1), TextsSince.maxHits)
        }
    }

    public struct Answer: Encodable, Equatable {
        /// Up to where everything was looked at.
        public var cursor: String
        /// There's more after the cursor: ask again with it.
        public var more = false
        /// The cursor was another store's: looked by date instead, so some of these may have been sent before.
        public var restarted: Bool?
        /// KrewBot may read Contacts. Without it there are no names, and only chats the person has written to count.
        public var contacts: Bool
        /// Messages a pattern took too long on, left out.
        public var stopped: Int?
        public var hits: [Hit] = []
    }

    /// One chat's piece: one hit or several close together, oldest first.
    public struct Hit: Encodable, Equatable {
        public var chat: String
        public var group: Bool
        public var name: String?
        /// The people in it, without the person themselves.
        public var members: Int
        /// The person has written to this address, number or group.
        public var written: Bool
        public var messages: [Message]
    }

    public struct Message: Encodable, Equatable {
        public var id: Int64
        public var guid: String
        public var at: String
        public var fromMe: Bool
        public var from: String?
        public var name: String?
        public var text: String
        public var cut: Bool?
        public var hit: Bool
        public var attachments: [Attachment]?
    }

    public struct Attachment: Encodable, Equatable {
        public var name: String
        public var kind: String
    }

    public struct Failure: LocalizedError, Equatable {
        let text: String
        public var errorDescription: String? { text }
    }

    static let maxAge: TimeInterval = 7 * 86_400
    static let maxHits = 30
    static let maxMembers = 20
    static let maxMessage = 500
    static let maxAnswer = 60_000
    static let around = 2
    /// A text can reach the store hours after it was sent: a look by date goes back this much further.
    static let late: TimeInterval = 6 * 3_600
    static let maxWaiting = 200
    /// How far around a hit a word about a code counts.
    static let codeRange = 10

    /// Who a handle is in Contacts.
    public struct Contact: Sendable, Equatable {
        public var name: String
        /// A card with a company's name only: no reason to read its texts.
        public var company: Bool
        public init(name: String, company: Bool) { self.name = name; self.company = company }
    }

    /// `store`: which store this is (MessagesStore.mark). `names`: handle → its contact, asked only once something
    /// is found; `contacts`: whether KrewBot may read Contacts at all. `budget`: seconds before it stops with `more`.
    public static func look(_ r: Request, path: String, store: String, contacts: Bool, names: (String) throws -> Contact?,
                            budget: TimeInterval = 15, zone: TimeZone = .current) throws -> Answer {
        let patterns = try r.words.map { word in
            do { return try NSRegularExpression(pattern: word, options: [.caseInsensitive]) } catch { throw Failure(text: "A time word's pattern isn't valid.") }
        }
        guard !patterns.isEmpty || !r.chats.isEmpty else { throw Failure(text: "No time words given.") }
        let db = try Store(path: path)
        let newest = try db.newest()
        guard let given = r.cursor else { return Answer(cursor: Cursor(store: store, row: newest).text, contacts: contacts) }

        var from = Cursor(store: store, row: 0)
        var restarted = false
        if let c = Cursor(given), c.store == store, c.row <= newest { from = c } else {
            restarted = true
            from.floor = r.since?.addingTimeInterval(-late)
        }
        let floor = max(r.notBefore, from.floor ?? .distantPast)

        let now = Date()
        let deadline = now.addingTimeInterval(budget)
        let open = Set(r.chats.map(MessagesStore.identifier(of:)))
        var finder = Finder(patterns: patterns)
        var found: [Found] = []
        var chats: [Int64: Chat?] = [:]
        // Messages that aren't ready to be read (no chat yet, or dated ahead): the next look asks for them again.
        var waiting: [Int64] = []
        var covered = newest
        var more = false

        /// The message as a hit, or nil when it isn't one.
        func hit(_ m: Row, in chat: Chat) throws -> Found? {
            let watched = open.contains(chat.identifier)
            if m.text.isEmpty && !watched { return nil }
            let range = finder.first(in: m.text)
            guard range != nil || watched, !isHuge(m.text) else { return nil }
            if chats[chat.row] == nil { chats[chat.row] = .some(try known(chat, db: db, names: names)) }
            guard case .some(.some(let person)) = chats[chat.row] else { return nil }
            // Codes and passwords stay here. Better a promise missed than one of them sent, so the rules are few and strict.
            let wide = try db.neighbours(of: m.row, chat: chat.row, before: now.addingTimeInterval(60), count: codeRange)
            let talk = (wide.earlier + wide.later + [m]).map(\.text)
            if hasNumber(m.text) || talk.contains(where: namesPassword) { return nil }
            var near: [Row] = []
            if talk.contains(where: namesCode) {
                if range == nil || hasDigits(m.text) { return nil }
            } else {
                near = (Array(wide.earlier.prefix(around)) + Array(wide.later.prefix(around)))
                    .filter { $0.date >= r.notBefore && !isHuge($0.text) && !hasNumber($0.text) }
            }
            return Found(message: m, range: range, chat: person, pieces: try (near + [m]).map { Piece(message: $0, files: try db.files($0.row)) })
        }
        var peopled: [Int64: Bool] = [:]
        /// It has its chat (a new group: its people too) and isn't dated ahead.
        func ready(_ m: Row) throws -> Bool {
            guard let chat = m.chat, m.date < now.addingTimeInterval(60) else { return false }
            guard chat.group, m.date > now.addingTimeInterval(-3_600) else { return true }
            if peopled[chat.row] == nil { peopled[chat.row] = try !db.members(chat.row).isEmpty }
            return peopled[chat.row] == true
        }

        var last: Int64 = 0
        try db.messages(only: from.waiting, floor: floor) { m in
            if m.row == last { return true } // in two chats
            last = m.row
            let isReady = try ready(m)
            guard let chat = m.chat, isReady, found.count < r.limit else {
                waiting.append(m.row)
                more = more || isReady
                return true
            }
            if let h = try hit(m, in: chat) { found.append(h) }
            return true
        }
        last = 0
        try db.messages(after: from.row, floor: floor) { m in
            if m.row == last { return true }
            if last != 0, Date() > deadline {
                covered = last
                more = true
                return false
            }
            guard let chat = m.chat, try ready(m) else {
                // Too many to name: the next look starts here again.
                if waiting.count >= maxWaiting {
                    covered = m.row - 1
                    return false
                }
                last = m.row
                waiting.append(m.row)
                return true
            }
            if let h = try hit(m, in: chat) {
                if found.count == r.limit {
                    covered = m.row - 1
                    more = true
                    return false
                }
                found.append(h)
            }
            last = m.row
            return true
        }

        func answer() throws -> Answer {
            let cursor = Cursor(store: store, row: covered, floor: covered < newest ? from.floor : nil, waiting: waiting.filter { $0 <= covered })
            return Answer(cursor: cursor.text, more: more, restarted: restarted ? true : nil, contacts: contacts,
                          stopped: finder.stopped > 0 ? finder.stopped : nil, hits: try hits(found, names: names, zone: zone))
        }
        var out = try answer()
        // Too long for one answer: the last ones come with the next call.
        while found.count > 1, try json(out).unicodeScalars.count > maxAnswer {
            let row = found.removeLast().message.row
            if row > from.row { covered = row - 1 } else {
                covered = from.row
                waiting.insert(row, at: 0)
            }
            more = true
            out = try answer()
        }
        return out
    }

    public static func json(_ a: Answer) throws -> String {
        let e = JSONEncoder()
        e.outputFormatting = [.withoutEscapingSlashes]
        return String(decoding: try e.encode(a), as: UTF8.self)
    }

    // MARK: Who counts

    struct Chat {
        let row: Int64
        let id: String
        let identifier: String
        let title: String
        let group: Bool
        var members: [String] = []
        var written = false
    }

    /// The chat with its people, or nil when it's left out: a shop, a bank or a code's sender, a stranger the person
    /// never wrote to, a large group.
    private static func known(_ c: Chat, db: Store, names: (String) throws -> Contact?) throws -> Chat? {
        var chat = c
        chat.members = try db.members(c.row)
        if !c.group && chat.members.isEmpty { chat.members = [c.identifier] }
        if c.group ? chat.members.count > maxMembers : !chat.members.allSatisfy(isPerson) { return nil }
        chat.written = try db.written(c.identifier)
        if chat.written { return chat }
        for m in chat.members { if let contact = try names(m), !contact.company { return chat } }
        return nil
    }

    private static let tollFree: Set<String> = ["800", "833", "844", "855", "866", "877", "888"]

    /// An email address or a full phone number: not a short number, a toll-free one, a sender's name ("MyBank") or a
    /// business chat.
    static func isPerson(_ handle: String) -> Bool {
        if handle.contains("@") { return !handle.lowercased().hasSuffix("rbm.goog") }
        let digits = handle.filter(\.isNumber)
        if handle.contains(where: \.isLetter) || digits.count < 7 { return false }
        return !(digits.count == 11 && digits.hasPrefix("1") && tollFree.contains(String(digits.dropFirst().prefix(3))))
    }

    /// What people send a business to answer it: no sign that they know each other.
    private static let replies: Set<String> = ["stop", "stopp", "stop all", "stopall", "arret", "arrêt", "alto", "start", "unstop", "help", "info", "cancel",
                                               "end", "quit", "unsubscribe", "yes", "y", "no", "n", "confirm", "c", "r", "sí", "si", "ja", "oui", "sim", "tak"]
    static func isReply(_ text: String) -> Bool {
        let t = text.lowercased().trimmingCharacters(in: .whitespacesAndNewlines.union(.punctuationCharacters))
        return t.isEmpty || replies.contains(t) || t.allSatisfy(\.isNumber)
    }

    /// Every repeat in these has an upper limit, so no text, however long or odd, makes them slow.
    private static func expression(_ pattern: String, _ options: NSRegularExpression.Options = [.caseInsensitive]) -> NSRegularExpression {
        do { return try NSRegularExpression(pattern: pattern, options: options) } catch { preconditionFailure("TextsSince: \(pattern)") }
    }

    private static func count(_ e: NSRegularExpression, _ text: String) -> Int { e.numberOfMatches(in: text, range: NSRange(text.startIndex..., in: text)) }
    private static func matches(_ e: NSRegularExpression, _ text: String) -> Bool { e.firstMatch(in: text, range: NSRange(text.startIndex..., in: text)) != nil }
    private static func without(_ e: NSRegularExpression, _ text: String) -> String {
        e.stringByReplacingMatches(in: text, range: NSRange(text.startIndex..., in: text), withTemplate: " ;;; ")
    }

    private static let passwords = expression(#"passw|\bpwd?\b|wi-?fi|\blog ?in\b|passphr|passord|kennwort|mot de passe|\bmdp\b|contrase[ñn]|(?<!\p{L})(?:clave|senha)|palavra-passe|hasł|\bhaslo|wachtwoord|l[öo]senord|\bär lösen\b|\blösen (?:är|till)\b|\blösenet\b|salasana|parola d.ordine|парол|şifre|mật khẩu|heslo|סיסמ|كلمة السر|كلمة المرور|पासवर्ड|パスワード|密码|密碼|口令|비밀번호|รหัส"#)
    private static let codeWords = expression(#"(?<!post)(?<!zip )(?<!area )(?<!dress )codes?(?!\p{L})|kod(?!a)|c[oó]dig|codice|koodi|combinat|combinaz|combinais|kombination|geheimzahl|\botp\b|\bpins?\b|(?-i:\bTAN\b)|\bcv[vc]\b|\bsign ?in\b|verify your|to verify|\bgates?\b|key ?pad|lock ?box|\balarm|\bget in\b|код|κωδικ|קוד|رمز|कोड|コード|暗証|认证|認証|验证|驗證|校验码|门禁|코드|인증"#)

    /// Prices and clock times: what may stay even where a code is talked about.
    private static let pricesAndTimes = expression(#"[$€£]\s?\d{1,7}(?:[.,]\d{1,3}){0,3}(?!\d)|(?<![\d.,])\d{1,7}(?:[.,]\d{1,3}){0,3} ?(?:[$€£](?!\s?\d)|(?:euros?|eur|usd|dollars?|pounds?|bucks|chf|zł|kr)(?!\p{L}))|(?<!\d)(?:[01]?\d|2[0-3])[:h][0-5]\d(?!\d)|(?<!\d)(?:1[0-2]|0?[1-9])(?:[0-5]\d)? ?(?:[ap]m|uhr)(?!\p{L})"#)
    /// A year, a date, a phone number.
    private static let datesAndPhones = expression(#"(?<!\d)(?:0?[1-9]|[12]\d|3[01])[./](?:0?[1-9]|1[0-2])[./](?:20)?\d{2}(?!\d)|(?<!\d)(?:0?[1-9]|1[0-2])[./](?:0?[1-9]|[12]\d|3[01])[./](?:20)?\d{2}(?!\d)|(?<![\p{L}\d])20[2-4]\d(?![\p{L}\d])|(?<!\d)(?:\+?\d{1,3}[ .-])?\(?\d{3}\)?[ .-]\d{3}[ .-]\d{4}(?!\d)|(?<!\d)\d{10,11}(?!\d)"#)
    private static let digit = expression(#"\d"#)
    /// "4829", "482 913", "48 29 13", "4 8 2 9".
    private static let number = expression(#"\d{4}|(?<!\d)\d{3}[^\p{L}\d]{1,3}\d{3}(?!\d)|(?<!\d)\d{2}([^\p{L}\d]{1,3})\d{2}\1\d{2}(?!\d)|\d([^\p{L}\d]{1,3})\d\2\d\2\d"#)
    /// "AB12CD" anywhere; "sunshine2024" and "ab12cd" too, with two digits.
    private static let capitals = expression(#"(?<![A-Za-z\d])(?=[A-Z]{0,9}\d)(?=\d{0,9}[A-Z])[A-Z\d]{5,10}(?![A-Za-z\d])"#, [])
    private static let mixed = expression(#"(?<![a-z\d])(?=[a-z]{1,20}\d{2}|\d{2,9}[a-z]{1,20}\d|[a-z]{1,9}\d[a-z]{1,9}\d)[a-z\d]{6,30}(?![a-z\d])"#)

    static func namesPassword(_ text: String) -> Bool { matches(passwords, text) }
    static func namesCode(_ text: String) -> Bool { matches(codeWords, text) }
    /// Where a code is talked about: three digits are enough, whatever is between them.
    static func hasDigits(_ text: String) -> Bool { let t = without(pricesAndTimes, text); return count(digit, t) >= 3 || matches(mixed, t) || matches(capitals, t) }
    /// Anywhere: a number that doesn't say what it is.
    static func hasNumber(_ text: String) -> Bool {
        let t = without(datesAndPhones, without(pricesAndTimes, text))
        return matches(number, t) || matches(mixed, t) || matches(capitals, t)
    }

    /// A text made to be huge: thousands of marks on one letter count as one character.
    static func isHuge(_ text: String) -> Bool { text.unicodeScalars.count > 4 * text.count + 1_000 }

    /// A name others can choose, kept short whatever it's made of.
    static func clipped(_ text: String, _ max: Int = 100) -> String { String(String.UnicodeScalarView(text.unicodeScalars.prefix(max))) }

    // MARK: Time words

    private struct Finder {
        let patterns: [NSRegularExpression]
        var stopped = 0

        init(patterns: [NSRegularExpression]) { self.patterns = patterns }

        /// The first time word. A pattern that runs long on a message is stopped, so nobody's text can hold up the rest.
        mutating func first(in text: String) -> Range<String.Index>? {
            // shortcut: only the first 10,000 characters are searched.
            let whole = NSRange(location: 0, length: min((text as NSString).length, 10_000))
            // This thread's processor time: a busy or sleeping Mac doesn't count against a text.
            let started = clock_gettime_nsec_np(CLOCK_THREAD_CPUTIME_ID)
            var best: NSRange?
            var long = false, steps = 0
            for p in patterns {
                p.enumerateMatches(in: text, options: [.reportProgress], range: whole) { match, flags, stop in
                    if let match {
                        if match.range.length > 0, match.range.location < best?.location ?? .max { best = match.range }
                        stop.pointee = true
                        return
                    }
                    // Asking the clock costs more than a step: only now and then.
                    steps += 1
                    if flags.contains(.internalError) || steps % 256 == 0 && clock_gettime_nsec_np(CLOCK_THREAD_CPUTIME_ID) - started > 1_000_000_000 {
                        long = true
                        stop.pointee = true
                    }
                }
                if long { break }
            }
            if long { stopped += 1 }
            return best.flatMap { Range($0, in: text) }.map { text.rangeOfComposedCharacterSequences(for: $0) }
        }
    }

    /// At most `max` characters with the whole sentence of the time word in them, cut between words.
    static func cut(_ text: String, around hit: Range<String.Index>?, max: Int = maxMessage) -> (text: String, cut: Bool) {
        guard text.count > max else { return (text, false) }
        var core = text.startIndex..<text.startIndex
        if let hit {
            core = hit
            text.enumerateSubstrings(in: text.startIndex..., options: [.bySentences, .substringNotRequired]) { _, range, _, stop in
                guard range.contains(hit.lowerBound) else { return }
                let sentence = range.lowerBound..<Swift.max(range.upperBound, hit.upperBound)
                if text[sentence].count <= max { core = sentence }
                stop = true
            }
            if text[core].count > max { core = core.lowerBound..<text.index(core.lowerBound, offsetBy: max) }
        }
        let room = max - text[core].count
        var start = text.index(core.lowerBound, offsetBy: -(room / 3), limitedBy: text.startIndex) ?? text.startIndex
        var end = text.index(start, offsetBy: max, limitedBy: text.endIndex) ?? text.endIndex
        start = text.index(end, offsetBy: -max, limitedBy: text.startIndex) ?? text.startIndex
        if start > text.startIndex, !text[text.index(before: start)].isWhitespace,
           let gap = text[start..<core.lowerBound].firstIndex(where: \.isWhitespace) { start = gap }
        if end < text.endIndex, !text[end].isWhitespace,
           let gap = text[core.upperBound..<end].lastIndex(where: \.isWhitespace) { end = gap }
        return (text[start..<end].trimmingCharacters(in: .whitespacesAndNewlines), true)
    }

    // MARK: Putting the answer together

    private struct Found {
        let message: Row
        let range: Range<String.Index>?
        let chat: Chat
        /// The hit with up to two messages before and after it.
        let pieces: [Piece]
    }

    private struct Piece {
        let message: Row
        let files: [Attachment]
    }

    /// Hits that share a message are one piece, so none is sent twice.
    private static func hits(_ found: [Found], names: (String) throws -> Contact?, zone: TimeZone) throws -> [Hit] {
        let iso = ISO8601DateFormatter()
        iso.timeZone = zone
        let ranges = Dictionary(found.map { ($0.message.row, $0.range) }, uniquingKeysWith: { a, _ in a })
        var groups: [(chat: Chat, pieces: [Int64: Piece])] = []
        for f in found {
            let mine = Dictionary(f.pieces.map { ($0.message.row, $0) }, uniquingKeysWith: { a, _ in a })
            if let i = groups.lastIndex(where: { $0.chat.row == f.chat.row }), groups[i].pieces.keys.contains(where: { mine[$0] != nil }) {
                groups[i].pieces.merge(mine) { a, _ in a }
            } else {
                groups.append((f.chat, mine))
            }
        }
        return try groups.map { chat, pieces in
            let sorted = pieces.values.sorted { ($0.message.date, $0.message.row) < ($1.message.date, $1.message.row) }
            return Hit(chat: chat.id, group: chat.group, name: try title(chat, names: names), members: chat.members.count, written: chat.written,
                       messages: try sorted.map { p in
                           let m = p.message
                           let piece = cut(m.text, around: ranges[m.row] ?? nil)
                           return Message(id: m.row, guid: m.guid, at: iso.string(from: m.date), fromMe: m.fromMe,
                                          from: m.fromMe || m.handle.isEmpty ? nil : m.handle, name: m.fromMe ? nil : try names(m.handle).map { clipped($0.name) },
                                          text: piece.text, cut: piece.cut ? true : nil, hit: ranges.keys.contains(m.row), attachments: p.files.isEmpty ? nil : p.files)
                       })
        }
    }

    private static func title(_ c: Chat, names: (String) throws -> Contact?) throws -> String? {
        if !c.title.isEmpty { return clipped(c.title) }
        guard c.group else { return try c.members.first.flatMap { try names($0) }.map { clipped($0.name) } }
        let first = try c.members.prefix(2).map { clipped(try names($0)?.name ?? $0) }.joined(separator: ", ")
        return c.members.count > 2 ? "\(first) and \(c.members.count - 2) more" : first
    }

    /// "<store>:<row>:<seconds>:<row>,<row>": the seconds while a look by date isn't finished, the last rows when some
    /// have to be asked for again.
    struct Cursor: Equatable {
        var store: String
        var row: Int64
        var floor: Date?
        var waiting: [Int64] = []

        init(store: String, row: Int64, floor: Date? = nil, waiting: [Int64] = []) {
            self.store = store
            self.row = row
            self.floor = floor
            self.waiting = waiting
        }

        init?(_ text: String) {
            let parts = text.split(separator: ":", omittingEmptySubsequences: false)
            guard (2...4).contains(parts.count), let row = Int64(parts[1]) else { return nil }
            self.init(store: String(parts[0]), row: row, floor: parts.count > 2 ? Double(parts[2]).map(Date.init(timeIntervalSince1970:)) : nil,
                      waiting: parts.count > 3 ? parts[3].split(separator: ",").compactMap { Int64($0) } : [])
        }

        var text: String {
            var t = "\(store):\(row)"
            if floor != nil || !waiting.isEmpty { t += ":" + (floor.map { "\(Int($0.timeIntervalSince1970))" } ?? "") }
            if !waiting.isEmpty { t += ":" + waiting.map(String.init).joined(separator: ",") }
            return t
        }
    }

    // MARK: The store

    struct Row {
        let row: Int64
        let date: Date
        let fromMe: Bool
        let handle: String
        let text: String
        let guid: String
        let chat: Chat?
    }

    /// chat.db, read only, as it is at one moment.
    private final class Store {
        private var db: OpaquePointer?
        /// Reactions, "X named the group" and unsent messages; only by columns this macOS has.
        private var ordinary = ""

        init(path: String) throws {
            guard sqlite3_open_v2(path, &db, SQLITE_OPEN_READONLY, nil) == SQLITE_OK else {
                sqlite3_close(db)
                db = nil
                throw Failure(text: "Can't open Messages.")
            }
            sqlite3_busy_timeout(db, 2_000)
            sqlite3_exec(db, "BEGIN", nil, nil, nil)
            var columns = Set<String>()
            try query("SELECT name FROM pragma_table_info('message')") { columns.insert(Self.text($0, 0)); return true }
            for c in ["associated_message_type", "item_type", "date_retracted"] where columns.contains(c) { ordinary += " AND COALESCE(m.\(c),0) = 0" }
        }

        deinit { sqlite3_close(db) }

        func newest() throws -> Int64 {
            var n: Int64 = 0
            try query("SELECT COALESCE(MAX(ROWID),0) FROM message") { n = sqlite3_column_int64($0, 0); return false }
            // The highest number ever given: deleting the newest message isn't a new store.
            try query("SELECT 1 FROM sqlite_master WHERE name = 'sqlite_sequence'") { _ in
                try query("SELECT seq FROM sqlite_sequence WHERE name = 'message'") { n = max(n, sqlite3_column_int64($0, 0)); return false }
                return false
            }
            return n
        }

        private static let columns = """
        m.ROWID, m.date, m.is_from_me, COALESCE(h.id,''), m.text, m.attributedBody, COALESCE(m.guid,''),
        c.ROWID, COALESCE(c.service_name,'iMessage'), COALESCE(c.chat_identifier,''), COALESCE(c.display_name,''), c.style
        """

        /// `floor` in the unit the row's own date has.
        private static func since(_ floor: Date) -> String {
            let s = max(0, Int64(floor.timeIntervalSinceReferenceDate))
            return " AND m.date >= CASE WHEN m.date > 1000000000000 THEN \(s * 1_000_000_000) ELSE \(s) END"
        }

        /// New messages in the order they came into the store.
        func messages(after row: Int64, floor: Date, _ each: (Row) throws -> Bool) throws { try messages("m.ROWID > \(row)", floor, each) }

        /// These messages, as far as they're still there.
        func messages(only rows: [Int64], floor: Date, _ each: (Row) throws -> Bool) throws {
            if !rows.isEmpty { try messages("m.ROWID IN (\(rows.map(String.init).joined(separator: ",")))", floor, each) }
        }

        private func messages(_ which: String, _ floor: Date, _ each: (Row) throws -> Bool) throws {
            try query("""
            SELECT \(Self.columns) FROM message m LEFT JOIN handle h ON h.ROWID = m.handle_id
            LEFT JOIN chat_message_join j ON j.message_id = m.ROWID LEFT JOIN chat c ON c.ROWID = j.chat_id
            WHERE \(which)\(Self.since(floor))\(ordinary) ORDER BY m.ROWID
            """) { try each(Self.row($0)) }
        }

        /// Up to `count` messages each side in the same chat, the closest first, by number: the chat's own index finds
        /// them without reading a long chat.
        func neighbours(of row: Int64, chat: Int64, before: Date, count: Int) throws -> (earlier: [Row], later: [Row]) {
            func side(_ which: String, _ order: String) throws -> [Row] {
                var out: [Row] = []
                try query("""
                SELECT \(Self.columns) FROM (SELECT message_id, chat_id FROM chat_message_join WHERE chat_id = \(chat) AND message_id \(which) \(row) ORDER BY message_id \(order) LIMIT \(count * 3)) j
                JOIN message m ON m.ROWID = j.message_id JOIN chat c ON c.ROWID = j.chat_id LEFT JOIN handle h ON h.ROWID = m.handle_id
                WHERE 1\(ordinary) ORDER BY m.ROWID \(order)
                """) {
                    let m = Self.row($0)
                    if try m.date >= before || (m.text.isEmpty && files(m.row).isEmpty) { return true }
                    out.append(m)
                    return out.count < count
                }
                return out
            }
            return (try side("<", "DESC"), try side(">", "ASC"))
        }

        func members(_ chat: Int64) throws -> [String] {
            var out: [String] = []
            try query("SELECT h.id FROM chat_handle_join x JOIN handle h ON h.ROWID = x.handle_id WHERE x.chat_id = \(chat) ORDER BY h.id") {
                out.append(Self.text($0, 0))
                return true
            }
            return out
        }

        /// The person wrote to it, over any service, and not only "STOP" or "YES"; stops at the first.
        func written(_ identifier: String) throws -> Bool {
            var yes = false
            var rows: [Int64] = []
            try query("SELECT ROWID FROM chat WHERE chat_identifier = ?1", [identifier]) { rows.append(sqlite3_column_int64($0, 0)); return true }
            for chat in rows where !yes {
                try query("""
                SELECT \(Self.columns) FROM chat_message_join j JOIN message m ON m.ROWID = j.message_id
                JOIN chat c ON c.ROWID = j.chat_id LEFT JOIN handle h ON h.ROWID = m.handle_id
                WHERE j.chat_id = \(chat) AND m.is_from_me = 1\(ordinary) ORDER BY j.message_id DESC LIMIT 50
                """) {
                    yes = !TextsSince.isReply(Self.row($0).text)
                    return !yes
                }
            }
            return yes
        }

        /// Names and kinds only, at most 10.
        func files(_ message: Int64) throws -> [Attachment] {
            var out: [Attachment] = []
            try query("""
            SELECT COALESCE(a.transfer_name,''), COALESCE(a.mime_type,'') FROM message_attachment_join x
            JOIN attachment a ON a.ROWID = x.attachment_id WHERE x.message_id = \(message) LIMIT 10
            """) {
                out.append(Attachment(name: TextsSince.clipped(Self.text($0, 0)), kind: TextsSince.clipped(Self.text($0, 1), 50)))
                return true
            }
            return out
        }

        private static func row(_ s: OpaquePointer?) -> Row {
            var body = text(s, 4)
            if body.isEmpty, let p = sqlite3_column_blob(s, 5) {
                body = MessagesStore.attributedBodyText(Data(bytes: p, count: Int(sqlite3_column_bytes(s, 5)))) ?? ""
            }
            // Composed letters (NFC), as the server compares mail: "ñ" can come as two characters.
            body = body.replacingOccurrences(of: "\u{FFFC}", with: "").trimmingCharacters(in: .whitespacesAndNewlines).precomposedStringWithCanonicalMapping
            var chat: Chat?
            if sqlite3_column_type(s, 7) != SQLITE_NULL {
                let group = sqlite3_column_int(s, 11) == 43
                let identifier = text(s, 9)
                chat = Chat(row: sqlite3_column_int64(s, 7), id: MessagesStore.chatId(service: text(s, 8), group: group, identifier: identifier),
                            identifier: identifier, title: text(s, 10), group: group)
            }
            return Row(row: sqlite3_column_int64(s, 0), date: MessagesStore.date(sqlite3_column_int64(s, 1)), fromMe: sqlite3_column_int(s, 2) != 0,
                       handle: text(s, 3), text: body, guid: text(s, 6), chat: chat)
        }

        private static func text(_ s: OpaquePointer?, _ i: Int32) -> String { sqlite3_column_text(s, i).map { String(cString: $0) } ?? "" }

        private func query(_ sql: String, _ params: [String] = [], _ row: (OpaquePointer?) throws -> Bool) throws {
            var s: OpaquePointer?
            // SQLite's message names tables and columns, never what's in them.
            guard sqlite3_prepare_v2(db, sql, -1, &s, nil) == SQLITE_OK else { throw Failure(text: "Couldn't read Messages: \(String(cString: sqlite3_errmsg(db)))") }
            defer { sqlite3_finalize(s) }
            let transient = unsafeBitCast(-1, to: sqlite3_destructor_type.self)
            for (i, p) in params.enumerated() { sqlite3_bind_text(s, Int32(i + 1), p, -1, transient) }
            while true {
                switch sqlite3_step(s) {
                case SQLITE_ROW: if try !row(s) { return }
                case SQLITE_DONE: return
                // Never "nothing new" when the read broke off.
                default: throw Failure(text: "Couldn't read Messages: \(String(cString: sqlite3_errmsg(db)))")
                }
            }
        }
    }
}
#endif
