// When a Muse face is redrawn: still faces only at their blinks (and iPhone glances), moving ones every frame.
// A still face redrawn 8–30 times a second kept the idle Mac app at ~16% CPU.
import XCTest
@testable import LocalMuseUI

final class MuseFaceScheduleTests: XCTestCase {
    private func times(_ s: MuseFaceSchedule, from t0: Double, count: Int) -> [Double] {
        Array(s.entries(from: Date(timeIntervalSinceReferenceDate: t0), mode: .normal).prefix(count))
            .map(\.timeIntervalSinceReferenceDate)
    }

    func testAStillFaceIsDrawnOnlyAtItsBlinkEdges() {
        let s = MuseFaceSchedule(continuous: false, seed: 30, glances: false, paused: false)
        // One minute: the first frame, then two per blink (close, open), about 14 blinks.
        let ts = times(s, from: 1000, count: 200).filter { $0 < 1060 }
        XCTAssertLessThanOrEqual(ts.count, 1 + 2 * 15)
        for t in ts.dropFirst() {
            let phase = (t + 30).truncatingRemainder(dividingBy: MuseFaceSchedule.blinkEvery)
            // Just past a blink's start (closed) or just past its end (open again).
            XCTAssert(phase < 0.01 || abs(phase - MuseFaceSchedule.blinkFor) < 0.01, "a frame at phase \(phase)")
        }
        XCTAssertEqual(ts, ts.sorted())
    }

    func testAMovingFaceIsDrawnEveryFrame() {
        let s = MuseFaceSchedule(continuous: true, seed: 30, glances: false, paused: false)
        let ts = times(s, from: 1000, count: 31)
        XCTAssertEqual(ts.last! - ts.first!, 1, accuracy: 0.001)
    }

    func testGlancesAddFramesOnlyWhileTheEyesMove() {
        let s = MuseFaceSchedule(continuous: false, seed: 30, glances: true, paused: false)
        let ts = times(s, from: 1000, count: 2000).filter { $0 < 1060 }
        // Each 2.6 s glance eases over 0.35 s at 30 frames a second: ~11 frames, ~23 glances a minute, plus blinks.
        XCTAssertLessThan(ts.count, 23 * 13 + 2 * 15 + 1)
        for t in ts.dropFirst() {
            let g = t.truncatingRemainder(dividingBy: MuseFaceSchedule.glanceEvery)
            let b = (t + 30).truncatingRemainder(dividingBy: MuseFaceSchedule.blinkEvery)
            XCTAssert(g <= MuseFaceSchedule.glanceFor + 0.04 || g > MuseFaceSchedule.glanceEvery - 0.01 || b < 0.01 || abs(b - MuseFaceSchedule.blinkFor) < 0.01,
                      "a frame between glances and blinks at \(t)")
        }
    }

    func testPausedDrawsOnce() {
        let s = MuseFaceSchedule(continuous: true, seed: 30, glances: true, paused: true)
        XCTAssertEqual(times(s, from: 1000, count: 5), [1000])
    }
}
