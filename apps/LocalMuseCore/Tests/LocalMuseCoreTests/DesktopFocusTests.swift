import XCTest
@testable import LocalMuseCore

final class DesktopFocusTests: XCTestCase {
    private let window: [String: JSONValue] = [
        "pid": .number(42), "window_id": .number(18), "delivery_mode": .string("background")
    ]

    func testBackgroundWindow() {
        for tool in ["hotkey", "click", "type_text", "scroll"] {
            XCTAssertFalse(DesktopFocus.mayTakeFocus(tool: tool, input: window))
        }
    }

    func testUnscopedOrAmbiguousShortcutsStillRequireFocusCheck() {
        for key in window.keys {
            var args = window
            args.removeValue(forKey: key)
            XCTAssertTrue(DesktopFocus.mayTakeFocus(tool: "hotkey", input: args))
        }
        let changes: [String: JSONValue] = [
            "scope": .string("desktop"), "target": .object(["kind": .string("desktop")]),
            "pid": .number(0), "window_id": .number(-1), "delivery_mode": .string("foreground")
        ]
        for (key, value) in changes {
            var args = window
            args[key] = value
            XCTAssertTrue(DesktopFocus.mayTakeFocus(tool: "hotkey", input: args))
        }
    }

    func testForegroundAndBatchChecksRemain() {
        for tool in ["run_steps", "run_script", "launch_app", "bring_to_front"] {
            XCTAssertTrue(DesktopFocus.mayTakeFocus(tool: tool, input: window))
        }
        XCTAssertTrue(DesktopFocus.mayTakeFocus(tool: "click", input: ["scope": .string("desktop")]))
        XCTAssertTrue(DesktopFocus.mayTakeFocus(tool: "click", input: ["delivery_mode": .string("foreground")]))
    }
}
