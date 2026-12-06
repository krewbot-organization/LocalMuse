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
}
