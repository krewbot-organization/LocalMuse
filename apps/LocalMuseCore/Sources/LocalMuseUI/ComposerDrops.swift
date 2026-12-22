#if os(macOS)
import AppKit
import SwiftUI
import UniformTypeIdentifiers

// Files dropped on, or pasted into, the Mac composer's message field become attachments. The field's own text view
// took a dropped file first and typed its path into the message (a screenshot dragged from its preview arrived as
// "/var/folders/…/Screenshot ….png"), and Cmd+V of an image did nothing. Text drops and text pastes are unchanged.

/// What the composer does with dropped or pasted files: files are attached; a folder can't be, so its path goes into
/// the message as before (the assistant can open it from there).
struct ComposerFiles: Equatable {
    var attach: [URL] = []
    var folderPaths: [String] = []

    static func sort(_ urls: [URL], isFolder: (URL) -> Bool = { (try? $0.resourceValues(forKeys: [.isDirectoryKey]))?.isDirectory == true }) -> ComposerFiles {
        var out = ComposerFiles()
        for url in urls where url.isFileURL {
            if isFolder(url) { out.folderPaths.append(url.path) } else { out.attach.append(url) }
        }
        return out
    }
}

/// What Cmd+V in the message field does. Text on the pasteboard is pasted as text, as always (a copied web page or a
/// message carries text and often an image too); otherwise copied files (Finder's Copy) and a copied image are attached.
enum ComposerPaste: Equatable {
    case text
    case files([URL])
    case image(Data, UTType)

    /// `files`: the file URLs on the pasteboard (folders left out: they paste as their name, as before).
    static func decide(hasText: Bool, files: [URL], image: (Data, UTType)?) -> ComposerPaste {
        if !files.isEmpty { return .files(files) } // Finder's Copy also puts the file's name as text: the file wins
        if hasText { return .text }
        if let image { return .image(image.0, image.1) }
        return .text
    }

    static func read(_ pb: NSPasteboard) -> ComposerPaste {
        let urls = (pb.readObjects(forClasses: [NSURL.self], options: [.urlReadingFileURLsOnly: true]) as? [URL]) ?? []
        let files = ComposerFiles.sort(urls).attach
        let hasText = pb.string(forType: .string)?.isEmpty == false
        var image: (Data, UTType)?
        if let png = pb.data(forType: .png) { image = (png, .png) }
        else if let tiff = pb.data(forType: .tiff), let rep = NSBitmapImageRep(data: tiff), let png = rep.representation(using: .png, properties: [:]) { image = (png, .png) }
        return decide(hasText: hasText, files: files, image: image)
    }
}

/// A see-through layer over the message field that takes file drags only. Clicks and typing go through it (it's never
/// hit), and a text drag still reaches the field; a file drag lands here instead of in the field's text.
struct ComposerFileDrops: NSViewRepresentable {
    let onFiles: ([URL]) -> Void

    func makeNSView(context: Context) -> DropView {
        let v = DropView()
        v.onFiles = onFiles
        v.registerForDraggedTypes([.fileURL])
        return v
    }

    func updateNSView(_ v: DropView, context: Context) { v.onFiles = onFiles }

    final class DropView: NSView {
        var onFiles: ([URL]) -> Void = { _ in }

        override func hitTest(_ point: NSPoint) -> NSView? { nil }

        private func urls(_ info: NSDraggingInfo) -> [URL] {
            (info.draggingPasteboard.readObjects(forClasses: [NSURL.self], options: [.urlReadingFileURLsOnly: true]) as? [URL]) ?? []
        }
        override func draggingEntered(_ info: NSDraggingInfo) -> NSDragOperation { urls(info).isEmpty ? [] : .copy }
        override func draggingUpdated(_ info: NSDraggingInfo) -> NSDragOperation { urls(info).isEmpty ? [] : .copy }
        override func performDragOperation(_ info: NSDraggingInfo) -> Bool {
            let found = urls(info)
            guard !found.isEmpty else { return false }
            onFiles(found)
            return true
        }
    }
}

/// Cmd+V while the message field has the keyboard: files and a copied image are attached instead of pasted as text.
/// A key-down monitor, since the field's text view handles Paste before any SwiftUI handler would see it.
@MainActor
final class ComposerPasteMonitor {
    nonisolated(unsafe) private var monitor: Any? // read in deinit, which is nonisolated
    /// The message field has the keyboard (kept in step with the composer's focus).
    var active = false

    func start(handle: @escaping (ComposerPaste) -> Bool) {
        stop()
        monitor = NSEvent.addLocalMonitorForEvents(matching: .keyDown) { [weak self] event in
            guard let self, event.modifierFlags.intersection(.deviceIndependentFlagsMask) == .command,
                  event.charactersIgnoringModifiers?.lowercased() == "v", self.active else { return event }
            let paste = ComposerPaste.read(.general)
            if case .text = paste { return event }
            return handle(paste) ? nil : event
        }
    }

    deinit { if let monitor { NSEvent.removeMonitor(monitor) } }

    func stop() {
        if let monitor { NSEvent.removeMonitor(monitor) }
        monitor = nil
    }
}
#endif
