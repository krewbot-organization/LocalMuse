// The switcher between paired assistants (AssistantList). The Mac: a rail along the window's left edge, like a
// team chat app's workspaces: each assistant's own face in its colours, a pill beside the one in front, a dot for how
// it's reached, a count of what's new; ⌘1 … ⌘9 pick one, ⌃⇥ / ⌃⇧⇥ the next and previous; + adds one; its menu moves
// or forgets it. The iPhone and iPad: the face of the one in front at the top of the chat list; tapping it opens
// the list of all of them, where one is picked, added, reordered or forgotten.
import LocalMuseCore
import SwiftUI

extension EnvironmentValues {
    /// The app's assistants, for the switcher (nil in previews and tests).
    @Entry public var museAssistants: AssistantList?
}

// MARK: - one assistant

/// Where an assistant runs and how it's doing, in words and a symbol.
@MainActor
struct AssistantSummary {
    let session: Session
    /// Kept connected (every one on the Mac; on the iPhone only the one in front, the others push): one that
    /// isn't has no connection to speak of.
    var live = true

    var name: String { session.info?.assistantName ?? session.credentials.name }

    var place: String {
        if session.thisDeviceIsHost { return "On this Mac" }
        if session.onHostedAssistant { return "In the cloud" }
        switch session.place {
        case .server: return "On a server"
        case .mac: return "On another Mac"
        default: return session.isRelayOnly ? "Through the relay" : "On another computer"
        }
    }

    var placeSymbol: String {
        if session.thisDeviceIsHost { return "laptopcomputer" }
        if session.onHostedAssistant { return "cloud.fill" }
        return session.place == .server ? "server.rack" : "desktopcomputer"
    }

    /// nil when there's nothing to say beyond where it is (connected, or not tried yet on the iPhone).
    var status: String? {
        if session.credentials.deleted == true { return "Deleted" }
        guard live else { return nil }
        if session.offlineShown != nil { return "Not connected" }
        switch session.state {
        case .dozing: return "Asleep"
        case .connecting: return session.paused ? nil : "Connecting…"
        default: return nil
        }
    }

    var statusColor: Color? {
        if session.credentials.deleted == true { return MuseTheme.danger }
        guard live else { return nil }
        if session.offlineShown != nil { return MuseTheme.danger }
        switch session.state {
        case .connected: return MuseTheme.sage
        case .connecting: return session.paused ? nil : MuseTheme.apricot
        default: return .secondary
        }
    }

    var newCount: Int { AssistantList.newCount(session) }

    /// "Ada · In the cloud · Asleep · 3 new", for tooltips and VoiceOver.
    var description: String {
        ([name, place, status] + [newCount > 0 ? "\(newCount) new" : nil]).compactMap { $0 }.joined(separator: " · ")
    }
}

/// An assistant's face in its own colours (dozing while offline), with a dot for its connection.
struct AssistantFace: View {
    let session: Session
    var size: CGFloat = 36
    var showsStatus = true
    var live = true

    var body: some View {
        let summary = AssistantSummary(session: session, live: live)
        MuseAvatar(size: size, mood: .idle, lively: false)
            .environment(\.musePalette, .named(session.avatarColor))
            .environment(\.museOffline, session.offlineShown != nil || session.state == .dozing)
            .overlay(alignment: .bottomTrailing) {
                if showsStatus, let color = summary.statusColor {
                    Circle().fill(color)
                        .frame(width: size * 0.3, height: size * 0.3)
                        // Cut out of the face, as on any avatar.
                        .overlay(Circle().strokeBorder(MuseTheme.sidebar, lineWidth: max(2, size * 0.06)))
                        .offset(x: size * 0.04, y: size * 0.04)
                }
            }
            .accessibilityHidden(true)
    }
}

/// The count of what's new, on a face or a row.
struct NewCountBadge: View {
    let count: Int
    var body: some View {
        if count > 0 {
            Text(count > 99 ? "99+" : "\(count)")
                .font(.caption2.bold().monospacedDigit())
                .padding(.horizontal, 5)
                .frame(minWidth: 18, minHeight: 18)
                .background(Capsule().fill(MuseTheme.coral))
                .overlay(Capsule().strokeBorder(MuseTheme.sidebar, lineWidth: 2))
                .foregroundStyle(.white)
                .accessibilityHidden(true)
        }
    }
}

/// "Forget Ada?": what forgetting an assistant on this device means. The person confirms.
struct ForgetAssistantMessage: View {
    let name: String
    var body: some View {
        Text("This device stops reaching \(name) and forgets what it kept here. \(name) and everything it knows stay where it runs: to come back, pair again with a new code or add it from your KrewBot account.")
    }
}

#if os(macOS)
// MARK: - the Mac's rail

/// The rail along the left edge of the Mac's window before an assistant's screens show (loading, first run): the
/// assistants' faces alone. Once they show, the faces sit at the top of the navigation rail (RootView).
public struct AssistantRail: View {
    let list: AssistantList

    public init(list: AssistantList) { self.list = list }

    public var body: some View {
        ScrollView(.vertical, showsIndicators: false) {
            AssistantFaces(list: list)
                .padding(.vertical, 8)
                .frame(maxWidth: .infinity)
        }
        // The window's traffic lights sit on top of the rail (about 70 pt wide, 28 pt tall), as in a team chat
        // app: the rail is wide enough for all three, and the first face starts below them.
        .padding(.top, MacRail.top)
        .frame(width: MacRail.width)
        .frame(maxHeight: .infinity)
        .background(MuseTheme.canvas)
        .overlay(alignment: .trailing) { Rectangle().fill(MuseTheme.line).frame(width: 1) }
    }
}

/// The assistants on this Mac, one face each (the one in front marked), the account's not here yet, and Add.
struct AssistantFaces: View {
    let list: AssistantList
    /// The rail's foot (owner, 2026-12-02): only the ones not in front (its face is at the top of the chat), and no
    /// Add (the + under them adds one).
    var othersOnly = false
    @State private var forgetting: Session?

    var body: some View {
        VStack(spacing: 12) {
            ForEach(Array(list.sessions.enumerated()), id: \.element.credentials.serverId) { index, session in
                if !(othersOnly && session === list.active) {
                    AssistantRailButton(session: session, active: session === list.active, index: index) {
                        list.activate(session.credentials.serverId)
                    }
                    .contextMenu { menu(session, index: index) }
                }
            }
            // Assistants on the account not on this Mac yet (D171, D179): a tap adds one.
            ForEach(AccountJoin.shared.rows, id: \.assistant.aid) { row in
                let text = AccountJoin.text(row.state, name: row.assistant.displayName) ?? ""
                Button { Task { try? await AccountJoin.shared.add(row.assistant.aid) } } label: {
                    Image(systemName: row.state == .needsApple ? "person.crop.circle.badge.plus" : "clock")
                        .font(.system(size: 17)).foregroundStyle(MuseTheme.accent)
                        .frame(width: 40, height: 40)
                        .background(Circle().strokeBorder(MuseTheme.accent.opacity(0.4), lineWidth: 1.5))
                        .contentShape(Circle())
                }
                .buttonStyle(.plain)
                .disabled(AccountJoin.shared.busy || row.state == .approval)
                .help(text)
                .accessibilityLabel(text)
            }
            if !othersOnly { addButton }
        }
        .background {
            // ⌘1…⌘9 for the one in front too (its face isn't shown here).
            if othersOnly, let i = list.sessions.firstIndex(where: { $0 === list.active }), i < 9 {
                Button("") {}.keyboardShortcut(KeyEquivalent(Character("\(i + 1)")), modifiers: .command).hidden()
            }
            // ⌃⇥ / ⌃⇧⇥: the next and previous assistant.
            Button("Next assistant") { list.activateNext(1) }.keyboardShortcut(.tab, modifiers: .control).hidden()
            Button("Previous assistant") { list.activateNext(-1) }.keyboardShortcut(.tab, modifiers: [.control, .shift]).hidden()
        }
        .confirmationDialog("Forget \(forgetting.map { AssistantSummary(session: $0).name } ?? "")?",
                            isPresented: .init(get: { forgetting != nil }, set: { if !$0 { forgetting = nil } }), titleVisibility: .visible) {
            Button("Forget", role: .destructive) {
                if let s = forgetting { list.forget(s.credentials.serverId) }
                forgetting = nil
            }
            Button("Cancel", role: .cancel) { forgetting = nil }
        } message: {
            ForgetAssistantMessage(name: forgetting.map { AssistantSummary(session: $0).name } ?? "")
        }
        .accessibilityElement(children: .contain)
        .accessibilityLabel("Assistants")
    }

    @ViewBuilder private func menu(_ session: Session, index: Int) -> some View {
        Button("Open", systemImage: "arrow.right.circle") { list.activate(session.credentials.serverId) }
        Divider()
        Button("Move Up", systemImage: "arrow.up") { list.move(session.credentials.serverId, by: -1) }
            .disabled(index == 0)
        Button("Move Down", systemImage: "arrow.down") { list.move(session.credentials.serverId, by: 1) }
            .disabled(index == list.sessions.count - 1)
        // The Mac's own assistant runs here: it's stopped from Settings, not forgotten.
        if !session.thisDeviceIsHost {
            Divider()
            Button("Forget \(AssistantSummary(session: session).name)…", systemImage: "trash", role: .destructive) { forgetting = session }
        }
    }

    private var addButton: some View {
        Button { list.onAdd?() } label: {
            Image(systemName: "plus")
                .font(.system(size: 15, weight: .semibold))
                .foregroundStyle(.secondary)
                .frame(width: 40, height: 40)
                .background(Circle().strokeBorder(style: StrokeStyle(lineWidth: 1.5, dash: [4, 3])).foregroundStyle(.tertiary))
                .contentShape(Circle())
        }
        .buttonStyle(.plain)
        .help("Add an assistant")
        .accessibilityLabel("Add an assistant")
    }
}

/// One assistant on the rail: its face, a pill on the left for the one in front (a short one on hover), what's new.
struct AssistantRailButton: View {
    let session: Session
    let active: Bool
    let index: Int
    let action: () -> Void
    @State private var hovering = false

    var body: some View {
        let summary = AssistantSummary(session: session)
        Button(action: action) {
            AssistantFace(session: session, size: 40)
                .padding(3)
                .background(RoundedRectangle(cornerRadius: 14, style: .continuous)
                    .fill(active ? MuseTheme.wash : hovering ? MuseTheme.wash.opacity(0.5) : .clear))
                .overlay(alignment: .topTrailing) { NewCountBadge(count: active ? 0 : summary.newCount).offset(x: 6, y: -4) }
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .frame(maxWidth: .infinity)
        .overlay(alignment: .leading) {
            Capsule().fill(MuseTheme.ink)
                .frame(width: 4, height: active ? 28 : hovering ? 12 : 0)
                .animation(.snappy(duration: 0.18), value: active)
                .animation(.snappy(duration: 0.18), value: hovering)
        }
        .onHover { hovering = $0 }
        .hoverTip(summary.description, shortcut: index < 9 ? "⌘\(index + 1)" : nil, edge: .trailing)
        .modifier(NumberShortcut(index: index))
        .accessibilityLabel(summary.description)
        .accessibilityAddTraits(active ? .isSelected : [])
    }
}

/// ⌘1 … ⌘9 for the first nine.
private struct NumberShortcut: ViewModifier {
    let index: Int
    func body(content: Content) -> some View {
        if index < 9 {
            content.keyboardShortcut(KeyEquivalent(Character("\(index + 1)")), modifiers: .command)
        } else {
            content
        }
    }
}
#endif

// MARK: - the iPhone's picker

/// The face of the assistant in front, at the top of the chat list; a dot when another one has something new.
/// Tapping it opens every assistant (AssistantPicker).
struct AssistantSwitcherButton: View {
    let list: AssistantList
    @State private var showing = false

    var body: some View {
        Button { showing = true } label: {
            if let s = list.active {
                AssistantFace(session: s, size: 30, showsStatus: false)
                    .overlay(alignment: .topTrailing) {
                        if list.newElsewhere > 0 {
                            Circle().fill(MuseTheme.coral).frame(width: 10, height: 10)
                                .overlay(Circle().strokeBorder(MuseTheme.sidebar, lineWidth: 2))
                                .offset(x: 3, y: -3)
                        }
                    }
            }
        }
        .buttonStyle(.plain)
        .accessibilityLabel(list.sessions.count > 1 ? "Switch assistant" : "Assistants")
        .accessibilityValue(list.active.map { AssistantSummary(session: $0).name } ?? "")
        .accessibilityHint(list.newElsewhere > 0 ? "Another assistant has something new" : "")
        .sheet(isPresented: $showing) { AssistantPicker(list: list) }
    }
}

/// Every assistant on this device: tap one to bring it to the front; add, reorder or forget.
struct AssistantPicker: View {
    let list: AssistantList
    @Environment(\.dismiss) private var dismiss
    @State private var forgetting: Session?

    var body: some View {
        NavigationStack {
            List {
                Section {
                    ForEach(list.sessions, id: \.credentials.serverId) { session in
                        Button {
                            list.activate(session.credentials.serverId)
                            dismiss()
                        } label: { AssistantPickerRow(session: session, active: session === list.active, live: list.isLive(session)) }
                        .swipeActions {
                            if !session.thisDeviceIsHost {
                                Button("Forget", systemImage: "trash", role: .destructive) { forgetting = session }
                            }
                        }
                    }
                    .onMove { list.move(fromOffsets: $0, toOffset: $1) }
                } footer: {
                    if list.sessions.count > 1 {
                        Text("Each assistant has its own chats, memory and tools. Notifications say which one they're from.")
                    }
                }
                if !AccountJoin.shared.rows.isEmpty {
                    // On the account, not on this iPhone yet (D171, D179).
                    Section { AccountJoinRows() }
                }
                Section {
                    Button {
                        dismiss()
                        // After the sheet goes: the pairing screen is a sheet of its own.
                        DispatchQueue.main.asyncAfter(deadline: .now() + 0.35) { list.onAdd?() }
                    } label: {
                        Label("Add an assistant", systemImage: "plus.circle.fill")
                    }
                }
            }
            .navigationTitle("Assistants")
            #if os(iOS)
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarLeading) { if list.sessions.count > 1 { EditButton() } }
                ToolbarItem(placement: .topBarTrailing) { Button("Done") { dismiss() } }
            }
            #endif
            .confirmationDialog("Forget \(forgetting.map { AssistantSummary(session: $0).name } ?? "")?",
                                isPresented: .init(get: { forgetting != nil }, set: { if !$0 { forgetting = nil } }), titleVisibility: .visible) {
                Button("Forget", role: .destructive) {
                    if let s = forgetting { list.forget(s.credentials.serverId) }
                    forgetting = nil
                    if list.isEmpty { dismiss() }
                }
                Button("Cancel", role: .cancel) { forgetting = nil }
            } message: {
                ForgetAssistantMessage(name: forgetting.map { AssistantSummary(session: $0).name } ?? "")
            }
        }
        .presentationDetents([.medium, .large])
    }
}

struct AssistantPickerRow: View {
    let session: Session
    let active: Bool
    var live = true

    var body: some View {
        let summary = AssistantSummary(session: session, live: live)
        HStack(spacing: 12) {
            AssistantFace(session: session, size: 40, live: live)
            VStack(alignment: .leading, spacing: 2) {
                Text(summary.name).font(MuseTheme.headline).foregroundStyle(MuseTheme.ink).lineLimit(1)
                Label {
                    Text([summary.place, summary.status].compactMap { $0 }.joined(separator: " · "))
                } icon: {
                    Image(systemName: summary.placeSymbol)
                }
                .font(.caption).foregroundStyle(.secondary).lineLimit(1)
            }
            Spacer(minLength: 0)
            NewCountBadge(count: active ? 0 : summary.newCount)
            if active {
                Image(systemName: "checkmark").font(.body.weight(.semibold)).foregroundStyle(MuseTheme.accent)
            }
        }
        .padding(.vertical, 4)
        .contentShape(Rectangle())
        .accessibilityElement(children: .combine)
        .accessibilityLabel(summary.description)
        .accessibilityAddTraits(active ? .isSelected : [])
    }
}

#if os(iOS)
extension ToolbarContent {
    /// No glass behind this item (iOS 26): on the glass, iOS restyles the item for legibility and the face's dark
    /// eyes turn white. The face is round already, so it stands on its own.
    @ToolbarContentBuilder func withoutGlass() -> some ToolbarContent {
        #if compiler(>=6.2)
        if #available(iOS 26, *) {
            sharedBackgroundVisibility(.hidden)
        } else {
            self
        }
        #else
        self
        #endif
    }
}
#endif
