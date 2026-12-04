// The offline app lock (decision of 2026-11-12, "offline check, synced"): each device keeps its own slow,
// salted hash of the passcode in the Keychain (this device only), made whenever the passcode is checked by the
// server or changed from this device, so the app unlocks while the assistant sleeps or the phone is offline.
// The copy remembers the server's passcode `version`; a copy for another version is stale and is dropped as soon
// as the device learns of it. Critical actions still go to the server. Wrong tries against the copy wait
// (after 5: 30 s, doubling, up to an hour), so the copy can't be guessed through the keypad.
import CommonCrypto
import Foundation
import Security

/// This device's copy of the passcode: PBKDF2-HMAC-SHA256.
public struct OfflinePasscode: Codable, Equatable, Sendable {
    var salt: Data
    var hash: Data
    var iterations: Int
    /// The server's passcode version it was made for (nil: a server from before versions).
    var version: Int?
    /// Wrong tries against it in a row, and when the next try is allowed.
    var failures = 0
    var retryAt: Date?
    /// Wrong tries against it in all (a right one doesn't reset this): past `maxTries` the copy goes and only the
    /// server checks the passcode (S5).
    var totalFailures: Int?
    /// The latest time this copy has seen: its waits count from max(now, this), so turning the clock back
    /// doesn't shorten them (S5).
    var lastSeen: Date?
    /// The device's uptime (counting sleep) at `lastSeen`: time passes from `lastSeen` by uptime, so a clock that
    /// was ahead and is put right doesn't freeze a wait. After a restart (uptime went back) only `lastSeen` counts.
    var seenUptime: TimeInterval?

    /// At least this many rounds, more if the device does that in under ~0.3 s.
    static let minIterations = 600_000
    static let freeTries = 5
    /// Wrong tries in all before the copy is dropped (S5).
    static let maxTries = 20

    /// Makes a copy of `code` (slow: run it off the main actor).
    static func make(_ code: String, version: Int?, iterations: Int? = nil) -> OfflinePasscode {
        var salt = Data(count: 16)
        _ = salt.withUnsafeMutableBytes { SecRandomCopyBytes(kSecRandomDefault, 16, $0.baseAddress!) }
        let rounds = iterations ?? max(minIterations, calibrated())
        return OfflinePasscode(salt: salt, hash: derive(code, salt: salt, iterations: rounds), iterations: rounds, version: version)
    }

    /// Whether `code` is the passcode (slow).
    func matches(_ code: String) -> Bool {
        let other = Self.derive(code, salt: salt, iterations: iterations)
        guard other.count == hash.count else { return false }
        return zip(other, hash).reduce(0) { $0 | ($1.0 ^ $1.1) } == 0 // constant time
    }

    /// How many rounds take about 0.3 s here.
    static func calibrated() -> Int {
        Int(CCCalibratePBKDF(CCPBKDFAlgorithm(kCCPBKDF2), 4, 16, CCPseudoRandomAlgorithm(kCCPRFHmacAlgSHA256), 32, 300))
    }

    static func derive(_ code: String, salt: Data, iterations: Int) -> Data {
        let password = Array(code.utf8).map { Int8(bitPattern: $0) }
        var out = Data(count: 32)
        _ = out.withUnsafeMutableBytes { o in
            salt.withUnsafeBytes { s in
                CCKeyDerivationPBKDF(CCPBKDFAlgorithm(kCCPBKDF2), password, password.count,
                                     s.bindMemory(to: UInt8.self).baseAddress, salt.count,
                                     CCPseudoRandomAlgorithm(kCCPRFHmacAlgSHA256), UInt32(iterations),
                                     o.bindMemory(to: UInt8.self).baseAddress, 32)
            }
        }
        return out
    }

    /// The time to count from: the clock, but never before a time this copy has already seen plus the uptime
    /// since (S5). Uptime only ever undercounts across a restart, so it never shortens a wait.
    mutating func monotonic(_ now: Date, uptime: TimeInterval) -> Date {
        var seen = lastSeen
        if let s = seen, let u = seenUptime, uptime >= u { seen = s.addingTimeInterval(uptime - u) }
        let t = max(now, seen ?? now)
        lastSeen = t
        seenUptime = uptime
        return t
    }

    /// When the next try is allowed, if it has to wait; counted on the monotonic time.
    mutating func waitUntil(now: Date, uptime: TimeInterval) -> Date? {
        let t = monotonic(now, uptime: uptime)
        guard let retryAt, retryAt > t else { return nil }
        return retryAt
    }

    /// After a wrong try: from the 5th in a row, a wait of 30 s, doubling, up to an hour.
    mutating func missed(now: Date, uptime: TimeInterval) {
        let t = monotonic(now, uptime: uptime)
        failures += 1
        totalFailures = (totalFailures ?? 0) + 1
        guard failures >= Self.freeTries else { return }
        let wait = min(30 * pow(2, Double(failures - Self.freeTries)), 3600)
        retryAt = t.addingTimeInterval(wait)
    }

    /// The device's uptime, counting sleep (it starts again from 0 at a restart).
    static func uptime() -> TimeInterval { TimeInterval(clock_gettime_nsec_np(CLOCK_MONOTONIC)) / 1e9 }

    /// Too many wrong tries in all: the copy is no good any more.
    var exhausted: Bool { (totalFailures ?? 0) >= Self.maxTries }
}

/// Where a device keeps its copies, one per server.
public protocol OfflinePasscodeStore: AnyObject {
    func load(_ serverId: String) -> OfflinePasscode?
    func save(_ copy: OfflinePasscode, serverId: String)
    func delete(_ serverId: String)
}

/// The Keychain, this device only (never synced or backed up), readable while the device is unlocked.
public final class KeychainPasscodeStore: OfflinePasscodeStore {
    private static let service = "KrewBot.passcode"
    public init() {}

    private func query(_ serverId: String) -> [String: Any] {
        DataProtectionKeychain.scoped([kSecClass as String: kSecClassGenericPassword, kSecAttrService as String: Self.service,
                                       kSecAttrAccount as String: serverId])
    }

    public func load(_ serverId: String) -> OfflinePasscode? {
        var q = query(serverId)
        q[kSecReturnData as String] = true
        q[kSecMatchLimit as String] = kSecMatchLimitOne
        var out: AnyObject?
        guard SecItemCopyMatching(q as CFDictionary, &out) == errSecSuccess, let data = out as? Data else { return nil }
        return try? JSONDecoder().decode(OfflinePasscode.self, from: data)
    }

    public func save(_ copy: OfflinePasscode, serverId: String) {
        guard let data = try? JSONEncoder().encode(copy) else { return }
        delete(serverId)
        var attrs = query(serverId)
        attrs[kSecValueData as String] = data
        attrs[kSecAttrAccessible as String] = kSecAttrAccessibleWhenUnlockedThisDeviceOnly
        SecItemAdd(attrs as CFDictionary, nil)
    }

    public func delete(_ serverId: String) {
        SecItemDelete(query(serverId) as CFDictionary)
    }
}

/// Tests: in memory.
final class MemoryPasscodeStore: OfflinePasscodeStore {
    var copies: [String: OfflinePasscode] = [:]
    func load(_ serverId: String) -> OfflinePasscode? { copies[serverId] }
    func save(_ copy: OfflinePasscode, serverId: String) { copies[serverId] = copy }
    func delete(_ serverId: String) { copies[serverId] = nil }
}

/// Too many wrong tries against this device's copy: wait until `retryAt`.
public struct OfflinePasscodeWait: Error, LocalizedError, Equatable {
    public let retryAt: Date
    /// The time the wait is counted from (the copy's monotonic time, S5).
    public var now: Date = Date()
    public init(retryAt: Date, now: Date = Date()) {
        self.retryAt = retryAt
        self.now = now
    }
    public static func == (a: Self, b: Self) -> Bool { a.retryAt == b.retryAt }
    public var errorDescription: String? {
        let s = max(1, Int(retryAt.timeIntervalSince(now).rounded(.up)))
        return s < 90 ? "Too many wrong tries: try again in \(s) seconds" : "Too many wrong tries: try again in \((s + 59) / 60) minutes"
    }
}

/// Unlocking waited 15 s for the server to check the passcode (U7).
public struct UnlockTimedOut: Error, LocalizedError, Equatable {
    public let name: String
    public var errorDescription: String? { "Couldn't reach \(name) to check your passcode. Try again in a moment." }
}

/// Too many wrong tries against this device's copy in all (S5): it's gone, and the server has to check the passcode.
public struct OfflinePasscodeNeedsServer: Error, LocalizedError, Equatable {
    public var errorDescription: String? {
        "Too many wrong tries. Connect to your assistant to unlock with your passcode."
    }
}

/// A passcode is being checked already: one try at a time.
public struct PasscodeBusy: Error, LocalizedError, Equatable {
    public var errorDescription: String? { "Checking your passcode…" }
}

/// A wrong passcode, checked on this device.
public struct OfflinePasscodeWrong: Error, LocalizedError, Equatable {
    public let triesLeft: Int
    public var errorDescription: String? {
        triesLeft > 0 ? "Wrong passcode (\(triesLeft) \(triesLeft == 1 ? "try" : "tries") before a wait)" : "Wrong passcode"
    }
}

extension Session {
    /// Unlocking the app (Face ID / Touch ID is checked by the app): against this device's copy when it has an
    /// up-to-date one, so it works while the assistant sleeps or the device is offline; otherwise with the
    /// server, waiting for the connection (`checkingPasscodeOnline` meanwhile) rather than failing.
    public func unlock(with code: String, within: TimeInterval = Session.unlockOnlineTimeout) async throws {
        // One try at a time: guesses typed while one is checked would all read the same counters (audit #26).
        guard !checkingPasscode else { throw PasscodeBusy() }
        checkingPasscode = true
        defer { checkingPasscode = false }
        let serverId = credentials.serverId
        var copy = offlinePasscodes.load(serverId)
        // Connected, the server's version is known for sure: a copy for another one is stale.
        if let c = copy, state == .connected, !copyIsCurrent(c) {
            offlinePasscodes.delete(serverId)
            copy = nil
        }
        if var c = copy {
            if let at = c.waitUntil(now: clock(), uptime: uptime()) {
                offlinePasscodes.save(c, serverId: serverId)
                throw OfflinePasscodeWait(retryAt: at, now: c.lastSeen ?? clock())
            }
            // Counted as a wrong try before it's checked, undone only on a match: a try cut short still counts.
            let total = c.totalFailures
            c.missed(now: clock(), uptime: uptime())
            offlinePasscodes.save(c, serverId: serverId)
            let ok = await Task.detached { [c] in c.matches(code) }.value
            guard ok else {
                if c.exhausted {
                    // 20 wrong tries in all: only the server checks it from now on (S5).
                    offlinePasscodes.delete(serverId)
                    throw OfflinePasscodeNeedsServer()
                }
                if let at = c.retryAt { throw OfflinePasscodeWait(retryAt: at, now: c.lastSeen ?? clock()) }
                throw OfflinePasscodeWrong(triesLeft: OfflinePasscode.freeTries - c.failures)
            }
            c.failures = 0
            c.retryAt = nil
            c.totalFailures = total
            offlinePasscodes.save(c, serverId: serverId) // keeps lastSeen, and the total
            return
        }
        checkingPasscodeOnline = true
        defer { checkingPasscodeOnline = false }
        let c = try await connectedNow(within: within,
                                       timedOut: UnlockTimedOut(name: info?.assistantName ?? credentials.name))
        try await c.verifyPasscode(code)
        keepOfflinePasscode(code)
    }

    /// How long unlocking waits for the connection to check the passcode with the server (U7).
    public nonisolated static let unlockOnlineTimeout: TimeInterval = 15

    /// The passcode was checked by the server (or set from here): keep (or refresh) this device's copy.
    func keepOfflinePasscode(_ code: String?) {
        guard let code, info?.passcode?.set == true else { return }
        let (serverId, version, rounds, store) = (credentials.serverId, info?.passcode?.version, offlinePasscodeIterations, offlinePasscodes)
        Task {
            let copy = await Task.detached { OfflinePasscode.make(code, version: version, iterations: rounds) }.value
            // The passcode changed again meanwhile: this copy is already stale.
            guard self.info?.passcode?.set == true, self.info?.passcode?.version == version else { return }
            store.save(copy, serverId: serverId)
        }
    }

    /// The server's info says the passcode is off, or at another version: the copy goes.
    func passcodeInfoChanged() {
        guard let p = info?.passcode, let copy = offlinePasscodes.load(credentials.serverId) else { return }
        if !p.set || !copyIsCurrent(copy) { offlinePasscodes.delete(credentials.serverId) }
    }

    private func copyIsCurrent(_ copy: OfflinePasscode) -> Bool {
        guard let p = info?.passcode else { return true }
        return p.set && copy.version == p.version
    }

    /// Unpairing: this device's copy of the passcode goes too.
    public func forgetOfflinePasscode() {
        offlinePasscodes.delete(credentials.serverId)
    }

    /// Whether this device can unlock without the server (tests and the lock screen's wording).
    public var hasOfflinePasscode: Bool { offlinePasscodes.load(credentials.serverId) != nil }
}
