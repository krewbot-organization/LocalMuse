// Which route a Session takes (Routing), and which kind of pairing link a pasted, scanned or clicked link is.
import XCTest
@testable import LocalMuseCore

final class RoutingTests: XCTestCase {
    /// What each dialer was asked, in order.
    actor Log {
        var calls: [String] = []
        func add(_ s: String) { calls.append(s) }
    }

    let lan = Endpoint(url: URL(string: "wss://192.168.1.20:47111")!, token: "tok", pinnedFingerprint: "ab")
    let tailnet = Endpoint(url: URL(string: "wss://krewbot1.tail.ts.net")!, token: "tok", pinnedFingerprint: nil)

    func relayCreds() throws -> RelayCredentials {
        let assistant = try DeviceIdentity.ephemeral()
        return RelayCredentials(relayURL: URL(string: "https://relay.example.com")!, aid: assistant.did,
                                assistantKey: assistant.signer.publicJWK, pass: "PASS", deviceId: "dev")
    }

    func testADirectRouteThatWorksIsUsed() async throws {
        let log = Log()
        let route = try await Routing.connect(endpoints: [lan, tailnet], relay: relayCreds(), direct: { e, timeout in
            await log.add("direct \(e.url.host!) \(timeout)")
            return "direct"
        }, relay: { _ in
            await log.add("relay")
            return "relay"
        }, close: { _ in })
        XCTAssertEqual(route, "direct")
        let calls = await log.calls
        XCTAssertFalse(calls.contains("relay"), "a home that answers is never asked through the relay")
        XCTAssertTrue(calls.allSatisfy { $0.hasSuffix(" \(Routing.directTimeoutBeforeRelay)") })
    }

    func testWhenNoDirectAddressAnswersTheRelayIsUsed() async throws {
        let log = Log()
        let route = try await Routing.connect(endpoints: [lan, tailnet], relay: relayCreds(), direct: { e, _ -> String in
            await log.add("direct \(e.url.host!)")
            throw ConnectionError.unreachable("no")
        }, relay: { r in
            await log.add("relay \(r.pass)")
            return "relay"
        }, close: { _ in })
        XCTAssertEqual(route, "relay")
        let calls = await log.calls
        XCTAssertEqual(Set(calls.prefix(2)), ["direct 192.168.1.20", "direct krewbot1.tail.ts.net"])
        XCTAssertEqual(calls.dropFirst(2), ["relay PASS"], "once, as soon as both have failed")
    }

    /// A route that connects after `seconds`, or stops waiting when it's cancelled.
    func after(_ seconds: Double, _ name: String, _ log: Log) async throws -> String {
        do { try await Task.sleep(nanoseconds: UInt64(seconds * 1_000_000_000)) } catch {
            await log.add("cancelled \(name)")
            throw error
        }
        return name
    }

    /// A slow home address doesn't hold up the next one, nor, past its head start, the relay. What loses is cancelled.
    func testTheFirstRouteToConnectWins() async throws {
        let log = Log()
        let quickTailnet = try await Routing.connect(endpoints: [lan, tailnet], relay: relayCreds(), headStart: 5, direct: { [self] e, _ in
            try await after(e == lan ? 30 : 0.05, e.url.host!, log)
        }, relay: { _ in "relay" }, close: { _ in })
        XCTAssertEqual(quickTailnet, "krewbot1.tail.ts.net")

        let away = try await Routing.connect(endpoints: [lan, tailnet], relay: relayCreds(), headStart: 0.1, direct: { [self] e, _ in
            try await after(30, e.url.host!, log)
        }, relay: { _ in "relay" }, close: { _ in })
        XCTAssertEqual(away, "relay")

        // The relay is under way, and home answers first.
        let slowHome = try await Routing.connect(endpoints: [lan], relay: relayCreds(), headStart: 0.05, direct: { [self] _, _ in
            try await after(0.4, "direct", log)
        }, relay: { [self] _ in try await after(30, "relay", log) }, close: { _ in })
        XCTAssertEqual(slowHome, "direct")
        try await Task.sleep(nanoseconds: 200_000_000)
        let calls = await log.calls
        XCTAssertEqual(calls.sorted(), ["cancelled 192.168.1.20", "cancelled 192.168.1.20", "cancelled krewbot1.tail.ts.net", "cancelled relay"])
    }

    /// A loser that connects anyway (it was past cancelling) is closed, once; the winner never is.
    func testAConnectionThatComesTooLateIsClosed() async throws {
        let closed = expectation(description: "closed")
        let log = Log()
        let route = try await Routing.connect(endpoints: [lan], relay: relayCreds(), headStart: 0, direct: { _, _ in
            await withCheckedContinuation { c in DispatchQueue.global().asyncAfter(deadline: .now() + 0.3) { c.resume() } }
            return "direct"
        }, relay: { _ in "relay" }, close: { late in
            Task { await log.add(late); closed.fulfill() }
        })
        XCTAssertEqual(route, "relay")
        await fulfillment(of: [closed], timeout: 5)
        let calls = await log.calls
        XCTAssertEqual(calls, ["direct"])
    }

    /// The relay saying no doesn't end it while home may still answer, and "removed" from home wins over the relay's no.
    func testTheRelaysNoWaitsForHome() async throws {
        let log = Log()
        let route = try await Routing.connect(endpoints: [lan], relay: relayCreds(), headStart: 0, direct: { [self] _, _ in
            try await after(0.2, "direct", log)
        }, relay: { _ -> String in throw RelayError.refused("bad_pass") }, close: { _ in })
        XCTAssertEqual(route, "direct")
        do {
            _ = try await Routing.connect(endpoints: [lan], relay: relayCreds(), headStart: 0, direct: { [self] _, _ -> String in
                _ = try await after(0.2, "direct", log)
                throw ConnectionError.deviceRemoved
            }, relay: { _ -> String in throw RelayError.timedOut }, close: { _ in })
            XCTFail("connected")
        } catch let e as ConnectionError { XCTAssertEqual(e, .deviceRemoved) }
    }

    /// Cancelled as a whole (a newer start, a stop): over at once.
    func testCancellingEndsEveryRoute() async throws {
        let log = Log()
        let creds = try relayCreds()
        let task = Task { [self] in
            try await Routing.connect(endpoints: [lan, tailnet], relay: creds, headStart: 0, direct: { [self] _, _ in
                try await after(30, "direct", log)
            }, relay: { [self] _ in try await after(30, "relay", log) }, close: { _ in })
        }
        try await Task.sleep(nanoseconds: 200_000_000)
        let began = Date()
        task.cancel()
        do { _ = try await task.value; XCTFail("connected") } catch { XCTAssertTrue(error is CancellationError, "\(error)") }
        XCTAssertLessThan(Date().timeIntervalSince(began), 2)
    }

    /// The Mac running the server goes through its own address, never the network's.
    func testThisDevicesOwnAddressGoesFirst() async throws {
        let log = Log()
        let own = Endpoint(url: URL(string: "ws://127.0.0.1:47110")!, token: "tok", pinnedFingerprint: nil)
        let route = try await Routing.connect(endpoints: [own, lan], relay: nil, direct: { e, _ in
            await log.add(e.url.host!)
            return e.url.host!
        }, relay: { _ in "relay" }, close: { _ in })
        XCTAssertEqual(route, "127.0.0.1")
        let calls = await log.calls
        XCTAssertEqual(calls, ["127.0.0.1"])
    }

    func testARelayOnlyRecordNeverTriesDirect() async throws {
        let relay = try relayCreds()
        let creds = ServerCredentials(serverId: "s", name: "Muse", token: "", addresses: ["wss://192.168.1.20:47111"], fingerprint: "",
                                      relay: relay)
        XCTAssertTrue(creds.relayOnly)
        XCTAssertEqual(creds.endpoints, [], "no token, so no direct route even with an address")
        let log = Log()
        let route = try await Routing.connect(endpoints: creds.endpoints, relay: creds.relay, direct: { _, _ in
            await log.add("direct")
            return "direct"
        }, relay: { _ in "relay" }, close: { _ in })
        XCTAssertEqual(route, "relay")
        let calls = await log.calls
        XCTAssertEqual(calls, [])
    }

    func testWithoutARelayDirectGetsTheFullTimeoutAndItsError() async throws {
        let log = Log()
        do {
            _ = try await Routing.connect(endpoints: [lan], relay: nil, direct: { _, timeout -> String in
                await log.add("\(timeout)")
                throw ConnectionError.certificateMismatch
            }, relay: { _ in "relay" }, close: { _ in })
            XCTFail("connected")
        } catch let e as ConnectionError { XCTAssertEqual(e, .certificateMismatch) }
        let calls = await log.calls
        XCTAssertEqual(calls, ["\(Routing.directTimeout)"])
    }

    func testARemovedDeviceDoesNotFallBackToTheRelay() async throws {
        let log = Log()
        do {
            _ = try await Routing.connect(endpoints: [lan, tailnet], relay: relayCreds(), direct: { _, _ -> String in
                throw ConnectionError.deviceRemoved
            }, relay: { _ in
                await log.add("relay")
                return "relay"
            }, close: { _ in })
            XCTFail("connected")
        } catch let e as ConnectionError { XCTAssertEqual(e, .deviceRemoved) }
        let calls = await log.calls
        XCTAssertEqual(calls, [])
    }

    func testTheRelaysNoBecomesTheAppsError() async throws {
        func outcome(_ e: RelayError) async throws -> ConnectionError? {
            do {
                _ = try await Routing.connect(endpoints: [], relay: relayCreds(), direct: { _, _ in "direct" }, relay: { _ -> String in throw e }, close: { _ in })
                return nil
            } catch let c as ConnectionError { return c }
        }
        // Only these mean pair again (the Session stops trying): the pass doesn't check out, the device is
        // unknown to the assistant, the pairing secret was wrong.
        for code in ["bad_pass", "unknown_device", "bad_secret"] {
            let e = try await outcome(.refused(code))
            XCTAssertEqual(e, .unauthorized, code)
        }
        // A slow wake (timeout), no room (busy, too_many), an older assistant's or relay's bare no (rejected), a
        // channel that closed before its hello was answered (no_hello), and anything else: retried.
        for code in ["timeout", "busy", "too_many", "rejected", "no_hello", "asleep", "resting", "rate_limited", "expired", "bad_proof", "new_code"] {
            let e = try await outcome(.refused(code))
            XCTAssertEqual(e, .relayUnreachable(RelayError.refused(code).localizedDescription), code)
            let shown = RelayError.refused(code).localizedDescription
            XCTAssertFalse(shown.contains("(\(code))") || shown.contains("_"), "no raw code shown for \(code): \(shown)")
        }
        let timedOut = try await outcome(.timedOut)
        XCTAssertEqual(timedOut, .relayUnreachable(RelayError.timedOut.localizedDescription))
    }

    /// The relay's ice said it had no TURN (`turn`: limited or unavailable) and ICE didn't connect with STUN
    /// alone: the app says to try Wi-Fi, and it's retried (slowly), never a reason to pair again.
    func testNoTurnIsTryWiFiAndRetried() async throws {
        XCTAssertEqual(RelayAttempt.withoutTurn(.closed("connection failed"), turn: "limited", peerStarted: true), .noTurn)
        XCTAssertEqual(RelayAttempt.withoutTurn(.timedOut, turn: "unavailable", peerStarted: true), .noTurn)
        // With TURN, or before the peer started, or a refusal: as it was.
        XCTAssertEqual(RelayAttempt.withoutTurn(.closed("connection failed"), turn: nil, peerStarted: true), .closed("connection failed"))
        XCTAssertEqual(RelayAttempt.withoutTurn(.timedOut, turn: "limited", peerStarted: false), .timedOut)
        XCTAssertEqual(RelayAttempt.withoutTurn(.refused("bad_pass"), turn: "limited", peerStarted: true), .refused("bad_pass"))
        XCTAssertEqual(RelayAttempt.withoutTurn(.timedOut, turn: "something-new", peerStarted: true), .timedOut)

        do {
            _ = try await Routing.connect(endpoints: [], relay: relayCreds(), direct: { _, _ in "direct" },
                                          relay: { _ -> String in throw RelayError.noTurn }, close: { _ in })
            XCTFail("connected")
        } catch let e as ConnectionError {
            XCTAssertEqual(e, .noTurn)
            XCTAssertFalse(e.needsPairing)
            XCTAssertEqual(e.localizedDescription, "This network won't let your device connect directly. Try another Wi-Fi or mobile data; KrewBot keeps trying.")
        }
    }

    /// Connect mode starts its built-in Tailscale only for a server on a tailnet.
    func testOnlyATailnetServerNeedsTheBuiltInTailscale() {
        let home = ServerCredentials(serverId: "s", name: "Muse", token: "t", addresses: ["wss://192.168.1.20:47111"], fingerprint: "ab")
        XCTAssertFalse(home.reachesTailnet)
        var tailnet = home
        tailnet.addresses.append("wss://krewbot1.tail.ts.net")
        XCTAssertTrue(tailnet.reachesTailnet)
    }

    /// After noTurn: minutes, growing to about an hour, jittered (half to all of each step).
    func testNoTurnWaitsLongWithJitter() {
        XCTAssertEqual(Routing.noTurnDelay(attempt: 0, random: 0), 60)
        XCTAssertEqual(Routing.noTurnDelay(attempt: 0, random: 1), 120)
        XCTAssertEqual(Routing.noTurnDelay(attempt: 1, random: 1), 240)
        for attempt in 0..<30 {
            let d = Routing.noTurnDelay(attempt: attempt)
            XCTAssertGreaterThanOrEqual(d, 60)
            XCTAssertLessThanOrEqual(d, 3600)
        }
        XCTAssertEqual(Routing.noTurnDelay(attempt: 40, random: 0), 1800)
        XCTAssertEqual(Routing.noTurnDelay(attempt: 40, random: 1), 3600)
    }

    func testErrorsAreWordedForWhereTheAssistantRuns() {
        XCTAssertEqual(ConnectionError.unauthorized.message(place: .relayOnly, name: "Muse"),
                       "This device isn't paired with Muse anymore. Pair it again with a new code, or sign in with Apple to add it from your KrewBot account.")
        XCTAssertEqual(ConnectionError.unauthorized.message(place: .mac, name: "Muse"),
                       "This device isn't paired with Muse anymore. Pair it again from your Mac (Devices → Add device).")
        XCTAssertEqual(ConnectionError.deviceRemoved.message(place: .server, name: "Muse"),
                       "This device was removed from Muse. Pair it again: run krewbot pair on the server, or use Devices → Add device on a Mac.")
        XCTAssertEqual(ConnectionError.unreachable("x").message(place: .mac, name: "Muse"), "Can't reach Muse. The Mac running it may be asleep or offline.")
        // Never "your Mac" where no Mac runs it, nor a raw code.
        for place in [AssistantPlace.relayOnly, .server, .unknown] {
            for e in [ConnectionError.unreachable("ECONNREFUSED"), .unauthorized, .deviceRemoved, .relayUnreachable(RelayError.closed("x").localizedDescription)] {
                let m = e.message(place: place, name: "Muse")
                XCTAssertFalse(m.contains("Mac running") || m.contains("your Mac"), m)
                XCTAssertFalse(m.contains("ECONNREFUSED") || m.contains("(x)"), m)
            }
        }
        XCTAssertFalse(ConnectionError.unreachable("x").localizedDescription.contains("Mac"))
        XCTAssertEqual(ConnectionError.serverStopping.message(place: .relayOnly, name: "Muse"), ConnectionError.serverStopping.localizedDescription)
        XCTAssertTrue(ConnectionError.unauthorized.needsPairing)
        XCTAssertFalse(ConnectionError.relayUnreachable("x").needsPairing)
        XCTAssertFalse(ConnectionError.sleeping.needsPairing)
    }

    func testRecordsFromBeforeTheRelayStillDecode() throws {
        let old = #"{"serverId":"s","name":"Muse","token":"tok","addresses":["wss://192.168.1.20:47111"],"fingerprint":"ab"}"#
        let creds = try JSONDecoder().decode(ServerCredentials.self, from: Data(old.utf8))
        XCTAssertNil(creds.relay)
        XCTAssertFalse(creds.relayOnly)
        XCTAssertEqual(creds.endpoints.count, 1)
        // And a relay record round-trips.
        var withRelay = creds
        withRelay.relay = try relayCreds()
        XCTAssertEqual(try JSONDecoder().decode(ServerCredentials.self, from: JSONEncoder().encode(withRelay)), withRelay)
    }

    func testSameDevice() throws {
        let relay = try relayCreds()
        let a = ServerCredentials(serverId: "s", name: "Muse", token: "", addresses: [], fingerprint: "", relay: relay)
        var moved = a
        moved.addresses = ["wss://elsewhere"]
        XCTAssertTrue(a.sameDevice(as: moved))
        var repaired = a
        repaired.relay?.pass = "NEW"
        XCTAssertFalse(a.sameDevice(as: repaired), "a new pass is a new pairing")
    }

    // MARK: - links

    func testPairingLinkKinds() throws {
        let payload = #"{"v":1,"serverId":"s","name":"Muse","addresses":["wss://192.168.1.20:47111"],"fingerprint":"ab","code":"C"}"#
        let direct = "krewbot://pair?d=" + Data(payload.utf8).base64URL
        guard case .direct(let p) = try PairingLink(link: "  \(direct)\n") else { return XCTFail("not direct") }
        XCTAssertEqual(p.code, "C")
        XCTAssertFalse(try PairingLink(link: direct).reachesTailnet)
        // An opened link asks first, naming who and where.
        XCTAssertEqual(try PairingLink(link: direct).confirmation,
                       PairingConfirmation(title: "Pair with “Muse”?", details: ["Server ID: s", "Address: 192.168.1.20"]))

        let assistant = try DeviceIdentity.ephemeral()
        var c = URLComponents(string: "krewbot://pair")!
        c.queryItems = [
            URLQueryItem(name: "a", value: assistant.did),
            URLQueryItem(name: "k", value: try JSONEncoder().encode(assistant.signer.publicJWK).base64URL),
            URLQueryItem(name: "t", value: "TICKET"),
            URLQueryItem(name: "s", value: "SECRET"),
            URLQueryItem(name: "r", value: "https://relay.example.com"),
        ]
        guard case .relay(let r) = try PairingLink(link: c.string!) else { return XCTFail("not a relay link") }
        XCTAssertEqual(r.admission, .ticket("TICKET"))
        XCTAssertEqual(r.secret, "SECRET")
        XCTAssertEqual(r.relayURL.absoluteString, "https://relay.example.com")
        // A pairing code's confirmation names the assistant and the relay.
        XCTAssertEqual(try PairingLink(link: c.string!).confirmation.details,
                       ["Assistant ID: \(assistant.did.prefix(12))…", "Through: relay.example.com", "From a pairing code"])

        // A relay link whose key isn't the assistant it names is refused, with its own message.
        c.queryItems![0].value = "someone-else"
        XCTAssertThrowsError(try PairingLink(link: c.string!)) {
            XCTAssertEqual($0 as? RelayPairingLink.ParseError, .keyDoesNotMatch)
            XCTAssertNotNil(($0 as? LocalizedError)?.errorDescription)
        }
        // Both routes in one link (a server with a relay): direct, with the relay half alongside, and its
        // confirmation names the relay too. A relay half that doesn't check out is left off.
        var both = URLComponents(string: direct)!
        c.queryItems![0].value = assistant.did
        c.queryItems![2] = URLQueryItem(name: "t", value: "TICKET")
        both.queryItems! += c.queryItems!
        guard case .direct(let bp) = try PairingLink(link: both.string!) else { return XCTFail("not direct") }
        XCTAssertEqual(bp.code, "C")
        XCTAssertEqual(bp.relay?.admission, .ticket("TICKET"))
        XCTAssertEqual(bp.relay?.aid, assistant.did)
        XCTAssertEqual(try PairingLink(link: both.string!).confirmation.details,
                       ["Server ID: s", "Address: 192.168.1.20", "Away from home, through: relay.example.com"])
        both.queryItems![1].value = "someone-else" // a: not the key's
        guard case .direct(let bad) = try PairingLink(link: both.string!) else { return XCTFail("not direct") }
        XCTAssertNil(bad.relay)
        XCTAssertEqual(bad.code, "C")

        // Including a d= that isn't our JSON (once the decoder's own words, not ours).
        for bad in ["krewbot://pair", "krewbot://pair?x=1", "krewbot://pair?d=AAAA", "krewbot://pair?d=e30", "krewbot://oauth/callback?d=abc", "https://example.com/pair?d=abc", "hello"] {
            XCTAssertThrowsError(try PairingLink(link: bad), bad) { XCTAssertEqual($0 as? PairingError, .notAPairingLink, bad) }
        }
    }
}
