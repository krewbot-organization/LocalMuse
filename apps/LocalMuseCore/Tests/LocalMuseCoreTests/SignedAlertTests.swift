// The extension's side of signed alerts (the signed-alert contract): opened with the aid's push key, verified against that
// aid's key, for this device, under 7 days old; anything else shows the relay's generic text (nil here).
import CryptoKit
import XCTest
@testable import LocalMuseCore

final class SignedAlertTests: XCTestCase {
    let now = 1_800_000_000.0
    var store: MemoryRelayPushStore!
    var assistant: DeviceIdentity!
    var device: DeviceIdentity!

    override func setUpWithError() throws {
        store = MemoryRelayPushStore()
        assistant = try DeviceIdentity.ephemeral()
        device = try DeviceIdentity.ephemeral()
        try store.remember(PushAssistant(key: assistant.signer.publicJWK, did: device.did), aid: assistant.did)
    }

    /// An lm-alert signed by `signer`, sealed to `aid`'s push key as the server does.
    func sealed(_ claims: Claims? = nil, by signer: RelaySigner? = nil, to aid: String? = nil) throws -> String {
        let claims = claims ?? ["aid": .string(assistant.did), "did": .string(device.did), "title": .string("Done"),
                                "body": .string("The report is ready"), "chatId": .string("c1"), "iat": .number(now - 60)]
        let jws = try Signed.sign(.alert, claims, with: signer ?? assistant.signer)
        let key = try store.pushKey(for: aid ?? assistant.did)
        var sender = try HPKE.Sender(recipientKey: key.privateKey.publicKey, ciphersuite: PushKey.suite, info: Data(PushKey.info.utf8))
        let ct = try sender.seal(Data(jws.utf8), authenticating: Data())
        return (sender.encapsulatedKey + ct).base64URL
    }

    func testAnAlertSignedByThePairedAssistantForThisDeviceOpens() throws {
        let alert = SignedAlert.open(try sealed(), store: store, now: now)
        XCTAssertEqual(alert, SealedPush(title: "Done", body: "The report is ready", chatId: "c1", aid: assistant.did))
    }

    func testAnythingElseShowsOnlyTheGenericText() throws {
        var claims: Claims = ["aid": .string(assistant.did), "did": .string(device.did), "title": .string("T"), "body": .string("B"),
                              "iat": .number(now - 60)]
        // Signed by another key (whoever holds the push key can seal, but not sign as the assistant).
        XCTAssertNil(SignedAlert.open(try sealed(claims, by: SoftwareSigner()), store: store, now: now))
        // For another device.
        claims["did"] = .string(try DeviceIdentity.ephemeral().did)
        XCTAssertNil(SignedAlert.open(try sealed(claims), store: store, now: now))
        claims["did"] = .string(device.did)
        // Older than 7 days, or with no iat.
        claims["iat"] = .number(now - 8 * 86400)
        XCTAssertNil(SignedAlert.open(try sealed(claims), store: store, now: now))
        claims["iat"] = nil
        XCTAssertNil(SignedAlert.open(try sealed(claims), store: store, now: now))
        claims["iat"] = .number(now - 60)
        // Naming another aid.
        claims["aid"] = .string("someone-else")
        XCTAssertNil(SignedAlert.open(try sealed(claims), store: store, now: now))
        claims["aid"] = .string(assistant.did)
        // No title.
        claims["title"] = nil
        XCTAssertNil(SignedAlert.open(try sealed(claims), store: store, now: now))
        // Not a JWS at all (the old plain JSON).
        let key = try store.pushKey(for: assistant.did)
        var sender = try HPKE.Sender(recipientKey: key.privateKey.publicKey, ciphersuite: PushKey.suite, info: Data(PushKey.info.utf8))
        let ct = try sender.seal(Data(#"{"title":"T","body":"B"}"#.utf8), authenticating: Data())
        XCTAssertNil(SignedAlert.open((sender.encapsulatedKey + ct).base64URL, store: store, now: now))
        // Garbage, or sealed to a key this device doesn't have.
        XCTAssertNil(SignedAlert.open("AAAA", store: store, now: now))
        let elsewhere = MemoryRelayPushStore()
        XCTAssertNil(SignedAlert.open(try sealed(), store: elsewhere, now: now))
    }

    func testEachAssistantHasItsOwnKeyAndIsCheckedAgainstItsOwnKey() throws {
        let other = try DeviceIdentity.ephemeral()
        try store.remember(PushAssistant(key: other.signer.publicJWK, did: device.did), aid: other.did)
        XCTAssertNotEqual(try store.pushKey(for: other.did).publicKeyBase64URL, try store.pushKey(for: assistant.did).publicKeyBase64URL)
        let mine: Claims = ["aid": .string(other.did), "did": .string(device.did), "title": .string("From the other"), "body": .string("B"),
                            "iat": .number(now)]
        XCTAssertEqual(SignedAlert.open(try sealed(mine, by: other.signer, to: other.did), store: store, now: now)?.title, "From the other")
        // Sealed to the other's push key but signed by the first assistant: not the other's alert.
        let crossed: Claims = ["aid": .string(other.did), "did": .string(device.did), "title": .string("T"), "body": .string("B"), "iat": .number(now)]
        XCTAssertNil(SignedAlert.open(try sealed(crossed, by: assistant.signer, to: other.did), store: store, now: now))
        // Forgotten (unpaired): its alerts no longer open.
        store.forget(aid: other.did)
        XCTAssertNil(SignedAlert.open(try sealed(), store: MemoryRelayPushStore(), now: now))
        XCTAssertEqual(store.aids(), [assistant.did])
    }

    /// The server's sealed alert (protocol/fixtures/push/alert.json) opens with the fixture's push key, verifies
    /// against the assistant's pinned key (relay/signed.json keys.assistant), and shows its title and body; a day
    /// past 7 days, or for another device, it's the relay's generic text.
    func testTheServersSealedAlertFixture() throws {
        struct Alert: Decodable {
            struct C: Decodable { let aid: String; let did: String; let title: String; let body: String; let chatId: String?; let iat: Double }
            let aid: String; let did: String; let pushKey: String; let privateKey: String; let now: Double; let jws: String; let sealed: String; let claims: C
        }
        struct Keys: Decodable {
            struct K: Decodable { let id: String; let publicJwk: PublicJWK }
            struct All: Decodable { let assistant: K; let device: K }
            let keys: All
        }
        let a = try JSONDecoder().decode(Alert.self, from: Data(contentsOf: FixtureTests.dir.appendingPathComponent("push/alert.json")))
        let keys = try JSONDecoder().decode(Keys.self, from: Data(contentsOf: FixtureTests.dir.appendingPathComponent("relay/signed.json"))).keys
        XCTAssertEqual(a.aid, keys.assistant.id)
        XCTAssertEqual(a.did, keys.device.id)
        let push = PushKey(privateKey: try Curve25519.KeyAgreement.PrivateKey(rawRepresentation: XCTUnwrap(Data(base64URL: a.privateKey))))
        XCTAssertEqual(push.publicKeyBase64URL, a.pushKey)
        XCTAssertEqual(String(decoding: try push.openData(a.sealed), as: UTF8.self), a.jws, "the plaintext is the JWS itself")

        let store = MemoryRelayPushStore()
        store.set(push, for: a.aid)
        try store.remember(PushAssistant(key: keys.assistant.publicJwk, did: a.did), aid: a.aid)
        XCTAssertEqual(SignedAlert.open(a.sealed, store: store, now: a.now),
                       SealedPush(title: a.claims.title, body: a.claims.body, chatId: a.claims.chatId, aid: a.aid))
        XCTAssertNil(SignedAlert.open(a.sealed, store: store, now: a.claims.iat + SignedAlert.maxAge + 86400), "too old")
        let other = MemoryRelayPushStore()
        other.set(push, for: a.aid)
        try other.remember(PushAssistant(key: keys.assistant.publicJwk, did: "someone-else"), aid: a.aid)
        XCTAssertNil(SignedAlert.open(a.sealed, store: other, now: a.now), "for another device")
    }
}
