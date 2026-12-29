import Foundation
import XCTest
@testable import LocalMuseCore

/// A Computer use login card is filled by code on the Mac: only Chrome, Edge and Brave, only while the window's tab
/// (read from the browser's binding) is on the card's site, only into the password field and the field before it.
@MainActor
final class CuaLoginTests: XCTestCase {
    /// A stand-in Cua: a sign-in page in one window, its tab's address changeable mid-fill.
    final class FakeCua {
        var url = "https://www.example.test/login"
        var calls: [(String, [String: Any])] = []
        var elements: [[String: Any]] = [
            ["role": "AXStaticText", "element_token": "s1:1"],
            ["role": "AXTextField", "element_token": "s1:2"],
            ["role": "AXTextField", "subrole": "AXSecureTextField", "element_token": "s1:3"],
            ["role": "AXButton", "element_token": "s1:4"],
        ]
        var onAddress: (() -> Void)?
        var failing: String?

        func call(_ tool: String, _ args: [String: Any]) -> [String: Any] {
            calls.append((tool, args))
            if tool == failing { return ["isError": true, "content": [["type": "text", "text": "typed hunter2 failed"]]] }
            switch tool {
            case "get_browser_state":
                defer { onAddress?() }
                return ["structuredContent": ["tabs": [["tab_id": "t1", "url": url, "active": true], ["tab_id": "t2", "url": "https://other.test/", "active": false]]]]
            case "get_window_state": return ["structuredContent": ["elements": elements]]
            default: return ["content": [["type": "text", "text": "ok"]]]
            }
        }
        var typed: [(String, String)] { calls.filter { $0.0 == "type_text" }.map { ($0.1["element_token"] as! String, $0.1["text"] as! String) } }
    }

    func login(_ cua: FakeCua) -> CuaLogin { CuaLogin(session: "krewbot-login-t") { tool, args in cua.call(tool, args) } }

    func testTheTargetNamesTheBrowserTheTabsAddressAndAPasswordField() async throws {
        let cua = FakeCua()
        let t = try await login(cua).target(pid: 42, window: 7, bundleID: "com.google.Chrome")
        XCTAssertEqual(t["browser"] as? String, "chrome")
        XCTAssertEqual(t["url"] as? String, "https://www.example.test/login")
        XCTAssertEqual(t["password"] as? Bool, true)
        XCTAssertEqual(cua.calls.first?.1["session"] as? String, "krewbot-login-t")
        // Safari and other apps: only the kind, nothing read.
        let safari = FakeCua()
        let s = try await login(safari).target(pid: 1, window: 2, bundleID: "com.apple.Safari")
        XCTAssertEqual(s as NSDictionary, ["browser": "safari"] as NSDictionary)
        XCTAssertTrue(safari.calls.isEmpty)
    }

    func testFillTypesIntoTheFieldBeforeThePasswordAndThePasswordThenSubmits() async throws {
        let cua = FakeCua()
        try await login(cua).fill(pid: 42, window: 7, bundleID: "com.brave.Browser", site: "example.test", username: "mara@example.test", password: "hunter2")
        XCTAssertEqual(cua.typed.map(\.0), ["s1:2", "s1:3"])
        XCTAssertEqual(cua.typed.map(\.1), ["mara@example.test", "hunter2"])
        XCTAssertEqual(cua.calls.last?.0, "press_key")
        XCTAssertEqual(cua.calls.last?.1["element_token"] as? String, "s1:3")
    }

    func testNothingIsTypedOffTheCardsSiteOrWithoutAPasswordField() async throws {
        // A look-alike site, and the card's site as a prefix of another.
        for url in ["https://example.test.evil.test/login", "https://notexample.test/login", "file:///login.html"] {
            let cua = FakeCua()
            cua.url = url
            do {
                try await login(cua).fill(pid: 42, window: 7, bundleID: "com.google.Chrome", site: "example.test", username: "u", password: "hunter2")
                XCTFail("filled on \(url)")
            } catch {}
            XCTAssertTrue(cua.typed.isEmpty, url)
        }
        // A subdomain of the card's site is fine.
        let sub = FakeCua()
        sub.url = "https://login.example.test/"
        try await login(sub).fill(pid: 42, window: 7, bundleID: "com.google.Chrome", site: "example.test", username: "", password: "hunter2")
        XCTAssertEqual(sub.typed.map(\.1), ["hunter2"])
        // The password field gone.
        let gone = FakeCua()
        gone.elements = [["role": "AXTextField", "element_token": "s1:2"]]
        do {
            try await login(gone).fill(pid: 42, window: 7, bundleID: "com.google.Chrome", site: "example.test", username: "u", password: "p")
            XCTFail("filled without a password field")
        } catch {}
        XCTAssertTrue(gone.typed.isEmpty)
        // Safari and other apps never.
        let safari = FakeCua()
        do {
            try await login(safari).fill(pid: 1, window: 2, bundleID: "com.apple.Safari", site: "example.test", username: "u", password: "p")
            XCTFail("filled in Safari")
        } catch {}
        XCTAssertTrue(safari.calls.isEmpty)
    }

    func testTheAddressIsReadRightBeforeTyping() async throws {
        // The window's fields are read first, then the address, then typing: a check before the field read alone isn't enough.
        let cua = FakeCua()
        try await login(cua).fill(pid: 42, window: 7, bundleID: "com.google.Chrome", site: "example.test", username: "u", password: "p")
        let order = cua.calls.map(\.0)
        XCTAssertEqual(Array(order.prefix(2)), ["get_window_state", "get_browser_state"])
        XCTAssertEqual(order.firstIndex(of: "type_text"), order.lastIndex(of: "get_browser_state")! + 3)
    }

    func testAFailedStepSaysNothingOfWhatWasTyped() async throws {
        let cua = FakeCua()
        cua.failing = "type_text"
        do {
            try await login(cua).fill(pid: 42, window: 7, bundleID: "com.google.Chrome", site: "example.test", username: "", password: "hunter2")
            XCTFail("should fail")
        } catch {
            XCTAssertFalse(error.localizedDescription.contains("hunter2"))
        }
        XCTAssertFalse(cua.calls.contains { $0.0 == "press_key" })
    }

    func testSites() {
        XCTAssertEqual(CuaLogin.site(of: "https://WWW.Example.test:8443/a?b"), "example.test")
        XCTAssertNil(CuaLogin.site(of: "javascript:alert(1)"))
        XCTAssertEqual(CuaLogin.browser(bundleID: "com.microsoft.edgemac"), "edge")
        XCTAssertEqual(CuaLogin.browser(bundleID: "org.mozilla.firefox"), "other")
    }
}
