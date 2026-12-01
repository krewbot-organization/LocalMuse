// Workers (workers D12, D16, D34, D45): the background agents chats started. No screen of their own: a running one
// is a row in its chat (status, duration, Stop); a schedule's runs open their read-only transcript from Schedules.
import LocalMuseCore
import SwiftUI

struct WorkerRow: View {
    let session: Session
    let worker: Worker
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
        let end = worker.endedAt ?? Int64(Date().timeIntervalSince1970 * 1000)
        return [name, Self.ran(max(0, end - worker.startedAt)), worker.result ?? ""].filter { !$0.isEmpty }.joined(separator: " · ")
    }

    /// How long it ran: seconds under a minute (not "0 min"), then hours and minutes.
    static func ran(_ ms: Int64) -> String {
        let units: Set<Duration.UnitsFormatStyle.Unit> = ms < 60_000 ? [.seconds] : [.hours, .minutes]
        return Duration.milliseconds(ms).formatted(.units(allowed: units, width: .abbreviated))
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
