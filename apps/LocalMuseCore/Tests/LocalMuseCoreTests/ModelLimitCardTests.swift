// model-limits L2: a provider refusing for a limit shows a card naming who and why, when it lifts (the device's
// own clock and time zone), and the plan sign-ins the assistant isn't on.
import XCTest
@testable import LocalMuseCore
@testable import LocalMuseUI

@MainActor
final class ModelLimitCardTests: XCTestCase {
    func testDecodedWithWhoAndUntilWhen() throws {
        let json = #"{"type":"card","card":"model_limit","limit":{"provider":"ChatGPT plan","kind":"usage","resetsAt":1796011200000}}"#
        guard case .card(let card) = try JSONDecoder().decode(Part.self, from: Data(json.utf8)) else { return XCTFail("a model_limit card is a card") }
        XCTAssertEqual(card.card, .modelLimit)
        XCTAssertEqual(card.limit, ModelLimitInfo(provider: "ChatGPT plan", kind: "usage", resetsAt: 1796011200000))
    }

    func testTitleSaysWhoAndWhy() {
        XCTAssertEqual(ModelLimitCard.title(ModelLimitInfo(provider: "ChatGPT plan", kind: "usage")), "ChatGPT plan usage limit reached")
        XCTAssertEqual(ModelLimitCard.title(ModelLimitInfo(provider: "OpenAI", kind: "credit")), "OpenAI is out of credit")
        XCTAssertEqual(ModelLimitCard.title(ModelLimitInfo(provider: "Anthropic API", kind: "rate")), "Anthropic API is refusing requests for now")
    }

    func testWhenItLiftsOnlyWhileAhead() {
        let now = Date(timeIntervalSince1970: 1_796_000_000)
        let ahead = ModelLimitInfo(provider: "p", kind: "usage", resetsAt: 1_796_003_600_000)
        XCTAssertEqual(ModelLimitCard.lifts(ahead, now: now), Date(timeIntervalSince1970: 1_796_003_600))
        XCTAssertNil(ModelLimitCard.lifts(ModelLimitInfo(provider: "p", kind: "usage", resetsAt: 1_795_000_000_000), now: now))
        XCTAssertNil(ModelLimitCard.lifts(ModelLimitInfo(provider: "p", kind: "rate"), now: now))
    }
}
