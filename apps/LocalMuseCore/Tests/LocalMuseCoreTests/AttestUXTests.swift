// What a person sees around device attestation (design §4): past the relay's monthly limit, Sign in with Apple and
// the account's voucher (no email step any more), the Mac's DeviceCheck join by RPC code (never by text),
// and pairing again after signing in.
import XCTest
@testable import LocalMuseCore

@MainActor
final class AttestUXTests: XCTestCase {
    /// The relay's monthly limit says to sign in with Apple, and the account's words for a voucher it can't give.
    func testPastTheMonthlyLimitItSaysToSignInWithApple() {
        XCTAssertEqual(RelayError.refused("device_limit").localizedDescription, AttestError.signInToUseAway)
        XCTAssertTrue(AttestError.signInToUseAway.contains("sign in with Apple"))
        XCTAssertEqual(AccountError.refused("signed_out").errorDescription, "You're signed out of KrewBot.")
        XCTAssertEqual(AccountError.refused("suspended").errorDescription, "Your KrewBot account is suspended.")
    }

    /// A published Mac's server joins the relay by itself; the join step shows only when it can't.
    func testTheJoinStepShowsOnlyWhenTheMacCantJoinByItself() throws {
        func status(_ extra: String) throws -> RelayStatus {
            let json = #"{"url":"wss://r","aid":"a","link":"off"\#(extra)}"#
            return try JSONDecoder().decode(RelayStatus.self, from: Data(json.utf8))
        }
        // No Mac to join by itself (a container, a self-built app): home network or Tailscale only.
        XCTAssertTrue(try status("").needsJoining)
        // Joining by itself, or waiting quietly for Apple or the identity pool: no join step.
        XCTAssertFalse(try status(#","byDevice":true"#).needsJoining)
        XCTAssertFalse(try status(#","byDevice":true,"retry":{"at":1,"error":"identity_pool_full"}"#).needsJoining)
        XCTAssertFalse(try status(#","byDevice":true,"retry":{"at":1,"error":"apple_unavailable"}"#).needsJoining)
        XCTAssertFalse(try status(#","byDevice":true,"retry":{"at":1,"error":"rate_limited"}"#).needsJoining) // the relay busy
        // Any other failure (the month's limit, a token Apple didn't vouch for, not a publisher's relay): the step.
        XCTAssertTrue(try status(#","byDevice":true,"retry":{"at":1,"error":"device_limit"}"#).needsJoining)
        XCTAssertTrue(try status(#","byDevice":true,"retry":{"at":1,"error":"relay_not_allowed"}"#).needsJoining)
        // A banned Mac shows its ID for support instead.
        let banned = try status(#","byDevice":true,"retry":{"at":1,"error":"device_banned"}"#)
        XCTAssertFalse(banned.needsJoining)
        XCTAssertTrue(banned.macBanned)
        // Joined by the Mac: done.
        XCTAssertFalse(try status(#","registeredBy":"device""#).needsJoining)
    }

    func testAfterSigningInASpentQRCodeMeansScanItAgain() {
        XCTAssertEqual(Pairing.afterSignIn(PairingError.codeSpent).localizedDescription, "Scan the code again.")
        XCTAssertEqual(PairingError.notUsableHere.localizedDescription, "KrewBot can't be used on this Mac.")
    }

    /// Waiting on the relay hides Pair again only for errors that pairing wouldn't fix: a removed device still gets it.
    func testATryLaterStillOffersPairAgainWhenTheErrorNeedsPairing() {
        let s = Session(credentials: ServerCredentials(serverId: "s1", name: "Muse", token: "t", addresses: [], fingerprint: "f", deviceId: "d1"))
        s.noteRelayRefusal("rate_limited", relay: URL(string: "wss://relay.example")!)
        XCTAssertTrue(s.relayTryLater)
        XCTAssertTrue(s.offersPairAgain(.deviceRemoved))
        XCTAssertFalse(s.offersPairAgain(.closed))
    }
}
