// D200: the subscription shown live: a StoreKit change or the Manage subscription sheet closing reads the account's
// status now and a couple of times shortly after (the cloud hears from Apple a few seconds later), then stops.
@testable import LocalMuseCore
import XCTest

@MainActor
final class SubscriptionLiveTests: XCTestCase {
    final class Reads {
        var store = 0
        var status = 0
    }

    private func live(_ r: Reads, signedIn: Bool = true) -> SubscriptionLive {
        let l = SubscriptionLive(readStore: { r.store += 1 }, readStatus: { r.status += 1 }, signedIn: { signedIn })
        l.followUps = [.milliseconds(10), .milliseconds(20)]
        return l
    }

    private func wait(until done: @escaping () -> Bool) async {
        for _ in 0..<400 where !done() { try? await Task.sleep(for: .milliseconds(5)) }
    }

    func testAStoreKitUpdateReadsTheStatusNowAndShortlyAfterThenStops() async {
        let r = Reads(), l = live(r)
        l.storeChanged()
        await wait { r.status == 3 }
        XCTAssertEqual(r.status, 3, "now, and at each follow-up")
        XCTAssertEqual(r.store, 0, "StoreKit was read already")
        try? await Task.sleep(for: .milliseconds(80))
        XCTAssertEqual(r.status, 3, "no polling after")
    }

    func testClosingManageSubscriptionReadsStoreKitAndTheStatus() async {
        let r = Reads(), l = live(r)
        l.sheetClosed()
        await wait { r.status == 3 }
        XCTAssertEqual(r.store, 1)
        XCTAssertEqual(r.status, 3)
    }

    func testANewerChangeStartsOver() async {
        let r = Reads(), l = live(r)
        l.followUps = [.milliseconds(40)]
        l.storeChanged()
        l.storeChanged()
        await wait { r.status >= 3 }
        try? await Task.sleep(for: .milliseconds(80))
        XCTAssertEqual(r.status, 3, "the first one's follow-up was dropped")
    }

    func testForegroundReadsOnceAndSignedOutReadsNoStatus() async {
        let r = Reads(), l = live(r)
        let now = Date()
        l.foreground(now: now)
        l.foreground(now: now.addingTimeInterval(1))
        await wait { r.status == 1 }
        try? await Task.sleep(for: .milliseconds(30))
        XCTAssertEqual(r.store, 1)
        XCTAssertEqual(r.status, 1)
        let out = Reads(), o = live(out, signedIn: false)
        o.sheetClosed()
        await wait { out.store == 1 }
        try? await Task.sleep(for: .milliseconds(50))
        XCTAssertEqual(out.status, 0)
    }
}
