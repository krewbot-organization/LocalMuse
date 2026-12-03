import SwiftUI
import LocalMuseCore

/// The memory the user sees, at the end of Settings → KrewBot (design §7): SOUL.md, USER.md, MEMORY.md and NOW.md, and People &
/// topics, a page per person or topic. Each card shows the page, a care note and when it last changed; tapping opens it
/// to read, edit, and undo the assistant's latest change. The same on the iPhone and the Mac.
struct MemoryCards: View {
    let session: Session
    @State private var pages: [MemoryPageName: MemoryPageInfo] = [:]
    /// nil: the server has no people pages (an older one) or hasn't answered yet.
    @State private var people: [MemoryPageEntry]?
    @State private var open: MemoryPageName?
    @State private var openPeople = false
    /// Pages loaded once: a page an older server doesn't have (USER.md, NOW.md) has no card.
    @State private var loaded = false

    var body: some View {
        LazyVGrid(columns: [GridItem(.adaptive(minimum: 150), spacing: 12, alignment: .top)], spacing: 12) {
            ForEach(MemoryPageName.cards.filter { !loaded || pages[$0] != nil }, id: \.self) { name in
                MemoryCard(id: name.rawValue, symbol: name.symbol, title: name.fileName, detail: changed(pages[name])) { open = name }
                    .disabled(!session.isConnected || pages[name] == nil)
            }
            if let people {
                MemoryCard(id: "people", symbol: "person.2.fill", title: "People & topics", detail: people.isEmpty ? "None yet" : people.count == 1 ? "1 page" : "\(people.count) pages") {
                    openPeople = true
                }
                    .disabled(!session.isConnected)
            }
        }
        .task(id: session.isConnected) { await load() }
        .sheet(item: $open) { name in
            MemoryPageSheet(session: session, name: name, info: pages[name]) { pages[name] = $0 }
                #if os(macOS)
                .frame(minWidth: 520, idealWidth: 620, minHeight: 460, idealHeight: 620)
                #endif
        }
        .sheet(isPresented: $openPeople, onDismiss: { Task { await load() } }) {
            MemoryPeopleSheet(session: session, entries: people ?? [])
                #if os(macOS)
                .frame(minWidth: 520, idealWidth: 620, minHeight: 460, idealHeight: 620)
                #endif
        }
    }

    private func load() async {
        guard session.isConnected else { return }
        for name in MemoryPageName.cards {
            if let info = try? await session.memoryPage(name) { pages[name] = info }
        }
        people = try? await session.memoryPages()
        loaded = true
    }

    private func changed(_ info: MemoryPageInfo?) -> String {
        guard let at = info?.changedAt else { return info == nil ? "Loading…" : "Not changed yet" }
        return "Changed \(at.date.formatted(date: .abbreviated, time: .omitted))"
    }
}

/// People & topics: the pages, best first; one opens like the other cards.
private struct MemoryPeopleSheet: View {
    let session: Session
    let entries: [MemoryPageEntry]
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        NavigationStack {
            List(entries, id: \.page) { entry in
                NavigationLink {
                    MemoryPageSheet(session: session, name: entry.page, title: name(entry), info: nil) { _ in }
                } label: {
                    VStack(alignment: .leading, spacing: 2) {
                        Text(name(entry)).font(MuseTheme.headline)
                        Text(entry.title).font(.caption).foregroundStyle(.secondary).lineLimit(2)
                    }
                }
                .accessibilityIdentifier("memory.page.\(entry.page.rawValue)")
            }
            .overlay {
                if entries.isEmpty {
                    Text("Your assistant adds a page here for each person or topic you talk about.")
                        .font(.callout).foregroundStyle(.secondary).multilineTextAlignment(.center).padding()
                }
            }
            .navigationTitle("People & topics")
            .toolbar { ToolbarItem(placement: .confirmationAction) { Button("Done") { dismiss() } } }
        }
    }

    /// "Anna" from "Anna: the user's sister…".
    private func name(_ entry: MemoryPageEntry) -> String {
        String(entry.title.split(separator: ":", maxSplits: 1).first ?? Substring(entry.title)).trimmingCharacters(in: .whitespaces)
    }
}

extension MemoryPageName: Identifiable {
    public var id: String { rawValue }
}

private extension MemoryPageName {
    var symbol: String {
        switch self {
        case .soul: "heart.fill"
        case .user: "person.crop.circle.fill"
        case .memory: "bubble.left.and.text.bubble.right.fill"
        case .now: "clock.fill"
        default: "person.2.fill"
        }
    }
    var blurb: String {
        switch self {
        case .soul: "Who your assistant is. It can grow into it, and tells you when it changes it."
        case .user: "Who you are: your name, how to address you, your work and your preferences."
        case .memory: "What else your assistant knows about you, and what you want in your Feed."
        case .now: "What's going on now: your projects, what you've committed to, open threads. Rewritten every night."
        default: "What your assistant knows about this person or topic, from your chats."
        }
    }
}

/// One page as a card: the icon, the file's name, ACCESS WITH CARE, and the last change.
private struct MemoryCard: View {
    let id: String
    let symbol: String
    let title: String
    let detail: String
    let action: () -> Void

    var body: some View {
        Button(action: action) {
            VStack(alignment: .leading, spacing: 10) {
                Image(systemName: symbol)
                    .font(.title2)
                    .foregroundStyle(MuseTheme.accent)
                    .frame(width: 40, height: 40)
                    .background(MuseTheme.accent.opacity(0.14), in: Circle())
                VStack(alignment: .leading, spacing: 3) {
                    Text(title).font(MuseTheme.headline).foregroundStyle(.primary).lineLimit(2)
                    Text("ACCESS WITH CARE").font(.caption2.weight(.semibold)).tracking(0.8).foregroundStyle(MuseTheme.coral)
                }
                Text(detail).font(.caption).foregroundStyle(.secondary).lineLimit(1)
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .museCard()
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityElement(children: .combine)
        .accessibilityLabel("\(title), access with care, \(detail)")
        .accessibilityHint("Opens it to read or edit")
        .accessibilityIdentifier("memory.card.\(id)")
    }
}

/// A page in full: read it, edit it, or undo the assistant's latest change.
struct MemoryPageSheet: View {
    let session: Session
    let name: MemoryPageName
    let title: String
    let changed: (MemoryPageInfo) -> Void
    @State private var info: MemoryPageInfo?
    @State private var draft = ""
    @State private var editing = false
    @State private var error: String?
    @Environment(\.dismiss) private var dismiss

    init(session: Session, name: MemoryPageName, title: String? = nil, info: MemoryPageInfo?, changed: @escaping (MemoryPageInfo) -> Void) {
        self.session = session
        self.name = name
        self.title = title ?? name.fileName
        self.changed = changed
        _info = State(initialValue: info)
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 14) {
            HStack(spacing: 10) {
                Label(title, systemImage: name.symbol).font(MuseTheme.title)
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
                    .accessibilityLabel(title)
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
