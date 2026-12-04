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

    private let tools = ["mac_contacts_search", "mac_cookies_read", "mac_messages_search", "mac_message_send"]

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
