// Settings → Account, the same on the iPhone and the Mac. Signed out: Sign in with Apple
// (a self-built app can't: its pairing stays). Signed in: the approval card, the Apple email or "Private email
// (via Apple)", the account code with Copy, Devices (this one marked, last used, Remove), Assistants (hosted only:
// an assistant on a Mac or server is never on the account), automatic join, plan, device cap and use, hosted
// hours, Sign out and Delete account (waiting for an App Store subscription to be cancelled; a
// Stripe one is cancelled with it), each saying what happens.
import LocalMuseCore
import StoreKit
import SwiftUI
#if os(macOS)
import AppKit
#endif

struct AccountSection: View {
    let session: Session
    var account = KrewBotAccount.shared
    var join = AccountJoin.shared
    @Environment(\.museAssistants) private var assistants
    /// The Mac that moved to the cloud: opens its read-only local copy.
    var openLocalCopy: (() -> Void)?
    @State private var busy = false
    @State private var error: String?
    @State private var confirmSignOut = false
    @State private var confirmDelete = false
    @State private var removing: AccountStatus.Device?
    /// The hosted assistant being renamed (through this device's own connection to it), and the name typed.
    @State private var naming: AccountStatus.Assistant?
    @State private var newName = ""
    /// The relay enforces the device cap (its link says one): while it's paused, no cap is shown.
    @State private var capEnforced = false
    @State private var managingSubscription = false
    @Environment(\.scenePhase) private var scenePhase
    private let cloud = CloudSetupFlow.shared

    private var name: String { session.info?.assistantName ?? session.credentials.name }
    private var host: Bool { session.thisDeviceIsHost }

    var body: some View {
        Group {
            if account.signedIn { signedIn } else { signedOut }
            #if os(macOS)
            if let add = assistants?.onAdd {
                Section {
                    Button("Add an assistant…", systemImage: "plus.circle") { add() }
                        .accessibilityIdentifier("account.addAssistant")
                } footer: {
                    Text("Another Mac, a server or KrewBot Cloud. With two or more, they show along the side to switch between.").leadingFooter()
                }
            }
            #endif
        }
        .task(id: session.state == .connected) {
            guard session.state == .connected else { return }
            let s = try? await session.relayStatus()
            capEnforced = s?.maxDevices != nil
        }
    }

    // MARK: - Signed out

    @ViewBuilder private var signedOut: some View {
        if account.deleted {
            Section {
                Label("Your KrewBot account was deleted.", systemImage: "trash").foregroundStyle(MuseTheme.danger)
                    .accessibilityIdentifier("account.deleted")
            } footer: {
                Text(session.isHosted ? "Your hosted assistant was deleted with it." : "Your assistant on your Mac isn't affected.").leadingFooter()
            }
        }
        Section {
            if PublishedBuild.isPublished {
                AppleSignInButton(account: account) { await afterSignIn() }.frame(maxWidth: .infinity)
            } else {
                Text("This build of KrewBot can't sign in with Apple. Pair your devices with a code instead.").foregroundStyle(.secondary)
            }
            if let error { ErrorLine(error) }
        } header: {
            Text("KrewBot account")
        } footer: {
            Text(account.signedOutElsewhere
                 ? "This device was signed out of KrewBot. Sign in again to get your assistants back."
                 // A Mac's own assistant is never on the account; the account holds KrewBot Cloud assistants.
                 : host ? "\(name) runs on this Mac and isn't on an account: your devices pair with it by code. Sign in to use a private server (KrewBot Cloud) here too."
                 : "Sign in with Apple to get your private server (KrewBot Cloud) on this \(AttestError.deviceWord).").leadingFooter()
        }
        // A move in progress is followed here signed out too (the iPhone).
        MoveToCloudSection(session: session, account: account, openLocalCopy: openLocalCopy)
    }

    /// Signed in here: the account's hosted assistants join.
    private func afterSignIn() async {
        await join.joinAll()
    }

    // MARK: - Signed in

    @ViewBuilder private var signedIn: some View {
        Section { AccountApprovalCards() }
        #if os(iOS)
        // The App Store's, from StoreKit (the Mac, a Developer ID app, has none: it shows the account's, below).
        CloudSubscriptionSection(subscription: .shared)
        #endif
        AccountSubscriptionSection(account: account)
        Section {
            if let email = account.emailText { LabeledContent("Email", value: email) }
            if let code = account.accountCode {
                LabeledContent("Account code") {
                    HStack(spacing: 8) {
                        Text(code).font(.body.monospaced()).textSelection(.enabled).accessibilityIdentifier("account.code")
                        Button("Copy") { copyToClipboard(code) }.font(.caption)
                    }
                }
            }
            if let s = account.status {
                // No "Plan" row (owner, 2026-12-05: "where is this free coming from"): the account's plan is the
                // cloud's default ("free") and read as if a paid assistant were free; its limits have their own rows,
                // and a hosted assistant's plan is on its Plan screen.
                // Not approved yet, the cloud hides the account's details (its code "", the devices by kind only).
                if s.code.isEmpty { Text("This \(AttestError.deviceWord) is waiting for approval on your other devices.").foregroundStyle(.secondary) }
                if s.status == "suspended" { Text("Your account is suspended: cloud features are off.").foregroundStyle(MuseTheme.danger) }
                if !s.enabledFeatures.isEmpty { LabeledContent("Cloud features", value: s.enabledFeatures.joined(separator: ", ")) }
                if let devices = s.devicesText(capEnforced: capEnforced) { LabeledContent("Device limit", value: devices) }
                ForEach(s.hosted, id: \.aid) { h in LabeledContent("\(nameOf(h.aid)), hosted this month", value: h.hoursText()) }
            } else if busy {
                ProgressView().controlSize(.small).accessibilityLabel("Checking your account")
            }
        } header: {
            Text("KrewBot account")
        }
        if let s = account.status {
            if !s.code.isEmpty {
                Section("Devices") {
                    ForEach(s.devices, id: \.did) { d in deviceRow(d) }
                }
            }
            if !s.hostedAssistants.isEmpty || !join.states.isEmpty {
                Section("Assistants") {
                    ForEach(s.hostedAssistants, id: \.aid) { a in assistantRow(a) }
                    AccountJoinRows(join: join)
                    if s.hasHostedAssistant {
                        #if os(iOS)
                        NavigationLink("Manage cloud plan") { PhoneCloudPlan(account: account) }
                        #else
                        Button("Get another private server", systemImage: "plus.circle") { cloud.notice = CloudSetupFlow.onlyOne }
                            .accessibilityIdentifier("account.anotherServer")
                        #endif
                    }
                }
                .alert("Private server", isPresented: Binding(get: { cloud.notice != nil }, set: { if !$0 { cloud.notice = nil } })) {
                    Button("OK", role: .cancel) {}
                } message: {
                    Text(cloud.notice ?? "")
                }
            }
            if account.approved {
                Section {
                    Toggle("New devices on my Apple ID join automatically", isOn: Binding(
                        get: { s.autoJoin }, set: { on in run { try await account.setAutoJoin(on) } }))
                        .accessibilityIdentifier("account.autoJoin")
                } footer: {
                    Text(s.autoJoin ? "A device that signs in with your Apple ID joins your assistants without asking. You're told each time. A device you removed still waits until you allow it."
                         : "A device that signs in with your Apple ID waits until you allow it on one of your devices.").leadingFooter()
                }
            }
        }
        MoveToCloudSection(session: session, account: account, openLocalCopy: openLocalCopy)
        Section {
            Button("Sign out") { confirmSignOut = true }
                .accessibilityIdentifier("account.signOut")
                .confirmationDialog("Sign out of KrewBot?", isPresented: $confirmSignOut, titleVisibility: .visible) {
                    Button("Sign out", role: .destructive) { run { try await account.signOut() } }
                } message: {
                    Text(signOutMessage)
                }
            if account.status?.deleteWaitsForCancel == true {
                // We can't cancel an App Store subscription: the person does, then deletes.
                VStack(alignment: .leading, spacing: 6) {
                    Text("To delete your account, first cancel your KrewBot Cloud subscription. It must not renew.")
                        .font(.callout).foregroundStyle(.secondary).accessibilityIdentifier("account.deleteBlocked")
                    Button("Manage subscription") {
                        #if os(iOS)
                        managingSubscription = true
                        #else
                        NSWorkspace.shared.open(AccountSubscriptionSection.appleSubscriptions)
                        #endif
                    }
                    .accessibilityIdentifier("account.manageSubscription")
                }
            } else {
                Button("Delete account…", role: .destructive) { confirmDelete = true }
                    .accessibilityIdentifier("account.delete")
                    .confirmationDialog("Delete your KrewBot account?", isPresented: $confirmDelete, titleVisibility: .visible) {
                        Button("Sign in with Apple to delete", role: .destructive) { run { try await account.delete() } }
                    } message: {
                        Text(Self.deleteMessage(account.status))
                    }
            }
            if busy { ProgressView().controlSize(.small) }
            if let error { ErrorLine(error) }
        }
        .task { run { try await account.refresh() } }
        #if os(iOS)
        .manageSubscriptionsSheet(isPresented: $managingSubscription)
        #endif
        // The subscription shown live: read again once Manage subscription closes, and back in front.
        .onChange(of: managingSubscription) { _, open in if !open { SubscriptionLive.shared.sheetClosed() } }
        .onChange(of: scenePhase) { _, p in if p == .active { SubscriptionLive.shared.foreground() } }
    }

    private func deviceRow(_ d: AccountStatus.Device) -> some View {
        let me = d.did == account.did
        return HStack {
            VStack(alignment: .leading, spacing: 2) {
                HStack(spacing: 6) {
                    Text(d.name)
                    if me { MuseStatusPill(title: "This \(AttestError.deviceWord)", symbol: "location.fill") }
                }
                if let used = d.lastUsedAt {
                    Text("Last used \(Date(timeIntervalSince1970: used).formatted(.relative(presentation: .named)))")
                        .font(.caption).foregroundStyle(.secondary)
                }
            }
            Spacer(minLength: 0)
            if !me {
                Button("Remove", role: .destructive) { removing = d }.font(.caption).buttonStyle(.plain).foregroundStyle(MuseTheme.danger)
            }
        }
        .confirmationDialog("Remove \(removing?.name ?? "")?", isPresented: .init(get: { removing?.did == d.did }, set: { if !$0 { removing = nil } }),
                            titleVisibility: .visible) {
            Button("Remove", role: .destructive) { run { try await account.removeDevice(did: d.did) } }
        } message: {
            Text("It leaves every assistant on your account and is signed out of KrewBot.")
        }
    }

    private func assistantRow(_ a: AccountStatus.Assistant) -> some View {
        HStack {
            VStack(alignment: .leading, spacing: 2) {
                Text(nameOf(a.aid))
                Text(Self.place(a)).font(.caption).foregroundStyle(.secondary)
            }
            Spacer(minLength: 0)
            // Rename renames the assistant itself, through this device's connection to it (its own name, shown
            // everywhere; the cloud's copy follows from the assistant). Hidden where this device hasn't joined it, and for
            // a guest.
            if let joined = assistants?.session(for: a.aid), !joined.isGuestHere {
                Button("Rename") { newName = nameOf(a.aid); naming = a }
                    .font(.caption).buttonStyle(.plain).foregroundStyle(MuseTheme.accent)
                    .accessibilityIdentifier("account.renameAssistant")
                    .alert("Rename assistant", isPresented: .init(get: { naming?.aid == a.aid }, set: { if !$0 { naming = nil } })) {
                        TextField("Name", text: $newName)
                        Button("Save") {
                            let name = newName.trimmingCharacters(in: .whitespacesAndNewlines)
                            guard !name.isEmpty else { return }
                            run { try await joined.setAssistantName(String(name.prefix(60))) }
                        }
                        Button("Cancel", role: .cancel) {}
                    } message: {
                        Text("Its new name shows everywhere: in the app, on your account and to your friends.")
                    }
            }
        }
    }

    /// A hosted assistant's own name, live from this device's connection when it has joined it, else the
    /// cloud's copy (what the assistant last sent), else "Your assistant".
    private func nameOf(_ aid: String) -> String {
        assistants?.session(for: aid)?.info?.assistantName ?? account.assistantName(aid)
    }

    /// Where an assistant on the account runs (hosted only), and whether its subscription ended.
    static func place(_ a: AccountStatus.Assistant) -> String {
        a.subscription?.ended == true ? "Hosted by KrewBot · subscription ended" : "Hosted by KrewBot"
    }

    /// What Sign out does, said before it's done.
    private var signOutMessage: String {
        let leaving = (account.status?.hostedAssistants ?? []).map(\.displayName)
        // An assistant paired by code (a Mac's, a server's) isn't touched by signing out.
        return leaving.isEmpty ? "Sign in again to get your assistants back. Assistants paired with a code stay."
            : "This \(AttestError.deviceWord) leaves \(joinedNames(leaving)). Sign in again to get them back. Assistants paired with a code stay."
    }

    /// What Delete account does.
    static func deleteMessage(_ status: AccountStatus?) -> String {
        let words = "Your KrewBot account and your private server are deleted, with its guests. An assistant on your Mac keeps running, and this \(AttestError.deviceWord) stays connected to it."
        // A Stripe subscription is cancelled with the account.
        if status?.deleteCancelsStripe == true {
            return words + " Deleting your account cancels your KrewBot Cloud subscription now. The unused days are refunded to your card."
        }
        // An App Store one cancelled but still paid for: those days are lost.
        guard status?.paidDaysLeft == true else { return words }
        return words + " Your subscription is cancelled but paid until the end of its period: the days left are lost."
    }

    private func run(_ work: @escaping () async throws -> Void) {
        busy = true
        error = nil
        Task {
            defer { busy = false }
            do { try await work() } catch let e as AccountError where e == .cancelled {} catch { self.error = error.localizedDescription }
        }
    }
}

/// An error under a section's controls.
struct ErrorLine: View {
    let text: String
    init(_ text: String) { self.text = text }
    var body: some View { Text(text).font(.caption).foregroundStyle(MuseTheme.danger).fixedSize(horizontal: false, vertical: true) }
}

/// Settings → Account → Move to the cloud: on the Mac running the assistant, request the move, start
/// it once approved, follow it, try again; on the iPhone, follow it ("Try again on your Mac" when it failed).
/// The Mac keeps itself awake while it runs (the app's keep-awake, whatever the setting says).
struct MoveToCloudSection: View {
    let session: Session
    var account: KrewBotAccount
    /// The Mac that moved, in Connect mode: "Open the local copy".
    var openLocalCopy: (() -> Void)?
    @State private var busy = false
    @State private var error: String?
    @State private var confirm = false
    @State private var confirmOpen = false

    private var move: MigrationStatus? { session.migration }
    private var cloudMove: MigrationStatus? { move?.isCloud == true ? move : nil }
    private var allowed: Bool { account.status?.features.moveToCloud == true && !session.isHosted }
    /// The read-only local copy: the moved server's own word, or what this Mac remembered at the handoff.
    private var localCopyUntil: Date? {
        if let until = cloudMove?.localCopyUntil { return until }
        #if os(macOS)
        if let until = LocalCopy.until, until > Date() { return until }
        #endif
        return nil
    }

    var body: some View {
        if allowed || (cloudMove.map { $0.phase != "idle" } ?? false) || localCopyUntil != nil {
            Section {
                content
                if let error { Text(error).font(.caption).foregroundStyle(MuseTheme.danger).fixedSize(horizontal: false, vertical: true) }
            } header: {
                Text(movedAlready ? "Moved to the cloud" : "Move to the cloud")
            } footer: {
                Text(footer).leadingFooter()
            }
        }
    }

    /// The move is over, and only the local copy is left to tell about.
    private var movedAlready: Bool { cloudMove?.phase == "moved" || (cloudMove == nil && localCopyUntil != nil) }

    /// "This Mac" on the Mac that moved, "your Mac" anywhere else.
    private var whichMac: String { session.thisDeviceIsHost || (cloudMove == nil && localCopyUntil != nil) ? "This Mac" : "Your Mac" }

    @ViewBuilder private var content: some View {
        let phase = cloudMove?.phase ?? "idle"
        if phase != "idle" {
            LabeledContent("Status") {
                HStack(spacing: 6) {
                    if cloudMove?.isRunning == true { ProgressView().controlSize(.small).accessibilityHidden(true) }
                    Text(Self.words(phase)).accessibilityIdentifier("move.phase")
                }
            }
            if let detail = cloudMove?.detail, phase != "moved" {
                Text(detail).font(.callout).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
            }
            ForEach(cloudMove?.checks.filter { !$0.ok || $0.name == "Mac tools" } ?? [], id: \.name) { c in
                Label(c.detail ?? c.name, systemImage: c.ok ? "info.circle" : "exclamationmark.triangle")
                    .font(.callout)
                    .foregroundStyle(c.ok ? Color.secondary : MuseTheme.danger)
                    .fixedSize(horizontal: false, vertical: true)
            }
        }
        if let until = localCopyUntil, phase == "moved" || cloudMove == nil {
            LabeledContent("\(whichMac)'s read-only copy", value: "Kept until \(until.formatted(date: .abbreviated, time: .omitted))")
                .accessibilityIdentifier("move.localCopy")
            if let openLocalCopy, cloudMove == nil {
                Button("Open the local copy…") { confirmOpen = true }
                    .buttonStyle(MuseSecondaryButtonStyle())
                    .accessibilityIdentifier("move.openLocalCopy")
                    .confirmationDialog("Open the local copy?", isPresented: $confirmOpen, titleVisibility: .visible) {
                        Button("Open the local copy", action: openLocalCopy)
                    } message: {
                        Text("This Mac shows its read-only copy of your old data. Your assistant keeps running in the cloud: to get back to it, use “Connect to a server instead” in Settings → Advanced.")
                    }
            }
        }
        if session.thisDeviceIsHost {
            hostActions(phase)
        } else if phase == "failed" {
            Text("Try again on your Mac.").font(.callout).accessibilityIdentifier("move.tryOnMac")
        }
    }

    @ViewBuilder private func hostActions(_ phase: String) -> some View {
        HStack {
            switch phase {
            case "idle":
                Button("Move to the cloud…") { confirm = true }
                    .buttonStyle(MusePrimaryButtonStyle())
                    .accessibilityIdentifier("move.request")
                    .confirmationDialog("Move your assistant to the cloud?", isPresented: $confirm, titleVisibility: .visible) {
                        Button("Ask to move") { start() }
                    } message: {
                        Text("Your assistant moves to the KrewBot cloud with its memory, chats and settings, and your devices follow it. KrewBot approves the move first. It can't be moved back.")
                    }
            case "approved":
                Button("Start the move") { start() }.buttonStyle(MusePrimaryButtonStyle()).accessibilityIdentifier("move.start")
            case "failed":
                Button("Try again") { start() }.buttonStyle(MusePrimaryButtonStyle()).accessibilityIdentifier("move.retry")
            default:
                EmptyView()
            }
            if ["requested", "setting_up", "copying", "checking", "ready"].contains(phase) {
                Button(phase == "requested" ? "Cancel request" : "Cancel move", role: .destructive) { cancel() }
                    .accessibilityIdentifier("move.cancel")
            }
            if busy { ProgressView().controlSize(.small).accessibilityLabel("Working on the move") }
        }
        .disabled(busy)
    }

    private var footer: String {
        if movedAlready {
            guard let until = localCopyUntil else { return "Your assistant runs in the cloud now." }
            let day = until.formatted(date: .abbreviated, time: .omitted)
            return "Your assistant runs in the cloud now. \(whichMac) keeps a read-only copy of your old data until \(day), then erases it."
        }
        return switch cloudMove?.phase ?? "idle" {
        case let p where ["approved", "setting_up", "copying", "checking", "ready", "handing_off"].contains(p): "Keep your Mac open and plugged in."
        default:
            session.thisDeviceIsHost
                ? "Your assistant keeps working while it moves. Keep your Mac open and plugged in."
                : "A move starts on the Mac that runs your assistant."
        }
    }

    static func words(_ phase: String) -> String {
        switch phase {
        case "requested": "Waiting for approval"
        case "approved": "Approved"
        case "setting_up": "Preparing"
        case "copying": "Copying"
        case "checking": "Checking"
        case "ready", "handing_off": "Switching"
        case "moved": "Done"
        case "failed": "Failed"
        default: phase
        }
    }

    private func start() {
        guard account.signedIn, let cap = account.status?.maxDevices else {
            error = "Sign in to your KrewBot account first."
            return
        }
        // The plan's storage, from the subscription's tier (Base without one); the cloud's own limits win.
        let quota = (account.status?.subscription?.tier.flatMap(CloudTier.init(rawValue:)) ?? .base).storageBytes
        run { try await session.startCloudMove(account: account, maxDevices: cap, storageQuotaBytes: quota) }
    }

    private func cancel() {
        guard account.signedIn else { return }
        run { try await session.cancelCloudMove(account: account) }
    }

    private func run(_ work: @escaping () async throws -> Void) {
        busy = true
        error = nil
        Task {
            defer { busy = false }
            do { try await work() } catch { self.error = error.localizedDescription }
        }
    }
}


/// KrewBot Cloud's subscription on this Apple Account (2026-11-28): what it is and when it renews, and Apple's own
/// sheet to change or cancel it (what App Review expects). Only when there is one.
struct CloudSubscriptionSection: View {
    let subscription: CloudSubscription
    @State private var managing = false

    var body: some View {
        Group {
            if let summary = subscription.summary {
                Section {
                    LabeledContent("KrewBot Cloud", value: summary)
                    Button("Manage subscription") {
                        #if os(iOS)
                        managing = true
                        #else
                        NSWorkspace.shared.open(URL(string: "https://apps.apple.com/account/subscriptions")!)
                        #endif
                    }
                    .accessibilityIdentifier("account.manageSubscription")
                } footer: {
                    Text("Billed to your Apple Account. Cancel at least a day before it renews.").leadingFooter()
                }
            }
        }
        // The cloud learns of renewals from Apple's notifications; nothing is sent from here, so opening
        // Settings never creates or re-attaches an assistant.
        .task {
            subscription.onChange = { SubscriptionLive.shared.storeChanged() }
            await subscription.start()
        }
        #if os(iOS)
        .manageSubscriptionsSheet(isPresented: $managing)
        #endif
        // Whatever was changed in Apple's sheet shows here at once (and the cloud's view shortly after).
        .onChange(of: managing) { _, open in if !open { SubscriptionLive.shared.sheetClosed() } }
    }
}

/// KrewBot Cloud's subscription as the account's status has it (each device says where it was bought and how to
/// manage it). The Mac: either store's; a Stripe one opens Stripe's Customer Portal in a sheet, an App Store
/// one Apple's subscriptions page. The iPhone: only one paid by card on the Mac (the App Store's is
/// CloudSubscriptionSection's): "Paid through KrewBot on your Mac", and on the US storefront a Manage link to the
/// portal in Safari (App Review's guideline 3.1.3 elsewhere). Never a Stripe price or buy button on the iPhone.
struct AccountSubscriptionSection: View {
    var account: KrewBotAccount
    @State private var busy = false
    @State private var error: String?
    /// The portal is open (the Mac's sheet, the iPhone's Safari): the status is read again once it's closed or left.
    @State private var portalOpen = false
    @State private var storefront: String?
    @Environment(\.openURL) private var openURL
    @Environment(\.scenePhase) private var scenePhase

    static let appleSubscriptions = URL(string: "https://apps.apple.com/account/subscriptions")!

    /// The iPhone links out to the portal on the US storefront only (StoreKit's country code).
    static func linksOut(storefront: String?) -> Bool { storefront == "USA" }

    /// "Renews Dec 4", "Ends Dec 4" (turned off), "Payment didn't go through" (billing retrying), "Ended".
    static func summary(_ s: AccountStatus.Subscription) -> String {
        if s.ended { return "Ended" }
        if s.state == "grace" { return "Payment didn't go through" }
        guard let end = s.endsAt else { return "Active" }
        let day = Date(timeIntervalSince1970: end).formatted(.dateTime.month(.abbreviated).day())
        return s.autoRenew ? "Renews \(day)" : "Ends \(day)"
    }

    var body: some View {
        #if os(iOS)
        let sub = account.status?.subscription.flatMap { $0.stripe ? $0 : nil }
        #else
        let sub = account.status?.subscription
        #endif
        if let sub {
            Section {
                LabeledContent("KrewBot Cloud", value: Self.summary(sub))
                #if os(iOS)
                Text("Paid through KrewBot on your Mac").foregroundStyle(.secondary)
                if Self.linksOut(storefront: storefront) {
                    Button("Manage") { manage(sub) }.disabled(busy).accessibilityIdentifier("account.manageStripe")
                }
                #else
                Button("Manage subscription") { manage(sub) }.disabled(busy).accessibilityIdentifier("account.manageSubscription")
                #endif
                if let error { ErrorLine(error) }
            } footer: {
                #if os(iOS)
                if !Self.linksOut(storefront: storefront) { Text("You subscribed in KrewBot on your Mac. Manage or cancel it there.").leadingFooter() }
                #else
                Text(sub.stripe ? "Paid by card. Change the card, see your invoices or cancel in Manage subscription."
                     : "Billed to your Apple Account. Cancel at least a day before it renews.").leadingFooter()
                #endif
            }
            .task { storefront = await Storefront.current?.countryCode }
            // Back from the portal (Safari on the iPhone), the change shows (the cloud hears Stripe's shortly after).
            .onChange(of: scenePhase) { _, p in
                if p == .active, portalOpen {
                    portalOpen = false
                    SubscriptionLive.shared.sheetClosed()
                }
            }
        }
    }

    private func manage(_ sub: AccountStatus.Subscription) {
        #if os(macOS)
        guard sub.stripe else { NSWorkspace.shared.open(Self.appleSubscriptions); return }
        #endif
        busy = true
        error = nil
        Task {
            defer { busy = false }
            do {
                let url = try await account.portalURL()
                #if os(macOS)
                _ = await StripeSheet.open(url)
                SubscriptionLive.shared.sheetClosed()
                #else
                portalOpen = true
                openURL(url)
                #endif
            } catch { self.error = error.localizedDescription }
        }
    }
}

#if os(iOS)
/// The same account billing surface, even without an active server session.
struct PhoneCloudPlan: View {
    var account: KrewBotAccount = .shared

    var body: some View {
        Form {
            CloudSubscriptionSection(subscription: .shared)
            AccountSubscriptionSection(account: account)
            if CloudSubscription.shared.summary == nil && account.status?.subscription?.stripe != true {
                Link("Manage App Store subscriptions", destination: AccountSubscriptionSection.appleSubscriptions)
                if account.status == nil {
                    Text("Connect to KrewBot to check plans billed directly.")
                    Button("Check again") { Task { try? await account.refresh() } }
                }
            }
        }
        .navigationTitle("Cloud plan")
        .task { await CloudSubscription.shared.start(); try? await account.refresh() }
    }
}

struct PhoneBillingButton: View {
    @State private var billing = false

    var body: some View {
        Button("Manage subscription") { billing = true }
            .sheet(isPresented: $billing) {
                NavigationStack {
                    PhoneCloudPlan()
                        .toolbar { Button("Done") { billing = false } }
                }
            }
    }
}
#endif
