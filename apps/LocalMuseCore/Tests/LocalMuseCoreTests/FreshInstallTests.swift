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

    func testOnlyTestersBuildsMayReset() {
        // TestFlight is StoreKit's sandbox; Xcode's builds too; the App Store's never.
        XCTAssertTrue(PublishedBuild.isTestFlight(.sandbox))
        XCTAssertTrue(PublishedBuild.isTestFlight(.xcode))
        XCTAssertFalse(PublishedBuild.isTestFlight(.production))
    }

    /// A reinstall or Reset KrewBot (2026-12-02): the device key and its lm-attests stay (a new key is a new relay identity,
    /// once a month); every other item goes. Only the test services (`.tests`), never this Mac's own items.
    func testAResetKeepsTheDeviceIdentityAndClearsTheRest() throws {
        let other = "KrewBot.account.tests"
        let key = Data("key".utf8), attests = Data("attests".utf8)
        let keyBefore = try RelayKeychain.read(account: DeviceIdentity.keyAccount)
        defer { if let keyBefore { try? RelayKeychain.write(keyBefore, account: DeviceIdentity.keyAccount) } }
        try RelayKeychain.write(key, account: DeviceIdentity.keyAccount)
        try RelayKeychain.write(attests, account: KeychainAttestStore.account)
        try RelayKeychain.write(Data("pass".utf8), account: "assistant:a1")
        try RelayKeychain.write(Data("sign-in".utf8), account: "krewbot-account", service: other)

        FreshInstall.clearKeychain(services: [RelayKeychain.service, other])

        XCTAssertEqual(try RelayKeychain.read(account: DeviceIdentity.keyAccount), key)
        XCTAssertEqual(try RelayKeychain.read(account: KeychainAttestStore.account), attests)
        XCTAssertNil(try RelayKeychain.read(account: "assistant:a1"))
        XCTAssertNil(try RelayKeychain.read(account: "krewbot-account", service: other))
    }

    func testForgettingEveryAssistantKeepsTheServersRelayKey() throws {
        // Erase everything on the Mac: the server keeps its relay key in the same service as the app's assistants.
        let creds = ServerCredentials(serverId: "a1", name: "A", token: "t", addresses: ["ws://192.168.1.20:7777"], fingerprint: "f")
        try CredentialStore.save(creds)
        try RelayKeychain.write(Data("key".utf8), account: "relay-identity", service: CredentialStore.service)
        defer { RelayKeychain.delete(account: "relay-identity", service: CredentialStore.service) }

        CredentialStore.deleteAll()

        XCTAssertNil(CredentialStore.load(serverId: "a1"))
        XCTAssertEqual(try RelayKeychain.read(account: "relay-identity", service: CredentialStore.service), Data("key".utf8))
    }

    func testAResetWipesSettingsAndFilesButKeepsTheVoiceModels() throws {
        let fm = FileManager.default
        let support = cache.appendingPathComponent("Application Support"), caches = cache.appendingPathComponent("Caches")
        let voice = support.appendingPathComponent("KrewBot/VoiceModels")
        for dir in [voice, support.appendingPathComponent("KrewBot/Other"), caches.appendingPathComponent("KrewBot")] {
            try fm.createDirectory(at: dir, withIntermediateDirectories: true)
        }
        try Data("m".utf8).write(to: voice.appendingPathComponent("model.bin"))
        try Data("x".utf8).write(to: support.appendingPathComponent("loose.json"))
        defaults.set("A", forKey: "KrewBot.assistants.active")

        FreshInstall.wipeData(defaults: defaults, domain: suite, folders: [support, caches], keeping: [voice])

        XCTAssertNil(defaults.string(forKey: "KrewBot.assistants.active"))
        // Still an install that ran: the next launch doesn't clear a sign-in made after the reset.
        XCTAssertFalse(FreshInstall.isFirstLaunch(defaults: defaults, cacheDirectory: cache))
        XCTAssertTrue(fm.fileExists(atPath: voice.appendingPathComponent("model.bin").path))
        XCTAssertEqual(try fm.contentsOfDirectory(atPath: support.path), ["KrewBot"])
        XCTAssertEqual(try fm.contentsOfDirectory(atPath: support.appendingPathComponent("KrewBot").path), ["VoiceModels"])
        XCTAssertEqual(try fm.contentsOfDirectory(atPath: caches.path), [])
    }
}
