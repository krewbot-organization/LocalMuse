import XCTest
@testable import LocalMuseUI

final class FirstRunDiscoveryTests: XCTestCase {
    @MainActor
    func testOnlyServerInvitationsHaveStarters() async {
        XCTAssertEqual(ChatView.starters(for: "krewbot-welcome"), ["What can you do?"])
        XCTAssertEqual(ChatView.starters(for: "krewbot-name-invite"), ["Suggest names", "Keep KrewBot"])
        XCTAssertNil(ChatView.starters(for: nil))
        XCTAssertNil(ChatView.starters(for: UUID().uuidString))
    }
}
