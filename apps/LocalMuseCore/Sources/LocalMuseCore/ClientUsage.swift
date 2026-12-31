// Privacy boundary: only cumulative counters cross the network. The random key is
// independent of all KrewBot identities. It supports retention, not full anonymity.
import Foundation
#if canImport(FoundationNetworking)
import FoundationNetworking
#endif

struct UsageDay: Codable, Equatable {
    var version: String
    var launches = 0, returns = 0, sessions_with_turns = 0
    var turns_sent = 0, turns_completed = 0, turns_failed = 0, turns_cancelled = 0
    var conversations_created = 0, conversations_opened = 0
    var foreground = 0.0, active = 0.0
    // Messages the assistant sent without being asked. Optional: older queues don't have them.
    var unasked_delivered: Int?, unasked_noticed: Int?
    var chats = Set<String>() // salted digests, local only
    var dirty = true

    var foregroundDay: Bool { launches > 0 || returns > 0 || foreground > 0 }

    var counters: [String: Int] {
        // Only when there are any: other clients send what they always did.
        let unasked = ["unasked_delivered": unasked_delivered, "unasked_noticed": unasked_noticed].compactMapValues { $0 }.filter { $0.value > 0 }
        return ["launches": launches, "returns": returns, "foreground_seconds": Int(foreground),
         "active_seconds": Int(active), "sessions_with_turns": sessions_with_turns,
         "turns_sent": turns_sent, "turns_completed": turns_completed,
         "turns_failed": turns_failed, "turns_cancelled": turns_cancelled,
         "conversations_created": conversations_created, "conversations_opened": conversations_opened,
         "distinct_conversations_used": chats.count].merging(unasked) { $1 }
    }
}

struct UsageLedger: Codable {
    var key = UUID().uuidString.lowercased().replacingOccurrences(of: "-", with: "")
    var days: [Int: UsageDay] = [:]
    var nextUpload = 0.0
    var initialSnapshot: Bool? = true
    // Only on this device. A failed attempt in older builds also cleared initialSnapshot.
    var hasDelivered: Bool? = false
    var firstFailures: Int?
    // When this device began sharing (seconds): what the assistant sent earlier is never counted.
    var since: Double?
    // One extra report after this device's first message (set once, cleared by the next upload): someone who writes
    // once and doesn't come back would otherwise count as never having written.
    var hasSent: Bool? = false
    var firstMessageDue: Double?

    /// Minutes later, not at once: when a report arrives shouldn't say when the person wrote.
    mutating func noteSent(at time: Double, delay: Double) {
        if hasSent != true { firstMessageDue = time + delay }
        hasSent = true
    }

    /// A queue from before this was kept: its days say whether it has sent any, if they go back to its start. One older
    /// than the days kept counts as having sent.
    mutating func settleSent(at time: Double) {
        guard hasSent == nil else { return }
        hasSent = time - (since ?? 0) > 6 * 86400 || days.values.contains { $0.turns_sent > 0 }
    }

    func due(at time: Double) -> Bool { min(nextUpload, firstMessageDue ?? .infinity) <= time }

    mutating func restoreSchedule(at time: Double) {
        guard hasDelivered == nil else { return }
        // Older queues did not record acceptance. Preserve clear evidence of a successful
        // upload. Otherwise shorten a possible one-hour wait once on upgrade.
        let delivered = nextUpload > time + 3600 || days.values.contains { !$0.dirty }
        hasDelivered = delivered
        if !delivered, initialSnapshot != true { nextUpload = min(nextUpload, time + 30) }
    }

    mutating func schedule(at time: Double, failed: Bool, rateLimited: Bool = false) {
        initialSnapshot = false
        if !failed {
            hasDelivered = true
            firstFailures = nil
            nextUpload = time + 21600
            return
        }
        let delays = [30.0, 120.0, 300.0]
        let index = firstFailures ?? 0
        guard hasDelivered != true, !rateLimited, delays.indices.contains(index) else {
            nextUpload = time + 3600
            return
        }
        firstFailures = index + 1
        nextUpload = time + delays[index]
    }

    static func day(_ time: Double) -> Int { Int(floor(time / 86400)) }
    mutating func trim(_ time: Double) {
        days = days.filter { (0..<7).contains(Self.day(time) - $0.key) }
    }

    mutating func addTime(from start: Double, to end: Double, lastInput: Double, version: String) {
        // A suspended process or a clock adjustment shouldn't count hours as foreground.
        guard end > start, end - start <= 90 else { return }
        var cursor = start
        while cursor < end {
            let day = Self.day(cursor)
            let until = min(end, Double(day + 1) * 86400)
            var row = days[day] ?? UsageDay(version: version)
            row.foreground = min(86400, row.foreground + until - cursor)
            row.active = min(row.foreground, row.active + max(0, min(until, lastInput + 300) - cursor))
            row.dirty = true
            days[day] = row
            cursor = until
        }
    }

    func request(day: Int, url: URL, hardware: [String: Any]) throws -> URLRequest? {
        guard let row = days[day], row.dirty, row.foregroundDay else { return nil }
        var body = hardware
        body["day"] = String(Date(timeIntervalSince1970: Double(day) * 86400).ISO8601Format().prefix(10))
        body["foreground_day"] = true
        body["app_version"] = row.version
        for (name, value) in row.counters { body[name] = value }
        var req = URLRequest(url: url, timeoutInterval: 15)
        req.httpMethod = "POST"
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        req.setValue("Bearer " + key, forHTTPHeaderField: "Authorization")
        req.httpBody = try JSONSerialization.data(withJSONObject: body)
        return req
    }
}

private final class NoUsageRedirects: NSObject, URLSessionTaskDelegate {
    func urlSession(_ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse,
                    newRequest request: URLRequest, completionHandler: @escaping (URLRequest?) -> Void) {
        completionHandler(nil)
    }
}

@MainActor
public final class ClientUsage {
    enum AuthorizationError: Error { case noConnection, refused, unavailable, unsupported }
    // A seeded UI test must never change the real device's sharing preference or identity.
    nonisolated public static var preferences: UserDefaults {
        #if DEBUG
        let env = ProcessInfo.processInfo.environment
        if env["KREWBOT_UI_TEST_SERVER"] != nil, let id = env["KREWBOT_UI_TEST_USAGE"], UUID(uuidString: id) != nil {
            return UserDefaults(suiteName: "UsageTest." + id)!
        }
        #endif
        return .standard
    }
    public static let shared = ClientUsage(defaults: preferences)
    nonisolated public static let preference = "clientUsageEnabled"
    private let storage = "clientUsageLocalV1"
    private let defaults: UserDefaults
    private var ledger: UsageLedger?
    private var upload: Task<Void, Never>?
    private var network: URLSession?

    // Local only. No raw errors, device identifiers, request data or persistent status log.
    public enum Delivery: Equatable {
        case disabled, noSelection, disconnected, collecting, scheduled(minutes: Int)
        case unverified, authorizing, sending, accepted
        case preparationFailed, authorizationFailed, refused, unavailable, unsupported, transferFailed, rejected
    }
    private var lastAttempt: Delivery?
    public var delivery: Delivery {
        guard enabled else { return .disabled }
        guard selected != nil else { return .noSelection }
        if let lastAttempt { return lastAttempt }
        guard authorize != nil else { return .disconnected }
        guard let ledger else { return .collecting }
        let seconds = min(ledger.nextUpload, ledger.firstMessageDue ?? .infinity) - now
        guard seconds > 0 else { return .collecting }
        return .scheduled(minutes: Int(ceil(seconds / 60)))
    }

    private var resolveEndpoint: @MainActor () -> URL? = { nil }
    private var hardware: () -> [String: Any] = { [:] }
    private var version = "0"
    private var authorize: (@MainActor (String) async throws -> String)?
    private var selected: ObjectIdentifier?
    private var foreground = false, counted = false, launched = false, sentInSession = false
    private var previous: Double?, lastInput = 0.0
    private var acknowledged = Set<String>(), finished = Set<String>()
    private struct Pending {
        let message: String
        let expires: Double
    }
    private var pending: [String: Pending] = [:]
    private var memoryDay = 0
    private var nextUnasked = 0.0
    private var digest: (String) -> String = { _ in "" }
    private let clock: () -> Double
    private var now: Double { clock() }

    init(defaults: UserDefaults = .standard, clock: @escaping () -> Double = { Date().timeIntervalSince1970 }) {
        self.clock = clock
        self.defaults = defaults
        if enabled, let data = defaults.data(forKey: storage) {
            ledger = try? JSONDecoder().decode(UsageLedger.self, from: data)
            ledger?.settleSent(at: now)
            ledger?.trim(now)
            ledger?.restoreSchedule(at: now)
            if ledger?.since == nil { ledger?.since = now }
            memoryDay = UsageLedger.day(now)
            save()
        } else { defaults.removeObject(forKey: storage) }
    }

    public var enabled: Bool { defaults.object(forKey: Self.preference) as? Bool ?? true }

    public func setEnabled(_ value: Bool) {
        defaults.set(value, forKey: Self.preference)
        if !value {
            lastAttempt = nil
            upload?.cancel()
            network?.invalidateAndCancel()
            upload = nil
            network = nil
            ledger = nil
            previous = nil
            selected = nil
            authorize = nil
            acknowledged.removeAll()
            finished.removeAll()
            pending.removeAll()
            counted = false
            launched = false
            sentInSession = false
            defaults.removeObject(forKey: storage)
        } else { beginIfNeeded() }
    }

    func configure(endpoint: @escaping @MainActor () -> URL?, version: String, hardware: @escaping () -> [String: Any], digest: @escaping (String) -> String) {
        resolveEndpoint = endpoint
        self.version = version
        self.hardware = hardware
        self.digest = digest
    }

    func select(_ id: ObjectIdentifier?, authorize: (@MainActor (String) async throws -> String)? = nil) {
        guard selected != id else {
            self.authorize = authorize
            if authorize != nil { tick() }
            return
        }
        self.authorize = nil
        tick()
        self.authorize = authorize
        pending.removeAll()
        selected = id
        lastAttempt = nil
        previous = nil
        beginIfNeeded()
    }

    public var hasSelection: Bool { selected != nil }

    public func focus(_ value: Bool) {
        guard foreground != value else { return }
        // First short visits get one chance to report when focus leaves.
        if !value, previous != nil, ledger?.initialSnapshot == true { ledger?.nextUpload = 0 }
        // Leaving soon after the first message: the app may not run again when its report is due.
        if !value, previous != nil, ledger?.firstMessageDue != nil { ledger?.firstMessageDue = 0 }
        tick()
        foreground = value
        counted = false
        sentInSession = false
        previous = nil
        beginIfNeeded()
    }

    private func beginIfNeeded() {
        guard foreground, enabled, selected != nil else { return }
        if ledger == nil { ledger = UsageLedger(nextUpload: now + 30, since: now) }
        previous = now
        lastInput = now
        if !counted {
            update { row in
                if launched { row.returns += 1 } else { row.launches += 1 }
            }
            counted = true
            launched = true
        }
        tick()
    }

    public func interaction() {
        guard previous != nil else { return }
        let time = now
        if time - lastInput > 300 { tick() }
        lastInput = time
    }

    private func save() {
        if let ledger, let data = try? JSONEncoder().encode(ledger) { defaults.set(data, forKey: storage) }
    }

    private func update(_ body: (inout UsageDay) -> Void) {
        guard ledger != nil, enabled else { return }
        let day = UsageLedger.day(now)
        var row = ledger?.days[day] ?? UsageDay(version: version)
        body(&row)
        row.dirty = true
        ledger?.days[day] = row
        save()
    }

    func conversation(_ owner: ObjectIdentifier, chat: String, created: Bool) {
        guard owner == selected, previous != nil, let key = ledger?.key else { return }
        let tag = digest(key + chat)
        update {
            if created { $0.conversations_created += 1 } else { $0.conversations_opened += 1 }
            $0.chats.insert(tag)
        }
    }

    func sent(_ owner: ObjectIdentifier, chat: String, id: String) {
        guard owner == selected, let key = ledger?.key, acknowledged.insert(digest(key + chat + id)).inserted else { return }
        let tag = digest(key + chat)
        ledger?.noteSent(at: now, delay: .random(in: 180...420))
        // Latest visible user message only. Discard ambiguous concurrent replies.
        if pending.count >= 128 { pending = pending.filter { $0.value.expires > now } }
        if pending.count < 128 { pending[tag] = Pending(message: id, expires: now + 1800) }
        update {
            $0.turns_sent += 1
            $0.chats.insert(tag)
            if foreground && !sentInSession { $0.sessions_with_turns += 1; sentInSession = true }
        }
    }

    enum Result { case completed, failed, cancelled }
    func outcome(_ owner: ObjectIdentifier, chat: String, after userMessage: String, id: String, result: Result) {
        guard owner == selected, let key = ledger?.key else { return }
        let tag = digest(key + chat)
        guard let turn = pending[tag], turn.expires > now, turn.message == userMessage,
              finished.insert(digest(key + chat + id)).inserted else { return }
        pending[tag] = nil
        update {
            switch result {
            case .completed: $0.turns_completed += 1
            case .failed: $0.turns_failed += 1
            case .cancelled: $0.turns_cancelled += 1
            }
        }
    }

    /// Asks the assistant for the messages it sent on its own that no app has counted, at most every ten minutes.
    func countUnasked(_ owner: ObjectIdentifier, take: @MainActor (Double) async throws -> UnaskedCounts?) async {
        guard owner == selected, enabled, previous != nil, let ledger, let since = ledger.since, now >= nextUnasked else { return }
        nextUnasked = now + 600
        guard let new = try? await take(since * 1000), new.delivered > 0 || new.noticed > 0 else { return }
        // Turned off, or off and on again, while it answered: no longer this device's to report.
        guard self.ledger?.key == ledger.key else { return }
        update {
            $0.unasked_delivered = ($0.unasked_delivered ?? 0) + new.delivered
            $0.unasked_noticed = ($0.unasked_noticed ?? 0) + new.noticed
        }
    }

    public func resetDevice() {
        selected = nil
        setEnabled(false)
        launched = false
    }

    public func tick() {
        guard enabled, ledger != nil else { return }
        let time = now
        if UsageLedger.day(time) != memoryDay {
            acknowledged.removeAll()
            finished.removeAll()
            memoryDay = UsageLedger.day(time)
        }
        if let previous {
            ledger?.addTime(from: previous, to: time, lastInput: lastInput, version: version)
            self.previous = time
        }
        pending = pending.filter { $0.value.expires > time }
        ledger?.trim(time)
        if previous != nil { save() }
        guard let owner = selected, let authorize, upload == nil, let snapshot = ledger, snapshot.due(at: time),
              snapshot.days.values.contains(where: { $0.dirty && $0.foregroundDay }) else { return }
        guard let endpoint = resolveEndpoint() else { lastAttempt = .unverified; return }
        let config = URLSessionConfiguration.ephemeral
        config.httpShouldSetCookies = false
        config.urlCache = nil
        let session = URLSession(configuration: config, delegate: NoUsageRedirects(), delegateQueue: nil)
        network = session
        let profile = hardware()
        upload = Task {
            defer {
                session.finishTasksAndInvalidate()
                if !Task.isCancelled, ledger?.key == snapshot.key {
                    network = nil
                    upload = nil
                    save()
                }
            }
            var failed = false
            var rateLimited = false
            for day in snapshot.days.keys.sorted() {
                guard !Task.isCancelled, ledger?.key == snapshot.key else { return }
                guard selected == owner else { failed = true; break }
                var failure = Delivery.preparationFailed
                do {
                    guard var req = try snapshot.request(day: day, url: endpoint, hardware: profile),
                          let body = req.httpBody else { continue }
                    let nonce = UUID().uuidString.lowercased().replacingOccurrences(of: "-", with: "")
                    let commitment = digest("usage-v1\n" + nonce + "\n" + snapshot.key + "\n" + String(decoding: body, as: UTF8.self))
                    failure = .authorizationFailed
                    lastAttempt = .authorizing
                    let pass = try await authorize(commitment)
                    guard !Task.isCancelled, ledger?.key == snapshot.key, selected == owner else { failed = true; break }
                    req.setValue(nonce + "." + pass, forHTTPHeaderField: "Usage-Pass")
                    failure = .transferFailed
                    lastAttempt = .sending
                    let (_, response) = try await session.data(for: req)
                    guard !Task.isCancelled, ledger?.key == snapshot.key else { return }
                    let status = (response as? HTTPURLResponse)?.statusCode
                    guard status == 204 else {
                        rateLimited = status == 429
                        if selected == owner { lastAttempt = .rejected }
                        failed = true
                        break
                    }
                    ledger?.hasDelivered = true
                    if selected == owner { lastAttempt = .accepted }
                    if ledger?.key == snapshot.key, ledger?.days[day] == snapshot.days[day] {
                        ledger?.days[day]?.dirty = false
                    }
                } catch let error as AuthorizationError {
                    guard !Task.isCancelled, selected == owner else { return }
                    switch error {
                    case .noConnection:
                        // Nothing reached the assistant. Keep the report due for its next live connection.
                        lastAttempt = .disconnected
                        return
                    case .refused: lastAttempt = .refused
                    case .unavailable: lastAttempt = .unavailable
                    case .unsupported: lastAttempt = .unsupported
                    }
                    failed = true
                    break
                } catch {
                    if !Task.isCancelled, selected == owner { lastAttempt = failure }
                    failed = true
                    break
                }
            }
            guard !Task.isCancelled, ledger?.key == snapshot.key else { return }
            ledger?.schedule(at: now, failed: failed, rateLimited: rateLimited)
            // This upload carried the first message; one that failed is tried again as any other.
            if snapshot.firstMessageDue != nil { ledger?.firstMessageDue = nil }
        }
    }
}
