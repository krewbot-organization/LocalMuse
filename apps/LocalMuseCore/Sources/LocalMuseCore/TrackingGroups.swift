import Foundation

/// The open To-do items as the page shows them: what matters now on top, the rest folded (Later, Old).
public struct TrackingGroups: Equatable, Sendable {
    public var now: [TrackingItem] = []
    public var later: [TrackingItem] = []
    public var old: [TrackingItem] = []

    /// As many of `now` as show before "3 more".
    public static let shown = 5

    /// Now: the account question, urgent, due today, overdue up to 7 days (newest first), then undated ones added in
    /// the last 2 days. Old: overdue for longer, or undated and unchanged for 14 days. Later: the rest, and snoozed.
    public init(_ items: [TrackingItem], at date: Date = Date(), calendar: Calendar = .current) {
        let ms = Int64(date.timeIntervalSince1970 * 1000), dayMs: Int64 = 86_400_000
        // The server's dates are Gregorian, whatever calendar the device shows.
        var calendar = calendar
        if calendar.identifier != .gregorian {
            let zone = calendar.timeZone
            calendar = Calendar(identifier: .gregorian)
            calendar.timeZone = zone
        }
        let today = calendar.startOfDay(for: date)
        var ranked: [(rank: Int, item: TrackingItem)] = []
        for item in items where item.state == .open {
            if (item.snoozedUntil ?? 0) > ms { later.append(item); continue }
            if item.isAccountQuestion { ranked.append((0, item)); continue }
            if item.urgent { ranked.append((1, item)); continue }
            if let due = item.dueDate.flatMap({ Self.day($0, calendar) }) {
                let days = calendar.dateComponents([.day], from: due, to: today).day ?? 0
                if days < 0 { later.append(item) } else if days == 0 { ranked.append((2, item)) } else if days <= 7 { ranked.append((3, item)) } else { old.append(item) }
            } else if ms - item.createdAt < 2 * dayMs {
                ranked.append((4, item))
            } else if ms - item.updatedAt > 14 * dayMs {
                old.append(item)
            } else {
                later.append(item)
            }
        }
        now = ranked.sorted { a, b in
            if a.rank != b.rank { return a.rank < b.rank }
            let (x, y) = (a.item.dueDate ?? "9999", b.item.dueDate ?? "9999")
            // The dates are YYYY-MM-DD, so they sort as text. Overdue: the newest first.
            if x != y { return a.rank == 3 ? x > y : x < y }
            return a.item.createdAt > b.item.createdAt
        }.map(\.item)
        // Snoozed ones by when they come back, among the dates; undated last.
        later.sort { a, b in
            let (x, y) = (Self.comes(a, ms, calendar), Self.comes(b, ms, calendar))
            return x != y ? x < y : a.createdAt < b.createdAt
        }
        old.sort { $0.updatedAt != $1.updatedAt ? $0.updatedAt > $1.updatedAt : $0.id < $1.id }
    }

    private static func comes(_ item: TrackingItem, _ now: Int64, _ calendar: Calendar) -> Date {
        if let until = item.snoozedUntil, until > now { return Date(timeIntervalSince1970: Double(until) / 1000) }
        return item.dueDate.flatMap { day($0, calendar) } ?? .distantFuture
    }

    private static func day(_ text: String, _ calendar: Calendar) -> Date? {
        let p = text.split(separator: "-").compactMap { Int($0) }
        guard p.count == 3 else { return nil }
        return calendar.date(from: DateComponents(year: p[0], month: p[1], day: p[2]))
    }
}
