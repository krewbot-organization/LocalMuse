// The first run's name step (name D18): a suggestion that's another assistant's name (this device's switcher, the
// account's) is drawn again; the field saves 1 to 60 characters.
import XCTest
@testable import LocalMuseUI

final class FirstRunNameTests: XCTestCase {
    func testASuggestionClashesWithAnotherAssistantIgnoringCaseAndSpaces() {
        XCTAssertTrue(FirstRunView.clashes("Juno", with: ["Ada", " juno "]))
        XCTAssertFalse(FirstRunView.clashes("Juno", with: ["Ada", "Junot"]))
        XCTAssertFalse(FirstRunView.clashes("Juno", with: []))
    }

    func testTheFieldTakesOneToSixtyCharacters() {
        XCTAssertTrue(FirstRunView.validName(" Remy "))
        XCTAssertFalse(FirstRunView.validName("   "))
        XCTAssertTrue(FirstRunView.validName(String(repeating: "a", count: 60)))
        XCTAssertFalse(FirstRunView.validName(String(repeating: "a", count: 61)))
    }
}
