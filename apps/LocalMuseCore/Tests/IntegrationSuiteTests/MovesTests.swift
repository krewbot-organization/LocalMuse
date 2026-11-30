// After a move to the cloud (the cloud's §7, test plan MOVE-09, MOVE-10): the person's own Mac assistant (a real
// self-hosted server the suite started, able to move) is moved by the real path (its account signed in, an admin's
// approval, the copy over the gateway's splice, the handoff), with the person's iPhone and Mac played by
// LocalMuseCore as the apps run it. The iPhone follows to the hosted assistant with no setup (same pairing, through
// the relay), and the Mac, which ran the assistant, pairs a device of its own there by the move's link and becomes a
// client of it. Side effects: the relay's lookup (hosted now) and the data that moved (a chat made before).
import XCTest
@testable import LocalMuseCore

final class MovesTests: XCTestCase {
    var server: [String: JSONValue] = [:]

    override func setUp() async throws {
        _ = try Suite.require()
        do {
            server = try await Suite.ask("selfhosted/start", ["cloud": .bool(true)])
        } catch {
            throw XCTSkip("this target can't move an assistant: \(error.localizedDescription)")
        }
    }

    var aid: String { server["aid"]?.string ?? "" }

    func freshLink() async throws -> PairingPayload {
        let link = try Suite.text(await Suite.ask("selfhosted/link", ["id": server["id"]!]), "link")
        guard case .direct(var home) = try PairingLink(link: link) else { throw XCTSkip("not a direct link") }
        home.addresses = [try Suite.text(server, "lanUrl")]
        return home
    }

    @MainActor
    func testAfterAMoveTheiPhoneFollowsAndTheMacBecomesAClient() async throws {
        // The Mac app's own connection to the assistant it runs, with its relay client (for the handoff).
        let mac = try Install(hardware("mac"), kind: .deviceCheck)
        let host = mac.session(ServerCredentials(serverId: try Suite.text(server, "serverId"), name: "Suite Mac", token: try Suite.text(server, "hostToken"),
                                                 addresses: [try Suite.text(server, "hostUrl")], fingerprint: ""), platform: .mac)
        XCTAssertTrue(host.thisDeviceIsHost)
        var handedOff: ServerCredentials?
        host.onHandoff = { handedOff = $0 }
        host.start()
        defer { host.stop() }
        try await Suite.wait("the Mac connected to its own assistant") { host.state == .connected }

        // The iPhone paired at home, then away: through the relay. A chat made before the move.
        let phone = try Install(hardware("phone"))
        let creds = try await Pairing.pair(try await freshLink(), deviceName: "Suite iPhone", platform: .iphone, identity: phone.identity)
        XCTAssertEqual(creds.relay?.aid, aid)
        let s = phone.session(Suite.away(creds))
        s.start()
        defer { s.stop() }
        try await Suite.wait("the iPhone through the relay", timeout: 60) { s.state == .connected }
        XCTAssertNotEqual(s.info?.hosted, true)
        let before = try await s.createChat(title: "made before the move")

        _ = try await Suite.ask("selfhosted/move", ["id": server["id"]!])
        let lookup = try await Suite.ask("relay/aid", ["aid": .string(aid)])
        XCTAssertNotNil(lookup["gateway"] ?? lookup["hosted"], "the relay knows the aid as hosted: \(lookup)")

        // The iPhone: no setup, the same pairing; through the relay to the hosted assistant, its chats with it.
        do {
            try await Suite.wait("the iPhone on the hosted assistant", timeout: 120) { s.state == .connected && s.info?.hosted == true }
        } catch {
            XCTFail("the iPhone: \(s.state), relayed \(String(describing: s.connection?.isRelayed)), addresses \(s.credentials.addresses), hosted \(String(describing: s.info?.hosted)), phase \(String(describing: s.migration?.phase))")
            throw error
        }
        XCTAssertTrue(s.connection?.isRelayed ?? false)
        XCTAssertEqual(s.info?.serverId, creds.serverId, "the same assistant")
        try await Suite.wait("the chat made before the move") { s.chats.contains { $0.id == before.id } }
        let after = try await s.createChat(title: "made after the move")
        XCTAssertFalse(after.id.isEmpty)

        // The Mac: its device paired on the hosted assistant by the move's link, through the relay, then a client.
        try await Suite.wait("the Mac's handoff", timeout: 120) { handedOff != nil }
        let macCreds = try XCTUnwrap(handedOff)
        XCTAssertEqual(macCreds.relay?.aid, aid)
        XCTAssertTrue(macCreds.relayOnly, "a hosted assistant has no home network")
        XCTAssertNil(host.handoffError)
        host.stop()
        let client = mac.session(macCreds, platform: .mac)
        client.start()
        defer { client.stop() }
        try await Suite.wait("the Mac as a client of the hosted assistant", timeout: 90) { client.state == .connected && client.info?.hosted == true }
        XCTAssertFalse(client.thisDeviceIsHost)
        try await Suite.wait("the Mac sees both chats") { client.chats.contains { $0.id == before.id } && client.chats.contains { $0.id == after.id } }
    }
}
