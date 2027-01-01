// Navigation shared by the Mac, iPad and iPhone (design §13, §16). The Mac and iPad have one flat sidebar that
// shows only what the person has: Muse's chat; Approvals and live browsers while there are any; Feed, Ideas,
// To-do, Library; Spaces and Schedules once one exists; Friends (alpha); Chats; Devices and Settings at the bottom. The
// iPhone has tabs (Chat, Feed, To-do, Library); the Chat tab opens on Muse, with the list one step back and Settings
// and Devices behind its gear.
import LocalMuseCore
import SwiftUI

public enum Destination: Hashable {
    case chat(String)
    case feed
    /// What the assistant offers to build or do (ideas.md).
    case ideas
    case tracking
    case library
    /// The Library showing its Spaces.
    case spaces
    case search
    case schedules
    case approvals
    case devices
    /// Other people's assistants (friends.md); with Devices, since both are invited by QR or link.
    case friends
    case settings
    case browser(String)
    case space(String)
    /// The Mac's "Get a private server" page (the rail's +).
    case privateServer

    /// A phone browser covers the selected chat. Selecting it as a page would send the
    /// user to Main when the browser disappears, even after they dismissed the cover.
    func keepsSelection(_ current: Destination?, compactPhone: Bool) -> Bool {
        guard compactPhone else { return false }
        if case .browser = self { return true }
        return current == self
    }
}

/// Things only one platform provides (e.g. "Add device" on the Mac).
public struct PlatformFeatures {
    public var canAddDevices: Bool
    public var onUnpair: (() -> Void)?
    /// Show in Finder for a Library file (the Mac running the server).
    public var revealLibraryItem: ((LocalMuseCore.LibraryItem) -> Void)?
    /// The Mac's Host/Connect switch in Settings.
    public var modeSwitch: ModeSwitch?

    public init(canAddDevices: Bool, onUnpair: (() -> Void)? = nil, revealLibraryItem: ((LocalMuseCore.LibraryItem) -> Void)? = nil,
                modeSwitch: ModeSwitch? = nil) {
        self.canAddDevices = canAddDevices
        self.onUnpair = onUnpair
        self.revealLibraryItem = revealLibraryItem
        self.modeSwitch = modeSwitch
    }
}

/// Host ↔ Connect on the Mac (decisions of 2026-11-08): what this Mac does now, and the way to change it.
public struct ModeSwitch {
    public var summary: String
    public var button: String
    public var confirm: String
    public var action: () -> Void
    /// After a move to the cloud, on the Mac that moved (Connect mode): opens its read-only local copy, this Mac's
    /// own server on the old data from Settings → Account.
    public var openLocalCopy: (() -> Void)?

    public init(summary: String, button: String, confirm: String, action: @escaping () -> Void, openLocalCopy: (() -> Void)? = nil) {
        self.summary = summary
        self.button = button
        self.confirm = confirm
        self.action = action
        self.openLocalCopy = openLocalCopy
    }
}

public struct RootView: View {
    @Bindable var session: Session
    let features: PlatformFeatures
    @Environment(\.appUpdate) private var appUpdate
    @State private var selection: Destination?
    @State private var searchPresented = false
    @State private var searchQuery = ""
    @State private var showArchived = false
    @State private var renamingChat: Chat?
    @State private var newTitle = ""
    @State private var deletingChat: Chat?
    /// Start fresh, asked from the main chat's menu: waiting for the person to confirm.
    @State private var startingFresh = false
    /// The Mac's chats panel (the Chats button), open.
    @State private var chatsOpen = false
    /// The Mac's side-by-side chat (Muse's): the last chat beside a page that isn't a chat.
    @State private var sideChatOpen = false
    /// What's pushed on the Mac's open page (a Space opened from the Library). Cleared when another page opens: only
    /// the Library shows a Space, so a Space left on the stack showed SwiftUI's empty page with a ⚠.
    @State private var macPath = NavigationPath()
    /// The chat last open, for the side-by-side chat.
    @State private var lastChat: String?
    #if os(macOS)
    /// The Mac's assistant panel (the face at the top of a chat): open, and its tab.
    @State private var panel = AssistantPanelState.shared
    #if os(macOS)
    /// What a chat's card opened, on the right (ItemPanel).
    @State private var itemPanel = ItemPanelState.shared
    #endif
    #endif

    /// The chat rows' menu: the same order and icons as every other menu (destructive last).
    @ViewBuilder private func chatMenu(_ chat: Chat) -> some View {
        if chat.kind == .main {
            // The main chat is never renamed, archived or deleted: it can only start fresh, where its server can.
            if session.info?.startsFresh == true {
                Button("Start fresh…", systemImage: "arrow.counterclockwise") { startingFresh = true }
                    .disabled(!session.isConnected)
            }
        } else {
            Button("Rename…", systemImage: "pencil") { newTitle = chat.title; renamingChat = chat }
            Button(chat.archived ? "Unarchive" : "Archive", systemImage: chat.archived ? "tray.and.arrow.up" : "archivebox") {
                Task { try? await session.archive(chat.id, !chat.archived) }
            }
            Divider()
            Button("Delete…", systemImage: "trash", role: .destructive) { deletingChat = chat }
        }
    }
    @State private var preferredColumn: NavigationSplitViewColumn = .detail
    @State private var columns: NavigationSplitViewVisibility = .all
    @State private var pointer = MusePointer()
    @Environment(\.museAssistants) private var assistants
    #if os(iOS)
    @Environment(\.horizontalSizeClass) private var sizeClass
    @Environment(\.scenePhase) private var scenePhase
    #endif

    public init(session: Session, features: PlatformFeatures) {
        self.session = session
        self.features = features
    }

    @State private var actions = AppActions.shared
    @State private var showCamera = false
    @State private var actionError: String?
    /// An opened friend invite, waiting for the person to say yes (anything can open a link).
    @State private var openedFriendLink: FriendInviteLink?
    /// With several assistants: an opened invite, waiting for the person to say which assistant it's for.
    @State private var choosingFor: FriendInviteLink?
    /// The person's name, asked when an invite is opened and the assistant doesn't know it (2026-11-27).
    @State private var yourName = ""
    /// A friend whose sharing to show (tapping "<label> is now your friend").
    @State private var sharingFor: Friend?
    /// A Feed suggestion to ask a friend, opened: the message to edit before it's sent.
    @State private var openedAsk: FriendAskLink?
    /// A Friends link opened while Friends (alpha) is off: say how to turn it on (never add anything silently).
    @State private var friendsOff = false

    #if os(iOS)
    typealias Tab = PhoneTab
    @State private var tab: Tab = .chat
    /// The iPhone's drawer (≡), the assistant's panel (its face), a page opened from the drawer, Add an assistant.
    @State private var drawerOpen = false
    @State private var phonePanel = false
    @State private var phonePanelTab: AssistantPanelTab = .schedules
    @State private var phoneSheet: PhoneSheetItem?
    /// iPhone: a browser's live view, full screen (Muse's, owner 2026-12-03), not a sheet over the tabs.
    @State private var phoneBrowser: PhoneSheetItem?
    /// The chat on the Chat tab (the main chat until another is opened).
    @State private var phoneChat: String?
    /// What's pushed on the open tab: a Space opens in the Library, as a page (Muse's).
    @State private var phonePath = NavigationPath()

    public var body: some View {
        Group {
            chatSplit
        }
            .watchesPresses()
            // A dozing assistant (hosted, asleep) is woken by the person; coming to the foreground reconnects
            // too (the app's scene phase). Each time it comes to the front, the assistant hears one
            // `devices.opened`.
            .onAppear {
                session.wake()
                session.cameToFront()
            }
            .onChange(of: scenePhase) { _, p in
                if p == .active { session.cameToFront() } else if p == .background { session.leftFront() }
            }
            .task(id: "\(String(describing: session.state))-\(String(describing: actions.pending))-\(actions.pendingAssistant ?? "")-\(session.isAppLocked)") { await runPendingAction() }
            .fullScreenCover(isPresented: $showCamera) {
                CameraPicker { data in
                    showCamera = false
                    if let data { attachPhoto(data) }
                }
                .ignoresSafeArea()
            }
            .alert("Couldn't do that", isPresented: .init(get: { actionError != nil }, set: { if !$0 { actionError = nil } })) {
                Button("OK") { actionError = nil }
            } message: { Text(actionError ?? "") }
            .voiceCalls(session: session)
            .passcodePrompt(session)
            .appLock(session)
            .museAppearance()
            .museSession(session, pointer: pointer)
    }

    #else
    public var body: some View {
        chatSplit.task(id: "\(String(describing: session.state))-\(String(describing: actions.pending))-\(actions.pendingAssistant ?? "")-\(session.isAppLocked)") { await runPendingAction() }
            // A dozing assistant (hosted, asleep) is woken by the person: a window opening, the app coming forward.
            // Each time the app comes to the front, the assistant hears one `devices.opened`.
            .onAppear {
                session.wake()
                session.cameToFront()
            }
            .onReceive(NotificationCenter.default.publisher(for: NSApplication.didBecomeActiveNotification)) { _ in
                session.wake()
                session.cameToFront()
            }
            .onReceive(NotificationCenter.default.publisher(for: NSApplication.didResignActiveNotification)) { _ in session.leftFront() }
            .alert("Couldn't do that", isPresented: .init(get: { actionError != nil }, set: { if !$0 { actionError = nil } })) {
                Button("OK") { actionError = nil }
            } message: { Text(actionError ?? "") }
            .voiceCalls(session: session)
            .passcodePrompt(session)
            .appLock(session)
            .museAppearance()
            .museSession(session, pointer: pointer)
    }
    #endif

    /// Carries out a Shortcut / Siri action or a notification tap once the main chat is known (PendingStep).
    /// Settings → Alpha features (a Friends link while Friends is off).
    private func openAlphaSettings() {
        actions.settingsPage = SettingsPage.alpha.rawValue
        go(.settings)
        preferredColumn = .detail
        #if os(iOS)
        tab = .chat
        #endif
    }

    /// Opens a friend's invite, first saving the name asked for when the assistant didn't know it.
    private func addFriend(_ invite: FriendInviteLink) {
        let save = FriendInviteOpening.needsName(session.info?.userName) ? FriendInviteNames.trimmed(yourName) : nil
        if save?.isEmpty == true { actionError = "Say your name first: your friend sees it."; return }
        Task {
            do {
                if let save { try await session.setUserName(save) }
                try await session.useFriendInvite(invite.link)
            } catch { actionError = error.localizedDescription }
        }
    }

    private func runPendingAction() async {
        // For another of the paired assistants: the app switches to it, and its RootView runs it.
        if let other = actions.pendingAssistant, !session.credentials.isAssistant(other) { return }
        if session.isConnected, let message = actions.tappedMessage {
            actions.tappedMessage = nil
            // Not awaited: what the tap opens doesn't wait for it.
            Task { await session.messageTapped(message) }
        }
        guard let action = actions.pending else { return }
        switch PendingStep.next(action, mainChat: session.mainChat?.id, state: session.state, browsers: session.browsers,
                                friendsOn: session.friendsGate.on, voiceCallsOn: VoiceCalls.isOn(in: session.info), locked: session.isAppLocked) {
        case .wait:
            return
        case .ask(let text, let main, let offline):
            actions.finish()
            openChat(main)
            if offline { session.drafts[main] = text; return }
            do { try await session.send(text, in: main) } catch {
                session.drafts[main] = text
                actionError = error.localizedDescription
            }
        case .newChat:
            actions.finish()
            do { openChat(try await session.createChat().id) } catch { actionError = error.localizedDescription }
        case .openChat(let id):
            actions.finish()
            openChat(id)
        case .sendUnsent(let id):
            actions.finish()
            openChat(id)
            session.retryUnsent(in: id)
        case .openBrowser(let id, let chat, let takeOver):
            actions.finish()
            openChat(chat)
            if takeOver { try? await session.takeOverBrowser(id) }
            go(.browser(id))
        case .camera(let main):
            actions.finish()
            openChat(main)
            #if os(iOS)
            showCamera = true
            #endif
        case .addFriend(let link, let here):
            guard session.isConnected else { return }
            actions.finish()
            go(.friends)
            preferredColumn = .detail
            #if os(iOS)
            tab = .chat
            #endif
            guard let invite = FriendInviteLink(link) else { actionError = "That isn't a friend invite link."; return }
            yourName = session.info?.userName ?? ""
            switch FriendInviteOpening.step(assistants: assistants?.sessions.count ?? 1, chosen: here, knownName: session.info?.userName) {
            case .chooseAssistant: choosingFor = invite
            case .confirm: openedFriendLink = invite
            case .add: addFriend(invite)
            }
        case .openFriend(let id):
            guard session.isConnected else { return }
            actions.finish()
            go(.friends)
            preferredColumn = .detail
            #if os(iOS)
            tab = .chat
            #endif
            if let f = session.friends.first(where: { $0.id == id }) { sharingFor = f }
        case .askFriend(let link):
            guard session.isConnected else { return }
            actions.pending = nil
            if let ask = FriendAskLink(link) { openedAsk = ask } else { actionError = "That isn't a link to ask a friend." }
        case .friendsOff:
            actions.finish()
            friendsOff = true
        case .call(let main):
            actions.finish()
            openChat(main)
            VoiceCallController.shared.start(session: session, chatId: main)
        case .callOff:
            actions.finish()
            actionError = VoiceCalls.offMessage
        }
    }

    #if os(iOS)
    private func attachPhoto(_ data: Data) {
        guard let main = session.mainChat else { return }
        Task {
            do {
                let a = try await session.upload(data: data, name: "\(photoName()).jpg", mime: "image/jpeg")
                session.draftAttachments[main.id, default: []].append(a)
            } catch { actionError = error.localizedDescription }
        }
    }
    #endif

    private var openTracking: Int { session.trackingItems.filter { $0.state == .open && ($0.snoozedUntil ?? 0) < Int64(Date().timeIntervalSince1970 * 1000) }.count }

    /// Opens a chat from any screen (on the iPhone, switching to the Chat tab).
    /// Opens a destination. On the iPhone it opens even when it's already the selection: after its page was closed
    /// (Done), the same browser or page again changed nothing, and nothing opened (owner, 2026-12-03).
    private func go(_ d: Destination) {
        #if os(iOS)
        if d.keepsSelection(selection, compactPhone: sizeClass != .regular) {
            phoneOpen(d)
            return
        }
        #endif
        selection = d
    }

    private func openChat(_ id: String) {
        selection = .chat(id)
        preferredColumn = .detail
        #if os(iOS)
        tab = .chat
        // Set here too: when the chat was already the selection (the Chat tab had gone back to the main chat since),
        // the selection didn't change and the chat didn't open (owner, 2026-12-03).
        phoneChat = id
        phonePath = NavigationPath()
        #endif
    }

    /// The Mac and iPad sidebar has every destination; on the iPhone, Feed, To-do and Library are tabs.
    private var showsAll: Bool {
        #if os(macOS)
        true
        #else
        sizeClass == .regular
        #endif
    }

    /// Rows for what comes and goes appear only while there's something there; an open page whose row went
    /// (the last approval answered, the last browser closed) gives way to the main chat.
    private func shows(_ d: Destination) -> Bool {
        switch d {
        case .approvals: !session.pendingApprovals.isEmpty
        case .browser(let id): session.browsers.contains { $0.id == id }
        case .spaces: !session.spaces.isEmpty
        case .schedules: !session.schedules.isEmpty
        #if os(macOS)
        // The rail's Space, deleted: back to the chat (it has no X).
        case .space(let name): session.spaces.contains { $0.name == name }
        #endif
        default: true
        }
    }

    /// The open page under the banners (connection, hand-off, budget, paused, sign-in step, account cards).
    private var detailWithBanners: some View {
        detail
            // Pushes the content down instead of covering the navigation bar.
            .safeAreaInset(edge: .top) { banners }
            .environment(\.musePairAgain, features.onUnpair)
    }

    /// What needs saying over the page: connection, hand-off, budget, paused, the sign-in step, account cards.
    private var banners: some View {
        VStack(spacing: 0) {
            ConnectionBanner(session: session, onUnpair: features.onUnpair)
            HandoffBanner(session: session)
            BudgetBanner(session: session)
            PausedBanner(session: session)
            SignInStepPrompt(session: session)
            AccountCardsBanner()
        }
    }

    @ViewBuilder private var navigation: some View {
        #if os(macOS)
        macShell
        #else
        if sizeClass == .regular {
            NavigationSplitView(columnVisibility: $columns, preferredCompactColumn: $preferredColumn) {
                sidebar
            } detail: {
                NavigationStack { detailWithBanners }
            }
        } else {
            phoneShell
        }
        #endif
    }

    private var chatSplit: some View {
        navigation
        #if os(iOS)
        // Full screen, as Muse's.
        .fullScreenCover(isPresented: $phonePanel) {
            AssistantPanel(session: session, tab: $phonePanelTab, width: nil,
                           openChat: { id in phonePanel = false; openChat(id) }) { phonePanel = false }
                .environment(\.museNavigate) { d in phonePanel = false; go(d) }
        }
        #endif
        .environment(\.museNavigate) { destination in
            go(destination)
            preferredColumn = .detail
        }
        // Several assistants on this device: which one the friend is for (2026-11-27). Another one is brought to the
        // front, and its own screen adds the friend (asking the name there if it doesn't know it).
        .confirmationDialog("Add \(choosingFor?.name ?? "this assistant") as a friend of:", isPresented: .init(
            get: { choosingFor != nil }, set: { if !$0 { choosingFor = nil } }), titleVisibility: .visible) {
            ForEach(assistants?.sessions ?? [], id: \.credentials.serverId) { s in
                Button(AssistantSummary(session: s).name) {
                    guard let invite = choosingFor else { return }
                    choosingFor = nil
                    if s.credentials.serverId == session.credentials.serverId {
                        if FriendInviteOpening.needsName(session.info?.userName) { openedFriendLink = invite } else { addFriend(invite) }
                    } else {
                        actions.pending = .addFriendHere(invite.link)
                        actions.pendingAssistant = s.credentials.serverId
                    }
                }
            }
            Button("Cancel", role: .cancel) { choosingFor = nil }
        } message: {
            Text("Nothing is shared until you choose what.")
        }
        .alert("Add \(openedFriendLink?.name ?? "this assistant") as a friend?", isPresented: .init(
            get: { openedFriendLink != nil }, set: { if !$0 { openedFriendLink = nil } })) {
            // Asked once, when this assistant doesn't know your name (the invite sheet's field): saved as user.name.
            if FriendInviteOpening.needsName(session.info?.userName) {
                TextField("Your name", text: $yourName)
            }
            Button("Add friend") {
                guard let invite = openedFriendLink else { return }
                openedFriendLink = nil
                addFriend(invite)
            }
            Button("Cancel", role: .cancel) { openedFriendLink = nil }
        } message: {
            Text(FriendCopy.acceptMessage(assistant: session.info?.assistantName, severalAssistants: (assistants?.sessions.count ?? 1) > 1,
                                          askName: FriendInviteOpening.needsName(session.info?.userName)))
        }
        .sheet(item: $sharingFor) { friend in
            FriendSetupSheet(session: session, friend: friend)
        }
        .sheet(item: .init(get: { openedAsk.map { AskSheetItem(link: $0) } }, set: { if $0 == nil { openedAsk = nil } })) { item in
            AskFriendSheet(session: session, friendId: item.link.friendId, message: item.link.message)
        }
        .sheet(item: .init(get: { session.friendsGate.showsNewFriendSheet ? session.newFriend : nil },
                           set: { if $0 == nil { session.sharingSetupShown() } })) { friend in
            FriendSetupSheet(session: session, friend: friend)
        }
        .alert("Friends is off", isPresented: $friendsOff) {
            Button(AlphaFeatures.openSettingsButton) { openAlphaSettings() }
            Button("Not now", role: .cancel) {}
        } message: {
            Text(FriendsGate.offMessage)
        }
        .onAppear {
            if selection == nil, let main = session.mainChat { selection = .chat(main.id) }
        }
        .onChange(of: session.mainChat?.id) { _, id in
            if selection == nil, let id { selection = .chat(id) }
        }
        .onChange(of: selection.map(shows) == false) { _, gone in
            if gone, let main = session.mainChat { selection = .chat(main.id) }
        }
    }

    /// Only what the person has (design §16): Muse's chat; what needs you now; Feed, To-do, Library; Spaces and
    /// Schedules once there's one; then the other chats. Devices and Settings sit at the bottom.
    /// The sidebar: its list, and on the Mac the footer under it (stacked, not over it: the sidebar list ignores a
    /// bottom inset, so an inset footer covered its last chats).
    #if os(macOS)
    /// The Mac's window, as Muse's (owner, 2026-12-02): the rail of icons on the left, the open page beside it, and
    /// the chats in a panel from the Chats button at the top left (MacNavigation.swift).
    private var macShell: some View {
        GeometryReader { geo in
            // Narrow windows: the panel slides over the chat instead of squeezing it (the chat keeps 480 pt).
            let room = geo.size.width - MacRail.width
            let over = room - panel.width < 480
            let width = over ? min(panel.width, max(room - 40, AssistantPanelState.widths.lowerBound)) : panel.width
            // The chats column docks beside the page while the page keeps 480 pt (with the panel, if docked);
            // otherwise it slides over the page (Muse's).
            let chatsOver = room - ChatsColumn<EmptyView>.width - (panel.open && !over ? width : 0) < 480
            // The side-by-side chat takes about two fifths, docked while the page keeps 420 pt, otherwise over it.
            let sideWidth = min(max(room * 0.42, 360), 560)
            let sideOver = room - sideWidth - (panel.open && !over ? width : 0) < 420
            let sideChat = openChatNow == nil && sideChatOpen ? sideBySideChat : nil
            // What a card opened sits beside the page while the page keeps 480 pt, otherwise over it (Muse's).
            // Expanded (its sidebar button), it covers everything beside the rail.
            let itemWidth = itemPanel.expanded ? room : ItemPanelState.width(room: room)
            let itemOver = itemPanel.expanded || room - itemWidth < 480
            HStack(spacing: 0) {
                rail
                    // Up to the window's top edge, under the traffic lights.
                    .ignoresSafeArea(.container, edges: .top)
                if chatsOpen && !chatsOver {
                    chatsColumn(over: false).transition(.move(edge: .leading).combined(with: .opacity))
                }
                if let sideChat, !sideOver {
                    sideBySide(sideChat).frame(width: sideWidth).transition(.move(edge: .leading).combined(with: .opacity))
                }
                pages
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
                    .overlay(alignment: .leading) {
                        if chatsOpen && chatsOver {
                            chatsColumn(over: true)
                                .shadow(color: .black.opacity(0.12), radius: 16, x: 4)
                                .transition(.move(edge: .leading))
                        }
                        if let sideChat, sideOver {
                            sideBySide(sideChat).frame(width: min(sideWidth, room - 40))
                                .shadow(color: .black.opacity(0.12), radius: 16, x: 4)
                                .transition(.move(edge: .leading))
                        }
                    }
                if panel.open && !over {
                    assistantPanel(width: width, maxWidth: room - 480)
                }
                if let item = itemPanel.item, !itemOver {
                    itemPanelView(item).frame(width: itemWidth)
                }
            }
            .overlay(alignment: .trailing) {
                if panel.open && over {
                    assistantPanel(width: width, maxWidth: room - 40)
                        .shadow(color: .black.opacity(0.12), radius: 16, x: -4)
                }
                if let item = itemPanel.item, itemOver {
                    itemPanelView(item).frame(width: itemPanel.expanded ? room : min(itemWidth, room - 40))
                        .shadow(color: .black.opacity(itemPanel.expanded ? 0 : 0.12), radius: 16, x: -4)
                }
            }
        }
        // Approvals and Schedules are the assistant's: they open in its panel (from a notification, the chat's
        // "needs you" tray, anywhere), not as a page.
        .onChange(of: selection) { _, d in
            macPath = NavigationPath()
            // The chats column is the chats' (Muse's): leaving them for any other page closes it.
            if case .chat(let id) = d { lastChat = id } else if chatsOpen { withAnimation(.snappy) { chatsOpen = false } }
            guard d == .approvals || d == .schedules else { return }
            panel.show(d == .approvals ? .approvals : .schedules)
            if let main = session.mainChat { selection = .chat(main.id) }
        }
        .background(MuseTheme.canvas.ignoresSafeArea())
        .background {
            Button("Search") { selection = .search }.keyboardShortcut("k", modifiers: .command).hidden()
            Button("Assistant panel") { panel.show(nil) }.keyboardShortcut("i", modifiers: .command).hidden()
            Button("Chats") { withAnimation(.snappy) { chatsOpen.toggle() } }.keyboardShortcut("j", modifiers: .command).hidden()
            // Esc closes the chats column wherever the focus is (its Search clears itself first).
            if chatsOpen {
                Button("Close chats") { withAnimation(.snappy) { chatsOpen = false } }.keyboardShortcut(.escape, modifiers: []).hidden()
            }
            Button("New chat") { newChat() }.keyboardShortcut("n", modifiers: .command).hidden()
                .disabled(!session.isConnected)
        }
        .modifier(ChatDialogs(session: session, renamingChat: $renamingChat, newTitle: $newTitle, deletingChat: $deletingChat,
                              startingFresh: $startingFresh))
    }

    /// The chat open, if a chat is the open page.
    private var openChatNow: Chat? {
        guard case .chat(let id) = selection else { return nil }
        return session.chats.first { $0.id == id }
    }

    /// The open page in its navigation stack. Pages keep the window's see-through toolbar (their title, their buttons,
    /// the Chats button); a chat hides it and draws its own top bar (MacChatTopBar), so the face is centered on the
    /// chat's column whatever the window's width (macOS centers a toolbar's middle item on the window, not the column).
    private var pages: some View {
        let chat = openChatNow
        return NavigationStack(path: $macPath) {
            Group {
                if selection == .search {
                    VStack(spacing: 0) {
                        MacSearchField(query: $searchQuery)
                        detailWithBanners
                    }
                } else {
                    detailWithBanners
                }
            }
            // A chat has no title in the title bar (its face names it): without one the window's name showed there.
            .modifier(EmptyTitle(on: chat != nil))
            .toolbar {
                // A page that isn't a chat: the side-by-side chat's toggle where the Chats button was (Muse's).
                if chat == nil {
                    ToolbarItem(placement: .navigation) {
                        Button { withAnimation(.snappy) { sideChatOpen.toggle() } } label: {
                            Image(systemName: "sidebar.left")
                        }
                        .hoverTip(sideChatOpen ? "Close side-by-side chat" : "Open side-by-side chat")
                        .accessibilityLabel(sideChatOpen ? "Close side-by-side chat" : "Open side-by-side chat")
                        .accessibilityIdentifier("toolbar.sideChat")
                    }
                } else {
                    // An empty toolbar goes away and the title bar shrinks, moving the traffic lights (#162): keep one.
                    ToolbarItem(placement: .navigation) { Color.clear.frame(width: 0, height: 0).accessibilityHidden(true) }
                }
            }
        }
        .toolbarBackground(.hidden, for: .windowToolbar)
        .overlay(alignment: .top) {
            if let chat {
                MacChatTopBar(chats: chatsOpen ? nil : chatsButton,
                              name: chat.kind == .main ? (session.info?.assistantName ?? session.credentials.name) : chat.title,
                              mood: chat.busy ? .thinking : .idle,
                              waiting: session.pendingApprovals.count,
                              status: ChatView.status(session.messages[chat.id] ?? [], busy: chat.busy,
                                                     workers: session.workers.filter { $0.chatId == chat.id }))
            }
        }
    }

    private var chatsButton: ChatsButton {
        ChatsButton(unread: session.sideChats.reduce(0) { $0 + $1.unreadCount }, open: $chatsOpen)
    }

    /// The assistant's panel with its draggable left edge (AssistantPanelEdge). Its content starts under the title bar
    /// (which takes the clicks there, its Close too); its background runs up to the window's top.
    private func assistantPanel(width: CGFloat, maxWidth: CGFloat) -> some View {
        HStack(spacing: 0) {
            AssistantPanelEdge(state: panel, maxWidth: maxWidth)
            AssistantPanel(session: session, tab: $panel.tab, width: width, openChat: openChat) { panel.show(nil) }
        }
        .transition(.move(edge: .trailing))
    }

    /// What a chat's card opened (ItemPanel), from the window's top like the assistant's panel.
    private func itemPanelView(_ item: OpenItem) -> some View {
        ItemPanel(session: session, item: item) { itemPanel.close() }
            .transition(.move(edge: .trailing))
    }

    /// The chat for the side-by-side chat: the last one open, else the main chat.
    private var sideBySideChat: Chat? {
        session.chats.first { $0.id == lastChat } ?? session.mainChat
    }

    /// The side-by-side chat: the chat beside the page, its name over it; Expand opens it full.
    private func sideBySide(_ chat: Chat) -> some View {
        ChatView(session: session, chat: chat)
            .id("side-\(chat.id)")
            .overlay(alignment: .topTrailing) {
                Button { withAnimation(.snappy) { sideChatOpen = false }; openChat(chat.id) } label: {
                    Image(systemName: "arrow.up.left.and.arrow.down.right").frame(width: 28, height: 28)
                }
                .buttonStyle(.plain).foregroundStyle(.secondary)
                .hoverTip("Open full chat")
                .accessibilityLabel("Open full chat")
                .padding(.trailing, 10).padding(.top, 6)
            }
            .background(MuseTheme.canvas)
            .overlay(alignment: .trailing) { MuseTheme.line.frame(width: 1).ignoresSafeArea() }
            .accessibilityElement(children: .contain)
            .accessibilityIdentifier("sideChat")
    }

    /// The chats column (ChatsColumn). Over the page (a narrow window), opening a chat closes it.
    private func chatsColumn(over: Bool) -> some View {
        ChatsColumn(session: session, selectedChat: selectedChatId,
                    open: { id in if over { withAnimation(.snappy) { chatsOpen = false } }; openChat(id) },
                    newChat: { if over { withAnimation(.snappy) { chatsOpen = false } }; newChat() },
                    close: { withAnimation(.snappy) { chatsOpen = false } },
                    menu: { chat in chatMenu(chat) })
            // Up level with the face on a chat (its toolbar is empty: clicks there reach the column); under the
            // toolbar on other pages, whose title and buttons would take the Search field's clicks.
            .ignoresSafeArea(.container, edges: openChatNow != nil ? .top : [])
    }

    private var selectedChatId: String? {
        if case .chat(let id) = selection { id } else { nil }
    }

    /// The rail: the assistants' faces (several of them), Muse's chat, Search, Feed, To-do, Library and what comes and
    /// goes; Devices, Settings and the account at the bottom. Approvals and Schedules are in the assistant's
    /// panel (AssistantPanel).
    private var rail: some View {
        VStack(spacing: 6) {
            ScrollView(.vertical, showsIndicators: false) {
                VStack(spacing: 6) {
                    if let main = session.mainChat {
                        RailIcon(title: "Chat", symbol: "bubble.left", selected: selection == .chat(main.id),
                                 badge: main.unreadCount, identifier: "rail.chat") { openChat(main.id) }
                    }
                    RailIcon(title: "Search", symbol: "magnifyingglass", selected: selection == .search, shortcut: "⌘K") { selection = .search }
                    railIcon("Feed", "sparkles.rectangle.stack", .feed)
                    railIcon("Ideas", "lightbulb", .ideas)
                    railIcon("To-do", "checklist", .tracking, badge: openTracking)
                    railIcon("Library", "books.vertical", .library)
                    // Friends is alpha (docs/localmuse/alpha-features.md): no icon at all while it's off.
                    if session.friendsGate.showsFriendsRow {
                        railIcon("Friends", "person.2", .friends, badge: session.friendsGate.badge(session.friendsToSetUp.count))
                    }
                    RailDivider()
                    // The open browsers aren't here: they're in the assistant's panel (Browser) and live in their chat (Muse's, 2026-12-03).
                    // Muse's: the pinned Spaces, then + to create one; all of them are in the Library (owner, 2026-12-02).
                    ForEach(session.pinnedSpaces) { space in
                        RailLetterIcon(title: space.title, selected: selection == .space(space.name)) { selection = .space(space.name) }
                    }
                    RailIcon(title: "Create a space", symbol: "plus.square", selected: false, identifier: "rail.createSpace") {
                        guard let main = session.mainChat else { return }
                        if (session.drafts[main.id] ?? "").isEmpty { session.drafts[main.id] = "Make me a space for " }
                        openChat(main.id)
                    }
                }
                .frame(maxWidth: .infinity)
                .padding(.vertical, 4)
            }
            if let appUpdate, appUpdate.readyVersion != nil { UpdateRailIcon(update: appUpdate) }
            // The other assistants, each its face (a click brings it to the front), then + to add one: buy a private
            // server or connect one you run (owner, 2026-12-02). The account itself is in Settings → Account.
            if let assistants, showsOtherAssistants(assistants) {
                AssistantFaces(list: assistants, othersOnly: true)
            }
            AddAssistantRailButton(session: session)
            railIcon("Settings", "gearshape", .settings)
        }
        .padding(.top, MacRail.top).padding(.bottom, 12)
        .frame(width: MacRail.width)
        .frame(maxHeight: .infinity)
        // Under the traffic lights: the title bar's double-click and drag (TitleBarDoubleClick).
        .titleBarStrip()
        .background(MuseTheme.canvas)
        .overlay(alignment: .trailing) { Rectangle().fill(MuseTheme.line).frame(width: 1) }
        .accessibilityElement(children: .contain)
        .accessibilityLabel("Navigation")
    }

    private func showsOtherAssistants(_ list: AssistantList) -> Bool {
        #if DEBUG
        // Screenshots: the other assistants in a UI-test launch.
        if ProcessInfo.processInfo.environment["KREWBOT_UI_TEST_SWITCHER"] == "1" { return true }
        #endif
        return list.showsSwitcher && UITestServer.credentials() == nil
    }

    private func railIcon(_ title: String, _ symbol: String, _ destination: Destination, badge: Int = 0) -> some View {
        RailIcon(title: title, symbol: symbol, selected: selection == destination, badge: badge) { selection = destination }
    }
    #else
    @ViewBuilder private var sidebar: some View {
        sidebarList
            // Return opens the results (their page has its own field); the list leaves search mode, so its gear
            // and title are back when you come back.
            .searchable(text: $searchQuery, isPresented: $searchPresented, prompt: "Search")
            .onSubmit(of: .search) { searchPresented = false; selection = .search; preferredColumn = .detail }
    }
    #endif

    #if os(iOS)
    // MARK: - the iPhone (Muse's layout, owner 2026-12-02: PhoneNavigation.swift)

    private var phoneShell: some View {
        ZStack(alignment: .leading) {
            phoneTab
                // A swipe in from the left edge opens the drawer, as ≡ does (owner, 2026-12-03); not on a pushed
                // page, where that swipe goes back. Alongside the page's own gestures: a tap there is still a tap.
                .simultaneousGesture(
                    DragGesture(minimumDistance: 20, coordinateSpace: .global).onEnded { v in
                        guard !drawerOpen, phonePath.isEmpty, v.startLocation.x < 24 else { return }
                        let dx = max(v.translation.width, v.predictedEndTranslation.width)
                        if dx > 60 && abs(v.translation.height) < dx {
                            UIApplication.shared.sendAction(#selector(UIResponder.resignFirstResponder), to: nil, from: nil, for: nil)
                            drawerOpen = true
                        }
                    })
            if drawerOpen {
                Color.black.opacity(0.25).ignoresSafeArea()
                    .onTapGesture { drawerOpen = false }
                    .transition(.opacity)
                    .accessibilityHidden(true)
                PhoneDrawer(session: session, tab: tab, selectedChat: phoneChatValue?.id,
                            openTab: { t in
                                drawerOpen = false
                                if t == .chat, let main = session.mainChat { phoneChat = main.id }
                                tab = t
                                phonePath = NavigationPath()
                            },
                            openChat: { id in drawerOpen = false; openChat(id) },
                            open: { d in drawerOpen = false; go(d) },
                            search: { q in drawerOpen = false; searchQuery = q; go(.search) },
                            newChat: { drawerOpen = false; newChat() },
                            createSpace: {
                                drawerOpen = false
                                guard let main = session.mainChat else { return }
                                if (session.drafts[main.id] ?? "").isEmpty { session.drafts[main.id] = "Make me a space for " }
                                openChat(main.id)
                            },
                            close: { drawerOpen = false },
                            menu: { chat in chatMenu(chat) })
                    .frame(maxWidth: 330)
                    .transition(.move(edge: .leading))
                    // Alongside the rows' own gestures: a swipe that starts on a row closes the drawer too.
                    .gesture(DragGesture().onEnded { v in if v.translation.width < -60 { drawerOpen = false } }, including: oldPress ? .all : .subviews)
                    .simultaneousGesture(DragGesture(minimumDistance: 20).onEnded { v in
                        if v.translation.width < -60, abs(v.translation.height) < -v.translation.width { drawerOpen = false }
                    }, including: oldPress ? .subviews : .all)
            }
        }
        .animation(.snappy(duration: 0.28), value: drawerOpen)
        .sheet(item: $phoneSheet) { item in
            NavigationStack {
                screen(item.destination)
                    .toolbar {
                        if item.destination == .settings {
                            // Settings closes with a round ✕, as Muse's (owner, 2026-12-03).
                            ToolbarItem(placement: .topBarTrailing) {
                                Button { phoneSheet = nil } label: { Image(systemName: "xmark") }
                                    .tint(MuseTheme.ink)
                                    .accessibilityLabel("Close")
                                    .accessibilityIdentifier("settings.close")
                            }
                        } else {
                            ToolbarItem(placement: .confirmationAction) { Button("Done") { phoneSheet = nil } }
                        }
                    }
            }
        }
        .fullScreenCover(item: $phoneBrowser) { item in
            NavigationStack {
                screen(item.destination)
                    .navigationBarTitleDisplayMode(.inline)
                    .toolbar { ToolbarItem(placement: .confirmationAction) { Button("Done") { phoneBrowser = nil } } }
            }
        }
        .onAppear {
            if let assistants, assistants.reopenSettings {
                assistants.reopenSettings = false
                go(.settings)
            }
        }
        .modifier(ChatDialogs(session: session, renamingChat: $renamingChat, newTitle: $newTitle, deletingChat: $deletingChat,
                              startingFresh: $startingFresh))
        // Where a destination opens on the iPhone: a chat on the Chat tab; Feed, Ideas, To-do and Library are tabs;
        // Approvals and Schedules in the assistant's panel; the rest as a page over the tabs.
        .onChange(of: selection, initial: true) { _, d in
            if let d { phoneOpen(d) }
        }
    }

    /// Where a destination opens on the iPhone (from the selection changing, or `go`).
    private func phoneOpen(_ d: Destination) {
        switch d {
        case .chat(let id): phoneChat = id; tab = .chat; phonePath = NavigationPath()
        case .feed: tab = .feed
        case .ideas: tab = .ideas
        case .tracking: tab = .tracking
        case .library: tab = .library
        case .space(let name):
            if tab == .chat {
                // From the chat (a card, the drawer): over it, the Chat tab still chosen and the tab bar there (Muse's).
                phonePath.append(PhoneSpacePage(name: name))
                return
            }
            // A page in the Library, the tab bar still there (Muse's), not a sheet over the tabs.
            tab = .library
            phonePath = NavigationPath()
            if let space = session.spaces.first(where: { $0.name == name }) {
                // Once the Library is the stack's root (its destination for a Space is declared there).
                DispatchQueue.main.async { phonePath.append(space) }
            }
        case .approvals, .schedules:
            phonePanelTab = d == .approvals ? .approvals : .schedules
            phonePanel = true
        default:
            if case .browser = d { phoneBrowser = PhoneSheetItem(destination: d) } else { phoneSheet = PhoneSheetItem(destination: d) }
        }
    }

    /// The tabs along the bottom. Choosing a tab starts it at its top (what was pushed on the last one goes).
    private var phoneTabBar: some View {
        PhoneTabBar(tab: .init(get: { tab }, set: { tab = $0; phonePath = NavigationPath() }),
                    badges: [.chat: session.unreadTotal, .tracking: openTracking])
    }

    /// The chat the Chat tab shows: the one opened last, else the main chat.
    private var phoneChatValue: Chat? {
        session.chats.first { $0.id == phoneChat } ?? session.mainChat
    }

    @ToolbarContentBuilder private func assistantTitle(_ chat: Chat?) -> some ToolbarContent {
        let name = session.info?.assistantName ?? session.credentials.name
        ToolbarItem(placement: .principal) {
            PhoneFaceTitle(name: chat.map { $0.kind == .main ? name : $0.title } ?? name,
                           mood: chat?.busy == true ? .thinking : .idle,
                           waiting: session.pendingApprovals.count,
                           status: chat.flatMap { c in ChatView.status(session.messages[c.id] ?? [], busy: c.busy,
                                                                        workers: session.workers.filter { $0.chatId == c.id }) }) {
                phonePanelTab = session.pendingApprovals.isEmpty ? .schedules : .approvals
                phonePanel = true
            }
        }
        .withoutGlass()
    }

    private var phoneTab: some View {
        let chat = tab == .chat ? phoneChatValue : nil
        return NavigationStack(path: $phonePath) {
            Group {
                switch tab {
                case .chat:
                    if let chat { ChatView(session: session, chat: chat).id(chat.id) } else {
                        ContentUnavailableView("KrewBot", systemImage: "sparkles", description: Text("Connecting…"))
                    }
                case .feed: screen(.feed)
                case .ideas: screen(.ideas)
                case .tracking: screen(.tracking)
                case .library: screen(.library)
                }
            }
            .safeAreaInset(edge: .top) { banners }
            // Inside the stack, so each page (the chat's message box too) sits above it.
            .safeAreaInset(edge: .bottom, spacing: 0) { phoneTabBar }
            // A Space opened from the chat, with the tab bar under it too.
            .navigationDestination(for: PhoneSpacePage.self) { page in
                SpaceView(session: session, name: page.name)
                    .safeAreaInset(edge: .bottom, spacing: 0) { phoneTabBar }
            }
            .environment(\.musePairAgain, features.onUnpair)
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarLeading) {
                    Button {
                        // The keyboard goes first: left up, it covered the drawer's foot (owner, 2026-12-03).
                        UIApplication.shared.sendAction(#selector(UIResponder.resignFirstResponder), to: nil, from: nil, for: nil)
                        drawerOpen = true
                    } label: { Image(systemName: "line.3.horizontal") }
                        .accessibilityLabel("Menu")
                        .accessibilityIdentifier("toolbar.drawer")
                }
                assistantTitle(chat)
            }
        }
    }
    #endif

    #if os(iOS)
    private var sidebarList: some View {
        List(selection: $selection) {
            if let main = session.mainChat {
                MainChatRow(chat: main, assistantName: session.info?.assistantName)
                    .tag(Destination.chat(main.id))
                    .contextMenu { chatMenu(main) }
                    .listRowInsets(EdgeInsets(top: 6, leading: 8, bottom: 6, trailing: 8))
            }
            if shows(.approvals) {
                Label("Approvals", systemImage: "hand.raised")
                    .badge(session.pendingApprovals.count).tag(Destination.approvals)
            }
            if showsAll {
                Label("Feed", systemImage: "sparkles.rectangle.stack").tag(Destination.feed)
                Label("Ideas", systemImage: "lightbulb").tag(Destination.ideas)
                Label("To-do", systemImage: "checklist").badge(openTracking).tag(Destination.tracking)
                Label("Library", systemImage: "books.vertical").tag(Destination.library)
            }
            if shows(.spaces) {
                Label("Spaces", systemImage: "rectangle.on.rectangle").tag(Destination.spaces)
                ForEach(session.pinnedSpaces) { space in
                    Label(space.title, systemImage: "pin").lineLimit(1).tag(Destination.space(space.name))
                }
            }
            if shows(.schedules) {
                Label("Schedules", systemImage: "clock.arrow.circlepath").tag(Destination.schedules)
            }
            // Friends is something you use, like the rest of the list, not a setting (owner, 2026-11-26).
            // Friends is alpha (docs/localmuse/alpha-features.md): no row at all while it's off.
            if session.friendsGate.showsFriendsRow {
                Label("Friends", systemImage: "person.2").badge(session.friendsGate.badge(session.friendsToSetUp.count)).tag(Destination.friends)
            }
            // The browsers the assistant has open, in their own section just above Chats; no section while none is
            // open (owner, 2026-12-01).
            if !session.browsers.isEmpty {
                Section("Web") {
                    ForEach(session.browsers) { browser in
                        Label {
                            VStack(alignment: .leading) {
                                Text(browser.title.isEmpty ? browser.url : browser.title).lineLimit(1)
                                if browser.takenOver { Text("You're in control").font(.caption).foregroundStyle(.orange) }
                            }
                        } icon: { Image(systemName: browser.takenOver ? "hand.raised" : "globe") }
                            .tag(Destination.browser(browser.id))
                            .accessibilityIdentifier("sidebar.browser")
                    }
                }
            }
            Section("Chats") {
                // New chat is the section's first row, like every other row (⌘N).
                Button { newChat() } label: {
                    Label("New chat", systemImage: "square.and.pencil").foregroundStyle(MuseTheme.accent)
                }
                .buttonStyle(.plain)
                .keyboardShortcut("n", modifiers: .command)
                .help("New chat (⌘N)")
                .disabled(!session.isConnected)
                ForEach(session.sideChats) { chat in
                    ChatRow(chat: chat)
                        .tag(Destination.chat(chat.id))
                        .contextMenu { chatMenu(chat) }
                }
                if !session.archivedChats.isEmpty {
                    DisclosureGroup("Archived", isExpanded: $showArchived) {
                        ForEach(session.archivedChats) { chat in
                            ChatRow(chat: chat)
                                .tag(Destination.chat(chat.id))
                                .contextMenu { chatMenu(chat) }
                        }
                    }
                }
            }
            #if os(iOS)
            if showsAll {
                Section {
                    Label("Devices", systemImage: "iphone.and.arrow.forward").tag(Destination.devices)
                    Label("Settings", systemImage: "gearshape").tag(Destination.settings)
                }
            }
            #endif
        }
        #if os(iOS)
        // The Mac keeps the native translucent sidebar; the iPhone and iPad get the warm one.
        .scrollContentBackground(.hidden)
        .background(MuseTheme.sidebar)
        .toolbar {
            if let assistants {
                ToolbarItem(placement: .topBarLeading) { AssistantSwitcherButton(list: assistants) }
                    .withoutGlass()
            }
            if !showsAll {
                ToolbarItem(placement: .topBarTrailing) {
                    Menu {
                        Button("Settings", systemImage: "gearshape") { selection = .settings; preferredColumn = .detail }
                        Button("Devices", systemImage: "iphone.and.arrow.forward") { selection = .devices; preferredColumn = .detail }
                    } label: {
                        Image(systemName: "gearshape")
                    }
                    .accessibilityLabel("Settings and devices")
                }
            }
        }
        #endif
        .navigationTitle(session.info?.assistantName ?? session.credentials.name)
        .modifier(ChatDialogs(session: session, renamingChat: $renamingChat, newTitle: $newTitle, deletingChat: $deletingChat,
                              startingFresh: $startingFresh))
    }
    #endif

    private func newChat() {
        Task {
            do { openChat(try await session.createChat().id) } catch { actionError = error.localizedDescription }
        }
    }


    @ViewBuilder private var detail: some View {
        if let selection { screen(selection) } else {
            ContentUnavailableView("KrewBot", systemImage: "sparkles", description: Text("Connecting…"))
        }
    }

    @ViewBuilder private func screen(_ d: Destination) -> some View {
        switch d {
        case .chat(let asked):
            // A worker's chat (its approval's alert, Approvals' Open chat) opens the chat that started it, where its
            // cards show.
            let id = session.workers.first { $0.id == asked }?.chatId ?? session.approvals.first { $0.chatId == asked }?.parentChatId ?? asked
            if let chat = session.chats.first(where: { $0.id == id }) {
                ChatView(session: session, chat: chat).id(id)
                    #if os(iOS)
                    .navigationBarTitleDisplayMode(.inline)
                    .toolbar { assistantTitle(chat) }
                    #endif
            } else {
                ContentUnavailableView("Chat not found", systemImage: "bubble.left.and.exclamationmark.bubble.right")
            }
        case .feed:
            FeedView(session: session, openChat: openChat)
        case .ideas:
            IdeasView(session: session, openChat: openChat)
        case .tracking:
            TrackingView(session: session, openChat: openChat)
        case .library:
            LibraryView(session: session, openChat: openChat, reveal: features.revealLibraryItem).id("library")
        case .spaces:
            LibraryView(session: session, openChat: openChat, reveal: features.revealLibraryItem, startTab: .spaces).id("spaces")
        case .search:
            SearchView(session: session, openChat: openChat, query: $searchQuery)
        case .schedules:
            SchedulesView(session: session, openChat: openChat)
        case .approvals:
            ApprovalsView(session: session, openChat: openChat)
        case .devices:
            DevicesView(session: session, canAddDevices: features.canAddDevices, onUnpair: features.onUnpair)
        case .friends:
            // Turned off while open (from another device): its page goes with it.
            if session.friendsGate.showsFriendsRow { FriendsView(session: session) } else { FriendsOffView(openSettings: openAlphaSettings) }
        case .settings:
            SettingsView(session: session, modeSwitch: features.modeSwitch, canAddDevices: features.canAddDevices, onUnpair: features.onUnpair)
        case .browser(let id):
            BrowserView(session: session, browserId: id)
        case .space(let name):
            SpaceView(session: session, name: name).id(name)
        case .privateServer:
            #if os(macOS)
            PrivateServerPage(session: session)
            #else
            EmptyView()
            #endif
        }
    }
}

/// A side chat: its title and time, the last message as a quiet line, an unread dot, and Muse's small face
/// while she's working in it.
struct ChatRow: View {
    let chat: Chat

    var body: some View {
        HStack(alignment: .top, spacing: 8) {
            Group {
                if chat.busy {
                    MuseAvatar(size: 18, mood: .thinking, lively: false)
                } else {
                    Image(systemName: "bubble.left").foregroundStyle(MuseTheme.accent)
                }
            }
            .frame(width: 20)
            VStack(alignment: .leading, spacing: 2) {
                HStack(alignment: .firstTextBaseline) {
                    Text(chat.title).fontWeight(chat.unreadCount > 0 ? .semibold : .regular).lineLimit(1)
                    Spacer(minLength: 4)
                    Text(Self.when(chat.lastActivityAt)).font(.caption2).foregroundStyle(.secondary).monospacedDigit()
                }
                HStack(alignment: .firstTextBaseline) {
                    Text(chat.busy ? "Thinking…" : chat.preview ?? " ").font(.caption).foregroundStyle(.secondary).lineLimit(1)
                    Spacer(minLength: 4)
                    if chat.unreadCount > 0 {
                        Circle().fill(MuseTheme.coral).frame(width: 8, height: 8).accessibilityLabel("\(chat.unreadCount) unread")
                    }
                }
            }
        }
        .padding(.vertical, 2)
    }

    /// "9:41" today, "Tue" this week, "3 Nov" before.
    static func when(_ ms: Int64) -> String {
        let date = ms.date
        let cal = Calendar.current
        if cal.isDateInToday(date) { return date.formatted(date: .omitted, time: .shortened) }
        if let days = cal.dateComponents([.day], from: date, to: .now).day, days < 7 { return date.formatted(.dateTime.weekday(.abbreviated)) }
        return date.formatted(.dateTime.day().month(.abbreviated))
    }
}

/// The main chat at the top of the sidebar: Muse's face and name, and what she's up to.
struct MainChatRow: View {
    let chat: Chat
    let assistantName: String?

    var body: some View {
        HStack(spacing: 10) {
            MuseAvatar(size: 30, mood: chat.busy ? .thinking : .idle)
            VStack(alignment: .leading, spacing: 1) {
                Text(assistantName ?? "Main").font(MuseTheme.headline).lineLimit(1)
                Text(chat.busy ? "Thinking…" : chat.unreadCount > 0 ? "\(chat.unreadCount) new" : chat.preview ?? "Your main chat")
                    .font(.caption).foregroundStyle(.secondary).lineLimit(1)
            }
            Spacer(minLength: 0)
            if chat.unreadCount > 0 {
                Circle().fill(MuseTheme.coral).frame(width: 8, height: 8).accessibilityHidden(true)
            }
        }
        .padding(.vertical, 2)
        .accessibilityElement(children: .combine)
    }
}


struct CountBadge: View {
    let count: Int
    var body: some View {
        Text("\(count)")
            .font(.caption2.bold())
            .padding(.horizontal, 6)
            .padding(.vertical, 2)
            .background(Capsule().fill(MuseTheme.coral))
            .foregroundStyle(.white)
    }
}

extension View {
    /// Muse's identity for a session: her palette, dozing while offline, the pointer for her eyes, and the
    /// light or dark look from settings.json.
    public func museSession(_ session: Session, pointer: MusePointer) -> some View {
        modifier(MuseSessionLook(session: session, pointer: pointer))
    }
}

private struct MuseSessionLook: ViewModifier {
    let session: Session
    let pointer: MusePointer

    func body(content: Content) -> some View {
        let theme = session.info?.appearance?.theme ?? .system
        content
            .museIdentity(palette: .named(session.avatarColor), offline: isOffline, pointer: pointer)
            .preferredColorScheme(theme == .light ? .light : theme == .dark ? .dark : nil)
    }

    private var isOffline: Bool { session.offlineShown != nil }
}

/// The Mac that ran the server couldn't join it on its new machine after a move: why, with Retry.
struct HandoffBanner: View {
    let session: Session

    var body: some View {
        if let error = session.handoffError {
            HStack(spacing: 10) {
                Image(systemName: "exclamationmark.triangle.fill").foregroundStyle(MuseTheme.danger)
                Text(error).font(.callout).fixedSize(horizontal: false, vertical: true)
                Spacer()
                Button("Retry") { session.retryHandoff() }.buttonStyle(MuseSecondaryButtonStyle())
            }
            .padding(.horizontal, 14).padding(.vertical, 8)
            .background(.regularMaterial, in: RoundedRectangle(cornerRadius: MuseTheme.radius, style: .continuous))
            .overlay(RoundedRectangle(cornerRadius: MuseTheme.radius, style: .continuous).strokeBorder(MuseTheme.line))
            .frame(maxWidth: MuseTheme.column)
            .padding(.horizontal)
            .padding(.top, 4)
        }
    }
}

/// A hosted assistant past 80% of its month's hours: "You've used 80 of 100 hours this month, resets on
/// Dec 1", until the person closes it; then not again until next month.
struct BudgetBanner: View {
    let session: Session

    var body: some View {
        if let budget = session.budgetNotice {
            HStack(spacing: 10) {
                Image(systemName: "clock").foregroundStyle(.secondary)
                Text(budget.text()).font(.callout).fixedSize(horizontal: false, vertical: true)
                Spacer()
                Button("OK") { session.dismissBudgetNotice() }.buttonStyle(MuseSecondaryButtonStyle())
            }
            .padding(.horizontal, 14).padding(.vertical, 8)
            .background(.regularMaterial, in: RoundedRectangle(cornerRadius: MuseTheme.radius, style: .continuous))
            .overlay(RoundedRectangle(cornerRadius: MuseTheme.radius, style: .continuous).strokeBorder(MuseTheme.line))
            .frame(maxWidth: MuseTheme.column)
            .padding(.horizontal)
            .padding(.top, 4)
        }
    }
}

/// The owner's devices of a hosted assistant whose subscription ended: it's paused, its data kept; resubscribing
/// brings it back. (A guest is told by the connection's own refusal: "This assistant is paused".)
struct PausedBanner: View {
    let session: Session
    var account: KrewBotAccount = .shared
    @Environment(\.museNavigate) private var navigate

    static func ended(aid: String?, status: AccountStatus?) -> Bool {
        guard let aid, let s = status else { return false }
        return s.hostedAssistants.contains { $0.aid == aid && $0.subscription?.ended == true }
    }

    var body: some View {
        if session.onHostedAssistant, !session.isGuestHere, Self.ended(aid: session.credentials.relay?.aid, status: account.status) {
            HStack(spacing: 10) {
                Image(systemName: "pause.circle").foregroundStyle(.secondary)
                VStack(alignment: .leading, spacing: 2) {
                    Text("Your subscription ended").font(MuseTheme.headline).accessibilityIdentifier("paused.ended")
                    Text("Your assistant is paused. Its data is kept: resubscribe to pick up where you left off.")
                        .font(.callout).fixedSize(horizontal: false, vertical: true)
                }
                Spacer()
                Button("Resubscribe") {
                    #if os(iOS)
                    // The plan screen, as at any purchase.
                    CloudSetupFlow.shared.choose()
                    #else
                    // The Mac resubscribes with Stripe's Checkout, from its page's plan screen.
                    navigate?(.privateServer)
                    #endif
                }
                .buttonStyle(MusePrimaryButtonStyle())
                .accessibilityIdentifier("paused.resubscribe")
            }
            .padding(.horizontal, 14).padding(.vertical, 8)
            .background(.regularMaterial, in: RoundedRectangle(cornerRadius: MuseTheme.radius, style: .continuous))
            .overlay(RoundedRectangle(cornerRadius: MuseTheme.radius, style: .continuous).strokeBorder(MuseTheme.line))
            .frame(maxWidth: MuseTheme.column)
            .padding(.horizontal)
            .padding(.top, 4)
        }
    }
}

/// Shows why we're offline, with the distinct messages from design §4. Never while the assistant dozes
/// (that looks connected), nor while an automatic reconnect is still within its wait (`offlineShown`).
/// Not while the Mac running the assistant is asleep (each chat's text box says so). Two clear ways on (2026-11-15): Just wait (it keeps reconnecting; the banner comes back if it's still
/// down ten minutes later) and Pair again, which always asks first.
struct ConnectionBanner: View {
    let session: Session
    let onUnpair: (() -> Void)?
    @State private var confirmUnpair = false
    @State private var waitUntil: Date?

    var body: some View {
        // The Mac asleep isn't trouble: each chat's text box says so (2026-11-15); the banner is for an assistant
        // that can't be reached or isn't paired any more.
        if let error = session.offlineShown, waitUntil == nil, !(session.macAsleep && !error.needsPairing) {
            VStack(alignment: .leading, spacing: 10) {
                HStack(spacing: 10) {
                    MuseAvatar(size: 22, lively: false)
                    Text(session.describe(error)).font(.callout).fixedSize(horizontal: false, vertical: true)
                }
                HStack(spacing: 10) {
                    AwayFromHomeButton(session: session).buttonStyle(MusePrimaryButtonStyle())
                    if !error.needsPairing {
                        Button("Just wait") {
                            waitUntil = Date().addingTimeInterval(600)
                            session.reconnect()
                        }
                        .buttonStyle(MusePrimaryButtonStyle())
                    }
                    // Apple or the relay asked to wait: KrewBot finishes by itself; pairing again wouldn't help (19).
                    // The assistant is gone: nothing to pair again with, only to forget.
                    if error == .assistantDeleted, let onUnpair {
                        Button("Forget it", action: onUnpair).buttonStyle(MuseSecondaryButtonStyle()).accessibilityIdentifier("deleted.forget")
                    // Nor for an assistant that isn't starting: pairing again can't help it.
                    } else if onUnpair != nil, !session.onHostedAssistant, !session.credentials.requiresAccount, session.offersPairAgain(error), !error.isNotStarting {
                        Button("Pair again") { confirmUnpair = true }.buttonStyle(MuseSecondaryButtonStyle())
                    }
                }
            }
            .pairAgainDialog(session, isPresented: $confirmUnpair) { onUnpair?() }
            .padding(.horizontal, 14).padding(.vertical, 10)
            .background(.regularMaterial, in: RoundedRectangle(cornerRadius: MuseTheme.radius, style: .continuous))
            .overlay(RoundedRectangle(cornerRadius: MuseTheme.radius, style: .continuous).strokeBorder(MuseTheme.line))
            .frame(maxWidth: MuseTheme.column)
            .transition(.move(edge: .top).combined(with: .opacity))
            .padding(.horizontal)
            .padding(.top, 4)
        } else if let until = waitUntil {
            // Waiting: back once connected (nothing to show), or after ten minutes if it's still down.
            Color.clear.frame(height: 0)
                .task(id: until) {
                    try? await Task.sleep(nanoseconds: UInt64(max(0, until.timeIntervalSinceNow) * 1_000_000_000))
                    waitUntil = nil
                }
                .onChange(of: session.offlineShown == nil) { _, connected in if connected { waitUntil = nil } }
        }
    }
}

extension View {
    /// Pairing again, the same everywhere: "Pair this iPhone again?", saying where the new code comes from; "Forget and pair again" forgets the assistant on this device.
    func pairAgainDialog(_ session: Session, isPresented: Binding<Bool>, action: @escaping () -> Void) -> some View {
        confirmationDialog(PairAgain.title, isPresented: isPresented, titleVisibility: .visible) {
            Button("Forget and pair again", role: .destructive, action: action)
            Button("Cancel", role: .cancel) {}
        } message: {
            Text(PairAgain.message(session.place))
        }
    }
}

enum PairAgain {
    static var title: String {
        #if os(macOS)
        "Pair this Mac again?"
        #else
        "Pair this iPhone again?"
        #endif
    }

    /// Where the new code comes from.
    static func message(_ place: AssistantPlace) -> String {
        switch place {
        case .hosted: AttestError.hostedAddDevice
        case .relayOnly: "Show a new code on its Mac (Devices → Add device), or sign in with Apple to add it from your KrewBot account."
        case .server: "On your Mac: Devices → Add device. Or run krewbot pair on the server."
        case .thisMac, .mac, .unknown: "On your Mac: Devices → Add device."
        }
    }
}

/// Before the server has said anything about itself (no server info yet, not even cached): a quiet wait instead of
/// the main screen, which would flash before the first run takes over. Offline, it says why, with Retry
/// (or Pair again; for a hosted assistant that isn't starting, the Mac's "Use KrewBot on this Mac instead").
public struct SessionLoadingView: View {
    let session: Session
    let onUnpair: (() -> Void)?
    /// The Mac, when it doesn't run its own KrewBot: its "Run KrewBot on this Mac" (Settings' mode switch).
    let onHostInstead: (() -> Void)?
    @State private var confirmPairAgain = false
    @Environment(\.museAssistants) private var assistants

    public init(session: Session, onUnpair: (() -> Void)? = nil, onHostInstead: (() -> Void)? = nil) {
        self.session = session
        self.onUnpair = onUnpair
        self.onHostInstead = onHostInstead
    }

    public var body: some View {
        VStack(spacing: 14) {
            MuseAvatar(size: 64, lively: false)
            if let e = session.offlineError {
                Text(session.describe(e)).multilineTextAlignment(.center).frame(maxWidth: 420)
                // Never a dead end (2026-11-15): an assistant that can't be reached can always be forgotten here.
                HStack(spacing: 10) {
                    AwayFromHomeButton(session: session).buttonStyle(MusePrimaryButtonStyle())
                    if !e.needsPairing { Button("Retry") { session.reconnect() }.buttonStyle(MusePrimaryButtonStyle()) }
                    if e == .assistantDeleted, let onUnpair {
                        Button("Forget it", action: onUnpair).buttonStyle(MuseSecondaryButtonStyle())
                    } else if onUnpair != nil, !session.onHostedAssistant, !session.credentials.requiresAccount, session.offersPairAgain(e), !e.isNotStarting {
                        Button("Pair again") { confirmPairAgain = true }.buttonStyle(MuseSecondaryButtonStyle())
                    }
                }
                #if os(iOS)
                if let assistants { AssistantSwitcherButton(list: assistants) }
                if KrewBotAccount.shared.signedIn { PhoneBillingButton() }
                #endif
                // Pair again can't help an assistant that isn't starting: the Mac can run its own instead (owner, 2026-12-08).
                if e.isNotStarting, let onHostInstead {
                    Button("Use KrewBot on this Mac instead", action: onHostInstead).buttonStyle(MuseQuietButtonStyle())
                }
            } else {
                ProgressView()
                Text("Connecting to \(session.credentials.name)…").foregroundStyle(.secondary)
            }
        }
        .padding()
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(MuseTheme.canvas.ignoresSafeArea())
        .pairAgainDialog(session, isPresented: $confirmPairAgain) { onUnpair?() }
        .museAppearance()
    }
}

/// The account's cards over the main screen, read again every couple of minutes while signed in: an
/// approval waiting reaches the person wherever they are, not only in Settings → Account.
struct AccountCardsBanner: View {
    var account = KrewBotAccount.shared

    var body: some View {
        VStack(spacing: 8) { AccountApprovalCards() }
            .padding(.horizontal)
            .task(id: account.signedIn) {
                while !Task.isCancelled, account.signedIn {
                    await account.refreshIfStale(maxAge: 120)
                    try? await Task.sleep(for: .seconds(120))
                }
            }
    }
}

/// Renaming and deleting a chat (its menu's Rename… and Delete…), and starting the main chat fresh, wherever the chats
/// are listed.
struct ChatDialogs: ViewModifier {
    let session: Session
    @Binding var renamingChat: Chat?
    @Binding var newTitle: String
    @Binding var deletingChat: Chat?
    @Binding var startingFresh: Bool
    /// Why Start fresh was refused (workers still running), in the server's words.
    @State private var freshError: String?

    func body(content: Content) -> some View {
        content
            .alert("Rename chat", isPresented: .init(get: { renamingChat != nil }, set: { if !$0 { renamingChat = nil } })) {
                TextField("Title", text: $newTitle)
                Button("Rename") {
                    if let chat = renamingChat, !newTitle.trimmingCharacters(in: .whitespaces).isEmpty {
                        let title = newTitle
                        Task { try? await session.rename(chat.id, to: title) }
                    }
                }
                Button("Cancel", role: .cancel) {}
            }
            .confirmationDialog("Delete “\(deletingChat?.title ?? "")”?", isPresented: .init(get: { deletingChat != nil }, set: { if !$0 { deletingChat = nil } }), titleVisibility: .visible) {
                Button("Delete chat", role: .destructive) {
                    if let chat = deletingChat { Task { try? await session.delete(chat.id) } }
                }
            } message: {
                Text("Its messages are deleted for good.")
            }
            .confirmationDialog("Start fresh?", isPresented: $startingFresh, titleVisibility: .visible) {
                Button("Start fresh") {
                    Task {
                        do { try await session.startFresh() } catch { freshError = error.localizedDescription }
                    }
                }
                Button("Cancel", role: .cancel) {}
            } message: {
                Text("The assistant won't keep this chat in mind; the messages stay.")
            }
            .alert("Couldn't start fresh", isPresented: .init(get: { freshError != nil }, set: { if !$0 { freshError = nil } })) {
                Button("OK") { freshError = nil }
            } message: { Text(freshError ?? "") }
    }
}

#if os(macOS)
/// An empty title in the title bar, only when `on` (a page's own title stays otherwise).
private struct EmptyTitle: ViewModifier {
    let on: Bool
    func body(content: Content) -> some View {
        if on { content.navigationTitle("") } else { content }
    }
}
#endif

#if os(iOS)
/// A page opened over the iPhone's tabs (Settings, Devices, a Space…).
struct PhoneSheetItem: Identifiable {
    let destination: Destination
    var id: String { String(describing: destination) }
}
#endif
