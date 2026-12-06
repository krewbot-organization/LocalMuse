#if os(macOS)
import AppKit
import SwiftUI

// The window's title bar is ours on the Mac (the rail, the chat's top bar and the columns run up under it), so macOS's
// own title bar never sees a click there. Behind those, this strip does what the title bar would (as Muse's does): a
// double-click zooms the window, or minimizes it, as System Settings › Desktop & Dock says; a drag moves the window.
// The bar's buttons sit over it and keep their clicks.

/// The title bar's height: the strip that acts as the title bar, at the window's top.
let macTitleBarHeight: CGFloat = 52

struct TitleBarDoubleClick: NSViewRepresentable {
    func makeNSView(context: Context) -> TitleBarStripView { TitleBarStripView() }
    func updateNSView(_ nsView: TitleBarStripView, context: Context) {}
}

final class TitleBarStripView: NSView {
    override var mouseDownCanMoveWindow: Bool { true }
    override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }

    override func mouseDown(with event: NSEvent) {
        guard let window else { return }
        if event.clickCount == 2 {
            TitleBarAction.current.perform(on: window)
        } else {
            window.performDrag(with: event)
        }
    }
}

/// What a double-click on a title bar does, as the user set it (System Settings › Desktop & Dock).
enum TitleBarAction {
    case zoom, minimize, none

    static var current: TitleBarAction {
        let global = UserDefaults(suiteName: UserDefaults.globalDomain)
        switch global?.string(forKey: "AppleActionOnDoubleClick") {
        case "Minimize": return .minimize
        case "None": return .none
        case "Maximize", "Fill": return .zoom
        default:
            // Older macOS kept only "minimize on double-click"; unset, a title bar zooms.
            return global?.bool(forKey: "AppleMiniaturizeOnDoubleClick") == true ? .minimize : .zoom
        }
    }

    func perform(on window: NSWindow) {
        switch self {
        case .zoom: window.zoom(nil)
        case .minimize: window.miniaturize(nil)
        case .none: break
        }
    }
}

extension View {
    /// The title bar's strip behind this view's top (see TitleBarDoubleClick), up to the window's top edge.
    func titleBarStrip() -> some View {
        background(alignment: .top) {
            TitleBarDoubleClick()
                .frame(height: macTitleBarHeight)
                .frame(maxWidth: .infinity)
                .ignoresSafeArea(.container, edges: .top)
        }
    }
}
#endif
