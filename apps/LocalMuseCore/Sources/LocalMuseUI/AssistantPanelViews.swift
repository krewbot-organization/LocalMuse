// The assistant's panel (Muse's, owner 2026-12-02): who it is and whether it's there, then its schedules, the browser,
// the approvals waiting, and its identity (name, SOUL.md and MEMORY.md). On the Mac it's a column on
// the right of the window (RootView's macShell); on the iPhone a full-screen sheet from the face at the top.
import LocalMuseCore
import SwiftUI

extension View {
    /// The Mac's hover tip (MacNavigation.swift); nothing on the iPhone, where there's no pointer.
    @ViewBuilder func panelTip(_ text: String, shortcut: String? = nil, edge: Edge = .bottom) -> some View {
        #if os(macOS)
        hoverTip(text, shortcut: shortcut, edge: edge)
        #else
        self
        #endif
    }
}

/// What the assistant's side panel shows (Muse's panel, owner 2026-12-02).
enum AssistantPanelTab: String, CaseIterable, Identifiable {
    // Browser between Approvals and Identity, as Muse's iPhone panel (owner, 2026-12-03).
    case schedules, approvals, browser, identity
    var id: String { rawValue }
    var title: String {
        switch self {
        case .schedules: "Schedules"
        case .approvals: "Approvals"
        case .browser: "Browser"
        case .identity: "Identity"
        }
    }
    var symbol: String {
        switch self {
        case .schedules: "list.bullet"
        case .approvals: "checkmark.shield"
        case .browser: "display"
        case .identity: "touchid"
        }
    }
}

/// Whether the Mac's assistant panel is open, and on which tab: shared, since the chat's face (a toolbar item, which
/// doesn't get the window's environment) opens it and lines itself up with the chat's column beside it.
@Observable
final class AssistantPanelState {
    static let shared = AssistantPanelState()
    var open = false
    var tab: AssistantPanelTab = .schedules
    /// Its width, dragged by its edge (AssistantPanelEdge) and kept for the next launch.
    var width: CGFloat = AssistantPanelState.savedWidth {
        didSet { UserDefaults.standard.set(Double(width), forKey: "assistantPanel.width") }
    }
    static let widths: ClosedRange<CGFloat> = 300...560
    private static var savedWidth: CGFloat {
        let w = UserDefaults.standard.double(forKey: "assistantPanel.width")
        return w > 0 ? min(max(CGFloat(w), widths.lowerBound), widths.upperBound) : 360
    }

    /// Opens it on `tab`, or toggles it (nil).
    func show(_ tab: AssistantPanelTab?) {
        withAnimation(.snappy) {
            if let tab { self.tab = tab; open = true } else { open.toggle() }
            #if os(macOS)
            // One panel on the right at a time: an item open there (ItemPanel) makes way.
            if open { ItemPanelState.shared.close() }
            #endif
        }
    }
}

/// The panel on the right of the Mac's window, opened from the assistant's face at the top of a chat: who it is and
/// whether it's there, then its schedules, the approvals waiting, and its identity (name, SOUL.md and MEMORY.md).
struct AssistantPanel: View {
    let session: Session
    @Binding var tab: AssistantPanelTab
    /// Its width on the Mac; nil fills the sheet (the iPhone).
    var width: CGFloat? = 360
    let openChat: (String) -> Void
    let close: () -> Void
    /// A row's detail opened in the panel (a worker's transcript, a schedule's runs), over the tab, with Back.
    @State private var pushed: [AnyView] = []

    private var status: (String, Color) {
        switch session.state {
        case .connected:
            // While it works, what it's doing (as the chat's header says), Muse's: the main chat first, then a side one.
            if let doing = AssistantPanel.working(session) { (doing, MuseTheme.accent) } else { ("Connected", MuseTheme.sage) }
        case .dozing: ("Resting", MuseTheme.apricot)
        case .connecting: ("Connecting…", MuseTheme.apricot)
        case .offline: ("Offline", MuseTheme.danger)
        }
    }

    /// What the assistant is doing in its chats, or nil when it's idle: the main chat's status first.
    static func working(_ session: Session) -> String? {
        let chats = session.chats.sorted { ($0.kind == .main ? 0 : 1) < ($1.kind == .main ? 0 : 1) }
        return chats.lazy.compactMap { c in
            ChatView.status(session.messages[c.id] ?? [], busy: c.busy, workers: session.workers.filter { $0.chatId == c.id })
        }.first
    }

    var body: some View {
        VStack(spacing: 0) {
            HStack {
                #if os(macOS)
                Spacer()
                #endif
                Button(action: close) {
                    #if os(iOS)
                    // A finger's target, a round button as Muse's.
                    Image(systemName: "xmark").font(.system(size: 15, weight: .semibold))
                        .frame(width: 40, height: 40)
                        .background(Circle().fill(MuseTheme.surface)).overlay(Circle().strokeBorder(MuseTheme.line))
                        .contentShape(Circle())
                    #else
                    Image(systemName: "xmark").font(.system(size: 13, weight: .semibold)).frame(width: 28, height: 28)
                    #endif
                }
                    .buttonStyle(.plain)
                    .foregroundStyle(.secondary)
                    .panelTip("Close panel", shortcut: "⌘I")
                    .accessibilityLabel("Close panel")
                    .accessibilityIdentifier("panel.close")
                #if os(iOS)
                // The iPhone's is full screen, Muse's: the round X on the left.
                Spacer()
                #endif
            }
            #if os(iOS)
            .padding(.horizontal, 16).padding(.top, 8)
            #else
            .padding(.horizontal, 12).padding(.top, 2)
            #endif
            VStack(spacing: 6) {
                MuseAvatar(size: 88, mood: .happy, lively: true)
                    .padding(6)
                    .background(Circle().fill(MuseTheme.surface))
                    .shadow(color: .black.opacity(0.08), radius: 8, y: 2)
                Text(session.info?.assistantName ?? session.credentials.name).font(MuseTheme.title)
                Label(status.0, systemImage: "circle.fill")
                    .font(.callout).foregroundStyle(.secondary)
                    .labelStyle(StatusLabelStyle(color: status.1))
                    .lineLimit(1).truncationMode(.tail).padding(.horizontal, 24)
                    .contentTransition(.opacity)
                    .animation(.easeInOut(duration: 0.2), value: status.0)
            }
            .padding(.bottom, 16)
            PanelTabs(tab: $tab, badges: [.approvals: session.pendingApprovals.count])
                .padding(.horizontal, 16).padding(.bottom, 12)
            if pushed.isEmpty {
                tabContent
                    .environment(\.openInPanel) { pushed.append($0) }
                    .frame(maxHeight: .infinity, alignment: .top)
            } else {
                VStack(alignment: .leading, spacing: 0) {
                    Button { pushed.removeLast() } label: { Label("Back", systemImage: "chevron.left") }
                        .buttonStyle(.plain).foregroundStyle(MuseTheme.accent)
                        .padding(.horizontal, 16).padding(.bottom, 6)
                        .accessibilityIdentifier("panel.back")
                        .zIndex(1)  // over the open view: a transcript reaches up under it, and VoiceOver found that instead
                    // The ones under it stay as they were, for Back: a long history keeps its pages and its place.
                    ZStack(alignment: .top) {
                        ForEach(Array(pushed.enumerated()), id: \.offset) { i, view in
                            let top = i == pushed.count - 1
                            view.environment(\.openInPanel) { pushed.append($0) }
                                .opacity(top ? 1 : 0).allowsHitTesting(top).accessibilityHidden(!top)
                        }
                    }
                }
                .frame(maxHeight: .infinity, alignment: .top)
            }
        }
        .onChange(of: tab) { _, _ in pushed = [] }
        .frame(width: width)
        .frame(maxHeight: .infinity)
        .background { MuseTheme.canvas.ignoresSafeArea() }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("assistant.panel")
    }

    @ViewBuilder private var tabContent: some View {
                switch tab {
                case .schedules:
                    SchedulesView(session: session, openChat: openChat, compact: true)
                case .approvals:
                    if session.pendingApprovals.isEmpty {
                        ContentUnavailableView("Approvals", systemImage: "checkmark.shield", description: Text("No approvals waiting"))
                    } else {
                        ApprovalsView(session: session, openChat: openChat)
                    }
                case .browser:
                    PanelBrowsers(session: session)
                case .identity:
                    AssistantIdentity(session: session)
                }
    }
}

/// The panel's tabs, as Muse's: the whole width, a gray track, the open one a white pill, thin lines between the others.
struct PanelTabs: View {
    @Binding var tab: AssistantPanelTab
    /// What's under a tab now (approvals waiting): a small count on its icon.
    var badges: [AssistantPanelTab: Int] = [:]
    private let tabs = AssistantPanelTab.allCases

    var body: some View {
        HStack(spacing: 0) {
            ForEach(Array(tabs.enumerated()), id: \.element) { i, t in
                let on = tab == t
                Button { withAnimation(.snappy(duration: 0.2)) { tab = t } } label: {
                    Image(systemName: t.symbol)
                        .font(.system(size: 15, weight: on ? .semibold : .regular))
                        .foregroundStyle(on ? MuseTheme.ink : .secondary)
                        .overlay(alignment: .topTrailing) {
                            if let n = badges[t], n > 0 { CountBadge(count: n).scaleEffect(0.7).offset(x: 10, y: -8) }
                        }
                        .frame(maxWidth: .infinity)
                        .frame(height: 34)
                        .background {
                            if on {
                                Capsule().fill(MuseTheme.surface)
                                    .shadow(color: .black.opacity(0.10), radius: 3, y: 1)
                            }
                        }
                        .contentShape(Capsule())
                }
                .buttonStyle(.plain)
                .panelTip(t.title, edge: .top)
                .accessibilityLabel(t.title)
                .accessibilityAddTraits(on ? .isSelected : [])
                .accessibilityIdentifier("panel.tab.\(t.rawValue)")
                if i < tabs.count - 1 {
                    // No line beside the open one: its pill stands on its own.
                    Rectangle().fill(MuseTheme.line).frame(width: 1, height: 18)
                        .opacity(on || tab == tabs[i + 1] ? 0 : 1)
                }
            }
        }
        .padding(4)
        .background(Capsule().fill(MuseTheme.agentBubble))
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("panel.tabs")
    }
}

#if os(macOS)
/// The panel's left edge, as Muse's: a line that closes the panel when clicked, and resizes it when dragged (closing it
/// when dragged most of the way to the right).
struct AssistantPanelEdge: View {
    let state: AssistantPanelState
    /// The widest the panel can be in this window.
    let maxWidth: CGFloat
    @State private var hovering = false
    @State private var start: CGFloat?

    var body: some View {
        Rectangle()
            .fill(hovering || start != nil ? MuseTheme.ink.opacity(0.25) : MuseTheme.line)
            .frame(width: hovering || start != nil ? 2 : 1)
            .frame(width: 9)
            .contentShape(Rectangle())
            .onHover { on in
                hovering = on
                if on { NSCursor.resizeLeftRight.push() } else { NSCursor.pop() }
            }
            .gesture(DragGesture(minimumDistance: 0, coordinateSpace: .global)
                .onChanged { v in
                    let from = start ?? state.width
                    if start == nil { start = from }
                    let upper = min(AssistantPanelState.widths.upperBound, maxWidth)
                    state.width = min(max(from - v.translation.width, AssistantPanelState.widths.lowerBound), max(upper, AssistantPanelState.widths.lowerBound))
                }
                .onEnded { v in
                    let from = start ?? state.width
                    start = nil
                    // A click, or dragged well past its narrowest: closed.
                    if abs(v.translation.width) < 3 || from - v.translation.width < AssistantPanelState.widths.lowerBound - 80 {
                        state.show(nil)
                    }
                })
            .panelTip("Assistant panel\nClick or drag to close", edge: .leading)
            .accessibilityLabel("Close panel")
            .accessibilityAddTraits(.isButton)
            .accessibilityAction { state.show(nil) }
            .accessibilityIdentifier("panel.edge")
            .ignoresSafeArea()
    }
}
#endif

private struct StatusLabelStyle: LabelStyle {
    let color: Color
    func makeBody(configuration: Configuration) -> some View {
        HStack(spacing: 5) {
            Circle().fill(color).frame(width: 8, height: 8)
            configuration.title
        }
    }
}

/// The Identity tab: the assistant's name (a guest can't rename it), then SOUL.md and MEMORY.md (MemoryCards).
struct AssistantIdentity: View {
    let session: Session
    @State private var name = ""
    @State private var error: String?

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 14) {
                if !session.isGuestHere {
                    VStack(alignment: .leading, spacing: 8) {
                        Text("Name").font(.caption.weight(.semibold)).foregroundStyle(.secondary)
                        HStack {
                            TextField("Name", text: $name)
                                .textFieldStyle(.roundedBorder)
                                .onSubmit(save)
                                .accessibilityIdentifier("identity.name")
                            Button("Save", action: save)
                                .buttonStyle(MusePrimaryButtonStyle())
                                .disabled(name.trimmingCharacters(in: .whitespaces).isEmpty || name == session.info?.assistantName || !session.isConnected)
                        }
                        if let error { Text(error).font(.caption).foregroundStyle(MuseTheme.danger) }
                    }
                    .museCard()
                }
                MemoryCards(session: session)
                Text("SOUL.md is who your assistant is; MEMORY.md is what it knows about you. Open one to read, edit, or undo its latest change.")
                    .font(.caption).foregroundStyle(.secondary)
            }
            .padding(.horizontal, 16).padding(.bottom, 16)
        }
        .task(id: session.info?.assistantName) { name = session.info?.assistantName ?? "" }
    }

    private func save() {
        let new = name
        Task {
            do { try await session.setAssistantName(new); error = nil } catch { self.error = error.localizedDescription }
        }
    }
}
