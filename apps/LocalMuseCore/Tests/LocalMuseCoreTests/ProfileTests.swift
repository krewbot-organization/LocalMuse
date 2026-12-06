// The Mac sidebar's profile (2026-11-27): the initials in its circle (Sign in with Apple itself is main's, tested in
// AccountTests).
import XCTest
#if os(macOS)
@testable import LocalMuseUI

final class ProfileTests: XCTestCase {
    func testInitials() {
        XCTAssertEqual(Initials.letters("Alberto Sconfienza"), "AS")
        XCTAssertEqual(Initials.letters("Cher"), "C")
        XCTAssertEqual(Initials.letters("anna.maria@example.com"), "A")
        XCTAssertEqual(Initials.letters(""), "?")
    }
}
#endif
