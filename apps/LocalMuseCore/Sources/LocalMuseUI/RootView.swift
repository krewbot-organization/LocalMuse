// Navigation shared by the Mac, iPad and iPhone (design §13, §16). The Mac and iPad have one flat sidebar that
// shows only what the person has: Muse's chat; Approvals and live browsers while there are any; Feed, To-do,
// Library; Spaces and Schedules once one exists; Friends (alpha); Chats; Devices and Settings at the bottom. The
// iPhone has tabs (Chat, Feed, To-do, Library); the Chat tab opens on Muse, with the list one step back and Settings
// and Devices behind its gear. Workers sit with Devices and Settings (the Mac's footer, the iPhone's gear; workers D46),
// and a running one also shows in its chat.
import LocalMuseCore
import SwiftUI

public enum Destination: Hashable {
    case chat(String)
    case feed
    case tracking
    case library
    /// The Library showing its Spaces.
    case spaces
    case search
    case schedules
    case workers
    case approvals
    case devices
    /// Other people's assistants (friends.md); with Devices, since both are invited by QR or link.
    case friends
    case settings
    case browser(String)
    case space(String)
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
    /// own server on the old data (the cloud's §7.7), from Settings → Account (UX-07).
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

    /// The chat rows' menu: the same order and icons as every other menu (destructive last).
    @ViewBuilder private func chatMenu(_ chat: Chat) -> some View {
        Button("Rename…", systemImage: "pencil") { newTitle = chat.title; renamingChat = chat }
        Button(chat.archived ? "Unarchive" : "Archive", systemImage: chat.archived ? "tray.and.arrow.up" : "archivebox") {
            Task { try? await session.archive(chat.id, !chat.archived) }
        }
        Divider()
        Button("Delete…", systemImage: "trash", role: .destructive) { deletingChat = chat }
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
    enum Tab: Hashable { case chat, feed, tracking, library }
    @State private var tab: Tab = .chat

    public var body: some View {
        Group {
            if sizeClass == .regular { chatSplit } else { tabs }
        }
            // A dozing assistant (hosted, asleep) is woken by the person; coming to the foreground reconnects
            // too (the app's scene phase). Each time it comes to the front, the assistant hears one
            // `devices.opened` (cloud D126).
            .onAppear {
                session.wake()
                session.cameToFront()
            }
            .onChange(of: scenePhase) { _, p in
                if p == .active { session.cameToFront() } else if p == .background { session.leftFront() }
            }
            .task(id: "\(String(describing: session.state))-\(String(describing: actions.pending))-\(actions.pendingAssistant ?? "")") { await runPendingAction() }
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

    private var tabs: some View {
        TabView(selection: $tab) {
            chatSplit
                .tabItem { Label("Chat", systemImage: "bubble.left.and.bubble.right") }
                .badge(session.unreadTotal)
                .tag(Tab.chat)
            NavigationStack { screen(.feed) }
                .tabItem { Label("Feed", systemImage: "newspaper") }
                .tag(Tab.feed)
            NavigationStack { screen(.tracking) }
                .tabItem { Label("To-do", systemImage: "checklist") }
                .badge(openTracking)
                .tag(Tab.tracking)
            NavigationStack { screen(.library) }
                .tabItem { Label("Library", systemImage: "books.vertical") }
                .tag(Tab.library)
        }
    }
    #else
    public var body: some View {
        chatSplit.task(id: "\(String(describing: session.state))-\(String(describing: actions.pending))-\(actions.pendingAssistant ?? "")") { await runPendingAction() }
            // A dozing assistant (hosted, asleep) is woken by the person: a window opening, the app coming forward.
            // Each time the app comes to the front, the assistant hears one `devices.opened` (cloud D126).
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
        selection = .settings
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
        guard let action = actions.pending else { return }
        // For another of the paired assistants: the app switches to it, and its RootView runs it.
        if let other = actions.pendingAssistant, !session.credentials.isAssistant(other) { return }
        switch PendingStep.next(action, mainChat: session.mainChat?.id, state: session.state, browsers: session.browsers,
                                friendsOn: session.friendsGate.on, voiceCallsOn: VoiceCalls.isOn(in: session.info)) {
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
            selection = .browser(id)
        case .camera(let main):
            actions.finish()
            openChat(main)
            #if os(iOS)
            showCamera = true
            #endif
        case .addFriend(let link, let here):
            guard session.isConnected else { return }
            actions.finish()
            selection = .friends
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
            selection = .friends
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
    private func openChat(_ id: String) {
        selection = .chat(id)
        preferredColumn = .detail
        #if os(iOS)
        tab = .chat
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
        default: true
        }
    }

    private var chatSplit: some View {
        NavigationSplitView(columnVisibility: $columns, preferredCompactColumn: $preferredColumn) {
            sidebar
        } detail: {
            NavigationStack {
                detail
                    // Pushes the content down instead of covering the navigation bar.
                    .safeAreaInset(edge: .top) {
                        VStack(spacing: 0) {
                            ConnectionBanner(session: session, onUnpair: features.onUnpair)
                            HandoffBanner(session: session)
                            BudgetBanner(session: session)
                            PausedBanner(session: session)
                            SignInStepPrompt(session: session)
                            AccountCardsBanner()
                        }
                    }
                    .environment(\.musePairAgain, features.onUnpair)
            }
            #if os(macOS)
            .toolbarBackground(.hidden, for: .windowToolbar)
            #endif
        }
        #if os(macOS)
        // Narrow windows give the chat the whole width; the sidebar toggle slides it back.
        .background {
            GeometryReader { geo in
                Color.clear.onChange(of: geo.size.width < 760, initial: true) { _, narrow in
                    withAnimation { columns = narrow ? .detailOnly : .all }
                }
            }
        }
        #endif
        .environment(\.museNavigate) { destination in
            selection = destination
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
    @ViewBuilder private var sidebar: some View {
        #if os(macOS)
        VStack(spacing: 0) {
            sidebarList
            VStack(spacing: 2) {
                Divider().padding(.bottom, 4)
                if let appUpdate { UpdateReadyRow(update: appUpdate) }
                footerRow("Devices", symbol: "iphone.and.arrow.forward", destination: .devices)
                footerRow("Settings", symbol: "gearshape", destination: .settings)
                // Beside Devices and Settings, always (workers D46, navigation N9); the count is what's running.
                footerRow("Workers", symbol: "person.2.wave.2", destination: .workers, badge: session.runningWorkers)
                // The KrewBot account, as the App Store shows the Apple Account (2026-11-27).
                Divider().padding(.vertical, 4)
                ProfileRow(session: session, account: .shared) {
                    actions.settingsPage = SettingsPage.account.rawValue
                    selection = .settings
                }
            }
            .padding(.horizontal, 10).padding(.bottom, 10)
        }
        .searchable(text: $searchQuery, isPresented: $searchPresented, placement: .sidebar, prompt: "Search")
        .background {
            Button("Search") { searchPresented = true; selection = .search }
                .keyboardShortcut("k", modifiers: .command).hidden()
        }
        .onChange(of: searchQuery) { _, q in if !q.isEmpty { selection = .search } }
        .navigationSplitViewColumnWidth(min: 220, ideal: 250)
        #else
        sidebarList
            // Return opens the results (their page has its own field); the list leaves search mode, so its gear
            // and title are back when you come back.
            .searchable(text: $searchQuery, isPresented: $searchPresented, prompt: "Search")
            .onSubmit(of: .search) { searchPresented = false; selection = .search; preferredColumn = .detail }
        #endif
    }

    private var sidebarList: some View {
        List(selection: $selection) {
            if let main = session.mainChat {
                MainChatRow(chat: main, assistantName: session.info?.assistantName)
                    .tag(Destination.chat(main.id))
                    .listRowInsets(EdgeInsets(top: 6, leading: 8, bottom: 6, trailing: 8))
            }
            if shows(.approvals) {
                Label("Approvals", systemImage: "hand.raised")
                    .badge(session.pendingApprovals.count).tag(Destination.approvals)
            }
            if showsAll {
                Label("Feed", systemImage: "sparkles.rectangle.stack").tag(Destination.feed)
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
                    Label("Workers", systemImage: "person.2.wave.2").badge(session.runningWorkers).tag(Destination.workers)
                }
            }
            #endif
        }
        #if os(iOS)
        // The Mac keeps the native translucent sidebar; the iPhone and iPad get the warm one.
        .scrollContentBackground(.hidden)
        .background(MuseTheme.sidebar)
        .toolbar {
            // Which assistant: its face; tapping it lists them all, to switch or add one.
            if let assistants, assistants.showsSwitcher {
                ToolbarItem(placement: .topBarLeading) { AssistantSwitcherButton(list: assistants) }
                    .withoutGlass()
            }
            if !showsAll {
                ToolbarItem(placement: .topBarTrailing) {
                    Menu {
                        Button("Settings", systemImage: "gearshape") { selection = .settings; preferredColumn = .detail }
                        Button("Devices", systemImage: "iphone.and.arrow.forward") { selection = .devices; preferredColumn = .detail }
                        // Workers beside Devices and Settings, never a tab (workers D46, navigation N9).
                        Button("Workers", systemImage: "person.2.wave.2") { selection = .workers; preferredColumn = .detail }
                    } label: {
                        Image(systemName: "gearshape")
                    }
                    .accessibilityLabel("Settings, devices and workers")
                }
            }
        }
        #endif
        .navigationTitle(session.info?.assistantName ?? session.credentials.name)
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
    }

    private func newChat() {
        Task {
            do { openChat(try await session.createChat().id) } catch { actionError = error.localizedDescription }
        }
    }

    #if os(macOS)
    private func footerRow(_ title: String, symbol: String, destination: Destination, badge: Int = 0) -> some View {
        Button { selection = destination } label: {
            HStack {
                Label(title, systemImage: symbol)
                Spacer(minLength: 4)
                if badge > 0 { CountBadge(count: badge) }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(.horizontal, 8).padding(.vertical, 5)
            .background(selection == destination ? MuseTheme.accent.opacity(0.14) : .clear, in: RoundedRectangle(cornerRadius: 7))
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
    }
    #endif

    @ViewBuilder private var detail: some View {
        if let selection { screen(selection) } else {
            ContentUnavailableView("KrewBot", systemImage: "sparkles", description: Text("Connecting…"))
        }
    }

    @ViewBuilder private func screen(_ d: Destination) -> some View {
        switch d {
        case .chat(let asked):
            // A worker's chat (its approval's alert, Approvals' Open chat) opens the chat that started it, where its
            // cards show (D17).
            let id = session.workers.first { $0.id == asked }?.chatId ?? session.approvals.first { $0.chatId == asked }?.parentChatId ?? asked
            if let chat = session.chats.first(where: { $0.id == id }) {
                ChatView(session: session, chat: chat).id(id)
            } else {
                ContentUnavailableView("Chat not found", systemImage: "bubble.left.and.exclamationmark.bubble.right")
            }
        case .feed:
            FeedView(session: session, openChat: openChat)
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
        case .workers:
            WorkersView(session: session, openChat: openChat)
        case .approvals:
            ApprovalsView(session: session, openChat: openChat)
        case .devices:
            DevicesView(session: session, canAddDevices: features.canAddDevices, onUnpair: features.onUnpair)
        case .friends:
            // Turned off while open (from another device): its page goes with it.
            if session.friendsGate.showsFriendsRow { FriendsView(session: session) } else { FriendsOffView(openSettings: openAlphaSettings) }
        case .settings:
            SettingsView(session: session, modeSwitch: features.modeSwitch)
        case .browser(let id):
            BrowserView(session: session, browserId: id)
        case .space(let name):
            SpaceView(session: session, name: name).id(name)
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

/// The Mac that ran the server couldn't join it on its new machine after a move (B8): why, with Retry.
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

/// A hosted assistant past 80% of its month's hours (cloud D82): "You've used 80 of 100 hours this month, resets on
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

/// D197: the owner's devices of a hosted assistant whose subscription ended: it's paused, its data kept; resubscribing
/// brings it back. (A guest is told by the connection's own refusal: "This assistant is paused".)
struct PausedBanner: View {
    let session: Session
    var account: KrewBotAccount = .shared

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
                    #if os(iOS)
                    Text("Your assistant is paused. Its data is kept: resubscribe to pick up where you left off.")
                        .font(.callout).fixedSize(horizontal: false, vertical: true)
                    #else
                    Text("Your assistant is paused. Its data is kept: resubscribe in KrewBot on your iPhone to pick up where you left off.")
                        .font(.callout).fixedSize(horizontal: false, vertical: true)
                    #endif
                }
                Spacer()
                #if os(iOS)
                Button("Resubscribe") { CloudSetupFlow.shared.open() }
                    .buttonStyle(MusePrimaryButtonStyle())
                    .accessibilityIdentifier("paused.resubscribe")
                #endif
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
/// Not while the Mac running the assistant is asleep (each chat's text box says so). Two clear ways on (Q2 of 2026-11-15): Just wait (it keeps reconnecting; the banner comes back if it's still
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
                    // D91: the assistant is gone: nothing to pair again with, only to forget.
                    if error == .assistantDeleted, let onUnpair {
                        Button("Forget it", action: onUnpair).buttonStyle(MuseSecondaryButtonStyle()).accessibilityIdentifier("deleted.forget")
                    } else if onUnpair != nil, !session.relayTryLater {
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
    /// Pairing again, the same everywhere (A8): "Pair this iPhone again?", saying where the new code comes from; "Forget and pair again" forgets the assistant on this device.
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
/// the main screen, which would flash before the first run takes over (UX 17). Offline, it says why, with Retry
/// (or Pair again).
public struct SessionLoadingView: View {
    let session: Session
    let onUnpair: (() -> Void)?
    @State private var confirmPairAgain = false

    public init(session: Session, onUnpair: (() -> Void)? = nil) {
        self.session = session
        self.onUnpair = onUnpair
    }

    public var body: some View {
        VStack(spacing: 14) {
            MuseAvatar(size: 64, lively: false)
            if case .offline(let e) = session.state {
                Text(session.describe(e)).multilineTextAlignment(.center).frame(maxWidth: 420)
                // Never a dead end (Q2 of 2026-11-15): an assistant that can't be reached can always be forgotten here.
                HStack(spacing: 10) {
                    AwayFromHomeButton(session: session).buttonStyle(MusePrimaryButtonStyle())
                    if !e.needsPairing { Button("Retry") { session.reconnect() }.buttonStyle(MusePrimaryButtonStyle()) }
                    if e == .assistantDeleted, let onUnpair {
                        Button("Forget it", action: onUnpair).buttonStyle(MuseSecondaryButtonStyle())
                    } else if onUnpair != nil, !session.relayTryLater {
                        Button("Pair again") { confirmPairAgain = true }.buttonStyle(MuseSecondaryButtonStyle())
                    }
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

/// The account's cards over the main screen (D162, D172), read again every couple of minutes while signed in: an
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
