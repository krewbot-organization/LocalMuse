// End-to-end: these tests start a real KrewBot server (server/test/support/serve-for-clients.ts: the
// real server and engine with a scripted model) and drive it through LocalMuseCore. No mocks.
import XCTest
@testable import LocalMuseCore

struct TestServerInfo: Decodable {
    let baseUrl: String
    let lanUrl: String
    let hostToken: String
    let fingerprint: String
    let serverId: String
    let mainChatId: String
    /// With `--tailnet`: the tailnet listener's port (where the Tailscale helper would send).
    let tailnetPort: Int?
}

final class TestServer {
    let process = Process()
    let info: TestServerInfo
    private let stdin = Pipe()

    init(arguments: [String] = []) throws {
        let repo = URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
            .deletingLastPathComponent().deletingLastPathComponent()
        let bun = ["\(NSHomeDirectory())/.bun/bin/bun", "/opt/homebrew/bin/bun", "/usr/local/bin/bun"]
            .first { FileManager.default.isExecutableFile(atPath: $0) }
        guard let bun else { throw XCTSkip("bun not installed") }
        process.executableURL = URL(fileURLWithPath: bun)
        process.arguments = ["test/support/serve-for-clients.ts"] + arguments
        process.currentDirectoryURL = repo.appendingPathComponent("server")
        let out = Pipe()
        process.standardOutput = out
        process.standardInput = stdin
        process.standardError = FileHandle.nullDevice
        try process.run()
        // The JSON description is the first stdout line that starts with "{" (log lines come before it).
        var buffer = Data()
        let deadline = Date().addingTimeInterval(60)
        func jsonLine() -> Data? {
            var lines = buffer.split(separator: UInt8(ascii: "\n"), omittingEmptySubsequences: false)
            lines.removeLast() // the last piece isn't a complete line yet
            return lines.first { $0.first == UInt8(ascii: "{") }.map { Data($0) }
        }
        var line = jsonLine()
        while line == nil {
            guard Date() < deadline else { throw NSError(domain: "TestServer", code: 1, userInfo: [NSLocalizedDescriptionKey: "server didn't start"]) }
            let chunk = out.fileHandleForReading.availableData
            if chunk.isEmpty { Thread.sleep(forTimeInterval: 0.05) }
            buffer.append(chunk)
            line = jsonLine()
        }
        info = try JSONDecoder().decode(TestServerInfo.self, from: line!)
    }

    var hostCredentials: ServerCredentials {
        ServerCredentials(serverId: info.serverId, name: "Test", token: info.hostToken, addresses: [info.baseUrl.replacingOccurrences(of: "http", with: "ws")], fingerprint: info.fingerprint)
    }

    /// Has the server say goodnight to every connected device, as a hosted machine does before it sleeps.
    func sayGoodnight() {
        stdin.fileHandleForWriting.write(Data("goodnight\n".utf8))
    }

    func stop() {
        guard process.isRunning else { return }
        process.terminate()
        process.waitUntilExit()
    }
}

@MainActor
final class IntegrationTests: XCTestCase {
    var server: TestServer!

    override func setUp() async throws {
        server = try TestServer()
    }

    override func tearDown() async throws {
        server?.stop()
    }

    /// Poll until a condition on the main actor holds.
    @MainActor
    func eventually(_ timeout: TimeInterval = 30, _ what: String = "condition", _ cond: @escaping @MainActor () -> Bool) async throws {
        let deadline = Date().addingTimeInterval(timeout)
        while !cond() {
            if Date() > deadline {
                XCTFail("Timed out waiting for \(what)")
                return
            }
            try await Task.sleep(nanoseconds: 50_000_000)
        }
    }

    /// "Let's do it" is the person's message: counted as one, like a typed one.
    func testAnIdeaTheyStartCountsAsAMessage() async throws {
        let session = Session(credentials: server.hostCredentials)
        session.start()
        try await eventually { session.state == .connected && !session.ideas.isEmpty }
        let usage = ClientUsage.shared
        let had = UserDefaults.standard.object(forKey: ClientUsage.preference)
        usage.setEnabled(false)
        usage.setEnabled(true)
        defer {
            usage.resetDevice()
            UserDefaults.standard.set(had, forKey: ClientUsage.preference)
        }
        usage.select(ObjectIdentifier(session))
        usage.focus(true)
        _ = try await session.startIdea(XCTUnwrap(session.ideas.first { $0.state == .new }).id)
        let ledger = try JSONDecoder().decode(UsageLedger.self, from: XCTUnwrap(UserDefaults.standard.data(forKey: "clientUsageLocalV1")))
        XCTAssertEqual(ledger.days.values.map(\.turns_sent).reduce(0, +), 1)
        session.stop()
    }

    func testSystemFileSaveReturnsTheRevisionAndRejectsAnOldOne() async throws {
        let session = Session(credentials: server.hostCredentials)
        session.start()
        defer { session.stop() }
        try await eventually(15, "connected") { session.isConnected }
        let path = "memory/USER.md"
        let settings = try await session.memoryPage(.user)
        let settingsRevision = try XCTUnwrap(settings.revision)
        let opened = try await session.systemFile(path)
        let revision = try XCTUnwrap(opened.revision)
        let saved = try await session.saveSystemFile(path, text: "First edit\n", modifiedAt: opened.modifiedAt, revision: revision)
        XCTAssertNotEqual(try XCTUnwrap(saved.revision), revision)
        do {
            // Pass the current time deliberately. Only the revision can reject this save.
            _ = try await session.saveSystemFile(path, text: "Stale edit", modifiedAt: saved.modifiedAt, revision: revision)
            XCTFail("Accepted an old revision")
        } catch {
            XCTAssertTrue(error.localizedDescription.contains("changed since"))
        }
        do {
            _ = try await session.setMemoryPage(.user, text: "Older draft", revision: settingsRevision)
            XCTFail("Settings overwrote a newer Library edit")
        } catch {
            XCTAssertTrue(error.localizedDescription.contains("changed since"))
        }
        let current = try await session.systemFile(path)
        XCTAssertEqual(current.text, saved.text)
    }

    func testHostChatStreamsAReply() async throws {
        let session = Session(credentials: server.hostCredentials)
        session.start()
        try await eventually(15, "connected") { session.isConnected }
        let main = try XCTUnwrap(session.mainChat)
        try await session.loadMessages(main.id)
        try await session.send("hello there", in: main.id)
        try await eventually(60, "reply") {
            session.messages[main.id]?.last.map { $0.author == .agent && $0.status == .complete } ?? false
        }
        XCTAssertEqual(session.messages[main.id]?.last?.text, "You said: hello there")
        XCTAssertTrue(session.thisDeviceIsHost)
        session.stop()
    }

    /// A hosted assistant going to sleep says so: the session lets the connection go and stays quiet
    /// (looking connected, no retries, which would wake the machine again), until the person does something.
    func testASleepingAssistantIsLeftAloneUntilThePersonDoesSomething() async throws {
        let session = Session(credentials: server.hostCredentials)
        session.hostedForTests = true
        var dials = 0
        let endpoint = try XCTUnwrap(server.hostCredentials.endpoints.first)
        session.dial = {
            dials += 1
            let c = Connection(endpoint: endpoint)
            try await c.open()
            return c
        }
        session.start()
        try await eventually(15, "connected") { session.state == .connected }
        let main = try XCTUnwrap(session.mainChat)

        server.sayGoodnight()
        try await eventually(5, "dozing") { session.state == .dozing }
        XCTAssertNil(session.connection)
        XCTAssertTrue(session.isConnected, "looks connected: no banner, the composer stays open")
        try await Task.sleep(nanoseconds: 3_500_000_000) // past the first backoff steps
        XCTAssertEqual(session.state, .dozing)
        XCTAssertEqual(dials, 1, "nothing retried")

        // Sending wakes it and waits for the connection instead of failing.
        try await session.send("are you there?", in: main.id)
        XCTAssertEqual(session.state, .connected)
        XCTAssertEqual(dials, 2)

        // Coming to the foreground (reconnect) wakes it too.
        server.sayGoodnight()
        try await eventually(5, "dozing again") { session.state == .dozing }
        session.reconnect()
        try await eventually(15, "connected again") { session.state == .connected }
        XCTAssertEqual(dials, 3)

        // Waking twice makes one connection.
        server.sayGoodnight()
        try await eventually(5, "dozing once more") { session.state == .dozing }
        session.wake()
        session.wake() // once
        try await eventually(15, "woken") { session.state == .connected }
        XCTAssertEqual(dials, 4)
        session.stop()
    }

    /// A Mac going to sleep says so: the session says the Mac is asleep at once, keeps trying, and a
    /// message waits for it instead of failing; connected again, it goes out and the sleep is over.
    func testAMacGoingToSleepIsSaidAtOnceAndRetriedUntilItWakes() async throws {
        let session = Session(credentials: server.hostCredentials)
        session.hostedForTests = false
        session.outboxTimeout = 0.5
        let endpoint = try XCTUnwrap(server.hostCredentials.endpoints.first)
        var asleep = false
        session.dial = {
            if asleep { throw ConnectionError.unreachable("asleep") }
            let c = Connection(endpoint: endpoint)
            try await c.open()
            return c
        }
        session.start()
        try await eventually(15, "connected") { session.state == .connected }
        let main = try XCTUnwrap(session.mainChat)

        asleep = true
        server.sayGoodnight()
        try await eventually(5, "asleep") { session.macAsleep }
        XCTAssertEqual(session.offlineShown.map(session.describe), Session.macAsleepText)
        session.enqueue("still there?", in: main.id)
        try await Task.sleep(nanoseconds: 2_000_000_000) // past the outbox's deadline and a few retries
        XCTAssertEqual(session.outbox[main.id]?.first?.isSending, true, "waits for the Mac, not Not delivered")

        asleep = false
        try await eventually(40, "awake and sent") { session.state == .connected && session.outbox[main.id]?.isEmpty != false }
        XCTAssertFalse(session.macAsleep)
        session.stop()
    }

    /// A slow wake never unpairs: the relay's timeout, busy and too_many are retried with the backoff; only
    /// a refused pass stops the loop.
    func testRetryableRefusalsAreRetriedAndARefusedPassStops() async throws {
        let session = Session(credentials: server.hostCredentials)
        var refusals = ["timeout", "busy", "too_many"]
        var dials = 0
        let endpoint = try XCTUnwrap(server.hostCredentials.endpoints.first)
        session.dial = {
            dials += 1
            if !refusals.isEmpty { throw Routing.connectionError(.refused(refusals.removeFirst())) }
            let c = Connection(endpoint: endpoint)
            try await c.open()
            return c
        }
        session.start()
        try await eventually(30, "connected after the retries") { session.state == .connected }
        XCTAssertEqual(dials, 4)

        let stopped = Session(credentials: server.hostCredentials)
        var tries = 0
        stopped.dial = {
            tries += 1
            throw Routing.connectionError(.refused("bad_pass"))
        }
        stopped.start()
        try await eventually(5, "unauthorized") { stopped.state == .offline(.unauthorized) }
        try await Task.sleep(nanoseconds: 2_500_000_000)
        XCTAssertEqual(tries, 1, "no more tries after a refused pass")
        session.stop()
        stopped.stop()
    }

    /// No TURN and STUN didn't connect: "try Wi-Fi", then the long wait (not the usual seconds); reconnecting
    /// (a network change, the app coming back) tries again at once.
    func testNoTurnWaitsLongAndANetworkChangeTriesAtOnce() async throws {
        let session = Session(credentials: server.hostCredentials)
        var dials = 0
        var noTurn = true
        var waits: [Int] = []
        session.noTurnDelay = { attempt in
            waits.append(attempt)
            return 3600
        }
        let endpoint = try XCTUnwrap(server.hostCredentials.endpoints.first)
        session.dial = {
            dials += 1
            if noTurn { throw Routing.connectionError(.noTurn) }
            let c = Connection(endpoint: endpoint)
            try await c.open()
            return c
        }
        session.start()
        try await eventually(5, "offline: try Wi-Fi") { session.state == .offline(.noTurn) }
        try await Task.sleep(nanoseconds: 2_500_000_000) // past the usual first backoff steps
        XCTAssertEqual(dials, 1, "it waits the long backoff")
        XCTAssertEqual(waits, [0])

        noTurn = false
        session.reconnect() // what a network change does
        try await eventually(15, "connected at once") { session.state == .connected }
        XCTAssertEqual(dials, 2)
        session.stop()
    }

    func testInterruptedFirstSyncStillLoadsMainChat() async throws {
        let session = Session(credentials: server.hostCredentials)
        defer { session.stop() }
        session.start()
        let deadline = Date().addingTimeInterval(10)
        while session.info == nil && Date() < deadline { await Task.yield() }
        XCTAssertNotNil(session.info)
        for _ in 0..<20 {
            try await Task.sleep(nanoseconds: 2_000_000)
            session.pause()
            session.resume()
        }
        try await eventually(15, "connected after interruptions") { session.isConnected }
        XCTAssertTrue(session.chats.contains { $0.id == server.info.mainChatId })
    }

    func testEachResumeRefreshesTheTranscriptAndActivity() async throws {
        let session = Session(credentials: server.hostCredentials)
        defer { session.stop() }
        var refreshes = 0
        session.reconcileActivities = { if $0 == nil { refreshes += 1 } }
        session.start()
        try await eventually(15, "connected") { session.isConnected }
        for _ in 0..<3 {
            let previous = session.transcriptRevision
            let count = refreshes
            session.pause()
            session.resume()
            try await eventually(15, "resumed") { session.isConnected }
            XCTAssertGreaterThan(session.transcriptRevision, previous)
            XCTAssertGreaterThan(refreshes, count)
        }
    }

    /// The app asks to reconnect on every foreground and network change, often while a connect is still under
    /// way: the superseded attempt must not clear the connection the newer one made.
    func testReconnectingWhileConnectingLeavesOneWorkingConnection() async throws {
        let session = Session(credentials: server.hostCredentials)
        session.start()
        for _ in 0..<5 {
            session.reconnect()
            try await Task.sleep(nanoseconds: 20_000_000)
        }
        try await eventually(15, "connected") { session.isConnected }
        try await Task.sleep(nanoseconds: 1_000_000_000) // let any superseded attempt finish
        XCTAssertTrue(session.isConnected, "state \(session.state)")
        XCTAssertNotNil(session.connection)
        _ = try await session.createChat(title: "after the reconnects")
        session.stop()
    }

    /// A reconnect reloads the chat's newest page; messages already here before it stay. Seen on the Mac: the
    /// list shrank from 53 to 50, and the chat, kept at its end, was left scrolled past its content (blank).
    func testReloadingALongChatNeverShrinksIt() async throws {
        let session = Session(credentials: server.hostCredentials)
        session.start()
        try await eventually(15, "connected") { session.isConnected }
        let chat = try await session.createChat(title: "Long")
        try await session.loadMessages(chat.id)
        for i in 1...27 {
            try await session.send("hello \(i)", in: chat.id)
            try await eventually(30, "reply \(i)") { (session.messages[chat.id] ?? []).filter { $0.author == .agent && $0.status == .complete }.count == i }
        }
        let before = session.messages[chat.id]!.map(\.id)
        XCTAssertEqual(before.count, 54)
        try await session.loadMessages(chat.id)
        XCTAssertEqual(session.messages[chat.id]!.map(\.id), before)
        session.stop()
    }

    /// Switching away from a chat and back while it answers reloads its messages mid-reply: the reply must
    /// keep growing, never shrink, lose text or show text twice.
    func testReloadingAChatMidReplyKeepsTheReplyWhole() async throws {
        let session = Session(credentials: server.hostCredentials)
        session.start()
        try await eventually(15, "connected") { session.isConnected }
        let chat = try await session.createChat(title: "Switching")
        try await session.loadMessages(chat.id)
        let words = (1...80).map { "word\($0)" }.joined(separator: " ")
        try await session.send("slow:\(words)", in: chat.id)
        var reply: Message? { session.messages[chat.id]?.last { $0.author == .agent } }
        var seen: [String] = []
        while reply?.status != .complete {
            try await session.loadMessages(chat.id)
            for _ in 0..<3 {
                if let r = reply { seen.append(r.text) }
                try await Task.sleep(nanoseconds: 10_000_000)
            }
        }
        XCTAssertEqual(reply?.text, words)
        XCTAssertEqual(session.messages[chat.id]?.filter { $0.author == .agent }.count, 1)
        XCTAssertGreaterThan(Set(seen).count, 5, "the reply should be seen streaming")
        for (a, b) in zip(seen, seen.dropFirst()) {
            XCTAssertTrue(b.hasPrefix(a), "the reply went from \"\(a)\" to \"\(b)\"")
        }
        XCTAssertTrue(seen.allSatisfy { words.hasPrefix($0) })
        session.stop()
    }

    /// While a device is away, a finished reply's streaming updates are collapsed out of the event log; the
    /// catch-up on reconnecting must still apply what's left, and live events after it.
    func testReconnectingCatchesUpPastCollapsedReplies() async throws {
        let session = Session(credentials: server.hostCredentials)
        session.start()
        try await eventually(15, "connected") { session.isConnected }
        let main = try XCTUnwrap(session.mainChat)
        try await session.loadMessages(main.id)
        session.stop()

        let other = Session(credentials: server.hostCredentials)
        other.start()
        try await eventually(15, "other connected") { other.isConnected }
        try await other.loadMessages(main.id)
        try await other.send("while you were away", in: main.id)
        try await eventually(60, "reply") { other.messages[main.id]?.last.map { $0.author == .agent && $0.status == .complete } ?? false }
        other.stop()

        session.start()
        try await eventually(30, "caught up") { session.messages[main.id]?.last?.text == "You said: while you were away" }
        try await session.send("and now", in: main.id)
        try await eventually(60, "live reply") { session.messages[main.id]?.last?.text == "You said: and now" && session.messages[main.id]?.last?.status == .complete }
        session.stop()
    }

    func testPhoneInvitesAnotherDeviceAndRetiresOnlyItsOwnPairing() async throws {
        let host = Session(credentials: server.hostCredentials)
        host.start()
        defer { host.stop() }
        try await eventually(15, "host connected") { host.isConnected }

        func pair(_ issuer: Session, _ name: String) async throws -> ServerCredentials {
            let code = try await issuer.createPairingCode()
            var payload = try PairingPayload(link: code.link)
            payload.addresses = [server.info.lanUrl]
            var credentials = try await Pairing.pair(payload, deviceName: name, platform: .iphone)
            credentials.addresses = [server.info.lanUrl]
            return credentials
        }

        let old = try await pair(host, "First phone")
        let phone = Session(credentials: old)
        phone.start()
        defer { phone.stop() }
        try await eventually(15, "phone authorized") { phone.canInviteHere }
        let other = try await pair(phone, "Second phone")
        let replacement = try await pair(host, "First phone")
        phone.stop()
        do { try await Session.retire(old) } catch ConnectionError.deviceRemoved {}
        try await eventually(10, "old device removed") { !host.devices.contains { $0.id == old.deviceId } }
        XCTAssertTrue(host.devices.contains { $0.id == other.deviceId })
        XCTAssertTrue(host.devices.contains { $0.id == replacement.deviceId })
    }

    func testPhonePairsOverLanWithPinnedCertificateAndSeesLiveUpdates() async throws {
        let host = Session(credentials: server.hostCredentials)
        host.start()
        try await eventually(15, "host connected") { host.isConnected }

        let code = try await host.createPairingCode()
        var payload = try PairingPayload(link: code.link)
        payload.addresses = [server.info.lanUrl] // the test server's LAN listener
        let steps = StepLog()
        let creds = try await Pairing.pair(payload, deviceName: "Test iPhone", platform: .iphone) { steps.add($0) }
        XCTAssertEqual(creds.serverId, server.info.serverId)
        // The steps the app shows, in order, straight to the server.
        XCTAssertEqual(steps.all, [.init(.reaching, viaRelay: false), .init(.verifying, viaRelay: false), .init(.pairing, viaRelay: false)])

        // Re-using the code says it's spent, and what to do.
        do {
            _ = try await Pairing.pair(payload, deviceName: "Again", platform: .iphone)
            XCTFail("code should be single use")
        } catch let e as PairingError {
            XCTAssertEqual(e, .codeSpent)
            XCTAssertTrue(e.localizedDescription.hasPrefix("This code expired or was already used. Show a new one"))
        }

        var phoneCreds = creds
        phoneCreds.addresses = [server.info.lanUrl]
        let phone = Session(credentials: phoneCreds)
        phone.start()
        try await eventually(15, "phone connected") { phone.isConnected }
        XCTAssertFalse(phone.thisDeviceIsHost)

        let chat = try await host.createChat(title: "Shared")
        try await phone.loadMessages(chat.id)
        try await host.send("from the Mac", in: chat.id)
        try await eventually(60, "phone sees the reply") {
            phone.messages[chat.id]?.last?.text == "You said: from the Mac" && phone.messages[chat.id]?.last?.status == .complete
        }
        try await eventually(10, "unread synced") { (phone.chats.first { $0.id == chat.id }?.unreadCount ?? 0) == 1 }
        await phone.markRead(chat.id)
        try await eventually(10, "read everywhere") { (host.chats.first { $0.id == chat.id }?.unreadCount ?? 1) == 0 }

        // Full access is Ask-only (decisions of 2026-11-15): one tap from any paired device, no passcode.
        try await phone.setFullAccess(true)
        try await phone.setFullAccess(false)

        // Removing the phone disconnects it with a distinct error, and it stops retrying.
        let phoneId = try XCTUnwrap(host.devices.first { $0.platform == .iphone }?.id)
        try await host.removeDevice(phoneId)
        try await eventually(10, "phone removed") { phone.state == .offline(.deviceRemoved) }
        host.stop()
        phone.stop()
    }

    /// The Mac app says its screen locked or unlocked; the iPhone's cards that need the Mac say "Unlock your Mac
    /// to continue" until it's unlocked. A lock while the Mac was away is said as it connects again.
    @MainActor
    func testTheMacsScreenLockReachesTheiPhone() async throws {
        let host = Session(credentials: server.hostCredentials)
        host.macHost = LockTestMacHost()
        host.screenLocked = true // locked before it connected
        host.start()
        try await eventually(15, "host connected") { host.isConnected }

        let code = try await host.createPairingCode()
        var payload = try PairingPayload(link: code.link)
        payload.addresses = [server.info.lanUrl]
        var creds = try await Pairing.pair(payload, deviceName: "Lock iPhone", platform: .iphone)
        creds.addresses = [server.info.lanUrl]
        let phone = Session(credentials: creds)
        phone.start()
        defer { phone.stop(); host.stop() }
        try await eventually(15, "phone connected") { phone.isConnected }
        try await eventually(10, "the phone hears it's locked") { phone.info?.macLocked == true }
        XCTAssertEqual(phone.unlockMacNote, "Unlock your Mac to continue.")
        XCTAssertNil(host.unlockMacNote, "the Mac itself shows no such line")

        host.screenLockChanged(false)
        try await eventually(10, "unlocked") { phone.info?.macLocked == nil }
        XCTAssertNil(phone.unlockMacNote)
        host.screenLockChanged(true)
        try await eventually(10, "locked again") { phone.unlockMacNote != nil }
        // Only a Mac running the Mac tools says it: the iPhone's own lock changes nothing.
        phone.screenLockChanged(false)
        try await Task.sleep(nanoseconds: 500_000_000)
        XCTAssertEqual(phone.info?.macLocked, true)
    }

    /// The Tracking, Library and check-in actions behind the Phase 2 screens.
    func testTrackingLibraryAndCheckInActions() async throws {
        let session = Session(credentials: server.hostCredentials)
        session.start()
        try await eventually(15, "connected") { session.isConnected }
        let main = try XCTUnwrap(session.mainChat)

        // Tracking: the agent adds an item; the user snoozes, ticks, unticks and dismisses it.
        try await session.send("track:Renew car insurance", in: main.id)
        try await eventually(60, "tracking item") { session.trackingItems.contains { $0.title == "Renew car insurance" } }
        let item = try XCTUnwrap(session.trackingItems.first { $0.title == "Renew car insurance" })
        XCTAssertEqual(item.chatId, main.id)
        let tomorrow = Date().addingTimeInterval(86_400)
        try await session.snoozeTracking(item.id, until: tomorrow)
        XCTAssertEqual(session.trackingItems.first { $0.id == item.id }?.snoozedUntil, Int64(tomorrow.timeIntervalSince1970 * 1000))
        try await session.setTrackingDone(item.id, done: true)
        XCTAssertEqual(session.trackingItems.first { $0.id == item.id }?.state, .done)
        try await session.setTrackingDone(item.id, done: false)
        XCTAssertEqual(session.trackingItems.first { $0.id == item.id }?.state, .open)
        try await session.dismissTracking(item.id)
        XCTAssertEqual(session.trackingItems.first { $0.id == item.id }?.state, .dismissed)

        // Library: a file the agent wrote in a subfolder (its id has a slash) downloads and deletes.
        try await session.loadMessages(main.id)
        let revision = session.libraryRevision
        // The command's own reply, after the command: a reply that writes a file is followed by a card (so not the
        // last message), and the tracking step above left a "Tool said" reply too (so not just any).
        let command = "run:mkdir -p reports && printf 'Q3 numbers' > reports/q3.md"
        try await session.send(command, in: main.id)
        try await eventually(60, "the command's result") {
            let messages = session.messages[main.id] ?? []
            guard let sent = messages.lastIndex(where: { $0.text == command }) else { return false }
            return messages[(sent + 1)...].contains { $0.text.contains("Tool said") && $0.status == .complete }
        }
        try await eventually(60, "library change") { session.libraryRevision > revision }
        let files = try await session.library()
        let file = try XCTUnwrap(files.first { $0.id == "ws:reports/q3.md" })
        let url = try await session.downloadLibraryItem(file)
        XCTAssertEqual(url.lastPathComponent, "q3.md")
        XCTAssertEqual(try String(contentsOf: url, encoding: .utf8), "Q3 numbers")
        // A name with a path in it (a hostile server's) keeps only its last part; a dotfile name loses its dot.
        var hostile = file
        let escaped = "escaped-\(UUID().uuidString).txt"
        hostile.name = "../../\(escaped)"
        let kept = try await session.downloadLibraryItem(hostile)
        XCTAssertEqual(kept.lastPathComponent, escaped)
        XCTAssertEqual(kept.deletingLastPathComponent().deletingLastPathComponent().path,
                       FileManager.default.temporaryDirectory.appendingPathComponent("KrewBot-library").standardizedFileURL.path)
        XCTAssertFalse(FileManager.default.fileExists(atPath: FileManager.default.temporaryDirectory.appendingPathComponent(escaped).path))
        hostile.name = ".zshrc"
        let undotted = try await session.downloadLibraryItem(hostile)
        XCTAssertEqual(undotted.lastPathComponent, "zshrc")
        XCTAssertEqual(undotted.deletingLastPathComponent().deletingLastPathComponent().path,
                       kept.deletingLastPathComponent().deletingLastPathComponent().path)
        try await session.deleteLibraryItem(file.id)
        let after = try await session.library()
        XCTAssertFalse(after.contains { $0.id == file.id })

        // Check-in settings.
        try await session.setCheckIn(everyHours: 3)
        XCTAssertEqual(session.info?.checkIn.everyHours, 3)
        session.stop()
    }

    func testWrongPinnedCertificateIsRefused() async throws {
        let creds = ServerCredentials(serverId: server.info.serverId, name: "x", token: server.info.hostToken, addresses: [server.info.lanUrl], fingerprint: String(repeating: "0", count: 64))
        let session = Session(credentials: creds)
        session.start()
        try await eventually(15, "refused") { session.state == .offline(.certificateMismatch) }
        session.stop()
    }

    func testApprovalCardFlow() async throws {
        let session = Session(credentials: server.hostCredentials)
        session.start()
        try await eventually(15, "connected") { session.isConnected }
        let chat = try await session.createChat(title: "Approvals")
        try await session.loadMessages(chat.id)
        try await session.send("run:git push origin main", in: chat.id)
        try await eventually(60, "pending approval") { !session.pendingApprovals.isEmpty }
        let approval = try XCTUnwrap(session.pendingApprovals.first)
        XCTAssertEqual(approval.action, "git push origin main")
        try await eventually(30, "tool row awaiting approval") {
            session.messages[chat.id]?.contains { m in
                m.parts.contains { if case .tool(let t) = $0 { return t.status == .awaitingApproval && t.approvalId == approval.id }; return false }
            } ?? false
        }
        let replies = session.messages[chat.id]?.filter { $0.author == .agent }.count ?? 0
        try await session.decide(approval.id, approve: true)
        // The agent is told to go ahead and answers; the note telling it isn't shown in the chat.
        try await eventually(60, "the agent acts on the approval") {
            let agent = session.messages[chat.id]?.filter { $0.author == .agent } ?? []
            return agent.count > replies && agent.last?.status == .complete
        }
        try await session.loadMessages(chat.id)
        XCTAssertFalse(session.messages[chat.id]?.contains { $0.author == .system } ?? true)
        session.stop()
    }

    func testAttachmentUploadAndDownload() async throws {
        let session = Session(credentials: server.hostCredentials)
        session.start()
        try await eventually(15, "connected") { session.isConnected }
        let data = Data("hello file".utf8)
        let a = try await session.upload(data: data, name: "notes.txt", mime: "text/plain")
        XCTAssertEqual(a.kind, .file)
        let fetched = try await session.fetchAttachment(a.id)
        XCTAssertEqual(fetched, data)
        session.stop()
    }

    func testOfflineCacheIsReadable() async throws {
        let dir = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        let session = Session(credentials: server.hostCredentials, cacheDirectory: dir)
        session.start()
        try await eventually(15, "connected") { session.isConnected }
        let main = try XCTUnwrap(session.mainChat)
        try await session.loadMessages(main.id)
        try await session.send("cache me", in: main.id)
        try await eventually(60, "reply") { session.messages[main.id]?.last?.status == .complete && session.messages[main.id]?.last?.author == .agent }
        try await Task.sleep(nanoseconds: 2_500_000_000) // cache writes are debounced
        session.stop()
        server.stop()

        let offline = Session(credentials: server.hostCredentials, cacheDirectory: dir)
        XCTAssertEqual(offline.messages[main.id]?.last?.text, "You said: cache me")
        XCTAssertNotNil(offline.mainChat)
    }
}

/// Pairing steps as they're reported (from any thread).
final class StepLog: @unchecked Sendable {
    private let lock = NSLock()
    private var steps: [PairingProgress] = []
    func add(_ p: PairingProgress) { lock.withLock { steps.append(p) } }
    var all: [PairingProgress] { lock.withLock { steps } }
}

/// A Mac app's tools for the locked-Mac test: none run.
@MainActor
final class LockTestMacHost: MacHost {
    var availableTools: [String] { [] }
    var messagesReadable: Bool { false }
    func run(tool: String, args: [String: JSONValue]) async -> MacToolResult { MacToolResult(text: "no", isError: true) }
    func enableMessages() async throws {}
    func readCookies(from browser: CookieBrowser, site: String?) async throws -> [Cookie] { [] }
}
