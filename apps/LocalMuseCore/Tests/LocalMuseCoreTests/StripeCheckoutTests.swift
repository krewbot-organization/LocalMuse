// KrewBot Cloud bought on the Mac with Stripe: the subscription's store as the account's status
// says it, what each device shows for it (the buy button, the iPhone's storefront rule, Delete account's warning), the
// sheet's return links, the accounts service's checkout, portal and nudge calls, and the Mac's purchase from Checkout
// to its server (MacCheckout, against a stand-in).
import XCTest
@testable import LocalMuseCore
@testable import LocalMuseUI

final class StripeCheckoutTests: XCTestCase {
    override func tearDown() {
        Self.removeAccountItems()
        super.tearDown()
    }

    private func status(_ subscription: String?) throws -> AccountStatus {
        let sub = subscription.map { #","subscription":\#($0)"# } ?? ""
        let plain = #"{"code":"7Q4M-2XRT","emailPrivate":true,"autoJoin":false,"plan":"free","status":"active","features":{"moveToCloud":false,"cloudVouchers":false},"maxDevices":{"mac":2,"mobile":2},"hosted":[],"devices":[],"assistants":[{"aid":"A","publicJwk":{"kty":"EC","crv":"P-256","x":"x","y":"y"},"relayUrl":"wss://relay.example","place":"hosted"\#(sub)}],"approvals":[]}"#
        return try JSONDecoder().decode(AccountStatus.self, from: Data(plain.utf8))
    }

    // An older cloud sends no store: the App Store's (which still blocks Delete while it renews). A Stripe one never
    // blocks it: Delete cancels it, and says so; its paid days aren't "lost" (those words are the App Store's).
    func testTheStoreDecidesDeleteAndItsWarning() throws {
        let apple = try status(#"{"state":"active","autoRenew":true,"endsAt":1797062400}"#)
        XCTAssertNil(apple.subscription?.store)
        XCTAssertEqual(apple.subscription?.stripe, false)
        XCTAssertTrue(apple.deleteWaitsForCancel)
        XCTAssertFalse(apple.deleteCancelsStripe)

        let stripe = try status(#"{"store":"stripe","state":"active","autoRenew":true,"endsAt":1797062400}"#)
        XCTAssertEqual(stripe.subscription?.stripe, true)
        XCTAssertFalse(stripe.deleteWaitsForCancel, "No cancel first for Stripe")
        XCTAssertTrue(stripe.deleteCancelsStripe)
        XCTAssertTrue(AccountSection.deleteMessage(stripe).hasSuffix(
            "Deleting your account cancels your KrewBot Cloud subscription now. The unused days are refunded to your card."))

        let stripeOff = try status(#"{"store":"stripe","state":"active","autoRenew":false,"endsAt":1797062400}"#)
        XCTAssertFalse(stripeOff.paidDaysLeft)
        XCTAssertTrue(AccountSection.deleteMessage(stripeOff).contains("refunded to your card"))

        let appleOff = try status(#"{"store":"appstore","state":"active","autoRenew":false,"endsAt":1797062400}"#)
        XCTAssertTrue(AccountSection.deleteMessage(appleOff).contains("the days left are lost"))
        XCTAssertFalse(AccountSection.deleteMessage(appleOff).contains("refunded"))

        let ended = try status(#"{"store":"stripe","state":"ended","autoRenew":false}"#)
        XCTAssertFalse(ended.deleteCancelsStripe)
        XCTAssertFalse(AccountSection.deleteMessage(ended).contains("subscription"))
    }

    // The free week once per account: one that had a subscription (an ended one) resubscribes; a paused server
    // doesn't count as running, so the page sells again; an admin's (no subscription) does.
    func testTheButtonSaysTrialOrResubscribe() throws {
        XCTAssertEqual(MacCheckout.buyTitle(nil), "Start your free trial now")
        var none = try status(nil)
        none.assistants = []
        XCTAssertEqual(MacCheckout.buyTitle(none), "Start your free trial now")
        XCTAssertFalse(none.hasRunningHostedAssistant)
        let ended = try status(#"{"store":"stripe","state":"ended","autoRenew":false}"#)
        XCTAssertEqual(MacCheckout.buyTitle(ended), "Resubscribe")
        XCTAssertFalse(ended.hasRunningHostedAssistant)
        XCTAssertTrue(try status(nil).hasRunningHostedAssistant, "an admin's server runs with no subscription")
        XCTAssertTrue(try status(#"{"state":"grace","autoRenew":true}"#).hasRunningHostedAssistant)
    }

    // The iPhone links out to Stripe's portal on the US storefront only; elsewhere it only says where to manage it.
    func testTheIPhoneLinksOutOnlyInTheUS() {
        XCTAssertTrue(AccountSubscriptionSection.linksOut(storefront: "USA"))
        for other in ["ITA", "GBR", "CAN", nil] { XCTAssertFalse(AccountSubscriptionSection.linksOut(storefront: other)) }
        XCTAssertEqual(AccountSubscriptionSection.summary(.init(store: "stripe", state: "ended", autoRenew: false)), "Ended")
        XCTAssertEqual(AccountSubscriptionSection.summary(.init(store: "stripe", state: "grace", autoRenew: true)), "Payment didn't go through")
        XCTAssertTrue(AccountSubscriptionSection.summary(.init(store: "stripe", state: "active", autoRenew: false, endsAt: 1_797_062_400)).hasPrefix("Ends "))
    }

    // The accounts service sends the sheet on to krewbot://stripe: paid with its session, cancelled, or back from
    // the portal. Anything else is taken as closed unpaid.
    func testTheSheetsReturnLinks() {
        XCTAssertEqual(StripeReturn(URL(string: "krewbot://stripe?session=cs_test_a1B2")), .paid(session: "cs_test_a1B2"))
        XCTAssertEqual(StripeReturn(URL(string: "krewbot://stripe?session=cs_live_Z9")), .paid(session: "cs_live_Z9"))
        XCTAssertEqual(StripeReturn(URL(string: "krewbot://stripe?cancelled=1")), .cancelled)
        XCTAssertEqual(StripeReturn(URL(string: "krewbot://stripe")), .back)
        XCTAssertEqual(StripeReturn(nil), .cancelled, "closed by the person")
        XCTAssertEqual(StripeReturn(URL(string: "krewbot://stripe?session=../x")), .cancelled)
        XCTAssertEqual(StripeReturn(URL(string: "krewbot://apple-signin?session=cs_test_a1")), .cancelled)
        XCTAssertEqual(StripeReturn(URL(string: "https://stripe?session=cs_test_a1")), .cancelled)
    }

    // Checkout's and the portal's links come encrypted to this device's one-time key; the nudge carries the session.
    @MainActor
    func testTheAccountsCheckoutPortalAndNudge() async throws {
        let cloud = AccountTests.Cloud()
        let account = AccountTests.account(cloud, identity: try DeviceIdentity.ephemeral())
        do { _ = try await account.checkoutURL(); XCTFail("signed out") } catch let e as AccountError { XCTAssertEqual(e.code, "signed_out") }
        try await account.signIn()
        let checkout = try await account.checkoutURL()
        XCTAssertEqual(checkout.host, "checkout.stripe.com")
        XCTAssertNotNil(cloud.bodies["cloud/checkout"]?["key"])
        XCTAssertEqual(cloud.bodies["cloud/checkout"]?["token"]?.stringValue, "tok")
        XCTAssertNil(cloud.bodies["cloud/checkout"]?["tier"], "Base: no tier sent (an older cloud takes it)")
        // Another plan is asked for by name.
        _ = try await account.checkoutURL(tier: .plus)
        XCTAssertEqual(cloud.bodies["cloud/checkout"]?["tier"]?.stringValue, "plus")
        // Apply now: the owner's token and the assistant.
        try await account.applyTier(aid: "A1")
        XCTAssertEqual(cloud.bodies["cloud/apply-tier"]?["aid"]?.stringValue, "A1")
        XCTAssertEqual(cloud.bodies["cloud/apply-tier"]?["token"]?.stringValue, "tok")
        let portal = try await account.portalURL()
        XCTAssertEqual(portal.host, "billing.stripe.com")
        let notYet = try await account.checkoutDone(session: "cs_test_a1")
        XCTAssertNil(notYet)
        XCTAssertEqual(cloud.bodies["cloud/checkout/done"]?["session"]?.stringValue, "cs_test_a1")
        cloud.placed = "A1"
        let placed = try await account.checkoutDone(session: "cs_test_a1")
        XCTAssertEqual(placed, "A1")
    }

    // MARK: - the Mac's purchase

    /// A stand-in for the account and Stripe's sheet: the sheet's answer, the nudge's answers in turn, the status's.
    @MainActor
    private final class Stand {
        var link: Result<URL, AccountError> = .success(URL(string: "https://checkout.stripe.com/c/pay/cs_test_a1")!)
        var sheet: StripeReturn = .paid(session: "cs_test_a1")
        var nudges: [Result<String?, AccountError>] = []
        var placedInStatus: String?
        var sheets = 0, nudged = 0, statusReads = 0, asks = 0
        var approved = true
        var asked: [ServerRoom.Ask] = []
        var room = ServerRoom(room: true)
        var late = false
        var askError: AccountError?
        /// The plan each checkout was asked for.
        var tiers: [CloudTier] = []

        func checkout() -> MacCheckout {
            let c = MacCheckout(backend: .init(link: { self.tiers.append($0); return try self.link.get() }, sheet: { _ in
                self.sheets += 1
                return self.sheet
            }, done: { _ in
                self.nudged += 1
                return self.nudges.isEmpty ? nil : try self.nudges.removeFirst().get()
            }, readStatus: {
                self.statusReads += 1
                return self.placedInStatus
            }, ask: {
                self.asks += 1
                if let e = self.askError { throw e }
                self.approved = true
            }, approved: { self.approved }, room: { ask, _ in
                self.asked.append(ask)
                return self.room
            }, serverLate: { self.late }))
            c.lateEvery = .milliseconds(5)
            c.nudgeEvery = .milliseconds(5)
            c.nudgeFor = .milliseconds(60)
            c.statusEvery = .milliseconds(5)
            c.giveUpAfter = .milliseconds(200)
            return c
        }
    }

    // Paid: nudged until the cloud says it's placed. Closed unpaid: back where it was, nothing asked.
    @MainActor
    func testPaidIsNudgedUntilPlacedAndClosedIsNothing() async {
        let s = Stand()
        s.nudges = [.success(nil), .failure(.refused("try_later")), .failure(.unreachable), .success("A1")]
        let c = s.checkout()
        // Four nudges must fit in the window even on a slow CI runner (60 ms didn't); it ends at the fourth anyway.
        c.nudgeFor = .seconds(5)
        c.giveUpAfter = .seconds(10)
        await c.buy()
        XCTAssertEqual(c.phase, .ready(aid: "A1"))
        XCTAssertEqual(s.nudged, 4, "try_later and no answer are asked again")

        let closed = Stand()
        closed.sheet = .cancelled
        let c2 = closed.checkout()
        await c2.buy()
        XCTAssertEqual(c2.phase, .idle)
        XCTAssertEqual(closed.nudged, 0)
    }

    // Past the nudges, the status is read until the server shows; none by the end: said to be late,
    // and looked for until it's there, without a second Checkout.
    @MainActor
    func testPastTheNudgesTheStatusThenLateUntilItsThere() async {
        let s = Stand()
        let c = s.checkout()
        await c.buy()
        XCTAssertEqual(c.phase, .late)
        XCTAssertGreaterThan(s.statusReads, 0)
        XCTAssertEqual(s.sheets, 1)
        s.placedInStatus = "A1"
        for _ in 0..<400 where c.phase == .late { try? await Task.sleep(for: .milliseconds(5)) }
        XCTAssertEqual(c.phase, .ready(aid: "A1"))
        XCTAssertEqual(s.sheets, 1, "paid once: no second Checkout")
        c.reset()
        XCTAssertEqual(c.phase, .idle)
    }

    // Paid, the server not ready in time, then the sheet closed: the payment is kept, and the server
    // shows once it's there without a second Checkout.
    @MainActor
    func testClosingWhileLateKeepsThePayment() async {
        let s = Stand()
        let c = s.checkout()
        await c.buy()
        XCTAssertEqual(c.phase, .late)
        c.reset() // the sheet closed
        s.placedInStatus = "A1"
        for _ in 0..<400 where c.phase == .late { try? await Task.sleep(for: .milliseconds(5)) }
        XCTAssertEqual(c.phase, .ready(aid: "A1"))
        XCTAssertEqual(s.sheets, 1, "paid once: no second Checkout")
    }

    // Full: said on the page instead of the plans, or by Checkout when the last place went meanwhile; nothing is paid.
    @MainActor
    func testFullIsSaidBeforePaying() async {
        let s = Stand()
        s.room = ServerRoom(room: false)
        let c = s.checkout()
        await c.look()
        XCTAssertEqual(c.phase, .full(listed: false))
        s.room = ServerRoom(room: false, listed: true)
        await c.tellMe(true, .base)
        XCTAssertEqual(c.phase, .full(listed: true))
        c.reset()
        XCTAssertEqual(c.phase, .idle)
        XCTAssertEqual(s.asked, [.hold, .tellMe(true)])

        s.link = .failure(.refused("full"))
        await c.buy(.plus)
        XCTAssertEqual(c.phase, .full(listed: true))
        XCTAssertEqual(s.sheets, 0)
    }

    // A promised place says until when; the page left, or Stripe's sheet closed unpaid, gives it up.
    @MainActor
    func testAHeldPlaceIsSaidAndGivenUp() async {
        let s = Stand(), until = Date(timeIntervalSince1970: 1_798_920_900)
        s.room = ServerRoom(room: true, until: until, listed: true)
        s.sheet = .cancelled
        let c = s.checkout()
        await c.look()
        XCTAssertEqual(c.heldUntil, until)
        XCTAssertEqual(c.phase, .idle)
        await c.buy()
        for _ in 0..<400 where s.asked.count < 2 { try? await Task.sleep(for: .milliseconds(5)) }
        XCTAssertEqual(s.asked, [.hold, .giveUp])
        await c.look()
        c.reset()
        for _ in 0..<400 where s.asked.count < 4 { try? await Task.sleep(for: .milliseconds(5)) }
        XCTAssertEqual(s.asked, [.hold, .giveUp, .hold, .giveUp])
    }

    // Opened again after a restart, paid and its server late: that's said, not the plans.
    @MainActor
    func testALateServerIsSaidInsteadOfThePlans() async {
        let s = Stand()
        s.late = true
        let c = s.checkout()
        await c.look()
        XCTAssertEqual(c.phase, .late)
        XCTAssertEqual(s.asked, [])
        s.placedInStatus = "A1"
        for _ in 0..<400 where c.phase == .late { try? await Task.sleep(for: .milliseconds(5)) }
        XCTAssertEqual(c.phase, .ready(aid: "A1"))
    }

    // The question as the accounts service gets it; one that doesn't know it has room.
    @MainActor
    func testAskingForRoom() async throws {
        let cloud = AccountTests.Cloud()
        let account = AccountTests.account(cloud, identity: try DeviceIdentity.ephemeral())
        try await account.signIn()
        let old = try await account.serverRoom(.hold, store: .stripe, tier: .base)
        XCTAssertEqual(old, ServerRoom(room: true))
        cloud.room = #"{"room":true,"until":1798920900,"listed":true}"#
        let held = try await account.serverRoom(.hold, store: .appstore, tier: .plus, sandbox: true)
        XCTAssertEqual(held, ServerRoom(room: true, until: Date(timeIntervalSince1970: 1_798_920_900), listed: true))
        let sent = cloud.bodies["cloud/room"]
        XCTAssertEqual(sent?["store"]?.stringValue, "appstore")
        XCTAssertEqual(sent?["tier"]?.stringValue, "plus")
        XCTAssertEqual(sent?["sandbox"]?.bool, true)
        XCTAssertNil(sent?["cancel"])
        _ = try await account.serverRoom(.giveUp, store: .stripe, tier: .base)
        XCTAssertEqual(cloud.bodies["cloud/room"]?["cancel"]?.bool, true)
        _ = try await account.serverRoom(.tellMe(false), store: .stripe, tier: .base)
        XCTAssertEqual(cloud.bodies["cloud/room"]?["list"]?.bool, false)
        XCTAssertNil(try status(nil).serverLate)
        let late = String(decoding: try JSONEncoder().encode(status(nil)), as: UTF8.self)
            .replacingOccurrences(of: #""plan":"#, with: #""serverLate":{"store":"stripe","since":5},"plan":"#)
        XCTAssertEqual(try JSONDecoder().decode(AccountStatus.self, from: Data(late.utf8)).serverLate, .init(store: "stripe", since: 5))
    }

    // The plan chosen on the Mac's page is the one Checkout is opened for; Base by default.
    @MainActor
    func testTheChosenPlanIsTheOneCheckedOut() async {
        let s = Stand()
        s.nudges = [.success("A1")]
        await s.checkout().buy(.pro)
        let base = Stand()
        base.nudges = [.success("A1")]
        await base.checkout().buy()
        XCTAssertEqual(s.tiers, [.pro])
        XCTAssertEqual(base.tiers, [.base])
    }

    // The Mac sells only what Stripe has a price for; an older cloud that doesn't say: Base only.
    func testOnlyWhatStripeSellsCanBeChosenOnTheMac() throws {
        XCTAssertTrue(MacCheckout.sold(.base, nil))
        XCTAssertFalse(MacCheckout.sold(.plus, nil))
        var st = try status(nil)
        st.sellable = .init(appstore: ["base", "plus", "pro"], stripe: ["base", "plus"])
        XCTAssertTrue(MacCheckout.sold(.plus, st))
        XCTAssertFalse(MacCheckout.sold(.pro, st))
    }

    // The sheet closed before Stripe came back, paid all the same (the webhook placed it): the account says so, and the
    // page is the ready one, not Start trial again.
    @MainActor
    func testClosedAfterPayingIsReadyFromTheAccount() async {
        let s = Stand()
        s.sheet = .cancelled
        s.placedInStatus = "A1"
        let c = s.checkout()
        await c.buy()
        XCTAssertEqual(c.phase, .ready(aid: "A1"))
        XCTAssertEqual(s.nudged, 0)
    }

    // A Mac without its approval chain asks first (nothing is paid), then Checkout opens; a refusal is said.
    @MainActor
    func testAnUnapprovedMacAsksBeforeCheckout() async {
        let s = Stand()
        s.approved = false
        s.nudges = [.success("A1")]
        let c = s.checkout()
        await c.buy()
        XCTAssertEqual(s.asks, 1)
        XCTAssertEqual(s.sheets, 1)
        XCTAssertEqual(c.phase, .ready(aid: "A1"))

        let r = Stand()
        r.link = .failure(.refused("not_approved")) // approved here, refused there: asked once, then said
        let c2 = r.checkout()
        await c2.buy()
        XCTAssertEqual(r.asks, 1)
        XCTAssertEqual(c2.phase, .failed(AccountError.refused("not_approved").localizedDescription))

        // Approved on the account, its chain not here: the ask's `approved` goes on to Checkout, which decides.
        let p = Stand()
        p.approved = false
        p.askError = .refused("approved")
        p.nudges = [.success("A1")]
        let c3 = p.checkout()
        await c3.buy()
        XCTAssertEqual(p.sheets, 1)
        XCTAssertEqual(c3.phase, .ready(aid: "A1"))
    }

    // one_per_account (the account has its server: bought elsewhere meanwhile) is the "You have a private server" step,
    // not an error; another refusal is said.
    @MainActor
    func testOnePerAccountIsAlreadyHave() async {
        let s = Stand()
        s.link = .failure(.refused("one_per_account"))
        let c = s.checkout()
        await c.buy()
        XCTAssertEqual(c.phase, .alreadyHave)
        XCTAssertEqual(s.statusReads, 1, "the status read again")
        XCTAssertEqual(s.sheets, 0)

        let n = Stand()
        n.nudges = [.failure(.refused("one_per_account"))]
        let c2 = n.checkout()
        await c2.buy()
        XCTAssertEqual(c2.phase, .alreadyHave)

        let o = Stand()
        o.nudges = [.failure(.refused("other_account"))]
        let c3 = o.checkout()
        await c3.buy()
        XCTAssertEqual(c3.phase, .failed(AccountError.refused("other_account").localizedDescription))
    }

    #if os(macOS)
    /// Sign in with Apple and Stripe go on the window the person sees: the sheet over the main window (the first
    /// run's private server page), also with the app inactive (no key window), never the window the sheet blocks.
    func testTheSheetsAttachToTheTopmostSheet() {
        final class W {
            let visible: Bool
            var sheet: W?
            init(_ visible: Bool = true) { self.visible = visible }
        }
        let hidden = W(false), main = W(), page = W(), apple = W()
        main.sheet = page
        let pick = { (key: W?) in PresentingWindow.pick(key: key, windows: [hidden, main], visible: \.visible, sheet: \.sheet) }
        XCTAssertTrue(pick(nil) === page, "inactive: the sheet, not the main window it blocks")
        XCTAssertTrue(pick(main) === page)
        XCTAssertTrue(pick(page) === page)
        page.sheet = apple
        XCTAssertTrue(pick(nil) === apple, "down to the last sheet")
        main.sheet = nil
        XCTAssertTrue(pick(nil) === main)
    }
    #endif
}
