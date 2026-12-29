// What the published iPhone app keeps for the relay's sealed alerts, in the Keychain group it shares
// with its notification service extension: per paired assistant (by aid), the push key its alerts are sealed to,
// and the assistant's public key (the pinned `k` from the QR link or the account) with this device's own did, so the
// extension can check who signed an alert and for whom. Nothing else goes in that group: the device key, passes
// and the server credentials stay in the app's own.
//
// The assistant seals an lm-alert JWS {aid, did, title, body, chatId?, messageId?, browserId?, iat} signed with its identity key. The
// extension opens it with each aid's push key until one does, verifies the signature against that aid's key,
// checks the did is its own and the alert is under 7 days old; anything else shows only the relay's generic text.
import CryptoKit
import Foundation

/// A paired assistant as the extension needs it: its key, the did this device has with it, and its name (shown on
/// its alerts once this device has several assistants; absent on records from before several).
public struct PushAssistant: Codable, Equatable, Sendable {
    public var key: PublicJWK
    public var did: String
    public var name: String?
    public init(key: PublicJWK, did: String, name: String? = nil) {
        self.key = key
        self.did = did
        self.name = name
    }
}

/// Where the push keys and the assistants' keys live: the shared Keychain group, or memory in tests.
public protocol RelayPushStore: AnyObject, Sendable {
    /// The aid's push key, made and kept the first time (when its first grant is made).
    func pushKey(for aid: String) throws -> PushKey
    /// The aid's push key, if one was made.
    func storedPushKey(for aid: String) -> PushKey?
    func remember(_ assistant: PushAssistant, aid: String) throws
    func assistant(_ aid: String) -> PushAssistant?
    /// The aids with a push key.
    func aids() -> [String]
    /// Unpaired or forgotten: its push key and its key go.
    func forget(aid: String)
}

/// The shared Keychain group (`accessGroup`; nil is the app's own, as in a build without the group).
public final class KeychainRelayPushStore: RelayPushStore, @unchecked Sendable {
    let accessGroup: String?
    static let service = "KrewBot.push"
    public init(accessGroup: String?) { self.accessGroup = accessGroup }

    public func pushKey(for aid: String) throws -> PushKey {
        if let key = try storedKey(aid) { return key }
        // The one push key from before keys were per aid: no assistant seals to it any more.
        RelayKeychain.delete(account: "push-key", accessGroup: accessGroup)
        let key = PushKey()
        try RelayKeychain.write(key.privateKey.rawRepresentation, account: "key:\(aid)", accessGroup: accessGroup, service: Self.service)
        return key
    }

    public func storedPushKey(for aid: String) -> PushKey? { try? storedKey(aid) }

    private func storedKey(_ aid: String) throws -> PushKey? {
        guard let raw = try RelayKeychain.read(account: "key:\(aid)", accessGroup: accessGroup, service: Self.service) else { return nil }
        return PushKey(privateKey: try Curve25519.KeyAgreement.PrivateKey(rawRepresentation: raw))
    }

    public func remember(_ assistant: PushAssistant, aid: String) throws {
        let data = try JSONEncoder().encode(assistant)
        if (try? RelayKeychain.read(account: "assistant:\(aid)", accessGroup: accessGroup, service: Self.service)) == data { return }
        try RelayKeychain.write(data, account: "assistant:\(aid)", accessGroup: accessGroup, service: Self.service)
    }

    public func assistant(_ aid: String) -> PushAssistant? {
        guard let data = try? RelayKeychain.read(account: "assistant:\(aid)", accessGroup: accessGroup, service: Self.service) else { return nil }
        return try? JSONDecoder().decode(PushAssistant.self, from: data)
    }

    public func aids() -> [String] {
        RelayKeychain.accounts(accessGroup: accessGroup, service: Self.service).compactMap { a in
            a.hasPrefix("key:") ? String(a.dropFirst(4)) : nil
        }
    }

    public func forget(aid: String) {
        RelayKeychain.delete(account: "key:\(aid)", accessGroup: accessGroup, service: Self.service)
        RelayKeychain.delete(account: "assistant:\(aid)", accessGroup: accessGroup, service: Self.service)
    }
}

/// Tests: in memory.
final class MemoryRelayPushStore: RelayPushStore, @unchecked Sendable {
    private let lock = NSLock()
    private var keys: [String: PushKey] = [:]
    private var assistants: [String: PushAssistant] = [:]

    func pushKey(for aid: String) throws -> PushKey {
        lock.withLock {
            if let k = keys[aid] { return k }
            let k = PushKey()
            keys[aid] = k
            return k
        }
    }
    func storedPushKey(for aid: String) -> PushKey? { lock.withLock { keys[aid] } }
    /// Tests: a given key (a fixture's).
    func set(_ key: PushKey, for aid: String) { lock.withLock { keys[aid] = key } }
    func remember(_ assistant: PushAssistant, aid: String) throws { lock.withLock { assistants[aid] = assistant } }
    func assistant(_ aid: String) -> PushAssistant? { lock.withLock { assistants[aid] } }
    func aids() -> [String] { lock.withLock { Array(keys.keys) } }
    func forget(aid: String) {
        lock.withLock {
            keys[aid] = nil
            assistants[aid] = nil
        }
    }
}

/// The `userInfo` keys a notification carries for a tap, shared by the extension and the apps.
public enum NotificationKeys {
    /// Which assistant it's from (its aid, or server id for the app's own notifications): a tap switches to it first.
    public static let assistant = "assistant"
}

/// The relay's sealed alerts, opened and checked.
public enum SignedAlert {
    /// How old an alert may be.
    public static let maxAge: Double = 7 * 86400

    /// The alert in `sealed`, or nil when no push key opens it, or it isn't signed by that aid's assistant for
    /// this device within the last 7 days (the phone then shows the relay's own text).
    public static func open(_ sealed: String, store: RelayPushStore, now: Double = Date().timeIntervalSince1970) -> SealedPush? {
        for aid in store.aids() {
            guard let key = store.storedPushKey(for: aid), let plain = try? key.openData(sealed) else { continue }
            // Opened with this aid's key: it's this aid's alert or nothing (another key won't open it too).
            return verify(String(decoding: plain, as: UTF8.self), aid: aid, store: store, now: now)
        }
        return nil
    }

    /// The notification service extension's content for a push's `userInfo` (design §16): the real title and body
    /// when `sealed` opens and checks, with the alert's `chatId` and `browserId` added to the userInfo so a tap
    /// opens them (NotificationRouter), and its aid as `assistant` so the tap first switches to that assistant;
    /// `sealed` itself is never kept. With several assistants, `subtitle` names the one it's from; `thread` groups
    /// each assistant's alerts. Nil title/body: show the relay's fixed text.
    public static func content(_ userInfo: [AnyHashable: Any], store: RelayPushStore, now: Double = Date().timeIntervalSince1970)
        -> (title: String?, body: String?, subtitle: String?, thread: String?, userInfo: [AnyHashable: Any]) {
        var info = untrusted(userInfo)
        guard let sealed = userInfo["sealed"] as? String, let alert = open(sealed, store: store, now: now) else { return (nil, nil, nil, nil, info) }
        if let chatId = alert.chatId { info["chatId"] = chatId }
        if let messageId = alert.messageId { info["messageId"] = messageId }
        if let browserId = alert.browserId { info["browserId"] = browserId }
        if let friendId = alert.friendId { info["friendId"] = friendId }
        let aid = alert.aid ?? ""
        info[NotificationKeys.assistant] = aid
        let subtitle = store.aids().count > 1 ? store.assistant(aid)?.name : nil
        return (alert.title, alert.body, subtitle, aid, info)
    }

    /// A push's userInfo without what the relay could set to choose a tap's action (the relay isn't trusted): only
    /// the signed alert says what a tap does.
    public static func untrusted(_ userInfo: [AnyHashable: Any]) -> [AnyHashable: Any] {
        var info = userInfo
        for key in ["sealed", "chatId", "messageId", "browserId", "friendId", "unsent", NotificationKeys.assistant] { info.removeValue(forKey: key) }
        return info
    }

    /// The lm-alert JWS checked against the aid's stored key and this device's did.
    static func verify(_ jws: String, aid: String, store: RelayPushStore, now: Double) -> SealedPush? {
        guard let assistant = store.assistant(aid),
              let v = try? Signed.verify(.alert, jws, now: now, id: aid, key: assistant.key, maxAge: maxAge),
              v.claims["aid"]?.stringValue == aid, v.claims["did"]?.stringValue == assistant.did,
              let title = v.claims["title"]?.stringValue, let body = v.claims["body"]?.stringValue
        else { return nil }
        return SealedPush(title: title, body: body, chatId: v.claims["chatId"]?.stringValue, messageId: v.claims["messageId"]?.stringValue,
                          browserId: v.claims["browserId"]?.stringValue, friendId: v.claims["friendId"]?.stringValue, aid: aid)
    }
}
