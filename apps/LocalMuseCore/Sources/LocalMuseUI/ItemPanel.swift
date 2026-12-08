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

    /// Opens `item` beside the chat (the assistant's panel makes way: one panel on the right at a time).
    func show(_ item: OpenItem) {
        withAnimation(.snappy) {
            AssistantPanelState.shared.open = false
            self.item = item
        }
    }

    func close() {
        withAnimation(.snappy) { item = nil }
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
            HStack(spacing: 10) {
                Text(title).font(.headline).lineLimit(1).truncationMode(.middle)
                Spacer(minLength: 8)
                menu
                Button(action: close) { Image(systemName: "xmark").frame(width: 28, height: 28).contentShape(Rectangle()) }
                    .buttonStyle(.plain)
                    .foregroundStyle(.secondary)
                    .keyboardShortcut(.cancelAction)
                    .panelTip("Close")
                    .accessibilityLabel("Close")
            }
            .padding(.leading, 18).padding(.trailing, 12)
            .frame(height: 52)
            Divider()
            content
                .frame(maxWidth: .infinity, maxHeight: .infinity)
        }
        .background(MuseTheme.canvas)
        .overlay(alignment: .leading) { MuseTheme.line.frame(width: 1).ignoresSafeArea() }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("itemPanel")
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
                } label: { Image(systemName: "ellipsis").frame(width: 28, height: 28) }
                    .menuIndicator(.hidden).menuStyle(.borderlessButton).fixedSize()
                    .panelTip("More")
                    .accessibilityLabel("Space options")
            }
        case .file(let f):
            if let file {
                Menu {
                    Button("Open in \(defaultApp(file) ?? "its app")", systemImage: "arrow.up.forward.app") { NSWorkspace.shared.open(file) }
                    ShareLink(item: file) { Label("Share…", systemImage: "square.and.arrow.up") }
                    Button("Show in Library", systemImage: "books.vertical") { close(); navigate?(.library) }
                } label: { Image(systemName: "ellipsis").frame(width: 28, height: 28) }
                    .menuIndicator(.hidden).menuStyle(.borderlessButton).fixedSize()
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
