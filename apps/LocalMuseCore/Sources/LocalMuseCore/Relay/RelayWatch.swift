// Watching the relay for the assistant to come up (decision of 2026-11-12, "relay watch"; localmuse-relay
// PROTOCOL.md "Watch"): a Mac that isn't connected to its hosted assistant holds one of these, so it connects
// as soon as the assistant wakes (for a scheduled task, say) and the assistant has the Mac's tools again.
//
//   relay socket: challenge → watch {proof, pass} → watching → … → awake (the assistant's link is up, now or
//   later). A watch never wakes the assistant. Errors are the connect's ({t:"error", code}, then the relay
//   closes); the relay also closes the watch when the pass expires.
//
// Keepalive: a WebSocket ping every minute (a protocol ping, not a text message: Cloudflare answers those for a
// hibernating room without waking or billing it); no pong within 20 s means the socket is dead.
import Foundation

/// How a watch ended.
public enum RelayWatchEnd: Equatable, Sendable {
    /// The assistant is up: connect now.
    case awake
    /// The relay said no ({t:"error", code}); Routing.terminalRelayCodes mean the pairing won't work as it stands.
    case refused(String)
    /// The socket closed, failed, missed a pong, or the watch was cancelled: watch again (with the backoff).
    case dropped(String)
}

/// How often a watch pings, and how long it waits for the pong.
public struct RelayKeepalive: Sendable {
    public var every: TimeInterval
    public var within: TimeInterval
    /// How long the relay gets to say `watching`.
    public var handshake: TimeInterval
    public init(every: TimeInterval, within: TimeInterval, handshake: TimeInterval = 30) {
        self.every = every
        self.within = within
        self.handshake = handshake
    }

    public static let standard = RelayKeepalive(every: 60, within: 20)
}

extension RelayClient {
    /// Watches until the assistant is up, the relay refuses, or the socket drops (or the task is cancelled).
    /// `onWatching` runs once the relay has taken the watch.
    public func watch(_ creds: RelayCredentials, keepalive: RelayKeepalive = .standard,
                      onWatching: @escaping @Sendable () -> Void = {}) async -> RelayWatchEnd {
        guard let base = Self.socketBase(creds.relayURL),
              var c = URLComponents(url: base.appendingPathComponent("v1/device"), resolvingAgainstBaseURL: false)
        else { return .refused("bad_relay_url") }
        c.queryItems = [URLQueryItem(name: "aid", value: creds.aid)]
        if let code = await attestation?.blocked(relay: creds.relayURL) { return .refused(code) }
        let watcher = RelayWatcher(client: self, relayURL: creds.relayURL, url: c.url!, aid: creds.aid, pass: creds.pass, keepalive: keepalive,
                                   onWatching: onWatching)
        let end = await withTaskCancellationHandler {
            await watcher.run()
        } onCancel: {
            watcher.finish(.dropped("cancelled"))
        }
        if end == .refused("device_banned") { await attestation?.refusedForGood(relay: creds.relayURL, code: "device_banned") }
        // Not attested (design §4): attest, and the caller's next watch carries it.
        guard end == .refused("attest_required"), attestation != nil else { return end }
        do {
            do { try await attest(relayURL: creds.relayURL) } catch RelayError.refused("device_limit") where creds.gatewayURL != nil {
                try await attestWithGatewayVoucher(relayURL: creds.relayURL, gatewayURL: creds.gatewayURL!, aid: creds.aid,
                                                   admission: .pass(creds.pass))
            }
        } catch RelayError.refused(let code) { return .refused(code) } catch {
            return .dropped("attesting failed")
        }
        return .dropped("attested")
    }

    /// Whether `pass` still checks out against the assistant's key: an expired pass can't watch (or connect).
    public func passIsCurrent(_ creds: RelayCredentials) -> Bool {
        (try? Signed.verify(.pass, creds.pass, now: now(), id: creds.aid, key: creds.assistantKey)) != nil
    }
}

/// One watch socket, until it ends.
final class RelayWatcher: @unchecked Sendable {
    private let client: RelayClient
    private let relayURL: URL
    private let url: URL
    private let aid: String
    private let pass: String
    private let keepalive: RelayKeepalive
    private let onWatching: @Sendable () -> Void
    private let lock = NSLock()
    private let session = URLSession(configuration: .ephemeral)
    private var socket: URLSessionWebSocketTask?
    private var continuation: CheckedContinuation<RelayWatchEnd, Never>?
    private var ended: RelayWatchEnd?
    private var watching = false
    /// The ping waiting for its pong (each ping gets the next number).
    private var pingNumber = 0
    private var ponged = 0

    init(client: RelayClient, relayURL: URL, url: URL, aid: String, pass: String, keepalive: RelayKeepalive,
         onWatching: @escaping @Sendable () -> Void) {
        self.relayURL = relayURL
        self.client = client
        self.url = url
        self.aid = aid
        self.pass = pass
        self.keepalive = keepalive
        self.onWatching = onWatching
    }

    func run() async -> RelayWatchEnd {
        await withCheckedContinuation { (c: CheckedContinuation<RelayWatchEnd, Never>) in
            let already: RelayWatchEnd? = lock.withLock {
                if let ended { return ended }
                continuation = c
                return nil
            }
            if let already { return c.resume(returning: already) }
            let task = session.webSocketTask(with: url)
            lock.withLock { socket = task }
            task.resume()
            receive(task)
            DispatchQueue.global().asyncAfter(deadline: .now() + keepalive.handshake) { [weak self] in
                guard let self, !self.lock.withLock({ self.watching }) else { return }
                self.finish(.dropped("the relay didn't take the watch"))
            }
        }
    }

    private func receive(_ task: URLSessionWebSocketTask) {
        task.receive { [weak self] result in
            guard let self else { return }
            switch result {
            case .success(let message):
                let data: Data? = switch message {
                case .string(let s): Data(s.utf8)
                case .data(let d): d
                @unknown default: nil
                }
                if let data, let m = try? JSONDecoder().decode([String: JSONValue].self, from: data) { self.handle(m) }
                if self.lock.withLock({ self.ended == nil }) { self.receive(task) }
            case .failure(let error):
                self.finish(.dropped(error.localizedDescription))
            }
        }
    }

    private func handle(_ m: [String: JSONValue]) {
        switch m["t"]?.stringValue {
        case "challenge":
            guard let nonce = m["nonce"]?.stringValue else { return finish(.dropped("bad challenge")) }
            let proof: String
            do { proof = try client.identity.proof(aid: aid, nonce: nonce, now: client.now()) } catch {
                return finish(.dropped("couldn't sign the proof"))
            }
            var watch: [String: JSONValue] = ["t": .string("watch"), "proof": .string(proof), "pass": .string(pass), "attest": .string("")]
            let attestation = client.attestation, relay = relayURL
            let base = watch
            Task {
                var message = base
                if let attestation { message.merge(await attestation.connectFields(relay: relay, nonce: nonce)) { _, new in new } }
                self.send(message)
            }
        case "watching":
            let first: Bool = lock.withLock {
                defer { watching = true }
                return !watching && ended == nil
            }
            if first {
                onWatching()
                schedulePing()
            }
        case "awake":
            finish(.awake)
        case "error":
            finish(.refused(m["code"]?.stringValue ?? "unknown"))
        default:
            break
        }
    }

    private func send(_ m: [String: JSONValue]) {
        guard let task = lock.withLock({ socket }), let data = try? JSONEncoder().encode(m) else { return }
        task.send(.string(String(decoding: data, as: UTF8.self))) { [weak self] error in
            if let error { self?.finish(.dropped(error.localizedDescription)) }
        }
    }

    // MARK: - keepalive

    private func schedulePing() {
        DispatchQueue.global().asyncAfter(deadline: .now() + keepalive.every) { [weak self] in self?.ping() }
    }

    private func ping() {
        let next: (URLSessionWebSocketTask, Int)? = lock.withLock {
            guard ended == nil, let socket else { return nil }
            pingNumber += 1
            return (socket, pingNumber)
        }
        guard let (task, n) = next else { return }
        task.sendPing { [weak self] error in
            guard let self else { return }
            if let error { return self.finish(.dropped(error.localizedDescription)) }
            self.lock.withLock { self.ponged = max(self.ponged, n) }
            self.schedulePing()
        }
        DispatchQueue.global().asyncAfter(deadline: .now() + keepalive.within) { [weak self] in
            guard let self, self.lock.withLock({ self.ponged < n }) else { return }
            self.finish(.dropped("no pong"))
        }
    }

    // MARK: - ending

    func finish(_ end: RelayWatchEnd) {
        let first: (CheckedContinuation<RelayWatchEnd, Never>?, URLSessionWebSocketTask?)? = lock.withLock {
            guard ended == nil else { return nil }
            ended = end
            defer { continuation = nil }
            return (continuation, self.socket)
        }
        guard let (c, socket) = first else { return }
        socket?.cancel(with: .normalClosure, reason: nil)
        session.invalidateAndCancel()
        c?.resume(returning: end)
    }
}

/// A flag set from another thread (a watch's `onWatching`).
final class Flag: @unchecked Sendable {
    private let lock = NSLock()
    private var on = false
    func set() { lock.withLock { on = true } }
    var value: Bool { lock.withLock { on } }
}
