// The UX review of 2026-11-22 (cloud features on the iPhone and the Mac): one test per behavior it found wrong.
import XCTest
@testable import LocalMuseCore

@MainActor
final class UXReviewTests: XCTestCase {
    override func tearDown() {
        Self.removeAccountItems()
        super.tearDown()
    }

    private func event(_ json: [String: Any]) throws -> EventEnvelope {
        try JSONDecoder().decode(EventEnvelope.self, from: JSONSerialization.data(withJSONObject: json))
    }

    private var creds: ServerCredentials {
        ServerCredentials(serverId: "s1", name: "Muse", token: "t", addresses: ["wss://192.0.2.1:47111"], fingerprint: "f", deviceId: "d1")
    }

    /// The goodbye is remembered and said, with nothing retried, also on the next launch.
    func testAnAssistantDeletedWithItsAccountIsSaidAndNotRetried() throws {
        let s = Session(credentials: creds)
        var saved: [ServerCredentials] = []
        s.saveCredentials = { saved.append($0) }
        s.apply(try event(["type": "server.deleted"]))
        XCTAssertEqual(s.state, .offline(.assistantDeleted))
        XCTAssertTrue(ConnectionError.assistantDeleted.needsPairing, "shown at once, no Just wait or Retry")
        XCTAssertEqual(s.describe(.assistantDeleted), "This assistant was deleted with its KrewBot account.")
        XCTAssertEqual(saved.last?.deleted, true)

        let again = Session(credentials: try XCTUnwrap(saved.last))
        var dials = 0
        again.dial = {
            dials += 1
            throw ConnectionError.unreachable("gone")
        }
        again.start()
        let deadline = Date().addingTimeInterval(2)
        while again.state != .offline(.assistantDeleted), Date() < deadline { RunLoop.main.run(until: Date().addingTimeInterval(0.02)) }
        XCTAssertEqual(again.state, .offline(.assistantDeleted))
        XCTAssertEqual(dials, 0, "the vanished assistant isn't knocked on")
        again.stop()
    }

    // MARK: - the account

    /// A stand-in accounts service, signed in with Apple: each other route answers what `answer` says.
    private func account(_ answer: @escaping @Sendable (String, [String: JSONValue]) throws -> RelayReply, patience: TimeInterval = 120) async throws -> KrewBotAccount {
        let signIn = #"{"token":"tok","code":"7Q4M-2XRT","email":null,"emailPrivate":true,"device":{"first":true,"approved":true},"autoJoin":false,"root":"r"}"#
        final class Signing: @unchecked Sendable { var done = false }
        let signing = Signing()
        let a = KrewBotAccount(service: AccountService(base: URL(string: "http://127.0.0.1:1")!, post: { url, body in
            if url.path == "/v1/account/apple" {
                let id = "req"
                return RelayReply(200, try JSONEncoder().encode(["request": JSONValue.string(id),
                                                                 "result": .string(try AccountTests.seal(signIn, to: body["key"]!, requestId: id))]))
            }
            // The sign-in's own status read is left unanswered: the routes under test start after it.
            if url.path == "/v1/account/status", !signing.done { return Self.refused(503, "unavailable") }
            return try answer(url.path, body)
        }, patience: patience), keychainAccount: "krewbot-account-test-\(UUID().uuidString)",
                               apple: { n in AppleCredential(identityToken: "apple-\(n)", authorizationCode: "c", user: "u") },
                               identity: DeviceIdentity.ephemeral)
        let identity = try DeviceIdentity.ephemeral()
        a.identity = { identity }
        try await a.signIn()
        signing.done = true
        return a
    }

    private nonisolated static func refused(_ status: Int, _ code: String) -> RelayReply { RelayReply(status, Data(#"{"error":"\#(code)"}"#.utf8)) }

    private func refusal(_ work: () async throws -> Void) async -> String? {
        do { try await work(); return nil } catch { return error.localizedDescription }
    }

    private var statusPlain: Data {
        get throws {
            let v = try JSONSerialization.jsonObject(with: Data(contentsOf: FixtureTests.dir.appendingPathComponent("cloud/account-result.json"))) as! [String: Any]
            return Data(((v["status"] as! [String: Any])["plain"] as! String).utf8)
        }
    }

    /// The shared codes say what happened on every route; the codes keep their own words.
    func testSharedRefusalsAreWordedForEveryRoute() async throws {
        XCTAssertEqual(AccountError.refused("try_later").errorDescription, "KrewBot didn't answer in time. Try again in a minute.")
        XCTAssertEqual(AccountError.refused("rate_limited").errorDescription, "Too many tries for now. Wait a few minutes and try again.")
        let busy = try await account { _, _ in Self.refused(429, "rate_limited") }
        let status = await refusal { try await busy.refresh() }
        XCTAssertEqual(status, "Too many tries for now. Wait a few minutes and try again.")
        XCTAssertTrue(busy.signedIn, "a busy service signs no one out")
    }

    /// A deletion still under way past the usual wait is waited for, never shown as a failure. It's confirmed
    /// with a new Apple sheet.
    func testADeletionStillUnderWayIsWaitedFor() async throws {
        final class Count: @unchecked Sendable { var asks = 0; var token: String? }
        let count = Count()
        let a = try await account({ path, body in
            switch path {
            case "/v1/account/delete":
                count.token = body["identityToken"]?.stringValue
                return RelayReply(202, Data(#"{"request":"r1","secret":"s1"}"#.utf8))
            default:
                count.asks += 1
                return count.asks < 5 ? RelayReply(202, Data(#"{"request":"r1","secret":"s1"}"#.utf8))
                    : RelayReply(200, Data(#"{"request":"r1","result":{}}"#.utf8))
            }
        }, patience: 0)
        try await a.delete()
        XCTAssertEqual(count.asks, 5, "asked until it was done, past the usual patience")
        XCTAssertEqual(count.token?.hasPrefix("apple-"), true)
        XCTAssertTrue(a.deleted)
        XCTAssertFalse(a.signedOutElsewhere, "deleted here, by the person")
    }

    /// A token revoked elsewhere (Remove on another device) goes at once, and the page says why.
    func testSignedOutElsewhereIsForgottenAndSaid() async throws {
        let a = try await account { _, _ in Self.refused(400, "signed_out") }
        XCTAssertTrue(a.signedIn)
        try await a.refresh()
        XCTAssertFalse(a.signedIn, "the sign-in shows instead")
        XCTAssertTrue(a.signedOutElsewhere)
        let mine = try await account { _, _ in RelayReply(200, Data(#"{"request":"r","result":{}}"#.utf8)) }
        try await mine.signOut()
        XCTAssertFalse(mine.signedIn)
        XCTAssertFalse(mine.signedOutElsewhere, "signed out here: nothing to explain")
    }

    /// Reset on this iPhone (TestFlight, 2026-12-01): signed out here even when the cloud can't be reached.
    func testResetSignsOutHereWithoutTheCloud() async throws {
        let a = try await account { _, _ in throw URLError(.notConnectedToInternet) }
        var left: Set<String>?
        a.onLeft = { left = $0 }
        await a.signOutHere()
        XCTAssertFalse(a.signedIn)
        XCTAssertNotNil(left, "the app forgets what it reached through the account")
    }

        /// No "relay" in the features, and the deletion's refusal has a subject.
    func testAccountWordsNameNoInternals() throws {
        var s = try JSONDecoder().decode(AccountStatus.self, from: statusPlain)
        s.features.moveToCloud = true
        XCTAssertEqual(s.enabledFeatures, ["Move to the cloud"])
        XCTAssertEqual(AccountError.refused("deleted").errorDescription, "That KrewBot account was deleted.")
    }

    /// The cap only while the relay enforces it, pluralized, counting the account's own assistant.
    func testTheDeviceLineShowsTheCapOnlyWhileItsEnforced() throws {
        var s = try JSONDecoder().decode(AccountStatus.self, from: statusPlain)
        s.maxDevices = MaxDevices(mac: 2, mobile: 2)
        XCTAssertEqual(s.devicesText(capEnforced: false), "2 devices")
        XCTAssertEqual(s.devicesText(capEnforced: true), "2 in use · 2 Macs and 2 iPhones or iPads per assistant")
        s.hosted = []
        XCTAssertNil(s.devicesText(capEnforced: false), "no hosted assistant, no cap: nothing to say")
        s.maxDevices = MaxDevices(mac: 1, mobile: 1)
        XCTAssertEqual(s.devicesText(capEnforced: true), "1 Mac and 1 iPhone or iPad per assistant")
    }

    /// This month's hours with their reset day, and a singular.
    func testHostedHoursSayWhenTheyReset() throws {
        let h = AccountStatus.Hosted(aid: "a", devices: 1, uptimeHours: 12.5, uptimeBudgetHours: 100)
        let midMonth = Date(timeIntervalSince1970: 1_795_000_000) // 2026-11-18
        XCTAssertEqual(h.hoursText(now: midMonth, locale: Locale(identifier: "en_US")), "12.5 of 100 hours · resets Dec 1")
        let one = AccountStatus.Hosted(aid: "a", devices: 1, uptimeHours: 1, uptimeBudgetHours: 1)
        XCTAssertEqual(one.hoursText(now: midMonth, locale: Locale(identifier: "en_US")), "1 of 1 hour · resets Dec 1")
    }

    /// A message not sent for the monthly limit offers no Retry.
    func testTheMonthlyLimitOffersNoRetry() {
        let limit = RelayError.monthlyLimitText(Date(timeIntervalSince1970: 1_796_083_200), locale: Locale(identifier: "en_US"))
        XCTAssertEqual(limit, "Monthly limit reached. Resets on Dec 1.")
        var m = OutgoingMessage(id: "m", chatId: "c", text: "hi", attachments: [], createdAt: Date(), status: .failed(reason: limit))
        XCTAssertTrue(m.isMonthlyLimit)
        m.status = .failed(reason: Session.couldntStartText)
        XCTAssertFalse(m.isMonthlyLimit)
    }


    /// A hosted assistant's devices sign in with Apple, or are added with Add device on a paired Mac (through
    /// the relay); every device lost is a note to support.
    @MainActor
    func testAHostedAssistantAddsLaterDevicesFromAPairedMacAndALostOneAsksSupport() {
        let s = Session(credentials: creds)
        s.hostedForTests = true
        #if os(macOS)
        XCTAssertTrue(s.canPairDevices, "Add device on a hosted assistant too")
        #else
        XCTAssertFalse(s.canPairDevices, "an iPhone adds no devices, hosted or not")
        #endif
        XCTAssertEqual(AttestError.lostOnlyDevice, "Lost every device signed in to your KrewBot account? Write to info@krewbot.com.")
    }

    /// A hosted assistant's forgotten passcode names where to write: support resets it (there's no machine of theirs).
    func testAHostedForgottenPasscodeNamesTheSupportAddress() {
        XCTAssertEqual(AttestError.hostedPasscodeReset, "Contact KrewBot support at info@krewbot.com to reset your passcode.")
    }
}
