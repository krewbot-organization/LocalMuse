// Signed objects (localmuse-relay PROTOCOL.md "Signed objects"): compact JWS, ES256 only, `typ` names the kind,
// the signer's public key in the header as a JWK, a key's ID = base64url(SHA-256(SPKI)). Same rules as the
// server and relay (server/src/relay/signed.ts); protocol/fixtures/relay/signed.json checks all three agree.
import CryptoKit
import Foundation

public enum SignedKind: String, Sendable {
    case ticket = "lm-ticket", intro = "lm-intro", pass = "lm-pass", proof = "lm-proof", hello = "lm-hello", dtls = "lm-dtls"
    case pushGrant = "lm-pushgrant"
    /// A push's alert, sealed to the device's push key (contract C3).
    case alert = "lm-alert"
    /// The relay's attestation of a device (PROTOCOL.md "Device attestation"); the app only keeps and sends it.
    case attest = "lm-attest"
    /// A gateway's voucher for a hosted customer's device past the monthly limit.
    case gwVoucher = "lm-gwvoucher"
    /// The KrewBot account (the cloud's apple-sign-in-spec.md): a join the relay sees (§5.1), an approval link (§4) and
    /// an account log entry (§7), each signed by this device's key.
    case join = "lm-join", approve = "lm-approve", acctlog = "lm-acctlog"
    /// D239: the device key's proof over the Apple token it signs in or deletes the account with.
    case devproof = "lm-devproof"
}

public enum SignedError: Error, Equatable, Sendable {
    case badSignature, wrongKind, wrongKey, expired, badClaims

    /// The relay's and server's name for it.
    public var code: String {
        switch self {
        case .badSignature: "bad_signature"
        case .wrongKind: "wrong_kind"
        case .wrongKey: "wrong_key"
        case .expired: "expired"
        case .badClaims: "bad_claims"
        }
    }
}

public typealias Claims = [String: JSONValue]

/// A P-256 public key as a JWK (public part only).
public struct PublicJWK: Codable, Hashable, Sendable {
    public var kty: String
    public var crv: String
    public var x: String
    public var y: String

    public init(kty: String = "EC", crv: String = "P-256", x: String, y: String) {
        self.kty = kty
        self.crv = crv
        self.x = x
        self.y = y
    }

    public init(_ key: P256.Signing.PublicKey) {
        let raw = key.rawRepresentation // X || Y
        self.init(x: raw.prefix(32).base64URL, y: raw.suffix(32).base64URL)
    }

    public func publicKey() throws -> P256.Signing.PublicKey {
        guard kty == "EC", crv == "P-256", let x = Data(base64URL: x), let y = Data(base64URL: y), x.count == 32, y.count == 32
        else { throw SignedError.badSignature }
        do { return try P256.Signing.PublicKey(rawRepresentation: x + y) } catch { throw SignedError.badSignature }
    }

    /// base64url(SHA-256(SPKI)): the key's ID (aid, did).
    public func keyId() throws -> String {
        Data(SHA256.hash(data: try publicKey().derRepresentation)).base64URL
    }
}

/// Something that signs with a P-256 key: the device key (Secure Enclave), or a software key in tests.
public protocol RelaySigner: Sendable {
    var publicJWK: PublicJWK { get }
    /// An ES256 signature, raw r || s.
    func sign(_ data: Data) throws -> Data
}

public struct SoftwareSigner: RelaySigner {
    let key: P256.Signing.PrivateKey
    public init(_ key: P256.Signing.PrivateKey = .init()) { self.key = key }
    public var publicJWK: PublicJWK { PublicJWK(key.publicKey) }
    public func sign(_ data: Data) throws -> Data { try key.signature(for: data).rawRepresentation }
}

public struct Verified: Sendable {
    public var claims: Claims
    /// The ID of the key that signed it.
    public var keyId: String
    public var publicJWK: PublicJWK
}

public enum Signed {
    /// How far in the future an iat may be (clock skew).
    static let skewSeconds: Double = 60
    static let maxLength = 8192

    private struct Header: Codable {
        var alg: String
        var typ: String?
        var jwk: Key?
        struct Key: Codable {
            var kty: String?
            var crv: String?
            var x: String?
            var y: String?
            var d: String?
        }
    }

    public static func sign(_ kind: SignedKind, _ claims: Claims, with signer: RelaySigner) throws -> String {
        let jwk = signer.publicJWK
        let header = Header(alg: "ES256", typ: kind.rawValue, jwk: .init(kty: jwk.kty, crv: jwk.crv, x: jwk.x, y: jwk.y))
        let encoder = JSONEncoder()
        encoder.outputFormatting = .sortedKeys
        let input = try encoder.encode(header).base64URL + "." + encoder.encode(claims).base64URL
        return input + "." + (try signer.sign(Data(input.utf8))).base64URL
    }

    /// Checks `jws` as the relay and server do: kind, ES256, the key (its ID must be `id`; `key` instead of the
    /// header's), the signature, then iat (not ahead of `now` + skew, not older than `maxAge`) and exp.
    public static func verify(_ kind: SignedKind, _ jws: String, now: Double, id: String? = nil, key: PublicJWK? = nil,
                              maxAge: Double? = nil) throws -> Verified {
        let parts = jws.split(separator: ".", omittingEmptySubsequences: false)
        guard jws.count <= maxLength, parts.count == 3 else { throw SignedError.badSignature }
        guard let headerData = Data(base64URL: String(parts[0])),
              let header = try? JSONDecoder().decode(Header.self, from: headerData)
        else { throw SignedError.badSignature }
        guard header.alg == "ES256" else { throw SignedError.badSignature }
        guard header.typ == kind.rawValue else { throw SignedError.wrongKind }
        let jwk: PublicJWK
        if let key { jwk = key } else {
            guard let h = header.jwk, h.d == nil, h.kty == "EC", h.crv == "P-256", let x = h.x, let y = h.y
            else { throw SignedError.badSignature }
            jwk = PublicJWK(x: x, y: y)
        }
        let publicKey = try jwk.publicKey()
        let keyId = try jwk.keyId()
        if let id, id != keyId { throw SignedError.wrongKey }
        guard let sig = Data(base64URL: String(parts[2])), sig.count == 64,
              let signature = try? P256.Signing.ECDSASignature(rawRepresentation: sig),
              publicKey.isValidSignature(signature, for: Data((parts[0] + "." + parts[1]).utf8))
        else { throw SignedError.badSignature }
        guard let payload = Data(base64URL: String(parts[1])),
              let claims = try? JSONDecoder().decode(Claims.self, from: payload)
        else { throw SignedError.badClaims }
        if let iat = claims["iat"] {
            guard case .number(let t) = iat, t <= now + skewSeconds else { throw SignedError.badClaims }
        }
        if let exp = claims["exp"] {
            guard case .number(let t) = exp else { throw SignedError.badClaims }
            if t <= now { throw SignedError.expired }
        }
        if let maxAge {
            guard case .number(let t)? = claims["iat"], t >= now - maxAge else { throw SignedError.expired }
        }
        return Verified(claims: claims, keyId: keyId, publicJWK: jwk)
    }
}

extension Data {
    var base64URL: String {
        base64EncodedString().replacingOccurrences(of: "+", with: "-").replacingOccurrences(of: "/", with: "_")
            .replacingOccurrences(of: "=", with: "")
    }
}

extension JSONValue {
    var stringValue: String? { if case .string(let s) = self { s } else { nil } }
    var numberValue: Double? { if case .number(let n) = self { n } else { nil } }
    /// An object's member (nil for anything else).
    subscript(key: String) -> JSONValue? { if case .object(let o) = self { o[key] } else { nil } }
}
