import Foundation

/// An answer from the system that's slow to get and rarely changes, kept instead of asked again on every use. The
/// Mac's tool list is read on the main thread for every Mac call: asking DeviceCheck there is a synchronous call to
/// another process, and whether Messages is readable is a file opened and read. `keep` is how long an answer holds
/// (nil: for as long as the app runs); `set` stores one just asked elsewhere.
public final class KeptAnswer<Value: Sendable>: @unchecked Sendable {
    private let lock = NSLock()
    private let keep: TimeInterval?
    private let now: () -> Date
    private let ask: () -> Value
    private var kept: (value: Value, at: Date)?

    public init(keep: TimeInterval? = nil, now: @escaping () -> Date = Date.init, _ ask: @escaping () -> Value) {
        self.keep = keep
        self.now = now
        self.ask = ask
    }

    public var value: Value {
        lock.lock()
        defer { lock.unlock() }
        let t = now()
        if let k = kept, keep.map({ t.timeIntervalSince(k.at) < $0 }) ?? true { return k.value }
        let v = ask()
        kept = (v, t)
        return v
    }

    public func set(_ value: Value) {
        lock.lock()
        kept = (value, now())
        lock.unlock()
    }
}
