#if os(macOS)
import CommonCrypto
import CryptoKit
import Foundation
import Security
import SQLite3

/// Reads cookies from the user's own browsers on this Mac (design §14, decisions of 2026-11-07).
/// Chromium browsers (Chrome, Arc, Brave, Edge) keep them in SQLite, encrypted with a key in the login
/// Keychain (macOS asks the user to allow it); Safari keeps them in Cookies.binarycookies, which needs
/// Full Disk Access.
public enum CookieReader {
    public enum Failure: LocalizedError, Equatable {
        case notInstalled(String)
        case keychainDenied(String)
        /// The user said no to the browser's key once: KrewBot doesn't ask again until it's turned on in Settings.
        case keychainOff(String)
        /// The remembered key no longer opens the browser's cookies (the browser made a new one).
        case wrongKey(String)
        case needsFullDiskAccess
        /// macOS keeps other apps' data from KrewBot until it has Full Disk Access (measured 2026-11-20: an app
        /// gets "Operation not permitted" on Chrome's folder, with no prompt).
        case needsFullDiskAccessFor(String)
        case unreadable(String)

        public var requiresFullDiskAccess: Bool {
            switch self {
            case .needsFullDiskAccess, .needsFullDiskAccessFor: true
            case .notInstalled, .keychainDenied, .keychainOff, .wrongKey, .unreadable: false
            }
        }

        public var errorDescription: String? {
            switch self {
            case .notInstalled(let b): "\(b) doesn't seem to be set up on this Mac."
            case .keychainDenied(let b): "macOS didn't give KrewBot \(b)'s cookie key. Try again and choose Always Allow."
            case .keychainOff(let b): "KrewBot isn't allowed to use \(b)'s logins: turn on “Keychain: browsers' Safe Storage” in Settings → This Mac."
            case .wrongKey(let b): "\(b)'s cookie key changed: turn “Keychain: browsers' Safe Storage” off and on again in Settings → This Mac."
            case .needsFullDiskAccess: "Safari's cookies need Full Disk Access: turn it on for KrewBot in System Settings → Privacy & Security, then try again."
            case .needsFullDiskAccessFor(let b): "macOS doesn't let KrewBot read \(b)'s data yet: turn on Full Disk Access for KrewBot in System Settings → Privacy & Security, then try again."
            case .unreadable(let why): "Couldn't read the cookies: \(why)"
            }
        }
    }

    /// profile: a Chromium browser's profile folder (e.g. "Profile 4"); nil: the one it used last.
    public static func read(_ browser: CookieBrowser, site: String?, profile: String? = nil, home: URL = FileManager.default.homeDirectoryForCurrentUser) throws -> [Cookie] {
        if browser == .safari {
            let candidates = [
                "Library/Containers/com.apple.Safari/Data/Library/Cookies/Cookies.binarycookies",
                "Library/Cookies/Cookies.binarycookies",
            ].map { home.appendingPathComponent($0) }
            guard let file = candidates.first(where: { FileManager.default.fileExists(atPath: $0.path) }) else { throw Failure.notInstalled("Safari") }
            guard let data = try? Data(contentsOf: file) else { throw Failure.needsFullDiskAccess }
            return try SafariCookies.parse(data).filter { matches($0.domain, site) }
        }
        let info = ChromiumBrowser(browser)!
        let root = home.appendingPathComponent("Library/Application Support").appendingPathComponent(info.dataDir)
        guard let db = ChromiumCookies.cookieFile(in: root, profile: profile) else { throw Failure.notInstalled(browser.displayName) }
        if ChromiumCookies.denied(db) { throw Failure.needsFullDiskAccessFor(browser.displayName) }
        // Asked of macOS once, then remembered (BrowserKeys). A key the browser has since replaced isn't asked for again by
        // itself (each sync would prompt): Settings' switch, off and on, asks anew.
        switch keys.key(browser) {
        case .key(let password):
            do { return try ChromiumCookies.read(db: db, password: password, site: site) } catch Failure.wrongKey {
                throw Failure.wrongKey(browser.displayName)
            }
        case .denied: throw Failure.keychainOff(browser.displayName)
        case .unavailable: throw Failure.keychainDenied(browser.displayName)
        }
    }

    /// Where the browsers' keys come from: macOS's Keychain, asked once (tests put in their own).
    nonisolated(unsafe) static var keys = BrowserKeys.shared

    /// One profile of a Chromium browser and the site's cookie names in it (no values: no Keychain).
    public struct ProfileCookies: Codable, Sendable {
        public struct Name: Codable, Sendable {
            public var name: String
            /// Chrome's times: microseconds since 1601.
            public var last: Double
            public var expires: Double
            public var persistent: Bool
            public var httpOnly: Bool
        }
        public var browser: CookieBrowser
        public var dir: String
        public var name: String
        public var email: String?
        public var cookies: [Name]
    }

    /// Every profile of every Chromium browser here that has cookies for the site, with their names, times and
    /// flags: which profiles look signed in to it (decisions of 2026-11-20). Never a value, so no Keychain.
    public static func profileCookies(site: String, home: URL = FileManager.default.homeDirectoryForCurrentUser) throws -> [ProfileCookies] {
        var out: [ProfileCookies] = []
        var denied: String?
        for browser in [CookieBrowser.chrome, .brave, .edge, .arc] {
            let info = ChromiumBrowser(browser)!
            let root = home.appendingPathComponent("Library/Application Support").appendingPathComponent(info.dataDir)
            let state = root.appendingPathComponent("Local State")
            if FileManager.default.fileExists(atPath: state.path), ChromiumCookies.denied(state) { denied = denied ?? browser.displayName; continue }
            for p in ChromiumCookies.profiles(in: root) {
                guard let db = ChromiumCookies.cookieFile(in: root, profile: p.dir, fallback: false),
                      let names = try? ChromiumCookies.names(db: db, site: site), !names.isEmpty else { continue }
                out.append(ProfileCookies(browser: browser, dir: p.dir, name: p.name, email: p.email, cookies: names))
            }
        }
        // None read because macOS kept them all out: say so, rather than "signed in nowhere".
        if out.isEmpty, let denied { throw Failure.needsFullDiskAccessFor(denied) }
        return out
    }

    /// The domain belongs to the site (itself or a subdomain); nil means every site.
    static func matches(_ domain: String, _ site: String?) -> Bool {
        guard let site = site?.lowercased(), !site.isEmpty else { return true }
        let d = domain.lowercased().hasPrefix(".") ? String(domain.lowercased().dropFirst()) : domain.lowercased()
        return d == site || d.hasSuffix("." + site)
    }
}

/**
 * A Chromium browser's cookie key ("Chrome Safe Storage"), asked of macOS once and remembered (owner's decision of
 * 2026-12-20): the first cookie read that needs it shows macOS's prompt; the answer is kept in KrewBot's own Keychain
 * items, which the app reads without asking, across launches and updates (as its relay credentials are). Allowed: the
 * key is kept. Denied: that's kept too, and nothing asks again until Settings turns it back on. One prompt at a time: reads
 * that need the key while macOS is asking wait for that answer.
 */
public final class BrowserKeys: @unchecked Sendable {
    public enum Answer: Equatable { case key(String), denied, unavailable }

    /// Where the keys come from and are kept: the Keychain in the app, memory in tests.
    public struct Backend: Sendable {
        /// macOS's item for the browser (this may show the prompt): its status and password.
        public var ask: @Sendable (_ service: String, _ account: String) -> (OSStatus, String?)
        /// KrewBot's own item; throws when it can't be read (a locked Keychain): then nothing is asked of macOS.
        public var load: @Sendable (_ account: String) throws -> Data?
        public var save: @Sendable (_ data: Data, _ account: String) -> Void
        public var delete: @Sendable (_ account: String) -> Void
        public init(ask: @escaping @Sendable (String, String) -> (OSStatus, String?), load: @escaping @Sendable (String) throws -> Data?,
                    save: @escaping @Sendable (Data, String) -> Void, delete: @escaping @Sendable (String) -> Void) {
            self.ask = ask
            self.load = load
            self.save = save
            self.delete = delete
        }

        /// KrewBot's own items, apart from the relay's.
        static let service = "KrewBot.browser-keys" + (NSClassFromString("XCTestCase") == nil ? "" : ".tests")

        public static let keychain = Backend(
            ask: { service, account in
                let query: [String: Any] = [
                    kSecClass as String: kSecClassGenericPassword,
                    kSecAttrService as String: service,
                    kSecAttrAccount as String: account,
                    kSecReturnData as String: true,
                    kSecMatchLimit as String: kSecMatchLimitOne,
                ]
                var out: CFTypeRef?
                let status = SecItemCopyMatching(query as CFDictionary, &out)
                return (status, (out as? Data).flatMap { String(data: $0, encoding: .utf8) })
            },
            load: { try RelayKeychain.read(account: $0, service: Backend.service) },
            save: { try? RelayKeychain.write($0, account: $1, service: Backend.service) },
            delete: { RelayKeychain.delete(account: $0, service: Backend.service) })
    }

    public static let shared = BrowserKeys(backend: .keychain)

    let backend: Backend
    private let lock = NSLock()

    public init(backend: Backend) { self.backend = backend }

    /// The browser's key: remembered, or asked of macOS now if it never was. Blocks while macOS asks: call it off the main actor.
    public func key(_ browser: CookieBrowser) -> Answer {
        guard let info = ChromiumBrowser(browser) else { return .unavailable }
        lock.lock()
        defer { lock.unlock() }
        // What was kept, if it can be read: otherwise it's unknown, and macOS isn't asked (a kept denial would be ignored).
        let kept: Data?
        var denied: Data?
        do {
            kept = try backend.load("key:\(browser.rawValue)")
            if kept == nil { denied = try backend.load("denied:\(browser.rawValue)") }
        } catch { return .unavailable }
        if let kept, let key = String(data: kept, encoding: .utf8) { return .key(key) }
        if denied != nil { return .denied }
        let (status, password) = backend.ask(info.keychainService, info.keychainAccount)
        if status == errSecSuccess, let password {
            backend.save(Data(password.utf8), "key:\(browser.rawValue)")
            return .key(password)
        }
        // Deny on macOS's prompt: kept, so it isn't asked again. (Cancel on a locked Keychain's unlock, errSecUserCanceled,
        // isn't a no to KrewBot: not kept.)
        if status == errSecAuthFailed {
            backend.save(Data("denied".utf8), "denied:\(browser.rawValue)")
            return .denied
        }
        return .unavailable // no such item (the browser isn't set up), a locked Keychain: nothing is kept
    }

    /// For Settings: on when a key is kept, off when one was denied, otherwise not asked yet.
    public func state() -> MacPermission.State {
        let all = CookieBrowser.allCases.filter { $0 != .safari }
        if all.contains(where: { (try? backend.load("key:\($0.rawValue)")) != nil }) { return .on }
        if all.contains(where: { (try? backend.load("denied:\($0.rawValue)")) != nil }) { return .off }
        return .notAsked
    }

    /// Settings' switch. On: the denials and kept keys go, and Chrome's key is asked for now (a key the browser replaced
    /// comes back this way). Off: the kept keys go, and it's denied.
    @discardableResult
    public func set(on: Bool) -> Answer {
        let all = CookieBrowser.allCases.filter { $0 != .safari }
        lock.lock()
        for b in all {
            backend.delete("denied:\(b.rawValue)")
            backend.delete("key:\(b.rawValue)")
            if !on { backend.save(Data("denied".utf8), "denied:\(b.rawValue)") }
        }
        lock.unlock()
        return on ? key(.chrome) : .denied
    }
}

struct ChromiumBrowser {
    let dataDir: String
    let keychainService: String
    let keychainAccount: String

    init?(_ b: CookieBrowser) {
        switch b {
        case .chrome: (dataDir, keychainService, keychainAccount) = ("Google/Chrome", "Chrome Safe Storage", "Chrome")
        case .arc: (dataDir, keychainService, keychainAccount) = ("Arc/User Data", "Arc Safe Storage", "Arc")
        case .brave: (dataDir, keychainService, keychainAccount) = ("BraveSoftware/Brave-Browser", "Brave Safe Storage", "Brave")
        case .edge: (dataDir, keychainService, keychainAccount) = ("Microsoft Edge", "Microsoft Edge Safe Storage", "Microsoft Edge")
        case .safari: return nil
        }
    }
}

/// Chromium's cookie store: SQLite, values encrypted with AES-128-CBC under a key derived from the
/// Keychain password ("v10" values).
enum ChromiumCookies {
    /// macOS refuses to open the file (another app's data, without Full Disk Access).
    static func denied(_ file: URL) -> Bool {
        let fd = open(file.path, O_RDONLY)
        if fd >= 0 { close(fd); return false }
        return errno == EPERM || errno == EACCES
    }

    /// The profiles Local State lists: folder, name and Google account.
    static func profiles(in root: URL) -> [(dir: String, name: String, email: String?)] {
        guard let data = try? Data(contentsOf: root.appendingPathComponent("Local State")),
              let json = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              let p = json["profile"] as? [String: Any], let cache = p["info_cache"] as? [String: [String: Any]] else { return [] }
        return cache.keys.sorted().map { dir in
            let i = cache[dir]!
            let email = (i["user_name"] as? String).flatMap { $0.isEmpty ? nil : $0 }
            return (dir, (i["name"] as? String) ?? dir, email)
        }
    }

    /// That profile's cookie file; nil profile: the last-used one (Local State says which), else Default's.
    static func cookieFile(in root: URL, profile chosen: String? = nil, fallback: Bool = true) -> URL? {
        var profile = "Default"
        if let chosen {
            // A folder name only: never a path out of the browser's data.
            guard !chosen.contains("/"), !chosen.hasPrefix(".") else { return nil }
            profile = chosen
        } else if let data = try? Data(contentsOf: root.appendingPathComponent("Local State")),
           let json = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
           let p = json["profile"] as? [String: Any], let last = p["last_used"] as? String, !last.isEmpty
        {
            profile = last
        }
        for dir in (chosen != nil || !fallback ? [profile] : [profile, "Default"]) {
            for name in ["Cookies", "Network/Cookies"] {
                let url = root.appendingPathComponent(dir).appendingPathComponent(name)
                if FileManager.default.fileExists(atPath: url.path) { return url }
            }
        }
        return nil
    }

    static func read(db: URL, password: String, site: String?) throws -> [Cookie] {
        let h = try openSnapshot(db)
        defer { sqlite3_close(h) }

        let version = Int(scalar(h, "SELECT value FROM meta WHERE key = 'version'") ?? "0") ?? 0
        let key = deriveKey(password)
        var stmt: OpaquePointer?
        let sql = "SELECT host_key, name, value, encrypted_value, path, expires_utc, is_secure, is_httponly, samesite FROM cookies"
        guard sqlite3_prepare_v2(h, sql, -1, &stmt, nil) == SQLITE_OK else { throw CookieReader.Failure.unreadable(String(cString: sqlite3_errmsg(h))) }
        defer { sqlite3_finalize(stmt) }
        var out: [Cookie] = []
        var encrypted = 0
        var opened = 0
        while sqlite3_step(stmt) == SQLITE_ROW {
            let host = text(stmt, 0)
            guard CookieReader.matches(host, site) else { continue }
            var value = text(stmt, 2)
            if value.isEmpty, let enc = blob(stmt, 3), !enc.isEmpty {
                if enc.starts(with: Data("v10".utf8)) { encrypted += 1 }
                guard let plain = decrypt(enc, key: key) else { continue }
                // Since database version 24 the plaintext starts with SHA-256(host_key); it also tells a
                // wrong key (garbage) from a right one.
                var body = plain[...]
                if version >= 24 {
                    guard plain.count >= 32, plain.prefix(32) == Data(SHA256.hash(data: Data(host.utf8))) else { continue }
                    body = plain.dropFirst(32)
                }
                opened += 1
                value = String(decoding: body, as: UTF8.self)
            }
            let expiresUtc = sqlite3_column_int64(stmt, 5)
            let sameSite: Cookie.SameSite = switch sqlite3_column_int(stmt, 8) {
            case 0: .none
            case 2: .strict
            default: .lax
            }
            out.append(Cookie(
                name: text(stmt, 1), value: value, domain: host, path: text(stmt, 4),
                expires: expiresUtc == 0 ? -1 : Double(expiresUtc) / 1_000_000 - 11_644_473_600,
                httpOnly: sqlite3_column_int(stmt, 7) != 0, secure: sqlite3_column_int(stmt, 6) != 0 || sameSite == .none,
                sameSite: sameSite))
        }
        // Not one value opened: the key isn't this browser's any more.
        if encrypted > 0 && opened == 0 && version >= 24 { throw CookieReader.Failure.wrongKey("") }
        return out
    }

    /// The site's cookie names, times and flags: never a value.
    static func names(db: URL, site: String) throws -> [CookieReader.ProfileCookies.Name] {
        let h = try openSnapshot(db)
        defer { sqlite3_close(h) }
        var stmt: OpaquePointer?
        let sql = "SELECT host_key, name, last_access_utc, expires_utc, has_expires, is_httponly FROM cookies"
        guard sqlite3_prepare_v2(h, sql, -1, &stmt, nil) == SQLITE_OK else { throw CookieReader.Failure.unreadable(String(cString: sqlite3_errmsg(h))) }
        defer { sqlite3_finalize(stmt) }
        var out: [CookieReader.ProfileCookies.Name] = []
        while sqlite3_step(stmt) == SQLITE_ROW {
            guard CookieReader.matches(text(stmt, 0), site) else { continue }
            out.append(.init(name: text(stmt, 1), last: Double(sqlite3_column_int64(stmt, 2)), expires: Double(sqlite3_column_int64(stmt, 3)),
                             persistent: sqlite3_column_int(stmt, 4) != 0, httpOnly: sqlite3_column_int(stmt, 5) != 0))
        }
        return out
    }

    /// The browser keeps its cookie file open and locked while it runs: read it in place as a snapshot
    /// (immutable, read-only), as the server does. Copying it first failed in the app ("you don't have
    /// permission to access “T”", the temporary folder, measured 2026-11-20 on macOS 27).
    static func openSnapshot(_ db: URL) throws -> OpaquePointer {
        var comps = URLComponents()
        comps.scheme = "file"
        comps.path = db.path
        comps.queryItems = [URLQueryItem(name: "immutable", value: "1")]
        var handle: OpaquePointer?
        guard let uri = comps.string,
              sqlite3_open_v2(uri, &handle, SQLITE_OPEN_READONLY | SQLITE_OPEN_URI, nil) == SQLITE_OK, let h = handle else {
            if let handle { sqlite3_close(handle) }
            throw CookieReader.Failure.unreadable("couldn't open the cookie database")
        }
        return h
    }

    static func deriveKey(_ password: String) -> Data {
        var key = Data(count: kCCKeySizeAES128)
        let salt = Array("saltysalt".utf8)
        let pw = Array(password.utf8)
        _ = key.withUnsafeMutableBytes { k in
            CCKeyDerivationPBKDF(CCPBKDFAlgorithm(kCCPBKDF2), pw.map { Int8(bitPattern: $0) }, pw.count, salt, salt.count,
                                 CCPseudoRandomAlgorithm(kCCPRFHmacAlgSHA1), 1003, k.bindMemory(to: UInt8.self).baseAddress, kCCKeySizeAES128)
        }
        return key
    }

    /// "v10" + AES-128-CBC (IV of 16 spaces, PKCS#7).
    static func decrypt(_ enc: Data, key: Data) -> Data? {
        guard enc.count > 3, enc.prefix(3) == Data("v10".utf8) else { return nil }
        return aes(CCOperation(kCCDecrypt), Data(enc.dropFirst(3)), key: key)
    }

    static func encrypt(_ plain: Data, key: Data) -> Data {
        Data("v10".utf8) + (aes(CCOperation(kCCEncrypt), plain, key: key) ?? Data())
    }

    private static func aes(_ op: CCOperation, _ input: Data, key: Data) -> Data? {
        let iv = [UInt8](repeating: 0x20, count: kCCBlockSizeAES128)
        var out = Data(count: input.count + kCCBlockSizeAES128)
        var moved = 0
        let outCount = out.count
        let status = out.withUnsafeMutableBytes { o in
            input.withUnsafeBytes { i in
                key.withUnsafeBytes { k in
                    CCCrypt(op, CCAlgorithm(kCCAlgorithmAES), CCOptions(kCCOptionPKCS7Padding), k.baseAddress, key.count, iv,
                            i.baseAddress, input.count, o.baseAddress, outCount, &moved)
                }
            }
        }
        guard status == kCCSuccess else { return nil }
        return out.prefix(moved)
    }

    private static func scalar(_ h: OpaquePointer, _ sql: String) -> String? {
        var stmt: OpaquePointer?
        guard sqlite3_prepare_v2(h, sql, -1, &stmt, nil) == SQLITE_OK else { return nil }
        defer { sqlite3_finalize(stmt) }
        return sqlite3_step(stmt) == SQLITE_ROW ? text(stmt, 0) : nil
    }

    private static func text(_ stmt: OpaquePointer?, _ i: Int32) -> String {
        sqlite3_column_text(stmt, i).map { String(cString: $0) } ?? ""
    }

    private static func blob(_ stmt: OpaquePointer?, _ i: Int32) -> Data? {
        guard let p = sqlite3_column_blob(stmt, i) else { return nil }
        return Data(bytes: p, count: Int(sqlite3_column_bytes(stmt, i)))
    }
}

/// Safari's Cookies.binarycookies: "cook", big-endian page sizes, then pages of little-endian cookie records.
enum SafariCookies {
    static func parse(_ data: Data) throws -> [Cookie] {
        let bytes = [UInt8](data)
        guard bytes.count >= 8, Array(bytes[0..<4]) == Array("cook".utf8) else { throw CookieReader.Failure.unreadable("not a Safari cookie file") }
        let pages = Int(be32(bytes, 4))
        var offset = 8 + pages * 4
        var out: [Cookie] = []
        for p in 0..<pages {
            let size = Int(be32(bytes, 8 + p * 4))
            guard offset + size <= bytes.count else { throw CookieReader.Failure.unreadable("truncated") }
            out += try page(Array(bytes[offset..<(offset + size)]))
            offset += size
        }
        return out
    }

    private static func page(_ b: [UInt8]) throws -> [Cookie] {
        guard b.count >= 8 else { throw CookieReader.Failure.unreadable("bad page") }
        let count = Int(le32(b, 4))
        return try (0..<count).map { i in
            let start = Int(le32(b, 8 + i * 4))
            guard start + 56 <= b.count else { throw CookieReader.Failure.unreadable("bad cookie") }
            let size = Int(le32(b, start))
            let c = Array(b[start..<min(start + size, b.count)])
            let flags = le32(c, 8)
            let str = { (at: Int) -> String in
                let o = Int(le32(c, at))
                guard o < c.count else { return "" }
                let end = c[o...].firstIndex(of: 0) ?? c.count
                return String(decoding: c[o..<end], as: UTF8.self)
            }
            // Mac absolute time (seconds since 2001).
            let expiry = Double(bitPattern: UInt64(le32(c, 40)) | UInt64(le32(c, 44)) << 32) + 978_307_200
            return Cookie(name: str(20), value: str(28), domain: str(16), path: str(24), expires: expiry,
                          httpOnly: flags & 4 != 0, secure: flags & 1 != 0, sameSite: .lax)
        }
    }

    static func be32(_ b: [UInt8], _ i: Int) -> UInt32 { UInt32(b[i]) << 24 | UInt32(b[i + 1]) << 16 | UInt32(b[i + 2]) << 8 | UInt32(b[i + 3]) }
    static func le32(_ b: [UInt8], _ i: Int) -> UInt32 { UInt32(b[i]) | UInt32(b[i + 1]) << 8 | UInt32(b[i + 2]) << 16 | UInt32(b[i + 3]) << 24 }
}
#endif
