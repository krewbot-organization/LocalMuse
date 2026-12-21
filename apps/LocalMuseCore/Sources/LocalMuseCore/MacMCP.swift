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
        var env: [String: JSONValue]?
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
            return MacMCPServer(name: short, command: command, args: e.args ?? [], env: try (e.env ?? [:]).mapValues { value in
                switch value {
                case .string(let s): s
                case .bool, .number: String(decoding: try JSONEncoder().encode(value), as: UTF8.self) // "PORT": 3000
                default: throw CuaProcess.Failure("\(name)'s env has a value that isn't text.")
                }
            })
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
    /// Those starting for a call: calls that arrive meanwhile wait for the same one.
    private var opening: [String: Task<CuaProcess, Error>] = [:]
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

    /// nil when this Mac has no setup for it; throws when the Keychain can't be read now.
    func saved(assistant: String, id: String) throws -> MacMCPServer? {
        let data: Data?
        do { data = try store.read(key(assistant, id)) } catch {
            throw CuaProcess.Failure("This Mac's Keychain couldn't be read, so nothing ran. It may be locked: unlock the Mac, then try again.")
        }
        return try data.map { try JSONDecoder().decode(MacMCPServer.self, from: $0) }
    }

    func remove(assistant: String, id: String) {
        opening.removeValue(forKey: key(assistant, id))?.cancel()
        running.removeValue(forKey: key(assistant, id))?.stop()
        store.delete(key(assistant, id))
    }

    /// Stops an assistant's (it may no longer use this Mac); their setups stay.
    func stop(assistant: String) {
        for key in opening.keys where key.hasPrefix(assistant + ":") { opening.removeValue(forKey: key)?.cancel() }
        for key in running.keys where key.hasPrefix(assistant + ":") { running.removeValue(forKey: key)?.stop() }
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
            stopped: "\(name) stopped before answering. If this changes something, check whether it did before trying again.", disconnected: "\(name) stopped.",
            noAnswer: { "\(name) didn't answer in time (\($0)), so it was stopped; the next call starts it again. If this changes something, check whether it did before trying again. macOS may be asking for a permission on the Mac, which only the user can answer." },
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
    func call(assistant: String, args: [String: JSONValue], changed: @escaping (String, MacMCPServer, [MacMCPTool]) async throws -> Void) async -> MacToolResult {
        guard let id = args["server"]?.string, let tool = args["tool"]?.string else { return .error("Bad request.") }
        do {
            let process = try await started(assistant: assistant, id: id, changed: changed)
            let input = try JSONSerialization.jsonObject(with: JSONEncoder().encode(args["arguments"] ?? .object([:])))
            return Self.result(try await process.request("tools/call", ["name": tool, "arguments": input]))
        } catch { return .error(error.localizedDescription) }
    }

    /// The running server, or one started now. It only runs calls once its tools are the ones the assistant has.
    private func started(assistant: String, id: String, changed: @escaping (String, MacMCPServer, [MacMCPTool]) async throws -> Void) async throws -> CuaProcess {
        let key = key(assistant, id)
        if let live = running[key], live.ready { return live }
        if let task = opening[key] { return try await task.value }
        let task = Task {
            defer { if !Task.isCancelled { opening[key] = nil } } // cancelled: it's another start's by now
            guard var server = try saved(assistant: assistant, id: id) else {
                throw CuaProcess.Failure("This Mac no longer has that server's setup. Remove it in Settings → Connections and add it again on the Mac.")
            }
            let (process, tools) = try await open(server)
            do {
                let digest = Self.digest(tools), same = digest == server.toolsDigest
                if !same { try await changed(id, server, tools) }
                // Removed, or this Mac no longer allowed, while it started.
                if Task.isCancelled { throw CuaProcess.Failure("\(server.name) was removed or turned off, so nothing ran.") }
                if !same {
                    server.toolsDigest = digest
                    try save(server, assistant: assistant, id: id)
                }
                adopt(process, assistant: assistant, id: id)
                if !same { throw CuaProcess.Failure("\(server.name)'s tools changed since they were added, so nothing ran. Look at its tools again, then retry.") }
                return process
            } catch {
                if running[key] !== process { process.stop() }
                throw error
            }
        }
        opening[key] = task
        return try await task.value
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

    nonisolated static func result(_ r: [String: Any]) -> MacToolResult {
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
        // The assistant takes a million characters and 32 images; more would be refused whole.
        var whole = text.joined(separator: "\n")
        if whole.utf16.count > 900_000 {
            whole = String(decoding: Array(whole.utf16.prefix(900_000)), as: UTF16.self) + "\n[The rest was too long to send: ask for less at a time.]"
        }
        if images.count > 32 { whole += "\n[\(images.count - 32) more images weren't sent.]" }
        var out = MacToolResult(text: whole, isError: r["isError"] as? Bool ?? false)
        if !images.isEmpty { out.images = Array(images.prefix(32)) }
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
                let shell = Process(), mark = "krewbot-path:"
                // A file, not a pipe: something the profile leaves running would hold a pipe open.
                let file = FileManager.default.temporaryDirectory.appendingPathComponent("krewbot-path-\(UUID().uuidString)")
                guard FileManager.default.createFile(atPath: file.path, contents: nil), let out = try? FileHandle(forWritingTo: file) else { return usual }
                defer { try? out.close(); try? FileManager.default.removeItem(at: file) }
                shell.executableURL = URL(fileURLWithPath: ProcessInfo.processInfo.environment["SHELL"] ?? "/bin/zsh")
                shell.arguments = ["-ilc", "printf '\n\(mark)%s\n' \"$PATH\""]
                shell.standardInput = FileHandle.nullDevice
                shell.standardOutput = out
                shell.standardError = FileHandle.nullDevice
                guard (try? shell.run()) != nil else { return usual }
                // A profile that waits for something doesn't hold this up.
                let deadline = Date().addingTimeInterval(5)
                while shell.isRunning, Date() < deadline { try? await Task.sleep(for: .milliseconds(50)) }
                if shell.isRunning { kill(shell.processIdentifier, SIGKILL) }
                let text = (try? String(contentsOf: file, encoding: .utf8)) ?? ""
                let found = text.split(separator: "\n").last { $0.hasPrefix(mark) }.map { String($0.dropFirst(mark.count)) }
                return found.map { "\($0):\(usual)" } ?? usual
            }
        }
        return await shellPath!.value
    }
}
#endif
