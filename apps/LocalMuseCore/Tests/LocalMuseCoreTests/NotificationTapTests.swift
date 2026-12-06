// A tapped notification is handled on the main thread, and iOS's completion handler is called there: iOS calls
// the delegate on a background queue and its handler updates UIKit's snapshot, which aborts off the main
// thread (a tap that launched the iPhone app crashed it).
@testable import LocalMuseUI
import XCTest

final class NotificationTapTests: XCTestCase {
    @MainActor
    func testATapFromABackgroundQueueOpensItsChatAndCompletesOnTheMainThread() async {
        AppActions.shared.pending = nil
        let done = expectation(description: "completion handler")
        DispatchQueue.global().async {
            NotificationRouter.shared.tapped(["chatId": "c1"]) {
                XCTAssertTrue(Thread.isMainThread, "iOS's completion handler must be called on the main thread")
                done.fulfill()
            }
        }
        await fulfillment(of: [done], timeout: 5)
        XCTAssertEqual(AppActions.shared.pending, .openChat("c1"))
    }

    @MainActor
    func testABrowserTapOpensTheBrowser() async {
        let done = expectation(description: "completion handler")
        DispatchQueue.global().async { NotificationRouter.shared.tapped(["browserId": "b1", "chatId": "c1"]) { done.fulfill() } }
        await fulfillment(of: [done], timeout: 5)
        XCTAssertEqual(AppActions.shared.pending, .openBrowser("b1"))
    }
}
