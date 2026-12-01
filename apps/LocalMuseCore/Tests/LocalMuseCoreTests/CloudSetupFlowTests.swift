// The private-server setup's flow (CloudSetupFlow, 2026-11-30): one creation at a time, carried on with the screen
// closed; a purchase waiting for approval finished when approved (also after a relaunch), and nothing else creating a
// server; a subscription bought for another KrewBot account explained before anything is sent.
@testable import LocalMuseCore
@testable import LocalMuseUI
import XCTest

@MainActor
final class CloudSetupFlowTests: XCTestCase {
    final class Backend: CloudSetupBackend {
        var signedIn = true
        var purchaseToken: UUID? { signedIn ? KrewBotAccount.purchaseToken(accountHash: "me") : nil }
        var creates: [String] = []
        var fail: Error?
        /// Fails this many more creates (then succeeds).
        var failures = 0
        var gate: CheckedContinuation<Void, Never>?
        var holds = false

        var appleSignIns = 0
        var purchaseSignIns: [String] = []
        /// What the cloud answers a purchase sign-in (nil: signed in).
        var purchaseRefusal: AccountError?

        func signIn() async throws {
            appleSignIns += 1
            signedIn = true
        }

        func signIn(purchase signedTransaction: String) async throws {
            purchaseSignIns.append(signedTransaction)
            if let purchaseRefusal { throw purchaseRefusal }
            signedIn = true
        }

        func create(signedTransaction: String) async throws -> CloudReady {
            creates.append(signedTransaction)
            if holds { await withCheckedContinuation { gate = $0 } }
            if failures > 0 {
                failures -= 1
                throw AccountError.unreachable
            }
            if let fail { throw fail }
            return .joined(aid: "aid")
        }
    }

    final class Store: CloudStore {
        var priceText = "$9.99/month"
        var buyTitle = "Subscribe"
        var trialEligible = true
        var signedEntitlement: String?
        var entitlementAccount: UUID?
        var loadNote = ""
        var outcome: PurchaseOutcome = .purchased(signedTransaction: "bought")

        func start() async {}
        func purchase(account: UUID?) async throws -> PurchaseOutcome {
            if case .purchased(let s) = outcome {
                signedEntitlement = s
                entitlementAccount = account
            }
            return outcome
        }
        func restore() async throws -> String? { signedEntitlement }
    }

    private var defaults: UserDefaults!

    override func setUp() async throws {
        defaults = UserDefaults(suiteName: "cloud-flow-\(UUID().uuidString)")
    }

    private func settle(_ flow: CloudSetupFlow) async {
        for _ in 0..<200 where flow.busy { try? await Task.sleep(for: .milliseconds(5)) }
    }

    func testBuysCreatesAndCloses() async {
        let backend = Backend(), store = Store()
        let flow = CloudSetupFlow(backend: backend, store: store, defaults: defaults)
        // A tap goes straight to Apple's sheets (the terms are on the card that opens it).
        flow.open()
        XCTAssertTrue(flow.busy)
        await settle(flow)
        XCTAssertEqual(backend.creates, ["bought"])
        XCTAssertEqual(flow.phase, .idle)
        XCTAssertFalse(flow.presented)
    }

    func testClosingDoesNotStopItAndOpeningAgainDoesNotStartASecond() async {
        let backend = Backend(), store = Store()
        backend.holds = true
        let flow = CloudSetupFlow(backend: backend, store: store, defaults: defaults)
        flow.open()
        flow.subscribe()
        for _ in 0..<200 where backend.gate == nil { try? await Task.sleep(for: .milliseconds(5)) }
        XCTAssertEqual(flow.phase, .creating)
        flow.close()
        flow.open()
        flow.subscribe()
        XCTAssertEqual(backend.creates.count, 1)
        backend.gate?.resume()
        await settle(flow)
        XCTAssertEqual(backend.creates.count, 1)
        XCTAssertEqual(flow.phase, .idle)
    }

    func testAFailureStaysToBeSeenWithTheScreenClosed() async {
        let backend = Backend(), store = Store()
        backend.fail = AccountError.refused("try_later")
        let flow = CloudSetupFlow(backend: backend, store: store, defaults: defaults)
        flow.open()
        flow.subscribe()
        flow.close()
        await settle(flow)
        guard case .failed = flow.phase else { return XCTFail("\(flow.phase)") }
        // Opening it again shows the error (no new attempt until Try again).
        flow.open()
        XCTAssertEqual(backend.creates.count, 1)
        backend.fail = nil
        flow.subscribe()
        await settle(flow)
        XCTAssertEqual(flow.phase, .idle)
    }

    func testAnotherAccountsSubscriptionIsExplainedBeforeAnythingIsSent() async {
        let backend = Backend(), store = Store()
        store.signedEntitlement = "theirs"
        store.entitlementAccount = KrewBotAccount.purchaseToken(accountHash: "them")
        let flow = CloudSetupFlow(backend: backend, store: store, defaults: defaults)
        flow.open()
        flow.subscribe()
        await settle(flow)
        XCTAssertEqual(backend.creates, [])
        XCTAssertEqual(flow.phase, .failed(AccountError.refused("other_account").localizedDescription))
        flow.restore()
        await settle(flow)
        XCTAssertEqual(backend.creates, [])
    }

    func testAPendingPurchaseGetsItsServerWhenApprovedAndOnlyThen() async {
        let backend = Backend(), store = Store()
        store.outcome = .pending
        let flow = CloudSetupFlow(backend: backend, store: store, defaults: defaults)
        // Not waiting for anything: an update (a renewal, a restore elsewhere) creates nothing.
        flow.approved(signedTransaction: "renewal", account: backend.purchaseToken)
        await settle(flow)
        XCTAssertEqual(backend.creates, [])
        flow.open()
        flow.subscribe()
        await settle(flow)
        XCTAssertEqual(flow.phase, .waitingForApproval)
        // Another account's approval: nothing.
        flow.approved(signedTransaction: "other", account: KrewBotAccount.purchaseToken(accountHash: "them"))
        await settle(flow)
        XCTAssertEqual(backend.creates, [])
        flow.approved(signedTransaction: "approved", account: backend.purchaseToken)
        await settle(flow)
        XCTAssertEqual(backend.creates, ["approved"])
        XCTAssertEqual(flow.phase, .idle)
        // Done: a later update creates nothing again.
        flow.approved(signedTransaction: "renewal", account: backend.purchaseToken)
        await settle(flow)
        XCTAssertEqual(backend.creates, ["approved"])
    }

    func testAnApprovalThatCouldNotBeFinishedIsFinishedAfterARelaunch() async {
        let backend = Backend(), store = Store()
        store.outcome = .pending
        let first = CloudSetupFlow(backend: backend, store: store, defaults: defaults)
        first.open()
        first.subscribe()
        await settle(first)
        // Approved while the app couldn't create (failed): still waiting.
        backend.fail = AccountError.unreachable
        first.approved(signedTransaction: "approved", account: backend.purchaseToken)
        await settle(first)
        // Relaunched: the entitlement is there, and the waiting was kept.
        backend.fail = nil
        store.signedEntitlement = "approved"
        store.entitlementAccount = backend.purchaseToken
        let relaunched = CloudSetupFlow(backend: backend, store: store, defaults: defaults)
        XCTAssertEqual(relaunched.phase, .waitingForApproval)
        relaunched.resume()
        await settle(relaunched)
        XCTAssertEqual(backend.creates, ["approved", "approved"])
        XCTAssertEqual(relaunched.phase, .idle)
        // Nothing left waiting: another launch doesn't create again.
        let again = CloudSetupFlow(backend: backend, store: store, defaults: defaults)
        again.resume()
        await settle(again)
        XCTAssertEqual(backend.creates.count, 2)
    }

    func testWaitingThatNeverEndsCanBeStoppedAndSigningOutForgetsIt() async {
        let backend = Backend(), store = Store()
        store.outcome = .pending
        let flow = CloudSetupFlow(backend: backend, store: store, defaults: defaults)
        flow.open()
        flow.subscribe()
        await settle(flow)
        XCTAssertEqual(flow.phase, .waitingForApproval)
        flow.stopWaiting()
        XCTAssertEqual(flow.phase, .idle)
        XCTAssertFalse(flow.presented)
        XCTAssertEqual(CloudSetupFlow(backend: backend, store: store, defaults: defaults).phase, .idle, "not kept for the next launch")
        flow.subscribe()
        await settle(flow)
        XCTAssertEqual(flow.phase, .waitingForApproval)
        flow.signedOut()
        XCTAssertEqual(flow.phase, .idle)
        XCTAssertEqual(CloudSetupFlow(backend: backend, store: store, defaults: defaults).phase, .idle)
    }

    func testASubscriptionWithNoAccount_anOfferCode_isUsed() async {
        let backend = Backend(), store = Store()
        store.signedEntitlement = "offer-code"
        store.entitlementAccount = nil
        let flow = CloudSetupFlow(backend: backend, store: store, defaults: defaults)
        flow.open()
        flow.subscribe()
        await settle(flow)
        XCTAssertEqual(backend.creates, ["offer-code"])
    }

    func testAnApprovalDuringOtherWorkIsLookedAtOnceItsDone() async {
        let backend = Backend(), store = Store()
        store.outcome = .pending
        let flow = CloudSetupFlow(backend: backend, store: store, defaults: defaults)
        flow.open()
        flow.subscribe()
        await settle(flow)
        // Check again is under way (holding in create) when the approval comes.
        store.outcome = .purchased(signedTransaction: "approved")
        backend.holds = true
        flow.subscribe()
        for _ in 0..<200 where backend.gate == nil { try? await Task.sleep(for: .milliseconds(5)) }
        backend.failures = 1
        flow.approved(signedTransaction: "approved", account: backend.purchaseToken)
        backend.holds = false
        backend.gate?.resume()
        // The held create failed; the approval that came meanwhile is then finished.
        for _ in 0..<200 where flow.phase != .idle { try? await Task.sleep(for: .milliseconds(5)) }
        XCTAssertEqual(flow.phase, .idle)
        XCTAssertEqual(backend.creates.count, 2)
    }

    func testSignedOut_thePurchaseIsTheSignIn_noAppleSheet() async {
        let backend = Backend(), store = Store()
        backend.signedIn = false
        let flow = CloudSetupFlow(backend: backend, store: store, defaults: defaults)
        flow.open()
        await settle(flow)
        XCTAssertEqual(backend.appleSignIns, 0)
        XCTAssertEqual(backend.purchaseSignIns, ["bought"])
        XCTAssertEqual(backend.creates, ["bought"])
        XCTAssertEqual(flow.phase, .idle)
    }

    func testSignedOut_aNewIPhoneUsesTheSubscriptionItHas() async {
        let backend = Backend(), store = Store()
        backend.signedIn = false
        store.signedEntitlement = "restored"
        let flow = CloudSetupFlow(backend: backend, store: store, defaults: defaults)
        flow.restore()
        await settle(flow)
        XCTAssertEqual(backend.purchaseSignIns, ["restored"])
        XCTAssertEqual(backend.creates, ["restored"])
    }

    func testASubscriptionOfAnAppleAccount_asksForThatSignIn() async {
        let backend = Backend(), store = Store()
        backend.signedIn = false
        backend.purchaseRefusal = .refused("sign_in_with_apple")
        store.signedEntitlement = "apple-account's"
        let flow = CloudSetupFlow(backend: backend, store: store, defaults: defaults)
        flow.open()
        await settle(flow)
        XCTAssertEqual(backend.appleSignIns, 1)
        XCTAssertEqual(backend.creates, ["apple-account's"])
    }
}
