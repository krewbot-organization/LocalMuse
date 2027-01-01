#if os(macOS)
// New texts that name a day or time (design §13), on a made-up Messages store. Never the real one.
import SQLite3
import XCTest
@testable import LocalMuseCore

final class TextsSinceTests: XCTestCase {
    private var dir: URL!
    private var db: OpaquePointer?
    private var path: String { dir.appendingPathComponent("chat.db").path }
    private let words = [#"(?<!\p{L})(?:friday|tomorrow|tonight)(?!\p{L})"#, #"(?<!\p{L})(?:mañana|até)(?!\p{L})"#]
    private let people = ["3125550101": "Anna Rossi", "3125550102": "Marco Bianchi"]

    override func setUpWithError() throws {
        dir = FileManager.default.temporaryDirectory.appendingPathComponent("texts-tests-\(UUID().uuidString)")
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        XCTAssertEqual(sqlite3_open(path, &db), SQLITE_OK)
        sql("""
        CREATE TABLE message (ROWID INTEGER PRIMARY KEY AUTOINCREMENT, guid TEXT, text TEXT, attributedBody BLOB, handle_id INTEGER DEFAULT 0, date INTEGER,
          is_from_me INTEGER DEFAULT 0, item_type INTEGER DEFAULT 0, associated_message_type INTEGER DEFAULT 0, date_retracted INTEGER DEFAULT 0);
        CREATE TABLE handle (ROWID INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT);
        CREATE TABLE chat (ROWID INTEGER PRIMARY KEY AUTOINCREMENT, style INTEGER, service_name TEXT, chat_identifier TEXT, display_name TEXT);
        CREATE TABLE chat_message_join (chat_id INTEGER, message_id INTEGER, PRIMARY KEY (chat_id, message_id));
        CREATE TABLE chat_handle_join (chat_id INTEGER, handle_id INTEGER);
        CREATE TABLE attachment (ROWID INTEGER PRIMARY KEY AUTOINCREMENT, transfer_name TEXT, mime_type TEXT);
        CREATE TABLE message_attachment_join (message_id INTEGER, attachment_id INTEGER);
        CREATE INDEX chat_message ON chat_message_join (message_id);
        CREATE INDEX attachment_message ON message_attachment_join (message_id);
        """)
    }

    override func tearDownWithError() throws {
        sqlite3_close(db)
        try? FileManager.default.removeItem(at: dir)
    }

    private func sql(_ s: String, file: StaticString = #filePath, line: UInt = #line) {
        XCTAssertEqual(sqlite3_exec(db, s, nil, nil, nil), SQLITE_OK, String(cString: sqlite3_errmsg(db)), file: file, line: line)
    }

    private func quoted(_ s: String) -> String { "'" + s.replacingOccurrences(of: "'", with: "''") + "'" }

    /// A chat with these people; its first handle is who writes in it.
    private func chat(_ handles: [String], group: String? = nil) -> (chat: Int64, handle: Int64) {
        var first: Int64 = 0
        let identifier = group.map { "chat-" + $0 } ?? handles[0]
        sql("INSERT INTO chat (style, service_name, chat_identifier, display_name) VALUES (\(group == nil ? 45 : 43), 'iMessage', \(quoted(identifier)), \(quoted(group ?? "")))")
        let c = sqlite3_last_insert_rowid(db)
        for h in handles {
            sql("INSERT INTO handle (id) VALUES (\(quoted(h)))")
            let id = sqlite3_last_insert_rowid(db)
            if first == 0 { first = id }
            sql("INSERT INTO chat_handle_join VALUES (\(c), \(id))")
        }
        return (c, first)
    }

    private func date(_ ago: TimeInterval) -> Int64 { Int64(Date().addingTimeInterval(-ago).timeIntervalSinceReferenceDate) * 1_000_000_000 }

    @discardableResult
    private func say(_ c: (chat: Int64, handle: Int64), _ text: String, me: Bool = false, ago: TimeInterval = 3_600, extra: String = "", joined: Bool = true) -> Int64 {
        sql("INSERT INTO message (guid, text, handle_id, date, is_from_me) VALUES (\(quoted(UUID().uuidString)), \(quoted(text)), \(c.handle), \(date(ago)), \(me ? 1 : 0))")
        let id = sqlite3_last_insert_rowid(db)
        if !extra.isEmpty { sql("UPDATE message SET \(extra) WHERE ROWID = \(id)") }
        if joined { sql("INSERT INTO chat_message_join VALUES (\(c.chat), \(id))") }
        return id
    }

    private func look(_ cursor: String?, since: Date? = nil, notBefore: Date? = nil, chats: [String] = [], limit: Int? = nil, words: [String]? = nil,
                      store: String = "a", contacts: Bool = true, budget: TimeInterval = 15) throws -> TextsSince.Answer {
        try TextsSince.look(.init(cursor: cursor, since: since, notBefore: notBefore, words: words ?? self.words, chats: chats, limit: limit),
                            path: path, store: store, contacts: contacts, names: { contacts ? self.people[MessagesStore.normalize($0)] : nil }, budget: budget)
    }

    private func texts(_ a: TextsSince.Answer) -> [String] { a.hits.flatMap(\.messages).filter(\.hit).map(\.text) }

    func testTheFirstLookOnlySaysWhereToStart() throws {
        let anna = chat(["+13125550101"])
        say(anna, "See you Friday")
        let first = try look(nil)
        XCTAssertEqual(first, .init(cursor: "a:1", contacts: true))
        say(anna, "I'll bring it tomorrow")
        let next = try look(first.cursor)
        XCTAssertEqual(texts(next), ["I'll bring it tomorrow"])
        XCTAssertEqual(next.cursor, "a:2")
        XCTAssertNil(next.restarted)
        XCTAssertTrue(try look(next.cursor).hits.isEmpty)
    }

    func testOnlyAHitAndTwoMessagesEachSideLeaveTheMac() throws {
        let anna = chat(["+13125550101"])
        for t in ["one", "two", "three"] { say(anna, t) }
        let hit = say(anna, "I'll send the photos Friday", me: true)
        for t in ["four", "five", "six"] { say(anna, t) }
        say(anna, "Fridays are fine") // no word of its own
        let a = try look("a:0")
        XCTAssertEqual(a.hits.count, 1)
        let h = try XCTUnwrap(a.hits.first)
        XCTAssertEqual(h.messages.map(\.text), ["two", "three", "I'll send the photos Friday", "four", "five"])
        XCTAssertEqual(h.messages.filter(\.hit).map(\.id), [hit])
        XCTAssertEqual(h.chat, "iMessage;-;+13125550101")
        XCTAssertEqual(h.name, "Anna Rossi")
        XCTAssertEqual(h.members, 1)
        XCTAssertTrue(h.written)
        XCTAssertNil(h.messages[2].from)
        XCTAssertEqual(h.messages[0].from, "+13125550101")
        XCTAssertEqual(h.messages[0].name, "Anna Rossi")
    }

    func testHitsCloseTogetherComeOnce() throws {
        let anna = chat(["+13125550101"])
        for t in ["Friday?", "ok", "or tomorrow", "x", "y", "z", "w", "v", "tonight"] { say(anna, t) }
        let a = try look("a:0")
        XCTAssertEqual(a.hits.map { $0.messages.map(\.text) }, [["Friday?", "ok", "or tomorrow", "x", "y"], ["w", "v", "tonight"]])
    }

    func testWordsInOtherLanguagesAndInTheAttributedBody() throws {
        let anna = chat(["+13125550101"])
        say(anna, "Te lo mando MAÑANA")
        let id = say(anna, "")
        // The start of an archived NSString, as Messages writes it, then the length and the text.
        let words = Data("see you tonight".utf8)
        var body = Data("NSString".utf8)
        body.append(contentsOf: [1, 0x94, 0x84, 1, 0x2B, UInt8(words.count)])
        body.append(words)
        let hex = body.map { String(format: "%02x", $0) }.joined()
        sql("UPDATE message SET text = NULL, attributedBody = x'\(hex)' WHERE ROWID = \(id)")
        XCTAssertEqual(texts(try look("a:0")), ["Te lo mando MAÑANA", "see you tonight"])
    }

    /// The server's own pattern, and the sentences both sides are tested with (protocol/fixtures/texts/time-words.json).
    private struct TimeWords: Decodable {
        struct Sentence: Decodable { let sentence: String, language: String, hit: Bool }
        let pattern: String
        let sentences: [Sentence]
    }

    private func timeWords() throws -> TimeWords {
        try JSONDecoder().decode(TimeWords.self, from: Data(contentsOf: FixtureTests.dir.appendingPathComponent("texts/time-words.json")))
    }

    func testTheServersPatternFindsTheSameHere() throws {
        let shared = try timeWords()
        let anna = chat(["+13125550101"])
        let ids = shared.sentences.map { say(anna, $0.sentence) }
        var hits = Set<Int64>(), cursor = "a:0", more = true
        while more {
            let a = try look(cursor, words: [shared.pattern])
            XCTAssertNil(a.stopped)
            hits.formUnion(a.hits.flatMap(\.messages).filter(\.hit).map(\.id))
            (cursor, more) = (a.cursor, a.more)
        }
        for (id, s) in zip(ids, shared.sentences) { XCTAssertEqual(hits.contains(id), s.hit, "\(s.language): \(s.sentence)") }
    }

    func testCodesAndBusinessesStayOut() throws {
        let anna = chat(["+13125550101"])
        say(anna, "Your code is 482913, valid until tomorrow")
        say(anna, "G-482913 is your verification code")
        say(anna, "Friday then")
        for h in ["72345", "MyBank", "urn:biz:1234567890"] {
            let shop = chat([h])
            say(shop, "Your parcel arrives Friday")
            say(shop, "STOP", me: true)
        }
        let a = try look("a:0")
        XCTAssertEqual(a.hits.flatMap(\.messages).map(\.text), ["Friday then"])
        XCTAssertFalse(TextsSince.isCode("I'll send the 1200 euros on Friday"))
        XCTAssertTrue(TextsSince.isCode("您的验证码是482913"))
    }

    func testAStrangerCountsOnlyOnceWrittenTo() throws {
        let stranger = chat(["+13125550999"])
        say(stranger, "Call me tomorrow")
        XCTAssertTrue(try look("a:0").hits.isEmpty)
        say(stranger, "ok", me: true)
        XCTAssertEqual(try look("a:0").hits.first?.written, true)
        // A contact counts unwritten, and the answer says so.
        let marco = chat(["+13125550102"])
        say(marco, "The quote comes Friday")
        XCTAssertEqual(try look("a:2").hits.map(\.written), [false])
    }

    func testWithoutContactsOnlyPeopleWrittenTo() throws {
        let anna = chat(["+13125550101"]), marco = chat(["+13125550102"])
        say(anna, "Friday works")
        say(marco, "Friday works")
        say(marco, "good", me: true)
        let a = try look("a:0", contacts: false)
        XCTAssertFalse(a.contacts)
        XCTAssertEqual(a.hits.map(\.chat), ["iMessage;-;+13125550102"])
        XCTAssertNil(a.hits.first?.name)
        XCTAssertEqual(a.hits.first?.messages.first?.from, "+13125550102")
    }

    func testGroups() throws {
        let trip = chat(["+13125550101", "+13125550102", "+13125550103"], group: "Trip")
        say(trip, "I'll bring the cake tomorrow", me: true)
        let crowd = chat((0..<21).map { "+1312555\(1_000 + $0)" }, group: "Crowd")
        say(crowd, "See you all Friday", me: true)
        let a = try look("a:0")
        XCTAssertEqual(a.hits.map(\.name), ["Trip"])
        XCTAssertEqual(a.hits.first?.group, true)
        XCTAssertEqual(a.hits.first?.members, 3)
    }

    func testReactionsUnsentAndOldTextsStayOut() throws {
        let anna = chat(["+13125550101"])
        say(anna, "Loved “See you Friday”", extra: "associated_message_type = 2000")
        say(anna, "named the group Friday", extra: "item_type = 2")
        say(anna, "Friday, no wait", extra: "date_retracted = 5")
        say(anna, "Friday long ago", ago: 8 * 86_400) // delivered late by iCloud, with a new number
        say(anna, "Friday for real")
        XCTAssertEqual(try look("a:0", notBefore: .distantPast).hits.flatMap(\.messages).map(\.text), ["Friday for real"])
    }

    func testAChatWithAnOpenPromiseCountsWithoutATimeWord() throws {
        let anna = chat(["+13125550101"])
        say(anna, "Here they are", me: true)
        let id = say(anna, "")
        sql("INSERT INTO attachment (transfer_name, mime_type) VALUES ('photos.zip', 'application/zip'); INSERT INTO message_attachment_join VALUES (\(id), 1)")
        XCTAssertTrue(try look("a:0").hits.isEmpty)
        // By number, whatever the service.
        let a = try look("a:0", chats: ["SMS;-;+13125550101"])
        XCTAssertEqual(a.hits.first?.messages.map(\.hit), [true, true])
        XCTAssertEqual(a.hits.first?.messages.last?.attachments, [.init(name: "photos.zip", kind: "application/zip")])
    }

    func testMoreThanTheLimitComesWithTheNextCall() throws {
        let anna = chat(["+13125550101"])
        for i in 0..<7 { say(anna, "Friday \(i)") }
        var cursor = "a:0", seen: [String] = [], calls = 0
        while true {
            let a = try look(cursor, limit: 3)
            // A neighbour may have been sent already, or come again as a hit.
            seen += a.hits.flatMap(\.messages).filter { $0.hit }.map(\.text)
            cursor = a.cursor
            calls += 1
            if !a.more { break }
        }
        XCTAssertEqual(seen, (0..<7).map { "Friday \($0)" })
        XCTAssertEqual(calls, 3)
    }

    func testALongAnswerIsSplitAndNothingIsLost() throws {
        let anna = chat(["+13125550101"])
        let filler = String(repeating: "word ", count: 99)
        for i in 0..<30 {
            say(anna, "Friday \(i) " + filler)
            for _ in 0..<5 { say(anna, filler) }
        }
        var cursor = "a:0", seen = 0, calls = 0
        while true {
            let a = try look(cursor)
            XCTAssertLessThanOrEqual(try TextsSince.json(a).count, TextsSince.maxAnswer)
            seen += texts(a).count
            cursor = a.cursor
            calls += 1
            if !a.more || calls > 5 { break }
        }
        XCTAssertEqual(seen, 30)
        XCTAssertEqual(calls, 2)
    }

    func testAnotherStoreGoesByDate() throws {
        let anna = chat(["+13125550101"])
        say(anna, "Friday, seen on the other Mac", ago: 3 * 86_400)
        for i in 0..<3 { say(anna, "Friday \(i)", ago: 3_600) }
        let yesterday = Date().addingTimeInterval(-86_400)
        var a = try look("b:900", since: yesterday, limit: 2)
        XCTAssertEqual(a.restarted, true)
        XCTAssertEqual(texts(a), ["Friday 0", "Friday 1"])
        // Not finished: the date goes on with the cursor.
        a = try look(a.cursor, limit: 2)
        XCTAssertNil(a.restarted)
        XCTAssertEqual(texts(a), ["Friday 2"])
        XCTAssertEqual(a.cursor, "a:4")
        // This Mac's own store, but started over: its numbers are lower now.
        XCTAssertEqual(try look("a:900", since: yesterday).restarted, true)
        XCTAssertEqual(try look("nonsense").restarted, true)
    }

    func testAMessageStillBeingWrittenWaits() throws {
        let anna = chat(["+13125550101"])
        say(anna, "hello")
        let id = say(anna, "Friday", ago: 1, joined: false)
        let a = try look("a:0")
        XCTAssertEqual(a.cursor, "a:1")
        sql("INSERT INTO chat_message_join VALUES (\(anna.chat), \(id))")
        XCTAssertEqual(texts(try look(a.cursor)), ["Friday"])
    }

    func testALongTextKeepsTheSentenceOfTheHit() {
        let before = String(repeating: "Something else entirely happened here. ", count: 30)
        let sentence = "I'll send you the signed contract by Friday, together with the two annexes you asked for."
        let text = before + sentence + " " + before
        let range = text.range(of: "Friday")
        let short = TextsSince.cut(text, around: range)
        XCTAssertTrue(short.cut)
        XCTAssertTrue(short.text.contains(sentence), short.text)
        XCTAssertLessThanOrEqual(short.text.count, 500)
        XCTAssertTrue(text.contains(short.text), "word for word, nothing added")
        XCTAssertTrue(text.split(separator: " ").contains(short.text.split(separator: " ").first!), "cut between words")
        XCTAssertTrue(text.split(separator: " ").contains(short.text.split(separator: " ").last!), "cut between words")
        // One sentence longer than the limit, no spaces, at either end: the time word stays.
        for t in [String(repeating: "a", count: 900) + " Friday", "Friday " + String(repeating: "a", count: 900),
                  String(repeating: "很", count: 600) + "Friday" + String(repeating: "好", count: 600)] {
            let s = TextsSince.cut(t, around: t.range(of: "Friday"))
            XCTAssertTrue(s.text.contains("Friday"))
            XCTAssertLessThanOrEqual(s.text.count, 500)
        }
        XCTAssertEqual(TextsSince.cut("short", around: nil).cut, false)
    }

    /// Anyone can send a text made to keep a pattern busy: it's left out, and the rest still comes.
    func testASlowPatternDoesntHoldUpTheRest() throws {
        let anna = chat(["+13125550101"])
        say(anna, String(repeating: "a", count: 60) + "!")
        say(anna, "Friday")
        let began = Date()
        let a = try look("a:0", words: words + [#"(a+)+$"#])
        XCTAssertEqual(texts(a), ["Friday"])
        XCTAssertEqual(a.stopped, 1)
        XCTAssertLessThan(Date().timeIntervalSince(began), 5)
    }

    func testRunningOutOfTimeGoesOnWithTheNextCall() throws {
        let anna = chat(["+13125550101"])
        for i in 0..<3 { say(anna, "Friday \(i)") }
        let a = try look("a:0", budget: 0)
        XCTAssertTrue(a.more)
        XCTAssertEqual(a.cursor, "a:1")
        XCTAssertEqual(texts(a), ["Friday 0"])
    }

    func testFailuresAreNeverNothingNew() throws {
        XCTAssertThrowsError(try look("a:0", words: ["("]))
        XCTAssertThrowsError(try look("a:0", words: []))
        XCTAssertThrowsError(try TextsSince.look(.init(cursor: nil, since: nil, notBefore: nil, words: words, chats: [], limit: nil),
                                                 path: dir.appendingPathComponent("none.db").path, store: "a", contacts: false, names: { _ in nil }))
        sql("DROP TABLE chat_message_join")
        XCTAssertThrowsError(try look("a:0"))
    }

    /// What the server reads: optional parts only when they apply.
    func testTheAnswersShape() throws {
        let anna = chat(["+13125550101"])
        say(anna, "Friday")
        let json = try XCTUnwrap(JSONSerialization.jsonObject(with: Data(TextsSince.json(look("a:0")).utf8)) as? [String: Any])
        XCTAssertEqual(Set(json.keys), ["cursor", "more", "contacts", "hits"])
        let hit = try XCTUnwrap((json["hits"] as? [[String: Any]])?.first)
        XCTAssertEqual(Set(hit.keys), ["chat", "group", "name", "members", "written", "messages"])
        let message = try XCTUnwrap((hit["messages"] as? [[String: Any]])?.first)
        XCTAssertEqual(Set(message.keys), ["id", "guid", "at", "fromMe", "from", "name", "text", "hit"])
    }

    /// What a look costs: 200,000 messages, half of them in two long groups, every tenth with an attachment. Prints the
    /// times; the limits are only there to catch a search that reads everything.
    func testALargeStore() throws {
        sql("PRAGMA journal_mode = WAL; BEGIN")
        var chats = (0..<2).map { g in chat(["+13125550101", "+13125550102", "+1312555010\(3 + g)"], group: "Long \(g)") }
        chats += (0..<200).map { chat(["+1312666\(1_000 + $0)"]) }
        for c in chats { sql("INSERT INTO message (guid, text, date, is_from_me) VALUES ('m', 'hi', \(date(30 * 86_400)), 1); INSERT INTO chat_message_join VALUES (\(c.chat), last_insert_rowid())") }
        var s: OpaquePointer?, j: OpaquePointer?
        sqlite3_prepare_v2(db, "INSERT INTO message (guid, text, handle_id, date) VALUES ('g', ?1, ?2, ?3)", -1, &s, nil)
        sqlite3_prepare_v2(db, "INSERT INTO chat_message_join VALUES (?1, ?2)", -1, &j, nil)
        let count = 200_000
        var last: Int64 = 0
        for i in 0..<count {
            let c = i % 2 == 0 ? chats[i / 2 % 2] : chats[2 + i / 2 % 200]
            sqlite3_bind_text(s, 1, i % 50 == 49 ? "I'll bring it Friday, promise" : "Some ordinary message about nothing much, number \(i)", -1, unsafeBitCast(-1, to: sqlite3_destructor_type.self))
            sqlite3_bind_int64(s, 2, c.handle)
            sqlite3_bind_int64(s, 3, date(TimeInterval(count - i) * 90)) // about 1,000 a day
            sqlite3_step(s)
            sqlite3_reset(s)
            last = sqlite3_last_insert_rowid(db)
            sqlite3_bind_int64(j, 1, c.chat)
            sqlite3_bind_int64(j, 2, last)
            sqlite3_step(j)
            sqlite3_reset(j)
            if i % 10 == 0 { sql("INSERT INTO attachment (transfer_name, mime_type) VALUES ('IMG.HEIC', 'image/heic'); INSERT INTO message_attachment_join VALUES (\(last), last_insert_rowid())") }
        }
        sqlite3_finalize(s)
        sqlite3_finalize(j)
        sql("COMMIT")
        /// Seconds of processor time this process has used.
        func processor() -> Double {
            var u = rusage()
            getrusage(RUSAGE_SELF, &u)
            let seconds = Double(u.ru_utime.tv_sec + u.ru_stime.tv_sec)
            let micros = Double(u.ru_utime.tv_usec + u.ru_stime.tv_usec)
            return seconds + micros / 1e6
        }
        func time(_ what: String, limit: TimeInterval, _ body: () throws -> TextsSince.Answer) rethrows {
            let cpu = processor(), began = Date()
            let a = try body()
            let took = Date().timeIntervalSince(began), used = processor() - cpu
            print(String(format: "texts-since %@: %.1f ms, %.1f ms of processor, %d hits, more %@", what, took * 1000, used * 1000, texts(a).count, a.more ? "yes" : "no"))
            XCTAssertLessThan(took, limit, what)
        }
        let real = try [timeWords().pattern]
        try time("nothing new", limit: 2) { try look("a:\(last)", words: real) }
        try time("two hours (80 messages)", limit: 2) { try look("a:\(last - 80)", words: real) }
        try time("a day (1,000)", limit: 5) { try look("a:\(last - 1_000)", words: real) }
        try time("seven days (7,000)", limit: 10) { try look("a:\(last - 7_000)", words: real) }
        try time("seven days, no hit (7,000)", limit: 10) { try look("a:\(last - 7_000)", words: ["(?<!\\p{L})zzz(?!\\p{L})"]) }
        try time("another store, by date (200,000)", limit: 10) { try look("b:1", since: Date().addingTimeInterval(-86_400), words: real) }
        // The longest text that's searched whole, without a hit.
        say(chats[0], String(repeating: "Some ordinary words ", count: 500))
        try time("one text of 10,000 characters", limit: 2) {
            let a = try look("a:\(last)", words: real)
            XCTAssertNil(a.stopped)
            return a
        }
    }
}
#endif
