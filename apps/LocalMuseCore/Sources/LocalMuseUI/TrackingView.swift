// Tracking (design §11): a checklist of open loops. Each item has a checkbox and a menu with Open in
// chat, Snooze and Dismiss. Ticking an item done tells the agent (the server does that on its next turn).
import LocalMuseCore
import SwiftUI

struct TrackingView: View {
    let session: Session
    let openChat: (String) -> Void
    @State private var showSnoozed = false
    @State private var error: String?
    /// The item opened by a tap: its details, source and actions (tapping one used to do nothing).
    @State private var opened: TrackingItem.ID?
    // The page in Now, Later and Old (session.trackingGrouped).
    @State private var showMore = false
    @State private var showLater = false
    @State private var showOld = false
    @State private var choosing: TidyChoice?
    @State private var showClosed = false
    /// Just closed from the question about old items: how many, with Undo.
    @State private var tidied: [TrackingItem.ID] = []
    @State private var tidying = false
    /// An answer to the account question is on its way.
    @State private var answering = false

    private var now: Int64 { Int64(Date().timeIntervalSince1970 * 1000) }

    private var open: [TrackingItem] {
        session.trackingItems.filter { $0.state == .open && !isSnoozed($0) }.sorted(by: Self.order)
    }
    private var snoozed: [TrackingItem] {
        session.trackingItems.filter { $0.state == .open && isSnoozed($0) }.sorted { ($0.snoozedUntil ?? 0) < ($1.snoozedUntil ?? 0) }
    }
    /// Closed in the last day (the server sends those), so a mis-tick can be undone.
    private var closed: [TrackingItem] {
        session.trackingItems.filter { $0.state != .open }.sorted { ($0.closedAt ?? 0) > ($1.closedAt ?? 0) }
    }

    private func isSnoozed(_ item: TrackingItem) -> Bool { (item.snoozedUntil ?? 0) > now }

    /// Urgent first, then by due date (undated last), then oldest first.
    static func order(_ a: TrackingItem, _ b: TrackingItem) -> Bool {
        if a.urgent != b.urgent { return a.urgent }
        switch (a.dueDate, b.dueDate) {
        case let (x?, y?) where x != y: return x < y
        case (nil, _?): return false
        case (_?, nil): return true
        default: return a.createdAt < b.createdAt
        }
    }

    var body: some View {
        Group {
            if session.trackingGrouped {
                grouped
            } else if open.isEmpty && snoozed.isEmpty && closed.isEmpty {
                MuseEmptyState(title: "All clear", symbol: "checkmark.seal",
                               detail: "Things that need doing show up here, from your chats and from my check-ins.")
            } else {
                List {
                    if !open.isEmpty {
                        Text(summary).font(.callout).foregroundStyle(.secondary)
                            .listRowSeparator(.hidden).listRowBackground(Color.clear)
                    }
                    ForEach(buckets, id: \.bucket) { group in
                        Section {
                            ForEach(group.items) { row($0) }
                        } header: {
                            Label(group.bucket.title, systemImage: group.bucket.symbol)
                                .font(MuseTheme.headline)
                                .foregroundStyle(group.bucket == .overdue ? MuseTheme.coral : .primary)
                                .textCase(nil)
                                .accessibilityAddTraits(.isHeader)
                        }
                    }
                    if !snoozed.isEmpty {
                        Section {
                            DisclosureGroup("Snoozed (\(snoozed.count))", isExpanded: $showSnoozed) {
                                ForEach(snoozed) { row($0) }
                            }
                            .listRowBackground(Color.clear)
                        }
                    }
                    if !closed.isEmpty {
                        Section { ForEach(closed) { row($0) } } header: { DayHeader(title: "Closed today") }
                    }
                    if let error { Text(error).font(.caption).foregroundStyle(MuseTheme.danger) }
                }
                .listStyle(.plain)
                .animation(.snappy(duration: 0.3), value: session.trackingItems.map { "\($0.id)\($0.state)\($0.snoozedUntil ?? 0)" })
                .musePage(width: MuseTheme.column)
            }
        }
        .background(MuseTheme.canvas)
        .navigationTitle("To-do")
        // No event says when there are old items to ask about.
        .task(id: session.isConnected) { if session.isConnected { try? await session.refreshTracking() } }
        .sheet(item: $choosing) { choice in
            TidyChooser(items: choice.items) { answerTidy(choice.kind, asked: choice.items, close: $0) }
        }
        .sheet(isPresented: $showClosed) { ClosedTracking(session: session) }
        .sheet(isPresented: .init(get: { opened != nil }, set: { if !$0 { opened = nil } })) {
            // The live item, so ticking or snoozing it here shows at once.
            if let item = session.trackingItems.first(where: { $0.id == opened }) {
                TrackingDetail(item: item, snoozed: isSnoozed(item), chatTitle: chatTitle(item),
                               setDone: { done in act { try await session.setTrackingDone(item.id, done: done) } },
                               openInChat: { opened = nil; openInChat(item) },
                               snooze: { until in opened = nil; act { try await session.snoozeTracking(item.id, until: until) } },
                               dismiss: { opened = nil; act { try await session.dismissTracking(item.id) } })
            }
        }
    }

    // MARK: - Now, Later and Old

    private struct TidyChoice: Identifiable {
        let kind: TrackingTidy.Kind
        let items: [TrackingItem]
        var id: String { kind.rawValue }
    }

    private var grouped: some View {
        let groups = session.trackingGroups
        let tidied = stillClosed
        let asked = tidyItems
        return List {
            if groups.now.isEmpty && groups.later.isEmpty && groups.old.isEmpty {
                MuseEmptyState(title: "All clear", symbol: "checkmark.seal",
                               detail: "Things that need doing show up here, from your chats and from my check-ins.")
                    .frame(maxWidth: .infinity, minHeight: 380)
                    .listRowSeparator(.hidden).listRowBackground(Color.clear)
            } else {
                Text(Self.summary(groups)).font(.callout).foregroundStyle(.secondary).plainRow()
            }
            if !groups.now.isEmpty {
                header("Now")
                ForEach(showMore ? groups.now : Array(groups.now.prefix(TrackingGroups.shown))) { item in
                    if item.isAccountQuestion { question(item) } else { row(item) }
                }
                if groups.now.count > TrackingGroups.shown {
                    Button(showMore ? "Show less" : "\(groups.now.count - TrackingGroups.shown) more") { withAnimation(.snappy) { showMore.toggle() } }
                        .buttonStyle(MuseQuietButtonStyle())
                        .accessibilityIdentifier("tracking.more")
                        .plainRow()
                }
            }
            if !groups.later.isEmpty || !groups.old.isEmpty || !asked.isEmpty || !tidied.isEmpty {
                header("The rest")
                if let tidy = session.trackingTidy, !asked.isEmpty {
                    TidyCard(kind: tidy.kind, count: asked.count, enabled: session.isConnected && !tidying,
                             closeAll: { answerTidy(tidy.kind, asked: asked, close: Set(asked.map(\.id))) },
                             choose: { choosing = TidyChoice(kind: tidy.kind, items: asked) },
                             keepAll: { answerTidy(tidy.kind, asked: asked, close: []) })
                        .museCard(padding: 14).plainRow()
                }
                if !tidied.isEmpty {
                    HStack(alignment: .firstTextBaseline, spacing: 10) {
                        Text("\(tidied.count) closed. You can bring \(tidied.count == 1 ? "it" : "them") back for 30 days.")
                            .font(.callout).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
                        Spacer(minLength: 8)
                        Button("Undo", action: undoTidy).buttonStyle(MuseQuietButtonStyle()).disabled(!session.isConnected)
                    }
                    .plainRow()
                }
                folded("Later", groups.later, open: $showLater, id: "tracking.later")
                folded("Old", groups.old, open: $showOld, id: "tracking.old")
            }
            if let error { Text(error).font(.caption).foregroundStyle(MuseTheme.danger).plainRow() }
            Button("Closed in the last 30 days") { showClosed = true }
                .font(.caption).buttonStyle(.plain).foregroundStyle(.secondary).museMinTarget()
                .accessibilityIdentifier("tracking.closed")
                .plainRow()
        }
        .listStyle(.plain)
        .animation(.snappy(duration: 0.3), value: session.trackingItems.map { "\($0.id)\($0.state)\($0.snoozedUntil ?? 0)" })
        .musePage(width: MuseTheme.column)
    }

    static func summary(_ groups: TrackingGroups) -> String {
        [(groups.now.count, "now"), (groups.later.count, "later"), (groups.old.count, "old")]
            .filter { $0.0 > 0 }.map { "\($0.0) \($0.1)" }.joined(separator: " · ")
    }

    private func header(_ title: String) -> some View {
        Text(title).font(MuseTheme.headline).foregroundStyle(.primary).accessibilityAddTraits(.isHeader).plainRow()
    }

    private func question(_ item: TrackingItem) -> some View {
        AccountQuestionCard(item: item, enabled: session.isConnected && !answering,
                            allMine: { answer { try await session.setTrackingDone(item.id, done: true) } },
                            answer: { notice, mine in answer { try await session.answerNotice(item.id, notice: notice, mine: mine) } })
            .museCard(padding: 14)
            .plainRow()
            .contentShape(Rectangle())
            // No Dismiss: only an answer closes it.
            .contextMenu { Section("Snooze") { snoozeChoices(item) } }
    }

    /// A press answers or opens the options, never neither. A second tap doesn't count: the next notice may have moved
    /// under the finger by then, so the card's buttons are off until a moment after the reply.
    private func answer(_ work: @escaping @MainActor () async throws -> Void) {
        tapOrPress {
            guard !answering else { return }
            answering = true
            act {
                defer { answering = false }
                try await work()
                try? await Task.sleep(for: .milliseconds(600))
            }
        }
    }

    @ViewBuilder private func folded(_ title: String, _ items: [TrackingItem], open: Binding<Bool>, id: String) -> some View {
        if !items.isEmpty {
            Button { withAnimation(.snappy) { open.wrappedValue.toggle() } } label: {
                HStack(spacing: 6) {
                    Text(title).font(.body.weight(.semibold))
                    Spacer(minLength: 8)
                    Text("\(items.count)").foregroundStyle(.secondary).monospacedDigit()
                    Image(systemName: "chevron.right").font(.caption.weight(.semibold)).foregroundStyle(.tertiary)
                        .rotationEffect(.degrees(open.wrappedValue ? 90 : 0))
                }
                .museCard(padding: 14)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityValue(open.wrappedValue ? "Open" : "Folded")
            .accessibilityIdentifier(id)
            .plainRow()
            if open.wrappedValue {
                ForEach(items) { item in if item.isAccountQuestion { question(item) } else { row(item) } }
            }
        }
    }

    /// The old items asked about that are still open.
    private var tidyItems: [TrackingItem] {
        guard let tidy = session.trackingTidy else { return [] }
        let open = Dictionary(session.trackingItems.filter { $0.state == .open && !isSnoozed($0) }.map { ($0.id, $0) }, uniquingKeysWith: { $1 })
        return tidy.itemIds.compactMap { open[$0] }
    }

    private func answerTidy(_ kind: TrackingTidy.Kind, asked: [TrackingItem], close: Set<String>) {
        tidying = true
        act {
            defer { tidying = false }
            let ids = asked.map(\.id)
            tidied = try await session.answerTidy(kind, close: ids.filter(close.contains), keep: ids.filter { !close.contains($0) })
        }
    }

    /// Of those just closed, the ones nobody has brought back yet.
    private var stillClosed: [TrackingItem.ID] {
        let open = Set(session.trackingItems.filter { $0.state == .open }.map(\.id))
        return tidied.filter { !open.contains($0) }
    }

    private func undoTidy() {
        let ids = stillClosed
        act {
            // One that can't come back doesn't hold up the others.
            var failed: Error?
            for id in ids { do { try await session.setTrackingDone(id, done: false) } catch { failed = failed ?? error } }
            if let failed { throw failed }
        }
    }

    private func openInChat(_ item: TrackingItem) {
        openChat(session.chats.contains { $0.id == item.chatId } ? item.chatId : (session.mainChat?.id ?? item.chatId))
    }

    private func chatTitle(_ item: TrackingItem) -> String {
        guard let chat = session.chats.first(where: { $0.id == item.chatId }), chat.kind != .main else {
            return session.info?.assistantName ?? session.credentials.name
        }
        return chat.title
    }

    /// When an open item is due, for the sections.
    enum Bucket: Int, CaseIterable {
        case overdue, today, thisWeek, later, noDate
        var title: String {
            switch self {
            case .overdue: "Overdue"
            case .today: "Today"
            case .thisWeek: "This week"
            case .later: "Later"
            case .noDate: "No date"
            }
        }
        var symbol: String {
            switch self {
            case .overdue: "exclamationmark.circle"
            case .today: "sun.max"
            case .thisWeek: "calendar"
            case .later: "calendar.badge.clock"
            case .noDate: "tray"
            }
        }

        static func of(_ item: TrackingItem, calendar: Calendar = .current, now: Date = Date()) -> Bucket {
            guard let day = item.dueDate, let date = TrackingRow.date(day) else { return .noDate }
            let today = calendar.startOfDay(for: now)
            if date < today { return .overdue }
            if calendar.isDate(date, inSameDayAs: today) { return .today }
            if let week = calendar.date(byAdding: .day, value: 7, to: today), date < week { return .thisWeek }
            return .later
        }
    }

    private var buckets: [(bucket: Bucket, items: [TrackingItem])] {
        let grouped = Dictionary(grouping: open) { Bucket.of($0) }
        return Bucket.allCases.compactMap { b in grouped[b].map { (b, $0) } }
    }

    private var summary: String {
        let urgent = open.filter(\.urgent).count
        return "\(open.count) open" + (urgent > 0 ? " · \(urgent) urgent" : "")
    }

    private func row(_ item: TrackingItem) -> some View {
        TrackingRow(item: item, snoozed: isSnoozed(item)) { done in
            act { try await session.setTrackingDone(item.id, done: done) }
        }
        .museCard(padding: 14)
        .listRowSeparator(.hidden)
        .listRowBackground(Color.clear)
        .listRowInsets(EdgeInsets(top: 5, leading: 16, bottom: 5, trailing: 16))
        // A tap anywhere but the tick or the source link opens it.
        .contentShape(Rectangle())
        .onTapGesture { onlyTap { opened = item.id } }
        .accessibilityAddTraits(.isButton)
        .accessibilityHint("Opens its details")
        .contextMenu { menu(item) }
        #if os(iOS)
        .swipeActions(edge: .trailing) {
            if item.state == .open {
                Button(role: .destructive) { act { try await session.dismissTracking(item.id) } } label: { Label("Dismiss", systemImage: "xmark") }
            }
        }
        #endif
    }

    @ViewBuilder private func menu(_ item: TrackingItem) -> some View {
        Button("Open in chat", systemImage: "bubble.left") { openInChat(item) }
        if item.state == .open {
            snoozeMenu(item)
            Divider()
            Button("Dismiss", systemImage: "xmark", role: .destructive) { act { try await session.dismissTracking(item.id) } }
        }
    }

    private func snoozeMenu(_ item: TrackingItem) -> some View {
        Menu("Snooze", systemImage: "moon.zzz") { snoozeChoices(item) }
    }

    private func snoozeChoices(_ item: TrackingItem) -> some View {
        ForEach(SnoozeChoice.all(), id: \.title) { choice in
            Button(choice.title) { act { try await session.snoozeTracking(item.id, until: choice.until) } }
        }
    }

    private func act(_ work: @escaping @MainActor () async throws -> Void) {
        error = nil
        Task { do { try await work() } catch { self.error = error.localizedDescription } }
    }
}

private extension View {
    /// A row without the list's own look.
    func plainRow() -> some View {
        listRowSeparator(.hidden).listRowBackground(Color.clear)
            .listRowInsets(EdgeInsets(top: 5, leading: 16, bottom: 5, trailing: 16))
    }
}

/// A Tracking item opened: all of its status, when it's due, where it came from, the chat it belongs to, and
/// what can be done with it.
struct TrackingDetail: View {
    let item: TrackingItem
    let snoozed: Bool
    let chatTitle: String
    let setDone: (Bool) -> Void
    let openInChat: () -> Void
    let snooze: (Date) -> Void
    let dismiss: () -> Void
    @Environment(\.dismiss) private var close
    @Environment(\.openURL) private var openURL

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 16) {
                    HStack(alignment: .firstTextBaseline, spacing: 8) {
                        Text(item.title).font(.title3.weight(.semibold)).strikethrough(item.state != .open)
                            .fixedSize(horizontal: false, vertical: true)
                        if item.urgent { MuseStatusPill(title: "Urgent", symbol: "flame.fill", tint: MuseTheme.coral) }
                    }
                    if !item.status.isEmpty {
                        Text(item.status).foregroundStyle(.secondary).textSelection(.enabled)
                            .fixedSize(horizontal: false, vertical: true)
                    }
                    VStack(alignment: .leading, spacing: 10) {
                        if let due = item.dueDate {
                            Label("Due \(TrackingRow.dueText(due))", systemImage: "calendar")
                                .foregroundStyle(TrackingRow.isOverdue(due) && item.state == .open ? MuseTheme.danger : .primary)
                        }
                        if snoozed, let until = item.snoozedUntil {
                            Label("Snoozed until \(until.date.formatted(date: .abbreviated, time: .shortened))", systemImage: "moon.zzz")
                        }
                        if let source = source {
                            if let url = AgentLink.url(item.sourceUrl) {
                                Button { openURL(url) } label: { Label(source, systemImage: "arrow.up.right.square") }
                                    .buttonStyle(.borderless).foregroundStyle(MuseTheme.accent)
                            } else {
                                Label(source, systemImage: "link")
                            }
                        }
                        Label("From the chat \(chatTitle)", systemImage: "bubble.left")
                        Label("Added \(item.createdAt.date.formatted(date: .abbreviated, time: .shortened))", systemImage: "clock")
                        if item.state != .open, let closed = item.closedAt {
                            Label("\(item.state == .done ? "Done" : "Dismissed") \(closed.date.formatted(date: .abbreviated, time: .shortened))",
                                  systemImage: item.state == .done ? "checkmark.circle" : "xmark.circle")
                        }
                    }
                    .font(.callout)
                    .foregroundStyle(.secondary)
                    // As the Feed's sheet (owner, 2026-12-02: the buttons were all different sizes): the two main
                    // actions full width, then Snooze and Dismiss as equal tiles.
                    VStack(spacing: 10) {
                        if item.state != .dismissed {
                            Button { setDone(item.state != .done) } label: {
                                Label(item.state == .done ? "Mark not done" : "Mark done",
                                      systemImage: item.state == .done ? "arrow.uturn.backward" : "checkmark")
                                    .lineLimit(1).frame(maxWidth: .infinity)
                            }
                            .buttonStyle(MusePrimaryButtonStyle())
                            .accessibilityIdentifier("tracking.detail.done")
                        }
                        Button(action: openInChat) {
                            Label("Open in chat", systemImage: "bubble.left").lineLimit(1).frame(maxWidth: .infinity)
                        }
                        .buttonStyle(MuseSecondaryButtonStyle())
                        if item.state == .open {
                            HStack(spacing: 8) {
                                Menu {
                                    ForEach(SnoozeChoice.all(), id: \.title) { choice in Button(choice.title) { snooze(choice.until) } }
                                } label: { ActionTileLabel(title: "Snooze", symbol: "moon.zzz") }
                                    .menuIndicator(.hidden)
                                    .buttonStyle(.plain)
                                    .accessibilityLabel("Snooze")
                                ActionTile(title: "Dismiss", symbol: "xmark", tint: MuseTheme.danger, action: dismiss)
                                    .accessibilityLabel("Dismiss")
                            }
                            .padding(.top, 4)
                        }
                    }
                    .frame(maxWidth: .infinity)
                }
                .padding(20)
                .frame(maxWidth: .infinity, alignment: .leading)
            }
            .background(MuseTheme.canvas)
            .navigationTitle("To-do")
            #if os(iOS)
            .navigationBarTitleDisplayMode(.inline)
            #endif
            .toolbar {
                ToolbarItem(placement: .confirmationAction) { Button("Done") { close() } }
            }
        }
        #if os(macOS)
        .frame(minWidth: 420, idealWidth: 460, minHeight: 380)
        #else
        .presentationDetents([.medium, .large])
        #endif
        .accessibilityIdentifier("tracking.detail")
    }

    /// "Gmail · Anna": where it came from.
    private var source: String? {
        let parts = [sourceKind(item.sourceUrl), item.sourceLabel].compactMap { $0 }.filter { !$0.isEmpty }
        return parts.isEmpty ? nil : "From " + parts.joined(separator: " · ")
    }
}

struct SnoozeChoice {
    let title: String
    let until: Date

    /// This evening (if it's still before 18:00), tomorrow morning, and next Monday morning, all at local time.
    static func all(now: Date = Date(), calendar: Calendar = .current) -> [SnoozeChoice] {
        var out: [SnoozeChoice] = []
        if let evening = calendar.date(bySettingHour: 18, minute: 0, second: 0, of: now), evening > now {
            out.append(SnoozeChoice(title: "This evening", until: evening))
        }
        if let tomorrow = calendar.date(byAdding: .day, value: 1, to: now),
           let morning = calendar.date(bySettingHour: 8, minute: 0, second: 0, of: tomorrow) {
            out.append(SnoozeChoice(title: "Tomorrow morning", until: morning))
        }
        if let monday = calendar.nextDate(after: now, matching: DateComponents(hour: 8, minute: 0, weekday: 2), matchingPolicy: .nextTime) {
            out.append(SnoozeChoice(title: "Next week", until: monday))
        }
        return out
    }
}

struct TrackingRow: View {
    let item: TrackingItem
    let snoozed: Bool
    let setDone: (Bool) -> Void
    @Environment(\.openURL) private var openURL

    var body: some View {
        HStack(alignment: .top, spacing: 10) {
            // The account question is answered on the page, not ticked in a search.
            if !item.isAccountQuestion {
                Button { setDone(item.state != .done) } label: {
                    Image(systemName: item.state == .done ? "checkmark.circle.fill" : "circle")
                        .font(.title2.weight(.light))
                        .foregroundStyle(item.state == .done ? AnyShapeStyle(MuseTheme.sage) : AnyShapeStyle(MuseTheme.accent.opacity(0.5)))
                        .contentTransition(.symbolEffect(.replace))
                }
                .tapOnlyButton()
                .symbolEffect(.bounce, value: item.state == .done)
                .animation(.spring(response: 0.3, dampingFraction: 0.6), value: item.state)
                .disabled(item.state == .dismissed)
                .accessibilityLabel(item.state == .done ? "Mark not done" : "Mark done")
            }

            VStack(alignment: .leading, spacing: 3) {
                if item.urgent {
                    // Under the title when both don't fit on one line: next to it, the title was cut off.
                    ViewThatFits(in: .horizontal) {
                        HStack(spacing: 6) { title; urgentPill }
                        VStack(alignment: .leading, spacing: 4) { title; urgentPill }
                    }
                } else {
                    title
                }
                if !item.status.isEmpty, !item.isAccountQuestion { Text(item.status).font(.callout).foregroundStyle(.secondary).lineLimit(2) }
                HStack(spacing: 8) {
                    if let due = item.dueDate, !item.isAccountQuestion { Label(Self.dueText(due), systemImage: "calendar").foregroundStyle(Self.isOverdue(due) && item.state == .open ? MuseTheme.danger : .secondary) }
                    if snoozed, let until = item.snoozedUntil { Label(until.date.formatted(date: .abbreviated, time: .shortened), systemImage: "moon.zzz") }
                    if item.state == .dismissed { Text("Dismissed") }
                    if let label = sourceText {
                        if let url = AgentLink.url(item.sourceUrl) {
                            Button { onlyTap { openURL(url) } } label: { Label(label, systemImage: "arrow.up.right.square") }
                                .buttonStyle(.borderless)
                                .foregroundStyle(MuseTheme.accent)
                        } else {
                            Label(label, systemImage: "link")
                        }
                    }
                }
                .font(.caption)
                .foregroundStyle(.secondary)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .opacity(item.state == .open ? 1 : 0.6)
    }

    private var title: some View {
        Text(item.title).font(.body.weight(.semibold)).strikethrough(item.state != .open)
            .fixedSize(horizontal: false, vertical: true)
    }
    private var urgentPill: some View { MuseStatusPill(title: "Urgent", symbol: "flame.fill", tint: MuseTheme.coral) }

    /// "from Gmail · Anna": where the item came from, as a link when it has one.
    private var sourceText: String? {
        let parts = [sourceKind(item.sourceUrl), item.sourceLabel].compactMap { $0 }.filter { !$0.isEmpty }
        return parts.isEmpty ? nil : "from " + parts.joined(separator: " · ")
    }

    static func date(_ day: String) -> Date? { dayFormat.date(from: day) }

    private static let dayFormat: DateFormatter = {
        let f = DateFormatter()
        f.calendar = Calendar(identifier: .gregorian)
        f.locale = Locale(identifier: "en_US_POSIX")
        f.dateFormat = "yyyy-MM-dd"
        return f
    }()

    static func dueText(_ day: String) -> String {
        guard let date = dayFormat.date(from: day) else { return day }
        if Calendar.current.isDateInToday(date) { return "Today" }
        if Calendar.current.isDateInTomorrow(date) { return "Tomorrow" }
        return date.formatted(.dateTime.weekday(.abbreviated).day().month(.abbreviated))
    }

    static func isOverdue(_ day: String) -> Bool {
        guard let date = dayFormat.date(from: day) else { return false }
        return date < Calendar.current.startOfDay(for: Date())
    }
}

/// The link's app by its exact host ("Gmail"), else the host itself: mail.google.evil.com is never "Gmail".
func sourceKind(_ url: String?) -> String? {
    guard let host = url.flatMap({ URL(string: $0)?.host()?.lowercased() }) else { return nil }
    switch host {
    case "mail.google.com": return "Gmail"
    case "calendar.google.com": return "Calendar"
    case "outlook.office.com", "outlook.office365.com", "outlook.live.com": return "Outlook"
    default: return host.hasPrefix("www.") ? String(host.dropFirst(4)) : host
    }
}
