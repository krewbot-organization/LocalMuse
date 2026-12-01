// A new install's update channel: the most stable feed that already lists its version (AppUpdate.firstChannel).
import XCTest
@testable import LocalMuseUI

final class UpdateChannelTests: XCTestCase {
    private func feed(_ versions: String...) -> String {
        versions.map { "<item><sparkle:version>1</sparkle:version><sparkle:shortVersionString>\($0)</sparkle:shortVersionString></item>" }.joined()
    }

    func testTheMostStableFeedListingTheVersionWins() {
        XCTAssertEqual(AppUpdate.firstChannel(version: "0.2.0", prodFeed: feed("0.2.0"), betaFeed: feed("0.2.0")), "prod")
        XCTAssertEqual(AppUpdate.firstChannel(version: "0.3.0", prodFeed: feed("0.2.0"), betaFeed: feed("0.3.0", "0.2.0")), "beta")
        XCTAssertEqual(AppUpdate.firstChannel(version: "0.4.0", prodFeed: feed("0.2.0"), betaFeed: feed("0.3.0")), "dev")
        XCTAssertEqual(AppUpdate.firstChannel(version: "0.2.0", prodFeed: "", betaFeed: ""), "dev")
        // A version is matched whole: 0.2.0 isn't 0.2.0.1 or 10.2.0.
        XCTAssertEqual(AppUpdate.firstChannel(version: "0.2.0", prodFeed: feed("0.2.0.1", "10.2.0"), betaFeed: ""), "dev")
    }
}
