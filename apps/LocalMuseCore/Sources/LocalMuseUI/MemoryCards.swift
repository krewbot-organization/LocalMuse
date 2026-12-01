import SwiftUI
import LocalMuseCore

/// SOUL.md and MEMORY.md, side by side at the end of Settings → KrewBot (decided 2026-11-30): the only memory the
/// user sees. Each card shows the page, a care note and when it last changed; tapping opens it to read, edit, and
/// undo the assistant's latest change. The same on the iPhone and the Mac.
struct MemoryCards: View {
    let session: Session
    @State private var pages: [MemoryPageName: MemoryPageInfo] = [:]
    @State private var open: MemoryPageName?

    var body: some View {
        HStack(alignment: .top, spacing: 12) {
            ForEach(MemoryPageName.allCases, id: \.self) { name in
                MemoryCard(name: name, info: pages[name]) { open = name }
                    .disabled(!session.isConnected || pages[name] == nil)
            }
        }
        .task(id: session.isConnected) { await load() }
        .sheet(item: $open) { name in
            MemoryPageSheet(session: session, name: name, info: pages[name]) { pages[name] = $0 }
                #if os(macOS)
                .frame(minWidth: 520, idealWidth: 620, minHeight: 460, idealHeight: 620)
                #endif
        }
    }

    private func load() async {
        guard session.isConnected else { return }
        for name in MemoryPageName.allCases {
            if let info = try? await session.memoryPage(name) { pages[name] = info }
        }
    }
}

extension MemoryPageName: Identifiable {
    public var id: String { rawValue }
}

private extension MemoryPageName {
    var symbol: String { self == .soul ? "heart.fill" : "bubble.left.and.text.bubble.right.fill" }
    var blurb: String {
        self == .soul ? "Who your assistant is. It can grow into it, and tells you when it changes it."
                      : "What your assistant knows about you, and what you want in your Feed."
    }
}

/// One page as a card: the icon, the file's name, ACCESS WITH CARE, and the last change.
private struct MemoryCard: View {
    let name: MemoryPageName
    let info: MemoryPageInfo?
    let action: () -> Void

    var body: some View {
        Button(action: action) {
            VStack(alignment: .leading, spacing: 10) {
                Image(systemName: name.symbol)
                    .font(.title2)
                    .foregroundStyle(MuseTheme.accent)
                    .frame(width: 40, height: 40)
                    .background(MuseTheme.accent.opacity(0.14), in: Circle())
                VStack(alignment: .leading, spacing: 3) {
                    Text(name.fileName).font(MuseTheme.headline).foregroundStyle(.primary)
                    Text("ACCESS WITH CARE").font(.caption2.weight(.semibold)).tracking(0.8).foregroundStyle(MuseTheme.coral)
                }
                Text(changed).font(.caption).foregroundStyle(.secondary).lineLimit(1)
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .museCard()
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityElement(children: .combine)
        .accessibilityLabel("\(name.fileName), access with care, \(changed)")
        .accessibilityHint("Opens it to read or edit")
        .accessibilityIdentifier("memory.card.\(name.rawValue)")
    }

    private var changed: String {
        guard let at = info?.changedAt else { return info == nil ? "Loading…" : "Not changed yet" }
        return "Changed \(at.date.formatted(date: .abbreviated, time: .omitted))"
    }
}

/// A page in full: read it, edit it, or undo the assistant's latest change.
struct MemoryPageSheet: View {
    let session: Session
    let name: MemoryPageName
    let changed: (MemoryPageInfo) -> Void
    @State private var info: MemoryPageInfo?
    @State private var draft = ""
    @State private var editing = false
    @State private var error: String?
    @Environment(\.dismiss) private var dismiss

    init(session: Session, name: MemoryPageName, info: MemoryPageInfo?, changed: @escaping (MemoryPageInfo) -> Void) {
        self.session = session
        self.name = name
        self.changed = changed
        _info = State(initialValue: info)
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 14) {
            HStack(spacing: 10) {
                Label(name.fileName, systemImage: name.symbol).font(MuseTheme.title)
                Spacer()
                if editing {
                    Button("Cancel") { editing = false }.buttonStyle(MuseQuietButtonStyle()).keyboardShortcut(.cancelAction)
                    Button("Save") { save() }.buttonStyle(MusePrimaryButtonStyle()).disabled(draft == info?.text)
                        .accessibilityIdentifier("memory.save")
                } else {
                    Button("Edit") { draft = info?.text ?? ""; editing = true }.buttonStyle(MuseSecondaryButtonStyle())
                        .disabled(info == nil || !session.isConnected)
                        .accessibilityIdentifier("memory.edit")
                    Button("Done") { dismiss() }.buttonStyle(MuseQuietButtonStyle()).keyboardShortcut(.cancelAction)
                }
            }
            Text(name.blurb).font(.callout).foregroundStyle(.secondary)
            if let change = info?.lastAgentChange, !editing {
                HStack(spacing: 6) {
                    Image(systemName: "sparkles").foregroundStyle(.secondary)
                    Text("Your assistant: \(change.summary) · \(change.at.date, style: .relative) ago")
                        .font(.caption).foregroundStyle(.secondary).lineLimit(2)
                    Spacer()
                    Button("Undo") { run { try await session.undoMemoryPage(name) } }
                        .buttonStyle(MuseQuietButtonStyle()).font(.caption)
                        .accessibilityIdentifier("memory.undo")
                }
                .padding(10)
                .background(MuseTheme.wash.opacity(0.55), in: RoundedRectangle(cornerRadius: MuseTheme.radiusSmall, style: .continuous))
            }
            if editing {
                TextEditor(text: $draft).font(.callout.monospaced()).scrollContentBackground(.hidden)
                    .padding(8)
                    .background(MuseTheme.canvas, in: RoundedRectangle(cornerRadius: MuseTheme.radiusSmall, style: .continuous))
                    .overlay(RoundedRectangle(cornerRadius: MuseTheme.radiusSmall, style: .continuous).strokeBorder(MuseTheme.line))
                    .accessibilityLabel(name.fileName)
                    .accessibilityIdentifier("memory.editor")
            } else {
                ScrollView {
                    // The page in full (MuseFormattedText caps prose at 320pt, for tool output).
                    MuseMarkdown(text: info?.text ?? "").font(.callout)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .textSelection(.enabled)
                }
                .frame(maxHeight: .infinity)
            }
            if let error { Text(error).font(.caption).foregroundStyle(MuseTheme.danger) }
        }
        .padding(20)
        // The whole sheet, top down: the text scrolls in the space left under the buttons.
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
        .background(MuseTheme.canvas)
        // A swipe down mustn't drop unsaved edits.
        .interactiveDismissDisabled(editing)
        #if os(iOS)
        .presentationDetents([.large])
        .presentationDragIndicator(.visible)
        #endif
        .task {
            if let fresh = try? await session.memoryPage(name) { info = fresh; changed(fresh) }
        }
    }

    private func save() {
        let text = draft
        run { try await session.setMemoryPage(name, text: text) } then: { editing = false }
    }

    private func run(_ work: @escaping () async throws -> MemoryPageInfo, then: @escaping () -> Void = {}) {
        error = nil
        Task {
            do {
                let fresh = try await work()
                info = fresh
                changed(fresh)
                then()
            } catch { self.error = error.localizedDescription }
        }
    }
}
