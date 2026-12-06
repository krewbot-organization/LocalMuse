// The relay client's pure parts: signed objects against the vectors the server and relay also pass
// (protocol/fixtures/relay/signed.json), SDP fingerprints, pairing links, ICE server strings.
import CryptoKit
import XCTest
@testable import LocalMuseCore

final class RelayTests: XCTestCase {
    struct Vectors: Decodable {
        struct Key: Decodable { let id: String; let publicJwk: PublicJWK }
        struct Case: Decodable {
            struct Verify: Decodable { let now: Double; let id: String?; let maxAgeSeconds: Double? }
            struct Expect: Decodable { let ok: Bool; let keyId: String?; let claims: Claims?; let error: String? }
            let name: String
            let kind: String
            let jws: String
            let verify: Verify
            let expect: Expect
        }
        let keys: [String: Key]
        let cases: [Case]
    }

    func vectors() throws -> Vectors {
        try JSONDecoder().decode(Vectors.self, from: Data(contentsOf: FixtureTests.dir.appendingPathComponent("relay/signed.json")))
    }

    func testSignedVectors() throws {
        let v = try vectors()
        XCTAssertEqual(v.cases.count, 32)
        // The relay's shared-KV copies (lm-kvkeys, lm-kvbanindex, lm-kvbans) are for its readers (telemetry), not
        // the apps.
        for c in v.cases where !c.kind.hasPrefix("lm-kv") {
            let kind = try XCTUnwrap(SignedKind(rawValue: c.kind), c.name)
            do {
                let r = try Signed.verify(kind, c.jws, now: c.verify.now, id: c.verify.id, maxAge: c.verify.maxAgeSeconds)
                XCTAssertTrue(c.expect.ok, "\(c.name): verified, expected \(c.expect.error ?? "")")
                XCTAssertEqual(r.keyId, c.expect.keyId, c.name)
                XCTAssertEqual(r.claims, c.expect.claims, c.name)
            } catch let e as SignedError {
                XCTAssertFalse(c.expect.ok, "\(c.name): \(e.code)")
                XCTAssertEqual(e.code, c.expect.error, c.name)
            }
        }
        for (_, key) in v.keys { XCTAssertEqual(try key.publicJwk.keyId(), key.id) }
    }

    func testSignThenVerify() throws {
        let me = try DeviceIdentity.ephemeral()
        let jws = try Signed.sign(.proof, ["did": .string(me.did), "nonce": .string("n"), "iat": .number(1000)], with: me.signer)
        let r = try Signed.verify(.proof, jws, now: 1010, id: me.did, maxAge: 60)
        XCTAssertEqual(r.claims["nonce"], .string("n"))
        XCTAssertEqual(r.keyId, me.did)
        XCTAssertThrowsError(try Signed.verify(.dtls, jws, now: 1010)) { XCTAssertEqual($0 as? SignedError, .wrongKind) }
        XCTAssertThrowsError(try Signed.verify(.proof, jws, now: 1010, id: "someone")) { XCTAssertEqual($0 as? SignedError, .wrongKey) }
        XCTAssertThrowsError(try Signed.verify(.proof, jws, now: 1100, maxAge: 60)) { XCTAssertEqual($0 as? SignedError, .expired) }
        // Pinned key: the header's key is ignored, so another key's signature fails.
        let other = try DeviceIdentity.ephemeral()
        XCTAssertThrowsError(try Signed.verify(.proof, jws, now: 1010, key: other.signer.publicJWK)) {
            XCTAssertEqual($0 as? SignedError, .badSignature)
        }
    }

    func testFingerprints() {
        let a = "sha-256 41:FD:24:AE"
        let sdp = "v=0\r\na=fingerprint:sha-256 41:fd:24:ae\r\nm=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\nA=FINGERPRINT:SHA-256 41:FD:24:AE\r\n"
        XCTAssertEqual(SDP.soleFingerprint(sdp), a)
        XCTAssertEqual(SDP.firstFingerprint(sdp), "sha-256 41:fd:24:ae")
        XCTAssertEqual(SDP.normalize("SHA-256 41:fd:24:ae"), a)
        XCTAssertNil(SDP.soleFingerprint(sdp + "a=fingerprint:sha-256 00:11\r\n"), "two values: refused")
        XCTAssertNil(SDP.soleFingerprint("v=0\r\n"), "none: refused")
    }

    func link(_ q: [String: String]) -> String {
        var c = URLComponents(string: "krewbot://pair")!
        c.queryItems = q.map { URLQueryItem(name: $0.key, value: $0.value) }
        return c.string!
    }

    func testPairingLink() throws {
        let assistant = try DeviceIdentity.ephemeral()
        let k = try JSONEncoder().encode(assistant.signer.publicJWK).base64URL
        let base = ["a": assistant.did, "k": k, "s": "sec", "r": "https://relay.example.com"]
        let t = try RelayPairingLink(link: link(base.merging(["t": "TICKET"]) { $1 }))
        XCTAssertEqual(t.admission, .ticket("TICKET"))
        XCTAssertEqual(t.aid, assistant.did)
        XCTAssertEqual(t.secret, "sec")
        XCTAssertEqual(t.assistantKey, assistant.signer.publicJWK)
        // Invites (i=, lm-intro) went with the account sign-in: not a pairing link.
        XCTAssertThrowsError(try RelayPairingLink(link: link(base.merging(["i": "INTRO"]) { $1 })))

        XCTAssertThrowsError(try RelayPairingLink(link: link(base))) { XCTAssertEqual($0 as? RelayPairingLink.ParseError, .notARelayLink) }
        XCTAssertThrowsError(try RelayPairingLink(link: link(base.merging(["t": "T", "a": "someone-else"]) { $1 }))) {
            XCTAssertEqual($0 as? RelayPairingLink.ParseError, .keyDoesNotMatch)
        }
        XCTAssertThrowsError(try RelayPairingLink(link: link(base.merging(["t": "T", "r": "http://relay.example.com"]) { $1 }))) {
            XCTAssertEqual($0 as? RelayPairingLink.ParseError, .badRelayURL)
        }
        XCTAssertThrowsError(try RelayPairingLink(link: "krewbot://pair?d=abc")) {
            XCTAssertEqual($0 as? RelayPairingLink.ParseError, .notARelayLink)
        }
    }

    func testSocketBase() {
        func base(_ s: String) -> String? { RelayClient.socketBase(URL(string: s)!)?.absoluteString }
        XCTAssertEqual(base("https://relay.example.com/x?y=1"), "wss://relay.example.com")
        XCTAssertEqual(base("wss://relay.example.com"), "wss://relay.example.com")
        XCTAssertEqual(base("http://127.0.0.1:8787"), "ws://127.0.0.1:8787")
        XCTAssertEqual(base("http://localhost:1"), "ws://localhost:1")
        XCTAssertNil(base("http://relay.example.com"))
        XCTAssertNil(base("ftp://relay.example.com"))
    }

    func testIceServerStrings() {
        let servers: JSONValue = .array([
            .object(["urls": .string("stun:stun.example.com:3478")]),
            .object(["urls": .array([.string("turn:turn.example.com:3478?transport=udp"), .string("https://nope")]), "username": .string("u:1"),
                     "credential": .string("p/w=")]),
        ])
        XCTAssertEqual(RelayAttempt.iceServerStrings(servers), [
            "stun:stun.example.com:3478",
            "turn:u%3A1:p%2Fw%3D@turn.example.com:3478?transport=udp",
        ])
    }

    // Big frames on the relay channel: pieces under the WebRTC limit, put back together (Framing).
    func testFramingSplitsBigMessagesAndJoinsThemBack() throws {
        XCTAssertEqual(Framing.split(#"{"a":1}"#, id: 1), [#"{"a":1}"#])
        let big = String(repeating: "héllo wörld 👋 ", count: 40_000)
        let pieces = Framing.split(big, id: 7)
        XCTAssertGreaterThan(pieces.count, 5)
        for p in pieces { XCTAssertLessThanOrEqual(p.utf8.count, Framing.pieceBytes + 32) }
        var j = Framing.Joiner()
        let joined = try (pieces + [#"{"b":2}"#]).compactMap { try j.push(Data($0.utf8)) }
        XCTAssertEqual(joined.map { String(decoding: $0, as: UTF8.self) }, [big, #"{"b":2}"#])

        let three = Framing.split(String(repeating: "z", count: Framing.pieceBytes * 3), id: 1).map { Data($0.utf8) }
        for bad in [[three[1]], [three[0], Data(#"{"a":1}"#.utf8)], [three[0], three[2]], [Data("~1:0:2".utf8)], [Data("~x:0:2\nabc".utf8)]] {
            var k = Framing.Joiner()
            XCTAssertThrowsError(try bad.forEach { _ = try k.push($0) })
        }
        var small = Framing.Joiner(maxBytes: Framing.pieceBytes * 2)
        XCTAssertThrowsError(try three.forEach { _ = try small.push($0) })
    }
}
