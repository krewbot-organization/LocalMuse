import XCTest
@testable import LocalMuseCore

final class FreshInstallTests: XCTestCase {
    private var suite = ""
    private var defaults: UserDefaults!
    private var cache: URL!

    override func setUp() {
        suite = "krewbot-test-\(UUID().uuidString)"
        defaults = UserDefaults(suiteName: suite)!
        cache = FileManager.default.temporaryDirectory.appendingPathComponent("lm-fresh-\(UUID().uuidString)")
    }

    override func tearDown() {
        UserDefaults().removePersistentDomain(forName: suite)
        try? FileManager.default.removeItem(at: cache)
    }

    func testAFreshInstallIsFirstLaunchOnce() {
        XCTAssertTrue(FreshInstall.isFirstLaunch(defaults: defaults, cacheDirectory: cache))
        XCTAssertFalse(FreshInstall.isFirstLaunch(defaults: defaults, cacheDirectory: cache))
    }

    func testAnUpdateFromAnOlderVersionKeepsItsPairing() throws {
        // Older versions set no flag, but a paired one has its chat cache.
        try FileManager.default.createDirectory(at: cache, withIntermediateDirectories: true)
        XCTAssertFalse(FreshInstall.isFirstLaunch(defaults: defaults, cacheDirectory: cache))
        XCTAssertTrue(defaults.bool(forKey: FreshInstall.seenKey))
    }

    func testAnInstallThatRanBeforeKeepsItsPairingWithoutACache() {
        // The flag is enough: iOS clearing the cache later doesn't unpair.
        defaults.set(true, forKey: FreshInstall.seenKey)
        XCTAssertFalse(FreshInstall.isFirstLaunch(defaults: defaults, cacheDirectory: cache))
    }
}
