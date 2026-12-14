// The first run's AI choice: what the Claude and ChatGPT rows of "Connect your plan" say under their names, from
// what the server found (settings.signIn.detect), and both screens laid out in their states.
import SwiftUI
import XCTest
@testable import LocalMuseCore
@testable import LocalMuseUI

@MainActor
final class FirstRunListTests: XCTestCase {
    func testPlanLines() {
        var found = SignInsFound()
        found.claudeCode = .init(email: "me@icloud.com", plan: "Max")
        found.codex = true
        XCTAssertEqual(FirstRunView.planLine(.claudeSubscription, found: found, here: true), "Claude Code on this Mac: me@icloud.com (Max plan)")
        XCTAssertEqual(FirstRunView.planLine(.chatgptSubscription, found: found, here: true), "Codex on this Mac is signed in with ChatGPT")
        // Another device (an iPhone): the Mac's sign-ins aren't this device's.
        XCTAssertEqual(FirstRunView.planLine(.claudeSubscription, found: found, here: false), "Claude Pro or Max plan")
        XCTAssertEqual(FirstRunView.planLine(.chatgptSubscription, found: found, here: false), "ChatGPT Plus or Pro plan")
        found.claudeCode = .init(email: nil, plan: nil)
        XCTAssertEqual(FirstRunView.planLine(.claudeSubscription, found: found, here: true), "Claude Code on this Mac is signed in")
        // Nothing found, or a server from before it.
        XCTAssertEqual(FirstRunView.planLine(.claudeSubscription, found: SignInsFound(), here: true), "Claude Pro or Max plan")
        XCTAssertEqual(FirstRunView.planLine(.chatgptSubscription, found: SignInsFound(), here: true), "ChatGPT Plus or Pro plan")
    }

    /// "Choose your AI"; "Connect your plan" with Claude Code's hint, ChatGPT connected, and Gemini open on its key; and with nothing found.
    func testTheListLaysOut() throws {
        // The Mac running KrewBot (a local address), told the fixture's server info.
        let info = try JSONSerialization.jsonObject(with: Data(contentsOf: FixtureTests.dir.appendingPathComponent("server-info.json")))
        let s = Session(credentials: ServerCredentials(serverId: "s1", name: "Muse", token: "t", addresses: ["ws://127.0.0.1:47111"],
                                                       fingerprint: "f", deviceId: "d1"))
        s.apply(try JSONDecoder().decode(EventEnvelope.self, from: JSONSerialization.data(withJSONObject: ["type": "server.updated", "info": info])))
        var found = SignInsFound()
        found.claudeCode = .init(email: "me@icloud.com", plan: "Max")
        found.connected = ["chatgpt-subscription"]
        try render(FirstRunView(session: s, step: .choose), named: "firstrun-choose")
        try render(FirstRunView(session: s, step: .plan, found: found, open: .google), named: "firstrun-plan-found")
        try render(FirstRunView(session: s, step: .plan), named: "firstrun-plan")
    }

    private func render(_ view: some View, named name: String) throws {
        let host = NSHostingView(rootView: view.frame(width: 820, height: 1100))
        let window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 820, height: 1100), styleMask: [.borderless], backing: .buffered, defer: false)
        window.contentView = host
        host.layoutSubtreeIfNeeded()
        RunLoop.main.run(until: Date().addingTimeInterval(0.5))
        let rep = try XCTUnwrap(host.bitmapImageRepForCachingDisplay(in: host.bounds))
        host.cacheDisplay(in: host.bounds, to: rep)
        XCTAssertGreaterThan(host.fittingSize.height, 0)
        if let dir = ProcessInfo.processInfo.environment["KREWBOT_RENDER_DIR"], let png = rep.representation(using: .png, properties: [:]) {
            try png.write(to: URL(fileURLWithPath: dir).appendingPathComponent("\(name).png"))
        }
    }
}
