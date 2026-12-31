// The plan screen: one view, the same on the iPhone and the Mac, with Base, Plus and Pro
// side by side (CPUs, memory, storage, hours a month, price). At purchase it's the offer (Base preselected; the iPhone's
// setup, the Mac's private server page); in Settings → Plan it shows the current plan, the storage used and this
// month's hours, and the owner's Upgrade and Downgrade: on the iPhone a StoreKit purchase of the other product in the
// group (Apple switches it), on the Mac Stripe's Customer Portal. A change takes effect at the assistant's next sleep
//, with Apply now (about 10 s; a running job stops). A downgrade that leaves more stored than the smaller plan
// holds warns first, with the amounts and the date. A guest sees the plan only. What each row offers is PlanFacts'.
import LocalMuseCore
import SwiftUI
#if os(macOS)
import AppKit
#endif

/// Base, Plus and Pro, side by side. `selection` (at purchase) marks the chosen one; `trailing` puts what a row offers
/// beside it (Settings → Plan).
struct PlanView<Trailing: View>: View {
    var price: (CloudTier) -> String
    var selection: Binding<CloudTier>?
    /// Plans that can't be chosen here (not yet sold on the Mac), with why.
    var unavailable: (CloudTier) -> String? = { _ in nil }
    var current: CloudTier?
    @ViewBuilder var trailing: (CloudTier) -> Trailing

    var body: some View {
        VStack(spacing: 10) {
            ForEach(CloudTier.allCases, id: \.self) { tier in
                if let selection, unavailable(tier) == nil {
                    Button { selection.wrappedValue = tier } label: { row(tier, selected: selection.wrappedValue == tier) }
                        .buttonStyle(.plain)
                        .accessibilityAddTraits(selection.wrappedValue == tier ? .isSelected : [])
                } else {
                    row(tier, selected: tier == current)
                }
            }
            Text(PlanFacts.hoursNote).font(.caption).foregroundStyle(.secondary).accessibilityIdentifier("plan.hoursNote")
        }
    }

    private func row(_ tier: CloudTier, selected: Bool) -> some View {
        PlanRow(tier: tier, price: price(tier), current: tier == current, unavailable: unavailable(tier)) { trailing(tier) }
            .padding(14)
            .background(RoundedRectangle(cornerRadius: 14, style: .continuous).fill(MuseTheme.surface))
            .overlay(RoundedRectangle(cornerRadius: 14, style: .continuous)
                .strokeBorder(selected ? MuseTheme.accent : MuseTheme.line, lineWidth: selected ? 2 : 1))
            .contentShape(Rectangle())
    }
}

/// One plan's facts (name, Current, CPUs, memory, storage, hours, price) and what it offers: a card at purchase, a plain
/// list row in Settings → Plan (a card inside a list row has its corners cut by the row's).
struct PlanRow<Trailing: View>: View {
    let tier: CloudTier
    let price: String
    var current = false
    var unavailable: String?
    @ViewBuilder var trailing: () -> Trailing

    var body: some View {
        HStack(alignment: .top, spacing: 12) {
            VStack(alignment: .leading, spacing: 4) {
                HStack(spacing: 8) {
                    Text(tier.name).font(MuseTheme.headline)
                    if current {
                        Text("Current").font(.caption.weight(.semibold)).foregroundStyle(MuseTheme.accentInk)
                            .padding(.horizontal, 7).padding(.vertical, 2)
                            .background(MuseTheme.accent, in: Capsule())
                            .accessibilityIdentifier("plan.current")
                    }
                }
                Text("\(tier.cpus) CPUs · \(tier.memoryGB) GB memory").font(.callout).foregroundStyle(.secondary)
                Text("\(tier.storageGB) GB storage · \(tier.hoursPerMonth) hours a month").font(.callout).foregroundStyle(.secondary)
                if let unavailable {
                    Text(unavailable).font(.caption).foregroundStyle(.secondary).italic().accessibilityIdentifier("plan.notOnMac.\(tier.rawValue)")
                }
            }
            Spacer(minLength: 8)
            VStack(alignment: .trailing, spacing: 6) {
                Text(price).font(.callout.weight(.semibold)).multilineTextAlignment(.trailing)
                    .accessibilityIdentifier("plan.price.\(tier.rawValue)")
                trailing()
            }
        }
        .opacity(unavailable == nil ? 1 : 0.6)
        .accessibilityElement(children: .combine)
        .accessibilityIdentifier("plan.row.\(tier.rawValue)")
    }
}

extension PlanView where Trailing == EmptyView {
    init(price: @escaping (CloudTier) -> String, selection: Binding<CloudTier>?, unavailable: @escaping (CloudTier) -> String? = { _ in nil },
         current: CloudTier? = nil) {
        self.init(price: price, selection: selection, unavailable: unavailable, current: current) { _ in EmptyView() }
    }
}

/// At purchase on the iPhone (in place of the single offer): the plans, Base preselected, and the button that
/// opens Apple's sheet for the one chosen; the small print below.
struct PlanPicker: View {
    let store: CloudStore
    @Binding var selection: CloudTier
    var heldUntil: Date?
    let buy: () -> Void

    var body: some View {
        ScrollView {
            VStack(spacing: 18) {
                if let heldUntil { HeldPlace(until: heldUntil) }
                Text("No Mac needed. We run your assistant for you, 24/7. Change plans any time.")
                    .font(.callout).foregroundStyle(.secondary).multilineTextAlignment(.center)
                // A plan whose product didn't load, or that the App Store doesn't sell here, can't be chosen.
                PlanView(price: { store.priceText($0) }, selection: $selection,
                         unavailable: { PlanFacts.appStoreSells($0, loaded: store.loaded($0), sellable: KrewBotAccount.shared.status?.sellable)
                             ? nil : "Not available right now" })
                Button(store.buyTitle, action: buy)
                    .buttonStyle(MusePrimaryButtonStyle())
                    .controlSize(.large)
                    .accessibilityIdentifier("plan.buy")
                PrivateServerTerms()
            }
            .padding(20)
        }
        .task { await store.start() }
    }
}

/// Settings → Plan: the hosted assistant's plan, its storage and hours, and (the owner's) changes.
struct PlanSection: View {
    let session: Session
    var account: KrewBotAccount = .shared
    #if os(iOS)
    var store: any CloudStore = CloudSubscription.shared
    #endif
    @State private var busy = false
    @State private var error: String?
    @State private var confirming: CloudTier?
    @State private var apply = ApplyNowState()
    /// Re-read now and then, so "Restarting…" ends on its own (ApplyNowState's two minutes).
    @State private var now = Date()

    private var facts: PlanFacts {
        #if os(iOS)
        let platform = PlanFacts.Platform.iPhone
        #else
        let platform = PlanFacts.Platform.mac
        #endif
        #if os(iOS)
        let mine = PlanFacts.holdsSubscription(entitlement: store.entitlementTier, entitlementAccount: store.entitlementAccount,
                                               account: account.purchaseToken)
        #else
        let mine = true
        #endif
        return PlanFacts(status: account.status, aid: session.credentials.relay?.aid, owner: !session.isGuestHere, platform: platform,
                         thisAppleID: mine, serverSize: session.info?.size)
    }

    var body: some View {
        let f = facts
        Section {
            // A guest's account doesn't list the assistant: its plan is the size its server says; an older
            // server's isn't known here, so it isn't guessed.
            if f.tierKnown { LabeledContent("Plan", value: f.tier.name).accessibilityIdentifier("plan.tier") }
            if let storage = f.storageText { LabeledContent("Storage used", value: storage).accessibilityIdentifier("plan.storage") }
            if let hours = f.hoursText { LabeledContent("Hours this month", value: hours).accessibilityIdentifier("plan.hours") }
            if let pending = f.pendingText() { Text(pending).foregroundStyle(.secondary).accessibilityIdentifier("plan.pending") }
            if f.waitsForSleep {
                // The change reaches the assistant at its next sleep; Apply now restarts it at once.
                VStack(alignment: .leading, spacing: 6) {
                    Text("Takes effect at the next sleep.").accessibilityIdentifier("plan.nextSleep")
                    if f.owner {
                        let restarting = apply.restarting(f, now: now)
                        Button(restarting ? "Restarting…" : "Apply now") { applyNow(f.tier) }
                            .buttonStyle(.borderless)
                            .disabled(busy || restarting)
                            .accessibilityIdentifier("plan.applyNow")
                        Text("Restarts your assistant now, in about 10 seconds. Anything it's working on stops.")
                            .font(.caption).foregroundStyle(.secondary)
                    }
                }
            }
            if let error { ErrorLine(error) }
        } header: {
            Text("Your plan")
        } footer: {
            if !f.owner { Text("Only the account that pays for this assistant can change its plan.") }
        }
        Section {
            ForEach(CloudTier.allCases, id: \.self) { tier in
                PlanRow(tier: tier, price: price(tier), current: f.tierKnown && tier == f.tier,
                        unavailable: f.action(tier) == .notOnMac ? "Not yet available on the Mac" : nil) { button(tier, f) }
                    .padding(.vertical, 4)
            }
        } header: {
            Text("Plans")
        } footer: {
            Text("\(PlanFacts.hoursNote)\n\n\(footer(f))")
        }
        .task { try? await account.refresh() }
        .task(id: apply) {
            // While "Restarting…" shows: the status re-read, and the label let go after its two minutes.
            while apply.restarting(facts, now: now), !Task.isCancelled {
                try? await Task.sleep(for: .seconds(10))
                now = Date()
                try? await account.refresh()
            }
        }
        #if os(iOS)
        .task { await store.start() }
        #endif
        .confirmationDialog(confirming.map { "Change to \($0.name)?" } ?? "", isPresented: Binding(get: { confirming != nil }, set: { if !$0 { confirming = nil } }),
                            titleVisibility: .visible, presenting: confirming) { tier in
            Button("Change to \(tier.name)", role: .destructive) { change(to: tier) }
            Button("Cancel", role: .cancel) {}
        } message: { tier in
            Text(f.downgradeWarning(to: tier) ?? "")
        }
    }

    /// Borderless: in a List row a plain Button takes a tap anywhere on the row, and every button in the row fires
    /// (one tap opened Apple's sheet for Plus and Pro both). Only the button itself answers now.
    @ViewBuilder private func button(_ tier: CloudTier, _ f: PlanFacts) -> some View {
        actionButton(tier, f).buttonStyle(.borderless)
    }

    @ViewBuilder private func actionButton(_ tier: CloudTier, _ f: PlanFacts) -> some View {
        switch f.action(tier) {
        case .upgrade:
            Button("Upgrade") { change(to: tier) }.disabled(busy).accessibilityIdentifier("plan.upgrade.\(tier.rawValue)")
        case .downgrade:
            Button("Downgrade") {
                // More stored than the smaller plan holds: the warning first, then their confirmation.
                if f.downgradeWarning(to: tier) != nil { confirming = tier } else { change(to: tier) }
            }
            .disabled(busy).accessibilityIdentifier("plan.downgrade.\(tier.rawValue)")
        case .scheduled(let when):
            Text(when).font(.caption.weight(.semibold)).foregroundStyle(.secondary).accessibilityIdentifier("plan.scheduled.\(tier.rawValue)")
        case .current, .notOnMac, .none, .elsewhere:
            EmptyView()
        }
    }

    private func footer(_ f: PlanFacts) -> String {
        if let why = f.noChange { return why }
        for t in CloudTier.allCases { if case .elsewhere(let words) = f.action(t) { return words } }
        return "Upgrades start now, prorated; downgrades at the end of the period. Either reaches your assistant at its next sleep."
    }

    private func price(_ tier: CloudTier) -> String {
        #if os(iOS)
        "\(store.priceText(tier).components(separatedBy: ", then ").last ?? tier.price)"
        #else
        "\(tier.price)/month"
        #endif
    }

    private func change(to tier: CloudTier) {
        busy = true
        error = nil
        Task {
            defer { busy = false }
            do {
                #if os(iOS)
                // Apple switches the subscription within its group (an upgrade now, a downgrade at the period's end);
                // the cloud records it and hears Apple's notice.
                if case .purchased(let signed) = try await store.purchase(tier, account: account.purchaseToken) {
                    await account.recordSubscription(signedTransaction: signed)
                }
                SubscriptionLive.shared.storeChanged()
                #else
                // Stripe's Customer Portal switches the plan (the difference charged at once on an upgrade).
                _ = await StripeSheet.open(try await account.portalURL())
                SubscriptionLive.shared.sheetClosed()
                #endif
            } catch { self.error = error.localizedDescription }
        }
    }

    private func applyNow(_ tier: CloudTier) {
        guard let aid = session.credentials.relay?.aid else { return }
        busy = true
        error = nil
        Task {
            defer { busy = false }
            do {
                try await account.applyTier(aid: aid)
                now = Date()
                apply.applied(tier, at: now)
            } catch { self.error = error.localizedDescription }
        }
    }
}
