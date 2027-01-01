// A row that opens with a tap and has its options on a long press (.contextMenu). A Button, a link and a tap gesture
// count any press as a tap until the system opens the menu, at about half a second: a finger lifted just before that
// opened the chat instead of its options. Here a press past `PressWatch.tapLimit` is never a tap: the options come,
// or nothing happens. A swipe that starts on such a row isn't a tap either.
import SwiftUI
#if os(iOS)
import UIKit
import UIKit.UIGestureRecognizerSubclass

/// Whether the finger on the screen has done more than tap: down for longer, or moved away. It sits on the window
/// beside everything else, takes no touch away and delays none. The touch's own times count, not a timer: a timer
/// runs late while the app is busy, and a long press then passed for a tap. VoiceOver and a keyboard touch nothing,
/// so they always count as a tap.
final class PressWatch: UIGestureRecognizer {
    /// Above a slow tap (about 0.2 s), below the system's menu (about 0.45 s).
    static let tapLimit: TimeInterval = 0.35
    /// A tapping finger drifts a few points; a swipe goes further.
    static let tapDrift: CGFloat = 20

    private static var finger: UITouch?
    private static var start: (time: TimeInterval, at: CGPoint) = (0, .zero)
    private static var moved = false
    private static var last = false
    private static var press = 0

    /// The row's own tap arrives with the same lift, before or after this recognizer hears of it; the system has
    /// updated the touch by then either way.
    static var held: Bool {
        guard let finger else { return last }
        return moved || finger.timestamp - start.time > tapLimit
    }

    static func watch(_ window: UIWindow) {
        guard window.gestureRecognizers?.contains(where: { $0 is PressWatch }) != true else { return }
        let r = PressWatch()
        r.cancelsTouchesInView = false
        r.delaysTouchesEnded = false
        window.addGestureRecognizer(r)
    }

    override func canPrevent(_ other: UIGestureRecognizer) -> Bool { false }
    override func canBePrevented(by other: UIGestureRecognizer) -> Bool { false }

    override func touchesBegan(_ touches: Set<UITouch>, with event: UIEvent) {
        // A second finger during a press isn't a new one.
        guard Self.finger == nil || Self.finger?.phase == .ended || Self.finger?.phase == .cancelled, let touch = touches.first else { return }
        Self.press += 1
        Self.finger = touch
        Self.start = (touch.timestamp, touch.location(in: nil))
        Self.moved = false
        Self.last = false
    }

    override func touchesMoved(_ touches: Set<UITouch>, with event: UIEvent) { follow(touches) }

    override func touchesEnded(_ touches: Set<UITouch>, with event: UIEvent) { finish(touches) }

    override func touchesCancelled(_ touches: Set<UITouch>, with event: UIEvent) { finish(touches) }

    private func follow(_ touches: Set<UITouch>) {
        guard let finger = Self.finger, touches.contains(finger) else { return }
        let at = finger.location(in: nil)
        if hypot(at.x - Self.start.at.x, at.y - Self.start.at.y) > Self.tapDrift { Self.moved = true }
    }

    private func finish(_ touches: Set<UITouch>) {
        guard let finger = Self.finger, touches.contains(finger) else { return }
        follow(touches)
        Self.last = Self.held
        Self.finger = nil
        state = .failed
        // Forgotten soon after, so that a later VoiceOver or keyboard opening isn't taken for this press.
        let ended = Self.press
        Task { @MainActor in
            try? await Task.sleep(for: .milliseconds(300))
            if Self.press == ended { Self.last = false }
        }
    }
}

/// Starts PressWatch on the window it's in.
private struct PressWatcher: UIViewRepresentable {
    final class Probe: UIView {
        @discardableResult static func activate(_ want: String, in root: NSObject, depth: Int = 0) -> Bool {
            guard depth < 60 else { return false }
            if root.isAccessibilityElement, root.accessibilityLabel?.contains(want) == true { return root.accessibilityActivate() }
            var kids: [NSObject] = (root.accessibilityElements ?? []).compactMap { $0 as? NSObject }
            if kids.isEmpty {
                let n = root.accessibilityElementCount()
                if n != NSNotFound, n > 0, n < 500 { kids = (0..<n).compactMap { root.accessibilityElement(at: $0) as? NSObject } }
            }
            if let v = root as? UIView { kids += v.subviews }
            return kids.contains { activate(want, in: $0, depth: depth + 1) }
        }
        override func didMoveToWindow() {
            super.didMoveToWindow()
            if let window {
                PressWatch.watch(window)
                if let want = ProcessInfo.processInfo.environment["KREWBOT_ACTIVATE"] {
                    Task { @MainActor [weak window] in
                        for _ in 0..<120 {
                            try? await Task.sleep(for: .seconds(1))
                            if let window, Self.activate(want, in: window) { return }
                        }
                    }
                }
            }
        }
    }
    func makeUIView(context: Context) -> Probe {
        let v = Probe()
        v.isUserInteractionEnabled = false
        v.isAccessibilityElement = false
        return v
    }
    func updateUIView(_ view: Probe, context: Context) {}
}

/// A button or link that opens with a tap and not with a longer press; it looks as it did.
private struct TapOnlyStyle: PrimitiveButtonStyle {
    let tile: Bool
    func makeBody(configuration: Configuration) -> some View {
        let button = Button(role: configuration.role) { onlyTap(configuration.trigger) } label: { configuration.label }
        if tile { button.buttonStyle(MuseTileButtonStyle()) } else { button.buttonStyle(.plain) }
    }
}
#endif

let oldPress = ProcessInfo.processInfo.environment["KREWBOT_PRESS"] == "now"

/// Runs `action` unless the finger did more than tap.
@MainActor func onlyTap(_ action: () -> Void) {
    #if os(iOS)
    if PressWatch.held, !oldPress { return }
    #endif
    action()
}

extension View {
    /// The style of a button or link in a row with a long-press menu, instead of `.plain` (or the Library's tile).
    @ViewBuilder func tapOnlyButton(tile: Bool = false) -> some View {
        #if os(iOS)
        if oldPress {
            if tile { buttonStyle(MuseTileButtonStyle()) } else { buttonStyle(.plain) }
        } else { buttonStyle(TapOnlyStyle(tile: tile)) }
        #else
        if tile { buttonStyle(MuseTileButtonStyle()) } else { buttonStyle(.plain) }
        #endif
    }

    /// Once around the app's screens, for `onlyTap` and `tapOnlyButton` in them.
    @ViewBuilder func watchesPresses() -> some View {
        #if os(iOS)
        background(PressWatcher().accessibilityHidden(true))
        #else
        self
        #endif
    }
}
