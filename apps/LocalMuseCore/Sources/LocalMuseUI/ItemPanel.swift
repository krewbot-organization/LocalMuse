// The Mac's item panel (2026-12-07): what a chat's card opens (a Space, a document, a picture, a browser), on the
// right of the window beside the chat, as Muse opens what it makes. Its bar has the item's name, a … menu and an X; the chat
// stays where it was.
#if os(macOS)
import AppKit
import LocalMuseCore
import SwiftUI

enum BrowserPanelStatus {
    static func label(_ browser: BrowserInfo, chatBusy: Bool, workers: [Worker]) -> String {
        if browser.takenOver { return "You're in control" }
        let active = workers.contains {
            $0.state == .running && ($0.id == browser.chatId || $0.chatId == browser.chatId)
        }
        return chatBusy || active ? "Working" : "Done"
    }
}

enum OpenItem: Hashable {
    case space(String)
    case file(LocalMuseCore.LibraryItem)
    /// A browser's live view, the chat's other open browsers as tabs above it (Muse's, owner 2026-12-08).
    case browser(chatId: String, id: String)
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

    /// Another of the panel's browser tabs, in place (no slide).
    func select(_ item: OpenItem) { self.item = item }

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
        // AppKit takes clicks in the window toolbar, even when transparent. Only the
        // background extends under it, so the entire row of controls stays clickable.
        .background { MuseTheme.canvas.ignoresSafeArea(.container, edges: .top) }
        .overlay(alignment: .leading) { MuseTheme.line.frame(width: 1).ignoresSafeArea() }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("itemPanel")
    }

    /// The panel bar: the sidebar button (the whole window, or back beside the chat), the
    /// name, then … and X; a hairline under it. Its empty space is the title bar (a drag moves the window).
    private var bar: some View {
        HStack(spacing: 4) {
            barButton(ItemPanelState.shared.expanded ? "Show the chat" : "Expand", symbol: "sidebar.left") {
                ItemPanelState.shared.toggleExpanded()
            }
            VStack(alignment: .leading, spacing: 1) {
                Text(title)
                    .font(.system(size: 16, weight: .medium))
                    .foregroundStyle(MuseTheme.ink)
                    .lineLimit(1).truncationMode(.middle)
                if let subtitle {
                    Text(subtitle).font(.caption).foregroundStyle(.secondary).lineLimit(1)
                }
            }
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
        case .browser(let chatId, let id):
            // What the user asked for, as Muse names its task; else the chat's name.
            BrowserOpenings.request(for: id, in: session.messages[chatId] ?? [])
                ?? session.chats.first { $0.id == chatId }?.title ?? "Browser"
        }
    }

    /// Under a browser's title: where it stands, and the site ("Working · weather.com").
    private var subtitle: String? {
        guard case .browser(let chatId, _) = item else { return nil }
        guard let b = shownBrowser else { return "Closed" }
        let state = BrowserPanelStatus.label(b, chatBusy: session.chats.first { $0.id == chatId }?.busy == true,
                                             workers: session.workers)
        let site = BrowserOpenings.domain(b.url)
        return site.isEmpty ? state : "\(state) · \(site)"
    }

    /// The chat's open browsers (the panel's tabs).
    private var chatBrowsers: [BrowserInfo] {
        guard case .browser(let chatId, _) = item else { return [] }
        return session.browsers.filter { $0.chatId == chatId }
    }

    /// The tab shown: the one chosen, else (it closed) the first still open.
    private var shownBrowser: BrowserInfo? {
        guard case .browser(_, let id) = item else { return nil }
        return chatBrowsers.first { $0.id == id } ?? chatBrowsers.first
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
        case .browser(let chatId, _):
            VStack(spacing: 0) {
                if chatBrowsers.count > 1 { browserTabs(chatId: chatId) }
                if let b = shownBrowser {
                    BrowserView(session: session, browserId: b.id).id(b.id)
                } else {
                    ContentUnavailableView("Browser closed", systemImage: "globe",
                                           description: Text("Its browsers closed when the reply was done."))
                }
            }
        }
    }

    /// One tab per open browser in the chat, as Muse's: its state and site; the shown one raised.
    private func browserTabs(chatId: String) -> some View {
        let busy = session.chats.first { $0.id == chatId }?.busy == true
        return ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 6) {
                ForEach(chatBrowsers) { b in
                    let on = b.id == shownBrowser?.id
                    let site = BrowserOpenings.domain(b.url)
                    Button { ItemPanelState.shared.select(.browser(chatId: chatId, id: b.id)) } label: {
                        HStack(spacing: 6) {
                            if b.takenOver {
                                Image(systemName: "hand.raised").foregroundStyle(.orange)
                            } else if busy {
                                ProgressView().controlSize(.mini)
                            } else {
                                Image(systemName: "checkmark.circle").foregroundStyle(.secondary)
                            }
                            Text(site.isEmpty ? (b.title.isEmpty ? "Browser" : b.title) : site).lineLimit(1)
                        }
                        .font(.system(size: 13, weight: on ? .medium : .regular))
                        .foregroundStyle(on ? MuseTheme.ink : .secondary)
                        .padding(.horizontal, 12).frame(height: 32)
                        .frame(minWidth: 110)
                        .background(on ? MuseTheme.surface : .clear, in: RoundedRectangle(cornerRadius: 8, style: .continuous))
                        .overlay { if on { RoundedRectangle(cornerRadius: 8, style: .continuous).strokeBorder(MuseTheme.line) } }
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel(site.isEmpty ? "Browser \(b.id)" : site)
                    .accessibilityAddTraits(on ? .isSelected : [])
                    .accessibilityIdentifier("itemPanel.browserTab.\(b.id)")
                }
            }
            .padding(.horizontal, 12).padding(.vertical, 8)
        }
        .background(MuseTheme.canvas)
        .overlay(alignment: .bottom) { MuseTheme.line.frame(height: 1) }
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
        case .browser:
            if let b = shownBrowser {
                Menu {
                    Button("Open as a page", systemImage: "arrow.up.left.and.arrow.down.right") { close(); navigate?(.browser(b.id)) }
                    if let url = URL(string: b.url), url.scheme?.hasPrefix("http") == true {
                        Button("Open in your browser", systemImage: "safari") { NSWorkspace.shared.open(url) }
                    }
                } label: { Image(systemName: "ellipsis").font(.system(size: 15)).frame(width: 32, height: 32) }
                    .menuIndicator(.hidden).menuStyle(.borderlessButton).fixedSize()
                    .tint(MuseTheme.ink.opacity(0.75))
                    .panelTip("More")
                    .accessibilityLabel("Browser options")
                    .accessibilityIdentifier("itemPanel.browserOptions")
            }
        }
    }

    private func defaultApp(_ url: URL) -> String? {
        NSWorkspace.shared.urlForApplication(toOpen: url).map { FileManager.default.displayName(atPath: $0.path).replacingOccurrences(of: ".app", with: "") }
    }
}
#endif
