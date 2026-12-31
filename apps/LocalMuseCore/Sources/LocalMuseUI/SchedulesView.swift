// Schedules (design §12): next run, pause, delete and "run now". Edits go through the agent.
import LocalMuseCore
import SwiftUI

struct SchedulesView: View {
    let session: Session
    let openChat: (String) -> Void
    /// In a narrow place (the Mac's assistant panel): smaller margins.
    var compact = false
    @State private var confirmDelete: Schedule?
    @State private var error: String?

    private var sorted: [Schedule] {
        session.schedules.sorted { a, b in
            if a.paused != b.paused { return !a.paused }
            return (a.nextRunAt ?? .max) < (b.nextRunAt ?? .max)
        }
    }

    var body: some View {
        Group {
            if session.schedules.isEmpty {
                MuseEmptyState(title: "Nothing scheduled", symbol: "clock.arrow.circlepath",
                               detail: "Ask in a chat, like “remind me Friday at 9 to call the bank” or “every Monday at 8, summarize my week”.")
            } else {
                ScrollView {
                    VStack(alignment: .leading, spacing: 12) {
                        ForEach(sorted) { s in
                            ScheduleRow(schedule: s, lastRun: session.lastRun(of: s.id), runs: {
                                ScheduleRunsView(session: session, scheduleId: s.id, title: s.title, openChat: openChat)
                            }, menu: { menu(s) }, togglePause: {
                                act { try await session.setSchedulePaused(s.id, paused: !s.paused) }
                            }, opened: { act { try await session.markScheduleSeen(s.id) } })
                            .contextMenu { menu(s) }
                        }
                        Label("To change a schedule, ask in its chat.", systemImage: "bubble.left")
                            .font(.caption).foregroundStyle(.secondary).padding(.top, 4)
                        if let error { Text(error).font(.caption).foregroundStyle(MuseTheme.danger) }
                    }
                    .padding(compact ? 16 : 24)
                    .padding(.top, compact ? -12 : 0)
                    .frame(maxWidth: MuseTheme.column)
                    .frame(maxWidth: .infinity)
                    .animation(.snappy, value: sorted.map(\.id))
                }
            }
        }
        .background(MuseTheme.canvas)
        .navigationTitle("Schedules")
        .confirmationDialog("Delete \"\(confirmDelete?.title ?? "")\"?", isPresented: .init(get: { confirmDelete != nil }, set: { if !$0 { confirmDelete = nil } }), titleVisibility: .visible) {
            Button("Delete", role: .destructive) {
                if let s = confirmDelete { act { try await session.deleteSchedule(s.id) } }
            }
        }
    }

    @ViewBuilder private func menu(_ s: Schedule) -> some View {
        if s.kind == .task {
            Button("Run now", systemImage: "play.circle") { act { try await session.runScheduleNow(s.id) } }
        }
        Button(s.paused ? "Resume" : "Pause", systemImage: s.paused ? "play" : "pause") {
            act { try await session.setSchedulePaused(s.id, paused: !s.paused) }
        }
        Button("Open chat", systemImage: "bubble.left") { openChat(s.chatId) }
        Divider()
        Button("Delete…", systemImage: "trash", role: .destructive) { confirmDelete = s }
    }

    private func act(_ work: @escaping () async throws -> Void) {
        error = nil
        Task { do { try await work() } catch { self.error = error.localizedDescription } }
    }

    /// When the next run is, short enough for one line: "Today 8:00 AM", "Tomorrow 8:00 AM", "Thu 8:00 AM" within the
    /// week, otherwise "Dec 4, 8:00 AM" (Muse's).
    static func next(_ date: Date, now: Date = .now, calendar: Calendar = .current) -> String {
        let time = date.formatted(date: .omitted, time: .shortened)
        if calendar.isDate(date, inSameDayAs: now) { return "Today \(time)" }
        if calendar.isDateInTomorrow(date) { return "Tomorrow \(time)" }
        let days = calendar.dateComponents([.day], from: calendar.startOfDay(for: now), to: calendar.startOfDay(for: date)).day ?? 0
        if days > 1 && days < 7 { return "\(date.formatted(.dateTime.weekday(.abbreviated))) \(time)" }
        return "\(date.formatted(.dateTime.month(.abbreviated).day())), \(time)"
    }

    /// A recurring schedule's skip dates for its row: "Skips Dec 24, Dec 28 – Jan 1"; nil when it has none.
    static func skips(_ dates: [String], locale: Locale = .current) -> String? {
        guard !dates.isEmpty else { return nil }
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = TimeZone(identifier: "UTC")!
        let style = Date.FormatStyle(date: .omitted, time: .omitted, locale: locale, calendar: calendar, timeZone: calendar.timeZone)
            .month(.abbreviated).day()
        let day = { (s: String) -> String in
            let p = s.split(separator: "-").compactMap { Int($0) }
            guard p.count == 3, let d = calendar.date(from: DateComponents(year: p[0], month: p[1], day: p[2])) else { return s }
            return d.formatted(style)
        }
        let parts = dates.map { s in s.split(separator: "/").map { day(String($0)) }.joined(separator: " – ") }
        return "Skips " + parts.joined(separator: ", ")
    }

    /// When a run was: its time today ("9:00"), otherwise its day too ("Mon 9:00"), never a bare old time.
    static func when(_ date: Date, now: Date = .now, calendar: Calendar = .current) -> String {
        let time = date.formatted(date: .omitted, time: .shortened)
        if calendar.isDate(date, inSameDayAs: now) { return time }
        let days = calendar.dateComponents([.day], from: calendar.startOfDay(for: date), to: calendar.startOfDay(for: now)).day ?? 0
        let day = days == 1 ? "Yesterday" : days < 7 ? date.formatted(.dateTime.weekday(.abbreviated)) : date.formatted(.dateTime.month(.abbreviated).day())
        return "\(day) \(time)"
    }
}

struct ScheduleRow<MenuContent: View, RunsView: View>: View {
    let schedule: Schedule
    /// Its newest run while Workers lists it.
    let lastRun: Worker?
    /// A task's past runs, opened from its row once it ran.
    @ViewBuilder let runs: () -> RunsView
    @ViewBuilder let menu: () -> MenuContent
    let togglePause: () -> Void
    /// A task the agent made or changed (#21) was opened: tapped anywhere on its row.
    var opened: () -> Void = {}

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack(alignment: .top, spacing: 12) {
                Image(systemName: schedule.kind == .reminder ? "bell.fill" : "sparkles")
                    .font(.system(size: 15, weight: .semibold))
                    .foregroundStyle(schedule.kind == .reminder ? MuseTheme.apricot : MuseTheme.accent)
                    .frame(width: 36, height: 36)
                    .background((schedule.kind == .reminder ? MuseTheme.apricot : MuseTheme.accent).opacity(0.14),
                                in: RoundedRectangle(cornerRadius: 10, style: .continuous))
                if let line = lastRunText {
                    PanelLink(destination: runs) { summary(line) }
                        .buttonStyle(.plain)
                        .accessibilityHint("Opens its past runs")
                        .accessibilityIdentifier("schedule.runs")
                } else {
                    summary(nil)
                }
                Spacer(minLength: 0)
                Button(action: togglePause) {
                    Image(systemName: schedule.paused ? "play.fill" : "pause.fill").font(.caption)
                        .frame(width: 28, height: 28).background(MuseTheme.wash, in: Circle())
                        .foregroundStyle(MuseTheme.accent)
                }
                .buttonStyle(.plain)
                .help(schedule.paused ? "Resume" : "Pause")
                .accessibilityLabel(schedule.paused ? "Resume" : "Pause")
                Menu { menu() } label: { Image(systemName: "ellipsis").frame(width: 28, height: 28).contentShape(Rectangle()) }
                    .menuIndicator(.hidden).fixedSize().buttonStyle(.plain).foregroundStyle(.secondary)
                    .accessibilityLabel("Schedule actions")
            }
            if let prompt = schedule.prompt, !prompt.isEmpty {
                // A task the agent made or changed opens with its instructions showing (#21).
                MuseDetails(title: "What I'll do", text: prompt, initiallyOpen: schedule.agentChange != nil).padding(.leading, 48)
            }
        }
        .museCard()
        .overlay {
            if schedule.agentChange != nil {
                RoundedRectangle(cornerRadius: MuseTheme.radius, style: .continuous).strokeBorder(MuseTheme.accent, lineWidth: 2)
            }
        }
        .simultaneousGesture(TapGesture().onEnded { if schedule.agentChange != nil { opened() } })
        .opacity(schedule.paused ? 0.7 : 1)
    }

    /// Its name, next run and last result, or how often it failed in a row.
    private func summary(_ line: String?) -> some View {
        VStack(alignment: .leading, spacing: 4) {
            if let change = schedule.agentChange {
                MuseStatusPill(title: change == .created ? "New" : "Changed", symbol: "sparkle")
            }
            Text(schedule.title).font(MuseTheme.headline).lineLimit(2).multilineTextAlignment(.leading)
            // The date stays on one line; with no room beside it, "Repeats" goes under it.
            ViewThatFits(in: .horizontal) {
                HStack(spacing: 6) { status; repeats }
                VStack(alignment: .leading, spacing: 4) { status; repeats }
            }
            if case .cron(_, let skip) = schedule.when, let skips = SchedulesView.skips(skip) {
                Text(skips).font(.caption).foregroundStyle(.secondary).lineLimit(2)
            }
            // The last run's result, quiet ones too: "9:00, no change"; "Running now" while it runs.
            if let line {
                Label(line, systemImage: "chevron.right").labelStyle(TrailingIconLabelStyle())
                    .font(.caption).foregroundStyle(failing ? MuseTheme.danger : .secondary).lineLimit(1)
            }
        }
        .contentShape(Rectangle())
    }

    private var failing: Bool { lastRun?.state != .running && schedule.failures != nil }

    @ViewBuilder private var status: some View {
        Group {
            if schedule.paused {
                MuseStatusPill(title: "Paused", symbol: "pause.fill", tint: .secondary)
            } else if let next = schedule.nextRunAt {
                MuseStatusPill(title: SchedulesView.next(next.date), symbol: "calendar")
            } else if schedule.kind == .task {
                MuseStatusPill(title: lastRun?.state == .running ? "Running" : "Queued", symbol: "clock")
            } else {
                MuseStatusPill(title: "Done", symbol: "checkmark", tint: MuseTheme.sage)
            }
        }
        .lineLimit(1)
        .fixedSize()
    }

    private var repeats: some View {
        Text(repeatText).font(.caption).foregroundStyle(.secondary).lineLimit(1).fixedSize()
    }

    private var lastRunText: String? {
        guard schedule.kind == .task else { return nil }
        if lastRun?.state == .running { return "Running now" }
        if let n = schedule.failures { return "Failed \(n) times in a row" }
        // No result yet (a run is starting, or broke off): its history opens all the same.
        guard let at = schedule.lastRunAt else { return nil }
        return [SchedulesView.when(at.date), schedule.lastResult].compactMap { $0 }.joined(separator: ", ")
    }

    /// "Once" or "Repeats" plus the schedule's own time zone when it differs from this device's.
    private var repeatText: String {
        let base: String
        switch schedule.when {
        case .at: base = "Once"
        case .cron: base = "Repeats"
        }
        return schedule.timeZone == TimeZone.current.identifier ? base : "\(base) · \(schedule.timeZone)"
    }
}

/// Title first, then the icon ("Continue in chat →").
struct TrailingIconLabelStyle: LabelStyle {
    func makeBody(configuration: Configuration) -> some View {
        HStack(spacing: 6) { configuration.title; configuration.icon }
    }
}
