// When the free models' messages are used up, the chat shows the server's reply and a card that says when they come
// back and that the message is kept, and whose buttons start the existing Claude and ChatGPT sign-ins (SignInPanel)
// and, on a Mac that can, Run on this Mac; with no OpenCode Go or subscription upsell.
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
        for text in [FreeLimitCard.title, FreeLimitCard.note, FreeLimitCard.kept, FreeLimitCard.later, FreeLimitCard.localNote] {
            XCTAssertNil(text.range(of: "OpenCode Go"), text)
            XCTAssertNil(text.range(of: "subscri", options: .caseInsensitive), text)
        }
        XCTAssertTrue(FreeLimitCard.note.contains("Claude") && FreeLimitCard.note.contains("ChatGPT"))
        XCTAssertNil(FreeLimitCard.title.range(of: "busy", options: .caseInsensitive), "used up, not busy: busy is an overload")
        XCTAssertNil(FreeLimitCard.back(card), "no time from an older server: try again later")
        XCTAssertNil(FreeLimitCard.kept.range(of: "again", options: .caseInsensitive), "never asks to send it again: it'd be in twice")
    }

    func testWhenTheyComeBackIsTheServersTimeWhileItIsAhead() throws {
        let now = Date(timeIntervalSince1970: 1_800_000_000)
        let at = (now.timeIntervalSince1970 + 3600) * 1000
        let part = try JSONDecoder().decode(Part.self, from: Data(#"{"type":"card","card":"free_limit","limit":{"provider":"Free models","kind":"usage","resetsAt":\#(at)}}"#.utf8))
        guard case .card(let card) = part else { return XCTFail("a card") }
        XCTAssertEqual(FreeLimitCard.back(card, now: now), now.addingTimeInterval(3600))
        XCTAssertNil(FreeLimitCard.back(card, now: now.addingTimeInterval(3601)), "past: no time to give")
        let view = FreeLimitCard(session: Session(credentials: creds), card: card).frame(width: 420)
        XCTAssertNotNil(ImageRenderer(content: view).nsImage)
    }

    /// Refused again after the time they gave had passed: no time, "maybe not until tomorrow".
    func testOverdueSaysMaybeNotUntilTomorrow() throws {
        let part = try JSONDecoder().decode(Part.self, from: Data(#"{"type":"card","card":"free_limit","limit":{"provider":"Free models","kind":"usage","overdue":true}}"#.utf8))
        guard case .card(let card) = part else { return XCTFail("a card") }
        XCTAssertEqual(card.limit?.overdue, true)
        XCTAssertNil(FreeLimitCard.back(card))
        XCTAssertTrue(FreeLimitCard.tomorrow.contains("tomorrow"))
        let view = FreeLimitCard(session: Session(credentials: creds), card: card).frame(width: 420)
        XCTAssertNotNil(ImageRenderer(content: view).nsImage)
    }

    func testTheReplyCarriesTheServersMessage() throws {
        let text = "The free models' messages are used up for now, so I can't answer. Try again later. Your message is kept: once they're back, send anything and I'll answer it too. Or keep going now with one of the options below."
        let json = #"{"id":"m1","chatId":"c1","author":"agent","parts":[],"status":"error","createdAt":1,"error":"\#(text)"}"#
        let m = try JSONDecoder().decode(Message.self, from: Data(json.utf8))
        XCTAssertEqual(m.error, text)
    }

    func testDoneOnceTheModelIsOneOfThePlans() {
        XCTAssertNil(FreeLimitCard.signedIn(provider: "opencode-free"))
        XCTAssertNil(FreeLimitCard.signedIn(provider: nil))
        XCTAssertNil(FreeLimitCard.signedIn(provider: "anthropic"))
        XCTAssertEqual(FreeLimitCard.signedIn(provider: "claude-subscription"), .claudeSubscription)
        XCTAssertEqual(FreeLimitCard.signedIn(provider: "chatgpt-subscription"), .chatgptSubscription)
        XCTAssertEqual(FreeLimitCard.signedIn(provider: "mac-local"), .macLocal, "Run on this Mac, started from the card")
        XCTAssertFalse(FreeLimitCard.offersLocal(nil))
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
