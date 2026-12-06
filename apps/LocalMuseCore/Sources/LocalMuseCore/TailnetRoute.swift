// Connect mode's way onto the tailnet (design §4, decisions of 2026-11-08): the Mac's built-in Tailscale
// helper offers a SOCKS5 proxy on 127.0.0.1 with a per-launch password, and every request to a ts.net
// address goes through it. TLS to the server stays end to end (system trust for the ts.net name).
import Foundation
import Network

public struct TailnetProxy: Sendable, Equatable {
    public var host: String
    public var port: UInt16
    public var username: String
    public var password: String

    public init(host: String, port: UInt16, username: String, password: String) {
        self.host = host
        self.port = port
        self.username = username
        self.password = password
    }

    /// "127.0.0.1:53123", as the helper reports it.
    public init?(address: String, username: String, password: String) {
        guard let colon = address.lastIndex(of: ":"), let port = UInt16(address[address.index(after: colon)...]) else { return nil }
        self.init(host: String(address[..<colon]), port: port, username: username, password: password)
    }
}

/// The proxy in use, if this app runs a tailnet dialer (one per app; nil on the iPhone and a Host Mac,
/// which use the system's Tailscale or the server's own).
public enum TailnetRoute {
    private static let lock = NSLock()
    nonisolated(unsafe) private static var _current: TailnetProxy?

    public static var current: TailnetProxy? {
        get { lock.withLock { _current } }
        set { lock.withLock { _current = newValue } }
    }
}

extension Endpoint {
    var isTailnet: Bool { url.host?.hasSuffix(".ts.net") ?? false }

    /// The session configuration for this endpoint: ts.net goes through the tailnet proxy when there is one.
    func configure(_ config: URLSessionConfiguration) -> URLSessionConfiguration {
        if isTailnet, let p = TailnetRoute.current, #available(macOS 14, iOS 17, *) {
            let proxy = ProxyConfiguration(socksv5Proxy: .hostPort(host: .init(p.host), port: .init(rawValue: p.port)!))
            proxy.applyCredential(username: p.username, password: p.password)
            config.proxyConfigurations = [proxy]
        }
        return config
    }
}
