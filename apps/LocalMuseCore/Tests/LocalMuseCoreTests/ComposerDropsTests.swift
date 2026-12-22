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

    /// Clicks, typing and scrolling reach the field under the drop layer; a drag looking for where it lands (its own
    /// event, or none when it comes from another app) finds the layer. It takes file drags only.
    func testTheDropLayerLetsClicksThroughAndTakesFileDragsOnly() {
        for type: NSEvent.EventType in [.leftMouseDown, .leftMouseUp, .rightMouseDown, .mouseMoved, .scrollWheel, .keyDown, .cursorUpdate] {
            XCTAssertTrue(ComposerFileDrops.DropView.passesThrough(type), "\(type)")
        }
        XCTAssertFalse(ComposerFileDrops.DropView.passesThrough(nil), "a drag from another app")
        XCTAssertFalse(ComposerFileDrops.DropView.passesThrough(.leftMouseDragged), "a drag from this app")
        let view = ComposerFileDrops.DropView()
        view.registerForDraggedTypes([.fileURL])
        XCTAssertEqual(view.registeredDraggedTypes, [.fileURL])
    }

    /// Only Cmd+V, only while the field has the keyboard, only in the composer's own window while it's the key window
    /// (a paste in Settings or another chat's window is never this composer's).
    func testThePasteMonitorTakesOnlyItsOwnCmdV() {
        let t = { (f: NSEvent.ModifierFlags, k: String, a: Bool, w: Bool, kw: Bool) in
            ComposerPasteMonitor.takes(flags: f, key: k, active: a, sameWindow: w, keyWindow: kw)
        }
        XCTAssertTrue(t(.command, "v", true, true, true))
        XCTAssertFalse(t(.command, "v", true, false, true), "another window")
        XCTAssertFalse(t(.command, "v", true, true, false), "its window isn't the key window")
        XCTAssertFalse(t(.command, "v", false, true, true), "the field doesn't have the keyboard")
        XCTAssertFalse(t([.command, .shift], "v", true, true, true), "Paste and Match Style")
        XCTAssertFalse(t([.command, .option], "v", true, true, true))
        XCTAssertFalse(t(.command, "c", true, true, true))
        let m = ComposerPasteMonitor()
        m.start { _ in true }
        m.stop()
        m.stop()
    }
}
#endif
