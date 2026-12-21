// The Mac app (design §13): a menu bar app that keeps running. Host mode runs the server; Connect mode is
// a client of a server elsewhere (decisions of 2026-11-08). Closing the window leaves it running; quitting
// warns first.
import AppKit
import LocalMuseCore
import LocalMuseUI
import Security
import SwiftUI

@MainActor
@Observable
final class AppModel {
    let server = ServerController()
    let keepAwake = KeepAwake()
    let macTools = MacToolsHost()
    let dialer = makeTailnetDialer()
    /// Every assistant this Mac reaches: its own (Host mode) first, then the ones it's paired with elsewhere, on
    /// another machine or in the cloud. All stay connected, each with this Mac's tools; the rail switches between them.
    @ObservationIgnored private(set) var assistants: AssistantList!
    /// nil until the first launch's choice. Host: this Mac runs its own assistant too. Connect: it doesn't.
    private(set) var mode = AppMode.saved
    /// A `krewbot://pair` link the app was opened with (the Connect screen or the Add sheet pairs with it).
    var pairingLink = ""
    /// Connect mode's first run chose "Pair with a code instead".
    var pairingByCode = false
    /// The Add sheet over the app (the rail's +, or a link said yes to).
    var adding = false
    /// A clicked pairing link while no assistant is here, waiting for the person to say yes (anything can open a link).
    var openedLink: (text: String, link: PairingLink)?
    /// A clicked or pasted pairing link with assistants here, waiting for the person to say to add it: the
    /// others stay, and so does this Mac's own (decided 2026-11-24, instead of switching modes).
    var addingLink: (text: String, link: PairingLink)?
    /// A clicked pairing link that doesn't parse: why, until the person dismisses it.
    var linkError: String?
    private var started = false
    /// Opens the main window (set once SwiftUI can, from the window's first appearance).
    var openMain: (() -> Void)?
    @ObservationIgnored lazy var quickAsk = QuickAskController(session: { [weak self] in self?.session }) { [weak self] chatId in
        if let chatId { AppActions.shared.pending = .openChat(chatId) }
        self?.openMain?()
        NSApp.activate(ignoringOtherApps: true)
    }
    /// The assistant in front.
    var session: Session? { assistants?.active }
    /// This Mac's own assistant, when it runs one.
    var hostSession: Session? { assistants?.sessions.first { $0.thisDeviceIsHost } }
    /// Each assistant's approvals already notified, by server id.
    private var knownPending: [String: Set<Int>] = [:]

    init() {
        let test = UITestServer.credentials() != nil
        assistants = AssistantList(keepsAllConnected: true, defaults: test ? nil : .standard) { [unowned self] creds in
            self.makeSession(creds, test: test)
        }
        assistants.onAdd = { [weak self] in self?.add() }
        assistants.onForget = { [weak self] s in self?.forgot(s) }
    }

    func start() {
        guard !started else { return }
        started = true
        if let test = UITestServer.credentials() {
            // A UI test: connect to its seeded server; no server of our own, login item or keep-awake.
            assistants.add(test)
            for extra in UITestServer.extraCredentials() { assistants.add(extra, activate: false) }
            return
        }
        // Nothing is asked at launch (design §13): notifications when the first one goes out, Start at login
        // after the user's 15th message. The notification delegate is installed at launch (AppDelegate); a tap
        // brings the main window forward, which may be closed while the app runs in the menu bar.
        NotificationRouter.shared.onOpen = { [weak self] in
            self?.openMain?()
            NSApp.activate(ignoringOtherApps: true)
        }
        keepAwake.start()
        quickAsk.install()
        watchAppLock()
        observeServer()
        // The assistants this Mac is paired with, whichever the mode; the built-in Tailscale only for one on a
        // tailnet (decisions of 2026-11-12: the relay reaches the rest from anywhere).
        let saved = CredentialStore.loadAll()
        if saved.contains(where: \.reachesTailnet) { dialer.start() }
        assistants.restore(saved)
        watchAccount()
        // A first launch runs the assistant on this Mac (decisions of 2026-11-14): the Host / Connect choice
        // isn't shown for now. Connect mode stays reachable from Settings and from a pairing link.
        if let mode { begin(mode) } else { choose(.host) }
    }

    /// The app lock's time on the Mac runs also with no window open (Quick Ask still opens): from the window closing
    /// (the window's own onDisappear), or another app coming in front while no window shows, until KrewBot is in
    /// front again. With the window showing, its scene phase times it, as before.
    private func watchAppLock() {
        let center = NotificationCenter.default
        center.addObserver(forName: NSApplication.didResignActiveNotification, object: nil, queue: .main) { [weak self] _ in
            Task { @MainActor in
                // The main window (not Quick Ask's panel or the menu bar's), on screen.
                let windowShows = NSApp.windows.contains { $0.isVisible && !$0.isMiniaturized && $0.canBecomeMain && !($0 is NSPanel) }
                if !windowShows { self?.session?.appLockLeft() }
            }
        }
        center.addObserver(forName: NSApplication.didBecomeActiveNotification, object: nil, queue: .main) { [weak self] _ in
            Task { @MainActor in self?.session?.appLockReturned() }
        }
    }

    /// The KrewBot account, as on the iPhone: joins put assistants in the rail, leaving
    /// the account forgets the ones reached through it; this Mac's own assistant is never joined.
    private func watchAccount() {
        let join = AccountJoin.shared, account = KrewBotAccount.shared
        join.have = { [unowned self] in assistants.sessions.map(\.credentials) }
        // Signed in already: the account's assistants not here join, or wait in the switcher as "Add your assistant"
        // (they were joined only right after a sign-in, so one missed then never showed, 2026-12-05).
        if account.signedIn { Task { await join.joinAll() } }
        join.onJoined = { [weak self] creds in
            try? CredentialStore.save(creds)
            self?.assistants.add(creds, activate: false)
        }
        join.onOpen = { [weak self] aid in
            guard let self, let s = assistants.session(for: aid), hostSession == nil else { return }
            assistants.activate(s.credentials.serverId)
        }
        account.onLeft = { [weak self] aids in
            guard let self else { return }
            join.reset()
            // A guest's hosted assistants go too (the assistant unpairs this device when it reads the sign-out).
            for s in assistants.sessions where !s.thisDeviceIsHost && (s.credentials.relay.map({ aids.contains($0.aid) }) == true || s.isGuestHere) {
                assistants.forget(s.credentials.serverId)
            }
        }
        account.watchRevocation()
        Task {
            await account.checkCredentialState() // Apple's Stop Using
            await account.refreshIfStale(maxAge: 0)
            await join.joinAll()
        }
    }

    /// The first run's "Get a private server" (after a relaunch, the page offers the one bought: Set it up): this Mac uses the hosted assistant
    /// `aid` instead of its own unfinished one, as after a move: Connect mode (its server stopped, nothing deleted;
    /// Run KrewBot on this Mac stays in Settings), the hosted assistant joined from the account and in front, where its
    /// own first run comes next. False when it couldn't be joined (the page says why and offers it again).
    func useHosted(_ aid: String) async -> Bool {
        #if DEBUG
        if let hosted = UITestServer.hostedStandIn() {
            // UI tests: the test server, reached as a device (not the host), stands in for the hosted assistant;
            // the mode isn't saved (it would outlive the test).
            if let host = hostSession { assistants.drop(host.credentials.serverId) }
            mode = .connect
            assistants.add(hosted)
            return true
        }
        #endif
        // Approved (as the first device of a new account is, or after the ask before Checkout): on its key and chain,
        // no Apple sheet. Whatever an earlier try left (gone: not on the relay yet) is tried afresh.
        if assistants.session(for: aid) == nil { try? await AccountJoin.shared.setUp(aid) }
        guard let s = assistants.session(for: aid) else { return false }
        assistants.activate(s.credentials.serverId)
        choose(.connect)
        return true
    }

    /// This Mac's own assistant's aid, once its server says (relay.status): the account never joins it.
    func learnOwnAid(_ s: Session) {
        guard s.thisDeviceIsHost, AccountJoin.shared.ownAid == nil else { return }
        Task { AccountJoin.shared.ownAid = try? await s.relayStatus().aid }
    }

    /// The first launch's choice, or the switch in Settings. Switching stops or starts this Mac's own assistant
    /// and leaves its data where it is; the assistants this Mac is paired with stay.
    func choose(_ newMode: AppMode) {
        guard newMode != mode || (newMode == .host && hostSession == nil) else { return }
        AppMode.saved = newMode
        mode = newMode
        Task {
            if newMode == .connect {
                if let host = hostSession { assistants.drop(host.credentials.serverId) }
                await server.stop()
            }
            begin(newMode)
        }
    }

    private func begin(_ mode: AppMode) {
        keepAwake.hosting = mode == .host
        switch mode {
        case .host:
            server.start()
            addHost(server.credentials)
        case .connect:
            // Moved to the cloud: the local copy this Mac kept goes once its 7 days are over.
            Task { await ServerController.eraseExpiredLocalCopy() }
        }
    }

    /// The rail's +: the Add sheet.
    func add() {
        pairingLink = ""
        adding = true
    }

    /// Paired with another assistant: it's kept, and comes to the front.
    func paired(_ creds: ServerCredentials) {
        try? CredentialStore.save(creds)
        if creds.reachesTailnet { dialer.start() }
        else if !(assistants.sessions.contains { $0.credentials.reachesTailnet }) { dialer.stop() } // started for a link that wasn't the one used
        pairingLink = ""
        adding = false
        assistants.add(creds)
    }

    /// A pairing link, clicked: asks first, naming who and where (any web page can open a
    /// link, and a paired assistant gets this Mac's tools). With assistants here: add this one beside them?
    /// Otherwise: pair?
    func offer(_ text: String) {
        do {
            let link = try PairingLink(link: text)
            if assistants.isEmpty { openedLink = (text, link) } else { addingLink = (text, link) }
        } catch { linkError = error.localizedDescription }
    }

    /// Forget the assistant in front (this Mac was removed from it, or the person said so). Not this Mac's own.
    func unpair() {
        guard let session, !session.thisDeviceIsHost else { return }
        assistants.forget(session.credentials.serverId)
    }

    /// After AssistantList forgot it: its Keychain item.
    private func forgot(_ s: Session) {
        s.forgetOfflinePasscode()
        CredentialStore.delete(serverId: s.credentials.serverId)
        knownPending[s.credentials.serverId] = nil
        if !(assistants.sessions.contains { $0.credentials.reachesTailnet }) { dialer.stop() }
    }

    /// After Erase everything (design §17). An assistant elsewhere: it's gone, so this Mac forgets it. This Mac's
    /// own: the server is wiping its data and exits; ServerController starts it again empty and the new host token
    /// brings the first run. This app forgets its own state for it meanwhile; with no other assistant, everything it
    /// kept (Keychain items, preferences, cache). Host mode itself is kept, so the restarted server is the one this Mac uses.
    func erased(_ s: Session) {
        guard s.thisDeviceIsHost else { return assistants.forget(s.credentials.serverId) }
        s.forgetOfflinePasscode()
        assistants.drop(s.credentials.serverId)
        s.forgetLocalData()
        knownPending[s.credentials.serverId] = nil
        // A server this app didn't start restarts empty with no exit this app sees, and its session is gone.
        server.erasedWithoutOwnProcess()
        guard assistants.isEmpty else { return }
        // Only the app's own items: the server keeps its relay key (and erases its other secrets) in the same service.
        ClientUsage.shared.resetDevice()
        CredentialStore.deleteAll()
        if let id = Bundle.main.bundleIdentifier { UserDefaults.standard.removePersistentDomain(forName: id) }
        AppMode.saved = .host
        let cache = FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask)[0].appendingPathComponent("KrewBot")
        try? FileManager.default.removeItem(at: cache)
        knownPending = [:]
    }

    /// Host mode: (re)connect to this Mac's own assistant whenever the local server's credentials change.
    private func observeServer() {
        withObservationTracking {
            _ = server.credentials
        } onChange: {
            Task { @MainActor in
                if self.mode == .host { self.addHost(self.server.credentials) }
                self.observeServer()
            }
        }
    }

    /// This Mac's own assistant, at the top of the rail; in front only when nothing else is.
    private func addHost(_ creds: ServerCredentials?) {
        guard let creds else { return }
        // A new host token (Erase everything restarted the server empty) is a new assistant on this Mac.
        if let old = hostSession, old.credentials.serverId != creds.serverId { assistants.drop(old.credentials.serverId) }
        assistants.add(creds, activate: assistants.isEmpty, first: true)
    }

    /// A session for one assistant, with this Mac's tools; its notifications name it once there are several.
    private func makeSession(_ creds: ServerCredentials, test: Bool) -> Session {
        let cache = test ? UITestServer.cacheDirectory
            : FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask)[0].appendingPathComponent("KrewBot")
        let s = Session(credentials: creds, cacheDirectory: cache, draftStore: test ? nil : .standard)
        guard !test else {
            // A UI test gets this Mac's tools only if it asks: they're the real ones.
            if ProcessInfo.processInfo.environment["KREWBOT_UI_TEST_MAC_TOOLS"] == "1" { s.macHost = macTools }
            return s
        }
        s.onReminder = { [weak self, weak s] a, reason in
            guard let self, let s else { return }
            LocalNotifications.approval(a, reminder: reason, from: self.assistants.source(for: s))
        }
        s.onAlert = { [weak self, weak s] alert in
            guard let self, let s else { return }
            LocalNotifications.alert(alert, from: self.assistants.source(for: s))
        }
        s.macHost = macTools
        // After a move to a server (design §17): this Mac connects there; its own copy stays on disk.
        s.onHandoff = { [weak self] creds in
            guard let self else { return }
            try? CredentialStore.save(creds)
            self.assistants.add(creds)
            self.choose(.connect)
        }
        s.onErased = { [weak self, weak s] in
            guard let self, let s else { return }
            self.erased(s)
        }
        watchApprovals(s)
        watchPower(s)
        if s.thisDeviceIsHost { watchHostConnection(s) }
        return s
    }

    /// This Mac's own assistant going offline: the server may be gone without an exit this app sees (ServerController);
    /// connected again: it answers.
    private func watchHostConnection(_ session: Session) {
        withObservationTracking {
            _ = session.state
        } onChange: { [weak self, weak session] in
            Task { @MainActor in
                guard let self, let session, self.assistants.sessions.contains(where: { $0 === session }) else { return }
                if case .offline = session.state { self.server.connectionDropped(hostMode: self.mode == .host) }
                // Connected, and still this Mac's own assistant: its server answers again (hangs count afresh).
                if session.state == .connected, self.hostSession === session { self.server.connectionSucceeded() }
                self.watchHostConnection(session)
            }
        }
    }

    /// The assistant whose settings.json `power` drives this Mac's keep-awake: its own, else the one in front.
    private var powerSession: Session? { hostSession ?? session }

    /// settings.json `power` drives the keep-awake assertions; the old menu bar preference moves there once.
    private func watchPower(_ session: Session) {
        withObservationTracking {
            _ = session.info?.power
            _ = session.migration
        } onChange: { [weak self, weak session] in
            Task { @MainActor in
                guard let self, let session, self.assistants.sessions.contains(where: { $0 === session }) else { return }
                if self.powerSession === session { self.applyPower(session) }
                self.watchPower(session)
            }
        }
    }

    private func applyPower(_ session: Session) {
        keepAwake.migration = session.migration
        guard let power = session.info?.power else { return }
        keepAwake.power = power
        if mode == .host, session.thisDeviceIsHost, let old = KeepAwake.oldSetting {
            KeepAwake.oldSetting = nil
            if old && !power.keepAwake {
                Task { do { try await session.setPower(keepAwake: true) } catch { KeepAwake.oldSetting = true } }
            }
        }
    }

    /// Notify once per new pending approval, on any assistant.
    private func watchApprovals(_ session: Session) {
        withObservationTracking {
            _ = session.pendingApprovals
        } onChange: { [weak self, weak session] in
            Task { @MainActor in
                guard let self, let session, self.assistants.sessions.contains(where: { $0 === session }) else { return }
                let id = session.credentials.serverId
                let pending = session.pendingApprovals
                let known = self.knownPending[id] ?? []
                for a in pending where !known.contains(a.id) {
                    LocalNotifications.approval(a, from: self.assistants.source(for: session))
                }
                self.knownPending[id] = Set(pending.map(\.id))
                self.watchApprovals(session)
            }
        }
    }

    func quit() async {
        assistants.stopAll()
        dialer.stop()
        await server.stop()
    }

    var modeSwitch: ModeSwitch? {
        switch mode {
        case .host:
            return ModeSwitch(summary: "KrewBot runs on this Mac.", button: "Stop running KrewBot on this Mac…",
                              confirm: "This Mac's KrewBot stops and its data stays here untouched; the assistants it's paired with elsewhere stay. You can switch back any time.") { [weak self] in self?.choose(.connect) }
        case .connect:
            return ModeSwitch(summary: "This Mac connects to assistants on other machines or in the cloud.",
                              button: "Run KrewBot on this Mac too…",
                              confirm: "This Mac starts its own KrewBot (with whatever it had before), beside the assistants it's paired with.",
                              action: { [weak self] in self?.choose(.host) },
                              // Moved to the cloud: this Mac's own server on the old data is the read-only local copy.
                              openLocalCopy: LocalCopy.kept() ? { [weak self] in self?.choose(.host) } : nil)
        case nil:
            return nil
        }
    }
}

final class AppDelegate: NSObject, NSApplicationDelegate {
    var model: AppModel?

    /// Before launching finishes: a notification tap that launched the app is delivered only to a delegate
    /// already set (it opens its chat once the session knows it, AppActions).
    func applicationWillFinishLaunching(_ notification: Notification) {
        if UITestServer.credentials() == nil { NotificationRouter.shared.install() }
    }

    func applicationDidFinishLaunching(_ notification: Notification) {
        // UI tests never look for updates.
        if UITestServer.credentials() == nil { Updates.shared.start() }
    }

    func applicationShouldTerminate(_ sender: NSApplication) -> NSApplication.TerminateReply {
        if UITestServer.credentials() != nil { return .terminateNow }
        // Installing an update: the server still stops (the new app starts the new one), without asking.
        if Updates.shared.installing { return finishQuitting(sender) }
        let alert = NSAlert()
        alert.messageText = "Quit KrewBot?"
        alert.informativeText = model?.mode == .connect
            ? "Your assistant keeps running on the server, but this Mac's tools (Calendar, Reminders, Messages…) are offline until you open KrewBot again."
            : "Your assistant stops: scheduled work won't run and your iPhone can't reach it until you open KrewBot again."
        alert.addButton(withTitle: "Quit")
        alert.addButton(withTitle: "Cancel")
        guard alert.runModal() == .alertFirstButtonReturn else { return .terminateCancel }
        return finishQuitting(sender)
    }

    private func finishQuitting(_ sender: NSApplication) -> NSApplication.TerminateReply {
        Task { @MainActor in
            await self.model?.quit()
            sender.reply(toApplicationShouldTerminate: true)
        }
        return .terminateLater
    }

    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool { false }
}

@main
struct LocalMuseMacApp: App {
    @NSApplicationDelegateAdaptor(AppDelegate.self) private var delegate
    @State private var model = AppModel()
    @Environment(\.openWindow) private var openWindow

    var body: some Scene {
        Window("KrewBot", id: "main") {
            HStack(spacing: 0) {
                // The rail of assistants (AssistantSwitcher): once there's a choice to make, until the assistant's
                // own screens show (their navigation rail has the faces at its top).
                if model.assistants.showsSwitcher, UITestServer.credentials() == nil,
                   !(model.session.map { $0.info != nil && $0.info?.setupDone != false } ?? false) {
                    AssistantRail(list: model.assistants)
                        // Up to the window's top edge, under the traffic lights, like a team chat app's rail.
                        .ignoresSafeArea(.container, edges: .top)
                }
                Group {
                    if let session = model.session, session.info == nil {
                        SessionLoadingView(session: session, onUnpair: session.thisDeviceIsHost ? nil : { model.unpair() },
                                           onHostInstead: model.mode == .connect ? { model.choose(.host) } : nil)
                    } else if let session = model.session, session.info?.setupDone == false {
                        // This Mac's own first run offers a private server instead (bought on its page, in a sheet):
                        // the hosted assistant's own first run doesn't.
                        FirstRunView(session: session)
                            .environment(\.museUseHosted, session.thisDeviceIsHost ? { await model.useHosted($0) } : nil)
                    } else if let session = model.session {
                        RootView(session: session, features: features(session))
                            .environment(\.appUpdate, Updates.shared.state)
                            .task(id: session.state == .connected) { if let host = model.hostSession { model.learnOwnAid(host) } }
                    } else if model.mode == .connect, PublishedBuild.isPublished, !model.pairingByCode, model.pairingLink.isEmpty {
                        // Connect mode's first run: Sign in with Apple, or a pairing code.
                        AccountWelcome(onPair: { model.pairingByCode = true })
                    } else if model.mode == .connect {
                        ConnectView(dialer: model.dialer, link: $model.pairingLink, onPaired: { model.paired($0) },
                                    onHostInstead: { model.choose(.host) })
                    } else {
                        StartingView(status: model.server.status, onRetry: { model.server.retry() },
                                     onConnectInstead: { model.choose(.connect) })
                    }
                }
                // Other assistants in front: this Mac's own, stopped (not in the rail, or not connected), says why here.
                .safeAreaInset(edge: .top, spacing: 0) {
                    if model.mode == .host, model.session != nil, model.hostSession?.isConnected != true,
                       case .stopped(let reason) = model.server.status {
                        ServerStoppedBanner(reason: reason) { model.server.retry() }
                    }
                }
                // Switching assistants starts each screen afresh (its selection, its sheets).
                .id(model.session?.credentials.serverId)
                .frame(maxWidth: .infinity, maxHeight: .infinity)
            }
            .clientUsage(model.session)
            .environment(\.museAssistants, model.assistants)
            // Adding another assistant: the others (and this Mac's own) stay.
            .sheet(isPresented: $model.adding) {
                ConnectView(dialer: model.dialer, link: $model.pairingLink, onPaired: { model.paired($0) },
                            onCancel: { model.adding = false; model.pairingLink = "" })
            }
            // The launch animation, once each time the app starts.
            .launchSplash()
            // The window closed: the app lock's time starts (Quick Ask locks again after it).
            .onDisappear { model.session?.appLockLeft() }
            .onOpenURL { url in
                // A friend invite (friends.md): the main screen asks, then adds the friend, once connected.
                if url.scheme == "krewbot", url.host == "friend-ask" {
                    AppActions.shared.pending = .askFriend(url.absoluteString)
                    return
                }
                if url.scheme == "krewbot", url.host == "friend" {
                    AppActions.shared.pending = .addFriend(url.absoluteString)
                    return
                }
                // It never pairs by itself: offer asks first.
                guard url.scheme == "krewbot", url.host == "pair" else { return }
                model.offer(url.absoluteString)
            }
            .alert("Add this assistant?", isPresented: Binding(
                get: { model.addingLink != nil }, set: { if !$0 { model.addingLink = nil } })) {
                Button("Add") {
                    guard let opened = model.addingLink else { return }
                    model.addingLink = nil
                    model.pairingLink = opened.text
                    model.adding = true
                }
                Button("Cancel", role: .cancel) { model.addingLink = nil }
            } message: {
                Text((["Your other assistants stay: switch between them from the left of the window (⌘1, ⌘2…)."] +
                    (model.addingLink?.link.confirmation.details ?? []) +
                    ["Only pair with an assistant you set up or someone shared with you: it can use this Mac's tools."])
                    .joined(separator: "\n"))
            }
            .alert(model.openedLink?.link.confirmation.title ?? "", isPresented: Binding(
                get: { model.openedLink != nil }, set: { if !$0 { model.openedLink = nil } })) {
                Button("Pair") {
                    guard let opened = model.openedLink else { return }
                    model.openedLink = nil
                    model.pairingLink = opened.text
                    // Connect mode's screen pairs with it; running its own (still starting), the Add sheet does.
                    if model.mode == .host { model.adding = true }
                }
                Button("Cancel", role: .cancel) { model.openedLink = nil }
            } message: {
                Text(((model.openedLink?.link.confirmation.details ?? []) +
                    ["Only pair with an assistant you set up or someone shared with you: it can use this Mac's tools."])
                    .joined(separator: "\n"))
            }
            .alert(model.linkError ?? "", isPresented: Binding(
                get: { model.linkError != nil }, set: { if !$0 { model.linkError = nil } })) {
                Button("OK") {}
            }
            #if DEBUG
            .background(UITestWindow().frame(width: 0, height: 0))
            #endif
            .museAppearance()
            .frame(minWidth: 720, minHeight: 480)
            .task {
                delegate.model = model
                model.openMain = { [openWindow] in openWindow(id: "main") }
                model.start()
            }
        }
        .defaultSize(width: 1000, height: 700)
        // The compact title bar (Muse's): the window's buttons small and close together, as without a toolbar.
        .windowToolbarStyle(.unifiedCompact)
        .commands {
            CommandGroup(after: .appInfo) { CheckForUpdatesButton() }
        }

        MenuBarExtra {
            MenuBarContent(model: model)
        } label: {
            Image(nsImage: MenuBarFace.image(dot: menuBarNeedsYou))
                .accessibilityLabel(menuBarNeedsYou ? "KrewBot needs you" : "KrewBot")
        }
    }

    private func features(_ session: Session) -> PlatformFeatures {
        guard session.thisDeviceIsHost else {
            // The files are on the server: no Show in Finder.
            return PlatformFeatures(canAddDevices: true, onUnpair: { model.unpair() }, modeSwitch: model.modeSwitch)
        }
        return PlatformFeatures(canAddDevices: true, revealLibraryItem: { item in
            // Workspace files live in ~/KrewBot/workspace on this Mac (the server's user folder).
            guard let path = item.path else { return }
            let url = FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent("KrewBot/workspace").appendingPathComponent(path)
            NSWorkspace.shared.activateFileViewerSelecting([url])
        }, modeSwitch: model.modeSwitch)
    }

    /// The dot on the menu bar face: an approval is waiting, or the server has stopped.
    private var menuBarNeedsYou: Bool {
        if model.assistants.sessions.contains(where: { !$0.pendingApprovals.isEmpty }) { return true }
        if model.mode == .host, case .stopped = model.server.status { return true }
        return false
    }
}

/// The menu bar icon (decisions of 2026-11-22): the app icon's face, the rounded square with its two eyes
/// cut out, as a template image so macOS tints it for the menu bar. A dot in the top-right corner when
/// something needs you.
@MainActor
enum MenuBarFace {
    private static let cache = [false, true].map(draw)

    static func image(dot: Bool) -> NSImage { cache[dot ? 1 : 0] }

    private static func draw(dot: Bool) -> NSImage {
        let size: CGFloat = 18
        let image = NSImage(size: NSSize(width: size, height: size), flipped: false) { rect in
            let box = rect.insetBy(dx: 1.5, dy: 1.5)
            let face = NSBezierPath(roundedRect: box, xRadius: box.width * 0.28, yRadius: box.width * 0.28)
            let eyeW = box.width * 0.17, eyeH = box.height * 0.38, gap = box.width * 0.19
            for x in [box.midX - gap - eyeW / 2, box.midX + gap - eyeW / 2] {
                let eye = NSRect(x: x, y: box.midY - eyeH / 2 + box.height * 0.03, width: eyeW, height: eyeH)
                face.append(NSBezierPath(roundedRect: eye, xRadius: eyeW / 2, yRadius: eyeW / 2).reversed)
            }
            NSColor.black.setFill()
            face.fill()
            if dot {
                // A clear ring around the dot, so it reads apart from the face.
                let d: CGFloat = 7
                let spot = NSRect(x: rect.maxX - d, y: rect.maxY - d, width: d, height: d)
                NSGraphicsContext.current?.compositingOperation = .clear
                NSBezierPath(ovalIn: spot.insetBy(dx: -1.5, dy: -1.5)).fill()
                NSGraphicsContext.current?.compositingOperation = .sourceOver
                NSBezierPath(ovalIn: spot).fill()
            }
            return true
        }
        image.isTemplate = true
        return image
    }
}

struct StartingView: View {
    let status: ServerController.Status
    var onRetry: () -> Void = {}
    var onConnectInstead: () -> Void = {}
    var body: some View {
        VStack(spacing: 12) {
            switch status {
            case .starting:
                ProgressView()
                Text("Starting KrewBot…")
            case .running:
                // Running, but no assistant came of it (Erase on a server this app didn't start): Retry starts it afresh.
                ProgressView()
                Text("Starting KrewBot…")
                Button("Retry", action: onRetry).buttonStyle(MuseQuietButtonStyle())
            case .stopped(let reason):
                Image(systemName: "exclamationmark.triangle").font(.largeTitle)
                Text(reason).multilineTextAlignment(.center).frame(maxWidth: 420)
                Button("Retry", action: onRetry).buttonStyle(MusePrimaryButtonStyle())
                // As the Connect screen's "Run KrewBot on this Mac instead".
                Button("Connect to an assistant elsewhere instead", action: onConnectInstead).buttonStyle(MuseQuietButtonStyle())
            }
        }
        .padding()
        .frame(maxWidth: .infinity, maxHeight: .infinity)
    }
}

/// This Mac's own assistant stopped while another is in front: why, with Retry (as HandoffBanner).
struct ServerStoppedBanner: View {
    let reason: String
    let onRetry: () -> Void

    var body: some View {
        HStack(spacing: 10) {
            Image(systemName: "exclamationmark.triangle.fill").foregroundStyle(MuseTheme.danger)
            Text(reason).font(.callout).fixedSize(horizontal: false, vertical: true)
            Spacer()
            Button("Retry", action: onRetry).buttonStyle(MuseSecondaryButtonStyle())
        }
        .padding(.horizontal, 14).padding(.vertical, 8)
        .background(.regularMaterial, in: RoundedRectangle(cornerRadius: MuseTheme.radius, style: .continuous))
        .overlay(RoundedRectangle(cornerRadius: MuseTheme.radius, style: .continuous).strokeBorder(MuseTheme.line))
        .frame(maxWidth: MuseTheme.column)
        .padding(.horizontal)
        .padding(.top, 4)
    }
}

/// Menu bar status (design §13): running, phone connected, approvals waiting.
struct MenuBarContent: View {
    let model: AppModel
    @Environment(\.openWindow) private var openWindow
    @State private var loginItem = LoginItem.enabled
    @State private var shortcut = QuickAskShortcut.current

    var body: some View {
        if model.mode == .host {
            switch model.server.status {
            case .running: Text("KrewBot is running on this Mac")
            case .starting: Text("Starting…")
            case .stopped(let reason):
                Text(reason)
                Button("Retry") { model.server.retry() }
            }
        } else if model.mode == nil {
            Text("Not set up yet")
        } else if model.assistants.isEmpty {
            Text("Not connected to a server")
        }
        if case .needsLogin(let url?) = model.dialer.state {
            Button("Sign in to Tailscale…") { NSWorkspace.shared.open(url) }
        }
        // Each assistant elsewhere, in the rail's order; choosing one brings it to the front.
        let others = model.assistants.sessions.filter { !$0.thisDeviceIsHost }
        if !others.isEmpty {
            Divider()
            ForEach(others, id: \.credentials.serverId) { session in
                Button(status(session)) { show(session) }
            }
        }
        ForEach(model.assistants.sessions, id: \.credentials.serverId) { session in
            if session.phoneConnected, session.thisDeviceIsHost { Text("iPhone connected") }
            if let handoff = session.handoffError {
                Text(handoff)
                Button("Retry moving this Mac") { session.retryHandoff() }
            }
            let pending = session.pendingApprovals
            if !pending.isEmpty {
                Divider()
                Text(model.assistants.sessions.count > 1
                     ? "\(pending.count) waiting for approval on \(name(session))" : "\(pending.count) waiting for approval")
                ForEach(pending.prefix(5)) { a in
                    Button(a.action.count > 60 ? "\(a.action.prefix(60))…" : a.action) {
                        AppActions.shared.pending = .openChat(a.chatId)
                        AppActions.shared.pendingAssistant = session.credentials.serverId
                        open()
                    }
                }
            }
        }
        Divider()
        Button("Open KrewBot") { open() }.keyboardShortcut("o")
        Button("Quick Ask (\(shortcut.title))") { model.quickAsk.show() }
        Picker("Quick Ask shortcut", selection: $shortcut) {
            ForEach(QuickAskShortcut.allCases) { Text($0.title).tag($0) }
        }
        .onChange(of: shortcut) { _, s in model.quickAsk.setShortcut(s) }
        if model.quickAsk.shortcutTaken { Text("\(shortcut.title) is used by another app: pick another") }
        // Only where the assistant runs on this Mac.
        // settings.json `power.keepAwake`, the same as Settings → Privacy & Security.
        if model.mode == .host, let session = model.hostSession, let power = session.info?.power {
            Toggle("Keep Mac awake while plugged in", isOn: .init(
                get: { power.keepAwake },
                set: { on in Task { try? await session.setPower(keepAwake: on) } }))
        }
        Toggle("Start at login", isOn: $loginItem)
            .onChange(of: loginItem) { _, on in LoginItem.set(on) }
        CheckForUpdatesButton()
        Divider()
        Button("Quit KrewBot…") { NSApp.terminate(nil) }.keyboardShortcut("q")
    }

    private func open() {
        openWindow(id: "main")
        NSApp.activate(ignoringOtherApps: true)
    }

    private func show(_ session: Session) {
        model.assistants.activate(session.credentials.serverId)
        open()
    }

    private func name(_ session: Session) -> String { session.info?.assistantName ?? session.credentials.name }

    /// The real state: "Connecting…" only while it is; "Not connected" only once it's shown (`offlineShown`:
    /// an automatic reconnect stays "Connecting…").
    private func status(_ session: Session) -> String {
        if let e = session.offlineShown { return "\(name(session)): \(session.describe(e))" }
        if session.state == .dozing { return "\(name(session)) is asleep" }
        if session.isConnected { return "Connected to \(name(session))" }
        return "Connecting to \(name(session))…"
    }
}
