#if os(macOS)
import Darwin
import Foundation

/// A program that speaks MCP over stdin and stdout: the desktop driver, or an MCP server the person added on this Mac
/// (MacMCP). The app owns the driver's process. Never attach to a user's shared CuaDriver.app.
@MainActor
public final class CuaProcess {
    public struct Failure: LocalizedError, Sendable {
        let message: String
        public init(_ message: String) { self.message = message }
        public var errorDescription: String? { message }
    }

    /// How long a tool may take. set_value is quick, except a Finder rename waiting on a macOS prompt nobody sees: the
    /// rename is done, and the driver waits to list the folder (2026-12-20). Its own Finder limit is 30 s.
    public nonisolated static func limit(_ method: String, tool: String?) -> TimeInterval {
        method != "tools/call" ? 12 : tool == "set_value" ? 20 : 105
    }

    public nonisolated static func noAnswer(_ tool: String) -> String {
        "\(tool) did not answer in time, so the desktop driver was restarted. It may have gone through anyway\(tool == "set_value" ? ": a file rename usually has" : ""). macOS may be showing a permission prompt on the Mac, which only the user can answer: tell them."
    }

    /// What a caller reads when it goes wrong.
    struct Words: Sendable {
        var stopped = "Desktop driver stopped. Verify the last action."
        var disconnected = "Desktop driver disconnected."
        var noAnswer: @Sendable (String) -> String = { CuaProcess.noAnswer($0) }
        /// The program's own error message.
        var rejected: @Sendable (String) -> String = { _ in "Cua rejected the request. Check the tool inputs and Mac permissions." }
    }

    private let limit: (String, String?) -> TimeInterval
    private let words: Words
    public convenience init(limit: @escaping (String, String?) -> TimeInterval = { CuaProcess.limit($0, tool: $1) }) {
        self.init(words: Words(), limit: limit)
    }
    init(words: Words, limit: @escaping (String, String?) -> TimeInterval) {
        self.words = words
        self.limit = limit
    }

    private var child: Process?
    public var ready: Bool { child?.isRunning == true && opening == nil }
    private var input: FileHandle?
    private var pending: [Int: CheckedContinuation<[String: Any], Error>] = [:]
    private var serial = 0
    private var opening: Task<Void, Error>?
    private let writer = DispatchQueue(label: "app.krewbot.desktop.write")

    public func start(_ binary: URL) async throws {
        try await start(binary, arguments: ["mcp", "--embedded", "--direct", "--host-bundle-id", Bundle.main.bundleIdentifier ?? "app.krewbot"],
                        environment: ["PATH": "/usr/bin:/bin:/usr/sbin:/sbin"])
    }

    /// `environment` is added to the few variables every program needs; nothing else of the app's own reaches it.
    func start(_ binary: URL, arguments: [String], environment: [String: String]) async throws {
        if let opening { return try await opening.value }
        if child?.isRunning == true { return }
        let process = Process(), stdin = Pipe(), stdout = Pipe()
        process.executableURL = binary
        process.arguments = arguments
        process.environment = ProcessInfo.processInfo.environment.filter {
            ["HOME", "USER", "LOGNAME", "TMPDIR", "LANG", "DISPLAY", "XAUTHORITY"].contains($0.key)
        }.merging(environment) { _, new in new }
        process.standardInput = stdin
        process.standardOutput = stdout
        process.standardError = FileHandle.nullDevice
        try process.run()
        child = process
        input = stdin.fileHandleForWriting
        // Writing to a program that just quit is an error here, not a signal that ends the app.
        _ = fcntl(stdin.fileHandleForWriting.fileDescriptor, F_SETNOSIGPIPE, 1)
        let stream = stdout.fileHandleForReading
        // A thread of its own: the reads block for as long as the program runs, and Swift's shared threads are few.
        Thread.detachNewThread { [weak self] in
            var buffer = Data(), open = true
            while open {
                autoreleasepool {
                    let bytes = stream.availableData
                    // Retina PNGs span many pipe reads. Scan each byte for a newline only once.
                    guard !bytes.isEmpty, buffer.count + bytes.count <= 32_000_000 else { return open = false }
                    var start = bytes.startIndex
                    while let end = bytes[start...].firstIndex(of: 10) {
                        buffer.append(bytes[start..<end])
                        let line = buffer
                        DispatchQueue.main.sync { MainActor.assumeIsolated { self?.receive(line, from: process) } }
                        buffer.removeAll(keepingCapacity: true)
                        start = bytes.index(after: end)
                    }
                    buffer.append(bytes[start...])
                }
            }
            DispatchQueue.main.async { MainActor.assumeIsolated { self?.closed(process) } }
        }
        let task = Task {
            _ = try await request("initialize", ["protocolVersion": "2025-06-18", "capabilities": [:] as [String: String],
                                                "clientInfo": ["name": "KrewBot", "version": "1"]])
            try write(["jsonrpc": "2.0", "method": "notifications/initialized"])
        }
        opening = task
        defer { if child === process { opening = nil } }
        do { try await task.value } catch { closed(process); throw error }
    }

    private func closed(_ process: Process) {
        if child === process { stop() }
    }

    public func stop() { stop(because: words.stopped) }

    private func stop(because reason: String) {
        let process = child, stdin = input
        child = nil
        opening = nil
        input = nil
        if let process {
            // Its whole group: npx, uvx or a shell starts the real server as a child of its own.
            let pid = process.processIdentifier
            if getpgid(pid) == pid || !process.isRunning { kill(-pid, SIGKILL) }
            if process.isRunning { kill(pid, SIGKILL) }
        }
        writer.async { try? stdin?.close() }
        let waiting = pending
        pending.removeAll()
        for request in waiting.values { request.resume(throwing: Failure(reason)) }
    }

    private func receive(_ line: Data, from process: Process) {
        guard child === process, let json = try? JSONSerialization.jsonObject(with: line) as? [String: Any] else { return }
        // The program asking us something, with an id of its own that may equal one of ours: a ping is answered, and
        // nothing else is offered (no roots, sampling or elicitation).
        if let method = json["method"] as? String {
            guard let id = json["id"] else { return }
            let answer: [String: Any] = method == "ping" ? ["result": [:] as [String: String]]
                : ["error": ["code": -32601, "message": "Method not found"] as [String: Any]]
            try? write(["jsonrpc": "2.0", "id": id].merging(answer) { a, _ in a })
            return
        }
        guard let id = json["id"] as? Int, let reply = pending.removeValue(forKey: id) else { return }
        if let result = json["result"] as? [String: Any] { reply.resume(returning: result) }
        else { reply.resume(throwing: Failure(words.rejected((json["error"] as? [String: Any])?["message"] as? String ?? "no reason given"))) }
    }

    private func write(_ value: [String: Any]) throws {
        guard let input else { throw Failure(words.disconnected) }
        let data = try JSONSerialization.data(withJSONObject: value) + Data([10])
        writer.async { try? input.write(contentsOf: data) }
    }

    public func request(_ method: String, _ params: [String: Any]) async throws -> [String: Any] {
        serial += 1
        let id = serial
        let tool = params["name"] as? String
        let seconds = limit(method, tool)
        let timer = Task {
            try await Task.sleep(for: .seconds(seconds))
            if pending[id] != nil { stop(because: words.noAnswer(tool ?? method)) }
        }
        defer { timer.cancel() }
        return try await withCheckedThrowingContinuation { reply in
            do {
                try write(["jsonrpc": "2.0", "id": id, "method": method, "params": params])
                pending[id] = reply
            } catch { reply.resume(throwing: error) }
        }
    }
}
#endif
