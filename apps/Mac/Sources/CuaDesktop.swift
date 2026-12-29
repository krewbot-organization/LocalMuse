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
                                 "step": current ? queue.first?.step ?? "" : (queue.isEmpty ? "" : "Another assistant is active")] as [String: Any])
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
                let first = queue[0]
                if locked { return MacToolResult(text: "reconnect") }
                if paused || first.owner != owner || first.id != task { return MacToolResult(text: "queued") }
                return MacToolResult(text: first.focus ? "focus" : "ready")
            }
            if op == "login_target" || op == "fill_login" {
                // A login card (server cua_login / the owner's tap): code here reads the window and fills it.
                guard current, queue[0].id == task, !paused, !locked else { return .error("reconnect") }
                guard !busy else { return .error("Wait for the current desktop action to finish.") }
                guard let pid = args["pid"]?.number.flatMap({ Int32(exactly: $0) }),
                      let window = args["window_id"]?.number.flatMap({ Int(exactly: $0) }) else { return .error("No window given.") }
                let generation = epoch
                busy = true
                defer { if generation == epoch { busy = false } }
                try await open(owner)
                let bundleID = NSRunningApplication(processIdentifier: pid)?.bundleIdentifier
                queue[0].pid = pid
                queue[0].windowID = window
                queue[0].app = NSRunningApplication(processIdentifier: pid)?.localizedName ?? ""
                queue[0].step = op == "fill_login" ? "Signing in" : "Checking the sign-in page"
                let login = CuaLogin(session: "krewbot-login-" + task) { name, arguments in
                    guard generation == self.epoch, !self.locked, !self.paused else { throw CuaLogin.Failure("Desktop action interrupted.") }
                    return try await self.driver.request("tools/call", ["name": name, "arguments": arguments])
                }
                if op == "login_target" { return try json(try await login.target(pid: pid, window: window, bundleID: bundleID)) }
                try await login.fill(pid: pid, window: window, bundleID: bundleID, site: args["site"]?.string ?? "",
                                     username: args["username"]?.string ?? "", password: args["password"]?.string ?? "")
                return MacToolResult(text: "filled")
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
            let recentInput = [CGEventType.mouseMoved, .leftMouseDown, .rightMouseDown, .keyDown, .scrollWheel].contains {
                CGEventSource.secondsSinceLastEventType(.hidSystemState, eventType: $0) < 10
            }
            if foreground && !queue[0].foregroundAllowed && recentInput {
                queue[0].focus = true
                return .error("focus")
            }
            let arguments = try JSONSerialization.jsonObject(with: JSONEncoder().encode(input))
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
