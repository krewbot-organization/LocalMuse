// This device's relay key (the relay's keys and IDs): a P-256 key in the Secure Enclave where there is one,
// its ID (did) the hash of its public key. The Keychain keeps the Enclave's handle to it (useless on any other
// device); simulators and tests use a software key.
import CryptoKit
import Foundation
import Security

public struct DeviceIdentity: Sendable {
    public let signer: RelaySigner
    public let did: String

    public init(signer: RelaySigner) throws {
        self.signer = signer
        did = try signer.publicJWK.keyId()
    }

    /// A throwaway software identity (tests).
    public static func ephemeral() throws -> DeviceIdentity { try DeviceIdentity(signer: SoftwareSigner()) }

    /// This device's identity: loaded from the Keychain, or made (in the Secure Enclave if there is one) and kept.
    public static func load() throws -> DeviceIdentity {
        // The connection's read: never stalled by a Keychain prompt (10 s, then it throws and the connection retries).
        if let stored = try RelayKeychain.read(account: keyAccount, timeout: 10) {
            if let se = try? SecureEnclave.P256.Signing.PrivateKey(dataRepresentation: stored) {
                return try DeviceIdentity(signer: EnclaveSigner(key: se))
            }
            if let sw = try? P256.Signing.PrivateKey(rawRepresentation: stored) {
                return try DeviceIdentity(signer: SoftwareSigner(sw))
            }
        }
        if SecureEnclave.isAvailable {
            let key = try SecureEnclave.P256.Signing.PrivateKey()
            try RelayKeychain.write(key.dataRepresentation, account: keyAccount)
            return try DeviceIdentity(signer: EnclaveSigner(key: key))
        }
        let key = P256.Signing.PrivateKey()
        try RelayKeychain.write(key.rawRepresentation, account: keyAccount)
        return try DeviceIdentity(signer: SoftwareSigner(key))
    }

    static let keyAccount = "device-key"

    /// An lm-proof that this device holds its key, for `aid` and `nonce` (claims {did, aid, nonce, iat}): the
    /// relay's challenge, and the key a device gives the server (relay.enroll, POST /pair).
    public func proof(aid: String, nonce: String, now: Double = Date().timeIntervalSince1970) throws -> String {
        try Signed.sign(.proof, ["did": .string(did), "aid": .string(aid), "nonce": .string(nonce), "iat": .number(now.rounded(.down))],
                        with: signer)
    }
}

/// The nonces of the proofs a device gives the server with its key.
public enum KeyProofNonce {
    /// relay.enroll: "enroll:" and the calling device's ID.
    public static func enroll(deviceId: String) -> String { "enroll:" + deviceId }
    /// POST /pair: "pair:" and the hex SHA-256 of the pairing code.
    public static func pair(code: String) -> String {
        "pair:" + SHA256.hash(data: Data(code.utf8)).map { String(format: "%02x", $0) }.joined()
    }
}

struct EnclaveSigner: RelaySigner {
    let key: SecureEnclave.P256.Signing.PrivateKey
    var publicJWK: PublicJWK { PublicJWK(key.publicKey) }
    func sign(_ data: Data) throws -> Data { try key.signature(for: data).rawRepresentation }
}

/// A Keychain call that gave no answer in time (macOS was showing a prompt).
struct KeychainTimeout: Error {}

/// Runs a blocking Keychain call with a deadline. On time out the call is left to finish on its own thread.
final class KeychainWaitBox<T>: @unchecked Sendable { var value: T? }

enum KeychainWait {
    static func run<T>(_ seconds: TimeInterval, _ body: @escaping () -> T) throws -> T {
        let box = KeychainWaitBox<T>()
        let done = DispatchSemaphore(value: 0)
        DispatchQueue.global(qos: .userInitiated).async {
            box.value = body()
            done.signal()
        }
        guard done.wait(timeout: .now() + seconds) == .success, let value = box.value else { throw KeychainTimeout() }
        return value
    }
}

/// Relay items in a ThisDeviceOnly Keychain service of their own: never synced or backed up.
enum RelayKeychain {
    /// A test process gets its own: reading the installed app's items from an unsigned test binary asks macOS for
    /// access in a prompt nobody sees, and the read waits on it forever.
    static let service = "KrewBot.relay" + (NSClassFromString("XCTestCase") == nil ? "" : ".tests")

    /// The item, or nil when there's none. Any other failure (a denied prompt, a locked keychain) throws: the
    /// caller mustn't take it for "no key yet" and replace the device's key, which would void every pass.
    /// `accessGroup`: a Keychain access group shared with an app extension (the push key, PushKey.swift); nil is
    /// the app's own.
    static func read(account: String, accessGroup: String? = nil, service: String = service, timeout: TimeInterval? = nil) throws -> Data? {
        var out: AnyObject?
        var query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: account,
            kSecReturnData as String: true,
            kSecMatchLimit as String: kSecMatchLimitOne,
        ]
        if let accessGroup { query[kSecAttrAccessGroup as String] = accessGroup }
        // `timeout`: for the connection's reads only. While macOS shows a Keychain prompt (a browser's key), reads of the
        // same Keychain wait behind it, and the connection to the assistant stalled with them (2026-12-20). A read past
        // `timeout` throws: its callers retry, never take it for "no item".
        let call = { () -> (OSStatus, AnyObject?) in
            var item: AnyObject?
            let status = SecItemCopyMatching(query as CFDictionary, &item)
            return (status, item)
        }
        let found = try timeout.map { try KeychainWait.run($0, call) } ?? call()
        let status = found.0
        out = found.1
        if status == errSecItemNotFound { return nil }
        guard status == errSecSuccess else { throw NSError(domain: NSOSStatusErrorDomain, code: Int(status)) }
        return out as? Data
    }

    static func write(_ data: Data, account: String, accessGroup: String? = nil, service: String = service,
                      accessible: CFString = kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly) throws {
        delete(account: account, accessGroup: accessGroup, service: service)
        var attrs: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: account,
            kSecValueData as String: data,
            kSecAttrAccessible as String: accessible,
        ]
        if let accessGroup { attrs[kSecAttrAccessGroup as String] = accessGroup }
        let status = SecItemAdd(attrs as CFDictionary, nil)
        guard status == errSecSuccess else { throw NSError(domain: NSOSStatusErrorDomain, code: Int(status)) }
    }

    static func delete(account: String, accessGroup: String? = nil, service: String = service) {
        var query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: account,
        ]
        if let accessGroup { query[kSecAttrAccessGroup as String] = accessGroup }
        SecItemDelete(query as CFDictionary)
    }

    /// The accounts of every item in `service` (and `accessGroup`, if given).
    static func accounts(accessGroup: String? = nil, service: String = service) -> [String] {
        var out: AnyObject?
        var query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecReturnAttributes as String: true,
            kSecMatchLimit as String: kSecMatchLimitAll,
        ]
        if let accessGroup { query[kSecAttrAccessGroup as String] = accessGroup }
        guard SecItemCopyMatching(query as CFDictionary, &out) == errSecSuccess,
              let items = out as? [[String: Any]] else { return [] }
        return items.compactMap { $0[kSecAttrAccount as String] as? String }
    }
}

/// What a device keeps about an assistant it reaches through the relay: where, the pinned key, and its pass.
public struct RelayCredentials: Codable, Equatable, Sendable {
    public var relayURL: URL
    public var aid: String
    public var assistantKey: PublicJWK
    public var pass: String
    public var deviceId: String
    /// A hosted assistant's gateway, from the account's status or its link's `g` (design §4: vouchers past the monthly limit).
    public var gatewayURL: URL?

    public init(relayURL: URL, aid: String, assistantKey: PublicJWK, pass: String, deviceId: String, gatewayURL: URL? = nil) {
        self.relayURL = relayURL
        self.aid = aid
        self.assistantKey = assistantKey
        self.pass = pass
        self.deviceId = deviceId
        self.gatewayURL = gatewayURL
    }

    public static func load(aid: String) -> RelayCredentials? {
        guard let data = try? RelayKeychain.read(account: "assistant:\(aid)") else { return nil }
        return try? JSONDecoder().decode(RelayCredentials.self, from: data)
    }

    public func save() throws {
        try RelayKeychain.write(JSONEncoder().encode(self), account: "assistant:\(aid)")
    }

    public static func delete(aid: String) { RelayKeychain.delete(account: "assistant:\(aid)") }

    /// When the pass runs out: the `exp` in its claims (read, not checked: it's this device's own copy). nil when
    /// it has none or isn't a JWS.
    public var passExpiry: Double? {
        let parts = pass.split(separator: ".", omittingEmptySubsequences: false)
        guard parts.count == 3, let payload = Data(base64URL: String(parts[1])),
              let claims = try? JSONDecoder().decode(Claims.self, from: payload), case .number(let exp)? = claims["exp"]
        else { return nil }
        return exp
    }

    /// How long before it runs out a pass is renewed.
    public static let renewWithin: Double = 7 * 86400

    /// The pass runs out within `renewWithin` (or has, or its expiry can't be read): renew it (relay.enroll).
    public func passNeedsRenewal(now: Double = Date().timeIntervalSince1970) -> Bool {
        guard let exp = passExpiry else { return true }
        return exp - now < Self.renewWithin
    }

    /// The pass has run out. Within `passGrace` the relay still lets it connect, only to renew it.
    public func passExpired(now: Double = Date().timeIntervalSince1970) -> Bool {
        guard let exp = passExpiry else { return false }
        return exp <= now
    }

    /// How long after it runs out a pass still connects to renew itself (the relay's and server's grace).
    public static let passGrace: Double = 180 * 86400

    /// The pass ran out more than `passGrace` ago: the relay refuses it (`expired`) and nothing renews it but
    /// a direct route (relay.enroll), or pairing again.
    public func passPastGrace(now: Double = Date().timeIntervalSince1970) -> Bool {
        guard let exp = passExpiry else { return false }
        return exp <= now - Self.passGrace
    }
}
