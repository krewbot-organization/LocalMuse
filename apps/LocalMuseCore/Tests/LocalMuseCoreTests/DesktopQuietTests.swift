import XCTest
@testable import LocalMuseCore

final class DesktopQuietTests: XCTestCase {
    private let now = Date(timeIntervalSince1970: 1_000_000)

    func testContinuesOnlyAfterAQuietMinute() {
        XCTAssertFalse(DesktopQuiet.mayContinue(personLast: now.addingTimeInterval(-59), now: now, locked: false, paused: false))
        XCTAssertTrue(DesktopQuiet.mayContinue(personLast: now.addingTimeInterval(-60), now: now, locked: false, paused: false))
    }

    func testNeverWhileLockedOrPaused() {
        let quiet = now.addingTimeInterval(-600)
        XCTAssertFalse(DesktopQuiet.mayContinue(personLast: quiet, now: now, locked: true, paused: false))
        XCTAssertFalse(DesktopQuiet.mayContinue(personLast: quiet, now: now, locked: false, paused: true))
    }

    func testOwnInputIsNotThePersons() {
        let before = now.addingTimeInterval(-300)
        let own = DesktopQuiet.Own(start: now.addingTimeInterval(-62), end: now.addingTimeInterval(-61), personBefore: before)
        // The newest event is KrewBot's own click: the person's last input is still the one before it.
        let last = DesktopQuiet.personLast(lastEvent: now.addingTimeInterval(-61.5), own: own)
        XCTAssertEqual(last, before)
        XCTAssertTrue(DesktopQuiet.mayContinue(personLast: last, now: now, locked: false, paused: false))
        // Input after KrewBot's action is the person's.
        let person = now.addingTimeInterval(-20)
        XCTAssertEqual(DesktopQuiet.personLast(lastEvent: person, own: own), person)
        XCTAssertFalse(DesktopQuiet.mayContinue(personLast: person, now: now, locked: false, paused: false))
        XCTAssertEqual(DesktopQuiet.personLast(lastEvent: person, own: nil), person)
    }

    func testEarlierOwnInputStaysKrewBots() {
        // A foreground hotkey, then a read: the newest event is still the hotkey's, from before the read.
        let before = now.addingTimeInterval(-300)
        let hotkey = DesktopQuiet.Own(start: now.addingTimeInterval(-8), end: now.addingTimeInterval(-7), personBefore: before)
        let atRead = DesktopQuiet.personLast(lastEvent: now.addingTimeInterval(-7.5), own: hotkey)
        let read = DesktopQuiet.Own(start: now.addingTimeInterval(-5), end: now.addingTimeInterval(-4), personBefore: atRead)
        let last = DesktopQuiet.personLast(lastEvent: now.addingTimeInterval(-7.5), own: read)
        XCTAssertEqual(last, before)
        XCTAssertFalse(DesktopQuiet.asks(personLast: last, now: now, quietSince: nil))
    }

    func testAsksAgainWhenThePersonIsBack() {
        let quiet = now.addingTimeInterval(-120)
        XCTAssertFalse(DesktopQuiet.asks(personLast: now.addingTimeInterval(-200), now: now, quietSince: quiet))
        // Back 40 s ago: past the usual 10 s, but after the quiet minute let the task go on.
        XCTAssertTrue(DesktopQuiet.asks(personLast: now.addingTimeInterval(-40), now: now, quietSince: quiet))
        XCTAssertFalse(DesktopQuiet.asks(personLast: now.addingTimeInterval(-40), now: now, quietSince: nil))
        XCTAssertTrue(DesktopQuiet.asks(personLast: now.addingTimeInterval(-3), now: now, quietSince: nil))
    }
}

final class DesktopTypingTests: XCTestCase {
    private let now = Date(timeIntervalSince1970: 1_000_000)

    func testWaitsForATypingPauseInAnotherApp() {
        XCTAssertTrue(DesktopQuiet.typing(lastKey: now.addingTimeInterval(-0.5), now: now, krewbotFront: false))
        XCTAssertFalse(DesktopQuiet.typing(lastKey: now.addingTimeInterval(-2), now: now, krewbotFront: false))
    }

    func testTypingTheRequestInKrewBotDoesNotCount() {
        XCTAssertFalse(DesktopQuiet.typing(lastKey: now.addingTimeInterval(-0.1), now: now, krewbotFront: true))
    }
}
