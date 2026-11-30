// A person's own Mac assistant (a real self-hosted server the suite started, joined to the environment's relay by
// DeviceCheck), with their devices played by LocalMuseCore as the apps run it: pairing at home and through the
// relay, attestation and its renewal, the device cap shown before pairing
// (D59) and the slot freed by the assistant's forget note (D57), and a ban. (Past the monthly limit, the account's
// voucher: AccountTests, CAP-07.) Each test asks for its own server, so
// each has a fresh aid and device cap. Side effects are checked at the relay (its admin lookup) and Apple's stand-in.
import XCTest
@testable import LocalMuseCore

final class SelfHostedTests: XCTestCase {
    var server: [String: JSONValue] = [:]
    var relayURL: URL!

    override func setUp() async throws {
        relayURL = try Suite.require().relay
        server = try await Suite.ask("selfhosted/start")
    }

    var aid: String { server["aid"]?.string ?? "" }

    /// A fresh pairing link with both routes, at home (the server's LAN address).
    func freshLink() async throws -> PairingPayload {
        let link = try Suite.text(await Suite.ask("selfhosted/link", ["id": server["id"]!]), "link")
        guard case .direct(var home) = try PairingLink(link: link) else { throw XCTSkip("not a direct link") }
        home.addresses = [try Suite.text(server, "lanUrl")]
        return home
    }

    func pairAtHome(_ i: Install, name: String = "Suite iPhone", platform: Platform = .iphone) async throws -> ServerCredentials {
        let creds = try await Pairing.pair(try await freshLink(), deviceName: name, platform: platform, identity: i.identity)
        XCTAssertEqual(creds.relay?.aid, aid, "the server joined the relay: links carry the relay route")
        return creds
    }

    /// The devices the relay counts against this aid's cap: did → kind.
    func counted() async throws -> [String: String] {
        guard case .array(let list)? = try await Suite.ask("relay/aid", ["aid": .string(aid)])["devices"] else { return [:] }
        var out: [String: String] = [:]
        for case .object(let d) in list { if let did = d["did"]?.string { out[did] = d["kind"]?.string ?? "" } }
        return out
    }

    /// A Mac (DeviceCheck) pairs at home, attests, then comes in through the relay, and the relay counts it as the
    /// Mac; an iPhone pairs with the next code away from home, through the relay (the QR's other route).
    @MainActor
    func testAMacPairsAtHomeThenThroughTheRelayAndAniPhonePairsThroughTheRelay() async throws {
        let mac = try Install(hardware("mac"), kind: .deviceCheck)
        let creds = try await pairAtHome(mac, name: "Suite Mac", platform: .mac)
        let s = mac.session(creds, platform: .mac)
        s.start()
        defer { s.stop() }
        try await Suite.wait("connected at home") { s.state == .connected }
        XCTAssertFalse(s.connection?.isRelayed ?? true)
        try await Suite.wait("attested") { await mac.attestation.stored(relay: self.relayURL) != nil }
        let maybeStored = await mac.attestation.stored(relay: relayURL)
        let stored = try XCTUnwrap(maybeStored)
        XCTAssertEqual(try Suite.claims(stored.attest)["kind"]?.string, "devicecheck")
        s.stop()

        let away = mac.session(Suite.away(creds), platform: .mac)
        away.start()
        defer { away.stop() }
        try await Suite.wait("connected through the relay") { away.state == .connected }
        XCTAssertTrue(away.connection?.isRelayed ?? false)
        _ = try await away.createChat(title: "from the Mac, away")
        let devices = try await counted()
        XCTAssertEqual(devices[mac.identity.did], "mac", "the relay counts the Mac: \(devices)")

        var out = try await freshLink()
        out.addresses = ["wss://127.0.0.1:9"] // not at home: nothing answers
        let phone = try Install(hardware("phone"))
        let viaRelay = try await Pairing.pair(out, deviceName: "Suite iPhone", platform: .iphone, identity: phone.identity, relayClient: phone.client)
        XCTAssertTrue(viaRelay.relayOnly)
        let stored2 = await phone.attestation.stored(relay: relayURL)
        XCTAssertNotNil(stored2, "attested at pairing")
        let now = try await counted()
        XCTAssertEqual(now[phone.identity.did], "mobile", "the relay counts the iPhone: \(now)")
    }

    /// An iPhone attests right after pairing at home (App Attest), connects through the relay with an assertion,
    /// and renews with the same key: no new identity, Apple's bit1 flipped once this month.
    @MainActor
    func testAniPhoneAttestsAfterPairingUsesTheRelayAndRenews() async throws {
        let phone = try Install(hardware("phone"))
        let creds = try await pairAtHome(phone)
        XCTAssertEqual(phone.apple.tokens, 0, "pairing at home asks Apple nothing")
        let s = phone.session(creds)
        s.start()
        defer { s.stop() }
        try await Suite.wait("attested") { await phone.attestation.stored(relay: self.relayURL) != nil }
        XCTAssertEqual(phone.apple.attestations, 1)
        let maybeFirst = await phone.attestation.stored(relay: relayURL)
        let first = try XCTUnwrap(maybeFirst)
        let c = try Suite.claims(first.attest)
        XCTAssertEqual(c["did"]?.string, phone.identity.did)
        XCTAssertEqual(c["kind"]?.string, "appattest")
        s.stop()

        let relayed = try await phone.client.connect(try XCTUnwrap(creds.relay), hello: RelayHello(name: "Suite iPhone", platform: .iphone))
        XCTAssertTrue(relayed.isRelayed)
        let info = try await relayed.serverInfo()
        XCTAssertEqual(info.serverId, creds.serverId)
        relayed.close()
        XCTAssertEqual(phone.apple.assertions, 1, "the connect's assertion")

        let renewed = try await phone.attestation.attest(relay: relayURL, renewal: true)
        XCTAssertNotEqual(renewed.attest, first.attest)
        XCTAssertEqual(renewed.keyId, first.keyId)
        XCTAssertEqual(phone.apple.attestations, 1, "renewing makes no new key")
        let again = try await phone.client.connect(try XCTUnwrap(creds.relay), hello: RelayHello(name: "Suite iPhone", platform: .iphone))
        XCTAssertTrue(again.isRelayed)
        again.close()
        let bits = try await phone.apple.bits()
        XCTAssertEqual(bits?["bit0"]?.bool, false)
        XCTAssertNotNil(bits?["lastUpdate"]?.string ?? bits?["last_update_time"]?.string, "the new identity stamped the month: \(String(describing: bits))")
    }

    /// D59: with the iPhone slot taken (1 Mac + 1 iPhone), a second iPhone is stopped before anything pairs, with the
    /// cap's words. D57: removing the first sends the relay the assistant's forget note, the relay stops counting it
    /// at once, and the second pairs and comes in through the relay.
    @MainActor
    func testTheDeviceCapStopsASecondiPhoneAndRemovingOneFreesItsSlot() async throws {
        try Suite.requireDeviceCap()
        let first = try Install(hardware("phone"))
        let creds = try await pairAtHome(first)
        let s = first.session(Suite.away(creds))
        s.start()
        defer { s.stop() }
        try await Suite.wait("the first iPhone through the relay", timeout: 60) { s.state == .connected }
        let before = try await counted()
        XCTAssertEqual(before[first.identity.did], "mobile")
        try await Suite.wait("the device list knows the cap") { s.devices.contains { $0.id == creds.deviceId } }

        let second = try Install(hardware("phone"))
        do {
            _ = try await pairAtHome(second, name: "Second iPhone")
            XCTFail("a second iPhone paired past the cap")
        } catch {
            XCTAssertTrue(error.localizedDescription.contains("You can have 1 Mac and 1 iPhone or iPad on this assistant"), "said: \(error.localizedDescription)")
        }

        try? await s.removeDevice(try XCTUnwrap(creds.deviceId)) // its own connection closes with it
        s.stop()
        try await Suite.wait("the relay forgot the removed iPhone", timeout: 30) { ((try? await self.counted()) ?? [:])[first.identity.did] == nil }

        let paired = try await pairAtHome(second, name: "Second iPhone")
        let conn = try await second.client.connect(try XCTUnwrap(paired.relay), hello: RelayHello(name: "Second iPhone", platform: .iphone))
        XCTAssertTrue(conn.isRelayed)
        conn.close()
        let after = try await counted()
        XCTAssertEqual(after[second.identity.did], "mobile")
    }

    /// Banned by the operator: the next relay connect is refused, the device is home only and asks the relay no
    /// more, Apple's bit0 is set (a reinstall is banned too), and at home it still works directly.
    @MainActor
    func testABannedDeviceIsHomeOnlyAndStillWorksAtHome() async throws {
        let hw = hardware("phone")
        let phone = try Install(hw)
        let creds = try await pairAtHome(phone)
        let home = phone.session(creds)
        home.start()
        try await Suite.wait("attested") { await phone.attestation.stored(relay: self.relayURL) != nil }
        home.stop()

        _ = try await Suite.ask("relay/ban", ["did": .string(phone.identity.did)])
        // On Cloudflare a ban reaches every isolate within the ban list's minute plus KV's propagation (up to a minute),
        // and a ban doesn't end a connection made before it got there: a session that connected meanwhile is started
        // again until a connect is refused.
        var s = phone.session(Suite.away(creds))
        s.start()
        defer { s.stop() }
        let banEnd = Date().addingTimeInterval(240)
        while true {
            do {
                try await Suite.wait("home only", timeout: 20) { s.relayHomeOnly }
                break
            } catch where Date() < banEnd {
                s.stop()
                s = phone.session(Suite.away(creds))
                s.start()
            }
        }
        let homeOnly = await phone.attestation.homeOnly(relay: relayURL)
        XCTAssertEqual(homeOnly, "device_banned")
        try await Suite.wait("bit0 at Apple") { (try? await phone.apple.bits())?["bit0"]?.bool == true }
        s.stop()
        let asked = (phone.apple.assertions, phone.apple.tokens)
        do {
            _ = try await phone.client.connect(try XCTUnwrap(creds.relay), hello: RelayHello(name: "Suite iPhone", platform: .iphone))
            XCTFail("a banned device connected")
        } catch let e as RelayError { XCTAssertEqual(e, .refused("device_banned")) }
        XCTAssertEqual(phone.apple.assertions, asked.0, "nothing more asked of Apple")
        XCTAssertEqual(phone.apple.tokens, asked.1)

        let back = phone.session(creds)
        back.start()
        defer { back.stop() }
        try await Suite.wait("connected at home") { back.state == .connected }
        XCTAssertFalse(back.connection?.isRelayed ?? true)

        do {
            try await Install(hw).attestation.attest(relay: relayURL)
            XCTFail("a banned iPhone attested again after a reinstall")
        } catch let e as AttestError { XCTAssertEqual(e, .banned) }
    }
}
