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
}
