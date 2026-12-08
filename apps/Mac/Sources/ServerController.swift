// Host mode (design §1, §13): the Mac app runs the KrewBot server and is its own client.
import Foundation
import LocalMuseCore
import LocalMuseUI
import Observation

@MainActor
@Observable
final class ServerController {
    enum Status: Equatable {
        case starting
        case running
        case stopped(String)
    }

    private(set) var status: Status = .starting
    private(set) var credentials: ServerCredentials?
    private var process: Process?
    private var stopping = false
    private var restarts = 0
    /// Its own process stopped for hanging, since the last start or Retry, or a connection to it that stayed up 10
    /// minutes: past `restartLimit`, it says it didn't start, with Retry, and tries again every few minutes
    /// (stoppedRetrying).
    private var hangKills = 0
    /// When this Mac's own assistant last connected (connectionSucceeded), until the connection drops.
    private var connectedAt: Date?
    /// A dropped connection's check is under way: one at a time (each change of the session's state reports a drop).
    private var checkingDrop = false
    /// The process listening when this app connected to a server it didn't start: an Erase waits for it to exit.
    private var adoptedPid: pid_t?
    /// A server this app didn't start, erasing after Erase everything: nothing starts until it has exited (never on a
    /// half-erased folder); past the first 2 minutes, it says so, with Retry. Besides the server's erasing marker
    /// (erasingMarkerPid), for one that hasn't written it yet.
    private var erasingPid: ServerProcess?
    /// Each launch's number: a launch overtaken by a newer one (a restart, Retry) leaves the status alone.
    private var generation = 0
    /// Exits in a row without ever answering (a Keychain prompt said no each time): then it says it stopped, with
    /// Retry, and tries again only every `longWait` seconds (an unattended Mac still comes back for the iPhone).
    static let restartLimit = 5
    static let longWait: UInt64 = 300
    /// Past the limit, or the port taken: the stopped text stays up while it tries again.
    private var waitingLong = false

    static let port = 47110
    nonisolated static let dataDir = FileManager.default.homeDirectoryForCurrentUser
        .appendingPathComponent("Library/Application Support/KrewBot")
    private var baseURL: URL { URL(string: "http://127.0.0.1:\(Self.port)")! }

    func start() {
        stopping = false
        restarts = 0
        hangKills = 0
        waitingLong = false
        Task { await launch() }
    }

    /// The stopped screen's Retry: the server starts afresh (one still running but stuck stops first). One erasing is
    /// never stopped: Retry looks again, and it starts by itself once the erase is over.
    func retry() {
        if erasing {
            status = .stopped(Self.stillErasingText)
            return
        }
        Task {
            let mine = generation + 1 // stop() moves it on at once
            await stop()
            // Nothing else stopped or started it meanwhile (Quit, the switch to Connect mode, a start).
            guard generation == mine else { return }
            start()
        }
    }

    /// Stopped, saying why; it keeps trying, quietly, every few minutes (an unattended Mac comes back for the iPhone).
    private func stoppedRetrying(_ reason: String, gen: Int) {
        guard gen == generation, !stopping else { return }
        status = .stopped(reason)
        waitingLong = true
        Task {
            try? await Task.sleep(nanoseconds: Self.longWait * 1_000_000_000)
            if !stopping, gen == generation { await launch(auto: true) }
        }
    }

    /// `auto`: a restart nobody asked for, which never stops another copy's server (two copies running would
    /// otherwise stop each other's for ever); a fresh launch or Retry does.
    private func launch(auto: Bool = false) async {
        generation += 1
        let gen = generation
        if erasing {
            // A server erasing (this app relaunched meanwhile, too): it says so, and starts as usual the moment the erase
            // is over. A marker left with no process erasing (one stopped mid-erase): its server, started, finishes it.
            status = .stopped(Self.stillErasingText)
            while erasing {
                guard gen == generation, !stopping else { return }
                try? await Task.sleep(nanoseconds: 1_000_000_000)
            }
            guard gen == generation, !stopping else { return }
            status = .starting
        }
        erasingPid = nil
        if !waitingLong { status = .starting }
        // A server already running (e.g. started from the terminal while developing): just use it, in a debug build or
        // when it's this app's own bundled server. Unless it's
        // another KrewBot.app's bundled server, left running when that app crashed or was force-quit (an app only
        // stops a server it started): after an update the old one would go on answering, so it stops and this
        // app's own starts.
        if let serverId = await health() {
            guard gen == generation, !stopping else { return }
            if await use(serverId, gen: gen, auto: auto, timeout: 1) { return }
        }
        guard gen == generation, !stopping else { return }
        // A KrewBot server answering, but slower than a second: used just the same (its own couldn't listen).
        if !auto, let serverId = await stopHungServer() {
            guard gen == generation, !stopping else { return }
            if await use(serverId, gen: gen, auto: auto, timeout: 5) { return }
        }
        guard gen == generation, !stopping else { return }
        let p: Process
        do {
            p = try makeProcess()
            p.terminationHandler = { [weak self] proc in
                Task { @MainActor in self?.exited(proc) }
            }
            try p.run()
            process = p
        } catch {
            NSLog("KrewBot: the server didn't launch: %@", error.localizedDescription) // the detail, for logs
            return stoppedRetrying("KrewBot couldn't start on this Mac. Quit and reopen KrewBot; if it keeps happening, reinstall it.", gen: gen)
        }
        // Until it answers, while it runs (one exiting is exited()'s). Slow (a Keychain prompt waiting at the Mac):
        // "didn't start" after 30 s, and it's still connected to once it answers.
        var polls = 0
        while gen == generation, p.isRunning {
            if let serverId = await health(), await listenerIsOurs() {
                guard gen == generation else { return }
                await connect(serverId: serverId, gen: gen)
                return
            }
            polls += 1
            // Finishing an erase a server stopped partway (its marker names this process): "Still erasing…".
            if polls == 120, gen == generation, !waitingLong {
                status = .stopped(Self.erasingMarkerPid() == p.processIdentifier ? Self.stillErasingText : Self.didntStartText)
            }
            try? await Task.sleep(nanoseconds: 250_000_000)
        }
    }

    /// A server already answering on the port: connected to, or (another app's leftover) stopped, in which case it's
    /// false and this app's own starts. `timeout`: for the host-token challenge (a slow server's answer).
    private func use(_ serverId: String, gen: Int, auto: Bool, timeout: TimeInterval) async -> Bool {
        guard !auto, await stopLeftoverServer() else {
            guard gen == generation else { return true }
            // The Mac's own token goes only to this app's server: another program holding the port gets nothing.
            guard await listenerIsOurs(timeout: timeout) else {
                NSLog("KrewBot: the server port is held by a program that isn't KrewBot's server for this Mac")
                stoppedRetrying(Self.portTakenText, gen: gen)
                return true
            }
            await connect(serverId: serverId, gen: gen)
            return true
        }
        return false
    }

    static let didntStartText =
        "KrewBot didn't start on this Mac. Click Retry. (Details for support are in ~/Library/Logs/KrewBot/server.log.)"

    /// After Erase everything, while the server this app didn't start is still erasing (past 2 minutes).
    static let stillErasingText =
        "Still erasing… KrewBot starts again on this Mac by itself once everything is erased."

    /// When another program holds KrewBot's port (one that can't answer with this Mac's host token).
    static let portTakenText =
        "Another program on this Mac is using KrewBot's connection, so KrewBot can't start. Restart the Mac, then reopen KrewBot."

    /// The recovery text when the host token is missing.
    static let olderVersionText =
        "KrewBot on this Mac is missing a file it needs. If an older version of KrewBot is still on this Mac, quit it and move it to the Trash, then reopen KrewBot."

    private func connect(serverId: String, gen: Int) async {
        let tokenURL = Self.dataDir.appendingPathComponent("host-token")
        guard let token = try? String(contentsOf: tokenURL, encoding: .utf8).trimmingCharacters(in: .whitespacesAndNewlines) else {
            // Usually an older version (under KrewBot's old name, same bundle ID) still running and holding the port
            // (said without the old name).
            return stoppedRetrying(Self.olderVersionText, gen: gen)
        }
        restarts = 0
        waitingLong = false
        adoptedPid = process?.isRunning == true ? nil : Self.listeningPid(port: Self.port)
        credentials = ServerCredentials(serverId: serverId, name: "This Mac", token: token,
                                        addresses: ["ws://127.0.0.1:\(Self.port)"], fingerprint: "")
        status = .running
    }

    /// This Mac's own assistant connected: its server answers again. Hangs count afresh once it has stayed connected
    /// 10 minutes (connectionDropped): one hanging soon after each start still reaches the limit.
    func connectionSucceeded() {
        guard status == .running else { return }
        connectedAt = Date()
    }

    private func exited(_ proc: Process) {
        // One stopped for a Retry, already replaced.
        guard proc === process else { return }
        process = nil
        guard !stopping else { return }
        restarts += 1
        let gen = generation
        Task {
            // Something else holds the port without answering: the server can't listen. A KrewBot server (another
            // copy's, or this app's own slow to answer) restarts as usual; any other program: starting again won't
            // help until it's gone.
            if let pid = Self.listeningPid(port: Self.port), await health() == nil,
               Self.executablePath(pid)?.hasSuffix(".app/Contents/Resources/server/krewbot-server") != true {
                NSLog("KrewBot: the server exited (%d): another program holds its port", proc.terminationStatus)
                return stoppedRetrying(Self.portTakenText, gen: gen)
            }
            guard restarts < Self.restartLimit else {
                NSLog("KrewBot: the server exited (%d) %d times without starting", proc.terminationStatus, restarts)
                return stoppedRetrying(Self.didntStartText, gen: gen)
            }
            guard gen == generation, !stopping else { return }
            // Restarting by itself is transparent (2026-11-13): "Starting…", not a stop the menu bar flags.
            NSLog("KrewBot: the server exited (%d); restarting", proc.terminationStatus)
            if !waitingLong { status = .starting }
            try? await Task.sleep(nanoseconds: UInt64(waitingLong ? Self.longWait : UInt64(min(30, restarts * 2))) * 1_000_000_000)
            if !stopping, gen == generation { await launch(auto: true) }
        }
    }

    /// This Mac's own assistant's connection dropped. A server this app started tells it by exiting, unless it hung;
    /// one it found running (another copy's, left when that copy quit) just goes. So when nothing answers on the
    /// port, it starts again (HostProof.restartsAfterDrop), never stopping another copy's server. Its own process is
    /// stopped when it hangs: it holds the port and every check times out. Refused means it's exiting (an Erase
    /// from the iPhone, a crash): exited() takes it from there, unless it's still running 2 minutes later without
    /// listening (a step of its shutdown hung), when it's stopped too. A server erasing (its marker) is never
    /// stopped: its own exits when done, one it found is waited for. One check at a time.
    func connectionDropped(hostMode: Bool) {
        func restarts(answering: Bool) -> Bool {
            HostProof.restartsAfterDrop(hostMode: hostMode, running: status == .running, stopping: stopping, answering: answering)
        }
        if let since = connectedAt, Date().timeIntervalSince(since) >= 600 { hangKills = 0 }
        connectedAt = nil
        guard restarts(answering: false), !checkingDrop else { return }
        checkingDrop = true
        let gen = generation
        Task {
            defer { checkingDrop = false }
            guard let hangs = await hangsThrice() else { return }
            guard gen == generation, restarts(answering: false) else { return }
            if erasing {
                await waitWhileErasing(gen: gen)
                guard gen == generation, !stopping else { return }
                // Its own: exited() starts it again; past 2 minutes, it says it's still erasing.
                if let p = process, p.isRunning {
                    if erasing { status = .stopped(Self.stillErasingText) }
                    return
                }
                Task { await launch(auto: true) } // waits, saying so, until the erase is over
                return
            }
            if let p = process, p.isRunning {
                guard hangs else {
                    for _ in 0..<120 where p.isRunning && gen == generation {
                        try? await Task.sleep(nanoseconds: 1_000_000_000)
                    }
                    guard p.isRunning, p === process, gen == generation, restarts(answering: false),
                          Self.listeningPid(port: Self.port) != p.processIdentifier, await hangsThrice() == false,
                          p.isRunning, p === process, gen == generation, !erasing else { return }
                    NSLog("KrewBot: this Mac's server stopped listening but hasn't exited; stopping it to start again")
                    return await terminate(p) // exited() starts it again
                }
                guard Self.listeningPid(port: Self.port) == p.processIdentifier, !erasing else { return }
                guard hangKills < Self.restartLimit else {
                    NSLog("KrewBot: this Mac's server keeps hanging; stopping it, and trying again every few minutes")
                    stoppedRetrying(Self.didntStartText, gen: gen)
                    return await terminate(p)
                }
                hangKills += 1
                NSLog("KrewBot: this Mac's server holds its port but doesn't answer; stopping it to start again")
                return await terminate(p) // exited() starts it again
            }
            // One it found running, refusing: it may be exiting (an Erase from the iPhone wipes after closing its
            // listeners), so a new one waits for it rather than start on a half-erased folder.
            if !hangs { await waitForAdoptedExit() }
            guard gen == generation, !stopping else { return }
            NSLog("KrewBot: this Mac's server stopped answering; starting it again")
            Task { await launch(auto: true) } // the check is over: a launch can be long
        }
    }

    /// Its own process: asked to stop, then killed 4 s later if it hasn't (exited() takes it from there).
    private func terminate(_ p: Process) async {
        p.terminate()
        try? await Task.sleep(nanoseconds: 4_000_000_000)
        if p.isRunning { kill(p.processIdentifier, SIGKILL) }
    }

    /// Three health checks, 5 s each, a second apart (a busy or briefly blocked server may miss one): nil if one
    /// answered, else whether every one timed out (something holds the port and hangs) rather than being refused.
    private func hangsThrice() async -> Bool? {
        var hangs = true
        for i in 0..<3 {
            switch await probe(timeout: 5) {
            case .answers: return nil
            case .refused: hangs = false
            case .hangs: break
            }
            if i < 2 { try? await Task.sleep(nanoseconds: 1_000_000_000) }
        }
        return hangs
    }

    /// After Erase everything on a server this app didn't start: it erases a moment after answering (its erasing
    /// marker written first), closing its listeners before it wipes the data folder, and then exits, with no exit
    /// this app sees. Once the erase is over, this app starts as after an exit, never on a half-erased folder: past
    /// 2 minutes it says it's still erasing, with Retry, and starts the moment it's over (launch).
    func erasedWithoutOwnProcess() {
        guard process == nil, status == .running, !stopping else { return }
        // The process erasing, looked up now, before it closes its listeners: the session reconnects by itself to
        // whatever answers on the port, so the one this app first connected to may have been replaced since.
        // Any launch meanwhile (Retry) waits for it too.
        erasingPid = (Self.listeningPid(port: Self.port) ?? adoptedPid).flatMap(ServerProcess.init)
        adoptedPid = nil
        let gen = generation
        Task {
            // Its marker, a moment after it answered (a few seconds at most), unless it has gone already.
            for _ in 0..<20 where Self.erasingMarkerPid() == nil && erasingPid?.running != false {
                try? await Task.sleep(nanoseconds: 250_000_000)
            }
            await waitWhileErasing(gen: gen)
            guard gen == generation, !stopping else { return }
            await launch(auto: true)
        }
    }

    /// A server erasing everything: its marker names a running process, or the one this app saw start erasing runs.
    private var erasing: Bool { Self.erasingMarkerPid() != nil || erasingPid?.running == true }

    /// Up to 2 minutes, while a server is erasing.
    private func waitWhileErasing(gen: Int) async {
        for _ in 0..<120 where erasing && gen == generation { try? await Task.sleep(nanoseconds: 1_000_000_000) }
    }

    /// The server erasing everything: the PID in the `erasing` marker it keeps in the data folder meanwhile, while that
    /// process runs (one started after the marker was written only reuses its PID). Nil: no erase under way, or one a
    /// server stopped partway, which the next one finishes when it starts.
    nonisolated static func erasingMarkerPid() -> pid_t? {
        let marker = dataDir.appendingPathComponent("erasing")
        guard let text = try? String(contentsOf: marker, encoding: .utf8),
              let pid = pid_t(text.trimmingCharacters(in: .whitespacesAndNewlines)),
              let written = (try? FileManager.default.attributesOfItem(atPath: marker.path))?[.modificationDate] as? Date,
              let start = startTime(pid), start <= UInt64(written.timeIntervalSince1970) else { return nil }
        return pid
    }

    /// A process by its PID and start time: another process reusing the PID later isn't it.
    struct ServerProcess {
        let pid: pid_t
        let start: UInt64
        init?(_ pid: pid_t) {
            guard let start = ServerController.startTime(pid) else { return nil }
            self.pid = pid
            self.start = start
        }
        var running: Bool { ServerController.startTime(pid) == start }
    }

    /// When a process started (seconds since 1970), nil once it has gone.
    nonisolated static func startTime(_ pid: pid_t) -> UInt64? {
        var info = proc_bsdinfo()
        let size = Int32(MemoryLayout<proc_bsdinfo>.size)
        guard proc_pidinfo(pid, PROC_PIDTBSDINFO, 0, &info, size) == size else { return nil }
        return info.pbi_start_tvsec
    }

    /// Until the server this app found running (the one it connected to) has exited (up to 2 minutes).
    private func waitForAdoptedExit() async {
        guard let pid = adoptedPid else { return }
        for _ in 0..<120 where kill(pid, 0) == 0 { try? await Task.sleep(nanoseconds: 1_000_000_000) }
        adoptedPid = nil
    }

    /// Stop the server and wait for it (used when quitting).
    func stop() async {
        stopping = true
        generation += 1 // a launch under way stops where it is
        erasingPid = nil
        guard let p = process, p.isRunning else { return }
        // Erasing: left to finish (Quit, Connect mode); a relaunch waits for it (launch).
        if Self.erasingMarkerPid() == p.processIdentifier {
            process = nil
            return
        }
        p.terminate()
        for _ in 0..<40 where p.isRunning { try? await Task.sleep(nanoseconds: 100_000_000) }
        if p.isRunning { kill(p.processIdentifier, SIGKILL) }
        process = nil
    }

    /// Stops the server listening on the port when it's another app's bundled `krewbot-server`. True if it did.
    private func stopLeftoverServer() async -> Bool {
        let ours = Bundle.main.resourceURL!.appendingPathComponent("server/krewbot-server").resolvingSymlinksInPath().path
        guard FileManager.default.isExecutableFile(atPath: ours), let pid = Self.listeningPid(port: Self.port),
              let path = Self.executablePath(pid), path.hasSuffix(".app/Contents/Resources/server/krewbot-server"),
              URL(fileURLWithPath: path).resolvingSymlinksInPath().path != ours else { return false }
        NSLog("KrewBot: stopping a server left by another copy of KrewBot (%d, %@)", pid, path)
        kill(pid, SIGTERM)
        for _ in 0..<40 where kill(pid, 0) == 0 { try? await Task.sleep(nanoseconds: 100_000_000) }
        if kill(pid, 0) == 0 { kill(pid, SIGKILL) }
        for _ in 0..<20 where await health() != nil { try? await Task.sleep(nanoseconds: 100_000_000) }
        return true
    }

    /// A fresh launch or Retry: a `krewbot-server` of this macOS user holding the port without answering (hung,
    /// whichever app or folder it came from: every check times out, none refused) stops, so this app's own can start.
    /// One that answers after all, slowly (within a check's 5 s): its server id, for launch to use it.
    private func stopHungServer() async -> String? {
        guard let pid = Self.listeningPid(port: Self.port),
              Self.executablePath(pid).map({ URL(fileURLWithPath: $0).lastPathComponent }) == "krewbot-server",
              Self.ownerUid(pid) == getuid() else { return nil }
        guard let hangs = await hangsThrice() else { return await health(timeout: 5) }
        guard hangs, Self.listeningPid(port: Self.port) == pid else { return nil }
        NSLog("KrewBot: stopping a server that holds the port but doesn't answer (%d)", pid)
        kill(pid, SIGTERM)
        for _ in 0..<40 where kill(pid, 0) == 0 { try? await Task.sleep(nanoseconds: 100_000_000) }
        if kill(pid, 0) == 0 { kill(pid, SIGKILL) }
        return nil
    }

    nonisolated private static func ownerUid(_ pid: pid_t) -> uid_t? {
        var info = proc_bsdshortinfo()
        let size = Int32(MemoryLayout<proc_bsdshortinfo>.size)
        guard proc_pidinfo(pid, PROC_PIDT_SHORTBSDINFO, 0, &info, size) == size else { return nil }
        return info.pbsi_uid
    }

    /// Whether the server answering on the port is KrewBot's for this Mac: it answers the host-token challenge (one
    /// started by the app or from the terminal alike), or it's the one this app started, or its bundled `krewbot-server`
    /// (an older one, from before the challenge). A debug build takes any.
    private func listenerIsOurs(timeout: TimeInterval = 1) async -> Bool {
        #if DEBUG
        return true
        #else
        if await answersChallenge(timeout: timeout) { return true }
        guard let pid = Self.listeningPid(port: Self.port) else { return false }
        if let p = process, p.isRunning, p.processIdentifier == pid { return true }
        let ours = Bundle.main.resourceURL!.appendingPathComponent("server/krewbot-server").resolvingSymlinksInPath().path
        guard let path = Self.executablePath(pid) else { return false }
        return URL(fileURLWithPath: path).resolvingSymlinksInPath().path == ours
        #endif
    }

    /// The server's answer to a fresh nonce, checked against the host token in the data folder.
    private func answersChallenge(timeout: TimeInterval) async -> Bool {
        let tokenURL = Self.dataDir.appendingPathComponent("host-token")
        guard let token = try? String(contentsOf: tokenURL, encoding: .utf8).trimmingCharacters(in: .whitespacesAndNewlines),
              !token.isEmpty else { return false }
        let nonce = HostProof.nonce()
        var parts = URLComponents(url: baseURL.appendingPathComponent("health"), resolvingAgainstBaseURL: false)!
        parts.queryItems = [URLQueryItem(name: "challenge", value: nonce)]
        var r = URLRequest(url: parts.url!)
        r.timeoutInterval = timeout
        guard let (data, resp) = try? await URLSession.shared.data(for: r), (resp as? HTTPURLResponse)?.statusCode == 200,
              let body = try? JSONDecoder().decode([String: AnyCodableValue].self, from: data),
              case .string(let proof) = body["proof"] else { return false }
        return HostProof.verify(proof: proof, token: token, nonce: nonce)
    }

    /// The process listening on a local TCP port (lsof, which every Mac has).
    nonisolated private static func listeningPid(port: Int) -> pid_t? {
        let p = Process()
        p.executableURL = URL(fileURLWithPath: "/usr/sbin/lsof")
        p.arguments = ["-nP", "-t", "-iTCP:\(port)", "-sTCP:LISTEN"]
        let out = Pipe()
        p.standardOutput = out
        p.standardError = FileHandle.nullDevice
        guard (try? p.run()) != nil else { return nil }
        let data = out.fileHandleForReading.readDataToEndOfFile()
        p.waitUntilExit()
        return String(decoding: data, as: UTF8.self).split(separator: "\n").first.flatMap { pid_t($0) }
    }

    nonisolated private static func executablePath(_ pid: pid_t) -> String? {
        var buffer = [CChar](repeating: 0, count: 4 * Int(MAXPATHLEN))
        guard proc_pidpath(pid, &buffer, UInt32(buffer.count)) > 0 else { return nil }
        return String(cString: buffer)
    }

    private enum Probe { case answers, refused, hangs }

    /// Whether anything answers on the port at all (any HTTP answer), refuses the connection, or holds it silent.
    private func probe(timeout: TimeInterval) async -> Probe {
        var r = URLRequest(url: baseURL.appendingPathComponent("health"))
        r.timeoutInterval = timeout
        do {
            _ = try await URLSession.shared.data(for: r)
            return .answers
        } catch let e as URLError where e.code == .timedOut {
            return .hangs
        } catch {
            return .refused
        }
    }

    private func health(timeout: TimeInterval = 1) async -> String? {
        var r = URLRequest(url: baseURL.appendingPathComponent("health"))
        r.timeoutInterval = timeout
        guard let (data, resp) = try? await URLSession.shared.data(for: r), (resp as? HTTPURLResponse)?.statusCode == 200,
              let body = try? JSONDecoder().decode([String: AnyCodableValue].self, from: data),
              case .string(let id) = body["serverId"] else { return nil }
        return id
    }

    /// The bundled server (Resources/server) in a built app, or `bun run` from the repo while developing.
    private func makeProcess() throws -> Process {
        let p = Process()
        var env: [String: String] = [
            "HOME": NSHomeDirectory(),
            "LANG": "en_US.UTF-8",
            "USER": NSUserName(),
            // GUI apps get a minimal PATH; the agent's shell needs the usual tools.
            "PATH": "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin",
            "KREWBOT_PORT": "\(Self.port)",
        ]
        if let tmp = ProcessInfo.processInfo.environment["TMPDIR"] { env["TMPDIR"] = tmp }
        env.merge(LocalModelInfo.testingEnvironment(ProcessInfo.processInfo.environment)) { $1 }
        // This Mac's update channel: its server reads that channel's list of models to run on this Mac. Only a build
        // that updates has one.
        if Updates.configured, let channel = UserDefaults.standard.string(forKey: AppUpdate.channelKey) {
            env["KREWBOT_UPDATE_CHANNEL"] = channel
        }
        let bundled = Bundle.main.resourceURL!.appendingPathComponent("server")
        let serverBinary = bundled.appendingPathComponent("krewbot-server")
        if FileManager.default.isExecutableFile(atPath: serverBinary.path) {
            p.executableURL = serverBinary
            p.arguments = ["serve"]
            env["KREWBOT_CLAUDE_BIN"] = bundled.appendingPathComponent("claude").path
            env["KREWBOT_OPENCODE_BIN"] = bundled.appendingPathComponent("opencode").path
            env["KREWBOT_TAILSCALE_HELPER"] = bundled.appendingPathComponent("krewbot-tailscale").path
        } else if let repo = Self.devRepo() {
            p.executableURL = URL(fileURLWithPath: NSHomeDirectory() + "/.bun/bin/bun")
            p.arguments = ["run", "src/main.ts", "serve"]
            p.currentDirectoryURL = repo.appendingPathComponent("server")
        } else {
            throw NSError(domain: "KrewBot", code: 1, userInfo: [NSLocalizedDescriptionKey: "No server found in the app bundle"])
        }
        p.environment = env
        let logs = FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent("Library/Logs/KrewBot")
        try FileManager.default.createDirectory(at: logs, withIntermediateDirectories: true)
        let logURL = logs.appendingPathComponent("server.log")
        if !FileManager.default.fileExists(atPath: logURL.path) { FileManager.default.createFile(atPath: logURL.path, contents: nil) }
        let log = try FileHandle(forWritingTo: logURL)
        log.seekToEndOfFile()
        p.standardOutput = log
        p.standardError = log
        return p
    }

    /// The read-only local copy a move to the cloud left, erased once its 7 days are over by the
    /// server's own `erase-local-copy` (LocalCopy): for Connect mode, where this Mac runs no server.
    static func eraseExpiredLocalCopy() async {
        guard LocalCopy.due() else { return }
        let bundled = Bundle.main.resourceURL!.appendingPathComponent("server/krewbot-server")
        let env = [
            "HOME": NSHomeDirectory(), "LANG": "en_US.UTF-8", "USER": NSUserName(),
            "PATH": "/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin",
        ]
        let logs = FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent("Library/Logs/KrewBot")
        try? FileManager.default.createDirectory(at: logs, withIntermediateDirectories: true)
        let logURL = logs.appendingPathComponent("server.log")
        if !FileManager.default.fileExists(atPath: logURL.path) { FileManager.default.createFile(atPath: logURL.path, contents: nil) }
        let log = try? FileHandle(forWritingTo: logURL)
        log?.seekToEndOfFile()
        defer { try? log?.close() }
        var outcome: String?
        if FileManager.default.isExecutableFile(atPath: bundled.path) {
            outcome = await LocalCopy.eraseIfExpired(server: bundled, environment: env, dataDir: dataDir, log: log)
        } else if let repo = devRepo() {
            outcome = await LocalCopy.eraseIfExpired(
                server: URL(fileURLWithPath: NSHomeDirectory() + "/.bun/bin/bun"), arguments: ["run", "src/main.ts"],
                currentDirectory: repo.appendingPathComponent("server"), environment: env, dataDir: dataDir, log: log)
        }
        // Gone (or never a moved copy): nothing left to show or erase.
        if outcome == "erased" || outcome == "none" { LocalCopy.until = nil }
    }

    /// While developing: KREWBOT_REPO, or the repo this app was built from.
    static func devRepo() -> URL? {
        if let env = ProcessInfo.processInfo.environment["KREWBOT_REPO"] { return URL(fileURLWithPath: env) }
        if let built = Bundle.main.object(forInfoDictionaryKey: "LocalMuseRepo") as? String, !built.isEmpty,
           FileManager.default.fileExists(atPath: built + "/server/src/main.ts") {
            return URL(fileURLWithPath: built)
        }
        return nil
    }
}

/// Just enough JSON to read /health.
enum AnyCodableValue: Decodable {
    case string(String), other
    init(from decoder: Decoder) throws {
        let c = try decoder.singleValueContainer()
        if let s = try? c.decode(String.self) { self = .string(s) } else { self = .other }
    }
}
