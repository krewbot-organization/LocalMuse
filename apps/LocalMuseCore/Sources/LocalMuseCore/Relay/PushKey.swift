// Push through the relay for the published app (design §16, the relay's protocol). The device
// keeps an X25519 push key and signs an lm-pushgrant (its APNs token, environment and push key) with its
// device key; the assistant seals each alert to the push key with HPKE and the relay hands the sealed bytes to
// APNs. The notification service extension opens them here. Same suite and info as the server
// (server/src/push/hpke.ts); protocol/fixtures/push/hpke.json checks they agree.
import CryptoKit
import Foundation

/// An X25519 key for push, one per pairing (per aid), kept in the Keychain group the app shares with
/// its notification service extension (this device only, readable after first unlock, so the extension can open
/// alerts on a locked phone). RelayPushKeys keeps them.
public struct PushKey: Sendable {
    public let privateKey: Curve25519.KeyAgreement.PrivateKey

    public init(privateKey: Curve25519.KeyAgreement.PrivateKey = .init()) { self.privateKey = privateKey }

    /// The public key as the grant carries it: base64url of its 32 bytes.
    public var publicKeyBase64URL: String { privateKey.publicKey.rawRepresentation.base64URL }

    /// The Keychain access group the app shares with its notification service extension, from the bundle's
    /// Info.plist (`LocalMusePushKeychainGroup`, set in Release builds only); nil when there's none.
    public static func sharedAccessGroup(in bundle: Bundle = .main) -> String? {
        guard let g = bundle.object(forInfoDictionaryKey: "LocalMusePushKeychainGroup") as? String,
              !g.isEmpty, !g.contains("$("), !g.hasPrefix(".")
        else { return nil }
        return g
    }

    /// The sealed bytes opened: base64url(enc ‖ ciphertext), HPKE base mode, info PushKey.info, no aad.
    public func openData(_ sealed: String) throws -> Data {
        guard let bytes = Data(base64URL: sealed), bytes.count > 32 + 16 else { throw PushError.malformed }
        var recipient = try HPKE.Recipient(privateKey: privateKey, ciphersuite: Self.suite, info: Data(Self.info.utf8),
                                           encapsulatedKey: bytes.prefix(32))
        return try recipient.open(bytes.dropFirst(32), authenticating: Data())
    }

    /// DHKEM(X25519, HKDF-SHA256), HKDF-SHA256, AES-128-GCM (RFC 9180 test vectors A.1's suite).
    public static let suite = HPKE.Ciphersuite(kem: .Curve25519_HKDF_SHA256, kdf: .HKDF_SHA256, aead: .AES_GCM_128)
    public static let info = "localmuse push v1"
}

public enum PushError: Error, Equatable, Sendable { case malformed }

/// A push's alert, once opened and checked (SignedAlert): the notification's text and the chat a tap opens.
public struct SealedPush: Decodable, Equatable, Sendable {
    public var title: String
    public var body: String
    public var chatId: String?
    /// The message it's about: opening it is reported back (messages.tapped).
    public var messageId: String?
    /// A "needs you in the browser" alert: tapping opens this browser, the user in control.
    public var browserId: String?
    /// A new friend: tapping opens what to share with them.
    public var friendId: String?
    /// The assistant that signed it (the aid whose push key opened it); nil until checked.
    public var aid: String?

    public init(title: String, body: String, chatId: String? = nil, messageId: String? = nil, browserId: String? = nil, friendId: String? = nil, aid: String? = nil) {
        self.title = title
        self.body = body
        self.chatId = chatId
        self.messageId = messageId
        self.browserId = browserId
        self.friendId = friendId
        self.aid = aid
    }
}

/// The lm-pushgrant (the relay's protocol): signed with the device key, sent to the assistant in
/// devices.setPushToken alongside the token, and again whenever the token, the push key or the pass changes
/// (it runs out with the pass: `expires`).
public enum PushGrant {
    /// The published iPhone app's bundle ID: the relay pushes to this topic only (server: PUBLISHED_TOPIC).
    public static let publishedTopic = "com.krewbot.ios"

    public static func make(identity: DeviceIdentity, aid: String, apnsToken: String, environment: PushTokenParams.Environment,
                            pushKey: PushKey, expires: Double, now: Date = Date(), activity: Bool = false) throws -> String {
        var claims: Claims = [
            "did": .string(identity.did),
            "aid": .string(aid),
            "apnsToken": .string(apnsToken),
            "env": .string(environment.rawValue),
            "pushKey": .string(pushKey.publicKeyBase64URL),
            "iat": .number(now.timeIntervalSince1970.rounded(.down)),
            // The relay refuses a grant without exp, or past it: the pass's own expiry.
            "exp": .number(expires.rounded(.down)),
        ]
        if activity { claims["activity"] = .bool(true) }
        return try Signed.sign(.pushGrant, claims, with: identity.signer)
    }
}
