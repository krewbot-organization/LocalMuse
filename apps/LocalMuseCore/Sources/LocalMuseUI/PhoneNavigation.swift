// The iPhone's navigation, as Muse's (owner, 2026-12-02; design §16): a floating bar of icons at the bottom (Chat,
// Feed, To-do, Library); at the top of every tab ≡ (the drawer), the assistant's face and name (its panel, a
// full-screen sheet: AssistantPanelViews.swift) and the page's own button; the drawer has the tabs, the Spaces, the
// side chats, the other assistants and Add an assistant (Ideas among them while that alpha is on), with Settings, Search and New chat at its foot.
#if os(iOS)
import LocalMuseCore
import SwiftUI

/// The iPhone's tabs.
enum PhoneTab: Hashable, CaseIterable {
    case chat, feed, ideas, tracking, library
    var title: String {
        switch self {
        case .chat: "Chat"
        case .feed: "Feed"
        case .ideas: "Ideas"
        case .tracking: "To-do"
        case .library: "Library"
        }
    }
    var symbol: String {
        switch self {
        case .chat: "bubble.left"
        case .feed: "sparkles.rectangle.stack"
        case .ideas: "lightbulb"
        case .tracking: "checklist"
        case .library: "books.vertical"
        }
    }

    /// The tabs shown: Ideas only while its alpha is on (ideas.md; a tab like Muse's since 2026-12-08).
    static func shown(ideas: Bool) -> [PhoneTab] { allCases.filter { $0 != .ideas || ideas } }
}

/// The floating bar of icons at the bottom: the open tab in a soft pill, a count where there's something new.
struct PhoneTabBar: View {
    @Binding var tab: PhoneTab
    var tabs: [PhoneTab] = PhoneTab.shown(ideas: false)
    var badges: [PhoneTab: Int] = [:]

    var body: some View {
        HStack(spacing: 4) {
            ForEach(tabs, id: \.self) { t in
                let on = tab == t
                Button { tab = t } label: {
                    Image(systemName: t.symbol)
                        .font(.system(size: 19, weight: on ? .semibold : .regular))
                        .foregroundStyle(on ? MuseTheme.ink : .secondary)
                        .frame(maxWidth: .infinity)
                        .frame(height: 46)
                        .background { if on { Capsule().fill(MuseTheme.wash) } }
                        .overlay(alignment: .topTrailing) {
                            if let n = badges[t], n > 0 { CountBadge(count: n).scaleEffect(0.8).offset(x: -10, y: 2) }
                        }
                        .contentShape(Capsule())
                }
                .buttonStyle(.plain)
                .accessibilityLabel(badges[t].map { $0 > 0 ? "\(t.title), \($0)" : t.title } ?? t.title)
                .accessibilityAddTraits(on ? .isSelected : [])
                .accessibilityIdentifier("tab.\(t.title.lowercased())")
            }
        }
        .padding(6)
        .background(.regularMaterial, in: Capsule())
        .overlay(Capsule().strokeBorder(MuseTheme.line.opacity(0.6)))
        .shadow(color: .black.opacity(0.08), radius: 12, y: 4)
        .padding(.horizontal, 16).padding(.bottom, 4)
        // The page doesn't show around the bar: the canvas behind it, down to the screen's edge.
        .background(MuseTheme.canvas.ignoresSafeArea(edges: .bottom))
    }
}

/// The middle of every tab's top bar: the assistant's face on a white disc and its name in a small pill; a tap opens
/// its panel. A count while approvals wait (they're in the panel).
struct PhoneFaceTitle: View {
    let name: String
    var mood: MuseAvatar.Mood = .idle
    var waiting = 0
    /// What it's doing (ChatView.status), under its name.
    var status: String? = nil
    let action: () -> Void

    var body: some View {
        Button(action: action) {
            VStack(spacing: -6) {
                MuseAvatar(size: 30, mood: mood, lively: true)
                    .padding(2)
                    .background(Circle().fill(MuseTheme.surface))
                    .shadow(color: .black.opacity(0.08), radius: 5, y: 2)
                    .overlay(alignment: .topTrailing) {
                        if waiting > 0 { CountBadge(count: waiting).scaleEffect(0.75).offset(x: 8, y: -4) }
                    }
                VStack(spacing: 0) {
                    Text(name).font(.system(size: 11, weight: .semibold))
                    if let status { ChatStatusText(status: status).frame(maxWidth: 200) }
                }
                    .lineLimit(1)
                    .animation(.easeInOut(duration: 0.2), value: status)
                    .padding(.horizontal, 8).padding(.vertical, 2)
                    .background(Capsule().fill(MuseTheme.surface))
                    .shadow(color: .black.opacity(0.08), radius: 3, y: 1)
            }
        }
        .buttonStyle(.plain)
        .accessibilityLabel([name, status, waiting > 0 ? "\(waiting) waiting" : nil].compactMap { $0 }.joined(separator: ", "))
        .accessibilityHint("Opens its schedules, approvals and identity")
        .accessibilityIdentifier("chat.header")
    }
}

/// The drawer from ≡: what isn't a tab. Its rows call back to RootView, which owns where things open.
struct PhoneDrawer<ChatMenu: View>: View {
    let session: Session
    let tab: PhoneTab
    let selectedChat: String?
    let openTab: (PhoneTab) -> Void
    let openChat: (String) -> Void
    let open: (Destination) -> Void
    /// Return in the drawer's field: everything searched for the words typed (the Search page).
    let search: (String) -> Void
    let newChat: () -> Void
    /// Create a space (Muse's): the main chat, a request started in its box.
    let createSpace: () -> Void
    let addAssistant: () -> Void
    let close: () -> Void
    @ViewBuilder let menu: (Chat) -> ChatMenu
    @Environment(\.museAssistants) private var assistants
    @State private var query = ""
    @State private var showArchived = false

    private func matches(_ chat: Chat) -> Bool {
        let q = query.trimmingCharacters(in: .whitespaces)
        return q.isEmpty || chat.title.localizedCaseInsensitiveContains(q) || (chat.preview ?? "").localizedCaseInsensitiveContains(q)
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            ScrollView {
                VStack(alignment: .leading, spacing: 2) {
                    Text(session.info?.assistantName ?? session.credentials.name)
                        .font(MuseTheme.title)
                        .padding(.horizontal, 12).padding(.top, 8).padding(.bottom, 12)
                    if query.isEmpty {
                        header("Tabs")
                        ForEach(PhoneTab.shown(ideas: session.ideasGate.showsIdeasRow), id: \.self) { t in
                            let tabRow = row(t == .chat ? "Main chat" : t.title, symbol: t.symbol, on: t == tab && (t != .chat || selectedChat == session.mainChat?.id)) {
                                openTab(t)
                            }
                            // A long press on the main chat offers Start fresh.
                            if t == .chat, let main = session.mainChat { tabRow.contextMenu { menu(main) } } else { tabRow }
                        }
                        divider
                        // Muse's: each Space (pinned first), then Create a space; all of them are in the Library too.
                        header("Spaces")
                        ForEach(session.spaces.sorted { a, b in a.pinned != b.pinned ? a.pinned : a.updatedAt > b.updatedAt }) { space in
                            row(space.title, letter: space.title) { open(.space(space.name)) }
                        }
                        row("Create a space", symbol: "plus.square", id: "drawer.createSpace", action: createSpace)
                        divider
                        // The open browsers aren't here: they're in the assistant's panel (Browser) and live in their chat
                        // (Muse's, 2026-12-03).
                        if session.friendsGate.showsFriendsRow {
                            row("Friends", symbol: "person.2") { open(.friends) }
                        }
                    }
                    header("Side chats")
                    let side = session.sideChats.filter(matches)
                    if side.isEmpty && query.isEmpty {
                        Text("They show here once you start one.")
                            .font(.callout).foregroundStyle(.secondary).padding(.horizontal, 12).padding(.vertical, 4)
                    }
                    ForEach(side) { chat in
                        Button { openChat(chat.id) } label: {
                            ChatRow(chat: chat)
                                .padding(.horizontal, 12).padding(.vertical, 6)
                                .background(selectedChat == chat.id && tab == .chat ? MuseTheme.wash : .clear,
                                            in: RoundedRectangle(cornerRadius: 12, style: .continuous))
                                .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                        .contextMenu { menu(chat) }
                    }
                    let archived = session.archivedChats.filter(matches)
                    if !archived.isEmpty {
                        DisclosureGroup("Archived", isExpanded: .init(get: { showArchived || !query.isEmpty }, set: { showArchived = $0 })) {
                            ForEach(archived) { chat in
                                Button { openChat(chat.id) } label: {
                                    ChatRow(chat: chat).padding(.vertical, 6).contentShape(Rectangle())
                                }
                                .buttonStyle(.plain)
                                .contextMenu { menu(chat) }
                            }
                        }
                        .font(.callout).foregroundStyle(.secondary)
                        .padding(.horizontal, 12).padding(.top, 6)
                    }
                    // The other assistants, after the side chats (owner, 2026-12-02).
                    if query.isEmpty {
                        divider
                        if let assistants, assistants.sessions.count > 1 || !AccountJoin.shared.rows.isEmpty {
                            header("Assistants")
                            ForEach(assistants.sessions.filter { $0 !== assistants.active }, id: \.credentials.serverId) { s in
                                let summary = AssistantSummary(session: s)
                                Button { close(); assistants.activate(s.credentials.serverId) } label: {
                                    HStack(spacing: 12) {
                                        AssistantFace(session: s, size: 28)
                                        VStack(alignment: .leading, spacing: 1) {
                                            Text(summary.name).font(.body.weight(.medium)).foregroundStyle(MuseTheme.ink)
                                            Text(summary.place).font(.caption).foregroundStyle(.secondary)
                                        }
                                        Spacer(minLength: 0)
                                        if summary.newCount > 0 { CountBadge(count: summary.newCount) }
                                    }
                                    .padding(.horizontal, 12).padding(.vertical, 6)
                                    .contentShape(Rectangle())
                                }
                                .buttonStyle(.plain)
                            }
                            ForEach(AccountJoin.shared.rows, id: \.assistant.aid) { r in
                                row(AccountJoin.text(r.state, name: r.assistant.displayName) ?? r.assistant.displayName,
                                    symbol: r.state == .needsApple ? "person.crop.circle.badge.plus" : "clock") {
                                    Task { try? await AccountJoin.shared.add(r.assistant.aid) }
                                }
                            }
                        }
                        row("Add an assistant", symbol: "plus", id: "drawer.addAssistant", action: addAssistant)
                    }
                }
                .padding(.horizontal, 8).padding(.bottom, 12)
            }
            .clipped()
            // Settings, Search (the chats here; Return searches everything) and New chat (Muse's foot).
            HStack(spacing: 10) {
                Button { open(.settings) } label: {
                    Image(systemName: "gearshape").font(.system(size: 18)).frame(width: 44, height: 44)
                        .background(Circle().fill(MuseTheme.surface)).overlay(Circle().strokeBorder(MuseTheme.line))
                }
                .buttonStyle(.plain).foregroundStyle(MuseTheme.ink)
                .accessibilityLabel("Settings")
                .accessibilityIdentifier("drawer.settings")
                HStack(spacing: 6) {
                    Image(systemName: "magnifyingglass").foregroundStyle(.secondary)
                    TextField("Search", text: $query)
                        .submitLabel(.search)
                        .onSubmit { search(query) }
                        .accessibilityIdentifier("drawer.search")
                }
                .padding(.horizontal, 14).frame(height: 44)
                .background(Capsule().fill(MuseTheme.surface)).overlay(Capsule().strokeBorder(MuseTheme.line))
                Button(action: newChat) {
                    Image(systemName: "square.and.pencil").font(.system(size: 18)).frame(width: 44, height: 44)
                        .background(Circle().fill(MuseTheme.surface)).overlay(Circle().strokeBorder(MuseTheme.line))
                }
                .buttonStyle(.plain).foregroundStyle(MuseTheme.ink)
                .disabled(!session.isConnected)
                .accessibilityLabel("New chat")
            }
            .padding(.horizontal, 16).padding(.vertical, 10)
        }
        // Scrolled, the list stops under the clock instead of running behind it.
        .safeAreaInset(edge: .top, spacing: 0) { Color.clear.frame(height: 0) }
        .background(MuseTheme.canvas)
        // A container: its own id without replacing its buttons' (drawer.settings, drawer.search…).
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("drawer")
    }

    private var divider: some View { Divider().padding(.vertical, 8).padding(.horizontal, 12) }

    private func header(_ text: String) -> some View {
        Text(text.uppercased()).font(.caption.weight(.semibold)).foregroundStyle(.secondary)
            .padding(.horizontal, 12).padding(.top, 4).padding(.bottom, 4)
    }

    private func row(_ title: String, symbol: String? = nil, letter: String? = nil, on: Bool = false, id: String? = nil,
                     action: @escaping () -> Void) -> some View {
        Button(action: action) {
            HStack(spacing: 14) {
                Group {
                    if let letter {
                        Text(letter.prefix(1).uppercased())
                            .font(.system(size: 13, weight: .semibold, design: .rounded)).foregroundStyle(.white)
                            .frame(width: 24, height: 24)
                            .background(PhoneDrawerColors.color(for: letter), in: RoundedRectangle(cornerRadius: 7, style: .continuous))
                    } else if let symbol {
                        Image(systemName: symbol).font(.system(size: 18)).frame(width: 24)
                    }
                }
                Text(title).font(.body).lineLimit(1)
                Spacer(minLength: 0)
            }
            .foregroundStyle(MuseTheme.ink)
            .padding(.horizontal, 12).frame(height: 44)
            .background(on ? MuseTheme.wash : .clear, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityIdentifier(id ?? "drawer.\(title.lowercased())")
    }
}

/// A segmented control across the page, Muse's (the Library's Files, Media, Links): a gray track, the chosen one a
/// white pill.
struct PhoneSegments<Value: Hashable>: View {
    let options: [(Value, String)]
    @Binding var selection: Value

    var body: some View {
        HStack(spacing: 0) {
            ForEach(Array(options.enumerated()), id: \.offset) { _, option in
                let on = selection == option.0
                Button { withAnimation(.snappy(duration: 0.2)) { selection = option.0 } } label: {
                    Text(option.1).font(.subheadline.weight(on ? .semibold : .regular))
                        .foregroundStyle(on ? MuseTheme.ink : .secondary)
                        .frame(maxWidth: .infinity).frame(height: 34)
                        .background { if on { Capsule().fill(MuseTheme.surface).shadow(color: .black.opacity(0.10), radius: 3, y: 1) } }
                        .contentShape(Capsule())
                }
                .buttonStyle(.plain)
                .accessibilityAddTraits(on ? .isSelected : [])
            }
        }
        .padding(4)
        .background(Capsule().fill(MuseTheme.agentBubble))
    }
}

/// A pinned Space's color (the same for the same name, as on the Mac's rail).

/// Add an assistant on the iPhone: get a private server (the App Store purchase, CloudSetupFlow) or connect one you
/// run (pairing).
struct PhoneAddAssistant: View {
    let close: () -> Void
    @Environment(\.museAssistants) private var assistants

    var body: some View {
        NavigationStack {
            VStack(spacing: 18) {
                Text("Another assistant, with its own chats, memory and devices.")
                    .font(.callout).foregroundStyle(.secondary).multilineTextAlignment(.center)
                way("lock.shield", "Get a private server", "We run it for you, 24/7. No Mac needed.",
                    note: CloudSetupFlow.shared.store.priceText, id: "addAssistant.buy") {
                    close()
                    CloudSetupFlow.shared.choose()
                }
                way("link", "Connect your own", "A Mac or server you run yourself: scan its code or paste its link.",
                    note: nil, id: "addAssistant.connect") {
                    close()
                    DispatchQueue.main.asyncAfter(deadline: .now() + 0.35) { assistants?.onAdd?() }
                }
                Spacer()
            }
            .padding(20)
            .background(MuseTheme.canvas)
            .navigationTitle("Add an assistant")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar { ToolbarItem(placement: .cancellationAction) { Button("Cancel", action: close) } }
        }
        .presentationDetents([.medium])
        .task { await CloudSetupFlow.shared.store.start() }
    }

    private func way(_ symbol: String, _ title: String, _ detail: String, note: String?, id: String,
                     action: @escaping () -> Void) -> some View {
        Button(action: action) {
            HStack(spacing: 14) {
                Image(systemName: symbol).font(.system(size: 18, weight: .semibold)).foregroundStyle(MuseTheme.accent)
                    .frame(width: 40, height: 40)
                    .background(MuseTheme.accent.opacity(0.12), in: RoundedRectangle(cornerRadius: 11, style: .continuous))
                VStack(alignment: .leading, spacing: 2) {
                    Text(title).font(.body.weight(.semibold)).foregroundStyle(MuseTheme.ink)
                    Text(detail).font(.callout).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
                    if let note { Text(note).font(.caption.weight(.semibold)).foregroundStyle(MuseTheme.accent).padding(.top, 2) }
                }
                Spacer(minLength: 0)
                Image(systemName: "chevron.right").foregroundStyle(.tertiary)
            }
            .padding(14)
            .background(RoundedRectangle(cornerRadius: 14, style: .continuous).fill(MuseTheme.surface))
            .overlay(RoundedRectangle(cornerRadius: 14, style: .continuous).strokeBorder(MuseTheme.line))
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityIdentifier(id)
    }
}
#endif

#if os(iOS)
/// A Space pushed on the Chat tab (from a chat's card or the drawer), kept apart from the Library's own Space pages.
struct PhoneSpacePage: Hashable {
    let name: String
}
#endif
