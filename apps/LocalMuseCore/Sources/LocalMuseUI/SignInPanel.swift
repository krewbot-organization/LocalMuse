import LocalMuseCore
import SwiftUI

/// "Sign in with Claude" / "Sign in with ChatGPT" (Settings → Model, the first run; server runtime/sign-in.ts).
/// On the Mac running KrewBot its browser opens and the person approves there; on another device (an iPhone)
/// they open the page here and type the code it shows (ChatGPT) or paste back the code it gives (Claude). The
/// panel follows the sign-in until it's done; the server then sets the model, and the token never reaches the app.
struct SignInPanel: View {
    let session: Session
    let provider: ModelProvider
    /// Signed in: the model is set.
    var onSignedIn: (() -> Void)?
    /// Starts the sign-in as soon as it's shown (the first run's Claude and ChatGPT rows: one tap, no second button).
    var startsAtOnce = false
    /// In a chat (the free-limit card): the message it's in, which the chat scrolls into view once when the code
    /// field takes the keyboard, and holds still meanwhile (ChatFieldFocusKey).
    var chatMessageId: String?
    /// Another provider OpenCode signs in to (opencode-integration): which, its sign-in method, and its name.
    var integration: String?
    var method: String?
    var name: String?

    @State private var id: String?
    @State private var state: SignInState?
    @State private var code = ""
    @State private var busy = false
    /// The pasted code couldn't reach the assistant (no connection): said under the field, which stays.
    @State private var problem: String?
    @FocusState private var codeFocused: Bool
    @Environment(\.openURL) private var openURL

    private var company: String { name ?? (provider == .chatgptSubscription ? "ChatGPT" : "Claude") }
    private var here: Bool { session.thisDeviceIsHost }

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            switch state {
            case .waiting(let url, let userCode, let canPasteCode)?:
                HStack(spacing: 8) {
                    ProgressView().controlSize(.small)
                    Text(here && userCode == nil
                         ? "Finish signing in to \(company) in your browser. This updates by itself."
                         : "Open the sign-in page and sign in to \(company).")
                        .font(.callout)
                        .fixedSize(horizontal: false, vertical: true)
                }
                if let userCode {
                    VStack(alignment: .leading, spacing: 4) {
                        Text("Enter this code on the page:").font(.callout).foregroundStyle(.secondary)
                        Text(userCode).font(.system(.title2, design: .monospaced).weight(.bold)).textSelection(.enabled)
                    }
                }
                HStack(spacing: 10) {
                    Button(here ? "Open the page again" : "Open the sign-in page") { openURL(url) }
                        .buttonStyle(MuseSecondaryButtonStyle())
                    Button("Cancel") { cancel() }.buttonStyle(.plain).foregroundStyle(.secondary)
                }
                if canPasteCode {
                    // The page shows a code when it can't come back to this Mac (another device, another browser).
                    HStack(spacing: 8) {
                        museTextField("Code from the page (if it shows one)", text: $code).textFieldStyle(MuseFieldStyle())
                            .focused($codeFocused)
                            .autocorrectionDisabled()
                            #if os(iOS)
                            .textInputAutocapitalization(.never)
                            #endif
                            .onSubmit { if canSend { submit() } }
                        // Back from Safari with the code copied: one tap, no long-press menu to find in a moving
                        // field, and no "Allow Paste" prompt (the system's Paste button). A whole code goes at once.
                        PasteButton(payloadType: String.self) { strings in
                            guard let text = strings.first else { return }
                            Task { @MainActor in paste(text) }
                        }
                        .labelStyle(.iconOnly)
                        .buttonBorderShape(.capsule)
                        .disabled(busy)
                        Button("Continue") { submit() }
                            .buttonStyle(MusePrimaryButtonStyle())
                            .disabled(!canSend)
                    }
                    if let problem { Text(problem).font(.callout).foregroundStyle(MuseTheme.danger) }
                }
            case .done(let model)?:
                Label(model.map { "Signed in to \(company). Using \($0)." } ?? "Signed in to \(company).", systemImage: "checkmark.circle.fill")
                    .foregroundStyle(MuseTheme.sage)
            case .failed(let error)?:
                startButton
                Text(error).font(.callout).foregroundStyle(MuseTheme.danger)
            case nil:
                startButton
            }
        }
        .task(id: id) { await follow() }
        .task { if startsAtOnce, state == nil, !busy, session.isConnected { start() } }
        .preference(key: ChatFieldFocusKey.self, value: codeFocused ? chatMessageId : nil)
        .onDisappear {
            // Leaving the screen gives up a sign-in that's still waiting, so nothing is left running.
            if let id, case .waiting? = state { Task { await session.signInCancel(id) } }
        }
    }

    private var startButton: some View {
        HStack(spacing: 10) {
            Button { start() } label: {
                HStack(spacing: 8) {
                    ConnectionIcon(id: provider.logo, size: 20)
                    Text("Sign in with \(company)")
                }
            }
            .buttonStyle(MusePrimaryButtonStyle())
            .disabled(busy || !session.isConnected)
            if busy { ProgressView().controlSize(.small) }
        }
    }

    private func start() {
        busy = true
        code = ""
        problem = nil
        Task {
            defer { busy = false }
            do {
                let started = try await session.signInStart(provider, integration: integration, method: method)
                state = started.state
                id = started.id
            } catch {
                state = .failed(error.localizedDescription)
            }
        }
    }

    private var canSend: Bool { code.trimmingCharacters(in: .whitespacesAndNewlines).count >= 4 && !busy }

    private func paste(_ text: String) {
        let pasted = SignInCode.pasted(text)
        code = pasted.field
        if pasted.send, canSend { submit() }
    }

    private func submit() {
        guard let id else { return }
        codeFocused = false
        busy = true
        problem = nil
        Task {
            defer { busy = false }
            do {
                let now = try await session.signInCode(id, code: code)
                if now != state { state = now }
            } catch {
                // Not connected (yet): the sign-in and the code stay, to send again.
                state = state?.after(error) ?? .failed(error.localizedDescription)
                if case .waiting? = state { problem = error.localizedDescription }
            }
        }
    }

    private func cancel() {
        if let id { Task { await session.signInCancel(id) } }
        id = nil
        state = nil
    }

    /// Asks the server every second until the sign-in is done or failed. While the app is away (an iPhone in
    /// the background, e.g. in Safari getting the code) or reconnecting, it waits: the server keeps the sign-in.
    private func follow() async {
        guard let id else { return }
        while !Task.isCancelled, case .waiting? = state {
            try? await Task.sleep(for: .seconds(1))
            guard self.id == id else { return }
            guard session.isConnected else { continue }
            do {
                let now = try await session.signInStatus(id)
                // Only a change redraws the panel: a redraw each second could take the field's focus, and the
                // paste menu with it.
                if now != state { state = now }
                if case .done = now { onSignedIn?() }
            } catch {
                state = state?.after(error)
            }
        }
    }
}

/// The chat message whose field (the sign-in code) has the keyboard, if any: the chat scrolls it into view once and
/// then stops following the end, so the field holds still while the keyboard comes up and the person pastes.
struct ChatFieldFocusKey: PreferenceKey {
    static let defaultValue: String? = nil
    static func reduce(value: inout String?, nextValue: () -> String?) { value = value ?? nextValue() }
}
