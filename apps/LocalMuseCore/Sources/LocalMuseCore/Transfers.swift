// Files going to and from the assistant, by either route (Attachments.swift over HTTP, Relay/ChannelFiles.swift
// through the relay): at most a few at once through the relay, a busy assistant (429) asked again, its real status
// passed on, and errors said in plain words (B4, UX 1).
import Foundation

/// At most `limit` transfers at once; the rest wait their turn, first come first served. Closing it fails the ones
/// waiting (the session they were for has ended).
final class TransferQueue: @unchecked Sendable {
    let limit: Int
    private let lock = NSLock()
    private var running = 0
    private var waiting: [(id: UUID, c: CheckedContinuation<Void, Error>)] = []
    private var closed = false

    init(limit: Int) { self.limit = limit }

    /// Transfers going now, and waiting (tests).
    var active: Int { lock.withLock { running } }
    var queued: Int { lock.withLock { waiting.count } }

    /// Waits for a turn; each turn taken is given back with `release`.
    func acquire() async throws {
        let id = UUID()
        try await withTaskCancellationHandler {
            try await withCheckedThrowingContinuation { (c: CheckedContinuation<Void, Error>) in
                let result: Result<Void, Error>? = lock.withLock {
                    if closed { return .failure(ConnectionError.closed) }
                    if running < limit {
                        running += 1
                        return .success(())
                    }
                    // Cancelled before it could queue: `onCancel` may already have run and found nothing to resume,
                    // so it mustn't wait for ever. (The flag is set before the handler runs, and both take the lock.)
                    if Task.isCancelled { return .failure(CancellationError()) }
                    waiting.append((id, c))
                    return nil
                }
                if let result { c.resume(with: result) }
            }
        } onCancel: {
            let c: CheckedContinuation<Void, Error>? = lock.withLock {
                guard let i = waiting.firstIndex(where: { $0.id == id }) else { return nil }
                return waiting.remove(at: i).c
            }
            c?.resume(throwing: CancellationError())
        }
    }

    func release() {
        let next: CheckedContinuation<Void, Error>? = lock.withLock {
            if !waiting.isEmpty { return waiting.removeFirst().c } // the turn passes straight on
            running = max(0, running - 1)
            return nil
        }
        next?.resume()
    }

    func close() {
        let all: [CheckedContinuation<Void, Error>] = lock.withLock {
            closed = true
            defer { waiting.removeAll() }
            return waiting.map(\.c)
        }
        for c in all { c.resume(throwing: ConnectionError.closed) }
    }
}

public enum Transfers {
    /// Transfers at once on one relay session (RelayChannel.withFileChannel).
    static let relayLimit = 4
    /// Waits before asking a busy assistant again (429); then its answer stands.
    static let busyRetries: [TimeInterval] = [1, 2, 4]

    /// `body`, asked again after a wait when the assistant says it's busy (429).
    static func retryingBusy<T>(waits: [TimeInterval] = busyRetries, _ body: () async throws -> T) async throws -> T {
        var waits = waits[...]
        while true {
            do {
                return try await body()
            } catch ConnectionError.rpc(429, _) where !waits.isEmpty {
                try await Task.sleep(nanoseconds: UInt64(waits.removeFirst() * 1_000_000_000))
            }
        }
    }

    /// What a failed transfer says, with the assistant's status: its own words when they're a sentence (not a code
    /// like `device_removed`, nor "Internal error"), else the status in plain words.
    static func error(status: Int, message: String?, upload: Bool, notFound: String = "That file isn't there any more.") -> ConnectionError {
        if let message, isSentence(message), status != 404 { return .rpc(code: status, message: message) }
        let plain = switch status {
        case 404: notFound
        case 413: "That file is too big to send. Files can be up to 25 MB."
        case 429: "Too many files at once. Try again in a moment."
        case 401, 403: upload ? "Your assistant didn't accept the file." : "Your assistant didn't let this device have that file."
        default: upload ? "Couldn't send the file. Try again." : "Couldn't get the file. Try again."
        }
        return .rpc(code: status, message: plain)
    }

    static func isSentence(_ m: String) -> Bool {
        m.contains(" ") && m.first?.isUppercase == true && m != "Internal error"
    }

    /// A transfer's answer that made no sense.
    static func badAnswer(upload: Bool) -> ConnectionError {
        .rpc(code: 502, message: upload ? "Couldn't send the file. Try again." : "Couldn't get the file. Try again.")
    }
}

/// How far an upload has got, from 0 to 1 (called from any thread).
public typealias TransferProgress = @Sendable (Double) -> Void

/// An HTTP upload's progress, as the bytes go out.
final class UploadProgressDelegate: NSObject, URLSessionTaskDelegate, @unchecked Sendable {
    let progress: TransferProgress
    init(_ progress: @escaping TransferProgress) { self.progress = progress }

    func urlSession(_ session: URLSession, task: URLSessionTask, didSendBodyData bytesSent: Int64, totalBytesSent: Int64,
                    totalBytesExpectedToSend: Int64) {
        guard totalBytesExpectedToSend > 0 else { return }
        progress(min(1, Double(totalBytesSent) / Double(totalBytesExpectedToSend)))
    }
}
