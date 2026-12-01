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
/// owns the one creation in flight, what went wrong, and a purchase waiting for approval (Ask to Buy, a bank's check),
/// which it finishes when Apple approves it, also after a relaunch. Nothing else creates a server: a renewal, a
/// restore elsewhere or opening Settings never brings back an assistant the person removed.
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

    public private(set) var phase: Phase = .idle
    /// The setup screen is showing (the app presents CloudSetupView over everything while it is).
    public var presented = false
    /// A UI test's assistant, paired straight away (the app's PhoneModel.paired).
    public var onPaired: (ServerCredentials) -> Void = { _ in }

    let backend: CloudSetupBackend
    let store: CloudStore
    private let defaults: UserDefaults?
    private var work: Task<Void, Never>?
    private static let awaitingKey = "krewbot.cloud.awaitingApproval"

    init(backend: CloudSetupBackend, store: CloudStore, defaults: UserDefaults?) {
        self.backend = backend
        self.store = store
        self.defaults = defaults
        if defaults?.bool(forKey: Self.awaitingKey) == true { phase = .waitingForApproval }
    }

    /// Something is under way (signing in, buying, creating).
    public var busy: Bool { work != nil }

    /// "Get a private, secure server": the setup over the screen; it starts unless it's already under way, waiting
    /// for approval, or stopped on an error (which it shows, with Try again).
    public func open() {
        presented = true
        if phase == .idle { run { await self.begin() } }
    }

    /// Back: the screen goes; what's under way carries on (the first screen shows how it's going).
    public func close() { presented = false }

    public func retry() { run { await self.begin() } }

    public func restore() { run { await self.restorePurchases() } }

    /// A purchase approved later (CloudSubscription.onApproved): its server, if this device was waiting for it and
    /// it was bought for the account signed in.
    public func approved(signedTransaction: String, account: UUID?) {
        guard awaitingApproval, backend.signedIn, account != nil, account == backend.purchaseToken else { return }
        run { await self.create(signedTransaction) }
    }

    /// At launch and after signing in: an approval that came while the app couldn't create (offline, signed out, a
    /// failure) is finished now.
    public func resume() {
        guard awaitingApproval, backend.signedIn, let signed = store.signedEntitlement,
              store.entitlementAccount == backend.purchaseToken else { return }
        run { await self.create(signed) }
    }

    private var awaitingApproval: Bool {
        get { phase == .waitingForApproval || defaults?.bool(forKey: Self.awaitingKey) == true }
        set { if newValue { defaults?.set(true, forKey: Self.awaitingKey) } else { defaults?.removeObject(forKey: Self.awaitingKey) } }
    }

    /// One thing at a time: asking again while one is under way joins it.
    private func run(_ body: @escaping () async -> Void) {
        guard work == nil else { return }
        work = Task {
            await body()
            self.work = nil
        }
    }

    /// Signed in (Apple's sheet when not), then: already subscribed on this Apple Account, that subscription;
    /// otherwise Apple's purchase sheet, at once.
    private func begin() async {
        if !backend.signedIn {
            phase = .signingIn
            do { try await backend.signIn() } catch let e as AccountError where e == .cancelled {
                phase = .idle
                presented = false
                return
            } catch {
                phase = .failed(error.localizedDescription)
                return
            }
        }
        phase = .buying
        await store.start()
        if let signed = store.signedEntitlement {
            guard owned() else { return }
            return await create(signed)
        }
        do {
            switch try await store.purchase(account: backend.purchaseToken) {
            case .purchased(let signed): await create(signed)
            case .pending:
                awaitingApproval = true
                phase = .waitingForApproval
            case .cancelled:
                // Closed Apple's sheet: back to where it was opened.
                phase = .idle
                presented = false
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
            guard owned() else { return }
            await create(signed)
        } catch {
            phase = .failed(error.localizedDescription)
        }
    }

    /// Apple allows one subscription per group on an Apple Account: one bought for another KrewBot account can't be
    /// used here, and a second can't be bought.
    private func owned() -> Bool {
        if store.entitlementAccount == backend.purchaseToken { return true }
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

/// The setup's screen: what CloudSetupFlow is doing, and Try again, Restore purchases and Back.
public struct CloudSetupView: View {
    @Bindable var flow: CloudSetupFlow

    public init(flow: CloudSetupFlow) { self.flow = flow }

    public var body: some View {
        NavigationStack {
            Form {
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
                    }
                }
                if case .failed(let error) = flow.phase {
                    Section { Text(error).foregroundStyle(MuseTheme.danger).accessibilityIdentifier("cloud.error") }
                    Section {
                        Button("Try again") { flow.retry() }
                            .buttonStyle(MusePrimaryButtonStyle())
                            .accessibilityIdentifier("cloud.retry")
                        if flow.backend.signedIn { Button("Restore purchases") { flow.restore() } }
                    }
                }
            }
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

/// "Get a private, secure server" (iPhone): the first run's second choice, after "Use it with your Mac", and "No
/// assistant yet"'s. It opens CloudSetupFlow's screen; with the screen closed, it says how the setup is going.
public struct PrivateServerCard: View {
    var flow: CloudSetupFlow = .shared

    public init() {}

    public var body: some View {
        WelcomeChoice(symbol: "lock.shield", title: "Get a private, secure server", detail: detail, id: "welcome.cloud") {
            flow.open()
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

/// One of the first run's choices (2026-11-29): an icon, what it is and a line about it, as a card.
struct WelcomeChoice: View {
    let symbol: String
    let title: String
    let detail: String
    let id: String
    let action: () -> Void

    var body: some View {
        Button(action: action) {
            HStack(spacing: 12) {
                Image(systemName: symbol).font(.title2).foregroundStyle(MuseTheme.glow).frame(width: 32)
                VStack(alignment: .leading, spacing: 2) {
                    Text(title).font(.body.weight(.semibold)).foregroundStyle(.primary)
                    Text(detail).font(.footnote).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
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
