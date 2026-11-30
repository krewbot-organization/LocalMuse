// A server that moved (design §17; B8, UX 4): a device that can't follow it says so, and keeps saying so; the
// Mac that hosted it retries joining the new server until its link runs out, then shows an error with Retry.
import XCTest
@testable import LocalMuseCore

@MainActor
final class MovedTests: XCTestCase {
    func moved(addresses: [String]) throws -> EventEnvelope {
        let json = try JSONSerialization.data(withJSONObject: ["type": "server.moved", "addresses": addresses, "fingerprint": "ff"])
        return try JSONDecoder().decode(EventEnvelope.self, from: json)
    }

    func testADeviceWithoutARelayRouteRemembersTheMoveAndSaysToPairAgain() throws {
        let creds = ServerCredentials(serverId: "s1", name: "Muse", token: "t", addresses: ["wss://192.0.2.1:47111"], fingerprint: "f",
                                      deviceId: "d1")
        let s = Session(credentials: creds)
        var saved: [ServerCredentials] = []
        s.saveCredentials = { saved.append($0) }
        s.apply(try moved(addresses: []))
        XCTAssertEqual(s.state, .offline(.serverMoved))
        XCTAssertTrue(ConnectionError.serverMoved.needsPairing)
        XCTAssertEqual(s.describe(.serverMoved), "Muse moved. Pair this device again.")
        XCTAssertEqual(saved.last?.moved, true, "remembered")

        // Next launch: it says so at once, and doesn't knock on the old server.
        let again = Session(credentials: try XCTUnwrap(saved.last))
        var dials = 0
        again.dial = {
            dials += 1
            throw ConnectionError.unreachable("gone")
        }
        again.start()
        XCTAssertEqual(again.state, .connecting)
        let deadline = Date().addingTimeInterval(2)
        while again.state != .offline(.serverMoved), Date() < deadline { RunLoop.main.run(until: Date().addingTimeInterval(0.02)) }
        XCTAssertEqual(again.state, .offline(.serverMoved))
        XCTAssertEqual(dials, 0)
        again.stop()
    }

    func testAMoveWithNewAddressesOrARelayRouteIsFollowed() throws {
        let relay = RelayCredentials(relayURL: URL(string: "https://relay.example.com")!, aid: "a", assistantKey: PublicJWK(x: "x", y: "y"),
                                     pass: "p", deviceId: "d1")
        let s = Session(credentials: ServerCredentials(serverId: "s1", name: "Muse", token: "t", addresses: ["wss://192.0.2.1:47111"],
                                                       fingerprint: "f", deviceId: "d1", relay: relay))
        var saved: [ServerCredentials] = []
        s.saveCredentials = { saved.append($0) }
        s.apply(try moved(addresses: []))
        XCTAssertNotEqual(s.state, .offline(.serverMoved), "the relay route follows it")
        XCTAssertNil(s.credentials.moved)

        let direct = Session(credentials: ServerCredentials(serverId: "s1", name: "Muse", token: "t", addresses: ["wss://192.0.2.1:47111"],
                                                            fingerprint: "f", deviceId: "d1"))
        direct.saveCredentials = { saved.append($0) }
        direct.apply(try moved(addresses: ["wss://192.0.2.9:47111"]))
        XCTAssertEqual(direct.credentials.addresses, ["wss://192.0.2.9:47111"])
        XCTAssertNil(direct.credentials.moved)
    }

    func testTheHostMacRetriesTheHandoffUntilItsLinkRunsOutThenOffersRetry() async throws {
        let server = try TestServer()
        defer { server.stop() }
        let s = Session(credentials: server.hostCredentials)
        s.saveCredentials = { _ in }
        s.relayHello = RelayHello(name: "Test Mac", platform: .mac)
        s.handoffDelay = 0.05
        s.handoffWindow = 0.6
        let endpoint = try XCTUnwrap(server.hostCredentials.endpoints.first)
        s.dial = {
            let c = Connection(endpoint: endpoint)
            try await c.open()
            return c
        }
        var handedOff = false
        s.onHandoff = { _ in handedOff = true }
        s.start()
        defer { s.stop() }
        let deadline = Date().addingTimeInterval(15)
        while s.state != .connected, Date() < deadline { try await Task.sleep(nanoseconds: 50_000_000) }
        XCTAssertEqual(s.state, .connected)

        // No move has finished on this server, so there's no link to join with: tried again, then an error.
        s.apply(try moved(addresses: []))
        XCTAssertTrue(s.handingOff)
        let until = Date().addingTimeInterval(10)
        while s.handoffError == nil, Date() < until { try await Task.sleep(nanoseconds: 50_000_000) }
        XCTAssertNotNil(s.handoffError)
        XCTAssertFalse(s.handingOff)
        XCTAssertFalse(handedOff)
        XCTAssertEqual(s.state, .connected, "the host Mac keeps its own connection")

        s.retryHandoff()
        XCTAssertNil(s.handoffError)
        XCTAssertTrue(s.handingOff)
        while s.handoffError == nil, Date() < until.addingTimeInterval(5) { try await Task.sleep(nanoseconds: 50_000_000) }
        XCTAssertNotNil(s.handoffError)
    }

    func testTheHandoffKeepsTryingANewServerReachedOnlyByItsTailnetName() {
        XCTAssertFalse(Session.handoffGivesUp(on: PairingError.unreachable))
        XCTAssertFalse(Session.handoffGivesUp(on: PairingError.tailnetUnreachable(name: "Muse", onIPhone: false)), "still starting")
        XCTAssertFalse(Session.handoffGivesUp(on: ConnectionError.unreachable("x")))
        XCTAssertTrue(Session.handoffGivesUp(on: PairingError.codeSpent))
        XCTAssertTrue(Session.handoffGivesUp(on: PairingError.rejected("no")))
    }
}
