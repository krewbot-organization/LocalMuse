// A pairing QR on screen (UX 11): how long it has left, when a new one replaces it by itself, and which device
// paired with it. The views (LocalMuseUI.PairingFlow) and `krewbot pair` at a terminal follow the same rules.
import Foundation

public enum PairingCodeTimer {
    /// How many times an expired code is replaced by itself before the screen asks ("Show a new code"): about
    /// 20 minutes of codes in all, so a QR left open doesn't keep minting codes (each one is announced).
    public static let autoRefreshes = 3

    /// "4:59", "0:07": the time left, rounded up to the second; "0:00" once it's gone.
    public static func countdown(until expiry: Date, now: Date = Date()) -> String {
        let left = max(0, Int(expiry.timeIntervalSince(now).rounded(.up)))
        return String(format: "%d:%02d", left / 60, left % 60)
    }

    public static func expired(_ expiry: Date, now: Date = Date()) -> Bool { now >= expiry }

    /// Whether an expired code is replaced without asking: within the refresh budget, and only when making one
    /// needs no passcode (otherwise the keypad would pop up by itself; the person taps "Show a new code").
    public static func refreshesByItself(after refreshes: Int, passcodeSet: Bool) -> Bool {
        refreshes < autoRefreshes && !passcodeSet
    }

    /// The device that paired while the code was up: one that wasn't in the list when it was made (not the host).
    public static func newlyPaired(_ devices: [Device], knownBefore: Set<String>) -> Device? {
        devices.first { !knownBefore.contains($0.id) && !$0.isHost }
    }
}
