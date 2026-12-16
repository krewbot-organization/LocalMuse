#if os(macOS)
import LocalMuseCore
import SwiftUI

/// Where Quick Ask's explicit context comes from (design §13): the Mac app supplies these.
public struct QuickAskContext {
    /// A screenshot of the window that was in front when Quick Ask opened (JPEG and a title).
    public var frontWindow: () async throws -> (Data, String)
    /// The Finder selection's paths.
    public var finderSelection: () async throws -> [String]
    public var clipboard: () -> String?

    public init(frontWindow: @escaping () async throws -> (Data, String), finderSelection: @escaping () async throws -> [String], clipboard: @escaping () -> String?) {
        self.frontWindow = frontWindow
        self.finderSelection = finderSelection
        self.clipboard = clipboard
    }
}

/// Quick Ask (design §13): type or dictate a question; it goes to the main chat (or a new side chat) and
/// the answer streams here. Context is off until tapped. Esc closes; Continue in chat opens it in the app.
public struct QuickAskView: View {
    let session: Session
    let context: QuickAskContext
    let onContinue: (String?) -> Void
    /// Told when a Touch ID check for the app lock starts (true) and ends (false): the panel stays open meanwhile.
    let checkingBiometrics: (Bool) -> Void

    @State private var text = ""
    @State private var sideChat = false
    @State private var withWindow = false
    @State private var withFinder = false
    @State private var withClipboard = false
    @State private var chatId: String?
    @State private var sentId: String?
    @State private var busy = false
    @State private var error: String?
    @State private var dictation = Dictation()
    @FocusState private var focused: Bool

    public init(session: Session, context: QuickAskContext, onContinue: @escaping (String?) -> Void,
                checkingBiometrics: @escaping (Bool) -> Void = { _ in }) {
        self.session = session
        self.context = context
        self.onContinue = onContinue
        self.checkingBiometrics = checkingBiometrics
    }

    @State private var pointer = MusePointer()

    public var body: some View {
        Group {
            // Behind the app lock: the passcode first; unlocking here unlocks the app too.
            if session.isAppLocked {
                AppLockScreen(session: session, biometricsAtOnce: false, checkingBiometrics: checkingBiometrics)
                    .fixedSize(horizontal: false, vertical: true)
                    .frame(maxWidth: .infinity)
            } else {
                ask
            }
        }
        .padding(20)
        .frame(minWidth: 520, idealWidth: 640, maxWidth: 900)
        .background(.regularMaterial, in: RoundedRectangle(cornerRadius: 22, style: .continuous))
        .overlay(RoundedRectangle(cornerRadius: 22, style: .continuous).strokeBorder(MuseTheme.line.opacity(0.6)))
        .tint(MuseTheme.accent)
        .museIdentity(palette: MusePalette.named(session.avatarColor), offline: session.offlineShown != nil, pointer: pointer)
        .preferredColorScheme(session.info?.appearance?.theme == .dark ? .dark : session.info?.appearance?.theme == .light ? .light : nil)
        .onChange(of: dictation.transcript) { _, t in if !t.isEmpty { text = t } }
        .task(id: "\(session.isConnected)-\(session.transcriptRevision)") {
            guard session.isConnected, let chatId else { return }
            do { try await session.loadMessages(chatId) }
            catch { if !Task.isCancelled { self.error = error.localizedDescription } }
        }
        .onExitCommand { onContinue(nil) }
    }

    private var ask: some View {
        VStack(alignment: .leading, spacing: 12) {
            HStack(alignment: .center, spacing: 12) {
                MuseAvatar(size: 34, mood: busy || streaming ? .thinking : error != nil ? .oops : .idle)
                TextField("Ask \(session.info?.assistantName ?? session.credentials.name)…", text: $text, axis: .vertical)
                    .textFieldStyle(.plain)
                    .font(.system(.title2, design: .rounded))
                    .lineLimit(1...6)
                    .focused($focused)
                    .onSubmit(send)
                    .disabled(busy)
                    .accessibilityLabel("Quick Ask")
                Button { dictation.toggle() } label: {
                    Image(systemName: dictation.listening ? "mic.fill" : "mic")
                        .font(.title3)
                        .symbolEffect(.pulse, isActive: dictation.listening)
                }
                .buttonStyle(.plain)
                .foregroundStyle(dictation.listening ? AnyShapeStyle(MuseTheme.danger) : AnyShapeStyle(.secondary))
                .accessibilityLabel(dictation.listening ? "Stop dictating" : "Dictate")
                if busy { ProgressView().controlSize(.small) }
            }
            if sentId == nil {
                HStack(spacing: 6) {
                    chip("Front window", "macwindow", $withWindow)
                    chip("Finder selection", "folder", $withFinder)
                    chip("Clipboard", "doc.on.clipboard", $withClipboard)
                    Spacer()
                    Toggle("New side chat", isOn: $sideChat).toggleStyle(.switch).controlSize(.mini).font(.caption)
                        .foregroundStyle(.secondary)
                }
                .padding(.leading, 46)
            }
            if let error = error ?? dictation.error { Text(error).font(.caption).foregroundStyle(MuseTheme.danger).padding(.leading, 46) }
            if let reply {
                Divider().opacity(0.5)
                ScrollView {
                    VStack(alignment: .leading, spacing: 10) {
                        ForEach(reply) { MessageView(session: session, message: $0) }
                    }
                    .frame(maxWidth: .infinity, alignment: .leading)
                }
                .frame(maxHeight: 380)
                HStack {
                    Text("esc to close").font(.caption2).foregroundStyle(.tertiary)
                    Spacer()
                    Button { onContinue(chatId) } label: {
                        Label("Continue in chat", systemImage: "arrow.right").labelStyle(TrailingIconLabelStyle())
                    }
                    .buttonStyle(MuseSecondaryButtonStyle())
                    .keyboardShortcut(.return, modifiers: .command)
                }
            }
        }
        .onAppear { focused = true }
    }

    private var streaming: Bool { reply?.contains { $0.status == .streaming } ?? false }

    private func chip(_ title: String, _ symbol: String, _ on: Binding<Bool>) -> some View {
        Button { withAnimation(.snappy(duration: 0.15)) { on.wrappedValue.toggle() } } label: {
            Label(title, systemImage: symbol)
                .font(.caption.weight(.medium))
                .padding(.horizontal, 10).padding(.vertical, 5)
                .foregroundStyle(on.wrappedValue ? MuseTheme.accentInk : .primary)
                .background(on.wrappedValue ? AnyShapeStyle(MuseTheme.accent) : AnyShapeStyle(MuseTheme.surface.opacity(0.7)), in: Capsule())
                .overlay(Capsule().strokeBorder(on.wrappedValue ? .clear : MuseTheme.line))
        }
        .buttonStyle(.plain)
        .accessibilityAddTraits(on.wrappedValue ? .isSelected : [])
    }

    /// The agent's messages after the question, as they stream.
    private var reply: [Message]? {
        guard let chatId, let sentId else { return nil }
        return (session.messages[chatId] ?? []).filter { $0.id > sentId && $0.author != .user }
    }

    private func send() {
        let question = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !question.isEmpty, !busy else { return }
        if dictation.listening { dictation.toggle() }
        busy = true
        error = nil
        Task {
            defer { busy = false }
            do {
                var body = question
                var attachments: [Attachment] = []
                if withWindow {
                    let (jpeg, title) = try await context.frontWindow()
                    attachments.append(try await session.upload(data: jpeg, name: "\(title).jpg", mime: "image/jpeg"))
                    body += "\n\n(Attached: a screenshot of \(title).)"
                }
                if withFinder {
                    let paths = try await context.finderSelection()
                    body += paths.isEmpty ? "\n\n(Nothing is selected in the Finder.)" : "\n\nSelected in the Finder:\n" + paths.map { "- \($0)" }.joined(separator: "\n")
                }
                if withClipboard, let clip = context.clipboard(), !clip.isEmpty {
                    body += "\n\nOn the clipboard:\n\(clip.prefix(20_000))"
                }
                let id: String
                if sideChat {
                    id = try await session.createChat().id
                } else if let main = session.mainChat {
                    id = main.id
                } else {
                    throw ConnectionError.closed
                }
                try await session.loadMessages(id)
                let sent = try await session.send(body, in: id, attachments: attachments)
                chatId = id
                sentId = sent.id
                text = ""
            } catch {
                self.error = error.localizedDescription
            }
        }
    }
}
#endif
