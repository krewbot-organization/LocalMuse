// Parking on the real path (the cloud's D117–D121, D126–D128; test plan PARK-04, PARK-05), its 14 days shortened
// by the suite (TEST_PARK_AFTER_MINUTES, D119), with the person's iPhone and Mac played by LocalMuseCore: the app
// coming to the front is a use (`devices.opened`) and moves the park date, a background reconnect isn't; the day
// before parking, the cloud wakes the assistant once for its notice. The notice itself goes out as a push (the
// devices are all dozing as it resumes), which the suite can't capture yet (D114). Side effects: the assistant's
// parking state in Postgres (the notice time, the parked state).
import XCTest
@testable import LocalMuseCore

final class ParkingTests: XCTestCase {
    var hosted: [String: JSONValue] = [:]
    var parkAfter: Double = 0

    override func setUp() async throws {
        _ = try Suite.require()
        parkAfter = try await Suite.ask("parking/on")["parkAfterSeconds"]?.number ?? 0
        guard parkAfter > 0, parkAfter <= 300 else { throw XCTSkip("the park time isn't shortened here (TEST_PARK_AFTER_MINUTES)") }
        hosted = try await Suite.ask("hosted/new")
    }

    override func tearDown() async throws {
        _ = try? await Suite.ask("parking/off")
    }

    var id: JSONValue { hosted["id"]! }

    func parking() async throws -> [String: JSONValue] { try await Suite.ask("hosted/parking", ["id": id]) }

    /// Joins with the hosted assistant's Apple ID (D184); a later device is allowed by the first (D172).
    @MainActor
    func pair(_ i: Install, platform: Platform) async throws -> ServerCredentials {
        let (creds, account) = try await joinHosted(hosted, i, name: "Parking \(platform)", platform: platform, approver: first)
        if first == nil { first = account }
        return creds
    }

    /// The first device's sign-in: it approves the next.
    @MainActor var first: KrewBotAccount?

    @MainActor
    func testOpeningTheAppIsAUseAndTheNoticeWakeCountsFromIt() async throws {
        let phone = try Install(hardware("hosted"))
        let phoneCreds = try await pair(phone, platform: .iphone)
        let mac = try Install(hardware("mac"), kind: .deviceCheck)
        let macCreds = try await pair(mac, platform: .mac)

        // Long enough after the creation that a park date counted from the open can't be taken for one from creation.
        let first = try await parking()
        let created = try XCTUnwrap(first["createdAt"]?.number)
        let apart = created + 12 - Date().timeIntervalSince1970
        if apart > 0 { try await Task.sleep(nanoseconds: UInt64(apart * 1e9)) }

        // The iPhone app comes to the front: one devices.opened once connected (D126). Then it goes to the back.
        let s = phone.session(phoneCreds)
        s.start()
        s.cameToFront()
        try await Suite.wait("the iPhone connected", timeout: 60) { s.state == .connected }
        try await Task.sleep(nanoseconds: 1_000_000_000)
        let used = Date().timeIntervalSince1970
        s.leftFront()
        s.stop()

        // The Mac app connects in the background (never to the front): not a use. It stays, dozing once it sleeps.
        let m = mac.session(macCreds, platform: .mac)
        m.start()
        defer { m.stop() }
        try await Suite.wait("the Mac connected", timeout: 60) { m.state == .connected }

        _ = try await Suite.ask("hosted/asleep", ["id": id])
        let p = try await parking()
        let noticeAt = try XCTUnwrap(p["parkNoticeAt"]?.number, "the idle hand-over stored the notice wake: \(p)")
        let lead = (parkAfter / 14).rounded()
        // Counted from the app's open (D117), not from creation (D127), and not from the Mac's background connect.
        XCTAssertGreaterThan(noticeAt, created + parkAfter - lead + 1, "the open moved the park date: \(p)")
        XCTAssertEqual(noticeAt, used + parkAfter - lead, accuracy: 8, "counted from the open: \(p)")

        // At the notice time the cloud wakes it once and it says it at once, as it resumes: through the push path to
        // the devices, all dozing then (the Mac too; it hears it as a push). The suite can't see a push here (D114:
        // no push capture), so what's checked is the cloud's side: woken for the notice, the notice time used up.
        try await Suite.wait("the notice wake", timeout: noticeAt - Date().timeIntervalSince1970 + 90) {
            (try? await self.parking())?["parkNoticeAt"]?.number == nil
        }
        let after = try await parking()
        XCTAssertNil(after["parkedSince"]?.number, "not parked yet: \(after)")
    }
}
