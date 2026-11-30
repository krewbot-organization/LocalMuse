// During a move to the cloud the Mac running the assistant stays awake whatever its setting says, on battery too
// (the cloud's §7.4, test plan MOVE-12), and lets go once the move is done or failed; otherwise the settings hold
// it, on AC power only, and only in Host mode (A13).
import XCTest
@testable import LocalMuseCore

final class KeepAwakeHoldTests: XCTestCase {
    private func migration(_ phase: String) throws -> MigrationStatus {
        try JSONDecoder().decode(MigrationStatus.self, from: Data(#"{"phase":"\#(phase)","target":"KrewBot cloud","checks":[]}"#.utf8))
    }

    func testAMoveKeepsTheMacAwakeWhileItRunsWhateverTheSetting() throws {
        let off = PowerInfo()
        for phase in ["setting_up", "copying", "checking", "ready", "handing_off"] {
            for ac in [true, false] {
                let h = KeepAwakeHold.holds(hosting: true, migration: try migration(phase), onACPower: ac, power: off)
                XCTAssertTrue(h.system, "\(phase), on \(ac ? "AC" : "battery"): kept awake")
                XCTAssertFalse(h.disk, "the disk setting is the person's")
            }
        }
        // Waiting for an admin, approved but not started, done, failed (Try again starts it anew): the setting decides.
        for phase in ["idle", "requested", "approved", "moved", "failed"] {
            XCTAssertFalse(KeepAwakeHold.holds(hosting: true, migration: try migration(phase), onACPower: true, power: off).system, phase)
        }
        XCTAssertFalse(KeepAwakeHold.holds(hosting: true, migration: nil, onACPower: false, power: off).system)
    }

    func testOtherwiseTheSettingsHoldItOnACPowerInHostModeOnly() throws {
        let on = PowerInfo(keepAwake: true, keepDiskAwake: true)
        XCTAssertTrue(KeepAwakeHold.holds(hosting: true, migration: nil, onACPower: true, power: on) == (true, true))
        XCTAssertTrue(KeepAwakeHold.holds(hosting: true, migration: nil, onACPower: false, power: on) == (false, false), "on battery: no")
        // Connect mode (the assistant runs elsewhere): nothing, a move's status included.
        XCTAssertTrue(KeepAwakeHold.holds(hosting: false, migration: try migration("copying"), onACPower: true, power: on) == (false, false))
    }
}
