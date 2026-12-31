// One connection to the server, speaking JSON-RPC 2.0 (design §3), over one of two routes (design §4): a
// WebSocket straight to the server, or the relay's data channel (RelayChannel). Same-Wi-Fi WebSockets pin the
// server's self-signed certificate by its SHA-256 fingerprint; ts.net names use normal TLS; the relay's
// channel is bound to the assistant's pinned key (RelayClient).
import CryptoKit
import Foundation
import Security

/// The distinct errors the apps show (design §4).
public enum ConnectionError: Error, Equatable, Sendable, LocalizedError {
    case unreachable(String)
    /// The relay route failed (the relay or the assistant said no, or it timed out); the reason is shown.
    case relayUnreachable(String)
    /// The relay had no TURN for the session (its ice said `turn`) and STUN alone didn't connect from this
    /// network: retried with a long backoff, and at once on a network change (the relay's `no_turn` error).
    case noTurn
    /// The relay won't take another device of this kind on the assistant (`too_many_devices`): not retried by
    /// itself; the person's next action tries again (one removed on another device frees the place).
    case tooManyDevices(MaxDevices?)
    case deviceRemoved
    case unauthorized
    case serverIdentityChanged
    case certificateMismatch
    case serverStopping
    /// The assistant said it's going to sleep (`{t:"sleeping"}`). A hosted machine about to be suspended: never
    /// shown, Session goes quiet and reconnects when the person does something. A Mac: Session says so at once
    /// (`macAsleep`), and retries until it wakes.
    case sleeping
    case rpc(code: Int, message: String)
    case closed
    /// The server moved (design §17) and this device has no relay route to follow it: pair again. Remembered
    /// (ServerCredentials.moved), so it's said even after the old server is gone.
    case serverMoved
    /// The assistant was deleted with its KrewBot account: nothing to reach. Remembered
    /// (ServerCredentials.deleted).
    case assistantDeleted

    public var errorDescription: String? {
        switch self {
        case .unreachable: return message(place: .unknown, name: "your assistant")
        case .relayUnreachable(let why): return why
        case .noTurn: return RelayError.noTurn.errorDescription
        case .tooManyDevices(let cap): return RelayError.tooManyDevices(cap).errorDescription
        case .deviceRemoved, .unauthorized: return message(place: .unknown, name: "your assistant")
        case .serverIdentityChanged: return message(place: .unknown, name: "your assistant")
        case .certificateMismatch: return message(place: .unknown, name: "your assistant")
        case .serverStopping: return "KrewBot is restarting."
        case .sleeping: return "Your assistant is resting."
        case .rpc(_, let message): return message
        case .closed: return "The connection dropped. Trying again…"
        case .serverMoved: return message(place: .unknown, name: "Your assistant")
        case .assistantDeleted: return Self.deletedText
        }
    }
}

extension ConnectionError {
    /// The terminal errors: reconnecting won't help, the app offers to pair again.
    public var needsPairing: Bool {
        self == .deviceRemoved || self == .unauthorized || self == .serverIdentityChanged || self == .certificateMismatch || self == .serverMoved
            || self == .assistantDeleted
    }

    /// What each app shows once its assistant went with the account.
    public static let deletedText = "This assistant was deleted with its KrewBot account."

    /// Trying again by itself won't help: pair again, or (`tooManyDevices`, a wake refused for the monthly limit)
    /// wait for the person.
    public var stopsRetrying: Bool {
        if case .tooManyDevices = self { return true }
        return needsPairing || isMonthlyLimit
    }

    /// The gateway refused the wake: the assistant's monthly hours are used up.
    public var isMonthlyLimit: Bool {
        if case .relayUnreachable(let why) = self { return why.hasPrefix(RelayError.monthlyLimitPrefix) }
        return false
    }

    /// The gateway refused the wake: the hosted assistant keeps failing to start. Retried; pairing again can't help.
    public var isNotStarting: Bool {
        if case .relayUnreachable(let why) = self { return why == RelayError.refused("not_starting").errorDescription }
        return false
    }

    /// The relay's plain asleep, with no reason: after not_starting, a retry boot under way (Session keeps it not starting).
    var isPlainAsleep: Bool {
        if case .relayUnreachable(let why) = self { return why == RelayError.refused("asleep").errorDescription }
        return false
    }

    /// The network, a drop or a timeout: no word from the relay or the gateway on the assistant itself.
    var isNetworkLevel: Bool {
        if self == .noTurn || self == .relayUnreachable(RelayError.refused("timeout").errorDescription ?? "") { return true }
        return assistantWakingFixes && !isPlainAsleep
    }

    /// The gateway refused the wake: the owner's subscription ended, so the assistant is paused. Retried.
    public var isSubscriptionEnded: Bool {
        if case .relayUnreachable(let why) = self { return why == RelayError.refused("subscription_ended").errorDescription }
        return false
    }

    /// The assistant coming up (the relay watch's `awake`) fixes it: it was asleep, unreachable, or the connection
    /// dropped. Not a no-TURN network, a rate limit, a busy assistant or a refusal.
    public var assistantWakingFixes: Bool {
        switch self {
        case .unreachable, .closed: true
        case .relayUnreachable(let why):
            [RelayError.refused("asleep"), .timedOut, .closed("")].contains { $0.errorDescription == why }
        default: false
        }
    }

    /// What the apps show, worded for where the assistant runs (UX 6): "your Mac" only when a Mac runs it,
    /// and the way back named for that place.
    public func message(place: AssistantPlace, name: String) -> String {
        switch self {
        // A dropped connection that stays down (shown only after a while) reads the same as one that can't be made.
        case .unreachable, .closed:
            return switch place {
            case .thisMac: "KrewBot on this Mac isn't answering. It restarts by itself; if it doesn't, quit and reopen KrewBot."
            case .mac: "Can't reach \(name). The Mac running it may be asleep or offline."
            case .server: "Can't reach \(name). Its server may be off, or this device isn't on its network."
            case .hosted, .relayOnly, .unknown: "Can't reach \(name) right now."
            }
        case .deviceRemoved: return "This device was removed from \(name). \(place.pairAgain)"
        case .unauthorized: return "This device isn't paired with \(name) anymore. \(place.pairAgain)"
        case .serverMoved: return "\(name.prefix(1).uppercased() + name.dropFirst()) moved. Pair this device again."
        case .assistantDeleted: return Self.deletedText
        // What to do next, from where it runs.
        case .serverIdentityChanged:
            return "Another assistant answered at \(name)'s address. If you moved KrewBot or set it up again: \(place.pairAgain)"
        case .certificateMismatch:
            return "Couldn't confirm it's really \(name), so this device didn't connect. If you set KrewBot up again: \(place.pairAgain)"
        default: return errorDescription ?? ""
        }
    }
}

/// Where the assistant runs, as far as this device knows: errors are worded by it (never "your Mac" for a
/// hosted assistant).
public enum AssistantPlace: Sendable, Equatable {
    /// The Mac this app runs on (Host mode).
    case thisMac
    /// Another Mac.
    case mac
    /// A server with no Mac (a container, a VPS) that this device reaches directly.
    case server
    /// Hosted for the person (server.info `hosted`): devices sign in with Apple, or another of the owner's devices shows a code.
    case hosted
    /// Reached only through the relay: a hosted assistant, or one paired away from home.
    case relayOnly
    /// Not known yet (no server info).
    case unknown

    /// How to pair this device again from there.
    public var pairAgain: String {
        switch self {
        case .thisMac, .mac: "Pair it again from your Mac (Devices → Add device)."
        case .server: "Pair it again: run krewbot pair on the server, or use Devices → Add device on a Mac."
        case .hosted: AttestError.hostedAddDevice
        case .relayOnly, .unknown: "Pair it again with a new code, or sign in with Apple to add it from your KrewBot account."
        }
    }
}

public enum CloseCode {
    public static let deviceRemoved = 4001
    public static let unauthorized = 4003
    public static let serverStopping = 4010
}

/// Where and how to reach a server.
public struct Endpoint: Sendable, Hashable {
    /// ws://127.0.0.1:47110, wss://192.168.1.20:47111 or wss://krewbot1.tailxxxx.ts.net
    public var url: URL
    public var token: String
    /// Pinned certificate fingerprint for self-signed (LAN) endpoints. nil = system trust (ts.net, loopback).
    public var pinnedFingerprint: String?

    public init(url: URL, token: String, pinnedFingerprint: String?) {
        self.url = url
        self.token = token
        self.pinnedFingerprint = pinnedFingerprint
    }

    /// The http(s) base for plain requests (pairing, attachments).
    public var httpBase: URL {
        var c = URLComponents(url: url, resolvingAgainstBaseURL: false)!
        c.scheme = (c.scheme == "wss" || c.scheme == "https") ? "https" : "http"
        c.path = ""
        return c.url!
    }

    /// The server on this device itself (loopback).
    var isThisDevice: Bool { ["localhost", "127.0.0.1", "::1", "[::1]"].contains(url.host ?? "") }

    var socketURL: URL { httpBase.appendingPathComponent("ws").replacingScheme() }
}

extension URL {
    func replacingScheme() -> URL {
        var c = URLComponents(url: self, resolvingAgainstBaseURL: false)!
        c.scheme = c.scheme == "https" ? "wss" : "ws"
        return c.url!
    }
}

/// URLSession delegate that pins a certificate fingerprint when one is given.
final class PinningDelegate: NSObject, URLSessionDelegate, URLSessionTaskDelegate, @unchecked Sendable {
    let fingerprint: String?
    private(set) var mismatch = false

    init(fingerprint: String?) { self.fingerprint = fingerprint }

    func urlSession(_ session: URLSession, didReceive challenge: URLAuthenticationChallenge) async
        -> (URLSession.AuthChallengeDisposition, URLCredential?)
    {
        guard challenge.protectionSpace.authenticationMethod == NSURLAuthenticationMethodServerTrust,
              let trust = challenge.protectionSpace.serverTrust, let pinned = fingerprint
        else { return (.performDefaultHandling, nil) }
        guard let chain = SecTrustCopyCertificateChain(trust) as? [SecCertificate], let leaf = chain.first else {
            mismatch = true
            return (.cancelAuthenticationChallenge, nil)
        }
        let der = SecCertificateCopyData(leaf) as Data
        let hex = SHA256.hash(data: der).map { String(format: "%02x", $0) }.joined()
        if hex == pinned.lowercased() { return (.useCredential, URLCredential(trust: trust)) }
        mismatch = true
        return (.cancelAuthenticationChallenge, nil)
    }
}

public final class Connection: NSObject, @unchecked Sendable, URLSessionWebSocketDelegate {
    /// The direct route's endpoint; nil through the relay, which carries no plain HTTP (files go on file
    /// channels there, `relayUpload` and `relayDownload`).
    public let endpoint: Endpoint?
    public let events: AsyncStream<EventEnvelope>
    private let eventSink: AsyncStream<EventEnvelope>.Continuation
    private var session: URLSession?
    private var task: URLSessionWebSocketTask?
    private let pinning: PinningDelegate?
    /// The relay route's channel (nil for a WebSocket).
    private let relay: RelayChannel?
    /// The pass the assistant sent on this relay connection (renewed every time), to keep for the next one.
    public var relayPass: String? { relay?.pass }
    /// A hosted assistant's monthly hours, from 80%, as the relay said them when this connect woke it.
    public var hostedBudget: HostedBudget? { relay?.budget }
    /// The cloud browser's video on this connection, when a hosted assistant offered its track (design §14).
    public var browserVideo: BrowserVideo? { relay?.video }
    /// The largest frame either way (the relay's channel has a limit; the WebSocket's is maximumMessageSize).
    private let maxFrameBytes: Int?
    private let lock = NSLock()
    private var nextId = 1
    private var pending: [Int: CheckedContinuation<Data, Error>] = [:]
    private var openContinuation: CheckedContinuation<Void, Error>?
    private var finished = false
    private var _closeReason: ConnectionError?
    /// Why it ended (nil while open): `.sleeping` when the assistant said it's going to sleep.
    public var closeReason: ConnectionError? { lock.withLock { _closeReason } }
    /// Called once when the connection ends, with the reason.
    public var onClose: (@Sendable (ConnectionError) -> Void)?

    public init(endpoint: Endpoint) {
        self.endpoint = endpoint
        self.pinning = PinningDelegate(fingerprint: endpoint.pinnedFingerprint)
        self.relay = nil
        self.maxFrameBytes = nil
        var sink: AsyncStream<EventEnvelope>.Continuation!
        self.events = AsyncStream { sink = $0 }
        self.eventSink = sink
        super.init()
        let config = endpoint.configure(.default)
        config.timeoutIntervalForRequest = 15
        config.waitsForConnectivity = false
        session = URLSession(configuration: config, delegate: self, delegateQueue: nil)
    }

    /// A connection through the relay: its channel is already open (RelayClient made it).
    init(relay channel: RelayChannel) {
        endpoint = nil
        pinning = nil
        relay = channel
        maxFrameBytes = Framing.maxJoinedBytes // bigger than one WebRTC message: it goes in pieces
        var sink: AsyncStream<EventEnvelope>.Continuation!
        self.events = AsyncStream { sink = $0 }
        self.eventSink = sink
        super.init()
        channel.onEnded = { [weak self] in self?.finish(.closed) }
        channel.onMessage = { [weak self] data in self?.handle(data) }
    }

    deinit { relay?.close() }

    static let timedOut = "Timed out"

    /// Whether this connection goes through the relay.
    public var isRelayed: Bool { relay != nil }

    /// An upload through the relay, which has no HTTP: on a file channel of its own (ChannelFiles).
    func relayUpload(_ data: Data, name: String, mime: String, progress: TransferProgress? = nil) async throws -> Attachment {
        guard let relay else { throw ConnectionError.closed }
        return try await relay.withFileChannel { dc in
            try await ChannelFiles.upload(data, name: name, mime: mime, over: dc, heard: { relay.heard() }, progress: progress)
        }
    }

    /// A download through the relay: `op` "attachment" or "library", as `GET /attachments/<id>` or `/library/<id>`.
    func relayDownload(_ op: String, id: String, notFound: String) async throws -> Data {
        guard let relay else { throw ConnectionError.closed }
        return try await relay.withFileChannel { dc in
            try await ChannelFiles.download(op, id: id, notFound: notFound, over: dc, heard: { relay.heard() }).data
        }
    }

    /// The same, written to `destination` as it comes (a System file of any size).
    func relayDownload(_ op: String, id: String, notFound: String, to destination: URL, progress: TransferProgress?) async throws {
        guard let relay else { throw ConnectionError.closed }
        try await relay.withFileChannel { dc in
            try await ChannelFiles.download(op, id: id, notFound: notFound, to: destination, over: dc, heard: { relay.heard() }, progress: progress)
        }
    }

    /// Whether it has ended.
    public var isClosed: Bool { lock.withLock { finished } }

    /// Connects the WebSocket (the relay's channel is open already). Throws a specific ConnectionError when the
    /// server refuses this device; gives up after `timeout` (short when the relay is there to fall back on), and
    /// at once when its task is cancelled (another route was faster).
    public func open(timeout: TimeInterval = 10) async throws {
        guard let endpoint, let session else { return }
        var request = URLRequest(url: endpoint.socketURL)
        request.setValue("Bearer \(endpoint.token)", forHTTPHeaderField: "Authorization")
        request.timeoutInterval = timeout
        let task = session.webSocketTask(with: request)
        task.maximumMessageSize = 32 * 1024 * 1024
        self.task = task
        do {
            try Task.checkCancellation()
            try await withTaskCancellationHandler {
                try await withCheckedThrowingContinuation { (c: CheckedContinuation<Void, Error>) in
                    let ended = lock.withLock {
                        if !finished { openContinuation = c }
                        return finished
                    }
                    if ended { return c.resume(throwing: ConnectionError.closed) }
                    task.resume()
                    DispatchQueue.global().asyncAfter(deadline: .now() + timeout) { [weak self] in
                        guard let self, self.lock.withLock({ self.openContinuation != nil }) else { return }
                        task.cancel(with: .goingAway, reason: nil)
                        self.finish(.unreachable(Self.timedOut))
                    }
                }
            } onCancel: {
                close()
            }
        } catch {
            if Task.isCancelled { close(); throw CancellationError() }
            throw await diagnose(error)
        }
        receive()
    }

    public func close() {
        task?.cancel(with: .normalClosure, reason: nil)
        finish(.closed)
    }

    /// Send a request and decode its result. `sent` runs once it's on its way (or failed before), for callers that
    /// send the next one without waiting for this one's reply, in order (BrowserInputQueue).
    public func call<R: Decodable>(_ method: String, _ params: some Encodable = EmptyParams(), as: R.Type = R.self,
                                   sent: (@Sendable () -> Void)? = nil) async throws -> R {
        var sent = sent
        defer { sent?() }
        guard task != nil || relay != nil else { throw ConnectionError.closed }
        let id: Int = lock.withLock { defer { nextId += 1 }; return nextId }
        let frame = try JSONEncoder().encode(RequestFrame(id: id, method: method, params: params))
        if let maxFrameBytes, frame.count > maxFrameBytes {
            throw ConnectionError.rpc(code: -32600, message: "That's too large to send from here.")
        }
        let text = String(decoding: frame, as: UTF8.self)
        let onTheWay = sent
        sent = nil
        let data: Data = try await withCheckedThrowingContinuation { c in
            defer { onTheWay?() }
            let open: Bool = lock.withLock {
                if finished { return false }
                pending[id] = c
                return true
            }
            guard open else { return c.resume(throwing: ConnectionError.closed) }
            transmit(text) { [weak self] error in self?.fail(id: id, error: error) }
        }
        return try JSONDecoder().decode(R.self, from: data)
    }

    private func transmit(_ text: String, failed: @escaping @Sendable (ConnectionError) -> Void) {
        if let relay {
            do { try relay.send(text) } catch { failed(.closed) }
        } else if let task {
            task.send(.string(text)) { error in
                if let error { failed(.unreachable(error.localizedDescription)) }
            }
        } else {
            failed(.closed)
        }
    }

    // MARK: - receiving

    private func receive() {
        task?.receive { [weak self] result in
            guard let self else { return }
            switch result {
            case .success(let message):
                switch message {
                case .string(let s): self.handle(Data(s.utf8))
                case .data(let d): self.handle(d)
                @unknown default: break
                }
                self.receive()
            case .failure(let error):
                self.finish(.unreachable(error.localizedDescription))
            }
        }
    }

    private func handle(_ data: Data) {
        if let maxFrameBytes, data.count > maxFrameBytes { return }
        guard let frame = try? JSONDecoder().decode(IncomingFrame.self, from: data) else { return }
        // Outside the JSON-RPC: a hosted assistant about to be suspended says so, then closes.
        if frame.t == "sleeping" {
            finish(.sleeping)
            task?.cancel(with: .normalClosure, reason: nil)
            return
        }
        if frame.method == "event", let params = frame.params {
            if let env = try? JSONDecoder().decode(EventEnvelope.self, from: params.data) { eventSink.yield(env) }
            return
        }
        guard let id = frame.id else { return }
        let c = lock.withLock { pending.removeValue(forKey: id) }
        if let error = frame.error {
            c?.resume(throwing: ConnectionError.rpc(code: error.code, message: error.message))
        } else {
            c?.resume(returning: frame.result?.data ?? Data("null".utf8))
        }
    }

    private func fail(id: Int, error: Error) {
        lock.withLock { pending.removeValue(forKey: id) }?.resume(throwing: error)
    }

    private func finish(_ reason: ConnectionError) {
        let (waiters, opener, first): ([CheckedContinuation<Data, Error>], CheckedContinuation<Void, Error>?, Bool) = lock.withLock {
            let w = Array(pending.values)
            pending.removeAll()
            let o = openContinuation
            openContinuation = nil
            let first = !finished
            finished = true
            if first { _closeReason = reason }
            return (w, o, first)
        }
        for w in waiters { w.resume(throwing: reason) }
        opener?.resume(throwing: reason)
        if first {
            relay?.close()
            // A URLSession keeps its delegate (this connection) until it's told it's done with.
            session?.finishTasksAndInvalidate()
            eventSink.finish()
            onClose?(reason)
        }
    }

    // MARK: - URLSessionWebSocketDelegate

    public func urlSession(_ session: URLSession, webSocketTask: URLSessionWebSocketTask, didOpenWithProtocol protocol: String?) {
        let opener = lock.withLock { () -> CheckedContinuation<Void, Error>? in
            defer { openContinuation = nil }
            return openContinuation
        }
        opener?.resume()
    }

    public func urlSession(_ session: URLSession, webSocketTask: URLSessionWebSocketTask,
                           didCloseWith closeCode: URLSessionWebSocketTask.CloseCode, reason: Data?) {
        switch closeCode.rawValue {
        case CloseCode.deviceRemoved: finish(.deviceRemoved)
        case CloseCode.unauthorized: finish(.unauthorized)
        case CloseCode.serverStopping: finish(.serverStopping)
        default: finish(.closed)
        }
    }

    public func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
        finish(.unreachable(error?.localizedDescription ?? "Connection ended"))
    }

    public func urlSession(_ session: URLSession, didReceive challenge: URLAuthenticationChallenge) async
        -> (URLSession.AuthChallengeDisposition, URLCredential?)
    {
        await pinning?.urlSession(session, didReceive: challenge) ?? (.performDefaultHandling, nil)
    }

    /// Turn a failed handshake into a specific error by asking the server why (plain GET /ws).
    private func diagnose(_ error: Error) async -> ConnectionError {
        guard let endpoint else { return .unreachable(error.localizedDescription) }
        if pinning?.mismatch == true { return .certificateMismatch }
        if let e = error as? ConnectionError {
            switch e {
            case .deviceRemoved, .unauthorized, .serverStopping, .certificateMismatch: return e
            // Nothing answered in time: asking why would only wait again (and hold up the fallback to the relay).
            case .unreachable(Self.timedOut): return e
            default: break
            }
        }
        var request = URLRequest(url: endpoint.httpBase.appendingPathComponent("ws"))
        request.setValue("Bearer \(endpoint.token)", forHTTPHeaderField: "Authorization")
        request.timeoutInterval = 8
        let probe = URLSession(configuration: endpoint.configure(.ephemeral), delegate: PinningDelegate(fingerprint: endpoint.pinnedFingerprint), delegateQueue: nil)
        defer { probe.finishTasksAndInvalidate() }
        guard let (data, response) = try? await probe.data(for: request), let http = response as? HTTPURLResponse else {
            return .unreachable(error.localizedDescription)
        }
        if http.statusCode == 401 {
            let body = try? JSONDecoder().decode([String: String].self, from: data)
            return body?["error"] == "device_removed" ? .deviceRemoved : .unauthorized
        }
        return .unreachable(error.localizedDescription)
    }
}

// MARK: - frames

public struct EmptyParams: Codable, Sendable { public init() {} }

struct RequestFrame<P: Encodable>: Encodable {
    let jsonrpc = "2.0"
    let id: Int
    let method: String
    let params: P
}

struct IncomingFrame: Decodable {
    struct RpcErr: Decodable { let code: Int; let message: String }
    /// The server's own messages outside the JSON-RPC (`{t:"sleeping"}`).
    let t: String?
    let id: Int?
    let method: String?
    let params: RawJSON?
    let result: RawJSON?
    let error: RpcErr?
}

/// Keeps a JSON value as raw bytes so it can be decoded later into the right type.
struct RawJSON: Decodable {
    let data: Data
    init(from decoder: Decoder) throws {
        let value = try decoder.singleValueContainer().decode(JSONValue.self)
        data = try JSONEncoder().encode(value)
    }
}

