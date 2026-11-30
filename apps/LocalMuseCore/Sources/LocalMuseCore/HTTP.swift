// The plain-HTTP bodies (mirrors server/src/protocol/http.ts). Routes are listed in protocol/README.md.
import Foundation

/// `POST /pair` body.
public struct PairRequest: Codable, Hashable, Sendable {
    public var code: String
    public var name: String
    public var platform: Platform
    /// This device's relay key, when the link carried the relay route: the response then has its pass.
    public var deviceKey: PublicJWK?
    /// With `deviceKey`: an lm-proof by that key for the link's aid, nonce KeyProofNonce.pair(code) (contract C1).
    public var proof: String?
}

/// `POST /pair` response: the device's bearer token, shown once.
public struct PairResponse: Codable, Hashable, Sendable {
    public var device: Device
    public var token: String
    public var serverId: String
    public var assistantName: String
    /// The relay route, when the request had `deviceKey` and the server uses a relay.
    public var relay: PairRelayRoute?
}

/// The relay route a directly paired device also gets: the relay, the assistant's ID and key, its pass.
public struct PairRelayRoute: Codable, Hashable, Sendable {
    public var url: String
    public var aid: String
    public var key: PublicJWK
    public var pass: String
}

/// `POST /attachments` response.
public struct UploadResponse: Codable, Hashable, Sendable { public var attachment: Attachment }

/// `GET /health` (no auth).
public struct Health: Codable, Hashable, Sendable {
    public var ok: Bool
    public var serverId: String
}

/// The body of every non-2xx HTTP response.
public struct HttpError: Codable, Hashable, Sendable { public var error: String }
