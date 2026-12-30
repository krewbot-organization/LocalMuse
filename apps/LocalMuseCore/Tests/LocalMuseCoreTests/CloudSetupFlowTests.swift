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
        /// Apple's sign-in sheet closed instead.
        var cancelsSignIn = false
        /// The account has a hosted assistant (its status, read when asked); the times it was opened.
        var hosted = false
        var opened = 0
        /// This device holds its approval chain; the asks it made, and what an ask is refused with.
        var approved = true
        var asks = 0
        var askRefusal: Error?
        func askForApproval() async throws {
            asks += 1
            if let askRefusal { throw askRefusal }
            approved = true
        }

        /// What was asked about room, and the answers in turn (then: there's room, nothing held).
        var asked: [ServerRoom.Ask] = []
        var rooms: [Result<ServerRoom, AccountError>] = []
        var serverLate = false
        func room(_ ask: ServerRoom.Ask, tier: CloudTier, sandbox: Bool) async throws -> ServerRoom {
            asked.append(ask)
            return rooms.isEmpty ? ServerRoom(room: true) : try rooms.removeFirst().get()
        }

        func hasHostedAssistant() async throws -> Bool { hosted }
        func openHosted() async { opened += 1 }
        /// The subscriptions reported (recorded by the cloud, nothing placed).
        var records: [String] = []
        func record(signedTransaction: String) async { records.append(signedTransaction) }

        func signIn() async throws {
            if cancelsSignIn { throw AccountError.cancelled }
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
        /// Each purchase sheet shown, with whether the person was signed in by then.
        var purchases: [Bool] = []
        weak var backend: Backend?
        /// While Apple's sheet is up (Transaction.updates handing over a purchase meanwhile).
        var whileSheet: (() -> Void)?

        /// The plan each purchase was for.
        var tiers: [CloudTier] = []
        func priceText(_ tier: CloudTier) -> String { "\(tier.price)/month" }
        func start() async {}
        func purchase(_ tier: CloudTier, account: UUID?) async throws -> PurchaseOutcome {
            tiers.append(tier)
            purchases.append(backend?.signedIn == true)
            whileSheet?()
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

    // "Get a private server" opens the plan screen first, Base preselected, nothing started; the button buys the
    // plan chosen there. Opened again under way, it shows the setup, not the plans.
    func testThePlanScreenComesFirstAndBuysThePlanChosen() async {
        let backend = Backend(), store = Store()
        store.backend = backend
        let flow = CloudSetupFlow(backend: backend, store: store, defaults: defaults)
        flow.tier = .pro
        flow.choose()
        XCTAssertTrue(flow.presented)
        XCTAssertTrue(flow.choosing)
        XCTAssertEqual(flow.tier, .base, "Base preselected")
        XCTAssertFalse(flow.busy)
        XCTAssertEqual(store.tiers, [])
        flow.open(tier: .plus)
        XCTAssertFalse(flow.choosing)
        await settle(flow)
        XCTAssertEqual(store.tiers, [.plus])
        XCTAssertEqual(backend.creates, ["bought"])

        // A plain open (a launch's handed-over purchase, an older path) buys Base.
        let other = CloudSetupFlow(backend: Backend(), store: Store(), defaults: defaults)
        other.open()
        await settle(other)
        XCTAssertEqual((other.store as? Store)?.tiers, [.base])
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
        backend.fail = AccountError.unreachable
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

    // Another account's subscription on this Apple ID goes to the cloud, which hands it over when this device was
    // given it (its device verification) or refuses `other_account`; nothing is bought.
    func testAnotherAccountsSubscriptionGoesToTheCloudWhichDecides() async {
        let backend = Backend(), store = Store()
        store.signedEntitlement = "theirs"
        store.entitlementAccount = KrewBotAccount.purchaseToken(accountHash: "them")
        backend.fail = AccountError.refused("other_account")
        let flow = CloudSetupFlow(backend: backend, store: store, defaults: defaults)
        flow.open()
        await settle(flow)
        XCTAssertEqual(backend.creates, ["theirs"])
        XCTAssertEqual(store.purchases, [])
        XCTAssertEqual(flow.phase, .failed(AccountError.refused("other_account").localizedDescription))
        backend.fail = nil
        flow.restore()
        await settle(flow)
        XCTAssertEqual(backend.creates, ["theirs", "theirs"])
        XCTAssertEqual(flow.phase, .idle, "handed over")
    }

    // A device without its approval chain asks, and waits, before Apple's sheet: nothing is charged that cloud/create
    // would refuse (a device another one removed sees automatic join on, yet waits for an Allow). Denied: said instead.
    func testAnUnapprovedDeviceIsApprovedBeforeTheAppStoreOpens() async {
        let backend = Backend(), store = Store()
        store.backend = backend
        backend.approved = false
        let flow = CloudSetupFlow(backend: backend, store: store, defaults: defaults)
        flow.open()
        await settle(flow)
        XCTAssertEqual(backend.asks, 1)
        XCTAssertEqual(store.purchases, [true])
        XCTAssertEqual(backend.creates, ["bought"])

        let denied = Backend(), other = Store()
        denied.approved = false
        denied.askRefusal = AccountError.refused("denied")
        let flow2 = CloudSetupFlow(backend: denied, store: other, defaults: defaults)
        flow2.open()
        await settle(flow2)
        XCTAssertEqual(other.purchases, [], "no sheet")
        XCTAssertEqual(flow2.phase, .failed(AccountError.refused("denied").localizedDescription))
    }

    // Approved on the account with its chain not here (its answer pruned): the ask's `approved` lets the purchase go on,
    // and cloud/create decides.
    func testAnAskAnsweredApprovedGoesOnToThePurchase() async {
        let backend = Backend(), store = Store()
        store.backend = backend
        backend.approved = false
        backend.askRefusal = AccountError.refused("approved")
        let flow = CloudSetupFlow(backend: backend, store: store, defaults: defaults)
        flow.open()
        await settle(flow)
        XCTAssertEqual(store.purchases, [true])
        XCTAssertEqual(backend.creates, ["bought"])
    }

    // other_account for another account's subscription (on this Apple ID) leaves this account's own purchase,
    // bought earlier and not made yet, to be made at the next launch.
    func testAnotherAccountsRefusalKeepsThisAccountsPurchaseMarked() async {
        let backend = Backend(), store = Store()
        backend.failures = 1
        let flow = CloudSetupFlow(backend: backend, store: store, defaults: defaults)
        flow.open()
        await settle(flow) // bought, its server not made: marked
        store.signedEntitlement = "theirs"
        store.entitlementAccount = KrewBotAccount.purchaseToken(accountHash: "them")
        backend.fail = AccountError.refused("other_account")
        flow.subscribe()
        await settle(flow)
        backend.fail = nil
        store.signedEntitlement = "bought"
        store.entitlementAccount = backend.purchaseToken
        let relaunched = CloudSetupFlow(backend: backend, store: store, defaults: defaults)
        relaunched.resume()
        await settle(relaunched)
        XCTAssertEqual(backend.creates, ["bought", "theirs", "bought"])
    }

    // Refused not_approved after buying (approval lost): kept for the next launch, and the screen asks for approval,
    // then makes the server with the subscription bought.
    func testNotApprovedIsKeptAndAskingForApprovalFinishesIt() async {
        let backend = Backend(), store = Store()
        backend.fail = AccountError.refused("not_approved")
        let flow = CloudSetupFlow(backend: backend, store: store, defaults: defaults)
        flow.open()
        await settle(flow)
        XCTAssertTrue(flow.needsDeviceApproval)
        let relaunched = CloudSetupFlow(backend: backend, store: store, defaults: defaults)
        relaunched.resume()
        await settle(relaunched)
        XCTAssertEqual(backend.creates, ["bought", "bought"], "not final")
        backend.fail = nil
        backend.approved = false
        flow.askForApproval()
        await settle(flow)
        XCTAssertEqual(backend.asks, 1)
        XCTAssertEqual(backend.creates.count, 3)
        XCTAssertEqual(store.purchases.count, 1, "bought once")
        XCTAssertEqual(flow.phase, .idle)
    }

    // The cloud's 5xx, an answer that never came (202 past the wait) or a code this app doesn't know: the purchase is
    // made at the next launch, as for try_later.
    func testAServerErrorOrAnUnansweredCreateIsMadeAtTheNextLaunch() async {
        for code in ["http_502", "internal", "http_202", "something_new"] {
            let backend = Backend(), store = Store()
            let d = UserDefaults(suiteName: "cloud-flow-\(UUID().uuidString)")
            backend.fail = AccountError.refused(code)
            let flow = CloudSetupFlow(backend: backend, store: store, defaults: d)
            flow.open()
            await settle(flow)
            backend.fail = nil
            let relaunched = CloudSetupFlow(backend: backend, store: store, defaults: d)
            relaunched.resume()
            await settle(relaunched)
            XCTAssertEqual(backend.creates.count, 2, code)
        }
    }

    // MARK: - room before paying

    private func wait(_ what: () -> Bool) async {
        for _ in 0..<400 where !what() { try? await Task.sleep(for: .milliseconds(5)) }
    }

    // Full: said before Apple's sheet, nothing bought. Notify me, Stop notifying me; opened again, it's asked again.
    func testFullIsSaidBeforeApplesSheet() async {
        let backend = Backend(), store = Store()
        backend.rooms = [.success(ServerRoom(room: false)), .success(ServerRoom(room: false, listed: true)),
                         .failure(.unreachable), .success(ServerRoom(room: false))]
        let flow = CloudSetupFlow(backend: backend, store: store, defaults: defaults)
        flow.open(tier: .plus)
        await settle(flow)
        XCTAssertEqual(flow.phase, .full(listed: false))
        XCTAssertEqual(store.purchases, [])
        flow.tellMe(true)
        await settle(flow)
        XCTAssertEqual(flow.phase, .full(listed: true))
        flow.tellMe(false)
        await settle(flow)
        XCTAssertEqual(flow.phase, .full(listed: true), "not reached: still on it")
        XCTAssertNotNil(flow.listError)
        flow.tellMe(false)
        await settle(flow)
        XCTAssertEqual(flow.phase, .full(listed: false))
        XCTAssertNil(flow.listError)
        XCTAssertEqual(backend.asked, [.hold, .tellMe(true), .tellMe(false), .tellMe(false)])
        flow.close()
        XCTAssertEqual(flow.phase, .idle)
        flow.open()
        await settle(flow)
        XCTAssertEqual(store.purchases.count, 1)
    }

    // Signed in, the plan screen asks at once: a promised place says until when; closed unpaid, it's given up.
    func testThePlanScreenSaysAHeldPlaceAndClosingGivesItUp() async {
        let backend = Backend(), store = Store()
        let until = Date(timeIntervalSince1970: 1_798_920_900)
        backend.rooms = [.success(ServerRoom(room: true, until: until, listed: true))]
        let flow = CloudSetupFlow(backend: backend, store: store, defaults: defaults)
        flow.choose()
        await wait { flow.heldUntil != nil }
        XCTAssertEqual(flow.heldUntil, until)
        XCTAssertTrue(flow.choosing)
        flow.close()
        await wait { backend.asked.count == 2 }
        XCTAssertEqual(backend.asked, [.hold, .giveUp])

        backend.rooms = [.success(ServerRoom(room: false))]
        flow.choose()
        await wait { flow.phase != .idle }
        XCTAssertEqual(flow.phase, .full(listed: false))
        XCTAssertFalse(flow.choosing)
    }

    // Apple's sheet closed: the place goes. Bought: it doesn't. Not answered: nothing is sold.
    func testThePlaceGoesWithApplesSheetClosedAndNotWithAPurchase() async {
        let backend = Backend(), store = Store()
        let held = ServerRoom(room: true, until: Date().addingTimeInterval(900))
        backend.rooms = [.success(held)]
        store.outcome = .cancelled
        let flow = CloudSetupFlow(backend: backend, store: store, defaults: defaults)
        flow.open()
        await settle(flow)
        await wait { backend.asked.count == 2 }
        XCTAssertEqual(backend.asked, [.hold, .giveUp])

        backend.asked = []
        backend.rooms = [.failure(.unreachable)]
        flow.open()
        await settle(flow)
        XCTAssertEqual(flow.phase, .failed(AccountError.unreachable.localizedDescription))
        XCTAssertEqual(store.purchases.count, 1)
        flow.close()

        backend.asked = []
        backend.rooms = [.success(held)]
        store.outcome = .purchased(signedTransaction: "bought")
        flow.open()
        await settle(flow)
        flow.close()
        try? await Task.sleep(for: .milliseconds(30))
        XCTAssertEqual(backend.asked, [.hold])
        XCTAssertEqual(backend.creates, ["bought"])
    }

    // Paid, the server late: said, asked for again by itself, never bought twice.
    func testALateServerIsWaitedFor() async {
        let backend = Backend(), store = Store()
        backend.fail = AccountError.refused("try_later")
        let flow = CloudSetupFlow(backend: backend, store: store, defaults: defaults)
        flow.lateEvery = .milliseconds(10)
        flow.open()
        await wait { backend.creates.count >= 3 }
        XCTAssertGreaterThanOrEqual(backend.creates.count, 3)
        XCTAssertEqual(flow.phase, .serverLate)
        backend.fail = nil
        await wait { flow.phase == .idle }
        XCTAssertEqual(flow.phase, .idle)
        XCTAssertEqual(store.purchases.count, 1)

        // Bought on the Mac: nothing sold here, and the server opened once the account has it.
        let other = Backend(), otherStore = Store()
        other.serverLate = true
        let second = CloudSetupFlow(backend: other, store: otherStore, defaults: UserDefaults(suiteName: "cloud-flow-\(UUID().uuidString)"))
        second.lateEvery = .milliseconds(10)
        second.open()
        await wait { second.phase == .serverLate }
        XCTAssertEqual(second.phase, .serverLate)
        XCTAssertEqual(otherStore.purchases, [])
        other.hosted = true
        await wait { other.opened == 1 }
        XCTAssertEqual(other.opened, 1)
    }

    // Check again, waiting for Ask to Buy: the App Store read again, never its purchase sheet again; approved, the server.
    func testCheckAgainNeverReopensThePurchaseSheet() async {
        let backend = Backend(), store = Store()
        store.outcome = .pending
        let flow = CloudSetupFlow(backend: backend, store: store, defaults: defaults)
        flow.open()
        await settle(flow)
        XCTAssertEqual(flow.phase, .waitingForApproval)
        flow.checkAgain()
        await settle(flow)
        XCTAssertEqual(store.purchases.count, 1)
        XCTAssertEqual(flow.phase, .waitingForApproval)
        store.signedEntitlement = "approved"
        store.entitlementAccount = backend.purchaseToken
        flow.checkAgain()
        for _ in 0..<200 where backend.creates.isEmpty || flow.busy { try? await Task.sleep(for: .milliseconds(5)) }
        XCTAssertEqual(backend.creates, ["approved"])
        XCTAssertEqual(store.purchases.count, 1)
    }

    // Subscribed with no server (Ask to Buy approved after Stop waiting): the card offers to set it up, and that uses
    // the subscription, no second purchase. Another account's, or signed out: not offered.
    func testASubscriptionWithNoServerIsOfferedToSetUp() async {
        let backend = Backend(), store = Store()
        let flow = CloudSetupFlow(backend: backend, store: store, defaults: defaults)
        XCTAssertFalse(flow.subscribedNoServer)
        store.signedEntitlement = "approved"
        store.entitlementAccount = KrewBotAccount.purchaseToken(accountHash: "them")
        XCTAssertFalse(flow.subscribedNoServer)
        store.entitlementAccount = backend.purchaseToken
        XCTAssertTrue(flow.subscribedNoServer)
        backend.signedIn = false
        XCTAssertFalse(flow.subscribedNoServer)
        backend.signedIn = true
        flow.open()
        await settle(flow)
        XCTAssertEqual(backend.creates, ["approved"])
        XCTAssertEqual(store.purchases, [])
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

    // 2026-12-01 (a tester: signed in, closed the purchase sheet, bought on the second try, no server): a purchase
    // StoreKit hands over on its own (Transaction.updates) after its sheet said cancelled is this device's purchase.
    func testAPurchaseThatArrivesAfterTheSheetSaidCancelledGetsItsServer() async {
        let backend = Backend(), store = Store()
        store.outcome = .cancelled
        let flow = CloudSetupFlow(backend: backend, store: store, defaults: defaults)
        flow.open()
        await settle(flow)
        XCTAssertEqual(flow.phase, .idle)
        XCTAssertFalse(flow.presented)
        flow.approved(signedTransaction: "late", account: backend.purchaseToken)
        await settle(flow)
        XCTAssertEqual(backend.creates, ["late"])
        XCTAssertEqual(flow.phase, .idle)
        // Done: a renewal later creates nothing again.
        flow.approved(signedTransaction: "renewal", account: backend.purchaseToken)
        await settle(flow)
        XCTAssertEqual(backend.creates, ["late"])
    }

    // The same, handed over while the second sheet is still up (it then says cancelled): made once that's done.
    func testAPurchaseHandedOverWhileTheSheetIsUpGetsItsServer() async {
        let backend = Backend(), store = Store()
        store.outcome = .cancelled
        let flow = CloudSetupFlow(backend: backend, store: store, defaults: defaults)
        flow.open()
        await settle(flow)
        store.whileSheet = {
            store.signedEntitlement = "bought"
            store.entitlementAccount = backend.purchaseToken
            flow.approved(signedTransaction: "bought", account: backend.purchaseToken)
        }
        flow.open()
        await settle(flow)
        for _ in 0..<200 where backend.creates.isEmpty || flow.busy { try? await Task.sleep(for: .milliseconds(5)) }
        XCTAssertEqual(backend.creates, ["bought"])
        XCTAssertEqual(flow.phase, .idle)
    }

    // Bought, and the server's creation failed (or the app closed meanwhile): made at the next launch, once.
    func testABoughtPurchaseWithNoServerIsFinishedAtTheNextLaunch() async {
        let backend = Backend(), store = Store()
        backend.failures = 1
        let flow = CloudSetupFlow(backend: backend, store: store, defaults: defaults)
        flow.open()
        await settle(flow)
        guard case .failed = flow.phase else { return XCTFail("\(flow.phase)") }
        let relaunched = CloudSetupFlow(backend: backend, store: store, defaults: defaults)
        XCTAssertEqual(relaunched.phase, .idle, "not shown as waiting for approval")
        relaunched.resume()
        await settle(relaunched)
        XCTAssertEqual(backend.creates, ["bought", "bought"])
        XCTAssertEqual(relaunched.phase, .idle)
        let again = CloudSetupFlow(backend: backend, store: store, defaults: defaults)
        again.resume()
        await settle(again)
        XCTAssertEqual(backend.creates.count, 2)
    }

    // Refused for good (here: ended): not sent again at every launch; nothing waits after a plain cancel either.
    func testARefusalOrAPlainCancelLeavesNothingForTheNextLaunch() async {
        let backend = Backend(), store = Store()
        backend.fail = AccountError.refused("subscription_expired")
        let flow = CloudSetupFlow(backend: backend, store: store, defaults: defaults)
        flow.open()
        await settle(flow)
        let relaunched = CloudSetupFlow(backend: backend, store: store, defaults: defaults)
        relaunched.resume()
        await settle(relaunched)
        XCTAssertEqual(backend.creates.count, 1)
        // A cancelled sheet, relaunched: an update (a subscription bought elsewhere) creates nothing.
        let cancelled = Store()
        cancelled.outcome = .cancelled
        let other = UserDefaults(suiteName: "cloud-flow-\(UUID().uuidString)")
        let first = CloudSetupFlow(backend: backend, store: cancelled, defaults: other)
        first.open()
        await settle(first)
        let next = CloudSetupFlow(backend: backend, store: cancelled, defaults: other)
        next.approved(signedTransaction: "elsewhere", account: backend.purchaseToken)
        next.resume()
        await settle(next)
        XCTAssertEqual(backend.creates.count, 1)
    }

    // Sign in with Apple first, then the purchase sheet; the purchase is never the sign-in.
    func testSignedOutSignsInBeforeThePurchase() async {
        let backend = Backend(), store = Store()
        backend.signedIn = false
        store.backend = backend
        let flow = CloudSetupFlow(backend: backend, store: store, defaults: defaults)
        flow.open()
        await settle(flow)
        XCTAssertEqual(store.purchases, [true], "the purchase sheet only once signed in")
        XCTAssertEqual(store.entitlementAccount, KrewBotAccount.purchaseToken(accountHash: "me"), "bought for the signed-in account")
        XCTAssertEqual(backend.creates, ["bought"])
    }

    func testClosingTheSignInSheetBuysNothing() async {
        let backend = Backend(), store = Store()
        backend.signedIn = false
        backend.cancelsSignIn = true
        store.backend = backend
        let flow = CloudSetupFlow(backend: backend, store: store, defaults: defaults)
        flow.open()
        await settle(flow)
        XCTAssertEqual(store.purchases, [])
        XCTAssertEqual(backend.creates, [])
        XCTAssertEqual(flow.phase, .idle)
        XCTAssertFalse(flow.presented)
    }

    // Restore purchases signs in first, then sends this Apple Account's subscription to cloud/create again.
    func testRestoreSignsInFirstThenCreatesAgain() async {
        let backend = Backend(), store = Store()
        backend.signedIn = false
        store.signedEntitlement = "had"
        store.entitlementAccount = KrewBotAccount.purchaseToken(accountHash: "me")
        let flow = CloudSetupFlow(backend: backend, store: store, defaults: defaults)
        flow.restore()
        await settle(flow)
        XCTAssertTrue(backend.signedIn)
        XCTAssertEqual(backend.creates, ["had"])
    }

    func testRestoreWithTheSignInClosedSendsNothing() async {
        let backend = Backend(), store = Store()
        backend.signedIn = false
        backend.cancelsSignIn = true
        store.signedEntitlement = "had"
        let flow = CloudSetupFlow(backend: backend, store: store, defaults: defaults)
        flow.restore()
        await settle(flow)
        XCTAssertEqual(backend.creates, [])
    }

    // One private server per account: the cloud's refusal is said in words.
    func testASecondServerIsRefusedInWords() async {
        let backend = Backend(), store = Store()
        backend.fail = AccountError.refused("one_per_account")
        let flow = CloudSetupFlow(backend: backend, store: store, defaults: defaults)
        flow.open()
        await settle(flow)
        guard case .failed(let words) = flow.phase else { return XCTFail("not failed: \(flow.phase)") }
        XCTAssertEqual(words, CloudSetupFlow.onlyOne)
    }

    // Signed in to an account that has a server (an admin's, or bought), with a subscription on this Apple ID:
    // the server is opened; nothing is bought and cloud/create is never called.
    func testSigningInWithAServerOpensItAndCreatesNothing() async {
        let backend = Backend(), store = Store()
        backend.signedIn = false
        backend.hosted = true
        store.backend = backend
        store.signedEntitlement = "on-this-apple-id"
        store.entitlementAccount = KrewBotAccount.purchaseToken(accountHash: "me")
        let flow = CloudSetupFlow(backend: backend, store: store, defaults: defaults)
        flow.open()
        await settle(flow)
        XCTAssertTrue(backend.signedIn)
        XCTAssertEqual(backend.creates, [], "the subscription is left unused")
        XCTAssertEqual(store.purchases, [])
        XCTAssertEqual(backend.opened, 1)
        XCTAssertEqual(flow.phase, .idle, "no error screen")
        XCTAssertFalse(flow.presented)
        // Restore purchases: the same.
        flow.restore()
        await settle(flow)
        XCTAssertEqual(backend.creates, [])
        XCTAssertEqual(backend.opened, 2)
        XCTAssertFalse(flow.presented)
        // A purchase approved later (Ask to Buy) and a relaunch's resume: nothing created either.
        store.outcome = .pending
        store.signedEntitlement = nil
        backend.hosted = false
        flow.subscribe()
        await settle(flow)
        XCTAssertEqual(flow.phase, .waitingForApproval)
        backend.hosted = true
        flow.approved(signedTransaction: "approved", account: backend.purchaseToken)
        await settle(flow)
        XCTAssertEqual(backend.creates, [])
        XCTAssertEqual(flow.phase, .idle)
    }

    // 2026-12-02: with a server, the Apple ID's subscription (a resubscription, one bought elsewhere) is still reported, so
    // the cloud records it with its notices (a cancel) and the account page shows it as it is; nothing is created.
    func testWithAServerTheSubscriptionIsReportedNotCreated() async {
        let backend = Backend(), store = Store()
        backend.hosted = true
        store.backend = backend
        store.signedEntitlement = "resubscribed"
        store.entitlementAccount = KrewBotAccount.purchaseToken(accountHash: "me")
        let flow = CloudSetupFlow(backend: backend, store: store, defaults: defaults)
        let reported = { (n: Int) async in for _ in 0..<200 where backend.records.count < n { try? await Task.sleep(for: .milliseconds(5)) } }
        flow.resume() // a launch, a sign-in
        await reported(1)
        XCTAssertEqual(backend.records, ["resubscribed"])
        flow.open() // signing in with a server, the welcome card, Restore purchases
        await settle(flow)
        await reported(2)
        XCTAssertEqual(backend.records, ["resubscribed", "resubscribed"])
        flow.approved(signedTransaction: "renewed", account: backend.purchaseToken) // StoreKit: nothing was waiting
        await reported(3)
        XCTAssertEqual(backend.records.last, "renewed")
        flow.approved(signedTransaction: "theirs", account: UUID()) // another account's: not ours to report
        try? await Task.sleep(for: .milliseconds(50))
        XCTAssertEqual(backend.records.count, 3)
        XCTAssertEqual(backend.creates, [])
        XCTAssertEqual(store.purchases, [])
    }

    // An account whose only server's subscription ended gets it back by subscribing again (Resubscribe).
    func testOnlyAnEndedServerStillSubscribes() async {
        let backend = Backend(), store = Store()
        backend.hosted = false // hasHostedAssistant leaves out one whose subscription ended
        let flow = CloudSetupFlow(backend: backend, store: store, defaults: defaults)
        flow.open()
        await settle(flow)
        XCTAssertEqual(backend.creates, ["bought"])
    }

    // Settings → Account's "Get another private server": with a server, the message and no purchase.
    func testGetAnotherWithAServerSaysOnlyOneAndBuysNothing() async {
        let backend = Backend(), store = Store()
        backend.hosted = true
        store.backend = backend
        let flow = CloudSetupFlow(backend: backend, store: store, defaults: defaults)
        flow.getAnother()
        await settle(flow)
        XCTAssertEqual(flow.notice, "At the moment you can only have one hosted server.")
        XCTAssertEqual(store.purchases, [])
        XCTAssertEqual(backend.creates, [])
        XCTAssertFalse(flow.presented)
        XCTAssertEqual(flow.phase, .idle)
    }

    // With no server yet, Get another opens the plan screen (not a spinner: nothing is under way by then).
    func testGetAnotherWithNoServerOpensThePlanScreen() async {
        let backend = Backend(), store = Store()
        backend.hosted = false
        store.backend = backend
        let flow = CloudSetupFlow(backend: backend, store: store, defaults: defaults)
        flow.getAnother()
        await settle(flow)
        XCTAssertTrue(flow.choosing)
        XCTAssertTrue(flow.presented)
        XCTAssertFalse(flow.busy)
        XCTAssertEqual(store.purchases, [])
    }

    // The owner's devices are told the subscription ended for this assistant only, and only once it has.
    func testPausedOnlyOnceItsOwnSubscriptionEnded() throws {
        var s = try JSONDecoder().decode(AccountStatus.self, from: Data(try AccountTests().vectors().status.plain.utf8))
        let aid = try XCTUnwrap(s.assistants.first?.aid)
        XCTAssertFalse(PausedBanner.ended(aid: aid, status: s), "active")
        s.assistants[0].subscription = AccountStatus.Subscription(state: "ended", autoRenew: false)
        XCTAssertTrue(PausedBanner.ended(aid: aid, status: s))
        XCTAssertFalse(PausedBanner.ended(aid: "another", status: s))
        XCTAssertFalse(PausedBanner.ended(aid: aid, status: nil), "a guest has no status for it: the connection says so")
    }
}
