// The Feed (feed-design.md §6): the MEMORY.md card (where the Feed's interests are) on top, then cards grouped
// by day with a thin "New" divider. Tapping a card opens its source; the menu has Open in chat, Track this,
// Less like this and Hide. On the iPhone, swipe right tracks and swipe left hides.
import LocalMuseCore
import SwiftUI

struct FeedView: View {
    let session: Session
    /// Opens a chat (Open in chat puts a quote of the post in the main chat's composer first).
    let openChat: (String) -> Void
    /// The divider stays where it was when the screen opened; leaving the screen marks everything seen.
    @State private var seenAt: Int64?
    @State private var error: String?
    /// The post open in the detail sheet.
    @State private var selected: FeedPost?

    var body: some View {
        Group {
            #if os(macOS)
            wideFeed
            #else
            ViewThatFits(in: .horizontal) {
                wideFeed.frame(minWidth: 700)
                compactFeed
            }
            #endif
        }
        .scrollContentBackground(.hidden)
        .background(MuseTheme.canvas)
        .listStyle(.plain)
        .navigationTitle("Feed")
        .sheet(item: $selected) { post in
            FeedPostDetail(post: post, menu: { menu(post) }, actions: detailActions(post))
                #if os(iOS)
                .presentationDetents([.medium, .large])
                .presentationDragIndicator(.visible)
                #else
                .frame(minWidth: 460, idealWidth: 520, minHeight: 360)
                #endif
        }
        .onAppear { seenAt = session.feedLastSeenAt }
        .onDisappear { Task { try? await session.markFeedSeen() } }
    }

    private var compactFeed: some View {
        List {
            FeedInstructionsCard(session: session, startExpanded: session.feedPosts.isEmpty, suggestInterests: suggestInterests)
                .listRowSeparator(.hidden).listRowBackground(Color.clear)
            if session.feedPosts.isEmpty {
                emptyState.listRowSeparator(.hidden).listRowBackground(Color.clear)
            }
            ForEach(days, id: \.title) { day in
                Section {
                    ForEach(day.posts) { post in
                        if post.id == firstOlderId, post.id != session.feedPosts.first?.id {
                            NewDivider().listRowSeparator(.hidden).listRowBackground(Color.clear)
                        }
                        card(post)
                            .listRowSeparator(.hidden)
                            .listRowBackground(Color.clear)
                            .listRowInsets(EdgeInsets(top: 6, leading: 16, bottom: 6, trailing: 16))
                            #if os(iOS)
                            .swipeActions(edge: .leading) {
                                Button { act { try await session.trackFeedPost(post.id) } } label: { Label("Track", systemImage: "checklist") }.tint(MuseTheme.sage)
                            }
                            .swipeActions(edge: .trailing) {
                                Button(role: .destructive) { act { try await session.hideFeedPost(post.id) } } label: { Label("Hide", systemImage: "eye.slash") }
                                Button { act { try await session.lessLikeThis(post.id) } } label: { Label("Less", systemImage: "hand.thumbsdown") }.tint(MuseTheme.apricot)
                            }
                            #endif
                    }
                } header: {
                    DayHeader(title: day.title)
                }
            }
            if let error { Text(error).font(.caption).foregroundStyle(MuseTheme.danger) }
        }
        .animation(.snappy(duration: 0.3), value: session.feedPosts.map(\.id))
    }

    private var wideFeed: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 22) {
                MuseSectionHeader(title: "What's new", subtitle: "Worth knowing today, picked from your mail, calendar and the web.")
                FeedInstructionsCard(session: session, startExpanded: false, suggestInterests: suggestInterests)
                if session.feedPosts.isEmpty { emptyState }
                ForEach(days, id: \.title) { day in
                    VStack(alignment: .leading, spacing: 12) {
                        DayHeader(title: day.title)
                        LazyVGrid(columns: [GridItem(.adaptive(minimum: 300), spacing: 16)], alignment: .leading, spacing: 16) {
                            ForEach(day.posts) { post in
                                card(post).transition(.scale(scale: 0.95).combined(with: .opacity))
                            }
                        }
                    }
                }
                if let error { Text(error).foregroundStyle(MuseTheme.danger) }
            }
            .padding(24)
            .frame(maxWidth: 1100)
            .frame(maxWidth: .infinity)
            .animation(.snappy(duration: 0.3), value: session.feedPosts.map(\.id))
        }
    }

    /// One post with its quick actions: Track, Less like this, Hide, and the menu for the rest.
    private func card(_ post: FeedPost) -> some View {
        VStack(alignment: .leading, spacing: 12) {
            FeedCard(post: post, isNew: isNew(post)) { selected = post }
            HStack(spacing: 6) {
                Button { act { try await session.trackFeedPost(post.id) } } label: {
                    Label("Track", systemImage: "checklist").font(.caption.weight(.semibold))
                        .padding(.horizontal, 10).padding(.vertical, 6)
                        .foregroundStyle(MuseTheme.accent)
                        .background(MuseTheme.wash, in: Capsule())
                }
                .help("Add to Tracking")
                Spacer()
                iconButton("hand.thumbsdown", label: "Show less like this") { act { try await session.lessLikeThis(post.id) } }
                iconButton("eye.slash", label: "Hide this post") { act { try await session.hideFeedPost(post.id) } }
                Menu { menu(post) } label: {
                    Image(systemName: "ellipsis").frame(width: 28, height: 28).contentShape(Rectangle())
                }
                .menuIndicator(.hidden)
                .fixedSize()
                .foregroundStyle(.secondary)
                .accessibilityLabel("Post actions")
            }
            .buttonStyle(.plain)
            .disabled(!session.isConnected)
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
        .museCard()
        .contextMenu { menu(post) }
    }

    private func detailActions(_ post: FeedPost) -> FeedPostActions {
        FeedPostActions(
            askMuse: { selected = nil; openInChat(post) },
            track: { selected = nil; act { try await session.trackFeedPost(post.id) } },
            lessLikeThis: { selected = nil; act { try await session.lessLikeThis(post.id) } },
            hide: { selected = nil; act { try await session.hideFeedPost(post.id) } })
    }

    private func iconButton(_ symbol: String, label: String, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            Image(systemName: symbol).font(.caption).foregroundStyle(.secondary)
                .frame(width: 28, height: 28).contentShape(Rectangle())
        }
        .help(label)
        .accessibilityLabel(label)
    }

    private func isNew(_ post: FeedPost) -> Bool {
        guard let seenAt else { return false }
        return post.updatedAt > seenAt
    }

    // MARK: - grouping

    private struct Day { let title: String; let posts: [FeedPost] }

    private var days: [Day] {
        let cal = Calendar.current
        var out: [Day] = []
        for post in session.feedPosts {
            let title = Self.dayTitle(post.updatedAt.date, calendar: cal)
            if out.last?.title == title { out[out.count - 1] = Day(title: title, posts: out[out.count - 1].posts + [post]) } else { out.append(Day(title: title, posts: [post])) }
        }
        return out
    }

    static func dayTitle(_ date: Date, calendar: Calendar = .current) -> String {
        if calendar.isDateInToday(date) { return "Today" }
        if calendar.isDateInYesterday(date) { return "Yesterday" }
        return date.formatted(.dateTime.weekday(.abbreviated).day().month(.abbreviated))
    }

    /// The first post the user has already seen; the "New" divider goes above it.
    private var firstOlderId: String? {
        guard let seenAt else { return nil }
        return session.feedPosts.first { $0.updatedAt <= seenAt }?.id
    }

    // MARK: - actions

    @ViewBuilder private func menu(_ post: FeedPost) -> some View {
        if let q = post.searchQuery {
            Section("Found by searching “\(q)”") { postActions(post) }
        } else {
            postActions(post)
        }
        Divider()
        Button("Hide", systemImage: "eye.slash", role: .destructive) { act { try await session.hideFeedPost(post.id) } }
    }

    @ViewBuilder private func postActions(_ post: FeedPost) -> some View {
        Button("Open in chat", systemImage: "bubble.left") { openInChat(post) }
        Button("Track this", systemImage: "checklist") { act { try await session.trackFeedPost(post.id) } }
        Button("Less like this", systemImage: "hand.thumbsdown") { act { try await session.lessLikeThis(post.id) } }
    }

    /// Like Tracking's Open in chat, quoting the post in the main chat's composer.
    private func openInChat(_ post: FeedPost) {
        guard let main = session.mainChat else { return }
        let source = [post.sourceLabel, post.sourceUrl].compactMap { $0 }.joined(separator: " · ")
        session.drafts[main.id] = "> \(post.title)\n> \(post.body)\(source.isEmpty ? "" : "\n> \(source)")\n\n"
        openChat(main.id)
    }

    private func suggestInterests() {
        guard let main = session.mainChat else { return }
        session.drafts[main.id] = "Suggest a few interests for my Feed from what you know about me, and add the ones I pick to my memory."
        openChat(main.id)
    }

    private func act(_ work: @escaping () async throws -> Void) {
        error = nil
        Task { do { try await work() } catch { self.error = error.localizedDescription } }
    }

    @ViewBuilder private var emptyState: some View {
        VStack(spacing: 12) {
            MuseEmptyState(title: "Nothing new yet", symbol: "sun.horizon.fill",
                           detail: "I check your mail and calendar every \(session.info?.checkIn.everyHours ?? 2) hours and post what's worth knowing here.")
            if session.accounts.isEmpty {
                Label("Connect your mail and calendar in Settings → Connections so I have something to look at.", systemImage: "envelope.badge")
                    .font(.callout).foregroundStyle(MuseTheme.coral).multilineTextAlignment(.center)
            }
        }
        .frame(maxWidth: .infinity)
        .padding(.vertical, 24)
    }
}

/// "Today", "Yesterday", "Mon 3 Nov" above a day's posts.
struct DayHeader: View {
    let title: String
    var body: some View {
        Text(title).font(MuseTheme.headline).foregroundStyle(.primary)
            .textCase(nil)
            .accessibilityAddTraits(.isHeader)
    }
}

struct FeedCard: View {
    let post: FeedPost
    var isNew = false
    /// Opens the post's detail; without it, a tap opens the source.
    var onOpen: (() -> Void)?
    @Environment(\.openURL) private var openURL

    var body: some View {
        Button {
            if let onOpen { onOpen() } else if let s = post.sourceUrl, let url = URL(string: s) { openURL(url) }
        } label: {
            VStack(alignment: .leading, spacing: 8) {
                HStack(spacing: 8) {
                    Image(systemName: icon).font(.system(size: 11, weight: .bold)).foregroundStyle(tint)
                        .frame(width: 24, height: 24)
                        .background(tint.opacity(0.14), in: RoundedRectangle(cornerRadius: 7, style: .continuous))
                    Text(meta).font(.caption).foregroundStyle(.secondary).lineLimit(1)
                    Spacer(minLength: 0)
                    if isNew { Circle().fill(MuseTheme.coral).frame(width: 7, height: 7).accessibilityLabel("New") }
                }
                Text(post.title).font(MuseTheme.headline).lineLimit(2).fixedSize(horizontal: false, vertical: true)
                Text(post.body).font(.callout).foregroundStyle(.secondary).lineLimit(3).fixedSize(horizontal: false, vertical: true)
            }
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityHint(onOpen != nil ? "Shows the whole post" : post.sourceUrl == nil ? "" : "Opens the source")
    }

    var tint: Color {
        switch post.sourceType {
        case .gmail: MuseTheme.coral
        case .calendar: MuseTheme.sage
        case .app where post.appKind == .mail: MuseTheme.coral
        case .app where post.appKind == .calendar: MuseTheme.sage
        case .web, .app: MuseTheme.accent
        case .friend: MuseTheme.apricot
        }
    }

    var icon: String {
        switch post.sourceType {
        case .gmail: "envelope.fill"
        case .calendar: "calendar"
        case .web: "globe"
        case .app where post.appKind == .mail: "envelope.fill"
        case .app where post.appKind == .calendar: "calendar"
        case .app: "square.grid.2x2.fill"
        case .friend: "person.2.fill"
        }
    }

    /// "Gmail · Acme Bank · 09:41 · Updated"
    var meta: String {
        var parts: [String] = []
        switch post.sourceType {
        case .gmail: parts.append("Gmail")
        case .calendar: parts.append("Calendar")
        case .friend: parts.append("Ask a friend")
        case .web: if let host = post.sourceUrl.flatMap(URL.init(string:))?.host() { parts.append(host.replacingOccurrences(of: "www.", with: "")) }
        case .app: break // The label is "Linear · linear.app": the app and the link's real host.
        }
        if post.sourceType != .web, let label = post.sourceLabel { parts.append(label) }
        parts.append(post.updatedAt.date.formatted(date: .omitted, time: .shortened))
        if post.isUpdated { parts.append("Updated") }
        return parts.joined(separator: " · ")
    }
}

struct NewDivider: View {
    var body: some View {
        HStack(spacing: 8) {
            Capsule().fill(MuseTheme.coral.opacity(0.5)).frame(height: 1)
            Text("Seen before").font(.caption2.weight(.semibold)).foregroundStyle(MuseTheme.coral)
            Capsule().fill(MuseTheme.coral.opacity(0.5)).frame(height: 1)
        }
        .accessibilityLabel("Newer posts above")
    }
}

/// MEMORY.md (where the Feed's interests are) as a card: collapsed to 2 lines with Edit; the agent's latest change in one line with Undo.
struct FeedInstructionsCard: View {
    let session: Session
    let startExpanded: Bool
    let suggestInterests: () -> Void
    @State private var instructions: FeedInstructions?
    @State private var draft = ""
    @State private var editing = false
    @State private var error: String?

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack {
                Label { Text("Instructions") } icon: { Image(systemName: "slider.horizontal.3").foregroundStyle(MuseTheme.accent) }
                    .font(MuseTheme.headline)
                Spacer()
                if editing {
                    Button("Cancel") { editing = false }.buttonStyle(MuseQuietButtonStyle())
                    Button("Save") { save() }.buttonStyle(MusePrimaryButtonStyle()).disabled(draft == instructions?.text)
                } else {
                    Button("Edit") { draft = instructions?.text ?? ""; editing = true }.buttonStyle(MuseSecondaryButtonStyle()).disabled(instructions == nil || !session.isConnected)
                }
            }
            if editing {
                TextEditor(text: $draft).font(.callout).frame(minHeight: 160).scrollContentBackground(.hidden)
                    .padding(8).background(MuseTheme.canvas, in: RoundedRectangle(cornerRadius: MuseTheme.radiusSmall, style: .continuous))
                Button("Suggest interests", systemImage: "sparkles", action: suggestInterests).buttonStyle(MuseQuietButtonStyle())
            } else if let text = instructions?.text {
                Text("What I look for and how often I post.").font(.callout).foregroundStyle(.secondary)
                MuseDetails(title: "Read instructions", text: text, initiallyOpen: startExpanded)
            }
            if let change = instructions?.lastAgentChange, !editing {
                HStack(spacing: 6) {
                    Image(systemName: "sparkles").foregroundStyle(.secondary)
                    Text("\(change.summary) · \(change.at.date, style: .relative) ago").font(.caption).foregroundStyle(.secondary).lineLimit(1)
                    Spacer()
                    Button("Undo") { run { try await session.undoFeedInstructions() } }.buttonStyle(MuseQuietButtonStyle()).font(.caption)
                }
            }
            if let error { Text(error).font(.caption).foregroundStyle(MuseTheme.danger) }
        }
        .museCard()
        .buttonStyle(.borderless)
        .task(id: session.isConnected) {
            guard session.isConnected else { return }
            if let i = try? await session.feedInstructions() {
                instructions = i

            }
        }
    }

    private func save() {
        let text = draft
        run { try await session.setFeedInstructions(text) } then: { editing = false }
    }

    private func run(_ work: @escaping () async throws -> FeedInstructions, then: @escaping () -> Void = {}) {
        error = nil
        Task {
            do { instructions = try await work(); then() } catch { self.error = error.localizedDescription }
        }
    }
}

/// What the detail sheet's buttons do.
struct FeedPostActions {
    let askMuse: () -> Void
    let track: () -> Void
    let lessLikeThis: () -> Void
    let hide: () -> Void
}

/// A Feed post in full (a sheet): the source, the whole text, why it was picked, and the actions.
struct FeedPostDetail<MenuContent: View>: View {
    let post: FeedPost
    @ViewBuilder let menu: () -> MenuContent
    let actions: FeedPostActions
    @Environment(\.openURL) private var openURL
    @Environment(\.dismiss) private var dismiss

    private var card: FeedCard { FeedCard(post: post) }

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 18) {
                HStack(spacing: 10) {
                    Image(systemName: card.icon).font(.system(size: 14, weight: .bold)).foregroundStyle(card.tint)
                        .frame(width: 32, height: 32)
                        .background(card.tint.opacity(0.14), in: RoundedRectangle(cornerRadius: 9, style: .continuous))
                    Text(card.meta).font(.callout).foregroundStyle(.secondary)
                    Spacer()
                    Button { dismiss() } label: { Image(systemName: "xmark").font(.callout.weight(.semibold)) }
                        .buttonStyle(.plain).foregroundStyle(.secondary)
                        .keyboardShortcut(.cancelAction)
                        .accessibilityLabel("Close")
                }
                Text(post.title).font(MuseTheme.title).fixedSize(horizontal: false, vertical: true)
                MuseMarkdown(text: post.body).font(.body)
                VStack(alignment: .leading, spacing: 4) {
                    Label("Why I picked this", systemImage: "sparkles").font(.caption.weight(.semibold)).foregroundStyle(MuseTheme.accent)
                    if let q = post.searchQuery {
                        Text("Found by searching “\(q)”").font(.callout).foregroundStyle(.secondary)
                    } else {
                        // TODO(design): FeedPost has no reason field for mail/calendar posts; a generic line until it does.
                        Text("It came in with your \(post.sourceType == .calendar || post.appKind == .calendar ? "calendar" : post.sourceType == .gmail || post.appKind == .mail ? "mail" : post.sourceType == .app ? "apps" : "news") and looked worth knowing.")
                            .font(.callout).foregroundStyle(.secondary)
                    }
                }
                .padding(12)
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(MuseTheme.wash.opacity(0.5), in: RoundedRectangle(cornerRadius: MuseTheme.radiusSmall, style: .continuous))
                VStack(spacing: 10) {
                    HStack(spacing: 10) {
                        if let s = post.sourceUrl, let url = URL(string: s) {
                            Button { openURL(url) } label: {
                                Label(openTitle, systemImage: "arrow.up.right.square").frame(maxWidth: .infinity)
                            }
                            .buttonStyle(MusePrimaryButtonStyle())
                        }
                        Button(action: actions.askMuse) {
                            Label("Ask about this", systemImage: "bubble.left.and.text.bubble.right").frame(maxWidth: .infinity)
                        }
                        .buttonStyle(MuseSecondaryButtonStyle())
                    }
                    HStack(spacing: 18) {
                        Button("Track", systemImage: "checklist", action: actions.track)
                        Button("Less like this", systemImage: "hand.thumbsdown", action: actions.lessLikeThis)
                        Button("Hide", systemImage: "eye.slash", role: .destructive, action: actions.hide)
                        Spacer()
                        Menu { menu() } label: { Image(systemName: "ellipsis.circle") }
                            .menuIndicator(.hidden).fixedSize()
                            .accessibilityLabel("Post actions")
                    }
                    .buttonStyle(MuseQuietButtonStyle())
                }
            }
            .padding(24)
        }
        .background(MuseTheme.canvas)
        // TODO(design): no per-post read API; the Feed marks everything seen when you leave it.
    }

    private var openTitle: String {
        switch post.sourceType {
        case .gmail: "Open in Gmail"
        case .calendar: "Open in Calendar"
        case .web: "Open page"
        case .app: post.sourceLabel.flatMap { $0.components(separatedBy: " · ").first }.map { "Open in \($0)" } ?? "Open"
        case .friend: "Review and ask"
        }
    }
}

extension FeedPost {
    enum AppKind { case mail, calendar }
    /// An app post that is really mail or a calendar event (Gmail or Google Calendar through Composio, Outlook): it
    /// looks like the same post from a connected account (B11, 2026-11-26: the Feed's Gmail came only through Composio).
    var appKind: AppKind? {
        guard sourceType == .app, let host = sourceUrl.flatMap(URL.init(string:))?.host()?.lowercased() else { return nil }
        if host == "mail.google.com" || host.hasPrefix("outlook.") { return .mail }
        if host == "calendar.google.com" { return .calendar }
        return nil
    }
}
