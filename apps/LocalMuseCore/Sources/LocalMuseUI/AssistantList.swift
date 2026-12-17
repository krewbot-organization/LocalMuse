// Several assistants on one device (decided 2026-11-24; the relay and the server already allow several per device):
// some on this Mac, some on another machine, some hosted in the cloud. Each has its own Session, Keychain item
// (CredentialStore), pass and push grant. One is in front: the window shows it, and the switcher (the Mac's rail,
// the iPhone's picker) changes which. The Mac keeps every assistant connected, so each can use the Mac's tools and
// the rail shows what's new on each; the iPhone connects only the one in front (connecting wakes a hosted assistant
// that's asleep), and the others reach it by push, each alert naming its assistant.
import LocalMuseCore
import Observation
import SwiftUI

@MainActor
@Observable
public final class AssistantList {
    /// In the order the person sees them (the Mac's own first, then as they were added or moved).
    public private(set) var sessions: [Session] = []
    /// The server id of the assistant in front.
    public private(set) var activeId: String?
    /// The Mac: every assistant connected. The iPhone: only the one in front.
    public let keepsAllConnected: Bool
    /// Set by the app: opens its pairing screen, to add another assistant.
    public var onAdd: (() -> Void)?
    public var onPairByCode: (() -> Void)?
    var reopenSettings = false
    public var pendingRemovalNames: [String] = []

    /// Remove sessions through their original identity, never through the selection.
    public func forgetAccountSessions(_ aids: Set<String>) {
        for s in sessions where s.credentials.requiresAccount || s.onHostedAssistant || s.isGuestHere
            || s.credentials.relay.map({ aids.contains($0.aid) }) == true {
            forget(s.credentials.serverId)
        }
    }
    /// Set by the app: when an assistant is forgotten, after its session stopped and forgot what this device kept for it
    /// (the Keychain items, push keys and reminders are the app's to remove).
    public var onForget: ((Session) -> Void)?

    @ObservationIgnored private let make: (ServerCredentials) -> Session
    @ObservationIgnored private let defaults: UserDefaults?
    /// Sessions started at least once (on the iPhone, the ones not in front are paused, not stopped).
    @ObservationIgnored private var started = Set<String>()
    /// The iPhone is in the background: nothing connects until `resume`.
    @ObservationIgnored private var inBackground = false

    static let orderKey = "KrewBot.assistants.order"
    static let activeKey = "KrewBot.assistants.active"

    /// `make` builds a session for an assistant with the app's callbacks set, not yet started. `defaults`: where the
    /// order and the one in front are kept (nil in tests and UI tests).
    public init(keepsAllConnected: Bool, defaults: UserDefaults? = .standard, make: @escaping (ServerCredentials) -> Session) {
        self.keepsAllConnected = keepsAllConnected
        self.defaults = defaults
        self.make = make
        activeId = defaults?.string(forKey: Self.activeKey)
        followTappedNotifications()
        keepFacesApart()
    }

    public var active: Session? { sessions.first { $0.credentials.serverId == activeId } ?? sessions.first }
    public var isEmpty: Bool { sessions.isEmpty }
    /// The rail (Mac) and the switcher (iPhone) only once there's a choice: two assistants, or one on the account
    /// waiting to be added here. With one, another is added from Settings → Account.
    public var showsSwitcher: Bool { sessions.count > 1 || !AccountJoin.shared.rows.isEmpty }

    // MARK: - adding and forgetting

    /// The saved assistants at launch, in the order the person left them.
    public func restore(_ all: [ServerCredentials]) {
        let order = defaults?.stringArray(forKey: Self.orderKey) ?? []
        let sorted = all.sorted { (order.firstIndex(of: $0.serverId) ?? .max) < (order.firstIndex(of: $1.serverId) ?? .max) }
        for creds in sorted { add(creds, activate: false, restoring: true) }
        if active == nil || activeId == nil { activeId = sessions.first?.credentials.serverId }
        startIfNeeded()
        followPendingAssistant()
    }

    /// Adds an assistant (just paired, or the Mac's own), or takes new credentials for one already here (paired
    /// again: a new session; the same device with new addresses: kept as is). `first`: put it at the top (the
    /// Mac's own assistant). `activate`: bring it to the front.
    @discardableResult
    public func add(_ creds: ServerCredentials, activate: Bool = true, first: Bool = false) -> Session {
        add(creds, activate: activate, first: first, restoring: false)
    }

    @discardableResult
    private func add(_ creds: ServerCredentials, activate: Bool, first: Bool = false, restoring: Bool) -> Session {
        let id = creds.serverId
        let previous = active
        if let i = sessions.firstIndex(where: { $0.credentials.serverId == id }) {
            if sessions[i].credentials.sameDevice(as: creds) {
                sessions[i].credentials = creds
            } else {
                sessions[i].stop()
                started.remove(id)
                sessions[i] = make(creds)
            }
        } else if first {
            sessions.insert(make(creds), at: 0)
        } else {
            sessions.append(make(creds))
        }
        if activate || activeId == nil || active == nil { setActive(id) }
        // The iPhone lets the one it leaves go, as when switching.
        if !keepsAllConnected, let previous, previous !== active, sessions.contains(where: { $0 === previous }) { previous.pause() }
        saveOrder()
        startIfNeeded()
        if !restoring { followPendingAssistant() }
        return sessions.first { $0.credentials.serverId == id }!
    }

    /// Forgets an assistant on this device (its data stays where it runs). The next one comes to the front.
    public func forget(_ serverId: String) {
        guard let i = sessions.firstIndex(where: { $0.credentials.serverId == serverId }) else { return }
        let s = sessions.remove(at: i)
        started.remove(serverId)
        s.forgetLocalData()
        onForget?(s)
        if activeId == serverId { setActive(sessions[safe: min(i, sessions.count - 1)]?.credentials.serverId) }
        saveOrder()
        startIfNeeded()
    }

    /// Stops and drops an assistant without forgetting what this device kept (the Mac's own, when it stops running here).
    public func drop(_ serverId: String) {
        guard let i = sessions.firstIndex(where: { $0.credentials.serverId == serverId }) else { return }
        sessions.remove(at: i).stop()
        started.remove(serverId)
        applyFaceColors()
        if activeId == serverId { setActive(sessions.first?.credentials.serverId) }
        startIfNeeded()
    }

    /// Every session stops (quitting).
    public func stopAll() {
        for s in sessions { s.stop() }
        started = []
    }

    // MARK: - switching

    /// Brings an assistant to the front.
    public func activate(_ serverId: String) {
        guard serverId != active?.credentials.serverId, sessions.contains(where: { $0.credentials.serverId == serverId }) else { return }
        let previous = active
        setActive(serverId)
        // The iPhone lets the one it left go: its alerts come by push from now on.
        if !keepsAllConnected, let previous { previous.pause() }
        startIfNeeded()
        active?.wake()
    }

    /// The assistant at a position (⌘1 … ⌘9).
    public func activate(at index: Int) {
        guard let s = sessions[safe: index] else { return }
        activate(s.credentials.serverId)
    }

    /// The next or previous assistant, wrapping round.
    public func activateNext(_ step: Int) {
        guard sessions.count > 1, let i = sessions.firstIndex(where: { $0 === active }) else { return }
        activate(at: (i + step + sessions.count) % sessions.count)
    }

    /// Moves an assistant up (-1) or down (+1) the list.
    public func move(_ serverId: String, by offset: Int) {
        guard let i = sessions.firstIndex(where: { $0.credentials.serverId == serverId }) else { return }
        let j = i + offset
        guard sessions.indices.contains(j) else { return }
        sessions.insert(sessions.remove(at: i), at: j)
        saveOrder()
    }

    /// The iPhone's list, reordered by dragging.
    public func move(fromOffsets source: IndexSet, toOffset destination: Int) {
        sessions.move(fromOffsets: source, toOffset: destination)
        saveOrder()
    }

    // MARK: - the app in the background (iPhone)

    /// Away: the one in front lets its connection go (the iPhone; the server pushes instead).
    public func pause() {
        inBackground = true
        active?.pause()
    }

    /// Back: the one in front connects again.
    public func resume() {
        inBackground = false
        guard let s = active else { return }
        if started.contains(s.credentials.serverId) { s.resume() } else { startIfNeeded() }
    }

    // MARK: - notifications

    /// The assistant a notification names (an aid or a server id).
    public func session(for assistantId: String) -> Session? {
        sessions.first { $0.credentials.isAssistant(assistantId) }
    }

    /// What a notification from this session carries: its id always; its name only once there are several.
    public func source(for session: Session) -> NotificationSource {
        NotificationSource(id: session.credentials.assistantId,
                           name: sessions.count > 1 ? (session.info?.assistantName ?? session.credentials.name) : nil)
    }

    /// Kept connected: every one on the Mac, only the one in front on the iPhone.
    public func isLive(_ s: Session) -> Bool { keepsAllConnected || s === active }

    /// What's new on an assistant: unread messages and approvals waiting.
    public static func newCount(_ s: Session) -> Int { s.unreadTotal + s.pendingApprovals.count }

    /// What's new on the assistants not in front (the iPhone's switcher button shows a dot).
    public var newElsewhere: Int { sessions.filter { $0 !== active }.reduce(0) { $0 + Self.newCount($1) } }

    // MARK: - private

    private func setActive(_ id: String?) {
        activeId = id
        if let id { defaults?.set(id, forKey: Self.activeKey) } else { defaults?.removeObject(forKey: Self.activeKey) }
    }

    private func saveOrder() {
        applyFaceColors()
        defaults?.set(sessions.map(\.credentials.serverId), forKey: Self.orderKey)
    }

    /// Starts what should be running: every session on the Mac, the one in front on the iPhone (not in the background).
    private func startIfNeeded() {
        for s in sessions where !started.contains(s.credentials.serverId) {
            guard keepsAllConnected || (s === active && !inBackground) else { continue }
            started.insert(s.credentials.serverId)
            s.start()
        }
        if !keepsAllConnected, !inBackground, let s = active, s.paused { s.resume() }
    }

    /// Like a team chat app's workspace icons, every assistant here looks different: one on the default colour
    /// (coral, which most are never changed from) keeps it if no other has it, and the others on it get the next
    /// colour nobody uses. A colour someone chose is kept. Ordered by server id, not by the rail, so moving one
    /// doesn't recolour the others; and only on this device (the assistant's own setting is left as it is).
    static func faceColors(_ own: [(id: String, color: String)]) -> [String: String] {
        let palette = MusePalette.all.map(\.id)
        var used = Set(own.map(\.color).filter { $0 != MusePalette.coral.id })
        var result: [String: String] = [:]
        for (id, color) in own.sorted(by: { $0.id < $1.id }) where color == MusePalette.coral.id {
            let free = palette.first { !used.contains($0) }
            if let free, free != color { result[id] = free }
            used.insert(free ?? color)
        }
        return result
    }

    /// Gives each session its face colour here, again whenever the list or an assistant's own colour changes.
    private func keepFacesApart() {
        withObservationTracking {
            applyFaceColors()
        } onChange: { [weak self] in
            Task { @MainActor in self?.keepFacesApart() }
        }
    }

    /// At once when the list changes (the tracking above follows a colour set in Settings, a turn later).
    private func applyFaceColors() {
        let colors = Self.faceColors(sessions.map { ($0.credentials.serverId, $0.info?.appearance?.avatarColor ?? MusePalette.coral.id) })
        for s in sessions {
            let here = colors[s.credentials.serverId]
            if s.faceColorHere != here { s.faceColorHere = here }
        }
    }

    /// A tapped notification from another assistant: bring it to the front, where its RootView runs the action.
    private func followTappedNotifications() {
        withObservationTracking {
            _ = AppActions.shared.pendingAssistant
        } onChange: { [weak self] in
            Task { @MainActor in
                self?.followPendingAssistant()
                self?.followTappedNotifications()
            }
        }
    }

    private func followPendingAssistant() {
        let actions = AppActions.shared
        guard let id = actions.pendingAssistant, !sessions.isEmpty else { return }
        guard let s = session(for: id) else {
            // A stale notification must never open a chat on another assistant.
            actions.finish()
            return
        }
        activate(s.credentials.serverId)
        if actions.pending == nil { actions.pendingAssistant = nil }
    }
}

extension Array {
    subscript(safe i: Int) -> Element? { indices.contains(i) ? self[i] : nil }
}
