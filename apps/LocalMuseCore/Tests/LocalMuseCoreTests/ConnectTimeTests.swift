#if os(macOS)
// How long a connect takes away from home, and how soon a waiting message goes out after it, over real sockets.
import Network
import XCTest
@testable import LocalMuseCore

/// A home address as seen from elsewhere: it takes the connection and never says a word.
private final class SilentAddress {
    let listener: NWListener
    private var held: [NWConnection] = []

    init() async throws {
        listener = try NWListener(using: .tcp, on: .any)
        listener.newConnectionHandler = { [weak self] c in
            c.start(queue: .main)
            self?.held.append(c)
        }
        let ready = AsyncStream<Void> { c in
            listener.stateUpdateHandler = { if case .ready = $0 { c.finish() } }
        }
        listener.start(queue: .main)
        for await _ in ready {}
    }

    /// By this Mac's address on its network: loopback would mean "this device".
    func endpoint() throws -> Endpoint {
        let here = try XCTUnwrap(Host.current().addresses.first { $0.contains(".") && !$0.hasPrefix("127.") && !$0.hasPrefix("169.254.") })
        return Endpoint(url: URL(string: "wss://\(here):\(listener.port!.rawValue)")!, token: "t", pinnedFingerprint: "ab")
    }
}

/// A slow line to a server: every piece arrives `delay` later, in order, both ways.
private final class SlowLine {
    let listener: NWListener
    private let queue = DispatchQueue(label: "slow-line")

    init(to port: UInt16, delay: TimeInterval) async throws {
        listener = try NWListener(using: .tcp, on: .any)
        listener.newConnectionHandler = { [queue] near in
            let far = NWConnection(host: "127.0.0.1", port: NWEndpoint.Port(rawValue: port)!, using: .tcp)
            near.start(queue: queue)
            far.start(queue: queue)
            Self.pump(near, far, delay, queue)
            Self.pump(far, near, delay, queue)
        }
        let ready = AsyncStream<Void> { c in
            listener.stateUpdateHandler = { if case .ready = $0 { c.finish() } }
        }
        listener.start(queue: queue)
        for await _ in ready {}
    }

    private static func pump(_ from: NWConnection, _ to: NWConnection, _ delay: TimeInterval, _ queue: DispatchQueue) {
        from.receive(minimumIncompleteLength: 1, maximumLength: 65536) { data, _, ended, error in
            queue.asyncAfter(deadline: .now() + delay) {
                if let data { to.send(content: data, completion: .contentProcessed { _ in }) }
                if ended || error != nil { to.cancel() }
            }
            if !ended, error == nil { pump(from, to, delay, queue) }
        }
    }
}

@MainActor
final class ConnectTimeTests: XCTestCase {
    var server: TestServer!

    override func setUp() async throws { server = try TestServer() }
    override func tearDown() async throws { server?.stop() }

    /// Away from home with two home addresses that don't answer: in through the relay in about its head start.
    func testAwayFromHomeTheRelayIsReachedInAboutASecond() async throws {
        let silent = [try await SilentAddress(), try await SilentAddress()]
        let assistant = try DeviceIdentity.ephemeral()
        let relay = RelayCredentials(relayURL: URL(string: "https://relay.example.com")!, aid: assistant.did,
                                     assistantKey: assistant.signer.publicJWK, pass: "PASS", deviceId: "dev")
        let there = try XCTUnwrap(server.hostCredentials.endpoints.first)
        let began = Date()
        let c = try await Routing.connect(endpoints: silent.map { try $0.endpoint() }, relay: relay, direct: { e, timeout in
            let c = Connection(endpoint: e)
            try await c.open(timeout: timeout)
            return c
        }, relay: { _ in
            let c = Connection(endpoint: there)
            try await c.open()
            return c
        }, close: { $0.close() })
        let took = Date().timeIntervalSince(began)
        print("CONNECT-TIME away=\(String(format: "%.2f", took))s")
        c.close()
        XCTAssertGreaterThan(took, 0.9, "a home address didn't stay silent")
        XCTAssertLessThan(took, 2.5)
        silent.forEach { $0.listener.cancel() }
    }

    /// Cancelling a connect that nothing answers ends it at once, not at its timeout.
    func testACancelledOpenEndsAtOnce() async throws {
        let silent = try await SilentAddress()
        let c = Connection(endpoint: try silent.endpoint())
        let opening = Task { try await c.open(timeout: 20) }
        try await Task.sleep(nanoseconds: 300_000_000)
        let began = Date()
        opening.cancel()
        do { try await opening.value; XCTFail("opened") } catch { XCTAssertTrue(error is CancellationError, "\(error)") }
        XCTAssertLessThan(Date().timeIntervalSince(began), 2)
        XCTAssertTrue(c.isClosed)
        silent.listener.cancel()
    }

    /// Reconnecting over a slow line, 600 ms there and back: the waiting message is out soon after.
    func testAWaitingMessageGoesOutSoonAfterReconnecting() async throws {
        let direct = try XCTUnwrap(server.hostCredentials.endpoints.first)
        let line = try await SlowLine(to: UInt16(try XCTUnwrap(direct.url.port)), delay: 0.3)
        let slow = Endpoint(url: URL(string: "ws://127.0.0.1:\(line.listener.port!.rawValue)")!, token: direct.token, pinnedFingerprint: nil)
        final class Net { var up = true; var live: Connection? }
        let net = Net()
        let s = Session(credentials: server.hostCredentials)
        s.dial = {
            guard net.up else { throw ConnectionError.unreachable("test: offline") }
            let c = Connection(endpoint: slow)
            try await c.open()
            net.live = c
            return c
        }
        s.start()
        try await eventually("connected") { s.state == .connected }
        // Loaded with the connection, for the starter ideas.
        XCTAssertFalse(s.ideas.isEmpty)
        net.up = false
        net.live?.close()
        try await eventually("offline") { s.state.isOffline }
        let chat = server.info.mainChatId
        s.enqueue("waiting", in: chat)
        net.up = true
        let began = Date()
        s.reconnect()
        try await eventually("delivered") { s.outbox[chat] == nil }
        let took = Date().timeIntervalSince(began)
        print("CONNECT-TIME waiting-message=\(String(format: "%.2f", took))s")
        s.stop()
        line.listener.cancel()
        // Opening, who it is, what was missed, the message: about five trips. One more for each thing asked by itself.
        XCTAssertLessThan(took, 4.2)
    }

    private func eventually(_ what: String, _ cond: @escaping @MainActor () -> Bool) async throws {
        let deadline = Date().addingTimeInterval(30)
        while !cond() {
            guard Date() < deadline else { return XCTFail("Timed out waiting for \(what)") }
            try await Task.sleep(nanoseconds: 10_000_000)
        }
    }
}
#endif
