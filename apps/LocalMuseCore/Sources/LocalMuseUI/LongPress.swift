// A row that opens with a tap and has its options on a long press (.contextMenu). A Button, a link and a tap gesture
// count any press as a tap until the system opens the menu, at about half a second: a finger lifted just before that
// opened the chat instead of its options. Here a press past `PressWatch.tapLimit` is never a tap: the options come,
// or nothing happens. A swipe that starts on such a row isn't a tap either.
import LocalMuseCore
import SwiftUI
#if os(iOS)
import UIKit
import UIKit.UIGestureRecognizerSubclass

/// Whether the finger on the screen has done more than tap: down for longer, or moved away. It sits on the window
/// beside everything else, takes no touch away and delays none. The touch's own times count, not a timer: a timer
/// runs late while the app is busy, and a long press then passed for a tap. VoiceOver and a keyboard touch nothing,
/// so they always count as a tap.
/// It also tells ClientUsage that the app is in use: only that, never where or what was touched.
final class PressWatch: UIGestureRecognizer {
    /// Above a slow tap (about 0.2 s), below the system's menu (about 0.45 s).
    static let tapLimit: TimeInterval = 0.35
    /// A tapping finger drifts a few points; a swipe goes further.
    static let tapDrift: CGFloat = 20

    private struct Press { let start: TimeInterval, at: CGPoint; var moved = false }
    /// Each finger on the screen by itself: one that only rests there doesn't count for another's tap.
    private static var fingers: [UITouch: Press] = [:]
    private static var last = (held: false, moved: false)
    private static var count = 0

    /// Whether the finger just lifted did more than tap. The row's own tap arrives with the same lift, before or after
    /// this recognizer hears of it; the system has updated the touch by then either way.
    static var held: Bool { lifted.held }
    /// Whether that finger moved away, however long it was down.
    static var moved: Bool { lifted.moved }

    private static var lifted: (held: Bool, moved: Bool) {
        if let (touch, press) = fingers.first(where: { $0.key.phase == .ended }) { return kind(touch, press) }
        return last
    }

    private static func kind(_ touch: UITouch, _ press: Press) -> (held: Bool, moved: Bool) {
        (press.moved || touch.timestamp - press.start > tapLimit, press.moved)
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
        for touch in touches { Self.fingers[touch] = Press(start: touch.timestamp, at: touch.location(in: nil)) }
        Self.count += 1
        Self.last = (false, false)
        ClientUsage.shared.interaction()
    }

    override func touchesMoved(_ touches: Set<UITouch>, with event: UIEvent) {
        ClientUsage.shared.interaction()
        for touch in touches {
            guard let press = Self.fingers[touch] else { continue }
            let at = touch.location(in: nil)
            if hypot(at.x - press.at.x, at.y - press.at.y) > Self.tapDrift { Self.fingers[touch]?.moved = true }
        }
    }

    override func touchesEnded(_ touches: Set<UITouch>, with event: UIEvent) { finish(touches, with: event) }

    override func touchesCancelled(_ touches: Set<UITouch>, with event: UIEvent) { finish(touches, with: event) }

    private func finish(_ touches: Set<UITouch>, with event: UIEvent) {
        touchesMoved(touches, with: event)
        for touch in touches {
            if let press = Self.fingers.removeValue(forKey: touch) { Self.last = Self.kind(touch, press) }
        }
        // Done once every finger is up: a failed recognizer hears of no more touches until then.
        if Self.fingers.isEmpty { state = .failed }
        // Forgotten soon after, so that a later VoiceOver or keyboard opening isn't taken for this press.
        let ended = Self.count
        Task { @MainActor in
            try? await Task.sleep(for: .milliseconds(300))
            if Self.count == ended { Self.last = (false, false) }
        }
    }

    override func reset() {
        super.reset()
        Self.fingers = [:]
    }
}

/// Starts PressWatch on the window it's in.
private struct PressWatcher: UIViewRepresentable {
    final class Probe: UIView {
        override func didMoveToWindow() {
            super.didMoveToWindow()
            if let window { PressWatch.watch(window) }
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

/// Runs `action` unless the finger did more than tap.
@MainActor func onlyTap(_ action: () -> Void) {
    #if os(iOS)
    if PressWatch.held { return }
    #endif
    action()
}

/// For a button that says what it does, inside something with a long-press menu: a slow press counts too, until the menu
/// opens. So a press either does it or shows the menu, and is never lost without a sign. A swipe doesn't count.
@MainActor func tapOrPress(_ action: () -> Void) {
    #if os(iOS)
    if PressWatch.moved { return }
    #endif
    action()
}

extension View {
    /// The style of a button or link in a row with a long-press menu, instead of `.plain` (or the Library's tile).
    @ViewBuilder func tapOnlyButton(tile: Bool = false) -> some View {
        #if os(iOS)
        buttonStyle(TapOnlyStyle(tile: tile))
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
