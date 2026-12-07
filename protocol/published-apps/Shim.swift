// The outside types the protocol files use, without what they need (CryptoKit, the connection): PublicJWK's coded
// fields and ConnectionError's one case the API types name. Keep in step if a published build changes them.
import Foundation

public struct PublicJWK: Codable, Hashable, Sendable {
    public var kty: String
    public var crv: String
    public var x: String
    public var y: String
}

public enum ConnectionError: Error { case rpc(code: Int, message: String) }

#if os(Linux)
// Apple-only Foundation, used for display text, not decoding.
final class RelativeDateTimeFormatter {
    func localizedString(for date: Date, relativeTo now: Date) -> String { "" }
}
#endif
