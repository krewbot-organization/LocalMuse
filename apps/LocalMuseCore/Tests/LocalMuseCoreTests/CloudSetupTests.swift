// KrewBot Cloud from the iPhone (2026-11-28): the account's purchase token (from the account hash: the same on every
// device of the account, a valid v5-style UUID), and creating the hosted assistant (v1/account/cloud/create: the
// account token and Apple's transaction go, the new assistant's aid comes back and the status is read again so the
// account's join finds it; a refusal is said in words; signed out elsewhere leaves the account).
import XCTest
@testable import LocalMuseCore

final class CloudSetupTests: XCTestCase {
    override func tearDown() {
        Self.removeAccountItems()
        super.tearDown()
    }

    final class Create: @unchecked Sendable {
        var body: [String: JSONValue]?
        var refuse: String?
        var pendingOnce = true
    }

    @MainActor
    private func signedIn(_ cloud: AccountTests.Cloud, _ create: Create) async throws -> KrewBotAccount {
        let post: RelayPost = { url, body in
            switch url.path {
            case "/v1/account/cloud/create":
                create.body = body
                if let refuse = create.refuse { return RelayReply(400, Data(#"{"error":"\#(refuse)"}"#.utf8)) }
                // Placing a machine takes a while: pending first.
                if create.pendingOnce {
                    create.pendingOnce = false
                    return RelayReply(202, Data(#"{"request":"r1","secret":"s1"}"#.utf8))
                }
                return RelayReply(200, Data(#"{"request":"r1","result":{"aid":"hostedAid"}}"#.utf8))
            case "/v1/account/result" where !create.pendingOnce && create.body != nil:
                cloud.assistants = [("hostedAid", "Ada", 2)]
                return RelayReply(200, Data(#"{"request":"r1","result":{"aid":"hostedAid"}}"#.utf8))
            default: return try cloud.post(url, body)
            }
        }
        let me = try DeviceIdentity.ephemeral()
        let account = KrewBotAccount(service: AccountService(base: URL(string: "http://127.0.0.1:1")!, post: post),
                                     keychainAccount: "krewbot-account-test-\(UUID().uuidString)", allowsCloud: { _ in true },
                                     apple: { nonce in AppleCredential(identityToken: "apple-\(nonce)", authorizationCode: "code", user: "001234.apple") },
                                     identity: { me })
        try await account.signIn()
        return account
    }

    @MainActor
    func testPurchaseTokenIsTheAccountsOnEveryDevice() async throws {
        let a = try await signedIn(AccountTests.Cloud(), Create())
        let b = try await signedIn(AccountTests.Cloud(), Create())
        let token = try XCTUnwrap(a.purchaseToken)
        XCTAssertEqual(token, b.purchaseToken, "the same Apple ID: the same token")
        XCTAssertEqual(token, KrewBotAccount.purchaseToken(accountHash: AccountKeys.accountHash(sub: "001234.apple")))
        XCTAssertEqual(token.uuidString.split(separator: "-")[2].first, "5")
        XCTAssertNotEqual(token, KrewBotAccount.purchaseToken(accountHash: "another"))
        // The cloud's own vector (localmuse-cloud admin/test/appstore.test.ts): the admin makes the same token.
        XCTAssertEqual(KrewBotAccount.purchaseToken(accountHash: String(repeating: "q", count: 43)).uuidString.lowercased(),
                       "6b070db0-9507-5e7d-8aee-d1cf1cf5a675")
        let signedOut = KrewBotAccount(service: AccountService(base: URL(string: "http://127.0.0.1:1")!),
                                       keychainAccount: "krewbot-account-test-\(UUID().uuidString)")
        XCTAssertNil(signedOut.purchaseToken, "signed out: none")
    }

    @MainActor
    func testCreatingSendsTheTransactionAndFindsTheAssistantOnTheAccount() async throws {
        let cloud = AccountTests.Cloud(), create = Create()
        let account = try await signedIn(cloud, create)
        let aid = try await account.createHostedAssistant(signedTransaction: "header.payload.signature")
        XCTAssertEqual(aid, "hostedAid")
        XCTAssertEqual(create.body?["token"]?.stringValue, "tok")
        XCTAssertEqual(create.body?["transaction"]?.stringValue, "header.payload.signature")
        XCTAssertEqual(account.status?.assistants.map(\.aid), ["hostedAid"], "the status is read again: the join finds it")
    }

    /// D201: this device's StoreKit verification ID goes with the transaction (lowercased), on create and on record, so
    /// the cloud can pass it a subscription a deleted or purchase-made account held; none available, none sent.
    @MainActor
    func testCreatingAndRecordingSendTheDeviceVerificationID() async throws {
        let cloud = AccountTests.Cloud(), create = Create()
        let account = try await signedIn(cloud, create)
        let id = UUID(uuidString: "0F1E2D3C-4B5A-4968-8776-655443322110")!
        account.deviceVerificationID = { id }
        _ = try await account.createHostedAssistant(signedTransaction: "header.payload.signature")
        XCTAssertEqual(create.body?["deviceVerificationId"]?.stringValue, "0f1e2d3c-4b5a-4968-8776-655443322110")
        create.body = nil
        await account.recordSubscription(signedTransaction: "header.payload.signature")
        XCTAssertEqual(create.body?["deviceVerificationId"]?.stringValue, "0f1e2d3c-4b5a-4968-8776-655443322110")
        XCTAssertEqual(create.body?["record"], .bool(true))
        account.deviceVerificationID = { nil }
        create.body = nil
        await account.recordSubscription(signedTransaction: "header.payload.signature")
        XCTAssertNotNil(create.body)
        XCTAssertNil(create.body?["deviceVerificationId"])
    }

    @MainActor
    func testSignedOutCantCreate() async throws {
        let account = KrewBotAccount(service: AccountService(base: URL(string: "http://127.0.0.1:1")!),
                                     keychainAccount: "krewbot-account-test-\(UUID().uuidString)")
        do {
            _ = try await account.createHostedAssistant(signedTransaction: "a.b.c")
            XCTFail("created signed out")
        } catch {
            XCTAssertEqual((error as? AccountError)?.code, "signed_out")
        }
    }

    @MainActor
    func testRefusalsAreSaidAndSignedOutLeavesTheAccount() async throws {
        let cloud = AccountTests.Cloud(), create = Create()
        let account = try await signedIn(cloud, create)
        create.refuse = "subscription_expired"
        do {
            _ = try await account.createHostedAssistant(signedTransaction: "a.b.c")
            XCTFail("created with an expired subscription")
        } catch {
            XCTAssertEqual(error.localizedDescription, "Your KrewBot Cloud subscription has ended. Subscribe again to keep your assistant.")
        }
        XCTAssertTrue(account.signedIn)
        create.refuse = "signed_out"
        await XCTAssertThrowsErrorAsync(try await account.createHostedAssistant(signedTransaction: "a.b.c"))
        XCTAssertFalse(account.signedIn)
    }
}
