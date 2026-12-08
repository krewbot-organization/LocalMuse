// A Mac's update channel, decided by comparing its version with each feed's current one (AppUpdate.decidedChannel).
import XCTest
@testable import LocalMuseUI

final class UpdateChannelTests: XCTestCase {
    /// A feed as make-appcast.py writes it: one item, the channel's current version.
    private func feed(_ version: String) -> String {
        "<rss><channel><title>KrewBot</title><item><title>KrewBot \(version)</title><sparkle:version>202612060206</sparkle:version>"
            + "<sparkle:shortVersionString>\(version)</sparkle:shortVersionString></item></channel></rss>"
    }

    private func decided(_ version: String, prod: String, beta: String, saved: String? = nil) -> String {
        AppUpdate.decidedChannel(saved: saved, version: version, prodFeed: prod, betaFeed: beta)
    }

    func testANewInstallGoesToTheMostStableChannelWhoseCurrentVersionIsntOlder() {
        XCTAssertEqual(decided("1.1.0", prod: feed("1.1.0"), beta: feed("1.1.0")), "prod")
        // A krewbot.com copy first opened after prod moved on: still prod (it used to land on dev for good).
        XCTAssertEqual(decided("1.0.3", prod: feed("1.1.0"), beta: feed("1.2.0")), "prod")
        XCTAssertEqual(decided("1.2.0", prod: feed("1.1.0"), beta: feed("1.2.0")), "beta")
        XCTAssertEqual(decided("1.1.5", prod: feed("1.1.0"), beta: feed("1.2.0")), "beta")
        // A GitHub pre-release newer than prod and beta stays on dev.
        XCTAssertEqual(decided("1.3.0-dev.2", prod: feed("1.1.0"), beta: feed("1.2.0")), "dev")
        XCTAssertEqual(decided("1.3.0", prod: feed("1.1.0"), beta: feed("1.2.0")), "dev")
        // A feed with no item has no current version.
        XCTAssertEqual(decided("1.1.0", prod: "<rss><channel></channel></rss>", beta: ""), "dev")
    }

    func testAMacSavedAsDevIsDecidedAgainOnceAndMovesOnlyToProd() {
        XCTAssertTrue(AppUpdate.needsDecision(saved: nil, decidedByVersion: false))
        XCTAssertTrue(AppUpdate.needsDecision(saved: nil, decidedByVersion: true))
        XCTAssertTrue(AppUpdate.needsDecision(saved: "dev", decidedByVersion: false))
        XCTAssertFalse(AppUpdate.needsDecision(saved: "dev", decidedByVersion: true))
        XCTAssertFalse(AppUpdate.needsDecision(saved: "beta", decidedByVersion: false))
        XCTAssertFalse(AppUpdate.needsDecision(saved: "prod", decidedByVersion: false))
        XCTAssertEqual(decided("1.0.3", prod: feed("1.1.0"), beta: feed("1.2.0"), saved: "dev"), "prod")
        XCTAssertEqual(decided("1.1.5", prod: feed("1.1.0"), beta: feed("1.2.0"), saved: "dev"), "dev")
        XCTAssertEqual(decided("1.2.0", prod: feed("1.1.0"), beta: feed("1.2.0"), saved: "dev"), "dev")
    }

    func testVersionsCompareAsSemver() {
        XCTAssertTrue(AppUpdate.isNewer("1.10.0", than: "1.9.0"))
        XCTAssertFalse(AppUpdate.isNewer("1.9.0", than: "1.10.0"))
        XCTAssertFalse(AppUpdate.isNewer("1.1.0", than: "1.1.0"))
        XCTAssertTrue(AppUpdate.isNewer("1.2.0", than: "1.2.0-dev.3"))
        XCTAssertFalse(AppUpdate.isNewer("1.2.0-dev.3", than: "1.2.0"))
        XCTAssertTrue(AppUpdate.isNewer("1.2.0-dev.10", than: "1.2.0-dev.9"))
        XCTAssertTrue(AppUpdate.isNewer("1.2.0-dev.1", than: "1.1.9"))
        XCTAssertTrue(AppUpdate.isNewer("0.2.0.1", than: "0.2.0"))
        XCTAssertEqual(AppUpdate.current("<item><sparkle:shortVersionString>1.1.0</sparkle:shortVersionString></item>"), "1.1.0")
        XCTAssertNil(AppUpdate.current(""))
    }
}
