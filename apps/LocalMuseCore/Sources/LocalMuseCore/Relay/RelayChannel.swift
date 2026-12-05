// The relay route's transport: the data channel to the assistant, which a Connection speaks JSON-RPC over
// (design §3), each frame one message, or pieces of one when it's over the channel's limit (Framing). The data channel is the
// connection: the relay lets go of its socket once the channel is up (PROTOCOL.md "Device connect" step 8).
// The socket is only kept for a relay that doesn't, where closing it would end the session.
//
// A peer that goes quiet (ICE "disconnected") gets lostPeerAfter to come back before the channel ends, the
// same grace the assistant gives (server/src/relay/sessions.ts LOST_PEER_MS); Session then reconnects.
import Foundation

final class RelayChannel: @unchecked Sendable {
    let pass: String
    let deviceId: String
    /// The hosted assistant's monthly hours, when the relay said them (from 80%, cloud D82).
    let budget: HostedBudget?
    /// The cloud browser's video, when the assistant offered its track (design §14).
    let video: BrowserVideo?
    private let channel: DataChannel
    private let peer: PeerConnection
    private let socket: URLSessionWebSocketTask
    private let urlSession: URLSession
    private let lock = NSLock()
    private var ended = false
    private var lostTimer: DispatchWorkItem?
    private var _onMessage: (@Sendable (Data) -> Void)?
    /// Messages that came before anyone listened (an event pushed as the channel opened).
    private var early: [Data] = []
    private var _onEnded: (@Sendable () -> Void)?
    /// File channels in use (withFileChannel): told they closed when the session ends.
    private var fileChannels: [UUID: DataChannel] = [:]
    /// Big messages' pieces, put back together (Framing); and the big ones this side sends, numbered.
    private var joiner = Framing.Joiner()
    private var sentBig = 0
    private let sendLock = NSLock()
    /// Messages go to onMessage one at a time, in the order they came.
    private let delivery = DispatchQueue(label: "krewbot.relay.channel")

    /// How long a disconnected peer may stay disconnected (the server's LOST_PEER_MS).
    static let lostPeerAfter: TimeInterval = 15
    /// Each end pings this often and lets go of a channel silent for `silentAfter` (the server's PING_MS and
    /// SILENT_MS): WebRTC can take half a minute to notice a peer that vanished. Pings never reach the RPC.
    static let pingEvery: TimeInterval = 5
    static let silentAfter: TimeInterval = 15
    static let ping = Data("ping".utf8)
    private var heardAt = Date()
    private var pinger: DispatchSourceTimer?

    init(pass: String, deviceId: String, channel: DataChannel, peer: PeerConnection, socket: URLSessionWebSocketTask, urlSession: URLSession,
         budget: HostedBudget? = nil, video: BrowserVideo? = nil, lostPeerAfter: TimeInterval = RelayChannel.lostPeerAfter) {
        self.pass = pass
        self.deviceId = deviceId
        self.budget = budget
        self.video = video
        self.channel = channel
        self.peer = peer
        self.socket = socket
        self.urlSession = urlSession
        channel.onMessage = { [weak self] data in self?.received(data) }
        let pinger = DispatchSource.makeTimerSource(queue: DispatchQueue.global())
        pinger.schedule(deadline: .now() + Self.pingEvery, repeating: Self.pingEvery)
        pinger.setEventHandler { [weak self] in self?.pingOrLetGo() }
        self.pinger = pinger
        pinger.resume()
        channel.onClosed = { [weak self] in self?.close() }
        peer.onStateChange = { [weak self] state in
            guard let self else { return }
            switch state {
            case .failed, .closed: self.close()
            case .disconnected:
                let timer = DispatchWorkItem { [weak self] in self?.close() }
                let old = self.lock.withLock { () -> DispatchWorkItem? in
                    defer { self.lostTimer = timer }
                    return self.lostTimer
                }
                old?.cancel()
                DispatchQueue.global().asyncAfter(deadline: .now() + lostPeerAfter, execute: timer)
            default:
                self.lock.withLock { () -> DispatchWorkItem? in
                    defer { self.lostTimer = nil }
                    return self.lostTimer
                }?.cancel()
            }
        }
    }

    deinit { close() }

    /// Each message; set once (messages that came earlier are handed over at once).
    var onMessage: (@Sendable (Data) -> Void)? {
        get { lock.withLock { _onMessage } }
        set {
            lock.withLock { _onMessage = newValue }
            // After whatever is already queued: the backlog, then (received) anything newer, in order.
            delivery.async { [weak self] in
                guard let self, let newValue else { return }
                let backlog: [Data] = self.lock.withLock {
                    defer { self.early.removeAll() }
                    return self.early
                }
                for m in backlog { newValue(m) }
            }
        }
    }

    /// Called once when the channel ends (either side closed it, or the peer was lost).
    var onEnded: (@Sendable () -> Void)? {
        get { lock.withLock { _onEnded } }
        set { lock.withLock { _onEnded = newValue } }
    }

    /// One frame: as one message if it fits, else in pieces, one after another (no other frame between them).
    func send(_ text: String) throws {
        try sendLock.withLock {
            sentBig += 1
            for m in Framing.split(text, id: sentBig) { try channel.send(m) }
        }
    }

    /// Transfers on this session: at most Transfers.relayLimit at once, the rest wait (B4).
    let transfers = TransferQueue(limit: Transfers.relayLimit)

    /// Runs one transfer on a file channel of its own (ChannelFiles), closed after, once it's its turn; if the
    /// session ends meanwhile, the transfer is told its channel closed.
    func withFileChannel<T>(_ body: (DataChannel) async throws -> T) async throws -> T {
        try await transfers.acquire()
        defer { transfers.release() }
        let dc = try await openFileChannel()
        let key = UUID()
        let gone = lock.withLock { () -> Bool in
            if ended { return true }
            fileChannels[key] = dc
            return false
        }
        defer {
            lock.withLock { fileChannels[key] = nil }
            dc.close()
        }
        if gone { throw ConnectionError.closed }
        return try await body(dc)
    }

    /// A file channel for one transfer, once it's open.
    private func openFileChannel(timeout: TimeInterval = 15) async throws -> DataChannel {
        if lock.withLock({ ended }) { throw ConnectionError.closed }
        let dc = try DataChannel.open(on: peer, label: ChannelFiles.label)
        let once = OnceContinuation<Void>()
        return try await withCheckedThrowingContinuation { (c: CheckedContinuation<DataChannel, Error>) in
            once.set { result in
                switch result {
                case .success: c.resume(returning: dc)
                case .failure(let e):
                    dc.close()
                    c.resume(throwing: e)
                }
            }
            dc.onOpen = { once.finish(.success(())) }
            dc.onClosed = { once.finish(.failure(ConnectionError.closed)) }
            DispatchQueue.global().asyncAfter(deadline: .now() + timeout) { once.finish(.failure(ConnectionError.unreachable(Connection.timedOut))) }
        }
    }

    /// Something came on one of the session's other channels (a file's bytes): the peer is there.
    func heard() {
        lock.withLock { heardAt = Date() }
    }

    func close() {
        let (first, cb, files): (Bool, (@Sendable () -> Void)?, [DataChannel]) = lock.withLock {
            defer { ended = true; lostTimer?.cancel(); lostTimer = nil; early.removeAll(); fileChannels.removeAll() }
            return (!ended, _onEnded, Array(fileChannels.values))
        }
        guard first else { return }
        transfers.close()
        pinger?.cancel()
        video?.close()
        for dc in files { dc.onClosed?() }
        channel.close()
        peer.close()
        socket.cancel(with: .normalClosure, reason: nil)
        urlSession.invalidateAndCancel()
        cb?()
    }

    private func pingOrLetGo() {
        let silent = lock.withLock { Date().timeIntervalSince(heardAt) > Self.silentAfter }
        if silent { return close() }
        sendLock.withLock { _ = try? channel.send("ping") }
    }

    private func received(_ data: Data) {
        lock.withLock { heardAt = Date() }
        if data == Self.ping { return }
        let joined: Result<Data?, Error> = lock.withLock { ended ? .success(nil) : Result { try joiner.push(data) } }
        guard case .success(let whole) = joined else { return close() } // pieces out of order, or too big
        guard let whole else { return }
        delivery.async { [weak self] in
            guard let self else { return }
            let handler: (@Sendable (Data) -> Void)? = self.lock.withLock {
                if self.ended { return nil }
                // No one listening yet, or a backlog still to hand over first: it waits its turn.
                if self._onMessage == nil || !self.early.isEmpty {
                    self.early.append(whole)
                    return nil
                }
                return self._onMessage
            }
            handler?(whole)
        }
    }
}

/// Settles a callback once, whichever of several events comes first.
final class OnceContinuation<T>: @unchecked Sendable {
    private let lock = NSLock()
    private var handler: ((Result<T, Error>) -> Void)?
    private var early: Result<T, Error>?
    private var done = false

    func set(_ h: @escaping (Result<T, Error>) -> Void) {
        let r: Result<T, Error>? = lock.withLock {
            if let early { return early }
            handler = h
            return nil
        }
        if let r { h(r) }
    }

    func finish(_ r: Result<T, Error>) {
        let h: ((Result<T, Error>) -> Void)? = lock.withLock {
            guard !done else { return nil }
            done = true
            if handler == nil { early = r }
            return handler
        }
        h?(r)
    }
}
