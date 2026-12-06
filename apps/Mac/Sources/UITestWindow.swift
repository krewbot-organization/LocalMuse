#if DEBUG
import AppKit
import SwiftUI

/// Gives UI screenshot runs a reproducible window, independent of the owner's saved tiling state.
/// This is only active for the existing seeded UI-test launch environment.
struct UITestWindow: NSViewRepresentable {
    func makeNSView(context: Context) -> NSView { WindowProbe() }
    func updateNSView(_ nsView: NSView, context: Context) {}

    private final class WindowProbe: NSView {
        override func viewDidMoveToWindow() {
            super.viewDidMoveToWindow()
            guard ProcessInfo.processInfo.environment["KREWBOT_UI_TEST_SERVER"] != nil, let window else { return }
            DispatchQueue.main.async {
                if window.styleMask.contains(.fullScreen) { window.toggleFullScreen(nil) }
                DispatchQueue.main.asyncAfter(deadline: .now() + 1) {
                    let width = UserDefaults.standard.double(forKey: "LocalMuseTestWidth")
                    let height = UserDefaults.standard.double(forKey: "LocalMuseTestHeight")
                    window.setFrame(NSRect(x: 40, y: 80, width: width > 0 ? width : 1000, height: height > 0 ? height : 760), display: true)
                    window.makeKeyAndOrderFront(nil)
                }
            }
        }
    }
}
#endif
