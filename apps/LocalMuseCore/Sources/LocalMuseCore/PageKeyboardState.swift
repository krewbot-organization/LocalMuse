// iPhone, a live browser taken over (design §14, owner 2026-12-05): whether the page keyboard is up. Each tap's
// reply says whether what it landed on takes typing; the keyboard follows the newest tap that answered. Replies
// can come back out of order (BrowserInputQueue doesn't wait for one before sending the next), so an older tap's
// answer never overrides a newer one's. Once the user lowers the keyboard (Done, or swiped away), it stays down
// until a tap made after that lands on a field.
import Foundation

public struct PageKeyboardState: Equatable, Sendable {
    public private(set) var up = false
    /// Taps sent so far, and the newest tap (or the user's lowering, counted as of the taps sent then) that set `up`.
    private var taps = 0
    private var settled = 0

    public init() {}

    /// A tap goes out: its number, for its reply.
    public mutating func tapped() -> Int {
        taps += 1
        return taps
    }

    /// The reply to tap `tap`: up on a field, down elsewhere, unless a newer tap or the user's lowering decided since.
    public mutating func replied(tap: Int, typing: Bool) {
        guard tap > settled else { return }
        settled = tap
        up = typing
    }

    /// The user lowered the keyboard (Done, swiped away, handed the browser back): taps already sent can't raise it.
    public mutating func lowered() {
        up = false
        settled = taps
    }
}
