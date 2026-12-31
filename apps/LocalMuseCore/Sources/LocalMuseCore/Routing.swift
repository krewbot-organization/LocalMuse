// Which way a Session reaches its server (design §4): straight there (LAN and Tailscale at once) when this device
// has a token, and the relay a moment later if none has answered; the first way in wins.
// A device paired through the relay has no token, so it only ever uses the relay (hosted assistants).
import Foundation

public enum Routing {
    /// How long a direct address gets when the relay can take over.
    public static let directTimeoutBeforeRelay: TimeInterval = 3
    /// How long a direct address gets when it's the only way.
    public static let directTimeout: TimeInterval = 10

    /// How long the direct addresses have to themselves: a device at home rarely opens a relay session it won't use
    /// (the relay takes a limited number of connects a minute from each device).
    public static let relayHeadStart: TimeInterval = 1

    /// Errors that mean this device isn't let in: no other route will help.
    static func isRefusal(_ e: ConnectionError) -> Bool { e == .deviceRemoved || e == .unauthorized }

    /// The first route that connects. `direct` opens one address within the timeout; `relay` connects through the
    /// relay; `close` ends a connection that came too late. This device's own address (the Mac running the server) is
    /// tried by itself first, then the others together, and the relay `headStart` later, or as soon as they've all
    /// failed. The routes that lose are cancelled, not waited for. An address saying this device isn't let in ends it.
    /// A pass that has run out still connects through the relay within its grace, to renew itself there. One
    /// past the grace isn't tried at the relay when there's a direct route (renewed over that route instead,
    /// relay.enroll); without one the relay's `expired` for it means pair again.
    public static func connect<C: Sendable>(endpoints: [Endpoint], relay: RelayCredentials?, now: Double = Date().timeIntervalSince1970,
                                            headStart: TimeInterval = relayHeadStart,
                                            direct: @escaping @Sendable (Endpoint, TimeInterval) async throws -> C,
                                            relay viaRelay: @escaping @Sendable (RelayCredentials) async throws -> C,
                                            close: @escaping @Sendable (C) -> Void) async throws -> C {
        let relay = relay.flatMap { !endpoints.isEmpty && $0.passPastGrace(now: now) ? nil : $0 }
        var lastError: ConnectionError = .unreachable("No addresses")
        let timeout = relay == nil ? directTimeout : directTimeoutBeforeRelay
        for endpoint in endpoints where endpoint.isThisDevice {
            do {
                return try await direct(endpoint, timeout)
            } catch {
                let e = directError(error)
                if isRefusal(e) { throw e }
                lastError = e
            }
        }
        let others = endpoints.filter { !$0.isThisDevice }
        let race = Race<C>(close: close)
        return try await withTaskCancellationHandler {
            defer { race.end() }
            for (i, endpoint) in others.enumerated() {
                race.run(.direct(i)) { try await direct(endpoint, timeout) }
            }
            func startRelay() {
                if let relay { race.run(.relay) { try await viaRelay(relay) } }
            }
            var directLeft = others.count
            var relayLeft = relay != nil
            var relayError: ConnectionError?
            // The last address's error is the one said, as they're listed, whichever fails last.
            var said = -1
            if directLeft == 0 { startRelay() } else if relayLeft { race.wake(after: headStart) }
            while directLeft > 0 || relayLeft, let arrival = await race.next() {
                switch arrival {
                case .headStartOver:
                    startRelay()
                case .came(let connection):
                    return connection
                case .failed(.direct(let i), let error):
                    let e = directError(error)
                    if isRefusal(e) { throw e }
                    if i > said { (said, lastError) = (i, e) }
                    directLeft -= 1
                    if directLeft == 0 { startRelay() }
                case .failed(.relay, let error):
                    relayLeft = false
                    switch error {
                    case RelayError.refused("expired") where relay?.passPastGrace(now: now) == true:
                        relayError = .unauthorized // past its grace: nothing renews it now
                    case let e as RelayError: relayError = connectionError(e)
                    case let e as ConnectionError: relayError = e
                    default: relayError = .unreachable(error.localizedDescription)
                    }
                }
            }
            try Task.checkCancellation()
            throw relayError ?? lastError
        } onCancel: {
            race.end()
        }
    }

    private static func directError(_ error: Error) -> ConnectionError {
        error as? ConnectionError ?? .unreachable(error.localizedDescription)
    }

    /// The routes being tried at once: each runs by itself, and one that connects after the race ended is closed.
    private final class Race<C: Sendable>: @unchecked Sendable {
        enum Route: Hashable { case direct(Int), relay }
        enum Arrival: @unchecked Sendable { case came(C), failed(Route, Error), headStartOver }

        private let lock = NSLock()
        private var tasks: [Route: Task<Void, Never>] = [:]
        private var timer: Task<Void, Never>?
        private var arrived: [Arrival] = []
        private var waiter: CheckedContinuation<Arrival?, Never>?
        private var ended = false
        private let close: @Sendable (C) -> Void

        init(close: @escaping @Sendable (C) -> Void) { self.close = close }

        /// Once for each route, however often it's asked.
        func run(_ route: Route, _ attempt: @escaping @Sendable () async throws -> C) {
            lock.withLock {
                guard !ended, tasks[route] == nil else { return }
                tasks[route] = Task {
                    let arrival: Arrival
                    do { arrival = .came(try await attempt()) } catch { arrival = .failed(route, error) }
                    if !self.deliver(arrival), case .came(let late) = arrival { self.close(late) }
                }
            }
        }

        func wake(after seconds: TimeInterval) {
            lock.withLock {
                guard !ended else { return }
                timer = Task {
                    guard (try? await Task.sleep(nanoseconds: UInt64(seconds * 1_000_000_000))) != nil else { return }
                    _ = self.deliver(.headStartOver)
                }
            }
        }

        /// The next one to connect or fail; nil once the race has ended.
        func next() async -> Arrival? {
            await withCheckedContinuation { c in
                let now: Arrival?? = lock.withLock {
                    if ended { return .some(nil) }
                    if !arrived.isEmpty { return .some(arrived.removeFirst()) }
                    waiter = c
                    return nil
                }
                if let now { c.resume(returning: now) }
            }
        }

        /// false: the race is over.
        private func deliver(_ arrival: Arrival) -> Bool {
            let (taken, c): (Bool, CheckedContinuation<Arrival?, Never>?) = lock.withLock {
                guard !ended else { return (false, nil) }
                defer { waiter = nil }
                if waiter == nil { arrived.append(arrival) }
                return (true, waiter)
            }
            c?.resume(returning: arrival)
            return taken
        }

        /// Cancels what still runs, and closes what connected but wasn't taken.
        func end() {
            let (running, left, c): ([Task<Void, Never>], [Arrival], CheckedContinuation<Arrival?, Never>?) = lock.withLock {
                guard !ended else { return ([], [], nil) }
                ended = true
                defer { tasks = [:]; timer = nil; arrived = []; waiter = nil }
                return (Array(tasks.values) + (timer.map { [$0] } ?? []), arrived, waiter)
            }
            running.forEach { $0.cancel() }
            for case .came(let late) in left { close(late) }
            c?.resume(returning: nil)
        }
    }

    /// The codes that mean this device's pairing won't work as it stands (the relay's
    /// errors): a pass that doesn't check out, a device the assistant doesn't know, a wrong pairing secret; and
    /// a kind of device that's full (`too_many_devices`: until one is removed elsewhere). Everything else (timeout, busy, too_many, rejected, no_hello, asleep, rate_limited, …) is a drop
    /// Session retries with its backoff: a slow wake must never unpair a phone.
    public static let terminalRelayCodes: Set<String> = ["bad_pass", "unknown_device", "bad_secret", "too_many_devices"]

    /// The wait before trying again after `noTurn` (the `attempt`th in a row, from 0): minutes, doubling up to
    /// an hour, each anywhere from half to all of its step (jitter), since a TURN limit lifts only with the next
    /// day or month. A network change tries again at once instead (Session.pathChanged).
    public static func noTurnDelay(attempt: Int, random: Double = Double.random(in: 0..<1)) -> TimeInterval {
        let step = min(120 * pow(2, Double(min(attempt, 10))), 3600)
        return step / 2 + step / 2 * random
    }

    /// The relay's no as the error the apps show: a terminal code means pair again, anything else is retried.
    static func connectionError(_ e: RelayError) -> ConnectionError {
        if case .tooManyDevices(let cap) = e { return .tooManyDevices(cap) }
        if case .refused(let code) = e, terminalRelayCodes.contains(code) { return .unauthorized }
        if e == .noTurn { return .noTurn }
        return .relayUnreachable(e.localizedDescription)
    }
}
