import LocalMuseCore
import SwiftUI

/// The first run (decisions of 2026-11-07, kept as short as possible 2026-11-12 and 2026-11-14): the assistant's name
/// (its generated name in an editable field, Another name to draw again, Skip keeps it), then choose the AI from one
/// list (a Claude or ChatGPT plan signed in to inline, a Gemini key, the free models, this Mac; the other keys under
/// More options), and it greets you in the main chat. Every
/// device that runs a first run shows it: the Mac in Host mode, the first device on a container, a hosted assistant
/// after its purchase.
/// No macOS permissions are asked here: each is asked when a task first needs it (a mac_access card before
/// macOS would prompt, design §13; the browser's own card for Chrome). The greeting is also the model check: a model that doesn't
/// answer brings you back to the choice with the reason. Not asked: the user's name and the passcode (both
/// optional, in Settings; the passcode only locks the app).
public struct FirstRunView: View {
    let session: Session
    @State private var step = Step.name
    /// The name typed (Continue saves it) and the last suggestion (Skip keeps it).
    @State private var name = ""
    @State private var suggestion = ""
    @State private var drawing = false
    @State private var savingName = false
    /// A server from before generated names has no suggestions: Another name isn't offered.
    @State private var canDraw = true
    @Environment(\.museAssistants) private var assistants
    /// This Mac's own first run: a private server can be bought instead (the Mac app sets it; nil elsewhere).
    @Environment(\.museUseHosted) private var useHosted
    /// The private server page is open over it.
    @State private var buying = false
    @State private var choice = ModelChoice()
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

    /// The name, then how it thinks (free, a plan, this Mac), then, for a plan, which one ("Connect your plan").
    enum Step { case name, choose, plan }

    /// The provider picked on "Connect your plan" (its radio), and whether its sign-in or key fields are open under it.
    @State private var open: ModelProvider?
    @State private var connecting = false
    /// Reconnect on a plan KrewBot already holds: its sign-in runs again.
    @State private var reconnecting = false
    /// The plans KrewBot holds, and Claude Code's and Codex's sign-ins on this Mac (empty from an older server).
    @State private var found = SignInsFound()
    /// More providers is open; what it picked joins the list.
    @State private var more = false
    @State private var extra: ModelProvider?
    /// Picked under More options and not a built-in provider: another of OpenCode's, or a model server on this Mac.
    /// Selected while `open` is nil.
    @State private var pending: MoreEntry?
    /// More options: OpenCode's providers (nil until read, or from a server from before them), model servers found here.
    @State private var catalog: [OpenCodeIntegration]?
    @State private var servers: [LocalModelServer] = []
    /// The added row's key check, and the model picked from what it offers.
    @State private var keyText = ""
    @State private var checking = false
    @State private var keyResult: IntegrationKeyResult?
    @State private var keyError: String?
    @State private var models: [String] = []
    @State private var model: String?
    @State private var fastModel: String?
    /// Sharing conversations with the KrewBot team: opt in, unticked (decisions of 2026-11-19). Saved with the choice.
    @State private var share = false
    /// "Run on this Mac": not on a hosted assistant or a container, nor with a server from before it.
    private var local: LocalModelInfo? {
        LocalModelInfo.offers(.macLocal, in: session.info) && !session.isHosted ? session.info?.localModel : nil
    }
    /// "Connect your plan": the plans and Gemini, and what More providers added.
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
        .padding(compact ? 20 : 32)
        .modifier(FlowCard(on: !compact))
        .museCentered(width: 600)
        .background(MuseTheme.softGlow.opacity(0.5).ignoresSafeArea())
        .museAppearance()
        .museSession(session, pointer: pointer)
        .animation(.snappy, value: step)
        .animation(.easeInOut(duration: 0.35), value: busy)
        .task { startNaming() }
    }

    private var choosing: some View {
        // Compact after the first screen, so the card fits a small window without scrolling.
        VStack(spacing: step == .choose ? 16 : 22) {
            // The list needs the room: without the avatar, it and Continue fit a 700-point window.
            if step == .name { MuseAvatar(size: 84, mood: .happy).padding(.top, 8) }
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
                case .name:
                    VStack(spacing: 12) {
                        TextField("Name", text: $name)
                            .textFieldStyle(MuseFieldStyle())
                            .multilineTextAlignment(.center)
                            .font(.title3)
                            .autocorrectionDisabled()
                            .onSubmit { keepName() }
                            .accessibilityIdentifier("firstrun.name")
                        if canDraw {
                            Button("Another name", systemImage: "dice") { drawName() }
                                .buttonStyle(.borderless)
                                .disabled(drawing)
                                .accessibilityIdentifier("firstrun.anotherName")
                        }
                    }
                    .frame(maxWidth: 360)
                case .choose:
                    // One card of choices, the share switch in it (read when a choice is made).
                    VStack(spacing: 0) {
                        choiceRow("Use free models", "No account or subscription needed.", id: "firstrun.opencode-free") {
                            pickAndFinish(.opencodeFree)
                        }
                        Divider()
                        choiceRow("Use my AI subscription", "Claude, ChatGPT or Gemini", logos: ["claude", "openai", "gemini"], id: "firstrun.subscription") {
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
                        ShareCheckbox(on: $share).padding(14)
                    }
                    .background(MuseTheme.surface, in: RoundedRectangle(cornerRadius: MuseTheme.radius, style: .continuous))
                    .overlay(RoundedRectangle(cornerRadius: MuseTheme.radius, style: .continuous).strokeBorder(MuseTheme.line))
                case .plan:
                    VStack(alignment: .leading, spacing: 8) {
                        Text("Choose your AI provider").font(.callout.weight(.medium)).foregroundStyle(.secondary)
                        ScrollViewReader { proxy in
                            VStack(spacing: 0) {
                                ForEach(Array(plans.enumerated()), id: \.element) { i, p in
                                    if i > 0 { Divider() }
                                    planRow(p).id(p)
                                }
                                if let pending {
                                    Divider()
                                    pendingRow(pending)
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
                            Text("You can change this any time in Settings.").font(.caption).foregroundStyle(.secondary)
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
                                MoreOptions(entries: MoreEntry.all(catalog: catalog, servers: servers, keys: others)) { e in
                                    more = false
                                    if let p = e.provider {
                                        pending = nil
                                        extra = p
                                        select(p)
                                    } else {
                                        pending = e
                                        selectPending()
                                    }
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
                if now != SignInsFound() { found = now } // no answer: the plain lines
                if open == nil, pending == nil { select(plans.first { found.connected.contains($0.rawValue) } ?? .claudeSubscription) }
                async let list = try? session.integrations()
                async let local = session.detectLocalServers()
                (catalog, servers) = await (list, local)
            }
            .disabled(busy)
            .frame(maxWidth: 520)
            switch step {
            case .name:
                HStack(spacing: 12) {
                    Button("Skip") { skipName() }
                        .buttonStyle(MuseSecondaryButtonStyle())
                        .disabled(savingName || suggestion.isEmpty)
                        .accessibilityIdentifier("firstrun.skipName")
                    Spacer()
                    Button("Continue") { keepName() }
                        .buttonStyle(MusePrimaryButtonStyle())
                        .keyboardShortcut(.defaultAction)
                        .disabled(savingName || drawing || !Self.validName(name))
                        .accessibilityIdentifier("firstrun.keepName")
                }
                .frame(maxWidth: 520)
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
            case .choose:
                HStack {
                    Button("Back") { withAnimation { step = .name } }.buttonStyle(MuseSecondaryButtonStyle())
                    Spacer()
                }
                .frame(maxWidth: 520)
            case .plan:
                VStack(spacing: 10) {
                    // One button for the picked provider: Connect (its sign-in or key, under its row), then Next.
                    Button { planAction() } label: { Text(planLabel).frame(maxWidth: .infinity) }
                        .buttonStyle(MusePrimaryButtonStyle())
                        .keyboardShortcut(.defaultAction)
                        .disabled((open == nil && pending == nil) || busy || (connecting && !planReady))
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
        open = p
        finish()
    }

    /// A provider picked on "Connect your plan": its radio; Connect opens its sign-in or fields.
    private func select(_ p: ModelProvider) {
        guard open != p else { return }
        error = nil
        reconnecting = false
        connecting = false
        choice.pick(p)
        open = p
    }

    /// KrewBot already holds this plan's sign-in (it's the one in use): Next keeps it, Reconnect signs in again.
    private func holds(_ p: ModelProvider) -> Bool { found.connected.contains(p.rawValue) && !(open == p && reconnecting) }

    /// The picked provider is ready: held already, or its key filled in.
    private var planReady: Bool {
        if open == nil, let pending {
            return connecting && model != nil && (pending.server != nil || keyResult?.ok == true)
        }
        guard let open else { return false }
        return holds(open) || (connecting && open != .claudeSubscription && open != .chatgptSubscription && choice.isComplete)
    }

    private func planAction() {
        if open == nil, let pending {
            if planReady { return finishPending(pending) }
            // A server that isn't running: look again (started meanwhile).
            if pending.server == nil, pending.integration == nil { return recheck(pending) }
            if let s = pending.server, models.isEmpty { models = s.models; model = s.models.first }
            connecting = true
            return
        }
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
        case .claudeSubscription, .chatgptSubscription: return Self.planLine(p, found: found, here: session.thisDeviceIsHost)
        case .google: return "API key · free tier from Google AI Studio"
        case .modelServer: return "A server you run, OpenAI-compatible"
        default: return "API key"
        }
    }

    /// A row of the first card: icon or logos, title and line, a chevron.
    private func choiceRow(_ title: String, _ line: String, symbol: String? = nil, logos: [String] = [], id: String,
                           caution: String? = nil, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            HStack(spacing: 14) {
                if let symbol { choiceIcon(symbol: symbol, size: 32) }
                VStack(alignment: .leading, spacing: 3) {
                    Text(title).font(MuseTheme.headline)
                    Text(line).font(.callout).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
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

    /// A row of "Connect your plan": a radio, the logo, name and line; Connected and Reconnect when KrewBot holds it.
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
                if connected {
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
            }
            if picked, connecting, !holds(p) {
                VStack(alignment: .leading, spacing: 10) {
                    if p != .claudeSubscription, p != .chatgptSubscription, p != .modelServer, let url = keyURL(p) {
                        Link(destination: url) { Label("Get a \(title(p)) key", systemImage: "arrow.up.right.square") }.font(.callout)
                    }
                    ModelFields(choice: $choice, storage: session.keyStorageNote, session: session, onSignedIn: { finish(signedIn: true) }, simple: true)
                }
                .textFieldStyle(MuseFieldStyle())
            }
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 12)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(picked ? MuseTheme.wash : .clear)
    }

    private var planLabel: String {
        if planReady { return "Next" }
        if open == nil, let pending, pending.server == nil, pending.integration == nil { return "Check again" }
        return "Connect"
    }

    /// The row added from More options, picked (its radio): its flow resets.
    private func selectPending() {
        open = nil
        connecting = false
        error = nil
        keyText = ""
        keyResult = nil
        keyError = nil
        models = []
        model = nil
        fastModel = nil
    }

    /// Ollama or LM Studio wasn't running: look again, and use it if it is now.
    private func recheck(_ e: MoreEntry) {
        Task {
            servers = await session.detectLocalServers()
            if let s = servers.first(where: { $0.kind == e.id }) {
                pending = MoreEntry.server(s)
                selectPending()
            } else {
                error = "\(e.name) isn't running on this Mac yet."
            }
        }
    }

    /// The key typed for an integration: checked by the server (a tiny request), kept by OpenCode when it works.
    private func checkKey(_ i: OpenCodeIntegration) {
        checking = true
        keyResult = nil
        keyError = nil
        Task {
            defer { checking = false }
            do {
                let r = try await session.setIntegrationKey(i.id, key: keyText.trimmingCharacters(in: .whitespacesAndNewlines))
                keyResult = r
                if !r.ok { keyError = r.error ?? "That key didn't work." }
                if r.ok {
                    models = r.models.map(\.id)
                    model = r.model ?? models.first
                    fastModel = r.fastModel
                }
            } catch {
                keyError = error.localizedDescription
            }
        }
    }

    /// Next on the added row: its model set (a model server's address first), then the greeting.
    private func finishPending(_ e: MoreEntry) {
        Task {
            do {
                if let s = e.server {
                    try await session.setLocalModelServer(url: s.url, key: nil)
                    try await session.setModel(.modelServer, token: nil, model: model)
                } else if let i = e.integration {
                    try await session.setModel(.opencodeIntegration, token: nil, model: model, fastModel: fastModel, integration: i.id)
                }
                finish(signedIn: true)
            } catch {
                self.error = error.localizedDescription
            }
        }
    }

    /// Where to get a key for a built-in provider (the catalog's, else the best-known console).
    private func keyURL(_ p: ModelProvider) -> URL? {
        let fromCatalog = catalog?.first { $0.builtIn == p.rawValue }?.keyUrl
        let known: [ModelProvider: String] = [.google: "https://aistudio.google.com/apikey", .anthropic: "https://console.anthropic.com/settings/keys",
                                              .openai: "https://platform.openai.com/api-keys", .openrouter: "https://openrouter.ai/keys"]
        return (fromCatalog ?? known[p]).flatMap(URL.init(string:))
    }

    private func modelPicker() -> some View {
        Picker("Model", selection: $model) {
            ForEach(models, id: \.self) { Text($0).tag(Optional($0)) }
        }
        .pickerStyle(.menu)
        .accessibilityIdentifier("firstrun.model")
    }

    /// The row added from More options: its radio, then (picked and connecting) a plan's sign-in, a key's check, or a
    /// server's model.
    private func pendingRow(_ e: MoreEntry) -> some View {
        let picked = open == nil
        return VStack(alignment: .leading, spacing: 10) {
            Button { if !picked { selectPending() } } label: {
                HStack(spacing: 12) {
                    Image(systemName: picked ? "largecircle.fill.circle" : "circle")
                        .font(.title3).foregroundStyle(picked ? AnyShapeStyle(MuseTheme.accent) : AnyShapeStyle(.tertiary))
                    ProviderLogo(id: e.logo, name: e.name, size: 28)
                    VStack(alignment: .leading, spacing: 2) {
                        Text(e.name).font(MuseTheme.headline)
                        Text(e.line).font(.callout).foregroundStyle(.secondary)
                    }
                    Spacer(minLength: 0)
                }
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityIdentifier("firstrun.provider.\(e.id)")
            if picked, connecting {
                if let i = e.integration, i.kind == .plan {
                    SignInPanel(session: session, provider: .opencodeIntegration, onSignedIn: { finish(signedIn: true) }, startsAtOnce: true,
                                integration: i.id, method: i.methods.first { $0.kind == .plan }?.id, name: i.name)
                } else if let i = e.integration {
                    VStack(alignment: .leading, spacing: 8) {
                        if let url = i.keyUrl.flatMap(URL.init(string:)) {
                            Link(destination: url) { Label("Get a \(i.name) key", systemImage: "arrow.up.right.square") }.font(.callout)
                        }
                        HStack(spacing: 8) {
                            SecureField("Paste an API key", text: $keyText)
                                .textFieldStyle(MuseFieldStyle())
                                .onSubmit { if keyText.count >= 8 { checkKey(i) } }
                                .accessibilityIdentifier("firstrun.key")
                            PasteButton(payloadType: String.self) { keyText = $0.first ?? "" }
                                .labelStyle(.iconOnly)
                            Button(checking ? "Checking…" : "Check") { checkKey(i) }
                                .buttonStyle(MuseSecondaryButtonStyle())
                                .disabled(keyText.trimmingCharacters(in: .whitespaces).count < 8 || checking)
                                .accessibilityIdentifier("firstrun.checkKey")
                        }
                        if let r = keyResult, r.ok {
                            Label("The key works: \(r.models.count) models", systemImage: "checkmark.circle.fill")
                                .font(.callout).foregroundStyle(MuseTheme.sage)
                            modelPicker()
                        }
                        if let keyError {
                            Text(keyError).font(.callout).foregroundStyle(MuseTheme.danger).fixedSize(horizontal: false, vertical: true)
                        }
                        Text("The key stays on this Mac, with KrewBot's model engine, and is never given to the assistant.")
                            .font(.caption).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
                    }
                } else if e.server != nil {
                    modelPicker()
                }
            }
            if picked, e.server == nil, e.integration == nil {
                Text("Start \(e.name) on this Mac, then press Check again.").font(.caption).foregroundStyle(.secondary)
            }
        }
        .padding(.horizontal, 14).padding(.vertical, 12)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(picked ? MuseTheme.wash : .clear)
    }

    /// A choice's icon: a symbol (a gift for the free models, a Mac).
    private func choiceIcon(symbol: String, size: CGFloat) -> some View {
        Image(systemName: symbol).font(.system(size: size * 0.48)).foregroundStyle(MuseTheme.glow)
            .frame(width: size, height: size).background(MuseTheme.wash, in: RoundedRectangle(cornerRadius: size * 0.28, style: .continuous))
    }

    private var heading: String {
        switch step {
        // On the Mac running the assistant this is the first screen of all (no Host / Connect choice for now).
        case .name: session.thisDeviceIsHost ? "Welcome to KrewBot" : "Meet your assistant"
        case .choose: "Choose your AI"
        case .plan: "Connect your plan"
        }
    }

    private var subtitle: String {
        switch step {
        case .name: session.thisDeviceIsHost
            ? "A personal assistant for your mail, calendar, the web and your Mac. To set it up here, start with its name: keep this one, type another, or draw again. You can rename it any time in Settings."
            : "This is its name: keep it, type another, or draw again. You can rename it any time in Settings."
        case .choose: session.thisDeviceIsHost
            ? "Choose the AI it thinks with. You can change it any time in Settings."
            : "Your assistant thinks with the AI you choose. You can change it any time in Settings."
        case .plan: "Sign in once. Your assistant uses your plan."
        }
    }

    // MARK: - The name

    /// The names of this device's other assistants (its switcher) and of the account's: a suggestion is never one of them.
    private var otherNames: [String] {
        let mine = session.credentials.relay?.aid
        let here = (assistants?.sessions ?? []).filter { $0 !== session }.map { $0.info?.assistantName ?? $0.credentials.name }
        let account = (KrewBotAccount.shared.status?.hostedAssistants ?? []).filter { $0.aid != mine }.compactMap(\.name)
        return here + account
    }

    /// A name the field can be saved with: 1 to 60 characters once trimmed (settings.json's limit).
    static func validName(_ name: String) -> Bool {
        let n = name.trimmingCharacters(in: .whitespacesAndNewlines)
        return !n.isEmpty && n.count <= 60
    }

    /// The same name as another assistant's, ignoring case and spaces at the ends.
    static func clashes(_ name: String, with others: [String]) -> Bool {
        let key = { (s: String) in s.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() }
        return others.contains { key($0) == key(name) }
    }

    /// The assistant's generated name in the field; drawn again while another assistant here or on the account has it.
    private func startNaming() {
        guard suggestion.isEmpty, let current = session.info?.assistantName else { return }
        suggestion = current
        name = current
        if Self.clashes(current, with: otherNames) { drawName() }
    }

    /// Another name (never the one shown, nor another assistant's).
    private func drawName() {
        guard !drawing else { return }
        drawing = true
        Task {
            defer { drawing = false }
            var avoid = otherNames + [name, suggestion]
            for _ in 0..<3 {
                guard let next = try? await session.suggestAssistantName(avoid: avoid) else {
                    canDraw = false // a server from before generated names
                    return
                }
                if !Self.clashes(next, with: otherNames) {
                    suggestion = next
                    name = next
                    return
                }
                avoid.append(next)
            }
        }
    }

    /// Continue: the typed name, saved when it's not what the assistant has already.
    private func keepName() {
        guard Self.validName(name) else { return }
        saveName(name.trimmingCharacters(in: .whitespacesAndNewlines))
    }

    /// Skip: the suggestion stays (saved when it was drawn here).
    private func skipName() {
        guard !suggestion.isEmpty else { return }
        name = suggestion
        saveName(suggestion)
    }

    private func saveName(_ chosen: String) {
        guard !savingName else { return }
        error = nil
        guard chosen != session.info?.assistantName else { return withAnimation { step = .choose } }
        savingName = true
        Task {
            defer { savingName = false }
            do {
                try await session.setAssistantName(chosen)
                suggestion = chosen // back on this step, Skip keeps what was saved
                withAnimation { step = .choose }
            } catch {
                self.error = error.localizedDescription
            }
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

/// One entry of More options: a built-in provider (`provider`), another of OpenCode's (`integration`), or a model
/// server on this Mac (`server` when it's running).
struct MoreEntry: Hashable, Identifiable {
    enum Group: String, CaseIterable { case plans = "Other plans", coding = "Coding plans", keys = "API keys", local = "On this Mac or your network" }
    var id: String
    var name: String
    var line: String
    var group: Group
    var logo: String
    var provider: ModelProvider?
    var integration: OpenCodeIntegration?
    var server: LocalModelServer?

    static func server(_ s: LocalModelServer) -> MoreEntry {
        MoreEntry(id: s.kind, name: s.name, line: "Running on this Mac · \(s.models.count) model\(s.models.count == 1 ? "" : "s")",
                  group: .local, logo: s.kind, server: s)
    }

    static func all(catalog: [OpenCodeIntegration]?, servers: [LocalModelServer], keys: [ModelProvider]) -> [MoreEntry] {
        let builtIn = keys.filter { $0 != .modelServer }.map {
            MoreEntry(id: $0.rawValue, name: $0.label, line: "API key", group: .keys, logo: $0.logo, provider: $0)
        }
        let others = (catalog ?? []).filter { $0.builtIn == nil }
        let plans = others.filter { $0.kind == .plan }.map {
            MoreEntry(id: $0.id, name: $0.name, line: $0.methods.first { $0.kind == .plan }?.label ?? "Sign in with your account",
                      group: .plans, logo: $0.id, integration: $0)
        }
        let coding = others.filter { $0.kind == .key && $0.subscription }.map {
            MoreEntry(id: $0.id, name: $0.name, line: "Plan key", group: .coding, logo: $0.id, integration: $0)
        }
        let more = others.filter { $0.kind == .key && !$0.subscription }.map {
            MoreEntry(id: $0.id, name: $0.name, line: "API key", group: .keys, logo: $0.id, integration: $0)
        }
        var local = [("ollama", "Ollama"), ("lmstudio", "LM Studio")].map { kind, name in
            servers.first { $0.kind == kind }.map(server) ?? MoreEntry(id: kind, name: name, line: "Not running on this Mac", group: .local, logo: kind)
        }
        if keys.contains(.modelServer) {
            local.append(MoreEntry(id: "model-server", name: "Your model server", line: "Any OpenAI-compatible address", group: .local,
                                   logo: "model-server", provider: .modelServer))
        }
        return plans + coding + builtIn + more + local
    }
}

/// More options: every other way to a model, by kind, found by name.
private struct MoreOptions: View {
    let entries: [MoreEntry]
    let pick: (MoreEntry) -> Void
    @State private var query = ""
    @Environment(\.dismiss) private var dismiss
    /// Shown before searching: the best known of the long lists (OpenCode lists about 300 keys and 20 coding plans).
    private static let first: [MoreEntry.Group: Int] = [.keys: 12, .coding: 6]

    private func shown(_ g: MoreEntry.Group) -> [MoreEntry] {
        let q = query.trimmingCharacters(in: .whitespaces)
        let all = entries.filter { $0.group == g && (q.isEmpty || $0.name.localizedCaseInsensitiveContains(q)) }
        guard q.isEmpty, let n = Self.first[g] else { return all }
        return Array(all.prefix(n))
    }

    private func hidden(_ g: MoreEntry.Group) -> Int {
        query.isEmpty ? max(0, entries.filter { $0.group == g }.count - shown(g).count) : 0
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            HStack {
                Text("More options").font(MuseTheme.headline)
                Spacer()
                Button("Cancel") { dismiss() }.buttonStyle(.borderless)
            }
            TextField("Search providers", text: $query)
                .textFieldStyle(MuseFieldStyle())
                .autocorrectionDisabled()
                .accessibilityIdentifier("firstrun.moreOptions.search")
            ScrollView {
                VStack(alignment: .leading, spacing: 14) {
                    ForEach(MoreEntry.Group.allCases, id: \.self) { g in
                        let list = shown(g)
                        if !list.isEmpty {
                            VStack(alignment: .leading, spacing: 6) {
                                Text(g.rawValue).font(.caption.weight(.semibold)).foregroundStyle(.secondary)
                                VStack(spacing: 0) {
                                    ForEach(Array(list.enumerated()), id: \.element.id) { i, e in
                                        if i > 0 { Divider() }
                                        Button { pick(e) } label: {
                                            HStack(spacing: 12) {
                                                ProviderLogo(id: e.logo, name: e.name, size: 26)
                                                VStack(alignment: .leading, spacing: 1) {
                                                    Text(e.name).font(.body.weight(.semibold))
                                                    Text(e.line).font(.caption).foregroundStyle(.secondary)
                                                }
                                                Spacer(minLength: 0)
                                                Image(systemName: "chevron.right").font(.footnote.weight(.semibold)).foregroundStyle(.tertiary)
                                            }
                                            .padding(.horizontal, 12).padding(.vertical, 9)
                                            .contentShape(Rectangle())
                                        }
                                        .buttonStyle(.plain)
                                        .accessibilityIdentifier("firstrun.provider.\(e.id)")
                                    }
                                }
                                .museCard(padding: 0)
                                if hidden(g) > 0 {
                                    Text("\(hidden(g)) more: search by name.").font(.caption).foregroundStyle(.secondary)
                                }
                            }
                        }
                    }
                    if MoreEntry.Group.allCases.allSatisfy({ shown($0).isEmpty }) {
                        Text("Nothing matches.").font(.callout).foregroundStyle(.secondary)
                    }
                }
            }
        }
        .padding(20)
        .frame(minWidth: 420, minHeight: 520)
        #if os(iOS)
        .presentationDetents([.large])
        #endif
    }
}

/// A provider's logo: its own when the app has one (or a tile it draws), else its initial on a quiet tile.
private struct ProviderLogo: View {
    let id: String
    let name: String
    var size: CGFloat = 28
    private static let drawn: Set = ["gemini", "openrouter", "opencode", "mac-local", "model-server"]

    var body: some View {
        if ConnectionIcon.logo(id) != nil || Self.drawn.contains(id) {
            ConnectionIcon(id: id, size: size)
        } else {
            RoundedRectangle(cornerRadius: size * 0.23, style: .continuous)
                .fill(MuseTheme.wash)
                .overlay(Text(name.prefix(1).uppercased()).font(.system(size: size * 0.5, weight: .semibold)).foregroundStyle(.secondary))
                .overlay(RoundedRectangle(cornerRadius: size * 0.23, style: .continuous).strokeBorder(MuseTheme.line))
                .frame(width: size, height: size)
                .accessibilityHidden(true)
        }
    }
}

/// "Share my conversations…", unticked: a checkbox on both devices (iOS has no checkbox control).
private struct ShareCheckbox: View {
    @Binding var on: Bool

    var body: some View {
        Button { on.toggle() } label: {
            HStack(alignment: .top, spacing: 10) {
                Image(systemName: on ? "checkmark.square.fill" : "square")
                    .font(.title3)
                    .foregroundStyle(on ? MuseTheme.accent : Color.secondary)
                VStack(alignment: .leading, spacing: 2) {
                    Text("Share my conversations to help improve KrewBot").font(.callout.weight(.medium))
                    Text("Sent to the KrewBot team with secrets and personal details like names, emails and phone numbers hidden. You can change this any time in Settings.")
                        .font(.caption).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
                }
                Spacer(minLength: 0)
            }
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityElement(children: .combine)
        .accessibilityAddTraits(on ? [.isButton, .isSelected] : .isButton)
        .accessibilityIdentifier("firstrun.share")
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
