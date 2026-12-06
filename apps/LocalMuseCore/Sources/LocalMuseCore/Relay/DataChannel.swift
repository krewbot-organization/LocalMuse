// A thin wrapper over libdatachannel's C API (rtc.h): a WebRTC peer connection and its data channels, as the
// server uses through node-datachannel. Callbacks arrive on libdatachannel's threads; they find their Swift
// object by id in a registry (never a raw pointer), so a callback racing a close finds nothing and does nothing.
import Foundation
import LibDataChannel

public enum DataChannelError: Error, Equatable {
    case failed(String, Int32)
}

/// The peer connection's state (rtcState).
public enum PeerState: Sendable, Equatable {
    case new, connecting, connected, disconnected, failed, closed

    init(_ s: rtcState) {
        switch s {
        case RTC_NEW: self = .new
        case RTC_CONNECTING: self = .connecting
        case RTC_CONNECTED: self = .connected
        case RTC_DISCONNECTED: self = .disconnected
        case RTC_FAILED: self = .failed
        default: self = .closed
        }
    }
}

private final class Registry<T: AnyObject>: @unchecked Sendable {
    private let lock = NSLock()
    private var items: [Int32: T] = [:]
    func put(_ id: Int32, _ item: T) { lock.withLock { items[id] = item } }
    func get(_ id: Int32) -> T? { lock.withLock { items[id] } }
    func remove(_ id: Int32) { _ = lock.withLock { items.removeValue(forKey: id) } }
}

private let peers = Registry<PeerConnection>()
private let channels = Registry<DataChannel>()

@discardableResult
private func check(_ r: Int32, _ what: String) throws -> Int32 {
    if r < 0 { throw DataChannelError.failed(what, r) }
    return r
}

public final class PeerConnection: @unchecked Sendable {
    public let id: Int32
    private let lock = NSLock()
    private var _onLocalDescription: ((_ sdp: String, _ type: String) -> Void)?
    private var _onLocalCandidate: ((_ candidate: String, _ mid: String) -> Void)?
    private var _onStateChange: ((PeerState) -> Void)?
    private var _onDataChannel: ((DataChannel) -> Void)?
    private var _onTrack: ((DataChannel) -> Void)?
    private var closed = false

    public var onLocalDescription: ((_ sdp: String, _ type: String) -> Void)? {
        get { lock.withLock { _onLocalDescription } }
        set { lock.withLock { _onLocalDescription = newValue } }
    }
    public var onLocalCandidate: ((_ candidate: String, _ mid: String) -> Void)? {
        get { lock.withLock { _onLocalCandidate } }
        set { lock.withLock { _onLocalCandidate = newValue } }
    }
    public var onStateChange: ((PeerState) -> Void)? {
        get { lock.withLock { _onStateChange } }
        set { lock.withLock { _onStateChange = newValue } }
    }
    /// A data channel the remote side opened (the assistant offers ours).
    public var onDataChannel: ((DataChannel) -> Void)? {
        get { lock.withLock { _onDataChannel } }
        set { lock.withLock { _onDataChannel = newValue } }
    }

    /// A media track the remote side offered (the cloud browser's video, BrowserVideo); set before the offer.
    public var onTrack: ((DataChannel) -> Void)? {
        get { lock.withLock { _onTrack } }
        set { lock.withLock { _onTrack = newValue } }
    }

    /// `iceServers` in libdatachannel's URL form: "stun:host:port", "turn:user:pass@host:port?transport=udp".
    public init(iceServers: [String], maxMessageSize: Int) throws {
        var cStrings = iceServers.map { strdup($0) }
        defer { cStrings.forEach { free($0) } }
        var config = rtcConfiguration()
        config.iceServersCount = Int32(cStrings.count)
        config.maxMessageSize = Int32(maxMessageSize)
        let pc: Int32 = cStrings.withUnsafeMutableBufferPointer { buf in
            buf.baseAddress!.withMemoryRebound(to: UnsafePointer<CChar>?.self, capacity: max(buf.count, 1)) { p in
                config.iceServers = buf.isEmpty ? nil : UnsafeMutablePointer(mutating: p)
                return rtcCreatePeerConnection(&config)
            }
        }
        id = try check(pc, "create peer connection")
        peers.put(id, self)
        rtcSetLocalDescriptionCallback(id) { pc, sdp, type, _ in
            guard let sdp, let type else { return }
            peers.get(pc)?.onLocalDescription?(String(cString: sdp), String(cString: type))
        }
        rtcSetLocalCandidateCallback(id) { pc, cand, mid, _ in
            guard let cand else { return }
            peers.get(pc)?.onLocalCandidate?(String(cString: cand), mid.map { String(cString: $0) } ?? "0")
        }
        rtcSetStateChangeCallback(id) { pc, state, _ in
            peers.get(pc)?.onStateChange?(PeerState(state))
        }
        rtcSetDataChannelCallback(id) { pc, dc, _ in
            guard let peer = peers.get(pc) else { return }
            peer.onDataChannel?(DataChannel(id: dc))
        }
        rtcSetTrackCallback(id) { pc, tr, _ in
            guard let peer = peers.get(pc) else { return }
            peer.onTrack?(DataChannel(id: tr, track: true))
        }
    }

    deinit { close() }

    public func setRemoteDescription(_ sdp: String, type: String) throws {
        try check(rtcSetRemoteDescription(id, sdp, type), "set remote description")
    }

    public func addRemoteCandidate(_ candidate: String, mid: String) throws {
        try check(rtcAddRemoteCandidate(id, candidate, mid), "add remote candidate")
    }

    /// Closes the connection and its channels; no callback runs after this returns.
    public func close() {
        let first = lock.withLock { () -> Bool in
            defer { closed = true }
            return !closed
        }
        guard first else { return }
        peers.remove(id)
        rtcClosePeerConnection(id)
        rtcDeletePeerConnection(id)
    }
}

/// A data channel, or a media track (the same C calls carry both: messages, open, closed).
public final class DataChannel: @unchecked Sendable {
    public let id: Int32
    private let track: Bool
    private let lock = NSLock()
    private var _onMessage: ((Data) -> Void)?
    private var _onClosed: (() -> Void)?
    private var _onOpen: (() -> Void)?
    private var _onBufferedAmountLow: (() -> Void)?
    private var buffered: [Data] = []
    private var closedEarly = false
    private var openedEarly = false
    private var closed = false

    /// Opens a channel of our own on a connected peer connection (the assistant offered the first one); it's
    /// usable once `onOpen` fires.
    public static func open(on peer: PeerConnection, label: String) throws -> DataChannel {
        DataChannel(id: try check(rtcCreateDataChannel(peer.id, label), "create data channel"))
    }

    /// Called once the channel is open (at once if it opened before this was set).
    public var onOpen: (() -> Void)? {
        get { lock.withLock { _onOpen } }
        set {
            let fire = lock.withLock { () -> Bool in
                _onOpen = newValue
                return openedEarly && newValue != nil
            }
            if fire { newValue?() }
        }
    }

    /// Called when what's waiting to be sent drops to the threshold (`setBufferedAmountLowThreshold`).
    public var onBufferedAmountLow: (() -> Void)? {
        get { lock.withLock { _onBufferedAmountLow } }
        set { lock.withLock { _onBufferedAmountLow = newValue } }
    }

    public var isOpen: Bool { rtcIsOpen(id) }

    /// Bytes given to `send` that haven't gone out yet.
    public var bufferedAmount: Int { max(0, Int(rtcGetBufferedAmount(id))) }

    public func setBufferedAmountLowThreshold(_ bytes: Int) {
        rtcSetBufferedAmountLowThreshold(id, Int32(bytes))
    }

    /// Messages that arrive before a handler is set are kept and delivered to the first one set.
    public var onMessage: ((Data) -> Void)? {
        get { lock.withLock { _onMessage } }
        set {
            let early: [Data] = lock.withLock {
                _onMessage = newValue
                defer { buffered.removeAll() }
                return newValue == nil ? [] : buffered
            }
            for m in early { newValue?(m) }
        }
    }

    public var onClosed: (() -> Void)? {
        get { lock.withLock { _onClosed } }
        set {
            let fire = lock.withLock { () -> Bool in
                _onClosed = newValue
                return closedEarly && newValue != nil
            }
            if fire { newValue?() }
        }
    }

    init(id: Int32, track: Bool = false) {
        self.id = id
        self.track = track
        channels.put(id, self)
        rtcSetMessageCallback(id) { dc, message, size, _ in
            guard let channel = channels.get(dc), let message else { return }
            // size < 0: a string message, NUL-terminated.
            let data = size < 0 ? Data(String(cString: message).utf8) : Data(bytes: message, count: Int(size))
            channel.deliver(data)
        }
        rtcSetClosedCallback(id) { dc, _ in
            channels.get(dc)?.didClose()
        }
        rtcSetOpenCallback(id) { dc, _ in
            channels.get(dc)?.didOpen()
        }
        rtcSetBufferedAmountLowCallback(id) { dc, _ in
            channels.get(dc)?.onBufferedAmountLow?()
        }
        if rtcIsOpen(id) { didOpen() }
    }

    private func didOpen() {
        let handler: (() -> Void)? = lock.withLock {
            if _onOpen == nil { openedEarly = true }
            return _onOpen
        }
        handler?()
    }

    private func deliver(_ data: Data) {
        let handler: ((Data) -> Void)? = lock.withLock {
            if let h = _onMessage { return h }
            buffered.append(data)
            return nil
        }
        handler?(data)
    }

    private func didClose() {
        let handler: (() -> Void)? = lock.withLock {
            if _onClosed == nil { closedEarly = true }
            return _onClosed
        }
        handler?()
    }

    /// Sends a text message (the RPC is JSON text).
    public func send(_ text: String) throws {
        try check(rtcSendMessage(id, text, -1), "send")
    }

    /// Sends a binary message (a file's bytes, ChannelFiles); an empty one sends nothing.
    public func send(_ data: Data) throws {
        try data.withUnsafeBytes { (buf: UnsafeRawBufferPointer) in
            guard let p = buf.baseAddress?.assumingMemoryBound(to: CChar.self), !buf.isEmpty else { return }
            try check(rtcSendMessage(id, p, Int32(buf.count)), "send")
        }
    }

    public func close() {
        let first = lock.withLock { () -> Bool in
            defer { closed = true }
            return !closed
        }
        guard first else { return }
        rtcClose(id)
        channels.remove(id)
        if track { rtcDeleteTrack(id) } else { rtcDeleteDataChannel(id) }
    }
}
