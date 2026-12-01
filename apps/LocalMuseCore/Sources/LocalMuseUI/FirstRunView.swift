import LocalMuseCore
import SwiftUI

/// The first run (decisions of 2026-11-07, kept as short as possible 2026-11-12 and 2026-11-14): choose the AI
/// (free models with no account, or your own subscription, then its key), and it greets you in the main chat.
/// No macOS permissions are asked here: each is asked when a task first needs it (a mac_access card before
/// macOS would prompt, design §13; the browser's own card for Chrome). The greeting is also the model check: a model that doesn't
/// answer brings you back to the choice with the reason. Not asked: the names and the passcode (both
/// optional, in Settings; the passcode only locks the app).
public struct FirstRunView: View {
    let session: Session
    @State private var step = Step.choose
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

    enum Step { case choose, model }

    /// The free tile was picked on the first screen (no model step).
    @State private var free = false
    /// Sharing conversations with the KrewBot team: opt in, unticked (decisions of 2026-11-19). Saved with the choice.
    @State private var share = false
    private var steps: [Step] {
        [.choose] + (free ? [] : [.model])
    }

    public init(session: Session) { self.session = session }

    public var body: some View {
        Group {
            // While the assistant writes its first hello (the model check): something to watch, not a spinner.
            if busy {
                GettingReady(free: free)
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
    }

    private var choosing: some View {
        // Compact after the first screen, so the card fits a small window without scrolling.
        VStack(spacing: step == .choose ? 22 : 16) {
            MuseAvatar(size: step == .choose ? 84 : 52, mood: .happy)
                .padding(.top, step == .choose ? 8 : 0)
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
            Group {
                switch step {
                case .choose:
                    if compact {
                        VStack(alignment: .leading, spacing: 12) {
                            aiRow(.opencodeFree, logos: [], "Use free models", "No account needed.", note: ModelProvider.freeModelsNote)
                            aiRow(.claudeSubscription, logos: ["claude", "openai"], "Use my subscription", "Claude or ChatGPT, or an API key.")
                        }
                    } else {
                        HStack(alignment: .top, spacing: 14) {
                            aiChoice(.opencodeFree, logos: [], "Use free models", "No account or subscription needed.", note: ModelProvider.freeModelsNote)
                            aiChoice(.claudeSubscription, logos: ["claude", "openai"], "Use my AI subscription", "Claude or ChatGPT, or an API key.")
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
            if let error { Text(error).font(.callout).foregroundStyle(MuseTheme.danger).multilineTextAlignment(.center).frame(maxWidth: 520) }
            if step != .choose {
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
        free = provider == .opencodeFree
        if provider == .opencodeFree {
            finish()
        } else {
            withAnimation { step = .model }
        }
    }

    /// A choice's icon: a gift for the free models, else the companies whose plans or keys work here.
    @ViewBuilder private func choiceIcon(_ logos: [String], size: CGFloat, overlap: Bool = false) -> some View {
        if logos.isEmpty {
            Image(systemName: "gift").font(.system(size: size * 0.48)).foregroundStyle(MuseTheme.glow)
                .frame(width: size, height: size).background(MuseTheme.wash, in: RoundedRectangle(cornerRadius: size * 0.28, style: .continuous))
        } else {
            HStack(spacing: overlap ? -size * 0.12 : 6) { ForEach(logos, id: \.self) { ConnectionIcon(id: $0, size: size) } }
        }
    }

    /// One choice as a full-width row (iPhone); its note sits under the row.
    private func aiRow(_ provider: ModelProvider, logos: [String], _ title: String, _ detail: String, note: String? = nil) -> some View {
        VStack(alignment: .leading, spacing: 6) {
            Button { pick(provider) } label: {
                HStack(spacing: 14) {
                    choiceIcon(logos, size: 32, overlap: true).frame(width: 60, alignment: .leading)
                    VStack(alignment: .leading, spacing: 3) {
                        Text(title).font(MuseTheme.headline).fixedSize(horizontal: false, vertical: true)
                        Text(detail).font(.callout).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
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
            .accessibilityIdentifier("firstrun.\(provider.rawValue)")
            if let note {
                Text(note).font(.caption).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true).padding(.horizontal, 6)
            }
        }
    }

    /// One of the two big choices on the first screen, like the Mac app's Host / Connect choice.
    private func aiChoice(_ provider: ModelProvider, logos: [String], _ title: String, _ detail: String, note: String? = nil) -> some View {
        Button { pick(provider) } label: {
            VStack(alignment: .leading, spacing: 10) {
                choiceIcon(logos, size: 50)
                Text(title).font(MuseTheme.headline)
                Text(detail).font(.callout).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
                // Said under this card only: it's about this choice (A15).
                if let note { Text(note).font(.caption).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true) }
                Spacer(minLength: 0)
            }
            .padding(16)
            .frame(maxWidth: .infinity, minHeight: 150, alignment: .topLeading)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .museCard()
        .accessibilityIdentifier("firstrun.\(provider.rawValue)")
    }

    /// The next step, or the end: the last step finishes.
    private func advance() {
        guard let i = steps.firstIndex(of: step), i + 1 < steps.count else { return finish() }
        withAnimation { step = steps[i + 1] }
    }

    private var back: Step {
        guard let i = steps.firstIndex(of: step), i > 0 else { return .choose }
        return steps[i - 1]
    }

    private var heading: String {
        switch step {
        // On the Mac running the assistant this is the first screen of all (no Host / Connect choice for now).
        case .choose: session.thisDeviceIsHost ? "Welcome to KrewBot" : "Choose your AI"
        case .model: "Connect your subscription"
        }
    }

    private var subtitle: String {
        switch step {
        case .choose: session.thisDeviceIsHost
            ? "A personal assistant for your mail, calendar, the web and your Mac, running on this Mac. First, choose the AI it thinks with; you can change it any time in Settings."
            : "Your assistant thinks with the AI you choose. You can change it any time in Settings."
        // Where the key really lives (this Mac's Keychain, the host Mac's, or the server's encrypted store).
        case .model: session.keyStorageNote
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
                    Text("Sent to the KrewBot team with secrets and card numbers hidden. You can change this any time in Settings.")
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
