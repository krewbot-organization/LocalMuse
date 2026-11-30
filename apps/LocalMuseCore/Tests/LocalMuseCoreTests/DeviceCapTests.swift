// The relay's device cap (D59, D88) and its monthly wake limit (D96), as both apps say them: "Add device" stops
// before pairing a kind that's full, a refusal with the cap is terminal (not retried by itself), and an asleep
// refusal that says why shows when the hours reset.
import XCTest
@testable import LocalMuseCore

final class DeviceCapTests: XCTestCase {
    private func device(_ platform: Platform, host: Bool = false, relay: Bool? = true) -> Device {
        Device(id: UUID().uuidString, name: "d", platform: platform, isHost: host, pairedAt: 0, lastSeenAt: nil, connected: false, relay: relay)
    }

    func testFullCountsOnlyDevicesOnTheRelayAndNotTheHost() {
        let cap = MaxDevices(mac: 1, mobile: 1)
        XCTAssertFalse(cap.isFull(.mac, among: [device(.mac, host: true), device(.iphone)]))
        XCTAssertTrue(cap.isFull(.iphone, among: [device(.mac, host: true), device(.iphone)]))
        XCTAssertFalse(cap.isFull(.iphone, among: [device(.iphone, relay: nil)]))
        XCTAssertTrue(cap.isFull(.mac, among: [device(.mac)]))
        XCTAssertFalse(MaxDevices(mac: 1, mobile: 2).isFull(.iphone, among: [device(.iphone)]))
        XCTAssertFalse(cap.isFull(.cli, among: [device(.cli), device(.cli)]))
    }

    func testWording() {
        XCTAssertEqual(MaxDevices(mac: 1, mobile: 1).fullMessage(inDevices: true),
                       "You can have 1 Mac and 1 iPhone or iPad on this assistant. Remove one in Devices first.")
        XCTAssertEqual(MaxDevices(mac: 2, mobile: 3).fullMessage(inDevices: false),
                       "You can have 2 Macs and 3 iPhones or iPads on this assistant. Remove one on your Mac or your other iPhone first.")
    }

    func testRefusalsAsTheRelayAndTheAssistantSayThem() {
        let cap: [String: JSONValue] = ["mac": .number(1), "mobile": .number(2)]
        XCTAssertEqual(RelayError.from(["t": .string("refused"), "code": .string("too_many_devices"), "maxDevices": .object(cap)]),
                       .tooManyDevices(MaxDevices(mac: 1, mobile: 2)))
        // The relay's own refusal carries no cap: its default is said.
        let relay = RelayError.from(["t": .string("error"), "code": .string("too_many_devices")])
        XCTAssertEqual(relay, .tooManyDevices(nil))
        // No cap in it (it differs by account, D116): no numbers.
        XCTAssertEqual(relay.errorDescription, MaxDevices.fullWithoutCap)
        XCTAssertEqual(RelayError.from(["code": .string("busy")]), .refused("busy"))
    }

    func testFullIsTerminalButNotPairAgain() {
        let e = Routing.connectionError(.tooManyDevices(nil))
        XCTAssertEqual(e, .tooManyDevices(nil))
        XCTAssertTrue(e.stopsRetrying)
        XCTAssertFalse(e.needsPairing)
        XCTAssertFalse(e.assistantWakingFixes)
        XCTAssertEqual(e.errorDescription, "This assistant has all the devices it can have. Remove one on your Mac or your other iPhone first.")
        XCTAssertEqual(RelayError.tooManyDevices(MaxDevices(mac: 2, mobile: 2)).errorDescription,
                       "You can have 2 Macs and 2 iPhones or iPads on this assistant. Remove one on your Mac or your other iPhone first.")
        // A watch refused this way stops too.
        XCTAssertTrue(Routing.terminalRelayCodes.contains("too_many_devices"))
    }

    func testMonthlyLimit() throws {
        let resetsAt = 1_796_083_200.0 // 2026-12-01T00:00:00Z
        let e = RelayError.from(["code": .string("asleep"), "reason": .string("monthly_limit"), "resetsAt": .number(resetsAt)])
        XCTAssertEqual(e, .monthlyLimit(resetsAt: Date(timeIntervalSince1970: resetsAt)))
        // Midnight UTC is still Nov 30 in New York, but the month resets on the 1st (UX-24).
        try inTimeZone("America/New_York") {
            XCTAssertEqual(RelayError.monthlyLimitText(Date(timeIntervalSince1970: resetsAt), locale: Locale(identifier: "en_US")),
                           "Monthly limit reached. Resets on Dec 1.")
        }
        // Shown as the reason the connection failed; a refused wake isn't retried by itself (D70: "Not sent" at once).
        let shown = Routing.connectionError(e)
        XCTAssertEqual(shown, .relayUnreachable(e.errorDescription!))
        XCTAssertTrue(shown.isMonthlyLimit)
        XCTAssertTrue(shown.stopsRetrying)
        XCTAssertFalse(Routing.connectionError(.refused("asleep")).stopsRetrying)
        // Another reason, or no usable reset time: today's asleep text.
        for m: [String: JSONValue] in [
            ["code": .string("asleep"), "reason": .string("other"), "resetsAt": .number(resetsAt)],
            ["code": .string("asleep"), "reason": .string("monthly_limit")],
            ["code": .string("asleep"), "reason": .string("monthly_limit"), "resetsAt": .number(-1)],
            ["code": .string("asleep")],
        ] {
            XCTAssertEqual(RelayError.from(m), .refused("asleep"))
        }
        XCTAssertEqual(RelayError.refused("asleep").errorDescription, "Your assistant is asleep and couldn't be woken.")
    }
}
