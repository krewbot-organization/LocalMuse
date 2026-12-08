import XCTest
@testable import LocalMuseCore

/// The app's challenge matches the server's answer (server/src/http/server.ts: HMAC-SHA256 of the nonce, keyed by
/// the host token), and nothing else passes.
final class HostProofTests: XCTestCase {
    func testTheServersAnswerVerifies() {
        // As node's createHmac("sha256", "test-token").update("abc123") gives it.
        let proof = "33a01d3c6e69c81a9898532b1f6da5bed99f8d1b84925b44f6997dcae86fcf37"
        XCTAssertEqual(HostProof.expected(token: "test-token", nonce: "abc123"), proof)
        XCTAssertTrue(HostProof.verify(proof: proof, token: "test-token", nonce: "abc123"))
    }

    func testAnythingElseFails() {
        let proof = HostProof.expected(token: "test-token", nonce: "abc123")
        XCTAssertFalse(HostProof.verify(proof: proof, token: "other-token", nonce: "abc123"))
        XCTAssertFalse(HostProof.verify(proof: proof, token: "test-token", nonce: "abc124"))
        XCTAssertFalse(HostProof.verify(proof: "", token: "test-token", nonce: "abc123"))
        XCTAssertNotEqual(HostProof.nonce(), HostProof.nonce())
        XCTAssertEqual(HostProof.nonce().count, 64)
    }

    /// This Mac's own assistant dropping restarts its server only when it's gone: running in Host mode, nothing
    /// stopping it, no process of the app's own to tell, nothing answering, and not the server's announced stop.
    func testADroppedConnectionRestartsTheServerOnlyWhenNothingAnswers() {
        func restarts(_ e: ConnectionError = .closed, hostMode: Bool = true, running: Bool = true, stopping: Bool = false,
                      own: Bool = false, answering: Bool = false) -> Bool {
            HostProof.restartsAfterDrop(e, hostMode: hostMode, running: running, stopping: stopping, ownProcessRunning: own,
                                        answering: answering)
        }
        XCTAssertTrue(restarts())
        XCTAssertTrue(restarts(.unreachable("x")))
        XCTAssertFalse(restarts(answering: true), "a transient drop, or another copy's healthy server")
        XCTAssertFalse(restarts(hostMode: false), "Connect mode")
        XCTAssertFalse(restarts(stopping: true), "Quit, Connect mode, an update")
        XCTAssertFalse(restarts(running: false), "already starting or stopped")
        XCTAssertFalse(restarts(own: true), "its own process exits to tell")
        XCTAssertFalse(restarts(.serverStopping), "a restart the server announced")
    }
}
