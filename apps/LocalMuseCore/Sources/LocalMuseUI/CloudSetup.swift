// A private server from the iPhone (2026-11-28): someone with no Mac gets an assistant hosted for them. Tapping
// "Get a private, secure server" signs in with Apple first when not signed in (the hosted assistant lives on the
// KrewBot account: no invites), then opens Apple's purchase sheet at once (it shows the free week, the price
// and the renewal); nothing else is asked. Apple's signed transaction goes to the cloud (v1/account/cloud/create),
// which puts a hosted assistant on the account; this device then joins it like any assistant on the account
// (AccountJoin), and so does a Mac that signs in with the same Apple ID later. The cloud knows the subscription by
// its original transaction, so a restore on a new iPhone finds the same assistant.
// Already subscribed on this Apple Account (a new iPhone, a reinstall): no second purchase, that one is used.
// An account that already has a hosted assistant (bought, or made by an admin) never gets one from signing in,
// Restore purchases or the welcome card: the app opens the one it has, and a subscription on the Apple ID is left
// unused. Settings → Account's "Get another private server" says there can be only one for now. The Apple ID's
// subscription is still reported to the cloud (cloud/create `record`, which places nothing), so a resubscription or a
// purchase made elsewhere is recorded with its notices (a cancel) and the account page shows it as it is.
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
    /// Whether the account has a hosted assistant already (its status read now), one whose subscription hasn't
    /// ended (an ended one is brought back by subscribing again). Throws when the status can't be read.
    func hasHostedAssistant() async throws -> Bool
    /// Opens the account's hosted assistant here (joins it, then it comes to the front).
    func openHosted() async
    /// Reports the Apple ID's subscription for the account: the cloud records it and places nothing.
    func record(signedTransaction: String) async
    /// This device holds its approval chain: the cloud places a server for it. (Automatic join isn't enough: a device
    /// another one removed still waits for an Allow, and would be charged, then refused.)
    var approved: Bool { get }
    /// Asks the account's approved devices to approve this one and waits for the answer (KrewBotAccount's).
    func askForApproval() async throws
    /// Whether there's room for a new server, asked before Apple's sheet.
    func room(_ ask: ServerRoom.Ask, tier: CloudTier, sandbox: Bool) async throws -> ServerRoom
    /// Paid, and the cloud is still trying to make the server (the status as last read).
    var serverLate: Bool { get }
    /// Where the mail about room goes.
    var email: String? { get }
}

public extension CloudSetupBackend {
    var approved: Bool { true }
    func askForApproval() async throws {}
    func room(_ ask: ServerRoom.Ask, tier: CloudTier, sandbox: Bool) async throws -> ServerRoom { ServerRoom(room: true) }
    var serverLate: Bool { false }
    var email: String? { nil }
}

extension KrewBotAccount: CloudSetupBackend {
    public func hasHostedAssistant() async throws -> Bool {
        try await refresh()
        guard let s = status else { throw AccountError.unreachable }
        return s.hasRunningHostedAssistant
    }

    public func room(_ ask: ServerRoom.Ask, tier: CloudTier, sandbox: Bool) async throws -> ServerRoom {
        try await serverRoom(ask, store: .appstore, tier: tier, sandbox: sandbox)
    }

    public var serverLate: Bool { status?.serverLate != nil }
    public var email: String? { status?.email }

    public func openHosted() async { await AccountJoin.shared.joinAll() }

    public func record(signedTransaction: String) async { await recordSubscription(signedTransaction: signedTransaction) }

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
/// also after a relaunch. A purchase made here that has no server yet (its creation failed, the app closed meanwhile,
/// or StoreKit handed it over after its sheet said cancelled) is made too, also at the next launch: paid is never left
/// without a server (2026-12-01, a tester who cancelled once and then bought). Nothing else creates a server: a
/// renewal, a restore elsewhere or opening Settings never brings back an assistant the person removed.
@MainActor
@Observable
public final class CloudSetupFlow {
    public enum Phase: Equatable {
        case idle, signingIn, buying, creating, waitingForApproval
        /// This device waits for an approved one to allow it, before anything is bought.
        case approvingDevice
        /// No room for a new server now, nothing bought. `listed`: they'll be told by email.
        case full(listed: Bool)
        /// Paid, and the server can't be made yet: tried again until it's there.
        case serverLate
        case failed(String)
    }

    public static let shared = CloudSetupFlow(
        backend: UITestServer.cloudStandIn() ?? KrewBotAccount.shared,
        store: UITestServer.storeStandIn() ?? CloudSubscription.shared,
        defaults: UITestServer.isOnboarding ? nil : .standard)

    /// Apple's standard EULA (the app uses no custom license) and KrewBot's privacy policy.
    public static let termsURL = URL(string: "https://www.apple.com/legal/internet-services/itunes/dev/stdeula/")!
    public static let privacyURL = URL(string: "https://krewbot.com/privacy")!
    /// What sharing conversations includes, and what masking can miss.
    public static let sharingURL = URL(string: "https://krewbot.com/privacy#sharing")!

    public private(set) var phase: Phase = .idle
    /// What "Get another private server" answered (Settings → Account shows it), nil when nothing to say.
    public var notice: String?
    public static let onlyOne = "At the moment you can only have one hosted server."
    /// The setup screen is showing (the app presents CloudSetupView over everything while it is).
    public var presented = false
    /// The plan to buy, chosen on the plan screen the setup opens on (Base preselected).
    public var tier: CloudTier = .base
    /// The plan screen is up, nothing started yet (`choose`).
    public private(set) var choosing = false
    /// The place held for someone who was told there's room: said above the plans.
    public private(set) var heldUntil: Date?
    /// "Notify me" or "Stop notifying me" didn't go through.
    public private(set) var listError: String?
    /// How often a late server is asked for again while the app is open.
    @ObservationIgnored var lateEvery: Duration = .seconds(30)
    @ObservationIgnored private var late: Task<Void, Never>?
    /// The cloud holds a place for a purchase not made yet: given up when the setup is closed.
    @ObservationIgnored private var holding = false
    /// A UI test's assistant, paired straight away (the app's PhoneModel.paired).
    public var onPaired: (ServerCredentials) -> Void = { _ in }

    let backend: CloudSetupBackend
    let store: CloudStore
    private let defaults: UserDefaults?
    private var work: Task<Void, Never>?
    /// An approval came while something else was under way: looked at once that's done.
    private var approvalWhileBusy = false
    /// Apple's purchase sheet was opened in this run and no server came of it yet: a transaction StoreKit hands over
    /// on its own (Transaction.updates: the sheet said cancelled or was interrupted, yet the purchase went through) is
    /// this purchase, and gets its server.
    private var sheetOpened = false
    private static let awaitingKey = "krewbot.cloud.awaitingApproval"
    /// Bought here, and no server made from it yet (cloud/create failed, or the app was closed meanwhile): it's made
    /// at the next launch or sign-in (resume), so a paid purchase is never left without its server.
    private static let boughtKey = "krewbot.cloud.boughtNoServer"

    init(backend: CloudSetupBackend, store: CloudStore, defaults: UserDefaults?) {
        self.backend = backend
        self.store = store
        self.defaults = defaults
        if defaults?.bool(forKey: Self.awaitingKey) == true { phase = .waitingForApproval }
    }

    /// Something is under way (signing in, buying, creating).
    public var busy: Bool { work != nil }

    /// "Get a private, secure server": the plan screen over the screen, Base preselected; or, when the setup is
    /// under way, waiting for approval or stopped on an error, that.
    public func choose() {
        presented = true
        if phase == .idle && !busy {
            tier = .base
            choosing = true
            heldUntil = nil
            if backend.signedIn, backend.approved { Task { await lookForRoom() } }
        }
    }

    /// The plan screen, signed in: when we're full that's said instead of the plans. Not answered: the plans; it's asked
    /// again before Apple's sheet.
    private func lookForRoom() async {
        let sandbox = await store.sandbox()
        guard let r = try? await backend.room(.hold, tier: tier, sandbox: sandbox) else { return }
        // Bought or closed meanwhile: that has asked, or given it up, itself.
        guard choosing, phase == .idle, !busy else {
            if !busy, r.until != nil { giveUp() }
            return
        }
        took(r)
    }

    private func took(_ r: ServerRoom) {
        holding = r.room && r.until != nil
        heldUntil = r.room && r.listed ? r.until : nil
        if !r.room {
            choosing = false
            phase = .full(listed: r.listed)
        }
    }

    /// Closed without buying: the place goes to someone else (one promised by email stays theirs).
    private func giveUp() {
        holding = false
        Task { _ = try? await backend.room(.giveUp, tier: tier, sandbox: false) }
    }

    /// "Notify me", and "Stop notifying me".
    public func tellMe(_ on: Bool) {
        run {
            self.listError = nil
            do {
                let r = try await self.backend.room(.tellMe(on), tier: self.tier, sandbox: await self.store.sandbox())
                guard case .full = self.phase else { return }
                if r.room {
                    // Room came meanwhile: the plans.
                    self.phase = .idle
                    self.choosing = self.presented
                }
                self.took(r)
            } catch {
                self.listError = error.localizedDescription
            }
        }
    }

    /// The plan screen's button: the setup started with `tier` (signing in, Apple's purchase sheet); or, when it's
    /// under way, waiting for approval or stopped on an error, showing that.
    public func open(tier: CloudTier? = nil) {
        if let tier { self.tier = tier }
        choosing = false
        presented = true
        if phase == .idle { subscribe() }
    }

    /// Back: the screen goes; what's under way carries on (the first screen shows how it's going). From an error,
    /// it's left.
    public func close() {
        presented = false
        choosing = false
        listError = nil
        if !busy, isFailed { phase = .idle }
        // Asked again when it's opened again.
        if !busy, case .full = phase { phase = .idle }
        if !busy, phase == .idle, holding { giveUp() }
    }

    /// The offer's button (and Try again): signed in, then this Apple Account's subscription if it has
    /// one, otherwise Apple's purchase sheet.
    public func subscribe() { run { await self.begin() } }

    /// Check again, waiting for a purchase's approval (Ask to Buy): the App Store's subscription read again, and an
    /// approved one gets its server; never the purchase sheet again.
    public func checkAgain() { run { await self.store.start() } then: { self.resume() } }

    /// The cloud refused this device (`not_approved`): it asks for approval, then carries on.
    public var needsDeviceApproval: Bool { phase == .failed(AccountError.refused("not_approved").localizedDescription) }

    /// "Ask for approval" after `not_approved`: the ask, then the setup again (the subscription bought is used).
    public func askForApproval() {
        run {
            self.phase = .approvingDevice
            do { try await self.backend.askForApproval() } catch {
                self.phase = .failed(error.localizedDescription)
                return
            }
            await self.begin()
        }
    }

    /// Subscribed on this Apple Account for this account (or none), with no server running for it (Ask to Buy approved
    /// after Stop waiting, a purchase whose server wasn't made): the card offers to set it up, not the price.
    public var subscribedNoServer: Bool { backend.signedIn && store.signedEntitlement != nil && mine(store.entitlementAccount) }

    /// Restore purchases (the card's link, or after an error): the setup over the screen, with this Apple Account's
    /// subscription.
    public func restore() {
        presented = true
        run { await self.restorePurchases() }
    }

    /// Settings → Account's "Get another private server": one hosted server per account for now, so with one
    /// it says so and starts no purchase; with none (or only one whose subscription ended), the usual setup.
    public func getAnother() {
        var none = false
        run {
            do {
                if try await self.backend.hasHostedAssistant() {
                    self.notice = Self.onlyOne
                    return
                }
            } catch {
                self.notice = error.localizedDescription
                return
            }
            none = true
        } then: {
            // The plan screen first, as at any purchase (once the check is over: nothing is under way then).
            if none { self.choose() }
        }
    }

    /// Waiting for an approval that won't come (declined, or given up): forgotten, back where it was opened.
    public func stopWaiting() {
        guard !busy else { return }
        awaitingApproval = false
        sheetOpened = false
        phase = .idle
        presented = false
    }

    /// Signed out: nothing waits for an account that's gone. (A purchase bought here keeps its mark: it's that
    /// account's, `mine`, and is made when it signs in again.)
    public func signedOut() {
        late?.cancel()
        guard !busy else { return }
        awaitingApproval = false
        sheetOpened = false
        holding = false
        phase = .idle
        presented = false
    }

    /// A purchase approved later (CloudSubscription.onApproved): its server, if this device was waiting for it (Ask
    /// to Buy, or a purchase sheet opened here that hasn't given a server yet) and it's this account's (or no
    /// account's). Any other (a renewal, a resubscription, one made elsewhere) is only reported.
    public func approved(signedTransaction: String, account: UUID?) {
        guard backend.signedIn, mine(account) else { return }
        guard awaitingApproval || sheetOpened || boughtNoServer else { return report(signedTransaction) }
        boughtNoServer = true
        if busy { approvalWhileBusy = true; return }
        run { await self.create(signedTransaction, checked: false) }
    }

    /// At launch and after signing in: an approval that came while the app couldn't create (offline, signed out, a
    /// failure), or a purchase made here whose server wasn't made, is finished now; otherwise the Apple ID's
    /// subscription is reported.
    public func resume() {
        guard backend.signedIn, let signed = store.signedEntitlement, mine(store.entitlementAccount) else { return }
        guard !busy, awaitingApproval || boughtNoServer else { return report(signed) }
        run { await self.create(signed, checked: false) }
    }

    /// The cloud records the subscription (and the notices it kept for it) and places nothing; quietly.
    private func report(_ signedTransaction: String) {
        Task { await backend.record(signedTransaction: signedTransaction) }
    }

    private var isFailed: Bool { if case .failed = phase { true } else { false } }

    private var awaitingApproval: Bool {
        get { defaults?.bool(forKey: Self.awaitingKey) == true || phase == .waitingForApproval }
        set { if newValue { defaults?.set(true, forKey: Self.awaitingKey) } else { defaults?.removeObject(forKey: Self.awaitingKey) } }
    }

    /// Kept across launches (`boughtKey`); in memory alone in UI tests (no defaults).
    private var boughtNoServer: Bool {
        get { defaults?.bool(forKey: Self.boughtKey) == true || boughtInMemory }
        set {
            boughtInMemory = newValue
            if newValue { defaults?.set(true, forKey: Self.boughtKey) } else { defaults?.removeObject(forKey: Self.boughtKey) }
        }
    }
    private var boughtInMemory = false

    /// Bought for this account, or for none (an offer code or a promoted purchase carries no account: the cloud gives
    /// it to the first account that sends it).
    private func mine(_ account: UUID?) -> Bool { account == nil || account == backend.purchaseToken }

    /// One thing at a time: asking again while one is under way joins it.
    private func run(_ body: @escaping () async -> Void, then: @escaping () -> Void = {}) {
        guard work == nil else { return }
        work = Task {
            await body()
            self.work = nil
            then()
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

    /// Sign in with Apple first (the purchase is never the sign-in), then Apple's purchase sheet with the
    /// account's `appAccountToken`, unless this Apple Account already has the subscription (a new iPhone, a
    /// reinstall), which is used.
    private func begin(checked: Bool = false) async {
        guard await signedIn() else { return }
        if !checked { guard await noServerYet() else { return } }
        guard await deviceApproved() else { return }
        phase = .buying
        await store.start()
        // Another account's too: the cloud hands it over when this device was given it, else refuses `other_account`.
        if let signed = store.signedEntitlement { return await create(signed) }
        // Bought on the Mac, its server not there yet: nothing to buy again.
        if backend.serverLate { return waitForLate(nil) }
        do {
            let r = try await backend.room(.hold, tier: tier, sandbox: store.sandbox())
            took(r)
            guard r.room else { return }
        } catch {
            phase = .failed(error.localizedDescription)
            return
        }
        sheetOpened = true
        do {
            switch try await store.purchase(tier, account: backend.purchaseToken) {
            case .purchased(let signed):
                holding = false
                boughtNoServer = true
                await create(signed)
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
                    if holding { giveUp() }
                }
            }
        } catch {
            phase = .failed(error.localizedDescription)
        }
    }

    /// Restore purchases: signed in with Apple first, then the transaction goes to cloud/create again.
    private func restorePurchases() async {
        guard await signedIn(), await noServerYet() else { return }
        phase = .buying
        do {
            guard let signed = try await store.restore() else {
                phase = .failed("No KrewBot Cloud subscription was found for this Apple Account.")
                return
            }
            await create(signed)
        } catch {
            phase = .failed(error.localizedDescription)
        }
    }

    /// Signed in to an account that has a hosted assistant: that one is opened, nothing bought or created (a
    /// subscription on this Apple ID is left unused). False then, or when the account can't be read (said).
    private func noServerYet() async -> Bool {
        do {
            guard try await backend.hasHostedAssistant() else { return true }
        } catch {
            phase = .failed(error.localizedDescription)
            return false
        }
        awaitingApproval = false
        boughtNoServer = false
        sheetOpened = false
        phase = .idle
        presented = false
        if let signed = store.signedEntitlement, mine(store.entitlementAccount) { report(signed) }
        await backend.openHosted()
        return false
    }

    /// The cloud places a server only for an approved device: without its chain, this one asks and waits first (with
    /// automatic join on, the cloud approves at once), so nothing is bought that the cloud would refuse. Denied: said
    /// instead of the sheet. Approved after the screen was closed: nothing opens.
    private func deviceApproved() async -> Bool {
        if backend.approved { return true }
        phase = .approvingDevice
        do { try await backend.askForApproval() } catch AccountError.refused("approved") {
            // Approved on the account, its chain not here (its answer pruned): cloud/create decides.
        } catch {
            phase = .failed(error.localizedDescription)
            return false
        }
        guard presented else {
            phase = .idle
            return false
        }
        return true
    }

    /// cloud/create's refusals that sending it again won't change: the purchase isn't made again at each launch. Any
    /// other (not reached, the cloud's 5xx or "try later", unanswered in time, this device not approved yet) is.
    static let finalRefusals: Set<String> = ["not_subscribed", "subscription_expired", "other_account", "one_per_account"]

    /// The cloud took the purchase and couldn't make its server yet, or didn't answer in time.
    private static func isLate(_ error: Error) -> Bool {
        guard let code = (error as? AccountError)?.code else { return false }
        return code == "try_later" || code == "http_202" || code.hasPrefix("http_5")
    }

    /// Paid, no server yet: said, and asked for again while the app is open (the cloud tries by itself too).
    /// `signed`: the App Store purchase; nil: one made on the Mac.
    private func waitForLate(_ signed: String?) {
        phase = .serverLate
        late?.cancel()
        late = Task {
            try? await Task.sleep(for: lateEvery)
            guard !Task.isCancelled, phase == .serverLate else { return }
            guard !busy else { return waitForLate(signed) }
            run {
                guard let there = try? await self.backend.hasHostedAssistant() else { return self.waitForLate(signed) }
                if there { _ = await self.noServerYet() } else if let signed { await self.create(signed, again: true) } else if self.backend.serverLate {
                    self.waitForLate(nil)
                } else {
                    self.phase = .idle
                }
            }
        }
    }

    /// `checked`: the account was just found to have no hosted assistant (else it's looked at first: an approval
    /// that came later, a relaunch). `again`: a late server, asked for quietly.
    private func create(_ signedTransaction: String, checked: Bool = true, again: Bool = false) async {
        if !checked { guard await noServerYet() else { return } }
        if !again { phase = .creating }
        do {
            let ready = try await backend.create(signedTransaction: signedTransaction)
            awaitingApproval = false
            boughtNoServer = false
            sheetOpened = false
            phase = .idle
            presented = false
            if case .paired(let creds) = ready { onPaired(creds) }
        } catch {
            // Refused for good (another account's, ended, one per account): not tried again at each launch. Anything
            // else: made at the next launch (or Try again).
            // other_account for another account's subscription (sent by a tap) leaves this account's purchase marked.
            if let e = error as? AccountError, case .refused(let code) = e, Self.finalRefusals.contains(code),
               code != "other_account" || mine(store.entitlementAccount) {
                boughtNoServer = false
            }
            if Self.isLate(error) || (again && error as? AccountError == .unreachable) { return waitForLate(signedTransaction) }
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
            Group {
                if flow.choosing && flow.phase == .idle {
                    // Base, Plus and Pro side by side, Base preselected; the button buys the one chosen.
                    PlanPicker(store: flow.store, selection: $flow.tier, heldUntil: flow.heldUntil) { flow.open(tier: flow.tier) }
                } else {
                    Form { progress }
                }
            }
            .musePage(width: 560)
            .museAppearance()
            .navigationTitle(flow.choosing ? "Choose your plan" : "Private server")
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
        if case .full(let listed) = flow.phase {
            Section {
                NoRoomView(listed: listed, email: flow.backend.email, busy: flow.busy, error: flow.listError) { flow.tellMe($0) }
                    .frame(maxWidth: .infinity)
                    .padding(.vertical, 20)
                    .listRowBackground(Color.clear)
            }
        } else {
            working
        }
    }

    @ViewBuilder private var working: some View {
        Section {
            VStack(spacing: 14) {
                MuseAvatar(size: 72, mood: stopped ? .happy : .thinking)
                Text(title).font(.headline).multilineTextAlignment(.center).accessibilityIdentifier("cloud.working")
                if flow.phase == .creating {
                    Text("This takes about a minute.")
                        .font(.callout).foregroundStyle(.secondary).multilineTextAlignment(.center)
                }
                if flow.phase == .approvingDevice {
                    Text("Allow this device on one of your devices signed in to KrewBot. The App Store opens once it's allowed.")
                        .font(.callout).foregroundStyle(.secondary).multilineTextAlignment(.center)
                }
                if flow.phase == .serverLate {
                    Text(ServerLateText.detail)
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
                Button("Check again") { flow.checkAgain() }.accessibilityIdentifier("cloud.checkAgain")
                Button("Stop waiting", role: .destructive) { flow.stopWaiting() }.accessibilityIdentifier("cloud.stopWaiting")
            }
        }
        if case .failed(let error) = flow.phase {
            Section { Text(error).foregroundStyle(MuseTheme.danger).accessibilityIdentifier("cloud.error") }
            Section {
                if flow.needsDeviceApproval {
                    Button("Ask for approval") { flow.askForApproval() }
                        .buttonStyle(MusePrimaryButtonStyle())
                        .accessibilityIdentifier("cloud.askApproval")
                } else {
                    Button("Try again") { flow.subscribe() }
                        .buttonStyle(MusePrimaryButtonStyle())
                        .accessibilityIdentifier("cloud.retry")
                }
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
            .onChange(of: managing) { _, open in if !open { SubscriptionLive.shared.sheetClosed() } }
        }
    }

    private var stopped: Bool {
        switch flow.phase {
        case .failed, .waitingForApproval, .full, .idle: true
        default: false
        }
    }

    private var title: String {
        switch flow.phase {
        case .signingIn: "Signing in…"
        case .buying: "Opening the App Store…"
        case .creating: "Creating your private server…"
        case .waitingForApproval: "Waiting for approval"
        case .approvingDevice: "Waiting for approval on your other devices"
        case .serverLate: ServerLateText.title
        case .idle, .full, .failed: "Your private server"
        }
    }
}

/// Paid, and the server isn't there yet (the iPhone's setup, the Mac's page).
enum ServerLateText {
    static let title = "Your payment went through"
    static let detail = "Your server is taking longer than usual. We keep trying, and it appears here by itself. You don't need to pay again."
}

/// No room for a new private server (the iPhone's setup, the Mac's page): instead of the plans.
struct NoRoomView: View {
    static let title = "We're full right now"
    static let listedTitle = "You're on the list"

    let listed: Bool
    let email: String?
    let busy: Bool
    let error: String?
    let tellMe: (Bool) -> Void

    var body: some View {
        VStack(spacing: 14) {
            MuseAvatar(size: 72, mood: .happy)
            Text(listed ? Self.listedTitle : Self.title).font(MuseTheme.title).multilineTextAlignment(.center)
                .accessibilityIdentifier(listed ? "noRoom.listed" : "noRoom.full")
            Text(listed ? "We'll email \(email ?? "you"). People hear in the order they asked."
                 : "All private servers are taken. We're adding more, and can email you when there's one for you.")
                .foregroundStyle(.secondary).multilineTextAlignment(.center)
            if listed {
                Button("Stop notifying me") { tellMe(false) }.buttonStyle(.plain).foregroundStyle(MuseTheme.accent)
                    .accessibilityIdentifier("noRoom.stop")
            } else {
                Button("Notify me") { tellMe(true) }.buttonStyle(MusePrimaryButtonStyle()).controlSize(.large)
                    .accessibilityIdentifier("noRoom.notify")
                Text("KrewBot on your own Mac works as usual.").font(.callout).foregroundStyle(.secondary)
            }
            if let error { Text(error).font(.callout).foregroundStyle(MuseTheme.danger).multilineTextAlignment(.center) }
        }
        .disabled(busy)
    }
}

/// Above the plans, for someone who was told there's room.
struct HeldPlace: View {
    let until: Date

    var body: some View {
        Text("Your place is held until \(until.formatted(.dateTime.weekday(.wide).month(.wide).day().hour().minute())).")
            .font(.callout.weight(.semibold)).multilineTextAlignment(.center)
            .accessibilityIdentifier("noRoom.held")
    }
}

/// "Get a private, secure server" (iPhone): the first run's second choice, and "No assistant yet"'s. Its price line
/// (with the free week, when there is one) is all it says of the terms: Apple's sheet says the rest, and the screen's
/// PrivateServerTerms carries Restore purchases, the Terms of Use and the Privacy Policy (App Review, Guideline 3.1.2;
/// the owner's call of 2026-12-01: no paragraph on the card). A tap opens the plan screen (Base, Plus, Pro; Base
/// preselected), whose button opens Apple's purchase sheet (CloudSetupFlow); with the setup closed, it says how it's going.
public struct PrivateServerCard: View {
    var flow: CloudSetupFlow = .shared

    public init() {}

    public var body: some View {
        // One per account for now: once the account has one running, there's nothing to get (a paused one is
        // resubscribed here).
        if !(toBuy && KrewBotAccount.shared.status?.hasRunningHostedAssistant == true) {
            let subscribed = toBuy && flow.subscribedNoServer
            WelcomeChoice(symbol: "lock.shield", title: subscribed ? "You're subscribed" : "Get a private, secure server",
                          detail: subscribed ? "Set up your private server." : detail, id: "welcome.cloud",
                          note: toBuy && !subscribed ? flow.store.priceText : nil) {
                // Subscribed: the setup with that subscription. Otherwise the plan screen first (Base preselected);
                // under way, what it's doing.
                if subscribed { flow.open() } else { flow.choose() }
            }
            .task { await flow.store.start() }
        }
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
        case .approvingDevice: "Waiting for approval on your other devices."
        case .full(let listed): listed ? NoRoomView.listedTitle : NoRoomView.title
        case .serverLate: ServerLateText.detail
        case .failed: "Setting it up didn't finish. Tap to see why."
        case .idle: "No Mac needed. We run your assistant for you, 24/7."
        }
    }
}

/// The subscription's small print on a screen that sells it (one line, at its foot): Restore purchases (also how a
/// new iPhone gets its server back), the Terms of Use (Apple's standard EULA) and the Privacy Policy.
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
