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

    enum Step { case name, choose }

    /// The row picked in the list: a plan's sign-in or a key's fields open in it.
    @State private var open: ModelProvider?
    /// Reconnect on a plan KrewBot already holds: its sign-in runs again.
    @State private var reconnecting = false
    /// The plans KrewBot holds, and Claude Code's and Codex's sign-ins on this Mac (empty from an older server).
    @State private var found = SignInsFound()
    /// More options is open; what it picked shows as a row of the list.
    @State private var more = false
    @State private var extra: ModelProvider?
    /// Sharing conversations with the KrewBot team: opt in, unticked (decisions of 2026-11-19). Saved with the choice.
    @State private var share = false
    /// "Run on this Mac": not on a hosted assistant or a container, nor with a server from before it.
    private var local: LocalModelInfo? {
        LocalModelInfo.offers(.macLocal, in: session.info) && !session.isHosted ? session.info?.localModel : nil
    }
    /// The list, in order; what More options picked last.
    private var rows: [ModelProvider] {
        [.claudeSubscription, .chatgptSubscription, .google, .opencodeFree] + (local == nil ? [] : [.macLocal]) + (extra.map { [$0] } ?? [])
    }
    /// More options: the other API keys, and a model server where one can be used.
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
                    // A row opened (one added from More options lands last): scrolled into view with its fields.
                    ScrollViewReader { proxy in
                        VStack(spacing: 10) {
                            ForEach(rows, id: \.self) { row($0).id($0) }
                        }
                        .onChange(of: open) { _, p in
                            guard let p else { return }
                            withAnimation { proxy.scrollTo(p, anchor: .center) }
                        }
                    }
                    Button("More options") { more = true }
                        .buttonStyle(.plain).font(.callout).foregroundStyle(MuseTheme.accent).frame(maxWidth: .infinity).frame(minHeight: 44)
                        .accessibilityIdentifier("firstrun.moreOptions")
                        .sheet(isPresented: $more) {
                            MoreOptions(providers: others) { p in
                                more = false
                                extra = p
                                select(p)
                            }
                            .museAppearance()
                        }
                    ShareCheckbox(on: $share).padding(.top, 4)
                }
            }
            .task(id: step) {
                guard step == .choose else { return }
                let now = await session.signInsFound()
                if now != SignInsFound() { found = now } // no answer: the plain lines
            }
            .disabled(busy)
            .frame(maxWidth: 520)
            if step == .name {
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
            } else {
                HStack(spacing: 12) {
                    Button("Back") { withAnimation { step = .name } }
                        .buttonStyle(MuseSecondaryButtonStyle())
                        .disabled(busy)
                    Spacer()
                    // Read when it's pressed, so the share box under the list counts on every row.
                    Button("Continue") { if let open { finish(signedIn: holds(open)) } }
                        .buttonStyle(MusePrimaryButtonStyle())
                        .keyboardShortcut(.defaultAction)
                        .disabled(!canContinue || busy)
                        .accessibilityIdentifier("firstrun.continue")
                }
                .frame(maxWidth: 520)
            }
        }
    }

    /// A row picked: its sign-in or fields open in it (a plan's sign-in starts at once); Continue finishes.
    private func select(_ p: ModelProvider) {
        error = nil
        reconnecting = false
        choice.pick(p)
        open = p
    }

    /// KrewBot already holds this plan's sign-in (it's the one in use): Continue keeps it, Reconnect signs in again.
    private func holds(_ p: ModelProvider) -> Bool { found.connected.contains(p.rawValue) && !(open == p && reconnecting) }

    private var canContinue: Bool {
        guard let open else { return false }
        return holds(open) || choice.isComplete
    }

    private func title(_ p: ModelProvider) -> String {
        switch p {
        case .claudeSubscription: "Claude"
        case .chatgptSubscription: "ChatGPT"
        case .google: "Gemini"
        case .opencodeFree: "Free models"
        default: p.label
        }
    }

    /// A plan row's second line: on the Mac running KrewBot (`here`), what's already signed in there; else what tapping does.
    static func planLine(_ p: ModelProvider, found: SignInsFound, here: Bool) -> String {
        if p == .chatgptSubscription {
            return here && found.codex == true ? "Codex on this Mac is signed in with ChatGPT" : "Sign in with your ChatGPT Plus or Pro plan"
        }
        guard here, let c = found.claudeCode else { return "Sign in with your Claude plan" }
        let plan = c.plan.map { " (\($0) plan)" } ?? ""
        return c.email.map { "Claude Code on this Mac: \($0)\(plan)" } ?? "Claude Code on this Mac is signed in\(plan)"
    }

    private func detail(_ p: ModelProvider) -> String {
        switch p {
        case .claudeSubscription, .chatgptSubscription: return Self.planLine(p, found: found, here: session.thisDeviceIsHost)
        case .google: return "Use a Google Gemini API key"
        case .opencodeFree: return "No account needed."
        case .macLocal: return local?.pitch ?? ""
        case .modelServer: return "A server you run, OpenAI-compatible"
        default: return "Use an API key"
        }
    }

    /// One row of the list: picked, it opens its sign-in or fields. `firstrun.<id>` for the rows the first run had before.
    private func row(_ p: ModelProvider) -> some View {
        let picked = open == p, connected = found.connected.contains(p.rawValue)
        let off = p == .macLocal && local?.available == false
        return VStack(alignment: .leading, spacing: 12) {
            HStack(spacing: 10) {
                Button { select(p) } label: {
                    HStack(spacing: 14) {
                        if p == .opencodeFree || p == .macLocal {
                            choiceIcon(symbol: p == .macLocal ? "laptopcomputer" : "gift", size: 32)
                        } else {
                            ConnectionIcon(id: p.logo, size: 32)
                        }
                        VStack(alignment: .leading, spacing: 3) {
                            Text(title(p)).font(MuseTheme.headline).fixedSize(horizontal: false, vertical: true)
                            if connected {
                                Label("Connected", systemImage: "checkmark.circle.fill").font(.callout).foregroundStyle(MuseTheme.sage)
                            } else {
                                Text(detail(p)).font(.callout).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
                            }
                            // The long privacy note once it's picked, so the closed list stays short.
                            if p == .opencodeFree, picked {
                                Text(ModelProvider.freeModelsNote).font(.caption).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
                            }
                            if p == .macLocal, let caution = local?.cautionNote { LocalModelCaution(text: caution).padding(.top, 2) }
                        }
                        .layoutPriority(1)
                        Spacer(minLength: 0)
                        if !connected {
                            Image(systemName: picked ? "checkmark.circle.fill" : "chevron.right")
                                .font(picked ? .title3 : .footnote.weight(.semibold))
                                .foregroundStyle(picked ? AnyShapeStyle(MuseTheme.accent) : AnyShapeStyle(.tertiary))
                        }
                    }
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .disabled(off)
                .accessibilityAddTraits(picked ? .isSelected : [])
                .accessibilityIdentifier(p == .opencodeFree || p == .macLocal ? "firstrun.\(p.rawValue)" : "firstrun.provider.\(p.rawValue)")
                if connected {
                    Button("Reconnect") {
                        select(p)
                        reconnecting = true
                    }
                    .buttonStyle(.borderless)
                    .accessibilityIdentifier("firstrun.reconnect.\(p.rawValue)")
                }
            }
            // A plan's sign-in (starting at once) or a key's fields; the free models and this Mac need nothing more.
            if picked, !holds(p), p != .opencodeFree, p != .macLocal {
                VStack(alignment: .leading, spacing: 10) {
                    ModelFields(choice: $choice, storage: session.keyStorageNote, session: session, onSignedIn: { finish(signedIn: true) }, simple: true)
                }
                .textFieldStyle(MuseFieldStyle())
            }
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 12)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(MuseTheme.surface, in: RoundedRectangle(cornerRadius: MuseTheme.radius, style: .continuous))
        .overlay(RoundedRectangle(cornerRadius: MuseTheme.radius, style: .continuous)
            .strokeBorder(picked ? MuseTheme.accent : MuseTheme.line, lineWidth: picked ? 1.5 : 1))
        .opacity(off ? 0.5 : 1)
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
                step = .choose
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
