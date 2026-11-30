// The KrewBot account on the real path (the cloud's apple-sign-in-spec.md; test plan ACC-05, ACC-06, ACC-07, CAP-07): the
// apps' own account code (KrewBotAccount) against the environment's accounts service, admin and relay. Apple is the
// environment's stand-in: the control's `hosted/appleToken {id, nonce}` signs an identity token for a hosted
// assistant's Apple ID (`hosted/new`) as Apple would. Every answer is the admin's, through the request queue. Side
// effects: the account's tokens, its devices, the relay's voucher.
import XCTest
@testable import LocalMuseCore

@MainActor
final class AccountTests: XCTestCase {
    override func setUp() async throws {
        _ = try Suite.require()
        guard Suite.env["IT_ACCOUNTS_URL"].map({ !$0.isEmpty }) == true else { throw XCTSkip("this target has no accounts service") }
    }

    /// ACC-07, ACC-06 (D159, D163): signed in on the iPhone and the Mac; Remove on the Mac. The iPhone finds out at its
    /// next call (signed out, not deleted); the Mac stays signed in. Signing in again on the iPhone works.
    func testRemovingADeviceIsSeenOnItAtItsNextCall() async throws {
        let hosted = try await Suite.ask("hosted/new")
        let mac = try await signInHosted(hosted, Install(hardware("mac"), kind: .deviceCheck))
        XCTAssertTrue(mac.approved, "the first device is the account's root")
        let phoneInstall = try Install(hardware("phone"))
        let phoneKey = phoneInstall.identity
        let phone = try await signInHosted(hosted, phoneInstall)
        try await mac.refresh()
        XCTAssertEqual(Set(mac.status?.devices.map(\.did) ?? []), Set([mac.did, phoneKey.did].compactMap { $0 }))

        try await mac.removeDevice(did: phoneKey.did)
        XCTAssertTrue(mac.signedIn)
        XCTAssertTrue(phone.signedIn, "nothing pushed to the iPhone")
        try await phone.refresh()
        XCTAssertFalse(phone.signedIn, "the iPhone's session ended")
        XCTAssertTrue(phone.signedOutElsewhere)
        XCTAssertFalse(phone.deleted, "removed, not deleted")
        let again = try await signInHosted(hosted, phoneInstall)
        XCTAssertFalse(again.approved, "after a removal it needs approving again")
    }

    /// ACC-05 (D109): a token in its last 30 days. Its next status read answers a fresh one, which the app keeps in
    /// place of the old one (its Keychain item: a relaunch has the new token).
    func testAStatusReadInTheTokensLast30DaysRenewsItQuietly() async throws {
        let hosted = try await Suite.ask("hosted/new")
        let keychain = "it-account-\(UUID().uuidString)"
        let a = try await signInHosted(hosted, Install(hardware("phone")), keychain: keychain)
        let aged: String
        do {
            aged = try Suite.text(await Suite.ask("account/agedToken", ["sub": hosted["sub"]!, "daysLeft": .number(10)]), "token")
        } catch {
            throw XCTSkip("a token from months ago needs the lm-account key: \(error.localizedDescription)")
        }
        a.token = aged
        try await a.refresh()
        XCTAssertTrue(a.signedIn)
        let renewed = try XCTUnwrap(a.token)
        XCTAssertNotEqual(renewed, aged, "renewed")
        let exp = try XCTUnwrap(Suite.claims(renewed)["exp"]?.number)
        XCTAssertGreaterThan(exp, Date().timeIntervalSince1970 + 170 * 86400, "a fresh 180 days")
        // The app relaunched: the renewed token from the Keychain, and it works.
        let relaunched = KrewBotAccount(service: a.service, keychainAccount: keychain, allowsCloud: { _ in true })
        XCTAssertEqual(relaunched.token, renewed)
        try await relaunched.refresh()
        XCTAssertTrue(relaunched.signedIn)
        XCTAssertEqual(relaunched.token, renewed, "not renewed again: it has 180 days")
    }

    /// CAP-07 (D115): the app reinstalled on the same iPhone is past the month's new identity; signed in with Apple,
    /// the step is one tap: the account's voucher (from the admin, signed by the cloud's main key) attests the device
    /// at the real relay, and the relay route works.
    func testPastTheMonthlyLimitTheAccountsVoucherLetsTheDeviceIn() async throws {
        let server = try await Suite.ask("selfhosted/start")
        let (_, relay, _, _) = try Suite.require()
        let hw = hardware("phone")
        try await useUpTheMonth(hw)
        let phone = try Install(hw)
        let link = try Suite.text(await Suite.ask("selfhosted/link", ["id": server["id"]!]), "link")
        guard case .direct(var home) = try PairingLink(link: link) else { return XCTFail("not a direct link") }
        home.addresses = [try Suite.text(server, "lanUrl")]
        let creds = try await Pairing.pair(home, deviceName: "Suite iPhone", platform: .iphone, identity: phone.identity)
        let s = phone.session(Suite.away(creds))
        s.start()
        defer { s.stop() }
        try await Suite.wait("the sign-in step") { s.relayNeedsSignIn != nil }

        let account = try await signInHosted(Suite.ask("hosted/new"), phone)
        // What AwayFromHomeStep does: the account's voucher for this device, then the attestation with it.
        let voucher = try await account.voucher(did: phone.identity.did)
        try await phone.client.attest(relayURL: relay, voucher: ["gateway": .string(voucher)])
        s.deviceConfirmed()
        try await Suite.wait("connected through the relay", timeout: 60) { s.state == .connected }
        XCTAssertTrue(s.connection?.isRelayed ?? false)
        XCTAssertNil(s.relayNeedsSignIn)
    }
}
