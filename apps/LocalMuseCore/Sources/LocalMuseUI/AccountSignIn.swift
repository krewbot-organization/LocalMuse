// Sign in with Apple in the apps, the same on the iPhone and the Mac: the first run's
// "Sign in with Apple" / "Pair with a code instead", "Connecting your assistants…", "Waiting for approval on your
// other devices" and "No assistant yet"; the approval card; the switcher's rows for assistants on the account
// not on this device; and the sign-in past the relay's monthly limit.
import AuthenticationServices
import LocalMuseCore
import SwiftUI

/// Apple's own Sign in with Apple button, asking for the email only with this device's JOIN_NONCE.
public struct AppleSignInButton: View {
    var account: KrewBotAccount
    var label: SignInWithAppleButton.Label = .signIn
    /// After the accounts service took the sign-in.
    let onDone: () async -> Void
    @State private var busy = false
    @State private var error: String?
    @Environment(\.colorScheme) private var scheme

    public init(account: KrewBotAccount? = nil, label: SignInWithAppleButton.Label = .signIn, onDone: @escaping () async -> Void) {
        self.account = account ?? .shared
        self.label = label
        self.onDone = onDone
    }

    public var body: some View {
        VStack(spacing: 8) {
            #if os(macOS)
            // A Developer ID app can't show Apple's sheet; Apple's sign-in page, in a system web sheet.
            Button {
                busy = true
                error = nil
                Task {
                    defer { busy = false }
                    do {
                        try await account.signIn()
                        await onDone()
                    } catch let e as AccountError where e == .cancelled {} catch { self.error = error.localizedDescription }
                }
            } label: {
                Label("Sign in with Apple", systemImage: "apple.logo").font(.system(size: 15, weight: .semibold)).frame(maxWidth: .infinity)
            }
            .buttonStyle(.borderedProminent)
            .tint(scheme == .dark ? .white : .black)
            .foregroundStyle(scheme == .dark ? .black : .white)
            .controlSize(.large)
            .frame(maxWidth: 320, minHeight: 44, maxHeight: 50)
            .disabled(busy)
            .accessibilityIdentifier("account.signInWithApple")
            #else
            SignInWithAppleButton(label) { request in
                request.requestedScopes = [.email]
                request.nonce = try? account.joinNonce()
            } onCompletion: { result in
                switch result {
                case .success(let authorization):
                    busy = true
                    error = nil
                    Task {
                        defer { busy = false }
                        do {
                            try await account.complete(AppleIDSheet.credential(authorization))
                            await onDone()
                        } catch { self.error = error.localizedDescription }
                    }
                case .failure(let e):
                    let mapped = AppleIDSheet.mapped(e)
                    if mapped != .cancelled { error = mapped.localizedDescription }
                }
            }
            .signInWithAppleButtonStyle(scheme == .dark ? .white : .black)
            .frame(maxWidth: 320, minHeight: 44, maxHeight: 50)
            .disabled(busy)
            .accessibilityIdentifier("account.signInWithApple")
            #endif
            if busy { ProgressView().controlSize(.small) }
            if let error { ErrorLine(error) }
        }
    }
}

/// The first run of a published app. On the iPhone, two choices first (2026-11-29): "Use it with your Mac"
/// (then "Sign in with Apple", with "Pair with a code instead" below) or "Get a private, secure server" (KrewBot Cloud);
/// on the Mac, the sign-in at once. Signed in, what the account is doing: connecting, waiting for approval, or nothing on it yet.
public struct AccountWelcome: View {
    var account: KrewBotAccount = .shared
    var join: AccountJoin = .shared
    /// Today's pairing screen.
    let onPair: () -> Void
    /// Signed in: what this device does next (the default: join every assistant on the account).
    var onSignedIn: (() async -> Void)?
    /// "Already have an account? Sign in" tapped: Sign in with Apple, or pair.
    @State private var usingMac = false

    public init(onPair: @escaping () -> Void, onSignedIn: (() async -> Void)? = nil) {
        self.onPair = onPair
        self.onSignedIn = onSignedIn
    }

    public var body: some View {
        VStack(spacing: 16) {
            MuseAvatar(size: 72, mood: join.connecting ? .thinking : .happy)
            if !account.signedIn {
                Text("Say hi to your assistant").font(.system(.title, design: .rounded, weight: .bold)).multilineTextAlignment(.center)
                if account.stoppedUsing {
                    // Once, after Apple's Stop Using.
                    Text("You turned off Sign in with Apple for KrewBot in your Apple ID settings, so this device left your assistants. Sign in again to continue.")
                        .font(.callout).multilineTextAlignment(.center).accessibilityIdentifier("account.stoppedUsing")
                }
                #if os(iOS)
                if usingMac {
                    macSignIn
                    Button("Back") { usingMac = false }.buttonStyle(.plain).foregroundStyle(.secondary).frame(minHeight: 44)
                } else {
                    // Two ways to have an assistant (2026-11-29): on your own Mac, free; or a private server we run
                    // for you (KrewBot Cloud). A private server already on the account (bought on another
                    // iPhone): signing in finds it.
                    // Your Mac first, then the private server with its price (the owner's order, 2026-11-30); its small
                    // print is the screen's last line (PrivateServerTerms).
                    // A Mac's assistant isn't on an account: this iPhone pairs with the code the Mac shows.
                    WelcomeChoice(symbol: "laptopcomputer", title: "Use it with your Mac",
                                  detail: "Free. KrewBot runs on your Mac: pair with the code it shows.", id: "welcome.mac") {
                        onPair()
                    }
                    PrivateServerCard()
                    Button("Already have an account? Sign in") { usingMac = true }
                        .buttonStyle(.plain).font(.footnote).foregroundStyle(MuseTheme.accent).frame(minHeight: 44)
                        .accessibilityIdentifier("welcome.signIn")
                    PrivateServerTerms().padding(.top, 8)
                    // Signed out, a tester's account may still be there (Reset KrewBot, 2026-12-02).
                    ResetThisDeviceButton()
                }
                #else
                macSignIn
                #endif
            } else if account.waitingForApproval || (!account.approved && account.askRefusal != nil) {
                if account.waitingForApproval {
                    ProgressView()
                    Text("Waiting for approval on your other devices").font(MuseTheme.headline).multilineTextAlignment(.center)
                    if let names = otherDevices { Text(names).font(.callout).foregroundStyle(.secondary).multilineTextAlignment(.center) }
                } else if let refusal = account.askRefusalText {
                    // Denied, or an hour unanswered: why, and the ways on.
                    Text(refusal).font(MuseTheme.headline).multilineTextAlignment(.center)
                        .accessibilityIdentifier("account.askRefused")
                }
                Button(account.waitingForApproval ? "Check again" : "Ask again") { Task { await join.askAgain() } }
                    .buttonStyle(MuseSecondaryButtonStyle())
                    .accessibilityIdentifier("account.askAgain")
                pairButton("Pair with a code")
                AccountSignOutButton(account: account)
            } else if join.connecting {
                ProgressView()
                Text("Connecting your assistants…").font(MuseTheme.headline)
                AccountJoinRows(join: join)
            } else if !join.rows.isEmpty {
                AccountJoinRows(join: join)
                #if os(iOS)
                if join.rows.contains(where: { $0.state == .paused }) {
                    // Paused (its subscription ended): the paused banner's Resubscribe, and Restore purchases.
                    Button("Resubscribe") { CloudSetupFlow.shared.choose() }
                        .buttonStyle(MusePrimaryButtonStyle())
                        .accessibilityIdentifier("paused.resubscribe")
                    PrivateServerTerms()
                }
                #endif
                pairButton("Pair with a code")
            } else {
                NoAssistantYet(onPair: onPair)
            }
        }
        .padding(24)
        .frame(maxWidth: 460)
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(MuseTheme.softGlow.opacity(0.5).ignoresSafeArea())
        .museAppearance()
        .onDisappear { account.dismissStoppedUsing() }
        // A row waking or not starting is joined again every 30 s while this shows (again each time one gets stuck).
        .task(id: join.stuck) { await join.rejoinWhileStuck() }
    }

    /// Sign in with Apple for the account's private server (only hosted assistants are on an account), or pair
    /// with a code (a Mac's assistant, or one shared with you).
    @ViewBuilder private var macSignIn: some View {
        AppleSignInButton(account: account) {
            if let onSignedIn { await onSignedIn() } else { await join.joinAll() }
        }
        Text("Sign in with the Apple ID you use for KrewBot, and your private server appears here. For an assistant on a Mac, pair with the code it shows.")
            .font(.footnote).foregroundStyle(.secondary).multilineTextAlignment(.center).frame(maxWidth: 320)
        pairButton("Pair with a code instead")
    }

    /// "Your iPad Pro and Mac": the account's other devices, where the approval is asked.
    private var otherDevices: String? {
        let names = account.otherDeviceNames
        return names.isEmpty ? nil : "On \(joinedNames(names))."
    }

    private func pairButton(_ title: String) -> some View {
        Button(title, action: onPair).buttonStyle(.plain).foregroundStyle(MuseTheme.accent).frame(minHeight: 44)
            .accessibilityIdentifier("account.pairInstead")
    }
}

/// Signed in with nothing on the account (only a private server is ever on it); "Get a private,
/// secure server" on the iPhone (KrewBot Cloud, 2026-11-28; was Coming soon); today's pairing. It keeps watching the account and joins one once added.
struct NoAssistantYet: View {
    var account: KrewBotAccount = .shared
    var join: AccountJoin = .shared
    let onPair: () -> Void
    /// The Mac's private server page is open.
    @State private var buying = false

    var body: some View {
        VStack(spacing: 14) {
            Text("No assistant yet").font(.system(.title2, design: .rounded, weight: .bold)).accessibilityIdentifier("account.noAssistant")
            Text("Your private server appears here once it's on your account. For an assistant on a Mac, pair with the code it shows.")
                .font(.callout).foregroundStyle(.secondary).multilineTextAlignment(.center)
            #if os(iOS)
            // KrewBot Cloud (2026-11-28): bought in the app, the assistant goes on this account and joins here.
            PrivateServerCard()
            PrivateServerTerms()
            #else
            // The Mac sells it with Stripe: the same page as the rail's + (Get a private server), in a sheet.
            Button { buying = true } label: { Text("Get a private server").frame(maxWidth: .infinity) }
                .buttonStyle(MusePrimaryButtonStyle())
                .accessibilityIdentifier("account.getPrivateServer")
                .sheet(isPresented: $buying) { PrivateServerSheet { buying = false } }
            Text(MacCheckout.price).font(.footnote).foregroundStyle(.secondary)
            #endif
            Button(action: onPair) { Text("Pair with a code").frame(maxWidth: .infinity) }
                .buttonStyle(MuseSecondaryButtonStyle())
                .accessibilityIdentifier("account.pairInstead")
            AccountSignOutButton(account: account)
            // No Settings here: a tester whose only approved device is gone can still start over (2026-12-01).
            ResetThisDeviceButton()
        }
        .task {
            while !Task.isCancelled, account.signedIn {
                try? await Task.sleep(for: .seconds(15))
                try? await account.refresh()
                await join.joinAll()
            }
        }
    }
}

/// Sign out, asked first (as in Settings → Account): the way off a first-run screen, which has no Settings.
struct AccountSignOutButton: View {
    var account: KrewBotAccount = .shared
    @State private var confirm = false
    @State private var error: String?

    var body: some View {
        Button("Sign out") { confirm = true }
            .buttonStyle(.plain).foregroundStyle(.secondary).frame(minHeight: 44)
            .accessibilityIdentifier("account.signOut")
            .confirmationDialog("Sign out of KrewBot?", isPresented: $confirm, titleVisibility: .visible) {
                Button("Sign out", role: .destructive) {
                    error = nil
                    Task { do { try await account.signOut() } catch { self.error = error.localizedDescription } }
                }
            }
        if let error { ErrorLine(error) }
    }
}

extension EnvironmentValues {
    /// The Mac's own first run (set by the Mac app): use the hosted assistant with this aid, bought on the private
    /// server page, instead of this Mac's unfinished one (false: it couldn't be joined). Nil elsewhere.
    @Entry public var museUseHosted: ((String) async -> Bool)?
    /// Wipes this iPhone back to a fresh install: set by the iPhone app in a TestFlight build only (nil on the Mac,
    /// whose reset would cost its monthly relay identity, and in the App Store's build).
    @Entry public var museResetThisDevice: (() async -> Void)?
}

/// "Reset KrewBot" (2026-12-01, self-serve 2026-12-02): testers start each run as a brand-new customer. It deletes
/// the KrewBot account (KrewBotAccount.deleteForReset: one Apple sheet, signing in first if needed), then wipes this
/// iPhone (`museResetThisDevice`). The cloud refused (`subscription_active`): nothing is wiped. Not reached: this
/// iPhone alone may be wiped. The sheet closed: nothing happens. In Settings → Advanced → Developer options, under "No assistant yet" and on the
/// first screen, which have no Settings.
struct ResetThisDeviceButton: View {
    var account: KrewBotAccount = .shared
    @Environment(\.museResetThisDevice) private var wipe
    @State private var confirm = false
    @State private var word = ""
    @State private var offline = false
    @State private var resetting = false
    @State private var error: String?

    var body: some View {
        if let wipe {
            VStack(spacing: 6) {
                Button("Reset KrewBot…", systemImage: "arrow.counterclockwise") { confirm = true }
                    .buttonStyle(MuseSecondaryButtonStyle(tint: MuseTheme.danger))
                    .disabled(resetting)
                    .accessibilityIdentifier("reset.thisDevice")
                if resetting { ProgressView().controlSize(.small) }
                if let error { ErrorLine(error) }
            }
            // A typed confirmation, as Erase everything (beta testers see it, 2026-12-02).
            .alert("Reset KrewBot?", isPresented: $confirm) {
                TextField("Type RESET", text: $word)
                    .autocorrectionDisabled()
                    .accessibilityIdentifier("reset.thisDevice.word")
                Button("Reset KrewBot", role: .destructive) { reset(wipe) }
                    .disabled(word.trimmingCharacters(in: .whitespaces).uppercased() != "RESET")
                Button("Cancel", role: .cancel) { word = "" }
            } message: {
                Text("Deletes your KrewBot account and your private server, with its chats and memory, and resets this iPhone as a new install. Your TestFlight subscription is kept: it comes back after you sign in again.")
            }
            .alert("Couldn't reach KrewBot", isPresented: $offline) {
                Button("Wipe this iPhone only", role: .destructive) { run(wipe) }
                Button("Cancel", role: .cancel) {}
            } message: {
                Text("Your KrewBot account wasn't deleted. You can still reset this iPhone alone.")
            }
        }
    }

    private func reset(_ wipe: @escaping () async -> Void) {
        word = ""
        error = nil
        resetting = true
        Task {
            defer { resetting = false }
            do {
                // UI tests have no Apple sheet: the wipe alone (the account stands in, UITestServer).
                if !UITestServer.isOnboarding { try await account.deleteForReset() }
                await wipe()
            } catch AccountError.cancelled {} catch AccountError.unreachable { offline = true } catch { self.error = error.localizedDescription }
        }
    }

    private func run(_ wipe: @escaping () async -> Void) {
        resetting = true
        Task {
            await wipe()
            resetting = false
        }
    }
}

/// The assistants on the account that aren't on this device yet, with why: a tap adds one (one Face ID
/// when the sign-in is stale).
public struct AccountJoinRows: View {
    var join: AccountJoin = .shared
    @State private var error: String?
    @Environment(\.museNavigate) private var navigate
    /// The Mac's private server page, over a screen with no navigation (the first run).
    @State private var resubscribing = false

    public init(join: AccountJoin? = nil) { self.join = join ?? .shared }

    public var body: some View {
        ForEach(join.rows, id: \.assistant.aid) { row in
            let text = AccountJoin.text(row.state, name: row.assistant.displayName) ?? ""
            Button {
                error = nil
                if row.state == .paused { return resubscribe() }
                Task {
                    do { try await join.add(row.assistant.aid) } catch let e as AccountError where e == .cancelled {} catch {
                        self.error = error.localizedDescription
                    }
                }
            } label: {
                HStack(spacing: 10) {
                    Image(systemName: row.state == .needsApple ? "plus.circle.fill" : row.state == .paused ? "pause.circle" : "clock")
                        .foregroundStyle(MuseTheme.accent)
                    VStack(alignment: .leading, spacing: 2) {
                        if row.state != .needsApple { Text(row.assistant.displayName).font(MuseTheme.headline) }
                        Text(text).font(row.state == .needsApple ? MuseTheme.headline : .caption)
                            .foregroundStyle(row.state == .needsApple ? MuseTheme.ink : .secondary)
                            .multilineTextAlignment(.leading)
                    }
                    Spacer(minLength: 0)
                }
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .disabled(join.busy || row.state == .approval || { if case .full = row.state { true } else { false } }())
            .accessibilityIdentifier("account.join.\(row.assistant.aid)")
        }
        // A refused ask for approval (denied, unanswered for an hour): why; the row's tap asks again.
        if let refusal = join.account.askRefusalText, join.rows.contains(where: { $0.state == .needsApple }) { ErrorLine(refusal) }
        if let error { ErrorLine(error) }
        #if os(macOS)
        Color.clear.frame(height: 0).sheet(isPresented: $resubscribing) { PrivateServerSheet { resubscribing = false } }
        #endif
    }

    /// As the paused banner's Resubscribe: the iPhone's plan screen; the Mac's private server page (in a sheet on the
    /// first run, which has no navigation).
    private func resubscribe() {
        #if os(iOS)
        CloudSetupFlow.shared.choose()
        #else
        if let navigate { navigate(.privateServer) } else { resubscribing = true }
        #endif
    }
}

/// The card on an approved device: "{iPad Pro} signed in with your Apple ID and wants to join Ada and Bo.
/// Allow?". With automatic join on, a device that joined by itself instead, with Remove, until dismissed.
public struct AccountApprovalCards: View {
    var account: KrewBotAccount = .shared
    @State private var busy: String?
    @State private var error: String?
    @AppStorage("KrewBot.account.seenDevices") private var seen = ""

    public init() {}

    private var assistantNames: String { joinedNames((account.status?.assistants ?? []).map(\.displayName)) }

    /// Devices that joined by themselves (never approved, automatic join on), not yet dismissed here.
    private var joinedByThemselves: [AccountStatus.Device] {
        guard account.status?.autoJoin == true else { return [] }
        let dismissed = Set(seen.split(separator: ",").map(String.init))
        return (account.status?.devices ?? []).filter { $0.approvedAt == nil && $0.did != account.did && !dismissed.contains($0.did) }
    }

    public var body: some View {
        if account.approved {
            ForEach(account.status?.approvals ?? []) { a in
                card("\(a.name) signed in with your Apple ID and wants to join \(assistantNames). Allow?") {
                    Button("Allow") { run(a.id) { try await account.answer(a, allow: true) } }.buttonStyle(MusePrimaryButtonStyle())
                    Button("Deny") { run(a.id) { try await account.answer(a, allow: false) } }.buttonStyle(MuseSecondaryButtonStyle())
                }
                .accessibilityIdentifier("account.approval")
            }
        }
        ForEach(joinedByThemselves, id: \.did) { d in
            let n = account.status?.assistants.count ?? 0
            card("\(d.name) signed in to your KrewBot account and joined \(n) \(n == 1 ? "assistant" : "assistants").") {
                Button("Remove", role: .destructive) { run(d.did) { try await account.removeDevice(did: d.did) } }
                    .buttonStyle(MuseSecondaryButtonStyle())
                Button("Dismiss") { seen = (seen.isEmpty ? "" : seen + ",") + d.did }.buttonStyle(MuseSecondaryButtonStyle())
            }
        }
        if let error { ErrorLine(error) }
    }

    private func card<Buttons: View>(_ text: String, @ViewBuilder buttons: () -> Buttons) -> some View {
        VStack(alignment: .leading, spacing: 10) {
            Label(text, systemImage: "person.badge.key").font(.callout).fixedSize(horizontal: false, vertical: true)
            HStack(spacing: 10) {
                buttons()
                if busy != nil { ProgressView().controlSize(.small) }
            }
            .disabled(busy != nil)
        }
        .museCard(padding: 14)
    }

    private func run(_ id: String, _ work: @escaping () async throws -> Void) {
        busy = id
        error = nil
        Task {
            defer { busy = nil }
            do { try await work() } catch { self.error = error.localizedDescription }
        }
    }
}

// MARK: - past the relay's monthly limit

/// Past the relay's monthly limit for new devices (design §4): this device signs in with Apple (or uses
/// the account it's signed in to) and is attested with the account's voucher.
public struct AwayFromHomeStep: View {
    let relayURL: URL
    var client: RelayClient?
    var account: KrewBotAccount = .shared
    var onDone: () -> Void
    var onCancel: () -> Void
    @State private var busy = false
    @State private var error: String?

    public init(relayURL: URL, client: RelayClient? = nil, onDone: @escaping () -> Void, onCancel: @escaping () -> Void) {
        self.relayURL = relayURL
        self.client = client
        self.onDone = onDone
        self.onCancel = onCancel
    }

    public var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            Label("Sign in with Apple", systemImage: "person.crop.circle").font(MuseTheme.headline)
            Text(AttestError.signInToUseAway).font(.callout).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
            if account.signedIn {
                HStack(spacing: 8) {
                    Button("Continue") { voucher() }.buttonStyle(MusePrimaryButtonStyle()).disabled(busy)
                        .accessibilityIdentifier("attest.useAccount")
                    if busy { ProgressView().controlSize(.small) }
                }
            } else {
                AppleSignInButton(account: account) { await useAccount() }
            }
            if let error { ErrorLine(error) }
            Button("Cancel", action: onCancel).buttonStyle(.plain).font(.caption).foregroundStyle(.secondary)
        }
        .frame(maxWidth: 520, alignment: .leading)
        .padding()
    }

    private func voucher() {
        busy = true
        Task {
            defer { busy = false }
            await useAccount()
        }
    }

    /// The account's voucher for this device, and the attestation with it.
    private func useAccount() async {
        error = nil
        do {
            guard let client = client ?? (try? RelayClient(identity: DeviceIdentity.load())) else { throw AttestError.appleUnavailable }
            let v = try await account.voucher(did: client.identity.did)
            try await client.attest(relayURL: relayURL, voucher: ["gateway": .string(v)])
            onDone()
        } catch {
            self.error = error.localizedDescription
        }
    }
}

/// Settings → Devices, this device past the relay's monthly limit: "Away from home: sign in with Apple" and the button.
public struct AwayFromHomeRow: View {
    let session: Session

    public init(session: Session) { self.session = session }

    public var body: some View {
        HStack(spacing: 8) {
            Label("Away from home: sign in with Apple", systemImage: "person.crop.circle.badge.exclamationmark")
                .font(.caption).foregroundStyle(.secondary)
            AwayFromHomeButton(session: session, identifier: "devices.signIn").font(.caption)
        }
    }
}

/// "Sign in with Apple": opens the step for this device (Devices, the connection banner, the loading screen). Nothing
/// when the relay isn't waiting for it.
public struct AwayFromHomeButton: View {
    let session: Session
    var identifier = "attest.signIn"
    @State private var open = false

    public init(session: Session, identifier: String = "attest.signIn") {
        self.session = session
        self.identifier = identifier
    }

    public var body: some View {
        if session.relayNeedsSignIn != nil {
            Button("Sign in with Apple") { open = true }
                .accessibilityIdentifier(identifier)
                .sheet(isPresented: $open) { AwayFromHomeSheet(session: session) { open = false } }
        }
    }
}

struct AwayFromHomeSheet: View {
    let session: Session
    let close: () -> Void

    var body: some View {
        if let relay = session.relayNeedsSignIn {
            AwayFromHomeStep(relayURL: relay, client: session.relayClient, onDone: {
                close()
                session.deviceConfirmed()
            }, onCancel: close)
        }
    }
}

/// Just paired at home and the relay said this device is past its monthly limit (item 9): the step opens by itself,
/// once, not over the app lock.
struct SignInStepPrompt: View {
    let session: Session

    var body: some View {
        Color.clear.frame(height: 0)
            .sheet(isPresented: Binding(
                get: { session.signInStepWanted && session.relayNeedsSignIn != nil && session.info?.passcode?.set != true },
                set: { if !$0 { session.signInStepWanted = false } }
            )) {
                AwayFromHomeSheet(session: session) { session.signInStepWanted = false }
            }
    }
}
