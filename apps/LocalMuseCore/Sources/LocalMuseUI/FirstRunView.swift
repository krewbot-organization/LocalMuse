import LocalMuseCore
import SwiftUI

/// Welcome, choose an AI, then open the main chat.
public struct FirstRunView: View {
    let session: Session
    @State private var step = Step.welcome
    @Environment(\.museAssistants) private var assistants
    /// This Mac's own first run: a private server can be bought instead (the Mac app sets it; nil elsewhere).
    @Environment(\.museUseHosted) private var useHosted
    /// The private server page is open over it.
    @State private var buying = false
    @State private var choice = ModelChoice()
    /// The picked chats model's name, by provider, once its list says it.
    @State private var modelNames: [ModelProvider: String] = [:]
    @State private var pointer = MusePointer()
    @State private var busy = false
    @State private var error: String?
    #if os(iOS)
    @Environment(\.horizontalSizeClass) private var sizeClass
    /// An iPhone (decisions of 2026-11-13): no card around the flow, and the two choices as full-width rows.
    private var compact: Bool { sizeClass == .compact }
    #else
    private var compact: Bool { false }
    #endif

    /// Welcome, then how it thinks (free, a plan, this Mac), then, for a plan, which one ("Choose a provider").
    enum Step { case welcome, choose, plan }

    /// The provider picked on "Choose a provider" (its radio), and whether its sign-in or key fields are open under it.
    @State private var open: ModelProvider?
    @State private var connecting = false
    /// Reconnect on a plan KrewBot already holds: its sign-in runs again.
    @State private var reconnecting = false
    /// The plans KrewBot holds, and Claude Code's and Codex's sign-ins on this Mac (empty from an older server).
    @State private var found = SignInsFound()
    /// More providers is open; what it picked joins the list.
    @State private var more = false
    @State private var extra: ModelProvider?
    /// Sharing conversations with the KrewBot team: opt in, unticked (decisions of 2026-11-19). Saved with the choice.
    @State private var share = false
    @AppStorage(ClientUsage.preference, store: ClientUsage.preferences) private var reportUsage = true
    /// "Run on this Mac": not on a hosted assistant or a container, nor with a server from before it.
    private var local: LocalModelInfo? {
        LocalModelInfo.offers(.macLocal, in: session.info) && !session.isHosted ? session.info?.localModel : nil
    }
    /// "Choose a provider": the plans and Gemini, and what More providers added.
    private var plans: [ModelProvider] {
        [.claudeSubscription, .chatgptSubscription, .google] + (extra.map { [$0] } ?? [])
    }
    /// More providers: the other API keys, and a model server where one can be used.
    private var others: [ModelProvider] {
        [.anthropic, .openai, .openrouter] + (LocalModelInfo.offers(.modelServer, in: session.info) ? [.modelServer] : [])
    }

    public init(session: Session) { self.session = session }
    /// A later step first, with what the server found (tests render it).
    init(session: Session, step: Step, found: SignInsFound = SignInsFound(), open: ModelProvider? = nil) {
        self.session = session
        _step = State(initialValue: step)
        _found = State(initialValue: found)
        _open = State(initialValue: open)
        _connecting = State(initialValue: open != nil)
        var choice = ModelChoice()
        if let open { choice.pick(open) }
        _choice = State(initialValue: choice)
    }

    public var body: some View {
        Group {
            // While the assistant writes its first hello (the model check): something to watch, not a spinner.
            if busy {
                GettingReady(free: choice.provider == .opencodeFree)
                    .padding(.vertical, 8)
                    .transition(.opacity)
            } else {
                choosing
            }
        }
        .padding(compact ? 12 : 32)
        .modifier(FlowCard(on: !compact))
        .museCentered(width: 600)
        .background(MuseTheme.softGlow.opacity(0.5).ignoresSafeArea())
        .museAppearance()
        .museSession(session, pointer: pointer)
        .animation(.snappy, value: step)
        .animation(.easeInOut(duration: 0.35), value: busy)
    }

    private var choosing: some View {
        // Compact after the first screen, so the card fits a small window without scrolling.
        VStack(spacing: step == .choose || (compact && step == .plan) ? 16 : 22) {
            // The list needs the room: without the avatar, it and Continue fit a 700-point window.
            if step == .welcome { MuseAvatar(size: 84, mood: .happy).padding(.top, 8) }
            VStack(spacing: 8) {
                Text(heading).font(MuseTheme.display).multilineTextAlignment(.center)
                    .lineLimit(2).minimumScaleFactor(0.8).fixedSize(horizontal: false, vertical: true)
                Text(subtitle)
                    .foregroundStyle(.secondary)
                    .multilineTextAlignment(.center)
                    .frame(maxWidth: 440)
            }
            .id(step)
            .transition(.opacity.combined(with: .move(edge: .trailing)))
            // Above the choices, so it shows without scrolling (under them it was below a small window's fold).
            if let error { Text(error).font(.callout).foregroundStyle(MuseTheme.danger).multilineTextAlignment(.center).frame(maxWidth: 520) }
            Group {
                switch step {
                case .welcome: EmptyView()
                case .choose:
                    // One card of choices, separate device usage and conversation controls.
                    VStack(spacing: 0) {
                        choiceRow("Use free models", "No account or subscription needed.", id: "firstrun.opencode-free",
                                  note: ModelProvider.freeModelsNote) {
                            pickAndFinish(.opencodeFree)
                        }
                        Divider()
                        choiceRow("Connect my AI provider", "Claude, ChatGPT, Gemini and more", logos: ["claude", "openai", "gemini"], id: "firstrun.subscription") {
                            withAnimation { step = .plan }
                        }
                        if let local {
                            Divider()
                            choiceRow("Run on this Mac", local.pitch, id: "firstrun.mac-local", caution: local.cautionNote) {
                                pickAndFinish(.macLocal)
                            }
                            .disabled(!local.available)
                            .opacity(local.available ? 1 : 0.5)
                        }
                        Divider()
                        ShareCheckbox(on: $share, title: "Share my conversations to help improve KrewBot",
                                      detail: "Sent to the KrewBot team with secrets and personal details like names, emails and phone numbers hidden. You can change this any time in Settings.")
                            .accessibilityIdentifier("firstrun.share")
                            .padding(14)
                        Divider()
                        ShareCheckbox(on: Binding(get: { reportUsage }, set: { ClientUsage.shared.setEnabled($0) }),
                                      title: "Share app usage on this device",
                                      detail: "A random ID links daily activity totals and hardware details. No chat content or account IDs. Change this anytime in Privacy & Security.")
                            .accessibilityIdentifier("firstrun.clientUsage")
                            .padding(14)
                    }
                    .background(MuseTheme.surface, in: RoundedRectangle(cornerRadius: MuseTheme.radius, style: .continuous))
                    .overlay(RoundedRectangle(cornerRadius: MuseTheme.radius, style: .continuous).strokeBorder(MuseTheme.line))
                case .plan:
                    VStack(alignment: .leading, spacing: 8) {
                        ScrollViewReader { proxy in
                            VStack(spacing: 0) {
                                ForEach(Array(plans.enumerated()), id: \.element) { i, p in
                                    if i > 0 { Divider() }
                                    planRow(p).id(p)
                                }
                            }
                            .background(MuseTheme.surface, in: RoundedRectangle(cornerRadius: MuseTheme.radius, style: .continuous))
                            .overlay(RoundedRectangle(cornerRadius: MuseTheme.radius, style: .continuous).strokeBorder(MuseTheme.line))
                            .onChange(of: open) { _, p in
                                guard let p else { return }
                                withAnimation { proxy.scrollTo(p, anchor: .center) }
                            }
                        }
                        HStack {
                            Text("You can change this any time in Settings.").font(.caption).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
                            Spacer()
                            Button { more = true } label: {
                                HStack(spacing: 6) {
                                    HStack(spacing: -4) { ForEach(["claude", "openrouter"], id: \.self) { ConnectionIcon(id: $0, size: 16) } }
                                    Text("More providers")
                                }
                            }
                            .buttonStyle(.plain).font(.callout).foregroundStyle(MuseTheme.accent)
                            .accessibilityIdentifier("firstrun.moreOptions")
                            .sheet(isPresented: $more) {
                                MoreOptions(providers: others) { p in
                                    more = false
                                    extra = p
                                    select(p)
                                }
                                .museAppearance()
                            }
                        }
                    }
                }
            }
            .task(id: step) {
                guard step == .plan else { return }
                let now = await session.signInsFound()
                guard !Task.isCancelled, step == .plan, !busy else { return }
                if session.isConnected { found = now }
                if open == nil { select(plans.first { found.connected.contains($0.rawValue) } ?? .claudeSubscription) }
            }
            .disabled(busy)
            .frame(maxWidth: 520)
            switch step {
            case .welcome:
                Button("Continue") { withAnimation { step = .choose } }
                    .buttonStyle(MusePrimaryButtonStyle())
                    .keyboardShortcut(.defaultAction)
                    .accessibilityIdentifier("firstrun.welcome")
            case .choose:
                #if os(macOS)
                if useHosted != nil {
                    // Or a server KrewBot runs (Stripe's Checkout, the rail's page): no setup on this Mac.
                    VStack(spacing: 4) {
                        Button("Get a private server instead") { buying = true }
                            .buttonStyle(.borderless)
                            .accessibilityIdentifier("firstrun.privateServer")
                        Text("We run your assistant for you, 24/7, even when this Mac is off. \(MacCheckout.price).")
                            .font(.caption).foregroundStyle(.secondary).multilineTextAlignment(.center)
                    }
                    .padding(.top, 4)
                    .sheet(isPresented: $buying) {
                        PrivateServerSheet { buying = false }
                            .environment(\.museUseHosted, useHosted)
                            .environment(\.museAssistants, assistants)
                    }
                }
                #endif
                HStack {
                    Button("Back") { withAnimation { step = .welcome } }.buttonStyle(MuseSecondaryButtonStyle())
                    Spacer()
                }
                .frame(maxWidth: 520)
            case .plan:
                VStack(spacing: 10) {
                    // One button for the picked provider: Connect (its sign-in or key, under its row), then Next.
                    Button { planAction() } label: { Text(open.map(holds) == true ? "Next" : "Connect").frame(maxWidth: .infinity) }
                        .buttonStyle(MusePrimaryButtonStyle())
                        .keyboardShortcut(.defaultAction)
                        .disabled(open == nil || busy || (connecting && !planReady))
                        .frame(maxWidth: 280)
                        .accessibilityIdentifier("firstrun.continue")
                    Button { withAnimation { step = .choose } } label: { Text("Back").frame(maxWidth: .infinity) }
                        .buttonStyle(MuseSecondaryButtonStyle())
                        .frame(maxWidth: 280)
                    Button("Use free models instead") { pickAndFinish(.opencodeFree) }
                        .buttonStyle(.plain).font(.callout).foregroundStyle(.secondary)
                        .accessibilityIdentifier("firstrun.freeInstead")
                }
                .frame(maxWidth: 520)
            }
        }
    }

    /// A choice on the first card: free or this Mac finish at once (with the share switch as it is), a plan goes on.
    private func pickAndFinish(_ p: ModelProvider) {
        choice.pick(p)
        open = nil
        connecting = false
        reconnecting = false
        found = SignInsFound()
        finish()
    }

    /// A provider picked on "Choose a provider": its radio; Connect opens its sign-in or fields.
    private func select(_ p: ModelProvider) {
        guard open != p else { return }
        error = nil
        reconnecting = false
        connecting = false
        choice.pick(p)
        open = p
        // A key's models are picked for it (changed in Settings → Model): known ones at once, the newest when listed.
        guard p.recommendedModels(from: []) != nil else { return }
        Task {
            let list = await session.listModels(p)
            guard open == p, let picked = p.recommendedModels(from: list) else { return }
            (choice.model, choice.fastModel) = picked
            modelNames[p] = list.first { $0.id == picked.chats }?.name
        }
    }

    /// KrewBot already holds this plan's sign-in (it's the one in use): Next keeps it, Reconnect signs in again.
    private func holds(_ p: ModelProvider) -> Bool { found.connected.contains(p.rawValue) && !(open == p && reconnecting) }

    /// The picked provider is ready: held already, or its key filled in.
    private var planReady: Bool {
        guard let open else { return false }
        return holds(open) || (connecting && choice.isComplete)
    }

    private func planAction() {
        guard let open else { return }
        if planReady { return finish(signedIn: holds(open)) }
        connecting = true // a plan's sign-in starts at once in its row; a key's fields open there
    }

    private func title(_ p: ModelProvider) -> String {
        switch p {
        case .claudeSubscription: "Claude"
        case .chatgptSubscription: "ChatGPT"
        case .google: "Gemini"
        default: p.label
        }
    }

    /// A plan row's second line: on the Mac running KrewBot (`here`), what's already signed in there; else what it needs.
    static func planLine(_ p: ModelProvider, found: SignInsFound, here: Bool) -> String {
        if p == .chatgptSubscription {
            return here && found.codex == true ? "Codex on this Mac is signed in with ChatGPT" : "ChatGPT Plus or Pro plan"
        }
        guard here, let c = found.claudeCode else { return "Claude Pro or Max plan" }
        let plan = c.plan.map { " (\($0) plan)" } ?? ""
        return c.email.map { "Claude Code on this Mac: \($0)\(plan)" } ?? "Claude Code on this Mac is signed in\(plan)"
    }

    private func detail(_ p: ModelProvider) -> String {
        switch p {
        case .claudeSubscription, .chatgptSubscription: return Self.planLine(p, found: found, here: Self.onAMac && session.thisDeviceIsHost)
        case .google: return "API key · free tier from Google AI Studio"
        case .modelServer: return "A server you run, OpenAI-compatible"
        default: return "API key"
        }
    }

    /// A row of the first card: icon or logos, title and line, a chevron.
    private func choiceRow(_ title: String, _ line: String, symbol: String? = nil, logos: [String] = [], id: String,
                           note: String? = nil, caution: String? = nil, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            HStack(spacing: 14) {
                if let symbol { choiceIcon(symbol: symbol, size: 32) }
                VStack(alignment: .leading, spacing: 3) {
                    Text(title).font(MuseTheme.headline)
                    Text(line).font(.callout).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
                    if let note { Text(note).font(.caption).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true).padding(.top, 2) }
                    if let caution { LocalModelCaution(text: caution).padding(.top, 2) }
                }
                Spacer(minLength: 0)
                if !logos.isEmpty {
                    HStack(spacing: -6) { ForEach(logos, id: \.self) { ConnectionIcon(id: $0, size: 22) } }
                }
                Image(systemName: "chevron.right").font(.footnote.weight(.semibold)).foregroundStyle(.tertiary)
            }
            .padding(14)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityIdentifier(id)
    }

    /// A row of "Choose a provider": a radio, the logo, name and line; Connected and Reconnect when KrewBot holds it.
    /// Picked and connecting, its sign-in (starting at once) or key fields open under it.
    private func planRow(_ p: ModelProvider) -> some View {
        let picked = open == p, connected = found.connected.contains(p.rawValue)
        return VStack(alignment: .leading, spacing: 12) {
            HStack(spacing: 12) {
                Button { select(p) } label: {
                    HStack(spacing: 12) {
                        Image(systemName: picked ? "largecircle.fill.circle" : "circle")
                            .font(.title3).foregroundStyle(picked ? AnyShapeStyle(MuseTheme.accent) : AnyShapeStyle(.tertiary))
                        ConnectionIcon(id: p.logo, size: 28)
                        VStack(alignment: .leading, spacing: 2) {
                            Text(title(p)).font(MuseTheme.headline)
                            Text(detail(p)).font(.callout).foregroundStyle(.secondary).lineLimit(2).fixedSize(horizontal: false, vertical: true)
                        }
                        .layoutPriority(1)
                        Spacer(minLength: 0)
                    }
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityAddTraits(picked ? .isSelected : [])
                .accessibilityIdentifier("firstrun.provider.\(p.rawValue)")
            }
            // Under the name, so a narrow screen (an iPhone) keeps the name whole.
            if connected {
                HStack(spacing: 10) {
                    Text("Connected").font(.caption.weight(.semibold)).foregroundStyle(MuseTheme.sage)
                        .padding(.horizontal, 8).padding(.vertical, 3)
                        .background(MuseTheme.sage.opacity(0.15), in: Capsule())
                    Button("Reconnect") {
                        select(p)
                        reconnecting = true
                        connecting = true
                    }
                    .buttonStyle(.borderless)
                    .accessibilityIdentifier("firstrun.reconnect.\(p.rawValue)")
                }
                .padding(.leading, 64)
            }
            if picked, connecting, !holds(p) {
                VStack(alignment: .leading, spacing: 10) {
                    if let url = Self.keyURL[p].flatMap(URL.init(string:)) {
                        Link(destination: url) { Label("Get \(Self.article(title(p))) \(title(p)) key", systemImage: "arrow.up.right.square") }.font(.callout)
                    }
                    if p.recommendedModels(from: []) != nil {
                        // A key: only the key; the models are picked (owner, 2026-12-14).
                        museSecureField("Paste an API key", text: $choice.token)
                        Text("Uses \(modelNames[p] ?? ModelProvider.displayName(choice.model)). You can change it in Settings → Model.")
                            .font(.callout).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
                        Text(session.keyStorageNote).font(.caption).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
                    } else {
                        ModelFields(choice: $choice, storage: session.keyStorageNote, session: session, onSignedIn: { finish(signedIn: true) }, simple: true)
                    }
                }
                .textFieldStyle(MuseFieldStyle())
            }
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 12)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(picked ? MuseTheme.wash : .clear)
    }

    /// What's found on this Mac is only said on a Mac (an iPhone's Simulator reaches a test server at 127.0.0.1 too).
    #if os(macOS)
    static let onAMac = true
    #else
    static let onAMac = false
    #endif
    static func article(_ word: String) -> String { "AEIOU".contains(word.prefix(1)) ? "an" : "a" }

    /// Where to get each key provider's key.
    static let keyURL: [ModelProvider: String] = [
        .google: "https://aistudio.google.com/apikey", .anthropic: "https://console.anthropic.com/settings/keys",
        .openai: "https://platform.openai.com/api-keys", .openrouter: "https://openrouter.ai/keys",
    ]

    /// A choice's icon: a symbol (a gift for the free models, a Mac).
    private func choiceIcon(symbol: String, size: CGFloat) -> some View {
        Image(systemName: symbol).font(.system(size: size * 0.48)).foregroundStyle(MuseTheme.glow)
            .frame(width: size, height: size).background(MuseTheme.wash, in: RoundedRectangle(cornerRadius: size * 0.28, style: .continuous))
    }

    private var heading: String {
        switch step {
        // On the Mac running the assistant this is the first screen of all (no Host / Connect choice for now).
        case .welcome: "Welcome to KrewBot"
        case .choose: "Choose your AI"
        case .plan: "Choose a provider"
        }
    }

    private var subtitle: String {
        switch step {
        case .welcome: "Your personal assistant can plan trips, keep up with your inbox and spot things you might miss."
        case .choose: session.thisDeviceIsHost
            ? "Choose the AI it thinks with. You can change it any time in Settings."
            : "Your assistant thinks with the AI you choose. You can change it any time in Settings."
        case .plan: "Sign in with a plan or enter an API key."
        }
    }

    /// `signedIn`: "Sign in with Claude / ChatGPT" already set the model; only the greeting is left.
    private func finish(signedIn: Bool = false) {
        guard !busy else { return }
        busy = true
        error = nil
        Task {
            defer { busy = false }
            do {
                if !signedIn { try await choice.save(to: session) }
                if share { try await session.setShareConversations(true) }
                try await session.finishSetup()
            } catch {
                self.error = error.localizedDescription
                step = choice.provider == .opencodeFree || choice.provider == .macLocal ? .choose : .plan
            }
        }
    }
}

/// More options: the other providers, found by name.
private struct MoreOptions: View {
    let providers: [ModelProvider]
    let pick: (ModelProvider) -> Void
    @State private var query = ""
    @Environment(\.dismiss) private var dismiss

    private var shown: [ModelProvider] {
        let q = query.trimmingCharacters(in: .whitespaces)
        return q.isEmpty ? providers : providers.filter { $0.label.localizedCaseInsensitiveContains(q) }
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            HStack {
                Text("More options").font(MuseTheme.headline)
                Spacer()
                Button("Cancel") { dismiss() }.buttonStyle(.borderless)
            }
            TextField("Search", text: $query)
                .textFieldStyle(MuseFieldStyle())
                .autocorrectionDisabled()
                .accessibilityIdentifier("firstrun.moreOptions.search")
            ForEach(shown, id: \.self) { p in
                Button { pick(p) } label: {
                    HStack(spacing: 12) {
                        ConnectionIcon(id: p.logo, size: 28)
                        Text(p.label).font(.body.weight(.semibold))
                        Spacer(minLength: 0)
                        Image(systemName: "chevron.right").font(.footnote.weight(.semibold)).foregroundStyle(.tertiary)
                    }
                    .padding(12)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .museCard(padding: 0)
                .accessibilityIdentifier("firstrun.provider.\(p.rawValue)")
            }
            if shown.isEmpty { Text("Nothing matches.").font(.callout).foregroundStyle(.secondary) }
            Spacer(minLength: 0)
        }
        .padding(20)
        .frame(minWidth: 360, minHeight: 320)
        #if os(iOS)
        .presentationDetents([.medium, .large])
        #endif
    }
}

/// Independent choices. Only the device usage preference takes effect immediately.
private struct ShareCheckbox: View {
    @Binding var on: Bool
    let title: String
    let detail: String

    var body: some View {
        Button { on.toggle() } label: {
            HStack(alignment: .top, spacing: 10) {
                Image(systemName: on ? "checkmark.square.fill" : "square")
                    .font(.title3)
                    .foregroundStyle(on ? MuseTheme.accent : Color.secondary)
                VStack(alignment: .leading, spacing: 2) {
                    Text(title).font(.callout.weight(.medium))
                        .fixedSize(horizontal: false, vertical: true)
                    Text(detail)
                        .font(.caption).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
                }
                Spacer(minLength: 0)
            }
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityElement(children: .combine)
        .accessibilityAddTraits(on ? [.isButton, .isSelected] : .isButton)
        .accessibilityValue(on ? "On" : "Off")
    }
}

/// The card around the first run (the Mac, an iPad); none on an iPhone, where the screen is the card.
private struct FlowCard: ViewModifier {
    let on: Bool
    func body(content: Content) -> some View {
        if on {
            content
                .background(MuseTheme.surface, in: RoundedRectangle(cornerRadius: 28, style: .continuous))
                .overlay(RoundedRectangle(cornerRadius: 28, style: .continuous).strokeBorder(MuseTheme.line))
                .shadow(color: MuseTheme.accent.opacity(0.1), radius: 30, y: 12)
        } else {
            content
        }
    }
}
