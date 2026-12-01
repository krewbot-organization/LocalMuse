// A private server from the iPhone (2026-11-28): someone with no Mac gets an assistant hosted for them. Tapping
// "Get a private, secure server" signs in with Apple first when not signed in (the hosted assistant lives on the
// KrewBot account, D165: no invites), then opens Apple's purchase sheet at once (it shows the free week, the price
// and the renewal); nothing else is asked. Apple's signed transaction goes to the cloud (v1/account/cloud/create),
// which puts a hosted assistant on the account; this device then joins it like any assistant on the account
// (AccountJoin), and so does a Mac that signs in with the same Apple ID later. The cloud knows the subscription by
// its original transaction, so a restore on a new iPhone finds the same assistant.
// Already subscribed on this Apple Account (a new iPhone, a reinstall): no second purchase, that one is used.
import LocalMuseCore
import SwiftUI

/// What the setup ends with: joined through the account, or (UI tests) credentials straight away.
public enum CloudReady: Equatable {
    case joined(aid: String)
    case paired(ServerCredentials)
}

/// The cloud, as the setup needs it (KrewBotAccount; a stand-in in UI tests).
@MainActor
public protocol CloudSetupBackend: AnyObject {
    var signedIn: Bool { get }
    /// Sign in with Apple (Apple's sheet; on the Mac its web page).
    func signIn() async throws
    /// D190: signed in by the subscription itself (Apple's signed transaction), no Apple ID.
    func signIn(purchase signedTransaction: String) async throws
    /// The account's purchase token (`appAccountToken`), signed in.
    var purchaseToken: UUID? { get }
    /// Creates the hosted assistant on the account (or finds the one this subscription has) and joins it here.
    func create(signedTransaction: String) async throws -> CloudReady
}

extension KrewBotAccount: CloudSetupBackend {
    public func create(signedTransaction: String) async throws -> CloudReady {
        let aid = try await createHostedAssistant(signedTransaction: signedTransaction)
        await AccountJoin.shared.joinAll()
        return .joined(aid: aid)
    }
}

/// The private-server setup (2026-11-30): one for the app, above every screen, so signing in (which changes the first
/// screen, or leaves it for an assistant already on the account) doesn't end it, and closing it doesn't stop it. It
/// starts at once (2026-11-30): what App Review asks to be seen before a subscription is bought (the price, the
/// renewal terms, the Terms and Privacy Policy, Restore purchases) is on the card that opens it (PrivateServerCard),
/// so a tap goes straight to Apple's sheets: signing in, then buying, then creating. It owns the one creation in flight, what went
/// wrong, and a purchase waiting for approval (Ask to Buy, a bank's check), which it finishes when Apple approves it,
/// also after a relaunch. Nothing else creates a server: a renewal, a restore elsewhere or opening Settings never
/// brings back an assistant the person removed.
@MainActor
@Observable
public final class CloudSetupFlow {
    public enum Phase: Equatable {
        case idle, signingIn, buying, creating, waitingForApproval
        case failed(String)
    }

    public static let shared = CloudSetupFlow(
        backend: UITestServer.cloudStandIn() ?? KrewBotAccount.shared,
        store: UITestServer.storeStandIn() ?? CloudSubscription.shared,
        defaults: UITestServer.isOnboarding ? nil : .standard)

    /// Apple's standard EULA (the app uses no custom license) and KrewBot's privacy policy.
    public static let termsURL = URL(string: "https://www.apple.com/legal/internet-services/itunes/dev/stdeula/")!
    public static let privacyURL = URL(string: "https://krewbot.com/privacy")!

    public private(set) var phase: Phase = .idle
    /// The setup screen is showing (the app presents CloudSetupView over everything while it is).
    public var presented = false
    /// A UI test's assistant, paired straight away (the app's PhoneModel.paired).
    public var onPaired: (ServerCredentials) -> Void = { _ in }

    let backend: CloudSetupBackend
    let store: CloudStore
    private let defaults: UserDefaults?
    private var work: Task<Void, Never>?
    /// An approval came while something else was under way: looked at once that's done.
    private var approvalWhileBusy = false
    private static let awaitingKey = "krewbot.cloud.awaitingApproval"

    init(backend: CloudSetupBackend, store: CloudStore, defaults: UserDefaults?) {
        self.backend = backend
        self.store = store
        self.defaults = defaults
        if defaults?.bool(forKey: Self.awaitingKey) == true { phase = .waitingForApproval }
    }

    /// Something is under way (signing in, buying, creating).
    public var busy: Bool { work != nil }

    /// "Get a private, secure server": the setup over the screen, started at once (signing in, Apple's purchase
    /// sheet); or, when it's under way, waiting for approval or stopped on an error, showing that.
    public func open() {
        presented = true
        if phase == .idle { subscribe() }
    }

    /// Back: the screen goes; what's under way carries on (the first screen shows how it's going). From an error,
    /// it's left.
    public func close() {
        presented = false
        if !busy, isFailed { phase = .idle }
    }

    /// The offer's button (and Try again, Check again): signed in, then this Apple Account's subscription if it has
    /// one, otherwise Apple's purchase sheet.
    public func subscribe() { run { await self.begin() } }

    /// Restore purchases (the card's link, or after an error): the setup over the screen, with this Apple Account's
    /// subscription.
    public func restore() {
        presented = true
        run { await self.restorePurchases() }
    }

    /// Waiting for an approval that won't come (declined, or given up): forgotten, back where it was opened.
    public func stopWaiting() {
        guard !busy else { return }
        awaitingApproval = false
        phase = .idle
        presented = false
    }

    /// Signed out: nothing waits for an account that's gone.
    public func signedOut() {
        guard !busy else { return }
        awaitingApproval = false
        phase = .idle
        presented = false
    }

    /// A purchase approved later (CloudSubscription.onApproved): its server, if this device was waiting for it and
    /// it's this account's (or no account's).
    public func approved(signedTransaction: String, account: UUID?) {
        guard awaitingApproval, mine(account) else { return }
        if busy { approvalWhileBusy = true; return }
        run { await self.signInAndCreate(signedTransaction) }
    }

    /// At launch and after signing in: an approval that came while the app couldn't create (offline, signed out, a
    /// failure) is finished now.
    public func resume() {
        guard !busy, awaitingApproval, let signed = store.signedEntitlement, mine(store.entitlementAccount) else { return }
        run { await self.signInAndCreate(signed) }
    }

    private var isFailed: Bool { if case .failed = phase { true } else { false } }

    private var awaitingApproval: Bool {
        get { defaults?.bool(forKey: Self.awaitingKey) == true || phase == .waitingForApproval }
        set { if newValue { defaults?.set(true, forKey: Self.awaitingKey) } else { defaults?.removeObject(forKey: Self.awaitingKey) } }
    }

    /// Bought for this account, or for none (an offer code or a promoted purchase carries no account: the cloud gives
    /// it to the first account that sends it).
    private func mine(_ account: UUID?) -> Bool { account == nil || account == backend.purchaseToken }

    /// One thing at a time: asking again while one is under way joins it.
    private func run(_ body: @escaping () async -> Void) {
        guard work == nil else { return }
        work = Task {
            await body()
            self.work = nil
            if self.approvalWhileBusy {
                self.approvalWhileBusy = false
                self.resume()
            }
        }
    }

    /// Signed in (Apple's sheet when not); false when it didn't happen (cancelled: back where it was opened).
    private func signedIn() async -> Bool {
        if backend.signedIn { return true }
        phase = .signingIn
        do {
            try await backend.signIn()
            return true
        } catch let e as AccountError where e == .cancelled {
            phase = .idle
            presented = false
        } catch {
            phase = .failed(error.localizedDescription)
        }
        return false
    }

    /// The purchase first (D190: no sign-in before it); Apple's purchase sheet unless this Apple Account already has
    /// the subscription (a new iPhone, a reinstall), which is used.
    private func begin() async {
        phase = .buying
        await store.start()
        if let signed = store.signedEntitlement { return await signInAndCreate(signed) }
        do {
            switch try await store.purchase(account: backend.purchaseToken) {
            case .purchased(let signed): await signInAndCreate(signed)
            case .pending:
                awaitingApproval = true
                phase = .waitingForApproval
            case .cancelled:
                // Closed Apple's sheet: back where it was opened.
                if awaitingApproval {
                    phase = .waitingForApproval
                } else {
                    phase = .idle
                    presented = false
                }
            }
        } catch {
            phase = .failed(error.localizedDescription)
        }
    }

    private func restorePurchases() async {
        phase = .buying
        do {
            guard let signed = try await store.restore() else {
                phase = .failed("No KrewBot Cloud subscription was found for this Apple Account.")
                return
            }
            await signInAndCreate(signed)
        } catch {
            phase = .failed(error.localizedDescription)
        }
    }

    /// Not signed in: the subscription signs in (D190), with no Apple sheet; one bought while signed in with Apple asks
    /// for that sign-in instead. Signed in: it has to be this account's. Then its server.
    private func signInAndCreate(_ signedTransaction: String) async {
        if backend.signedIn {
            guard owned() else { return }
        } else {
            phase = .signingIn
            do {
                try await backend.signIn(purchase: signedTransaction)
            } catch let e as AccountError where e.code == "sign_in_with_apple" {
                guard await signedIn() else { return }
            } catch {
                phase = .failed(error.localizedDescription)
                return
            }
        }
        await create(signedTransaction)
    }

    /// Apple allows one subscription per group on an Apple Account: one bought for another KrewBot account can't be
    /// used here, and a second can't be bought.
    private func owned() -> Bool {
        if mine(store.entitlementAccount) { return true }
        phase = .failed(AccountError.refused("other_account").localizedDescription)
        return false
    }

    private func create(_ signedTransaction: String) async {
        phase = .creating
        do {
            let ready = try await backend.create(signedTransaction: signedTransaction)
            awaitingApproval = false
            phase = .idle
            presented = false
            if case .paired(let creds) = ready { onPaired(creds) }
        } catch {
            phase = .failed(error.localizedDescription)
        }
    }
}

/// The setup's screen: the offer, then what CloudSetupFlow is doing, with Try again, Restore purchases and Back.
public struct CloudSetupView: View {
    @Bindable var flow: CloudSetupFlow
    @State private var managing = false

    public init(flow: CloudSetupFlow) { self.flow = flow }

    public var body: some View {
        NavigationStack {
            Form { progress }
            .musePage(width: 560)
            .museAppearance()
            .navigationTitle("Private server")
            #if os(iOS)
            .navigationBarTitleDisplayMode(.inline)
            #endif
            .toolbar {
                // Also while creating: it carries on, and the first screen shows how it's going.
                ToolbarItem(placement: .cancellationAction) { Button("Back") { flow.close() } }
            }
        }
    }

    @ViewBuilder private var progress: some View {
        Section {
            VStack(spacing: 14) {
                MuseAvatar(size: 72, mood: stopped ? .happy : .thinking)
                Text(title).font(.headline).multilineTextAlignment(.center).accessibilityIdentifier("cloud.working")
                if flow.phase == .creating {
                    Text("This takes about a minute.")
                        .font(.callout).foregroundStyle(.secondary).multilineTextAlignment(.center)
                }
                if !stopped { ProgressView() }
            }
            .frame(maxWidth: .infinity)
            .padding(.vertical, 20)
            .listRowBackground(Color.clear)
        }
        if flow.phase == .waitingForApproval {
            Section {
                Text("Your purchase is waiting for approval. Your server is created as soon as it's approved.")
                    .foregroundStyle(.secondary)
                Button("Check again") { flow.subscribe() }.accessibilityIdentifier("cloud.checkAgain")
                Button("Stop waiting", role: .destructive) { flow.stopWaiting() }.accessibilityIdentifier("cloud.stopWaiting")
            }
        }
        if case .failed(let error) = flow.phase {
            Section { Text(error).foregroundStyle(MuseTheme.danger).accessibilityIdentifier("cloud.error") }
            Section {
                Button("Try again") { flow.subscribe() }
                    .buttonStyle(MusePrimaryButtonStyle())
                    .accessibilityIdentifier("cloud.retry")
                Button("Restore purchases") { flow.restore() }
                // The errors that say to cancel it (other_account) need Apple's sheet here: Settings is out of
                // reach without a server.
                if flow.store.signedEntitlement != nil {
                    Button("Manage subscription") { managing = true }.accessibilityIdentifier("cloud.manageSubscription")
                }
            }
            #if os(iOS)
            .manageSubscriptionsSheet(isPresented: $managing)
            #endif
        }
    }

    private var stopped: Bool {
        switch flow.phase {
        case .failed, .waitingForApproval, .idle: true
        default: false
        }
    }

    private var title: String {
        switch flow.phase {
        case .signingIn: "Signing in…"
        case .buying: "Opening the App Store…"
        case .creating: "Creating your private server…"
        case .waitingForApproval: "Waiting for approval"
        case .idle, .failed: "Your private server"
        }
    }
}

/// "Get a private, secure server" (iPhone): the first run's second choice, and "No assistant yet"'s. Its price line
/// (with the free week, when there is one) is all it says of the terms: Apple's sheet says the rest, and the screen's
/// PrivateServerTerms carries Restore purchases, the Terms of Use and the Privacy Policy (App Review, Guideline 3.1.2;
/// the owner's call of 2026-12-01: no paragraph on the card). A tap goes straight to Apple's purchase sheet
/// (CloudSetupFlow); with the setup closed, it says how it's going.
public struct PrivateServerCard: View {
    var flow: CloudSetupFlow = .shared

    public init() {}

    public var body: some View {
        WelcomeChoice(symbol: "lock.shield", title: "Get a private, secure server", detail: detail, id: "welcome.cloud",
                      note: toBuy ? flow.store.priceText : nil) {
            flow.open()
        }
        .task { await flow.store.start() }
    }

    /// Still to be bought (not once it's under way or waiting).
    private var toBuy: Bool {
        switch flow.phase {
        case .idle, .failed: true
        default: false
        }
    }

    private var detail: String {
        switch flow.phase {
        case .signingIn, .buying, .creating: "Creating your private server…"
        case .waitingForApproval: "Waiting for your purchase to be approved."
        case .failed: "Setting it up didn't finish. Tap to see why."
        case .idle: "No Mac needed. We run your assistant for you, 24/7."
        }
    }
}

/// The subscription's small print on a screen that sells it (one line, at its foot): Restore purchases (also how a
/// new iPhone gets its server back, D190), the Terms of Use (Apple's standard EULA) and the Privacy Policy.
public struct PrivateServerTerms: View {
    var flow: CloudSetupFlow = .shared

    public init() {}

    public var body: some View {
        HStack(spacing: 6) {
            Button("Restore purchases") { flow.restore() }.buttonStyle(.plain).accessibilityIdentifier("cloud.restore")
            Text("·")
            Link("Terms", destination: CloudSetupFlow.termsURL)
            Text("·")
            Link("Privacy", destination: CloudSetupFlow.privacyURL)
        }
        .font(.caption)
        .foregroundStyle(.secondary)
        .tint(.secondary)
    }
}

/// One of the first run's choices (2026-11-29): an icon, what it is and a line about it, as a card.
struct WelcomeChoice: View {
    let symbol: String
    let title: String
    let detail: String
    let id: String
    /// A short line under the detail (the private server's price).
    var note: String? = nil
    let action: () -> Void

    var body: some View {
        Button(action: action) {
            HStack(spacing: 12) {
                Image(systemName: symbol).font(.title2).foregroundStyle(MuseTheme.glow).frame(width: 32)
                VStack(alignment: .leading, spacing: 2) {
                    Text(title).font(.body.weight(.semibold)).foregroundStyle(.primary)
                    Text(detail).font(.footnote).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
                    if let note {
                        Text(note).font(.footnote.weight(.semibold)).foregroundStyle(MuseTheme.accent).accessibilityIdentifier("cloud.price")
                    }
                }
                Spacer(minLength: 0)
                Image(systemName: "chevron.right").font(.footnote.weight(.semibold)).foregroundStyle(.tertiary)
            }
            .padding(16)
            .background(RoundedRectangle(cornerRadius: 16, style: .continuous).fill(MuseTheme.line.opacity(0.35)))
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .frame(maxWidth: 380)
        .accessibilityIdentifier(id)
    }
}
