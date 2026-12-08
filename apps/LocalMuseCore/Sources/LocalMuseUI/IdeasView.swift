// Ideas (docs/localmuse/ideas.md, decided 2026-12-06; alpha): things the assistant offers to build or do for you.
// Personal ideas first with no heading, then the catalog in its sections. A row's ⋯ (Mac) or long press (iPhone) has
// Let's do it, More like this and Not interested; tapping it opens its preview, where each part can be left out.
import LocalMuseCore
import SwiftUI

struct IdeasView: View {
    let session: Session
    /// Opens the chat an idea was started in (the main chat).
    let openChat: (String) -> Void
    @State private var preview: Idea?
    @State private var feedbackFor: Idea?
    @State private var toast: IdeaToast?
    @State private var error: String?

    private var assistantName: String { session.info?.assistantName ?? session.credentials.name }

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 22) {
                #if os(macOS)
                MuseSectionHeader(title: "Ideas", subtitle: "Things \(assistantName) can build or do for you.")
                #endif
                if session.ideas.isEmpty { emptyState }
                let personal = session.ideas.filter { $0.kind == .personal }
                if !personal.isEmpty { group(personal) }
                ForEach(IdeaSections.catalog(session.ideas), id: \.title) { section in
                    VStack(alignment: .leading, spacing: 10) {
                        Text(section.title).font(MuseTheme.headline).accessibilityAddTraits(.isHeader)
                        group(section.ideas)
                    }
                }
                if let error { Text(error).font(.callout).foregroundStyle(MuseTheme.danger) }
            }
            #if os(macOS)
            .padding(24)
            #else
            .padding(16)
            #endif
            .frame(maxWidth: MuseTheme.column)
            .frame(maxWidth: .infinity)
            .animation(.snappy(duration: 0.3), value: session.ideas.map(\.id))
        }
        .background(MuseTheme.canvas)
        .navigationTitle("Ideas")
        .overlay(alignment: .top) {
            if let toast { toastView(toast) }
        }
        .animation(.snappy(duration: 0.25), value: toast)
        // A toast goes by itself after a few seconds; a new one starts its own time.
        .task(id: toast) {
            guard toast != nil else { return }
            // Long enough to reach Give feedback (4 s was too quick in testing, 2026-12-07).
            try? await Task.sleep(for: .seconds(8))
            if !Task.isCancelled { toast = nil }
        }
        .sheet(item: $preview) { idea in
            IdeaPreview(idea: idea,
                        start: { skip in try await start(idea, skip: skip) },
                        moreLikeThis: { preview = nil; moreLikeThis(idea) },
                        notInterested: { preview = nil; notInterested(idea) })
                #if os(iOS)
                .presentationDetents([.medium, .large])
                .presentationDragIndicator(.visible)
                #else
                .frame(minWidth: 460, idealWidth: 520, minHeight: 440, idealHeight: 560)
                #endif
        }
        .sheet(item: $feedbackFor) { idea in
            IdeaFeedbackSheet { reason, text in
                try await session.dismissIdea(idea.id, reason: reason, text: text)
                feedbackFor = nil
                toast = IdeaToast(text: IdeaToast.thanks)
            }
            #if os(iOS)
            .presentationDetents([.medium, .large])
            .presentationDragIndicator(.visible)
            #else
            .frame(width: 420)
            #endif
        }
    }

    /// Rows in one rounded block, a hairline between them.
    private func group(_ ideas: [Idea]) -> some View {
        VStack(spacing: 0) {
            ForEach(Array(ideas.enumerated()), id: \.element.id) { i, idea in
                if i > 0 { Divider().padding(.leading, 70) }
                row(idea)
            }
        }
        .background(MuseTheme.surface, in: RoundedRectangle(cornerRadius: MuseTheme.radius, style: .continuous))
        .overlay(RoundedRectangle(cornerRadius: MuseTheme.radius, style: .continuous).strokeBorder(MuseTheme.line))
    }

    private func row(_ idea: Idea) -> some View {
        HStack(spacing: 12) {
            Button { preview = idea } label: {
                HStack(spacing: 12) {
                    Text(idea.emoji).font(.system(size: 28))
                        .frame(width: 44, height: 44)
                        .background(MuseTheme.wash.opacity(0.5), in: RoundedRectangle(cornerRadius: 12, style: .continuous))
                    VStack(alignment: .leading, spacing: 3) {
                        // Titles in full, summaries up to five lines, as Muse lists them (owner, 2026-12-08: two lines cut them off).
                        Text(idea.title).font(.body.weight(.semibold)).fixedSize(horizontal: false, vertical: true)
                        Text(idea.summary).font(.callout).foregroundStyle(.secondary).lineLimit(5).fixedSize(horizontal: false, vertical: true)
                    }
                    Spacer(minLength: 0)
                }
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityHint("Shows what it includes")
            if idea.state == .started {
                Image(systemName: "checkmark.circle.fill").foregroundStyle(MuseTheme.sage).accessibilityLabel("Started")
            }
            #if os(macOS)
            Menu { menu(idea) } label: {
                Image(systemName: "ellipsis").frame(width: 28, height: 28).contentShape(Rectangle())
            }
            .menuIndicator(.hidden)
            .menuStyle(.borderlessButton)
            .fixedSize()
            .foregroundStyle(.secondary)
            .accessibilityLabel("Idea actions")
            .disabled(!session.isConnected)
            #endif
        }
        .padding(.horizontal, 14).padding(.vertical, 12)
        // The iPhone's long press (the Mac's right click too).
        .contextMenu { menu(idea) }
    }

    @ViewBuilder private func menu(_ idea: Idea) -> some View {
        IdeaMenu(start: { act { try await start(idea, skip: []) } },
                 moreLikeThis: { moreLikeThis(idea) },
                 notInterested: { notInterested(idea) })
    }

    // MARK: - actions

    /// Let's do it: the server sends "Let's do it: <title>" to the main chat and starts; then that chat opens.
    private func start(_ idea: Idea, skip: [Int]) async throws {
        let chatId = try await session.startIdea(idea.id, skipParts: skip)
        preview = nil
        openChat(chatId)
    }

    private func moreLikeThis(_ idea: Idea) {
        act {
            try await session.moreLikeThis(idea.id)
            toast = IdeaToast(text: IdeaToast.thanks)
        }
    }

    /// The row goes at once; the toast offers Give feedback.
    private func notInterested(_ idea: Idea) {
        toast = IdeaToast(text: IdeaToast.dismissed, feedbackFor: idea)
        act { try await session.dismissIdea(idea.id) }
    }

    private func act(_ work: @escaping () async throws -> Void) {
        error = nil
        Task { do { try await work() } catch { self.error = error.localizedDescription } }
    }

    private func toastView(_ t: IdeaToast) -> some View {
        HStack(spacing: 14) {
            Text(t.text).font(.callout.weight(.medium))
            if let idea = t.feedbackFor {
                Button("Give feedback") {
                    toast = nil
                    feedbackFor = idea
                }
                .buttonStyle(.plain)
                .font(.callout.weight(.semibold))
                .foregroundStyle(MuseTheme.accent)
            }
        }
        .padding(.horizontal, 18).padding(.vertical, 11)
        // Opaque and at the top, as Muse shows it: a see-through one at the bottom was hard to read over the list on
        // the iPhone, and the tab bar is there now (2026-12-08).
        .background(MuseTheme.surface, in: Capsule())
        .overlay(Capsule().strokeBorder(MuseTheme.line))
        .shadow(color: .black.opacity(0.16), radius: 14, y: 4)
        .padding(.top, 12)
        .transition(.move(edge: .top).combined(with: .opacity))
        .accessibilityElement(children: .combine)
    }

    private var emptyState: some View {
        MuseEmptyState(title: "No ideas yet.", symbol: "lightbulb",
                       detail: "New ideas appear here as \(assistantName) learns about you.")
            .frame(maxWidth: .infinity)
            .padding(.vertical, 24)
    }
}

/// The small message at the bottom after More like this or Not interested.
struct IdeaToast: Equatable {
    static let thanks = "Thanks for the feedback."
    static let dismissed = "Idea dismissed"
    let id = UUID()
    let text: String
    /// Not interested: Give feedback opens the reasons for this idea.
    var feedbackFor: Idea?
}

/// The catalog's ideas grouped by section, in the server's order (a section without a name: "More ideas").
enum IdeaSections {
    struct Section { let title: String; var ideas: [Idea] }

    static func catalog(_ ideas: [Idea]) -> [Section] {
        var out: [Section] = []
        for idea in ideas where idea.kind == .catalog {
            let title = idea.section ?? "More ideas"
            if let i = out.firstIndex(where: { $0.title == title }) { out[i].ideas.append(idea) } else { out.append(Section(title: title, ideas: [idea])) }
        }
        return out
    }
}

/// A row's and the preview's menu: Let's do it, then More like this and Not interested (red).
struct IdeaMenu: View {
    let start: () -> Void
    let moreLikeThis: () -> Void
    let notInterested: () -> Void

    var body: some View {
        Button("Let's do it", systemImage: "wand.and.stars", action: start)
        Divider()
        Button("More like this", systemImage: "hand.thumbsup", action: moreLikeThis)
        // Red on iPhone (destructive); a Mac menu doesn't color its items, even when asked (tested 2026-12-07).
        Button("Not interested", systemImage: "hand.thumbsdown", role: .destructive, action: notInterested)
    }
}

extension IdeaPart.Kind {
    var symbol: String {
        switch self {
        case .space: "rectangle.on.rectangle"
        case .schedule: "clock.arrow.circlepath"
        case .todo: "checklist"
        case .email: "envelope"
        case .memory: "brain"
        case .task: "doc.text"
        }
    }
}

/// An idea's preview (a sheet; the iPhone's from the bottom): what it is, what's included (each part can be left out,
/// at least one stays), how it works, and Let's do it.
struct IdeaPreview: View {
    let idea: Idea
    /// Starts it without the parts left out (their indexes); closes the sheet and opens the chat when it's done.
    let start: ([Int]) async throws -> Void
    let moreLikeThis: () -> Void
    let notInterested: () -> Void
    @State private var included: Set<Int>
    @State private var starting = false
    @State private var error: String?
    @Environment(\.dismiss) private var dismiss

    init(idea: Idea, start: @escaping ([Int]) async throws -> Void, moreLikeThis: @escaping () -> Void, notInterested: @escaping () -> Void) {
        self.idea = idea
        self.start = start
        self.moreLikeThis = moreLikeThis
        self.notInterested = notInterested
        _included = State(initialValue: Set(idea.parts.indices))
    }

    /// The parts left out, for ideas.start's `skipParts`.
    var skipped: [Int] { IdeaPreview.skipped(parts: idea.parts.count, included: included) }

    static func skipped(parts: Int, included: Set<Int>) -> [Int] { (0..<parts).filter { !included.contains($0) } }

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 18) {
                HStack(alignment: .top) {
                    Text(idea.emoji).font(.system(size: 40))
                    Spacer(minLength: 8)
                    Button { dismiss() } label: {
                        Image(systemName: "xmark").font(.system(size: 13, weight: .semibold))
                            .frame(width: 32, height: 32)
                            .background(Circle().fill(MuseTheme.surface)).overlay(Circle().strokeBorder(MuseTheme.line))
                            .contentShape(Circle())
                    }
                    .buttonStyle(.plain).foregroundStyle(.secondary)
                    .keyboardShortcut(.cancelAction)
                    .accessibilityLabel("Close")
                }
                VStack(alignment: .leading, spacing: 6) {
                    Text(idea.title).font(MuseTheme.title).fixedSize(horizontal: false, vertical: true)
                    Text(idea.summary).font(.body).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
                }
                if !idea.parts.isEmpty {
                    VStack(alignment: .leading, spacing: 10) {
                        Text("What's included").font(MuseTheme.headline).accessibilityAddTraits(.isHeader)
                        VStack(spacing: 0) {
                            ForEach(Array(idea.parts.enumerated()), id: \.offset) { i, part in
                                if i > 0 { Divider().padding(.leading, 52) }
                                partRow(i, part)
                            }
                        }
                        .background(MuseTheme.surface, in: RoundedRectangle(cornerRadius: MuseTheme.radiusSmall, style: .continuous))
                        .overlay(RoundedRectangle(cornerRadius: MuseTheme.radiusSmall, style: .continuous).strokeBorder(MuseTheme.line))
                    }
                }
                if !idea.howItWorks.isEmpty {
                    VStack(alignment: .leading, spacing: 6) {
                        Text("How it works").font(MuseTheme.headline).accessibilityAddTraits(.isHeader)
                        Text(idea.howItWorks).font(.callout).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
                    }
                }
                if let error { Text(error).font(.callout).foregroundStyle(MuseTheme.danger) }
            }
            .padding(24)
        }
        .background(MuseTheme.canvas)
        .safeAreaInset(edge: .bottom, spacing: 0) { actions }
    }

    private func partRow(_ i: Int, _ part: IdeaPart) -> some View {
        let on = included.contains(i)
        // At least one part stays: the last one ticked can't be turned off.
        let locked = on && included.count == 1
        return Button {
            if on { if !locked { included.remove(i) } } else { included.insert(i) }
        } label: {
            HStack(spacing: 12) {
                Image(systemName: part.kind.symbol).font(.system(size: 14, weight: .medium)).foregroundStyle(MuseTheme.accent)
                    .frame(width: 28, height: 28)
                    .background(MuseTheme.wash.opacity(0.6), in: RoundedRectangle(cornerRadius: 8, style: .continuous))
                VStack(alignment: .leading, spacing: 2) {
                    Text(part.title).font(.callout.weight(.semibold)).fixedSize(horizontal: false, vertical: true)
                    Text(part.detail).font(.caption).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
                }
                .opacity(on ? 1 : 0.5)
                Spacer(minLength: 8)
                Image(systemName: on ? "checkmark.circle.fill" : "circle")
                    .font(.system(size: 20))
                    .foregroundStyle(on ? MuseTheme.accent : Color.secondary)
                    .opacity(locked ? 0.5 : 1)
            }
            .padding(.horizontal, 12).padding(.vertical, 10)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .disabled(starting)
        .accessibilityLabel("\(part.title), \(part.detail)")
        .accessibilityValue(on ? "Included" : "Left out")
        .accessibilityHint(locked ? "At least one part stays" : on ? "Leaves it out" : "Includes it")
    }

    private var actions: some View {
        HStack(spacing: 10) {
            Menu {
                IdeaMenu(start: go, moreLikeThis: moreLikeThis, notInterested: notInterested)
            } label: {
                Image(systemName: "ellipsis").font(.system(size: 15, weight: .semibold))
                    .frame(width: 40, height: 40)
                    .background(Circle().fill(MuseTheme.wash))
                    .contentShape(Circle())
            }
            .menuIndicator(.hidden)
            #if os(macOS)
            .menuStyle(.borderlessButton)
            #endif
            .fixedSize()
            .foregroundStyle(MuseTheme.accent)
            .accessibilityLabel("Idea actions")
            Button(action: go) {
                HStack(spacing: 8) {
                    if starting { ProgressView().controlSize(.small).tint(MuseTheme.accentInk) } else { Image(systemName: "wand.and.stars") }
                    Text("Let's do it")
                }
                .frame(maxWidth: .infinity)
            }
            .buttonStyle(MusePrimaryButtonStyle())
            .keyboardShortcut(.defaultAction)
            .disabled(starting)
        }
        .padding(.horizontal, 24).padding(.vertical, 14)
        .background(MuseTheme.canvas)
        .overlay(alignment: .top) { Rectangle().fill(MuseTheme.line).frame(height: 1) }
    }

    private func go() {
        guard !starting else { return }
        starting = true
        error = nil
        Task {
            do { try await start(skipped) } catch { self.error = error.localizedDescription }
            starting = false
        }
    }
}

/// After Not interested: what didn't work (the next ideas pass reads it). A reason, a few words, or both.
struct IdeaFeedbackSheet: View {
    let send: (Idea.Feedback?, String?) async throws -> Void
    @State private var reason: Idea.Feedback?
    @State private var text = ""
    @State private var sending = false
    @State private var error: String?
    @Environment(\.dismiss) private var dismiss

    private var words: String? {
        let t = String(text.trimmingCharacters(in: .whitespacesAndNewlines).prefix(500))
        return t.isEmpty ? nil : t
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 16) {
            HStack(alignment: .top) {
                Text("What didn't work about this idea?").font(MuseTheme.headline).fixedSize(horizontal: false, vertical: true)
                Spacer(minLength: 8)
                Button { dismiss() } label: { Image(systemName: "xmark").font(.system(size: 13, weight: .semibold)) }
                    .buttonStyle(.plain).foregroundStyle(.secondary)
                    .keyboardShortcut(.cancelAction)
                    .accessibilityLabel("Close")
            }
            VStack(spacing: 0) {
                ForEach(Array(Idea.Feedback.dismissReasons.enumerated()), id: \.element) { i, r in
                    if i > 0 { Divider() }
                    Button { reason = reason == r ? nil : r } label: {
                        HStack {
                            Text(r.label).font(.callout)
                            Spacer()
                            Image(systemName: reason == r ? "checkmark.circle.fill" : "circle")
                                .foregroundStyle(reason == r ? MuseTheme.accent : Color.secondary)
                        }
                        .padding(.horizontal, 12).padding(.vertical, 10)
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .accessibilityAddTraits(reason == r ? .isSelected : [])
                }
            }
            .background(MuseTheme.surface, in: RoundedRectangle(cornerRadius: MuseTheme.radiusSmall, style: .continuous))
            .overlay(RoundedRectangle(cornerRadius: MuseTheme.radiusSmall, style: .continuous).strokeBorder(MuseTheme.line))
            TextField("Anything else? (optional)", text: $text, axis: .vertical)
                .lineLimit(1...4)
                .textFieldStyle(.roundedBorder)
            if let error { Text(error).font(.callout).foregroundStyle(MuseTheme.danger) }
            Button {
                sending = true
                error = nil
                Task {
                    do { try await send(reason, words) } catch { self.error = error.localizedDescription }
                    sending = false
                }
            } label: {
                Text("Send").frame(maxWidth: .infinity)
            }
            .buttonStyle(MusePrimaryButtonStyle())
            .keyboardShortcut(.defaultAction)
            .disabled(sending || (reason == nil && words == nil))
            #if os(iOS)
            Spacer(minLength: 0)
            #endif
        }
        .padding(24)
        .background(MuseTheme.canvas)
    }
}

/// An Ideas page left open while Ideas is turned off (from another device): it says so, with a way to Settings.
struct IdeasOffView: View {
    let openSettings: () -> Void

    var body: some View {
        VStack(spacing: 16) {
            MuseEmptyState(title: "Ideas is off", symbol: "lightbulb", detail: IdeasGate.offMessage)
            Button(AlphaFeatures.openSettingsButton, action: openSettings).buttonStyle(.borderedProminent)
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(MuseTheme.canvas)
    }
}

/// The idea a "Let's do it" message started, small above its bubble, like a reply's quote.
struct IdeaQuote: View {
    let idea: Idea

    var body: some View {
        HStack(spacing: 6) {
            Text(idea.emoji).font(.caption)
            Text(idea.title).font(.caption.weight(.medium)).lineLimit(1)
        }
        .foregroundStyle(.secondary)
        .padding(.horizontal, 10).padding(.vertical, 5)
        .background(MuseTheme.surface, in: Capsule())
        .overlay(Capsule().strokeBorder(MuseTheme.line))
        .accessibilityElement(children: .combine)
        .accessibilityLabel("Idea: \(idea.title)")
    }
}
