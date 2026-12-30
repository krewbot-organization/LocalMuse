// KrewBot Cloud's subscription (2026-11-27): an assistant hosted for someone with only an iPhone, sold in the app
// with StoreKit 2. Three auto-renewing products in one group (Base $9.99, Plus $19.99, Pro $39.99 a month,
// ranked Pro > Plus > Base, so buying another is Apple's upgrade or downgrade), with a week free as the introductory
// offer (App Store Connect: the "KrewBot Cloud" group; one free week per Apple ID, which Apple enforces). The cloud knows a
// subscription by its original transaction (the same after a restore on another iPhone), and by the KrewBot account
// (`appAccountToken`) when the person signed in first. Apple's signed transaction (a JWS) goes to the cloud, which checks it before creating the
// assistant (KrewBotAccount.createCloudAssistant). Money and payment details never reach this code.
// Tests: apps/iOS/KrewBotCloud.storekit (the iOS scheme's StoreKit configuration) stands in for the App Store.
import Foundation
import StoreKit

/// What the setup needs from the App Store (CloudSubscription; a stand-in in UI tests, where Xcode's StoreKit testing
/// doesn't reach an app launched from the command line).
@MainActor
public protocol CloudStore: AnyObject {
    var priceText: String { get }
    var buyTitle: String { get }
    var trialEligible: Bool { get }
    var signedEntitlement: String? { get }
    /// The KrewBot account the subscription in force was bought for (its `appAccountToken`), if any.
    var entitlementAccount: UUID? { get }
    /// The plan the subscription in force pays for, if any (Settings → Plan).
    var entitlementTier: CloudTier? { get }
    var loadNote: String { get }
    /// "1 week free, then $19.99/month", in the person's currency (each plan's).
    func priceText(_ tier: CloudTier) -> String
    /// Whether the App Store's product for `tier` loaded (nil: none loaded yet, nothing known).
    func loaded(_ tier: CloudTier) -> Bool?
    func start() async
    func purchase(_ tier: CloudTier, account: UUID?) async throws -> PurchaseOutcome
    func restore() async throws -> String?
    /// Buys in Apple's Sandbox (TestFlight, Xcode): nothing is really paid.
    func sandbox() async -> Bool
}

public extension CloudStore {
    func purchase(account: UUID?) async throws -> PurchaseOutcome { try await purchase(.base, account: account) }
    func loaded(_ tier: CloudTier) -> Bool? { nil }
    var entitlementTier: CloudTier? { nil }
    func sandbox() async -> Bool { false }
}

@MainActor
@Observable
public final class CloudSubscription: CloudStore {
    public nonisolated static let productID = CloudTier.base.productID
    /// Every plan's product.
    public nonisolated static let productIDs = CloudTier.allCases.map(\.productID)
    public static let shared = CloudSubscription()

    /// Base's product as the App Store has it (its price in the person's currency); nil until loaded or when the
    /// store can't be reached.
    public var product: Product? { products[.base] }
    public func loaded(_ tier: CloudTier) -> Bool? { products.isEmpty ? nil : products[tier] != nil }
    /// Each plan's product, once loaded.
    public private(set) var products: [CloudTier: Product] = [:]
    /// The plan the subscription in force pays for (its product), if any.
    public var entitlementTier: CloudTier? { entitlement.flatMap { CloudTier(productID: $0.productID) } }
    /// This Apple ID can still get the free week (Apple says; one per subscription group).
    public private(set) var trialEligible = true
    /// The subscription in force on this Apple ID (in its free week, paid, or in billing retry), if any.
    public private(set) var entitlement: Transaction?
    /// Its signed form, for the cloud.
    public private(set) var signedEntitlement: String?
    /// The KrewBot account it was bought for (`appAccountToken`).
    public var entitlementAccount: UUID? { entitlement?.appAccountToken }
    /// Whether it renews (false: turned off in Manage subscription); nil when the App Store didn't say.
    public private(set) var willRenew: Bool?
    /// A purchase that arrived on its own (Ask to Buy or a bank's check approved later, a renewal, one made on
    /// another device): its signed transaction and the account it was bought for. CloudSetupFlow.approved decides
    /// (only a purchase this device is waiting for gets a server).
    public var onApproved: ((_ signedTransaction: String, _ account: UUID?) async -> Void)?
    /// The subscription in words for Settings → Account: "Free week until Dec 4", "Renews Dec 4", "Ends Dec 4" (turned
    /// off); nil when there's none.
    public private(set) var summary: String?
    /// Loading the product failed (no connection, or the store didn't answer).
    public private(set) var unavailable = false
    /// What loading said (Debug builds show it to UI tests).
    public private(set) var loadNote = "not loaded"

    /// A change StoreKit told of (a purchase, renewal, refund, the renewal setting), after it's read (the app
    /// re-reads the account's status, SubscriptionLive).
    public var onChange: (() -> Void)?

    private var updates: Task<Void, Never>?
    private var renewals: Task<Void, Never>?

    public init() {}

    public func sandbox() async -> Bool {
        guard case .verified(let app)? = try? await AppTransaction.shared else { return false }
        return app.environment != .production
    }

    /// Loads the product, whether the free week is still on offer, and the current subscription; then follows
    /// renewals, refunds and purchases made elsewhere (Family Sharing doesn't apply: it's off for this product).
    /// The app calls it at launch (PhoneModel), so Transaction.updates is watched from the start, as StoreKit expects.
    public func start() async {
        if updates == nil {
            updates = Task { [weak self] in
                for await result in Transaction.updates {
                    guard case .verified(let t) = result else { continue }
                    await t.finish()
                    await self?.readEntitlement()
                    self?.onChange?()
                    if Self.productIDs.contains(t.productID), t.revocationDate == nil, (t.expirationDate ?? .distantFuture) > Date(),
                       let onApproved = self?.onApproved {
                        // Not awaited here: a creation takes minutes, and refunds or renewals keep being read meanwhile.
                        let signed = result.jwsRepresentation, account = t.appAccountToken
                        Task { await onApproved(signed, account) }
                    }
                }
            }
        }
        if renewals == nil {
            // Auto-renew turned off or on in Manage subscription (no transaction for that), shown live.
            renewals = Task { [weak self] in
                for await _ in Product.SubscriptionInfo.Status.updates {
                    await self?.readEntitlement()
                    self?.onChange?()
                }
            }
        }
        do {
            let found = try await Product.products(for: Self.productIDs)
            products = Dictionary(found.compactMap { p in CloudTier(productID: p.id).map { ($0, p) } }) { a, _ in a }
            unavailable = product == nil
            loadNote = "products: \(found.count)"
        } catch {
            unavailable = true
            loadNote = "error: \(error)"
        }
        if let sub = product?.subscription { trialEligible = await sub.isEligibleForIntroOffer }
        await readEntitlement()
    }

    /// Buys the subscription, for `account` when there is one (the KrewBot account's purchase token; the cloud
    /// otherwise knows it by its original transaction). Cancelled, or waiting for approval (Ask to Buy, a bank's
    /// check): the outcome says which.
    public func purchase(_ tier: CloudTier, account: UUID?) async throws -> PurchaseOutcome {
        guard let product = products[tier] else { throw SubscriptionError.unavailable }
        switch try await product.purchase(options: account.map { [.appAccountToken($0)] } ?? []) {
        case .success(let result):
            guard case .verified(let t) = result else { throw SubscriptionError.unverified }
            await t.finish()
            trialEligible = false
            // Everything Settings shows (summary, renewal) read again, as at launch.
            await readEntitlement()
            if signedEntitlement == nil {
                // Not in currentEntitlements yet: this one, as bought.
                entitlement = t
                signedEntitlement = result.jwsRepresentation
            }
            return .purchased(signedTransaction: result.jwsRepresentation)
        case .pending: return .pending
        case .userCancelled: return .cancelled
        @unknown default: return .cancelled
        }
    }

    /// Restore purchases: asks the App Store for this Apple ID's transactions (it may ask to sign in), then reads
    /// the subscription again. The signed transaction when there is one in force.
    public func restore() async throws -> String? {
        try await AppStore.sync()
        await readEntitlement()
        return signedEntitlement
    }

    /// The subscription read again (Manage subscription closed, the app back in front).
    public func reload() async { await readEntitlement() }

    /// "1 week free, then $9.99/month" (or "$9.99/month" once the week is used), in the person's currency.
    public var priceText: String { priceText(.base) }

    /// A plan's price, as `priceText` says Base's.
    public func priceText(_ tier: CloudTier) -> String {
        guard let product = products[tier] else { return "\(tier.price)/month" }
        let price = "\(product.displayPrice)/\(Self.unit(product.subscription?.subscriptionPeriod))"
        guard trialEligible, let offer = product.subscription?.introductoryOffer, offer.paymentMode == .freeTrial else { return price }
        return "\(Self.length(offer.period)) free, then \(price)"
    }

    /// The button: "Start your free week", or "Subscribe" once the free week is used.
    public var buyTitle: String {
        guard trialEligible, let offer = product?.subscription?.introductoryOffer, offer.paymentMode == .freeTrial else { return "Subscribe" }
        return offer.period.value == 1 && offer.period.unit == .week ? "Start your free week" : "Start free trial"
    }

    private func readEntitlement() async {
        var all: [(Transaction, String)] = []
        for await result in Transaction.currentEntitlements {
            guard case .verified(let t) = result, Self.productIDs.contains(t.productID), t.revocationDate == nil else { continue }
            all.append((t, result.jwsRepresentation))
        }
        let found = Self.current(all, originalID: { $0.0.originalID }, expires: { $0.0.expirationDate },
                                 renewals: await renewals(group: all.first?.0.subscriptionGroupID))
        entitlement = found?.entitlement.0
        signedEntitlement = found?.entitlement.1
        willRenew = found?.renews
        summary = describe(entitlement)
    }

    /// The App Store's renewal setting by original transaction, for the subscription group (no need for the product to
    /// have loaded).
    private func renewals(group: String?) async -> [UInt64: Bool] {
        guard let group, let statuses = try? await Product.SubscriptionInfo.status(for: group) else { return [:] }
        var out: [UInt64: Bool] = [:]
        for s in statuses {
            if case .verified(let x) = s.transaction, case .verified(let info) = s.renewalInfo { out[x.originalID] = info.willAutoRenew }
        }
        return out
    }

    /// The subscription in force among the Apple ID's entitlements, and whether it renews (nil: the App Store didn't say).
    /// 2026-12-02: TestFlight listed two at once (an older original transaction beside the current), and the last one
    /// listed wasn't the one Apple's renewal status follows, so a cancelled subscription read "Active until": the one
    /// with a renewal status wins (the latest ending of those), else the latest ending.
    nonisolated static func current<T>(_ entitlements: [T], originalID: (T) -> UInt64, expires: (T) -> Date?,
                                       renewals: [UInt64: Bool]) -> (entitlement: T, renews: Bool?)? {
        func latest(_ list: [T]) -> T? { list.max { (expires($0) ?? .distantPast) < (expires($1) ?? .distantPast) } }
        if let t = latest(entitlements.filter { renewals[originalID($0)] != nil }) { return (t, renewals[originalID(t)]) }
        return latest(entitlements).map { ($0, nil) }
    }

    private func describe(_ t: Transaction?) -> String? {
        guard let t, let end = t.expirationDate else { return nil }
        let day = end.formatted(.dateTime.month(.abbreviated).day())
        switch willRenew {
        case .some(false): return "Ends \(day)"
        case .none: return "Active until \(day)"
        default: break
        }
        let introductory: Bool
        if #available(iOS 17.2, macOS 14.2, *) { introductory = t.offer?.type == .introductory } else { introductory = t.offerType == .introductory }
        // The price only as the App Store has it (in the person's currency): not loaded, none.
        guard introductory else { return "Renews \(day)" }
        return product == nil ? "Free week until \(day)" : "Free week until \(day), then \(priceText)"
    }

    /// "month", "3 months".
    static func unit(_ period: Product.SubscriptionPeriod?) -> String {
        guard let period else { return "month" }
        return period.value == 1 ? name(period.unit) : "\(period.value) \(name(period.unit))s"
    }

    /// "1 week", "2 weeks".
    static func length(_ period: Product.SubscriptionPeriod) -> String {
        "\(period.value) \(name(period.unit))\(period.value == 1 ? "" : "s")"
    }

    static func name(_ unit: Product.SubscriptionPeriod.Unit) -> String {
        switch unit {
        case .day: "day"
        case .week: "week"
        case .month: "month"
        case .year: "year"
        @unknown default: "period"
        }
    }
}

public enum PurchaseOutcome: Equatable, Sendable {
    case purchased(signedTransaction: String)
    case pending
    case cancelled
}

public enum SubscriptionError: LocalizedError, Equatable {
    case unavailable, unverified

    public var errorDescription: String? {
        switch self {
        case .unavailable: "The App Store can't be reached right now. Check your connection and try again."
        case .unverified: "The App Store's answer couldn't be checked. Try again, or use Restore purchases."
        }
    }
}
