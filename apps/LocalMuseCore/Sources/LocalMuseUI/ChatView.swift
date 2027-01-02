// A chat: streaming messages, tool activity, approval cards and attachments, plus the composer.
import LocalMuseCore
import PhotosUI
import SwiftUI
import UniformTypeIdentifiers

/// iOS 18 and macOS 15 report the content's height: when it changes (rows measured or laid out again) while the
/// chat was at its end, it goes back there. The bottom marker can't tell: it has already scrolled out of view by then.
private struct StaysAtEnd: ViewModifier {
    let settle: () -> Void
    /// Whether the scroll position is at the end (its geometry, not whether the end marker was drawn).
    var atEnd: (Bool) -> Void = { _ in }

    func body(content: Content) -> some View {
        if #available(iOS 18, macOS 15, *) {
            content.onScrollGeometryChange(for: [CGFloat].self) { [$0.contentSize.height, $0.visibleRect.maxY] } action: { old, new in
                if old[0] != new[0], ChatView.atEnd(visibleMaxY: old[1], contentHeight: old[0]) { settle() }
                atEnd(ChatView.atEnd(visibleMaxY: new[1], contentHeight: new[0]))
            }
        } else {
            content
        }
    }
}

/// iOS 18 and macOS 15 say when the person is moving the scroll view (their finger on it, or its fling after).
private struct TracksDragging: ViewModifier {
    let changed: (Bool) -> Void

    func body(content: Content) -> some View {
        if #available(iOS 18, macOS 15, *) {
            content.onScrollPhaseChange { _, phase in changed(phase == .tracking || phase == .interacting || phase == .decelerating) }
        } else {
            content
        }
    }
}

/// Whether the chat's end is on screen (new text follows it), and whether something came below it (the "New" pill).
/// Its own object, read only by the tray and the pill: the end marker crossing the screen's edge re-ran the whole
/// chat, whose new layout moved the marker back across, without end (the iPhone froze).
@Observable
final class ChatEnd {
    var atBottom = true
    var newBelow = false
}

/// The chat's rows. iOS 18 and macOS 15: a plain stack, every loaded message drawn (50 a page). A lazy stack draws
/// only the rows it thinks are on screen, and on iOS 27 it left a chat blank until it was scrolled: after the first
/// message of a new side chat, when the chat got its name, sometimes on opening the main chat (owner, 2026-12-04;
/// 1.1.0 did it too). Before, the lazy stack, and the end marker's onAppear/onDisappear say where the end is
/// (a plain stack's rows "appear" once, so there the scroll geometry says it: StaysAtEnd).
private struct ChatStack<Content: View>: View {
    @ViewBuilder let content: () -> Content

    static var lazy: Bool {
        if #available(iOS 18, macOS 15, *) { false } else { true }
    }

    var body: some View {
        if Self.lazy {
            LazyVStack(alignment: .leading, spacing: 4, content: content)
        } else {
            VStack(alignment: .leading, spacing: 4, content: content)
        }
    }
}

/// Reads `ChatEnd` in its own body, so a change redraws only what's inside.
private struct ChatEndReader<Content: View>: View {
    let end: ChatEnd
    @ViewBuilder let content: (ChatEnd) -> Content
    var body: some View { content(end) }
}

#if os(iOS) && compiler(>=6.4)
private extension View {
    /// Scrolling to the latest reply on launch must not minimize the assistant button.
    @ViewBuilder func keepChatHeaderVisible() -> some View {
        if #available(iOS 27, *) {
            toolbarMinimizationBehavior(.never, for: .navigationBar)
        } else {
            self
        }
    }
}
#endif

struct ChatView: View {
    let session: Session
    let chat: Chat
    /// A worker's transcript: live, no composer; the user talks to the chat's agent instead.
    var readOnly = false
    @State private var loadError: String?
    private var loadKey: String { "\(chat.id)-\(session.isConnected)-\(session.transcriptRevision)" }
    @State private var loadedKey: String?
    @State private var waitLabel: String?

    private var readThrough: String? {
        guard loadedKey == loadKey, session.isConnected, scenePhase == .active, !readOnly,
              chat.unreadCount > 0, !messages.contains(where: { $0.status == .streaming }), let last = shown.last else { return nil }
        return last.id
    }

    /// The bottom of the chat is on screen: new text follows it; otherwise a "New" pill offers to jump.
    @State private var end = ChatEnd()
    @State private var chatWidth: CGFloat = 0
    /// A card's field has the keyboard (the sign-in code, ChatFieldFocusKey): the message it's in. The chat holds
    /// still meanwhile, rather than following the end on each frame of the keyboard and each new message.
    @State private var focusedField: String?
    /// The scrolls that follow the first one to the end (see settleAtBottom); a newer request replaces it.
    @State private var settleTask: Task<Void, Never>?
    /// The person's finger is on the chat (iOS 18, macOS 15): nothing scrolls it to the end meanwhile.
    @State private var dragging = false
    /// A width change waiting for the resize to finish, and whether the chat was at its end when it began.
    @State private var resizeTask: Task<Void, Never>?
    @State private var resizeWasAtBottom = false
    /// Whether the chat was at its end when the app left the foreground: it's put back there on return.
    @State private var atBottomWhenLeft = false
    @Environment(\.scenePhase) private var scenePhase
    /// The reply that just finished, for Muse's brief happy squint.
    @State private var justDone: String?

    /// The chat's messages; friends' notes only while Friends (alpha) is on (FriendsGate.showsMessage).
    private var messages: [Message] { (session.messages[chat.id] ?? []).filter(session.friendsGate.showsMessage) }
    /// What the person sent that hasn't reached the assistant yet (the outbox).
    private var outgoing: [OutgoingMessage] { session.outbox[chat.id] ?? [] }
    /// Muse is working and her reply isn't the last message (none yet, or a notice or card came after it), or a
    /// message is on its way to her: her thinking dots at the bottom.
    private var waiting: Bool { typing == .bottom }
    private var typing: Typing {
        Self.typing(messages, busy: chat.busy, sending: session.isSending(in: chat.id), preparing: preparingModel != nil)
    }
    /// The model on the Mac downloading or loading: what's sent meanwhile waits for it, and its card says so.
    private var preparingModel: LocalModelInfo? {
        guard !readOnly, session.info?.model.provider == ModelProvider.macLocal.rawValue,
              let local = session.info?.localModel, local.isPreparing else { return nil }
        return local
    }

    /// Where the reply's one set of typing dots goes.
    enum Typing: Equatable { case none, bottom, inMessage(String) }

    /// One set of typing dots per reply, at the bottom (seen 2026-11-23: a notice or a card the server posts
    /// mid-reply goes after the reply's agent message, which is still streaming with no text yet; that message
    /// kept its own dots after its tool group while the bottom ones showed too). Only the last message shows
    /// them itself: an agent message still streaming, whenever it's between steps (MessageView.working).
    /// While the model on the Mac gets ready, its card is the sign: no dots (seen on a test Mac: dots for minutes
    /// under the download read as the assistant typing all that time).
    static func typing(_ messages: [Message], busy: Bool, sending: Bool, preparing: Bool = false) -> Typing {
        if preparing { return .none }
        if let last = messages.last, last.author == .agent, last.status == .streaming {
            return .inMessage(last.id)
        }
        return sending || (busy && messages.last?.author != .agent) ? .bottom : .none
    }
    private var lastAgentId: String? { messages.last { $0.author == .agent }?.id }
    private var offersStarters: Bool {
        chat.kind == .main && !readOnly && loadedKey == loadKey && session.hasMoreMessages[chat.id] != true && !session.isGuestHere
            && !session.starterIdeas.isEmpty && Self.offersStarters(messages, busy: chat.busy, sending: !outgoing.isEmpty)
    }
    /// A few ideas to start with, until the person's first message: once the assistant's greeting is there in full.
    static func offersStarters(_ messages: [Message], busy: Bool, sending: Bool) -> Bool {
        !busy && !sending && !messages.contains { $0.author == .user }
            && (messages.isEmpty || messages.contains { $0.author == .agent && $0.status == .complete })
    }
    /// The messages shown: a reply still waiting for its first word, with a notice posted after it, is left out
    /// (seen 2026-11-25: an empty bubble above a scheduled task's notice while the bottom dots showed too). Its
    /// dots are the bottom ones; it shows once it has something.
    private var shown: [Message] { Self.shown(messages, typing: typing) }
    /// The "I need you" tray points to a card off screen: not to the one just above it at the chat's end (seen
    /// 2026-12-01: the add-account card with "I need you · Connect Gmail" right under it).
    static func trayShows(_ need: NeedsYou, lastShownId: String?, atBottom: Bool) -> Bool {
        !(atBottom && need.messageId == lastShownId)
    }
    static func shown(_ messages: [Message], typing: Typing) -> [Message] {
        messages.filter { m in
            !(m.author == .agent && m.status == .streaming && m.parts.isEmpty && typing != .inMessage(m.id))
        }
    }
    @Environment(\.museNavigate) private var navigate
    /// What waits on the user here; the main chat also gathers approvals waiting in other chats.
    private var workerQuestions: [Worker] {
        session.workers.filter { $0.chatId == chat.id && $0.question?.kind == "card" }
    }

    private var needs: [NeedsYou] {
        var out = NeedsYou.find(in: messages, approvals: session.pendingApprovals.filter { $0.chatId == chat.id })
        out += workerQuestions.compactMap { worker in
            guard let q = worker.question else { return nil }
            return NeedsYou(id: q.id, messageId: q.id, title: worker.title, symbol: "person.badge.key.fill")
        }
        out += workerApprovals.filter { $0.0.status == .pending }.map { a, _ in
            NeedsYou(id: "approval-\(a.id)", messageId: "worker-approval-\(a.id)", title: a.action, symbol: "hand.raised.fill")
        }
        if chat.kind == .main {
            let mine = session.workerIds(of: chat.id)
            let elsewhere = session.pendingApprovals.filter { $0.chatId != chat.id && $0.parentChatId != chat.id && !mine.contains($0.chatId) }
            if !elsewhere.isEmpty {
                out.append(NeedsYou(id: "approvals-elsewhere", messageId: "",
                                    title: elsewhere.count == 1 ? "1 approval waiting in another chat" : "\(elsewhere.count) approvals waiting in other chats",
                                    symbol: "hand.raised.fill"))
            }
        }
        return out
    }

    /// Its workers' approvals waiting: shown here too, with the worker's name; answering clears both.
    /// The chat comes from the approval, so a card outlives its worker's row; the title from the row.
    private var workerApprovals: [(Approval, String?)] {
        let mine = session.workers.filter { $0.chatId == chat.id }
        return session.approvals.filter { $0.status == .pending || ApprovalCard.offersTryAgain($0, workers: mine) }.compactMap { a in
            mine.contains { $0.id == a.chatId } || a.parentChatId == chat.id ? (a, session.workerName(a)) : nil
        }
    }

    /// One of the chat's open browsers, live, as Muse's card (owner, 2026-12-03); every one is in the panel's Browser
    /// tab too.
    private func browserCard(_ browser: BrowserInfo) -> some View {
        // Keep the overall task under the avatar and the current step on the card.
        let worker = session.workers.first { $0.id == browser.chatId && $0.unended }
        return BrowserSessionCard(session: session, browser: browser, activity: worker.map { Self.browserStep($0, url: browser.url) })
            .frame(maxWidth: 420, alignment: .leading)
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(.top, 10)
            .id("browser-\(browser.id)")
            .transition(.opacity)
    }

    /// Shared pages carry no worker ID. Only infer one when its lifetime is unambiguous.
    /// On older servers a last-use timestamp can identify ongoing work but cannot date a closed page.
    private static func browserWorkers(_ page: BrowserInfo, workers: [Worker]) -> [Worker] {
        if let scoped = workers.first(where: { $0.id == page.chatId }) { return [scoped] }
        return workers.filter { w in
            guard w.chatId == page.chatId, w.state != .waiting else { return false }
            guard let opened = page.openedAt else { return w.state == .running && w.startedAt <= page.lastUsedAt }
            return w.startedAt <= opened && (w.endedAt ?? .max) >= opened
        }
    }

    /// Both live previews and finished snapshots use the same history. A later direct use
    /// supersedes a launch. A shared page with competing owners stays outside their replies.
    @MainActor private struct BrowserHistory {
        let messages: [Message]
        let launches: [Int]
        let direct: [String: Int]

        init(_ messages: [Message], ids: Set<String>) {
            self.messages = messages
            launches = messages.indices.filter { i in
                messages[i].author == .agent && messages[i].parts.contains {
                    if case .tool(let t) = $0 { ChatView.startsWorker(t) } else { false }
                }
            }
            let index = Dictionary(messages.enumerated().map { ($1.id, $0) }, uniquingKeysWith: { a, _ in a })
            direct = BrowserOpenings.openers(ids, in: messages).compactMapValues { index[$0] }
        }

        func owner(_ page: BrowserInfo, workers: [Worker]) -> (reply: String, worker: Worker?)? {
            let candidates = ChatView.browserWorkers(page, workers: workers)
            let worker = candidates.count == 1 ? candidates.first : nil
            let time = worker?.startedAt ?? page.openedAt ?? page.lastUsedAt
            let launch = launches.last { messages[$0].createdAt <= time }
            // Without worker records, only a stable open time can outrank a direct reference.
            let fallback = candidates.isEmpty && !workers.contains { $0.chatId == page.chatId }
            let canOverride = !candidates.isEmpty || (fallback && page.openedAt != nil)
            if let use = direct[page.id], !canOverride || use >= (launch ?? 0) {
                return (messages[use].id, nil)
            }
            guard let launch, worker != nil || fallback else { return nil }
            return (messages[launch].id, worker)
        }
    }

    static func placeBrowsers(_ browsers: [BrowserInfo], in messages: [Message], workers: [Worker] = [])
        -> (after: [String: [BrowserInfo]], unplaced: [BrowserInfo], owners: [String: Worker]) {
        guard !browsers.isEmpty else { return ([:], [], [:]) }
        let history = BrowserHistory(messages, ids: Set(browsers.map(\.id)))
        var after: [String: [BrowserInfo]] = [:], unplaced: [BrowserInfo] = []
        var owners: [String: Worker] = [:]
        for browser in browsers {
            guard let owner = history.owner(browser, workers: workers) else {
                unplaced.append(browser)
                continue
            }
            after[owner.reply, default: []].append(browser)
            owners[browser.id] = owner.worker
        }
        return (after, unplaced, owners)
    }

    /// Between steps show just the site. A full URL can include private query parameters.
    static func browserStep(_ worker: Worker, url: String) -> String {
        if worker.question != nil { return "Waiting for you" }
        let step = worker.doing?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        // The server may infer a site from a command that worked across multiple tabs.
        // Prefer the preview's actual host over that guess.
        let inferredSite = step.hasPrefix("Looked at ") || step.hasPrefix("Looking at ")
        if !step.isEmpty, step != worker.title, !inferredSite, step != "Using the browser" { return step }
        let site = BrowserOpenings.domain(url)
        return site.isEmpty ? "Browsing" : site
    }

    /// What a reply is doing in browser `id`: its latest step there, as it's running ("Entering Stockholm as the
    /// destination") or as it went; nil when it hasn't acted in it (Muse's browser card, owner 2026-12-13).
    static func browserActivity(_ parts: [Part], browserId id: String) -> String? {
        let steps: [ToolPart] = parts.compactMap { if case .tool(let t) = $0 { t } else { nil } }
        return steps.last { usedBrowser($0) == id }?.line
    }

    /// The browser a step opened or acted in, if it's a browser step: a reply that reuses a browser left open shows
    /// its card too (Muse's; seen 2026-12-13, a reply reusing one showed none).
    static func usedBrowser(_ tool: ToolPart) -> String? {
        if let id = openedBrowser(tool) { return id }
        guard tool.rawName.contains("browser_"), let input = tool.input,
              // Compact JSON, cut short when long: the id as text, not parsed.
              let r = input.range(of: #""browser":"b\d+""#, options: .regularExpression) else { return nil }
        return String(input[r].dropFirst(#""browser":""#.count).dropLast())
    }

    /// Closed pages belong to the browsing chat, which can be a child of the visible chat.
    /// Bind each to one launch reply, even when several searches reuse a browser id.
    static func finishedByReply(_ messages: [Message], workers: [Worker], finished: [String: FinishedBrowser])
        -> [String: [Worker]] {
        guard !finished.isEmpty, let chat = messages.first?.chatId else { return [:] }
        let mine = workers.filter { $0.chatId == chat }
        let history = BrowserHistory(messages, ids: Set(finished.values.map { $0.info.id }))
        var result: [String: [Worker]] = [:]
        for w in mine.filter({ $0.state == .done }).sorted(by: { $0.startedAt > $1.startedAt }) {
            guard let page = finished[w.id] ?? finished[chat], page.closedAt >= w.startedAt, hasPage(page.info.url),
                  let owner = history.owner(page.info, workers: mine), owner.worker?.id == w.id else { continue }
            result[owner.reply, default: []].append(w)
        }
        return result
    }

    static func startsWorker(_ tool: ToolPart) -> Bool {
        ["Agent", "Task", "task", "subagent"].contains(tool.rawName)
    }

    static func hasPage(_ url: String) -> Bool {
        guard let scheme = URL(string: url)?.scheme?.lowercased() else { return false }
        return scheme == "http" || scheme == "https" || scheme == "data"
    }

    static func stoppableWork(_ workers: [Worker], in chat: String) -> [Worker] {
        workers.filter { $0.chatId == chat && $0.scheduleId == nil && $0.unended }
    }

    nonisolated static func coordinatesWork(_ t: ToolPart) -> Bool {
        let name = t.rawName.replacingOccurrences(of: "^(mcp__krewbot__|krewbot_)", with: "", options: .regularExpression)
        return ["Agent", "Task", "task", "subagent", "TaskOutput", "TaskStop", "worker_read",
                "worker_stop", "worker_correct", "workers_list"].contains(name)
    }

    static func openedBrowser(_ tool: ToolPart) -> String? {
        guard tool.rawName.hasSuffix("browser_open"), let output = tool.output, output.hasPrefix("Opened browser ") else { return nil }
        let id = String(output.dropFirst("Opened browser ".count).prefix { $0 != "." && !$0.isWhitespace })
        return id.isEmpty ? nil : id
    }

    #if DEBUG
    /// How many times a chat's body has run: the layout loop's test (it ran without end, the iPhone froze).
    nonisolated(unsafe) static var bodyRuns = 0
    #endif

    var body: some View {
        #if DEBUG
        let _ = Self.bodyRuns += 1
        #endif
        VStack(spacing: 0) {
            if session.desktopGate.shows(.activity) && session.state == .connected {
                DesktopActivity(session: session)
            }
            ScrollViewReader { proxy in
                ScrollView {
                    ChatStack {
                        if session.hasMoreMessages[chat.id] == true {
                            Button("Load earlier messages") { Task { try? await session.loadOlderMessages(chat.id) } }
                                .buttonStyle(MuseQuietButtonStyle())
                                .frame(maxWidth: .infinity)
                        }
                        // Once per pass, not per row: each row re-checking the whole chat made a pass O(n²).
                        let list = shown, typing = self.typing, lastAgentId = self.lastAgentId, needsYou = !needs.isEmpty
                        // Its workers' browsers too: a worker browses while the chat goes on (Muse's, 2026-12-13).
                        let mine = session.workerIds(of: chat.id).union([chat.id])
                        let completed = Self.finishedByReply(list, workers: session.workers, finished: session.finishedBrowsers)
                        let visible = session.browsers.filter { browser in
                            mine.contains(browser.chatId) && (browser.takenOver || browser.chatId == chat.id
                                || Self.hasPage(browser.url))
                        }
                        let placed = Self.placeBrowsers(visible, in: list, workers: session.workers)
                        // A page from unloaded history stays reachable without displacing the answer.
                        let fallback = placed.unplaced.isEmpty ? nil : Self.previewFallback(list)
                        ForEach(Array(list.enumerated()), id: \.element.id) { i, message in
                            if let label = Self.timeLabel(list, i) {
                                Text(label).font(.caption.weight(.medium)).foregroundStyle(.secondary)
                                    .frame(maxWidth: .infinity).padding(.top, 14).padding(.bottom, 6)
                            }
                            if message.id == fallback {
                                ForEach(placed.unplaced) { browser in browserCard(browser) }
                            }
                            MessageView(session: session, message: message,
                                        endsGroup: Self.endsGroup(list, i),
                                        lively: message.id == lastAgentId,
                                        mood: mood(for: message, lastAgentId: lastAgentId, needsYou: needsYou),
                                        showsTyping: typing == .inMessage(message.id),
                                        browsers: placed.after[message.id] ?? [], browserOwners: placed.owners,
                                        completed: completed[message.id] ?? [])
                                .id(message.id)
                                .padding(.top, Self.startsGroup(list, i) ? 10 : 0)
                                .transition(.asymmetric(insertion: .move(edge: .bottom).combined(with: .opacity), removal: .opacity))
                        }
                        ForEach(outgoing) { item in
                            OutgoingMessageView(session: session, item: item)
                                .id(item.id)
                                .padding(.top, messages.last?.author == .user ? 0 : 10)
                                .transition(.move(edge: .bottom).combined(with: .opacity))
                        }
                        if let local = preparingModel {
                            LocalModelCard(info: local)
                                .frame(maxWidth: 420, alignment: .leading)
                                .frame(maxWidth: .infinity, alignment: .leading)
                                .padding(.top, 10)
                                .id("local-model")
                                .transition(.opacity)
                        }
                        if fallback == nil {
                            ForEach(placed.unplaced) { browser in browserCard(browser) }
                        }
                        ForEach(workerQuestions) { worker in
                            if let q = worker.question {
                                VStack(alignment: .leading, spacing: 4) {
                                    Text(worker.title).font(.caption).foregroundStyle(.secondary)
                                    WorkerRequest(session: session, workerId: worker.id, messageId: q.id)
                                }
                                .id(q.id)
                                .padding(.top, 10)
                            }
                        }
                        ForEach(workerApprovals, id: \.0.id) { a, title in
                            VStack(alignment: .leading, spacing: 4) {
                                if let title { Text(title).font(.caption).foregroundStyle(.secondary) }
                                ApprovalCard(session: session, approval: a)
                            }
                            .id("worker-approval-\(a.id)")
                            .padding(.top, 10)
                        }
                        if chat.busy, chat.modelWait != nil, preparingModel == nil, let waitLabel {
                            Text(waitLabel).font(.caption).foregroundStyle(.secondary)
                                .accessibilityIdentifier("chat.modelWait")
                        }
                        if waiting {
                            HStack(alignment: .bottom, spacing: 10) { MuseAvatar(size: 30, mood: .thinking); MuseTypingIndicator() }
                                .padding(.top, 10)
                                .transition(.opacity.combined(with: .scale(scale: 0.9, anchor: .bottomLeading)))
                        }
                        if !messages.isEmpty, offersStarters {
                            StarterIdeas(session: session)
                                .frame(maxWidth: 520, alignment: .leading)
                                .padding(.top, 18)
                                .transition(.opacity)
                        }
                        Color.clear.frame(height: 1).id("bottom")
                            // In the lazy stack only: a plain stack's marker appears once (StaysAtEnd says it there).
                            .onAppear { if ChatStack<EmptyView>.lazy { end.atBottom = true; end.newBelow = false } }
                            .onDisappear { if ChatStack<EmptyView>.lazy { end.atBottom = false } }
                    }
                    .animation(.spring(response: 0.35, dampingFraction: 0.85), value: messages.count)
                    .animation(.spring(response: 0.35, dampingFraction: 0.85), value: outgoing.count)
                    .animation(.easeOut(duration: 0.2), value: waiting)
                    #if os(macOS)
                    // One centered column, as Muse's (owner, 2026-12-02): the messages and the composer share it.
                    .frame(maxWidth: MuseTheme.column)
                    .padding(.horizontal, 20).padding(.top, ChatHeader.height).padding(.bottom, 24)
                    .frame(maxWidth: .infinity)
                    .environment(\.chatWidth, min(chatWidth, MuseTheme.column))
                    #else
                    // The whole width of the screen (iPhone): long replies and tables read better than in a
                    // narrow column.
                    .padding(.horizontal, 20).padding(.vertical, 24)
                    .frame(maxWidth: .infinity)
                    .environment(\.chatWidth, chatWidth)
                    #endif
                    .environment(\.chatDidExpand) { if end.atBottom { keepAtBottom(proxy) } }
                }
                .overlay {
                    // Not over a browser the chat has open (its live card is in the transcript, 2026-12-03).
                    if messages.isEmpty && outgoing.isEmpty && !waiting && !session.browsers.contains(where: { $0.chatId == chat.id }) {
                        ChatGreeting(session: session, chat: chat, loaded: loadedKey == loadKey)
                    }
                }
                .overlay(alignment: .bottom) {
                    ChatEndReader(end: end) { end in
                        if end.newBelow && !end.atBottom {
                            Button { withAnimation { proxy.scrollTo("bottom", anchor: .bottom) } } label: {
                                Label("New", systemImage: "arrow.down").font(.caption.weight(.semibold))
                                    .padding(.horizontal, 12).padding(.vertical, 7)
                                    .foregroundStyle(MuseTheme.accentInk).background(MuseTheme.accent, in: Capsule())
                                    .shadow(color: .black.opacity(0.15), radius: 6, y: 2)
                            }
                            .buttonStyle(.plain)
                            .padding(.bottom, 8)
                            .transition(.move(edge: .bottom).combined(with: .opacity))
                        }
                    }
                }
                .defaultScrollAnchor(.bottom)
                // A card's field took the keyboard: its card is brought into view once, when the keyboard is up.
                // Following the end meanwhile scrolled the card away under the person's finger on every keyboard
                // frame, and the paste menu rarely got to show (2026-11-24).
                .onPreferenceChange(ChatFieldFocusKey.self) { id in
                    guard id != focusedField else { return }
                    focusedField = id
                    settleTask?.cancel()
                    guard let id else { return }
                    Task { @MainActor in
                        try? await Task.sleep(for: .seconds(Self.keyboardSettleSeconds))
                        guard focusedField == id else { return }
                        withAnimation(.easeOut(duration: 0.2)) { proxy.scrollTo(id, anchor: .bottom) }
                    }
                }
                #if os(iOS)
                // The keyboard goes when the conversation is touched: dragged down with it, or on a tap (buttons
                // and links in messages still work), so the whole chat shows.
                .scrollDismissesKeyboard(.interactively)
                .simultaneousGesture(TapGesture().onEnded {
                    UIApplication.shared.sendAction(#selector(UIResponder.resignFirstResponder), to: nil, from: nil, for: nil)
                })
                #endif
                // Turning the phone, folding or unfolding it, the keyboard, or the composer growing as you type
                // changes the room for the chat: stay on the newest message. A new width (the sidebar sliding in
                // or out, a window being resized) is taken once it stops changing: taken on every frame of the
                // slide, it re-wrapped every bubble and scrolled four times a frame, and the chat flickered and
                // jumped (seen live).
                .onGeometryChange(for: CGSize.self) { CGSize(width: $0.size.width, height: $0.size.height + $0.safeAreaInsets.bottom) } action: { size in
                    if chatWidth == 0 { chatWidth = size.width }
                    guard Self.widthChanged(from: chatWidth, to: size.width) || resizeTask != nil else {
                        if Self.followsEnd(atBottom: end.atBottom, focusedField: focusedField, dragging: dragging) { settleAtBottom(proxy) }
                        return
                    }
                    if resizeTask == nil { resizeWasAtBottom = end.atBottom }
                    resizeTask?.cancel()
                    resizeTask = Task { @MainActor in
                        try? await Task.sleep(for: .milliseconds(Self.resizeSettleMs))
                        if Task.isCancelled { return }
                        chatWidth = size.width
                        resizeTask = nil
                        if resizeWasAtBottom { settleAtBottom(proxy) }
                    }
                }
                .onChange(of: messages.last?.id) { _, _ in
                    // What you just sent always shows; replies follow only while you're at the end.
                    if messages.last?.author == .user { end.newBelow = false; settleAtBottom(proxy, animated: true) } else { follow(proxy, animated: true) }
                }
                .onChange(of: messages.last?.text.count) { _, _ in follow(proxy, animated: false) }
                // Before any text, a reply grows by its parts (tool rows, then the thinking bubble): follow
                // those too, or they grow under the composer and the end marker leaves the view unfollowed.
                .onChange(of: messages.last?.parts.count) { _, _ in follow(proxy, animated: true) }
                // The typing dots aren't news: they never raise "New" (it sat on top of them, seen 2026-12-01).
                .onChange(of: waiting) { _, _ in follow(proxy, animated: true, flagsNew: false) }
                .onChange(of: outgoing.last?.id) { _, id in
                    if id != nil { end.newBelow = false; settleAtBottom(proxy, animated: true) }
                }
                .onChange(of: messages.last?.status) { old, new in
                    follow(proxy, animated: true)
                    if old == .streaming, new == .complete, let id = messages.last?.id {
                        justDone = id
                        Task { try? await Task.sleep(for: .seconds(1.6)); if justDone == id { justDone = nil } }
                    }
                }
                .onAppear { settleAtBottom(proxy) }
                .onChange(of: chat.id, initial: true) { _, id in if !readOnly { session.usageChat(id) } }
                // Back in the foreground, iOS lays the text out again (it changes the traits for the app
                // switcher's snapshot): rows get new heights while the scroll view keeps its offset from the top,
                // so a chat left at the end of a long reply reopened in its middle (seen on the iPhone).
                .onChange(of: scenePhase) { old, new in
                    if old == .active { atBottomWhenLeft = end.atBottom } else if new == .active, atBottomWhenLeft { settleAtBottom(proxy) }
                }
                .modifier(StaysAtEnd(settle: { if !dragging { settleAtBottom(proxy) } }, atEnd: { atEnd in
                    if atEnd != end.atBottom { end.atBottom = atEnd }
                    if atEnd { end.newBelow = false }
                }))
                .modifier(TracksDragging { on in
                    dragging = on
                    if on { settleTask?.cancel() }
                })
                .safeAreaInset(edge: .bottom, spacing: 0) {
                    VStack(spacing: 0) {
                        // No worker rows here (owner 2026-12-14: people don't care about workers): what one does shows
                        // as its browser's card and the status under the face; the panel's Background tab lists them.
                        if let first = needs.first {
                            let count = needs.count
                            let lastShownId = workerApprovals.isEmpty ? (workerQuestions.last?.question?.id ?? shown.last?.id) : shown.last?.id
                            ChatEndReader(end: end) { end in
                                if Self.trayShows(first, lastShownId: lastShownId, atBottom: end.atBottom) {
                                    NeedsYouTray(session: session, first: first, count: count) {
                                        if first.messageId.isEmpty { navigate?(.approvals) } else { withAnimation { proxy.scrollTo(first.messageId, anchor: .center) } }
                                    }
                                    .padding(.horizontal, 16)
                                    .transition(.move(edge: .bottom).combined(with: .opacity))
                                }
                            }
                        }
                        if let loadError { Text(loadError).font(.caption).foregroundStyle(MuseTheme.danger).padding(.horizontal) }
                        if !readOnly { Composer(session: session, chat: chat) }
                    }
                    #if os(macOS)
                    .frame(maxWidth: MuseTheme.column + 32)
                    #endif
                    .frame(maxWidth: .infinity)
                    // The messages fade out behind the message box, none showing under or around it (Muse's).
                    .background(alignment: .bottom) {
                        LinearGradient(stops: [.init(color: MuseTheme.canvas.opacity(0), location: 0),
                                               .init(color: MuseTheme.canvas, location: 0.35)],
                                       startPoint: .top, endPoint: .bottom)
                            .padding(.top, -24)
                            .ignoresSafeArea(edges: .bottom)
                            .allowsHitTesting(false)
                    }
                    .animation(.snappy, value: needs.first?.id)
                }
            }
        }
        .background(MuseTheme.canvas.ignoresSafeArea())
        #if os(iOS)
        // The Mac's chat has no title: its face names it (ChatHeader), and beside a page (the side-by-side chat) an
        // empty title would take the page's.
        .navigationTitle(navigationTitle)
        #endif
        #if os(iOS)
        // As on the Mac: messages scrolled up under the see-through title bar showed through it, a blurred
        // bubble beside the title (seen 2026-12-01). The bar takes the chat's own color.
        .toolbarBackground(MuseTheme.canvas, for: .navigationBar)
        .toolbarBackground(.visible, for: .navigationBar)
        #if compiler(>=6.4)
        .keepChatHeaderVisible()
        #endif
        #endif
        #if os(macOS)
        // The window's toolbar is see-through (RootView), so in a chat the messages scrolled up under the title
        // and showed through it (a beta tester, 2026-11-25). A strip in the chat's own color fills the
        // toolbar's height: the title sits on it and the messages go behind it. (.toolbarBackground here
        // doesn't win over RootView's on the Mac: seen in the UI test's screenshot.)
        .overlay(alignment: .top) {
            // The messages fade out as they pass under the title bar (Muse's), instead of a solid strip.
            GeometryReader { geo in
                LinearGradient(colors: [MuseTheme.canvas, MuseTheme.canvas.opacity(0.85), MuseTheme.canvas.opacity(0)],
                               startPoint: .top, endPoint: .bottom)
                    .frame(height: geo.safeAreaInsets.top + ChatHeader.height + 8)
                    .ignoresSafeArea(edges: .top)
            }
            .allowsHitTesting(false)
            .accessibilityHidden(true)
        }
        // Who you're talking to is drawn at the top by RootView (MacChatTopBar), centered on this column.

        #endif
        .task(id: loadKey) {
            let key = loadKey
            loadedKey = nil
            guard session.isConnected else { return }
            do {
                try await session.loadMessages(chat.id)
                try Task.checkCancellation()
                loadError = nil
                loadedKey = key
            } catch { if !Task.isCancelled { loadError = error.localizedDescription } }
        }
        .background {
            ChatEndReader(end: end) { end in
                let visible = end.atBottom ? readThrough : nil
                Color.clear.task(id: visible) {
                    if let id = visible { await session.markRead(chat.id, through: id) }
                }
            }
        }
        .task(id: chat.modelWait) {
            waitLabel = nil
            guard let stage = chat.modelWait else { return }
            do { try await Task.sleep(for: .milliseconds(750)) } catch { return }
            switch stage {
            case "queued": waitLabel = "Waiting for a model slot…"
            case "recovering": waitLabel = "Restarting the local model…"
            case "prefill": waitLabel = "Reading chat context…"
            case "summarizing": waitLabel = "Summarizing this long chat…"
            default: break
            }
        }
    }

    /// Some models omit the icon. Only decorate familiar, unambiguous activities.
    /// Keep the original title for history, approvals and completion.
    static func activityTitle(_ title: String) -> String {
        let words = title.lowercased().split(whereSeparator: { $0.isWhitespace })
        guard (2...4).contains(words.count),
              words.allSatisfy({ $0.allSatisfy(\.isLetter) }) else { return title }
        let neutral: Set<Substring> = [
            "checking", "comparing", "finding", "searching", "looking", "up", "for", "the", "best", "cheapest",
            "hours", "opening", "prices", "tickets", "availability", "options", "schedules",
            "controllo", "confronto", "ricerca", "cerco", "verifica", "orari", "prezzi", "biglietti", "dei", "degli"
        ]
        let topics = words.filter { !neutral.contains($0) }
        guard topics.count == 1 else { return title }
        let icon: String
        switch topics[0] {
        case "aquarium", "aquariums", "acquario", "acquari": icon = "🐠"
        case "flight", "flights", "volo", "voli": icon = "✈️"
        case "shoes", "sneakers", "scarpe": icon = "👟"
        case "pizza", "pizzerias", "pizzerie": icon = "🍕"
        case "restaurants", "ristoranti": icon = "🍽️"
        case "hotels", "hotel", "alberghi": icon = "🏨"
        case "trains", "train", "treni": icon = "🚆"
        case "weather", "meteo": icon = "🌤️"
        default: return title
        }
        return "\(icon) \(title)"
    }

    /// What the chat's assistant is doing, said under its face at the top (Muse's, owner 2026-12-13): what it waits
    /// on, else the step running ("Searching the web"), else Thinking while the chat is busy.
    static func status(_ messages: [Message], busy: Bool, workers: [Worker] = []) -> String? {
        guard busy || messages.last?.status == .streaming else {
            // Its workers in the background, as Muse's "Searching flights" while its task runs: keep the goal stable across steps.
            if let active = workers.last(where: { $0.state == .running && $0.question == nil }) { return activityTitle(active.title) }
            return workers.contains { $0.question != nil } ? "Waiting for your answer" : nil
        }
        let reply = messages.last { $0.author == .agent && $0.status == .streaming }
        let tools: [ToolPart] = reply?.parts.compactMap { if case .tool(let t) = $0 { t } else { nil } } ?? []
        if tools.contains(where: { $0.status == .awaitingApproval }) { return "Waiting for your approval" }
        if let t = tools.last(where: { $0.status == .running }) {
            if coordinatesWork(t) { return ToolPart.thinking.summary }
            if t.rawName.hasSuffix("browser_show_user") { return "Waiting for you in the browser" }
            if t.rawName.contains("browser_") { return "Browsing" }
            // Tool details (including full search queries) belong in the step history.
            let action = t.line.components(separatedBy: ": ")[0]
            return action.isEmpty || action.count > 40 ? "Working" : action
        }
        return ToolPart.thinking.summary
    }

    #if os(iOS)
    private var navigationTitle: String {
        chat.kind == .main ? (session.info?.assistantName ?? "Main") : chat.title
    }
    #endif

    /// How long the chat's width has to hold still before bubbles re-wrap to it.
    static let resizeSettleMs = 150

    /// Whether the chat's width really changed (not a sub-point wobble), so its bubbles must re-wrap.
    static func widthChanged(from old: CGFloat, to new: CGFloat) -> Bool { abs(old - new) >= 1 }

    /// Whether a scroll view showing `visibleMaxY` of `contentHeight` is at its end (within a line).
    static func atEnd(visibleMaxY: CGFloat, contentHeight: CGFloat) -> Bool { visibleMaxY >= contentHeight - 24 }

    /// Scrolls to the newest message, then again a moment later. A LazyVStack only estimates the height of rows
    /// it hasn't drawn yet, so one scroll can land short of the real end (the last lines of a long reply under
    /// the composer: "pushed outside the window") or past it (a blank view, seen on macOS 14), and the
    /// bottom marker then wrongly says you've scrolled away, so nothing corrects it. Once the rows near the end
    /// have been laid out, scrolling again puts it where it belongs.
    private func settleAtBottom(_ proxy: ScrollViewProxy, animated: Bool = false) {
        if animated { withAnimation(.easeOut(duration: 0.25)) { proxy.scrollTo("bottom", anchor: .bottom) } } else { proxy.scrollTo("bottom", anchor: .bottom) }
        correctAtBottom(proxy)
    }

    /// The later scrolls only: used by follow, which has scrolled already.
    private func correctAtBottom(_ proxy: ScrollViewProxy) {
        settleTask?.cancel()
        settleTask = Task { @MainActor in
            for delay in [0.05, 0.3, 0.8] {
                try? await Task.sleep(for: .seconds(delay))
                if Task.isCancelled || dragging { return }
                proxy.scrollTo("bottom", anchor: .bottom)
            }
        }
    }


    /// Follows the end while opened details grow, then once more after they've been laid out.
    private func keepAtBottom(_ proxy: ScrollViewProxy) {
        Task { @MainActor in
            for delay in [0.0, 0.3] {
                try? await Task.sleep(for: .seconds(delay))
                withAnimation(.snappy(duration: 0.25)) { proxy.scrollTo("bottom", anchor: .bottom) }
            }
        }
    }

    /// Whether the chat keeps to its newest message when its room changes or a message comes: only at the end, and
    /// not while a card's field has the keyboard (it would scroll the field away as the person types or pastes).
    /// Never while the person is dragging it: a new chat's first message is shorter than the screen, so its end
    /// stays in view and every frame of the keyboard going down pulled it back under their finger (it flickered
    /// when scrolled up, seen 2026-12-02).
    static func followsEnd(atBottom: Bool, focusedField: String?, dragging: Bool = false) -> Bool {
        atBottom && focusedField == nil && !dragging
    }

    /// How long the keyboard takes to come up, before the focused card is scrolled into view.
    static let keyboardSettleSeconds = 0.35

    private func follow(_ proxy: ScrollViewProxy, animated: Bool, flagsNew: Bool = true) {
        guard Self.followsEnd(atBottom: end.atBottom, focusedField: focusedField, dragging: dragging) else {
            if flagsNew { end.newBelow = true }
            return
        }
        if animated { withAnimation(.easeOut(duration: 0.25)) { proxy.scrollTo("bottom", anchor: .bottom) } } else { proxy.scrollTo("bottom", anchor: .bottom) }
        correctAtBottom(proxy)
    }

    private func mood(for message: Message, lastAgentId: String?, needsYou: Bool) -> MuseAvatar.Mood {
        if message.status == .streaming { return .thinking }
        if message.status == .error { return .oops }
        guard message.id == lastAgentId else { return .idle }
        if needsYou { return .waiting }
        if justDone == message.id { return .done }
        return .idle
    }

    // MARK: grouping

    /// Messages over 30 minutes apart start a new block with a time label.
    static let gap: Int64 = 30 * 60 * 1000

    static func timeLabel(_ m: [Message], _ i: Int) -> String? {
        guard i == 0 || m[i].createdAt - m[i - 1].createdAt >= gap else { return nil }
        let date = m[i].createdAt.date
        let cal = Calendar.current
        let time = date.formatted(date: .omitted, time: .shortened)
        if cal.isDateInToday(date) { return "Today \(time)" }
        if cal.isDateInYesterday(date) { return "Yesterday \(time)" }
        return "\(date.formatted(.dateTime.weekday(.wide).day().month(.abbreviated))) \(time)"
    }

    private static func sameGroup(_ m: [Message], _ a: Int, _ b: Int) -> Bool {
        m[a].author == m[b].author && m[b].createdAt - m[a].createdAt < gap
    }
    static func startsGroup(_ m: [Message], _ i: Int) -> Bool { i == 0 || !sameGroup(m, i - 1, i) }
    static func previewFallback(_ list: [Message]) -> String? {
        guard let last = list.last, last.author == .agent else { return nil }
        for i in list.indices.reversed() {
            if list[i].parts.contains(where: AgentBlock.isVisible) { return list[i].id }
            if startsGroup(list, i) { break }
        }
        return last.id
    }
    static func endsGroup(_ m: [Message], _ i: Int) -> Bool {
        for j in (i + 1)..<m.count {
            if !sameGroup(m, j - 1, j) { break }
            if m[j].parts.contains(where: AgentBlock.isVisible) { return false }
        }
        return true
    }
}

/// Something in this chat waiting on the user: an approval, or a card asking for a login, a secret or a step.
struct NeedsYou: Identifiable {
    let id: String
    let messageId: String
    let title: String
    let symbol: String
    /// The app's logo in place of the symbol (a connection card): bundled, or one the server keeps.
    var logo: String?
    var logoKey: String?

    static func find(in messages: [Message], approvals: [Approval]) -> [NeedsYou] {
        var out: [NeedsYou] = []
        for message in messages {
            for part in message.parts {
                switch part {
                case .tool(let t):
                    if t.status == .awaitingApproval, let id = t.approvalId, let a = approvals.first(where: { $0.id == id }) {
                        out.append(NeedsYou(id: "approval-\(id)", messageId: message.id, title: a.action, symbol: "hand.raised.fill"))
                    }
                case .card(let c) where c.done != true && c.undone != true:
                    if let title = cardTitle(c) {
                        out.append(NeedsYou(id: "\(message.id)-\(c.card.rawValue)", messageId: message.id, title: title.0, symbol: title.1,
                                            logo: c.connector?.logo, logoKey: c.connector?.logoKey))
                    }
                default: break
                }
            }
        }
        return out
    }

    static func cardTitle(_ c: CardPart) -> (String, String)? {
        switch c.card {
        case .vaultRequest: c.vault.map { ("Add \($0.name) to the vault", "key.fill") }
        case .secretRequest: c.secret?.error == nil ? ("I need a key from you", "key.fill") : nil
        case .browserLogin: c.login.map { ($0.newPassword == true ? "New password for \($0.site)" : "Log in to \($0.site)", "person.badge.key.fill") }
        case .connectorRequest: c.connector.map { ($0.action == .addAccount ? "Add another \($0.name) account" : "Connect \($0.name)", "puzzlepiece.extension.fill") }
        case .macAccess: c.access?.kind == "messages" || c.access == nil ? ("Turn on Messages?", "message.fill")
            : (MacPermissionCard.titles[c.access!.kind] ?? "Allow this on your Mac?", "lock.shield")
        case .cookieImport: ("Import cookies?", "key.horizontal.fill")
        case .browserProfile: (c.profile?.use == true ? "Which Chrome profile should I use?" : "Start the browser from your Chrome?", "person.crop.rectangle.stack.fill")
        case .browserAccess: ("Chrome needs you", "globe.badge.chevron.backward")
        case .siteLogin: c.siteLogin.map { ($0.borrow == true ? "Use your browsers' cookies for sites with bot checks?" : $0.profiles == nil ? "Check where you're signed in?" : "Sign in to \($0.site)?", "person.badge.key.fill") }
        case .bugReport: ("Send a bug report?", "ladybug")
        case .training: c.training.map { ($0.title, "hand.raised.fill") }
        default: nil
        }
    }
}

/// Pinned above the message box while something here waits on the user.
struct NeedsYouTray: View {
    var session: Session?
    let first: NeedsYou
    let count: Int
    let review: () -> Void

    var body: some View {
        HStack(spacing: 10) {
            MuseAvatar(size: 24, mood: .waiting)
            if let logo = first.logo {
                ConnectionIcon(id: logo, size: 22)
            } else if let key = first.logoKey, let session {
                ServerLogo(session: session, key: key, size: 22)
            } else {
                Image(systemName: first.symbol).foregroundStyle(MuseTheme.coral)
            }
            VStack(alignment: .leading, spacing: 1) {
                Text(count > 1 ? "I need you for \(count) things" : "I need you").font(.caption.weight(.semibold)).foregroundStyle(MuseTheme.coral)
                Text(first.title).font(.callout).lineLimit(1).truncationMode(.tail)
            }
            Spacer(minLength: 8)
            Button("Review", action: review).buttonStyle(MusePrimaryButtonStyle())
        }
        .padding(.horizontal, 12).padding(.vertical, 8)
        .background(MuseTheme.surface, in: RoundedRectangle(cornerRadius: MuseTheme.radius, style: .continuous))
        .overlay(RoundedRectangle(cornerRadius: MuseTheme.radius, style: .continuous).strokeBorder(MuseTheme.coral.opacity(0.35)))
        .shadow(color: MuseTheme.coral.opacity(0.12), radius: 10, y: 3)
        .accessibilityElement(children: .combine)
    }
}

/// An empty chat: Muse says hello by name and offers a few things to start with, based on what's set up.
struct ChatGreeting: View {
    let session: Session
    let chat: Chat
    /// Its messages are here: until then an empty chat may only look empty, and an idea starts with one tap.
    let loaded: Bool
    @State private var appeared = false

    var body: some View {
        VStack(spacing: 18) {
            ZStack {
                Circle().fill(MuseTheme.softGlow).frame(width: 140, height: 140).blur(radius: 8)
                MuseAvatar(size: 80, mood: .happy)
            }
            VStack(spacing: 6) {
                Text(greeting).font(MuseTheme.display).multilineTextAlignment(.center)
                Text(chat.kind == .main ? "What can I do for you?" : "What's this chat about?")
                    .font(.callout).foregroundStyle(.secondary)
            }
            if chat.kind == .main {
                if session.starterIdeas.isEmpty || session.isGuestHere {
                    FlowChips(items: suggestions) { session.enqueue($0, in: chat.id) }
                        .frame(maxWidth: 520)
                } else if loaded {
                    StarterIdeas(session: session).frame(maxWidth: 520)
                }
            }
        }
        .padding(32)
        .scaleEffect(appeared ? 1 : 0.95).opacity(appeared ? 1 : 0)
        .onAppear { withAnimation(.spring(response: 0.5, dampingFraction: 0.75)) { appeared = true } }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
    }

    private var greeting: String {
        let hour = Calendar.current.component(.hour, from: .now)
        let part = hour < 5 ? "Hello" : hour < 12 ? "Good morning" : hour < 18 ? "Good afternoon" : "Good evening"
        guard chat.kind == .main else { return "A fresh page" }
        if let name = session.info?.userName, !name.isEmpty { return "\(part), \(name)!" }
        return "\(part)!"
    }

    /// From what's real: mail when an account is connected, Tracking when it has items; starters otherwise.
    private var suggestions: [String] {
        var out = ["What's on today?"]
        if !session.accounts.isEmpty { out.append("Catch me up on mail") }
        if session.trackingItems.contains(where: { $0.state == .open }) { out.append("What's waiting on me?") }
        for starter in ["Plan my week", "What can you do?", "Remind me tomorrow at 9"] where out.count < 3 { out.append(starter) }
        return out
    }
}

/// Three ideas that work with what's set up, for a new user's first chat (docs/localmuse/ideas.md): one tap starts one, as
/// Let's do it does on the Ideas page.
struct StarterIdeas: View {
    let session: Session
    @State private var starting = false
    @State private var error: String?
    @Environment(\.museNavigate) private var navigate

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            Text("Or start with one of these:").font(.callout).foregroundStyle(.secondary)
            VStack(spacing: 0) {
                ForEach(session.starterIdeas) { idea in
                    row(idea.title) { Text(idea.emoji).font(.title3) } action: { start(idea) }
                        .accessibilityIdentifier("starter.\(idea.id)")
                    Divider().padding(.leading, 52)
                }
                row("More ideas") { Image(systemName: "lightbulb").foregroundStyle(MuseTheme.accent) } action: { navigate?(.ideas) }
                    .accessibilityIdentifier("starter.more")
            }
            .background(MuseTheme.surface, in: RoundedRectangle(cornerRadius: MuseTheme.radius, style: .continuous))
            .overlay(RoundedRectangle(cornerRadius: MuseTheme.radius, style: .continuous).strokeBorder(MuseTheme.line))
            .disabled(starting || !session.isConnected)
            if let error { Text(error).font(.callout).foregroundStyle(MuseTheme.danger) }
        }
        .task { await session.refreshIdeas() }
    }

    private func row(_ title: String, @ViewBuilder icon: () -> some View, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            HStack(spacing: 12) {
                icon().frame(width: 26)
                Text(title).font(.callout.weight(.medium)).multilineTextAlignment(.leading).fixedSize(horizontal: false, vertical: true)
                Spacer(minLength: 0)
            }
            .padding(.horizontal, 14).padding(.vertical, 11)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
    }

    private func start(_ idea: Idea) {
        starting = true
        error = nil
        Task {
            do { _ = try await session.startIdea(idea.id) } catch { self.error = error.localizedDescription }
            starting = false
        }
    }
}

/// Chips that wrap onto as many lines as they need, centered.
struct FlowChips: View {
    let items: [String]
    let action: (String) -> Void

    var body: some View {
        WrapLayout(spacing: 8) {
            ForEach(items, id: \.self) { item in
                Button { action(item) } label: {
                    Text(item).font(.callout.weight(.medium))
                        .padding(.horizontal, 14).padding(.vertical, 9)
                        .foregroundStyle(MuseTheme.accent)
                        .background(MuseTheme.surface, in: Capsule())
                        .overlay(Capsule().strokeBorder(MuseTheme.accent.opacity(0.25)))
                }
                .buttonStyle(MuseTileButtonStyle())
            }
        }
    }
}

/// Lays children out in centered rows, wrapping when a row is full.
struct WrapLayout: Layout {
    var spacing: CGFloat = 8

    func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
        let rows = rows(width: proposal.width ?? .infinity, subviews: subviews)
        let height = rows.reduce(0) { $0 + $1.height } + spacing * CGFloat(max(0, rows.count - 1))
        let width = rows.map(\.width).max() ?? 0
        return CGSize(width: proposal.width ?? width, height: height)
    }

    func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) {
        var y = bounds.minY
        for row in rows(width: bounds.width, subviews: subviews) {
            var x = bounds.midX - row.width / 2
            for i in row.indices {
                let size = subviews[i].sizeThatFits(.unspecified)
                subviews[i].place(at: CGPoint(x: x, y: y), proposal: ProposedViewSize(size))
                x += size.width + spacing
            }
            y += row.height + spacing
        }
    }

    private struct Row { var indices: [Int] = []; var width: CGFloat = 0; var height: CGFloat = 0 }

    private func rows(width: CGFloat, subviews: Subviews) -> [Row] {
        var rows: [Row] = [Row()]
        for i in subviews.indices {
            let size = subviews[i].sizeThatFits(.unspecified)
            let extra = rows[rows.count - 1].indices.isEmpty ? size.width : size.width + spacing
            if rows[rows.count - 1].width + extra > width, !rows[rows.count - 1].indices.isEmpty { rows.append(Row()) }
            let w = rows[rows.count - 1].indices.isEmpty ? size.width : size.width + spacing
            rows[rows.count - 1].indices.append(i)
            rows[rows.count - 1].width += w
            rows[rows.count - 1].height = max(rows[rows.count - 1].height, size.height)
        }
        return rows
    }
}

#if os(macOS)
/// The top of the Mac's chat, as Muse's: the assistant's face up in the title bar on a white disc (a toolbar item), a
/// count while approvals wait; it opens the assistant's panel (AssistantPanel).
struct ChatHeader: View {
    /// How far the header reaches below the title bar: the chat's first message starts under it.
    static let height: CGFloat = 32
    let name: String
    let mood: MuseAvatar.Mood
    /// Approvals waiting: a count on the face (they're in its panel).
    var waiting = 0
    /// What it's doing (ChatView.status).
    var status: String? = nil
    private var panel: AssistantPanelState { .shared }

    var body: some View {
        Button { panel.show(waiting > 0 ? .approvals : nil) } label: {
            VStack(spacing: -7) {
                MuseAvatar(size: 40, mood: mood, lively: true)
                    .padding(3)
                    .background(Circle().fill(MuseTheme.surface))
                    .shadow(color: .black.opacity(0.08), radius: 6, y: 2)
                    .overlay(alignment: .topTrailing) {
                        if waiting > 0 { CountBadge(count: waiting).scaleEffect(0.8).offset(x: 6, y: -3) }
                    }
                ChatHeaderName(name: name, status: status)
            }
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        // While the panel is open its own big face stands for it (Muse's): none up here.
        .opacity(panel.open ? 0 : 1)
        .disabled(panel.open)
        .hoverTip("Schedules, approvals and identity", shortcut: "⌘I")
        .accessibilityLabel([name, status, waiting > 0 ? "\(waiting) waiting" : nil].compactMap { $0 }.joined(separator: ", "))
        .accessibilityHint("Opens its schedules, approvals and identity")
        .accessibilityIdentifier("chat.header")
    }
}

/// The chat's name in a small white pill, just under the face in the title bar, and under it what it's doing.
struct ChatHeaderName: View {
    let name: String
    var status: String? = nil

    var body: some View {
        VStack(spacing: 0) {
            Text(name).font(.caption.weight(.semibold))
            if let status { ChatStatusText(status: status) }
        }
            .lineLimit(1)
            .animation(.easeInOut(duration: 0.2), value: status)
            .padding(.horizontal, 10).padding(.vertical, 3)
            .background(Capsule().fill(MuseTheme.surface))
            .shadow(color: .black.opacity(0.08), radius: 4, y: 1)
            .accessibilityHidden(true)
    }
}
#endif

/// What the assistant is doing, small under its name (both apps' chat headers).
struct ChatStatusText: View {
    let status: String

    var body: some View {
        Text(status)
            .font(.caption2)
            .foregroundStyle(.secondary)
            .lineLimit(1)
            .truncationMode(.tail)
            .frame(maxWidth: 260)
            .contentTransition(.opacity)
    }
}

/// How wide bubbles get (like a messaging app): the chat spans the window, a bubble doesn't. On a wide
/// window the agent's take up to three quarters and the user's two thirds; on a phone the agent's take the
/// whole width and the user's most of it.
enum ChatBubbles {
    static let wide: CGFloat = 700
    #if os(macOS)
    // The Mac's chat is one centered column (Muse's): the agent's take all of it, the user's most of it.
    static func agent(_ width: CGFloat) -> CGFloat { .infinity }
    static func mine(_ width: CGFloat) -> CGFloat { width <= 0 ? .infinity : max(width * 0.8, 200) }
    #else
    static func agent(_ width: CGFloat) -> CGFloat { width >= wide ? width * 0.75 : .infinity }
    static func mine(_ width: CGFloat) -> CGFloat {
        width <= 0 ? .infinity : width >= wide ? width * 0.65 : max(width * 0.85, 200)
    }
    #endif
}

private struct ChatWidthKey: EnvironmentKey { static let defaultValue: CGFloat = 0 }

extension EnvironmentValues {
    /// The width of the chat's message list, for sizing bubbles.
    var chatWidth: CGFloat {
        get { self[ChatWidthKey.self] }
        set { self[ChatWidthKey.self] = newValue }
    }
}

struct MessageView: View {
    /// A reply stopped because it got stuck says so; what it was stuck on is in the card after it, not said twice.
    static func withoutStuckDetail(_ error: String) -> String {
        guard error.hasPrefix("Stopped: nothing happened"), let r = error.range(of: " (stuck on ", options: .backwards) else { return error }
        return String(error[..<r.lowerBound]) + "."
    }

    @Environment(\.chatWidth) private var chatWidth
    let session: Session
    let message: Message
    var endsGroup = true
    var lively = false
    var mood: MuseAvatar.Mood = .idle
    /// The typing dots after the message (a Thinking row once it has something): in a chat, only on its last message
    /// (ChatView.typing); elsewhere (nil), while it streams. Either way only while it's between steps (`working`).
    var showsTyping: Bool? = nil
    /// The reply's words grew a moment ago (StreamingMarkdown.idleAfterMs): they're the sign it's working.
    @State private var textArriving = false

    /// A streaming reply shows the typing dots while it works (Muse's, owner 2026-12-13: what it's doing is said
    /// under the face at the top, ChatView.status), unless its words are arriving, or a step it keeps in view is
    /// running (its own spinner) or waits on the person. Seen 2026-12-11: with a local model, 10–90 s between steps
    /// showed nothing but Stop.
    static func working(_ message: Message, textArriving: Bool) -> Bool {
        message.status == .streaming && !textArriving && !message.parts.contains {
            if case .tool(let t) = $0 { t.status == .awaitingApproval || (t.status == .running && !AgentBlock.folds(t)) } else { false }
        }
    }
    /// Cards stay with the reply that opened them, even when another question arrives.
    var browsers: [BrowserInfo] = []

    var browserOwners: [String: Worker] = [:]
    var completed: [Worker] = []

    /// Keep the original part order for approvals, copy and history. Only the cards move.
    struct CardPlacement {
        var live: [Int: [BrowserInfo]] = [:]
        var snapshots: [Int: [Worker]] = [:]
        var acknowledgeAt: Int?
    }

    static func placeCards(_ parts: [Part], browsers: [BrowserInfo], completed: [Worker],
                           owners: [String: Worker] = [:], endsGroup: Bool = true, streaming: Bool = false) -> CardPlacement {
        var result = CardPlacement()
        guard !browsers.isEmpty || !completed.isEmpty else { return result }
        let firstText = parts.firstIndex { part in
            if case .text = part { return AgentBlock.isVisible(part) }
            return false
        }
        // A single trailing line can be the answer. Keep it below both live and completed pages.
        // If a separate reply follows, the launch message's text is still its acknowledgment.
        let trailingAnswer = firstText == parts.lastIndex(where: AgentBlock.isVisible)
        func slot(_ start: Int, worker: Worker?, direct: Bool = false) -> Int {
            // A launch reply may already be complete while its worker is browsing.
            // Preserve that order through finish, close and reconnect, before the next reply.
            if !direct, let worker, let firstText, case .text(let text) = parts[firstText] {
                if worker.unended { return max(start, firstText) }
                if let began = text.startedAt, let end = worker.endedAt, began < end { return max(start, firstText) }
            }
            if direct && streaming { return max(start, firstText ?? start) }
            if trailingAnswer && (endsGroup || direct) { return start }
            return max(start, firstText ?? start)
        }
        var launch: Int?
        var firstUse: [String: Int] = [:], continued = Set<String>()
        for (i, part) in parts.enumerated() {
            guard case .tool(let t) = part else { continue }
            if launch == nil && ChatView.startsWorker(t) { launch = i }
            if let id = ChatView.usedBrowser(t) {
                if firstUse[id] == nil { firstUse[id] = i }
                if let firstText, i > firstText { continued.insert(id) }
            }
        }
        if let launch {
            for worker in completed { result.snapshots[slot(launch, worker: worker), default: []].append(worker) }
        }
        for browser in browsers {
            guard let start = firstUse[browser.id] ?? launch else { continue }
            // A folded action on this page after the line also proves the lookup continued.
            let index = continued.contains(browser.id) ? max(start, firstText ?? start)
                : slot(start, worker: owners[browser.id], direct: firstUse[browser.id] != nil)
            result.live[index, default: []].append(browser)
        }
        // A preview can arrive before the first token. Show it immediately with one temporary line.
        if firstText == nil {
            result.acknowledgeAt = (Array(result.live.keys) + result.snapshots.keys).min()
        }
        return result
    }

    var body: some View {
        switch message.author {
        case .user:
            VStack(alignment: .trailing, spacing: 4) {
                // "Let's do it: <title>" quotes the idea it started (ideas.md, 2026-12-06).
                if let idea = session.idea(for: message) { IdeaQuote(idea: idea) }
                ForEach(Array(message.parts.enumerated()), id: \.offset) { _, part in
                    PartView(session: session, message: message, part: part, isUser: true)
                }
            }
            .frame(maxWidth: ChatBubbles.mine(chatWidth), alignment: .trailing)
            .frame(maxWidth: .infinity, alignment: .trailing)
        case .agent:
            HStack(alignment: .bottom, spacing: 10) {
                // The assistant's face is once, at the top of the chat (the Mac's ChatHeader, the iPhone's
                // PhoneFaceTitle), as Muse does: none beside each reply.
                VStack(alignment: .leading, spacing: 6) {
                    let blocks = AgentBlock.blocks(message.parts)
                    let cards = Self.placeCards(message.parts, browsers: browsers,
                                                completed: completed, owners: browserOwners, endsGroup: endsGroup,
                                                streaming: message.status == .streaming)
                    let working = (showsTyping ?? true) && Self.working(message, textArriving: textArriving)
                    ForEach(blocks) { block in
                        switch block.kind {
                        case .part(let part):
                            // Only the message's last block is still being written; text followed by a tool
                            // call is finished, so it must not keep fading its tail until the whole message ends.
                            PartView(session: session, message: message, part: part, isUser: false,
                                     live: block.id == blocks.last?.id)
                        case .step:
                            EmptyView() // only the browser it opened, below
                        }
                        if cards.acknowledgeAt == block.id {
                            Text("I’m on it.")
                                .padding(.horizontal, 16).padding(.vertical, 12)
                                .background(MuseTheme.agentBubble, in: RoundedRectangle(cornerRadius: 20, style: .continuous))
                        }
                        ForEach(cards.snapshots[block.id] ?? []) { worker in
                            if let page = session.finishedBrowsers[worker.id] ?? session.finishedBrowsers[message.chatId] {
                                FinishedBrowserCard(finished: page, task: worker.title)
                                    .frame(maxWidth: 420, alignment: .leading)
                                    .padding(.vertical, 4)
                                    .transition(.opacity)
                            }
                        }
                        ForEach(cards.live[block.id] ?? []) { browser in
                            let worker = browserOwners[browser.id].flatMap { $0.unended ? $0 : nil }
                            BrowserSessionCard(session: session, browser: browser,
                                               activity: worker.map { ChatView.browserStep($0, url: browser.url) } ?? (message.status == .streaming
                                                   ? ChatView.browserActivity(message.parts, browserId: browser.id) : nil),
                                               finished: worker == nil && message.status != .streaming)
                                .frame(maxWidth: 420, alignment: .leading)
                                .padding(.vertical, 4)
                                .id("browser-\(browser.id)")
                                .transition(.opacity)
                        }
                    }
                    if working { MuseTypingIndicator() }
                    if let error = message.error.map(Self.withoutStuckDetail) {
                        Label(error, systemImage: message.status == .error ? "exclamationmark.triangle" : "stop.circle")
                            .font(.caption)
                            .foregroundStyle(message.status == .error ? MuseTheme.danger : .secondary)
                    }
                    #if os(macOS)
                    // The iPhone copies, and opens its steps, with a long press (the message's menu): on the Mac a right
                    // click is the text's own menu.
                    if message.status != .streaming {
                        HStack(spacing: 2) {
                            if !message.copyText.isEmpty { CopyMessageButton(text: message.copyText) }
                            let steps = AgentBlock.steps(message.parts)
                            if !steps.isEmpty { StepsButton(session: session, tools: steps) }
                        }
                        .padding(.leading, 6)
                    }
                    #endif
                }
                .frame(maxWidth: ChatBubbles.agent(chatWidth), alignment: .leading)
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .task(id: message.text.count) {
                guard message.status == .streaming, !message.text.isEmpty else { return textArriving = false }
                textArriving = true
                try? await Task.sleep(for: .milliseconds(StreamingMarkdown.idleAfterMs))
                if !Task.isCancelled { textArriving = false }
            }
        case .system, .unknown:
            // System notes are small and quiet; cards keep normal type (they're what the user acts on).
            VStack(spacing: 8) {
                ForEach(Array(message.parts.enumerated()), id: \.offset) { _, part in
                    if case .card = part {
                        PartView(session: session, message: message, part: part, isUser: false)
                    } else if case .text(let t) = part, !session.friendsGate.showsText(t) {
                        EmptyView()
                    } else if case .text(let t) = part, let note = t.friend {
                        // A friend's answer reads as a message from their assistant (2026-11-27), not a small note.
                        FriendNoteBubble(note: note)
                            .frame(maxWidth: ChatBubbles.agent(chatWidth), alignment: .leading)
                            .frame(maxWidth: .infinity, alignment: .leading)
                    } else {
                        PartView(session: session, message: message, part: part, isUser: false)
                            .font(.caption)
                            .foregroundStyle(.secondary)
                            .multilineTextAlignment(.center)
                    }
                }
            }
            .frame(maxWidth: .infinity)
            .padding(.vertical, 6)
        }
    }
}

/// An agent message's parts. Its steps aren't drawn (Muse's, owner 2026-12-13): what one is doing is said under the
/// face at the top while it runs (ChatView.status), and the reply's menu has them all ("How I did this", StepsSheet).
/// A step that changed something outside the chat (`changes`) or went through an approval stays in view, its own line.
struct AgentBlock: Identifiable {
    enum Kind { case part(Part), step(ToolPart) }
    /// The part's index in the message.
    let id: Int
    let kind: Kind

    static func folds(_ t: ToolPart) -> Bool {
        guard t.status != .awaitingApproval, t.approvalId == nil else { return false }
        // Stopping or redirecting delegated work can be marked as a change, but stays inside this chat.
        return t.changes != true || ChatView.coordinatesWork(t)
    }

    static func isVisible(_ part: Part) -> Bool {
        if case .text(let text) = part { return !text.text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }
        if case .tool(let tool) = part { return !AgentBlock.folds(tool) }
        return true
    }

    static func blocks(_ parts: [Part]) -> [AgentBlock] {
        parts.enumerated().map { i, part in
            if case .tool(let t) = part, folds(t) { AgentBlock(id: i, kind: .step(t)) } else { AgentBlock(id: i, kind: .part(part)) }
        }
    }

    /// The steps a reply doesn't show (its "How I did this").
    static func steps(_ parts: [Part]) -> [ToolPart] {
        parts.compactMap { if case .tool(let t) = $0, folds(t), !ChatView.coordinatesWork(t) { t } else { nil } }
    }
}

/// Called when a tool group or row opens, so a chat read at its end stays at its end (the opened details
/// would otherwise grow below the view, behind the message box).
private struct ChatDidExpandKey: EnvironmentKey { static let defaultValue: (() -> Void)? = nil }
extension EnvironmentValues {
    var chatDidExpand: (() -> Void)? {
        get { self[ChatDidExpandKey.self] }
        set { self[ChatDidExpandKey.self] = newValue }
    }
}

#if os(macOS)
/// "How I did this" under a finished reply, beside Copy: its steps (StepsSheet).
struct StepsButton: View {
    let session: Session
    let tools: [ToolPart]
    @State private var open = false

    var body: some View {
        Button { open = true } label: {
            Image(systemName: "list.bullet")
                .font(.caption)
                .foregroundStyle(.secondary)
                .frame(width: 22, height: 22)
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .help("How I did this")
        .accessibilityLabel("How I did this")
        .sheet(isPresented: $open) { StepsSheet(session: session, tools: tools) }
    }
}
#endif

/// A reply's steps, from its menu ("How I did this"): each step its own line, its input and output a click away.
struct StepsSheet: View {
    let session: Session
    let tools: [ToolPart]
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 8) {
                    ForEach(tools, id: \.toolCallId) { ToolRow(session: session, tool: $0) }
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                .padding(20)
            }
            .navigationTitle(Self.summary(tools))
            #if os(iOS)
            .navigationBarTitleDisplayMode(.inline)
            #endif
            .toolbar { ToolbarItem(placement: .confirmationAction) { Button("Done") { dismiss() } } }
        }
        #if os(macOS)
        .frame(minWidth: 420, idealWidth: 520, minHeight: 300, idealHeight: 420)
        #endif
    }

    /// "How I did this · 3 steps · 12s": how many steps, and how long from the first one's start to the last one's end.
    static func summary(_ tools: [ToolPart]) -> String {
        var line = "How I did this · \(tools.count) \(tools.count == 1 ? "step" : "steps")"
        if let start = tools.compactMap(\.startedAt).min(), let end = tools.compactMap(\.endedAt).max(), end - start >= 1000 {
            let s = Int(end - start) / 1000
            line += " · " + (s < 60 ? "\(s)s" : s < 3600 ? "\(s / 60)m" + (s % 60 > 0 ? " \(s % 60)s" : "") : "\(s / 3600)h \(s / 60 % 60)m")
        }
        return line
    }
}

/// Load the original card only in the conversation showing it. A reconnect uses the same ID.
private struct WorkerRequest: View {
    let session: Session
    let workerId: String
    let messageId: String
    @State private var retry = 0
    @State private var failed = false

    private var message: Message? { session.messages[workerId]?.first { $0.id == messageId } }

    var body: some View {
        Group {
            if let message, let part = message.parts.first(where: { if case .card = $0 { return true }; return false }) {
                PartView(session: session, message: message, part: part, isUser: false)
            } else if failed {
                Button("Reload request") { retry += 1 }
            } else {
                ProgressView("Loading request…")
            }
        }
        .task(id: "\(messageId)-\(session.isConnected)-\(retry)") {
            guard session.isConnected, message == nil else { return }
            failed = false
            do {
                try await session.loadMessages(workerId)
                while message == nil, session.hasMoreMessages[workerId] == true,
                      let first = session.messages[workerId]?.first?.id, first > messageId {
                    try Task.checkCancellation()
                    try await session.loadOlderMessages(workerId)
                    if session.messages[workerId]?.first?.id == first { break }
                }
                failed = message == nil
            } catch { if !Task.isCancelled { failed = true } }
        }
    }
}

struct PartView: View {
    let session: Session
    let message: Message
    let part: Part
    let isUser: Bool
    /// False for text that something follows (a tool call): it's done even while the message still streams.
    var live = true
    @State private var showsSteps = false
    private var messageId: String { message.id }

    var body: some View {
        switch part {
        case .text(let t):
            Group {
                if isUser {
                    Text(t.text)
                        .textSelection(.enabled)
                        .foregroundStyle(MuseTheme.accentInk)
                        .padding(.horizontal, 14).padding(.vertical, 10)
                        .background(MuseTheme.accent, in: BubbleShape(mine: true))
                } else {
                    // Muse's soft gray bubbles, no outline (the Mac's and the iPhone's).
                    StreamingMarkdown(text: t.text, streaming: message.status == .streaming && live)
                        .padding(.horizontal, 16).padding(.vertical, 12)
                        #if os(macOS)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        #endif
                        .background(MuseTheme.agentBubble, in: RoundedRectangle(cornerRadius: 20, style: .continuous))
                }
            }
            .help(sentAt)
            .contextMenu {
                Section(sentAt) {
                    Button("Copy", systemImage: "doc.on.doc") { copyToClipboard(message.copyText) }
                    if !isUser, message.status != .streaming, !AgentBlock.steps(message.parts).isEmpty {
                        Button("How I did this", systemImage: "list.bullet") { showsSteps = true }
                    }
                }
            }
            .sheet(isPresented: $showsSteps) { StepsSheet(session: session, tools: AgentBlock.steps(message.parts)) }
        case .attachment(let a):
            AttachmentChip(session: session, attachment: a)
        case .tool(let tool):
            ToolRow(session: session, tool: tool)
        case .card(let card):
            // Moved on from, or put off with Not now: one quiet line, whatever the card (its own done line says
            // it was used: "Logged in"). Mac access and cookie import cards say their own Not now.
            if card.done == true, card.skipped == true || (card.declined == true && card.card != .macAccess && card.card != .cookieImport && card.card != .training),
               let title = NeedsYou.cardTitle(card) {
                MuseChatCard(title: title.0, symbol: title.1, done: true, receipt: card.skipped == true ? "Skipped" : (card.card == .siteLogin && card.siteLogin?.profiles == nil ? "Profile checks off" : "Not now"),
                             receiptSymbol: "minus.circle") { EmptyView() }
            } else {
            switch card.card {
            case .tailscaleSignin: if !session.isHosted { TailscaleCard(session: session) }
            case .skillCreated: SkillCreatedCard(session: session, messageId: messageId, card: card)
            case .vaultRequest: VaultRequestCard(session: session, messageId: messageId, card: card)
            case .connectorRequest: ConnectorRequestCard(session: session, messageId: messageId, card: card)
            case .browser: BrowserCard(session: session, card: card)
            case .browserLogin:
                if card.login?.newPassword == true { NewPasswordCard(session: session, messageId: messageId, card: card) }
                else { LoginCard(session: session, messageId: messageId, card: card) }
            case .macAccess: MacAccessCard(session: session, messageId: messageId, card: card)
            case .cookieImport: CookieImportCard(session: session, messageId: messageId, card: card)
            case .browserProfile: BrowserProfileCard(session: session, messageId: messageId, card: card)
            case .browserAccess: BrowserAccessCard(session: session, messageId: messageId, card: card)
            case .siteLogin: SiteLoginCard(session: session, messageId: messageId, card: card)
            case .setup: SetupCard(session: session, card: card)
            case .settingsChanged: SettingsChangedCard(session: session, messageId: messageId, card: card)
            case .secretRequest: SecretRequestCard(session: session, messageId: messageId, card: card)
            case .notice: NoticeCard(session: session, card: card)
            case .stuck: StuckCard(session: session, messageId: messageId, card: card)
            case .bugReport: BugReportCard(session: session, messageId: messageId, card: card)
            case .training: TrainingCard(session: session, messageId: messageId, card: card)
            case .freeLimit: FreeLimitCard(session: session, messageId: messageId, card: card)
            case .modelLimit: ModelLimitCard(session: session, messageId: messageId, card: card)
            case .scheduleChanged: ScheduleChangedCard(session: session, card: card)
            case .startedFresh: StartedFreshDivider(date: message.createdAt.date)
            case .made: MadeCards(session: session, items: card.made ?? [])
            }
            }
        case .unknown:
            EmptyView()
        }
    }

    private var sentAt: String { message.createdAt.date.formatted(date: .abbreviated, time: .shortened) }

}

/// Where the user started the main chat fresh: a thin line with "Started fresh · <date>". The assistant doesn't see
/// what's above it; the person still can.
struct StartedFreshDivider: View {
    let date: Date

    static func label(_ date: Date) -> String { "Started fresh · \(date.formatted(date: .abbreviated, time: .omitted))" }

    var body: some View {
        HStack(spacing: 10) {
            Rectangle().fill(MuseTheme.line).frame(height: 1)
            Text(Self.label(date)).font(.caption).foregroundStyle(.secondary).fixedSize()
            Rectangle().fill(MuseTheme.line).frame(height: 1)
        }
        .accessibilityElement(children: .combine)
        .accessibilityIdentifier("chat.startedFresh")
    }
}

extension Message {
    /// The whole message as the user would copy it: its text blocks, a blank line apart.
    var copyText: String {
        parts.compactMap { if case .text(let t) = $0 { return t.text } else { return nil } }.joined(separator: "\n\n")
    }
}

func copyToClipboard(_ text: String) {
    #if os(macOS)
    NSPasteboard.general.clearContents()
    NSPasteboard.general.setString(text, forType: .string)
    #else
    UIPasteboard.general.string = text
    #endif
}

/// A small copy icon (under a finished reply, on a quote or code block); it shows a check for a moment once copied.
struct CopyMessageButton: View {
    let text: String
    var label = "Copy message"
    @State private var copied = false

    var body: some View {
        Button {
            copyToClipboard(text)
            withAnimation(.snappy(duration: 0.2)) { copied = true }
            Task {
                try? await Task.sleep(for: .seconds(1.5))
                withAnimation(.snappy(duration: 0.2)) { copied = false }
            }
        } label: {
            Image(systemName: copied ? "checkmark" : "doc.on.doc")
                .font(.caption)
                .foregroundStyle(copied ? MuseTheme.sage : .secondary)
                .frame(width: 22, height: 22)
                #if os(iOS)
                .frame(width: 44, height: 44)
                #endif
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .help(copied ? "Copied" : "Copy")
        .accessibilityLabel(copied ? "Copied" : label)
    }
}

/// Muse's text while it streams in: revealed at a steady pace that catches up when far behind, with the
/// newest words fading in. Finished messages show at once. The fade is for words still arriving: once the
/// text stops growing for a moment (the model is writing a tool call, or waiting on one), the words show
/// in full, though the message is still going.
struct StreamingMarkdown: View {
    let text: String
    let streaming: Bool
    /// How many characters are revealed; nil shows all.
    @State private var shown: Int?
    /// The text's length as it grows. The reveal loop reads it from here: the loop's own copy of the view
    /// keeps the text it started with.
    @State private var target = 0
    /// No new text for a moment: nothing is arriving, so nothing fades.
    @State private var idle = false
    /// The finished lines' parse, kept from frame to frame (MarkdownBlocksCache).
    @State private var blocks = MarkdownBlocksCache()
    /// Whether the reveal loop runs; it stops once it has caught up, and new text starts it again (`run`).
    @State private var loop = RevealLoop()
    @State private var run = 0
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    final class RevealLoop { var running = false }

    var body: some View {
        let count = text.count
        let visible = min(shown ?? count, count)
        MuseMarkdown(text: String(text.prefix(visible)), fadeTail: Self.fadeTail(visible: visible, count: count, streaming: streaming, idle: idle),
                     cache: blocks)
            .onChange(of: count, initial: true) { _, n in
                target = n
                idle = false
                if streaming && !loop.running { run += 1 }
            }
            .task(id: count) {
                try? await Task.sleep(for: .milliseconds(StreamingMarkdown.idleAfterMs))
                if !Task.isCancelled { withAnimation(.easeOut(duration: 0.3)) { idle = true } }
            }
            .task(id: streaming ? run : -1) {
                guard streaming, !reduceMotion else { shown = nil; return }
                if shown == nil { shown = max(0, target - 40) }
                loop.running = true
                defer { loop.running = false }
                while !Task.isCancelled {
                    try? await Task.sleep(for: .milliseconds(16))
                    // Caught up: the loop stops (no wake-ups 60 times a second while a tool runs); new text starts it again.
                    guard let s = shown, s < target else { return }
                    shown = s + max(1, (target - s) / 10)
                }
            }
            .onChange(of: streaming) { _, now in if !now { withAnimation(.easeOut(duration: 0.2)) { shown = nil } } }
    }

    /// How long without new text before the newest words stop fading.
    static let idleAfterMs = 1_200

    /// How many of the last characters fade: while words are still being revealed, or still arriving.
    static func fadeTail(visible: Int, count: Int, streaming: Bool, idle: Bool) -> Int {
        visible < count || (streaming && !idle) ? min(24, visible) : 0
    }
}

/// A tool call as one quiet line ("Searched your mail") with its input and output a click away.
struct ToolRow: View {
    let session: Session
    let tool: ToolPart
    @State private var expanded = false
    @Environment(\.chatDidExpand) private var didExpand

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            Button {
                withAnimation(.snappy(duration: 0.25)) { expanded.toggle() }
                if expanded { didExpand?() }
            } label: {
                HStack(spacing: 8) {
                    statusIcon.frame(width: 16)
                    Text(tool.line)
                        .lineLimit(1).truncationMode(.tail)
                    if hasDetails {
                        Image(systemName: "chevron.right").font(.caption2.weight(.bold))
                            .rotationEffect(.degrees(expanded ? 90 : 0))
                            .foregroundStyle(.tertiary)
                    }
                }
                .font(.callout)
                .foregroundStyle(.secondary)
                .padding(.horizontal, 10).padding(.vertical, 6)
                .background(MuseTheme.wash.opacity(0.45), in: Capsule())
                .contentShape(Capsule())
            }
            .buttonStyle(.plain)
            .disabled(!hasDetails)
            .accessibilityLabel(tool.line)
            .accessibilityHint(hasDetails ? (expanded ? "Hides the details" : "Shows the details") : "")
            if tool.status == .awaitingApproval, let id = tool.approvalId,
               let approval = session.approvals.first(where: { $0.id == id }) {
                ApprovalCard(session: session, approval: approval, compact: true)
            }
            if expanded {
                VStack(alignment: .leading, spacing: 10) {
                    if let input = tool.input, !input.isEmpty { DetailBlock(title: "What it asked for", text: input) }
                    if let output = tool.output, !output.isEmpty { DetailBlock(title: "What came back", text: output) }
                }
                .padding(12)
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(MuseTheme.surface, in: RoundedRectangle(cornerRadius: MuseTheme.radiusSmall, style: .continuous))
                .overlay(RoundedRectangle(cornerRadius: MuseTheme.radiusSmall, style: .continuous).strokeBorder(MuseTheme.line))
                .transition(.opacity.combined(with: .move(edge: .top)))
            }
        }
    }

    private var hasDetails: Bool { !(tool.input ?? "").isEmpty || !(tool.output ?? "").isEmpty }

    @ViewBuilder private var statusIcon: some View {
        switch tool.status {
        case .running: ProgressView().controlSize(.mini)
        case .done: Image(systemName: "checkmark").foregroundStyle(MuseTheme.sage)
        case .error: Image(systemName: "exclamationmark.triangle.fill").foregroundStyle(MuseTheme.danger)
        case .awaitingApproval: Image(systemName: "hand.raised.fill").foregroundStyle(MuseTheme.apricot)
        case .denied: Image(systemName: "nosign").foregroundStyle(MuseTheme.danger)
        case .unknown: EmptyView()
        }
    }
}

/// A labeled, formatted block of tool input or output.
struct DetailBlock: View {
    let title: String
    let text: String
    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            Text(title).font(.caption.weight(.semibold)).foregroundStyle(.secondary)
            MuseFormattedText(text: text)
        }
    }
}

struct AttachmentChip: View {
    let session: Session
    let attachment: AttachmentPart
    @State private var image: PlatformImage?
    /// The image didn't load: why, with Retry.
    @State private var failed: String?
    @State private var tries = 0
    /// The file, fetched to open or share.
    @State private var opened: URL?
    @State private var opening = false
    @State private var openError: String?

    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            if attachment.kind == .image, let image {
                Button(action: open) {
                    Image(platformImage: image).resizable().scaledToFit().frame(maxWidth: 240, maxHeight: 240)
                        .clipShape(RoundedRectangle(cornerRadius: MuseTheme.radius, style: .continuous))
                }
                .buttonStyle(.plain)
                .accessibilityLabel("Open \(attachment.name)")
            } else {
                HStack(spacing: 6) {
                    // Tapping the file opens it, with Share.
                    Button(action: open) {
                        Label("\(attachment.name) · \(ByteCountFormatter.string(fromByteCount: Int64(attachment.size), countStyle: .file))",
                              systemImage: attachment.kind == .image ? "photo" : "doc")
                            .museMinTarget()
                            .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .disabled(opening)
                    .accessibilityLabel("Open \(attachment.name)")
                    if opening { ProgressView().controlSize(.small) }
                    if failed != nil {
                        Button("Retry") { tries += 1 }
                            .buttonStyle(.plain)
                            .foregroundStyle(MuseTheme.accent)
                            .frame(minHeight: 44)
                            .contentShape(Rectangle())
                            .accessibilityLabel("Load \(attachment.name) again")
                    }
                }
                .font(.callout)
                .padding(8)
                .padding(.horizontal, 4)
                .background(MuseTheme.surface, in: RoundedRectangle(cornerRadius: MuseTheme.radiusSmall, style: .continuous))
                .overlay(RoundedRectangle(cornerRadius: MuseTheme.radiusSmall, style: .continuous).strokeBorder(MuseTheme.line))
            }
            // Why, on every device (a tooltip only reaches the Mac).
            if let why = openError ?? failed {
                Text(why).font(.caption).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
            }
        }
        // Again on Retry, and when the connection comes back.
        .task(id: "\(tries)-\(session.isConnected)") {
            guard attachment.kind == .image, image == nil, session.isConnected else { return }
            do {
                let data = try await session.fetchAttachment(attachment.attachmentId)
                image = PlatformImage(data: data)
                failed = image == nil ? "That image couldn't be shown." : nil
            } catch is CancellationError {
            } catch {
                failed = error.localizedDescription
            }
        }
        .sheet(isPresented: .init(get: { opened != nil }, set: { if !$0 { opened = nil } })) {
            if let opened { AttachmentPreview(url: opened) { self.opened = nil } }
        }
    }

    /// Fetches the file to a temporary place and shows it, with Share.
    private func open() {
        guard !opening else { return }
        opening = true
        openError = nil
        Task {
            defer { opening = false }
            do {
                let data = try await session.fetchAttachment(attachment.attachmentId)
                let dir = FileManager.default.temporaryDirectory.appendingPathComponent("KrewBot-attachments/\(UUID().uuidString)")
                try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
                let url = try ServerFileName.url(attachment.name, in: dir)
                try data.write(to: url)
                opened = url
            } catch is CancellationError {
            } catch {
                openError = error.localizedDescription
            }
        }
    }
}

/// An attachment opened from a chat: the file, with share and close, as symbols on one line with its name.
struct AttachmentPreview: View {
    let url: URL
    let done: () -> Void

    var body: some View {
        VStack(spacing: 0) {
            HStack(spacing: 10) {
                Text(url.lastPathComponent).font(MuseTheme.headline).foregroundStyle(MuseTheme.ink).lineLimit(1)
                Spacer(minLength: 8)
                // Its arrow rises above the box: up a hair, so it looks centred in its circle.
                ShareLink(item: url) { symbol("square.and.arrow.up", lift: 1) }
                    .buttonStyle(.plain)
                    .accessibilityLabel("Share")
                Button(action: done) { symbol("xmark") }
                    .buttonStyle(.plain)
                    .keyboardShortcut(.cancelAction)
                    .accessibilityLabel("Close")
            }
            .padding(.leading, 16).padding(.trailing, 12).padding(.vertical, 10)
            Divider()
            QuickLookView(url: url)
        }
        .background(MuseTheme.canvas)
        #if os(macOS)
        .frame(minWidth: 560, idealWidth: 760, minHeight: 420, idealHeight: 600)
        #endif
        .museAppearance()
    }

    /// One bar button, Muse's: the symbol in a round button, all the same size, so they line up.
    private func symbol(_ name: String, lift: CGFloat = 0) -> some View {
        Image(systemName: name).font(.system(size: 15, weight: .semibold))
            .foregroundStyle(MuseTheme.ink.opacity(0.8))
            .offset(y: -lift)
            .frame(width: 36, height: 36)
            .background(MuseTheme.ink.opacity(0.06), in: Circle())
            .contentShape(Circle())
    }
}

struct Composer: View {
    /// The Mac's bar keeps its send arrow (faded while empty), as Muse's; the iPhone's swaps it with the mic.
    #if os(macOS)
    static let alwaysShowsSend = true
    #else
    static let alwaysShowsSend = false
    #endif
    let session: Session
    let chat: Chat
    private var assistantName: String { session.info?.assistantName ?? session.credentials.name }
    @State private var text = ""
    @State private var pending: [Attachment] = []
    @State private var uploads = Uploads()
    @State private var error: String?
    @State private var importing = false
    @State private var photoItems: [PhotosPickerItem] = []
    // The photo picker is presented from the composer, not put in the + menu: a PhotosPicker inside a Menu goes
    // away with the menu before it can show (SwiftUI), so "Add photos…" did nothing.
    @State private var pickingPhotos = false
    @State private var dictation = Dictation()
    /// The message box's text when dictation started; the transcript is appended to it.
    @State private var beforeDictation = ""
    @FocusState private var focused: Bool
    #if os(macOS)
    /// Cmd+V of files or an image while the field has the keyboard: attached (ComposerDrops.swift).
    @State private var pasteMonitor = ComposerPasteMonitor()
    #endif

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            if let dropped = session.droppedAttachments[chat.id] {
                // The outbox keeps text across a relaunch, not files.
                HStack(spacing: 6) {
                    Text(dropped == 1 ? "1 attachment from before KrewBot closed wasn't sent. Add it again."
                                      : "\(dropped) attachments from before KrewBot closed weren't sent. Add them again.")
                        .font(.caption).foregroundStyle(.secondary)
                    Spacer(minLength: 0)
                    Button { session.dismissDroppedAttachments(in: chat.id) } label: {
                        Image(systemName: "xmark").font(.caption).frame(width: 44, height: 44).contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel("Dismiss")
                }
            }
            if !pending.isEmpty || !uploads.items.isEmpty {
                ScrollView(.horizontal) {
                    HStack {
                        ForEach(pending) { a in
                            HStack(spacing: 4) {
                                Image(systemName: a.kind == .image ? "photo" : "doc")
                                Text(a.name).lineLimit(1)
                                Button { pending.removeAll { $0.id == a.id } } label: {
                                    Image(systemName: "xmark.circle.fill").frame(width: 44, height: 44).contentShape(Rectangle())
                                }
                                .buttonStyle(.plain)
                                .accessibilityLabel("Remove \(a.name)")
                            }
                            .font(.caption)
                            .padding(.leading, 10)
                            .background(MuseTheme.wash, in: Capsule())
                        }
                        // Each upload with how far it's got.
                        ForEach(uploads.items) { u in
                            HStack(spacing: 6) {
                                Text(u.name).lineLimit(1)
                                ProgressView(value: u.fraction).frame(width: 60)
                            }
                            .font(.caption)
                            .padding(.horizontal, 10).padding(.vertical, 6)
                            .background(MuseTheme.wash, in: Capsule())
                            .accessibilityElement(children: .ignore)
                            .accessibilityLabel("Uploading \(u.name), \(Int(u.fraction * 100)) percent")
                        }
                    }
                }
            }
            if let error = error ?? dictation.error { Text(error).font(.caption).foregroundStyle(.red) }
            // The Mac asleep is said here, in every chat, until it wakes (the banner is for real trouble).
            if session.macAsleep {
                Label(Session.macAsleepText, systemImage: "moon.zzz.fill")
                    .font(.callout)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .museCard(padding: 12)
                    .accessibilityIdentifier("composer-mac-asleep")
            }
            // Quiet: only once it's been failing for longer than a wake takes. The session is read here, not in
            // the timeline: a timeline closure that reads it leaves an Observation registration behind each tick.
            let longAfter = session.macAsleep ? nil : session.unreachableLongAfter
            // Only while there's a time to wait for: an empty row still took the stack's spacing and pushed the
            // bar's icons below its middle (owner, 2026-12-02).
            if let longAfter {
                TimelineView(.periodic(from: .now, by: 5)) { context in
                    if context.date > longAfter {
                        Text("Not connected — messages will send when \(assistantName) is back; files can be added then.").font(.caption).foregroundStyle(.secondary)
                            .accessibilityIdentifier("composer-offline-hint")
                    }
                }
            }
            HStack(alignment: .center, spacing: 0) {
                Menu {
                    Button("Add files…", systemImage: "doc") { importing = true }
                    Button("Add photos…", systemImage: "photo") { pickingPhotos = true }
                } label: {
                    // A plain +, the mic's match at the other end (Muse's, owner 2026-12-02); a 44 pt target.
                    Image(systemName: "plus").font(.system(size: 19, weight: .regular)).foregroundStyle(.primary)
                        .frame(width: 44, height: 44).contentShape(Rectangle())
                }
                    .accessibilityLabel("Add attachments")
                    .menuIndicator(.hidden)
                    .fixedSize()
                    .disabled(!session.isConnected)
                    // Why it can't be pressed.
                    .help(session.isConnected ? "Add files or photos" : "Files can be added once \(assistantName) is back")
                    .accessibilityHint(session.isConnected ? "" : "Files can be added once \(assistantName) is back")
                TextField("Message", text: $text, axis: .vertical)
                    .textFieldStyle(.plain)
                    .font(.body)
                    .padding(.vertical, 4)
                    .lineLimit(1...8)
                    .focused($focused)
                    .onSubmit(send)
                    #if os(macOS)
                    // Shift+Return adds a line, as in other chat apps (beta feedback 2026-11-25); Return still
                    // sends. Option+Return already did: this asks the field for the same newline, at the cursor.
                    .onKeyPress(.return, phases: .down) { press in
                        guard press.modifiers.contains(.shift) else { return .ignored }
                        NSApp.sendAction(#selector(NSResponder.insertNewlineIgnoringFieldEditor(_:)), to: nil, from: nil)
                        return .handled
                    }
                    // Files dropped on the field are attached, not typed into it as their path (ComposerDrops.swift).
                    .overlay(ComposerFileDrops(onFiles: { urls in addDropped(urls) }, onWindow: { pasteMonitor.window = $0 }))
                    .onAppear {
                        pasteMonitor.active = focused
                        pasteMonitor.start { paste in
                            if case .text = paste { return false }
                            guard session.isConnected else { error = "Files can be added once \(assistantName) is back"; return true }
                            switch paste {
                            case .files(let urls): for url in urls { upload(url: url) }
                            case .image(let data, _): Task { await upload(data: data, name: "Pasted image.png", mime: "image/png") }
                            case .text: return false
                            }
                            return true
                        }
                    }
                    .onChange(of: focused) { _, now in pasteMonitor.active = now }
                    .onDisappear { pasteMonitor.stop() }
                    #endif
                let active = ChatView.stoppableWork(session.workers, in: chat.id)
                if chat.busy || !active.isEmpty {
                    let replying = chat.busy
                    Button {
                        Task {
                            if replying {
                                do { try await session.cancel(chat.id) } catch { self.error = error.localizedDescription }
                            } else {
                                for run in active {
                                    do { try await session.stopWorker(run.id) } catch { self.error = error.localizedDescription }
                                }
                            }
                        }
                    } label: {
                        Image(systemName: "stop.fill").font(.system(size: 11)).foregroundStyle(MuseTheme.accent)
                            .frame(width: 30, height: 30).background(MuseTheme.wash, in: Circle())
                            .frame(width: 44, height: 44).contentShape(Rectangle())
                    }
                        .help(replying ? "Stop" : "Stop work in this chat")
                        .accessibilityLabel(replying ? "Stop" : "Stop work in this chat")
                }
                CallButton(session: session, chatId: chat.id)
                // As Muse's: on the iPhone the mic while there's nothing to send, the send arrow once there is (the
                // bar's two ends stay balanced); on the Mac the mic, then the send arrow, faded while empty.
                if !canSend || dictation.listening || Self.alwaysShowsSend {
                Button {
                    if !dictation.listening { beforeDictation = text }
                    dictation.toggle()
                } label: {
                    Image(systemName: dictation.listening ? "mic.fill" : "mic")
                        .font(.system(size: 19, weight: .regular))
                        .foregroundStyle(dictation.listening ? AnyShapeStyle(.red) : AnyShapeStyle(.primary))
                        .symbolEffect(.pulse, isActive: dictation.listening)
                        .frame(width: 44, height: 44).contentShape(Rectangle())
                }
                .foregroundStyle(.secondary)
                .help(dictation.listening ? "Stop dictation" : "Dictate")
                .accessibilityLabel(dictation.listening ? "Stop dictation" : "Dictate")
                }
                if canSend || Self.alwaysShowsSend {
                Button(action: send) {
                    Image(systemName: "arrow.up")
                        .font(.system(size: 14, weight: .bold))
                        .foregroundStyle(MuseTheme.accentInk)
                        .frame(width: 30, height: 30)
                        .background(canSend ? AnyShapeStyle(MuseTheme.glow) : AnyShapeStyle(MuseTheme.accent.opacity(0.25)), in: Circle())
                        .animation(.snappy(duration: 0.2), value: canSend)
                        .frame(width: 44, height: 44).contentShape(Rectangle())
                }
                    .accessibilityLabel("Send")
                    .disabled(!canSend)
                    .keyboardShortcut(.return, modifiers: .command)
                    .transition(.scale.combined(with: .opacity))
                }
            }
            .animation(.snappy(duration: 0.18), value: canSend)
            .buttonStyle(.plain)
            #if os(iOS)
            .imageScale(.large)
            #endif
        }
        // Muse's pill: about 62 pt on the Mac, 44 on the iPhone, fully round at one line. Not 58 on the Mac: with
        // 6 pt above and below, a click on the line of text didn't give it the keyboard (2026-12-03).
        #if os(macOS)
        .padding(.horizontal, 8).padding(.vertical, 9)
        // A click anywhere on the bar, not only on the line of text, puts the caret in the message box (Muse's):
        // behind the buttons and the text, so they still take their own clicks.
        .background {
            Color.clear.contentShape(RoundedRectangle(cornerRadius: 28, style: .continuous))
                .onTapGesture { focused = true }
        }
        .background(MuseTheme.surface, in: RoundedRectangle(cornerRadius: 28, style: .continuous))
        .overlay(RoundedRectangle(cornerRadius: 28, style: .continuous).strokeBorder(focused ? MuseTheme.accent.opacity(0.45) : MuseTheme.line))
        #else
        .padding(.horizontal, 4).padding(.vertical, 0)
        .background(MuseTheme.surface, in: RoundedRectangle(cornerRadius: 22, style: .continuous))
        .overlay(RoundedRectangle(cornerRadius: 22, style: .continuous).strokeBorder(focused ? MuseTheme.accent.opacity(0.45) : MuseTheme.line))
        #endif
        .shadow(color: MuseTheme.accent.opacity(0.08), radius: 14, y: 4)
        .animation(.easeOut(duration: 0.15), value: focused)
        .padding(.horizontal, 16).padding(.top, 4).padding(.bottom, 14)
        .onAppear {
            // What was typed here before leaving the chat, then anything another screen left for it.
            text = session.typed(in: chat.id)
            takeDraft()
        }
        .onChange(of: text) { _, t in session.setTyped(t, in: chat.id) }
        .onChange(of: dictation.transcript) { _, t in
            guard dictation.listening else { return }
            text = beforeDictation.isEmpty || t.isEmpty ? beforeDictation + t : beforeDictation + " " + t
        }
        .onDisappear {
            dictation.stop()
            // Files added but not sent wait for the chat too (this launch only: files aren't kept across one).
            if !pending.isEmpty { session.draftAttachments[chat.id, default: []] += pending }
        }
        .onChange(of: session.drafts[chat.id]) { _, _ in takeDraft() }
        .onChange(of: session.draftAttachments[chat.id]?.count) { _, _ in takeDraft() }
        .fileImporter(isPresented: $importing, allowedContentTypes: [.item], allowsMultipleSelection: true) { result in
            guard case .success(let urls) = result else { return }
            for url in urls { upload(url: url) }
        }
        .photosPicker(isPresented: $pickingPhotos, selection: $photoItems, maxSelectionCount: 10, matching: .images)
        .onChange(of: photoItems) { _, items in
            for item in items {
                let name = photoName(index: items.count > 1 ? (items.firstIndex(of: item) ?? 0) + 1 : nil)
                Task {
                    guard let data = try? await item.loadTransferable(type: Data.self) else {
                        error = "Couldn't read a photo. Add it again."
                        return
                    }
                    let type = item.supportedContentTypes.first ?? .jpeg
                    await upload(data: data, name: "\(name).\(type.preferredFilenameExtension ?? "jpg")", mime: type.preferredMIMEType ?? "image/jpeg")
                }
            }
            photoItems = []
        }
        .onDrop(of: [.fileURL], isTargeted: nil) { providers in
            for p in providers {
                _ = p.loadObject(ofClass: URL.self) { url, _ in
                    if let url { Task { @MainActor in upload(url: url) } }
                }
            }
            return true
        }
    }

    /// Text another screen left for this chat (Open in chat from the Feed or Library).
    private func takeDraft() {
        if let files = session.draftAttachments[chat.id] {
            session.draftAttachments[chat.id] = nil
            pending += files
        }
        guard let draft = session.drafts[chat.id] else { return }
        session.drafts[chat.id] = nil
        // Focus first, then the text: focusing a field that already has text selects it all on the Mac, so the
        // first letter typed replaced a started request ("Make me a space for "); this way the caret is at its end.
        focused = true
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.05) { text = draft + text }
    }

    private var canSend: Bool {
        uploads.items.isEmpty && (!text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || !pending.isEmpty)
    }

    private func send() {
        guard canSend else { return }
        dictation.stop()
        let body = text
        let attachments = pending
        text = ""
        pending = []
        error = nil
        // Always goes: now, or from the outbox once the assistant is reachable.
        session.enqueue(body, in: chat.id, attachments: attachments)
    }

    #if os(macOS)
    /// Dropped on the message field: files attached; a folder's path goes into the message, as before.
    private func addDropped(_ urls: [URL]) {
        let sorted = ComposerFiles.sort(urls)
        // As the + menu: no uploads while the assistant can't be reached.
        if !sorted.attach.isEmpty && !session.isConnected { error = "Files can be added once \(assistantName) is back" }
        else { for url in sorted.attach { upload(url: url) } }
        guard !sorted.folderPaths.isEmpty else { return }
        let paths = sorted.folderPaths.joined(separator: " ")
        text += (text.isEmpty || text.hasSuffix(" ") || text.hasSuffix("\n") ? "" : " ") + paths
    }
    #endif

    private func upload(url: URL) {
        let scoped = url.startAccessingSecurityScopedResource()
        defer { if scoped { url.stopAccessingSecurityScopedResource() } }
        guard let data = try? Data(contentsOf: url) else { error = "Couldn't read \(url.lastPathComponent)"; return }
        let mime = UTType(filenameExtension: url.pathExtension)?.preferredMIMEType ?? "application/octet-stream"
        Task { await upload(data: data, name: url.lastPathComponent, mime: mime) }
    }

    private func upload(data: Data, name: String, mime: String) async {
        // A big photo is made smaller first (PhotoPrep, again in session.upload: then already done), so it isn't refused here.
        let photo = await Task.detached(priority: .userInitiated) { PhotoPrep.prepared(data: data, name: name, mime: mime) }.value
        let (data, name, mime) = (photo.data, photo.name, photo.mime)
        guard data.count <= AttachmentUploader.maxBytes else { error = "\(name) is over 25 MB. Files can be up to 25 MB."; return }
        let id = uploads.start(name)
        defer { uploads.finish(id) }
        let tracker = uploads
        do {
            pending.append(try await session.upload(data: data, name: name, mime: mime, progress: { f in
                Task { @MainActor in tracker.update(id, f) }
            }))
        } catch { self.error = error.localizedDescription }
    }
}

/// The composer's uploads under way, with how far each has got.
@MainActor @Observable
final class Uploads {
    struct Item: Identifiable {
        let id = UUID()
        let name: String
        var fraction: Double = 0
    }
    private(set) var items: [Item] = []

    func start(_ name: String) -> UUID {
        let item = Item(name: name)
        items.append(item)
        return item.id
    }
    func update(_ id: UUID, _ fraction: Double) {
        if let i = items.firstIndex(where: { $0.id == id }) { items[i].fraction = fraction }
    }
    func finish(_ id: UUID) { items.removeAll { $0.id == id } }
}

/// A message on its way (the outbox): the person's bubble with "Sending…", or "Not delivered" with Retry and Delete.
/// A hosted assistant's: "Starting your assistant…" under it past 3 s while it's woken, and "Not sent".
struct OutgoingMessageView: View {
    let session: Session
    let item: OutgoingMessage
    @Environment(\.musePairAgain) private var pairAgain
    @State private var confirmUnpair = false
    @State private var waitedLong = false

    var body: some View {
        VStack(alignment: .trailing, spacing: 4) {
            MessageView(session: session, message: item.message)
                .opacity(item.isSending ? 0.75 : 1)
            switch item.status {
            case .sending:
                Text("Sending…").font(.caption2).foregroundStyle(.secondary)
                    .accessibilityIdentifier("outbox-sending")
                    .task(id: item.createdAt) {
                        let wait = item.createdAt.addingTimeInterval(3).timeIntervalSinceNow
                        if wait > 0 { try? await Task.sleep(nanoseconds: UInt64(wait * 1_000_000_000)) }
                        waitedLong = !Task.isCancelled
                    }
                if waitedLong, session.isStartingAssistant {
                    Text("Starting your assistant…").font(.caption2).foregroundStyle(.secondary)
                        .accessibilityIdentifier("outbox-starting")
                        .onAppear { AccessibilityNotification.Announcement("Starting your assistant…").post() }
                }
            case .failed(let reason):
                HStack(spacing: 6) {
                    Image(systemName: "exclamationmark.circle.fill").foregroundStyle(MuseTheme.danger)
                    Text(notDelivered).foregroundStyle(MuseTheme.danger)
                    Text("·").foregroundStyle(.secondary)
                    // Sending it again won't help a device that needs pairing: offer that instead.
                    if item.needsPairing {
                        if pairAgain != nil {
                            Button("Pair again") { confirmUnpair = true }
                                .foregroundStyle(MuseTheme.accent)
                                .frame(minHeight: 44).contentShape(Rectangle())
                                .accessibilityIdentifier("outbox-pair")
                        }
                    } else if !item.isMonthlyLimit {
                        Button("Retry") { session.retry(item.id, in: item.chatId) }
                            .foregroundStyle(MuseTheme.accent)
                            .frame(minHeight: 44).contentShape(Rectangle())
                            .accessibilityIdentifier("outbox-retry")
                    }
                    Button("Delete", role: .destructive) { session.discard(item.id, in: item.chatId) }
                        .foregroundStyle(.secondary)
                        .frame(minHeight: 44).contentShape(Rectangle())
                        .accessibilityIdentifier("outbox-delete")
                }
                .font(.caption.weight(.medium))
                .buttonStyle(.plain)
                .accessibilityElement(children: .contain)
                .accessibilityLabel("\(notDelivered). \(reason)")
                // Why, on every device (a tooltip only reaches the Mac).
                Text(reason).font(.caption2).foregroundStyle(.secondary).multilineTextAlignment(.trailing)
            }
        }
        .frame(maxWidth: .infinity, alignment: .trailing)
        .pairAgainDialog(session, isPresented: $confirmUnpair) { pairAgain?() }
    }

    private var notDelivered: String { session.isHosted ? "Not sent" : "Not delivered" }
}

/// "Created skill …" with Undo, shown after a turn that added a skill (design §15).
/// A task that got stuck: what on, in the server's words, and Retry (`cards.retry`).
/// The user agreed to send a bug report: what's sent, an optional note, Send or Not now (design §21).
struct BugReportCard: View {
    let session: Session
    let messageId: String
    let card: CardPart
    @State private var note = ""
    private var busy: Bool { session.requests.pending.contains(.card(messageId)) }
    @State private var error: String?
    @State private var showContents = false
    @State private var contents: BugReportContents?
    @State private var contentsError: String?

    var body: some View {
        let declined = card.declined == true
        let reference = card.bugReport?.reference
        MuseChatCard(title: card.done == true ? "Bug report" : "Send a bug report?", symbol: "ladybug", done: card.done == true,
                     receipt: declined ? "Bug report not sent" : "Bug report sent\(reference.map { " · \($0)" } ?? "")",
                     receiptSymbol: declined ? "minus.circle" : "checkmark.circle.fill") {
            if let summary = card.bugReport?.summary {
                // The agent's words, shown as they are (never as Markdown).
                Text(verbatim: summary).fixedSize(horizontal: false, vertical: true)
            }
            if card.done == true {
                if declined {
                    Label("Not sent", systemImage: "minus.circle").foregroundStyle(.secondary)
                } else if let reference {
                    Label { Text("Sent. Reference ") + Text(verbatim: reference).monospaced() } icon: { Image(systemName: "checkmark.circle") }
                        .foregroundStyle(MuseTheme.sage).textSelection(.enabled)
                    Text("Mention it if you contact the KrewBot team about this.")
                        .font(.caption).foregroundStyle(.secondary)
                }
            } else {
                Text("Sent to the KrewBot team: this summary, your note, this chat's last 20 messages with their steps and errors, KrewBot's warnings and errors from the last hour, and the version and model. Passwords, keys, card numbers and personal details (names, emails, phone numbers, addresses) are removed first.")
                    .font(.caption).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
                DisclosureGroup("See what's sent", isExpanded: $showContents) { contentsView }
                    .font(.caption)
                    .onChange(of: showContents) { _, open in if open { loadContents() } }
                TextField("Anything to add? (optional)", text: $note, axis: .vertical)
                    .lineLimit(1...4)
                    .onChange(of: note) { _, new in if new.count > 2000 { note = String(new.prefix(2000)) } }
                    .textFieldStyle(.roundedBorder)
                    .disabled(busy)
                HStack {
                    Button("Send") { send() }
                        .buttonStyle(MusePrimaryButtonStyle())
                    DeclineCardButton(session: session, messageId: messageId, error: $error)
                        .buttonStyle(MuseSecondaryButtonStyle())
                    if busy { ProgressView().controlSize(.small) }
                }
                .disabled(busy || !session.isConnected)
            }
            if let error { Text(error).font(.caption).foregroundStyle(MuseTheme.danger) }
        }
    }

    /// The exact messages and log lines, as the server will send them (masked), in a scroll box.
    @ViewBuilder private var contentsView: some View {
        if let contents {
            ScrollView {
                VStack(alignment: .leading, spacing: 6) {
                    ForEach(Array(contents.messages.enumerated()), id: \.offset) { _, m in
                        (Text(verbatim: m.author).bold() + Text(": ") + Text(verbatim: m.text))
                            .fixedSize(horizontal: false, vertical: true)
                    }
                    if !contents.log.isEmpty {
                        Text("KrewBot's log").bold().padding(.top, 4)
                        ForEach(Array(contents.log.enumerated()), id: \.offset) { _, line in
                            Text(verbatim: line).monospaced().fixedSize(horizontal: false, vertical: true)
                        }
                    }
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                .textSelection(.enabled)
            }
            .frame(maxHeight: 220)
            .font(.caption2)
            .foregroundStyle(.secondary)
        } else if let contentsError {
            Text(contentsError).font(.caption).foregroundStyle(MuseTheme.danger)
        } else {
            ProgressView().controlSize(.small)
        }
    }

    private func loadContents() {
        contentsError = nil
        Task {
            do { contents = try await session.previewBugReport(messageId) } catch { contentsError = error.localizedDescription }
        }
    }

    private func send() {
        let draft = note
        session.requests.run(.card(messageId), report: { failure in
            error = failure?.localizedDescription
            if let error { AccessibilityNotification.Announcement(error).post() }
        }) { try await session.sendBugReport(messageId, note: draft) }
    }

}

/// The free models' messages are used up (OpenCode Zen's free usage limit, not an overload). Says they may not be back
/// until tomorrow or later (never a time: Zen's retry-after isn't when they come back, and a server from before this
/// may still send one), that the person's message is kept (the next turn gets it too), and what works right away: the
/// same Claude and ChatGPT sign-ins as Settings → Model (SignInPanel) and, on a Mac that can, Run on this Mac. Done once
/// the model is one of those.
struct FreeLimitCard: View {
    let session: Session
    var messageId: String?
    var card: CardPart?
    @State private var localError: String?

    static let title = "Free messages used up"
    static let symbol = "hourglass"
    /// The refused message stays in the assistant's conversation: the next message gets it answered too (sending it
    /// again would put it in twice).
    static let kept = "Your message is kept: once they're back, send anything and it's answered too."
    /// When they come back, as far as anyone can say (the server's reply says the same).
    static let back = "They may not be back until tomorrow or later."
    /// The card's first line, the same whatever the card carries (a time from an older server included).
    static let message = back + " " + kept
    static let note = "Or keep going now with your Claude or ChatGPT plan:"
    static let localNote = "Or run a model on this Mac, private and free:"
    /// The sign-ins it offers, in order.
    static let providers: [ModelProvider] = [.claudeSubscription, .chatgptSubscription]

    /// What the assistant uses now, when it's one the card offers: the card is done.
    static func signedIn(provider: String?) -> ModelProvider? {
        provider.flatMap(ModelProvider.init(rawValue:)).flatMap { providers.contains($0) || $0 == .macLocal ? $0 : nil }
    }

    /// Run on this Mac, offered when this assistant's Mac can run a model (not hosted, not an Intel Mac or too little memory).
    static func offersLocal(_ info: ServerInfo?) -> Bool {
        LocalModelInfo.offers(.macLocal, in: info) && info?.localModel?.available == true
    }

    var body: some View {
        let plan = Self.signedIn(provider: session.info?.model.provider)
        MuseChatCard(title: Self.title, symbol: Self.symbol, done: plan != nil,
                     receipt: plan.map { $0 == .macLocal ? "Using \($0.label)" : "Using your \($0.label)" }) {
            Text(Self.message).font(.callout).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
            Text(Self.note).font(.callout).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
            ForEach(Self.providers, id: \.self) { p in
                SignInPanel(session: session, provider: p, chatMessageId: messageId)
            }
            if Self.offersLocal(session.info), let local = session.info?.localModel {
                Text(Self.localNote).font(.callout).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
                // What it costs to start (a download, when the model isn't on this Mac yet), as on the first run's card.
                Text(local.pitch).font(.caption).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
                Button("Use \(ModelProvider.macLocal.label)") {
                    localError = nil
                    Task {
                        do { try await session.setModel(.macLocal, token: nil, model: nil) } catch { localError = error.localizedDescription }
                    }
                }
                if let localError { Text(localError).font(.caption).foregroundStyle(MuseTheme.danger) }
            }
        }
    }
}

/// The model provider refused for a limit. Says who, why and when it lifts; offers the plan
/// sign-ins the assistant isn't using (Settings → Model has every other choice).
struct ModelLimitCard: View {
    let session: Session
    var messageId: String?
    let card: CardPart

    static func title(_ l: ModelLimitInfo) -> String {
        switch l.kind {
        case "credit": "\(l.provider) is out of credit"
        case "rate": "\(l.provider) is refusing requests for now"
        default: "\(l.provider) usage limit reached"
        }
    }

    /// When it lifts, if the provider said and it's still ahead.
    static func lifts(_ l: ModelLimitInfo, now: Date = Date()) -> Date? {
        guard let ms = l.resetsAt else { return nil }
        let at = Date(timeIntervalSince1970: ms / 1000)
        return at > now ? at : nil
    }

    var body: some View {
        let l = card.limit ?? ModelLimitInfo(provider: "Your model provider", kind: "usage")
        let current = session.info?.model.provider.flatMap(ModelProvider.init(rawValue:))
        let others = FreeLimitCard.providers.filter { $0 != current }
        MuseChatCard(title: Self.title(l), symbol: "gauge.with.dots.needle.100percent", tint: MuseTheme.danger, done: false, receipt: nil) {
            if let at = Self.lifts(l) {
                (Text(l.kind == "rate" ? "Try again at " : "Resets at ") + Text(at, style: .time) + Text(" (in ") + Text(at, style: .relative) + Text(")."))
                    .font(.callout).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
            } else {
                Text(l.kind == "credit" ? "Add credit with the provider, or switch models in Settings → Model."
                     : "Try again later, or switch models in Settings → Model.")
                    .font(.callout).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
            }
            if !others.isEmpty {
                Text("Or keep going with another plan:").font(.callout).foregroundStyle(.secondary)
                ForEach(others, id: \.self) { p in
                    SignInPanel(session: session, provider: p, chatMessageId: messageId)
                }
            }
        }
    }
}

/// The model's provider may train on what it gets: may it have this? Asked once; until a yes it gets none of it.
struct TrainingCard: View {
    let session: Session
    let messageId: String
    let card: CardPart
    private var busy: Bool { session.requests.pending.contains(.card(messageId)) }
    @State private var error: String?

    var body: some View {
        if let about = card.training {
            MuseChatCard(title: about.title, symbol: "hand.raised.fill", done: card.done == true,
                         receipt: card.declined == true ? "Kept off" : "Allowed",
                         receiptSymbol: card.declined == true ? "minus.circle" : "checkmark.circle.fill") {
                // The server's words, shown as they are (never as Markdown).
                Text(verbatim: about.text).fixedSize(horizontal: false, vertical: true)
                if card.done != true {
                    HStack {
                        Button("Allow") { answer(true) }.buttonStyle(MusePrimaryButtonStyle())
                        Button("Keep off") { answer(false) }.buttonStyle(MuseSecondaryButtonStyle())
                        if busy { ProgressView().controlSize(.small) }
                    }
                    .disabled(busy || !session.isConnected)
                } else {
                    Label(card.declined == true ? "Kept off" : "Allowed", systemImage: card.declined == true ? "minus.circle" : "checkmark.circle")
                        .foregroundStyle(.secondary)
                }
                if let error { Text(error).font(.caption).foregroundStyle(MuseTheme.danger) }
            }
        }
    }

    private func answer(_ allow: Bool) {
        session.requests.run(.card(messageId), error: $error) { try await session.answerTraining(messageId, allow: allow) }
    }
}

struct StuckCard: View {
    let session: Session
    let messageId: String
    let card: CardPart
    @State private var busy = false
    @State private var error: String?

    var body: some View {
        MuseChatCard(title: "This task got stuck", symbol: "exclamationmark.arrow.triangle.2.circlepath", tint: MuseTheme.danger,
                     done: card.done == true, receipt: "Tried again") {
            if let on = card.stuck?.on, !on.isEmpty {
                // The server's words, shown as they are (never as Markdown).
                (Text("Stuck on: ") + Text(verbatim: on))
                    .font(.callout).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
            }
            if card.done != true {
                HStack {
                    // Why Retry can't be pressed.
                    if !session.isConnected {
                        Text("Retry when \(session.info?.assistantName ?? "your assistant") is back.")
                            .font(.caption).foregroundStyle(.secondary)
                    }
                    Spacer()
                    Button(busy ? "Retrying…" : "Retry") { retry() }
                        .buttonStyle(MuseSecondaryButtonStyle())
                        .disabled(busy || !session.isConnected)
                }
            }
            if let error { Text(error).font(.caption).foregroundStyle(MuseTheme.danger) }
        }
    }

    private func retry() {
        guard !busy else { return }
        busy = true
        error = nil
        Task {
            defer { busy = false }
            do { try await session.retryCard(messageId) } catch { self.error = error.localizedDescription }
        }
    }
}

/// A scheduled task the agent created or changed (security review #21): its title, when it runs, its full instructions
/// and Delete. Once it's deleted (or a one-time task has run) or changed again, the card folds to one line.
struct ScheduleChangedCard: View {
    let session: Session
    let card: CardPart
    @State private var confirmDelete = false
    @State private var error: String?

    var body: some View {
        if let s = card.schedule {
            let current = session.schedules.first { $0.id == s.id }
            let stale = current.map { $0.prompt != s.prompt || $0.title != s.title } ?? true
            MuseChatCard(title: "\(s.change == .created ? "New scheduled task" : "Changed scheduled task"): **\(s.title)**",
                         symbol: "sparkles", done: stale,
                         receipt: current == nil ? "“\(s.title)” is no longer scheduled" : "“\(s.title)” changed since",
                         receiptSymbol: "minus.circle") {
                Label(Self.timing(s), systemImage: "calendar").font(.callout)
                MuseFormattedText(text: s.prompt)
                    .textSelection(.enabled)
                    .padding(12)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .background(MuseTheme.canvas, in: RoundedRectangle(cornerRadius: MuseTheme.radiusSmall, style: .continuous))
                if !stale {
                    HStack {
                        MuseFootnote(text: "It runs on its own at these times, with everything I can use.")
                        Spacer()
                        Button("Delete", role: .destructive) { confirmDelete = true }
                            .buttonStyle(MuseSecondaryButtonStyle())
                    }
                }
                if let error { Text(error).font(.caption).foregroundStyle(MuseTheme.danger) }
            }
            .confirmationDialog("Delete \"\(s.title)\"?", isPresented: $confirmDelete, titleVisibility: .visible) {
                Button("Delete", role: .destructive) {
                    Task { do { try await session.deleteSchedule(s.id) } catch { self.error = error.localizedDescription } }
                }
            }
        }
    }

    /// "Once: Tomorrow 9:00 AM" or "Repeats: Mon 9:00 AM, Tue 9:00 AM, Wed 9:00 AM…", with its time zone when not this device's.
    static func timing(_ s: ScheduleCardInfo, now: Date = .now) -> String {
        let runs = s.runs.map { SchedulesView.next($0.date, now: now) }
        let zone = s.timeZone == TimeZone.current.identifier ? "" : " (\(s.timeZone))"
        guard let first = runs.first else { return "Not set to run" }
        return (s.repeats ? "Repeats: \(runs.joined(separator: ", "))…" : "Once: \(first)") + zone
    }
}

struct SkillCreatedCard: View {
    let session: Session
    let messageId: String
    let card: CardPart
    @State private var error: String?

    var body: some View {
        MuseChatCard(title: card.undone == true ? "Removed skill \(card.skill ?? "")" : "Learned a new skill: **\(card.skill ?? "")**",
                     symbol: "wand.and.stars", done: false) {
            if card.undone != true {
                HStack {
                    MuseFootnote(text: "I'll use it whenever it fits. Changed your mind?")
                    Spacer()
                    Button("Undo") {
                        Task {
                            do { try await session.undoSkill(messageId: messageId) } catch { self.error = error.localizedDescription }
                        }
                    }
                    .buttonStyle(MuseSecondaryButtonStyle())
                }
            }
            if let error { Text(error).font(.caption).foregroundStyle(MuseTheme.danger) }
        }
    }
}

/// A photo's name when it's added (it has none of its own): when, like iOS's screenshots, so the agent and Library can
/// tell one from another ("Photo 2026-11-25 at 01.45.12"); several added at once are numbered.
func photoName(at date: Date = Date(), index: Int? = nil) -> String {
    let f = DateFormatter()
    f.locale = Locale(identifier: "en_US_POSIX")
    f.dateFormat = "yyyy-MM-dd 'at' HH.mm.ss"
    return "Photo \(f.string(from: date))" + (index.map { " (\($0))" } ?? "")
}

/// A finished ask, from the friend's assistant (friends.md, 2026-11-27): who answered, their answer as a quote (or
/// our own line when it couldn't ask), and what you asked in small text. It starts no turn; the agent hears it on
/// your next message.
struct FriendNoteBubble: View {
    let note: FriendNote

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            Label(FriendNoteBubble.header(note), systemImage: note.outcome == .failed ? "person.crop.circle.badge.exclamationmark" : "person.crop.circle")
                .font(.caption.weight(.semibold))
                .foregroundStyle(note.outcome == .failed ? MuseTheme.danger : MuseTheme.accent)
            HStack(alignment: .top, spacing: 8) {
                if note.outcome != .failed {
                    RoundedRectangle(cornerRadius: 1.5).fill(MuseTheme.accent.opacity(0.5)).frame(width: 3)
                }
                Text(note.answer)
                    .textSelection(.enabled)
                    .fixedSize(horizontal: false, vertical: true)
            }
            if let asked = note.asked {
                Text("You asked: \(asked)").font(.caption).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
            }
        }
        .padding(12)
        .background(MuseTheme.surface, in: RoundedRectangle(cornerRadius: MuseTheme.radius, style: .continuous))
        .overlay(RoundedRectangle(cornerRadius: MuseTheme.radius, style: .continuous).stroke(MuseTheme.line))
        .foregroundStyle(MuseTheme.ink)
        .multilineTextAlignment(.leading)
        .accessibilityElement(children: .combine)
        .accessibilityIdentifier("chat.friendNote")
    }

    /// "Marco's assistant"; when it couldn't ask, "Couldn't ask Marco".
    static func header(_ n: FriendNote) -> String {
        n.outcome == .failed ? "Couldn't ask \(n.label)" : "\(n.label)'s assistant"
    }
}

struct DeclineCardButton: View {
    let session: Session
    let messageId: String
    @Binding var error: String?
    var title = "Not now"
    var body: some View {
        Button(title) {
            session.requests.run(.card(messageId), error: $error) { try await session.declineCard(messageId) }
        }
        .disabled(session.requests.pending.contains(.card(messageId)) || !session.isConnected)
    }
}

extension RequestActions {
    func run(_ key: Key, error: Binding<String?>, _ work: @escaping @MainActor () async throws -> Void) {
        run(key, report: { error.wrappedValue = $0?.localizedDescription }, work)
    }
}
