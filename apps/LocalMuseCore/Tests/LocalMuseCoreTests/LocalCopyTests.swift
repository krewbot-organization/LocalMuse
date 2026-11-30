// The Mac app's erase of the read-only local copy at launch in Connect mode (the cloud's §7.7): LocalCopy runs the
// real server's `erase-local-copy` (from this repo, by bun) on a data folder seeded with a move to the cloud.
#if os(macOS)
import Foundation
import XCTest
@testable import LocalMuseCore

final class LocalCopyTests: XCTestCase {
    private let day = 86_400_000.0
    private var home: URL!

    override func setUpWithError() throws {
        home = FileManager.default.temporaryDirectory.appendingPathComponent("krewbot-local-copy-\(UUID().uuidString)")
        try FileManager.default.createDirectory(at: home, withIntermediateDirectories: true)
    }

    override func tearDownWithError() throws {
        try? FileManager.default.removeItem(at: home)
    }

    private var server: URL {
        URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
            .deletingLastPathComponent().deletingLastPathComponent().appendingPathComponent("server")
    }

    private func bun() throws -> URL {
        guard let b = ["\(NSHomeDirectory())/.bun/bin/bun", "/opt/homebrew/bin/bun", "/usr/local/bin/bun"]
            .first(where: { FileManager.default.isExecutableFile(atPath: $0) }) else { throw XCTSkip("bun not installed") }
        return URL(fileURLWithPath: b)
    }

    private var dataDir: URL { home.appendingPathComponent("Library/Application Support/KrewBot") }
    private var userDir: URL { home.appendingPathComponent("KrewBot") }

    /// A data folder whose assistant moved to the cloud `ago` ms ago.
    private func seed(movedAgo ago: Double) throws {
        let p = Process()
        p.executableURL = try bun()
        p.arguments = ["test/support/seed-local-copy.ts", dataDir.path, userDir.path, String(Int(Date().timeIntervalSince1970 * 1000 - ago))]
        p.currentDirectoryURL = server
        try p.run()
        p.waitUntilExit()
        XCTAssertEqual(p.terminationStatus, 0)
    }

    private func erase() async throws -> String? {
        // Never the real data or Keychain: this test's home, and the secrets in a file there.
        let env = [
            "HOME": home.path, "PATH": "/usr/bin:/bin", "KREWBOT_DATA_DIR": dataDir.path, "KREWBOT_USER_DIR": userDir.path,
            "KREWBOT_SECRETS": "file", "KREWBOT_SECRET_KEY": String(repeating: "k", count: 43),
        ]
        return await LocalCopy.eraseIfExpired(server: try bun(), arguments: ["run", "src/main.ts"], currentDirectory: server,
                                              environment: env, dataDir: dataDir)
    }

    private var db: String { dataDir.appendingPathComponent("krewbot.sqlite").path }

    /// UX-07: the Mac offers "Open the local copy" only while its copy's days last.
    func testKeptWhileItsDaysLast() {
        let saved = LocalCopy.until
        defer { LocalCopy.until = saved }
        LocalCopy.until = nil
        XCTAssertFalse(LocalCopy.kept(), "never moved: nothing to open")
        LocalCopy.until = Date().addingTimeInterval(3600)
        XCTAssertTrue(LocalCopy.kept())
        XCTAssertFalse(LocalCopy.kept(now: Date().addingTimeInterval(7200)), "erased once its days are over")
    }

    func testDueOnceTheRememberedDateHasPassed() {
        let saved = LocalCopy.until
        defer { LocalCopy.until = saved }
        LocalCopy.until = Date().addingTimeInterval(3600)
        XCTAssertFalse(LocalCopy.due())
        XCTAssertTrue(LocalCopy.due(now: Date().addingTimeInterval(7200)))
        LocalCopy.until = nil
        XCTAssertTrue(LocalCopy.due())
    }

    func testNothingToDoWithoutAKrewBotDataFolder() async throws {
        let outcome = try await erase()
        XCTAssertNil(outcome)
    }

    func testKeptWhileItsSevenDaysLast() async throws {
        try seed(movedAgo: 6 * day)
        let outcome = try await erase()
        XCTAssertEqual(outcome, "kept")
        XCTAssertTrue(FileManager.default.fileExists(atPath: db))
    }

    func testErasedOnceItsSevenDaysAreOver() async throws {
        try seed(movedAgo: 8 * day)
        let outcome = try await erase()
        XCTAssertEqual(outcome, "erased")
        XCTAssertFalse(FileManager.default.fileExists(atPath: db))
        XCTAssertFalse(FileManager.default.fileExists(atPath: userDir.appendingPathComponent("memory").path))
    }
}
#endif
