import Foundation
import LocalMuseCore
import AppKit

/// All sessions in the Mac app share a single keyboard, pointer, queue and private MCP runtime.
@MainActor
final class CuaDesktop {
    static let shared = CuaDesktop()
    private struct Ticket {
        let owner: String
        let id: String
        let label: String
        var seen = Date()
        var step = "Checking desktop"
        var app = ""
        var pid: pid_t?
        var windowID: Int?
        var focus = false
        var foregroundAllowed = false
        /// When a quiet minute let this task go on without the click: the person's input after it makes focus ask again.
        var quietSince: Date?
    }
    private var queue: [Ticket] = []
    var inUse: Bool { !queue.isEmpty }
    private var stopped: Set<String> = []
    private var paused = UserDefaults.standard.bool(forKey: "cuaQueuePaused") {
        didSet { UserDefaults.standard.set(paused, forKey: "cuaQueuePaused") }
    }
    private var locked = false
    private var busy = false
    private var epoch = 0
    private let driver = CuaProcess()
    private var names: Set<String> = []
    private var authorized: Set<String> = []
    private var lease: Task<Void, Never>?
    /// KrewBot's last own action, so its input isn't taken for the person's.
    private var own: DesktopQuiet.Own?

    /// When the person last touched the mouse, trackpad or keyboard (or, with `keys`, typed).
    private func personLast(keys: Bool = false) -> Date {
        let types: [CGEventType] = keys ? [.keyDown] : [.mouseMoved, .leftMouseDown, .rightMouseDown, .otherMouseDown, .keyDown,
                                                       .flagsChanged, .scrollWheel, .leftMouseDragged, .rightMouseDragged]
        let since = types.map { CGEventSource.secondsSinceLastEventType(.hidSystemState, eventType: $0) }.min() ?? 1e9
        return DesktopQuiet.personLast(lastEvent: Date().addingTimeInterval(-since), own: own)
    }

    func lock(_ value: Bool) {
        locked = value
        if locked { interrupt() }
    }

    private func interrupt() {
        epoch += 1
        driver.stop()
        busy = false
    }

    private func remove(_ matches: (Ticket) -> Bool) {
        if let current = queue.first, matches(current) { interrupt() }
        queue.removeAll(where: matches)
        if queue.isEmpty { lease?.cancel(); lease = nil }
    }

    func revoke(_ owner: String) {
        authorized.remove(owner)
        remove { $0.owner == owner }
        if authorized.isEmpty { interrupt() }
    }

    private func watch() {
        if lease != nil { return }
        lease = Task {
            while !Task.isCancelled {
                do { try await Task.sleep(for: .seconds(10)) } catch { break }
                remove { Date().timeIntervalSince($0.seen) > 45 }
            }
        }
    }

    private func open(_ owner: String) async throws {
        let generation = epoch
        if driver.ready { return }
        let url = try await CuaInstaller.shared.install()
        guard authorized.contains(owner), epoch == generation else { throw CuaProcess.Failure("Desktop request cancelled.") }
        try await driver.start(url)
    }

    private func json(_ data: Any) throws -> MacToolResult {
        MacToolResult(text: String(decoding: try JSONSerialization.data(withJSONObject: data), as: UTF8.self))
    }

    func run(owner: String, assistant: String, args: [String: JSONValue]) async -> MacToolResult {
        let op = args["op"]?.string ?? ""
        let task = args["task"]?.string ?? ""
        let key = owner + "/" + task
        let current = queue.first?.owner == owner
        do {
            switch op {
            case "list":
                authorized.insert(owner)
                try await open(owner)
                var tools: [[String: Any]] = []
                var cursor: String?
                repeat {
                    let result = try await driver.request("tools/list", cursor.map { ["cursor": $0] } ?? [:])
                    tools += result["tools"] as? [[String: Any]] ?? []
                    cursor = result["nextCursor"] as? String
                } while cursor != nil && tools.count < 512
                names = Set(tools.compactMap { $0["name"] as? String })
                return try json(tools)
            case "revoke":
                revoke(owner)
                return MacToolResult(text: "ok")
            case "status":
                let labels = queue.map { $0.owner == owner ? $0.label : "Another assistant" }
                return try json(["task": current ? queue.first?.id ?? "" : "", "paused": paused, "queue": labels, "focus": current && queue.first?.focus == true,
                                 "app": current ? queue.first?.app ?? "" : "",
                                 "step": current ? (queue.first?.focus == true ? DesktopQuiet.cardLine : queue.first?.step ?? "")
                                     : (queue.isEmpty ? "" : "Another assistant is active")] as [String: Any])
            case "stop":
                paused = true
                let stoppedID = current ? queue.first?.id : nil
                if let active = queue.first {
                    stopped.insert(active.owner + "/" + active.id)
                    remove { $0.owner == active.owner && $0.id == active.id }
                }
                return MacToolResult(text: stoppedID ?? "")
            case "resume":
                paused = false
                return MacToolResult(text: "ok")
            case "focus":
                guard current, queue[0].id == task, queue[0].focus else { return .error("No focus request.") }
                queue[0].focus = false
                queue[0].foregroundAllowed = true
                return MacToolResult(text: "ok")
            case "preview":
                guard current, queue[0].id == task, !locked, !paused else { return .error("No active desktop.") }
                let id = queue[0].id
                let ticket = queue[0]
                guard let pid = ticket.pid else { return .error("Waiting for a target window.") }
                let (data, _) = try await Screenshot.frontWindow(app: ticket.app, pid: pid, windowID: ticket.windowID)
                guard !locked, !paused, queue.first?.id == id, queue.first?.owner == owner,
                      queue.first?.pid == pid, queue.first?.windowID == ticket.windowID else { return .error("Preview ended.") }
                return .jpeg(data, text: "")
            case "end", "cancel":
                remove { $0.owner == owner && $0.id == task }
                return MacToolResult(text: "ok")
            default: break
            }
            guard !task.isEmpty, authorized.contains(owner), !stopped.contains(key) else { return MacToolResult(text: "cancelled") }
            if op == "claim" {
                if let i = queue.firstIndex(where: { $0.owner == owner && $0.id == task }) { queue[i].seen = Date() }
                else {
                    queue.append(Ticket(owner: owner, id: task, label: assistant + " · " + (args["label"]?.string ?? "Desktop")))
                    watch()
                }
                // The owner's own request (its server says so from the turn's origin, per call): the request is the
                // permission, for this call only. Nothing is kept on the ticket for a later turn that isn't theirs.
                if args["asked"]?.bool == true, let i = queue.firstIndex(where: { $0.owner == owner && $0.id == task }) {
                    queue[i].focus = false
                }
                let first = queue[0]
                if locked { return MacToolResult(text: "reconnect") }
                if paused || first.owner != owner || first.id != task { return MacToolResult(text: "queued") }
                // Nobody has touched the Mac for a minute: go on without the click. Only this once (no foregroundAllowed),
                // so when the person is back, the next action that takes focus asks again.
                if first.focus, DesktopQuiet.mayContinue(personLast: personLast(), now: Date(), locked: locked, paused: paused) {
                    queue[0].focus = false
                    queue[0].quietSince = Date()
                }
                return MacToolResult(text: queue[0].focus ? "focus" : "ready")
            }
            guard op == "run", current, queue[0].id == task, !paused, !locked else { return .error("reconnect") }
            guard !busy else { return .error("Wait for the current desktop action to finish.") }
            guard let name = args["tool"]?.string, names.contains(name), case .object(let input) = args["input"] else {
                return .error("Unknown Cua Driver tool.")
            }
            let generation = epoch
            busy = true
            defer { if generation == epoch { busy = false } }
            try await open(owner)
            guard generation == epoch, !locked, !paused else { return .error("reconnect") }
            let target: [String: JSONValue]
            if case .object(let value) = input["target"] { target = value } else { target = [:] }
            let pid = (input["pid"] ?? target["pid"])?.number.flatMap { Int32(exactly: $0) }
            let app = pid.flatMap { NSRunningApplication(processIdentifier: $0)?.localizedName }
            let front = pid == nil ? NSWorkspace.shared.frontmostApplication : nil
            queue[0].app = app ?? front?.localizedName ?? ""
            queue[0].pid = pid ?? front?.processIdentifier
            queue[0].windowID = (input["window_id"] ?? target["window_id"])?.number.flatMap { Int(exactly: $0) }
            queue[0].step = name.replacingOccurrences(of: "_", with: " ").capitalized
            let foreground = DesktopFocus.mayTakeFocus(tool: name, input: input)
            let allowed = queue[0].foregroundAllowed || args["asked"]?.bool == true
            var person = personLast()
            if foreground && !allowed && DesktopQuiet.asks(personLast: person, now: Date(), quietSince: queue[0].quietSince) {
                queue[0].focus = true
                queue[0].quietSince = nil
                return .error("focus")
            }
            // Allowed, but the person is typing in another app right now: wait for a short pause so keys don't land in the
            // wrong window, then go on by itself. Stop, a lock or the queue's pause ends the wait at once.
            if foreground && allowed {
                let waiting = queue[0].id
                let until = Date().addingTimeInterval(DesktopQuiet.typingCap)
                while Date() < until, DesktopQuiet.typing(lastKey: personLast(keys: true), now: Date(),
                                                          krewbotFront: NSWorkspace.shared.frontmostApplication?.bundleIdentifier == Bundle.main.bundleIdentifier) {
                    try await Task.sleep(for: .milliseconds(200))
                    guard generation == epoch, !locked, !paused, queue.first?.owner == owner, queue.first?.id == waiting else { return .error("reconnect") }
                }
            }
            // The person's keys during that wait are theirs, not KrewBot's (`own` below starts from here).
            person = personLast()
            let arguments = try JSONSerialization.jsonObject(with: JSONEncoder().encode(input))
            let start = Date()
            defer { own = DesktopQuiet.Own(start: start, end: Date(), personBefore: person) }
            let result = try await driver.request("tools/call", ["name": name, "arguments": arguments])
            guard generation == epoch else { return .error("Desktop action interrupted.") }
            var parts: [String] = []
            var images: [MacToolResult.Image] = []
            for block in result["content"] as? [[String: Any]] ?? [] {
                if let value = block["text"] as? String { parts.append(value) }
                if block["type"] as? String == "image", let data = block["data"] as? String, let mime = block["mimeType"] as? String {
                    images.append(.init(data: data, mimeType: mime))
                }
            }
            if parts.isEmpty, let structured = result["structuredContent"] { parts.append(try json(structured).text) }
            if ["get_window_state", "get_desktop_state"].contains(name), images.count == 1,
               let hint = CuaCapture.describe(images[0].data, metadata: result["structuredContent"] as? [String: Any]) {
                parts.insert(hint, at: 0)
            }
            var answer = MacToolResult(text: String(parts.joined(separator: "\n").prefix(40000)), isError: result["isError"] as? Bool == true)
            answer.images = images.isEmpty ? nil : images
            return answer
        } catch { return .error(error.localizedDescription) }
    }
}
