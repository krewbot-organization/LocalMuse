// The Library (design §16): documents the agent made and files the user attached (Files), and images
// (Media). Quick Look preview, and a menu with Save, Open in chat and Delete, plus Show in Finder on the
// Mac. No in-app editing; the wiki isn't shown.
import LocalMuseCore
import QuickLook
import QuickLookThumbnailing
import SwiftUI
#if os(macOS)
import Quartz
#endif

struct LibraryView: View {
    enum Tab: String, CaseIterable {
        case all = "All", media = "Media", files = "Files", links = "Links", spaces = "Spaces", system = "System files"
        /// The chips shown: System files, the assistant's whole folder, is on the Mac only (decided 2026-12-02).
        static var shown: [Tab] {
            #if os(macOS)
            allCases
            #else
            allCases.filter { $0 != .system }
            #endif
        }
        var symbol: String {
            switch self {
            case .all: "square.grid.2x2"
            case .media: "photo.on.rectangle"
            case .files: "doc.text"
            case .links: "link"
            case .spaces: "rectangle.on.rectangle"
            case .system: "folder"
            }
        }
    }

    let session: Session
    let openChat: (String) -> Void
    /// Show in Finder (Mac only).
    let reveal: ((LocalMuseCore.LibraryItem) -> Void)?
    @State private var query = ""
    @State private var tab: Tab
    /// The Spaces page (the rail's or sidebar's Spaces): only the Spaces, titled so, without the Library's filters.
    private let spacesOnly: Bool

    /// `startTab: .spaces` for the sidebar's Spaces row: the Spaces page alone.
    init(session: Session, openChat: @escaping (String) -> Void, reveal: ((LocalMuseCore.LibraryItem) -> Void)?, startTab: Tab = .all) {
        self.session = session
        self.openChat = openChat
        self.reveal = reveal
        spacesOnly = startTab == .spaces
        _tab = State(initialValue: startTab)
    }
    @State private var items: [LocalMuseCore.LibraryItem] = []
    @State private var loaded = false
    /// The item open in the preview, and the list it pages through (the current filter).
    @State private var previewing: LocalMuseCore.LibraryItem?
    @State private var previewList: [LocalMuseCore.LibraryItem] = []
    @State private var saving: URL?
    @State private var sharing: URL?
    @State private var confirmDelete: LocalMuseCore.LibraryItem?
    @State private var busy: String?
    @State private var error: String?

    private var shown: [LocalMuseCore.LibraryItem] {
        items.filter { item in
            let kind = LibraryKind(item)
            let inTab = switch tab {
            case .all, .spaces: true
            case .media: kind == .photo || kind == .video
            case .files: kind == .document
            case .links: kind == .link
            case .system: false
            }
            return inTab && (query.isEmpty || item.name.localizedCaseInsensitiveContains(query))
        }
        .sorted { $0.modifiedAt > $1.modifiedAt }
    }

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 22) {
                if !spacesOnly {
                HStack(spacing: 12) {
                    MuseChips(options: Tab.shown.map { ($0, $0.rawValue, $0.symbol) }, selection: $tab)
                    #if os(macOS)
                    Spacer(minLength: 0)
                    HStack(spacing: 6) {
                        Image(systemName: "magnifyingglass").foregroundStyle(.secondary)
                        TextField("Search Library", text: $query).textFieldStyle(.plain)
                    }
                    .padding(.horizontal, 12).padding(.vertical, 7)
                    .background(MuseTheme.surface, in: Capsule())
                    .overlay(Capsule().strokeBorder(MuseTheme.line))
                    .frame(maxWidth: 260)
                    #endif
                }
                }
                if tab == .system {
                    #if os(macOS)
                    SystemFilesView(session: session)
                    #endif
                } else if !loaded && tab != .spaces {
                    ProgressView("Gathering your library…").frame(maxWidth: .infinity).padding(60)
                } else if tab == .spaces {
                    spaceRows
                } else {
                    fileRows
                }
                if let error { Text(error).font(.caption).foregroundStyle(MuseTheme.danger) }
            }
            .padding(24)
            .frame(maxWidth: 1200)
            .frame(maxWidth: .infinity)
            .animation(.snappy(duration: 0.25), value: tab)
        }
        .background(MuseTheme.canvas)
        #if os(iOS)
        .searchable(text: $query, prompt: spacesOnly ? "Search Spaces" : "Search Library")
        #endif
        .navigationTitle(spacesOnly ? "Spaces" : "Library")
        .navigationDestination(for: Space.self) { SpaceView(session: session, name: $0.name) }
        #if os(iOS)
        .fullScreenCover(item: $previewing) { item in previewSheet(item) }
        #else
        .sheet(item: $previewing) { item in previewSheet(item).frame(minWidth: 760, idealWidth: 900, minHeight: 560, idealHeight: 700) }
        #endif
        .sheet(isPresented: .init(get: { sharing != nil }, set: { if !$0 { sharing = nil } })) {
            if let sharing {
                VStack(spacing: 20) {
                    MuseAvatar(size: 56, mood: .happy)
                    Text(sharing.lastPathComponent).font(MuseTheme.headline)
                    ShareLink(item: sharing).buttonStyle(MusePrimaryButtonStyle())
                    Button("Done") { self.sharing = nil }
                        .buttonStyle(MuseQuietButtonStyle())
                        .keyboardShortcut(.cancelAction)
                }.padding(32).museAppearance()
            }
        }
        .fileMover(isPresented: .init(get: { saving != nil }, set: { if !$0 { saving = nil } }), file: saving) { result in
            if case .failure(let e) = result { error = e.localizedDescription }
        }
        .confirmationDialog("Delete \"\(confirmDelete?.name ?? "")\"?", isPresented: .init(get: { confirmDelete != nil }, set: { if !$0 { confirmDelete = nil } }), titleVisibility: .visible) {
            Button("Delete", role: .destructive) {
                if let item = confirmDelete {
                    act { try await session.deleteLibraryItem(item.id); items.removeAll { $0.id == item.id } }
                }
            }
        } message: {
            Text(confirmDelete?.source == .attachment ? "It's also removed from the chat it was attached to." : "The file is deleted from the assistant's workspace.")
        }
        .task(id: "\(session.libraryRevision)-\(session.isConnected)") {
            guard session.isConnected else { return }
            do { items = try await session.library(); loaded = true } catch { self.error = error.localizedDescription }
        }
    }

    @ViewBuilder private var fileRows: some View {
        let media = shown.filter { [.photo, .video].contains(LibraryKind($0)) }
        let docs = shown.filter { LibraryKind($0) == .document }
        let links = shown.filter { LibraryKind($0) == .link }
        if loaded && shown.isEmpty {
            MuseEmptyState(title: query.isEmpty ? emptyTitle : "Nothing matches “\(query)”", symbol: tab.symbol,
                           detail: "Documents I make for you and files you share in chat collect here.")
                .frame(minHeight: 360)
        }
        if !media.isEmpty {
            section(tab == .all ? "Photos & videos" : nil, count: media.count) {
                LazyVGrid(columns: [GridItem(.adaptive(minimum: 150, maximum: 240), spacing: 12)], spacing: 12) {
                    ForEach(media) { item in tile(item) { LibraryMediaTile(session: session, item: item, busy: busy == item.id) } }
                }
            }
        }
        if !docs.isEmpty {
            section(tab == .all ? "Documents" : nil, count: docs.count) {
                LazyVGrid(columns: [GridItem(.adaptive(minimum: 200, maximum: 300), spacing: 16)], spacing: 16) {
                    ForEach(docs) { item in tile(item) { LibraryRow(session: session, item: item, busy: busy == item.id) } }
                }
            }
        }
        if !links.isEmpty {
            section(tab == .all ? "Links" : nil, count: links.count) {
                LazyVGrid(columns: [GridItem(.adaptive(minimum: 280), spacing: 12)], spacing: 12) {
                    ForEach(links) { item in tile(item) { LibraryLinkCard(item: item) } }
                }
            }
        }
    }

    private var emptyTitle: String {
        switch tab {
        case .media: "No photos or videos yet"
        case .links: "No saved links yet"
        default: "Your library is empty"
        }
    }

    @ViewBuilder private func section<C: View>(_ title: String?, count: Int, @ViewBuilder content: () -> C) -> some View {
        VStack(alignment: .leading, spacing: 12) {
            if let title {
                HStack(alignment: .firstTextBaseline) {
                    Text(title).font(MuseTheme.headline)
                    Text("\(count)").font(.caption.weight(.semibold)).foregroundStyle(.secondary)
                }
            }
            content()
        }
    }

    private func tile<C: View>(_ item: LocalMuseCore.LibraryItem, @ViewBuilder label: () -> C) -> some View {
        Button { open(item) } label: { label() }
            .buttonStyle(MuseTileButtonStyle())
            .contextMenu { menu(item) }
            .accessibilityLabel(item.name)
    }

    /// Spaces (design §16): pages the agent built; pinned ones are also in the sidebar.
    @ViewBuilder private var spaceRows: some View {
        if session.spaces.isEmpty {
            MuseEmptyState(title: "No Spaces yet", symbol: "rectangle.on.rectangle",
                           detail: "Ask me for a page, like “make me a page with my reading list”.")
                .frame(minHeight: 360)
        }
        LazyVGrid(columns: [GridItem(.adaptive(minimum: 240), spacing: 14)], spacing: 14) {
            ForEach(session.spaces) { s in
                NavigationLink(value: s) {
                    HStack(spacing: 12) {
                        Image(systemName: s.pinned ? "pin.fill" : "rectangle.on.rectangle")
                            .font(.system(size: 15, weight: .semibold))
                            .foregroundStyle(MuseTheme.accent)
                            .frame(width: 38, height: 38)
                            .background(MuseTheme.wash, in: RoundedRectangle(cornerRadius: 11, style: .continuous))
                        VStack(alignment: .leading, spacing: 2) {
                            Text(s.title).font(MuseTheme.headline).lineLimit(1)
                            Text(Date(timeIntervalSince1970: Double(s.updatedAt) / 1000), format: .relative(presentation: .named))
                                .font(.caption).foregroundStyle(.secondary)
                        }
                        Spacer(minLength: 0)
                        Image(systemName: "chevron.right").font(.caption.weight(.semibold)).foregroundStyle(.tertiary)
                    }
                    .museCard(padding: 14)
                }
                .buttonStyle(MuseTileButtonStyle())
                .contextMenu {
                    Button(s.pinned ? "Unpin" : "Pin", systemImage: s.pinned ? "pin.slash" : "pin") {
                        act { try await session.setSpacePinned(s.name, pinned: !s.pinned) }
                    }
                    Divider()
                    Button("Delete", systemImage: "trash", role: .destructive) { act { try await session.deleteSpace(s.name) } }
                }
            }
        }
    }

    @ViewBuilder private func menu(_ item: LocalMuseCore.LibraryItem) -> some View {
        Button("Preview", systemImage: "eye") { open(item) }
        Button("Share…", systemImage: "square.and.arrow.up") { download(item) { sharing = $0 } }
        Button("Save…", systemImage: "square.and.arrow.down") { download(item) { saving = $0 } }
        Button("Open in chat", systemImage: "bubble.left") { openInChat(item) }
        if let reveal, item.source == .workspace {
            Button("Show in Finder", systemImage: "folder") { reveal(item) }
        }
        Divider()
        Button("Delete…", systemImage: "trash", role: .destructive) { confirmDelete = item }
    }

    private func open(_ item: LocalMuseCore.LibraryItem) {
        previewList = shown
        previewing = item
    }

    private func previewSheet(_ item: LocalMuseCore.LibraryItem) -> some View {
        LibraryPreview(session: session, items: previewList.isEmpty ? [item] : previewList, start: item,
                       reveal: reveal, askMuse: { i in previewing = nil; openInChat(i) },
                       delete: { i in previewing = nil; confirmDelete = i })
    }

    /// Ask about this: an attachment goes in the main chat's composer attached again, so the agent gets the file itself
    /// (by name alone it couldn't tell one "Photo.jpg" from another); a workspace file, its path in the text.
    private func openInChat(_ item: LocalMuseCore.LibraryItem) {
        guard let main = session.mainChat else { return }
        if let attachment = item.attachment {
            if !(session.draftAttachments[main.id] ?? []).contains(where: { $0.id == attachment.id }) {
                session.draftAttachments[main.id, default: []].append(attachment)
            }
        } else {
            session.drafts[main.id] = "About \(item.name) (workspace/\(item.path ?? item.name)): "
        }
        openChat(main.id)
    }

    private func download(_ item: LocalMuseCore.LibraryItem, then: @escaping (URL) -> Void) {
        busy = item.id
        error = nil
        Task {
            defer { busy = nil }
            do { then(try await session.downloadLibraryItem(item)) } catch { self.error = error.localizedDescription }
        }
    }

    private func act(_ work: @escaping () async throws -> Void) {
        error = nil
        Task { do { try await work() } catch { self.error = error.localizedDescription } }
    }
}

/// What a Library item looks like: decides its tile and filter.
enum LibraryKind: Equatable {
    case photo, video, document, link
    init(_ item: LocalMuseCore.LibraryItem) {
        let ext = (item.name as NSString).pathExtension.lowercased()
        if item.mime.hasPrefix("video/") { self = .video }
        else if item.kind == .image || item.mime.hasPrefix("image/") { self = .photo }
        else if ["webloc", "url", "website"].contains(ext) || item.mime == "text/uri-list" || item.mime == "application/x-url" { self = .link }
        else { self = .document }
    }
}

/// Lifts a tile a little under the pointer and presses it down when clicked.
struct MuseTileButtonStyle: ButtonStyle {
    @State private var hovering = false
    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .scaleEffect(configuration.isPressed ? 0.98 : hovering ? 1.015 : 1)
            .animation(.snappy(duration: 0.18), value: configuration.isPressed)
            .animation(.snappy(duration: 0.18), value: hovering)
            .onHover { hovering = $0 }
    }
}

/// Loads a Quick Look thumbnail for a Library item.
@MainActor func libraryThumbnail(_ session: Session, _ item: LocalMuseCore.LibraryItem, size: CGSize) async -> PlatformImage? {
    guard let url = try? await session.downloadLibraryItem(item) else { return nil }
    let request = QLThumbnailGenerator.Request(fileAt: url, size: size, scale: 2, representationTypes: .all)
    guard let representation = try? await QLThumbnailGenerator.shared.generateBestRepresentation(for: request) else { return nil }
    #if os(macOS)
    return representation.nsImage
    #else
    return representation.uiImage
    #endif
}

/// A photo or a video's poster frame, filling a square tile; videos get a play badge.
struct LibraryMediaTile: View {
    let session: Session
    let item: LocalMuseCore.LibraryItem
    let busy: Bool
    @State private var thumbnail: PlatformImage?

    var body: some View {
        Color.clear
            .aspectRatio(1, contentMode: .fit)
            .background {
                if let thumbnail {
                    Image(platformImage: thumbnail).resizable().scaledToFill()
                } else {
                    ZStack {
                        MuseTheme.wash
                        Image(systemName: LibraryKind(item) == .video ? "film" : "photo").font(.system(size: 30, weight: .light)).foregroundStyle(MuseTheme.accent.opacity(0.6))
                    }
                }
            }
            .overlay {
                if LibraryKind(item) == .video {
                    Image(systemName: "play.fill").font(.system(size: 16)).foregroundStyle(.white)
                        .frame(width: 40, height: 40).background(.black.opacity(0.45), in: Circle())
                        .overlay(Circle().strokeBorder(.white.opacity(0.6), lineWidth: 1.5))
                }
            }
            .overlay(alignment: .bottomLeading) {
                Text(item.name).font(.caption.weight(.medium)).foregroundStyle(.white).lineLimit(1)
                    .padding(.horizontal, 10).padding(.vertical, 8)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .background(LinearGradient(colors: [.clear, .black.opacity(0.5)], startPoint: .top, endPoint: .bottom))
            }
            .overlay { if busy { ProgressView().controlSize(.small) } }
            .clipShape(RoundedRectangle(cornerRadius: MuseTheme.radius, style: .continuous))
            .shadow(color: .black.opacity(0.08), radius: 8, y: 3)
            .task(id: item.id) {
                if thumbnail == nil { thumbnail = await libraryThumbnail(session, item, size: CGSize(width: 480, height: 480)) }
            }
    }
}

/// A web link the assistant saved: a card with the title and site.
struct LibraryLinkCard: View {
    let item: LocalMuseCore.LibraryItem
    var body: some View {
        // TODO(design): LibraryItem has no link title, site or favicon; this shows the file name until it does.
        HStack(spacing: 12) {
            Image(systemName: "globe").font(.system(size: 18)).foregroundStyle(MuseTheme.accent)
                .frame(width: 42, height: 42).background(MuseTheme.wash, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
            VStack(alignment: .leading, spacing: 2) {
                Text((item.name as NSString).deletingPathExtension).font(.callout.weight(.semibold)).lineLimit(2)
                Text(item.modifiedAt.date.formatted(date: .abbreviated, time: .omitted)).font(.caption).foregroundStyle(.secondary)
            }
            Spacer(minLength: 0)
            Image(systemName: "arrow.up.right").font(.caption.weight(.semibold)).foregroundStyle(.tertiary)
        }
        .museCard(padding: 12)
    }
}

/// A document: its Quick Look thumbnail like a page on a tinted desk, a type badge, name, folder, size and date.
struct LibraryRow: View {
    let session: Session
    @State private var thumbnail: PlatformImage?
    let item: LocalMuseCore.LibraryItem
    let busy: Bool

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            ZStack {
                LinearGradient(colors: [MuseTheme.wash, MuseTheme.wash.opacity(0.4)], startPoint: .top, endPoint: .bottom)
                if let thumbnail {
                    Image(platformImage: thumbnail).resizable().scaledToFit()
                        .clipShape(RoundedRectangle(cornerRadius: 4))
                        .shadow(color: .black.opacity(0.15), radius: 4, y: 2)
                        .padding(.horizontal, 28).padding(.top, 18)
                        .frame(maxHeight: .infinity, alignment: .bottom)
                } else {
                    Image(systemName: icon).font(.system(size: 36, weight: .light)).foregroundStyle(MuseTheme.accent.opacity(0.7))
                }
                if busy { ProgressView().controlSize(.small) }
            }
            .frame(height: 140)
            .clipped()
            VStack(alignment: .leading, spacing: 6) {
                HStack(spacing: 6) {
                    Text(typeBadge).font(.caption2.weight(.heavy)).tracking(0.5)
                        .foregroundStyle(badgeTint)
                        .padding(.horizontal, 6).padding(.vertical, 2)
                        .background(badgeTint.opacity(0.12), in: RoundedRectangle(cornerRadius: 4))
                    if item.source == .attachment {
                        Image(systemName: "paperclip").font(.caption2).foregroundStyle(.secondary)
                    }
                }
                Text(item.name).font(.callout.weight(.semibold)).lineLimit(1).truncationMode(.middle)
                Text(meta).font(.caption).foregroundStyle(.secondary).lineLimit(1)
            }
            .padding(12)
        }
        .background(MuseTheme.surface)
        .clipShape(RoundedRectangle(cornerRadius: MuseTheme.radius, style: .continuous))
        .overlay(RoundedRectangle(cornerRadius: MuseTheme.radius, style: .continuous).strokeBorder(MuseTheme.line))
        .shadow(color: MuseTheme.accent.opacity(0.06), radius: 8, y: 3)
        .task(id: item.id) {
            if thumbnail == nil { thumbnail = await libraryThumbnail(session, item, size: CGSize(width: 300, height: 260)) }
        }
        .contentShape(Rectangle())
    }

    private var ext: String { (item.name as NSString).pathExtension.lowercased() }

    private var typeBadge: String {
        if !ext.isEmpty { return ext.uppercased() }
        return item.mime.split(separator: "/").last.map { String($0).uppercased() } ?? "FILE"
    }

    private var badgeTint: Color {
        switch ext {
        case "pdf": MuseTheme.danger
        case "md", "txt", "rtf", "doc", "docx", "pages": MuseTheme.accent
        case "csv", "xls", "xlsx", "numbers": MuseTheme.sage
        case "key", "ppt", "pptx": MuseTheme.coral
        default: .secondary
        }
    }

    private var icon: String {
        if item.mime == "application/pdf" { return "doc.richtext" }
        if item.mime.hasPrefix("text/") { return "doc.text" }
        return "doc"
    }

    /// "reports · 12 KB · 3 Nov" (the folder for workspace files, "Attached" for attachments).
    private var meta: String {
        var parts: [String] = []
        if item.source == .attachment { parts.append("Attached") } else if let path = item.path, path.contains("/") {
            parts.append(String(path[..<path.lastIndex(of: "/")!]))
        }
        parts.append(ByteCountFormatter.string(fromByteCount: Int64(item.size), countStyle: .file))
        parts.append(item.modifiedAt.date.formatted(date: .abbreviated, time: .omitted))
        return parts.joined(separator: " · ")
    }
}

// MARK: - Preview

/// A Library item full screen (iPhone) or in a large sheet (Mac): the Quick Look preview, arrows (and
/// swipes on the iPhone) through the items in the current filter, and a bar with Ask about this, Share,
/// Save, Show in Finder and Delete.
struct LibraryPreview: View {
    let session: Session
    let items: [LocalMuseCore.LibraryItem]
    let start: LocalMuseCore.LibraryItem
    let reveal: ((LocalMuseCore.LibraryItem) -> Void)?
    let askMuse: (LocalMuseCore.LibraryItem) -> Void
    let delete: (LocalMuseCore.LibraryItem) -> Void
    @Environment(\.dismiss) private var dismiss
    @State private var index = 0
    @State private var url: URL?
    @State private var saving = false
    @State private var error: String?

    private var item: LocalMuseCore.LibraryItem { items[min(index, items.count - 1)] }

    var body: some View {
        VStack(spacing: 0) {
            HStack(spacing: 12) {
                Button { dismiss() } label: { Image(systemName: "xmark").font(.body.weight(.semibold)) }
                    .keyboardShortcut(.cancelAction)
                    .accessibilityLabel("Close")
                VStack(alignment: .leading, spacing: 1) {
                    Text(item.name).font(MuseTheme.headline).lineLimit(1).truncationMode(.middle)
                    Text(ByteCountFormatter.string(fromByteCount: Int64(item.size), countStyle: .file) + " · "
                         + item.modifiedAt.date.formatted(date: .abbreviated, time: .omitted))
                        .font(.caption).foregroundStyle(.secondary)
                }
                Spacer()
                if items.count > 1 {
                    Text("\(index + 1) of \(items.count)").font(.caption.monospacedDigit()).foregroundStyle(.secondary)
                    Button { step(-1) } label: { Image(systemName: "chevron.left") }
                        .keyboardShortcut(.leftArrow, modifiers: [])
                        .disabled(index == 0)
                        .accessibilityLabel("Previous")
                    Button { step(1) } label: { Image(systemName: "chevron.right") }
                        .keyboardShortcut(.rightArrow, modifiers: [])
                        .disabled(index >= items.count - 1)
                        .accessibilityLabel("Next")
                }
            }
            .buttonStyle(.plain)
            .foregroundStyle(MuseTheme.accent)
            .padding(.horizontal, 16).padding(.vertical, 12)
            .background(MuseTheme.canvas)
            Divider()
            ZStack {
                MuseTheme.canvas
                if let url {
                    QuickLookView(url: url).id(url)
                } else if let error {
                    MuseEmptyState(title: "Couldn't open it", symbol: "exclamationmark.triangle", detail: error)
                } else {
                    ProgressView()
                }
            }
            #if os(iOS)
            .simultaneousGesture(DragGesture(minimumDistance: 40).onEnded { g in
                guard abs(g.translation.width) > abs(g.translation.height) * 2 else { return }
                step(g.translation.width < 0 ? 1 : -1)
            })
            #endif
            Divider()
            HStack(spacing: 8) {
                Button { askMuse(item) } label: { Label("Ask about this", systemImage: "bubble.left.and.text.bubble.right") }
                    .buttonStyle(MusePrimaryButtonStyle())
                Spacer(minLength: 0)
                if let url {
                    ShareLink(item: url) { Label("Share", systemImage: "square.and.arrow.up") }
                    Button { saving = true } label: { Label("Save", systemImage: "square.and.arrow.down") }
                }
                if let reveal, item.source == .workspace {
                    Button { reveal(item) } label: { Label("Show in Finder", systemImage: "folder") }
                }
                Button(role: .destructive) { delete(item) } label: { Label("Delete", systemImage: "trash") }
            }
            .labelStyle(PreviewBarLabelStyle())
            .buttonStyle(.plain)
            .foregroundStyle(MuseTheme.accent)
            .padding(.horizontal, 16).padding(.vertical, 10)
            .background(MuseTheme.canvas)
        }
        .fileMover(isPresented: $saving, file: url) { result in
            if case .failure(let e) = result { error = e.localizedDescription }
        }
        .onAppear { index = items.firstIndex(of: start) ?? 0 }
        .task(id: item.id) {
            url = nil
            error = nil
            do { url = try await session.downloadLibraryItem(item) } catch { self.error = error.localizedDescription }
        }
    }

    private func step(_ by: Int) {
        let next = index + by
        guard items.indices.contains(next) else { return }
        withAnimation(.snappy) { index = next }
    }
}

/// Icon over a small title on the iPhone; icon and title side by side on the Mac.
private struct PreviewBarLabelStyle: LabelStyle {
    func makeBody(configuration: Configuration) -> some View {
        #if os(iOS)
        VStack(spacing: 3) {
            configuration.icon.font(.body)
            configuration.title.font(.caption2)
        }
        .frame(minWidth: 52)
        #else
        HStack(spacing: 5) { configuration.icon; configuration.title }.font(.callout)
        #endif
    }
}

#if os(iOS)
/// Quick Look for one file, embedded.
struct QuickLookView: UIViewControllerRepresentable {
    let url: URL
    func makeUIViewController(context: Context) -> QLPreviewController {
        let controller = QLPreviewController()
        controller.dataSource = context.coordinator
        return controller
    }
    func updateUIViewController(_ controller: QLPreviewController, context: Context) {
        context.coordinator.url = url
        controller.reloadData()
    }
    func makeCoordinator() -> Coordinator { Coordinator(url: url) }

    final class Coordinator: NSObject, QLPreviewControllerDataSource {
        var url: URL
        init(url: URL) { self.url = url }
        func numberOfPreviewItems(in controller: QLPreviewController) -> Int { 1 }
        func previewController(_ controller: QLPreviewController, previewItemAt index: Int) -> QLPreviewItem { url as NSURL }
    }
}
#else
/// Quick Look for one file, embedded.
struct QuickLookView: NSViewRepresentable {
    let url: URL
    func makeNSView(context: Context) -> QLPreviewView {
        let view = QLPreviewView(frame: .zero, style: .normal)!
        view.autostarts = true
        view.previewItem = url as NSURL
        return view
    }
    func updateNSView(_ view: QLPreviewView, context: Context) {
        if (view.previewItem as? NSURL) as URL? != url { view.previewItem = url as NSURL }
    }
}
#endif
