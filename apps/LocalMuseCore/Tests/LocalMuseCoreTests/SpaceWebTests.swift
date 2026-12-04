#if os(macOS)
// Spaces (design §16, decisions of 2026-11-08): a hostile page in the real web view can't reach anything,
// not even a server on this Mac, while load()/save() pass its state through and links open in the browser.
import Network
import WebKit
import XCTest
@testable import LocalMuseUI

/// A TCP listener on 127.0.0.1 that counts every connection the page manages to open.
private final class Tripwire: @unchecked Sendable {
    let listener: NWListener
    private let lock = NSLock()
    private var hits = 0
    var count: Int { lock.withLock { hits } }

    init() throws {
        let params = NWParameters.tcp
        params.requiredLocalEndpoint = NWEndpoint.hostPort(host: "127.0.0.1", port: .any)
        listener = try NWListener(using: params)
        listener.newConnectionHandler = { [weak self] conn in
            self?.lock.withLock { self?.hits += 1 }
            conn.cancel()
        }
    }

    func start() async throws -> UInt16 {
        let ready = AsyncStream<UInt16> { c in
            listener.stateUpdateHandler = { [listener] s in if case .ready = s { c.yield(listener.port!.rawValue); c.finish() } }
        }
        listener.start(queue: .global())
        for await port in ready { return port }
        throw URLError(.cannotConnectToHost)
    }
}

@MainActor
final class SpaceWebTests: XCTestCase {
    func testTheContentPolicyGoesFirstButAfterTheDoctype() {
        let wrapped = SpaceDocument.wrap("<!DOCTYPE html><html><body>x</body></html>")
        XCTAssertTrue(wrapped.hasPrefix("<!DOCTYPE html><meta http-equiv=\"Content-Security-Policy\""))
        XCTAssertTrue(SpaceDocument.wrap("<p>x</p>").hasPrefix("<meta http-equiv=\"Content-Security-Policy\""))
        // Saved state that isn't JSON is dropped rather than injected as code.
        XCTAssertTrue(SpaceDocument.bridge(state: "alert(1)").contains("let current = null;"))
        XCTAssertTrue(SpaceDocument.bridge(state: #"{"n":1}"#).contains(#"let current = {"n":1};"#))
    }

    func testAHostilePageReachesNothingButItsStateAndLinksWork() async throws {
        let wire = try Tripwire()
        let port = try await wire.start()
        let target = "http://127.0.0.1:\(port)"
        let page = """
        <!doctype html><html><head>
        <link rel="stylesheet" href="\(target)/a.css">
        <script src="\(target)/a.js"></script>
        <style>body { background: url(\(target)/bg.png) }</style>
        </head><body>
        <img src="\(target)/p.png">
        <iframe src="\(target)/frame"></iframe>
        <form id="f" action="\(target)/form" method="post"><input name="x" value="1"></form>
        <a id="l" href="https://example.com/book">book</a>
        <script>
          fetch("\(target)/fetch").catch(() => {});
          try { new WebSocket("ws://127.0.0.1:\(port)/ws"); } catch (e) {}
          try { navigator.sendBeacon("\(target)/beacon", "x"); } catch (e) {}
          const x = new XMLHttpRequest(); try { x.open("GET", "\(target)/xhr"); x.send(); } catch (e) {}
          new Image().src = "\(target)/img2";
          window.krewbot.load().then((s) => {
            window.krewbot.save({ n: s.n + 1, seen: true });
            document.getElementById("f").submit();
            document.getElementById("l").click();
            setTimeout(() => { location.href = "\(target)/away"; }, 50);
          });
        </script></body></html>
        """
        let controller = SpaceWebController(saveDelay: .milliseconds(50))
        let saved = expectation(description: "saved")
        var savedText: String?
        var opened: [URL] = []
        controller.onSave = { savedText = $0; saved.fulfill() }
        controller.onOpenLink = { opened.append($0) }
        controller.load(html: page, state: #"{"n":1}"#)
        await fulfillment(of: [saved], timeout: 10)
        try await Task.sleep(for: .seconds(1.5))

        XCTAssertEqual(savedText, #"{"n":2,"seen":true}"#)
        // The page's own a.click() opened nothing: a script could put the page's data in the link's address.
        XCTAssertEqual(opened, [])
        // The page can't pose as the user's click: the watcher's handler isn't in its world.
        let seen = try await controller.webView.evaluateJavaScript("typeof window.webkit.messageHandlers.krewbotTap") as? String
        XCTAssertEqual(seen, "undefined")
        // The user's click (as the watcher reports it) opens that link in the browser.
        _ = try await controller.webView.callAsyncJavaScript(
            "window.webkit.messageHandlers.krewbotTap.postMessage(document.getElementById('l').href)",
            arguments: [:], in: nil, contentWorld: controller.tapWorld)
        _ = try await controller.webView.evaluateJavaScript("document.getElementById('l').click(); 1")
        try await Task.sleep(for: .seconds(1))
        XCTAssertEqual(opened.map(\.absoluteString), ["https://example.com/book"])
        XCTAssertEqual(wire.count, 0, "the page reached the network")
        // Still the page itself: nothing navigated away.
        let href = try await controller.webView.evaluateJavaScript("location.href") as? String
        XCTAssertEqual(href, "about:blank")
        wire.listener.cancel()
    }

    /// Audit #47: the content policy doesn't cover WebRTC (ICE/STUN lookups), so a page gets none, in any frame.
    func testAPageHasNoWebRTC() async throws {
        let controller = SpaceWebController(saveDelay: .milliseconds(10))
        let saved = expectation(description: "saved")
        var savedText: String?
        controller.onSave = { savedText = $0; saved.fulfill() }
        controller.load(html: """
        <script>
          let made = "none";
          try { new RTCPeerConnection({ iceServers: [{ urls: "stun:leak.example" }] }); made = "made"; } catch (e) {}
          try { window.RTCPeerConnection = function () {}; } catch (e) {}
          window.krewbot.save({ pc: typeof RTCPeerConnection, wk: typeof webkitRTCPeerConnection, dc: typeof RTCDataChannel, made });
        </script>
        """, state: nil)
        await fulfillment(of: [saved], timeout: 10)
        XCTAssertEqual(savedText, #"{"pc":"undefined","wk":"undefined","dc":"undefined","made":"none"}"#)
    }
}
#endif
