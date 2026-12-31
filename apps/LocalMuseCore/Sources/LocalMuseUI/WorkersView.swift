import LocalMuseCore
import SwiftUI

struct WorkerRow: View {
    let session: Session
    let worker: Worker
    /// A scheduled task's runs this row stands for.
    var runs = 1
    /// Its own words in place of the task's title and its chat's name (a schedule's run: its start time).
    var title: String?
    /// A line under it (a run that came late).
    var note: String?
    /// It ended with an approval still waiting.
    var needsYou = false
    let stop: () -> Void

    var body: some View {
        // A running worker's time goes on without any event to redraw it.
        TimelineView(.periodic(from: .now, by: 30)) { _ in row }
    }

    private var row: some View {
        HStack(alignment: .center, spacing: 12) {
            Image(systemName: "person.2.wave.2")
                .font(.system(size: 15, weight: .semibold))
                .foregroundStyle(MuseTheme.accent)
                .frame(width: 36, height: 36)
                .background(MuseTheme.accent.opacity(0.14), in: RoundedRectangle(cornerRadius: 10, style: .continuous))
            VStack(alignment: .leading, spacing: 4) {
                Text(title ?? worker.title).font(MuseTheme.headline).lineLimit(2)
                HStack(spacing: 6) {
                    if needsYou {
                        MuseStatusPill(title: "Needs you", symbol: "hand.raised.fill", tint: MuseTheme.coral)
                    } else {
                        WorkerStatus(session: session, worker: worker)
                    }
                    Text(detail).font(.caption).foregroundStyle(.secondary).lineLimit(1)
                }
                if let note { Text(note).font(.caption).foregroundStyle(.secondary) }
            }
            Spacer(minLength: 0)
            if worker.unended {
                Button("Stop", action: stop).buttonStyle(MuseQuietButtonStyle()).font(.caption)
                    .accessibilityHint("Stops “\(worker.title)”")
                    .accessibilityIdentifier("worker.stop")
            }
        }
        .museCard()
        .contentShape(Rectangle())
    }

    /// Its chat and how long it ran (or has run so far), a scheduled run's result; a schedule's row, how many runs.
    private var detail: String {
        let chat = session.chats.first { $0.id == worker.chatId }
        let name = title != nil ? "" : chat?.kind == .main ? (session.info?.assistantName ?? "Main") : (chat?.title ?? "")
        if runs > 1 { return [name, "\(runs) runs"].filter { !$0.isEmpty }.joined(separator: " · ") }
        let end = worker.endedAt ?? Int64(Date().timeIntervalSince1970 * 1000)
        return [name, Self.ran(max(0, end - worker.startedAt)), result].filter { !$0.isEmpty }.joined(separator: " · ")
    }

    /// Its result, less what its status says already ("failed: couldn't sign in" next to Failed).
    private var result: String {
        let r = worker.result ?? ""
        if r == worker.state.rawValue { return "" }
        return worker.state == .failed && r.hasPrefix("failed: ") ? String(r.dropFirst("failed: ".count)) : r
    }

    /// How long it ran: seconds under a minute (not "0 min"), then hours and minutes.
    static func ran(_ ms: Int64) -> String {
        let units: Set<Duration.UnitsFormatStyle.Unit> = ms < 60_000 ? [.seconds] : [.hours, .minutes]
        return Duration.milliseconds(ms).formatted(.units(allowed: units, width: .abbreviated))
    }
}

/// A scheduled task's history: each run's start time, status, duration and result, newest first, older ones as asked. A
/// run opens its transcript.
struct ScheduleRunsView: View {
    let session: Session
    let scheduleId: String
    let title: String
    let openChat: (String) -> Void
    @Environment(\.openInPanel) private var openInPanel
    /// The pages loaded; a run Workers lists too shows as it is there (it follows its events).
    @State private var loaded: [Worker] = []
    @State private var hasMore = false
    @State private var loading = true
    @State private var error: String?

    var body: some View {
        let runs = Self.merged(loaded, live: session.runs(of: scheduleId))
        ScrollView {
            LazyVStack(alignment: .leading, spacing: 12) {
                // The panel has no title bar to name the task.
                if openInPanel != nil { Text(title).font(MuseTheme.headline).accessibilityAddTraits(.isHeader) }
                if runs.isEmpty {
                    if loading { ProgressView().frame(maxWidth: .infinity) }
                    else if error == nil { ContentUnavailableView("No runs yet", systemImage: "clock.arrow.circlepath") }
                }
                ForEach(runs) { w in
                    PanelLink { WorkerTranscriptView(session: session, workerId: w.id, openChat: openChat, run: w) } label: {
                        WorkerRow(session: session, worker: w, title: Self.started(w.startedAt.date), note: Self.late(w),
                                  needsYou: session.pendingApprovals.contains { $0.chatId == w.id }) { stop(w) }
                    }
                    .buttonStyle(.plain)
                    .accessibilityIdentifier("schedule.run")
                    .accessibilityActions { if w.unended { Button("Stop") { stop(w) } } }
                }
                if hasMore, let last = loaded.last {
                    Button(loading ? "Loading…" : "Show older") { Task { await load(before: last.id) } }
                        .buttonStyle(MuseQuietButtonStyle()).disabled(loading || !session.isConnected)
                        .frame(maxWidth: .infinity)
                }
                if let error { Text(error).font(.caption).foregroundStyle(MuseTheme.danger) }
            }
            .padding(.horizontal, openInPanel != nil ? 16 : 24).padding(.vertical, openInPanel != nil ? 8 : 24)
            .frame(maxWidth: MuseTheme.column)
            .frame(maxWidth: .infinity)
            .animation(.snappy, value: runs.map(\.id))
        }
        .background(MuseTheme.canvas)
        .navigationTitle(title)
        .task(id: session.isConnected) { if session.isConnected { await load() } }
    }

    private func load(before: String? = nil) async {
        loading = true
        defer { loading = false }
        do {
            // nil: an older server, whose last day's runs are all there is.
            guard let page = try await session.scheduleRuns(scheduleId, before: before) else { return }
            // Loaded again (back on screen, reconnected), the older pages stay.
            let older = before == nil ? Self.older(loaded, than: page) : []
            loaded = (before == nil ? page.runs : loaded + page.runs) + older
            if older.isEmpty { hasMore = page.hasMore }
            error = nil
        } catch is CancellationError {
        } catch { self.error = error.localizedDescription }
    }

    /// The runs loaded before that go on where a fresh first page ends; none when there's a gap between them.
    static func older(_ loaded: [Worker], than page: RunsResult) -> [Worker] {
        guard page.hasMore, let last = page.runs.last, let i = loaded.firstIndex(where: { $0.id == last.id }) else { return [] }
        return Array(loaded[(i + 1)...])
    }

    static func merged(_ loaded: [Worker], live: [Worker]) -> [Worker] {
        let ids = Set(live.map(\.id))
        return (live + loaded.filter { !ids.contains($0.id) }).sorted { $0.startedAt > $1.startedAt }
    }

    /// "Due Mon 8:00 AM, ran late · missed 2 more", for a run that came late.
    static func late(_ w: Worker) -> String? {
        guard let due = w.dueAt else { return nil }
        return "Due \(SchedulesView.when(due.date)), ran late" + (w.missed.map { " · missed \($0) more" } ?? "")
    }

    /// "Today 8:00 AM", "Yesterday 8:00 AM", "Dec 3 8:00 AM".
    static func started(_ date: Date, now: Date = .now) -> String {
        (Calendar.current.isDate(date, inSameDayAs: now) ? "Today " : "") + SchedulesView.when(date, now: now)
    }

    private func stop(_ w: Worker) {
        error = nil
        Task { do { try await session.stopWorker(w.id) } catch { self.error = error.localizedDescription } }
    }
}

/// Running, paused while the Mac sleeps (worded from what the app knows, never a stored state), or its end.
struct WorkerStatus: View {
    let session: Session
    let worker: Worker

    var body: some View {
        switch worker.state {
        case .running where session.macAsleep:
            MuseStatusPill(title: "Paused while your Mac sleeps", symbol: "moon.zzz.fill", tint: .secondary)
        case .running where worker.waitingFor == "browser":
            MuseStatusPill(title: "Waiting for a browser", symbol: "hourglass", tint: .secondary)
        case .running: MuseStatusPill(title: "Running", symbol: "ellipsis")
        case .waiting: MuseStatusPill(title: "Waiting its turn", symbol: "hourglass", tint: .secondary)
        case .done: MuseStatusPill(title: "Done", symbol: "checkmark", tint: MuseTheme.sage)
        case .stopped: MuseStatusPill(title: "Stopped", symbol: "stop.fill", tint: .secondary)
        case .failed: MuseStatusPill(title: "Failed", symbol: "exclamationmark.triangle.fill", tint: MuseTheme.danger)
        case .unknown: EmptyView()
        }
    }
}

/// A worker's transcript: its chat, live and read-only, with its status and Stop on top. Rerun after being cut off
///, it follows the rerun; gone for good, it goes back to the list.
struct WorkerTranscriptView: View {
    let session: Session
    let workerId: String
    let openChat: (String) -> Void
    /// A run opened from its task's history, which Workers may not list any more.
    var run: Worker?
    @State private var error: String?
    /// The worker shown: the one opened, or the rerun it was followed to.
    @State private var shownId: String?
    /// The last one shown, kept on screen while its rerun starts.
    @State private var last: Worker?
    @Environment(\.dismiss) private var dismiss

    private var id: String { shownId ?? workerId }
    /// Over when it was opened: it stays, listed or not.
    private var past: Bool { run?.unended == false }

    var body: some View {
        if let w = session.workers.first(where: { $0.id == id }) ?? last ?? run {
            ChatView(session: session, chat: w.transcriptChat, readOnly: true)
                .safeAreaInset(edge: .top) {
                    VStack(alignment: .leading, spacing: 4) {
                        HStack(spacing: 8) {
                            WorkerStatus(session: session, worker: w)
                            Spacer(minLength: 0)
                            Button("Open chat") { openChat(w.chatId) }.buttonStyle(MuseQuietButtonStyle()).font(.caption)
                            if w.unended {
                                Button("Stop") {
                                    error = nil
                                    Task { do { try await session.stopWorker(w.id) } catch { self.error = error.localizedDescription } }
                                }
                                .buttonStyle(MuseQuietButtonStyle()).font(.caption)
                            }
                        }
                        if let error { Text(error).font(.caption).foregroundStyle(MuseTheme.danger) }
                    }
                    .padding(.horizontal, 16).padding(.vertical, 6)
                    .background(MuseTheme.canvas)
                }
                // Its messages come to this device only while it's open.
                .onAppear { session.watchWorker(id, open: true) }
                .onDisappear { session.watchWorker(id, open: false) }
                .onChange(of: id) { old, new in
                    session.watchWorker(old, open: false)
                    session.watchWorker(new, open: true)
                }
                .onChange(of: session.workers, initial: true) { follow() }
                // Its rerun is started by the chat's agent, a moment later: none within a minute, it's gone.
                .task(id: session.workers.contains { $0.id == id }) {
                    guard !past, !session.workers.contains(where: { $0.id == id }) else { return }
                    try? await Task.sleep(for: .seconds(60))
                    if !Task.isCancelled { dismiss() }
                }
        } else {
            ContentUnavailableView("Run not found", systemImage: "person.2.slash")
        }
    }

    private func follow() {
        if let w = session.workers.first(where: { $0.id == id }) { last = w; return }
        if past { return }
        if let last, let rerun = session.rerun(of: last) { shownId = rerun.id }
    }
}

// MARK: - Opening a detail where the list is

private struct OpenInPanelKey: EnvironmentKey { static let defaultValue: ((AnyView) -> Void)? = nil }

extension EnvironmentValues {
    /// Set by the Mac's assistant panel (it isn't a navigation stack): a row's detail opens inside the panel, with Back.
    var openInPanel: ((AnyView) -> Void)? {
        get { self[OpenInPanelKey.self] }
        set { self[OpenInPanelKey.self] = newValue }
    }
}

/// A NavigationLink, or inside the Mac's assistant panel a button that opens `destination` in the panel.
struct PanelLink<Destination: View, Label: View>: View {
    @Environment(\.openInPanel) private var openInPanel
    @ViewBuilder let destination: () -> Destination
    @ViewBuilder let label: () -> Label

    var body: some View {
        if let openInPanel {
            Button { openInPanel(AnyView(destination())) } label: { label() }
        } else {
            NavigationLink(destination: destination, label: label)
        }
    }
}
