// Pairing polish (UX 11–13): the QR's countdown and refresh rules, which links carry the relay route, the
// spent-code wording, and Cancel stopping a pairing that's waiting on an address.
import XCTest
@testable import LocalMuseCore

final class PairingTests: XCTestCase {
    func testTheCountdownRoundsUpAndStopsAtZero() {
        let now = Date(timeIntervalSince1970: 1_000)
        XCTAssertEqual(PairingCodeTimer.countdown(until: now.addingTimeInterval(300), now: now), "5:00")
        XCTAssertEqual(PairingCodeTimer.countdown(until: now.addingTimeInterval(6.2), now: now), "0:07")
        XCTAssertEqual(PairingCodeTimer.countdown(until: now.addingTimeInterval(-3), now: now), "0:00")
        XCTAssertTrue(PairingCodeTimer.expired(now, now: now))
        XCTAssertFalse(PairingCodeTimer.expired(now.addingTimeInterval(1), now: now))
    }

    func testAnExpiredCodeIsReplacedByItselfOnlyAFewTimesAndNeverBehindTheKeypad() {
        XCTAssertTrue(PairingCodeTimer.refreshesByItself(after: 0, passcodeSet: false))
        XCTAssertTrue(PairingCodeTimer.refreshesByItself(after: PairingCodeTimer.autoRefreshes - 1, passcodeSet: false))
        XCTAssertFalse(PairingCodeTimer.refreshesByItself(after: PairingCodeTimer.autoRefreshes, passcodeSet: false))
        XCTAssertFalse(PairingCodeTimer.refreshesByItself(after: 0, passcodeSet: true))
    }

    func testTheDeviceThatPairedIsTheNewOneNotTheHost() {
        let d = { (id: String, host: Bool) in
            Device(id: id, name: "Device \(id)", platform: host ? .mac : .iphone, isHost: host, pairedAt: 0, lastSeenAt: nil, connected: true, relay: nil)
        }
        XCTAssertNil(PairingCodeTimer.newlyPaired([d("a", false), d("h", true)], knownBefore: ["a"]))
        XCTAssertEqual(PairingCodeTimer.newlyPaired([d("a", false), d("h", true), d("b", false)], knownBefore: ["a"])?.id, "b")
        XCTAssertNil(PairingCodeTimer.newlyPaired([d("h2", true)], knownBefore: []))
    }

    func testOnlyALinkWithTheRelayHalfCarriesTheRelayRoute() throws {
        let payload = #"{"v":1,"serverId":"s","name":"Muse","addresses":["wss://192.168.1.2:47111"],"fingerprint":"ab","code":"c"}"#
        let d = Data(payload.utf8).base64EncodedString().replacingOccurrences(of: "+", with: "-").replacingOccurrences(of: "/", with: "_")
            .replacingOccurrences(of: "=", with: "")
        let direct = try PairingLink(link: "krewbot://pair?d=\(d)")
        XCTAssertFalse(direct.carriesRelayRoute)
        XCTAssertEqual(direct.assistantName, "Muse")
    }

    func testSpentCodesSayWhatToDo() {
        XCTAssertTrue(PairingError.codeSpent.localizedDescription.contains("Devices → Add device"))
        XCTAssertTrue(PairingError.codeSpent.localizedDescription.contains("krewbot pair"))
        XCTAssertEqual(PairingError.notAPairingLink.localizedDescription, "That isn't a KrewBot code.")
        XCTAssertEqual(Pairing.spentCodes, ["bad_pass", "bad_secret", "expired", "rejected"])
    }

    /// The relay's codes in plain words; a failed key proof points at the clock.
    func testRelayCodesAreSaidPlainly() {
        XCTAssertEqual(RelayError.refused("bad_proof").localizedDescription, "Check this device's date and time is set automatically, then try again.")
        XCTAssertEqual(RelayError.refused("unknown_assistant").localizedDescription, "This assistant isn't available. Check your KrewBot account.")
        XCTAssertFalse(RelayError.refused("expired").localizedDescription.contains("in a moment"))
        for e in [RelayError.timedOut, .closed("x"), .badRelayURL, .turnSkipped, .refused("unavailable"), .noTurn] {
            XCTAssertFalse(e.localizedDescription.lowercased().contains("relay"), "\(e)")
            XCTAssertFalse(e.localizedDescription.contains("TURN"), "\(e)")
        }
    }

    func testCancelStopsAPairingWaitingOnAnAddress() async throws {
        // An address that never answers (TEST-NET-1): each would wait 8 s.
        let payload = #"{"v":1,"serverId":"s","name":"Muse","addresses":["wss://192.0.2.1:47111","wss://192.0.2.2:47111"],"fingerprint":"ab","code":"c"}"#
        let p = try JSONDecoder().decode(PairingPayload.self, from: Data(payload.utf8))
        let started = Date()
        let task = Task { try await Pairing.pair(p, deviceName: "Test", platform: .iphone) }
        try await Task.sleep(nanoseconds: 300_000_000)
        task.cancel()
        do {
            _ = try await task.value
            XCTFail("paired")
        } catch {
            XCTAssertTrue(error is CancellationError, "\(error)")
        }
        XCTAssertLessThan(Date().timeIntervalSince(started), 3)
    }

    /// A hosted assistant's first boot outlasted the relay's 15 s wake hold on staging: pairing asks again while it's
    /// `asleep` (the person sees nothing), and stops at once for the monthly limit or any other refusal.
    func testPairingAsksAgainWhileTheAssistantIsWaking() async throws {
        actor Count { var n = 0; func next() -> Int { n += 1; return n } }
        let tries = Count()
        let got = try await Pairing.whileWaking(budget: 5, pause: 0.01) { () async throws -> String in
            if await tries.next() < 3 { throw RelayError.refused("asleep") }
            return "paired"
        }
        XCTAssertEqual(got, "paired")
        let n = await tries.n
        XCTAssertEqual(n, 3)

        let limit = Count()
        do {
            _ = try await Pairing.whileWaking(budget: 5, pause: 0.01) { () async throws -> String in
                _ = await limit.next()
                throw RelayError.monthlyLimit(resetsAt: Date())
            }
            XCTFail("the monthly limit was asked again")
        } catch RelayError.monthlyLimit {}
        let l = await limit.n
        XCTAssertEqual(l, 1)

        do {
            _ = try await Pairing.whileWaking(budget: 0.1, pause: 0.02) { () async throws -> String in throw RelayError.refused("asleep") }
            XCTFail("asked past the budget")
        } catch RelayError.refused(let code) { XCTAssertEqual(code, "asleep") }
    }

    func testATailnetCodeThatCantBeReachedSaysTurnOnTailscale() async throws {
        // No code works on the home network only (2026-11-21): one without the relay route has the Tailscale name.
        let decode = { (addresses: String) in
            try JSONDecoder().decode(PairingPayload.self, from: Data(#"{"v":1,"serverId":"s","name":"Muse","addresses":[\#(addresses)],"fingerprint":"ab","code":"c"}"#.utf8))
        }
        do {
            _ = try await Pairing.pair(try decode(#""wss://127.0.0.1:1","wss://muse.tail0000.ts.net:1""#), deviceName: "Test", platform: .iphone)
            XCTFail("paired")
        } catch {
            XCTAssertEqual(error.localizedDescription, "Couldn't reach Muse. Turn on Tailscale on this iPhone, signed in to the same account, and try again.")
        }
        do {
            _ = try await Pairing.pair(try decode(#""wss://127.0.0.1:1""#), deviceName: "Test", platform: .iphone)
            XCTFail("paired")
        } catch {
            XCTAssertEqual(error as? PairingError, .unreachable)
        }
    }

    func testTheMacsJoinIsTriedNowOnlyWhenItCouldntReachAppleOrTheRelay() throws {
        func status(_ json: String) throws -> RelayStatus { try JSONDecoder().decode(RelayStatus.self, from: Data(json.utf8)) }
        let failed = { (code: String) in #"{"url":"wss://r","aid":"a","link":"off","byDevice":true,"retry":{"at":1,"error":"\#(code)"}}"# }
        XCTAssertTrue(try status(failed("unavailable")).joinCanBeTriedNow)
        XCTAssertTrue(try status(failed("apple_unavailable")).joinCanBeTriedNow)
        for code in ["identity_pool_full", "device_limit", "device_banned", "bad_token", "assistant_banned"] {
            XCTAssertFalse(try status(failed(code)).joinCanBeTriedNow, code) // waits the relay named, or can't work
        }
        XCTAssertFalse(try status(#"{"url":"wss://r","aid":"a","link":"off","byDevice":true}"#).joinCanBeTriedNow) // under way
        XCTAssertFalse(try status(#"{"url":"wss://r","aid":"a","link":"ready","registeredBy":"device","retry":{"at":1,"error":"unavailable"}}"#).joinCanBeTriedNow) // joined
        // Past the month's limit: a KrewBot account the Mac is signed in to can vouch for it, so it can try again.
        XCTAssertTrue(try status(failed("device_limit")).pastMonthlyLimit)
        for code in ["unavailable", "device_banned", "bad_token"] { XCTAssertFalse(try status(failed(code)).pastMonthlyLimit, code) }
        XCTAssertFalse(try status(#"{"url":"wss://r","aid":"a","link":"ready","registeredBy":"device","retry":{"at":1,"error":"device_limit"}}"#).pastMonthlyLimit)
    }

    @MainActor
    func testARefusedVoucherIsntOfferedAgain() async throws {
        // Relay without vouchers yet, account out of them, suspended: Try again stops, the tailnet stays.
        for refusal: Error in [AccountError.refused("suspended"), AccountError.deviceLimit(limit: 3, resetsAt: Date()),
                               ConnectionError.rpc(code: RelayPassErrors.deviceLimit, message: "x")] {
            let s = Session(credentials: ServerCredentials(serverId: "s", name: "Muse", token: "t", addresses: ["ws://127.0.0.1:1"], fingerprint: "f"))
            let past = try JSONDecoder().decode(RelayStatus.self, from: Data(#"{"url":"wss://r","aid":"a","link":"off","byDevice":true,"retry":{"at":1,"error":"device_limit"}}"#.utf8))
            XCTAssertTrue(s.canJoinRelayNow(past, signedIn: true))
            do {
                _ = try await s.joinRelayNow(past) { _ in throw refusal }
                XCTFail("joined")
            } catch {}
            XCTAssertFalse(s.canJoinRelayNow(past, signedIn: true), "\(refusal)")
        }
    }

    @MainActor
    func testAFlakyVouchedJoinStillOffersTheVoucher() async throws {
        // Offline after wake, the server restarting, KrewBot unreachable: not a refusal, so Try again stays.
        let s = Session(credentials: ServerCredentials(serverId: "s", name: "Muse", token: "t", addresses: ["ws://127.0.0.1:1"], fingerprint: "f"))
        let past = try JSONDecoder().decode(RelayStatus.self, from: Data(#"{"url":"wss://r","aid":"a","link":"off","byDevice":true,"retry":{"at":1,"error":"device_limit"}}"#.utf8))
        for error: Error in [URLError(.notConnectedToInternet), ConnectionError.rpc(code: RelayPassErrors.tryLater, message: "x"),
                             AccountError.unreachable] {
            _ = try? await s.joinRelayNow(past) { _ in throw error }
            XCTAssertTrue(s.canJoinRelayNow(past, signedIn: true), "\(error)")
        }
    }

    /// A plain ws:// address is used only on this device: elsewhere the token would go in the clear, unpinned.
    func testPlainAddressesOnlyOnThisDevice() {
        let c = ServerCredentials(serverId: "s", name: "KrewBot", token: "t", addresses: ["ws://192.168.1.20:7777", "http://mac.local:7777", "ws://127.0.0.1:7777", "wss://192.168.1.20:7777"], fingerprint: "f")
        XCTAssertEqual(c.endpoints.map(\.url.absoluteString), ["ws://127.0.0.1:7777", "wss://192.168.1.20:7777"])
    }
}
