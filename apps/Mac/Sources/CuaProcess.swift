import Foundation
#if os(macOS)
import Darwin
#else
import Glibc
#endif

/// The app owns the actual input process. Never attach to a user's shared CuaDriver.app.
@MainActor
final class CuaProcess {
    struct Failure: LocalizedError {
        let message: String
        init(_ message: String) { self.message = message }
        var errorDescription: String? { message }
    }

    private var child: Process?
    var ready: Bool { child?.isRunning == true && opening == nil }
    private var input: FileHandle?
    private var pending: [Int: CheckedContinuation<[String: Any], Error>] = [:]
    private var serial = 0
    private var opening: Task<Void, Error>?
    private let writer = DispatchQueue(label: "app.krewbot.desktop.write")

    func start(_ binary: URL) async throws {
        if let opening { return try await opening.value }
        if child?.isRunning == true { return }
        let process = Process(), stdin = Pipe(), stdout = Pipe()
        process.executableURL = binary
        process.arguments = ["mcp", "--embedded", "--direct", "--host-bundle-id", Bundle.main.bundleIdentifier ?? "app.krewbot"]
        process.environment = ProcessInfo.processInfo.environment.filter {
            ["HOME", "USER", "LOGNAME", "TMPDIR", "LANG", "DISPLAY", "XAUTHORITY"].contains($0.key)
        }.merging(["PATH": "/usr/bin:/bin:/usr/sbin:/sbin"]) { _, new in new }
        process.standardInput = stdin
        process.standardOutput = stdout
        process.standardError = FileHandle.nullDevice
        try process.run()
        child = process
        input = stdin.fileHandleForWriting
        let stream = stdout.fileHandleForReading
        Task.detached { [weak self] in
            var buffer = Data()
            while true {
                let bytes = stream.availableData
                if bytes.isEmpty { break }
                // Retina PNGs span many pipe reads. Scan each byte for a newline only once.
                if buffer.count + bytes.count > 32_000_000 { break }
                var start = bytes.startIndex
                while let end = bytes[start...].firstIndex(of: 10) {
                    buffer.append(bytes[start..<end])
                    await self?.receive(buffer, from: process)
                    buffer.removeAll(keepingCapacity: true)
                    start = bytes.index(after: end)
                }
                buffer.append(bytes[start...])
            }
            await self?.closed(process)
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

    func stop() {
        let process = child
        child = nil
        opening = nil
        input = nil
        if let process, process.isRunning { kill(process.processIdentifier, SIGKILL) }
        let waiting = pending
        pending.removeAll()
        for request in waiting.values { request.resume(throwing: Failure("Desktop driver stopped. Verify the last action.")) }
    }

    private func receive(_ line: Data, from process: Process) {
        guard child === process, let json = try? JSONSerialization.jsonObject(with: line) as? [String: Any],
              let id = json["id"] as? Int, let reply = pending.removeValue(forKey: id) else { return }
        if let result = json["result"] as? [String: Any] { reply.resume(returning: result) }
        else { reply.resume(throwing: Failure("Cua rejected the request. Check the tool inputs and Mac permissions.")) }
    }

    private func write(_ value: [String: Any]) throws {
        guard let input else { throw Failure("Desktop driver disconnected.") }
        let data = try JSONSerialization.data(withJSONObject: value) + Data([10])
        writer.async { try? input.write(contentsOf: data) }
    }

    func request(_ method: String, _ params: [String: Any]) async throws -> [String: Any] {
        serial += 1
        let id = serial
        let timer = Task {
            try await Task.sleep(for: .seconds(method == "tools/call" ? 105 : 12))
            if pending[id] != nil { stop() }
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
