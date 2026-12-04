// KrewBot Cloud's plans (the cloud's D225–D236): the three tiers and their App Store products, the account status's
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
    // only what Stripe sells (D236); a guest, an admin's assistant (no subscription) and an ended one: the tier only.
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

    // D226: a changed tier waits for the next sleep (Apply now); D235: storage and hours as the screen says them; a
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
        let same = try status(assistant: #","size":"plus""#, subscription: #"{"state":"active","autoRenew":true,"tier":"plus"}"#)
        let settled = PlanFacts(status: same, aid: "A", owner: true, platform: .iPhone)
        XCTAssertFalse(settled.waitsForSleep)
        XCTAssertNil(settled.pendingText())
        XCTAssertNil(settled.storageText)
        XCTAssertNil(settled.hoursText)
    }

    // D231: a downgrade that leaves more stored than the smaller plan holds warns with the amounts and the date; one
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
}
