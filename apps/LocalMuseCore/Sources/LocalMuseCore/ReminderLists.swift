import Foundation

/// The closing line of the Reminders list tool: every list is named, empty ones too, so a list with nothing in it
/// never looks missing.
public enum ReminderLists {
    /// "Lists: Groceries (0), Home (2)": each list name once, with how many of the shown reminders are in it.
    public static func line(_ names: [String], counts: [String]) -> String {
        let n = Dictionary(counts.map { ($0, 1) }, uniquingKeysWith: +)
        let all = Set(names).sorted { $0.localizedCaseInsensitiveCompare($1) == .orderedAscending }
        return "Lists: " + (all.isEmpty ? "none" : all.map { "\($0) (\(n[$0] ?? 0))" }.joined(separator: ", "))
    }
}
