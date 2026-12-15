#if os(macOS)
// Cookie import (design §14): real Chromium-format databases and Safari binarycookies files, built here the
// way the browsers write them, read back by the importer.
import CryptoKit
import SQLite3
import XCTest
@testable import LocalMuseCore

final class CookieReaderTests: XCTestCase {
    func testOnlyDiskAccessFailuresOfferTheMacPermissionGuide() {
        typealias Failure = CookieReader.Failure
        XCTAssertTrue(Failure.needsFullDiskAccess.requiresFullDiskAccess)
        XCTAssertTrue(Failure.needsFullDiskAccessFor("Chrome").requiresFullDiskAccess)
        XCTAssertFalse(Failure.notInstalled("Chrome").requiresFullDiskAccess)
        XCTAssertFalse(Failure.keychainDenied("Chrome").requiresFullDiskAccess)
        XCTAssertFalse(Failure.unreadable("Full Disk Access").requiresFullDiskAccess)
    }

    private var dir: URL!

    override func setUpWithError() throws {
        dir = FileManager.default.temporaryDirectory.appendingPathComponent("cookie-tests-\(UUID().uuidString)")
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
    }

    override func tearDownWithError() throws { try? FileManager.default.removeItem(at: dir) }

    func testChromiumDecryptsAndFiltersBySite() throws {
        let password = "pa55word-from-keychain"
        let key = ChromiumCookies.deriveKey(password)
        let db = dir.appendingPathComponent("Cookies")
        try makeChromiumDB(db, version: 24, rows: [
            // host, name, plain value (encrypted when `enc`), expires_utc, secure, httponly, samesite
            (".linkedin.com", "li_at", "secret-session", true, 13_400_000_000_000_000, 1, 1, 0),
            ("www.linkedin.com", "lang", "en", false, 0, 0, 0, 1),
            (".example.com", "other", "nope", true, 13_400_000_000_000_000, 0, 0, 1),
        ], key: key)

        let cookies = try ChromiumCookies.read(db: db, password: password, site: "linkedin.com")
        XCTAssertEqual(cookies.map(\.name).sorted(), ["lang", "li_at"])
        let li = try XCTUnwrap(cookies.first { $0.name == "li_at" })
        XCTAssertEqual(li.value, "secret-session")
        XCTAssertEqual(li.domain, ".linkedin.com")
        XCTAssertEqual(li.sameSite, .none)
        XCTAssertTrue(li.secure && li.httpOnly)
        XCTAssertEqual(li.expires, 13_400_000_000 - 11_644_473_600, accuracy: 1)
        XCTAssertEqual(cookies.first { $0.name == "lang" }?.expires, -1)

        XCTAssertEqual(try ChromiumCookies.read(db: db, password: password, site: nil).count, 3)
        // A wrong Keychain password decrypts nothing (the encrypted cookies are skipped).
        XCTAssertEqual(try ChromiumCookies.read(db: db, password: "wrong", site: nil).map(\.name), ["lang"])
    }

    func testOlderChromiumHasNoHashPrefix() throws {
        let key = ChromiumCookies.deriveKey("pw")
        let db = dir.appendingPathComponent("Cookies")
        try makeChromiumDB(db, version: 18, rows: [("github.com", "user_session", "abc123", true, 0, 1, 1, 1)], key: key)
        XCTAssertEqual(try ChromiumCookies.read(db: db, password: "pw", site: "github.com").first?.value, "abc123")
    }

    func testLastUsedProfileIsChosen() throws {
        let root = dir.appendingPathComponent("Chrome")
        for p in ["Default", "Profile 2"] {
            try FileManager.default.createDirectory(at: root.appendingPathComponent(p), withIntermediateDirectories: true)
            FileManager.default.createFile(atPath: root.appendingPathComponent(p).appendingPathComponent("Cookies").path, contents: Data())
        }
        XCTAssertEqual(ChromiumCookies.cookieFile(in: root)?.deletingLastPathComponent().lastPathComponent, "Default")
        try Data(#"{"profile":{"last_used":"Profile 2"}}"#.utf8).write(to: root.appendingPathComponent("Local State"))
        XCTAssertEqual(ChromiumCookies.cookieFile(in: root)?.deletingLastPathComponent().lastPathComponent, "Profile 2")
    }

    func testChosenProfileAndNamesOnly() throws {
        // A fake home with Chrome's data: two profiles, one signed in to linkedin.com.
        let root = dir.appendingPathComponent("Library/Application Support/Google/Chrome")
        let key = ChromiumCookies.deriveKey("pw")
        for (p, rows) in [("Default", [(".example.com", "x", "1", true, Int64(0), Int32(0), Int32(0), Int32(1))]),
                          ("Profile 4", [(".linkedin.com", "li_at", "secret", true, Int64(13_400_000_000_000_000), Int32(1), Int32(1), Int32(0))])] {
            try FileManager.default.createDirectory(at: root.appendingPathComponent(p), withIntermediateDirectories: true)
            try makeChromiumDB(root.appendingPathComponent(p).appendingPathComponent("Cookies"), version: 24, rows: rows, key: key)
        }
        try Data(#"{"profile":{"last_used":"Default","info_cache":{"Default":{"name":"Me"},"Profile 4":{"name":"Work","user_name":"w@example.com"}}}}"#.utf8)
            .write(to: root.appendingPathComponent("Local State"))
        XCTAssertEqual(ChromiumCookies.cookieFile(in: root, profile: "Profile 4")?.deletingLastPathComponent().lastPathComponent, "Profile 4")
        // Only a folder name: never a path out of the browser's data.
        XCTAssertNil(ChromiumCookies.cookieFile(in: root, profile: "../Profile 4"))
        XCTAssertNil(ChromiumCookies.cookieFile(in: root, profile: "Missing"))

        XCTAssertEqual(ChromiumCookies.profiles(in: root).map(\.dir), ["Default", "Profile 4"])
        XCTAssertEqual(try ChromiumCookies.names(db: root.appendingPathComponent("Profile 4/Cookies"), site: "linkedin.com").map(\.name), ["li_at"])
        let found = try CookieReader.profileCookies(site: "linkedin.com", home: dir)
        XCTAssertEqual(found.map(\.dir), ["Profile 4"])
        XCTAssertEqual(found.first?.name, "Work")
        XCTAssertEqual(found.first?.email, "w@example.com")
        XCTAssertEqual(found.first?.cookies.map(\.name), ["li_at"])
        XCTAssertEqual(found.first?.cookies.first?.httpOnly, true)
        // Names only: the encoded answer has no cookie value in it.
        let json = String(decoding: try JSONEncoder().encode(found), as: UTF8.self)
        XCTAssertFalse(json.contains("secret"))
    }

    func testSafariBinaryCookies() throws {
        let expiry = Date(timeIntervalSince1970: 1_800_000_000)
        let file = binaryCookies([
            (".apple.com", "dssid", "/", "v1", UInt32(1 | 4), expiry),
            ("news.example.org", "pref", "/news", "dark", 0, expiry),
        ])
        let all = try SafariCookies.parse(file)
        XCTAssertEqual(all.count, 2)
        XCTAssertEqual(all[0], Cookie(name: "dssid", value: "v1", domain: ".apple.com", path: "/", expires: 1_800_000_000, httpOnly: true, secure: true, sameSite: .lax))
        XCTAssertEqual(all[1].path, "/news")
        XCTAssertFalse(all[1].secure)
        XCTAssertThrowsError(try SafariCookies.parse(Data("nope".utf8)))
    }

    func testSiteMatching() {
        XCTAssertTrue(CookieReader.matches(".linkedin.com", "linkedin.com"))
        XCTAssertTrue(CookieReader.matches("www.linkedin.com", "linkedin.com"))
        XCTAssertFalse(CookieReader.matches("notlinkedin.com", "linkedin.com"))
        XCTAssertTrue(CookieReader.matches("anything.org", nil))
    }

    // MARK: - building browser files

    private func makeChromiumDB(_ url: URL, version: Int, rows: [(String, String, String, Bool, Int64, Int32, Int32, Int32)], key: Data) throws {
        var h: OpaquePointer?
        XCTAssertEqual(sqlite3_open(url.path, &h), SQLITE_OK)
        defer { sqlite3_close(h) }
        exec(h, "CREATE TABLE meta (key TEXT, value TEXT); INSERT INTO meta VALUES ('version', '\(version)');")
        exec(h, "CREATE TABLE cookies (host_key TEXT, name TEXT, value TEXT, encrypted_value BLOB, path TEXT, expires_utc INTEGER, is_secure INTEGER, is_httponly INTEGER, samesite INTEGER, last_access_utc INTEGER DEFAULT 13400000000000000, has_expires INTEGER DEFAULT 1)")
        for (host, name, value, enc, expires, secure, httpOnly, sameSite) in rows {
            var stmt: OpaquePointer?
            sqlite3_prepare_v2(h, "INSERT INTO cookies (host_key, name, value, encrypted_value, path, expires_utc, is_secure, is_httponly, samesite) VALUES (?, ?, ?, ?, '/', ?, ?, ?, ?)", -1, &stmt, nil)
            let transient = unsafeBitCast(-1, to: sqlite3_destructor_type.self)
            sqlite3_bind_text(stmt, 1, host, -1, transient)
            sqlite3_bind_text(stmt, 2, name, -1, transient)
            sqlite3_bind_text(stmt, 3, enc ? "" : value, -1, transient)
            var plain = Data(value.utf8)
            if version >= 24 { plain = Data(SHA256.hash(data: Data(host.utf8))) + plain }
            let blob = enc ? ChromiumCookies.encrypt(plain, key: key) : Data()
            _ = blob.withUnsafeBytes { sqlite3_bind_blob(stmt, 4, $0.baseAddress, Int32(blob.count), transient) }
            sqlite3_bind_int64(stmt, 5, expires)
            sqlite3_bind_int(stmt, 6, secure)
            sqlite3_bind_int(stmt, 7, httpOnly)
            sqlite3_bind_int(stmt, 8, sameSite)
            XCTAssertEqual(sqlite3_step(stmt), SQLITE_DONE)
            sqlite3_finalize(stmt)
        }
    }

    private func exec(_ h: OpaquePointer?, _ sql: String) { XCTAssertEqual(sqlite3_exec(h, sql, nil, nil, nil), SQLITE_OK) }

    private func binaryCookies(_ cookies: [(String, String, String, String, UInt32, Date)]) -> Data {
        func le(_ v: UInt32) -> [UInt8] { [UInt8(v & 0xff), UInt8(v >> 8 & 0xff), UInt8(v >> 16 & 0xff), UInt8(v >> 24)] }
        func be(_ v: UInt32) -> [UInt8] { le(v).reversed() }
        let records: [[UInt8]] = cookies.map { domain, name, path, value, flags, expiry in
            var strings: [UInt8] = []
            var offsets: [UInt32] = []
            for s in [domain, name, path, value] {
                offsets.append(UInt32(56 + strings.count))
                strings += Array(s.utf8) + [0]
            }
            let size = UInt32(56 + strings.count)
            let t = (expiry.timeIntervalSince1970 - 978_307_200).bitPattern
            var r = le(size) + le(0) + le(flags) + le(0) + offsets.flatMap(le) + [UInt8](repeating: 0, count: 8)
            r += le(UInt32(t & 0xffff_ffff)) + le(UInt32(t >> 32)) + [UInt8](repeating: 0, count: 8)
            return r + strings
        }
        let header = 4 + 4 + records.count * 4 + 4
        var page = [0, 0, 1, 0] + le(UInt32(records.count))
        var at = header
        for r in records {
            page += le(UInt32(at))
            at += r.count
        }
        page += le(0)
        page += records.flatMap { $0 }
        return Data(Array("cook".utf8) + be(1) + be(UInt32(page.count)) + page)
    }

    func testTypedSiteIsCleanedUp() {
        XCTAssertEqual(Cookie.site(typed: " https://www.LinkedIn.com/feed?x=1 "), "linkedin.com")
        XCTAssertEqual(Cookie.site(typed: "shop.example.com:8443"), "shop.example.com")
        XCTAssertEqual(Cookie.site(typed: ".github.com"), "github.com")
        XCTAssertEqual(Cookie.site(typed: "  "), "")
    }
}
#endif
