#if os(macOS)
// Connect mode over the tailnet (decisions of 2026-11-08), end to end: a real server, reached at a ts.net
// name through the real proxy code (tailscale-helper/proxy, run by socksfixture, where every ts.net name
// is this machine). Pairing as a Mac, the session and the Mac tools all go through the proxy.
import XCTest
@testable import LocalMuseCore

final class SocksFixture {
    let process = Process()
    let address: String

    init(username: String, password: String) throws {
        let repo = URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
            .deletingLastPathComponent().deletingLastPathComponent()
        let go = ["/opt/homebrew/bin/go", "/usr/local/go/bin/go", "/usr/local/bin/go"].first { FileManager.default.isExecutableFile(atPath: $0) }
        guard let go else { throw XCTSkip("go not installed") }
        let bin = FileManager.default.temporaryDirectory.appendingPathComponent("krewbot-socksfixture-\(UUID().uuidString)")
        let build = Process()
        build.executableURL = URL(fileURLWithPath: go)
        build.arguments = ["build", "-o", bin.path, "./socksfixture"]
        build.currentDirectoryURL = repo.appendingPathComponent("tailscale-helper")
        try build.run()
        build.waitUntilExit()
        guard build.terminationStatus == 0 else { throw NSError(domain: "SocksFixture", code: 1, userInfo: [NSLocalizedDescriptionKey: "go build failed"]) }

        process.executableURL = bin
        process.environment = ["KREWBOT_PROXY_USER": username, "KREWBOT_PROXY_PASSWORD": password]
        let out = Pipe()
        process.standardOutput = out
        try process.run()
        var buffer = Data()
        while !buffer.contains(UInt8(ascii: "\n")) { buffer.append(out.fileHandleForReading.availableData) }
        address = String(decoding: buffer, as: UTF8.self).trimmingCharacters(in: .whitespacesAndNewlines)
    }

    func stop() {
        process.terminate()
        process.waitUntilExit()
    }
}

@MainActor
final class TailnetRouteTests: XCTestCase {
    var server: TestServer!
    var socks: SocksFixture!

    override func setUp() async throws {
        server = try TestServer(arguments: ["--tailnet"])
        socks = try SocksFixture(username: "krewbot", password: "per-launch-secret")
    }

    override func tearDown() async throws {
        TailnetRoute.current = nil
        socks?.stop()
        server?.stop()
    }

    func eventually(_ timeout: TimeInterval, _ what: String, _ cond: @escaping @MainActor () -> Bool) async throws {
        let deadline = Date().addingTimeInterval(timeout)
        while !cond() {
            if Date() > deadline { return XCTFail("Timed out waiting for \(what)") }
            try await Task.sleep(nanoseconds: 50_000_000)
        }
    }

    func testConnectMacPairsAndConnectsThroughTheTailnetProxy() async throws {
        // The tailnet listener, as the Tailscale helper reaches it: the internal one answers only 127.0.0.1/localhost.
        let port = try XCTUnwrap(server.info.tailnetPort)
        let tailnet = "ws://krewbot1.tail1234.ts.net:\(port)"

        let host = Session(credentials: server.hostCredentials)
        host.start()
        try await eventually(15, "host connected") { host.isConnected }
        var payload = try PairingPayload(link: try await host.createPairingCode().link)
        payload.addresses = [tailnet]

        // Without the proxy, a ts.net name isn't reachable from here.
        do {
            _ = try await Pairing.pair(payload, deviceName: "Test Mac", platform: .mac)
            XCTFail("reached the tailnet without the proxy")
        } catch let e as PairingError { XCTAssertEqual(e, .tailnetUnreachable(name: payload.name, onIPhone: false)) }

        // A wrong password is refused by the proxy.
        TailnetRoute.current = TailnetProxy(address: socks.address, username: "krewbot", password: "wrong")
        do {
            _ = try await Pairing.pair(payload, deviceName: "Test Mac", platform: .mac)
            XCTFail("the proxy let a wrong password through")
        } catch let e as PairingError { XCTAssertEqual(e, .tailnetUnreachable(name: payload.name, onIPhone: false)) }

        TailnetRoute.current = TailnetProxy(address: socks.address, username: "krewbot", password: "per-launch-secret")
        let creds = try await Pairing.pair(payload, deviceName: "Test Mac", platform: .mac)
        XCTAssertEqual(creds.addresses, [tailnet])

        let mac = Session(credentials: creds)
        mac.start()
        try await eventually(15, "Mac connected over the tailnet") { mac.isConnected }
        XCTAssertFalse(mac.thisDeviceIsHost)
        let chat = try await host.createChat(title: "Over the tailnet")
        try await mac.loadMessages(chat.id)
        try await mac.send("hello from far away", in: chat.id)
        try await eventually(60, "reply over the tailnet") {
            mac.messages[chat.id]?.last.map { $0.text == "You said: hello from far away" && $0.status == .complete } ?? false
        }
        try await eventually(10, "the server sees this Mac connected") {
            host.devices.contains { $0.name == "Test Mac" && $0.platform == .mac && $0.connected }
        }
        mac.stop()
        host.stop()
    }
}
#endif
