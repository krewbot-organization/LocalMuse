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
