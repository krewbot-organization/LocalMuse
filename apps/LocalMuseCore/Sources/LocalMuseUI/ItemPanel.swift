// The Mac's item panel (2026-12-07): what a chat's card opens (a Space, a document, a picture), on the right of the
// window beside the chat, as Muse opens what it makes. Its bar has the item's name, a … menu and an X; the chat
// stays where it was.
#if os(macOS)
import AppKit
import LocalMuseCore
import SwiftUI

enum OpenItem: Hashable {
    case space(String)
    case file(LocalMuseCore.LibraryItem)
}

@Observable
final class ItemPanelState {
    static let shared = ItemPanelState()
    private(set) var item: OpenItem?
    /// Widened over the chat to the whole window (its sidebar button, Muse's); back beside the chat with it again.
    var expanded = false

    /// Opens `item` beside the chat (the assistant's panel makes way: one panel on the right at a time).
    func show(_ item: OpenItem) {
        withAnimation(.snappy) {
            AssistantPanelState.shared.open = false
            self.item = item
        }
    }

    func close() {
        withAnimation(.snappy) { item = nil; expanded = false }
    }

    func toggleExpanded() {
        withAnimation(.snappy) { expanded.toggle() }
    }

    /// About half of what's beside the rail, as Muse's, while the chat keeps 480 pt.
    static func width(room: CGFloat) -> CGFloat { min(max(room * 0.5, 420), 900) }
}

struct ItemPanel: View {
    let session: Session
    let item: OpenItem
    let close: () -> Void
    @Environment(\.museNavigate) private var navigate
    @State private var file: URL?
    @State private var error: String?

    var body: some View {
        VStack(spacing: 0) {
            bar
            content
                .frame(maxWidth: .infinity, maxHeight: .infinity)
        }
        .background(MuseTheme.canvas)
        .overlay(alignment: .leading) { MuseTheme.line.frame(width: 1).ignoresSafeArea() }
        // From the window's top edge, as Muse's: its bar is the title bar there.
        .ignoresSafeArea(.container, edges: .top)
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("itemPanel")
    }

    /// Muse's bar, from the window's top edge: the sidebar button (the whole window, or back beside the chat), the
    /// name, then … and X; a hairline under it. Its empty space is the title bar (a drag moves the window).
    private var bar: some View {
        HStack(spacing: 4) {
            barButton(ItemPanelState.shared.expanded ? "Show the chat" : "Expand", symbol: "sidebar.left") {
                ItemPanelState.shared.toggleExpanded()
            }
            Text(title)
                .font(.system(size: 16, weight: .medium))
                .foregroundStyle(MuseTheme.ink)
                .lineLimit(1).truncationMode(.middle)
                .padding(.leading, 6)
            Spacer(minLength: 8)
            menu
            barButton("Close", symbol: "xmark", action: close).keyboardShortcut(.cancelAction)
        }
        .padding(.horizontal, 12)
        .frame(height: 60)
        .frame(maxWidth: .infinity)
        .background(MuseTheme.surface.opacity(0.6))
        .titleBarStrip()
        .overlay(alignment: .bottom) { MuseTheme.line.frame(height: 1) }
    }

    private func barButton(_ label: String, symbol: String, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            Image(systemName: symbol).font(.system(size: 15, weight: .regular))
                .frame(width: 32, height: 32).contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .foregroundStyle(MuseTheme.ink.opacity(0.75))
        .panelTip(label)
        .accessibilityLabel(label)
    }

    private var space: Space? {
        guard case .space(let name) = item else { return nil }
        return session.spaces.first { $0.name == name }
    }

    private var title: String {
        switch item {
        case .space(let name): space?.title ?? name
        case .file(let f): f.name
        }
    }

    @ViewBuilder private var content: some View {
        switch item {
        case .space(let name):
            if space == nil {
                ContentUnavailableView("This Space was deleted", systemImage: "rectangle.on.rectangle.slash")
            } else {
                SpacePageContent(session: session, name: name).id(name)
            }
        case .file(let f):
            ZStack {
                if let file { QuickLookView(url: file) }
                else if let error { ContentUnavailableView("Couldn't open \(f.name)", systemImage: "exclamationmark.triangle", description: Text(error)) }
                else { ProgressView() }
            }
            .task(id: f.id) {
                file = nil
                error = nil
                do { file = try await session.downloadLibraryItem(f) } catch { self.error = error.localizedDescription }
            }
        }
    }

    @ViewBuilder private var menu: some View {
        switch item {
        case .space(let name):
            if let space {
                Menu {
                    Button("Open as a page", systemImage: "arrow.up.left.and.arrow.down.right") { close(); navigate?(.space(name)) }
                    Button(space.pinned ? "Unpin" : "Pin to the sidebar", systemImage: space.pinned ? "pin.slash" : "pin") {
                        Task { try? await session.setSpacePinned(name, pinned: !space.pinned) }
                    }
                } label: { Image(systemName: "ellipsis").font(.system(size: 15)).frame(width: 32, height: 32) }
                    .menuIndicator(.hidden).menuStyle(.borderlessButton).fixedSize()
                    .tint(MuseTheme.ink.opacity(0.75))
                    .panelTip("More")
                    .accessibilityLabel("Space options")
            }
        case .file(let f):
            if let file {
                Menu {
                    Button("Open in \(defaultApp(file) ?? "its app")", systemImage: "arrow.up.forward.app") { NSWorkspace.shared.open(file) }
                    ShareLink(item: file) { Label("Share…", systemImage: "square.and.arrow.up") }
                    Button("Show in Library", systemImage: "books.vertical") { close(); navigate?(.library) }
                } label: { Image(systemName: "ellipsis").font(.system(size: 15)).frame(width: 32, height: 32) }
                    .menuIndicator(.hidden).menuStyle(.borderlessButton).fixedSize()
                    .tint(MuseTheme.ink.opacity(0.75))
                    .panelTip("More")
                    .accessibilityLabel("\(f.name) options")
            }
        }
    }

    private func defaultApp(_ url: URL) -> String? {
        NSWorkspace.shared.urlForApplication(toOpen: url).map { FileManager.default.displayName(atPath: $0.path).replacingOccurrences(of: ".app", with: "") }
    }
}
#endif
