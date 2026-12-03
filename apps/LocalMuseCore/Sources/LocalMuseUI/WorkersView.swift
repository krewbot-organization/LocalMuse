// Workers (workers D8, D12, D16, D34, D42, D45, D46): the background agents chats started. The Workers screen opens
// from beside Devices and Settings (the Mac's sidebar footer, the iPhone's gear): running ones first, then the last
// day's finished ones: title, chat, status, duration, Stop. A row opens the worker's live transcript, read-only (the
// user talks to the chat's agent, not to the worker). A scheduled task's runs are one row (D42), which opens the list
// of its runs. A running worker also shows in the chat that started it (D45).
import LocalMuseCore
import SwiftUI

struct WorkersView: View {
    let session: Session
    let openChat: (String) -> Void
    /// In a narrow place (the Mac's assistant panel): smaller margins.
    var compact = false
    @State private var error: String?

    static let emptyTitle = "No workers yet"
    /// Names the assistant (name D19); "Your assistant" only before its info arrives.
    static func emptyDetail(_ name: String?) -> String { "\(name ?? "Your assistant") starts one when a job needs to run on its own." }

    var body: some View {
        Group {
            if session.workers.isEmpty {
                // In the Mac's assistant panel this list is "Background" (owner, 2026-12-02).
                MuseEmptyState(title: compact ? "Nothing in the background" : Self.emptyTitle, symbol: "person.2.wave.2",
                               detail: Self.emptyDetail(session.info?.assistantName))
            } else {
                ScrollView {
                    VStack(alignment: .leading, spacing: 12) {
                        ForEach(session.workerGroups) { g in
                            let w = g.first
                            PanelLink {
                                if let id = w.scheduleId, g.runs.count > 1 {
                                    ScheduleRunsView(session: session, scheduleId: id, title: w.title, openChat: openChat)
                                } else {
                                    WorkerTranscriptView(session: session, workerId: w.id, openChat: openChat)
                                }
                            } label: {
                                WorkerRow(session: session, worker: w, runs: g.runs.count) { stop(w) }
                            }
                            .buttonStyle(.plain)
                            // VoiceOver can't reach a button inside a link: Stop is also one of the row's actions.
                            .accessibilityActions { if w.unended { Button("Stop") { stop(w) } } }
                            .contextMenu {
                                if w.unended { Button("Stop", systemImage: "stop.circle") { stop(w) } }
                                Button("Open chat", systemImage: "bubble.left") { openChat(w.chatId) }
                            }
                        }
                        if let error { Text(error).font(.caption).foregroundStyle(MuseTheme.danger) }
                    }
                    .padding(compact ? 16 : 24)
                    .padding(.top, compact ? -12 : 0)
                    .frame(maxWidth: MuseTheme.column)
                    .frame(maxWidth: .infinity)
                    .animation(.snappy, value: session.workerGroups.map(\.id))
                }
            }
        }
        .background(MuseTheme.canvas)
        .navigationTitle("Workers")
    }

    private func stop(_ w: Worker) {
        error = nil
        Task { do { try await session.stopWorker(w.id) } catch { self.error = error.localizedDescription } }
    }
}

struct WorkerRow: View {
    let session: Session
    let worker: Worker
    /// A scheduled task's runs this row stands for (D42).
    var runs = 1
    /// Its own words in place of the task's title and its chat's name (a schedule's run: its start time).
    var title: String?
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
                    WorkerStatus(session: session, worker: worker)
                    Text(detail).font(.caption).foregroundStyle(.secondary).lineLimit(1)
                }
            }
            Spacer(minLength: 0)
            if worker.unended {
                Button("Stop", action: stop).buttonStyle(MuseQuietButtonStyle()).font(.caption)
                    .accessibilityHint("Stops the worker “\(worker.title)”")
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
        return [name, Self.ran(max(0, end - worker.startedAt)), worker.result ?? ""].filter { !$0.isEmpty }.joined(separator: " · ")
    }

    /// How long it ran: seconds under a minute (not "0 min"), then hours and minutes.
    static func ran(_ ms: Int64) -> String {
        let units: Set<Duration.UnitsFormatStyle.Unit> = ms < 60_000 ? [.seconds] : [.hours, .minutes]
        return Duration.milliseconds(ms).formatted(.units(allowed: units, width: .abbreviated))
    }
}

/// A scheduled task's runs (D42), as the Workers list has them: each its start time, status, duration and result; a
/// run opens its transcript. Back to Workers once none is left.
struct ScheduleRunsView: View {
    let session: Session
    let scheduleId: String
    let title: String
    let openChat: (String) -> Void
    @State private var error: String?

    var body: some View {
        let runs = session.runs(of: scheduleId)
        ScrollView {
            VStack(alignment: .leading, spacing: 12) {
                if runs.isEmpty { ContentUnavailableView("No runs", systemImage: "person.2.slash") }
                ForEach(runs) { w in
                    PanelLink { WorkerTranscriptView(session: session, workerId: w.id, openChat: openChat) } label: {
                        WorkerRow(session: session, worker: w, title: Self.started(w.startedAt)) { stop(w) }
                    }
                    .buttonStyle(.plain)
                    .accessibilityActions { if w.unended { Button("Stop") { stop(w) } } }
                }
                if let error { Text(error).font(.caption).foregroundStyle(MuseTheme.danger) }
            }
            .padding(24)
            .frame(maxWidth: MuseTheme.column)
            .frame(maxWidth: .infinity)
            .animation(.snappy, value: runs.map(\.id))
        }
        .background(MuseTheme.canvas)
        .navigationTitle(title)
    }

    /// "23:45" today, else with its day.
    static func started(_ ms: Int64) -> String {
        let d = Date(timeIntervalSince1970: TimeInterval(ms) / 1000)
        return Calendar.current.isDateInToday(d) ? d.formatted(date: .omitted, time: .shortened) : d.formatted(date: .abbreviated, time: .shortened)
    }

    private func stop(_ w: Worker) {
        error = nil
        Task { do { try await session.stopWorker(w.id) } catch { self.error = error.localizedDescription } }
    }
}

/// What heads a worker's card in a chat or Approvals; its title once its row has gone (D40).
func fromWorker(_ title: String?) -> String { title.map { "From the worker “\($0)”" } ?? "From a worker" }

/// Running, paused while the Mac sleeps (D34: worded from what the app knows, never a stored state), or its end.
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
        }
    }
}

/// A worker's transcript: its chat, live and read-only, with its status and Stop on top. Rerun after being cut off
/// (D9), it follows the rerun (D37); gone for good, it goes back to the list.
struct WorkerTranscriptView: View {
    let session: Session
    let workerId: String
    let openChat: (String) -> Void
    @State private var error: String?
    /// The worker shown: the one opened, or the rerun it was followed to.
    @State private var shownId: String?
    /// The last one shown, kept on screen while its rerun starts.
    @State private var last: Worker?
    @Environment(\.dismiss) private var dismiss

    private var id: String { shownId ?? workerId }

    var body: some View {
        if let w = session.workers.first(where: { $0.id == id }) ?? last {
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
                // Its messages come to this device only while it's open (D21).
                .onAppear { session.watchWorker(id, open: true) }
                .onDisappear { session.watchWorker(id, open: false) }
                .onChange(of: id) { old, new in
                    session.watchWorker(old, open: false)
                    session.watchWorker(new, open: true)
                }
                .onChange(of: session.workers, initial: true) { follow() }
                // Its rerun is started by the chat's agent, a moment later: none within a minute, it's gone.
                .task(id: session.workers.contains { $0.id == id }) {
                    guard !session.workers.contains(where: { $0.id == id }) else { return }
                    try? await Task.sleep(for: .seconds(60))
                    if !Task.isCancelled { dismiss() }
                }
        } else {
            ContentUnavailableView("Worker not found", systemImage: "person.2.slash")
        }
    }

    private func follow() {
        if let w = session.workers.first(where: { $0.id == id }) { last = w; return }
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
