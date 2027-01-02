// For scripts/iphone-taps.sh: the app opens and shows its chat in a Simulator that has just started. Slow at first, so
// it waits long; what it says is about the Simulator, before any test counts.
import XCTest

final class SimulatorReadyUITests: XCTestCase {
    func testTheAppOpens() throws {
        XCTAssertTrue(try launchApp().composer.waitForExistence(timeout: 180), "the chat never showed")
    }
}
