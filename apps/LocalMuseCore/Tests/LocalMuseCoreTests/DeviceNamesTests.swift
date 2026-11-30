import XCTest
@testable import LocalMuseCore

/// UX-18: an iPhone or iPad pairs under its model's marketing name, and devices that still share a name are
/// numbered in pairing order wherever they're listed.
final class DeviceNamesTests: XCTestCase {
    func testMarketingNamesFromTheHardwareIdentifier() {
        XCTAssertEqual(DeviceNames.marketingName("iPhone16,1"), "iPhone 15 Pro")
        XCTAssertEqual(DeviceNames.marketingName("iPhone17,5"), "iPhone 16e")
        XCTAssertEqual(DeviceNames.marketingName("iPhone18,4"), "iPhone Air")
        XCTAssertEqual(DeviceNames.marketingName("iPad14,8"), "iPad Air 11-inch (M2)")
        XCTAssertEqual(DeviceNames.marketingName("iPad16,1"), "iPad mini (A17 Pro)")
        // A model newer than the table: its family, as iOS itself would say.
        XCTAssertEqual(DeviceNames.marketingName("iPhone99,1"), "iPhone")
        XCTAssertEqual(DeviceNames.marketingName("iPad99,9"), "iPad")
        XCTAssertNil(DeviceNames.marketingName("MacBookPro18,3"), "a Mac pairs under the name its person gave it")
        XCTAssertFalse(DeviceNames.hardwareIdentifier.isEmpty)
    }

    func testSharedNamesAreNumberedInPairingOrder() {
        func d(_ id: String, _ name: String, _ at: Int64, _ p: Platform = .iphone) -> Device {
            Device(id: id, name: name, platform: p, isHost: false, pairedAt: at, lastSeenAt: nil, connected: false, relay: nil)
        }
        let list = [d("c", "iPhone 15 Pro", 30), d("a", "iPhone 15 Pro", 10), d("m", "MacBook Air", 5, .mac),
                    d("n", "MacBook Air", 7, .mac), d("b", " iphone 15 pro", 20)]
        XCTAssertEqual(DeviceNames.labels(list), ["a": "iPhone 15 Pro", "b": "iphone 15 pro (2)", "c": "iPhone 15 Pro (3)",
                                                  "m": "MacBook Air", "n": "MacBook Air (2)"])
        XCTAssertEqual(DeviceNames.labels(Array(list.dropFirst(2)))["b"], "iphone 15 pro", "alone now: no number")
    }
}
