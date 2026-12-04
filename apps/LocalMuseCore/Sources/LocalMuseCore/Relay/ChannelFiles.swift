// Files through the relay (design §3, "Files through the relay"; the assistant's side is
// server/src/relay/files.ts). The relay route has no HTTP, so each upload or download gets a data channel of
// its own ("file") on the session's peer connection: a JSON request as text, then the bytes as binary
// messages of at most 64 KiB, the sender waiting while more than highWater is buffered until it drains under
// lowWater. The assistant answers an upload with the HTTP route's {attachment}, a download with
// {size, mime, name} and then the bytes, and either with {error, status} (the HTTP route's body and status).
import Foundation

/// What a transfer needs of a channel: DataChannel, or a stand-in in tests.
protocol FileChannel: AnyObject, Sendable {
    func send(_ text: String) throws
    func send(_ data: Data) throws
    var bufferedAmount: Int { get }
    func setBufferedAmountLowThreshold(_ bytes: Int)
    var onBufferedAmountLow: (() -> Void)? { get set }
    var onMessage: ((Data) -> Void)? { get set }
    var onClosed: (() -> Void)? { get set }
    func close()
}

extension DataChannel: FileChannel {}

enum ChannelFiles {
    static let label = "file"
    /// The most one binary message carries (the server's FILE_CHUNK_BYTES).
    static let chunkBytes = 64 * 1024
    /// The sender waits while more than highWater is buffered, until it's under lowWater (FILE_HIGH_WATER, FILE_LOW_WATER).
    static let highWater = 1024 * 1024
    static let lowWater = 256 * 1024

    /// A download's bytes, with the name and type the assistant has for them.
    struct Download: Equatable {
        var data: Data
        var mime: String
        var name: String
    }

    enum Outcome: Equatable {
        case pending
        case uploaded(Attachment)
        case downloaded(Download)
        /// The assistant's {error, status}.
        case failed(status: Int, message: String)
    }

    /// The pieces `count` bytes go out in, in order, each at most `size`.
    static func chunks(_ count: Int, size: Int = chunkBytes) -> [Range<Int>] {
        stride(from: 0, to: count, by: size).map { $0..<min($0 + size, count) }
    }

    /// Puts what the assistant sends back together: its answer, then (for a download) exactly the bytes it
    /// announced. More than that, or an answer that isn't one, throws.
    struct Receiver {
        private struct Head: Decodable {
            var ok: Bool?
            var attachment: Attachment?
            var size: Int?
            var mime: String?
            var name: String?
            var error: String?
            var status: Int?
        }

        private var head: Head?
        private var data = Data()
        /// A download written as it comes (a file of any size, D232) instead of kept: the bytes so far, and how far.
        var sink: ((Data) throws -> Void)?
        var progress: TransferProgress?
        private var got = 0

        init(sink: ((Data) throws -> Void)? = nil, progress: TransferProgress? = nil) {
            self.sink = sink
            self.progress = progress
        }

        mutating func push(_ message: Data) throws -> Outcome {
            guard let head else {
                guard let h = try? JSONDecoder().decode(Head.self, from: message) else { throw Transfers.badAnswer(upload: false) }
                self.head = h
                if let error = h.error { return .failed(status: h.status ?? 500, message: error) }
                if let a = h.attachment { return .uploaded(a) }
                guard let size = h.size, size >= 0 else { throw Transfers.badAnswer(upload: false) }
                if sink == nil { data.reserveCapacity(min(size, 32 * 1024 * 1024)) }
                return size == 0 ? .downloaded(Download(data: data, mime: h.mime ?? "application/octet-stream", name: h.name ?? "file")) : .pending
            }
            guard let size = head.size, head.error == nil, head.attachment == nil else { throw Transfers.badAnswer(upload: false) }
            got += message.count
            if got > size { throw Transfers.badAnswer(upload: false) }
            if let sink { try sink(message) } else { data.append(message) }
            progress?(Double(got) / Double(max(size, 1)))
            if got < size { return .pending }
            return .downloaded(Download(data: data, mime: head.mime ?? "application/octet-stream", name: head.name ?? "file"))
        }
    }

    /// Backpressure for one sender: `room` returns once at most `high` bytes are buffered, waiting for
    /// `drained` (the channel's buffered-amount-low event) when there are more; `close` ends any wait.
    final class SendWindow: @unchecked Sendable {
        let high: Int
        private let lock = NSLock()
        private var waiter: CheckedContinuation<Void, Never>?
        private var closed = false

        init(high: Int = ChannelFiles.highWater) { self.high = high }

        func room(_ buffered: @escaping () -> Int) async throws {
            while true {
                if lock.withLock({ closed }) { throw ConnectionError.closed }
                if buffered() <= high { return }
                await withCheckedContinuation { (c: CheckedContinuation<Void, Never>) in
                    // Drained (or closed) between the check and now: go round again at once.
                    let now = lock.withLock { () -> Bool in
                        if closed || buffered() <= high { return true }
                        waiter = c
                        return false
                    }
                    if now { c.resume() }
                }
            }
        }

        func drained() {
            lock.withLock { () -> CheckedContinuation<Void, Never>? in
                defer { waiter = nil }
                return waiter
            }?.resume()
        }

        func close() {
            lock.withLock { () -> CheckedContinuation<Void, Never>? in
                closed = true
                defer { waiter = nil }
                return waiter
            }?.resume()
        }
    }

    /// One transfer, start to end: the outcome once the answer (and its bytes) are in.
    final class Exchange: @unchecked Sendable {
        private let lock = NSLock()
        private var receiver: Receiver

        init(receiver: Receiver = Receiver()) { self.receiver = receiver }
        private var result: Result<Outcome, Error>?
        private var waiter: CheckedContinuation<Outcome, Error>?

        var isDone: Bool { lock.withLock { result != nil } }

        func push(_ message: Data) {
            let r: Result<Outcome, Error>? = lock.withLock {
                guard result == nil else { return nil }
                switch Result(catching: { try receiver.push(message) }) {
                case .success(.pending): return nil
                case let r: return r
                }
            }
            if let r { finish(r) }
        }

        func finish(_ r: Result<Outcome, Error>) {
            lock.withLock { () -> CheckedContinuation<Outcome, Error>? in
                guard result == nil else { return nil }
                result = r
                defer { waiter = nil }
                return waiter
            }?.resume(with: r)
        }

        func outcome() async throws -> Outcome {
            try await withCheckedThrowingContinuation { (c: CheckedContinuation<Outcome, Error>) in
                let r = lock.withLock { () -> Result<Outcome, Error>? in
                    if let result { return result }
                    waiter = c
                    return nil
                }
                if let r { c.resume(with: r) }
            }
        }
    }

    /// Runs one transfer on a fresh channel: the request, the body's bytes if any (backpressured), and the
    /// answer. `heard` is told whenever something comes (the relay channel's silence check), `progress` as the
    /// body's bytes go out. Closes the channel.
    static func run(_ channel: FileChannel, request: [String: JSONValue], body: Data? = nil, heard: @escaping @Sendable () -> Void = {},
                    progress: TransferProgress? = nil, receiver: Receiver = Receiver()) async throws -> Outcome {
        let exchange = Exchange(receiver: receiver)
        let window = SendWindow()
        defer {
            window.close()
            channel.close()
        }
        channel.setBufferedAmountLowThreshold(lowWater)
        channel.onBufferedAmountLow = { window.drained() }
        channel.onClosed = {
            window.close()
            exchange.finish(.failure(ConnectionError.closed))
        }
        channel.onMessage = { data in
            heard()
            exchange.push(data)
        }
        try channel.send(String(decoding: try JSONEncoder().encode(request), as: UTF8.self))
        if let body {
            for range in chunks(body.count) {
                try await window.room { [channel] in channel.bufferedAmount }
                if exchange.isDone { break } // answered early (an error): nothing more to send
                try channel.send(body.subdata(in: range))
                progress?(Double(range.upperBound) / Double(max(body.count, 1)))
            }
        }
        return try await exchange.outcome()
    }

    static func upload(_ data: Data, name: String, mime: String, over channel: FileChannel, heard: @escaping @Sendable () -> Void = {},
                       progress: TransferProgress? = nil) async throws -> Attachment {
        guard data.count <= AttachmentUploader.maxBytes else { throw Transfers.error(status: 413, message: nil, upload: true) }
        let request: [String: JSONValue] = ["op": .string("upload"), "name": .string(name), "mime": .string(mime), "size": .number(Double(data.count))]
        switch try await run(channel, request: request, body: data, heard: heard, progress: progress) {
        case .uploaded(let a): return a
        case .failed(let status, let message): throw Transfers.error(status: status, message: message, upload: true)
        default: throw Transfers.badAnswer(upload: true)
        }
    }

    /// `op`: "attachment" (`GET /attachments/<id>`) or "library" (`GET /library/<id>`). A refusal carries the
    /// assistant's status (404 says `notFound`, 429 is asked again); a channel that drops throws as a dropped HTTP
    /// request does.
    static func download(_ op: String, id: String, notFound: String, over channel: FileChannel, heard: @escaping @Sendable () -> Void = {})
        async throws -> Download {
        switch try await run(channel, request: ["op": .string(op), "id": .string(id)], heard: heard) {
        case .downloaded(let d): return d
        case .failed(let status, let message):
            throw Transfers.error(status: status, message: status == 404 ? nil : message, upload: false, notFound: notFound)
        default: throw Transfers.badAnswer(upload: false)
        }
    }

    /// A download written to `destination` as it comes (D232: System files of any size): created afresh, removed again
    /// when the transfer fails.
    static func download(_ op: String, id: String, notFound: String, to destination: URL, over channel: FileChannel,
                         heard: @escaping @Sendable () -> Void = {}, progress: TransferProgress? = nil) async throws {
        FileManager.default.createFile(atPath: destination.path, contents: nil)
        let handle = try FileHandle(forWritingTo: destination)
        var done = false
        defer {
            try? handle.close()
            if !done { try? FileManager.default.removeItem(at: destination) }
        }
        let receiver = Receiver(sink: { try handle.write(contentsOf: $0) }, progress: progress)
        switch try await run(channel, request: ["op": .string(op), "id": .string(id)], heard: heard, receiver: receiver) {
        case .downloaded: done = true
        case .failed(let status, let message):
            throw Transfers.error(status: status, message: status == 404 ? nil : message, upload: false, notFound: notFound)
        default: throw Transfers.badAnswer(upload: false)
        }
    }
}
