// The desktop panel asked for its status every 2 s for as long as a chat was open, and drew itself again for each
// answer, even the same one. Now: every 2 s only while the assistant works or a Mac shows something, every 15 s
// when all is quiet, and the same answer again changes nothing.
import XCTest
@testable import LocalMuseCore
@testable import LocalMuseUI

@MainActor
final class DesktopPollTests: XCTestCase {
    private func state(task: String? = nil, step: String = "", queue: [String] = [], choices: String = "[]") throws -> DesktopState {
        let mac = """
            {"id": "m1", "name": "Mac", "app": "", "step": "\(step)", "online": true, "paused": false, "focus": false,
             "task": \(task.map { "\"\($0)\"" } ?? "null"), "queue": \(queue)}
            """
        return try JSONDecoder().decode(DesktopState.self, from: Data(#"{"macs": [\#(mac)], "choices": \#(choices), "preview": null}"#.utf8))
    }

    func testTheSameAnswerAgainIsEqualSoThePanelIsNotDrawnAgain() throws {
        XCTAssertEqual(try state(), try state())
        XCTAssertEqual(try state(task: "t1", step: "Opening Notes"), try state(task: "t1", step: "Opening Notes"))
        XCTAssertNotEqual(try state(), try state(task: "t1"), "a new task is a new answer")
        XCTAssertNotEqual(try state(task: "t1", step: "a"), try state(task: "t1", step: "b"))
    }

    func testStatusIsAskedEvery2sWhileTheAssistantWorksOrAMacShowsSomething() throws {
        XCTAssertEqual(DesktopActivity.pollEvery(preview: false, working: true, state: nil), .seconds(2))
        XCTAssertEqual(DesktopActivity.pollEvery(preview: false, working: false, state: try state(task: "t1")), .seconds(2))
        XCTAssertEqual(DesktopActivity.pollEvery(preview: false, working: false, state: try state(queue: ["\"next\""])), .seconds(2))
        XCTAssertEqual(DesktopActivity.pollEvery(preview: false, working: false, state: try state(step: "Waiting for you")), .seconds(2))
        let choice = #"[{"task": "t2", "label": "Which Mac?"}]"#
        XCTAssertEqual(DesktopActivity.pollEvery(preview: false, working: false, state: try state(choices: choice)), .seconds(2))
        XCTAssertEqual(DesktopActivity.pollEvery(preview: true, working: false, state: nil), .milliseconds(900))
    }

    func testWhenAllIsQuietStatusIsAskedEvery15s() throws {
        XCTAssertEqual(DesktopActivity.pollEvery(preview: false, working: false, state: try state()), .seconds(15))
        XCTAssertEqual(DesktopActivity.pollEvery(preview: false, working: false, state: nil), .seconds(15))
    }
}
