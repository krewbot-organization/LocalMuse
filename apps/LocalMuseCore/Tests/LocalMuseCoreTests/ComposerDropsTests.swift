// Files dropped on, or pasted into, the Mac composer's message field are attached instead of typed in as their path;
// a folder's path still goes into the message; text drops and pastes are unchanged (ComposerDrops.swift).
#if os(macOS)
import AppKit
import SwiftUI
import UniformTypeIdentifiers
import XCTest
@testable import LocalMuseUI

@MainActor
final class ComposerDropsTests: XCTestCase {
    private let shot = URL(fileURLWithPath: "/var/folders/xy/T/TemporaryItems/NSIRD_screencaptureui_A/Screenshot 2026-12-22 at 00.21.46.png")
    private let doc = URL(fileURLWithPath: "/Users/me/Documents/notes.pdf")
    private let folder = URL(fileURLWithPath: "/Users/me/Projects", isDirectory: true)

    /// The screenshot dragged from its preview: attached, nothing typed. Several files: each attached. A folder: its path.
    func testDroppedFilesAreAttachedAndAFoldersPathIsTyped() {
        let isFolder: (URL) -> Bool = { $0 == self.folder }
        XCTAssertEqual(ComposerFiles.sort([shot], isFolder: isFolder), ComposerFiles(attach: [shot]))
        XCTAssertEqual(ComposerFiles.sort([shot, doc], isFolder: isFolder), ComposerFiles(attach: [shot, doc]))
        XCTAssertEqual(ComposerFiles.sort([doc, folder], isFolder: isFolder), ComposerFiles(attach: [doc], folderPaths: ["/Users/me/Projects"]))
        XCTAssertEqual(ComposerFiles.sort([URL(string: "https://example.com/a.png")!], isFolder: isFolder), ComposerFiles(), "web links aren't files")
    }

    func testPasteTextStaysTextFilesAndImagesAreAttached() {
        let png = (Data([0x89, 0x50]), UTType.png)
        XCTAssertEqual(ComposerPaste.decide(hasText: true, files: [], image: nil), .text)
        XCTAssertEqual(ComposerPaste.decide(hasText: true, files: [], image: png), .text, "a copied web page: its text, as before")
        XCTAssertEqual(ComposerPaste.decide(hasText: false, files: [], image: png), .image(png.0, .png), "a copied screenshot")
        XCTAssertEqual(ComposerPaste.decide(hasText: true, files: [doc], image: nil), .files([doc]), "Finder's Copy: the file, not its name")
        XCTAssertEqual(ComposerPaste.decide(hasText: false, files: [], image: nil), .text)
    }

    /// From a real pasteboard: a copied image (TIFF, as Preview and the screenshot tool put it) arrives as a PNG.
    func testAPastedImageIsReadFromThePasteboard() throws {
        let pb = NSPasteboard(name: .init("composer-test-\(UUID().uuidString)"))
        defer { pb.releaseGlobally() }
        let image = NSImage(size: NSSize(width: 4, height: 4))
        image.lockFocus(); NSColor.red.setFill(); NSRect(x: 0, y: 0, width: 4, height: 4).fill(); image.unlockFocus()
        pb.clearContents()
        pb.setData(try XCTUnwrap(image.tiffRepresentation), forType: .tiff)
        guard case .image(let data, let type) = ComposerPaste.read(pb) else { return XCTFail("an image") }
        XCTAssertEqual(type, .png)
        XCTAssertEqual(Array(data.prefix(4)), [0x89, 0x50, 0x4E, 0x47])
        pb.clearContents()
        pb.setString("hello", forType: .string)
        XCTAssertEqual(ComposerPaste.read(pb), .text)
    }

    /// The drop layer is never hit: clicks and typing reach the field under it. It takes file drags only.
    func testTheDropLayerTakesFileDragsOnlyAndIsNeverHit() {
        let view = ComposerFileDrops.DropView()
        view.registerForDraggedTypes([.fileURL])
        XCTAssertNil(view.hitTest(.zero))
        XCTAssertEqual(view.registeredDraggedTypes, [.fileURL])
    }

    func testThePasteMonitorStartsAndStops() {
        let m = ComposerPasteMonitor()
        m.start { _ in true }
        m.stop()
        m.stop()
    }
}
#endif
