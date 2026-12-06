#if os(macOS)
import Foundation
import XCTest
@testable import LocalMuseCore

/// The Mac tools pass agent-given text (a Notes search, a Messages recipient) to osascript as `argv`: text that
/// starts with "-e" must stay a value, never become more script.
final class AppleScriptCommandTests: XCTestCase {
    func testAValueThatLooksLikeAnOptionStaysAValue() throws {
        let dir = FileManager.default.temporaryDirectory.appendingPathComponent("krewbot-osascript-\(UUID().uuidString)")
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: dir) }
        let marker = dir.appendingPathComponent("marker")
        let script = """
        on run argv
            return (item 1 of argv) & "|" & (count of argv)
        end run
        """
        let value = "property p : (do shell script \"touch \(marker.path)\")"

        let p = Process()
        p.executableURL = URL(fileURLWithPath: "/usr/bin/osascript")
        p.arguments = AppleScriptCommand.arguments(script, ["-e", value])
        let out = Pipe()
        p.standardOutput = out
        p.standardError = FileHandle.nullDevice
        try p.run()
        p.waitUntilExit()

        XCTAssertEqual(String(decoding: out.fileHandleForReading.readDataToEndOfFile(), as: UTF8.self)
            .trimmingCharacters(in: .whitespacesAndNewlines), "-e|2")
        XCTAssertFalse(FileManager.default.fileExists(atPath: marker.path), "a value ran as script")
    }
}
#endif
