// End to end through the relay: a real relay and a real server from this repo linked to it (the harness
// serve-for-relay-clients.ts, kept with the relay's end-to-end tests outside this repo: CLOUD_DIR, default a
// checkout next to this one, which also needs the relay's, RELAY_DIR), and this package's RelayClient over a real
// WebRTC data channel, then a Session paired from a link and running over it. Skipped without bun or those checkouts.
import XCTest
@testable import LocalMuseCore

struct RelayServerInfo: Decodable {
    struct Ticket: Decodable { let ticket: String; let secret: String }
    let relayUrl: String
    let relayIdleMs: Int
    let aid: String
    let assistantJwk: PublicJWK
    let tickets: [Ticket]
    /// Pairing links with both routes (the server is registered with the relay), and its LAN address.
    let bothLinks: [String]
    let lanUrl: String
    let mainChatId: String
    /// With `--attest` and the cloud's checkout: the hosted assistant the real admin made, on a KrewBot account (its
    /// owner hash), and its key when the harness gives it.
    let hostedAid: String?
    let hostedOh: String?
    let hostedJwk: PublicJWK?
    /// The account's Apple ID, and the cloud's accounts service it signs in at (the account's voucher, D115).
    let hostedSub: String?
    let accountsUrl: String?
}

final class RelayServer {
    let process = Process()
    let info: RelayServerInfo
    private let stdin = Pipe()
    private let out = Pipe()
    /// What the server printed after its first line.
    private var rest = Data()
    /// One question on stdin at a time, so each answer is its question's.
    private let lock = NSLock()

    /// `arguments`: `--attest` for a relay that attests devices, with stand-ins for Apple (RelayAttestTests).
    init(arguments: [String] = []) throws {
        let repo = URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
            .deletingLastPathComponent().deletingLastPathComponent()
        let bun = ["\(NSHomeDirectory())/.bun/bin/bun", "/opt/homebrew/bin/bun", "/usr/local/bin/bun"]
            .first { FileManager.default.isExecutableFile(atPath: $0) }
        guard let bun else { throw XCTSkip("bun not installed") }
        let env = ProcessInfo.processInfo.environment
        let harnessDir = URL(fileURLWithPath: env["CLOUD_DIR"]
            ?? repo.deletingLastPathComponent().appendingPathComponent("localmuse-cloud").path)
        let harness = harnessDir.appendingPathComponent("product-e2e/serve-for-relay-clients.ts")
        guard FileManager.default.fileExists(atPath: harness.path) else {
            throw XCTSkip("no relay test harness at \(harness.path) (CLOUD_DIR)")
        }
        process.executableURL = URL(fileURLWithPath: bun)
        process.arguments = [harness.path] + arguments
        process.currentDirectoryURL = harnessDir
        process.environment = env.merging(["LOCALMUSE_DIR": repo.path]) { _, new in new }
        process.standardOutput = out
        process.standardInput = stdin
        process.standardError = FileHandle.nullDevice
        try process.run()
        var buffer = Data()
        let deadline = Date().addingTimeInterval(60)
        func jsonLine() -> Data? {
            var lines = buffer.split(separator: UInt8(ascii: "\n"), omittingEmptySubsequences: false)
            lines.removeLast()
            return lines.first { $0.first == UInt8(ascii: "{") }.map { Data($0) }
        }
        var line = jsonLine()
        while line == nil {
            if !process.isRunning {
                if process.terminationStatus == 3 { throw XCTSkip("no relay checkout (RELAY_DIR) for the harness") }
                throw NSError(domain: "RelayServer", code: 1, userInfo: [NSLocalizedDescriptionKey: "server exited"])
            }
            guard Date() < deadline else { throw NSError(domain: "RelayServer", code: 1, userInfo: [NSLocalizedDescriptionKey: "server didn't start"]) }
            let chunk = out.fileHandleForReading.availableData
            if chunk.isEmpty { Thread.sleep(forTimeInterval: 0.05) }
            buffer.append(chunk)
            line = jsonLine()
        }
        info = try JSONDecoder().decode(RelayServerInfo.self, from: line!)
        if let end = buffer.firstIndex(of: UInt8(ascii: "\n")) { rest = buffer[(end + 1)...] }
    }

    /// A pass the assistant signed for `did`, expiring at `exp` (seconds): an expired one, for D1.
    func pass(did: String, exp: Double) throws -> String {
        struct Answer: Decodable { let pass: String }
        lock.lock()
        defer { lock.unlock() }
        stdin.fileHandleForWriting.write(Data("pass \(did) \(Int(exp))\n".utf8))
        return try next(Answer.self, "no pass").pass
    }

    /// A stand-in command (serve-for-relay-clients.ts `--attest`): its answer, or its error as a thrown one.
    func ask(_ cmd: String, _ args: [String: String] = [:]) throws -> JSONValue {
        struct Answer: Decodable { let answer: JSONValue?; let answerError: String? }
        lock.lock()
        defer { lock.unlock() }
        var line = try JSONEncoder().encode(args.merging(["cmd": cmd]) { a, _ in a })
        line.append(UInt8(ascii: "\n"))
        stdin.fileHandleForWriting.write(line)
        let a = try next(Answer.self, "no answer to \(cmd)", where: { $0.answer != nil || $0.answerError != nil })
        if let e = a.answerError { throw NSError(domain: "RelayServer", code: 3, userInfo: [NSLocalizedDescriptionKey: "\(cmd): \(e)"]) }
        return a.answer!
    }

    /// The same off the caller's thread (it waits on the process's output).
    func ask(_ cmd: String, _ args: [String: String] = [:]) async throws -> JSONValue {
        try await withCheckedThrowingContinuation { cont in
            DispatchQueue.global().async { cont.resume(with: Result { try self.ask(cmd, args) }) }
        }
    }

    /// The next output line that decodes as `T` (and passes `ok`), skipping the server's log lines.
    private func next<T: Decodable>(_: T.Type, _ what: String, where ok: (T) -> Bool = { _ in true }) throws -> T {
        let deadline = Date().addingTimeInterval(20)
        while true {
            while let end = rest.firstIndex(of: UInt8(ascii: "\n")) {
                let line = Data(rest[rest.startIndex..<end])
                rest = Data(rest[(end + 1)...])
                if let a = try? JSONDecoder().decode(T.self, from: line), ok(a) { return a }
            }
            guard Date() < deadline else { throw NSError(domain: "RelayServer", code: 2, userInfo: [NSLocalizedDescriptionKey: what]) }
            let chunk = out.fileHandleForReading.availableData
            if chunk.isEmpty { Thread.sleep(forTimeInterval: 0.05) }
            rest.append(chunk)
        }
    }

    func stop() {
        guard process.isRunning else { return }
        process.terminate()
        process.waitUntilExit()
    }
}

final class RelayIntegrationTests: XCTestCase {
    var server: RelayServer!

    override func setUp() async throws {
        server = try RelayServer()
    }

    override func tearDown() async throws {
        server?.stop()
    }

    func link(ticket: RelayServerInfo.Ticket, secret: String? = nil) throws -> RelayPairingLink {
        try RelayPairingLink(link: linkString(ticket: ticket, secret: secret))
    }

    /// The link as a QR code carries it.
    func linkString(ticket: RelayServerInfo.Ticket, secret: String? = nil) throws -> String {
        var c = URLComponents(string: "krewbot://pair")!
        c.queryItems = [
            URLQueryItem(name: "a", value: server.info.aid),
            URLQueryItem(name: "k", value: try JSONEncoder().encode(server.info.assistantJwk).base64URL),
            URLQueryItem(name: "t", value: ticket.ticket),
            URLQueryItem(name: "s", value: secret ?? ticket.secret),
            URLQueryItem(name: "r", value: server.info.relayUrl),
        ]
        return c.string!
    }

    func testPairsChatsAndComesBackWithItsPass() async throws {
        let hello = RelayHello(name: "Swift iPhone", platform: .iphone)
        let client = RelayClient(identity: try DeviceIdentity.ephemeral())
        let (creds, first) = try await client.pair(link(ticket: server.info.tickets[0]), hello: hello)
        XCTAssertEqual(creds.aid, server.info.aid)
        XCTAssertFalse(creds.pass.isEmpty)

        // The app's RPC over the data channel.
        let chats: JSONValue = try await first.call("chats.list", as: JSONValue.self)
        guard case .object(let o) = chats, case .array(let list)? = o["chats"] else { return XCTFail("no chats: \(chats)") }
        XCTAssertFalse(list.isEmpty)
        first.close()

        // The ticket was single use; the pass brings the same device back.
        let stranger = RelayClient(identity: try DeviceIdentity.ephemeral())
        do {
            _ = try await stranger.pair(link(ticket: server.info.tickets[0]), hello: hello)
            XCTFail("a spent ticket let a stranger in")
        } catch let e as RelayError { XCTAssertEqual(e, .refused("rejected")) } // spent: the relay refuses it
        let again = try await client.connect(creds, hello: hello)
        XCTAssertTrue(again.isRelayed)
        XCTAssertNil(again.endpoint)
        _ = try await again.call("chats.list", as: JSONValue.self)
        again.close()
    }

    func testAConnectedChannelOutlivesTheRelaysIdleTime() async throws {
        let client = RelayClient(identity: try DeviceIdentity.ephemeral())
        let (_, conn) = try await client.pair(link(ticket: server.info.tickets[0]), hello: RelayHello(name: "Swift iPhone", platform: .iphone))
        // Nothing on the channel, past the relay's idle time: the relay let go of the session once it was connected.
        try await Task.sleep(nanoseconds: UInt64(server.info.relayIdleMs) * 2_500_000)
        XCTAssertFalse(conn.isClosed)
        _ = try await conn.call("chats.list", as: JSONValue.self)
        conn.close()
    }

    /// Waits (up to 30 s) for the session to get to `want`.
    @MainActor
    func wait(_ session: Session, until want: @MainActor (Session) -> Bool, _ what: String) async throws {
        let deadline = Date().addingTimeInterval(30)
        while !want(session) {
            if Date() > deadline { return XCTFail("timed out waiting for \(what) (state \(session.state))") }
            try await Task.sleep(nanoseconds: 50_000_000)
        }
    }

    /// One QR, both routes: at home the device pairs directly and gets its pass with its token, so the relay
    /// lets it in as the same device; with no address answering it pairs through the relay instead, and the
    /// QR's code goes with the ticket.
    func testOneQRWithBothRoutesPairsDirectlyOrThroughTheRelay() async throws {
        // A Mac, so it can make the next pairing code: pairing spends every open code (S4).
        let hello = RelayHello(name: "Home Mac", platform: .mac)
        let identity = try DeviceIdentity.ephemeral()
        let client = RelayClient(identity: identity)
        guard case .direct(var home) = try PairingLink(link: server.info.bothLinks[0]) else { return XCTFail("not a direct link") }
        XCTAssertEqual(home.relay?.aid, server.info.aid)
        home.addresses = [server.info.lanUrl]
        let creds = try await Pairing.pair(home, deviceName: hello.name, platform: hello.platform, identity: identity, relayClient: client)
        XCTAssertFalse(creds.token.isEmpty)
        XCTAssertFalse(creds.relayOnly)
        XCTAssertEqual(creds.relay?.aid, server.info.aid)
        XCTAssertEqual(creds.relay?.deviceId, creds.deviceId)
        let away = try await client.connect(creds.relay!, hello: hello)
        let info = try await away.serverInfo()
        XCTAssertEqual(info.serverId, creds.serverId)
        // Adding a device from another device is critical: it takes the passcode.
        _ = try await away.setPasscode("2468", current: nil)
        let fresh = try await away.createPairingCode(passcode: "2468").link
        away.close()

        // The other code open when this device paired went with it, ticket and all (S4).
        guard case .direct(var stale) = try PairingLink(link: server.info.bothLinks[1]) else { return XCTFail("not a direct link") }
        stale.addresses = [server.info.lanUrl]
        do {
            _ = try await Pairing.pair(stale, deviceName: "Late iPhone", platform: .iphone)
            XCTFail("an open code outlived a pairing")
        } catch let e as PairingError {
            XCTAssertEqual(e, .codeSpent)
        }

        guard case .direct(var out) = try PairingLink(link: fresh) else { return XCTFail("not a direct link") }
        XCTAssertNotNil(out.relay)
        out.addresses = ["wss://127.0.0.1:9"] // not at home: nothing answers
        let other = try DeviceIdentity.ephemeral()
        let viaRelay = try await Pairing.pair(out, deviceName: "Away iPhone", platform: .iphone, identity: other,
                                              relayClient: RelayClient(identity: other))
        XCTAssertTrue(viaRelay.relayOnly)
        XCTAssertNotEqual(viaRelay.deviceId, creds.deviceId)
        out.addresses = [server.info.lanUrl]
        do {
            _ = try await Pairing.pair(out, deviceName: "Copier", platform: .iphone)
            XCTFail("the code went with the ticket")
        } catch let e as PairingError {
            XCTAssertEqual(e, .codeSpent)
        }
    }

    /// A device paired directly with no relay route (before its server joined the relay) enrolls quietly on its
    /// next direct connection, keeps the route in its credentials, and can then come in through the relay.
    @MainActor
    func testADevicePairedBeforeTheRelayEnrollsOnConnectAndKeepsTheRoute() async throws {
        let hello = RelayHello(name: "Early iPhone", platform: .iphone)
        guard case .direct(var home) = try PairingLink(link: server.info.bothLinks[0]) else { return XCTFail("not a direct link") }
        home.addresses = [server.info.lanUrl]
        home.relay = nil // as a QR from before the server joined the relay
        let creds = try await Pairing.pair(home, deviceName: hello.name, platform: hello.platform)
        XCTAssertNil(creds.relay)

        let identity = try DeviceIdentity.ephemeral()
        let client = RelayClient(identity: identity)
        let session = Session(credentials: creds)
        session.relayClient = client
        session.relayHello = hello
        session.start()
        defer { session.stop() }
        try await wait(session, until: { $0.state == .connected }, "connected directly")
        XCTAssertFalse(session.connection?.isRelayed ?? true)
        try await wait(session, until: { $0.credentials.relay != nil }, "enrolled")
        let route = try XCTUnwrap(session.credentials.relay)
        XCTAssertEqual(route.aid, server.info.aid)
        XCTAssertEqual(route.assistantKey, server.info.assistantJwk)
        XCTAssertEqual(route.deviceId, creds.deviceId)
        XCTAssertEqual(route.relayURL.absoluteString, server.info.relayUrl)
        XCTAssertEqual(session.credentials.token, creds.token, "the direct route stays")
        // Settings → Devices: this device is ready for away from home.
        try await wait(session, until: { $0.devices.first { $0.id == creds.deviceId }?.relay == true }, "the device list says so")

        // Away from home: the saved route works, as this device.
        let away = try await client.connect(route, hello: hello)
        defer { away.close() }
        XCTAssertTrue(away.isRelayed)
        let info = try await away.serverInfo()
        XCTAssertEqual(info.serverId, creds.serverId)
    }

    @MainActor
    func testASessionPairedFromALinkRunsOverTheRelayAndCatchesUpAfterADrop() async throws {
        let hello = RelayHello(name: "Swift iPhone", platform: .iphone)
        let client = RelayClient(identity: try DeviceIdentity.ephemeral())
        // Pair from the link as the apps do (pasted, scanned or opened), with the steps they show.
        let steps = StepLog()
        let ticketLink = try linkString(ticket: server.info.tickets[0])
        let creds = try await Pairing.pair(try PairingLink(link: ticketLink), deviceName: hello.name,
                                           platform: hello.platform, relayClient: client) { steps.add($0) }
        XCTAssertEqual(steps.all, [.init(.reaching, viaRelay: true), .init(.verifying, viaRelay: true), .init(.pairing, viaRelay: true)])
        // The same ticket again: spent, said with what to do (not the relay's code).
        do {
            _ = try await Pairing.pair(try PairingLink(link: ticketLink), deviceName: "Copier", platform: .iphone,
                                       relayClient: RelayClient(identity: try DeviceIdentity.ephemeral()))
            XCTFail("a spent ticket paired")
        } catch let e as PairingError {
            XCTAssertEqual(e, .codeSpent)
        }
        XCTAssertTrue(creds.relayOnly)
        XCTAssertEqual(creds.relay?.aid, server.info.aid)
        XCTAssertFalse(creds.serverId.isEmpty)

        let session = Session(credentials: creds)
        session.relayClient = client
        session.relayHello = hello
        try await Task.sleep(nanoseconds: 1_100_000_000) // so the pass this connection brings is a newer one
        session.start()
        defer { session.stop() }
        try await wait(session, until: { $0.state == .connected }, "connected")
        // The pass is renewed on every connection, and the session keeps the new one (else it runs out in 30 days).
        XCTAssertNotEqual(session.credentials.relay?.pass, creds.relay?.pass)
        XCTAssertEqual(session.credentials.relay?.pass, session.connection?.relayPass)
        XCTAssertEqual(session.info?.serverId, creds.serverId)
        XCTAssertTrue(session.connection?.isRelayed ?? false)
        let made = try await session.createChat(title: "made from Swift")
        try await wait(session, until: { $0.chats.contains { $0.id == made.id } }, "the new chat's event")

        // Another device, ready to change something while this one is away.
        let other = RelayClient(identity: try DeviceIdentity.ephemeral())
        let (_, otherConn) = try await other.pair(link(ticket: server.info.tickets[1]), hello: RelayHello(name: "Swift Mac", platform: .mac))
        defer { otherConn.close() }

        // The channel drops; the other device acts before the session is back (it waits a second first).
        let dropped = try XCTUnwrap(session.connection)
        dropped.close()
        _ = try await otherConn.call("chats.create", ["title": "made while away"], as: JSONValue.self)

        // The session reconnects by itself, over the relay, and catches up (sync.since).
        try await wait(session, until: { $0.state == .connected && $0.connection !== dropped && $0.connection != nil }, "reconnected")
        XCTAssertTrue(session.connection?.isRelayed ?? false)
        try await wait(session, until: { $0.chats.contains { $0.title == "made while away" } }, "the chat made while away")
        // And it works as before.
        _ = try await session.createChat(title: "after the drop")

        // A reply bigger than one WebRTC message (256 KiB) comes in pieces: three ~100 KB messages, then the chat
        // loaded again in one reply of over 300 KB.
        let main = try XCTUnwrap(session.mainChat)
        let long = String(repeating: "ä long message ", count: 6_300) // ~100 KB
        for n in 1...3 { try await session.send("\(n) \(long)", in: main.id) }
        try await session.loadMessages(main.id)
        let mine = session.messages[main.id]?.filter { $0.author == .user && $0.text.hasSuffix(long) }
        XCTAssertEqual(mine?.count, 3)
        XCTAssertTrue(session.connection?.isRelayed ?? false)
    }

    /// D1: a relay-only device unopened past its pass's 30 days still connects (the pass expired within its
    /// grace), renews the pass before anything else, and carries on as usual; the person sees nothing. Past the
    /// grace it's "pair again".
    @MainActor
    func testAnExpiredPassConnectsRenewsItselfFirstAndCarriesOn() async throws {
        let hello = RelayHello(name: "Long-away iPhone", platform: .iphone)
        let client = RelayClient(identity: try DeviceIdentity.ephemeral())
        let paired = try await Pairing.pair(try PairingLink(link: try linkString(ticket: server.info.tickets[0])), deviceName: hello.name,
                                            platform: hello.platform, relayClient: client)
        let now = Date().timeIntervalSince1970
        var creds = paired
        let expired = try server.pass(did: client.identity.did, exp: now - 40 * 86400)
        creds.relay?.pass = expired
        XCTAssertTrue(creds.relay?.passExpired() ?? false)

        // Straight through RelayClient: in, the same pass back, and nothing but relay.enroll is served.
        let raw = try await client.connect(try XCTUnwrap(creds.relay), hello: hello)
        XCTAssertEqual(raw.relayPass, expired, "the hello renews nothing")
        do {
            _ = try await raw.serverInfo()
            XCTFail("served with an expired pass")
        } catch let ConnectionError.rpc(code, _) {
            XCTAssertEqual(code, RelayPassErrors.expired)
        }
        raw.close()

        // The Session renews first and goes on as usual.
        let session = Session(credentials: creds)
        session.relayClient = client
        session.relayHello = hello
        session.start()
        defer { session.stop() }
        try await wait(session, until: { $0.state == .connected }, "connected")
        let renewed = try XCTUnwrap(session.credentials.relay)
        XCTAssertNotEqual(renewed.pass, expired)
        XCTAssertFalse(renewed.passNeedsRenewal())
        XCTAssertEqual(session.info?.serverId, paired.serverId)
        let made = try await session.createChat(title: "back after a long time")
        try await wait(session, until: { $0.chats.contains { $0.id == made.id } }, "the new chat's event")
        session.stop()

        // Past the grace (180 days): pair again.
        var old = creds
        old.relay?.pass = try server.pass(did: client.identity.did, exp: now - 181 * 86400)
        let gone = Session(credentials: old)
        gone.relayClient = client
        gone.relayHello = hello
        gone.start()
        defer { gone.stop() }
        try await wait(gone, until: { if case .offline(let e) = $0.state { return e.needsPairing } else { return false } }, "pair again")
    }

    /// Files through the relay (ChannelFiles): a relay-only Session uploads a photo, sees it back as an
    /// attachment and as a Library file, and gets the HTTP route's errors.
    @MainActor
    func testARelayOnlySessionUploadsAndDownloadsFilesOnTheChannel() async throws {
        let hello = RelayHello(name: "Swift iPhone", platform: .iphone)
        let client = RelayClient(identity: try DeviceIdentity.ephemeral())
        let creds = try await Pairing.pair(try PairingLink(link: linkString(ticket: server.info.tickets[0])), deviceName: hello.name,
                                           platform: hello.platform, relayClient: client)
        XCTAssertTrue(creds.relayOnly)
        let session = Session(credentials: creds)
        session.relayClient = client
        session.relayHello = hello
        session.start()
        defer { session.stop() }
        try await wait(session, until: { $0.state == .connected }, "connected")

        // Several MB: many chunks, past the backpressure's high-water mark.
        let photo = Data((0..<(3 * 1024 * 1024 + 77)).map { UInt8(truncatingIfNeeded: $0 &* 31 &+ 7) })
        let a = try await session.upload(data: photo, name: "Photo.jpg", mime: "image/jpeg")
        XCTAssertEqual(a.name, "Photo.jpg")
        XCTAssertEqual(a.size, photo.count)
        XCTAssertEqual(a.kind, .image)
        let back = try await session.fetchAttachment(a.id)
        XCTAssertEqual(back, photo)

        let items = try await session.library()
        let item = try XCTUnwrap(items.first { $0.id == "att:\(a.id)" })
        let url = try await session.downloadLibraryItem(item)
        XCTAssertEqual(try Data(contentsOf: url), photo)

        do {
            _ = try await session.fetchAttachment("nope")
            XCTFail("no error")
        } catch let e as ConnectionError { XCTAssertEqual(e, .rpc(code: 404, message: "Attachment not found")) }
        do {
            _ = try await session.upload(data: Data(), name: "empty.txt", mime: "text/plain")
            XCTFail("no error")
        } catch let e as ConnectionError { XCTAssertEqual(e, .rpc(code: 400, message: "The file is empty")) }
        // The RPC carried on beside the transfers.
        _ = try await session.createChat(title: "after files")
    }

    /// Both ends ping on a quiet channel, so it outlives the silence limit (15 s) with nothing else said.
    @MainActor
    func testAQuietChannelStaysUpPastTheSilenceLimit() async throws {
        let hello = RelayHello(name: "Swift iPhone", platform: .iphone)
        let client = RelayClient(identity: try DeviceIdentity.ephemeral())
        let creds = try await Pairing.pair(try PairingLink(link: linkString(ticket: server.info.tickets[0])), deviceName: hello.name,
                                           platform: hello.platform, relayClient: client)
        let session = Session(credentials: creds)
        session.relayClient = client
        session.relayHello = hello
        session.start()
        defer { session.stop() }
        try await wait(session, until: { $0.state == .connected }, "connected")
        let first = try XCTUnwrap(session.connection)
        try await Task.sleep(nanoseconds: UInt64((RelayChannel.silentAfter + 3) * 1_000_000_000))
        XCTAssertTrue(session.connection === first, "the quiet channel was let go")
        _ = try await session.createChat(title: "still here")
    }

    @MainActor
    func testWhenTheDirectAddressDoesNotAnswerTheSessionUsesTheRelay() async throws {
        let hello = RelayHello(name: "Swift Mac", platform: .mac)
        let client = RelayClient(identity: try DeviceIdentity.ephemeral())
        var creds = try await Pairing.pair(try PairingLink(link: linkString(ticket: server.info.tickets[0])), deviceName: hello.name,
                                           platform: hello.platform, relayClient: client)
        // As if this device also had a direct route that's down (nothing listens on port 9).
        creds.token = "not-a-token"
        creds.addresses = ["ws://127.0.0.1:9"]
        XCTAssertFalse(creds.relayOnly)
        let session = Session(credentials: creds)
        session.relayClient = client
        session.relayHello = hello
        session.start()
        defer { session.stop() }
        try await wait(session, until: { $0.state == .connected }, "connected")
        XCTAssertTrue(session.connection?.isRelayed ?? false)
    }

    func testATicketWithTheWrongSecretIsRefused() async throws {
        let client = RelayClient(identity: try DeviceIdentity.ephemeral())
        do {
            _ = try await client.pair(link(ticket: server.info.tickets[1], secret: "not-the-secret"),
                                      hello: RelayHello(name: "Swift iPhone", platform: .iphone))
            XCTFail("paired with the wrong secret")
        } catch let e as RelayError {
            XCTAssertEqual(e, .refused("bad_secret")) // said on the channel, not just a close
            XCTAssertEqual(Routing.connectionError(e), .unauthorized)
        }
        // A channel that just closes before the pass is a drop, retried, never "pair again".
        XCTAssertEqual(Routing.connectionError(.closed("the channel closed before the pass")),
                       .relayUnreachable(RelayError.closed("the channel closed before the pass").localizedDescription))
    }

    /// A Mac's watch on the real relay (decision of 2026-11-12, "relay watch"): the assistant's link is up, so
    /// the relay says awake. Skipped when the localmuse-relay checkout doesn't do watches yet.
    func testAWatchHearsTheAssistantIsUp() async throws {
        let client = RelayClient(identity: try DeviceIdentity.ephemeral())
        let (creds, first) = try await client.pair(link(ticket: server.info.tickets[0]), hello: RelayHello(name: "Swift Mac", platform: .mac))
        first.close()
        let watched = Flag()
        let end = await withTaskGroup(of: RelayWatchEnd.self) { group in
            group.addTask { await client.watch(creds) { watched.set() } }
            group.addTask {
                try? await Task.sleep(nanoseconds: 10_000_000_000)
                return .dropped("timed out")
            }
            let first = await group.next()!
            group.cancelAll()
            return first
        }
        if end == .refused("bad_message") || end == .refused("unsupported_version") {
            throw XCTSkip("this localmuse-relay checkout doesn't do watches yet")
        }
        XCTAssertEqual(end, .awake)
        XCTAssertTrue(watched.value, "watching came first")
    }
}
