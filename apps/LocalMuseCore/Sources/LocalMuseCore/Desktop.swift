import Foundation

struct DesktopControl: Encodable {
    let action: String
    var deviceId: String? = nil
    var task: String? = nil
}

public struct DesktopState: Decodable, Equatable, Sendable {
    public struct Mac: Decodable, Equatable, Identifiable, Sendable {
        public let id, name, app, step: String
        public let online, paused, focus: Bool
        public let task: String?
        public let queue: [String]
    }
    public struct Choice: Decodable, Equatable, Identifiable, Sendable {
        public let task, label: String
        public var id: String { task }
    }
    public let macs: [Mac]
    public let choices: [Choice]
    public let preview: String?
}

public struct DesktopGate: Sendable {
    public enum Surface: CaseIterable, Sendable { case setup, activity, driver }
    private let enabled: Bool
    private let authorized: Bool

    public init(enabled: Bool, guest: Bool, authorized: Bool) {
        self.enabled = enabled && !guest
        self.authorized = authorized
    }

    public func shows(_ surface: Surface) -> Bool {
        enabled && (surface != .driver || authorized)
    }
}

public enum DesktopFocus {
    /// Only a shortcut explicitly routed to one background window can skip
    /// the recent-input prompt. Leave unscoped shortcuts and batches gated.
    public static func mayTakeFocus(tool: String, input: [String: JSONValue]) -> Bool {
        if input["delivery_mode"]?.string == "foreground" || input["scope"]?.string == "desktop" { return true }
        if case .object(let target) = input["target"], target["kind"]?.string == "desktop" { return true }
        switch tool {
        case "hotkey":
            guard input["delivery_mode"]?.string == "background", input["target"] == nil,
                  input["scope"] == nil || input["scope"]?.string == "window",
                  let pid = input["pid"]?.number.flatMap({ Int32(exactly: $0) }), pid > 0,
                  let window = input["window_id"]?.number.flatMap({ UInt32(exactly: $0) }), window > 0
            else { return true }
            return false
        case "bring_to_front", "launch_app", "run_steps", "run_script":
            return true
        default:
            return false
        }
    }
}

/// A task waiting for "Allow this task to take focus" continues by itself once nobody has touched the Mac for a minute.
/// That's for this one wait only: when the person is back, the next action that takes focus asks again.
public enum DesktopQuiet {
    public static let wait: TimeInterval = 60
    /// The desktop card's line while a task waits for that click.
    public static let cardLine = "You're using this Mac. Click here, or I'll continue once it's been quiet for a minute."

    /// KrewBot's own input: an action sent from `start` to `end`, and when the person last touched the Mac before it.
    public struct Own: Sendable, Equatable {
        public let start, end, personBefore: Date
        public init(start: Date, end: Date, personBefore: Date) {
            self.start = start
            self.end = end
            self.personBefore = personBefore
        }
    }

    /// When the person last used the Mac. An input event no newer than (just after) KrewBot's last own action is taken as
    /// KrewBot's, so it neither counts as the person's nor holds the task up. `personBefore` was itself worked out this way
    /// before that action, so KrewBot's earlier actions stay discounted too.
    public static func personLast(lastEvent: Date, own: Own?) -> Date {
        guard let own, lastEvent <= own.end.addingTimeInterval(1) else { return lastEvent }
        return min(own.personBefore, lastEvent)
    }

    /// Whether an action that takes focus asks first: the person used the Mac in the last 10 seconds, or came back after
    /// a quiet minute let the task go on (`quietSince`), however long ago.
    public static func asks(personLast: Date, now: Date, quietSince: Date?) -> Bool {
        now.timeIntervalSince(personLast) < 10 || quietSince.map { personLast > $0 } == true
    }

    /// An action that may take focus waits while the person types in another app than KrewBot: for a pause this long,
    /// at most `typingCap`, then goes on by itself (no card).
    public static let typingPause: TimeInterval = 2
    public static let typingCap: TimeInterval = 10

    /// Whether the person is typing elsewhere right now. Typing in KrewBot (sending the request) doesn't count.
    public static func typing(lastKey: Date, now: Date, krewbotFront: Bool) -> Bool {
        !krewbotFront && now.timeIntervalSince(lastKey) < typingPause
    }

    /// Whether the waiting task goes on without the click: never while the Mac is locked or the queue is paused.
    public static func mayContinue(personLast: Date, now: Date, locked: Bool, paused: Bool) -> Bool {
        !locked && !paused && now.timeIntervalSince(personLast) >= wait
    }
}
