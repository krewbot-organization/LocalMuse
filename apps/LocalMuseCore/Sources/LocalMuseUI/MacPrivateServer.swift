// "Add an assistant" on the Mac (owner, 2026-12-02): the rail's + opens a card with two ways: connect one you run (the
// pairing card) or get a private server, which is a page of its own (owner, same day, "try it as a page"): Sign in
// with Apple first, then what a private server is, then the purchase. The Mac app is a Developer ID build, so it
// can't use StoreKit: it sells the same subscription through Stripe, whose Checkout opens in a sheet in the app
//. Paid, the cloud places the server and the app nudges it until it's there; the last step's Set it up
// brings it to the front, where its first run asks its name and its AI.
#if os(macOS)
import LocalMuseCore
import SwiftUI

/// The Mac's purchase: Stripe's Checkout in a sheet, then the server, asked for until it's placed. One for
/// the app, so the paused banner's Resubscribe and the page share it.
@MainActor
@Observable
final class MacCheckout {
    static let shared = MacCheckout(backend: UITestServer.checkoutStandIn() ?? .account(.shared))
    /// Base's price, from which the plans start (no tax collected for now; the free week is on the button).
    static let price = "From \(CloudTier.base.price)/month"

    enum Phase: Equatable { 
        case idle, opening, approving, creating, ready(aid: String), failed(String), alreadyHave
        /// No room for a new server now, nothing bought. `listed`: they'll be told by email.
        case full(listed: Bool)
        /// Paid, and the server can't be made yet: the cloud keeps trying, and the page looks for it.
        case late
    }

    /// What it runs on: the account and Stripe's sheet (a stand-in in UI tests).
    struct Backend {
        var link: @MainActor (CloudTier) async throws -> URL
        var sheet: @MainActor (URL) async -> StripeReturn
        /// cloud/checkout/done: the server's aid once it's placed.
        var done: @MainActor (_ session: String) async throws -> String?
        /// The status read again: the hosted assistant a live subscription pays for, once there is one.
        var readStatus: @MainActor () async -> String?
        /// Asks the account's approved devices to approve this Mac, and waits for the answer.
        var ask: @MainActor () async throws -> Void = {}
        /// This Mac holds its approval chain (Checkout is refused `not_approved` without it).
        var approved: @MainActor () -> Bool = { true }
        /// Whether there's room for a new server: asked before the plans are shown (Checkout asks again itself).
        var room: @MainActor (ServerRoom.Ask, CloudTier) async throws -> ServerRoom = { _, _ in ServerRoom(room: true) }
        /// Paid, its server not there yet (the status as last read).
        var serverLate: @MainActor () -> Bool = { false }

        static func account(_ account: KrewBotAccount) -> Backend {
            Backend(link: { try await account.checkoutURL(tier: $0) }, sheet: { await StripeSheet.open($0) }, done: { session in
                let aid = try await account.checkoutDone(session: session)
                if aid != nil { try? await account.refresh() }
                return aid
            }, readStatus: {
                try? await account.refresh()
                return account.status?.hostedAssistants.first { $0.subscription.map { !$0.ended } ?? false }?.aid
            }, ask: { try await account.askForApproval() }, approved: { account.approved }, room: { try await account.serverRoom($0, store: .stripe, tier: $1) },
               serverLate: { account.status?.serverLate != nil })
        }
    }

    private(set) var phase: Phase = .idle
    let backend: Backend
    /// Paid: the cloud nudged this often for `nudgeFor`, then the status read every `statusEvery` until `giveUpAfter`.
    @ObservationIgnored var nudgeEvery: Duration = .seconds(2)
    @ObservationIgnored var nudgeFor: Duration = .seconds(20)
    @ObservationIgnored var statusEvery: Duration = .seconds(5)
    @ObservationIgnored var giveUpAfter: Duration = .seconds(120)
    /// How often a late server is looked for while its page is open.
    @ObservationIgnored var lateEvery: Duration = .seconds(15)
    /// The place held for someone who was told there's room: said above the plans.
    private(set) var heldUntil: Date?
    /// "Notify me" or "Stop notifying me" is on its way, or didn't go through.
    private(set) var telling = false
    private(set) var listError: String?
    @ObservationIgnored private var looking: Task<Void, Never>?
    /// The cloud holds a place for a purchase not made yet: given up when the page is left.
    @ObservationIgnored private var holding = false
    /// The paid Checkout, kept so Try again asks for its server instead of paying again.
    @ObservationIgnored private var session: String?

    init(backend: Backend) { self.backend = backend }

    /// Whether Stripe sells `tier` here (the status's `sellable.stripe`; an older cloud: Base only).
    nonisolated static func sold(_ tier: CloudTier, _ status: AccountStatus?) -> Bool {
        (status?.sellable?.stripe ?? [CloudTier.base.rawValue]).contains(tier.rawValue)
    }

    /// "Start your free trial now", or "Resubscribe" for an account that had a subscription (one free week).
    nonisolated static func buyTitle(_ status: AccountStatus?) -> String { status?.subscription != nil ? "Resubscribe" : "Start your free trial now" }

    /// The page, signed in: when we're full that's said instead of the plans; a server paid for and not there yet is
    /// waited for. Not answered: the plans (Checkout asks itself).
    func look() async {
        if backend.serverLate(), phase == .idle { return waitForLate() }
        guard phase == .idle, backend.approved(), let r = try? await backend.room(.hold, .base), phase == .idle else { return }
        took(r)
    }

    private func took(_ r: ServerRoom) {
        holding = r.room && r.until != nil
        heldUntil = r.room && r.listed ? r.until : nil
        phase = r.room ? .idle : .full(listed: r.listed)
    }

    /// "Notify me", and "Stop notifying me".
    func tellMe(_ on: Bool, _ tier: CloudTier) async {
        guard case .full = phase, !telling else { return }
        telling = true
        listError = nil
        defer { telling = false }
        do {
            let r = try await backend.room(.tellMe(on), tier)
            if case .full = phase { took(r) }
        } catch { listError = error.localizedDescription }
    }

    /// Left without buying: the place goes to someone else (one promised by email stays theirs).
    private func giveUp() {
        holding = false
        Task { _ = try? await backend.room(.giveUp, .base) }
    }

    /// Looks for the late server until it's there, or the page is left.
    private func waitForLate() {
        phase = .late
        looking?.cancel()
        looking = Task { [weak self, lateEvery] in
            while true {
                try? await Task.sleep(for: lateEvery)
                guard let self, !Task.isCancelled, self.phase == .late else { return }
                let aid = await self.backend.readStatus()
                guard self.phase == .late else { return }
                if let aid {
                    self.session = nil
                    self.phase = .ready(aid: aid)
                } else if self.session == nil, !self.backend.serverLate() {
                    self.phase = .idle // given up and refunded meanwhile
                }
            }
        }
    }

    /// Checkout in its sheet; paid, the server. Closed without paying: back where it was. Paid already (Try again): the
    /// server only.
    func buy(_ tier: CloudTier = .base, asked: Bool = false) async {
        guard phase != .opening, phase != .approving, phase != .creating else { return }
        if let session { return await create(session) }
        phase = .opening
        do {
            // Not approved here: asked first (below), as when the cloud refuses it.
            if !asked, !backend.approved() { throw AccountError.refused("not_approved") }
            let url = try await backend.link(tier)
            guard case .paid(let paid) = await backend.sheet(url) else {
                // Closed before Stripe came back (it may have been paid all the same): the account says.
                if let aid = await backend.readStatus() { phase = .ready(aid: aid) } else {
                    phase = .idle
                    giveUp()
                }
                return
            }
            holding = false
            session = paid
            await create(paid)
        } catch let e as AccountError where e.code == "not_approved" && !asked {
            // This Mac isn't approved on the account (nothing was paid): it asks, then Checkout opens once it's allowed,
            // unless Not now left the page meanwhile.
            phase = .approving
            do { try await backend.ask() } catch AccountError.refused("approved") {
                // Approved on the account, its chain not here: Checkout decides.
            } catch {
                if phase == .approving { phase = .failed(error.localizedDescription) }
                return
            }
            guard phase == .approving else { return }
            phase = .idle
            await buy(tier, asked: true)
        } catch let e as AccountError where e.code == "full" {
            // The last place went meanwhile, nothing was paid; whether they wait to be told already.
            phase = .full(listed: (try? await backend.room(.hold, tier))?.listed ?? false)
        } catch let e as AccountError where e.code == "one_per_account" {
            // It has its server already (bought on another device meanwhile): the page says so.
            _ = await backend.readStatus()
            phase = .alreadyHave
        } catch {
            phase = .failed(error.localizedDescription)
        }
    }

    /// Done with it (Set it up, Not now): the next visit starts afresh.
    func reset() {
        // Not now while this Mac waits for approval: the ask carries on, and nothing opens after it.
        guard phase != .opening, phase != .creating else { return }
        // Paid, its server not ready in time: kept, so Try again (here or after reopening) makes it without paying again.
        if case .failed = phase, session != nil { return }
        if phase == .late, session != nil { return }
        phase = .idle
        session = nil
        listError = nil
        if holding { giveUp() }
    }

    private func create(_ session: String) async {
        phase = .creating
        let clock = ContinuousClock(), start = clock.now
        while clock.now - start < giveUpAfter {
            let nudging = clock.now - start < nudgeFor
            do {
                if let aid = nudging ? try await backend.done(session) : await backend.readStatus() {
                    self.session = nil
                    phase = .ready(aid: aid)
                    return
                }
            } catch let e as AccountError where e.code == "one_per_account" {
                // A second subscription for an account that has its server: the cloud cancels it.
                _ = await backend.readStatus()
                self.session = nil
                phase = .alreadyHave
                return
            } catch let e as AccountError where e.code != nil && e.code != "try_later" {
                phase = .failed(e.localizedDescription)
                return
            } catch {} // not reached, or not answered in time: asked again
            try? await Task.sleep(for: nudging ? nudgeEvery : statusEvery)
        }
        waitForLate()
    }
}

/// The + at the foot of the rail: add an assistant.
struct AddAssistantRailButton: View {
    let session: Session
    @State private var open = false

    var body: some View {
        RailIcon(title: "Add an assistant", symbol: "plus", identifier: "rail.addAssistant") { open = true }
            .sheet(isPresented: $open) { AddAssistantCard { open = false } }
    }
}

/// The + card: the two ways to add an assistant.
struct AddAssistantCard: View {
    let close: () -> Void
    @Environment(\.museAssistants) private var assistants
    @Environment(\.museNavigate) private var navigate

    var body: some View {
        VStack(spacing: 0) {
            HStack {
                Spacer()
                Button(action: close) { Image(systemName: "xmark").font(.system(size: 12, weight: .semibold)).frame(width: 26, height: 26) }
                    .buttonStyle(.plain).foregroundStyle(.secondary)
                    .keyboardShortcut(.cancelAction)
                    .accessibilityLabel("Close")
            }
            .padding([.top, .horizontal], 12)
            VStack(spacing: 18) {
                VStack(spacing: 6) {
                    Text("Add an assistant").font(MuseTheme.title)
                    Text("Another assistant, with its own chats, memory and devices.")
                        .font(.callout).foregroundStyle(.secondary).multilineTextAlignment(.center)
                }
                VStack(spacing: 10) {
                    AddWay(symbol: "lock.shield", title: "Get a private server",
                           detail: "We run it for you, 24/7, even when this Mac is off.", note: MacCheckout.price,
                           id: "addAssistant.buy") {
                        close()
                        navigate?(.privateServer)
                    }
                    AddWay(symbol: "link", title: "Connect your own",
                           detail: "A Mac or server you run yourself: paste its pairing link.", note: nil,
                           id: "addAssistant.connect") {
                        close()
                        // The pairing card (Connect your own: paste its krewbot://pair link).
                        assistants?.onAdd?()
                    }
                }
            }
            .padding(.horizontal, 36).padding(.bottom, 32)
        }
        .frame(width: 460)
        .background(MuseTheme.canvas)
        // A container: its id doesn't replace its two ways' own (addAssistant.buy, .connect).
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("addAssistant.sheet")
    }
}

/// The private server's page: sign in, what you get, checkout (Stripe's, in a sheet), creating, ready. Also over the
/// first run's screens with no assistant here (no session): in a sheet, `close` ending it.
struct PrivateServerPage: View {
    let session: Session?
    /// No session: what Not now and Set it up end with (the sheet closes).
    var close: (() -> Void)? = nil
    var account: KrewBotAccount = .shared
    var checkout: MacCheckout = .shared
    @Environment(\.museAssistants) private var assistants
    @Environment(\.museNavigate) private var navigate
    /// Opened from this Mac's own first run: Set it up uses the hosted assistant instead (Connect mode).
    @Environment(\.museUseHosted) private var useHosted

    enum Step: Equatable { case signIn, explain, alreadyHave }
    @State private var step: Step = .signIn
    /// The plan to buy (Base preselected).
    @State private var tier: CloudTier = .base
    /// Set it up, on its way to this Mac (joined from the account): the ready page waits on it, then says why not.
    @State private var adding = false
    /// Set it up from the first run that didn't join, with no row's words for why.
    @State private var notJoined = false

    var body: some View {
        VStack(spacing: 0) {
        ScrollView {
            Group {
                switch checkout.phase {
                case .creating: creating
                case .approving: approving
                case .ready(let aid): ready(aid)
                case .failed(let error): failed(error)
                case .alreadyHave: alreadyHave
                case .full(let listed): full(listed)
                case .late: late
                case .idle, .opening:
                    switch step {
                    case .signIn: signIn
                    case .explain: explain
                    case .alreadyHave: alreadyHave
                    }
                }
            }
            .frame(maxWidth: 620)
            .padding(.horizontal, 32).padding(.vertical, 40)
            .frame(maxWidth: .infinity)
            .transition(.opacity)
        }
        // On the scroll view, not around the pinned Checkout below (it would take the buttons' own identifiers).
        .accessibilityIdentifier("privateServer.page")
        .scrollIndicators(.visible)
        // Checkout stays in view on a short window (or the first run's sheet): the plans scroll above it.
        if buying {
            Divider()
            buyControls.padding(.vertical, 14).frame(maxWidth: .infinity)
        }
        }
        .background(MuseTheme.canvas)
        .navigationTitle("Private server")
        .animation(.snappy, value: step)
        .animation(.snappy, value: checkout.phase)
        .onAppear { step = start }
        .task(id: step) { if step == .explain { await checkout.look() } }
    }

    /// The plans and Checkout's page.
    private var buying: Bool {
        switch checkout.phase {
        case .idle, .opening: step == .explain
        default: false
        }
    }

    private var start: Step {
        #if DEBUG
        // UI tests and screenshots: a step to start on (signIn, explain, alreadyHave).
        if let name = ProcessInfo.processInfo.environment["KREWBOT_UI_TEST_PRIVATE_SERVER_STEP"] {
            switch name {
            case "explain": return .explain
            case "alreadyHave": return .alreadyHave
            default: return .signIn
            }
        }
        #endif
        if account.status?.hasRunningHostedAssistant == true { return .alreadyHave }
        return account.signedIn ? .explain : .signIn
    }

    /// Back to the main chat (Not now, OK).
    private func leave() {
        checkout.reset()
        if let main = session?.mainChat { navigate?(.chat(main.id)) }
        close?()
    }

    /// The new server in front: its first run (FirstRunView: name, then the AI and its key) shows at once. Not on
    /// this Mac yet, it's joined from the account first (AccountJoin), which brings it to the front.
    /// The ready page stays until it's here: a join that fails says why (its switcher row's words) and offers it again,
    /// instead of falling back to the buy page.
    private func setUp(_ aid: String) {
        if let useHosted {
            adding = true
            notJoined = false
            Task {
                let done = await useHosted(aid)
                adding = false
                notJoined = !done
                if done {
                    checkout.reset()
                    close?()
                }
            }
            return
        }
        if let s = assistants?.session(for: aid) {
            checkout.reset()
            assistants?.activate(s.credentials.serverId)
            close?()
            return
        }
        let list = assistants
        adding = true
        Task {
            try? await AccountJoin.shared.add(aid)
            adding = false
            if let s = list?.session(for: aid) {
                checkout.reset()
                list?.activate(s.credentials.serverId)
                close?()
            }
        }
    }

    /// Why the new server isn't on this Mac yet, after Set it up (its switcher row's words), or nil.
    private func notAdded(_ aid: String) -> String? {
        if notJoined, AccountJoin.shared.rows.first(where: { $0.assistant.aid == aid }).flatMap({ AccountJoin.text($0.state, name: $0.assistant.displayName) }) == nil {
            return "Your private server isn't reachable yet. Try again in a minute."
        }
        guard let row = AccountJoin.shared.rows.first(where: { $0.assistant.aid == aid }) else { return nil }
        return AccountJoin.text(row.state, name: row.assistant.displayName)
    }

    // MARK: - the steps

    private var hero: some View {
        Image(systemName: "lock.shield.fill")
            .font(.system(size: 38))
            .foregroundStyle(.white)
            .frame(width: 84, height: 84)
            .background(MuseTheme.glow, in: RoundedRectangle(cornerRadius: 24, style: .continuous))
            .shadow(color: MuseTheme.accent.opacity(0.25), radius: 16, y: 6)
    }

    private var signIn: some View {
        VStack(spacing: 16) {
            hero
            Text("Get your private server").font(MuseTheme.display).multilineTextAlignment(.center)
            Text("First, sign in with Apple. Your server belongs to your Apple ID, so all your devices can reach it.")
                .font(.title3).foregroundStyle(.secondary).multilineTextAlignment(.center)
            AppleSignInButton(account: account) { step = account.status?.hasRunningHostedAssistant == true ? .alreadyHave : .explain }
                .padding(.top, 8)
            Button("Not now", action: leave).buttonStyle(.plain).foregroundStyle(.secondary)
        }
    }

    private var explain: some View {
        VStack(spacing: 28) {
            VStack(spacing: 12) {
                hero
                Text("Your private server").font(MuseTheme.display)
                Text("\(session?.info?.assistantName ?? "Your assistant") gets a server of its own, run by KrewBot.")
                    .font(.title3).foregroundStyle(.secondary).multilineTextAlignment(.center)
            }
            if let until = checkout.heldUntil { HeldPlace(until: until) }
            LazyVGrid(columns: [GridItem(.adaptive(minimum: 250), spacing: 14)], spacing: 14) {
                Benefit(symbol: "clock.arrow.circlepath", title: "Always on",
                        detail: "It keeps working 24/7, even when this Mac is asleep or closed.")
                Benefit(symbol: "lock", title: "Private",
                        detail: "Its own server, encrypted. Only your devices can reach it.")
                Benefit(symbol: "iphone.and.arrow.forward", title: "Everywhere",
                        detail: "Your Mac and iPhone connect to it from anywhere.")
                Benefit(symbol: "xmark.circle", title: "Cancel any time",
                        detail: "Stop whenever you like. Nothing is deleted until you say so.")
            }
            // The plans; one Stripe doesn't sell here yet says so and can't be chosen.
            PlanView(price: { "\($0.price)/month" }, selection: $tier,
                     unavailable: { MacCheckout.sold($0, account.status) ? nil : "Not yet available on the Mac" })
                .frame(maxWidth: 460)
        }
    }

    /// Checkout for the chosen plan, Not now, and the terms: pinned under the plans.
    private var buyControls: some View {
            VStack(spacing: 10) {
                Button { Task { await checkout.buy(tier) } } label: {
                    HStack(spacing: 8) {
                        if checkout.phase == .opening { ProgressView().controlSize(.small) }
                        Text(MacCheckout.buyTitle(account.status))
                    }
                }
                .buttonStyle(MusePrimaryButtonStyle())
                .controlSize(.large)
                .disabled(checkout.phase == .opening)
                .accessibilityIdentifier("privateServer.checkout")
                Button("Not now", action: leave).buttonStyle(.plain).foregroundStyle(.secondary)
                HStack(spacing: 6) {
                    Link("Terms", destination: CloudSetupFlow.termsURL)
                    Text("·")
                    Link("Privacy", destination: CloudSetupFlow.privacyURL)
                }
                .font(.caption).foregroundStyle(.secondary).tint(.secondary)
            }
    }

    private var creating: some View {
        VStack(spacing: 16) {
            MuseAvatar(size: 96, mood: .thinking)
            Text("Creating your private server…").font(MuseTheme.display).multilineTextAlignment(.center)
                .accessibilityIdentifier("privateServer.creating")
            Text("This takes about a minute.").font(.title3).foregroundStyle(.secondary)
            ProgressView().padding(.top, 4)
        }
    }

    private func full(_ listed: Bool) -> some View {
        VStack(spacing: 16) {
            NoRoomView(listed: listed, email: account.status?.email, busy: checkout.telling, error: checkout.listError) { on in
                Task { await checkout.tellMe(on, tier) }
            }
            Button("Not now", action: leave).buttonStyle(.plain).foregroundStyle(.secondary)
        }
    }

    private var late: some View {
        VStack(spacing: 16) {
            MuseAvatar(size: 96, mood: .thinking)
            Text(ServerLateText.title).font(MuseTheme.display).multilineTextAlignment(.center)
                .accessibilityIdentifier("privateServer.late")
            Text(ServerLateText.detail).font(.title3).foregroundStyle(.secondary).multilineTextAlignment(.center)
            ProgressView().padding(.top, 4)
            Button("Not now", action: leave).buttonStyle(.plain).foregroundStyle(.secondary)
        }
    }

    private var approving: some View {
        VStack(spacing: 16) {
            MuseAvatar(size: 96, mood: .thinking)
            Text("Waiting for approval on your other devices").font(MuseTheme.display).multilineTextAlignment(.center)
                .accessibilityIdentifier("privateServer.approving")
            Text("Allow this Mac on your iPhone or another device signed in to KrewBot. Checkout opens once it's allowed.")
                .font(.title3).foregroundStyle(.secondary).multilineTextAlignment(.center)
            ProgressView().padding(.top, 4)
            Button("Not now", action: leave).buttonStyle(.plain).foregroundStyle(.secondary)
        }
    }

    private func ready(_ aid: String) -> some View {
        // Resubscribed: the paused assistant already on this Mac is back as it was.
        let back = assistants?.session(for: aid) != nil
        return VStack(spacing: 16) {
            MuseAvatar(size: 96, mood: .happy, lively: true)
            Text(back ? "Your assistant is back" : "Your private server is ready").font(MuseTheme.display).multilineTextAlignment(.center)
            Text(back ? "It picks up where it left off, with its memory and chats."
                 : "Next, give your new assistant a name and choose the AI it uses. Your other devices signed in to KrewBot find it on their own.")
                .font(.title3).foregroundStyle(.secondary).multilineTextAlignment(.center)
            Button(back ? "Open it" : notAdded(aid) == nil ? "Set it up" : "Try again") { setUp(aid) }
                .buttonStyle(MusePrimaryButtonStyle()).controlSize(.large)
                .disabled(adding)
                .accessibilityIdentifier("privateServer.setUp")
            if adding {
                ProgressView().controlSize(.small)
            } else if let why = notAdded(aid) {
                Text(why).font(.callout).foregroundStyle(MuseTheme.danger).multilineTextAlignment(.center)
                    .accessibilityIdentifier("privateServer.notAdded")
            }
        }
    }

    private func failed(_ error: String) -> some View {
        VStack(spacing: 16) {
            Image(systemName: "exclamationmark.triangle.fill").font(.system(size: 44)).foregroundStyle(MuseTheme.danger)
            Text("Something went wrong").font(MuseTheme.display)
            Text(error).font(.title3).foregroundStyle(.secondary).multilineTextAlignment(.center)
                .accessibilityIdentifier("privateServer.error")
            Button("Try again") { Task { await checkout.buy() } }
                .buttonStyle(MusePrimaryButtonStyle()).controlSize(.large)
                .accessibilityIdentifier("privateServer.retry")
            Button("Not now", action: leave).buttonStyle(.plain).foregroundStyle(.secondary)
        }
    }

    /// The account's running hosted assistant.
    private var hostedAid: String? {
        if let aid = account.status?.hostedAssistants.first(where: { $0.subscription?.ended != true })?.aid { return aid }
        #if DEBUG
        // UI tests (no account): the checkout stand-in's server.
        if ProcessInfo.processInfo.environment["KREWBOT_UI_TEST_CHECKOUT"] != nil { return "standin-aid" }
        #endif
        return nil
    }

    private var alreadyHave: some View {
        VStack(spacing: 16) {
            Image(systemName: "checkmark.shield.fill").font(.system(size: 44)).foregroundStyle(MuseTheme.sage)
            Text("You have a private server").font(MuseTheme.display)
            // From this Mac's first run (bought there before, e.g. the app quit before Set it up): use it here.
            // Elsewhere, the words for "Get another private server" when there's already one.
            Text(useHosted != nil && hostedAid.map { assistants?.session(for: $0) == nil } == true
                 ? "Set it up to use it on this Mac." : "At the moment you can only have one hosted server.")
                .font(.title3).foregroundStyle(.secondary).multilineTextAlignment(.center)
            // The one it has: open it, or set it up on this Mac (joined from the account).
            if let aid = hostedAid {
                Button(assistants?.session(for: aid) != nil ? "Open it" : notAdded(aid) == nil ? "Set it up" : "Try again") { setUp(aid) }
                    .buttonStyle(MusePrimaryButtonStyle()).controlSize(.large)
                    .disabled(adding)
                    .accessibilityIdentifier("privateServer.setUp")
                if adding {
                    ProgressView().controlSize(.small)
                } else if let why = notAdded(aid) {
                    Text(why).font(.callout).foregroundStyle(MuseTheme.danger).multilineTextAlignment(.center)
                }
                Button("Not now", action: leave).buttonStyle(.plain).foregroundStyle(.secondary)
            } else {
                Button("OK", action: leave).buttonStyle(MusePrimaryButtonStyle())
            }
        }
    }
}

/// The private server's page over the first run's screens (no assistant here yet: "No assistant yet", a paused
/// assistant's row), in a sheet.
struct PrivateServerSheet: View {
    let close: () -> Void

    var body: some View {
        PrivateServerPage(session: nil, close: close)
            // Closed however (✕, Esc, Set it up): as Not now. A Mac waiting for approval then opens no Checkout over
            // the first run later; a payment under way carries on (the page shows it when opened again).
            .onDisappear { MacCheckout.shared.reset() }
            // As tall as the window allows (a sheet never outgrows it); a shorter one scrolls the plans, Checkout stays.
            .frame(minWidth: 560, idealWidth: 680, maxWidth: 680, minHeight: 420, idealHeight: 780, maxHeight: 780)
            .overlay(alignment: .topTrailing) {
                Button(action: close) { Image(systemName: "xmark").font(.system(size: 12, weight: .semibold)).frame(width: 26, height: 26) }
                    .buttonStyle(.plain).foregroundStyle(.secondary)
                    .keyboardShortcut(.cancelAction)
                    .accessibilityLabel("Close")
                    .padding(12)
            }
    }
}

/// One way to add an assistant: an icon, what it is, a line about it (and its price), as a card.
private struct AddWay: View {
    let symbol: String
    let title: String
    let detail: String
    let note: String?
    let id: String
    let action: () -> Void
    @State private var hovering = false

    var body: some View {
        Button(action: action) {
            HStack(spacing: 14) {
                Image(systemName: symbol)
                    .font(.system(size: 18, weight: .semibold))
                    .foregroundStyle(MuseTheme.accent)
                    .frame(width: 40, height: 40)
                    .background(MuseTheme.accent.opacity(0.12), in: RoundedRectangle(cornerRadius: 11, style: .continuous))
                VStack(alignment: .leading, spacing: 2) {
                    Text(title).font(.body.weight(.semibold)).foregroundStyle(MuseTheme.ink)
                    Text(detail).font(.callout).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
                    if let note { Text(note).font(.caption.weight(.semibold)).foregroundStyle(MuseTheme.accent).padding(.top, 2) }
                }
                Spacer(minLength: 0)
                Image(systemName: "chevron.right").foregroundStyle(.tertiary)
            }
            .padding(14)
            .background(RoundedRectangle(cornerRadius: 14, style: .continuous).fill(MuseTheme.surface))
            .overlay(RoundedRectangle(cornerRadius: 14, style: .continuous).strokeBorder(hovering ? MuseTheme.accent.opacity(0.4) : MuseTheme.line))
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .onHover { hovering = $0 }
        .accessibilityIdentifier(id)
    }
}

/// One thing a private server gives you, as a card on its page.
private struct Benefit: View {
    let symbol: String
    let title: String
    let detail: String

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            Image(systemName: symbol)
                .font(.system(size: 17, weight: .semibold))
                .foregroundStyle(MuseTheme.accent)
                .frame(width: 36, height: 36)
                .background(MuseTheme.accent.opacity(0.12), in: RoundedRectangle(cornerRadius: 10, style: .continuous))
            Text(title).font(.headline)
            Text(detail).font(.callout).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
        }
        .frame(maxWidth: .infinity, minHeight: 120, alignment: .topLeading)
        .museCard()
        .accessibilityElement(children: .combine)
    }
}
#endif
