// Pass renewal (contract C2) and the key proofs a device gives the server (contract C1).
import CryptoKit
import XCTest
@testable import LocalMuseCore

final class PassRenewalTests: XCTestCase {
    let now = 1_800_000_000.0

    func creds(passLife: Double?) throws -> RelayCredentials {
        let assistant = try DeviceIdentity.ephemeral()
        var claims: Claims = ["aid": .string(assistant.did), "did": .string("d"), "iat": .number(now - 60)]
        if let passLife { claims["exp"] = .number(now + passLife) }
        let pass = try Signed.sign(.pass, claims, with: assistant.signer)
        return RelayCredentials(relayURL: URL(string: "https://relay.example.com")!, aid: assistant.did,
                                assistantKey: assistant.signer.publicJWK, pass: pass, deviceId: "d1")
    }

    func testAPassIsRenewedWithinSevenDaysOfItsExpiry() throws {
        let day = 86400.0
        XCTAssertFalse(try creds(passLife: 30 * day).passNeedsRenewal(now: now))
        XCTAssertFalse(try creds(passLife: 7 * day + 60).passNeedsRenewal(now: now))
        XCTAssertTrue(try creds(passLife: 7 * day - 60).passNeedsRenewal(now: now))
        XCTAssertTrue(try creds(passLife: day).passNeedsRenewal(now: now))
        XCTAssertTrue(try creds(passLife: -day).passNeedsRenewal(now: now), "expired: renewed, not given up on")
        XCTAssertTrue(try creds(passLife: nil).passNeedsRenewal(now: now), "no exp to read: renewed")
        XCTAssertEqual(try creds(passLife: day).passExpiry, now + day)

        XCTAssertFalse(try creds(passLife: 60).passExpired(now: now))
        XCTAssertTrue(try creds(passLife: -1).passExpired(now: now))
        XCTAssertFalse(try creds(passLife: nil).passExpired(now: now), "unknown: tried")
    }

    /// D1: a pass expired within its grace still goes to the relay (after the direct routes), where it renews
    /// itself; one past the grace isn't taken there when a direct route can renew it, and without one the
    /// relay's `expired` for it means pair again. Within the grace, `expired` is retried.
    func testAnExpiredPassStillUsesTheRelayWithinItsGrace() async throws {
        final class Calls: @unchecked Sendable { let lock = NSLock(); var relay = 0 }
        let calls = Calls()
        let day = 86400.0
        let expired = try creds(passLife: -60)
        let pastGrace = try creds(passLife: -181 * day)
        let endpoint = Endpoint(url: URL(string: "wss://192.0.2.1:47111")!, token: "t", pinnedFingerprint: "f")
        func connect(_ endpoints: [Endpoint], _ relay: RelayCredentials) async throws -> String {
            try await Routing.connect(endpoints: endpoints, relay: relay, now: now, direct: { _, _ in
                throw ConnectionError.unreachable("down")
            }, relay: { _ in
                calls.lock.withLock { calls.relay += 1 }
                throw RelayError.refused("expired")
            })
        }
        XCTAssertTrue(expired.passExpired(now: now))
        XCTAssertFalse(expired.passPastGrace(now: now))
        XCTAssertTrue(pastGrace.passPastGrace(now: now))
        XCTAssertFalse(try creds(passLife: -179 * day).passPastGrace(now: now))
        XCTAssertFalse(try creds(passLife: nil).passPastGrace(now: now), "unknown: tried")

        do { _ = try await connect([endpoint], expired); XCTFail("connected") } catch let e as ConnectionError {
            XCTAssertFalse(e.needsPairing, "within the grace, the relay's expired is retried")
        }
        XCTAssertEqual(calls.lock.withLock { calls.relay }, 1, "tried at the relay after the direct route")
        do { _ = try await connect([endpoint], pastGrace); XCTFail("connected") } catch let e as ConnectionError {
            XCTAssertEqual(e, .unreachable("down"))
        }
        XCTAssertEqual(calls.lock.withLock { calls.relay }, 1, "past the grace with a direct route: not tried at the relay")
        do { _ = try await connect([], pastGrace); XCTFail("connected") } catch let e as ConnectionError {
            XCTAssertTrue(e.needsPairing, "past the grace with no other route: pair again")
        }
        XCTAssertEqual(calls.lock.withLock { calls.relay }, 2)
    }

    func testTheProofsCarryTheirNonces() throws {
        let device = try DeviceIdentity.ephemeral()
        XCTAssertEqual(KeyProofNonce.enroll(deviceId: "dev42"), "enroll:dev42")
        let hex = SHA256.hash(data: Data("ABCD-1234".utf8)).map { String(format: "%02x", $0) }.joined()
        XCTAssertEqual(KeyProofNonce.pair(code: "ABCD-1234"), "pair:" + hex)
        XCTAssertEqual(hex.count, 64)

        let proof = try device.proof(aid: "aid1", nonce: KeyProofNonce.enroll(deviceId: "dev42"), now: now + 0.7)
        // As the server checks it: signed by the key whose ID is the did.
        let v = try Signed.verify(.proof, proof, now: now, id: device.did)
        XCTAssertEqual(v.claims, ["did": .string(device.did), "aid": .string("aid1"), "nonce": .string("enroll:dev42"), "iat": .number(now)])
    }

    func testThePairRequestSendsTheProofWithTheKey() throws {
        let device = try DeviceIdentity.ephemeral()
        let proof = try device.proof(aid: "aid1", nonce: KeyProofNonce.pair(code: "C0DE"))
        let body = try JSONSerialization.jsonObject(with: JSONEncoder().encode(
            PairRequest(code: "C0DE", name: "iPhone", platform: .iphone, deviceKey: device.signer.publicJWK, proof: proof))) as? [String: Any]
        XCTAssertEqual(body?["proof"] as? String, proof)
        let plain = try JSONSerialization.jsonObject(with: JSONEncoder().encode(
            PairRequest(code: "C0DE", name: "iPhone", platform: .iphone, deviceKey: nil, proof: nil))) as? [String: Any]
        XCTAssertNil(plain?["proof"], "no key, no proof")
    }
}
