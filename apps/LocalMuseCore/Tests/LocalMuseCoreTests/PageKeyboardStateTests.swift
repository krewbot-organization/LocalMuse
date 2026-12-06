import XCTest
@testable import LocalMuseCore

/// The iPhone page keyboard in a taken-over browser (owner 2026-12-05: it couldn't be dismissed).
final class PageKeyboardStateTests: XCTestCase {
    func testFollowsEachTapOnAFieldOrElsewhere() {
        var k = PageKeyboardState()
        k.replied(tap: k.tapped(), typing: true)
        XCTAssertTrue(k.up)
        k.replied(tap: k.tapped(), typing: false)
        XCTAssertFalse(k.up)
    }

    func testAnOlderTapsLateReplyDoesntOverrideANewerOne() {
        var k = PageKeyboardState()
        let field = k.tapped(), elsewhere = k.tapped()
        k.replied(tap: elsewhere, typing: false)
        k.replied(tap: field, typing: true)
        XCTAssertFalse(k.up)
    }

    func testLoweredStaysDownUntilANewTapLandsOnAField() {
        var k = PageKeyboardState()
        k.replied(tap: k.tapped(), typing: true)
        // A tap on the field again, then Done before its reply: the reply doesn't raise it again.
        let before = k.tapped()
        k.lowered()
        XCTAssertFalse(k.up)
        k.replied(tap: before, typing: true)
        XCTAssertFalse(k.up)
        // A tap elsewhere keeps it down; a new tap on a field raises it.
        k.replied(tap: k.tapped(), typing: false)
        XCTAssertFalse(k.up)
        k.replied(tap: k.tapped(), typing: true)
        XCTAssertTrue(k.up)
    }
}
