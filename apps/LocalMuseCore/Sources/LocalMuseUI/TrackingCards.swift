// The To-do page's questions (TrackingView): "Were these you?" about account notices, and whether to close old items.
import LocalMuseCore
import SwiftUI

/// Buttons side by side, one under the other where they don't fit (a narrow iPhone, larger text).
private struct CardButtons<Content: View>: View {
    @ViewBuilder let content: () -> Content
    var body: some View {
        ViewThatFits(in: .horizontal) {
            HStack(spacing: 8) { content() }.fixedSize(horizontal: true, vertical: false)
            VStack(alignment: .leading, spacing: 8) { content() }
        }
        .buttonStyle(MuseSecondaryButtonStyle())
    }
}

/// The one question about account notices. What a mail says is plain text here: nothing in it opens or can be tapped.
struct AccountQuestionCard: View {
    let item: TrackingItem
    let enabled: Bool
    let allMine: () -> Void
    let answer: (_ notice: String, _ mine: Bool) -> Void
    @State private var each = false
    /// Just opened one by one: an answer's button may be where the finger still is.
    @State private var opening = false

    private var waiting: [AccountNotice] { (item.notices ?? []).filter { $0.answer == nil } }

    var body: some View {
        let waiting = waiting
        VStack(alignment: .leading, spacing: 12) {
            Text(waiting.count == 1 ? "Was this you?" : "Were these you?").font(.body.weight(.semibold))
                .accessibilityAddTraits(.isHeader)
            ForEach(waiting) { notice in
                VStack(alignment: .leading, spacing: 8) {
                    VStack(alignment: .leading, spacing: 2) {
                        Text(verbatim: notice.label).font(.callout.weight(.medium))
                        Text(verbatim: Self.detail(notice)).font(.caption).foregroundStyle(.secondary)
                    }
                    .fixedSize(horizontal: false, vertical: true)
                    .accessibilityElement(children: .combine)
                    if each || waiting.count == 1 {
                        CardButtons {
                            Button("Yes, it was me") { answer(notice.id, true) }
                                .accessibilityIdentifier("tracking.notice.yes")
                            Button("No, not me") { answer(notice.id, false) }
                                .accessibilityIdentifier("tracking.notice.no")
                        }
                        .accessibilityHint(Text(verbatim: notice.label))
                    }
                }
            }
            if waiting.count > 1, !each {
                CardButtons {
                    Button("Yes, all me", action: allMine).accessibilityIdentifier("tracking.notices.all")
                    Button("Look at each") { tapOrPress(lookAtEach) }
                        .accessibilityIdentifier("tracking.notices.each")
                }
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .disabled(!enabled || opening)
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("tracking.question")
    }

    private func lookAtEach() {
        opening = true
        withAnimation(.snappy) { each = true }
        Task { try? await Task.sleep(for: .milliseconds(600)); opening = false }
    }

    /// "Example Mail · no-reply@mail.example · Jan 4".
    static func detail(_ notice: AccountNotice) -> String {
        [notice.service, notice.sender ?? "sender not confirmed", notice.at.date.formatted(.dateTime.day().month(.abbreviated))]
            .compactMap { $0 }.filter { !$0.isEmpty }.joined(separator: " · ")
    }
}

/// Old items, asked about in one go.
struct TidyCard: View {
    let kind: TrackingTidy.Kind
    let count: Int
    let enabled: Bool
    let closeAll: () -> Void
    let choose: () -> Void
    let keepAll: () -> Void

    private var question: String {
        switch (kind, count) {
        case (.first, 1): "You have 1 open thing from earlier. Shall we go through it?"
        case (.first, _): "You have \(count) open things from earlier. Shall we go through the old ones?"
        case (_, 1): "I added 1 thing that nobody has touched for over two weeks. Close it?"
        default: "I added \(count) things that nobody has touched for over two weeks. Close them?"
        }
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            Text(question).font(.body.weight(.semibold)).fixedSize(horizontal: false, vertical: true)
            CardButtons {
                Button("Close all", action: closeAll).accessibilityIdentifier("tracking.tidy.close")
                Button("Choose", action: choose).accessibilityIdentifier("tracking.tidy.choose")
                Button("Keep all", action: keepAll).accessibilityIdentifier("tracking.tidy.keep")
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .disabled(!enabled)
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("tracking.tidy")
    }
}

/// Choose: which of the old items to close. Left without the button, nothing is sent.
struct TidyChooser: View {
    let items: [TrackingItem]
    let close: (Set<String>) -> Void
    @Environment(\.dismiss) private var dismiss
    @Environment(\.dynamicTypeSize) private var size
    @State private var ticked: Set<String> = []

    var body: some View {
        NavigationStack {
            List {
                // With very large text the bar cuts its title off: here it wraps.
                if size.isAccessibilitySize {
                    Text("Choose what to close").font(.headline).fixedSize(horizontal: false, vertical: true)
                        .accessibilityAddTraits(.isHeader)
                        .listRowSeparator(.hidden).listRowBackground(Color.clear)
                }
                ForEach(items) { item in
                    let on = ticked.contains(item.id)
                    Button { if on { ticked.remove(item.id) } else { ticked.insert(item.id) } } label: {
                        HStack(alignment: .firstTextBaseline, spacing: 10) {
                            Image(systemName: on ? "checkmark.circle.fill" : "circle")
                                .foregroundStyle(on ? MuseTheme.sage : MuseTheme.accent.opacity(0.5))
                            VStack(alignment: .leading, spacing: 2) {
                                Text(item.title).font(.body.weight(.medium))
                                if !item.status.isEmpty { Text(item.status).font(.caption).foregroundStyle(.secondary).lineLimit(2) }
                            }
                            Spacer(minLength: 0)
                        }
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .accessibilityAddTraits(on ? .isSelected : [])
                    .listRowBackground(MuseTheme.surface)
                }
            }
            .scrollContentBackground(.hidden)
            .background(MuseTheme.canvas)
            .navigationTitle(size.isAccessibilitySize ? "" : "Choose what to close")
            #if os(iOS)
            .navigationBarTitleDisplayMode(.inline)
            #endif
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("Cancel") { dismiss() } }
                ToolbarItem(placement: .confirmationAction) {
                    Button(ticked.isEmpty ? "Keep all" : "Close \(ticked.count)") { close(ticked); dismiss() }
                        .accessibilityIdentifier("tracking.choose.done")
                }
            }
        }
        #if os(macOS)
        .frame(minWidth: 440, idealWidth: 480, minHeight: 420)
        #endif
        .accessibilityIdentifier("tracking.choose")
    }
}

/// Closed in the last 30 days, each with Bring back.
struct ClosedTracking: View {
    let session: Session
    @Environment(\.dismiss) private var dismiss
    @State private var items: [TrackingItem]?
    @State private var error: String?

    var body: some View {
        NavigationStack {
            List {
                ForEach(items ?? []) { item in
                    HStack(spacing: 10) {
                        VStack(alignment: .leading, spacing: 2) {
                            Text(item.title).font(.body.weight(.medium))
                            if let at = item.closedAt {
                                Text(at.date.formatted(.dateTime.weekday(.abbreviated).day().month(.abbreviated)))
                                    .font(.caption).foregroundStyle(.secondary)
                            }
                        }
                        Spacer(minLength: 8)
                        Button("Bring back") { bringBack(item) }
                            .buttonStyle(MuseQuietButtonStyle()).disabled(!session.isConnected)
                            .accessibilityHint(Text(verbatim: item.title))
                    }
                    .listRowBackground(MuseTheme.surface)
                }
                if let error { Text(error).font(.caption).foregroundStyle(MuseTheme.danger).listRowBackground(Color.clear) }
            }
            .overlay {
                if items == nil && error == nil { ProgressView() }
                if items?.isEmpty == true { Text("Nothing closed in the last 30 days.").foregroundStyle(.secondary) }
            }
            .scrollContentBackground(.hidden)
            .background(MuseTheme.canvas)
            .navigationTitle("Closed in the last 30 days")
            #if os(iOS)
            .navigationBarTitleDisplayMode(.inline)
            #endif
            .toolbar { ToolbarItem(placement: .confirmationAction) { Button("Done") { dismiss() } } }
        }
        #if os(macOS)
        .frame(minWidth: 440, idealWidth: 480, minHeight: 420)
        #endif
        // Again after a reconnect.
        .task(id: session.isConnected) {
            do { items = try await session.closedTracking(); error = nil } catch { if items == nil, !Task.isCancelled { self.error = error.localizedDescription } }
        }
        .accessibilityIdentifier("tracking.closed.list")
    }

    private func bringBack(_ item: TrackingItem) {
        error = nil
        Task {
            do {
                try await session.setTrackingDone(item.id, done: false)
                withAnimation { items?.removeAll { $0.id == item.id } }
            } catch { self.error = error.localizedDescription }
        }
    }
}
