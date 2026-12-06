#if os(macOS)
// Connect mode's built-in Tailscale (design §4, decisions of 2026-11-08): runs the bundled helper in dial
// mode as this Mac's own tailnet node and points TailnetRoute at its proxy. The first time, the helper asks
// for a Tailscale sign-in, shown in the app as a link.
import Foundation
import Observation

@MainActor
@Observable
public final class TailnetDialer {
    public enum State: Equatable, Sendable {
        case off
        case starting
        case needsLogin(URL?)
        case running(dnsName: String)
        case failed(String)
    }

    public private(set) var state: State = .off
    private var process: Process?
    private var stopping = false
    private var restarts = 0
    private let binary: URL
    private let stateDir: URL
    private let hostname: String
    private let username = "krewbot"
    private let password = randomPassword()

    /// `binary`: the bundled `krewbot-tailscale`; `stateDir`: where this Mac's node keeps its keys.
    public init(binary: URL, stateDir: URL, hostname: String = "krewbot-mac") {
        self.binary = binary
        self.stateDir = stateDir
        self.hostname = hostname
    }

    public var isRunning: Bool { if case .running = state { true } else { false } }

    public func start() {
        guard process == nil else { return }
        stopping = false
        state = .starting
        do {
            try FileManager.default.createDirectory(at: stateDir, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
            let p = Process()
            p.executableURL = binary
            p.arguments = ["--mode", "dial", "--dir", stateDir.path, "--hostname", hostname]
            // Only what the helper needs: nothing of the app's environment, the proxy password by env.
            p.environment = [
                "HOME": stateDir.path,
                "PATH": "/usr/bin:/bin",
                "KREWBOT_PROXY_USER": username,
                "KREWBOT_PROXY_PASSWORD": password,
            ]
            let out = Pipe()
            p.standardOutput = out
            p.standardError = FileHandle.nullDevice
            p.terminationHandler = { [weak self] proc in
                Task { @MainActor in self?.exited(proc, code: proc.terminationStatus) }
            }
            try p.run()
            process = p
            Task.detached { [weak self] in
                for try await line in out.fileHandleForReading.bytes.lines {
                    await self?.handle(line)
                }
            }
        } catch {
            state = .failed("Couldn't start Tailscale: \(error.localizedDescription)")
        }
    }

    public func stop() {
        stopping = true
        TailnetRoute.current = nil
        process?.terminate()
        process = nil
        state = .off
    }

    private struct Line: Decodable {
        var state: String
        var loginUrl: String?
        var dnsName: String?
        var proxy: String?
        var error: String?
    }

    private func handle(_ text: String) {
        guard let line = try? JSONDecoder().decode(Line.self, from: Data(text.utf8)) else { return }
        switch line.state {
        case "needs_login":
            state = .needsLogin(line.loginUrl.flatMap(URL.init(string:)))
        case "running":
            if let address = line.proxy, let proxy = TailnetProxy(address: address, username: username, password: password) {
                TailnetRoute.current = proxy
                restarts = 0
                state = .running(dnsName: line.dnsName ?? hostname)
            }
        case "error":
            state = .failed(line.error ?? "Tailscale failed")
        default:
            if case .running = state { return }
            state = .starting
        }
    }

    private func exited(_ proc: Process, code: Int32) {
        guard proc === process || process == nil else { return }
        process = nil
        TailnetRoute.current = nil
        guard !stopping else { return }
        // Restarting by itself is transparent (2026-11-13): starting again, not a failure; the log has the exit.
        NSLog("KrewBot: Tailscale stopped (exit %d); restarting", code)
        state = .starting
        restarts += 1
        let delay = UInt64(min(30, restarts * 2))
        Task {
            try? await Task.sleep(nanoseconds: delay * 1_000_000_000)
            if !stopping { start() }
        }
    }
}

private func randomPassword() -> String {
    var bytes = [UInt8](repeating: 0, count: 24)
    _ = SecRandomCopyBytes(kSecRandomDefault, bytes.count, &bytes)
    return Data(bytes).base64EncodedString()
}
#endif
