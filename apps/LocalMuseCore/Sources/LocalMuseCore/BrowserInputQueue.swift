// The user's input on a live browser (design §14, 2026-12-04): taps, keys and scrolls go out at once, in order,
// without waiting for the reply to the one before (on a phone 100 ms+ from its cloud assistant, waiting made each tap
// take seconds). The next goes once the last is on its way; the server lands them in that order. Each reply, or
// error, comes back to its own callback as it arrives. Text typed and scrolls made while the last one was going out
// go together, as one.
import Foundation

@MainActor
public final class BrowserInputQueue {
    /// Sends one input; calls `sent` once it's on its way (or failed before), then returns its reply.
    public typealias Send = @MainActor (BrowserInput, _ sent: @escaping @Sendable () -> Void) async throws -> BrowserInputResult
    public typealias Replied = @MainActor (Result<BrowserInputResult, Error>) -> Void

    private let send: Send
    private var waiting: [(input: BrowserInput, replied: Replied)] = []
    private var running = false

    public init(send: @escaping Send) {
        self.send = send
    }

    public func enqueue(_ input: BrowserInput, replied: @escaping Replied) {
        waiting.append((input, replied))
        guard !running else { return }
        running = true
        Task {
            while !waiting.isEmpty {
                var (next, replied) = waiting.removeFirst()
                while next.kind == .text, let more = waiting.first?.input, more.kind == .text, (next.text ?? "").count + (more.text ?? "").count <= 5000 {
                    next.text = (next.text ?? "") + (waiting.removeFirst().input.text ?? "")
                }
                // A trackpad sends many small scrolls: one call for those that piled up.
                while next.kind == .scroll, let more = waiting.first?.input, more.kind == .scroll {
                    next.deltaY = (next.deltaY ?? 0) + (waiting.removeFirst().input.deltaY ?? 0)
                }
                let input = next
                await withCheckedContinuation { (c: CheckedContinuation<Void, Never>) in
                    let once = Once { c.resume() }
                    Task {
                        do { replied(.success(try await send(input, once.fire))) } catch {
                            once.fire()
                            replied(.failure(error))
                        }
                    }
                }
            }
            running = false
        }
    }
}

/// Runs its action the first time it's fired, never again.
final class Once: @unchecked Sendable {
    private let lock = NSLock()
    private var action: (() -> Void)?
    init(_ action: @escaping () -> Void) { self.action = action }
    func fire() {
        let a: (() -> Void)? = lock.withLock {
            defer { action = nil }
            return action
        }
        a?()
    }
}
