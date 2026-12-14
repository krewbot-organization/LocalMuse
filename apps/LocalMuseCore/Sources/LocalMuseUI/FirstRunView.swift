import LocalMuseCore
import SwiftUI

/// The first run (decisions of 2026-11-07, kept as short as possible 2026-11-12 and 2026-11-14): the assistant's name
/// (its generated name in an editable field, Another name to draw again, Skip keeps it), then choose the AI
/// (free models with no account, or your own subscription, then its key), and it greets you in the main chat. Every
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

    enum Step { case name, choose, model }

    /// The free models or this Mac were picked on the first screen: nothing more to choose (no model step).
    @State private var free = false
    /// Sharing conversations with the KrewBot team: opt in, unticked (decisions of 2026-11-19). Saved with the choice.
    @State private var share = false
    /// "Run on this Mac", the third choice: not on a hosted assistant or a container, nor with a server from before it.
    private var local: LocalModelInfo? {
        LocalModelInfo.offers(.macLocal, in: session.info) && !session.isHosted ? session.info?.localModel : nil
    }
    private var steps: [Step] {
        [.name, .choose] + (free ? [] : [.model])
    }

    public init(session: Session) { self.session = session }
    /// A later step first (tests render it).
    init(session: Session, step: Step) {
        self.session = session
        _step = State(initialValue: step)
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
        VStack(spacing: step == .model ? 16 : 22) {
            MuseAvatar(size: step == .model ? 52 : 84, mood: .happy)
                .padding(.top, step == .model ? 0 : 8)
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
                    if compact {
                        VStack(alignment: .leading, spacing: 12) {
                            aiRow(.opencodeFree, logos: [], "Use free models", "No account needed.", note: ModelProvider.freeModelsNote)
                            aiRow(.claudeSubscription, logos: ["claude", "openai"], "Use my subscription", "Claude or ChatGPT, or an API key.")
                            if let local { aiRow(.macLocal, logos: [], ModelProvider.macLocal.label, local.pitch, caution: local.cautionNote, symbol: "laptopcomputer", off: !local.available) }
                        }
                    } else {
                        HStack(alignment: .top, spacing: 14) {
                            aiChoice(.opencodeFree, logos: [], "Use free models", "No account or subscription needed.", note: ModelProvider.freeModelsNote)
                            aiChoice(.claudeSubscription, logos: ["claude", "openai"], "Use my AI subscription", "Claude or ChatGPT, or an API key.")
                            if let local { aiChoice(.macLocal, logos: [], ModelProvider.macLocal.label, local.pitch, caution: local.cautionNote, symbol: "laptopcomputer", off: !local.available) }
                        }
                        .fixedSize(horizontal: false, vertical: true)
                    }
                    ShareCheckbox(on: $share).padding(.top, 4)
                case .model:
                    // Plain, rounded fields (not a grouped Form, which on the Mac shows each field's label beside
                    // the text): the card hugs its content and a placeholder disappears as you type.
                    VStack(alignment: .leading, spacing: 10) { ModelFields(choice: $choice, storage: nil, session: session, onSignedIn: { finish(signedIn: true) }, simple: true) }
                        .textFieldStyle(MuseFieldStyle())
                        .frame(maxWidth: .infinity, alignment: .leading)
                }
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
                    Button("Back") { withAnimation { step = back } }
                        .buttonStyle(MuseSecondaryButtonStyle())
                        .disabled(busy)
                    Spacer()
                    switch step {
                    case .model:
                        Button(steps.last == .model ? "Finish" : "Continue") { error = nil; advance() }
                            .buttonStyle(MusePrimaryButtonStyle())
                            .keyboardShortcut(.defaultAction)
                            .disabled(!choice.isComplete || busy)
                    default:
                        EmptyView()
                    }
                }
                .frame(maxWidth: 520)
            }
        }
    }

    /// What picking a choice does: free models need no key, so it's done (the greeting); a subscription goes
    /// on to its key.
    private func pick(_ provider: ModelProvider) {
        error = nil
        choice.provider = provider
        free = provider == .opencodeFree || provider == .macLocal
        if free {
            finish()
        } else {
            withAnimation { step = .model }
        }
    }

    /// A choice's icon: a symbol (a gift for the free models, a Mac), else the companies whose plans or keys work here.
    @ViewBuilder private func choiceIcon(_ logos: [String], symbol: String = "gift", size: CGFloat, overlap: Bool = false) -> some View {
        if logos.isEmpty {
            Image(systemName: symbol).font(.system(size: size * 0.48)).foregroundStyle(MuseTheme.glow)
                .frame(width: size, height: size).background(MuseTheme.wash, in: RoundedRectangle(cornerRadius: size * 0.28, style: .continuous))
        } else {
            HStack(spacing: overlap ? -size * 0.12 : 6) { ForEach(logos, id: \.self) { ConnectionIcon(id: $0, size: size) } }
        }
    }

    /// One choice as a full-width row (iPhone); its note sits under the row. `off`: greyed, its detail says why.
    private func aiRow(_ provider: ModelProvider, logos: [String], _ title: String, _ detail: String, note: String? = nil,
                       caution: String? = nil, symbol: String = "gift", off: Bool = false) -> some View {
        VStack(alignment: .leading, spacing: 6) {
            Button { pick(provider) } label: {
                HStack(spacing: 14) {
                    choiceIcon(logos, symbol: symbol, size: 32, overlap: true).frame(width: 60, alignment: .leading)
                    VStack(alignment: .leading, spacing: 3) {
                        Text(title).font(MuseTheme.headline).fixedSize(horizontal: false, vertical: true)
                        Text(detail).font(.callout).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
                        if let caution { LocalModelCaution(text: caution).padding(.top, 2) }
                    }
                    .layoutPriority(1)
                    Spacer(minLength: 0)
                    Image(systemName: "chevron.right").font(.footnote.weight(.semibold)).foregroundStyle(.tertiary)
                }
                .padding(.horizontal, 14)
                .padding(.vertical, 12)
                .frame(maxWidth: .infinity, alignment: .leading)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .museCard(padding: 0)
            .disabled(off)
            .opacity(off ? 0.5 : 1)
            .accessibilityIdentifier("firstrun.\(provider.rawValue)")
            if let note {
                Text(note).font(.caption).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true).padding(.horizontal, 6)
            }
        }
    }

    /// One of the two big choices on the first screen, like the Mac app's Host / Connect choice.
    private func aiChoice(_ provider: ModelProvider, logos: [String], _ title: String, _ detail: String, note: String? = nil,
                          caution: String? = nil, symbol: String = "gift", off: Bool = false) -> some View {
        Button { pick(provider) } label: {
            VStack(alignment: .leading, spacing: 10) {
                choiceIcon(logos, symbol: symbol, size: 50)
                Text(title).font(MuseTheme.headline)
                Text(detail).font(.callout).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
                // Said under this card only: it's about this choice.
                if let note { Text(note).font(.caption).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true) }
                if let caution { LocalModelCaution(text: caution) }
                Spacer(minLength: 0)
            }
            .padding(16)
            .frame(maxWidth: .infinity, minHeight: 150, alignment: .topLeading)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .museCard()
        .disabled(off)
        .opacity(off ? 0.5 : 1)
        .accessibilityIdentifier("firstrun.\(provider.rawValue)")
    }

    /// The next step, or the end: the last step finishes.
    private func advance() {
        guard let i = steps.firstIndex(of: step), i + 1 < steps.count else { return finish() }
        withAnimation { step = steps[i + 1] }
    }

    private var back: Step {
        guard let i = steps.firstIndex(of: step), i > 0 else { return .name }
        return steps[i - 1]
    }

    private var heading: String {
        switch step {
        // On the Mac running the assistant this is the first screen of all (no Host / Connect choice for now).
        case .name: session.thisDeviceIsHost ? "Welcome to KrewBot" : "Meet your assistant"
        case .choose: "Choose your AI"
        case .model: "Connect your subscription"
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
        // Where the key really lives (this Mac's Keychain, the host Mac's, or the server's encrypted store).
        case .model: session.keyStorageNote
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
                step = free ? .choose : .model
            }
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
