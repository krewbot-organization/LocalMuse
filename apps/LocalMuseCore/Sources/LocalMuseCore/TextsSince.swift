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

    /// `store`: which store this is (MessagesStore.mark). `names`: handle → a contact's name, asked only once something
    /// is found; `contacts`: whether KrewBot may read Contacts at all. `budget`: seconds before it stops with `more`.
    public static func look(_ r: Request, path: String, store: String, contacts: Bool, names: (String) -> String?,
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
            from.floor = r.since
        }
        let floor = max(r.notBefore, from.floor ?? .distantPast)

        let deadline = Date().addingTimeInterval(budget)
        let open = Set(r.chats.map(MessagesStore.identifier(of:)))
        var finder = Finder(patterns: patterns)
        var found: [Found] = []
        var chats: [Int64: Chat?] = [:]
        var covered = newest
        var more = false
        var last: Int64 = 0

        try db.messages(after: from.row, floor: floor) { m in
            if m.row == last { return true } // in two chats
            if last != 0, Date() > deadline {
                covered = last
                more = true
                return false
            }
            guard let chat = m.chat else {
                // Just being written: its chat comes in a moment, so the next look takes it.
                if m.date > Date().addingTimeInterval(-60) {
                    covered = m.row - 1
                    return false
                }
                last = m.row
                return true
            }
            last = m.row
            let watched = open.contains(chat.identifier)
            if m.text.isEmpty && !watched { return true }
            let range = finder.first(in: m.text)
            guard range != nil || watched, !isCode(m.text) else { return true }
            if chats[chat.row] == nil { chats[chat.row] = .some(try known(chat, db: db, names: names)) }
            guard case .some(.some(let person)) = chats[chat.row] else { return true }
            if found.count == r.limit {
                covered = m.row - 1
                more = true
                return false
            }
            found.append(Found(message: m, range: range, chat: person))
            return true
        }

        var pieces: [[Piece]] = try found.map { try piece($0, db: db, floor: r.notBefore) }
        func answer() -> Answer {
            let cursor = Cursor(store: store, row: covered, floor: more ? from.floor : nil)
            return Answer(cursor: cursor.text, more: more, restarted: restarted ? true : nil, contacts: contacts,
                          stopped: finder.stopped > 0 ? finder.stopped : nil, hits: hits(found, pieces, names: names, zone: zone))
        }
        var out = answer()
        // Too long for one answer: the last ones come with the next call.
        while found.count > 1, try json(out).count > maxAnswer {
            covered = found.removeLast().message.row - 1
            pieces.removeLast()
            more = true
            out = answer()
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
    private static func known(_ c: Chat, db: Store, names: (String) -> String?) throws -> Chat? {
        var chat = c
        chat.members = try db.members(c.row)
        if !c.group && chat.members.isEmpty { chat.members = [c.identifier] }
        if c.group ? chat.members.count > maxMembers : !chat.members.allSatisfy(isPerson) { return nil }
        chat.written = try db.written(c.identifier)
        return chat.written || chat.members.contains { names($0) != nil } ? chat : nil
    }

    /// An email address or a full phone number: not a short number, a sender's name ("MyBank") or a business chat.
    static func isPerson(_ handle: String) -> Bool {
        if handle.contains("@") { return true }
        return !handle.contains(where: \.isLetter) && handle.filter(\.isNumber).count >= 7
    }

    private static let digits = try? NSRegularExpression(pattern: #"(?<![A-Za-z\d])(?:[A-Z]{1,3}-)?(?:\d{4,8}|\d{3}[- ]\d{3})(?!\d)"#)
    private static let codeWords = try? NSRegularExpression(pattern: #"code|c[oó]dig|codice|\bkode|\bkod\b|passwor|mot de passe|\botp\b|\bpin\b|\btan\b|to verify|verify your|验证码|驗證碼|校验码|認証|確認コード|인증"#, options: [.caseInsensitive])

    /// Looks like a one-time code (or another secret number): better a promise missed than a code sent.
    static func isCode(_ text: String) -> Bool {
        let whole = NSRange(text.startIndex..., in: text)
        return digits?.firstMatch(in: text, range: whole) != nil && codeWords?.firstMatch(in: text, range: whole) != nil
    }

    // MARK: Time words

    private struct Finder {
        let patterns: [NSRegularExpression]
        var stopped = 0

        init(patterns: [NSRegularExpression]) { self.patterns = patterns }

        /// The first time word. A pattern that runs long on a message is stopped, so nobody's text can hold up the rest.
        mutating func first(in text: String) -> Range<String.Index>? {
            // shortcut: only the first 10,000 characters are searched.
            let whole = NSRange(location: 0, length: min((text as NSString).length, 10_000))
            let deadline = Date().addingTimeInterval(0.25)
            var best: NSRange?
            var long = false
            for p in patterns {
                p.enumerateMatches(in: text, options: [.reportProgress], range: whole) { match, flags, stop in
                    if let match {
                        if match.range.length > 0, match.range.location < best?.location ?? .max { best = match.range }
                        stop.pointee = true
                    } else if flags.contains(.internalError) || Date() > deadline {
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
    }

    private struct Piece {
        let message: Row
        let files: [Attachment]
    }

    /// The hit with up to two messages before and after it.
    private static func piece(_ f: Found, db: Store, floor: Date) throws -> [Piece] {
        let near = try db.neighbours(of: f.message.row, chat: f.chat.row, floor: floor, count: around)
        return try (near + [f.message]).map { Piece(message: $0, files: try db.files($0.row)) }
    }

    /// Hits that share a message are one piece, so none is sent twice.
    private static func hits(_ found: [Found], _ pieces: [[Piece]], names: (String) -> String?, zone: TimeZone) -> [Hit] {
        let iso = ISO8601DateFormatter()
        iso.timeZone = zone
        let ranges = Dictionary(found.map { ($0.message.row, $0.range) }, uniquingKeysWith: { a, _ in a })
        var groups: [(chat: Chat, pieces: [Int64: Piece])] = []
        for (f, near) in zip(found, pieces) {
            let mine = Dictionary(near.map { ($0.message.row, $0) }, uniquingKeysWith: { a, _ in a })
            if let i = groups.lastIndex(where: { $0.chat.row == f.chat.row }), groups[i].pieces.keys.contains(where: { mine[$0] != nil }) {
                groups[i].pieces.merge(mine) { a, _ in a }
            } else {
                groups.append((f.chat, mine))
            }
        }
        return groups.map { chat, pieces in
            let sorted = pieces.values.sorted { ($0.message.date, $0.message.row) < ($1.message.date, $1.message.row) }
            return Hit(chat: chat.id, group: chat.group, name: title(chat, names: names), members: chat.members.count, written: chat.written,
                       messages: sorted.map { p in
                           let m = p.message
                           let short = cut(m.text, around: ranges[m.row] ?? nil)
                           return Message(id: m.row, guid: m.guid, at: iso.string(from: m.date), fromMe: m.fromMe,
                                          from: m.fromMe || m.handle.isEmpty ? nil : m.handle, name: m.fromMe ? nil : names(m.handle).map { String($0.prefix(100)) },
                                          text: short.text, cut: short.cut ? true : nil, hit: ranges.keys.contains(m.row), attachments: p.files.isEmpty ? nil : p.files)
                       })
        }
    }

    private static func title(_ c: Chat, names: (String) -> String?) -> String? {
        if !c.title.isEmpty { return String(c.title.prefix(100)) }
        guard c.group else { return c.members.first.flatMap(names).map { String($0.prefix(100)) } }
        let first = c.members.prefix(2).map { names($0) ?? $0 }.joined(separator: ", ")
        return String(c.members.count > 2 ? "\(first) and \(c.members.count - 2) more" : first)
    }

    /// "<store>:<row>", and ":<seconds>" while a look by date isn't finished.
    struct Cursor: Equatable {
        var store: String
        var row: Int64
        var floor: Date?

        init(store: String, row: Int64, floor: Date? = nil) {
            self.store = store
            self.row = row
            self.floor = floor
        }

        init?(_ text: String) {
            let parts = text.split(separator: ":")
            guard parts.count == 2 || parts.count == 3, let row = Int64(parts[1]) else { return nil }
            self.init(store: String(parts[0]), row: row, floor: parts.count == 3 ? Double(parts[2]).map(Date.init(timeIntervalSince1970:)) : nil)
        }

        var text: String { "\(store):\(row)" + (floor.map { ":\(Int($0.timeIntervalSince1970))" } ?? "") }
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
        func messages(after row: Int64, floor: Date, _ each: (Row) throws -> Bool) throws {
            try query("""
            SELECT \(Self.columns) FROM message m LEFT JOIN handle h ON h.ROWID = m.handle_id
            LEFT JOIN chat_message_join j ON j.message_id = m.ROWID LEFT JOIN chat c ON c.ROWID = j.chat_id
            WHERE m.ROWID > \(row)\(Self.since(floor))\(ordinary) ORDER BY m.ROWID
            """) { try each(Self.row($0)) }
        }

        /// Up to `count` messages each side in the same chat, by number: the chat's own index finds them without
        /// reading a long chat.
        func neighbours(of row: Int64, chat: Int64, floor: Date, count: Int) throws -> [Row] {
            var out: [Row] = []
            for (side, order) in [("<", "DESC"), (">", "ASC")] {
                var n = 0
                try query("""
                SELECT \(Self.columns) FROM (SELECT message_id, chat_id FROM chat_message_join WHERE chat_id = \(chat) AND message_id \(side) \(row) ORDER BY message_id \(order) LIMIT 20) j
                JOIN message m ON m.ROWID = j.message_id JOIN chat c ON c.ROWID = j.chat_id LEFT JOIN handle h ON h.ROWID = m.handle_id
                WHERE 1\(Self.since(floor))\(ordinary) ORDER BY m.ROWID \(order)
                """) {
                    let m = Self.row($0)
                    if try TextsSince.isCode(m.text) || (m.text.isEmpty && files(m.row).isEmpty) { return true }
                    out.append(m)
                    n += 1
                    return n < count
                }
            }
            return out
        }

        func members(_ chat: Int64) throws -> [String] {
            var out: [String] = []
            try query("SELECT h.id FROM chat_handle_join x JOIN handle h ON h.ROWID = x.handle_id WHERE x.chat_id = \(chat) ORDER BY h.id") {
                out.append(Self.text($0, 0))
                return true
            }
            return out
        }

        /// The person wrote to it, over any service; stops at the first.
        func written(_ identifier: String) throws -> Bool {
            var yes = false
            var rows: [Int64] = []
            try query("SELECT ROWID FROM chat WHERE chat_identifier = ?1", [identifier]) { rows.append(sqlite3_column_int64($0, 0)); return true }
            for chat in rows where !yes {
                try query("""
                SELECT 1 FROM chat_message_join j JOIN message m ON m.ROWID = j.message_id
                WHERE j.chat_id = \(chat) AND m.is_from_me = 1 ORDER BY j.message_id DESC LIMIT 1
                """) { _ in yes = true; return false }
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
                out.append(Attachment(name: String(Self.text($0, 0).prefix(100)), kind: String(Self.text($0, 1).prefix(50))))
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
