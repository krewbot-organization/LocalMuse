// Links the agent supplies (audit #48): Feed and Tracking sources, and links in its Markdown, open only websites
// and mail; the app's own krewbot: links, files and other apps' schemes are never opened from them.
import XCTest
@testable import LocalMuseCore
@testable import LocalMuseUI

final class AgentLinkTests: XCTestCase {
    func testOnlyWebsitesAndMailOpen() {
        for ok in ["https://example.com/a", "http://example.com", "HTTPS://EXAMPLE.COM", "mailto:a@example.com"] {
            XCTAssertNotNil(AgentLink.url(ok), ok)
        }
        for bad in ["krewbot://pair?d=x", "krewbot://friend?a=1", "smb://attacker.example/share", "file:///Applications/Calculator.app",
                    "javascript:alert(1)", "facetime://123", "x-apple.systempreferences:com.apple", "", "not a url"] {
            XCTAssertNil(AgentLink.url(bad), bad)
        }
        XCTAssertNil(AgentLink.url(nil as String?))
    }

    func testTheFeedStillOpensTheServersAskAFriendLinkButNoOtherKrewbotLink() throws {
        func post(_ url: String) throws -> FeedPost {
            try JSONDecoder().decode(FeedPost.self, from: Data("""
            {"id":"p","sourceType":"web","sourceRef":"r","sourceUrl":"\(url)","title":"t","body":"b","status":"active","createdAt":1,"updatedAt":1}
            """.utf8))
        }
        XCTAssertEqual(try post("krewbot://friend-ask?f=fr1&m=hi").openableSource?.absoluteString, "krewbot://friend-ask?f=fr1&m=hi")
        XCTAssertNil(try post("krewbot://pair?d=x").openableSource)
        XCTAssertNil(try post("smb://a.example/s").openableSource)
        XCTAssertEqual(try post("https://example.com/x").openableSource?.absoluteString, "https://example.com/x")
    }
}
