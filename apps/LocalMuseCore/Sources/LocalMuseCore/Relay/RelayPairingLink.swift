// A relay pairing link (PROTOCOL.md "QR code"):
//   krewbot://pair?a=<aid>&k=<assistant JWK, base64url JSON>&t=<lm-ticket>&s=<secret>&r=<relay URL>
// The secret never goes to the relay: it's shown on the data channel in the hello. The link's `k` is pinned only
// after checking its ID is `a`. A hosted assistant's link may also carry g=<its gateway's base URL> (https), where
// the device asks for a voucher past the relay's monthly limit for new devices (design §4).
import Foundation

public struct RelayPairingLink: Equatable, Sendable {
    public enum Admission: Equatable, Sendable {
        case ticket(String)
    }

    public var aid: String
    public var assistantKey: PublicJWK
    public var admission: Admission
    public var secret: String
    /// The relay's base URL as given (https:// or wss://).
    public var relayURL: URL
    /// A hosted assistant's gateway (the link's `g`, https only).
    public var gatewayURL: URL?

    public enum ParseError: Error, Equatable, LocalizedError {
        case notARelayLink, keyDoesNotMatch, badRelayURL

        public var errorDescription: String? {
            switch self {
            case .notARelayLink: "That isn't a KrewBot code."
            case .keyDoesNotMatch: "This link's assistant key doesn't match the assistant it names. Ask for a new link."
            case .badRelayURL: "This link's relay address isn't valid. Ask for a new link."
            }
        }
    }

    public init(link: String) throws {
        guard let c = URLComponents(string: link.trimmingCharacters(in: .whitespacesAndNewlines)),
              c.scheme == "krewbot", c.host == "pair"
        else { throw ParseError.notARelayLink }
        func item(_ name: String) -> String? { c.queryItems?.first { $0.name == name }?.value.flatMap { $0.isEmpty ? nil : $0 } }
        guard let a = item("a"), let k = item("k"), let s = item("s"), let r = item("r"),
              let kData = Data(base64URL: k), let key = try? JSONDecoder().decode(PublicJWK.self, from: kData)
        else { throw ParseError.notARelayLink }
        guard let t = item("t") else { throw ParseError.notARelayLink }
        admission = .ticket(t)
        guard (try? key.keyId()) == a else { throw ParseError.keyDoesNotMatch }
        guard let url = URL(string: r), RelayClient.socketBase(url) != nil else { throw ParseError.badRelayURL }
        aid = a
        assistantKey = key
        secret = s
        relayURL = url
        gatewayURL = item("g").flatMap(URL.init(string:)).flatMap(Self.gatewayURL)
    }

    /// A gateway URL a link may carry: https, or http only to this machine (as for the relay, tests).
    static func gatewayURL(_ url: URL) -> URL? {
        switch url.scheme {
        case "https": url
        case "http": ["localhost", "127.0.0.1", "::1"].contains(url.host ?? "") ? url : nil
        default: nil
        }
    }
}
