// The live client state shared by the Mac and iPhone apps. The server is the source of truth (design
// §5): this keeps a mirror, applies pushed events, catches up after reconnecting, and keeps a read-only
// cache for offline reading. Messages sent while not connected wait in the outbox (Outbox.swift); other calls
// need a connection (a dozing assistant is woken and waited for).
import Foundation
import Network
import CoreGraphics
import ImageIO
import Observation
import os
#if os(macOS)
import AppKit
#else
import UIKit
#endif

@MainActor
@Observable
public final class Session {
    public let requests = RequestActions()

    public enum State: Equatable {
        case connecting
        case connected
        case offline(ConnectionError)
        /// The assistant said it's going to sleep (a hosted machine, `{t:"sleeping"}`), so the connection is
        /// closed and nothing retries: reconnecting would knock and wake it again at once. Shown like
        /// `connected` (isConnected), never as an error: the cached data stays, and anything that needs the
        /// connection wakes it (`wake()`), waiting for it rather than failing.
        case dozing

        var isOffline: Bool { if case .offline = self { true } else { false } }
    }

    public private(set) var state: State = .connecting {
        didSet {
            guard state != oldValue else { return }
            Self.log.notice("state \(String(describing: oldValue), privacy: .public) -> \(String(describing: self.state), privacy: .public)")
            if oldValue == .connected, state != .connected, desktopAllowed { macHost?.revokeDesktop(credentials.serverId) }
            stateChanged()
        }
    }
    /// The connection's comings and goings, for diagnosis only (the system log, subsystem app.krewbot): never
    /// shown in the app (automatic recovery is invisible), and nothing private in it.
    nonisolated static let log = Logger(subsystem: "app.krewbot", category: "connection")
    public private(set) var info: ServerInfo? {
        didSet {
            if info?.passcode != oldValue?.passcode { passcodeInfoChanged() }
            if macHost != nil, desktopOn != AlphaFeatures.isListedOn("cua", in: oldValue) {
                if !desktopOn { macHost?.revokeDesktop(credentials.serverId) }
                if state == .connected { Task { try? await conn().macRegister(tools: macTools) } }
            }
        }
    }
    public private(set) var chats: [Chat] = []
    public private(set) var messages: [String: [Message]] = [:]
    public private(set) var hasMoreMessages: [String: Bool] = [:]
    /// Every approval known, a friend's card too (`approvals` leaves those out while Friends is off).
    private(set) var allApprovals: [Approval] = []
    /// The approvals to show: friends' cards only while Friends is on (alpha, FriendsGate).
    public var approvals: [Approval] { allApprovals.filter(friendsGate.showsApproval) }
    /// The user's Always choices (Settings → Privacy & Security, "Set to Always by you").
    public private(set) var alwaysChoices: [AlwaysChoice] = []
    public private(set) var devices: [Device] = []
    /// A move of this assistant (the SSH one, or to the cloud), as its server sees it; nil from older servers.
    public private(set) var migration: MigrationStatus?
    public private(set) var schedules: [Schedule] = []
    /// Running workers first, then the last day's finished ones, newest first.
    public private(set) var workers: [Worker] = []
    public private(set) var trackingItems: [TrackingItem] = []
    /// Old To-do items to ask about now (TrackingTidy); nil: nothing to ask.
    public private(set) var trackingTidy: TrackingTidy?
    /// The server groups To-do into Now, Later and Old; false on one from before that, where the page stays as it was.
    public private(set) var trackingGrouped = false
    private var trackingSortedAt = Date()
    /// Where promises are looked for, for the switches in Settings. They show nowhere else.
    public private(set) var promisesFinding = PromisesFinding()
    public private(set) var accounts: [Account] = []
    /// Live browsers (design §14), kept current by events.
    public private(set) var browsers: [BrowserInfo] = [] {
        didSet { requests.clearInactiveErrors(browsers) }
    }
    /// Each chat's last browser to close, with its last picture: a worker's shows as "Completed" under the reply that
    /// started it, as Muse's does (2026-12-13). In memory only.
    public private(set) var finishedBrowsers: [String: FinishedBrowser] = [:]
    /// Spaces (design §16), pinned first.
    public private(set) var spaces: [Space] = []
    /// Friends (docs/localmuse/friends.md), by name; removed ones aren't kept.
    public private(set) var friends: [Friend] = []
    /// The logs of the friends whose page has been opened, oldest first, kept current by events.
    public private(set) var friendMessages: [String: [FriendMessage]] = [:]
    /// Whether a friend's log has older messages than those loaded.
    public private(set) var hasMoreFriendMessages: [String: Bool] = [:]
    /// Each opened friend's conversations (side chats and their questions), newest first, kept current by events.
    public private(set) var friendConversations: [String: [FriendConversation]] = [:]
    /// The messages of each opened conversation (a side chat), oldest first.
    public private(set) var conversationMessages: [String: [FriendMessage]] = [:]
    /// A friend you just became friends with (an invite opened, either way): the apps offer to choose what to
    /// share; cleared with `sharingSetupShown`.
    public private(set) var newFriend: Friend?
    /// Your invites nobody has opened yet (loadFriendInvites); an invite opened becomes a friend and leaves it.
    public private(set) var openFriendInvites: [FriendOpenInvite] = []
    /// The latest picture of each browser being watched (a JPEG frame, or a video frame from a hosted assistant); a
    /// browser watched before keeps its last one, not live, so a live view opens on it at once (design §14).
    /// Each watched browser's pictures, one observable slot apiece: a new frame redraws only that browser's views,
    /// not every live view and card (they froze the Mac with three browsers open, 2026-12-08). Kept once made (a
    /// closed browser's is cleared), so a view holds the same slot for an id.
    @ObservationIgnored private var frameSlots: [String: BrowserFrameSlot] = [:]
    /// The browsers whose JPEG is being decoded now (off the main thread; the newest frame wins).
    @ObservationIgnored private var decodingFrames: Set<String> = []

    /// The newest frame of each browser, as received (tests; views draw a slot's `picture` or `preview`).
    public var browserFrames: [String: BrowserFrame] { frameSlots.compactMapValues(\.frame) }

    /// The pictures of `id`, for a view to draw.
    public func frameSlot(_ id: String) -> BrowserFrameSlot {
        if let slot = frameSlots[id] { return slot }
        let slot = BrowserFrameSlot()
        frameSlots[id] = slot
        return slot
    }

    /// A frame came: kept at once, its picture decoded off the main thread (a video frame is decoded already). A
    /// decode running for the browser picks the newest up when it's done; frames between are skipped.
    private func receiveFrame(_ id: String, _ frame: BrowserFrame) {
        let slot = frameSlot(id)
        slot.receive(frame)
        if frame.image != nil { slot.show(frame); return }
        guard !decodingFrames.contains(id) else { return }
        decodingFrames.insert(id)
        Task { [weak self] in
            defer { self?.decodingFrames.remove(id) }
            while let next = slot.nextToDecode() {
                let jpeg = next.frame.jpeg
                let image = await Task.detached(priority: .userInitiated) { BrowserFrame.decode(jpeg) }.value
                slot.decoded(next, image: image)
            }
        }
    }
    /// Browsers whose live view paused (nobody used it on a still page for 10 minutes): the views say "Paused, tap
    /// to resume" until resumeBrowser. A paused view stays paused when it's opened again or the connection comes back.
    /// The server's browser list says which are paused: it's read again on every connect (adoptBrowsers).
    public private(set) var pausedBrowsers: Set<String> = []
    /// Each Space's latest save (saveSpaceState), which reads wait for.
    private var spaceSaves: [String: Task<Void, Error>] = [:]
    /// Live views watching each browser (watchBrowser / unwatchBrowser).
    private var browserWatches: [String: Int] = [:]
    /// Each browser's latest watch or unwatch call, which the next one waits for.
    private var browserWatchCalls: [String: Task<Void, Never>] = [:]
    /// Connectors (design §15), kept current by events.
    public private(set) var connectors: [Connector] = []
    /// A mail or calendar account is connected: one of KrewBot's own, or an app (Gmail, Google Calendar, Outlook).
    public var hasMailOrCalendar: Bool { !accounts.isEmpty || connectors.contains(where: \.isMailOrCalendar) }
    @ObservationIgnored private var logoCache: [String: Data] = [:]
    /// The built-in connections (Settings → Connections); empty on servers from before them.
    public private(set) var connections: [ServiceConnection] = []
    /// Active Feed posts, most recently updated first.
    /// Every Feed post known (`feedPosts` leaves out "ask a friend" while Friends is off).
    private(set) var allFeedPosts: [FeedPost] = []
    /// The Feed to show: its "ask a friend" suggestions only while Friends is on (alpha, FriendsGate).
    public var feedPosts: [FeedPost] { allFeedPosts.filter(friendsGate.showsFeedPost) }
    /// What the daily news looks for, the person's own lines first; nil until read, and on servers that don't say.
    public private(set) var feedInterests: [FeedInterest]?
    /// Every idea the server listed or sent (Ideas, ideas.md), in the server's order: personal ones newest first,
    /// then the catalog. `ideas` is what the page lists.
    private(set) var allIdeas: [Idea] = []
    /// Every idea seen since launch, gone from the list or not: a chat's "Let's do it" quotes its idea after it retires.
    private(set) var seenIdeas: [String: Idea] = [:]
    /// The Ideas page: new and started ideas.
    public var ideas: [Idea] { allIdeas.filter(\.isListed) }
    /// What a provider that may train on it may have (the switch in Settings); nil for a guest and on older servers.
    public private(set) var training: TrainingState?
    /// The first chat's three (ideas.md). None from an older server.
    public var starterIdeas: [Idea] {
        Array(allIdeas.filter { $0.starter != nil && $0.state == .new }.sorted { $0.starter! < $1.starter! }.prefix(3))
    }
    /// Where the Feed's "New" divider goes.
    public private(set) var feedLastSeenAt: Int64?
    /// Text to put in a chat's composer when it opens (Open in chat from the Feed or Library quotes the item).
    public var drafts: [String: String] = [:] {
        didSet { draftsChanged() }
    }
    /// Messages waiting to go out, per chat in order (Outbox.swift).
    public internal(set) var outbox: [String: [OutgoingMessage]] = [:]
    /// How long a message waits in the outbox before it's "Not delivered" (tests shorten it).
    var outboxTimeout: TimeInterval = 60
    /// Where unsent text is kept for the next launch (nil: nowhere).
    let draftStore: UserDefaults?
    /// Last launch's unsent text, put in `drafts`, that no composer has taken yet.
    var restoredDrafts: [String: String] = [:]
    /// What's typed in each chat's message box and not sent yet (`typed(in:)`): kept when the chat closes and
    /// for the next launch.
    var typedDrafts: [String: String] = [:]
    /// Chats whose outbox is being sent.
    var draining = Set<String>()
    /// Attachments of last launch's unsent messages, per chat, which didn't come back with their text.
    public internal(set) var droppedAttachments: [String: Int] = [:]
    /// Since when the session has been trying to reach the assistant (connecting, offline, or waking); nil
    /// while connected or dozing.
    public private(set) var unreachableSince: Date?
    /// The offline error as the apps show it (the banner, Muse's offline look, the menu bar): one that needs
    /// pairing again at once, any other only once reconnecting has failed for longer than a wake takes
    /// (`unreachableLong`), so an automatic reconnect never shows (2026-11-13). Nil otherwise.
    public private(set) var offlineShown: ConnectionError?
    /// The Mac running the assistant said it's going to sleep (decisions of 2026-11-15): said at once,
    /// retried until it wakes, and messages wait for it rather than fail. Until connected again.
    public private(set) var macAsleep = false
    /// Shows a retryable offline error once its wait is over.
    private var offlineShownTask: Task<Void, Never>?
    /// Uploaded attachments waiting in a chat's composer (the Camera shortcut puts the photo here).
    public var draftAttachments: [String: [Attachment]] = [:]
    /// Bumped when Library files may have changed; a Library screen reloads when it changes.
    public private(set) var libraryRevision = 0
    /// Bumped when the vault changes on any device (Settings reloads its list).
    public private(set) var vaultRevision = 0
    /// Fired for approval reminders so the app can post a local notification.
    public var onReminder: ((Approval, ReminderReason) -> Void)?
    /// Fired for alerts (e.g. a scheduled task finished) so the app can post a local notification.
    public var onChatSent: ((Message) -> Void)?
    public var reconcileActivities: ((String?) -> Void)?
    public var onAlert: ((Alert) -> Void)?
    /// The Mac that ran the server, after a move (design §17): its own device on the new server, for Connect mode.
    public var onHandoff: ((ServerCredentials) -> Void)?
    /// After Erase everything (design §17): the server is wiping itself; the app forgets it (unpairs, or resets the host Mac).
    public var onErased: (() -> Void)?
    /// Where the server pushes to this device while it isn't connected (design §16). Sent on every
    /// connect, and right away when it changes.
    public var pushAddress: PushTokenParams? {
        didSet { resendPushToken() }
    }
    /// Where this device keeps a push key per assistant and the assistants' keys (RelayPush.swift), set by the
    /// published app only: its push address then carries a grant, so the assistant's alerts come through the relay
    /// sealed to that key and signed (design §16). nil (a self-built app): the address goes without
    /// one, and the server pushes straight to APNs with its owner's key.
    public var relayPush: RelayPushStore? {
        didSet { resendPushToken() }
    }

    /// Unpairing: this assistant's push key and key go from the shared group.
    public func forgetRelayPush() {
        if let aid = credentials.relay?.aid { relayPush?.forget(aid: aid) }
    }

    private func resendPushToken() {
        guard let connection, state == .connected, let params = pushParams() else { return }
        Task { try? await connection.setPushToken(params) }
    }

    /// A successful empty snapshot means idle. A lost connection cannot settle work.
    public func ongoingWork(address: PushTokenParams? = nil) async throws -> OngoingWork {
        guard state == .connected, let c = connection else { throw CancellationError() }
        let params = WorkParams(address: address.flatMap { pushParams(activity: $0) })
        let work = try await c.call("session.ongoingWork", params, as: OngoingWork.self)
        guard connection === c, state == .connected else { throw CancellationError() }
        return work
    }

    /// Only the sending iPhone can follow an accepted message. A missing reply means the connection
    /// changed or the lookup failed. Never queue this request or wake a sleeping server.
    public func replyPhase(_ id: String, chatId: String, address: PushTokenParams? = nil) async -> String? {
        guard state == .connected, let c = connection else { return nil }
        let params = ActivityParams(messageId: id, address: address.flatMap { pushParams(activity: $0) })
        do {
            let result = try await c.call("messages.activity", params, as: ActivityResult.self)
            return connection === c ? result.phase : nil
        } catch ConnectionError.rpc(-32601, _) {
            // Older servers only expose progress through the chat's busy flag.
            guard connection === c, state == .connected else { return nil }
            return chats.contains { $0.id == chatId && $0.busy } ? "working" : "inactive"
        } catch {
            return nil
        }
    }

    /// The push address as sent: with a fresh lm-pushgrant when there's a push key and a relay route (the grant
    /// is signed with this device's relay key, for the route's assistant). Without either, the plain address.
    func pushParams(activity: PushTokenParams? = nil) -> PushTokenParams? {
        guard let a = activity ?? pushAddress else { return nil }
        guard a.grant == nil, let token = a.token, let relayPush, let relay = credentials.relay,
              let identity = relayClient?.identity ?? (try? DeviceIdentity.load()),
              // The extension checks alerts against the assistant's key and this device's did.
              // Its name too, which the extension shows on the alert once this device has several assistants.
              (try? relayPush.remember(PushAssistant(key: relay.assistantKey, did: identity.did,
                                                     name: info?.assistantName ?? credentials.name), aid: relay.aid)) != nil,
              let pushKey = try? relayPush.pushKey(for: relay.aid),
              let expires = relay.passExpiry, expires > clock().timeIntervalSince1970,
              let grant = try? PushGrant.make(identity: identity, aid: relay.aid, apnsToken: token, environment: a.environment,
                                              pushKey: pushKey, expires: expires, now: clock(), activity: activity != nil)
        else { return a }
        return PushTokenParams(token: token, environment: a.environment, topic: a.topic, grant: grant)
    }

    /// A critical action is waiting for the passcode (design §17); the app shows the keypad while set.
    public private(set) var passcodeRequest: PasscodeRequest?
    /// Unlocking waits for the connection to check the passcode with the server (no copy on this device yet).
    public internal(set) var checkingPasscodeOnline = false
    /// A passcode is being checked (here or with the server): the keypad takes no other try meanwhile.
    public internal(set) var checkingPasscode = false
    /// This device's copies of the passcode (OfflinePasscode.swift); tests use their own.
    var offlinePasscodes: OfflinePasscodeStore = KeychainPasscodeStore()
    /// Tests: fewer rounds than a real copy has.
    var offlinePasscodeIterations: Int?
    /// Tests: the time for the offline lock's waits.
    var clock: () -> Date = Date.init
    /// Tests: the uptime the offline lock's waits also count by.
    var uptime: () -> TimeInterval = OfflinePasscode.uptime
    /// Where changed credentials are kept (the Keychain; tests keep their own).
    /// Never under XCTest: the package tests connect to real servers, and saving would leave each one in this Mac's
    /// Keychain (one item per assistant), where the app then lists them.
    var saveCredentials: (ServerCredentials) -> Void = { creds in
        guard NSClassFromString("XCTestCase") == nil else { return }
        try? CredentialStore.save(creds)
    }

    /// The Mac app: runs the Mac tools and imports cookies (design §13, §14). nil on the iPhone.
    public var macHost: MacHost?

    public var credentials: ServerCredentials
    /// Reaches the relay route; made from this device's key the first time it's needed (tests set their own).
    public var relayClient: RelayClient?
    /// Who this device says it is on the relay route.
    public var relayHello: RelayHello?
    private(set) var connection: Connection?
    private var pathMonitor: NWPathMonitor?
    private var lastPath: (satisfied: Bool, interfaces: [String])?
    private var lastSeq = 0
    private var runTask: Task<Void, Never>?
    private let cache: SessionCache?
    private(set) var stopped = false
    /// Bumped by every start and stop: a run loop that's been superseded leaves the state and the connection alone.
    private var generation = 0
    /// Chats whose messages have been loaded (others load when opened).
    private var loadedChats = Set<String>()
    /// Visible chats must reload missed streaming deltas even when SwiftUI never saw us disconnect.
    public private(set) var transcriptRevision = 0
    /// Reconnecting from `dozing` (the person did something): the state stays `dozing` meanwhile, and a
    /// retryable failure isn't shown until `wakeGrace` has passed (a hosted machine can take a while to wake).
    private var wakingSince: Date?
    /// Calls waiting for the connection a wake is making.
    private var wakeWaiters: [UUID: CheckedContinuation<Connection, Error>] = [:]
    /// How long a wake may take before its failures are shown (and waiting calls fail).
    nonisolated static let wakeGrace: TimeInterval = 60
    /// A hosted assistant's wake may be a create (a parked one), whose wake request lives 90 s:
    /// only a failure after that is the gateway's answer (tests shorten it).
    var hostedWakeGrace: TimeInterval = 90
    /// How long this session's wake may take.
    var wakeGraceNow: TimeInterval { isHosted ? hostedWakeGrace : Self.wakeGrace }
    /// A hosted assistant is being woken or reached (not dozing quietly): a message waiting more than 3 s says
    /// "Starting your assistant…". Not while the banner says it isn't starting, or is paused.
    public var isStartingAssistant: Bool {
        isHosted && state != .connected && (state != .dozing || wakingSince != nil)
            && !(offlineShown.map { $0.isNotStarting || $0.isSubscriptionEnded } ?? false)
    }
    /// How long Apple being unreachable (or the relay's identity pool being full) is retried quietly before
    /// "try again later" is shown (design §4).
    nonisolated static let attestGrace: TimeInterval = 180
    /// Tests: makes the connection in place of the routes (Routing: direct, then the relay).
    var dial: (@MainActor () async throws -> Connection)?
    /// The relay watch (decision of 2026-11-12, "relay watch"): while this Mac isn't connected to its assistant, it
    /// watches the relay and connects as soon as the assistant is up, so the assistant has the Mac's tools for a
    /// scheduled run. Mac only: an iPhone can't hold a socket in the background.
    private var watchTask: Task<Void, Never>?
    /// A connect is under way (offline stays shown meanwhile): something that would start one now leaves it be.
    private(set) var attempting = false
    /// The next start's first connect is automatic (no TURN); each retry after it always is.
    private var startIsAutomatic = false
    /// Tests: whether the latest connect was automatic.
    private(set) var lastConnectWasAutomatic = false
    /// The app is in the background (an iPhone): the connection is closed so the server pushes instead.
    public private(set) var paused = false
    /// `noTurn` failures in a row: each waits longer (Routing.noTurnDelay); a network change tries at once.
    private var noTurnAttempts = 0
    /// Tests: the first wait after a failure (seconds; doubling up to 30).
    var firstRetryDelay: UInt64 = 1
    /// Tests: the wait after a `noTurn` failure (Routing.noTurnDelay otherwise).
    var noTurnDelay: (Int) -> TimeInterval = { Routing.noTurnDelay(attempt: $0) }
    /// Tests: the watch's ping timing.
    var relayKeepalive = RelayKeepalive.standard
    #if os(macOS)
    private var wakeObserver: NSObjectProtocol?
    private var sleepObserver: NSObjectProtocol?
    private var consoleObservers: [NSObjectProtocol] = []
    private var lockObservers: [NSObjectProtocol] = []
    #endif
    /// This Mac's screen is locked (com.apple.screenIsLocked, until com.apple.screenIsUnlocked); told to the
    /// server by the Mac app that runs the Mac tools, again on each connection.
    public internal(set) var screenLocked = false

    /// `draftStore`: where unsent messages' text is kept for the next launch (the apps pass `.standard`).
    public init(credentials: ServerCredentials, cacheDirectory: URL? = nil, draftStore: UserDefaults? = nil) {
        self.credentials = credentials
        self.draftStore = draftStore
        self.cache = cacheDirectory.map { SessionCache(directory: $0, serverId: credentials.serverId) }
        if let snapshot = cache?.load() {
            // Whether a reply is under way is the server's to say once connected: a chat saved mid-reply would
            // otherwise show the stop button and typing dots until then (or for as long as a hosted one dozes).
            chats = snapshot.chats.map { var c = $0; c.busy = false; return c }
            messages = snapshot.messages
            allApprovals = snapshot.approvals
            info = snapshot.info
        }
        restoreUnsent()
    }

    // MARK: - lifecycle

    /// `automatic`: nobody asked for it (the watch heard the assistant wake, a network change): no TURN.
    public func start(automatic: Bool = false) {
        stopped = false
        paused = false
        startIsAutomatic = automatic
        if state != .connected, state != .dozing, unreachableSince == nil {
            unreachableSince = Date()
            updateOfflineShown()
        }
        runTask?.cancel()
        generation += 1
        let g = generation
        runTask = Task { [weak self] in await self?.runLoop(g) }
        watchNetwork()
        watchSystemWake()
    }

    public func stop() { stop(pausing: false) }

    /// `pausing`: not starting stays (the iPhone in the background, or another assistant in front, during a retry boot).
    private func stop(pausing: Bool) {
        stopped = true
        wakingSince = nil
        if !pausing { notStarting = nil }
        settleWakeWaiters(.failure(ConnectionError.closed))
        generation += 1
        runTask?.cancel()
        connection?.close()
        connection = nil
        pathMonitor?.cancel()
        pathMonitor = nil
        lastPath = nil
        stopWatchingRelay()
        #if os(macOS)
        if let wakeObserver { NSWorkspace.shared.notificationCenter.removeObserver(wakeObserver) }
        wakeObserver = nil
        if let sleepObserver { NSWorkspace.shared.notificationCenter.removeObserver(sleepObserver) }
        sleepObserver = nil
        for o in lockObservers { DistributedNotificationCenter.default().removeObserver(o) }
        lockObservers = []
        for o in consoleObservers { NSWorkspace.shared.notificationCenter.removeObserver(o) }
        consoleObservers = []
        #endif
    }

    /// The app went to the background (an iPhone): the connection closes, so the server pushes to this
    /// device instead of sending to a connection iOS has frozen. `resume` connects again.
    public func pause() {
        guard !stopped else { return }
        stop(pausing: true)
        paused = true
        if state == .connected { state = .connecting }
        // Nothing is tried while in the background: the time away isn't time spent failing. `start` counts afresh
        // from coming back, so a reconnect that wakes the assistant (the relay's `asleep`, the first seconds after
        // its resume) never shows "Not connected" (production 2026-11-23: it showed at once after a long time away).
        unreachableSince = nil
        updateOfflineShown()
    }

    /// Whether the app is in front, as told by `cameToFront` and `leftFront`.
    private var inFront = false
    /// A `devices.opened` still to send: the app came to the front while not connected.
    private(set) var openedPending = false

    /// The app came to the front (iPhone: the scene active; Mac: the app active, or a window opening): the
    /// assistant hears one `devices.opened` (a use, for parking), now if connected, else once it is.
    /// Again only after `leftFront`.
    public func cameToFront() {
        guard !inFront else { return }
        inFront = true
        openedPending = true
        sendOpenedIfPending()
    }

    /// The app went to the back: the next `cameToFront` is a new open.
    public func leftFront() {
        inFront = false
    }

    private func sendOpenedIfPending() {
        guard openedPending, state == .connected, let connection else { return }
        openedPending = false
        // An assistant from before this call doesn't know it: nothing to do about that.
        Task { try? await connection.opened() }
    }

    /// Back in the foreground: connect again (which wakes a dozing assistant: the person opened the app).
    public func resume() {
        if paused { return start() }
        reconnect()
    }

    /// Reconnect now (the app came to the foreground, or the network changed). A connected session checks its
    /// connection still answers, and reconnects if it doesn't: a relay channel whose network went away
    /// otherwise waits out the lost-peer grace.
    public func reconnect() {
        guard !stopped else { return }
        switch state {
        case .connected:
            reconcileActivities?(nil)
            if let connection { Task { await Self.probe(connection) } }
        case .dozing:
            wake()
        default:
            retryNow()
        }
    }

    /// Try now rather than after the backoff, unless a try is already under way (`force`: start over anyway, as
    /// a new network does).
    func retryNow(automatic: Bool = false, force: Bool = false) {
        guard !stopped, force || !attempting else { return }
        start(automatic: automatic)
    }

    /// The person did something (the app came to the foreground, a window opened, a call needs the
    /// connection): if the assistant is dozing, reconnect, which wakes it. Nothing otherwise.
    public func wake(automatic: Bool = false) {
        guard !stopped, state == .dozing, wakingSince == nil else { return }
        wakingSince = Date()
        unreachableSince = wakingSince
        start(automatic: automatic)
    }

    /// A hosted assistant: a reconnect nobody asked for would knock and wake the machine, so instead let
    /// the connection go and doze, as on goodnight. A Mac watches the relay meanwhile and connects when the
    /// assistant is up anyway; the person's next action wakes it as usual.
    func dozeInsteadOfKnocking() {
        guard !stopped, credentials.moved != true, credentials.deleted != true else { return }
        if case .offline(let e) = state, e.needsPairing { return }
        generation += 1 // the run loop, and a connect under way, leave things be from now on
        runTask?.cancel()
        runTask = nil
        attempting = false
        connection?.close()
        doze(goodnight: false)
    }

    /// A reconnect nobody asked for (a network change, the Mac waking) goes to the watch instead of knocking:
    /// a hosted assistant, on a device that watches the relay.
    var watchesInsteadOfKnocking: Bool { isHosted && watchesRelay }

    /// The assistant is going to sleep: let the connection go and wait for the person. A call that was
    /// already waiting for a wake asks for another. `goodnight`: the assistant said so (`sleeping`), so it isn't
    /// not starting any more; a doze of this device's own (a network change, no TURN) keeps it.
    private func doze(goodnight: Bool) {
        connection = nil
        wakingSince = nil
        if goodnight { notStarting = nil }
        unreachableSince = nil
        state = .dozing
        if !wakeWaiters.isEmpty { wake() }
    }

    /// A wake still within its grace: a retryable failure isn't shown, and the loop tries again.
    private func wakeIsQuiet(_ e: ConnectionError) -> Bool {
        guard let since = wakingSince else { return false }
        if !e.stopsRetrying, Date().timeIntervalSince(since) < wakeGraceNow { return true }
        wakingSince = nil
        settleWakeWaiters(.failure(e))
        if isHosted, !e.needsPairing { failSending(wakeFailure(e)) } // A refused or timed-out wake: "Not sent"
        return false
    }

    private func settleWakeWaiters(_ result: Result<Connection, Error>) {
        let waiters = wakeWaiters.values
        wakeWaiters = [:]
        for w in waiters { w.resume(with: result) }
    }

    /// A connection that doesn't answer within a few seconds is gone: close it, so the run loop reconnects.
    /// Whether it answered.
    @discardableResult
    nonisolated static func probe(_ conn: Connection, within seconds: TimeInterval = 5) async -> Bool {
        await withTaskGroup(of: Bool.self) { group in
            group.addTask { (try? await conn.call("server.info", as: JSONValue.self)) != nil }
            group.addTask {
                try? await Task.sleep(nanoseconds: UInt64(seconds * 1_000_000_000))
                return false
            }
            let answered = await group.next() ?? false
            if !answered { conn.close() } // fails the unanswered call, so the group can finish
            group.cancelAll()
            return answered
        }
    }

    /// A new network (Wi-Fi to cellular, back online): try again at once instead of waiting out the backoff.
    private func watchNetwork() {
        guard pathMonitor == nil else { return }
        let m = NWPathMonitor()
        m.pathUpdateHandler = { [weak self] path in
            let now = (satisfied: path.status == .satisfied, interfaces: path.availableInterfaces.map(\.name))
            Task { @MainActor in self?.pathChanged(now) }
        }
        pathMonitor = m
        m.start(queue: DispatchQueue(label: "krewbot.session.path"))
    }

    private func pathChanged(_ now: (satisfied: Bool, interfaces: [String])) {
        defer { lastPath = now }
        guard let last = lastPath else { return } // the first report is the network we started on
        let changed = now.satisfied && (!last.satisfied || last.interfaces != now.interfaces)
        Self.log.notice("network \(last.interfaces, privacy: .public) -> \(now.interfaces, privacy: .public) satisfied=\(now.satisfied, privacy: .public) changed=\(changed, privacy: .public) state=\(String(describing: self.state), privacy: .public)")
        if changed { rewatchRelay() } // a watch on the old network is as good as gone
        if changed, thisDeviceIsHost { Task { await joinRelayIfItCanNow() } } // its join waited on the network
        if state == .dozing { return } // not a reason to wake the assistant
        guard changed, !stopped else { return }
        switch state {
        case .connected:
            guard let connection else { return }
            let g = generation
            Task {
                // A hosted assistant's connection that didn't survive the change: watch rather than knock.
                let answered = await Self.probe(connection)
                Self.log.notice("probe after network change: answered=\(answered, privacy: .public)")
                if !answered, g == self.generation, self.watchesInsteadOfKnocking {
                    self.dozeInsteadOfKnocking()
                }
            }
        case .dozing: break
        case .offline(let e) where e.needsPairing: break
        case .connecting, .offline:
            if watchesInsteadOfKnocking { dozeInsteadOfKnocking() } else { retryNow(automatic: true, force: true) }
        }
    }

    // MARK: - relay watch

    /// This device watches the relay while it's away from its assistant: a Mac (not an iPhone, which can't keep a
    /// socket in the background) whose assistant has a relay route.
    var watchesRelay: Bool { credentials.relay != nil && (relayHello ?? .thisDevice).platform == .mac }
    /// A watch is held (or being made again after a drop).
    var isWatchingRelay: Bool { watchTask != nil }

    /// The gateway said this hosted assistant isn't starting: its wakes are refused only while the last failed boot is
    /// under an hour old, then a knock starts a retry boot and the relay says a plain asleep meanwhile. Until a connect
    /// succeeds or the relay or gateway refuses for another reason, that asleep is still shown as not starting (owner,
    /// 2026-12-07), so the banner and Pair again don't come and go with each knock, nor with a network blip, a pause
    /// or a doze of this device's own. Shown only: `state` keeps the plain asleep, so a call still waits for the wake
    /// (`conn()`). In memory only; gone when the session stops or the assistant says goodnight, and `notStartingMemory`
    /// after it was last said (the cloud retries a boot hourly, so one still not starting says so again within it).
    private var notStarting: (error: ConnectionError, at: Date)?
    /// How long not_starting is remembered after it was last said (tests: shorter).
    var notStartingMemory: TimeInterval = 3600

    /// The not_starting still remembered (said within `notStartingMemory`).
    private var notStartingNow: ConnectionError? {
        guard let notStarting, Date().timeIntervalSince(notStarting.at) < notStartingMemory else { return nil }
        return notStarting.error
    }

    /// A failed connect: not_starting is remembered; another refusal forgets it; the network, a drop or a timeout
    /// (and the plain asleep of the retry boot) leave it be, unless it's older than `notStartingMemory`.
    private func remember(_ e: ConnectionError) {
        if e.isNotStarting { notStarting = (e, Date()) } else if !e.isPlainAsleep, !e.isNetworkLevel { notStarting = nil }
        if notStarting != nil, notStartingNow == nil {
            notStarting = nil
            updateOfflineShown() // the same asleep as before doesn't change `state`
        }
    }

    /// An offline error as shown: a plain asleep after not_starting is shown as not starting.
    private func shown(_ e: ConnectionError) -> ConnectionError { e.isPlainAsleep ? notStartingNow ?? e : e }

    /// The offline error as the screens that show it at once say it (`offlineShown` waits): nil unless offline.
    public var offlineError: ConnectionError? {
        if case .offline(let e) = state { return shown(e) }
        return nil
    }

    /// Watch while not connected (dozing, or offline after failures); stop once connected, or when the pairing
    /// won't work as it stands. `connecting` changes nothing: the run loop passes through it between retries.
    private func stateChanged() {
        switch state {
        case .connected:
            unreachableSince = nil
            macAsleep = false
            notStarting = nil
        case .dozing: break // a goodnight's doze() clears it
        case .connecting, .offline: if unreachableSince == nil { unreachableSince = Date() }
        }
        updateOfflineShown()
        switch state {
        case .connected:
            stopWatchingRelay()
            deliver() // the outbox goes out
        case .offline(let e) where e.needsPairing:
            stopWatchingRelay()
            failOutbox(describe(e))
            settleWakeWaiters(.failure(e)) // nothing will connect
        case .offline(let e) where e.stopsRetrying:
            // Nothing retries by itself (the month's hours are used up, or a device kind is full): nothing waiting goes.
            failSending(isHosted ? wakeFailure(e) : describe(e))
            settleWakeWaiters(.failure(e)) // a call waiting for the connection hears why now
            startWatchingRelay()
        case .dozing, .offline: startWatchingRelay()
        case .connecting: break
        }
    }

    private func updateOfflineShown() {
        offlineShownTask?.cancel()
        offlineShownTask = nil
        guard case .offline(let e) = state else { offlineShown = nil; return }
        if e.needsPairing || macAsleep || unreachableLong() { offlineShown = shown(e); return }
        offlineShown = nil
        guard let since = unreachableSince else { return } // paused: nothing is being tried; `start` counts again
        let wait = since.addingTimeInterval(quietGrace).timeIntervalSinceNow + 0.1
        offlineShownTask = Task { [weak self] in
            try? await Task.sleep(nanoseconds: UInt64(max(0, wait) * 1_000_000_000))
            guard !Task.isCancelled else { return }
            self?.updateOfflineShown()
        }
    }

    /// Not connected for longer than a wake may take (the composer says messages will send when it's back).
    public func unreachableLong(now: Date = Date()) -> Bool {
        guard let unreachableLongAfter else { return false }
        return now > unreachableLongAfter
    }

    /// When being unreachable becomes "long" (unreachableLong), or nil while connected. A view reads this in
    /// its body and compares it with a timeline's date: a timeline closure that reads the session itself
    /// leaves one Observation registration behind on every tick, never freed.
    public var unreachableLongAfter: Date? {
        guard let unreachableSince, state != .connected else { return nil }
        return unreachableSince.addingTimeInterval(quietGrace)
    }

    /// How long a failure stays unsaid: longer while Apple or the relay's identity pool asks to try later.
    private var quietGrace: TimeInterval { relayTryLater ? Self.attestGrace : wakeGraceNow }

    // MARK: - Device attestation (design §4)

    /// A device's reach away from home, as Devices shows it.
    public enum AwayFromHome: Equatable, Sendable {
        /// "Away from home: ready": paired with the relay route, or enrolled since (and, for this device,
        /// nothing known to be in the way).
        case ready
        /// "Direct only": no relay key yet.
        case directOnly
        /// This device, past the relay's monthly limit: "Away from home: sign in with Apple", with a button.
        case needsSignIn
        /// This device, Apple or the relay asked to try later: "Away from home: not set up yet".
        case notYet
        /// The relay refused this device for good (banned, or no App Attest / DeviceCheck): "Home network
        /// only", or on a hosted assistant (no home network) "KrewBot can't be used on this iPhone".
        case homeOnly
    }

    /// This device can't use its assistant's relay (banned, or no App Attest / DeviceCheck): it works on
    /// the home network only, and the relay isn't asked again. Devices shows "Home network only".
    public private(set) var relayHomeOnly = false
    /// Why (`device_banned`, `attest_unsupported`, `self_built`).
    public private(set) var relayHomeOnlyReason: String?
    /// Past the relay's monthly limit for new devices: the relay the account's voucher is for. Nothing is asked
    /// of the relay until the person signs in (Devices → "Sign in with Apple").
    public private(set) var relayNeedsSignIn: URL?
    /// Apple couldn't be reached, or the relay's identity pool is full: retried quietly; KrewBot finishes by itself.
    public private(set) var relayTryLater = false
    /// When the next quiet try is (the relay's Retry-After, or the backoff), when known.
    public private(set) var relayRetryAt: Date?
    /// Paired at home and the relay said `device_limit` at once (item 9 of the review of 2026-11-16): the sign-in
    /// step opens by itself this once (SignInStepPrompt), not over the app lock.
    public var signInStepWanted = false
    /// The daily plain try past the monthly limit (scheduleLimitRecheck).
    private var limitRecheck: Task<Void, Never>?
    /// The relay banned this assistant (`assistant_banned`, as relay.status tells a device at home): it's reachable
    /// on the home network only (item 19).
    public private(set) var assistantBanned = false

    /// What Devices says for this device when the relay won't take it.
    public var homeOnlyMessage: String {
        if relayHomeOnlyReason == AttestError.selfBuilt.code {
            return onHostedAssistant ? AttestError.selfBuiltHosted : AttestError.selfBuiltMessage
        }
        if !relayHomeOnly, assistantBanned {
            return onHostedAssistant ? "This assistant can't be reached through KrewBot." : "This assistant can't be reached away from home."
        }
        return onHostedAssistant ? AttestError.notUsableHere : AttestError.homeOnly
    }

    /// This device's full ID on the relay, shown to copy when it's banned: the operator needs all of it to
    /// review the ban. The Mac running the server is reviewed by its assistant's ID (relay.status's aid) instead.
    public var relayDeviceId: String? { relayClient?.identity.did ?? (try? DeviceIdentity.load())?.did }

    /// "KrewBot finishes setting it up by itself" (item 19), with the time of the next try when it's a while off.
    public var finishesByItselfMessage: String {
        let base = onHostedAssistant ? AttestError.finishesByItselfHosted : AttestError.finishesByItself
        guard let at = relayRetryAt, at.timeIntervalSinceNow > 300 else { return base }
        let f = DateFormatter()
        f.dateStyle = Calendar.current.isDate(at, inSameDayAs: Date()) ? .none : .medium
        f.timeStyle = .short
        return "\(base.dropLast()) (next try around \(f.string(from: at)))."
    }

    /// Hosted, as known before connecting too: its credentials came with a gateway.
    public var onHostedAssistant: Bool { isHosted || credentials.relay?.gatewayURL != nil }

    /// The relay took this device: whatever said "try later" is past.
    func relayAccepted() {
        relayTryLater = false
        relayRetryAt = nil
    }

    /// "You've used 80 of 100 hours this month, resets on Dec 1": shown until dismissed, once a month at
    /// 80% and once more at 100%.
    public private(set) var budgetNotice: HostedBudget?
    /// Forgetting this assistant (one of several, or the last): what this device kept for it goes, the Keychain
    /// items aside (the app deletes those): its offline cache, unsent text and notices already seen. Stops it first.
    public func forgetLocalData() {
        stop()
        cache?.remove()
        #if os(macOS)
        MacMCP.shared.keep(assistant: credentials.serverId, ids: [])
        #endif
        guard let draftStore else { return }
        for key in [budgetSeenKey, budgetUsedSeenKey] + unsentKeys { draftStore.removeObject(forKey: key) }
    }

    private var budgetSeenKey: String { "LocalMuse.budgetNoticeSeen.\(credentials.serverId)" }
    private var budgetUsedSeenKey: String { "LocalMuse.budgetUsedNoticeSeen.\(credentials.serverId)" }

    /// The wake that let this device in said the month's hours (from 80%): the notice, unless this month's (at this
    /// stage: 80%, or all used) was dismissed.
    func noteBudget(_ budget: HostedBudget) {
        let key = budget.used ? budgetUsedSeenKey : budgetSeenKey
        guard draftStore?.double(forKey: key) != budget.resetsAt.timeIntervalSince1970 else { return }
        budgetNotice = budget
    }

    /// The person closed the notice: not again until next month's (a new reset date), or until all the hours are used.
    public func dismissBudgetNotice() {
        guard let b = budgetNotice else { return }
        let at = b.resetsAt.timeIntervalSince1970
        draftStore?.set(at, forKey: budgetSeenKey)
        if b.used { draftStore?.set(at, forKey: budgetUsedSeenKey) }
        budgetNotice = nil
    }

    /// The relay's answer about this device, wherever it came from (a connect, a watch, an attestation).
    func noteRelayRefusal(_ code: String, relay: URL) {
        switch code {
        case let c where AttestError.homeOnlyCodes.contains(c):
            relayHomeOnly = true
            relayHomeOnlyReason = c
            stopWatchingRelay()
        case "device_limit":
            relayNeedsSignIn = relay
            stopWatchingRelay()
            scheduleLimitRecheck(relay)
        case let c where AttestError.tryLaterCodes.contains(c):
            relayTryLater = true
            Task { [weak self] in
                guard let attestation = try? self?.loadRelayClient().attestation else { return }
                let at = await attestation.retryAt(relay: relay)
                self?.relayRetryAt = at.map(Date.init(timeIntervalSince1970:))
            }
        default:
            break
        }
    }

    /// Attests with the relay as soon as this device has its relay route, while it's still at home (pairing on
    /// the home network, relay.enroll), so any email step happens at setup rather than away from home; and
    /// renews a due lm-attest here too, not only after a relay connect. Quiet otherwise; the attest_required
    /// path on a relay connect stays as the fallback.
    func attestWithRelayIfNeeded() async {
        guard !thisDeviceIsHost, let relay = credentials.relay, let client = try? loadRelayClient(),
              let attestation = client.attestation else { return }
        if let code = await attestation.blocked(relay: relay.relayURL), code != AttestError.appleUnavailable.code,
           code != AttestError.poolFull.code {
            return noteRelayRefusal(code, relay: relay.relayURL)
        }
        if await attestation.stored(relay: relay.relayURL) != nil {
            relayTryLater = false
            return await attestation.renewIfDue(relay: relay.relayURL)
        }
        do {
            do { try await client.attest(relayURL: relay.relayURL) } catch RelayError.refused("device_limit") where relay.gatewayURL != nil {
                try await client.attestWithGatewayVoucher(relayURL: relay.relayURL, gatewayURL: relay.gatewayURL!, aid: relay.aid,
                                                          admission: .pass(relay.pass))
            }
            relayTryLater = false
        } catch RelayError.refused(let code) {
            noteRelayRefusal(code, relay: relay.relayURL)
            // Its first attestation, at home (just paired or enrolled): the email step opens now (item 9).
            if code == AttestError.limit.code { signInStepWanted = true }
        } catch {}
    }

    /// Past the monthly limit: one plain attestation about daily, invisible (an operator's waiver reaches this
    /// device within a day); it works: the relay route is open again. The email step stays offered meanwhile.
    private func scheduleLimitRecheck(_ relay: URL) {
        limitRecheck?.cancel()
        limitRecheck = Task { [weak self] in
            guard let attestation = try? self?.loadRelayClient().attestation,
                  let at = await attestation.emailWaitRetryAt(relay: relay) else { return }
            let wait = min(max(0, at - Date().timeIntervalSince1970), 7 * 86_400)
            try? await Task.sleep(nanoseconds: UInt64(wait * 1_000_000_000))
            guard !Task.isCancelled, let self, self.relayNeedsSignIn == relay, let client = try? self.loadRelayClient() else { return }
            do {
                try await client.attest(relayURL: relay)
                self.deviceConfirmed()
            } catch RelayError.refused(let code) {
                self.noteRelayRefusal(code, relay: relay)
            } catch {}
        }
    }

    /// On connecting (the app's launch, or back in the foreground): the server's accounts service (its cloud.url),
    /// and, signed in, the account's status, which renews a token in its last 30 days.
    func checkAccount(_ c: Connection) async {
        let account = KrewBotAccount.shared
        if let cloud = (try? await c.relayStatus())?.cloudUrl.flatMap(URL.init(string:)) { account.use(cloud: cloud) }
        await account.refreshIfStale()
    }

    /// Whether the relay banned this assistant, as its server says (relay.status): a phone learns it at home.
    func checkAssistantBanned(_ c: Connection) async {
        guard !thisDeviceIsHost, credentials.relay != nil, let s = try? await c.relayStatus() else { return }
        assistantBanned = s.banned
    }

    /// What Settings → Devices says about `d` away from home (nil for the Mac running the server).
    public func awayFromHome(_ d: Device) -> AwayFromHome? {
        if d.isHost { return nil }
        if isThisDevice(d) {
            if relayHomeOnly || assistantBanned { return .homeOnly }
            if relayNeedsSignIn != nil { return .needsSignIn }
            if relayTryLater { return .notYet }
        }
        return d.relay == true ? .ready : .directOnly
    }

    /// The account's voucher let this device in (AwayFromHomeSignIn): the relay route works again.
    public func deviceConfirmed() {
        relayNeedsSignIn = nil
        signInStepWanted = false
        relayTryLater = false
        if state != .connected { startWatchingRelay() }
    }

    private func startWatchingRelay() {
        guard watchTask == nil, !stopped, watchesRelay, !relayHomeOnly, relayNeedsSignIn == nil else { return }
        watchTask = Task { [weak self] in await self?.watchLoop() }
    }

    private func stopWatchingRelay() {
        watchTask?.cancel()
        watchTask = nil
    }

    /// The network changed or the Mac woke from sleep: the watch's socket is likely dead; make a new one now.
    private func rewatchRelay() {
        guard watchTask != nil else { return }
        stopWatchingRelay()
        startWatchingRelay()
    }

    /// One watch at a time, made again with the backoff when it drops, until the assistant is up. A watch that was
    /// held and dropped (the relay restarting drops every watch at once) waits 0–10 s before the next, so the Macs
    /// don't all come back in the same second.
    private func watchLoop() async {
        var delay: Double = 1
        /// Watches that ended in "try later" (Apple, the identity pool): a few, then the watch stops until the
        /// person or the network starts it again.
        var tryLaters = 0
        while !Task.isCancelled, !stopped, let creds = credentials.relay {
            guard let client = try? loadRelayClient() else { break }
            // An expired pass can't watch: one connect renews it (or relay.enroll over a direct route), and the watch
            // starts again with the new pass.
            guard client.passIsCurrent(creds) else {
                guard creds.passExpired(now: clock().timeIntervalSince1970) else { break }
                watchTask = nil
                return renewByConnecting(creds.pass)
            }
            let held = Flag()
            let end = await client.watch(creds, keepalive: relayKeepalive) { held.set() }
            guard !Task.isCancelled else { return }
            var wait = delay
            switch end {
            case .awake:
                watchTask = nil
                return assistantIsUp()
            case .refused(let code) where Routing.terminalRelayCodes.contains(code):
                watchTask = nil
                return // the pairing won't work as it stands: watching again won't help
            case .refused("unknown_assistant") where onHostedAssistant:
                watchTask = nil
                return deletedWithAccount() // the relay forgot it: deleted, as the goodbye says
            case .refused(let code) where AttestError.homeOnlyCodes.contains(code) || code == "device_limit":
                // Home only, or the email step first (design §4): watching again won't help until then.
                watchTask = nil
                return noteRelayRefusal(code, relay: creds.relayURL)
            // A watch's rate_limited is the relay's own request limit, not an attestation's: the usual backoff below.
            case .refused(let code) where AttestError.tryLaterCodes.contains(code) && code != "rate_limited":
                noteRelayRefusal(code, relay: creds.relayURL)
                tryLaters += 1
                if tryLaters >= Self.watchTryLaterLimit {
                    watchTask = nil
                    return
                }
                wait = max(wait, tryLaterWait)
            case .refused("expired") where renewConnectTriedFor != creds.pass:
                // The relay says the pass ran out (this clock may be behind): one connect renews it.
                watchTask = nil
                return renewByConnecting(creds.pass)
            case .refused, .dropped:
                if held.value { // it worked until now: again soon, spread out
                    delay = 1
                    wait = rewatchJitter()
                }
            }
            try? await Task.sleep(nanoseconds: UInt64(wait * 1_000_000_000))
            delay = min(delay * 2, 30)
        }
        if !Task.isCancelled { watchTask = nil }
    }

    /// The expired pass one connect was started for, to renew it: once per pass, so a connect that fails
    /// doesn't knock again and again; the person's next action tries again.
    private var renewConnectTriedFor: String?

    /// The watch's pass has expired: connect once (quietly, if dozing), which renews it; once connected the watch
    /// stops anyway, and starts again with the new pass when the connection goes.
    private func renewByConnecting(_ pass: String) {
        guard !stopped, renewConnectTriedFor != pass else { return }
        renewConnectTriedFor = pass
        switch state {
        case .dozing: wake(automatic: true)
        case .offline(let e) where !e.needsPairing: retryNow(automatic: true)
        case .offline, .connecting, .connected: break
        }
    }

    /// Watches ending in "try later" before the watch stops (design §4).
    static let watchTryLaterLimit = 5
    /// The least wait after a watch ended in "try later" (tests: shorter).
    var tryLaterWait: TimeInterval = 60

    /// Tests: the wait before watching again after a held watch dropped (0–10 s otherwise).
    var rewatchJitter: () -> TimeInterval = { Double.random(in: 0...10) }

    /// The relay says the assistant is up: connect now (quietly, if it was dozing).
    private func assistantIsUp() {
        guard !stopped else { return }
        switch state {
        case .dozing: wake(automatic: true)
        // Now, not after the backoff, when it's an error the assistant waking fixes (asleep, unreachable, a
        // dropped connection); not while a no-TURN or rate-limit wait runs, which the assistant waking doesn't end.
        case .offline(let e) where e.assistantWakingFixes: retryNow(automatic: true)
        // Not one of those for `conn()` (its wake doesn't wait for a machine that isn't starting), but the
        // assistant being up ends it: the banner goes now, not after the backoff.
        case .offline(let e) where e.isNotStarting: retryNow(automatic: true)
        case .offline, .connecting, .connected: break
        }
    }

    /// The Mac woke from sleep: its watch's socket didn't survive it. Going to sleep with a hosted assistant, it
    /// lets the connection go and dozes (as on goodnight), so waking doesn't knock: it watches again.
    private func watchSystemWake() {
        #if os(macOS)
        guard wakeObserver == nil else { return }
        wakeObserver = NSWorkspace.shared.notificationCenter.addObserver(forName: NSWorkspace.didWakeNotification, object: nil, queue: .main) {
            [weak self] _ in
            MainActor.assumeIsolated {
                self?.rewatchRelay()
                self?.systemDidWake()
            }
        }
        sleepObserver = NSWorkspace.shared.notificationCenter.addObserver(forName: NSWorkspace.willSleepNotification, object: nil, queue: .main) {
            [weak self] _ in
            MainActor.assumeIsolated { self?.systemWillSleep() }
        }
        // Launch may occur behind the lock screen or in an inactive fast user switching session. Never clears a lock
        // already known: one that came while the Mac was away is still said as it connects.
        screenLocked = screenLocked || Self.consoleUnavailable()
        for name in [NSWorkspace.sessionDidResignActiveNotification, NSWorkspace.sessionDidBecomeActiveNotification] {
            consoleObservers.append(NSWorkspace.shared.notificationCenter.addObserver(forName: name, object: nil, queue: .main) {
                [weak self] notification in
                let inactive = notification.name == NSWorkspace.sessionDidResignActiveNotification
                MainActor.assumeIsolated { self?.screenLockChanged(inactive || Self.consoleUnavailable()) }
            })
        }
        for (name, locked) in [("com.apple.screenIsLocked", true), ("com.apple.screenIsUnlocked", false)] {
            lockObservers.append(DistributedNotificationCenter.default().addObserver(forName: .init(name), object: nil, queue: .main) {
                [weak self] _ in
                MainActor.assumeIsolated { self?.screenLockChanged(locked || Self.consoleUnavailable()) }
            })
        }
        #endif
    }

    /// A Mac tool result the connection refused to send (over the relay channel's 16 MB frame limit, as a full-screen
    /// capture on a large display can be) goes back as a short error the model can act on.
    nonisolated static func undeliverable(_ result: MacToolResult, _ error: Error) -> MacToolResult? {
        // -32602: more than the server takes in one result.
        guard case ConnectionError.rpc(let code, _) = error, code == -32600 || code == -32602 else { return nil }
        let images = (result.images?.count ?? 0) + (result.image == nil ? 0 : 1)
        guard images > 0 else { return .error("The result was too large to send to this assistant.") }
        return .error("The result was too large to send to this assistant (\(images) image\(images == 1 ? "" : "s")). "
            + "Capture less: one window, or a smaller image (max_image_dimension on get_desktop_state).")
    }

    #if os(macOS)
    nonisolated static func consoleUnavailable(_ session: [String: Any]? = CGSessionCopyCurrentDictionary() as? [String: Any]) -> Bool {
        guard session?["kCGSSessionOnConsoleKey"] as? Bool == true else { return true }
        return session?["CGSSessionScreenIsLocked"] as? Bool == true
    }
    #endif

    /// The screen locked or unlocked: the Mac app that runs the Mac tools tells the server, so the iPhone's
    /// cards that need someone here say "Unlock your Mac to continue" and carry on once it's unlocked.
    func screenLockChanged(_ locked: Bool) {
        screenLocked = locked
        if desktopAllowed { macHost?.lockDesktop(locked) }
        guard macHost != nil, state == .connected, let connection else { return }
        Task { try? await connection.macSetLocked(locked) }
    }

    /// The Mac is going to sleep. The Mac running the assistant tells it first, so running replies pause and
    /// the other devices hear it's asleep; macOS waits for the notice's handlers only briefly.
    func systemWillSleep() {
        if thisDeviceIsHost, let connection { Task { try? await connection.systemSleep(waking: false) } }
        guard isHosted, state != .dozing else { return }
        dozeInsteadOfKnocking()
    }

    /// The Mac woke: the Mac running the assistant says so, so paused replies carry on.
    func systemDidWake() {
        guard thisDeviceIsHost else { return }
        Task {
            // The connection may be coming back after the sleep: wait for it (up to two minutes).
            for _ in 0..<120 {
                if state == .connected, let connection, (try? await connection.systemSleep(waking: true)) != nil { return }
                try? await Task.sleep(nanoseconds: 1_000_000_000)
            }
        }
    }

    private func runLoop(_ g: Int) async {
        // A connect can't always be cancelled midway (a relay attempt runs to its end), so a loop that's been
        // superseded by a newer start or a stop checks before it touches anything.
        func current() -> Bool { g == generation && !stopped && !Task.isCancelled }
        // The server moved and this device can't follow it: say so (it's remembered), and don't knock on the old one.
        if credentials.moved == true {
            state = .offline(.serverMoved)
            return
        }
        if credentials.deleted == true {
            state = .offline(.assistantDeleted)
            return
        }
        var delay: UInt64 = firstRetryDelay
        // The first try is as the start was asked for; every retry after it is automatic.
        var automatic = startIsAutomatic
        startIsAutomatic = false
        while current() {
            /// Set after a failure that waits longer than the usual backoff (noTurn).
            var wait: TimeInterval?
            // A wake stays quiet, and an error stays up (not "connecting") while it's tried again, so the banner
            // and its Retry don't come and go with each try.
            if wakingSince == nil, !state.isOffline { state = .connecting }
            var conn: Connection?
            defer { automatic = true }
            do {
                lastConnectWasAutomatic = automatic
                attempting = true
                let c: Connection
                let began = Date()
                Self.log.notice("connect attempt automatic=\(automatic, privacy: .public)")
                do {
                    if let dial { c = try await dial() } else { c = try await connectToBestEndpoint(automatic: automatic) }
                } catch {
                    if g == generation { attempting = false }
                    Self.log.error("connect failed after \(Date().timeIntervalSince(began), format: .fixed(precision: 1), privacy: .public)s: \(String(describing: error), privacy: .public)")
                    throw error
                }
                Self.log.notice("connected in \(Date().timeIntervalSince(began), format: .fixed(precision: 1), privacy: .public)s relayed=\(c.isRelayed, privacy: .public)")
                if g == generation { attempting = false }
                conn = c
                guard current() else { c.close(); return }
                connection = c
                #if os(iOS)
                // A resumed socket can open but never answer sync. Release its pending
                // calls so this loop can retry. Only this attempt owns this socket.
                let resumeDeadline = lastSeq > 0 ? Task { @MainActor in
                    try await Task.sleep(nanoseconds: 15_000_000_000)
                    guard !Task.isCancelled, self.generation == g, self.connection === c else { return }
                    Self.log.notice("resume sync timed out")
                    c.close()
                } : nil
                defer { resumeDeadline?.cancel() }
                #endif
                // In with a pass that has expired (within its grace): the assistant gives it back unrenewed and
                // serves nothing until it's renewed here, so that comes first.
                let renewFirst = c.isRelayed && credentials.relay.map { $0.passExpired(now: clock().timeIntervalSince1970) || c.relayPass == $0.pass } == true
                keepRenewedPass(from: c)
                if renewFirst, let relay = credentials.relay { try await renewExpiredPass(over: c, relay: relay) }
                delay = firstRetryDelay
                do {
                    try await synchronize(c)
                } catch ConnectionError.rpc(code: RelayPassErrors.expired, _) where !renewFirst && c.isRelayed && credentials.relay != nil {
                    // The assistant's clock says the pass expired and ours didn't: renew it now, then go on.
                    try await renewExpiredPass(over: c, relay: credentials.relay!)
                    try await synchronize(c)
                }
                if macHost != nil, registersMac {
                    if desktopAllowed { macHost?.lockDesktop(screenLocked) }
                    try await c.macRegister(tools: macTools)
                    if screenLocked { try? await c.macSetLocked(true) } // locked while it was away
                }
                guard current() else { c.close(); return }
                #if os(iOS)
                resumeDeadline?.cancel()
                #endif
                state = .connected
                transcriptRevision += 1
                reconcileActivities?(nil)
                noTurnAttempts = 0
                wakingSince = nil
                settleWakeWaiters(.success(c))
                sendOpenedIfPending()
                rewatchBrowsers(c)
                Task { await loadPromisesFinding() }
                Task {
                    if let params = pushParams() { try? await c.setPushToken(params) }
                    await enrollInRelayIfNeeded(c)
                    await attestWithRelayIfNeeded()
                    await checkAssistantBanned(c)
                    await checkAccount(c)
                }
                for await env in c.events {
                    guard current() else { break }
                    apply(env)
                }
                // events ended: the connection closed (the assistant may have said it's going to sleep)
                Self.log.notice("connection ended: \(String(describing: c.closeReason), privacy: .public)")
                if c.closeReason == .sleeping { throw ConnectionError.sleeping }
                // Closed cleanly: not connected any more, from now, not after the backoff (a send in between
                // would otherwise go to a closed connection while the app still says it's connected).
                guard current() else { return }
                connection = nil
                if wakingSince == nil { state = .connecting }
            } catch let e as ConnectionError {
                guard current() else { conn?.close(); return }
                remember(e)
                // A hosted machine: nothing retries, the person's next action wakes it. A Mac: retried until it wakes.
                if e == .sleeping { if isHosted { return doze(goodnight: true) } else { macAsleep = true } }
                if !wakeIsQuiet(e) { state = .offline(e) }
                if e == .assistantDeleted { return deletedWithAccount() } // remembered, as the goodbye
                if e == .noTurn {
                    // No TURN today (a limit, or the relay couldn't mint it), and STUN alone didn't connect: a
                    // limit lifts only with the next day or month, so wait long; a new network tries at once.
                    wait = noTurnDelay(noTurnAttempts)
                    noTurnAttempts += 1
                }
                if e.stopsRetrying {
                    connection = nil
                    return // reconnecting won't help; the app shows the error (and offers re-pairing if that's it)
                }
            } catch {
                guard current() else { conn?.close(); return }
                let e = ConnectionError.unreachable(error.localizedDescription)
                if !wakeIsQuiet(e) { state = .offline(e) }
            }
            guard current() else { conn?.close(); return }
            connection = nil
            if let wait {
                try? await Task.sleep(nanoseconds: UInt64(wait * 1_000_000_000))
                // A hosted assistant: after the wait, doze (a Mac watches) rather than knock again; the
                // assistant being up anyway, or the person, brings the next try.
                if isHosted, current() { return doze(goodnight: false) }
                continue
            }
            try? await Task.sleep(nanoseconds: delay * 1_000_000_000)
            delay = min(delay * 2, 30)
        }
    }

    /// Direct, and a moment later the relay too (Routing). The relay client (this device's key) is made only when the relay
    /// is tried, so a Keychain that won't give the key up never stands in the way of the direct route.
    /// `automatic`: nobody asked for this connect (a retry, the watch, a network change): no TURN.
    private func connectToBestEndpoint(automatic: Bool) async throws -> Connection {
        let hello = relayHello ?? .thisDevice
        return try await Routing.connect(endpoints: credentials.endpoints, relay: credentials.relay, now: clock().timeIntervalSince1970,
                                         direct: { endpoint, timeout in
            let conn = Connection(endpoint: endpoint)
            try await conn.open(timeout: timeout)
            return conn
        }, relay: { [weak self] relay in
            guard let client = try await self?.loadRelayClient() else { throw RelayError.closed("no device key") }
            // Waiting for the person to confirm an email (design §4): the relay isn't asked meanwhile.
            if await self?.relayNeedsSignIn != nil { throw RelayError.refused(AttestError.limit.code) }
            do {
                let c = try await client.connect(relay, hello: hello, automatic: automatic)
                await self?.relayAccepted()
                if let budget = c.hostedBudget { await self?.noteBudget(budget) }
                return c
            } catch RelayError.refused(let code) {
                await self?.noteRelayRefusal(code, relay: relay.relayURL)
                // Hosted and the relay forgot the aid (deleted with its account, the goodbye missed while
                // offline): the same as the goodbye.
                if code == "unknown_assistant", let s = self, await s.onHostedAssistant { throw ConnectionError.assistantDeleted }
                // Hosted: there's no home network to fall back on, so no "away from home" in what's said.
                if AttestError.homeOnlyCodes.contains(code), let s = self, await s.onHostedAssistant {
                    throw ConnectionError.relayUnreachable(await s.homeOnlyMessage)
                }
                throw RelayError.refused(code)
            }
        }, close: { $0.close() })
    }

    /// The relay client, made from this device's key the first time.
    private func loadRelayClient() throws -> RelayClient {
        if let relayClient { return relayClient }
        let client = try RelayClient(identity: DeviceIdentity.load())
        relayClient = client
        return client
    }

    /// After (re)connecting: verify the server, then catch up with sync.since, or reload everything.
    private func synchronize(_ conn: Connection) async throws {
        let info = try await conn.serverInfo()
        guard info.serverId == credentials.serverId else { throw ConnectionError.serverIdentityChanged }
        self.info = info
        refreshAddresses(from: info)
        learnGatewayURL(from: info)
        // Asked together, taken in this order. Live-only events first: read again on every connect (absent on
        // servers from before moves).
        async let migrationNow = try? conn.migrationStatus()
        // Live browsers too: their opened/closed events aren't replayed, so one that closed while this device was
        // away (a worker's, once it finished) stayed in the list, showing its last frame.
        async let browsersNow = try? conn.browsers()
        async let ideasNow = try? conn.ideas()
        async let trainingNow = try? conn.trainingState() // refused for a guest, absent on servers from before it
        let since = lastSeq > 0 ? lastSeq : Int.max / 2 // from nothing: just learn the current seq
        async let missed = conn.sync(since: since)
        migration = await migrationNow
        if let open = await browsersNow { adoptBrowsers(open) }
        // Before "connected", so the chat's own suggestions don't show for a moment; what was missed goes on top.
        if let list = await ideasNow { setIdeas(list) }
        training = await trainingNow
        let r = try await missed
        try Task.checkCancellation()
        if let watchedWorker { try? await conn.watchWorker(watchedWorker) }

        // Only a complete snapshot can serve as the base for a later replay.
        if lastSeq > 0, !r.resync {
            replay(r)
            return
        }
        let snapshotSeq = r.seq
        lastSeq = 0
        async let chats = conn.chats(includeArchived: true)
        async let approvals = conn.approvals()
        async let devices = conn.devices()
        async let schedules = conn.schedules()
        async let tracking = conn.tracking()
        async let accounts = conn.accounts()
        async let connectors = conn.connectors()
        async let connections = try? conn.connections() // absent on servers from before connections
        async let feed = conn.feed()
        async let spaces = try? conn.spaces() // absent on servers from before Spaces
        async let workers = try? conn.workers() // absent on servers from before workers
        async let friends = try? conn.friends() // absent on servers from before Friends
        self.chats = sortChats(try await chats)
        self.allApprovals = try await approvals
        self.devices = try await devices
        self.schedules = try await schedules
        setTracking(try await tracking)
        let a = try await accounts
        self.accounts = a.accounts
        self.connectors = try await connectors
        #if os(macOS)
        if macHost != nil { MacMCP.shared.keep(assistant: credentials.serverId, ids: Set(self.connectors.map(\.id))) }
        #endif
        self.connections = await connections ?? []
        self.spaces = sortSpaces(await spaces ?? [])
        self.workers = sortWorkers(await workers ?? [])
        self.friends = sortFriends(await friends ?? [])
        for friendId in friendMessages.keys { try? await loadFriendMessages(friendId) }
        for friendId in friendConversations.keys { try? await loadFriendConversations(friendId) }
        let f = try await feed
        self.allFeedPosts = f.posts
        self.feedLastSeenAt = f.lastSeenAt
        try Task.checkCancellation()
        guard connection === conn else { throw ConnectionError.closed }
        lastSeq = snapshotSeq
        libraryRevision += 1
        // Visible transcripts reload on connection. Leave inactive ones until opened.
        let live = Set(self.chats.map(\.id)).union(self.workers.map(\.id))
        for id in loadedChats.union(messages.keys).subtracting(live) { forgetMessages(id) }
        saveCache()
    }

    /// Clients refresh the server's address list on every connect (design §4).
    /// Same server identity, token and pass; the old server's addresses go (a move names none: the device
    /// reconnects through the relay, which routes the aid to the new server, and learns direct addresses there).
    /// The Mac that hosted it pairs a device of its own there, through the relay, with the link it's given.
    private func moved(to addresses: [String], fingerprint: String) {
        if thisDeviceIsHost { return handOff() }
        // Without the relay route there's nowhere to go: remember it moved, and say so (pair again) from now on,
        // not "can't reach" once the old server is gone.
        if addresses.isEmpty, credentials.relay == nil {
            credentials.moved = true
            saveCredentials(credentials)
            generation += 1
            runTask?.cancel()
            connection?.close()
            connection = nil
            state = .offline(.serverMoved)
            return
        }
        if addresses != credentials.addresses {
            credentials.addresses = addresses
            credentials.fingerprint = fingerprint
            saveCredentials(credentials)
        }
        connection?.close() // a relay session with the old server, too
    }

    /// The assistant goes with its KrewBot account. Remembered, and said from now on (with a way to forget
    /// it), not retried as an assistant that can't be reached.
    private func deletedWithAccount() {
        credentials.deleted = true
        saveCredentials(credentials)
        generation += 1
        runTask?.cancel()
        connection?.close()
        connection = nil
        state = .offline(.assistantDeleted)
    }

    // MARK: - moving to the cloud

    /// "Move to the cloud" and "Start the move" (and Try again), from the Mac running the assistant only, with the
    /// account's device cap: the server signs the request, this app sends it with the account's token (the token never
    /// leaves the app) and hands the answer back.
    /// `storageQuotaBytes`: the plan's storage (the subscription's tier, Base without one), which the server checks
    /// only until the cloud has sent its own limits.
    public func startCloudMove(account: KrewBotAccount, maxDevices: MaxDevices, storageQuotaBytes: Int64? = nil) async throws {
        let cloud = try await serverCloud(for: account)
        let step = try await conn().cloudMoveStart(maxDevices: maxDevices, oh: account.accountHash, storageQuotaBytes: storageQuotaBytes)
        migration = step.status
        guard let send = step.send else { return }
        let answered = try await conn().cloudMoveAnswer(try await account.sendMove(send.move, key: send.key, serverCloud: cloud))
        migration = answered.status
        // Started over the cloud's limits: its signed abort goes the same way, before anything is copied.
        if let abort = answered.send, let answer = try? await account.sendMove(abort.move, key: abort.key, serverCloud: cloud) {
            migration = try await conn().cloudMoveAnswer(answer).status
        }
    }

    /// Stops it; a running attempt's signed abort is sent the same way (signed out, the cloud ends it at its expiry).
    public func cancelCloudMove(account: KrewBotAccount) async throws {
        let step = try await conn().cloudMoveCancel()
        migration = step.status
        guard let send = step.send, let cloud = try? await serverCloud(for: account),
              let answer = try? await account.sendMove(send.move, key: send.key, serverCloud: cloud) else { return }
        migration = try await conn().cloudMoveAnswer(answer).status
    }

    /// The paired server's accounts service (relay.status cloudUrl), checked against the one the account's token came
    /// from before anything is asked of the server: refused `signed_out` or `other_cloud`.
    func serverCloud(for account: KrewBotAccount) async throws -> String? {
        let cloud = try await conn().relayStatus().cloudUrl
        _ = try account.token(forServerCloud: cloud)
        return cloud
    }

    // MARK: - the app lock

    /// The app lock covers the app (SecurityViews' AppLock sets it): it starts locked.
    public var appLockEngaged = true
    /// When the app went to the background: the lock engages again `appLock.afterMinutes` after it (0: every time).
    public var appLockBackgroundedAt: Date?
    /// Behind the app lock: a passcode is set and the app isn't unlocked, or it's back from the background long
    /// enough to lock again (so an action handed over as it opens waits for the lock, not races it).
    public var isAppLocked: Bool {
        guard info?.passcode?.set == true else { return false }
        return appLockEngaged || appLockDue()
    }
    /// Back from the background for at least `appLock.afterMinutes` as of `now`.
    public func appLockDue(now: Date = Date()) -> Bool {
        guard let at = appLockBackgroundedAt else { return false }
        return now.timeIntervalSince(at) >= Double((info?.appLock?.afterMinutes ?? 5) * 60)
    }
    /// The app was left (the background; on the Mac also its window closed or another app in front): the lock's
    /// time starts, unless it already runs.
    public func appLockLeft(now: Date = Date()) {
        appLockBackgroundedAt = appLockBackgroundedAt ?? now
    }
    /// Back in the app: the lock engages if it's due, and its time stops.
    public func appLockReturned(now: Date = Date()) {
        if appLockDue(now: now) { appLockEngaged = true }
        appLockBackgroundedAt = nil
    }
    /// Unlocked with the passcode or Face ID / Touch ID: neither locked nor due until the app is left again (Mac
    /// Quick Ask unlocks with no window to come back to, so nothing else would stop the time).
    public func appUnlocked() {
        appLockEngaged = false
        appLockBackgroundedAt = nil
    }

    // MARK: - the host Mac after a move

    /// Moving this Mac's own device to the new server failed for good (shown with Retry); nil otherwise.
    public private(set) var handoffError: String?
    /// The handoff is being tried (or retried with the backoff).
    public private(set) var handingOff = false
    private var handoffTask: Task<Void, Never>?
    /// Tests: the first wait between handoff tries (doubling up to a minute).
    var handoffDelay: TimeInterval = 2

    /// Retry on the handoff's error.
    public func retryHandoff() {
        handoffError = nil
        handOff()
    }

    /// The Mac that hosted the server pairs a device of its own on the new one, through the relay, with the link
    /// the old server gives it; tried again with a backoff (the new server may still be starting) until the
    /// link's ticket runs out, then an error with Retry.
    private func handOff() {
        guard handoffTask == nil else { return }
        let hello = relayHello ?? .thisDevice
        handingOff = true
        handoffTask = Task { [weak self] in
            guard let self else { return }
            defer {
                self.handoffTask = nil
                self.handingOff = false
            }
            var delay = self.handoffDelay
            var until: Date?
            var last: Error = ConnectionError.unreachable("Not connected")
            while !Task.isCancelled, !self.stopped {
                do {
                    let c = try await self.conn().migrationConnectCredentials()
                    let creds: ServerCredentials
                    if let j = c.join, let url = URL(string: j.relayUrl) {
                        // Moved to the cloud: joined through the owner's KrewBot account, this Mac's Apple sign-in and chain.
                        let account = KrewBotAccount.shared
                        let proof = try await account.joinProof(aid: j.aid)
                        creds = try await AccountJoin.relayJoin(relayURL: url, aid: j.aid, key: j.key, oh: j.oh, proof: proof, hello: hello,
                                                                tok: account.tokenId, voucher: { did in try await account.voucher(did: did) })
                    } else {
                        let link = try PairingLink(link: c.link ?? "")
                        until = until ?? link.ticketExpiry ?? Date().addingTimeInterval(self.handoffWindow)
                        creds = try await Pairing.pair(link, deviceName: hello.name, platform: hello.platform, relayClient: self.relayClient)
                    }
                    // Moved to the cloud: this Mac keeps a read-only local copy for 7 days.
                    if self.migration?.isCloud == true, let until = self.migration?.localCopyUntil { LocalCopy.until = until }
                    self.onHandoff?(creds)
                    return
                } catch where Self.handoffGivesUp(on: error) {
                    last = error
                    break // spent or refused: the same link won't do better
                } catch {
                    last = error
                }
                let deadline = until ?? Date().addingTimeInterval(self.handoffWindow)
                if until == nil { until = deadline }
                guard Date().addingTimeInterval(delay) < deadline else { break }
                try? await Task.sleep(nanoseconds: UInt64(delay * 1_000_000_000))
                delay = min(delay * 2, 60)
            }
            guard !Task.isCancelled, !self.stopped else { return }
            // The connection's reason when there is one; a pairing code's words would point the wrong way.
            let why = (last as? ConnectionError).map { " " + self.describe($0) } ?? ""
            let name = self.info?.assistantName ?? self.credentials.name
            // A move to the cloud has no server the person sees: past Retry, support's address.
            self.handoffError = self.migration?.isCloud == true
                ? "This Mac couldn't connect to \(name) in the cloud yet. Retry. If it keeps failing, write to \(AttestError.supportContact)."
                : "This Mac couldn't join \(name) on its new server.\(why) Retry, or pair this Mac from the new server instead."
        }
    }

    /// How long a handoff is retried when its link's expiry isn't known (the move's ticket lasts 10 minutes).
    var handoffWindow: TimeInterval = 600

    /// Each relay connection brings a fresh pass (30 days from now): keep it, or the one from pairing runs out.
    private func keepRenewedPass(from conn: Connection) {
        guard let pass = conn.relayPass, var relay = credentials.relay, relay.pass != pass else { return }
        relay.pass = pass
        credentials.relay = relay
        // A test relay on this machine: as with loopback addresses, nothing to keep in the Keychain.
        if !["127.0.0.1", "localhost"].contains(relay.relayURL.host ?? "") { saveCredentials(credentials) }
    }

    /// A device paired before its server joined the relay gets the relay route quietly (approved 2026-11-12,
    /// "relay.enroll"): over its direct connection it gives its relay key, with a proof that it holds it, and
    /// keeps the route and pass it gets back, pinned to the key whose ID is the aid. A device that has the
    /// route renews its pass the same way, over any connection, once it runs out within 7 days: a
    /// device that only ever connects directly would otherwise find it expired the day it needs the relay. Nothing
    /// is shown if it can't (yet): it's asked again next time.
    func enrollInRelayIfNeeded(_ conn: Connection) async {
        guard !thisDeviceIsHost, let deviceId = credentials.deviceId ?? credentials.relay?.deviceId, !deviceId.isEmpty else { return }
        if let relay = credentials.relay {
            guard relay.passNeedsRenewal(now: clock().timeIntervalSince1970) else { return }
            return await renewPass(over: conn, relay: relay, deviceId: deviceId)
        }
        guard !credentials.token.isEmpty, !conn.isRelayed,
              let status = try? await conn.relayStatus(), status.url != nil, status.registeredBy != nil || status.hosted == true,
              let identity = relayClient?.identity ?? (try? DeviceIdentity.load()),
              let proof = try? identity.proof(aid: status.aid, nonce: KeyProofNonce.enroll(deviceId: deviceId)),
              let route = try? await conn.relayEnroll(publicJWK: identity.signer.publicJWK, proof: proof),
              route.aid == status.aid, (try? route.key.keyId()) == route.aid, let url = URL(string: route.url), RelayClient.socketBase(url) != nil,
              credentials.relay == nil
        else { return }
        if relayClient == nil { relayClient = RelayClient(identity: identity) }
        credentials.relay = RelayCredentials(relayURL: url, aid: route.aid, assistantKey: route.key, pass: route.pass,
                                             deviceId: credentials.deviceId ?? "")
        // A test relay on this machine: as with loopback addresses, nothing to keep in the Keychain.
        if !["127.0.0.1", "localhost"].contains(url.host ?? "") { saveCredentials(credentials) }
        if state != .connected { startWatchingRelay() }
        // The relay route makes a push grant possible: send the address again with one.
        if relayPush != nil, pushAddress != nil, let params = pushParams() { try? await conn.setPushToken(params) }
    }

    /// relay.enroll again for a fresh pass: kept only when it's for the same assistant and key.
    private func renewPass(over conn: Connection, relay: RelayCredentials, deviceId: String) async {
        try? await renewPassOrThrow(over: conn, relay: relay, deviceId: deviceId)
    }

    /// The connection came in with an expired pass: renewed before anything else, or the connection fails
    /// (and is retried like any other).
    private func renewExpiredPass(over conn: Connection, relay: RelayCredentials) async throws {
        guard let deviceId = [credentials.deviceId, relay.deviceId].compactMap({ $0 }).first(where: { !$0.isEmpty })
        else { throw ConnectionError.unreachable("No device ID to renew the pass with") }
        try await renewPassOrThrow(over: conn, relay: relay, deviceId: deviceId)
    }

    private func renewPassOrThrow(over conn: Connection, relay: RelayCredentials, deviceId: String) async throws {
        let identity = try relayClient?.identity ?? DeviceIdentity.load()
        let proof = try identity.proof(aid: relay.aid, nonce: KeyProofNonce.enroll(deviceId: deviceId))
        let route = try await conn.relayEnroll(publicJWK: identity.signer.publicJWK, proof: proof)
        guard route.aid == relay.aid, route.key == relay.assistantKey, var now = credentials.relay, now.aid == relay.aid
        else { throw ConnectionError.unreachable("The pass came back for another assistant") }
        now.pass = route.pass
        credentials.relay = now
        if !["127.0.0.1", "localhost"].contains(now.relayURL.host ?? "") { saveCredentials(credentials) }
        // The push grant runs out with the old pass: send one for the new pass.
        resendPushToken()
    }

    /// Hosted credentials without a gateway: the gateway's address from the server's info, so a device
    /// past the monthly limit asks the gateway for a voucher rather than an email (design §4).
    private func learnGatewayURL(from info: ServerInfo) {
        guard info.hosted == true, var relay = credentials.relay, relay.gatewayURL == nil,
              let url = info.gatewayUrl.flatMap(URL.init(string:)).flatMap(RelayPairingLink.gatewayURL) else { return }
        relay.gatewayURL = url
        credentials.relay = relay
        if !["127.0.0.1", "localhost"].contains(relay.relayURL.host ?? "") { saveCredentials(credentials) }
    }

    private func refreshAddresses(from info: ServerInfo) {
        guard !credentials.token.isEmpty else { return } // relay only: there's no direct route to keep current
        let loopback = credentials.addresses.filter { $0.hasPrefix("ws://") }
        let fresh = loopback + info.addresses
        guard !info.addresses.isEmpty, fresh != credentials.addresses else { return }
        credentials.addresses = fresh
        if loopback.isEmpty { saveCredentials(credentials) }
    }

    // MARK: - events

    /// `replayed`: from the log (sync.since), whose numbering has holes where a finished reply's streaming
    /// updates were collapsed; live events are numbered without holes.
    func apply(_ env: EventEnvelope, replayed: Bool = false) {
        if let seq = env.seq {
            if seq <= lastSeq { return }
            // A live durable event went missing (e.g. dropped while the connection was backed up): fetch what's
            // missing rather than skip past it. The catch-up replays this one too.
            if !replayed, lastSeq > 0, seq > lastSeq + 1 {
                catchUp()
                return
            }
            lastSeq = seq
        }
        switch env.event {
        case .chatUpserted(let chat):
            if chats.first(where: { $0.id == chat.id })?.busy != chat.busy { reconcileActivities?(chat.id) }
            if let i = chats.firstIndex(where: { $0.id == chat.id }) { chats[i] = chat } else { chats.append(chat) }
            chats = sortChats(chats)
        case .chatDeleted(let id):
            reconcileActivities?(id)
            chats.removeAll { $0.id == id }
            forgetMessages(id)
        case .workerUpserted(let w):
            reconcileActivities?(nil)
            workers = sortWorkers(workers.filter { $0.id != w.id } + [w])
        case .workerDeleted(let id):
            reconcileActivities?(nil)
            forgetMessages(id)
            workers.removeAll { $0.id == id }
        case .messageUpserted(let m):
            if m.author == .agent, m.status == .streaming, let last = m.parts.last,
               case .tool = last, messages[m.chatId]?.last?.parts.count != m.parts.count {
                reconcileActivities?(m.chatId)
            }
            outboxSaw(m)
            usageResponse(m)
            upsert(m)
        case .partDelta(let chatId, let messageId, let partIndex, let offset, let text):
            if offset == 0 { reconcileActivities?(chatId) }
            guard var list = messages[chatId], let i = list.firstIndex(where: { $0.id == messageId }),
                  list[i].status == .streaming else { return }
            var parts = list[i].parts
            while parts.count <= partIndex { parts.append(.text(TextPart(text: ""))) }
            guard case .text(var t) = parts[partIndex], let joined = Self.appending(text, at: offset, to: t.text) else { return }
            t.text = joined
            parts[partIndex] = .text(t)
            list[i].parts = parts
            messages[chatId] = list
        case .approvalUpserted(let a):
            if let i = allApprovals.firstIndex(where: { $0.id == a.id }) { allApprovals[i] = a } else { allApprovals.insert(a, at: 0) }
        case .alwaysChanged(let list):
            alwaysChoices = list
        case .deviceUpserted(let d):
            if let i = devices.firstIndex(where: { $0.id == d.id }) { devices[i] = d } else { devices.append(d) }
        case .deviceRemoved(let id):
            devices.removeAll { $0.id == id }
        case .serverUpdated(let info):
            let friendsWereOn = friendsGate.on
            self.info = info
            // Friends turned on from another device: its list comes now (the server gave none while it was off).
            if friendsGate.on, !friendsWereOn { Task { try? await reloadFriends() } }
            refreshAddresses(from: info)  // e.g. the Tailscale address once the host signs in
        case .scheduleUpserted(let x):
            reconcileActivities?(nil)
            if let i = schedules.firstIndex(where: { $0.id == x.id }) { schedules[i] = x } else { schedules.append(x) }
        case .scheduleDeleted(let id):
            reconcileActivities?(nil)
            schedules.removeAll { $0.id == id }
        case .trackingUpserted(let x):
            upsertTracking(x)
        case .trackingDeleted(let id):
            trackingItems.removeAll { $0.id == id }
        case .accountUpserted(let x):
            if let i = accounts.firstIndex(where: { $0.id == x.id }) { accounts[i] = x } else { accounts.append(x) }
        case .accountRemoved(let id):
            accounts.removeAll { $0.id == id }
        case .feedUpserted(let p):
            upsertFeed(p)
        case .feedDeleted(let id):
            allFeedPosts.removeAll { $0.id == id }
        case .feedSeen(let at):
            feedLastSeenAt = at
        case .spaceUpserted(let s, _):
            spaces.removeAll { $0.name == s.name }
            spaces = sortSpaces(spaces + [s])
        case .spaceDeleted(let name):
            spaces.removeAll { $0.name == name }
        case .friendUpserted(let f):
            upsertFriend(f)
            // One of your invites may just have been opened: it's no longer waiting.
            if f.status == .friends, !openFriendInvites.isEmpty { Task { try? await loadFriendInvites() } }
        case .friendMessage(let m):
            upsertFriendMessage(m)
        case .friendConversation(let c):
            upsertConversation(c)
        case .ideaUpserted(let idea):
            upsertIdea(idea)
        case .ideaDeleted(let id):
            allIdeas.removeAll { $0.id == id }
        case .libraryChanged:
            libraryRevision += 1
        case .serverMoved(let addresses, let fingerprint):
            moved(to: addresses, fingerprint: fingerprint)
        case .serverDeleted:
            deletedWithAccount()
        case .migrationUpdated(let status):
            migration = status
        case .vaultChanged:
            vaultRevision += 1
        case .browserUpserted(let b):
            upsertBrowser(b)
        case .browserClosed(let id):
            if let b = browsers.first(where: { $0.id == id }) {
                let slot = frameSlots[id]
                finishedBrowsers[b.chatId] = FinishedBrowser(info: b, frame: slot?.picture ?? slot?.preview ?? slot?.frame,
                                                             closedAt: Int64(Date().timeIntervalSince1970 * 1000))
            }
            browsers.removeAll { $0.id == id }
            frameSlots[id]?.clear()
            pausedBrowsers.remove(id)
        case .browserPaused(let id):
            markPaused(id)
        case .browserFrame(let id, let data, let width, let height):
            if let jpeg = Data(base64Encoded: data) { receiveFrame(id, BrowserFrame(jpeg: jpeg, width: width, height: height)) }
        case .macCall(let callId, let tool, let args):
            guard let macHost, let conn = connection else { return }
            // Only what this assistant may use here (security #27), whatever the server asks.
            let allowed = macTools.contains(tool)
            let refused = MacToolResult.error("This Mac hasn't allowed \(assistantName) to use it.")
            Task {
                let result: MacToolResult
                if tool == "mac_cua" {
                    let needsScreen = ["run", "preview"].contains(args["op"]?.string ?? "")
                    if allowed && desktopAllowed && self.connection === conn && !(needsScreen && screenLocked) {
                        result = await macHost.desktop(owner: credentials.serverId, assistant: assistantName, args: args)
                    } else { result = refused }
                } else if tool == "mac_mcp" {
                    result = allowed ? await self.callMacServer(args) : refused
                } else { result = allowed ? await macHost.run(tool: tool, args: args) : refused }
                do { try await conn.macResult(result, callId: callId) } catch {
                    // Never silence: the server would wait out the call's timeout (two minutes for desktop actions).
                    if let fallback = Session.undeliverable(result, error) { try? await conn.macResult(fallback, callId: callId) }
                }
            }
        case .connectorUpserted(let c):
            upsertConnector(c)
        case .connectorRemoved(let id):
            connectors.removeAll { $0.id == id }
            #if os(macOS)
            if macHost != nil { MacMCP.shared.remove(assistant: credentials.serverId, id: id) }
            #endif
        case .connectionsChanged(let list):
            connections = list
        case .alert(let a):
            if friendsGate.showsAlert(a) { onAlert?(a) }
        case .approvalReminder(let a, let reason):
            if friendsGate.showsApproval(a) { onReminder?(a, reason) }
        case .unknown:
            break
        }
        if env.seq != nil { saveCacheSoon() }
    }

    private var catchingUp = false

    private func catchUp() {
        guard !catchingUp, let conn = connection else { return }
        catchingUp = true
        Task {
            defer { catchingUp = false }
            guard let r = try? await conn.sync(since: lastSeq) else { return }
            if r.resync {
                conn.close() // reconnecting reloads everything
                return
            }
            replay(r)
        }
    }

    /// Applies what the log has after `lastSeq`, then stands at its end (its last events may have been collapsed).
    private func replay(_ r: SyncResult) {
        for env in r.events { apply(env, replayed: true) }
        lastSeq = max(lastSeq, r.seq)
    }

    /// `current` with a streamed delta added at `offset` (UTF-16), or nil when it adds nothing: text this
    /// client already has (it loaded the message after the delta was sent), or a gap (the next update fills it).
    static func appending(_ text: String, at offset: Int?, to current: String) -> String? {
        let have = current.utf16.count
        guard let offset, offset != have else { return current + text }
        guard offset < have, offset + text.utf16.count > have,
              let rest = String(text.utf16.dropFirst(have - offset)) else { return nil }
        return current + rest
    }

    func upsert(_ m: Message) {
        guard loadedChats.contains(m.chatId) || messages[m.chatId] != nil else { return }
        var list = messages[m.chatId] ?? []
        if let i = list.firstIndex(where: { $0.id == m.id }) {
            list[i] = m.merged(over: list[i])
        } else {
            let i = list.firstIndex(where: { $0.id > m.id }) ?? list.endIndex
            list.insert(m, at: i)
        }
        messages[m.chatId] = list
    }

    private func sortChats(_ list: [Chat]) -> [Chat] {
        list.sorted { a, b in
            if a.kind != b.kind { return a.kind == .main }
            return a.lastActivityAt > b.lastActivityAt
        }
    }

    // MARK: - derived

    public var mainChat: Chat? { chats.first { $0.kind == .main } }
    public var sideChats: [Chat] { chats.filter { $0.kind == .side && !$0.archived } }
    public var archivedChats: [Chat] { chats.filter { $0.archived } }
    public var pendingApprovals: [Approval] { approvals.filter { $0.status == .pending } }
    public var unreadTotal: Int { chats.filter { !$0.archived }.reduce(0) { $0 + $1.unreadCount } }
    /// Connected, or dozing (which looks connected: anything that needs the connection wakes it).
    public var isConnected: Bool { state == .connected || state == .dozing }
    /// Paired only through the relay (a hosted assistant, or a device paired away from home).
    public var isRelayOnly: Bool { credentials.relayOnly }
    /// A gateway hosts the assistant (server.info `hosted`): no Tailscale or setup cards; its
    /// first device joins with Sign in with Apple, later ones too or with Add device.
    public var isHosted: Bool { hostedForTests ?? (info?.hosted == true) }
    /// Tests: hosted or not, whatever the test server says (UI tests: UITestServer.isPlan).
    public var hostedForTests: Bool?
    /// Where the assistant runs, for errors worded by route.
    public var place: AssistantPlace {
        if thisDeviceIsHost { return .thisMac }
        if isHosted { return .hosted }
        if isRelayOnly { return .relayOnly }
        guard let info else { return .unknown }
        return info.headless ? .server : .mac
    }
    /// A connection error as this device shows it: worded for where the assistant runs, with its name.
    public func describe(_ e: ConnectionError) -> String {
        if macAsleep, !e.needsPairing { return Self.macAsleepText }
        // Apple or the relay asked to wait: nothing to do, and no "away from home" for a hosted assistant (item 19).
        if relayTryLater, !e.needsPairing { return finishesByItselfMessage }
        return e.message(place: place, name: info?.assistantName ?? credentials.name)
    }
    /// Pair again for this error: not while Apple or the relay asked to wait (it finishes by itself), unless the
    /// error itself needs pairing.
    public func offersPairAgain(_ e: ConnectionError) -> Bool { !relayTryLater || e.needsPairing }
    /// A card that needs someone at the Mac, on another device, while its screen is locked.
    public static let unlockMacText = "Unlock your Mac to continue."
    /// That line when it applies: the Mac that runs the Mac tools is locked, and this isn't it.
    public var unlockMacNote: String? { info?.macLocked == true && macHost == nil ? Self.unlockMacText : nil }
    public static let macAsleepText = "Your Mac is asleep. Wake it to carry on: open the lid or press a key."
    public var thisDeviceIsHost: Bool { credentials.addresses.contains { $0.hasPrefix("ws://127.0.0.1") } }
    /// The server's rules (design §4): a Mac can add devices to any server, a hosted one too (its
    /// first device joined with Sign in with Apple, later ones sign in too or are added here, through the relay).
    public var canPairDevices: Bool {
        #if os(macOS)
        true
        #else
        false
        #endif
    }
    /// Whether a device in the list is this one.
    public func isThisDevice(_ d: Device) -> Bool {
        if let id = credentials.deviceId { return d.id == id }
        return thisDeviceIsHost && d.isHost
    }
    public var phoneConnected: Bool { devices.contains { $0.platform == .iphone && $0.connected } }
    /// This device is a guest on a hosted assistant: it uses everything, but adds no devices, removes no one,
    /// doesn't rename or erase the assistant; it can leave.
    public var isGuestHere: Bool { devices.first(where: isThisDevice)?.isGuest == true }
    /// You own this assistant (security #27): this Mac's own, or a hosted one this device is the owner on.
    public var ownsAssistant: Bool {
        thisDeviceIsHost || (isHosted && devices.first(where: isThisDevice).map { !$0.isGuest } == true)
    }
    /// What this Mac lets this assistant use (MacUse); `macUseChanged` makes views read it again.
    public var macUse: MacUse {
        _ = macUseChanged
        return MacUse(serverId: credentials.serverId, owned: ownsAssistant)
    }
    private var macUseChanged = 0
    /// The Mac tools this assistant gets from this Mac.
    public var desktopGate: DesktopGate {
        let local = thisDeviceIsHost && !onHostedAssistant
        return DesktopGate(enabled: AlphaFeatures.isListedOn("cua", in: info), guest: isGuestHere,
                           authorized: macHost != nil && macUse.allowed && (local || macUse.desktop))
    }
    public var desktopOn: Bool { desktopGate.shows(.setup) }
    public var desktopAllowed: Bool { desktopGate.shows(.driver) }
    var macTools: [String] {
        let tools = macHost.map { macUse.tools($0.availableTools) } ?? []
        return desktopAllowed ? tools + ["mac_cua"] : tools
    }

    public func setDesktopAllowed(_ allowed: Bool) async throws {
        guard desktopOn, macHost != nil else { return }
        if !thisDeviceIsHost || onHostedAssistant { macUse.desktop = allowed }
        macUseChanged += 1
        if !allowed { macHost?.revokeDesktop(credentials.serverId) }
        else { macHost?.lockDesktop(screenLocked) }
        if isConnected { try await conn().macRegister(tools: macTools) }
    }

    public func desktopControl(_ action: String, device: String? = nil, task: String? = nil) async throws -> DesktopState {
        try await conn().call("cua.control", DesktopControl(action: action, deviceId: device, task: task), as: DesktopState.self)
    }
    /// A guest's Mac registers only once it's let the assistant use it (UX review item 15); any other registers, with
    /// no tools while it isn't allowed, so the chat can say so.
    private var registersMac: Bool { !isGuestHere || macUse.allowed }
    /// Messages is on for this assistant here.
    public var messagesOn: Bool { macHost?.messagesReadable == true && macUse.messages && macUse.allowed }
    var assistantName: String { info?.assistantName ?? credentials.name }

    // MARK: - actions (need a connection)

    /// Attachments and Library files go over plain HTTP on the direct route, and on file channels of their
    /// own through the relay (ChannelFiles), which has no HTTP.
    private enum FileRoute { case http(Endpoint), relay(Connection) }
    private func fileRoute() async throws -> FileRoute {
        let c = try await conn()
        return c.endpoint.map(FileRoute.http) ?? .relay(c)
    }

    /// The connection for a call. Dozing, the call wakes the assistant and waits for the connection (up to
    /// the wake's grace) instead of failing. While a connect is under way (`connecting`: the app came back to the
    /// front), and for a hosted assistant also while it's being woken (`offline` with an error its waking fixes:
    /// the relay answered `asleep`), the call waits for the connection too, up to the wake's grace, as a sent
    /// message does (production 2026-11-23: a model picked as the iPhone came back failed with "Not connected").
    /// Nothing waits when nothing will connect: pairing needed, or a refusal that stops retrying.
    /// `waiting`: waits at most that long (a voice call's answer), dozing too; past it, the call gives up and isn't made.
    private func conn(waiting: TimeInterval? = nil) async throws -> Connection {
        if let connection, state == .connected { return connection }
        guard !stopped else { throw ConnectionError.unreachable("Not connected") }
        // A voice answer past its wait for a hosted assistant waking: said as such, not "Can't reach".
        let timedOut: Error = waiting != nil && isHosted ? AssistantStillWaking()
            : ConnectionError.unreachable(isHosted ? Self.couldntStartText : "Not connected")
        switch state {
        case .dozing:
            if let waiting { return try await connectedNow(within: waiting, timedOut: timedOut) }
            wake()
            return try await withCheckedThrowingContinuation { wakeWaiters[UUID()] = $0 }
        case .connecting:
            break
        case .offline(let e) where isHosted && e.assistantWakingFixes:
            break
        case .offline, .connected:
            throw ConnectionError.unreachable("Not connected")
        }
        return try await connectedNow(within: min(wakeGraceNow, waiting ?? wakeGraceNow), timedOut: timedOut)
    }

    /// The connection, waiting for it whatever the state (connecting, offline, dozing: woken), until it's
    /// made, a wake gives up, or the device needs pairing again.
    /// `within`: gives up after that long, with `timedOut`.
    func connectedNow(within: TimeInterval? = nil, timedOut: Error = ConnectionError.unreachable(Connection.timedOut)) async throws -> Connection {
        if let connection, state == .connected { return connection }
        guard !stopped else { throw ConnectionError.unreachable("Not connected") }
        switch state {
        case .dozing: wake()
        case .offline(let e):
            if e.needsPairing { throw e }
            retryNow() // now, not after the backoff
        case .connecting, .connected: break
        }
        let id = UUID()
        if let within {
            Task { [weak self] in
                try? await Task.sleep(nanoseconds: UInt64(within * 1_000_000_000))
                self?.wakeWaiters.removeValue(forKey: id)?.resume(throwing: timedOut)
            }
        }
        return try await withCheckedThrowingContinuation { wakeWaiters[id] = $0 }
    }

    private func forgetMessages(_ id: String) {
        loadedChats.remove(id)
        messages[id] = nil
        hasMoreMessages[id] = nil
    }

    public func loadMessages(_ chatId: String) async throws {
        loadedChats.insert(chatId)
        let r = try await conn().messages(chatId)
        try Task.checkCancellation()
        guard loadedChats.contains(chatId) else { throw CancellationError() }
        for m in r.messages where m.clientMsgId != nil { outboxSaw(m) }
        // Events keep arriving while the list is on its way, and may be applied before or after it: keep
        // what they brought (replies streamed further, messages newer than the list).
        let had = messages[chatId] ?? []
        let known = Dictionary(had.map { ($0.id, $0) }, uniquingKeysWith: { a, _ in a })
        let last = r.messages.last?.id ?? ""
        // Older ones already here stay: reloading (a reconnect) must never shrink the list, or the chat, kept
        // at its end, is left scrolled past the content and shows nothing (seen on the Mac). Only when the new
        // page reaches back to what's here, though: after a long time away it starts afresh rather than leave a gap.
        let older = r.messages.first.map { first in had.contains { $0.id >= first.id } ? had.filter { $0.id < first.id } : [] } ?? []
        messages[chatId] = older + r.messages.map { m in known[m.id].map { m.merged(over: $0) } ?? m } + had.filter { $0.id > last }
        if older.isEmpty { hasMoreMessages[chatId] = r.hasMore }
    }

    public func loadOlderMessages(_ chatId: String) async throws {
        guard let first = messages[chatId]?.first else { return }
        let r = try await conn().messages(chatId, before: first.id)
        try Task.checkCancellation()
        guard messages[chatId]?.first?.id == first.id else { return }
        messages[chatId] = r.messages + (messages[chatId] ?? [])
        hasMoreMessages[chatId] = r.hasMore
    }

    @discardableResult
    public func send(_ text: String, in chatId: String, attachments: [Attachment] = [], clientMsgId: String? = nil, onCall: Bool = false) async throws -> Message {
        let message = try await conn().send(chatId, text: text, attachmentIds: attachments.map(\.id), clientMsgId: clientMsgId, via: onCall ? "call" : nil)
        usageSent(message)
        return message
    }

    /// `progress`: how far it's got, 0 to 1 (from any thread). A busy assistant (429) is asked again; a dropped
    /// connection says so in plain words.
    /// A photo is first made one the model can be shown (PhotoPrep): every way a picture is added comes through here.
    public func upload(data: Data, name: String, mime: String, progress: TransferProgress? = nil) async throws -> Attachment {
        let photo = await Task.detached(priority: .userInitiated) { PhotoPrep.prepared(data: data, name: name, mime: mime) }.value
        let (data, name, mime) = (photo.data, photo.name, photo.mime)
        return try await transfer(upload: true) {
            switch try await fileRoute() {
            case .http(let endpoint): try await AttachmentUploader.upload(data: data, name: name, mime: mime, endpoint: endpoint, progress: progress)
            case .relay(let c): try await c.relayUpload(data, name: name, mime: mime, progress: progress)
            }
        }
    }

    /// A file transfer: asked again while the assistant is busy, and a drop worded for a file.
    private func transfer<T>(upload: Bool, _ body: () async throws -> T) async throws -> T {
        do {
            return try await Transfers.retryingBusy(body)
        } catch ConnectionError.closed {
            throw ConnectionError.rpc(code: 0, message: upload ? "The connection dropped while sending the file. Try again."
                                                                : "The connection dropped while getting the file. Try again.")
        }
    }

    public func attachmentURLRequest(_ id: String) -> URLRequest? {
        guard let endpoint = connection?.endpoint ?? credentials.endpoints.first else { return nil }
        var r = URLRequest(url: endpoint.httpBase.appendingPathComponent("attachments/\(id)"))
        r.setValue("Bearer \(endpoint.token)", forHTTPHeaderField: "Authorization")
        return r
    }

    public func fetchAttachment(_ id: String) async throws -> Data {
        try await transfer(upload: false) {
            switch try await fileRoute() {
            case .http(let endpoint): try await AttachmentUploader.download(id: id, endpoint: endpoint)
            case .relay(let c): try await c.relayDownload("attachment", id: id, notFound: "Attachment not found")
            }
        }
    }

    public func createChat(title: String? = nil) async throws -> Chat {
        let chat = try await conn().createChat(title: title)
        usageChat(chat.id, created: true)
        return chat
    }
    public func rename(_ chatId: String, to title: String) async throws { _ = try await conn().renameChat(chatId, title: title) }
    public func archive(_ chatId: String, _ archived: Bool = true) async throws { _ = try await conn().archiveChat(chatId, archived: archived) }
    public func delete(_ chatId: String) async throws { try await conn().deleteChat(chatId) }
    /// Start fresh in the main chat: the assistant no longer keeps what came before in mind; the messages stay.
    public func startFresh() async throws { try await conn().startFresh() }
    public func markRead(_ chatId: String, through: String? = nil) async {
        guard chats.first(where: { $0.id == chatId })?.unreadCount ?? 0 > 0 else { return }
        guard !Task.isCancelled, let last = through ?? messages[chatId]?.last?.id else { return }
        _ = try? await conn().markRead(chatId, through: last)
    }
    public func cancel(_ chatId: String) async throws { _ = try await conn().cancelTurn(chatId) }
    public func search(_ q: String) async throws -> [SearchHit] { try await conn().search(q) }
    /// One tap, from any device (permissions model of 2026-11-15): Ask-only approvals don't ask for the passcode.
    /// `fullAccess`: approve by turning full access on (only for an approval that offersFullAccess).
    /// `always`: Always allow, so this kind and scope stop asking (only for an approval that offersAlways).
    /// `text`: an editable card's text as the user left it (a drafted answer to a friend).
    /// `details`: approve and let the form's details go in forms on any site (only for an approval that offersDetails).
    /// `within` (a voice call's answer): the wait for the connection (a dozing assistant woken) and then the call
    /// once connected may each take that long. Past the first, the connection's error (a hosted assistant:
    /// AssistantStillWaking) and nothing is sent. Past the second, or the connection lost with the answer on its way,
    /// the answer is withdrawn (`withdrawLate`, half as long again in all) so it never takes effect, and the error
    /// (RelayError.refused("timeout"), the connection's) only once the server said so (a server without
    /// approvals.withdraw: at once, as before). The assistant's own refusal (ConnectionError.rpc) is thrown as is.
    public func decide(_ approvalId: Int, approve: Bool, fullAccess: Bool = false, always: Bool = false, text: String? = nil,
                       details: Bool = false, within: TimeInterval? = nil) async throws {
        let c = try await conn(waiting: within)
        let answerId = within != nil ? UUID().uuidString : nil
        let late = decideLatency
        let slowReply = decideReplyLatency
        let call = {
            if late > 0 { try await Task.sleep(nanoseconds: UInt64(late * 1_000_000_000)) }
            _ = try await c.decide(approvalId, approve: approve, fullAccess: fullAccess ? true : nil, always: always ? true : nil, text: text,
                                   details: details ? true : nil, answerId: answerId)
            if slowReply > 0 {
                try await Task.sleep(nanoseconds: UInt64(slowReply * 1_000_000_000))
                if let lost = c.closeReason { throw lost } // the reply was lost with the connection
            }
        }
        guard let within, let answerId else { return try await call() }
        do {
            try await Self.within(within, call)
        } catch {
            if case .rpc? = error as? ConnectionError { throw error } // the assistant's answer: as it said
            // No answer in time, or the connection lost on the way: it may still get there.
            let now = try await Self.withdrawLate(within / 2, retry: { [weak self] in self?.reconnect() }) { [weak self] in
                guard let self else { throw ConnectionError.closed }
                return try await self.conn(waiting: within).withdraw(approvalId, answerId: answerId)
            }
            // Decided after all (this answer, or another): the call says so from the approval's status. As asked: done
            // (its event may have been lost with the connection).
            if let now, let i = allApprovals.firstIndex(where: { $0.id == now.id }) { allApprovals[i] = now }
            if let done = now?.status, approve ? done == .approved || done == .used : done == .rejected { return }
            throw error
        }
    }

    /// Tests: a slow link, the decide reaches the server this many seconds late.
    var decideLatency: TimeInterval = 0
    /// Tests: a slow link, the decide's reply comes back this many seconds late (lost if the connection closes meanwhile).
    var decideReplyLatency: TimeInterval = 0

    /// A decide that didn't answer in time, withdrawn so it never takes effect if it still gets there: `withdraw`,
    /// up to `tries` times, `seconds` each, `retry` before each (a connection that stopped answering is checked and
    /// replaced). The approval as the server has it once it answers (pending: withdrawn; decided: it got there, or
    /// another answer did); nil from a server without approvals.withdraw (can't be withdrawn: as before). No answer:
    /// AnswerUnconfirmed (whether it got there isn't known).
    static func withdrawLate(_ seconds: TimeInterval, tries: Int = 2, retry: () -> Void,
                             _ withdraw: @escaping () async throws -> Approval) async throws -> Approval? {
        for _ in 0..<tries {
            retry()
            do {
                return try await within(seconds, withdraw)
            } catch ConnectionError.rpc(let code, let message) {
                if code == -32601 { return nil } // MethodNotFound: an older server
                throw ConnectionError.rpc(code: code, message: message) // the approval is gone: neither counts
            } catch {
                continue // no answer, or no connection: try again
            }
        }
        throw AnswerUnconfirmed()
    }

    /// `work`, or RelayError.refused("timeout") after `seconds` (`work` can't be cancelled: it's left to end).
    static func within<T>(_ seconds: TimeInterval, _ work: @escaping () async throws -> T) async throws -> T {
        let once = WithinDone()
        return try await withCheckedThrowingContinuation { (c: CheckedContinuation<T, Error>) in
            func end(_ r: Result<T, Error>) { if !once.done { once.done = true; c.resume(with: r) } }
            Task { @MainActor in
                do { end(.success(try await work())) } catch { end(.failure(error)) }
            }
            Task { @MainActor in
                try? await Task.sleep(nanoseconds: UInt64(seconds * 1_000_000_000))
                end(.failure(RelayError.refused("timeout")))
            }
        }
    }
    /// Try again on a card that expired because its page closed: the agent opens the page again and asks anew.
    public func retryApproval(_ approvalId: Int) async throws {
        _ = try await conn().retryApproval(approvalId)
    }
    /// Loads the user's Always choices (Settings → Privacy & Security).
    public func loadAlwaysChoices() async {
        if let list = try? await conn().alwaysList() { alwaysChoices = list }
    }
    /// "Back to Ask": this kind and scope ask again.
    public func backToAsk(_ choice: AlwaysChoice) async throws {
        alwaysChoices = try await conn().backToAsk(kind: choice.kind, scope: choice.scope)
    }
    public func removeDevice(_ id: String) async throws {
        try await conn().removeDevice(id, passcode: nil)
    }
    /// On a hosted assistant, Remove of another owner device that came in through this device's account
    /// removes it from the account (every assistant), as Settings → Account does; a guest's, or one paired another way,
    /// only from this assistant.
    public func removesFromAccount(_ d: Device, account: KrewBotAccount = .shared) -> Bool {
        onHostedAssistant && !d.isGuest && !isThisDevice(d) && d.joinedVia == "account" && d.did != nil && account.approved
            && d.account != nil && d.account == account.accountHash
    }
    public func removeDevice(_ d: Device, account: KrewBotAccount = .shared) async throws {
        if removesFromAccount(d, account: account), let did = d.did { try await account.removeDevice(did: did) }
        try await removeDevice(d.id)
    }
    /// The Remove confirmation's words (an account-wide removal says so).
    public func removeTitle(_ d: Device, account: KrewBotAccount = .shared) -> String {
        if isThisDevice(d) { return "Remove this device? You'll need to pair it again to use it." }
        if removesFromAccount(d, account: account) { return "Remove \(deviceLabel(d)) from your KrewBot account? It leaves all your assistants." }
        return "Remove \(deviceLabel(d))?"
    }
    /// "Leave this assistant": a guest removes its own device; its channel may close before the answer.
    public func leave() async throws {
        guard let id = credentials.deviceId else { throw AccountError.refused("signed_out") }
        do { try await conn().removeDevice(id, passcode: nil) } catch {
            // Removed, the server closes this device's connection, sometimes before it answers: still listed, it wasn't.
            if let listed = try? await conn().devices(), listed.contains(where: { $0.id == id }) { throw error }
        }
    }
    /// Only a confirmed owner (or a peer on a self-hosted server) may invite.
    public var canInviteHere: Bool {
        isConnected && devices.contains { isThisDevice($0) && !$0.isGuest }
    }

    /// A one-shot connection for a retired pairing. No syncing, pass renewal,
    /// push registration, or writes to the replacement assistant's credentials.
    public static func retire(_ old: ServerCredentials) async throws {
        guard let id = old.deviceId, !old.requiresAccount, !old.isThisMac else { return }
        let session = Session(credentials: old)
        let connection = try await session.connectToBestEndpoint(automatic: true)
        defer { connection.close() }
        let info = try await connection.serverInfo()
        guard info.serverId == old.serverId else { throw ConnectionError.serverIdentityChanged }
        guard try await connection.devices().contains(where: { $0.id == id && !$0.isHost }) else { return }
        do {
            try await connection.removeDevice(id, passcode: nil)
        } catch {
            // The server can close our own socket before sending the RPC reply.
            // Verify with the retired credential; an outage alone proves nothing.
            do {
                let check = try await session.connectToBestEndpoint(automatic: true)
                defer { check.close() }
                if try await check.devices().contains(where: { $0.id == id }) { throw error }
            } catch ConnectionError.deviceRemoved { return }
        }
    }

    public func createPairingCode() async throws -> PairingCode {
        try await conn().createPairingCode(passcode: nil)
    }
    /// Erase everything (design §17): `typed` is what the user typed to confirm; the server checks it's "erase"
    /// (decision 12). Then hands over to `onErased`.
    public func eraseServer(typed: String) async throws {
        try await conn().eraseServer(confirm: typed.trimmingCharacters(in: .whitespaces).lowercased())
        onErased?()
    }
    public func setModel(_ provider: ModelProvider = .claudeSubscription, token: String?, model: String? = nil, fastModel: String? = nil,
                         voiceModel: String? = nil) async throws {
        info = try await conn().setModel(provider, token: token, model: model, fastModel: fastModel, voiceModel: voiceModel, passcode: nil)
    }

    // MARK: - The passcode (design §17)

    // "Sign in with Claude" / "Sign in with ChatGPT" (settings.signIn.*). On the Mac running KrewBot its browser
    // opens; elsewhere the person finishes on this device with the link and a code.
    public func signInStart(_ provider: ModelProvider) async throws -> SignInStarted {
        try await conn().signInStart(provider, here: thisDeviceIsHost, passcode: nil)
    }
    /// What the first run says under Claude and ChatGPT; nothing from a server from before it (or on no answer).
    public func signInsFound() async -> SignInsFound { (try? await conn().signInDetect()) ?? SignInsFound() }
    public func signInStatus(_ id: String) async throws -> SignInState {
        let state = try await conn().signInStatus(id)
        // Signed in: the server set the model; show it.
        if case .done = state { info = try await conn().serverInfo() }
        return state
    }
    public func signInCode(_ id: String, code: String) async throws -> SignInState { try await conn().signInCode(id, code: code) }
    public func signInCancel(_ id: String) async { try? await conn().signInCancel(id) }

    public func withPasscode<T>(_ reason: String, _ op: (String?) async throws -> T) async throws -> T {
        guard info?.passcode?.set == true else { return try await op(nil) }
        var problem: String?
        while true {
            let code = await askPasscode(reason, problem: problem)
            guard let code else { throw PasscodeCancelled() }
            do {
                let result = try await op(code)
                keepOfflinePasscode(code) // the server just checked it
                return result
            } catch ConnectionError.rpc(let c, let message) where c == PasscodeErrors.wrong {
                problem = message
            }
        }
    }

    /// Shows the keypad and waits for 4 digits (nil: cancelled).
    public func askPasscode(_ reason: String, problem: String? = nil) async -> String? {
        passcodeRequest?.finish(nil)
        return await withCheckedContinuation { c in
            passcodeRequest = PasscodeRequest(reason: reason, problem: problem) { [weak self] code in
                self?.passcodeRequest = nil
                c.resume(returning: code)
            }
        }
    }

    public func setPasscode(_ code: String) async throws {
        if info?.passcode?.set == true {
            info = try await withPasscode("Enter your current passcode") { [self] current in try await conn().setPasscode(code, current: current) }
        } else {
            info = try await conn().setPasscode(code, current: nil)
        }
        keepOfflinePasscode(code)
    }
    public func clearPasscode() async throws {
        info = try await withPasscode("Turn off the passcode") { [self] current in try await conn().clearPasscode(current: current ?? "") }
        forgetOfflinePasscode()
    }
    /// Checks the passcode with the server (unlocking uses `unlock(with:)`, which can check it offline).
    public func verifyPasscode(_ code: String) async throws {
        try await conn().verifyPasscode(code)
        keepOfflinePasscode(code)
    }
    public func undoSettings(_ messageId: String) async throws { info = try await conn().undoSettings(messageId) }
    /// `confirmServers`: the user confirmed a mail card's "Servers changed".
    public func submitSecret(_ messageId: String, value: String, confirmServers: Bool = false) async throws {
        _ = try await conn().submitSecret(messageId, value: value, confirmServers: confirmServers ? true : nil, passcode: nil)
    }
    public func setAssistantName(_ name: String) async throws { info = try await conn().setAssistantName(name) }
    public func setUserName(_ name: String) async throws { info = try await conn().setUserName(name) }
    /// A generated name to offer (not saved), none of `avoid` (the device's other assistants, the one shown).
    public func suggestAssistantName(avoid: [String]) async throws -> String { try await conn().suggestAssistantName(avoid: avoid) }
    /// The face's colour on this device, when it differs from the assistant's own (set by the app's list of
    /// assistants: two assistants left on the default colour get different ones, so they can be told apart).
    public var faceColorHere: String?
    /// The colour this device shows the assistant's face in: its own (settings.json), unless this device gave it
    /// another to tell it from another assistant.
    public var avatarColor: String { faceColorHere ?? info?.appearance?.avatarColor ?? "coral" }

    public func setAppearance(theme: AppearanceInfo.Theme? = nil, avatarColor: String? = nil) async throws {
        info = try await conn().setAppearance(theme: theme, avatarColor: avatarColor)
    }
    public func setBrowserEngine(_ engine: String) async throws { info = try await conn().setBrowserEngine(engine) }
    /// Voice calls' settings (alpha): the voice, and whether the speech models may download over mobile data.
    public func setVoice(voice: String? = nil, cellularDownload: Bool? = nil) async throws {
        info = try await conn().setVoice(voice: voice, cellularDownload: cellularDownload)
    }
    public func setTavilyKey(_ key: String?) async throws { info = try await conn().setTavilyKey(key) }
    /// The provider's models for the picker; none when it doesn't list them or the server can't be reached.
    public func listModels(_ provider: ModelProvider) async -> [CatalogModel] { (try? await conn().listModels(provider)) ?? [] }
    /// Your model server's models at an address not saved yet: Connect tests it, Save keeps it.
    public func listServerModels(url: String, key: String?) async throws -> [CatalogModel] {
        try await conn().listServerModels(url: url, key: key)
    }
    /// Settings → Usage; nil when the server can't be reached.
    public func usage() async -> UsageInfo? { try? await conn().usage() }
    /// Where a listed model may run, for the picker's flags; nil when it can't be told or reached.
    public func modelHosting(_ provider: ModelProvider, model: String) async -> ModelHosting? {
        (try? await conn().modelHosting(provider, model: model)) ?? nil
    }

    /// Whether the assistant may offer bug reports (design §21); no passcode, like sharing.
    public func setBugReports(_ on: Bool) async throws {
        info = try await conn().setBugReports(on)
    }

    /// Send the bug report a card shows, with the user's own note (`bugReport.send`).
    public func sendBugReport(_ messageId: String, note: String) async throws {
        let trimmed = note.trimmingCharacters(in: .whitespacesAndNewlines)
        _ = try await conn().sendBugReport(messageId, note: trimmed.isEmpty ? nil : trimmed)
    }

    /// What a bug report card's Send would send now, masked (the note aside).
    public func previewBugReport(_ messageId: String) async throws -> BugReportContents {
        try await conn().previewBugReport(messageId)
    }

    /// Share conversations with the KrewBot team (design §21); no passcode: sharing less is never a risk.
    public func setShareConversations(_ on: Bool) async throws {
        info = try await conn().setShareConversations(on)
    }

    /// settings.json `power` (any device; no passcode): the Mac running KrewBot stays awake while plugged in.
    public func setPower(keepAwake: Bool? = nil, keepDiskAwake: Bool? = nil) async throws {
        info = try await conn().setPower(keepAwake: keepAwake, keepDiskAwake: keepDiskAwake)
    }

    // The model on the Mac ("Run on this Mac") and the person's own model server; any device, like the model itself.
    public func deleteLocalModel(_ id: String) async throws { info = try await conn().deleteLocalModel(id) }
    public func setLocalModelKeepLoaded(_ on: Bool) async throws { info = try await conn().setLocalModelKeepLoaded(on) }
    public func setLocalModelContext(_ tokens: Int) async throws { info = try await conn().setLocalModelContext(tokens) }
    public func setLocalModelServer(url: String, key: String?) async throws { info = try await conn().setLocalModelServer(url: url, key: key) }

    /// The Mac's permissions (Settings → Privacy & Security): read here on the Mac, through the server elsewhere.
    public func macPermissions() async throws -> MacPermissionsResult {
        if let macHost { return MacPermissionsResult(connected: true, permissions: await macHost.permissions()) }
        return try await conn().macPermissions()
    }

    public func setFullAccess(_ on: Bool) async throws {
        if on {
            info = try await conn().setFullAccess(true, passcode: nil)
        } else {
            info = try await conn().setFullAccess(false)
        }
    }
    public func finishSetup() async throws { info = try await conn().finishSetup() }
    public func memoryPage(_ page: MemoryPageName) async throws -> MemoryPageInfo { try await conn().memoryPage(page) }
    public func setMemoryPage(_ page: MemoryPageName, text: String, revision: String? = nil) async throws -> MemoryPageInfo {
        try await conn().setMemoryPage(page, text: text, revision: revision)
    }
    public func undoMemoryPage(_ page: MemoryPageName, revision: String? = nil) async throws -> MemoryPageInfo {
        try await conn().undoMemoryPage(page, revision: revision)
    }
    public func memoryPages() async throws -> [MemoryPageEntry] { try await conn().memoryPages() }
    public func systemFiles(in path: String) async throws -> [SystemFile] { try await conn().systemFiles(in: path) }
    /// Library → System files on the Mac: deletes a file (not a memory page).
    public func deleteSystemFile(_ path: String) async throws { try await conn().deleteSystemFile(path) }
    /// Downloads a file in the assistant's folder, any size, straight to `destination` (streamed to disk by either
    /// route, never held whole), with its progress (Save, Quick Look).
    public func downloadSystemFile(_ path: String, to destination: URL, progress: TransferProgress? = nil) async throws {
        try await transfer(upload: false) {
            switch try await fileRoute() {
            case .http(let endpoint):
                try await AttachmentUploader.downloadSystemFile(path: path, endpoint: endpoint, to: destination, progress: progress)
            case .relay(let c):
                try await c.relayDownload("file", id: path, notFound: "File not found", to: destination, progress: progress)
            }
        }
    }
    public func systemFile(_ path: String) async throws -> SystemFileContent { try await conn().systemFile(path) }
    public func saveSystemFile(_ path: String, text: String, modifiedAt: Int64, revision: String? = nil) async throws -> SystemFileContent {
        try await conn().saveSystemFile(path, text: text, modifiedAt: modifiedAt, revision: revision)
    }
    public func tailscaleLogin(authKey: String? = nil) async throws -> TailscaleState { try await conn().tailscaleLogin(authKey: authKey) }
    public func tailscaleSetEnabled(_ enabled: Bool) async throws -> TailscaleState { try await conn().tailscaleSetEnabled(enabled) }

    // The relay (design §4): the published Mac app's server joins it by itself, so devices reach it from anywhere.
    public func relayStatus() async throws -> RelayStatus { try await conn().relayStatus() }
    /// The Mac running the server joins the relay by DeviceCheck (design §4).
    public func relayRegisterDevice(deviceCheck: String) async throws -> RelayStatus {
        try await conn().relayRegisterDevice(deviceCheck: deviceCheck)
    }

    /// A handoff stops trying on a code spent or refused; anything unreachable (the new server, or its tailnet
    /// name, still starting) is tried again.
    static func handoffGivesUp(on error: Error) -> Bool {
        if error is AccountError { return true } // Apple's sheet closed, or signed out: Retry asks again
        guard let e = error as? PairingError else { return false }
        return !e.isUnreachable
    }

    /// The Mac running it tries its own relay join now when the last try couldn't reach Apple or the relay
    /// (`joinCanBeTriedNow`), or was past the month's limit and this Mac is signed in to a KrewBot account: at Add
    /// device and when it's back online. Quiet: nil when it didn't join (the server keeps why, and its own next try).
    @discardableResult public func joinRelayIfItCanNow() async -> RelayStatus? {
        guard let s = try? await relayStatus(), canJoinRelayNow(s) else { return nil }
        return try? await joinRelayNow(s)
    }

    /// Whether the Mac running it can try its own relay join now (`joinRelayNow`). Past the month's limit, only until
    /// a voucher was refused (relay without vouchers yet, the account out of them, suspended): then its tailnet.
    public func canJoinRelayNow(_ s: RelayStatus, signedIn: Bool? = nil) -> Bool {
        thisDeviceIsHost && (s.joinCanBeTriedNow || (s.pastMonthlyLimit && (signedIn ?? KrewBotAccount.shared.signedIn) && !voucherRefused))
    }

    /// A vouched join past the month's limit was refused this launch: Try again isn't offered for it any more.
    public private(set) var voucherRefused = false

    /// A refusal of the voucher itself, not a try that failed on the way (offline, a restart, Apple unreachable):
    /// the account's (out of vouchers, suspended, deleted) or the relay's (still past the limit, banned).
    static func refusesVoucher(_ error: Error) -> Bool {
        if let e = error as? AccountError { return ["device_limit", "no_vouchers", "suspended", "deleted"].contains(e.code ?? "") }
        if case .rpc(let code, _)? = error as? ConnectionError {
            return code == RelayPassErrors.deviceLimit || code == RelayPassErrors.deviceBanned
        }
        return false
    }

    /// The Mac running it joins the relay now with a fresh DeviceCheck token; past the month's limit, with the
    /// voucher of the KrewBot account it's signed in to, for its assistant's aid.
    public func joinRelayNow(_ s: RelayStatus, voucher: ((String) async throws -> String)? = nil) async throws -> RelayStatus {
        guard s.pastMonthlyLimit else {
            let token = try await SystemAttestation().deviceCheckToken()
            return try await conn().relayRegisterDevice(deviceCheck: token.base64EncodedString())
        }
        do {
            let v = try await (voucher ?? KrewBotAccount.shared.voucher)(s.aid)
            let token = try await SystemAttestation().deviceCheckToken()
            return try await conn().relayRegisterDevice(deviceCheck: token.base64EncodedString(), voucher: v)
        } catch {
            if Self.refusesVoucher(error) { voucherRefused = true }
            throw error
        }
    }

    public func setCheckIn(enabled: Bool? = nil, startHour: Int? = nil, endHour: Int? = nil, everyHours: Int? = nil) async throws {
        info = try await conn().setCheckIn(enabled: enabled, startHour: startHour, endHour: endHour, everyHours: everyHours)
    }

    public func setProactive(enabled: Bool) async throws { info = try await conn().setProactive(enabled: enabled) }
    /// Only where the assistant sends messages of its own: other servers don't know the call.
    public func messageTapped(_ id: String) async {
        guard info?.proactive != nil else { return }
        try? await conn().messageTapped(id)
    }

    // Tracking (design §11). Results also arrive as events; applying them here keeps the screen in step.
    public func setTrackingDone(_ id: String, done: Bool) async throws { upsertTracking(try await conn().setTrackingDone(id, done: done)) }
    /// The list again: no event says when there are old items to ask about.
    public func refreshTracking() async throws { setTracking(try await conn().tracking()) }
    public func closedTracking() async throws -> [TrackingItem] { try await conn().closedTracking() }
    public func answerNotice(_ id: String, notice: String, mine: Bool) async throws {
        upsertTracking(try await conn().answerNotice(id, notice: notice, mine: mine))
    }
    /// `close` and `keep` together: all the question asked about, as the person saw it.
    /// The ids that were closed: the server leaves one that changed meanwhile.
    public func answerTidy(_ kind: TrackingTidy.Kind, close: [String], keep: [String]) async throws -> [String] {
        let items = try await conn().answerTidy(kind, close: close, keep: keep)
        trackingTidy = nil
        items.forEach(upsertTracking)
        return items.map(\.id)
    }
    /// At every connect and when Settings shows it. Not while dozing: that would wake a hosted assistant, and it's read again once it's awake.
    public func loadPromisesFinding() async {
        guard state == .connected, let c = try? await conn() else { return }
        do { promisesFinding = try await c.promisesFinding() } catch ConnectionError.rpc(let code, _) where code == -32601 {
            promisesFinding = PromisesFinding() // MethodNotFound: an older server
        } catch {}
    }
    public func setPromisesFinding(mail: Bool? = nil, texts: Bool? = nil) async throws {
        promisesFinding = try await conn().setPromisesFinding(mail: mail, texts: texts)
    }

    /// The open items as the page shows them now.
    public var trackingGroups: TrackingGroups {
        _ = trackingSortedAt // read, so the page and the count are drawn again when only the time moved on
        return TrackingGroups(trackingItems)
    }
    /// Once a minute: a new day or the end of a snooze moves items without an event.
    public func trackingTimePassed(at date: Date = Date()) {
        guard trackingGrouped, TrackingGroups(trackingItems, at: date) != TrackingGroups(trackingItems, at: trackingSortedAt) else { return }
        trackingSortedAt = date
    }
    /// What the To-do tab and the Mac's sidebar count: what matters now, or every open one on an older server.
    public var trackingCount: Int {
        if trackingGrouped { return trackingGroups.now.count }
        let now = Int64(Date().timeIntervalSince1970 * 1000)
        return trackingItems.filter { $0.state == .open && ($0.snoozedUntil ?? 0) < now }.count
    }
    public func snoozeTracking(_ id: String, until: Date) async throws { upsertTracking(try await conn().snoozeTracking(id, until: until)) }
    public func dismissTracking(_ id: String) async throws { upsertTracking(try await conn().dismissTracking(id)) }

    // Ideas (docs/localmuse/ideas.md).

    /// The idea a message started (its `ideaId`), for the quote above it; nil if unknown here.
    public func idea(for message: Message) -> Idea? {
        guard let id = message.ideaId else { return nil }
        return seenIdeas[id]
    }

    /// Refresh after replaying events on each connection. Older servers may lack ideas.list.
    private func loadIdeas(_ conn: Connection) async {
        if let list = try? await conn.ideas() { setIdeas(list) }
    }

    /// The list again: what's set up has changed since this device connected (the first run's model, its web search).
    public func refreshIdeas() async {
        if let connection { await loadIdeas(connection) }
    }

    /// Let's do it: the server sends "Let's do it: <title>" to the main chat (quoting the idea) and starts the turn with
    /// the idea's instructions, without the parts left out (their indexes). Returns the chat to open.
    public func startIdea(_ id: String, skipParts: [Int] = []) async throws -> String {
        let r = try await conn().startIdea(id, skipParts: skipParts)
        upsertIdea(r.idea)
        usageSent(r.message)
        upsert(r.message)
        return r.chatId
    }

    /// More like this: the next pass leans that way.
    public func moreLikeThis(_ id: String) async throws { upsertIdea(try await conn().ideaFeedback(id, .more)) }

    // What the Feed looks for. Read only where it's shown: the news searches for a worked-out topic once the owner can see it.
    public func loadFeedInterests() async {
        do { feedInterests = try await conn().feedInterests() } catch ConnectionError.rpc(let code, _) where code == -32601 {
            feedInterests = nil // MethodNotFound: an older server
        } catch {}
    }
    public func addFeedInterest(_ text: String) async throws { feedInterests = try await conn().addFeedInterest(text) }
    public func removeFeedInterest(_ id: String) async throws { feedInterests = try await conn().removeFeedInterest(id) }
    /// Another text for one of them: the new one first, so a failure never loses a line.
    public func changeFeedInterest(_ old: FeedInterest, to text: String) async throws {
        let c = try await conn()
        let before = feedInterests ?? []
        let after = try await c.addFeedInterest(text)
        feedInterests = after
        guard old.isReplaced(by: text, before: before, after: after) else { return }
        feedInterests = try await c.removeFeedInterest(old.id)
    }

    /// Not interested: the row goes at once (back if the call fails). Called again with a reason or a few words (Give
    /// feedback), it only records them.
    public func dismissIdea(_ id: String, reason: Idea.Feedback? = nil, text: String? = nil) async throws {
        let before = allIdeas
        if let i = allIdeas.firstIndex(where: { $0.id == id }) { allIdeas[i].state = .dismissed }
        do { upsertIdea(try await conn().dismissIdea(id, reason: reason, text: text)) } catch {
            allIdeas = before
            throw error
        }
    }

    private func setIdeas(_ list: [Idea]) {
        allIdeas = list
        for idea in list { seenIdeas[idea.id] = idea }
    }

    /// A new personal idea goes first (the list is newest first); a catalog one after the rest.
    private func upsertIdea(_ idea: Idea) {
        seenIdeas[idea.id] = idea
        if let i = allIdeas.firstIndex(where: { $0.id == idea.id }) { allIdeas[i] = idea } else if idea.kind == .personal {
            allIdeas.insert(idea, at: 0)
        } else {
            allIdeas.append(idea)
        }
    }

    // Feed (feed-design.md §6).
    /// Leaving the Feed marks it seen: not while dozing (it isn't worth waking the assistant for), and not when
    /// nothing in it is newer than the last time it was seen.
    public func markFeedSeen() async throws {
        guard state != .dozing, hasUnseenFeed else { return }
        feedLastSeenAt = try await conn().markFeedSeen()
    }

    /// A post came or changed since the Feed was last seen.
    var hasUnseenFeed: Bool {
        guard let seen = feedLastSeenAt else { return !feedPosts.isEmpty }
        return feedPosts.contains { $0.updatedAt > seen }
    }
    public func hideFeedPost(_ id: String) async throws { upsertFeed(try await conn().hideFeedPost(id)) }
    public func lessLikeThis(_ id: String) async throws { upsertFeed(try await conn().lessLikeThis(id)) }
    public func trackFeedPost(_ id: String) async throws {
        let r = try await conn().trackFeedPost(id)
        upsertFeed(r.post)
        upsertTracking(r.item)
    }

    // Schedules (design §12).
    public func setSchedulePaused(_ id: String, paused: Bool) async throws {
        let s = try await conn().setSchedulePaused(id, paused: paused)
        if let i = schedules.firstIndex(where: { $0.id == s.id }) { schedules[i] = s }
    }
    /// A page of a task's history, newest first, before that run; nil: a server from before it, which lists only the
    /// last day's runs (`runs(of:)`).
    public func scheduleRuns(_ id: String, before: String? = nil) async throws -> RunsResult? {
        do { return try await conn().scheduleRuns(id, before: before) } catch ConnectionError.rpc(-32601, _) { return nil }
    }
    // Workers.
    public var runningWorkers: Int { workers.filter { $0.state == .running }.count }
    /// The Workers list's rows: a scheduled task's runs as one (the first of them in the list's order: an unended one,
    /// else the newest), placed where that run is; a chat's workers, and a schedule's only run, one each.
    public var workerGroups: [WorkerGroup] {
        var seen = Set<String>()
        return workers.compactMap { w in
            guard let id = w.scheduleId else { return WorkerGroup(first: w, runs: [w]) }
            guard seen.insert(id).inserted else { return nil }
            return WorkerGroup(first: w, runs: runs(of: id))
        }
    }
    /// A scheduled task's runs Workers lists, in the list's order.
    public func runs(of scheduleId: String) -> [Worker] { workers.filter { $0.scheduleId == scheduleId } }
    /// A scheduled task's newest run while the server lists it.
    public func lastRun(of scheduleId: String) -> Worker? {
        workers.filter { $0.scheduleId == scheduleId }.max { $0.startedAt < $1.startedAt }
    }
    /// A worker cut off and rerun by its chat's agent: the newest one of the same chat and title.
    public func rerun(of w: Worker) -> Worker? {
        workers.filter { $0.id != w.id && $0.chatId == w.chatId && $0.title == w.title && $0.startedAt >= w.startedAt }
            .max { $0.startedAt < $1.startedAt }
    }
    /// A worker's approval: its worker's title while its row is listed (the card outlives the row).
    public func workerName(_ a: Approval) -> String? { workers.first { $0.id == a.chatId }?.title }
    /// The workers a chat started: their approvals show in it too.
    public func workerIds(of chatId: String) -> Set<String> { Set(workers.filter { $0.chatId == chatId }.map(\.id)) }
    public func stopWorker(_ id: String) async throws { try await conn().stopWorker(id) }

    /// The worker whose transcript is open here: its messages come only while it is. Said again after a reconnect.
    public private(set) var watchedWorker: String?

    /// A transcript opened (`open`) or closed; closing one that another has replaced meanwhile changes nothing.
    public func watchWorker(_ id: String, open: Bool) {
        if !open, watchedWorker != id { return }
        watchedWorker = open ? id : nil
        Task { try? await conn().watchWorker(watchedWorker) }
    }

    public struct WorkerGroup: Identifiable, Equatable, Sendable {
        /// The run the row shows (its status, Stop): the first of `runs`.
        public let first: Worker
        public let runs: [Worker]
        public var id: String { first.scheduleId.map { "schedule:\($0)" } ?? first.id }
    }

    private func sortWorkers(_ list: [Worker]) -> [Worker] {
        list.sorted { a, b in
            if a.unended != b.unended { return a.unended }
            return a.startedAt > b.startedAt
        }
    }

    public func deleteSchedule(_ id: String) async throws {
        try await conn().deleteSchedule(id)
        schedules.removeAll { $0.id == id }
    }
    public func runScheduleNow(_ id: String) async throws { try await conn().runScheduleNow(id) }
    /// Opened in Schedules: a task the agent made or changed is no longer highlighted (#21).
    public func markScheduleSeen(_ id: String) async throws {
        let s = try await conn().markScheduleSeen(id)
        if let i = schedules.firstIndex(where: { $0.id == s.id }) { schedules[i] = s }
    }

    // Library (design §16).
    public func library() async throws -> [LibraryItem] { try await conn().library() }

    // Spaces (design §16, decisions of 2026-11-08).
    public var pinnedSpaces: [Space] { spaces.filter(\.pinned) }
    /// The page and its saved state. Waits for that Space's saves still on their way, so a page opened
    /// again right after a change shows it.
    public func space(_ name: String) async throws -> SpacePage {
        while true {
            let saving = spaceSaves[name]
            _ = await saving?.result
            let page = try await conn().space(name)
            // A save started while the page was on its way: what came has the older state; read it again.
            if spaceSaves[name] == saving { return page }
        }
    }
    /// What the page passed to window.krewbot.save (JSON text). Starts at once (a read of the Space
    /// made after this call waits for it) and saves of one Space go in order. The task fails if it wasn't saved.
    @discardableResult
    public func saveSpaceState(_ name: String, state: String) -> Task<Void, Error> {
        let before = spaceSaves[name]
        let save = Task {
            _ = await before?.result
            let s = try await conn().saveSpaceState(name, state: state)
            spaces.removeAll { $0.name == name }
            spaces = sortSpaces(spaces + [s])
        }
        spaceSaves[name] = save
        return save
    }
    public func setSpacePinned(_ name: String, pinned: Bool) async throws {
        let s = try await conn().setSpacePinned(name, pinned: pinned)
        spaces.removeAll { $0.name == name }
        spaces = sortSpaces(spaces + [s])
    }
    public func deleteSpace(_ name: String) async throws {
        try await conn().deleteSpace(name)
        spaces.removeAll { $0.name == name }
    }
    private func sortSpaces(_ list: [Space]) -> [Space] {
        list.sorted { ($0.pinned ? 1 : 0, $0.updatedAt) > ($1.pinned ? 1 : 0, $1.updatedAt) }
    }

    // Friends (docs/localmuse/friends.md).
    /// "Shared with friends: Marco (free/busy), Ana (details)", or nil when no friend is shared the calendar. Shown
    /// on calendar connections and in Privacy & Security (decision of 2026-11-25): choosing a level is the yes
    /// for reading the calendar for that friend, so it's said where calendar access is.
    public var calendarSharedWithFriends: String? {
        friendsGate.calendarLine(FriendSharing.calendarLine(friends.filter { $0.status == .friends }))
    }
    /// A one-time invite for `label` (who it's for: they're listed under it); whoever opens it becomes a friend.
    public func createFriendInvite(label: String) async throws -> FriendInvite { try await conn().createFriendInvite(label: label) }
    /// Opens a friend's invite: you're friends at once, or once their assistant is reached (it's retried).
    @discardableResult
    public func useFriendInvite(_ link: String) async throws -> Friend {
        let f = try await conn().useFriendInvite(link)
        upsertFriend(f)
        return f
    }
    public func renameFriend(_ id: String, _ name: String) async throws { upsertFriend(try await conn().renameFriend(id, name)) }
    /// Your invites nobody has opened yet, shown in Friends with a Cancel (2026-11-27).
    public func loadFriendInvites() async throws { openFriendInvites = try await conn().friendInvites() }
    /// Cancels an open invite: its link stops working at once.
    public func cancelFriendInvite(_ id: String) async throws {
        try await conn().cancelFriendInvite(id)
        openFriendInvites.removeAll { $0.id == id }
    }
    /// Remove (silent: they aren't told): their key is refused and what you shared is forgotten. Only a new
    /// invite from you makes you friends again.
    public func removeFriend(_ id: String) async throws {
        try await conn().removeFriend(id)
        friends.removeAll { $0.id == id }
    }
    /// Asks a friend something (a Feed suggestion, edited): a side chat starts; its result comes to the main chat.
    @discardableResult
    public func askFriend(_ id: String, _ message: String) async throws -> FriendConversation {
        let c = try await conn().askFriend(id, message)
        upsertConversation(c)
        return c
    }
    public func sharingSetupShown() { newFriend = nil }
    /// New friends whose sharing hasn't been chosen yet (the badge on Friends).
    public var friendsToSetUp: [Friend] { friendsGate.on ? (newFriend.map { [$0] } ?? []) : [] }
    /// Friends is an alpha feature (docs/localmuse/alpha-features.md): where it may show, from this assistant's info.
    public var friendsGate: FriendsGate { FriendsGate(info: info) }
    /// Turns an alpha feature on or off for this assistant (Settings → Alpha features). From the apps it just
    /// happens (on is announced to every device); the assistant itself can only ask, with an Ask-only card.
    public func setAlpha(_ id: String, enabled: Bool) async throws {
        info = try await conn().setAlpha(id, enabled: enabled)
        if id == AlphaFeatures.friends, enabled { try? await reloadFriends() }
    }
    /// The memory wiki's pages, to choose which to share with a friend.
    public func loadFriendConversations(_ id: String) async throws {
        friendConversations[id] = try await conn().friendConversations(id)
    }
    public func loadConversationMessages(_ friendId: String, _ conversationId: String) async throws {
        conversationMessages[conversationId] = try await conn().friendMessages(friendId, conversationId: conversationId, limit: 500)
    }
    /// Saves what a friend's assistant may learn. One tap either way (permissions model of 2026-11-15): sharing
    /// more is critical, so the server announces it to every device.
    public func setFriendSharing(_ id: String, _ sharing: FriendSharing) async throws {
        upsertFriend(try await conn().setFriendSharing(id, sharing))
    }
    /// Loads a friend's latest messages; from then on events keep them current.
    public func loadFriendMessages(_ id: String) async throws {
        let list = try await conn().friendMessages(id, limit: Self.friendPage)
        friendMessages[id] = list
        hasMoreFriendMessages[id] = list.count >= Self.friendPage
    }
    /// The page before the oldest loaded.
    public func loadEarlierFriendMessages(_ id: String) async throws {
        guard let oldest = friendMessages[id]?.first else { return try await loadFriendMessages(id) }
        let older = try await conn().friendMessages(id, before: oldest.createdAt, limit: Self.friendPage)
        let known = Set(friendMessages[id]?.map(\.id) ?? [])
        friendMessages[id] = older.filter { !known.contains($0.id) } + (friendMessages[id] ?? [])
        hasMoreFriendMessages[id] = older.count >= Self.friendPage
    }
    static let friendPage = 100
    /// The friends list again (Friends turned on: the server listed none while it was off).
    func reloadFriends() async throws { friends = sortFriends(try await conn().friends()) }
    private func upsertFriend(_ f: Friend) {
        let before = friends.first { $0.id == f.id }
        friends.removeAll { $0.id == f.id }
        if f.status != .removed { friends = sortFriends(friends + [f]) }
        if f.status == .friends, before?.status != .friends, f.sharing.normalized == FriendSharing() { newFriend = f }
    }
    private func upsertConversation(_ c: FriendConversation) {
        guard var list = friendConversations[c.friendId] else { return }
        list.removeAll { $0.id == c.id }
        list.append(c)
        friendConversations[c.friendId] = list.sorted { $0.updatedAt > $1.updatedAt }
    }
    private func upsertFriendMessage(_ m: FriendMessage) {
        // The row's activity line moves with every message (the counts come with the next list).
        if let i = friends.firstIndex(where: { $0.id == m.friendId }) {
            var a = friends[i].activity ?? Friend.Activity(lastAt: m.createdAt, askedYou: 0, youAsked: 0)
            a.lastAt = max(a.lastAt, m.createdAt)
            friends[i].activity = a
        }
        if let c = m.conversationId, var list = conversationMessages[c] {
            if let i = list.firstIndex(where: { $0.id == m.id }) { list[i] = m } else { list.append(m) }
            conversationMessages[c] = list.sorted { $0.createdAt < $1.createdAt }
        }
        guard var list = friendMessages[m.friendId] else { return } // not loaded: its page loads it when opened
        if let i = list.firstIndex(where: { $0.id == m.id }) { list[i] = m } else {
            list.append(m)
            list.sort { $0.createdAt < $1.createdAt }
        }
        friendMessages[m.friendId] = list
    }
    private func sortFriends(_ list: [Friend]) -> [Friend] {
        list.sorted { $0.name.localizedCaseInsensitiveCompare($1.name) == .orderedAscending }
    }

    // Skills (design §15).
    public func skills() async throws -> [Skill] { try await conn().skills() }
    public func setSkillEnabled(_ name: String, _ enabled: Bool) async throws -> [Skill] { try await conn().setSkillEnabled(name, enabled) }
    // The Mac (design §13, §14).
    /// Turns Messages on in answer to an access card (or from Settings), then tells the server.
    public func turnOnMessages(answering messageId: String? = nil) async throws {
        guard let macHost else { throw ConnectionError.rpc(code: 0, message: "Turn Messages on in KrewBot on your Mac.") }
        guard macUse.allowed else { throw ConnectionError.rpc(code: 0, message: "First let \(assistantName) use this Mac.") }
        try await macHost.enableMessages()
        macUse.messages = true
        macUseChanged += 1
        try await conn().macRegister(tools: macTools, messageId: messageId)
    }
    public func turnOffMessages() async {
        macUse.messages = false
        macUseChanged += 1
        if macHost != nil { try? await conn().macRegister(tools: macTools) }
    }
    /// "Let <name> use this Mac" (security #27), from Settings → This Mac or the chat's card (`messageId`).
    public func setMacAllowed(_ on: Bool, answering messageId: String? = nil) async throws {
        guard macHost != nil else { return }
        if !on {
            macHost?.revokeDesktop(credentials.serverId)
            #if os(macOS)
            MacMCP.shared.stop(assistant: credentials.serverId)
            #endif
        }
        macUse.allowed = on
        macUseChanged += 1
        // Off: no tools from here on (a guest's Mac too, though it only registers once allowed). Offline: on connecting.
        if isConnected { try await conn().macRegister(tools: macTools, messageId: messageId) }
    }
    /// Reads the cookies on this Mac and sends them to the server's browser. Returns how many it took.
    @discardableResult
    public func importCookies(from browser: CookieBrowser, site: String?, answering messageId: String? = nil) async throws -> Int {
        guard let macHost else { throw ConnectionError.rpc(code: 0, message: "Import cookies from KrewBot on your Mac.") }
        let cookies = try await macHost.readCookies(from: browser, site: site)
        return try await conn().importCookies(ImportCookies(messageId: messageId, browser: browser, site: site, cookies: cookies)).imported
    }

    // Browsers (design §14).
    /// Each watchBrowser is ended by one unwatchBrowser. The server keeps one watch per connection, so
    /// only the last unwatch reaches it: a live view that goes and comes back at once keeps its frames.
    /// The calls for one browser go to the server in the order they were made: an unwatch still on its way
    /// would otherwise land after a newer watch and end it. A reconnect watches again what's being watched.
    public func watchBrowser(_ id: String) async throws {
        browserWatches[id, default: 0] += 1
        let before = browserWatchCalls[id]
        let call = Task { () -> Error? in
            _ = await before?.value
            // Paused: nothing is watched until the user resumes it.
            guard !pausedBrowsers.contains(id) else { return nil }
            do { try await watch(id, on: conn()) } catch { return error }
            return nil
        }
        browserWatchCalls[id] = Task { _ = await call.value }
        if let error = await call.value {
            await unwatchBrowser(id)
            throw error
        }
    }
    public func unwatchBrowser(_ id: String) async {
        let left = (browserWatches[id] ?? 1) - 1
        browserWatches[id] = left > 0 ? left : nil
        guard left <= 0 else { return }
        let before = browserWatchCalls[id]
        let call = Task {
            _ = await before?.value
            guard browserWatches[id] == nil else { return } // watched again meanwhile: the watch stays
            // Only on the connection that has the watch: a dozing assistant isn't woken to end one it no longer has.
            if let c = connection, state == .connected { try? await c.unwatchBrowser(id) }
            if browserWatches[id] == nil {
                // Its last picture stays, dimmed, for the next time it opens.
                frameSlots[id]?.dim()
                if videoBrowser == id { videoBrowser = nil }
            }
        }
        browserWatchCalls[id] = call
        await call.value
    }

    /// "Paused, tap to resume": the live views open on this browser stream again.
    public func resumeBrowser(_ id: String) async throws {
        guard pausedBrowsers.remove(id) != nil, browserWatches[id] != nil else { return }
        let before = browserWatchCalls[id]
        let call = Task { () -> Error? in
            _ = await before?.value
            guard browserWatches[id] != nil else { return nil }
            do { try await watch(id, on: conn()) } catch { return error }
            return nil
        }
        browserWatchCalls[id] = Task { _ = await call.value }
        if let error = await call.value {
            pausedBrowsers.insert(id)
            throw error
        }
    }

    /// A new connection has no watches: the live views open now watch again (after dozing, say). Not a paused one.
    private func rewatchBrowsers(_ c: Connection) {
        for id in browserWatches.keys where !pausedBrowsers.contains(id) { rewatch(id, on: c) }
    }

    private func rewatch(_ id: String, on c: Connection) {
        let before = browserWatchCalls[id]
        browserWatchCalls[id] = Task {
            _ = await before?.value
            guard browserWatches[id] != nil, !pausedBrowsers.contains(id), connection === c else { return }
            try? await watch(id, on: c)
        }
    }

    /// The stream stopped: its last picture stays, dimmed, under "Paused".
    private func markPaused(_ id: String) {
        pausedBrowsers.insert(id)
        frameSlots[id]?.dim()
        if videoBrowser == id { videoBrowser = nil }
    }

    /// The server's browsers, read on every connect: which are paused comes from them too, so a pause from before a
    /// server restart (its browser ids start again at b1) or one lifted while this device was away isn't kept.
    func adoptBrowsers(_ open: [BrowserInfo]) {
        browsers = open
        for id in pausedBrowsers where open.first(where: { $0.id == id })?.paused != true { pausedBrowsers.remove(id) }
        for b in open where b.paused == true { markPaused(b.id) }
    }

    /// The browser the connection's video track shows now (its pictures go to its frame slot).
    @ObservationIgnored private var videoBrowser: String?

    /// Watches a browser on a connection: as video when the connection has the cloud browser's track (the server
    /// says whether the page comes there; it doesn't for a second page at once), else as JPEG frames. Watching it
    /// again (the live view opening) gets a fresh key frame from the server.
    private func watch(_ id: String, on c: Connection) async throws {
        guard let video = c.browserVideo, video.isOpen else { try await c.watchBrowser(id); return }
        guard let page = try await c.watchBrowser(id, videoWidth: Self.videoWidth) else { return }
        videoBrowser = id
        video.onFrame = { [weak self] image in
            Task { @MainActor in
                guard let self, self.videoBrowser == id, self.connection === c else { return }
                self.receiveFrame(id, BrowserFrame(image: image, width: page.width, height: page.height))
            }
        }
    }

    /// The widest the live view shows the page, in pixels (the picture is never sent wider; the page is 1280).
    static var videoWidth: Int {
        #if os(iOS)
        Int(min(UIScreen.main.nativeBounds.width, 1280))
        #else
        1280
        #endif
    }
    public func takeOverBrowser(_ id: String) async throws { upsertBrowser(try await conn().takeOverBrowser(id)) }
    public func handBackBrowser(_ id: String) async throws { upsertBrowser(try await conn().handBackBrowser(id)) }
    /// `sent`: it's on its way (BrowserInputQueue sends the next then, without waiting for this reply).
    @discardableResult public func browserInput(_ p: BrowserInput, sent: (@Sendable () -> Void)? = nil) async throws -> BrowserInputResult {
        do { return try await conn().browserInput(p, sent: sent) } catch { sent?(); throw error }
    }
    public func closeBrowser(_ id: String) async throws {
        try await conn().closeBrowser(id)
        browsers.removeAll { $0.id == id }
    }
    public func browserLogin(_ p: BrowserLogin) async throws { _ = try await conn().browserLogin(p) }
    /// On a Chrome access card: "open-settings", "retry" or "use-own".
    public func browserAccess(_ action: String, answering messageId: String) async throws {
        _ = try await conn().browserAccess(BrowserAccessParams(messageId: messageId, action: action))
    }
    /// A site_login card: yes to checking (no profile), or sign KrewBot's browser in from this profile.
    public func answerSiteLogin(_ profile: SiteLoginInfo.Profile?, always: Bool = false, answering messageId: String) async throws {
        _ = try await conn().answerSiteLogin(AnswerSiteLogin(messageId: messageId, browser: profile?.browser, profile: profile?.dir, always: always ? true : nil))
    }
    /// The borrow card: the profiles KrewBot may borrow sites' cookies from ([]: none).
    public func answerBorrow(_ profiles: [SiteLoginInfo.Profile], answering messageId: String) async throws {
        _ = try await conn().answerSiteLogin(AnswerSiteLogin(messageId: messageId, borrow: profiles.map { .init(browser: $0.browser, profile: $0.dir) }))
    }
    /// Before the first browser: import that Chrome profile (its folder), or start fresh with nil.
    public func chooseBrowserProfile(_ profile: String?, answering messageId: String) async throws {
        _ = try await conn().chooseBrowserProfile(ChooseBrowserProfile(messageId: messageId, profile: profile))
    }
    /// The user's own Chrome: the profiles KrewBot may use (their folders); [] declines.
    public func pickBrowserProfiles(_ profiles: [String], answering messageId: String) async throws {
        _ = try await conn().chooseBrowserProfile(ChooseBrowserProfile(messageId: messageId, profiles: profiles))
    }
    /// "Not now" on a request card: done and declined on every device (the update arrives as an event).
    public func declineCard(_ messageId: String) async throws { _ = try await conn().declineCard(messageId) }
    /// A `mac_access` card's Check again: done once the Mac says it's on (the agent then carries on).
    public func checkMacAccess(_ messageId: String) async throws { _ = try await conn().macAccess(messageId, action: "check") }
    /// From the iPhone: a notification on the Mac, where only it can be granted.
    public func remindOnMac(_ messageId: String) async throws { _ = try await conn().macAccess(messageId, action: "remind") }
    /// A `training` card's Allow or Keep off; the card comes back done (message.upserted).
    public func answerTraining(_ messageId: String, allow: Bool) async throws { _ = try await conn().answerTraining(messageId, allow: allow) }
    /// What the switch in Settings shows, read again when it's opened: the card may have been answered since.
    public func loadTraining() async { if let now = try? await conn().trainingState() { training = now } }
    /// One answer for what the switch named when it was shown: `shown`, the state it was drawn from.
    public func setTraining(allow: Bool, shown: TrainingState) async throws {
        training = try await conn().setTraining(allow: allow, covers: shown.covers ?? [])
    }
    /// A `stuck` card's Retry: the task runs again; the card comes back done (message.upserted).
    public func retryCard(_ messageId: String) async throws { _ = try await conn().retryCard(messageId) }
    private func upsertBrowser(_ b: BrowserInfo) {
        if let i = browsers.firstIndex(where: { $0.id == b.id }) { browsers[i] = b } else { browsers.append(b) }
        // The server says whether it's paused (nil: a server without pauses). Resumed on another device: the live
        // views open here stream again too.
        guard let paused = b.paused else { return }
        if paused { markPaused(b.id) }
        else if pausedBrowsers.remove(b.id) != nil, browserWatches[b.id] != nil, let c = connection, state == .connected { rewatch(b.id, on: c) }
    }

    // Connectors (design §15).
    /// Adds a connector; returns the sign-in page to open, if it needs one.
    public func addConnector(_ p: ConnectorAdd) async throws -> URL? {
        let r = try await conn().addConnector(p)
        upsertConnector(r.connector)
        return r.authUrl.flatMap(URL.init(string:))
    }
    #if os(macOS)
    /// Starts a server the person approved on this Mac and gives the assistant its tools. Its command stays here.
    public func addMacServer(_ server: MacMCPServer) async throws {
        guard macHost != nil, macUse.allowed else {
            throw ConnectionError.rpc(code: 0, message: "First let \(assistantName) use this Mac, in Settings → This Mac.")
        }
        // Computer use can click anything on the screen, this approval too: only the person gives it.
        guard macHost?.desktopInUse != true else {
            throw ConnectionError.rpc(code: 0, message: "An assistant is using this Mac's screen now, and only you can approve a program. Try again when it's done.")
        }
        let (process, tools) = try await MacMCP.shared.open(server)
        do {
            try Task.checkCancellation()
            let c = try await conn().setMacConnector(ConnectorSetMac(name: server.name, tools: tools))
            var saved = server
            saved.toolsDigest = MacMCP.digest(tools)
            do { try MacMCP.shared.save(saved, assistant: credentials.serverId, id: c.id) } catch {
                try? await conn().removeConnector(c.id)
                throw error
            }
            MacMCP.shared.adopt(process, assistant: credentials.serverId, id: c.id)
            upsertConnector(c)
        } catch {
            process.stop()
            if case ConnectionError.rpc(code: -32601, _) = error {
                throw ConnectionError.rpc(code: 0, message: "\(assistantName) needs an update before it can use programs on your Mac.")
            }
            throw error
        }
    }
    #endif
    private func callMacServer(_ args: [String: JSONValue]) async -> MacToolResult {
        #if os(macOS)
        await MacMCP.shared.call(assistant: credentials.serverId, args: args) { id, server, tools in
            self.upsertConnector(try await self.conn().setMacConnector(ConnectorSetMac(id: id, name: server.name, tools: tools)))
        }
        #else
        .error("Only a Mac runs this.")
        #endif
    }
    public func connectorSignIn(_ id: String) async throws -> URL? {
        let r = try await conn().connectorSignIn(id)
        upsertConnector(r.connector)
        return r.authUrl.flatMap(URL.init(string:))
    }
    public func completeConnectorSignIn(_ callback: URL) async throws {
        upsertConnector(try await conn().completeConnectorSignIn(callback.absoluteString))
    }
    public func setConnectorEnabled(_ id: String, _ enabled: Bool) async throws { upsertConnector(try await conn().setConnectorEnabled(id, enabled)) }
    public func setConnectorToolAllowed(_ id: String, _ tool: String, _ allowed: Bool) async throws {
        upsertConnector(try await conn().setConnectorToolAllowed(id, tool, allowed))
    }

    /// Allow / Ask / Deny for one of a connector's tools, or (no tool) all of them; nil goes back to the default.
    public func setConnectorPermission(_ id: String, tool: String? = nil, _ permission: PermissionValue?) async throws {
        upsertConnector(try await conn().setConnectorPermission(id, tool: tool, permission))
    }
    /// "Add an app": the tested MCP servers, filtered by a search.
    public func appDirectory(query: String? = nil) async throws -> [DirectoryApp] { try await conn().appDirectory(query: query) }
    /// A logo the server downloaded for an app, kept for the session.
    public func appLogo(_ key: String) async -> Data? {
        if let d = logoCache[key] { return d }
        guard let d = try? await conn().appLogo(key) else { return nil }
        logoCache[key] = d
        return d
    }
    /// Adds an app through Composio: the sign-in page to open, or the fields to ask for (then call again with values).
    public func connectApp(_ id: String, values: [String: String]? = nil, messageId: String? = nil) async throws -> (authUrl: URL?, fields: [AppField]?) {
        let r = try await conn().connectApp(id, values: values, messageId: messageId)
        if let c = r.connector { upsertConnector(c) }
        return (r.authUrl.flatMap(URL.init(string:)), r.fields)
    }
    /// Where the server's look-up of a connect card's app stands.
    enum AppLookup: Equatable { case waiting, found(ConnectorRequest), none }
    nonisolated static func lookup(_ card: Message?) -> AppLookup {
        guard let part = card?.parts.compactMap({ part -> CardPart? in if case .card(let c) = part { c } else { nil } }).first,
              part.done != true, let request = part.connector else { return .none }
        if request.action == .composio { return .waiting }
        return request.action != .unavailable && request.url.hasPrefix("composio:") ? .found(request) : .none
    }

    /// The app a connect card named, once the server has looked it up after the Composio sign-in (the card then carries
    /// it). Nil when Composio doesn't offer it, or it isn't there within `timeout`.
    public func appFound(forCard messageId: String, timeout: TimeInterval = 10) async -> ConnectorRequest? {
        let until = Date().addingTimeInterval(timeout)
        while Date() < until, !Task.isCancelled {
            switch Self.lookup(messages.values.joined().first { $0.id == messageId }) {
            case .found(let request): return request
            case .none: return nil
            case .waiting: break
            }
            try? await Task.sleep(nanoseconds: 100_000_000)
        }
        return nil
    }
    public func setComposioKey(_ key: String?) async throws { info = try await conn().setComposioKey(key) }
    /// Composio's sign-in page (nil when already signed in); the server then tells every device in its info.
    public func setUpComposio() async throws -> URL? { try await conn().setUpComposio().flatMap(URL.init(string:)) }
    /// Finishes the Composio sign-in. Composio itself isn't one of the apps, so it isn't added to the list.
    public func completeComposioSignIn(_ callback: URL) async throws {
        _ = try await conn().completeConnectorSignIn(callback.absoluteString)
    }
    public func signOutComposio() async throws { info = try await conn().signOutComposio() }
    /// An app, or one of its accounts (the server then sends the app with the accounts left).
    public func removeConnector(_ id: String) async throws {
        try await conn().removeConnector(id)
        connectors.removeAll { $0.id == id }
    }
    /// Another account of a connected app: the sign-in page to open, or the fields to ask for.
    public func addConnectorAccount(_ id: String, values: [String: String]? = nil, messageId: String? = nil) async throws -> (authUrl: URL?, fields: [AppField]?) {
        let r = try await conn().addConnectorAccount(id, values: values, messageId: messageId)
        if let c = r.connector { upsertConnector(c) }
        return (r.authUrl.flatMap(URL.init(string:)), r.fields)
    }
    private func upsertConnector(_ c: Connector) {
        if let i = connectors.firstIndex(where: { $0.id == c.id }) { connectors[i] = c } else { connectors.append(c) }
    }

    // Vault (design §15).
    public func vault() async throws -> [VaultEntry] { try await conn().vault() }
    public func saveVault(_ p: VaultSave) async throws -> [VaultEntry] { try await conn().setVault(p) }
    public func removeVault(_ name: String) async throws -> [VaultEntry] { try await conn().removeVault(name) }
    public func undoSkill(messageId: String) async throws { _ = try await conn().undoSkill(messageId: messageId) }
    public func removeSkill(_ name: String) async throws -> [Skill] { try await conn().removeSkill(name) }
    public func deleteLibraryItem(_ id: String) async throws {
        try await conn().deleteLibraryItem(id)
        libraryRevision += 1
    }
    /// Downloads a Library file into a temporary folder (for Quick Look and Share) and returns its URL.
    public func downloadLibraryItem(_ item: LibraryItem) async throws -> URL {
        let dir = FileManager.default.temporaryDirectory.appendingPathComponent("KrewBot-library/\(UUID().uuidString)")
        let url = try ServerFileName.url(item.name, in: dir)
        let data: Data = try await transfer(upload: false) {
            switch try await fileRoute() {
            case .http(let endpoint): try await AttachmentUploader.downloadLibrary(id: item.id, endpoint: endpoint)
            case .relay(let c): try await c.relayDownload("library", id: item.id, notFound: "File not found")
            }
        }
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        try data.write(to: url)
        return url
    }

    // Accounts (design §10).
    /// An IMAP/SMTP + CalDAV account with an app password (decisions of 2026-11-08): a preset, or the
    /// servers for "Other". The server checks the login before saving it.
    public func connectMail(email: String, password: String, preset: MailPreset?, servers: MailServers? = nil, username: String? = nil) async throws {
        let account = try await conn().connectMail(MailConnectParams(email: email, password: password, preset: preset?.id, servers: servers, username: username))
        if !accounts.contains(where: { $0.id == account.id }) { accounts.append(account) }
    }
    public func removeAccount(_ id: String) async throws {
        try await conn().removeAccount(id, passcode: nil)
        accounts.removeAll { $0.id == id }
    }
    // Connections (Settings → Connections).
    public func setConnectionPermission(_ id: String, _ permission: String, _ value: PermissionValue) async throws {
        upsertConnection(try await conn().setConnectionPermission(id, permission, value))
    }
    public func setConnectionEnabled(_ id: String, _ enabled: Bool) async throws {
        upsertConnection(try await conn().setConnectionEnabled(id, enabled))
    }
    /// Takes an account out of one connection (an account left in none is disconnected: needs the passcode).
    public func removeConnectionAccount(_ id: String, accountId: String) async throws {
        upsertConnection(try await conn().removeConnectionAccount(id, accountId: accountId, passcode: nil))
    }
    /// Takes every account out (with the passcode), or turns an Apple app off.
    public func disconnectConnection(_ id: String) async throws {
        if connections.first(where: { $0.id == id })?.usesAccounts == true {
            upsertConnection(try await conn().disconnectConnection(id, passcode: nil))
        } else {
            upsertConnection(try await conn().disconnectConnection(id, passcode: nil))
        }
    }
    private func upsertConnection(_ c: ServiceConnection) {
        if let i = connections.firstIndex(where: { $0.id == c.id }) { connections[i] = c } else { connections.append(c) }
    }

    /// Only active posts are shown; hidden and tracked ones leave the list.
    private func upsertFeed(_ p: FeedPost) {
        allFeedPosts.removeAll { $0.id == p.id }
        guard p.status == .active else { return }
        allFeedPosts.append(p)
        allFeedPosts.sort { $0.updatedAt > $1.updatedAt }
    }

    private func setTracking(_ r: TrackingListResult) {
        trackingItems = r.items
        trackingTidy = r.tidy.flatMap { $0.kind == .unknown || $0.itemIds.isEmpty ? nil : $0 }
        trackingGrouped = r.groups == true
        trackingSortedAt = Date()
    }

    private func upsertTracking(_ x: TrackingItem) {
        if let i = trackingItems.firstIndex(where: { $0.id == x.id }) { trackingItems[i] = x } else { trackingItems.append(x) }
    }

    // MARK: - cache

    private var saveScheduled = false

    private func saveCacheSoon() {
        guard cache != nil, !saveScheduled else { return }
        saveScheduled = true
        Task { [weak self] in
            try? await Task.sleep(nanoseconds: 2_000_000_000)
            self?.saveScheduled = false
            self?.saveCache()
        }
    }

    private func saveCache() {
        cache?.save(.init(chats: chats, messages: messages.mapValues { Array($0.suffix(100)) }, approvals: allApprovals, info: info))
    }
}

/// Read-only offline cache: a JSON snapshot per server.
struct SessionCache {
    struct Snapshot: Codable {
        var chats: [Chat]
        var messages: [String: [Message]]
        var approvals: [Approval]
        var info: ServerInfo?
    }

    let url: URL

    init(directory: URL, serverId: String) {
        try? FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        url = directory.appendingPathComponent("cache-\(serverId).json")
    }

    func remove() { try? FileManager.default.removeItem(at: url) }

    func load() -> Snapshot? {
        guard let data = try? Data(contentsOf: url) else { return nil }
        return try? JSONDecoder().decode(Snapshot.self, from: data)
    }

    func save(_ s: Snapshot) {
        guard let data = try? JSONEncoder().encode(s) else { return }
        try? data.write(to: url, options: [.atomic, .completeFileProtection])
    }
}

/// The latest picture of a browser being watched: a JPEG frame, or a decoded video frame (`image`).
/// A browser that closed: what it was on, and its last picture (nil when none came).
public struct FinishedBrowser: Sendable, Equatable {
    public let info: BrowserInfo
    public let frame: BrowserFrame?
    public let closedAt: Int64
}

public struct BrowserFrame: @unchecked Sendable, Equatable {
    public let jpeg: Data
    public let image: CGImage?
    /// The page's size in CSS pixels: what `browser.input` click coordinates are in.
    public let width: Int
    public let height: Int
    /// False: the last picture from an earlier watch, shown dimmed until a live one comes.
    public var live = true

    init(jpeg: Data = Data(), image: CGImage? = nil, width: Int, height: Int) {
        self.jpeg = jpeg
        self.image = image
        self.width = width
        self.height = height
    }

    /// The JPEG as a bitmap, decoded now (not when it's first drawn, on the main thread).
    static func decode(_ jpeg: Data) -> CGImage? {
        guard let source = CGImageSourceCreateWithData(jpeg as CFData, nil) else { return nil }
        return CGImageSourceCreateImageAtIndex(source, 0, [kCGImageSourceShouldCacheImmediately: true] as CFDictionary)
    }
}

/// One browser's pictures. `picture`: the newest decoded one, for the live view; `preview`: the same at most four
/// times a second, for the chat's cards and the panel's list (a page with an animation sends many a second).
@MainActor
@Observable
public final class BrowserFrameSlot {
    /// The newest frame as received; not drawn (only `browserFrames` reads it), so it redraws nothing.
    @ObservationIgnored public private(set) var frame: BrowserFrame?
    public private(set) var picture: BrowserFrame?
    public private(set) var preview: BrowserFrame?

    static let previewEvery: Duration = .milliseconds(250)
    @ObservationIgnored private var received = 0
    @ObservationIgnored private var decodedUpTo = 0
    /// Bumped when the browser closes: a decode from before is dropped.
    @ObservationIgnored private var epoch = 0
    @ObservationIgnored private var previewAt: ContinuousClock.Instant?
    @ObservationIgnored private var previewQueued = false

    struct Pending { let frame: BrowserFrame; let serial: Int; let epoch: Int }

    func receive(_ frame: BrowserFrame) {
        self.frame = frame
        received += 1
        if frame.image != nil { decodedUpTo = received }
    }

    /// The newest frame not decoded yet, if any.
    func nextToDecode() -> Pending? {
        guard decodedUpTo < received, let frame, frame.image == nil else { return nil }
        return Pending(frame: frame, serial: received, epoch: epoch)
    }

    func decoded(_ p: Pending, image: CGImage?) {
        guard p.epoch == epoch else { return }
        decodedUpTo = max(decodedUpTo, p.serial)
        guard let image else { return }
        var shown = BrowserFrame(image: image, width: p.frame.width, height: p.frame.height)
        shown.live = frame?.live ?? true
        show(shown)
    }

    func show(_ f: BrowserFrame) {
        picture = f
        let now = ContinuousClock.now
        if let at = previewAt, now - at < Self.previewEvery {
            // Too soon: the newest picture becomes the preview when the time's up.
            guard !previewQueued else { return }
            previewQueued = true
            let wait = Self.previewEvery - (now - at)
            let epoch = self.epoch
            Task { [weak self] in
                try? await Task.sleep(for: wait)
                guard let self, self.epoch == epoch else { return }
                self.previewQueued = false
                self.preview = self.picture
                self.previewAt = .now
            }
            return
        }
        preview = f
        previewAt = now
    }

    /// The stream stopped: the last picture stays, dimmed.
    func dim() {
        frame?.live = false
        if picture?.live == true { picture?.live = false }
        if preview?.live == true { preview?.live = false }
    }

    /// The browser closed: nothing to show, and a decode from before is dropped.
    func clear() {
        epoch += 1
        frame = nil
        picture = nil
        preview = nil
        decodedUpTo = received
        previewQueued = false
        previewAt = nil
    }
}

/// A critical action waiting for the passcode; the app shows a keypad and calls `finish`.
public struct PasscodeRequest: Identifiable {
    public let id = UUID()
    public let reason: String
    /// Why it asks again (a wrong passcode).
    public let problem: String?
    let done: (String?) -> Void
    public func finish(_ code: String?) { done(code) }
}

/// Session.within's: the first of the work and the timer ends it.
private final class WithinDone { var done = false }

/// A voice answer that didn't answer in time and couldn't be withdrawn either (the assistant isn't answering): it may
/// or may not have gone through.
public struct AnswerUnconfirmed: Error, LocalizedError {
    public var errorDescription: String? { "Your assistant isn't answering, so I can't tell yet if that went through." }
}

/// A voice answer whose wait for a hosted assistant waking ran out: nothing was sent.
public struct AssistantStillWaking: Error, LocalizedError {
    public var errorDescription: String? { "Your assistant is still waking up. Answer again in a moment." }
}

/// The user closed the passcode keypad.
public struct PasscodeCancelled: Error, LocalizedError {
    public var errorDescription: String? { "Cancelled." }
}

/// The server's refusal on a relay connection made with an expired pass, until relay.enroll renews it
/// (protocol/methods.ts ErrorCodes.PassExpired).
public enum RelayPassErrors {
    public static let expired = 1302
    /// relay.registerDevice: this Mac already made its relay identity this month (protocol ErrorCodes.DeviceLimit).
    public static let deviceLimit = 1303
    /// relay.registerDevice: this Mac is banned from the relay (ErrorCodes.DeviceBanned).
    public static let deviceBanned = 1304
    /// relay.registerDevice: Apple or the relay says try again later (ErrorCodes.TryLater).
    public static let tryLater = 1305
}

/// The server's passcode error codes (protocol/methods.ts ErrorCodes).
public enum PasscodeErrors {
    public static let required = 1201
    public static let wrong = 1202
    public static let locked = 1203
    public static let notSet = 1204
}

extension Message {
    /**
     This version of a message, given the one the client holds. Versions of a streaming reply can arrive out
     of order (a list and live events race): a finished reply never goes back to streaming, and text this
     client already streamed further is kept. Parts are only ever appended, so they line up by index.
     */
    func merged(over old: Message) -> Message {
        guard status == .streaming else { return self }
        guard old.status == .streaming else { return old }
        var m = self
        for (i, oldPart) in old.parts.enumerated() {
            guard i < m.parts.count else { m.parts.append(oldPart); continue }
            if case .text(let mine) = m.parts[i], case .text(let theirs) = oldPart,
               theirs.text.utf16.count > mine.text.utf16.count { m.parts[i] = oldPart }
        }
        return m
    }
}

/// Local taps reserve a request before any suspension. The server arbitrates between devices.
@MainActor @Observable
public final class RequestActions {
    public enum Key: Hashable { case card(String), approval(Int), browser(String) }
    public private(set) var pending: Set<Key> = []
    public private(set) var browserErrors: [String: String] = [:]

    @discardableResult
    public func run(_ key: Key, report: @escaping (Error?) -> Void,
                    _ work: @escaping @MainActor () async throws -> Void) -> Task<Void, Never>? {
        guard pending.insert(key).inserted else { return nil }
        report(nil)
        return Task {
            defer { pending.remove(key) }
            do { try await work() } catch { report(error) }
        }
    }

    fileprivate func clearInactiveErrors(_ browsers: [BrowserInfo]) {
        guard !browserErrors.isEmpty else { return }
        browserErrors = browserErrors.filter { id, _ in browsers.contains { $0.id == id } }
    }

    public func control(_ id: String, _ work: @escaping @MainActor () async throws -> Void) {
        run(.browser(id), report: { self.browserErrors[id] = $0?.localizedDescription }, work)
    }
}
