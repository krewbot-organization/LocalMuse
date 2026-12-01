// Settings → Account (the cloud's D163, D179), the same on the iPhone and the Mac. Signed out: Sign in with Apple
// (a self-built app can't: its pairing stays). Signed in: the approval card (D172), the Apple email or "Private email
// (via Apple)", the account code with Copy, Devices (this one marked, last used, Remove), Assistants (where each runs,
// "Shared by …", Forget, D177; on its host Mac, Add or Remove it from the account, D160), automatic join (D172), plan,
// device cap and use, hosted hours, Sign out (D159) and Delete account (D161), each saying what happens (D174).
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
    /// The Mac that moved to the cloud: opens its read-only local copy (UX-07).
    var openLocalCopy: (() -> Void)?
    @State private var busy = false
    @State private var error: String?
    @State private var confirmSignOut = false
    @State private var confirmDelete = false
    @State private var removing: AccountStatus.Device?
    @State private var forgetting: AccountStatus.Assistant?
    /// D188: the hosted assistant being named, and the name typed.
    @State private var naming: AccountStatus.Assistant?
    @State private var newName = ""
    /// The relay enforces the device cap (its link says one, D59): while it's paused (the cloud's D132), no cap is shown.
    @State private var capEnforced = false
    /// This Mac's own assistant: its aid (relay.status) and whether it's on this account (account.status).
    @State private var hostAid: String?
    @State private var hostOnAccount: Bool?

    private var name: String { session.info?.assistantName ?? session.credentials.name }
    private var host: Bool { session.thisDeviceIsHost }

    var body: some View {
        Group {
            if account.signedIn { signedIn } else { signedOut }
            // The one place to add an assistant while there's only one (the rail and switcher show from two).
            if let add = assistants?.onAdd {
                Section {
                    Button("Add an assistant…", systemImage: "plus.circle") { add() }
                        .accessibilityIdentifier("account.addAssistant")
                } footer: {
                    Text("Another Mac, a server or KrewBot Cloud. With two or more, they show along the side to switch between.")
                }
            }
        }
        .task(id: session.state == .connected) {
            guard session.state == .connected else { return }
            let s = try? await session.relayStatus()
            capEnforced = s?.maxDevices != nil
            guard host else { return }
            hostAid = s?.aid
            await loadHost()
        }
    }

    // MARK: - Signed out

    @ViewBuilder private var signedOut: some View {
        if account.deleted {
            Section {
                Label("Your KrewBot account was deleted.", systemImage: "trash").foregroundStyle(MuseTheme.danger)
                    .accessibilityIdentifier("account.deleted")
            } footer: {
                Text(session.isHosted ? "Your hosted assistant was deleted with it." : "Your assistant on your Mac isn't affected.")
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
                 : host ? "Signing in puts \(name) on your account: your iPhone gets it when it signs in with the same Apple ID."
                 : "Sign in with Apple to get every assistant on your account on this \(AttestError.deviceWord).")
        }
        // A move in progress is followed here signed out too (the iPhone, D51).
        MoveToCloudSection(session: session, account: account, openLocalCopy: openLocalCopy)
    }

    /// Signed in here: on a host Mac its own assistant goes on the account too (D156, D160); then every assistant on
    /// the account joins (D153).
    private func afterSignIn() async {
        if host { await addHost() }
        await join.joinAll()
    }

    // MARK: - Signed in

    @ViewBuilder private var signedIn: some View {
        Section { AccountApprovalCards() }
        CloudSubscriptionSection(subscription: .shared)
        Section {
            LabeledContent("Email", value: account.emailText ?? "")
            if let code = account.accountCode {
                LabeledContent("Account code") {
                    HStack(spacing: 8) {
                        Text(code).font(.body.monospaced()).textSelection(.enabled).accessibilityIdentifier("account.code")
                        Button("Copy") { copyToClipboard(code) }.font(.caption)
                    }
                }
            }
            if let s = account.status {
                LabeledContent("Plan", value: s.planName)
                if s.status == "suspended" { Text("Your account is suspended: cloud features are off.").foregroundStyle(MuseTheme.danger) }
                if !s.enabledFeatures.isEmpty { LabeledContent("Cloud features", value: s.enabledFeatures.joined(separator: ", ")) }
                if let devices = s.devicesText(capEnforced: capEnforced) { LabeledContent("Device limit", value: devices) }
                ForEach(s.hosted, id: \.aid) { h in LabeledContent("\(account.assistantName(h.aid)), hosted this month", value: h.hoursText()) }
            } else if busy {
                ProgressView().controlSize(.small).accessibilityLabel("Checking your account")
            }
        } header: {
            Text("KrewBot account")
        }
        if let s = account.status {
            Section("Devices") {
                ForEach(s.devices, id: \.did) { d in deviceRow(d) }
            }
            Section("Assistants") {
                if host { hostRow }
                ForEach(s.assistants.filter { $0.aid != hostAid }, id: \.aid) { a in assistantRow(a) }
                AccountJoinRows(join: join)
            }
            if account.approved {
                Section {
                    Toggle("New devices on my Apple ID join automatically", isOn: Binding(
                        get: { s.autoJoin }, set: { on in run { try await account.setAutoJoin(on) } }))
                        .accessibilityIdentifier("account.autoJoin")
                } footer: {
                    Text(s.autoJoin ? "A device that signs in with your Apple ID joins your assistants without asking. You're told each time."
                         : "A device that signs in with your Apple ID waits until you allow it on one of your devices.")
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
            Button("Delete account…", role: .destructive) { confirmDelete = true }
                .accessibilityIdentifier("account.delete")
                .confirmationDialog("Delete your KrewBot account?", isPresented: $confirmDelete, titleVisibility: .visible) {
                    if account.isPurchase {
                        // D190: no Apple ID to sign in with: the App Store's own signed record of the subscription confirms it.
                        Button("Delete", role: .destructive) {
                            run { try await account.delete(transaction: await CloudSubscription.shared.latestSigned()) }
                        }
                    } else {
                        Button("Sign in with Apple to delete", role: .destructive) { run { try await account.delete() } }
                    }
                } message: {
                    Text(deleteMessage)
                }
            if busy { ProgressView().controlSize(.small) }
            if let error { ErrorLine(error) }
        }
        .task { run { try await account.refresh() } }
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
                Text(a.displayName)
                Text(Self.place(a)).font(.caption).foregroundStyle(.secondary)
            }
            Spacer(minLength: 0)
            // D188: the account names its hosted assistants (an approved device of the account).
            if a.place == "hosted", account.approved {
                Button(a.name == nil ? "Name this assistant" : "Rename") { newName = a.name ?? ""; naming = a }
                    .font(.caption).buttonStyle(.plain).foregroundStyle(MuseTheme.accent)
                    .accessibilityIdentifier("account.nameAssistant")
            }
            // A hosted assistant leaves the account only through an admin (D184).
            if a.place != "hosted" {
                Button("Forget", role: .destructive) { forgetting = a }.font(.caption).buttonStyle(.plain).foregroundStyle(MuseTheme.danger)
            }
        }
        .alert("Name this assistant", isPresented: .init(get: { naming?.aid == a.aid }, set: { if !$0 { naming = nil } })) {
            TextField("Name", text: $newName)
            Button("Save") { run { try await account.nameAssistant(aid: a.aid, name: newName) } }
            Button("Cancel", role: .cancel) {}
        } message: {
            Text("Shown on your devices' account page, and on its hours.")
        }
        .confirmationDialog("Forget \(forgetting?.displayName ?? "")?", isPresented: .init(get: { forgetting?.aid == a.aid }, set: { if !$0 { forgetting = nil } }),
                            titleVisibility: .visible) {
            Button("Forget", role: .destructive) { run { try await account.forgetAssistant(aid: a.aid) } }
        } message: {
            Text("\(a.displayName) leaves your account and every device on it. Devices paired with it by code keep it.")
        }
    }

    /// Where an assistant on the account runs (D163, D182).
    static func place(_ a: AccountStatus.Assistant) -> String {
        switch a.place {
        case "hosted": "Hosted by KrewBot"
        case "shared": "Shared by \(a.ownerName ?? "someone else")"
        default: "On a Mac"
        }
    }

    /// This Mac's own assistant (D160): on the account, or "Add {name} to account".
    @ViewBuilder private var hostRow: some View {
        HStack {
            VStack(alignment: .leading, spacing: 2) {
                Text(name)
                Text(hostOnAccount == true ? "On this Mac" : "On this Mac, not on your account").font(.caption).foregroundStyle(.secondary)
            }
            Spacer(minLength: 0)
            if hostOnAccount == true {
                Button("Remove \(name) from account", role: .destructive) {
                    run {
                        _ = try await session.removeFromAccount()
                        await loadHost()
                    }
                }
                .font(.caption).accessibilityIdentifier("account.removeHost")
            } else if hostOnAccount == false {
                Button("Add \(name) to account") { run { await addHost() } }.font(.caption).accessibilityIdentifier("account.addHost")
            }
        }
    }

    private func addHost() async {
        do {
            hostOnAccount = try await session.addToAccount(account).owner?.oh == account.accountHash
        } catch let e as AccountError where e == .cancelled {} catch {
            self.error = error.localizedDescription
        }
    }

    private func loadHost() async {
        guard host, let a = try? await session.assistantAccount() else { return }
        hostOnAccount = a.owner.map { $0.oh == account.accountHash } ?? false
    }

    /// D174: what Sign out does, said before it's done.
    private var signOutMessage: String {
        let leaving = (account.status?.assistants ?? []).filter { $0.aid != hostAid }.map(\.displayName)
        var words: [String] = []
        if !leaving.isEmpty { words.append("This \(AttestError.deviceWord) leaves \(joinedNames(leaving)). Sign in again to get them back.") }
        if host, hostOnAccount == true { words.append("\(name) stays on your account; your other devices keep it.") }
        return words.isEmpty ? "Sign in again to get your assistants back." : words.joined(separator: " ")
    }

    /// D174: what Delete account does.
    private var deleteMessage: String {
        let words = "Your KrewBot account and hosted assistants are deleted. Your Mac's assistant keeps running, and this \(AttestError.deviceWord) stays connected to it."
        // D189: Apple bills the subscription, not KrewBot: deleting the account doesn't end it.
        let sub = CloudSubscription.shared
        guard sub.entitlement != nil, sub.willRenew != false else { return words }
        return words + " Your KrewBot Cloud subscription isn't cancelled: cancel it in Manage subscription first."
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

/// Settings → Account → Move to the cloud (the cloud's §7): on the Mac running the assistant, request the move, start
/// it once approved, follow it, try again; on the iPhone, follow it ("Try again on your Mac" when it failed, D51).
/// The Mac keeps itself awake while it runs (the app's keep-awake, whatever the setting says).
struct MoveToCloudSection: View {
    let session: Session
    var account: KrewBotAccount
    /// The Mac that moved, in Connect mode: "Open the local copy" (UX-07).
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
                Text(footer)
            }
        }
    }

    /// The move is over, and only the local copy is left to tell about (UX-07).
    private var movedAlready: Bool { cloudMove?.phase == "moved" || (cloudMove == nil && localCopyUntil != nil) }

    /// "This Mac" on the Mac that moved, "your Mac" anywhere else (UX-21).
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
        run { try await session.startCloudMove(account: account, maxDevices: cap) }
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
                    Text("Billed to your Apple Account. Cancel at least a day before it renews.")
                }
            }
        }
        // The cloud learns of renewals from Apple's notifications (D189); nothing is sent from here, so opening
        // Settings never creates or re-attaches an assistant.
        .task { await subscription.start() }
        #if os(iOS)
        .manageSubscriptionsSheet(isPresented: $managing)
        #endif
    }
}
