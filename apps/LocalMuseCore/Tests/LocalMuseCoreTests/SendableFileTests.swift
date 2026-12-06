import Foundation
import XCTest
@testable import LocalMuseCore

/// A Messages attachment is the file at the path itself, and never one of KrewBot's forbidden files.
final class SendableFileTests: XCTestCase {
    private var root: URL!
    private var home: URL!

    override func setUpWithError() throws {
        root = FileManager.default.temporaryDirectory.appendingPathComponent("krewbot-sendable-\(UUID().uuidString)")
        home = root.appendingPathComponent("home")
        for dir in [".ssh", "Library/Application Support/KrewBot", "Documents"] {
            try FileManager.default.createDirectory(at: home.appendingPathComponent(dir), withIntermediateDirectories: true)
        }
        try Data("key".utf8).write(to: home.appendingPathComponent(".ssh/id_ed25519"))
        try Data("token".utf8).write(to: home.appendingPathComponent("Library/Application Support/KrewBot/host-token"))
        try Data("photo".utf8).write(to: home.appendingPathComponent("Documents/photo.jpg"))
    }

    override func tearDownWithError() throws {
        try? FileManager.default.removeItem(at: root)
    }

    private func check(_ rel: String) throws -> URL {
        try SendableFile.check(home.appendingPathComponent(rel).path, home: home.path)
    }

    func testAnOrdinaryFileIsSent() throws {
        XCTAssertEqual(try check("Documents/photo.jpg").lastPathComponent, "photo.jpg")
    }

    func testCredentialsAndKrewBotsDataAreRefused() {
        XCTAssertThrowsError(try check(".ssh/id_ed25519"))
        XCTAssertThrowsError(try check("Library/Application Support/KrewBot/host-token"))
        XCTAssertThrowsError(try check("Documents/../.ssh/id_ed25519"))
    }

    func testAFileReachedThroughALinkIsRefused() throws {
        let fm = FileManager.default
        try fm.createSymbolicLink(at: home.appendingPathComponent("Documents/report.pdf"),
                                  withDestinationURL: home.appendingPathComponent(".ssh/id_ed25519"))
        try fm.createSymbolicLink(at: home.appendingPathComponent("Shared"), withDestinationURL: home.appendingPathComponent(".ssh"))
        XCTAssertThrowsError(try check("Documents/report.pdf"))
        XCTAssertThrowsError(try check("Shared/id_ed25519"))
    }
}
