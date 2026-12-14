// A Mac with little memory for a model (under 24 GB): Run on this Mac carries a small orange caution on the first
// run's card and in Settings → Model. The card must still lay out with it beside the other two choices.
import SwiftUI
import XCTest
@testable import LocalMuseCore
@testable import LocalMuseUI

@MainActor
final class LocalModelCautionTests: XCTestCase {
    private var creds: ServerCredentials {
        ServerCredentials(serverId: "s1", name: "Muse", token: "t", addresses: ["wss://192.0.2.1:47111"], fingerprint: "f", deviceId: "d1")
    }

    /// A session told the fixture's server info, as from an 8 GB Mac (or a bigger one: no note).
    private func session(note: Bool, onThisMac: Bool = false) throws -> Session {
        let url = FixtureTests.dir.appendingPathComponent("server-info.json")
        var info = try XCTUnwrap(try JSONSerialization.jsonObject(with: Data(contentsOf: url)) as? [String: Any])
        var local = try XCTUnwrap(info["localModel"] as? [String: Any])
        local["memoryGB"] = note ? 8 : 32
        if !note { local["memoryNote"] = nil }
        info["localModel"] = local
        if onThisMac, var model = info["model"] as? [String: Any] {
            model["provider"] = "mac-local"
            model["model"] = ""
            info["model"] = model
        }
        let json = try JSONSerialization.data(withJSONObject: ["type": "server.updated", "info": info])
        let s = Session(credentials: creds)
        s.apply(try JSONDecoder().decode(EventEnvelope.self, from: json))
        return s
    }

    func testTheFirstRunCardCarriesTheCautionAndStillLaysOut() throws {
        for note in [true, false] {
            let s = try session(note: note)
            XCTAssertEqual(s.info?.localModel?.cautionNote != nil, note)
            try render(FirstRunView(session: s, step: .choose), named: "firstrun-choose-\(note ? "8gb" : "32gb")")
        }
    }

    func testSettingsModelCarriesTheCautionWhileTheMacRunsTheModel() throws {
        let s = try session(note: true, onThisMac: true)
        XCTAssertNotNil(s.info?.localModel?.cautionNote)
        try render(SettingsPageView(session: s, page: .model), named: "settings-model-8gb")
    }

    /// Shown in a window, as the Mac app shows it (ImageRenderer draws no AppKit-backed views: forms, scroll views,
    /// fields); KREWBOT_RENDER_DIR keeps the picture, to look at it.
    private func render(_ view: some View, named name: String) throws {
        let host = NSHostingView(rootView: view.frame(width: 820, height: 640))
        let window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 820, height: 640), styleMask: [.borderless], backing: .buffered, defer: false)
        window.contentView = host
        host.layoutSubtreeIfNeeded()
        RunLoop.main.run(until: Date().addingTimeInterval(0.5))
        let rep = try XCTUnwrap(host.bitmapImageRepForCachingDisplay(in: host.bounds))
        host.cacheDisplay(in: host.bounds, to: rep)
        XCTAssertGreaterThan(host.fittingSize.height, 0, "it lays out (off screen; nothing is shown)")
        if let dir = ProcessInfo.processInfo.environment["KREWBOT_RENDER_DIR"], let png = rep.representation(using: .png, properties: [:]) {
            try png.write(to: URL(fileURLWithPath: dir).appendingPathComponent("\(name).png"))
        }
    }
}
