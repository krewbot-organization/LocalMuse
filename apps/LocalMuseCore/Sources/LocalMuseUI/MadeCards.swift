// What a reply made (the `made` card, 2026-12-07), shown as Muse shows what it makes: under the reply, a card each,
// a preview on top (the Space's page, the document's first page) and its icon, name and kind below; a picture shows
// as itself. A card opens what it shows: on the Mac beside the chat (ItemPanel), on the iPhone as its page or Quick Look.
import LocalMuseCore
import SwiftUI
import WebKit

struct MadeCards: View {
    @Environment(\.chatWidth) private var chatWidth
    let session: Session
    let items: [MadeItem]

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            ForEach(Array(items.enumerated()), id: \.offset) { _, item in
                switch item.kind {
                case .space: MadeSpaceCard(session: session, item: item)
                case .file:
                    if item.libraryItem?.kind == .image { MadeImage(session: session, item: item) }
                    else { MadeFileCard(session: session, item: item) }
                case .unknown: EmptyView()
                }
            }
        }
        .frame(maxWidth: ChatBubbles.agent(chatWidth), alignment: .leading)
        .frame(maxWidth: .infinity, alignment: .leading)
    }
}

/// Muse's card: the preview over a row with the icon, the name in bold and its kind in gray.
private struct MadeCardFrame<Preview: View, Icon: View>: View {
    let title: String
    let kind: String
    /// Room on the right for the card's buttons (MadeCardMenu): the … alone, or share and ….
    var buttons = 1
    @ViewBuilder let preview: () -> Preview
    @ViewBuilder let icon: () -> Icon

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            preview()
                #if os(macOS)
                .frame(width: MadeCardStyle.width - 8, height: MadeCardStyle.previewHeight, alignment: .top)
                #else
                .frame(maxWidth: .infinity).frame(height: MadeCardStyle.previewHeight, alignment: .top)
                #endif
                .clipShape(RoundedRectangle(cornerRadius: 14, style: .continuous))
                .padding(4)
            HStack(spacing: 10) {
                icon().frame(width: 30, height: 30)
                VStack(alignment: .leading, spacing: 1) {
                    Text(title).font(.callout.weight(.semibold)).foregroundStyle(MuseTheme.ink).lineLimit(1).truncationMode(.middle)
                    Text(kind).font(.caption).foregroundStyle(.secondary)
                }
                Spacer(minLength: 0)
            }
            .padding(.leading, 12).padding(.trailing, 6 + 36 * CGFloat(buttons)).padding(.top, 6).padding(.bottom, 10)
        }
        #if os(macOS)
        .frame(width: MadeCardStyle.width, alignment: .leading)
        #else
        // The reply's width on the iPhone, as Muse's.
        .frame(maxWidth: .infinity, alignment: .leading)
        #endif
        .background(MuseTheme.agentBubble, in: RoundedRectangle(cornerRadius: 18, style: .continuous))
        .contentShape(RoundedRectangle(cornerRadius: 18, style: .continuous))
    }
}

/// The … at the end of a card's name row (Muse's), outside the card's button so it opens its own menu; for a file, a
/// share button (just its symbol) before it.
private struct MadeCardMenu<Items: View>: View {
    let label: String
    var share: URL?
    @ViewBuilder let items: () -> Items

    var body: some View {
        HStack(spacing: 0) {
            if let share {
                ShareLink(item: share) {
                    Image(systemName: "square.and.arrow.up").font(.system(size: 15, weight: .semibold))
                        .foregroundStyle(MuseTheme.ink.opacity(0.55))
                        .frame(width: 36, height: 36).contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityLabel("Share \(share.lastPathComponent)")
            }
            menu
        }
        .padding(.trailing, 6).padding(.bottom, 7)
    }

    private var menu: some View {
        Menu(content: items) {
            Image(systemName: "ellipsis").font(.system(size: 15, weight: .semibold))
                .foregroundStyle(.secondary)
                .frame(width: 36, height: 36).contentShape(Rectangle())
        }
        #if os(macOS)
        .menuIndicator(.hidden).menuStyle(.borderlessButton).fixedSize()
        #endif
        // Gray, as Muse's (a menu's label takes the accent color otherwise).
        .tint(MuseTheme.ink.opacity(0.55))
        .accessibilityLabel(label)
    }
}

enum MadeCardStyle {
    /// The Mac's card; the iPhone's is the reply's width.
    static let width: CGFloat = 300
    #if os(macOS)
    static let previewHeight: CGFloat = 170
    #else
    static let previewHeight: CGFloat = 200
    #endif
}

// MARK: - A Space

private struct MadeSpaceCard: View {
    let session: Session
    let item: MadeItem
    @Environment(\.museNavigate) private var navigate
    @State private var preview: PlatformImage?

    private var name: String { item.space ?? "" }
    private var space: Space? { session.spaces.first { $0.name == name } }
    private var title: String { space?.title ?? item.title }

    var body: some View {
        Button(action: open) {
            MadeCardFrame(title: title, kind: space == nil ? "Space · deleted" : "Space") {
                ZStack {
                    PhoneDrawerColors.color(for: title).opacity(0.15)
                    if let preview {
                        Image(platformImage: preview).resizable().scaledToFill()
                            .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .top)
                    } else {
                        Text(title.prefix(1).uppercased())
                            .font(.system(size: 44, weight: .bold, design: .rounded))
                            .foregroundStyle(PhoneDrawerColors.color(for: title).opacity(0.7))
                    }
                }
            } icon: {
                Text(title.prefix(1).uppercased())
                    .font(.system(size: 14, weight: .semibold, design: .rounded)).foregroundStyle(.white)
                    .frame(width: 30, height: 30)
                    .background(PhoneDrawerColors.color(for: title), in: RoundedRectangle(cornerRadius: 8, style: .continuous))
            }
        }
        .buttonStyle(MuseTileButtonStyle())
        .disabled(space == nil)
        // Muse's … on the card (a tap on the card opens it): pin it to the sidebar.
        .overlay(alignment: .bottomTrailing) {
            if let space {
                MadeCardMenu(label: "\(title) options") {
                    Button(space.pinned ? "Unpin from the sidebar" : "Pin to the sidebar", systemImage: space.pinned ? "pin.slash" : "pin") {
                        Task { try? await session.setSpacePinned(name, pinned: !space.pinned) }
                    }
                }
            }
        }
        .accessibilityLabel("Space: \(title)")
        .accessibilityHint("Opens it")
        // Again when the page changes (its own time), and when the connection comes back.
        .task(id: "\(name)-\(space?.pageUpdatedAt ?? 0)-\(session.isConnected)") {
            guard let space, session.isConnected else { return }
            preview = await SpaceSnapshots.shared.image(session: session, space: space)
        }
    }
}

private extension MadeSpaceCard {
    /// The Mac opens it beside the chat (ItemPanel), as Muse does; the iPhone over the chat, the tab bar kept.
    func open() {
        guard space != nil else { return }
        #if os(macOS)
        ItemPanelState.shared.show(.space(name))
        #else
        navigate?(.space(name))
        #endif
    }
}

/// Pictures of Spaces' pages, made in a hidden web view with the Space's own rules (no network, no saving), kept
/// for each version of the page while the app runs.
@MainActor
final class SpaceSnapshots {
    static let shared = SpaceSnapshots()
    private var cache: [String: PlatformImage] = [:]
    private var running: [String: Task<PlatformImage?, Never>] = [:]

    func image(session: Session, space: Space) async -> PlatformImage? {
        let key = "\(space.name)@\(space.pageUpdatedAt)"
        if let image = cache[key] { return image }
        if let task = running[key] { return await task.value }
        let task = Task<PlatformImage?, Never> { @MainActor in
            guard let got = try? await session.space(space.name) else { return nil }
            return await Self.snapshot(html: got.html, state: got.state)
        }
        running[key] = task
        let image = await task.value
        running[key] = nil
        if let image { cache[key] = image }
        return image
    }

    /// The page at a small window's width (a page that keeps to a narrow column still reads), its top as tall as
    /// the card's preview shows.
    static let pageSize = CGSize(width: 600, height: 600 * MadeCardStyle.previewHeight / (MadeCardStyle.width - 8))

    private static func snapshot(html: String, state: String?) async -> PlatformImage? {
        let controller = SpaceWebController()
        controller.webView.frame = CGRect(origin: .zero, size: pageSize)
        // A web view draws only in a window: a hidden one, off screen.
        #if os(macOS)
        let window = NSWindow(contentRect: CGRect(origin: CGPoint(x: -10_000, y: -10_000), size: pageSize),
                              styleMask: .borderless, backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        window.contentView = controller.webView
        window.orderBack(nil)
        window.alphaValue = 0
        defer { window.orderOut(nil) }
        #else
        guard let host = UIApplication.shared.connectedScenes.compactMap({ ($0 as? UIWindowScene)?.keyWindow }).first else { return nil }
        controller.webView.frame.origin = CGPoint(x: -10_000, y: 0)
        // No room for the status bar: the picture starts at the page's top.
        controller.webView.scrollView.contentInsetAdjustmentBehavior = .never
        host.addSubview(controller.webView)
        defer { controller.webView.removeFromSuperview() }
        #endif
        controller.load(html: html, state: state)
        // Loaded, then a moment for its scripts to draw.
        for _ in 0..<50 where controller.webView.isLoading { try? await Task.sleep(for: .milliseconds(100)) }
        try? await Task.sleep(for: .milliseconds(600))
        let config = WKSnapshotConfiguration()
        config.rect = CGRect(origin: .zero, size: pageSize)
        config.snapshotWidth = NSNumber(value: Double(MadeCardStyle.width * 2))
        return try? await controller.webView.takeSnapshot(configuration: config)
    }
}

// MARK: - A document

private struct MadeFileCard: View {
    let session: Session
    let item: MadeItem
    @Environment(\.museNavigate) private var navigate
    @State private var thumbnail: PlatformImage?
    @State private var missing = false
    @State private var opened: URL?
    @State private var opening = false
    /// The file, downloaded for its picture: what the share button sends.
    @State private var local: URL?

    private var ext: String { (item.title as NSString).pathExtension.uppercased() }

    var body: some View {
        Button(action: open) {
            MadeCardFrame(title: item.title, kind: missing ? "\(kindName) · deleted" : kindName, buttons: local == nil ? 1 : 2) {
                ZStack {
                    MuseTheme.wash.opacity(0.6)
                    if let thumbnail {
                        Image(platformImage: thumbnail).resizable().scaledToFill()
                            .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .top)
                    } else {
                        Image(systemName: symbol).font(.system(size: 34, weight: .light)).foregroundStyle(tint.opacity(0.7))
                    }
                    if opening { ProgressView().controlSize(.small) }
                }
            } icon: {
                Text(ext.isEmpty ? "DOC" : String(ext.prefix(4)))
                    .font(.system(size: ext.count > 3 ? 8 : 10, weight: .heavy)).foregroundStyle(.white)
                    .frame(width: 26, height: 30)
                    .background(tint, in: RoundedRectangle(cornerRadius: 6, style: .continuous))
            }
        }
        .buttonStyle(MuseTileButtonStyle())
        .disabled(missing || opening)
        // Muse's … on the card (a tap on the card opens it), and a share button beside it once the file is here.
        .overlay(alignment: .bottomTrailing) {
            if !missing {
                MadeCardMenu(label: "\(item.title) options", share: local) {
                    Button("Show in Library", systemImage: "books.vertical") { navigate?(.library) }
                }
            }
        }
        .accessibilityLabel("\(kindName): \(item.title)")
        .accessibilityHint("Opens it")
        .task(id: "\(item.libraryId ?? "")-\(session.libraryRevision)-\(session.isConnected)") {
            guard thumbnail == nil, session.isConnected, let li = item.libraryItem else { return }
            // Quick Look's picture of the first page (a slide, a sheet); none for a file that's gone.
            // A real picture of it only: without one (a deck where Quick Look can't draw it), the card's own symbol, not
            // a generic file icon.
            if let image = await libraryThumbnail(session, li, size: CGSize(width: MadeCardStyle.width, height: MadeCardStyle.previewHeight * 2),
                                                  types: .thumbnail) {
                thumbnail = image
                missing = false
                local = try? await session.downloadLibraryItem(li)
            } else if (try? await session.library())?.contains(where: { $0.id == li.id }) == false {
                missing = true
            } else {
                local = try? await session.downloadLibraryItem(li)
            }
        }
        .sheet(isPresented: .init(get: { opened != nil }, set: { if !$0 { opened = nil } })) {
            if let opened { AttachmentPreview(url: opened) { self.opened = nil } }
        }
    }

    private func open() {
        guard !opening, let li = item.libraryItem else { return }
        #if os(macOS)
        return ItemPanelState.shared.show(.file(li))
        #endif
        opening = true
        Task {
            defer { opening = false }
            do { opened = try await session.downloadLibraryItem(li) } catch { missing = true }
        }
    }

    /// Muse's kind line: what the file is ("PDF", "Slides", "Spreadsheet").
    private var kindName: String {
        switch ext.lowercased() {
        case "ppt", "pptx", "key", "odp": "Slides · \(ext)"
        case "xls", "xlsx", "csv", "numbers", "ods": "Spreadsheet · \(ext)"
        case "html", "htm": "Web page"
        case "md", "txt", "rtf", "doc", "docx", "pages", "odt": "Document · \(ext)"
        case "": "Document"
        default: ext
        }
    }

    private var tint: Color {
        switch ext.lowercased() {
        case "pdf": MuseTheme.danger
        case "ppt", "pptx", "key", "odp": MuseTheme.coral
        case "xls", "xlsx", "csv", "numbers", "ods": MuseTheme.sage
        default: MuseTheme.accent
        }
    }

    private var symbol: String {
        switch ext.lowercased() {
        case "pdf": "doc.richtext"
        case "ppt", "pptx", "key", "odp": "rectangle.on.rectangle"
        case "xls", "xlsx", "csv", "numbers", "ods": "tablecells"
        default: "doc.text"
        }
    }
}

// MARK: - A picture

/// A picture the reply saved: the picture itself, as Muse shows one (and as the user's own show).
private struct MadeImage: View {
    let session: Session
    let item: MadeItem
    @State private var image: PlatformImage?
    @State private var opened: URL?
    @State private var missing = false

    var body: some View {
        Button(action: open) {
            Group {
                if let image {
                    Image(platformImage: image).resizable().scaledToFit().frame(maxWidth: 240, maxHeight: 240)
                } else {
                    ZStack {
                        MuseTheme.wash.opacity(0.6)
                        if missing {
                            Label("\(item.title) · deleted", systemImage: "photo").font(.caption).foregroundStyle(.secondary).padding(8)
                        } else {
                            ProgressView().controlSize(.small)
                        }
                    }
                    .frame(width: 180, height: 140)
                }
            }
            .clipShape(RoundedRectangle(cornerRadius: MuseTheme.radius, style: .continuous))
        }
        .buttonStyle(.plain)
        .disabled(image == nil)
        .accessibilityLabel("Picture: \(item.title)")
        .task(id: "\(item.libraryId ?? "")-\(session.libraryRevision)-\(session.isConnected)") {
            guard image == nil, session.isConnected, let li = item.libraryItem else { return }
            if let url = try? await session.downloadLibraryItem(li), let data = try? Data(contentsOf: url) {
                image = PlatformImage(data: data)
                missing = image == nil
            } else {
                missing = true
            }
        }
        .sheet(isPresented: .init(get: { opened != nil }, set: { if !$0 { opened = nil } })) {
            if let opened { AttachmentPreview(url: opened) { self.opened = nil } }
        }
    }

    private func open() {
        guard let li = item.libraryItem else { return }
        #if os(macOS)
        return ItemPanelState.shared.show(.file(li))
        #endif
        Task { opened = try? await session.downloadLibraryItem(li) }
    }
}
