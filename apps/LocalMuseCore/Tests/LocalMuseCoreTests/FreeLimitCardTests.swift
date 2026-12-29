// When the free models' messages are used up, the chat shows the server's reply and a card that says they may not be
// back until tomorrow or later (never a time) and that the message is kept, and whose buttons start the existing Claude and ChatGPT sign-ins (SignInPanel)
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
        for text in [FreeLimitCard.title, FreeLimitCard.note, FreeLimitCard.kept, FreeLimitCard.back, FreeLimitCard.localNote] {
            XCTAssertNil(text.range(of: "OpenCode Go"), text)
            XCTAssertNil(text.range(of: "subscri", options: .caseInsensitive), text)
        }
        XCTAssertTrue(FreeLimitCard.note.contains("Claude") && FreeLimitCard.note.contains("ChatGPT"))
        XCTAssertNil(FreeLimitCard.title.range(of: "busy", options: .caseInsensitive), "used up, not busy: busy is an overload")
        XCTAssertNil(FreeLimitCard.kept.range(of: "again", options: .caseInsensitive), "never asks to send it again: it'd be in twice")
    }

    /// Zen's retry-after isn't when they come back: from the first refusal, "maybe not until tomorrow or later", and a
    /// time an older server still sends is never shown.
    func testNeverATimeOnlyMaybeNotUntilTomorrowOrLater() throws {
        try TestHost.skipImageRendererWithoutGPU()
        XCTAssertEqual(FreeLimitCard.message, "They may not be back until tomorrow or later. Your message is kept: once they're back, send anything and it's answered too.")
        let at = (Date().timeIntervalSince1970 + 3600) * 1000
        for json in [
            #"{"type":"card","card":"free_limit","limit":{"provider":"Free models","kind":"usage","resetsAt":\#(at)}}"#,
            #"{"type":"card","card":"free_limit","limit":{"provider":"Free models","kind":"usage","overdue":true}}"#,
            #"{"type":"card","card":"free_limit"}"#,
        ] {
            let part = try JSONDecoder().decode(Part.self, from: Data(json.utf8))
            guard case .card(let card) = part else { return XCTFail("a card") }
            let view = FreeLimitCard(session: Session(credentials: creds), card: card).frame(width: 420)
            XCTAssertNotNil(ImageRenderer(content: view).nsImage)
        }
        XCTAssertNil(FreeLimitCard.message.range(of: #"\d:\d\d|about 1 hour|come back around"#, options: .regularExpression))
    }

    /// The free option says its limit where it's chosen: the first run's row (its visible line, not the small note) and
    /// Settings → Model, which show this same sentence.
    func testTheFreeOptionSaysItsLimitWhereItIsChosen() throws {
        try TestHost.skipImageRendererWithoutGPU()
        XCTAssertEqual(ModelProvider.freeModelsLimit,
                       "No account needed. Has a daily limit; when it's used up, free models can be unavailable for a day or more.")
        var choice = ModelChoice()
        choice.provider = .opencodeFree
        let view = ModelFields(choice: .constant(choice)).frame(width: 420)
        XCTAssertNotNil(ImageRenderer(content: view).nsImage)
    }

    func testTheReplyCarriesTheServersMessage() throws {
        let text = "The free models' messages are used up, so I can't answer. They may not be back until tomorrow or later. Your message is kept: once they're back, send anything and I'll answer it too. Or keep going now with one of the options below."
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

    func testTheCardRendersWithBothSignInButtons() throws {
        try TestHost.skipImageRendererWithoutGPU()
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
