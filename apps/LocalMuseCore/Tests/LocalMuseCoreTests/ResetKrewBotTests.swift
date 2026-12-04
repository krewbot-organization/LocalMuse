// Reset KrewBot (dev and beta builds, 2026-12-02): the account is deleted with one Apple sheet, signed in or not,
// approved or not (KrewBotAccount.deleteForReset); a refusal, no connection or a closed sheet leave it as it was.
import XCTest
@testable import LocalMuseCore

@MainActor
final class ResetKrewBotTests: XCTestCase {
    final class Cloud: @unchecked Sendable {
        var paths: [String] = []
        var sheets = 0
        var cancel = false
        var deleteToken: String?
        var delete: () throws -> RelayReply = { RelayReply(200, Data(#"{"request":"r","result":{}}"#.utf8)) }
    }

    private func device(signedIn: Bool, approved: Bool = true) async throws -> (KrewBotAccount, Cloud) {
        let cloud = Cloud()
        let signIn = #"{"token":"tok","code":"7Q4M-2XRT","email":null,"emailPrivate":true,"device":{"first":false,"approved":\#(approved)},"autoJoin":false,"root":"r"}"#
        let a = KrewBotAccount(service: AccountService(base: URL(string: "http://127.0.0.1:1")!, post: { url, body in
            cloud.paths.append(url.path)
            switch url.path {
            case "/v1/account/apple":
                return RelayReply(200, try JSONEncoder().encode(["request": JSONValue.string("req"),
                                                                 "result": .string(try AccountTests.seal(signIn, to: body["key"]!, requestId: "req"))]))
            case "/v1/account/delete":
                cloud.deleteToken = body["identityToken"]?.stringValue
                return try cloud.delete()
            default:
                return RelayReply(503, Data(#"{"error":"unavailable"}"#.utf8))
            }
        }), keychainAccount: "krewbot-account-test-\(UUID().uuidString)", apple: { n in
            cloud.sheets += 1
            if cloud.cancel { throw AccountError.cancelled }
            return AppleCredential(identityToken: "apple-\(cloud.sheets)-\(n)", authorizationCode: "c", user: "u")
        }, identity: DeviceIdentity.ephemeral)
        let me = try DeviceIdentity.ephemeral()
        a.identity = { me }
        if signedIn {
            try await a.signIn()
            cloud.paths = []
            cloud.sheets = 0
        }
        return (a, cloud)
    }

    private func refused(_ code: String) -> () throws -> RelayReply { { RelayReply(400, Data(#"{"error":"\#(code)"}"#.utf8)) } }

    func testSignedInDeletesWithOneSheet() async throws {
        let (a, cloud) = try await device(signedIn: true)
        try await a.deleteForReset()
        XCTAssertEqual(cloud.sheets, 1)
        XCTAssertEqual(cloud.paths, ["/v1/account/delete"])
        XCTAssertFalse(a.signedIn)
        XCTAssertFalse(a.deleted, "nothing to say on the first screen afterwards")
    }

    func testSignedOutSignsInThenDeletesWithTheSameToken() async throws {
        for approved in [true, false] { // an unapproved device is on the account: all a deletion needs
            let (a, cloud) = try await device(signedIn: false, approved: approved)
            try await a.deleteForReset()
            XCTAssertEqual(cloud.sheets, 1, "one Apple sheet")
            XCTAssertEqual(cloud.paths.first, "/v1/account/apple")
            XCTAssertEqual(cloud.paths.last, "/v1/account/delete")
            XCTAssertEqual(cloud.deleteToken?.hasPrefix("apple-1-"), true, "the sign-in's token confirms the deletion")
            XCTAssertFalse(a.signedIn)
        }
    }

    func testAnAccountAlreadyGoneIsNoError() async throws {
        let (a, cloud) = try await device(signedIn: true)
        cloud.delete = refused("deleted")
        try await a.deleteForReset()
        XCTAssertFalse(a.signedIn)
    }

    func testARenewingSubscriptionStopsTheReset() async throws {
        let (a, cloud) = try await device(signedIn: true)
        cloud.delete = refused("subscription_active")
        do {
            try await a.deleteForReset()
            XCTFail("deleted")
        } catch let e as AccountError {
            XCTAssertEqual(e, .refused("subscription_active"))
        }
        XCTAssertTrue(a.signedIn, "nothing changes: the phone isn't wiped either")
    }

    func testNoConnectionSaysSo() async throws {
        let (a, cloud) = try await device(signedIn: true)
        cloud.delete = { throw URLError(.notConnectedToInternet) }
        do {
            try await a.deleteForReset()
            XCTFail("deleted")
        } catch let e as AccountError {
            XCTAssertEqual(e, .unreachable, "the app offers to wipe this iPhone only")
        }
        XCTAssertTrue(a.signedIn)
    }

    func testAClosedSheetDoesNothing() async throws {
        let (a, cloud) = try await device(signedIn: false)
        cloud.cancel = true
        do {
            try await a.deleteForReset()
            XCTFail("deleted")
        } catch let e as AccountError {
            XCTAssertEqual(e, .cancelled)
        }
        XCTAssertEqual(cloud.paths, [])
        XCTAssertFalse(a.signedIn)
    }
}
