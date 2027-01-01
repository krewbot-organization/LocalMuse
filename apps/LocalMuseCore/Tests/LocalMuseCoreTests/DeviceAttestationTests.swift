// Device attestation (DeviceAttestation.swift, design §4) against a stand-in relay and a stand-in Apple: what
// the app sends to /v1/attest, renewal with the stored lm-attest, a new App Attest key after a reinstall, the
// assertion on a connect, and the relay's refusals as AttestError.
import CryptoKit
import XCTest
@testable import LocalMuseCore

final class DeviceAttestationTests: XCTestCase {
    final class FakeApple: AppleAttestation, @unchecked Sendable {
        let kind: AttestKind
        var isSupported = true
        var published = true
        var isPublishedBuild: Bool { published }
        var keys = 0
        /// Keys Apple still has (a reinstall loses them).
        var live: Set<String> = []
        /// The client data hashes attestKey was asked for, in order.
        var attested: [Data] = []
        /// An error Apple's API throws (not one of ours): it must never reach a screen as it is.
        var failure: Error?
        init(kind: AttestKind) { self.kind = kind }
        func deviceCheckToken() async throws -> Data { Data("dc".utf8) }
        func generateKey() async throws -> String {
            if let failure { throw failure }
            keys += 1
            live.insert("key\(keys)")
            return "key\(keys)"
        }
        /// Errors attestKey throws next, in order (Apple's, mapped as SystemAttestation does).
        var attestFailures: [Error] = []
        func attestKey(_ keyId: String, clientDataHash: Data) async throws -> Data {
            if !attestFailures.isEmpty { throw attestFailures.removeFirst() }
            attested.append(clientDataHash)
            return Data("att:\(keyId)".utf8)
        }
        func assertion(_ keyId: String, clientDataHash: Data) async throws -> Data {
            guard live.contains(keyId) else { throw AttestError.refused("invalid_key") }
            return Data("as:\(keyId):".utf8) + clientDataHash
        }
    }

    final class MemoryStore: AttestStore, @unchecked Sendable {
        var value: [String: StoredAttest] = [:]
        func load() -> [String: StoredAttest] { value }
        func save(_ all: [String: StoredAttest]) { value = all }
    }

    /// The relay: answers the challenge with work to do, records attests, and refuses what it's told to.
    final class FakeRelay: @unchecked Sendable {
        var requests: [(String, [String: JSONValue])] = []
        var refuse: String?
        /// Refusals for the next attests only, in order.
        var refuseNext: [String] = []
        var retryAfter: Double?
        var bits = 4
        func post(_ url: URL, _ body: [String: JSONValue]) -> RelayReply {
            requests.append((url.path, body))
            if url.path == "/v1/attest/challenge" {
                return RelayReply(200, try! JSONEncoder().encode(["challenge": JSONValue.string("c\(requests.count)"), "bits": .number(Double(bits))]))
            }
            if let code = refuseNext.isEmpty ? refuse : refuseNext.removeFirst() {
                return RelayReply(code == "identity_pool_full" ? 429 : 403, try! JSONEncoder().encode(["error": code]), retryAfter: retryAfter)
            }
            let exp = Date().timeIntervalSince1970 + 90 * 86_400
            let payload = try! JSONEncoder().encode(["exp": exp]).base64URL
            return RelayReply(200, try! JSONEncoder().encode(["attest": "h.\(payload).s\(requests.count)"]))
        }
        var attests: [[String: JSONValue]] { requests.filter { $0.0 == "/v1/attest" }.map(\.1) }
    }

    let relayURL = URL(string: "wss://relay.example.com")!

    func make(_ kind: AttestKind, relay: FakeRelay, store: MemoryStore = MemoryStore(), apple: FakeApple? = nil,
              now: @escaping @Sendable () -> Double = { Date().timeIntervalSince1970 },
              allowed: @escaping @Sendable (URL) -> Bool = { _ in true }, random: @escaping @Sendable () -> Double = { 0 }) throws
        -> (DeviceAttestation, FakeApple) {
        let apple = apple ?? FakeApple(kind: kind)
        let a = DeviceAttestation(identity: try .ephemeral(), apple: apple, store: store, post: { url, body in relay.post(url, body) }, now: now,
                                  allowed: allowed, random: random)
        return (a, apple)
    }

    /// Tests never read the installed app's Keychain items: an unseen access prompt made relay tests wait forever.
    func testATestProcessHasItsOwnKeychainItems() {
        XCTAssertEqual(RelayKeychain.service, "KrewBot.relay.tests")
    }

    func testMacAttestsWithDeviceCheckAndProofOfWork() async throws {
        let relay = FakeRelay()
        let (a, _) = try make(.deviceCheck, relay: relay)
        try await a.attest(relay: relayURL)
        let body = try XCTUnwrap(relay.attests.first)
        XCTAssertEqual(body["kind"], .string("devicecheck"))
        XCTAssertEqual(body["deviceCheck"], .string(Data("dc".utf8).base64EncodedString()))
        XCTAssertNil(body["attestation"])
        XCTAssertNil(body["previous"])
        // The work is over this device's ID.
        let challenge = try XCTUnwrap(body["challenge"]?.stringValue), did = try XCTUnwrap(body["did"]?.stringValue)
        guard case .object(let pow) = body["pow"], let nonce = pow["nonce"]?.stringValue else { return XCTFail("no pow") }
        XCTAssertGreaterThanOrEqual(ProofOfWork.leadingZeroBits(SHA256.hash(data: Data("\(challenge):\(did):\(nonce)".utf8))), 4)
        XCTAssertEqual(relay.requests.first?.0, "/v1/attest/challenge")
        let proof = try XCTUnwrap(body["proof"]?.stringValue)
        XCTAssertNoThrow(try Signed.verify(.proof, proof, now: Date().timeIntervalSince1970, id: did))
        let stored = await a.stored(relay: relayURL)
        XCTAssertNotNil(stored)
        XCTAssertNil(stored?.keyId)
        // A Mac's connect carries only the lm-attest.
        let fields = await a.connectFields(relay: relayURL, nonce: "n")
        XCTAssertEqual(fields.keys.sorted(), ["attest"])
    }

    func testIPhoneAttestsAKeyThenRenewsWithAnAssertion() async throws {
        let relay = FakeRelay()
        relay.bits = 0
        let (a, apple) = try make(.appAttest, relay: relay)
        try await a.attest(relay: relayURL)
        XCTAssertEqual(relay.attests[0]["keyId"], .string("key1"))
        XCTAssertNotNil(relay.attests[0]["attestation"])
        XCTAssertNil(relay.attests[0]["pow"])
        // Renewal: the same key, an assertion, the old lm-attest as previous.
        let first = await a.stored(relay: relayURL)
        try await a.attest(relay: relayURL)
        XCTAssertEqual(relay.attests[1]["previous"], .string(first!.attest))
        XCTAssertNotNil(relay.attests[1]["assertion"])
        XCTAssertNil(relay.attests[1]["attestation"])
        XCTAssertEqual(apple.keys, 1)
        // A reinstall loses the App Attest key (the device key stays): a new key is attested, still as a renewal.
        apple.live.removeAll()
        try await a.attest(relay: relayURL)
        XCTAssertEqual(relay.attests[2]["keyId"], .string("key2"))
        XCTAssertNotNil(relay.attests[2]["attestation"])
        XCTAssertNotNil(relay.attests[2]["previous"])
        // Connects carry an assertion over "lm-connect:<nonce>:<did>".
        let fields = await a.connectFields(relay: relayURL, nonce: "n1")
        let did = try XCTUnwrap(relay.attests[2]["did"]?.stringValue)
        let expected = Data("as:key2:".utf8) + Data(SHA256.hash(data: Data("lm-connect:n1:\(did)".utf8)))
        XCTAssertEqual(fields["assertion"], .string(expected.base64EncodedString()))
    }

    func testRefusalsAndUnsupported() async throws {
        let relay = FakeRelay()
        let clock = Clock(Date().timeIntervalSince1970)
        let (a, _) = try make(.appAttest, relay: relay, now: { clock.value })
        var n = 0
        func fresh() -> URL { n += 1; return URL(string: "wss://relay\(n).example.com")! }
        for (code, error) in [("device_limit", AttestError.limit), ("apple_unavailable", .appleUnavailable),
                              ("identity_pool_full", .poolFull)] {
            relay.refuse = code
            do {
                try await a.attest(relay: fresh())
                XCTFail("\(code) wasn't refused")
            } catch let e as AttestError { XCTAssertEqual(e, error) }
        }
        relay.refuse = nil
        let none = await a.stored(relay: relayURL)
        XCTAssertNil(none)
        // Past the limit, a voucher goes along.
        let other = fresh()
        try await a.attest(relay: other, voucher: ["email": .string("lee@example.com"), "code": .string("123456")])
        XCTAssertEqual(relay.attests.last?["voucher"], .object(["email": .string("lee@example.com"), "code": .string("123456")]))
        // Banned (for good: testBannedOrUnsupportedIsHomeOnlyAndNotAskedAgain).
        relay.refuse = "device_banned"
        do {
            try await a.attest(relay: fresh())
            XCTFail("banned attested")
        } catch let e as AttestError { XCTAssertEqual(e, .banned) }
        let (b, appleB) = try make(.appAttest, relay: relay)
        appleB.isSupported = false
        do {
            try await b.attest(relay: fresh())
            XCTFail("unsupported attested")
        } catch let e as AttestError { XCTAssertEqual(e, .unsupported) }
        XCTAssertEqual(AttestError.banned.errorDescription, "This Mac can't use KrewBot away from home.")
        XCTAssertEqual(RelayError.refused("device_banned").errorDescription, "This Mac can't use KrewBot away from home.")
        // The month limit leads with the reason.
        XCTAssertTrue(AttestError.limit.errorDescription!.hasPrefix("This Mac was already set up with KrewBot this month, so sign in with Apple to use it away from home."))
        XCTAssertEqual(AttestError.notUsableHere, "KrewBot can't be used on this Mac.")
    }

    /// Past the monthly limit: the email step first; until a voucher comes, the relay isn't asked again (and a
    /// connect or watch doesn't open a socket). Kept in the store, so a relaunch remembers.
    func testPastTheLimitTheRelayIsNotAskedUntilTheEmailIsConfirmed() async throws {
        let relay = FakeRelay()
        let store = MemoryStore()
        let (a, apple) = try make(.appAttest, relay: relay, store: store)
        relay.refuse = "device_limit"
        do { try await a.attest(relay: relayURL) } catch {}
        relay.refuse = nil
        let asked = relay.requests.count
        let blocked = await a.blocked(relay: relayURL)
        XCTAssertEqual(blocked, "device_limit")
        let again = DeviceAttestation(identity: try .ephemeral(), apple: apple, store: store, post: { url, body in relay.post(url, body) })
        do {
            try await again.attest(relay: relayURL)
            XCTFail("asked the relay before the email step")
        } catch let e as AttestError { XCTAssertEqual(e, .limit) }
        XCTAssertEqual(relay.requests.count, asked)
        let client = RelayClient(identity: try .ephemeral(), attestation: again)
        let end = await client.watch(RelayCredentials(relayURL: relayURL, aid: "a", assistantKey: try DeviceIdentity.ephemeral().signer.publicJWK,
                                                      pass: "p", deviceId: "d"))
        XCTAssertEqual(end, .refused("device_limit"))
        // The email's code: attested, and the relay route is open again.
        try await again.attest(relay: relayURL, voucher: ["email": .string("lee@example.com"), "code": .string("123456")])
        let open = await again.blocked(relay: relayURL)
        XCTAssertNil(open)
    }

    /// Apple unreachable or the identity pool full: a few quiet minutes (or the relay's Retry-After) with no
    /// requests, doubling, then asked again.
    func testTryLaterBacksOffQuietlyAndHonoursRetryAfter() async throws {
        let relay = FakeRelay()
        let clock = Clock(1_800_000_000)
        let (a, _) = try make(.deviceCheck, relay: relay, now: { clock.value })
        relay.refuseNext = ["apple_unavailable"]
        do { try await a.attest(relay: relayURL) } catch {}
        let asked = relay.requests.count
        do {
            try await a.attest(relay: relayURL)
            XCTFail("asked again at once")
        } catch let e as AttestError { XCTAssertEqual(e, .appleUnavailable) }
        XCTAssertEqual(relay.requests.count, asked)
        clock.value += 31
        relay.refuseNext = ["identity_pool_full"]
        relay.retryAfter = 3600
        do { try await a.attest(relay: relayURL) } catch let e as AttestError { XCTAssertEqual(e, .poolFull) }
        clock.value += 600
        let waiting = await a.blocked(relay: relayURL)
        XCTAssertEqual(waiting, "identity_pool_full", "the relay's Retry-After, not the few minutes")
        clock.value += 3001
        relay.retryAfter = nil
        try await a.attest(relay: relayURL)
        let clear = await a.blocked(relay: relayURL)
        XCTAssertNil(clear)
    }

    /// bad_previous: the relay won't renew from the lm-attest kept; forget it and attest afresh, at once.
    func testBadPreviousForgetsTheStoredAttestAndAttestsAfresh() async throws {
        let relay = FakeRelay()
        relay.bits = 0
        let (a, _) = try make(.appAttest, relay: relay)
        try await a.attest(relay: relayURL)
        relay.refuseNext = ["bad_previous"]
        try await a.attest(relay: relayURL)
        XCTAssertNotNil(relay.attests[1]["previous"])
        XCTAssertNil(relay.attests[2]["previous"], "afresh")
        XCTAssertNotNil(relay.attests[2]["attestation"])
    }

    /// The attest client data binds the DeviceCheck token, the previous lm-attest and the voucher, exactly as sent.
    func testTheAttestClientDataBindsTokenPreviousAndVoucher() async throws {
        func h(_ s: String) -> String { Data(SHA256.hash(data: Data(s.utf8))).base64URL }
        let plain = String(decoding: DeviceAttestation.attestClientData(challenge: "c", did: "d", deviceCheck: "tok", previous: nil, voucher: nil),
                           as: UTF8.self)
        XCTAssertEqual(plain, "lm-attest:c:d:\(h("tok")):: ".trimmingCharacters(in: .whitespaces))
        let full = String(decoding: DeviceAttestation.attestClientData(challenge: "c", did: "d", deviceCheck: "tok", previous: "prev",
                                                                       voucher: ["email": .string("a@b.c"), "code": .string("123456")]), as: UTF8.self)
        XCTAssertEqual(full, "lm-attest:c:d:\(h("tok")):\(h("prev")):\(h("email:a@b.c:123456"))")
        let gw = String(decoding: DeviceAttestation.attestClientData(challenge: "c", did: "d", deviceCheck: "tok", previous: nil,
                                                                     voucher: ["gateway": .string("v")]), as: UTF8.self)
        XCTAssertEqual(gw, "lm-attest:c:d:\(h("tok"))::\(h("gateway:v"))")

        // What the app hashes is that, over what it sends.
        let relay = FakeRelay()
        relay.bits = 0
        let (a, apple) = try make(.appAttest, relay: relay)
        try await a.attest(relay: relayURL, voucher: ["email": .string("a@b.c"), "code": .string("123456")])
        let body = relay.attests[0]
        let expected = DeviceAttestation.attestClientData(challenge: body["challenge"]!.stringValue!, did: body["did"]!.stringValue!,
                                                          deviceCheck: body["deviceCheck"]!.stringValue!, previous: nil,
                                                          voucher: ["email": .string("a@b.c"), "code": .string("123456")])
        XCTAssertEqual(apple.attested.last, Data(SHA256.hash(data: expected)))
    }

    /// Apple's API failing some other way says "try again later", never its domain or code.
    func testAppleErrorsAreTryAgainLater() async throws {
        let relay = FakeRelay()
        let (a, apple) = try make(.appAttest, relay: relay)
        apple.failure = NSError(domain: "com.apple.devicecheck.error", code: 3, userInfo: nil)
        do {
            try await a.attest(relay: relayURL)
            XCTFail("attested")
        } catch let e as AttestError {
            XCTAssertEqual(e, .appleUnavailable)
            XCTAssertFalse(e.localizedDescription.contains("devicecheck"))
            XCTAssertEqual(e.localizedDescription, "This Mac isn't set up for use away from home yet. KrewBot finishes setting it up by itself.")
        }
    }

    /// The proof of work yields and stops when cancelled; more than this device does is "try again later".
    func testProofOfWorkIsCancellableAndCapped() async throws {
        let work = Task { try await ProofOfWork.solve(challenge: "c", subject: "s", bits: 40) }
        try await Task.sleep(nanoseconds: 50_000_000)
        work.cancel()
        do {
            _ = try await work.value
            XCTFail("solved 40 bits")
        } catch is CancellationError {}
        let relay = FakeRelay()
        relay.bits = DeviceAttestation.maxPowBits + 1
        let (a, _) = try make(.deviceCheck, relay: relay)
        do {
            try await a.attest(relay: relayURL)
            XCTFail("did the work")
        } catch let e as AttestError {
            XCTAssertEqual(e, .refused("too_much_work"))
            XCTAssertEqual(e.localizedDescription, "This Mac isn't set up for use away from home yet. KrewBot finishes setting it up by itself.")
        }
    }

    func testRenewalIsDueWithLessThan30DaysLeft() async throws {
        let relay = FakeRelay()
        let clock = Clock(Date().timeIntervalSince1970)
        let (a, _) = try make(.deviceCheck, relay: relay, now: { clock.value })
        try await a.attest(relay: relayURL)
        let due = await a.renewalDue(relay: relayURL)
        XCTAssertFalse(due)
        clock.value += 61 * 86_400
        let dueLater = await a.renewalDue(relay: relayURL)
        XCTAssertTrue(dueLater)
        await a.renewIfDue(relay: relayURL)
        XCTAssertEqual(relay.attests.count, 2)
        XCTAssertNotNil(relay.attests[1]["previous"])
    }

    /// Renewals spread out (0–14 days on the threshold) and a failed one backs off, kept in the store.
    func testRenewalJitterAndBackoffPersist() async throws {
        let relay = FakeRelay()
        let store = MemoryStore()
        let clock = Clock(Date().timeIntervalSince1970) // the fake relay's expiry counts from today too
        let (a, apple) = try make(.deviceCheck, relay: relay, store: store, now: { clock.value })
        try await a.attest(relay: relayURL)
        let first = await a.stored(relay: relayURL)
        let jitter = try XCTUnwrap(first?.renewJitterDays)
        XCTAssertTrue((0..<14).contains(jitter))
        clock.value += (90 - 29.5) * 86_400 // 29.5 days left: due whatever the jitter
        relay.refuse = "apple_unavailable"
        relay.retryAfter = 7200
        await a.renewIfDue(relay: relayURL)
        let tried = relay.attests.count
        XCTAssertEqual(tried, 2)
        // Another instance (a relaunch) over the same Keychain waits too: Retry-After's 2 hours, not the hour.
        let again = DeviceAttestation(identity: try .ephemeral(), apple: apple, store: store, post: { url, body in relay.post(url, body) },
                                      now: { clock.value })
        clock.value += 3700
        let waiting = await again.renewalDue(relay: relayURL)
        XCTAssertFalse(waiting)
        clock.value += 3600
        let due = await again.renewalDue(relay: relayURL)
        XCTAssertTrue(due)
        // The lm-attest still works meanwhile: a failed renewal doesn't block connects.
        let blocked = await again.blocked(relay: relayURL)
        XCTAssertNil(blocked)
    }

    func testBannedOrUnsupportedIsHomeOnlyAndNotAskedAgain() async throws {
        let relay = FakeRelay()
        let (a, apple) = try make(.appAttest, relay: relay)
        relay.refuse = "device_banned"
        do { try await a.attest(relay: relayURL) } catch {}
        let reason = await a.homeOnly(relay: relayURL)
        XCTAssertEqual(reason, "device_banned")
        // The hardware is banned: every relay.
        let elsewhere = await a.homeOnly(relay: URL(string: "wss://elsewhere.example.com")!)
        XCTAssertEqual(elsewhere, "device_banned")
        let asked = relay.requests.count
        do {
            try await a.attest(relay: relayURL)
            XCTFail("a banned device attested")
        } catch let e as AttestError { XCTAssertEqual(e, .banned) }
        XCTAssertEqual(relay.requests.count, asked, "the relay isn't asked again")
        let fields = await a.connectFields(relay: relayURL, nonce: "n")
        XCTAssertEqual(fields, ["attest": .string("")], "the field always goes, empty without an lm-attest (item 7)")

        // Unsupported is home only until Apple's service is there (an OS update), then it's asked again.
        let other = URL(string: "wss://other.example.com")!
        let (b, appleB) = try make(.appAttest, relay: relay)
        appleB.isSupported = false
        do { try await b.attest(relay: other) } catch {}
        let unsupported = await b.homeOnly(relay: other)
        XCTAssertEqual(unsupported, "attest_unsupported")
        appleB.isSupported = true
        relay.refuse = nil
        let again = await b.homeOnly(relay: other)
        XCTAssertNil(again)
        try await b.attest(relay: other)
    }

    /// Item 1: only the publisher's relays get Apple's material. Another relay: no DeviceCheck token, no App Attest,
    /// no email step; asked to attest, it's home only for this device (ATTEST=off relays still let it in).
    func testOnlyThePublishersRelaysGetApplesMaterial() async throws {
        let relay = FakeRelay()
        let other = URL(string: "wss://someone-elses-relay.example.com")!
        let (a, apple) = try make(.appAttest, relay: relay, allowed: { PublishedBuild.isPinned($0) })
        do {
            try await a.attest(relay: other)
            XCTFail("attested with another relay")
        } catch let e as AttestError { XCTAssertEqual(e, .notAllowed) }
        XCTAssertTrue(relay.requests.isEmpty)
        XCTAssertEqual(apple.keys, 0)
        let reason = await a.homeOnly(relay: other)
        XCTAssertEqual(reason, "relay_not_allowed")
        do {
            try await a.startEmail(relay: other, email: "lee@example.com")
            XCTFail("the email step went to another relay")
        } catch let e as AttestError { XCTAssertEqual(e, .notAllowed) }
        XCTAssertTrue(relay.requests.isEmpty)
        let fields = await a.connectFields(relay: other, nonce: "n")
        XCTAssertEqual(fields, ["attest": .string("")])
        // The publisher's, production and staging (by origin, wss or https).
        XCTAssertTrue(PublishedBuild.isPinned(URL(string: "wss://localmuse-relay.threenineosevenllc.workers.dev")!))
        // Staging's relay is krewbot-relay-staging; the old name is gone.
        XCTAssertTrue(PublishedBuild.isPinned(URL(string: "wss://krewbot-relay-staging.threenineosevenllc.workers.dev/")!))
        XCTAssertFalse(PublishedBuild.isPinned(URL(string: "wss://localmuse-relay-staging.threenineosevenllc.workers.dev/")!))
        XCTAssertTrue(PublishedBuild.isPinned(URL(string: "https://LOCALMUSE-relay.threenineosevenllc.workers.dev/v1/attest")!))
        XCTAssertFalse(PublishedBuild.isPinned(URL(string: "wss://localmuse-relay.threenineosevenllc.workers.dev.evil.com")!))
        XCTAssertFalse(PublishedBuild.isPinned(URL(string: "ws://localmuse-relay.threenineosevenllc.workers.dev")!))
        XCTAssertFalse(PublishedBuild.isPinned(URL(string: "wss://localmuse-relay.threenineosevenllc.workers.dev:444")!))
        // A test runner isn't an app: it reaches whichever relay it's pointed at.
        XCTAssertTrue(PublishedBuild.allowsAttestation(relay: other))
    }

    /// Item 18: a banned device asks once more about weekly; banned again, another week; lifted, it's attested.
    func testABanIsCheckedAgainAboutWeekly() async throws {
        let relay = FakeRelay()
        let clock = Clock(1_800_000_000)
        let (a, _) = try make(.deviceCheck, relay: relay, now: { clock.value }, random: { 1 })
        relay.refuse = "device_banned"
        do { try await a.attest(relay: relayURL) } catch {}
        clock.value += 7 * 86_400 + 1
        let stillBanned = await a.homeOnly(relay: relayURL)
        XCTAssertEqual(stillBanned, "device_banned", "the week's jitter (up to 10% more)")
        clock.value += 0.7 * 86_400
        let tryAgain = await a.homeOnly(relay: relayURL)
        XCTAssertNil(tryAgain)
        do { try await a.attest(relay: relayURL) } catch let e as AttestError { XCTAssertEqual(e, .banned) }
        let again = await a.homeOnly(relay: relayURL)
        XCTAssertEqual(again, "device_banned")
        clock.value += 8 * 86_400
        relay.refuse = nil
        try await a.attest(relay: relayURL)
        let lifted = await a.homeOnly(relay: URL(string: "wss://elsewhere.example.com")!)
        XCTAssertNil(lifted, "lifted: no relay keeps the ban")
    }

    /// Item 9: past the limit, the email step waits for the person; in the next month (UTC) plain attestation is
    /// tried again.
    func testPastTheLimitPlainAttestationIsTriedAgainNextMonth() async throws {
        let relay = FakeRelay()
        let clock = Clock(1_793_400_000) // 2026-10-30 (UTC)
        let (a, _) = try make(.deviceCheck, relay: relay, now: { clock.value })
        relay.refuse = "device_limit"
        do { try await a.attest(relay: relayURL) } catch {}
        let waiting = await a.needsEmail(relay: relayURL)
        XCTAssertTrue(waiting)
        clock.value += 2 * 86_400 // November
        let next = await a.needsEmail(relay: relayURL)
        XCTAssertFalse(next)
        relay.refuse = nil
        try await a.attest(relay: relayURL)
    }

    /// Past the limit, one plain attestation about daily (jittered, invisible): an operator's waiver reaches the
    /// device within a day; refused again, another day; the email step stays offered meanwhile.
    func testPastTheLimitPlainAttestationIsTriedAboutDaily() async throws {
        let relay = FakeRelay()
        let clock = Clock(1_800_000_000)
        let (a, _) = try make(.deviceCheck, relay: relay, now: { clock.value }, random: { 1 })
        relay.refuse = "device_limit"
        do { try await a.attest(relay: relayURL) } catch {}
        let first = await a.emailWaitRetryAt(relay: relayURL)
        XCTAssertEqual(first, 1_800_000_000 + 86_400 * 1.1)
        clock.value += 86_400
        let stillWaiting = await a.needsEmail(relay: relayURL)
        XCTAssertTrue(stillWaiting, "the day's jitter")
        clock.value += 0.1 * 86_400
        let due = await a.needsEmail(relay: relayURL)
        XCTAssertFalse(due)
        let asked = relay.attests.count
        do { try await a.attest(relay: relayURL) } catch let e as AttestError { XCTAssertEqual(e, .limit) }
        XCTAssertEqual(relay.attests.count, asked + 1, "one plain try")
        let again = await a.needsEmail(relay: relayURL)
        XCTAssertTrue(again, "refused again: another day")
        // The operator waived it: the next day's try goes through.
        clock.value += 1.1 * 86_400
        relay.refuse = nil
        try await a.attest(relay: relayURL)
        let open = await a.blocked(relay: relayURL)
        XCTAssertNil(open)
    }

    /// Item 13: waits after "try later" get jitter on top (up to 10% more).
    func testTryLaterWaitsGetJitter() async throws {
        let relay = FakeRelay()
        let clock = Clock(1_800_000_000)
        let (a, _) = try make(.deviceCheck, relay: relay, now: { clock.value }, random: { 0.5 })
        relay.refuseNext = ["identity_pool_full"]
        relay.retryAfter = 1000
        do { try await a.attest(relay: relayURL) } catch {}
        let at = await a.retryAt(relay: relayURL)
        XCTAssertEqual(at, 1_800_000_000 + 1050)
    }

    /// Apple's rule for App Attest keys: after serverUnavailable, attest the same key again; a key Apple attested
    /// can't be attested twice, so after the relay refused that attestation (or Apple called the key invalid), a
    /// new key. The pending key is kept in the Keychain across launches.
    func testAppAttestRetriesTheSameKeyOnlyWhileAppleHasntAttestedIt() async throws {
        let relay = FakeRelay()
        relay.bits = 0
        let clock = Clock(1_800_000_000)
        let store = MemoryStore()
        let apple = FakeApple(kind: .appAttest)
        let (a, _) = try make(.appAttest, relay: relay, store: store, apple: apple, now: { clock.value })
        apple.attestFailures = [AttestError.appleUnavailable]
        do { try await a.attest(relay: relayURL); XCTFail("attested") } catch let e as AttestError { XCTAssertEqual(e, .appleUnavailable) }
        XCTAssertEqual(apple.keys, 1)
        clock.value += 600
        let (relaunched, _) = try make(.appAttest, relay: relay, store: store, apple: apple, now: { clock.value })
        try await relaunched.attest(relay: relayURL)
        XCTAssertEqual(apple.keys, 1, "the same key")
        XCTAssertEqual(relay.attests.last?["keyId"], .string("key1"))

        // Apple attested key2, the relay refused it: key3 next.
        let other = URL(string: "wss://other.example.com")!
        relay.refuseNext = ["bad_attestation"]
        do { try await a.attest(relay: other); XCTFail("attested") } catch {}
        XCTAssertEqual(relay.attests.last?["keyId"], .string("key2"))
        try await a.attest(relay: other)
        XCTAssertEqual(relay.attests.last?["keyId"], .string("key3"))

        // An invalid key: a new one.
        let third = URL(string: "wss://third.example.com")!
        apple.attestFailures = [AttestError.refused("invalid_key")]
        do { try await a.attest(relay: third); XCTFail("attested") } catch {}
        try await a.attest(relay: third)
        XCTAssertEqual(relay.attests.last?["keyId"], .string("key5"))
    }

    /// A self-built app (design §4, "Self-built apps"): never asks Apple or the relay; home (or tailnet) only,
    /// on every relay, with words that point at the person's own tailnet.
    func testASelfBuiltAppIsNeverAttestedAndPointsAtTheTailnet() async throws {
        let relay = FakeRelay()
        let apple = FakeApple(kind: .appAttest)
        apple.published = false
        let (a, _) = try make(.appAttest, relay: relay, apple: apple)
        do {
            try await a.attest(relay: relayURL)
            XCTFail("a self-built app attested")
        } catch let e as AttestError { XCTAssertEqual(e, .selfBuilt) }
        let reason = await a.homeOnly(relay: URL(string: "wss://elsewhere.example.com")!)
        XCTAssertEqual(reason, "self_built")
        let blocked = await a.blocked(relay: relayURL)
        XCTAssertEqual(blocked, "self_built")
        XCTAssertTrue(relay.requests.isEmpty, "the relay isn't asked")
        XCTAssertEqual(apple.keys, 0, "nor Apple")
        let client = RelayClient(identity: try .ephemeral(), attestation: a)
        let end = await client.watch(RelayCredentials(relayURL: relayURL, aid: "a", assistantKey: try DeviceIdentity.ephemeral().signer.publicJWK,
                                                      pass: "p", deviceId: "d"))
        XCTAssertEqual(end, .refused("self_built"))
        XCTAssertTrue(AttestError.selfBuilt.errorDescription!.contains("over your own tailnet"))
        XCTAssertEqual(RelayError.refused("self_built").errorDescription, AttestError.selfBuiltMessage)
        XCTAssertEqual(AttestError(code: "self_built"), .selfBuilt)
        XCTAssertTrue(AttestError.homeOnlyCodes.contains("self_built"))
    }

    func testThePublishedBuildIsThePublishersTeamAndBundleID() {
        XCTAssertTrue(PublishedBuild.check(team: "6AQ67LPTC4", bundleID: "com.krewbot.ios"))
        XCTAssertTrue(PublishedBuild.check(team: "6AQ67LPTC4", bundleID: "com.krewbot.mac"))
        XCTAssertFalse(PublishedBuild.check(team: "ABCDE12345", bundleID: "com.krewbot.ios"), "another team")
        XCTAssertFalse(PublishedBuild.check(team: "6AQ67LPTC4", bundleID: "app.localmuse.ios"), "a Debug bundle ID")
        XCTAssertFalse(PublishedBuild.check(team: nil, bundleID: "com.krewbot.mac"), "ad-hoc signed")
        // A test runner isn't an app: not judged.
        XCTAssertFalse(PublishedBuild.isApp)
        XCTAssertTrue(PublishedBuild.isPublished)
    }

    struct FakeGateway: GatewayVouchers {
        let seen: Box
        func voucher(aid: String, did: String, proof: String, pass: String) async throws -> String {
            seen.value = [aid, did, pass]
            return "gw-voucher"
        }
    }

    final class Box: @unchecked Sendable { var value: [String] = [] }

    func testAHostedDevicePastTheLimitUsesItsGatewaysVoucher() async throws {
        let relay = FakeRelay()
        let identity = try DeviceIdentity.ephemeral()
        let a = DeviceAttestation(identity: identity, apple: FakeApple(kind: .appAttest), store: MemoryStore(),
                                  post: { url, body in relay.post(url, body) })
        let client = RelayClient(identity: identity, attestation: a)
        let seen = Box()
        try await client.attestWithGatewayVoucher(relayURL: relayURL, gatewayURL: URL(string: "https://gw.example.com")!, aid: "aid1",
                                                  admission: .pass("pass1"), vouchers: FakeGateway(seen: seen))
        XCTAssertEqual(seen.value, ["aid1", identity.did, "pass1"])
        XCTAssertEqual(relay.attests.last?["voucher"], .object(["gateway": .string("gw-voucher")]))
    }

    func testAHostedLinkCarriesItsGateway() throws {
        let key = try DeviceIdentity.ephemeral().signer.publicJWK
        let k = try JSONEncoder().encode(key).base64URL
        let link = "krewbot://pair?a=\(try key.keyId())&k=\(k)&t=ticket&s=sec&r=https://relay.example.com&g=https://gw.example.com"
        XCTAssertEqual(try RelayPairingLink(link: link).gatewayURL, URL(string: "https://gw.example.com"))
        XCTAssertNil(try RelayPairingLink(link: link.replacingOccurrences(of: "g=https", with: "g=http")).gatewayURL)
        // http only to this machine (as for the relay: tests).
        XCTAssertEqual(try RelayPairingLink(link: link.replacingOccurrences(of: "g=https://gw.example.com", with: "g=http://127.0.0.1:8080")).gatewayURL,
                       URL(string: "http://127.0.0.1:8080"))
    }

    final class Clock: @unchecked Sendable {
        var value: Double
        init(_ v: Double) { value = v }
    }
}
