// A key's models are picked for it: the newest of the provider's middle tier for chats and of its cheapest for
// check-ins, from its live list; known ones when there's no list (ModelProvider.recommendedModels).
import XCTest
@testable import LocalMuseCore

final class RecommendedModelsTests: XCTestCase {
    private func list(_ ids: [String]) throws -> [CatalogModel] {
        let json = "[" + ids.map { #"{"id":"\#($0)","name":"\#($0)","free":false}"# }.joined(separator: ",") + "]"
        return try JSONDecoder().decode([CatalogModel].self, from: Data(json.utf8))
    }

    func testTheNewestOfTheMiddleTierAndOfTheCheapest() throws {
        let openai = try list(["gpt-6.3-astra", "gpt-6-sol", "gpt-6.2-sol", "gpt-6.1-sol", "gpt-6.2-sol-healthcare", "gpt-6-luna", "gpt-5.6-luna", "gpt-5.6-sol"])
        XCTAssertEqual(ModelProvider.openai.recommendedModels(from: openai)?.chats, "gpt-6.2-sol")
        XCTAssertEqual(ModelProvider.openai.recommendedModels(from: openai)?.fast, "gpt-6-luna")
        let google = try list(["gemini-4-carbon", "gemini-4-neon", "gemini-4-hydrogen", "gemini-3.5-flash-lite", "gemini-2.5-flash-lite", "gemini-3.8-flash"])
        XCTAssertEqual(ModelProvider.google.recommendedModels(from: google)?.chats, "gemini-4-hydrogen", "the best of the free tier")
        XCTAssertEqual(ModelProvider.google.recommendedModels(from: google)?.fast, "gemini-3.5-flash-lite")
        // A dated ID doesn't win on its date.
        let anthropic = try list(["claude-opus-4-1-20250805", "claude-opus-5-5", "claude-opus-5", "claude-haiku-5-5", "claude-mythos-5-2"])
        XCTAssertEqual(ModelProvider.anthropic.recommendedModels(from: anthropic)?.chats, "claude-opus-5-5")
        let openrouter = try list(["anthropic/claude-opus-5.5", "anthropic/claude-opus-5", "anthropic/claude-haiku-5.5", "openai/gpt-6.2-sol"])
        XCTAssertEqual(ModelProvider.openrouter.recommendedModels(from: openrouter)?.chats, "anthropic/claude-opus-5.5")
    }

    func testKnownOnesWithoutAListAndNoneForPlansOrFreeModels() {
        XCTAssertEqual(ModelProvider.google.recommendedModels(from: [])?.chats, "gemini-4-hydrogen")
        XCTAssertNil(ModelProvider.claudeSubscription.recommendedModels(from: []))
        XCTAssertNil(ModelProvider.opencodeFree.recommendedModels(from: []))
        XCTAssertFalse(ModelProvider.google.offersDefaultModel, "a key with no server default always names its model")
        XCTAssertTrue(ModelProvider.anthropic.offersDefaultModel)
    }
}
