// KrewBot Cloud's plans: the three tiers and their App Store products, the account status's
// new fields, and what the plan screen offers for each plan (PlanFacts): by store, by device, owner or guest, with the
// next-sleep note, a scheduled downgrade, and the warning a downgrade gives when more is stored than it holds.
import XCTest
@testable import LocalMuseCore

final class CloudTiersTests: XCTestCase {
    private func status(assistant extra: String = "", subscription: String? = nil, top: String = "", hosted: String = "") throws -> AccountStatus {
        let sub = subscription.map { #","subscription":\#($0)"# } ?? ""
        let plain = #"{"code":"7Q4M-2XRT","emailPrivate":true,"autoJoin":false,"plan":"free","status":"active","features":{"moveToCloud":false,"cloudVouchers":false},"maxDevices":{"mac":2,"mobile":2},"hosted":[\#(hosted)],"devices":[],"assistants":[{"aid":"A","publicJwk":{"kty":"EC","crv":"P-256","x":"x","y":"y"},"relayUrl":"wss://relay.example","place":"hosted"\#(sub)\#(extra)}],"approvals":[]\#(top)}"#
        return try JSONDecoder().decode(AccountStatus.self, from: Data(plain.utf8))
    }

    private let gib: Int64 = 1_073_741_824
    private let utc = Locale(identifier: "en_US_POSIX")

    func testTheTiersAndTheirProducts() {
        XCTAssertEqual(CloudTier.allCases, [.base, .plus, .pro])
        XCTAssertTrue(CloudTier.base < .plus && CloudTier.plus < .pro)
        XCTAssertEqual(CloudTier.allCases.map(\.productID),
                       ["com.krewbot.ios.cloud.monthly", "com.krewbot.ios.cloud.plus.monthly", "com.krewbot.ios.cloud.pro.monthly"])
        XCTAssertEqual(CloudTier(productID: "com.krewbot.ios.cloud.plus.monthly"), .plus)
        XCTAssertNil(CloudTier(productID: "com.example.other"))
        XCTAssertEqual(CloudTier.base.specs, "2 CPUs · 2 GB memory · 10 GB storage · 232 hours a month")
        XCTAssertEqual(CloudTier.pro.storageBytes, 250 * gib)
        XCTAssertEqual(CloudTier.allCases.map(\.hoursPerMonth), [232, 256, 275])
    }

    // The contract's additions decode; an older cloud's status (none of them) still does.
    func testTheStatusCarriesSizeStorageTierAndWhatsSold() throws {
        let s = try status(assistant: #","size":"base","storage":{"usedBytes":5,"quotaBytes":10}"#,
                           subscription: #"{"store":"stripe","state":"active","autoRenew":true,"tier":"plus","pendingTier":"base","pendingAt":1797062400}"#,
                           top: #","sellable":{"appstore":["base","plus","pro"],"stripe":["base"]}"#)
        let a = try XCTUnwrap(s.assistants.first)
        XCTAssertEqual(a.size, "base")
        XCTAssertEqual(a.storage, .init(usedBytes: 5, quotaBytes: 10))
        XCTAssertEqual(a.subscription?.tier, "plus")
        XCTAssertEqual(a.subscription?.pendingTier, "base")
        XCTAssertEqual(s.sellable, .init(appstore: ["base", "plus", "pro"], stripe: ["base"]))
        let old = try status()
        XCTAssertNil(old.sellable)
        XCTAssertNil(old.assistants.first?.size)
    }

    // The owner's buttons: upgrade and downgrade around the current plan, in the store it was bought in; the Mac offers
    // only what Stripe sells; a guest, an admin's assistant (no subscription) and an ended one: the tier only.
    func testWhatEachPlanOffers() throws {
        let apple = try status(subscription: #"{"store":"appstore","state":"active","autoRenew":true,"tier":"plus"}"#)
        let phone = PlanFacts(status: apple, aid: "A", owner: true, platform: .iPhone)
        XCTAssertEqual(phone.tier, .plus)
        XCTAssertEqual(CloudTier.allCases.map(phone.action), [.downgrade, .current, .upgrade])
        let macOfApple = PlanFacts(status: apple, aid: "A", owner: true, platform: .mac)
        XCTAssertEqual(macOfApple.action(.pro), .elsewhere("Bought on your iPhone: change it there, in Settings → Plan."))

        var stripe = try status(subscription: #"{"store":"stripe","state":"active","autoRenew":true,"tier":"base"}"#,
                                top: #","sellable":{"appstore":["base","plus","pro"],"stripe":["base","plus"]}"#)
        let mac = PlanFacts(status: stripe, aid: "A", owner: true, platform: .mac)
        XCTAssertEqual(CloudTier.allCases.map(mac.action), [.current, .upgrade, .notOnMac])
        XCTAssertEqual(PlanFacts(status: stripe, aid: "A", owner: true, platform: .iPhone).action(.plus),
                       .elsewhere("Paid on your Mac: change it in KrewBot on your Mac."), "3.1.3: no Stripe on the iPhone")
        stripe.sellable = nil
        XCTAssertEqual(PlanFacts(status: stripe, aid: "A", owner: true, platform: .mac).action(.plus), .notOnMac, "an older cloud: Base only")

        let guest = PlanFacts(status: apple, aid: "A", owner: false, platform: .iPhone)
        XCTAssertEqual(CloudTier.allCases.map(guest.action), [.none, .current, .none])
        let notListed = PlanFacts(status: apple, aid: "other", owner: true, platform: .iPhone)
        XCTAssertFalse(notListed.owner, "a guest's account doesn't list the assistant")
        let admins = PlanFacts(status: try status(), aid: "A", owner: true, platform: .iPhone)
        XCTAssertEqual(admins.tier, .base)
        XCTAssertEqual(admins.action(.plus), .none)
        let ended = PlanFacts(status: try status(subscription: #"{"state":"ended","autoRenew":false,"tier":"pro"}"#), aid: "A", owner: true, platform: .iPhone)
        XCTAssertEqual(ended.action(.base), .none)
    }

    // Settings → Plan on an invited assistant showed no buttons and said nothing, so tapping a plan did nothing: the
    // footer says why there's nothing to change.
    func testNoButtonsSaysWhy() throws {
        let invited = PlanFacts(status: try status(), aid: "A", owner: true, platform: .iPhone)
        XCTAssertEqual(invited.noChange, "This assistant came with an invite and has no subscription, so its plan can't be changed.")
        let ended = PlanFacts(status: try status(subscription: #"{"state":"ended","autoRenew":false,"tier":"pro"}"#), aid: "A", owner: true, platform: .iPhone)
        XCTAssertEqual(ended.noChange, "Your subscription has ended, so the plan can't be changed.")
        let active = try status(subscription: #"{"store":"appstore","state":"active","autoRenew":true,"tier":"plus"}"#)
        XCTAssertNil(PlanFacts(status: active, aid: "A", owner: true, platform: .iPhone).noChange)
        XCTAssertNil(PlanFacts(status: active, aid: "A", owner: false, platform: .iPhone).noChange, "a guest has their own line")
    }

    // A changed tier waits for the next sleep (Apply now); storage and hours as the screen says them; a
    // scheduled downgrade with its date.
    func testTheNextSleepStorageHoursAndAScheduledChange() throws {
        let s = try status(assistant: #","size":"base","storage":{"usedBytes":4509715660,"quotaBytes":107374182400}"#,
                           subscription: #"{"store":"appstore","state":"active","autoRenew":true,"tier":"plus","pendingTier":"base","pendingAt":1797062400}"#,
                           hosted: #"{"aid":"A","devices":1,"uptimeHours":12.5,"uptimeBudgetHours":256}"#)
        let f = PlanFacts(status: s, aid: "A", owner: true, platform: .iPhone)
        XCTAssertTrue(f.waitsForSleep)
        XCTAssertEqual(f.storageText, "4.2 GB of 100 GB")
        XCTAssertEqual(f.hoursText, "12.5 of 256 hours")
        XCTAssertEqual(f.pendingText(locale: utc), "Changes to Base on \(Date(timeIntervalSince1970: 1_797_062_400).formatted(.dateTime.month(.abbreviated).day().locale(utc)))")
        // The plan it changes to has no Downgrade (Apple would only say "You're currently subscribed to this", owner
        // 2026-12-05): it says when it starts; the others still change.
        guard case .scheduled(let when) = f.action(.base) else { return XCTFail("\(f.action(.base))") }
        XCTAssertTrue(when.hasPrefix("Starts "), when)
        XCTAssertEqual(f.action(.pro), .upgrade)
        XCTAssertEqual(f.action(.plus), .current)
        let same = try status(assistant: #","size":"plus""#, subscription: #"{"state":"active","autoRenew":true,"tier":"plus"}"#)
        let settled = PlanFacts(status: same, aid: "A", owner: true, platform: .iPhone)
        XCTAssertFalse(settled.waitsForSleep)
        XCTAssertNil(settled.pendingText())
        XCTAssertNil(settled.storageText)
        XCTAssertNil(settled.hoursText)
    }

    // A downgrade that leaves more stored than the smaller plan holds warns with the amounts and the date; one
    // that fits doesn't.
    func testADowngradeOverTheSmallerPlanWarns() throws {
        let s = try status(assistant: #","size":"pro","storage":{"usedBytes":150323855360,"quotaBytes":268435456000}"#,
                           subscription: #"{"store":"appstore","state":"active","autoRenew":true,"endsAt":1797062400,"tier":"pro"}"#)
        let f = PlanFacts(status: s, aid: "A", owner: true, platform: .iPhone)
        let day = Date(timeIntervalSince1970: 1_797_062_400).formatted(.dateTime.month(.abbreviated).day().locale(utc))
        XCTAssertEqual(f.downgradeWarning(to: .plus, locale: utc),
                       "You store 140 GB; Plus holds 100 GB: from \(day) the storage folder is read-only until you delete 40 GB. Your assistant can help.")
        XCTAssertNotNil(f.downgradeWarning(to: .base, locale: utc))
        let small = try status(assistant: #","storage":{"usedBytes":1073741824,"quotaBytes":268435456000}"#,
                               subscription: #"{"state":"active","autoRenew":true,"tier":"pro"}"#)
        XCTAssertNil(PlanFacts(status: small, aid: "A", owner: true, platform: .iPhone).downgradeWarning(to: .base))
    }

    // Review of #103: on an iPhone whose Apple ID didn't buy the subscription, a purchase would be a second one,
    // billed twice: no Upgrade or Downgrade there, and why.
    func testAnotherAppleIDCantChangeItHere() throws {
        let apple = try status(subscription: #"{"store":"appstore","state":"active","autoRenew":true,"tier":"plus"}"#)
        let me = UUID(), other = UUID()
        let notMine = PlanFacts.holdsSubscription(entitlement: nil, entitlementAccount: nil, account: me)
        XCTAssertFalse(notMine)
        let f = PlanFacts(status: apple, aid: "A", owner: true, platform: .iPhone, thisAppleID: notMine)
        XCTAssertEqual(f.action(.pro), .elsewhere("Change it on the Apple ID that bought it."))
        XCTAssertEqual(f.action(.plus), .current)
        XCTAssertFalse(PlanFacts.holdsSubscription(entitlement: .plus, entitlementAccount: other, account: me), "another account's")
        XCTAssertTrue(PlanFacts.holdsSubscription(entitlement: .plus, entitlementAccount: me, account: me))
        XCTAssertTrue(PlanFacts.holdsSubscription(entitlement: .plus, entitlementAccount: nil, account: me))
        let mine = PlanFacts(status: apple, aid: "A", owner: true, platform: .iPhone, thisAppleID: true)
        XCTAssertEqual(mine.action(.pro), .upgrade)
    }

    // Review of #103: at purchase, a plan whose product didn't load, or not sold in the App Store here, can't be chosen.
    func testThePickerOffersOnlyWhatsForSale() {
        XCTAssertTrue(PlanFacts.appStoreSells(.pro, loaded: nil, sellable: nil), "nothing known yet: the purchase says")
        XCTAssertFalse(PlanFacts.appStoreSells(.pro, loaded: false, sellable: nil))
        XCTAssertFalse(PlanFacts.appStoreSells(.pro, loaded: true, sellable: .init(appstore: ["base", "plus"], stripe: [])))
        XCTAssertTrue(PlanFacts.appStoreSells(.plus, loaded: true, sellable: .init(appstore: ["base", "plus"], stripe: [])))
    }

    // Review of #103: a guest's account doesn't list the assistant: its plan isn't shown as Base, it isn't shown.
    func testAGuestsPlanIsntGuessed() throws {
        let theirs = try status(subscription: #"{"state":"active","autoRenew":true,"tier":"pro"}"#)
        let guest = PlanFacts(status: theirs, aid: "not-on-this-account", owner: false, platform: .iPhone)
        XCTAssertFalse(guest.tierKnown)
        XCTAssertEqual(CloudTier.allCases.map(guest.action), [.none, .none, .none], "no plan marked current")
        XCTAssertTrue(PlanFacts(status: theirs, aid: "A", owner: true, platform: .iPhone).tierKnown)
    }

    // A guest sees the plan from the size the assistant's server says, read-only; an older server says none.
    func testAGuestSeesThePlanTheServerSays() throws {
        let theirs = try status(subscription: #"{"state":"active","autoRenew":true,"tier":"pro"}"#)
        for platform in [PlanFacts.Platform.iPhone, .mac] {
            let guest = PlanFacts(status: theirs, aid: "not-on-this-account", owner: false, platform: platform, serverSize: "plus")
            XCTAssertTrue(guest.tierKnown)
            XCTAssertEqual(guest.tier, .plus)
            XCTAssertFalse(guest.owner)
            XCTAssertFalse(guest.canChange)
            XCTAssertEqual(CloudTier.allCases.map(guest.action), [.none, .current, .none], "no Upgrade or Downgrade")
            XCTAssertFalse(guest.waitsForSleep, "no Apply now")
            XCTAssertNil(guest.pendingText(locale: utc))
            XCTAssertNil(guest.storageText)
        }
        // Not signed in to the cloud at all: the server's size still says it.
        XCTAssertEqual(PlanFacts(status: nil, aid: "A", owner: false, platform: .iPhone, serverSize: "pro").tier, .pro)
        // An older server (no size) or one from the future: today's hidden state.
        XCTAssertFalse(PlanFacts(status: theirs, aid: "not-on-this-account", owner: false, platform: .iPhone, serverSize: nil).tierKnown)
        XCTAssertFalse(PlanFacts(status: theirs, aid: "not-on-this-account", owner: false, platform: .iPhone, serverSize: "huge").tierKnown)
    }

    // For the owner the account's status wins over what the server says.
    func testTheOwnersStatusWinsOverTheServersSize() throws {
        let s = try status(assistant: #","size":"base""#, subscription: #"{"store":"appstore","state":"active","autoRenew":true,"tier":"pro"}"#)
        let f = PlanFacts(status: s, aid: "A", owner: true, platform: .iPhone, serverSize: "plus")
        XCTAssertEqual(f.tier, .pro)
        XCTAssertEqual(f.size, .base)
        XCTAssertTrue(f.waitsForSleep)
        XCTAssertEqual(f.action(.plus), .downgrade)
    }

    // Review of #103: Apply now's "Restarting…" ends once the Machine runs the plan, the plan changes, or after 2 min.
    func testRestartingEnds() throws {
        let waiting = try status(assistant: #","size":"base""#, subscription: #"{"state":"active","autoRenew":true,"tier":"plus"}"#)
        let done = try status(assistant: #","size":"plus""#, subscription: #"{"state":"active","autoRenew":true,"tier":"plus"}"#)
        let changed = try status(assistant: #","size":"base""#, subscription: #"{"state":"active","autoRenew":true,"tier":"pro"}"#)
        let t0 = Date()
        var a = ApplyNowState()
        XCTAssertFalse(a.restarting(PlanFacts(status: waiting, aid: "A", owner: true, platform: .iPhone), now: t0))
        a.applied(.plus, at: t0)
        XCTAssertTrue(a.restarting(PlanFacts(status: waiting, aid: "A", owner: true, platform: .iPhone), now: t0.addingTimeInterval(30)))
        XCTAssertFalse(a.restarting(PlanFacts(status: done, aid: "A", owner: true, platform: .iPhone), now: t0.addingTimeInterval(30)))
        XCTAssertFalse(a.restarting(PlanFacts(status: changed, aid: "A", owner: true, platform: .iPhone), now: t0.addingTimeInterval(30)))
        XCTAssertFalse(a.restarting(PlanFacts(status: waiting, aid: "A", owner: true, platform: .iPhone), now: t0.addingTimeInterval(121)))
    }
}
