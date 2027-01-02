// "What I look for" on top of the Feed: one quiet line with what the daily news searches for; Edit opens the whole list.
import LocalMuseCore
import SwiftUI

struct FeedInterestsLine: View {
    let interests: [FeedInterest]
    /// nil for a guest: only the owner changes them.
    let edit: (() -> Void)?
    @Environment(\.dynamicTypeSize) private var size

    var body: some View {
        let layout = size.isAccessibilitySize ? AnyLayout(VStackLayout(alignment: .leading, spacing: 4)) : AnyLayout(HStackLayout(alignment: .firstTextBaseline, spacing: 10))
        layout {
            (Text("What I look for").fontWeight(.semibold) + Text(verbatim: "  " + summary).foregroundColor(.secondary))
                .font(.callout)
                // The empty line says what to do: never shortened.
                .lineLimit(interests.isEmpty ? nil : size.isAccessibilitySize ? 3 : 1)
                .frame(maxWidth: .infinity, alignment: .leading)
                .accessibilityIdentifier("feed.interests")
            if let edit {
                Button("Edit", action: edit).buttonStyle(MuseQuietButtonStyle())
                    .accessibilityLabel("Edit what I look for")
                    .accessibilityIdentifier("feed.interests.edit")
            }
        }
    }

    private var summary: String {
        interests.isEmpty ? "Nothing yet. Add what you'd like news about." : interests.map(\.text).joined(separator: " · ")
    }
}

/// The whole list: add one, change one by tapping it, take one off.
struct FeedInterestsEditor: View {
    let session: Session
    @Environment(\.dismiss) private var dismiss
    @State private var new = ""
    @State private var changing: FeedInterest?
    @State private var changed = ""
    @State private var busy = false
    @State private var removedFound = false
    @State private var error: String?
    @FocusState private var focus: Field?
    private enum Field { case new, change }

    /// Spaces as the server keeps them.
    private static func clean(_ text: String) -> String { text.split(whereSeparator: \.isWhitespace).joined(separator: " ") }
    /// As long as the server takes. A longer one is never cut without a sign: its button stays off.
    private static func fits(_ text: String) -> Bool { (1...200).contains(clean(text).count) }
    /// The text fields stay on without a connection: a field switched off loses the keyboard and what's being typed.
    private var ready: Bool { !busy && session.isConnected }

    private var interests: [FeedInterest] { session.feedInterests ?? [] }

    var body: some View {
        NavigationStack {
            List {
                HStack(spacing: 10) {
                    TextField("Add what you'd like news about", text: $new)
                        .focused($focus, equals: .new).submitLabel(.done).onSubmit(add)
                        .accessibilityIdentifier("feed.interests.new")
                    Button("Add", action: add).buttonStyle(MuseQuietButtonStyle())
                        .disabled(!ready || !Self.fits(new)).opacity(Self.fits(new) ? 1 : 0.4)
                        .accessibilityIdentifier("feed.interests.add")
                }
                .alignmentGuide(.listRowSeparatorLeading) { _ in 0 }
                .listRowBackground(MuseTheme.surface)
                ForEach(interests) { interest in
                    row(interest).listRowBackground(MuseTheme.surface)
                }
                Group {
                    if interests.isEmpty { Text("Nothing yet. Add what you'd like news about.") }
                    if removedFound { Text("I won't look for this again.").accessibilityIdentifier("feed.interests.gone") }
                    if let error { Text(error).foregroundStyle(MuseTheme.danger) }
                }
                .font(.callout).foregroundStyle(.secondary)
                .listRowSeparator(.hidden).listRowBackground(Color.clear)
            }
            .scrollContentBackground(.hidden)
            .background(MuseTheme.canvas)
            .navigationTitle("What I look for")
            #if os(iOS)
            .navigationBarTitleDisplayMode(.inline)
            #endif
            .toolbar { ToolbarItem(placement: .confirmationAction) { Button("Done") { dismiss() } } }
        }
        #if os(macOS)
        .frame(minWidth: 440, idealWidth: 480, minHeight: 420)
        #endif
        .accessibilityIdentifier("feed.interests.list")
    }

    @ViewBuilder private func row(_ interest: FeedInterest) -> some View {
        if changing?.id == interest.id {
            HStack(spacing: 10) {
                TextField("Add what you'd like news about", text: $changed)
                    .focused($focus, equals: .change).submitLabel(.done).onSubmit { save(interest) }
                    .accessibilityIdentifier("feed.interests.change")
                Button("Save") { save(interest) }.buttonStyle(MuseQuietButtonStyle())
                    .disabled(!ready || !canSave(interest)).opacity(canSave(interest) ? 1 : 0.4)
            }
        } else {
            HStack(spacing: 10) {
                Button { changed = interest.text; changing = interest; focus = .change } label: {
                    VStack(alignment: .leading, spacing: 2) {
                        Text(verbatim: interest.text).fixedSize(horizontal: false, vertical: true)
                        if !interest.own { Text("From your chats").font(.caption).foregroundStyle(.secondary) }
                    }
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain).disabled(!ready)
                .accessibilityHint("Changes it")
                Button { remove(interest) } label: { Image(systemName: "minus.circle").museIconTarget() }
                    .buttonStyle(.plain).foregroundStyle(.secondary).disabled(!ready)
                    .help("Remove")
                    .accessibilityLabel(Text(verbatim: "Remove \(interest.text)"))
            }
        }
    }

    private func add() {
        let text = Self.clean(new)
        guard Self.fits(text) else { return }
        act {
            try await session.addFeedInterest(text)
            if Self.clean(new) == text { new = "" } // not what was typed since
        }
    }

    private func canSave(_ interest: FeedInterest) -> Bool { Self.fits(changed) || Self.clean(changed) == Self.clean(interest.text) }

    private func save(_ interest: FeedInterest) {
        let text = Self.clean(changed)
        guard text != Self.clean(interest.text) else { changing = nil; return }
        guard Self.fits(text) else { return }
        act { try await session.changeFeedInterest(interest, to: text); changing = nil }
    }

    private func remove(_ interest: FeedInterest) {
        act { try await session.removeFeedInterest(interest.id); removedFound = !interest.own }
    }

    private func act(_ work: @escaping @MainActor () async throws -> Void) {
        guard ready else { return }
        busy = true; error = nil; removedFound = false
        Task {
            defer { busy = false }
            do { try await work() } catch {
                self.error = error.localizedDescription
                await session.loadFeedInterests() // what's really there now
            }
        }
    }
}
