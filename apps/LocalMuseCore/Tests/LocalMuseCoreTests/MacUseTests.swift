import XCTest
@testable import LocalMuseCore

/// Security #27 (UX review item 14): this Mac's tools go only to assistants you own unless you let another one use
/// it; Messages is per assistant, the old one switch carrying over only to your own.
final class MacUseTests: XCTestCase {
    private var defaults: UserDefaults!

    override func setUp() {
        defaults = UserDefaults(suiteName: "MacUseTests")!
        defaults.removePersistentDomain(forName: "MacUseTests")
    }

    private let tools = ["mac_contacts_search", "mac_cookies_read", "mac_messages_search", "mac_message_send", "mac_messages_since"]

    #if os(macOS)
    func testConsoleAvailabilityAtLaunch() {
        XCTAssertTrue(Session.consoleUnavailable(nil))
        XCTAssertTrue(Session.consoleUnavailable(["kCGSSessionOnConsoleKey": false]))
        XCTAssertTrue(Session.consoleUnavailable(["kCGSSessionOnConsoleKey": true, "CGSSessionScreenIsLocked": true]))
        XCTAssertFalse(Session.consoleUnavailable(["kCGSSessionOnConsoleKey": true]))
    }
    #endif

    /// Regression: a desktop result over the relay's frame limit was dropped silently and the call waited two minutes.
    func testAResultTooLargeToSendAnswersWithAnError() {
        var big = MacToolResult(text: "Screenshot pixels: 6016x3384")
        big.images = [.init(data: "QQ==", mimeType: "image/png")]
        let tooLarge = ConnectionError.rpc(code: -32600, message: "That's too large to send from here.")
        let fallback = Session.undeliverable(big, tooLarge)
        XCTAssertEqual(fallback?.isError, true)
        XCTAssertNil(fallback?.images)
        XCTAssertTrue(fallback?.text.contains("max_image_dimension") == true)
        XCTAssertEqual(Session.undeliverable(.init(text: "ok"), tooLarge)?.isError, true)
        XCTAssertNil(Session.undeliverable(big, ConnectionError.closed))
    }

    func testDesktopSurfaces() {
        for surface in DesktopGate.Surface.allCases {
            XCTAssertFalse(DesktopGate(enabled: false, guest: false, authorized: true).shows(surface))
            XCTAssertFalse(DesktopGate(enabled: true, guest: true, authorized: true).shows(surface))
            XCTAssertTrue(DesktopGate(enabled: true, guest: false, authorized: true).shows(surface))
            XCTAssertEqual(DesktopGate(enabled: true, guest: false, authorized: false).shows(surface), surface != .driver)
        }
    }

    func testDesktopIsOptInPerAssistantEvenWhenOwned() {
        let a = MacUse(serverId: "a", owned: true, defaults: defaults)
        let b = MacUse(serverId: "b", owned: true, defaults: defaults)
        XCTAssertFalse(a.desktop)
        a.desktop = true
        XCTAssertTrue(MacUse(serverId: "a", owned: true, defaults: defaults).desktop)
        XCTAssertFalse(b.desktop)
        a.desktop = false
        XCTAssertFalse(a.desktop)
    }

    func testOnlyYourOwnAssistantsGetTheToolsByDefault() {
        let own = MacUse(serverId: "own", owned: true, defaults: defaults)
        let other = MacUse(serverId: "other", owned: false, defaults: defaults)
        XCTAssertEqual(own.tools(tools), ["mac_contacts_search", "mac_cookies_read"])
        XCTAssertEqual(other.tools(tools), [])
        other.allowed = true
        XCTAssertEqual(other.tools(tools), ["mac_contacts_search", "mac_cookies_read"])
        own.allowed = false
        XCTAssertEqual(own.tools(tools), [])
    }

    func testMessagesIsPerAssistantAndTheOldSwitchCarriesOverOnlyToYourOwn() {
        defaults.set(true, forKey: "macMessages")
        let own = MacUse(serverId: "own", owned: true, defaults: defaults)
        let other = MacUse(serverId: "other", owned: false, defaults: defaults)
        other.allowed = true
        XCTAssertEqual(own.tools(tools), tools)
        XCTAssertFalse(other.messages)
        XCTAssertEqual(other.tools(tools), ["mac_contacts_search", "mac_cookies_read"])
        // Turned on for one assistant, not for the others.
        other.messages = true
        own.messages = false
        XCTAssertEqual(other.tools(tools), tools)
        XCTAssertFalse(MacUse(serverId: "own", owned: true, defaults: defaults).messages)
    }
}
