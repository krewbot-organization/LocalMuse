// D139, D187: a hosted assistant's devices are added by signing in with Apple, or with Add device on another of the
// owner's devices (Mac or iPhone). Self-hosted wording stays as it was.
import XCTest
@testable import LocalMuseCore
@testable import LocalMuseUI

@MainActor
final class HostedAddDeviceTests: XCTestCase {
    private let hostedText = "To add a device, open KrewBot on it and sign in with Apple, or use Devices → Add device on another of your devices."

    private var creds: ServerCredentials {
        ServerCredentials(serverId: "s1", name: "Muse", token: "t", addresses: ["wss://192.0.2.1:47111"], fingerprint: "f", deviceId: "d1")
    }

    func testTheHostedWordingNamesAppleSignInAndTheMac() {
        XCTAssertEqual(AttestError.hostedAddDevice, hostedText)
    }

    func testAHostedAssistantSaysSignInOrAddDeviceOnAPairedMac() {
        XCTAssertEqual(AssistantPlace.hosted.pairAgain, hostedText)
        XCTAssertEqual(PairAgain.message(.hosted), hostedText)
        XCTAssertFalse(AssistantPlace.hosted.pairAgain.contains("KrewBot account"))
        XCTAssertFalse(PairAgain.message(.hosted).contains("KrewBot account"))
    }

    /// 2026-11-28: a hosted assistant's own machine says "KrewBot cloud", not the server's "This server".
    func testAHostedAssistantsMachineIsKrewBotCloud() {
        let s = Session(credentials: creds)
        let host = Device(id: "h", name: "This server", platform: .cli, isHost: true, pairedAt: 0, connected: true)
        XCTAssertEqual(s.deviceLabel(host), "This server")
        s.hostedForTests = true
        XCTAssertEqual(s.deviceLabel(host), "KrewBot cloud")
    }

    /// What the iPhone shows when its hosted assistant dropped it (D139).
    func testAHostedSessionWordsARemovedDeviceForHosted() {
        let s = Session(credentials: creds)
        s.hostedForTests = true
        XCTAssertEqual(s.place, .hosted)
        XCTAssertEqual(s.describe(.deviceRemoved), "This device was removed from Muse. \(hostedText)")
        XCTAssertEqual(s.describe(.unauthorized), "This device isn't paired with Muse anymore. \(hostedText)")
    }

    func testSelfHostedWordingIsUnchanged() {
        XCTAssertEqual(AssistantPlace.mac.pairAgain, "Pair it again from your Mac (Devices → Add device).")
        XCTAssertEqual(AssistantPlace.thisMac.pairAgain, "Pair it again from your Mac (Devices → Add device).")
        XCTAssertEqual(AssistantPlace.server.pairAgain, "Pair it again: run krewbot pair on the server, or use Devices → Add device on a Mac.")
        XCTAssertEqual(AssistantPlace.relayOnly.pairAgain, "Pair it again with a new code, or sign in with Apple to add it from your KrewBot account.")
        XCTAssertEqual(AssistantPlace.unknown.pairAgain, AssistantPlace.relayOnly.pairAgain)
        XCTAssertEqual(PairAgain.message(.relayOnly),
                       "Show a new code on its Mac (Devices → Add device), or sign in with Apple to add it from your KrewBot account.")
        XCTAssertEqual(PairAgain.message(.server), "On your Mac: Devices → Add device. Or run krewbot pair on the server.")
        XCTAssertEqual(PairAgain.message(.mac), "On your Mac: Devices → Add device.")
        XCTAssertEqual(PairAgain.message(.thisMac), "On your Mac: Devices → Add device.")
        XCTAssertEqual(PairingError.codeSpent.localizedDescription,
                       "This code expired or was already used. Show a new one (on your Mac: Devices → Add device; on a server: krewbot pair) and scan it again.")
        let s = Session(credentials: creds)
        s.hostedForTests = false
        XCTAssertNotEqual(s.place, .hosted)
        XCTAssertFalse(s.describe(.deviceRemoved).contains("No Mac?"))
    }
}
