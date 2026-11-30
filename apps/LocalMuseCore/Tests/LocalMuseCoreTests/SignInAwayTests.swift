// "Sign in with Claude" from an iPhone (SignInPanel, SignInState.after): the person leaves the app for Safari to
// get the code, iOS lets the app's connection go, and the code field must still be there when they come back.
// Seen live on 2026-11-23: the panel's status check failed with "Not connected" while the app was away, turned the
// sign-in into a failure and took the code field with it, though the assistant still waited for the code.
import XCTest
@testable import LocalMuseCore

final class SignInAwayTests: XCTestCase {
    private let waiting = SignInState.waiting(url: URL(string: "https://claude.com/cai/oauth/authorize?code=true")!, userCode: nil, canPasteCode: true)

    func testAConnectionThatIsDownOrComingBackKeepsTheCodeField() {
        for error: Error in [
            ConnectionError.unreachable("Not connected"), // Session.pause in the background, conn() while reconnecting
            ConnectionError.closed,
            ConnectionError.sleeping,
            ConnectionError.relayUnreachable("The relay timed out."),
            URLError(.networkConnectionLost),
        ] {
            XCTAssertEqual(waiting.after(error), waiting, "\(error)")
        }
    }

    /// ChatGPT's device code (seen live the same evening): the panel turned it into a failure the same way, the person
    /// tapped "Sign in with ChatGPT" again, and that stopped the first code, still open in Safari, so OpenAI's page said
    /// "Sorry, something went wrong". The code shown must stay while the app is away.
    func testTheChatGPTDeviceCodeStaysToo() {
        let device = SignInState.waiting(url: URL(string: "https://auth.openai.com/codex/device")!, userCode: "ABCD-12345", canPasteCode: false)
        XCTAssertEqual(device.after(ConnectionError.unreachable("Not connected")), device)
    }

    func testTheAssistantsOwnAnswerEndsIt() {
        XCTAssertEqual(waiting.after(ConnectionError.rpc(code: -32000, message: "No such sign-in: start again.")),
                       .failed("No such sign-in: start again."))
    }

    // Back from Safari with the code copied (2026-11-24): pasting into the field by long-press was "a nightmare" (the
    // card moved with the keyboard, the menu rarely showed). The Paste button takes the clipboard in one tap, and a
    // whole Claude code is sent straight away.
    private let claudeCode = "Ab3_dEf-GhIjKlMnOpQrStUvWxYz0123456789#sTaTe_1234-xyz"

    func testAWholeClaudeCodeIsRecognisedEvenWithSpacesFromTheCopy() {
        XCTAssertTrue(SignInCode.looksLikeClaude(claudeCode))
        XCTAssertTrue(SignInCode.looksLikeClaude(" \(claudeCode)\n"))
        XCTAssertTrue(SignInCode.looksLikeClaude("Ab3_dEf-GhIjKlMn\nOpQrStUvWxYz0123456789#sTaTe_1234-xyz"))
    }

    func testOtherTextIsNotAClaudeCode() {
        for text in ["", "abc#123", "Ab3_dEf-GhIjKlMnOpQrStUvWxYz0123456789", "Ab3_dEf-GhIjKlMnOpQrStUvWxYz#", "#sTaTe_1234-xyz",
                     "https://claude.com/cai/oauth/authorize?code=true#x", "Ab3_dEf-GhIjKlMnOpQrStUvWxYz0123#sTaTe#more1234",
                     "ABCD-12345"] {
            XCTAssertFalse(SignInCode.looksLikeClaude(text), text)
        }
    }

    func testPastingAClaudeCodeSendsItAndOtherTextOnlyFillsTheField() {
        let code = SignInCode.pasted(" \(claudeCode) ")
        XCTAssertEqual(code.field, claudeCode)
        XCTAssertTrue(code.send)
        let other = SignInCode.pasted(" hello there\n")
        XCTAssertEqual(other.field, "hello there")
        XCTAssertFalse(other.send)
    }
}
