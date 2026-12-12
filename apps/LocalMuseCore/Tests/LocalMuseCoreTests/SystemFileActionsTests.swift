// System files' Quick Look, Save/Share and Delete (the iPhone too, owner 2026-12-04): which files can be
// deleted, and the temp copies Quick Look and Share make, gone when they're done with or the download fails.
import XCTest
@testable import LocalMuseCore
@testable import LocalMuseUI

final class SystemFileActionsTests: XCTestCase {
    private var root: URL!

    override func setUpWithError() throws {
        root = FileManager.default.temporaryDirectory.appendingPathComponent("SystemFileActionsTests-\(UUID().uuidString)")
    }

    override func tearDownWithError() throws { try? FileManager.default.removeItem(at: root) }

    private func file(_ path: String, folder: Bool = false) -> SystemFile {
        SystemFile(name: (path as NSString).lastPathComponent, path: path, folder: folder, modifiedAt: 0, size: folder ? nil : 10, items: nil)
    }

    private func exists(_ url: URL) -> Bool { FileManager.default.fileExists(atPath: url.path) }

    /// A memory page is the assistant's to forget, so Delete isn't offered for it, on either app; any other file is.
    func testMemoryPagesAndFoldersCantBeDeleted() {
        XCTAssertTrue(SystemFileActions.canDelete(file("storage/video.mp4")))
        XCTAssertTrue(SystemFileActions.canDelete(file("notes.md")))
        XCTAssertTrue(SystemFileActions.canDelete(file("memoryless/a.txt")))
        XCTAssertFalse(SystemFileActions.canDelete(file("memory/SOUL.md")))
        XCTAssertFalse(SystemFileActions.canDelete(file("memory/pages/ana.md")))
        XCTAssertFalse(SystemFileActions.canDelete(file("storage", folder: true)))
        XCTAssertEqual(SystemFileActions.deleteTitle(file("storage/video.mp4")), "Delete video.mp4?")
    }

    /// Each copy gets a folder of its own (two files of one name never meet) and goes with it; nothing outside
    /// the copies' folder is ever removed.
    func testCopiesLiveInTheirOwnFolderAndGoWithIt() throws {
        let copies = SystemFileCopies(root: root)
        let a = try copies.place("report.pdf"), b = try copies.place("report.pdf")
        XCTAssertNotEqual(a, b)
        XCTAssertEqual(a.lastPathComponent, "report.pdf")
        try Data("a".utf8).write(to: a)
        try Data("b".utf8).write(to: b)
        copies.discard(a)
        XCTAssertFalse(exists(a.deletingLastPathComponent()))
        XCTAssertTrue(exists(b))

        let outside = FileManager.default.temporaryDirectory.appendingPathComponent("keep-\(UUID().uuidString)")
        try FileManager.default.createDirectory(at: outside, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: outside) }
        copies.discard(outside.appendingPathComponent("x"))
        copies.discard(root.appendingPathComponent("x"))
        XCTAssertTrue(exists(outside))
        XCTAssertTrue(exists(b))

        copies.discardAll()
        XCTAssertFalse(exists(root))
    }

    /// A name the server sent is written in the copy's own folder only: its last part, never ".", "..", empty or a
    /// dotfile, never outside the folder.
    func testServerNamesStayInTheirFolder() throws {
        let copies = SystemFileCopies(root: root)
        let a = try copies.place("../../../escaped.txt")
        XCTAssertEqual(a.lastPathComponent, "escaped.txt")
        XCTAssertEqual(a.deletingLastPathComponent().deletingLastPathComponent().path, root.standardizedFileURL.path)
        XCTAssertEqual(try copies.place("/etc/hosts").lastPathComponent, "hosts")
        for bad in [".", "..", "../..", "/"] {
            XCTAssertThrowsError(try copies.place(bad), bad)
        }
        // Leading dots are dropped, as the server does: a dotfile name is saved as a plain one, inside the folder.
        for (name, saved) in [(".zshrc", "zshrc"), ("a/.ssh", "ssh"), ("..hidden.txt", "hidden.txt"), ("...", "file"), ("", "file")] {
            let url = try copies.place(name)
            XCTAssertEqual(url.lastPathComponent, saved, name)
            XCTAssertEqual(url.deletingLastPathComponent().deletingLastPathComponent().path, root.standardizedFileURL.path, name)
        }
        // The temp folder is /var/…, a link to /private/var/…: either spelling of the folder takes a plain name.
        let tmp = FileManager.default.temporaryDirectory
        for folder in [tmp, tmp.resolvingSymlinksInPath()] {
            let url = try ServerFileName.url("report.pdf", in: folder.appendingPathComponent("x"))
            XCTAssertEqual(url.path, folder.appendingPathComponent("x/report.pdf").standardizedFileURL.path)
        }
    }

    /// A downloaded copy stays until it's closed; the sheet closing takes whatever's left; a failed download leaves
    /// nothing behind and says why; progress shows only while downloading.
    @MainActor
    func testTransferCleansUpItsCopies() async throws {
        let transfer = SystemFileTransfer(copies: SystemFileCopies(root: root))
        let first = await transfer.copy("a.png") { url, progress in
            progress(0.5)
            try Data("png".utf8).write(to: url)
        }
        let second = await transfer.copy("b.png") { url, _ in try Data("png".utf8).write(to: url) }
        let a = try XCTUnwrap(first), b = try XCTUnwrap(second)
        XCTAssertNil(transfer.progress)
        XCTAssertTrue(exists(a) && exists(b))

        transfer.discard(a)
        XCTAssertFalse(exists(a))
        XCTAssertTrue(exists(b))
        transfer.discardAll()
        XCTAssertFalse(exists(b))
        XCTAssertTrue(transfer.made.isEmpty)

        struct Gone: LocalizedError { var errorDescription: String? { "File not found" } }
        let failed = await transfer.copy("c.png") { url, _ in
            try Data("partial".utf8).write(to: url)
            throw Gone()
        }
        XCTAssertNil(failed)
        XCTAssertEqual(transfer.error, "File not found")
        XCTAssertTrue(transfer.made.isEmpty)
        XCTAssertEqual(try FileManager.default.contentsOfDirectory(atPath: root.path), [])
    }

    /// Delete's error shows under the file; a later success clears it.
    @MainActor
    func testDeleteReportsItsError() async {
        let transfer = SystemFileTransfer(copies: SystemFileCopies(root: root))
        struct Refused: LocalizedError { var errorDescription: String? { "Not allowed" } }
        let refused = await transfer.delete { throw Refused() }
        XCTAssertFalse(refused)
        XCTAssertEqual(transfer.error, "Not allowed")
        let done = await transfer.delete {}
        XCTAssertTrue(done)
        XCTAssertNil(transfer.error)
    }
}
