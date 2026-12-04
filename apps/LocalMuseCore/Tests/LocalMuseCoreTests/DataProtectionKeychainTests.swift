// Audit #46: on the Mac, KrewBot's Keychain items can go to the data-protection keychain (ThisDeviceOnly honoured),
// behind one switch that stays off until it's tested that the move shows no macOS dialog (UX review item 17).
import Security
import XCTest
@testable import LocalMuseCore

final class DataProtectionKeychainTests: XCTestCase {
    func testQueriesAskForTheDataProtectionKeychainOnlyWhenOn() {
        let q: [String: Any] = [kSecClass as String: kSecClassGenericPassword, kSecAttrService as String: "KrewBot"]
        XCTAssertFalse(DataProtectionKeychain.on, "off until tested (item 17)")
        XCTAssertNil(DataProtectionKeychain.scoped(q)[kSecUseDataProtectionKeychain as String], "off: the queries are as before")
        XCTAssertEqual(DataProtectionKeychain.scoped(q).count, 2)
        #if os(macOS)
        XCTAssertEqual(DataProtectionKeychain.scoped(q, true)[kSecUseDataProtectionKeychain as String] as? Bool, true)
        #endif
    }

    func testTheMoveDoesNothingWhileOff() {
        let defaults = UserDefaults(suiteName: "dp-keychain-test-\(UUID())")!
        DataProtectionKeychain.migrate(defaults: defaults)
        XCTAssertFalse(defaults.bool(forKey: DataProtectionKeychain.movedKey))
    }

    // A hidden Mac app preference turns it on for the item-17 test; nothing changes for anyone who doesn't set it.
    #if os(macOS)
    private func fresh() -> UserDefaults { UserDefaults(suiteName: "dp-keychain-test-\(UUID())")! }
    override func tearDown() { DataProtectionKeychain.on = false }

    func testOffUnlessThePreferenceIsSet() {
        let defaults = fresh()
        var probed = false
        XCTAssertFalse(DataProtectionKeychain.configure(defaults: defaults, probe: { probed = true; return errSecItemNotFound }, log: { _ in }))
        XCTAssertFalse(DataProtectionKeychain.on)
        XCTAssertFalse(probed, "off: the data-protection keychain isn't even asked")
        XCTAssertFalse(defaults.bool(forKey: DataProtectionKeychain.usedKey))
    }

    func testThePreferenceTurnsItOn() {
        let defaults = fresh()
        defaults.set(true, forKey: "KrewBot.dataProtectionKeychain")
        XCTAssertTrue(DataProtectionKeychain.configure(defaults: defaults, probe: { errSecItemNotFound }, log: { _ in }))
        XCTAssertTrue(DataProtectionKeychain.on)
        XCTAssertTrue(defaults.bool(forKey: DataProtectionKeychain.usedKey))
    }

    func testABuildWithoutTheEntitlementStaysOff() {
        let defaults = fresh()
        defaults.set(true, forKey: DataProtectionKeychain.settingKey)
        var logged: [String] = []
        XCTAssertFalse(DataProtectionKeychain.configure(defaults: defaults, probe: { errSecMissingEntitlement }, log: { logged.append($0) }))
        XCTAssertFalse(DataProtectionKeychain.on)
        XCTAssertFalse(defaults.bool(forKey: DataProtectionKeychain.usedKey), "never on: nothing was moved")
        XCTAssertEqual(logged.count, 1)
    }

    func testTurningThePreferenceOffAfterwardsKeepsItOn() {
        let defaults = fresh()
        defaults.set(true, forKey: DataProtectionKeychain.settingKey)
        DataProtectionKeychain.configure(defaults: defaults, probe: { errSecItemNotFound }, log: { _ in })
        defaults.set(false, forKey: DataProtectionKeychain.settingKey)
        var logged: [String] = []
        XCTAssertTrue(DataProtectionKeychain.configure(defaults: defaults, probe: { errSecItemNotFound }, log: { logged.append($0) }),
                      "items may be in the data-protection keychain: reads with it off wouldn't find them")
        XCTAssertTrue(DataProtectionKeychain.on)
        XCTAssertEqual(logged.count, 1)
    }

    func testTheProbeOfAnUnsignedTestBinaryIsNotAnUnexpectedError() {
        // The test binary has no application-identifier entitlement: missing entitlement, or not found where allowed.
        XCTAssertTrue([errSecMissingEntitlement, errSecItemNotFound].contains(DataProtectionKeychain.probeDataProtection()))
    }
    #endif
}
