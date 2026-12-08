import CryptoKit
import Foundation

/// The Mac app's check that the server on its port is this Mac's KrewBot (started by the app or from the terminal):
/// /health?challenge=<nonce> answers HMAC-SHA256(host token, nonce), which only a process that can read the data
/// folder can give. The token itself is never sent.
public enum HostProof {
    /// A fresh nonce, 32 random bytes in hex.
    public static func nonce() -> String {
        var bytes = [UInt8](repeating: 0, count: 32)
        for i in bytes.indices { bytes[i] = UInt8.random(in: 0...255) }
        return bytes.map { String(format: "%02x", $0) }.joined()
    }

    /// The answer the server gives when it has the token.
    public static func expected(token: String, nonce: String) -> String {
        let mac = HMAC<SHA256>.authenticationCode(for: Data(nonce.utf8), using: SymmetricKey(data: Data(token.utf8)))
        return mac.map { String(format: "%02x", $0) }.joined()
    }

    /// Whether `proof` answers `nonce` for `token`, compared in constant time.
    public static func verify(proof: String, token: String, nonce: String) -> Bool {
        let want = Array(expected(token: token, nonce: nonce).utf8)
        let got = Array(proof.utf8)
        guard want.count == got.count else { return false }
        return zip(want, got).reduce(0) { $0 | ($1.0 ^ $1.1) } == 0
    }

    /// Whether this Mac's own assistant going offline (`error`) restarts its server: in Host mode, the server was
    /// running and nothing is stopping it (Quit, Connect mode, an update), not on the server's own "stopping" (the
    /// failed reconnect after it is), this app's own server process isn't there to tell by exiting, and nothing
    /// answers on the port (a transient drop, or another copy's healthy server, is left alone).
    public static func restartsAfterDrop(_ error: ConnectionError, hostMode: Bool, running: Bool, stopping: Bool,
                                         ownProcessRunning: Bool, answering: Bool) -> Bool {
        hostMode && error != .serverStopping && running && !stopping && !ownProcessRunning && !answering
    }
}
