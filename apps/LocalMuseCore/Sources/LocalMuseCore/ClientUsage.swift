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
    var chats = Set<String>() // salted digests, local only
    var dirty = true

    var counters: [String: Int] {
        ["launches": launches, "returns": returns, "foreground_seconds": Int(foreground),
         "active_seconds": Int(active), "sessions_with_turns": sessions_with_turns,
         "turns_sent": turns_sent, "turns_completed": turns_completed,
         "turns_failed": turns_failed, "turns_cancelled": turns_cancelled,
         "conversations_created": conversations_created, "conversations_opened": conversations_opened,
         "distinct_conversations_used": chats.count]
    }
}

struct UsageLedger: Codable {
    var key = UUID().uuidString.lowercased().replacingOccurrences(of: "-", with: "")
    var days: [Int: UsageDay] = [:]
    var nextUpload = 0.0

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
        guard let row = days[day], row.dirty else { return nil }
        var body = hardware
        body["day"] = String(Date(timeIntervalSince1970: Double(day) * 86400).ISO8601Format().prefix(10))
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
    private var endpoint: URL?
    private var hardware: () -> [String: Any] = { [:] }
    private var version = "0"
    private var selected: ObjectIdentifier?
    private var foreground = false, counted = false, launched = false, sentInSession = false
    private var previous: Double?, lastInput = 0.0
    private var acknowledged = Set<String>(), finished = Set<String>()
    private var pending: [String: Int] = [:]
    private var memoryDay = 0
    private var digest: (String) -> String = { _ in "" }
    private var now: Double { Date().timeIntervalSince1970 }

    init(defaults: UserDefaults = .standard) {
        self.defaults = defaults
        if enabled, let data = defaults.data(forKey: storage) {
            ledger = try? JSONDecoder().decode(UsageLedger.self, from: data)
            ledger?.trim(now)
            memoryDay = UsageLedger.day(now)
            save()
        } else { defaults.removeObject(forKey: storage) }
    }

    public var enabled: Bool { defaults.object(forKey: Self.preference) as? Bool ?? true }

    public func setEnabled(_ value: Bool) {
        defaults.set(value, forKey: Self.preference)
        if !value {
            upload?.cancel()
            network?.invalidateAndCancel()
            upload = nil
            network = nil
            ledger = nil
            previous = nil
            selected = nil
            acknowledged.removeAll()
            finished.removeAll()
            pending.removeAll()
            counted = false
            sentInSession = false
            defaults.removeObject(forKey: storage)
        } else { beginIfNeeded() }
    }

    func configure(endpoint: URL?, version: String, hardware: @escaping () -> [String: Any], digest: @escaping (String) -> String) {
        self.endpoint = endpoint
        self.version = version
        self.hardware = hardware
        self.digest = digest
    }

    func select(_ id: ObjectIdentifier?) {
        guard selected != id else { return }
        tick()
        selected = id
        previous = nil
        beginIfNeeded()
    }

    public var hasSelection: Bool { selected != nil }

    public func focus(_ value: Bool) {
        guard foreground != value else { return }
        tick()
        foreground = value
        counted = false
        sentInSession = false
        previous = nil
        beginIfNeeded()
    }

    private func beginIfNeeded() {
        guard foreground, enabled, selected != nil else { return }
        if ledger == nil { ledger = UsageLedger(nextUpload: now + 21600) }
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
        pending[digest(key + chat), default: 0] += 1
        let tag = digest(key + chat)
        update {
            $0.turns_sent += 1
            $0.chats.insert(tag)
            if foreground && !sentInSession { $0.sessions_with_turns += 1; sentInSession = true }
        }
    }

    enum Result { case completed, failed, cancelled }
    func outcome(chat: String, id: String, result: Result) {
        guard let key = ledger?.key else { return }
        let tag = digest(key + chat)
        guard let count = pending[tag], count > 0, finished.insert(digest(key + chat + id)).inserted else { return }
        pending[tag] = count > 1 ? count - 1 : nil
        update {
            switch result {
            case .completed: $0.turns_completed += 1
            case .failed: $0.turns_failed += 1
            case .cancelled: $0.turns_cancelled += 1
            }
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
        ledger?.trim(time)
        if previous != nil { save() }
        guard selected != nil, let endpoint, upload == nil, let snapshot = ledger, snapshot.nextUpload <= time,
              snapshot.days.values.contains(where: { $0.dirty }) else { return }
        let config = URLSessionConfiguration.ephemeral
        config.httpShouldSetCookies = false
        config.urlCache = nil
        let session = URLSession(configuration: config, delegate: NoUsageRedirects(), delegateQueue: nil)
        network = session
        let profile = hardware()
        upload = Task {
            var failed = false
            for day in snapshot.days.keys.sorted() {
                guard !Task.isCancelled, ledger?.key == snapshot.key else { return }
                do {
                    guard let req = try snapshot.request(day: day, url: endpoint, hardware: profile) else { continue }
                    let (_, response) = try await session.data(for: req)
                    guard (response as? HTTPURLResponse)?.statusCode == 204 else { failed = true; continue }
                    if ledger?.key == snapshot.key, ledger?.days[day] == snapshot.days[day] {
                        ledger?.days[day]?.dirty = false
                    }
                } catch { failed = true }
            }
            session.finishTasksAndInvalidate()
            guard !Task.isCancelled, ledger?.key == snapshot.key else { return }
            ledger?.nextUpload = now + (failed ? 3600 : 21600)
            save()
            network = nil
            upload = nil
        }
    }
}
