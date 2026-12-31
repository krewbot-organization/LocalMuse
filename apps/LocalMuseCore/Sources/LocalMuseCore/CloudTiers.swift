// KrewBot Cloud's three plans: Base, Plus and Pro, each a Machine size, a storage
// folder and the month's running hours, sold in the App Store (one subscription group, Pro > Plus > Base) and through
// Stripe on the Mac. The plan screen shows them side by side, the current one, the storage used and this
// month's hours; what each plan's button does is decided here, apart from the view, so it's tested on its own.
import Foundation

public enum CloudTier: String, Codable, CaseIterable, Sendable, Comparable {
    case base, plus, pro

    public var name: String {
        switch self {
        case .base: "Base"
        case .plus: "Plus"
        case .pro: "Pro"
        }
    }

    /// CPUs (Base 2, Plus 4, Pro 8), as the plans list them.
    public var cpus: Int {
        switch self {
        case .base: 2
        case .plus: 4
        case .pro: 8
        }
    }

    /// Memory, GB.
    public var memoryGB: Int {
        switch self {
        case .base: 2
        case .plus: 4
        case .pro: 8
        }
    }

    /// The storage folder's quota, GB.
    public var storageGB: Int {
        switch self {
        case .base: 10
        case .plus: 100
        case .pro: 250
        }
    }

    public var storageBytes: Int64 { Int64(storageGB) * 1024 * 1024 * 1024 }

    /// Running hours a month.
    public var hoursPerMonth: Int {
        switch self {
        case .base: 232
        case .plus: 256
        case .pro: 275
        }
    }

    /// The price where no store says it (the Mac; the iPhone shows the App Store's own).
    public var price: String {
        switch self {
        case .base: "$9.99"
        case .plus: "$19.99"
        case .pro: "$39.99"
        }
    }

    /// The App Store product (all three in Base's group).
    public var productID: String {
        switch self {
        case .base: "com.krewbot.ios.cloud.monthly"
        case .plus: "com.krewbot.ios.cloud.plus.monthly"
        case .pro: "com.krewbot.ios.cloud.pro.monthly"
        }
    }

    public init?(productID: String) {
        guard let t = Self.allCases.first(where: { $0.productID == productID }) else { return nil }
        self = t
    }

    /// "2 CPUs · 2 GB memory · 10 GB storage · 232 hours a month".
    public var specs: String { "\(cpus) CPUs · \(memoryGB) GB memory · \(storageGB) GB storage · \(hoursPerMonth) hours a month" }

    private var rank: Int { Self.allCases.firstIndex(of: self)! }
    public static func < (a: CloudTier, b: CloudTier) -> Bool { a.rank < b.rank }
}

/// The plan screen's facts for one hosted assistant, from the account's status; a guest's from the size its
/// server says.
public struct PlanFacts: Equatable, Sendable {
    public enum Platform: Sendable { case iPhone, mac }

    /// What a plan's row offers.
    public enum Action: Equatable, Sendable {
        /// The one it pays for now.
        case current
        /// Bigger or smaller than the current one: the owner may switch.
        case upgrade, downgrade
        /// The Mac sells it only once its Stripe price is set.
        case notOnMac
        /// Bought in the other store (the App Store's on the Mac, Stripe's on the iPhone): changed there, said in words.
        case elsewhere(String)
        /// The plan a scheduled change goes to ("Starts Dec 6"): no button, as buying it again only gets Apple's
        /// "You're currently subscribed to this" (owner, 2026-12-05: "a bit confusing").
        case scheduled(String)
        /// A guest, an assistant an admin made, or a subscription that ended: the tier only.
        case none
    }

    public var tier: CloudTier
    /// Whether `tier` is known: the account lists the assistant (an admin's is Base), or, for a guest's account, which
    /// doesn't, the assistant's server says its Machine's size. An older server doesn't: a guest's plan
    /// isn't shown then, rather than guessed.
    public var tierKnown: Bool
    /// The size the Machine runs now: differs from `tier` until the next sleep or Apply now.
    public var size: CloudTier?
    public var storage: AccountStatus.Storage?
    public var hoursUsed: Double?
    public var hoursBudget: Double?
    public var subscription: AccountStatus.Subscription?
    public var sellable: AccountStatus.Sellable?
    /// Only the account's owner changes the plan (the subscription is theirs; a guest sees the tier).
    public var owner: Bool
    public var platform: Platform

    /// On the iPhone, whether this device's Apple ID holds the App Store subscription (`holdsSubscription`): only then
    /// does a purchase in the group switch it rather than buy a second one, billed twice.
    public var thisAppleID: Bool

    /// `serverSize`: the size the assistant's server says it runs on (ServerInfo.size), used only when the account
    /// doesn't list the assistant: the account's status wins for its owner.
    public init(status: AccountStatus?, aid: String?, owner: Bool, platform: Platform, thisAppleID: Bool = true, serverSize: String? = nil) {
        let a = status?.hostedAssistants.first { $0.aid == aid } ?? (aid == nil ? status?.hostedAssistants.first : nil)
        let told = a == nil ? serverSize.flatMap(CloudTier.init(rawValue:)) : nil
        subscription = a?.subscription
        tier = a?.subscription?.tier.flatMap(CloudTier.init(rawValue:)) ?? told ?? .base
        size = a?.size.flatMap(CloudTier.init(rawValue:)) ?? told
        storage = a?.storage
        let h = status?.hosted.first { $0.aid == a?.aid }
        hoursUsed = h?.uptimeHours
        hoursBudget = h?.uptimeBudgetHours
        sellable = status?.sellable
        // A guest's account doesn't hold the assistant: only its owner's lists it with its subscription.
        self.owner = owner && a != nil
        tierKnown = a != nil || told != nil
        self.platform = platform
        self.thisAppleID = thisAppleID
    }

    /// This device's App Store entitlement is the account's subscription: one in force, bought for this account (or
    /// for none named, as before sign-in came first).
    public static func holdsSubscription(entitlement: CloudTier?, entitlementAccount: UUID?, account: UUID?) -> Bool {
        guard entitlement != nil else { return false }
        return entitlementAccount == nil || entitlementAccount == account
    }

    /// At purchase on the iPhone: a plan can be bought when its product loaded and the App Store sells it here;
    /// what isn't known yet doesn't hold it back (the purchase says what's wrong).
    public static func appStoreSells(_ t: CloudTier, loaded: Bool?, sellable: AccountStatus.Sellable?) -> Bool {
        if loaded == false { return false }
        if let sold = sellable?.appstore, !sold.contains(t.rawValue) { return false }
        return true
    }

    /// Whether the owner may change the plan here at all.
    public var canChange: Bool { owner && subscription.map { !$0.ended } == true }

    /// Why the owner sees no Upgrade or Downgrade, said in the footer rather than buttons that do nothing: an assistant
    /// that came with an invite (no subscription), or one whose subscription ended. Nil when the plan can change, or
    /// for a guest (who has their own line).
    public var noChange: String? {
        guard owner, tierKnown else { return nil }
        guard let sub = subscription else { return "This assistant came with an invite and has no subscription, so its plan can't be changed." }
        return sub.ended ? "Your subscription has ended, so the plan can't be changed." : nil
    }

    public func action(_ t: CloudTier) -> Action {
        guard tierKnown else { return .none }
        if t == tier { return .current }
        guard canChange, let sub = subscription else { return .none }
        if sub.pendingTier == t.rawValue { return .scheduled(sub.pendingAt.map { "Starts \(Self.day($0, locale: .current))" } ?? "Starts at renewal") }
        switch platform {
        case .mac:
            if !sub.stripe { return .elsewhere("Bought on your iPhone: change it there, in Settings → Plan.") }
            // An older cloud doesn't say what Stripe sells: Base only (placeholders).
            if !(sellable?.stripe ?? [CloudTier.base.rawValue]).contains(t.rawValue) { return .notOnMac }
        case .iPhone:
            // App Review's 3.1.3: never a Stripe purchase on the iPhone.
            if sub.stripe { return .elsewhere("Paid on your Mac: change it in KrewBot on your Mac.") }
            // Another Apple ID bought it: a purchase here would be a second subscription, billed twice.
            if !thisAppleID { return .elsewhere("Change it on the Apple ID that bought it.") }
            if let sold = sellable?.appstore, !sold.contains(t.rawValue) { return .none }
        }
        return t > tier ? .upgrade : .downgrade
    }

    /// The tier changed and the Machine still runs the old size: "Takes effect at the next sleep", with
    /// Apply now for the owner.
    public var waitsForSleep: Bool { size.map { $0 != tier } ?? false }

    /// A scheduled downgrade: "Changes to Plus on Jan 4".
    public func pendingText(locale: Locale = .current) -> String? {
        guard let p = subscription?.pendingTier.flatMap(CloudTier.init(rawValue:)), p != tier else { return nil }
        guard let at = subscription?.pendingAt else { return "Changes to \(p.name) at the end of this period" }
        return "Changes to \(p.name) on \(Self.day(at, locale: locale))"
    }

    /// A downgrade that leaves more stored than the smaller plan holds warns first, with the amounts and the date
    /// (the period's end, when it takes effect); nil when it fits.
    public func downgradeWarning(to t: CloudTier, locale: Locale = .current) -> String? {
        guard let used = storage?.usedBytes, used > t.storageBytes else { return nil }
        let when = subscription?.endsAt.map { "from \(Self.day($0, locale: locale))" } ?? "from the end of this period"
        return "You store \(Self.gb(used)); \(t.name) holds \(t.storageGB) GB: \(when) the storage folder is read-only "
            + "until you delete \(Self.gb(used - t.storageBytes)). Your assistant can help."
    }

    /// "4.2 GB of 10 GB", for the storage used.
    public var storageText: String? {
        guard let s = storage else { return nil }
        return "\(Self.gb(s.usedBytes)) of \(Self.gb(s.quotaBytes))"
    }

    /// Said with the plans' hours a month.
    public static let hoursNote = "Hours count only while it's awake."

    /// "12 of 232 hours", this month's (UTC).
    public var hoursText: String? {
        guard let used = hoursUsed, let budget = hoursBudget else { return nil }
        func n(_ h: Double) -> String { h.rounded() == h ? String(Int(h)) : String(format: "%.1f", h) }
        return "\(n(used)) of \(n(budget)) hours"
    }

    /// GB as the plans say them (GiB): "140 GB", "4.2 GB", "0.1 GB".
    static func gb(_ bytes: Int64) -> String {
        let g = Double(bytes) / 1_073_741_824
        if g >= 10 { return "\(Int(g.rounded())) GB" }
        return String(format: "%.1f GB", max(0.1, (g * 10).rounded() / 10))
    }

    static func day(_ seconds: Double, locale: Locale) -> String {
        Date(timeIntervalSince1970: seconds).formatted(.dateTime.month(.abbreviated).day().locale(locale))
    }
}

/// Apply now's "Restarting…": shown from the tap until the Machine runs the plan it was asked for, the plan
/// changes again, or two minutes go by (the status then says how it is).
public struct ApplyNowState: Equatable, Sendable {
    public var asked: (tier: CloudTier, at: Date)?

    public init() {}

    public static func == (a: Self, b: Self) -> Bool { a.asked?.tier == b.asked?.tier && a.asked?.at == b.asked?.at }

    public mutating func applied(_ tier: CloudTier, at: Date = Date()) { asked = (tier, at) }

    public func restarting(_ f: PlanFacts, now: Date = Date()) -> Bool {
        guard let asked, asked.tier == f.tier, f.size != f.tier else { return false }
        return now.timeIntervalSince(asked.at) < 120
    }
}
