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
    /// Counts hovers: each one wiggles the icon once, as Muse's do.
    @State private var wiggles = 0

    var body: some View {
        Button(action: action) {
            Image(systemName: symbol)
                .font(.system(size: 17, weight: .regular))
                .foregroundStyle(selected ? MuseTheme.ink : .secondary)
                .keyframeAnimator(initialValue: 0.0, trigger: wiggles) { icon, angle in
                    icon.rotationEffect(.degrees(angle))
                } keyframes: { _ in
                    KeyframeTrack {
                        SpringKeyframe(-14, duration: 0.12)
                        SpringKeyframe(9, duration: 0.12)
                        SpringKeyframe(-4, duration: 0.1)
                        SpringKeyframe(0, duration: 0.12)
                    }
                }
                .frame(width: 40, height: 40)
                .background(RoundedRectangle(cornerRadius: 12, style: .continuous)
                    .fill(selected ? MuseTheme.wash : hovering ? MuseTheme.wash.opacity(0.5) : .clear))
                .overlay(alignment: .topTrailing) {
                    if badge > 0 { CountBadge(count: badge).scaleEffect(0.85).offset(x: 6, y: -4) }
                }
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .onHover { on in
            hovering = on
            if on && !NSWorkspace.shared.accessibilityDisplayShouldReduceMotion { wiggles += 1 }
        }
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
    /// What it's doing (ChatView.status), under its name.
    var status: String? = nil

    var body: some View {
        ZStack(alignment: .top) {
            HStack {
                if let chats { chats.buttonStyle(ChatsPillStyle()) }
                Spacer()
            }
            .padding(.leading, 12).padding(.top, 10)
            ChatHeader(name: name, mood: mood, waiting: waiting, status: status).padding(.top, 4)
        }
        .frame(maxWidth: .infinity, alignment: .top)
        // Its empty space is the title bar: a double-click zooms the window, a drag moves it (TitleBarDoubleClick).
        .titleBarStrip()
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
        row(main.id) { MainChatRow(chat: main, assistantName: session.info?.assistantName) }.contextMenu { menu(main) }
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
        // Only drawn: a stroke takes the clicks across the field's middle, so a click there didn't give it the keyboard.
        .overlay(Capsule().strokeBorder(focused ? MuseTheme.accent.opacity(0.45) : MuseTheme.line).allowsHitTesting(false))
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
// MARK: - Hover tips (Muse's): a white bubble with the name and its shortcut, quickly, beside what's hovered

/// The one bubble on screen: a small borderless window over everything (a bubble drawn in the view would be clipped
/// by the rail's scroll view and the window's edge).
@MainActor
final class HoverTipWindow {
    static let shared = HoverTipWindow()
    private var panel: NSPanel?
    /// When the last bubble went away: one shown right after (the pointer moving down the rail) skips the fade-in.
    private var hiddenAt: Date = .distantPast
    /// The bubble draws its own shadow: room for it around the bubble.
    private let margin: CGFloat = 12

    /// Shown at once, as Muse's: the name appears with the hover highlight (a delay left people guessing what an
    /// icon was), fading in while sliding a few points out of the icon.
    func show(_ text: String, shortcut: String?, from view: NSView, edge: Edge) {
        guard let window = view.window, view.superview != nil else { return }
        let host = NSHostingView(rootView: HoverTipBubble(text: text, shortcut: shortcut).padding(margin))
        let size = host.fittingSize
        let r = window.convertToScreen(view.convert(view.bounds, to: nil))
        let gap: CGFloat = 4 - margin
        let origin: CGPoint
        // Where the slide starts: a few points back toward the icon.
        let nudge: CGVector
        switch edge {
        case .trailing:
            origin = CGPoint(x: r.maxX + gap, y: r.midY - size.height / 2); nudge = CGVector(dx: -6, dy: 0)
        case .leading:
            origin = CGPoint(x: r.minX - gap - size.width, y: r.midY - size.height / 2); nudge = CGVector(dx: 6, dy: 0)
        case .top:
            origin = CGPoint(x: r.midX - size.width / 2, y: r.maxY + gap); nudge = CGVector(dx: 0, dy: -6)
        case .bottom:
            origin = CGPoint(x: r.midX - size.width / 2, y: r.minY - gap - size.height); nudge = CGVector(dx: 0, dy: 6)
        }
        let p = panel ?? makePanel()
        p.contentView = host
        let frame = NSRect(origin: origin, size: size)
        let animate = !p.isVisible && Date().timeIntervalSince(hiddenAt) > 0.25
            && !NSWorkspace.shared.accessibilityDisplayShouldReduceMotion
        if animate {
            p.alphaValue = 0
            p.setFrame(frame.offsetBy(dx: nudge.dx, dy: nudge.dy), display: true)
            p.orderFront(nil)
            NSAnimationContext.runAnimationGroup { ctx in
                ctx.duration = 0.15
                ctx.timingFunction = CAMediaTimingFunction(name: .easeOut)
                p.animator().alphaValue = 1
                p.animator().setFrame(frame, display: true)
            }
        } else {
            p.alphaValue = 1
            p.setFrame(frame, display: true)
            p.orderFront(nil)
        }
    }

    func hide() {
        guard let panel, panel.isVisible else { return }
        hiddenAt = Date()
        panel.orderOut(nil)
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
