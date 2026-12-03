// D148: when the free models refuse a turn, the chat shows the server's "busy" reply and a card whose buttons start
// the existing Claude and ChatGPT sign-ins (SignInPanel), with no OpenCode Go or subscription upsell.
import SwiftUI
import XCTest
@testable import LocalMuseCore
@testable import LocalMuseUI

@MainActor
final class FreeLimitCardTests: XCTestCase {
    private var creds: ServerCredentials {
        ServerCredentials(serverId: "s1", name: "Muse", token: "t", addresses: ["wss://192.0.2.1:47111"], fingerprint: "f", deviceId: "d1")
    }

    func testTheCardIsDecodedAndOffersTheClaudeAndChatGPTSignIns() throws {
        let part = try JSONDecoder().decode(Part.self, from: Data(#"{"type":"card","card":"free_limit"}"#.utf8))
        guard case .card(let card) = part else { return XCTFail("a free_limit card is a card, not skipped") }
        XCTAssertEqual(card.card, .freeLimit)
        XCTAssertEqual(FreeLimitCard.providers, [.claudeSubscription, .chatgptSubscription])
        XCTAssertTrue(FreeLimitCard.providers.allSatisfy(\.signsIn), "each one is a sign-in, as in Settings → Model")
        for text in [FreeLimitCard.title, FreeLimitCard.note] {
            XCTAssertNil(text.range(of: "OpenCode Go"), text)
            XCTAssertNil(text.range(of: "subscri", options: .caseInsensitive), text)
        }
        XCTAssertTrue(FreeLimitCard.note.contains("Claude") && FreeLimitCard.note.contains("ChatGPT"))
    }

    func testTheReplyCarriesTheServersBusyMessage() throws {
        let json = #"{"id":"m1","chatId":"c1","author":"agent","parts":[],"status":"error","createdAt":1,"error":"Free models are busy right now. Sign in with Claude or ChatGPT to keep going."}"#
        let m = try JSONDecoder().decode(Message.self, from: Data(json.utf8))
        XCTAssertEqual(m.error, "Free models are busy right now. Sign in with Claude or ChatGPT to keep going.")
    }

    func testDoneOnceTheModelIsOneOfThePlans() {
        XCTAssertNil(FreeLimitCard.signedIn(provider: "opencode-free"))
        XCTAssertNil(FreeLimitCard.signedIn(provider: nil))
        XCTAssertNil(FreeLimitCard.signedIn(provider: "anthropic"))
        XCTAssertEqual(FreeLimitCard.signedIn(provider: "claude-subscription"), .claudeSubscription)
        XCTAssertEqual(FreeLimitCard.signedIn(provider: "chatgpt-subscription"), .chatgptSubscription)
    }

    func testTheCardRendersWithBothSignInButtons() {
        let view = FreeLimitCard(session: Session(credentials: creds)).frame(width: 420)
        let renderer = ImageRenderer(content: view)
        XCTAssertNotNil(renderer.nsImage, "the card lays out (off screen; nothing is shown)")
    }

    /// The code field in the card took the keyboard (2026-11-24): the chat stops following its end, which scrolled the
    /// card away on every keyboard frame and new notice; at the end with no field focused, it follows as before.
    func testTheChatHoldsStillWhileTheCardsFieldHasTheKeyboard() {
        XCTAssertTrue(ChatView.followsEnd(atBottom: true, focusedField: nil))
        XCTAssertFalse(ChatView.followsEnd(atBottom: true, focusedField: "m1"))
        XCTAssertFalse(ChatView.followsEnd(atBottom: false, focusedField: nil))
    }

    /// A new chat's first message is shorter than the screen, so its end is always in view: scrolled up, every
    /// keyboard frame pulled it back to the end under the finger and it flickered (2026-12-02). Never while dragging.
    func testTheChatNeverFollowsItsEndWhileDragged() {
        XCTAssertFalse(ChatView.followsEnd(atBottom: true, focusedField: nil, dragging: true))
        XCTAssertTrue(ChatView.followsEnd(atBottom: true, focusedField: nil, dragging: false))
    }
}
