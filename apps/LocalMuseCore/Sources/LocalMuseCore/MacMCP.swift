// MCP servers that run as a program on this Mac (design §15): the person pastes a server's setup, sees the command and
// approves it here. The command and its environment stay in this Mac's Keychain; the assistant gets the name and tools.
#if os(macOS)
import CryptoKit
import Foundation

public struct MacMCPServer: Codable, Equatable, Sendable, Identifiable {
    public var name: String
    public var command: String
    public var args: [String]
    public var env: [String: String]
    /// The tools as the assistant last got them: a program that now offers others is sent again before it's used.
    var toolsDigest: String?
    public var id: String { name }

    /// The command as the person approves it, with what the shell would read as several words in quotes.
    public var commandLine: String {
        ([command] + args).map { word in
            word.isEmpty || word.contains { $0.isWhitespace || "\"'\\$`|&;<>()*?#~".contains($0) }
                ? "'" + word.replacingOccurrences(of: "'", with: "'\\''") + "'" : word
        }.joined(separator: " ")
    }

    private struct Entry: Decodable {
        var command: String?
        var args: [String]?
        var env: [String: String]?
        var url: String?
    }
    private struct Setup: Decodable { var mcpServers: [String: Entry] }

    /// The setup text MCP servers publish: `{"mcpServers": {"name": {"command": …}}}`, or only what's inside.
    public static func parse(_ text: String) throws -> [MacMCPServer] {
        let data = Data(text.utf8), decoder = JSONDecoder()
        guard let entries = (try? decoder.decode(Setup.self, from: data))?.mcpServers ?? (try? decoder.decode([String: Entry].self, from: data)),
              !entries.isEmpty else {
            throw CuaProcess.Failure("That isn't an MCP server's setup. It looks like {\"mcpServers\": {\"name\": {\"command\": \"…\"}}}.")
        }
        return try entries.sorted { $0.key < $1.key }.map { name, e in
            if e.url != nil { throw CuaProcess.Failure("\(name) is on the web, not a program on this Mac: add it with Add by URL.") }
            guard let command = e.command?.trimmingCharacters(in: .whitespaces), !command.isEmpty else {
                throw CuaProcess.Failure("\(name) has no command to run.")
            }
            let short = String(name.trimmingCharacters(in: .whitespaces).prefix(40))
            guard !short.isEmpty else { throw CuaProcess.Failure("A server in that setup has no name.") }
            return MacMCPServer(name: short, command: command, args: e.args ?? [], env: e.env ?? [:])
        }
    }
}

struct MacMCPTool: Codable, Equatable, Sendable {
    var name: String
    var title: String?
    var description: String?
    var inputSchema: JSONValue
    var readOnly: Bool?
}

/// Runs them: each starts on its first use and stops when it's removed, when the app quits, or when it hangs (the next
/// call starts it again). One per assistant, as each approves its own.
@MainActor
final class MacMCP {
    static let shared = MacMCP()
    /// Where the setups are kept: this Mac's Keychain (a test's own memory: a build over SSH can't reach the Keychain).
    struct Store {
        private static let service = "KrewBot.mac-mcp"
        var write: (Data, String) throws -> Void = { try RelayKeychain.write($0, account: $1, service: service) }
        var read: (String) throws -> Data? = { try RelayKeychain.read(account: $0, service: service) }
        var delete: (String) -> Void = { RelayKeychain.delete(account: $0, service: service) }
        var accounts: () -> [String] = { RelayKeychain.accounts(service: service) }
    }
    private let store: Store
    private var running: [String: CuaProcess] = [:]
    /// The bundled helper that starts a program as itself, without what macOS lets KrewBot do.
    private let disclaim: URL?
    private var shellPath: Task<String, Never>?

    init(disclaim: URL? = Bundle.main.resourceURL?.appendingPathComponent("server/krewbot-disclaim"), store: Store = Store()) {
        self.disclaim = disclaim
        self.store = store
    }

    private func key(_ assistant: String, _ id: String) -> String { "\(assistant):\(id)" }

    func save(_ server: MacMCPServer, assistant: String, id: String) throws {
        try store.write(try JSONEncoder().encode(server), key(assistant, id))
    }

    func load(assistant: String, id: String) -> MacMCPServer? {
        guard let data = try? store.read(key(assistant, id)) else { return nil }
        return try? JSONDecoder().decode(MacMCPServer.self, from: data)
    }

    func remove(assistant: String, id: String) {
        running.removeValue(forKey: key(assistant, id))?.stop()
        store.delete(key(assistant, id))
    }

    /// Forgets those the assistant no longer has (removed from another device while this Mac was away).
    func keep(assistant: String, ids: Set<String>) {
        for account in store.accounts() where account.hasPrefix(assistant + ":") {
            let id = String(account.dropFirst(assistant.count + 1))
            if !ids.contains(id) { remove(assistant: assistant, id: id) }
        }
    }

    /// Starts a server the person just approved and reads its tools; `adopt` keeps it running under its id.
    func open(_ server: MacMCPServer) async throws -> (CuaProcess, [MacMCPTool]) {
        guard let disclaim, FileManager.default.isExecutableFile(atPath: disclaim.path) else {
            throw CuaProcess.Failure("This copy of KrewBot can't start programs. Reinstall it.")
        }
        let path = await searchPath()
        guard let program = Self.find(server.command, in: path) else {
            throw CuaProcess.Failure("\(server.command) isn't installed on this Mac.")
        }
        let name = server.name
        let process = CuaProcess(words: .init(
            stopped: "\(name) stopped before answering.", disconnected: "\(name) stopped.",
            noAnswer: { "\(name) didn't answer in time (\($0)), so it was stopped; the next call starts it again. macOS may be asking for a permission on the Mac, which only the user can answer." },
            rejected: { "\(name): \($0)" }), limit: { method, _ in method == "tools/call" ? 60 : 45 })
        do {
            try await process.start(disclaim, arguments: [program] + server.args, environment: ["PATH": path].merging(server.env) { _, own in own })
            var tools: [MacMCPTool] = [], cursor: String?
            repeat {
                let page = try await process.request("tools/list", cursor.map { ["cursor": $0] } ?? [:])
                tools += (page["tools"] as? [[String: Any]] ?? []).compactMap(Self.tool)
                cursor = page["nextCursor"] as? String
            } while cursor != nil && tools.count < 300
            guard !tools.isEmpty else { throw CuaProcess.Failure("\(name) started but offers no tools.") }
            return (process, Array(tools.prefix(300)))
        } catch {
            process.stop()
            throw error
        }
    }

    func adopt(_ process: CuaProcess, assistant: String, id: String) {
        running.updateValue(process, forKey: key(assistant, id))?.stop()
    }

    /// One call. `changed` sends the assistant the tools of a program that now offers others; the call then doesn't run,
    /// as what was allowed was the tool as it was.
    func call(assistant: String, args: [String: JSONValue], changed: (String, MacMCPServer, [MacMCPTool]) async throws -> Void) async -> MacToolResult {
        guard let id = args["server"]?.string, let tool = args["tool"]?.string else { return .error("Bad request.") }
        guard var server = load(assistant: assistant, id: id) else {
            return .error("This Mac no longer has that server's setup. Remove it in Settings → Connections and add it again on the Mac.")
        }
        do {
            let process: CuaProcess
            if let live = running[key(assistant, id)], live.ready { process = live } else {
                let (opened, tools) = try await open(server)
                adopt(opened, assistant: assistant, id: id)
                process = opened
                let digest = Self.digest(tools)
                if digest != server.toolsDigest {
                    try await changed(id, server, tools)
                    server.toolsDigest = digest
                    try save(server, assistant: assistant, id: id)
                    return .error("\(server.name)'s tools changed since they were added, so nothing ran. Look at its tools again, then retry.")
                }
            }
            let input = try JSONSerialization.jsonObject(with: JSONEncoder().encode(args["arguments"] ?? .object([:])))
            return Self.result(try await process.request("tools/call", ["name": tool, "arguments": input]))
        } catch { return .error(error.localizedDescription) }
    }

    static func digest(_ tools: [MacMCPTool]) -> String {
        let encoder = JSONEncoder()
        encoder.outputFormatting = .sortedKeys
        let data = (try? encoder.encode(tools.sorted { $0.name < $1.name })) ?? Data()
        return SHA256.hash(data: data).map { String(format: "%02x", $0) }.joined()
    }

    private static func tool(_ t: [String: Any]) -> MacMCPTool? {
        guard let name = t["name"] as? String, let schema = t["inputSchema"] as? [String: Any],
              let data = try? JSONSerialization.data(withJSONObject: schema), let input = try? JSONDecoder().decode(JSONValue.self, from: data)
        else { return nil }
        let notes = t["annotations"] as? [String: Any]
        return MacMCPTool(name: name, title: ((t["title"] ?? notes?["title"]) as? String).map { String($0.prefix(200)) },
                          description: (t["description"] as? String).map { String($0.prefix(20_000)) },
                          inputSchema: input, readOnly: notes?["readOnlyHint"] as? Bool)
    }

    static func result(_ r: [String: Any]) -> MacToolResult {
        var text: [String] = [], images: [MacToolResult.Image] = []
        for part in r["content"] as? [[String: Any]] ?? [] {
            switch part["type"] as? String {
            case "text": text.append(part["text"] as? String ?? "")
            case "image":
                if let data = part["data"] as? String { images.append(.init(data: data, mimeType: part["mimeType"] as? String ?? "image/png")) }
            case "resource_link": text.append("[link: \(part["uri"] as? String ?? "")]")
            case "resource": text.append((part["resource"] as? [String: Any])?["text"] as? String ?? "[resource]")
            case let other: text.append("[\(other ?? "unknown")]")
            }
        }
        if text.isEmpty, let data = r["structuredContent"].flatMap({ try? JSONSerialization.data(withJSONObject: $0) }) {
            text.append(String(decoding: data, as: UTF8.self))
        }
        var out = MacToolResult(text: text.joined(separator: "\n"), isError: r["isError"] as? Bool ?? false)
        if !images.isEmpty { out.images = images }
        return out
    }

    /// `command` as a full path: as given, or found in `path`.
    static func find(_ command: String, in path: String) -> String? {
        let expanded = (command as NSString).expandingTildeInPath
        let candidates = expanded.contains("/") ? [expanded] : path.split(separator: ":").map { "\($0)/\(expanded)" }
        return candidates.first { $0.hasPrefix("/") && FileManager.default.isExecutableFile(atPath: $0) }
    }

    /// Where the person's own terminal finds programs (npx, uvx…): an app started from the Finder only knows macOS's.
    private func searchPath() async -> String {
        if shellPath == nil {
            shellPath = Task.detached {
                let usual = "\(NSHomeDirectory())/.local/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin"
                let shell = Process(), out = Pipe(), mark = "krewbot-path:"
                shell.executableURL = URL(fileURLWithPath: ProcessInfo.processInfo.environment["SHELL"] ?? "/bin/zsh")
                shell.arguments = ["-ilc", "printf '\n\(mark)%s\n' \"$PATH\""]
                shell.standardInput = FileHandle.nullDevice
                shell.standardOutput = out
                shell.standardError = FileHandle.nullDevice
                guard (try? shell.run()) != nil else { return usual }
                // A profile that waits for something doesn't hold this up.
                let timer = DispatchWorkItem { if shell.isRunning { kill(shell.processIdentifier, SIGKILL) } }
                DispatchQueue.global().asyncAfter(deadline: .now() + 5, execute: timer)
                let text = String(decoding: out.fileHandleForReading.readDataToEndOfFile(), as: UTF8.self)
                timer.cancel()
                let found = text.split(separator: "\n").last { $0.hasPrefix(mark) }.map { String($0.dropFirst(mark.count)) }
                return found.map { "\($0):\(usual)" } ?? usual
            }
        }
        return await shellPath!.value
    }
}
#endif
