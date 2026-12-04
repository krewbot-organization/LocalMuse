// Library → System files on the Mac (decided 2026-12-02, after Muse's Library): the assistant's whole folder (~/KrewBot)
// as a table, Name, Type, Last modified and Size, folders first; a folder opens in place, a file opens to read and edit.
// A memory page saved here is the user's edit, as on its card (the server commits it). On the Mac any file, big ones
// included, gets Quick Look, Save (a download with progress) and Delete (the cloud's D232); the iPhone's list doesn't.
import LocalMuseCore
import QuickLook
import SwiftUI
#if os(macOS)
import AppKit

struct SystemFilesView: View {
    let session: Session
    /// Each folder's files, by its path ("" is the assistant's folder), once loaded.
    @State private var folders: [String: [SystemFile]] = [:]
    @State private var expanded: Set<String> = []
    @State private var open: SystemFile?
    @State private var error: String?

    /// The rows shown: a folder's files under it while it's open.
    private var rows: [(file: SystemFile, depth: Int)] {
        func walk(_ path: String, _ depth: Int) -> [(file: SystemFile, depth: Int)] {
            (folders[path] ?? []).flatMap { f in [(f, depth)] + (f.folder && expanded.contains(f.path) ? walk(f.path, depth + 1) : []) }
        }
        return walk("", 0)
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            header
            if folders[""] == nil && error == nil {
                ProgressView().frame(maxWidth: .infinity).padding(40)
            }
            ForEach(rows, id: \.file.path) { row in
                Button { tap(row.file) } label: { line(row.file, depth: row.depth) }
                    .buttonStyle(.plain)
                    .accessibilityIdentifier("systemfiles.row.\(row.file.path)")
                Divider().overlay(MuseTheme.line)
            }
            if let error { Text(error).font(.caption).foregroundStyle(MuseTheme.danger).padding(.top, 8) }
        }
        .task(id: session.isConnected) { await reload() }
        .sheet(item: $open, onDismiss: { Task { await reload() } }) { file in
            SystemFileSheet(session: session, file: file)
                .frame(minWidth: 640, idealWidth: 820, minHeight: 480, idealHeight: 680)
        }
    }

    private var header: some View {
        HStack(spacing: 12) {
            Text("Name").frame(maxWidth: .infinity, alignment: .leading)
            Text("Type").frame(width: 110, alignment: .leading)
            Text("Last modified").frame(width: 130, alignment: .leading)
            Text("Size").frame(width: 80, alignment: .leading)
        }
        .font(.callout.weight(.semibold)).foregroundStyle(.secondary)
        .padding(.horizontal, 8).padding(.bottom, 8)
    }

    private func line(_ f: SystemFile, depth: Int) -> some View {
        HStack(spacing: 12) {
            HStack(spacing: 10) {
                Image(systemName: f.folder ? (expanded.contains(f.path) ? "folder.fill" : "folder") : "doc.text")
                    .foregroundStyle(f.folder ? MuseTheme.accent : .secondary)
                    .frame(width: 30, height: 30)
                    .background(MuseTheme.wash.opacity(f.folder ? 0.7 : 0.35), in: RoundedRectangle(cornerRadius: 8, style: .continuous))
                Text(f.name).lineLimit(1).truncationMode(.middle)
            }
            .padding(.leading, CGFloat(depth) * 22)
            .frame(minWidth: 140, maxWidth: .infinity, alignment: .leading)
            .layoutPriority(1)
            Text(kind(f)).frame(width: 110, alignment: .leading).foregroundStyle(.secondary)
            Text(f.folder ? "" : modified(f.modifiedAt)).frame(width: 130, alignment: .leading).foregroundStyle(.secondary)
            Text(size(f)).frame(width: 80, alignment: .leading).foregroundStyle(.secondary).monospacedDigit()
        }
        .font(.callout)
        .padding(.horizontal, 8).padding(.vertical, 7)
        .contentShape(Rectangle())
    }

    private func tap(_ f: SystemFile) {
        guard f.folder else { open = f; return }
        if expanded.remove(f.path) == nil {
            expanded.insert(f.path)
            Task { await load(f.path) }
        }
    }

    /// The folder itself and every open folder, again (after a save, or on reconnect).
    private func reload() async {
        guard session.isConnected else { return }
        for path in [""] + expanded.sorted() { await load(path) }
    }

    private func load(_ path: String) async {
        do {
            folders[path] = try await session.systemFiles(in: path)
            error = nil
        } catch {
            // A folder that went away closes; the assistant's folder itself says why.
            if path.isEmpty { self.error = error.localizedDescription } else { expanded.remove(path); folders[path] = nil }
        }
    }

    private func kind(_ f: SystemFile) -> String {
        if f.folder { return "Folder" }
        let ext = (f.name as NSString).pathExtension.lowercased()
        switch ext {
        case "md", "txt", "json", "jsonl", "yaml", "yml", "toml", "csv", "log", "js", "ts", "py", "sh", "html", "css", "xml": return "Text"
        case "png", "jpg", "jpeg", "gif", "heic", "webp", "svg": return "Image"
        case "pdf": return "PDF"
        case "": return "File"
        default: return ext.uppercased()
        }
    }

    private func size(_ f: SystemFile) -> String {
        if f.folder { return f.items.map { $0 == 1 ? "1 item" : "\($0) items" } ?? "" }
        return f.size.map { ByteCountFormatter.string(fromByteCount: Int64($0), countStyle: .file) } ?? ""
    }

    /// "9:41 AM" today, "Oct 21" this year, "Oct 21, 2025" before.
    private func modified(_ at: Int64) -> String {
        let date = at.date
        if Calendar.current.isDateInToday(date) { return date.formatted(date: .omitted, time: .shortened) }
        if Calendar.current.isDate(date, equalTo: .now, toGranularity: .year) { return date.formatted(.dateTime.month(.abbreviated).day()) }
        return date.formatted(date: .abbreviated, time: .omitted)
    }
}

#endif

/// A file in full: its text to edit and save, or why it can't be shown (the Mac's table and the iPhone's list).
struct SystemFileSheet: View {
    let session: Session
    let file: SystemFile
    @State private var content: SystemFileContent?
    @State private var draft = ""
    @State private var error: String?
    @State private var saving = false
    @Environment(\.dismiss) private var dismiss
    #if os(macOS)
    /// D232: the downloaded copy Quick Look shows, a download's progress (0–1), and Delete's question.
    @State private var preview: URL?
    @State private var downloading: Double?
    @State private var confirmDelete = false
    #endif

    private var changed: Bool { content?.text != nil && draft != content?.text }

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            HStack(spacing: 10) {
                VStack(alignment: .leading, spacing: 2) {
                    Text(file.name).font(MuseTheme.title)
                    Text(file.path).font(.caption).foregroundStyle(.secondary).textSelection(.enabled)
                }
                Spacer()
                #if os(macOS)
                fileActions
                #endif
                if content?.editable == true {
                    Button("Save") { save() }.buttonStyle(MusePrimaryButtonStyle())
                        .disabled(!changed || saving || !session.isConnected)
                        .keyboardShortcut("s", modifiers: .command)
                        .accessibilityIdentifier("systemfiles.save")
                }
                Button(changed ? "Discard" : "Done") { dismiss() }.buttonStyle(MuseQuietButtonStyle()).keyboardShortcut(.cancelAction)
                    .accessibilityIdentifier("systemfiles.done")
            }
            if let note = note {
                Text(note).font(.callout.italic()).foregroundStyle(.secondary)
                    .padding(10)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .background(MuseTheme.wash.opacity(0.55), in: RoundedRectangle(cornerRadius: MuseTheme.radiusSmall, style: .continuous))
            }
            if let content {
                if content.text != nil {
                    TextEditor(text: $draft).font(.callout.monospaced()).scrollContentBackground(.hidden)
                        .padding(8)
                        .background(MuseTheme.surface, in: RoundedRectangle(cornerRadius: MuseTheme.radiusSmall, style: .continuous))
                        .overlay(RoundedRectangle(cornerRadius: MuseTheme.radiusSmall, style: .continuous).strokeBorder(MuseTheme.line))
                        .disabled(!content.editable)
                        .accessibilityLabel(file.name)
                        .accessibilityIdentifier("systemfiles.editor")
                } else {
                    MuseEmptyState(title: "Not a text file", symbol: "doc",
                                   detail: "\(ByteCountFormatter.string(fromByteCount: Int64(content.size), countStyle: .file)). Only text files open here.")
                        .frame(maxWidth: .infinity, maxHeight: .infinity)
                }
            } else if error == nil {
                ProgressView().frame(maxWidth: .infinity, maxHeight: .infinity)
            }
            #if os(macOS)
            if let downloading {
                ProgressView(value: downloading) { Text("Downloading \(file.name)…").font(.caption) }
                    .accessibilityIdentifier("systemfiles.progress")
            }
            #endif
            if let error { Text(error).font(.caption).foregroundStyle(MuseTheme.danger) }
        }
        .padding(20)
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
        .background(MuseTheme.canvas)
        .interactiveDismissDisabled(changed)
        .task { await load() }
        #if os(macOS)
        .quickLookPreview($preview)
        .confirmationDialog("Delete \(file.name)?", isPresented: $confirmDelete) {
            Button("Delete", role: .destructive) { delete() }
            Button("Cancel", role: .cancel) {}
        } message: {
            Text("It's deleted from your assistant's folder for good, and its space is free at once.")
        }
        #endif
    }

    #if os(macOS)
    /// Quick Look, Save… and Delete, for any file (D232).
    private var fileActions: some View {
        HStack(spacing: 8) {
            Button { quickLook() } label: { Image(systemName: "eye") }
                .help("Quick Look").accessibilityLabel("Quick Look").accessibilityIdentifier("systemfiles.quickLook")
            Button { saveAs() } label: { Image(systemName: "square.and.arrow.down") }
                .help("Save a copy").accessibilityLabel("Save a copy").accessibilityIdentifier("systemfiles.download")
            // A memory page is the assistant's to forget (memory_forget), not deleted here.
            if !file.path.hasPrefix("memory/") {
                Button(role: .destructive) { confirmDelete = true } label: { Image(systemName: "trash") }
                    .help("Delete").accessibilityLabel("Delete").accessibilityIdentifier("systemfiles.delete")
            }
        }
        .buttonStyle(MuseQuietButtonStyle())
        .disabled(downloading != nil || !session.isConnected)
    }

    private func quickLook() {
        let dir = FileManager.default.temporaryDirectory.appendingPathComponent("KrewBot-files/\(UUID().uuidString)")
        download(to: dir.appendingPathComponent(file.name), making: dir) { preview = $0 }
    }

    private func saveAs() {
        let panel = NSSavePanel()
        panel.nameFieldStringValue = file.name
        guard panel.runModal() == .OK, let url = panel.url else { return }
        download(to: url, making: nil) { _ in }
    }

    private func download(to url: URL, making dir: URL?, then: @escaping (URL) -> Void) {
        downloading = 0
        error = nil
        Task {
            defer { downloading = nil }
            do {
                if let dir { try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true) }
                try await session.downloadSystemFile(file.path, to: url) { p in Task { @MainActor in if downloading != nil { downloading = p } } }
                then(url)
            } catch { self.error = error.localizedDescription }
        }
    }

    private func delete() {
        Task {
            do {
                try await session.deleteSystemFile(file.path)
                dismiss()
            } catch { self.error = error.localizedDescription }
        }
    }
    #endif

    /// What the file is, above it (not part of it), for the assistant's own files, as Muse does.
    private var note: String? {
        guard file.path.hasPrefix("memory/") else { return nil }
        switch file.name {
        case "INDEX.md": return "About this file: one line per memory page, rebuilt by KrewBot each time memory changes. It can't be edited here."
        case "SOUL.md": return "About this file: " + MemoryPageName.soul.blurb
        case "USER.md": return "About this file: " + MemoryPageName.user.blurb
        case "MEMORY.md": return "About this file: " + MemoryPageName.memory.blurb
        case "NOW.md": return "About this file: " + MemoryPageName.now.blurb
        default: return file.path.hasPrefix("memory/pages/") ? "About this file: what your assistant knows about this person or topic, from your chats." : nil
        }
    }

    private func load() async {
        do {
            let fresh = try await session.systemFile(file.path)
            content = fresh
            draft = fresh.text ?? ""
        } catch { self.error = error.localizedDescription }
    }

    private func save() {
        guard let content else { return }
        let text = draft
        saving = true
        error = nil
        Task {
            defer { saving = false }
            do {
                let fresh = try await session.saveSystemFile(file.path, text: text, modifiedAt: content.modifiedAt)
                self.content = fresh
                draft = fresh.text ?? text
            } catch { self.error = error.localizedDescription }
        }
    }
}

/// What a file is and how big, as the System files lists say it.
enum SystemFileText {
    static func kind(_ f: SystemFile) -> String {
        if f.folder { return "Folder" }
        let ext = (f.name as NSString).pathExtension.lowercased()
        return ext.isEmpty ? "File" : ext.uppercased()
    }

    static func size(_ f: SystemFile) -> String {
        if f.folder { return f.items.map { $0 == 1 ? "1 item" : "\($0) items" } ?? "" }
        return f.size.map { ByteCountFormatter.string(fromByteCount: Int64($0), countStyle: .file) } ?? ""
    }
}

#if os(iOS)
/// System files on the iPhone, as Muse's (owner, 2026-12-02): from the Library's …, one folder a page, folders
/// first; a folder opens its own page, a file opens to read and edit (SystemFileSheet).
struct PhoneSystemFolder: View {
    let session: Session
    /// The folder ("" is the assistant's folder).
    var path = ""
    @State private var files: [SystemFile]?
    @State private var open: SystemFile?
    @State private var error: String?
    @State private var byName = true

    private var sorted: [SystemFile] {
        let all = files ?? []
        let folders = all.filter(\.folder), rest = all.filter { !$0.folder }
        let order: (SystemFile, SystemFile) -> Bool = byName
            ? { $0.name.localizedStandardCompare($1.name) == .orderedAscending }
            : { $0.modifiedAt > $1.modifiedAt }
        return folders.sorted(by: order) + rest.sorted(by: order)
    }

    var body: some View {
        List {
            Section {
                ForEach(sorted, id: \.path) { f in
                    Group {
                        if f.folder {
                            NavigationLink { PhoneSystemFolder(session: session, path: f.path) } label: { row(f) }
                        } else {
                            Button { open = f } label: { row(f) }.buttonStyle(.plain)
                        }
                    }
                    .listRowBackground(MuseTheme.canvas)
                }
            } header: {
                HStack {
                    Text("Name")
                    Spacer()
                    Button { byName.toggle() } label: { Image(systemName: "arrow.up.arrow.down") }
                        .accessibilityLabel(byName ? "Sort by last modified" : "Sort by name")
                }
                .font(.callout.weight(.semibold)).textCase(nil)
            }
            if let error { Text(error).font(.caption).foregroundStyle(MuseTheme.danger) }
        }
        .listStyle(.plain)
        .scrollContentBackground(.hidden)
        .background(MuseTheme.canvas)
        .overlay { if files == nil && error == nil { ProgressView() } }
        .navigationTitle(path.isEmpty ? "System files" : (path as NSString).lastPathComponent)
        .navigationBarTitleDisplayMode(.inline)
        .task(id: session.isConnected) { await load() }
        .refreshable { await load() }
        .sheet(item: $open, onDismiss: { Task { await load() } }) { file in SystemFileSheet(session: session, file: file) }
        .accessibilityIdentifier("systemfiles.list")
    }

    private func row(_ f: SystemFile) -> some View {
        HStack(spacing: 12) {
            Image(systemName: f.folder ? "folder.fill" : "doc.text")
                .font(.system(size: f.folder ? 24 : 20))
                .foregroundStyle(f.folder ? AnyShapeStyle(Color.accentColor.opacity(0.85)) : AnyShapeStyle(.secondary))
                .frame(width: 34)
            VStack(alignment: .leading, spacing: 2) {
                Text(f.name).font(.body.weight(.medium)).lineLimit(1).truncationMode(.middle)
                Text(f.folder ? "Folder" : [SystemFileText.kind(f), SystemFileText.size(f)].filter { !$0.isEmpty }.joined(separator: " · "))
                    .font(.caption).foregroundStyle(.secondary)
            }
            Spacer(minLength: 0)
        }
        .padding(.vertical, 2)
        .contentShape(Rectangle())
        .accessibilityIdentifier("systemfiles.row.\(f.path)")
    }

    private func load() async {
        guard session.isConnected else { return }
        do { files = try await session.systemFiles(in: path); error = nil } catch { self.error = error.localizedDescription }
    }
}
#endif
