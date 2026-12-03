// The Mac's navigation (design §16): one narrow rail of icons along the window's left edge, and the chats in a panel
// opened from the Chats button at the top of the window, as Muse does (owner, 2026-12-02). The assistants' faces sit at
// the top of the same rail when there's more than one.
#if os(macOS)
import LocalMuseCore
import SwiftUI

enum MacRail {
    /// The rail's width: the window's traffic lights (about 70 pt) sit on top of it.
    static let width: CGFloat = 78
    /// Where the first icon starts: below the traffic lights.
    static let top: CGFloat = 44
}

/// One destination on the rail: its icon in a rounded square, filled while it's open, its name on hover.
struct RailIcon: View {
    let title: String
    let symbol: String
    var selected = false
    var badge = 0
    var identifier: String? = nil
    /// Its keyboard shortcut, shown in its hover tip ("⌘K").
    var shortcut: String? = nil
    let action: () -> Void
    @State private var hovering = false

    var body: some View {
        Button(action: action) {
            Image(systemName: symbol)
                .font(.system(size: 17, weight: .regular))
                .foregroundStyle(selected ? MuseTheme.ink : .secondary)
                .frame(width: 40, height: 40)
                .background(RoundedRectangle(cornerRadius: 12, style: .continuous)
                    .fill(selected ? MuseTheme.wash : hovering ? MuseTheme.wash.opacity(0.5) : .clear))
                .overlay(alignment: .topTrailing) {
                    if badge > 0 { CountBadge(count: badge).scaleEffect(0.85).offset(x: 6, y: -4) }
                }
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .onHover { hovering = $0 }
        .hoverTip(title, shortcut: shortcut, edge: .trailing)
        .accessibilityLabel(badge > 0 ? "\(title), \(badge)" : title)
        .accessibilityAddTraits(selected ? .isSelected : [])
        .accessibilityIdentifier(identifier ?? "rail.\(title.lowercased())")
    }
}

/// The thin line between the rail's groups.
struct RailDivider: View {
    var body: some View {
        Rectangle().fill(MuseTheme.line).frame(width: 28, height: 1).padding(.vertical, 4)
    }
}

/// The Chats button at the top left of the window: opens and closes the chats column (ChatsColumn), as Muse's.
struct ChatsButton: View {
    let unread: Int
    @Binding var open: Bool

    var body: some View {
        Button { withAnimation(.snappy) { open.toggle() } } label: {
            Label("Chats", systemImage: "line.3.horizontal")
                .labelStyle(.titleAndIcon)
                .overlay(alignment: .topTrailing) {
                    if unread > 0 { Circle().fill(MuseTheme.coral).frame(width: 7, height: 7).offset(x: 5, y: -2) }
                }
        }
        .hoverTip("Chats", shortcut: "⌘J")
        .accessibilityIdentifier("toolbar.chats")
    }
}

/// A chat's top bar on the Mac, drawn in the page (the window's toolbar is hidden there): the Chats button at the left,
/// the assistant's face and the chat's name centered over the chat's column (Muse's).
struct MacChatTopBar: View {
    /// The Chats button, or nil while the chats column is open (its Search sits there instead).
    let chats: ChatsButton?
    let name: String
    let mood: MuseAvatar.Mood
    let waiting: Int

    var body: some View {
        ZStack(alignment: .top) {
            HStack {
                if let chats { chats.buttonStyle(ChatsPillStyle()) }
                Spacer()
            }
            .padding(.leading, 12).padding(.top, 10)
            ChatHeader(name: name, mood: mood, waiting: waiting).padding(.top, 4)
        }
        .frame(maxWidth: .infinity, alignment: .top)
        .ignoresSafeArea(.container, edges: .top)
    }
}

/// The Chats button as a white pill with a soft shadow (Muse's), when it's drawn in the page rather than the toolbar.
struct ChatsPillStyle: ButtonStyle {
    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .font(.body.weight(.medium))
            .padding(.horizontal, 14).padding(.vertical, 7)
            .background(Capsule().fill(MuseTheme.surface))
            .shadow(color: .black.opacity(configuration.isPressed ? 0.04 : 0.10), radius: 6, y: 2)
            .opacity(configuration.isPressed ? 0.8 : 1)
            .contentShape(Capsule())
    }
}

/// The chats, as Muse's: a column between the rail and the page (over the page in a narrow window). At its top the
/// Search field (it filters the chats) and a … menu; then the main chat and the side chats, each with its menu;
/// with no side chat yet, what side chats are for and New side chat.
struct ChatsColumn<ChatMenu: View>: View {
    static var width: CGFloat { 260 }
    let session: Session
    let selectedChat: String?
    let open: (String) -> Void
    let newChat: () -> Void
    let close: () -> Void
    @ViewBuilder let menu: (Chat) -> ChatMenu
    @State private var query = ""
    @State private var showArchived = false
    @FocusState private var searching: Bool

    private func matches(_ chat: Chat) -> Bool {
        let q = query.trimmingCharacters(in: .whitespaces)
        guard !q.isEmpty else { return true }
        return chat.title.localizedCaseInsensitiveContains(q) || (chat.preview ?? "").localizedCaseInsensitiveContains(q)
    }

    private var side: [Chat] { session.sideChats.filter(matches) }
    private var archived: [Chat] { session.archivedChats.filter(matches) }

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            HStack(spacing: 6) {
                HStack(spacing: 6) {
                    Image(systemName: "magnifyingglass").foregroundStyle(.secondary)
                    TextField("Search", text: $query)
                        .textFieldStyle(.plain)
                        .focused($searching)
                        .accessibilityIdentifier("chats.search")
                    if !query.isEmpty {
                        Button { query = "" } label: { Image(systemName: "xmark.circle.fill").foregroundStyle(.tertiary) }
                            .buttonStyle(.plain).accessibilityLabel("Clear search")
                    }
                }
                .padding(.horizontal, 10).padding(.vertical, 7)
                .background(Capsule().fill(MuseTheme.surface))
                .overlay(Capsule().strokeBorder(searching ? MuseTheme.accent.opacity(0.6) : MuseTheme.line, lineWidth: searching ? 1.5 : 1))
                Menu {
                    Button("New chat  ⌘N", systemImage: "square.and.pencil", action: newChat)
                        .disabled(!session.isConnected)
                    if !session.archivedChats.isEmpty {
                        Toggle("Show archived", systemImage: "archivebox", isOn: $showArchived)
                    }
                    Divider()
                    Button("Close chats", systemImage: "sidebar.left", action: close)
                } label: {
                    Image(systemName: "ellipsis").frame(width: 28, height: 28).contentShape(Rectangle())
                }
                .menuIndicator(.hidden).menuStyle(.borderlessButton).fixedSize()
                .foregroundStyle(.secondary)
                .hoverTip("More")
                .accessibilityLabel("Chats menu")
                .accessibilityIdentifier("chats.menu")
            }
            .padding(.horizontal, 12).padding(.top, 10).padding(.bottom, 8)
            if session.sideChats.isEmpty && session.archivedChats.isEmpty {
                if let main = session.mainChat { mainRow(main).padding(.horizontal, 8) }
                VStack(spacing: 8) {
                    Image(systemName: "bubble.left.and.bubble.right").font(.title2).foregroundStyle(.secondary)
                    Text("Start a side chat").font(MuseTheme.headline)
                    Text("Side chats are an optional way to organize your conversations by topic.")
                        .font(.callout).foregroundStyle(.secondary).multilineTextAlignment(.center)
                    Button("New side chat", action: newChat)
                        .buttonStyle(MuseQuietButtonStyle())
                        .disabled(!session.isConnected)
                        .accessibilityIdentifier("chats.newSideChat")
                }
                .padding(.horizontal, 20)
                .frame(maxWidth: .infinity, maxHeight: .infinity)
            } else {
                ScrollView {
                    VStack(alignment: .leading, spacing: 2) {
                        if let main = session.mainChat, matches(main) { mainRow(main) }
                        if !side.isEmpty {
                            Text("Side chats").font(.caption.weight(.semibold)).foregroundStyle(.secondary)
                                .padding(.horizontal, 10).padding(.top, 10).padding(.bottom, 2)
                        }
                        ForEach(side) { chat in
                            row(chat.id) { ChatRow(chat: chat) }.contextMenu { menu(chat) }
                        }
                        if showArchived || !query.isEmpty, !archived.isEmpty {
                            Text("Archived").font(.caption.weight(.semibold)).foregroundStyle(.secondary)
                                .padding(.horizontal, 10).padding(.top, 10).padding(.bottom, 2)
                            ForEach(archived) { chat in
                                row(chat.id) { ChatRow(chat: chat) }.contextMenu { menu(chat) }
                            }
                        }
                        if !query.isEmpty && side.isEmpty && archived.isEmpty && !(session.mainChat.map(matches) ?? false) {
                            Text("No chats match “\(query)”").font(.callout).foregroundStyle(.secondary)
                                .frame(maxWidth: .infinity).padding(.top, 24)
                        }
                    }
                    .padding(.horizontal, 8).padding(.bottom, 10)
                }
            }
        }
        .frame(width: Self.width)
        .frame(maxHeight: .infinity)
        .background { MuseTheme.canvas.ignoresSafeArea() }
        .overlay(alignment: .trailing) { MuseTheme.line.frame(width: 1).ignoresSafeArea() }
        // Esc: out of the search first, then the column closes.
        .onExitCommand { if !query.isEmpty { query = "" } else { close() } }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("chats.column")
    }

    private func mainRow(_ main: Chat) -> some View {
        row(main.id) { MainChatRow(chat: main, assistantName: session.info?.assistantName) }
    }

    private func row<Content: View>(_ id: String, @ViewBuilder content: () -> Content) -> some View {
        Button { open(id) } label: {
            content()
                .padding(.horizontal, 10).padding(.vertical, 6)
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(selectedChat == id ? MuseTheme.wash : .clear, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
    }
}

/// The search field above the results (the sidebar's field went with the sidebar).
struct MacSearchField: View {
    @Binding var query: String
    @FocusState private var focused: Bool

    var body: some View {
        HStack(spacing: 8) {
            Image(systemName: "magnifyingglass").foregroundStyle(.secondary)
            TextField("Search", text: $query)
                .textFieldStyle(.plain)
                .focused($focused)
                .accessibilityIdentifier("search.field")
            if !query.isEmpty {
                Button { query = "" } label: { Image(systemName: "xmark.circle.fill").foregroundStyle(.tertiary) }
                    .buttonStyle(.plain)
                    .accessibilityLabel("Clear search")
            }
        }
        .padding(.horizontal, 14).padding(.vertical, 10)
        .background(MuseTheme.surface, in: Capsule())
        .overlay(Capsule().strokeBorder(focused ? MuseTheme.accent.opacity(0.45) : MuseTheme.line))
        .frame(maxWidth: MuseTheme.column)
        .padding(.horizontal, 20).padding(.top, 12).padding(.bottom, 4)
        .onAppear { focused = true }
    }
}
#endif

#if os(macOS)
/// An update downloaded and ready: an icon on the rail; its panel says which version and restarts into it.
struct UpdateRailIcon: View {
    let update: AppUpdate
    @State private var open = false

    var body: some View {
        RailIcon(title: "Update ready", symbol: "arrow.down.circle", identifier: "rail.update") { open = true }
            .popover(isPresented: $open, arrowEdge: .trailing) {
                UpdateReadyRow(update: update).frame(width: 260).padding(8)
            }
    }
}
#endif


#if os(macOS)
/// What the assistant's side panel shows (Muse's panel, owner 2026-12-02).
enum AssistantPanelTab: String, CaseIterable, Identifiable {
    case schedules, background, approvals, identity
    var id: String { rawValue }
    var title: String {
        switch self {
        case .schedules: "Schedules"
        case .background: "Background"
        case .approvals: "Approvals"
        case .identity: "Identity"
        }
    }
    var symbol: String {
        switch self {
        case .schedules: "list.bullet"
        case .background: "person.2.wave.2"
        case .approvals: "checkmark.shield"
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
        }
    }
}

/// The panel on the right of the Mac's window, opened from the assistant's face at the top of a chat: who it is and
/// whether it's there, then its schedules, the approvals waiting, and its identity (name, SOUL.md and MEMORY.md).
struct AssistantPanel: View {
    let session: Session
    @Binding var tab: AssistantPanelTab
    var width: CGFloat = 360
    let openChat: (String) -> Void
    let close: () -> Void
    /// A row's detail opened in the panel (a worker's transcript, a schedule's runs), over the tab, with Back.
    @State private var pushed: [AnyView] = []

    private var status: (String, Color) {
        switch session.state {
        case .connected: ("Connected", MuseTheme.sage)
        case .dozing: ("Resting", MuseTheme.apricot)
        case .connecting: ("Connecting…", MuseTheme.apricot)
        case .offline: ("Offline", MuseTheme.danger)
        }
    }

    var body: some View {
        VStack(spacing: 0) {
            HStack {
                Spacer()
                Button(action: close) { Image(systemName: "xmark").font(.system(size: 13, weight: .semibold)).frame(width: 28, height: 28) }
                    .buttonStyle(.plain)
                    .foregroundStyle(.secondary)
                    .hoverTip("Close panel", shortcut: "⌘I")
                    .accessibilityLabel("Close panel")
                    .accessibilityIdentifier("panel.close")
            }
            .padding(.horizontal, 12).padding(.top, 2)
            VStack(spacing: 6) {
                MuseAvatar(size: 88, mood: .happy, lively: true)
                    .padding(6)
                    .background(Circle().fill(MuseTheme.surface))
                    .shadow(color: .black.opacity(0.08), radius: 8, y: 2)
                Text(session.info?.assistantName ?? session.credentials.name).font(MuseTheme.title)
                Label(status.0, systemImage: "circle.fill")
                    .font(.callout).foregroundStyle(.secondary)
                    .labelStyle(StatusLabelStyle(color: status.1))
            }
            .padding(.bottom, 16)
            PanelTabs(tab: $tab, badges: [.background: session.runningWorkers, .approvals: session.pendingApprovals.count])
                .padding(.horizontal, 16).padding(.bottom, 12)
            if let top = pushed.last {
                VStack(alignment: .leading, spacing: 0) {
                    Button { pushed.removeLast() } label: { Label("Back", systemImage: "chevron.left") }
                        .buttonStyle(.plain).foregroundStyle(MuseTheme.accent)
                        .padding(.horizontal, 16).padding(.bottom, 6)
                        .accessibilityIdentifier("panel.back")
                    top.environment(\.openInPanel) { pushed.append($0) }
                }
                .frame(maxHeight: .infinity, alignment: .top)
            } else {
                tabContent
                    .environment(\.openInPanel) { pushed.append($0) }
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
                case .background:
                    WorkersView(session: session, openChat: openChat, compact: true)
                case .approvals:
                    if session.pendingApprovals.isEmpty {
                        ContentUnavailableView("Approvals", systemImage: "checkmark.shield", description: Text("No approvals waiting"))
                    } else {
                        ApprovalsView(session: session, openChat: openChat)
                    }
                case .identity:
                    AssistantIdentity(session: session)
                }
    }
}

/// The panel's tabs, as Muse's: the whole width, a gray track, the open one a white pill, thin lines between the others.
struct PanelTabs: View {
    @Binding var tab: AssistantPanelTab
    /// What's under a tab now (running in the background, approvals waiting): a small count on its icon.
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
                .hoverTip(t.title, edge: .top)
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
            .hoverTip("Assistant panel\nClick or drag to close", edge: .leading)
            .accessibilityLabel("Close panel")
            .accessibilityAddTraits(.isButton)
            .accessibilityAction { state.show(nil) }
            .accessibilityIdentifier("panel.edge")
            .ignoresSafeArea()
    }
}

private struct StatusLabelStyle: LabelStyle {
    let color: Color
    func makeBody(configuration: Configuration) -> some View {
        HStack(spacing: 5) {
            Circle().fill(color).frame(width: 8, height: 8)
            configuration.title
        }
    }
}

/// The Identity tab: the assistant's name (a guest can't rename it, D196), then SOUL.md and MEMORY.md (MemoryCards).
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
#endif

#if os(macOS)
// MARK: - Hover tips (Muse's): a white bubble with the name and its shortcut, quickly, beside what's hovered

/// The one bubble on screen: a small borderless window over everything (a bubble drawn in the view would be clipped
/// by the rail's scroll view and the window's edge).
@MainActor
final class HoverTipWindow {
    static let shared = HoverTipWindow()
    private var panel: NSPanel?
    private var pending: DispatchWorkItem?
    /// The bubble draws its own shadow: room for it around the bubble.
    private let margin: CGFloat = 12

    func show(_ text: String, shortcut: String?, from view: NSView, edge: Edge) {
        pending?.cancel()
        let work = DispatchWorkItem { [weak self, weak view] in
            guard let self, let view, let window = view.window, view.superview != nil else { return }
            let host = NSHostingView(rootView: HoverTipBubble(text: text, shortcut: shortcut).padding(margin))
            let size = host.fittingSize
            let r = window.convertToScreen(view.convert(view.bounds, to: nil))
            let gap: CGFloat = 4 - margin
            let origin: CGPoint
            switch edge {
            case .trailing: origin = CGPoint(x: r.maxX + gap, y: r.midY - size.height / 2)
            case .leading: origin = CGPoint(x: r.minX - gap - size.width, y: r.midY - size.height / 2)
            case .top: origin = CGPoint(x: r.midX - size.width / 2, y: r.maxY + gap)
            case .bottom: origin = CGPoint(x: r.midX - size.width / 2, y: r.minY - gap - size.height)
            }
            let p = self.panel ?? self.makePanel()
            p.contentView = host
            p.setFrame(NSRect(origin: origin, size: size), display: true)
            p.orderFront(nil)
        }
        pending = work
        // Quicker than the system's tooltip, still not on every pass of the pointer.
        DispatchQueue.main.asyncAfter(deadline: .now() + (panel?.isVisible == true ? 0.05 : 0.35), execute: work)
    }

    func hide() {
        pending?.cancel()
        pending = nil
        panel?.orderOut(nil)
    }

    private func makePanel() -> NSPanel {
        // Any click or key goes: a tip mustn't stay over the menu or popover its button just opened.
        NSEvent.addLocalMonitorForEvents(matching: [.leftMouseDown, .rightMouseDown, .otherMouseDown, .keyDown, .scrollWheel]) { [weak self] event in
            self?.hide()
            return event
        }
        let p = NSPanel(contentRect: .zero, styleMask: [.borderless, .nonactivatingPanel], backing: .buffered, defer: true)
        p.isOpaque = false
        p.backgroundColor = .clear
        p.hasShadow = false
        p.level = .popUpMenu
        p.ignoresMouseEvents = true
        p.collectionBehavior = [.transient, .ignoresCycle, .fullScreenAuxiliary]
        p.isReleasedWhenClosed = false
        panel = p
        return p
    }
}

struct HoverTipBubble: View {
    let text: String
    let shortcut: String?

    var body: some View {
        HStack(spacing: 8) {
            Text(text).foregroundStyle(MuseTheme.ink)
            if let shortcut { Text(shortcut).foregroundStyle(.secondary) }
        }
        .font(.callout)
        .lineLimit(2)
        .fixedSize()
        .padding(.horizontal, 12).padding(.vertical, 7)
        .background(RoundedRectangle(cornerRadius: 10, style: .continuous).fill(MuseTheme.surface))
        .shadow(color: .black.opacity(0.14), radius: 8, y: 2)
    }
}

/// The view hovered, as an NSView: where the bubble goes.
private struct HoverTipAnchor: NSViewRepresentable {
    let found: (NSView) -> Void
    func makeNSView(context: Context) -> NSView {
        let v = NSView()
        DispatchQueue.main.async { found(v) }
        return v
    }
    func updateNSView(_ nsView: NSView, context: Context) {}
}

private struct HoverTip: ViewModifier {
    let text: String
    let shortcut: String?
    let edge: Edge
    @State private var anchor: NSView?

    func body(content: Content) -> some View {
        content
            .background(HoverTipAnchor { anchor = $0 })
            .onHover { on in
                if on, let anchor { HoverTipWindow.shared.show(text, shortcut: shortcut, from: anchor, edge: edge) } else { HoverTipWindow.shared.hide() }
            }
            .simultaneousGesture(TapGesture().onEnded { HoverTipWindow.shared.hide() })
            .onDisappear { HoverTipWindow.shared.hide() }
    }
}

extension View {
    /// Muse's hover tip: `text` (and its keyboard shortcut) in a white bubble on `edge` of this view.
    func hoverTip(_ text: String, shortcut: String? = nil, edge: Edge = .bottom) -> some View {
        modifier(HoverTip(text: text, shortcut: shortcut, edge: edge))
    }
}
#endif

#if os(macOS)
/// A pinned Space on the rail: its first letter on its own color (the same color for the same name every time), its
/// name in the hover tip.
struct RailLetterIcon: View {
    let title: String
    var selected = false
    var identifier: String? = nil
    let action: () -> Void
    @State private var hovering = false

    private static let colors: [Color] = [MuseTheme.coral, MuseTheme.sage, MuseTheme.apricot, MuseTheme.accent,
                                          Color(red: 0.36, green: 0.55, blue: 0.80), Color(red: 0.55, green: 0.45, blue: 0.75)]

    /// Stable across launches (String.hashValue isn't): the sum of the name's scalars.
    static func color(for title: String) -> Color {
        colors[title.unicodeScalars.reduce(0) { $0 + Int($1.value) } % colors.count]
    }

    private var letter: String {
        title.trimmingCharacters(in: .whitespacesAndNewlines).first.map { String($0).uppercased() } ?? "•"
    }

    var body: some View {
        Button(action: action) {
            Text(letter)
                .font(.system(size: 15, weight: .semibold, design: .rounded))
                .foregroundStyle(.white)
                .frame(width: 30, height: 30)
                .background(Self.color(for: title), in: RoundedRectangle(cornerRadius: 9, style: .continuous))
                .frame(width: 40, height: 40)
                .background(RoundedRectangle(cornerRadius: 12, style: .continuous)
                    .fill(selected ? MuseTheme.wash : hovering ? MuseTheme.wash.opacity(0.5) : .clear))
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .onHover { hovering = $0 }
        .hoverTip(title, edge: .trailing)
        .accessibilityLabel(title)
        .accessibilityAddTraits(selected ? .isSelected : [])
        .accessibilityIdentifier(identifier ?? "rail.space")
    }
}
#endif
