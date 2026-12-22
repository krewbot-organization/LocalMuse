import Foundation

/// An Apple Calendar event's id as the Mac tools give it: its calendar item's id and, for one occurrence of a
/// repeating event, the time that occurrence was set for ("<item>@<seconds since 1970>").
public struct MacEventID: Equatable, Sendable {
    public let item: String
    public let occurrence: Date?

    public init(item: String, occurrence: Date? = nil) {
        self.item = item
        self.occurrence = occurrence
    }

    public init(_ text: String) {
        if let at = text.lastIndex(of: "@"), let seconds = Int(text[text.index(after: at)...]) {
            self.init(item: String(text[..<at]), occurrence: Date(timeIntervalSince1970: TimeInterval(seconds)))
        } else {
            self.init(item: text)
        }
    }

    public var text: String {
        occurrence.map { "\(item)@\(Int($0.timeIntervalSince1970.rounded()))" } ?? item
    }
}

/// An event's times after a change that gives a new start, a new end, or both.
public enum MacEventTimes {
    /// A new start alone moves the event and keeps its length. Nil when it would end before it starts.
    public static func changed(start: Date, end: Date, newStart: Date?, newEnd: Date?) -> (start: Date, end: Date)? {
        let from = newStart ?? start
        let to = newEnd ?? from.addingTimeInterval(end.timeIntervalSince(start))
        return to >= from ? (from, to) : nil
    }
}
