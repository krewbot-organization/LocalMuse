#if os(macOS)
import XCTest
@testable import LocalMuseCore

/// 2026-12-20: a Finder rename was done in 0.4 s, then the driver listed the Desktop to check it and waited on a macOS
/// prompt nobody saw. The call timed out after 60 s and every look at the window was refused until the task ended.
final class CuaRenamePromptTests: XCTestCase {
    /// A driver that answers everything except set_value.
    private func fakeDriver() throws -> URL {
        let url = FileManager.default.temporaryDirectory.appendingPathComponent("fake-cua-\(UUID().uuidString)")
        try #"""
        #!/bin/sh
        while read -r line; do
          case "$line" in *'"set_value"'*|*notifications*) continue;; esac
          id=$(printf '%s' "$line" | sed 's/.*"id":\([0-9]*\).*/\1/')
          printf '{"jsonrpc":"2.0","id":%s,"result":{"ok":true}}\n' "$id"
        done
        """#.write(to: url, atomically: true, encoding: .utf8)
        try FileManager.default.setAttributes([.posixPermissions: 0o700], ofItemAtPath: url.path)
        addTeardownBlock { try? FileManager.default.removeItem(at: url) }
        return url
    }

    @MainActor
    func testARenameThatNeverAnswersEndsSoonAndTheNextLookWorks() async throws {
        let binary = try fakeDriver()
        let driver = CuaProcess(limit: { _, tool in tool == "set_value" ? 0.5 : 10 })
        defer { driver.stop() }
        try await driver.start(binary)
        do {
            _ = try await driver.request("tools/call", ["name": "set_value", "arguments": [String: String]()])
            XCTFail("set_value answered")
        } catch {
            XCTAssertEqual(error.localizedDescription, CuaProcess.noAnswer("set_value"))
        }
        XCTAssertFalse(driver.ready)
        try await driver.start(binary)
        let look = try await driver.request("tools/call", ["name": "get_window_state", "arguments": [String: String]()])
        XCTAssertEqual(look["ok"] as? Bool, true)
    }

    func testSetValueGetsLessTimeThanTheAgentsOwnLimit() {
        XCTAssertLessThan(CuaProcess.limit("tools/call", tool: "set_value"), 60)
        XCTAssertEqual(CuaProcess.limit("tools/call", tool: "run_steps"), 105)
        XCTAssertEqual(CuaProcess.limit("initialize", tool: nil), 12)
    }

    private func defaults() -> UserDefaults {
        let name = "FolderAccessTests.\(UUID().uuidString)"
        addTeardownBlock { UserDefaults().removePersistentDomain(forName: name) }
        return UserDefaults(suiteName: name)!
    }

    func testReadingAFolderNeverAsksMacOSFirst() {
        let access = FolderAccess(defaults: defaults()) { _ in XCTFail("opened the folder"); return 0 }
        XCTAssertEqual(access.state("folder-desktop"), .notAsked)
    }

    func testTheAnswerIsReadOnceAsked() {
        let store = defaults()
        let access = FolderAccess(defaults: store) { $0 == "Desktop" ? 0 : EPERM }
        access.ask("folder-desktop")
        access.ask("folder-documents")
        XCTAssertEqual(access.state("folder-desktop"), .on)
        XCTAssertEqual(access.state("folder-documents"), .off)
        XCTAssertEqual(access.state("folder-downloads"), .notAsked)
        // macOS lost its answer: one read may bring the prompt up, isn't waited for, and no later read opens the folder.
        let opened = expectation(description: "opened once")
        opened.assertForOverFulfill = true
        let reset = FolderAccess(defaults: store, wait: 0.2) { _ in opened.fulfill(); Thread.sleep(forTimeInterval: 2); return 0 }
        XCTAssertEqual(reset.state("folder-desktop"), .notAsked)
        XCTAssertEqual(reset.state("folder-desktop"), .notAsked)
        wait(for: [opened], timeout: 1)
    }
}
#endif
