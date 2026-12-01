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

public struct CloudSetupView: View {
    let backend: CloudSetupBackend
    let subscription: CloudStore
    let onBack: () -> Void
    let onReady: (CloudReady) -> Void

    private enum Step: Equatable { case signingIn, buying, creating, stopped }
    @State private var step: Step = .signingIn
    @State private var error: String?
    @State private var note: String?

    public init(backend: CloudSetupBackend, subscription: CloudStore, onBack: @escaping () -> Void,
                onReady: @escaping (CloudReady) -> Void) {
        self.backend = backend
        self.subscription = subscription
        self.onBack = onBack
        self.onReady = onReady
    }

    public var body: some View {
        NavigationStack {
            Form {
                Section {
                    VStack(spacing: 14) {
                        MuseAvatar(size: 72, mood: step == .stopped ? .happy : .thinking)
                        Text(title).font(.headline).multilineTextAlignment(.center).accessibilityIdentifier("cloud.working")
                        if step == .creating {
                            Text("This takes about a minute. Keep KrewBot open.")
                                .font(.callout).foregroundStyle(.secondary).multilineTextAlignment(.center)
                        }
                        if step != .stopped { ProgressView() }
                    }
                    .frame(maxWidth: .infinity)
                    .padding(.vertical, 20)
                    .listRowBackground(Color.clear)
                }
                if let note { Section { Text(note).foregroundStyle(.secondary) } }
                if let error {
                    Section { Text(error).foregroundStyle(MuseTheme.danger).accessibilityIdentifier("cloud.error") }
                }
                if step == .stopped {
                    Section {
                        Button("Try again") { Task { await start() } }
                            .buttonStyle(MusePrimaryButtonStyle())
                            .accessibilityIdentifier("cloud.retry")
                        if backend.signedIn { Button("Restore purchases") { Task { await restore() } } }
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
                // Also while creating: the creation carries on (create(_:)), and the assistant joins when it's ready.
                ToolbarItem(placement: .cancellationAction) { Button("Back") { onBack() } }
            }
        }
        .task { await start() }
    }

    private var title: String {
        switch step {
        case .signingIn: "Signing in…"
        case .buying: "Opening the App Store…"
        case .creating: "Creating your private server…"
        case .stopped: "Your private server"
        }
    }

    /// Signed in (Apple's sheet when not), then: already subscribed on this Apple Account, that subscription;
    /// otherwise Apple's purchase sheet, at once.
    private func start() async {
        error = nil
        note = nil
        if !backend.signedIn {
            step = .signingIn
            do { try await backend.signIn() } catch let e as AccountError where e == .cancelled {
                return onBack()
            } catch {
                step = .stopped
                self.error = error.localizedDescription
                return
            }
        }
        step = .buying
        await subscription.start()
        if let signed = subscription.signedEntitlement {
            // Apple allows one subscription per group on an Apple Account: one bought for another KrewBot account
            // can't be used here, and a second can't be bought.
            if subscription.entitlementAccount != backend.purchaseToken {
                step = .stopped
                error = "This Apple Account already has a KrewBot Cloud subscription, bought for another KrewBot account. "
                    + "Sign in to KrewBot with the Apple ID you used when you subscribed, or cancel that subscription in Manage subscription."
                return
            }
            return await create(signed)
        }
        do {
            switch try await subscription.purchase(account: backend.purchaseToken) {
            case .purchased(let signed): await create(signed)
            case .pending:
                step = .stopped
                // CloudSubscription.onApproved creates it when the approval comes (PhoneModel).
                note = "Your purchase is waiting for approval. Your server is created as soon as it's approved."
            case .cancelled:
                // Closed Apple's sheet: back to the first screen.
                onBack()
            }
        } catch {
            step = .stopped
            self.error = error.localizedDescription
        }
    }

    private func restore() async {
        error = nil
        note = nil
        do {
            guard let signed = try await subscription.restore() else {
                note = "No subscription was found for this Apple Account."
                return
            }
            await create(signed)
        } catch {
            self.error = error.localizedDescription
        }
    }

    private func create(_ signedTransaction: String) async {
        step = .creating
        do {
            // Not tied to this screen: closing it, or the first-run screen changing under it, doesn't cancel the
            // creation or the join (the cloud matches a repeat by the original transaction anyway).
            let backend = backend
            onReady(try await Task { try await backend.create(signedTransaction: signedTransaction) }.value)
        } catch {
            step = .stopped
            self.error = error.localizedDescription
        }
    }
}

/// "Get a private, secure server" (iPhone): the first run's second choice, after "Use it with your Mac", and "No
/// assistant yet"'s. The setup it opens is presented by AccountWelcome (privateServerSetup), which stays on screen while
/// signing in turns the first screen into "Connecting…" or "No assistant yet".
public struct PrivateServerCard: View {
    let action: () -> Void

    public init(action: @escaping () -> Void) { self.action = action }

    public var body: some View {
        WelcomeChoice(symbol: "lock.shield", title: "Get a private, secure server",
                      detail: "No Mac needed. We run your assistant for you, 24/7.", id: "welcome.cloud", action: action)
    }
}

extension View {
    /// The private-server setup over this view while `open`.
    func privateServerSetup(open: Binding<Bool>, onPaired: @escaping (ServerCredentials) -> Void) -> some View {
        modifier(PrivateServerSetup(open: open, onPaired: onPaired))
    }
}

private struct PrivateServerSetup: ViewModifier {
    @Binding var open: Bool
    let onPaired: (ServerCredentials) -> Void
    /// The KrewBot account (a stand-in in UI tests), kept for the whole setup.
    @State private var backend: CloudSetupBackend = UITestServer.cloudStandIn() ?? KrewBotAccount.shared
    /// The App Store (a stand-in in UI tests).
    @State private var store: CloudStore = UITestServer.storeStandIn() ?? CloudSubscription.shared

    func body(content: Content) -> some View {
        content
            #if os(iOS)
            .fullScreenCover(isPresented: $open) { setup }
            #else
            .sheet(isPresented: $open) { setup }
            #endif
    }

    private var setup: some View {
        CloudSetupView(backend: backend, subscription: store, onBack: { open = false }) { ready in
            open = false
            if case .paired(let creds) = ready { onPaired(creds) }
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
