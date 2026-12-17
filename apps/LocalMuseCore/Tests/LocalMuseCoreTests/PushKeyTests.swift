// Push through the relay (PushKey.swift): HPKE open against RFC 9180 A.1.1 and the server's sealed push
// (protocol/fixtures/push/hpke.json), and the lm-pushgrant against the relay's vectors.
import CryptoKit
import XCTest
@testable import LocalMuseCore

final class PushKeyTests: XCTestCase {
    struct Fixture: Decodable {
        struct RFC: Decodable {
            struct Encryption: Decodable { let seq: Int; let pt: String; let aad: String; let ct: String }
            let info: String
            let skRm: String
            let pkRm: String
            let enc: String
            let encryptions: [Encryption]
        }
        struct Push: Decodable {
            let info: String
            let pushKey: String
            let privateKey: String
            let sealed: String
            let payload: [String: String]
        }
        let rfc9180A11: RFC
        let push: Push
    }

    func fixture() throws -> Fixture {
        try JSONDecoder().decode(Fixture.self, from: Data(contentsOf: FixtureTests.dir.appendingPathComponent("push/hpke.json")))
    }

    func hex(_ s: String) -> Data {
        var out = Data()
        var i = s.startIndex
        while i < s.endIndex {
            let j = s.index(i, offsetBy: 2)
            out.append(UInt8(s[i ..< j], radix: 16)!)
            i = j
        }
        return out
    }

    func testRFC9180A11OpensWithCryptoKit() throws {
        let v = try fixture().rfc9180A11
        let sk = try Curve25519.KeyAgreement.PrivateKey(rawRepresentation: hex(v.skRm))
        XCTAssertEqual(sk.publicKey.rawRepresentation, hex(v.pkRm))
        var recipient = try HPKE.Recipient(privateKey: sk, ciphersuite: PushKey.suite, info: hex(v.info), encapsulatedKey: hex(v.enc))
        for e in v.encryptions.sorted(by: { $0.seq < $1.seq }) {
            XCTAssertEqual(try recipient.open(hex(e.ct), authenticating: hex(e.aad)), hex(e.pt), "seq \(e.seq)")
        }
    }

    func testOpensTheServersSealedPush() throws {
        let p = try fixture().push
        XCTAssertEqual(p.info, PushKey.info)
        let key = PushKey(privateKey: try Curve25519.KeyAgreement.PrivateKey(rawRepresentation: XCTUnwrap(Data(base64URL: p.privateKey))))
        XCTAssertEqual(key.publicKeyBase64URL, p.pushKey)
        // The HPKE vector seals the JSON itself; the alert the server sends seals an lm-alert (SignedAlertTests).
        let claims = try JSONDecoder().decode([String: String].self, from: key.openData(p.sealed))
        XCTAssertEqual(claims, p.payload)
    }

    func testOnlyItsOwnKeyOpensIt() throws {
        let p = try fixture().push
        XCTAssertThrowsError(try PushKey().openData(p.sealed))
        XCTAssertThrowsError(try PushKey().openData("AAAA")) { XCTAssertEqual($0 as? PushError, .malformed) }
        var bytes = try XCTUnwrap(Data(base64URL: p.sealed))
        bytes[40] ^= 1
        let key = PushKey(privateKey: try Curve25519.KeyAgreement.PrivateKey(rawRepresentation: XCTUnwrap(Data(base64URL: p.privateKey))))
        XCTAssertThrowsError(try key.openData(bytes.base64URL))
    }

    func testSealedWithCryptoKitOpens() throws {
        let key = PushKey()
        var sender = try HPKE.Sender(recipientKey: key.privateKey.publicKey, ciphersuite: PushKey.suite, info: Data(PushKey.info.utf8))
        let ct = try sender.seal(Data("an lm-alert".utf8), authenticating: Data())
        XCTAssertEqual(try key.openData((sender.encapsulatedKey + ct).base64URL), Data("an lm-alert".utf8))
    }

    func testLiveActivityGrantHasSeparatePurpose() throws {
        let device = try DeviceIdentity.ephemeral()
        let jws = try PushGrant.make(identity: device, aid: "a", apnsToken: String(repeating: "cd", count: 32),
                                     environment: .sandbox, pushKey: PushKey(), expires: 2000,
                                     now: Date(timeIntervalSince1970: 1000), activity: true)
        let verified = try Signed.verify(.pushGrant, jws, now: 1000, id: device.did)
        XCTAssertEqual(verified.claims["activity"], .bool(true))
    }

    func testGrantIsSignedByTheDeviceKeyAndCarriesThePushKey() throws {
        let device = try DeviceIdentity.ephemeral()
        let key = PushKey()
        let jws = try PushGrant.make(identity: device, aid: "aid-1", apnsToken: String(repeating: "ab", count: 32), environment: .sandbox,
                                     pushKey: key, expires: 1_797_062_400, now: Date(timeIntervalSince1970: 1_794_470_400))
        let v = try Signed.verify(.pushGrant, jws, now: 1_794_470_400, id: device.did)
        XCTAssertEqual(v.claims, [
            "did": .string(device.did), "aid": .string("aid-1"), "apnsToken": .string(String(repeating: "ab", count: 32)),
            "env": .string("sandbox"), "pushKey": .string(key.publicKeyBase64URL), "iat": .number(1_794_470_400),
            "exp": .number(1_797_062_400),
        ])
    }

    /// The session sends its push address with a grant only when it has a push key and a relay route (design §16).
    @MainActor
    func testSessionSendsAGrantWithAPushKeyAndARelayRoute() throws {
        let device = try DeviceIdentity.ephemeral()
        let assistant = try DeviceIdentity.ephemeral()
        // The grant runs out with the pass: only its exp is read here.
        let passExp = (Date().timeIntervalSince1970 + 30 * 86400).rounded(.down)
        let pass = "e30." + Data("{\"exp\":\(Int(passExp))}".utf8).base64URL + ".sig"
        let relay = RelayCredentials(relayURL: URL(string: "https://relay.example.com")!, aid: assistant.did,
                                     assistantKey: assistant.signer.publicJWK, pass: pass, deviceId: "d1")
        let token = String(repeating: "ab", count: 32)
        let address = PushTokenParams(token: token, environment: .production, topic: PushGrant.publishedTopic)

        let plain = Session(credentials: ServerCredentials(serverId: "s", name: "n", token: "t", addresses: [], fingerprint: "f"))
        plain.pushAddress = address
        plain.relayPush = MemoryRelayPushStore()
        XCTAssertNil(plain.pushParams()?.grant, "no relay route: no grant")

        let s = Session(credentials: ServerCredentials(serverId: "s", name: "n", token: "", addresses: [], fingerprint: "", relay: relay))
        s.relayClient = RelayClient(identity: device)
        s.pushAddress = address
        XCTAssertNil(s.pushParams()?.grant, "no push key (a self-built app): no grant")
        let store = MemoryRelayPushStore()
        s.relayPush = store
        let params = try XCTUnwrap(s.pushParams())
        // One push key per assistant, and the assistant's key with this device's did and its name for the extension
        // (the name shows on its alerts once the phone has several).
        let key = try XCTUnwrap(store.storedPushKey(for: assistant.did))
        XCTAssertEqual(store.assistant(assistant.did), PushAssistant(key: assistant.signer.publicJWK, did: device.did, name: "n"))
        XCTAssertEqual(try XCTUnwrap(s.pushParams()).grant.map { _ in true }, true)
        XCTAssertEqual(store.aids(), [assistant.did], "the same key each time")
        s.forgetRelayPush()
        XCTAssertNil(store.storedPushKey(for: assistant.did), "unpairing forgets it")
        XCTAssertNil(store.assistant(assistant.did))
        XCTAssertEqual(params.token, token)
        let v = try Signed.verify(.pushGrant, XCTUnwrap(params.grant), now: Date().timeIntervalSince1970, id: device.did)
        XCTAssertEqual(v.claims["aid"], .string(assistant.did))
        XCTAssertEqual(v.claims["pushKey"], .string(key.publicKeyBase64URL))
        XCTAssertEqual(v.claims["env"], .string("production"))
        XCTAssertEqual(v.claims["exp"], .number(passExp))

        var stale = relay
        stale.pass = "e30." + Data("{\"exp\":1}".utf8).base64URL + ".sig"
        let old = Session(credentials: ServerCredentials(serverId: "s", name: "n", token: "", addresses: [], fingerprint: "", relay: stale))
        old.relayClient = RelayClient(identity: device)
        old.pushAddress = address
        old.relayPush = MemoryRelayPushStore()
        XCTAssertNil(old.pushParams()?.grant, "a pass that has run out: no grant until it's renewed")
    }
}
