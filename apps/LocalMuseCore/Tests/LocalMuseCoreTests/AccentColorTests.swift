// The asset catalog's AccentColor (what system controls draw with) is the theme's accent: it was ≈#78465E / #E4ABC6
// while MuseTheme.accent is #7A3E62 / #E7A6C8, so a toggle or a default button was a slightly different plum.
import Foundation
import XCTest
@testable import LocalMuseUI

final class AccentColorTests: XCTestCase {
    struct Catalog: Decodable {
        struct Entry: Decodable {
            struct Color: Decodable { let components: [String: String] }
            struct Appearance: Decodable { let value: String }
            let color: Color
            let appearances: [Appearance]?
        }
        let colors: [Entry]
    }

    func testAssetCatalogAccentMatchesTheTheme() throws {
        let url = URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
            .appendingPathComponent("Shared/Assets.xcassets/AccentColor.colorset/Contents.json")
        let catalog = try JSONDecoder().decode(Catalog.self, from: Data(contentsOf: url))
        func hex(_ e: Catalog.Entry) -> UInt {
            ["red", "green", "blue"].reduce(UInt(0)) { acc, k in (acc << 8) | UInt((Double(e.color.components[k]!)! * 255).rounded()) }
        }
        let light = try XCTUnwrap(catalog.colors.first { $0.appearances == nil })
        let dark = try XCTUnwrap(catalog.colors.first { $0.appearances?.contains { $0.value == "dark" } == true })
        XCTAssertEqual(String(hex(light), radix: 16), String(MuseTheme.accentHex.light, radix: 16))
        XCTAssertEqual(String(hex(dark), radix: 16), String(MuseTheme.accentHex.dark, radix: 16))
    }
}
